#!/usr/bin/env bash
# stack-lib.sh — Helpers shared by infra-up.sh, start.sh, cleanup.sh,
# e2e-stack.sh and doctor.sh. Source it; it defines functions only.

# meza_runtime_dir prints the per-user directory holding per-stack PID dirs.
meza_runtime_dir() {
  printf '%s' "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}/meza-$(id -u)}"
}

# port_in_use PORT [tcp|udp] — succeeds if something listens on PORT.
port_in_use() {
  local port=$1 proto=${2:-tcp}
  if command -v ss >/dev/null 2>&1; then
    local flag=-tlnH
    [[ "$proto" == "udp" ]] && flag=-ulnH
    [[ -n "$(ss "$flag" "sport = :$port" 2>/dev/null)" ]]
  elif command -v lsof >/dev/null 2>&1; then
    if [[ "$proto" == "udp" ]]; then
      lsof -nP -iUDP:"$port" >/dev/null 2>&1
    else
      lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
    fi
  else
    [[ "$proto" == "udp" ]] && return 1
    (echo >"/dev/tcp/127.0.0.1/$port") 2>/dev/null
  fi
}

# require_ports_free LABEL PORT... — fails, naming every busy port, if any of
# the given TCP ports (or "NNNN/udp") is already taken. Run it before binding
# so a stack never silently talks to another stack's listener.
require_ports_free() {
  local label=$1 busy="" entry port proto
  shift
  for entry in "$@"; do
    port=${entry%/*}
    proto=tcp
    [[ "$entry" == */udp ]] && proto=udp
    if port_in_use "$port" "$proto"; then
      busy="$busy $entry"
    fi
  done
  if [[ -n "$busy" ]]; then
    echo "ERROR: $label: port(s) already in use:$busy" >&2
    echo "  Another stack or program holds them. Find it with 'lsof -i :<port>'," >&2
    echo "  stop it, or pick another block with MEZA_PORT_BASE (see scripts/ports.sh)." >&2
    return 1
  fi
}

# infra_ports prints the host ports Compose publishes for the infra services.
infra_ports() {
  printf '%s ' "$MEZA_POSTGRES_PORT" "$MEZA_SCYLLA_PORT" "$MEZA_REDIS_PORT" \
    "$MEZA_NATS_PORT" "$MEZA_NATS_MONITOR_PORT" "$MEZA_S3_PORT" \
    "$MEZA_LIVEKIT_PORT" "$MEZA_LIVEKIT_TCP_PORT" \
    "$MEZA_LIVEKIT_UDP_PORT/udp"
}

# service_ports prints the host ports the Go services and Vite listen on.
service_ports() {
  printf '%s ' "$MEZA_GATEWAY_PORT" "$MEZA_AUTH_PORT" "$MEZA_CHAT_PORT" \
    "$MEZA_PRESENCE_PORT" "$MEZA_MEDIA_PORT" "$MEZA_VOICE_PORT" \
    "$MEZA_NOTIFICATION_PORT" "$MEZA_KEY_PORT" "$MEZA_WEB_PORT"
}

# wait_for_port PORT NAME [TRIES] — waits (0.5s steps) for a TCP listener.
wait_for_port() {
  local port=$1 name=$2 tries=${3:-60}
  for _ in $(seq 1 "$tries"); do
    port_in_use "$port" tcp && return 0
    sleep 0.5
  done
  echo "WARNING: $name (:$port) did not start in time" >&2
  return 1
}

# ── MEZA_HMAC_SECRET ─────────────────────────────────────────────
# The auth service needs a secret of 32 characters or more and refuses the
# placeholders this repo has shipped (server/cmd/auth/main.go). A secret set in
# the environment or .env is used as is. Otherwise the stack uses a random one
# kept in .keys/hmac_secret, which git ignores. Nothing here prints a secret.

# hmac_secret_is_placeholder VALUE — VALUE is a published default. Keep the
# list the same as the server's.
hmac_secret_is_placeholder() {
  case "$1" in
    dev-secret-change-in-production | meza-local-dev-hmac-secret-do-not-use-in-prod) return 0 ;;
  esac
  return 1
}

