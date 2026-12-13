# ADR 0001: P0 物理エンジン採択決定（`@dimforge/rapier3d-deterministic@0.21.0`）

- **Status:** Accepted（P0 ベースライン採択・確定 — 未検証実機/他ブラウザでの CF02 横断検証および P1–P3 依存ゲートを正式競技公開条件として留保）
- **Date:** 2026-12-13
- **Spec Reference:** `FORGE_ARENA_design_v1.3.md`（Sections 2, 2.1, 3.1, 5, 6.1, 6.2, 6.3, 9, 10.3, 14.1, 14.2）
- **Evidence Artifacts:**
  - `rulesets/p0-physics-config.json`
  - `docs/p0/deps.lock.json` / `docs/p0/sbom.json`
  - `docs/p0/browser-p0-report.json`（Chromium 156 Web Worker 15/15 必須ゲート実測）
  - `docs/p0/perf-baseline.json`（Node v18.20.4 x64 性能・長時間安定性・A/B 計測）
  - `docs/p0/python-reference-values.json`（Python 3.11 / NumPy 2.1.3 独立参照値）
  - `docs/p0/adversarial-hazards-r0.md`（R0 WASM バイナリ・ハザード監査）
  - `docs/p0/p0-scope-matrix.md`（P0 検証完了 vs 後続フェーズ分離マトリクス）
  - `scripts/audit-wasm-determinism.py`（WASM 全命令 LEB128 監査スクリプト）

---

## 1. Decision（採択決定）

FORGE ARENA の P0 物理エンジンとして **`@dimforge/rapier3d-deterministic@0.21.0`（Apache-2.0）** を採択し、バージョン・WASM バイナリ・物理パラメータを固定する。通常版 `@dimforge/rapier3d` での代用は禁止し、P0 必須ゲート全件通過により、この段階での MuJoCo / Jolt へのエスカレーションは不要と判定した。

### 固定アーティファクト実測メタデータ（`docs/p0/deps.lock.json` / `scripts/audit-wasm-determinism.py`）

| 項目 | 実測値 |
|---|---|
| npm パッケージ | `@dimforge/rapier3d-deterministic@0.21.0` |
| ライセンス | `Apache-2.0`（`LICENSE` 同梱確認済み、推移依存含めコピーレフト 0） |
| WASM ファイル | `node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm` |
| WASM サイズ | Raw `3,105,893 B`（`2.962 MiB`） / Gzip-9 `1,173,111 B`（`1.119 MiB`） / Brotli-11 `855,167 B`（`0.816 MiB`, 3.0 MiB = `3,145,728 B` 予算比 **`27.19%`**） |
| WASM SHA-256 | `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551` |
| WASM `producers` | `walrus 0.27.2`, `wasm-bindgen 0.2.129 (165586f85)`（`target_features` セクションなし） |
| WASM 命令監査（全 2,939 関数・217 型） | **Relaxed SIMD = 0 / 標準 SIMD = 0 / `v128` = 0 / Atomics (`0xfe`) = 0**、`0xFC` Misc `1,598`（決定的命令のみ）、`f32` `160,577` vs `f64` `1,670`（`scripts/audit-wasm-determinism.py` にて再検証済み） |

### 確定 P0 物理パラメータ（`rulesets/p0-physics-config.json`）

- 外部 tick: `120 Hz`（`dt = 1/120 s`）、内部 substep: `2`（`δ = 1/240 s`、`world.timestep = δ`）
- 重力: `[0, -9.80665, 0]` m/s²、制御: `30 Hz`（4 tick ごと）、整定: `360 ticks`（3 秒）
- ソルバー: `numSolverIterations = 8`, `numInternalPgsIterations = 1`, `maxCcdSubsteps = 2`, `contactNaturalFrequency = 30 Hz`, **`contactErp = 0.037786055356264114`**（TGS-Soft 動的算出実測値）
- 接触: `restitution = 0.05`（`restitutionCombineRule = Average` により実効 `0.05`）、摩擦は各 collider に `sqrt(μ)` + `frictionCombineRule = Multiply`（7 材質固定表）
- 地形 TriMesh: `TriMeshFlags.FIX_INTERNAL_EDGES`（`144`）、反時計回り上向き（`+Y`）巻き順必須

