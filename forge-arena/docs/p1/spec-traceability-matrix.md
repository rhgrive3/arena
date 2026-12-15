# FORGE ARENA — P1 仕様トレーサビリティマトリクス

**対象仕様:** `FORGE_ARENA_design_v1.3.md`（1.1, 3.1, 3.2, 4, 5, 6.3(ばね安定), 7, 9, 9.1(Tag 4), 10.4(validate), 12, 13, 14.1–14.6）  
**P0 ベースライン:** `docs/p0/p1-p2-handoff.md`  
**P1 正式状態レイアウト:** `docs/p1/state-layout-p1.json`（Tag 4 `controller_vm`）

---

## 1. アーキテクチャ・座標・データ契約（1.1, 3.1, 3.2 節）

| 要件 ID | 仕様節 | 規範要件（数値・制約） | P1 実装担当モジュール | 検証・テスト対応 | ステータス |
|---|---|---|---|---|---|
| REQ-1.1-01 | 1.1 | DAG 依存方向 `protocol/math/catalog → assembly → sim-core/adapter → web/worker`、循環参照・越境相対 import 禁止 | 全 `packages/*/package.json`, `apps/web-worker/package.json` | `tests/unit/architecture-deps.test.ts`（DAG・循環・越境相対 import 検出） | P1 必須 |
| REQ-1.1-02 | 1.1 | コアパッケージで `window`/`document`/`three`/`node:*`/`Date.now`/`performance.now`/`Math.random` 全面禁止、および決定性コアでの `Math.sin`/`cos`/`acos`/`asin` 超越関数ゼロ（`R1-04`） | `packages/{protocol,catalog,assembly,controller-vm}/src` | `tests/unit/architecture-deps.test.ts`（静的禁止 API・`R1-04` 超越関数ゼロ回帰テスト） | P1 必須 |
| REQ-3.1-01 | 3.1 | 右手座標 `+X右/+Y上/-Z前`、SI 単位のみ、価格整数 cr、wheel/cylinder 軸 `+X` 統一 | `packages/protocol/src/types.ts`, `packages/catalog`, `packages/assembly` | `tests/unit/p1-catalog.test.ts`, `tests/unit/p1-assembly-graph.test.ts` | P1 必須 |
| REQ-3.1-02 | 3.1 | 四元数 `[x,y,z,w]` 有限値・ノルム誤差 `≤ 1e-5`、`-0 → +0`、NaN/Infinity 拒否、位置各成分 `±2 m` 以内 | `packages/protocol/src/{types,schema-validator,normalize}.ts`（`@forge-arena/math` 再利用） | `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`CF05`, `CF12`: `QUAT_INVALID`, `NON_FINITE_NUMBER`, `DIMENSION_RANGE`） | P1 必須 |
| REQ-3.1-03 | 3.1 | ID 正規表現 `/^[A-Za-z][A-Za-z0-9_-]{0,31}$/`、正規化時に配列順を ID 昇順固定（VM 命令列は順序保持） | `packages/protocol/machine.schema.json`, `packages/protocol/src/normalize.ts` | `tests/unit/p1-protocol-jcs.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`CF05`, `CF08`） | P1 必須 |
| REQ-3.2-01 | 3.2 | トップレベル必須 9 キー（`schemaVersion:"1.0"`, `catalogVersion:"ground-1.1"`, `name`, `root`, `parts[1..128]`, `joints[0..127]`, `actuators[0..32]`, `sensors[0..32]`, `controller`）、全オブジェクト未知キー拒否 | `packages/protocol/machine.schema.json`, `packages/protocol/src/schema-validator.ts` | `tests/unit/p1-protocol-jcs.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`SCHEMA_INVALID`, `UNKNOWN_KEY`） | P1 必須 |
| REQ-3.2-02 | 3.2 | Bounded JSON パーサー: UTF-8 fatal decode、BOM 拒否、上限 512 KiB（エラーコード **`JSON_SIZE_LIMIT`** 統一）、深さ 32（root=1）、総ノード 20,000（値+object member 名）、エスケープ復号後重複キー拒否、孤立 surrogate 拒否、数値トークン上限（≤64 文字・`|e|≤100`）、prototype 安全索引（`Map`） | `packages/protocol/src/bounded-json.ts` | `tests/unit/p1-bounded-json.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`JSON_*` 全 9 コード・`JSON_SIZE_LIMIT` 統一確認） | P1 必須 |
| REQ-3.2-03 | 3.2 | `name`: NFC 後 1–80 Unicode scalar values、UTF-8 ≤ 320 bytes、C0/C1・Bidi 制御文字・孤立 surrogate 禁止 | `packages/protocol/src/schema-validator.ts`, `normalize.ts` | `tests/unit/p1-protocol-jcs.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`CF08`: `NAME_INVALID`） | P1 必須 |
| REQ-3.2-04 | 3.2 | 部品 7 種（`box`, `tube`, `wheel`, `motor`, `battery`, `computer`, `ballast`）の厳密キー・寸法範囲・電池 ≤ 1 個（動力使用時必須：`BATTERY_REQUIRED`）・computer = 1 個必須 | `packages/protocol/src/{types,schema-validator}.ts`, `machine.schema.json`, `packages/assembly` | `tests/unit/p1-assembly-graph.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`DIMENSION_RANGE`, **`BATTERY_REQUIRED` 回帰テスト**, `COMPUTER_REQUIRED`） | P1 必須 |
| REQ-3.2-05 | 3.2 | 関節 3 種（`fixed`, `hinge`, `slider`）、`a ≠ b`、アンカー外形内/接面、初期世界アンカー差 ≤ 1 mm、軸同方向、`limit` は 0 を含む（hinge `±π`、slider `±0.06 m`）、`spring.k ∈ [0,5000]`, `c ∈ [0,300]`, `rest === 0` | `packages/protocol/machine.schema.json`, `packages/assembly/src/joints-anchors.ts` | `tests/unit/p1-assembly-graph.test.ts`, `tests/unit/p1-interference-s1.test.ts`（`ANCHOR_MISMATCH`, `AXIS_MISMATCH`, `S1_GEOMETRY_INVALID`） | P1 必須 |
| REQ-3.2-06 | 3.2 | S1 直動ユニット幾何契約: 初期 `worldB - worldA = 0.30*n`（軸/横誤差 ≤ 1 mm）、外筒 L=0.20m/ro=0.025m/ri=0.014m、ロッド L=0.19m/r=0.012m、初期挿入 0.09m（最伸長 0.03m/最短 0.15m）、全ストローク局所掃引検証 | `packages/catalog`, `packages/assembly/src/s1-unit.ts` | `tests/unit/p1-interference-s1.test.ts`（`PH21` 静的幾何・掃引テスト: `S1_GEOMETRY_INVALID`） | P1 必須 |
| REQ-3.2-07 | 3.2 | 駆動ユニット: hinge 専用、1 関節・1 motor につき 1 actuator、全 motor が 1 actuator に対応、joint `a === motor`、出力端 `[lengthX/2, 0, 0]`・出力軸 `+X` に許容差比較一致、motor は固定統合先に他部品必須 | `packages/assembly/src/{graph,joints-anchors}.ts` | `tests/unit/p1-assembly-graph.test.ts`（`MOTOR_UNATTACHED`, `ACTUATOR_DUPLICATE`, `ACTUATOR_INVALID`） | P1 必須 |
| REQ-3.2-08 | 3.2 | センサー全 22 種展開（`jointPosition`..`motorCurrent`）と対象ドメイン一致（joint / part / battery / actuator） | `packages/protocol/src/{types,schema-validator}.ts`, `machine.schema.json`, `packages/assembly` | `tests/unit/p1-assembly-graph.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`REF_UNKNOWN`, `REF_KIND_MISMATCH`, `SENSOR_INVALID`） | P1 必須 |

---

## 2. 部品カタログ（4 節 `ground-1.1`）

| 要件 ID | 仕様節 | 規範要件（数値・制約） | P1 実装担当モジュール | 検証・テスト対応 | ステータス |
|---|---|---|---|---|---|
| REQ-4-01 | 4 | 材料 3 種（`AL6061`: 2700 kg/m³, 8 cr/kg, metal; `STEEL`: 7850, 2, metal; `HDPE`: 950, 30, polymer）、共通最小寸法（box 各辺 ≥ 0.015 m、tube 肉厚 ≥ 0.003 m）、価格 `ceil(mass * pricePerKg)` の厳密境界算出（IEEE-754 +1 cr 過剰課金防止：`R1-05`） | `packages/catalog` | `tests/unit/p1-catalog.test.ts`（カタログ定数・`PH24` 非支配関係・**`R1-05` 厳密 `ceil` コスト回帰テスト**） | P1 必須 |
| REQ-4-02 | 4 | 全 SKU 定数一致（`W090/W140/W210`, `B30/B50/B100/B200`, `C1`, `M200/M400`）および `Ke === Kt === 0.0382` | `packages/catalog` | `tests/unit/p1-catalog.test.ts` | P1 必須 |
| REQ-4-03 | 4 | ギアユニット（ratio 1/3/5/10/20: 質量 0.05/0.08/0.12/0.18/0.30 kg、価格 5/8/12/18/30 cr、効率 0.95/0.92/0.90/0.87/0.82、X 延長 `0.02 + 0.001*ratio m`） | `packages/catalog` | `tests/unit/p1-catalog.test.ts` | P1 必須 |
| REQ-4-04 | 4 | 付属品質量・価格: fixed 2cr/0.02kg、hinge 5cr/0.06kg（両アンカー 50/50・等価小球 r=0.01m）、S1 20cr（外筒 0.24kg + ロッド 0.24kg、別途 0.12kg 加算禁止）、ばね `0.05+2e-5*k+1e-4*c` kg / `5+ceil(0.002*k+0.02*c)` cr（厳密 `ceil`: `R1-05`）、センサー 2cr | `packages/catalog`, `packages/assembly` | `tests/unit/p1-catalog.test.ts`（**`R1-05` ばね厳密 `ceil` 回帰テスト**）、Reference Rover 検算（19.226 kg / 800 cr） | P1 必須 |
| REQ-4-05 | 4 | ハッシュ固定カタログ JSON（`getCatalogHash()` が JCS + SHA-256 で決定的） | `packages/catalog` | `tests/unit/p1-catalog.test.ts`（`CF09` カタログ変更ハッシュ検知） | P1 必須 |

---

## 3. 組立検証・物理モデル生成・ばね安定条件（5 節, 6.3 節, 8.1 節）

| 要件 ID | 仕様節 | 規範要件（数値・制約） | P1 実装担当モジュール | 検証・テスト対応 | ステータス |
|---|---|---|---|---|---|
| REQ-5-01 | 5 (#1–#2) | ID 一意・参照・kind 一致・型・配列上限・数値範囲検証、全付属品込みの質量・価格・外接寸法算出 | `packages/assembly/src/assemble.ts` | `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`CF05`） | P1 必須 |
| REQ-5-02 | 5 (#3) | 初期体積交差検査: broadphase AABB → 形状交差。許容侵入 `≤ 0.5 mm` **かつ**体積比 `≤ 0.1%`（小さい方の体積が分母）。S1 入れ子ペアのみ例外、motor ハウジング例外なし、tube 穴通過禁止 | `packages/assembly/src/interference.ts` | `tests/unit/p1-interference-s1.test.ts`（接面合格・浅い侵入境界・重複拒否・motor 重複拒否: `OVERLAP`） | P1 必須 |
| REQ-5-03 | 5 (#3 追加規範) | 接続部レバー長傾斜変位 `≤ 0.0005 m`（`R1-04` 超越関数ゼロ代数評価）、fixed/hinge 表面距離 `≤ 0.5 mm`、アンカー差 `≤ 1 mm` + 外形内/表面条件 | `packages/assembly/src/joints-anchors.ts` | `tests/unit/p1-assembly-graph.test.ts`, `tests/unit/architecture-deps.test.ts`（`AXIS_MISMATCH`, `SURFACE_GAP`, `ANCHOR_MISMATCH`, `R1-04`） | P1 必須 |
| REQ-5-04 | 5 (#4–#5) | 固定関節 union-find 統合（固定ループ許可）、可動グラフは root を含む連結木（平行可動エッジ・可動閉ループ・非連結拒否） | `packages/assembly/src/graph.ts` | `tests/unit/p1-assembly-graph.test.ts`（`DISCONNECTED`, `JOINT_CYCLE`） | P1 必須 |
| REQ-5-05 | 5 (#5–#6) | 複合剛体質量・COM・慣性テンソル（平行軸定理 + 等価小球 `(2/5)mr^2 I_3`）＋ Jacobi 固有値分解（`@forge-arena/math` 再利用、相対 Frobenius `≤ 1e-10`、正定値・直交・`det=+1`・三角不等式） | `packages/assembly/src/mass-inertia.ts` → `@forge-arena/math` | `tests/physics/ph02-mass-inertia.test.ts`, `tests/physics/ph03-fixed-merge.test.ts` | P1 必須 |
| REQ-5-06 | 5 (#7) | 固定統合内の自己衝突除外。可動 hinge は全可動域非干渉を保守的に証明できた collider ペアのみ `excludedColliderPairs` へ登録（Proof 1 は軸方向厳密分離 `axialGap >= -1e-12` のみ許可し `-0.5 mm` 軸重なり過剰除外を禁止：`R1-03`）。S1 は入れ子ペアのみ例外 | `packages/assembly/src/collision-exclusion.ts`（P2 で `setExcludedColliderPair` へ接続） | `tests/unit/p1-interference-s1.test.ts`（hinge 非干渉証明・**`R1-03` 軸重なり回帰テスト**・S1 除外ペアテスト） | P1 必須 |
| REQ-6.3-01 | 6.3 | ばね安定条件（`δt = 1/240 s`）: 6-DOF 逆有効質量 `1/m_eff = 1/m_a + 1/m_b + (r_a×n)^T I_a^-1 (r_a×n) + (r_b×n)^T I_b^-1 (r_b×n)` の合法域全体保守上界に対し `δt*sqrt(k/m_eff) ≤ 0.25` かつ `c*δt/m_eff ≤ 0.5` | `packages/assembly/src/spring-stability.ts`（`@forge-arena/math` `invertMat3` 再利用） | `tests/unit/p1-interference-s1.test.ts`（`PH21` ばね安定境界・過大 k/c 拒否: `SPRING_UNSTABLE`） | P1 必須 |
| REQ-8.1-01 | 8.1 | ルールセット上限（P1 正式サポート: `terrain-open-1`）: 総質量 ≤ 50 kg、初期外接 `1.5×1.2×1.8 m`、動的外形半径 ≤ 1.75 m、部品 ≤ 128、動的剛体 ≤ 48、collider ≤ 160、可動関節 ≤ 47、actuator ≤ 16、sensor ≤ 32、最小動的剛体質量 ≥ 0.05 kg、関節質量比 ≤ 100:1、モーター定格合計 ≤ 2000 W、価格 ≤ 1000 cr | `packages/assembly/src/{mass-inertia,assemble}.ts` | `tests/unit/p1-assembly-graph.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`MASS_LIMIT`, `COST_LIMIT`, `POWER_LIMIT`, `ENVELOPE_LIMIT`, `BODY_LIMIT`, `COLLIDER_LIMIT`, `JOINT_LIMIT`, `MASS_RATIO_LIMIT` 等） | P1 必須 |

---

## 4. 制御言語 VM・決定性・Tag 4・Worker・配布契約（7, 9, 9.1, 10.4, 12, 13 節）

| 要件 ID | 仕様節 | 規範要件（数値・制約） | P1 実装担当モジュール | 検証・テスト対応 | ステータス |
|---|---|---|---|---|---|
| REQ-7-01 | 7 | `registers` 1–128（初期 0・tick 間保持）、`program` 1–1024 命令、ループ/ジャンプ/乱数/外部時刻なし、全 21 命令の厳密動作 | `packages/controller-vm/src/vm.ts` | `tests/unit/p1-controller-vm.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`CF06`） | P1 必須 |
| REQ-7-02 | 7 | `BigInt` 固定小数点 `S = 1,000,000`、範囲 `±10^12`（実数 `±10^6`）、`roundDiv`、`mul`/`div`/`mod`（Euclid 剰余、`b≤0` で 0+診断）/`sqrt`（最近接整数、等距離は上、負で 0+診断）、JSON 定数は `MachineIR.controller.constRawTokens` / `ValidateAndAssembleResult.constRawTokens` 経由で `raw` 十進トークン厳密パース（≤64 文字・`|e|≤100`・half-away-from-zero・飽和、`R1-02`） | `packages/protocol/src/{bounded-json,schema-validator}.ts`, `packages/assembly/src/assemble.ts`, `packages/controller-vm/src/fixed-point.ts`, `apps/web-worker/src/p1-validate-handler.ts` | `tests/unit/p1-controller-vm.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`CF06`・**`constRawTokens` 無損失伝搬回帰テスト**） | P1 必須 |
| REQ-7-03 | 7 | 4096 点固定周期 sin/cos テーブル（周期 `6,283,185`、π `3,141,593`）、線形補間 + `roundDiv`、cos は 1/4 周期シフト、テーブルハッシュ固定 | `packages/controller-vm/src/trig-table.ts` | `tests/unit/p1-controller-vm.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（Python 55 桁オラクル一致・`CF06`） | P1 必須 |
| REQ-7-04 | 7 | 1 actuator に対する複数 `output`/`brake`（混在含む）を静的拒否、`output` は `[-1,1]`、`brake` は `[0,1]` クランプ、各制御 tick 先頭で出力・診断フラグを 0 クリア、`DIV_ZERO`/`MOD_DOMAIN`/`SQRT_DOMAIN`/`SATURATED` を OR 蓄積・4 種累計件数保持 | `packages/controller-vm/src/vm.ts` | `tests/unit/p1-controller-vm.test.ts`（`CF06`: `CONTROLLER_INVALID`, snapshot/restore） | P1 必須 |
| REQ-9-01 | 9 | RFC 8785 互換 JCS、3 種 SHA-256（`rawMachineHash`, `machineHash`, `physicsHash`）、表示名変更が `physicsHash` に影響しないこと、四元数 `q` と `-q`・`w=0` 近傍の正準化 | `packages/protocol/src/normalize.ts` | `tests/unit/p1-protocol-jcs.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（`CF08`, `CF12`） | P1 必須 |
| REQ-9-02 | 9 | コース生成専用 32-bit `xorshift32` PRNG（seed=0 拒否、指定 unsigned32 混合、0→`0x6d2b79f5`、rejection sampling） | `packages/protocol/src/prng.ts`（P1 追加モジュール） | `tests/property/p1-metamorphic-fuzz.test.ts`（PRNG 決定性・一様性・seed=0 拒否） | P1 必須 |
| REQ-9.1-01 | 9.1 | `FORGE-STATE-1` Tag 4 (`controller_vm`) バイナリ符号化（**`docs/p1/state-layout-p1.json`** 正式契約完全一致: `[u16 tag=4][u32 payloadByteLength]`, `registers: u32 + i64[]`, `actuatorOutputs: u32 + (i64 drive, i64 brake)[]`, `lastTickDiagFlags: u32`, 4 種 `cumulativeDiagCounts` 各 `u32`、LE、デコード時の配列確保前境界チェックによる OOM 防止） | `packages/controller-vm/src/state-codec.ts`, `docs/p1/state-layout-p1.json` | `tests/unit/p1-controller-vm.test.ts`（`docs/p1/state-layout-p1.json` 照合・ラウンドトリップ・異常ヘッダ OOM 防止境界テスト） | P1 必須 |
| REQ-10.4-01 | 10.4 | Web Worker `validate` ↔ `validation` メッセージ契約（`MessageEnvelope` 共通フィールド維持、`status: 'OK' \| 'INVALID_INPUT' \| 'NUMERICAL_FAILURE'`、`catalogHash` 常時返却、`ValidationIrSummary` の `initialCenterOfMassM` / `maxDynamicRadiusM`、`P1EpochRunGuard` の `expectedRunId === null` 厳格拒否および `getStats()`、`terrain-open-1` 正式対応・未実装部門 `RULESET_UNSUPPORTED`、最大 100 件診断、P0 4-buffer プール非破壊） | `apps/web-worker/src/p1-validate-handler.ts`, `apps/web-worker/src/worker.ts` | `tests/e2e/run-browser-p1.mjs`, `docs/p1/browser-p1-report.json`（Worker `validate`/`validation`・ガード・P0 プール回帰テスト） | P1 必須 |
| REQ-12-01 | 12 | 安定エラー形式 `{code, path, message, details?}`、上限 100 件・決定的ソート、`WebApiStatus` 分離（`OK`/`INVALID_INPUT`/`NUMERICAL_FAILURE`/`HOST_ABORT`/`BENCH_FAILED`）、暗黙修正禁止 | `packages/protocol/src/types.ts`, `apps/web-worker/src/p1-validate-handler.ts` | `tests/conformance/cf05-cf06-cf08-cf12.test.ts`, `tests/e2e/run-browser-p1.mjs`（`CF11` ステータス分離・100 件上限） | P1 必須 |
| REQ-13-01 | 13 | サンプル機体 `Reference Rover` フィクスチャ検証通過: 部品 11、関節 10、駆動 4、センサー 3、質量 `19.226 kg`、価格 `800 cr`、外接 `0.72×0.42×0.86 m`、定格合計 `1600 W`、VM 10 レジスタ / 22 命令実行 | `fixtures/machines/reference-rover.json` + 全 P1 パッケージ | `tests/conformance/cf05-cf06-cf08-cf12.test.ts`, `tests/e2e/run-browser-p1.mjs`, `docs/p1/python-p1-reference.json` | P1 必須 |

---

## 5. 実装順序・受入試験ゲート対応（14.1–14.6 節）

| 仕様節 | 内容 | P1 での適用範囲・受入基準 | P2 以降へ引き継ぐ範囲 |
|---|---|---|---|
| **14.1** | フェーズと出口条件 | **P1 出口条件:** schema・catalog・assembly・VM・Web Worker `validate` を実装し、正常/不正フィクスチャ、質量・慣性、接続、予算、VM unit test、Reference Rover 静的検算が全通過すること | P2: 物理 adapter 結合・6.2 陰的駆動・センサー・固定 tick。P3: コース・採点・リプレイ |
| **14.2** | 物理適合テスト（PH01–PH28） | P1 で静的・解析検証可能な範囲を検証: **PH02/PH03**（複合剛体質量/COM/慣性分解）、**PH21**（S1 幾何/質量対称性/6-DOF ばね安定）、**PH24**（材料最小寸法・価格丸め・非支配関係）。P0 通過済み（PH01/02/04/05/06/14）の回帰ゼロを維持 | 実走・接触・駆動・コース依存（PH07–PH13, PH15–PH20, PH22–PH23, PH25–PH28）は P2–P3 で実施 |
| **14.3** | 競技・入力・再現性ゲート（CF01–CF14） | P1 必須ゲート: **CF05**（全不正入力拒否＋正常境界過剰拒否なし）、**CF06**（VM 全命令・BigInt `10^24`・丸め・trig・1024 命令・12 関節歩容 fixture）、**CF07**（依存関係テストで描画/時計/超越関数非混入確認）、**CF08**（配列置換・name 変更で `physicsHash` 一致、NFC/NFD・Bidi・prototype・ノード上限）、**CF09**（catalog 変更でハッシュ変化）、**CF11**（入力不正と数値異常の明確分離）、**CF12**（`q`/`-q`・`w=0`・`-0`・量子化境界） | CF01–CF04, CF10, CF13–CF14 は P2–P5 で順次拡張・実機検証 |
| **14.4** | UI・性能ゲート | P1 対象外（Worker `validate` のヘッドレス単体/統合検証のみ実施。P0 E2E スイートの非退行を維持） | P4–P5 で Playwright 複数ビューポート・実機 iOS/Android 計測を実施 |
| **14.5** | 自己改善ループ | P1 完了前に (1) 実装 → (2) `npm run typecheck` + `vitest run` 全通過 → (3) 敵対的レビュー・独立交差検証（`docs/p1/review-round-1.md`, `cross-verify-*-r1.md`）→ (4) 修正・回帰フィクスチャ追加 → (5) 再検証を実施し、未実施項目を合格と偽らない | 各フェーズで同ループを継続 |
| **14.6** | 100 点評価基準 | P1 は「工学・物理整合性（質量・慣性・S1・ばね安定）」「公平性・再現性（Bounded JSON・JCS・BigInt VM・決定論ハッシュ）」「設計自由度・拡張性（安定型契約・DAG 分離）」「保守性（仕様トレーサビリティ・フィクスチャ・テストログ）」の基盤を無欠損で確立 | 実走・スマホ性能・3D UI/UX 配点は P2–P6 の実測で確定 |

---

## 6. Round 1 敵対的レビュー・交差検証 修正トレーサビリティ

| 修正項目 | 対象要件・契約 | 実装・契約ドキュメント | 新規回帰テスト対応 |
|---|---|---|---|
| **Tag 4 正式契約改訂** | REQ-9.1-01 / `api-contract.md` §1.2, §5.2 | `docs/p1/state-layout-p1.json`, `packages/controller-vm/src/state-codec.ts`（`drive`/`brake` 分離 + 4 種 `cumulativeDiagCounts` + 確保前境界チェック） | `tests/unit/p1-controller-vm.test.ts`（`state-layout-p1.json` 照合・異常長ヘッダ拒否） |
| **`JSON_SIZE_LIMIT` 統一** | REQ-3.2-02 / `api-contract.md` §2.1, §2.2 | `packages/protocol/src/bounded-json.ts` | `tests/unit/p1-bounded-json.test.ts`（512 KiB 超過時 `JSON_SIZE_LIMIT` 回帰） |
| **`BATTERY_REQUIRED` 検証** | REQ-3.2-04 / `api-contract.md` §2.2, §4.2 | `packages/protocol/src/schema-validator.ts`, `packages/assembly/src/assemble.ts` | `tests/unit/p1-assembly-graph.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（動力あり・電池なし機体の `BATTERY_REQUIRED` 回帰） |
| **`constRawTokens` 無損失伝搬** | REQ-7-02 / `api-contract.md` §4.1, §4.2, §5.3 | `MachineIR.controller.constRawTokens`, `ValidateAndAssembleResult.constRawTokens`, `apps/web-worker/src/p1-validate-handler.ts` | `tests/unit/p1-controller-vm.test.ts`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts`（float64 劣化境界十進定数の厳密パース回帰） |
| **`R1-03` 軸重なり過剰除外防止** | REQ-5-06 / `api-contract.md` §4.2 | `packages/assembly/src/collision-exclusion.ts`（Proof 1 の `-0.5 mm` 許容撤廃、`axialGap >= -1e-12` 厳格化） | `tests/unit/p1-interference-s1.test.ts`（`-0.5 mm < axialGap < 0` で回転時径方向干渉するヒンジペアが除外されない回帰テスト） |
| **`R1-04` 超越関数ゼロ** | REQ-1.1-02, REQ-5-03 / `api-contract.md` §1.1 | `packages/assembly/src/*`（`Math.sin`/`cos`/`acos`/`asin` 完全撤去） | `tests/unit/architecture-deps.test.ts`（決定性コアの超越関数ゼロ静的スキャン回帰テスト） |
| **`R1-05` 厳密 `ceil` コスト** | REQ-4-01, REQ-4-04 / `api-contract.md` §3.2 | `packages/catalog`（構造部品・ばねの `ceil` 計算における IEEE-754 +1 cr 誤差排除） | `tests/unit/p1-catalog.test.ts`（整数境界での厳密 `ceil` コスト回帰テスト） |
| **Worker 契約・ガード・部門制限** | REQ-10.4-01, REQ-12-01 / `api-contract.md` §6.1, §6.2 | `apps/web-worker/src/p1-validate-handler.ts`（`NUMERICAL_FAILURE`, `catalogHash`, `initialCenterOfMassM`/`maxDynamicRadiusM`, `P1EpochRunGuard` の `expectedRunId === null` 厳格拒否 + `getStats()`, `terrain-open-1` 正式対応 / `RULESET_UNSUPPORTED`） | `tests/e2e/run-browser-p1.mjs`, `tests/conformance/cf05-cf06-cf08-cf12.test.ts` |
