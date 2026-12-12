# Round 3 独立敵対的レビュー最終監査報告書（担当⑤）

- **対象リポジトリ**: `/tmp/mc-r15-v7/wt-integrated`
- **監査対象差分**:
  - 新修正差分: `15ce15e..b33c178`（`827a88f` 担当① / `6d2ef54` 担当② / `b33c178` 担当③）
  - 全体差分: `c9463f4..b33c178`（22 files changed, +2490 / -1056）
- **監査者**: 担当⑤（独立レビュアー；コード編集・push なし）
- **監査日時**: 2026-12-12

---

## 最終サインオフ判定: **要修正（Conditional — 2箇所の極小修正で PASS）**

- **Critical**: 0 件
- **High**: 0 件
- **Medium**: 1 件（再現 PoC 実証済）
- **Low**: 2 件（うち 1 件は理論境界メモ）

`6d2ef54`（`rtree.wat`/WASM・`shapes.ts`・`blockState.ts`）、`b33c178`（`engine.ts`）、GPU 専管領域 0 diff、および棄却案の非再導入は **すべて問題なし（PASS）**。
一方、`827a88f`（`src/entities/mobs.ts`）の Lazy `_spCells` 遅延構築に、**再現可能な Medium 1 件・Low 1 件**の stale キャッシュ不整合を検出した。いずれも数行・ホットパス負荷ほぼゼロで修正可能。

---

## 指摘事項一覧

### [Medium-1] `offloadChunk(cx, cz)` の stale `_spCells` 参照＋座標再検証漏れによる「ロード済みチャンク生存 Mob の誤オフロード消失」
- **箇所**: `src/entities/mobs.ts:5110-5137` (`_spEnsureCells`), `src/entities/mobs.ts:5602-5616` (`offloadChunk`), `src/entities/mobs.ts:5584-5601` (`offloadAt`)
- **原因**:
  1. `_spEnsureCells()` は `!this._spDirty && this._spSyncTick === this._tickSeq && this._spTrackedMobs === mobs && this._spSyncLen === n` のとき再構築をスキップする。
  2. `offloadChunk(cx1, cz1)` が対象 Mob 0 体のチャンクで呼ばれると、`_spEnsureCells()` が `_spDirty = false`, `_spSyncTick = this._tickSeq` を設定したまま返る。
  3. 同一 `_tickSeq` 内（次回の `mobs.update()` より前）に、`engine.ts` 側から外部的に `m.group.position.set(...)` で Mob が別チャンクへ移動された場合（実コード上の経路例: `/tp` L22784/22800/22849, `/spreadplayers` L24572, 騎乗/ビークル同期 L12696/27148/30482, ペット転送 L30491/30502）、`_spDirty` は `false` のまま更新されない。
  4. その直後に旧チャンク `(cx0, cz0)` へ `offloadChunk(cx0, cz0)` が呼ばれると、stale な `_spCells` から移動済み Mob のインデックスを引いてしまい、`offloadChunk` / `offloadAt` 側で `Math.floor(m.group.position.x / 16) === cx && Math.floor(m.group.position.z / 16) === cz` を再確認しないため、**現在ロード済みチャンク `(cxNew, czNew)` に居る生存 Mob をシーンから削除し `offloaded.get("overworld:cxNew,czNew")` に格納してしまう**（ロード済みチャンクのため `restoreChunk` も走らず、プレイヤーが離れて再訪問するまで Mob が消失する）。逆に新チャンク `(cxNew, czNew)` の `offloadChunk` では該当 Mob を取りこぼす。
- **再現 PoC 実測結果（`wt-integrated` 上で `npx tsx` 実行）**:
  - `cow` を `(8, 65, 8)`（チャンク `0,0`）にスポーン → `mm.offloadChunk(5, 5)` でキャッシュ構築 → `cow.group.position.set(100, 65, 100)`（ロード済みチャンク `6,6` へ移動）→ `mm.offloadChunk(0, 0)` 実行:
    - **Case A 実測**: `r2 = 1`, `live = 0`, `offloaded = ['overworld:6,6']`（ロード済みチャンク `6,6` の生存 Mob が誤オフロード消失）
    - **Case B 実測**: 同手順で `mm.offloadChunk(6, 6)` 実行 → `r3 = 0`, `live = 1`（アンロード対象チャンク `6,6` の Mob を取りこぼし）
- **推奨修正**:
  - `offloadChunk(cx, cz)` のループ内で `const m = mobs[idx]; if (!m || Math.floor(m.group.position.x / 16) !== cx || Math.floor(m.group.position.z / 16) !== cz) continue;` を追加して Case A を構造的に防止する。
  - さらに `MobManager.markSpatialDirty()` を設けて `engine.ts` 側の外部テレポート経路（または `offloadChunk` 側でチャンクアンロードバッチ先頭）で `_spDirty = true` にするか、外部移動が発生し得る `offloadChunk` 冒頭で安全に再検証できるようにする。

### [Low-1] `updateProjectiles(dt)` 内の Enderman テレポート時に `_spDirty = true` が立たない
- **箇所**: `src/entities/mobs.ts:24169-24203`
- **原因**:
  - `updateProjectiles(dt)` は `_updateWorldPre` 内でループ実行され、各プロジェクタイルが `this._spQueryRadius(...)`（L24169）を呼ぶ。1発目で `_spEnsureCells()` が `_spDirty = false`, `_spSyncTick = this._tickSeq` にする。
  - L24202 で Enderman に命中すると `this.behaviors.dodgeProjectile(m)` が Enderman を別チャンクへテレポート（`m.group.position.set(...)`）させるが、`this._spDirty = true` が立たない。
  - 同一 tick・同一 `updateProjectiles(dt)` ループ内の2発目以降のプロジェクタイルが、テレポート先チャンクを通過しても stale な `_spCells` のため Enderman への判定を取りこぼす。
