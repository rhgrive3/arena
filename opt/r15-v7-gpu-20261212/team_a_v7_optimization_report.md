# Minecraft Web R15 v7 GPU最適化 最終レポート — Team A（GPU / 描画 / Mesher）

- **基準ブランチ / ZIP**: `rhgrive3/arena` `transfer/r15-v7-20261211` (`f78d2706fa0f301b87a09d354c661141b54f5bb6`) / `minecraft-web-r15-reviewed-v7-verified-source.zip` (`10,135,874` bytes, SHA-256 `f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a`)
- **ローカル最適化ブランチ**: `v7-opt-team-a`（最終 HEAD `797b561` / 基準タグ `baseline-v7` at `6f97ec6` / 12/11 チェックポイント `2448f79` から継承）
- **GitHub 納品ブランチ**: `rhgrive3/arena` `opt/r15-v7-gpu-20261212`（readback 検証済み）
- **CPU 側統合ステータス（未統合明記）**: `opt/r15-v7-cpu-world-mem-20261211` は 2026-12-12 確認時点で依然として中間性能退行を含む旧 HEAD `0b0aa02208cbf4972a29ddf20899ade204c541c4` のまま未更新のため、指示に従い **GPU 単独の完全納品を優先** し、`opt/r15-v7-integrated-20261212` への両チーム統合は **未実施（CPU 最終 HEAD 確定待ち）** としています。
- **厳守制約**: `main` マージ禁止・デプロイ禁止・force push 禁止・無関係データ削除禁止。高画質 / MSAA 4x / Fancy Leaves / 影 / 水 / AO / 解像度 / 描画距離 7 / シミュレーション距離 5 / Worker 2 上限 / Mob 数・AI・物理・RNG・20TPS・地形生成・セーブ互換をすべて維持。

---

## 1. デフォルト製品経路での最適化発動マトリクス（URL フラグなし起動）

理論値・単体テスト・オプトイン経路を混同せず、URL パラメータなしの**デフォルト製品起動**で何が実際に発動しているかを厳格に分類します。

| トラック / 最適化 | デフォルト製品経路 | 発動実測・位置づけ |
| :--- | :---: | :--- |
| **A-1: Packed Quad (`20 B/quad`, GPU頂点復元)** | **opt-in (`?packedQuad=1`)** | デフォルト OFF。`Environment` 側の 4 マテリアルは遅延生成化済みで、デフォルト起動時のオーバーヘッドは **0**。実 WebGL2 4マテリアルコンパイル 0 エラー・合成 AO/光/flip **RMSE `0.0000`**・実地形 `>1/255` 差分 **0 px** を実証済み。`RegionArena`（デフォルト ON）と排他のため opt-in 維持。 |
| **A-2: 4×4 `RegionArena` + `WEBGL_multi_draw` / Tier 2 Coalesced** | **デフォルト ON（発動済み）** | 実 Chromium WebGL 2.0 製品経路で **`WEBGL_multi_draw` 稼働・`gl.getError() === 0`** を実証。1フレームあたり総インデックス描画呼出 **-36.5%**（Tier 1: `170.00 → 108.00`）、Tier 2 マスクフォールバック **-30.9%**（`170.00 → 117.50`）、`liveBuffers` **-53.6%〜-65.1%**、`liveVAOs` **-53.8%〜-61.5%**。`translucent` は厳格に通常透過経路を維持。 |
| **A-3: `postfx.ts` / `waterPass.ts` / `environment.ts`** | **デフォルト ON（発動済み）** | v7 既実装・既不採用候補（`O-8`, `O-2b`）を完全回避し、Pass 2 後 / Composite 後 `invalidateFramebuffer`（`77→99`, `90→110`, `10→20`）、`focusRT` `R16F`（DoF ON で `r16f: 1→3`）、`COMPOSITE_FRAG` 分岐ガード、PostFX-OFF `sky.renderOrder = 1` がすべて `glErr = 0` で稼働。 |
| **A-4: `mesher.ts` 最適化（6方向ビットマスク / レイヤスキップ / `directPack` 統一 / `Math.imul`）** | **デフォルト ON（発動済み）** | 頂点数・転送量は完全一致（`solidVerts: 800396`, `waterVerts: 48828`, `uploadMB: 32.4`）。WASM SIMD (`v128`) はコピー込み E2E 寄与 `2.7%` < ゲート基準 `15%` のため **実測に基づき撤回・不採用**。 |
| **A-5: 16×16×16 Section 部分再生成・7系統 Dirty・`cancel`・Worker2 LRU ミラー** | **デフォルト ON（発動済み）** | `setBlock` → `invalidateAffectedChunks` → Worker 部分再生成 → `mountChunkSections` → `regionArena.upsertSlot` まで接続済み。初回編集は `meshSectionsFull`、2回目以降の同一 Worker 連続編集で `meshSectionsDelta` 発動。`mirrorMiss` 時の Mode 3 自動復旧 100% 修正済み。 |
| **撤回・削除済み項目** | **撤回済み** | (1) WASM SIMD (`v128`)、(2) 未使用デッドコード `releaseCpuAfterUpload`、(3) デフォルト起動時の `createPackedQuadMaterials` 無条件生成（遅延生成へ置換）。 |

