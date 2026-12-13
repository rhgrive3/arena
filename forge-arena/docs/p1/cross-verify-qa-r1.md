# FORGE ARENA P1 独立交差検証レポート（QA観点 R1）

- **実施担当**: Agent 9（独立QA / 非実装者）
- **対象パッケージ**: `packages/protocol`, `packages/catalog`, `packages/controller-vm`（および組立連携確認として `packages/assembly` 経由の6合法fixture実行）
- **照合基準**:
  - 独立Pythonオラクル: `tests/python/verify_p1_oracle.py`（`docs/p1/python-p1-reference.json`）
  - 設計仕様書: `FORGE_ARENA_design_v1.3.md`（第3, 4, 7, 9.1, 13, 14章）
  - P0状態レイアウト契約: `docs/p0/state-layout-p0.json`
- **検証方法**: 実コード精査 + `esbuild` バンドルによるNode実実行と独立Pythonオラクル出力の機械突合 + 反例テスト実行（ソースコード無変更）

---

## 総合判定サマリー

| # | 検証項目 | 判定 | 要約 |
|---|---|---|---|
| 1 | 全6有効フィクスチャのハッシュ・質量・価格・外接寸法・剛体数 | **PASS** | 全6種で `rawMachineHash` / `machineHash` / `physicsHash` / `totalCostCr` / `bodyCount` が完全一致。質量・外接寸法の差は IEEE-754 丸め誤差内（最大 `6.39e-14 kg` / `2.22e-16 m`） |
| 2 | `trig-table.ts` 4096点 `sinTable` SHA-256 & `cos(x)` 対称性・補間 | **PASS（注記1件）** | 4096要素の値はPythonオラクルとビット完全一致。`cos(-x) === cos(x)` / `sin(-x) === -sin(x)` も `x=1..10000` および `±10^12` で不一致0件。ただしSHA-256シリアライズ幅がTS=`i64 LE` vs Python=`i32 LE` で異なるため、公開ハッシュ規格の統一が必要 |
| 3 | 仕様9.1節 Tag 4 (`controller_vm`) と `state-codec.ts` 整合性 | **要対応（中1・軽1）** | `state-codec.ts` は `drive`/`brake` 分離(`i64×2`)・4種累積カウンタで仕様7/9.1節に適合するが、**`docs/p0/state-layout-p0.json` の旧Tag 4定義（`f64[]`単一ラッチ・単一`u32`カウンタ）と非互換**。また `decodeVmStateSection()` で `regCount`/`actCount` の事前範囲検証前に `BigInt64Array` を確保する防御不足あり |
| 4 | `sensor-quantize.ts` & `prng.ts` の仕様照合 | **PASS（注記2件）** | `prng.ts` は `seed=0`/負数拒否・fmix32・xorshift32・棄却サンプリングともに独立Python実装と全数列完全一致。`sensor-quantize.ts` も全単位・`±π→-3141 mrad`・NaN/Inf拒否に適合（float64 `0.49999999999999994 + 0.5 === 1.0` の極限丸めおよび `quantizeSensorToFixedPoint` の未飽和返却を注記） |
| 5 | VM全命令エッジケース（範囲外・0除算・負角/大角・ジャンプ・1024命令・無電源） | **PASS（注記2件）** | 仕様7節の**全21命令**（仕様上ループ/ジャンプ禁止、不正opcode `jump`/`jmp`/`branch`/`loop` は `INVALID_DESIGN` 拒否）について、`10^24`中間値・負のhalf-away-from-zero・0除算・Euclid mod・厳密sqrt・`±10^12`三角関数・1024命令上限・1025命令拒否・無電源出力クリア/レジスタ保持をすべて確認 |

---

## 項目別 検証詳細と実測データ

### 1. Reference Rover および全有効フィクスチャ6種の Python オラクル突合

Node（`validateAndAssembleMachine`）と Python オラクル（`verify_p1_oracle.analyze_machine`）を全6ファイルで実実行し突合した結果、**全6種で3種ハッシュ・整数価格・剛体数が完全一致**した。

