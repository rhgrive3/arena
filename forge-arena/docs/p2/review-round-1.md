# FORGE ARENA v1.3 — Phase P2 Adversarial Audit (Round 1)

- **Reviewer:** Role 10 (Independent Harsh Reviewer)
- **Workspace:** `/working_dir/c_b0271e8eb3dbed3a/wt-p2/forge-arena`
- **Base SHA:** `47847e0cc7d26a823e3bfc89f1f368dc4a67becc`
- **Audit Scope:** Full P2 domain — `packages/sim-core/src/*.ts` (12 files), `apps/web-worker/src/{p2-sim-handler.ts,worker.ts,protocol.ts}`, modified bridge files (`git diff`), `tests/p2/*.test.ts`, `tests/e2e/run-browser-p2.mjs`, and `docs/p2/*` against `FORGE_ARENA_design_v1.3.md` and `docs/p2/python-p2-reference.json`.

---

## Overall Score & Verdict

- **Overall Score:** **58 / 100**
- **Verdict:** **FAIL**
- **Finding Counts:** **CRITICAL: 2** | **MAJOR: 5** | **MINOR: 2** | **Total: 9**

P2 cannot be signed off for P3/P4/P5 integration in its current state. While the standalone electrical, battery, sensor, IR mapping, and `FORGE-STATE-1` binary-packing modules are well-engineered and match the independent Python oracle to `<= 1e-9`, two **CRITICAL** defects are actively masked by relaxed tests: (1) the implicit coupled drive solver crashes with `SIM_NUMERICAL_FAILURE` on two legal P2 fixtures (`walker-4leg.json` at `micro=1` and `reference-rover.json` at `micro=4`), directly violating Spec §6.2.4 #5, and (2) the Web Worker `start` loop is synchronous and blocking, starving the 4-buffer pool (`4/30` snapshots emitted, 86.7% drop rate) and rendering `pause`/`resume`/`abort` unreachable during execution. Five **MAJOR** defects (including an undocumented modification to the frozen P0 `packages/physics-rapier` package, incomplete checkpoint/rollback state, micro-substep force/contact bugs, missing standalone Tag 6 `terminationReason`, and a 960 Hz substitution inside the "240Hz" PH08 test) further block approval.

---

## Summary of Verified Strengths

1. **Sec 6.2.1–6.2.3 Electrical Model & Shared Battery Budget (`motor-gear.ts`, `battery-budget.ts`):** Exact parity (`<= 1e-9`) with the independent Python oracle across both `M200`/`M400` SKUs, all 6 regimes, all 5 gear ratios, smooth gear blend (`Pblend = 1 W`, `Wgear >= 0`, exact `E_bus - E_dump == Wj + Wgear + E_cu`), 24-iteration bisection (`lambda ≈ 0.849888` at 1 kW), strict no-regen-offset, and exact B30/B50 depletion trajectories with `E >= 0`.
2. **Sec 3.2 Sensors & IR Mapping (`ir-mapper.ts`, `sensors-contacts.ts`, `passive-elements.ts`):** All 6 valid P1 fixtures map with exact 5 mm spawn clearance, `sqrt(mu)` + `Multiply` friction combine rule, S1 slider `zeroOffsetM` and `excludedColliderPairs`, and PH02/PH03 mass/inertia readback (`<= 1e-5`). All 22 sensor kinds match the Python oracle (`<= 1e-12` raw, exact fixed-point), including `±π -> -3.141` clamping, `horizNorm < 1e-4` heading singularity, 4-tick contact latch, and non-propagation to merged sibling parts.
3. **Sec 9.1 `FORGE-STATE-1` Binary Packing & CF01/CF08 Determinism (`state-digest.ts`, `snapshot.ts`):** Bit-for-bit match with the independent Python oracle on the 665-byte canonical golden vector (`d6d297491dce06ca9a3e9cb9e94b7423268f2085af4fb13828a156aaafce516b`), `-0` and `-q` canonicalization, 10/10 bit-identical CF01 determinism, CF08 JSON permutation invariance, and exact `align8(bodyCount * 28)` zero-padded snapshot layout.
4. **Workspace Isolation:** `git status --short ..` confirms zero files outside `forge-arena/` were modified or created.

