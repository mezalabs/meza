#!/usr/bin/env bash
# Regenerate server/gen and client/gen from proto/ with the pinned toolchain
# (proto/buf.gen.yaml), and the client's permission bits from
# server/internal/permissions. Called by `task gen` and by CI, which fails if
# the result differs from what is committed.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
BUF="$ROOT/client/node_modules/.bin/buf"

if [ ! -x "$BUF" ] || [ ! -x "$ROOT/client/node_modules/.bin/protoc-gen-es" ]; then
  echo "buf / protoc-gen-es not installed. Run: (cd client && pnpm install --frozen-lockfile)" >&2
  exit 1
fi

# Start from empty output trees so files for removed protos don't linger.
rm -rf "$ROOT/server/gen/meza" "$ROOT/client/gen/meza"

cd "$ROOT/proto"
"$BUF" generate

# client/packages/core/src/store/permissions.gen.ts
cd "$ROOT/server"
go generate ./internal/permissions/
