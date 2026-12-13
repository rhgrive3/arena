# FORGE ARENA P1 独立交差検証レポート R1（Protocol / JCS / Controller VM）

- **検証担当**: Agent 2（非実装者・独立敵対的レビュー）
- **対象コミット / 作業ツリー**: `/working_dir/c_972b5d75548a56db/worktree-p1/forge-arena`
- **参照規範**: `FORGE_ARENA_design_v1.3.md`（3.1, 3.2, 4, 5, 6.2, 7, 8.1, 9, 9.1, 12 節、CF05, CF06, CF08, CF12）および `docs/p1/adversarial-hazards-p1.md`（SC-01〜SC-06）
- **検証対象モジュール**:
  - `packages/protocol/src/jcs.ts`
  - `packages/protocol/src/schema-validator.ts`
  - `packages/protocol/src/normalize.ts`
  - `packages/protocol/src/sensor-quantize.ts`
  - `packages/protocol/src/prng.ts`
  - `packages/protocol/src/types.ts`（エラーコード・型契約の照合）
  - `packages/controller-vm/src/fixed-point.ts`
  - `packages/controller-vm/src/trig-table.ts`
  - `packages/controller-vm/src/vm.ts`
  - `packages/controller-vm/src/state-codec.ts`

---

## 1. 総合判定と検出件数サマリ

| 重要度 | 件数 | ID 一覧 |
|---|---:|---|
| **CRITICAL** | 0 | — |
| **HIGH** | 5 | `CV-01`, `CV-02`, `CV-03`, `CV-04`, `CV-05` |
| **MEDIUM** | 5 | `CV-06`, `CV-07`, `CV-08`, `CV-09`, `CV-10` |
| **LOW** | 2 | `CV-11`, `CV-12` |

禁止 API 監査（`window`, `document`, `three`, `node:*`, `Date.now`, `performance.now`, `Math.random`, `JSON.parse`, `eval`, `new Function`, `localeCompare`）については、対象全モジュールで **違反ゼロ（PASS）** を確認した。

---

## 2. 重点確認領域別の適合性マトリクス

### 2.1 `packages/protocol/src/jcs.ts`（RFC 8785 準拠性）

| 確認項目 | 判定 | 根拠 (`file:line`) |
|---|---|---|
| UTF-16 コード単位ソート（サロゲートペア含む） | **PASS** | `jcs.ts:19-29, 140` — `charCodeAt` 比較により `U+1F600` (`0xD83D 0xDE00`) `< U+E000` (`0xE000`) を正しく実現。`localeCompare` 不使用。 |
| `-0` → `0` 正規化・非有限値拒否 | **PASS** | `jcs.ts:95-101` — `!Number.isFinite(num)` で `RangeError`、`normalizeZero(num)` で `-0` を `0` 化。 |
| 指数表記境界（ES2015+ 最短表現） | **PASS** | `jcs.ts:100` — ECMAScript `String(normalized)` により `1e-6 <= |x| < 1e21` 固定表記・範囲外指数表記・小文字 `e` を満たす。 |
| 制御文字 `U+0000..U+001F` エスケープ・孤立サロゲート拒否 | **PASS** | `jcs.ts:35-93` — `\b/\t/\n/\f/\r/\"/\\` とその他 `< 0x20` の小文字 `\u00xx` 出力、孤立ハイ/ローサロゲートで `RangeError`。`/` 非エスケープ・非 ASCII 生出力も RFC 8785 §3.2.2.2 準拠。 |
| 非プレーンオブジェクト・配列 `undefined`・深さ制限 | **LOW (`CV-11`)** | `jcs.ts:115-162` — `Date`/`Map`/`Set` 等が `{}` 化される点および再帰深さガード不在。 |

### 2.2 `schema-validator.ts` & `normalize.ts` & `sensor-quantize.ts` & `prng.ts`

