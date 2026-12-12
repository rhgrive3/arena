# ADR-0001: FORGE ARENA P0 物理エンジン選定および `@dimforge/rapier3d-deterministic@0.21.0` 採用決定

- **ステータス**: Accepted（P0 検証完了・Round 2 独立レビュー全 3 系統 GO）
- **決定日**: 2026-12-12
- **対象仕様**: `FORGE_ARENA_design_v1.3.md`（§2.1, §6, §9, §10, §14.2）
- **対象パッケージ**: `@dimforge/rapier3d-deterministic@0.21.0`（Apache-2.0）
- **対象 WASM バイナリ**: `rapier_wasm3d_bg.wasm`（`3,105,893` bytes / SHA-256: `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`）

---

## 1. コンテキストと選定要件

FORGE ARENA は、ブラウザ上（Web Worker）で完結する決定論的 3D ロボット物理シミュレーション基盤である。仕様 v1.3 §2.1 に従い、P0 フェーズでは P1 以降の本体実装（組立器・固定小数点コントローラ・コース生成・スコア評価）に入る前に、物理エンジン選定・数値精度・決定性・性能・WASM 転送サイズ・ブラウザ Web Worker 動作を独立フィクスチャと実ブラウザで実証する必要があった。

主要な必須要件は以下の通りである。

1. **決定性と WASM バイナリ安全性**: 同一環境 10 回再現（CF01）のビット一致、チェックポイント保存・復元（`takeSnapshot` / `restoreSnapshot`）によるビット一致、Relaxed SIMD・Atomics・SharedArrayBuffer 非依存。
2. **剛体・接触・関節精度（§14.2）**: PH01（自由落下・O(dt) 収束）、PH02（複合剛体質量・COM・慣性テンソル相対誤差 ≤ `1e-5` / ゼロ成分 ≤ `1e-8`）、PH04（幾何平均クーロン摩擦斜面 `atan(sqrt(μa·μb)) ± 2°`）、PH05（孤立衝突 `e=0.05` / `e=1.0` 運動量誤差 ≤ `0.01`・静止 ≤ `1e-8`）、PH06（ヒンジ/スライダ ≤ `2mm` / `0.02rad`・20 関節チェーン安定性）、PH14（48 動的剛体・160 機体コライダー・47 可動関節・16 駆動輪の最大規模合成機体と 120 秒 / 14,400 tick 長時間安定性）。
3. **§2.1 追加プローブ**: `TriMeshFlags.FIX_INTERNAL_EDGES` ON/OFF 比較、車輪段差 0.08m 乗り上げ、CCD 高速衝突貫通防止、積み重ね安定性、`ForceBased` モータ/受動ブレーキ（PB01–PB06）、6.2.4 制約付き陰的駆動モデル PoC（CS01–CS04）。
4. **性能・転送サイズ（§10）**: 代表機体 1 外部 tick（2 内部ステップ）p95 ≤ `4.0 ms`（120Hz 予算 `8.33 ms` 内）、初回競技までの WASM 圧縮サイズ ≤ `3 MiB`、WebGL 非依存の Web Worker 実行と 4 バッファ Transferable プール（§10.4）。

---

## 2. 決定

**`@dimforge/rapier3d-deterministic@0.21.0` を FORGE ARENA の正式物理エンジンとして採用し、再利用可能な `PhysicsAdapter`（`packages/physics-rapier`）経由で P1/P2 へ引き継ぐ。**

ただし、実測で特定した Rapier 0.21.0 のアップストリーム仕様・バグ 6 件については、本 ADR に明記されたワークアラウンドを `RapierPhysicsAdapter` 内に常時適用する。

---

## 3. 実測根拠（Desktop Chromium Web Worker / Vitest / Python 独立オラクル）

以下は Round 1 修正後の最新統合コードに対する一次実測値である（実測ファイル: `docs/p0/p0-bench-chromium.json`、実行環境: Linux x86_64 HeadlessChrome `156.0.0.0` / `/usr/bin/chromium` `156.0.8078.114`、WebGL 無効、Web Worker、`secureContext: true`）。

### 3.1 WASM 決定性監査・転送サイズ

