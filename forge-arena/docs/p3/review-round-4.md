# FORGE ARENA v1.3 — Phase P3 Independent Harsh Full-Scope Review (Round 4 — Final Confirmation Gate)

- **Repository**: `/working_dir/c_6afd51f5e0c40b68/wt-p3/forge-arena`
- **Branch / Baseline**: `p3-course-scoring-replay` vs `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Review Role**: Independent Harsh Full-Scope Reviewer (Round 4 — adversarial second-opinion audit)
- **Final Score**: **91 / 100**
- **Finding Counts**: `BLOCKER: 0` | `MAJOR: 2` | `MINOR: 3`
- **Gate Verdict**: **CONDITIONAL / NEEDS MINOR HARDENING** (0 blockers; 2 major edge-case/lifecycle defects and 3 minor validation defects found beyond Round 3)

---

## 1. Independent Verification Runs

All required verification commands were executed independently from scratch in this audit:

| Command | Result | Key Observed Output |
|---|---|---|
| `git diff --stat 47847e0cc7d26a823e3bfc89f1f368dc4a67becc` | PASS | 10 tracked files modified (`+291 / -2`) + untracked P3 packages, tests, fixtures, and docs |
| `npm run typecheck` | PASS | `tsc -p tsconfig.json --noEmit && tsc -p tsconfig.tests.json --noEmit` exited 0 |
| `npx vitest run tests/unit/p3-core.test.ts tests/conformance/cf03-cf04-cf07-cf09-cf10-cf11-cf13-p3.test.ts tests/physics/ph23-ph27-ph28-p3.test.ts tests/perf/p3-benchmark.test.ts tests/unit/architecture-deps.test.ts` | PASS | **5 test files, 68 tests passed** (42.87s). 600s LAB endurance (72,000 ticks): `3246.1 ms`; 32 MiB replay cap stress: `33,554,174 B` (`truncated=true`, `657.4 ms`); max-scale 48b/160c/47j (240 ticks): p50=`3.203 ms`, p95=`4.204 ms`, max=`8.545 ms`. |
| `python3 tests/python/verify_p3_oracle.py --self-test` | PASS | All 6 oracle suites (`prng`, `course_generator`, `envelope_and_support`, `scoring_and_ranking`, `forge_state_v1`, `replay_and_twist`) passed. `practice01Samples: 881`, `practice01MidHeightMm: 1000`, `workedScore: 52.94340175953079`, `sampleStateByteLength: 538`, `replay120sBytes: 6220800`, `replay600sBytes: 31104000`, `replayCapBytes: 33554432`. |
| `fixtures/tracks/practice-01.json` integrity check | PASS | 129,997 bytes, SHA-256 `08a1019eab5b37773e9f0f4f99a69954a2219ea05900152b01b882137e12bb38` (matches `docs/p3/browser-p3-report.json`), 881 terrain samples, 8 obstacles, 7 gates. |
| Adversarial runtime probe (esbuild + node) | REPRODUCED | Empirically reproduced `F-01`, `F-03`, `F-04`, and `F-05` directly against compiled TypeScript sources. |

---

## 2. Domain Scorecard

| # | Domain | Weight | Score | Deduction | Findings |
|---|---|---:|---:|---:|---|
| 1 | Course / Terrain / PRNG / Categories | 20 | **20** | 0 | None |
| 2 | Rules / Envelope / Sweep / Gates / LAB | 20 | **17** | -3 | `F-01` (MAJOR) |
| 3 | Scoring / Ranking / Manifests | 15 | **13** | -2 | `F-03` (MINOR), `F-04` (MINOR) |
| 4 | StateDigest / Replay v2 / Interpolation | 25 | **24** | -1 | `F-05` (MINOR) |
| 5 | Honesty, Docs, E2E, Oracle & Bridge Separation | 20 | **17** | -3 | `F-02` (MAJOR) |
| **Total** | | **100** | **91** | **-9** | **0 BLOCKER, 2 MAJOR, 3 MINOR** |

---

## 3. Detailed Findings

### [F-01] MAJOR (-3 pts, Domain 2) — Unchecked `body.rotation` finiteness on collider-less bodies crashes `runHeadlessSimulation` instead of cleanly terminating with `SIM_NUMERICAL_FAILURE` (CF11)

- **Location**:
  - `packages/telemetry/src/rules-evaluator.ts:425-466` (`CourseRulesEvaluator.findNonFiniteSubstepDetail`)
  - `packages/telemetry/src/envelope-sweep.ts:620-672` (`evaluateSweptInterval`)
- **Root Cause**:
  - `CourseRulesEvaluator.findNonFiniteSubstepDetail` validates `body.linvel`, `body.angvel`, `jointsEnd`, and `powerEnd.actuators`, while `tryComputeMachineCom` validates `body.massKg` and `body.position`. **Neither validates `body.rotation`**.
  - `evaluateSweptInterval` only inspects `body.rotation` for bodies that own at least one collider (and returns early when `colliders.length === 0`).
  - Consequently, if any body without a collider (or any body when `colliders.length === 0`) produces a non-finite quaternion (e.g., `[NaN, 0, 0, 1]`), `CourseRulesEvaluator.evaluateOuterTick` fails to trigger `SIM_NUMERICAL_FAILURE` and returns `terminationReason: null`.
- **Empirical Reproduction**:
  - Constructing a 2-body fixture where only body 0 has a collider and injecting `rotation: [NaN, 0, 0, 1]` on body 1 in `sub1.bodiesEnd`:
    - `CourseRulesEvaluator.evaluateOuterTick('SETTLING', [s0, s1])` returned `{ terminationReason: null, terminationDetail: null }`.
    - `runHeadlessSimulation(...)` committed the corrupted state and crashed with an uncaught `RangeError: Non-finite q.x: NaN` inside `computeForgeStateDigest` -> `canonicalizeQuatSignOnly`, violating CF11 clean abnormal termination and pre-failure state preservation.
- **Recommended Fix**:
  - Add a finiteness check on all 4 components of `body.rotation` (`[qx, qy, qz, qw]`) inside `CourseRulesEvaluator.findNonFiniteSubstepDetail` for both `bodiesStart` and `bodiesEnd` (and verify non-zero norm or reject zero-norm/non-finite quaternions cleanly as `SIM_NUMERICAL_FAILURE`).

---

### [F-02] MAJOR (-3 pts, Domain 5) — `pendingP3Requests` leaks on worker restart, and `runHeadless` omits `++p3ReqSeq` / duplicate-ID guard (contradicting `api-contract.md`)

- **Location**:
  - `apps/web/src/main.ts:439-445` (`spawnWorker`)
  - `apps/web/src/main.ts:617-636` (`window.__FORGE_P3_API__.runHeadless`)
  - `docs/p3/api-contract.md:273`
- **Root Cause**:
  1. **Worker restart leak**: In `spawnWorker()` (`main.ts:441-445`), all entries in `pendingValidations` are explicitly resolved with `{ workerError: true, status: 'HOST_ABORT', code: 'WORKER_RESTARTED', ... }` and cleared. However, `pendingP3Requests` is **never resolved or cleared** on worker restart. Any in-flight `generateCourse`, `runHeadless`, or `verifyReplay` calls stay pending until their 15s/30s timers fire.
  2. **`runHeadless` request ID collision & contract mismatch**: `generateCourse` (`main.ts:598`) and `verifyReplay` (`main.ts:638`) both generate unique monotonic IDs using `++p3ReqSeq`, matching `docs/p3/api-contract.md:273` (`monotonic ++p3ReqSeq request IDs`). However, `runHeadless` (`main.ts:618`) sets `const reqId = req.requestId ?? \`p3-run-${req.runId}\`;` without `++p3ReqSeq` and without checking `pendingP3Requests.has(reqId)` (unlike `validate` at `main.ts:551`). Two overlapping calls with the same `runId` (or caller-supplied `requestId`) overwrite the first entry in `pendingP3Requests`, stranding the earlier promise until its 30s timeout.
