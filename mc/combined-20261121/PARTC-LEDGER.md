# Part C — 全スイート判定台帳（round 46 ベース）

対象ツリー: `/home/user/work/C`（変更はここだけ）。実行は `tsx`（素の `node_modules/.bin/tsx scripts/test-x.ts`）、jobs=1。
既存の `src/world` 集約ハッシュ: 変更後も `d105d979807217a917eeea6db123b5137e146a6a55c23ccc01f9fc024ba9bbdc`（不変・確認済み）。`npx tsc --noEmit`: エラー 0 件。

## 環境メモ（事実）
- `scripts/esbuild-offline-loader.mjs`（`scripts/run-all-tests.mjs` が使う）は `esbuild` パッケージをスタブ化するため、この環境では tsx 自体が壊れる（`does not provide an export named 'transformSync'`）。本物の esbuild が入っているので素の tsx を使う。
- 実行中のマシン負荷が大きく変動した（`uptime` の load average は 8〜10 → 1 → 8 → 4、4 コア。他者のワールド生成計測と共有）。

## 1. 失敗スイート一覧

| スイート | 前 | 失敗アサーション | 分類 | 根拠 | 処置 | 後 |
|---|---|---|---|---|---|---|
| test-combat | FAIL (2) | `6 TNT chain: ... 10‥29 ticks later` / `6 chain timing is identical ... dt=1/30,1/60,1/144` | (a) 実装バグ + (b) テストの非決定性 | 下記 A | `src/systems/simulation.ts` 修正、テストを乱数固定＋40方向検証に変更 | PASS 57/57（3 回連続） |
| test-behaviors | FAIL (1) | `periodic populateStructures & locate ... never freeze` の `worstMs < 50` が 51.4 ms | (c) 負荷依存のタイミング | 下記 B | コード・テスト変更なし | PASS 14/14（連続 4 回） |
| test-java121-audit | FAIL (1) | `all worldgen files match docs/world-generation.sha256` | (b) 台帳の古さ（docs 側修正） | 下記 C | `docs/world-generation.sha256` の 1 行更新 | PASS 31/31 |
| test-visual-effects | FAIL (1) | `world-generation unchanged: src/world/struct/vanillaJigsaw.ts` | (b) 同上 | 下記 C（同じ台帳を読む。テスト内に独自ハッシュ表はなし） | 同上 | PASS 261/261 |
| test-wolf-leftovers | FAIL (4) | B6 jukebox / B7 shield banner / D13 bundle / A2b chest-boat が `SyntaxError: ... chunk.worker?worker&inline does not provide an export named 'default'` | (b) テスト実行環境（ハーネス）の問題 | 下記 D | テストが自前で `?worker` スタブフックを登録するようにした | PASS 24/24（全て実行され PASS） |
| test-save-load-soak | FAIL (2) | `avg tick time < 5ms`（10.2）/ `p95 < 10ms`（18.4） | (a) 実装の性能問題（寝床探索）+ (b) テストの集計誤り（初回 tick）+ (c) 残りは負荷/チャンク生成依存 | 下記 E | `src/entities/behaviors.ts` 修正、テストで初回 tick を別集計 | avg は PASS、p95 は 10.68 ms で境界（FAIL、下記 E 参照） |

### A. test-combat TNT 連鎖
- 本家: `TntBlock.wasExploded` は `fuse = random.nextInt(fuse/4) + fuse/8`（80 → 10〜29 tick）。実装 `chainFuseSeconds = (floor(rnd*20)+10)/20` は一致（逆コンパイル `net/minecraft/world/level/block/TntBlock`, `PrimedTnt`）。
- 本家 `PrimedTnt` コンストラクタは `random.nextDouble()*2π` の向きで `setDeltaMovement(-sin*0.02, 0.2, -cos*0.02)`。実装も `Math.random()` で同じ（正しい）。したがってテストは毎回違う向きで走り非決定的だった（再現: 同じコードで失敗/成功が出る。Math.random を 60 種に固定すると 5 種で失敗、すべて dt 依存）。
- 実装バグ: `Simulation.update` の PrimedTnt は毎フレーム `tickScale = dt*20` で連続積分し、抗力 0.98・地面摩擦 0.7 を「フレーム 1 回」だけ掛けていたため、爆発位置・（最初の爆発で掘れた穴に落ちる）高さがフレームレートで変わり、連鎖が 3 個目に届くかが dt で変わった（例: dt=1/30 だけ 3 個目が不発）。本家の PrimedTnt は Entity として 20 TPS で tick する。
- 修正（一般則）: PrimedTnt を 0.05 s 固定ステップ（アキュムレータ、FallingBlock と同方式）で tick。爆発で生まれた連鎖 TNT は次 tick から動き出す（本家 `addFreshEntity` と同じ）。修正前コードで新テストを走らせると失敗（seed 7, 24, 31）、修正後は 40 方向すべて dt 不変。
- テスト変更: 後述「テスト期待値の変更」参照。