| 項目 | 実測値 | 予算 / 基準 | 判定 |
| :--- | :--- | :--- | :--- |
| 監査対象関数数（フル LEB128 デコード） | `2,939` 関数（デコードエラー `0`） | 全関数解析 | PASS |
| SIMD / Relaxed SIMD / Atomic 命令数 | `0` / `0` / `0` | すべて `0` | PASS |
| `v128` ローカル / 型 / グローバル / Shared Memory | `0` / `0` / `0` / `0` | すべて `0` | PASS |
| 許可外インポート | `0`（`performance.now` は `profilerEnabled=false` で無効化） | 決定性非影響 | PASS |
| 生サイズ (`rapier_wasm3d_bg.wasm`) | `3,105,893 B` (`2.96 MiB`) | 参考値 | — |
| gzip-6 / gzip-9 | `1,175,701 B` / `1,173,111 B` (`1.12 MiB`) | ≤ `3.0 MiB` | PASS |
| brotli-11 | `855,167 B` (`0.82 MiB`, 予算比 **29.5%**) | ≤ `3.0 MiB` | PASS |
| コールド WASM 初期化時間（Worker） | `289.8 ms` | 参考計測 | PASS |

### 3.2 物理精度・決定性・追加プローブ（18/18 ブラウザゲート PASS、Python 独立オラクル 42/42 PASS）

| ゲート / プローブ | 主要実測値（Chromium Web Worker） | 基準 | 判定 |
| :--- | :--- | :--- | :--- |
| **PH01** 自由落下 | 離散位置誤差最大 `1.24e-6 m`（480Hz）、速度誤差最大 `5.63e-6 m/s`、O(dt) 傾き `0.9995 / 0.9990 / 1.0064`、`g=9.5` 負例 `13.82 mm` 検出 | ≤ `1 mm` / ≤ `0.001 m/s` / 傾き `1 ± 0.05` | PASS |
| **PH02** 複合剛体・慣性 | L字質量相対誤差 `0`、COM誤差 `2.48e-9 m`、全 6 ケース Frobenius 相対誤差最大 `1.51e-6`、回転 `cylinderX`（`density=0`）`1.34e-6`、歳差保存ドリフト最大 `4.86e-4` | 相対 ≤ `1e-5` / ゼロ ≤ `1e-8` / 歳差 ≤ `5e-3` | PASS |
| **PH04** クーロン摩擦斜面 | 3 材質ペア（`rubber×wet`, `rubber×asphalt`, `polymer×wet`）臨界角誤差 `0.0°`、manifold 摩擦誤差 `1.88e-8`、滑り加速度相対誤差 `8.46e-6`、`Average` 誤設定による `3.05°` ドリフトを負例検出 | `atan(sqrt(μa·μb)) ± 2°` | PASS |
| **PH05** 孤立衝突 | Case A–E 運動量正規化誤差最大 `4.77e-8`、静止誤差 `0`、反発係数 `0.050000` / `1.000000`、弾性 KE 相対誤差 `0`、無摩擦斜め接線速度誤差 `0` | 運動量 ≤ `0.01` / 静止 ≤ `1e-8` / `e` ≤ `0.005` | PASS |
| **PH06** 関節・20 連鎖 | ヒンジアンカー誤差 `6.59e-6 m` / 軸誤差 `0 rad`（両端リミット実接触）、スライダ横ずれ `0 m`、20 関節チェーン（iter=8）最大誤差 `1.52 mm`・エネルギー非増加 | ≤ `2 mm` / ≤ `0.02 rad` / 鎖 ≤ `10 mm` | PASS |
| **TriMesh 内部エッジ** | `FIX_INTERNAL_EDGES` により球 `vy`: `0.313 → 0.0102 m/s`、空中ステップ `157 → 0`、箱滑走距離 `0.56 → 6.50 m`、材質境界別コライダーでゴースト接触なし | 継ぎ目スパイク大幅低減 | PASS |
| **車輪・段差 / CCD / 積載** | W210 トルク加速誤差 `0.076%`、0.08m 段差走破 PASS、CCD 無効時 `z=-3.00m` 貫通→有効時 `z=-0.975m` 阻止、5 段積載 5 秒安定（たわみ `5.85 mm` / `3.79 mm`） | 貫通 0・非発散 | PASS |
| **PB01–PB06 モータ/ブレーキ** | `ForceBased` 上限が N·m（トルク）単位であることを 60–480Hz で確認（相対誤差 `9.77e-5`）、散逸性・ゼロクロス 0・坂道保持・軸受抵抗 `0.01 N·m` 統合確認 | 受動性・単位整合 | PASS |
| **6.2.4 陰的駆動 PoC** | CS01–CS04 全 `550/550` ステップ収束（最大評価 `12`、残差最大 `9.90e-4 rad/s`）、実変位 `dTheta` 物理エネルギー収支誤差最大 `5.67e-6 J`、`min W_gear = 0 J`、CS04 1kW `λ = 0.842` / 2kW `λ = 1.0`、p95 `2.30 ms/substep` | 100% 収束・残差 ≤ `1e-3`・収支 ≤ `1e-4 J` | PASS |
| **Checkpoint 復元 & CF01** | 2 点復元（CCD 前 tick 6 + 定常 tick 60）・未採択 3 試行隔離・接触イベント 5 件＆接触力イベント 518 件完全一致・100 回連続復元 WASM 増分 `0 B`、CF01 10 回×120 tick ビット一致（`031b953028bb…`） | 100% ビット一致・リーク 0 | PASS |

