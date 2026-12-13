# FORGE ARENA P1 Round 1 ゼロベース独立敵対的レビュー

- **担当**: Agent 10（辛口独立敵対的レビュアー・原則非実装）
- **対象リポジトリ**: `/working_dir/c_972b5d75548a56db/worktree-p1/forge-arena`
- **基準仕様**: `FORGE_ARENA_design_v1.3.md`（1.1, 3, 4, 5, 6.3, 7, 8.1, 9, 9.1, 10.4, 12, 13, 14.1–14.6）
- **参照契約**: `docs/p0/state-layout-p0.json`, `docs/p1/adversarial-hazards-p1.md`
- **比較ベース**: `git diff c975ae6e011e4a1c188004b6daeae940497e786e`
- **監査方式**: P1全ソースコード・テスト・フィクスチャ・P0差分の全件精読 + Python 3 独立検算（数値反例・4096点三角関数テーブル照合）。なお本ワークツリーに `node_modules` が未配置のため `tsc`/`vitest`/`e2e` の再実行は未実施（`R1-11` に計上）。

---

## 1. 総合判定・100点採点ルーブリック

**総合判定: 不合格（NO-GO） — 必須ゲート違反 1件（`R1-01` CRITICAL、相殺禁止）**  
**総合スコア: 62 / 100 点**

| 評価項目 | 配点 | 減点 | 得点 | 主な減点要因 |
|---|---:|---:|---:|---|
| 1. 仕様網羅 / 入力・catalog | 25 | -8 | **17** | `R1-05` (-3), `R1-06` (-3), `R1-10` (-2) |
| 2. 組立・工学・数値 | 25 | -9 | **16** | `R1-03` (-4), `R1-04` (-3), `R1-07` (-2) |
| 3. VM意味論・決定性 | 25 | -13 | **12** | `R1-01` (-8 / **必須ゲート不合格**), `R1-02` (-5) |
| 4. ブラウザ・性能・資源 | 15 | -4 | **11** | `R1-08` (-3), `R1-12` (-1) |
| 5. 保守性・再現性・patch品質 | 10 | -4 | **6** | `R1-09` (-3), `R1-11` (-1) |
| **合計** | **100** | **-38** | **62** | **CRITICAL 1 / HIGH 3 / MEDIUM 6 / LOW 2** |

### 必須ゲート判定一覧

| 必須ゲート | 判定 | 根拠 |
|---|---|---|
| P0契約・非破壊性（Tag 4 `stateDigest` バイナリ契約含む） | **FAIL** | `R1-01`（`state-codec.ts` が `docs/p0/state-layout-p0.json` の凍結 Tag 4 スキーマと完全非互換） |
| 新規外部 npm 依存ゼロ・P0既存ファイル影響最小性 | **PASS** | `package-lock.json` に新規外部依存 0件。P0変更は11ファイル（+256/-7行）の配線追加のみ |
| VM固定小数点算術・奇周期三角関数テーブル整合 | **PASS (条件付)** | `SIN_TABLE_4096` 全4096点が Python 55桁オラクルとビット一致、奇周期 `6,283,185` の有理インデックス実装は正確。ただし `R1-02`（`constRawTokens` 破棄）の解消が必須 |
| 決定性コアのブラウザ非依存性（JS超越関数禁止） | **FAIL** | `R1-04`（`packages/assembly` 内に `Math.sin`/`Math.cos`/`Math.acos`/`Math.asin` 残存） |

---

## 2. 確認済み強み（過大指摘を避けるための事実確認）

