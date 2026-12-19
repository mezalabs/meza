#!/usr/bin/env bash
# Looks for a trusted build of a content key and prints one of
#   hit <run-id>       a finished, successful run built it
#   pending <run-id>   a run building it is still going
#   miss
# Trusted means: this product's release workflow, started by a push or a
# dispatch in this repository (never a pull request or a fork), and, for a
# hit, concluded with success. Every building run uploads a
# prebuild-<product>-<key> marker as it starts; the marker alone proves
# nothing, the run's own record does. A run whose record can't be read is
# skipped, so an API error means a build, never a failed release.
#   scripts/release/find-prebuild.sh desktop|mobile <key>
set -euo pipefail
product=$1 key=$2
repo=$GITHUB_REPOSITORY
pending=
for run in $(gh api "repos/$repo/actions/artifacts?name=prebuild-$product-$key&per_page=100" \
  -q '.artifacts[] | select(.expired | not) | .workflow_run.id' | sort -u); do
  [ "$run" = "${GITHUB_RUN_ID:-}" ] && continue
  read -r path event head status conclusion < <(gh api "repos/$repo/actions/runs/$run" \
    -q '"\(.path) \(.event) \(.head_repository.full_name) \(.status) \(.conclusion)"') || continue
  [ "$path" = ".github/workflows/$product-release.yml" ] || continue
  [ "$event" = push ] || [ "$event" = workflow_dispatch ] || continue
  [ "$head" = "$repo" ] || continue
  if [ "$status" = completed ]; then
    [ "$conclusion" = success ] && { echo "hit $run"; exit 0; }
  else
    pending=$run
  fi
done
if [ -n "$pending" ]; then echo "pending $pending"; else echo miss; fi
