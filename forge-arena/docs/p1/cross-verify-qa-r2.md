# FORGE ARENA P1 独立交差検証レポート（Round 2 / 非実装者・QA観点）

- **検証担当**: Agent 9（独立 QA / 非実装者）
- **検証日時**: 2026-12-13
- **検証対象**: Round 1 全修正後の P1 コアパッケージ（`packages/protocol`, `packages/catalog`, `packages/controller-vm`, `packages/assembly`）および契約ドキュメント（`docs/p1/state-layout-p1.json`）
- **基準**: `FORGE_ARENA_design_v1.3.md` および独立 Python オラクル（`tests/python/verify_p1_oracle.py`）
- **ソースコード変更**: なし（本レポートの作成のみ）

## 総合判定

| 検証項目 | 対象 | 判定 | 実測サマリー |
| --- | --- | --- | --- |
| 0. 全スイート・オラクル基準 | `vitest run` / `verify_p1_oracle.py` | **PASS** | `vitest`: **27 files / 303 tests PASS**、Python オラクル `--self-test`: **PASS** |
| 1. Tag 4 レイアウト一致 & OOM 防御 | `docs/p1/state-layout-p1.json` / `state-codec.ts` | **PASS** | ヘッダ 6B・基本ペイロード 28B・4 regs + 2 acts = 98B (payload 92B) 完全一致。細工 34B (`regCount=0xFFFFFFFF` / `actCount=0xFFFFFFFF`) を確保前に 0.130 ms で即時 `VmError(VM_ERROR)` 拒否 |
| 2. `constRawTokens` 一気通貫 | `validateAndAssembleMachine` → `ControllerVm` | **PASS** | `100000.0000005` → `100_000_000_001n`、`-100000.0000005` → `-100_000_000_001n`、`999999.9999994` → `999_999_999_999n` を float64 劣化なしで厳密再現 |
| 3. Protocol 診断統一・境界・決定的ソート | `packages/protocol` / `packages/assembly` | **PASS** | `BATTERY_REQUIRED`、`JSON_SIZE_LIMIT`（512KiB+1B で parse/assembly 統一）、`JSON_SURROGATE_INVALID`（512KiB 境界で escape/raw 双方検出）、キー順入替での診断完全一致を確認 |
| 4. Catalog 厳密 `ceil` & 6 機体オラクル突合 | `packages/catalog` / `verify_p1_oracle.py` | **PASS** | AL6061 `[0.1,0.1,0.5]` = `108 cr`、ばね `k=100,c=140` は `ceil` 項 `3`（合計 `5 + 3 = 8 cr`、float64 の `9 cr` 過大計上を解消）。全 6 有効フィクスチャが Python オラクルと全項目一致 |
| 5. `R1-03` ヒンジ除外安全性 & `R1-04` 超越関数ゼロ | `packages/assembly` / P1 コア 4 パッケージ | **PASS** | 軸方向 `-0.4 mm` 重なりヒンジは `excluded: false`（衝突保持）、面接触 `0.0 mm` は除外。P1 コア 4 パッケージの実装コードで JS 超越関数呼び出し **0 件** |

## 項目別 独立検証結果

### 1. `docs/p1/state-layout-p1.json` と `packages/controller-vm/src/state-codec.ts` の一致・OOM 防御

- **バイナリ仕様一致**:
  - `docs/p1/state-layout-p1.json`（Tag 4 `controller_vm`, `status: "FROZEN_P1"`）は `sectionHeaderByteLength = 6`、`basePayloadByteLength = 28`、`payloadByteFormula = "4 + regCount * 8 + 4 + actCount * 16 + 20"`、`limits: { maxRegisters: 128, maxActuators: 32, diagFlagsValidMask: 15 }` を明文化しており、`packages/controller-vm/src/state-codec.ts` の定数（`STATE_TAG_CONTROLLER_VM = 4`, `STATE_TAG4_HEADER_BYTES = 6`, `STATE_TAG4_BASE_PAYLOAD_BYTES = 28`）およびエンコード・デコード順序と 1 バイトの差異もなく一致している。
  - 実測（4 レジスタ + 2 アクチュエータ + `DIV_ZERO` 発火）: エンコード結果 `98` バイト（ヘッダ `tag=4`, `payloadLen=92`）が計算式 `6 + (4 + 32 + 4 + 32 + 20) = 98` と一致し、`decodeVmStateSection` の round-trip 値（`registers = [1000000n, 0n, 0n, 500000n]`, `actuatorOutputs = [{drive: 500000n, brake: 0n}, {drive: 0n, brake: 500000n}]`, `lastTickDiagFlags = 1`, `cumulativeDiagCounts.divZero = 1`）も完全一致。
