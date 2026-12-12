# 担当A-4: Mesher・Binary Greedy・空区画・LUT・WASM SIMD 設計・検証計画

- **作成日**: 2026-12-11（Round 1 レビュー指摘反映改訂）
- **担当領域**: `src/world/mesher.ts`, `src/world/meshPack.ts`, `src/world/meshPacking.ts`, `src/game/chunk.worker.ts`, `src/world/chunk.worker.ts`（Mesher呼び出し・パッキング経路）
- **重要注記（参照版および再照合義務）**:
  - 指定基準 `minecraft-web-r15-reviewed-v7-verified-source.zip` (SHA256 `f935cc46...`) は本環境に未取得のため、**本設計書は読み取り専用の先行別版 `r15-mob-safe` (`/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/`) の実コード解析に基づく構造リファレンス設計**である。
  - 先行別版へのコード変更・パッチ作成は一切行っていない。
  - **v7 実物取得後に、第5.4節の「v7取得後の再照合チェックリスト」に従って全差分・行番号・型定義を再照合してから実装・A/B検証に着手すること（必須）。**

---

## 1. 現行 `meshChunkPacked` / `mesher.ts` の実コード解析（`r15-mob-safe` 基準）

### 1.1 ファイル構成と全体パイプライン

`r15-mob-safe` におけるメッシング・パッキング関連ファイルと規模は以下の通り。

| ファイル | 行数 | 主な役割 |
| --- | ---: | --- |
| `src/world/mesher.ts` | 6,120 | LUT構築、光伝播（`computeLights` / `computeLightsWide`）、スカラーGreedy（`meshGreedy`）、特殊形状（`meshSubBlocks`）、流体（`meshFluids`）、スカート（`meshSkirtsPacked`）、半透明ソート（`sortTranslucentQuadsChanged`）、エントリポイント（`meshChunk` / `meshChunkPacked`） |
| `src/world/meshPack.ts` | 265 | `MeshData` (Float32/Uint32) → `PackedMesh` (Int8/Uint16) 変換（`packMesh`, `packMeshFromBuffers`, 4要素アンロール変換、範囲外フォールバック、`packedTransfers`） |
| `src/world/meshPacking.ts` | 27 | `compactIndices`（頂点数 `<= 65535` での `Uint32Array` → `Uint16Array` 8要素アンロール圧縮） |
| `src/game/chunk.worker.ts` | 340 | ゲーム用 Web Worker メッセージハンドラ。**注意**: `r15-mob-safe` では `meshChunk()` + `packMesh()` を呼んでおり、`meshChunkPacked()` を使っていない（一方 `src/world/chunkJob.ts` L693, L968 および `src/game/engine.ts` L7883 は `meshChunkPacked()` を使用） |
| `src/world/chunk.worker.ts` | 57 | ワールド用 Web Worker エントリポイント。`r15-mob-safe` では既に `meshChunkPacked()` を呼び出している（v7 側で `engine.ts` がどちらの Worker を使用しているか要再照合） |

データ座標系とチャンク寸法（`src/world/terrain.ts` L78-79, `mesher.ts` L54）:
- `MIN_Y = -64`, `HEIGHT = 384`（24セクション × 16ブロック）
- 入力 `padded: Uint16Array` は `18 × 18 × HEIGHT`（`STRIDE_Y = 324`、X/Z 各1ブロックパディング、セル値下位12bit=`id (0..4095)`、上位4bit=`state (0..15)`）。

### 1.2 関数構造と実行フロー

`meshChunkPacked`（`mesher.ts` L5939-6045）の実行順序:
1. `ensureLuts()`（L248-524）: `ALL_BLOCKS.length` 変化時のみ 12-bit ID LUT 群と 16-bit セル LUT 群（64KB×11本）を構築。
2. `computeLightsWide()`（L1396-1990, `lightRing.r >= 2` または `forceWideLight` 時）または `computeLights()`（L1157-1348）: スカイライト/ブロックライト BFS 計算、および Y 層単位メタデータ（`layerNonEmpty`, `layerAllOpaque`, `layerSub`, `layerFluid`, `lightMinNonOpaqueY`, `lightMinSubY..lightMaxSubY`, `lightMinFluidY..lightMaxFluidY`）を収集。
3. `dimsY` 決定（L5955）: `Math.min(HEIGHT, maxY - MIN_Y, maxNonEmptyY + 2)`。`dimsY <= 0` なら空メッシュを即返却。
4. `MeshBuf` リセット（L5962-5967）: `reusableOut`（`directPack = true`）, `reusableCutout`, `reusableTranslucent`, `reusableWater` をリセットし、`layerBufs[0] = reusableOut` に差し替えて solid レイヤのみ `directPack` を有効化。
5. `meshGreedy()`（L2946-2994）: 3軸（`d = 0(X), 1(Y), 2(Z)`）の露出面マスク生成（`buildMaskD0/D1/D2`）とスカラー2D Greedy 出力（`emitGreedySlice`）。
6. `meshSubBlocks()`（L3814-3878）: `lightAnySub` が真のとき `lightMinSubY..lightMaxSubY` の `layerSub[ly] === 1` 層を走査し、非フルブロック（草花、階段、ハーフブロック、ドア、フェンス、Vanilla JSONモデル等）を出力。
7. `meshFluids()`（L5442-5582）: `lightAnyFluid || extras?.waterlogged?.size` 時に `patchFluidInPlace()` で `fluidBorder` と `waterlogged` を一時パッチし、`reusableWater.directPack = true` で流体メッシュ生成（上面フラット部は `topKeyBuf` でスカラー Greedy マージ）後 `restoreFluidInPlace()` で復元。
8. 出力パッキング（L6033-6044）: `packToPacked()` で各レイヤの `PackedMesh` を `.slice()` 切り出しして返却。

### 1.3 既存 Greedy 実装の方式と制約

`mesher.ts` にはすでに**スカラー（セル単位）の 2D Greedy Meshing** が実装されている:
- **ペア判定 LUT**: `LUT_GREEDY_PAIR`（`Int8Array(256)`, L199-213）が `(gLut[a] << 4) | gLut[b]` から `{0: なし, 1: +a面, -1: -b面, 2: 異種透明ペア(両面), 3: Fancy葉ペア(単一共有両面クワッド)}` を O(1) 判定。
- **Fancy / Fast Leaves 切替**: `activeGreedyLut` を `LUT_CELL_GREEDY_FANCY`（葉に bit3=8 を立てて `p === 3` とし、チャンク境界では下位座標チャンクが共有面を所有）と `LUT_CELL_GREEDY_FAST`（葉を不透明フルブロック扱い=3）で切替（L185-187, L2399, L2467, L2949）。
- **Cover カリング**: `LUT_CELL_COVER`（L196, L237-246）により、雪層・ハーフブロック・カーペット・耕地等の単位正方形覆い面に対して、隣接する透明フルブロック（葉・ガラス・氷等）の共面 Z-fighting を抑止（L2326, L2367, L2435）。
- **デュアルマスク (`maskBuf` + `maskBuf2`)**: `p === 2`（異種透明ブロック隣接）の場合、`+a` を `maskBuf`、`-b` を `maskBuf2` に入れて `emitGreedySlice` を2回呼ぶ（L2334-2340, L2988-2991）。
- **Y 層スキップ**: `layerSkipXZ[ly] = (layerNonEmpty[ly] === 0 || layerAllOpaque[ly] === 1)` とジャンプテーブル `layerNextActiveXZ[ly]` により、D0/D2 スライスで完全空層・完全不透明層をスキップ。D1 スライスでも上下2層が共に空または共に完全不透明ならスキップ（L2954-2959, L2978）。
- **マージ条件（`emitGreedySlice` L2571-2640）**:
  - `mask[n] === val`（同一 16-bit `cell` + 面方向 `sign`）
  - 4隅 AO + 中心光 + `SUBMERGED` (`aoKey`)、4隅 Smooth Sky Light (`skyK`)、4隅 Smooth Block Light (`blkK`) の完全一致
  - バイオーム依存色ブロック（`hasVarTint`: 草上面/側面、バイオーム依存葉）の `tint` RGB 完全一致（さらに `activeBiomeBlendRadius !== 2` の場合は XZ 方向マージを全面抑止して `applyBiomeBlendTint` 互換性を維持, L2552, L2572-2573）
  - `grass_block` 側面の `snowy` 状態（上方セルの `LUT_SNOWY_ABOVE`）一致（L2566-2570, L2583-2589, L2622-2627）
  - UV 回転（`GLAZED_TERRACOTTA_UV_TURNS`, `LOOM_UV_TURNS`, `LUT_BARK` 軸回転）とリソースパックモデルオーバーライド（`hasActiveModelOrBlockstateOverrides()`）。

