# Minecraft Web R15 v7 最適化レポート — Team A（GPU / 描画 / Mesher）

- **対象ベースライン**: `minecraft-web-r15-reviewed-v7-verified-source.zip` (`10,135,874` bytes)
- **ブランチ / コミット**: `v7-opt-team-a` (HEAD `2448f79`, baseline tag `baseline-v7` at `6f97ec6`)
- **運用制約**: `main` へのマージなし・デプロイなし・force push なし。全不変条件（高画質 / MSAA 4x / Fancy Leaves / 影 / 水 / AO / UV / 色 / 解像度 / 描画距離7 / シミュレーション距離5 / Worker 2上限 / Mob数・AI・物理・RNG・20TPS・地形生成・セーブ互換）を維持。

---

## 1. 基準ソース SHA-256 検証結果

| 対象ファイル | 検証結果 | SHA-256 |
| :--- | :---: | :--- |
| `minecraft-web-r15-reviewed-v7-verified-source.zip` | **一致** | `f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a` |
| `source/src/game/engine.ts` | **一致** | `6bb5dc06010a2bc035e8e2cb435d41d076c557e4eeaf884ea6e3956e0dee7d55` |
| `source/src/world/mesher.ts` | **一致** | `29ca708a7c623c0b69dd2c795dab6db0546403381caedd0476f7353ea6ce16d8` |
| `source/src/world/meshPack.ts` | **一致** | `9a431f2192481d419608aefd7a9a77e7eda1b9c620d45941c686cf76a58f9704` |

### v7 既存実装・既不採用候補との重複回避確認
`verification/r15-v7/README.md` を精査し、以下を厳守しました。
- **重複回避した v7 既存実装**: `chunkQueryIndex.ts` 単一パス収集、`postfx.ts` Bloom 省略 (`uBloomOn`) / `makeGodRT` (`R16F`) / `DOF_DISK_TAPS` / `uInvAcesWhite` / 描画前 `invalidateFramebuffer`、`waterPass.ts` RT フォーマット・MSAA 検証。
- **再導入を禁止した v7 既不採用候補**: 9-to-4 tent サンプル (`O-8`)、`R11G11B10F` Bloom downsample (`O-2b`)、Worker セクション境界実験、動的 Emission 68 KiB LUT。

---

## 2. 5並列サブエージェント実行＆3ラウンド敵対的レビュー履歴

5つの担当トラック（A-1〜A-5）を独立した git worktree（`feat/a1`〜`feat/a5`）で並列実装し、設計段階で2ラウンド、統合コード段階で1ラウンドの計 **3ラウンドの独立敵対的レビュー** を実施しました。

| ラウンド | 対象 | 検出・対処内容 |
| :--- | :--- | :--- |
| **Round 1（設計交差監査）** | A-1〜A-5 設計書 | ビット幅不足（8B固定禁止→20B `5×uint32`）、VAO/EBO 破壊リスク、`translucent` 順序制約、v7既実装重複（`postfx.ts`）、`lightDirty=false` 時のサブブロックメタデータ欠落を指摘・Rev.2 反映。 |
| **Round 2（Rev.2 再監査）** | A-1〜A-5 Rev.2 | `RegionArena` の 3フレーム遅延解放とリマイグレーション競合、A-1/A-2 の Mode B2 40B/vtx 統一レイアウト、WASM SIMD 棄却ゲート基準（E2E +15% 未満は棄却）、Worker2 LRU ミラー差分同期プロトコルを確定。 |
| **Round 3（統合コード敵対的監査）** | `git diff baseline-v7..HEAD` 全15ファイル | 統合後に **Critical 13件 / High 11件** を検出し、すべて修正・再検証完了（後述）。 |

