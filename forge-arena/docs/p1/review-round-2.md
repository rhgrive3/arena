# FORGE ARENA P1 Round 2 ゼロベース独立敵対的レビュー

- **担当**: Agent 10（辛口独立敵対的レビュアー・非実装）
- **対象リポジトリ**: `/working_dir/c_972b5d75548a56db/worktree-p1/forge-arena`
- **基準仕様**: `FORGE_ARENA_design_v1.3.md`（1.1, 3, 4, 5, 6.3, 7, 8.1, 9, 9.1, 10.4, 12, 13, 14.1–14.6）
- **参照契約**: `docs/p0/state-layout-p0.json`, `docs/p1/state-layout-p1.json`, `docs/p1/review-round-1.md`
- **比較ベース**: `git diff c975ae6e011e4a1c188004b6daeae940497e786e`
- **検証方法**: 独立環境での全コマンド直接実実行 + ゼロベース全コード再監査

---

## 1. 独立実測結果（本レビュアー環境での直接実行）

| コマンド | 結果 | 実測概要 |
|---|---|---|
| `npm run typecheck` | **PASS** | `tsconfig.json` & `tsconfig.tests.json` エラー 0件 |
| `npm run verify:oracle:p1` | **PASS** | Reference Rover 19.226kg / 800cr / `[0.72, 0.42, 0.86]` / 5剛体 / 3階層ハッシュ / 4096点sinテーブル一致 |
| `npm run verify:oracle` | **PASS** | P0統一オラクル（PH01/02/04/05/Sec6.2）全合格 |
| `npx vitest run` | **PASS** | **27/27 ファイル・303/303 テスト合格**（65.44s、P0回帰・CF01/05/06/08/12・PH01–06/14・P1ベンチ・Fuzz含む） |
| `node tests/e2e/run-browser-p1.mjs --mode=integrated` | **PASS** | 実 Chromium（WebGL無効, `SecureContext: true`, Module Web Worker 2）で全6フィクスチャ検証・Worker内 `probeVmTicks: 10`・`epoch 1->2` / `staleRun` 破棄通過 |
| 禁止超越関数 grep（P1コア全ファイル） | **PASS** | `Math.sin`/`cos`/`tan`/`asin`/`acos`/`atan`/`atan2`/`exp`/`log`/`pow`/`cbrt` の実呼び出し **0件** |
| 越境相対パス grep（`packages/*/src`, `apps/*/src`） | **PASS** | プロダクションコード内の `../../` 越境インポート **0件** |

---

## 2. 総合判定・100点採点ルーブリック

**総合判定: 合格（GO — 全必須ゲート合格、CRITICAL 0 / HIGH 0、残存 MEDIUM 1 / LOW 2）**  
**総合スコア: 95 / 100 点**（Round 1: 62 / 100 点 → **+33点改善**）

※厳格ルールに従い、妥当な残存指摘が3件あるため 100/100 とはせず、該当分を正確に減点した。

| 評価項目 | 配点 | 減点 | 得点 | 残存指摘 |
|---|---:|---:|---:|---|
| 1. 仕様網羅 / 入力・catalog | 25 | -3 | **22** | `R2-01` (-3) |
| 2. 組立・工学・数値 | 25 | -1 | **24** | `R2-02` (-1) |
| 3. VM意味論・決定性 | 25 | 0 | **25** | なし |
| 4. ブラウザ・性能・資源 | 15 | 0 | **15** | なし |
| 5. 保守性・再現性・patch品質 | 10 | -1 | **9** | `R2-03` (-1) |
| **合計** | **100** | **-5** | **95** | **CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 2** |

### 必須ゲート判定一覧

| 必須ゲート | 判定 | 根拠 |
|---|---|---|
| P0契約・非破壊性（Tag 4 `stateDigest` 契約含む） | **PASS** | `docs/p0/state-layout-p0.json` 無変更。`docs/p1/state-layout-p1.json`（`ADR-P1-STATE-TAG4`）で正式定義し、`state-codec.ts` の確保前境界検査・値域検査・契約照合テストを完備 |
| 新規外部 npm 依存ゼロ・P0既存ファイル影響最小性 | **PASS** | `package-lock.json` に外部依存追加 0件。P0変更は11ファイル（+317/-8行）の配線・テスト追加のみ、全P0テスト合格 |
| VM固定小数点算術・`constRawTokens`・奇周期三角関数テーブル | **PASS** | `constRawTokens` が `MachineIR` / `ControllerVm` / `p1-validate-handler.ts` まで無損失伝搬され、`100000.0000005 -> 100_000_000_001n` の統合回帰テスト通過 |
| 決定性コアのブラウザ非依存性（JS超越関数ゼロ） | **PASS** | `interference.ts` 定数テーブル化、`s1-unit.ts` 代数式化、`collision-exclusion.ts` 純Horner `detSinCos` 化により実呼び出し 0件 |
| 全自動テスト・Pythonオラクル・実ブラウザE2E実測 | **PASS** | 本環境で `typecheck` / `vitest (303/303)` / 両Pythonオラクル / 実Chromium P1 E2E すべて直接実測合格 |

