# 担当A-2: リージョン共有GPUバッファ（Region Arena）・`WEBGL_multi_draw` 設計書・検証計画（Rev.2）

- **作成日**: 2026-12-11（Rev.2: Round 1 レビュー指摘 C-1/C-2/H-1..H-4/M-1..M-2 および A-1/A-3/A-5 契約統合反映）
- **担当領域**: A-2（リージョン共有GPUバッファ・`WEBGL_multi_draw` 統合・描画提出最適化）
- **対象基準（未取得）**: `minecraft-web-r15-reviewed-v7-verified-source.zip`（SHA256: `f935cc46...`）
- **構造リファレンス（読み取り専用）**: `/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/`（先行別版 `r15-mob-safe`）
- **コード変更状況**: 厳禁制約に従い、参照コードへの変更・パッチ作成は一切実施していない。

> **【重要・再照合必須】**
> 本設計書における関数名・行番号・データ構造・シェーダフックはすべて先行別版 `r15-mob-safe` の実コード解析に基づく。指定基準 `minecraft-web-r15-reviewed-v7-verified-source.zip`（SHA256 `f935cc46...`）の実物取得後、**第5章「v7取得後の再照合チェック項目」を全項目確認した上で実装に着手すること**。

---

## 1. 現行チャンク描画パス・実コード解析（`r15-mob-safe` 基準）

依存パッケージ（`package.json`）は `three: ^0.187.0`、`typescript: 5.9.3`、`vite: 7.3.2`。

### 1.1 WebGLRenderer 初期化・コンテキスト管理

| 項目 | 実コード箇所 | 現行仕様 |
| --- | --- | --- |
| レンダラ生成 | `src/game/engine.ts:2523-2524` | `new THREE.WebGLRenderer({ canvas, antialias: !hasWebGL2, alpha: false, powerPreference: 'high-performance' })`（WebGL2時は既定FBのAAを切り、`WaterPass`/`PostFX` 側の4x MSAA RTで処理） |
| ピクセル比・色空間 | `engine.ts:2535-2539` | `setPixelRatio(Math.min(devicePixelRatio, 1.25))`、`SRGBColorSpace`、`NoToneMapping` |
| シャドウマップ設定 | `engine.ts:2540-2543`, `3490` | `enabled = true`（`quality !== 'low'`）、`PCFSoftShadowMap`、`autoUpdate = false`、`needsUpdate = true` |
| シャドウ描画フック | `src/render/environment.ts:1444-1460`, `1835-1869` | `environment.ts` が `renderer.shadowMap.render` をラップし、フルシャドウと4象限分割シャドウ（`drawSplitSlice`）および `_shadowOnlyCasters` を制御している |
| コンテキストロスト | `engine.ts:2526-2534` | `webglcontextlost` で `preventDefault()`＋トースト通知、`webglcontextrestored` で `shadowMap.needsUpdate = true`（現状はチャンクGPUバッファの明示的再構築フックなし） |

### 1.2 チャンク構造・頂点フォーマット・メモリ構成

- **チャンクデータ構造**（`Chunk` `engine.ts:183-236`, `SubchunkSection` `engine.ts:172-181`）:
  - 1チャンクにつき最大5つの個別 `THREE.Mesh` を生成・`scene.add` する（`solid`, `water`, `cutout?`, `translucent?`, `skirt?`）。
  - 空の `solid` / `water` には共有ダミー `EMPTY_CHUNK_GEO`（`engine.ts:170`, `userData.shared = true`）を割り当て。
  - `[498-20]` のサブチャンクセクションプロトタイプ（`buildSectionGeometry` `engine.ts:6640-6663`、`initChunkSections` `6666-6684`、`rebuildDirtySections` `6687-6708`）が存在するが、現行メイン描画パスはチャンク全体メッシュ（`c.solid` 等）を使用している。
- **頂点属性レイアウト**（`Engine.geometry()` `engine.ts:8257-8275`、`world/meshPack.ts:15-118`）:
  - ワーカー側で `PackedMesh` へ圧縮転送され、メインスレッドで `THREE.BufferGeometry` の7つの非インターリーブ `BufferAttribute`＋1つの `Index`（計8 VBO/IBO）として生成される。

