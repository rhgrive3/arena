# Round 2 独立敵対的レビュー報告書（統合ブランチ `opt/r15-v7-cpu-world-mem-20261211`）

- **レビュー担当**: 担当①（Mob/エンティティ視点 ＋ 統合整合性・GPU境界監査）
- **監査対象**: `/tmp/mc-r15-v7/wt-integrated` (`opt/r15-v7-cpu-world-mem-20261211`, commit `ec55630`, 基準 `8d34406`)
- **差分規模**: 21 files changed, 2581 insertions(+), 1080 deletions(-)
- **検証コマンド結果（読み取り専用）**:
  - `npx tsc --noEmit`: **0 errors**
  - `npx tsx verification/r15-v7/verify.mts .`: **PASS** (`mesh equality + bounds 328`, `index cases 126`, `PASS targeted assertions 719`)
  - GPU専管ファイル差分確認: `src/world/mesher.ts`, `src/world/meshPack.ts`, `src/render/postfx.ts`, `src/render/waterPass.ts`, `src/world/meshWorker.ts` はすべて **0行変更**

---

## 1. 指摘事項サマリー

| ID | Severity | 対象ファイル・行 | 概要 |
|---|---|---|---|
| R2-1 | **High** | `src/game/engine.ts:30572, 30586` (`enterDimension`) | `w121.enter(dimension)` が `clearChunks()` より前に実行されるため、旧ディメンションの `disposeChunk` → `w121.unloadChunk` が新ディメンションの `monsterSpawners` / `hives` / `eggs` / `snifferEggs` を誤削除する |
| R2-2 | **Medium** | `src/game/engine.ts:5991-6031` (`setBlock` 未ロード経路) | `setBlock` のロード済み経路 (`L6125-6134`) にある `containers` / `_containerMeta` / `furnaces` / `_activeStations` / `crafterDisabled` / `lecternPages` 削除が未ロード経路 (`clearReplacedBlockEntity`) に欠落 |
| R2-3 | **Medium** | `src/game/engine.ts:7604-7652` (`stream` チャンク退避) | `chunks` / `_chunkByNum` から削除されたチャンクの `disposeChunk`（`redstone` / `w121` / `mobs` / `farming` の `unloadChunk`）が `disposeRing` (128枠) 溢れまで遅延され、アンロード済み領域で tick が継続する |

Critical 指摘は 0 件。`mobs.ts` 統合箇所および GPU 専管領域境界に破壊的競合は検出されなかった。

---

## 2. 詳細監査結果

### 2.1 `[High] R2-1`: `enterDimension()` の `w121.enter()` と `clearChunks()` の順序逆転による新ディメンション `world121` エントリ消失

- **該当箇所**:
  - `src/game/engine.ts:30572` (`this.w121.enter(dimension);`)
  - `src/game/engine.ts:30586` (`this.clearChunks();`)
  - `src/game/engine.ts:4874, 4876, 4986` (`clearChunks()` → `disposeChunk(c)` → `this.w121?.unloadChunk(c.cx, c.cz);`)
  - `src/game/world121.ts:1084-1099` (`unloadChunk`), `src/game/world121.ts:1696-1725` (`enter`)
- **根拠・再現メカニズム**:
  1. `enterDimension(dimension)` 内 `L30572` で `this.w121.enter(dimension)` が呼ばれ、`w121` は新ディメンションの `hives` / `eggs` / `snifferEggs` / `monsterSpawners` へ切り替わり、`world121.chunkTracked` が新ディメンションの座標で再構築される（`world121.ts:1701-1709`）。
  2. その後 `L30586` で `this.clearChunks()` が呼ばれ、旧ディメンションでロードされていた全 `this.chunks` と `this.sideChunks` に対して `this.disposeChunk(c)` を実行する（`engine.ts:4874, 4876`）。
  3. `disposeChunk(c)` の `L4986` は無条件に `this.w121?.unloadChunk(c.cx, c.cz)` を呼び出す。
  4. この時点で `this.w121` は**既に新ディメンション**を指しているため、旧ディメンションでロード済みだった `(cx, cz)` と同じチャンク座標に存在する新ディメンション側の `monsterSpawners`・`hives`・`eggs`・`snifferEggs` が `unloadChunk` により削除される（例: Overworld の `(0, 0)` 付近から Nether へ移動した際、Nether の `(0, 0)` 付近のスポナーやハチの巣が消滅する）。
