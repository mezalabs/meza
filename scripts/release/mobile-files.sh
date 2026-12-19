#!/usr/bin/env bash
# Copies the mobile release files out of downloaded build artifacts and
# checks they are exactly the set a release ships.
#   scripts/release/mobile-files.sh <artifacts-dir> <out-dir>
set -euo pipefail
src=$1 out=$2
mkdir -p "$out"
find "$src" -type f \( -name "*.apk" -o -name "*.aab" -o -name "*.ipa" \) -exec cp {} "$out/" \;
ls -l "$out"
diff <(printf '%s\n' App.ipa app-release.aab app-release.apk | sort) <(ls "$out" | sort) ||
  { echo "::error::Release files differ from the expected set (< expected, > found)"; exit 1; }
