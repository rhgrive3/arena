# 【担当A-3】レンダーパス・PostFX・WaterPass・Environment 設計書・検証計画（改訂版）

- **作成日**: 2026-12-11（Round 1 レビュー指摘反映済み）
- **担当領域**: レンダーパス全体制御・PostFX・WaterPass・Environment（`engine.ts` 描画部 / `environment.ts` / `waterPass.ts` / `postfx.ts`）
- **対象基準（未取得）**: `minecraft-web-r15-reviewed-v7-verified-source.zip`（SHA256 `f935cc46...`）
- **参照ソース（読み取り専用・先行別版）**: `/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/`（`r15-mob-safe`、Three.js `^0.187.0`）

> **重要な前提・制約事項**
> 1. 本設計書は、指定基準 `v7` が未取得のため、先行別版（`r15-mob-safe`）を**読み取り専用の構造リファレンス**として実コード解析したものである。別版へのコード変更・パッチ作成は一切行っていない。
> 2. **`v7` 実物取得後、実装に着手する前に必ず「§5.2 v7取得後の再照合チェック項目」をすべて実施し、行番号・既導入最適化（`invalidateFramebuffer`・bloom省略等）・Three.js バージョン差分を照合すること。**
> 3. **画質完全維持（不変条件）**: MSAA 4x、Fancy Leaves（葉内部背面 0.6× シェーディング）、影（解像度・Vogel PCF タップ数・ソフトシャドウ・ティント）、水（屈折・sRGB混合・SSR・泡・流線）、AO、色（ACES 50% 輝度保存 + linear toe + sRGB + IGN ディザ）、ネイティブ解像度を完全維持する。動的解像度ダウンスケールや機能削除・画質劣化を伴う近似は厳禁。

---

## 1. 現行レンダーパス全体のフレームグラフ実コード解析（`r15-mob-safe` 基準）

### 1.1 フレームグラフ全体フロー

```text
[engine.ts: メインループ L31328-31366]
  ├─ Shadow更新トリガ判定 (L31328-31341) ──→ environment.markShadow()
  ├─ cullChunks() (L8696-8872) ──→ Frustum / ShadowSlice 判定, _shadowOnlyCasters, _visibleFluidCount
  └─ environment.renderFrame(scene, camera, perf, hasVisibleFluid) [environment.ts L626-671]
        │
        ├─ (Pass 0) Shadow Pass [environment.ts L628-636, L1446-1460, L1759-1869]
        │     ├─ Full 1-pass (初回/品質変更/immediate): sun.shadow.map 全体描画
        │     └─ 4-slice Split (通常更新): _splitLight.shadow.map へ 1象限/frame 描画 → 4象限目で swap
        │
        ├─ Scene Target 決定 [environment.ts L638-655, postfx.ts L400-438, L612-634]
        │     ├─ PostFX ON & Water2Pass ON  → sceneNoMsaaRT (samples: 0, HDR, DepthTex) ※MSAA 4x課題あり(§2.2 G-MSAA)
        │     ├─ PostFX ON & Water2Pass OFF → sceneRT       (samples: 4, HDR, DepthTex)
        │     └─ PostFX OFF & WebGL2        → msaaFallbackRT(samples: 4, RGBA8 sRGB, DepthRB)
        │
        ├─ (Pass 1 & 2) WaterPass.render() [waterPass.ts L205-297]
        │     ├─ 分岐A: !waterPass.enabled (Low/Med)
        │     │     └─ Single Pass: 全レイヤー → target (MSAA resolve 1回)
        │     ├─ 分岐B: waterPass.enabled && !hasVisibleFluid (High/Ultra ゼロ流体高速パス L244-255)
        │     │     └─ Single Pass: LAYER_SCENE + LAYER_LATE → target (MSAA resolve 1回)
        │     └─ 分岐C: waterPass.enabled && hasVisibleFluid (High/Ultra 2パス統合版 L256-296)
        │           ├─ Subpass 1 (L260-262): LAYER_SCENE (Solid→Cutout→Translucent→Sky) → waterPass.rt (4x MSAA)
        │           │     └─ [RT切替で Three.js 内部 MSAA resolve: Color + Depth]
        │           └─ Subpass 2 (L263-288, autoClear=false): 単一パスで以下を連続描画 → target
        │                 1. LAYER_COPY  (quad, renderOrder=-10000, AlwaysDepth, gl_FragDepth書込)
        │                 2. LAYER_FLUID (water/lava, renderOrder=2, depthWrite=true, uScene/uDepthTex参照)
        │                 3. LAYER_LATE  (rain/snow/particles/glow, depthTest=true, depthWrite=false)
        │
        ├─ (PostFX OFF 時のみ) presentMsaaTarget() [postfx.ts L637-654]
        │     └─ gl.blitFramebuffer(msaaFallbackRT → Default FB, COLOR_BUFFER_BIT, NEAREST)
        │
        └─ (Pass 3: PostFX ON 時) post.finish() [postfx.ts L469-555, autoClear=false]
              ├─ 3-1. Prefilter   (1/4 res) → bloom[0] (.rgb=Karis+threshold, .a=godRay sky mask)
              ├─ 3-2. God Rays    (1/4 res, godOn時) → godRT (24/32-tap radial gather)
              ├─ 3-3. Bloom Down  (1/8..1/32|64|128) → bloom[1..N-1] (13-tap Jimenez)
              ├─ 3-4. Bloom Up    (1/128..1/4)       → bloom[N-2..0] (9-tap tent, 加算ブレンド RGBのみ)
              ├─ 3-5. DoF Focus   (1×1 ping-pong, dof時) → focusRT[next] (5-tap min depth + 時間平滑)
              ├─ 3-6. DoF Blur    (1/2 res, dof時)       → dofRT (12-tap golden-angle disk)
              └─ 3-7. Composite   (Full res)             → Default FB (null) (DoF+Haze+Glow+Bloom+God+ACES+sRGB+IGN)
```

### 1.2 WebGLRenderer 初期設定・レイヤー/描画順構成

