# FORGE ARENA v1.3 — Phase P3 Independent Full-Scope Technical Audit (Round 2)

- **Reviewer Role**: Independent Harsh Full-Scope Reviewer (Round 2)
- **Target Worktree**: `/working_dir/c_6afd51f5e0c40b68/wt-p3/forge-arena`
- **Git Baseline Checked**: `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Specifications Audited Against**:
  - `FORGE_ARENA_design_v1.3.md` (Sections 8.1, 8.2, 8.3, 8.4, 9.1, 9.2, 10.4, 14.2, 14.3)
  - `docs/p1/state-layout-p1.json`
  - `docs/p3/review-round-1.md` (Round 1 finding verification)

---

## Executive Verdict & Score

| Metric | Result |
|---|---:|
| **Overall Score** | **95 / 100** |
| **BLOCKER Findings** | **0** |
| **MAJOR Findings** | **1** |
| **MINOR Findings** | **2** |
| **Release Gate** | **HOLD (Minor Remediations Required)** |

### Domain Score Breakdown

| Domain | Max | Score | Deductions |
|---|---:|---:|---|
| 1. Course / Terrain / PRNG / Categories | 20 | **20** | None |
| 2. Rules / Envelope / Sweep / Gates / LAB | 20 | **16** | `-3` (`MAJOR-1`), `-1` (`MINOR-1`) |
| 3. Scoring / Ranking / Manifests | 15 | **15** | None |
| 4. StateDigest / Replay v2 / Interpolation | 25 | **25** | None |
| 5. Honesty, Docs, E2E, Oracle & Bridge Separation | 20 | **19** | `-1` (`MINOR-2`) |
| **Total** | **100** | **95** | **-5** |

---

## Independent Verification Commands Executed

1. **Vitest P3 Full Suite**:
   ```bash
   npx vitest run tests/unit/p3-core.test.ts \
     tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts \
     tests/physics/ph23-ph27-ph28-p3.test.ts \
     tests/perf/p3-benchmark.test.ts \
     tests/unit/architecture-deps.test.ts
   ```
   - **Result**: `PASS` — 5 test files passed, **67 / 67 tests passed** (34.15s).
2. **Python Independent Oracle Self-Test**:
   ```bash
   python3 tests/python/verify_p3_oracle.py --self-test
   ```
   - **Result**: `PASS` — `prng`, `course_generator`, `envelope_and_support`, `scoring_and_ranking`, `forge_state_v1`, `replay_and_twist` all `PASS` (`practice01Samples: 881`, `practice01MidHeightMm: 1000`, `workedScore: 52.94340175953079`, `sampleStateByteLength: 538`, `replay120sBytes: 6220800`, `replay600sBytes: 31104000`, `replayCapBytes: 33554432`).
3. **Static Forbidden-Global Scan** (`packages/{tracks,telemetry,replay}/src`):
   - **Result**: `PASS` — Zero `Date.now`, `new Date`, `performance.*`, `Math.random`, `window`, `document`, `process`, or `node:` imports. Zero transcendentals (`Math.sin/cos/tan/asin/acos/atan/exp/log/pow`) in `packages/tracks/src` and `packages/telemetry/src`. Only `packages/replay/src/interpolator.ts` uses `Math.acos`/`Math.sin`/`Math.cos` (permitted for render-only SLERP / `RotX` per Spec 9 & 10.4).
4. **Fixture Byte-Parity Check (`fixtures/tracks/practice-01.json`)**:
   - **Result**: `PASS` — `bundleCourse(fixture).courseHash === createPractice01Course().courseHash === 08a1019eab5b37773e9f0f4f99a69954a2219ea05900152b01b882137e12bb38`.
5. **Git Diff Scope & Bridge Separation Check**:
   ```bash
   git diff --stat 47847e0cc7d26a823e3bfc89f1f368dc4a67becc
   ```
   - **Result**: `PASS` — 10 tracked files modified (`291 insertions(+), 2 deletions(-)`), all strictly inside `forge-arena/`. Shared bridge edits in `apps/web/src/main.ts`, `apps/web-worker/src/worker.ts`, and `apps/web-worker/src/protocol.ts` are additive and cleanly isolated under `p3_*` message types and `window.__FORGE_P3_API__`.

---

## Step 1: Verification of All Round 1 Findings

| Round 1 ID | Original Summary | Round 2 Verification Status | Evidence |
|---|---|---|---|
| `BLOCKER-1` | `SIM_NUMERICAL_FAILURE` crash on `NaN`/`Infinity` & uncommitted tick leak | **PARTIALLY FIXED → See Round 2 `MAJOR-1` & `MINOR-1`** | `headless-runner.ts:390-398, 493-501` now guards `isAbnormalTermination(evalRes.terminationReason)` so `NaN` in `position`/`rotation`/`massKg`/`batteryRemainingJ`/`cumulativeEnergyJ` no longer crashes. However, `rules-evaluator.ts` still omits finiteness checks on `linvel`, `angvel`, `jointsEnd`, and `powerEnd.actuators`, which still crashes `encodeForgeState` (`RangeError`). |
| `BLOCKER-2` | Float64 terrain rounding drift vs exact rational mm | **FIXED** | `terrain.ts:72-155` implements exact BigInt rational `roundRationalHalfAwayFromZero` & `evaluatePiecewiseProfileHeightMm`; `p3-core.test.ts:1009-1011, 1491` verifies bit-exact parity with Python oracle including `seed=1, 41, 101` (`includeHeights: true`) and `H_mm` multiples of 12. |
| `MAJOR-1` | `clean-finish` emitted schema-invalid Replay v2 | **FIXED** | `physics-contract.ts:198-231` uses a 3-body vehicle (chassis + 2 wheels) for `continuousJointIndices: [0, 1]`; `headless-runner.ts:169-185` enforces `bodyCount > continuousJointIndices.length`; `p3-core.test.ts:590` and `browser-p3-report.json:67-74` (`cleanFinishValid`, `chunkCount: 3`) pass. |
| `MAJOR-2` | Replay v2 odd-snapshot float64 misalignment | **FIXED** | `codec.ts:55, 104, 220-255, 1455-1565` and `verify_p3_oracle.py:1003-1039` use 8-byte raw chunk header (`u32 snapshotCount + u32 reservedZero = 0`) and per-snapshot stride `align8(4 + bodyCount * 28) + continuousJointCount * 8` (`0 mod 8`), rejecting non-zero `reservedZero` and padding on decode. |
| `MAJOR-3` | `p3-scope-matrix.md` PH/CF scrambling & false PASS | **FIXED** | Rewritten verbatim against Spec 14.2 (`PH01–PH28`) and 14.3 (`CF01–CF14`), marking `PH01–PH22` and `PH24–PH26` as `NOT_RUN`. (One remaining numeric typo on `1.5 m` vs `1.75 m` is tracked under Round 2 `MINOR-2`.) |
| `MAJOR-4` | `api-contract.md` drift vs TS exports | **MOSTLY FIXED → See Round 2 `MINOR-2`** | Regenerated from actual TS exports/signatures across all P3 packages; only the `1.5` vs `1.75` comment on `maxDynamicRadiusM` (`api-contract.md:114`) remains. |
| `MAJOR-5` | LAB `endurance` post-OOB non-crossing shuttle credit | **FIXED** | `rules-evaluator.ts:708-718` requires actual directional crossing (`sStart < 36 && sEnd >= 36` / `sStart > 4 && sEnd <= 4`); tested in `cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts:641`. |
| `MAJOR-6` | Replay v2 bomb caps & `lastRecordedTick` validation | **FIXED** | `types.ts:46-52` caps `REPLAY_MAX_BODY_COUNT = 48`, `REPLAY_MAX_JOINT_COUNT = 47`, `REPLAY_MAX_RAW_CHUNK_BYTES = 1_048_576` (1 MiB); `codec.ts:1311-1329` enforces `header.lastRecordedTick` vs final seek entry `endTick`. |
| `MAJOR-7` | Settling velocity check & `terminationDetail` priority mismatch | **FIXED** | `rules-evaluator.ts:437-444` maps details per `TerminationReason`; `rules-evaluator.ts:556-593` enforces `0.05 m/s` linear and `0.1 rad/s` angular residual limits. |
| `MINOR-1` | Duplicate rounding helper / float scaling boundary | **FIXED** | `prng-generator.ts` duplicate removed; `practice-01.ts:230` uses `scaleMmHalfAwayFromZero`; tested at `p3-core.test.ts:307`. |
| `MINOR-2` | `limitedHinge` / `slider` world-space interpolation | **FIXED** | `interpolator.ts:310-348` interpolates `limitedHinge`/`slider` in parent-relative space; `codec.ts:922-940` validates `jointKind`; tested at `cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts:1861`. |
| `MINOR-3` | `p3_run` `courseHash` format & integrity check | **FIXED** | `p3-headless-handler.ts:332-373` validates `/^[0-9a-f]{64}$/` and rejects mismatch against `bundleCourse(msg.course).courseHash`. |
| `MINOR-4` | `run-browser-p3.mjs` `chunkCount` field & report | **FIXED** | `run-browser-p3.mjs:386, 394` reads `seekTable?.length ?? 0`; `browser-p3-report.json` reports `chunkCount: 2` / `3` and `officialPhysicsConnected: false`. |
| `MINOR-5` | DESIGN validator lateral wheel X-coordinate check | **FIXED** | `categories.ts:116-135, 306` validates lateral wheel X in chassis frame via `getWheelLateralXInChassisFrame`. |
| `MINOR-6` | Concurrent P3 worker request ID collisions | **FIXED** | `apps/web/src/main.ts:594, 598, 638` uses monotonic `++p3ReqSeq` for `generateCourse` and `verifyReplay`. |
| `MINOR-7` | Stationary `sStart === gate.sM && sEnd === gate.sM` pending gate | **FIXED** | `rules-evaluator.ts:744` requires `sStart === gate.sM && sEnd > gate.sM`; tested at `cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts:720`. |
| `MINOR-8` | `ReplayRecorder.recordSnapshot` return value on flush truncation | **FIXED** | `codec.ts:424-428, 473-479` returns `false` when `this.truncated` after `flushPendingChunk` and updates `totalSnapshots`/`lastTick` strictly from committed chunks; tested at `p3-core.test.ts:774`. |
| `MINOR-9` | `FORGE-STATE-1` Tag 4 minimum 28-byte enforcement | **FIXED** | `state-digest.ts:138-142` enforces `payload.byteLength >= TAG4_BASE_PAYLOAD_BYTES` (28); tested at `p3-core.test.ts:559`. |

---

## Step 2: Detailed Round 2 Findings

### `MAJOR-1` — Incomplete `SIM_NUMERICAL_FAILURE` Finiteness Validation Causes Uncaught `RangeError` Crash (`-3 pts`, Domain 2)

- **Location**:
  - `packages/telemetry/src/rules-evaluator.ts:446–511`
  - `packages/telemetry/src/headless-runner.ts:405–413, 508–517`
  - `packages/telemetry/src/state-digest.ts:98–101`
- **Root Cause**:
  In `CourseRulesEvaluator.evaluateOuterTick()`, the upfront non-finite checks (lines 456–481) validate only:
  1. `massKg` and `position` (`tryComputeMachineCom` on `sub0`/`sub1`),
  2. `rotation` (inside `evaluateSweptInterval` at lines 495–506), and
  3. `powerEnd.batteryRemainingJ` and `powerEnd.cumulativeEnergyJ` (lines 474–481).

  They **never** validate finiteness for:
  - `bodiesStart` / `bodiesEnd` `linvel` or `angvel` during Phase 1 (`COMPETITION`) or Phase 0 ticks `1..(settlingTicks - 1)` (residual velocity is only checked on the final settling tick at lines 561–578),
  - `jointsEnd[].{positionOrAngle, velocity, unwrappedAngle}` in either phase, or
  - `powerEnd.actuators[].{command, actualCurrentA, passiveBrake}` in either phase.

  When a physics step produces `NaN` or `±Infinity` in any of these fields (for example, a constraint impulse blow-up in `linvel`/`angvel`, a NaN joint velocity/angle, or a NaN actuator current while body positions are still finite on that substep):
  1. `evaluateOuterTick` returns `terminationReason: null`.
  2. `runHeadlessSimulation` advances `competitionTicks` (or `settlingTicksCommitted`), overwrites `lastBodies`/`lastJoints`/`lastPower`, and calls `computeCurrentDigest(...)`.
  3. `encodeForgeState()` calls `writeF64()` (`state-digest.ts:98–101`), which throws an **uncaught `RangeError: FORGE-STATE-1 f64 field must be finite`**, crashing the worker/runner instead of returning a clean `SIM_NUMERICAL_FAILURE` result (`score: null`) with the last committed finite `stateDigest` per Spec Section 9.1 / CF11.
- **Required Fix**:
  1. In `CourseRulesEvaluator.evaluateOuterTick()` (before the `earlyWinner` short-circuit at line 484), validate `Number.isFinite` on every `linvel` and `angvel` component of `bodiesStart`/`bodiesEnd`, every `jointsEnd` `{positionOrAngle, velocity, unwrappedAngle}`, and every `powerEnd.actuators` `{command, actualCurrentA, passiveBrake}` across both `sub0` and `sub1`, registering `SIM_NUMERICAL_FAILURE` on any failure.
  2. Add CF11 regression tests in `tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts` injecting `NaN`/`Infinity` into `linvel`, `angvel`, `jointsEnd.unwrappedAngle`, and `powerEnd.actuators[0].actualCurrentA` during competition and mid-settling, asserting clean `SIM_NUMERICAL_FAILURE` (`score: null`), zero crash, and preserved last committed finite tick/digest.

---

### `MINOR-1` — Settling-End `SIM_NUMERICAL_FAILURE` Mutates `settlingTicksCompleted`, `originM`, and `maxProjectionM` Before Returning (`-1 pt`, Domain 2)

- **Location**: `packages/telemetry/src/rules-evaluator.ts:539, 573–578, 595–598`
- **Root Cause**:
  On the final settling tick (`settlingTicks`), `this.state.settlingTicksCompleted += 1` executes at line 539 and `this.state.originM = comS; this.state.maxProjectionM = comS;` executes unconditionally at lines 595–596 — even if line 573 triggers `SIM_NUMERICAL_FAILURE` for non-finite residual velocity. Because `headless-runner.ts:395` reads `evaluator.getTag6Progress()` to compute the final committed `stateDigest` at `(phase: 0, tick: settlingTicksCommitted)`, the failed tick's `originM` and `maxProjectionM` leak into Tag 6 of the final digest instead of preserving the prior committed tick's Tag 6 state.
- **Required Fix**:
  Moving `linvel`/`angvel` finiteness validation to the pre-mutation early short-circuit (fixing `MAJOR-1`) eliminates this path for non-finite velocities; additionally, guard lines 595–598 so `originM`/`maxProjectionM` are never mutated when `candidateDetails.has('SIM_NUMERICAL_FAILURE')` (or any abnormal termination) is present.

---

### `MINOR-2` — Documentation Drift on `maxDynamicRadiusM` (`1.5 m` vs Spec/Code `1.75 m`) (`-1 pt`, Domain 5)

- **Location**:
  - `docs/p3/p3-scope-matrix.md:36`
  - `docs/p3/api-contract.md:114`
  - (Also stale comment in `packages/telemetry/src/physics-contract.ts:129`)
- **Root Cause**:
  `FORGE_ARENA_design_v1.3.md` Section 8.1 (`1.75 m + 1 mm`), `TERRAIN_OPEN_1_RULESET.maxDynamicRadiusM` (`1.75`), and `packages/tracks/src/practice-01.ts:82` all specify `maxDynamicRadiusM = 1.75`. However:
  - `docs/p3/p3-scope-matrix.md:36` states: ``rotation-invariant `1.5 m + 1 mm` dynamic envelope``.
  - `docs/p3/api-contract.md:114` states: `readonly maxDynamicRadiusM: number; // 1.5 (from TERRAIN_OPEN_1_RULESET)`.
