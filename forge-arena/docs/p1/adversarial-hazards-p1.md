# FORGE ARENA P1 事前ハザード台帳・仕様矛盾監査・100点採点ルーブリック（Round 0）

- **担当ロール**: Agent 10 — 辛口独立敵対的レビュアー（原則ソースコード非実装・自己承認禁止）
- **対象フェーズ**: Phase P1（`packages/protocol`, `packages/catalog`, `packages/assembly`, `packages/controller-vm`, `packages/math` 拡張, `apps/web-worker` `validate` 統合）
- **準拠仕様**: `FORGE_ARENA_design_v1.3.md`（1.1, 3, 4, 5, 6.3(ばね), 7, 8.1, 9, 9.1, 10.4, 12, 13, 14.1–14.6）
- **参照 P0 ベースライン**:
  - `docs/p0/adversarial-hazards-r0.md`, `docs/p0/review-ledger.md`, `docs/p0/p1-p2-handoff.md`, `docs/p0/state-layout-p0.json`
  - PR #8 (`feat/forge-arena-p0-integrated`, HEAD `c975ae6e011e4a1c188004b6daeae940497e786e`) 外部レビュー記録（`cubic-dev-ai`, `coldtea-pr-lens`, `kilo-code-bot`）
  - `fixtures/machines/reference-rover.json`
- **監査方針**:
  1. 仕様書の曖昧点・矛盾点は根拠付きで最小差分案を別記し、実装者による**独断緩和・黙殺・テスト削除を全面禁止**する。
  2. P0 既存ファイルは一切変更しない。P0 確定契約・テスト（17ファイル / 135テスト）・WASM 監査・DAG ルールからの退行は即刻不合格とする。
  3. 採点は**全必須ゲート合格が前提**であり、必須ゲート不合格を他項目の高得点で相殺することを禁止する。

---

## 1. 仕様矛盾・曖昧点監査台帳（SPEC-CONFLICT / SPEC-AMBIGUITY）

実装前に設計・ADR・ruleset で明示固定すべき仕様上の矛盾および曖昧点を以下に列挙する。実装者が勝手に緩い解釈を選んだ場合、独立レビューで即リジェクトとする。

### SC-01 [HIGH] 3.2節 Schema 上限 vs 8.1節 `terrain-open-1` ルールセット上限の二層差異

- **該当仕様節**: 3.2節（表: `parts 1–128`, `joints 0–127`, `actuators 0–32`, `sensors 0–32`） vs 8.1節（`部品数 128 / 動的剛体 48 / collider 160`, `可動関節 47 / actuator 16 / sensor 32（catalog schemaの上限より厳しい）`）
- **矛盾・落とし穴の根拠**:
  - 3.2節の `joints: 0–127` は **固定接続（`fixed`）＋可動関節（`hinge` + `slider`）の総数**であり、`actuators: 0–32` はスキーマ層の上限である。
  - 8.1節の `可動関節 47` は **可動関節のみの上限**（最大48動的剛体の連結木は最大47本の可動エッジ）であり、`actuator 16` は競技ルールセット層の上限である。
  - **二方向の失敗モード**:
    1. Schema 層に `joints <= 47` や `actuators <= 16` をハードコードすると、固定関節を60本・可動関節を4本持つ合法機体（`joints.length = 60`）や将来ルールセット用設計を Schema 段階で不当拒否する。
    2. 逆に `terrain-open-1` のルールセット層を省くと、`actuators = 20` や `可動関節 = 50` の違反機体が通過する。
  - なお 3.2節で固定接続のループは許可されているが、`joints` 配列自体の上限が `127` であるため、128部品を木構造で接続した時点で 127 本となり、固定ループを追加できるのは `joints.length <= 127` の範囲内に限られる。
- **最小差分案（独断緩和禁止）**:
  - 検証パイプラインを **Layer 1（Schema / Protocol 共通契約）** と **Layer 2（Ruleset 契約: `terrain-open-1`）** に明確に分離する。
  - Layer 1: `parts 1–128`, `joints 0–127`, `actuators 0–32`, `sensors 0–32`。
  - Layer 2 (`terrain-open-1`): 統合後動的剛体 `≤ 48`, 総 collider（S1外筒・ロッド含む）`≤ 160`, 可動関節（`hinge` + `slider`）`≤ 47`, `actuators ≤ 16`, `sensors ≤ 32`, 総質量 `≤ 50 kg`, 初期外接 `≤ 1.5 × 1.2 × 1.8 m`, 動的外形半径 `≤ 1.75 m`, 最小動的剛体質量 `≥ 0.05 kg`, 関節接続質量比 `≤ 100:1`, 電池 `≤ 200 Wh / 2 kW`, モーター定格合計 `≤ 2000 W`, 総コスト `≤ 1000 cr`。

### SC-02 [CRITICAL] 9.1節 `stateDigest` Tag 4 (`controller_vm`) と P0 `docs/p0/state-layout-p0.json` の不整合

- **該当仕様節**: 7節（line 345: 「VMレジスタ・出力ラッチ・診断フラグ・累積件数をstateDigest/rollback対象に含める」）、9.1節（line 462: 「`4=VMのi64 register列・命令出力ラッチ・診断`」）、P0 `docs/p0/state-layout-p0.json`（lines 115–129, `FROZEN_P0_SCHEMA`）、`packages/physics-probes/src/determinism-harness.ts`（lines 440–453）
- **矛盾・未定義の根拠**:
  - P0 凍結レイアウト `state-layout-p0.json` の Tag 4 は以下を定義し、`tests/conformance/cf01-determinism-checkpoint.test.ts` がバイト完全一致を強制している：
    ```text
    registers:           u32 count + i64[count]
    outputLatches:       u32 count + f64[count]
    diagFlags:           u32
    cumulativeDiagCount: u32
    ```
  - ここに **3つの重大な不整合・欠落** がある：
    1. **駆動 (`output`) と受動ブレーキ (`brake`) の識別不能**: 7節では各 actuator に対し `output`（signed drive `[-1, 1]`）と `brake`（受動ブレーキ `[0, 1]`）が排他モードで存在する。単一の `f64[]`（長さ `M`）では `drive = +0.5` と `brake = +0.5` を区別できず、異なる VM 出力状態が同一 `stateDigest` に衝突する。さらに VM 内部は固定小数点整数（`S = 1,000,000`）であり、`f64` 変換を経由すると精度・表現契約が曖昧になる。
    2. **`diagFlags`（`u32`）のビット割当が未定義**: `DIV_ZERO`, `MOD_DOMAIN`, `SQRT_DOMAIN`, `SATURATED` のビット位置が仕様書にも `state-layout-p0.json` にも明記されていない。
    3. **`cumulativeDiagCount`（`u32`）の計数単位が曖昧**: 4種別フラグの総発生命令数か、1 tick 単位の OR 蓄積回数か、あるいは 4 種別別カウンタか（P0 は単一 `u32` を置いている）。