---

## 2. P0 全検証結果サマリ（確定実測値）

### 2.1 Chromium Web Worker ブラウザ E2E ゲート（`docs/p0/browser-p0-report.json`）

- **実行環境:** Headless Chromium 156.0.0.0（`/usr/bin/chromium`, Linux x86_64, `hardwareConcurrency = 2`, `webglUsed = false`, `secureContext = true`, WASM 初期化 **`55.9 ms`**）
- **結果:** **15 / 15 必須ゲート PASS**（総所要 **`1,479.6 ms`**, Console Error `0`, Page Error `0`, Worker 再起動・協調 abort 検証済, JSON ダウンロード検証済, Desktop `1280×800`・Mobile `390×844` とも水平オーバーフロー `0 px`・最小ボタン高 `44 px` 以上・最小ボタン幅 `150.33 px` / `161 px`）

| ゲート ID | 検証内容 | 判定 | 主要実測値（`browser-p0-report.json`） |
|---|---|---|---|
| **PH01** | 自由落下・TGS-Soft 1 次収束（60/120/240 Hz）・`g=9.5` 負例 | **PASS** | 240 Hz 離散誤差 `1e-6 m`、速度誤差 `6e-6 m/s`、収束比 `1.999255` (60→120) / `1.998666` (120→240) |
| **PH02** | 非対角複合剛体の質量・COM・慣性テンソル読戻しと回転応答 | **PASS** | 質量相対誤差 `4.4422e-8`、COM 誤差 `2.1762e-8 m`、慣性 Frobenius 誤差 `1.2842e-7`、回転応答相対誤差 `8.7991e-7` |
| **PH04** | 摩擦斜面境界（`μ = 0.722842`, `θ_crit = 35.86° ± 2°`） | **PASS** | 静止側変位 `-0.000011 m`（速度 `0`）、滑り側変位 `0.211409 m`（速度 `0.422427 m/s`、Python 参照 `0.211149 m` / `0.422297 m/s`） |
| **PH05** | 孤立衝突・運動量保存（`e=0.05` / `e=1.0` / ゼロ運動量） | **PASS** | `e=0.05` 実測 `0.05`、`e=1.0` 実測 `1.0`、最大運動量相対誤差 `4.7684e-8` |
| **PH06** | ヒンジ / 直動拘束アンカーずれ・限界超過 | **PASS** | ヒンジずれ `0.001026 mm`（上限 `2 mm`）、直動横ずれ `0 mm`、限界超過 `0`、20 関節チェーン 720 substep 最大アンカー誤差 `0.675306 mm` |
| **PH14** | 最大境界負荷（48 剛体 / 160 collider / 47 関節 + TriMesh + 駆動） | **PASS** | ブラウザ 240 tick 全値有限・発散なし（最大アンカー誤差 `2.996899 mm` ≤ `10 mm`、最大線速度 `2.655261 m/s`、最大角速度 `7.133326 rad/s`、衝突イベント `90`）。Node 14,400 tick（120 秒）でも全値有限・最大アンカー誤差 `2.978 mm`・貫通なし |
| **PROBE_TRIMESH** | `FIX_INTERNAL_EDGES`（144）継ぎ目ゴースト衝突 | **PASS** | 球 `maxVy = 0 m/s`（無効時 `0.366418 m/s`）、円柱 `ΔY = 1.851 mm`（無効時 `7.165 mm`） |
| **PROBE_BRAKE** | 受動ブレーキ（`ForceBased`・ゼロ交差防止・保持・滑り） | **PASS** | 減速終端 `0 rad/s`（逆転・エネルギー増分 `0 J`）、保持 `0.0075 rad/s`（@1.5 N·m）、超過滑り `10.000496 rad/s`（@3.0 N·m） |
| **PROBE_CHECKPOINT** | 連続実行基準 vs 汚染ロールバック完全一致（120 substep） | **PASS** | 状態 digest・`EventQueue`・`IntegrationParameters`・snapshot バイト列（`13,143 B`）すべて `maxStateDiff = 0` でビット完全一致 |
| **PROBE_IMPLICIT_DRIVE** | 6.2 節陰的結合駆動（M400 `ratio=20`, 60 substep） | **PASS** | 全 60 substep 受理、最大残差 `9.3345e-4 rad/s`（≤ `0.001`）、最大端子電圧 `23.998001 V`（≤ `24 V`）、終端速度 `37.095272 rad/s` |
| **PROBE_CCD_STEP** | 車輪 `0.08 m` 段差通過 & CCD トンネリング防止（負例含む） | **PASS** | 段差通過（`z = -4.234502 m`）、200 m/s 10 mm 壁で CCD 無効は貫通（`z = -5.499999 m`）・有効は阻止（`z = +1.090399 m`） |
| **PROBE_ANGVEL_CLAMP** | Rapier 0.21 角速度ハードクランプ `π/(4·δ)` 実測特性化 | **PASS** | `50 / 100 / 150 rad/s` は相対誤差 `≤ 1e-6` で保存、`200 rad/s` は `188.495407 rad/s` へ内部クランプを検出（`rapierInternalClampDetectedAt200 = true`） |
| **PROBE_WORKER_POOL** | 10.4 節 4-buffer `TransferableBufferPool` 実転送・回収検証 | **PASS** | 8 バイト境界整列（`alignedAnglesOffset = 88`, `snapshotByteLength = 128`）、4 バッファ全デタッチ/返却、枯渇時スキップ、旧 epoch/runId/generation 拒否、例外安全コミットを全検証 |
| **CF01** | 同一 Web Worker 10 回連続実行ビット一致（120 ticks） | **PASS** | 10/10 回 毎 tick 軌跡 SHA-256 および最終 snapshot SHA-256 が完全一致（`unique = 1`） |
| **PERF_P0** | ブラウザ Worker 基礎性能計測 | **PASS** | 代表機体 p50 `0.4 ms` / **p95 `0.5 ms`** / p99 `0.6 ms`、最大 48 剛体 p50 `0.6 ms` / **p95 `0.9 ms`** / p99 `1.4 ms`、snap/restore（小 `299,482 B`）p95 **`0.5 / 0.4 ms`**、（大 `539,628 B`）p95 **`1.1 / 1.1 ms`**、WASM メモリ `3,538,944 B` |