### 1.4 AO / 光サンプリングと特殊ブロック分岐

- **AO / 光サンプリング**:
  - `lightPacked[idx] = (sky << 4) | blk`（1バイト）に集約済み（L530, L1337-1346）。
  - `computeCellAoKeyFast()`（L2153-2222）は、面の空気側セル `fIdx` を中心に 8 近傍の `lightPacked` と `padded` を読み、`uniformLight` チェックおよび 8 近傍全空気ショートサーキット（`UNIFORM_KEY_LUT`）を持つ。
  - しかし **スライス内の露出セルごとに毎回 18 回のランダム配列アクセス**（`lightPacked`×9 + `padded`×9）が発生し、キャッシュ `keyCacheBuf/skyKeyBuf/blkKeyBuf` はマージ失敗時にしか書き込まれない（L2597, L2634）。
- **特殊ブロック分岐**:
  - `meshSubBlocks`（L3814-3878）は `LUT_CELL_SUB[cell]`（0=非対象, 1=対象, 2=BER専用でRP時のみ）でフィルタし、`LUT_SUB_FAST`（単純クロス植物）と `meshComplexSubBlock`（L3880-5370+、階段・ドア・トラップドア・フェンス・壁・ガラス板・レッドストーン・Vanilla JSONモデル等）に分岐。
  - `grass_block` 側面は `emitGreedySlice` 内で本体クワッドを solid に出した直後、`overlayTile >= 0` なら同一形状のオーバーレイクワッドを `layerBufs[1]` (`reusableCutout`) へ追加出力する（L2895-2934）。

### 1.5 一時配列確保・メモリ挙動とホットスポット一覧

実コード解析で特定された主要ホットスポット・非効率箇所を以下に示す。

| # | 箇所（`r15-mob-safe` 行番号） | 現状の課題・ボトルネック | 影響度 |
| --- | --- | --- | --- |
| H1 | `buildMaskD0/D1/D2` (L2313-2485) | 3軸全スライスを1セルずつ走査し `padded` 2点読込 + `gLut` 2回 + `LUT_GREEDY_PAIR` を実行。特に `buildMaskD0` (L2430, L2458) は `mask[mj]` へストライド `dimsY`（最大384）の非連続書き込みでキャッシュミス多発。 | **極大** |
| H2 | `emitGreedySlice` (L2511-2943) | 露出セル毎に `computeCellAoKeyFast` で 18 回ランダム参照。マージループ内で `tint`/`snowy`/`aoKey` 分岐を毎回評価。16×384 の巨大 `maskBuf` (`Int32Array(6144)` × 6本 ≒ 144KB) が L1 キャッシュから溢れる。 | **極大** |
| H3 | `computeLights` (L1157-1234) | `computeLightsWide` は層優先（+1ストライド）化済みだが、標準 `computeLights` は `z→x→ly` の**列優先（ストライド -324）走査**のまま。また空セクションや完全不透明セクションも全セル走査している。 | **大** |
| H4 | `meshChunkPacked` (L5962-6038) & `emitGreedySlice` (L2895-2934) | `directPack` が `reusableOut` (solid) と `reusableWater` のみに有効で、**`reusableCutout`（葉・草側面オーバーレイ・植物）と `reusableTranslucent`（氷・色ガラス）が非対応**。森林チャンクで大量の Float32 unpacked 配列確保＋2パス目 `packMeshFromBuffers` が発生。 | **大** |
| H5 | `src/game/chunk.worker.ts` (L288-320) | `meshChunk()` → `packMesh()` の2段階実行で、全レイヤの Float32 配列を `.slice()` 確保した直後に再パックしている（`chunkJob.ts` や `src/world/chunk.worker.ts` の `meshChunkPacked()` と不統一）。さらに `paddedSnap = generated.padded.slice()` が毎チャンク 248KB 確保。 | **大** |
| H6 | `crossOffset` (L111-121) | 草原・森林の草花1ブロックごとに **`BigInt` を5回生成**して 64-bit ハッシュを計算しており、Worker 内マイナーGCを誘発。 | **中** |
| H7 | `meshSubBlocks` (L3819-3877) | `layerSub[ly] === 1` の層は 16×16=256 セルを全走査（1個しかサブブロックがなくても256回ループ）。また L3816 で `rpActive` を取得済みなのに L3844 で毎セル `hasActiveModelOrBlockstateOverrides()` を再呼出し。 | **中** |
| H8 | `mesher.ts` L723, 845, 962, 1117, 5972 vs `meshPack.ts` L102 | **潜在バグ候補**: `meshPack.ts` は WebGL2 primitive restart (`0xffff`) 回避のため `vertexCount > 65535` で Uint32 維持としているが、`mesher.ts` の `directPack` 判定は `<= 65536` となっており、ちょうど 65536 頂点時に `0xffff` が `Uint16Array` に入り得る（要 v7 照合）。 | **正確性** |

---

## 2. Mesher 最適化アーキテクチャ設計

全機能（Fancy/Fast Leaves、4隅 Smooth AO、4隅 Smooth Sky/Block Light、UV・回転・`uvTurn`、バイオーム色・`biomeBlendRadius` 互換、対角線フリップ、`grass_block` 側面オーバーレイ/snowy、Cover カリング、全特殊形状・RPモデル、流体）を **1px の視覚差異もなく完全維持** することを絶対条件とする。

### 2.1 セクション分割（16×16×16）と空区画・完全不透明スキップ + minY/maxY クランプ

チャンク高さ `HEIGHT = 384` を `NUM_SECTIONS = 24` 個の `16 × 16 × 16` セクション（`sec = 0..23`, `ly ∈ [sec*16, sec*16 + 15]`）に分割し、セクション単位のメタデータを光計算パスと同時に収集する。

#### セクション分類とビット状態
各セクション `s ∈ [0..23]` に対して以下を記録（合計 96 bytes、L1常駐）:
- `secNonAirCount[s]: Uint16Array(24)` — 内部 16×16×16 内の非空気セル数 (`0..4096`)
- `secOpaqueCount[s]: Uint16Array(24)` — 内部 16×16×16 内の不透明フルブロック数 (`0..4096`)
- `secFlags[s]: Uint8Array(24)` — bit0: `HAS_SUB`, bit1: `HAS_FLUID`, bit2: `HAS_TRANSPARENT_FULL`, bit3: `HAS_FANCY_LEAF`, bit4: `BORDER_ALL_OPAQUE`（18×18 パディング側壁 4面の 16層がすべて不透明）
- `secTopOpaque[s]`, `secBotOpaque[s]`: セクション最上層 (`ly=15`) / 最下層 (`ly=0`) の内部 16×16 が全不透明なら 1

#### 隣接境界の露出面漏れ防止条件（厳密定義）
空区画スキップや完全不透明スキップで1面たりとも欠落させないため、以下の厳密条件を課す:

1. **空セクション (`secNonAirCount[s] === 0`) の扱い**:
   - セクション `s` 内部からの面（+X/-X/+Z/-Z および内部 Y スライス）は 0 個なので、**D0/D2 スライスおよび内部 D1 スライス (`ly = s*16 .. s*16+14`) は完全スキップ可能**。
   - **例外（漏れ防止）**:
     - 下境界 D1 スライス `ly = s*16 - 1`（セクション `s-1` の最上層と `s` の最下層の間）は、`s > 0` かつ `s-1` が非空なら必ず処理する（`s-1` の上面が `s` の空気へ露出するため）。**ただし `s = 0` の下境界 `ly = -1`（ワールド最下面 `y = -64` の下向き面）は `mesher.ts` L2970 の `d === 1` `sliceStart >= 0` 仕様により一切出力しないため、常にスキップする。**
     - 上境界 D1 スライス `ly = s*16 + 15`（`s` の最上層と `s+1` の最下層の間）は、`s < 23` かつ `s+1` が非空なら必ず処理する（`s+1` の下面が `s` の空気へ露出するため）。
     - X/Z 外周境界（`slice = -1` と `slice = 15`）は、`s` 自身が空なので `s` 側の面は存在しない（隣接チャンク側の面は隣接チャンクが描画する）。**`s` 内部が空でも `padded` パディング外周に非空気がある場合、現行仕様上 `slice = -1` は `bValid=true` (`x=0` 側) のみ、`slice = 15` は `aValid=true` (`x=15` 側) のみ出力する**ため、自セクション内が空なら出力は厳密にゼロであり安全にスキップできる。
2. **完全不透明セクション (`secOpaqueCount[s] === 4096`) の扱い**:
   - 内部 16×16×16 の内面はすべて不透明同士で相殺されるため、**内部 D0/D2 スライス (`slice = 0..14`) および内部 D1 スライス (`ly = s*16 .. s*16+14`) は完全スキップ可能**。
   - **完全スキップ条件（外周面含む）**:
     - 水平外周 (`slice = -1, 15`): `(secFlags[s] & BORDER_ALL_OPAQUE) !== 0` のときのみスキップ。1セルでもパディング側に非不透明（空気・洞窟・透明・サブブロック）があれば、`slice = -1` または `slice = 15` のみ実行する。
     - 上下境界: 下境界 `ly = s*16 - 1` は `s === 0`（ワールド最下面は常時スキップ）または `secTopOpaque[s-1] === 1` のときのみスキップ。上境界 `ly = s*16 + 15` は `s < 23 && secBotOpaque[s+1] === 1` のときのみスキップ。
3. **実高さ範囲 (`minY / maxY`) クランプ**:
   - 下限 `minVisY`: `minNonOpqY`（パディング含む 18×18 領域で最初に `LUT_CELL_OPQ === 0` が出現する最下 `ly`）に対し、`ly < minNonOpqY - 1` の全層は上下左右すべて不透明で完全閉塞しているため、メッシュ生成下限を `meshMinY = Math.max(0, minNonOpqY - 1)` にクランプ。
   - 上限 `dimsY`: `maxNonEmptyY`（パディング含む非空最上 `ly`）に対し、`dimsY = Math.min(HEIGHT, maxY - MIN_Y, maxNonEmptyY + 2)` を維持（`+1` は最上層上面 D1 スライス用、`+2` はその上面の AO/光サンプリング用）。
   - セクション走査範囲は `secStart = meshMinY >> 4` から `secEnd = (dimsY - 1) >> 4` にクランプ。

### 2.2 露出面ビットマスク（6方向カリング一括計算）

密セクション（`MIXED` かつ `secNonAirCount[s] > SPARSE_THRESHOLD`）では、18×18×18（自セクション 16×16×16 + 6方向1ブロックパディング）のブロック属性を**1ワード=18bit（`Uint32Array` 格納）のビットマスク**へ展開し、ビットシフトで6方向の露出面を一括算出する。

#### ビットマスク配列レイアウト（セクション単位・L1常駐）
1セクション分（パディング込み 18×18×18）のワーク領域:
- `opqX[18 * 18]` (`Uint32Array(324)`): `(ly+1, z+1)` ごとの X 軸 18bit 不透明マスク（bit `x+1` = `isOpq`）
- `opqZ[18 * 18]` (`Uint32Array(324)`): `(ly+1, x+1)` ごとの Z 軸 18bit 不透明マスク（bit `z+1` = `isOpq`）
- `opqY[18 * 18]` (`Uint32Array(324)`): `(z+1, x+1)` ごとの Y 軸 18bit 不透明マスク（bit `ly+1` = `isOpq`）
- 同様に、透明フルブロックが存在するセクション（`(secFlags[s] & HAS_TRANSPARENT_FULL) !== 0`）のみ `fullX/Z/Y`（`LUT_CELL_FULL_NOGATE`）を構築。

合計サイズは `324 * 4 * 3 = 3,888 bytes`（約 3.8 KB、透明込みでも 7.7 KB）であり、L1 データキャッシュ（32〜64 KB）に完全に収まる。

#### 3軸の座標転置とスライス走査対応表（`d = 0, 1, 2`）
ビットマスクの格納順序と `emitMergedQuad` / `NO_MERGE_W, NO_MERGE_H` の対応を以下の表で厳密に固定する（**特に `d = 0` の `i/j` 軸定義に注意**）。

| 軸 `d` | 面方向 | `slice` 値域 | `i` (ビット位置 / W方向) | `j` (行方向 / H方向) | チャンク座標 `(x, ly, z)` への復元 | `biomeBlendRadius !== 2` 時の `NO_MERGE` |
| --- | --- | --- | --- | --- | --- | --- |
| **`d = 0`** | `±X` | **`-1..15`** | **`z` (`0..15`)** | **`ly_local` (`0..15`)** | `x = slice + (sign > 0 ? 1 : 0)`, `ly = s*16 + j`, `z = i` | **`NO_MERGE_W` のみ**（`i=z` 軸を抑止、`j=ly` 方向マージは許可） |
| **`d = 1`** | `±Y` | `0..383` (`s=0` の `-1` は除外) | `x` (`0..15`) | `z` (`0..15`) | `x = i`, `ly = slice + (sign > 0 ? 1 : 0)`, `z = j` | **`NO_MERGE_W` かつ `NO_MERGE_H`**（X/Z 両方向を抑止） |
| **`d = 2`** | `±Z` | **`-1..15`** | `x` (`0..15`) | `ly_local` (`0..15`) | `x = i`, `ly = s*16 + j`, `z = slice + (sign > 0 ? 1 : 0)` | **`NO_MERGE_W` のみ**（`i=x` 軸を抑止、`j=ly` 方向マージは許可） |

※ 現行 `mesher.ts` L2430, L2651-2657 では `d = 0` を `i = ly, j = z` としており本設計とは `i/j` が転置しているが、マスクおよび 2D Greedy が `i = z, j = ly_local` で閉じていれば、出力される実座標 `(x, ly, z)` とサイズ `(sizeX/Y/Z)` は完全に等価であり、かつ `opqX` の `(ly+1, z+1)` レイアウトから直接 16-bit 行 `faceRows[j]` を読み出せる。

#### 6方向カリングの一括計算式
1. **不透明フルブロックのみ（透明フルブロック無しセクション — 地下・地形の大半）**:
   - 各 18-bit ワード `m`（bit 0 = -1パディング, bit 1..16 = 内部 0..15, bit 17 = +16パディング）に対し:
     - 正方向露出面（`+d` 面、`m[i]=1` かつ `m[i+1]=0`）: `posMask = ((m & ~(m >>> 1)) >>> 1) & 0xffff`
     - 負方向露出面（`-d` 面、`m[i]=1` かつ `m[i-1]=0`）: `negMask = ((m & ~(m << 1)) >>> 1) & 0xffff`
   - これにより、**16セル分の±2方向カリングがわずか4命令（シフト・NOT・AND・マスク）で完了**し、不透明同士の内部セルは一切メモリ参照・LUT参照を行わない。
   - **重要（`slice = -1` と `slice = 15` の外周境界）**: D0/D2 の `slice = -1` では `posMask` 側（パディング `x=-1`/`z=-1` 側の `+X/+Z` 面）は隣接チャンク所有のため出力せず、`negMask` 側（自チャンク `x=0`/`z=0` 側の `-X/-Z` 面）のみ出力する。同様に `slice = 15` は `posMask` 側（`x=15`/`z=15` 側の `+X/+Z` 面）のみ出力する。