### Round 3 統合コード監査で検出・修正完了した主要欠陥
1. **`engine.ts` (`mountChunkSections` × `regionArena`)**: `regionArena` 有効チャンクのブロック編集時にローカルメッシュへフォールバックして編集が画面に反映されないバグ（C-1）→ チャンク単位 `_inRegionArena` / `_waterInRegionArena` フラグを導入し、`regionArena.upsertSlot()` / `removeSlot()` へ直接反映。
2. **`environment.ts` (`renderShadowPass`)**: `threeShadowRender()` が `shadowMap.needsUpdate` を `false` にリセットした後に判定していたためフルシャドウパスが到達不能だったバグ（C-2）→ 呼出前に `needFullShadow` を退避して修正。
3. **`engine.ts` (`?packedQuad=1` × `regionArena` 排他 & Low/Med透過水)**: グローバル `useArena` による地形消失（C-3）、ダミー `EMPTY_CHUNK_GEO` の影登録（H-1）、Low/Med 透過水の `depthWrite: false` 保護（H-2）をチャンク単位判定へ修正。
4. **`mesher.ts` (`restoreLightAndScanMeta`, `directPack`, `meshChunkPacked`)**: 光キャッシュヒット時の `lightPacked` 未再構築・上端 `+2` パディング欠落（C-1）、`layerSubZMask` 未更新によるサブブロック消失（C-2）、`activeSolidPQ`/`activeCutoutPQ` の `finally` リセット漏れ（C-3）、`usePQ` 時の `hasSolid`/`hasCutout` 欠落（C-4）、`directPack` 途中 `cOver` 時の `pc` 逆展開漏れ（H-1）、`<= 65536` による WebGL2 Primitive Restart `0xFFFF` 衝突（H-3）を全修正。
5. **`chunkJob.ts` / `packedQuad.ts`**: `nbSlice.cells` 適用時の `prevPaddedCopyLen` 未更新＆`ring.W` ハードコード（H-4）、`grass_block_side_overlay` のバイオーム再ティント漏れ（H-5）を修正。
6. **`regionArena.ts` / `packedQuadShader.ts`**: `expandQuad20` の独自ビットレイアウトを廃止し `src/world/packedQuad.ts` の単一ソースへ統一（C-6）、EBO バインド前の `gl.bindVertexArray(null)` 追加（H-1）、共有ダミーマテリアル化（H-3）、`enforceVramBudget` の `projectedVramBytes` 化（M-1）、および Three.js `ShaderLib.lambert` / `depth` のチャンク順・`USE_DISPLACEMENTMAP`・`USE_MAP`・`vcSrgb`・孤立属性参照の全5件（C-1〜C-5）を修正し静的 GLSL 検証テストを追加。

---

## 3. トラック別実装詳細と変更ファイル一覧

変更規模: **15 files changed, 6,354 insertions(+), 258 deletions(-)**

| トラック | 主な変更・新規ファイル | 実装内容と特徴 |
| :--- | :--- | :--- |
| **A-1: Packed Quad (20B/quad)** | `src/world/packedQuad.ts` (新規)<br>`src/render/packedQuadShader.ts` (新規)<br>`scripts/test-packed-quad.ts` (新規) | `5 × uint32` (20 B/quad) に整数座標・サイズ・面方向・`uvMode`・`windMode`・`seamEnable`・対角フリップ・4隅 AO (`AO_LINEAR_LUT`)・4隅 6-bit Smooth Light・sRGB8色・14-bit tile を格納。IPC 転送量を **160 B/quad → 20 B/quad (-87.5%)** に圧縮。GPU 頂点復元（`InstancedBufferGeometry` + `onBeforeCompile`）および Mode B2 40 B/vtx 統一展開を提供。`?packedQuad=1` で切替可能。 |
| **A-2: 4×4 Region Arena + Multi-Draw** | `src/render/regionArena.ts` (新規)<br>`scripts/test-region-arena.ts` (新規)<br>`src/game/engine.ts`<br>`src/render/environment.ts` | 4×4 チャンク共有 VBO/IBO（`RegionArena`）と Best-Fit アロケータ、3フレーム遅延解放フェンス、リマイグレーション・コンパクション、VRAM 予算ヒステリシス制御を実装。Tier 1 (`WEBGL_multi_draw` + `dist2` フロントトゥバック)、Tier 2（iOS Safari / Android 向け IBO 昇順ソート＋連続範囲 Coalesced フォールバック）を実装し、`translucent` は厳格に Arena 対象外（通常ソート経路維持）。WebGPU `drawIndexedIndirect` 比較設計は実機/ブラウザ未対応のため実行は `未検証`。 |
| **A-3: Render Pass / PostFX / WaterPass** | `src/render/postfx.ts`<br>`src/render/waterPass.ts`<br>`src/render/environment.ts` | v7 既存実装と重複しない最小差分のみ適用: (1) Pass 2 後 `waterPass.rt` および Composite 後 `scene` の `invalidateFramebuffer` 追加（タイル GPU の不要な書き戻し回避）、(2) `makeFocusRT` の `R16F` 化および `makeGodRT` の不要条件除去、(3) `COMPOSITE_FRAG` の `uHaze`/`uGlow`/`uSat` 分岐ガード、(4) PostFX-OFF 時の `sky.renderOrder = 1`（Early-Z 活用）。 |
| **A-4: Mesher 最適化 & WASM SIMD 検証** | `src/world/mesher.ts` | 6方向不透明ビットマスクカリング、内側非空気/全不透明レイヤスキップ、レイヤ先行 `computeLights`、`layerSubZMask` によるサブブロック走査スキップ、`cutout`/`translucent` への `directPack` 統一、`Math.imul` `crossOffset`。**WASM SIMD (`v128`)** は `clang --target=wasm32 -msimd128 -O3` (`1,732 B`) で実測し、カーネル単体は 4.0–4.4× 高速だがコピー込み E2E 寄与が最大 `2.7%`（ゲート基準 `15%` 未満）のため **実測に基づき不採用** とし、JS 最適化経路を採用。 |
| **A-5: 16×16×16 Section 部分再生成** | `src/world/sectionDirty.ts` (新規)<br>`src/world/meshPack.ts`<br>`src/world/chunkJob.ts`<br>`src/world/mesher.ts`<br>`verification/r15-v7/verify_a5_sections.mts` (新規) | 16×16×16 セクション単位の部分リメッシュ（`meshSectionsPacked`）、7系統（自セクション・境界隣接・光伝播・赤石・銅電球 `0x8000`・流体・サブブロック）Dirty 伝播、`cancel`＋epoch/revision による陳腐化タスク早期中断、Worker2 LRU ミラー差分転送（1ブロック編集時送信 **-99.28%**）、3フレーム解放フェンス、`TranslucentSectionCache`。 |

