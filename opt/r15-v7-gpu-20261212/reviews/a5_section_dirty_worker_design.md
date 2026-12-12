# 担当A-5: セクション部分再生成・Dirty依存・Worker差分転送 設計・検証計画

- **作成日**: 2026-12-11（Round 1 レビュー指摘反映改訂版）
- **担当領域**: A-5（セクション部分再生成 / Dirty依存伝播 / Worker2差分転送 / キャンセル・Coalescing / GPU部分更新連携）
- **対象基準（本来ターゲット）**: `minecraft-web-r15-reviewed-v7-verified-source.zip` (SHA256: `f935cc46...`)
- **参照ソース（読み取り専用リファレンス）**: `/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/`（先行別版 `r15-mob-safe`）

> **重要注記（参照版制約・v7再照合必須）**
> 本設計書は、指定基準 `v7` 実物が本環境に未取得であるため、先行別版 `r15-mob-safe` の実コードを**読み取り専用**で解析して作成した構造リファレンスベースの設計・検証計画である。別版へのコード変更・パッチ作成は一切行っていない。**`v7` 実物取得後、実装およびA/B検証に着手する前に、第4.3節の再照合チェックリストに従い全ファイル・関数・行番号・データ構造の差分を必ず再照合すること。**

---

## 1. 現行パイプラインの実コード解析（`r15-mob-safe` リファレンス）

### 1.1 Worker構成と2系統の実装実態

実コード調査の結果、`chunk.worker.ts` は以下の2系統が存在することが判明した。

| ファイル | 実運用での利用 | 特徴・キャンセル実装の有無 |
|---|---|---|
| `src/world/chunk.worker.ts` (L1–56) + `src/world/chunkJob.ts` (L1–1103) | **実運用パス** (`engine.ts:14` が `import ChunkWorker from '../world/chunk.worker?worker&inline'`) | `ChunkJobRunner` による地形生成・`meshOnly`・`sideDataCache` (RLE16, max 192)・`nbDataCache` (max 64) を実装。Worker0⇔Worker1 間の `MessageChannel` ピア共有 (`world/chunk.worker.ts:9–43`, `engine.ts:4403–4414`) を持つ。ただし **`chunkJob.ts:336–338` の `if (m?.type === "cancel") return null;` は無処理**であり、Web Worker実行中のジョブ中断機能がない（`MainThreadChunkWorker` のみ L1036–1049 でキュー内キャンセルに対応）。 |
| `src/game/chunk.worker.ts` (L1–340) | `engine.ts` からは未使用（テスト/旧互換系統） | `[498-08]` の `cancelledJobs` Set により、生成前 (L216)・メッシュ前 (L231)・パック後 (L307) の3箇所で `isCancelled(m.key, m.epoch)` を検査する。`meshOnly` やピア共有は未実装。 |

Worker数は `src/game/performance.ts:9–18` (`workerLimit`) および `src/world/chunkScheduler.ts:57` により **最大2（Worker2維持）** に固定されている（iPad Safari メモリ予算 1〜1.5 GB に対し、1 Worker あたり世界生成キャッシュが約 150〜250 MB を消費するため）。プール管理は `engine.ts:4288–4439` (`resolveWorkerCount`, `resizeWorkerPool`, `createWorkerSlot`, `connectWorkerPeers`, `replaceStaleWorkers`) が担当する。

### 1.2 チャンクDirty通知・メッシュ要求キュー・ディスパッチの実コードパス

1. **ブロック変更起点 (`engine.ts:6176–6193`, `setBlock`)**:
   - `this.edits.set(key, cell)` および `this.editsByChunk.get(cKey).set(key, cell)` を更新。
   - `stateOnlyInv = previousId === id && Engine.renderStateInvariant()[id] === 1` (`engine.ts:6191`) で葉の距離更新等の描画不変ステート変更を除外。
   - 描画変化がある場合のみ `this.invalidateAffectedChunks(cx, cz, lx, lz, y, previousId, id)` (`engine.ts:6193`) を呼ぶ。
   - *注*: `stateOnlyInv === true` のときは `invalidateAffectedChunks` が呼ばれないため、差分ログ（`chunkDeltaLog`）を `invalidateAffectedChunks` 内に置くと Worker ミラーが乖離する（§2.4.2 にて `renderUnchanged` 判定前での記録を義務化）。
2. **影響チャンク判定 (`engine.ts:6580–6607`, `invalidateAffectedChunks`)**:
   - `emitReach = maxLight > 1 ? Math.min(14, maxLight - 1) : 0`
   - `lightReach = prevOpaque !== nextOpaque ? 14 : emitReach`（不透明度変化時は無条件に水平14ブロック）
   - 自チャンク＋隣接最大3チャンク（角含む）に対し `this.invalidate(neighbor)` (`engine.ts:6544–6567`) を呼ぶ。
   - `invalidate()` は `this.versions.set(key, prev + 1)` を進め、`playerEditDepth > 0` (`asPlayerEdit`, `engine.ts:6570–6577`) なら `urgentRemesh` に登録して先頭キュー挿入 (`enqueueChunkKey(key, true)`)、通常背景更新なら `bgRemeshReadyAt`（250ms または 600ms のリーディングエッジ・デバウンス）で末尾キュー挿入する。
3. **既存 `[498-20]` セクション実装の実態（重要発見）**:
   - `engine.ts:6610–6708` に `markSectionDirty`, `getDirtySections`, `buildSectionGeometry`, `initChunkSections`, `rebuildDirtySections` が存在する。
   - しかし、`setBlock` / `invalidateAffectedChunks` からは一切呼ばれておらず、`buildSectionGeometry` (`engine.ts:6640–6663`) も「非空気ブロックの上面クワッドのみを `position`/`index` だけで生成する」スタブ実装であり、**実描画パスには未接続**である。実描画は依然として **16×384×16（24セクション全体）のフルチャンク再メッシュ** で動作している。
4. **ディスパッチ (`engine.ts:7614–7811`, `dispatch`)**:
   - バックプレッシャー条件: `this.uploadQueue.length >= this.workers.length * 2`（ただし `urgentRemesh` はバイパス）。
   - 優先度3階層: Tier 1 (`urgentRemesh`) > Tier 2 (未ロードチャンク) > Tier 3 (準備完了した背景再メッシュ、未ロード4件に対し1件の割合でインターリーブ)。
   - `DynamicChunkScheduler.pickNextIndex()` (`chunkScheduler.ts:126–210`) が2 Worker間の 7×7 依存ハロー衝突回避と `lastChunkOwner` アフィニティ（`meshOnly` 時 `-120` ボーナス）を評価。
   - 既存ロード済みチャンクの再メッシュ時は `meshOnly = true` (`engine.ts:7735, 7750–7794`) を選択し、Workerへ送信する（ただし `isFlatOverworld()` 同期処理 `engine.ts:7729–7732` および End の `EMPTY_CHUNK_DATA` 分岐 `engine.ts:7763–7773` が存在する）。
