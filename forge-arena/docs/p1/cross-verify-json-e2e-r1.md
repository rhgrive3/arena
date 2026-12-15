# FORGE ARENA P1 独立交差検証レポート（R1: Bounded JSON / フィクスチャ / ブラウザE2E）

- **検証担当**: Agent 4（Catalog 担当・非実装者としての独立検証）
- **対象ワークツリー**: `/working_dir/c_972b5d75548a56db/worktree-p1/forge-arena`
- **参照仕様書**: `FORGE_ARENA_design_v1.3.md`（特に 3.1, 3.2, 4, 8.1, 10.4, 13, 14 節）
- **検証対象**:
  1. `packages/protocol/src/bounded-json.ts`（および連携先の `packages/assembly/src/assemble.ts`）
  2. `fixtures/machines/*.json`（有効6件 + `invalid-cases.json` 35件、および `tests/conformance/cf05-cf06-cf08-cf12.test.ts`）
  3. `tests/e2e/run-browser-p1.mjs`（および `apps/web/src/main.ts`, `apps/web-worker/src/worker.ts`, `apps/web-worker/src/p1-validate-handler.ts`, `docs/p1/browser-p1-report.json`）
- **検証手法と環境制約**:
  - ソースコードの静的精査、Python 3 による全フィクスチャの独立数値・幾何・構造検算、および既存の実ブラウザ実行成果物（`docs/p1/browser-p1-report.json`）との突き合わせを実施した。
  - 検証時点で本ワークツリーの `node_modules/` に依存パッケージが存在しなかったため、`vitest` / Playwright の再実行は行わず、独立再計算とコードトレースによって事実確認を行っている（推測や未実行の再テスト主張は含まない）。

---

## 総合判定サマリ

| 検証領域 | 判定 | 指摘内訳 | 要点 |
|---|---|---|---|
| 1. `packages/protocol/src/bounded-json.ts` | **PASS WITH FINDING（連携層に High 1件）** | High: 1 / Low: 1 | パーサ単体は 512 KiB UTF-8・BOM・深さ32・ノード数20,000・エスケープ展開後重複キー・RFC 8259数値・サロゲート検証をすべて厳密実装。一方、`assemble.ts` のエラーコード変換で `JSON_DUPLICATE_KEY` 以外の 9 種の JSON パースエラーコードが `SCHEMA_INVALID` に潰されている。 |
| 2. `fixtures/machines/*.json` & 負例検証 | **PASS WITH FINDINGS** | High: 1 / Medium: 1 | 有効6フィクスチャはいずれも仕様 3.2 / 4 / 8.1 / 13 節に厳密準拠（Reference Rover = `19.226 kg / 800 cr` ほか全件一致）。一方、`invalid-cases.json` に期待エラーコード定義がなく、適合テストもエラーコード・段階を未検証。また `cf05_over_mass_50kg` 等に欠陥の未孤立がある。 |
| 3. `tests/e2e/run-browser-p1.mjs` | **PASS WITH FINDINGS** | Medium: 2 | 実 Chromium + 本番バンドルでモックなし・WebGL非依存・コンソール/ページエラー 0 を検証済み。一方、有効フィクスチャ 2 件が未対象、VM プローブがメインスレッド実行、`runId`/`workerEpoch` 破棄テストがタイムアウト依存でハングと正常破棄を区別できない。 |

---

## 1. `packages/protocol/src/bounded-json.ts` 独立検証

### 1.1 仕様チェックリスト（設計仕様 3.1 / 3.2 節）