- **WebGLRenderer 生成** (`engine.ts` constructor L2523-2543):
  - `antialias: !hasWebGL2`（WebGL2 環境ではデフォルトキャンバスは `antialias: false`、オフスクリーン 4x MSAA RT で代替し二重 MSAA を回避）。
  - `setPixelRatio(Math.min(devicePixelRatio, 1.25))` (L2535)、`outputColorSpace = THREE.SRGBColorSpace` (L2537)、`toneMapping = THREE.NoToneMapping` (L2538)。
  - `shadowMap.enabled = true`, `type = THREE.PCFSoftShadowMap`, `autoUpdate = false`, `needsUpdate = true` (L2540-2543)。
  - 補足: `captureScreenshot()` (`engine.ts` L5059-5061) からも `environment.renderFrame(this.scene, this.camera)` が引数 `hasVisibleFluid = true`（デフォルト）で呼ばれる。
- **レイヤー定義** (`waterPass.ts` L16-19, `classifyObject` L160-169) と **`renderOrder`**:
  - `LAYER_SCENE (0)`:
    - `solid` (`engine.ts` L8492, `renderOrder = 0`, `solidMaterial`: FrontSide / alphaTest=0 / ゼロdiscard)
    - `cutout` (`engine.ts` L8508/8516, `renderOrder = 0.5`, `material`: DoubleSide / alphaTest=0.35 / 葉のみ背面許容)
    - `translucent` (`engine.ts` L8524/8531-8533, `renderOrder = 1`, `userData.preWater = true`, `depthWrite = false`, `sortVisibleTranslucentChunks` でバックトゥフロント整列)
    - `sky` (`environment.ts` L599/1429, `renderOrder = fx.post ? 1000 : -100`, `depthWrite = false`)
    - `clouds` (`environment.ts` L1564, `renderOrder = -1`, PostFX ON時は非表示 L2112)
  - `LAYER_FLUID (1)`: `water` / `lava` (`engine.ts` L8496/8505, `renderOrder = 2`, `userData.fluid = true`, Refraction ON 時は不透明+`depthWrite = true`、`polygonOffset(1,1)`)
  - `LAYER_LATE (2)`: `Points`（雨・雪・ネザー灰・環境パーティクル・星）および `transparent && !depthWrite` かつ `!fluid && !sky && !preWater` なメッシュ（太陽グロー等）
  - `LAYER_COPY (3)`: `waterPass.quad` (`waterPass.ts` L69-76, `renderOrder = -10000`, `AlwaysDepth`, `depthWrite = true`)

### 1.3 全 FBO / RenderTarget 詳細一覧

| RT / FBO 名称 | 生成箇所（ファイル:関数:行） | 解像度 | カラーフォーマット / BPP | Depth 添付 | MSAA | 1フレーム Resolve 回数 | Clear / Copy / Invalidate 現状 |
|---|---|---|---|---|---|---|---|
| `sun.shadow.map` / `_splitLight.shadow.map` | `environment.ts` constructor L1434-1435, `setShadowQuality` L557-567, `drawSplitSlice` L1835-1869 | Low: `1024²`<br>Med/High/Ultra: `2048²` | Three.js `PCFSoftShadowMap`（WebGL2 `DepthTexture` + `RGBADepthPacking`） | Depth 24/32bit | なし (0) | 0 | Full時: 全体clear。<br>Split時: `scissorTest=true` (L1847) で1象限のみclear。<br>Invalidate: **なし** |
| `waterPass.rt` | `waterPass.ts:ensureTarget` L108-146 | Full (`W×H`) | PostFX ON: `target` 同型（`R11F_G11F_B10F` [32bpp] or `RGBA16F` [64bpp] or `RGBA8` [32bpp]）<br>PostFX OFF: `RGBA8` sRGB (32bpp) | `DepthTexture` (`UnsignedIntType`, 32bpp) | **4x** | **1回** (Subpass 1終了時に Color+Depth resolve) | `autoClear=true` でクリア。<br>Subpass 2 で `quadMat` が `tColor`/`tDepth` を全画面コピー。<br>Invalidate: **なし** |
| `post.sceneRT` | `postfx.ts:sceneTarget(true)` L400-438 | Full (`W×H`) | `R11F_G11F_B10F` (32bpp, `probeR11G11B10` 通過時) / `RGBA16F` (64bpp) / `RGBA8` sRGB | `DepthTexture` (`UnsignedIntType`, 32bpp) | **4x** | **1回** (`finish` 開始前・RT切替時に Color+Depth resolve) | Water2Pass OFF時に使用。`autoClear=true`。<br>Invalidate: **なし** |
| `post.sceneNoMsaaRT` | `postfx.ts:sceneTarget(false)` L400-438 | Full (`W×H`) | 同上（`R11F_G11F_B10F` / `RGBA16F` / `RGBA8`） | `DepthTexture` (`UnsignedIntType`, 32bpp) | **なし (0)** | 0 | Water2Pass ON時に使用。Subpass 2 は `autoClear=false` で `LAYER_COPY` 全画面上書き。<br>**課題**: 流体輪郭・Late層に MSAA が効かず不変条件(MSAA 4x)と不整合（§2.2 G-MSAA / §3.1 O-3）。<br>Invalidate: **なし** |
| `post.msaaFallbackRT` | `postfx.ts:msaaTarget` L612-634 | Full (`W×H`) | `RGBA8` sRGB (32bpp, `isXRRenderTarget=true`) | `depthBuffer: true` (Renderbuffer, DepthTex なし) | **4x** | **1回** + `presentMsaaTarget` (L650) で `blitFramebuffer` 1回 | PostFX OFF & `antialias: false` 時に使用。<br>Invalidate: **なし** |
| `post.bloom[0]` | `postfx.ts:sceneTarget` L416-420, `makeRT` L389-397 | `ceil(W/4) × ceil(H/4)` | `RGBA16F` (64bpp, HDR時) / `RGBA8` | なし | なし (0) | 0 | `autoClear=false` で Prefilter 全画面上書き。`.a` に god-ray マスク保持。Upsample 最終段で加算ブレンド。<br>Invalidate: **なし** |
| `post.bloom[1..N-1]` | 同上 (`N=4` Med, `5` High, `6` Ultra) | `1/8` 〜 `1/32\|64\|128` | `RGBA16F` (64bpp, HDR時) / `RGBA8`（※`.a` 未使用） | なし | なし (0) | 0 | `autoClear=false` で Downsample 全画面上書き、Upsample で加算ブレンド。<br>Invalidate: **なし** |
| `post.godRT` | `postfx.ts:finish` L491 / `prewarm` L576-579 | `ceil(W/4) × ceil(H/4)` | `RGBA16F` (64bpp, HDR時) / `RGBA8`（※単一スカラー `.r` のみ使用） | なし | なし (0) | 0 | `autoClear=false` で全画面上書き。<br>Invalidate: **なし** |
| `post.focusRT[0..1]` | `postfx.ts:finish` L514-517 / `prewarm` L586-594 | `1 × 1` | `RGBA16F` (64bpp, `NearestFilter`)（※`.r` のみ使用） | なし | なし (0) | 0 | `autoClear=false` で ping-pong 上書き。<br>Invalidate: **なし** |
| `post.dofRT` | `postfx.ts:finish` L512-513 / `prewarm` L581-585 | `ceil(W/2) × ceil(H/2)` | `RGBA16F` (64bpp, HDR時) / `RGBA8`（※`.a` 未使用） | なし | なし (0) | 0 | `autoClear=false` で全画面上書き。<br>Invalidate: **なし** |
| Default Framebuffer (`null`) | `engine.ts` L2524 | Full (`W×H`) | Canvas `RGB8`/`RGBA8` (`alpha: false`, `antialias: false` on WebGL2) | Canvas Depth | なし (WebGL2) | 0 | PostFX ON: `autoClear=false` で Composite 全画面上書き。<br>PostFX OFF: `blitFramebuffer` で転送。<br>Invalidate: **なし** |