### B. test-behaviors スパイク
- 同スイートを連続 4 回実行して全て PASS。400 回更新の最悪値を 6 回計測: 23.0 / 7.5 / 6.9 / 7.4 / 5.0 / 10.5 ms（load average 6〜8）。51.4 ms は負荷の高い状態の外れ値（しきい値 50 ms に対し通常は 5〜23 ms）。→ (c)。変更なし。

### C. world-generation 台帳
- 不一致は 21 行中 1 行のみ: `src/world/struct/vanillaJigsaw.ts`（台帳 `bccfe0e5…7136`、実ファイル `fdf74314…7f5a`）。`terrain.ts` と `NoiseChunkGenerator.ts` の行は round 46 の台帳で正しく更新済み。
- 原因: 台帳の該当行は `base-hardprobs3.zip` 時点のハッシュのまま（`base-round45.zip` の台帳も同じ古い値で、round 45 の時点で既に不一致）。`dl/base-hardprobs3.zip` と現行の `vanillaJigsaw.ts` の差分は、末尾付近に追加された新規 export 関数 `jigsawStartBiomeSamplePos`（78 行）のみで、既存コードは変更なし。台帳の再生成漏れ。
- 処置: その 1 行を現在のハッシュに更新。`src/world` は一切変更していない（集約ハッシュ不変）。

### D. test-wolf-leftovers（B6/B7/D13/A2b）
- 原因: テスト先頭コメントは `--import ./scripts/soak-worker-register.mjs` 付き実行を前提とするが、素の `tsx` 実行では `?worker&inline` が解決できない。フック（`scripts/soak-worker-hook.mjs`）は既に存在。
- 処置: テスト内の `loadEngine`（Engine を動的 import する唯一の箇所）で、import の直前に `register(soak-worker-hook.mjs)` を呼ぶようにした。素の tsx でも `--import` 付きでも動く。
- 実行時の判定（全て実行され PASS）: B6 jukebox / B7 shield banner / D13 bundle / A2b chest boat。D13 の bundle は実装済み（`src/systems/vanillaPlus.ts`: 重み 64、`bundleInsert` は新しいスタックを先頭に、`bundleRemoveOne` は先頭＝最後に入れたスタックを取り出す、`engine.ts` のカーソル/ステーション/コンテナのクリック処理）。未実装ではなかったので実装変更なし。

### E. test-save-load-soak
- 3 つの疑われたテスト側失敗（天気 / スコアボード / チーム）が round 46 で PASS する理由:
  - 天気: `/weather thunder 45s` → 本家 `TimeArgument` の単位表は `d=24000, s=20, t=1, ""=1`（tick）。45s = 900 tick。`WeatherCommand.setThunder` は `setWeatherParameters(0, 900, true, true)`。実装（`engine.ts` の `case 'weather'`）は `s`×20、`t`、`d`×24000、単位なしは tick として解釈し、`WeatherCycle.set('storm', …, 900)` → `secondsLeft()=900/20=45`。テストの `e2.weatherTimer === 45` は秒フィールド（既定値 25 とは別値）で、かつ `weather==='storm'`・`raining`・`thundering` も確認しており空虚ではない。期待値は正しい。
  - スコアボード/チーム: `resolveSelectorNames('@s')` は `['Steve']`（プレイヤー実行時）を返し、`scoreboard players set @s` / `team join red @s` は Steve に記録される。テストの期待値（`'Steve'`）と一致。実装・期待値とも問題なし。
