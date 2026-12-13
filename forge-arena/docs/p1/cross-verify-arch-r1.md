# FORGE ARENA P1 独立交差検証レポート（Round 1：アーキテクチャ・幾何・組立観点）

- **監査担当:** Agent 1（統合設計 / API / 仕様対応 — 非実装者）
- **監査対象:**
  1. `packages/assembly/src/{graph,joints-anchors,mass-inertia,spring-stability,s1-unit,interference,collision-exclusion,assemble,types,index}.ts`
  2. `apps/web-worker/src/p1-validate-handler.ts`（および接続先 `apps/web-worker/src/worker.ts`）
- **照合基準:**
  - `FORGE_ARENA_design_v1.3.md`（特に 3.1, 3.2, 4, 5, 6.3, 7, 8.1, 10.4, 12, 13 節）
  - `docs/p1/api-contract.md`（§1.1, §4.1, §4.2, §6.1, §6.2）
  - `docs/p0/p1-p2-handoff.md`

---

## 1. 総合判定・サマリ

**判定: 要修正（CRITICAL 4 件 / HIGH 5 件 / MEDIUM 4 件 / LOW 4 件）**

全体として、P0 `@forge-arena/math` の再利用（合成慣性・固有値・クォータニオン回転）、`graph.ts` の連結性・閉ループ・モーター接続検証、`mass-inertia.ts` の `dynamicRadiusM` 解析式、および `p1-validate-handler.ts` の「重複ロジックを持たない薄い接続層」という基本構造は良好に実装されている。

一方で、以下の **4 件の CRITICAL 欠陥** および **5 件の HIGH 欠陥** が存在し、このままでは仕様書との決定論的整合性・物理安全性・プロトコル契約を満たせないため、R2 マージ前に修正が必要である。

| 重大度 | 件数 | 主な領域 |
|---|---:|---|
| **CRITICAL** | 4 | `collision-exclusion.ts`（軸方向重なりの無条件除外）、`s1-unit.ts` vs `mass-inertia.ts`（S1 姿勢乖離）、`joints-anchors.ts` vs `s1-unit.ts`（アンカー表面許容差の 500 倍矛盾）、`assemble.ts` / `types.ts`（相対パス import・`constRawTokens` 欠落・エラーコード圧縮） |
| **HIGH** | 5 | `interference.ts`（傾き円柱 SAT ヒューリスティック）、`s1-unit.ts`（16 点離散掃引のマージン欠落）、`mass-inertia.ts`（ハードコード上限による `ruleset` 上書き）、`p1-validate-handler.ts`（`NUMERICAL_FAILURE` 欠落・メッセージ契約乖離・`activeRunId === null` 時のガード抜け） |
| **MEDIUM** | 4 | `joints-anchors.ts`（モーター軸レバー長傾斜未検査）、`s1-unit.ts`（重複軸整列のレバー長不整合）、`assemble.ts`（ヒンジ除外の直接ペア限定）、`p1-validate-handler.ts`（`terrain-design-1`/`terrain-control-1` スタブ・VM float 定数渡し） |
| **LOW** | 4 | `spring-stability.ts`（診断パス形式・非正慣性ガード）、`assemble.ts`（除外理由 enum 乖離）、`interference.ts`（ブロードフェーズ棄却時の固定 `signedSeparation: 1`）、`worker.ts`（ガード二重管理） |

---

## 2. 発見事項詳細（重大度順）

### CRITICAL

#### [C-01] `collision-exclusion.ts`: 軸方向 0.5 mm 重なりを無条件除外する非健全な Proof 1
- **箇所:** `packages/assembly/src/collision-exclusion.ts:230-242`
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 5 節 #7（全合法可動範囲で非交差が証明可能な場合のみ除外を許可）
- **現状実装:**
  ```ts
  const axialGap = Math.max(minB - maxA, minA - maxB);
  if (axialGap >= -MAX_ALLOWED_PENETRATION_M - 1e-12) {
    return { excluded: true, reason: 'axial_separating_plane', ... };
  }
  ```
