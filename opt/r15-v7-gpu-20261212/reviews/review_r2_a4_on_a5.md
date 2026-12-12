# 独立敵対的レビュー Round 2: 担当 A-5 改訂版設計書（Rev.2）監査報告

- **レビュー対象**: `design_outputs/a5_section_dirty_worker_design.md`（Rev.2）
- **レビュー担当**: 担当 A-4（Mesher・Binary Greedy・LUT・WASM SIMD）
- **照合リファレンス**:
  - `design_outputs/a4_mesher_binary_greedy_design.md`（Round 1 改訂版）
  - `ref_readonly_r15_mob_safe/source/`（`src/world/chunkJob.ts`, `src/world/mesher.ts`, `src/game/engine.ts` — 読み取り専用）
- **前提注記**: 指定基準 `minecraft-web-r15-reviewed-v7-verified-source.zip` (SHA256 `f935cc46...`) は未取得のため、本監査も `r15-mob-safe` 実コードおよび A-4 改訂版設計書との構造照合に基づく。v7 実物取得後の再照合が必須である。

---

## 総合判定

Round 1 で指摘された主要課題（Dirty 依存伝播の 7 系統網羅、`stateOnlyInv` 時の `chunkDeltaLog` 記録、Worker2 クロスチャンク境界不整合に対する `neighborBorderSlice` 同梱、`isFlatOverworld` / `EMPTY_CHUNK_DATA` リセット、`baseVertex` の A-2 吸収、3 フレーム遅延解放フェンス、`translucent` のチャンク結合維持、20TPS・乱数非干渉）は大きく改善されている。

一方で、**A-4 改訂版（Binary Greedy・セクション単位メタデータ収集・`directPack` 統一・A-1 20B/quad 連携）および `chunkJob.ts` 実コードとの照合において、Critical 2 件・High 2 件・Medium 2 件・Low 1 件の未解決欠陥・契約不整合**が残存している。実装着手前に必ず解消が必要である。

---

## 指摘事項一覧（重大度別）

### [Critical-1] `lightDirty === false` 時のセクションメタデータ欠落による描画抜けリスク（§2.4.1, §4.2）
- **該当箇所**: A-5 §2.4.1 (L142), §4.2 `meshSectionsPacked` (L325–338)
- **問題内容**:
  - A-5 は `lightDirty === false` のセクション再生成時に `computeLightsWide` を完全スキップし、キャッシュ済み `lightPacked: Uint8Array` のみを `meshSectionsPacked` へ渡す設計としている（§4.2 L325）。
  - しかし A-4 改訂版（§2.1, §2.4 #3, §2.5）では、空セクション/完全不透明スキップおよび特殊ブロック・流体パス制御に用いるセクションメタデータ（`secNonAirCount[24]`, `secOpaqueCount[24]`, `secFlags[24]` [`HAS_SUB`, `HAS_FLUID`, `HAS_TRANSPARENT_FULL`, `HAS_FANCY_LEAF`, `BORDER_ALL_OPAQUE`], `secSubMask`, `minNonOpqY`, `maxNonEmptyY`）を **光計算パス内の単一走査で収集** する設計になっている。
  - たとえ `lightDirty === false`（不透明度・発光値・減衰値が変わらない編集：例として空気↔草花 `poppy`、カーペット/階段/フェンス同士の置換、石↔丸石等）であっても、`padded` の中身は変化しており、`secNonAirCount`・`secFlags`・`secSubMask`・`maxNonEmptyY` (`dimsY`) は更新される。
  - 現行の A-5 `meshSectionsPacked` シグネチャにはセクションメタデータの受け渡しも再スキャン仕様もないため、`computeLightsWide` をスキップした瞬間に `lightAnySub` / `lightAnyFluid` / `secNonAirCount` 等が未初期化または前回値残留となり、**サブブロックや流体が描画から消滅する／空セクションと誤認されて面が欠落する**致命的不具合が発生する。