| 確認項目 | 判定 | 根拠 (`file:line`) |
|---|---|---|
| Layer 1 スキーマ vs Layer 2 ルールセット責務分離（SC-01） | **PASS** | `types.ts:51-79`（`actuators <= 32`, `joints <= 127`）と `types.ts:82-97`（`actuators <= 16`, `maxMovableJoints <= 47`）が分離され、`schema-validator.ts` は `SCHEMA_LIMITS` のみを適用。 |
| `ballast` の `material` 禁止（SC-05） | **PASS** | `schema-validator.ts:103, 866-878` — `BALLAST_PART_KEYS = ['id','kind','pose','size']` + `checkExactKeys` により `material` 付与で `UNKNOWN_KEY` を発行。 |
| 四元数正準化（`q` vs `-q`、単位長検査、成分 0 符号規約） | **PASS** | `schema-validator.ts:518` で `@forge-arena/math` の `validateQuatInput`（`|norm-1| <= 1e-5`）を呼び、`normalize.ts:52` で `canonicalizeQuat`（正規化→`1e-12` snap/格子量子化→`(w,x,y,z)` 初出非ゼロ正→`-0→+0`）を再利用。 |
| `-0` 除去・`physicsHash` の配列順・表示名不変性 | **PASS** | `normalize.ts:45-322` — 全スカラーへ `normalizeZero`、`parts/joints/actuators/sensors` を ASCII `id` 昇順ソート、`controller.program` 順序維持、`toPhysicsMachine` で `name` 除外、`name` は NFC 化。 |
| Prototype 汚染耐性（`constructor`/`toString` 合法 ID） | **PASS** | `schema-validator.ts:656, 932, 1176, 1315` — 全 ID 索引に `Map` を使用、`hasOwn` も `Object.prototype.hasOwnProperty.call` を使用。 |
| 動力使用時 `battery` 必須（Spec 3.2 / SC-04） | **FAIL (`CV-01`)** | `schema-validator.ts:899-922, 1175-1312` — `BATTERY_REQUIRED` チェックが完全欠落（`packages/assembly` 側にも存在しない）。 |
| エラーコード網羅性・決定的ソート順・100件上限（SC-06） | **FAIL (`CV-02`, `CV-05`)** | `schema-validator.ts:333-355, 370-380, 1659` — ソート未実装かつ 100 件先着打ち切りのため JSON キー順依存。`types.ts:106` (`JSON_SIZE_LIMIT`) vs `bounded-json.ts:15` (`JSON_BYTE_LIMIT`) の不整合あり。 |
| `slider`/`hinge` 退化区間・`fixed` 関節センサー参照 | **WARN (`CV-08`)** | `schema-validator.ts:552, 1367-1376` — `limit: [0, 0]` 許容および `jointPosition`/`jointVelocity` の `fixed` 関節参照許容。 |
| `sensor-quantize.ts` 丸め境界 | **WARN (`CV-09`)** | `sensor-quantize.ts:53` — `Math.floor(Math.abs(finite) + 0.5)` が `0.49999999999999994` で誤って `1` に丸める IEEE-754 境界バグ。 |
| `prng.ts` xorshift32（Spec 9 / P1-H06） | **PASS** | `prng.ts:16-93` — `seed = 0` 拒否、`>>> 0` 徹底、`0x6d2b79f5` フォールバック、`u = x - 1` / `N = 0xFFFFFFFF` rejection sampling すべて適合。 |

### 2.3 `packages/controller-vm/src/*`

