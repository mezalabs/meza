#!/usr/bin/env bash
# Fail if a Dockerfile builds with a different Go than server/go.mod declares,
# or if tools/go.mod has drifted from it. CI runs this; so can you.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

want="$(awk '$1 == "go" { print $2; exit }' server/go.mod)"
if [ -z "$want" ]; then
  echo "no go directive in server/go.mod" >&2
  exit 1
fi

status=0
tools="$(awk '$1 == "go" { print $2; exit }' tools/go.mod)"
if [ "$tools" != "$want" ]; then
  echo "tools/go.mod: go $tools, want $want (server/go.mod)" >&2
  status=1
fi

found=0
while IFS=: read -r file line text; do
  found=1
  # FROM [--platform=...] golang:<tag>[@sha256:...] [AS name]
  tag="$(sed -E 's/.*golang:([^@[:space:]]+).*/\1/' <<<"$text")"
  version="${tag%%-*}"
  if [ "$version" != "$want" ]; then
    echo "$file:$line: golang:$tag, want golang:$want-* (server/go.mod)" >&2
    status=1
  fi
done < <(grep -H -n -E '^FROM[[:space:]].*golang:' deploy/docker/Dockerfile*)

if [ "$found" = 0 ]; then
  echo "no golang images found in deploy/docker/Dockerfile*" >&2
  exit 1
fi
if [ "$status" = 0 ]; then
  echo "Go $want everywhere: server/go.mod, tools/go.mod, deploy/docker/Dockerfile*"
fi
exit "$status"