- **是正要求**:
  - `lightDirty === false` 時は、`meshSectionsPacked` 冒頭で `dirtySectionMask` に含まれるセクション（および前後 1 ブロックパディング）のみを軽量走査し、当該セクションのメタデータおよび `dimsY` を確実に再構築する仕様を明記すること（1 セクション = 18×18×18 = 5,832 セルであり 0.02 ms 未満で完了可能）。

### [Critical-2] A-4 改訂版との `meshSectionsPacked` / `SectionMeshRequest` 契約不整合および `d === 0` 軸転置齟齬（§2.2, §4.2）
- **該当箇所**: A-5 §2.2 (L100–107), §2.4.3 (L168–189), §4.2 (L328–338)
- **問題内容**:
  1. **API シグネチャ不一致**: A-4 改訂版 §5.3 は `SectionMeshRequest` / `SectionMeshResult`（`sections?: Map<number, ...>`, `lightPacked`, `dirtyBoundaryFlags`）を定義しているのに対し、A-5 §4.2 は `meshSectionsPacked(padded, dimsY, dirtySectionMask, lightPacked, ...): SectionMeshResult[]` を定義しており、**関数名・引数構造・戻り値型のすべてが噛み合っていない**。
  2. **`d === 0` 軸定義の齟齬**: A-5 §2.2 (L103) は `d === 0 (u = Y): iEndSec = Math.min(iEnd, ((i >> 4) + 1) << 4)` として旧スカラー `mesher.ts` の軸定義（`i = ly`）を前提に書かれているが、A-4 改訂版（§2.2, §2.3）の Binary Greedy ではキャッシュ局所性のため `d === 0` を **`i = z (W方向), j = ly_local (H方向)`** に転置し、最初から 16×16 セクション単位でスライスを切り出す（そのため `iEndSec` クランプ自体が不要であり、`d = 0` で `i` を Y 扱いすると Z 軸を誤クランプする）。
  3. **A-1 20B/quad 出力およびフォールバック契約の欠落**: A-5 §2.4.3 / §4.2 は `PackedMesh`（160B/quad）固定で `SlotPayload.mesh: PackedMesh` を定義しているが、A-4 改訂版 §5.2 では A-1 20B/quad シンク出力と `cOver` / `tile >= 16384` 時の `requiresLegacyFallback` を規定している。A-5 側の `SectionMeshResult` / `SlotPayload` がどちらを運ぶかの切替・共存契約が未確定。
- **是正要求**:
  - A-4 §5.3 と A-5 §4.2 で同一の `SectionMeshRequest` / 戻り値型に合意・統一すること。
  - A-5 §2.2 の `Greedy境界のセクション跨ぎ禁止制約` を A-4 改訂版の 3 軸定義（`d=0: i=z, j=ly_local`, `d=1: i=x, j=z`, `d=2: i=x, j=ly_local`）に合わせて修正すること。

---

