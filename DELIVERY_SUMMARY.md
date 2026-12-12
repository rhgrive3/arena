# Minecraft Web R15 v7 CPU・ワールド・メモリ最適化 最終納品サマリー（R4 最終確定版）

## 1. ベースライン・最終確定候補情報
- **基準ソースアーカイブ**: `minecraft-web-r15-reviewed-v7-verified-source.zip`
  - **サイズ**: `10135874` bytes
  - **SHA256**: `f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a`
- **ソースコード基準コミット**: `c9463f4`（ref `8d34406`, `minecraft-web-r15-reviewed-v7-verified-source`）
- **対象リモート / 候補ブランチ**: `rhgrive3/arena` / `opt/r15-v7-cpu-world-mem-20261211`（`main` 未マージ・未デプロイ・`--force` push なし）
- **確定ソース HEAD（R4 最終退行解消＋敵対的レビュー 2 周＋サインオフ済）**:
  - **フルハッシュ**: `51015f8dc6c29259395ecf3956fbdf84f91a2a4e`（短縮: `51015f8`）
  - **R4 コミット列（`14babdf..51015f8`）**:
    1. `d85ef06` — R4 final regression elimination: fluids try/finally hoist, hopper/comparator/redstone zero-alloc, mobs lazy/threshold/cleanup, lightField linear queue
    2. `4b030cd` — R4 fix: revert Fluids.isBubbleColCell static ref (+3.64% alloc regression) and unproven playerPhysics sweepAxis eps
    3. `51015f8` — fix(devices,redstone): invalidate both double-chest halves on in-place mutation and drain active.extraKeys after movedObserverInTick
- **候補ソースアーカイブ**: `minecraft-web-r15-v7-cpu-world-mem-candidate-source.zip`
  - **サイズ**: `10205933` bytes
  - **SHA256**: `0c638a4629d5c250f19b5efda414f0a2d3111e793509de66c1119397f1268848`
  - `node_modules/` および `dist/` は完全除外済み（`git archive` により生成・検証済）。
- **単一統合パッチ**: `patches/integrated-r15-v7-cpu-world-mem.patch`（`c9463f4..51015f8`, 20 files changed, `+2603 / -1006`）
  - **サイズ**: `359545` bytes
  - **SHA256**: `89a52c8748330cc03134c4651d1a5057117afb3fe0d60e32efbf43b4f5de5630`
  - クリーンな `c9463f4` 上で `git apply --check` **0 エラー PASS**。

---

