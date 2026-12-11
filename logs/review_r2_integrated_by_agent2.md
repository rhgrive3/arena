# Round 2 独立敵対的レビュー報告書（担当②視点：統合ブランチ）

- **対象ツリー**: `/tmp/mc-r15-v7/wt-integrated`（commit `ec55630`、基準 `8d34406`）
- **監査実施**: 担当②（物理/衝突/経路探索・設備/照明/ワールド/爆発/状態遷移境界）
- **確認コマンド**:
  - `./node_modules/.bin/tsc --noEmit`: 0 errors
  - `./node_modules/.bin/tsx verification/r15-v7/verify.mts /tmp/mc-r15-v7/wt-integrated`: `mesh equality + bounds 328`, `index cases 126`, `PASS targeted assertions 719`
  - `git diff 8d34406..HEAD`（21 files, +2581 / -1080）

---

## 総合判定
- **Critical**: 0件
- **High**: 0件
- **Medium**: 1件
- **Low**: 3件
- **棄却案非再導入確認**: **PASS（全7項目とも混入なし）**

---

## 監査詳細・指摘事項

### [Medium-1] 未ロードチャンクへの `setBlock` における `_activeStations` / `_containerMeta` / `w121` / `redstone.hoppers` 無効化漏れと `updateStations` のブロック種別未検証
- **ファイル・行番号**:
  - `src/game/engine.ts:5991-6031`（`setBlock` 未ロードチャンク分岐）
  - `src/game/engine.ts:28085-28141`（`updateStations`）
- **現象・反例**:
  1. `unloadChunk`（`engine.ts:4984-4991`）および `updateStations`（`engine.ts:28085`: `if (entry.finite && !this.isEntityTickingAt(fx, fz)) continue; // Keep active while unloaded so it resumes on chunk reload`）の設計上、未ロードチャンク上の稼働中かまど・コンテナも `this.furnaces[key]`、`this.containers[key]`、`this._activeStations` に保持され続ける。
  2. しかし `setBlock` の未ロードチャンク分岐（`engine.ts:5991-6031`）は `clearReplacedBlockEntity`（L6019）を呼ぶのみで、ロード済み分岐（L6125-6128, L6253, L6319）が行う以下を実行せずに `return true` する:
     - `delete this.containers[key]` / `this._containerMeta.delete(key)`
     - `delete this.furnaces[key]` / `this._activeStations.remove(key)`
     - `this.w121?.onSetBlock(...)`
     - `this.redstone?.register(...)`（`hoppers` の追加/削除）
  3. さらにチャンク再ロード後の `updateStations`（L28086-28088）は `const bid = entry.finite ? this.getBlock(fx, fy, fz) : ID.furnace;` を取得した際、`bid` がかまど系ブロックでなくても `'furnace'` にフォールバックし、空気や石ブロックに置き換わった座標で精錬処理（`burn` / `progress` 進行・アイテム変換）を継続してしまう（L28137 の `if (bid === unlitId || bid === litId)` が偽となるため `setBlock` はスキップされるが、精錬自体は止まらない）。
- **修正案**:
  1. `setBlock` の未ロード分岐（`engine.ts:6019` 付近）でも `prevUnloadedId !== id` かつコンテナ/ステーション破棄条件を満たす場合に `delete this.containers[key]`、`this._containerMeta.delete(key)`、`delete this.furnaces[key]`、`this._activeStations.remove(key)` を実行する（または再ロード時に孤立エントリを掃除する）。
  2. `updateStations`（L28086 付近）で `entry.finite` かつロード済みの座標について、`bid` がかまど系（`furnace`/`lit_furnace`/`blast_furnace`/`lit_blast_furnace`/`smoker`/`lit_smoker`）でない場合は `this._activeStations.remove(key)` して `continue` するガードを追加する。

---

### [Low-1] `fluids.ts` の共有スクラッチ `_soundPos` が `ProceduralAudio.play` の非同期デコード/ロード経路で上書き競合する
- **ファイル・行番号**:
  - `src/systems/fluids.ts:1054, 1139`
  - `src/audio/sound.ts:3393-3411, 3464, 3478`
