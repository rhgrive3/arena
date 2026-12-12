# FORGE ARENA — P0 → P1 / P2 確定技術引継ぎ仕様書

**フェーズ状態:** P0 完了・最終確定版（実測値反映済み）  
**準拠仕様:** `FORGE_ARENA_design_v1.3.md`（1.1節・3節・5節・6.2節・7節・8節・9.1節・10.4節・14.1節）  
**確定ベースライン:**
- エンジン: `@dimforge/rapier3d-deterministic@0.21.0`（Apache-2.0, WASM SHA-256 `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`）
- 物理設定: `rulesets/p0-physics-config.json`（120 Hz / 2 substep / `δ = 1/240 s` / `contactErp = 0.037786055356264114` / `FIX_INTERNAL_EDGES = 144`）
- 状態レイアウト: `docs/p0/state-layout-p0.json`（`FORGE-STATE-1` ヘッダ 211 B, Tag 1/2/5 確定, Tag 3/4/6/7 予約）
- 実測根拠: `docs/p0/perf-baseline.json`, `docs/p0/browser-p0-report.json`, `docs/p0/python-reference-values.json`, `docs/p0/adversarial-hazards-r0.md`

---

## 1. 全フェーズ共通の不変制約（P0 確定契約）

1. **DAG 依存方向（循環参照禁止）:** `protocol / math / catalog` → `assembly` → `sim-core / physics-rapier` → `controller-vm / tracks / replay / telemetry` → `apps/web-worker` → `apps/web`。
2. **静的禁止依存ルール（`tests/unit/architecture-deps.test.ts` で自動監視）:**
   - `packages/math/src`, `packages/physics-rapier/src`（および P1/P2 新設コアパッケージ）は `window`, `document`, `three`, `node:*`, `Date.now`, `performance.now` を全面禁止。
   - `packages/physics-probes/src` はブラウザ Web Worker 共有のため `window`, `document`, `three`, `node:*`, `Date.now` を禁止（6.1 節の性能測定用途に限り `performance.now` 許容）。
   - P1/P2 で新パッケージを追加したら `architecture-deps.test.ts` の `coreTargets` へ即時登録すること。
3. **WASM / サプライチェーン固定:** 通常版 `rapier3d` への差し替え・浮動バージョン禁止。エンジン更新時は `deps.lock.json` / `sbom.json` と WASM 全命令監査（Relaxed SIMD = 0, Atomics = 0）を再実行する。
4. **ブラウザ完結:** Node.js はビルド・テスト専用。P1 の `validate`、P2 の `sim-core`、P3 のコース生成・採点・再計算はすべてブラウザ Web Worker 上で動作させる。

---

## 2. P1（`part-catalog` / `machine-spec` / `assembly` / `controller-vm` / `sim-core` 基盤）への引継ぎ

### 2.1 `packages/math` の再利用契約（再実装禁止）

P0 の `packages/math/src/{quaternion,inertia}.ts` は Python `eigh` 参照値（`python-reference-values.json`）および 50 組ランダム複合剛体プロパティテストで検証済みであり、P1 の単一真実源として直接再利用する。

| P0 提供シンボル | P1 での接続先 | 引き継ぐ制約・実測精度 |
|---|---|---|
| `validateQuatInput`, `canonicalizeQuat` | `protocol` (`machine-spec` 入力検証・JCS 正規化) | ノルム誤差 `≤ 1e-5`、`1e-12` 格子量子化 + `(w,x,y,z)` 符号正準化 + `-0 → +0` |
| `boxInertia`, `cylinderXInertia`, `sphereInertia` | `catalog` (`part-catalog`) / `assembly` | 円柱・車輪・S1 は `+X` 軸統一。取付具・ばね付加質量は `sphereInertia` で両アンカーに 50/50 割当 |
| `composeCompositeMassProperties`, `decomposeInertiaTensor` | `assembly` 固定接続 union-find 剛体統合（5 節 #4–#6） | `f64` 領域で相対 Frobenius 誤差 `≤ 1e-10`（実測 `≤ 5.35e-16`）・正定値・直交性・`det=+1`・三角不等式を保証。Rapier 読戻し（`f32`）では相対誤差 `1.28e-7`（許容 `≤ 1e-5`） |
| `invertMat3` | `assembly` 6.3 節ばね安定条件検査 | `dt*sqrt(k/m_eff) ≤ 0.25` および `c*dt/m_eff ≤ 0.5` の 6-DOF 有効質量保守上界算出 |

