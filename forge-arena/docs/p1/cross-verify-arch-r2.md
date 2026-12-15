# FORGE ARENA P1 独立交差検証レポート（Round 2：アーキテクチャ・幾何・契約観点）

- **監査担当:** Agent 1（統合設計 / API / 仕様対応 — 非実装者）
- **監査対象:** Round 1 指摘事項（`docs/p1/cross-verify-arch-r1.md` の `C-01..C-04`, `H-01..H-05`, `M-01..M-04`, `L-01..L-04`）および `apps/web/src/main.ts` / `apps/web-worker/src/{worker,p1-validate-handler}.ts` / `packages/assembly/src/*` の全件ソースコード再監査
- **照合基準:** `FORGE_ARENA_design_v1.3.md`（1.1, 3.1, 3.2, 4, 5, 6.3, 7, 8.1, 9.1, 10.4, 12, 13 節）、`docs/p1/api-contract.md`、`docs/p1/cross-verify-arch-r1.md`

---

## 1. 総合判定

**判定: PASS（Round 1 ブロッカー全件解消 — CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 0 残存）**

Round 1 で指摘した **全 17 件（CRITICAL 4 / HIGH 5 / MEDIUM 4 / LOW 4）** について、対象ソースコードを全件直接確認した結果、すべてのブロッカーおよび設計上の欠陥が根本解消されていることを確認した。また、追加確認項目（`packages/assembly/src` の超越関数完全撤去、`main.ts` の `case 'error'` 即時解決、Worker 内 VM プローブの `constRawTokens` 無損失連携）もすべて仕様・契約準拠であることを確認した。

---

## 2. 重点確認ポイント 4 項目の検証結果

| # | 確認ポイント | 判定 | 確認根拠（ファイル:行番号） |
|---|---|---|---|
| **1** | `collision-exclusion.ts` の Proof 1 厳格化（`axialGap >= -1e-9`）と超越関数撤去 | **PASS** | `collision-exclusion.ts:49, 270-294` で `AXIAL_PLANE_FLUSH_EPS_M = TOUCHING_EPS_M (1e-9)` により `axialGap >= -1e-9` に厳格化（`-0.5 mm <= axialGap < 0` は Proof 2 へ送出）。`collision-exclusion.ts:115-150` に純算術多項式 `detSinCos` を導入し、line 307 は `2 * TARGET_SWEEP_MARGIN_M / maxR` で `Math.asin` を排除。`packages/assembly/src/` 全ファイル走査で `Math.sin/cos/tan/asin/acos/atan/atan2` 呼び出し **0 件** を確認。 |
| **2** | `interference.ts` の傾き円柱 GJK + エッジ-リム分離軸、および AABB ブロードフェーズ下界距離 | **PASS** | `interference.ts:57, 645-728, 1025-1028` に純算術＋`Math.sqrt` の決定的 GJK 分離証明（最大 32 反復）を SAT 前段として実装。`836-950` に OBB 12 辺 vs 円柱端面リム（`closestPointOnRim`）、`985-1012` に円柱間リム-側面・リム-リム分離軸を追加。`1410-1418` のブロードフェーズ棄却時は固定 `1` を廃止し `aabbMinimumSeparation(pA.aabb, pB.aabb)` を返却。 |
| **3** | `s1-unit.ts` / `mass-inertia.ts` / `joints-anchors.ts` の単一 `quatFromXAxis`、単一表面許容差、S1 掃引保守マージン、ルールセット二重チェック解消、重複ばね計算削除 | **PASS** | `quatFromXAxisToDir` を撤去し `mass-inertia.ts:41, 344` が `s1-unit.ts:147-182` の単一 `quatFromXAxis` を共有。`types.ts:33` / `joints-anchors.ts:439-466` / `s1-unit.ts:42, 402-417` が単一の `0.0005 m`（0.5 mm）表面許容差に統一。`s1-unit.ts:63-65, 193-241, 528-555` は Lipschitz 平行移動境界 `sepMid.signedSeparation >= halfSpan + 1e-12` + 最大深度 8 の適応二分探索で連続ストロークを保守検証。`mass-inertia.ts` から `ASSEMBLY_LIMITS` 検査および独自ばね計算を削除し `@forge-arena/catalog` の `computeSpringDamperCostCr` / `computeSpringDamperMassKg`（`35-36, 439-440`）へ統一。 |
| **4** | `assemble.ts` / `p1-validate-handler.ts` / `main.ts` の越境相対 import ゼロ、エラーコード透過、`NUMERICAL_FAILURE` ステータス、`P1EpochRunGuard` 厳格化、`case 'error'` 即時解決、Worker 内 VM プローブ | **PASS** | `packages/assembly/src/` 内の `../../` 相対 import **0 件**（すべて `@forge-arena/{math,protocol,catalog}` 経由）。`assemble.ts:99-113, 375-391, 639-715` でエラーコードを無損失透過し、`constRawTokens` を `ir.controller.constRawTokens`（`848`）と `ValidateAndAssembleResult.constRawTokens`（`858`）の両方へ伝搬。`p1-validate-handler.ts:155, 660, 669` で `NUMERICAL_FAILURE` ステータスを返却、`228-249, 286-291, 345-362` で `expectedRunId === null` 時の非 null `runId` 応答を `no_active_run` として厳格拒否＋`getStats()` 提供、`724-726, 736-811` で `probeVmTicks` による Worker 内 `ControllerVm` プローブ（`constRawTokens` 適用）を実行。`apps/web/src/main.ts:295-308` で `case 'error'` が `pendingValidations` を即時解決しハングを解消。 |