---

## 2. 重複禁止監査（`invalidateFramebuffer`・bloom省略のゲート条件設計）

### 2.1 `r15-mob-safe` における現状監査結果

1. **`invalidateFramebuffer`**:
   - `grep -rn "invalidateFramebuffer" src/` の結果は **0件**。アプリ側コードには一切実装されていない。
   - Three.js `^0.187.0` 内部の `WebGLRenderer.updateMultisampleRenderTarget` が MSAA resolve 後に `invalidateFramebuffer` を呼んでいるか否かは、v7 取得時の `node_modules/three/` 全体の実物確認対象とする。
2. **Bloom 省略**:
   - `postfx.ts:finish` L477-509 では、`f.bloom === true` の場合、`p.bloomStrength` の値やシーン輝度に関わらず **毎フレーム無条件で Prefilter + Downsample (4〜6段) + Upsample (4〜6段) を実行** している。
   - `f.bloom === false` かつ `godOn === true` の場合のみ、`bloom[0]` の Prefilter だけを実行しピラミッドをスキップする実装になっている。

### 2.2 二重実装・重複最適化を確実に回避するゲート条件

v7 実物取得時に、以下の **3つのゲート条件** を機械的にチェックし、合否に応じて実装スコープを自動分岐する。

#### ゲート G-INV（`invalidateFramebuffer` 重複・破損防止）
- **監査コマンド**: `grep -rn "invalidateFramebuffer\|discardFramebuffer" src/ node_modules/three/`（`build/` のみでなく `src/` 等を含む `node_modules/three/` 全体を対象とする）
- **判定ルール**:
  1. **既実装箇所の非重複**: v7 の `src/` または `Three.js` 内部で既に `invalidateFramebuffer` が発行されている FBO・アタッチメント・タイミングには**二重発行しない**。
  2. **MSAA 2重 FBO 構造の厳密区別**:
     - `samples: 4` の RenderTarget（`waterPass.rt`, `sceneRT`）は Three.js 内部で **描画用 `__webglMultisampledFramebuffer`** と **resolve 先 `__webglFramebuffer`** の 2 FBO を持つ。
     - Subpass 1 完了後（`r.setRenderTarget(target)` で resolve された後）に破棄してよいのは MSAA 側（`__webglMultisampledFramebuffer`）のみであり、**resolve 先 `__webglFramebuffer` は Subpass 2 の屈折/SSR で参照するため Subpass 2 完了後まで絶対に invalidate しない**。
     - Subpass 2 完了後に `waterPass.rt` の resolve 先 `__webglFramebuffer` を Store 抑止する場合は、現在バインド中のターゲットと異なるため一時バインド→invalidate→復元が必要になる（GL 状態不整合防止のため `r.resetState()` または Three.js 内部状態の保存・復元を厳守）。
  3. **`autoClear = true` パスでの冗長発行禁止**:
     - `waterPass.ts` Subpass 1（L262）や `!hasVisibleFluid`（L250）は `autoClear = true` で描画開始時に `gl.clear()` が走るため TBDR ドライバは既に LoadOp=CLEAR として扱う。ここに描画前 `invalidateFramebuffer` を入れても効果はない。発行対象は **`autoClear = false` の PostFX パス群の Load 削減** と **寿命終了後 FBO の StoreOp=DONT_CARE 化** に限定する。
  4. **Read-after-Invalidate & フォールバック経路の保護**:
     - `sceneRT` / `sceneNoMsaaRT` の `depthTexture` は `prefilter`（`godOn`時）、`focus`、`dof`、`composite` で参照されるため、**`composite` 正常完了後まで `DEPTH_ATTACHMENT` を invalidate しない**（`post.finish()` 例外フォールバック L670 や `captureScreenshot()` L5059 にも影響しないタイミングに限定）。
     - `bloom[0..N-2]` の **Upsample パス（加算ブレンド `One + One`）直前には絶対に `invalidateFramebuffer` を発行しない**。