- **欠陥内容:** ヒンジ軸 `n` に沿った射影区間が `axialGap >= 0`（接面または離間）であれば、軸回り回転でも軸方向座標は不変なので非交差が成立する。しかし `-0.0005 <= axialGap < 0` の場合、両コライダは軸方向に最大 0.5 mm 重なっており、回転角によっては径方向に深く貫通・衝突し得るにもかかわらず、径方向クリアランスを一切検査せず無条件で `excluded: true` を返している。
- **修正方針:** Proof 1 の成立条件を `axialGap >= -1e-12`（厳密な非貫通接面以上）に引き締める。`-0.5 mm <= axialGap < 0` のペアは Proof 2（全可動角サンプリング＋コード長安全マージン）へフォールバックさせること。

#### [C-02] `s1-unit.ts` vs `mass-inertia.ts`: S1 ユニットの二重構築と回転クォータニオンの乖離
- **箇所:**
  - `packages/assembly/src/s1-unit.ts:137-172, 350-381`（`quatFromXAxis`：`mat3ToQuat` + Y/Z 基準ベクトル）
  - `packages/assembly/src/mass-inertia.ts:115-132, 329-403`（`quatFromXAxisToDir`：`cross([1,0,0], u)` + `canonicalizeQuat(..., 1e-4)`）
  - `packages/assembly/src/mass-inertia.ts:420-425`（独自の `excludedColliderPairs` 生成、後段 `assemble.ts:620-631` で破棄）
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 5 節 #4/#5
- **欠陥内容:** S1 外筒・ロッドの幾何生成が `s1-unit.ts` と `mass-inertia.ts` で二重実装されており、しかも `+X` 軸を `worldAxis` に写すクォータニオンの生成アルゴリズムが異なるため、軸回りロール角が異なる別クォータニオンが生成される。円柱形状自体は軸対称だが、`s1-unit.ts` で干渉検査した姿勢と `MachineIR`（`physicsHash` 入力含む）へ出力される `ColliderIR.localPose` / `worldRotation` が一致しない構造的欠陥である。
- **修正方針:** S1 ユニットの幾何・姿勢生成関数を 1 箇所（`s1-unit.ts`）に単一化し、`mass-inertia.ts` はその結果（単一の `canonicalizeQuat` 済み姿勢）をそのまま受け取って合成質量・慣性と `ColliderIR` を構築する。また `mass-inertia.ts:420-425` の死蔵された `excludedColliderPairs` 生成を削除する。

#### [C-03] `joints-anchors.ts` vs `s1-unit.ts`: アンカー表面許容差の 500 倍矛盾と診断衝突
- **箇所:**
  - `packages/assembly/src/types.ts:21`（`ANCHOR_SHAPE_TOL_M = 1e-6`）
  - `packages/assembly/src/joints-anchors.ts:431, 444, 459, 472`
  - `packages/assembly/src/s1-unit.ts:40, 333, 341`（`S1_SURFACE_ANCHOR_TOL_M = 0.0005`）
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 3.1 節（クォータニオン正規化許容差 `1e-5`）、3.2 節、5 節 #4（表面接続許容差）
- **欠陥内容:** `assemble.ts` では Stage 6（`joints-anchors.ts`）と Stage 7（`s1-unit.ts`）が連続実行されるが、部品表面上アンカーの許容差が `joints-anchors.ts` では `1e-6 m`（1 µm）、`s1-unit.ts` では `5e-4 m`（0.5 mm）と **500 倍乖離** している。斜め姿勢（クォータニオン丸め誤差 `~1e-5` 許容）の部品で表面にアンカーを置いた場合、数 µm〜数十 µm の誤差で `joints-anchors.ts` が `ANCHOR_MISMATCH` を誤検知し、さらに S1 に対して同一アンカーに矛盾する判定を下す。
- **修正方針:** 表面アンカー許容差の単一定数を仕様 5 節の `SURFACE_GAP` / `ANCHOR_MISMATCH` 規定（`0.5 mm` 表面ギャップ / `1.0 mm` アンカー一致）と整合するよう統一し、`joints-anchors.ts` と `s1-unit.ts` で同一のヘルパーを共有する。