| 属性名 | 成分数 | Packed型 | 正規化 | バイト数/頂点 | 備考 |
| --- | :---: | --- | :---: | :---: | --- |
| `position` | 3 | `Float32Array` | No | 12 B | チャンクローカル座標 `[0..16, minY..maxY, 0..16]` |
| `normal` | 3 | `Int8Array` (or `Float32Array`) | Yes | 3 B | 値域外時 `Float32Array` フォールバック |
| `uv` | 2 | `Float32Array` | No | 8 B | タイルUV |
| `color` | 3 | `Uint16Array` (or `Float32Array`) | Yes | 6 B | バイオームティント・AO等（値域外時 `Float32`） |
| `tile` | 1 | `Uint16Array` (or `Float32Array`) | No | 2 B | テクスチャ配列レイヤー番号 |
| `wind` | 1 | `Uint16Array` (or `Float32Array`) | Yes | 2 B | 風揺らぎ・発光(`>=0.95`)・ポータル(`0.75`)等のフラグ兼係数 |
| `aLight` | 2 | `Uint16Array` (or `Float32Array`) | Yes | 4 B | `(skyLight, blockLight)` |
| **合計** | **15** | — | — | **37 B/頂点** | 非インターリーブ7 VBO。4Bアライン・インターリーブ化時 **40 B/頂点** |
| `index` | 1 | `Uint16Array` or `Uint32Array` | — | 2 B or 4 B | `vertexCount > 65535` 時は `Uint32Array`（`0xffff` はWebGL2プリミティブリスタート予約 `meshPack.ts:102`） |

### 1.3 マテリアル・描画順序・マルチパス構成

チャンクマウント処理（`mountChunk` `engine.ts:8385-8615`）および `Environment`（`src/render/environment.ts`）・`WaterPass`（`src/render/waterPass.ts`）における描画パス構成は以下の通り。

| パス | レイヤー | `renderOrder` | マテリアル実体 | 深度・ブレンド・カリング | シャドウ |
| --- | --- | :---: | --- | --- | --- |
| **Solid** | `LAYER_SCENE (0)` | `0`（A-3 `O-14`導入時は `-0.49..-0.01`） | `environment.solidMaterial` (`environment.ts:895-1035`) | `FrontSide`, `alphaTest=0`, `transparent=false`, `depthWrite=true` | `customDepthMaterial = solidDepthMaterial` (`engine.ts:8502`) |
| **Skirt** | `LAYER_SCENE (0)` | `0` | `[solidMaterial, skirtOff]` (`engine.ts:8542`, `4961`) | 4グループ(`±X, ±Z`)を `refreshSkirts()` (`4966-4980`) で可視切替 | `castShadow=false`, `receiveShadow=true` |
| **Cutout** | `LAYER_SCENE (0)` | `0.5` | `environment.material` (`engine.ts:8508`, `environment.ts:688-741`)（※注1） | `DoubleSide`（非葉背面はFSで`discard`）, `alphaTest=0.35`, `transparent=false`, `depthWrite=true` | `customDepthMaterial = depthMaterial` (`engine.ts:8513`) |
| **Translucent** | `LAYER_SCENE (0)` (`userData.preWater=true`) | `1` | `getTranslucentMaterial()` (`engine.ts:2003-2025`, `8524`) | `FrontSide`, `transparent=true`, `depthWrite=false`, `alphaTest=0.01` | `castShadow=false`, `receiveShadow=true` |
| **Water (Fluid)** | `LAYER_FLUID (1)` (`userData.fluid=true`) | `2` | `environment.water` (`environment.ts:1097`, `waterPass.ts:77-97`) | High/Ultra(2パス屈折): `transparent=false, depthWrite=true`。<br>Low/Med(単一パス): `transparent=true, depthWrite=false`（水中時は `CustomBlending` + `FrontSide` + `depthWrite=true` `waterPass.ts:218-227`） | `castShadow=false` |

> **注1**: `engine.ts:1986-2001` に `getCutoutMaterial()` が定義されているが、`mountChunk` (`engine.ts:8508`) は実際には `this.environment.material` を使用している。v7 での統一有無を再照合すること。

### 1.4 現行 Draw Call 構成・VAO/バインド切替ボトルネック

- 描画距離 `distance = 12`（ロード約450チャンク、フラスタム可視約180〜240チャンク）の標準シーンにおける地形Draw Call試算:
  - カラーパス: `solid` (180–240) + `cutout` (140–200) + `water` (40–100) + `translucent` (5–20) + `skirt` (20–40) = **約 385〜600 Draw Calls**
  - シャドウパス（1/4分割象限 or フル更新フレーム）: `solid` + `cutout` のキャスター = **約 80〜450 Draw Calls**
  - **合計**: 地形のみで **450〜1,050+ Draw Calls / frame**。
