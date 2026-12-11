# 独立敵対的レビュー Round 1: 担当⑤パッチ (`opt/agent5-mem-ui`, commit `49cbaad`)

- **対象パッチ**: `/tmp/mc-r15-v7/patches/agent5-mem-ui.patch`（基準 `8d34406`、5ファイル +280 / -244行）
- **対象ツリー**: `/tmp/mc-r15-v7/wt-agent5`
- **レビュアー**: 担当④（独立敵対的監査）
- **反証 PoC**: `/tmp/mc-r15-v7/review_r1_agent5_poc.mjs`（Node.js 実機実行済）
- **総合判定**: **要修正（High 3件・Medium 1件・Low 2件）**。GPU専管領域への違反はなし。

---

## 指摘事項一覧

### [High-1] `handItemGeo` / `handTextures` の LRU 256 追い出しによる描画中 GPU リソースの Use-After-Dispose
- **箇所**: `src/game/engine.ts:32218-32223` (`heldSpriteGeometry`), `src/game/engine.ts:32247-32252` (`getCanvasTex`), およびバイパス挿入箇所 `L32383`, `L32473`, `L32557`
- **具体的反例・根拠**:
  1. オフハンドに固定アイテム（例: トーテム・松明など）を装備すると `this.offhandItem3D.geometry = offGeo`、`this.offhandItemMat.map = offTex` が保持される。オフハンドを変更しないまま、メインハンドで 256 種類以上のアイテム／コンパス針（32フレーム）／時計（64フレーム）／マップを切り替えると、`heldSpriteGeometry`・`getCanvasTex` はメインハンドのキーしか LRU 更新しないため、**現在 Three.js が毎フレーム描画中の `offGeo` / `offTex` が LRU 先頭から追い出されて `.dispose()` される**。
  2. 同様に `player_arm_atlas:${skinModel}`（L32473）や `map:${mapData.id}`（L32383）は `handTextures.set()` で直接登録され読み取り時の LRU 更新も行われないため、別アイテム切替で `this.handMaterial.map` や `this.handFaceMaterials[i].map` が参照中のテクスチャが `.dispose()` される。
  3. 描画中 `BufferGeometry` / `Texture` の `dispose()` は黒化・モデル消失・WebGL invalid operation を引き起こす。
- **修正案**:
  - 追い出し候補を選択する際、現在アクティブな参照集合（`this.hand?.geometry`, `this.handItem?.geometry`, `this.offhandItem3D?.geometry` および `this.handMaterial?.map`, `this.handItemMat?.map`, `this.offhandItemMat?.map`, `this.handFaceMaterials.map(m => m.map)`）に含まれるエントリをスキップして末尾へ再配置する pinned ガードを追加する。
  - L32383 / L32473 / L32557 の直接 `.set()` も共通の LRU 登録ヘルパ経由に統一する。

### [High-2] `computeAdvancementProgress` のハッシュ衝突およびリセット未無効化による進捗誤表示
- **箇所**: `src/game/engine.ts:32033-32080` (`computeAdvancementProgress`), `src/game/engine.ts:4146-4147` (セーブ復元), `src/game/engine.ts:25755-25756` (`/advancement` リセット)
- **具体的反例・根拠（PoC 再現済）**:
  1. **キー名長＋件数のみによる衝突**: `sig = ((sig * 31) + len + k.length) | 0` はキー文字列の中身も集合要素も見ていない。実在するキー `visitedNetherBiomes`（19文字）と `leashedFrogVariants`（19文字）は、どちらも要素数 1 のとき **`sig = 20` で完全衝突**する。
     - PoC 実測: `visitedNetherBiomes: Set(['crimson_forest'])` → `sig = 20`、`leashedFrogVariants: Set(['temperate'])` → `sig = 20`（`COLLISION: true`）。
     - セーブ切替（L4146）や `/advancement` リセット（L25755）で `_advProgCache` / `_advProgSig` がクリアされない（`clearChunks()` のみクリア）ため、古い `{ explore_nether: { done: 1, total: 5 } }` を返し続ける。
  2. **2 ソース和集合の要素変化を取りこぼす**: `s0.huntedMonsters = Set(['zombie'])` と `s1.huntedMonsters = Set(['zombie'])`（和集合サイズ 1）から、`s1.huntedMonsters = Set(['skeleton'])`（和集合サイズ 2）へ変化しても両者とも **`sig = 480` で衝突**し、`done: 1` のまま更新されない（PoC 実測済）。
  3. **可変キャッシュ参照の直接返却**: `return this._advProgCache` が毎回同一オブジェクト参照を返すため、消費側が `snap.advancementProgress` を変更するとキャッシュが破壊される。
