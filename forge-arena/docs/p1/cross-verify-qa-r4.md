# FORGE ARENA P1 Round 4 独立交差検証レポート（QA・実測観点）

- **担当**: Agent 9（独立QA / 非実装者）
- **対象リポジトリ**: `worktree-p1/forge-arena`
- **検証方針**: ソースコードは一切変更せず、最終候補コードに対する直接実測および回帰コマンド実行により検証。

---

## 検証結果サマリー

| 検証項目 | 対象 | 判定 | 実測概要 |
| --- | --- | --- | --- |
| **1. L-02** | `packages/assembly/src/assemble.ts` (`validateAndAssembleMachine`) | **PASS** | S1 初期距離を `0.30 m` から `+5 mm` / `-5 mm` / `+50 mm` ずらしても `ANCHOR_MISMATCH` は Stage 6 由来の **1 件のみ**（Stage 7 重複ゼロ） |
| **2. L-03** | `apps/web-worker/src/p1-validate-handler.ts` (`resolveConstRawTokens`) | **PASS** | `""`, `" "`, `"00"`, `"+0"`, `"-0"`, `"-1"`, `"01"`, `"1.5"`, `"1e2"`, `" 2"`, `"3 "`, `2^53`, `"__proto__"` および非文字列値をすべて無視し、正規非負整数キー `"0"`, `"12"` のみ受理 |
| **3. 回帰確認** | `vitest` / `verify:oracle:p1` / `audit:wasm` | **PASS** | `vitest`: 27 files / 306 tests PASS、`verify:oracle:p1`: PASS、`audit:wasm`: `pass: true` |

---

## 1. L-02 実測検証: S1 スライダー初期距離ずれの `ANCHOR_MISMATCH` 単一出力

### コード確認
- `packages/assembly/src/assemble.ts`（L522–535）の Stage 7 `validateAndBuildS1Unit(...)` 呼び出しにおいて、Stage 6（`joints-anchors.ts`）で実施済みの検証をスキップするため以下 3 フラグが明示設定されていることを確認:
  - `skipAxisAlignmentCheck: true`
  - `skipSurfaceAnchorCheck: true`
  - `skipSeparationCheck: true`

### 直接実測結果
`fixtures/machines/boundary-valid.json`（ベースラインは `ok: true`, `errors: 0`）の S1 スライダー `jS1Max`（`frame -> s1Pod`, `anchorA: [0.08, 0, 0]`, `anchorB: [-0.03, 0, 0]`, 初期 `s1Pod.pose.p = [0.41, 0, 0]`, 初期アンカー間距離 `0.300000 m`）に対し、`s1Pod.pose.p[0]` を X 軸方向へ変位させて `validateAndAssembleMachine` を実行した。

| ケース | 初期アンカー間距離 | `ok` | 総エラー数 | `ANCHOR_MISMATCH` 件数 | 出力診断（path / message） |
| --- | --- | --- | --- | --- | --- |
| ベースライン（`0 mm`） | `0.300 m` | `true` | `0` | `0` | なし |
| `+5 mm`（`s1Pod.pose.p[0] = 0.415`） | `0.305 m` | `false` | `1` | **`1`** | `/joints/5`: `Slider S1 joint "jS1Max" initial separation violates 0.30*n (axial=0.305000m, axialErr=0.005000m, lateralErr=0.000000m).` |
| `-5 mm`（`s1Pod.pose.p[0] = 0.405`） | `0.295 m` | `false` | `1` | **`1`** | `/joints/5`: `Slider S1 joint "jS1Max" initial separation violates 0.30*n (axial=0.295000m, axialErr=0.005000m, lateralErr=0.000000m).` |
| `+50 mm`（`s1Pod.pose.p[0] = 0.460`） | `0.350 m` | `false` | `1` | **`1`** | `/joints/5`: `Slider S1 joint "jS1Max" initial separation violates 0.30*n (axial=0.350000m, axialErr=0.050000m, lateralErr=0.000000m).` |

- 補足確認として `fixtures/machines/transformer-s1.json` の `sliderR`（`core -> podR`）でも `podR.pose.p[0]` を `+5 mm` / `-5 mm` 変位させたところ、`sliderR`（`/joints/7`）に対する `ANCHOR_MISMATCH` はいずれも Stage 6 由来の **1 件のみ**であり、Stage 7 側からの `s1Code: "S1_SEPARATION_ERROR"` による重複出力は一切発生しなかった。

