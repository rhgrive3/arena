# FORGE ARENA — P0 → P1 / P2 確定技術引継ぎ仕様書

**フェーズ状態:** P0 統合完了・最終確定版（実測値反映済み）  
**準拠仕様:** `FORGE_ARENA_design_v1.3.md`（1.1節・3節・5節・6.2節・7節・8節・9.1節・10.4節・14.1節）  
**確定ベースライン:**
- エンジン: `@dimforge/rapier3d-deterministic@0.21.0`（Apache-2.0, WASM SHA-256 `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`）
- 物理設定: `rulesets/p0-physics-config.json`（120 Hz / 2 substep / `δ = 1/240 s` / `contactErp = 0.037786055356264114` / `FIX_INTERNAL_EDGES = 144`）
- 状態レイアウト: `docs/p0/state-layout-p0.json`（`FORGE-STATE-1` ヘッダ、Tag 1/2/5 確定、Tag 3/4/6/7 予約）
- 実測根拠: `docs/p0/perf-baseline.json`, `docs/p0/browser-p0-report.json`, `docs/p0/python-reference-values.json`, `docs/p0/adversarial-hazards-r0.md`

---

## 1. 全フェーズ共通の不変制約（P0 確定契約）

1. **DAG 依存方向（循環参照禁止）:** `protocol / math / catalog` → `assembly` → `sim-core / physics-rapier` → `controller-vm / tracks / replay / telemetry` → `apps/web-worker` → `apps/web`。P1 以降で本番競技アプリを追加する際は、`packages/physics-probes` を本番バンドルから分離する。
2. **静的禁止依存ルール（`tests/unit/architecture-deps.test.ts` で自動監視）:**
   - `packages/math/src`, `packages/physics-rapier/src`（および P1/P2 新設コアパッケージ）は `window`, `document`, `three`, `node:*`, `Date.now`, `performance.now`, `Math.random` を全面禁止。
   - `packages/physics-probes/src` はブラウザ Web Worker 共有のため `window`, `document`, `three`, `node:*`, `Date.now`, `Math.random` を禁止（6.1 節の性能測定用途に限り `performance.now` 許容）。
   - 全 `package.json` のバージョンは完全一致 semver のみ許可し、P1/P2 で新パッケージを追加したら `architecture-deps.test.ts` の DAG・`coreTargets` へ即時登録する。
3. **WASM / サプライチェーン固定:** 通常版 `rapier3d` への差し替え・浮動バージョン禁止。エンジン更新時は `deps.lock.json` / `sbom.json` と `npm run audit:wasm`（Relaxed SIMD = 0, 標準 SIMD = 0, Atomics = 0）を再実行する。
4. **ブラウザ完結:** Node.js はビルド・テスト専用。P1 の `validate`、P2 の `sim-core`、P3 のコース生成・採点・再計算はすべてブラウザ Web Worker 上で動作させる。

---

## 2. P1（`part-catalog` / `machine-spec` / `assembly` / `controller-vm` / `sim-core` 基盤）への引継ぎ

### 2.1 `packages/math` の再利用契約（再実装禁止）

P0 の `packages/math/src/{quaternion,inertia}.ts` は Python `eigh` 参照値（`python-reference-values.json`）および 50 組ランダム複合剛体プロパティテストで検証済みであり、P1 の単一真実源として直接再利用する。

| P0 提供シンボル | P1 での接続先 | 引き継ぐ制約・実測精度 |
|---|---|---|
| `validateQuatInput`, `canonicalizeQuat` | `protocol` (`machine-spec` 入力検証・JCS 正規化) | ノルム誤差 `≤ 1e-5`、`1e-12` 格子量子化 + `(w,x,y,z)` 符号正準化 + `-0 → +0` |
| `boxInertia`, `cylinderXInertia`, `sphereInertia` | `catalog` (`part-catalog`) / `assembly` | 円柱・車輪・S1 は `+X` 軸統一。取付具・ばね付加質量は `sphereInertia` で両アンカーに 50/50 割当 |
| `composeCompositeMassProperties`, `decomposeInertiaTensor` | `assembly` 固定接続 union-find 剛体統合（5 節 #4–#6） | `f64` 領域で相対 Frobenius 誤差 `≤ 1e-10`（実測 `≤ 5.35e-16`）・正定値・直交性・`det=+1`・三角不等式を保証。Rapier 読戻し（`f32`）では相対誤差 `1.2842e-7`（許容 `≤ 1e-5`） |
| `invertMat3` | `assembly` 6.3 節ばね安定条件検査 | `dt*sqrt(k/m_eff) ≤ 0.25` および `c*dt/m_eff ≤ 0.5` の 6-DOF 有効質量保守上界算出 |

### 2.2 P1 で新規実装すべき必須基盤

