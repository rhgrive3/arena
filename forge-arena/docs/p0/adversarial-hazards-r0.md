# FORGE ARENA P0 事前敵対的監査レポート（Wave 1 / R0）

- **対象パッケージ**: `@dimforge/rapier3d-deterministic@0.21.0`（Apache-2.0）
- **対象 WASM**: `node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm`
  - **SHA-256**: `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`
  - **サイズ**: Raw `3,105,893 B` (`2.962 MiB`) / Gzip-9 `1,173,111 B` (`1.119 MiB`) / Brotli `855,167 B` (`0.816 MiB`)
- **検証環境**: Node v18.20.4 + Vite 5.4.21 + `vite-plugin-wasm` 3.4.1 / Python 3.11.2（WASM バイトコード全関数デコード）
- **準拠仕様**: `FORGE_ARENA_design_v1.3.md`（特に 2.1, 3.1, 4, 5, 6, 9, 10, 14 節）

---

## サマリー（深刻度別一覧）

| ID | 深刻度 | ハザード概要 | 該当仕様節 |
|---|---|---|---|
| **H-01** | **CRITICAL** | Rapier 0.21.0 が全剛体の角速度を `π / (4·dt)` にハードクランプ（`δ=1/240s` で `188.50 rad/s` 上限）。`M200/M400` の `ratio=1` (`628.27 rad/s`)・`ratio=3` (`209.42 rad/s`) が無負荷速度に到達不能 | 4, 6.1, 6.2, PH08, PH09, PH13, PH19, PH25 |
| **H-02** | **CRITICAL** | `World.restoreSnapshot()` の二重 WASM メモリリーク + 旧ラッパーの Use-After-Free + 最大規模（48剛体/160 collider/47関節）での復元コスト爆発（`240.2 KiB`, p95 `5.084 ms`） | 2.1, 6.2.4, 10.1, 10.3, PH14, PH20 |
| **H-03** | **CRITICAL** | `setAdditionalMassProperties()` は `recomputeMassPropertiesFromColliders()` 呼び出しまで `mass()=0` / `localCom()=0` を返す。`setDensity(0)` 忘れでデフォルト密度 `1.0` が二重計上、質量 `0` 剛体は重力無視 | 5 (#5/#6), PH02, PH03 |
| **H-04** | **CRITICAL** | Rapier 0.21.0（TGS-Soft）は `world.step()` 内部で `numSolverIterations` 回のサブステップ積分を行うため、PH01 を単純半陰的 Euler（`0.5·g·t·dt`）と比較すると `9.19〜10.73 mm` 乖離し即不合格 | 6.1, 14.2 (PH01) |
| **H-05** | **CRITICAL** | `rb.addTorque()` / `rb.addForce()` は `world.step()` 後も自動クリアされず次ステップへ永続累積する | 6.2.3, 6.2.4 |
| **H-06** | **HIGH** | WASM 内部は単精度 `f32`（`f32` 160,577 命令 vs `f64` 1,670 命令）。5節 Jacobi（`≤1e-10`）と Rapier 読み戻し（`~2e-8`）の精度境界・`stateDigest` の `-0.0` 正規化に注意 | 5, 9.1, PH01, PH02, PH05 |
| **H-07** | **HIGH** | `TriMeshFlags.FIX_INTERNAL_EDGES` (`144`) は片面（逆巻き `-Y` で床を完全貫通）かつ単一 `TriMesh` 内限定（材質分割境界は開放エッジとなり保護されない） | 2.1, 6.1, 8.2, PH28 |
| **H-08** | **HIGH** | `RevoluteImpulseJoint` の `ForceBased` + `configureMotorVelocity(0, factor)` 受動ブレーキは純粋粘性ダンパ＋上限クランプであり、低 `factor` では坂道クリープが発生（ゼロ交差・逆加速はなし） | 2.1, 6.2.5, PH11, PH19 |
| **H-09** | **HIGH** | `ColliderDesc.cylinder(halfHeight, radius)` はローカル Y 軸固定。仕様 3.1 節 `+X` 軸との変換で四元数乗算順（`q_part * q_y2x`）を誤ると傾斜部品の姿勢・慣性軸が破綻 | 3.1, 5, PH02 |
| **H-10** | **HIGH** | 非互換 ESM-WASM パッケージ構造（`init()` 空実装、`package.json` に `"type":"module"` なし、静的 `.wasm` import）。素の Node で起動不能 | 2, 14.1 |
| **M-01** | **VERIFIED** | WASM バイナリ監査: SIMD `0` 命令 / Relaxed SIMD `0` 命令 / Atomics `0` 命令で 9 節要件を完全クリア。ただし Brotli `0.816 MiB`（3 MiB 予算の 27%） | 9, 10.3 |
| **M-02** | **MEDIUM** | `restoreSnapshot` 後の warm-start・接触・関節はビット完全一致を確認。ただし `IntegrationParameters` に `get contact_natural_frequency` が存在しない | 2.1, 6.1, 9.1 |

---

## 詳細ハザード分析（実測証拠・回避策・検証テスト案）

### H-01 [CRITICAL] Rapier 0.21.0 の暗黙の角速度ハードクランプ `|ω| ≤ π / (4·dt)`

- **該当仕様節**: 4 節（`M200`/`M400` 無負荷 6000 rpm, `ratio ∈ {1,3,5,10,20}`）、6.1 節（`δ=1/240s`）、6.2 節、14.2 節（PH08, PH09, PH13, PH19, PH25）
- **実測証拠**:
  関節・collider 一切なしの自由剛体に対して `setAngvel({x: w0, y: 0, z: 0})` 後に `world.step()` を 1 回実行した結果：
  - `dt = 1/60 s`: `w0 = 50, 80, 100, 150` → すべて **`w1 = 47.1239 rad/s`**（`= π / (4 · 1/60) = 47.123890`）にクランプ
  - `dt = 1/120 s`: `w0 = 100, 150` → すべて **`w1 = 94.2477 rad/s`**（`= π / (4 · 1/120) = 94.247780`）にクランプ
  - `dt = 1/240 s`: `w0 = 150 → 149.9999`, `188 → 188.0002`, **`190 / 210 / 628.27 → 188.495438 rad/s`**（`= π / (4 · 1/240) = 188.495559`）にクランプ
  - `RevoluteImpulseJoint`（`maxForce = 5.0 N·m`）付きで `dt = 1/120, w0 = 100 rad/s` を 1 step 進めると、クランプにより実効トルクが **`-73.40 N·m`**（`maxForce` の 14.7 倍の偽制動）になる。
  - `"maxAngvel" in new RAPIER.IntegrationParameters()` は **`false`**（設定 API なし、Rust 内部定数ハードコード）。
- **再現条件・破壊的影響**:
  - `M200`/`M400` の無負荷角速度は `24 V / 0.0382 N·m/A = 628.27 rad/s`。
  - `δ = 1/240 s`（上限 `188.50 rad/s`）では **`ratio = 1`（`628.27 rad/s`）が 3.33 倍超過、`ratio = 3`（`209.42 rad/s`）も 1.11 倍超過**し、無負荷定常速度に到達できない。
  - PH13 の `60 Hz` 収束比較（`δ = 1/120 s`, 上限 `94.25 rad/s`）では **`ratio = 5`（`125.65 rad/s`）すらクランプに当たる**。
  - 6.2.4 節の陰的結合ソルバーでは、実変位速度 `F_i(z) = g_i·Δθ_i/δ` がクランプで頭打ちになるため、電気則と一致せず巨大な偽散逸・エネルギー非保存・収束失敗を引き起こす。
- **回避策・P0 ADR での必須判断**:
  1. P0 選定 ADR にこの Rapier 0.21.0 のハード制限（`|ω| ≤ π/(4·δ)`）を明記し、**隠蔽・無視を禁止**する。
  2. P2 着手前に以下のいずれかを正式決定してルールセット／エンジンに固定する：
     - (A) 内部サブステップを細分化（例: `δ ≤ 1/960 s` で上限 `753.98 rad/s` だが CPU 負荷 4 倍）
     - (B) `rapier3d` カスタム WASM ビルドで角速度クランプ定数を引き上げ／解除（6.2.4 節の Rust 側拡張方針と合致）
     - (C) 競技カタログ・物理ルール側で `ratio` 範囲または最大許容角速度を再校正（ただし PH09・外力過速度の仕様変更となるため ADR 必須）
- **検証テスト案**:
  - P0 probe に「自由剛体スピンテスト（`w0 = 150, 188, 210, 628.27 rad/s` at `δ = 1/240 s`）」を追加し、クランプ閾値 `π/(4·δ)` を自動計測・レポート出力する。

---

### H-02 [CRITICAL] `World.restoreSnapshot()` の二重 WASM メモリリーク・旧ラッパー無効化・復元コスト

- **該当仕様節**: 2.1 節、6.2.4 節、10.1 節、10.3 節（物理 1 tick p95 ≤ 4 ms）、PH14, PH20
- **実測証拠**:
  1. **Rapier 0.21.0 ソースコードのリーク欠陥**:
     - `pipeline/world.js:107-110`:
       ```js
       static restoreSnapshot(data) {
           let deser = new SerializationPipeline();
           return deser.deserializeAll(data); // deser.free() が一切呼ばれない！
       }
       ```
     - `pipeline/world.js:88-91`: `World.fromRaw(raw)` が `RawDeserializedWorld` の各メンバーを `take*()` した後に `raw.free()` を呼ばない。実測で `World.fromRaw(rawDeser)` 実行後も `rawDeser.__wbg_ptr = 1179712`（非ゼロ）のまま残存し、`FinalizationRegistry` の GC 任せになる。
  2. **旧ラッパーの Use-After-Free**:
     - `oldWorld.free()` 後に旧 `World` から得た `RigidBody` ラッパーの `translation()` を呼ぶと **`Error: null pointer passed to rust`** で例外クラッシュする。数値ハンドル（`body.handle`, `collider.handle`, `joint.handle`）自体は復元後も完全に維持される。
  3. **最大規模合成 fixture（48 動的剛体 / 160 collider / 47 revolute 関節）での実測コスト**:
     - スナップショットサイズ: **`245,977 B` (`240.2 KiB`)**
     - `takeSnapshot()`: p50 = **`0.309 ms`**, p95 = **`1.990 ms`**
     - `deserializeAll()`: p50 = **`1.408 ms`**, p95 = **`5.084 ms`**
     - `world.step()`: p50 = **`2.781 ms`**, p95 = **`4.884 ms`**
     - 6.2.4 節の陰的結合ソルバーが 1 内部 step で 3 試行（外部 tick あたり 6 試行）すると `deserializeAll + step ≈ 25.2 ms/tick`（10.3 節の 4 ms p95 予算の 6.3 倍、120 Hz 実時間 8.33 ms の 3 倍）。
- **回避策**:
  1. `World.restoreSnapshot()` の直接呼び出しを**全面禁止**する。
  2. `PhysicsAdapter` 内に単一の `SerializationPipeline` インスタンスを保持して再利用し、復元時は必ず以下の手順を踏む：
     ```ts
     const raw = this.serializer.raw.deserializeAll(snapshot);
     const nextWorld = RAPIER.World.fromRaw(raw)!;
     raw.free();
     this.world.free();
     this.world = nextWorld;
     // 全キャッシュ済み RigidBody / Collider / ImpulseJoint ラッパーを handle から再取得
     ```
  3. 復元後に旧ラッパー参照を残さないよう、アダプタ内部では**数値ハンドルのみ**をマップ保持し、必要時に `world.getRigidBody(h)` 等で都度取得する。
  4. P2 以降、毎試行の全ワールド `deserializeAll` は障害解析・参照経路に限定し、定常経路では予測初期値による 1 発収束（復元回数 0）や WASM 内状態コピーを優先する。
- **検証テスト案**:
  - 連続 500 回 `takeSnapshot` → 再利用 `serializer` で復元 → `raw.free()` → `oldWorld.free()` を実行し、WASM メモリサイズ・JS ヒープが単調増加しないこと、復元前後でハンドル全件有効・60 step 後の状態がビット完全一致することを検証。

---

### H-03 [CRITICAL] `setAdditionalMassProperties()` の遅延反映と `ColliderDesc.setDensity(0)` の落とし穴

- **該当仕様節**: 5 節 (#5/#6)、14.2 節（PH02, PH03）
- **実測証拠**:
  - **デフォルト密度**: `ColliderDesc.cuboid(0.5, 0.5, 0.5)`（体積 `1.0 m³`）に `setDensity(0)` を忘れると `2.0 kg` 追加質量に対して `rb.mass() = 3.0`（デフォルト密度 = **`1.0 kg/m³`** が無言加算）。
  - **遅延反映（重大トラップ）**:
    - `RigidBodyDesc.dynamic().setAdditionalMassProperties(5.0, {x:0.1,y:0,z:0}, {x:0.2,y:0.3,z:0.4}, {x:0,y:0,z:0,w:1})` で生成直後、`rb.mass()` = **`0`**、`rb.localCom().x` = **`0.0000`**。
    - `setDensity(0)` の collider をアタッチした直後も `rb.mass()` = **`0`**、`rb.localCom().x` = **`0.0000`** のまま。
    - **`rb.recomputeMassPropertiesFromColliders()` を呼んで初めて `rb.mass() = 5`、`rb.localCom().x = 0.1` に更新**される（`rb.setAdditionalMassProperties(...)` を生成後に呼んだ場合も同様に呼び出し直後は `0`、再計算後に `5`）。
  - **質量 0 / 慣性 0 の無言破綻**:
    - `setDensity(0)` のみで `additionalMassProperties` 未設定の動的剛体は `mass = 0` となり、重力下で `world.step()` しても `vy = 0`（**重力が完全に無視される**）。
    - `mass = 2.0, principalAngularInertia = [0, 0, 0]` では `invMass = 0.5` だがトルク `10 N·m` 印加後も `angvel.x = 0`（**回転が完全ロック**）。
- **回避策**:
  - アダプタの動的剛体生成シーケンスを固定する：
    1. `RigidBodyDesc.dynamic().setAdditionalMassProperties(M, com, principalI, qPrincipal)`
    2. 全 collider に必ず `.setDensity(0)` を付与してアタッチ
    3. 全 collider アタッチ直後に必ず `rb.recomputeMassPropertiesFromColliders()` を呼ぶ
    4. 生成直後に `rb.mass() > 0` かつ `principalInertia()` の全成分 `> 0`、さらに設定値との相対誤差 `≤ 1e-5` をアサートする
- **検証テスト案**:
  - `world.step()` を一度も呼ばずに `createBody` + `attachColliders(density=0)` 直後の `mass()`, `localCom()`, `principalInertia()`, `principalInertiaLocalFrame()` を読み戻し、PH02 許容（相対 `≤ 1e-5`）を満たすことを検証。

---

### H-04 [CRITICAL] PH01 自由落下の TGS-Soft 内部サブステップによる解析式差異

- **該当仕様節**: 6.1 節（`numSolverIterations = 8` 候補）、14.2 節（PH01）
- **実測証拠**:
  Rapier 0.21.0 は TGS-Soft ソルバーにより、1 回の `world.step()`（幅 `dt`）内で速度・位置積分を **`numSolverIterations` 回のサブステップ（幅 `δ_sub = dt / numSolverIterations`）** に分割する。`dt = 1/120 s`, `t = 0.3 s` (36 step), `g = -9.80665` での実測（連続解 `y_cont = 1 + 0.5·g·t²`（`= 1 - 0.5·|g|·t²`）との差）：
  - `numSolverIterations = 1`: `12.2584 mm`（理論 `0.5·|g|·t·(dt/1) = 12.2583 mm`、差 `4.80e-8 m`）
  - `numSolverIterations = 2`: `6.1292 mm`（理論 `dt/2 = 6.1292 mm`、差 `9.65e-10 m`）
  - `numSolverIterations = 4`（デフォルト）: `3.0651 mm`（理論 `dt/4 = 3.0646 mm`、差 `4.81e-7 m`）
  - `numSolverIterations = 8`（6.1 節候補）: `1.5331 mm`（理論 `dt/8 = 1.5323 mm`、差 `8.12e-7 m`）
  - 一方、単純半陰的 Euler（`0.5·|g|·t·dt = 12.2583 mm`）と直接比較すると、`numSolverIterations = 4` で `9.193 mm`、`8` で `10.725 mm` 乖離し、PH01 の離散解析解許容 `≤ 1 mm` を満たさず偽不合格となる。
- **回避策**:
  - PH01 の離散解析式に Rapier 0.21.0 の TGS-Soft 積分式 `δ_sub = dt / numSolverIterations`、`y_discrete = y0 + 0.5·g·t² - 0.5·|g|·t·δ_sub` を明示採用する（14.2 節「違う積分器は対応する解析式/収束次数を明示」に完全準拠）。
  - 60 / 120 / 240 Hz（`numSolverIterations` 固定）で `y_cont - y_rapier` が正確に `1/2` ずつ減る一次収束と、負例（`g = -9.5`）の不合格を必ず検証する。
- **検証テスト案**:
  - `numSolverIterations ∈ {1, 4, 8}` × `dt ∈ {1/60, 1/120, 1/240}` のマトリクスで `|y_rapier - y_discrete(dt/nIter)| < 1e-4 m`、`|vy_rapier - g·t| < 1e-4 m/s` を検証。

---

### H-05 [CRITICAL] `addTorque()` / `addForce()` のステップ間永続累積

- **該当仕様節**: 6.2.3 節、6.2.4 節（「前候補や前stepの自前外力・トルクを累積させず当該step分だけ設定」）
- **実測証拠**:
  `I = 1.0`, `dt = 1/240` の剛体に `addTorque({x: 1.0, y: 0, z: 0}, true)` を 1 回だけ呼んで `world.step()` を 2 回実行すると、`step1: ω = 0.004167`, `step2: ω = 0.008333` とトルクが消えずに 2 ステップ目も同量印加された。
- **回避策**:
  - 毎内部 step（および毎試行）の開始時に、外力・トルクを印加する前に全動的剛体に対して必ず `rb.resetForces(true)` と `rb.resetTorques(true)` を実行する。
- **検証テスト案**:
  - 1 ステップ目のみ `applyTorque(1.0)`、2 ステップ目は `applyTorque(0.0)` を呼び、2 ステップ目の角速度増分が `0` であることを検証するユニットテストを追加。

---

### H-06 [HIGH] `f32` 単精度 WASM と `f64` 仕様（5節 Jacobi・PH02・9.1節 `stateDigest`）の境界

- **該当仕様節**: 5 節（Jacobi 相対 Frobenius `≤ 1e-10`）、9.1 節（`stateDigest` f64 IEEE754）、14.2 節（PH01, PH02, PH05）
- **実測証拠**:
  - `rapier_wasm3d_bg.wasm` 全 2,939 関数の命令集計: **`f32` = 160,577 命令** / **`f64` = 1,670 命令**（物理コアは完全 `f32`）。
  - PH02 読み戻し誤差: `mass` 相対誤差 `1.84e-8`, `com.z` 相対誤差 `1.94e-8`, `I.x / I.y` 相対誤差 `7.12e-9 / 7.59e-9`, `q` 内積誤差 `9.44e-9`。
  - `dt = 1/240` も `f32` 丸めにより `0.004166666883975267`（誤差 `+2.17e-10 s`）となる。
  - PH01 速度誤差は `1.57e-6 〜 5.15e-6 m/s`（許容 `0.001 m/s` 内）、PH05 孤立衝突（`e = 0.05` / `1.0`, `v0 = 0.5 / 2.0 / 5.0`）は反発係数・運動量ともに高精度（`pErr ≤ 9.54e-8`, `e_meas = 0.05000 / 1.00000`）。
- **回避策**:
  1. 5 節の対称 3×3 Jacobi 固有値分解・再構成誤差検査（`≤ 1e-10`）は **`packages/math` の `f64` 領域で完結**させ、Rapier 読み戻し検証（PH02）は仕様通り `f32` 許容（相対 `≤ 1e-5`, ゼロ近傍絶対 `≤ 1e-8`）を適用する。
  2. `stateDigest`（9.1 節）に書き込む全 `f64` 値に対して必ず `v === 0 ? 0 : v`（`-0.0 → +0.0` 正規化）と `Number.isFinite(v)` 検査を通す。四元数符号正準化は `stateDigest` 出力直前に実施する。
- **検証テスト案**:
  - 非対角 L 字・軸対称・近接固有値（`1e-12` 差）で `f64` Jacobi（`≤ 1e-10`）と Rapier 読み戻し（`≤ 1e-5`）の二段階テストを実施。`-0.0` 入力時の `stateDigest` 同一性もテスト。

---

### H-07 [HIGH] `TriMeshFlags.FIX_INTERNAL_EDGES` の片面制約と材質分割境界の開放エッジ

- **該当仕様節**: 2.1 節、6.1 節、8.2 節、PH28
- **実測証拠**:
  - `TriMeshFlags.FIX_INTERNAL_EDGES = 144`（`= 128 | 16`、`MERGE_DUPLICATE_VERTICES` を内包）。両面版は `FIX_INTERNAL_EDGES_TWO_SIDED = 656`。
  - 平坦面（50 mm / 250 mm 帯分割）での箱滑走・高荷重（200 N）試験：
    - `flags = 0`（無効）: **致命的なゴースト衝突**（`max|vy| = 1.026 m/s`, `max|wx| = 4.55 rad/s`, 高荷重で法線傾き `1.000`, `vz` が `-4.0 → +0.568 m/s` へ反転停止）。
    - `FIX_INTERNAL_EDGES`（正しい +Y 巻き順）: 内部エッジ衝突を除去（`max|vy| = 0.00010 m/s`, 高荷重 `intTilt = 0.000`, `finalVz = -4.0000`）。
    - `FIX_INTERNAL_EDGES`（誤った -Y 逆巻き）: **箱が床を完全に突き抜けて落下**（`y = -2.665 m`, `max|vy| = 7.355 m/s`）。
    - 材質境界（`z = -1.0 / -2.0`）で 2 つの別 `TriMesh` collider に分割した場合: 共有境界エッジは各 collider 内で隣接三角形を持たない開放エッジとなり `FIX_INTERNAL_EDGES` の保護対象外。平坦面でも箱のピッチ揺動が 4.7 倍（`max|wx| = 0.00113` vs `0.00024 rad/s`）、高荷重鉛直速度揺動が 1.8 倍（`0.00043` vs `0.00024 m/s`）に増加。
- **回避策**:
  1. 地形 `TriMesh` は必ず **`TriMeshFlags.FIX_INTERNAL_EDGES`** を有効化し、生成時に全三角形の法線 Y 成分 `> 0`（反時計回り上向き巻き順）をアサートする。
  2. 材質境界を別 collider に分ける場合は、P0/PH28 で**勾配遷移（s=4/10/14/20m）＋高荷重＋車輪（W090/W210）**の継ぎ目ゴースト衝突を必ず実測する。許容を超える場合は単一 `TriMesh` + `PhysicsHooks.modifySolverContact` による三角形別摩擦適用（または `FIX_INTERNAL_EDGES` 維持策）へ切り替える。
- **検証テスト案**:
  - 巻き順チェック（全三角形 `cross.y > 0`）＋平坦/勾配遷移の材質継ぎ目通過で `|vy|` スパイク・法線傾き・速度低下を `single` vs `split` で比較する PH28 probe。

---

### H-08 [HIGH] `RevoluteImpulseJoint` `ForceBased` モーターによる受動ブレーキのクリープ特性

- **該当仕様節**: 2.1 節、6.2.5 節、PH11, PH19
- **実測証拠**:
  - `configureMotorModel(MotorModel.ForceBased)` + `configureMotorVelocity(0, factor)` + `setMotorMaxForce(maxF)` の動作式は実質 `τ = clamp(-factor * ω, -maxF, +maxF)`（ソルバー内陰的クランプ）。
  - ゼロ交差試験（`ω0 = 0.01 rad/s`, `factor = 1000`, `maxF = 5.0`）: `ω1 = 0.000000`（**逆向き加速・正の仕事なし**、散逸性 OK）。
  - 呼び出し順序: `setMotorMaxForce` を `configureMotorVelocity` の前に呼んでも `maxF` は上書きされず保持される。
  - **坂道保持（定常外力トルク `3.0 N·m ≤ maxF = 5.0 N·m`、1 秒間）でのクリープ実測**:
    - `factor = 10` → 定常滑落 `ω = 0.300 rad/s`（1 秒で `0.297 rad` 変位）
    - `factor = 100` → `ω = 0.030 rad/s`（`0.030 rad` 変位）
    - `factor = 1000` → `ω = 0.003 rad/s`（`0.003 rad` 変位）
    - `factor = 1e6` → `ω = 3.0e-6 rad/s`（`3.0e-6 rad` 変位、事実上完全保持）
- **回避策**:
  - 受動ブレーキの `factor`（粘性ゲイン）を小さい値（例: `10` や `100`）にすると 18.4° 坂道で明確に滑落する。`factor = 1e5 〜 1e6` のような十分大きな定数を ruleset に固定し、高剛性でも f32 ソルバー発散やエネルギー増加が起きないことを PH11/PH19 で検証する。
  - 駆動解除時（能動駆動へ切替時）は必ず `configureMotorVelocity(0, 0)` かつ `setMotorMaxForce(0)` で受動ブレーキ拘束を完全無効化し、自前トルクと二重適用しない（6.2.3 節）。
- **検証テスト案**:
  - PH11/PH19 probe で ①低速ゼロ停止（逆加速なし）、②18.4° 相当トルク保持（1 秒ドリフト `< 1e-4 rad`）、③高速（`ω = 100 rad/s`, `δ = 1/240`）で実効制動トルクが `maxF` に一致することを検証。

---

### H-09 [HIGH] `ColliderDesc.cylinder(halfHeight, radius)` のローカル Y 軸と仕様 `+X` 軸の変換罠

- **該当仕様節**: 3.1 節（wheel/cylinder ローカル軸は `+X` 統一）、5 節、PH02
- **実測証拠**:
  - 無回転 `ColliderDesc.cylinder(0.055, 0.21)`（W210 相当）の主慣性は `I = (0.018339, 0.033604, 0.018339)` で、最大慣性 `0.5·m·r²` が **Y 軸** に来る。
- **回避策**:
  - `+Y` → `+X` 変換四元数 `q_y2x = { x: 0, y: 0, z: -Math.SQRT1_2, w: Math.SQRT1_2 }`（Z 軸回り `-90°`）をアダプタ内の一箇所に定義する。
  - 部品のローカル姿勢 `q_part` と合成する際は必ず **`q_collider = quatMul(q_part, q_y2x)`**（右から掛ける）とする。左から掛けると部品が傾いている場合に軸方向が誤る。
  - 慣性は 5 節通り `f64` で `+X` 軸円柱式から算出して `setAdditionalMassProperties` で明示設定し、collider は `setDensity(0)` とする（H-03 参照）。
- **検証テスト案**:
  - 任意姿勢（例: Y 軸 180° 回転の左輪、さらに Z 軸 30° 傾斜のキャンバー輪）の cylinder collider について、collider のローカル Y 軸を世界空間へ変換したベクトルが部品のローカル `+X` 軸（世界空間）と一致することをテストする。

---

### H-10 [HIGH] `@dimforge/rapier3d-deterministic@0.21.0` の ESM-WASM パッケージ構造トラップ

- **該当仕様節**: 2 節、14.1 節
- **実測証拠**:
  - `node_modules/@dimforge/rapier3d-deterministic/init.js` は空（`export {};`）。`await RAPIER.init()` は存在しない。
  - `package.json` に `"type": "module"` がなく、`rapier.js` が拡張子なし ESM import（`import * as RAPIER from "./exports"`）を、`rapier_wasm3d.js` が静的 WASM import（`import * as wasm from "./rapier_wasm3d_bg.wasm"`）を行うため、素の `node` 実行は `SyntaxError` で失敗する。
- **回避策**:
  - すべてのテスト（Vitest）・アプリ（Vite）・Web Worker で `vite-plugin-wasm` を有効化し、`resolve.alias` で `@dimforge/rapier3d-deterministic` を `rapier.js` へ向け、Vitest では `server.deps.inline: ['@dimforge/rapier3d-deterministic']` を維持する。
  - ブラウザ Worker ビルド（Vite `worker.plugins`）にも `vite-plugin-wasm` を忘れずに登録すること（メインスレッド側 `plugins` だけだと Worker ビルドで `.wasm` import が失敗する）。

---

### M-01 [VERIFIED CLEAN] WASM バイナリの決定性命令監査・サイズ監査

- **該当仕様節**: 9 節（Relaxed SIMD・fast-math・非決定的並列演算の禁止）、10.3 節（初回競技 3 MiB 圧縮予算）
- **実測証拠**:
  - `rapier_wasm3d_bg.wasm`（2,939 関数、パース異常 0）の全命令デコード結果：
    - `0xFD`（通常 SIMD）: **`0` 命令**
    - `0xFD >= 0x100`（Relaxed SIMD）: **`0` 命令**
    - `0xFE`（Threads / Atomics）: **`0` 命令**
    - `0xFC`（Misc）: `1,598` 命令（`memory.copy` 1,025 / `memory.fill` 389 / `trunc_sat` 184 のみ、すべて決定的）
  - 圧縮サイズ: Gzip-9 `1.119 MiB` / Brotli `0.816 MiB`。初回競技 3 MiB 予算に対して単体で 27〜37% を占めるため、Three.js の tree-shaking と遅延ロードが必須。
- **継続対策**:
  - Rapier バージョン固定（`0.21.0`）および SHA-256 照合（`4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`）を `deps.lock.json` に記録し、将来の更新時は必ず同バイナリ検査を再実行する。

---

### M-02 [MEDIUM] `restoreSnapshot` の完全性と `IntegrationParameters` API 非対称性

- **該当仕様節**: 2.1 節、6.1 節、9.1 節
- **実測証拠**:
  - `takeSnapshot()` → `deserializeAll()` 後に `dt`, `numSolverIterations`, `numInternalPgsIterations`, `maxCcdSubsteps`, `normalizedAllowedLinearError` の全保持、全ハンドル維持、接触・関節・warm-start 込みでの 60 step 後**ビット完全一致**を確認。
  - ただし `IntegrationParameters` には `set contact_natural_frequency(value)` が存在する一方で **`get contact_natural_frequency` が存在しない**（getter は `get contact_erp` のみ）。
- **回避策**:
  - ruleset 記録および診断ダンプ用に、`PhysicsAdapter` 側で設定した `IntegrationParameters` 値（特に `contact_natural_frequency`）を不変オブジェクトとして保持すること。