| 確認項目 | 判定 | 根拠 (`file:line`) |
|---|---|---|
| BigInt 任意精度演算・64-bit 境界・`roundDiv`・飽和 | **PASS** | `fixed-point.ts:11-267` — 中間演算は任意精度 `BigInt`（`10^24+` や `INT64_MIN` でもラップせず）、`roundDiv` は `d > 0` 正規化＋half-away-from-zero、全演算後 `[-10^12, +10^12]` へ飽和。 |
| 0 除算・負 `sqrt`・非正 `mod` の診断フラグと出力 `0n` | **PASS** | `fixed-point.ts:191-211, 241-253`, `vm.ts:594-604, 658-680` — それぞれ出力 `0n` かつ `DIAG_DIV_ZERO(1)` / `DIAG_MOD_DOMAIN(2)` / `DIAG_SQRT_DOMAIN(4)` を OR 蓄積し累積カウント加算。 |
| `sin`/`cos` 4096 点固定テーブル・有理インデックスシフト（SC-03） | **PASS** | `trig-table.ts:12-20, 560-590` — `TRIG_PERIOD = 6_283_185n`、SHA-256 固定、`fixedCos` は `+1024n * TRIG_PERIOD` の有理インデックスシフト使用。 |
| 全命令のオペコード名・オペランド数・命令長/レジスタ上限 | **WARN (`CV-06`)** | 仕様7節表の全 **21 命令**（`const, sensor, time, copy, add, sub, mul, div, min, max, lt, gt, abs, neg, sin, cos, sqrt, mod, select, output, brake`）が `schema-validator.ts:134-156` と `vm.ts:74-96` で 1:1 一致（注: 仕様7節の定義命令総数は 21 命令）。レジスタ 1..128・命令数 1..1024・重複 `output`/`brake` 拒否も実装済み。ただし `vm.ts` 直接呼出時の未知キー未拒否・`tick` の `isSafeInteger` 未検査あり。 |
| 出力チャンネルクランプ・無電源時挙動・状態保持 | **FAIL (`CV-03`, `CV-07`)** | `vm.ts:183-193, 501-511` — `output` `[-10^6, +10^6]` / `brake` `[0, +10^6]` クランプ、無電源時ラッチ `0n` クリア＋レジスタ保持は仕様どおり。しかし `step()` が内部可変 `Map` を生参照返却（`CV-03`）、`restore()` の検証不足（`CV-07`）。 |
| Tag 4 バイナリエンコード/デコード（`state-codec.ts`） | **FAIL (`CV-04`, `CV-10`)** | `state-codec.ts:160-180` — `decodeVmStateSection` が `regCount` 境界検証前に `BigInt64Array` を割当（OOM リスク）。 |

---

## 3. 検出欠陥・エッジケース抜け一覧（詳細）

### `CV-01 [HIGH]` 動力使用時の `battery` 必須検証（`BATTERY_REQUIRED`）が未実装

- **箇所**:
  - `packages/protocol/src/schema-validator.ts:899-922`
  - `packages/protocol/src/schema-validator.ts:1175-1312`
  - `packages/protocol/src/types.ts:142`（`'BATTERY_REQUIRED'` は定義済みだが全パッケージで未使用）
- **内容**:
  - 仕様 3.2 節（`battery`: 「1台につき1個以下、動力使用時は必須」）および `adversarial-hazards-p1.md` SC-04 に反し、`batteryCount === 0` かつ `actuators.length > 0`（または `motor` 部品が存在する）機体が `validateMachineSchema()` をエラー 0 件で通過する。
  - 念のため `packages/assembly/src/` も確認したが、`BATTERY_REQUIRED` はコードベース全体で一切発行されていない。
- **再現ケース**:
  - `fixtures/machines/reference-rover.json` から `battery` 部品と関連固定関節を削除した機体（`actuators.length === 4`, `batteryCount === 0`）を `validateMachineSchema` に渡すと `ok: true` となる。
- **修正方針**:
  - `schema-validator.ts` のアクチュエータ検証直後（`MOTOR_UNATTACHED` チェック付近）で `if (batteryCount === 0 && (validatedActuators.length > 0 || hasMotorPart))` の場合に `diags.add('BATTERY_REQUIRED', '/parts', ...)` を発行する。

---

### `CV-02 [HIGH]` 診断配列の決定的ソート順欠落および 100 件上限の非決定的打ち切り（SC-06）

- **箇所**:
  - `packages/protocol/src/schema-validator.ts:333-355`（`DiagnosticCollector.add`）
  - `packages/protocol/src/schema-validator.ts:370-380`（`checkExactKeys` の `Object.keys(obj)` 走査）
  - `packages/protocol/src/schema-validator.ts:1659-1661`（返却時にソートなし）
