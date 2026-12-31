# Portable security assertions (#41 → #21)

**A passing offline run is NOT live acceptance.** From the repository root:

```sh
server/security/check-offline.sh
```

Requires Python 3, a local race-capable Go toolchain satisfying `server/go.mod`,
its C compiler, and the existing module cache. The check disables Go toolchain
and module downloads and ambient/persisted Go test filters. It uses only
loopback HTTP fixtures, a fake clock and a temporary standard-library Go module.
No Docker, cloud, VM, credentials, `.env` or live endpoint is needed. The
integration-tagged package is vetted and **compiled with `-c`, never executed**.

### What the offline run proves

| Files | Evidence |
| --- | --- |
| `transport_test.go`, `rpc_test.go` | The generated Connect client and the same transport/predicate used for integration distinguish a matching JSON `permission_denied` + HTTP 403 from missing/null/unknown codes, the wrong HTTP status or content type, plain 429, 5xx (including a denial body) and connection failure. Only actual HTTP 429 counts as throttling. The allowlist also covers unauthenticated, not found, invalid argument and failed precondition on their corresponding statuses. This classifies responses; it does not establish who served them. |
| `../internal/ratelimit/burst_test.go` | With explicit `(50, 50)` inputs to the real middleware: 50 admissions then 50 HTTP 429s at frozen time, an independent peer admitted, none replenished at 19 ms, exactly one at 20 ms. Rejections don't reach the downstream handler. This tests the algorithm, **not** the deployed settings. |
| `completion.py`, `test_completion.py` | `go test -json` on an inert fixture exits zero for a complete run, an empty selection, an omitted subtest and an unexpected skip. Only the complete run counts. Additional event fixtures reject missing package success, wrong package, extra/duplicate runs, unstarted or duplicate outcomes, failures, a manual skip reported as a pass, and an empty expectation. |

### Integration wiring included (compile-only)

- `helpers_test.go`: use the checked transport in the generated clients. Space
  fixture registrations, never retry a protected mutation.
- `chat_test.go`: account for **all** 100 unpaced sends; require successes in
  the feasible full-bucket/refill range and actual 429s. An all-success slow run
  is inconclusive, not a pass. Check the small/oversized message pair, valid
  and invalid names, member reads of the seeded server/channel/message versus
  outsider denials, and valid versus malformed invites.
- `auth_test.go`: prove revocation on auth and chat, with another device on the
  same account still working against both after revocation.
- `permissions_test.go`: change/restore send permission before the separate kick
  check; require the ManageRoles denial, not just any rejection of self-assignment.
  Check persistence of an allowed onboarding role and omission of a non-selectable
  one. This does not establish privileged selectable-role policy.
- `presence_test.go`: mixed related/unrelated non-self IDs and explicit validation
  of the 201-ID limit, rather than treating empty data or throttling as success.

### Handoff: outstanding live gate

Reconcile these assertions into #21 rather than keeping two classifiers. After
#40's private Compose smoke, #21 still needs fresh owned services, endpoint
ownership and isolation, a strict live run, and verified cleanup. Bring over the
remaining reviewed gateway/WebSocket and redirect controls (`gateway_test.go`,
`redirect_test.go`), health/security headers and JWKS (`headers_test.go`), and
object ownership, CORS preflight, missing-object and small-upload controls
(`media_test.go`, `cors_test.go`), with the owned endpoint setup. No runner,
private artifacts, migration, live test result or browser evidence is part of this slice.

Use #21's **single `live-cases.txt`**, not the cases observed in the stream.
Call `completion.verify_events(lines, package, expected)` with its parsed
name → outcome map, reject duplicate manifest entries, and require successful
process exit as well. Run uncached with explicit selection (`-count=1 -run=. -skip=^$ -json`) in the owned Go environment. Reconcile to the full reviewed
inventory of tests and subtests, with no declared manual skips. The
Redis-outage recovery and voice-channel Connect override checks, once manual
here, are automated in `../cmd/auth/recovery_outage_test.go` and
`../cmd/voice/connect_override_pg_test.go`, which CI runs on its Postgres.
