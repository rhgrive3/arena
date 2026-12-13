# FORGE ARENA P1 Round 3 ゼロベース独立敵対的フルレビュー

- **担当**: Agent 10（辛口独立敵対的レビュアー・非実装）
- **対象リポジトリ**: `/working_dir/c_972b5d75548a56db/worktree-p1/forge-arena`
- **基準仕様**: `FORGE_ARENA_design_v1.3.md`（1.1, 3, 4, 5, 6.3, 7, 8.1, 9, 9.1, 10.4, 12, 13, 14.1–14.6）
- **参照契約**: `docs/p0/state-layout-p0.json`, `docs/p1/state-layout-p1.json`, `docs/p1/adversarial-hazards-p1.md`, `docs/p1/review-round-1.md`, `docs/p1/review-round-2.md`
- **比較ベース**: `git diff c975ae6e011e4a1c188004b6daeae940497e786e`
- **検証方法**: 独立環境での全6系統コマンド直接実実行 ＋ Round 2残存指摘3件・Agent 1参考メモの根本修正確認 ＋ 全P1パッケージ・Worker・テスト・契約文書のゼロベース再監査

---

## 1. 独立実測結果（本レビュアー環境での直接実行）

| # | 検証コマンド / 監査項目 | 結果 | 実測値・詳細 |
|---|---|---|---|
| 1 | `npm run typecheck` | **PASS** | `tsc -p tsconfig.json --noEmit && tsc -p tsconfig.tests.json --noEmit` エラー 0件 |
| 2a | `npm run verify:oracle:p1` | **PASS** | Reference Rover: `mass=19.226 kg`, `cost=800 cr`, `bbox=[0.72, 0.42, 0.86]`, `bodies=5` / `rawMachineHash=43c42494849f7a5b3a9cebc8a8b64e4bb19029803d71157a681fa76c69cbd886` / `machineHash=5cfb9e3b459a59f4f6a8370f25dc7e6093dc21a1acadbe3dc5ee8d1a062aaf07` / `physicsHash=97fac46979cdcdc3c20db61985686f8c30a44193f4d64833f7b61fc8c8b74d4d` / `sinTable SHA256=0cb98c4525df284dea8a57d7600078d9ea640c246e248112d340a7b7e41e6b44` |
| 2b | `npm run verify:oracle` | **PASS** | `oracle_version: 1.0-unified`, `overall_status: PASS`, `has_scipy: true`, `non_finite_issues: []`（`PH01`, `PH02`, `PH04`, `PH05`, `SEC6_2`, `SEC6_2_5_BRAKE`, `SEC6_2_ANGVEL_CLAMP_188_5` 全合格） |
| 3 | `npx vitest run` | **PASS** | **27 / 27 テストファイル合格・306 / 306 テスト合格**（所要 `76.02s`、Round 2の303件から回帰テスト+3件純増） |
| 4 | `node tests/e2e/run-browser-p1.mjs --mode=integrated` | **PASS** | Vite本番ビルド（`96 modules`, `4.13s`, `worker 201.66 kB`, `index 313.82 kB`, `rapier_wasm3d_bg.wasm 3,105.89 kB`）＋実 Chromium（`/usr/bin/chromium`, WebGL無効, `SecureContext: true`, `Workers: 2`）で全チェック通過:<br>・Reference Rover: `19.226 kg, 800 cr (29.50 ms)`<br>・Walker (4-leg): `17.7652 kg, 477 cr (10.70 ms)`<br>・Transforming S1: `28.2489 kg, 495 cr (25.50 ms)`<br>・Gait 12-Joint: `30.6588 kg, 842 cr (14.80 ms)`<br>・Max-Scale 128: `128p / 48b / 128c (72.50 ms)`<br>・Boundary Valid: `5.622134 kg, 99 cr (12.40 ms)`<br>・Epoch/RunId: `epoch 1 -> 2`, `guardStats={"discardedStaleEpochCount":1,"discardedStaleRunCount":1}` |
| 5 | `git diff c975ae6e011e4a1c188004b6daeae940497e786e --stat` | **PASS** | 変更P0既存ファイルは最小 **11ファイル（`317 insertions(+), 8 deletions(-)`）**のみ。`package.json`（+4行: `e2e:p1`, `verify:oracle:p1` スクリプト追加のみ）、`package-lock.json`（+50行: ローカルworkspaceリンクのみ、**新規外部 npm 依存 0件**）、`docs/p0/*` 無変更 |
| 6a | 禁止超越関数 grep（`packages/{protocol,catalog,assembly,controller-vm}/src`, `apps/web-worker/src/p1-validate-handler.ts`） | **PASS** | `Math.sin`/`cos`/`tan`/`asin`/`acos`/`atan`/`atan2`/`exp`/`log`/`log2`/`log10`/`pow`/`cbrt`/`sinh`/`cosh`/`tanh` の実呼び出し **0件** |
| 6b | 越境相対 import grep（`../../`） | **PASS** | プロダクションコード（`packages/*/src`, `apps/*/src`）**0件**。P1テスト全ファイル **0件**（`tests/` 全体に残るのは無変更のP0既存テスト4箇所のみ: `cf01-determinism-checkpoint.test.ts:15,41`, `p0-benchmark.test.ts:15`, `ph14-max-scale.test.ts:7`） |