- **内容**:
  - `DiagnosticCollector` は検出順に push し、100 件到達時点で以降の診断を破棄してそのまま返す。
  - `checkExactKeys` は `Object.keys(obj)` の反復順（＝元 JSON のプロパティ出現順）で `UNKNOWN_KEY` を追加するため、意味的に同一の不正オブジェクトでも `{"zBad": 1, "aBad": 2}` と `{"aBad": 2, "zBad": 1}` で返却される `diagnostics` の順序が逆転する。
  - 100 件超のエラーがある入力では、打ち切り前にソートしないため、どの 100 件が返るかが入力のキー/要素順に依存し、SC-06 の決定性要件を満たさない。
- **修正方針**:
  - 収集段階では合理的な内部上限（例: 1,000 件）または全収集を行い、返却直前に `(path, code, message)` の ASCII / UTF-16 コード単位順で決定的ソートした上で先頭 `MAX_DIAGNOSTICS (100)` 件へ切り詰める。`checkExactKeys` 内の `Object.keys(obj)` も事前に `compareUtf16CodeUnits` 等でソートして走査する。

---

### `CV-03 [HIGH]` `ControllerVm.step()` が内部可変 `Map` を生参照で返却・内部状態フィールドの可変露出

- **箇所**:
  - `packages/controller-vm/src/vm.ts:434-438`（`registers`, `driveOutputs`, `brakeOutputs`, `lastTickDiagFlags` が public 可変）
  - `packages/controller-vm/src/vm.ts:505-506`（`powered = false` 返却値）
  - `packages/controller-vm/src/vm.ts:705-706`（`powered = true` 返却値）
- **内容**:
  - `step()` は `cumulativeDiagCounts` のみ `{ ...this.cumulativeDiagCounts }` で複製しているが、`driveOutputs` と `brakeOutputs` は内部インスタンス `this.driveOutputs` / `this.brakeOutputs` をそのまま返している。
  - 呼び出し側が `const out0 = vm.step(tick0); const out1 = vm.step(tick1);` と履歴を保持・比較した場合、2 回目の `step()` 冒頭の `clearOutputLatches()` により `out0.driveOutputs` と `out0.brakeOutputs` の中身が破壊され、`out0.driveOutputs === out1.driveOutputs` となる。
  - また `vm.registers[0] = 1n << 62n` のように外部から直接書き換え可能で、`[-10^12, +10^12]` の内部不変条件が破られ得る。
- **修正方針**:
  - `step()` の戻り値では `new Map(this.driveOutputs)` / `new Map(this.brakeOutputs)`（または固定配列コピー）を返す。あるいは性能重視で再利用バッファ方針を採るなら、API ドキュメントと型名に「次 `step()` まで有効な揮発ビュー」と明記し、スナップショット用途との誤用を防ぐ。

---

### `CV-04 [HIGH]` `decodeVmStateSection` の `regCount` / `actCount` 未検証割当（OOM / DoS リスク）

- **箇所**:
  - `packages/controller-vm/src/state-codec.ts:160-180`
- **内容**:
  - `decodeVmStateSection(bytes)` はヘッダの `payloadLen` と `bytes.byteLength` の一致のみを確認した後、`regCount = view.getUint32(offset, true)` に対して残余バイト長検査や上限検査を行わずに `new BigInt64Array(regCount)`（line 163）を実行する。
  - 悪意あるまたは破損した 34 バイトの Tag 4 バイナリ（`tag=4, payloadLen=28, regCount=0xFFFFFFFF`）を渡すと、32 GiB のメモリ割当を試みてプロセス/Worker が OOM クラッシュする。
  - `actCount`（line 169）も同様に残余バイト長・上限（`<= 32`）の先行検証がなく、さらにデコードされた `registers[i]` や `drive`/`brake` が有効範囲（`[-10^12, +10^12]` / `[-10^6, +10^6]` / `[0, +10^6]`）内かの検証もない。