#### ゲート G-BLOOM（v7 既導入 Bloom 省略との重複・衝突防止）
- **監査対象**: v7 の `src/render/postfx.ts`（`finish`, `PREFILTER_FRAG`, `DOWN_FRAG`, `UP_FRAG`, `COMPOSITE_FRAG`）および `src/render/environment.ts`（`updatePostParams`, `configureShaders`）。
- **判定ルール**:
  1. **既存省略ロジックの尊重**: v7 に既に bloom 省略（例: `p.bloomStrength <= 0`、動的輝度/暗所スキップ、フレーム間キャッシュ、または段数制御等）が実装されている場合、**同一条件の重複コードを追加せず、既存条件の境界バグ有無のみ監査**する。
  2. **必須整合チェック 4点**:
     - `bloom` 省略時に `godOn === true` である場合、`bloom[0].a`（god-ray ソースマスク）を生成する `prefilter` まで誤スキップされていないか。
     - **動的輝度判定等で `bloom` がスキップされるフレームにおいて、`godOn === true` で `prefilter` を走らせる（または走らせない）場合に、`bloom[0].rgb` の前フレーム残留ピクセルが `composite` に混入しないこと**（`autoClear = false` のため、`uBloom = 0.0` が確実に保証されているか確認）。
     - `bloom` 省略時に `COMPOSITE_FRAG` の `uBloom` が確実に `0.0` に設定されるか。
     - 省略条件が画質完全維持原則（発光ブロック・太陽・溶岩・松明のグロー維持）に違反していないか。
  3. **未導入時の補完**: もし `p.bloomStrength <= 0.0001` 時のスキップが未導入であれば、数学的完全等価なガードとして追加する。

#### ゲート G-MSAA（MSAA 4x 完全維持・`sceneNoMsaaRT` 解消方針）
- **監査対象**: v7 の `environment.ts:renderFrame` および `postfx.ts:sceneTarget`、`waterPass.ts:render`。
- **確認事項**: `r15-mob-safe` では `useWaterTwoPass === true` 時に `sceneNoMsaaRT (samples: 0)` へ Subpass 2（流体 + Late）を描画しており、水面エッジ・岸辺・雨パーティクルに MSAA 4x が効かない。v7 でこれが維持されている場合は、**不変条件（MSAA 4x 完全維持）に従い `sceneRT (samples: 4)` へ統一する方針（§3.1 O-3）** と、その帯域増に対する O-1 相殺効果を確認する。

---

## 3. 画質完全維持の元での最適化候補設計

すべての最適化候補は **「ピクセル完全一致（Bit-exact）」** または **「数学的等価（FP丸め誤差 ≤ 1 LSB、PSNR ≥ 55 dB、SSIM ≥ 0.9995）」** に限定する。

### 3.1 MSAA Resolve 回数削減・FBO 寿命管理・一時 RT 再利用

| ID | 最適化項目 | 対象ファイル・関数 | 設計内容 | 期待効果 | 等価性分類 |
|---|---|---|---|---|---|
| **O-1** | **TBDR 向け `invalidateFramebuffer` 適正配置** | `postfx.ts:pass, finish`<br>`waterPass.ts:render` | G-INV 通過後、`autoClear = false` パスおよび寿命終了 FBO に限定して導入：<br>1. **LoadOp=DONT_CARE（全画面上書き直前）**: `Prefilter`, `Downsample`, `GodRays`, `Focus`, `DoF`, `Composite`（デフォルトFBは `COLOR/DEPTH/STENCIL`）、および `WaterPass` Subpass 2（`LAYER_COPY` 描画直前、`autoClear=false` 時）の `DRAW_FRAMEBUFFER` `COLOR_ATTACHMENT0` を invalidate。<br>2. **StoreOp=DONT_CARE（寿命終了直後）**: `Composite` 正常完了後に `sceneRT`/`sceneNoMsaaRT` の `COLOR_ATTACHMENT0` + `DEPTH_ATTACHMENT` を invalidate。また Subpass 2 完了後に `waterPass.rt` の resolve 先 `__webglFramebuffer` の `COLOR_ATTACHMENT0` + `DEPTH_ATTACHMENT` を一時バインドして invalidate（その後バインド復元）。 | iPad/Android TBDR の不要なタイル Load/Store 帯域削減 | **Bit-exact**（全画素上書き・正常完了後のみ） |
| **O-2a** | **単一チャンネル補助 RT の `R16F` 化（主最適化）** | `postfx.ts:makeRT, finish, prewarm` | **`godRT`** (`1/4 res`) と **`focusRT[0..1]`** (`1×1`) は `.r` スカラーのみ出力・参照するため、`RGBA16F` (64bpp) → **`R16F` (16bpp、帯域 -75%)** へ変更。起動時に `probeR16F(renderer)` を実施し、非対応環境は `RGBA16F` へフォールバック。 | 誤差ゼロで `godRT` 帯域・VRAM 75% 削減 | **Bit-exact** |
| **O-2b** | **`bloom[1..N-1]`・`dofRT` の `R11F_G11F_B10F` 化（条件付き実験候補）** | `postfx.ts:makeRT, finish` | `.a` 未使用の `bloom[1..N-1]` および `dofRT` を `R11F_G11F_B10F` (32bpp) 化する案。**注意**: B チャネルが 5-bit 仮数（約 3.1% ステップ）のため、多段加算する Bloom や夜間の Purkinje シフト（`vec3(0.62, 0.78, 1.25)`）・青色光源・DoF の linear toe でバンディングや色転びが起きるリスクがある。<br>→ **`bloom` と `dofRT` は別々に A/B 画質検証を行い、S1〜S6 全シーンで `MaxAbsDiff <= 1, PSNR >= 55 dB` を満たした場合のみ採用**。未達なら即 `RGBA16F` 維持（主削減見積には算入しない）。 | 条件クリア時のみ追加で帯域 -50% | **条件付き実験**（A/B 厳格判定） |
| **O-3** | **MSAA 4x 統一 (`sceneRT`) と二重常駐解消** | `postfx.ts:sceneTarget, release`<br>`environment.ts:renderFrame` | 1. **MSAA 4x 完全維持**: `useWaterTwoPass === true` 時も `sceneNoMsaaRT (samples: 0)` ではなく **`sceneRT (samples: 4)` へ統一**し、水面輪郭・岸辺・雨パーティクルの MSAA 4x を完全維持する（増加コストは Subpass 2 の MSAA 4x 描画＋1回 resolve で 1080p `R11F_G11F_B10F` 換算約 8 MB/frame 増だが、O-1 の `invalidateFramebuffer` による PostFX Load/Store 削減で相殺可能）。<br>2. **二重常駐解消**: `sceneRT` 一本化により `sceneNoMsaaRT`（Full-res + Depth）の VRAM 常駐自体が消滅（もし互換フラグで残す場合も 120 フレーム未使用で遅延 `dispose()`）。 | **MSAA 4x 完全維持** + Full-res RT 1本分の VRAM 削減 | **画質向上（本来要件の達成）** |
| **O-4** | **`bloom` / `godRT` の RT エイリアシング評価** | `postfx.ts` | `godRT` (`1/4 res`) は `bloom[0]` (`1/4 res`) を入力とし、`Composite` まで同時生存するため `bloom[0]` とのエイリアシングは不可。`O-2a` の `R16F` 化により 1080p で約 260 KB に圧縮されるため、安全性を優先しエイリアシングは行わない。 | 設計上のバグリスク排除 | — |

