#!/usr/bin/env bash
# Check that this machine can build, test and run Meza, and print how to fix
# what is missing. `task doctor` runs it. Exits 1 if a required check fails;
# optional ones (Android, E2E) only warn.
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "Run this inside a git checkout of Meza." >&2
  exit 1
}
cd "$ROOT"
# shellcheck source=stack-lib.sh
source scripts/stack-lib.sh

if [ -t 1 ]; then
  OK=$'\e[32m✓\e[0m' BAD=$'\e[31m✗\e[0m' WARN=$'\e[33m!\e[0m'
else
  OK='ok  ' BAD='FAIL' WARN='warn'
fi
failed=0

pass() { printf '  %s %s\n' "$OK" "$1"; }
fail() {
  printf '  %s %s\n' "$BAD" "$1"
  [ -n "${2:-}" ] && printf '      → %s\n' "$2"
  failed=1
}
warn() {
  printf '  %s %s\n' "$WARN" "$1"
  [ -n "${2:-}" ] && printf '      → %s\n' "$2"
}
have() { command -v "$1" >/dev/null 2>&1; }

# The package to install for a library, per package manager.
pkg_hint() { # debian arch fedora brew
  if have apt-get; then echo "sudo apt-get install $1"
  elif have pacman; then echo "sudo pacman -S $2"
  elif have dnf; then echo "sudo dnf install $3"
  elif have brew; then echo "brew install $4"
  else echo "install $1 (Debian name) with your package manager"
  fi
}

# version_ge A B: A >= B for dotted numeric versions.
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }

MISE_HINT="mise install (versions in mise.toml), or install it yourself"

echo "Toolchain"
want_go="$(awk '$1 == "go" { print $2; exit }' server/go.mod)"
if have go; then
  got_go="$(go env GOVERSION 2>/dev/null)"; got_go="${got_go#go}"; got_go="${got_go%%-*}"
  if [ "$got_go" = "$want_go" ]; then pass "Go $got_go"
  else fail "Go $got_go, server/go.mod wants $want_go" "$MISE_HINT"
  fi
else
  fail "Go not found (need $want_go)" "$MISE_HINT"
fi

want_node="$(awk -F'"' '$1 ~ /^node *= */ { print $2 }' mise.toml)"
if have node; then
  got_node="$(node --version)"; got_node="${got_node#v}"
  if version_ge "$got_node" "$want_node"; then pass "Node $got_node (need ≥ $want_node; CI uses 22)"
  else fail "Node $got_node, need ≥ $want_node" "$MISE_HINT"
  fi
else
  fail "Node not found (need ≥ $want_node)" "$MISE_HINT"
fi