- **Required Fix**:
  Update both docs (and the `physics-contract.ts:129` comment if appropriate) to `1.75` / `1.75 m + 1 mm` so documentation matches Spec 8.1 and the live ruleset constant with zero drift.

---

## Domain-by-Domain Full-Scope Audit Summary

### Domain 1: Course / Terrain / PRNG / Categories (`20 / 20`)
- `prng-generator.ts`: Exact `fmix32` (`0x6d2b79f5` fallback on 0), `xorshift32`, unbiased rejection sampling, CF12 `assertFixedCourseHasNoSeed`, zero transcendentals/wall-clock/DOM/Node.
- `terrain.ts`: Exact BigInt rational `roundRationalHalfAwayFromZero` and `evaluatePiecewiseProfileHeightMm`, exact material-split sub-meshes with outward/upward normal validation (`1760` triangles on `practice-01`).
- `practice-01.ts` & `fixtures/tracks/practice-01.json`: Exact Spec 8.2 geometry (`881` height samples, `8` obstacles including 8-vertex convex hulls `r1..r3`, `7` gates), byte-for-byte hash match (`08a1019e...`).
- `lab-courses.ts`: All 4 LAB courses (`flat-speed`, `slope-climb`, `contact-step`, `endurance` with 600s / 72,000-tick cap) match Spec 8.2.
- `categories.ts`: Strict `DESIGN` (fixed controller, allowed chassis/wheels, lateral wheel X-frame check, actuator/sensor limits) and `CONTROL` (fixed machine, controller-only swap) validators verified.