---

## 2. 総合判定・100点採点ルーブリック

**総合判定: 合格（GO — 全必須ゲート PASS、残存指摘 0件: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 0）**  
**総合スコア: 100 / 100 点**（Round 1: 62 → Round 2: 95 → **Round 3: 100 / 100**）

| 評価項目 | 配点 | 減点 | 得点 | 残存指摘 |
|---|---:|---:|---:|---|
| 1. 仕様網羅 / 入力・catalog | 25 | 0 | **25** | なし（`R2-01` 根本解消・回帰テスト実証済み） |
| 2. 組立・工学・数値 | 25 | 0 | **25** | なし（`R2-02` 根本解消・回帰テスト実証済み） |
| 3. VM意味論・決定性 | 25 | 0 | **25** | なし（Agent 1参考メモ `Record` 対応含む全経路検証済み） |
| 4. ブラウザ・性能・資源 | 15 | 0 | **15** | なし（実Chromium統合E2E・Epoch/RunId破棄・予算内実測） |
| 5. 保守性・再現性・patch品質 | 10 | 0 | **10** | なし（`R2-03` 根本解消・新規外部依存0・P0非破壊） |
| **合計** | **100** | **0** | **100** | **残存指摘 0件** |

### 必須ゲート判定一覧（全項目合格前提・相殺禁止）

| 必須ゲート | 判定 | 確認根拠 |
|---|---|---|
| P0契約・非破壊性（Tag 4 `stateDigest` 契約含む） | **PASS** | `docs/p0/state-layout-p0.json` は完全凍結維持。`docs/p1/state-layout-p1.json`（`ADR-P1-STATE-TAG4`, `basePayloadByteLength=28`, `regCount<=128`, `actCount<=32`, `diagFlagsValidMask=15`）と `packages/controller-vm/src/state-codec.ts`（確保前境界検査・厳密長・値域検査）が1バイト単位で整合 |
| 新規外部 npm 依存ゼロ・P0既存ファイル影響最小性 | **PASS** | `git diff c975ae6e... --stat` でP0変更は11ファイル（+317/-8行）に極小化、新規外部パッケージ追加 0件、全P0テスト・P0オラクル合格 |
| VM固定小数点算術・`constRawTokens`・奇周期三角関数テーブル | **PASS** | `constRawTokens` が `assembly` / `ir.controller`（`Map`・`Record` 両対応） / `parseBoundedJson` フォールバック経由で `ControllerVm` へ無損失伝搬。4096点sinテーブルSHA-256がPythonオラクルとビット一致 |
| 決定性コアのブラウザ非依存性（JS超越関数ゼロ・Node APIゼロ） | **PASS** | 禁止超越関数 grep 0件、`window`/`document`/`three`/`node:`/`Date.now`/`Math.random` 0件、`architecture-deps.test.ts` 通過 |
| 全自動テスト・両Pythonオラクル・実ブラウザE2E実測 | **PASS** | 本環境で `typecheck` / `verify:oracle:p1` / `verify:oracle` / `vitest (27/27, 306/306)` / 実Chromium P1統合E2E すべて直接実測 PASS |

---

## 3. Round 2 残存指摘3件 ＋ Agent 1 参考メモの根本解消監査

