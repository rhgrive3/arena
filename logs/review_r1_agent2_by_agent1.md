# 独立敵対的レビュー Round 1: 担当② (`opt/agent2-physics`) 監査報告

- **監査対象**:
  - パッチ: `/tmp/mc-r15-v7/patches/agent2-physics.patch` (848 diff lines)
  - ワークツリー: `/tmp/mc-r15-v7/wt-agent2` (`f621f89`, 基準 `8d34406`)
- **監査実施者**: 担当① (独立レビュアー / 読み取り専用監査)
- **総評**: 衝突判定 LUT (`_fullCubeSolidLut`, `OPAQUE_FULL_LUT`)・`shapes.ts`・`blockState.ts`・`playerPhysics.ts` の機能等価性および GPU 専管領域境界は概ね堅牢（全1,060ブロック×16状態の網羅比較で差分0、GPU領域変更0、`tsc --noEmit` 0エラー）。一方で、**`mobs.ts` の第2参照箇所における LUT 無効化チェック欠落 (Medium)** と、**`agent2_abba_final.log` における `pathfinding` スイート +24.44% / `physics` P99 +12.02% の性能退行未解消 (Medium)** が検出された。

---

## 1. 指摘事項一覧

### [Medium] 1. `mobs.ts` `blockCollisionTopAt` における `FULL_CUBE_COLLISION_LUT` 無効化チェック欠落
- **ファイル / 行番号**:
  - `/tmp/mc-r15-v7/wt-agent2/src/entities/mobs.ts:11031-11032` (`blockCollisionTopAt`)
  - 比較対照: 同ファイル `:5201-5206` (`hitsBoxRange`), `:144-175` (`classifyBlockCollisionLut`)
- **根拠 / 反例**:
  - `hitsBoxRange` (L5201-5204) では `if (fullCubeCollisionLutCount !== BLOCKS.length) { FULL_CUBE_COLLISION_LUT.fill(0); fullCubeCollisionLutCount = BLOCKS.length; }` により `BLOCKS` 長変化時に LUT を無効化している。
  - しかし `blockCollisionTopAt` (L11031-11032) は `fullCubeCollisionLutCount !== BLOCKS.length` を確認せず直接 `FULL_CUBE_COLLISION_LUT[id]` を参照し、未分類 (`0`) の場合のみ `classifyBlockCollisionLut(id)` を呼ぶ。
  - **反例**: `BLOCKS` が動的追加・テスト用再初期化等で変化した直後に、`hitsBoxRange` より先に `blockCollisionTopAt` が呼ばれると、古いブロック定義のキャッシュ値（`1`=フルキューブ / `2`=特殊 / `3`=非固体）がそのまま使われ、Mob の足場高さ判定が誤る。また `classifyBlockCollisionLut(id)` にも `(id >>> 0) >= 4096` の範囲チェックがない。
- **修正案**:
  - `ensureFullCubeCollisionLut()` ヘルパ（または `classifyBlockCollisionLut` 内の先頭）で `fullCubeCollisionLutCount !== BLOCKS.length` チェックと `(id >>> 0) >= 4096` ガードを一元化し、`hitsBoxRange` と `blockCollisionTopAt` の双方から共通利用する。

### [Medium] 2. `agent2_abba_final.log` の `pathfinding` 性能退行 (+24.44% avg / +31.34% P99) および `physics` P99 (+12.02%) 未解消
- **ファイル / 行番号**:
  - `/tmp/mc-r15-v7/logs/agent2_abba_final.log:8-16`
- **実測根拠**:
  - `pathfinding` (n=180 samples, ABBA 3 pairs):
    - Base: `avg=8.883ms`, `p50=8.233ms`, `p95=16.501ms`, `p99=21.359ms`, `heapDelta=-966.0KB`
    - Cand: `avg=11.055ms` (**+24.44%**), `p50=10.250ms` (**+24.50%**), `p95=21.856ms` (**+32.45%**), `p99=28.054ms` (**+31.34%**), `heapDelta=+1669.4KB`
  - `physics` (n=240 samples, ABBA 3 pairs):
    - `avg=-8.72%`, `p50=-43.19%` と平均・中央値は改善した一方、`p99=27.508ms` → `30.814ms` (**+12.02%**) に悪化。
- **問題点**:
  - `src/entities/pathfinding.ts` 自体は未変更であるにもかかわらず、`pathfinding` スイート全体で +24〜32% の明確な退行とヒープ増加が記録されたまま最終パッチが出力されており、退行原因（`mobs.ts` 経由の呼び出し・ジッタ・ベンチ設計のどれか）の切り分けと解消が行われていない。
- **修正案**:
  - `pathfinding` スイートのホットパスを切り分けて退行要因を特定し、不要または退行する変更を撤回（あるいは修正）した上で ABBA ベンチマークを再計測すること。

### [Low] 3. `mobs.ts` `_steerPathOpts` / `_flyPathOpts` 共有ミュータブルオブジェクトの将来的な再入リスク
- **ファイル / 行番号**:
  - `/tmp/mc-r15-v7/wt-agent2/src/entities/mobs.ts:16578-16579, 16633-16639, 16690-16692`
  - 参照先: `/tmp/mc-r15-v7/wt-agent2/src/entities/pathfinding.ts:1019-1162` (`findPath`)
