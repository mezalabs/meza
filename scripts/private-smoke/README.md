# Private Compose smoke — milestone 1 of #21

**Result: smoke passed, not #21 acceptance.** This is an Auth smoke, not the live security suite. No hosted workflow. The full unchanged case manifest, including the declared manual skips and verified teardown, still needs a separate replay.

## Repeat from the repository root

Use native amd64 Linux with a trusted, stable local rootful Docker daemon on `/run/docker.sock`, default context, no `DOCKER_*`, `COMPOSE_*` or `BUILDX_*` overrides. Requires Git, Python ≥3.12, Docker CLI with local legacy `docker build --force-rm`, Compose supporting the config and `up --wait` options, and Go for the offline client unit test. A CI worker satisfying the same contract can run the same commands. Do not redirect to another context, change routing, start a VM or use a running Meza stack.

```sh
set -e
python3 -EsB scripts/private-smoke/test_run.py -v
(cd scripts/private-smoke && GOENV=off GOFLAGS='' GOTOOLCHAIN=local go test -count=1 control.go control_test.go)
python3 -IB scripts/private-smoke/run.py --check
python3 -IB scripts/private-smoke/run.py --smoke
```

For the cleanup drill, repeat the first three checks and replace the last command with:

```sh
python3 -IB scripts/private-smoke/run.py --inject-failure
```

Expect **exit 1**, specifically `TEST FAILURE: injected post-migration failure`, followed by both zero-resource receipts. An arbitrary nonzero exit is **not** evidence of cleanup. Normal live results: **2** = environment/image unavailable before project creation; **1** = config/build/test or cleanup failure; **0** = both application controls and cleanup passed. `--check` alone never runs a smoke. The Python suite includes simulated failures; these are not live receipts.

## What this proves

- The standalone `compose.yaml` is rendered with a fresh project name, empty client config and explicit env file. Six infra pins correspond to main's Postgres 16 Alpine, Scylla 6.2, Redis 7 Alpine, NATS 2.10 Alpine, MinIO and LiveKit. Each is inspected by `repo@sha256`; missing images are pulled by that same immutable reference. Platform, repo digest and declared volumes must match. Failure stops before Compose `up` and reports the image and a bounded cause, not registry output.
- `base-image` pins Go **1.25.9** Alpine (builder **and** runtime). The context is an allowlisted `git archive HEAD:server` plus this client and Dockerfile: unstaged server edits are intentionally **not** build inputs. Only the build can fetch Go modules (`go.mod`/`go.sum`, readonly modules, local toolchain); runtime does not build or fetch anything. The locally built image ID is printed and checked on both consumers. Build cache and downloaded input images may remain on the daemon. No registry login, publish, cache prune or global deletion.
- On a previously empty project prefix/label, bring up six infra services plus the client, then Auth only after migration. Inspect **all** container IDs and project/service labels, actual image IDs, the exact membership and endpoint addresses of the single internal bridge, port bindings, and the four project-local named volumes' labels, mount destinations and sole consumers. No bind mounts, published ports, host namespaces, socket or credential sharing. Health checks establish readiness where defined; LiveKit is provisioned, not functionally tested.
- `listener.sh` runs **inside** the inspected Postgres, Scylla and Auth containers. Compose explicitly disables init for these three services. The check requires the IPv4 TCP table and scans the IPv6 table if present. Every listening socket inode for the target port must belong to PID 1's expected executable. The client runs the real migration against the inspected DB IPs, checking both ledgers before and after. It posts directly to the inspected Auth IP with no proxy, redirect or retry. The unknown-user `GetSalt` response must contain the expected run-keyed salt, not just a 200. The credential-free `ListDevices` request must produce HTTP 401, Connect `unauthenticated`, `authentication required`. No throttle, outage, generic error or missing status counts as denial.
- Only the unique project is brought down with its volumes; both stopped and running containers are counted. Label/name queries plus original container/bridge ID checks must be empty. The private run image tag is removed and verified absent. Temp build/config files are removed on normal return/handled failures. This assumes exclusive ownership of the random project on a stable daemon, not adversarial concurrent daemon administration. A host crash, SIGKILL or daemon loss can require operator inspection of the printed project on the **original daemon**; never prune or tear down another stack.

## Current targeted sign-off evidence — corrected tree (2026-12-04 UTC)

Base/HEAD `30bab25e1eded704311c6696b52e5b03e1ff2dc4`, same native Linux `7.3.6-arch1-2` host, Docker `29.10.1`, Compose `5.8.1`. Before and after the runs, `(cd scripts/private-smoke && sha256sum Dockerfile base-image compose.yaml control.go control_test.go listener.sh residue.sh run.py test_run.py | sha256sum)` returned `46ab4d07556efc1f0f083df9b8348dc2f7bad27b1d5f99ce224fda1fbf77ea8d`.

Ran the repeat commands above before **each** fresh project: **15 Python tests**, **1 Go test** (7 response fixtures), and config validation (8 services, 1 internal bridge, 4 private volumes) passed. The rendered-config fixtures rejected omitted or true `init` on each PID 1 target. Offline proc fixtures passed with IPv4 alone and with both listeners owned; wrong executable, missing IPv4 table, present unreadable IPv6 table, no matching listener and a foreign socket in either family failed as intended. A stub Docker listing failing with empty stdout produced a nonzero exit and **no count**. These are fixture results, not live changes to daemon init or kernel IPv6 settings.

