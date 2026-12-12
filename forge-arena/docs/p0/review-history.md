# FORGE ARENA P0 レビュー・独立クロス検証・敵対的監査履歴

**対象フェーズ:** P0（物理エンジン選定・基盤確定）  
**最終更新:** 2026-12-13  
**準拠仕様:** `FORGE_ARENA_design_v1.3.md`（14.5 節「自己改善ループ」・14.6 節「再現可能な納品」）

本資料は、P0 開発スワームにおいて実施された **独立クロス検証** および **3 段階の敵対的監査（R0 事前監査 / Round 1 統合監査 / Round 2 統合監査）** で発見・修正・再検証された全項目のトレーサビリティ記録である。

---

## 1. 独立クロス検証サマリ

| 検証領域 | 対象実装・資産 | 検証手段・独立テスト | 最終結果・確認内容 |
|---|---|---|---|
| **数学 / Python 独立検算** | `packages/math/src/{quaternion,inertia}.ts` | `tests/python/verify_p0_physics.py`（Python 3.11 / NumPy 2.1.3）→ `docs/p0/python-reference-values.json`、`tests/property/qa-math-cross-check.test.ts`、`tests/property/p0-properties.test.ts` | PH01（Euler & TGS-Soft `iters=4/8` 一次収束）、PH02（L字・円柱・球・近接固有値 `eigh`、Frobenius `≤ 5.35e-16`＋50 組ランダム複合剛体）、PH04（12 材質ペア臨界角）、PH05（6 衝突ケース）、6.2 節（M400/ratio20/W090 8 動作点・4×M400 2kW/1kW 配分）の独立一致を確認 |
| **PhysicsAdapter 契約・設定同期** | `packages/physics-rapier/src/{types,rapier-adapter}.ts`, `rulesets/p0-physics-config.json` | `tests/unit/rapier-adapter.test.ts`, `tests/unit/rapier-adapter-config-sync.test.ts`, `tests/unit/architecture-deps.test.ts` | 座標系 `+X` 円柱変換、`density=0` + `recomputeMassPropertiesFromColliders()`、力/トルク自動リセット、事前 `NaN` ガード、`contactErp = 0.037786055356264114` 同期、DOM/Three.js/`node:*`/壁時計の禁止依存ゼロを検証 |
| **最大規模負荷・性能ベースライン** | `packages/physics-probes/src/max-scale-fixture.ts` | `tests/physics/ph14-max-scale.test.ts`, `tests/perf/p0-benchmark.test.ts` → `docs/p0/perf-baseline.json` | 代表機体（2,400 tick, p95 `0.793 ms`）および最大 48 剛体/160 collider/47 関節（14,400 tick = 120 秒, p95 `2.963 ms`）の長時間安定性・A/B 5 ラウンドビット完全一致・再利用 `SerializationPipeline` による WASM メモリ増分 `0 B` を検証 |
| **ブラウザ Web Worker E2E** | `apps/web-worker/src/{protocol,worker,p0-browser-suite}.ts`, `apps/web/` | `tests/e2e/run-browser-p0.mjs`（Headless Chromium 156）→ `docs/p0/browser-p0-report.json` | WebGL 非依存 Web Worker 上で 13/13 必須ゲート PASS（`1,685.4 ms`, Console/Page Error `0`）、Desktop `1280×800`・Mobile `390×844` レイアウト検証、JSON ダウンロード検証完了 |
| **6.2 節陰的駆動 Probe** | `packages/physics-probes/src/implicit-drive-probe.ts` | `tests/physics/probe-implicit-drive-feasibility.test.ts` + ブラウザ `PROBE_IMPLICIT_DRIVE` | M400 `ratio=20` 60 substep 全受理（最大残差 `9.33e-4 rad/s`、最大電圧 `23.998001 V`、終端速度 `37.095272 rad/s`）を検証 |
| **決定性・Checkpoint ハーネス** | `packages/physics-probes/src/determinism-harness.ts`, `sha256.ts` | `tests/conformance/cf01-determinism-checkpoint.test.ts` + ブラウザ `CF01` / `PROBE_CHECKPOINT` | 10/10 連続実行ビット一致、汚染ロールバック後の状態 digest・`EventQueue`・`IntegrationParameters`・snapshot バイト列（`13,143 B`）の完全一致（`maxStateDiff = 0`）を検証 |
| **TriMesh / 受動ブレーキ / 車輪段差・CCD** | `tests/physics/probe-{trimesh-edges,passive-brake,wheel-step-ccd}.test.ts` | Node Vitest + ブラウザ `PROBE_TRIMESH`, `PROBE_BRAKE`, `PROBE_CCD_STEP` | `FIX_INTERNAL_EDGES`（144）の球 `maxVy = 0` / 円柱 `ΔY = 1.85 mm`（無効 `7.17 mm`）、`ForceBased` 受動ブレーキの散逸・非逆加速、0.08 m 段差通過および 200 m/s 10 mm 壁の CCD 負例対照を検証 |

---

