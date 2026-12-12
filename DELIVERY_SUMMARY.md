# Minecraft Web R15 v7 CPU・ワールド・メモリ最適化 最終納品サマリー

## 1. ベースライン・候補情報
- **基準ソースアーカイブ**: `minecraft-web-r15-reviewed-v7-verified-source.zip`
  - **サイズ**: `10135874` bytes
  - **SHA256**: `f935cc463cb9c3fdd859ae81b71f0c6d0d16293dcaa1d908e65e67705a74e78a`
- **ソースコード基準コミット**: `c9463f4`（ref `8d34406`, `minecraft-web-r15-reviewed-v7-verified-source`）
- **対象リモート / 候補ブランチ**: `rhgrive3/arena` / `opt/r15-v7-cpu-world-mem-20261211`（`main` 未マージ・未デプロイ・force push なし）
- **最終統合コミット（Round 3 修正＆サインオフ済）**: `14babdf`（`fix(mobs): rebuild spatial cells in offloadChunk and dirty index on enderman dodgeProjectile`）
- **候補ソースアーカイブ**: `minecraft-web-r15-v7-cpu-world-mem-candidate-source.zip`
  - **サイズ**: `10175139` bytes
  - **SHA256**: `b677ead40a4b64cc38b75368003ab355fc316fa535edd20220115f611650647e`
  - `node_modules` および `dist` は除外済み（`git archive` により生成）。
- **単一統合パッチ**: `patches/integrated-r15-v7-cpu-world-mem.patch`（`c9463f4..14babdf`, 22 files changed）
  - **サイズ**: `374395` bytes
  - **SHA256**: `0820757b9b99e2e4c756d0215ea638e8235f195d559a6cf02377b63432d27644`

## 2. 全5領域 採否・修正・撤回サマリー
| 担当領域 | 主な採用最適化 | Round 1〜3 修正・撤回内容 |
|---|---|---|
| **① モブ AI・探索** (`mobs.ts`, `mobdata.ts`, `vanillaMobBuilder.ts`) | Lazy 30-bit Smi 空間索引 `_spCells`、`FULL_CUBE_COLLISION_LUT` ループ外検証＋インライン参照、`Mob` 初期シェイプ復元、オフロード保護セット化 | `many_mobs` warm 退行解消のため `_spKey`/`_spSlot`/`_mobIdx` 撤去・`applyMobPushing` の `_feetCellById` 参照リバート（`827a88f`）。Round 3 指摘により `offloadChunk` の `_spDirty` 再構築＋座標再確認ガード、および Enderman `dodgeProjectile` 後の `_spDirty = true` を追加（`14babdf`）。 |
| **② 物理・衝突・エンティティ** (`shapes.ts`, `blockState.ts`, `playerPhysics.ts`, `particles.ts`) | 定数境界ボックス共有、パーティクル/ドロップ更新高速化、V8 `PACKED_DOUBLE_ELEMENTS` 保持 | `Object.freeze` による V8 逆最適化（+41%）を撤去（`6d2ef54`）。呼び出し側ミューテーション 0 件確認済。 |
| **③ レッドストーン・コンテナ・BE** (`redstone.ts`, `deviceOptimizations.ts`, `engine.ts`, `survival.ts`, `Stations.tsx`, `inventoryChest.tsx`) | `ContainerMetaTable`（世代/空き満杯/比較器信号キャッシュ）、`DropGridIndex`（ホッパー落下物空間索引）、`ActiveStationTracker`（稼働かまど追跡）、`dueReps` 遅延リピータ最適化 | Round 1/2 指摘の全ミューテーション経路 `markContainerDirty` 補完・ダブルチェスト連動無効化。`engine.ts` ホット衝突タプルの `Object.freeze` 撤去（`b33c178`）。 |
| **④ 照明・ワールド・チャンク** (`lighting.ts`, `lightField.ts`, `world121.ts`) | `directionalBlockLightAt` / `directionalSkyLightAt` 3×3 スライス直接参照、`LightFieldCache` `Uint16Array` スタンプ化、`PW_BUCKETS` 最適化、動的拡張リングキュー | Round 1 指摘の 4,096 超過動的拡張・`Uint16Array` wrap-around ゼロクリア・スライス参照解放を修正済。`README.md` 棄却済みの 68 KiB dynamic emission LUT 等は非導入。 |
| **⑤ メモリ・GC・UI・WASM** (`rtree.wat`, `rtree.wasm`, `rtreeWasm.ts`, `rtreeWasmBytes.ts`, `fluids.ts`, `engine.ts`) | R-tree WASM `f64x2` SIMD 化（`RTREE_WASM_SCALAR_BYTES` 基準スカラーフォールバック維持）、数値チャンクキー `chunkNumKey`、手持ち LRU ピン保護、HUD 差分同期、流体配列再利用 | Round 1 指摘のアクティブ手持ちリソース dispose 保護・進捗エポック修正済。`6d2ef54` で `rtree_search` の `lastLeafIdx` Fast-path を復元（SIMD vs スカラー 48/48 境界一致）。 |

