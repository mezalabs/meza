# Contributing to Meza

Thank you for your interest in contributing to Meza. This guide covers how to set up the project, run tests, and submit changes.

## Prerequisites

The versions below are pinned in `mise.toml`. With [mise](https://mise.jdx.dev),
`mise install` in the repo root installs Go, Node, pnpm and Task. Then
`task doctor` (or `bash scripts/doctor.sh` before Task is installed) checks
everything on this list and prints how to fix what's missing.

- [Go](https://go.dev/) 1.27.5
- [Node.js](https://nodejs.org/) 22.23.4 or newer (required by the Astro landing build)
- [pnpm](https://pnpm.io/) 10.29.3 (pinned in `client/package.json`)
- [Docker](https://www.docker.com/) and Docker Compose
- [Task](https://taskfile.dev/) (task runner)
- A C compiler and libvips development headers (`libvips-dev` on Debian/Ubuntu,
  `libvips` on Arch, `vips` on Homebrew). The media service is built with CGO.
- OpenSSL (`task start` creates the local dev keys with it)
- Python 3 (used by `server/security/check-offline.sh`)

Optional, depending on what you work on:

- Android: Android Studio and **JDK 21** (the Capacitor project compiles with
  Java 21; JDK 17 fails). See [docs/ANDROID_TESTING.md](docs/ANDROID_TESTING.md).
- iOS: Xcode and CocoaPods on macOS

## Getting Started

```bash
git clone https://github.com/mezalabs/meza.git
cd meza
cp .env.example .env
(cd client && pnpm install) && (cd client/e2e && pnpm exec playwright install chromium)
task start
```

This starts all infrastructure (Postgres, ScyllaDB, Redis, NATS, SeaweedFS for S3, LiveKit), runs migrations, and launches all Go services + the Vite dev server. The app will be available at `http://localhost:4080` (a git worktree gets its own ports; `task status` shows them).

The first `task start` also creates this checkout's dev keys in `.keys/`, which
git ignores: an Ed25519 key pair and random values for `MEZA_HMAC_SECRET`
(`hmac_secret`) and `MEZA_IMAGE_PROXY_SECRET` (`image_proxy_secret`). Later
starts and the E2E stack reuse them. Secrets you set yourself in `.env` are
used instead; the services refuse ones shorter than 32 characters. The auth
service also refuses the `MEZA_HMAC_SECRET` defaults that older versions of
`.env.example` shipped.

Every `task` must run inside a git checkout (the Taskfile derives its Docker
Compose project name from the repository root). See
[docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md#development-environment-docker-compose)
for ports and for working in several git worktrees.

### Pre-push hook

`task start` points git at `.githooks/` the first time it runs, unless
`core.hooksPath` is already set; `task hooks:install` does it explicitly.
Before every push the hook runs the CI checks, in parallel, for the parts of
the tree the push changes (measured from where the branch forked off the
remote's default branch):

- `server/`, `proto/` or `tools/`: `go vet`, `go test -race` and `go build` in
  `server/`.
- `client/`, `scripts/seed/` or `proto/`: `pnpm test`, `pnpm check:all` and
  `pnpm lint` in `client/`. `check:all` type-checks `scripts/seed` too, so
  install its dependencies once (`pnpm install --frozen-lockfile` there).
- Every push: the policy checks (`task check:policy`), on each pushed commit
  rather than the working tree. Each one runs only when that commit touches
  its files; `codegen` regenerates `server/gen` and `client/gen` in a scratch
  copy to compare them. A failure says how to fix it. NOT RUN is only for a
  cause you can't fix from the repo, such as no Go toolchain; CI runs the
  checks with `--strict`, where that fails too.

Two things keep a typical push to a few seconds, and a re-push of something
already checked under one:

- **A result cache.** A check that passes is recorded under a hash of its
  inputs: the git trees it reads, the hook and the toolchain (Node, or Go
  with the cgo settings and libvips). A later push with the same inputs, from
  any worktree, reports it as `(cached)` instead of running it. The checks
  run on the working tree, so a check whose paths have uncommitted or
  untracked changes always runs. Only passes are recorded, in
  `.git/meza-prepush-cache/` of the main checkout.
- **Affected-only runs.** A check that isn't cached runs on what changed
  since the merge base: `go vet`, `go test` and `go build` on the packages
  that are or import a changed package, and Vitest on the tests that import a
  changed file (`vitest related`). A change that can reach everything (a
  lockfile, a config, `go.mod`, a deleted file, a file outside a package)
  runs the full check. The `check:all` type checks run side by side and
  incrementally (`tsc --incremental`, build info in
  `node_modules/.cache/tsc/`), and `astro check` only when the landing
  package or the dependencies change.

A change to the hook itself, or `MEZA_PREPUSH_ALL=1 git push`, runs every
check in full; a cached pass of a full run still counts, since it is a
pass of the same inputs, but a pass of an affected-only run doesn't.
`MEZA_PREPUSH_NO_CACHE=1 git push` ignores the cache. CI always runs
everything. Don't bypass the hook with `--no-verify`.

The hook doesn't run `govulncheck`: in CI it is advisory (a warning and a PR
comment, never a failing check). When you change server dependencies, run it
yourself from the repo root with
`go -C tools tool govulncheck -C "$PWD/server" ./...`.

## Running Tests

```bash
# All tests
task test

# Go backend only
task test:server

# TypeScript frontend only
task test:client

# Quick unit tests (no integration)
task test:quick

# UI components in a real browser (no services needed)
task test:browser

# E2E smoke test (requires running services)
task test:e2e:smoke

# Full E2E suite
task test:e2e

# Portable server security assertions (no Docker or services needed)
server/security/check-offline.sh
```

> **Warning:** `task test:e2e`, `task test:e2e:smoke` and `task test:e2e:reset`
> delete E2E test users and their data from PostgreSQL and Redis before running.
> Use them against a local development stack, never one with data you need.
> `task test:e2e:run -- <spec>` runs specific journeys without the wipe.

If a pnpm command stops with `ERR_PNPM_VERIFY_DEPS_BEFORE_RUN`, your
`node_modules` no longer matches the lockfile. Run
`pnpm install --frozen-lockfile` in that directory and try again.

The seed tool has a focused PostgreSQL client smoke test. It requires a reachable
PostgreSQL instance but does not require migrations or other Meza services:

```bash
cd scripts/seed
corepack pnpm install --frozen-lockfile
corepack pnpm test:db
```

It uses `MEZA_POSTGRES_URL` when set and otherwise connects to the default local
Meza database
(`postgres://meza:meza@localhost:5432/meza?sslmode=disable`). The full
`task test:e2e` command runs this check before the Playwright journeys. It is
intentionally not part of the fast `task test` or pre-push checks.

To run a single Go test:

```bash
cd server && go test -v -run TestFunctionName ./cmd/auth/...
```

The store tests that need a real Postgres skip unless you name one (they
create and drop their own databases on it):

```bash
cd server && MEZA_TEST_POSTGRES_URL='postgres://meza:meza@localhost:5432/meza?sslmode=disable' \
  go test -count=1 ./internal/store/
```

## Code Style

- **Go**: `gofmt` (standard formatting), structured `slog` logging, ConnectRPC error codes
- **TypeScript**: [Biome](https://biomejs.dev/) — 2-space indent, single quotes, trailing commas
- **Protobuf**: `buf lint` (buf is a pinned `client/` devDependency)

Run linting before submitting:

```bash
cd client && pnpm lint        # Biome check
cd client && pnpm check:all   # TypeScript: root, e2e, desktop, landing, seed
cd proto && ../client/node_modules/.bin/buf lint   # Protobuf linting
```

## Making Changes

1. Fork the repository and create a branch from `main`
2. Make your changes, following existing patterns in the codebase
3. Add or update tests for your changes
4. Run `task test:e2e:smoke` before pushing
5. Open a pull request against `main`

## Pull Request Guidelines

- Keep PRs focused — one feature or fix per PR
- Include a clear description of what changed and why
- Ensure all CI checks pass
- Add tests for new functionality
- Update documentation if your change affects public APIs or architecture

## Code Generation

If you modify `.proto` files in `proto/meza/v1/`:

```bash
task gen    # needs `pnpm install` in client/ first
```

This regenerates `server/gen/` and `client/gen/` from `proto/buf.gen.yaml`
with a pinned buf and pinned plugins, so commit everything it changes. CI runs
it too and fails if the result differs from what is committed. Never edit
generated code directly.

## Dependency Updates

Dependabot opens grouped weekly PRs with a seven-day cooldown. Manual
dependency changes follow the same rules:

- **Stable releases at least seven days old.** This covers every newly
  introduced version, transitive dependencies included. Check registry
  publication dates, not commit dates. pnpm enforces this for npm packages
  (`minimum-release-age` in `client/.npmrc` and `scripts/seed/.npmrc`); Go
  modules need checking by hand.
- **Security fixes are the exception.** They may use newer stable releases, and
  the transitive versions those require once their provenance has been checked.
  Add a `minimum-release-age-exclude[]=<pkg>` line per package to the
  relevant `.npmrc` and explain it in the PR.
- **Pin narrowly.** No `go get -u` or unrelated bumps, and don't relax existing
  pnpm `overrides`.
- **One coherent package family per PR**, with breaking major versions on their
  own. Run the same checks on the base commit and on the change, and include
  both results in the PR.
- **One open change per lockfile.** `client/pnpm-lock.yaml`,
  `scripts/seed/pnpm-lock.yaml` and `server/go.mod` are independent, but
  protobuf and Connect versions must move in client and seed together (see
  [docs/CLIENT.md](docs/CLIENT.md#toolchain-map)).
- **Platform floors are deliberate.** Capacitor 7 (iOS 14, Android API 24) and
  macOS 13 for Electron. Raise them only as an explicit decision. Dependabot
  ignores major bumps of `@capacitor/*`, `@capawesome/*` and `electron`, and
  the web build pins `build.target` to Safari 14 / iOS 14.

CI doesn't build Android/iOS packages or exercise `scripts/seed`, so check
those paths by hand when a dependency touches them.

## Architecture

See `docs/ARCHITECTURE.md` for a detailed overview of the system design, service responsibilities, and data flow.

## Reporting Issues

- Use [GitHub Issues](https://github.com/mezalabs/meza/issues) for bug reports and feature requests
- For security vulnerabilities, see [SECURITY.md](SECURITY.md)