### Domain 2: Rules / Envelope / Sweep / Gates / LAB (`16 / 20`)
- `envelope-sweep.ts`: Rotation-invariant box/cylinder/sphere max distance to COM, exact world X/S support projection, swept-interval upper bound + depth-6 bisection (`1.75 m + 1 mm`), zero transcendentals.
- `rules-evaluator.ts` & `headless-runner.ts`: Gate state machine (pending/trailing-edge confirm/reverse cancel/stationary non-trigger), cumulative 120-tick OOB, fall-plane immediate OOB, settling drift & velocity checks, same-tick priority & `candidateDetails` matching, LAB `contact-step` and `endurance` crossing rules all verified — **except** `MAJOR-1` (incomplete finiteness validation on `linvel`/`angvel`/`jointsEnd`/`powerEnd.actuators`) and `MINOR-1` (settling-end Tag 6 mutation on `SIM_NUMERICAL_FAILURE`).

### Domain 3: Scoring / Ranking / Manifests (`15 / 15`)
- `scoring.ts`: Exact Spec 8.3 formula (`52.94340175953079` worked example verified bit-exact vs Python oracle), strict `null` for LAB and anomalous runs, zero wall-clock inputs.
- `ranking.ts`: Exact 5-key lexicographic ranking on unrounded f64 values, `HELD` exclusion (CF04), cross-ruleset hash isolation (CF09).
- `manifest.ts`: Spec 8.4 commit/reveal verification, `verified: false` enforcement on client/imported results (`sanitizeImportedResult`), zero wall-clock timestamps.