5. **受領・GPU反映 (`engine.ts:8257–8700`, `geometry` / `receive` / `mountChunk` および `engine.ts:30656–30665`)**:
   - `receive()` (`engine.ts:8277–8362`): `jobId` / `worldEpoch` / `version` を検証し、`uploadQueue` に積む（`urgentRemesh` は `unshift`）。`version` 不一致時は再キューイング（非urgentの `meshOnly` のみ `_allowStaleMount = true` で暫定マウント許可）。
   - 毎フレームのアップロードループ (`engine.ts:30656–30665`): `threaded` モードでフレームあたり最大2チャンク（ロード中4）・`uploadBudget` 以内で `mountChunk()` を呼ぶ（`urgentRemesh` は上限超過でも即時マウント）。
   - `mountChunk()` (`engine.ts:8385–8652`): 旧 `Chunk` の `THREE.Mesh` / `BufferGeometry` を `disposeChunk(old, true)` で全破棄し、`applyBiomeBlendTint` / `applyWaterCauldronBiomeTint` / `sortTranslucentQuads` をチャンク全頂点に対して再実行したうえで、4レイヤ (`solid`, `cutout`, `water`, `translucent`) + `skirt` の `BufferGeometry` と `THREE.Mesh` を新規作成して `scene.add` する。

### 1.3 1ブロック変更時の再メッシュ範囲と転送bytes（定量解析）

ワールド高さは `HEIGHT = 384`, `MIN_Y = -64` (`src/world/terrain.ts:78–79`)、セクション数は `384 / 16 = 24` である。

1. **再メッシュ計算範囲**:
   - 1ブロック変更であっても、`chunkJob.ts:469–506` で `0..copyRows`（`genMaxY - MIN_Y + 3` 行）の全セルを `paddedSnap` (`18×18×384`, 最大 248,832 B = 243 KiB) へ展開。
   - `t.borderRing(..., Terrain.LIGHT_RING=2, ...)` (`chunkJob.ts:597`) → `t.fillSolidBorder` →（境界/流体変更時は `fillFluidBorderFromNeighbors`）を実行。
   - `mesher.ts:5939–6045` (`meshChunkPacked`) でチャンク全高さに対し `computeLightsWide` → `meshGreedy`（Y軸セクション跨ぎあり）→ `meshSubBlocks` → `meshFluids` → `meshSkirtsPacked` を毎回フル実行。
2. **Main → Worker 送信ペイロード (`engine.ts:7774–7794`)**:
   - `existingChunk.data.slice()` (`Uint16Array(16×16×384)`): **196,608 bytes (192.0 KiB)**（毎回フルコピー＆Transfer）
   - `existingChunk._colH.slice()` (`Int16Array(256)`): **512 bytes (0.5 KiB)**
   - 構造化クローン: `edits`（3×3チャンク分の `[string, number][]` 全量）、`multiface`、`rightHingeDoors`、`vineMasks`、`genMf`（編集数 $E$ に比例し数 KiB〜数十 KiB）
   - **1チャンク送信計**: **約 197 KiB + 構造化クローン**（境界＋不透明度変更で最大4チャンク同時発動時は **約 790+ KiB**）
3. **Worker → Main 返送ペイロード (`chunkJob.ts:702–714`, `meshPack.ts:15–24`)**:
   - `PackedMesh` 1頂点あたり（圧縮後）: `position`(12B, F32×3) + `normal`(3B, I8×3) + `uv`(8B, F32×2) + `color`(6B, U16×3) + `tile`(2B, U16) + `wind`(2B, U16) + `light`(4B, U16×2) = **37 bytes/vertex**（4頂点/quad = 148 B/quad）+ `index` (U16: 12 B/quad, U32: 24 B/quad) = **約 160 bytes/quad**。
   - 典型チャンク（2,000〜6,000 quads ≒ 8,000〜24,000 vertices、4レイヤ＋skirt合算）: **約 320 KiB〜960 KiB**。
   - **重要ボトルネック発見 (`chunkJob.ts:448, 705`)**: `if (!hasEdits) omitReturnData = true;` となっているため、**編集があるチャンク（= 1ブロック変更時すべて）では `data.buffer` (196,608 B = 192 KiB) が Worker から Main へ毎回返送されている**（Main側は `setBlock` 時点で既に最新の `chunk.data` を保持しているにもかかわらず）。
   - **1チャンク返送計**: **約 512 KiB〜1.15 MiB**（4チャンク同時時は **約 2.0〜4.6 MiB**）
4. **往復合計（1ブロック変更）**:
   - 単一チャンク: **約 710 KiB〜1.35 MiB**
   - 境界・光源変更（4チャンク）: **約 2.8〜5.4 MiB** + 全BufferGeometry破棄/再作成 + 全頂点tint/透過ソート再計算

---

## 2. 本番品質セクション（16×16×16）部分再生成アーキテクチャ設計

### 2.1 セクション定義とDirtyビットマスク

- 1チャンク（16×384×16）を Y軸16ブロック刻みの **24セクション** (`sy = 0..23`, `ly = [sy<<4, (sy<<4)+15]`, `worldY = MIN_Y + ly`) に分割する。
- `Set<number>` のアロケーションとソートを廃止し、チャンク単位の **32bit ビットマスク** で管理する:
  - `dirtySectionMask: number`（下位24bit: `bit sy = 1 << sy`, 全セクション = `0x00FFFFFF`）
  - `lightDirtyMask: number`（ライト再計算トリガを受けたセクション群。チャンク単位ライト再計算の要否判定に使用）
  - `skirtDirty: boolean`（チャンク外周 `lx ∈ {0, 15}` または `lz ∈ {0, 15}` の不透明最高Yが変化した場合のみ `true`）
- ビット操作は `mask |= (1 << sy)`、`mask |= rangeMask(syLo, syHi)` (`((1 << (syHi - syLo + 1)) - 1) << syLo`) で O(1) 実行・自動重複排除される。

### 2.2 Dirty依存伝播ルール（厳密仕様）

実コード (`mesher.ts`, `shapes.ts`, `terrain.ts`) の全参照範囲を精査した結果、1ブロック変更 `(x, y, z): prevCell → nextCell` に対して以下の7系統の依存伝播をすべて適用する。