1. **Bounded JSON パーサー（3.2 節 / 7 節）:** 標準 `JSON.parse` は重複キー・深さ・ノード数・数値トークン長を検査できないため独自トークナイザを実装する（上限: 512 KiB UTF-8 BOM なし、深さ 32、総ノード 20,000、重複キー拒否、孤立 surrogate 拒否、数値トークン ≤ 64 文字・指数 `|e| ≤ 100`）。
2. **`packages/catalog`（4 節 `ground-1.1`）:** 3 材料（`AL6061`, `STEEL`, `HDPE`）の共通最小寸法（box 各辺 ≥ `0.015 m`, tube 肉厚 ≥ `0.003 m`）、全 SKU（`W090/W140/W210`, `B30/B50/B100/B200`, `C1`, `M200/M400`）、ギア延長 `0.02 + 0.001*ratio m`、S1 実体（外筒 `0.24 kg` + ロッド `0.24 kg`）をハッシュ固定 JSON で提供。
3. **`packages/assembly`（5 節）:**
   - 初期体積交差検査（許容侵入 `≤ 0.5 mm` かつ体積比 `≤ 0.1%`、S1 入れ子ペアのみ例外、motor ハウジングは例外なし）。
   - **Rapier 16-bit `collisionGroups` 制約への対処（G-06）:** 5 節 #7「全可動域で非干渉証明できた hinge ペアのみ接触除外」は、`RapierPhysicsAdapter.setExcludedColliderPair()`（`PhysicsHooks` 経由）または連結成分色分け圧縮により 16-bit 上限を回避する。
4. **`packages/controller-vm`（7 節）:** `S = 1,000,000` の `BigInt` 固定小数点 VM（1–128 レジスタ、1–1024 命令、4096 点固定 sin/cos テーブル、診断フラグ `DIV_ZERO/MOD_DOMAIN/SQRT_DOMAIN/SATURATED`）。
5. **`packages/math` 追加要素:** コース生成専用 32-bit `xorshift32` PRNG（9 節）、RFC 8785 JCS シリアライザ、センサー量子化ルーチン（3.2 節）。

---

## 3. P2（`sim-core` / 6.2 節陰的駆動 / 5 節合成慣性 / 8 節競技ルール / 10.4 節 Worker 拡張）への引継ぎ

### 3.1 `PhysicsAdapter` 実測確定ルール（P0 監査 H-01〜H-09 反映）

`packages/sim-core` は `@dimforge/rapier3d-deterministic` を直接 import せず、`packages/physics-rapier`（`PhysicsAdapter`）経由で以下を厳守する。

1. **剛体生成と質量設定（H-03）:** `createBody` に `explicitMassProperties` を渡すと、アダプタが全 collider へ `setDensity(0)` を強制し、`recomputeMassPropertiesFromColliders()` を即時実行して二重計上・質量 0 化および二重縮退主慣性の 90° 軸入れ替えを防止する。
2. **毎試行の力・トルク初期化（H-05）:** Rapier は `addForce`/`addTorque` を永続累積するため、各 substep および 6.2.4 節の各試行前に必ず `clearForcesAndTorques()` を呼ぶ。
3. **事前有限値ガード（CF11 / QA 知見）:** Rapier は `NaN/Infinity` の速度・トルクを無言ゼロ化するため、すべての入力（力・トルク・速度・姿勢）をアダプタ投入前に `Number.isFinite` 検査し、違反時は即時 `SIM_NUMERICAL_FAILURE` へ落とす。
4. **受動ブレーキと関節リミット（H-08）:** `setPassiveBrake` は `ForceBased` ゼロ目標速度拘束であり、ゼロ交差・逆加速を起こさない（P0 実測: エネルギー増分 `0 J`、保持 `0.0075 rad/s` @1.5 N·m、滑り `10.000496 rad/s` @3.0 N·m）。低 `factor` では坂道クリープが生じるため高 `factor` を固定し、能動駆動へ切替える際は `clearPassiveBrake` で完全解除する。`revolute` 制限は生成後に `joint.setLimits(min, max)` が適用される。
5. **CCD 有効化:** 高速部品・衝突防止が必要な剛体は `ccdEnabled: true` を設定し、`maxCcdSubsteps: 2`（`p0-physics-config.json` 固定）により CCD が機能する前提を保つ。

### 3.2 6.2 節陰的駆動ソルバの最適化要件（最優先設計課題）

P0 の `PROBE_IMPLICIT_DRIVE`（M400 `ratio=20`, 60 substep）では全 60 substep 受理・最大残差 `9.3345e-4 rad/s`・最大電圧 `23.998001 V` で成立を実証済みだが、以下の **2 つの性能・物理制約** を P2 で解決する必要がある：