- **細工 34B 入力に対する OOM 防御**:
  - 34 バイトの最小フレーム（`tag=4`, `payloadLen=28`）に `regCount = 0xFFFFFFFF` を仕込んだ入力は、`BigInt64Array` 確保前に `decodeVmStateSection`（199 行）で即時拒否された（実測 **0.130 ms**、`VmError(VM_ERROR): Tag 4 regCount (4294967295) exceeds maximum allowed (128)`）。
  - 同様に `regCount = 0`, `actCount = 0xFFFFFFFF` の 34B 入力も `VmError(VM_ERROR): Tag 4 actCount (4294967295) exceeds maximum allowed (32)` で即時拒否された。

### 2. `constRawTokens` 一気通貫検証（`R1-02`）

- `fixtures/machines/boundary-valid.json` をベースに、JSON 文字列へ直接 `100000.0000005`・`-100000.0000005`・`999999.9999994` の `const` 命令を埋め込み、`validateAndAssembleMachine(rawJson)` → `new ControllerVm(ir.controller, { ..., constRawTokens: ir.controller.constRawTokens })` → `vm.step(...)` を一気通貫で実実行した。
- 結果:
  - `ir.controller.constRawTokens` に `{ 0: "100000.0000005", 1: "-100000.0000005", 2: "999999.9999994" }` が損失なく保持された。
  - 実行後のレジスタは `r0 = 100_000_000_001n`、`r1 = -100_000_000_001n`、`r2 = 999_999_999_999n` となり、IEEE-754 float64 変換による丸め劣化が発生しないことを実証した。

### 3. `BATTERY_REQUIRED`・`JSON_SIZE_LIMIT`・512 KiB サロゲート境界・決定的ソート順

- **`BATTERY_REQUIRED`**:
  - `fixtures/machines/invalid-cases.json` の `cf05_missing_battery_with_motor`（モーター＋アクチュエータあり・バッテリー 0 個）に対し、`validateAndAssembleMachine` が `["BATTERY_REQUIRED"]` 単体でスキーマ段階拒否することを確認。
- **`JSON_SIZE_LIMIT` 統一**:
  - `MAX_JSON_BYTES`（524,288 バイト）ちょうど（`"{}"` + 空白埋め）は `parseBoundedJson` が `ok: true`、`MAX_JSON_BYTES + 1`（524,289 バイト）は `parseBoundedJson` および `validateAndAssembleMachine` の双方で `["JSON_SIZE_LIMIT"]` を返すことを確認（`SCHEMA_INVALID` への潰れなし）。
- **`JSON_SURROGATE_INVALID` の 512 KiB 境界**:
  - ちょうど 524,288 バイト長の JSON 文字列末尾にエスケープ孤立サロゲート `\uD800` を配置した入力、および生 UTF-16 孤立サロゲートを含む 524,288 バイト境界 JS 文字列の双方で `["JSON_SURROGATE_INVALID"]` が返却されることを確認。
- **診断の決定的ソート順**:
  - 11 件の複合エラー（不正 top キー、不正 part キー、Bidi 制御文字、存在しない `root`、ゼロ四元数、最小寸法違反、レジスタ数 0、空プログラム等）を含む JSON について、オブジェクトのキー順を全面反転させた 2 入力を `validateAndAssembleMachine` へ通したところ、`JSON.stringify(errors)` が 11 件すべて完全一致した。