- 1 Draw Call ごとに Three.js `WebGLRenderer.renderBufferDirect` 内で VAO 切替・`modelMatrix`/`modelViewMatrix`/`normalMatrix` 更新・WebGL2 状態検証が発生。

### 1.5 フラスタムカリング・透過ソート・解放処理

- **フラスタムカリング**（`cullChunks` `engine.ts:8674-8872`）: Gribb-Hartmann 6平面判定を SoA 配列で実行。`visFluid` カウントを `this._visibleFluidCount` (`8843`) へ反映し、シャドウ領域内メッシュを `_shadowOnlyCasters` (`8844`) へ積む。Mobのホストチャンク可視性連動（`8845-8868`）は `host.solid.visible || ...` を参照。
- **透過ソート**（`sortVisibleTranslucentChunks` `engine.ts:8878-8901`）: カメラ移動距離² $\ge 0.0625$ で可視 `translucent` チャンクのクワッドをソートし、変化時のみ `idxAttr.needsUpdate = true`。
- **解放処理**（`disposeRing` `engine.ts:1944-1981, 30629-30648`, `disposeChunk` `4876-4958`, `clearChunks` `4775-4860`）: 時間予算制御付き循環FIFOで解放。

---

## 2. リージョン共有GPUバッファ（Region Arena）＋ `WEBGL_multi_draw` 設計

### 2.1 パス別バッチ対象と分離方針（透過厳密維持・動的品質切替）

| パス | Region Arena 対象 | 理由・方針 |
| --- | :---: | --- |
| **`solid`** | **対象（最優先）** | 全チャンクに存在し最大Draw Call源。不透明・順序非依存。カラー＋シャドウ両パスをバッチ化。 |
| **`cutout`** | **対象（第2優先）** | 葉・草花・柵等。`alphaTest` による不透明深度書込（順序非依存）。カラー＋シャドウ両パスをバッチ化。 |
| **`water`** | **条件付き対象** | **High/Ultra（`waterPass.enabled === true`）**: 不透明屈折＋`depthWrite=true` のため完全バッチ可能。`RegionProxyMesh` に必ず `layers.set(LAYER_FLUID)` と `userData.fluid = true` を設定する（`waterPass.ts:164` の `LAYER_LATE` 誤分類防止）。<br>**Low/Medium（`waterPass.enabled === false`）**: 半透明ブレンドのため個別 `THREE.Mesh` 維持。<br>**品質動的切替対応**: 設定で High ↔ Low 切替時に `water` パスのリージョン ↔ 個別 `Mesh` を再構築する `Engine.rebuildWaterBatchMode()` を実装（`chunks` 内の `chunk.data` / キャッシュ済み `water` メッシュを再投入）。 |
| **`skirt`** | **任意（Phase 2）** | Phase 1は個別Mesh維持（20–40 Draw Calls）。 |
| **`translucent`** | **対象外（個別Mesh維持）** | **厳密なバックトゥフロント描画順序が必須**。チャンク間距離ソート＋クワッド単位ソート（`sortVisibleTranslucentChunks`）を無改変維持する（A-5 側へもこの契約で統一）。 |

### 2.2 リージョン粒度・座標系・A-3 (`O-14`) フロントトゥバック統合

- **リージョン粒度**: **4×4 チャンク（64m × 64m）× パス別**（`rx = cx >> 2`, `rz = cz >> 2`）。
- **リージョン原点とシェーダ互換性**: 代理メッシュ（`RegionProxyMesh`）の位置を `(rx * 64, 0, rz * 64)`、`matrixAutoUpdate = false` に固定し、頂点/クワッド座標へリージョン内オフセット `ox = (cx - (rx << 2)) * 16`, `oz = (cz - (rz << 2)) * 16` を加算して焼き込む。これにより `vWorldPos`・シャドウ・風揺らぎが既存シェーダと完全等価になる。
- **A-3 `O-14`（フロントトゥバック順）との統合契約（`review_r1_a5_on_a3.md` C-2 解消）**:
  - 16チャンクを1リージョンへ統合するとチャンク単位の `Mesh.renderOrder` が無効化されるため、A-2 と A-3 `O-14` を以下の2階層で統合する：
    1. **リージョン間順序**: `cullChunks()` で `solid` リージョンの `RegionProxyMesh.renderOrder` をリージョン中心とカメラの水平距離に応じて `-0.49 〜 -0.01` に設定し、Three.js のオブジェクトソートで近いリージョンから先に描画させる。
    2. **リージョン内順序**: `cullChunks()` 内で可視チャンク／セクションを `countsList` / `offsetsList` に積む際、**16チャンク（または可視スロット）をカメラ距離昇順（Front-to-Back）に簡易バケットソートして格納**する。これにより 1 回の `multiDrawElementsWEBGL` 内部でも手前→奥の順に発行され、Early-Z / Apple TBDR HSR 効率を最大化する。