### 2.2 Python 独立参照値クロス検証（`docs/p0/python-reference-values.json` & `tests/physics/oracle/verify_p0_oracle.py`）

- Python 3.11 / NumPy 2.1.3 による独立計算で、PH01（単純半陰的 Euler と TGS-Soft `iters=4/8` の 60/120/240/480 Hz 離散解、一次収束次数 `1.0000`、`g=9.5` 負例 `t=0.3s`: 120Hz `K=1` 離散 `14.183 mm` / 240Hz `K=1` 離散 `13.991 mm` / 240Hz `K=8` TGS-Soft 離散 `13.823 mm` 逸脱）、PH02（L 字・W140 円柱・球・近接固有値の `eigh` 分解、Frobenius 誤差 `≤ 5.35e-16`、$I^{-1}\tau$ 応答）、PH04（12 材質ペアの `sqrt(μa·μb)` 臨界角と静止/滑り加速度）、PH05（等質量・3:1・ゼロ運動量の `e=0.05/1.0` 解析解）、6.2 節（M400/ratio20/W090 8 動作点、4×M400 2kW `λ=1.0` / 1kW `λ=0.849888` 24 回二分法誤差 `7.56e-9`、および `SEC6_2_ANGVEL_CLAMP_188_5` ファントム散逸検算）を生成し、TS/Rapier 実装との一致を確認済み。

