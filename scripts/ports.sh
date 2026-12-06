#!/usr/bin/env bash
# ports.sh — Single source of truth for a local stack's host ports.
#
# Usage:  eval "$(bash scripts/ports.sh [dev|e2e])"
#
# Prints `export NAME='value'` lines for every host port and every connection
# setting derived from them (database URLs, origins, BASE_URL...). Consumers:
# Taskfile.yml, scripts/start.sh, scripts/cleanup.sh, scripts/e2e-stack.sh,
# docker-compose.yml (via ${MEZA_*_PORT} interpolation), the Vite config, the
# E2E harness (global-setup.ts, nuke.ts) and scripts/seed.
#
# Layout: a stack owns a block of ports. Each service sits at a fixed index
# inside the block (see PORT_INDEX below). Indices 0-49 are the dev stack,
# 50-99 the ephemeral E2E stack of the same worktree.
#
#   main checkout        MEZA_PORT_BASE=0      → the historical fixed ports
#                                                (8080-8088, 4080, 5432, ...)
#                        E2E block             → 10050-10099
#   worktree slot N      MEZA_PORT_BASE=10000+100*N   (N = 1..199)
#                        E2E block             → MEZA_PORT_BASE+50
#
# The slot comes from WORKTREE_ID (derived exactly like the Taskfile does): a
# trailing number is used directly (T-81 → slot 81 → 18100), otherwise a
# checksum of the name. Every block stays below 30000, clear of the Linux
# ephemeral range (32768+).
#
# Overrides (set them in your shell, NOT in .env — .env is copied into new
# worktrees and would make them all share one block):
#   MEZA_PORT_BASE      dev block base (0 = historical ports)
#   MEZA_E2E_PORT_BASE  E2E block base
set -euo pipefail

mode="${1:-dev}"
case "$mode" in
  dev | e2e) ;;
  *)
    echo "usage: ports.sh [dev|e2e]" >&2
    exit 2
    ;;
esac

if [[ -z "${WORKTREE_ID:-}" ]]; then
  root=$(git rev-parse --show-toplevel 2>/dev/null) || {
    echo "ERROR: Not inside a git repository" >&2
    exit 1
  }
  WORKTREE_ID=$(basename "$root" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]/-/g')
  if [[ "$WORKTREE_ID" == "meza" ]]; then WORKTREE_ID="main"; fi
fi

SLOTS=199
if [[ "$WORKTREE_ID" == "main" ]]; then
  slot=0
elif [[ "$WORKTREE_ID" =~ ([0-9]+)$ ]]; then
  n=$((10#${BASH_REMATCH[1]}))
  slot=$(((n + SLOTS - 1) % SLOTS + 1))
else
  sum=$(printf '%s' "$WORKTREE_ID" | cksum | cut -d' ' -f1)
  slot=$((sum % SLOTS + 1))
fi

validate_base() {
  local name=$1 value=$2
  if ! [[ "$value" =~ ^[0-9]+$ ]] || { ((value != 0)) && ((value < 1024 || value > 65435)); }; then
    echo "ERROR: $name must be 0 or an integer in 1024-65435 (got: $value)" >&2
    exit 1
  fi
}

if [[ -n "${MEZA_PORT_BASE:-}" ]]; then
  base=$MEZA_PORT_BASE
elif ((slot == 0)); then
  base=0
else
  base=$((10000 + 100 * slot))
fi
validate_base MEZA_PORT_BASE "$base"

if [[ -n "${MEZA_E2E_PORT_BASE:-}" ]]; then
  e2e_base=$MEZA_E2E_PORT_BASE
elif ((base == 0)); then
  e2e_base=10050
else
  e2e_base=$((base + 50))
fi
validate_base MEZA_E2E_PORT_BASE "$e2e_base"
if ((e2e_base == 0)); then
  echo "ERROR: MEZA_E2E_PORT_BASE cannot be 0; the E2E stack never uses the historical ports" >&2
  exit 1
fi

# name:index:historical-default
PORT_INDEX=(
  GATEWAY:0:8080
  AUTH:1:8081
  CHAT:2:8082
  PRESENCE:3:8083
  MEDIA:4:8084
  VOICE:5:8085
  NOTIFICATION:6:8086
  MLS:7:8087
  KEY:8:8088
  WEB:10:4080
  MOBILE_WEB:11:4081
  POSTGRES:20:5432
  SCYLLA:21:9042
  REDIS:22:6379
  NATS:23:4222
  NATS_MONITOR:24:8222
  MINIO:25:9000
  MINIO_CONSOLE:26:9001
  LIVEKIT:27:7880
  LIVEKIT_TCP:28:7881
  LIVEKIT_UDP:29:7882
)

if [[ "$mode" == "e2e" ]]; then
  active=$e2e_base
  stack="meza-e2e-$WORKTREE_ID"
else
  active=$base
  stack="meza-$WORKTREE_ID"
fi

emit() { printf "export %s='%s'\n" "$1" "$2"; }

emit WORKTREE_ID "$WORKTREE_ID"
emit MEZA_STACK_ID "$stack"
emit MEZA_PORT_BASE "$base"
emit MEZA_E2E_PORT_BASE "$e2e_base"
emit MEZA_ACTIVE_PORT_BASE "$active"

all_ports=""
for entry in "${PORT_INDEX[@]}"; do
  IFS=: read -r name index default <<<"$entry"
  if ((active == 0)); then port=$default; else port=$((active + index)); fi
  printf -v "P_$name" '%s' "$port"
  all_ports="$all_ports $port"
  emit "MEZA_${name}_PORT" "$port"
done
emit MEZA_STACK_PORTS "${all_ports# }"

web_origin="http://localhost:${P_WEB}"
emit MEZA_WEB_ORIGIN "$web_origin"
emit BASE_URL "$web_origin"

# Connection settings for host-run services, migrations, seed and the E2E
# harness. These override anything in .env: a worktree's .env is usually a
# copy of main's and would otherwise point at main's stack.
emit MEZA_POSTGRES_URL "postgres://meza:meza@localhost:${P_POSTGRES}/meza?sslmode=disable"
emit MEZA_SCYLLA_HOSTS "localhost:${P_SCYLLA}"
emit MEZA_REDIS_URL "redis://localhost:${P_REDIS}"
emit MEZA_NATS_URL "nats://localhost:${P_NATS}"
emit MEZA_S3_ENDPOINT "http://localhost:${P_MINIO}"
emit MEZA_LIVEKIT_HOST "http://localhost:${P_LIVEKIT}"
emit MEZA_CHAT_SERVICE_URL "http://localhost:${P_CHAT}"
emit MEZA_DB_HOST "localhost"
emit MEZA_DB_PORT "${P_POSTGRES}"

# Origins: replace the historical default with this stack's origin, keep any
# custom value (e.g. the mobile dev origin from .env.mobile) and add ours.
merge_origin() {
  local current=$1
  if [[ -z "$current" || "$current" == "http://localhost:4080" ]]; then
    printf '%s' "$web_origin"
  elif [[ ",$current," == *",$web_origin,"* ]]; then
    printf '%s' "$current"
  else
    printf '%s,%s' "$current" "$web_origin"
  fi
}
emit MEZA_ALLOWED_ORIGINS "$(merge_origin "${MEZA_ALLOWED_ORIGINS:-}")"
emit S3_CORS_ORIGINS "$(merge_origin "${S3_CORS_ORIGINS:-}")"