- **現象・反例**:
  - `fluids.ts:1054, 1139` は `const p = this._soundPos; p.x = ...; this.host.sound('fizz', p);` として単一の可変オブジェクト `_soundPos` を使い回している。
  - 受け手である `ProceduralAudio.play`（`sound.ts:3464, 3478`）は、`playVanillaSoundWhenLoaded(vName, bytes => ...)` や `playResourcePackOgg` 内の `c.decodeAudioData(copy).then(buf => { ... startBuffer(buf); })`（`sound.ts:3409-3411`）で `position` 参照をクロージャ捕捉し、非同期完了後に `panner.positionX/Y/Z.value = position.x/y/z`（L3395-3397）を参照する。
  - そのため初回デコード中またはバニラ音声ロード中に同一tick内や次tickで別の `'fizz'` が発生すると、先の音の3D定位座標が後の座標で上書きされる。
- **修正案**:
  - `playResourcePackOgg`（または `ProceduralAudio.play` の非同期コールバック渡し前）で `position` を `{ x: position.x, y: position.y, z: position.z }` に値コピーして捕捉するか、`fluids.ts` の `_soundPos` 再利用をやめる。

---

### [Low-2] `gameplay.ts` のシュルカーボックス設置時における `containers[key]` 直接更新と `_containerMeta` 同期
- **ファイル・行番号**:
  - `src/systems/gameplay.ts:780-783`
- **現象・反例**:
  - `gameplay.placed` 内でシュルカーボックス設置時に `this.host.containers[key(x, y, z)] = ...` / `delete this.host.containers[key(x, y, z)]` を直接実行しているが、`markContainerDirty` / `deleteContainerMeta` を呼んでいない。
  - ロード済みチャンクで直前に `setBlock` が別のコンテナを破壊していた場合は L6126 で `_containerMeta.delete(key)` 済みだが、未ロード分岐経由や直前の空スロット参照キャッシュが残る経路では古い `ContainerSummary` が残存するリスクがある。
- **修正案**:
  - `gameplay.ts:782-783` の後に `this.host.markContainerDirty?.(key(x, y, z))` / `deleteContainerMeta?.(key(x, y, z))` を呼ぶ。

---

### [Low-3] `suckAllHoppers` 内の空ドロップ早期リターン不発・`lighting.ts` の `prefetchLightingSlices3x3` 配置
- **ファイル・行番号**:
  - `src/game/engine.ts:17980-17983`（`suckAllHoppers`）
  - `src/systems/lighting.ts:295, 616`（`directionalBlockLightAt` / `directionalSkyLightAt`）
- **現象・反例**:
  1. `suckAllHoppers`（`engine.ts:17971-17987`）は `hoppers.forEachCoord((x, y, z) => { ... })` のコールバック内で `if (this._dropGrid.build(dropsList) === 0) return;` を実行している。`xp_orb` のみがドロップリストに存在する場合、`forEachCoord` の最初のホッパーのみ抜けて `gridBuilt = true` が維持されるため、残りの全ホッパーで無駄に `suckHopperDrops(..., true)` → `queryHopper` が呼ばれてしまう。
  2. `lighting.ts:295, 616` の `prefetchLightingSlices3x3` は `try { ... } finally { if (hasSlices) s3Data.fill(null); }` の直前にあるため、万一 `getChunkSlice` 呼び出しの途中で例外が送出されると、既に埋まった `s3Data[0..k]` の `Uint16Array` 参照がモジュール状態に残留する。
- **修正案**:
  1. `suckAllHoppers` で `hoppers.forEachCoord` に入る前に `this._dropGrid.build(dropsList)` の事前チェックを行うか、空判定フラグ `gridEmpty` を立てて後続ホッパーも即 return する。
  2. `prefetchLightingSlices3x3(...)` を `try {` ブロックの先頭に移動する。

---

## 重点監査項目別確認結果