- **最小差分案（独断緩和禁止）**:
  - **P0 既存ファイル `docs/p0/state-layout-p0.json` は絶対に改変しない。**
  - P1 で `packages/controller-vm` の `serializeVmStateForDigest()` と P1 状態レイアウト文書（例: `docs/p1/state-layout-p1.json` または ADR）を定義する際、以下を明示固定する：
    - `diagFlags` ビット割当を固定：`0x01 = DIV_ZERO`, `0x02 = MOD_DOMAIN`, `0x04 = SQRT_DOMAIN`, `0x08 = SATURATED`（上位ビットは `0` 固定）。
    - `cumulativeDiagCount` は「命令実行時にいずれかの診断条件が発火した累計回数（イベント単位加算、4種別合計、`u32` 飽和なし、120s/600s ともに最大 `18.4M << 2^32`）」として定義固定（P1 では個別4カウンタも構造化診断オブジェクトで返しつつ、digest 格納形式を明文化）。
    - `outputLatches` については、P0 互換レイアウト（`f64[]`）へマップする場合は **actuator canonical ID 順で長さ `2 * M` の `[drive_0, brake_0, drive_1, brake_1, ...]`**（駆動時は `brake=0`、ブレーキ時は `drive=0`、固定小数点 `val / 1_000_000` を `-0 → +0` 正規化）とするか、あるいは P1/P2 新レイアウト（`state-layout.json` v1 昇格時）で `{ mode: u8, valueFixed: i64 }` へ明示改訂するかを ADR で一意に決定し、`state-layout` ハッシュに固定する。曖昧なまま単一 `M` 要素 `f64[]` へ詰め込む実装は **CRITICAL 不合格** とする。

### SC-03 [HIGH] 7節 `cos` の 1/4 周期シフトと周期 `6,283,185`（奇数）および `π ≈ 3,141,593` の非対称性

- **該当仕様節**: 7節（line 328: 「sin/cosは整数ラジアン（周期6,283,185単位、π近似3,141,593）で共通の4096点固定周期テーブルを線形補間しroundDiv、テーブルはビルド時高精度生成しhash固定、cosは同テーブルを1/4周期ずらした有理インデックスで参照。」）
- **矛盾・落とし穴の根拠（Python 精密検算済み）**:
  - 周期 `P = 6,283,185` は **4 で割り切れない奇数**（`P % 4 = 1`, `P / 4 = 1,570,796.25`, `P / 2 = 3,141,592.5`）。
  - 実装者が素朴に `cos(x) = sin(x + 1570796)`（整数近似シフト）で実装すると：
    - 6,302 標本点（stride 997）のうち **999 点（15.85%）** で有理インデックスシフトと 1 ULP 乖離する（反例: `x = 121,634` → 有理 `992,611` vs `+1570796` `992,612`）。
    - 偶関数対称性 `cos(-x) === cos(x)` が、有理インデックスシフトでは **0 / 3,847 違反（完全対称）** であるのに対し、整数シフト `+1570796` では **47 / 3,847 点で破綻**する。
  - また `P` が奇数のため、線形補間の 2 形式 `T[i] + roundDiv((T[(i+1)%4096] - T[i]) * rem, P)` と `roundDiv(T[i] * (P - rem) + T[(i+1)%4096] * rem, P)` は全 4096 区間で半整数 tie が生じず一致するが、`T[i]` 生成自体を実行時 `Math.sin` に依存させるとブラウザ間で 1 ULP 差が出得る（9節禁止）。
  - さらに `π近似 = 3,141,593` は `P / 2 = 3,141,592.5` より `0.5` 大きいため、厳密なテーブル補間値は **`sin(3,141,593) = -1`、`sin(-3,141,593) = +1`、`cos(±3,141,593) = -1,000,000`** となる。
- **最小差分案（独断緩和禁止）**:
  - `u = ((x % P) + P) % P`（BigInt Euclid 剰余、`0n <= u < 6283185n`）、`num = u * 4096n`、`i_sin = Number(num / P)`、`rem = num % P`。
  - `cos(x)` は必ず有理インデックス `i_cos = (i_sin + 1024) % 4096` かつ **同一の `rem`** で補間する（`x + 1570796` は禁止）。
  - 4096 点テーブル `T[0..4095]` はビルド時に高精度演算（50桁以上の `decimal` 等 + half-away-from-zero）で生成した定数配列としてソースに埋め込み、その SHA-256 ハッシュをテスト・ruleset で固定検証する（実行時 `Math.sin` 禁止）。

### SC-04 [MEDIUM] 3.2節 無動力機体（`actuators: []`）と `battery`・`motor` 必須条件の境界

- **該当仕様節**: 3.2節（`battery`: 1台につき1個以下、動力使用時は必須 / `computer`: 1台につき1個必須 / 全 `motor` 部品は1つの `actuator` に対応）、4節（`C1`: 常時2W（電源がある場合））、7節（`program`: 1–1024命令）
- **曖昧点**:
  - `actuators: []` かつ `motor` 部品 0 個の無動力（滑空・慣性）機体において、`battery` なしは合法だが `computer` と `controller.program`（最小1命令、例: `const d=0 value=0`）は依然必須。
  - `battery` なしで `actuators.length > 0` は不適合だが、適用すべきエラーコードが `POWER_LIMIT` か `SCHEMA_INVALID` か `CONTROLLER_INVALID` か明記されていない。
- **最小差分案**:
  - `motor` 部品と `actuator` は厳密 1:1 全単射（未使用 `motor` も重複参照も拒否）。
  - `actuators.length > 0` で `battery` 不在は `POWER_LIMIT`（または明示定義コード）で拒否。`battery` 2個以上、`computer` 0個または2個以上は `SCHEMA_INVALID` / 専用構造エラーで拒否。

### SC-05 [MEDIUM] 3.2節 `ballast` のキー契約と `slider` S1 の `limit` 退化区間

- **該当仕様節**: 3.2節（`ballast` 追加キーは `size` のみ / `slider` `limit: [min, max]`、`0` を含む、`[-0.06, +0.06]` 以内）
- **曖昧点**:
  - `ballast` に `material` キーを付与した場合、3.2節「すべてのオブジェクトで未知キーを拒否する」により拒否必須。`box` と共通型にして `material` を許容してはならない。
  - `hinge` / `slider` の `limit: [min, max]` で `min === max === 0`（可動域ゼロ）を許すか `min < max` を要求するかが明記されていない。
- **最小差分案**:
  - `ballast` は `material` キーを厳格拒否し、内部で `STEEL`（密度 `7850 kg/m³`, 価格 `2 cr/kg`, 接触 `metal`, 寸法 `[0.015, 1.5] m`）を固定適用。
  - `limit: [min, max]` は `min <= 0 && 0 <= max && min < max`（厳密正の可動域、可動域ゼロは固定関節を使うべき）とするか、`min <= max` を許す場合は明示文書化し、どちらの場合も `min > max`・`0` 非包含・範囲外（hinge `±π`, slider `±0.06`）を必ず拒否する。

### SC-06 [MEDIUM] 12節 エラーコード体系の未網羅項目と決定論的ソート順

