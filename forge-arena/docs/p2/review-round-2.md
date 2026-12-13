# FORGE ARENA v1.3 — Phase P2 Independent Harsh Audit (Round 2)

- **Reviewer Role:** Role 10 — Independent Harsh Reviewer (Round 2)
- **Workspace:** `/working_dir/c_b0271e8eb3dbed3a/wt-p2/forge-arena`
- **Base SHA:** `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Audit Scope:** Full verification of Round 1 findings (`R1-01`..`R1-09`) plus fresh full-domain adversarial audit of `packages/sim-core/src/*.ts`, `apps/web-worker/src/*.ts`, `tests/p2/*.test.ts`, `tests/e2e/run-browser-p2.mjs`, `docs/p2/*`, and `git status` / `git diff`.

---

## Overall Score & Verdict

| Metric | Result |
|---|---|
| **Overall Score** | **97 / 100** |
| **Verdict** | **CONDITIONAL** |
| **Round 1 Findings Resolved** | **9 / 9 (`VERIFIED_FIXED`)** |
| **New Findings (CRITICAL)** | **0** |
| **New Findings (MAJOR)** | **0** |
| **New Findings (MINOR)** | **1 (`R2-01`)** |
| **Total Open Findings** | **1** |

> **Scoring Rationale:** Every single Round 1 finding (`R1-01` through `R1-09`, including both CRITICALs and all 5 MAJORs) has been genuinely and rigorously resolved with zero spec relaxation. Full P2 Vitest suite (`6/6` files, `54/54` tests) and architecture/protocol unit tests (`2/2` files, `17/17` tests) pass live. However, a fresh adversarial audit uncovered **1 genuine MINOR defect (`R2-01`)**: a literal raw `0x00` NUL byte in `packages/sim-core/src/simulation.ts:397` that causes text viewers and `git diff` to classify `simulation.ts` as a binary file, coupled with asymmetric contact-union logic in `stepPassiveSubstep` vs `mergeMicrostepContacts`. Under the strict 100/100 bar (zero CRITICAL, MAJOR, or MINOR findings), 3 points are deducted.

---

## Live Verification Executed in Round 2

1. **Git Isolation & Bridge Check (`git status --short ..` & `git diff --stat 47847e0cc7d26a823e3bfc89f1f368dc4a67becc`):**
   - Zero files modified outside `forge-arena/`.
   - `packages/physics-rapier/src/rapier-adapter.ts` is 100% reverted (0 diff in `packages/physics-rapier/`).
   - Exactly **9 tracked files** modified (`333 insertions(+), 3 deletions(-)`), matching `docs/p2/api-contract.md` §5.2 1-to-1.
2. **Full P2 Vitest Suite (`./node_modules/.bin/vitest run tests/p2/`):**
   - **6 / 6 test files passed, 54 / 54 tests passed** (`49.70 s`, exit code 0).
   - All 4 performance/stability fixtures ran to full target ticks with `terminated: false` and `maxResidualRadS <= 0.001`:
     - `reference-rover.json (micro=1)`: `240/240` ticks, `maxRes=9.87e-4 rad/s`
     - `reference-rover.json (micro=4)`: `240/240` ticks, `maxRes=9.96e-4 rad/s`
     - `walker-4leg.json (micro=1)`: `240/240` ticks, `maxRes=9.98e-4 rad/s`
     - `max-scale-128.json (micro=1)`: `120/120` ticks, `maxRes=2.73e-4 rad/s`
3. **Architecture & Protocol Regression Tests (`./node_modules/.bin/vitest run tests/unit/architecture-deps.test.ts tests/unit/worker-protocol.test.ts`):**
   - **2 / 2 test files passed, 17 / 17 tests passed** (`1.08 s`, exit code 0).

---

## Round 1 Findings Verification Table (`R1-01` .. `R1-09`)

| ID | R1 Severity | Round 2 Status | Verified Evidence (`file:line`) |
|---|---|---|---|
| **R1-01** | CRITICAL | **VERIFIED_FIXED** | `tests/p2/p2-perf-stability.test.ts:205-209, 316-328` removed `allowConvergenceStop` and now strictly asserts `terminated === false`, full target ticks (`240/240`, `240/240`, `240/240`, `120/120`), and `maxResidualRadS <= 0.001` on all 4 fixtures. `packages/sim-core/src/implicit-solver.ts:432-502, 542-715, 1908-2042` adds deterministic LM/damped-Newton, `[1, 2]` microstep chunk fallback, and canonical Step 4c hyperplane crease escape strictly gated by `cand.accepted` (zero Spec §6.2.4 relaxation). `docs/p2/p2-perf-report.json` and `docs/p2/adr-0002-angvel-clamp.md:64-69` updated with full 240-tick numbers (`reference-rover-4x`: `mean=10.9753 ms`, `p50=9.8803 ms`, `p95=15.3976 ms`, `terminated=false`). |
| **R1-02** | CRITICAL | **VERIFIED_FIXED** | `apps/web-worker/src/p2-sim-handler.ts:31, 212-320` implements cooperative `setTimeout(..., 0)` chunked execution (`COOPERATIVE_CHUNK_TICKS = 2`, immediate yield after snapshot emission) with clean `pause`/`resume`/`abort`/`stepTicks`. `apps/web-worker/src/worker.ts:273-489, 739-751` enforces strict `runId` and `activeRunId` guards. `tests/e2e/run-browser-p2.mjs:472-661, 828-924` and `docs/p2/browser-p2-report.json` verify `30/30` recycled snapshots across all 4 buffers (`[8, 8, 7, 7]`) on all 3 runs, mid-run `pause -> resume` (`snapshotsAtPause: 4`, `snapshotsDuringPauseWindow: 0`, `digestMatchesUninterrupted: true`), and mid-run `abort` (`ticks: 16`, `reason: "HOST_ABORT"`, `snapshotsAfterAbortResult: 0`). |
| **R1-03** | MAJOR | **VERIFIED_FIXED** | `packages/physics-rapier/src/rapier-adapter.ts` is completely reverted (`git diff` shows 0 changes in `packages/physics-rapier/`). Idempotent `passiveBrakeCache` moved into `packages/sim-core/src/passive-elements.ts:39-42, 129, 141-154` and managed in `packages/sim-core/src/simulation.ts:374, 390, 694, 1189-1196, 1310-1314` (explicitly cleared before `solveImplicitDriveSubstep` at line 694 so it never goes stale). |
| **R1-04** | MAJOR | **VERIFIED_FIXED** | `packages/sim-core/src/simulation.ts:1184-1320` captures and restores `lastActuatorTorqueNm`, `lastActuatorAvgVoltageV`, `totalSolverEvals`, `maxSolverResidualRadS`, `lastTickSolverEvals`, `lastTickMaxResidualRadS`, `lastTickBusPowerW`, `lastFailureDiagnostic`, `lastRuleState`, and `passiveBrakeCacheEntries`. Verified by strict telemetry & summary equality assertions at both tick 60 and tick 120 in `tests/p2/p2-state-digest-checkpoint.test.ts:327-359`. |
| **R1-05** | MAJOR | **VERIFIED_FIXED** | `packages/sim-core/src/simulation.ts:362-409` (`stepPassiveSubstep`) re-applies passive brakes/bearing resistance and slider spring-damper forces on every microstep and unions contacts across microsteps; `packages/sim-core/src/implicit-solver.ts:295-330, 840-844, 1119-1123` aggregates contacts across all microsteps via `mergeMicrostepContacts`. (See minor follow-up `R2-01` for `simulation.ts:397` encoding/keying.) |
| **R1-06** | MAJOR | **VERIFIED_FIXED** | `packages/sim-core/src/simulation.ts:1036-1059` populates `terminationReason` in Tag 6 `ruleState` whenever `this.terminated && this.reason !== null`, even when `ruleHook` is absent. Verified by `tests/p2/p2-state-digest-checkpoint.test.ts:494-567`. |
| **R1-07** | MAJOR | **VERIFIED_FIXED** | `tests/p2/p2-implicit-solver-rollback.test.ts:435-527` now runs PH08 at the normative `SIM_SUBSTEP_DT = 1/240 s` for `60` steps (`0.25 s`) against `ORACLE.sec6_2_4_implicit_rotor_ode.implicit_240Hz_reference` and strictly asserts `<= 0.01` (1%) relative error on all 6 metrics (`wFinal`, `thetaFinal`, `eBus`, `eCu`, `wGear`, `ke`). |
| **R1-08** | MINOR | **VERIFIED_FIXED** | `packages/sim-core/src/simulation.ts:519-526` computes `stateDigest` and `telemetry` for the final settling tick (`phase = 'SETTLING'`, `tick = 360`) before transitioning to `COMPETITION` tick `0`. Verified by `tests/p2/p2-state-digest-checkpoint.test.ts:569-604`. |
| **R1-09** | MINOR | **VERIFIED_FIXED** | `docs/p2/api-contract.md:573-615` §5.2 lists the exact 9 modified bridge files matching `git status --short` 1-to-1; `docs/p2/spec-traceability-matrix.md` and `docs/p2/adr-0002-angvel-clamp.md` are fully synchronized with the live implementation and reports. |

---

## Fresh Full-Domain Adversarial Audit — New Findings

| ID | Severity | Location (`file:line`) | Summary |
|---|---|---|---|
| **R2-01** | **MINOR** | `packages/sim-core/src/simulation.ts:397-402` | Raw literal `0x00` NUL byte in TypeScript source file (breaks `git diff`/text tools) & non-canonical / non-componentwise contact union in `stepPassiveSubstep` |

### Detailed Finding

#### `R2-01` [MINOR] — Literal `0x00` NUL Byte in `simulation.ts:397` & Asymmetric Contact Union in `stepPassiveSubstep`

- **Location:** `packages/sim-core/src/simulation.ts:397-402`
- **Root Cause / Evidence:**
  1. Line 397 contains a literal unescaped `0x00` byte inside the template literal:
     ```text
     397: b'        const key = `${c.colliderA}\x00${c.colliderB}`;'
     ```
     Scanning `packages/sim-core/src/*.ts`, `apps/web-worker/src/*.ts`, and `tests/p2/*.ts` confirms `simulation.ts` is the only file with a raw NUL byte (`count=1`). Because of this raw `0x00` byte, standard file viewers, `grep`, and `git diff` misclassify `packages/sim-core/src/simulation.ts` as a binary file.
  2. In the same loop (`simulation.ts:397-402`), `stepPassiveSubstep` keys `contactUnion` by raw `(c.colliderA, c.colliderB)` without canonicalizing pair order (`a <= b ? ... : ...`), and replaces the whole `ActiveContactInfo` record solely when `c.totalNormalImpulse > prev.totalNormalImpulse` rather than taking componentwise maxima (`Math.max(prev.solverContactCount, c.solverContactCount)`, `Math.max(prev.maxPenetrationM, c.maxPenetrationM)`) like `mergeMicrostepContacts` in `packages/sim-core/src/implicit-solver.ts:295-330`.
- **Required Fix:**
  - Replace the literal `0x00` byte at `packages/sim-core/src/simulation.ts:397` with an ASCII escape (`\u0000` or `\0`), and align `stepPassiveSubstep`'s contact union with `mergeMicrostepContacts` (canonical pair ordering + componentwise maxima for `totalNormalImpulse`, `solverContactCount`, and `maxPenetrationM`, or share a single exported helper between `implicit-solver.ts` and `simulation.ts`).

---

## Summary of Open Finding Counts

- **CRITICAL:** 0
- **MAJOR:** 0
- **MINOR:** 1 (`R2-01`)
- **Total Open Findings:** **1**