- **修正方針**:
  - `regCount` 読み取り直後に `regCount > VM_MAX_REGISTERS`（または `offset + regCount * 8 + 24 > bytes.byteLength`）を必ず検査してから `BigInt64Array` を割り当てる。
  - `actCount` 読み取り直後にも `offset + actCount * 16 + 20 !== bytes.byteLength` を検証する。

---

### `CV-05 [HIGH]` バイト上限エラーコード名の不整合（`JSON_SIZE_LIMIT` vs `JSON_BYTE_LIMIT`）

- **箇所**:
  - `packages/protocol/src/types.ts:106`（`'JSON_SIZE_LIMIT'`）
  - `packages/protocol/src/bounded-json.ts:15, 984, 1017, 1028`（`'JSON_BYTE_LIMIT'`）
  - `packages/protocol/src/index.ts:1-22`
- **内容**:
  - `packages/protocol` 内で、`VALIDATION_ERROR_CODES`（`types.ts:106`）は `'JSON_SIZE_LIMIT'` を定義している一方、`parseBoundedJson()` は `'JSON_BYTE_LIMIT'` を返す。
  - 統合パイプラインや UI / Worker が `ValidationErrorCode` 型の網羅 `switch` やエラーコード辞書で処理する場合、`JSON_BYTE_LIMIT` が未知コード扱いになり型・仕様不整合を起こす。
  - 併せて `types.ts:178-250` に未使用の重複型 `BoundedJsonNode` / `BoundedJsonParseResult`（`elements`/`propertyMap`/`root` 形式）が残存しており、実実装 `bounded-json.ts`（`items`/`properties`/`ast` 形式）と二重定義になっている。
- **修正方針**:
  - どちらのコード名を採用するか P1 契約（`docs/p1/api-contract.md`）で 1 つに統一し、`types.ts` と `bounded-json.ts` を同期する。`types.ts` の重複 AST 型定義も整理する。

---

### `CV-06 [MEDIUM]` `ControllerVm.compileProgram()` の未知プロパティ未拒否 & `step()` の `tick` 安全整数未検査

- **箇所**:
  - `packages/controller-vm/src/vm.ts:238-351`（`compileProgram`）
  - `packages/controller-vm/src/vm.ts:514`（`tick` 検証）
- **内容**:
  1. `schema-validator.ts` を経由せず `new ControllerVm(...)` や `validateControllerProgram(...)` を直接呼び出した場合、`{ op: 'add', d: 0, a: 1, b: 2, unknownField: 123 }` のような余剰キー付き命令が拒否されず通過する。
  2. `vm.ts:514` は `Number.isInteger(tick)` のみを検証しており `Number.isSafeInteger(tick)` を使っていない。`tick = 1e20` は JS で `Number.isInteger(1e20) === true` となるためエラーにならず通過し、精度喪失済みの巨大な浮動小数点整数が `BigInt(tick)` に渡る（飽和はされるが不正入力の検出漏れ）。
- **修正方針**:
  - `compileProgram` でも各 opcode ごとの許可キー集合による厳格検査を行う。
  - `vm.ts:514` を `!Number.isSafeInteger(tick) || tick < 0` に変更する。

---

### `CV-07 [MEDIUM]` `ControllerVm.restore()` のスナップショット整合性・不変条件検証不足

- **箇所**:
  - `packages/controller-vm/src/vm.ts:736-760`
- **内容**:
  - `restore(snap)` は `snap.registers.length !== this.registers.length` しか検証していない。
  - ① `snap.registers` 内に `VM_MIN..VM_MAX` 範囲外の値（例: `INT64_MIN`）が含まれていてもそのまま書き込まれ、後続の `copy`/`min`/`max`/`select` で不変条件が破れる。
  - ② `snap.driveOutputs` / `snap.brakeOutputs` に `this.actuatorOrder` の一部が欠けている場合、`this.driveOutputs.clear()`（line 745）によってその actuator エントリ自体が消滅し、`driveOutputs.get(id)` が `undefined` になる。また余剰な未知 actuator ID も無検証で挿入される。
  - ③ `snap.lastTickDiagFlags`（下位 4 bit 以外）や `cumulativeDiagCounts`（負数/非整数）の検証もない。