2. **透明フルブロック・Fancy Leaves・Cover 混在セクション**:
   - 不透明セルの露出面: 上記 `opq` マスクで一括算出（不透明セルは透明・サブブロックに対して必ず露出するため、`opq & ~neighborOpq` がそのまま厳密に成立）。
   - 非不透明フルブロック（ガラス・氷・葉等）の露出候補: `trMask = (full & ~opq)` の立っているビットのみを `ctz` ループで取り出し、現行と同一の `LUT_GREEDY_PAIR` + `LUT_CELL_COVER` 判定を適用する。
   - **厳密等価性の保証**:
     - 不透明フルブロック `a` に対する `LUT_GREEDY_PAIR` の結果は、相手 `b` が不透明なら `0`、それ以外（空気・透明・サブ・葉）なら必ず `+a`（`p=1`）であり、`LUT_CELL_COVER` は `LUT_CELL_OPQ[a] === 0` のときにしか効かない（L2326, L2367, L2435）。よって不透明面は 100% ビットマスクのみで確定できる。
     - 透明フルブロック（`p=2` 異種透明ペア、`p=3` Fancy Leaves 共有両面クワッド、`LUT_CELL_COVER` 抑止）は `trMask` の非ゼロビットに限定されるため、計算量を激減させつつ現行仕様とビット完全一致する。

### 2.3 Binary Greedy Meshing（厳密等価マージ設計）

セクション単位（各スライス最大 `16 × 16` = 256 セル）で実行するため、**1行が 16-bit 整数にぴったり収まる**。これにより 32-bit 整数演算（`Math.clz32` / ビットマスク AND）だけで高速に 2D 矩形マージが行える。

#### 厳密マージ等価キーの設計
見た目 1px も変わらないことを保証するため、セル `(i, j)` の露出面に対するマージキーを以下の 3 ワード（`Uint32Array(256)` × 3 = 3 KB）に正規化する:

| ワード | ビット割り当て | 保証される不変条件 |
| --- | --- | --- |
| `key0` (32-bit) | `[0..15]` `cell` (12-bit ID + 4-bit state)<br>`[16..23]` `ao0 \| (ao1<<2) \| (ao2<<4) \| (ao3<<6)` (各2bit)<br>`[24]` `SUBMERGED` フラグ<br>`[25]` `snowy` (`grass_block` 側面のみ)<br>`[26..27]` `noMergeFlags` (`NO_MERGE_W`, `NO_MERGE_H` — 第2.2節表の軸対応に従う)<br>`[28]` `hasVarTint` フラグ<br>`[29..31]` 予約/faceSign | ブロックID・状態・テクスチャ回転（`LUT_LOCAL_FACE`, `LUT_BARK`, `GLAZED_TERRACOTTA_UV_TURNS`, `LOOM_UV_TURNS`）・4隅AO・**対角線フリップ方向** (`a0+a2 > a1+a3`)・水中フラグ・雪草側面・レイヤ分類が一意に一致 |
| `key1` (32-bit) | `[0..23]` `skyK`（4隅×6bit, 0..60）<br>`[24..31]` `tintIdx`（変色ブロック時: `tintKind` 別バイオーム色パレット番号 0..255。通常は0） | 4隅 Smooth Sky Light およびバイオーム色（`tint[r,g,b]`）が完全一致 |
| `key2` (32-bit) | `[0..23]` `blkK`（4隅×6bit, 0..60） | 4隅 Smooth Block Light が完全一致 |

> **バイオーム色パレットの `tintKind` 別分離（最大 512 色対応）**: `tint` はチャンクあたり `16 × 16 × 2`（Grass 用 256 列 + Foliage 用 256 列 = 最大 512 色の別 RGB）が存在し得る（大半のチャンクは 1〜4 色）。チャンク開始時に **`tintIdGrass[256]`（値域 `0..255` + `grassPalette[256]`）** と **`tintIdFoliage[256]`（値域 `0..255` + `foliagePalette[256]`）** の 2 本の独立した 8-bit パレットへ同一 RGB 重複排除（量子化なし完全一致マップ）しておく。`key0` には既に `cell`（したがって `tintKind`: Grass か Foliage か）が含まれるため同一 `key0` 内で両種が混在することはなく、`emitMergedQuad` 内で `cell` の `tintKind` に応じて `grassPalette[tintIdx]` または `foliagePalette[tintIdx]` を引けば 100% 衝突なく元の RGB が復元でき、マージループ内の 3-float 比較は **`key1` の 1 回の整数比較に統合**される。

#### Binary Greedy アルゴリズム（1スライス 16×16・方向別）
1. 露出面ビットマスク（正方向 `faceRowsPos[16]` と負方向 `faceRowsNeg[16]`、各 16-bit）を取得。全行 0 なら即リターン。
2. 各非ゼロ行 `j` の非ゼロビット `i` についてのみ `computeCellAoKeyFast` を実行し、`key0/key1/key2` を埋める（現行と異なり、露出面ビットが立っているセルにしか触らない）。
3. **ビットマスク駆動の 2D 矩形マージ**:
   ```ts
   for (let j = 0; j < 16; j++) {
     let rowBits = faceRows[j];
     while (rowBits !== 0) {
       const lsb = rowBits & -rowBits;
       const i = 31 - Math.clz32(lsb); // 最初の露出ビット (ctz)
       const base = (j << 4) | i;
       const k0 = key0[base], k1 = key1[base], k2 = key2[base];

       // 1) 幅 w の拡張: 隣接ビット連続長をビット演算で上限算出
       const shifted = rowBits >>> i;
       // (~shifted) の最下位1ビット位置 = 連続する1ビットの長さ (maxW)
       const maxW = (k0 & NO_MERGE_W) ? 1 : (31 - Math.clz32((~shifted) & -(~shifted)));
       let w = 1;
       while (w < maxW) {
         const idx = base + w;
         if (key0[idx] !== k0 || key1[idx] !== k1 || key2[idx] !== k2) break;
         w++;
       }
       const runMask = ((1 << w) - 1) << i;

       // 2) 高さ h の拡張: まず (faceRows[j+h] & runMask) === runMask でビット一括フィルタ
       let h = 1;
       if ((k0 & NO_MERGE_H) === 0) {
         outer: for (; j + h < 16; h++) {
           if ((faceRows[j + h] & runMask) !== runMask) break;
           const rowBase = ((j + h) << 4) | i;
           for (let dx = 0; dx < w; dx++) {
             const idx = rowBase + dx;
             if (key0[idx] !== k0 || key1[idx] !== k1 || key2[idx] !== k2) break outer;
           }
         }
       }

       // 3) 確定した矩形のビットを一括クリア（セル単位の mask[row+dx]=0 ループを廃止）
       for (let dy = 0; dy < h; dy++) faceRows[j + dy] &= ~runMask;
       rowBits &= ~runMask;

       // 4) クワッド出力（A-1 圧縮Quadシンクまたは直接PackedMeshBufへ出力）
       emitMergedQuad(...);
     }
   }
   ```
4. **D0 / D2 での Y 軸 16 ブロック境界跨ぎについて**:
   - セクション単位（16×16）に区切ることで、Y 方向の最大マージ高さは 16 に制限される。
   - **メリット**: (a) 1行が 16-bit に収まりビット演算が最短化、(b) L1 キャッシュ完全常駐、(c) A-5（16×16×16 セクション部分再生成）と構造が 1:1 一致、(d) 大きな崖でも UV 精度劣化やフラスタムカリング粗大化を防止。
   - もし A/B 計測で 16 境界分割による quad 数増加が +3% を超える地形（高い平坦な崖など）があれば、D0/D2 のみ連続する 2 セクション（32-bit ワード）マージを検討するオプションを残す（ただし A-5 のセクション独立性を優先し、基本は 16×16 完結とする）。

### 2.4 AO / 光 / ブロック属性のフラット LUT 化とキャッシュ局所性改善

