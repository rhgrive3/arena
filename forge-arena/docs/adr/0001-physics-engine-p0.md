# ADR 0001: P0 物理エンジン採択決定（`@dimforge/rapier3d-deterministic@0.21.0`）

- **Status:** Accepted（P0 ベースライン採択・確定 — 未検証実機/他ブラウザでの CF02 横断検証を正式競技公開条件として留保）
- **Date:** 2026-12-13
- **Spec Reference:** `FORGE_ARENA_design_v1.3.md`（Sections 2, 2.1, 3.1, 5, 6.1, 6.2, 6.3, 9, 10.3, 14.1, 14.2）
- **Evidence Artifacts:**
  - `rulesets/p0-physics-config.json`
  - `docs/p0/deps.lock.json` / `docs/p0/sbom.json`
  - `docs/p0/browser-p0-report.json`（Chromium 156 Web Worker 13/13 ゲート実測）
  - `docs/p0/perf-baseline.json`（Node v18.20.4 x64 性能・長時間安定性・A/B 計測）
  - `docs/p0/python-reference-values.json`（Python 3.11 / NumPy 2.1.3 独立参照値）
  - `docs/p0/adversarial-hazards-r0.md`（R0 WASM バイナリ・ハザード監査）
  - `docs/p0/p0-scope-matrix.md`（P0 検証完了 vs 後続フェーズ分離マトリクス）

---

## 1. Decision（採択決定）

FORGE ARENA の P0 物理エンジンとして **`@dimforge/rapier3d-deterministic@0.21.0`（Apache-2.0）** を採択し、バージョン・WASM バイナリ・物理パラメータを固定する。通常版 `@dimforge/rapier3d` での代用は禁止し、P0 必須ゲート全件通過により、この段階での MuJoCo / Jolt へのエスカレーションは不要と判定した。

### 固定アーティファクト実測メタデータ（`docs/p0/deps.lock.json` / `adversarial-hazards-r0.md`）

| 項目 | 実測値 |
|---|---|
| npm パッケージ | `@dimforge/rapier3d-deterministic@0.21.0` |
| ライセンス | `Apache-2.0`（`LICENSE` 同梱確認済み、推移依存含めコピーレフト 0） |
| WASM ファイル | `node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm` |
| WASM サイズ | Raw `3,105,893 B`（`2.962 MiB`） / Gzip-9 `1,173,111 B`（`1.119 MiB`） / Brotli `855,167 B`（`0.816 MiB`） |
| WASM SHA-256 | `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551` |
| WASM `producers` | `walrus 0.27.2`, `wasm-bindgen 0.2.129 (165586f85)`（`target_features` セクションなし） |
| WASM 命令監査（全 2,939 関数・217 型） | **Relaxed SIMD = 0 / 標準 SIMD = 0 / `v128` = 0 / Atomics (`0xfe`) = 0**、`0xFC` Misc `1,598`（決定的命令のみ）、`f32` `160,577` vs `f64` `1,670` |

### 確定 P0 物理パラメータ（`rulesets/p0-physics-config.json`）

- 外部 tick: `120 Hz`（`dt = 1/120 s`）、内部 substep: `2`（`δ = 1/240 s`、`world.timestep = δ`）
- 重力: `[0, -9.80665, 0]` m/s²、制御: `30 Hz`（4 tick ごと）、整定: `360 ticks`（3 秒）
- ソルバー: `numSolverIterations = 8`, `numInternalPgsIterations = 1`, `maxCcdSubsteps = 2`, `contactNaturalFrequency = 30 Hz`, **`contactErp = 0.037786055356264114`**（TGS-Soft 動的算出実測値）
- 接触: `restitution = 0.05`（`restitutionCombineRule = Average` により実効 `0.05`）、摩擦は各 collider に `sqrt(μ)` + `frictionCombineRule = Multiply`（7 材質固定表）
- 地形 TriMesh: `TriMeshFlags.FIX_INTERNAL_EDGES`（`144`）、反時計回り上向き（`+Y`）巻き順必須

---

