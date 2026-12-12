# 担当A-1: 圧縮Quad・整数座標・GPU復元 設計書・検証計画（Rev.2: Round 1 レビュー統合版）

- **作成日**: 2026-12-11（Rev.2 改訂: Round 1 監査 `review_r1_a3_on_a1.md` / `review_r1_a4_on_a2.md` 統合）
- **対象基準**: `minecraft-web-r15-reviewed-v7-verified-source.zip` (SHA-256: `f935cc46...`) — **本環境未取得のため実コード変更・パッチ作成は未実施**
- **構造リファレンス**: `/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/`（先行別版 `r15-mob-safe`、読み取り専用参照）
- **重要注記**: 本設計書に記載するすべてのファイル構成・シンボル名・行番号・バイト数算出は、先行別版 (`r15-mob-safe`) の実コードに基づく参照値である。**v7 実物アーカイブ取得後に、第6章の再照合チェックリストに従って全項目を再照合してから実装・A/B 検証に着手すること。**

---

## 1. 現行パイプラインの実コード解析（先行別版 `r15-mob-safe` 参照・v7再照合必須）

### 1.1 調査対象ファイル一覧（先行別版）
| ファイル（`ref_readonly_r15_mob_safe/source/` 配下） | 総行数 | 役割 |
| --- | ---: | --- |
| `src/world/meshPack.ts` | 265 | `PackedMesh` 型定義、Float32/Uint32 → Int8/Uint16 パック関数、`packedTransfers` |
| `src/world/meshPacking.ts` | 27 | `compactIndices()`（`vCount <= 65535` 時に `Uint32Array` → `Uint16Array` 圧縮） |
| `src/world/mesher.ts` | 6,120 | `MeshBuf`、ライティング、Greedy Meshing (`emitGreedySlice`)、特殊形状 (`meshSubBlocks`)、液体 (`meshFluids`)、`meshChunkPacked`、`sortTranslucentQuads` |
| `src/world/chunk.worker.ts` / `src/world/chunkJob.ts` | 57 / 1,103 | Worker 内での `meshChunkPacked` / `meshSkirtsPacked` 実行および Transferable `postMessage` |
| `src/render/environment.ts` | 2,342 | チャンク用シェーダ本体 (`this.material`, `this.solidMaterial`, `this.depthMaterial`, `this.solidDepthMaterial`, `this.water`)、`registerClonedMaterial` (L544-552) |
| `src/game/engine.ts` | 32,831 | Worker 応答受領 (`receive`)、バイオーム後処理、チャンクマウント (`mountChunk`)、`BufferGeometry` 構築 (`geometry`)、カリング (`cullChunks`)、破棄 (`disposeChunk`)、コンテキスト復元 (`_onWebglContextRestored`) |

> **注**: `package.json`（先行別版）は `three: ^0.187.0`、`typescript: 5.9.3`、`vite: 7.3.2`。`src/world/terrain.ts:78-79` より `HEIGHT = 384`, `MIN_Y = -64`（ローカル Y 範囲 `0..384`）。

### 1.2 1頂点・1Quadあたりのバイト数と属性構成

#### (A) 非圧縮 `MeshData`（`mesher.ts:31-40`, `MeshBuf.pack()` `mesher.ts:1060-1083`）
| 属性 | TypedArray 型 | 成分数 | バイト/頂点 | バイト/Quad (4頂点) | 用途・値域 |
| --- | --- | ---: | ---: | ---: | --- |
| `position` | `Float32Array` | 3 | 12 | 48 | チャンクローカル座標 `(x, y, z)`（Greedy面は `±SEAM=0.002` 付与） |
| `normal` | `Float32Array` | 3 | 12 | 48 | 面法線（Greedy面は軸平行 `±1 / 0`） |
| `uv` | `Float32Array` | 2 | 8 | 32 | テクスチャ座標（Greedy面は `0..w`, `0..h` のリピート UV） |
| `color` | `Float32Array` | 3 | 12 | 48 | Linear RGB × `AO_LUT[ao]`（`AO_LUT = [1.0, 0.8^2.2, 0.6^2.2, 0.4^2.2]`, `mesher.ts:50`） |
| `tile` | `Float32Array` | 1 | 4 | 16 | アトラスタイルインデックス（非負整数） |
| `wind` | `Float32Array` | 1 | 4 | 16 | シェーダフラグ兼用: `0`(通常), `0.13`(葉揺れ), `0.5`(水中`vSub`), `0.7`(草花揺れ), `0.75`(ポータル`vPortal`), `1.0`(発光`vEmit`) |
| `light` (`aLight`) | `Float32Array` | 2 | 8 | 32 | `(skySum/60, blkSum/60)`、`[0, 1]` にクランプ |
| **頂点小計** | — | **15** | **60 B** | **240 B** | — |
| `index` | `Uint32Array` | 6/quad | — | 24 | 2三角形（`a0+a2 > a1+a3` で対角線フリップ切替） |
| **合計** | — | — | — | **264 B** | — |

#### (B) 現行標準 `PackedMesh`（`meshPack.ts:15-24`, `packMeshFromBuffers` `meshPack.ts:188-236`, `engine.ts:8257-8275`）
**これが比較基準となる 160 B / quad である。**