---

## 2. 12/12 実 WebGL 2.0 検証で発見・修正した重大バグ一覧（計4ラウンドの敵対的監査）

12/11 の設計2ラウンド＋統合コード監査（Round 3）に加え、12/12 に **実 Chromium 156 WebGL 2.0 (OpenGL ES 3.0 / ANGLE SwiftShader / `WEBGL_multi_draw: true` / `MAX_SAMPLES: 4`)** で実働5体による実機相当テスト＆独立敵対的監査（Round 4）を実施し、静的テストでは見逃していた実 GL バグをすべて特定・修正・再検証しました。

| 重大度 | 対象ファイル | 発見された実不具合（修正前） | 根本原因と修正内容（`797b561`） | 修正後の実測確認 |
| :---: | :--- | :--- | :--- | :--- |
| **Critical** | `src/render/regionArena.ts` | **B-1**: 毎フレーム `GL_INVALID_OPERATION (1282)`（`drawElements(4, 3, 5123, 0)`）<br>**B-2**: 空・雲・遠景が真っ黒消失（`nonBlackRatio 56.5%`）<br>**B-3**: Fancy Leaves (`cutout`) 完全消失<br>**B-4**: 影完全消失 | `resetBindingState(r)` が Three.js r187 で未定義の `r.state.bindings` を参照して `r.state.reset()` へ落ち、FBO/深度/ビューポートを破壊しつつ VAO キャッシュをリセットしていなかった。さらにカラーパスとシャドウパスが `drawCounts`/`drawLen` を共有して上書きしていた。<br>→ `drawBucket()` では `VERTEX_ARRAY_BINDING`/`ARRAY_BUFFER_BINDING` のみ退避・復元（FBO/viewport非破壊）、レンダーパス外は `r.resetState()` へ変更、シャドウ専用 `shadowDrawCounts`/`shadowDrawByteOffsets`/`shadowDrawLen` を分離。 | `verify_gl_region_arena.mjs --only=all`: **全ゲート PASS, `gl.getError() === 0`**。<br>`verify_gl_visual_ab.mjs`: **全3フェーズ `glErr=0`, `nonBlackRatio=100.00%`**, Fancy Leaves・影・AO・PostFX ON/DoF/OFF すべて目視正常復帰。 |
| **Medium** | `src/render/packedQuadShader.ts` | AO 勾配クワッドで最大 `4〜5/255` の色差 | sRGB 空間でラスタライザ補間していたため Linear 補間のベースラインと乖離。<br>→ VS で `pow(pqColorSrgb, 2.2)`、FS で `pow(vPackedColor, 1/2.2)` へ修正。 | `verify_gl_quad20.mjs`: 合成4隅AO/光/色/flip **RMSE `0.0000` / maxDiff `0`（完全ビット一致）**、実地形 Solid/Cutout **`>1/255` 差分 `0 px`**。 |
| **High** | `src/world/chunkJob.ts` | `mirrorMiss` 時に Mode 3 自動復旧が 100% 失敗し `meshOnly` フル再生成へ転落 | `mirrorMiss: true` 返却オブジェクトに `dirtySectionMask` / `lightDirty` / `includeSkirt` が欠落していた。<br>→ 返却フィールドを補完。 | `verify_a5_deep.mts`: `mirrorMissCount: 56` に対し `mirrorMissMissingDirtyMaskCount: 0`（100% 復旧）。 |
| **High** | `src/game/engine.ts` | in-flight 中の別セクション編集に伴う `cancelInFlightChunk` で先行セクションの dirty ビットが消失し得る | `inFlightDirtyMasks` / `inFlightLightDirty` / `inFlightSkirtDirty` を追加し、`cancel` / `mirrorMiss` 時にビット論理和で復元。 | `verify_a5_deep.mts` 100回バースト PASS、`tsc --noEmit` 0 エラー。 |
| **Medium** | `src/world/chunkJob.ts` / `src/game/engine.ts` | `latestRevByKey` の無制限増大（リーク）、`mountChunkSections` の `waterMinX..waterMaxZ` 未更新、`isMobile` 未渡し、未使用 `releaseCpuAfterUpload` 残存 | `LATEST_REV_CACHE_MAX = 256` LRU 化、流体 AABB 再計算追加、`matchMedia('(pointer: coarse)')` 接続、デッドコード削除、マテリアル遅延生成化。 | `latestRevByKeyUnboundedLeak: false`（256有界）、全テスト PASS。 |