### [High-1] Mode 1 `neighborBorderSlice` における「未ロード隣接チャンク・`lightDirty` 時 Y 範囲・`waterlogged`」の 3 つの境界ホール（§2.4.1, §2.4.2）
- **該当箇所**: A-5 §2.4.1 (B) (L151), §2.4.2 (L157)
- **問題内容**:
  `r15-mob-safe` の `src/world/chunkJob.ts`（L597–662）と照合した結果、Mode 1 の「隣接 8 チャンクから外周 2 ブロックを `neighborBorderSlice` として同梱し、`edits` クローンを完全廃止する」方式には以下の 3 つの穴がある:
  1. **隣接チャンク未ロード／アンロード時の処理欠落**: Main 側 `this.chunks.get(nKey)` に隣接チャンクが存在しない場合（ワールド描画距離の端やアンロード後）、Main は `neighborBorderSlice` を切り出せない。現行 `chunkJob.ts:597, 650` は未ロード隣接チャンクを Worker 側の `t.borderRing` / `t.generate` (`nbDataCache`) で補完しているが、A-5 には「隣接チャンク未ロード時ビットマスク」や Worker 側オンデマンド生成フォールバックの記述がない。欠落するとチャンク端に幽霊壁や光漏れが出る。
  2. **`lightDirty === true` 時の Y 範囲不足**: `lightDirty === true` の場合、SkyLight は地表から地下最深部 `lyStop` まで縦貫通し、BlockLight も半径 14 で上下セクションへ広がる。したがって隣接境界スライスを `[syLo*16 - 2, syHi*16 + 17]` に切り詰めると **隣接チャンク側からの SkyLight 貫通や上下セクションの減衰源が欠落**し、ライト計算が破綻する（Mode 1 表では固定 `~4.3 KiB` と試算しているが、`lightDirty === true` 時は `[0, dimsY - 1]` 全高境界が必要）。
  3. **隣接境界 1 ブロック内の `waterlogged` 情報欠落**: `chunkJob.ts:636–662` が示す通り、境界の流体高さ補間（`fillFluidBorderFromNeighbors`）は隣接チャンクの `data` だけでなく `fluidBorder`（隣接セルの `waterlogged` 状態）を参照する。`chunk.data` スライスのみでは隣接境界の `waterlogged` 階段/ハーフブロック情報が落ちる。
- **是正要求**:
  - `neighborLoadedMask`（8-bit）をプロトコルへ追加し、未ロード辺のみ Worker 側 `nbDataCache` / `t.borderRing` で生成補完するルールを明記すること。
  - `lightDirty === true` 時は `neighborBorderSlice` の Y 範囲を `[0, dimsY - 1]`（全アクティブ高さ）へ拡張すること（`lightDirty === false` 時のみ `[syLo*16 - 2, syHi*16 + 17]` に限定可能）。
  - 隣接境界 1 ブロック内の `waterlogged` ビット（または `fluidBorder` 差分）を `neighborBorderSlice` に同梱すること。

### [High-2] 隣接チャンクへの `lightDirty` 伝播漏れと D0/D2 `slice = -1`・`dimsY` 下限保証（§2.2, §4.1, §4.2）
- **該当箇所**: A-5 §2.2 (L95–96), §4.1 `mesher.ts` 行 (L281), §4.2 (L328–337)
- **問題内容**:
  1. **隣接チャンクへの `lightDirty` 伝播未定義**: §2.2 表の「4. BlockLight 伝播」「5. SkyLight 伝播」では隣接チャンクの `dirtySectionMask` を立てる計算式はあるが、**隣接チャンクの `lightDirty` フラグ（および `lightDirtyMask`）を `true` にする伝播規定が欠落**している。隣接チャンクが `lightPacked` キャッシュを保持している状態で `lightDirty = false` のまま再メッシュされると、古い `lightPacked` が再利用されて境界越しに光が更新されない。
  2. **D0/D2 `slice = -1` と `dimsY` の境界保証**: A-4 改訂版 §2.2 / §5.2 の通り、D0/D2 の `-X`/`-Z` 外周面は `slice = -1` で出力され、D1 の `s = 0` 下境界 `ly = -1` は常時スキップ、セクション `sy` の上面（`ly = sy*16 + 15`）の AO/光サンプリングには `ly = sy*16 + 17` までのデータ参照が必要となる。A-5 §4.2 の `meshSectionsPacked` では `dimsY` について「`Math.max(existingDimsY, (syHi + 1) * 16 + 2)`（上限 `HEIGHT`）を保証し、D0/D2 の `slice = -1` を含めて処理する」制約が明記されていない。