| 属性 | TypedArray 型 | 正規化 (`BufferAttribute`) | 成分数 | バイト/頂点 | バイト/Quad | GPU 側実効ストライド備考 |
| --- | --- | :---: | ---: | ---: | ---: | --- |
| `position` | `Float32Array` | `false` | 3 | 12 | 48 | 独立 VBO #1 |
| `normal` | `Int8Array` | `true` (`c/127`) | 3 | 3 | 12 | 独立 VBO #2（ドライバにより 4B 整列で実質 16B/quad） |
| `uv` | `Float32Array` | `false` | 2 | 8 | 32 | 独立 VBO #3 |
| `color` | `Uint16Array` | `true` (`c/65535`) | 3 | 6 | 24 | 独立 VBO #4（ドライバにより 8B 整列で実質 32B/quad） |
| `tile` | `Uint16Array` | `false` (`float`変換) | 1 | 2 | 8 | 独立 VBO #5 |
| `wind` | `Uint16Array` | `true` (`c/65535`) | 1 | 2 | 8 | 独立 VBO #6 |
| `light` (`aLight`) | `Uint16Array` | `true` (`c/65535`) | 2 | 4 | 16 | 独立 VBO #7 |
| **頂点小計** | — | — | **15** | **37 B** | **148 B** | **7本の独立 VBO を毎ドロー呼び出しでフェッチ** |
| `index` | `Uint16Array` | — | 6/quad | — | 12 | 独立 EBO #8（`vCount > 65535` 時は `Uint32Array` で 24 B） |
| **合計** | — | — | — | — | **160 B** | **VRAM 実効値はアライメント込みで 168〜176 B/quad 相当** |

### 1.3 Worker → Main → GPU のコピー・中間展開箇所（実コード特定）

1. **Worker 内の中間展開・コピー（`mesher.ts`, `meshPack.ts`）**:
   - `meshChunkPacked()` (`mesher.ts:5939-6045`) では `reusableOut` (`solid`, 5966行) と `reusableWater` (`water`, 5994行) のみ `directPack = true` を有効化。
   - **`reusableCutout` と `reusableTranslucent` は `directPack = false` のまま** (`mesher.ts:5963-5967`) であり、一度 `Float32Array` / `Uint32Array` に全展開した後、`packToPacked()` → `packMeshFromBuffers()` で再走査・量子化・新規確保している。
   - `directPack = true` の `solid` でも、`packToPacked()` (`mesher.ts:1127-1136`) 末尾で 8 属性すべて `.slice(0, ...)` を呼び、チャンクごとに 8 個の新規 `ArrayBuffer` 確保＋コピーが発生。
2. **Worker → Main 転送（`chunkJob.ts:710-713, 990`, `chunk.worker.ts:52`）**:
   - 1 チャンク最大 5 レイヤ × 8 バッファ = **最大 40 個の独立 `ArrayBuffer`** を `packedTransfers()` で送信。
3. **Main Thread 後処理・Geometry 構築・GPU アップロード（`engine.ts`）**:
   - `mountChunk()` (`engine.ts:8484-8491`) で `applyEndChunkBiomeTint()`, `applyBiomeBlendTint()`, `applyWaterCauldronBiomeTint()` が CPU 側で全 Quad を走査・書き換え。
   - `geometry()` (`engine.ts:8257-8275`) が 1 メッシュあたり **7 VBO + 1 EBO = 8 個の `BufferAttribute`** を生成。
   - CPU 側 TypedArray は `disposeChunk()` まで解放されない（一方、`_onWebglContextRestored` `engine.ts:2530-2532` は `shadowMap.needsUpdate = true` のみであり、Three.js の自動再アップロードが `buffer.array` に依存している点に要注意）。

