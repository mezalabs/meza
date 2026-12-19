#!/usr/bin/env bash
# Makes the working tree the one plan hashed: applies a prebuild's version
# edits (if any), then checks the content key, so a build job's artifacts are
# exactly what the key names.
#   scripts/release/apply-plan.sh desktop|mobile <bump-or-empty> <key>
set -euo pipefail
product=$1 bump=$2 want=$3
if [ -n "$bump" ]; then node scripts/release/bump-versions.mjs "--$product" "$bump"; fi
key=$(scripts/release/content-key.sh "$product")
[ "$key" = "$want" ] || { echo "::error::Content key $key, plan computed $want"; exit 1; }
