# FORGE ARENA P1 Round 3 独立交差検証レポート（契約 / 境界 / コード品質）

- **検証担当**: Agent 4（`@forge-arena/catalog` 担当・非実装者としての独立監査）
- **対象リポジトリ**: `/working_dir/c_972b5d75548a56db/worktree-p1/forge-arena`
- **監査対象**:
  1. `packages/assembly/src/mass-inertia.ts`, `packages/assembly/src/s1-unit.ts`, `packages/assembly/src/assemble.ts`（R2-01, R2-02）
  2. `packages/protocol/src/bounded-json.ts`（R2-03）
  3. `apps/web-worker/src/p1-validate-handler.ts`（`resolveConstRawTokens`）
  4. P1 テスト群およびプロダクションコード全体（越境相対 import・デッドコード・不整合）
- **実行確認テスト（read-only）**:
  - `npx vitest run tests/unit/p1-*.test.ts tests/unit/architecture-deps.test.ts tests/conformance/cf05-cf06-cf08-cf12.test.ts`: **8 files / 165 tests PASS**
  - `npx vitest run tests/perf/p1-benchmark.test.ts tests/property/p1-metamorphic-fuzz.test.ts`: **2 files / 6 tests PASS**
  - 合計: **10 test files / 171 tests PASS**（ソースコード変更なし）

---

## 総合判定サマリ

**総合判定: PASS（Blocker / High / Medium: 0 件、Low: 4 件）**

Round 2 で修正された `R2-01`・`R2-02`・`R2-03` および越境相対 import 排除はいずれも主要要件を満たしており、リリース阻害要因は検出されなかった。以下 4 件の軽微（Low）なエッジケース・表記整合の所見のみ記録する。

| 監査項目 | 判定 | 指摘内訳 | 要点 |
|---|---|---|---|
| 1a. R2-01 (`MIN_BODY_MASS` / `MASS_RATIO_LIMIT`) | **PASS** | Low: 1 (`L-01`) | `skipRulesetMassChecks: true` により Stage 12 へ完全一元化・カスタム ruleset 反映・非重複を確認。旧 JSDoc コメント残存と `details.partIds` 差異のみ軽微。 |
| 1b. R2-02 (`skipSurfaceAnchorCheck`) | **PASS** | Low: 1 (`L-02`) | S1 サーフェスアンカー二重診断は直接呼出・パイプライン双方で解消。一方、S1 初期距離（`0.30*n`）は Stage 6/7 間で二重 `ANCHOR_MISMATCH` が残存。 |
| 2. R2-03 (`bounded-json.ts` 境界・サロゲート) | **PASS** | 0 件（注記のみ） | `length > 524288` → `findLoneSurrogateIndex` → `TextEncoder` → `byteLength > 524288` → BOM の順序は数学的に健全で、512 KiB 境界の誤分類を完全解消。 |
| 3. `resolveConstRawTokens` | **PASS** | Low: 1 (`L-03`) | `Map`/`Record` 両対応かつプロトタイプ汚染耐性あり。ただし `Number(key)` の暗黙変換により `""`, `" "`, `"00"`, `"+0"` 等の非正規キーが `0` として通過する。 |
| 4. 越境相対 import・デッドコード・不整合 | **PASS** | Low: 1 (`L-04`) | P1 プロダクションコード・P1 テスト群ともに越境相対 import 0 件。`tests/python/__pycache__/*.pyc` の残存物のみ清掃推奨。 |

---

## 1. `packages/assembly` 監査（R2-01 / R2-02）

### 1.1 R2-01: `MIN_BODY_MASS` / `MASS_RATIO_LIMIT` の一元化・カスタム ruleset 反映・非重複

- **確認結果（PASS）**:
  - `packages/assembly/src/assemble.ts:575-583` で `computeMassAndInertia(..., { skipRulesetMassChecks: true })` を呼び出し、Stage 9 での重複発火を抑止している。
  - Stage 12（`assemble.ts:655-692`）が `ruleset.minDynamicBodyMassKg` および `ruleset.maxJointMassRatio` を単一の真実源として参照しており、カスタム ruleset を渡した場合も正確に反映される。
  - `computeMassAndInertia` を直接単体呼び出しした場合は `skipRulesetMassChecks` のデフォルトが `false` であり、`options?.minDynamicBodyMassKg ?? MIN_BODY_MASS_KG` および `options?.maxJointMassRatio ?? MAX_JOINT_MASS_RATIO` が機能する（`mass-inertia.ts:210-212, 524, 648`）。
  - **エッジケース検証**:
    - ちょうど境界値（`body.massKg === ruleset.minDynamicBodyMassKg`、`ratio === ruleset.maxJointMassRatio`）では `±1e-12` 許容により浮動小数点ノイズによる偽陽性は起きない。
    - `minMass === 0` の異常系では `ratio = Infinity` となり確実に `MASS_RATIO_LIMIT` が発火する。
