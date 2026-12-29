# Infrastructure and Deployment

## Overview

Meza is designed to run on Kubernetes in production and Docker Compose in
development. All services are containerized and stateless (state lives in
PostgreSQL, ScyllaDB, Redis, and S3).

---

## Development Environment (Docker Compose)

Infrastructure services managed via `deploy/docker/docker-compose.yml`:

| Service | Image | Port |
|---------|-------|------|
| PostgreSQL | `postgres:19-alpine` (see [below](#postgres-major-upgrades)) | 5432 |
| ScyllaDB | `scylladb/scylla:6.2` | 9042 |
| Redis | `redis:8.12.2-alpine` | 6379 |
| NATS | `nats:2.15.3-alpine` | 4222, 8222 |
| SeaweedFS (S3) | `chrislusf/seaweedfs:4.56` (see [below](#object-storage-seaweedfs)) | 9000 |
| LiveKit | `livekit/livekit-server:v1.14.1` | 7880, 7881, 7882/udp |

All services have health checks configured. The `notification` service (port 8086) requires `MEZA_VAPID_PUBLIC_KEY` and `MEZA_VAPID_PRIVATE_KEY` for Web Push.

In the main checkout, the Go services listen on gateway 8080, auth 8081, chat
8082, presence 8083, media 8084, voice 8085, notification 8086 and keys 8088,
and Vite on 4080. These and the infrastructure ports above are defaults: a
worktree gets its own block (see
[Running more than one stack](#running-more-than-one-stack)).

NATS, SeaweedFS and LiveKit are pinned by tag and digest, and Dependabot's
`docker-compose` entry proposes updates after a seven-day cooldown.

The NATS broker is the `nats:2.15.3-alpine` image above, the same release as
the embedded test broker. The
`github.com/nats-io/nats-server/v2` module in `server/go.mod` is only an
embedded test broker (`server/internal/testutil`). Upgrading the Go module
does not change the broker that services connect to, and vice versa.

### Object storage (SeaweedFS)

The media service's S3 store in the dev and E2E stacks is
[SeaweedFS](https://github.com/seaweedfs/seaweedfs), run as `weed mini` (master,
volume server, filer and S3 gateway in one process), as the Compose service
`s3` on `MEZA_S3_PORT`. It replaced MinIO, which stopped publishing the
`minio/minio` image; the service was called `minio` and its port
`MEZA_MINIO_PORT` until then. `task start` and `task teardown` remove an old
`minio` container (`--remove-orphans`).

- **Credentials** come from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` on
  the container, the same `minioadmin` pair the media service signs with.
- **CORS:** `-s3.allowedOrigins` is set to the web origin as a fallback. The
  media service also sets bucket CORS from `S3_CORS_ORIGINS` at startup, and
  bucket rules take precedence, so `task dev:mobile`'s origin works too.
- **Health:** the healthcheck is `curl -sf http://localhost:9000/healthz`.
- **No web console.** MinIO's console port (+26 in a port block) is gone.

**Old MinIO volumes aren't carried over.** SeaweedFS stores data in its own
format, in a new `seaweedfs_data` volume, so attachments and avatars uploaded
to a stack before the switch are gone (their database rows remain and point
at missing objects). The stack's old `minio_data` volume is left on disk,
unused. Remove it with:

```sh
docker volume ls -q --filter name=_minio_data    # e.g. meza-main_minio_data, meza-t-12_minio_data
docker volume rm meza-<worktree>_minio_data
```

or run `task db:wipe`, which deletes all of the current stack's volumes,
the old one included, for a clean start.

### Postgres major upgrades

From 18, the official `postgres` image keeps its cluster in
`/var/lib/postgresql/<major>/docker` (its `PGDATA`) and declares the volume at
`/var/lib/postgresql`. With an empty `PGDATA` it refuses to initialise
when a volume is mounted at the old `/var/lib/postgresql/data` or the volume
already holds another major's cluster. The dev stack therefore mounts `postgres_data` at
`/var/lib/postgresql`, and the E2E overlay puts its tmpfs there too.

A dev volume created before the move to 19 (#311) holds a Postgres 16 cluster
at its root, which 19 can't open. `task up` and `task start` check the
volume first and stop with the two ways out, and `task doctor` reports it:

- **`task db:upgrade`** keeps the data. It starts the old major's image on
  the volume, dumps every database (`pg_dump -Fc`) and records each table's
  row count. It then moves the old cluster to `pre-upgrade-pg16/` inside the
  volume, starts the stack's image on a fresh cluster, restores the dumps and
  compares the row counts. A failure after the move puts the old cluster
  back. The backup stays until you remove it: run `task db:upgrade` again and
  it asks. Stop `task start` for the worktree first. `task db:upgrade -- --yes`
  skips the confirmation (the backup is still kept).
- **`task db:wipe`** deletes all of this stack's data volumes (Postgres,
  ScyllaDB, Redis, SeaweedFS) once you type the stack name, and refuses to run
  without a terminal. The next `task start` migrates and seeds an empty stack.

Both act on the current worktree's stack only (`meza-<worktree>`). The same
path works for later majors: when Dependabot proposes the next `postgres`
major, the old cluster will be in `<old major>/docker`, and `db:upgrade`
handles that layout too. Bump the CI service image in
`.github/workflows/ci.yml` in the same PR.

### Running more than one stack

The Taskfile names its Compose project after the git worktree
(`meza-<worktree-dir>`, or `meza-main` for the main checkout). Each worktree
therefore gets its own volumes and PID directory. Every task needs a real git
checkout to derive this name.

Each stack also gets its own host ports, so stacks run side by side.
`scripts/ports.sh` is the only place they are computed. It prints `export`
lines for every port and for the settings derived from them
(`MEZA_POSTGRES_URL`, `MEZA_REDIS_URL`, `MEZA_SCYLLA_HOSTS`, `MEZA_NATS_URL`,
`MEZA_S3_ENDPOINT`, `MEZA_LIVEKIT_HOST`, `MEZA_ALLOWED_ORIGINS`,
`BASE_URL`, `MEZA_DB_PORT`, and so on). The Taskfile, `scripts/start.sh`,
`docker-compose.yml`, the Vite config, the E2E harness and `scripts/seed` all
read them. These values override `.env`, which in a worktree is usually a
copy of main's.

| Stack | Ports |
|-------|-------|
| Main checkout | The defaults: 8080–8088, Vite 4080, Postgres 5432, ... |
| Worktree, slot N | Block `10000 + 100 × N` |
| E2E stack of a stack | Block + 50 (main: 10050) |

The slot is the worktree name's trailing number (`T-81` is slot 81, block
18100), or a checksum of the name if it has none. Slots run 1–199, so every
block stays below 30000, clear of the Linux ephemeral port range. Inside a
block, each service has a fixed offset:

| Offset | Service | Offset | Service |
|--------|---------|--------|---------|
| +0 | gateway | +20 | PostgreSQL |
| +1 | auth | +21 | ScyllaDB |
| +2 | chat | +22 | Redis |
| +3 | presence | +23 | NATS (+24 monitoring) |
| +4 | media | +25 | SeaweedFS (S3) |
| +5 | voice | +27 | LiveKit HTTP |
| +6 | notification | +28 | LiveKit ICE/TCP |
| +8 | keys | +29 | LiveKit ICE/UDP |
| +10 | Vite | | |
| +11 | Vite, `task dev:mobile` (HTTPS) | | |

`task status` prints the current worktree's ports. To get them in a shell,
run `eval "$(bash scripts/ports.sh)"`. Set `MEZA_PORT_BASE` (and optionally
`MEZA_E2E_PORT_BASE`) in your shell to choose a block yourself, for example
when two names hash to the same slot. Don't put it in `.env`: new worktrees
copy `.env`, so they would all share the block.

`task dev:desktop` points Electron at this worktree's Vite (`MEZA_WEB_ORIGIN`),
and `task dev:mobile` serves on its own port (main: 4081), so start the
stack with `task start` in the same worktree. Running `pnpm --filter
@meza/desktop dev` directly skips `ports.sh` and loads main's 4080.

LiveKit advertises its ICE ports to clients, so those are mapped to the same
port inside the container (set through `LIVEKIT_CONFIG`). Only the HTTP port
is remapped.

Before binding, `task up` and `task start` check that the stack's ports are
free. If any is taken, they name it and stop. Vite runs with `strictPort`, so
it fails instead of moving to the next port, and it answers
`/__meza/stack.json` with its stack name. The E2E setup project checks that
answer against `MEZA_STACK_ID`. A run whose own stack is down therefore fails
instead of passing against another worktree's listener.

`task cleanup` (run by `task start`) only stops processes of the current
stack: binaries from its PID directory, or dev processes running from this
worktree. A Meza process of another worktree on the same port gets a warning,
not a kill.

#### E2E stack

`task test:e2e` and `task test:e2e:smoke` run `scripts/e2e-stack.sh`. It
starts a separate Compose project, `meza-e2e-<worktree>`, on the E2E block,
with the data directories on tmpfs (`deploy/docker/docker-compose.e2e.yml`).
It then migrates it, starts the services and Vite on that block (no seed),
runs `nuke.ts` and Playwright, and removes the stack with its volumes. The
services log to `$XDG_RUNTIME_DIR/meza-e2e-<worktree>.log` (outside
`test-results/`, which Playwright empties). Set
`MEZA_E2E_KEEP=1` to leave the stack running for debugging. `task
test:e2e:down` removes it, and also a stack left behind by an interrupted run.

`task test:e2e:run`, `:headed`, `:ui`, `:debug` and `:reset` still target the
current worktree's dev stack (`task start`). Pass `BASE_URL=...` to point them
elsewhere.

For a stack started some other way, point every E2E input at it: `BASE_URL`,
and the `MEZA_DB_HOST`, `MEZA_DB_PORT`, `MEZA_DB_NAME`, `MEZA_DB_USER`,
`MEZA_DB_PASSWORD` and `MEZA_REDIS_URL` that `client/e2e/helpers/nuke.ts`
reads.

Host-side tools (snapshot or export scripts) must use the host-published
ports above, not the container-internal addresses.

---

## Dockerfile

Both server Dockerfiles pin the official `golang:1.27.5-alpine` builder by image
index digest and copy a stripped binary into a non-root `alpine:3.21` runtime.
`deploy/docker/Dockerfile` builds the `SERVICE` argument with `CGO_ENABLED=0`.
`deploy/docker/Dockerfile.media` builds media with CGO and libvips development
headers; its runtime includes libvips and GLib.

---

## Reverse Proxy (Caddy)

Development Caddyfile at `deploy/Caddyfile` proxies API traffic to the gateway and static assets to the Vite dev server.

> **[Planned]** Production Caddyfile with per-service routing, TLS termination, security headers, and LiveKit proxying.

---

## Kubernetes Production Deployment

> **[Planned]** Kubernetes deployment manifests, Helm charts, and production scaling configurations are not yet implemented.

Intended approach:
- Namespace: `meza`
- Secrets via sealed-secrets or external-secrets-operator
- Per-service Deployments with liveness probes on `/health`, and readiness on `/readyz` where a service has one (chat, gateway)
- HPA scaling on custom metrics (e.g., `meza_gateway_connections` at 4000/pod)
- Network policies restricting database access to authorized services

---

## NATS Configuration

- **Cluster**: 3-node NATS cluster with JetStream enabled
- **JetStream EVENTS stream**: Persists `meza.deliver.>` subjects for 24h (gateway reconnection replay)
- **Queue groups**: Ensure each message processed by exactly one service instance
- **Gateway subscriptions**: Regular (fan-out) so all gateway instances receive delivery events

---

## Scaling Strategy

### Per-Service Scaling Triggers

| Service | Scale On | Min | Typical Max |
|---------|----------|-----|-------------|
| Gateway | WebSocket connections (4000/pod) | 2 | 50 |
| Auth | CPU (70%) | 2 | 10 |
| Chat | NATS consumer lag + CPU | 2 | 20 |
| Presence | Redis operations/sec + CPU | 2 | 10 |
| Media | Upload throughput + CPU | 2 | 10 |
| Voice | Active voice rooms | 1 | 5 |
| Keys | CPU | 1 | 5 |
| LiveKit | Participant count | 1 | 20 |

### Database Scaling

- **PostgreSQL**: Vertical first → read replicas → PgBouncer → Citus for sharding beyond ~10M users
- **ScyllaDB**: Add nodes (auto-rebalance). 3 nodes for <1M DAU, ~100K writes/sec per node
- **Redis**: Redis Cluster (6+ nodes). Separate clusters for presence vs. rate limiting vs. LiveKit

---

## Observability Stack

> **[Planned]** Full observability (Prometheus, Grafana, OpenTelemetry, Jaeger) is not yet implemented. The services log structured JSON (slog) and export the metrics listed in [SERVER.md](SERVER.md#observability).

### Planned Metrics

Key custom metrics: `meza_gateway_messages_total`, `meza_chat_messages_total`, `meza_chat_latency_seconds`, `meza_presence_online_users`, `meza_auth_logins_total`, `meza_media_uploads_total`, `meza_voice_active_rooms`, `meza_voice_participants`.

### Logging

JSON structured logs shipped to Loki via Promtail.

---

## CI/CD Pipeline (GitHub Actions)

Configured at `.github/workflows/ci.yml`:

Every job except **policy** starts with `.github/actions/ci-scope`, which skips the job's remaining steps on a pull request when the PR touches none of the job's inputs, or when `main`, or an earlier run of the same PR when its branch is in this repository (not a fork), already passed with exactly those inputs (a pass marker, an Actions cache entry keyed on the inputs' git tree hashes plus the CI workflow and the action). Every job decides for itself, so none waits on another. Pushes to `main` run everything, write the markers and refresh the caches pull requests restore. The inputs: server-test `server/ proto/ tools/`; server-vuln `server/go.mod server/go.sum tools/`; codegen `proto/ server/ client/ scripts/gen.sh scripts/policy/`; client-test `client/ proto/ scripts/seed/`; web-build `client/ proto/`; android-build `client/packages/mobile/` and the client lockfile, `package.json`, workspace and `.npmrc` and `client/packages/web/vite.config.ts` (its output directory is Capacitor's `webDir`); seed-db-test `scripts/seed/`.

- **policy** — the policy checks' tests and the release scripts' tests (`scripts/release-tests/`), then `scripts/policy/check.mjs --strict` (the same checks as `task check:policy` and the pre-push hook) except `codegen`
- **server-test** — `go build`, `go vet` and `go test -race` in parallel, with libvips-dev installing in the background while Go's module, build and test cache restores. That cache is saved from `main` only, so a PR recompiles and retests just what it changed. The libvips version is passed in `CGO_CFLAGS` so a new libvips rebuilds and retests the cgo packages
- **server-vuln** — `govulncheck` at the version pinned in `tools/go.mod`, advisory only: the job passes whatever the scan finds. Findings (exit 3) or a scan that didn't complete (no verdict, not a clean result) show as a warning annotation and in the job summary. On PRs, `vuln-comment.yml` posts them as a PR comment and updates that comment once the scan is clean.
- **codegen** — the policy `codegen` check: runs `scripts/gen.sh` (`task gen`) in a scratch copy and fails if `server/gen`, `client/gen` or the generated client permission bits differ from what is committed
- **client-test** — at once: `pnpm test`, `pnpm check:all` (TypeScript across root, e2e, desktop main/preload, landing and `scripts/seed`), `pnpm lint` (Biome, warnings fail) and the desktop main and preload bundles (no packaging)
- **web-build** — `pnpm --filter @meza/web... build`, as `Dockerfile.client` runs it, then the browser tests (`pnpm test:browser`, [CLIENT.md § Browser tests](CLIENT.md#browser-tests)) in the runner's own Chrome
- **android-build** — web build, `cap sync`, then `./gradlew assembleDebug` on JDK 21. iOS isn't built in CI.
- **seed-db-test** — `scripts/seed` `pnpm test:db` against a `postgres:19-alpine` container started as a step, so a skipped run doesn't wait for it (keep it on the dev stack's major)

Triggers: push to `main` and pull requests to `main`. The merge queue has no required checks and doesn't wait for CI, so CI doesn't run on its temporary branches; add `merge_group` back when making these jobs required.

> **[Planned]** Integration tests with Docker service containers, proto linting, container image builds, and deployment automation.

---

## Security Hardening

| Layer | Measure |
|-------|---------|
| Network | Services communicate only within K8s cluster network |
| TLS | All external traffic TLS-terminated at Caddy |
| Secrets | Kubernetes Secrets (or Vault/external-secrets-operator) |
| Containers | Non-root user, read-only filesystem, no capabilities |
| Database | Network policies restrict access to DB pods |
| NATS | TLS + auth tokens between nodes |
| Redis | requirepass + TLS in production |
| S3 | Bucket policy: private, pre-signed URLs only |

---

## Development Workflow

The project uses [Task](https://taskfile.dev/) as a task runner. See `Taskfile.yml` at the repo root.

```bash
# Start infrastructure (Postgres, ScyllaDB, Redis, NATS, SeaweedFS, LiveKit)
task up

# Run database migrations (PostgreSQL + ScyllaDB)
task migrate

# Start all services + client dev server (Ctrl+C to stop)
task start

# Stop everything and tear down infrastructure
task teardown
```

Services started by `task start`:
- gateway `:8080`, auth `:8081`, chat `:8082`, presence `:8083`, media `:8084`, voice `:8085`, notification `:8086`, keys `:8088`, web (Vite) `:4080`
