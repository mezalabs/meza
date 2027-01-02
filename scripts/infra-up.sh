#!/usr/bin/env bash
# infra-up.sh — Start a stack's Docker infrastructure and wait until it is ready.
# Called by: task up (dev stack), scripts/e2e-stack.sh (ephemeral E2E stack)
#
# Usage: bash scripts/infra-up.sh [dev|e2e]
#
# Ports and the Compose project come from scripts/ports.sh, so every worktree
# (and its E2E stack) runs side by side without stopping anyone else's.
set -euo pipefail

mode="${1:-dev}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
# shellcheck source=stack-lib.sh
source "$SCRIPT_DIR/stack-lib.sh"
eval "$(bash "$SCRIPT_DIR/ports.sh" "$mode")"

project="$MEZA_STACK_ID"
compose_args=(-p "$project" -f "$ROOT/deploy/docker/docker-compose.yml")
if [[ "$mode" == "e2e" ]]; then
  compose_args+=(-f "$ROOT/deploy/docker/docker-compose.e2e.yml")
fi
compose() { docker compose "${compose_args[@]}" "$@"; }

INFRA_SERVICES=(postgres redis nats scylla s3 livekit)

# If this stack's containers already run, `up -d` is a no-op for them.
# Otherwise check the ports first: Compose would fail on a taken port anyway,
# but this names all of them at once.
# A dev volume made before the stack's Postgres major (16, before #311) can't
# be opened by the new image. Stop here with the way out rather than wait on
# a container that won't start. E2E data is tmpfs, so always fresh.
if [[ "$mode" == "dev" ]]; then
  bash "$SCRIPT_DIR/pg-volume.sh" check || exit 1
fi

if [[ -n "$(compose ps --status running -q 2>/dev/null)" ]]; then
  echo "Docker infrastructure already running for $project"
else
  # shellcheck disable=SC2046
  require_ports_free "$project infrastructure" $(infra_ports)
fi
# --remove-orphans drops containers of services the Compose file no longer
# defines, such as the minio service that s3 replaced, which would otherwise
# keep holding its port.
compose up -d --remove-orphans "${INFRA_SERVICES[@]}"

# Check over TCP: on first start the image runs initdb with a temporary
# server on the Unix socket only, then restarts. A socket check can pass
# against that temporary server and fail in the restart gap.
echo "Waiting for Postgres..."
for _ in $(seq 1 60); do
  compose exec -T postgres pg_isready -h 127.0.0.1 -U meza -q 2>/dev/null && break
  sleep 1
done
compose exec -T postgres pg_isready -h 127.0.0.1 -U meza -q || {
  echo "Postgres failed to start"
  exit 1
}

echo "Waiting for Redis..."
for _ in $(seq 1 15); do
  compose exec -T redis redis-cli ping >/dev/null 2>&1 && break
  sleep 1
done
compose exec -T redis redis-cli ping >/dev/null 2>&1 || {
  echo "Redis failed to start"
  exit 1
}

# ScyllaDB listens on the container IP (not localhost), so we must resolve
# the address the same way the entrypoint and healthcheck do.
echo "Waiting for ScyllaDB..."
scylla_cqlsh='cqlsh $(grep -m1 $(hostname) /etc/hosts | awk '"'"'{print $1}'"'"')'
for _ in $(seq 1 60); do
  compose exec -T scylla bash -c "$scylla_cqlsh -e 'DESCRIBE KEYSPACES'" >/dev/null 2>&1 && break
  sleep 2
done
compose exec -T scylla bash -c "$scylla_cqlsh -e 'DESCRIBE KEYSPACES'" >/dev/null 2>&1 || {
  echo "ScyllaDB failed to start"
  exit 1
}
echo "ScyllaDB is ready"

echo ""
echo "Infrastructure ready ($project):"
echo "  PostgreSQL    localhost:$MEZA_POSTGRES_PORT"
echo "  ScyllaDB      localhost:$MEZA_SCYLLA_PORT"
echo "  Redis         localhost:$MEZA_REDIS_PORT"
echo "  NATS          localhost:$MEZA_NATS_PORT (monitoring: localhost:$MEZA_NATS_MONITOR_PORT)"
echo "  S3 (SeaweedFS) localhost:$MEZA_S3_PORT"
echo "  LiveKit       localhost:$MEZA_LIVEKIT_PORT"