### 1.4 `engine.ts` / `environment.ts` の関連関数・行番号（先行別版・v7再照合必須）
| ファイル | 関数 / プロパティ | 行番号（先行別版） | 役割 |
| --- | --- | --- | --- |
| `src/game/engine.ts` | `EMPTY_CHUNK_GEO` | 170 | 空チャンク共有 `BufferGeometry` |
| `src/game/engine.ts` | `getCutoutMaterial()` / `getTranslucentMaterial()` | 1986–2025 | マテリアルクローン・`registerClonedMaterial` 登録 |
| `src/game/engine.ts` | `_onWebglContextLost` / `_onWebglContextRestored` | 2527–2534 | WebGL コンテキストロスト/復元ハンドラ（現状 `shadowMap.needsUpdate = true` のみ） |
| `src/game/engine.ts` | `disposeChunk()` | 4876–4965 | チャンク各レイヤの GPU 破棄 |
| `src/game/engine.ts` | `refreshSkirts()` | 4965–4985 | 隣接チャンク有無に応じた 4 辺グループ `matIndex` (`0/1`) 切替 |
| `src/game/engine.ts` | `buildSectionGeometry()` / `rebuildDirtySections()` | 6640–6708 | 16×16×16 サブチャンク部分構築パス |
| `src/game/engine.ts` | `applyEndChunkBiomeTint()` / `applyBiomeBlendTint()` / `applyWaterCauldronBiomeTint()` | ~7900–8174 | バイオーム色後付け |
| `src/game/engine.ts` | `geometry()` | 8257–8275 | `MeshData \| PackedMesh` → `THREE.BufferGeometry` 変換 |
| `src/game/engine.ts` | `receive()` | 8277–8362 | Worker メッセージ受領・`uploadQueue` 投入 |
| `src/game/engine.ts` | `mountChunk()` | 8385–8630 | チャンクデータ反映・`geometry()` 呼び出し・Scene 追加（`skirt`: 8538–8548） |
| `src/game/engine.ts` | `cullChunks()` | 8696–8844 | `_cullSolid` / `_cullCutout` 等によるフラスタム・影カリング、`_shadowOnlyCasters` 構築 |
| `src/game/engine.ts` | `sortVisibleTranslucentChunks()` | 8878–8901 | カメラ移動時の透過 Quad 深度ソート |
| `src/game/engine.ts` | フレーム内 `uploadQueue` 消化ループ | 30656–30665 | バジェット制御付き `mountChunk()` 実行 |
| `src/render/environment.ts` | `registerClonedMaterial` / `markTerrainMaterialsDirty` | 544–552 | 派生マテリアル一括再コンパイル管理 |
| `src/render/environment.ts` | `this.material.onBeforeCompile` | 741–891 | Cutout / 汎用チャンク用 Vertex/Fragment Shader（`mcShadowPos`, `centroid vMapUv`） |
| `src/render/environment.ts` | `this.solidMaterial.onBeforeCompile` | 895–1034 | Pure-opaque Solid 用（Early-Z / Apple TBDR HSR 対応） |
| `src/render/environment.ts` | `this.depthMaterial.onBeforeCompile` / `this.solidDepthMaterial` | 1037–1073 | 影パス用 Depth Shader |
| `src/render/environment.ts` | `this.water` (`ShaderMaterial`) | 1092–1140+ | 流体専用シェーダ（圧縮 Quad 対象外） |

---

## 2. 圧縮Quad・整数座標・GPU復元アーキテクチャ設計

### 2.1 情報エントロピー解析と 8B 固定の不可能性証明

Greedy Meshing (`emitGreedySlice`, `mesher.ts:2487-2944`) が生成する軸平行フルキューブ Quad 1枚を**視覚的・数値的に無劣化で再現**するために必要な最小情報量（エントロピー）を算出する。

| 情報要素 | 現行値域・仕様（`mesher.ts` 実コード根拠） | 必要最小ビット幅 | 備考 |
| --- | --- | ---: | --- |
| 原点 `x` | `0..16`（17値、`slice + 1` を含む） | 5 bit | チャンクローカル整数座標 |
| 原点 `ly` (`y - MIN_Y`) | `0..384`（385値、`MIN_Y=-64, HEIGHT=384`） | 9 bit | ワールド Y は `ly + uMinY` で厳密復元 |
| 原点 `z` | `0..16`（17値） | 5 bit | チャンクローカル整数座標 |
| 面方向・法線 `faceDir` | 6方向 (`+X, -X, +Y, -Y, +Z, -Z`) | 3 bit | 法線 `(±1,0,0)` 等を厳密復元（0誤差） |
| Greedy 短軸サイズ `sizeShort` | `1..16` | 4 bit | `span - 1` (`0..15`) を格納 |
| Greedy 長軸サイズ `sizeLong` | `1..384`（`±X`/`±Z` の Y方向フルマージ、`±Y` は `1..16`） | 9 bit | `span - 1` (`0..383`) |
| UV 回転・反転 `uvMode` | 二面体群 $D_4$（`d, sign, logAxis, rotUv, uvTurn` の結果 8通り） | 3 bit | `0..7` に事前畳み込み（`mesher.ts:2748-2798` 完全一致） |
| タイル ID `tile` | 現行 `Uint16`（実アトラス 2,000 前後、将来拡張込み） | 12 bit (+2 bit 拡張) | 基本 4,096 タイル、拡張 14 bit で 16,384 タイル対応 |
| Wind / シェーダフラグ `windMode` | 離散値 (`0, 0.13, 0.5, 1.0` + 予備 `0.7, 0.75`) | 3 bit | シェーダ内 LUT 復元 |
| 四隅 AO (`ao0..ao3`) | 各コーナー `0..3`（2 bit × 4） | 8 bit | `AO_LUT` 4段階を完全保持 |
| 対角線フリップ `flip` | `a0 + a2 > a1 + a3` | 1 bit | 2三角形の分割向きを完全保持 |
| 四隅 SkyLight (`sky0..3`) | 4近傍和 `0..60`（`mesher.ts:2667`、`DIV60` 前整数値）× 4 | 24 bit | 6 bit × 4（無劣化） |
| 四隅 BlockLight (`blk0..3`) | 4近傍和 `0..60` × 4 | 24 bit | 6 bit × 4（無劣化） |
| RGB バイオーム/頂点色 | sRGB 8-bit × 3 (`0xRRGGBB`, 4頂点共通ベース色) | 24 bit | sRGB 直格納 |
| **情報エントロピー合計** | — | **134 bit (16.75 B)** | `SEAM = 0.002` はシェーダ定数展開（1 bit フラグ任意） |

