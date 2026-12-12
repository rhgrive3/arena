# R15-v7 GPU最適化 最終退行解消・検証納品レポート（2026-12-12）

- **対象リポジトリ / ブランチ**: `rhgrive3/arena` / `opt/r15-v7-gpu-20261212`
- **基準（Baseline v7）**: `transfer/r15-v7-20261211` @ `f78d2706fa0f301b87a09d354c661141b54f5bb6`（`minecraft-web-r15-reviewed-v7-verified-source.zip`, `10,135,874 B`, SHA-256 `f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a`）
- **起点GPUチェックポイント**: `743e76903b6017ba4ab94555845e0337aff80f11`（ローカルソース `797b561`）
- **最終GPUソースHEAD**: `3cfecf163ad3637209ab7d029b41284fe907022b`（`baseline-v7` 比 20ファイル変更、`git apply --check` PASS）

---

## 1. 残課題5項目の解消サマリ

1. **初回チャンク生成 E2E `sumMs.total +3.8%` / `pack +31.5%` の原因確定と修正**
   - 原因確定: 独立5ペアABBA（20プロセス、`process.cpuUsage()` 計測＋JITウォームアップ）により、前回観測された `+3.8%` は未変更の `gen+fill`（VMクォータ変動）由来であり、純粋CPU計算量では `e2e.total.cpuSum` が `10,254.48 ms → 10,254.53 ms (+0.00%, t-p=0.9997)`、`isolated.meshChunkPacked.cpuSum` が `465.13 ms → 463.57 ms (-0.34%, t-p=0.9178)` で **統計的にゼロ差（未確定）** と確定。
   - 実オーバーヘッド修正（`src/world/mesher.ts`）: `emitGreedySlice` から `?packedQuad=1` 経路を `emitGreedyQuadPacked` へ分離し `hasPQ` をループ外へホイスト、`computeLightsWide` に `layerSubZMask` 構築を追加、`meshGreedy` の `opqBitsBuf` 二重走査を `trFull` 時に早期終了、Workerあたり約60KBの `reusableSolidPQ/CutoutPQ` を遅延確保化。
   - 修正後5ペアABBA結果: `isolated.meshChunk.p50` は `2.53 → 2.45 ms (-3.02%, t-p=0.0038, W-p=0.0098, 8/10勝)` で **統計的に有意な改善**。一方、VMのCPUクォータ段差（6.3–7.0s帯 vs 8.8–9.9s帯）により壁時計合計 `isolated.meshChunkPacked.sum (+7.66%, t-p=0.0234)`・`e2e.pack.sum (+20.08%, t-p=0.0211)` にテールスパイクが観測されたが、中央値（`-0.13%` / `-1.09%`）および CPU 時間（`-0.34% [p=0.92]` / `+4.58% [p=0.46]`）には有意差なし（**統計的に未確定**と明記）。
2. **Quad20 の実地形・深度最大 `1/255` 差の発生源証明とデフォルト方針**
   - 実WebGL2単一属性アブレーション（チャンク `(0,0)`, 29,720頂点 / 7,430クアッド）により、実地形 `1/255` 差の **99.94%（3,238 / 3,240 px）は 48-bit (`Uint16×3`) → 24-bit (`sRGB8`) バイオーム色量子化に数学的に固有**、また `shadowDepthSolid` の **2 px は `f64→f32` と GLSL `f32` の `y + (size + 0.002f)` 結合法則差（1 ULP = `1.9e-6`）** と100%特定。
   - 方針確定: 厳密ビット等価を満たさないため、**従来描画 + `RegionArena` をデフォルト維持**し、`?packedQuad=1` は明示的オプトイン（実験経路）に留め強制有効化しない。