- **Recommended Fix**:
  - In `spawnWorker()`, iterate `pendingP3Requests`, resolve each entry with `{ workerError: true, code: 'WORKER_RESTARTED', message: 'Worker restarted before P3 request completed.' }`, and call `pendingP3Requests.clear()`.
  - Change `main.ts:618` to `const reqId = req.requestId ?? \`p3-run-${req.runId}-${++p3ReqSeq}\`;` and add a `pendingP3Requests.has(reqId)` duplicate guard across all three `__FORGE_P3_API__` methods.

---

### [F-03] MINOR (-1 pt, Domain 3) — `evaluateTournamentEntry` does not validate domain bounds on `score`, `progress`, or `energyJ`

- **Location**: `packages/telemetry/src/ranking.ts:152-162`
- **Root Cause**:
  - `evaluateTournamentEntry` checks `Number.isFinite(res.score)`, `Number.isFinite(res.progress)`, and `Number.isFinite(res.energyJ)`, plus integer `res.ticks >= 0` and `dt = 1/120`.
  - It does **not** enforce domain bounds: `0 <= res.score <= 100`, `0 <= res.progress <= 1`, `res.energyJ >= 0`, or consistency between `FINISHED` (`progress === 1`, `score >= 40`) vs DNF (`score < 40`).