| 項目 | 仕様要件 | 実装箇所・挙動 | 判定 |
|---|---|---|---|
| **512 KiB UTF-8 バイト上限** | 524,288 バイト超過を拒否（ASCII 文字数ではなく UTF-8 バイト長） | `MAX_JSON_BYTES = 524288`（L28）。`Uint8Array` は `input.byteLength > MAX_JSON_BYTES`（L982）、`string` は高速下限チェック `input.length > MAX_JSON_BYTES`（L1015）後に `TextEncoder.encode(input).byteLength > MAX_JSON_BYTES`（L1024–1026）で厳密判定。 | **PASS** |
| **UTF-8 妥当性 & BOM 拒否** | 不正 UTF-8 拒否、先頭 BOM（`EF BB BF` / `U+FEFF`）拒否 | `Uint8Array` で `EF BB BF` を `JSON_BOM_FORBIDDEN` で拒否（L991–999）後、`TextDecoder('utf-8', { fatal: true, ignoreBOM: true })` で不正バイト列を `JSON_UTF8_INVALID` 拒否（L1003–1011）。`string` も先頭 `0xFEFF` を `JSON_BOM_FORBIDDEN` で拒否（L1035–1038）。 | **PASS** |
| **末尾トークン拒否** | ルート値後の空白以外の余剰文字を拒否 | ルート値パース後に空白をスキップし、`this.pos < this.len` なら `JSON_PARSE_ERROR` で即時中断（L331–339）。 | **PASS** |
| **深さ上限 32** | ネスト深さ 32 超過を拒否 | ルートを `depth = 1` で開始（L330）、オブジェクト値・配列要素で `depth + 1`（L515, L589）。`depth > 32` で `JSON_DEPTH_LIMIT`（L390）。 | **PASS** |
| **ノード数上限 20,000** | ノード数超過をパース中に即時拒否 | `MAX_JSON_NODES = 20000`（L30）。全値・オブジェクトキーごとに `bumpNodeCount()` を呼び、`> 20000` で `JSON_NODE_LIMIT`（L369–374）。 | **PASS** |
| **重複キー検出（エスケープ展開後）** | `"a"` と `"\u0061"` のような同一展開キーを拒否 | `parseStringRaw()` で全エスケープ・`\uXXXX`・サロゲートペアを展開した文字列 `key` に対して `seenKeys.has(key)` を判定し、`JSON_DUPLICATE_KEY` を返却（L489–501）。`Object.create(null)` + `Object.defineProperty` により `__proto__` 等でも安全。 | **PASS** |
| **RFC 8259 数値構文** | 先頭 0 禁止、指数部妥当性、トークン長上限 64、指数部 `\|exp\| <= 100`、非有限数拒否 | 先頭 0（`01`, `-01`）を拒否（L806–812）、`1.` / `.5` / `+1` を拒否（L817–829）、トークン長 `> 64` で `JSON_NUMBER_LENGTH_LIMIT`（L782–791）、`\|exp\| > 100` で `JSON_NUMBER_EXPONENT_LIMIT`（L864–874）、`!Number.isFinite(num)` を拒否（L880）。`-0` は値として `0` に正規化しつつ生文字列を AST に保持（L889–896）。 | **PASS** |
| **サロゲートペア・不正サロゲート** | 孤立 High/Low サロゲート拒否、有効ペア結合 | `string` 入力時の生孤立サロゲートを `findLoneSurrogateIndex` で `JSON_SURROGATE_INVALID` 拒否（L1040–1047）。`\uXXXX` 内で孤立 Low（`0xDC00–0xDFFF`）、孤立 High（次が `\u` でない / Low でない）を `JSON_SURROGATE_INVALID` 拒否し、正常ペアは結合（L694–721）。 | **PASS** |
| **決定論・環境非依存制約** | `window` / `Date.now` / `Math.random` 等の禁止 | 外部非決定 API への依存なし。純粋実装。 | **PASS** |

### 1.2 発見事項（Bounded JSON 領域）

- **[F-01 / High] `validateAndAssembleMachine` 経由で `JSON_DUPLICATE_KEY` 以外の JSON パースエラーコードがすべて `SCHEMA_INVALID` に潰れている**
  - **根拠**:
    - `packages/protocol/src/bounded-json.ts` は `JSON_BYTE_LIMIT`, `JSON_UTF8_INVALID`, `JSON_BOM_FORBIDDEN`, `JSON_SURROGATE_INVALID`, `JSON_DEPTH_LIMIT`, `JSON_NODE_LIMIT`, `JSON_DUPLICATE_KEY`, `JSON_NUMBER_LENGTH_LIMIT`, `JSON_NUMBER_EXPONENT_LIMIT`, `JSON_PARSE_ERROR` の 10 種のコードを厳密に生成する。
    - しかし `packages/assembly/src/assemble.ts:120-172` の `mapProtocolCodeToAssemblyCode()` は `case 'JSON_DUPLICATE_KEY'` のみを保持し、残り 9 種の JSON パースエラーコードを `default: return 'SCHEMA_INVALID'` に変換している。
    - その結果、`docs/p1/browser-p1-report.json:314` において構文エラー入力 `'{"schemaVersion": "1.0", broken}'` の診断コードが `JSON_PARSE_ERROR` ではなく `"malformedSyntaxCode": "SCHEMA_INVALID"` として出力されている。
  - **影響**: 境界サイズ超過（512 KiB）・BOM・深さ超過・構文エラーなどの原因識別が Worker 応答上で失われ、クライアントや適合テストでパース段階エラーを正確に分類できない。