- **修正案**:
  - `this.clearChunks()` を `this.w121.enter(dimension)` より前（または `w121.enter` の直前）で実行するか、`clearChunks()` 内の `disposeChunk` 呼び出し前に `w121` の状態退避を済ませ、ディメンション切替時の `clearChunks()` では旧ディメンション側のデータのみを破棄する順序へ変更する。

---

### 2.2 `[Medium] R2-2`: `setBlock()` 未ロードチャンク経路でのコンテナ・かまど等キャッシュのクリーンアップ漏れ

- **該当箇所**:
  - `src/game/engine.ts:5991-6031` (`setBlock` の `!chunk` 経路)
  - `src/game/engine.ts:5932-5968` (`clearReplacedBlockEntity`)
  - `src/game/engine.ts:6125-6134` (`setBlock` のロード済み経路)
- **根拠**:
  - ロード済みチャンク経路（`L6125-6134`）ではブロック置換時に `delete this.containers[key]`, `this._containerMeta.delete(key)`, `delete this.furnaces[key]`, `this._activeStations.remove(key)`, `delete this.crafterDisabled[...]`, `delete this.lecternPages[...]` を実行している。
  - 未ロードチャンク経路（`L6019`）は `clearReplacedBlockEntity(x, y, z, prevUnloadedId, id)` のみを呼ぶが、`clearReplacedBlockEntity` は `structureBlocks`, `jigsawBlocks`, `commandBlocks`, `pots`, `hives`, `banners`, `blockEntityData` しか削除せず、上記コンテナ／かまど／駅トラッカーのクリーンアップを行わない。
  - そのため未ロードチャンクの既存コンテナや稼働中かまどを `setBlock`（コマンド等）で置換した場合、`containers` / `_containerMeta` / `furnaces` / `_activeStations` に孤立エントリが残留する。
- **修正案**:
  - `clearReplacedBlockEntity`（または `!chunk` 経路の `prevUnloadedId !== id` かつ `lit_furnace`⇔`furnace` 等の同種トグル除外後）にも `containers`, `_containerMeta`, `furnaces`, `_activeStations`, `crafterDisabled`, `lecternPages` の削除処理を追加する。

---

### 2.3 `[Medium] R2-3`: `stream()` による距離ベースチャンク退避時の `enqueueDispose(c)` 遅延

- **該当箇所**:
  - `src/game/engine.ts:7604-7652` (`stream` 内の `this.enqueueDispose(c)`)
  - `src/game/engine.ts:4956-5004` (`disposeChunk`)
- **根拠**:
  - `stream()` で視界／距離外となったチャンクは即座に `this.chunks`・`this._chunkByNum`（および `sideChunks`・`_sideChunkByNum`）から削除されるが、`disposeChunk(c)` 自体は即実行されず `disposeRing`（容量 128）へ `enqueueDispose(c)` される。
  - `disposeChunk(c)` が呼ばれるまで `redstone.unloadChunk`, `w121.unloadChunk`, `mobs.offloadChunk`, `farming.unloadChunk` が実行されないため、リングから押し出されるまで最大 128 チャンク分の論理状態がアンロード済みチャンク上で残留・稼働し続ける。
- **修正案**:
  - 論理サブシステム（`redstone.unloadChunk`, `w121.unloadChunk`, `mobs.offloadChunk`, `farming.unloadChunk`）のアンロードはチャンク退避確定時に即時実行し、`disposeRing` には Three.js ジオメトリ／メッシュ破棄のみを遅延キューイングする。