- **Empirical Reproduction**:
  - Calling `evaluateTournamentEntry('bot-bad', [h], h, [{ ..., reason: 'FINISHED', progress: -0.5, score: 999, energyJ: -5000 }])` returned `status: 'RANKED'` with `{ meanScore: 999, meanProgress: -0.5, totalEnergyJ: -5000 }` instead of `status: 'HELD'` with `INVALID_METRICS`.
- **Recommended Fix**:
  - Extend the `INVALID_METRICS` predicate in `ranking.ts:152-162` to require `res.score >= 0 && res.score <= 100`, `res.progress >= 0 && res.progress <= 1`, and `res.energyJ >= 0`.

---

### [F-04] MINOR (-1 pt, Domain 3) — Case-sensitivity mismatch on 64-hex hashes in `manifest.ts`

- **Location**: `packages/telemetry/src/manifest.ts:13, 224-237, 254-263`
- **Root Cause**:
  - `HEX_64_RE = /^[0-9a-f]{64}$/i` (line 13) permits uppercase hex in `createPreDeadlineManifest`, `createSubmissionReceiptManifest`, and `verifyPostDeadlineReveal`.
  - However, `sha256Hex()` always produces lowercase hex, and `verifyPostDeadlineReveal` compares hashes with case-sensitive `===` (lines 232, 256).
- **Empirical Reproduction**:
  - Passing `bundle.commitHash.toUpperCase()` to `verifyPostDeadlineReveal` passes the regex check at line 224, yet fails line 232 with `commitHashMatches: false` (`Commit hash mismatch: expected D808... vs computed d808...`).
- **Recommended Fix**:
  - Either enforce canonical lowercase hex strictly (`const HEX_64_RE = /^[0-9a-f]{64}$/;`) across all manifest APIs, or normalize hashes via `.toLowerCase()` before JCS serialization and comparison.

---

### [F-05] MINOR (-1 pt, Domain 4) — `clamp01(NaN)` returns `NaN` in `packages/replay/src/interpolator.ts`

