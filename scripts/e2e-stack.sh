#!/usr/bin/env bash
# e2e-stack.sh — Run Playwright against a throwaway stack of its own.
# Called by: task test:e2e, task test:e2e:smoke
#
# Usage: bash scripts/e2e-stack.sh [playwright args...]
#
# Brings up the Compose project meza-e2e-<worktree> (tmpfs data, the E2E port
# block from scripts/ports.sh), migrates it, starts the services and Vite on
# that block, wipes E2E data in it, runs Playwright, then tears it all down.
# Dev stacks, this worktree's included, are never touched.
#
# MEZA_E2E_RUN=screenshots runs the store screenshot capture instead
# (client/e2e/screenshots).
#
# MEZA_E2E_KEEP=1 leaves the stack running afterwards for debugging; stop it
# with `task test:e2e:down`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
cd "$ROOT"
# shellcheck source=stack-lib.sh
source "$SCRIPT_DIR/stack-lib.sh"

export MEZA_STACK_MODE=e2e
eval "$(bash "$SCRIPT_DIR/ports.sh" e2e)"
export COMPOSE_PROJECT="$MEZA_STACK_ID"
export PID_DIR
PID_DIR="$(meza_runtime_dir)/$MEZA_STACK_ID"

# Absolute paths: the script cds into client/e2e before Playwright, and
# teardown runs from there.
compose() {
  docker compose -p "$COMPOSE_PROJECT" \
    -f "$ROOT/deploy/docker/docker-compose.yml" \
    -f "$ROOT/deploy/docker/docker-compose.e2e.yml" "$@"
}

# Outside client/e2e/test-results, which Playwright empties when it starts.
STACK_LOG="$(meza_runtime_dir)/$MEZA_STACK_ID.log"
start_pid=""

teardown() {
  local status=$?
  set +e
  # A second Ctrl+C must not cut the teardown short.
  trap '' INT TERM
  cd "$ROOT" || exit 1
  if [[ "${MEZA_E2E_KEEP:-0}" == "1" ]]; then
    echo ""
    echo "MEZA_E2E_KEEP=1: leaving $COMPOSE_PROJECT running at $BASE_URL"
    echo "  Stop it with: task test:e2e:down"
    if [[ -n "$start_pid" ]]; then
      echo "  Services run under PID $start_pid (log: $STACK_LOG)"
      disown "$start_pid" 2>/dev/null
    fi
    exit "$status"
  fi
  echo ""
  echo "Tearing down $COMPOSE_PROJECT..."
  if [[ -n "$start_pid" ]] && kill -0 "$start_pid" 2>/dev/null; then
    # start.sh stops its services and Vite on TERM. Give it 15s, then
    # cleanup.sh below kills whatever is left by PID file and port.
    kill -TERM "$start_pid" 2>/dev/null
    (sleep 15 && kill -KILL "$start_pid" 2>/dev/null) &
    local watchdog=$!
    wait "$start_pid" 2>/dev/null
    kill "$watchdog" 2>/dev/null
  fi
  bash "$SCRIPT_DIR/cleanup.sh" >/dev/null 2>&1
  if ! compose down -v --remove-orphans >/dev/null 2>&1; then
    echo "WARNING: could not remove $COMPOSE_PROJECT. Retrying with output:" >&2
    compose down -v --remove-orphans >&2 || {
      echo "  Stop it with: task test:e2e:down" >&2
      [[ "$status" == 0 ]] && status=1
    }
  fi
  exit "$status"
}
trap teardown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "E2E stack: $COMPOSE_PROJECT at $BASE_URL"

# A leftover from an interrupted run (or MEZA_E2E_KEEP) would hold the ports
# and stale data. Start from nothing.
bash "$SCRIPT_DIR/cleanup.sh"
compose down -v --remove-orphans >/dev/null 2>&1 || true

bash "$SCRIPT_DIR/infra-up.sh" e2e

echo "Running migrations..."
(cd server && go run ./cmd/migrate)

mkdir -p "$(dirname "$STACK_LOG")"
echo "Starting services (log: $STACK_LOG)..."
MEZA_SKIP_SEED=1 bash "$SCRIPT_DIR/start.sh" >"$STACK_LOG" 2>&1 &
start_pid=$!

# Wait for Vite to serve this stack's identity. global-setup.ts repeats the
# check, together with the service health checks.
echo "Waiting for $BASE_URL..."
for _ in $(seq 1 240); do
  if ! kill -0 "$start_pid" 2>/dev/null; then
    echo "ERROR: the services exited early. Last lines of $STACK_LOG:" >&2
    tail -n 40 "$STACK_LOG" >&2
    exit 1
  fi
  if curl -fsS "$BASE_URL/__meza/stack.json" 2>/dev/null | grep -q "\"$MEZA_STACK_ID\""; then
    break
  fi
  sleep 1
done
curl -fsS "$BASE_URL/__meza/stack.json" 2>/dev/null | grep -q "\"$MEZA_STACK_ID\"" || {
  echo "ERROR: $BASE_URL did not come up as $MEZA_STACK_ID. Last lines of $STACK_LOG:" >&2
  tail -n 40 "$STACK_LOG" >&2
  exit 1
}

echo "Checking the seed script's database access..."
(cd scripts/seed && pnpm install --frozen-lockfile --silent && pnpm test:db)

# MEZA_E2E_RUN=screenshots (task screenshots) seeds the showcase data and
# captures the store screenshots instead of running the journeys.
if [[ "${MEZA_E2E_RUN:-journeys}" == "screenshots" ]]; then
  echo "Seeding showcase data..."
  (cd scripts/seed && pnpm exec tsx src/index.ts showcase)
  cd client/e2e
  pnpm exec playwright test -c screenshots/playwright.config.ts "$@"
  exit
fi

cd client/e2e
pnpm exec tsx helpers/nuke.ts
pnpm exec playwright test --project=setup --project=chromium --project=teardown "$@"