---

## Detailed Findings Table

| ID | Severity | Area | Primary Location(s) | Summary |
|---|---|---|---|---|
| **R1-01** | **CRITICAL** | Solver Convergence & Test Rigor | `packages/sim-core/src/implicit-solver.ts:731,760,1165-1279`; `tests/p2/p2-perf-stability.test.ts:206-212,296,303,325-327` | Legal fixtures (`walker-4leg` 1x, `reference-rover` 4x) crash with `SIM_NUMERICAL_FAILURE`; test masks crashes via `allowConvergenceStop: true` and ADR-0002 omits the crash |
| **R1-02** | **CRITICAL** | Web Worker & E2E Rigor | `apps/web-worker/src/p2-sim-handler.ts:227-284`; `apps/web-worker/src/worker.ts:282-353`; `tests/e2e/run-browser-p2.mjs:477-491,620` | Synchronous `runToCompletion()` blocks worker event loop, starving 4-buffer pool (`4/30` snapshots) and making `pause`/`resume`/`abort` dead code; E2E relaxes assertion to `>= 4` |
| **R1-03** | **MAJOR** | Bridge Cleanliness & P0 Freeze | `packages/physics-rapier/src/rapier-adapter.ts` (`git diff`); `docs/p2/api-contract.md:570-582` | Undocumented +25-line edit to frozen P0 `rapier-adapter.ts` contradicts `api-contract.md:582` ("無変更") and skips `wakeJointDynamicBodies` on cached `setPassiveBrake` |
| **R1-04** | **MAJOR** | Checkpoint / Rollback (PH20 / CF03) | `packages/sim-core/src/simulation.ts:1060-1144` | `takeCheckpoint()` / `restoreCheckpoint()` omits actuator torque/voltage, solver eval/residual counters, bus power, `lastFailureDiagnostic`, and `lastRuleState`, leaking rolled-back state |
| **R1-05** | **MAJOR** | Micro-Substepping (`micro > 1`) | `packages/sim-core/src/simulation.ts:361-379`; `packages/sim-core/src/implicit-solver.ts:750-782,875` | `stepSettlingTick()` freezes spring-damper forces across microsteps; both `simulation.ts` and `implicit-solver.ts` drop transient contacts from microsteps `0..micro-2` |
| **R1-06** | **MAJOR** | Spec §9.1 State Digest (Tag 6) | `packages/sim-core/src/simulation.ts:933-935`; `packages/sim-core/src/state-digest.ts:254-263,402-412` | Standalone P2 `getStateDigest()` encodes `terminationReason: ''` in Tag 6 even after termination when `ruleHook` is absent |
| **R1-07** | **MAJOR** | Test Rigor (PH08 ODE Check) | `tests/p2/p2-implicit-solver-rollback.test.ts:435-446,518-521` | PH08 test claims to match 240 Hz Python ODE (`<=1%`) but secretly runs `solveImplicitDriveSubstep` at 960 Hz (`SIM_SUBSTEP_DT / 4`) and relaxes `E_bus` to `<=5%` |
| **R1-08** | **MINOR** | Settling Lifecycle | `packages/sim-core/src/simulation.ts:472-480` | Settling completion mutates `phase = 'COMPETITION'` and `tick = 0` before checking `shouldComputeDigest()` / `shouldEmitTelemetry()`, dropping tick 360 output |
| **R1-09** | **MINOR** | Docs & Traceability Drift | `docs/p2/api-contract.md:566,570-582`; `docs/p2/spec-traceability-matrix.md:19,55,62-63`; `docs/p2/adr-0002-angvel-clamp.md:64-69` | Wrong test paths in `api-contract.md`, `PH15` marked `NOT_RUN` despite 14,400-tick run, `6.2.4`/`PH25`/`PH26` marked verified despite crashes, ADR-0002 omits `rover4x` crash |