1. **P0非破壊・新規外部依存ゼロ**: `git diff c975ae6e011e4a1c188004b6daeae940497e786e` で確認した変更は 11 ファイル（+256 / -7行）のみで、`package-lock.json` に外部パッケージ追加はない。
2. **4096点三角関数テーブルと奇周期シフト（SC-03解消）**: Python 55桁オラクル（`tests/python/verify_p1_oracle.py`）と `packages/controller-vm/src/trig-table.ts` の `SIN_TABLE_4096` 全4096エントリが 100% ビット一致。`fixedCos` も `(u * 4096n + 1024n * 6283185n) % (4096n * 6283185n)` の厳密有理インデックスで奇周期 `6,283,185` を正しく処理している。
3. **VM基本演算と `time` 命令**: Spec 7節の `timeは整数tick*S`、`roundDiv`（half-away-from-zero・`10^24` 中間値）、Euclid `mod`、最近接整数 `sqrt`、無電源時挙動は正確に実装されている。
4. **ばね6-DOF有効質量の保守上界**: `packages/assembly/src/spring-stability.ts` は Spec 6.3 の「回転項は最大逆主慣性×最大レバー長²で上界化可」に準拠しており、プリズマティック関節では両剛体ローカル座標でのレバー長 `||rA||`, `||rB||` がストローク全域で不変であるため数理的に健全。
5. **Bounded JSON & JCS 基本構造**: 512 KiB / 深さ32 / ノード20,000 / 重複キー / BOM / UTF-8 / 数値トークン64文字・`|exp|<=100` および RFC 8785 UTF-16 コード単位ソートは丁寧に実装されている。

---

## 3. 指摘一覧（全12件）

### `R1-01` [CRITICAL] Tag 4 (`controller_vm`) バイナリレイアウトが P0凍結契約 `state-layout-p0.json` と完全非互換（およびデコーダ境界未検証割当）
- **箇所**: `packages/controller-vm/src/state-codec.ts:8-18, 84-120, 143-195`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 9.1節、`docs/p0/state-layout-p0.json:115-129`（`status: "FROZEN_P0_SCHEMA"`）
- **問題と反例**:
  1. P0で凍結され `rulesetHash` 計算対象にも含まれる `docs/p0/state-layout-p0.json` は、Tag 4 (`controller_vm`) の payload を以下と定義している（空状態 = **16 bytes**）:
     - `registers`: `u32 count` + `i64[count]`（8B/要素）
     - `outputLatches`: `u32 count` + `f64[count]`（8B/要素）
     - `diagFlags`: `u32`（4B）
     - `cumulativeDiagCount`: `u32`（4B、単一カウンタ）
  2. これに対し `state-codec.ts` は以下を出力しており（空状態 = **28 bytes**）、P0凍結レイアウトと完全に非互換である:
     - `registers`: `u32 count` + `i64[count]`
     - `actuatorOutputs`: `u32 actCount` + `(i64 drive, i64 brake)[actCount]`（16B/要素、`f64` ではなく `i64` ペア）
     - `lastTickDiagFlags`: `u32`（4B）
     - `cumulativeDiagCounts`: `4 × u32`（`divZero`, `modDomain`, `sqrtDomain`, `saturated` = 16B）
  3. しかも `state-layout-p1.json` の追加や P0 契約変更の ADR も存在せず、P2 `sim-core` 統合時に `stateDigest` が即破綻する。
  4. さらに `decodeVmStateSection` (`state-codec.ts:160-179`) は `regCount` と `actCount` から算出される必要バイト長を `payloadLen` と照合する前に `new BigInt64Array(regCount)` やループを実行するため、細工された 34 バイト入力（例: `regCount = 0xFFFFFFFF`）で巨大配列確保による OOM / RangeError を引き起こす。
- **減点**: -8点（VM意味論・決定性）＋ **必須ゲート不合格**
- **根本修正方針**:
  - Tag 4 を `state-layout-p0.json` に完全準拠させるか、drive/brake ペアおよび4種カウンタを正式採用する場合は P0 ファイルを改変せず `docs/p1/state-layout-p1.json` を正式発行・ADR記録し、P2 `stateDigest` ビルダーとの単一契約を明文化する。
  - `decodeVmStateSection` では `regCount <= 128`, `actCount <= 32` および厳密長一致を配列確保前に検証する。

---