1. **16-bit セル属性 LUT の統合（64KB × 11本 = 704 KB → コア 128 KB + アクティブ葉 LUT 64 KB = 192 KB）**:
   - 現行は `LUT_CELL_OPQ`, `LUT_CELL_AO`, `LUT_CELL_OPQ_AO`, `LUT_CELL_FULL_NOGATE`, `LUT_CELL_SUB`, `LUT_CELL_WATERLOGGED`, `LUT_CELL_FLUID_OR_WL`, `LUT_CELL_LIGHT_FLAGS`, `LUT_CELL_GREEDY_FANCY`, `LUT_CELL_GREEDY_FAST`, `LUT_CELL_COVER` の計 11 本（704 KB）が分散配置され、L1/L2 キャッシュのウェイ競合を起こす。
   - 現行 `r15-mob-safe` の `activeGreedyLut = activeFancyLeaves ? LUT_CELL_GREEDY_FANCY : LUT_CELL_GREEDY_FAST` はチャンク開始時のポインタ切替のみでループ内分岐をゼロに抑えているため、**`LUT_CELL_CORE`（9 本統合, 128 KB）と `LUT_CELL_GREEDY_FANCY` / `LUT_CELL_GREEDY_FAST`（各 64 KB、チャンク実行時は片方のみ 64 KB がアクティブ）を分離保持する折衷案**を採用する（`LUT_CELL_COVER` も `hasCover` フラグ時のみ参照）。
   - `LUT_CELL_CORE = new Uint16Array(65536)`（128 KB）のビットレイアウト:
     - `bit 0`: `opq`
     - `bit 1`: `fullNoGate`
     - `bit 2`: `transparent`
     - `bit 3`: `isLeaf`
     - `bit 4`: `aoOcc`
     - `bit 5..6`: `subKind` (0=none, 1=sub, 2=berOnly)
     - `bit 7`: `waterlogged`
     - `bit 8`: `fluidOrWl`
     - `bit 9`: `lightOpq` (incl. `tinted_glass`)
     - `bit 10`: `lightDampen`
     - `bit 11`: `hasEmit`
     - `bit 12..13`: `renderLayer` (0=solid, 1=cutout, 2=translucent)
     - `bit 14`: `isVarTint`
     - `bit 15`: `hasCover`（立っている場合のみ補助配列 `LUT_CELL_COVER[cell]` を参照）
   - 1回のロードで全基本判定が完了し、アクティブなキャッシュフットプリントを **704 KB → 192 KB（約 1/3.7）** に圧縮しつつ、Fancy/Fast Leaves 切替での内ループ分岐増もゼロに抑える。

2. **AO 計算の 8-bit ビットマスク LUT 化**:
   - 面の周囲 8 近傍の `aoOcc` を 8-bit 整数 `occ8 = (oU0) | (oU1<<1) | (oV0<<2) | (oV1<<3) | (o00<<4) | (o10<<5) | (o11<<6) | (o01<<7)` にパックし、`LUT_AO_4CORNER = new Uint16Array(256)`（わずか 512 bytes）で 4隅 AO（8-bit）と対角線フリップ（1-bit）を一発取得。条件分岐 4 個を完全消去。

3. **`computeLights` の層優先（Y→Z→X）走査化**:
   - `computeLightsWide`（L1446-1526）と同様に、`colState = new Uint8Array(324)` を用いて `ly = maxLocalY..0` を外側、`z = 0..17, x = 0..17` を内側（+1 連続ストライド）で走査する。
   - 同時にセクションメタデータ（`secNonAirCount`, `secOpaqueCount`, `secFlags`）を同じ単一パスで収集し、追走査ゼロでセクション分類を完了する。

4. **`crossOffset` の `BigInt` 排除**:
   - `mesher.ts` L111-121 の `Mth.getSeed(wx, 0, wz)` は 64-bit 符号付き整数演算だが、`Math.imul` による 32-bit 上位/下位ペア演算（2×32-bit 乗算・加算）に置換することで、Java 1.21.1 と 100% ビット同一の結果を **ゼロアロケーション** で計算できる。

### 2.5 疎密経路の分離（Sparse vs Dense Path）

セクション `s` ごとに `nonAir = secNonAirCount[s]` に基づいて経路を自動分岐する:

| セクション分類 | 条件 | 実行経路 | 期待コスト |
| --- | --- | --- | --- |
| **Skip** | `nonAir === 0`（境界除く）または `secOpaqueCount === 4096 && 完全閉塞` | 処理スキップ | 0 |
| **Sparse（疎）** | `0 < nonAir <= 64` かつ `secOpaqueCount < 48`（空中構造物、木の上端、浮遊島、単発松明等） | セクション内非空気セルのリスト（または Y 層 16-bit ビットマスク）を直接走査し、該当セルの 6 近傍のみ露出判定して出力（16×16×3軸 = 48 スライス分のビットマスク構築を回避） | O(`nonAir`) |
| **Dense（密）** | 上記以外（地形表面、洞窟、森林、建築物） | 6方向一括ビットマスクカリング + セクション単位 Binary Greedy Meshing | O(露出面数 + ワード数) |

※ 疎密閾値（初期値 `nonAir <= 64`）は A/B ベンチマークで実測チューニングする。また `meshSubBlocks` も `secSubMask[24 * 16]`（16-bit × 16行のビットマスク）を光パスで立てておき、サブブロックが存在するセルだけに `ctz` ジャンプすることで 256 セル全走査を廃止する。

### 2.6 一時メモリ（スクラッチ TypedArray プール）再利用と GC 削減

1. **Worker 単位スクラッチプール (`MesherScratchPool`)**:
   - モジュールグローバル配列を構造体 `MesherScratchPool` に集約し、Worker スレッドごとに1インスタンスを永続再利用。
   - セクション単位化により、Greedy 用スクラッチは `HEIGHT * 16`（6,144要素×6本 ≒ 144 KB）から **`16 * 16`（256要素×3本 + ビットマスク ≒ 12 KB）** へ縮小。
2. **全4レイヤ（`solid`, `cutout`, `translucent`, `water`）での `directPack` 統一と同期保証**:
   - `reusableCutout` と `reusableTranslucent` でも `directPack = true` を有効化する。
   - 現行 `mesher.ts` L5972-5974 は `reusableOut.directV / directI` のみ同期しており、また `grass_block_side_overlay`（L2895-2934）が `directPack` 非対応で `layerBufs[1]` (`reusableCutout`) へ書くと `directV = 0` のまま取り残され、`meshSubBlocks` 以降の `directPack` 破綻や `packToPacked()` 末尾処理の `vc > dv` 破損（L1095-1109）を引き起こす。
   - 対策: (a) `grass_block_side_overlay` の `directPack` 直接書き込みパスを実装し、(b) `meshGreedy` 完了直後（`meshSubBlocks` / `packToPacked` 実行前）に **`solid` / `cutout` / `translucent` の全3レイヤで `directV = vCount`, `directI = iCount` を一括同期・不変条件アサート (`directV === vCount && directI === iCount`)** する。
   - `vertexCount <= 65535`（`0xffff` 予約厳守）の境界条件を `MeshBuf` と `meshPack.ts` で統一（H8 の潜在バグも同時解消）。
3. **`chunk.worker.ts` の `meshChunkPacked` 統一とコピー削減**:
   - `src/game/chunk.worker.ts` での `meshChunk()` + `packMesh()` 二重確保を廃止し、`chunkJob.ts` や `src/world/chunk.worker.ts` と同じく `meshChunkPacked()` 呼び出しへ統一する。
   - `paddedSnap = generated.padded.slice()`（248 KB 毎チャンク確保）を、Worker 再利用バッファへのコピーまたは `fluidBorder` の in-place パッチ/リストア（すでに `mesher.ts` L5780-5821 に実装済み）活用で排除。
