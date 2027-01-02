#!/usr/bin/env bash
# pg-volume.sh — Check, upgrade or wipe a dev stack's Postgres volume.
#
# Usage: bash scripts/pg-volume.sh check [--no-pull]
#        bash scripts/pg-volume.sh upgrade [--yes]
#        bash scripts/pg-volume.sh wipe
#
# Called by: scripts/infra-up.sh (check), scripts/doctor.sh (check --no-pull),
# task db:upgrade, task db:wipe. Acts on this worktree's dev stack only; the
# E2E stack keeps its data in tmpfs.
#
# The postgres image in docker-compose.yml is 18 or later, which keeps its
# cluster in /var/lib/postgresql/<major>/docker and mounts the volume at
# /var/lib/postgresql. A volume made before that holds an older cluster,
# usually Postgres 16 at the volume root (mounted at /var/lib/postgresql/data),
# which the new image refuses to start on.
#
# check    exits 0 when the volume is absent or already holds a current
#          cluster, 2 when it holds an older one, and 1 on error.
# upgrade  dumps each database with the old major's image, moves the old
#          cluster aside to pre-upgrade-pg<old> inside the volume, lets the
#          new image initialise, restores and compares row counts. A failure
#          after the move puts the old cluster back. Run it again later to
#          remove the backup; nothing is deleted without asking.
# wipe     deletes all of this stack's data volumes (Postgres, ScyllaDB,
#          Redis, SeaweedFS) after you type the stack name.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
COMPOSE_FILE="$ROOT/deploy/docker/docker-compose.yml"
eval "$(bash "$SCRIPT_DIR/ports.sh" dev)"

project="$MEZA_STACK_ID"
volume="${project}_postgres_data"
compose() { docker compose -p "$project" -f "$COMPOSE_FILE" "$@"; }

# The postgres image the stack runs, from docker-compose.yml.
image="$(awk '/^  postgres:/ { f = 1; next } f && /^    image:/ { print $2; exit }' "$COMPOSE_FILE")"
[[ -n "$image" ]] || { echo "ERROR: no postgres image in $COMPOSE_FILE" >&2; exit 1; }

PG_USER=meza
PG_DB=meza
# Image variant of the stack's image (alpine), reused for the old major.
variant="${image#*:}"
variant="${variant#*-}"
[[ "$variant" == "${image#*:}" ]] && variant=""

die() { echo "ERROR: $*" >&2; exit 1; }
volume_exists() { docker volume inspect "$volume" >/dev/null 2>&1; }

# Run a shell snippet as root in the stack's postgres image with the volume
# at /v. Extra docker-run flags come before the snippet.
in_volume() {
  local script=$1
  shift
  docker run --rm "$@" -v "$volume:/v" --entrypoint sh "$image" -c "$script"
}

# inspect prints one line per finding:
#   target <major>               the image's major
#   current                      a cluster of that major in <major>/docker
#   old <path> <major>           an older cluster (path relative to /v)
#   backup <dir> <MB>            a pre-upgrade-pg* directory left by upgrade
INSPECT='
cd /v
echo "target $PG_MAJOR"
[ -s "$PG_MAJOR/docker/PG_VERSION" ] && echo current
[ -s PG_VERSION ] && echo "old . $(cat PG_VERSION)"
[ -s data/PG_VERSION ] && echo "old data $(cat data/PG_VERSION)"
for d in */docker; do
  [ "$d" = "$PG_MAJOR/docker" ] && continue
  [ -s "$d/PG_VERSION" ] && echo "old $d $(cat "$d/PG_VERSION")"
done
for b in pre-upgrade-pg*; do
  [ -d "$b" ] && echo "backup $b $(du -sm "$b" | cut -f1)"
done
true
'

target="" current="" old_path="" old_major="" old_count=0
backups=()
inspect_volume() {
  local out line kind a b
  out="$(in_volume "$INSPECT" "$@")" || die "couldn't read $volume with $image"
  target="" current="" old_path="" old_major="" old_count=0 backups=()
  while read -r kind a b; do
    case "$kind" in
      target) target=$a ;;
      current) current=1 ;;
      old) old_path=$a old_major=$b old_count=$((old_count + 1)) ;;
      backup) backups+=("$a ($b MB)") ;;
    esac
  done <<<"$out"
  [[ -n "$target" ]] || die "$image doesn't set PG_MAJOR"
}

print_stale_help() {
  cat >&2 <<EOF
ERROR: $volume holds a Postgres $old_major cluster, which $image can't open.
  Pick one:
    task db:upgrade   copy the data into Postgres $target (keeps the old cluster
                      as a backup inside the volume until you remove it)
    task db:wipe      delete this stack's data volumes and start empty (asks first)
  See docs/INFRASTRUCTURE.md#postgres-major-upgrades.
EOF
}