- Part 2（12,000 tick）は完走（約 1 分 3 秒〜1 分 45 秒）。タイムアウトは不要。
- 20.7 s の最大 tick: 計測した全実行で tick 0（初回 tick。スポーン周辺の地形生成。8.7〜12.6 s、負荷で 20 s）。旧テストは平均・p95 計算にこれを含めていた（平均を約 0.7〜1 ms 押し上げる）。→ テスト側で初回 tick を別集計（除外）に変更。
- 実装の性能問題: プロファイル（`--cpu-prof`）で `mobs.update` が全体の約 9 割、うち `sleepTick → scanBeds`（41×41×9 ブロックの全走査）が約 45 s／112 s。寝床を持たない村人が夜間に毎 tick 再走査していた（位置が変わるとキャッシュが外れる）。本家 `AcquirePoi` は 20 + nextInt(20) tick ごとにしか探索しない。修正: 探索失敗時は村人 id 由来のジッター付きで 1〜2 秒後まで再探索しない。結果: 初回 tick を除く平均 tick 7.7 ms → 4.1 ms。
- 残り: 最終実行は `avg=4.12 ms`（PASS）、`p95=10.68 ms`（しきい値 10 ms でわずかに FAIL）。プロファイルでは残りの時間の大半は mobs が歩き回る先のチャンク生成（`populateStructures` / `decorateChunk` / `generateChunk`、ヘッドレスでワーカー無し＝メインスレッドで生成）。`src/world` は変更不可。負荷 8 でも 4 前後でも 10.68〜10.70 ms で、負荷だけでは説明できず、しきい値 10 ms がこのマシンのチャンク生成コストに対してぎりぎり。静かなマシンでの再判定が必要（私は変更せず）。
- 計測値（tick avg / p95 / max）: 修正前（負荷 1〜3）8.52 / 17.14 / 8767、8.40 / 16.64 / 8690、9.20 / 18.11 / 11649（いずれも初回 tick 含む）。修正後（初回 tick 除外、負荷 8）4.11 / 10.70 / 143、（負荷 約4、フルラン内）4.12 / 10.68 / 46。
- round 45 ツリーでの同テストは 21 分経っても終了しなかった（打ち切り）ため比較不能。

## 2. テスト期待値の変更（old → new と本家根拠）

1. `scripts/test-combat.ts` — TNT 連鎖
   - old: `Math.random` 未固定で 3 周波数（dt=1/30,1/60,1/144）を各 1 回走らせ、3 回目の爆発の時刻差のみ検証（向きが毎回ランダムなので非決定）。
   - new: `Math.random` を seed 固定（実行ごとに復元）して同じ向きで 3 周波数を走らせる。`10‥29 ticks later` と `timing identical` は同じ条件を維持（seed 1）。追加: `chain outcome ... 40 hop directions`（40 方向すべてで爆発の回数と時刻がフレームレートに依存しないこと）。
   - 根拠: `net/minecraft/world/entity/item/PrimedTnt` のコンストラクタ（向き `random.nextDouble()*2π`）、`TntBlock.wasExploded`（fuse = nextInt(fuse/4)+fuse/8）、PrimedTnt は Entity として tick（20 TPS）。期待する仕様（10〜29 tick、dt 非依存）は変えていない。
2. `scripts/test-save-load-soak.ts` — 性能集計
   - old: 全 12,000 tick（初回 tick の地形生成を含む）で avg < 5 ms / p95 < 10 ms。
   - new: 初回 tick を `first tick (terrain warm-up, excluded)` として別表示し、残り 11,999 tick で avg < 5 ms / p95 < 10 ms（しきい値は変更なし）。根拠: 初回 tick は一度きりのロード時コストで定常 tick の予算（本家 50 ms/tick）の指標ではない。実装バグの隠蔽ではなく、別途 `behaviors.ts` の実性能問題を修正した。
3. `scripts/test-wolf-leftovers.ts` — 期待値ではなくハーネス変更（`loadEngine` で `?worker` スタブフックを自己登録）。アサーションの変更なし。
4. `docs/world-generation.sha256` — `vanillaJigsaw.ts` 行: `bccfe0e5afaf2ebe501ec6074e1f64d7f7d07f04a495973a44dc9be4d51b7136` → `fdf74314922bacca5d9c843cce3436c1fb2532d9eebfc59e4c4e0fed23287f5b`（上記 C）。

## 3. 変更ファイル
- `src/systems/simulation.ts`（PrimedTnt を 20 TPS 固定ステップ化）
- `src/entities/behaviors.ts`（寝床なし村人の探索を AcquirePoi 相当に間引く。`bedScanNext`）
- `scripts/test-combat.ts`
- `scripts/test-save-load-soak.ts`
- `scripts/test-wolf-leftovers.ts`
- `docs/world-generation.sha256`
- `src/world`: 変更なし。`src/render/enderDragonModel.ts`, `enderDragonTextures.ts`, `environment.ts`: 触れていない。