### 2.2 P1 で新規実装すべき必須基盤

1. **Bounded JSON パーサー（3.2 節 / 7 節）:** 標準 `JSON.parse` は重複キー・深さ・ノード数・数値トークン長を検査できないため独自トークナイザを実装する（上限: 512 KiB UTF-8 BOM なし、深さ 32、総ノード 20,000、重複キー拒否、孤立 surrogate 拒否、数値トークン ≤ 64 文字・指数 `|e| ≤ 100`）。
2. **`packages/catalog`（4 節 `ground-1.1`）:** 3 材料（`AL6061`, `STEEL`, `HDPE`）の共通最小寸法（box 各辺 ≥ `0.015 m`, tube 肉厚 ≥ `0.003 m`）、全 SKU（`W090/W140/W210`, `B30/B50/B100/B200`, `C1`, `M200/M400`）、ギア延長 `0.02 + 0.001*ratio m`、S1 実体（外筒 `0.24 kg` + ロッド `0.24 kg`）をハッシュ固定 JSON で提供。
3. **`packages/assembly`（5 節）:**
   - 初期体積交差検査（許容侵入 `≤ 0.5 mm` かつ体積比 `≤ 0.1%`、S1 入れ子ペアのみ例外、motor ハウジングは例外なし）。
   - **Rapier 16-bit `collisionGroups` 制約への対処（G-06）:** 5 節 #7「全可動域で非干渉証明できた hinge ペアのみ接触除外」を実装する際、Rapier の `collisionGroups` は 16-bit membership / 16-bit filter のため、最大 47 関節すべてへ独立ビットは割り当てられない。P1 で ① 連結成分・色分けによるグループ圧縮、または ② `PhysicsHooks.filterContactPair` の利用、または ③ 明確な軸/ハブクリアランス規定（5 節 #7 既定フォールバック）を設計決定すること。
4. **`packages/controller-vm`（7 節）:** `S = 1,000,000` の `BigInt` 固定小数点 VM（1–128 レジスタ、1–1024 命令、4096 点固定 sin/cos テーブル、診断フラグ `DIV_ZERO/MOD_DOMAIN/SQRT_DOMAIN/SATURATED`）。
5. **`packages/math` 追加要素:** コース生成専用 32-bit `xorshift32` PRNG（9 節）、RFC 8785 JCS シリアライザ、センサー量子化ルーチン（3.2 節）。

---

## 3. P2（`sim-core` / 6.2 節陰的駆動 / 5 節合成慣性 / 8 節競技ルール / 10.4 節 Worker 拡張）への引継ぎ

### 3.1 `PhysicsAdapter` 実測確定ルール（P0 監査 H-01〜H-09 反映）

`packages/sim-core` は `@dimforge/rapier3d-deterministic` を直接 import せず、`packages/physics-rapier`（`PhysicsAdapter`）経由で以下を厳守する。

1. **剛体生成と質量設定（H-03）:** `createBody` に `explicitMassProperties` を渡すと、アダプタが全 collider へ `setDensity(0)` を強制し、`recomputeMassPropertiesFromColliders()` を即時実行して二重計上・質量 0 化を防止する。
2. **毎試行の力・トルク初期化（H-05）:** Rapier は `addForce`/`addTorque` を永続累積するため、各 substep および 6.2.4 節の各試行前に必ず `clearForcesAndTorques()` を呼ぶ。
3. **事前有限値ガード（CF11 / QA 知見）:** Rapier は `NaN/Infinity` の速度・トルクを無言ゼロ化するため、すべての入力（力・トルク・速度・姿勢）をアダプタ投入前に `Number.isFinite` 検査し、違反時は即時 `SIM_NUMERICAL_FAILURE` へ落とす。
4. **受動ブレーキと関節リミット（H-08）:** `setPassiveBrake` は `ForceBased` ゼロ目標速度拘束であり、ゼロ交差・逆加速を起こさない（P0 実測: エネルギー増分 `0 J`、保持 `0.0075 rad/s` @1.5 N·m、滑り `10.0005 rad/s` @3.0 N·m）。低 `factor` では坂道クリープが生じるため高 `factor` を固定し、能動駆動へ切替える際は `clearPassiveBrake` で完全解除する。リミット付き関節は `setLimits` を明示設定する。
5. **CCD 有効化:** 高速部品・衝突防止が必要な剛体は `ccdEnabled: true` を設定し、`maxCcdSubsteps: 2`（`p0-physics-config.json` 固定）により CCD が機能する前提を保つ。