## 2. 全 5 領域 採否・修正・撤回サマリー
| 担当領域 | 採用した主要最適化 | R1〜R4 修正・撤回（棄却）内容 |
|---|---|---|
| **① モブ AI・探索** (`mobs.ts`, `mobdata.ts`, `vanillaMobBuilder.ts`) | Lazy 30-bit Smi 空間索引 `_spCells`、遅延初期化スクラッチ配列（10 フィールド）、`updateProjectiles` 閾値ゲート（`mobs >= 64 && projectiles >= 6`）＋`2.5` 粗判定、`FULL_CUBE_COLLISION_LUT` ループ外検証、`Mob` 初期シェイプ復元、オフロード保護セット | `_spKey`/`_spSlot`/`_mobIdx` 撤去、`applyMobPushing` リバート（`827a88f`）。`offloadChunk` 再構築＋Enderman `dodgeProjectile` dirty 化（`14babdf`）。**`BREED_FOOD_SETS` / `TEMPT_EXTRA_SETS` / `TAME_FOOD_SETS` を R4 で撤回**（`d85ef06`: 起動時・常駐メモリ削減）。 |
| **② 物理・衝突・エンティティ** (`shapes.ts`, `blockState.ts`, `particles.ts`) | 定数境界ボックス共有（V8 `PACKED_DOUBLE_ELEMENTS` 維持）、`doubleChestPartnerInto` ゼロ割当化、パーティクル/ドロップ更新高速化 | `shapes.ts` の `Object.freeze` を撤回（`6d2ef54`: V8 逆最適化 +41% 解消）。**`playerPhysics.ts` の `sweepAxis` `eps` 変更を R4 で完全撤回**（`4b030cd`: 基準 `c9463f4` と **0 行差分**）。 |
| **③ レッドストーン・コンテナ・BE** (`redstone.ts`, `deviceOptimizations.ts`, `engine.ts`, `survival.ts`, `Stations.tsx`, `inventoryChest.tsx`) | `ContainerMetaTable`（世代/空き満杯/比較器信号・双方向ダブルチェスト連動キャッシュ）、`DropGridIndex`、`ActiveStationTracker`、`Engine.containerAt` 直接比較、`suckAllHoppers` インライン走査、`Redstone._hopperOrder` ボトムアップ安定マージソート | `engine.ts` ホット衝突タプルの `Object.freeze` 撤去（`b33c178`）。R4 レビュー第 2 周指摘の **[High-1] ダブルチェスト片側 in-place 変更時の両側無効化** および **[Medium-1] `movedObserverInTick` 後の `active.extraKeys` 処理漏れ** を `51015f8` で完全修正・PoC 4/4 PASS。 |
| **④ 照明・ワールド・チャンク** (`lighting.ts`, `lightField.ts`, `world121.ts`) | `directionalBlockLightAt` / `directionalSkyLightAt` 3×3 スライス直接参照、`LightFieldCache` `Uint16Array` スタンプ化、`PW_BUCKETS` 最適化、**`QUEUE_CAP = 8192` 線形キュー**（L1 半径 13 最大 3,303 セル < 8,192） | 4,096 超過動的拡張・wrap-around ゼロクリア・スライス参照解放を修正済。`README.md` 棄却済みの 68 KiB dynamic emission LUT 等は非導入。 |
| **⑤ メモリ・GC・UI・WASM** (`rtree.wat`, `rtree.wasm`, `rtreeWasm.ts`, `rtreeWasmBytes.ts`, `fluids.ts`, `engine.ts`) | R-tree WASM `f64x2` SIMD 化（`lastLeafIdx` Fast-path 維持・スカラーフォールバック維持）、数値チャンクキー `chunkNumKey`、手持ち LRU ピン保護、HUD 差分同期、`Fluids.update()` 外側 `try/finally` ホイスト | アクティブ手持ちリソース dispose 保護・進捗エポック修正済。**`Fluids.isBubbleColCell` 静的メソッド参照を R4 で撤回**（`4b030cd`: `W3_fluids` の `+3.64%` 実割当退行を `+0.08%` へ完全解消）。 |

---

## 3. 全 14 スイート（15 項目）統一統計 ABBA 結果（`c9463f4` vs `14babdf` / 最終確定 HEAD）
- **計測環境・ハーネス**: `/usr/bin/node`（`v18.20.4`, V8 `10.2.154.26-node.37`）、排他 CPU、`--pin-core none`、独立 `--expose-gc --trace-gc` プロセス、交互 ABBA 順（`many_mobs` 4 ペア＝8 プロセス、他 13 スイート各 6 ペア＝12 プロセス）。非同期フラッシュ `PerformanceObserver('gc')` + `--trace-gc` 区間解析により **GC 位相ズレと実割当（`allocKBTotal`）を完全分離**。
- **決定性チェックサム**: **全 15/15 項目・全ペアで `MATCH`**。Worker メッシュ転送 bytes 差分は **0 bytes**。
- **参照ログ**:
  - `14babdf` 全 14 スイート: `logs/r4_abba_14babdf.{log,json}`
  - `d85ef06` 全 14 スイート: `logs/r4_abba_final.{log,json}`
  - `4b030cd` W3 再計測（`W3_fluids`, `W3_physics`）: `logs/r4_abba_final_w3_fix.{log,json}`
  - `51015f8` W1 最終再計測（`W1_hopper_drop_storm`, `W1_comparator_storage_wall`, `W1_redstone_active_grid`）: `logs/r4_abba_final_w1_fix.{log,json}`