- **該当仕様節**: 12節（line 604: 代表16コード例示、上限100件）、3.2節、5節、6.3節、7節、8.1節
- **曖昧点**:
  - 12節の例示16コード以外に、入力サイズ/深さ/ノード数/UTF-8/BOM/数値トークン長、ばね安定条件超過（`dt*sqrt(k/m_eff) > 0.25` / `c*dt/m_eff > 0.5`）、最小剛体質量 `< 0.05 kg`、質量比 `> 100:1`、動的外形 `> 1.75 m`、S1 掃引干渉、自由浮遊 `motor` の標準コード名が未規定。
  - 複数エラーを上限 100 件で打ち切る際の並び順が実装依存だと、同一入力で異なるエラー集合が返り決定性が崩れる。
- **最小差分案**:
  - 12節の16コードをそのまま予約維持し、拡張コードは全大文字スネークケースで `packages/protocol` に一覧固定（例: `JSON_LIMIT_EXCEEDED`, `SPRING_UNSTABLE`, `ENVELOPE_LIMIT`, `MASS_RATIO_LIMIT`, `MIN_BODY_MASS`, `S1_INTERFERENCE`, `FLOATING_MOTOR`）。
  - 返却エラー配列は `(stageOrder, path, code)` で決定論的ソート後に先頭 100 件へ切り詰め、`truncated: boolean` 等の診断メタデータを付与する。

---

## 2. P1 領域別 敵対的ハザード台帳（実装者が踏み抜く致命的落とし穴と反例）

### 領域 A: Bounded JSON パーサー・Schema・正規化・ハッシュ（`packages/protocol`, `packages/math`）

| ID | 深刻度 | 該当仕様節 | 落とし穴・メカニズム | 敵対的反例ケース | 必須検証・防止策 |
|---|---|---|---|---|---|
| **P1-H01** | **CRITICAL** | 3.2, 7, CF05, CF08 | **Bounded JSON パーサーの手抜き（`JSON.parse` 依存）**。標準 `JSON.parse` は重複キーを後勝ち黙殺し、深さ・ノード数・数値トークン長を制限できず、巨大配列割当後にしか失敗できない。 | ① `{"a":1,"\u0061":2}`（escape 復号後の重複キー）<br>② UTF-8 BOM (`EF BB BF`) 先頭付与<br>③ 孤立サロゲート `"\uD800"` / `"\uDC00"` / 逆順 `"\uDC00\uD800"`<br>④ 512 KiB + 1 byte（524,289 B）入力<br>⑤ 深さ 33（`[[...]]`、root=1 基準）<br>⑥ ノード数 20,001（**object member 名も各 1 ノード計上**を忘れがち）<br>⑦ 65文字の数値 `0.000...1` や指数 `1e101` / `1e-101` | 独自 UTF-8 バイト検証（fatal decode, BOM 拒否, 512 KiB 先行検査）＋独自再帰下降/状態機械トークナイザを実装。ノード数は値=1＋各キー名=1で厳密計数し超過時点で即停止。数値は生トークン文字列を保持して VM 定数へ渡す。 |
| **P1-H02** | **CRITICAL** | 3.2, 9, CF08 | **`name` の Unicode NFC 正規化・文字種検証と3種ハッシュ分離の誤り**。UTF-16 `.length` で80文字を数えるとサロゲートペア（絵文字等）を2文字扱いする。`name` を `physicsHash` に混ぜると表示名変更でハッシュが変わる。 | ① NFD 文字列 `"e\u0301"`（2 code points）は NFC 化で `"é"`（1 scalar）になる<br>② 80個の絵文字（UTF-16 length=160, scalar=80, UTF-8=320B）は合法、81個目は UTF-8 324B & 81 scalar で拒否<br>③ Bidi 制御文字 `U+202E` (RLO), `U+2066` (LRI), `U+061C` (ALM), C0 (`\u0000`, `\t`, `\n`), C1 (`\u0085`), DEL (`\u007F`)<br>④ `name` 変更・`parts` 配列順入替で `physicsHash` が一致しない | `name` は NFC 化後に scalar 数 (`[...s].length ∈ [1, 80]`)、UTF-8 バイト長 (`≤ 320`)、禁止コードポイント（C0/DEL/C1/Bidi/孤立surrogate）を検証。`rawMachineHash`（元UTF-8バイト）、`machineHash`（正規化JCS）、`physicsHash`（`name` 除外正規化JCS）の3種を厳密分離。 |
| **P1-H03** | **HIGH** | 3.2, CF08 | **Prototype 汚染キーによる ID 索引クラッシュ**。ID 規約 `[A-Za-z][A-Za-z0-9_-]{0,31}` は `__proto__` を弾くが、`constructor`, `toString`, `valueOf`, `hasOwnProperty` は**合法 ID** として通過する。 | `parts: [{ id: "constructor", ... }, { id: "toString", ... }]` をプレーンオブジェクト `const byId = {}` に格納し `if (byId[id])` で重複チェックすると、1個目から偽の `ID_DUPLICATE` や `TypeError` が発生する。 | ID 索引・センサー索引・actuator 索引・Ajv 以外の全ルックアップテーブルに `new Map()` または `Object.create(null)` を強制。CF08 に `constructor` / `toString` / `valueOf` を合法 ID として使うテストを必須化。 |
| **P1-H04** | **HIGH** | 3.1, 9, CF12 | **四元数の正規化・1e-12 格子量子化・符号正準化の順序ミス**。`w = 0` 近傍（Reference Rover 左輪 `q = [0, 1, 0, 0]`）で微小ノイズ `-1e-13` を snap 前に符号判定すると、`q` と `-q` の符号が反転する。 | ① `q = [0, 1, 0, -1e-13]` vs `[0, 1, 0, +1e-13]`<br>② `q = [0, 0, 0, -1]` vs `[0, 0, 0, 1]`<br>③ ノルム誤差 `1.00002`（`> 1e-5`）の拒否漏れ<br>④ `-0` 成分が残存して JCS 以外や digest でビット不一致 | P0 `packages/math/src/quaternion.ts` の `validateQuatInput` / `canonicalizeQuat` を単一真実源として直接再利用（再実装禁止）。順序「有限検査 → ノルム `≤ 1e-5` → 正規化 → `|c| < 1e-12` を `0` snap → `1e-12` 格子 half-away-from-zero → `(w,x,y,z)` 最初の非ゼロを正 → `-0 → +0`」を厳守。 |
| **P1-H05** | **HIGH** | 3.1, 9, CF08 | **RFC 8785 (JCS) シリアライズと配列ソートの違反**。`localeCompare` によるキーソートや `controller.program` の誤ソート、関節 `a`/`b` の勝手な入替。 | ① キー `"a"` と `"Z"` を `localeCompare` で並べると UTF-16 code unit 順（`"Z" < "a"`）と逆転し RFC 8785 違反<br>② `controller.program` をソートすると制御ロジックが破壊<br>③ `slider` の `a`/`b` を入れ替えると外筒とロッドの慣性が変わり別設計になる（4節禁止） | JCS キー比較は必ず UTF-16 code unit 順（`a < b ? -1 : a > b ? 1 : 0`）。配列ソートは `parts`, `joints`, `actuators`, `sensors` の ID 昇順のみとし、`controller.program` 順序および関節内部の `a`/`b` は一切変更しない。 |
| **P1-H06** | **MEDIUM** | 9, 8.2 | **コース生成用 `xorshift32` PRNG の 32-bit 符号付き丸めバグ・モジュロバイアス**。JS のビット演算は符号付き `int32` を返すため `>>> 0` を1箇所でも抜かすと負数が出る。 | ① `seed = 0` を受け入れてしまう（仕様拒否必須）<br>② 混合後に `0` へ写るシードで `0x6d2b79f5` 置換を忘れると以降ずっと `0`<br>③ 範囲抽出で `N = 2^32` を使うと `u ∈ [0, 2^32 - 2]` なので off-by-one バイアス発生 | 9節の厳密式（`x >>> 0`, `Math.imul`, 0時 `0x6d2b79f5`, `u = x - 1`, `N = 0xFFFFFFFF`, rejection sampling `u < Math.floor(N / n) * n`）を実装し、固定テストベクトルで検証。 |