### Domain 4: StateDigest / Replay v2 / Interpolation (`25 / 25`)
- `state-digest.ts`: Exact 211-byte header + Tags 1–7 framing matching `docs/p1/state-layout-p1.json`, `-0.0 -> +0.0` and `q/-q` sign canonicalization without grid quantization, Tag 4 `>= 28` bytes enforced, bit-exact SHA-256 parity with Python oracle.
- `codec.ts` & `crc32.ts`: IEEE 802.3 CRC32 (`0xCBF43926`), 8-byte raw chunk header (`snapshotCount` + `reservedZero = 0`), per-snapshot `align8(4 + bodyCount * 28) + continuousJointCount * 8` alignment for both even and odd snapshots, bomb caps (`48/47`, 1 MiB raw chunk), `lastRecordedTick` verification, clean truncation accounting, full CF10 tamper detection.
- `interpolator.ts`: Shortest-path SLERP/NLERP, continuous-hinge twist reconstruction (`RotX(theta_render) * D_render`) across `±240°/400°/1200°`, parent-relative `limitedHinge`/`slider` interpolation, seek/gap reset, zero extrapolation.

### Domain 5: Honesty, Docs, E2E, Oracle & Bridge Separation (`19 / 20`)
- `p3-scope-matrix.md`: Honest 1:1 mapping to Spec 14.2 (`PH01–PH28`) and 14.3 (`CF01–CF14`); every P2-dependent real-physics gate explicitly marked `NOT_RUN`.
- `browser-p3-report.json` & `run-browser-p3.mjs`: Verified `chunkCount > 0` (`2` and `3`), `cleanFinishValid: true`, `officialPhysicsConnected: false`.
- `verify_p3_oracle.py`: Independent Python reference matches TS bit-for-bit across PRNG, BigInt rational terrain, envelope, scoring/ranking, `FORGE-STATE-1`, and Replay v2 alignment/twist.
- `p3-headless-handler.ts`, `main.ts`, `worker.ts`, `protocol.ts`: Clean bridge separation, zero touches outside `forge-arena/`.
- **Deduction (`-1`)**: `MINOR-2` (`1.5` vs `1.75` `maxDynamicRadiusM` doc drift in `p3-scope-matrix.md:36` and `api-contract.md:114`).
