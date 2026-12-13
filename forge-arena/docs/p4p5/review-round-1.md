# FORGE ARENA P4/P5 — Independent Review Round 1

- **Commit / Worktree State:** `47847e0` (dirty worktree: 10 modified shared files, 17 untracked P4/P5 files/dirs; 0 P0/P1 tests weakened; 0 invented P2/P3 simulation code)
- **Commands Executed:**
  - `git status --short` / `git diff --stat` (exit 0)
  - Static XSS grep (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`) across `apps/web/src/` and `packages/render/src/` (exit 0 — 0 code sinks found)
  - `npm run typecheck && npm test` (exit 0 — 35 test files, 401 tests passed, 0 skipped)
  - Production bundle inspection (`apps/web/dist/index.html`, `apps/web/dist/assets/index-Ypw4DeBU.js`, `apps/web/dist/assets/forge-render-CG6ydZu1.js`, `docs/p4p5/browser-p4p5-report.json`)
- **Disqualifier Check (DQ-01..DQ-10):** **FAIL (`DQ-10`)** — Initial `/` page eagerly preloads and statically imports `three-vendor` + `forge-render` (true initial gzip transfer `343,322 B` / `335.3 KiB` ≥ `250 KiB` hard cap).
  - DQ-01 (Test Weakening): PASS
  - DQ-02 (Fake PASS): PASS (honest `NOT_RUN` for P2/P3, iOS/Android, Firefox/WebKit; see `R1-M04` on misleading `excludedLazyChunks` accounting)
  - DQ-03 (Physics/Render Coupling): PASS
  - DQ-04 (P0/P1 Regression): PASS on typecheck & unit tests (`e2e` / `e2e:p1` to be re-verified after fixes)
  - DQ-05 (Resource/Buffer Leak): PASS
  - DQ-06 (XSS): PASS (0 HTML injection sinks in `apps/web/src/` & `packages/render/src/`)
  - DQ-07 (Touch Target `<44px`): INCOMPLETE COVERAGE (only 2/7 screens audited in report; see `R1-M01`)
  - DQ-08 (Horizontal Overflow): INCOMPLETE COVERAGE (only 2/7 screens audited in report; see `R1-M01`)
  - DQ-09 (Fake GPU/Device Numbers): CAUTION (SwiftShader `gpuTimeMs` needs explicit software-emulated label; see `R1-M05`)
  - **DQ-10 (Bundle / Dependency Policy Breach): FAIL**
- **Domain Scores (Raw Pre-Disqualifier):** D1: 8/10, D2: 10/12, D3: 11/12, D4: 6/10, D5: 5/10, D6: 8/12, D7: 7/10, D8: 3/8, D9: 3/8, D10: 6/8 (Raw sum: 67/100)
- **Total Score:** **0 / 100** (Automatic `0 / 100 FAIL` override per DQ-10; raw pre-disqualifier score `67 / 100`)
- **Valid Findings:** Critical: 1, High: 6, Medium: 5, Low: 1
- **Consecutive 100/100 Streak:** 0 / 2
- **Gate Verdict:** **FAIL (ITERATE)**

---

## Findings

### Critical (Disqualifier)

- **[CRITICAL] [R1-C01 / DQ-10 & D9]** `apps/web/dist/index.html:10-11`, `apps/web/dist/assets/index-Ypw4DeBU.js:2`, `apps/web/vite.config.ts:67-76`, `apps/web/src/p4p5-bootstrap.ts:13` — **Eager `three-vendor` and `forge-render` download on initial `/` breaches the `< 250 KiB` gzip budget.**
  - **Observed:** `apps/web/dist/index.html:10-11` emits `<link rel="modulepreload" crossorigin href="/assets/three-vendor-CXtUKEjb.js">` and `<link rel="modulepreload" crossorigin href="/assets/forge-render-CG6ydZu1.js">`, and `apps/web/dist/assets/index-Ypw4DeBU.js:2` statically imports both chunks at module top level. `docs/p4p5/browser-p4p5-report.json:276-286,333-348` confirms both `/assets/forge-render-CG6ydZu1.js` (`78,710 B` gzip) and `/assets/three-vendor-CXtUKEjb.js` (`119,849 B` gzip) are fetched during `"phase": "initial"` on `/`, making actual initial transfer `144,763 + 78,710 + 119,849 = 343,322 B (~335.3 KiB)`.
  - **Root Cause:** (1) `apps/web/src/p4p5-bootstrap.ts:13` eagerly imports `createTypedP2P3FixtureAdapter`, which imports `@forge-arena/render/interpolation`; (2) `apps/web/vite.config.ts:67-76` puts all `packages/render` files (including `interpolation/`) into the single `forge-render` chunk, which statically imports `three-vendor`, and Rollup hoists shared imports into `forge-render`.
  - **Expected:** Initial `/` load must NEVER fetch `three-vendor` or `forge-render` (`<link rel="modulepreload">` must not list them), and total initial `/` gzip transfer must be `< 250 KiB` (ADR-P4P5-01 / Section 10.1 / DQ-10).
  - **Required Fix:** Split pure-TS `packages/render/src/interpolation/*` (zero Three.js imports) into a separate chunk or exclude it from `forge-render` in `apps/web/vite.config.ts` so `index` never statically depends on `three-vendor` or 3D scene chunks, and verify `dist/index.html` has zero `modulepreload` for `three-vendor` / `forge-render` and `browser-p4p5-report.json` shows 0 bytes of `three-vendor` / `forge-render` in `"phase": "initial"`.

---

### High

- **[HIGH] [R1-H01 / D8]** `apps/web/src/views/spec-zip.ts:239-369`, `apps/web/src/views/spec-zip.ts:420-461`, `apps/web/src/views/spec-zip.ts:544-561`, `apps/web/src/views/spec-view.ts:107` — **Default SPEC ZIP ships an invalid `sample-machine.json` (fails P1 validation) and stripped-down stub files for `machine.schema.json` and `state-layout.json`.**
  - **Observed:**
    1. `buildDefaultSampleMachine()` (`spec-zip.ts:322,324,326,328`) uses invalid hinge property `axis: [1, 0, 0]` instead of `axisA` / `axisB` required by `machine.schema.json` and Section 3.2.
    2. `buildDefaultSampleMachine()` (`spec-zip.ts:337-339`) uses invalid sensor kinds `'courseHeadingError'`, `'courseLateralError'`, `'courseHeadingValid'` instead of `'headingError'`, `'lateralError'`, `'headingValid'` (`fixtures/machines/reference-rover.json:446-456`).
    3. `buildDefaultSampleMachine()` uses `sku: 'W140'` with mismatched anchor coordinates (`anchorA: [0.07, 0, 0]`, `anchorB: [-0.035, 0, 0]`) instead of the verified `fixtures/machines/reference-rover.json` (`W210`). Consequently `sample-machine.json`, `control-machine.json`, and `design-controller.json` fail P1 validation.
    4. `buildDefaultMachineSchema()` (`spec-zip.ts:420-461`) is a 40-line stub missing `$defs` and part/joint/actuator/sensor/controller schemas instead of the authoritative 14,522-byte `packages/protocol/machine.schema.json`.
    5. `buildDefaultStateLayout()` (`spec-zip.ts:544-561`) is a 17-line stub missing `header`, `encodingRules`, and `elementFields` instead of the authoritative 8,855-byte `docs/p1/state-layout-p1.json`.
    6. `spec-view.ts:107` calls `buildAiSubmissionKitZip(ctx.kitOptions)` without supplying the real schema, reference rover, or state layout.
  - **Expected:** Section 12 requires `sample-machine.json` to pass P1 validation and run, and requires authentic `machine.schema.json` and `state-layout.json` in the ZIP.
  - **Required Fix:** Import/embed the real `packages/protocol/machine.schema.json`, `fixtures/machines/reference-rover.json`, and `docs/p1/state-layout-p1.json` (e.g., via Vite JSON imports or generated static assets) as the default SPEC ZIP sources, and add a unit test asserting that `sample-machine.json` and `control-machine.json` extracted from the built ZIP pass `validateMachineJson` + `assembleMachine` with 0 errors.

- **[HIGH] [R1-H02 / D4]** `apps/web/src/views/arena-view.ts:143-347` — **ARENA duplicates `encodeReplayV2` / `decodeReplayV2` with an incompatible `"FORGERP2"` binary format instead of using `@forge-arena/render`'s Section 9.2 `"FARP2"` codec.**
  - **Observed:** `arena-view.ts:143` defines its own `REPLAY_V2_MAGIC = "FORGERP2"` (8 bytes), single uncompressed chunk, no `bodyMap`/`jointMap`, and no `<= 60` frame keyframe chunks — completely incompatible with `packages/render/src/interpolation/replay-v2.ts` (magic `"FARP2"`, keyframe chunks, full CF10 validation). Replays exported from ARENA cannot be decoded by `@forge-arena/render`'s `decodeReplayV2` or `SimRuntimePort.parseReplay()`.
  - **Expected:** Single authoritative Section 9.2 `ReplayV2` codec shared between `@forge-arena/render`, `SimRuntimePort`, and `ARENA`/`ANALYSIS`.
  - **Required Fix:** Remove the duplicate `"FORGERP2"` codec from `arena-view.ts` and use `encodeReplayV2` / `decodeReplayV2` from `@forge-arena/render/interpolation` (or via `SimRuntimePort`).

- **[HIGH] [R1-H03 / D5]** `apps/web/src/p4p5-bootstrap.ts:133,358-359`, `apps/web/src/views/arena-view.ts:376-500`, `apps/web/src/views/lab-view.ts:484-536` — **`SimRuntimePort` / `P2P3FixtureAdapter` is dead-wired; `ARENA` and `LAB` bypass it completely.**
  - **Observed:** `p4p5-bootstrap.ts:133` creates `fixtureAdapter = createTypedP2P3FixtureAdapter()`, but only reads `fixtureAdapter.runtimeMode` and `fixtureAdapter.p2p3IntegrationGate` (`lines 358-359`). Neither `mountArenaView` nor `mountLabView` accepts or invokes `SimRuntimePort`. Instead, `arena-view.ts:376` runs its own inline `generateTypedFixtureRun()`, and `lab-view.ts:491` runs a `window.setInterval` loop with hardcoded synthetic `speedMs = avgDrive * 3.8` formulas. This breaks the single-point P2/P3 swap guarantee (D5).
  - **Expected:** Both `ARENA` and `LAB` must execute exclusively through the injected `SimRuntimePort` (`createSimRuntimePort()`), so swapping `P2P3FixtureAdapter` for the real P2/P3 worker requires changing zero view code.
  - **Required Fix:** Pass `SimRuntimePort` into `ArenaViewContext` and `LabViewContext`, remove duplicate inline fixture loops from `arena-view.ts` and `lab-view.ts`, and route all runs, manual inputs, and replay decoding through `SimRuntimePort`. Also update `SimRunResult.score` in `apps/web/src/sim-bridge/sim-runtime-port.ts:118` from `number` to `number | null` to match LAB and abnormal termination semantics (Section 8.3).

- **[HIGH] [R1-H04 / D6 & D5]** `apps/web/src/p4p5-bootstrap.ts:71` — **Hardcoded non-SHA256 `DEFAULT_RULESET_HASH = 'terrain-open-1-v1.3-candidate'` causes CF09 ruleset mismatch.**
  - **Observed:** `p4p5-bootstrap.ts:71` initializes the store with `DEFAULT_RULESET_HASH = 'terrain-open-1-v1.3-candidate'`, whereas `p2p3-fixture-adapter.ts:19,617`, `spec-zip.ts:14`, and `spec-view.ts:14` use the real SHA-256 `TERRAIN_OPEN_1_RULESET_HASH` from `@forge-arena/catalog`. Any run produced by `P2P3FixtureAdapter` or imported from a canonical SPEC/result file will have a different `rulesetHash` than `store.activeRulesetHash`, breaking CF09 ranking isolation.
  - **Expected:** A single authoritative `TERRAIN_OPEN_1_RULESET_HASH` from `@forge-arena/catalog` used across `p4p5-bootstrap.ts`, `app-store.ts`, `P2P3FixtureAdapter`, `RANKING`, and `SPEC`.
  - **Required Fix:** Replace `DEFAULT_RULESET_HASH` in `p4p5-bootstrap.ts:71` with `TERRAIN_OPEN_1_RULESET_HASH` imported from `@forge-arena/catalog`.

- **[HIGH] [R1-H05 / D6 & D8]** `apps/web/src/views/ranking-view.ts:293-303`, `apps/web/src/state/app-store.ts:664-667` — **Ranking integrity gaps: host recalculation badge can be toggled without recalculating, imported `score` is trusted without recomputation, and `fixtureMode` runs are not flagged in ranking rows.**
  - **Observed:**
    1. `ranking-view.ts:293-303`: Clicking `"再計算済みに記録"` directly calls `ctx.store.markRunRecalculated(run.runId)` and flips `recalculationStatus` to `'host_browser_recalculated'` without re-executing the submission in ARENA (violating Section 8.4).
    2. `app-store.ts:664-667`: `sanitizeImportedRunRecord()` accepts `typeof obj.score === 'number' && Number.isFinite(obj.score)` verbatim instead of recomputing `computeSection83Score(...)` (or validating against `reason`/`progress`/`timeS`/`energyUsedJ`). A tampered JSON with `reason: 'TIME_LIMIT', progress: 0.1, score: 99.9` retains `score: 99.9` in local ranking.
    3. `ranking-view.ts`: Rows do not display a visible `FIXTURE` / `TYPED_FIXTURE_ISOLATED` indicator when `run.fixtureMode === true`.
  - **Expected:** `host_browser_recalculated` must only be set after an actual local re-run via `SimRuntimePort` (or replaced with an action that launches ARENA re-execution); imported scores must be recomputed from raw run metrics (`computeSection83Score`) rather than trusting imported `score`; `fixtureMode` runs must be visibly labeled in ranking rows.
  - **Required Fix:** Recompute `score` and `scoreBreakdown` in `sanitizeImportedRunRecord()`, label `fixtureMode` rows explicitly in `ranking-view.ts`, and wire host recalculation to an actual re-run callback (or remove the manual fake-toggle button).

- **[HIGH] [R1-H06 / D5]** `apps/web/src/sim-bridge/p2p3-fixture-adapter.ts:156-205` — **Fixture course definitions diverge from Section 8.2 normative lengths and gate distances.**
  - **Observed:** `p2p3-fixture-adapter.ts:156` defines `practice-01` with `lengthM: 24`, `gateDistancesM: [6, 12, 18]` and `lab-flat` with `lengthM: 20`.
  - **Expected:** Section 8.2 specifies `practice-01` and `lab/flat` length `40 m` with gates at `[4, 10, 14, 20, 28, 36, 40]` m.
  - **Required Fix:** Align `P2P3FixtureAdapter` course definitions with Section 8.2 (`40 m`, gates `[4, 10, 14, 20, 28, 36, 40]`, matching `packages/render/src/scene/course-scene-view.ts` and `spec-zip.ts`).

---

### Medium

- **[MEDIUM] [R1-M01 / D7]** `docs/p4p5/browser-p4p5-report.json:53-241` — **5-viewport overflow & 44px touch-target audit only covers 2 of 7 screens (`home` and `garage`).**
  - **Observed:** `viewportAudits` in `browser-p4p5-report.json` tests `360×640`, `390×844`, `768×1024`, `1024×768`, `1280×800` only on `home` and `garage`. `lab`, `arena`, `analysis`, `ranking`, and `spec` are omitted from the 5-viewport sweep.
  - **Expected:** Rubric D7 / DQ-07 / DQ-08 require zero horizontal overflow and `>= 44×44 CSS px` touch targets verified across **all 7 screens × 5 viewports** (35 combinations).
  - **Required Fix:** Extend `tests/e2e/p4p5-browser-suite.mjs` to sweep all 7 routes across all 5 viewports and emit all 35 entries in `docs/p4p5/browser-p4p5-report.json`.

- **[MEDIUM] [R1-M02 / D1, D2, D3, D4]** `docs/p4p5/api-contract.md` vs `packages/render/src/index.ts`, `packages/render/src/interpolation/index.ts` — **Extensive API contract drift on `@forge-arena/render` exports and signatures.**
  - **Observed:**
    - `QualityPreset` type is not exported; actual exports are `QualityPresetId` (`'low' | 'standard' | 'high'`, not `'medium'`), `QUALITY_PRESETS`, `getQualityPreset()` (contract listed `QUALITY_PRESET_CONFIGS` / `getQualityPresetConfig()`).
    - `ReplayV2` class is not exported; actual exports are functions `encodeReplayV2`, `decodeReplayV2`, `computeCrc32`, `ReplayV2ValidationError`, `REPLAY_V2_MAGIC_BYTES` (contract listed `ReplayV2` class and `REPLAY_V2_MAGIC`).
    - `ViewportEngine` actual methods are `getCanvas()`, `getCamera()`, `dispose(options?)`, `updateShadowTarget()` (no `getResourceStats()` or `getRendererIdentity()`).
    - `MachineSceneView` actual methods are `getGroup()`, `setExplodedFactor()`, `setCollisionDebug()`, `setShowCom()`, `setShowAxes()`, `getPickableObjects()`, `applyBodyPoses()`, `setGhostMode()` (contract listed `rootGroup`, `setVisualOptions`, `applyInterpolatedFrame`, `pickPartAtNdc`).
    - `CourseSceneView` actual property/method are `group` and `highlightGate()` (contract listed `rootGroup` / `setGateStates()`).
    - `CameraController` constructor is `(camera, domElement, options)` with `pickPart()` / `setFollowTarget()` (contract listed `(options)`).
    - `SnapshotInterpolator` exports `RENDER_DELAY_TICKS`, `MAX_INTERPOLATION_GAP_TICKS`, `ContinuousHingeTreeNode`, `SnapshotBufferRef` (contract listed `ContinuousHingeBindSpec`).
    - `RenderPerfMonitor` returns `frameIntervalMs: PercentileStats`, `cpuRenderMs: PercentileStats`, `estimatedFps`, `gpuAssets: { geometries, textures }`, `gpuTimeMs: number | null`, `budget: PerfBudgetStatus` (contract listed `fpsMean`, `frameIntervalP50Ms`, `rendererString`, `isSoftwareRenderer`).
  - **Required Fix:** Reconcile `docs/p4p5/api-contract.md` (and any needed code alignment such as `'standard'` vs `'medium'`) so 100% of documented symbols, file paths, and signatures match the compiled TypeScript exports verbatim.

- **[MEDIUM] [R1-M03 / D1 & D5]** `docs/p4p5/api-contract.md` vs `apps/web/src/sim-bridge/sim-runtime-port.ts`, `apps/web/src/sim-bridge/p2p3-fixture-adapter.ts`, `apps/web/src/p4p5-bootstrap.ts:353-364` — **`SimRuntimePort` file paths, interface methods, and `window.__FORGE_P4P5_API__` drift from `api-contract.md`.**
  - **Observed:** Actual files live in `apps/web/src/sim-bridge/` (contract said `apps/web/src/runtime/sim-runtime-port.ts` & `sim-runtime-factory.ts`); `SimRuntimeMode` uses `'LIVE_P2P3_WORKER'` (contract said `'AUTHORITATIVE_SIM_CORE'`); `SimRuntimePort` exposes `runMachine()`/`parseReplay()` instead of `startRun`/`pauseRun`/`resumeRun`/`stepRun`/`abortRun`/`setManualInput`/`recycleSnapshotBuffer`; and `window.__FORGE_P4P5_API__` (`p4p5-bootstrap.ts:353-364`) is undocumented in `api-contract.md`.
  - **Required Fix:** Finalize the unified `SimRuntimePort` interface (including manual input for LAB and run control for ARENA), align the implementation, and update `docs/p4p5/api-contract.md` to match exact paths, types, and `window.__FORGE_P4P5_API__`.

- **[MEDIUM] [R1-M04 / D10]** `docs/p4p5/browser-p4p5-report.json:324-350` — **Bundle audit hides eagerly downloaded `"phase": "initial"` chunks inside `excludedLazyChunks`.**
  - **Observed:** The E2E bundle audit subtracts `forge-render-CG6ydZu1.js` and `three-vendor-CXtUKEjb.js` into `excludedLazyChunks` even though both were fetched in `"phase": "initial"` on `/`, reporting `"initialGzipBytes": 144763, "withinBudget": true` when actual initial transfer was `343,322 B`.
  - **Required Fix:** In `tests/e2e/p4p5-browser-suite.mjs`, NEVER exclude chunks fetched during `"phase": "initial"` from `initialGzipBytes`, and add an explicit assertion that zero `three-vendor` / `forge-render` requests occur during `"phase": "initial"`.

- **[MEDIUM] [R1-M05 / D10]** `docs/p4p5/browser-p4p5-report.json:19,518-519` — **SwiftShader software-emulated `gpuTimeMs` is reported without an explicit software-emulation caveat.**
  - **Observed:** `browser-p4p5-report.json` sets `"swiftShaderWebGL2": true`, `"hasGpuTimerQuery": true`, `"gpuTimerAvailable": true`, `"gpuTimeMs": 44.663061`. Under headless SwiftShader Vulkan, `EXT_disjoint_timer_query_webgl2` measures CPU software rasterization, not hardware GPU execution.
  - **Required Fix:** Explicitly annotate `gpuTimerMode: "SWIFTSHADER_SOFTWARE_EMULATED"` (or set `hardwareGpuTimeMs: null`) whenever `swiftShaderWebGL2 === true` so no reader mistakes SwiftShader timer numbers for hardware GPU performance.

---

### Low

- **[LOW] [R1-L01 / D1]** `docs/p4p5/api-contract.md` Section 5 (Shared Bridge Patch Boundary) — **Shared modified file list needs refresh against actual `git diff --stat`.**
  - **Observed:** `git diff --stat` shows 10 modified shared files (`apps/web/index.html`, `apps/web/package.json`, `apps/web/src/main.ts`, `apps/web/src/styles.css`, `apps/web/vite.config.ts`, `package-lock.json`, `package.json`, `tests/unit/architecture-deps.test.ts`, `tsconfig.json`, `vitest.config.ts`). Verify Section 5 of `docs/p4p5/api-contract.md` lists every modified shared file accurately.
  - **Required Fix:** Sync Section 5 of `docs/p4p5/api-contract.md` with the exact final modified shared file list.