- **[N-01 / Low] `string` 入力での 512 KiB 境界付近の孤立サロゲート判定順序**
  - **根拠**: `bounded-json.ts:1024-1047` では `string` 入力に対して `TextEncoder.encode(input)` を `findLoneSurrogateIndex(input)` より先に実行する。`TextEncoder` は孤立サロゲート 1 文字を U+FFFD（UTF-8 3 バイト）に置換するため、512 KiB ギリギリかつ多数の孤立サロゲートを含む文字列では `JSON_SURROGATE_INVALID` ではなく `JSON_BYTE_LIMIT` が先に返る。
  - **評価**: サイズ上限による DoS 防御を最優先する挙動としては仕様 3.2 節の趣旨と整合しており実害は軽微だが、テスト期待値として仕様明記しておくと安全。

---

## 2. `fixtures/machines/*.json` 独立検証

### 2.1 有効 6 フィクスチャの独立検算結果

Python による独立パーサ・幾何・Catalog 検算の結果、**全 6 有効フィクスチャは仕様 3.2 / 4 / 8.1 / 13 節の全制約に準拠**しており、連結性・参照整合性・クォータニオン正規化誤差（最大 `0.00e+00`）・S1 初期距離（全 S1 関節で厳密 `0.300000 m`, `rest = 0`, `limit ⊆ [-0.06, +0.06]`）・アクチュエータのモータ/可動関節 1対1 結合・センサ参照のすべてに不備はない。

| フィクスチャ | Parts / Joints (Movable) | Acts / Sens | VM Regs / Insts | 独立検算 質量 (kg) | 独立検算 価格 (cr) | Motor (W) | Battery (J / W) | Bytes | `browser-p1-report.json` 照合 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `reference-rover.json` | 11 / 10 (4) | 4 / 3 | 10 / 22 | **19.226** | **800** | 1600 | 180,000 / 2000 | 8,471 | 完全一致（13節仕様値とも一致） |
| `walker-4leg.json` | 11 / 10 (4) | 4 / 3 | 8 / 11 | **17.7652** | **477** | 800 | 180,000 / 2000 | 7,872 | 完全一致 |
| `transformer-s1.json` | 9 / 8 (4; S1×2) | 2 / 3 | 6 / 6 | **28.2489** | **495** | 400 | 108,000 / 1000 | 6,189 | 完全一致（collider = 9 + 4 = 13） |
| `gait-12joint-vm.json` | 25 / 24 (12) | 10 / 4 | 24 / 34 | **30.6588** | **842** | 2000 | 180,000 / 2000 | 18,939 | E2E未掲載（静的・数値検算 OK） |
| `max-scale-128.json` | 128 / 127 (47) | 1 / 1 | 128 / 1024 | **11.958481** | **724** | 200 | 108,000 / 1000 | 169,005 | 完全一致（上限境界: 128p/48b/47mj/128r/1024i） |
| `boundary-valid.json` | 7 / 6 (2; S1×1) | 0 / 1 | 1 / 1 | **5.622134** | **99** | 0 | 0 / 0 | 4,364 | E2E未掲載（静的・数値検算 OK） |

全件とも `TERRAIN_OPEN_1_RULESET` の上限（`50 kg`, `1000 cr`, `2000 W`, `720,000 J`, `128 parts`, `47 movableJoints`, `16 actuators`, `32 sensors`, `524,288 bytes`）および VM 上限（`128 regs`, `1024 insts`）を満たしている。

### 2.2 負例 `fixtures/machines/invalid-cases.json`（35件）の監査と発見事項

全 35 ケース（`parse` 7件、`schema` 13件、`assembly` 11件、`vm` 4件）を精査した結果、以下の 2 点の課題を検出した。