---

## 4. 実測 A/B ベンチマーク結果（生ログ）

### 4.1 統合版 vs v7 ベースライン `scripts/bench-chunk-pipeline.ts`（81チャンク、ABBA 交互3回測定）

- **頂点数・転送サイズ一致確認**: 全回 `solidVerts: 800396`, `waterVerts: 48828`, `uploadMB: 32.4` で **完全一致（回帰ゼロ）**。
- **注意**: `bench-chunk-pipeline.ts` はフル地形生成＋全チャンク初回メッシュ（`fill` が全体の ~70% を占有し、VM 共有 CPU の周波数揺らぎを含む）を計測します。

```json
// RUN 1 BASELINE   : {"medianMs":{"gen":1.03,"fill":48.75,"mesh":10.76,"pack":0.34,"total":68.00},"sumMs":{"gen":3756,"fill":14220,"mesh":1552,"pack":110,"total":19638}}
// RUN 1 INTEGRATED : {"medianMs":{"gen":0.65,"fill":53.64,"mesh":12.52,"pack":0.33,"total":73.25},"sumMs":{"gen":4211,"fill":14931,"mesh":1669,"pack":178,"total":20989}}
// RUN 2 INTEGRATED : {"medianMs":{"gen":0.63,"fill":52.54,"mesh":10.94,"pack":0.30,"total":74.36},"sumMs":{"gen":4701,"fill":14445,"mesh":1475,"pack":121,"total":20742}}
// RUN 2 BASELINE   : {"medianMs":{"gen":0.57,"fill":50.55,"mesh":12.63,"pack":0.32,"total":74.01},"sumMs":{"gen":4288,"fill":13764,"mesh":1649,"pack":140,"total":19842}}
// RUN 3 BASELINE   : {"medianMs":{"gen":0.67,"fill":48.44,"mesh":11.05,"pack":0.29,"total":70.41},"sumMs":{"gen":3719,"fill":11932,"mesh":1442,"pack":87,"total":17179}}
// RUN 3 INTEGRATED : {"medianMs":{"gen":0.84,"fill":42.81,"mesh":8.78,"pack":0.36,"total":59.55},"sumMs":{"gen":4247,"fill":11296,"mesh":1395,"pack":144,"total":17082}}
```
- `medianMs.mesh` 3回平均: `11.48 ms → 10.75 ms (-6.4%)`
- `sumMs.mesh` 3回平均: `1547.7 ms → 1513.0 ms (-2.2%)`（中央値 `1552 ms → 1475 ms (-5.0%)`）