### 3.2 不要なコピー・フルスクリーンパス統合・TBDR タイルメモリ温存

| ID | 最適化項目 | 対象ファイル・関数 | 設計内容 | 期待効果 | 等価性分類 |
|---|---|---|---|---|---|
| **O-5** | **WaterPass Subpass 2 におけるコピー方式の評価** | `waterPass.ts:render` | 現状は `LAYER_COPY` (fullscreen tri + `gl_FragDepth`) + `LAYER_FLUID` + `LAYER_LATE` を1パス統合済み（TBDR タイルリロード2回削減）。`O-1` の `invalidateFramebuffer` 追加により `autoClear=false` 時の不要なタイル Load を消去し、さらに Subpass 2 完了後の `waterPass.rt` resolve 先を invalidate して Store 帯域を削減する。 | TBDR タイルメモリ温存（Load 0回・Store 削減） | **Bit-exact** |
| **O-6** | **`COMPOSITE_FRAG` の深度フェッチ＆レイ再構成ガード** | `postfx.ts:COMPOSITE_FRAG` (L230-238) | `if (uDof > 0.5 \|\| uHaze > 0.0 \|\| uGlow > 0.0)` で深度フェッチとレイ計算を囲む（uniform branch のため分岐ダイバージェンスゼロ）。 | Medium 品質・ネザー・エンド・水中での Full-res 32bit 深度テクスチャ読込 100% 削減 + ALU 削減 | **Bit-exact** |
| **O-7** | **不要な CPU 行列反転・Uniform 更新のスキップ** | `environment.ts:renderFrame` L642, L658<br>`postfx.ts:finish` L480-488, L458-466 | 1. `updateViewProj(camera)`（4×4 行列 `invert` + `multiplyMatrices`）は `useWaterTwoPass && fx.post` のときのみ実行。<br>2. `postfx.ts:setCamera()` を 1フレーム1回に集約（`prefilter` L486 と `composite` L549 の重複排除）。<br>3. `prefilter` の `tDepth`/`uSunDir`/`setCamera` 更新を `godOn === true` のときのみに限定。 | CPU オーバーヘッド削減、不要な GL uniform dirty 抑止 | **Bit-exact** |

### 3.3 影パス・Bloom・God Rays・DoF の無劣化アルゴリズム最適化

| ID | 最適化項目 | 対象ファイル・関数 | 設計内容 | 期待効果 | 等価性分類 |
|---|---|---|---|---|---|
| **O-8** | **Bloom `UP_FRAG` 9-tap tent → 4-tap バイリニア等価変換** | `postfx.ts:UP_FRAG` L140-147 | `tSrc` (`LinearFilter`) に対し `(±0.5, ±0.5) * uTexel` の 4-tap バイリニア平均へ変換。<br>**非2:1奇数解像度への注意**: `postfx.ts:416-419` は `Math.ceil(bw / 2)` を使うため、`devicePixelRatio=1.25` や任意ウィンドウ幅で奇数サイズ（例: `135 → 68`）が生じると上位・下位グリッドが厳密 2:1 にならず、全画面でサンプリング位相と実効フィルタ幅がわずかにズレる。したがって **奇数解像度（例 `1285×725` 等）を含む全画面での `MaxAbsDiff / PSNR / SSIM` 検証を必須** とし、閾値内であることを確認してから本採用する。 | Bloom Upsample 全段（3〜5パス）のテクスチャフェッチ **55.6% 削減（9→4 taps）** | **数学的等価**（奇数解像度含む全画面 A/B 必須） |
| **O-9** | **DoF 12-tap ディスクオフセットのコンパイル時定数化** | `postfx.ts:DOF_FRAG` L193-197 | `const vec2 DOF_DISK[12]` 定数配列に展開し、画素毎の `sqrt` / `sin` / `cos` × 12 を排除。 | DoF パスの ALU 削減 | **Bit-exact** |
| **O-10** | **God Rays ループ上限の `#define` 定数化** | `postfx.ts:GOD_FRAG` L159-165 | 品質別定数（High: 24, Ultra: 32）のマテリアルキャッシュ化または定数展開でループ展開を促進。 | God Rays パスの分岐コスト削減 | **Bit-exact** |
| **O-11** | **`COMPOSITE_FRAG` / `PREFILTER_FRAG` の `pow()` 乗算展開と ACES 定数事前計算** | `postfx.ts:PREFILTER_FRAG` L122, `COMPOSITE_FRAG` L217-227, L243, L246 | 整数乗 `pow(mu, 2/6/8/24/64)` を乗算連鎖へ置換。`tonemapAces()` 内の `uExposure / 0.6`、`n = rrtOdt1(uWhite * uExposure / 0.6)`、`uExposure / 0.62` を CPU で事前計算し uniform 渡し。 | Full-res Composite パスの ALU 大幅削減 | **数学的等価**（FP 誤差 < 1e-6） |
| **O-12** | **影寄与ゼロ時（夜間・ネザー・エンド）の Shadow Pass 安全スキップ** | `engine.ts` L31328-31341<br>`environment.ts:markShadow, stepSplitShadow, renderFrame` | **4-slice 凍結・亡霊影バグ防止のための完全ステートリセット仕様**:<br>1. **スキップ条件**: `dimension !== 'overworld'` または `sinA <= -0.02`（太陽が地平線下で `uShadowK == 0` かつ `sun.intensity` の影寄与ゼロ）。<br>2. **スキップ突入時リセット**: `this.sun.castShadow = false` とし、かつ Split Shadow ステートマシンを強制クリア（`this._shadowSplitSlice = -1; this._splitReady = false; this._shadowSplitPending = false; this._splitDue = false; this.renderer.shadowMap.needsUpdate = false;`）。これにより前日の途中象限・古い太陽行列の凍結を完全に防ぐ。<br>3. **スキップ期間中**: `markShadow()` および `stepSplitShadow()` を抑止。<br>4. **昼間復帰時（最初の 1 フレーム）**: `this.sun.castShadow = true` を復元し、`this._shadowAngle = NaN` のうえ **`this.markShadow(true)`（即時 1-pass フル再描画）** を発行して前日マップの残像フラッシュを完全にゼロ化する。 | 夜間・ネザー・エンドでの 2048² 深度パス GPU コスト **100% 削減** + 4-slice 凍結バグ根絶 | **Bit-exact**（`sinA <= -0.02` で `uShadowK == 0` かつ `sun.castShadow = false` が本来仕様と一致することを v7 で最終確認） |
| **O-13** | **Split Shadow 空象限のシーントラバース省略** | `environment.ts:drawSplitSlice` L1835-1869<br>`engine.ts:cullChunks` L8787-8815 | `splitShadowFrame` 中に当該象限内の `inShadow` チャンク数 0 かつ可視モブ/動的キャスターも 0 の場合、象限クリアのみ行い `threeShadowRender` のシーントラバースを省略。 | 疎な地形・海・空移動時の CPU/GPU 削減 | **Bit-exact** |