- **修正案**:
  - 進捗変化は稀なため、`_advState` 変更時（`add`/`delete`/セーブ復元/リセット）に明示的エポック `_advProgEpoch++` を立てる方式へ変更し、シグネチャ衝突を構造的に排除する。また `clearChunks()` だけでなく L4146・L25755 でも無効化する。

### [High-3] `rtree.wat` / `rtree.wasm` SIMD (`f64x2`) の非有限値・逆転区間での仕様乖離
- **箇所**: `src/world/wasm/rtree.wat:54-88`, `src/world/wasm/rtree.wasm`, `src/world/wasm/rtreeWasmBytes.ts`
- **具体的反例・根拠（PoC 実測済）**:
  基準版 `if v > hi then v - hi else if v < lo then lo - v else 0` を `max(max(lo - v, v - hi), 0)` に置換したことで、以下の 3 ケースで Wasm バイナリの出力が基準 `8d34406` と乖離する（`review_r1_agent5_poc.mjs` で基準・候補の `rtree.wasm` を直接実行し確認）:
  1. **`lo > hi`（逆転区間）**: `lo = 10, hi = 5, v = 7` で基準版 `rtree_search -> 1`（`d = 2`）、SIMD版 `rtree_search -> 2`（`d = 3`）。
  2. **`NaN` 入力**: `v0 = NaN` で基準版 `rtree_search -> 1`（`d = 0`）、SIMD版は `f64x2.max(NaN, 0) = NaN` 伝播により `rtree_search -> -1`（探索失敗）。
  3. **`+Infinity` 境界**: `v0 = +Infinity, hi = +Infinity` で基準版 `rtree_search -> 1`（`d = 0`）、SIMD版は `(+Inf) - (+Inf) = NaN` により `rtree_search -> -1`。
  4. **非 SIMD 環境の退行**: `rtreeWasm.ts:41` は `try/catch` で JS フォールバックするためクラッシュはしないが、Wasm SIMD 非対応環境（Safari < 16.4 等）では従来のスカラー Wasm が動かず JS フォールバックへ落ちる。
  - なお、有限かつ `lo <= hi` の通常気候ボックス 1,000 クエリ（`rtree_search` / `rtree_best_unique` 合計 2,000 回）では不一致 0、左結合 IEEE-754 加算順も厳密に維持されていた。
- **修正案**:
  - 仕様完全等価性を優先する場合は、`f64x2.gt` / `f64x2.lt` + `v128.bitselect` によるマスク選択（分岐なし SIMD で `NaN`・`±Inf`・`lo > hi` も基準と 100% ビット等価）へ書き換える。
  - 非 SIMD 環境もサポート対象なら、スカラー Wasm バイト列をフォールバック保持する。

### [Medium-1] `explosionQueue` のインデックス走査化による例外時二重処理リスク
- **箇所**: `src/game/engine.ts:30998-31004`, `src/game/engine.ts:31480-31486`
- **根拠**: 旧実装は `shift()` で処理前に要素を取り出していたが、新実装はループ完了後に `this.explosionQueue.length = 0` を実行する。ループ途中で `this.setBlock()` 等が例外を送出した場合、既処理要素がキューに残存し次フレームで再実行される。
- **修正案**: `try { for (...) ... } finally { this.explosionQueue.length = 0; }` とするか、処理済みインデックス分だけ先頭除去する。

