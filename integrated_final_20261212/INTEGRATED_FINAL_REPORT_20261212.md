# R15-v7 CPU + GPU 独立統合ブランチ 最終検証納品レポート（2026-12-12）

- **対象リポジトリ / ブランチ**: `rhgrive3/arena` / `opt/r15-v7-integrated-20261212`
- **基準（Baseline v7）**: `transfer/r15-v7-20261211` @ `f78d2706fa0f301b87a09d354c661141b54f5bb6`（`minecraft-web-r15-reviewed-v7-verified-source.zip`, SHA-256 `f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a`）
- **統合元 CPU 最終版**: `opt/r15-v7-cpu-world-mem-20261211` @ `1849c6105896793c73c05c2f540997c5578d9aee`（全22ファイル、Round 3 サインオフ済）
- **統合元 GPU 最終版**: `opt/r15-v7-gpu-20261212` @ `627fb2e34fe3c3fc403c47ac4df50d91cc6bb37e`（ソース HEAD `3cfecf163ad3637209ab7d029b41284fe907022b`、Round 2 サインオフ済）
- **統合最終ソース HEAD**: `0945067182ce53613db240a8c0a266ba7f3f5080`（`baseline-v7` 比 40 ファイル変更、`+13,992 / -1,321`、`git apply --check` PASS）

---

## 1. 意味論的統合サマリ

- **重複ファイル**: `src/game/engine.ts` の **1 ファイルのみ**。CPU 専管 21 ファイルおよび GPU 専管 10 ファイルは完全に非重複（0 diff で両側を完全保持）。
- **`src/game/engine.ts` の意味論的統合確認**:
  - `chunkNumKey` を GPU 追加経路（`promoteChunkToArena`, `mountChunk`, `disposeChunk`, `cullChunks`）を含め全 26 箇所で統一。
  - `clearWorld` / `disposeChunk` で CPU 側（`_containerMeta`, `_activeStations`, `redstone`, `farming`, `mobs`）と GPU 側（`regionArena`, `inFlightDirtyMasks`, `sectionRevisions`, `sectionMountedRevs`, `sectionMeshCaches`, `sectionGpuFence`）が漏れなく共存。
  - Round 1 独立敵対的レビューで検出した **M-1**（`disposeChunk` の `regionArena?.removeChunk(c.cx, c.cz)` が `stillOwned` ガード前にあった点）を `if (!remount && stillOwned)` 内へ移動し、再マウント済みチャンクの誤削除リスクを解消（コミット `0945067`）。
  - Round 2 独立敵対的レビュー（サインオフ監査）: **Critical 0 / High 0 / Medium 0 / Low 0（SIGN-OFF PASS）**。

---

## 2. 最終統合 HEAD (`0945067`) 全検証結果

| カテゴリ | 検証項目 | 結果 | 実測値・証跡 |
| :--- | :--- | :---: | :--- |
| **型検査・ビルド** | `tsc --noEmit` | **PASS** | 0 errors |
| **型検査・ビルド** | `node build-lowmem.mjs` | **PASS** | `17,874,572 B`（Baseline `17,728,472 B` 比 `+146,100 B / +0.8241%`、gzip-6 `+0.9889%`） |
| **パッチ検証** | `git apply --check`（対 `baseline-v7`） | **PASS** | `--binary` パッチ 0 conflicts |
| **共通回帰** | `verification/r15-v7/verify.mts` | **PASS** | **719 assertions PASS**（mesh equality 328, index 126） |
| **CPU 回帰** | `scripts/test-mobs.ts` | **PASS** | **11/11 PASS** |
| **CPU 回帰** | `scripts/test-redstone.ts` / `test-redstone2.ts` / `test-redstone-100-wiki.ts` | **PASS** | **100/100 Wiki 回路全 PASS** |
| **GPU 回帰** | `scripts/test-region-arena.ts` | **PASS** | **8/8 PASS**（1000-op churn `24.48 ms`, VRAM leak `0 B`） |
| **GPU 回帰** | `scripts/test-packed-quad.ts` | **PASS** | **8/8 PASS**（GLSL static C-1..C-5 4種全PASS） |
| **GPU 回帰** | `scripts/test-render-batching.ts` / `test-optimization.ts` | **PASS** | **11/11 PASS** / **13/13 PASS** |
| **GPU A-5 回帰** | `verify_a5_sections.mts` / `verify_a5_deep.mts` | **PASS** | **45/45 bit-exact**、500編集負荷・全キャッシュ有界・リーク 0 |
| **実 WebGL 2.0** | `verify_gl_region_arena.mjs --only=all`（統合版 `tmp_int_dist/index.html`） | **PASS** | **`OVERALL: PASS`**。Tier 1 総 Indexed Draw **`155.67 → 83.34 (-46.46%)`**、`liveBuffers` **`1,401 → 489 (-65.10%)`**、`liveVAOs` **`283 → 110 (-61.13%)`**、Tier 2 `liveBuffers -52.75%` / `liveVAOs -51.59%`、タイトル復帰解放済、`gl.getError() === 0`、MSAA 4x、Console/Page Error 0 |
| **独立敵対的レビュー** | Round 1（M-1/M-2/L-1 検出・修正）→ Round 2（サインオフ） | **PASS** | **Critical 0 / High 0 / Medium 0 / Low 0（SIGN-OFF PASS）** |
| **実機 GPU 性能** | PC / iPad Safari / Android 実機フレームタイム・WebGPU | **NOT RUN** | 本環境は Headless Chromium + SwiftShader ソフトウェア WebGL2 のみ。実機計測は別途実施要。 |

---

## 3. 維持された不変条件

- 高画質・解像度・描画距離 7・シミュレーション距離 5・Worker 2・Mob 数 / AI / 物理 / RNG・20 TPS・MSAA 4x・Fancy Leaves・影・AO・水面反射・透過順序・地形生成・セーブ互換・全仕様を完全維持。
- `?packedQuad=1` は引き続きデフォルト OFF（オプトイン限定）、従来描画 + `RegionArena` がデフォルト有効。
- `main` マージおよびデプロイは一切未実施。
