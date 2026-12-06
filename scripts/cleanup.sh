#!/usr/bin/env bash
# cleanup.sh — Stop this stack's Meza services left over from a previous run.
# Called by: task cleanup (Taskfile.yml), scripts/e2e-stack.sh
# Requires: PID_DIR environment variable
#
# Only this stack is touched: its own PID dir and its own port block (from
# scripts/ports.sh). Other worktrees' stacks keep running.
set -euo pipefail

: "${PID_DIR:?PID_DIR must be set}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
# shellcheck source=stack-lib.sh
source "$SCRIPT_DIR/stack-lib.sh"
eval "$(bash "$SCRIPT_DIR/ports.sh" "${MEZA_STACK_MODE:-dev}")"

SERVICES="gateway auth chat presence media voice notification keys"

# cwd_in_worktree PID — the process runs from inside this worktree.
cwd_in_worktree() {
  local pid=$1 cwd
  if [[ -d "/proc/$pid" ]]; then
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || return 1
  else
    cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p') || return 1
  fi
  [[ "$cwd" == "$ROOT" || "$cwd" == "$ROOT"/* ]]
}

# is_own_process PID — a live process of this stack: a binary from this
# stack's PID_DIR/bin, or a Meza dev process (go run, pnpm, Vite) running from
# this worktree. Guards against PID reuse and against other stacks.
is_own_process() {
  local pid=$1 cmdline
  kill -0 "$pid" 2>/dev/null || return 1
  cmdline=$(ps -o command= -p "$pid" 2>/dev/null) || return 1
  [[ "$cmdline" == *"$PID_DIR/bin/"* ]] && return 0
  [[ "$cmdline" =~ (go\ run.*cmd/|pnpm|vite|start\.sh) ]] || return 1
  cwd_in_worktree "$pid"
}

is_pid_alive() {
  kill -0 "$1" 2>/dev/null
}

# PID-based cleanup of this stack's previous run.
killed_pids=""
if [[ -d "$PID_DIR" ]]; then
  for name in $SERVICES vite; do
    pidfile="$PID_DIR/${name}.pid"
    [[ -f "$pidfile" && ! -L "$pidfile" ]] || continue
    pid=$(cat "$pidfile")
    [[ "$pid" =~ ^[0-9]+$ ]] || { rm -f "$pidfile"; continue; }
    (( pid > 1 )) || { rm -f "$pidfile"; continue; }
    if is_own_process "$pid"; then
      kill -- -"$pid" 2>/dev/null || true
      echo "  Stopping $name (PID $pid)"
      killed_pids="$killed_pids $pid"
    fi
    rm -f "$pidfile"
  done
fi

# Shared wait: 3 seconds max total, then SIGKILL survivors
if [[ -n "$killed_pids" ]]; then
  for _ in 1 2 3; do
    alive=false
    for pid in $killed_pids; do
      is_pid_alive "$pid" && alive=true && break
    done
    $alive || break
    sleep 1
  done
  for pid in $killed_pids; do
    is_pid_alive "$pid" && kill -9 -- -"$pid" 2>/dev/null || true
  done
fi

# Port scan fallback for this stack's orphans without PID files. Anything else
# on these ports is reported, never killed.
# shellcheck disable=SC2046
for port in $(service_ports); do
  pids=$(lsof -ti "tcp:$port" -sTCP:LISTEN 2>/dev/null) || true
  [[ -z "$pids" ]] && continue
  echo "$pids" | while read -r pid; do
    if is_own_process "$pid"; then
      kill "$pid" 2>/dev/null || true
      echo "  Stopped orphan on :$port (PID $pid)"
    else
      echo "  WARNING: Port :$port in use by a process outside this stack (PID $pid)"
    fi
  done
done

# Drop this stack's PID dir if nothing is left running from it.
if [[ -d "$PID_DIR" ]] && ! ls "$PID_DIR"/*.pid 1>/dev/null 2>&1; then
  rm -rf "$PID_DIR"
fi