### `R1-02` [HIGH] `validateAndAssembleMachine` が `constRawTokens` を破棄し、VM 実行時の `const` 命令が IEEE-754 float64 経由で劣化
- **箇所**: `packages/assembly/src/assemble.ts:396-410, 742-780`, `apps/web-worker/src/p1-validate-handler.ts:621-624`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 7節（「JSON定数は元の十進トークンを厳密に読み、指数表記も整数比へ変換してhalf-away-from-zero、範囲外は飽和」）
- **問題と反例**:
  - `packages/protocol/src/schema-validator.ts` は `const` 命令の元十進トークンを `constRawTokens` としてせっかく抽出しているが、`assemble.ts` が `schemaRes.constRawTokens` を捨てて `MachineIR` にも `ValidateAndAssembleResult` にも載せない。
  - そのため `p1-validate-handler.ts:621-624`（`validateAndProbeVm`）および将来の P2 実行系は `normalized.controller.program` の float64 `value: number` しか受け取れず、JSON の元十進トークンではなく float64 変換後の値で VM が初期化される。
  - **再現反例**: `{"op":"const","d":0,"value":100000.0000005}` は厳密十進トークンなら half-away-from-zero で `100_000_000_001n` となるべきだが、IEEE-754 float64 経由だと `100000.00000049999658...` に丸められ `100_000_000_000n` に1 ULP劣化する。
- **減点**: -5点（VM意味論・決定性）
- **根本修正方針**: `MachineIR.controller.program`（または専用のコンパイル済み定数テーブル）に各 `const` 命令の `rawToken: string` または `parseDecimalToFixed(rawToken)` 済みの厳密固定小数点値を保持し、`ControllerVm` が float64 ではなく厳密トークンから直接初期化されるよう配線する。

---

### `R1-03` [HIGH] `collision-exclusion.ts` の軸方向分離面判定が `-0.5mm` の重なりを許容し、可動範囲で貫通するヒンジペアを過剰除外
- **箇所**: `packages/assembly/src/collision-exclusion.ts:230-231`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 5節#7（「可動範囲全体で非交差であることが幾何的に保証できる場合のみ」）
- **問題と反例**:
  - `evaluateHingePairExclusion` は `if (axialGap >= -MAX_ALLOWED_PENETRATION_M - 1e-12)`（`-0.0005 m`）で即座に `excluded: true` を返す。
  - 軸方向投影が `0.5 mm` 重なっている2部品は分離平面が存在しないため、ヒンジ回転に伴い半径方向に重なった領域が丸ごと貫通する。
  - **再現反例**: `+X` 軸ヒンジで Part A（`X∈[-0.10, 0.0002], Y∈[0, 0.2], Z∈[-0.02, 0.02]`）と Part B（`X∈[-0.0002, 0.10], Y∈[-0.2, 0], Z∈[-0.02, 0.02]`）は初期姿勢で非干渉だが `axialGap = -0.0004 m >= -0.0005 m`。本実装は軸方向分離と誤認して衝突除外し、`180°` 回転時の全面貫通を放置する。
- **減点**: -4点（組立・工学・数値）
- **根本修正方針**: 軸方向分離面ファストパスの条件を `axialGap >= -1e-9`（純粋接面・非負ギャップ）に厳格化し、負の `axialGap` では必ず回転掃引サンプリング判定へ進ませる。

---

### `R1-04` [HIGH] `packages/assembly` の決定性コアでブラウザ依存の `Math.sin`/`Math.cos`/`Math.acos`/`Math.asin` を使用
- **箇所**:
  - `packages/assembly/src/interference.ts:155-156`（`FIBONACCI_SPHERE_DIRS` 初期化）
  - `packages/assembly/src/collision-exclusion.ts:100-101, 254, 264`（回転サンプリング四元数と安全余裕）
  - `packages/assembly/src/s1-unit.ts:275, 277`（`Math.acos` + `Math.sin` による軸ずれレバー計算）
- **根拠**: `FORGE_ARENA_design_v1.3.md` 9節（「JSのMath.sin/cos等を使った初期化はブラウザ間の厳密一致を保証しない [R01]。…必要な正規化・幾何算術は同じ固定WASM/共通ルーチンを使用。描画だけのsin/cosは可」）
- **問題と反例**: V8 / SpiderMonkey / JavaScriptCore 間で `Math.sin`/`cos`/`acos`/`asin` の末尾ビットが異なることは既知であり、干渉境界や衝突除外マスクの判定結果がブラウザ間で分岐するリスクを残している。
- **減点**: -3点（組立・工学・数値）
- **根本修正方針**:
  1. `s1-unit.ts:275-277` は `2 * Math.sin(0.5 * Math.acos(axisDot))` を代数的に完全等価な `Math.sqrt(Math.max(0, 2 * (1 - axisDot)))` に置換（超越関数ゼロ）。
  2. `interference.ts` の64点球面方向は事前生成した正準リテラル定数テーブルとして格納。
  3. `collision-exclusion.ts` の回転角度生成は固定三角関数テーブル（または決定論的多項式/有理近似）へ統一。