1. **フルスナップショット復元コストの最適化（H-02 / `perf-baseline.json`・`browser-p0-report.json` 同期済み）:**
   - 再利用 `SerializationPipeline` + `raw.free()` により WASM メモリリークは `0 B` へ解消済みで、Node 実測の単発 restore p95 は代表機体 **`0.431 ms`**（take `0.311 ms`, `299,438 B`）、最大規模 **`0.668 ms`**（take `0.484 ms`, `522,016 B`）。Chromium Web Worker 実測では代表機体 take/restore p95 **`0.5 / 0.4 ms`**（`299,482 B`）、最大規模 **`1.1 / 1.1 ms`**（`539,628 B`）。
   - しかし最大規模で 1 内部 substep あたり複数回試行すると `restore + step` で 10.3 節の `4 ms` p95 予算を超過し得る。
   - **推奨設計:**
     - (a) まず 6.2.1–6.2.3 の純粋関数（`python-reference-values.json` の 8 動作点・2kW/1kW 配分と一致確認）と参照結合ソルバーを実装。
     - (b) 定常経路では「前回受理平均速度 `z` の予測初期値」＋「局所線形化予測」により **1 発収束（restore 0 回）率を高める**。
     - (c) 複数試行時のみフル checkpoint 復元を使い、予算未達であれば WASM 内の軽量状態保存（動的剛体姿勢・速度・warm-start のみコピー）またはカスタム WASM ソルバー拡張を ADR 経由で導入する。

#### 3.2.1 P2 再現フィクスチャおよび受入基準: `188.5 rad/s` 角速度ハードクランプ（H-01）

- **再現フィクスチャ定義:**
  - モーター SKU: `M200` および `M400`（Spec 6.2 契約: 24 V、無負荷角速度 `628.27 rad/s`）
  - ギア比: **`ratio = 1`**（理論無負荷 `628.27 rad/s`）および **`ratio = 3`**（理論無負荷 `209.42 rad/s`）
  - 負荷条件: `W090` および `W140` 車輪の **無負荷スピンアップ**（孤立ローター）および **負荷スピンアップ**（一定抵抗トルク印加）
  - 時間刻み: P0/P2 固定 `δ = 1/240 s`（外部 120 Hz / 内部 2 substep）
- **現行失敗モード（Rapier 0.21.0 標準ビルド）:**
  - `|ω|` が `π / (4·δ) = 188.4956 rad/s`（実測 `188.495407 rad/s`）で強制クリップされる。
  - クランプ到達後もモーターが駆動トルクを供給し続けるため、物理的に存在しない **ファントムエネルギー散逸**が発生する（`ratio = 1`: `143.26 W` [`M200`] / `286.51 W` [`M400`]、`ratio = 3`: `68.04 W` [`M200`] / `136.07 W` [`M400`]、Python オラクル `SEC6_2_ANGVEL_CLAMP_188_5` にて検算済み）。
- **P2 受入基準（ADR 0002 推奨案 B: カスタム決定論 `rapier3d` WASM ビルド適用後）:**
  1. **無負荷到達精度:** `δ = 1/240 s` において、クランプなしで `ratio = 3` が **`209.42 rad/s`**、`ratio = 1` が **`628.27 rad/s`** にそれぞれ **相対誤差 `≤ 0.5%`** で到達すること。
  2. **ファントム散逸ゼロ:** 定常・過渡ともにエネルギー収支上のファントム散逸が **`P_sink ≤ 0.1 W`** 以内であること。
  3. **連続角アンラップ整合:** 高速回転時（`ratio = 1` で `|Δθ| = 628.27 / 240 ≈ 2.618 rad < π`）に連続回転アンラップの符号反転・位相飛びが発生せず、`unwrapAliasRisk` 誤発火や角度不連続がないこと。
  4. **決定性・WASM 監査維持:** カスタム WASM ビルドに対して `npm run audit:wasm`（0 SIMD / 0 Relaxed SIMD / 0 Atomics）および `CF01`（同一環境 10/10 ビット一致）が完全通過すること。

### 3.3 8 節競技ルール・地形と 9.1 節 `stateDigest` の接続

- **地形 TriMesh（H-07 / `PROBE_TRIMESH`）:** 全三角形の上向き巻き順（`cross.y > 0`）を検証し、`FIX_INTERNAL_EDGES`（`144`）を有効化する。円柱リム接触では `ΔY = 1.851 mm`（無効時 `7.165 mm`）、材質分割境界で微小バウンドが実測されているため、P3（PH28）で勾配遷移（`s = 4/10/14/20 m`）＋実車輪（`W090/W210`）の通過試験を行い、問題があれば単一 TriMesh + `PhysicsHooks.modifySolverContact` による三角形別摩擦適用へ切替える。
- **`stateDigest` 拡張（`docs/p0/state-layout-p0.json`）:** P0 確定の Tag 1（`bodies`）・Tag 2（`joints`）・Tag 5（`contacts`）のバイナリ仕様（`encodeStateV1` と完全同期済み）を維持し、P1 で Tag 4（`controller_vm`）、P2 で Tag 3（`power_and_actuators`）、P3 で Tag 6（`course_progress_and_rules`）と Tag 7（`extension_state`）を確定して `rulesets/state-layout.json` へ昇格させる。

