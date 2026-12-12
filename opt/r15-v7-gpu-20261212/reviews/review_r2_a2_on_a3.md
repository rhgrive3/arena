# Phase 2 独立敵対的レビュー Round 2: A-2 → A-3 改訂版設計書監査

- **レビュー対象**: `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a3_renderpass_postfx_design.md`（改訂版）
- **監査担当**: A-2（リージョン共有GPUバッファ・`WEBGL_multi_draw`）
- **照合対象**:
  - `design_outputs/a2_region_multidraw_design.md`（Rev.2）
  - `ref_readonly_r15_mob_safe/source/src/render/environment.ts`, `waterPass.ts`, `postfx.ts`, `game/engine.ts`（読み取り専用）
- **総合判定**: **条件付き承認（Critical 1件 / High 3件 / Medium 2件 / Low 1件）** — Round 1 の主要指摘（`O-14`、G-INV、G-BLOOM、`O-2a`/`O-2b` 分離、`O-8` 奇数解像度）は大幅に改善されたが、**`O-12` の `sun.castShadow = false` による End/Nether/夜間ディレクショナル影消失（Bit-exact 違反）** と **A-2 Rev.2 の `renderShadowPass` フックとの統合記述漏れ** が残存している。

---

## 1. Critical（実装前に是正が必要）

### [C-1] `O-12` における `sun.castShadow = false` が Nether / End / Overworld 夜間の影を消滅させる（Bit-exact 違反）
- **該当箇所**: A-3 設計書 §3.3 `O-12` (L172)、§4.1 合格基準 (L204: `Bit-exact` 分類)
- **実コード根拠**: `src/render/environment.ts:1433, 1959-1965, 2020`, `src/game/engine.ts:31335`
- **問題の詳細**:
  1. A-3 `O-12` は「`dimension !== 'overworld'` または `sinA <= -0.02`」のとき `uShadowK == 0` かつ影寄与ゼロとみなし、`this.sun.castShadow = false` かつ Shadow Pass を完全スキップする設計としている。
  2. しかし実コード `environment.ts:2020` を確認すると、`this.sun.intensity` は**決して 0 ではない**：
     - Overworld 夜間（`effDay = 0`）: `sun.intensity = 0.06`
     - **Nether**: `sun.intensity = 0.35`
     - **End**: `sun.intensity = 0.70`
  3. Three.js の `MeshLambertMaterial`（モブ・プレイヤー・エンティティ・地形の `solidMaterial`/`material`）は `uShadowK`（シェーダパック風の追加青み影）とは独立に、**Three.js 標準の `USE_SHADOWMAP` により `sun.intensity` の直接光を `sun.shadow.map` で遮蔽（`sun.castShadow === true` 時）** している。
  4. したがって、Nether（強度 0.35）や End（強度 0.70）で `sun.castShadow = false` にすると、**エンドの浮島やネザー要塞・モブの標準ディレクショナルシャドウがすべて消滅して明るくなり、Bit-exact（`MaxAbsDiff = 0`）に明確に違反する**。Overworld 夜間でも `sun.intensity = 0.06` が残るため同様に差分が出る（特に松明のない暗所や雷光 `uSkyFlash` 時）。
- **是正案**:
  - **Nether / End は `O-12` の対象から除外**するか、あるいは `O-12` を「Overworld 夜間（`sinA <= -0.02`）限定、かつ `sun.intensity` が 0 の場合のみ（または `sun.intensity = 0` へ変更する非Bit-exact仕様を明示承認した場合のみ）」に限定すること。
  - `sun.castShadow = false` ではなく「`sun.intensity` を 0 に落とせないなら Shadow Pass はスキップ不可」という厳密判定を §5.2 項目 7 の前提に組み込む必要がある。

---

## 2. High（A-2 統合および帯域・RT 寿命管理における重大ギャップ）