### 2.3 Node x64 性能ベースライン・長時間安定性（`docs/p0/perf-baseline.json`）

- **環境:** Node `v18.20.4`, Linux x64, `Intel(R) Xeon(R) 6985P-C` (2 cores), WASM 線形メモリ終端 `5,046,272 B`（`4.81 MiB`）
- **10.3 節予算（120 Hz 実時間 `8.33 ms`, 目標 1 tick p95 ≤ `4.0 ms`）に対する実測:**
  - **代表ローバー（5 剛体 / 11 collider / 4 関節 / 1,760 三角形, 2,400 ticks = 20 秒）:** tick p50 `0.382 ms` / **p95 `0.564 ms`** / p99 `2.704 ms`（mean `0.439 ms`, 実時間比 `19.00x`）、WASM メモリ増分 `0 B`（`1,769,472 B` 固定）、最大アンカー誤差 `0.011 mm`（`1.113e-5 m`）。
  - **最大規模 PH14（48 剛体 / 160 collider / 47 関節 / 1,760 三角形, 14,400 ticks = 120 秒）:** tick p50 `1.115 ms` / **p95 `1.257 ms`** / p99 `1.831 ms`（mean `1.140 ms`, 実時間比 `7.31x`、後半/前半 p95 比 `0.793` で劣化なし）、WASM メモリは前半で `2,752,512 → 3,080,192 B`（`+327,680 B`）へ拡張後は中盤〜終盤増分 `0 B`、最大アンカー誤差 `2.978 mm`、全値有限・貫通なし。20 サイクル世界生成/破棄リーク検査も定常増分 `0 B`（`5,046,272 B` 一定）。
  - **Snapshot / Restore（100 回連続, 再利用 `SerializationPipeline` + `raw.free()` vs レガシー `World.restoreSnapshot()`）:**
    - 代表機体（`299,438 B`）: take p95 **`0.311 ms`**、restore p95 **`0.431 ms`**（p50 `0.247 ms`, p99 `0.626 ms`；レガシー `2.426 ms` から **`82.2%` 改善**、WASM メモリ増分 `0 B` vs レガシー `+196,608 B`）。
    - 最大規模（`522,016 B`）: take p95 **`0.484 ms`**、restore p95 **`0.668 ms`**（p50 `0.472 ms`, p99 `1.537 ms`；WASM メモリ増分 `0 B` vs レガシー `+196,608 B`）、復元後ハンドル再取得・継続実行ビット完全一致。
  - **A/B 交互比較（5 ラウンド × 600 ticks）:** 代表機体・最大規模（最大規模 p95 `1.263 → 1.210 ms`, `4.22%` 改善）ともに全ラウンド `bitExactStateMatch = true`（`maxStateAbsDiff = 0`, `snapshotBytesIdentical = true`）。

---

## 3. Rapier 0.21.0 `188.5 rad/s`（`π / (4·δ)`）角速度ハードクランプ問題と解決方針（H-01）

### 3.1 定量影響（Spec 6.2 モーター契約との衝突）

Rapier 0.21.0 は Rust コア内部の固定定数により、全剛体の角速度を `|ω| ≤ π / (4·δ)` へ無条件ハードクランプする（実行時設定 API なし）。`δ = 1/240 s` では上限 **`188.4956 rad/s`**（実測 `188.495407 rad/s`）となり、仕様 6.2 節の `M200` / `M400`（無負荷回転数 `628.27 rad/s`）において以下の物理的不整合（ファントムエネルギー散逸）が発生する：