---

## Numbered Findings

### R1-01 [CRITICAL] — Unresolved Solver Convergence Failures (`SIM_NUMERICAL_FAILURE`) on Legal P2 Fixtures Masked by `p2-perf-stability.test.ts` and Omitted from ADR-0002

- **Severity:** `CRITICAL`
- **Locations:**
  - `packages/sim-core/src/implicit-solver.ts:731, 760, 1165-1193, 1196-1279, 1290-1367`
  - `tests/p2/p2-perf-stability.test.ts:206-212, 296, 303, 325-327`
  - `docs/p2/p2-perf-report.json:58-60, 86-88`
  - `docs/p2/adr-0002-angvel-clamp.md:64-69`
- **Root Cause / Evidence:**
  - Spec v1.3 §6.2.4 #5 mandates: *"P2/P3の合法fixtureで反復失敗を解消するまで競技公開しない"*.
  - Both `docs/p2/p2-perf-report.json` and a live run of `vitest run tests/p2/p2-perf-stability.test.ts` confirm two legal P2 fixtures fail with `SIM_NUMERICAL_FAILURE`:
    - `walker-4leg.json (micro=1)`: terminated at measured tick `19` (`finalTick: 24`) with `maxRes = 0.001289 rad/s` (`> 0.001 rad/s`) and `evals max = 13`.
    - `reference-rover.json (micro=4)`: terminated at measured tick `52` (`finalTick: 62`) with `maxRes = 0.017464 rad/s` and `evals max = 24`.
  - Additionally, `reference-rover.json (micro=1)` exhibits `oneShotConvergenceRate = 0.0%`, `solverEvalsPerTick.avg = 7.76`, and `tickMs.p95 = 10.545 ms` (`12.130 ms` live), far exceeding the `4 ms` tick budget.
  - Code inspection of `implicit-solver.ts` identifies three compounding causes:
    1. **Premature strict-`||r||_∞` exit (`implicit-solver.ts:1183, 1240, 1276`):** Both `walker-4leg (micro=1)` (`evals=13`) and `reference-rover (micro=4)` (`evals=24`) abort far below `evalCap = 105` because Newton line search requires strict `||r||_∞` decrease across all 4 coupled actuators simultaneously (`cand.maxResidualRadS < current.maxResidualRadS`); when a single actuator crosses a Coulomb stick-slip kink, `improved` stays `false` and `if (!improved) break;` exits immediately.
    2. **Finite-difference step near Rapier f32 noise floor (`implicit-solver.ts:1203`):** `h = Math.max(0.01, 1e-4 * |z|)` perturbs motor torque by a tiny amount whose angle response `Δθ` in Rapier's `f32` TGS-Soft solver is swamped by `f32` quantization and contact jitter when scaled by `g / δ = 2400..4800 s⁻¹`.
    3. **Frozen `worldAxisStart` across microsteps (`implicit-solver.ts:731, 760`):** When `microSubsteps = 4`, `torquePairs` reuses `worldAxisStart` captured at `startCp` for all 4 microsteps while summing 4 separate `f32` angle differences (`deltaThetaTotal`).
  - **Test & Doc Masking:** `tests/p2/p2-perf-stability.test.ts:206-212, 296, 303` sets `allowConvergenceStop: true`, logs `[INFO] ... stopped at measured tick ...`, breaks out of the loop, and lines `325-327` explicitly omit `rover4x` and `walker1x` from `expect(m.terminated).toBe(false)`. Meanwhile `docs/p2/adr-0002-angvel-clamp.md:64-69` cites `reference-rover (micro=4)` p50/p95 (`6.557 ms` / `18.722 ms`) as if the 120-tick benchmark completed cleanly.