- **[F-02 / High] 全 35 負例に期待エラーコード（`expectedCode`）が存在せず、適合テストもエラーコードおよび発生段階を未検証**
  - **根拠**:
    - `fixtures/machines/invalid-cases.json` の全 35 エントリには `id`, `expectedStage`, `inputKind`, `description`, `rawText`/`machine` のみがあり、期待エラーコードを示すフィールドが存在しない。
    - `tests/conformance/cf05-cf06-cf08-cf12.test.ts:84-120` では `rawText` ケースに対して `expect(parsed.ok).toBe(false)`、`machine` ケースに対して `expect(rejected).toBe(true)` のみを検証しており、**具体的なエラーコードも `expectedStage` との一致も一切アサートしていない**。
  - **影響**: 負例が意図した理由（例: `MASS_LIMIT`, `COST_LIMIT`, `POWER_LIMIT`, `JSON_DEPTH_LIMIT`）ではなく、無関係なスキーマエラーや幾何干渉エラーで偶然落ちてもテストが通過してしまう（偽陽性のグリーン）。
- **[F-03 / Medium] 一部負例における欠陥の未孤立と `expectedStage` 表記の不整合**
  - **欠陥の未孤立（`cf05_over_mass_50kg`）**:
    - `cf05_over_mass_50kg` は `boundary-valid.json` の `frame`（元サイズ `[0.16, 0.06, 0.16]`）を STEEL `[0.5, 0.2, 0.1]`（78.5 kg）へ拡大しているが、`jComp`（`anchorA: [0, 0.03, 0]`）、`jMinBox`（`anchorA: [-0.06, 0.03, 0]`）、`jMinTube`（`anchorA: [0.06, 0.03, 0]`）等のアンカーと子パーツ座標が元の `0.06 m` 厚さ基準のままである。
    - このため `frame`（半高さ `0.10 m`）内部に `comp`（中心 `y=0.045`）や `minBox`（中心 `y=0.05`）が完全に埋没し、`MASS_LIMIT` だけでなく `OVERLAP` / `SURFACE_GAP` の副次エラーを誘発する。F-02 と相まって、`MASS_LIMIT` の単体検証としての純度が損なわれている。
  - **`expectedStage` と実装段階のズレ**:
    - `cf05_duplicate_part_id`、`cf05_dangling_joint_ref`、`cf05_missing_computer` は `expectedStage: "assembly"` と記載されているが、実装では `schema-validator.ts`（schema 段階）側で検出される構造になっており、メタデータ上の段階定義と実パイプラインが一致していない。
  - **良好なケースの確認**: `cf05_depth_exceeded`（ネスト 35 > 32）、`cf05_numeric_token_too_long`（数値トークン 68 文字 > 64）、`cf05_numeric_exponent_too_large`（`1e101`）、`cf05_duplicate_key_escaped`（`{"a":1,"\u0061":2}`）、`cf05_utf8_bom`（先頭 `\ufeff`）、`cf05_lone_surrogate`（`\uD800`）、`cf12_quat_norm_drift`（ノルム誤差 `2.00e-04 > 1e-5`）はいずれも境界値として適切に構成されている。

---

## 3. `tests/e2e/run-browser-p1.mjs` 独立検証

### 3.1 実ブラウザ実行・非モック性の確認

- **実ブラウザ・本番バンドル実行**: `/usr/bin/chromium` を Playwright Core で起動し、`vite preview` が配信する `apps/web/dist` 本番バンドルに対して実行している（モックサーバ・スタブワーカー・`test.skip` なし）。
- **WebGL 非依存・セキュアコンテキスト**: `window.isSecureContext === true`（L190）および `document.querySelectorAll('canvas').length === 0`（L192）を厳密アサートし、`--disable-gpu --use-gl=disabled` 下で動作している。
- **コンソール/ページエラー 0**: `page.on('console')` で `error` を収集し `consoleErrors.length === 0`（L424）、`page.on('pageerror')` で `pageErrors.length === 0`（L425）を厳密アサート。
- **Worker 起動確認**: `page.on('worker')` で Module Web Worker の実起動を追跡し、再起動前後で `workerUrls.length >= 2` を検証（L426）。

### 3.2 発見事項（E2E 領域）