## 2. 敵対的監査トレーサビリティ（R0 / Round 1 / Round 2）

### 2.1 R0 事前敵対的監査（WASM バイナリ・Rapier 0.21.0 実挙動監査）

出典: `docs/p0/adversarial-hazards-r0.md`（Wave 1 / R0）

| ID | 深刻度 | 発見事項 | 対処・反映先 | 検証状態 |
|---|---|---|---|---|
| **H-01** | CRITICAL | Rapier 0.21.0 の暗黙の角速度ハードクランプ `\|ω\| ≤ π/(4·δ)`（`δ=1/240 s` で `188.4954 rad/s`、`ratio=1/3` が無負荷到達不能） | `docs/adr/0001-physics-engine-p0.md` および `docs/p0/p1-p2-handoff.md`（G-08）に明文化。P2 着手前に ADR 0002 で解決策確定を必須化 | **記録・引継ぎ確定**（P2 ゲート） |
| **H-02** | CRITICAL | `World.restoreSnapshot()` の二重 WASM リーク（`SerializationPipeline` と `raw` 未解放）＋旧ラッパー Use-After-Free | `PhysicsAdapter`・`determinism-harness`・`max-scale-fixture` で `World.restoreSnapshot()` を廃止し、単一 `SerializationPipeline` 再利用＋`World.fromRaw(raw)`＋`raw.free()`＋ハンドル再取得へ統一 | **修正・検証済**（代表機体 restore p95 `-81.5%`, WASM 増分 `0 B`） |
| **H-03** | CRITICAL | `setAdditionalMassProperties()` 後の遅延反映（`recomputeMassPropertiesFromColliders()` 必須）および `setDensity(0)` 忘れによる二重計上 | `PhysicsAdapter.createBody` / `createCollider` に `density=0` 強制・即時再計算・`mass > 0` 検証を実装 | **修正・検証済**（PH02 誤差 `4.44e-8`） |
| **H-04** | CRITICAL | TGS-Soft ソルバー（8 サブステップ積分）により PH01 が単純半陰的 Euler と `10.73 mm` 乖離 | `verify_p0_physics.py`・`ph01-freefall.test.ts`・`p0-browser-suite.ts` に TGS-Soft 離散解析式を採用し 1 次収束（`1.999`）と `g=9.5` 負例を検証 | **修正・検証済**（240 Hz 離散誤差 `9.17e-7 m`） |
| **H-05** | CRITICAL | `addForce()` / `addTorque()` が `world.step()` 後も永続累積 | `PhysicsAdapter.clearForcesAndTorques()`（`resetForces`/`resetTorques`）を実装し毎試行前クリアを規約化 | **修正・検証済**（単体テスト PASS） |
| **H-06** | HIGH | WASM コアが `f32` 主体（`f32` 160,577 命令 vs `f64` 1,670 命令） | 5 節 Jacobi（`≤ 1e-10`）は `packages/math` の `f64` 領域で完結、Rapier 読戻しは `≤ 1e-5` 許容、`stateDigest` の `-0.0 → +0.0` 正規化を規定 | **反映・検証済** |
| **H-07** | HIGH | `TriMeshFlags.FIX_INTERNAL_EDGES`（144）の片面制約（`-Y` 逆巻きで床貫通）と材質分割境界の開放エッジ | 上向き法線 `Y > 0` 検証を規約化、単一・分割・球・円柱の実測値を `PROBE_TRIMESH`・ADR・引継ぎ書に記録 | **検証・引継ぎ済**（PH28 で最終検証） |
| **H-08** | HIGH | `ForceBased` 受動ブレーキの低 `factor` 時クリープ特性 | ゼロ交差・散逸性を `PROBE_BRAKE` で確認、高 `factor` 固定と能動駆動切替時の完全解除を設計制約化 | **検証・引継ぎ済**（P2 PH11/19 本試験） |
| **H-09** | HIGH | `ColliderDesc.cylinder` の `+Y` 軸と仕様 `+X` 軸の変換（右乗算 `q_part * q_y2x` 必須） | `PhysicsAdapter` の `cylinderX` 変換を一箇所に統一し任意姿勢テストで確認 | **修正・検証済** |
| **H-10** | HIGH | `@dimforge/rapier3d-deterministic@0.21.0` の ESM-WASM 構造（`init()` 空、静的 `.wasm` import） | Vitest / Vite / Worker ビルドすべてに `vite-plugin-wasm` と alias 設定を適用 | **修正・検証済**（Node + Chromium Worker 稼働） |
| **M-01** | VERIFIED | WASM 全 2,939 関数命令監査（Relaxed SIMD = 0, SIMD = 0, Atomics = 0）＋圧縮サイズ確認 | `docs/p0/deps.lock.json`, `docs/p0/sbom.json`, `tests/unit/architecture-deps.test.ts` に固定記録 | **検証済** |
| **M-02** | MEDIUM | `IntegrationParameters.contact_natural_frequency` の getter 不在 | `PhysicsAdapter` 側で設定値を不変保持し、`rulesets/p0-physics-config.json` に `contactNaturalFrequency: 30` を明記 | **修正・検証済** |