### 2.3 A-1 圧縮Quad (20B/24B) との統合アーキテクチャ & フォールバック形式（C-2 解消）

WebGL2 には `multiDrawArraysInstancedWEBGL` が存在せず（`WEBGL_multi_draw_instanced_base_vertex_base_instance` は Safari/モバイル対応率が低く不採用）、A-1 の「20B/quad 非インデックス Instanced」のままでは `WEBGL_multi_draw` に乗らない。よって A-1・A-2 統合アーキテクチャとして **以下の2レイアウトを定義し、`?regionLayout=vtf24|vbo40` で実機 A/B 比較の上、主方式を確定** する。

#### レイアウト A（A-1統合主候補）: 静的共有クワッドIBO ＋ `RGBA32UI` 頂点プル（`multiDrawElementsWEBGL` 対応）
- **概要**: A-1 の圧縮 Quad（20B を 16B/テクセル境界に揃えた **24B = 6×`uint32`、または `RGBA32UI` 1.5テクセル/quad → パディング込み 24B/quad = `RGBA32UI` 1.5テクセルではなく、`RGBA32UI` 2テクセル = 32B/quad、もしくは `R32UI` / `RG32UI` 3テクセル = 24B/quad**）を 2D `WebGLTexture` に格納し、Vertex Shader で `gl_VertexID >> 2`（4頂点/quad）から `texelFetch` で復元する。
  - **具体的には `RG32UI`（8B/テクセル）× 3テクセル/quad = 24 B/quad（無駄ゼロ・A-1 §2.2 の 24B 整列変種 `w0..w4` + `pad` とビット配置完全一致）** を採用する。
  - **インデックス共有（VRAM 1.5MB 固定・全リージョン共有1本）**: 全リージョンで **1本の静的共有 `Uint32Array` クワッドIBO**（`[0,1,2, 0,2,3, 4,5,6, 4,6,7, ...]`、最大 65,536 quads/region）を共有する。
  - **描画**: `gl_VertexID` は連続する `baseQuad * 4 .. (baseQuad + quadCount) * 4 - 1` を指すため、スロットを `quadOffset` で管理し、`multiDrawElementsWEBGL(gl.TRIANGLES, countsList, 0, gl.UNSIGNED_INT, offsetsList, 0, drawCount)`（`counts[i] = quadCount * 6`, `offsets[i] = quadOffset * 6 * 4` バイト）を1回呼ぶだけで **A-1 圧縮Quad と A-2 `WEBGL_multi_draw` が完全両立** する。
  - **対角線フリップ**: 静的共有 IBO を使う場合でも、A-1 の `flip` ビット（`w1` bit 29）は Vertex Shader 内でローカル頂点番号 `v = uint(gl_VertexID) & 3u` に対し `flip == 1u` なら `(v + 1u) & 3u` へ 1命令でローテートすることで、`[0,1,2, 0,2,3]` が `[1,2,3, 1,3,0]`（＝対角線フリップ後 `(0,1,3), (1,2,3)` と同一対角線）へ等価変換され、**静的IBOのままフリップ完全互換** となる！

#### レイアウト B（特殊形状 & 旧モバイルVTF低速時フォールバック）: 40B/vertex インターリーブVBO + `Uint32` IBO
- **対象**:
  1. A-1 で圧縮対象外となる **特殊形状ストリーム**（階段・柵・草花・レッドストーン等の `solidSub` / `cutoutSub`）および `water`（1頂点あたり異なる水位/流速を持つため）。
  2. 旧モバイル GPU（Adreno 5xx / Mali-G52 等）でレイアウト A の Vertex Texture Fetch (`texelFetch`) レイテンシが VBO フェッチより遅い場合の実機フォールバック。