- **[F-04 / Medium] `runId` / `workerEpoch` 破棄検証がタイムアウト依存であり、非同期競合および正常破棄を厳密に区別できていない**
  - **根拠（タイムアウトによる擬似判定）**:
    - `apps/web/src/main.ts:468-497` の `window.__FORGE_P1_API__.validate()` は、応答が来ないまま `setTimeout` が満了した場合に `{ discardedByWorker: true, reason: isStaleEpoch ? 'STALE_EPOCH_DISCARDED' : 'TIMEOUT' }` を resolve する。
    - `run-browser-p1.mjs:507, 512` は `results.staleRunRes.discardedByWorker === true` および `results.staleEpochAttempt.discardedByWorker === true` のみを検証しており、**`P1EpochRunGuard` が応答を受信して破棄したのか、Worker がクラッシュ・ハングして無応答だったのかを区別できない**。
  - **根拠（同期実行による Worker 内競合の未発火）**:
    - `run-browser-p1.mjs:348-366` では `pStaleRun`（`max-scale-128`, 400ms タイムアウト）と `pActiveRun`（`reference-rover`）を連続発行している。
    - しかし `apps/web-worker/src/worker.ts:182-225` の `validate` ハンドラは同期処理であり、`pStaleRun` が処理完了して `postMessage` を返し `activeRunId = null` に戻してから次のメッセージ（`pActiveRun`）がイベントループで処理される。したがって Worker 内部の `activeRunId` 排他競合は実際には発生せず、検証されているのは「メインスレッド側 `P1EpochRunGuard.shouldAcceptResponse()` が旧 `runId` の応答をドロップしたこと」のみである（しかも上記の通りドロップ回数のカウンタ検証ではなく 400ms タイムアウト待ちで間接判定している）。
- **[F-05 / Medium] E2E のフィクスチャ網羅性・VM 実行スレッド・エラーコード検証の不足**
  - **有効フィクスチャ 2 件が未対象**: `fixtures/machines/` の有効 6 件のうち、`gait-12joint-vm.json`（12可動関節・10アクチュエータ・2000W境界）と `boundary-valid.json`（最小寸法・S1単体・無バッテリ0アクチュエータ境界）が `run-browser-p1.mjs:202-207` で読み込まれておらず E2E 未検証。
  - **VM プローブが Web Worker ではなくメインスレッド実行**: `run-browser-p1.mjs:274-324` が呼ぶ `api.validateAndProbeVm()` は、`apps/web/src/main.ts:498` で `apps/web-worker/src/p1-validate-handler.ts` の `handleValidateAndProbeVm()` を**メインスレッド上で直接同期実行**している。Worker 境界（Structured Clone / 決定論 Worker 実行）を経由した VM 検証にはなっていない。
  - **不正構文 JSON のエラーコード未検証**: `run-browser-p1.mjs:490-493` は `invalidSyntax` に対して `status === 'INVALID_INPUT' && valid === false` しか見ないため、F-01 による `SCHEMA_INVALID` への潰れ（本来 `JSON_PARSE_ERROR`）を検知できていない。

---

## 4. 実装担当エージェントへの優先度付き改善アクション

1. **[High / Assembly 担当]** `packages/assembly/src/assemble.ts` の `mapProtocolCodeToAssemblyCode()`（および `AssemblyErrorCode` 型）で、`bounded-json.ts` が返す全 10 種の `JSON_*` パースエラーコードを `SCHEMA_INVALID` に丸めずそのまま伝搬させること（F-01 解消）。
2. **[High / Fixtures & Conformance 担当]** `fixtures/machines/invalid-cases.json` の全 35 ケースに `expectedCodes`（または `expectedCode`）を追加し、`tests/conformance/cf05-cf06-cf08-cf12.test.ts` で「期待エラーコードが含まれること」および `expectedStage` との整合を明示アサートすること（F-02 解消）。
3. **[Medium / Fixtures 担当]** `cf05_over_mass_50kg` の子パーツ位置・アンカーを `frame` 表面に合わせて調整し、`MASS_LIMIT` 単体で孤立して拒否されるように修正すること。併せて `cf05_duplicate_part_id` 等の `expectedStage` を実パイプラインと一致させること（F-03 解消）。
4. **[Medium / Web & E2E 担当]**
   - `main.ts` / `P1EpochRunGuard` に破棄カウンタ（例: `discardedStaleRunCount`, `discardedStaleEpochCount`）を公開し、`run-browser-p1.mjs` でタイムアウト有無ではなく実際の破棄イベント発生と `activeRunRes` 完了を確定検証すること（F-04 解消）。
   - `run-browser-p1.mjs` に `gait-12joint-vm.json` と `boundary-valid.json` を追加し、`invalidSyntax` の期待コードを `JSON_PARSE_ERROR` で厳密アサートすること。また VM プローブを Worker メッセージ経由にするか、メインスレッドプローブであることをレポートに明記すること（F-05 解消）。