### 3.4 オーバードロー削減・保守的遮蔽（偽陽性ゼロ保証）

| ID | 最適化項目 | 対象ファイル・関数 | 設計内容 | 期待効果 | 等価性・偽陽性ゼロ保証 |
|---|---|---|---|---|---|
| **O-14** | **Opaque (`solid`) のフロントトゥバック描画順（A-2 リージョン `multiDraw` 対応）** | `engine.ts:cullChunks` L8787-8842 | 1. **非リージョン（単独チャンク）時**: 可視 `solid` チャンクのカメラ距離（チャンク中心 `(wx+8, cy, wz+8)` 基準）に応じ、`renderOrder` を `-0.49 〜 -0.01` に割り当て（`cutout=0.5`, `translucent=1`, `water=2` との順序不変）。<br>2. **A-2 リージョン `multiDraw` 統合時**: 16 チャンクが単一 `RegionMesh` に統合されチャンク単位 `Mesh.renderOrder` が無効化されるため、**① `RegionMesh.renderOrder` をリージョン中心のカメラ距離順（`-0.49 〜 -0.01`）に設定**し、**② A-2 側の `multiDraw` コマンド配列（`counts` / `offsets`）をリージョン内でカメラ距離順（フロントトゥバック）に積む** 契約を A-2 と結ぶ（§5.1 参照）。 | Early-Z GPU での Opaque フラグメントオーバードロー削減 | **Bit-exact**（Opaque + `depthWrite=true` のため色変化なし） |
| **O-15** | **PostFX OFF 時の `sky` 描画順最適化** | `environment.ts:configureShaders` L599, constructor L1429, L1564 | PostFX OFF 時でも `sky` を `solid(0)`・`cutout(0.5)` の後に描画するため、`sky.renderOrder = 0.7`, `clouds.renderOrder = 0.8` へ調整。<br>**Low 品質検証必須**: `sunSprite`/`moon` (`renderOrder=0`, 半径260)、`glow`（透明）、`stars`（透明, 半径300）、および Low 品質で半透明ブレンドされる `water` (`renderOrder=2`) との重なり順・深度テストに変化がないか、S1〜S5 の Low 品質で `MaxAbsDiff = 0` を必ず検証する。 | PostFX OFF (Low 等) での空シェーダ実行画素を 50〜70% 削減 | **Bit-exact**（Low 品質 S1〜S5 全一致検証必須） |
| **O-16** | **空セクション・背面スキップの現状維持** | `engine.ts` L8734, L8802-8840<br>`environment.ts` L688-704, L895-900 | `_cullFlags` ビットマスクによる空メッシュ非表示、`solidMaterial`/`solidDepthMaterial` の `FrontSide` ハードウェア背面カリング、`cutout` の非葉背面破棄を維持。葉の `DoubleSide` 背面は変更禁止。 | 既存最適化の保全 | **Bit-exact** |
| **O-17** | **保守的遮蔽カリング（Conservative Occlusion Culling）の可否判断** | `engine.ts:cullChunks`（メッシング担当との境界） | 1. **WebGL2 Hardware Occlusion Query**: 1〜2フレーム遅延による偽陽性（一瞬のチャンク消失）のため**不採用**。<br>2. **CPU 保守的遮蔽グラフ（16³ サブチャンク 6面透過ビット行列 BFS）**: 偽陽性ゼロを保証できる唯一の手法だが、16³ サブチャンク分割導入時のメッシング担当連携オプションとする。 | サブチャンク分割前提なら大幅削減可 | **偽陽性ゼロ保証** |

---

## 4. 等価性・性能 A/B 検証計画

### 4.1 画質等価性 A/B 検証プロトコル

#### テストシーン（最低 6 シーン × 品質プリセット Low / Medium / High / Ultra）
1. **S1: 昼間平原＋森林（Fancy Leaves + 影 + AO）** — 葉の内部背面 0.6×、Vogel PCF 影エッジ、チャンク境界。**Low 品質での O-15 空・雲・太陽グロー重なり確認を含む**。
2. **S2: 水辺・湖岸（WaterPass + 屈折 + SSR + 泡 + 流線）** — `hasVisibleFluid = true`、透過ブロック越し水面、水中カメラ、**O-3 (`sceneRT` MSAA 4x 統一) による水面輪郭品質確認**。
3. **S3: 夕方/朝日逆光（God Rays + Haze + Sun Glow + Bloom + ACES）** — `godOn = true`、高輝度 HDR、太陽フレア。
4. **S4: 夜間＋光源（Emissive Bloom + Purkinje Night Grade + 影スキップ境界）** — 松明・グロウストーン・溶岩、日没→夜間→日の出遷移での **O-12 亡霊影ゼロ確認**。
5. **S5: 雨/雪＋パーティクル（LAYER_LATE + ゼロ流体/有流体切替）** — `hasVisibleFluid` 遷移、雨・雪への MSAA 4x 適用確認。
6. **S6: DoF ON（High/Ultra + `dof: true`）** — クロスヘア近景フォーカス＋背景ボケ、`focusRT` 収束後。
- **解像度条件**: 標準解像度（例 `1280×720`）に加え、**`O-8` 検証のため非 2:1 奇数解像度（例 `1285×725` / `devicePixelRatio=1.25`）を必須テストケースとして追加**。

