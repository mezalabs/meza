#!/usr/bin/env bash
# Installs a published desktop release on this runner and updates it to a
# staged one, the way a user's app would. Fails unless the update is offered,
# downloaded, verified, installed and reopened at the new version (Linux: only
# offered, since the app there only tells the user).
#
#   scripts/release/update-e2e/e2e.sh <from-version> <staged-dir> <to-version> [allusers]
#
# allusers (Windows): install <from-version> for all users, into Program
# Files, as the wizard up to 0.4.15 could. The update must upgrade it there.
#
# <staged-dir> holds the new release's files: latest*.yml and what they name.
# Served as desktop-v<to-version> on a fake github.com (fake-github.mjs).
# Needs gh (GH_TOKEN) to download <from-version>.
#
# FROM_DIR=<dir>: install <from-version> from the release files there (a
# branch build) instead of the published release. With allusers, the last
# wizard (ALLUSERS_SEED, 0.4.15) installs for all users first, and the build
# must upgrade that install in place, as it does for users who have one.
#
# UPDATE_PATH=quit: in place of "Restart to update", quit the app normally
# with the update ready. The update must install, and the app must not reopen.
set -euo pipefail
from=$1 staged=$(cd "$2" && pwd) to=$3 scope=${4:-user}
from_dir=${FROM_DIR:+$(cd "$FROM_DIR" && pwd)}
update_path=${UPDATE_PATH:-restart}
case "$update_path" in restart|quit) ;; *) echo "UPDATE_PATH: restart or quit" >&2; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
repo=${GITHUB_REPOSITORY:-mezalabs/meza}
work=${RUNNER_TEMP:-/tmp}/update-e2e-$from
rm -rf "$work"; mkdir -p "$work"; cd "$work"

port=47443
# MSYS_NO_PATHCONV: Git Bash on Windows would rewrite "/CN=..." as a path.
MSYS_NO_PATHCONV=1 openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=github.com" \
  -addext "subjectAltName=DNS:github.com" -keyout key.pem -out cert.pem
node "$here/fake-github.mjs" "$staged" "desktop-v$to" "$port" cert.pem key.pem "$work/slow" > github.log 2>&1 &
server=$!
trap 'rc=$?; kill $server 2>/dev/null || true; echo "--- requests"; cat "$work/github.log"; exit $rc' EXIT