### [Low-1] `chunkNumKey(cx, cz)` の `| 0` 32-bit ラップ（MC ワールド境界内は衝突ゼロ確認済）
- **箇所**: `src/game/engine.ts:1700-1706`
- **根拠（PoC 実測済）**:
  - Minecraft ワールド境界 `[-1875000, 1875000]` 内の境界座標 196 ペア（`±16384`, `±16385`, `±1875000`, `-2097152`, `2097151` 等）で衝突 0、Smi 最大 `1,073,741,823` < ワールド境界最小フォールバック `932,846,986,184`、最大フォールバック `16,661,490,736,184 < Number.MAX_SAFE_INTEGER` を確認。
  - `_chunkByNum` / `_sideChunkByNum` / `_slChunkCache` の呼出漏れは `src/` 全体で 0 件（完全統一済）。
  - ただし `ox = (cx + 16384) | 0` は `|cx| >= 2^31`（例: `cx = 4294967296`）で 32-bit ラップし `(0, 0)` と衝突する（PoC 確認済）。
- **修正案**: `if (cx >= -16384 && cx <= 16383 && cz >= -16384 && cz <= 16383) return ((cx + 16384) << 15) | (cz + 16384);` にすれば 32-bit ラップを完全に防げる。

### [Low-2] `sortVisibleTranslucentChunks` の `_trSortArg` が最終チャンクの TypedArray を強参照保持
- **箇所**: `src/game/engine.ts:9281, 9300`
- **根拠**: ループ終了後に `arg.position` / `arg.index` をクリアしていないため、カメラ静止中に直近ソート対象のチャンクがアンロードされても `Float32Array` / `Uint16Array` が GC されず滞留する。
- **修正案**: ループ後に `arg.position = EMPTY_F32; arg.index = EMPTY_U16;` で参照を解放する。

---

## 問題なしと確認できた監査項目

1. **`DRIFT_KEYS` (`'tps'`, `'mspt'`) & `for...in`** (`engine.ts:32030, 32096-32145, 32196`):
   - `emitSnapshot` L32196 が `!this.active || snap.debug` で即時全送信＋`lastSnapObj = null` するため、F3 デバッグ表示切替直後やポーズ中の設定画面（`SettingsLoadMeter.tsx:50` の `mspt` 表示）で遅延・欠落は発生しない。
   - `for...in` は全箇所 `Object.prototype.hasOwnProperty.call` と `Array.isArray` ガード付きでプロトタイプ汚染・配列比較バグなし。
2. **`bumpChunk*EditEpoch` 4096 ロールオーバー** (`engine.ts:5509-5563`):
   - 全呼出元（L5948, 5954, 6141, 6145, 6153, 8721）で厳密単調増加する `next*Epoch` が渡されているため、`map.size >= 4096` 時の `base = epoch; map.clear()` は旧キャッシュを必ず無効化する保守側挙動であり編集取りこぼしは起きない（将来同一 epoch 再利用を防ぐため単調増加前提のコメント明記を推奨）。
3. **`src/systems/fluids.ts`** (`L413-423, L1054, L1106-1222`):
   - `dueCap > 4096` 縮小・`try/finally` による `slopeChunkData` 解放は安全。`this._soundPos` 再利用は既存 L298・L1139 と同一パターンで、`engine.ts:2650` の `this.audio?.play(k, p)` は同期読み取りのみ。
4. **GPU 担当専管領域の境界遵守**:
   - `src/world/mesher.ts`, `src/world/meshPack.ts`, `src/render/postfx.ts`, `src/render/waterPass.ts`, `src/world/chunk.worker.ts`, `src/world/chunkJob.ts` への変更は **0 行**（完全遵守）。担当④パッチとの `engine.ts` 行レベル競合も 0 件。