**結論**: **8 B (64 bit) 固定は情報理論的に不可能**（最低 134 bit に対し 70 bit 不足）。**20 B (160 bit = `uint32 × 5`)** が、1 bit の劣化もなく全属性を保持できる最小の 4B 整列実ビットレイアウトである（予備 26 bit 確保）。

### 2.2 実現実ビットレイアウト（20 B / Quad = `uint32 × 5`）

1 フィールドが 32-bit ワード境界を跨がないように配置する。

| Word (Offset) | Bits | 幅 | フィールド名 | 格納表現・復元式 |
| --- | --- | ---: | --- | --- |
| **`w0` (+0B)** | `0..4` | 5 | `x` | `0..16`（チャンクローカル X） |
| | `5..13` | 9 | `ly` | `0..384`（`worldY = float(ly) + uMinY`） |
| | `14..18` | 5 | `z` | `0..16`（チャンクローカル Z） |
| | `19..21` | 3 | `faceDir` | `0:+X, 1:-X, 2:+Y, 3:-Y, 4:+Z, 5:-Z` |
| | `22..25` | 4 | `sizeShortM1` | `shortSpan = float(sizeShortM1 + 1u)` (`1..16`) |
| | `26..28` | 3 | `uvMode` | `0..7`（$D_4$ UV 回転/反転テーブル引当） |
| | `29..31` | 3 | `windMode` | `0:0.0, 1:0.13, 2:0.5, 3:1.0, 4:0.7, 5:0.75` |
| **`w1` (+4B)** | `0..8` | 9 | `sizeLongM1` | `longSpan = float(sizeLongM1 + 1u)` (`1..384`) |
| | `9..20` | 12 | `tileLo` | タイル ID 下位 12 bit (`0..4095`) |
| | `21..28` | 8 | `ao0..ao3` | `ao_c = (w1 >> (21u + c*2u)) & 3u` (`c = 0..3`) |
| | `29` | 1 | `flip` | `0`: `(0,1,2, 0,2,3)` / `1`: `(0,1,3, 1,2,3)` |
| | `30` | 1 | `seamEnable` | `1`: `SEAM = 0.002` 適用（Greedy面） / `0`: 厳密境界 |
| | `31` | 1 | `reserved0` | 予備 (`0`) |
| **`w2` (+8B)** | `0..23` | 24 | `sky0..sky3` | `sky_c = float((w2 >> (c*6u)) & 63u) * (1.0 / 60.0)` |
| | `24..31` | 8 | `colorR` | sRGB R (`0..255` → `/ 255.0`) |
| **`w3` (+12B)** | `0..23` | 24 | `blk0..blk3` | `blk_c = float((w3 >> (c*6u)) & 63u) * (1.0 / 60.0)` |
| | `24..31` | 8 | `colorG` | sRGB G (`0..255` → `/ 255.0`) |
| **`w4` (+16B)** | `0..7` | 8 | `colorB` | sRGB B (`0..255` → `/ 255.0`) |
| | `8..9` | 2 | `tileHi` | タイル ID 上位 2 bit（`tile = tileLo \| (tileHi << 12u)`、最大 16,383） |
| | `10..31` | 22 | `reserved1` | 予備（`0`） |

> **アライメント変種（24 B 案）**: `stride = 20` では偶数インスタンスで `uvec4` が 16B 非整列になるため、iOS Safari (ANGLE Metal)・Android Adreno・Mali で `stride = 20` vs `24`（末尾 4B パディング、`uvec4 aQuad0` + `uvec2 aQuad1`）の実機ベンチマークを必ず実施する。

### 2.3 v7 標準 Quad (160 B) との理論比較

| 指標 | 非圧縮 `MeshData` | v7標準 `PackedMesh` | **本設計 (20 B Instanced / Pull Quad)** | **本設計 (24 B 整列予備案)** |
| --- | ---: | ---: | ---: | ---: |
| 頂点/インスタンスデータ (B/quad) | 240 B | 148 B | **20 B** | 24 B |
| インデックスデータ (B/quad) | 24 B | 12 B | **0 B** (Mode A) / 共有静的 IBO (Mode B) | **0 B** |
| **総転送・VRAM サイズ (B/quad)** | **264 B** | **160 B** | **20 B** | **24 B** |
| **v7 標準 (160 B) 比の削減率** | +65.0% | 基準 (1.00×) | **-87.5% (1/8.00×)** | **-85.0% (1/6.67×)** |
| チャンクあたり VBO/EBO 本数 (1レイヤ) | 8 本 | 8 本 | **1 本** (`gl_VertexID` 使用で共有 VBO すら不要) | **1 本** |
| チャンクあたり Transferable 数 (3レイヤ) | 24 個 | 24 個 | **3 個** (+特殊形状分のみ) | **3 個** |
| `vCount > 65535` 時の 32-bit Index 膨張 | 常に 32-bit | 172 B/quad へ悪化 | **発生しない (上限なし)** | **発生しない (上限なし)** |

### 2.4 特殊形状の分離ストリーム・非圧縮フォールバック設計