| 依存カテゴリ | 実コード根拠 (`r15-mob-safe`) | 影響範囲（自チャンク / 隣接チャンク） | Dirtyマスク計算ルール |
|---|---|---|---|
| **1. 直接セル** | 基本描画 | 自チャンク `sy` | `mark(cx, cz, 1 << sy)` |
| **2. 隣接6方向** | 面カリング・基本隣接 | `lx=0/15`, `lz=0/15`, `ly&15=0/15` | 境界に接する隣接チャンク/上下セクションに `1 << sy'` |
| **3. AO 3×3×3 近傍（辺12＋角8）** | `mesher.ts:2594, 2631` (`computeCellAoKeyFast` / `computeCellAoKey`) | チェビシェフ距離 1 の 3×3×3 全26近傍（`LUT_CELL_AO` 変化時、または面露出変化時） | `dxs = {0} ∪ (lx===0 ? {-1} : ∅) ∪ (lx===15 ? {+1} : ∅)`、`dzs` 同等、`dsys = {0} ∪ (ly&15===0 && sy>0 ? {-1} : ∅) ∪ (ly&15===15 && sy<23 ? {+1} : ∅)` の**直積**すべてをマーク（最大 2×2×2 = 8セクション）。 |
| **4. BlockLight 伝播** | `mesher.ts:1214–1216, 1309–1335, 1492–1499` | 発光値変化 (`prevEmit !== nextEmit`) または光不透明度/減衰変化 (`prevLightFlags !== nextLightFlags`, `tinted_glass` 含む) 時、マンハッタン距離最大 $R_b = 14$（発光変化のみなら $\max(e_0, e_1) - 1$） | `emitOf(cell)` を `mesher.ts:1214–1216` と完全一致させる：<br>`const cid = cell & 4095; const litEm = LUT_LIT_EMIT[cid]; const em = litEm !== 0 ? ((cell & 0x8000) !== 0 ? litEm : 0) : LUT_LIGHT[cid];`<br>これにより `previousId === id` でも点灯ビット (`0x8000`) 反転（かまど・レッドストーン鉱石・銅電球等）を漏れなく検知する。水平: `lx < R_b`→`dx=-1`, `15-lx < R_b`→`dx=+1`, `lz < R_b`→`dz=-1`, `15-lz < R_b`→`dz=+1`、角は `(dx<0?lx+1:16-lx)+(dz<0?lz+1:16-lz) <= R_b`。垂直: `syLo = max(0, (ly - R_b) >> 4)`, `syHi = min(23, (ly + R_b) >> 4)`。 |
| **5. SkyLight 伝播** | `mesher.ts:1186–1303, 1450–1520` | 光不透明度または `dampen1`（水・葉・氷）変化時、直下の最初の完全不透明ブロック `lyStop` まで縦貫通し、その柱の各段から水平最大14ブロックへBFS拡散。さらに **`lyStop + 1` から横穴・崖・階段状洞窟へ水平侵入し、その先で下方向（最大14ブロック下）へ落ち込む**（`mesher.ts:1291–1296`） | 自チャンクの `(lx, lz)` 列を下方向に走査して `lyStop`（`LUT_CELL_LIGHT_FLAGS & 1` が立つ最初の行）を求め、**`syStop = Math.max(0, (lyStop - 14) >> 4)`** から `sy` までの全セクションをDirty化。さらに水平14ブロック到達し得る隣接チャンク（最大3チャンク）にも同じ `[syStop..sy]` を伝播する（地中深い閉空間や天井不変時は1〜2セクションに限定）。 |
| **6. 特殊ブロック接続・形状** | `shapes.ts:336` (`stairShapeAt`), `mesher.ts:3350, 3763, 3786, 4171–4250, 5114` | ・階段/柵/鉄格子/ガラス板/柵ゲート: 水平4近傍 (3×3×3で包含)<br>・レッドストーンワイヤ: 水平4近傍＋上下1 (3×3×3で包含)<br>・草ブロック側面 `snowy`: `by+1` の雪変化 (3×3×3で包含)<br>・**壁 (`_wall`)**: `mesher.ts:4202–4225` `wallHasPostAt` が **上方向最大16ブロック再帰参照 (`depth < 16`)** かつ上段の水平4近傍（`sideH`）を参照 | 変更セル `(x, y, z)` の直下 `(x, y-1, z)` に `_wall` がある場合、および **変更セルが水平隣接する `(x±1, y, z)` / `(x, y, z±1)` の壁が直線/交差に切り替わった場合（その直下 `(x±1, y-1, z)` / `(x, y-1, z±1)` に `_wall` がある場合）**、下方向に `_wall` が途切れるまで最大16ブロック走査し、該当する全 `sy`（最大2セクション下、隣接チャンク境界なら隣接チャンク側も）をDirty化。 |
| **7. 流体（水/溶岩/Waterlogged）** | `mesher.ts:5339–5525` (`fluidH`, `avgHeight`, `cornerDepthAt`, `landAt`), `mesher.ts:5695` | 流体/Waterlogged/水底固体変化時: 水平3×3（同一Y＋Y+1）、および **`cornerDepthAt` が下方向6ブロックを参照**するため、固体/水底の変更は **上方向最大6ブロックにある水面** の `wind(depth)` に影響する。 | 流体関連変更または上6ブロック以内に水が存在する固体変更時、`syHi = min(23, (ly + 6) >> 4)` までのセクションと水平隣接1ブロック範囲（角含む）をDirty化。 |

> **Greedy境界のセクション跨ぎ禁止制約（厳密等価性の要）**
> 現行 `meshGreedy` (`mesher.ts:2510–2994`) では、`d=0`（X法線, `u=Y`）および `d=2`（Z法線, `v=Y`）の面が Y軸方向にセクション境界（16の倍数）を跨いでマージされる。
> 本設計では、**Y軸方向のGreedyマージ上限を各セクション `[sy*16, sy*16+15]` 内に厳密クランプ**する:
> - `d === 0` (`u = Y`): `iEndSec = Math.min(iEnd, ((i >> 4) + 1) << 4)`
> - `d === 2` (`v = Y`): `jEndSec = Math.min(jEnd, ((j >> 4) + 1) << 4)`
> - `d === 1` (`Y` 法線, `u=Z, v=X`): 同一Yスライス内のため元々セクション内に完結。
>
> これにより、**全頂点・全クワッドが単一セクションに一意帰属**し、セクション部分再生成と（同クランプ有効の）フルチャンク再生成との間で **面集合・頂点属性の100%ビット完全一致** が保証される。

### 2.3 陳腐化タスクの破棄（`revision / epoch`）と重複排除（Coalescing）

1. **階層リビジョン管理（Main側）**:
   - `worldEpoch: number`: ワールド/ディメンション切替ごとに単調増加（既存）。
   - `chunkRevision: Map<string, number>`: チャンク編集ごとに単調増加（既存 `versions` を発展）。
   - `sectionRevisions: Map<string, Uint32Array>`: 24要素。`markSectionDirty` でDirty化された各ビット `sy` に対して `secRev[sy] = ++this.globalSectionRev` を付与する。
