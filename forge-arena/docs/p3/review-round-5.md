# FORGE ARENA v1.3 — Phase P3 Independent Harsh Full-Scope Review (Round 5 — Final Gate)

- **Repository**: `/working_dir/c_6afd51f5e0c40b68/wt-p3/forge-arena`
- **Branch / Baseline**: `p3-course-scoring-replay` vs `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Review Role**: Independent Harsh Full-Scope Reviewer (Round 5)
- **Final Score**: **100 / 100**
- **Finding Counts**: `BLOCKER: 0` | `MAJOR: 0` | `MINOR: 0`
- **Gate Verdict**: **PASS** (All 5 Round 4 findings cleanly fixed with regression tests; zero remaining defects across all 5 P3 domains)

---

## 1. Independent Verification Runs

All required verification commands were executed independently from scratch in this audit:

| Command | Result | Key Observed Output |
|---|---|---|
| `git diff --stat 47847e0cc7d26a823e3bfc89f1f368dc4a67becc` | PASS | 10 tracked files modified (`+345 / -2`), strictly scoped to workspace wiring, protocol messages, worker/main bridge, and architecture dependency checks; zero unintended P0/P1 regressions. |
| `npm run typecheck` | PASS | `tsc -p tsconfig.json --noEmit && tsc -p tsconfig.tests.json --noEmit` exited `0`. |
| `npx vitest run tests/unit/p3-core.test.ts tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts tests/physics/ph23-ph27-ph28-p3.test.ts tests/perf/p3-benchmark.test.ts tests/unit/architecture-deps.test.ts` | PASS | **5 test files, 74 tests passed** (28.42s; +6 new tests over Round 4's 68). 600s LAB endurance (72,000 ticks): `2768.8 ms`; 32 MiB max-scale replay stress: `33,554,174 B` (`lastTick=77604`, `truncated=true`, `548.5 ms`); max-scale 48b/160c/47j (240 ticks): combined outer-tick p50=`3.027 ms`, p95=`3.535 ms`, max=`4.457 ms`. |
| `python3 tests/python/verify_p3_oracle.py --self-test` | PASS | All 6 oracle suites (`prng`, `course_generator`, `envelope_and_support`, `scoring_and_ranking`, `forge_state_v1`, `replay_and_twist`) passed. `practice01Samples: 881`, `practice01MidHeightMm: 1000`, `workedScore: 52.94340175953079`, `sampleStateByteLength: 538`, `replay120sBytes: 6220800`, `replay600sBytes: 31104000`, `replayCapBytes: 33554432`. |
| `sha256sum fixtures/tracks/practice-01.json` | PASS | `08a1019eab5b37773e9f0f4f99a69954a2219ea05900152b01b882137e12bb38` — exact match with `docs/p3/browser-p3-report.json`. |
| Static purity check across `packages/{tracks,telemetry,replay}/src` | PASS | Zero `Date.now`/`new Date`, `performance.now`, `Math.random`, DOM (`window`/`document`), Three.js, or `node:` imports. Zero trig transcendentals in `tracks` and `telemetry` (only render-layer `interpolator.ts` uses `Math.acos`/`Math.sin`/`Math.cos` for SLERP/RotX per Spec 10.4). |

---

## 2. Verification of Round 4 Fixes (`F-01` .. `F-05`)

All 5 Round 4 findings were verified directly in source code and regression tests:

| ID | Round 4 Defect | Fix Verified In | Regression Test Verified In | Status |
|---|---|---|---|---|
| **F-01** | Unchecked `body.rotation` finiteness on collider-less bodies bypassed `SIM_NUMERICAL_FAILURE` and crashed `computeForgeStateDigest` | `packages/telemetry/src/rules-evaluator.ts:425-445` (`findNonFiniteSubstepDetail` now validates finiteness of all 4 quaternion components AND `rotNormSq > 0 && Number.isFinite(rotNormSq)` on both `bodiesStart` and `bodiesEnd`) | `tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts:1955-2057` (tests both `[NaN, 0, 0, 1]` and `[0, 0, 0, 0]` on collider-less body 1; verifies `SIM_NUMERICAL_FAILURE`, `score: null`, `ticks === 3`, valid 64-hex `stateDigest`) | **FIXED** |
| **F-02** | `pendingP3Requests` leaked on worker restart; `runHeadless` omitted `++p3ReqSeq` and duplicate-ID guard | `apps/web/src/main.ts:448-457` (`spawnWorker()` clears timeouts, resolves all `pendingP3Requests` with `{ workerError: true, status: 'HOST_ABORT', code: 'WORKER_RESTARTED', ... }`, and clears the map); `main.ts:610-686` (`runHeadless` uses `p3-run-${req.runId}-${++p3ReqSeq}` and all 3 `__FORGE_P3_API__` methods guard `pendingP3Requests.has(reqId)` with `DUPLICATE_REQUEST_ID`) | `tests/unit/p3-core.test.ts:799-808` | **FIXED** |
| **F-03** | `evaluateTournamentEntry` lacked domain bounds on `score`, `progress`, `energyJ`, and `FINISHED` vs DNF consistency | `packages/telemetry/src/ranking.ts:152-169` (enforces `score ∈ [0, 100]`, `progress ∈ [0, 1]`, `energyJ >= 0`, `FINISHED => progress === 1 && score >= 40`, `non-FINISHED => score < 40`, emitting `HELD` with `INVALID_METRICS`) | `tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts:796` | **FIXED** |
| **F-04** | Case-sensitivity mismatch on 64-hex hashes in `manifest.ts` (`/^[0-9a-f]{64}$/i` vs lowercase `sha256Hex`) | `packages/telemetry/src/manifest.ts:13` (`const HEX_64_RE = /^[0-9a-f]{64}$/;` strictly enforces canonical lowercase 64-hex across all manifest creation and reveal verification APIs) | `tests/unit/p3-core.test.ts:437` | **FIXED** |
| **F-05** | `clamp01(NaN)` returned `NaN` in `interpolator.ts`, crashing `quatNormalize` | `packages/replay/src/interpolator.ts:49-57, 73` (`clamp01` guards `!Number.isFinite(v) || v <= 0`, and `slerpShortestQuat` guards `!Number.isFinite(alpha) || alpha <= 0`) | `tests/unit/p3-core.test.ts:778-797` and `tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts:2386-2409` | **FIXED** |

---

## 3. Domain Scorecard (Full-Scope Re-Audit)

| # | Domain | Weight | Score | Deduction | Findings |
|---|---|---:|---:|---:|---|
| 1 | Course / Terrain / PRNG / Categories | 20 | **20** | 0 | None |
| 2 | Rules / Envelope / Sweep / Gates / LAB | 20 | **20** | 0 | None |
| 3 | Scoring / Ranking / Manifests | 15 | **15** | 0 | None |
| 4 | StateDigest / Replay v2 / Interpolation | 25 | **25** | 0 | None |
| 5 | Honesty, Docs, E2E, Oracle & Bridge Separation | 20 | **20** | 0 | None |
| **Total** | | **100** | **100** | **0** | **0 BLOCKER, 0 MAJOR, 0 MINOR** |

---

## 4. Domain-by-Domain Audit Notes

### Domain 1 — Course / Terrain / PRNG / Categories (`20 / 20`)
- **`prng-generator.ts`**: Exact Spec 8.2 competition course order (`hill`, `step`, `grip`, `offset`, `mixed`), parameter ranges, 11 draws/course (55 total), exact `BigInt` half-away-from-zero scaling (`scaleMmHalfAwayFromZero`), and CF12 `FixedCourseSeedError` guard verified.
- **`terrain.ts` & `practice-01.ts`**: Exact BigInt-rational $C^1$ quadratic transition evaluation rounded half-away-from-zero to integer mm (`evaluatePiecewiseProfileHeightMm`), 881 samples / 880 strips / 1,760 upward-winding triangles, contiguous material-zone validation, truncated-pyramid convex rocks with outward normals, 7 standard gates (`4, 10, 14, 20, 28, 36, 40m`), geometry validator (`validateCourseGeometry`), and byte-exact parity with `fixtures/tracks/practice-01.json` verified.
- **`lab-courses.ts` & `categories.ts`**: All 4 LAB courses (`lab-flat`, `lab-hill`, `lab-contact-step`, `lab-endurance` at 72,000 ticks with `[0, 44]` longitudinal bounds and `[4, 36]` shuttle gates) and DESIGN/CONTROL category asset extraction & structural validation (`root === 'chassis'`, identity orientation, exact 4 actuators, lateral/front-rear wheel ordering, motor/hinge axes, exact 3 sensors) verified.

### Domain 2 — Rules / Envelope / Sweep / Gates / LAB (`20 / 20`)
- **`envelope-sweep.ts`**: Pure algebraic (zero trig) exact support intervals for `sphere`, `cylinderX` (using orthogonal sum-of-squares to prevent cancellation), `box`, and `convex`; exact Spec 8.1 max-distance-from-COM formulas; conservative rotation-radius × angular-displacement upper bound (`π * sinHalf`) with shortest-hemisphere `nlerp` and depth-6 bisection.
- **`rules-evaluator.ts`**: Complete finiteness + zero-norm quaternion validation across `bodiesStart`, `bodiesEnd`, `jointsEnd`, and `powerEnd` (confirming `F-01` fix); exact same-tick priority (`SIM_NUMERICAL_FAILURE > VM_ERROR > HOST_ABORT > INVALID_DESIGN > ENVELOPE_LIMIT > OUT_OF_BOUNDS > FINISHED > TIME_LIMIT`); settling drift and residual linear/angular velocity enforcement; sequential gate state machine with same-substep trailing-edge confirmation and multi-gate single-tick handling; LAB `contact-step` and `endurance` telemetry; deep `clone()` isolation.
- **`headless-runner.ts`**: Phase 0 → Phase 1 deterministic loop; preserves last committed finite state, tick count, and valid `FORGE-STATE-1` digest on abnormal termination; isolated observer snapshots for CF03 invariance.

### Domain 3 — Scoring / Ranking / Manifests (`15 / 15`)
- **`scoring.ts`**: Exact Spec 8.3 formula (`40/30/20/10` weights, integer-tick `timeS = ticks / 120`, `NON_FINISHED_PROGRESS_CAP = 1 - 1e-9`, `null` score for LAB and anomalous reasons), worked example (`52.94340175953079`) verified against Python oracle, and `calibrateScoringReferences` sensitivity/spread checks verified.
- **`ranking.ts`**: Canonical `expectedCourseHashes` validation (non-empty, unique), `HELD` exclusion for missing/duplicate/unexpected/mismatched/anomalous/null-score/out-of-bounds-metric results (confirming `F-03` fix), exact unrounded f64 lexicographic tie-breaks, standard competition ranks (`1, 1, 3`), and CF09 cross-ruleset mixing rejection verified.
- **`manifest.ts`**: Strict lowercase 64-hex enforcement (confirming `F-04` fix), JCS + SHA-256 pre-deadline commitment and submission receipt manifests, ordered post-deadline reveal verification, and non-mutating `sanitizeImportedResult` unconditionally forcing `verified: false` (CF14).

### Domain 4 — StateDigest / Replay v2 / Interpolation (`25 / 25`)
- **`state-digest.ts`**: Byte-exact conformance to `docs/p1/state-layout-p1.json` — 211-byte header (`FORGE-STATE-1\0` + 6×32-byte hashes + `u8 phase` + `u32 tick`) + ascending Tags 1–7 (`u16 tag` + `u32 byteLength`), sign-only quaternion canonicalization, `-0 -> +0` normalization, Tag 4 framed/unframed normalization with 28-byte minimum payload check, and round-trip decoder verification.
- **`packages/replay/src/codec.ts`**: Deterministic Replay v2 binary layout (`FORGE-RPL2\0\0`, version 2, JCS header, 8-byte aligned snapshot stride `align8(4 + bodyCount * 28) + continuousJointCount * 8`, PackBits RLE with strict 1 MiB decompression-bomb cap, seek table + footer CRC32 + `RPL2` tail, 32 MiB hard cap dropping diagnostics first then cleanly truncating trailing chunks/prefixes with `truncated: true`). Strict CF10 verification in `parseAndVerifyReplay` and lazy `decodeReplayChunk`.
- **`packages/replay/src/interpolator.ts`**: Shortest-path SLERP with NLERP fallback (`dot > 0.9995`), `NaN` alpha guard in `clamp01` and `slerpShortestQuat` (confirming `F-05` fix), continuous-hinge unwrapped angle twist reconstruction in `treeOrder`, parent-relative propagation for `limitedHinge`/`slider`, non-extrapolating clamping, and automatic reset on seek, `runId` change, layout change, or gap > 12 ticks.

### Domain 5 — Honesty, Docs, E2E, Oracle & Bridge Separation (`20 / 20`)
- **`physics-contract.ts` & `p3-headless-handler.ts`**: Clean `P2PhysicsStepAdapter` boundary, explicit `P3_PHYSICS_INTEGRATION_STATUS = { p2Connected: false, mode: 'TYPED_FIXTURE_DECOUPLED' }`, honest `officialPhysicsConnected: false` / `verified: false` provenance stamping, CF12 seed rejection, and canonical `courseHash` verification.
- **`apps/web-worker/src/worker.ts` & `apps/web/src/main.ts`**: Clean `MessageEnvelope` protocol wiring, zero-copy `ArrayBuffer` transfer for `replayBytes`, `pendingP3Requests` cleanup on worker restart, monotonic `++p3ReqSeq` IDs, and duplicate request-ID guard across all three `__FORGE_P3_API__` methods (confirming `F-02` fix).
- **`docs/p3/p3-scope-matrix.md`, `docs/p3/api-contract.md`, `docs/p3/browser-p3-report.json`, `tests/python/verify_p3_oracle.py`**: Verbatim traceability to Spec Sections 14.1–14.3 and 14.6, zero overclaiming on unrun P2 real-physics gates (`PH01–PH22`, `PH24–PH26`, Reference Rover, `CF02`), accurate API documentation matching source code, and full independent Python cross-oracle parity.

---

## 5. Findings

**None.** (`BLOCKER: 0`, `MAJOR: 0`, `MINOR: 0`)