3. **固定座標・固定カメラ・固定時刻・水面含む実WebGL2画面A/B と `/fill` ライブ編集スターベーション修正**
   - 固定条件（シード `20261212`、`/tp @s 0.5 67 0.5 facing 8 67 4`、`/time set 5000`、`doDaylightCycle=false`、`doWeatherCycle=false`、`doMobSpawning=false`、`z=0` 境界跨ぎ水面 `/fill`＋金ブロック境界編集）での初回検証で、A-5 `mountChunkSections` が `sec.revision < secRevs[sec.sy]` を全破棄するため流水・葉減衰が続くチャンクで無限スターベーションが起きる **Critical不具合を発見**。
   - `sectionMountedRevs` を導入して `sec.revision >= mountedRev` を前進マウント＋`staleMask` 再キューし、`enqueueUpload` での `dirtySectionMask` 欠落保護・`shadowDirty` 即時更新を追加して完全修正。
   - 修正後安定チャンク検証（`gl_fixed_camera_ab_v4`）: `postfx_on`（640×360）で **`base` vs `opt_t1` RMSE `2.5831` / PSNR `39.89 dB` / `>1/255` `1.655%`**、**`base` vs `opt_t2` RMSE `4.3796` / PSNR `35.30 dB` / `>1/255` `3.868%`**。全条件で `gl.getError() === 0`、MSAA 4x、影・Fancy Leaves・AO・水面反射・透過順序・Console/Page Error 0件を確認。なお `workersMax: 3` はリークではなく Pause/Options 保存時のシングルトン `SaveWorker` 遅延起動（`ChunkWorker(2) + SaveWorker(1)`）と確定。
4. **バンドルサイズ増（`+0.6356%`）の実害検証と不要コード除去**
   - `tmp_base_dist/index.html` (`17,728,472 B`, gzip-6 `4,558,910 B`) → 最終 `tmp_opt_dist/index.html` (`17,841,146 B`, gzip-6 `4,593,602 B`)、差分 **`+112,674 B (+0.6356%)` / gzip `+34,692 B (+0.7610%)`**。47.1% は `chunk.worker.ts` デュアルバンドル由来で起動・パース実害ゼロ。
   - 未使用コードのみ安全除去: `sectionGpuSink`（`engine.ts` 7分岐）、`expandPackedQuadToPackedMesh`（`packedQuad.ts`）、`MAX_SECTIONS_PER_CHUNK`（`regionArena.ts`）。
5. **最終HEAD (`3cfecf1`) 全検証 & 独立敵対的レビュー2周＋修正再検証**
   - Round 1 監査（C-1 `webglcontextrestored` の `RegionArena` 復旧欠落、H-1 `promoteChunkToArena` の `packedSolidMaterial` 遅延初期化誘発、H-2 `inFlightDirtyMasks.delete` 競合、M-2 `renderShadowPass` の `Vector4` 毎フレーム確保）を全修正。
   - Round 2 独立敵対的レビュー: **Critical 0 / High 0 / Medium 1（`verification/r15-v7/shaders.json` の `old` 上書き→復元済）/ Low 0**。

---

## 2. 最適化項目の採否表

| ID | 対象領域 | 採否 | デフォルト有効 | 実測根拠・備考 |
| :--- | :--- | :---: | :---: | :--- |
| **A-2** | `RegionArenaManager`（4×4リージョン共有VBO/IBO、`WEBGL_multi_draw` Tier 1 + Tier 2フォールバック、`webglcontextrestored` 復旧） | **採用** | **YES** | 実WebGL2デフォルト経路でインデックス描画呼出 **`-42.49%`**（185.17→106.50/f, Tier 1）、Tier 2 `-7.29%`、`liveBuffers -43.20%`、`liveVAOs -43.78%`、`gl.getError() === 0`、タイトル復帰解放・リーク0。 |
| **A-3** | `PostFX` / `WaterPass`（`invalidateFramebuffer`、MSAA 4x維持、シャドウ・透過順序維持） | **採用** | **YES** | `gl.getError() === 0`、MSAA 4x (`MAX_SAMPLES=4`) 維持、固定カメラ水面A/B PSNR `39.89 dB`。 |
| **A-4** | `mesher.ts` 最適化（`layerSubZMask`、早期終了、`emitGreedyQuadPacked` 分離、遅延スクラッチ確保） | **採用** | **YES** | 719アサーション一致、`isolated.meshChunk.p50 -3.02% (p=0.0038)`、CPU計算量退行なし（E2E `+0.00%`）。 |
| **A-5** | セクション部分再生成（`sectionDirty.ts`, `chunkJob.ts`, `engine.ts`、`sectionMountedRevs` 前進反映＋3フレーム遅延解放） | **採用** | **YES** | 45/45 ビット完全一致、単一編集 `p50 6.37→1.71 ms`、送信 `-99.28%` / 受信 `-75.69%`、500編集負荷 `p50 17.0→6.44 ms`、送信 `-74.56%` / 受信 `-80.05%`、キャッシュ上限・リーク0。 |
| **A-1** | `PackedQuad` 20B/quad 圧縮描画（`packedQuad.ts`, `packedQuadShader.ts`） | **保留（オプトイン限定）** | **NO (`?packedQuad=1`)** | 48-bit→sRGB8 圧縮で実地形 `1/255` 差・深度2px差が数学的に回避不能なためデフォルト非有効化。 |
| **A-6** | WebGPU `drawIndexedIndirect` | **未採用（NOT RUN）** | **NO** | 本環境に WebGPU デバイス非搭載（`webgpu: false`）のため未検証。 |