#### 決定論的スナップショット取得条件と合格基準
- 固定シード・固定座標・固定カメラ・固定時刻で Baseline (A) と Candidate (B) を描画し、`gl.readPixels` / PNG で RGBA8 を取得。`MaxAbsDiff`, `MAE`, `PSNR`, `SSIM`, 差分ヒートマップ PNG を算出。

| 最適化カテゴリ | 対象 ID | MaxAbsDiff (0-255) | MAE | PSNR | SSIM | 不合格時アクション |
|---|---|---|---|---|---|---|
| **Bit-exact 群** | O-1, O-2a (`R16F`), O-5, O-6, O-7, O-9, O-10, O-12, O-13, O-14, O-15 | **0**（完全一致） | **0.000** | **∞** | **1.000000** | バグとして原因特定・修正（妥協不可） |
| **MSAA 4x 正常化** | O-3 (`sceneRT` 統一) | 水面輪郭・Late 層のみ 4x MSAA 化による抗ジャギ改善（非エッジ部は 0） | — | — | — | 非エッジ部の変化があればバグとして調査 |
| **数学的等価・実験群** | O-2b (`R11F_G11F_B10F` 条件付き), O-8 (4-tap tent), O-11 (`pow`展開/定数化) | **≤ 1**（O-8 奇数解像度含む全画面で検証） | **< 0.05** | **≥ 55.0 dB** | **≥ 0.9995** | 閾値未達の候補のみ個別リバート（`bloom`/`dof` は `RGBA16F` 維持等） |

### 4.2 性能・帯域・MSAA Resolve 回数 A/B 計測計画

1. **CPU 時間計測**:
   - `src/game/perfDebug.ts`（`?debag`）の `cpuMs`（mean / p50 / p95 / p99）および `spanStart`/`spanEnd` 内訳を各シーン 300 フレーム定常状態で採取（ウォームアップ 60 フレーム除外）。
2. **GPU 時間計測（`EXT_disjoint_timer_query_webgl2` 可否と未検証表記ルール）**:
   - `perfDebug.ts:GpuTimer` (L41-91) を使用し、非同期 `TIME_ELAPSED_EXT` クエリでフレーム GPU 時間を採取。`GPU_DISJOINT_EXT` 発生フレームは自動破棄。
   - **未検証（未計測）表記ルール（厳守）**:
     - `GpuTimer.status !== 'available'`（iPad Safari/WebKit、一部 Android 端末等）の場合、**GPU 時間を推測・補完して記載してはならない**。
     - 検証レポートには必ず **`GPU時間: 未検証（未計測）— 理由: EXT_disjoint_timer_query_webgl2 unsupported / disjoint過多`** と明記する。
     - 代替指標として ①実フレーム間隔 `intervalMs` (p50/p95/p99)、②`perfDebug` の `half-resolution` モード切替によるピクセルバウンド度合いの間接比較を記録する。
     - **※ `syncTarget` (`postfx.ts:271`, `gl.readPixels`) の制限**: `syncTarget` はパイプラインを強制同期フラッシュし **TBDR（iPad/Android）のオンチップタイルメモリを強制書き戻しさせて `O-1 (invalidateFramebuffer)` の本来の帯域削減効果を破壊する** ため、**IMR（PC）でのベンチマーク専用ビルドにおける目安比較に限定し、TBDR の帯域削減評価には絶対に使用しない**。
3. **MSAA Resolve 回数・FBO 操作・理論帯域計測**:
   - 検証専用 WebGL2 ラッパーで `gl.blitFramebuffer` 回数、`gl.invalidateFramebuffer` 回数・対象アタッチメント、`gl.bindFramebuffer` 切替回数、`renderer.info.render.calls` / `triangles`、理論メモリ帯域見積（MB/frame）を出力。

### 4.3 クロスデバイス互換性検証マトリクス（iPad / Android / PC）

| ターゲット環境 | GPU / ドライバ特性 | 重点検証項目 | フォールバック設計 |
|---|---|---|---|
| **iPad (iPadOS Safari / WebKit)** | Apple Silicon TBDR（オンチップタイルメモリ重視） | ・`invalidateFramebuffer`（O-1）と `sceneRT` 統一（O-3）の相殺実効性（`intervalMs` 評価）<br>・`R16F` / `R11F_G11F_B10F` FBO 完結性 (`probeR16F` / `probeR11G11B10`)<br>・未検証表記ルール遵守<br>・`post.finish()` 例外フォールバック・`captureScreenshot()`・バックグラウンド復帰 | `R16F` 非対応 → `RGBA16F`<br>`R11G11B10` 非対応 → `RGBA16F`<br>`EXT_color_buffer_float/half_float` 非対応 → `RGBA8` sRGB |
| **Android (Chrome / Adreno・Mali)** | モバイル TBDR（帯域・発熱スロットリング厳格） | ・`gl_FragDepth` (`WaterPass` Subpass 2) 精度<br>・`R16F` / `R11F_G11F_B10F` 4x MSAA 完結性<br>・O-8 (4-tap tent, 奇数解像度含む) / O-11 の帯域・ALU 改善効果 | 同上＋`PostFX` 例外時は既存 `this.ok = false` による自動フォールバック維持 |
| **PC (Chrome / Edge / Firefox on Win/Mac/Linux)** | IMR / ANGLE (D3D11 / Metal / Vulkan) | ・`EXT_disjoint_timer_query_webgl2` による精密 GPU 時間 A/B<br>・O-14 (Opaque front-to-back) の Early-Z 効果<br>・`webglcontextlost` → `restored` 後の RT 再確保・影再描画<br>・全 6 シーン＋奇数解像度の自動回帰テスト | 既存 WebGL1 / 非HDR フォールバック経路を破壊しない |

---

## 5. 担当関数分離表・競合箇所・v7取得後の再照合チェック項目

### 5.1 4ファイル担当関数分離表と他担当（A-1 / A-2 / A-5）との契約