# dotenv_hmac_secret FILE — prints the value FILE sets, the way Task reads it:
# the last assignment wins, quotes and a trailing comment are dropped.
dotenv_hmac_secret() {
  [[ -f "$1" ]] || return 0
  sed -nE 's/^[[:space:]]*(export[[:space:]]+)?MEZA_HMAC_SECRET[[:space:]]*=[[:space:]]*//p' "$1" |
    tail -n 1 | tr -d '\r' |
    sed -E -e "s/^'([^']*)'.*/\\1/; t" -e 's/^"([^"]*)".*/\1/; t' -e 's/(^|[[:space:]]+)#.*//; s/[[:space:]]+$//'
}

# find_hmac_secret ROOT — sets HMAC_SECRET to the secret a stack started from
# ROOT uses and HMAC_SECRET_SOURCE to where it comes from. Sets HMAC_SECRET to
# "" if there is none yet; HMAC_SECRET_SOURCE then names the placeholder's
# place, if that is why. It does not check the length.
find_hmac_secret() {
  local root=$1 value placeholder=""
  # shellcheck disable=SC2034  # read by the scripts that source this file
  HMAC_SECRET="" HMAC_SECRET_SOURCE=""
  value=${MEZA_HMAC_SECRET:-}
  if hmac_secret_is_placeholder "$value"; then placeholder="the environment or .env" value=""; fi
  if [[ -n "$value" ]]; then
    HMAC_SECRET=$value HMAC_SECRET_SOURCE="the environment or .env"
    return
  fi
  value=$(dotenv_hmac_secret "$root/.env")
  if hmac_secret_is_placeholder "$value"; then placeholder=".env" value=""; fi
  if [[ -n "$value" ]]; then
    HMAC_SECRET=$value HMAC_SECRET_SOURCE=".env"
  elif [[ -s "$root/.keys/hmac_secret" ]]; then
    HMAC_SECRET=$(cat "$root/.keys/hmac_secret") HMAC_SECRET_SOURCE=".keys/hmac_secret"
  else
    HMAC_SECRET_SOURCE=$placeholder
  fi
}

# hmac_secret_long_enough VALUE — the server's minimum.
hmac_secret_long_enough() { ((${#1} >= 32)); }

# ensure_hmac_secret ROOT — exports MEZA_HMAC_SECRET, generating
# .keys/hmac_secret the first time. Fails on a secret that is too short rather
# than replace what someone set.
ensure_hmac_secret() {
  local root=$1 tmp
  find_hmac_secret "$root"
  if [[ -z "$HMAC_SECRET" ]]; then
    mkdir -p "$root/.keys"
    tmp=$(mktemp "$root/.keys/hmac_secret.XXXXXX") # mode 600
    openssl rand -hex 32 >"$tmp" || {
      rm -f "$tmp"
      echo "ERROR: openssl could not generate MEZA_HMAC_SECRET" >&2
      return 1
    }
    # An empty file holds no secret; ln then never replaces one, so a dev and
    # an E2E stack starting together end up with the same secret.
    [[ -s "$root/.keys/hmac_secret" ]] || rm -f "$root/.keys/hmac_secret"
    ln "$tmp" "$root/.keys/hmac_secret" 2>/dev/null || true
    rm -f "$tmp"
    find_hmac_secret "$root"
    echo "Generated a random MEZA_HMAC_SECRET in .keys/hmac_secret"
  fi
  if ! hmac_secret_long_enough "$HMAC_SECRET"; then
    echo "ERROR: MEZA_HMAC_SECRET from $HMAC_SECRET_SOURCE is shorter than 32 characters, which the auth service refuses." >&2
    echo "  Remove it to have one generated, or set a longer one (openssl rand -hex 32)." >&2
    return 1
  fi
  export MEZA_HMAC_SECRET="$HMAC_SECRET"
}