- **[L-01 / Low] `mass-inertia.ts` の旧 JSDoc 残存および `details.partIds` の軽微な差異**:
  - `packages/assembly/src/mass-inertia.ts:6-8` および `197` のコメントが「`this module validates only the fixed physical bounds MIN_BODY_MASS (>= 0.05 kg) and MASS_RATIO_LIMIT (<= 100:1)`」と旧仕様のまま残っている（実際は `options` で可変かつ `skipRulesetMassChecks` で Stage 12 へ委譲済み）。
  - `mass-inertia.ts:529-534` の `MIN_BODY_MASS` 診断 `details` には `partIds: group.partIds` が含まれるが、`assemble.ts:661-665` の `details` には `partIds` が含まれない。

### 1.2 R2-02: `skipSurfaceAnchorCheck` による S1 サーフェスアンカー二重診断解消

- **確認結果（PASS）**:
  - `packages/assembly/src/s1-unit.ts:92, 266, 405-425` で `skipSurfaceAnchorCheck = false` をデフォルトとし、直接呼び出し時は `S1_ANCHOR_NOT_ON_SURFACE`（許容 `S1_SURFACE_ANCHOR_TOL_M = 0.0005 m`）を確実に検証する。
  - 統合パイプライン（`assemble.ts:522-534`）では `skipAxisAlignmentCheck: true` と併せて `skipSurfaceAnchorCheck: true` を渡しており、サーフェスアンカー判定は Stage 6（`joints-anchors.ts:453-465`、`ANCHOR_SURFACE_TOL_M = 0.0005 m`、`ANCHOR_MISMATCH`）に一元化されている。旧来の `ANCHOR_MISMATCH` + `SURFACE_GAP` 二重診断は完全に解消された。
- **[L-02 / Low] S1 初期距離（`0.30 * n`）チェックの Stage 6 / Stage 7 間の残存重複**:
  - `joints-anchors.ts:616-642`（Stage 6）で S1 の初期距離 `0.30 * n` を検証して `ANCHOR_MISMATCH` を出力した後、`s1-unit.ts:387-402`（Stage 7）でも同一の距離チェックを実行して `S1_SEPARATION_ERROR` を出し、`assemble.ts:182-183` の `mapS1IssueCode` が再び `ANCHOR_MISMATCH` に変換する。
  - 両者のメッセージ文字列が異なるため `finalizeErrors()`（`code\0path\0message` キー）の重複排除を通過し、同一の S1 距離違反に対して `ANCHOR_MISMATCH` が 2 件返る。動作破壊ではないが、R2-02 と同様に `skipSeparationCheck` 等で統一すると診断がよりクリーンになる。

---

## 2. `packages/protocol/src/bounded-json.ts` 監査（R2-03）