#### [C-04] `assemble.ts` / `types.ts` / `mass-inertia.ts`: ワークスペース境界違反、`constRawTokens` 欠落、安定エラーコードの無断圧縮
- **箇所:**
  - 相対パス越境 import: `packages/assembly/src/assemble.ts:27-47`（`../../protocol/src/...`, `../../catalog/src/index`）
  - `constRawTokens` 破棄: `packages/assembly/src/assemble.ts:379, 396`（および連動する `apps/web-worker/src/p1-validate-handler.ts:621-626`）
  - 型重複・エラーコード圧縮: `packages/assembly/src/types.ts:102-125`, `packages/assembly/src/assemble.ts:120-172, 468-488, 674-715`, `packages/assembly/src/mass-inertia.ts:502`
- **仕様・契約根拠:** `FORGE_ARENA_design_v1.3.md` 1.1 節、7 節（VM `const` 命令の厳密十進トークンパース）、12 節（安定エラーコード一覧）、`docs/p1/api-contract.md` §1.1, §4.2
- **欠陥内容:**
  1. `assemble.ts` がパッケージ公開エントリ（`@forge-arena/protocol`, `@forge-arena/catalog`）を経由せず相対パスで他パッケージの `src/` を直接参照しており、モノレポ依存境界に違反している。
  2. `validateMachineSchema` が返す `constRawTokens` を `assemble.ts` が破棄しているため、後段の `p1-validate-handler.ts`（VM 検証）へ IEEE-754 `number` しか渡らず、仕様 7 節の厳密十進パース契約を満たせない。
  3. `assembly/src/types.ts` が `ValidationErrorCode` や入力型をローカル再定義したうえ、`mapProtocolCodeToAssemblyCode`（`assemble.ts:120-172`）が `JSON_SIZE_LIMIT`, `JSON_UTF8_INVALID`, `JSON_BOM_FORBIDDEN`, `JSON_DEPTH_LIMIT`, `JSON_NODE_LIMIT`, `JSON_SURROGATE_INVALID`, `JSON_NUMBER_TOKEN_LIMIT`, `UNKNOWN_KEY`, `ID_INVALID`, `REF_KIND_MISMATCH`, `NAME_INVALID`, `QUAT_INVALID`, `NON_FINITE_NUMBER` をすべて `'SCHEMA_INVALID'` に潰している。
  4. さらに `assemble.ts:468-488` がバッテリー個数違反に `'POWER_LIMIT'`、コンピュータ個数違反に `'SCHEMA_INVALID'` を返却し、`assemble.ts:674-715` が `PART_LIMIT` / `BODY_LIMIT` / `COLLIDER_LIMIT` / `JOINT_LIMIT` / `ACTUATOR_LIMIT` / `SENSOR_LIMIT` をすべて `'DIMENSION_RANGE'` に潰している。加えて `mass-inertia.ts:502` は `packages/protocol/src/types.ts` に存在しない `'MASS_MIN'`（正しくは `'MIN_BODY_MASS'`）を送出している。
- **修正方針:**
  1. `@forge-arena/protocol` と `@forge-arena/catalog` の公開エクスポートのみを import し、`assembly/src/types.ts` の重複型・独自 `AssemblyErrorCode` を廃止して `ValidationErrorCode` / `ValidationDiagnostic` を直接使用する。
  2. `AssembleResult` に `constRawTokens` を含めて返却し、`p1-validate-handler.ts` から `ControllerVm` へ引き渡す。
  3. 仕様 12 節のコード（`BATTERY_REQUIRED`, `BATTERY_LIMIT`, `COMPUTER_REQUIRED`, `COMPUTER_LIMIT`, `PART_LIMIT`, `BODY_LIMIT`, `COLLIDER_LIMIT`, `JOINT_LIMIT`, `ACTUATOR_LIMIT`, `SENSOR_LIMIT`, `MIN_BODY_MASS` 等）をそのまま送出し、プロトコル層コードの圧縮変換を撤廃する。

---

### HIGH

