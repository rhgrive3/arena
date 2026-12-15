# FORGE ARENA P1 独立交差検証レポート（Round 3 / 非実装者・QA観点）

- **検証担当**: Agent 9（独立 QA / 非実装者）
- **検証日時**: 2026-12-13
- **対象リポジトリ**: `worktree-p1/forge-arena`
- **対象指摘**: `docs/p1/review-round-2.md`（`R2-01`, `R2-02`, `R2-03`）
- **ソースコード変更**: なし（本レポートの作成のみ）

## 総合判定

| 検証項目 | 対象 | 判定 | 実測サマリー |
| --- | --- | --- | --- |
| 1. `R2-01` 最小剛体質量重複解消 & カスタム `ruleset` 反映 | `packages/assembly` (`mass-inertia.ts` / `assemble.ts`) | **PASS** | `body_1 = 0.0462 kg`（`< 0.05 kg`）・質量比 `166.80:1`（`> 100:1`）に対し、デフォルトでは `MIN_BODY_MASS` **1件のみ** + `MASS_RATIO_LIMIT` **1件のみ**（重複 0）。カスタム `ruleset`（`minDynamicBodyMassKg: 0.01`, `maxJointMassRatio: 200`）で `ok: true` を確認 |
| 2. `R2-02` S1 サーフェスアンカー違反の Stage 6/7 二重出力解消 | `packages/assembly` (`joints-anchors.ts` / `s1-unit.ts` / `assemble.ts`) | **PASS** | ホスト外表面から `1 mm` 離した S1 アンカー機体（初期距離 `0.30 m` 維持）に対し、返却エラー総数は **1件のみ**（`ANCHOR_MISMATCH`, `/joints/5/anchorA`）。Stage 6 / Stage 7 の二重出力ゼロ |
| 3. `R2-03` 600 KiB 高速拒否 & 512 KiB サロゲート境界 & P1 テスト import | `packages/protocol/src/bounded-json.ts` / `tests/**` | **PASS** | 600 KiB 末尾孤立サロゲート文字列を **0.067 ms** で `JSON_SIZE_LIMIT` 即時拒否。512 KiB ちょうど（`524,288 B`）の孤立サロゲート（エスケープ `\uD800`・生 `U+D800` 双方）は `JSON_SURROGATE_INVALID` を返却。P1 テスト群の `../../packages/.../src/...` インポートは **0 件** |
| 4. 回帰確認 | `vitest run` / `npm run verify:oracle:p1` | **PASS** | `vitest`: **27 files / 306 tests PASS**、`npm run verify:oracle:p1`: **PASS** |

## 項目別 独立検証結果

### 1. R2-01: `MIN_BODY_MASS` 単一出力およびカスタム `ruleset` 適用

- **テスト機体**:
  - `body_0`: `STEEL` `[0.16, 0.06, 0.10]` + `C1` + ヒンジ片側ハードウェア質量 = **`7.7060 kg`**
  - `body_1`: `AL6061` `[0.015, 0.02, 0.02]` + ヒンジ片側ハードウェア質量 = **`0.0462 kg`**（`< 0.05 kg`）
  - 関節質量比: `7.7060 / 0.0462 = 166.80:1`（`> 100:1`）
- **実測結果**:
  1. デフォルト `TERRAIN_OPEN_1_RULESET`（`minDynamicBodyMassKg: 0.05`, `maxJointMassRatio: 100`）:
     - `ok: false`
     - 返却エラー（計 2 件、重複なし）:
       - `MIN_BODY_MASS` (`path: "/bodies/body_1"`, `Dynamic rigid body "body_1" mass 0.0462kg is below ruleset minimum 0.05kg.`) — **1件のみ**
       - `MASS_RATIO_LIMIT` (`path: "/joints/1"`, `mass ratio 166.80:1 > 100:1`) — **1件のみ**
  2. カスタム `ruleset`（`{ ...TERRAIN_OPEN_1_RULESET, minDynamicBodyMassKg: 0.01, maxJointMassRatio: 200 }`）:
     - `ok: true`（`body_0 = 7.706 kg`, `body_1 = 0.0462 kg`）、エラー 0 件。
     - `mass-inertia.ts` のハードコード定数によってカスタム `ruleset` が阻害されないことを実証した。