### 4. `packages/catalog` の厳密 `ceil` 計算 & 全 6 有効フィクスチャの Python オラクル突合

- **有理数 `BigInt` による `ceil` 厳密性**:
  - `AL6061` 角材 `[0.1, 0.1, 0.5]`（理論値 `0.1 * 0.1 * 0.5 * 2700 * 8 = 108`、float64 素朴計算では `108.00000000000001` → `Math.ceil = 109` に過大丸め）: `computePartProperties` の実測は **`108 cr`**。
  - ばねダンパ `k = 100, c = 140`（理論式 `5 + ceil(0.002*k + 0.02*c)`、可変項 `(2*100 + 20*140)/1000 = 3` に対し float64 素朴計算では `3.0000000000000004` → `ceil = 4`、合計 `9 cr` に過大丸め）: `computeSpringDamperCostCr(100, 140)` の実測は可変項 `3` による **`8 cr`**（`5 + 3`、`massKg = 0.066`）。
- **全 6 有効フィクスチャの TS vs Python オラクル突合結果**:

| フィクスチャ | 3種 SHA-256 ハッシュ | 総質量 (kg) / 差 | 総価格 (cr) | 剛体数 | 外接寸法差 (m) | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| `reference-rover.json` | 全一致 | `19.2260` (`7.11e-15`) | `800` (一致) | `5` (一致) | `0.00e+00` | **PASS** |
| `walker-4leg.json` | 全一致 | `17.7652` (`3.55e-15`) | `477` (一致) | `5` (一致) | `5.55e-17` | **PASS** |
| `transformer-s1.json` | 全一致 | `28.2489` (`3.55e-15`) | `495` (一致) | `5` (一致) | `0.00e+00` | **PASS** |
| `gait-12joint-vm.json` | 全一致 | `30.6588` (`6.39e-14`) | `842` (一致) | `13` (一致) | `2.22e-16` | **PASS** |
| `max-scale-128.json` | 全一致 | `11.9585` (`1.42e-14`) | `724` (一致) | `48` (一致) | `0.00e+00` | **PASS** |
| `boundary-valid.json` | 全一致 | `5.6221` (`8.88e-16`) | `99` (一致) | `3` (一致) | `1.11e-16` | **PASS** |

### 5. `packages/assembly` の `R1-03`（ヒンジ衝突除外）および `R1-04`（JS 超越関数ゼロ）

- **`R1-03` 軸方向 `-0.4 mm` 重なりヒンジ反例テスト**:
  - X 軸ヒンジで中心 `[-0.0498, 0, 0]` と `[+0.0498, 0, 0]`（半幅 `0.05 m`、軸方向重なり `-0.4 mm`）の 2 ボックスを `deriveCollisionExclusions` へ入力した結果:
    - `jOverlap`: `excluded: false`, `proofMethod: "not_proven_collision_kept"`, `minSignedSeparationM: -0.0004`（衝突判定を保持し、誤除外しない）。
    - 対照群 `jClear`（面接触 `0.0 mm`、`[-0.05, 0, 0]` vs `[+0.05, 0, 0]`）: `excluded: true`, `proofMethod: "axial_separating_plane"`, `minSignedSeparationM: 0`。
- **`R1-04` P1 コア 4 パッケージの JS 超越関数スキャン**:
  - `packages/protocol/src`、`packages/catalog/src`、`packages/controller-vm/src`、`packages/assembly/src` の全 `.ts` ファイルに対し `Math.(sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|asinh|acosh|atanh|exp|expm1|log|log1p|log10|log2|pow|cbrt)` を走査した結果、実行コード上の呼び出しは **0 件**（ヒットした 3 行はいずれも `packages/assembly/src/collision-exclusion.ts` のコメント行のみ）。

## 結論

Round 1 で実施されたすべての主要修正項目について、実実行・反例テスト・Python オラクル突合・全 27 テストファイル（303 テスト）の実行を通じ、仕様書および P1 ゲート要件との不整合・残存不具合は検出されませんでした。