#### [H-01] `interference.ts`: 傾いた OBB-Cylinder / Cylinder-Cylinder におけるヒューリスティック SAT の分離軸見逃しリスク
- **箇所:** `packages/assembly/src/interference.ts:462-511`（`refineAxisOnSphere`）, `514-582`（`collectObbCylinderCandidates`）, `585-626`（`collectCylinderCylinderCandidates`）, `629-689`（`computeConvexSupportSeparation`）
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 5 節 #3（初期 3D 干渉検査：接面許容、最大貫通 0.5 mm・体積比 0.1% 閾値）
- **欠陥内容:**
  - `collectObbCylinderCandidates` は箱面法線・円柱軸・`cAxis × bAxes`・中心差・端面中心→箱・箱頂点→軸線分のみを候補とし、**箱の辺（edge）と円柱端面の縁（cap rim）** の間の最接近分離方向を含まない。
  - `collectCylinderCylinderCandidates` も **縁対縁（rim-to-rim）** や **縁対側面（rim-to-side）** の分離方向を含まない。
  - 補完として 64 点の Fibonacci 球面サンプリング（点間約 25°）から上位 4 シードのみ（`|dot| > 0.995` ≈ 5.7° で統合）を `step = 0.2` で局所探索しているが、傾いた細長い円柱や薄いホイール同士が近接・接面する配置では、狭い分離軸の谷を見逃して誤検知（偽陽性 `OVERLAP`）や貫通深さの過大評価を起こし得る。
- **修正方針:** 凸体対の厳密分離距離・貫通深さとして GJK + EPA（円柱サポート関数＋OBB サポート関数、単体法による決定論的収束）を導入するか、少なくとも box-edge vs cap-rim および rim-to-rim の解析的最近接候補（または高密度多段球面探索＋GJK 分離判定）を追加する。

#### [H-02] `s1-unit.ts`: S1 全ストローク掃引（hostA vs hostB）が 16 点離散サンプルのみで保守マージン未加算
- **箇所:** `packages/assembly/src/s1-unit.ts:61`（`SWEEP_SAMPLE_STEPS = 16`）, `460-479`
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 3.2 節（S1 全ストローク掃引領域の干渉検査）
- **欠陥内容:** `SWEEP_SAMPLE_STEPS = 16` でストローク 0.12 m を等分するとサンプル間隔は 7.5 mm となるが、ヒンジ側の `collision-exclusion.ts:264` のようなステップ間変位マージン（`Δs / 2 = 3.75 mm`）が加算されていない。薄い板状・細径チューブ状のホスト部品同士が中間ストロークで一時的に交差するケースを見逃す可能性がある。
- **修正方針:** `hostB` の平行移動掃引は厳密にミンコフスキー和（または `Δs/2` の軸方向拡張マージンによる保守判定、あるいは連続掃引凸包検査）で評価し、サンプル間隔依存の見逃しを排除する。

#### [H-03] `mass-inertia.ts`: ハードコード `ASSEMBLY_LIMITS` が `options.ruleset` を上書き
- **箇所:** `packages/assembly/src/mass-inertia.ts:610, 705-743` vs `packages/assembly/src/assemble.ts:356, 635-673`
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 4 節・8.1 節・`docs/p1/api-contract.md` §4.2
- **欠陥内容:** `computeMassAndInertia` が `ASSEMBLY_LIMITS`（`maxTotalMassKg`, `maxEnvelopeM`, `maxDynamicRadiusM`）を直接参照して診断を追加したあと、`assemble.ts` 側でも `options.ruleset` に対して同じ 3 項目を再検査している。カスタム `ruleset` で上限が変更された場合に矛盾したエラーや重複エラーが発生する。
- **修正方針:** `computeMassAndInertia` は純粋な物理量算出（および仕様固定の単体剛体最小質量 `>= 0.02 kg` / 質量比 `<= 200`）に専念させ、ルールセット依存上限（総質量・包絡・動的半径・コスト・出力）の判定は `assemble.ts` の単一箇所で `options.ruleset` に対してのみ実施する。