### 1. `setBlock` / `explosionQueue` / `/clone` / `onSetBlock` の領域横断整合性
- **`explosionQueue`**（`engine.ts:31228-31237`, `31713-31722`）: `try { ... } finally { this.explosionQueue.length = 0; }` で包まれており、各ブロック破壊は `setBlock(x, y, z, 0)` を通るため、ロード済みチャンク上では `clearReplacedBlockEntity`・`_containerMeta.delete`・`_activeStations.remove`・`w121.onSetBlock`・`redstone.register`（`hoppers` 削除）が整合的に実行される。
- **`/clone`**（`engine.ts:22853-22957`, `survival.ts:6155-6266`）: `beginBulkEdit()` / `try ... finally { endBulkEdit(); }` で囲まれ、`endBulkEdit()` は全ブロック・BE コミット後に `after !== before` のみを `redstone.blockChanged` へ通知する。`cloneMode === 'move'` でも `deleteContainerMeta(sk)` / `syncStationActive(sk, false)` 後にコピー先へ `markContainerDirty(dk, true)` / `syncStationActive(dk, true)` を呼んでおり整合している。
- **`setBlock`（ロード済み分岐）**: `clearReplacedBlockEntity`・`_containerMeta.delete`・`_activeStations.remove`・`_litCandles`・`_lightCache.onBlockChanged`・`bumpChunkEditEpoch`・`w121.onSetBlock`・`redstone.register` の順序と無効化は整合している（未ロード分岐のみ **[Medium-1]** の欠落あり）。
- **`clearChunks`**（`engine.ts:4849-4935`）: `_litCandles`・`_lightCache.invalidateAll()`・`mobs.invalidateBlockCache()`・`redstone.reset()`・`_containerMeta.clear()`・`_activeStations.clear()`・`w121.clearRigs()` が呼ばれ、`w121.chunkTracked` 等は呼び出し元の `w121.load()` / `w121.enter()` 内の `apply()` でクリア・再構築される。
- **各種 LUT**: `mobs.ts` の `FULL_CUBE_COLLISION_LUT`（R1 修正済み、`getBlockCollisionLutKind` に一元化）・`engine.ts` の `_fullCubeSolidLut`・`particles.ts` の `OPAQUE_FULL_LUT` はいずれも `BLOCKS.length` 無効化チェックと範囲ガードを備えている。

### 2. 照明 (`lighting.ts`, `lightField.ts`) × 流体 (`fluids.ts`) × WASM (`rtree`)
- **`lighting.ts`**: `isValidLightingSlice` による `sl.height > 0 && sl.data.length >= (sl.height << 8)` チェック、`QUEUE_CAP = 4096` リングキュー、`try/finally` による `s3Data.fill(null)` は機能している（`prefetchLightingSlices3x3` の `try` 内移動のみ **[Low-3]** で推奨）。
- **`lightField.ts`**: `maxEmit` の `[0, 15]` クランプ、`QUEUE_CAP = 4096`、`Uint16Array` スタンプの `0xffff` リセット（全5箇所で統一）に不整合なし。
- **`fluids.ts`**: `reset()` の `dueCap > 4096` 縮小、`try/finally` による `slopeSingleChunk` / `slopeChunkData[0..3]` 解放は正常。`_soundPos` の非同期参照競合のみ **[Low-1]** で指摘。
- **`rtree.wat` / `rtreeWasm.ts`**: `f64x2` SIMD `v128.bitselect` による `if (v > hi) v - hi else if (v < lo) lo - v else 0` は `NaN` / `±Inf` / `lo > hi` / `±0.0` を含めスカラー版とビット一致する仕様になっており、`WebAssembly.Module` 失敗時の `RTREE_WASM_SCALAR_BYTES` フォールバックも正常。

### 3. 禁止済み棄却案の非再導入確認 (`git diff 8d34406..HEAD`)
`verification/r15-v7/README.md` に記載された以下の棄却案がいずれも統合ブランチに再導入されていないことを確認した:
1. **A* cross-query path sharing**: `src/entities/pathfinding.ts` の差分は **0行**。
2. **68 KiB emission LUT**: 未導入（`engine.ts:19918` の `_dynLightBits` は 512B ビットセット `Uint8Array(512)`）。
3. **Worker section bounds / mesh pipeline**: `src/render/mesher.ts`, `src/render/meshPack.ts` の差分は **0行**。
4. **Phase-aware 9-to-4 tent / R11G11B10F / vertex compression / transparent sort caching**: `src/render/postfx.ts`, `src/render/waterPass.ts` 等を含め該当実装の差分なし。