- **Required Fix:**
  1. Fix multi-contact and microstep convergence in `implicit-solver.ts`: refresh world joint axes per microstep, use a noise-robust Jacobian perturbation / damped Levenberg-Marquardt or `||r||_2` merit line search (with exact `||r||_∞ <= 0.001` acceptance gate preserved), and eliminate premature exits while `evalCount < evalCap`.
  2. Remove `allowConvergenceStop` from `tests/p2/p2-perf-stability.test.ts` and assert `expect(m.terminated).toBe(false)` and `expect(m.measuredTicks).toBe(ticks)` for every fixture (`rover1x`, `rover4x`, `walker1x`, `maxScale1x`).
  3. Regenerate `docs/p2/p2-perf-report.json` and update `docs/p2/adr-0002-angvel-clamp.md` with honest full-run results.

---

### R1-02 [CRITICAL] — Synchronous Blocking `runToCompletion()` in Web Worker Starves the 4-Buffer Pool (`4/30` Snapshots) and Breaks `pause`/`resume`/`abort`

- **Severity:** `CRITICAL`
- **Locations:**
  - `apps/web-worker/src/p2-sim-handler.ts:227-284`
  - `apps/web-worker/src/worker.ts:282-353`
  - `tests/e2e/run-browser-p2.mjs:477-491, 620`
  - `docs/p2/browser-p2-report.json:38-39, 92-93, 146-147`
- **Root Cause / Evidence:**
  - `P2SimulationSession.runToCompletion()` (`p2-sim-handler.ts:238-284`) executes a synchronous `while (!this.sim.isTerminated() && steps < limit)` loop with zero yields to the worker event loop.
  - Consequently, incoming `recycleBuffer`, `pause`, `abort`, and `dispose` messages cannot be dispatched until `runToCompletion()` returns.
  - `docs/p2/browser-p2-report.json:38-39, 92-93, 146-147` proves the failure: across all 3 runs of `120` ticks (`30` expected 30 Hz snapshots), only **`snapshotCount: 4`** were emitted — the 4-buffer pool filled by tick 16 and silently dropped 26/30 snapshots (86.7% loss) because `recycleBuffer` could not be processed mid-run.
  - `callbacks.isAborted()` (`p2-sim-handler.ts:252`) and `if (this.paused)` (`p2-sim-handler.ts:264`) are unreachable during `start`, and `resume()` (`p2-sim-handler.ts:227-229`) only sets `this.paused = false` without resuming the run loop.
  - `apps/web-worker/src/worker.ts:320-353` lacks `msg.runId === p2SimSession.getActiveRunId()` validation on `start`, `pause`, `resume`, and `step`, and `step` does not check `activeRunId !== null` (allowing `step` to collide with an active `bench` or `start` run).
  - **Test Masking:** `tests/e2e/run-browser-p2.mjs:620` relaxed the assertion to `assert(r.snapshotCount >= 4)` instead of verifying live buffer recycling during `start`, and lines `477-491` only sent `pause` → `resume` while idle before `step(12)`.
- **Required Fix:**
  1. Refactor `runToCompletion()` into a cooperative async/chunked scheduler (yielding via `setTimeout(0)` or `MessageChannel` every 1–4 ticks) so `recycleBuffer`, `pause`, `resume`, and `abort` are handled live; make `resume()` re-enter the chunked loop when paused mid-run.
  2. Enforce `msg.runId` and `activeRunId` state guards on `start`, `pause`, `resume`, and `step` in `worker.ts`.
  3. Tighten `tests/e2e/run-browser-p2.mjs` to assert live buffer recycling across `start` (`snapshotCount === 30` or `> 4` with verified `bufferId` reuse) and real mid-run `pause` → `resume` and `abort` behavior.

---