2. **キュー内マージ（Coalescing）**:
   - 対象チャンクが既に `queue` に存在する場合、新規要素を追加せず `pendingDirtyMask[key] |= newMask`、`pendingLightDirty[key] ||= needLight`、`pendingSkirtDirty[key] ||= needSkirt` で O(1) 合成する。
   - `playerEditDepth > 0` の場合、`bgRemeshReadyAt.delete(key)` と `urgentRemesh.add(key)` を行い、キュー先頭へ昇格させる。
   - これにより、1フレーム内のピストン連鎖・TNT・水流入などの大量 `setBlock` は、ディスパッチ前に **1チャンク1ジョブ・必要セクションのみの最小ビットマスク** へ完全集約される。
3. **In-flight キャンセル（SAB不要・Worker2両立）**:
   - 同一チャンクに `urgentRemesh` が再発生した際、そのチャンクが Worker で実行中（`slot.busy && slot.key === key`）であれば、Main側は即座に `{ type: 'cancel', key, epoch, jobId: slot.jobId, minRevision: currentChunkRev }` を `postMessage` する。
   - **`ChunkJobRunner` 側の協調的早期中断**:
     - `world/chunkJob.ts:336` の無処理 `cancel` を改修し、Worker側で `cancelledJobIds: Set<number>`（上限管理付き）および `latestRevByKey: Map<string, number>` を保持する。
     - 実行中ジョブは同期実行だが、**Web Workerメッセージキューに後続ジョブが積まれている場合**のスキップに加え、セクションループ内でも `isJobStale(jobId, key, rev)` をチェックする（将来的にセクション間でマイクロタスク分割する場合や `MainThreadChunkWorker` キューでも即時中断が効く）。
     - 中断時は必ず `{ type: 'cancelled', key, epoch, jobId }` を返し、`WorkerSlot.busy` の1対1解放規約（`chunkJob.ts:1010`）を絶対に破らない。
4. **Main側受領時のセクション単位フィルタ（部分陳腐化耐性）**:
   - `receive()` / `mountChunk()` で受領したセクション配列 `sections: SectionMeshPayload[]` に対し、各要素の `sec.revision` を `sectionRevisions.get(key)[sec.sy]` と照合する。
   - `sec.revision < currentSecRev`: そのセクションのみ破棄（後続ジョブに委ねる）。
   - `sec.revision === currentSecRev`: そのセクションのみGPUへ反映し、`dirtySectionMask` の対応ビットをクリア。
   - したがって、セクション3の計算中にセクション12だけが追加編集された場合でも、**セクション3の計算結果を無駄にせず即時反映し、セクション12だけを再計算**できる。

### 2.4 Worker2維持のままの差分転送設計

Worker数上限2と `MessageChannel` ピア共有を維持したまま、往復転送量を最小化するため、**「Worker側LRUチャンクミラー + 軽量差分パッチ送信（Mode 1）」を主方式、「フル同期＋Dirtyセクション限定メッシュ（Mode 3）」をミラーミス時フォールバック**とする2モード構成を採用する。

#### 2.4.1 Worker側チャンクミラー設計 & クロスチャンク境界整合
- 各 `ChunkJobRunner` (`workerIdx = 0 | 1`) に `chunkMirror: Map<number, ChunkMirrorEntry>`（LRU上限 `CHUNK_MIRROR_MAX = 48`）を保持する。
  - `ChunkMirrorEntry`:
    - `data: Uint16Array(98304)` (192 KiB)
    - `colH?: Int16Array(256)` (512 B)
    - `genMaxY: number`, `genMf: number[]`, `endBorder?: number[]`
    - `mirrorRevision: number`（最後に同期した `chunkRevision`）
    - `lightPacked?: Uint8Array(18 * 18 * HEIGHT)` (121.5 KiB, ライト不変セクション再メッシュ時にライト再計算を完全スキップするためのキャッシュ。上限は最近編集16チャンク = ~1.9 MiB に制限)
- **メモリ上限**: 1 Worker あたり `48 × 192.5 KiB + 16 × 121.5 KiB ≒ 11.2 MiB`（2 Worker 合計 ~22.4 MiB、iPad Safari 予算 1〜1.5 GB の 1.5% 未満）。ワールド切替・`release` 時に即時解放。
- **Worker2 アフィニティ**: `DynamicChunkScheduler.lastChunkOwner` (`chunkScheduler.ts:199`) を `urgentRemesh` にもソフト適用（対象Workerが空いていれば優先割り当て。ビジーなら空きWorkerへ即座にフォールバックしレイテンシを悪化させない）。
- **`stateOnlyInv` 時のミラー同期保証（重要）**:
  - `setBlock` 内で `renderUnchanged` (`stateOnlyInv === true`, `engine.ts:6191–6193`) を判定する **前** に、`chunkDeltaLog.append(cx, cz, di, cell)` を必ず実行する（`dirtySectionMask` は立てない）。これにより `chunkMirror.data` が Main 側の `chunk.data` と乖離するのを完全に防ぐ。
- **クロスチャンク境界（`LIGHT_RING = 2`）の Worker 間不整合防止**:
  - `meshSectionsPacked` は隣接8チャンクの外周 `LIGHT_RING = 2` ブロックを参照するため（`chunkJob.ts:458–506, 597`）、自チャンクの `mirrorRevision` だけでは、**別 Worker で編集・メッシュ化された隣接チャンク**の境界データが当該 Worker 側で古いままになり、幽霊ブロックや誤ライティングを招く。
  - 対策として、Main 側に `workerChunkMirrorRev[workerIdx].get(key)`（per-worker, per-chunk リビジョン）を保持し、Mode 1 送信時は以下のいずれかで境界完全一致を保証する（**原則は B の直接スライス同梱を採用**）:
    - **(A) 隣接境界バージョン照合**: 隣接8チャンクについても割当 `workerIdx` の `workerChunkMirrorRev[wi]` と現在リビジョンを照合し、不一致または未保持の隣接チャンクのみ外周2ブロック差分を送る。
    - **(B) 隣接2ブロック境界スライス直接同梱（推奨・実装単純）**: Mode 1 送信時、隣接8チャンクの `chunk.data` から対象セクション群の Y範囲 `[syLo*16 - 2, syHi*16 + 17]`（`lightDirty === true` 時はライト依存Y範囲、または全高 `384` の外周2ブロック `16×2×4×384` 等、典型 `syLo..syHi` 限定で **約 4.3 KiB〜最大数十 KiB**）を直接スライスして `neighborBorderSlice`（Transferable `Uint16Array`）＋境界 `colH` として同梱する。**`edits` の構造化クローンを完全廃止しつつ、Worker 間ミラー不一致を構造的にゼロ化**できる。