### 3.3 性能・メモリ・同条件 A/B 比較

| 計測項目 | Chromium Web Worker 実測値 | 目標 / 予算 | 判定 |
| :--- | :--- | :--- | :--- |
| 代表小規模ローバ（5 剛体 / 11 コライダー / 4 駆動） | 1 外部 tick: **p50 `0.50 ms` / p95 `0.60 ms` / p99 `0.70 ms`**（RTF `17.13x`） | p95 ≤ `4.0 ms`（8.33 ms 予算内） | PASS |
| PH14 最大規模（48 剛体 / 160 機体コライダー / 47 関節 / 16 駆動） | 1 外部 tick: **p50 `1.80 ms` / p95 `2.00 ms` / p99 `2.30 ms`**（RTF `4.63x`）、最大アンカー誤差 `0.16 mm`、リミット逸脱 **`0.0`**、ウォームアップ後 WASM 増分 `0 B` | 安定・非発散・リミット逸脱 ≤ `0.05` | PASS |
| PH14 長時間安定性（Vitest 120 秒 / 14,400 tick） | 14,400 tick 完走・全状態有限・非発散・WASM 線形メモリリークなし | 14,400 tick 安定 | PASS |
| Checkpoint コスト（小規模 / 最大規模） | 小規模 `201,038 B`（take p95 `1.80 ms` / restore p95 `0.30 ms`）、最大規模 `391,276 B`（take p95 `3.20 ms` / restore p95 `0.70 ms`） | ビット一致・リーク 0 | PASS |
| 同条件 A/B 比較（`useFastRawStep`、`ABBAABBA` 偶数 4 ラウンド） | `stateDigest` ビット完全一致（`ac5c8b2d1966…`）、outer p50 `1.700 ms → 1.700 ms`（`0.0%`）、outer p95 `1.953 ms → 1.900 ms`（`2.69%` 改善、ペア差分中央値 `0.0525 ms`） | ビット完全一致維持 | PASS |

---

## 4. 一次検証で判明した Rapier 0.21.0 の技術的落とし穴と対策

本 P0 検証で発見し、`RapierPhysicsAdapter` に恒久対策を組み込んだ Rapier 0.21.0 固有の挙動は以下の 6 点である。