cmd_check() {
  local pull=()
  [[ "${1:-}" == "--no-pull" ]] && pull=(--pull never)
  volume_exists || return 0
  if [[ ${#pull[@]} -gt 0 ]] && ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "note: $image isn't pulled yet, so $volume wasn't checked" >&2
    return 0
  fi
  inspect_volume ${pull[@]+"${pull[@]}"}
  if [[ -z "$current" && "$old_count" -gt 0 ]]; then
    print_stale_help
    return 2
  fi
  return 0
}

confirm() { # confirm PROMPT — y/N on the terminal
  local reply
  [[ -t 0 ]] || return 1
  read -r -p "$1 [y/N] " reply
  [[ "$reply" == [yY] || "$reply" == [yY][eE][sS] ]]
}

offer_backup_removal() {
  local b dir
  for b in ${backups[@]+"${backups[@]}"}; do
    dir="${b%% *}"
    if confirm "Remove the pre-upgrade backup $dir $(printf '%s' "${b#* }") from $volume?"; then
      in_volume "rm -rf -- '/v/$dir'"
      echo "Removed $dir."
    else
      echo "Kept $dir. Run 'task db:upgrade' again to remove it later."
    fi
  done
}

# Wait until the postgres in container $1 accepts TCP connections. Over TCP,
# so the image's socket-only init server doesn't count as ready.
wait_ready() {
  local exec=("$@")
  for _ in $(seq 1 90); do
    "${exec[@]}" pg_isready -h 127.0.0.1 -U "$PG_USER" -q 2>/dev/null && return 0
    sleep 1
  done
  return 1
}

# Row count of every table, one "schema.table=n" line each, sorted.
SIGNATURE_SQL="SELECT table_schema || '.' || table_name || '=' ||
  (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I',
    table_schema, table_name), false, true, '')))[1]::text
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1"

cmd_upgrade() {
  local yes=""
  [[ "${1:-}" == "--yes" ]] && yes=1

  volume_exists || { echo "$volume doesn't exist; 'task start' creates it on Postgres ${image#*:}."; return 0; }
  inspect_volume

  if [[ -n "$current" ]]; then
    echo "$volume is already on Postgres $target."
    [[ "$old_count" -gt 0 ]] && echo "note: it also holds an unused Postgres $old_major cluster at $old_path." >&2
    offer_backup_removal
    return 0
  fi
  [[ "$old_count" -gt 0 ]] || { echo "$volume holds no cluster; the next 'task up' initialises one."; return 0; }
  [[ "$old_count" -eq 1 ]] || die "$volume holds more than one old cluster; sort it out by hand"
  [[ "$old_path" == "data" ]] && die "$volume has a cluster in data/, which this script doesn't handle"
  [[ "$old_major" -lt "$target" ]] || die "$volume holds Postgres $old_major, not older than $target"

  # Globals, not locals: the EXIT trap reads them.
  backup="pre-upgrade-pg$old_major"
  for b in ${backups[@]+"${backups[@]}"}; do
    [[ "${b%% *}" == "$backup" ]] && die "$volume already has a $backup directory; remove or rename it first"
  done

  local old_image="postgres:$old_major${variant:+-$variant}"
  echo "Upgrade $volume from Postgres $old_major to $target:"
  echo "  1. dump each database with $old_image"
  echo "  2. move the $old_major cluster to $backup/ inside the volume"
  echo "  3. start $image on an empty cluster and restore the dumps"
  echo "  4. compare row counts; on any failure, put the $old_major cluster back"
  echo "Stop 'task start' for this worktree first: its services lose the database meanwhile."
  if [[ -z "$yes" ]]; then
    [[ -t 0 ]] || die "not a terminal; pass --yes (task db:upgrade -- --yes) to go ahead"
    confirm "Go ahead?" || { echo "Nothing changed."; return 1; }
  fi

  # Nothing else may have the volume open.
  compose stop postgres >/dev/null 2>&1 || true
  compose rm -f postgres >/dev/null 2>&1 || true
  # Capture, don't pipe into grep -q: under pipefail, grep exiting at the
  # first match can SIGPIPE the writer and fail the whole test.
  local users
  users="$(docker ps --format '{{.Names}}' --filter "volume=$volume")"
  [[ -z "$users" ]] || die "another running container uses $volume: ${users//$'\n'/ }"

  old_ctr="$project-pg-upgrade-old"
  work="$(mktemp -d "${TMPDIR:-/tmp}/meza-pg-upgrade.XXXXXX")"
  docker rm -f "$old_ctr" >/dev/null 2>&1 || true
  trap 'docker rm -f "$old_ctr" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

  # 1. Dump with the old major. Before 18 the image's PGDATA is
  # /var/lib/postgresql/data; from 18 it's /var/lib/postgresql/<major>/docker.
  local mount=/var/lib/postgresql/data
  [[ "$old_path" != "." ]] && mount=/var/lib/postgresql
  echo "Starting $old_image on the old cluster..."
  docker run -d --name "$old_ctr" -v "$volume:$mount" "$old_image" >/dev/null
  wait_ready docker exec "$old_ctr" || { docker logs "$old_ctr" | tail -20 >&2; die "$old_image didn't start"; }
  local oldq=(docker exec "$old_ctr" psql -U "$PG_USER" -d postgres -v ON_ERROR_STOP=1 -Atq)

  local dbs roles db
  dbs="$("${oldq[@]}" -c "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY 1")"
  roles="$("${oldq[@]}" -c "SELECT rolname FROM pg_roles WHERE rolname !~ '^pg_' AND rolname <> current_user")"
  if [[ -n "$roles" ]]; then
    docker exec "$old_ctr" pg_dumpall -U "$PG_USER" --roles-only >"$work/roles.sql"
  fi
  for db in $dbs; do
    echo "  dumping $db"
    docker exec "$old_ctr" pg_dump -U "$PG_USER" -d "$db" -Fc >"$work/$db.dump"
    docker exec "$old_ctr" psql -U "$PG_USER" -d "$db" -v ON_ERROR_STOP=1 -Atq -c "$SIGNATURE_SQL" >"$work/$db.before"
  done
  docker stop "$old_ctr" >/dev/null
  docker rm "$old_ctr" >/dev/null

  # 2. Move the old cluster aside. From here on a failure moves it back.
  local move_aside
  if [[ "$old_path" == "." ]]; then
    move_aside="mkdir /v/$backup && for f in /v/* /v/.[!.]* /v/..?*; do
      [ -e \"\$f\" ] || continue; [ \"\$f\" = /v/$backup ] && continue; mv \"\$f\" /v/$backup/; done"
    put_back="rm -rf /v/$target && for f in /v/$backup/* /v/$backup/.[!.]* /v/$backup/..?*; do
      [ -e \"\$f\" ] || continue; mv \"\$f\" /v/; done && rmdir /v/$backup"
  else
    move_aside="mv /v/$old_path /v/$backup && rmdir /v/${old_path%/docker} 2>/dev/null; true"
    put_back="rm -rf /v/$target && mkdir -p /v/${old_path%/docker} && mv /v/$backup /v/$old_path"
  fi
  in_volume "$move_aside"
  rollback() {
    echo "Upgrade failed; putting the Postgres $old_major cluster back." >&2
    compose stop postgres >/dev/null 2>&1 || true
    compose rm -f postgres >/dev/null 2>&1 || true
    if in_volume "$put_back"; then
      echo "Restored. $volume is as it was; run 'task db:upgrade' again or 'task db:wipe'." >&2
    else
      echo "Couldn't move it back: the $old_major cluster is in $backup/ inside $volume." >&2
    fi
  }
  trap 'status=$?; [ $status -ne 0 ] && rollback; docker rm -f "$old_ctr" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

  # 3. Start the new major on an empty cluster and restore.
  echo "Starting $image..."
  local out
  out="$(compose up -d postgres 2>&1)" || { echo "$out" >&2; die "couldn't start $image"; }
  wait_ready compose exec -T postgres || die "$image didn't start"
  local newq=(compose exec -T postgres psql -U "$PG_USER" -v ON_ERROR_STOP=1 -Atq)
  if [[ -n "$roles" ]]; then
    # The superuser already exists; its CREATE ROLE is the one error to expect.
    compose exec -T postgres psql -U "$PG_USER" -d postgres -q <"$work/roles.sql" >/dev/null 2>&1 || true
  fi
  for db in $dbs; do
    echo "  restoring $db"
    if [[ "$db" != "$PG_DB" ]]; then
      "${newq[@]}" -d postgres -c "CREATE DATABASE \"$db\""
    fi
    compose exec -T postgres pg_restore -U "$PG_USER" -d "$db" --exit-on-error <"$work/$db.dump"
    "${newq[@]}" -d "$db" -c "$SIGNATURE_SQL" >"$work/$db.after"
    # 4. Compare.
    if ! diff -u "$work/$db.before" "$work/$db.after" >&2; then
      die "row counts in $db differ after the restore"
    fi
  done

  trap 'rm -rf "$work"' EXIT
  echo "Upgraded $volume to Postgres $target ($(echo "$dbs" | wc -w) database(s), row counts match)."
  echo "The Postgres $old_major cluster is kept in $backup/ inside the volume."
  inspect_volume
  offer_backup_removal
}

cmd_wipe() {
  local vols
  vols="$(docker volume ls -q --filter "label=com.docker.compose.project=$project")"
  if [[ -z "$vols" ]]; then
    echo "$project has no volumes; nothing to delete."
    return 0
  fi
  echo "This deletes every data volume of the $project stack, for good:"
  printf '  %s\n' $vols
  echo "Postgres, ScyllaDB, Redis and SeaweedFS (S3) start empty; the next 'task start' migrates and seeds them."
  [[ -t 0 ]] || die "not a terminal; this needs a typed confirmation"
  local reply
  read -r -p "Type the stack name ($project) to delete them: " reply
  [[ "$reply" == "$project" ]] || { echo "Nothing deleted."; return 1; }
  compose down -v --remove-orphans
  echo "Deleted. Run 'task start' to migrate and seed a fresh stack."
}

case "${1:-}" in
  check) shift; cmd_check "$@" ;;
  upgrade) shift; cmd_upgrade "$@" ;;
  wipe) shift; cmd_wipe "$@" ;;
  *) echo "Usage: $0 check [--no-pull] | upgrade [--yes] | wipe" >&2; exit 1 ;;
esac
