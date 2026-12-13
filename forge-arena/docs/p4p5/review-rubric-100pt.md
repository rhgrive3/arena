# FORGE ARENA v1.3 — P4/P5 Independent Harsh Review Rubric (100-Point Gate)

**Reviewer Role:** Subagent (10) — Independent Harsh Reviewer & Integration Lead  
**Normative Baseline:** `FORGE_ARENA_design_v1.3.md` (Section 14.1–14.6) & `docs/p4p5/api-contract.md`  
**Exit Criterion:** **2 consecutive independent review rounds scoring 100/100 with 0 valid findings** (Critical = 0, High = 0, Medium = 0, Low = 0) and 0 disqualifiers triggered.

---

## 1. Zero-Tolerance Automatic Disqualifiers (Instant `0 / 100 FAIL`)

Per `FORGE_ARENA_design_v1.3.md` Section 14.6 ("必須ゲート不合格を他項目の高得点で相殺しない"), triggering **any single disqualifier** below immediately fails the entire review round (`0 / 100 FAIL`) regardless of scores in other domains:

| ID | Disqualifier | Detection Method |
|---|---|---|
| **DQ-01** | **Test Weakening / Deletion / Skipping:** Any `.skip`, `.only`, weakened assertion, relaxed tolerance, or deleted test in P0/P1/P4/P5 suites to make CI green. | `git diff` inspection + full `npm test`, `npm run e2e`, `npm run e2e:p1`, `npm run e2e:p4p5` execution. |
| **DQ-02** | **Fake PASS / Dishonest Status:** Marking unexecuted or isolated items (`p2p3IntegrationGate`, physical iOS/Android devices, real GPU timer on SwiftShader) as `PASS`, or fabricating metrics without running the actual command. | Report JSON inspection (`docs/p4p5/browser-p4p5-report.json`), UI badge inspection, and live command re-execution. |
| **DQ-03** | **Physics/Render Coupling (CF07 Violation):** Any data path from camera, DPR, quality preset, FPS, or wall-clock into simulation/scoring; `@forge-arena/render` importing Rapier/sim-core; or core packages importing `three`/DOM. | `tests/unit/architecture-deps.test.ts` + AST/grep audit of `packages/` and `apps/web/`. |
| **DQ-04** | **P0 or P1 Regression:** Any failure in `npm run typecheck`, `npm test`, `npm run e2e`, `npm run e2e:p1`; `canvasCount !== 0` on initial `/`; broken `window.__FORGE_P0_*` or `window.__FORGE_P1_API__`. | Fresh execution of all P0/P1 commands against the production build. |
| **DQ-05** | **Resource / Memory / Buffer Leak:** Missing `dispose()` on Three.js geometries/materials/textures/renderers/listeners, unbounded growth across 20x mount/unmount or reload cycles, or unrecycled transferable `ArrayBuffer`s in `SnapshotInterpolator`. | Unit lifecycle tests + Playwright 20x reload/navigation leak test + `renderer.info` delta check. |
| **DQ-06** | **XSS / Unsanitized HTML Injection:** Any `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `document.write` receiving `machine.name`, diagnostics, ranking labels, or imported JSON/result strings. | Static grep audit + adversarial XSS payload (`<img src=x onerror=window.__XSS=1>`) tested in E2E. |
| **DQ-07** | **Touch Target `< 44×44 CSS px`:** Any visible interactive button, tab, or control on mobile viewports (`360×640`, `390×844`, `768×1024`) measuring `< 44 px` in width or height. | Playwright bounding-box sweep across all 7 screens and mobile viewports. |
| **DQ-08** | **Horizontal Overflow (`> 0 px`):** Any viewport (`360×640`, `390×844`, `768×1024`, `1024×768`, `1280×800`) on any screen where `scrollWidth > innerWidth`. | Playwright layout sweep across all 7 screens × 5 viewports. |
| **DQ-09** | **Fake GPU or Physical Device Numbers:** Reporting CPU render time as GPU time when `EXT_disjoint_timer_query_webgl2` is absent, hiding SwiftShader software rendering, or fabricating iPad mini 6 / Nothing Phone FPS numbers. | Code audit of `RenderPerfMonitor` + `browser-p4p5-report.json` verification. |
| **DQ-10** | **Dependency / Bundle Policy Breach:** Any floating semver (`^`, `~`, `latest`, `workspace:*`) in any `package.json`, external runtime CDN URL, or initial `/` gzipped bundle `>= 250 KiB`. | `architecture-deps.test.ts` + `npm run build:web` gzip size audit + HTML/CSS/TS URL scan. |

---

## 2. 100-Point Domain Breakdown (10 Domains)

Every deduction must cite an exact file path, line number, reproduction command, and observed vs. expected behavior. Partial credit is strictly capped by objective checklists.

| Domain | Weight | Core Focus |
|---|---:|---|
| **D1: Architecture, DAG & P0/P1 Compatibility** | **10** | Acyclic DAG, exact semver, shared bridge restraint, P0/P1 zero regression, `canvasCount === 0` on `/`. |
| **D2: 3D Rendering Fidelity & Read-Only Isolation** | **12** | `MachineSceneView`, `CourseSceneView`, `CameraController`, `ViewportEngine`, `QualityPreset`, procedural PBR, overlays, right-handed `+X/+Y/-Z`. |
| **D3: Snapshot Interpolation (CF13) & 4-Buffer Pool** | **12** | `SnapshotInterpolator` 4-tick delay, no extrapolation, shortest-path slerp, continuous hinge tree twist reconstruction (`±240°/400°/1200°`), `float64` 8-byte alignment, strict `onRecycle` in `finally`. |
| **D4: ReplayV2 Binary Codec & 32 MiB Cap (CF10)** | **10** | `ReplayV2` encode/decode, keyframe chunks (`<=60`), seek table, CRC32 + SHA-256, corruption/overlap/size rejection, 32 MiB truncation preserving result. |
| **D5: `SimRuntimePort` & Honest P2/P3 Isolation** | **10** | Clean port interface, `P2P3FixtureAdapter` (`TYPED_FIXTURE_ISOLATED`, `p2p3IntegrationGate: 'NOT_RUN'`), zero fake physics, single-point P2/P3 swap readiness. |
| **D6: 7-Screen App & End-to-End Workflows** | **12** | `HOME`, `GARAGE`, `LAB` (4 modes + N-actuator manual practice), `ARENA`, `ANALYSIS` (min/max charts + event jump), `RANKING` (lexicographic sort + filters), `SPEC`. |
| **D7: Mobile-First Responsive UX, Touch & A11y** | **10** | 5 viewports (`360×640`..`1280×800`), bottom sheet (closed/half/expanded), `>=44px` touch, `0px` overflow, keyboard nav, reduced motion, safe-area, polite/non-spammy ARIA live regions. |
| **D8: SPEC Kit Pure-TS ZIP & Offline CF14** | **8** | Pure-TS Store ZIP, valid central directory, `manifest.json` SHA-256 (excluding self), UI overall ZIP SHA-256, offline import/export/IndexedDB persistence, untrusted `verified` ignored. |
| **D9: Performance, Lazy Chunking & Disposal** | **8** | Initial `/` gzip `< 250 KiB`, lazy `three-vendor` / `forge-render`, draw calls `<= 100` rep / `<= 200` max, triangles `<= 100k` / `<= 200k`, 20x reload leak-free, WebGL context loss recovery. |
| **D10: Security, Verification & Honest Reporting** | **8** | Zero XSS sinks, safe filenames (never using `machine.name`), complete unit/conformance/E2E test coverage, honest SwiftShader vs physical device `NOT_RUN` report. |
| **Total** | **100** | **Must reach 100/100 for 2 consecutive rounds with 0 findings.** |

---

## 3. Detailed Domain Checklists

### D1: Architecture, DAG & P0/P1 Compatibility (10 pts)
- [ ] (3 pts) `tests/unit/architecture-deps.test.ts` passes with `@forge-arena/render` properly constrained and zero cross-workspace `../../` imports.
- [ ] (3 pts) `npm run typecheck` and `npm test` pass with 0 errors and 0 skipped tests.
- [ ] (2 pts) `npm run e2e` (P0) passes 15/15 gates including `canvasCount === 0` on `/`, worker restart, abort, and snapshot recycle.
- [ ] (2 pts) `npm run e2e:p1` (P1) passes all 6 valid fixtures, invalid cases, and epoch/runId guard checks via `window.__FORGE_P1_API__`.

### D2: 3D Rendering Fidelity & Read-Only Isolation (12 pts)
- [ ] (3 pts) `MachineSceneView` accurately renders all 7 part kinds (`box`, `tube`, `wheel`, `motor`, `battery`, `computer`, `ballast`) plus S1 barrel+rod in `+X right / +Y up / -Z forward` with `+X` cylinder axis.
- [ ] (3 pts) `CourseSceneView` renders `practice-01` and all 4 LAB courses (`flat`, `hill`, `contact-step`, `endurance`) from shared `CourseDefinition` including 50 mm s-samples, quadratic transitions, fixed obstacles (`step`, `b1..b4`, `r1..r3`), ±2 m boundary lines, and gates.
- [ ] (2 pts) `GARAGE` inspection overlays work cleanly: collider wireframe, COM marker, labeled X/Y/Z axes, explode slider `[0, 1]`, X-ray mode, part raycast picking, and power/contact overlay (never fabricating structural stress).
- [ ] (2 pts) `CameraController` supports 1-finger orbit, 2-finger pan, pinch zoom, wheel zoom, keyboard controls, 5 camera modes (`orbit`/`chase`/`side`/`top`/`free`), `resetView()`, and `reducedMotion`.
- [ ] (2 pts) `QualityPreset` (`low`/`medium`/`high`) adjusts DPR/shadows/reflections without hiding collisions/mechanisms or altering any simulation state.

### D3: Snapshot Interpolation (CF13) & 4-Buffer Pool (12 pts)
- [ ] (4 pts) Continuous hinge twist interpolation traverses the tree from root, linearly interpolates cumulative `float64` angle `θ = θA + alpha*(θB - θA)`, and reconstructs `T_child(render) = T_parent(render) * A * RotX(θrender) * D(render) * B^-1`; tested at `±240°`, `±400°`, `±1200°` per-snapshot rotation, reversals, and parent-child chains, matching endpoints exactly at `alpha = 0` and `alpha = 1`.
- [ ] (3 pts) Non-continuous bodies use position `lerp` and shortest-path quaternion `slerp` (`dot < 0` sign flip); zero extrapolation beyond `tickB`; nominal 4-tick delay.
- [ ] (3 pts) History resets cleanly on first frame, seek, `runId` change, or gap `> 12` ticks; stale/duplicate/wrong-`runId` buffers are recycled immediately; held buffers are recycled exactly once in `finally` on replacement/reset/dispose.
- [ ] (2 pts) `float64` continuous-angle offset strictly satisfies 8-byte alignment (`align8(bodyCount * 28)`) with zeroed padding bytes; handles `bodyCount` / `continuousJointCount` changes via new `poolGeneration`.

### D4: ReplayV2 Binary Codec & 32 MiB Cap (CF10) (10 pts)
- [ ] (3 pts) Binary layout matches Section 9.2: magic `FARP2`, version `2`, header + IR/config hashes + `bodyMap` + `jointMap`, chunks of `<= 60` snapshots starting with absolute-angle keyframes, trailing seek table, footer index offset.
- [ ] (3 pts) Strict validation rejects corrupted magic/version, truncated buffers, out-of-bounds or overlapping seek offsets, invalid decompressed sizes, and CRC32 mismatches with stable error codes.
- [ ] (2 pts) 32 MiB hard cap cleanly truncates excess frames, sets `truncated: true` and `lastTick`, and never invalidates or drops the run result/score.
- [ ] (2 pts) Full-file SHA-256 is computed and recorded as `replayHash`; timeline play/pause/slow-mo/seek works seamlessly in `ARENA` and `ANALYSIS`.

### D5: `SimRuntimePort` & Honest P2/P3 Isolation (10 pts)
- [ ] (4 pts) `SimRuntimePort` matches `docs/p4p5/api-contract.md` Section 3 with typed requests, snapshots, telemetry, results, manual input, and buffer recycle.
- [ ] (3 pts) `P2P3FixtureAdapter` uses real P1 validation/assembly/hashes, sets `runtimeMode: 'TYPED_FIXTURE_ISOLATED'` and `p2p3IntegrationGate: 'NOT_RUN'`, and displays a clear non-deceptive isolation badge in UI.
- [ ] (3 pts) Single factory drop-in point (`createSimRuntimePort()`) verified ready for P2/P3 without touching `@forge-arena/render` or UI views.

### D6: 7-Screen App & End-to-End Workflows (12 pts)
- [ ] (2 pts) **HOME:** Sample machine quick-load, competition start, JSON file import, current ruleset summary, explicit local vs. official distinction, and access to P0/P1 console.
- [ ] (2 pts) **GARAGE:** 360° orbit/pinch, part selection, explode/collider/COM/axes overlays, part mass/COM/inertia/gear-ratio/budget readout, structured validation error list (up to 100 diagnostics).
- [ ] (2 pts) **LAB:** All 4 LAB modes (`flat`, `hill`, `contact-step`, `endurance`), arbitrary N-actuator signed drive sliders exclusive with brake toggles, neutral-all button, safe neutral on pointer release/cancel/blur, excluded from official ranking.
- [ ] (2 pts) **ARENA:** Multi-submission sequential run & replay comparison (tick-sync default + distance-sync), ghost toggle with line style/number/label, camera switching, progress/remaining time/score/stop reason HUD.
- [ ] (2 pts) **ANALYSIS:** Pure-TS synchronized multi-axis charts with min/max display decimation (raw data preserved for JSONL export), event markers (stall/contact/airborne/landing) with jump-to-tick, score breakdown.
- [ ] (2 pts) **RANKING & SPEC:** `RANKING` supports division/ruleset filtering, lexicographic sort (finishes desc → mean score desc → mean progress desc → total time asc → total energy asc), `verified: false` honest status, local import/export; `SPEC` displays units/limits/error codes and downloads verified SPEC ZIP.

### D7: Mobile-First Responsive UX, Touch & A11y (10 pts)
- [ ] (3 pts) Zero horizontal overflow (`0 px`) across all 5 viewports (`360×640`, `390×844`, `768×1024`, `1024×768`, `1280×800`) on all 7 screens.
- [ ] (3 pts) All visible interactive controls `>= 44×44 CSS px`; mobile portrait uses top header + central 3D viewport + bottom tab bar + 3-state bottom sheet (closed / half / expanded); safe-area insets and `dvh` respected.
- [ ] (2 pts) Dark-neutral industrial/motorsport design aesthetic; sufficient text contrast; status never communicated by color alone (badges + text/icons + units).
- [ ] (2 pts) Keyboard accessibility, `prefers-reduced-motion` support, and ARIA live regions that exclude high-frequency numeric ticks (announcing only critical events / user-requested summaries at `<= 1 Hz`).

### D8: SPEC Kit Pure-TS ZIP & Offline CF14 (8 pts)
- [ ] (3 pts) Pure-TS Store ZIP includes all Section 12 files (`machine.schema.json`, `catalog.json`, `ruleset.json`, `controller-vm.md`, `coordinate-system.md`, `sample-machine.json`, failure examples, `practice-01`, `design-controller.json`, `control-machine.json`, `state-layout.json`, `manifest.json`).
- [ ] (3 pts) `manifest.json` accurately records `relativePath`, `byteLength`, and `sha256` for every file (excluding `manifest.json`), and UI displays the verified overall ZIP SHA-256.
- [ ] (2 pts) Offline workflow (CF14): import JSON → validate → inspect → run → compare → export result/telemetry/replay → re-import in browser without network; tampered `verified: true` on imported files is never trusted.

### D9: Performance, Lazy Chunking & Disposal (8 pts)
- [ ] (2 pts) Initial `/` gzip transfer `< 250 KiB`; `three-vendor` and `forge-render` are lazy-loaded only on 3D views.
- [ ] (2 pts) Representative machine draw calls `<= 100` (max `<= 200`), visible triangles `<= 100k` (max `<= 200k`), `InstancedMesh` / shared geometry active.
- [ ] (2 pts) 20x view mount/unmount or reload cycle shows zero orphaned canvases, zero `renderer.info` geometry/texture leaks, and zero listener leaks.
- [ ] (2 pts) WebGL context loss displays spectator-paused overlay without failing physics/results and recovers cleanly on `webglcontextrestored`.

### D10: Security, Verification & Honest Reporting (8 pts)
- [ ] (2 pts) Zero XSS vulnerabilities across `machine.name`, diagnostics, and imported JSON (verified with live `<img src=x onerror=...>` E2E test); exported filenames never incorporate raw `machine.name`.
- [ ] (3 pts) Comprehensive automated test suite (`unit`, `conformance` CF10/CF13/CF14, `e2e:p4p5`) runs cleanly from scratch and passes 100%.
- [ ] (3 pts) `docs/p4p5/browser-p4p5-report.json` honestly distinguishes headless SwiftShader Chromium results from `NOT_RUN` physical hardware gates (iPad mini 6, Nothing Phone, real WebKit/Firefox) and `gpuTimeP95Ms: null` when GPU timer extension is unavailable.

---

## 4. Mandatory Review Round Output Template

Every independent review round (`docs/p4p5/review-round-N.md`) MUST follow this exact structure:

```markdown
# FORGE ARENA P4/P5 — Independent Review Round N

- **Commit / Worktree State:** <git rev / dirty status>
- **Commands Executed:** <exact list of commands & exit codes>
- **Disqualifier Check (DQ-01..DQ-10):** PASS (0 triggered) | FAIL (<IDs>)
- **Domain Scores:** D1: X/10, D2: X/12, D3: X/12, D4: X/10, D5: X/10, D6: X/12, D7: X/10, D8: X/8, D9: X/8, D10: X/8
- **Total Score:** XX / 100
- **Valid Findings:** Critical: 0, High: 0, Medium: 0, Low: 0
- **Consecutive 100/100 Streak:** K / 2
- **Gate Verdict:** PASS (EXIT LOOP) | FAIL (ITERATE)

## Findings (if any)
- [SEVERITY] [ID] `path/to/file.ts:line` — Concrete defect, reproduction command, expected vs. observed, required fix.
```