- **Location**: `packages/replay/src/interpolator.ts:49-57` (`clamp01`) and `71-110` (`slerpShortestQuat`)
- **Root Cause**:
  - `clamp01(v)` checks `if (v <= 0) return 0; if (v >= 1) return 1; return v;`. For `v = Number.NaN`, both comparisons evaluate to `false`, so `clamp01(NaN)` returns `NaN`.
  - `interpolateSnapshots(snapA, snapB, NaN, ...)` forwards `NaN` into `lerpVec3` and `slerpShortestQuat`, which bypasses `alpha <= 0` / `alpha >= 1`, computes `NaN` quaternion components, and throws an opaque `RangeError: Non-finite q.x: NaN` inside `quatNormalize`.
- **Empirical Reproduction**:
  - `interpolateSnapshots(snapA, snapB, Number.NaN, [])` threw `RangeError: Non-finite q.x: NaN` inside `quatNormalize`.
- **Recommended Fix**:
  - Guard `if (!Number.isFinite(v) || v <= 0) return 0;` in `clamp01` (or explicitly validate `Number.isFinite(alpha)` at the public entry points with a clear `RangeError('alpha must be finite')`).

---

## 4. Domain-by-Domain Audit Summary

1. **Domain 1 — Course / Terrain / PRNG / Categories (`20 / 20`)**:
   - `prng-generator.ts`: Exact Murmur3 `fmix32`, `0 -> 0x6d2b79f5`, `xorshift32`, unbiased rejection sampling, and Spec 8.2 course order (`hill`, `step`, `grip`, `offset`, `mixed`) and parameter bounds verified.
   - `terrain.ts` & `practice-01.ts`: Exact $C^1$ quadratic spline profile rounded to integer mm, 881 samples, 1,760 triangles, upward normals, material zones, and byte-exact `fixtures/tracks/practice-01.json` verified.
   - `categories.ts` & `lab-courses.ts`: Spec 7.1 `wheel`/`walker`/`free` rules (`s = -z`, front/rear wheel axis, actuator/sensor sets) and all 4 LAB courses (`contact-step`, `ramp`, `traction`, `endurance`) verified.
2. **Domain 2 — Rules / Envelope / Sweep / Gates / LAB (`17 / 20`)**:
   - Swept interval checks (ball-envelope, corridor width, floor, gates, settling), multi-gate single-tick handling, LAB `contact-step`/`endurance` telemetry, and `clone()` deep-copy isolation are solid.
   - Deducted `-3` for `F-01` (unchecked `body.rotation` finiteness on collider-less bodies).
3. **Domain 3 — Scoring / Ranking / Manifests (`13 / 15`)**:
   - Scoring formula, worked example (`52.94340175953079`), zero wall-clock (`ticks * 1 / 120`), exact f64 lexicographic tie-breaks, `HELD` exclusion, and `sanitizeImportedResult` (`verified: false`) are solid.
   - Deducted `-2` for `F-03` (missing domain bounds in `evaluateTournamentEntry`) and `F-04` (`HEX_64_RE` case-sensitivity mismatch).
4. **Domain 4 — StateDigest / Replay v2 / Interpolation (`24 / 25`)**:
   - `FORGE-STATE-1` 211-byte header + Tag 1–7 framing, `-0 -> +0` normalization, quaternion sign-only canonicalization, Replay v2 8-byte alignment, RLE codec, CRC32, 32 MiB cap, truncated/corrupted buffer handling, and continuous-hinge tree twist interpolation are rock solid.
   - Deducted `-1` for `F-05` (`clamp01(NaN)` leaking `NaN`).
5. **Domain 5 — Honesty, Docs, E2E, Oracle & Bridge Separation (`17 / 20`)**:
   - `p3-scope-matrix.md`, `browser-p3-report.json`, `p3-headless-handler.ts`, and `verify_p3_oracle.py` are honest, thorough, and cleanly separate fixture physics from Rapier P4 integration.
   - Deducted `-3` for `F-02` (`pendingP3Requests` not cleared on `spawnWorker()`, and `runHeadless` missing `++p3ReqSeq` / duplicate guard vs `api-contract.md:273`).