- **根拠**:
  - `this._steerPathOpts` および `this._flyPathOpts` をインスタンスフィールドとして使い回し、呼び出しごとにフィールドを上書きして `findPath(..., pathOpts)` に渡している。
  - 現時点の `pathfinding.ts:findPath` は未変更であり、`opts` を同期的に読み取るのみで参照保持・ミューテート・cross-query sharing は行わないため実害はない。ただし将来 `findPath` が再入や非同期/分割実行、`opts` 参照保持を行うと直前の別 Mob 設定で上書き破壊される。
- **修正案**:
  - `findPath` 側または呼び出し側に「`opts` は同期読み取り専用であり再入不可」である旨を契約コメントとして明記する（あるいは必要に応じてコールサイト側で分離する）。

### [Low] 4. `engine.ts` / `blockState.ts` / `shapes.ts` 共有定数ボックス配列のランタイム不変性
- **ファイル / 行番号**:
  - `/tmp/mc-r15-v7/wt-agent2/src/game/engine.ts:1947-1953, 9432-9437`
  - `/tmp/mc-r15-v7/wt-agent2/src/game/blockState.ts:844-868, 1135-1220`
- **根拠**:
  - `HONEY_COLLISION_BOXES`, `MUD_COLLISION_BOXES`, `FULL_BOXES`, `CONDUIT_BOXES`, `DOOR_EDGE_BOXES`, `PANE_COLLISION_BY_MASK`, `WALL_BOXES_WITH_POST_COLLISION` 等は TypeScript 上 `readonly` で、現在の `wt-agent2` 内呼び出し元に配列を破壊（mutate）する箇所は見当たらない。
  - ただし公開メソッド（`doorCollisionBoxes`, `wallCollisionBoxesAt`, `paneCollisionBoxesAt` 等）が直接参照を返すため、JavaScript ランタイム上では `Object.freeze()` されておらず、将来の外部呼び出し元による誤った変更を防ぐ防御はない。
- **修正案**:
  - 初期化時に `Object.freeze()` を付与するか、現行 `readonly` 契約の遵守をテストで担保する。

---

## 2. 重点監査項目の個別検証結果

| 監査項目 | 検証方法・根拠 | 判定 |
|---|---|---|
| **1. `_fullCubeSolidLut` / `FULL_CUBE_COLLISION_LUT`** | `/tmp/mc-r15-v7/audit_r1_agent2.mts` により `work/source` vs `wt-agent2` で全 1,060 ブロック × 16 state (`collisionBoxes`, `collisionBoxesAt`) と壁マスク (16 × 8 × 2) を総当たり比較：`Shape diffs: 0`, `Wall diffs: 0`。`moving_piston`, `scaffolding`, `powder_snow`, `wall`, `fence`, `fence_gate` は全て `cls=4`（`y === y0` スキップ除外）に分類され、`0` や `>= 4096` の範囲外参照も `blockId` (`-1` または `0..4095`) で安全。ただし `mobs.ts:11031` のカウント無効化漏れを指摘 #1 として報告。 | **条件付き PASS** (指摘 #1 修正推奨) |
| **2. `playerPhysics.ts` `sweepAxis` 早期終了** | `wt-agent2/src/game/playerPhysics.ts:338-368` を精査。単一ステップ (`L311-333`) と同一の `eps = step * 2.384185791015625e-7` (`2^-22`) を使用。`!already` 分岐のみに適用され `already === true` (`collidesNew`) や `_sweepEndClear` の扱いは不変。`[moved, moved+step]` で `w.collides` が単調なら 22 回二分探索 (`lo=0`) と数学的に一致。テストケースでも差分 0。 | **PASS** |
| **3. `shapes.ts` / `blockState.ts` / `mobs.ts` 共有状態 & `pathfinding.ts`** | `pathfinding.ts` に変更なし（cross-query sharing 混入なし）。`_steerPathOpts`/`_flyPathOpts` は現 `findPath` で同期読み取りのみだが再入耐性の観点で指摘 #3 を記録。共有定数配列の破壊箇所は現状なし（指摘 #4）。 | **PASS** (指摘 #3, #4) |
| **4. `particles.ts` (`OPAQUE_FULL_LUT`) & GPU 専管領域境界** | `particles.ts:151-166` は `bid <= 0 \|\| bid >= 4096` ガードと `opaqueFullLutCount !== BLOCKS.length` 無効化を備え、元の `bdef && bdef.solid && !bdef.transparent && (!bdef.shape \|\| bdef.shape === 'cube')` と完全一致。`git diff --stat 8d34406..HEAD` の変更は 6 ファイルのみで、`mesher.ts`, `meshPack.ts`, `postfx.ts`, `waterPass.ts`, worker mesh pipeline への無断変更は **0 件**。 | **PASS** |
| **5. 型チェック (`tsc --noEmit`)** | `wt-agent2` 上で `tsc --noEmit` を実行し **0 エラー** を確認。 | **PASS** |

---

## 3. 参照ログ・成果物
- 監査レポート: `/tmp/mc-r15-v7/logs/review_r1_agent2_by_agent1.md`
- 網羅比較スクリプト: `/tmp/mc-r15-v7/audit_r1_agent2.mts`