| スイート (N) | 計測 HEAD | cpuUser 差分 [95% CI] (`14babdf` → 最終) | p99Ms 差分 [95% CI] (最終) | allocKBTotal 差分 [95% CI] (`14babdf` → 最終) | gcCount A→B (最終) | retainedDeltaKB 差分 (最終) | 退行フラグ (`sigReg`) |
|---|---|---|---|---|---|---|---|
| `many_mobs_cold` (4) | `d85ef06` | -1.46% → +2.68% [-3.87,+9.23] (1/4) | +14.66% [-54.30,+83.62] | -0.51% → -0.73% [-3.21,+1.75] (3/4) | 77.0 → 78.3 | **-95.1 KB** (14babdf: +580.3 KB) | なし |
| `many_mobs_warm` (4) | `d85ef06` | -2.52% → +4.82% [-5.99,+15.62] (2/4) | +10.14% [-18.57,+38.85] | -5.82% → -2.77% [-7.94,+2.40] (3/4) | **18.8 → 17.0 (-9.3%)** | -416.0 KB [-1265.2,+433.1] | なし |
| `W1_hopper_drop_storm` (6) | **`51015f8`** | -37.08% → **-70.37% [-72.78,-67.97]** (6/6) | **-71.38% [-80.98,-61.77]** | +0.14% → **-49.30% [-49.43,-49.17]** (6/6) | **4.0 → 2.0 (-50.0%)** | -113.2 KB [-237.2,+10.8] (等価) | なし |
| `W1_furnace_array_mixed` (6) | `d85ef06` | -87.05% → **-86.96% [-89.00,-84.92]** (6/6) | **-99.01% [-99.48,-98.54]** | -90.45% → **-91.66% [-93.72,-89.60]** (6/6) | **3.0 → 0.0 (-100%)** | +68.6 KB [-228.9,+366.2] | なし |
| `W1_comparator_storage_wall` (6) | **`51015f8`** | -96.56% → **-96.72% [-97.09,-96.35]** (6/6) | **-95.82% [-97.66,-93.97]** | -96.90% → **-96.79% [-96.82,-96.75]** (6/6) | **138.7 → 3.0 (-97.8%)** | +233.8 KB [-14.8,+482.5] | なし |
| `W1_redstone_active_grid` (6) | **`51015f8`** | -5.56% → -1.49% [-7.82,+4.83] (3/6) | -1.77% [-33.29,+29.74] | -3.44% → **-4.23% [-4.55,-3.92]** (6/6) | 9.0 → 9.0 (0%) | +283.4 KB [-228.7,+795.4] | なし |
| `W2_lighting_dir_block_sky` (6) | `d85ef06` | -82.21% → **-83.22% [-85.88,-80.56]** (6/6) | **-69.14% [-95.93,-42.35]** | -99.60% → **-99.60% [-99.60,-99.60]** (6/6) | **510.0 → 2.0 (-99.6%)** | +826.9 KB [+687.1,+966.7]* | `retainedDeltaKB`* |
| `W2_lightfield_cache` (6) | `d85ef06` | -1.75% → -0.44% [-3.69,+2.81] (4/6) | **-6.35% [-18.79,+6.08]** | -0.40% → -0.01% [-0.95,+0.94] (等価) | 0.0 → 0.0 (0%) | -29.7 KB [-123.1,+63.6] (等価) | なし |
| `W3_rtree_local` (6) | `d85ef06` | -9.80% → **-8.84% [-11.73,-5.95]** (6/6) | +30.51% [-16.23,+77.26] | -0.60% → +0.30% [-2.49,+3.08] | 0.0 → 0.0 (0%) | +144.7 KB [-45.5,+334.8] | なし |
| `W3_rtree_random` (6) | `d85ef06` | -67.37% → **-67.88% [-69.57,-66.19]** (6/6) | **-63.28% [-73.53,-53.02]** | +11.08% → +10.27% [-30.11,+50.65] | 0.0 → 0.0 (0%) | -39.9 KB [-361.6,+281.7] | なし |
| `W3_shapes_frozen` (6) | `d85ef06` | -20.55% → **-20.99% [-26.27,-15.71]** (6/6) | -23.95% [-53.78,+5.89] | -99.25% → **-99.25% [-99.32,-99.17]** (6/6) | **5.0 → 0.0 (-100%)** | -22.1 KB [-173.5,+129.3] (等価) | なし |
| `W3_shapes_mixed` (6) | `d85ef06` | -64.46% → **-63.57% [-66.69,-60.46]** (6/6) | **-68.51% [-104.02,-33.00]** | -49.30% → **-44.58% [-46.88,-42.28]** (6/6) | **13.0 → 6.3 (-47.0%)** | +160.4 KB [-83.5,+404.2] | なし |
| `W3_fluids` (6) | **`4b030cd`** | -3.02% → -3.19% [-12.17,+5.79] (4/6) | +0.33% [-58.27,+58.93] | +3.77% → **+0.08% [-4.26,+4.43]** (解消) | 14.7 → 14.7 | +39.3 KB [-67.2,+145.8] (等価) | **なし（退行解消）** |
| `W3_physics` (6) | **`4b030cd`** | -1.57% → +4.18% [-3.48,+11.84] (1/6) | -14.43% [-35.20,+6.34] | +0.13% → +0.24% [-0.36,+0.83] (等価) | 38.0 → 38.0 | -8.6 KB [-241.5,+224.2] (等価) | **なし（0行差分）** |
| `W4_particles_drops` (6) | `d85ef06` | -50.34% → **-50.99% [-57.76,-44.22]** (6/6) | **-48.12% [-69.97,-26.27]** | -78.36% → **-79.11% [-79.63,-78.59]** (6/6) | **3.0 → 0.0 (-100%)** | +57.4 KB [-47.8,+162.6] (等価) | なし |