| ジオメトリ種別 | 生成元（先行別版 `mesher.ts`） | 格納ストリーム | 理由 |
| --- | --- | --- | --- |
| Greedy 軸平行フルキューブ面 (`solid` / `cutout`) | `emitGreedySlice` (2487–2944行)、`grass_block_side_overlay` (2895–2934行) | **圧縮 Quad ストリーム (20 B/quad)** | 整数座標・軸法線・矩形 UV・4隅 AO/Light・単色 Tint の全条件を満たす |
| 圧縮条件逸脱 Greedy 面（`cOver`: RGB > 1.0、または `tile >= 16384`） | `emitGreedySlice` 内の **Quad 単位ガード** | **フォールバック `PackedMesh` (`solidSub`/`cutoutSub`)** | チャンク全体ではなく **該当 Quad 1 枚だけ** を `sub` 側へ逃がし、転送量増を最小化 |
| 特殊形状（階段・ハーフブロック・柵・板ガラス・草・花・ひまわり・ホッパー・大釜・ドア・松明・カスタム RP JSON 等） | `meshSubBlocks` (3814行〜)、`pushBoxQuad`、`pushCrossQuads`、`sunflowerHead` | **フォールバック `PackedMesh` ストリーム (160 B/quad)** | 任意浮動小数座標、サブテクセル UV、非軸平行法線、自由頂点色を持つため |
| チャンク外周スカート (`skirt`) | `buildSkirts` (6067–6110行)、`refreshSkirts` (`engine.ts:4965-4985`) | **現行 `PackedMesh` 維持（対象外）** | 4 辺の非連続サブセット描画（`addGroup` + `skirtOff`）を `InstancedBufferGeometry.groups` では分割できないこと、およびデータ量が極めて小さいため |
| 液体（水・溶岩） | `meshFluids` (5442–5595行) | **現行 `PackedMesh` 維持 (`this.water`)** | 連続水位・水流ベクトル・岸辺係数・24-bit 水色の専用シェーダを使用 |
| 半透明 (`translucent`: 氷・色付きガラス等) | `emitGreedySlice` → `reusableTranslucent` | **Phase 1: 現行 `PackedMesh` 維持 / Phase 2: 圧縮 Quad + `sortPackedQuadsChanged`** | カメラ移動毎の CPU バックトゥフロントソートとの整合を段階導入 |

**`cullChunks()` (`engine.ts:8696-8844`) への統合設計（Review C-1 解消）**:
- `Chunk` 構造体に `solidSub?: THREE.Mesh`, `cutoutSub?: THREE.Mesh`, `hasSolidSub: boolean`, `hasCutoutSub: boolean` を追加。
- `cullChunks()` 内の `_cullFlags` に `hasSolidSub (bit 4)`・`hasCutoutSub (bit 5)` を追加し、並列配列 `_cullSolidSub` / `_cullCutoutSub` を持つ。
- フラスタム判定・距離判定・`_shadowOnlyCasters` 登録ループにおいて、`solidSub` は `solid` と、 `cutoutSub` は `cutout` と**完全に同一の `visible` / `castShadow` / `shadowOnly` 判定**を適用する。これにより視錐台外シャドウ欠落や Split Shadow 漏れをゼロにする。
- 地上バイオーム等では特殊形状により `solidPacked + solidSub + cutoutPacked + cutoutSub` の最大 4 Draw Calls/チャンクとなり得るため、**`renderer.info.render.calls` の増加率を §4.3 ベンチマークの必須指標**として監視する（A-2 統合時はリージョン集約により Draw Call 自体を削減）。

### 2.5 WebGL2 Vertex Shader での整数属性復元とクロスデバイス互換性

#### 1. `gl_VertexID` による完全 VBO レス頂点インデックス生成（Review H-1 解消）
- WebGL2 (GLSL ES 3.00) では `gl_VertexID` が標準保証されている。
- **共有 6 頂点バッファ `aTriVert` を廃止**し、`THREE.InstancedBufferGeometry` の `drawArraysInstanced(gl.TRIANGLES, 0, 6, quadCount)` を発行、シェーダ内で `highp uint tv = uint(gl_VertexID);` (`0..5`) を直接使用する（属性 1 本・VBO 1 本削減、`IntType` 指定漏れリスクも根絶）。
- コーナー番号 `c ∈ [0..3]` は動的配列インデックスを避け、ビットパック定数からシフト演算のみで算出する（iOS ANGLE Metal レジスタ圧迫回避）：
  ```glsl
  // flip == 0: [0,1,2, 0,2,3] -> nibbles 0x320210
  // flip == 1: [0,1,3, 1,2,3] -> nibbles 0x321310
  highp uint lut = (flip == 0u) ? 0x320210u : 0x321310u;
  highp uint c = (lut >> (tv * 4u)) & 3u;
  ```

