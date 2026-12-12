# 【Phase 2 独立敵対的レビュー Round 2】A-1 改訂版設計書（Rev.2）監査（担当 A-5 視点）

- **監査対象**: `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a1_packed_quad_design.md`（Rev.2）
- **照合ドキュメント・ソース（読み取り専用）**:
  - `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a2_region_multidraw_design.md`
  - `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a5_section_dirty_worker_design.md`（Rev.2）
  - `/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/`（`src/game/engine.ts`, `src/render/environment.ts`）
- **監査日**: 2026-12-11
- **総合判定**: **要修正（Critical 2件 / High 3件 / Medium 2件 / Low 1件）**
  - Round 1 指摘（`cullChunks` 統合、`skirt` 現行維持、`webglcontextlost` 復元、`gl_VertexID` LUT ビットパック化、`centroid vMapUv`、バイオーム中心座標復元＋sRGB 直書換、`registerClonedMaterial`）は設計書上概ね反映された。
  - しかし、**A-2 統合（Mode B1 `RGBA32UI` 案）と A-2 実設計（40B/vertex VBO）の乖離**、**A-5 セクション部分更新との `SectionMeshResult` / Mode A 両立契約の欠落**、および **`releaseCpuAfterUpload` と `translucent` 透過ソートの衝突** が残存しており、実装前の契約確定が必須である。

---

## 1. Critical（他担当契約との正面衝突・実装前確定が必須）

### [C-1] A-2 統合 Mode B1（`RGBA32UI` テクスチャプール＋`texelFetch`）と A-2 実設計（40B/vtx Region Arena）の非整合
- **該当箇所**: A-1 §2.7 Mode B1/B2（L217–223）、§5 `geometry()`（L267）
- **対照根拠**: `a2_region_multidraw_design.md` §2.3–2.5, §2.7（`IRegionArenaManager`, 40 B/vertex インターリーブ VBO + `Uint32Array` IBO）
- **問題内容**:
  1. A-1 §2.7 は **Mode B1（`RGBA32UI` テクスチャプール + 共有静的 Quad IBO + `gl_VertexID >> 2` 頂点プル `texelFetch`）** を「第一候補」としているが、A-2 設計書には `RGBA32UI` テクスチャプール、共有静的 Quad IBO、`texelFetch` シェーダのいずれも存在しない。A-2 の `IRegionArenaManager.upsertSlot` は `mesh: PackedMesh` を受け取り 40 B/vertex VBO + `Uint32Array` IBO（`baseVertex` 事前加算）へ書き込む単一アーキテクチャである。
  2. A-1 の 20 B/quad（`5 × uint32`）は `RGBA32UI`（`4 × uint32 = 16 B`）に収まらないため、A-1 L222 は「`RGBA32UI × 2` テクセル等、または `16B+4B`」と仕様が未確定のまま残っている（`RGBA32UI × 2` なら 32 B/quad で +60% 浪費、`16B+4B` なら 2 テクスチャ・2 `texelFetch` が必要）。さらに 2D テクスチャ最大幅（4096 等）に伴う 2D インデックス変換や、リージョンコンパクション時のテクスチャ再配置仕様も A-2 に存在しない。
  3. **`solidPacked` と `solidSub` のリージョン内混在が未定義**: 圧縮逸脱・特殊形状が `solidSub` / `cutoutSub` (`PackedMesh`) へ分離されるため、Mode B1 を採ると 1 リージョン・1 パス内に `solidPacked`（`RGBA32UI` + `packedSolidMaterial`）と `solidSub`（40B VBO + `solidMaterial`）の **2 系統の `RegionProxyMesh` と 2 回の `multiDraw`** が必要になるが、A-1・A-2 双方にその記述がない。
- **是正案**:
  - Phase 3 統合の基本ラインを **Mode B2（Worker→Main 転送は 20 B/quad で -87.5% を維持し、A-2 `upsertSlot` 投入時に 40B/vtx リージョン VBO へ展開）** として第一候補に格上げし、Mode B1 は A-2 側の `RGBA32UI` アリーナ契約・`Sub` 分離を別 RFC で合意するまで「将来実験案」へ降格すること。