---

## 3. Round 1 全12件の修正確認マトリクス

| ID | 重要度 | 判定 | 確認根拠 |
|---|---|---|---|
| `R1-01` | CRITICAL | **解消** | `docs/p1/state-layout-p1.json` 新設（`ADR-P1-STATE-TAG4`, `p0FrozenContractUntouched: true`）。`state-codec.ts:180-294` で配列確保前に `regCount<=128`, `actCount<=32`, 厳密長・値域・`DIAG_VALID_MASK` を検証。`p1-controller-vm.test.ts:777` に契約照合テスト追加 |
| `R1-02` | HIGH | **解消** | `assemble.ts:140, 848` で `constRawTokens` を保持・伝搬し、`p1-validate-handler.ts:749-761` で `ControllerVm` へ直接供給。`cf05-cf06-cf08-cf12.test.ts:446` に `100000.0000005` 統合回帰テスト追加 |
| `R1-03` | HIGH | **解消** | `collision-exclusion.ts:49, 283` で `AXIAL_PLANE_FLUSH_EPS_M = 1e-9` に厳格化し、負の軸方向ギャップは必ず Proof 2（回転掃引判定）へ遷移 |
| `R1-04` | HIGH | **解消** | `interference.ts:158-223` を事前計算リテラル定数化、`s1-unit.ts:310` を代数式 `sqrt(2*(1-d))` 化、`collision-exclusion.ts:115-150` を純多項式 `detSinCos` 化（P1コア全体で超越関数 0件） |
| `R1-05` | MEDIUM | **解消** | `catalog-data.ts:473-542` & `geometry.ts:207-235` で BigInt 有理十進演算 `decimalToRational` + `ceilRationalToNumber` へ移行し、`mass-inertia.ts` の重複ヘルパーを削除 |
| `R1-06` | MEDIUM | **一部残存** | エラーコード透過（`PipelineErrorCode`）と `maxMassKg`/`maxEnvelopeM`/`maxDynamicRadiusM` の一本化は解消したが、`mass-inertia.ts` に `MIN_BODY_MASS_KG` / `MAX_JOINT_MASS_RATIO` のハードコードが残存（→ **`R2-01`**） |
| `R1-07` | MEDIUM | **一部残存** | 許容差 `ANCHOR_SURFACE_TOL_M = 0.0005` 統一と `quatFromXAxis` 単一化は解消したが、Stage 6 と Stage 7 の S1 サーフェスアンカー二重チェックが残存（→ **`R2-02`**） |
| `R1-08` | MEDIUM | **解消** | `apps/web/src/main.ts:295-308` で Worker `error` 応答を `pendingValidations` へ即座に解決。`run-browser-p1.mjs:256-302, 513` で実 Worker 内 `probeVmTicks: 10` および `RUN_ALREADY_ACTIVE` 応答を検証 |
| `R1-09` | MEDIUM | **一部残存** | プロダクションコード（`packages/*/src`, `apps/*/src`）の越境相対パス・重複関数は完全解消。テストファイル群に `../../packages/.../src/...` が残存（→ **`R2-03`**） |
| `R1-10` | MEDIUM | **一部残存** | `sensor-quantize.ts:93-136` の BigInt 厳密量子化・事前飽和は完全解消。`bounded-json.ts:1017-1036` はサロゲート誤分類を解消したが走査順の DoS 最適化余地あり（→ **`R2-03`**） |
| `R1-11` | LOW | **解消** | `node_modules` 配置済み・全検証コマンド直接再現成功 |
| `R1-12` | LOW | **解消** | `constRawTokens` 統合テスト・`state-layout-p1.json` 照合テスト・`RUN_ALREADY_ACTIVE` 検証が追加済み |

---

## 4. Round 2 残存指摘一覧（全3件）