---

## 3. 実測データ（理論値・合成ベンチ vs デフォルト製品経路実測値の厳格分離）

### 3.1 【デフォルト製品経路・実 WebGL 2.0 実測】`verify_gl_region_arena.mjs --only=all`
環境: Chromium `156.0.8078.114` / WebGL 2.0 (OpenGL ES 3.0) / ANGLE SwiftShader / `WEBGL_multi_draw: true` / `MAX_SAMPLES: 4` / URL フラグなし / シード `12345` / `640×360` / 連続 6 フレーム平均

| 指標（1フレーム平均） | Baseline v7 | Team A Tier 1（デフォルト） | Team A Tier 2（`WEBGL_multi_draw` マスク） |
| :--- | ---: | ---: | ---: |
| `multiDrawElementsWEBGL` 呼出数 | `0` | **`18.33`** (`drawcount: 49.50`) | `0` |
| `drawElements` 呼出数 | `170.00` | **`89.67`** (うち trigger `18.33`) | **`117.50`** (うち trigger `17.33`) |
| 合計インデックス描画呼出数 | `170.00` | **`108.00` (-36.5%)** | **`117.50` (-30.9%)** |
| `liveBuffers` (`create` / `delete`) | `1,346` (`1449`/`103`) | **`624` (-53.6%)** | **`470` (-65.1%)** |
| `liveVAOs` (`create` / `delete`) | `275` (`296`/`21`) | **`127` (-53.8%)** | **`106` (-61.5%)** |
| `gl.getError()` / `consoleErrors` | **`0` / `0`** | **`0` / `0`** | **`0` / `0`** |

- **タイトル復帰リソース解放（`Save & quit to title` + 5フレーム）**: `liveBuffers: 636 → 118`（`518` 解放）、`liveVAOs: 130 → 31`（`99` 解放）、`glErrors: []`。

### 3.2 【デフォルト製品経路・実 WebGL 2.0 画質＆不変条件】`verify_gl_visual_ab.mjs`
- **全3フェーズ（`postfx_on_default`, `postfx_on_dof`, `postfx_off`）**: `glErr = 0`, `consoleErr = 0`, `nonBlackRatio = 100.00%`, `MSAA = 4`, `distance = 7`, `simulationDistance = 5`, `workersMax = 2`。
- `invalidateFramebuffer` 発動増加: PostFX ON `77 → 99`, DoF ON `90 → 110`, PostFX OFF `10 → 20`（すべて `glErr = 0`）。`focusRT R16F`: DoF ON で `1 → 3`。
- PNG 目視確認: Fancy Leaves（cutout）・地面の影・AO・PostFX ON/DoF/OFF すべて正常描画。
- *(注記: シード固定でも初期スポーン座標にランダムオフセットが入る仕様のため、同一座標での厳密 RMSE/PSNR 比較および水辺座標での `waterPass` 水面目視は、実機/手動操作での確認項目として次節の計測手順に含めています。)*