#### 2.4.2 Main → Worker 送信プロトコル（2モード構成 ＋ 特殊経路）

| モード | 発火条件 | 送信ペイロード（Transferable含む） | 想定サイズ（1ブロック編集） |
|---|---|---|---|
| **Mode 1: Delta Patch（主パス）** | 割当 Worker (`workerIdx`) が対象チャンク `key` のミラーを保持し、Main 側の `chunkDeltaLog` に `workerChunkMirrorRev[workerIdx] .. currentRev` が連続保持されている | `type: 'meshSectionsDelta'`, `key`, `cx`, `cz`, `epoch`, `jobId`, `baseRevision`, `targetRevision`, `dirtySectionMask`, `sectionRevs: Uint32Array(24)`, `lightDirty: boolean`, `skirtDirty: boolean`, **`patch: Int32Array` (`[di, cell, ...]`, Transferable)**, **隣接8チャンク外周 `LIGHT_RING=2` 境界スライス `neighborBorderSlice: Uint16Array` (Transferable)**, 差分 `multiface/vine/door` | **~4.5 KiB**（パッチ ~64–512 B + 隣接境界スライス ~4.3 KiB。現行 197 KiB 比 **97.7%+ 削減**） |
| **Mode 3: Full Sync + Section Mesh（ミラーミス/不連続時）** | 割当 Worker にミラーが存在しない、またはリビジョン不連続（初回・Worker切替直後・LRU追い出し後） | `dataCopy: Uint16Array(98304).buffer` (Transferable) + `colH` (512 B) + `dirtySectionMask` + 隣接8チャンク外周 `LIGHT_RING=2` 境界スライス（`edits` 全量クローン廃止）。Workerは受領後にミラー登録し、**メッシュ生成は `dirtySectionMask` のセクションのみ実行**。 | **~197 KiB**（初回またはLRU追い出し後の1回のみ。2回目以降は Mode 1） |

- **特殊経路（`isFlatOverworld()` / `EMPTY_CHUNK_DATA`）の扱い**:
  - `dispatch()` における `isFlatOverworld()`（Mainスレッド同期処理 `enqueueFlatChunkJob`, `engine.ts:7729–7732`）および End 空チャンク `EMPTY_CHUNK_DATA`（`isEmpty: true`, `engine.ts:7763–7773`）分岐では、Worker 経由の部分再生成をバイパス（または同期フラットメッシュ完了）後、**対象チャンクの `dirtySectionMask = 0`、`lightDirtyMask = 0`、`skirtDirty = false`、`sectionRevisions` 同期クリア** を必ず実行して残留Dirtyを防ぐ。

#### 2.4.3 Worker → Main 返送プロトコル（Transferable ArrayBuffer）

- **常に `omitReturnData = true`**（編集再メッシュ時はMainが最新 `chunk.data` を所有しているため、`192 KiB` の返送を完全廃止）。
- 返送構造:
  ```ts
  export interface SectionMeshResult {
    sy: number;              // 0..23
    revision: number;        // リクエスト時の sectionRevisions[sy]
    minY: number;            // セクション内メッシュ実Y下限
    maxY: number;            // セクション内メッシュ実Y上限
    solid: PackedMesh;       // 空なら length 0（Transferable省略可）
    cutout: PackedMesh;
    water: PackedMesh;
    translucent: PackedMesh;
    flags: number;           // bit0:hasSolid, bit1:hasCutout, bit2:hasWater, bit3:hasTranslucent, bit4:hasFireTiles
  }
  export interface ChunkSectionsResponse {
    type: 'chunkSections';
    key: string; cx: number; cz: number;
    epoch: number; jobId: number;
    chunkRevision: number;
    mirrorRevision: number;  // Worker側ミラーの最新同期リビジョン（Main側が workerChunkMirrorRev[wi] へ記録）
    sections: SectionMeshResult[];
    skirt?: PackedMesh;      // skirtDirty === true の時のみ生成・返送
    skirtGroups?: number[];
    perfDebug?: SectionPerfProfile;
  }
  ```
- 空レイヤの `PackedMesh` は `Transferable` リストに含めない（`buffer.byteLength > 0` のみTransfer）。
- **1ブロック変更時の返送サイズ試算**:
  - 1〜2セクションDirty（平均 80〜300 quads × 160 B/quad）= **約 13 KiB 〜 48 KiB**（現行 512 KiB〜1.15 MiB 比 **90〜95% 削減**）。

### 2.5 GPU部分更新設計（A-2連携 & 透過ソート整合性）

1. **A-2 Region Arena との統合・スロット管理分離（`solid` / `cutout` / 条件付 `water`）**:
   - 24セクションをそのまま個別の `THREE.Mesh` として `scene.add` するとドローコールが最大24倍になるため、`solid` / `cutout` /（High・Ultra時の）`water` は **A-2 の `IRegionArenaManager`** へ `(cx, cz, sy, pass)` を論理キーとして登録・更新する。
   - **A-5 / A-2 間の厳密な責務境界**:
     - A-5 は物理バイトオフセット・容量・コンパクション・`gl.bufferSubData` を直接扱わず、A-2 の `regionArena.upsertSlot({ cx, cz, sy, pass, mesh, minY, maxY })` および `removeSlot(cx, cz, sy, pass)` のみを呼び出す。
     - **3フレーム遅延解放フェンス（Triple Buffering 対応）の必須化**: スロット差し替え・削除時に旧GPU領域を即時再利用するとGPUパイプライン上で参照中の頂点/インデックスが破壊されるため、A-2 側 `GpuArenaAllocator`（および A-5 単独フォールバック `ChunkSectionGeometryPool`）は旧レンジを即フリーリストへ戻さず、**`retireFrame = currentFrame + 3`（Triple Buffering 対応の3フレーム遅延解放フェンス）** で `pendingFrees` キューへ積み、`beginFrame(currentFrame)` にて安全に回収する契約とする。
     - **`baseVertex` の A-2 吸収（ローカルインデックス渡しの統一）**: WebGL2 および `WEBGL_multi_draw` には `baseVertex` 引数（および `gl.drawElementsBaseVertex`）が存在しないため、A-5 は `PackedMesh` のローカルインデックス（`Uint16Array | Uint32Array`）をそのまま渡し、A-2 の `upsertSlot` 側でリージョン内 `baseVertex` を事前加算して `Uint32Array` リージョンIBOへ書き込む契約に統一する。
   - **単独フォールバック（A-2 未接続時のテスト/段階導入用）**:
     - A-2 未接続時のみ用いる `ChunkSectionGeometryPool` でも、3フレーム遅延解放フェンスと論理スロット差し替えを採用し、A-2 接続時はそのまま `IRegionArenaManager` に委譲する。