## 3. 最新 ABBA ベンチマーク結果（独立 `--expose-gc` プロセス、4ラウンド = 8プロセス、チェックサム全一致）
- **転送 bytes 差分**: Worker メッシュ転送および GPU 専管領域は未変更のため **0 bytes**。

| ワークロード | 指標 | Base (`c9463f4`) | Integrated (`r3-fix`) | 変化率 / 倍率 | チェックサム |
|---|---|---:|---:|---:|---|
| **P64 `many_mobs` [COLD]** (`r3_many_mobs_after.log`) | cpuUser / avg | 14,624.9ms / 128.121ms | 14,628.7ms / 127.801ms | +0.03% / -0.25% | `0x1cabf25f` MATCH |
| | P50 / P95 / P99 | 87.953 / 265.525 / 361.527ms | 90.557 / 257.238 / 336.337ms | +2.96% / -3.12% / -6.97% | |
| | GC / heapDelta | 74.25回 (357.37ms) / 28,766.5KB | 75.50回 (350.77ms) / 29,166.9KB | -1.84% GCms | |
| **P64 `many_mobs` [WARM]** (`r3_many_mobs_after.log`) | cpuUser / avg | 5,324.2ms / 42.428ms | 5,307.7ms / 40.303ms | **-0.31%** / **-5.01%** | `0xcd04d4f7` MATCH |
| | P50 / P95 / P99 | 38.159 / 78.149 / 97.228ms | 35.532 / 78.987 / 110.908ms | **-6.89%** / +1.07% / +14.07% | |
| | GC / heapDelta | 18.0回 (67.80ms) / -7,360.5KB | 17.0回 (62.30ms) / -6,562.3KB | **-8.11%** GCms | |
| **W1: `hopper_drop_storm`** (`r3_w1w2_abba.log`) | cpuUser / avg | 0.6242ms / 1.2332ms | 0.3269ms / 0.8013ms | **-47.6%** (1.91x) / **-35.0%** | `574742` MATCH |
| **W1: `furnace_array_mixed`** (`r3_w1w2_abba.log`) | cpuUser / avg | 0.1733ms / 0.2867ms | 0.0278ms / 0.0281ms | **-84.0%** (6.24x) / **-90.2%** (10.20x) | `1498164864` MATCH |
| **W1: `comparator_storage_wall`** (`r3_w1w2_abba.log`) | cpuUser / avg | 1.3959ms / 2.9821ms | 0.3207ms / 0.6209ms | **-77.0%** (4.35x) / **-79.2%** (4.80x) | `647680` MATCH |
| **W1: `redstone_active_grid`** (`r3_w1w2_abba.log`) | cpuUser / avg | 0.9457ms / 2.3725ms | 0.8845ms / 1.8883ms | **-6.5%** / **-20.4%** | `-1011189956` MATCH |
| **W2: `lighting_dir_block_sky`** (`r3_w1w2_abba.log`) | cpuUser / avg | 42.3141ms / 63.0400ms | 8.1766ms / 10.9730ms | **-80.7%** (5.18x) / **-82.6%** (5.74x) | `7323360` MATCH |
| **W2: `lightfield_cache`** (`r3_w1w2_abba.log`) | cpuUser / avg | 0.3881ms / 0.3933ms | 0.3922ms / 0.3900ms | +1.1% / -0.8% | `43711724` MATCH |
| **W3: `rtree + fluids + shapes`** (`r3_w3_integrated_after.log`) | cpuUser / avg | 2,546.3ms / 8.2091ms | 1,377.2ms / 3.9705ms | **-45.91%** / **-51.63%** | `0xd3b12805` MATCH |
| | P50 / P95 / P99 | 7.0975 / 15.2644 / 19.0977ms | 3.4628 / 6.8931 / 8.7725ms | **-51.21%** / **-54.84%** / **-54.07%** | |

## 4. 長時間ソーク（20 サイクル×2ラン平均）・7領域等価性・全検証結果
- **20 サイクル複合ソーク**（`logs/r3_final_soak_leak.log`, 定常 `cycle 4..19` 2ラン平均, 各回 `2x global.gc()`）:
  - `heapUsed` 勾配: Base `95.148 KB/cycle` vs Cand `101.000 KB/cycle`（差 `+5.852 KB/cycle`、Cycle 19 最終 `heapUsed` 差 `+50.7 KB`: `85,261.75` vs `85,312.45 KB`）
  - `external` / `arrayBuffers` 勾配: 両者 `0.002 / 0.005 KB/cycle`（差 `0.000`、Cycle 19 最終値は Cand が `-1,293.6 KB` 低減）
  - 決定性・再現性チェックサム（`lighting`, `redstone`, `mobs`, `fxDrops`, `fluids`, `rtree`, `combined`）: **全 7 項目 100% MATCH（`OVERALL_CHECKSUM_EQUIVALENCE=PASS`）**