### 3.3 【実 WebGL 2.0 Quad20 コンパイル＆ピクセル等価性（opt-in 経路）】`verify_gl_quad20.mjs`
- 4マテリアル（`packedSolid`, `packedCutout`, `packedSolidDepth`, `packedCutoutDepth`）: `compileCalls: 18, linkCalls: 9`, **compile/link/warning/GL エラー 0 件**。
- 256×256 `gl.readPixels` 比較:
  - 合成（4隅AO / Smooth Light / バイオーム色 / flip=0,1）: **RMSE `0.0000`, maxDiff `0`, 差分 0/65,536 px**
  - 実地形 Solid: **RMSE `0.1180`, maxDiff `1`, `>1/255` 差分 `0 px (0.00%)`**
  - 実地形 Cutout: **RMSE `0.1025`, maxDiff `1`, `>1/255` 差分 `0 px (0.00%)`**
  - Shadow Depth Solid / Cutout: **maxDiff `1` / `0` (RMSE `0.0028` / `0.0000`)**

### 3.4 【A-5 セクション部分再生成 深掘り・500回編集ストレス】`verify_a5_deep.mts`
- **境界・Dirty・光・AO 等価性**: **45/45 ビット完全一致**（`lightDirty=false` キャッシュヒット 26 回含む）。
- **100回バーストキャンセル**: `cancelCountByJobId=34`, `cancelCountByStaleRev=33`, `staleMountRejected=33`, `epochSwitchAccepted=true`。
- **500回マルチチャンク編集（64チャンク跨ぎ、LRU eviction + `mirrorMiss=56` 発生）**:
  - 送信バイト: `197,120 B → 50,147 B` (**-74.56%**) / 受信バイト: `688,038 B → 137,292 B` (**-80.05%**)
  - 処理時間 `p50`: `14.119 ms → 4.593 ms` (**-67.5%**) / `p99`: `349.575 ms → 324.199 ms`
  - メモリ有界性: `chunkMirror=48`, `sectionLightCache=16`, `nbDataCache=64`, `latestRevByKey=256`（リーク 0）
- **単一チャンク連続1ブロック編集（`verify_a5_sections.mts`, N=25, ミラー確立後）**: 送信 **-99.28%** (`197,120 → 1,416 B`), 受信 **-75.69%**, `p50` **-71.8%** (`26.365 → 7.429 ms`)。

### 3.5 【理論値・合成ベンチ（参考値・製品実測と分離）】
- `scripts/test-region-arena.ts`（モック合成 64チャンク×6セクション全可視仮定）: Tier 1 `128 → 8 (-93.8%)`, Tier 2 Coalesced `380/384 (99.0%)`（※実カメラカリング込みの製品経路実測は 3.1 節 `-36.5%` / `-30.9%`）。
- `scripts/test-packed-quad.ts`（`?packedQuad=1` 単体 IPC）: `160 B/quad → 20 B/quad (-87.5%)`（※デフォルト製品経路では opt-in のため 0%）。
- `scripts/bench-chunk-pipeline.ts`（81チャンク初回生成 ABBA 3回）: 頂点数完全一致（`solidVerts: 800396`, `waterVerts: 48828`, `uploadMB: 32.4`）。`medianMs.mesh` 平均 `-6.4%` (`11.48 → 10.75 ms`), `sumMs.mesh` 平均 `-2.2%` (`1547.7 → 1513.0 ms`)。一方 `fill` を含む `sumMs.total` は VM CPU 揺らぎ下で `+3.8%` であり、初回生成 E2E の純短縮は実機再測定対象。

---

## 4. 検証マトリクス（PASS / FAIL / NOT RUN）