| ファイル | A-3 担当関数・セクション（`r15-mob-safe` 行番号） | 他担当の領域 | 競合リスク箇所と統合契約 |
|---|---|---|---|
| **`src/render/postfx.ts`** | **全領域（専有）**<br>・`shaderFlags`, `probeR11G11B10`, 新設 `probeR16F`<br>・シェーダ群 (`PREFILTER_FRAG`〜`COMPOSITE_FRAG`)<br>・`PostFX` クラス全メソッド | なし（`perfDebug` 参照のみ） | **低（ほぼ専有）**。v7 既導入の bloom 省略・`invalidateFramebuffer` 実装との重複を G-INV / G-BLOOM で事前監査必須。 |
| **`src/render/waterPass.ts`** | **全領域（専有）**<br>・`LAYER_SCENE/FLUID/LATE/COPY`<br>・`WaterPass` クラス全メソッド | `engine.ts` が `LAYER_FLUID` / `LAYER_SCENE` 定数を import (L169) | **低〜中**。`userData.fluid` / `userData.preWater` / `userData.lateChecked` の契約は変更しない。 |
| **`src/render/environment.ts`** | **描画・影・マテリアル・PostFX連携部**<br>・`setShadowQuality`, `configureShaders`, `updateViewProj`, `renderFrame`<br>・シェーダマテリアル構築 (`material`, `solidMaterial`, `depthMaterial`, `solidDepthMaterial`, `water`, `skyMaterial`)<br>・`shadowMap.render` フック, `markShadow`, `prepareSplitCycle`, `isChunkInShadowSlice`, `stepSplitShadow`, `drawSplitSlice`, `updatePostParams` | ・天候/気候/降水ロジック (`BIOME_CLIMATE`, `DriftField`, `AtmosphereFx` 等)<br>・**A-1**: 圧縮 Quad 用 `packedSolidMaterial` / `packedCutoutMaterial` / 深度マテリアル追加 | **中〜高**。<br>1. `engine.ts:syncWeatherEnvironment()` (L11565) が `skyMaterial` / `waterUniforms` / `clouds` / `stars` を上書きするため、`sky.renderOrder` (O-15) や `uShadowK` (O-12) 変更時の整合を必須確認。<br>2. **A-1 契約**: A-1 の新設マテリアルは `registerClonedMaterial()` と `this.failed` フォールバックへ統合する。 |
| **`src/game/engine.ts`** | **描画呼び出し・カリング・影トリガ部のみ（局所変更）**<br>・`WebGLRenderer` 初期化 (L2523-2543)<br>・`cullChunks()` 内の影・可視判定・Opaque順 (L8696-8872)<br>・メインループ内の影更新トリガ〜`renderFrame` 呼び出し (L31328-31366)<br>・`captureScreenshot()` (L5059-5061) | ・**A-1**: `solidSub` / `cutoutSub` の `cullChunks` カリング・影配列追加<br>・**A-2**: 4×4 チャンク `RegionMesh` 統合＋`multiDrawElementsWEBGL`<br>・**A-5**: チャンク/サブチャンク更新 | **最高（多担当競合・要統合契約）**。<br>**① A-2 との `O-14` 統合契約**: A-2 リージョン統合時は個別 `Mesh.renderOrder` が無効化されるため、A-3 が `RegionMesh.renderOrder` をリージョン中心距離順（`-0.49 〜 -0.01`）に設定し、**A-2 が `multiDraw` コマンド配列（`counts` / `offsets`）をリージョン内でカメラ距離順（フロントトゥバック）に積む**。<br>**② A-1 との契約**: `cullChunks` の `_cullSolid` / `_cullCutout` に加え、A-1 の `solidSub` / `cutoutSub` も同一の可視・影・`_shadowOnlyCasters` 制御下に置く。 |

### 5.2 v7 実物取得後の再照合チェック項目（実装着手前ゲート）

`minecraft-web-r15-reviewed-v7-verified-source.zip` を取得したら、**1行もコードを書く前に**以下の全項目を順に照合・記録すること。

1. **成果物ハッシュ照合**:
   - 取得 zip の SHA256 が `f935cc46...` と一致することを確認。
2. **Three.js バージョンと MSAA 内部実装照合**:
   - `package.json` の `three` バージョンを確認し、**`node_modules/three/` 全体** で `updateMultisampleRenderTarget` が `gl.invalidateFramebuffer` を既に呼んでいるか確認。
3. **ゲート G-INV 照合（`invalidateFramebuffer` 既存箇所）**:
   - `src/` 全体で `invalidateFramebuffer` / `blitFramebuffer` を検索し、v7 で既導入の箇所をリスト化。O-1 の挿入対象から既導入箇所を除外。
4. **ゲート G-BLOOM 照合（bloom 省略既存箇所）**:
   - v7 の `postfx.ts` / `environment.ts` で bloom 省略ロジックの実装箇所・条件式・`godOn` 共存時の `bloom[0].rgb` 残留防止・`uBloom = 0` リセット有無を確認。
5. **ゲート G-MSAA 照合（`sceneRT` 統一と MSAA 4x 要件）**:
   - v7 の `environment.ts:renderFrame` および `postfx.ts:sceneTarget` における `samples: 4` vs `samples: 0` の切替条件を確認。`sceneRT (samples: 4)` 統一（O-3）時の帯域増と O-1 相殺を実機計測で確定。
6. **関数シグネチャ・行番号の再マッピング**:
   - `postfx.ts`, `waterPass.ts`, `environment.ts`, `engine.ts` の各該当関数の行番号・シグネチャ・uniform 名を v7 実物で更新。
7. **夜間影スキップ（O-12）のモブ・エンティティ・Split 状態影響確認**:
   - v7 でモブやアイテムが夜間 (`sinA <= -0.02`) やネザー・エンドで `sun.castShadow` の影響を受けないことを確認し、スキップ突入時の `sun.castShadow = false` ＋ Split 強制リセット＋復帰時 `markShadow(true)` 仕様を確定。
8. **ベースライン（A）のスナップショット＆性能計測採取**:
   - 最適化適用前の v7 実物で、§4.1 の 6 シーン（＋奇数解像度）× 4 品質プリセットの参照画像（PNG）と、§4.2 の CPU/GPU/Resolve 計測値を取得・固定し、以降の各最適化を **1項目ずつ独立コミット＆A/B 検証** で適用する。