# A per-user copy, which one-click adds next to an all-users install it ignores.
per_user_copy() { ls "$LOCALAPPDATA"/Programs/*/Meza.exe 2>/dev/null; }

# A release file of <version>: from FROM_DIR for <from-version> when set, else
# the published release.
fetch() { # <version> <file>
  if [ -n "$from_dir" ] && [ "$1" = "$from" ]; then cp "$from_dir/$2" .
  else gh release download "desktop-v$1" -R "$repo" -p "$2"; fi
}

# Runs a Windows installer silently and waits for it.
win_install() { # <installer> <flags>
  powershell -NoProfile -Command "Start-Process -Wait -FilePath '.\\$1' -ArgumentList '$2'"
}

# The installed app's version, by its files; empty while it can't be read.
installed_version() {
  case "$os" in
    Darwin) defaults read /Applications/Meza.app/Contents/Info.plist CFBundleShortVersionString 2>/dev/null || true ;;
    MINGW*|MSYS*|CYGWIN*)
      local v
      v=$(powershell -NoProfile -Command "(Get-Item '$(cygpath -w "$exe")').VersionInfo.ProductVersion" 2>/dev/null || true)
      v=${v%$'\r'}; echo "${v%.0}" ;; # Windows adds a fourth part
  esac
}

# Meza processes still running.
running() {
  case "$os" in
    Darwin) pgrep -fl /Applications/Meza.app/ || true ;;
    MINGW*|MSYS*|CYGWIN*) tasklist //FI "IMAGENAME eq Meza.exe" //NH | grep -i 'Meza.exe' || true ;;
  esac
}

# Launches of the app, by the first line each writes to updater.log.
launches() { grep -c '\] Meza .* on ' "$log" 2>/dev/null || true; }

os=$(uname -s) wrap=()
case "$os" in
  Darwin)
    arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64
    fetch "$from" "Meza-$from-mac-$arch.zip"
    rm -rf /Applications/Meza.app
    ditto -xk "Meza-$from-mac-$arch.zip" /Applications/
    xattr -dr com.apple.quarantine /Applications/Meza.app || true
    if [ -n "$from_dir" ]; then
      # Squirrel.Mac only installs an update signed like the running app, so
      # a test of unsigned builds would prove nothing.
      codesign --verify --deep --strict /Applications/Meza.app
      sig=$(codesign -dvv /Applications/Meza.app 2>&1) || true
      grep -q '^Authority=Developer ID Application' <<<"$sig" ||
        { echo "::error::Meza $from is not signed with a Developer ID"; echo "$sig"; exit 1; }
    fi
    exe=/Applications/Meza.app/Contents/MacOS/Meza
    log=$HOME/Library/Logs/@meza/desktop/updater.log
    mode=install extra=()
    ;;
  MINGW*|MSYS*|CYGWIN*)
    fetch "$from" "Meza-$from-win-x64.exe"
    # /S: no wizard. The app is not started; the test starts it.
    if [ "$scope" = allusers ] && [ -n "$from_dir" ]; then
      # The build is one-click, per user: it upgrades an all-users install
      # but can't make one. The last wizard makes it.
      seed=${ALLUSERS_SEED:-0.4.15}
      fetch "$seed" "Meza-$seed-win-x64.exe"
      win_install "Meza-$seed-win-x64.exe" "/S /allusers"
      win_install "Meza-$from-win-x64.exe" /S
    else
      flags=/S; [ "$scope" = allusers ] && flags="/S /allusers"
      win_install "Meza-$from-win-x64.exe" "$flags"
    fi
    if [ "$scope" = allusers ]; then
      exe=$(ls "$PROGRAMFILES"/Meza/Meza.exe 2>/dev/null | head -1)
      # One-click would add a per-user copy instead of upgrading this one.
      ! per_user_copy || { echo "::error::per-user copy present"; exit 1; }
    else
      exe=$(per_user_copy | head -1)
    fi
    [ -n "$exe" ] || { echo "::error::Meza $from did not install"; exit 1; }
    log=$APPDATA/@meza/desktop/logs/updater.log
    mode=install extra=()
    ;;
  Linux)
    fetch "$from" "Meza-$from-linux-x86_64.AppImage"
    chmod +x "Meza-$from-linux-x86_64.AppImage"
    exe=$work/Meza-$from-linux-x86_64.AppImage
    export APPIMAGE_EXTRACT_AND_RUN=1 # no FUSE on runners
    log=$HOME/.config/@meza/desktop/logs/updater.log
    mode=detect extra=(--no-sandbox) wrap=(xvfb-run -a)
    ;;
esac

got=$(installed_version)
[ "$os" = Linux ] || [ "$got" = "$from" ] || { echo "::error::installed $got, not $from"; exit 1; }
[ "$mode" = install ] && [ "$update_path" = quit ] && mode=quit
echo "Meza $from installed at $exe; updating to $to ($mode)"
before=$(launches)
run=(node "$here/run.mjs" --exe "$exe" --log "$log" --to "$to" --mode "$mode"
  --github-port "$port" --app-output "$work/app-output.log" --slow-flag "$work/slow"
  -- ${extra[@]+"${extra[@]}"})
${wrap[@]+"${wrap[@]}"} "${run[@]}"

if [ "$mode" = quit ]; then
  # The app has quit. The update installs after it (Squirrel's ShipIt on
  # macOS, the silent installer on Windows), and nothing reopens it.
  deadline=$((SECONDS + 300))
  until [ "$(installed_version)" = "$to" ]; do
    [ $SECONDS -lt $deadline ] || { echo "::error::still $(installed_version) 5 minutes after quitting with $to ready"; exit 1; }
    sleep 5
  done
  echo "installed $to after quitting; checking it stays closed"
  sleep 45
  if [ -n "$(running)" ]; then echo "::error::Meza reopened after a normal quit:"; running; exit 1; fi
  after=$(launches)
  [ "$after" = "$((before + 1))" ] ||
    { echo "::error::Meza started $((after - before)) times, expected only the test's launch"; tail -40 "$log"; exit 1; }
  echo "PASS: $to installed on quit, app stayed closed"
fi

# The reopened app, by its files.
case "$os" in
  Darwin)
    got=$(defaults read /Applications/Meza.app/Contents/Info.plist CFBundleShortVersionString)
    [ "$got" = "$to" ] || { echo "::error::Meza.app is $got after the update, not $to"; exit 1; }
    codesign --verify --deep --strict /Applications/Meza.app
    ;;
  MINGW*|MSYS*|CYGWIN*)
    got=$(installed_version)
    [ "$got" = "$to" ] || { echo "::error::Meza.exe is $got after the update, not $to"; exit 1; }
    if [ "$scope" = allusers ] && per_user_copy; then
      echo "::error::the update added a per-user copy instead of upgrading the all-users install"; exit 1
    fi
    ;;
esac
pkill -f "Meza" 2>/dev/null || taskkill //F //IM Meza.exe 2>/dev/null || true
echo "PASS: $from -> $to on $os ($update_path)"
# The workflow checks for this file, so a script that stops early can't pass.
touch "$work/passed"