| ギア比 (`ratio`) | 理論無負荷角速度 `ω_nl` | `δ = 1/240 s` クランプ上限 | クランプ抵触 | ファントム散逸 `P_sink`（`M200` / `M400`） |
|---|---:|---:|---|---:|
| **`ratio = 1`** | `628.27 rad/s` | `188.4956 rad/s` | **抵触（上限 30.0% で頭打ち）** | **`143.26 W` / `286.51 W`** |
| **`ratio = 3`** | `209.42 rad/s` | `188.4956 rad/s` | **抵触（上限 90.0% で頭打ち）** | **`68.04 W` / `136.07 W`** |
| **`ratio = 5`（60 Hz PH13 時）** | `125.65 rad/s` | `94.2478 rad/s`（`δ = 1/120 s`） | **PH13 60 Hz 収束試験で抵触** | 60 Hz 基準の系統誤差源 |

### 3.2 解決案の比較（精度低下・設計自由度制限を禁止）

| 案 | 内容 | 評価・採否 |
|---|---|---|
| **案 A: サブステップ細分化（`δ ≤ 1/960 s`）** | 内部サブステップを 4 倍（8 substep/tick）に引き上げて `π/(4·δ) ≥ 753.98 rad/s` とする | **不採用** — CPU 負荷が約 4 倍となり、最大規模 PH14（現状 Node p95 `1.257 ms` / Browser `0.9 ms`）＋P2 陰的駆動で 10.3 節 `4 ms` p95 予算を破綻させる |
| **案 B: P2 向けカスタム決定論 `rapier3d` WASM ビルド（推奨・採択方針）** | Apache-2.0 の Rapier Rust ソースから、設定可能な `max_angular_velocity` を公開（またはハードコード `π/(4·δ)` クランプを除去）した同一決定論構成の固定 WASM をビルドし、P2 ruleset で固定する | **推奨・採択方針** — 物理精度・ユーザー設計自由度（`ratio = 1, 3` を含む全ギア比）を一切損なわず、`δ = 1/240 s` の 10.3 節性能予算を維持できる。更新時は `scripts/audit-wasm-determinism.py` で 0 SIMD / 0 Relaxed SIMD / 0 Atomics を再証明する |
| **案 C: カタログのギア比制限（`ratio = 1, 3` 禁止）** | 仕様 4 節の合法ギア比を人為的に削減してクランプを回避する | **却下** — 仕様 0 節・14.5 節「ルール緩和による合格禁止」「設計自由度」に反する |

### 3.3 P0 での確定対策と P2 移行計画

- **P0 実装済み特性化:** ブラウザ/Node ゲート `PROBE_ANGVEL_CLAMP`（50/100/150/200 rad/s 実測）、`RapierPhysicsAdapter` の連続回転アンラップ保護フラグ `unwrapAliasRisk`、および Python 独立オラクル `SEC6_2_ANGVEL_CLAMP_188_5`（ファントム散逸検算）を整備済み。
- **P2 移行ゲート:** P2 駆動実装着手前に案 B（カスタム決定論 `rapier3d` WASM ビルド）を ADR 0002 で固定し、`docs/p0/p1-p2-handoff.md` §3.2.1 記載の再現フィクスチャ・受入基準を全通過させる。

---

## 4. 実測で判明したその他の Rapier 0.21.0 固有仕様・制約（必須設計知識）

