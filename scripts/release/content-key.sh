#!/usr/bin/env bash
# Prints the content key of a release build: a hash of every file the
# product's release build reads, taken from the working tree (version edits
# included). A prebuild and the release commit with the same key build the
# same thing, so the release can promote the prebuild's artifacts.
#   scripts/release/content-key.sh desktop|mobile
set -euo pipefail
case "${1:-}" in
  # Desktop's release also runs its build and its update test, workflows of
  # their own.
  desktop) other=client/packages/mobile/ gate=(.github/workflows/desktop-build.yml .github/workflows/desktop-update-e2e.yml) ;;
  mobile) other=client/packages/desktop/ gate=() ;;
  *) echo "usage: $0 desktop|mobile" >&2; exit 2 ;;
esac
# Stage the working tree in a copy of the index, so the real one is untouched
# and only files changed since checkout are hashed again. -p keeps the index's
# mtime: git re-reads a file whose mtime is not older than the index's, which
# is how it notices a same-size edit (0.4.17 to 0.4.18) made within a second of
# the checkout. A copy with a newer mtime would hide that edit.
index=$(mktemp)
trap 'rm -f "$index"' EXIT
cp -p "$(git rev-parse --git-path index)" "$index"
export GIT_INDEX_FILE=$index
git add -u -- client
tree=$(git write-tree)
git ls-tree -r "$tree" -- client ".github/workflows/$1-release.yml" ${gate[@]+"${gate[@]}"} scripts/release |
  grep -vF "	$other" |
  git hash-object --stdin