## 2. P0 全検証結果サマリ（確定実測値）

### 2.1 Chromium Web Worker ブラウザ E2E ゲート（`docs/p0/browser-p0-report.json`）

- **実行環境:** Headless Chromium 156.0.0.0（Linux x86_64, `hardwareConcurrency = 2`, `webglUsed = false`, WASM 初期化 `84.4 ms`）
- **結果:** **13 / 13 必須ゲート PASS**（総所要 `1,685.4 ms`, Console Error `0`, Page Error `0`, JSON ダウンロード検証済、Desktop `1280×800`・Mobile `390×844` とも水平オーバーフロー `0 px`・最小ボタン高 `44 px` 以上）

| ゲート ID | 検証内容 | 判定 | 主要実測値 |
|---|---|---|---|
| **PH01** | 自由落下・TGS-Soft 1 次収束（60/120/240 Hz）・`g=9.5` 負例 | **PASS** | 240 Hz 離散誤差 `9.17e-7 m`、速度誤差 `5.63e-6 m/s`、収束比 `1.999255` (60→120) / `1.998666` (120→240)、`g=9.5` 負例拒否（速度差 `0.092002 m/s`） |
| **PH02** | 非対角複合剛体の質量・COM・慣性テンソル読戻しと回転応答 | **PASS** | 質量相対誤差 `4.44e-8`、COM 誤差 `2.18e-8 m`、慣性 Frobenius 誤差 `1.28e-7`、回転応答相対誤差 `8.80e-7` |
| **PH04** | 摩擦斜面境界（`μ = 0.722842`, `θ_crit = 35.86° ± 2°`） | **PASS** | 静止側変位 `-0.000011 m`（速度 `0`）、滑り側変位 `0.211409 m`（速度 `0.422427 m/s`、Python 参照 `0.211149 m` / `0.422297 m/s`） |
| **PH05** | 孤立衝突・運動量保存（`e=0.05` / `e=1.0` / ゼロ運動量） | **PASS** | `e=0.05` 実測 `0.05`、`e=1.0` 実測 `1.0`、最大運動量相対誤差 `4.77e-8` |
| **PH06** | ヒンジ / 直動拘束アンカーずれ・限界超過 | **PASS** | ヒンジずれ `0.001026 mm`（上限 `2 mm`）、直動横ずれ `0.000 mm`、限界超過 `0` |
| **PH14** | 最大境界負荷（48 剛体 / 160 collider / 47 関節 + TriMesh + 駆動） | **PASS** | ブラウザ 240 tick 全値有限・発散なし（最大速度 `2.85262 m/s`）。Node 14,400 tick（120 秒）でも全値有限・最大アンカー誤差 `2.941 mm`・貫通なし |
| **PROBE_TRIMESH** | `FIX_INTERNAL_EDGES`（144）継ぎ目ゴースト衝突 | **PASS** | 球 `maxVy = 0 m/s`（無効時 `0.366 m/s`）、円柱 `ΔY = 1.85 mm`（無効時 `7.17 mm`）、材質境界 `3.06 mm` |
| **PROBE_BRAKE** | 受動ブレーキ（`ForceBased`・ゼロ交差防止・保持・滑り） | **PASS** | 減速終端 `0 rad/s`（逆転・エネルギー増分 `0 J`）、保持 `0.0075 rad/s`（@1.5 N·m）、超過滑り `10.000496 rad/s`（@3.0 N·m） |
| **PROBE_CHECKPOINT** | 連続実行基準 vs 汚染ロールバック完全一致（120 substep） | **PASS** | 状態 digest・`EventQueue`・`IntegrationParameters`・snapshot バイト列（`13,143 B`）すべて `maxStateDiff = 0` でビット完全一致 |
| **PROBE_IMPLICIT_DRIVE** | 6.2 節陰的結合駆動（M400 `ratio=20`, 60 substep） | **PASS** | 全 60 substep 受理、最大残差 `9.33e-4 rad/s`（≤ `0.001`）、最大端子電圧 `23.998001 V`（≤ `24 V`）、終端速度 `37.095272 rad/s` |
| **PROBE_CCD_STEP** | 車輪 `0.08 m` 段差通過 & CCD トンネリング防止（負例含む） | **PASS** | 段差通過（`z = -4.234502 m`）、200 m/s 10 mm 壁で CCD 無効は貫通（`z = -5.499999 m`）・有効は阻止（`z = +1.090399 m`） |
| **CF01** | 同一 Web Worker 10 回連続実行ビット一致（120 ticks） | **PASS** | 10/10 回 毎 tick 軌跡 SHA-256 および最終 snapshot SHA-256 が完全一致（unique = `1`） |
| **PERF_P0** | ブラウザ Worker 基礎性能計測 | **PASS** | 代表機体 p50 `0.5 ms` / p95 `0.6 ms` / p99 `1.0 ms`、最大 48 剛体 p95 `1.1 ms`、snap/restore（小）p95 `1.1 / 0.7 ms`、（大）`1.0 / 1.0 ms` |