- **確認結果（PASS — バグ・サロゲート見逃しなし）**:
  - `parseBoundedJson` の `string` 入力パス（`bounded-json.ts:1014-1057`）の検証順序：
    1. **O(1) 長さ先行ガード（L1017）**: `input.length > MAX_JSON_BYTES` → `JSON_SIZE_LIMIT`。すべての有効な UTF-16 文字列について UTF-8 バイト長 $B \ge$ UTF-16 コード単位数 $L$ が数学的に成立する（ASCII 1→1、2バイト文字 1→2、BMP 3バイト文字 1→3、サロゲートペア 2→4）。したがって 512 KiB 以下の有効文字列を誤拒否する可能性はゼロであり、マルチメガバイト入力に対する DoS 防御も維持されている。
    2. **孤立サロゲート先行検出（L1028-1038）**: `findLoneSurrogateIndex(input)`（L266-281）は High サロゲート直後に Low サロゲートがある場合のみ `i += 1` でペアとしてスキップし、末尾孤立 High・非 Low 後続の孤立 High・孤立 Low をすべて検出して `JSON_SURROGATE_INVALID` を返す。`TextEncoder().encode()` より前に実行されるため、524,288 コード単位境界上の孤立サロゲート（例: `"a".repeat(524287) + "\uD800"`）が U+FFFD（3 バイト）へ膨張して `JSON_SIZE_LIMIT` に誤分類される問題は完全に解消された。
    3. **厳密 UTF-8 バイト長検証（L1041-1049）**: `new TextEncoder().encode(input)` の `byteLength > MAX_JSON_BYTES` でマルチバイト UTF-8 超過（例: 200,000 文字の日本語 = 600,000 バイト、131,073 個の絵文字ペア = 524,292 バイト）を正確に `JSON_SIZE_LIMIT` で拒否し、524,288 ASCII 文字は正常通過する。
    4. **BOM 拒否（L1052-1054）**: `Uint8Array` パス（L982 → L991）と同一の「サイズ上限 → BOM」優先順で一貫している。
  - **注記**: UTF-16 コード単位数 $\le 524,288$ かつマルチバイト UTF-8 バイト数 $> 524,288$ の文字列に孤立サロゲートが混在する場合、`string` パスは `JSON_SURROGATE_INVALID`、`Uint8Array` パスは `JSON_SIZE_LIMIT` を返す（仕様上の破綻や DoS リスクはない）。

---

## 3. `apps/web-worker/src/p1-validate-handler.ts` 監査（`resolveConstRawTokens`）

- **確認結果（PASS / Low 1件）**:
  - `p1-validate-handler.ts:487-536` の `resolveConstRawTokens` は、① `assembly.constRawTokens`（`Map`）、② `assembly.ir.controller.constRawTokens`（`Map` または `Record<string, string>`）、③ `parseBoundedJson` + `getRawNumberAtPointer` フォールバックの 3 段階で解決する。
  - `Record` 分岐では `Object.entries(fromIr)`（own enumerable プロパティのみ列挙）を使用し、結果を新規 `Map<number, string>` に格納するため、`__proto__`, `constructor`, `toString`, `prototype` 等のプロトタイプ汚染キーは一切影響を与えない（仮に own property として存在しても `Number(key)` が `NaN` のため無視される）。
- **[L-03 / Low] `Number(key)` の暗黙変換による非正規・空白キーの通過**:
  - `p1-validate-handler.ts:510-511`:
    ```ts
    const idx = Number(key);
    if (Number.isInteger(idx) && idx >= 0 && typeof raw === 'string') {
      tokensFromIr.set(idx, raw);
    }
    ```
  - JavaScript では `Number("") === 0`, `Number("   ") === 0`, `Number("00") === 0`, `Number("+0") === 0`, `Number("0.0") === 0`, `Number("1e0") === 1` がすべて `Number.isInteger(idx) && idx >= 0` を満たす。そのため不正キー（例: `{ "": "999" }` や `{ " 0 ": "999" }`）が無視されずインデックス `0` として採用・上書きされ得る。
  - **推奨改善**: `/^(?:0|[1-9]\d*)$/.test(key)` で厳密な正規非負整数キーのみを受け入れること。

---

## 4. 越境相対 import・デッドコード・全体整合性監査

- **越境相対 import（PASS）**:
  - **プロダクションコード（`packages/*/src`, `apps/*/src`）**: `../../` 形式の越境相対 `import`/`export` は **0 件**（P0 既存 JSON 読み込み 3 箇所と Vite の `new Worker(new URL('../../web-worker/src/worker.ts', import.meta.url))` を除く）。`tests/unit/architecture-deps.test.ts:589-621` の自動ガードも合格。
  - **P1 テスト群**（`tests/unit/p1-*.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`, `tests/perf/p1-benchmark.test.ts`, `tests/property/p1-metamorphic-fuzz.test.ts`）: 越境相対 import は **0 件**（すべて `@forge-arena/*` ワークスペース公開エントリ経由に統一済み）。
- **[L-04 / Low] ワークツリー内の Python キャッシュ残存物**:
  - `tests/python/__pycache__/verify_p1_oracle.cpython-311.pyc` がワークツリー内に存在している。コード品質上の問題ではないが、リポジトリ衛生のため不要な `.pyc` の清掃（または `.gitignore` 確認）を推奨する。
