#!/usr/bin/env bash
# start.sh — Start all Meza services with PID tracking.
# Called by: task start (Taskfile.yml)
#            scripts/e2e-stack.sh (MEZA_STACK_MODE=e2e, MEZA_SKIP_SEED=1)
# Requires: PID_DIR, WORKTREE_ID, COMPOSE_PROJECT environment variables
# Ports come from scripts/ports.sh: this stack's block, never another's.
set -euo pipefail
set -m  # Enable job control for process groups

: "${PID_DIR:?PID_DIR must be set}"
: "${WORKTREE_ID:?WORKTREE_ID must be set}"
: "${COMPOSE_PROJECT:?COMPOSE_PROJECT must be set}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=stack-lib.sh
source "$SCRIPT_DIR/stack-lib.sh"
eval "$(bash "$SCRIPT_DIR/ports.sh" "${MEZA_STACK_MODE:-dev}")"

# Refuse to start on top of someone else's listener: Vite or a client would
# otherwise end up talking to another worktree's services.
# shellcheck disable=SC2046
require_ports_free "$COMPOSE_PROJECT services" $(service_ports)

# Create PID directory securely (check symlink after mkdir to avoid TOCTOU)
mkdir -p "$PID_DIR"
if [[ -L "$PID_DIR" ]]; then
  echo "ERROR: $PID_DIR is a symlink, refusing to proceed" >&2
  exit 1
fi
chmod 700 "$PID_DIR"

# Write metadata
echo "$WORKTREE_ID" > "$PID_DIR/worktree.txt"
echo "$COMPOSE_PROJECT" > "$PID_DIR/compose-project.txt"

# On exit: kill all service process groups, clean PID files
cleanup() {
  echo ""
  echo "Stopping services..."
  for f in "$PID_DIR"/*.pid; do
    [[ -f "$f" ]] || continue
    pid=$(cat "$f")
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    (( pid > 1 )) || continue
    kill -0 "$pid" 2>/dev/null || continue
    kill -- -"$pid" 2>/dev/null || true
  done
  rm -rf "$PID_DIR"/bin "$PID_DIR"/*.pid "$PID_DIR/worktree.txt"
}
trap cleanup EXIT
# Turn signals into a normal exit so the EXIT trap always runs.
trap 'exit 130' INT
trap 'exit 143' TERM

# Auto-generate Ed25519 dev keys if they don't exist.
# Services need MEZA_JWT_PRIVATE_KEY_FILE (auth, gateway) and
# MEZA_ED25519_PUBLIC_KEY_FILE (all services) for JWT signing/verification.
KEYS_DIR="$(git rev-parse --show-toplevel)/.keys"
if [[ ! -f "$KEYS_DIR/ed25519.pem" ]]; then
  echo "Generating Ed25519 dev keys in .keys/..."
  mkdir -p "$KEYS_DIR"
  openssl genpkey -algorithm Ed25519 -out "$KEYS_DIR/ed25519.pem" 2>/dev/null
  openssl pkey -in "$KEYS_DIR/ed25519.pem" -pubout -out "$KEYS_DIR/ed25519_pub.pem" 2>/dev/null
  echo "  Created .keys/ed25519.pem and .keys/ed25519_pub.pem"
fi
export MEZA_JWT_PRIVATE_KEY_FILE="$KEYS_DIR/ed25519.pem"
export MEZA_ED25519_PUBLIC_KEY_FILE="$KEYS_DIR/ed25519_pub.pem"

# Same for the secret chat and media share to sign webhook image URLs. It is
# kept, because messages already stored carry signatures made with it.
if [[ -z "${MEZA_IMAGE_PROXY_SECRET:-}" ]]; then
  if [[ ! -s "$KEYS_DIR/image_proxy_secret" ]]; then
    (umask 077 && openssl rand -hex 32 > "$KEYS_DIR/image_proxy_secret")
  fi
  MEZA_IMAGE_PROXY_SECRET="$(< "$KEYS_DIR/image_proxy_secret")"
fi
export MEZA_IMAGE_PROXY_SECRET

# The auth service's secret: the one you set, or a generated one in .keys/.
ensure_hmac_secret "$(dirname "$KEYS_DIR")"

# Pre-build all services so startup is instant (avoids 7 concurrent go builds
# competing for CPU and exceeding the port-ready timeout).
echo "Building services..."
BIN_DIR="$PID_DIR/bin"
mkdir -p "$BIN_DIR"
(cd server && go build -o "$BIN_DIR/gateway" ./cmd/gateway && \
  go build -o "$BIN_DIR/auth" ./cmd/auth && \
  go build -o "$BIN_DIR/chat" ./cmd/chat && \
  go build -o "$BIN_DIR/presence" ./cmd/presence && \
  go build -o "$BIN_DIR/media" ./cmd/media && \
  go build -o "$BIN_DIR/voice" ./cmd/voice && \
  go build -o "$BIN_DIR/notification" ./cmd/notification && \
  go build -o "$BIN_DIR/keys" ./cmd/keys) || { echo "Build failed"; exit 1; }

echo "Starting Meza services (worktree: $WORKTREE_ID)..."

start_service() {
  local name=$1 port=$2
  MEZA_LISTEN_ADDR=":$port" "$BIN_DIR/$name" &
  echo $! > "$PID_DIR/$name.pid"
}

start_service gateway "$MEZA_GATEWAY_PORT"
start_service auth "$MEZA_AUTH_PORT"
start_service chat "$MEZA_CHAT_PORT"
start_service presence "$MEZA_PRESENCE_PORT"
start_service media "$MEZA_MEDIA_PORT"
start_service voice "$MEZA_VOICE_PORT"
start_service notification "$MEZA_NOTIFICATION_PORT"
start_service keys "$MEZA_KEY_PORT"

echo ""
echo "  gateway       :$MEZA_GATEWAY_PORT"
echo "  auth          :$MEZA_AUTH_PORT"
echo "  chat          :$MEZA_CHAT_PORT"
echo "  presence      :$MEZA_PRESENCE_PORT"
echo "  media         :$MEZA_MEDIA_PORT"
echo "  voice         :$MEZA_VOICE_PORT"
echo "  notification  :$MEZA_NOTIFICATION_PORT"
echo "  keys          :$MEZA_KEY_PORT"
echo "  web           $MEZA_WEB_ORIGIN (vite)"
echo ""

# Wait for core services to accept connections before starting Vite,
# so the browser doesn't hit proxy errors on first load.
echo "Waiting for services..."
wait_for_port "$MEZA_AUTH_PORT" auth
wait_for_port "$MEZA_CHAT_PORT" chat
echo "Services ready, starting Vite..."

# vite.config.ts sets strictPort, so a taken port fails instead of drifting
# into another stack's block.
(cd client && pnpm install --frozen-lockfile && pnpm dev --port "$MEZA_WEB_PORT") &
echo $! > "$PID_DIR/vite.pid"

# Seed dev data in background (waits for Auth service readiness internally)
if [ "${MEZA_SKIP_SEED:-0}" != "1" ]; then
  (cd scripts/seed && pnpm install --frozen-lockfile --silent && npx tsx src/index.ts full 2>&1) &
fi

echo "Press Ctrl+C to stop all services."
wait