- **頂点構造（40 B/vertex、4B整列）**: `position` (F32×3, 12B) + `uv` (F32×2, 8B) + `color` (U16×3 norm, 6B) + `tile` (U16, 2B) + `wind` (U16 norm, 2B) + `aLight` (U16×2 norm, 4B) + `normal` (I8×3 norm, 3B) + `pad` (3B)。
- **インデックス**: `GL_UNSIGNED_INT`（4B/index）。アップロード時にスロットの `baseVertex` を CPU 側スクラッチ配列で事前加算して `gl.bufferSubData` 書き込む。

### 2.4 サブアロケータ・断片化対策・VRAM上限・3フレーム遅延解放（H-2, M-2 解消）

#### (1) アリーナアロケータと 3フレーム遅延解放フェンス（M-2 解消）
- 各 `RegionPassBuffer` はフリーリスト（`offset` 昇順・Best-Fit・隣接結合 Coalescing）を持つ。
- **3フレーム遅延解放（Triple Buffering 対応）**:
  - スロット削除・更新時の旧レンジは `retireFrame = currentFrame + 3`（ANGLE Metal/Vulkan コンポジタの Triple Buffering を考慮した安全側 3 フレーム遅延）として `pendingFrees` に積む。
  - 毎フレーム先頭 `beginFrame(currentFrame)` で `retireFrame <= currentFrame` となったレンジを `freeList` へ戻して Coalescing する。
- **GPU-to-GPU 成長 (`grow`)**: 容量不足時は `nextCap = Math.max(cap * 1.5, used + reqCount)`（4096単位アライン）で新バッファを確保し、`gl.copyBufferSubData`（レイアウトAの `RG32UI` テクスチャ時は FBO+`copyTexSubImage2D` または PBO/再移住）でコピー後に旧バッファを破棄。

#### (2) 断片化解消の「再移住方式」と 96MB VRAM ハード予算管理（H-2 解消）
- **CPU側 `localIndices` 9.6MB 常駐と瞬間2倍VRAMスパイクの廃止**:
  - 従来の「GPU-side コンパクション（新旧バッファ同時確保で瞬間2倍VRAM）＋CPU側 `localIndices` 常駐」は **廃止** する。
  - 代わりに **「リージョン再移住（Re-migration）」** を採用：
    - リージョンの `fragRatio > 0.40 && freeRatio > 0.30` となった場合、そのリージョンを `remigrating = true` とマークし、新規割り当てを受け付けない。
    - 生存しているチャンク／セクションを低優先度（`bgRemesh` 相当、フレームあたり最大1チャンク）で新リージョンへ再割り当て・再アップロードし、全スロットが移住して `slots.size === 0 && pendingFrees.length === 0` になった時点で旧リージョンを丸ごと `dispose()` する。
    - これにより **CPUヒープ二重保持ゼロ** かつ **1リージョン分の瞬間スパイクも抑制** できる。
- **VRAM 実効ハード閾値と 96MB 超過時退去ポリシー**:
  - モバイル/iPad: 絶対上限 96 MB に対し、成長時一時バッファ分（最大 1 リージョン ~16 MB）を見込んだ **実効ハード閾値 = 80 MB**。
  - デスクトップ: 絶対上限 256 MB に対し、**実効ハード閾値 = 224 MB**。
  - **超過時の段階的退去（Eviction Policy）**:
    1. **Level 1 (`> 80%` of 実効上限)**: カメラから最遠かつ占有率 `< 0.35` のリージョンを優先的に縮小（Shrink）または再移住。
    2. **Level 2 (`> 100%` of 実効上限 = 80 MB / 224 MB)**: 新規 `RegionArena` 割り当てを一時停止し、最遠リージョンのチャンク群を `effectiveRenderDistance` 自動1段階ダウングレード（例: `12 → 11`）で通常アンロード経路へ流して確実に VRAM を解放する（視界内チャンクの突然の穴空きや OOM クラッシュを防止）。
- **長時間リーク防止**: `activeGLBuffers`, `activeGLTextures`, `activeGLVAOs` カウンタを常時追跡し、`clearChunks()` / `Engine.dispose()` 後に全カウンタ `=== 0` を保証。

### 2.5 明示的レンダーパス統合と Three.js ステート復元（C-1, H-1, H-4 解消）

