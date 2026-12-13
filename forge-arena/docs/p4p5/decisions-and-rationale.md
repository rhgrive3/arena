# FORGE ARENA v1.3 — P4/P5 Technology & Design Decisions (採否根拠 / ADR)

**Phase:** P4/P5  
**Normative Specification:** `FORGE_ARENA_design_v1.3.md` (Section 2, Section 10, Section 11, Section 12, Section 14.4, Section 14.6)  
**Owner:** Subagent (10) — Integration Lead, API Contract & Independent Harsh Reviewer  

This document records the adoption and rejection rationale (採否根拠) for every major technical and architectural decision in P4/P5, ensuring traceability to the v1.3 specification and verifiable performance/honesty constraints.

---

## ADR-P4P5-01: Three.js `0.170.0` Exact-Pinned + Lazy Chunking (`manualChunks`)

- **Decision:** Adopt `three@0.170.0` (exact semver pinned in `packages/render/package.json`, paired with `@types/three@0.170.0` in `devDependencies`) and isolate `three` into a lazy-loaded Vite chunk (`three-vendor`) via `apps/web/vite.config.ts` `rollupOptions.output.manualChunks`, while exposing zero-Three.js subpath exports (`@forge-arena/render/interpolation`, `@forge-arena/render/course-data`) so initial `/` never preloads or fetches 3D chunks.
- **Adoption Rationale (採用根拠):**
  1. Directly specified by `FORGE_ARENA_design_v1.3.md` Section 2 ("Three.js: 採用。必要なモジュールのみimport") and Section 10.3 ("初期UIの圧縮転送 250KiB以下（物理・3Dを除く）").
  2. Exact pinning (`0.170.0`) satisfies Section 2's ban on floating versions (`^`/`~`/`latest`) and passes `tests/unit/architecture-deps.test.ts` strict semver checks.
  3. Dynamic `import('@forge-arena/render')` triggered only when entering 3D views (`GARAGE`, `LAB`, `ARENA`) guarantees:
     - Initial `/` gzipped transfer remains well under the `250 KiB` budget.
     - Zero `<canvas>` elements are created on `/` (`canvasCount === 0`), preserving 100% compatibility with `tests/e2e/run-browser-p0.mjs` and P0's WebGL-independent browser console.
  4. Native procedural PBR materials (`MeshStandardMaterial`) and `InstancedMesh` align with Section 2's V1 policy ("V1は手続き生成材質中心") and keep draw calls within Section 10.3 budgets (`<= 100` representative, `<= 200` max).
- **Rejected Alternatives (不採用根拠):**
  - **Eager top-level `three` import in `apps/web/src/main.ts`:** Rejected — inflates initial `/` gzip payload past 250 KiB and violates Section 2 ("初回HTMLは小さく、物理・3Dを競技画面で遅延ロード").
  - **Babylon.js / PlayCanvas:** Rejected — heavier bundle footprint, higher abstraction lock-in, and not aligned with Section 2.
  - **Raw WebGL2 engine from scratch:** Rejected — high maintenance risk for shadow maps, PBR lighting, and context-loss recovery without improving physics determinism.
- **Verification Gate:** `npm run build:web` chunk audit confirms initial `/` entry JS+CSS+HTML gzip `< 250 KiB`, `three-vendor` chunk is not preloaded on `/`, and `npm run e2e` verifies `canvasCount === 0` on `/`.

---

## ADR-P4P5-02: Zero Heavy UI Framework (Vanilla TypeScript + CSS + Lightweight Reactive Store)

- **Decision:** Build the entire 7-screen P4/P5 UI (`HOME`, `GARAGE`, `LAB`, `ARENA`, `ANALYSIS`, `RANKING`, `SPEC`) in strict Vanilla TypeScript, semantic HTML, modern CSS custom properties, and a small typed reactive store (`< 200 LOC`).
- **Adoption Rationale (採用根拠):**
  1. Directly specified by Section 2 ("UIフレームワーク: V1はTS/CSSと小さな状態管理。大規模UIライブラリ不要").
  2. Eliminates framework runtime overhead and virtual-DOM diffing during 5–10 Hz live HUD updates (Section 10.1), helping maintain touch interaction latency `p95 < 100 ms` (Section 10.3).
  3. Enforces XSS immunity by construction: all dynamic strings (`machine.name`, validation diagnostics, error messages, ranking entries) are rendered exclusively via `textContent` and `document.createElement`—never `innerHTML` with untrusted data.
  4. Keeps the root `package-lock.json` and CycloneDX SBOM minimal and auditable with zero transitive UI framework dependencies.