- **7 領域クロスドメイン等価性テスト**（`logs/r3_full_equiv.log`）:
  - D1〜D7（ホッパー落下物空間索引・コンテナ/ダブルチェスト/比較器・稼働かまど/アンロード・レッドストーン/ドロッパー RNG・照明 3×3 動的編集・World121・流体/形状）**7/7 PASS（状態・RNG 消費ともビット完全一致）**
- **最終回帰・型検査・ビルド（`14babdf` 適用後）**:
  - `tsc --noEmit`: **0 エラー**（`logs/r3_fix_tsc.log`, 0 bytes）
  - `verification/r15-v7/verify.mts`: **719/719 PASS**（`logs/r3_fix_verify.log`）
  - Round 3 PoC 回帰テスト（`offloadChunk` stale 防止・Enderman `dodgeProjectile`）: **ALL PoC CHECKS PASSED**（`logs/r3_fix_poc.log`）
  - `scripts/test-mobs.ts` & `test-redstone*.ts`（Wiki 100/100 含む）: **全 PASS**（`logs/r3_fix_tests.log`）
  - `npm run build`（Vite v7.3.2）: **0 エラー**（`logs/r3_fix_build.log`, `dist/index.html` 生成成功）

## 5. 独立敵対的レビュー履歴（Round 1〜3）
- **Round 1**: 担当①〜⑤の相互敵対的監査（`logs/review_r1_*.md`）→ 全指摘修正＆回帰検証完了。
- **Round 2**: 統合ブランチに対する担当①・担当②の独立監査（`logs/review_r2_integrated_by_agent1.md`, `review_r2_integrated_by_agent2.md`）→ 全指摘修正＆検証完了。
- **Round 3**: 12/12 修正差分（`827a88f` / `6d2ef54` / `b33c178`）および全体差分に対する担当⑤独立監査（`logs/review_r3_final_by_agent5.md`）→ Medium 1 件・Low 1 件を `14babdf` で修正・PoC/全テスト PASS 確認済み → **最終サインオフ PASS**。

## 6. GPU 専管領域 0 diff・`engine.ts` 競合境界・禁止済み棄却案の非再導入
- 以下の GPU 専管 7 ファイルに対する `c9463f4..14babdf` 差分は **0 行**:
  - `src/world/mesher.ts`, `src/world/meshPack.ts`, `src/render/postfx.ts`, `src/render/waterPass.ts`, `src/world/chunk.worker.ts`, `src/world/chunkJob.ts`, `src/world/chunkQueryIndex.ts`
- `src/game/engine.ts` の競合境界: 変更対象はセルストア/チャンク数値キー、コンテナ/かまど/ホッパー管理、手持ち LRU、HUD 同期、衝突定数タプルのみに限定され、WebGL レンダラー・シェーダー・ポストエフェクト・WaterPass・Worker メッシュ転送パスへの変更は **0 件**。
- `verification/r15-v7/README.md` の棄却案（9-to-4 tent sample, R11G11B10F downsample, 頂点圧縮, worker section bounds, 68 KiB dynamic emission LUT 等）の再導入なし。

## 7. 再現コマンド・ロールバック手順・実機未検証注記
```bash
npm ci
NODE_OPTIONS="--max-old-space-size=4096" ./node_modules/.bin/tsc --noEmit
./node_modules/.bin/tsx verification/r15-v7/verify.mts <baseline-source-dir>
./node_modules/.bin/tsx scripts/test-mobs.ts
./node_modules/.bin/tsx scripts/test-redstone.ts
./node_modules/.bin/tsx scripts/test-redstone2.ts
./node_modules/.bin/tsx scripts/test-redstone-100-wiki.ts
npm run build
```
- **ロールバック**: `git apply -R patches/integrated-r15-v7-cpu-world-mem.patch`、または本候補ブランチを採用せず基準 `c9463f4`（`8d34406`）を維持（`main` 未変更）。
- **実機未検証注記**: 本検証はすべてヘッドレス Node.js（`tsx`）・TypeScript 型検査・Vite プロダクションビルド上で実施したものであり、**実機（iPad / Android / PC 実ブラウザの WebGL 描画・タッチ入力・長時間実プレイ）での動作および実機 FPS/メモリ計測は未検証**です。マージ・デプロイ前に実機確認を行ってください。