### 2. R2-02: S1 スライダー外表面アンカー違反の二重出力解消

- **テスト機体**:
  - `fixtures/machines/boundary-valid.json` をベースに、S1 関節 `jS1Max` の `anchorA` をホスト `frame` 外表面（`x = 0.08`）から `1 mm` 離れた `[0.081, 0, 0]` へ移動し、子パーツ `s1Pod` も `[0.411, 0, 0]` へ平行移動（S1 初期距離は厳密に `0.30 m` のまま維持し、サーフェスアンカー違反のみを孤立）。
- **実測結果**:
  - `validateAndAssembleMachine` は `ok: false`、エラー総数 **1 件のみ** を返却:
    - `code: "ANCHOR_MISMATCH"`
    - `path: "/joints/5/anchorA"`
    - `message: 'Slider joint "jS1Max" anchorA must lie on the outer surface of host part "frame" (surface distance 1.000e-3m > 0.0005m).'`
  - Stage 6（`joints-anchors`）と Stage 7（`s1-unit`）の二重診断が発生しないことを確認した。

### 3. R2-03: `parseBoundedJson` の 600 KiB 高速拒否・512 KiB 境界・P1 テスト import

- **600 KiB 文字列（末尾に孤立サロゲート `\uD800` を含む）**:
  - `parseBoundedJson(str600k)` → `ok: false`, `codes: ["JSON_SIZE_LIMIT"]`, 実行時間 **`0.067 ms`**。
  - 全文字走査やサロゲート検査に先行してサイズ上限で高速拒否されることを確認。
- **512 KiB ちょうど（`524,288` バイト）の孤立サロゲート境界**:
  - エスケープ形式（末尾 `\uD800`, UTF-8 バイト長 `524,288`）→ `ok: false`, `codes: ["JSON_SURROGATE_INVALID"]`。
  - 生 UTF-16 形式（末尾 `U+D800`, UTF-8 バイト長 `524,288`）→ `ok: false`, `codes: ["JSON_SURROGATE_INVALID"]`。
- **P1 テスト群の `../../packages/.../src/...` 相対インポート走査**:
  - `grep -rnE "['\"](\.\./)+packages/[^'\"]+/src/" tests/` の実行結果:
    - **P1 テストファイルでのヒット: 0 件**（すべて `@forge-arena/*` 公開エントリ経由）。
    - ヒットした 4 行はいずれも P0 凍結テスト（`tests/conformance/cf01-determinism-checkpoint.test.ts`, `tests/perf/p0-benchmark.test.ts`, `tests/physics/ph14-max-scale.test.ts` の `packages/physics-probes/src/*` 参照）のみ。

### 4. 回帰確認

- **`./node_modules/.bin/vitest run`**: **27 test files passed (27) / 306 tests passed (306)**（失敗・スキップ 0）。
- **`npm run verify:oracle:p1`**: **`[PASS] P1 Python Oracle self-test passed!`**
  - Reference Rover: `mass=19.226 kg`, `cost=800 cr`, `bbox=[0.72, 0.42, 0.86]`, `bodies=5`
  - `rawMachineHash`: `43c42494849f7a5b3a9cebc8a8b64e4bb19029803d71157a681fa76c69cbd886`
  - `machineHash`: `5cfb9e3b459a59f4f6a8370f25dc7e6093dc21a1acadbe3dc5ee8d1a062aaf07`
  - `physicsHash`: `97fac46979cdcdc3c20db61985686f8c30a44193f4d64833f7b61fc8c8b74d4d`
  - `sinTable SHA-256`: `0cb98c4525df284dea8a57d7600078d9ea640c246e248112d340a7b7e41e6b44`

## 結論

`docs/p1/review-round-2.md` で指摘された `R2-01`・`R2-02`・`R2-03` の全項目が反例・境界実測で解消されたことを確認し、全 27 テストファイル（306 テスト）および Python オラクル回帰もすべて PASS しました。
