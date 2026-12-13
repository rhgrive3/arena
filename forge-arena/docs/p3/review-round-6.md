# FORGE ARENA v1.3 — Phase P3 Independent Harsh Full-Scope Review (Round 6)

- **Role**: Independent Harsh Full-Scope Reviewer (Round 6 — Consecutive 100/100 Confirmation Gate)
- **Repository**: `/working_dir/c_6afd51f5e0c40b68/wt-p3/forge-arena`
- **Base Commit**: `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Normative References**: `FORGE_ARENA_design_v1.3.md` (Sections 7.1, 8, 9, 10.4, 14) and `docs/p1/state-layout-p1.json`
- **Final Score**: **100 / 100**
- **Findings**: **0 BLOCKER**, **0 MAJOR**, **0 MINOR**
- **Gate Verdict**: **PASS — 2 Consecutive Rounds of 100/100 with 0 Valid Findings Confirmed (Round 5 + Round 6)**

---

## 1. Score Summary

| # | Audit Domain | Max | Score | BLOCKER | MAJOR | MINOR |
|---|--------------|----:|------:|--------:|------:|------:|
| 1 | Course / Terrain / PRNG / Categories | 20 | **20** | 0 | 0 | 0 |
| 2 | Rules / Envelope / Sweep / Gates / LAB | 20 | **20** | 0 | 0 | 0 |
| 3 | Scoring / Ranking / Manifests | 15 | **15** | 0 | 0 | 0 |
| 4 | StateDigest / Replay v2 / Interpolation | 25 | **25** | 0 | 0 | 0 |
| 5 | Honesty, Docs, E2E, Oracle & Bridge Separation | 20 | **20** | 0 | 0 | 0 |
| | **Total** | **100** | **100** | **0** | **0** | **0** |

---

## 2. Independent Verification Evidence

All required commands were executed independently from scratch in `/working_dir/c_6afd51f5e0c40b68/wt-p3/forge-arena`:

1. **`npm run typecheck`** (`tsc -p tsconfig.json --noEmit && tsc -p tsconfig.tests.json --noEmit`):
   - **PASS** (exit code 0, 0 diagnostics).
2. **`npx vitest run tests/unit/p3-core.test.ts tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts tests/physics/ph23-ph27-ph28-p3.test.ts tests/perf/p3-benchmark.test.ts tests/unit/architecture-deps.test.ts`**:
   - **PASS**: **5 test files passed (5/5), 74 tests passed (74/74)** in `45.04s`:
     - `tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts`: 27 passed
     - `tests/unit/p3-core.test.ts`: 20 passed (includes live TS-to-Python cross-oracle verification)
     - `tests/physics/ph23-ph27-ph28-p3.test.ts`: 15 passed
     - `tests/unit/architecture-deps.test.ts`: 9 passed
     - `tests/perf/p3-benchmark.test.ts`: 3 passed
   - **Benchmark metrics observed**:
     - 600s LAB endurance (72,000 ticks): `3154.9 ms`
     - 32 MiB max-scale replay stress (`20000` snaps -> `33,554,174 B`, `lastTick=77604`, `truncated=true`): `555.0 ms`
     - Max-scale 48b/160c/47j (240 ticks): `evaluateSweptInterval (2x)` p50 `1.367 ms` / p95 `1.793 ms` / max `2.501 ms`; `CourseRulesEvaluator` p50 `1.624 ms` / p95 `2.133 ms` / max `2.983 ms`; `ReplayRecorder (30Hz)` p50 `0.025 ms` / p95 `0.053 ms` / max `1.153 ms`; `computeForgeStateDigest` p50 `0.102 ms` / p95 `0.148 ms` / max `0.474 ms`; combined outer-tick p50 `3.300 ms` / p95 `3.852 ms` / max `4.542 ms`
     - Course generation: `practice-01` (n=10) p50 `4.12 ms` / p95 `8.25 ms`; 5-course set (n=8) p50 `24.13 ms` / p95 `27.48 ms`
3. **`python3 tests/python/verify_p3_oracle.py --self-test`**:
   - **PASS** (`oracleVersion: "p3-1.0"`, `specVersion: "v1.3"`), all 6 oracle checks (`prng`, `course_generator`, `envelope_and_support`, `scoring_and_ranking`, `forge_state_v1`, `replay_and_twist`) returned `"PASS"`.
   - Key oracle values verified: `practice01Samples: 881`, `practice01MidHeightMm: 1000`, `workedScore: 52.94340175953079`, `sampleStateDigestSha256: "252efc133d668e4672eeccf351dd8775b5c4b48b6e3b7b432a4f190d6fbbf0fe"`, `sampleStateByteLength: 538`, `replay120sBytes: 6220800`, `replay600sBytes: 31104000`, `replayCapBytes: 33554432`.
4. **`git diff --stat 47847e0cc7d26a823e3bfc89f1f368dc4a67becc`**:
   - 10 tracked files modified (`+345/-2`): `apps/web-worker/package.json`, `apps/web-worker/src/index.ts`, `apps/web-worker/src/protocol.ts`, `apps/web-worker/src/worker.ts`, `apps/web/src/main.ts`, `apps/web/vite.config.ts`, `package.json`, `tests/unit/architecture-deps.test.ts`, `tsconfig.json`, `vitest.config.ts`.
   - Untracked P3 surface cleanly scoped under `packages/{tracks,telemetry,replay}/`, `apps/web-worker/src/p3-headless-handler.ts`, `fixtures/tracks/`, `docs/p3/`, and `tests/`.
5. **Static Hygiene & Golden Fixture Checks**:
   - `sha256sum fixtures/tracks/practice-01.json` = `08a1019eab5b37773e9f0f4f99a69954a2219ea05900152b01b882137e12bb38` (`129,997` bytes, no trailing newline), matching `docs/p3/browser-p3-report.json` `practice01Hash` verbatim.
   - Zero forbidden non-deterministic or runtime-coupled calls (`Date.now`, `new Date`, `performance.now`, `Math.random`, `window`, `document`, `node:`, `process.`, `fs.`, `Buffer`) across `packages/{tracks,telemetry,replay}/src`.
   - Trig functions (`Math.sin`/`Math.cos`/`Math.acos`) appear solely in `packages/replay/src/interpolator.ts` for rendering interpolation, as explicitly permitted by Spec Sections 9 and 10.4.

---

## 3. Domain-by-Domain Audit

### Domain 1: Course / Terrain / PRNG / Categories — 20 / 20
- **Piecewise-quadratic terrain (`packages/tracks/src/terrain.ts`)**: `evaluatePiecewiseProfileHeightMm` uses exact BigInt rational arithmetic with `roundRationalHalfAwayFromZero` across all 881 samples (`0..110m`, `0.125m` step), matching Spec 8.2 formulas verbatim. Triangle winding produces `+Y` upward normals with left-start to right-end diagonals; convex rock 12-triangle hull has verified outward winding.
- **`practice-01` (`packages/tracks/src/practice-01.ts`)**: All 8 obstacle definitions, material zones, `1000mm` hill height, standard limits, and golden JSON fixture match Spec 8.2.
- **PRNG & 5-course generator (`packages/protocol/src/prng.ts`, `packages/tracks/src/prng-generator.ts`)**: `mixSeed32` implements Murmur3 `fmix32` with `0 -> 0x6d2b79f5` fallback and strict `[1, 2^32 - 1]` integer validation; `Xorshift32` implements exact xorshift32 and unbiased rejection sampling in `nextInt`. `assertFixedCourseHasNoSeed` throws `FixedCourseSeedError` if any seed is supplied for `practice-01` or LAB courses. Competition generator executes the exact 11 draws per course (55 total) with Spec 8.2 parameter ranges and wet zones.
- **LAB courses & Categories (`packages/tracks/src/lab-courses.ts`, `categories.ts`)**: All 4 LAB courses (`lab-flat`, `lab-slope-15`, `lab-contact-step`, `lab-endurance`) match Spec 8.2. `validateDesignCategorySubmission` and `validateControlCategorySubmission` enforce Spec 7.1 actuator, root, sensor, and template constraints.

### Domain 2: Rules / Envelope / Sweep / Gates / LAB — 20 / 20
- **Swept envelope (`packages/telemetry/src/envelope-sweep.ts`)**: Pure algebraic `evaluateSweptInterval` uses the conservative swept bound `rotRadius * PI * sin(Δθ/2)` with depth-6 nlerp bisection, exact analytical support and max-distance formulas for box, cylinderX, sphere, and convex shapes, and `Y < -2.0m` fall-plane detection—without calling trig in simulation rules.
- **Rules evaluator (`packages/telemetry/src/rules-evaluator.ts`)**:
  - Settling phase enforces drift `<= 0.05m`, residual `linvel <= 0.05 m/s`, `angvel <= 0.1 rad/s`, and `INVALID_DESIGN` on settling OOB/envelope violation; handles `settlingTicks === 0` cleanly (`phase = 1`, `originM = spawnS`).
  - Cumulative 120-tick OOB counter does not reset upon re-entry.
  - Sequential multi-gate crossing, pending reset on reverse/OOB, and progress clamping (`< nextGate - 1e-6`, `<= 1 - 1e-9` until finish) match Spec 8.2 & 9.
  - Exact 8-reason Spec 9 termination priority order verified.
  - LAB `contact-step` (`touched && cleared`) and `endurance` shuttle transitions (`72,000` ticks) match Spec 8.2.

### Domain 3: Scoring / Ranking / Manifests — 15 / 15
- **Scoring (`packages/telemetry/src/scoring.ts`)**: Uses integer-tick time (`T = T_ticks / 120`) and exact Spec 8.3 formula `40*P + F*(30*T_ref/(T_ref+T) + 20*E_ref/(E_ref+E) + 10*(1-C/C_max))`, returning `null` for LAB or anomalous runs, with calibration helper verified.
- **Ranking (`packages/telemetry/src/ranking.ts`)**: Implements exact unrounded f64 lexicographic tie-breaking, excludes `HELD` entries, and rejects cross-ruleset comparisons (CF09).
- **Manifests (`packages/telemetry/src/manifest.ts`)**: Pre-deadline commit, submission receipt, post-deadline reveal, and `sanitizeImportedResult` (forcing `verified: false` on untrusted imports) are complete and deterministic.

### Domain 4: StateDigest / Replay v2 / Interpolation — 25 / 25
- **StateDigest (`packages/telemetry/src/state-digest.ts`)**: Matches `docs/p1/state-layout-p1.json` byte-for-byte (211-byte header + Tags 1..7), including sign-only quaternion canonicalization, `-0 -> +0` normalization, Tag 4 framing normalization with `>= 28B` guard, and Tag 6 parity with `encodeTag6Payload`.
- **Replay v2 codec (`packages/replay/src/codec.ts`, `crc32.ts`)**: Enforces the exact 20-byte prefix, JCS JSON header, `<= 60` snapshot chunks with 8-byte headers and `align8(4 + 28 * bodyCount) + 8 * jointCount` stride guaranteeing 8-byte f64 alignment, RLE/RAW compression, seek table, and 16-byte footer with CRC32. Enforces the 32 MiB cap by dropping diagnostics first and then binary-searching trailing snapshots cleanly while keeping `header.lastRecordedTick` strictly consistent with the final committed chunk's `endTick` (and `null` when empty). Decoder enforces the 1 MiB raw chunk bomb cap, chunk overlap/padding/CRC/monotonicity checks.
- **Interpolator (`packages/replay/src/interpolator.ts`)**: Shortest-path slerp, continuous hinge twist reconstruction `T_parent * A * RotX(theta) * D * B^-1`, parent-relative `limitedHinge`/`slider` handling, zero extrapolation, and clean reset on seek, `runId`/layout change, or tick gap `> 12`.

### Domain 5: Honesty, Docs, E2E, Oracle & Bridge Separation — 20 / 20
- **Scope honesty & API contract (`docs/p3/p3-scope-matrix.md`, `docs/p3/api-contract.md`)**: Barrel exports across `packages/{tracks,telemetry,replay}/src/index.ts` match `api-contract.md`. Unrun P2/P4/P5/P6 gates are explicitly labeled `NOT_RUN` or `PARTIAL — P3 Component Only`, and P3 headless worker output explicitly reports `officialPhysicsConnected: false` and `physicsBackend: 'P3_TYPED_FIXTURE'`.
- **Browser E2E (`tests/e2e/run-browser-p3.mjs`, `docs/p3/browser-p3-report.json`)**: Verifies real Chromium Module Worker execution for CF01 (10x identical), Replay v2 CF10, CF12 seed rejection, and `practice-01` hash parity.
- **Python Oracle & Architecture Boundaries**: `tests/python/verify_p3_oracle.py` is independent and cross-verified against TypeScript in `tests/unit/p3-core.test.ts`; `tests/unit/architecture-deps.test.ts` (9/9 passed) enforces clean package boundaries; `apps/web/vite.config.ts`, `tsconfig.json`, `vitest.config.ts`, and `package.json` diffs are minimal and clean.

---

## 4. Findings

**None (0 BLOCKER, 0 MAJOR, 0 MINOR).**

Phase P3 withstands independent full-scope adversarial review across all 5 domains, confirming **2 consecutive 100/100 rounds with 0 valid findings** (Round 5 and Round 6).