#### 2. `onBeforeCompile` / 影パス / `centroid vMapUv` / マテリアル管理（Review H-1, H-4, M-1 解消）
- **マテリアル構成**: `packedSolidMaterial`, `packedCutoutMaterial`, `packedSolidDepthMaterial`, `packedCutoutDepthMaterial` の 4 種を `Environment` に新設し、すべて **`this.registerClonedMaterial(mat)` (`environment.ts:544-552`) へ登録**して `markTerrainMaterialsDirty()` に追従させ、`this.environment.failed === true` 時は `this.environment.fallback` へ切り替える（この場合は `PackedMesh` フォールバックを強制）。
- **注入ポイント**:
  - Vertex Shader の `#include <beginnormal_vertex>` 直前で `objectNormal` を `faceDir` から復元し、`#include <begin_vertex>` 置換内で `transformed`（`x, ly, z, sizeShort, sizeLong, seamEnable`）を復元、同時に **`vec3 mcShadowPos = transformed;`** を設定して既存の風揺れ静止影ロジック (`environment.ts:752, 764`) と完全一致させる。
  - `#include <uv_vertex>` 置換内で `uvMode` (`0..7`) と `(du, dv)` から `vMapUv` を算出し、`vTile`, `vLight`, `vEmit`, `vSub`, `vPortal`, `vColor` を出力。
  - 既存の `centroid out vec2 vMapUv` / `centroid in vec2 vMapUv` (`environment.ts:768, 783`) 置換を `packedSolidMaterial` / `packedCutoutMaterial` にも同一適用し、MSAA 4x アトラス境界滲みを防止。
  - **sRGB 色・AO 処理（Review M-1）**: 圧縮シェーダ側では `vColor` に **sRGB 空間の `tintSrgb * aoSrgb`** を直接渡すため、Fragment Shader (`environment.ts:822, 978`) の `pow(vColor.rgb, 1.0 / 2.2)` をスキップする（`#define MC_PACKED_QUAD_SRGB_VC` で分岐）。一方、`solidSub` / `cutoutSub` は現行 `PackedMesh`（Linear `Uint16`）のままのため既存 `pow(1/2.2)` 経路を維持する。

#### 3. プラットフォーム互換性マトリクスと対策
| 環境 | 既知の注意点・リスク | 設計上の対策 |
| --- | --- | --- |
| **iOS Safari (ANGLE Metal)** | GLSL1 互換ヘッダとの `in highp uvec4` 衝突、配列インデックス負荷。 | GLSL3 先頭注入確認＋`CORNER_LUT` のビット演算化。`stride = 20` vs `24` 実機計測。 |
| **Android Adreno / Mali** | `mediump uint` の 16-bit 切り捨て、VTF レイテンシ、`stride = 20` の非整列。 | 全整数変数・属性に **`highp uint` / `highp uvec4` 明示**。プライマリは `vertexAttribIPointer`。 |
| **WebGL1 / シェーダ失敗時** | 整数属性非対応。 | `environment.failed` 連動 + `packedQuadEnabled` フラグで現行 `PackedMesh` へ即時退避。 |

### 2.6 Worker → Main → GPU の中間展開削減と `ContextLost` / バイオーム後処理

1. **Worker 側ゼロ中間展開**: `PackedQuadBuf` (`Uint32Array`) へ `emitGreedySlice()` から直接 `5 × uint32` 書き込み、`pack()` 時は `.slice(0, quadCount * 5)` の **1 回のみ**。Transferable 個数を 40 個 → 最大 3〜5 個へ削減。
2. **Main Thread バイオーム後処理（Review H-2 解消）**:
   - `applyEndChunkBiomeTintPacked()` および `applyWaterCauldronBiomeTintPacked()`: `w0` 原点だけで判定せず、**必ず `(x, ly, z, faceDir, sizeShort, sizeLong)` から Quad 中心座標 `(cxq, cyq, czq)` を算出**して `sampleBid(cxq - nx * 0.01, ...)` を行う。
   - `applyBiomeBlendTintPacked()`: `AO` は `w1` に分離済みのため、元色に比率を掛けるのではなく **`sampleBlendedBiomeColor(..., tgtHex)` で得たターゲット sRGB 8-bit 値を直接 `w2[24..31], w3[24..31], w4[0..7]` へ上書き**する（sRGB 往復誤差ゼロ、ALU 最小）。
3. **CPU ヒープ解放 (`onUploadCallback`) と `webglcontextlost` 復元（Review C-3 解消）**:
   - 先行別版 `engine.ts:2530-2532` の `_onWebglContextRestored` は `shadowMap.needsUpdate = true` のみであり、`onUploadCallback` で `buffer.array = EMPTY_U32` にするとコンテキストロスト復帰時に地形が消失する。
   - **対策**: `releaseCpuAfterUpload`（`onUploadCallback` 解放）を有効化する場合は、**`_onWebglContextRestored` で全ロード済みチャンクを `meshOnly: true` で Worker 再メッシュキューへ再投入する復元ハンドラ実装を必須要件**とする（初期フェーズは機能フラグ `releaseCpuAfterUpload` で分離し、コンテキストロスト耐性をテスト合格後に有効化）。

### 2.7 A-2（リージョン共有バッファ＋`WEBGL_multi_draw`）との統合プロトコル（Review H-5 & A-4 C-2 解消）

`WEBGL_multi_draw` には `multiDrawArraysInstancedWEBGL` が存在せず（`WEBGL_multi_draw_instanced_base_vertex_base_instance` は Safari/モバイル対応不足により対象外）、A-1 の非インデックス Instanced 描画と A-2 の `multiDrawElementsWEBGL` はそのままでは共存できない。よって、**Worker 出力（20 B/quad）を共通不変契約**とし、Main Thread の GPU 描画バックエンドを以下の **2 モード切替契約** として統合する：

