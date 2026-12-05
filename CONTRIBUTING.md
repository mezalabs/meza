# Contributing to Meza

Thank you for your interest in contributing to Meza. This guide covers how to set up the project, run tests, and submit changes.

## Prerequisites

- [Go](https://go.dev/) 1.27.4
- [Node.js](https://nodejs.org/) 22.23.4 or newer (required by the Astro landing build)
- [pnpm](https://pnpm.io/) 10.29.3 (pinned in `client/package.json`)
- [Docker](https://www.docker.com/) and Docker Compose
- [Task](https://taskfile.dev/) (task runner)
- [buf](https://buf.build/) CLI (for protobuf code generation)

## Getting Started

```bash
git clone https://github.com/mezalabs/meza.git
cd meza
cp .env.example .env
task start
```

This starts all infrastructure (Postgres, ScyllaDB, Redis, NATS, MinIO, LiveKit), runs migrations, and launches all Go services + the Vite dev server. The app will be available at `http://localhost:4080`.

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

# E2E smoke test (requires running services)
task test:e2e:smoke

# Full E2E suite
task test:e2e
```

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

## Code Style

- **Go**: `gofmt` (standard formatting), structured `slog` logging, ConnectRPC error codes
- **TypeScript**: [Biome](https://biomejs.dev/) — 2-space indent, single quotes, trailing commas
- **Protobuf**: `buf lint`

Run linting before submitting:

```bash
cd client && pnpm lint        # Biome check
cd client && pnpm check       # TypeScript type checking
cd proto && buf lint           # Protobuf linting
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
cd proto && buf generate
```

This regenerates `server/gen/` and `client/gen/`. Never edit generated code directly.

## Architecture

See `docs/ARCHITECTURE.md` for a detailed overview of the system design, service responsibilities, and data flow.

## Reporting Issues

- Use [GitHub Issues](https://github.com/mezalabs/meza/issues) for bug reports and feature requests
- For security vulnerabilities, see [SECURITY.md](SECURITY.md)