---

### `R1-05` [MEDIUM] 構造部品コスト・ばねコストの `Math.ceil` に IEEE-754 浮動小数点誤差による +1 cr 過剰課金バグ
- **箇所**: `packages/catalog/src/geometry.ts:205`, `packages/catalog/src/catalog-data.ts:480`, `packages/assembly/src/mass-inertia.ts:108`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 4節（`ceil(mass * pricePerKg)`, `ceil(0.002*k + 0.02*c)`）
- **問題と検証済み反例（Python 3 検算済）**:
  - **構造部品**: AL6061 box `[0.1, 0.1, 0.5]` の厳密コストは `0.1 × 0.1 × 0.5 × 2700 × 8 = 108` cr だが、float64 演算結果が `108.00000000000001` となり `Math.ceil` が **109 cr** を返す。
  - **ばね**: `k = 100, c = 140` の厳密コストは `0.002 × 100 + 0.02 × 140 = 3` cr だが、float64 演算結果が `3.0000000000000004` となり `Math.ceil` が **4 cr** を返す。
- **減点**: -3点（仕様網羅/入力・catalog）
- **根本修正方針**: ばねコストは厳密整数/有理式（例: 整数化スケール演算）で算出し、構造部品コストも浮動小数点誤差で整数境界を超えない有理十進演算または明示的丸め規約を適用する。また `mass-inertia.ts:96-109` の重複実装を削除して `@forge-arena/catalog` に統一する。

---

### `R1-06` [MEDIUM] `mass-inertia.ts` の `ASSEMBLY_LIMITS` ハードコードによるカスタム ruleset 無視・重複エラー発行、および `assemble.ts` の診断コード潰し
- **箇所**: `packages/assembly/src/mass-inertia.ts:500, 610, 637, 706, 732`, `packages/assembly/src/assemble.ts:120-172, 633-736`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 8.1節, 12節
- **問題と反例**:
  1. `computeMassAndInertia` が `ASSEMBLY_LIMITS`（50 kg, 1.5×1.2×1.8 m, 1.75 m）をハードコードしてエラーを追加する一方、`assemble.ts` Stage 12 でも `ruleset` の上限を再チェックするため、上限超過時に同一原因のエラーが重複出力され、さらに `options.ruleset` で上限を変更しても無視される。
  2. `assemble.ts:120-172`（`mapProtocolCodeToAssemblyCode`）が `protocol` 層の詳細な Spec 12 診断コード（`JSON_SIZE_LIMIT`, `JSON_UTF8_INVALID`, `JSON_BOM_FORBIDDEN`, `JSON_DEPTH_LIMIT`, `JSON_NODE_LIMIT`, `UNKNOWN_KEY`, `ID_INVALID`, `QUAT_INVALID`, `NON_FINITE_NUMBER`, `BATTERY_REQUIRED`, `COMPUTER_REQUIRED`, `PART_LIMIT`, `BODY_LIMIT`, `COLLIDER_LIMIT`, `JOINT_LIMIT`, `ACTUATOR_LIMIT`, `SENSOR_LIMIT` 等）を汎用 `SCHEMA_INVALID` / `DIMENSION_RANGE` へ潰している。
- **減点**: -3点（仕様網羅/入力・catalog）
- **根本修正方針**: `computeMassAndInertia` に `ruleset` を渡して上限チェックを1箇所に一本化し、`AssemblyErrorCode` を拡張して `protocol` 層の厳密エラーコードをそのまま透過させる。

---