#### [H-04] `p1-validate-handler.ts`: `NUMERICAL_FAILURE` ステータスの欠落および `api-contract.md` §6.1–6.2 との契約乖離
- **箇所:** `apps/web-worker/src/p1-validate-handler.ts:95-152, 542`
- **仕様・契約根拠:** `FORGE_ARENA_design_v1.3.md` 10.4 節、12 節、`docs/p1/api-contract.md` §6.1, §6.2
- **欠陥内容:**
  1. 行 146・542 において `ValidationMessage.status` が `'OK' | 'INVALID_INPUT'` に限定されており、`assembled.errors` に `NUMERICAL_FAILURE` が含まれていても `'INVALID_INPUT'` を返却してしまう（仕様 12 節・契約 §6.2 では `'NUMERICAL_FAILURE'` を返却必須）。
  2. `ValidateMessage` のフィールド名が `machineJson`（契約 §6.1 は `machineJsonBytes`）、`runId` が `string`（契約は `string | null`）。
  3. `ValidationMessage` にトップレベル `catalogHash` が欠落（`hashes` 内にしかなくエラー時は `null`）。
  4. `ValidationIrSummary`（118-141 行）に契約 §6.1 の `initialCenterOfMassM` および `maxDynamicRadiusM` が欠落。
  5. `ValidationDiagnostic`（103-108 行）と `MachineHashes`（110-116 行）を `@forge-arena/protocol` から import せずローカル再定義している。
- **修正方針:** `ValidationMessage.status` に `'NUMERICAL_FAILURE'` を追加して診断コードに基づき判定し、`ValidationDiagnostic` / `MachineHashes` を `@forge-arena/protocol` から import するとともに、`api-contract.md` §6.1 のフィールド名・欠落フィールドを一致させる。

#### [H-05] `p1-validate-handler.ts`: `P1EpochRunGuard` が `activeRunId === null` 時に任意の `runId` 応答を受理するガード抜け
- **箇所:** `apps/web-worker/src/p1-validate-handler.ts:216, 294-299`
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 10.4 節（`workerEpoch` / `runId` 不一致応答の破棄）
- **現状実装:**
  ```ts
  if (expectedRunId !== null && msg.runId !== expectedRunId) {
    return { accepted: false, reason: 'run_id_mismatch' };
  }
  ```
- **欠陥内容:** `registerRun` 実行前や `endRun` 実行後（`activeRunId === null`）に遅延到着した旧ランの応答（例: `msg.runId = "old-run-1"`）が、`expectedRunId !== null` が偽となるため **無条件で `accepted: true`** になる。ラン終了直後のレースコンディションで古い結果が UI へ反映される致命的なガード抜けである。
- **修正方針:** `expectedRunId === null` の場合、非 `null` の `msg.runId` を持つ応答は必ず破棄する（`if (msg.runId !== expectedRunId)` と厳密一致させるか、`activeRunId === null` 時は `no_active_run` として拒否する）。

---

### MEDIUM

#### [M-01] `joints-anchors.ts`: `motor` 駆動軸 `axisA` vs `[1, 0, 0]` のレバー長傾斜変位チェック欠落
- **箇所:** `packages/assembly/src/joints-anchors.ts:796-814`
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 3.2 節（軸整列：`dot >= 0.99999` かつレバー長に対する変位 `<= 0.5 mm`）
- **欠陥内容:** 関節間の `worldAxisA` vs `worldAxisB` 比較（573-576 行）では `L * 2 * sin(angle/2) <= 0.0005 m` を検査しているが、モーター出力軸 `axisA` とローカル `+X`（`[1, 0, 0]`）の整列検査（796-814 行）では `dotX < AXIS_DOT_MIN` のみでレバー長変位を検査していない。
- **修正方針:** `axisA` と `[1, 0, 0]` の角度誤差についても、接続相手部品の最大レバー長 `L` に対する変位上限 `0.5 mm` を適用する。

#### [M-02] `s1-unit.ts`: 重複軸整列検査でホスト部品ではなく外筒長 `0.20 m` をレバー長に使用
- **箇所:** `packages/assembly/src/s1-unit.ts:276`
- **欠陥内容:** `s1-unit.ts` 内の `axisA` vs `axisB` 整列検査で `maxUnitLeverM = S1_SLEEVE_LENGTH_M (0.20)` を用いているが、`joints-anchors.ts:573-576` ではホスト部品 `a`, `b` の最大寸法から算出した `maxLeverL` を用いてすでに検査済みである。基準が二重化しており、ホスト部品が `0.20 m` より大きい場合に不整合が生じる。
- **修正方針:** 軸整列検査は `joints-anchors.ts` に一元化し、`s1-unit.ts` の重複検査を削除する。

