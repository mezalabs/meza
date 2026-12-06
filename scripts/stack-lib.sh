#!/usr/bin/env bash
# stack-lib.sh — Helpers shared by infra-up.sh, start.sh, cleanup.sh and
# e2e-stack.sh. Source it; it defines functions only.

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
    ss "$flag" "sport = :$port" 2>/dev/null | grep -q .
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
    "$MEZA_NATS_PORT" "$MEZA_NATS_MONITOR_PORT" "$MEZA_MINIO_PORT" \
    "$MEZA_MINIO_CONSOLE_PORT" "$MEZA_LIVEKIT_PORT" "$MEZA_LIVEKIT_TCP_PORT" \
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
