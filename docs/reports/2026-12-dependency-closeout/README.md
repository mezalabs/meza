# Dependency modernization closeout · 2026-12-05 UTC

**The selected upgrades are merged. Of 125 direct dependency entries, 68 still have an eligible update; they are deferred, not compatibility holds.** This closes the campaign on [`451dbee`](https://github.com/mezalabs/meza/commit/451dbeebd678b85f7a3a546393d03495b7b4de0d), not on a claim that everything is current. No release is part of this closeout. **Main CI failed at vulnerability scanning; there is no scan verdict.**

## Inventory at the original cutoff

[Direct inventory (CSV)](direct.csv) lists the locked version, policy target, disposition and age evidence for **every row**, not just the packages that changed. `current` excludes `hold` in this table.

| Scope | Current | Intentional hold | Deferred upgrade | No stable tag | Total |
|---|---:|---:|---:|---:|---:|
| Client workspace | 36 | 10 | 41 | 0 | 87 |
| Seed (separate lock) | 3 | 0 | 9 | 0 | 12 |
| Go server (same module path) | 7 | 0 | 18 | 1 | 26 |
| **Total** | **46** | **10** | **68** | **1** | **125** |

- **Comparison:** the [post-Capacitor baseline](https://github.com/mezalabs/meza/commit/ca3fa289b12371297588c694a4590336d77450a7) had **83/127** entries with newer targets. The 15 fewer upgrade entries reflect 3 editor, 4 React, 4 Radix and 4 Tailwind entries. Web and landing previously locked different versions of both Tailwind packages; alignment removed two duplicate-version rows, hence **125**, not 127. The Go toolchain upgrade did not change any of the 401 selected external Go modules.
- **Holds:** all 10 Capacitor ecosystem entries are on the eligible 7.x line to retain **iOS 14 / Android API 23**. The desktop policy is separate: Electron 45 requires **macOS 13+**. `github.com/dyatlov/go-opengraph/opengraph` matches the Go proxy's `@latest` pseudo-version but has no stable tag; it is not an unexplained upgrade or a tagged release.
- **Deferred:** 50 npm targets (5 patch, 28 minor, 17 major); 30 fit all declaring ranges. The other 18 are Go library targets. Deferred means outside the selected changes, not tested, rejected or known incompatible. A Vite, TypeScript or Vitest major is not a prerequisite for new UI work. Changing to Connect `/v2` or the renamed Apache Cassandra driver is a separate migration, not an in-place Go update.

**How to read/recheck the snapshot.** Read importer resolutions for each external dependency/dev/optional/peer declaration from `client/pnpm-lock.yaml` and `scripts/seed/pnpm-lock.yaml`. Strip peer context from the version and group by `(lockfile, name, version)`; omit local workspace links. Compare with non-deprecated stable versions in the npm registry published **strictly before 2026-11-28 00:00 UTC** (exclude the whole cutoff day), subject to the mobile holds. For Go, read direct requirements from `server/go.mod` and the selected versions from `cd server && GOTOOLCHAIN=local GOPROXY=off go list -mod=readonly -m all` with populated caches. Compare stable, nonretracted tags on the same module path. The CSV distinguishes publisher release dates, Go index first-seen dates and checksum corroboration in a dated upstream release; a commit timestamp alone is not proof of publication.

The two npm locks have **1,124** package/version records, including 1,025 not directly declared at that version; they are not 1,124 separate upgrade tasks. The 16 client override rules are unchanged. Infrastructure is not in the direct total: the Go builders now share an exact digest for Go 1.27.4; the other eight external image selectors remain tag-based. The 13 workflow action refs, Node 22 build line, pnpm 10.29.3, native manifests and Buf generator configuration remain separate tooling inputs. Dependabot covers client, seed and server, not Actions or Docker; the checked-in configuration does not enforce the seven-day cutoff. No deployed image digest or resolved Android transitive graph is inferred.

## Final validation

The tested head of [Tailwind #271](https://github.com/mezalabs/meza/pull/271) (`ece9b88`) and merge `451dbee` have **the same Git tree**, `e56433a482336a5ac9d6de2a2c6492a25756083f`. The comparison below is the recorded frozen before/after on merged [React #270](https://github.com/mezalabs/meza/pull/270) and [Radix #272](https://github.com/mezalabs/meza/pull/272), not three independent branch passes added together.

| Check | Result and boundary |
|---|---|
| Client tests, types, lint | **860/860 on both**; typecheck passed; lint passed with the same 7 warnings and 1 info. Client Tests also passed on merged main. |
| Web and landing production builds | Both built before and after. Chromium sampled the real confirmation dialog and responsive landing page at 375×812 and 1440×900: measured layouts matched. Not a cross-browser, device or signed-in journey. |
| Server vet, race, build | Passed locally, and the individual vet/test/build steps passed in main CI. The overall **Server Tests job failed** at the later scanner step. |
| Offline security assertions | Passed locally on the unchanged server tree. These assertions do not scan vulnerabilities or prove live security acceptance. |
| Dependency vulnerability scan | [Final push CI on main](https://github.com/mezalabs/meza/actions/runs/47491295647): `govulncheck` panicked with `ForEachElement called on type containing *types.TypeParam` (exit 2), as on the [PR](https://github.com/mezalabs/meza/actions/runs/47490504250). **No CVE count, clean scan or security sign-off.** |
| Destructive smoke / native | No verified isolated backend for `task test:e2e:smoke`; no final live smoke, full journey or native-device result. Earlier [Electron](https://github.com/mezalabs/meza/pull/266) Linux packaging and [Capacitor](https://github.com/mezalabs/meza/pull/267) web/sync and dependency-resolution evidence are not a macOS install, signed mobile binary or installed-device transition. |

## Follow-ups (backlog; not part of the upgrades)

| Item | Why it stays open | Done when |
|---|---|---|
| [T-53: restore Go scan](ouijit://meza/tasks/53) · CI | The scanner crashed on baseline and candidate. | CI completes analysis on the production toolchain without suppressing errors; any real findings are triaged separately. |
| [T-54: delete-dialog focus](ouijit://meza/tasks/54) · UI | Escape returned focus to `body` on both sides of the Radix comparison. | Keyboard dismissal returns focus to a stable opener in direct and menu-triggered flows. |
| [T-55: stream-preview hover](ouijit://meza/tasks/55) · UI | Moving the pointer onto Watch Stream did not keep the synthetic preview open on either version. | Confirm in the shipped UI; if reproducible, verify the action is reachable and leaving still dismisses the preview. |

No dependency change is needed to accept this historical report. Future upgrades should start with a new cutoff and current `main`, rather than treating these dated targets as permanent pins.