### 2.2 Python 独立参照値クロス検証（`docs/p0/python-reference-values.json`）

- Python 3.11 / NumPy 2.1.3 による独立計算で、PH01（単純半陰的 Euler と TGS-Soft `iters=4/8` の 60/120/240/480 Hz 離散解、一次収束次数 `1.0000`、`g=9.5` 負例 13.99 mm 逸脱）、PH02（L 字・W140 円柱・球・近接固有値の `eigh` 分解、Frobenius 誤差 `≤ 5.35e-16`、$I^{-1}\tau$ 応答）、PH04（12 材質ペアの `sqrt(μa·μb)` 臨界角と静止/滑り加速度）、PH05（等質量・3:1・ゼロ運動量の `e=0.05/1.0` 解析解）、6.2 節（M400/ratio20/W090 8 動作点と 4×M400 2kW `λ=1.0` / 1kW `λ=0.849888` 24 回二分法誤差 `7.56e-9`）を生成し、TS/Rapier 実装との一致を確認済み。

### 2.3 Node x64 性能ベースライン・長時間安定性（`docs/p0/perf-baseline.json`）

- **環境:** Node v18.20.4, Linux x64, Intel Xeon Platinum 8481C (2 cores), WASM 線形メモリ終端 `5,308,416 B`（`5.06 MiB`）
- **10.3 節予算（120 Hz 実時間 `8.33 ms`, 目標 1 tick p95 ≤ `4.0 ms`）に対する実測:**
  - **代表ローバー（5 剛体 / 11 collider / 4 関節 / 1,760 三角形, 2,400 ticks = 20 秒）:** tick p50 `0.524 ms` / **p95 `0.793 ms`** / p99 `3.119 ms`（実時間比 `13.72x`）、WASM メモリ増分 `0 B`（`1,769,472 B` 固定）、最大アンカー誤差 `0.011 mm`。
  - **最大規模 PH14（48 剛体 / 160 collider / 47 関節 / 1,760 三角形, 14,400 ticks = 120 秒）:** tick p50 `2.723 ms` / **p95 `2.963 ms`** / p99 `3.525 ms`（実時間比 `3.06x`、後半/前半 p95 比 `1.076` で劣化なし）、WASM メモリは前半で `2,752,512 → 4,259,840 B` へ拡張後は中盤〜終盤増分 `0 B`、全値有限・貫通なし。
  - **Snapshot / Restore（100 回連続, 再利用 `SerializationPipeline` + `raw.free()` vs レガシー `World.restoreSnapshot()`）:**
    - 代表機体（`299,438 B`）: take p95 `0.313 ms`、restore p95 **`0.444 ms`**（レガシー `2.400 ms` から **81.5% 改善**、WASM メモリ増分 `0 B` vs レガシー `+196,608 B`）。
    - 最大規模（`522,016 B`）: take p95 `0.540 ms`、restore p95 **`0.643 ms`**（p99 `0.689 ms`、WASM メモリ増分 `0 B`）、復元後ハンドル再取得・継続実行ビット完全一致。
  - **A/B 交互比較（5 ラウンド × 600 ticks）:** 代表機体・最大規模ともに全ラウンド `bitExactStateMatch = true`（`maxStateAbsDiff = 0`, `snapshotBytesIdentical = true`）。