### R1-03 [MAJOR] — Undocumented Modification to Frozen P0 Package `packages/physics-rapier/src/rapier-adapter.ts` & Wake-Semantics Regression

- **Severity:** `MAJOR`
- **Locations:**
  - `packages/physics-rapier/src/rapier-adapter.ts` (`git diff 47847e0cc7d26a823e3bfc89f1f368dc4a67becc`, +25 lines)
  - `docs/p2/api-contract.md:570-582`
- **Root Cause / Evidence:**
  - `git status --short` shows `M packages/physics-rapier/src/rapier-adapter.ts` (adding `passiveBrakeMaxTorque` / `passiveBrakeDamping` caching to `JointRecord` and checkpoint metadata, and early-returning from `setPassiveBrake` / `clearPassiveBrake` when cached values match).
  - `docs/p2/api-contract.md:582` explicitly contradicts this: *"凍結維持確認: packages/math, packages/protocol, packages/catalog, packages/physics-rapier, packages/assembly, packages/controller-vm は無変更"*, and Section 5.2 (lines `570-580`) omits `rapier-adapter.ts` from the shared bridge patch table.
  - Furthermore, returning early in `setPassiveBrake` skips `wakeJointDynamicBodies(record)`, subtly altering `PhysicsAdapter` behavior if a body entered sleep state between calls.
- **Required Fix:**
  - Either revert `packages/physics-rapier/src/rapier-adapter.ts` and move passive-brake deduplication state into `packages/sim-core` (restoring the P0 freeze), **or** explicitly document `packages/physics-rapier/src/rapier-adapter.ts` in `docs/p2/api-contract.md` Section 5.2 as a P2 bridge patch and verify wake-safety for sleeping bodies.

---

### R1-04 [MAJOR] — Incomplete `takeCheckpoint()` / `restoreCheckpoint()` Leaks Rolled-Back Telemetry & Diagnostic State (Spec §9.1 / PH20)

- **Severity:** `MAJOR`
- **Locations:**
  - `packages/sim-core/src/simulation.ts:1060-1144`
  - `packages/sim-core/src/types.ts` (`SimulationCheckpoint`)
  - `tests/p2/p2-state-digest-checkpoint.test.ts:332-335`
- **Root Cause / Evidence:**
  - `takeCheckpoint()` and `restoreCheckpoint()` omit `lastActuatorTorqueNm`, `lastActuatorAvgVoltageV`, `totalSolverEvals`, `maxSolverResidualRadS`, `lastTickSolverEvals`, `lastTickMaxResidualRadS`, `lastTickBusPowerW`, `lastFailureDiagnostic`, and `lastRuleState` (when `config.ruleHook` is undefined).
  - After restoring a checkpoint (e.g., CF03 resume or PH20 outer-tick rollback), `getTelemetry()` and `buildSummaryResult()` leak stale/accumulated values from rolled-back future ticks (`totalSolverEvals` includes rolled-back evaluations; `jointTorqueNm`, `avgTerminalVoltageV`, and `totalBusPowerW` retain rolled-back values).
  - `tests/p2/p2-state-digest-checkpoint.test.ts:332-334` omitted `totalSolverEvals` and `maxSolverResidualRadS` assertions on `resumedSummary` vs `contSummary` (present in CF01 at lines `261-262`), allowing this defect to go undetected.
- **Required Fix:**
  - Add all omitted telemetry/diagnostic fields (`lastActuatorTorqueNm`, `lastActuatorAvgVoltageV`, `totalSolverEvals`, `maxSolverResidualRadS`, `lastTickSolverEvals`, `lastTickMaxResidualRadS`, `lastTickBusPowerW`, `lastFailureDiagnostic`, `lastRuleState`) to `SimulationCheckpoint`, restore them in `restoreCheckpoint()`, and assert full `TelemetryFrame` + `RunSummaryResult` parity in CF03 and PH20 tests.