---

### 領域 B: カタログ・組立・工学・3D 幾何（`packages/catalog`, `packages/assembly`）

| ID | 深刻度 | 該当仕様節 | 落とし穴・メカニズム | 敵対的反例ケース | 必須検証・防止策 |
|---|---|---|---|---|---|
| **P1-H07** | **CRITICAL** | 4, 5, 13 | **Reference Rover（13節）の motor X 延長と IEEE-754 接面ノイズ**。`motor` は `baseX + 0.02 + 0.001 * ratio` に延長される。`M400 (ratio=10)` は `0.07 + 0.02 + 0.01 = 0.10 m`（`halfX = 0.05 m`）。 | ① `motorR` (`p.x = 0.2`) の `-X` 面は IEEE-754 で `0.2 - 0.05 = 0.15000000000000002`（`chassis` `+X` 面 `0.15` と `2.78e-17 m` 差）<br>② `battery` (`p.y = 0.0475`, `halfY = 0.04`) 底面は `0.007500000000000001`（`chassis` 上面 `0.0075` と `8.67e-19 m` 差）<br>③ `frontR` (`p.x = 0.305`, `W210 halfW = 0.055`) の `-X` 面は `0.25` で `motorR` `+X` 面 `0.25` と完全接面<br>④ 左側 `motorL` / `frontL` は `q = [0, 1, 0, 0]`（Y 180°）でローカル `+X` → 世界 `-X` | 精密検算済み基準値（**総質量 `19.226 kg`, 総価格 `800 cr`, 外接 `0.72 × 0.42 × 0.86 m`, 統合剛体 5 個: chassis系 `11.906 kg` + 4車輪 各 `1.830 kg`, 質量比 `6.51:1`, 定格合計 `1600 W`**）を Reference Rover 必須テストに固定。接面・アンカー比較で厳密等号 `===` を禁止し、仕様の許容差（`≤ 0.5 mm` / `≤ 1 mm`）と浮動小数点イプシロンを正しく扱う。 |
| **P1-H08** | **CRITICAL** | 5 (#3, 追加規範) | **OBB / Cylinder 3D 交差判定における「過剰拒否」と「過剰通過」の二重罠**。AABB のみ判定、接面の誤拒否、AND 条件（侵入 `≤ 0.5 mm` **かつ** 体積比 `≤ 0.1%`）の片側漏れ、OBB-Cylinder SAT のエッジ分離軸欠落。 | ① **過剰拒否**: 45° 傾いた 2 本の `box` や `wheel` と近接フレームで AABB は重なるが実 3D 形状は離れているケース / Reference Rover の接面ペア<br>② **過剰通過 (体積比漏れ)**: `0.015 × 1.5 × 1.5 m` の薄板同士が `0.4 mm` 侵入 → 距離 `≤ 0.5 mm` だが体積比 `0.4 / 15 = 2.67% > 0.1%`（**違反**）<br>③ **過剰通過 (距離漏れ)**: `1.0 m` 立方体と `0.015 m` 角棒が `0.6 mm` 侵入 → 体積比は小さくても距離 `> 0.5 mm`（**違反**）<br>④ **tube 穴通過**: `tube` の中空内部へ細い棒を通す設計（衝突実体は外径円柱なので即 `OVERLAP` 拒否）<br>⑤ **motor 例外誤適用**: `motor` ハウジング同士やフレームへの食い込みを例外扱い | Broadphase AABB → 厳密 3D 形状交差（Box-Box: 15軸 SAT + 交差凸多面体体積 / Box-Cylinder & Cylinder-Cylinder: GJK/EPA または厳密分離軸＋保守的体積上界評価）。最小分離並進距離 `d ≤ 0.0005 m` **AND** `V_overlap / min(V_a, V_b) ≤ 0.001` の両立を必須検証。接面（`d ≤ 1e-9 m`）は合法。証明不能境界は安全側エラー。 |
| **P1-H09** | **CRITICAL** | 3.2, 5 (追加規範) | **関節軸角度許容の粗い `dot ≥ 0.99999` のみ実装とレバー長条件漏れ**。`dot = 0.99999` は `0.256°` あり、長尺部品の端で数 mm の傾き侵入を見逃す。 | 長さ `1.5 m` の `box` 同士を `hinge` 接続し、軸を `0.004 rad` 傾ける → `cos(0.004) = 0.999992 ≥ 0.99999` だが、`L * 2 * sin(angle/2) = 1.5 * 0.004 = 6.0 mm >> 0.5 mm` で**不適合**。また `fixed` で空中に `5 mm` 離れた部品同士をアンカー距離 `0`（部品外アンカー）で繋ぐ詐欺設計。 | ① `dot ≥ 0.99999` **かつ** 最大レバー長 `L` に対し `L * 2 * sin(angle/2) ≤ 0.0005 m`<br>② `fixed`/`hinge` のアンカー世界距離 `≤ 0.001 m`、両アンカーが各部品外形内/表面、かつ**実形状表面距離 `≤ 0.0005 m`**<br>③ `actuator` の `joint.a === motor`, `anchorA ≈ [extendedLengthX/2, 0, 0]`, `axisA ≈ [1, 0, 0]` を許容差付き検証。 |
| **P1-H10** | **HIGH** | 3.2, 4, 5 (#4–#6) | **固定統合・木構造・自由浮遊 motor・質量二重計上の落とし穴**。 | ① `motor` 単独（固定接続なし、または `motor` 同士のみ固定接続）で `wheel` を駆動 → 3.2節禁止（固定統合先に `motor` 以外の部品が必要）<br>② 固定統合後に同一剛体同士を結ぶ `hinge`（自己ループ）や、2剛体間に 2 本の `hinge`（平行エッジ）や 3 剛体の可動閉ループ → `JOINT_CYCLE` 拒否<br>③ S1 に外筒 `0.24 kg`＋ロッド `0.24 kg` に加えて余分な `0.12 kg` を足す / 取付具小球 `I = (2/5)*m*0.01^2*I_3` を忘れる<br>④ 5節主軸回転で collider や子部品のローカル姿勢を二重に回してしまう | Union-find で固定接続を統合（固定ループは許可し重複拘束を作らない）→ 統合後グラフで可動関節が `root` を含む連結木であることを検証。質量・COM・慣性合成は P0 `packages/math`（`composeCompositeMassProperties`, `decomposeInertiaTensor`）を直接呼び出し、主軸四元数は質量特性のみに適用。 |
| **P1-H11** | **HIGH** | 6.3, PH21 | **ばね・ダンパ安定性検査のタイムステップ誤り・1-DOF 簡略化・減衰条件漏れ**。外部 `dt = 1/120` を使う、回転項 `(r×n)^T I^{-1}(r×n)` を省く、あるいは `c` 条件を省く。 | ① 細長い棒の先端（`r = 0.5 m`、小慣性）に `k = 5000 N/m` を装着 → 並進のみの `1/m_a + 1/m_b` では合格に見えても、回転項込みの `m_eff` では `δ * sqrt(k / m_eff) > 0.25` で発散（**拒否必須**）<br>② `k = 0, c = 300 N·s/m`、軽量剛体 `m_eff = 0.1 kg` → `k` 条件は 0 で通るが `c * (1/240) / 0.1 = 12.5 >> 0.5`（**拒否必須**）<br>③ `spring.rest = 0.01`（非ゼロ）→ 無料初期弾性エネルギー禁止で即拒否 | 内部 substep `δ = 1/240 s` を使用し、P0 `packages/math` の `invertMat3`（または最大逆主慣性 `1/λ_min * L_max^2` の保守上界）で全姿勢・全ストローク `[-0.06, +0.06]` にわたる保守的 `m_eff` 下限を算出。`δ * sqrt(k / m_eff) ≤ 0.25` **かつ** `c * δ / m_eff ≤ 0.5` を検証。 |
| **P1-H12** | **HIGH** | 3.2, 5 (#7), G-06 | **S1 掃引干渉検証の省略と 5節#7 接触除外の一律無効化**。 | ① `slider` 初期位置（`x = 0`）では非干渉だが、最圧縮（`x = -0.06`）または最伸長（`x = +0.06`）でホスト剛体や第三部品と衝突する設計<br>② 全 `hinge` 直結ペアを一律接触除外してしまい、回転するとフレームにめり込むアームを合法扱いしてしまう<br>③ 逆に Reference Rover の `motorR`–`frontR` 接面ペアを除外登録せず、P2 物理実行時に車輪がモーターに擦れてロック | S1 は全ストローク `limit = [min, max]` の掃引領域（外筒・ロッド移動体積）でホスト2体（接合面除く）および第三部品との干渉を検証。5節#7 は解析証明（例: 軸対称円柱の軸回り回転＋接合面限定接触）または保守的掃引円柱で全可動域非交差を証明できた collider ペアのみ `MachineIR.excludedColliderPairs` へ出力。 |
| **P1-H13** | **MEDIUM** | 4, 8.1 | **材料価格 `ceil(mass * pricePerKg)` の浮動小数点 1 ULP 跳ね上がり & S1 の外接/collider 計上漏れ**。 | ① 理論上ちょうど整数クレジットになる寸法（例: `STEEL 0.05 × 0.05 × 0.1 m` → `vol = 2.5e-4`, `mass = 1.9625 kg`, `cost = 3.925 → 4` / `AL6061` 等で `k + 1e-15` になる組み合わせ）で `Math.ceil` が `+1 cr` 過剰請求<br>② 159 個の部品 collider + 1 本の S1（外筒＋ロッドで `+2` → 計 `161 > 160`）を通過させてしまう | 材料価格は整数/有理数表現（または精密十進演算）で `ceil` を算出。collider 総数（`≤ 160`）、初期外接寸法（`1.5 × 1.2 × 1.8 m`）、動的外形半径（`≤ 1.75 m`）は必ず S1 の外筒・ロッド collider を含めて集計する。 |

---

### 領域 C: Controller VM 意味論・決定性（`packages/controller-vm`）

| ID | 深刻度 | 該当仕様節 | 落とし穴・メカニズム | 敵対的反例ケース | 必須検証・防止策 |
|---|---|---|---|---|---|
| **P1-H14** | **CRITICAL** | 7, CF06 | **`roundDiv` の負数丸め誤り・符号正規化漏れ・`BigInt` 切り捨て罠**。`Math.round(-0.5) === -0` や `BigInt` `/` の 0 方向切捨てをそのまま使うと負の半整数で 1 ULP 壊れる。 | ① `mul(-1.0, 0.0000005)` → `roundDiv(-500000n, 1000000n)` は **`-1n`** 必須（`0n` は不合格）<br>② `div(1.0, -2.0)` のように `b < 0` で `d > 0` 符号正規化を忘れる<br>③ 中間積 `10^12 * 10^12 = 10^24` を `Number` で計算して精度崩壊 | `roundDiv(n: bigint, d: bigint): bigint` を `d < 0n` なら `n = -n; d = -d` 正規化し、`const absN = n < 0n ? -n : n; const q = (2n * absN + d) / (2n * d); return n < 0n ? -q : q;` で実装。全中間演算は `BigInt` のみ。 |
| **P1-H15** | **CRITICAL** | 7, CF06 | **`const` 命令の `Number` 経由パースによる十進丸め誤差**。IEEE-754 `double` へ一度変換してから `× 1,000,000` すると十進の半整数がズレる。 | ① `value: 1.0000005` → `Number(1.0000005) * 1e6 = 1000000.4999999999` となり `Number` 経由だと `1000000` に誤丸め。厳密十進有理比なら **`1000001`**！<br>② `value: -0.0000005` → **`-1`**<br>③ `value: 1e10` → 飽和 `+10^12`（トークン長 `≤ 64`, `|e| ≤ 100` なので構文は合法、値のみ飽和）<br>④ `value: 1e101` → 指数 `> 100` で構文エラー拒否 | Bounded JSON パーサーが保持した**元の十進数値トークン文字列**から直接整数比 `(mantissa, exp10)` を組み立て、`roundDiv` で `S = 1,000,000` 単位へ変換し `±10^12` で飽和する。 |
| **P1-H16** | **CRITICAL** | 7, CF06 | **`mod`（Euclid 剰余）・`sqrt`（`BigInt` 整数平方根）・`sin`/`cos`（有理インデックス）の境界バグ**。 | ① `mod(-1, 3)` → Euclid 剰余は **`+2`**（JS `-1 % 3 = -1` は不合格）<br>② `mod(5, 0)` / `mod(5, -2)` → `0` + `MOD_DOMAIN`<br>③ `sqrt(10^12)` → `a * S = 10^18 > Number.MAX_SAFE_INTEGER`（`Math.sqrt` 使用不可、`BigInt` Newton 法 `isqrt` 必須、結果は `10^9`）<br>④ `sqrt(2)` → `2 * 10^12` の最近接整数 `1,414,214`（`1414213^2` より `1414214^2` が近い）<br>⑤ `sqrt(-1)` → `0` + `SQRT_DOMAIN`<br>⑥ `cos(121634)` → 有理シフト `992,611`（整数シフト `992,612` は不合格、SC-03 参照） | 全単項/二項命令の境界テーブル（正負・ゼロ・最大最小 `±10^12`・`10^24` 中間積・`±P` 付近・`isqrt` 半整数境界）を独立 Python オラクルと突き合わせる。 |
| **P1-H17** | **HIGH** | 3.2, 7, CF06, CF11 | **VM 状態ライフサイクル・出力排他・センサー量子化境界の誤り**。 | ① 制御 tick 間でレジスタを誤って 0 クリアする（仕様: レジスタは保持、出力と `diagFlags` のみ各 tick 先頭で 0 クリア）<br>② 同一 actuator に `output` と `brake` を両方記述、または `output` を 2 回記述したプログラムを通過させる<br>③ 電源切れ時に前回出力ラッチをクリアし忘れる<br>④ センサーへ `NaN` / `Infinity` が入った際に `0` や `±10^12` へクランプして隠蔽する（仕様: 丸め・飽和より前に `SIM_NUMERICAL_FAILURE`）<br>⑤ 角度センサーに `+π` や `3.14159` が入った際に `+3142 mrad` を出力（仕様: `[-π, π)` wrap → half-away-from-zero → `[-3141, 3141]` clamp、`±π` は `-3141`） | 静的検証で全レジスタ index (`0..N-1`)、sensor/actuator ID 存在、1 actuator 1 命令制限を検査。センサー量子化は `Number.isFinite` 先行検査＋専用ユニットテスト（`±π`, `±(π - 1e-6)`, `-0`, 各種単位 `0.001` / `0.01` / `0|1`）を必須化。 |

---

### 領域 D: P0 契約維持・PR #8 レビュー教訓・ブラウザ/性能/保守性

| ID | 深刻度 | 該当仕様節 / 出典 | 落とし穴・メカニズム | 敵対的反例ケース | 必須検証・防止策 |
|---|---|---|---|---|---|
| **P1-H18** | **HIGH** | 1.1, `architecture-deps.test.ts` | **DAG 依存違反・禁止 API 混入・浮動 semver**。P1 新設パッケージを `architecture-deps.test.ts` に登録せず、あるいは `packages/protocol` に `node:crypto` や `Date.now` を混入させる。 | ① `packages/protocol` が `node:crypto` で SHA-256 を計算 → ブラウザ Web Worker ビルド崩壊（P0 の `packages/math` 純粋 TS `sha256` を使うべき）<br>② `package.json` に `"ajv": "^8.17.1"` や `"@forge-arena/math": "workspace:*"` を記載 → `architecture-deps.test.ts` 違反 | 新設パッケージ（`protocol`, `catalog`, `assembly`, `controller-vm`）はすべて `package.json` 完全固定 semver、DAG 順守（`math` → `protocol` / `catalog` → `assembly` / `controller-vm` → `apps/web-worker` → `apps/web`）、禁止 API（`window`, `document`, `three`, `node:*`, `Date.now`, `performance.now`, `Math.random`）ゼロを自動検査。 |
| **P1-H19** | **HIGH** | 2, 10.3, 10.4, 12 | **ブラウザ CSP 違反（動的 `Ajv.compile`）・Worker プロトコル退行・初回バンドル肥大化**。 | ① 実行時に `new Ajv().compile(schema)` を呼ぶと内部で `new Function(...)` を使い、厳格 CSP 下のブラウザでクラッシュ<br>② `validate` メッセージが `MessageEnvelope` (`protocolVersion`, `workerEpoch`, `runId`, `requestId`) を欠く、または古い `workerEpoch` の `validate` を実行して結果を返す<br>③ 1024 命令 VM を 1 tick 実行するのに過剰な一時オブジェクト生成で GC スパイク・遅延 | Schema 検証はビルド時生成 standalone 関数または依存ゼロの厳格手書きバリデータ（`eval` / `new Function` ゼロ）を使用。`apps/web-worker` の `validate` は P0 の `workerEpoch` / `protocolVersion` ガードと協調中断設計をそのまま継承。 |
| **P1-H20** | **MEDIUM** | P0 PR #8 (`review-ledger.md`, `pr8.json`) | **P0 既存レビュー指摘の P1 での再発・P0 既存ファイルへの誤変更**。 | ① パッケージ内部ファイルへの deep-import（PR #8 `coldtea-pr-lens` 指摘）<br>② 非有限 tolerance/options 引数の素通り（`RL-014`, `RL-016`, `RL-034`）<br>③ 16進文字列の緩いパース（`RL-022`: `'1g'` を `0x01` として受理）<br>④ ドキュメントと実測 JSON の数値ドリフト（`RL-017`, `RL-021`, `RL-029`, `pr8.json` `kilo-code-bot`）<br>⑤ P0 既存テスト・`docs/p0/*`・`rulesets/p0-physics-config.json` の無断変更 | 下記「3. P0 契約・PR #8 既知指摘の引継ぎリスト」の全項目を P1 マージ前ゲートで自動・手動監査する。 |

---

## 3. P0 契約・PR #8 既知レビュー指摘の非退行リスト

PR #8 (`pr8.json`)、`docs/p0/review-ledger.md`（全83件中47件適用・47/47修正済）、および `docs/p0/adversarial-hazards-r0.md`（H-01〜H-10, M-01〜M-02）から、P1 で悪化・再発させてはならない契約と API 差異を抽出する。

### 3.1 P1 で絶対に悪化させてはならない P0 確定契約

1. **P0 既存ファイル不変契約**: `packages/physics-rapier/*`, `packages/physics-probes/*`, `rulesets/p0-physics-config.json`, `docs/p0/*`, `docs/adr/0001-physics-engine-p0.md`, `tests/physics/*`, `tests/conformance/cf01-*`, `tests/perf/*` を変更しない。`packages/math` の既存公開関数（`quaternion.ts`, `inertia.ts`, `sha256.ts`）のシグネチャ・数値挙動を変更しない。
2. **単一真実源の再利用（`packages/math`）**: 四元数検証・正準化（`validateQuatInput`, `canonicalizeQuat`）、基本形状慣性（`boxInertia`, `cylinderXInertia`, `sphereInertia`）、複合慣性合成・Jacobi 固有値分解（`composeCompositeMassProperties`, `decomposeInertiaTensor`）、3×3 逆行列（`invertMat3`）、純粋 TS SHA-256（`sha256Hex` 等）は P0 実装を直接呼び出す。独自再実装による数値ドリフトは減点対象。
3. **WASM / サプライチェーン / ビルド再現性（`RL-001`, `RL-046`, `RL-060`, `RL-068`, `RL-076`）**: `rm -rf node_modules && npm ci` がエラー 0 で通り、`npm run audit:wasm` が `0 SIMD / 0 Relaxed SIMD / 0 Atomics` を維持し、全 `package.json` が完全一致 semver であること。
4. **Worker セキュリティ & プロトコル契約（`RL-003`, `RL-010`, `RL-011`, `RL-014`, `RL-026`, `RL-030`）**:
   - `vite.config.ts` の `127.0.0.1` / `allowedHosts` 制限を緩めない。
   - Worker 側で `msg.type !== 'init' && msg.workerEpoch !== currentEpoch` ガードを全メッセージ種別（P1 追加の `validate` 含む）に適用する。
   - 長時間処理やバッチ検証が abort をブロックしないよう協調的 yield を維持する。
   - 数値オプションの `NaN` / `Infinity` 入力を `clampFiniteInt` 等で事前拒否する。
5. **Deep-import 禁止 & 公開エントリ遵守（PR #8 `coldtea-pr-lens` 指摘）**: 他パッケージの `src/*.ts` 内部パスを直接 import せず、必ずパッケージ公開エントリ（`@forge-arena/<pkg>`）経由で参照する。
6. **P0 既存テスト・ブラウザ E2E の完全維持**: `npm run typecheck`, `npm test`（P0 135テスト全件 + P1新規テスト全件）, `npm run build`, `npm run verify:oracle`, `node tests/e2e/run-browser-p0.mjs --skip-build` がすべて PASS すること。

### 3.2 PR #8 `pr8.json` 残存警告（P0 由来・P1 で踏み抜かないための注意事項）

PR #8 最終コミット `c975ae6` に対する `kilo-code-bot` / `cubic-dev-ai` レビューで記録された以下の 3 件は P0 既存ファイル内にあるため P1 では直接書き換えないが、P1 設計側で依存・悪化させないこと：
1. `determinism-harness.ts:107` — `BinaryStateWriter(0)` の無限ループ: P1 で独自のバイナリシリアライザを書く場合は `initialCapacity >= 1` を強制し、`ensure()` で `Math.max(1, cap * 2)` とする。
2. `determinism-harness.ts:1071` / `state-layout-p0.json:85` — `unwrappedAngle` の省略時フォールバック: P1 の IR / VM 状態シリアライズで暗黙のフォールバックや情報欠落（特に Tag 4 の `drive` vs `brake` 潰れ）を絶対に作らない。
3. `docs/p0/p0-scope-matrix.md:23`・`docs/p0/review-ledger.md:44,96` の数値転記ミス教訓: P1 のドキュメント・テストレポート・fixture 数値は**必ず実測コマンド出力から直接検証**し、推測値や過去ラウンドの古い数値を残さない。

---

## 4. P1 専用 100 点採点ルーブリック（全必須ゲート合格前提・相殺禁止）

### 4.1 必須ゲート（1 件でも FAIL なら総合判定 `FAIL` — 他項目での相殺禁止）

| Gate ID | 必須合格条件 | 検証方法 |
|---|---|---|
| **G-P1-01** | **P0 完全非退行**: P0 既存ファイル無改変、P0 17ファイル/135テスト全 PASS、`typecheck` / `build` / `audit:wasm` / `verify:oracle` 全 PASS | `git diff --stat`, `npm run typecheck`, `npm test`, `npm run build`, `npm run audit:wasm` |
| **G-P1-02** | **Bounded JSON & 入力境界（CF05/CF08）**: 512 KiB、UTF-8 fatal、BOM 拒否、孤立 surrogate 拒否、深さ 32、ノード 20,000（キー名含む）、重複キー（escape 復号後含む）、数値トークン 64 文字 / 指数 `|e| ≤ 100`、未知キー、prototype キー合法 ID、NFC/Bidi 検証全通過 | `packages/protocol` unit + CF05/CF08 テスト |
| **G-P1-03** | **Reference Rover 完全検証**: `fixtures/machines/reference-rover.json` がエラー 0 で合格し、`19.226 kg` / `800 cr` / `0.72 × 0.42 × 0.86 m` / 5 統合剛体 / 4 actuator / VM 出力が 13節と完全一致 | Reference Rover 統合テスト + Python 検算照合 |
| **G-P1-04** | **組立・3D 幾何・工学・ばね（5節 / 6.3節 / 8.1節）**: OBB/Cylinder 3D 交差（`0.5 mm` AND `0.1%`、接面過剰拒否 0）、レバー長角度条件、S1 掃引干渉、5節#7 接触除外証明、6.3節 6-DOF ばね・ダンパ安定性検査、8.1節ルールセット上限（可動47/actuator16/剛体48/collider160/質量比100:1/外形1.75m）全通過 | `packages/assembly` unit + property + 敵対的反例テスト |
| **G-P1-05** | **Controller VM 意味論・決定性（7節 / CF06 / CF12）**: 全命令・`BigInt` 中間値 `10^24`・負数 half-away-from-zero・Euclid `mod`・`BigInt isqrt`・有理インデックス `cos`（4096点固定テーブル＋ハッシュ）・診断フラグ・1024 命令・12 関節歩容 fixture・センサー量子化（`[-3141, 3141]` mrad・非有限即異常）・Tag 4 整合性全通過 | `packages/controller-vm` unit + CF06/CF12 + Python オラクル照合 |
| **G-P1-06** | **ブラウザ Web Worker `validate` 統合**: ブラウザ Worker 上で `validate` → `validation`（`MessageEnvelope`, `workerEpoch`, 構造化エラー最大100件, `eval`/`new Function` なし, Node 依存なし）が動作し、Headless Chromium E2E 通過 | `apps/web-worker` + Headless Chromium E2E |
| **G-P1-07** | **再現性・DAG・パッケージ健全性**: `rm -rf node_modules && npm ci` 通過、全 `package.json` 完全固定 semver、DAG 非循環、禁止 API ゼロ、deep-import ゼロ | `npm ci`, `tests/unit/architecture-deps.test.ts` |

### 4.2 カテゴリ別 100 点配点と具体的減点基準

| カテゴリ | 配点 | 100% 達成の根拠 | 具体的減点基準 |
|---|---:|---|---|
| **1. 仕様網羅 / 入力・Catalog** | **25** | 3.1/3.2/4/8.1/9/12 節の完全準拠。Bounded JSON 独自実装、2層上限分離（Schema vs `terrain-open-1`）、`ground-1.1` 全材質・全 SKU・ギア・S1・価格のハッシュ固定、3種ハッシュ分離、構造化エラー最大100件と決定論的順序 | ・Schema 層と Ruleset 層の上限混同（SC-01）: **-6**<br>・Bounded JSON のノード数（キー名漏れ）・深さ・escape 重複キー・数値トークン制限のいずれか欠陥: **-5〜-10（Gate FAIL）**<br>・`name` NFC/scalar数/Bidi/C0-C1 検証漏れ、または `physicsHash` 汚染: **-5**<br>・`ballast` 未知キー許容や `motor` X延長・S1/取付具コストの1円/1g誤差: **-4**<br>・Prototype キー（`constructor`/`toString`）でクラッシュ/誤拒否: **-4**<br>・エラーコード体系の不統一・非決定的順序・100件超過未制限: **-2〜-3** |
| **2. 組立・工学・数値精度** | **25** | 5節 #1–#7 + 追加規範、6.3節 ばね/ダンパ安定条件、8.1節 動的外形・質量比、13節 Reference Rover 精密一致。P0 `packages/math` 再利用による `f64` 慣性精度（相対 Frobenius `≤ 1e-10`） | ・OBB/Cylinder 3D 交差で接面を過剰拒否、または `0.5 mm` / `0.1%` AND 条件の片側欠落: **-8〜-12（Gate FAIL）**<br>・関節軸レバー長条件 `L*2*sin(θ/2) ≤ 0.5 mm` や表面距離 `≤ 0.5 mm` 未検査: **-5**<br>・6.3節 ばね安定検査で `dt=1/120` 誤用、回転項省略、または `c*δ/m_eff ≤ 0.5` 欠落: **-5**<br>・S1 掃引干渉未実装、または 5節#7 の一律接触除外（証明なし）: **-5**<br>・P0 `packages/math` を使わず独自再実装して数値ドリフト: **-4**<br>・自由浮遊 `motor` や固定/可動ループ判定の抜け: **-4** |
| **3. VM 意味論・決定性** | **25** | 7節・9節・9.1節 Tag 4・CF06/CF08/CF12 完全準拠。全命令の厳密 `BigInt` 演算、十進生トークンパース、有理インデックス `cos`、固定4096点テーブル＋ハッシュ、センサー量子化・非有限検出、`xorshift32` PRNG | ・`cos` に整数シフト（`+1570796`）を使用（SC-03）または実行時 `Math.sin` でテーブル生成: **-8（Gate FAIL）**<br>・`roundDiv` 負数丸め誤り、`Number` 経由 `const` パース、`mod` 負数非Euclid、`Math.sqrt` 使用: **-6〜-10（Gate FAIL）**<br>・Tag 4 (`stateDigest`) で `drive`/`brake` 区別不能・ビット割当未定義（SC-02）: **-6**<br>・センサー非有限値のクランプ隠蔽、または角度 `±3.142 rad` 出力: **-5**<br>・1 actuator 重複 `output`/`brake` 未拒否、または tick 間でレジスタ誤クリア: **-4**<br>・`xorshift32` の `seed=0` 許可・符号付きシフトバグ・バイアス残存: **-3** |
| **4. ブラウザ・性能・資源** | **15** | ブラウザ Web Worker 完結、`eval`/`new Function` ゼロ（CSP 適合）、P0 `TransferableBufferPool`・`workerEpoch` 契約維持、`import → validate` 高速（代表機体 `≪ 1 s`）、1024 命令 VM 低レイテンシ・低 GC、Headless Chromium E2E 通過 | ・ブラウザ Worker で動作不能、または `eval`/`new Function` 使用: **-10（Gate FAIL）**<br>・`workerEpoch` / `runId` / `protocolVersion` ガード漏れ（`RL-010` 再発）: **-5**<br>・代表機体 `validate` > 100 ms、または 1024 命令 VM 1 tick > 1 ms（性能予算圧迫）: **-3〜-5**<br>・初回バンドルに不要依存（Node polyfill, 比較エンジン等）混入: **-3**<br>・巨大不正入力（512 KiB 超・ノード 20,000 超）で早期停止せず一時 OOM/フリーズ: **-4** |
| **5. 保守性・再現性・Patch 品質** | **10** | 1.1節ディレクトリ構成・DAG 厳守、完全固定 semver、`npm ci` 一発成功、deep-import ゼロ、P0 既存ファイル無改変、仕様矛盾の ADR 記録、テスト・文書の数値 1:1 同期 | ・P0 既存ファイルの無断改変・退行: **-10（Gate FAIL）**<br>・浮動 semver（`^`/`~`/`workspace:*`）または `package-lock.json` 不整合: **-5（Gate FAIL）**<br>・パッケージ境界を跨ぐ deep-import: **-3**<br>・仕様未確定点（SC-01〜SC-06）の独断緩和・文書未記載: **-3**<br>・テスト/ドキュメント間の数値不一致・コメント不整合: **-1〜-2** |

---

## 5. Round 1 以降で独立敵対的レビュアーが投入する反例攻撃リスト

実装提出後、Agent 10 は以下の反例ケースが既存テストをすり抜けていないか重点的に監査・攻撃テストする。

1. **JSON 構文攻撃**:
   - `{"parts":[...],"\u0070arts":[...]}`（escape 復号後重複キー）
   - UTF-8 BOM 付き正常 `reference-rover.json`
   - 524,288 B（ちょうど 512 KiB、合法） vs 524,289 B（1 B 超過、拒否）
   - 深さ 32（合法） vs 深さ 33（拒否）
   - 合計ノード数 20,000（キー名含む、合法） vs 20,001（拒否）
   - `const` に `1.0000005`（厳密 `1000001`）、`-0.0000005`（厳密 `-1`）、`1e100`（合法・飽和）、`1e101`（パースエラー）、64 文字数値（合法） vs 65 文字数値（拒否）
2. **Unicode / Prototype / Hash 攻撃**:
   - `name` に NFD 結合文字・80 絵文字（320 B 境界）・81 絵文字・`U+202E` (RLO)・`U+0085` (NEL)
   - ID に `"constructor"`, `"toString"`, `"valueOf"` を使用した合法機体
   - `reference-rover.json` の `parts`/`joints`/`actuators`/`sensors` 配列を逆順にし、`name` を変更 → `physicsHash` ビット完全一致、`rawMachineHash` / `machineHash` は不一致
   - `q = [0, 1, 0, -1e-13]` と `[0, 1, 0, +1e-13]` → 正規化後 `physicsHash` 完全一致
3. **3D 幾何・工学・ばね攻撃**:
   - Reference Rover の完全接面（`2.78e-17 m` ノイズ）で過剰拒否されないこと
   - 薄板 `0.015 × 1.5 × 1.5 m` 同士の `0.4 mm` 侵入（距離 OK だが体積比 `2.67% > 0.1%` → 拒否）
   - 大箱 `1.0 m³` と小角棒 `0.015 m` の `0.6 mm` 侵入（体積比 OK だが距離 `> 0.5 mm` → 拒否）
   - 45° 回転させた非交差 `box` ペアおよび `wheel` 近接フレーム（AABB は交差するが 3D 非交差 → 合法）
   - `tube` の中空穴を通る細い `box`（外径円柱衝突モデル → `OVERLAP` 拒否）
   - 長さ `1.5 m` 部品の `0.004 rad` 傾き `hinge`（`dot = 0.999992` だがレバー長誤差 `6 mm > 0.5 mm` → 拒否）
   - 自由浮遊 `motor`（固定統合先に `motor` 以外の部品なし → 拒否）
   - 6-DOF 回転項で破綻する `k = 5000` ばね、および `k = 0, c = 300` 軽量剛体ダンパ（`c*δ/m_eff > 0.5` → 拒否）
   - S1 初期 `x = 0` 非干渉だが `x = -0.06` でホストに食い込む設計（掃引干渉 → 拒否）
   - 固定関節 60 本・可動関節 4 本の機体（Schema 合法・Ruleset 合法） vs 可動関節 48 本（Schema 合法・`terrain-open-1` 拒否） vs `actuators = 17`（Schema 合法・`terrain-open-1` 拒否）
4. **Controller VM 攻撃**:
   - `cos(121634)` = `992,611`、`cos(-x) === cos(x)`（全象限対称性）
   - `sin(3141593)` = `-1`、`cos(3141593)` = `-1,000,000`
   - `roundDiv(-1, 2) = -1`、`mul(1e6, 1e6)` 飽和、`div(1, -2)` 符号正規化、`mod(-1, 3) = 2`、`sqrt(10^12) = 10^9`（`BigInt` 必須）
   - 同一 actuator への `output` + `brake` 混在（拒否）
   - 1024 命令プログラム + 12 関節歩容 fixture の決定性・性能実測
   - センサー入力 `NaN` / `Infinity` / `±π` / `-0` の処理確認
