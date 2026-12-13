# FORGE ARENA P3 — Independent Full-Scope Review Report (Round 1)

- **Reviewer**: Agent 10 (Independent Harsh Full-Scope Reviewer)
- **Target**: `/working_dir/c_6afd51f5e0c40b68/wt-p3/forge-arena` (P3 packages, worker bridge, fixtures, Python oracle, tests, E2E, docs)
- **Baseline Commit**: `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Reference Spec**: `FORGE_ARENA_design_v1.3.md` (Sections 7.1, 8.1–8.4, 9, 9.1, 9.2, 10.4, 14.1–14.6) & `docs/p1/state-layout-p1.json`
- **Overall Score**: **67 / 100**
- **Verdict**: **FAIL — DO NOT MERGE** (2 `BLOCKER`, 7 `MAJOR`, 9 `MINOR` findings)

---

## Executive Rubric Breakdown

| Audit Domain | Weight | Score | Summary |
|---|---:|---:|---|
| 1. Course / Terrain / PRNG / Categories | 20 | **14** | Float64 terrain rounding drift breaks Spec 8.2 on `seed=1` and is masked in unit tests (`BLOCKER`); duplicate unsafe `roundHalfAwayFromZero` exported; DESIGN wheel X check is world-space. |
| 2. Rules / Envelope / Sweep / Gates / LAB | 20 | **11** | `SIM_NUMERICAL_FAILURE` (NaN/Inf) crashes `runHeadlessSimulation` with uncaught `RangeError` and leaks uncommitted tick (`BLOCKER`); LAB endurance counts post-OOB non-crossings; missing settling velocity check & detail priority bug. |
| 3. Scoring / Ranking / Manifests | 15 | **15** | Exact Spec 8.3 formula, unrounded f64 tie-breaks, HELD exclusion, CF07 zero wall-clock, Spec 8.4 commit/reveal & `verified: false`. |
| 4. StateDigest / Replay v2 / Interpolation | 25 | **16** | `FORGE-STATE-1` byte layout is exact, but Replay v2 misaligns odd-snapshot `float64` angles to `4 mod 8`, default `clean-finish` fixture emits schema-invalid Replay v2, and `10_000` body/joint cap permits RLE decompression bombs. |
| 5. Honesty, Docs, E2E & Bridge Separation | 20 | **11** | `p3-scope-matrix.md` scrambles PH/CF IDs and falsely marks unrun P2 physics gates (`PH21–PH26`) as `PASS`; `api-contract.md` is pervasively drifted/hallucinated; browser report logs `chunkCount: 0`. Bridge diff is cleanly isolated inside `forge-arena/`. |
| **Total** | **100** | **67** | **Blocked by 2 BLOCKER + 7 MAJOR defects.** |

### Independent Verification Executed
- `npx vitest run tests/unit/p3-core.test.ts tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts tests/physics/ph23-ph27-ph28-p3.test.ts tests/perf/p3-benchmark.test.ts tests/unit/architecture-deps.test.ts` → **5 files, 55/55 passed** (23.61s).
- `python3 tests/python/verify_p3_oracle.py --self-test` → **PASS** (`practice01Samples: 881`, `workedScore: 52.94340175953079`, `replayCapBytes: 33554432`).
- `fixtures/tracks/practice-01.json` → **129,997 bytes**, SHA-256 `08a1019eab5b37773e9f0f4f99a69954a2219ea05900152b01b882137e12bb38` (matches `browser-p3-report.json`).
- `git diff --stat 47847e0cc7d26a823e3bfc89f1f368dc4a67becc` → **10 modified files**, all strictly inside `forge-arena/`.

---

## BLOCKER Findings

### [BLOCKER-1] Uncaught `RangeError` Crash & Uncommitted State Leakage on `SIM_NUMERICAL_FAILURE` (NaN/Infinity)
- **Location**:
  - `packages/telemetry/src/headless-runner.ts:328-342` (settling loop)
  - `packages/telemetry/src/headless-runner.ts:417-433` (competition loop)
- **Proof of Failure**:
  When a physics substep produces `NaN` or `Infinity` in `sub1.bodiesEnd` (pose/velocity) or `sub1.powerEnd`, `evaluator.evaluateOuterTick` correctly detects it and returns `terminationReason = 'SIM_NUMERICAL_FAILURE'`. However, `headless-runner.ts` unconditionally overwrites `lastBodies = sub1.bodiesEnd`, `lastPower = sub1.powerEnd`, increments `competitionTicks = tick`, and immediately calls `computeCurrentDigest(phase, tick)` → `encodeForgeState(...)` → `assertFinite(NaN)` (`state-digest.ts:57`), which **throws an uncaught `RangeError`**.
  - Instead of returning a valid `RunResult` with `reason: 'SIM_NUMERICAL_FAILURE'`, `score: null`, and the last committed finite `stateDigest` (Spec 9.1: *"tick u32 = phase内commit済みtick数"*, Spec 14.3 CF11), the headless runner crashes completely.
  - Even if `sub1` were finite while `sub0` had a numerical failure, committing `tick` leaks an uncommitted/failed tick into `competitionTicks` and `stateDigest`.
- **Required Fix**:
  Before updating `lastBodies`/`lastJoints`/`lastPower`/`lastVmTag4Payload`/`lastContacts` or incrementing `competitionTicks`, check `if (evalRes.terminationReason === 'SIM_NUMERICAL_FAILURE' || evalRes.terminationReason === 'VM_ERROR' || evalRes.terminationReason === 'HOST_ABORT')`. On abnormal termination, do **not** overwrite the last committed state or advance `competitionTicks`; compute/reuse the digest from the last committed finite tick (keeping `tick` at the last committed tick count) and return `RunResult` cleanly with `score: null`. Add a unit/conformance test passing actual `NaN` body coordinates through `runHeadlessSimulation` (not just a string `numericalFailureReason` with finite coordinates).

### [BLOCKER-2] Float64 Terrain Rounding Drift Violates Spec 8.2 Exact Half-Away-From-Zero mm Rounding & Breaks Oracle Parity on `seed=1`
- **Location**:
  - `packages/tracks/src/terrain.ts:94-167, 251-256`
  - `tests/unit/p3-core.test.ts:801-805` (test mask)
- **Proof of Spec Deviation**:
  Spec 8.2 requires exact piecewise quadratic profile evaluation and `mm整数に四捨五入 (half-away-from-zero)`. `terrain.ts:254-255` evaluates `evaluatePiecewiseProfileHeightM(sM, hillHeightM, mode)` in IEEE-754 float64 and then calls `roundHalfAwayFromZero(hM * 1000)`.
  - For any generated course whose `hillHeightMm` is divisible by `12` (e.g., `seed=1`, `step` course: `H_mm = 1572`), exact half-millimeter grid heights evaluate to `196.49999999999997` in float64 and round down to `196` instead of `197` (verified against `tests/python/verify_p3_oracle.py`, which uses exact `fractions.Fraction`).
  - This directly alters terrain vertex coordinates, collision geometry, and `courseHash` across implementations — a determinism/spec failure on the very first canonical seed (`seed=1`).
  - Worse, `tests/unit/p3-core.test.ts:801-805` hides the bug by setting `includeHeights: false` for `seed=1` and `seed=101` and only checking heights on cherry-picked `seed=41`.
- **Required Fix**:
  Compute terrain grid heights at `sMm = i * 50` using exact integer / `BigInt` rational arithmetic in millimeters (all transition knots `3500, 4500, 9500, 10500, 13500, 14500, 19500, 20500 mm` and grid steps `50 mm` yield exact rational numerators over denominators dividing `12 * 1000^2`), then apply exact `BigInt` half-away-from-zero division. Re-enable `includeHeights: true` in `tests/unit/p3-core.test.ts` for `seed=1`, `seed=101`, and add a dedicated regression test for `H_mm` multiples of `12` (`1572`, `1200`, `2400`).

---

## MAJOR Findings

### [MAJOR-1] Default `clean-finish` Fixture Generates Schema-Invalid Replay v2 (`HEADER_SCHEMA_INVALID`)
- **Location**:
  - `packages/telemetry/src/headless-runner.ts:126-143`
  - `packages/telemetry/src/physics-contract.ts:198-210`
  - `tests/e2e/run-browser-p3.mjs:257` (workaround)
- **Proof of Failure**:
  `buildDefaultJointMap` (`headless-runner.ts:133`) unconditionally assigns `childBodyIndex: idx + 1`. The default `clean-finish` typed fixture has `bodyCount = 1` but `continuousJointIndices = [0, 1]`, producing `childBodyIndex = 1` and `2` (`>= bodyCount`). When `parseAndVerifyReplay` runs (`codec.ts:893`), it rejects the recorder's own output with `HEADER_SCHEMA_INVALID`. `run-browser-p3.mjs:257` had to dodge this by switching CF01 E2E to `max-scale-48-160-47`.
- **Required Fix**:
  Either ensure single-body fixtures declare `continuousJointIndices: []` (or create realistic multi-body fixtures where each continuous joint connects a distinct child wheel body `< bodyCount`), and validate in `headless-runner.ts` that `buildDefaultJointMap` never emits `childBodyIndex >= bodyCount`. Add a test asserting `parseAndVerifyReplay` returns `valid: true` for EVERY scenario in `createTypedFixturePhysicsAdapter`.

### [MAJOR-2] Replay v2 Odd Snapshots Misalign `float64` Continuous Hinge Angles to 4-Byte Boundary
- **Location**:
  - `packages/replay/src/codec.ts:190-231` (`encodeRawChunkPayload`)
  - `packages/replay/src/codec.ts:1369-1466` (`decodeReplayChunk`)
- **Proof of Spec Deviation**:
  Spec 9.2 / 10.4 specifies 8-byte alignment for `float64` continuous hinge angles (`float64開始offsetは8byte整列`, zero-padded).
  In `encodeRawChunkPayload`:
  - Chunk header is `4` bytes (`snapshotCount: u32`).
  - Each snapshot has `4` bytes (`tick: u32`) + `align8(bodyCount * 28)` bytes + `continuousJointCount * 8` bytes.
  - Thus `stride = 4 + alignedPoseBytes + J * 8` is **always `4 mod 8`**.
  - Snapshot `0`'s `float64` array starts at `4 + 4 + alignedPoseBytes = 8 + alignedPoseBytes` (`0 mod 8`), **but Snapshot `1`'s `float64` array starts at `8 + alignedPoseBytes + J*8 + 4 + alignedPoseBytes = 4 mod 8` (NOT 8-byte aligned!)**. Every odd-indexed snapshot violates 8-byte alignment and cannot be read via zero-copy `Float64Array` views.
- **Required Fix**:
  Pad the chunk header to 8 bytes (e.g., `u32 snapshotCount` + `u32 reservedZero = 0`) and pad each snapshot's `(4B tick + bodyCount * 28B poses)` block as a unit to an 8-byte boundary (`align8(4 + bodyCount * 28)`), so `stride = align8(4 + bodyCount * 28) + J * 8` is `0 mod 8` and **every** snapshot's `float64` array starts on an exact 8-byte boundary. Update `computeSnapshotByteLength`, `decodeReplayChunk`, and `tests/python/verify_p3_oracle.py` in lockstep.

### [MAJOR-3] Honesty & Traceability Defect: `docs/p3/p3-scope-matrix.md` Scrambles PH/CF IDs and Marks Unrun P2 Physics Gates (`PH21–PH26`) as `PASS`
- **Location**: `docs/p3/p3-scope-matrix.md:25-52`
- **Proof of Honesty Gap**:
  Compare `FORGE_ARENA_design_v1.3.md` Section 14.2 & 14.3 against `docs/p3/p3-scope-matrix.md`:
  - Spec `PH21` = S1 mass/spring/damping; `PH22` = sensors (`IMU`, `DIST`, `WHEEL_ENC`); `PH24` = materials (`rubber/asphalt/gravel/wet/rock`); `PH25` = voltage/implicit motor coupling; `PH26` = bus allocation & sign reversal. **ALL FIVE are P2 real-physics gates that were NEVER run in P3.**
  - Yet `p3-scope-matrix.md:49-50` mislabels `PH21–PH24` as *"Terrain mesh geometry, practice-01, 5-course procedural generator"* and `PH25–PH26` as *"Swept gate crossing, OOB accumulation, dynamic envelope radius"* and marks them **`PASS (P3 Decoupled / Real Rapier Terrain)`**!
  - It also mislabels `PH27` (Spec: scoring discrimination/jump/endurance → doc: StateDigest/Replay), `PH28` (Spec: tri-mesh seam/ghost collision → doc: DESIGN/CONTROL validators), swaps `CF05`/`CF06`, and misdescribes `CF08` and `CF14`.
- **Required Fix**:
  Rewrite `docs/p3/p3-scope-matrix.md` strictly against `FORGE_ARENA_design_v1.3.md` Section 14.2 (`PH01–PH28`) and 14.3 (`CF01–CF14`). Mark `PH01–PH22`, `PH24–PH26` as `NOT_RUN (Requires P2 Real Physics Integration)`. For `PH23`, `PH27`, `PH28`, distinguish explicitly between what was verified with real Rapier (`PH28` tri-mesh seam rolling) vs. decoupled algebraic/fixture verification (`PH23` swept rules, `PH27` formula/fixture discrimination) vs. pending P2 real-physics integration.

### [MAJOR-4] `docs/p3/api-contract.md` Contains Pervasive Hallucinated/Drifted Signatures and False Behavioral Claims
- **Location**: `docs/p3/api-contract.md` (throughout, lines 25–155)
- **Proof of Drift**:
  1. `P2PhysicsStepAdapter.physicsBackend` (actual: `backendId`), `totalMassKg`/`totalCostCr`/`batteryCapacityJ`/`settlingReferenceComM` (actual: `massKg`/`costCr` only).
  2. `SubstepOutcome.fault` (actual: `numericalFailureReason` / `vmErrorReason`), `ContactLatchState.{bodyIndex, inContact, latched}` (actual: `{latchedContact, contactNow}`).
  3. **False behavioral claim**: Claims `CourseRulesEvaluator` enforces `maxSettlingAngVelRadS` (`0.1 rad/s`) and `maxSettlingLinVelMS` (`0.05 m/s`), which are **not implemented anywhere** in `rules-evaluator.ts`.
  4. Wrong 5-course IDs `('hill', 'step', 'rock', 'wet', 'mixed')` (actual Spec 8.2 & code: `hill, step, grip, offset, mixed`).
  5. Wrong LAB ID `lab-endurance-shuttle` (actual: `lab-endurance`).
  6. Wrong Replay v2 binary prefix (`headerCrc32` instead of `version: u16`), wrong `SnapshotInterpolator(header).sampleAtTick()` (actual: `SnapshotInterpolator(jointMap).interpolate()`), wrong `computeRunScore` (actual: `computeCompetitionScore`), wrong `evaluateTournamentEntry` signature.
- **Required Fix**:
  Regenerate `docs/p3/api-contract.md` directly from the actual exported TypeScript types and verify every signature, constant, and behavioral invariant against source code.

### [MAJOR-5] LAB `endurance` Shuttle Counts Non-Crossing / Post-OOB Positions as Legal Passes
- **Location**: `packages/telemetry/src/rules-evaluator.ts:659-670`
- **Proof of Spec Deviation**:
  Spec 8.2 states: *"s >= 36m 通過と s <= 4m 通過の交互の合法通過だけをカウントする"*.
  `rules-evaluator.ts:660-670` checks only endpoint position (`if (sEnd >= 36)` / `if (sEnd <= 4)`), not a legal forward/reverse crossing transition (`sStart < 36 && sEnd >= 36` / `sStart > 4 && sEnd <= 4`).
  - **Fairness loophole**: If a machine crosses `s = 36m` while OOB (skipped because `tickOob === true`) and later re-enters in-bounds at `s = 37m`, the next legal substep sees `sEnd = 37 >= 36` and awards a legal shuttle pass despite never legally crossing `s = 36m`.
- **Required Fix**:
  Require an actual crossing of the threshold plane on a legal substep (`sStart < 36 && sEnd >= 36` for `forward36`, `sStart > 4 && sEnd <= 4` for `reverse4`) — or explicitly track crossing state so an OOB excursion across the line cannot be credited upon re-entry.

### [MAJOR-6] Replay v2 Decompression Bomb Cap Mismatch (`10,000` Bodies/Joints) & Missing `lastRecordedTick` Consistency Check
- **Location**:
  - `packages/replay/src/codec.ts:66-67` (`MAX_BODY_COUNT = 10_000`, `MAX_JOINT_COUNT = 10_000`)
  - `packages/replay/src/codec.ts:1135-1203` (`parseAndVerifyReplay`)
- **Proof of Security/DoS & Integrity Defect**:
  1. Spec 8.1 caps machines at `<= 48` dynamic rigid bodies and `<= 47` movable joints, yet `codec.ts:66-67` allows `10,000` bodies and `10,000` joints. A single 60-snapshot chunk with `10,000` bodies + `10,000` joints expands to `60 * (4 + 280_000 + 80_000) ≈ 21.6 MiB` from a tiny RLE payload (~few KB), enabling memory exhaustion DoS on untrusted replay verification.
  2. `parseAndVerifyReplay` never verifies that `header.lastRecordedTick` equals `seekTable[seekTable.length - 1].endTick` (or `null` when `chunkCount === 0`), allowing forged header metadata to pass verification.
- **Required Fix**:
  Enforce Spec-aligned upper bounds (`MAX_BODY_COUNT = 64` or `48`, `MAX_JOINT_COUNT = 64` or `47`, plus a strict per-chunk `maxRawChunkBytes` cap well below `32 MiB`) and validate `header.lastRecordedTick` against the final seek entry's `endTick` (or `null` when empty).

### [MAJOR-7] Missing Settling Residual Velocity/Vibration Check & `terminationDetail` Priority Mismatch
- **Location**:
  - `packages/telemetry/src/rules-evaluator.ts:538-555` (settling completion)
  - `packages/telemetry/src/rules-evaluator.ts:432-437` (`setCandidate`)
- **Proof of Defect**:
  1. `rules-evaluator.ts:538-555` only checks horizontal COM drift (`> 0.05m`), envelope, OOB, and fall plane during settling; it never checks residual linear/angular velocity at settling end (Spec 5 / PH18 settling stability; moreover `docs/p3/api-contract.md:54` falsely claims `0.05 m/s` and `0.1 rad/s` are enforced).
  2. In `setCandidate` (`rules-evaluator.ts:432-437`), `if (detail === null && msg !== null) detail = msg;` retains the **first** non-null message in evaluation order rather than the message belonging to the highest-priority `winner` selected by `selectHighestPriorityTerminationReason(candidates)`. If a lower-priority candidate is pushed before a higher-priority one, `terminationDetail` mismatches `terminationReason`.
- **Required Fix**:
  Store `(reason, detail)` pairs so `terminationDetail` always comes from the winning highest-priority `TerminationReason`. Clarify and align settling residual velocity enforcement with Spec 5 / P2 contract (either enforce finite velocity thresholds on `bodiesEnd` at settling end or explicitly document it as P2-owned and remove the false claim from `api-contract.md`).

---

## MINOR Findings

### [MINOR-1] Duplicate Unsafe `roundHalfAwayFromZero` Exported Publicly by `@forge-arena/tracks`
- **Location**: `packages/tracks/src/prng-generator.ts:135-141`, `packages/tracks/src/index.ts:13`, `packages/tracks/src/practice-01.ts:229`
- **Issue**: `prng-generator.ts` implements `Math.floor(value + 0.5)` (which wrongly rounds `0.49999999999999994` to `1` in IEEE-754) and `index.ts` exports it instead of `terrain.ts`'s `Math.trunc`+fractional-part implementation. Also `practice-01.ts:229` uses float division instead of `scaleMmHalfAwayFromZero`.
- **Fix**: Deduplicate to a single safe `roundHalfAwayFromZero` implementation (and exact integer/BigInt scaling in `practice-01.ts`).

### [MINOR-2] Limited Hinges & Sliders Interpolated in World Space Instead of Parent-Relative Space
- **Location**: `packages/replay/src/interpolator.ts:218-298`
- **Issue**: Spec 10.4 specifies *"限定hinge/sliderは親子相対transformを補間し親の高速回転を子へ伝える"*. `interpolator.ts` only reconstructs `continuous` hinges in parent-relative tree order; limited hinges and sliders fall back to independent world-space lerp/slerp, which can cause visual detachment when the parent chassis rotates rapidly.
- **Fix**: Extend the joint map / tree traversal to support parent-relative transform interpolation for limited hinges and sliders as well.

### [MINOR-3] `handleP3Run` Does Not Validate `courseHash` Hex Format or Match Against `msg.course`
- **Location**: `apps/web-worker/src/p3-headless-handler.ts:331-342`
- **Issue**: Only checks `typeof msg.courseHash === 'string' && msg.courseHash.length === 64`. A 64-char non-hex string passes validation and crashes inside `encodeForgeState`, while a valid hex hash that does not match `msg.course` is silently stamped into `RunResult` and `stateDigest`.
- **Fix**: Validate `/^[0-9a-f]{64}$/` and verify `msg.courseHash === computeCourseHash(msg.course)` (or compute it authoritatively).

### [MINOR-4] False `"chunkCount": 0` in Browser E2E Report
- **Location**: `tests/e2e/run-browser-p3.mjs:367`, `docs/p3/browser-p3-report.json:64`
- **Issue**: `verifyValid.index?.chunks?.length ?? 0` reads a nonexistent `.chunks` property instead of `verifyValid.index?.seekTable?.length ?? 0`, recording `"chunkCount": 0` for a valid non-empty replay.
- **Fix**: Change to `verifyValid.index?.seekTable?.length ?? 0` and re-run `run-browser-p3.mjs` to refresh `docs/p3/browser-p3-report.json`.

### [MINOR-5] DESIGN Category Wheel Lateral Placement Checks World `x` Instead of Relative to Chassis
- **Location**: `packages/tracks/src/categories.ts:285-294`
- **Issue**: Checks `wheelPart.pose.p[0] > 0` / `< 0` in world coordinates rather than relative to `chassis.pose.p[0]` (or chassis local frame).
- **Fix**: Check `wheelPart.pose.p[0] - chassis.pose.p[0]` (or transform into root chassis local frame).

### [MINOR-6] `Date.now()` Request ID Collision Risk in `window.__FORGE_P3_API__`
- **Location**: `apps/web/src/main.ts:596, 636`
- **Issue**: `generateCourse` and `verifyReplay` default `reqId` using `Date.now()`. Two concurrent calls within the same millisecond overwrite each other in `pendingP3Requests`, leaving the first Promise hanging until timeout.
- **Fix**: Use a monotonically increasing counter (e.g., `++p3ReqSeq`).

### [MINOR-7] Gate Crossing Triggers on Stationary `sStart === gate.sM && sEnd === gate.sM`
- **Location**: `packages/telemetry/src/rules-evaluator.ts:696-701`
- **Issue**: If a machine sits exactly on `s = gate.sM` without forward motion (`sStart === gate.sM && sEnd === gate.sM`), the `else if` branch sets `pendingGate = true`. Should require strictly forward entry (`sStart < gate.sM && sEnd >= gate.sM`, or `sStart === gate.sM && sEnd > gate.sM` if spawned/resumed on the boundary).
- **Fix**: Tighten `sStart === gate.sM && sEnd >= gate.sM` to `sStart === gate.sM && sEnd > gate.sM`.

### [MINOR-8] `ReplayRecorder.recordSnapshot` Returns `true` Even When `flushPendingChunk` Truncates/Drops That Snapshot
- **Location**: `packages/replay/src/codec.ts:398-402`
- **Issue**: When the 60th snapshot triggers `flushPendingChunk()` and exceeds the 32 MiB cap, the chunk is dropped and `truncated = true` is set, but `recordSnapshot` still returns `true` and increments `totalSnapshots`.
- **Fix**: Return `!this.truncated` (or check truncation status after `flushPendingChunk`) and keep `totalSnapshots`/`lastTick` consistent with actually committed chunks.

### [MINOR-9] `encodeForgeState` Does Not Enforce Minimum Tag 4 Payload Length (`>= 28` Bytes)
- **Location**: `packages/telemetry/src/state-digest.ts:160-171`
- **Issue**: `docs/p1/state-layout-p1.json` defines Tag 4 fixed header as 28 bytes (`pc, tick_count, fault_code, last_step_insn, mem_bytes, stack_depth, reg_count`). `normalizeVmTag4Payload` accepts a 0-byte `Uint8Array` without error.
- **Fix**: Validate `vmPayload.byteLength >= 28` (consistent with `createEmptyVmTag4Payload()`).

---

## INFO (Verified Strengths)

1. **`FORGE-STATE-1` Byte Layout (`packages/telemetry/src/state-digest.ts`)**: Verified exact match against `docs/p1/state-layout-p1.json` — 211B header (`FORGE-STATE-1\0` + 6×32B hashes + `phase u8` + `tick u32 LE`), Tags 1–7 in ascending order, sign-canonicalized quaternion without grid quantization, `-0 -> +0` normalization, and Tag 4 wrapper-stripping heuristic safe against `reg_count <= 128`.
2. **Swept-Interval Upper Bound Math (`packages/telemetry/src/envelope-sweep.ts`)**: Mathematically sound — because both body translation and machine COM interpolate linearly in `t` and Euclidean norm is convex, `max(rA, rB) + rotRadius * pi * sin(dTheta/2)` is a valid conservative upper bound with zero transcendentals, refined by depth-6 bisection. Cylinder, box, sphere, and convex formulas match Spec 8.1 exactly.
3. **Scoring, Ranking & Manifests (`scoring.ts`, `ranking.ts`, `manifest.ts`)**: Exact Spec 8.3 formula, unrounded f64 lexicographic tie-breaks, HELD exclusion of anomalous/missing/mismatched-ruleset runs (CF04/CF09), zero wall-clock inputs (CF07), and Spec 8.4 commit/reveal with `verified: false`.
4. **Real Rapier Tri-Mesh Seam Test (`tests/physics/ph23-ph27-ph28-p3.test.ts:156-309`)**: Genuine Rapier dynamic W140 wheel rolling across all 5 `practice-01` material-split seams with `FIX_INTERNAL_EDGES: true`, zero tunneling, and `< 8 deg` contact normal deviation.
5. **Clean Bridge Separation**: `git diff 47847e0cc7d26a823e3bfc89f1f368dc4a67becc` modifies only 10 files, all strictly inside `forge-arena/` with zero touches outside `forge-arena/`.