### [H-1] A-2 Rev.2 の明示的シャドウフック（`renderShadowPass`）と A-3 `O-13` / `environment.ts` の契約漏れ
- **該当箇所**: A-3 設計書 §1.1 (L25-27), §3.3 `O-13` (L173), §5.1 `environment.ts` / `engine.ts` (L240-241)
- **A-2 Rev.2 根拠**: `a2_region_multidraw_design.md` §2.5(1)（Three.js `WebGLShadowMap.renderObject` は `onAfterRender` を呼ばないため、`environment.ts:1444-1460` の `shadowMap.render` ラッパーおよび `1835-1869` `drawSplitSlice` 内の `threeShadowRender` 直後に `regionArena.renderShadowPass(...)` を `autoClear = false` で明示実行する）。
- **問題の詳細**:
  - A-3 Rev.2 §5.1 の `environment.ts` 競合表（L240）は A-1 のマテリアル追加には触れているが、**A-2 の `regionArena.renderShadowPass(...)` フックに一切言及していない**。
  - さらに A-3 `O-13`（Split Shadow 空象限のシーントラバース省略, L173）は「`inShadow` チャンク数 0 かつ可視モブ 0 なら象限クリアのみ行い `threeShadowRender` を省略」としているが、逆に **「`inShadow` チャンク数 > 0 かつモブ 0」のときは `threeShadowRender`（象限クリア実施）後に必ず `regionArena.renderShadowPass` を呼ばなければならず**、かつ `threeShadowRender` より先に `renderShadowPass` を呼ぶと象限クリアで消されてしまう。
- **是正案**:
  - A-3 §5.1 `environment.ts` 契約欄に「`shadowMap.render` および `drawSplitSlice` 内の `threeShadowRender` 実行後（`O-13` による象限クリアのみの場合も含めクリア後）、`autoClear = false` で `regionArena.renderShadowPass(...)` を呼ぶ」ことを明記する。

### [H-2] `O-3`（`sceneRT` 4x MSAA 統一）における `LAYER_COPY` + `gl_FragDepth` の実帯域コスト過小評価
- **該当箇所**: A-3 設計書 §3.1 `O-3` (L153), `waterPass.ts:47-60, 271-288`, `postfx.ts:427-429`
- **問題の詳細**:
  - A-3 `O-3` は `sceneNoMsaaRT (samples: 0)` を廃止し `sceneRT (samples: 4)` へ統一する際の増加帯域を「1080p `R11F_G11F_B10F` 換算約 8 MB/frame 増」と見積もっている。
  - しかし `WaterPass` Subpass 2（`waterPass.ts:271-288`）の先頭は、**全画面三角形（`LAYER_COPY`）で `gl_FragDepth` を書き込む** パスである。`sceneRT` を `samples: 4` にすると、① `gl_FragDepth` による Early-Z / 深度圧縮無効化、② フルスクリーン 4x MSAA Color (4×4B) + 4x MSAA Depth (4×4B) の書込＋resolve（1080p で **約 66〜80 MB/frame** 相当、iPad Retina ならさらに倍増）が発生する。
  - `postfx.ts:427-429` の実コードコメント自体が「`WaterPass` で既に 4x MSAA 済みのため冗長 resolve を避けるべく `samples: 0` にした」と明記している背景を踏まえると、`O-1` の `invalidateFramebuffer` だけで本当に相殺できるか（特に iPad / Android TBDR）を実機 `intervalMs` で厳格に確認し、**もし `O-3` 単体でフレームタイムが悪化する場合は「`sceneNoMsaaRT` 維持 vs `sceneRT` 統一」を切り離して判断できるフラグ管理** が必要。

### [H-3] `O-1` における `waterPass.rt` の MSAA 側（`__webglMultisampledFramebuffer`）の明示的破棄と FBO 取得方法
- **該当箇所**: A-3 設計書 §2.2 ゲート G-INV (L115-118), §3.1 `O-1` (L150)
- **問題の詳細**:
  - A-3 §3.1 `O-1` (L150) は「Subpass 2 完了後に `waterPass.rt` の resolve 先 `__webglFramebuffer` を一時バインドして invalidate」と記載しているが、Subpass 1 完了直後（`waterPass.ts:263` `r.setRenderTarget(target)` で resolve された直後）に不要になる **MSAA 側 Renderbuffer（`__webglMultisampledFramebuffer`）の invalidate** が O-1 の表から抜け落ちている（G-INV ルール2 で概念は述べているが O-1 実装手順に含まれていない）。
  - また、一時バインド復元に `r.resetState()` を使うと、直後に走る A-2 リージョン描画や `PostFX` の VAO/プログラムキャッシュまで全リセットされて CPU 負荷が増えるため、`r.properties.get(rt).__webglFramebuffer` 等から直接 FBO ハンドルを取得し、`gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevFb)` で最小復元する方式を明記すべき。