### [C-2] A-5 セクション部分再生成との `SectionMeshResult` / Mode A 統合契約の欠落
- **該当箇所**: A-1 §2.7（L215–223）、§5 `buildSectionGeometry()`（L275:「触らない」）
- **対照根拠**: `a5_section_dirty_worker_design.md`（Rev.2）§2.4.3（`SectionMeshResult`）、§2.5、§4.2（`IRegionArenaManager.upsertSlot({ cx, cz, sy, pass, mesh })`）
- **問題内容**:
  1. A-1 は「`buildSectionGeometry()` は A-5 領域のため触らない」とする一方、A-5 の `SectionMeshResult` は `solid / cutout / water / translucent` 各レイヤを `PackedMesh` として返す契約になっており、A-1 の `solidPacked` / `solidSub` / `cutoutPacked` / `cutoutSub` との型・データ受け渡し契約が定義されていない。
  2. 特に **Mode A（チャンク個別 Instanced 描画）と A-5（24セクション部分更新）を同時有効化した場合の挙動が未定義** である。Mode A で 1 セクションだけ再生成した際、チャンク全体の `InstancedInterleavedBuffer` を再結合して作り直すのか、それともセクション単位 `InstancedBufferGeometry` にするのか（その場合 Draw Call が増える）が設計書から抜け落ちている。
- **是正案**:
  - A-5 の `SectionMeshResult` に `solidPacked?: PackedQuadBuf` / `cutoutPacked?: PackedQuadBuf`（または `PackedMesh | PackedQuadChunk`）を追加する統合型定義を §2.7 または §5 に明記し、Mode A + A-5 併用時は「チャンク単位キャッシュ再結合 or セクション単位 `upsertSlot`（Mode B2 時）」の責務を確定すること。

---

## 2. High（実行時クラッシュ・描画破綻・シェーダコンパイルエラーの懸念）

### [H-1] `releaseCpuAfterUpload` (`onUploadCallback`) による `translucent` 透過ソート破壊
- **該当箇所**: A-1 §2.6.3（L211–213）、§5 `_onWebglContextRestored()`（L271）
- **実コード根拠**: `src/game/engine.ts:8878–8901`（`sortVisibleTranslucentChunks`）、`a5_section_dirty_worker_design.md` §2.5.2
- **問題内容**:
  - `sortVisibleTranslucentChunks()` (`engine.ts:8885–8898`) はカメラ移動時に毎回 `geom.getAttribute('position').array` と `geom.getIndex().array` を CPU 側で読み書きし、`sortTranslucentQuadsChanged` により `idxAttr.needsUpdate = true` で IBO を再アップロードする。
  - A-1 §2.6.3 は `releaseCpuAfterUpload` の有効化条件として `_onWebglContextRestored` 復元のみを挙げているが、**`translucent` レイヤ（Phase 1 では現行 `PackedMesh` 維持、A-5 でもチャンク単位 `BufferGeometry` 維持）の `position` および `index` 配列を `onUploadCallback` 解放対象から明確に除外**しないと、初回アップロード直後に透過ソートが機能停止または例外送出する。
- **是正案**: `onUploadCallback` の適用対象を `solid` / `cutout` / `water`（および `skirt`）に限定し、`translucent` の `position` / `index` は解放禁止（または Phase 2 圧縮化後もソート用軽量メタデータを保持）と明記すること。

### [H-2] `packedSolidDepthMaterial` の `onBeforeCompile` 要件と影パスの仕様不足
- **該当箇所**: A-1 §1.4（L88）、§2.5.2（L191–193）
- **実コード根拠**: `src/render/environment.ts:1036–1073`（`depthMaterial` vs `solidDepthMaterial`）
- **問題内容**:
  - 先行別版 `environment.ts:1069–1073` の `this.solidDepthMaterial` は通常の `position` 属性を持つため **`onBeforeCompile` を一切持たない素の `MeshDepthMaterial`** である。
  - A-1 は `packedSolidDepthMaterial` と `packedCutoutDepthMaterial` を新設するとしているが、`packedSolidDepthMaterial` にも `gl_VertexID` + 圧縮 Quad 属性から頂点座標 `transformed` を復元する `onBeforeCompile`（および固有 `customProgramCacheKey`）を実装しなければ、影パスで Solid 地形の影が描画されない（または原点に潰れる）。
  - また `packedCutoutDepthMaterial` は `environment.ts:1043–1065` と同等に **`centroid vMapUv` + `uAtlasArray` / `vTile` アトラスサンプリング（`alphaTest: 0.35`, `DoubleSide`）** の注入が必須である点を §2.5.2 に明記すべき。