| モード | 適用対象 | 描画方式 | A-1 20B バッファの扱い |
| --- | --- | --- | --- |
| **Mode A: チャンク個別 Instanced 描画** | 非リージョン構成、または Tier 2（iOS Safari 等 `WEBGL_multi_draw` 非対応環境）、あるいは低 VRAM フォールバック時 | `InstancedInterleavedBuffer` (`20 B/quad`, `vertexAttribIPointer`, `gl_VertexID`, `drawArraysInstanced`) | **ゼロコピー直接 GPU アップロード**（VRAM 1/8、Draw Call はチャンク単位） |
| **Mode B: A-2 リージョン統合 `multiDrawElementsWEBGL`** | `WEBGL_multi_draw` 対応環境かつ `regionArenaEnabled = true` 時 | **B1 (第一候補): `RGBA32UI` テクスチャプール + 共有静的 Quad IBO + `gl_VertexID >> 2` 頂点プル (`texelFetch`)**<br>（20 B フォーマットを `RGBA32UI` × 2 テクセル等、または 16B+4B で格納し、`multiDrawElementsWEBGL` 1 回でリージョン全 Quad を描画）<br>**B2 (モバイル VTF 劣化時フォールバック): Worker→Main は 20 B/quad 転送し、Region アップロード時に A-2 リージョン VBO へ展開** | **Worker→Main 転送・IPC は常に 20 B/quad（-87.5%）を維持**。B1 vs B2 は Adreno/Mali での `texelFetch` レイテンシ実測により採否決定。 |

---

## 3. WASM SIMD (`v128`) によるパック処理の JS 版との同条件 A/B 比較設計

1. **基盤**: 既存 `src/world/wasm/`（`*WasmBytes.ts` + 同期 `WebAssembly.Module/Instance`）を踏襲。
2. **対象カーネル**:
   - **K1: Greedy Quad 20 B ビットパック (`pack_quads_simd`)**: SoA スクラッチから `i32x4.shl` / `v128.or` で 4 Quads 並列生成。JS のインライン直接書き込みに対し SoA コピー負けする可能性があるため、必ずコピー込み End-to-End で比較。
   - **K2: フォールバック `PackedMesh` 量子化 (`pack_unit_u16_simd`, `pack_normal_i8_simd`, `pack_index_u16_simd`)**: `f32x4` → `i32x4` → `i16x8.narrow` / `i8x16.narrow` による 8〜16 要素一括変換。
3. **3 群比較・採択基準**: Baseline JS vs WASM Scalar (`-mno-simd128`) vs WASM SIMD (`-msimd128`) を 30 チャンク実データ・`N = 256 / 2,048 / 16,384` で計測。End-to-End で **P50/P95 ともに JS 比 15% 以上高速**かつ **バイナリ増分 <= 8 KB** を満たしたカーネルのみ採択する。

---

## 4. 厳密な等価性検証および A/B ベンチマーク計画

### 4.1 ビット・数値等価性検証（自動単体・統合テスト）
- TypeScript 参照デコーダ `decodePackedQuadToMeshData()` を用いて、現行 `meshChunk()` と新方式の全 Greedy Quad 出力（6 頂点展開後）を照合：
  - 座標 `(x, y, z)`: 誤差 `<= 1e-6`（`SEAM = 0.002` 含む）
  - 法線 `(nx, ny, nz)` / UV `(u, v)` / 対角線フリップ (`flip`) / Sky & Block Light (`0..60`) / Wind モード: **厳密一致**
  - RGB + AO: sRGB 8-bit 誤差 `<= 1/255`（`STEM_TINT`・`applyEndChunkBiomeTint` の 8-bit sRGB 丸め誤差を含む全ケース検証）
- **必須境界テスト**: `y = -64, 319, 320`, `x/z = 0, 16`, Y フルマージ (384), `vCount > 65535`, `cOver` Quad 単位フォールバック, **`tile >= 4096` (`tileHi` 2 bit 境界)**, `glazed_terracotta` 4×6 向き, `loom`, `bark` 3 軸, `grass_block_side_overlay`, RP カスタムモデルオーバーライド。

### 4.2 レンダリング・スクリーンショット差分検証
- 固定シード・固定カメラ・固定 `uTime = 0` で 5 シーン（森林境界、洞窟松明/溶岩、水中/大釜、特殊形状建築、高所影/透過）を描画。
- 合格基準: 最大チャネル差 `<= 2 / 255`、PSNR `>= 50 dB`、SSIM `>= 0.9995`。`shaders=0/1` (`shaderTestMode`) と独立して `packedQuadEnabled` を制御できる構成とする。

### 4.3 A/B ベンチマーク計画
120 秒自動フライスルー（視野距離 8 / 12 / 16）で Baseline (`packedQuadEnabled = false`) vs Candidate (`packedQuadEnabled = true`)、および `stride = 20` vs `24`、Mode A vs Mode B1/B2 を各 5 回計測。

