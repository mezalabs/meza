#!/usr/bin/env bash
# Launch a packaged (unpacked) desktop app for a few seconds and check that
# exactly one main process is running: the app started, stayed up, and did not
# relaunch itself. Desktop 0.4.1 started a new copy of itself on every launch
# (see verify-bundle.mjs); this catches that class of bug in the real binary.
#
# Usage: scripts/smoke-packaged.sh <app executable> [seconds]
#   macOS: release/<version>/mac-arm64/Meza.app/Contents/MacOS/Meza
#   Linux: release/<version>/linux-unpacked/meza   (needs a display, e.g. xvfb-run)
set -euo pipefail

exe=${1:?usage: smoke-packaged.sh <app executable> [seconds]}
seconds=${2:-15}
[[ -x "$exe" ]] || { echo "not an executable: $exe" >&2; exit 2; }
# The app relaunches through process.execPath, its physical path (macOS /tmp is
# /private/tmp), so match that as well as the path we launch with.
exe_phys=$(cd "$(dirname "$exe")" && pwd -P)/$(basename "$exe")
exe=$(cd "$(dirname "$exe")" && pwd)/$(basename "$exe")

profile=$(mktemp -d)

# Main processes only: the executable itself, without Chromium's --type=
# child-process switch (Linux runs renderer/GPU/zygote from the same binary;
# macOS uses separate "Meza Helper" binaries).
main_pids() {
  ps -A -o pid= -o args= | awk -v a="$exe" -v b="$exe_phys" '
    { pid = $1; $1 = ""; sub(/^ /, "") }
    $0 ~ /--type=/ { next }
    index($0, a " ") == 1 || $0 == a || index($0, b " ") == 1 || $0 == b { print pid }'
}

cleanup() {
  local pids signal=TERM
  # A relaunch chain keeps starting processes while we kill it, so repeat until
  # none are left, switching to SIGKILL after the first round.
  for _ in $(seq 1 30); do
    pids=$(main_pids)
    [[ -z "$pids" ]] && break
    # shellcheck disable=SC2086
    kill -s "$signal" $pids 2>/dev/null || true
    signal=KILL
    sleep 0.5
  done
  if [[ -n "$(main_pids)" ]]; then
    echo "WARNING: could not stop every $exe process" >&2
  fi
  rm -rf "$profile" "$profile.log"
}
trap cleanup EXIT

if [[ -n "$(main_pids)" ]]; then
  echo "$exe is already running; stop it first" >&2
  exit 2
fi

# A throwaway profile, so the check neither reads nor holds the single-instance
# lock of a real install. --hidden keeps the window from showing.
"$exe" --user-data-dir="$profile" --hidden >"$profile.log" 2>&1 &

max=0
for ((i = 0; i < seconds; i++)); do
  sleep 1
  count=$(main_pids | wc -l | tr -d ' ')
  ((count > max)) && max=$count
  if ((count > 1)); then
    break
  fi
done
count=$(main_pids | wc -l | tr -d ' ')

echo "main processes: now $count, peak $max (after $((i < seconds ? i + 1 : seconds))s)"
if ((max > 1)); then
  echo "FAIL: the app launched more than one main process:" >&2
  ps -A -o pid= -o ppid= -o args= | grep -F "$(basename "$exe")" | grep -v -e '--type=' -e grep | head -20 >&2 || true
  sed -n '1,40p' "$profile.log" >&2
  exit 1
fi
if ((count != 1)); then
  echo "FAIL: the app is not running after ${seconds}s. Its output:" >&2
  sed -n '1,80p' "$profile.log" >&2
  exit 1
fi
echo "OK: one main process for ${seconds}s"