- **修正方針**:
  - `restore()` で全レジスタの `[VM_MIN, VM_MAX]` 範囲、全 actuator ID の `this.actuatorOrder` 一致および `drive` (`[-VM_SCALE, VM_SCALE]`) / `brake` (`[0, VM_SCALE]`) 範囲を検証し、不正なら `VmError('VM_ERROR', ...)` を送出する。

---

### `CV-08 [MEDIUM]` `slider`/`hinge` の退化区間 `limit: [0, 0]`（SC-05）および `fixed` 関節へのセンサー参照許容

- **箇所**:
  - `packages/protocol/src/schema-validator.ts:552`（`validateJointLimitPair`）
  - `packages/protocol/src/schema-validator.ts:1367-1376`（`jointPosition` / `jointVelocity` のターゲット検証）
  - `packages/protocol/src/schema-validator.ts:1217-1278`（`actuator` の `joint.a === motor` 未検証）
- **内容**:
  1. `validateJointLimitPair` の条件 `minVal < -absMax || maxVal > absMax || minVal > 0 || maxVal < 0` は `limit: [0, 0]`（可動域ゼロ）を許容する。SC-05 では `min < max` を要求するか許容するかの明示固定を求めているため、仕様決定とテスト明記が必要。
  2. `jointPosition` / `jointVelocity` センサーのターゲット検証は `jointsById.has(tRaw)` のみであり、`kind: "fixed"` の固定関節（0 自由度）を参照しても `REF_KIND_MISMATCH` にならず通過する。
  3. 仕様 3.2 節の「関節の `a` は当該モーター部品、`b` は被駆動部品」は `schema-validator.ts` では検証されず `packages/assembly/src/joints-anchors.ts` 側に委譲されている。Layer 1 単体利用時に逆接続 `a=wheel, b=motor` が通るため、Layer 1 でも `targetJoint.a === motorRef` を検証するか、責務境界を契約文書に明記すべき。

---

### `CV-09 [MEDIUM]` `sensor-quantize.ts` の `roundHalfAwayFromZero` IEEE-754 境界誤差と `vm.ts` センサー量子化契約の隙間

- **箇所**:
  - `packages/protocol/src/sensor-quantize.ts:48-58`（`Math.floor(Math.abs(finite) + 0.5)`）
  - `packages/controller-vm/src/vm.ts:544-545`（`number` 型センサー値の `quantizeFiniteNumberToFixed` 経路）
- **内容**:
  1. `sensor-quantize.ts:53` の `Math.floor(Math.abs(finite) + 0.5)` は、IEEE-754 binary64 の `0.49999999999999994`（`0.5` より 1 ULP 小さい数）に対して `0.49999999999999994 + 0.5 === 1.0` に丸められるため、本来 `0` を返すべきところで誤って `1` を返す（実機 Node v18.20.4 で再現確認済み）。
  2. `vm.ts:544-545` は `sensors` マップに `number` が渡された場合、`quantizeFiniteNumberToFixed(raw)` で `10^-6` 単位へ丸める。これは仕様 3.2 節のセンサー種別ごとの粗量子化（角度 `0.001 rad`、位置 `0.001 m`、速度 `0.01 SI`、電流 `0.01 A`）とは異なるため、物理ループ側が誤って生の `number` を直接 `vm.step()` へ渡すと、仕様より 1,000〜10,000 倍高精細なセンサー値が VM に漏洩する。
- **修正方針**:
  - `roundHalfAwayFromZero` は `const floor = Math.floor(abs); const frac = abs - floor; const absRounded = frac >= 0.5 ? floor + 1 : floor;` のように `abs - floor` で比較する（`0.49999999999999994 - 0 === 0.49999999999999994 < 0.5` となり正確に `0` を返す）。
  - `vm.ts` 呼び出し契約では原則 `quantizeSensorToFixedPoint()` 済みの `bigint` のみを受け取る設計とするか、`number` 経路が「既に種別量子化済みの値を想定する」旨を明文化する。

