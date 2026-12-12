# AGENTS.md

Instructions for AI coding agents (and humans) working in this repository.
Human-oriented setup lives in [CONTRIBUTING.md](CONTRIBUTING.md); deeper
references are in [docs/](docs/).

## Project Overview

Meza is an end-to-end encrypted, real-time chat platform. Go backend (8
microservices over NATS), TypeScript/React frontend (web, desktop via Electron,
mobile via Capacitor). Infrastructure: PostgreSQL, ScyllaDB, Redis, NATS,
SeaweedFS (S3), LiveKit.

Read the actual implementation before reasoning about crypto: Meza uses a
static per-channel key model with ECIES key wrapping (see
[docs/ENCRYPTION.md](docs/ENCRYPTION.md)), not MLS or the Signal protocol. Don't
infer protocols from field names.

## Setup

See [CONTRIBUTING.md § Prerequisites](CONTRIBUTING.md#prerequisites).
`mise install` installs the pinned Go, Node, pnpm and Task (`mise.toml`), and
`task doctor` checks the rest and prints a fix for each failure. Things that
commonly bite on a fresh machine:

- `task start` enables the pre-push hook when `core.hooksPath` is unset. If
  you never run it, or another hooks path is set, run `task hooks:install`.
- `cd client/e2e && pnpm exec playwright install chromium`. Playwright browsers
  are not installed by `pnpm install`.
- The media service needs CGO, a C compiler and libvips development headers.
- Every `task` needs to run inside a real git checkout. The Taskfile derives
  its Docker project name, and with it the stack's host ports, from
  `git rev-parse --show-toplevel`.
- Each worktree runs its own stack on its own ports, side by side with the
  others. The main checkout keeps 4080/8080/5432...; worktree `T-N` uses the
  block starting at `10000 + 100 × N` (Vite at `+10`). `task status` prints
  them. Never hard-code a port in scripts or tests: read the `MEZA_*_PORT` and
  `BASE_URL` variables that `scripts/ports.sh` exports. See
  [docs/INFRASTRUCTURE.md § Running more than one stack](docs/INFRASTRUCTURE.md#running-more-than-one-stack).
- `pnpm run`, `exec` and `test` refuse to start when `node_modules` doesn't
  match the lockfile (`ERR_PNPM_VERIFY_DEPS_BEFORE_RUN`). Run
  `pnpm install --frozen-lockfile` in that package's directory.
- A dev Postgres volume from before the move to Postgres 19 can't be opened:
  `task start` stops and names `task db:upgrade` (keeps the data) and
  `task db:wipe`. See
  [docs/INFRASTRUCTURE.md § Postgres major upgrades](docs/INFRASTRUCTURE.md#postgres-major-upgrades).
- `scripts/seed` has its own lockfile. Run `pnpm install --frozen-lockfile`
  there too, or `pnpm check:all` (and so the pre-push hook) fails at the seed
  type check.

## Checks

| Command | What it runs |
|---------|--------------|
| `task test:quick` | Fast unit tests only |
| `task test:server` / `task test:client` | Go tests / client Vitest |
| `cd client && pnpm check:all && pnpm lint` | TypeScript (root, `e2e`, desktop main/preload, landing `astro check`, `scripts/seed`) and Biome; both fail on any diagnostic, warnings included |
| `server/security/check-offline.sh` | Portable security assertions; no Docker or services (see [server/security/README.md](server/security/README.md)) |
| `.githooks/pre-push` | Mirrors CI in parallel, scoped to what the push changed: `go vet`, `go test -race` and `go build` when `server/`, `proto/` or `tools/` changed; `pnpm test`, `check:all` and `lint` when `client/`, `scripts/seed/` or `proto/` changed. `MEZA_PREPUSH_ALL=1` runs everything |
| `go -C tools tool govulncheck -C "$PWD/server" ./...` | The govulncheck version CI pins, from `tools/go.mod`. Advisory in CI (warning + PR comment) and not in the pre-push hook |

- Client Vitest runs in **node only**. There is no jsdom and no Testing
  Library, so test pure functions rather than components or hooks. Adding a DOM
  environment is a deliberate scope decision, not a default.
- Report every check as **pass**, **fail** or **not run / no verdict**. A
  skipped scanner, a crashed tool (for example a govulncheck panic) or an empty
  test selection is never a pass. `govulncheck` exiting with code 3 means it
  found something; that is a real result, not a crash.
- Never bypass hooks with `--no-verify`. If the hook fails for a reason
  unrelated to the change, report that rather than working around it.
- Never weaken assertions, fixtures or tests to get to green.

## E2E Tests

After larger changes:

```sh
task test:e2e:smoke          # stack check, actors setup and journey 1 only
task test:e2e                # all 9 journeys, plus the seed DB check
task test:e2e:run -- --no-deps journeys/03-moderation-privacy.spec.ts   # one journey, no wipe
```

`task test:e2e` and `test:e2e:smoke` start their own throwaway stack
(`meza-e2e-<worktree>`: tmpfs data, separate ports), run against it and remove
it. They don't need `task start`, and they can't wipe a dev stack. The
services log to `$XDG_RUNTIME_DIR/meza-e2e-<worktree>.log`.

> **Warning:** `task test:e2e:reset` runs `client/e2e/helpers/nuke.ts`
> against the current worktree's **dev** stack. It **deletes E2E users and
> their data from PostgreSQL and Redis**. `nuke.ts` refuses non-local hosts.

`test:e2e:run`, `:headed`, `:ui` and `:debug` target this worktree's dev stack
(`task start`); `BASE_URL=...` overrides it.

The journeys depend on the `actors` setup project, which registers alice, bob
and charlie and builds Test Server. Playwright runs it before any selected
journey, and it fails on users that already exist. So on a dev stack, either
`task test:e2e:reset` first, or pass `--no-deps` to reuse the sessions an
earlier run saved in `client/e2e/.auth/`.

Smoke only exercises setup and journey 1. Changes to crypto storage, session
restore or IndexedDB need the full suite. See
[docs/CLIENT.md § E2E tests](docs/CLIENT.md#e2e-tests) for harness pitfalls.

## Code Generation

Edit `.proto` files in `proto/meza/v1/`, then run `task gen` and commit
everything it changes in `server/gen/` and `client/gen/`. It runs
`scripts/gen.sh` with the one config, `proto/buf.gen.yaml`, and needs
`pnpm install` in `client/` first.

buf and every plugin are pinned: buf and `protoc-gen-es` are `client/`
devDependencies (`protoc-gen-es` at the same version as `@bufbuild/protobuf`),
and `protoc-gen-go` and `protoc-gen-connect-go` are `tool` directives in
`server/go.mod`, at the versions of their runtimes. The output is therefore
reproducible, and the CI `codegen` job fails if a fresh `task gen` differs from
what is committed. Bumping one of those runtimes changes generated headers, so
run `task gen` in the same PR. Never hand-edit `server/gen/` or `client/gen/`.

`task gen` also writes the client's permission bits,
`client/packages/core/src/store/permissions.gen.ts`, from
`server/internal/permissions/permissions.go`. Change a permission in Go and
regenerate; don't edit the `.gen.ts` file.

## Dependency Policy

- **Stable releases only, at least 7 days old.** This applies to every newly
  introduced version, transitive dependencies included. Check registry
  publication dates (npm publish time, Go proxy `.info`), not commit dates.
  If an age can't be verified, stop rather than guess. Dependabot enforces
  the same rule with `cooldown.default-days: 7`, and pnpm refuses to resolve
  younger npm versions (`minimum-release-age` in `client/.npmrc` and
  `scripts/seed/.npmrc`). Go modules have no such guard; check them by hand.
- **Security fixes are the exception.** They may use a newer stable release,
  and the transitive versions it requires once their provenance is checked.
  Let one through pnpm with a `minimum-release-age-exclude[]=<pkg>` line per
  package in that `.npmrc`, and say why in the PR. Never lower the age.
  Direct dependencies are never prereleases.
- **Pin narrowly.** No `go get -u`, no broad `go mod tidy` churn, no unrelated
  bumps. Don't relax or remove existing pnpm `overrides`.
- **One coherent family per PR**, with breaking majors in their own PR. Run the
  same checks before (on the base commit) and after, and report both.
- **One writer per lockfile at a time.** PRs touching `client/pnpm-lock.yaml`
  land in sequence, each rebased and re-verified on what actually merged.
  `server/go.mod` and `scripts/seed/pnpm-lock.yaml` are independent of it, with
  one exception: protobuf and Connect versions must move in client and seed
  together (see [docs/CLIENT.md](docs/CLIENT.md#toolchain-map)).
- After re-resolving the client lock, check that each importer still binds to
  the Vite it declares. Root, web, desktop and Vitest are on Vite 6; only
  landing is on Vite 8.
- **Platform floors are deliberate.** Capacitor stays on 7.x for iOS 14 and
  Android API 23. Electron 45 requires macOS 13, and the updater feed guard
  keeps older macOS off it. Don't raise a floor as a side effect of an upgrade.
  Dependabot ignores their majors, and `packages/web/vite.config.ts` pins
  `build.target` to Safari 14 / iOS 14; keep both when upgrading Vite.
- CI doesn't build Android/iOS packages or run `scripts/seed`, so a green
  Dependabot PR proves nothing for those paths.

## Pull Requests

- Keep PRs focused. Land incidental fixes found along the way in their own PR,
  not in a large one, and don't mix production fixes into test or harness PRs.
- Don't commit reports, inventories, plans or scratch output (`.pi/`, `tmp/`,
  scorecards). They belong in the PR description or nowhere.
- Don't merge one-off test harnesses. Merge test infrastructure only when it
  will be maintained and run.
- Open PRs ready for review, not as drafts, unless asked.
- Before pushing, `git fetch origin main && git rebase origin/main`. Worktrees
  often fall behind `main`, and the pre-push hook will fail on stale code.
- `main` uses a GitHub merge queue (squash). `gh pr merge` and the REST merge
  endpoint are rejected. A PR is only on `main` once the queue finishes, so
  verify against `origin/main`.
- Untracked files don't show in `git diff origin/main`, so include them when
  reviewing a change.
- Never print `.env` files or other generated credentials.

## Releasing

Desktop and mobile have independent version tracks. Server and Docker images
use a separate `v*` tag scheme.

### Automated release (preferred)

Use the **Release Bump** workflow (`.github/workflows/release-bump.yml`):

1. Actions → Release Bump → Run workflow
2. Enter `desktop_version` and/or `mobile_version` (at least one; semver, e.g. `0.0.16`)
3. The workflow bumps version files and opens a PR on a `release/` branch
4. Review and merge the PR
5. On merge, `release-tag.yml` tags the merge commit and dispatches the release builds

### Manual release (fallback)

```sh
task release:desktop -- <version>   # bumps files, commits, creates local tag
task release:mobile -- <version>    # bumps files, commits, creates local tag
git push && git push --tags
```

### Version files

**Desktop** (`desktop-v{version}` → `desktop-release.yml`):
1. `client/packages/desktop/package.json` `"version"` (source of truth)
2. `packaging/aur/PKGBUILD` `pkgver=` and `packaging/aur/.SRCINFO`, auto-updated after the GitHub release is published

**Mobile** (`mobile-v{version}` → `mobile-release.yml`):
1. `client/packages/mobile/package.json` `"version"` (source of truth)
2. `client/packages/mobile/android/app/build.gradle` `versionName` (must match; `versionCode` is patched by CI)
3. `client/packages/mobile/ios/App/App.xcodeproj/project.pbxproj` `MARKETING_VERSION` (must match; `CURRENT_PROJECT_VERSION` is patched by CI)

**Server / Docker** (`v{version}` → `build-images.yml`): all 8 services plus
media and client images to `ghcr.io/mezalabs/meza`.

`client/packages/{web,core,ui}/package.json` and `client/gen/package.json`
carry placeholder versions and are not used for releases.

## Key Commands

| Command | Purpose |
|---------|---------|
| `task start` | Start all infrastructure + services + Vite dev server |
| `task up` | Start Docker infrastructure only |
| `task migrate` | Run database migrations |
| `task status` / `task teardown` | Show / stop everything |
| `task dev:desktop` | Electron dev mode |
| `task dev:mobile` | HTTPS dev server + Capacitor live reload |
| `task build:desktop` | Electron packaging |
| `task build:mobile` | Web + Capacitor sync |
| `task build:prod` | All Docker services + client image |
