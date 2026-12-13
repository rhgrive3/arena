# FORGE ARENA P4/P5 — Independent Review Round 2

- **Commit / Worktree State:** `47847e0` (dirty worktree: 10 modified shared files matching `docs/p4p5/api-contract.md` Section 5; 0 P0/P1 tests weakened; 0 invented P2/P3 simulation code)
- **Commands Executed:**
  - `git rev-parse --short HEAD && git diff --stat` (exit 0 — 10 modified shared files, 278 insertions, 16 deletions)
  - Static XSS grep (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`) across `apps/web/src/` and `packages/render/src/` (exit 0 — 0 code sinks found; comments only)
  - Duplicate codec grep (`FORGERP2`) across `apps/web/src/` and `packages/render/src/` (exit 0 — 0 matches)
  - `npm run typecheck && npm test` (exit 0 — **35 test files passed, 411 tests passed, 0 skipped**)
  - Live artifact & contract cross-checks on `apps/web/dist/index.html`, `docs/p4p5/browser-p4p5-report.json`, `docs/p4p5/api-contract.md`, `apps/web/src/p4p5-bootstrap.ts`, `apps/web/src/sim-bridge/sim-runtime-port.ts`, `apps/web/src/sim-bridge/p2p3-fixture-adapter.ts`, `apps/web/src/views/spec-zip.ts`, `apps/web/src/views/arena-view.ts`, `apps/web/src/views/lab-view.ts`, `apps/web/src/views/ranking-view.ts`, `apps/web/src/state/app-store.ts`
- **Disqualifier Check (DQ-01..DQ-10):** **PASS (0 triggered)**
  - DQ-01 (Test Weakening): PASS (35 files / 411 tests passed, 0 skipped, 0 P0/P1 tests modified/weakened)
  - DQ-02 (Fake PASS / Dishonest Status): PASS (`overallStatus: "PASS_WITH_NOT_RUN_GATES"`; all 5 external/physical gates honestly `NOT_RUN` with `notRunReasons`)
  - DQ-03 (Physics/Render Coupling): PASS (`architecture-deps.test.ts` 9/9 PASS; zero sim/rapier imports in `@forge-arena/render`)
  - DQ-04 (P0/P1 Regression): PASS (`initialHomeZeroCanvas: PASS`; typecheck + 411 unit/conformance/physics tests PASS)
  - DQ-05 (Resource/Memory/Buffer Leak): PASS (`leakTest20x`: 24 mounts / 24 disposals / `activeViewports: 0`, `lastDisposeMemory: { geometries: 0, textures: 0 }`)
  - DQ-06 (XSS): PASS (0 HTML injection sinks in `apps/web/src/` and `packages/render/src/`; filenames exclude `machine.name`)
  - DQ-07 (Touch Target `<44px`): PASS (35/35 matrix cells: `undersizedButtonCount: 0`, `clippedButtonCount: 0`)
  - DQ-08 (Horizontal Overflow): PASS (35/35 matrix cells: `horizontalOverflowPx: 0`)
  - DQ-09 (Fake GPU / Physical Device Numbers): PASS (`gpuTimerMode: "SWIFTSHADER_SOFTWARE_EMULATED"`, `hardwareGpuTimeMs: null`, `realDeviceIos: NOT_RUN`, `realDeviceAndroid: NOT_RUN`)
  - DQ-10 (Dependency / Bundle Policy): PASS (`dist/index.html` has 0 3D preloads; `initial3dChunkCount: 0`; `initialUiKiB: 203.64 <= 250 KiB`; `totalMiB: 2.611 <= 3 MiB`)
- **Domain Scores:** D1: 10/10, D2: 12/12, D3: 12/12, D4: 10/10, D5: 10/10, D6: 12/12, D7: 10/10, D8: 8/8, D9: 8/8, D10: 8/8
- **Total Score:** **100 / 100**
- **Valid Findings:** Critical: 0, High: 0, Medium: 0, Low: 0
- **Consecutive 100/100 Streak:** **1 / 2**
- **Gate Verdict:** **PASS — ROUND 2 (100/100, 0 FINDINGS; 1 MORE CONSECUTIVE 100/100 ROUND REQUIRED FOR 2/2 EXIT)**

---

## Round 1 Finding Closure Verification (13 / 13 Closed)

| Round 1 ID | Status | Live Verification Evidence |
|---|---|---|
| **R1-C01** (DQ-10 / D9) | **CLOSED** | `apps/web/dist/index.html:9-11` preloads only `/assets/replay-v2-BIUmPeQq.js` (0 `three-vendor` / 3D preloads). `browser-p4p5-report.json` confirms `initial3dChunkCount: 0`, `initialUiBytes: 208531` (`203.64 KiB <= 250 KiB`), `totalMiB: 2.611 <= 3 MiB`. |
| **R1-H01** (D8) | **CLOSED** | `apps/web/src/views/spec-zip.ts:28-31` imports authoritative `state-layout-p1.json`, `invalid-cases.json`, `reference-rover.json`, and `machine.schema.json`. `tests/unit/p4p5-ui-spec-ranking.test.ts:294,299` verifies `sample-machine.json` and `control-machine.json` pass `validateAndAssembleMachine`. Verified ZIP size: `403,730 B`. |
| **R1-H02** (D4) | **CLOSED** | Duplicate `"FORGERP2"` codec removed (0 matches in codebase). `arena-view.ts:716` delegates to `ctx.simRuntime.parseReplay(bytes)`. Verified exported replay magic: `"FRGRPL2\0"` (`54,717 B`). |
| **R1-H03** (D5) | **CLOSED** | `p4p5-bootstrap.ts:242,281` injects `simRuntime: fixtureAdapter` into both `mountArenaView` and `mountLabView`; `arena-view.ts:870` and `lab-view.ts:640` run exclusively via `ctx.simRuntime.runMachine(...)`. `sim-runtime-port.ts:118` updated to `score: number | null`. |
| **R1-H04** (D6 / D5) | **CLOSED** | `p4p5-bootstrap.ts:9,72` uses `TERRAIN_OPEN_1_RULESET_HASH` from `@forge-arena/catalog`. |
| **R1-H05** (D6 / D8) | **CLOSED** | `app-store.ts:664-665` recomputes `score` from `computeSection83Score()` and never trusts imported `obj.score`; `ranking-view.ts:296-300` renders `'FIXTURE / 未接続'` badge on fixture rows; `ranking-view.ts:303-317` replaces fake toggle with `'ARENAで再計算'` navigating to ARENA. |
| **R1-H06** (D5) | **CLOSED** | `p2p3-fixture-adapter.ts:140-200` uses shared `generateLabCourse`, `generateCompetitionCourse`, and `generatePracticeCourse` (`40 m`, gates `[4, 10, 14, 20, 28, 36, 40]`). |
| **R1-M01** (D7) | **CLOSED** | `browser-p4p5-report.json` `audits.viewportAudit` verifies all **35 / 35** combinations (`7 screens × 5 viewports`) with `totalIssues: 0`, `horizontalOverflowPx: 0`, `undersizedButtonCount: 0`. |
| **R1-M02** (D1..D4) | **CLOSED** | `docs/p4p5/api-contract.md` cross-check confirmed all live `@forge-arena/render` exports (`QualityPresetId`, `'standard'`, `QUALITY_PRESETS`, `getQualityPreset`, `encodeReplayV2`, `decodeReplayV2`, `computeCrc32`, `ReplayV2ValidationError`, `REPLAY_V2_MAGIC_BYTES`, subpaths) match source and 0 stale Round 1 symbols remain. |
| **R1-M03** (D1 / D5) | **CLOSED** | `docs/p4p5/api-contract.md` matches `apps/web/src/sim-bridge/sim-runtime-port.ts`, `p2p3-fixture-adapter.ts`, `LIVE_P2P3_WORKER`, `score: number | null`, and documents `window.__FORGE_P4P5_API__`. |
| **R1-M04** (D10) | **CLOSED** | `networkTransfer` tracks `initial3dChunkCount: 0`, `initialUiKiB: 203.64`, and `distIndexPreloadAudit.forbidden3dPreloads: []` with zero hidden initial 3D chunks. |
| **R1-M05** (D10) | **CLOSED** | `environment` and `leakTest20x.lastPerfSnapshot` explicitly emit `gpuTimerMode: "SWIFTSHADER_SOFTWARE_EMULATED"` and `hardwareGpuTimeMs: null`. |
| **R1-L01** (D1) | **CLOSED** | `docs/p4p5/api-contract.md` Section 5 matches all 10 modified shared files from `git diff --stat`. |

---

## Findings

None (0 valid findings across Critical, High, Medium, and Low severities).