| 計測メトリクス | 取得方法・ルール | 目標・確認基準 |
| --- | --- | --- |
| **Worker→Main 転送 bytes / 個数** | `chunk.worker.ts` `transfers` 集計 | 転送 bytes **-75%〜-85%**、個数 24–40 → **6–12 個** |
| **Draw Call 数** | **`renderer.info.render.calls`**（パス別: Solid / Cutout / Shadow） | Mode A での `sub` 分離による増分を実測記録（Mode B では大幅減） |
| **GPU VRAM 使用量** | VBO/EBO/DataTexture 割り当て合計 + `renderer.info.memory` | チャンク地形ジオメトリ VRAM **-75% 以上** |
| **CPU ヒープ / GC 停止** | `performance.memory` / Chrome Performance Trace | `releaseCpuAfterUpload` 有効時 GC 時間 **-30% 以上**（ContextLost 復元テスト必須） |
| **Worker / Main 時間** | `perfStages.meshAndSkirtsMs`, `mountChunk` (P50 / P95 / P99) | 回帰なし（P95/P99 短縮） |
| **GPU フレーム時間** | `EXT_disjoint_timer_query_webgl2`（**非対応の iOS Safari 等では推測補完せず「未計測 (unsupported)」と明記し、`intervalMs` / half-res 差分で代替評価**） | モバイル GPU でフレーム時間短縮・P99 スパイク低減 |

---

## 5. `engine.ts` の担当関数分離表と競合リスク管理（先行別版ベース・v7再照合必須）

| 関数・領域 (`engine.ts` 先行別版行番号) | 担当区分 | 変更内容 | 他チームとの境界・競合リスク | 緩和策 |
| --- | --- | --- | --- | --- |
| `geometry()` (8257–8275) | **A-1 主担当** | 現行維持 + `geometryPackedQuad()` 新設（Mode B 時は A-2 アリーナへ委譲） | 低 | 新設関数へ分離 |
| `mountChunk()` (8385–8630) | **A-1 局所変更** | `solidPacked`/`solidSub`/`cutoutPacked`/`cutoutSub` 受領（`skirt` は現行維持） | **高**（Worldgen/BE/Mob/A-2 と共有） | 変更を `8476–8556` に厳格限定 |
| `cullChunks()` (8696–8844) | **A-1 & A-3 協調変更** | `_cullSolidSub` / `_cullCutoutSub` の可視性・`castShadow`・`_shadowOnlyCasters` 同期 | **極高**（A-3 O-13/O-14 と直接競合） | A-3 と配列インデックス規約を事前合意し、変更をフラグ2bit＋並列配列追加に限定 |
| `disposeChunk()` (4876–4965) | **A-1 局所変更** | `c.solidSub`, `c.cutoutSub` の `scene.remove` + `geometry.dispose` 追加 | **中** | `4926–4949` 末尾のみ追記 |
| `_onWebglContextRestored()` (2530–2532) | **A-1 必須変更**（`releaseCpuAfterUpload` 時） | ロード済み全チャンクを `meshOnly: true` で再メッシュキューへ再投入 | 低 | `releaseCpuAfterUpload` フラグ連動 |
| `receive()` (8277–8362) | **A-1 最小変更** | `8344` ガードに `m.solidPacked` 許容条件追加 | **中** | 1 行ガードのみ |
| `applyBiomeBlendTint()` 等 (7930–8174) | **A-1 協調変更** | 圧縮 Quad 用ヘルパ呼び出し（中心座標復元＋sRGB 直書換） | **中** | `src/world/packedQuadTint.ts` へ外出し |
| `getCutoutMaterial()` / `environment.ts` (1986–2025) | **A-1 & A-3 協調変更** | `packedSolid*` / `packedCutout*` 4マテリアル新設、`registerClonedMaterial` + `failed` 連携 | **高**（A-3 と `environment.ts` 共有） | `src/render/packedQuadShader.ts` へ分離 |
| `refreshSkirts()` (4965–4985) / `buildSectionGeometry()` (6640–6708) | **触らない** | `skirt` は現行維持、サブチャンク経路は A-5 領域 | — | 一切変更しない |

---

## 6. v7 実物アーカイブ取得後の再照合チェックリスト

1. **アーカイブ・ドキュメント**: `sha256sum` (`f935cc46...`) 一致確認、`verification/r15-v7/README.md` 精読。
2. **メッシャー・フォーマット**: `meshPack.ts` (160 B/quad)、`mesher.ts` (`emitGreedySlice`, `directPack`, `AO_LUT`, `DIV60`, `SEAM`, `wind`), `terrain.ts` (`MIN_Y=-64`, `HEIGHT=384`), `atlas.ts` (総タイル数 `<= 16383`) を再照合。
3. **レンダラ・Three.js**: `environment.ts` の `onBeforeCompile` / `registerClonedMaterial` / `mcShadowPos` / `centroid vMapUv`、および Three.js 該当バージョンでの `InstancedInterleavedBuffer` + `gpuType = THREE.IntType` + `gl_VertexID` の実動作確認。
4. **エンジン境界**: `engine.ts` の全対象関数（`cullChunks`, `mountChunk`, `disposeChunk`, `_onWebglContextRestored`, `receive`）の行番号再取得。
5. **ベースライン採取**: 変更ゼロで全テスト・ビルド PASS を確認し、Baseline (160 B/quad) の転送 bytes・VRAM・Draw Call・CPU/GPU 時間・スクリーンショット基準値を採取してから実装着手。