- **是正要求**:
  - 隣接チャンクへライト影響が及ぶ場合、`dirtySectionMask` と同時に隣接チャンクの `lightDirty = true`（および `lightDirtyMask`）を必ず伝播させること。
  - `meshSectionsPacked` の仕様に `slice = -1`（`-X`/`-Z` 外周面）の包含、`s = 0` の `ly = -1` スキップ、および `dimsY >= Math.min(HEIGHT, (syHi + 1) * 16 + 2)` の保証を明記すること。

---

### [Medium-1] `Chunk.data` 直接書換・再ロード時の `chunkDeltaLog` 不連続フォールバック（§2.4.1, §4.3 #5）
- **該当箇所**: A-5 §2.4.1 (L146), §4.3 #5 (L348)
- **問題内容**:
  - `stateOnlyInv` 時の `chunkDeltaLog` 記録は適切だが、`v7` 確認項目に挙げている `setBlock` 非経由の `chunk.data` 直接書換（コマンド `/fill` やサーバー同期等）が発火した際、Main 側の `chunkRevision` だけが進む（または進まない）と `workerChunkMirrorRev` との照合で不整合が起きる。
- **是正要求**:
  - 非 `setBlock` 経路の書換時は `chunkRevision` を進めた上で `chunkDeltaLog` に「不連続マーカー（強制 Mode 3 発火）」を記録する規則を §2.4.1 の設計本文へ組み込むこと。

### [Medium-2] `translucentSectionCache` 再結合時の `BufferGeometry` 更新・計測負荷の明記（§2.5 #2, §3.2）
- **該当箇所**: A-5 §2.5 #2 (L208), §3.2 (L264–268)
- **問題内容**:
  - `translucent` を Region Arena 対象外とし、`translucentSectionCache[24]` からチャンク単一の `BufferGeometry` を再結合して `sortTranslucentQuadsChanged` へ渡す設計自体は描画順保証の観点から妥当。
  - ただし、24 セクション分の配列結合＋旧 `BufferGeometry.dispose()` のコスト（特にガラス建築の連打編集時）が §3.2 のベンチマーク指標で独立測定されていない。
- **是正要求**:
  - §3.2 の編集レイテンシ内訳に `translucentRecombineMs` を追加し、結合負荷がボトルネックにならないことを実測確認する計画とすること。

---

### [Low-1] 型名 `SectionMeshResult` の A-4 設計書との重複衝突（§2.4.3, §4.2）
- **該当箇所**: A-5 §2.4.3 (L168), §4.2 (L337) vs A-4 §5.3
- **問題内容**:
  - A-4 §5.3 ではチャンク全体の戻り値型を `SectionMeshResult` としているのに対し、A-5 §2.4.3 では 1 セクション分の要素型を `SectionMeshResult` としており、同名異型で衝突している。A-5 側の 1 セクション分は `SingleSectionMeshResult` 等に改名して統合契約の混乱を防ぐべきである。

---

## 適切に設計されている事項（監査確認済み）

以下の重点観点については、Rev.2 での修正および実コード根拠との整合が良好であることを確認した:
1. **Dirty 依存伝播（7 系統）**: `LUT_LIT_EMIT` + `0x8000` 点灯状態反転、`SkyLight` の `lyStop - 14` 貫通＋横拡散落ち込み、`_wall` の上 16 ブロック再帰に伴う下方向 16 ブロック走査（隣接壁切替含む）、水底の `cornerDepthAt` 上方向 6 ブロック依存がいずれも `mesher.ts` 実コードと一致。
2. **3 フレーム遅延解放フェンス & `baseVertex` 吸収**: Triple Buffering 対応の `retireFrame = currentFrame + 3` 契約、およびローカルインデックス渡し→ A-2 `upsertSlot` 側での `baseVertex` 加算・`Uint32Array` 化の方針は WebGL2 制約と整合。
3. **20TPS・乱数・セーブ非干渉**: `setBlock` 内のゲームプレイ副作用・`Chunk.data` / `edits` 永続化・PRNG に一切触れない分離境界が明確。