1. **TGS `small_steps` 内部細分化**: `world.step(dt)` は `numSolverIterations = 8` のとき内部で `h = dt / 8` の半陰的 Euler を 8 回実行する。PH01 の連続解との一次遅れは `0.5 * g * t * (dt / 8)`（60Hz で `0.3065 cm`、実測誤差 `0.5 μm`）に厳密一致する。単一ステップ `0.5 * g * t * dt` を仮定すると誤判定になる。
2. **2 重縮退主慣性 + 回転 `density=0` コライダーの 90° 軸入れ替えバグ（Upstream）**: `nalgebra::SymmetricEigen` が厳密 2 重縮退主慣性（例: 車輪 `[0.03969, 0.02166, 0.02166]`）と回転付き `density=0` コライダー（`Q_Y_TO_X` 円柱等）の組み合わせで `recomputeMassPropertiesFromColliders()` 時に `Ixx ↔ Iyy` を 90° 入れ替える。対策として `breakDoubleDegenerateInertia()` で `tol = 1e-6 * maxComp`, `eps = 2e-6 * maxComp` の決定論的タイブレークを適用（3 重縮退球は除外、第 3 成分との衝突回避ロジック付き）。
3. **`createBody()` 直後の質量読み戻しゼロ問題**: `setAdditionalMassProperties()` 設定直後は `recomputeMassPropertiesFromColliders()` または `step()` を呼ぶまで `mass()` / `effectiveAngularInertia()` が `0` を返す。対策として `createBody()` 内で明示的に `recomputeMassPropertiesFromColliders()` を実行する。
4. **TriMesh 接触での `numSolverContacts() === 0`**: `world.contactPair()` が TriMesh 接触時に `numContacts() > 0` かつ `drainContactForceEvents()` 発火中であっても `numSolverContacts() === 0` を返すケースがある。対策として `getActiveContacts()` に TriMesh ペア限定・距離許容 `1 mm` のフォールバックを実装（非 TriMesh ペアには適用しない）。
5. **`World.restoreSnapshot()` のメモリリークと状態初期化漏れ**: Rapier の標準 `World.restoreSnapshot()` は内部で `SerializationPipeline` と `RawDeserializedWorld` を毎回新規確保し解放しない。対策としてパイプラインを再利用し、旧ワールドと中間オブジェクトを `.free()` するとともに、復元時にトポロジ事前検証、`profilerEnabled = false` 再適用、`eventQueue.clear()`、`FILTER_CONTACT_PAIRS` および `jointStates`（`unwrapAngleRad` / `prevRelQuat` / `limits`）の完全復元を行う。
6. **その他 API 差異**: `SdpMatrix3` はグローバル `scratchBuffer` を共有するため即時コピー必須；`normalizedAllowedLinearError` の WASM 既定値は `0.005` のため明示的に `0.001` を設定；`JointData.revolute` は `limitsEnabled` を無視するため生成後に `joint.setLimits()` を呼び出す必要がある。

---

## 5. 検討した代替案と不採用理由

- **Ammo.js (Bullet WASM)**: C++ 由来で決定論的クロスビルド保証がなく、スナップショット/復元 API が標準提供されないため不採用。
- **Jolt Physics (WASM)**: 高性能だが、JS/TS 向け決定論的スナップショット・チェックポイント復元 API と公式 Apache-2.0 決定論的 npm 配布の成熟度で Rapier 0.21.0 に劣るため P0 では不採用。
- **独自軽量物理エンジン**: 3D 複合剛体・TriMesh 内部エッジ抑制・CCD・20 関節チェーン・48 剛体 160 コライダーを P0〜P2 期間内にゼロから実装するリスクが高すぎるため不採用。

---

## 6. 既知のリスクと P1/P2 への制約

- **クロスブラウザ / 実機未検証**: P0 実測は Linux Desktop Chromium（HeadlessChrome `156.0.0.0`）のみ完了。Desktop Firefox、Desktop WebKit、iOS（iPad mini 6）、Android（Nothing）は `NOT_RUN` であり、CF02（クロスブラウザ決定性）と実機性能は P1〜P3 の実機検証マトリクスで確定する。
- **最大規模での 6.2.4 陰的反復コスト**: 最大規模（48 剛体）の `takeSnapshot` は p95 `3.20 ms`（`restore` `0.70 ms`）であり、毎サブステップ多反復（k ≥ 3）を行うと 120Hz 予算 `8.33 ms` を超過し得る。P2 では小規模〜代表機体で Stage 0/1 早期収束を基本とし、Newton（Stage 2）は剛性が高い特殊条件に限定する設計を維持する。
- **未実装の P1〜P3 機能**: 組立器・固定結合マージ（PH03）、固定小数点コントローラ VM（CF06）、フル `sim-core` 駆動/電源/センサ/スコアリング（PH07–PH28, CF02–CF14）は P0 対象外（`scope: "P0_CORE_ONLY"`）として明示的に分離されている。