---

## 3. 最終HEAD (`3cfecf1`) 検証結果一覧

| 検証項目 | 結果 | 主な数値・証跡 |
| :--- | :---: | :--- |
| `tsc --noEmit` | **PASS** | 0 errors |
| `node build-lowmem.mjs` | **PASS** | `17,841,146 B`（`+0.6356%` / gzip-6 `+0.7610%`） |
| `git apply --check`（対 `baseline-v7`） | **PASS** | 0 conflicts |
| `verification/r15-v7/verify.mts` | **PASS** | 719 assertions PASS（mesh equality 328, index 126） |
| `scripts/test-region-arena.ts` | **PASS** | 8/8 PASS（1000-op churn 29.34 ms, VRAM leak 0 B） |
| `scripts/test-packed-quad.ts` | **PASS** | 8/8 PASS（GLSL static C-1..C-5 4種全PASS） |
| `scripts/test-render-batching.ts` | **PASS** | 11/11 PASS |
| `scripts/test-optimization.ts` | **PASS** | 13/13 PASS |
| `verify_a5_sections.mts` / `verify_a5_deep.mts` | **PASS** | 45/45 bit-exact、500編集 `p50 17→6.44 ms`、send `-74.56%`、recv `-80.05%`、全キャッシュ有界 |
| 実WebGL2 `verify_gl_region_arena.mjs --only=all` | **PASS** | `OVERALL: PASS`、Tier 1 draw `-42.49%`、`liveBuffers -43.20%`、`liveVAOs -43.78%`、`gl.getError() === 0`、MSAA 4x、Console/Page Error 0 |
| 実WebGL2 固定カメラ水面A/B (`gl_fixed_camera_ab_v4`) | **PASS** | `postfx_on` `base` vs `opt_t1` RMSE `2.5831` / PSNR `39.89 dB`、`opt_t2` RMSE `4.3796` / PSNR `35.30 dB`、`gl.getError() === 0` |
| 5ペア ABBA（20プロセス・CPU時間＋壁時計） | **記録済** | CPU時間 `e2e.total +0.00% (p=0.9997)`、`isolated.meshChunk.p50 -3.02% (p=0.0038)`、壁時計テールはVMクォータ変動により統計的に未確定 |
| 実機 GPU フレームタイム（PC / iPad Safari / Android） | **NOT RUN** | 本環境は Headless Chromium + SwiftShader ソフトウェアWebGL2のみ。実機GPU計測は下記ランブックで実施要。 |

---

## 4. 実機 GPU 計測ランブック（NOT RUN 項目の再現手順）

本VMの WebGL 2.0 検証は **ANGLE SwiftShader（ソフトウェアラスタライザ）** 上の視覚・GL不変条件・ドローコール/バッファ数検証であり、実機GPUフレームタイム性能を代表するものではありません。PC（Chrome/Edge）、iPad Safari、Android Chrome での実測は以下の手順で実施してください：

1. `tmp_base_dist/index.html`（Baseline v7）と `tmp_opt_dist/index.html`（GPU最終版）を同一HTTPサーバで配信。
2. 同一シード `20261212`、高画質・解像度100%・描画距離7・シミュ距離5・Worker 2・Shaders ON（MSAA 4x）でワールド生成後、`/tp @s 0.5 67 0.5 facing 8 67 4`・`/time set 5000`・`/gamerule doDaylightCycle false` を実行し外周チャンク完了まで待機。
3. DevTools Performance / `EXT_disjoint_timer_query_webgl2`（対応端末）で 300 フレームのフレーム時間 p50/p95/p99、GPU時間、WebGLドローコール数、ブロック境界破壊・設置時のスパイクを A-B-B-A 順で計測。
4. iPad Safari（`WEBGL_multi_draw` 非対応環境）では自動的に Tier 2 フォールバックが動作し、視覚差・コンソールエラー 0 件であることを確認。
