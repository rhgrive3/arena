# Minecraft Web R15 v7 CPU・ワールド・メモリ最適化 候補納品サマリー

## 1. ベースライン・候補情報
- **配布元ベースラインブランチ / コミット**: `transfer/r15-v7-20261211` (`f78d2706fa0f301b87a09d354c661141b54f5bb6`)
- **ソースコード基準コミット**: `8d34406` (`minecraft-web-r15-reviewed-v7-verified-source`)
- **候補ブランチ**: `opt/r15-v7-cpu-world-mem-20261211`（`main` 未マージ・未デプロイ）
- **統合コミット（Round 2 修正反映済）**: `8441d57` (`fix(integrated): apply Round 2 adversarial review fixes`)
- **候補ソースアーカイブ**: `minecraft-web-r15-v7-cpu-world-mem-candidate-source.zip`
  - **サイズ**: `10175488` bytes
  - **SHA256**: `7edcf71d9a549f296b7197bbe2c7f1891d8dec747b34c45a0f63e5582167ed33`
  - `node_modules` および `dist` は除外済み（`git archive` により生成）。

## 2. 同梱パッチ一覧 (`patches/`)
- `agent1-mob.patch`: 担当① モブAI・探索最適化
- `agent2-physics.patch`: 担当② 物理・衝突・エンティティ最適化
- `agent3-redstone.patch`: 担当③ レッドストーン・コンテナ・ブロックエンティティ最適化
- `agent4-lighting.patch`: 担当④ 照明・ワールド・チャンク状態最適化
- `agent5-mem-ui.patch`: 担当⑤ メモリ・UI・WASM R-tree SIMD 最適化
- `integrated-r15-v7-cpu-world-mem.patch`: 上記5領域統合＋Round 1 / Round 2 敵対的レビュー修正を含む単一統合パッチ（`8d34406..8441d57`）

## 3. GPU 専管領域 0 diff 確認
以下の GPU 担当専管ファイルに対する `8d34406` からの差分は **0 行** であることを確認済みです。
- `src/world/mesher.ts`
- `src/world/meshPack.ts`
- `src/render/postfx.ts`
- `src/render/waterPass.ts`
- `src/world/chunk.worker.ts`
- `src/world/chunkJob.ts`
- `src/world/chunkQueryIndex.ts`

## 4. 検証結果（ログ一式は `logs/` に同梱）
- `tsc --noEmit`: 0 エラー（`logs/integrated_r2fix_tsc.log`）
- `verification/r15-v7/verify.mts`: 719/719 PASS（`logs/integrated_r2fix_verify.log`）
- `scripts/test-mobs.ts`: 11/11 PASS（`logs/integrated_r2fix_mobs.log`）
- `scripts/test-redstone.ts`, `test-redstone2.ts`, `test-redstone-100-wiki.ts`: 全 PASS / Wiki 100/100 PASS（`logs/integrated_r2fix_redstone.log`）
- Round 2 回帰テスト (`integrated_r2fix_regress.mts`): `ALL_INTEGRATED_R2_FIX_REGRESSIONS_PASS`（`logs/integrated_r2fix_regress.log`）
- `npm run build` (Vite v7.3.2): 0 エラー（`logs/integrated_r2fix_build.log`）

## 5. 再現コマンド（候補ソース展開後）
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

## 6. 撤回案（ロールバック手順）
- 統合パッチ適用を取り消す場合: `git apply -R patches/integrated-r15-v7-cpu-world-mem.patch`
- もしくはソースベースライン `8d34406` へ戻し、本候補ブランチ `opt/r15-v7-cpu-world-mem-20261211` を採用しないことで完全に撤回可能（`main` は一切変更していない）。

## 7. 実機未検証に関する注記
- 本検証はすべてヘッドレス Node.js (`tsx`)・TypeScript 型検査・Vite プロダクションビルド上で実施したものであり、**実機（iPad / Android / PC 実ブラウザの WebGL 描画・タッチ入力・長時間実プレイ）での動作および実機 FPS/メモリ計測は未検証**です。マージ・デプロイ前に実機確認を行ってください。