#### [M-03] `assemble.ts`: ヒンジ衝突除外の評価対象が直接結合の `(partA, partB)` ペアのみ
- **箇所:** `packages/assembly/src/assemble.ts:596-618`
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 5 節 #7
- **欠陥内容:** ヒンジ関節が結合する剛体 `bodyA` と `bodyB` に複数コライダが属する場合でも、関節定義の直接対象 `(joint.a, joint.b)` の 1 ペアのみを `deriveCollisionExclusions` へ渡している。安全側（接触維持）の挙動ではあるが、仕様 5 節 #7 が意図する「直接可動関節で接続された剛体ペア上の非交差コライダ」を網羅する設計とするか、直接接続部品ペア限定とするか仕様解釈の明文化または拡張検討が望ましい。

#### [M-04] `p1-validate-handler.ts`: `terrain-design-1` / `terrain-control-1` のスタブ定義と VM float 定数渡し
- **箇所:** `apps/web-worker/src/p1-validate-handler.ts:65-69, 621-626`
- **仕様根拠:** `FORGE_ARENA_design_v1.3.md` 7.1 節（DESIGN / CONTROL 部門の固定コントローラ・固定機体ハッシュ規則）、7 節（VM 十進厳密パース）
- **欠陥内容:**
  1. `SUPPORTED_RULESET_MAP` が `'terrain-design-1'` と `'terrain-control-1'` を `TERRAIN_OPEN_1_RULESET` の浅いコピーとして受理しており、7.1 節の固定ハッシュ制約を検証しないまま `OK` を返す。
  2. `validateAndProbeVm`（621-626 行）が `constRawTokens` を渡さず浮動小数点 `number` をそのまま `ControllerVm` に渡している（[C-04] と連動）。
- **修正方針:** P1 スコープで `terrain-open-1` のみ正式対応する場合は未実装部門の制約未検証を明示または制限し、`constRawTokens` を `assembleMachine` 経由で `ControllerVm` へ受け渡す。

---

### LOW

#### [L-01] `spring-stability.ts`: 診断 `path` 形式の不一致および非正質量・慣性の明示ガード不足
- **箇所:** `packages/assembly/src/spring-stability.ts:94, 116-117, 194, 206`
- **欠陥内容:**
  1. 194・206 行で診断パスに `/joints/${joint.jointId}/spring` を出力しており、他モジュール（`joints-anchors.ts`, `assemble.ts`）が採用する RFC 6901 JSON Pointer（`/joints/${jointIndex}/spring`）と不一致。
  2. 94・116-117 行で `massKg <= 0` や `minPrincipal <= 0` を事前ガードせず除算を行い、136 行の `Number.isFinite` 判定に依存している（`0 / 0` 以外で負の有効質量が通過しないよう `<= 0` の明示チェックを追加すべき）。

#### [L-02] `assemble.ts` / `types.ts`: 衝突除外理由文字列の契約ドリフト
- **箇所:** `packages/assembly/src/assemble.ts:629`, `packages/assembly/src/types.ts:371`
- **契約根拠:** `docs/p1/api-contract.md` §4.1（`ExcludedColliderPairIR.reason`）
- **欠陥内容:** `collision-exclusion.ts` の `'hinge_proven_non_intersecting'` を `assemble.ts:629` で `'hinge_swept_clear'` に書き換えており、`api-contract.md` §4.1 の `'hinge_proven_non_intersecting'` と一致していない。

#### [L-03] `interference.ts`: AABB ブロードフェーズ棄却時の非物理値 `signedSeparation: 1`
- **箇所:** `packages/assembly/src/interference.ts:1032-1047`
- **欠陥内容:** `aabbsOverlap` が偽のとき、実際の距離ではなく固定値 `signedSeparation: 1` を返している。`collision-exclusion.ts` は `computePairSeparation` を直接呼ぶため実害はないが、公開型 `PairInterferenceResult.signedSeparation` の契約として誤解を招く（AABB 間下界距離を返すか、オプショナル/下界明示にすべき）。

#### [L-04] `worker.ts`: `P1EpochRunGuard` 未使用によるガードロジック二重化
- **箇所:** `apps/web-worker/src/worker.ts:182-225`
- **欠陥内容:** `p1-validate-handler.ts` に `P1EpochRunGuard` が実装されているが、`worker.ts` の `case 'validate'` では独自の `currentEpoch` / `activeRunId` 変数を直接操作しており、`P1EpochRunGuard` はホスト側専用ユーティリティとして分離されている。設計意図をコメントで明示するか、共通のガード実装へ統一することが望ましい。