| Corrected-tree project | Live result | Scoped cleanup |
|---|---|---|
| `meza-smoke-f4640634709587c3ba9b` | `--smoke`, exit **0**. 7/7 image inputs verified, bridge `2e5626d5dac9`, 7 then 8 owned endpoints, 4 volumes. PID 1 owned Postgres `b49d041523ce`:5432, Scylla `17e2957e49e1`:9042 and Auth `1e5630989200`:8081. 10 SQL + 1 CQL pending → applied; `GetSalt` 200 matched salt; `ListDevices` 401 `unauthenticated` matched. | 0 project containers/networks/volumes; 0 run image tags |
| `meza-smoke-8ff0b60974fe32eaaa87` | `--inject-failure`, expected exit **1** after migration. 7/7 inputs verified, bridge `ed5514dac317`, 7 owned endpoints, 4 volumes. Both DB listeners verified; 11 migrations pending → applied. **0 RPC controls credited.** | 0 project containers/networks/volumes; 0 run image tags |

`sh scripts/private-smoke/residue.sh f4640634709587c3ba9b 8ff0b60974fe32eaaa87` exited 0 and printed **0** after all eight listings succeeded. The separate seven-prior-project command below also exited 0 and printed **0** (28 successful listings); that is a current residue check, not a replay of those runs. No host settings or other worktrees changed. This evidence covers the #40 milestone-1 blockers only.

## Prior T-40 evidence (before the portability fixes, 2026-12-04 UTC)

Initial `git status --short --branch`: branch line only. `git rev-parse HEAD origin/main` (two hashes) and `git ls-remote origin refs/heads/main` (one ref) agreed on **`30bab25e1eded704311c6696b52e5b03e1ff2dc4`**. Work here is uncommitted on that base. Native Linux `7.3.6-arch1-2`, Docker client/engine `29.10.1`, Compose `5.8.1`, Python `3.14.10`. No changes in the previous #21 worktree.

Exact validation and live invocation: the four commands above, with `--inject-failure` substituted for the drill. Final validation: **8 Python tests passed**, **1 Go test passed** (7 response fixtures), config **8 services / 1 internal network / 4 volumes**. No live stack used by config/unit checks. Real runs each verified **7/7 input images** before project creation; no real image fetch failed. The offline missing-image control simulated a digest pull denial, exit 2, zero build/provision/teardown calls.

| Run (`meza-smoke-` prefix) | Verified result | Post-run |
|---|---|---|
| `5e8199ec343b15a80c7b` | Bridge `c2822139e830`; 7 then 8 exact members; PG `1824d08cb4a7`:5432, Scylla `e30fa668003f`:9042, Auth `629dc17e2fc5`:8081. 10 SQL + 1 CQL pending → applied. Both RPC controls matched. | exit 0; 0 containers/networks/volumes/tags |
| `decee08ffb9896454d4e` | Bridge `42fb38f3b105`; 7 exact members, 4 volumes. PG `b72cb1eb07d1`, Scylla `da02286b345e`; 11 pending → applied. Deliberate failure before Auth. **0 RPC controls credited**. | exit 1 as intended; 0 containers/networks/volumes/tags |
| `10803d145486949c299c` | Final repeat: bridge `395665f9138e`, 7 then 8 exact members, 4 volumes; PG `d1f7969cbcc6`:5432, Scylla `fdb2b1332ce7`:9042, Auth `d7ce6dd46fad`:8081. 11 pending → applied. `GetSalt 200 matched; ListDevices 401 unauthenticated matched`. Built image `sha256:623e316e9cc3bcb1ae5cdfeb32c2daf413a3edf3629fa129959005862e9325c1`. | exit 0; 0 containers/networks/volumes/tags |

Development attempts, not substituted for final evidence: `3fc817aec5823e7a606a` stopped before project creation (`git archive` cwd bug, initially classified as unavailable); `919f49a09eadba253341` refused Postgres isolation (Compose can encode a **named volume** in `HostConfig.Binds`); `8065b8bc895d19b9fbe5` refused after migration at the Auth target check (listener inspection now uses exact UID:GID); `41714e0646b27154578b` passed both controls before adding the pre-migration ledger check. Each provisioned attempt ran scoped teardown. Config/client/runner checks preceded each fresh run.

The prior supplemental pipeline printed 0 but did not check each Docker listing's status; that number is not independent cleanup proof. The per-run cleanup receipts above checked for errors. For a fail-closed supplemental count on the same supported daemon, pass the recorded project suffix(es); a failed listing exits nonzero **without printing a count**:

```sh
sh scripts/private-smoke/residue.sh 3fc817aec5823e7a606a 919f49a09eadba253341 8065b8bc895d19b9fbe5 41714e0646b27154578b 5e8199ec343b15a80c7b decee08ffb9896454d4e 10803d145486949c299c
```

No browser E2E (would require another stack), full suite, other application services, production dependencies, release/CI changes or manual case outcomes are claimed here.