---

## 3. 重点監査項目別チェック結果

### 3.1 `engine.ts` 全ライフサイクル関数統合整合性

| サブシステム／キャッシュ | `clearChunks()` | `attachDimensionStore()` | `enterDimension()` | `loadSave()` | `setBlock()` | 判定 |
|---|---|---|---|---|---|---|
| `_chunkByNum` / `_sideChunkByNum` | `L4878, 4902` clear | N/A | `clearChunks()` 経由 | `clearChunks()` 経由 | 参照のみ | **PASS** |
| `mobs._spCells` / `_feetCellById` / `shulkerCount` | `mobs.invalidateBlockCache()` (`mobs.clear()` 側で全消去) | N/A | `mobs.clear()` (`L30580`) | `mobs.clear()` | `invalidateBlockCache()` | **PASS** |
| `_containerMeta` / `_activeStations` | `L4898-4899` clear | `L4606-4607` clear | `attachDimensionStore` + `clearChunks` | `attachDimensionStore` + `clearChunks` (`updateStations` 内 `syncIfNeeded` で自己修復) | ロード経路 PASS / 未ロード経路漏れ (**R2-2**) | **要修正 (Medium)** |
| `world121.chunkTracked` | `disposeChunk` → `w121.unloadChunk` | N/A | `L30572` が `L30586` より先 (**R2-1**) | `w121.import` 同期 | `clearReplacedBlockEntity` (`hives`) | **要修正 (High)** |
| `redstone.hoppers` | `redstone.reset()` (`L4897`) | N/A | `clearChunks()` + `importState` | `clearChunks()` + `importState` (`L3872`) | `notifyRedstoneEdit` | **PASS** (`hoppers` は常に `active` の部分集合であり `redstone.ts:2926` `if (n === 0) return;` でも漏れなし) |
| `fluids` | `simulation.clear()` で別途管理 | N/A | `simulation.clear()` (`L30583`) + `fluids.load` (`L30585`) | `simulation.clear()` 経由 | fluid 通知 | **PASS** |
| `handItemGeo` / `handTextures` | 不要（持続キャッシュ） | 不要 | 持続 | 持続 | N/A | **PASS** (`dispose()` `L33097-33100` で全破棄) |

### 3.2 `mobs.ts`（担当① + 担当② 統合箇所）

- **`getBlockCollisionLutKind` / `ensureFullCubeCollisionLut` (`mobs.ts:144-184`)**:
  - 担当① Round 1 修正（動的ブロックID対応・境界外フォールバック）と担当② LUT が `classifyBlockCollisionLut` に正しく統合され、`hitsBoxRange` (`L5409`) と `blockCollisionTopAt` (`L11256`) の双方で一貫利用されている。
- **`Mob` 初期シェイプ (`mobs.ts:4328-4337`)**:
  - `spawn` リテラル内で `_spKey: NaN, _spSlot: -1, _mobIdx: -1` が事前初期化されており、動的属性追加による V8 hidden-class 変化（deopt）は発生しない。
- **`_spSyncAll` / `removeMob` / `setBaby` / `clear` (`mobs.ts:6679-6715`)**:
  - `clear()` にて `_spCells`, `_mobById`, `_offloadProt*`, `_feetCellById`, `shulkerCount`, `_goalBuckets*` が漏れなく初期化されており、統合による競合・欠落なし。

### 3.3 GPU 専管領域の完全非接触確認 & `engine.ts` GPU 統合競合マップ

#### GPU 専管ファイル確認
`git diff --stat 8d34406..HEAD` により以下すべて **0 行変更** を確認:
- `src/world/mesher.ts`
- `src/world/meshPack.ts`
- `src/render/postfx.ts`
- `src/render/waterPass.ts`
- `src/world/meshWorker.ts`

#### `engine.ts` 変更メソッド一覧と GPU 担当（`c4eb16e9563bcf0e`）競合リスク評価