- **推奨修正**: L24202 の `this.behaviors.dodgeProjectile(m);` 直後に `this._spDirty = true;` を1行追加。

### [Low-2] `spCellKey(cx, cz)` の ±33.55M ブロック以遠（バニラ境界外）での理論衝突メモ
- **箇所**: `src/entities/mobs.ts:180-185`
- **検証結果**:
  - Fast-path (`cx, cz ∈ [-16384, 16383]`, ±262,144 ブロック): `((cx + 16384) << 15) | (cz + 16384)` は `[0, 1073741823]`（`0 .. 2^30 - 1`）の 30-bit 符号なし Smi 全単射。負座標バグなし。
  - Fallback (`1073741824 + (cx + 2097152) * 4194304 + (cz + 2097152)`): Minecraft ワールド境界（±30,000,000 ブロック = `cx, cz ∈ [-1,875,000, +1,875,000]`）内では `>= 2^30` かつ `<= 1.759e13 < Number.MAX_SAFE_INTEGER` であり、Fast-path と完全に非交差・衝突なし。
  - 理論上 `cx < -2097152`（`-33,554,432` ブロック以遠、バニラワールド境界外）でのみ `< 2^30` となり Fast-path と衝突し得るが、実プレイでは到達不能なため情報メモ（Low）に留める。

---

## 正常性確認済み（PASS）項目

1. **`827a88f` (`src/entities/mobs.ts`) — その他の変更**:
   - `_updateMobTick` 内の `_spQueryRadius` 呼び出しは `_updateMobBreedAndWalk`（L16211）のみであり、直後の L12919 `if (this._spSyncTick === this._tickSeq) this._spDirty = true;` で必ず無効化される。`_updateWorldPre` 末尾 L12870 でも `this._spDirty = true` が設定される。
   - `hitsBoxRange`（L5339/5361）および `blockCollisionTopAt`（L11189/11190）のループ外 `ensureFullCubeCollisionLut()` と `(id >>> 0) < 4096` インライン参照は、従来の `getBlockCollisionLutKind(id)` と全入力範囲（負値・0・1..4095・>=4096）で完全等価であり、`BLOCKS.length` 変化時の無効化漏れもない。
   - `Mob` 初期シェイプ復元および `_spKey` / `_spSlot` / `_mobIdx` / `_spOffloadBuf` の撤去に抜け・残骸なし（全体 diff `c9463f4..b33c178` で 0 件確認）。
   - `_feetCellById` の `applyMobPushing` からのリバートはクリーンであり、残存利用箇所（L14140 書込、L21173 アニメーション `inWaterMob` 参照、L5194/6642/21221 の削除・サイズ上限クリア）に不整合なし。

2. **`6d2ef54` (`rtree.wat`, `rtree.wasm`, `rtreeWasmBytes.ts`, `shapes.ts`, `blockState.ts`) & `b33c178` (`engine.ts`)**:
   - `rtree.wat` の `rtree_search` Fast-path（L207-213）は、`$v01` / `$v23` / `$v45` / `$v6` の全4グローバルをセットした直後に `$dist_flat` を呼んでおりレジスタ・引数準備は正常。`lastLeafIdx < 0` は `i32.ge_s` によりスキップ。`Climate.ts` 側で `wasmLastLeafIdx` は `-1` 初期化・`rtree_search` 返り値（常に `< nodeCount` の葉インデックス）のみ保持するため `lastLeafIdx >= nodeCount` は発生しない。
   - `NaN` / `lo > hi` / `±Inf` / `-0.0` を含む 48 パターンの境界ケースで `RTREE_WASM_BYTES`（SIMD）と `RTREE_WASM_SCALAR_BYTES`（基準スカラー）を比較実行し、`rtree_search`・`rtree_best_unique` とも **48/48 完全一致（mismatch = 0）** を確認。
   - バイナリ整合性: `src/world/wasm/rtree.wasm` (1,173 bytes) == `RTREE_WASM_BYTES` (1,173 bytes) 完全一致。`c9463f4:src/world/wasm/rtree.wasm` (1,168 bytes) == `RTREE_WASM_SCALAR_BYTES` (1,168 bytes) 完全一致（スカラーフォールバック無傷維持）。
   - `Object.freeze` 撤去対象定数（`shapes.ts` / `blockState.ts` / `engine.ts`）の全呼び出し箇所を `src/` 横断監査し、返却配列・タプルに対する破壊的ミューテーション（要素代入・`.push/.pop/.splice/.sort/.reverse`）が **0 件** であることを確認。

3. **GPU 専管領域 0 diff & 禁止済み棄却案の非再導入**:
   - `git diff c9463f4..b33c178 -- src/world/mesher.ts src/world/meshPack.ts src/render/postfx.ts src/render/waterPass.ts src/world/chunk.worker.ts src/world/chunkJob.ts src/world/chunkQueryIndex.ts` = **0 行**。
   - `src/game/engine.ts` 全体差分でも `waterPass` / `postfx` / `mesher` / `meshPack` / `chunk.worker` / `WebGL` / `renderer.` / `shader` への変更は **0 件**。
   - `verification/r15-v7/README.md` に記載された棄却案（9-to-4 tent sample、R11G11B10F downsample、頂点圧縮、worker section bounds、68 KiB dynamic emission LUT 等）の再導入なし。