### `R1-07` [MEDIUM] S1 サーフェスアンカー許容差の二重定義（`1e-6 m` vs `0.5 mm`）と `+X` 軸クォータニオン生成の重複不整合
- **箇所**: `packages/assembly/src/joints-anchors.ts:431` (`ANCHOR_SHAPE_TOL_M = 1e-6`), `packages/assembly/src/s1-unit.ts:40, 333` (`S1_SURFACE_ANCHOR_TOL_M = 0.0005`), `packages/assembly/src/s1-unit.ts:351` vs `packages/assembly/src/mass-inertia.ts:329`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 3.2節, 5節
- **問題と反例**:
  - `assemble.ts` Stage 6 (`joints-anchors.ts`) が S1 アンカーを `1e-6 m` で先に拒否するため、Stage 7 (`s1-unit.ts`) の `0.5 mm` 許容が到達不能なデッドコードになっている。
  - `quatFromXAxis` (`s1-unit.ts:351`) と `quatFromXAxisToDir` (`mass-inertia.ts:329`) が別アルゴリズムで重複実装されており、同一 S1 軸に対して異なるロール角の四元数を生成し得る。
- **減点**: -2点（組立・工学・数値）
- **根本修正方針**: S1 アンカー許容差の正本を1箇所・1定数に統一し、軸整列クォータニオン生成も単一ヘルパーへ集約する。

---

### `R1-08` [MEDIUM] `apps/web/src/main.ts` の `__FORGE_P1_API__.validate` が Worker の `error` 応答を無視し 10秒タイムアウトまでハング
- **箇所**: `apps/web/src/main.ts:285-295, 468-497`, `apps/web-worker/src/worker.ts:182-195`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 10.4節（runId/epoch 競合・安全なキャンセルとエラー伝搬）
- **問題と反例**:
  - `worker.ts` は `bench` と `validate` で `activeRunId` を共有し、競合時に `{ type: 'error', code: 'RUN_ALREADY_ACTIVE', runId }` を返す。
  - しかし `main.ts:285-295` の `case 'error'` は `pendingValidations` を解決しないため、`__FORGE_P1_API__.validate()` は Worker の即時エラーを無視して 10秒タイムアウトまでハングし、`TIMEOUT` として誤報告する。
  - また `tests/e2e/run-browser-p1.mjs:273-324` の VM プローブは Worker ではなくメインスレッドで同期実行されている。
- **減点**: -3点（ブラウザ・性能・資源）
- **根本修正方針**: `main.ts` の `case 'error'` で該当 `runId` の `pendingValidations` を即座に解決しエラー内容を返す。E2E の VM プローブも実 Worker 経由の検証へ拡張する。

---

### `R1-09` [MEDIUM] パッケージ公開境界をバイパスする相対パス直輸入と重複ユーティリティ残存
- **箇所**:
  - `packages/assembly/src/assemble.ts:27-47`（`../../protocol/src/*`, `../../catalog/src/index`）
  - `apps/web/src/main.ts:18`（`../../web-worker/src/protocol`）
  - `packages/catalog/src/catalog-data.ts:552`（`canonicalizeJsonJcs` が `packages/protocol/src/jcs.ts` と重複）
  - `packages/assembly/src/mass-inertia.ts:96-109`（ばね質量・コスト計算が `packages/catalog/src/catalog-data.ts:442-482` と重複）
  - `tests/conformance/cf05-cf06-cf08-cf12.test.ts:10-38`, `tests/physics/ph03-fixed-merge.test.ts:14-15`
- **根拠**: P0/P1 モジュール境界契約・重複実装ゼロ要件
- **減点**: -3点（保守性・再現性・patch品質）
- **根本修正方針**: パッケージ間インポートをすべて `@forge-arena/*` に統一し、`tests/unit/architecture-deps.test.ts` に越境相対パス（`../../`）検出ルールを追加する。重複関数（`canonicalizeJsonJcs`・ばね計算）を削除し単一実装に統合する。

---