---

### R1-05 [MAJOR] — Micro-Substepping (`physicsMicroSubsteps > 1`) Freezes Spring-Damper Forces During Settling and Drops Transient Contacts in Microsteps `0..micro-2`

- **Severity:** `MAJOR`
- **Locations:**
  - `packages/sim-core/src/simulation.ts:361-379` (`stepSettlingTick`)
  - `packages/sim-core/src/implicit-solver.ts:750-782, 875` (`evalCandidate`)
- **Root Cause / Evidence:**
  - In `simulation.ts:361-379`, `clearForcesAndTorques()`, `applyPassiveBrakesAndBearingResistance()`, and `applySliderSpringDamperForces()` execute *once* before `for (let m = 0; m < this.physicsMicroSubsteps; m++) { this.adapter.stepSubstep(); }`. When `physicsMicroSubsteps = 4`, spring-damper forces are frozen across all 4 microsteps (inconsistent with `implicit-solver.ts:750-761`, which recomputes them every microstep).
  - Both `simulation.ts:374` and `implicit-solver.ts:875` query `adapter.getActiveContacts()` only *after* the final microstep `m = microSubsteps - 1`. Any brief contact occurring in microsteps `0..microSubsteps - 2` is permanently dropped, violating Spec §3.2's 1-substep contact latch guarantee under Solution A (`micro=4`).
- **Required Fix:**
  - Move `clearForcesAndTorques()`, `applyPassiveBrakesAndBearingResistance()`, and `applySliderSpringDamperForces()` inside the microstep loop in `stepSettlingTick()`.
  - Aggregate/union `adapter.getActiveContacts()` across all microsteps `0..microSubsteps - 1` in both `stepSettlingTick()` and `implicit-solver.ts`.

---

### R1-06 [MAJOR] — Standalone P2 `FORGE-STATE-1` Tag 6 Drops `terminationReason` on Termination When `ruleHook` Is Absent (Spec §9.1)

- **Severity:** `MAJOR`
- **Locations:**
  - `packages/sim-core/src/simulation.ts:933-935`
  - `packages/sim-core/src/state-digest.ts:254-263, 402-412`
- **Root Cause / Evidence:**
  - When `config.ruleHook` is undefined (default P2 standalone mode), `this.lastRuleState` is `null`, so `encodeForgeStateV1()` uses `DEFAULT_RULE_STATE` (`terminationReason: ''`) even when `this.terminated === true` (`TIME_LIMIT`, `SIM_NUMERICAL_FAILURE`, `INVALID_DESIGN`, `VM_ERROR`).
  - Spec v1.3 §9.1 requires Tag 6 (`courseProgressAndRules`) to encode `terminationReason`.
- **Required Fix:**
  - In `simulation.ts:getStateDigest()`, synthesize a `RuleStateSnapshot` carrying `terminationReason: this.reason ?? ''` when `ruleHook` is absent (and override/propagate `this.reason` if `sim-core` terminated due to `SIM_NUMERICAL_FAILURE` / `INVALID_DESIGN` / `VM_ERROR` / `HOST_ABORT` before `ruleHook` updated its reason). Add a unit test verifying Tag 6 encodes `terminationReason` upon termination.

---

### R1-07 [MAJOR] — `PH08` ODE Cross-Check Secretly Substitutes 960 Hz (`SIM_SUBSTEP_DT / 4`) While Claiming to Verify 240 Hz Implicit Solver

- **Severity:** `MAJOR`
- **Locations:**
  - `tests/p2/p2-implicit-solver-rollback.test.ts:435-446, 518-521`
