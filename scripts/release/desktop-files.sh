#!/usr/bin/env bash
# Copies the desktop release files out of downloaded build artifacts and
# checks they are exactly the set a release ships, for one version.
#   scripts/release/desktop-files.sh <artifacts-dir> <out-dir> <version>
set -euo pipefail
src=$1 out=$2 v=$3
mkdir -p "$out"
find "$src" -type f \( \
  -name "*.dmg" -o -name "*.zip" -o -name "*.exe" \
  -o -name "*.AppImage" -o -name "*.deb" \
  -o -name "latest*.yml" -o -name "latest*.yaml" \
\) ! -name "elevate.exe" ! -name "Meza.exe" -exec cp {} "$out/" \;
ls -l "$out"
expected="latest-linux.yml latest-mac.yml latest.yml
Meza-$v-linux-amd64.deb Meza-$v-linux-x86_64.AppImage
Meza-$v-mac-arm64.dmg Meza-$v-mac-arm64.zip Meza-$v-mac-x64.dmg Meza-$v-mac-x64.zip
Meza-$v-win-x64.exe"
diff <(echo $expected | tr ' ' '\n' | sort) <(ls "$out" | sort) ||
  { echo "::error::Release files differ from the expected set (< expected, > found)"; exit 1; }
for feed in "$out"/latest*.yml; do
  grep -qx "version: $v" "$feed" || { echo "::error::$(basename "$feed") is not for $v"; exit 1; }
done
grep -qx 'minimumSystemVersion: "22.0.0"' "$out/latest-mac.yml" ||
  { echo "::error::latest-mac.yml lost its macOS floor"; exit 1; }