### `R1-10` [MEDIUM] `sensor-quantize.ts` の float64 乗算オーバーフロー/丸めドリフトと `bounded-json.ts` の 512 KiB 境界サロゲート誤分類
- **箇所**: `packages/protocol/src/sensor-quantize.ts:89-135`, `packages/protocol/src/bounded-json.ts:1024-1050`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 7節, 12節
- **問題と検証済み反例**:
  1. `sensor-quantize.ts` は `finite * 1000` / `finite * 100` を float64 で実行するため、`1e306 * 1000` が `Infinity` へオーバーフローし、`0.145 * 100 = 14.499999999999998` のように 0.5 境界で丸め方向が反転する。
  2. `bounded-json.ts:1024-1050` の `parseBoundedJson(string)` は `findLoneSurrogateIndex(input)` より先に `TextEncoder().encode(input)` と 512 KiB 上限検査を行うため、512 KiB 境界付近で孤立サロゲートを含む入力が 3バイト `U+FFFD` 置換によりサイズ超過となり `JSON_SURROGATE_INVALID` ではなく `JSON_SIZE_LIMIT` と誤報告される。
- **減点**: -2点（仕様網羅/入力・catalog）
- **根本修正方針**: `sensor-quantize.ts` は事前範囲飽和または厳密十進/BigInt 量子化へ切り替え、`parseBoundedJson(string)` はエンコード前に孤立サロゲートを検出する。

---

### `R1-11` [LOW] ローカルワークツリーに `node_modules` が未配置で独立テスト再実行が不可
- **箇所**: `/working_dir/c_972b5d75548a56db/worktree-p1/forge-arena`
- **根拠**: 再現性・検証可能性要件
- **問題**: ワークツリー内に `node_modules` が存在せず、`tsc`/`vitest`/`e2e:p1` を独立レビュアー環境から直接再現できなかった。
- **減点**: -1点（保守性・再現性・patch品質）
- **根本修正方針**: Round 2 再レビュー時は依存配置済み（または再現コマンドとログ証跡を完備）の状態で引き渡す。

---

### `R1-12` [LOW] 統合経路の重要回帰テスト不足（`constRawTokens`・Tag 4 契約照合・`RUN_ALREADY_ACTIVE`）
- **箇所**: `tests/conformance/cf05-cf06-cf08-cf12.test.ts`, `tests/unit/p1-controller-vm.test.ts`, `tests/e2e/run-browser-p1.mjs`
- **根拠**: テスト網羅性・偽装合格防止
- **問題**:
  1. `validateAndAssembleMachine -> ControllerVm` の一気通貫で `100000.0000005` のような float64 劣化境界 `const` トークンを検証するテストがない。
  2. `state-codec.ts` のテストは自己エンコード/デコード一致のみで、`docs/p0/state-layout-p0.json` との構造照合を行っていない。
  3. `run-browser-p1.mjs` は `RUN_ALREADY_ACTIVE` の即時エラー伝搬を検証していない。
- **減点**: -1点（ブラウザ・性能・資源）
- **根本修正方針**: 上記3点の負例・契約照合テストを追加し、`R1-01`, `R1-02`, `R1-08` の再発を構造的に封じる。

---

## 4. Round 2 合格に向けた最優先アクション（修正順）

1. **`R1-01` [CRITICAL]**: Tag 4 バイナリ契約を `state-layout-p0.json` と整合（または `state-layout-p1.json` + ADR で正式定義）し、`decodeVmStateSection` に確保前境界チェックを追加。
2. **`R1-02` [HIGH]**: `constRawTokens` を `MachineIR` / `ControllerVm` まで無損失伝搬し、float64 経由を廃止。
3. **`R1-03` [HIGH]**: `collision-exclusion.ts:230` の軸方向分離面判定から `-0.5mm` 許容を削除。
4. **`R1-04` [HIGH]**: `packages/assembly` から `Math.sin`/`cos`/`acos`/`asin` を完全撤去。
5. **`R1-05`〜`R1-10` [MEDIUM]**: `Math.ceil` 境界誤差、`ruleset` 二重検査・エラーコード潰し、S1 許容差不整合、Worker `error` ハング、越境相対インポート・重複コード、`sensor-quantize`/`bounded-json` 境界バグを一括解消。
6. **`R1-11`〜`R1-12` [LOW]**: 回帰テスト追加と再現環境整備。