#### (1) カラーパス（`RegionProxyMesh.onAfterRender`）と シャドウパス（明示的フック）の分離
Three.js `0.187.0` の `WebGLShadowMap.renderObject` は `onAfterRender` を呼ばない（C-1）ため、カラーパスとシャドウパスを以下の通り明確に分離する：

1. **カラーパス（`RegionProxyMesh` + `onAfterRender`）**:
   - 各リージョン×パスに `RegionProxyMesh` を生成し、Three.js の正規レンダーリスト（`solid: -0.49..-0.01`, `cutout: 0.5`, `water: 2`）に組み込む。
   - `RegionProxyMesh.geometry` には共有 `DEGENERATE_TRIGGER_GEO`（面積0三角形1個）を割り当て、Three.js に `useProgram`・全Uniform（`modelMatrix`, `uAtlasArray`, `uTileFlags`, シャドウマップ, `uTime`）・深度/ブレンド/ポリゴンオフセットを設定させた直後の `onAfterRender(renderer, scene, camera, geometry, material)` で `multiDrawElementsWEBGL`（または Tier 2 結合 `gl.drawElements`）を発行する。
   - `RegionProxyMesh.castShadow = false` とし、`WebGLShadowMap` 側の無駄なダミー三角形走査をスキップする。
2. **シャドウパス（`Environment` 明示的フック・C-1 / H-4 解消）**:
   - `environment.ts:1446-1460` の `shadowMap.render` ラッパーおよび `environment.ts:1835-1869` の `drawSplitSlice` 内で、`threeShadowRender(...)` 完了直後（同じシャドウマップ FBO・viewport・scissor が有効な状態、またはフルシャドウ時は `sun.shadow.map` を一時再バインド）に **`regionArena.renderShadowPass(renderer, lightCamera, { solidDepthMaterial, cutoutDepthMaterial, splitSlice })`** を明示呼び出しする。
   - `renderer.autoClear = false` で実行するため、モブやブロックエンティティの影が既描されたシャドウマップに、フラスタム内外すべてのシャドウ対象リージョン（`reg.shadowDrawCount > 0`）を 1 回/リージョンの `multiDrawElementsWEBGL` で合成する。これにより `_shadowOnlyCasters` 抜け（H-4）も構造的にゼロになる。

#### (2) `gl.getParameter` 排除とステートキャッシュ完全復元（H-1 解消）
- **毎フレーム `gl.getParameter` 呼び出しを完全廃止**:
  - `WebGLProgram` の取得は、Three.js 内部キャッシュ（`renderer.properties.get(material)?.currentProgram?.program`、※v7照合対象）または初回 `onAfterRender` 時のみ取得して `RegionPassBuffer` へキャッシュする。毎フレーム・毎リージョンの `gl.getParameter(gl.CURRENT_PROGRAM)` / `gl.VERTEX_ARRAY_BINDING` は一切呼ばない。
- **VAO / `GL_ARRAY_BUFFER` 非汚染プロトコル**:
  - VAO 構築時のみ `gl.bindVertexArray(regionVao)` → `gl.bindBuffer(gl.ARRAY_BUFFER, vbo)` → `vertexAttribPointer` → `gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo)` → 完了直後に **`gl.bindVertexArray(null)` かつ `gl.bindBuffer(gl.ARRAY_BUFFER, null)`** を実行（`ARRAY_BUFFER` バインディングはグローバルステートのため必ず `null` 戻し）。
  - 描画終了時は `gl.bindVertexArray(null)` を呼び、Three.js の VAO ステートキャッシュを軽量リセット（`renderer.state.unbindVAO?.()` または `renderer.state.buffers` 非破壊の最小リセット）して、後続の通常 `Mesh` 描画への干渉をゼロにする。

### 2.6 `cullChunks()` との統合（フラスタムカリング・`visFluid`・距離ソート）

1. フレーム先頭で全リージョンの `drawCount = 0`, `shadowDrawCount = 0` をリセット。
2. `cullChunks()`（`engine.ts:8674`）の SoA 6平面判定を実行。
3. 可視チャンク／セクションについて、所属リージョンの `visibleEntries` 一時バッファへ `{ slot, dist2 }` を積む（ゼロアロケーション固定長配列）。
   - `water` リージョンが可視の場合、`visFluid++` を確実に実行し `this._visibleFluidCount = visFluid`（`engine.ts:8843`）を更新する（H-3 解消）。