### `R2-01` [MEDIUM] `mass-inertia.ts` にハードコードされた `MIN_BODY_MASS_KG` / `MAX_JOINT_MASS_RATIO` が残存し、`MIN_BODY_MASS` 重複エラーとカスタム `ruleset` 無視が発生
- **箇所**: `packages/assembly/src/mass-inertia.ts:510-522, 634-649`, `packages/assembly/src/assemble.ts:572-579, 649-662`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 8.1節, 12節（診断非重複・`AssembleMachineOptions.ruleset` 契約）
- **問題と反例**:
  1. `mass-inertia.ts:510` は固定定数 `MIN_BODY_MASS_KG` (`0.05`) で `{ code: 'MIN_BODY_MASS', path: '/bodies/${bodyId}', message: 'Rigid body "..." mass ...kg is below minimum 0.05kg.' }` を発行し、続けて `assemble.ts:650` も `ruleset.minDynamicBodyMassKg` で `{ code: 'MIN_BODY_MASS', path: '/bodies/${bodyId}', message: 'Dynamic rigid body "..." mass ...kg is below ruleset minimum 0.05kg.' }` を発行する。メッセージ文字列が異なるため `finalizeErrors` の重複排除キー（`code\0path\0message`）を通過し、**同一剛体の軽量違反に対して `MIN_BODY_MASS` が2件重複出力される**。
  2. `options.ruleset` で `minDynamicBodyMassKg: 0.01` や `maxJointMassRatio: 200` を指定しても、`mass-inertia.ts:510, 634` が固定定数で拒否するためカスタム `ruleset` が効かない。
- **減点**: -3点（仕様網羅/入力・catalog）
- **根本修正方針**: `mass-inertia.ts` から `MIN_BODY_MASS_KG` と `MAX_JOINT_MASS_RATIO` のハードコード検証を外し、`assemble.ts` Stage 12 の `ruleset` 検証へ一本化する（または `computeMassAndInertia` に `ruleset` 上限を渡し、`assemble.ts:649-662` の重複ループを削除する）。

---

### `R2-02` [LOW] S1 サーフェスアンカー検証が Stage 6 (`joints-anchors.ts`) と Stage 7 (`s1-unit.ts`) で二重実行され、異コード・異パスの2件が同時出力される
- **箇所**: `packages/assembly/src/joints-anchors.ts:439-465`, `packages/assembly/src/s1-unit.ts:402-415`, `packages/assembly/src/assemble.ts:500-540`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 5節, 12節
- **問題と反例**:
  - 許容差自体は `0.0005 m` に統一されたが、S1 スライダーのアンカーがホスト外表面から `1 mm` 離れた機体を入力すると、Stage 6 が `{ code: 'ANCHOR_MISMATCH', path: '/joints/0/anchorA' }` を出し、Stage 7 が `{ code: 'SURFACE_GAP', path: '/joints/0' }` を追加出力するため、単一原因に対してコード・パスが異なる2件の診断が重複発生する。
- **減点**: -1点（組立・工学・数値）
- **根本修正方針**: `validateAndBuildS1Unit` に `skipSurfaceAnchorCheck?: boolean` を追加して `assemble.ts` からは `true` を渡すか、S1 サーフェスアンカー検証を Stage 6/7 のいずれか片方へ一本化する。

---

### `R2-03` [LOW] `parseBoundedJson(string)` の 512 KiB 長さ検査前の全文字走査、および P1 テスト群の `../../packages/.../src/...` 相対パス残存
- **箇所**: `packages/protocol/src/bounded-json.ts:1017-1036`, `tests/unit/p1-*.test.ts`, `tests/property/p1-metamorphic-fuzz.test.ts`
- **根拠**: `FORGE_ARENA_design_v1.3.md` 3.2節（512 KiB 事前拒否）、モジュール境界規約
- **問題**:
  1. `bounded-json.ts:1017` は `input.length > MAX_JSON_BYTES` より前に `findLoneSurrogateIndex(input)` を実行するため、数MB超の文字列入力でも全文字走査してからサイズ超過を返す。有効 UTF-16 では常に `utf8Bytes >= input.length` が成立するため、先に `input.length > MAX_JSON_BYTES` を弾き、次に `findLoneSurrogateIndex(input)`、最後に `TextEncoder().encode()` のバイト長検査を行う順が安全かつ `JSON_SURROGATE_INVALID` 優先性も維持できる。
  2. プロダクションコードの越境相対パスは 0 件に改善されたが、P1 テスト7ファイルに `../../packages/.../src/...` が 22 箇所残存している。
- **減点**: -1点（保守性・再現性・patch品質）
- **根本修正方針**: `bounded-json.ts` の string 経路の検査順を `input.length > MAX_JSON_BYTES` → `findLoneSurrogateIndex` → `TextEncoder().encode()` に整え、P1 テストの公開 API インポートを `@forge-arena/*` へ統一する。