- **Rejected Alternatives (不採用根拠):**
  - **React / Vue / Angular / Svelte:** Rejected — unnecessary runtime/build complexity, larger initial bundle, and explicitly ruled out by Section 2 for V1.
  - **Tailwind / Material / Chakra UI kits:** Rejected — encourages generic card grids ("AIテンプレート的なカードの羅列を避ける", Section 11) and adds unnecessary CSS/JS weight.
- **Verification Gate:** Zero UI framework packages in `package.json`; static scan confirms zero unsanitized `innerHTML` sinks for untrusted data; E2E verifies `>= 44×44 CSS px` touch targets and `0 px` horizontal overflow across all 5 target viewports.

---

## ADR-P4P5-03: Pure-TS Store ZIP Builder for SPEC Kit (Zero Extra Runtime Dependencies)

- **Decision:** Implement a self-contained pure-TypeScript ZIP archive builder (ZIP Store method `0`, CRC32, deterministic DOS timestamp, UTF-8 flag bit 11, sorted entry paths) to package the Section 12 SPEC kit download directly in the browser, including a deterministic `manifest.json` with per-file `path`, `byteLength`, and `sha256` (computed via `@forge-arena/math`'s `sha256Hex`).
- **Adoption Rationale (採用根拠):**
  1. Adds **zero** extra runtime npm dependencies, preserving a lean SBOM and exact offline determinism (CF14).
  2. Guarantees byte-for-byte reproducible ZIP output across browsers (fixed DOS timestamp `1980-01-01 00:00:00`, lexicographically sorted entry paths, Store method `0` avoiding zlib/deflate implementation drift).
  3. Directly satisfies Section 12: `manifest.json` lists every included file's relative path, `byteLength`, SHA-256, and version metadata while excluding `manifest.json` itself; the overall ZIP SHA-256 is computed and displayed in the SPEC UI.
  4. SPEC kit contents are text/JSON (~100–300 KiB uncompressed), so Store method `0` is fast (< 5 ms in browser) and universally extractable by every OS/CLI/AI tool.
- **Rejected Alternatives (不採用根拠):**
  - **`jszip` / `fflate` / `archiver`:** Rejected — introduces third-party runtime dependencies and potential deflate-stream variance across versions for negligible size savings on a ~200 KiB local download.
  - **Server-side ZIP generation:** Rejected — Section 8.4 & 12 require 100% browser-local offline operation with zero backend server.
- **Verification Gate:** Unit test & E2E verify the generated ZIP parses cleanly with standard Python `zipfile.ZipFile` / binary central-directory verification, every file in `manifest.json` matches its actual `byteLength` and SHA-256, `manifest.json` excludes itself, and the UI displays the exact overall ZIP SHA-256.

---

## ADR-P4P5-04: Pure-TS SVG/Canvas Telemetry Charts with Min/Max Decimation

- **Decision:** Implement lightweight, zero-dependency pure-TypeScript SVG/Canvas synchronized multi-axis telemetry charts in `ANALYSIS` and `LAB`, using bucketed **min/max envelope decimation** strictly for display while keeping raw telemetry arrays un-decimated for JSONL export and scoring/diagnostics.
- **Adoption Rationale (採用根拠):**
  1. Directly follows Section 2 ("チャート: 軽いCanvasまたはSVG自作。大量点は表示用集約") and Section 10.1 ("グラフの表示用min/max集約。採点ログは非集約").
  2. Min/max bucket decimation preserves sharp transient spikes (stall current peaks, landing impulses, constraint anomalies, battery power limits) that naive stride subsampling or averaging would erase.
  3. Enables direct click/tap jump-to-event synchronization with the 3D replay timeline (`ANALYSIS` requirement, Section 11) and clean dark-neutral motorsport styling without library bloat.
- **Rejected Alternatives (不採用根拠):**
  - **Chart.js / ECharts / Plotly / D3:** Rejected — 50–300 KiB+ added JS bundle, unnecessary abstraction overhead, and contrary to Section 2.
  - **Naive Nth-point downsampling:** Rejected — silently drops single-tick stall/contact/landing peaks, misleading engineering diagnosis.
- **Verification Gate:** Unit test verifies min/max decimation preserves exact global and per-bucket extrema on 6,000+ sample (600 s @ 10 Hz) series, reduces rendered geometry cleanly, and leaves raw export arrays bit-identical.

---

## ADR-P4P5-05: Strict `SimRuntimePort` Typed Fixture Isolation for P2/P3

- **Decision:** Isolate all simulation execution behind the `SimRuntimePort` interface (`apps/web/src/sim-bridge/sim-runtime-port.ts`). In P4/P5, provide `TypedP2P3FixtureAdapter` (`apps/web/src/sim-bridge/p2p3-fixture-adapter.ts`) with `runtimeMode: 'TYPED_FIXTURE_ISOLATED'` and `p2p3IntegrationGate: 'NOT_RUN'`, executing real P1 validation/assembly/hashes while streaming deterministic fixture snapshots, telemetry, and ReplayV2 binaries without simulating fake vehicle physics.
- **Adoption Rationale (採用根拠):**
  1. Prevents any violation of Section 0.1 ("V1からすべてを実装済みと見せることは禁止") and Section 14.1 ("未実測の推定値で合格させない").
  2. Enforces clean separation of concerns: P4/P5 cannot accidentally invent an ad-hoc physics loop in the main thread or couple Three.js to Rapier.
  3. Guarantees that when the P2/P3 team delivers `@forge-arena/sim-core`, `@forge-arena/tracks`, `@forge-arena/replay`, and `@forge-arena/telemetry`, integration is a single adapter swap replacing `createTypedP2P3FixtureAdapter()` with zero UI/renderer rewrites.
  4. Allows full end-to-end verification of P4/P5 rendering, CF13 snapshot interpolation, CF10 ReplayV2 encode/decode/seek, telemetry charts, LAB manual input exclusivity, ARENA comparison, and JSON/ZIP export right now.
- **Rejected Alternatives (不採用根拠):**
  - **Writing a fake kinematics/arcade physics engine in `apps/web` and calling it P2/P3:** Rejected — violates honesty and determinism rules; risks leaking fake scores into RANKING.
  - **Importing `@dimforge/rapier3d-deterministic` directly in `apps/web` or `packages/render`:** Rejected — violates Section 1, CF07, and `tests/unit/architecture-deps.test.ts`.
- **Verification Gate:** Every run result and UI badge under `TypedP2P3FixtureAdapter` explicitly displays `TYPED_FIXTURE_ISOLATED` and `p2p3IntegrationGate: 'NOT_RUN'`; P4/P5 reports never mark P2/P3 physics gates as `PASS`.

---

## ADR-P4P5-06: Honest SwiftShader Headless Chromium vs. Physical iOS/Android Hardware Reporting

- **Decision:** Run automated Playwright E2E and WebGL2 rendering verification in headless Chromium (SwiftShader software WebGL2 in Linux sandbox), and explicitly classify physical device gates (iPad mini 6, Nothing Phone / Android, macOS/iOS Safari WebKit, desktop Firefox) as `NOT_RUN` whenever physical hardware is unavailable.
- **Adoption Rationale (採用根拠):**
  1. Directly required by Section 2 ("WebKitテストはiOS実機の代替と見なさない"), Section 10.3 ("GPUタイマーextensionがない機器は利用不可と表示し、CPUの時間をGPU時間と偽らない。iOSのメモリAPI制約も明記"), and Section 14.4 ("実機iOS/Androidの60秒試走と10分耐久測定を別途必須化。テスト環境が用意できない端末は合格にしない").
  2. Software WebGL (SwiftShader) frame times reflect CPU rasterization, not mobile tile-based GPU performance; `RenderPerfMonitor` reports `gpuTimerAvailable` / `gpuTimeMs: null` when hardware GPU timing is unavailable, and `docs/p4p5/browser-p4p5-report.json` records `environment.swiftShaderWebGL2: true`, `environment.webglRenderer`, `environment.gpuTimerMode: "SWIFTSHADER_SOFTWARE_EMULATED"`, and `environment.hardwareGpuTimeMs: null` so automated sandbox logs are never confused with hardware GPU benchmarks.
  3. Structural metrics that *are* accurately measurable in headless Chromium—draw calls, triangle counts, JS/WASM memory stability across 20x reloads, GPU resource disposal counts, initial bundle gzip size, touch target geometry (`>= 44×44 px`), and `0 px` horizontal overflow—are strictly enforced as automated PASS/FAIL gates.
- **Rejected Alternatives (不採用根拠):**
  - **Reporting SwiftShader FPS or CPU frame time as mobile GPU performance:** Rejected — direct violation of Section 10.3 & 14.6.
  - **Marking physical iOS/Android 60s/10min gates as `PASS` based on Playwright mobile viewport emulation:** Rejected — direct violation of Section 2 & 14.4; triggers automatic disqualifier in the 100-point review rubric.
- **Verification Gate:** `docs/p4p5/browser-p4p5-report.json` records `environment.swiftShaderWebGL2`, `environment.gpuTimerMode` (`"SWIFTSHADER_SOFTWARE_EMULATED"`), `environment.hardwareGpuTimeMs: null`, explicit `gates: { p2p3LiveIntegration: 'NOT_RUN', realDeviceIos: 'NOT_RUN', realDeviceAndroid: 'NOT_RUN', crossBrowserFirefox: 'NOT_RUN', crossBrowserWebKit: 'NOT_RUN' }`, and matching `notRunReasons`.