- **Root Cause / Evidence:**
  - The test description claims `PH08 & PH25: isolated M400/ratio=20/W090 spin-up matches 240Hz Python ODE (<=1%)`, yet lines `439-440` run `solveImplicitDriveSubstep` at `substepDt = SIM_SUBSTEP_DT / 4` (`960 Hz`, 240 steps) rather than the normative `SIM_SUBSTEP_DT = 1/240 s` (60 steps), and line `520` relaxes `E_bus` error to `<= 5%`.
  - Running at 960 Hz masks whether `solveImplicitDriveSubstep` actually converges and matches the 240 Hz reference at `1/240 s` on the stiff `M400 / ratio=20 / W090` fixture.
- **Required Fix:**
  - Test `solveImplicitDriveSubstep` explicitly at the normative `1/240 s` (`60` steps) against `implicit_240Hz_reference` (or if `microSubsteps=4` is required by ADR-0002, pass `substepDt: SIM_SUBSTEP_DT` with `config: { physicsMicroSubsteps: 4 }` and compare against the Python oracle's `rk45_reference` / `480Hz` reference with honest labeling and tight `E_bus` bounds).

---

### R1-08 [MINOR] — Settling Completion Tick (`tick = 360`) Drops Final `SETTLING` State Digest & Telemetry Frame

- **Severity:** `MINOR`
- **Locations:**
  - `packages/sim-core/src/simulation.ts:472-480, 902-915`
- **Root Cause / Evidence:**
  - Upon completing the final settling tick (`this.tick >= this.settlingTicks`, i.e., `360`), `stepSettlingTick()` transitions `this.phase = 'COMPETITION'` and resets `this.tick = 0` *before* calling `shouldComputeDigest()` (`tick > 0 && tick % digestEveryTicks === 0`) and `shouldEmitTelemetry()` (`tick > 0 && tick % 12 === 0`). Both evaluate `false` at `tick === 0`, silently skipping the final `t = 3.0 s` settling digest and telemetry emission.
- **Required Fix:**
  - Capture/evaluate `shouldComputeDigest()` and `shouldEmitTelemetry()` against the completed settling tick (`360`) before resetting `this.tick = 0`, or explicitly emit the settling-completion digest/telemetry on phase transition.

---

### R1-09 [MINOR] — Documentation & Traceability Matrix Drift (`api-contract.md`, `spec-traceability-matrix.md`, `adr-0002-angvel-clamp.md`)

- **Severity:** `MINOR`
- **Locations:**
  - `docs/p2/api-contract.md:566, 570-582`
  - `docs/p2/spec-traceability-matrix.md:19, 55, 62-63`
  - `docs/p2/adr-0002-angvel-clamp.md:64-69`
- **Root Cause / Evidence:**
  - `docs/p2/api-contract.md:566` lists non-existent test paths (`tests/unit/p2-*.test.ts`, `tests/physics/ph07-*.test.ts`) instead of actual `tests/p2/p2-*.test.ts`, and omits `tests/e2e/run-browser-p2.mjs`, `docs/p2/adr-0002-angvel-clamp.md`, `docs/p2/p2-perf-report.json`, and `docs/p2/browser-p2-report.json`.
  - `docs/p2/spec-traceability-matrix.md:55` lists `PH15` as `NOT_RUN (Post-Integration P3/P4/P5/CF02)` even though `tests/p2/p2-perf-stability.test.ts:464-579` and `docs/p2/p2-perf-report.json:144-162` already execute a 14,400-tick PH15 run. Meanwhile lines `19, 62-63` mark `6.2.4`, `PH25`, and `PH26` as `IMPLEMENTED_VERIFIED_P2` despite active `SIM_NUMERICAL_FAILURE` crashes.
  - `docs/p2/adr-0002-angvel-clamp.md:64-69` cites `reference-rover (micro=4)` perf numbers without disclosing the tick-52 `SIM_NUMERICAL_FAILURE` termination.
- **Required Fix:**
  - Reconcile all file inventories, gate statuses, and benchmark caveats across `api-contract.md`, `spec-traceability-matrix.md`, and `adr-0002-angvel-clamp.md` after fixing `R1-01`–`R1-08`.
