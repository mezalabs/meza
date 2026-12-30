#!/usr/bin/env bash
# Looks for a trusted build of a content key and prints one of
#   hit <run-id>       a finished, successful run built it
#   pending <run-id>   a run building it is still going
#   miss
# Trusted means: this product's release workflow, started by a push or a
# dispatch in this repository (never a pull request or a fork), and, for a
# hit, concluded with success. Every building run uploads a
# prebuild-<product>-<key> marker as it starts; the marker alone proves
# nothing, the run's own record does. The run must also have run this very
# workflow file, its build and update test (desktop) and scripts/release (same
# blobs as HEAD here): those compute
# the key from the tree they build and check it in every build job, so a run
# of an edited workflow on some branch can't pass off its artifacts under a
# key it didn't build. A run whose record can't be read is skipped, so an
# API error means a build, never a failed release.
#   scripts/release/find-prebuild.sh desktop|mobile <key>
set -euo pipefail
product=$1 key=$2
repo=$GITHUB_REPOSITORY
workflow=.github/workflows/$product-release.yml
# Desktop's release also runs its build and its update test, workflows of
# their own.
gate=()
[ "$product" = desktop ] && gate=(.github/workflows/desktop-build.yml .github/workflows/desktop-update-e2e.yml)
blob() { git rev-parse "HEAD:$1"; }
want="$(blob "$workflow") $(git rev-parse HEAD:scripts/release)"
for g in ${gate[@]+"${gate[@]}"}; do want="$want $(blob "$g")"; done
pending=
for run in $(gh api "repos/$repo/actions/artifacts?name=prebuild-$product-$key&per_page=100" \
  -q '.artifacts[] | select(.expired | not) | .workflow_run.id' | sort -u); do
  [ "$run" = "${GITHUB_RUN_ID:-}" ] && continue
  read -r path event head sha status conclusion < <(gh api "repos/$repo/actions/runs/$run" \
    -q '"\(.path) \(.event) \(.head_repository.full_name) \(.head_sha) \(.status) \(.conclusion)"') || continue
  [ "$path" = "$workflow" ] || continue
  [ "$event" = push ] || [ "$event" = workflow_dispatch ] || continue
  [ "$head" = "$repo" ] || continue
  got="$(gh api "repos/$repo/contents/$workflow?ref=$sha" -q .sha) $(gh api "repos/$repo/contents/scripts?ref=$sha" \
    -q '.[] | select(.path == "scripts/release") | .sha')" || continue
  ok=true
  for g in ${gate[@]+"${gate[@]}"}; do
    got="$got $(gh api "repos/$repo/contents/$g?ref=$sha" -q .sha)" || { ok=false; break; }
  done
  $ok || continue
  [ "$got" = "$want" ] || continue
  if [ "$status" = completed ]; then
    [ "$conclusion" = success ] && { echo "hit $run"; exit 0; }
  else
    pending=$run
  fi
done
if [ -n "$pending" ]; then echo "pending $pending"; else echo miss; fi