## 4. 最終フルラン（jobs=1, timeout 900000, `/home/user/work/ledger/run-after`）
93 スイート中 92 PASS / 1 FAIL / 0 TIMEOUT。FAIL は `test-save-load-soak`（p95 10.68 ms ＞ 10 ms、他の 24 件は PASS）。
- PASS test-13cat-round.ts (447ms)
- PASS test-4cat-final.ts (446ms)
- PASS test-4domains-parity.ts (2312ms)
- PASS test-4domains-part2.ts (452ms)
- PASS test-advancements-51.ts (629ms)
- PASS test-advancements-audit.ts (1293ms)
- PASS test-behaviors.ts (8486ms)
- PASS test-block-audit.ts (729ms)
- PASS test-boss-raid-adv.ts (936ms)
- PASS test-categories-an.ts (1337ms)
- PASS test-combat.ts (1993ms)
- PASS test-command-audit.ts (1720ms)
- PASS test-commercial-complete.ts (11414ms)
- PASS test-deep-an.ts (1402ms)
- PASS test-deep-bz.ts (1672ms)
- PASS test-deep-ca.ts (655ms)
- PASS test-deep-db.ts (657ms)
- PASS test-deep-dc.ts (954ms)
- PASS test-deep-dd.ts (714ms)
- PASS test-deep-de.ts (894ms)
- PASS test-deep-df.ts (744ms)
- PASS test-deep-dg.ts (2898ms)
- PASS test-deep-dh.ts (2151ms)
- PASS test-deep-di.ts (2529ms)
- PASS test-deep-dj.ts (2913ms)
- PASS test-deep-dk.ts (1414ms)
- PASS test-deep-dl.ts (2871ms)
- PASS test-deep-dm.ts (1550ms)
- PASS test-deep-dn.ts (2967ms)
- PASS test-deep-do.ts (2100ms)
- PASS test-deep-dp.ts (1987ms)
- PASS test-deep-dq.ts (2121ms)
- PASS test-deep-dr.ts (2225ms)
- PASS test-deep-ds.ts (2178ms)
- PASS test-deep-dt.ts (1847ms)
- PASS test-deep-du.ts (2053ms)
- PASS test-deep-dv.ts (1851ms)
- PASS test-deep-dw.ts (1897ms)
- PASS test-deep-dx.ts (2144ms)
- PASS test-effect-audit.ts (986ms)
- PASS test-engine-integration.mjs (1801ms)
- PASS test-farming.ts (983ms)
- PASS test-fidelity.ts (1758ms)
- PASS test-fixed-slime4.ts (548ms)
- PASS test-gameplay.ts (928ms)
- PASS test-graphics-ui.ts (1489ms)
- PASS test-item-audit.ts (1908ms)
- PASS test-item-specs.ts (684ms)
- PASS test-java121-audit.ts (3300ms)
- PASS test-jigsaw-structures.ts (6196ms)
- PASS test-living-world.ts (2537ms)
- PASS test-m2-physics-combat.ts (2111ms)
- PASS test-m3-stations.ts (1714ms)
- PASS test-m4-mobs.ts (2010ms)
- PASS test-m5-redstone.ts (1192ms)
- PASS test-m6-engine-commands.ts (2197ms)
- PASS test-magic-audit.ts (1808ms)
- PASS test-mob-audit.ts (1556ms)
- PASS test-mobs.ts (1548ms)
- PASS test-model-audit.ts (984ms)
- PASS test-optimization.ts (771ms)
- PASS test-particle-audit.ts (536ms)
- PASS test-particles-env.ts (579ms)
- PASS test-performance.ts (1325ms)
- PASS test-player-physics.ts (448ms)
- PASS test-realism.ts (9236ms)
- PASS test-recipe-audit.ts (1793ms)
- PASS test-redstone-100-wiki.ts (1034ms)
- PASS test-redstone-audit.ts (1776ms)
- PASS test-redstone.ts (2090ms)
- PASS test-redstone2.ts (669ms)
- PASS test-render-batching.ts (2191ms)
- PASS test-resource-pack.ts (726ms)
- PASS test-round-1-13.ts (1194ms)
- PASS test-round-2-am.ts (849ms)
- PASS test-round-a-j.ts (911ms)
- PASS test-round-a-k.ts (1056ms)
- FAIL test-save-load-soak.ts (63078ms)
- PASS test-sculk-trim-mob.ts (392ms)
- PASS test-sound-audit.ts (218ms)
- PASS test-stone-3d.ts (512ms)
- PASS test-structures.ts (6826ms)
- PASS test-survival.ts (904ms)
- PASS test-tricky-trials.ts (2940ms)
- PASS test-ui-interactive-adv.ts (475ms)
- PASS test-vanilla-e2e-integration.ts (1737ms)
- PASS test-vanilla-parity-strict.ts (1336ms)
- PASS test-vanilla-physics.ts (4172ms)
- PASS test-vanilla-plus.ts (844ms)
- PASS test-villager-trade-audit.ts (452ms)
- PASS test-visual-effects.ts (893ms)
- PASS test-wolf-leftovers.ts (4696ms)
- PASS test-world-ticks.ts (7049ms)