---

## 3. Medium（境界条件・実装整合の懸念）

### [M-1] `O-14` と A-2 リージョン統合時の「リージョン境界を跨ぐ交差」と `cutout` 順序の扱い
- **該当箇所**: A-3 設計書 §3.4 `O-14` (L179)
- **内容**:
  - A-2 Rev.2 側でも「リージョン `renderOrder = -0.49 .. -0.01`」＋「リージョン内カメラ距離順詰め」を採用し契約は噛み合っている。
  - ただし、`RegionProxyMesh` の 64m×64m リージョン境界をカメラが斜めに跨ぐ際、リージョン A の遠端チャンクとリージョン B の近端チャンクでリージョン中心距離の順序が一部逆転する（最大48m程度のオーバーラップ）。これは Opaque (`depthWrite = true`) なので視覚等価性（Bit-exact）には一切影響しないが、**「4×4 リージョン単位で計算する `renderOrder` は `ProxyMesh.position`（隅 `(rx*64, 0, rz*64)`）ではなく必ずリージョン中心 `(rx*64 + 32, camY_clamped, rz*64 + 32)` 基準で算出する」** ことを A-3/A-2 双方で統一明記しておくと、隅基準による不要な順序逆転を防げる。

### [M-2] `O-8`（4-tap バイリニア変換）の奇数解像度における `MaxAbsDiff <= 1` 達成見込み
- **該当箇所**: A-3 設計書 §3.3 `O-8` (L168), §4.1 (L206)
- **内容**:
  - 奇数解像度（`1285×725` 等）の検証を追加した点は適切。ただし `bloom[i]` が `Math.ceil(bw / 2)` で 0.5px ズレた場合、HDR 高輝度（太陽や溶岩）の Bloom 周辺で `MaxAbsDiff` が `2〜3` に達する可能性がある。§4.1 のアクション通り、閾値未達時は即リバート（9-tap 維持）する運用を徹底すること。

---

## 4. Low（運用・ドキュメント整合）

### [L-1] `captureScreenshot()` における `hasVisibleFluid` 引数と `O-3` / `O-1` 整合
- **該当箇所**: A-3 設計書 §1.2 (L66)、`engine.ts:5059-5061`
- **内容**: `captureScreenshot()` は `environment.renderFrame(this.scene, this.camera)` を引数3, 4省略（`hasVisibleFluid = true` デフォルト）で呼ぶ。`O-1` で `waterPass.rt` を `invalidateFramebuffer` しても、スクリーンショット撮影フレームは通常通り `finish()` 前に `sceneRT` が描画・合成されるため影響はないが、`post.finish()` 後にデフォルトFBを invalidate してしまうと `canvas.toDataURL()` 前に中身が消えるリスクがある。**Default Framebuffer (`null`) への `StoreOp=DONT_CARE`（描画後 invalidate）は絶対に行わず、描画開始直前の `LoadOp=DONT_CARE` のみとする**旨を明記すべき（現状 O-1 L150 は LoadOp のみになっており安全だが、誤実装防止のため注記推奨）。

---

## 5. A-2 との合意確認事項まとめ

1. **`O-14` 契約**: A-2 Rev.2 にて `RegionProxyMesh.renderOrder`（リージョン中心基準 `-0.49 .. -0.01`）およびリージョン内 Front-to-Back 配列積みを採用済み。**完全整合**。
2. **`renderShadowPass` 契約**: A-3 側 §5.1 `environment.ts` に `threeShadowRender` 後（`O-13` クリア後含む）の `regionArena.renderShadowPass` 呼び出しを追記すること。
3. **`O-12` 修正**: Nether/End 除外および Overworld 夜間の `sun.intensity = 0.06` との Bit-exact 整合を再確認すること。