1. **TGS-Soft 8 サブステップ積分と `contact_erp` 動的算出（H-04 / M-02）:** 1 回の `world.step(δ)` 内で速度・位置積分が `numSolverIterations = 8` 回に分割され、有効刻みは `δ / 8 = 1/1920 s`。`contact_erp` は `0.037786055356264114`（`30 Hz`）で動的算出される。
2. **二重縮退主慣性 + 回転 `density=0` コライダーの 90° 軸入れ替えバグ:** `nalgebra::SymmetricEigen` により車輪等の二重縮退主慣性（`Ixx, Iyy = Izz`）と回転済み `density=0` コライダーの組合せで `Ixx ↔ Iyy` が入れ替わる現象を `RapierPhysicsAdapter` 内の決定論的タイブレークで恒久回避済み（3 重縮退球は除外）。
3. **`World.restoreSnapshot()` の二重 WASM メモリリークと原子的復元（H-02）:** `World.restoreSnapshot()` を全面禁止し、単一 `SerializationPipeline` 再利用 + `World.fromRaw(raw)` + `raw.free()` + `oldWorld.free()` と、`IntegrationParameters`・`gravity`・カウント・ハンドルのスワップ前原子的検証へ統一（WASM 増分 `0 B`、代表機体 restore p95 `82.2%` 改善）。
4. **`setAdditionalMassProperties` 後の `recomputeMassPropertiesFromColliders()` 必須と `NaN` ガード（H-03）:** `setDensity(0)` 強制＋即時再計算、および Rapier の `NaN` 無言ゼロ化に対するアダプタ入口の事前有限値ガードを実装済み。
5. **`RevoluteImpulseJoint.setLimits()` 必須と `ForceBased` 受動ブレーキ（H-08）:** Rapier 0.21 は `JointData.revolute` の `limits` を無視するため、生成後に `joint.setLimits(min, max)` を必ず呼び出す（修正・回帰テスト済み）。受動ブレーキは高 `factor`（`1e5〜1e6`）固定＋能動切替時 `clearPassiveBrake` 必須。
6. **`TriMeshFlags.FIX_INTERNAL_EDGES`（`144`）の片面制約と円柱リム微小バウンド（H-07）:** 全三角形上向き法線 `Y > 0` を必須検証。材質分割境界の開放エッジでの微小バウンドは P3（PH28）で実車輪・勾配遷移にて最終検証する。
7. **その他（H-05 / H-06 / H-09 / H-10）:** 毎試行前の `clearForcesAndTorques()` 必須、`cylinderX`（+X）→ Rapier `+Y` 右乗算変換、`SdpMatrix3` 共有スクラッチの即時コピー、`f64` 領域での Jacobi 分解（`packages/math`）を固定規約化。

---

## 5. 検証済み環境 vs 未検証環境（Honest Boundary）

| 環境区分 | 対象環境 / ゲート群 | P0 ステータス | 備考 |
|---|---|---|---|
| **検証済み** | Linux x86_64 / Node `v18.20.4`（Vitest `2.1.9` + `vite-plugin-wasm`） | **VERIFIED** | 20/20 Vitest スイート（174 テスト）・14,400 tick 長時間安定性・Python 独立オラクル・WASM 命令監査 全 PASS |
| **検証済み** | Linux x86_64 / Headless Chromium `156.0.0.0`（Web Worker, WebGL なし） | **VERIFIED** | 15/15 必須ゲート PASS（`1,479.6 ms`）、Desktop `1280×800` / Mobile `390×844`・JSON export 確認済み |
| **未検証** | Desktop Firefox / Desktop Safari（WebKit） | **UNVERIFIED / NOT_RUN** | 本環境にブラウザ未導入。正式競技公開前の CF02 必須ゲート |
| **未検証** | `iPad mini 6`（iOS / ARM64 / WebKit） | **UNVERIFIED / NOT_RUN** | 実機環境なし。10.3 節 60 FPS / 30 FPS・10 分耐久・CF02 は P5 実機試験必須 |
| **未検証** | `Android Nothing` 系（ARM64 / Chrome） | **UNVERIFIED / NOT_RUN** | 実機環境なし。同上（未検証端末を合格扱いしない） |
| **未検証** | P1 / P2 / P3 依存ゲート（PH03, PH07–13, PH15–28 本試験, CF02–14 本試験） | **UNVERIFIED / NOT_RUN** | 仕様 14.1 節および `docs/p0/p0-scope-matrix.md` に従い P1〜P5 で順次検証 |