| Fixture | `rawMachineHash` / `machineHash` / `physicsHash` | 質量差 (kg) | 価格一致 | 剛体数一致 | 外接寸法最大差 (m) |
|---|---|---|---|---|---|
| `reference-rover.json` | 3種すべて完全一致 (`43c42494...` / `5cfb9e3b...` / `97fac469...`) | `7.11e-15` (19.226) | PASS (800 cr) | PASS (5) | `0.00e+00` (`[0.72, 0.42, 0.86]`) |
| `walker-4leg.json` | 3種すべて完全一致 (`097effaf...` / `1b89f132...` / `83020f3a...`) | `3.55e-15` (17.7652) | PASS (477 cr) | PASS (5) | `5.55e-17` (`[0.46, 0.35, 0.44]`) |
| `transformer-s1.json` | 3種すべて完全一致 (`7ff07379...` / `077d71b5...` / `e4f146d0...`) | `3.55e-15` (28.2489) | PASS (495 cr) | PASS (5) | `0.00e+00` (`[1.31, 0.28, 0.30]`) |
| `gait-12joint-vm.json` | 3種すべて完全一致 (`31d01034...` / `be65d355...` / `76168e82...`) | `6.39e-14` (30.6588) | PASS (842 cr) | PASS (13) | `2.22e-16` (`[0.382, 0.27, 1.16]`) |
| `max-scale-128.json` | 3種すべて完全一致 (`40b893e3...` / `b4ce555c...` / `71dac1ca...`) | `1.42e-14` (11.9585) | PASS (724 cr) | PASS (48) | `0.00e+00` (`[0.311, 0.1225, 1.20]`) |
| `boundary-valid.json` | 3種すべて完全一致 (`ca862548...` / `a00d6cc4...` / `033e247b...`) | `8.88e-16` (5.6221) | PASS (99 cr) | PASS (3) | `1.11e-16` (`[0.535, 0.11, 0.16]`) |

あわせて `packages/catalog` の 1m×15mm×15mm 角棒比較（`HDPE: 0.21375 kg / 7 cr`, `AL6061: 0.60750 kg / 5 cr`, `STEEL: 1.76625 kg / 4 cr`）、S1外筒慣性（`I_x = 9.852e-5`, `I_yz = 8.4926e-4`）、S1ロッド慣性（`I_x = 1.728e-5`, `I_yz = 7.3064e-4`）、ばねダンパ最大値（`k=5000, c=300` → `0.18 kg / 21 cr`）も Python オラクルと一致することを確認済み。

---

### 2. `trig-table.ts` 4096点 `sinTable` SHA-256 と `cos(x)` 対称性・補間

- **テーブル値の一致検証**:
  - `SIN_TABLE_4096`（4096点）を **`int32` little-endian**（16,384 bytes）でハッシュ化すると `0cb98c4525df284dea8a57d7600078d9ea640c246e248112d340a7b7e41e6b44` となり、Pythonオラクルと**完全一致**。
  - Pythonオラクルの `SIN_TABLE` を **`int64` little-endian**（32,768 bytes）でハッシュ化すると `d6b119a41791a14d918745afd50de87fd69e49120294dd2e871368a1b0b370b5` となり、`trig-table.ts` 内の `TRIG_TABLE_SHA256` と**完全一致**。
  - したがって、4096点の数値自体は **100%ビット一致** している。
- **奇周期 `6,283,185` での対称性・有理インデックス補間**:
  - `x ∈ [1, 10000]` の全整数10,000点および境界角（`0`, `±1,570,796`, `±3,141,593`, `±6,283,184`, `±6,283,185`, `±10^12`）で実測:
    - `fixedCos(-x) === fixedCos(x)`: **不一致 0 / 10,000（最大差 0）**
    - `fixedSin(-x) === -fixedSin(x)`: **不一致 0**
    - 極大角 `±10^12` での一致:
      - `sin(-10^12) = 303796` (TS) == `303796` (Python)
      - `cos(-10^12) = 952737` (TS) == `952737` (Python)
      - `sin(+10^12) = -303796` (TS) == `-303796` (Python)
      - `cos(+10^12) = 952737` (TS) == `952737` (Python)

---

### 3. 仕様9.1節 Tag 4 (`controller_vm`) と `state-codec.ts` の整合性

`packages/controller-vm/src/state-codec.ts` の実バイナリレイアウト（`encodeVmStateSection` / `decodeVmStateSection`）を実測検証した（4レジスタ・2アクチュエータでヘッダ6B＋ペイロード92B＝計98B、往復デコード完全一致、SHA-256 `2d00590e...`）。