2. **`translucent`（および `skirt`）の Region Arena 対象外化と透過ソート厳密維持**:
   - `translucent`（色付きガラス・氷等）はバックトゥフロント描画順序の厳密維持が必須であり、セクション単位ソートでは異なるセクション間の斜め交差面でAABB距離と個別クワッド距離が逆転するリスクがある。
   - そのため、**`translucent`（および `skirt`）は A-2 Region Arena 対象外（チャンク単位の個別 `THREE.Mesh` 維持）** とし、`SectionGpuSink` からも分離する。
   - **チャンク単位透過キャッシュ結合方式**: A-5 は各チャンクに `translucentSectionCache: (PackedMesh | null)[]`（24要素）を保持し、部分再生成されたDirtyセクションのみ `translucentSectionCache[sy]` を差し替えた上で、チャンク内の非空透過セクションを単一 `BufferGeometry` へ結合して既存の `sortTranslucentQuadsChanged`（`sortVisibleTranslucentChunks`）へ渡す。これにより、Worker側の再メッシュ計算量はDirtyセクションのみに限定しつつ、描画順序は現行と 100% 同一に保つ。
3. **Biome Blend Tint / Water Cauldron Tint の扱い**:
   - 現行 `mountChunk` (`engine.ts:8484–8491`) では、Mainスレッドで `applyBiomeBlendTint` 等をチャンク全頂点に再適用している。
   - セクション部分更新時は、**受領したDirtyセクションの `solid`/`cutout`/`water` のみに限定して適用**する（さらにA-1/A-4と合意できればWorker側完結へ移行し、Mainスレッド負荷をゼロ化）。

### 2.6 ゲームロジック非干渉・分離設計

| 非干渉領域 | 保証メカニズム |
|---|---|
| **乱数 (PRNG)** | セクション部分再生成は一切の乱数生成器を呼び出さない（描画メッシュ専用。`floraVariationSeed` 等の座標決定論ハッシュは入力座標 `(wx, y, wz)` のみ依存で状態を持たない）。 |
| **20TPS / 更新順序 / 副作用** | `setBlock` 内の `simulation.notify`, `redstone.register`, `farming.register`, `mobs`, `gameplay.afterReplace` 等の呼び出し順序・条件は一切変更しない。追加する `chunkDeltaLog` 記録と `markSectionDirtyFromEdit` は純粋に描画用Dirtyマップとミラー差分ログのみを扱う。 |
| **セーブ互換** | `Chunk.data` (`Uint16Array(16×16×384)`), `edits`, `editsByChunk`, `anvilIO`, `nbt`, `saveSanitize` のフォーマット・永続化パスに一切手を入れない。 |
| **衝突判定・レイキャスト** | `collides()` や `raycast` は `Chunk.data` を直接参照するため、メッシュのセクション分割による影響はゼロ。 |

---

## 3. 厳密等価性検証 & A/Bベンチマーク計画

### 3.1 厳密等価性検証（Full-Chunk vs Section Partial Remesh）

#### 検証ハーネス仕様
- **比較対象**:
  - **Reference (Full)**: 同一 `padded` / `lightRing` / `extras` に対し、Y軸セクション境界Greedyクランプを有効化したフルチャンク `meshChunkPacked` の出力。
  - **Candidate (Partial)**: 初期状態をフル生成した後、一連の `setBlock` 操作に対し A-5 の Dirty依存伝播 + Worker差分転送 + セクション部分再生成を適用し、24セクション分を結合した出力。
- **正規化面集合比較（Canonical Face Set Equivalence）**:
  - 各レイヤ（`solid`, `cutout`, `water`, `translucent`）ごとに、三角形/クワッド単位で `(v0..v3 の position, normal, uv, color, tile, wind, light)` を抽出し、頂点順序は巻方向（CCW）を保ったまま最小頂点回転で正規化、面リストを辞書順ソートして **全バイト完全一致（0 diff）** をアサートする。
  - 副次検証: `minY`, `maxY`, `hasSolid/hasCutout/hasWater/hasTranslucent/hasFireTiles`, `skirt` の完全一致。

#### 必須テストシナリオ（全7カテゴリ）

| ID | シナリオ | 検証する依存・境界条件 | 合格基準 |
|---|---|---|---|
| **EQ-01** | 単一ブロック設置・破壊（中央/セクション境界/チャンク境界/チャンク角） | `ly % 16 ∈ {0, 15}`, `lx/lz ∈ {0, 15}` の全組み合わせ、AO 3×3×3 斜め角伝播（最大8セクション同時更新） | 正規化面集合 100%一致 |
| **EQ-02** | 光源設置・破壊・遮蔽開閉 | 松明/グロウストーン設置・破壊（BlockLight半径14、隣接チャンク跨ぎ）、**`LUT_LIT_EMIT` + `0x8000` 点灯状態反転（かまど・レッドストーン鉱石・銅電球）**、地表天井開閉（SkyLight直下貫通＋洞窟横拡散＋**下方向14ブロック落ち込み**）、`tinted_glass`・葉・水の減衰 | 全影響チャンクのライト値・面集合 100%一致 |
| **EQ-03** | 水流入・流体・Waterlogged | 水源設置、チャンク境界跨ぎ水流、**水底ブロック設置/破壊（上方向6ブロック `cornerDepthAt` 依存）**、waterlogged 階段/トラップドア | `water` レイヤ頂点高さ・深さ(`wind`)・流れ(`color`) 100%一致 |
| **EQ-04** | 特殊接続ブロック | 階段（内角/外角）、柵・鉄格子・ガラス板・柵ゲート、レッドストーンワイヤ上下斜め接続、**高さ16ブロック超の `_wall` 柱の上端変更および水平隣接壁の直線/交差切替に伴う柱下端（最大16ブロック下）への `wallHasPostAt` 連鎖**、草上の雪 | 全接続形状・面集合 100%一致 |
| **EQ-05** | 隣接チャンク境界＆Skirt | 4辺・4角での編集、**Worker0/Worker1 間で別々に編集された隣接チャンク境界 (`LIGHT_RING=2`) 跨ぎ編集**、隣接チャンク未ロード時の `skirt` 更新 | `skirt` 頂点・`skirtGroups`・境界ライティング/面集合 100%一致（幽霊ブロック0件） |
| **EQ-06** | 高頻度連打編集・キャンセル競合 | 1フレーム内20連打（TNT/ピストン/Fill相当）、`stateOnlyInv` 更新混在、In-flight キャンセル発火、Worker0/Worker1 切替（ミラーミス→Mode 3フォールバック→Mode 1復帰） | 最終収束状態がフル再生成と 100%一致、スロットデッドロック0件 |
| **EQ-07** | 20TPS・乱数・セーブ非干渉 | 固定シード＋決定的操作列（600 ticks）で現行版とA-5版を実行 | `chunk.data`, `edits`, エンティティ座標、セーブバイナリ完全一致 |