---

## 3. 重点確認項目別 監査マトリクス

| 重点確認項目 | 対象ファイル | 判定 | 所見・参照 |
|---|---|---|---|
| **5節#3 初期3D干渉検査**（OBB-OBB, OBB-Cyl, Cyl-Cyl, 0.5mm/0.1%, 接面許容） | `interference.ts` | **要修正** | OBB-OBB 15軸SAT・符号付き距離・チューブ外径体積・S1入れ子のみ免除・0.5mm/0.1%・保守再帰分割は適合。傾き円柱のヒューリスティックSATに欠陥（[H-01]）、ブロードフェーズ固定値（[L-03]）。 |
| **5節#4/#5 S1ユニット**（0.24kg×2, 座標・寸法・慣性・掃引・外面接続・除外） | `s1-unit.ts`, `mass-inertia.ts`, `joints-anchors.ts` | **要修正** | 質量（0.24kg+0.24kg、追加0.12kg無し）・寸法・コスト20cr・初期離間0.30m・挿入0.09m・`density:0` は適合。二重構築によるクォータニオン乖離（[C-02]）、表面許容差500倍矛盾（[C-03]）、16点掃引マージン欠落（[H-02]）、重複軸整列レバー長（[M-02]）。 |
| **5節#7 ペア衝突除外**（同一剛体・直接可動関節・S1・対称性・重複・漏れ） | `collision-exclusion.ts`, `assemble.ts` | **要修正** | 同一剛体除外・正規化 `(minId, maxId)` 重複排除・決定的ソート・コード長マージン `2R sin(Δθ/4)` は適合。Proof 1 の `-0.5mm` 軸方向重なり無条件除外が非健全（[C-01]）、直接ペア限定（[M-03]）、理由enum乖離（[L-02]）。 |
| **6.3節 ばね安定性**（6-DOF `m_eff` 保守下限・全ストローク/姿勢・0.25/0.5境界） | `spring-stability.ts` | **概ね適合** | `@forge-arena/math` 再利用、`1/m_eff` 厳密式＋ `||r||^2 / I_min` 保守上界、`dt=1/240s`、`<=0.25` / `<=0.5` 境界はすべて仕様準拠。診断パス形式・非正値ガードのみ要改善（[L-01]）。 |
| **8.1節 `dynamicRadiusM <= 1.75m` と P0 math 再利用** | `mass-inertia.ts` | **概ね適合** | `box` 8頂点厳密最大、`cylinderX` 解析式 `hypot(|a|+L/2, b+r)`、`composeCompositeMassProperties` / `boxInertia` / `cylinderXInertia` / `sphereInertia` / `invertMat3` 再利用はすべて適合。ハードコード `ASSEMBLY_LIMITS` による `ruleset` 上書きのみ要修正（[H-03]）。 |
| **`motor` 駆動契約・グラフ・アンカー/軸/接面** | `graph.ts`, `joints-anchors.ts` | **要修正** | `graph.ts` の固定ループ許容・可動木・閉ループ検出・連結性・`MOTOR_UNATTACHED` および `motor` の `a===motor`, `hinge`, `anchorA=[0,0,0]` は適合。表面許容差矛盾（[C-03]）、モーター `axisA` レバー長変位未検査（[M-01]）。 |
| **パッケージ境界・エラーコード・VM十進トークン連携** | `assemble.ts`, `types.ts` | **要修正** | 相対パス越境 import・`constRawTokens` 破棄・エラーコード圧縮・`MASS_MIN` 不整合（[C-04]）。 |
| **Worker 薄い接続層・ガード・診断100件上限・契約一致** | `p1-validate-handler.ts`, `worker.ts` | **要修正** | 重複ロジック排除（4パッケージ公開エントリのみ使用）・診断100件上限＆決定的ソートは適合。`NUMERICAL_FAILURE` 欠落＆契約乖離（[H-04]）、`activeRunId===null` ガード抜け（[H-05]）、部門スタブ＆float渡し（[M-04]）、ガード二重化（[L-04]）。 |