4. **リージョン内 Front-to-Back ソート（A-3 `O-14` 統合）**: `solid` パスはリージョン内の `visibleEntries`（最大16チャンク）を `dist2` 昇順に挿入ソートしてから `countsList` / `offsetsList` へ詰める。
5. 各リージョンの `proxyMesh.visible = (reg.drawCount > 0)`、および `solid` の `proxyMesh.renderOrder = -0.49 + 0.48 * clamp(minDist / maxDist, 0, 1)` を更新する。
6. シャドウフレーム時は `inShadow` 判定で `shadowCountsList` / `shadowOffsetsList` を構築（`renderShadowPass` が直接参照）。

### 2.7 担当A-5（セクション更新）連携インタフェース

A-5 との Phase 2 レビュー合意に基づき、論理キー `(cx, cz, sy, pass)` のみでやり取りする契約を確定する（`translucent` は対象外）。

```ts
export type RegionTerrainPass = 'solid' | 'cutout' | 'water';

export interface RegionSlotPayload {
  cx: number;
  cz: number;
  /** チャンク全体メッシュ時は -1、A-5セクション単位時は 0..23 */
  sy: number;
  pass: RegionTerrainPass;
  /** レイアウトB時は PackedMesh、レイアウトA時は A-1 PackedQuad 24B配列 */
  mesh: PackedMesh | Uint32Array;
  quadCount?: number;
  minY: number;
  maxY: number;
}

export interface IRegionArenaManager {
  readonly tier: 'multidraw' | 'shared-vao-coalesced' | 'legacy-disabled';
  beginFrame(frameId: number, budgetMs?: number): void;
  upsertSlot(payload: RegionSlotPayload): boolean;
  removeSlot(cx: number, cz: number, sy: number, pass: RegionTerrainPass): void;
  removeChunk(cx: number, cz: number): void;
  resetVisibleLists(): void;
  renderShadowPass(
    renderer: THREE.WebGLRenderer,
    lightCamera: THREE.Camera,
    opts: { solidDepthMaterial: THREE.Material; cutoutDepthMaterial: THREE.Material }
  ): void;
  clearAll(): void;
  onContextLost(): void;
  getStats(): RegionArenaStats;
}
```

### 2.8 非対応環境（iOS Safari / iPad 等）のゼロ劣化フォールバック & Coalesced Draw（M-1 解消）

| ティア | 判定条件 | 描画方式 | Draw Calls | 備考 |
| --- | --- | --- | :---: | --- |
| **Tier 1** | WebGL2 + `WEBGL_multi_draw` 有効 | Region Arena + `multiDrawElementsWEBGL` | **1 / Region / Pass** | PC Chrome/Edge/Firefox、対応Android |
| **Tier 2** | WebGL2 + `WEBGL_multi_draw` 非対応（iOS Safari / iPad） | **同一 Region Arena** + 1回VAOバインド後の **Coalesced `gl.drawElements`** | チャンク単位以下 | **M-1対策**: A-5（24セクション）統合時、リージョン内で IBO オフセットが連続する可視スロット（`prevEnd === curStart`）を 1 回の `gl.drawElements` に結合して発行。さらにセクション割り当て時に同一チャンクのスロットを隣接配置し結合率を高め、Draw Call 爆発を防止。 |
| **Tier 3** | WebGL1 / `environment.failed` / `?regionBatch=0` | 現行個別 `THREE.Mesh` パス | 現行同等 | 完全安全フォールバック |

---

## 3. WebGPU 別バックエンドの小規模比較設計（全面移行禁止）

本番 `engine.ts` / `environment.ts` には混ぜず、独立ハーネス（`?bench=webgpu-terrain`）上で同一ワールド頂点ダンプを用い、(A) 現行個別Mesh / (B) WebGL2 Region+`multiDraw` / (C) WebGL2 Region+Coalesced `drawElements` / (D) WebGPU `drawIndexedIndirect` + `RenderBundle` を比較するプロトコルのみ定義する。`(B)` が `(A)` 比で CPU 提出時間 40% 以上削減かつ `< 1.5ms` を達成すれば WebGPU 移行は不要（ROI 低）と判断する。

---

## 4. 等価性・性能 A/B 検証計画

