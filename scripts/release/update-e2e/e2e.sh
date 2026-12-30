#!/usr/bin/env bash
# Installs a published desktop release on this runner and updates it to a
# staged one, the way a user's app would. Fails unless the update is offered,
# downloaded, verified, installed and reopened at the new version (Linux: only
# offered; the AppImage's in-place install isn't driven on the runner).
#
#   scripts/release/update-e2e/e2e.sh <from-version> <staged-dir> <to-version> [allusers]
#
# allusers (Windows): install <from-version> for all users, into Program
# Files, as the wizard up to 0.4.15 could. The update must upgrade it there.
#
# <staged-dir> holds the new release's files: latest*.yml and what they name.
# Served as desktop-v<to-version> on a fake github.com (fake-github.mjs).
# Needs gh (GH_TOKEN) to download <from-version>.
set -euo pipefail
from=$1 staged=$(cd "$2" && pwd) to=$3 scope=${4:-user}
here=$(cd "$(dirname "$0")" && pwd)
repo=${GITHUB_REPOSITORY:-mezalabs/meza}
work=${RUNNER_TEMP:-/tmp}/update-e2e-$from
rm -rf "$work"; mkdir -p "$work"; cd "$work"

port=47443
# MSYS_NO_PATHCONV: Git Bash on Windows would rewrite "/CN=..." as a path.
MSYS_NO_PATHCONV=1 openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=github.com" \
  -addext "subjectAltName=DNS:github.com" -keyout key.pem -out cert.pem
node "$here/fake-github.mjs" "$staged" "desktop-v$to" "$port" cert.pem key.pem > github.log 2>&1 &
server=$!
trap 'rc=$?; kill $server 2>/dev/null || true; echo "--- requests"; cat "$work/github.log"; exit $rc' EXIT

# A per-user copy, which one-click adds next to an all-users install it ignores.
per_user_copy() { ls "$LOCALAPPDATA"/Programs/*/Meza.exe 2>/dev/null; }

os=$(uname -s) wrap=()
case "$os" in
  Darwin)
    arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64
    gh release download "desktop-v$from" -R "$repo" -p "Meza-$from-mac-$arch.zip"
    rm -rf /Applications/Meza.app
    ditto -xk "Meza-$from-mac-$arch.zip" /Applications/
    xattr -dr com.apple.quarantine /Applications/Meza.app || true
    exe=/Applications/Meza.app/Contents/MacOS/Meza
    log=$HOME/Library/Logs/@meza/desktop/updater.log
    mode=install extra=()
    ;;
  MINGW*|MSYS*|CYGWIN*)
    gh release download "desktop-v$from" -R "$repo" -p "Meza-$from-win-x64.exe"
    # /S: no wizard. The app is not started; the test starts it.
    flags=/S; [ "$scope" = allusers ] && flags="/S /allusers"
    powershell -NoProfile -Command "Start-Process -Wait -FilePath '.\\Meza-$from-win-x64.exe' -ArgumentList '$flags'"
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
    gh release download "desktop-v$from" -R "$repo" -p "Meza-$from-linux-x86_64.AppImage"
    chmod +x "Meza-$from-linux-x86_64.AppImage"
    exe=$work/Meza-$from-linux-x86_64.AppImage
    export APPIMAGE_EXTRACT_AND_RUN=1 # no FUSE on runners
    log=$HOME/.config/@meza/desktop/logs/updater.log
    mode=detect extra=(--no-sandbox) wrap=(xvfb-run -a)
    ;;
esac

echo "Meza $from installed at $exe; updating to $to"
run=(node "$here/run.mjs" --exe "$exe" --log "$log" --to "$to" --mode "$mode"
  --github-port "$port" --app-output "$work/app-output.log" -- ${extra[@]+"${extra[@]}"})
${wrap[@]+"${wrap[@]}"} "${run[@]}"

# The reopened app, by its files.
case "$os" in
  Darwin)
    got=$(defaults read /Applications/Meza.app/Contents/Info.plist CFBundleShortVersionString)
    [ "$got" = "$to" ] || { echo "::error::Meza.app is $got after the update, not $to"; exit 1; }
    codesign --verify --deep --strict /Applications/Meza.app
    ;;
  MINGW*|MSYS*|CYGWIN*)
    got=$(powershell -NoProfile -Command "(Get-Item '$(cygpath -w "$exe")').VersionInfo.ProductVersion")
    got=${got%$'\r'}; got=${got%.0} # Windows adds a fourth part
    [ "$got" = "$to" ] || { echo "::error::Meza.exe is $got after the update, not $to"; exit 1; }
    if [ "$scope" = allusers ] && per_user_copy; then
      echo "::error::the update added a per-user copy instead of upgrading the all-users install"; exit 1
    fi
    ;;
esac
pkill -f "Meza" 2>/dev/null || taskkill //F //IM Meza.exe 2>/dev/null || true
echo "PASS: $from -> $to on $os"
# The workflow checks for this file, so a script that stops early can't pass.
touch "$work/passed"