### [H-3] `position` 属性レス `InstancedBufferGeometry` における `three@0.187.0` 描画・シェーダエラーリスク
- **該当箇所**: A-1 §2.5.1（L179–188）、§2.5.2（L192–194）
- **実コード根拠**: `src/render/environment.ts:750–753`
- **問題内容**:
  1. `environment.ts:752` の風揺れ式は `vec2 windPos = (modelMatrix * vec4(position, 1.0)).xz;` と記述されており、`position` 属性が存在しない `InstancedBufferGeometry` ではシェーダ内で `position` 未定義（またはゼロ固定）となる。`packedCutoutMaterial` では必ず復元後の `transformed` を使う `vec2 windPos = (modelMatrix * vec4(transformed, 1.0)).xz;` へ差し替える必要がある。
  2. `aTriVert` を廃止して `attributes.position` を持たない `THREE.InstancedBufferGeometry` を `three@0.187.0` で描画する場合、`geometry.setDrawRange(0, 6)` の明示が必須か、`WebGLRenderer.renderBufferDirect` が `position` 不在時に `drawArraysInstanced(..., 0, 6, instanceCount)` を正しく発行するか（`frustumCulled = false` 設定含む）を §2.5.1 に要件として明記すべき。

---

## 3. Medium（エッジケース・整合性の曖昧点）

### [M-1] `receive()` ガード（`engine.ts:8344`）および `cullChunks()` Mob 可視性判定の抜け
- **該当箇所**: A-1 §5 `receive()`（L272）、`cullChunks()`（L269）
- **実コード根拠**: `src/game/engine.ts:8344, 8856`
- **問題内容**:
  1. `engine.ts:8344` は `if ((!m.data && !m.meshOnly && !m.isEmpty) || !m.solid || !m.water)` であり、A-1 L272 は「`m.solidPacked` 許容条件追加」としている。しかし、階段や柵等のみで構成され `solidPacked` が空（`quadCount === 0`）・`solidSub` のみ存在するチャンクも考慮し、`(!m.solid && !m.solidPacked && !m.solidSub)` を許容する形にしないとチャンクが無限再キューイングされる。
  2. `cullChunks()` 末尾の Mob 可視性連動（`engine.ts:8856`）は `host.solid.visible || host.water.visible || ...` を参照している。`solidPacked` のみのチャンクや `solidSub` のみのチャンクで `host.solid` がダミー `EMPTY_CHUNK_GEO`（非表示）のままにならないよう、`c.solid` に `solidPacked`（空なら `solidSub`）を割り当てるか、Mob 可視性判定側にも `solidSub` / `cutoutSub` を含める契約を §2.4 / §5 に明記すべき。

### [M-2] `applyBiomeBlendTintPacked` におけるターゲット sRGB 直書換の適用前提条件
- **該当箇所**: A-1 §2.6.2（L208–210）、§4.1（L242）
- **実コード根拠**: `src/game/engine.ts:8060–8086`
- **問題内容**:
  - 現行 `applyBiomeBlendTint` (`engine.ts:8065–8081`) は `tgtRgb / baseRgb` の**比率乗算**を行っているのに対し、A-1 Rev.2 は「ターゲット sRGB 8-bit 値を直接 `w2..w4` へ上書き」する設計へ変更した。
  - これは該当面のベース頂点色が「純粋なバイオーム色（白ベース × バイオーム Tint）」のみで構成されている場合には無劣化で高速だが、仮にバイオーム以外の固定乗算色（例: 赤み・暗色補正が事前に乗ったテクスチャ面）が混在するとその色成分が上書き消失する。直書換が許される条件（`applyBiomeBlendTint` 対象 Quad の事前色が純粋バイオーム色のみであること）を明記し、§4.1 の等価性テストで該当ブロック全種を検証対象に含めるべきである。

---

## 4. Low（表記ルール統一）

### [L-1] GPU Timer 非対応環境における「未検証」表記の厳格化
- **該当箇所**: A-1 §4.3 表（L259）
- **問題内容**: L259 は「推測補完せず『未計測 (unsupported)』と明記」としているが、チーム横断の監査ルールに従い、**「未検証（未計測: EXT_disjoint_timer_query_webgl2 unsupported）」** と明記する形式へ統一すること。