- **切替フラグ**: `?regionBatch=0|1`, `?multidraw=0|1`, `?regionLayout=vtf24|vbo40`
- **視覚等価性検証（8視点 + 動的切替）**:
  1. 通常地形＋遠景（`O-14` Front-to-Back 順の有効性含む）
  2. 密林・葉（`cutout` `DoubleSide` 背面・風揺らぎ）
  3. 水面・水中境界（High/Ultra 2パス屈折・`_visibleFluidCount > 0` 検証 vs Low/Med 単一パス、**High ↔ Low 動的設定変更テスト**）
  4. 多重透過ブロック（`translucent` 個別Meshのバックトゥフロント順序）
  5. **フルシャドウ & 分割4象限シャドウ**（`renderShadowPass` 明示フックによるフラスタム外 `_shadowOnlyCasters` の影投影検証）
  6. 即時編集・A-5セクション部分更新（3フレーム遅延解放のチラつきゼロ確認）
  7. ディメンション切替（`clearAll()` 後リークゼロ）& `webglcontextlost`/`restored` 復元
  8. `gpuDiag.ts` の「地形無し」「水・半透明無し」ステップ互換性
- **性能・長時間リーク基準**:
  - Draw Calls: Tier 1 で地形 Draw Call **70%以上削減**。
  - CPU提出時間（`perfDebug.ts` `render-submit`）: Tier 1 平均 **35%以上削減**、Tier 2（A-5連携下でも）**悪化ゼロ（理想15%以上削減）**。
  - GPU時間（`GpuTimer`）: ±3%以内（レイアウトA vs Bの実測で速い方を採用）。
  - 長時間飛行リーク（30分直線＋15分周回）: モバイル **80MB実効上限（96MB絶対上限）** 遵守、`activeGLBuffers` / `activeGLVAOs` 単調増加なし、`clearChunks()` 後 0。

---

## 5. `engine.ts` / `environment.ts` 担当関数分離表と v7 再照合チェック項目

### 5.1 担当関数分離表

| ファイル・関数 | 参照行番号 | 担当A-2の変更内容 | 競合回避方針 |
| --- | --- | --- | --- |
| `engine.ts`: `Chunk` 型 / `constructor` | `183-236`, `2523-2548` | `_regionHandles` 追加、`RegionArenaManager` 生成、ContextLost 接続 | 最小追記のみ |
| `engine.ts`: `clearChunks` / `disposeChunk` / `dispose` | `4775-4860`, `4876-4958`, `32234-32285` | `regionArena.clearAll()` / `removeChunk()` / `dispose()` 接続 | `EMPTY_CHUNK_GEO` 共有保護で既存と非衝突 |
| `engine.ts`: `mountChunk` / `cullChunks` | `8385-8615`, `8674-8872` | リージョン投入分岐、`visFluid` 加算、Front-to-Back `counts`/`offsets` 構築、`O-14` `renderOrder` 設定 | SoA 6平面計算本体は無変更。A-3/A-5 とフック共有 |
| `engine.ts`: `rebuildWaterBatchMode`（新規） | — | 品質設定 High ↔ Low 変更時の `water` リージョン ↔ 個別Mesh切替 | 設定変更ハンドラから1行呼び出し |
| `environment.ts`: `shadowMap.render` / `drawSplitSlice` | `1444-1460`, `1835-1869` | `threeShadowRender` 直後に `regionArena.renderShadowPass(...)` 明示呼び出し | `autoClear=false` + RT/scissor 復元でモブ影と完全共存 |
| `src/game/gpuDiag.ts` | `43-51` | `RegionProxyMesh` を `terrain`/`fluids` `hider` に追加 | 2行追加のみ |

### 5.2 v7 実物取得後の再照合チェック項目

- [ ] `minecraft-web-r15-reviewed-v7-verified-source.zip` (SHA256 `f935cc46...`) の一致確認と `three` バージョン確認。
- [ ] Three.js `WebGLShadowMap.render` および `environment.ts:1444-1460, 1835-1869` のラッパー構造確認。
- [ ] `renderer.properties.get(material)?.currentProgram` の内部プロパティ名（`three@0.187.0` 等）と `renderer.state.unbindVAO` の有無確認。
- [ ] A-1（24B Quad / 特殊形状分離）および A-5（`IRegionArenaManager` 呼び出し）との型定義最終確定。
- [ ] `cullChunks()` 内の `_visibleFluidCount`、Mob可視性連動、および `A-3` `O-14` の `renderOrder` 値域（`-0.49..-0.01`）の最終突き合わせ。