---

## 2. L-03 実測検証: `resolveConstRawTokens` の正規非負整数キー厳格フィルタ

### コード確認
- `apps/web-worker/src/p1-validate-handler.ts`（L507–521）にて、`fromIr` が plain object（`Record<string, string>`）の場合に以下でフィルタリングされていることを確認:
  - `/^(?:0|[1-9]\d*)$/.test(key)`（正規非負整数文字列表現のみ許可）
  - `typeof raw === 'string'`（文字列値のみ許可）
  - `Number.isSafeInteger(idx)`（安全整数上限 `2^53 - 1` 超過を除外）

### 直接実測結果
`apps/web-worker/src/p1-validate-handler.ts` の `resolveConstRawTokens` をメモリ上でバンドル読み込み（ソース未改変）し、以下 3 ケースを直接実行した。

1. **混在 Record（own enumerable `"__proto__"` 含む）**:
   - 入力キー: `""`, `" "`, `"00"`, `"+0"`, `"-0"`, `"-1"`, `"01"`, `"1.5"`, `"1e2"`, `" 2"`, `"3 "`, `"9007199254740992"`（`Number.MAX_SAFE_INTEGER + 1`）, `"__proto__"`（`Object.defineProperty` で own enumerable として設定）, `"0": "100000.0000005"`, `"12": "42.125"`
   - 実測出力: `Map(2) { 0 => "100000.0000005", 12 => "42.125" }`
   - 結果: 非正規キー 13 種はすべて無視され、正規非負整数キー `"0"`, `"12"` のみ受理。
2. **正規キーに対する非文字列値**:
   - 上記に `"5": 12345`（number）を追加。
   - 実測出力: `Map(2) { 0 => "100000.0000005", 12 => "42.125" }`（`"5"` は除外）。
3. **無効キーのみの Record でのフォールバック**:
   - 入力 Record: `{"": "1", " ": "2", "00": "3", "+0": "4", "__proto__": "5"}`
   - 入力 JSON: `{"controller":{"program":[{"op":"const","dst":0,"value":7.000001}]}}`
   - 実測出力: `Map(1) { 0 => "7.000001" }`（`tokensFromIr.size === 0` により `parseBoundedJson` フォールバックへ安全に移行）。

---

## 3. 回帰確認（全 3 コマンド）

### 3.1 `npx vitest run`
- **結果**: **PASS**
- **内訳**: `Test Files 27 passed (27)` / `Tests 306 passed (306)`（所要時間 `74.48s`）

### 3.2 `npm run verify:oracle:p1`
- **結果**: **PASS**（`[PASS] P1 Python Oracle self-test passed!`）
- **主要出力**:
  - `Reference Rover: mass=19.226 kg, cost=800 cr, bbox=[0.72, 0.42, 0.86], bodies=5`
  - `rawMachineHash:  43c42494849f7a5b3a9cebc8a8b64e4bb19029803d71157a681fa76c69cbd886`
  - `machineHash:     5cfb9e3b459a59f4f6a8370f25dc7e6093dc21a1acadbe3dc5ee8d1a062aaf07`
  - `physicsHash:     97fac46979cdcdc3c20db61985686f8c30a44193f4d64833f7b61fc8c8b74d4d`
  - `sinTable SHA256: 0cb98c4525df284dea8a57d7600078d9ea640c246e248112d340a7b7e41e6b44`

### 3.3 `npm run audit:wasm`
- **結果**: **PASS**（`"pass": true`）
- **主要出力**:
  - `wasmPath`: `node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm`
  - `byteLength`: `3105893` / `sha256`: `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`
  - `functionCount`: `2939`, `sharedMemoryCount`: `0`, `simdOpcodesDetected`: `0`, `relaxedSimdPresent`: `false`, `atomicOpcodes`: `0`, `disallowedImports`: `[]`, `decodeErrors`: `[]`

---

## 結論

Round 4 の最終候補において、`L-02`・`L-03` の修正および全回帰ゲート（`vitest` 27 ファイル / 306 テスト、`verify:oracle:p1`、`audit:wasm`）はすべて **PASS** であり、新たな不一致・回帰は検出されなかった。