4. **`MeshBuf` 高水位ヒステリシス制御**:
   - 異常に頂点数が多いチャンク（大規模建築等）で `capV` が 65536 超に拡張された後、通常チャンクが連続（例: 32 チャンク連続で `vCount < capV / 4`）した場合のみ初期容量（solid: 16384, cutout: 8192, water/translucent: 4096）へ縮小し、Worker ヒープの恒常的肥大を防ぐ。

---

## 3. WASM SIMD（128-bit `v128`）比較設計

### 3.1 導入対象カーネルと非対象領域の切り分け

WASM 128-bit SIMD（`wasm_simd128.h` / Rust `core::arch::wasm32` または C++ Clang `--target=wasm32 -msimd128 -O3`）は、**データ並列性が高く分岐が少ない連続メモリアクセス処理**にのみ適用する。

| カーネル | WASM SIMD 導入候補 | 期待される SIMD 演算内容 | JS↔WASM 境界コスト評価 |
| --- | :---: | --- | --- |
| **K1: 光パック & 層メタデータ収集** | **候補（中）** | `i8x16` で 16 セル分の `(sky << 4) \| blk` を1命令で並列パック。`v128.any_true` で空層/全不透明層を16セル一括判定。 | `lightSky/Blk` が WASM 側線形メモリに常駐していればコピー不要。JS 側だけならコピー損で不可。 |
| **K2: セクション 6方向ビットマスク構築 & カリング** | **最有力候補（高）** | `u16x8` ロード + `LUT_CELL_CORE` 変換（または 8 セル並列マスク抽出）→ `i16x8.bitmask` で 16-bit 行ビットマスクを一気に生成。さらに 6 方向シフトカリング。 | 1 チャンク（`dimsY` 層分、典型 100〜160 層 = 64〜103 KB）の `padded` を1回一括コピーするだけで全 24 セクションを処理可能。 |
| **K3: 頂点属性パッキング（`meshPack` 相当）** | **候補（高）** | `f32x4` × 4 → `i32x4`（`* 65535 + 0.5`）→ `u16x8.narrow_i32x4` で 8 要素同時 `Uint16` 量子化、`i8x16` で 16 要素同時法線量子化＋範囲チェック（`f32x4.ge/le` + `v128.all_true`）。 | **注意**: `directPack` が全 4 レイヤに効く場合、2パス目の `meshPack` 自体が消滅するため、K3 の出番は「非 directPack フォールバック」または「WASM 内で Greedy 出力まで完結する場合」に限られる。 |
| **K4: Binary Greedy + AO/光サンプリング一括カーネル** | **最有力候補（高）** | K1 + K2 + Binary Greedy + `directPack` 出力までを **1回の WASM 呼び出し** で完結させ、境界越えをチャンクあたり 1 回に抑える。 | 入力: `padded` (64〜248KB) + `tint` (6KB) の1回コピー。出力: WASM 線形メモリ上の packed バッファから `.slice()` 1回（Transferable 化は JS 版でも `.slice()` が必要なため追加コピーなし）。 |
| **非対象**: `meshSubBlocks`, `meshFluids`, RP オーバーライド | **対象外（JS 維持）** | ブロック種別ごとの複雑な分岐、`Map`/`Set`、文字列・JSONモデル参照が多く、SIMD 適性ゼロかつ保守コスト激増。 | — |

### 3.2 同条件 A/B 実測プロトコル

JS 最適化版（第2節）と WASM SIMD 版（K2+K4 一括カーネル）を**完全に同一条件**で実測比較する。

1. **計測範囲（End-to-End 厳守）**:
   - 開始時刻: `meshChunkPacked` 呼び出し直前（WASM への `padded` / `tint` コピー開始を含む）
   - 終了時刻: Transferable 可能な `PackedMesh` 4レイヤ（または A-1 20B/quad バッファ）返却完了（WASM 線形メモリからの `.slice()` コピー完了を含む）
   - ※ WASM カーネル内部だけのマイクロベンチマークは参考値に留め、**合否判定には必ずコピー・境界コスト込みの End-to-End 値を使用**する。
2. **比較構成（3-way 比較）**:
   - **Baseline (A0)**: v7 現行版（未改変）
   - **JS Optimized (A1)**: 第2節の全最適化を Pure TypeScript/JS で実装した版
   - **WASM SIMD (A2)**: A1 のうち K1+K2+K4（光計算・ビットマスク・Binary Greedy・`directPack`）を WASM SIMD に置き換えた版（`meshSubBlocks` と `meshFluids` は A1 と共通）
3. **実行環境マトリクス**:
   - Desktop Chrome (V8 + WASM SIMD)
   - Desktop Firefox (SpiderMonkey + WASM SIMD)
   - Desktop/Mobile Safari (JavaScriptCore + WASM SIMD)
   - 非 SIMD 環境フォールバック確認（`WebAssembly.validate` で SIMD 検出失敗時に A1 へ無停止フォールバック）

### 3.3 WASM SIMD 採択 / 棄却ゲート基準

以下の**すべての条件を同時に満たした場合のみ** WASM SIMD（A2）を採択する。1つでも満たさない場合は **WASM SIMD を棄却し、JS 最適化版（A1）を正式採用**する。

| ゲート項目 | 採択必須基準 | 棄却トリガ |
| --- | --- | --- |
| **G1: 純利益（End-to-End CPU時間）** | A2 が A1 比で **p50 >= 15% 短縮 かつ p95 >= 15% 短縮**（全シナリオ加重平均、かつ密林・洞窟シナリオ単体でも >= 15% 短縮） | 純利益 < 15%、または空主体/疎チャンクで A1 より遅延（コピー負け） |
| **G2: クロスブラウザ安定性** | Chrome / Firefox / Safari の全3エンジンで A2 <= A1（リグレッション 0%） | いずれかの主要ブラウザで p95 が A1 より悪化 |
| **G3: 厳密等価性** | 第4.1節の全テストケースで A0 / A1 / A2 の 1×1 単位面カバレッジ・属性が **100% 完全一致** | 1頂点・1属性でも差異あり |
| **G4: メモリ・バンドル予算** | WASM バイナリ gzip 後 **<= 30 KB**、初回コンパイル時間 **<= 15 ms**。<br>Worker あたり WASM 線形メモリ上限: **A-1 20B/quad 出力前提で `<= 4 MB`**（入力+ライト+LUT 約 1.78 MB + 16,384 quads × 20B = 320 KB で収容可能）。**レガシー `PackedMesh` (160B/quad) 出力時は `8〜16 MB`（高水位ヒステリシス制御付き）**を上限とする。 | 予算超過（またはレガシー出力時に 4 MB 固定で OOM/再確保多発） |
| **G5: ビルド再現性・保守性** | CI で決定論的ビルド可能、かつ v7 側のブロック属性変更時に自動同期（LUT を JS から渡す設計でハードコード禁止） | LUT ハードコードによる乖離リスクあり |

---

## 4. 厳密等価性検証 & A/B ベンチマーク計画

### 4.1 厳密等価性検証（1px も変えない保証）

#### 検証コーパス（決定論的シード + 合成テストチャンク）
1. **バイオーム・地形網羅（12種以上）**:
   - Plains（草花・`crossOffset`）, Forest / Dark Forest（Fancy Leaves 密集・木陰 Smooth Light）, Birch / Spruce Forest（定数 tint 葉）, Swamp（バイオーム水色・ツタ）, Desert, Snowy Plains（`grass_block` snowy 側面・雪層 `LUT_CELL_COVER`）, Badlands, Ocean / River（水・海草・コンブ・`fluidBorder`）, Deep Dark / Dripstone Cave（暗闇・ブロック光・`multiface` スカルクヴェイン）, Nether（溶岩・発光体）, End（空主体・`end_gateway`）。
2. **建築・特殊形状テストチャンク（合成）**:
   - 全種の階段・ハーフブロック（上下・ダブルスラブ不透明化）・雪層 1..8・カーペット・フェンス・壁・ガラス板・ドア（左右ヒンジ）・トラップドア・waterlogged ブロック・`copper_bulb` (lit/unlit)・`sculk_catalyst` (bloom)・`glazed_terracotta` (全4向き × 6面 `uvTurn`)・`loom`・原木 (`LUT_BARK` 全3軸)・`ice`/`stained_glass`/`slime_block`/`honey_block`（異種透明ペア `p=2`）・`sunflower`/`tall_grass`・`fire`/`soul_fire`・`vine`。