`src/game/engine.ts` 内の変更は **83 シンボル / 222 hunks**。GPU 側最適化と競合し得る箇所は以下の通り。

| 競合リスク | メソッド / シンボル（行番号） | 変更内容（CPU/Mem 側） | GPU 側との競合要因 |
|---|---|---|---|
| **High** | `mountChunk` (`L8523`, 3 hunks) | `_chunkByNum` / `_sideChunkByNum` 登録、チャンクメタ同期 | チャンクメッシュ Scene 追加・マテリアル/バウンディング・GPU リソース登録と同一メソッド |
| **High** | `cullChunks` (`L8986`, 3 hunks) | `_chunkByNum` 参照、Mob 可視性カリング、`sortVisibleTranslucentChunks` 呼出 | フラスタムカリング・シャドウパス・描画リスト構築の主戦場 |
| **High** | `sortVisibleTranslucentChunks` (`L9349`, 2 hunks) | `_trSortArg` 使い回し・配列アロケーション削減 | 半透明メッシュ index buffer 更新・描画順ソート（GPU 側で変更が入る可能性大） |
| **High** | `disposeChunk` (`L4956`, 1 hunk) | `stillOwned` ガード、各種 `unloadChunk` 連携 | `geometry.dispose()` / Scene 削除 / GPU バッファ解放と同一メソッド |
| **High** | `clearChunks` (`L4849`, 2 hunks) | `_chunkByNum` / `_containerMeta` / `_activeStations` クリア | ワールド・ディメンション切替時の GPU メッシュ全破棄と同一メソッド |
| **High** | `stepFrame` (`L31260`, 3 hunks) | 統計・スナップショット・フレーム進行 | レンダリングループ本体（`render()` / postfx / shadow 呼び出し） |
| **High** | `applyRenderScale` (`L32256`, 1 hunk) | `setPixelRatio` 重複呼出スキップ | DPR・レンダーターゲット解像度スケーリング（GPU 担当が触る可能性大） |
| **High** | `dispose` (`L33059`, 2 hunks) | `handItemGeo` / `handTextures` 破棄 | WebGLRenderer / PostFX / 共有ジオメトリ破棄と同一メソッド |
| **Medium** | `isHandGeoActive` (`L32431`), `heldSpriteGeometry` (`L32501`), `getCanvasTex` (`L32517`), `updateHand` (`L32560`) | 手持ちアイテム 3D ジオメトリ・テクスチャキャッシュ整理 | 手持ちアイテム描画・テクスチャバインド周辺 |
| **Medium** | `stream` (`L7457`, 3 hunks) | `_chunkByNum` 参照・`enqueueDispose` | チャンクロード／アンロード・リメッシュ優先度制御 |
| **Medium** | `setBlock` (`L5970`, 2 hunks), `invalidateNbEmitMask` (`L5544`), `invalidateSkyNeighborhood` (`L5561`) | ブロック編集・メタ／ステーション削除・ライト無効化 | リメッシュトリガー・セクションダーティ通知周辺 |
| **Low / None** | 残り約 65 シンボル（`Engine` フィールド定義, `ensureFullCubeSolidLut`, `collides`, `collidesNew`, `raycast*`, `hopperTransfer`, `suckHopperDrops`, `suckAllHoppers`, `ejectFrom`, `updateStations`, `containerAt`, `blockLightAt*`, `skyLightValueAt`, `computeSkyLight`, `tickDrops`, `runCommandInternal`, `handleMobPortal`, `handleVehiclePortal`, `computeEntityCount`, `cloneSnap*`, `snap*Equal`, `EMPTY_CHUNK_DATA`, `ITEM_FRAME_PROJ_KINDS`, 各種 `is*` / `bump*` 等） | 物理判定・LUT・ホッパー・コンテナ・ライトキャッシュ・スナップショット比較 | 描画・シェーダ・WebGL パイプラインと独立しており、テキストレベルのマージ競合のみ（発生しても機械的解消が可能） |