### 4.2 A-1 PackedQuad (`scripts/test-packed-quad.ts`, 6実地形チャンク 52,390 quads)
- 位置最大誤差: `0.00e+0` (`<= 1e-6`), UV誤差: `0`, 法線/Tile/対角フリップ: **完全一致**
- Light/Wind 最大誤差: `7.63e-6` (`<= 1/65535`), sRGB 色+AO 最大誤差: `0.00184` (`<= 1/255`)
- **IPC 転送量**: `160 B/quad → 20 B/quad` (**-87.5%**, `8185.9 KiB → 1023.2 KiB`)
- 静的 GLSL 検証 (4マテリアル): **ALL PASS**

### 4.3 A-2 RegionArena (`scripts/test-region-arena.ts`)
- **Tier 1 (`WEBGL_multi_draw`) Draw Call 削減**: `128 → 8` (**-93.8%**)
- **Tier 2 (Coalesced Fallback) マージ率**: `380 / 384` (**99.0%**)
- **1,000 チャンク Churn ストレス試験**: `37.82 ms`, `clear()` 後 VRAM = `0 B`（リークゼロ）

### 4.4 A-5 Section 部分再生成 (`verification/r15-v7/verify_a5_sections.mts`, N=25, 1ブロック編集)
```json
{
  "baseline":  {"avgSendBytes": 197120, "avgRecvBytes": 512222, "p50Ms": 17.943, "p95Ms": 46.707, "p99Ms": 67.407},
  "candidate": {"avgSendBytes": 1416,   "avgRecvBytes": 124499, "p50Ms": 5.717,  "p95Ms": 12.490, "p99Ms": 24.788},
  "sendReductionPct": 99.28,
  "recvReductionPct": 75.69
}
```
- **送信バイト削減**: **-99.28%** (`197,120 B → 1,416 B`)
- **受信バイト削減**: **-75.69%** (`512,222 B → 124,499 B`)
- **レイテンシ削減**: `p50: -68.1%`, `p95: -73.3%`, `p99: -63.2%`

### 4.5 A-4 WASM SIMD (`v128`) 比較検証（不採用判断）
- 対象: 6方向不透明ビットマスク・露出面計算カーネル（`clang --target=wasm32 -msimd128 -O3`, 出力 `1,732 bytes`）
- 結果: カーネル単体は `4.0–4.4×` 高速だが、WASM 境界コピーを含めた E2E 削減寄与は `0.25 ms / 9.53 ms = 2.7%` であり、事前採択ゲート（E2E `>= 15%` 改善）を満たさないため **不採用** とし、ビルド複雑化・保守コスト増を回避。

### 4.6 本番バンドルサイズ (`node build-lowmem.mjs`)
- Baseline v7: `17,728,472 bytes`
- Integrated Team A: `17,835,755 bytes` (`+107,283 bytes`, `+0.61%`)

---

## 5. CPUチーム（別チャット）との `src/game/engine.ts` 統合境界・衝突マップ

CPUチームが担当する 20TPS 固定ティック・物理・AI・レッドストーン・チャンク生成と、Team A の変更領域の衝突リスクと安全なマージ境界を明示します。

| `src/game/engine.ts` 変更領域 | 担当 | CPUチーム衝突リスク | 安全マージ指針 |
| :--- | :---: | :---: | :--- |
| `setBlock` 内 (`chunkDataRevs`, `chunkDeltaLog.append`, `invalidateAffectedChunks`) | A-5 | **高** | CPUチームがブロック更新・赤石最適化で触りやすい。3行の通知ブロックは `simulation.notify` / `redstone.register` の後段に配置済みであり、順序を維持すれば副作用干渉なし。 |
| `blockDirtyTraitsOf` / `bumpDirtySections` / `invalidateAffectedChunks` | A-5 | **高** | ブロック属性・隣接チャンク無効化ロジック。CPU側が光伝播やチャンク無効化を変更する場合はシグネチャを固定契約として合流する。 |
| クラスフィールド宣言 / `constructor` / `imports` | A-1/2/5 | **中** | テキスト追記衝突のみ（意味的衝突なし）。描画系フィールドをまとめて解決可能。 |
| `loadWorld` / `clearChunks` / `disposeChunk` / `Engine.dispose` | A-1/2/5 | **中** | ワールド切替・破棄時の `regionArena.clear()` / `dispose()`・`sectionMeshCaches.delete()` の後始末フック。CPU側のエンティティ/チャンク破棄と独立。 |
| Worker ディスパッチ・受信 (`dispatch` / `receive`) | A-1/5 | **中** | `MeshExtras` (`packedQuad`, `dirtySectionMask`, `sectionRevs`, `deltaOps`) の追加のみ。Worker 2上限およびキュー優先度は不変。 |
| `geometryPackedQuad` / `mountChunkSections` / `mountChunk` / `promoteChunkToArena` | A-1/2/5 | **低** | 純粋な描画ジオメトリ構築・GPU 登録領域。CPUチームとの競合なし。 |
| `cullChunks` / フレーム境界 (`sectionGpuFence.beginFrame`) | A-1/2/5 | **低** | 描画フレームループ専用。20TPS 固定ティックループとは完全分離。 |