### 3.2 A/Bベンチマーク計画

#### 測定環境・構成
- **Baseline (A)**: `v7` 実物そのまま（フルチャンク再生成・全量192KiB往復・BufferGeometry全再生成）。
- **Candidate (B)**: `v7` + A-5 実装（セクション部分再生成・Worker2ミラー差分転送・キャンセル/Coalescing・A-2 `upsertSlot` 部分更新）。
- **計測ワークロード**:
  - **W1（建築連打）**: 地表・森林・地下洞窟で 1ブロック設置/破壊を 100ms 間隔で 100回。
  - **W2（光源トグル）**: 暗所洞窟で松明の設置/破壊を 50回（ライト伝播＋隣接チャンク跨ぎ）。
  - **W3（高頻度シミュレーション）**: 水源開放＋レッドストーンクロック回路を 10秒間稼働（Coalescing・キャンセル性能測定）。
  - **W4（チャンク角境界編集）**: `(cx*16, y, cz*16)` 付近の4チャンク交点で連続編集 50回。
  - **W5（ストリーミング競合）**: 高速飛行ストリーミング中にプレイヤー編集を実行（Worker2競合・`urgentRemesh` 割り込み性能測定）。

#### 計測指標と合格基準（Exit Criteria）

| 指標カテゴリ | 計測項目 | 計測ポイント | 合格目標（B vs A） |
|---|---|---|---|
| **編集レイテンシ** | `setBlock` → GPU反映完了までの p50 / p95 / p99 (ms) | `PerfDebug` に `section-edit-start` / `section-gpu-mounted` イベント追加 | 単一ブロック編集: **p50 < 4ms, p95 < 10ms, p99 < 16.6ms**（A比 60〜85%短縮） |
| **転送bytes** | 1編集あたり Main→Worker 送信bytes / Worker→Main 受信bytes | `postChunkJob` / `receive` の `Transferable` + パッチ長合算 | 送信: **95%+ 削減**（Mode 1ヒット時）、受信: **85%+ 削減**（`omitReturnData` + セクション限定） |
| **キャンセル・集約** | Coalescing圧縮率、Worker早期中断率、Main側破棄率 | `PerfDebug` カウンタ (`coalescedEdits`, `workerCancelled`, `mainStaleSectionDropped`) | W3/W4連打時に無駄なフルメッシュ完了を 80%+ 削減、スロット詰まり 0件 |
| **メモリ・リーク** | Worker JSヒープ、Main JSヒープ、GPUバッファ総量、1,000回編集＋アンロード後残存量 | `performance.memory` / DevTools Heap Snapshot / `renderer.info.memory` | ミラー上限 **≤ 12 MiB/Worker** 厳守、1,000回編集＋アンロード後のリーク **0 bytes（±1%以内）** |
| **ジオメトリ増加** | Greedy Y境界クランプによる頂点数・三角形数増分 | 基準チャンク群（平原・山岳・洞窟・村）の総頂点/三角形数比較 | 全体増分 **+5% 以内**、フレーム描画時間への悪化なし |

---

## 4. 関数分離表・統合インタフェース契約・v7再照合チェックリスト

### 4.1 担当関数分離表（A-5 vs CPUチーム境界）

| ファイル | A-5 担当範囲（描画メッシュ・Dirty・Worker転送） | CPUチーム担当範囲（20TPS・世界生成・保存・非干渉） | 境界ルール |
|---|---|---|---|
| `src/game/engine.ts` | ・`setBlock` 内 `renderUnchanged` 判定**前**での `chunkDeltaLog.append(cx, cz, di, cell)` 記録<br>・`invalidateAffectedChunks` のセクションDirty拡張（`markSectionDirtyFromEdit`）<br>・`dirtySectionMask` / `sectionRevisions` / `workerChunkMirrorRev` 管理<br>・`dispatch()` の Mode 1 / Mode 3 ペイロード構築・`isFlatOverworld` / `EMPTY_CHUNK_DATA` リセット・キャンセル送信<br>・`receive()` / `mountChunk()` のセクション単位反映（`solid`/`cutout`/`water` は A-2 `upsertSlot` へ、`translucent` はチャンク単位結合＋既存 `sortVisibleTranslucentChunks` へ）<br>・`buildSectionGeometry` / `rebuildDirtySections` 旧スタブの置換または整理 | ・`setBlock` のゲームプレイ副作用（`simulation`, `redstone`, `farming`, `mobs`, `gameplay`, `beacons`, `dripstone` 等）<br>・`edits` / `editsByChunk` / `Chunk.data` 書き込み<br>・20TPSループ、物理衝突 `collides()`、セーブ/ロード (`storage.ts`, `anvilIO.ts`) | `setBlock` からは軽量差分ログ記録（`renderUnchanged` 判定前）と描画Dirty通知フック（描画変化時のみ）を呼び出し、CPU側ロジックの制御フロー・副作用順序を一切変えない。 |
| `src/world/chunk.worker.ts` | ・`cancel` メッセージの優先ハンドリング（Workerキュー・`ChunkJobRunner` 通知）<br>・`chunkSections` レスポンスのTransferable送信 | ・`peer` (`MessageChannel`) の地形生成キャッシュ共有プロトコル | 既存の `peer` 地形共有 (`SharedWirePacket`) はそのまま維持し、編集差分は別メッセージ型で分離する。 |
| `src/world/chunkJob.ts` | ・`ChunkMirrorEntry` LRU管理・差分パッチ適用 (`applyDeltaPatch`)＋隣接境界2ブロック展開<br>・`handleMeshSectionsJob()`（`dirtySectionMask` 分のみメッシュ生成）<br>・`cancelledJobIds` による早期中断・`cancelledReply` 規約維持<br>・`omitReturnData = true` の徹底 | ・`Terrain.generate()` 呼び出し・`sideDataCache` / `promotionCache`・`genBlockEntities` / `structEnts` 抽出・`prefetch` / `heights` | 初回チャンク生成 (`sideOnly` / `full`) の地形生成ロジック・PRNG消費順序は 1ビットも変更しない。 |
| `src/world/mesher.ts` | ・`meshGreedy` のY軸セクション境界クランプオプション (`clampSectionY`)<br>・セクション範囲 `[sy*16, sy*16+15]` 指定のエントリ `meshSectionsPacked(...)` | ・ブロックモデル定義・`renderStateInvariant`・衝突形状 (`shapes.ts`) | 既存の `meshChunk` / `meshChunkPacked` API は後方互換を維持し、テストスイートを壊さない。 |

### 4.2 他担当（A-1 / A-2 / A-4）との統合インタフェース契約