### 3.4 10.4 節 Web Worker プロトコル拡張

P0 の `apps/web-worker/src/protocol.ts`（`MessageEnvelope`, `TransferableBufferPool`, 4-buffer `FREE → WORKER_FILL → MAIN_OWNED → FREE`、`PROBE_WORKER_POOL` 実転送検証済み）をそのまま維持し、以下を追加する：
- **P1:** `validate` ↔ `validation`（最大 100 件の構造化エラー `{ code, path, message, details }`）
- **P2:** `load`（`TransferableBufferPool.configure(bodyCount, continuousJointCount)` で新 `poolGeneration` 発行）、`start` / `pause` / `resume` / `step` ↔ `telemetry`（10 Hz） / `result`（`resultVersion: "1.2"`, `verified: false` 固定）
- **P3:** `generateCourse`（主催者専用・固定コースの `start`/`run` へ `seed` を絶対に渡さない）

---

## 4. P0 課題トレーサビリティと確定実測値（引継ぎステータス）

| ID | 課題項目 | 影響先 | P0 最終ステータス・確定実測値（`perf-baseline.json` / `browser-p0-report.json` 同期済） |
|---|---|---|---|
| **G-01** | Snapshot / Restore レイテンシ・WASM メモリ | P2 (`sim-core`) | **実測確定・回避策実装済:** 再利用 `SerializationPipeline` + `raw.free()` で WASM 増分 `0 B`、Node restore p95 **`0.431 ms`**（小 `299,438 B`）/ **`0.668 ms`**（大 `522,016 B`）、Browser restore p95 **`0.4 ms`**（小 `299,482 B`）/ **`1.1 ms`**（大 `539,628 B`）。P2 で複数反復時の軽量化要 |
| **G-02** | `ForceBased` 受動ブレーキ実挙動・散逸性 | P2 (`sim-core` 6.2.5) | **実測確定:** ゼロ交差・逆加速・正の仕事 `0 J` を確認。低 `factor` で坂道クリープ発生（`factor = 1e5〜1e6` 固定で解消） |
| **G-03** | `FIX_INTERNAL_EDGES` 材質境界ゴースト衝突 | P3 (`tracks` PH28) | **実測確定:** 球 `maxVy = 0 m/s`、円柱 `ΔY = 1.851 mm`（無効時 `7.165 mm`）。P3 勾配遷移で最終判定 |
| **G-04** | Cross-Browser & ARM64 実機ビット一致（CF02） | P0 出口留保 / P5 | **未検証（環境制約）:** Linux x86_64 Node + Chromium 156 で CF01 10/10 一致確認済み。Firefox / Safari / `iPad mini 6` / `Android Nothing` 系は実機試験待ち |
| **G-05** | `tsc --noEmit` の Node 型宣言 | P1 CI | **P0 解消済:** `tests/node-ambient.d.ts` および 2 段階 `tsconfig` により型チェック整備済み |
| **G-06** | 5 節 #7 ペア限定接触除外の 16-bit 上限 | P1 (`assembly`) / P2 | **P0 基盤整備済:** `PhysicsAdapter.setExcludedColliderPair()`（`PhysicsHooks` 経由）を実装済み。P1 で接続グラフから自動登録 |
| **G-07** | Bounded JSON パーサー独自実装 | P1 (`protocol`) | **P1 必須実装:** 512 KiB / 深さ 32 / 20,000 ノード / 重複キー・孤立 surrogate・数値トークン制限 |
| **G-08** | 角速度ハードクランプ `188.4956 rad/s`（H-01） | P2 (`sim-core` / ADR 0002) | **P0 実測確定（CRITICAL）:** `PROBE_ANGVEL_CLAMP` + `unwrapAliasRisk` + Python `SEC6_2_ANGVEL_CLAMP_188_5` 実装済。P2 着手前に推奨案 B（カスタム決定論 WASM）で §3.2.1 受入基準を満たすこと |
| **G-09** | `contact_erp` 動的算出と `get contact_natural_frequency` 不在 | P2 (`physics-rapier`) | **P0 解消済:** `rulesets/p0-physics-config.json` に実測 `0.037786055356264114`（`30 Hz`）を記録し、アダプタデフォルトを実行時同期済み |
| **G-10** | `NaN/Infinity` 無言ゼロ化への事前ガード | P1 / P2 (`physics-rapier`) | **P0 実装済・継続監視:** アダプタ入口での全入力有限値検査を必須維持（CF11） |