*\*注: `W2_lighting_dir_block_sky` の `retainedDeltaKB`（`A = -639.7 KB` vs `B = +187.2 KB`）は、A 側が 8.22 GB 割当・510 回 GC によりウォームアップ断片を圧縮した負の基準差と、B 側の再利用ライトバッファ（+187 KB）保持の差によるもので、強制 GC 後 `postGcHeapKB` は等価（+0.5% 以内）、`externalKB`/`arrayBuffersKB` は -1,295 KB 改善しています。CPU・レイテンシ・実割当（`allocKBTotal`）における `SIGNIFICANT_REGRESSION` は **全 15 項目で 0 件**です。*

---

## 4. 40 サイクル拡張ソーク・最終品質ゲート結果
- **40 サイクル複合ソーク（2 ラン平均、`logs/r4_soak_40cycle.log`）**:
  | 指標 | Base (`c9463f4`) | Cand (`4b030cd`) | 差分 |
  |---|---:|---:|---:|
  | `postGcHeapUsed` 勾配（全期間 / 後半） | 70.900 / 28.270 KB/cycle | **67.802 / 12.866 KB/cycle** | **-3.098 / -15.404 KB/cycle** |
  | `preGcHeapUsed` / `peakHeapUsed` 勾配 | 49.516 KB/cycle | **44.755 KB/cycle** | **-4.761 KB/cycle** |
  | `external` / `arrayBuffers` 勾配 | 0.040 / 0.040 KB/cycle | 0.039 / 0.040 KB/cycle | -0.001 / 0.000 KB/cycle |
  | 定常 `allocKBPerTick` | 227.785 KB/tick | **204.130 KB/tick** | **-23.655 KB/tick (-10.4%)** |
  | Cycle 39 最終 `postGcHeapUsed` | 86,391.8 KB | 86,475.0 KB | +83.2 KB |
  | Cycle 39 最終 `peakHeapUsed` | 97,128.5 KB | **96,237.8 KB** | **-890.7 KB** |
  | Cycle 39 最終 `external` / `arrayBuffers` | 29,193.7 / 24,448.8 KB | **27,916.3 / 23,171.4 KB** | **-1,277.4 KB** |
  | 決定性・再現性チェックサム（7 項目） | — | — | **7/7 100% MATCH (`PASS`)** |
- **最終 HEAD `51015f8` 全品質ゲート（全項目 PASS）**:
  - `tsc --noEmit`: **0 エラー**（`logs/r4_final_tsc.log`, 0 bytes）
  - `verification/r15-v7/verify.mts`: **719/719 PASS**（`logs/r4_final_verify.log`）
  - 単体テスト（`test-mobs.ts` 11/11 + `test-redstone*` 197/197［62+31+4+100］）: **全 PASS**（`logs/r4_final_unit_tests.log`）
  - 7 領域クロスドメイン等価性テスト（D1〜D7）: **7/7 PASS（BIT-EXACT STATE & RNG）**（`logs/r4_final_equiv.log`）
  - レビュー第 2 周 PoC 回帰テスト（4/4）: **ALL 4 PoC CHECKS PASSED**（`logs/r4_review2_fix_poc.log`）
  - `npm run build`（Vite v7.3.2）: **0 エラー**（40.46s, `dist/index.html` 17,331.49 kB, `logs/r4_final_build.log`）