| 項目 | `docs/p0/state-layout-p0.json`（P0仮定義） | `packages/controller-vm/src/state-codec.ts`（P1実装） |
|---|---|---|
| セクションヘッダ | `u16 tag=4`, `u32 byteLength` | `u16 tag=4`, `u32 byteLength`（一致） |
| レジスタ列 | `u32 count`, `i64[count]` | `u32 count`, `i64[count]`（一致） |
| 出力ラッチ | `u32 count`, `f64[count]`（単一配列） | `u32 count`, `(i64 drive, i64 brake)[count]`（分離・固定小数点） |
| 診断フラグ | `u32 diagFlags` | `u32 lastTickDiagFlags`（一致） |
| 累積診断件数 | `u32 cumulativeDiagCount`（単一4B） | `u32×4` (`divZero`, `modDomain`, `sqrtDomain`, `saturated`, 16B) |
| 空状態のベース長 | 16 bytes | 28 bytes |

- **発見事項（中・要同期）**: `state-codec.ts` のレイアウトは仕様7節・9.1節の要件（`drive`/`brake` 分離、固定小数点 `i64`、4種診断の累積件数保持）を正しく満たしているが、**`docs/p0/state-layout-p0.json` の `FROZEN_P0_SCHEMA` 定義とバイナリ非互換**。P2/P3 の `stateDigest` 統合前に `state-layout.json` を `state-codec.ts` の28Bベース仕様へ正式改訂し、ruleset hash に固定する必要がある。
- **発見事項（軽・防御不足）**: `decodeVmStateSection()` (`state-codec.ts:160-179`) は `regCount` と `actCount` を読み取った直後に `new BigInt64Array(regCount)` を確保しており、事前の上限検証（`regCount <= 128` 等）および残りバイト長検査（`4 + regCount * 8 + 4 + actCount * 16 + 20 === payloadLen`）を行っていない。細工した34バイト入力（`regCount = 0x0fffffff`）を実実行したところ、約2 GiB の配列確保を試みた後に `RangeError: Offset is outside the bounds of the DataView` で失敗した。

---

### 4. `sensor-quantize.ts` と `prng.ts` の仕様照合

- **`packages/protocol/src/prng.ts`**（仕様9節）:
  - `seed === 0`・負数・非整数・`> 2^32-1` はすべて `RangeError` で拒否確認済み。
  - Murmur3 finalizer (`0x7feb352d`, `0x846ca68b`, 0フォールバック `0x6d2b79f5`)、xorshift32 (`<<13`, `>>>17`, `<<5`)、棄却サンプリング (`u = x - 1`, `N = 2^32 - 1`, `u < floor(N/n)*n`) のすべてで、独立Python実装と**完全一致**:
    - `seed=1`: 初期状態 `1753845952`, 連番 `[145099912, 4024068723, 4028578841, 3827232055, 247082123]`（完全一致）
    - `seed=42`: 初期状態 `388445122`, 連番 `[3669911245, 3667817022, 2414785042, 1815545412, 319276891]`, `nextInt(-5, 5)` 10連番 `[2, 5, 0, -3, 1, 4, -2, 5, 1, 1]`（完全一致）
- **`packages/protocol/src/sensor-quantize.ts`**（仕様3.2節）:
  - 角度量子化: `±π → -3141 mrad`, `π - 1e-12 → +3141 mrad`, `π + 1e-12 → -3141 mrad`（`±3.142` を出さない仕様に完全適合）。
  - 解像度: 角度/位置/姿勢/SOC=`0.001`、速度/電流=`0.01`、接触/valid=`0|1`。`-0` は `+0` に正規化、`NaN`/`Infinity`/`1e306`（乗算後Inf）は量子化前に `RangeError` 送出を確認済み。

---

### 5. VM全命令エッジケース検証

- **命令数・ジャンプ禁止の確認**:
  - 仕様7節の命令セットは **全21命令**（`const`, `sensor`, `time`, `copy`, `add`, `sub`, `mul`, `div`, `min`, `max`, `lt`, `gt`, `abs`, `neg`, `sin`, `cos`, `sqrt`, `mod`, `select`, `output`, `brake`）。ループ・ジャンプ命令は仕様上禁止されており、反例テストで `jump` / `jmp` / `branch` / `loop` / `nop` を投入したところ、すべて `validateControllerProgram` で `INVALID_DESIGN` として静的拒否された。