3. **設定バリアント**:
   - `fancyLeaves = true` vs `false`
   - `biomeBlendRadius = 0, 2, 5`（`!== 2` 時の XZ マージ抑止確認、および `applyBiomeBlendTintPacked()` 接続確認）
   - `lightRing` あり（`computeLightsWide`）vs なし（`computeLights`）
   - `hasActiveModelOrBlockstateOverrides() = true`（RP オーバーライド時）
   - 頂点数境界（65,532 / 65,535 / 65,536 / 65,540 頂点での `Uint16`/`Uint32` 切替）

#### 3段階等価性検証メソッド
1. **Level 1: 単位面展開（Unit-Face Canonical Decomposition）完全一致検証（最重要）**
   - A0（現行）と A1/A2（最適化版）が出力した各レイヤ（`solid`, `cutout`, `translucent`, `water`）の `PackedMesh`（または A-1 20B/quad デコード結果）をデコードし、すべてのマージ済みクワッド（幅 `w` × 高さ `h`）を `w × h` 個の 1×1 単位面に分解する。
   - 各単位面について `(x, y, z, normal, tile, uv_corner_0..3_mod1, color_0..3, light_0..3, wind, flip_diag)` を正規化キー化し、A0 と A1/A2 の多重集合（Multiset）が **100% 一致** することを確認（数値許容誤差: 量子化済み `Uint16`/`Int8` は **完全一致 (diff = 0)**、Float32 `position`/`uv` は `<= 1e-6`）。
   - ※ 対角線フリップ方向は、1×1 単位面内での 4 隅 AO/光がマージ条件により一様（全単位面で同一 4 隅値）であることも同時にアサートする。
2. **Level 2: 境界・メタデータ一致検証**
   - `hasSolid / hasCutout / hasWater / hasTranslucent`、`minY / maxY`（`Math.fround` 一致）、チャンク境界（`x=0, 15`, `z=0, 15`）およびセクション境界（`ly = 16k - 1, 16k`、`s = 0` の `ly = -1` 非出力含む）での露出面数完全一致。
3. **Level 3: WebGL2 レンダリング視覚差分検証**
   - 代表 8 シーン（平原・密林 Fancy/Fast・雪原・洞窟・海洋・建築・Glazed Terracotta 回転・透明ガラス越し）を固定カメラでレンダリングし、A0 vs A1/A2 のピクセル差分 **max channel diff = 0 (SSIM = 1.0000)** を確認。

### 4.2 A/B ベンチマーク計画

#### ベンチマークシナリオ（各シナリオ 64 チャンク固定シードセット）
1. **S1: 空中・End（疎・空主体）** — 空区画スキップ & 疎経路の効果測定
2. **S2: 平原（標準地形 + 草花）** — `crossOffset` BigInt 排除 + 標準 Greedy 測定
3. **S3: 密林・Dark Forest（Fancy Leaves = true）** — `cutout` `directPack` + 葉ビットマスク + 4隅 AO/光測定
4. **S4: 地下洞窟・Deep Dark（密・複雑露出面）** — 6方向ビットマスクカリング + Binary Greedy の最大効果測定
5. **S5: 海洋・河川（流体 + 境界）** — 流体パス含む総合コスト測定
6. **S6: 大規模建築（サブブロック + 異種透明 + 回転ブロック）** — 最悪ケース・フォールバック耐性測定

#### 計測メトリクスと手順
- **ウォームアップ**: 各構成で 32 チャンクを計測除外で実行（V8 TurboFan JIT 最適化完了および `MeshBuf` 初期確保を安定化）。
- **本計測**: 各シナリオ 64 チャンク × 5 ラウンド = 320 サンプル/シナリオ。A0 → A1 → A2 → A2 → A1 → A0 の対称順（ABBA 順序）でサーマルスロットリング偏りを除去。
- **収集指標**:
  - **CPU 時間（ms）**: `total`, `lights`, `greedy`, `subBlocks`, `fluids`, `pack` の **p50 / p95 / p99 / mean**
  - **ジオメトリ効率**: レイヤ別出力 **quad 数**、頂点数、インデックス数、Transferable 総バイト数（`packedTransfers` 合計）
  - **Worker ヒープ & GC**: 320 チャンク連続実行前後の `performance.memory.usedJSHeapSize`（Chrome `--enable-precise-memory-info`）、DevTools Trace / Node `--trace-gc` による **Minor GC 回数・Major GC 回数・累計 GC 停止時間（ms）・総アロケーション量（MB）**

#### 目標KPI（A1: JS 最適化版 vs A0: 現行版）
- `meshChunkPacked` 総合 CPU 時間: **p50 30〜50% 削減、p95 35〜55% 削減**
- `meshGreedy` 単体 CPU 時間: **p50 50% 以上削減**
- Worker 内チャンクあたり一時アロケーション量: **70% 以上削減**（定常状態での Minor GC 頻度大幅低下）
- 出力 quad 数: 16×16 セクション境界分割による増加を **全シナリオ平均 +2% 以内** に抑制（許容超過時は 32-bit 2セクション連結を適用）

---

## 5. 担当境界・他担当（A-1, A-5）とのインタフェース契約・v7 再照合項目

### 5.1 担当ファイル境界

| ファイル | A-4 の責務 | 他担当との境界 |
| --- | --- | --- |
| `src/world/mesher.ts` | 光計算最適化、セクション分類・スキップ、6方向ビットマスク、Binary Greedy、フラット LUT、`crossOffset` 最適化、全レイヤ `directPack` | 出力フォーマットの最終エンコードは A-1 契約（`QuadSink`）に従う。セクション部分実行の呼び出しは A-5 契約に従う。 |
| `src/world/meshPack.ts` / `meshPacking.ts` | `directPack` 非適用時の高速パッキング（および WASM SIMD 候補 K3 検証）、`65535` 頂点境界整合 | A-1 が圧縮 Quad フォーマットを導入する場合、レガシー `PackedMesh` 互換アダプタとして維持。 |
| `src/game/chunk.worker.ts` / `src/world/chunk.worker.ts` | `meshChunkPacked` 呼び出しへの統一、スクラッチ再利用・コピー削減 | Worker スケジューリング・キャンセル制御・セクション単位メッセージ配送プロトコルは A-5 と協調。 |

### 5.2 A-1（圧縮 Quad / 頂点レイアウト最適化）とのインタフェース契約

A-4 の Binary Greedy が生成するマージ済みクワッドを、Float32 展開を一切経由せずに A-1 の 20B 圧縮 Quad バッファへ直接書き込めるよう、以下のシンク契約を定義する:

```ts
export interface GreedyQuadEmitParams {
  layer: 0 | 1 | 2;        // 0=solid, 1=cutout, 2=translucent
  axis: 0 | 1 | 2;         // 0=X, 1=Y, 2=Z
  sign: 1 | -1;            // 面法線符号
  /**
   * 軸座標:
   * - D0 (axis=0, ±X) / D2 (axis=2, ±Z): -1..15 (slice=-1 は -X/-Z 外周面用。A-1 の x/z=0..16 へは x/z = slice + (sign > 0 ? 1 : 0) で変換)
   * - D1 (axis=1, ±Y): 0..383 (s=0 の ly=-1 は常時スキップ)
   */
  slice: number;
  u0: number; v0: number;  // 開始セル座標 (D0: u=z, v=ly; D1: u=x, v=z; D2: u=x, v=ly)
  w: number; h: number;    // マージ幅・高さ (1..16)
  tile: number;            // アトラスタイルID (uint16, 20B圧縮時は 0..16383)
  ao4: number;             // 8-bit: ao0 | (ao1<<2) | (ao2<<4) | (ao3<<6)
  flipDiag: 0 | 1;         // (a0 + a2 > a1 + a3) ? 1 : 0
  sky4: number;            // 24-bit: 4隅 sky sum (各 0..60)
  blk4: number;            // 24-bit: 4隅 block sum (各 0..60)
  tintRgb: number;         // RGB888 (tintKind 別パレットから復元した色。無変色時は 0xffffff)
  /**
   * 3-bit windCode (A-1 §2.2 準拠):
   * 0=none(0.0), 1=leaves(0.13), 2=submerged(0.5), 3=emissive(1.0), 4=cross(0.7), 5=portal(0.75)
   */
  windCode: 0 | 1 | 2 | 3 | 4 | 5;
  /**
   * 3-bit D4 対称群インデックス (0..7, A-1 準拠):
   * encodeUvModeD4(d, sign, logAxis, rotUv, uvTurn) で事前畳み込み済み。
   * ※ d=1 (±Y) の logAxis 3値 (0, 1=q90, 2=b180) も 0..7 へ完全射影する。
   */
  uvMode: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  seamEnable: 0 | 1;       // meshSkirtsPacked / 境界シーム有効化フラグ
  /**
   * 20B 圧縮 Quad フォールバック通知:
   * cOver (r > 1 || g > 1 || b > 1 の過飽和色) または tile >= 16384 の場合 true。
   * true の場合、シンクは該当チャンク（または該当クワッド群）をレガシー PackedMesh 経路へフォールバックする。
   */
  requiresLegacyFallback?: boolean;
}
```

- **契約ルール**:
  1. **外周境界 `-X`/`-Z` と座標変換**: D0/D2 は `mesher.ts` L2970 準拠で `slice ∈ [-1..15]` を走査する。シンク（または A-1 アダプタ）は `x/z = slice + (sign > 0 ? 1 : 0)` により A-1 のローカル座標 `0..16` へ変換し、`slice = -1, sign = -1` の外周 `-X`/`-Z` 面を確実に保持する。
  2. **`uvMode` D4 統一**: `mesher.ts` L2748-2798 の `d = 1` 原木 3 状態（`logAxis = 0, 1, 2`）および `rotUv` / `uvTurn` は、すべて `encodeUvModeD4(d, sign, logAxis, rotUv, uvTurn)` で 3-bit $D_4$（`0..7`）に事前畳み込みして渡す。
  3. **`grass_block_side_overlay` の 2 回出力**: 非雪状態の `grass_block` 側面は、`emitMergedQuad` が同一矩形に対してシンクを**2回**呼び出す（1回目: `layer: 0` 本体、`tintRgb: 0xffffff` / 2回目: `layer: 1` `overlayTile`、バイオーム `tintRgb` 適用）。
  4. **`cOver` / `tile >= 16384` フォールバック**: `r > 1 || g > 1 || b > 1` または `tile >= 16384` を検出した場合は `requiresLegacyFallback = true` をシンクへ通知し、A-1 20B バッファでの値潰れを防止する。
  5. **`applyBiomeBlendTint` (`biomeBlendRadius !== 2`) 接続仕様**: `engine.ts` L8055-8056 の `applyBiomeBlendTint` は旧 `pos`/`col` Float32 配列を参照するため A-1 20B バッファでは動作しない。`biomeBlendRadius !== 2` 時は **(a) Worker 側でブレンド済み `tint` を直接生成する**か、**(b) A-1 側の `applyBiomeBlendTintPacked()` により 20B 圧縮バッファ内の `w2/w3/w4` RGB をインプレース更新する**（A-1 §2.6 #3 契約準拠）。
  6. 特殊形状（`meshSubBlocks` の任意傾斜面・`sunflowerHead`・`spore_blossom` 等）および流体（`meshFluids` の可変コーナー高さ）は軸平行整数クワッドではないため、A-1 の「汎用非軸平行メッシュ」または現行 `PackedMesh` 経路で出力する境界を明確に保つ。

### 5.3 A-5（16×16×16 セクション部分再生成）とのインタフェース契約

A-4 がセクション単位（16×16×16）に内部構造を整理することで、A-5 のダーティセクション部分再生成と自然に接続できる:

```ts
export interface SectionMeshRequest {
  padded: Uint16Array;          // 18x18xHEIGHT チャンクデータ
  maxY: number;
  tiles: number[][];
  tint?: Float32Array;
  waterColor?: (lx: number, lz: number) => number;
  extras?: MeshExtras;
  /** 24-bit マスク (bit s = セクション s を再生成対象)。省略時は全アクティブセクション。 */
  dirtySectionMask?: number;
  /** 前回計算済みのチャンクライト配列を再利用する場合に供給（ライト変更なし編集時）。 */
  cachedLightPacked?: Uint8Array;
}

export interface SectionMeshResult {
  /** dirtySectionMask 指定時は該当セクションごとのメッシュマップ（未指定時はチャンク統合）。 */
  sections?: Map<number, { solid: PackedMesh; cutout: PackedMesh; water: PackedMesh; translucent: PackedMesh }>;
  chunk?: PackedChunkMeshes;
  lightPacked: Uint8Array;
  dirtyBoundaryFlags: number;   // 隣接セクション再生成が必要になった場合の境界ビット
}
```

- **境界整合ルール（A-5 連携）**:
  - セクション `s` のみを再生成する場合、セクション間の境界面は「各セクションの D1 スライス `ly = s*16 .. s*16+15`（セクション `s` の上面および `s+1` 下面との境界）をセクション `s` が担当する」と定義すれば、**セクション間の面重複・面欠落が一切発生しない**。
  - **例外（`s = 0` 下境界）**: `s = 0` の下境界 `ly = -1`（ワールド最下面 `y = -64`）は出力対象外（常時スキップ）とし、`s > 0` の下面露出面（`ly = s*16 - 1` で上側 `s` が露出）は下位セクション `s - 1` の D1 上境界で処理する。
  - `s` の最上層（`ly = s*16+15`）の不透明度や発光値が変化した場合、`s+1` との境界光・境界露出面に影響するため、`s` だけでなく影響を受けた隣接セクション `s±1` も A-5 の `dirtySectionMask` に含める。

### 5.4 v7 取得後の再照合チェックリスト（実装着手前・必須）

`minecraft-web-r15-reviewed-v7-verified-source.zip` (SHA256 `f935cc46...`) を取得したら、以下の全項目を実コードと照合し、差分があれば本設計書の行番号・条件式・インタフェースを更新してから実装に着手する:

| # | 再照合対象 | 確認すべき具体項目 |
| --- | --- | --- |
| C1 | `mesher.ts` 全体差分 | `r15-mob-safe` との diff 取得。新規ブロック種・新規 `subKind`・`LUT_CELL_*` 定義変更の有無。 |
| C2 | `src/game/chunk.worker.ts` vs `src/world/chunk.worker.ts` | `engine.ts` が実際に起動している Worker エントリポイントの特定、および `meshChunk()` vs `meshChunkPacked()` の呼び出し状況・`padded.slice()` の有無確認。 |
| C3 | `directPack` と `65535` 頂点境界 (H8) | v7 の `mesher.ts` L723, 845, 962, 1117 相当の `<= 65536` 判定が修正済みか未修正か確認。さらに `reusableCutout` / `reusableTranslucent` の `directV === vCount && directI === iCount` 同期を追加。 |
| C4 | `computeLights` / `computeLightsWide` | v7 で標準 `computeLights` がすでに Y→Z→X 走査化されているか確認。 |
| C5 | `biomeBlendRadius` / `applyBiomeBlendTintPacked` | `engine.ts` の `applyBiomeBlendTint` 呼び出し条件と、`biomeBlendRadius !== 2` 時の A-1 `applyBiomeBlendTintPacked()` 接続確認。 |
| C6 | A-1 / A-5 実設計書との最終照合 | A-1 の `GreedyQuadEmitParams`（`slice`, 3-bit $D_4$ `uvMode`, `windCode`, `seamEnable`, `cOver`/`tile>=16384` フォールバック）と A-5 の `dirtySectionMask` / `SectionMeshResult` 型の最終版との突合。 |