#### 対 A-1（レンダリングパイプライン・シェーダ・頂点フォーマット）
- **頂点フォーマット契約**: `SectionMeshResult` 内の `PackedMesh` は現行37B/vtxレイアウト（またはA-1が定義する新 `PackedMeshV2`）に準拠し、A-5は `meshPack.ts` のパッカ経由でのみ生成する（属性レイアウトをA-5内でハードコードしない）。
- **レイヤ分類契約**: `solid` / `cutout` / `water` / `translucent` の4レイヤ分離および `renderOrder` / `LAYER_FLUID` / `LAYER_SCENE` 契約を維持。
- **Tint適用契約**: `applyBiomeBlendTint` / `applyWaterCauldronBiomeTint` はセクション単位（`SectionMeshResult` 単位）で適用可能な関数シグネチャへ分割することを A-1 と合意する（理想は Worker 側完結）。

#### 対 A-2（GPUバッファ管理・リージョン共有バッファ・MultiDraw/カリング）
A-5 は `solid` / `cutout` /（条件付）`water` の GPU 反映時に、A-2 が提供する `IRegionArenaManager` 契約のみを呼び出し、`gl.bufferSubData` や物理オフセットを直接触らない。一方、`translucent` と `skirt` はバックトゥフロント描画順序の厳密維持のため Region Arena 対象外とし、チャンク単位の個別 `THREE.Mesh` として更新する。

```ts
export type TerrainPass = 'solid' | 'cutout' | 'water';

export interface SlotPayload {
  cx: number;
  cz: number;
  sy: number;          // A-5 セクション単位時は 0..23（チャンク全体時は -1）
  pass: TerrainPass;
  mesh: PackedMesh;    // ローカルインデックス (Uint16Array | Uint32Array) のまま渡す
  minY: number;
  maxY: number;
}

export interface IRegionArenaManager {
  /** フレーム先頭: 3フレーム遅延解放フェンス経過レンジの回収と予算内コンパクション */
  beginFrame(frameId: number, budgetMs?: number): void;
  /** セクション単位の挿入・置換（baseVertex加算・3フレーム遅延解放は A-2 側で完結） */
  upsertSlot(payload: SlotPayload): RegionSlotHandle | null;
  /** 単一セクションが空になった時の削除（旧レンジは3フレーム遅延解放キューへ） */
  removeSlot(cx: number, cz: number, sy: number, pass: TerrainPass): void;
  /** チャンクアンロード時に全パス・全セクションを一括解放 */
  removeChunk(cx: number, cz): void;
}
```
- **同期・フェンス契約**:
  1. `upsertSlot` / `removeSlot` はフレーム内の `uploadQueue` ドレイン区間でのみ呼ばれ、描画パス (`renderer.render`) と競合しない。
  2. スロット差し替え・削除時の旧GPU領域は **3フレーム遅延解放フェンス（`retireFrame = currentFrame + 3`, Triple Buffering 対応）** を経て解放される（A-2 側 `GpuArenaAllocator` および A-5 単独フォールバック `ChunkSectionGeometryPool` の双方で必須）。
  3. A-5 はローカルインデックスのまま `PackedMesh` を渡し、リージョン内 `baseVertex` 加算・`Uint32Array` 化・コンパクションはすべて A-2 `upsertSlot` 側で吸収する。

#### 対 A-4（ライティング・AO・メッシャー高速化）
- **ライト計算契約**:
  - `computeLightsWide(padded, maxY, ring)` の出力 `lightPacked: Uint8Array` をチャンクミラーへキャッシュ・再利用できるインタフェース（`computeChunkLightPacked(...)` → `Uint8Array`）を A-4 と共有する。
  - `lightDirty === false` のセクション再生成では、キャッシュ済み `lightPacked` をそのまま `meshSectionsPacked` に渡し、ライトBFSを完全スキップする。
- **セクションメッシャー契約**:
  ```ts
  export function meshSectionsPacked(
    padded: Uint16Array,
    dimsY: number,
    dirtySectionMask: number,   // 下位24bit
    lightPacked: Uint8Array,    // A-4 計算済みライト配列 (18*18*HEIGHT)
    tiles: number[][],
    tint: Float32Array | undefined,
    waterColor: ((lx: number, lz: number) => number) | undefined,
    extras: MeshExtras | undefined,
  ): SectionMeshResult[];
  ```

### 4.3 `v7` 実物取得後の再照合チェックリスト（実装着手前必須）

`minecraft-web-r15-reviewed-v7-verified-source.zip` (SHA256 `f935cc46...`) 取得後、以下の全項目を実コードと照合し、差分があれば本設計書を即座に更新する。

1. **Workerエントリ系統の確認**: `engine.ts` が `src/world/chunk.worker.ts` と `src/game/chunk.worker.ts` のどちらをインポートしているか、両者が統合されているか。
2. **既存 `[498-20]` スタブの進捗確認**: `engine.ts` の `markSectionDirty` / `buildSectionGeometry` / `rebuildDirtySections` が `v7` で拡張・本番接続されていないか。
3. **Workerキャンセル実装の確認**: `world/chunkJob.ts` の `cancel` 処理が依然として `return null;` か、既に中断ロジックが入っているか。
4. **定数・データ構造の照合**: `HEIGHT` (=384), `MIN_Y` (=-64), `Terrain.LIGHT_RING` (=2), `workerLimit` (max 2), `PackedMesh` フィールド構成、`omitReturnData` 条件 (`chunkJob.ts:448`) に変更がないか。
5. **`reusedPrevData` 前提・`chunk.data` 直接書換経路の確認**: `mountChunk` の `reusedPrevData`（`engine.ts:8423–8446`）および `setBlock` を経由せずに `chunk.data` を直接書き換える経路（サーバー同期、`/fill` 等）が `v7` に存在しないか全数確認し、存在する場合は `chunkDeltaLog` 記録フックを追加する。
6. **特殊ブロック依存の増減確認**: `mesher.ts` における `wallHasPostAt`（上16ブロック再帰）、`cornerDepthAt`（下6ブロック）、`stairShapeAt`、新規追加ブロック（1.21.1追加分）の隣接参照範囲に増減がないか。
7. **GPUアップロード・透過ソート部の照合**: `mountChunk`, `geometry`, `sortVisibleTranslucentChunks`, `applyBiomeBlendTint`, `uploadQueue` ドレインループ、`isFlatOverworld()` / `EMPTY_CHUNK_DATA` 分岐の行番号・制約に変更がないか。
8. **A-1 / A-2 / A-4 設計書との最終突き合わせ**: `IRegionArenaManager`、`meshSectionsPacked`、`PackedMesh` フォーマットの型定義をチーム間で確定し、モック/スタブで結合テストを先に通す。