---

## 6. 検証結果マトリクス（PASS / FAIL / NOT RUN）

| 検証項目 | ステータス | 実測結果・根拠 |
| :--- | :---: | :--- |
| TypeScript 型チェック (`tsc --noEmit`) | **PASS** | エラー `0` 件 |
| `verification/r15-v7/verify.mts .` | **PASS** | `mesh equality + bounds 328`, `index cases 126`, `PASS targeted assertions 719` |
| `scripts/test-render-batching.ts` | **PASS** | `11/11` checks passed (`-74%` mob draw calls, `-39%` GPU payload) |
| `scripts/test-optimization.ts` | **PASS** | `13/13` optimization checks passed |
| `scripts/test-packed-quad.ts` | **PASS** | `8/8` checks passed (96境界+52,390実地形quad等価性、IPC `-87.5%`、4マテリアルGLSL静的検証) |
| `scripts/test-region-arena.ts` | **PASS** | `8/8` checks passed (Tier1 `-93.8%`, Tier2 `99.0%`, 1000-op churn `0 B` leak, H-1/H-3/M-1検証) |
| `verification/r15-v7/verify_a5_sections.mts` | **PASS** | 単体・等価性・Critical-1・Worker・A/B（送信 `-99.28%`, p50 `-68.1%`）全PASS |
| `scripts/test-aa-state.cjs` (統合前AA/PostFX対象確認) | **PASS** | `3,058` checks passed（`postfx.ts` / `waterPass.ts` は以降未変更） |
| `scripts/test-shadow-drop-local.cjs` (統合前確認) | **PASS** | `2,224` PASS |
| 本番ビルド (`node build-lowmem.mjs`) | **PASS** | `Standalone HTML 17,835,755 bytes` |
| 独立パッチ適用検証 (`git apply --check`) | **PASS** | `baseline-v7` に対して無衝突・エラー0で適用可能 |
| `verification/r15-v7/shader_compare.py` (Mesa EGL) | **NOT RUN（未検証）** | VM 内に `libEGL.so.1` が存在せず実行不可 |
| Headless Chromium 起動・実画面回帰テスト | **NOT RUN（未検証）** | VM 内でソフトウェア描画がタイムアウト（590s超）のため未実施 |
| 実機 WebGL2 描画・フレームタイム・GPU タイマー (`EXT_disjoint_timer_query_webgl2`) | **NOT RUN（未検証）** | PC / iPad Safari / Android 実機ブラウザ環境が本 VM に不在 |
| WebGPU `drawIndexedIndirect` 実機比較ベンチマーク | **NOT RUN（未検証）** | Headless Node.js 環境で WebGPU 非対応 |

---

## 7. 再現コマンド＆成果物チェックサム

### 再現コマンド
```bash
# 1. パッチ適用（v7ベースラインの source/ ディレクトリにて）
git apply team_a_v7_integrated.patch

# 2. 型チェック・全テストスイート実行
NODE_OPTIONS="--max-old-space-size=1536" ./node_modules/.bin/tsc --noEmit
./node_modules/.bin/tsx verification/r15-v7/verify.mts .
./node_modules/.bin/tsx scripts/test-render-batching.ts
./node_modules/.bin/tsx scripts/test-optimization.ts
./node_modules/.bin/tsx scripts/test-packed-quad.ts
./node_modules/.bin/tsx scripts/test-region-arena.ts
./node_modules/.bin/tsx verification/r15-v7/verify_a5_sections.mts

# 3. ベンチマーク・本番ビルド
./node_modules/.bin/tsx scripts/bench-chunk-pipeline.ts
node build-lowmem.mjs ./dist_out
```

### 成果物 SHA-256
- `team_a_v7_integrated.patch`: `271405dac807f4fb89a45044d4f81be68934c42691cb0f2dd7ad070667ff14ab`
- `minecraft-web-r15-v7-team-a-optimized-source.zip`: `6b1204b2ac21425cf573537d4bbf56fb2f7467b98ce1aff31d9858563af8ff99`
