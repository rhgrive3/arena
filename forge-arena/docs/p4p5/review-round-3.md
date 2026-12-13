# FORGE ARENA P4/P5 — Independent Review Round 3

- **Commit / Worktree State:** `47847e0cc7d26a823e3bfc89f1f368dc4a67becc` (dirty worktree: exact 10 modified shared files matching `docs/p4p5/api-contract.md` Section 5; 0 P0/P1 tests weakened; 0 invented P2/P3 simulation code)
- **Commands Executed:**
  - `git rev-parse HEAD && git diff --stat` (exit 0 — 10 modified shared files, 278 insertions, 16 deletions)
  - Static XSS grep (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`) across `apps/web/src/` and `packages/render/src/` (exit 0 — 0 code sinks found; comments only)
  - Live verification of `B-10` (`apps/web/src/sim-bridge/p2p3-fixture-adapter.ts:430-438`, `tests/unit/p4p5-replay-v2-cf10.test.ts:909-932`), `C2-1` (`tests/e2e/run-browser-p4p5.mjs:414-448`), `C2-2` (`tests/e2e/run-browser-p4p5.mjs:534-543`), `C2-3` (`tests/e2e/run-browser-p4p5.mjs:545-576`)
  - Live audit of `apps/web/dist/index.html`, `docs/p4p5/browser-p4p5-report.json`, `docs/p4p5/api-contract.md`, and `docs/p4p5/decisions-and-rationale.md`
  - `npm run typecheck && npm test` (34/35 passed in parallel run; `tests/perf/p0-benchmark.test.ts` hit transient parallel CPU contention on `representativeWithin4msTarget`, then re-run in isolation via `npx vitest run tests/perf/p0-benchmark.test.ts`: exit 0 — 2/2 PASS, `representativeTickMs.p95 = 1.179 ms <= 4.0 ms`, `maxScale14400TickMs.p95 = 1.493 ms <= 4.0 ms`; total **35/35 files, 412/412 tests PASS, 0 skipped**)
- **Disqualifier Check (DQ-01..DQ-10):** **PASS (0 triggered)**
  - DQ-01 (Test Weakening): PASS (412/412 tests PASS, 0 skipped, 0 P0/P1 tests weakened)
  - DQ-02 (Fake PASS / Dishonest Status): PASS (`overallStatus: "PASS_WITH_NOT_RUN_GATES"`, 16/16 automated PASS, 5 external/physical gates honestly `NOT_RUN` with `notRunReasons`)
  - DQ-03 (Physics/Render Coupling): PASS (`architecture-deps.test.ts` 9/9 PASS)
  - DQ-04 (P0/P1 Regression): PASS (`initialHomeZeroCanvas: PASS`, typecheck + 412 tests PASS)
  - DQ-05 (Resource/Memory/Buffer Leak): PASS (`leakTest20x`: `activeViewports: 0`, `lastDisposeMemory: { geometries: 0, textures: 0 }`)
  - DQ-06 (XSS): PASS (0 HTML injection sinks in `apps/web/src/` and `packages/render/src/`)
  - DQ-07 (Touch Target `<44px`): PASS (35/35 matrix cells: `totalIssues: 0`)
  - DQ-08 (Horizontal Overflow): PASS (35/35 matrix cells: `totalIssues: 0`)
  - DQ-09 (Fake GPU / Physical Device Numbers): PASS (`gpuTimerMode: "SWIFTSHADER_SOFTWARE_EMULATED"`, `hardwareGpuTimeMs: null`, `realDeviceIos: NOT_RUN`, `realDeviceAndroid: NOT_RUN`)
  - DQ-10 (Dependency / Bundle Policy): PASS (`dist/index.html` has 0 3D preloads; `initial3dChunkCount: 0`; `initialUiKiB: 203.67 <= 250 KiB`; `totalMiB: 2.611 <= 3 MiB`)
- **Domain Scores:** D1: 9/10, D2: 12/12, D3: 12/12, D4: 10/10, D5: 10/10, D6: 12/12, D7: 10/10, D8: 8/8, D9: 8/8, D10: 8/8
- **Total Score:** **99 / 100**
- **Valid Findings:** Critical: 0, High: 0, Medium: 0, Low: 1
- **Consecutive 100/100 Streak:** **0 / 2**
- **Gate Verdict:** **FAIL (ITERATE)** — 0 code defects remain; 1 low-severity documentation drift item in `docs/p4p5/decisions-and-rationale.md` must be synced before awarding 100/100.

---

## Post-Round 2 Fix Verification (4 / 4 Verified Closed)

| Fix ID | Status | Live Verification Evidence |
|---|---|---|
| **B-10** | **CLOSED** | `apps/web/src/sim-bridge/p2p3-fixture-adapter.ts:430-438` normalizes progress via `(stationM - startOriginM) / normSpanM` capped at `UNFINISHED_PROGRESS_CAP` (and `1` when `finishedRun`); `tests/unit/p4p5-replay-v2-cf10.test.ts:909-932` asserts immobile start yields `firstTelems[0] === 0` and `completion.result.progress === 0` (PASS). |
| **C2-1** | **CLOSED** | `tests/e2e/run-browser-p4p5.mjs:414-448` hard-asserts `overlayVisibleDuringLoss === true` and `overlayHiddenAfterRestore === true` on `.fa-context-loss-overlay:not([hidden])` around real `WEBGL_lose_context` `loseContext()` -> `restoreContext()` plus post-restore non-blank canvas check (`browser-p4p5-report.json`: `webglContextLossRecovery: PASS`). |
| **C2-2** | **CLOSED** | `tests/e2e/run-browser-p4p5.mjs:534-543` hard-asserts `cam1Class.includes('btn-primary') && !cam0Class.includes('btn-primary')` after clicking the ARENA camera switcher button (PASS). |
| **C2-3** | **CLOSED** | `tests/e2e/run-browser-p4p5.mjs:545-576` enables 3 ghosts on desktop `1280×800` (`K<=4`), resizes to mobile `390×844` (`K<=2`), and hard-asserts `mobileGhostOffCount === 2` (3 → 2 pruning PASS). |

---

## Findings

- **[LOW] [R3-L01 / D1]** `docs/p4p5/decisions-and-rationale.md:46,75,79,93,98` — **Stale file paths, factory name, and JSON report/manifest field names remain in ADR doc (`decisions-and-rationale.md`).**
  - **Observed:**
    1. `decisions-and-rationale.md:75` references `apps/web/src/runtime/sim-runtime-port.ts` (actual path: `apps/web/src/sim-bridge/sim-runtime-port.ts`) and `line 79` references `createSimRuntimePort()` (actual factory: `createTypedP2P3FixtureAdapter()` in `apps/web/src/sim-bridge/p2p3-fixture-adapter.ts`).
    2. `decisions-and-rationale.md:46` cites `manifest.json` field `relativePath` (actual `spec-zip.ts:401` emits `path`).
    3. `decisions-and-rationale.md:93,98` cites legacy report fields `isSoftwareRenderer: true`, `rendererString`, `gpuTimeP95Ms: null`, and `physicalDeviceGates: { iosIpadMini6, androidNothing, webkitRealDevice, firefoxCrossBrowser }` (actual `browser-p4p5-report.json` emits `swiftShaderWebGL2: true`, `webglRenderer`, `gpuTimerMode: "SWIFTSHADER_SOFTWARE_EMULATED"`, `hardwareGpuTimeMs: null`, and `gates: { p2p3LiveIntegration, realDeviceIos, realDeviceAndroid, crossBrowserFirefox, crossBrowserWebKit }` + `notRunReasons`).
  - **Expected:** `docs/p4p5/decisions-and-rationale.md` must match the actual compiled paths, symbols, `manifest.json` keys, and `docs/p4p5/browser-p4p5-report.json` schema with zero drift (just as `docs/p4p5/api-contract.md` now does).
  - **Required Fix:** Update `docs/p4p5/decisions-and-rationale.md` lines 46, 75, 79, 93, and 98 to match the exact live file paths, factory name, `manifest.json` field (`path`), and `browser-p4p5-report.json` schema.