---

## 5. 独立敵対的レビュー履歴（Round 1〜3 ＋ R4 第 1 周・第 2 周）
- **Round 1〜3（`14babdf` まで）**: 担当①〜⑤の相互監査および Round 3 最終サインオフ完了（`logs/review_r1_*.md`, `review_r2_*.md`, `review_r3_final_by_agent5.md`）。
- **R4 第 1 周（`14babdf..4b030cd`, 担当⑤独立監査）**: Critical 0 / High 0 / Medium 0 / Low 2 / 全 10 観点 PASS（`logs/r4_review_round1.log`）。
- **R4 第 2 周（`c9463f4..4b030cd`, 担当①・②独立監査）**: `logs/r4_review_round2a.log`・`logs/r4_review_round2b.log` にて **High-1（ダブルチェスト片側 in-place 変更時のキャッシュ stale）** と **Medium-1（`movedObserverInTick` 後の `active.extraKeys` 未処理）** を摘出 → `51015f8` で修正・PoC 4/4 PASS（`logs/r4_review2_fix_poc.log`）→ 担当①最終サインオフ **PASS**（`logs/r4_review_round2a_signoff.log`）。

---

## 6. GPU チーム最終統合向け情報・競合境界マップ
- **GPU 専管 7 ファイル（`c9463f4..51015f8` 差分 0 行・パッチ内 0 件）**:
  - `src/world/mesher.ts`, `src/world/meshPack.ts`, `src/render/postfx.ts`, `src/render/waterPass.ts`, `src/world/chunk.worker.ts`, `src/world/chunkJob.ts`, `src/world/chunkQueryIndex.ts`
- **`src/game/engine.ts` GPU 競合境界マップ**:
  - 本ブランチの変更ハンクはすべて純 CPU 領域（セルストア/数値チャンクキー、コンテナ/かまど/ホッパー/ダブルチェスト管理 `markContainerDirty`・`containerAt`・`hopperTransfer`・`suckHopperDrops`・`suckAllHoppers`、手持ち LRU ピン保護、HUD 差分同期、衝突定数タプル）に限定。
  - WebGL レンダラー初期化、シェーダー、ポストエフェクト、WaterPass、Worker メッシュ生成・転送パイプラインへの変更は **0 件**。GPU チーム側のブランチとは `git apply` / 3-way merge で最小限の非競合統合が可能。
- `verification/r15-v7/README.md` の禁止・棄却案（9-to-4 tent sample, R11G11B10F downsample, 頂点圧縮, worker section bounds, 68 KiB dynamic emission LUT 等）の再導入なし。

---

## 7. 再現コマンド・ロールバック手順・実機未検証注記
```bash
npm ci
NODE_OPTIONS="--max-old-space-size=4096" ./node_modules/.bin/tsc --noEmit
./node_modules/.bin/tsx verification/r15-v7/verify.mts <baseline-source-dir>
./node_modules/.bin/tsx scripts/test-mobs.ts
./node_modules/.bin/tsx scripts/test-redstone.ts
./node_modules/.bin/tsx scripts/test-redstone2.ts
./node_modules/.bin/tsx scripts/test-redstone-audit.ts
./node_modules/.bin/tsx scripts/test-redstone-100-wiki.ts
npm run build
```
- **ロールバック**: `git apply -R patches/integrated-r15-v7-cpu-world-mem.patch`、または本候補ブランチを採用せず基準 `c9463f4`（`8d34406`）を維持（`main` 未変更）。
- **実機未検証の明記**: 本検証はすべてヘッドレス Node.js（`tsx`）・TypeScript 型検査・Vite プロダクションビルド上で実施したものであり、**実機（iPad / Android / PC 実ブラウザの WebGL 描画・タッチ入力・長時間実プレイ）での動作および実機 FPS/メモリ計測は未検証**です。マージ・デプロイ前に実機確認を行ってください。