| 検証項目 | ステータス | 結果・根拠 |
| :--- | :---: | :--- |
| TypeScript (`tsc --noEmit`) | **PASS** | エラー `0` 件 |
| 本番ビルド (`node build-lowmem.mjs`) | **PASS** | `Standalone HTML 17,838,814 bytes`（Baseline `17,728,472 bytes`, `+0.62%`） |
| 独立パッチ適用 (`git apply --check`) | **PASS** | `baseline-v7` へ無衝突適用可能 |
| `verification/r15-v7/verify.mts .` | **PASS** | `719` targeted assertions PASS |
| `scripts/test-render-batching.ts` / `test-optimization.ts` | **PASS** | `11/11` / `13/13` PASS |
| `scripts/test-packed-quad.ts` / `test-region-arena.ts` | **PASS** | `8/8` / `8/8` PASS |
| `verification/r15-v7/verify_a5_sections.mts` / `verify_a5_deep.mts` | **PASS** | 45/45 ビット等価、100バースト、500編集ストレス、`mirrorMiss=0`欠落、LRU有界 全 PASS |
| `verification/r15-v7/verify_gl_quad20.mjs`（実 WebGL 2.0） | **PASS** | 4マテリアル実コンパイル 0 エラー、合成 RMSE `0.0000`、実地形 `>1/255` 差分 `0 px` |
| `verification/r15-v7/verify_gl_region_arena.mjs --only=all`（実 WebGL 2.0） | **PASS** | 製品経路 Tier 1/2 + Part 2 全ゲート PASS、**`gl.getError() === 0`** |
| `verification/r15-v7/verify_gl_visual_ab.mjs`（実 WebGL 2.0） | **PASS** | 全3フェーズ `glErr=0`, `nonBlackRatio=100%`, Fancy Leaves/影/AO/PostFX 正常確認 |
| 実機 GPU フレームタイム / GPU タイマー（PC / iPad Safari / Android） | **NOT RUN（実機未検証）** | VM は SwiftShader ソフトウェア GL のみのため、実機 GPU 性能・帯域・熱挙動は未計測 |
| WebGPU `drawIndexedIndirect` 実機比較 | **NOT RUN（実機未検証）** | Chromium Headless 環境で `navigator.gpu === false` |
| 水辺固定座標での `waterPass` 実画面 A/B 比較 | **NOT RUN（実機未検証）** | 初期スポーン座標ランダム性により水辺未進入。下記手順で実機確認可能 |

---

## 5. 実機計測手順（PC / iPad Safari / Android 向け）

1. **ビルド＆ローカル配信**:
   ```bash
   git apply team_a_v7_integrated.patch
   node build-lowmem.mjs ./dist_opt
   npx http-server ./dist_opt -p 8080 --cors
   ```
   （Baseline v7 も同様に `./dist_base` で `-p 8081` 配信）
2. **同一条件設定**:
   - 高画質 (`high`)、MSAA 4x、Fancy Leaves ON、影 ON、描画距離 7、シミュレーション距離 5、Worker 2、同一シード・同一 `/tp` 座標（水辺＋森林＋影が映る位置）で計測。
3. **比較項目**:
   - **A. デフォルト製品経路 (`http://host:8080`) vs Baseline (`http://host:8081`)**: FPS / frame time (p50/p95/p99), `EXT_disjoint_timer_query_webgl2` GPU 時間、Chrome DevTools / Safari Web Inspector の Draw Call 数・VRAM 使用量。
   - **B. Tier 2 フォールバック確認（iPad Safari / Android WebGL2）**: `WEBGL_multi_draw` 非対応環境でエラー 0・Coalesced 描画が正常動作することを確認。
   - **C. `?noRegionArena` 比較**: `RegionArena` ON vs OFF の実機 GPU 差分を切り分け確認。
   - **D. ブロック連続編集テスト**: 光源・水・階段・葉を境界（`y=63/64`, `x/z=0/15`）で連続設置/破壊し、フレームスパイク・影/AO 破綻ゼロを確認。

---

## 6. 成果物 SHA-256 チェックサム

- `team_a_v7_integrated.patch`: `c649333faee1f995cd7833fa0a7d0fbc1dde2f4b6910c09a9fc8bdcd1e364825`
- `minecraft-web-r15-v7-team-a-optimized-source.zip`: `4a8d1f6431789e91e43bc2eed0dbe9f6bf09f4574c90a60aae0a2e8dd509bd3a`