| ID | 重要度 | 判定 | 実コード・回帰テストによる確認根拠 |
|---|---|---|---|
| `R2-01` | MEDIUM | **根本解消** | `packages/assembly/src/mass-inertia.ts:63-71, 210-212, 524, 648` に `MassInertiaOptions`（`minDynamicBodyMassKg`, `maxJointMassRatio`, `skipRulesetMassChecks`）を導入し、`packages/assembly/src/assemble.ts:574-583` が `{ skipRulesetMassChecks: true }` を渡すことで、Stage 12（`assemble.ts:655-692`）を `MIN_BODY_MASS` / `MASS_RATIO_LIMIT` の単一権威（Single Source of Truth）へ一本化。`tests/unit/p1-interference-s1.test.ts:663-691` にて、(1) 既定ルールセットで両エラーが重複せず厳密に1件ずつ出ること、(2) 緩和カスタム `ruleset`（`minDynamicBodyMassKg: 0.01`, `maxJointMassRatio: 400`）で `ok: true` になることを実実行で確認 |
| `R2-02` | LOW | **根本解消** | `packages/assembly/src/s1-unit.ts:92, 266, 405` に `skipSurfaceAnchorCheck?: boolean` を追加し、`packages/assembly/src/assemble.ts:511-534` が `skipAxisAlignmentCheck: true` と併せて `skipSurfaceAnchorCheck: true` を渡すことで、S1 外表面アンカー距離検査（`ANCHOR_SURFACE_TOL_M = 0.0005m`）を Stage 6（`joints-anchors.ts:438-465`）へ一本化。`tests/unit/p1-interference-s1.test.ts:693-716` にて、1mm オフサーフェス S1 アンカーが `/joints/\d+/anchorA` の `ANCHOR_MISMATCH` を厳密に1件のみ発行し、`SURFACE_GAP` の二重出力がないことを実実行で確認 |
| `R2-03` | LOW | **根本解消** | **(a) DoS 事前拒否順序**: `packages/protocol/src/bounded-json.ts:1014-1038` にて `if (input.length > MAX_JSON_BYTES)` を `findLoneSurrogateIndex(input)` より前に O(1) 検査する順序へ修正（有効UTF-16では常に `utf8Bytes >= input.length` のため数学的に安全）。`tests/unit/p1-bounded-json.test.ts:345-375` にて `<= 512 KiB` 境界の孤立サロゲートが `JSON_SURROGATE_INVALID` を返し、`600 KiB` 末尾孤立サロゲートが即座に `JSON_SIZE_LIMIT` を返すことを実実行で確認。<br>**(b) 越境相対パス解消**: P1 テスト群の `../../packages/.../src/...` 22箇所をすべて公開パッケージ名 `@forge-arena/*` へ統一済み（P1テスト残存 0件） |
| Agent 1 参考メモ | INFO | **根本解消** | `apps/web-worker/src/p1-validate-handler.ts:487-535` の `resolveConstRawTokens` が、(1) `assembly.constRawTokens` (`Map`)、(2) `assembly.ir.controller.constRawTokens`（`Map` および JSON シリアライズ境界を越えたプレーン `Record<string, string>` の双方に対応し、非負整数キーを `Map<number, string>` へ復元）、(3) `parseBoundedJson` + `getRawNumberAtPointer` フォールバックの3段解決を実装していることを確認 |

---

## 4. ゼロベース再監査チェック結果（リグレッション・新規欠陥の有無）

Round 2 以降の修正に伴う副作用・退行および未検出の仕様逸脱がないか、以下をゼロベースで再点検した。

1. **入力境界・JCS・Catalog (`packages/protocol`, `packages/catalog`)**:
   - `bounded-json.ts` の 512 KiB 検査順序変更により、`<= 512 KiB` のマルチバイト UTF-8 超過（UTF-16長 `<= 524,288` かつ UTF-8 バイト長 `> 524,288`）は引き続き `TextEncoder().encode()` 後のバイト長検査で `JSON_SIZE_LIMIT` へ正しく落ち、かつ孤立サロゲート検出も壊れていない。
   - 数値精度・十進有理演算・`machine.schema.json`・RFC 8785 JCS・3階層ハッシュ（`rawMachineHash` / `machineHash` / `physicsHash`）すべて Python オラクルと一致。
2. **組立パイプライン・工学計算 (`packages/assembly`)**:
   - `mass-inertia.ts` の `skipRulesetMassChecks: true` 指定時でも、単体呼び出し（デフォルト `false`）の既存安全弁は保持されており、かつ `assembleMachine` 経路では Stage 12 がカスタム `ruleset` を正しく適用するため契約の二面性・重複エラーが完全に解消された。
   - `s1-unit.ts` の `skipSurfaceAnchorCheck: true` 指定時でも、単体呼び出し互換を保ちつつ `assembleMachine` 経路の重複診断を排除済み。
   - `tests/unit/p1-interference-s1.test.ts` を含む全テストで、既存アサーションの緩和やテストスキップは一切ない（303 → 306 テスト純増）。
3. **Controller VM・Tag 4 状態シリアライズ (`packages/controller-vm`, `docs/p1/state-layout-p1.json`)**:
   - `state-codec.ts` の定数（`STATE_TAG_CONTROLLER_VM = 4`, `STATE_TAG4_HEADER_BYTES = 6`, `STATE_TAG4_BASE_PAYLOAD_BYTES = 28`）・ペイロード長式（`4 + regCount * 8 + 4 + actCount * 16 + 20`）・確保前境界検査（`regCount <= 128`, `actCount <= 32`）・値域検査（`[-10^12, +10^12]`, `drive [-10^6, +10^6]`, `brake [0, +10^6]`, `diagFlags & ~0x0F === 0`）が `docs/p1/state-layout-p1.json` と完全一致。
4. **Worker ライフサイクル・実ブラウザ統合 (`apps/web-worker`, `apps/web`)**:
   - `worker.ts` の `init` での単調増加 epoch 検査（stale/duplicate `init` 拒否）、`validate` の `activeRunId` 排他（`RUN_ALREADY_ACTIVE`）および stale epoch 破棄、`main.ts` の `error` 応答ハンドル、実 Chromium 統合 E2E の全6フィクスチャ（最大規模 128p/48b/128c で `72.50 ms`）まで問題なし。

---

## 5. 残存指摘一覧

**0件（妥当な残存指摘なし）**

以上をもって、FORGE ARENA P1 実装は全必須ゲート合格・残存指摘 0件・**100 / 100 点（GO）**と判定する。