---

## 3. 実測で判明した Rapier 0.21.0 固有仕様・制約（必須設計知識）

P0 監査（R0 / Round 1 / Round 2）および実測により確定した Rapier 0.21.0 固有の挙動・制約を以下に明文化する。

1. **TGS-Soft 8 サブステップ積分と `contact_erp` 動的算出（H-04 / M-02）:**
   - 1 回の `world.step(δ)` 内で速度・位置積分が `numSolverIterations`（`8`）回に分割され、有効積分刻みは `δ_sub = δ / 8 = 1/1920 s` となる。PH01 離散解析式は TGS-Soft 式 `y0 + 0.5·g·t² - 0.5·|g|·t·(δ / numSolverIterations)` を用いる（14.2 節準拠）。
   - `IntegrationParameters.contact_erp` は `dt = 1/240 s`・`contact_natural_frequency = 30 Hz` から動的算出される実測値 **`0.037786055356264114`**（`.d.ts` コメントの `0.2` は旧版記述）。また `get contact_natural_frequency` が存在しないため、アダプタ側で設定値を不変保持する。
2. **暗黙の角速度ハードクランプ `|ω| ≤ π / (4·δ)`（H-01 — CRITICAL）:**
   - Rapier 0.21.0 は Rust 内部定数により全剛体の角速度を `π / (4·δ)` にハードクランプし、設定変更 API が存在しない。`δ = 1/240 s` では上限 **`188.4954 rad/s`** となる。
   - `M200`/`M400` 無負荷角速度 `628.27 rad/s` に対し、**`ratio = 1`（`628.27 rad/s`）および `ratio = 3`（`209.42 rad/s`）が無負荷到達前にクランプされる**（PH13 60 Hz では `ratio = 5` も抵触）。P2 着手前に ① `δ` 細分化、② カスタム WASM ビルドでのクランプ緩和、③ カタログ `ratio` / 許容速度再校正 のいずれかを ADR で正式決定する必要がある。
3. **`World.restoreSnapshot()` の二重 WASM メモリリークと回避策（H-02）:**
   - `World.restoreSnapshot()` は内部で `SerializationPipeline` を毎回生成して `free()` せず、さらに `World.fromRaw(raw)` が `raw.free()` を呼ばない二重リークを持つ。また `oldWorld.free()` 後の旧 JS ラッパーアクセスは `null pointer passed to rust` でクラッシュする。
   - **確定回避策:** `World.restoreSnapshot()` を全面禁止し、単一 `SerializationPipeline` 再利用 + `World.fromRaw(raw)` + `raw.free()` + `oldWorld.free()` + 数値ハンドルからの全ラッパー再取得を `PhysicsAdapter` に固定した（代表機体 WASM 増分 `0 B`・restore p95 `-81.5%` 実証済み）。
4. **`setAdditionalMassProperties` 後の `recomputeMassPropertiesFromColliders()` 必須と `NaN` ガード（H-03 / QA 知見）:**
   - `setAdditionalMassProperties()` だけでは `recomputeMassPropertiesFromColliders()` 呼び出しまで `mass()=0` / `localCom()=0` が返り、`setDensity(0)` を忘れるとデフォルト密度 `1.0 kg/m³` が無言二重計上される。
   - また Rapier は `setLinvel(NaN)` / `addTorque(NaN)` をステップ内で無言ゼロ化する一方、`setTranslation(NaN)` は残留させるため、アダプタ入口での厳格な事前有限値ガードが必須。
5. **`RevoluteImpulseJoint.setLimits()` 必須と `ForceBased` 受動ブレーキのクリープ特性（H-08）:**
   - 関節リミットは `setLimits(min, max)` の明示適用が必須。`ForceBased` + `configureMotorVelocity(0, factor)` + `setMotorMaxForce(maxF)` はゼロ交差・逆加速を起こさない散逸制動だが純粋粘性モデルのため、低 `factor`（10〜100）では坂道クリープが生じる。十分大きな固定 `factor`（例 `1e5〜1e6`）を ruleset で固定し、能動駆動切替時は `factor = 0, maxF = 0` で完全解除する。