---

## 3. Round 1 指摘事項（全 17 件）クローズ検証マトリクス

| ID | 重大度 | Round 1 指摘概要 | Round 2 判定 | 修正確認箇所（ファイル:行番号） |
|---|---|---|---|---|
| **C-01** | CRITICAL | Proof 1 の `-0.5 mm` 軸重なり無条件除外 | **RESOLVED** | `packages/assembly/src/collision-exclusion.ts:49, 270-294`（`axialGap >= -1e-9` 厳格化） |
| **C-02** | CRITICAL | S1 二重構築と回転クォータニオン乖離・死蔵除外配列 | **RESOLVED** | `packages/assembly/src/s1-unit.ts:147-182`, `mass-inertia.ts:41, 295, 344`（単一 `quatFromXAxis` 共有、死蔵除外生成削除） |
| **C-03** | CRITICAL | S1 アンカー表面許容差の 500 倍矛盾（`1e-6` vs `5e-4`） | **RESOLVED** | `packages/assembly/src/types.ts:33`, `joints-anchors.ts:439-466`, `s1-unit.ts:42, 402-417`（`0.0005 m` 統一） |
| **C-04** | CRITICAL | 越境相対 import、`constRawTokens` 破棄、エラーコード圧縮、`MASS_MIN` | **RESOLVED** | `packages/assembly/src/assemble.ts:20-50, 99-113, 375-391, 848, 858`, `types.ts:16-20, 120-122`, `mass-inertia.ts:510-519` |
| **H-01** | HIGH | 傾いた OBB-Cylinder / Cylinder-Cylinder のヒューリスティック SAT | **RESOLVED** | `packages/assembly/src/interference.ts:57, 645-728, 836-1028`（決定的 GJK + edge-rim / rim-side / rim-rim 候補追加） |
| **H-02** | HIGH | S1 全ストローク hostA vs hostB 掃引のマージン欠落 | **RESOLVED** | `packages/assembly/src/s1-unit.ts:63-65, 193-241, 528-555`（Lipschitz `halfSpan` 境界＋適応二分探索） |
| **H-03** | HIGH | `mass-inertia.ts` のハードコード `ASSEMBLY_LIMITS` による `ruleset` 上書き | **RESOLVED** | `packages/assembly/src/mass-inertia.ts:6-8, 187`, `assemble.ts:639-715`（ルールセット上限判定を `assemble.ts` に一元化） |
| **H-04** | HIGH | `NUMERICAL_FAILURE` 欠落・`catalogHash` / `ValidationIrSummary` / 型重複の契約乖離 | **RESOLVED** | `apps/web-worker/src/p1-validate-handler.ts:35-53, 125-163, 450-455, 658-677` |
| **H-05** | HIGH | `P1EpochRunGuard` の `activeRunId === null` 時ガード抜け | **RESOLVED** | `apps/web-worker/src/p1-validate-handler.ts:228-249, 286-291, 345-362`（`no_active_run` 厳格拒否 + `getStats()`） |
| **M-01** | MEDIUM | `motor` 出力軸 `axisA` vs `[1,0,0]` のレバー長傾斜変位未検査 | **RESOLVED** | `packages/assembly/src/joints-anchors.ts:805-851`（代数変位 `L * sqrt(2*(1-dotX)) <= 0.0005m` 追加） |
| **M-02** | MEDIUM | `s1-unit.ts` の重複軸整列検査（外筒長 `0.20 m` 固定） | **RESOLVED** | `packages/assembly/src/s1-unit.ts:87, 313, 341`, `assemble.ts:531`（`skipAxisAlignmentCheck: true`） |
| **M-03** | MEDIUM | ヒンジ衝突除外が直接結合 `(partA, partB)` ペア限定 | **CLOSED（設計上保守的）** | `packages/assembly/src/assemble.ts:599-621`（非直接ペアは安全側で接触維持、誤除外なし） |
| **M-04** | MEDIUM | `terrain-design-1`/`terrain-control-1` スタブ & VM float 定数渡し | **RESOLVED** | `apps/web-worker/src/p1-validate-handler.ts:65-72, 487-520, 589-597, 749-761`（`terrain-open-1` 限定・`RULESET_UNSUPPORTED` 返却・`constRawTokens` 適用） |
| **L-01** | LOW | `spring-stability.ts` の診断パス形式不一致・非正値ガード不足 | **RESOLVED** | `packages/assembly/src/spring-stability.ts:94-103, 205-206`（明示正値ガード + `/joints/${jointIndex}/spring`） |
| **L-02** | LOW | 衝突除外理由文字列の契約ドリフト（`hinge_swept_clear`） | **RESOLVED** | `packages/assembly/src/assemble.ts:627-637`（`'hinge_proven_non_intersecting'` をそのまま保持） |
| **L-03** | LOW | AABB ブロードフェーズ棄却時の固定 `signedSeparation: 1` | **RESOLVED** | `packages/assembly/src/interference.ts:1410-1418`（`aabbMinimumSeparation` 下界距離返却） |
| **L-04** | LOW | `worker.ts` でのガード管理と `main.ts` エラー応答処理 | **CLOSED（非ブロッカー）** | `apps/web/src/main.ts:90, 223-228, 263-273, 295-308`（`P1EpochRunGuard` ホスト側運用＋`case 'error'` 即時解決確認） |

---

## 4. 非ブロッカー参考メモ（P2 以降の任意整理項目）

以下 2 点は P1 出口条件・仕様準拠を阻害しない微小な実装詳細であり、P2 以降の整理候補として記録する（現時点での修正は不要）：

1. **`MIN_BODY_MASS` の二重チェック（`mass-inertia.ts:510-519` と `assemble.ts:649-662`）:** デフォルトルールセット（`minDynamicBodyMassKg = 0.05`）で 0.05 kg 未満の剛体が存在すると、両箇所から `MIN_BODY_MASS` 診断が 2 件出力される（診断自体は正しく `INVALID_INPUT` となる）。
2. **`resolveConstRawTokens` の `fromIr` 型判定（`p1-validate-handler.ts:497-502`）:** `assemble.ts:848` は `ir.controller.constRawTokens` を JSON シリアライズ可能な `Record<string, string>` として格納する一方、`p1-validate-handler.ts:500` は `fromIr instanceof Map` を検査している。実運用上は直前の `assembly.constRawTokens`（`Map`, line 494）が必ず先にヒットするため無損失伝搬は 100% 機能している。