want_pnpm="$(sed -nE 's/.*"packageManager": *"pnpm@([^"+]+).*/\1/p' client/package.json)"
if have pnpm; then
  got_pnpm="$(cd client && pnpm --version 2>/dev/null)"
  if [ "$got_pnpm" = "$want_pnpm" ]; then pass "pnpm $got_pnpm"
  else fail "pnpm $got_pnpm, client/package.json wants $want_pnpm" "$MISE_HINT"
  fi
else
  fail "pnpm not found (need $want_pnpm)" "$MISE_HINT"
fi

# Some distributions (Arch) ship Task as go-task.
task_bin="$(command -v task || command -v go-task || true)"
if [ -n "$task_bin" ]; then pass "Task $("$task_bin" --version 2>/dev/null | sed -E 's/^Task version: //; s/^v//')"
else fail "Task not found" "$MISE_HINT"
fi

if have docker && docker compose version >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then pass "Docker and Compose"
  else fail "Docker is installed but the daemon isn't reachable" "start Docker, and check your user can use it (docker info)"
  fi
else
  fail "Docker with the Compose plugin not found" "https://docs.docker.com/engine/install/"
fi

if openssl genpkey -algorithm Ed25519 >/dev/null 2>&1; then pass "OpenSSL (dev keys)"
elif have openssl; then fail "openssl can't create Ed25519 keys" "$(pkg_hint openssl openssl openssl openssl), and put it first on PATH"
else fail "openssl not found (task start creates the dev keys with it)" "$(pkg_hint openssl openssl openssl openssl)"
fi

if have python3; then pass "Python 3 (server/security/check-offline.sh)"
else fail "python3 not found" "$(pkg_hint python3 python python3 python)"
fi

echo
echo "Media service (CGO)"
cc="${CC:-cc}"
if have "$cc" || have gcc || have clang; then pass "C compiler"
else fail "No C compiler (cc, gcc or clang)" "$(pkg_hint build-essential base-devel gcc 'Xcode Command Line Tools: xcode-select --install')"
fi
if have pkg-config && pkg-config --exists vips; then pass "libvips $(pkg-config --modversion vips)"
elif have pkg-config; then fail "libvips development files not found" "$(pkg_hint libvips-dev libvips vips-devel vips)"
else fail "pkg-config not found, so libvips can't be checked" "$(pkg_hint 'pkg-config libvips-dev' 'pkgconf libvips' 'pkgconf vips-devel' 'pkg-config vips')"
fi

echo
echo "Repository"
hooks="$(git config --get core.hooksPath || true)"
if [ "$hooks" = ".githooks" ]; then pass "pre-push hook installed"
else fail "pre-push hook not installed (core.hooksPath is '${hooks:-unset}')" "task hooks:install"
fi
if [ -x client/node_modules/.bin/buf ]; then pass "client dependencies (buf $(client/node_modules/.bin/buf --version 2>/dev/null))"
else fail "client dependencies not installed" "(cd client && pnpm install --frozen-lockfile)"
fi
if [ -d scripts/seed/node_modules ]; then pass "scripts/seed dependencies"
else fail "scripts/seed dependencies not installed (pnpm check:all needs them)" "(cd scripts/seed && pnpm install --frozen-lockfile)"
fi
if [ -f .env ]; then pass ".env present"
else fail ".env missing" "cp .env.example .env"
fi
find_hmac_secret "$ROOT"
if [ -n "$HMAC_SECRET" ] && hmac_secret_long_enough "$HMAC_SECRET"; then pass "MEZA_HMAC_SECRET set (in $HMAC_SECRET_SOURCE)"
elif [ -n "$HMAC_SECRET" ]; then
  fail "MEZA_HMAC_SECRET in $HMAC_SECRET_SOURCE is shorter than 32 characters, which the auth service refuses" \
    "remove it and 'task start' generates one, or set a longer one (openssl rand -hex 32)"
elif [ -n "$HMAC_SECRET_SOURCE" ]; then
  fail "MEZA_HMAC_SECRET in $HMAC_SECRET_SOURCE is a published default, which the auth service refuses" \
    "task start (generates a random one in .keys/hmac_secret and uses that)"
else fail "MEZA_HMAC_SECRET not generated yet" "task start (generates a random one in .keys/hmac_secret)"
fi
# A dev volume from an older Postgres major (16, before #311) stops task start.
# Checked only with Docker up and the image already pulled.
if have docker && docker info >/dev/null 2>&1; then
  pg_out="$(bash scripts/pg-volume.sh check --no-pull 2>&1)"
  case $? in
    0) if [ -n "$pg_out" ]; then warn "Postgres volume not checked: ${pg_out#note: }"
       else pass "Postgres volume (absent or on the stack's major)"
       fi ;;
    2) fail "$(printf '%s\n' "$pg_out" | sed -n "1s/^ERROR: //p")" \
         "task db:upgrade (keeps a backup), or task db:wipe to start empty" ;;
    *) warn "Postgres volume check failed: $pg_out" ;;
  esac
fi

echo
echo "Optional"
if [ -d client/e2e/node_modules ] || [ -d client/node_modules/@playwright/test ]; then
  missing="$(cd client/e2e && pnpm exec playwright install --dry-run chromium 2>/dev/null |
    sed -nE 's/^ *Install location: *//p' | grep -v ffmpeg | while read -r dir; do [ -d "$dir" ] || echo "$dir"; done)"
  if [ -z "$missing" ]; then pass "Playwright Chromium (E2E)"
  else warn "Playwright Chromium not installed for this Playwright version (E2E)" "(cd client/e2e && pnpm exec playwright install chromium)"
  fi
else
  warn "Playwright not installed, so E2E can't run" "(cd client && pnpm install --frozen-lockfile), then (cd client/e2e && pnpm exec playwright install chromium)"
fi
if have java; then
  jv="$(java -version 2>&1 | sed -nE '1s/.*version "([0-9]+).*/\1/p')"
  if [ "$jv" = "21" ]; then pass "JDK 21 (Android)"
  else warn "JDK $jv found; the Android build needs JDK 21 (17 fails at assembleDebug)" "install JDK 21 and point JAVA_HOME at it (Android only)"
  fi
else
  warn "No JDK; the Android build needs JDK 21" "install JDK 21 (Android only)"
fi
if have govulncheck; then
  warn "govulncheck on PATH is not what CI runs" "CI and the hook use: go -C tools tool govulncheck -C \"\$PWD/server\" ./..."
fi

echo
if [ "$failed" = 0 ]; then
  echo "Ready. Run 'task start' to bring up the stack."
else
  echo "Fix the failed checks above, then run 'task doctor' again."
fi
exit "$failed"