### 2.2 Round 1 統合監査（実装間整合・ルールセット・禁止依存監査）

| 指摘ID | 対象ファイル | 発見事項 | 修正内容 | 検証状態 |
|---|---|---|---|---|
| **R1-01** | `rulesets/p0-physics-config.json`, `tests/unit/architecture-deps.test.ts` | `solver.contactErp` が旧 `.d.ts` JSDoc コメント由来の `0.2` となっており、Rapier 0.21.0 実測値 `0.037786055356264114`（`dt = 1/240 s`, `30 Hz`）と不一致 | `contactErp` を `0.037786055356264114` へ更新、`contactNaturalFrequency: 30` と `contactErpNote` を追加、単体テストおよび `rapier-adapter-config-sync.test.ts` で一致検証 | **修正・PASS** |
| **R1-02** | `tests/unit/architecture-deps.test.ts`, `docs/p0/architecture.md`, `packages/physics-probes/src/determinism-harness.ts` | 禁止依存スキャンが `math` / `physics-rapier` のみに限定され、`packages/physics-probes/src` と `node:*` インポートが検査対象外。また `determinism-harness.ts` に `Date.now()` フォールバックが残存 | `architecture-deps.test.ts` へ `packages/physics-probes/src` と `node:*` 禁止ルールを追加（6.1 節性能計測用 `performance.now` のみ probe で許容）、`determinism-harness.ts` の `Date.now()` 除去、`architecture.md` 3.2 節更新 | **修正・PASS**（6/6 PASS） |
| **R1-03** | `packages/physics-rapier/src/rapier-adapter.ts` / `tests/node-ambient.d.ts` | `NaN/Infinity` 入力時の Rapier 無言ゼロ化リスク（QA 負例テストで検知）および `tsc --noEmit` の Node 型宣言不足 | アダプタ事前有限値ガード整備・`tests/node-ambient.d.ts` 追加 | **修正・PASS** |

### 2.3 Round 2 統合監査（ブラウザ E2E・性能再計測・ドキュメント最終照合）

| 指摘ID | 対象ファイル | 発見事項・確認項目 | 対処・最終確認結果 | 検証状態 |
|---|---|---|---|---|
| **R2-01** | `apps/web-worker/src/p0-browser-suite.ts`, `docs/p0/browser-p0-report.json` | ブラウザ P0 スイートの全 13 ゲート（PH01/02/04/05/06/14, `PROBE_TRIMESH`, `PROBE_BRAKE`, `PROBE_CHECKPOINT`, `PROBE_IMPLICIT_DRIVE`, `PROBE_CCD_STEP`, `CF01`, `PERF_P0`）および Desktop/Mobile E2E の最新再実行検証 | Headless Chromium 156 で 13/13 PASS（`1,685.4 ms`, Console/Page Error `0`）、`browser-p0-report.json` へ最新実測値を確定記録 | **検証済（13/13 PASS）** |
| **R2-02** | `tests/perf/p0-benchmark.test.ts`, `docs/p0/perf-baseline.json` | 再利用 `SerializationPipeline` 適用後の代表機体（2,400 tick）および最大 48 剛体（14,400 tick）・A/B 5 ラウンド・100 回 snapshot/restore の最新実測取得 | 代表 p95 `0.793 ms`・最大 p95 `2.963 ms`（いずれも 4 ms 目標内）、restore p95 `0.444 / 0.643 ms`・WASM 増分 `0 B`・全 A/B ビット一致を `perf-baseline.json` に確定記録 | **検証済** |
| **R2-03** | `docs/adr/0001-physics-engine-p0.md`, `docs/p0/p1-p2-handoff.md`, `docs/p0/review-history.md` | ADR 初版の `TBD` 欄および引継ぎ資料・監査履歴を最終確定実測値で統合し、検証済み環境と未検証環境（iPad mini 6, Android Nothing 系, Firefox/Safari）を厳格分離 | 本 Phase D にて 3 ドキュメントを最新実測値で最終確定（推測値・合格先取りゼロ） | **確定済** |

---

## 3. P0 出口判定サマリ（14.1 節基準）

- **P0 必須ゲート:** すべて **PASS**（Node Vitest 全スイート＋Headless Chromium 156 Web Worker 13/13 ゲート＋Python 独立検算＋WASM バイナリ監査＋14,400 tick 長時間安定性）。
- **未検証項目（明示留保）:** iPad mini 6、Android（Nothing 系）、Desktop Firefox / Safari における実機・クロスブラウザ CF02 ビット一致およびモバイル描画性能（10.3 節 / 14.4 節）。これらは環境準備後に実施し、P0 時点では「未検証」として正式記録を維持する。
- **次フェーズ移行判定:** **P1 移行可（GO）**。ただし P2 着手前に H-01（角速度ハードクランプ `188.4954 rad/s`）の方針を ADR 0002 で確定すること。
