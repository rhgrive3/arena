# FORGE ARENA v1.3 — Phase P2 Independent Harsh Audit (Round 4 — 2nd Reviewer Gate)

- **Reviewer Role:** Independent Harsh Reviewer #2 (Round 4 — Second Consecutive 100/100 Gate)
- **Workspace:** `/working_dir/c_b0271e8eb3dbed3a/wt-p2/forge-arena`
- **Base SHA:** `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Audit Method:** Fresh, independent adversarial review of all P2 source modules (`packages/sim-core/src/*.ts`), Web Worker integration (`apps/web-worker/src/{p2-sim-handler,worker,protocol}.ts`), browser E2E runner & report (`tests/e2e/run-browser-p2.mjs`, `docs/p2/browser-p2-report.json`), bridge patch & P0/P1 isolation, WASM audit, Python P2 oracle, all 6 P2 Vitest suites, and all `docs/p2/*` documentation/artifacts.

---

## Overall Score & Verdict

| Metric | Result |
|---|---|
| **Overall Score** | **98 / 100** |
| **Verdict** | **CONDITIONAL** *(does not clear the 2nd consecutive 100/100 gate due to 1 valid MINOR finding)* |
| **CRITICAL Findings** | **0** |
| **MAJOR Findings** | **0** |
| **MINOR Findings** | **1** |
| **Total Open Findings** | **1** |

---

## Valid Findings

### `R4-01` (MINOR) — Unconditional `p2-perf-report.json` Overwrite in `p2-perf-stability.test.ts` Caused Markdown-to-JSON Sync Drift (`adr-0002-angvel-clamp.md`, `spec-traceability-matrix.md`, `p2-perf-report.json`)

- **Locations:**
  - `tests/p2/p2-perf-stability.test.ts:272-275`
  - `docs/p2/p2-perf-report.json:2-3,14-18,42-46,120-124,161`
  - `docs/p2/adr-0002-angvel-clamp.md:64-68,83`
  - `docs/p2/spec-traceability-matrix.md:55`
- **Evidence:**
  1. `tests/p2/p2-perf-stability.test.ts:272-275` unconditionally writes `docs/p2/p2-perf-report.json` inside `afterAll()` on every `vitest run` invocation (unlike read-only unit tests). When Vitest was run during Round 3 without Node 22 on `PATH`, it overwrote the checked-in `docs/p2/p2-perf-report.json` with a new run (`generatedAt: "2026-12-13T07:43:55.385Z"`, `nodeVersion: "v18.20.4"`).
  2. As a result, the wall-clock benchmark metrics explicitly quoted from `docs/p2/p2-perf-report.json` in `docs/p2/adr-0002-angvel-clamp.md` and `docs/p2/spec-traceability-matrix.md` no longer match the checked-in JSON artifact:
     - **`reference-rover-1x` (`tickMs`):** `adr-0002-angvel-clamp.md:67` cites `mean = 4.979 ms, p50 = 4.047 ms, p95 = 10.126 ms`, whereas `docs/p2/p2-perf-report.json:15-17` records `mean: 5.3874, p50: 4.127, p95: 11.4954`.
     - **`reference-rover-4x` (`tickMs`):** `adr-0002-angvel-clamp.md:68` cites `mean = 10.975 ms, p50 = 9.880 ms, p95 = 15.398 ms`, whereas `docs/p2/p2-perf-report.json:43-45` records `mean: 12.2034, p50: 10.8432, p95: 17.1054`.
     - **`microSubstepsComparison`:** `adr-0002-angvel-clamp.md:68,83` cites `meanRatio = 2.204×, p50Ratio = 2.441×, p95Ratio = 1.521×` (`~1.52×–2.44×`), whereas `docs/p2/p2-perf-report.json:121-123` records `meanRatio4xOver1x: 2.265, p50Ratio4xOver1x: 2.627, p95Ratio4xOver1x: 1.488`.
     - **`ph15.lateOverEarlyRatio`:** `spec-traceability-matrix.md:55` cites `late/early = 0.931x`, whereas `docs/p2/p2-perf-report.json:161` records `0.915`.
  3. Note that all deterministic physics values (`240/240 ticks`, `maxSolverResidualRadS = 9.87e-4 / 9.96e-4`, `ph18.positive.comXzDriftM = 0.002709`, `ph18.negative.failedAtTick = 35`, `ph15.energyDeltaJ = 0`, `ph15.maxConstraintAnchorErrorM = 0.000002`) match exactly; the drift is strictly in wall-clock timing figures and `nodeVersion` caused by the unguarded `afterAll()` write.
- **Required Fix:**
  1. Gate `fs.writeFileSync(REPORT_PATH, ...)` in `tests/p2/p2-perf-stability.test.ts:272-275` behind an explicit opt-in environment variable (e.g., `if (process.env.UPDATE_P2_PERF_REPORT === '1')`) so routine `vitest run` / review passes never mutate checked-in docs artifacts.
  2. Regenerate `docs/p2/p2-perf-report.json` once cleanly under Node 22 (`export PATH="/home/spark/node22/bin:$PATH" && UPDATE_P2_PERF_REPORT=1 npx vitest run tests/p2/p2-perf-stability.test.ts`).
  3. Synchronize the cited timing figures in `docs/p2/adr-0002-angvel-clamp.md:67-68,83` and `docs/p2/spec-traceability-matrix.md:55` to match the final checked-in `docs/p2/p2-perf-report.json` 1-to-1 (matching the repo's `docs-sync.test.ts` standard).

---

## Independent Verification Summary (All Technical & Spec Gates Passed)

### 1. Spec v1.3 Core Simulation Audit (`packages/sim-core/src/*.ts`) — **PASS**
- **`motor-gear.ts` (§6.2.1–§6.2.3):** Exact voltage/power/winding feasible current interval `[lo, hi]` with reserves (`V_LIM_RESERVE_V = 0.002`, `P_LIM_RESERVE_W = 0.02`), smooth gear efficiency blend (`P_BLEND_W = 1.0`, passivity `W_gear >= 0`), and exact energy identity `E_bus - E_dump === W_j + W_gear + E_cu`. Verified across 2 SKUs × 6 regimes × 5 ratios against Python oracle (`<= 1e-9`).
- **`battery-budget.ts` (§6.2.2–§6.2.3):** 2 W computer reservation per outer tick, `P_guard`, 24-iteration deterministic bisection (`λ ∈ [0, 1]`), zero regen offset across motors, zero-snap tolerance `[-1e-9 J, 0)`, and `RangeError` on physical overrun `< -1e-9 J`. Exact match on `B30` (`12962` ticks) and `B50` (`10801` ticks) depletion trajectories.
- **`passive-elements.ts` (§6.2.5, §6.3):** ForceBased zero-velocity passive brake (`PASSIVE_BRAKE_DAMPING_FACTOR = 1e6`) with idempotent `passiveBrakeCache`, `0.01 N·m` bearing resistance cap, S1 slider spring-damper forces, and mechanical+spring energy audit.
- **`sensors-contacts.ts` (§3.2, §7, §9.1):** All 22 sensor kinds implemented with exact `v_c + ω × r_p` kinematics, `headingError` singularity guard (`horizNorm < 1e-4`), `±π -> -3.141` clamp, finite check before quantization, per-collider/part external contact isolation (zero sibling propagation on merged rigid bodies), 4-tick latch vs `contactNow`, and airtime/landing diagnostics.
- **`implicit-solver.ts` (§6.2.4, §10.3):** Fast path, fixed-point, FD-Jacobian Newton/LM, polish/crease escape, strict Spec §6.2.4 acceptance gates (`<= 0.001 rad/s`, `<= 0.002 A`, `<= 0.002 N·m`, `W_gear >= -1e-8 J`, `|Δθ| <= π - 1e-3`), exact checkpoint rollback on failure, and global ruleset-level `physicsMicroSubsteps` (`1` and `4`).
- **`state-digest.ts` & `snapshot.ts` (§9.1, §9.2):** `FORGE-STATE-1` matches `docs/p2/state-layout-p2.json` and the 665-byte Python golden vector (`d6d297491dce06ca9a3e9cb9e94b7423268f2085af4fb13828a156aaafce516b`) bit-for-bit, with `-0 -> +0` and first-nonzero quaternion sign canonicalization. 30 Hz snapshot buffer packs 28 B/body `f32`, explicit zeroed `align8` padding, and 8 B/continuous hinge `f64` unwrapped angles.
- **`environments.ts`, `ir-mapper.ts`, `simulation.ts` (§5 #6–#8, §6.1, §8.2):** Analytical lowest-Y 5 mm spawn clearance, explicit mass/inertia properties with `density: 0`, `contactsEnabled: true` on movable joints with explicit `excludedColliderPairs` via `PhysicsHooks`, 360-tick settling with tick-360 digest/telemetry before phase transition without pose/velocity reset, and atomic outer-tick checkpoint/rollback on sensor/VM/solver/anchor/ledger failure.

### 2. Worker & Browser E2E Audit — **PASS**
- `apps/web-worker/src/{p2-sim-handler,worker,protocol}.ts`: Cooperative chunked scheduler (`COOPERATIVE_CHUNK_TICKS = 2` with immediate yield after snapshot), strict `runId`/`activeRunId`/`workerEpoch` guards, and 4-buffer round-robin `TransferableBufferPool` with backpressure skip.
- `tests/e2e/run-browser-p2.mjs` & `docs/p2/browser-p2-report.json`: Real headless Chromium (`/usr/bin/chromium`, `rapierVersion: "0.21.0"`, `wasmInitMs: 43.6`, `secureContext: true`, `webglUsed: false`, `0` console/page/worker errors), 3/3 bit-identical `stateDigest` (`e8e370a091c37a782995477f3ff84e3d7781947a3c8456183e5d2da250953e03`) and `energyJ` (`1569.4202452614556`), live 4-buffer recycling (`30/30`, `[8, 8, 7, 7]`), mid-run `pause`/`resume` digest parity (`digestMatchesUninterrupted: true`), mid-run `abort` (`HOST_ABORT`, `0` stray snapshots), and `step(12)` + `dispose` confirmation.

### 3. Bridge Patch, Isolation, WASM Audit & Live Command Results — **PASS**
- **`git status --short ..` & `git diff --stat 47847e0cc7d26a823e3bfc89f1f368dc4a67becc`:** 0 files outside `forge-arena/`; 0 changes to frozen P0/P1 packages (`math`, `protocol`, `catalog`, `assembly`, `controller-vm`, `physics-rapier`, `physics-probes`, `docs/p0/*`, `docs/p1/*`); exact 1-to-1 match with the 9 shared bridge files listed in `docs/p2/api-contract.md` §5.2.
- **NUL-byte scan (`packages/`, `apps/`, `tests/`, `docs/p2/`):** `NUL_HITS: []` (0 raw `0x00` bytes).
- **`npm run audit:wasm`:** **PASS** (`pass: true`, `byteLength: 3105893`, `sha256: 4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`, `0` SIMD / `0` Relaxed SIMD / `0` Atomics).
- **`npm run verify:oracle:p2`:** **PASS (7/7 checks)**.
- **`npm run typecheck` (Node 22):** **PASS (0 errors)**.
- **`npx vitest run tests/unit/docs-sync.test.ts tests/unit/architecture-deps.test.ts tests/unit/worker-protocol.test.ts` (Node 22):** **PASS (3/3 files, 24/24 tests)**.
- **`npx vitest run tests/p2/p2-electrical-battery.test.ts tests/p2/p2-ir-mapping-passive-sensors.test.ts tests/p2/p2-implicit-solver-rollback.test.ts tests/p2/p2-state-digest-checkpoint.test.ts tests/p2/p2-angvel-clamp.test.ts` (Node 22):** **PASS (5/5 files, 51/51 tests)**. *(Note: `p2-perf-stability.test.ts` was intentionally not re-run during this read-only audit to avoid mutating `docs/p2/p2-perf-report.json` via its unguarded `afterAll()` hook — see `R4-01`.)*
- **Honesty & Anti-Fabrication Check:** `docs/p2/spec-traceability-matrix.md` and `docs/p2/adr-0002-angvel-clamp.md` explicitly and honestly mark post-integration P3/P4/P5/CF02 gates and Option B (custom Rust WASM build) as `NOT_RUN`.