## 5. 検証結果
- `npx tsc --noEmit`: 0 エラー
- `src/world` 集約: `d105d979807217a917eeea6db123b5137e146a6a55c23ccc01f9fc024ba9bbdc`（不変）

---

## 追補（第 2 ラウンド、2026-11-21）— test-save-load-soak の p95 を実装側で解消

前回は p95 = 10.31〜10.70 ms で FAIL として残し、原因を「ヘッドレス実行での同期チャンク生成」と推定していた。再調査の結果、**この推定は誤り**だった。

### 遅い tick の内訳（一時計測。計測コードは削除済み）

- チャンク生成に触れた tick は 11,999 tick 中 143 で、生成時間は合計 12 ms。
- 生成のない tick だけで p95 を取ると 10.82 ms で、全体の値とほぼ同じ。
- p95 を超える tick（599 個）は、すべて `mobs.update` が最大だった。
- `getCell` の呼び出し回数が約 28k の倍数になっていた。広い範囲を総当たりで走査している痕跡。

### 原因（分類 (a)、実装の非効率）

| 処理 | 範囲 | 頻度 |
|---|---|---|
| 職のない村人の職業ブロック探索 | 97×97×9 | 毎秒・1 体ごと |
| 村人が鐘に集まる AI | 49×49×7 | 毎 tick・1 体ごと |
| ミツバチの巣箱と花の探索（失敗時） | 45×45×13 | 3〜4 秒ごとに再走査 |
| オーバーワールドのネザーポータル探索 | 41×41×19 | 0.5 秒ごと |

本家との比較（`AcquirePoi` を逆コンパイル）:

- 本家は 1 体あたり 20 + nextInt(20) tick ごとに、PoiManager の索引で探索する。範囲の総当たりはしない。
- 失敗したときは `JitteredLinearRetry`（+40〜80 tick、上限 400）で間隔を延ばす。
- 集合場所（鐘）は MEETING_POINT の記憶として保持する。

### 修正（`src/entities/mobs.ts`、`src/entities/behaviors.ts`。テストと `src/world` は変更なし）

- 職業ブロック探索: 1 体ごとに次の探索時刻を持たせた。失敗するたびに 2〜4 s ずつ間隔を延ばし、上限は 20 s。成功したら 1〜2 s 後。初回は乱数でずらす。
- 鐘: 位置を記憶する。記憶した鐘は毎 tick 確認するので、撤去にはすぐ反応する。記憶がないときだけ、2〜4 s ごとに走査する。
- ミツバチの巣箱と花: 失敗するたびに 2〜4 s ずつ延ばし、上限 20 s。成功したら元に戻す。
- ポータル走査: ブロックが変わったときは 0.5 s ごと、変わっていなければ 4 s ごと。

### 結果

| 計測 | avg（ms） | p95（ms） | 判定 |
|---|---|---|---|
| サブエージェントの 3 回（load 3〜4） | 2.07 / 2.11 / 2.00 | 5.02 / 5.16 / 4.93 | 3 回とも 25/25 PASS |
| 私の静かな全スイート実行内 | 2.11 | 4.98 | PASS |

しきい値（avg 5 ms、p95 10 ms）は変えていない。

### 最終の全スイート（静かなマシン、1 並列、新しく展開したツリー）

- **93 PASS / 0 FAIL / 0 TIMEOUT**
- `npx tsc --noEmit`: 0 エラー
- `src/world` 集約: `d105d979807217a917eeea6db123b5137e146a6a55c23ccc01f9fc024ba9bbdc`（不変）