6. **`TriMeshFlags.FIX_INTERNAL_EDGES`（`144`）の片面制約と円柱リム微小バウンド（H-07）:**
   - `FIX_INTERNAL_EDGES` は片面判定であり、`-Y` 逆巻き三角形では床を完全貫通するため、地形生成時に全三角形法線 `Y > 0` を必須検査する。
   - 単一 TriMesh 上の球転動は `maxVy = 0 m/s` で完全除去される一方、円柱（車輪）リム接触では `ΔY = 1.85 mm`（無効時 `7.17 mm` から大幅改善）、材質別 collider 分割境界（開放エッジ）では `ΔY = 3.06 mm` の微小バウンドが残るため、P3（PH28）で勾配遷移＋実車輪の実走検証を必須とする。
7. **`maxCcdSubsteps` は CCD 実行ゲート:**
   - 剛体側 `ccdEnabled: true` だけでなく `IntegrationParameters.maxCcdSubsteps ≥ 1`（P0 固定値 `2`）が CCD 実行のゲートとなる。200 m/s・10 mm 壁の負の対照試験で、CCD 無効時貫通（`z = -5.50 m`）・有効時阻止（`z = +1.09 m`）を確認済み。
8. **6.2 節フルスナップショット反復の P1/P2 最適化必要性:**
   - 単発 restore は `0.444〜0.643 ms`（Node）/ `0.7〜1.0 ms`（Chromium Worker）だが、6.2.4 節参照ソルバーが最大規模（`522 KiB`）で 1 substep あたり複数回試行（最悪 105 eval）すると 4 ms p95 予算を大幅に超過する。定常経路での予測初期値 1 発収束（restore 0 回）および WASM 内軽量状態保存の設計が P2 で必須。
9. **その他の確定実装ルール（H-05 / H-06 / H-09 / H-10）:**
   - `addForce()` / `addTorque()` はステップ後も永続累積するため、毎試行前に `resetForces(true)` / `resetTorques(true)` を必須化。
   - `ColliderDesc.cylinder` はローカル `+Y` 軸固定のため、仕様 3.1 節 `+X` 軸へ右乗算 `quatMul(q_part, q_y2x)` で統一変換。
   - 物理コアは `f32`（`f32` 160,577 命令）のため、5 節 Jacobi 分解（`≤ 1e-10`）は `packages/math` の `f64` 領域で完結し、Rapier 読戻しは `≤ 1e-5` で検証する。

---

## 4. 検証済み環境 vs 未検証環境（Honest Boundary）

| 環境区分 | 対象環境 | P0 ステータス | 備考 |
|---|---|---|---|
| **検証済み** | Linux x86_64 / Node v18.20.4（Vitest 2.1.9 + `vite-plugin-wasm`） | **VERIFIED** | 単体・物理・適合・プロパティ・性能（14,400 tick 含む）全 PASS |
| **検証済み** | Linux x86_64 / Headless Chromium 156.0.0.0（Web Worker, WebGL なし） | **VERIFIED** | 13/13 必須ゲート PASS、Desktop `1280×800` / Mobile `390×844`・JSON export 確認済み |
| **未検証** | Desktop Firefox / Desktop Safari（WebKit） | **UNVERIFIED** | 本環境にブラウザ未導入。正式競技公開前の CF02 必須ゲート |
| **未検証** | iPad mini 6（iOS / ARM64 / WebKit） | **UNVERIFIED** | 実機環境なし。10.3 節 60 FPS / 30 FPS・10 分耐久・CF02 は P5 実機試験必須 |
| **未検証** | Android（Nothing 系 / ARM64 / Chrome） | **UNVERIFIED** | 実機環境なし。同上（未検証端末を合格扱いしない） |