### 3.2 6.2 節陰的駆動ソルバの最適化要件（最優先設計課題）

P0 の `PROBE_IMPLICIT_DRIVE`（M400 `ratio=20`, 60 substep）では全 60 substep 受理・最大残差 `9.33e-4 rad/s`・最大電圧 `23.998001 V` で成立を実証済みだが、以下の **2 つの性能・物理制約** を P2 で解決する必要がある：

1. **フルスナップショット復元コストの最適化（H-02 / `perf-baseline.json`）:**
   - 再利用 `SerializationPipeline` + `raw.free()` により WASM メモリリークは `0 B` へ解消済みで、単発 restore は代表機体 `0.444 ms`（p95, `299.4 KiB`）、最大規模 `0.643 ms`（p95, `522.0 KiB`；Chromium Worker では `0.7〜1.0 ms`）。
   - しかし最大規模で 1 内部 substep あたり 3 回試行（外部 tick あたり 6 回）すると `restore + step` で 10.3 節の `4 ms` p95 予算を超過する。
   - **推奨設計:**
     - (a) まず 6.2.1–6.2.3 の純粋関数（`python-reference-values.json` の 8 動作点・2kW/1kW 配分と一致確認）と参照結合ソルバーを実装。
     - (b) 定常経路では「前回受理平均速度 `z` の予測初期値」＋「局所線形化予測」により **1 発収束（restore 0 回）率を高める**。
     - (c) 複数試行時のみフル checkpoint 復元を使い、予算未達であれば WASM 内の軽量状態保存（動的剛体姿勢・速度・warm-start のみコピー）またはカスタム WASM ソルバー拡張を ADR 経由で導入する。
2. **Rapier 0.21.0 角速度ハードクランプ `|ω| ≤ 188.4954 rad/s` への方針決定（H-01）:**
   - `δ = 1/240 s` で `|ω| ≤ π / (4·δ) = 188.4954 rad/s` にクランプされるため、`M200`/`M400` の `ratio = 1`（無負荷 `628.27 rad/s`）・`ratio = 3`（`209.42 rad/s`）はクランプに抵触する。
   - P2 実装前に ADR 0002 で **① カスタム WASM ビルドでのクランプ緩和**、**② 内部 substep 細分化**、または **③ カタログ `ratio` 範囲の再校正** を確定すること。

### 3.3 8 節競技ルール・地形と 9.1 節 `stateDigest` の接続

- **地形 TriMesh（H-07 / `PROBE_TRIMESH`）:** 全三角形の上向き巻き順（`cross.y > 0`）を検証し、`FIX_INTERNAL_EDGES`（`144`）を有効化する。材質分割境界で円柱リムに `3.06 mm` の微小バウンドが実測されているため、P3（PH28）で勾配遷移（`s = 4/10/14/20 m`）＋実車輪（`W090/W210`）の通過試験を行い、問題があれば単一 TriMesh + `PhysicsHooks.modifySolverContact` による三角形別摩擦適用へ切替える。
- **`stateDigest` 拡張（`docs/p0/state-layout-p0.json`）:** P0 確定の Tag 1（`bodies`, 105 B）・Tag 2（`joints`, 30 B）・Tag 5（`contacts`, 3 B）は変更せず、P1 で Tag 4（`controller_vm`）、P2 で Tag 3（`power_and_actuators`）、P3 で Tag 6（`course_progress_and_rules`）と Tag 7（`extension_state`）を確定して `rulesets/state-layout.json` へ昇格させる。