- **算術・飽和・ドメイン異常**:
  - `fixedAdd(10^12, 1)` → `+10^12` (`saturated: true`)、`fixedSub(-10^12, 1)` → `-10^12` (`saturated: true`)
  - `fixedMul(10^12, 10^12)`（中間値 `10^24`）→ `+10^12` (`saturated: true`)
  - `fixedDiv(10^6, 0)` → `0` (`divZero: true`)、`fixedDiv(10^12, 1)` → `+10^12` (`saturated: true`)
  - `fixedMod(10^6, 0)` / `fixedMod(10^6, -500000)` → `0` (`modDomain: true`)
  - `fixedSqrt(-1)` → `0` (`sqrtDomain: true`)
  - `parseDecimalToFixed('1e100')` → `+10^12` (`saturated: true`)、`parseDecimalToFixed('1e101')` → 例外拒否
  - 命令数上限: 1024命令（`max-scale-128.json`）正常実行、1025命令は `INVALID_DESIGN` 拒否。
  - 不正tick: 負数 `-1` および非整数 `1.5` は `SIM_NUMERICAL_FAILURE` 送出。

---

## 発見した不一致・懸念点一覧（優先度順）

1. **[中] Tag 4 (`controller_vm`) バイナリレイアウトのP0/P1不整合 (`packages/controller-vm/src/state-codec.ts` vs `docs/p0/state-layout-p0.json`)**
   - `state-codec.ts` は `(i64 drive, i64 brake)` と4種 `u32` カウンタ（ベース28B）を採用しているのに対し、`docs/p0/state-layout-p0.json` は単一 `f64[] outputLatches` と単一 `u32 cumulativeDiagCount`（ベース16B）のまま。P2 `sim-core` 実装前に `state-layout.json` を `state-codec.ts` 準拠で更新・固定すべき。
2. **[軽] `decodeVmStateSection` の事前長さ・上限チェック不足 (`packages/controller-vm/src/state-codec.ts:160-179`)**
   - `new BigInt64Array(regCount)` の確保前に `regCount <= 128`（および `actCount <= 32`）と `payloadLen === 4 + regCount * 8 + 4 + actCount * 16 + 20` を検証すべき（不正バイナリによる過大メモリ確保防止）。
3. **[注記] `SIN_TABLE_4096` SHA-256 のバイナリ表現幅の明文化 (`packages/controller-vm/src/trig-table.ts:541-548`)**
   - 4096点の整数値は Python オラクルと完全一致しているが、TS は `i64 LE` (`d6b119a4...`)、Python オラクルは `i32 LE` (`0cb98c45...`) を主ハッシュとしている。ruleset / manifest へ記録する公式ハッシュの要素幅（`i64 LE` か `i32 LE` か）を仕様ドキュメントで1つに明記しておくと将来のクロス言語検証での混乱を防げる。
4. **[注記] `roundHalfAwayFromZero` の IEEE-754 `+ 0.5` 境界 (`packages/protocol/src/sensor-quantize.ts:53`)**
   - `Math.floor(Math.abs(finite) + 0.5)` は IEEE-754 倍精度の性質上、`0.49999999999999994`（0.5未満の最大float64）を入力すると `0.49999999999999994 + 0.5 === 1.0` となり `1` へ切り上がる（実実行で確認済み）。実用センサー値（0.001/0.01単位）で顕在化する確率は極めて低いが、厳密性を高める場合は `Math.trunc` + 小数部比較または `BigInt` 経由が望ましい。
5. **[注記] 無電源時 (`powered: false`) のセンサー非有限値検査スキップ (`packages/controller-vm/src/vm.ts:501-511`)**
   - `powered: false` のとき `precheckSensorInputs()` を実行せず即座に `executed: false` を返す（実実行で `sensors: { s0: NaN }` が例外にならないことを確認）。無電源時はVMがセンサーを読まないため仕様上合理的だが、P2 `sim-core` 側で物理状態の非有限値検査をVM呼び出しとは独立に必ず実行する前提を維持すること。
6. **[注記] `const` 飽和時の毎tick診断計上 (`packages/controller-vm/src/vm.ts:531-536`) & `quantizeSensorToFixedPoint` の未飽和返却 (`packages/protocol/src/sensor-quantize.ts:197-235`)**
   - 範囲外の `const` リテラル（例: `2000000`）を含むプログラムは、毎制御tickで `DIAG_SATURATED` が立ち `cumulativeDiagCounts.saturated` がtickごとに増加する（仕様7節の逐次実行モデルと整合）。
   - `quantizeSensorToFixedPoint('lateralError', 1e16)` は `10^22n`（`VM_MAX = 10^12n` 超過）をそのまま返し、飽和と `DIAG_SATURATED` 記録を `ControllerVm.step()` に委ねる設計となっている。VM外で直接利用する場合は呼び出し側で範囲に留意すること。