---

### `CV-10 [MEDIUM]` `state-codec.ts` Tag 4 バイナリレイアウトの P0 凍結レイアウトとの差分固定（SC-02）

- **箇所**:
  - `packages/controller-vm/src/state-codec.ts:1-18, 60-69, 84-120`
- **内容**:
  - `state-codec.ts` は `(i64 drive, i64 brake)[actCount]` と `u32 x 4 cumulativeDiagCounts` をエンコードしており、SC-02 で指摘された「`drive` と `brake` の衝突」問題は技術的に正しく解決されている。
  - ただし P0 凍結文書 `docs/p0/state-layout-p0.json`（`outputLatches: u32 + f64[]`, `cumulativeDiagCount: u32`）とはバイナリ非互換な v1 形式であるため、`docs/p1/state-layout-p1.json` への正式固定とルールセットハッシュ紐付けが必要。
  - また `resolveActuatorValues`（lines 60-69）で `VmSnapshot` から `actuatorOrder` 省略時に `source.driveOutputs.map(([id]) => id)` を使っているが、`actuatorOrder` に重複 ID が渡された場合や `brakeOutputs` にのみ存在する ID がある場合の検証がない。

---

### `CV-11 [LOW]` `jcs.ts` の非プレーンオブジェクト暗黙変換と再帰深さガード不在

- **箇所**:
  - `packages/protocol/src/jcs.ts:115-162`
- **内容**:
  - `typeof value === 'object'` 分岐で `Array.isArray` 以外の全オブジェクトをプレーンレコードとして扱うため、`new Date()`, `new Map([['a', 1]])`, `new Set([1])`, `new Number(1)` などが例外なく `{}` に、`Uint8Array` が `{"0":...}` にシリアライズされる。
  - また循環参照は `seen` で検出しているが、非循環の極端なネストに対して深さ上限ガードがない（パイプライン上は `bounded-json.ts` の深さ 32 で保護されているが、単体ライブラリ利用時にスタックオーバーフローし得る）。

---

### `CV-12 [LOW]` `schema-validator.ts` で `/parts` 欠損・非配列時に `COMPUTER_REQUIRED` が重複発行される

- **箇所**:
  - `packages/protocol/src/schema-validator.ts:661-665, 908-914`
- **内容**:
  - 入力 JSON に `parts` キーがない、あるいは `parts: null` の場合、`parts` 自体の `SCHEMA_INVALID` に加えて `computerCount === 0` による `COMPUTER_REQUIRED`（`path: "/parts"`）も必ず追加発行される。`Array.isArray(value['parts'])` が真のときのみ `batteryCount` / `computerCount` を検査する方が診断ノイズが減る。

---

## 4. 推奨対応優先順位

1. **即時修正必須（P1 出口ゲート前）**: `CV-01`（`BATTERY_REQUIRED` 実装）、`CV-02`（診断の決定的ソート＋100件上限）、`CV-04`（`decodeVmStateSection` の OOM 防止境界チェック）、`CV-05`（`JSON_BYTE_LIMIT` / `JSON_SIZE_LIMIT` 統一）。
2. **P1 統合・P2 接続前に対応**: `CV-03`（`step()` 出力 Map の独立性確保）、`CV-06`（`vm.ts` 未知キー拒否と `isSafeInteger(tick)`）、`CV-07`（`restore()` 不変条件検証）、`CV-09`（`roundHalfAwayFromZero` の `abs - floor >= 0.5` 修正）。
3. **仕様明文化・整理**: `CV-08`（`[0, 0]` 退化区間と `fixed` 関節センサーの扱い）、`CV-10`（Tag 4 v1 レイアウトの ADR / `state-layout-p1.json` 固定）、`CV-11` / `CV-12`。