### 3.4 10.4 節 Web Worker プロトコル拡張

P0 の `apps/web-worker/src/protocol.ts`（`MessageEnvelope`, `TransferableBufferPool`, 4-buffer `FREE → WORKER_FILL → MAIN_OWNED → FREE`）をそのまま維持し、以下を追加する：
- **P1:** `validate` ↔ `validation`（最大 100 件の構造化エラー `{ code, path, message, details }`）
- **P2:** `load`（`TransferableBufferPool.configure(bodyCount, continuousJointCount)` で新 `poolGeneration` 発行）、`start` / `pause` / `resume` / `step` ↔ `telemetry`（10 Hz） / `result`（`resultVersion: "1.2"`, `verified: false` 固定）
- **P3:** `generateCourse`（主催者専用・固定コースの `start`/`run` へ `seed` を絶対に渡さない）

---

## 4. P0 課題トレーサビリティと確定実測値（引継ぎステータス）

| ID | 課題項目 | 影響先 | P0 最終ステータス・確定実測値 |
|---|---|---|---|
| **G-01** | Snapshot / Restore レイテンシ・WASM メモリ | P2 (`sim-core`) | **実測確定・回避策実装済:** 再利用 `SerializationPipeline` + `raw.free()` で WASM 増分 `0 B`、restore p95 `0.444 ms`（小 `299.4 KiB`）/ `0.643 ms`（大 `522.0 KiB`、Browser `0.7–1.0 ms`）。P2 で複数反復時の軽量化要 |
| **G-02** | `ForceBased` 受動ブレーキ実挙動・散逸性 | P2 (`sim-core` 6.2.5) | **実測確定:** ゼロ交差・逆加速・正の仕事 `0 J` を確認。低 `factor` で坂道クリープ発生（`factor = 1e5〜1e6` 固定で解消） |
| **G-03** | `FIX_INTERNAL_EDGES` 材質境界ゴースト衝突 | P3 (`tracks` PH28) | **実測確定:** 球 `maxVy = 0 m/s`、円柱 `ΔY = 1.85 mm`（無効時 `7.17 mm`）、材質分割境界 `3.06 mm`。P3 勾配遷移で最終判定 |
| **G-04** | Cross-Browser & ARM64 実機ビット一致（CF02） | P0 出口留保 / P5 | **未検証（環境制約）:** Linux x86_64 Node + Chromium 156 で CF01 10/10 一致確認済み。Firefox / Safari / iPad mini 6 / Android Nothing 系は実機試験待ち |
| **G-05** | `tsc --noEmit` の Node 型宣言 | P1 CI | **P0 解消済:** `tests/node-ambient.d.ts` 追加により型チェック整備済み（P1 で `@types/node` 導入可） |
| **G-06** | 5 節 #7 ペア限定接触除外の 16-bit 上限 | P1 (`assembly`) / P2 | **P1 設計課題:** グループ圧縮・`PhysicsHooks`・明示クリアランスのいずれかを選定 |
| **G-07** | Bounded JSON パーサー独自実装 | P1 (`protocol`) | **P1 必須実装:** 512 KiB / 深さ 32 / 20,000 ノード / 重複キー・孤立 surrogate・数値トークン制限 |
| **G-08** | 角速度ハードクランプ `188.4954 rad/s`（H-01） | P2 (`sim-core` / ADR 0002) | **P0 実測確定（CRITICAL）:** `δ = 1/240 s` で `ratio = 1/3` が無負荷到達前にクランプ。P2 着手前に ADR で解決策を固定必須 |
| **G-09** | `contact_erp` 動的算出と `get contact_natural_frequency` 不在 | P2 (`physics-rapier`) | **P0 解消済:** `rulesets/p0-physics-config.json` に実測 `0.037786055356264114`（`30 Hz`）を記録、アダプタで設定値を不変保持 |
| **G-10** | `NaN/Infinity` 無言ゼロ化への事前ガード | P1 / P2 (`physics-rapier`) | **P0 実装済・継続監視:** アダプタ入口での全入力有限値検査を必須維持（CF11） |
