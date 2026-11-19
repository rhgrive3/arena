# REPORT — Claude担当 難題6件（Minecraft 1.21.1 クローン）2026-11-19

- ベース：`merged-round33-base-20261119.zip`（Drive「hard-problems-1.21.1」）。ダウンロード後 **443 エントリ／SHA-256 `ee6ba7e47c3d85ce0229711055b18d5a55a9ee57cc65dbb4b9e34853acaa67c3`** を確認。
- バニラ根拠：公式 `client-1.21.1.jar`（piston-data から取得、**sha1 `30c73b1c5da787909b2f73340419fdf13b9def88` 一致**）の `data/minecraft/loot_table`・`tags`・`assets/minecraft/textures` と、1.21.1 のクラス仕様（JigsawPlacement / SculkSpreader / SculkCatalystBlockEntity / MultifaceBlock / SnowLayerBlock / ExplorationMapFunction / MapItem）。
- 実測はすべて **実ゲーム**：`npx vite build` した `dist/index.html` をヘッドレス Chromium で起動し、`window.__game`（本物の `Engine`）を Engine の通常経路（`mining()`→`breakTarget`→`SV.drops`、`use()`、`command()`、`MobManager.kill`、`lootFor` …）で駆動。修正前は同じプローブを **ベースそのもの**（git worktree）でビルドして計測。プローブは `scripts/hard-problems-20261119/`、生データは本フォルダの `*.json`。
- `npx tsc --noEmit`：**既知の6件のみ**（engine.ts TS2683 ×4〔行番号は 8976/8978/9063/9065 に移動〕、survival.ts TS2304 ×2〔2364/2366〕）。新規エラー 0。
- 既存テスト 26 スイート（`run-tests.sh` の 21 本＋監査系 5 本）：**修正前後で合否・失敗内容が完全一致**（両方とも test-redstone2 / test-tricky-trials / test-vanilla-plus / test-item-audit がベース時点から失敗、今回の変更による回帰なし）。`suites-orig.txt`（修正前）/ `suites-final.txt`（最終）。
- 追補：初回報告で「既知の制限」とした6点も本版ですべて対応済み（末尾「残件の対応」）。各項目の表は最終ビルドで取り直した値（`*-final-rerun.json`）を含む。

---

## 項目1 [35-14] ジグソーブロックの再帰連結生成

**バニラ根拠**：`PlaceCommand.placeJigsaw` → `JigsawPlacement.generateJigsaw(level, pool, target, maxDepth, pos, keepJigsaws=false)`。レベル乱数で回転・開始要素を選び、開始要素の **名前が `target` のジグソー** が `pos` に来るよう配置（無ければ "No starting jigsaw … found" で失敗 → `commands.place.jigsaw.failed`）、`addPieces` で max_depth まで接続点を再帰連結（maxDistanceFromCenter 128、拡張ハックなし）、全ピースを `BoundingBox.infinite()` で配置。テンプレート内のジグソーは `JigsawReplacementProcessor` で final_state に置換。未知のプールは引数エラー。

**原因**：`Engine.generateJigsaw` はプール名に一致する1テンプレートを置くだけ（depth 未使用）、見つからなければ石レンガの床を置き、ジグソー位置を final_state で上書きしていた。

**修正**
- `src/world/struct/vanillaJigsaw.ts`：worldgen 用 `assembleVanillaJigsawStructure` の本体を `assembleJigsawPieces(params)`（開始プール・開始ジグソー名・max_depth・原点・乱数・最大距離・拡張ハック・投影の有無を引数化）に分離。worldgen は同じ乱数消費順で委譲（村49チャンク・古代都市のハッシュ不変を確認）。開始ジグソー名が必須のモード（/place 用）を追加。
- `src/game/engine.ts`：`generateJigsaw` を上記コア＋`placeVanillaJigsawAssembly`（テンプレート配置・プロセッサ・final_state 置換・チェストのルートタグ）で書き直し。地物ピース（FeaturePoolElement：村の木・花・干し草など）は、読み込み済みチャンクから組んだ装飾 Region 上で `placePlacedFeature` を実行し、その書き込みを世界へ反映（`placeFeatureLive`）。開始要素が地物のプール（例 `village/plains/trees`）も扱う。地形追従ピースは実ワールドの地表、子ピースの高さ判定は生成器の WORLD_SURFACE_WG（バニラと同じ）。石レンガのフォールバックとジグソー位置の上書きを削除。未知プールは `Invalid template pool`、開始ジグソー無しは `Failed to generate jigsaw at position …`。

**実測（Engine、`/place jigsaw … <x> 70 <z>` 前後で周囲 177×177×80 のセル差分）**

| コマンド | 修正前 | 修正後 |
|---|---|---|
| town_centers / `minecraft:empty` / depth 1 | 113 ブロック（単一ピース） | 失敗（0）※ |
| town_centers / `minecraft:empty` / depth 5 | 113（depth1 と同一） | 失敗（0）※ |
| town_centers / `minecraft:street` / depth 1 | 113 | **18 ピース・407 ブロック** |
| 〃 depth 3 | 113 | **35 ピース・665 ブロック** |
| 〃 depth 5 | 113 | **39 ピース・999 ブロック** |
| town_centers / `minecraft:bottom` / depth 4 | — | **64 ピース・1,213 ブロック** |
| `minecraft:my_custom/pool` / depth 3 | 石レンガ 25 ブロック | `Invalid template pool`（0） |
| 配置後に残ったジグソーブロック | 0 | 0（全て final_state へ置換） |
| 最終ビルドでの再計測（乱数はレベル乱数なので毎回変わる） | — | street d1: 14ピース・地物0 / d3: 45・地物3 / d5: **99ピース・1,954ブロック・地物7**、bottom d4: 71・地物6 |
| `village/plains/trees` / `bottom` / depth 1（地表） | — | 1ピース、**地物1（オークの木、59ブロック）** |

※ plains の town_centers 8 テンプレートのジグソー名は `bottom` と `street` のみで、`minecraft:empty` という名前のジグソーは存在しない（`getTemplateJigsawBlocks` で確認）。バニラでもこのコマンドは失敗するため、監査コマンドそのものは「失敗」が正しい挙動。
- 乱数固定（seed 12345）での depth とピース数（Node、`item1-node-depth.json`）：street 基点 d1=23 → d2=39 → d3=52 → d4=66 → d5=90 → d6=112 → d10=235（最大ピース深さ = max_depth+1：max_depth の位置ではフォールバックプールの終端ピースのみ接続されるバニラ仕様どおり）。

## 項目2 [49-16] スカルクカタリストの XP 吸収とスカルク拡散

**バニラ根拠**：`SculkCatalystBlockEntity.CatalystListener`：`GameEvent.ENTITY_DIE` を半径 8（BY_DISTANCE＝最も近いカタリストが先に受け、経験値を消費）で受け、死亡位置+0.5 上に経験値量のカーソルを追加して `skipDropExperience`。毎tick `SculkSpreader.updateCursors`（createLevelSpreader：成長コスト10・非成長半径4・減衰10・追加減衰5、同一ブロック上のカーソル合流）。プレイヤー討伐でなくても発動、進捗「広がる」はプレイヤー討伐時のみ。

**ゼロからの実測で分かったこと**
- 監査の「+175 XP」は **ゾンビ15体×5＝75 ＋ 進捗「広がる」の報酬 100** の合計。修正前ベースを同条件で測ると、討伐XP自体はプレイヤーに入っていなかった（旧コードが整数座標の距離判定で吸収）。監査の「吸収0・生成0」はこの環境では再現できなかった（そのまま報告します）。
- ただし旧実装はバニラと別物：死亡地点まわりを **即時にリング状に** 置換（時間発展なし）、センサー/シュリーカーを近接に乱発、7.5m 地点の死亡を吸収しない（ブロック座標の整数距離）。
- 修正中に、別ラインの「直したのに0のまま」と同型の落とし穴を実測で発見：worldgen の SculkSpreader を流用した最初の版は **XP 75 を吸収するのにスカルク化が0**。原因はゲーム本体バンドルでは `vanillaDecoration.ts` が `content.ts`（sculk_block / sculk_vein の登録）より先に評価され、モジュール先頭の `const SCULK = B.sculk_block, VEIN = B.sculk_vein` が undefined になること（worldgen ワーカーでは登録後に評価されるため worldgen 側では顕在化しない）。ID を関数内で遅延解決して解消。

**修正**
- `src/world/vanillaDecoration.ts`：SculkPatchFeature 内の SculkSpreader / ChargeCursor / SculkBlock / SculkVeinBlock 実装を、世界アクセス（`SculkWorld`）とパラメータ（`SCULK_WORLDGEN_SPREADER` / `SCULK_LEVEL_SPREADER`）を受け取る共通コア `sculkCursorUpdater` に分離（worldgen は同一挙動：深層暗域36チャンクのブロックID ハッシュ不変）。`addSculkCursors` / `updateSculkCursors`（レベル用の合流処理）を追加。スカルク ID の遅延解決。
- `src/systems/sculkCatalyst.ts`（新規）：ライブ世界のカタリスト（最も近いカタリスト中心から 8 以内、カーソル追加、20Hz tick、カタリスト消失で停止、シュリーカーは召喚不可、水中成長は水没）。
- `src/entities/mobs.ts`：旧リング近似を削除し、`host.catalystDeath` に委譲。進捗はプレイヤー討伐時のみ。
- `src/game/engine.ts`：`catalysts`（ホスト接続）と 20Hz tick。

**実測（Engine、深層岩の床・カタリスト中心、実際の討伐経路。進捗報酬は事前付与して除外）**

| 計測 | 修正前 | 修正後 |
|---|---|---|
| 2m で15体をプレイヤー討伐：プレイヤーへの討伐XP | 0 | 0 |
| 同：カタリストが受け取った経験値 | （記録なし・即時置換） | **75** |
| 同：スカルク／ヴェイン／センサー／シュリーカー（17×4×17） t=0 | 75 / 23 / 7 / 10 | 54 / 33 / 0 / 0 |
| 同 t=1s → 5s → 15s | 変化なし（即時に完成） | 75/38/0/0 → 75/38/0/0 → 75/38/0/0（カーソルで時間発展） |
| 7.5m 地点で討伐（カタリスト中心から 7.5） | **プレイヤーへ 5**（吸収されず） | 0（吸収） |
| 8.6m 地点で討伐 | プレイヤーへ 5 | プレイヤーへ 5（範囲外） |
| 炎で死亡（プレイヤー以外）3m | 吸収・即時置換 | 吸収 5、スカルク 5・ヴェイン 10 |
| 最終ビルド再計測（15体、2m） | — | 消費 75、t0 スカルク48/ヴェイン32 → 1s 72/40 → 5s 74/42 |
| カタリストの bloom 状態（SculkCatalystBlock.bloom：BLOOM=true を 8tick） | なし（常に state 0） | 死亡直後 bloom=1、約4tick後 1、約14tick後 0。テクスチャは公式 `sculk_catalyst_top_bloom` / `_side_bloom` |

（監査と同じ「進捗付与なし」条件の生ログ：修正前 +101〔進捗100＋窓外の別モブ1〕、修正後 +103〔進捗100＋窓外の別モブ3〕、カタリスト消費 75。`item2-before.json` / `item2-after.json`）

## 項目3 [49-17] スカルクヴェインの 6面設置・水没・硬度・クワ適正・シルクタッチ回収

**バニラ根拠**：`SculkVeinBlock`（MultifaceBlock、SimpleWaterloggedBlock）strength 0.2・`#mineable/hoe`・当たり判定なし。設置は BlockPlaceContext（クリック面の反対＝クリックしたブロック側の面を優先、既存ヴェインには空き面を追加）。`loot_table/blocks/sculk_vein.json`：シルクタッチ時のみ、面ごとに +1（down/up/north/south/west/east）。

**修正**
- `src/world/multiface.ts`（新規）：6面の保持。セルの 4bit state に、単面6種＋床/天井＋壁1面の8種を厳密に符号化。それ以外の組合せは state=15 とし、**正確な面を別に保持**：プレイヤー・拡散・地物で置かれたものは Engine の `multifaceMasks`（セーブに保存）、ワールド生成のものはチャンク生成結果の付随データ（`multiface`：[データ index, 面|水没]）。描画（ワーカー→メッシャー）・選択枠（レイキャスト）・ドロップ・面の追加/脱落・拡散はすべてこの正確な値を使う。MultifaceBlock 形状、`Direction.orderedByNearest` の移植。
- ワールド生成で水中に生えたヴェイン（装飾の面マップの waterlogged ビット）は、チャンク読込時に水没状態になり、描画でも水として描く（メッシャーの流体パス）。
- `src/game/content.ts`・`data.ts`：sculk_vein を `shape:'multiface'`・硬度 0.2・`tool:'hoe'` に。
- `src/world/shapes.ts`：選択箱＝各面 1px。`src/world/mesher.ts`：各面に両面の板を描画。
- `src/game/engine.ts`：6面設置・面の追加・水中設置で水没・支えのブロックを壊すと面が外れ、面が無くなれば消滅（水没なら水が残る）。
- `src/systems/gameplay.ts`：水没可能（multiface）、ブロック状態に down…east / waterlogged を出力。
- `src/systems/mining.ts`・`src/game/survival.ts`：`SV.drops` がシルクタッチを `blockDrops` に渡していなかった（→ `{}` の原因）のを修正し、面数ぶんドロップ。蔓/ヒカリゴケは従来どおりハサミのみ（バニラどおり）。
- worldgen：`terrain.ts` で装飾の面マップを state に書き込み、`nbtStructure.ts` でテンプレートの面プロパティ（回転込み）を state に変換。

**実測（Engine、実採掘ループ／use()。破壊tickは直前破壊の 5tick 遅延を分離して計測）**

| 項目 | 修正前 | 修正後 |
|---|---|---|
| 形状（選択枠 x×y×z） | 0.608×0.808×0.608（植物の十字） | 1.008×0.071×1.008（床面 1px） |
| 破壊tick：素手 / 木クワ / 石クワ / ダイヤクワ / ツルハシ | 1 / 1 / 1 / 1 / 1（硬度0） | **6 / 3 / 2 / 1 / 6**（硬度0.2・クワ適正） |
| 壁の南面をクリックして設置 | state 0（面情報なし） | north=true（state 2） |
| 同じヴェインを下向きにクリック | — | down+north（state 6、1個消費） |
| 天井の下面をクリック | — | up=true |
| 水源の位置に設置 | waterlogged=false | **waterlogged=true** |
| シルクタッチのクワで破壊（1面 / 2面） | `{}` / — | **sculk_vein×1 / ×2** |
| シルクなしで破壊 | `{}` | `{}` |
| 水没ヴェインをシルクで破壊 | — | sculk_vein×1、跡は水 |
| 支えの柱を破壊（north 面のみ） | — | ヴェイン消滅 |
| 角（床＋北・西・東の壁）で床・北・西の3面だけ（4bit で表せない組合せ） | — | state 15＋正確な面 down+north+west（隣接から推定すると +east で誤り）、シルクで **sculk_vein×3** |
| 同ヴェインの北の壁を壊す | — | **down+west が残る**（state 8） |
| ワールド生成のヴェイン（古代都市付近 37 チャンク、Engine） | 面は state 0 のみ・水没なし | ヴェイン 5,307 個。4bit で表せない 340 個は正確な面と **340/340 一致**（隣接推定なら 227 個が誤り）。生成時に水中だった 4,303 個は **4,303/4,303 が水没状態**（元の地形で水だったセル 1,803/1,803 を Node でも確認） |

## 項目4 [50-1] 雪層の当たり判定とドロップ

**バニラ根拠**：`SnowLayerBlock.SHAPE_BY_LAYER[n] = box(0,0,0,16,2n,16)`、輪郭＝SHAPE_BY_LAYER[layers]、当たり判定＝SHAPE_BY_LAYER[layers-1]。`requiresCorrectToolForDrops`（シャベル）。`loot_table/blocks/snow.json`：シルクなし→雪玉×層数、シルク→雪×層数（8層は雪ブロック）。

**修正**：`src/world/shapes.ts`（層数別の輪郭・当たり判定。雪層を「極薄床」扱いから外し、低い層は通常の 0.6 段差で乗り越え）、`src/systems/mining.ts`（雪層のルール）、`src/game/survival.ts`（シルク伝搬）。描画は輪郭箱を使うため層数どおりの高さで描画される。

**実測（Engine：当たり判定は `Engine.collides` の二分探索で乗れる高さ、ドロップは実採掘ループ）**

| 層数 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|
| 当たり判定の高さ 修正前 | 0 | 0.124 | 0.124 | 0.124 | 0.124 | 0.124 | 0.124 | 0.124 |
| 当たり判定の高さ 修正後 | 0 | 0.124 | 0.249 | 0.374 | 0.499 | 0.624 | 0.749 | 0.874 |

（二分探索の許容差 −0.001。修正後は (層数−1)×0.125）

| ツール（層 1/2/3/5/7/8） | 修正前 | 修正後 |
|---|---|---|
| 素手 | snow×1（全層） | なし |
| 鉄ツルハシ | snow×1 | なし |
| 木／ダイヤのシャベル | snow×1 | 雪玉 ×1/2/3/5/7/8 |
| シルクタッチのシャベル | snow×1 | snow ×1/2/3/5/7、8層は snow_block×1 |

## 項目5 [51-16] 難破船・海底遺跡の宝の地図

**バニラ根拠**：`chests/shipwreck_map.json`：プール1 = 宝の地図（`exploration_map`, red_x, zoom 1）×1（100%）、プール2 = コンパス/地図/時計/紙/羽根/本 ×3、プール3 = 空5:海岸の鍛冶型1（×2）。`chests/underwater_ruin_big.json`：第2プールに宝の地図 10/23、`underwater_ruin_small.json`：5/12。`OceanRuinPieces` は大きい遺跡に big、小さい遺跡に small を使う。`ExplorationMapFunction`：チェスト位置から `#on_treasure_maps` を半径50で探索 → `MapItem.create(x,z,zoom)` → `MapItem.renderBiomePreviewMap`（`#water_on_map_outlines` の水域判定で COLOR_ORANGE / COLOR_BROWN を塗る）→ `addTargetDecoration(red_x)`。見つからなければ空の地図のまま。

**修正**
- `src/world/struct/loot.ts`：追加の重み付きプール（空エントリ付き）に対応し、shipwreck_map・underwater_ruin_big/small をバニラ JSON どおりに定義（旧 ocean_ruin_warm/cold タグは小遺跡テーブルへ）。本・釣竿の `enchant_randomly`（`#on_random_loot`、対応アイテムのみ、レベルは一様）を `src/systems/magic.ts` の `enchantRandomly` で実装。
- `src/world/terrain.ts`：海底遺跡のチェストを big/small でタグ付け（ブロック出力は不変）。
- `src/game/survival.ts`：`rollRoom` で宝の地図を探索して目標を設定（`resolveTreasureMap`）、探検家の地図・宝の地図の地図データ生成（`explorationMapOf`：中心を目標に合わせ、バイオームプレビュー＋装飾）、手持ち地図として表示。
- `src/systems/maps.ts`：`renderBiomePreview`（MapItem の手順・`Mth.sin` 表、明度）、目標デコレーション（公式 `textures/map/decorations/*.png` の 8×8 スプライト）、保存・複製・縮小での保持。
- `src/game/world121.ts`：使用時のトーストを廃止し、地図画面を開く。`src/ui/Stations.tsx`：地図が描ける場合は旧ポインタ表示を出さない。

**実測（Engine の `lootFor`＝初回オープン経路で各 200 回、および使用）**

| テーブル | 修正前：宝の地図 | 修正後：宝の地図（目標つき） |
|---|---|---|
| shipwreck_map | **0/200**（通常の地図 83、コンパス 200） | **200/200**（コンパス 13、通常の地図 21） |
| underwater_ruin_big（新：大遺跡のタグ） | テーブルなし | **91/200 = 45.5%**（理論 43.5%） |
| underwater_ruin_small（新：小遺跡のタグ） | テーブルなし | **77/200 = 38.5%**（理論 41.7%） |
| ocean_ruin_warm / cold（旧タグ） | 0/200（通常の地図 52 / 56） | 71 / 66（小遺跡テーブル） |
| shipwreck_supply / treasure | 0 / 0 | 0 / 0 |
| buried_treasure：海洋の心 | 200/200 | 200/200（不変） |

| 使用（右クリック） | 修正前 | 修正後 |
|---|---|---|
| 結果 | トースト「buried treasure map: target 56 blocks SE」 | 地図画面（`cartography`）を表示、トーストなし |
| 地図データ | なし | 縮尺 1、中心 (4928, 7232)、描画済み 5,240 px（橙・茶）、red_x 装飾 (4841, 7177) |
| 手持ち表示 | 簡易ポインタ | 地図を HUD に描画（`item5-after-held.png`） |

| enchant_randomly（各200チェスト） | 釣竿は無エンチャント | 大遺跡：釣竿 47 本すべてエンチャント付き（入れ食い17・宝釣り10・消滅の呪い8・耐久力8・修繕4＝バニラで釣竿に付く5種のみ）、本 45 冊（23種）／小遺跡：釣竿 82 本すべて付き（同じ5種） |
| 宝の地図の探索順序 | — | バニラ `ChunkGenerator.findNearestMapStructure` を独立に再実装して既存 `ringSearch` と比較：埋もれた宝 60 / 海底神殿 15 / 森の洋館 6 地点で **81/81 一致**（修正不要と実測で確認） |

スクリーンショット：`item5-before.png`（トースト）、`item5-after.png`（地図画面）、`item5-after-held.png`（手持ち）。1,600 チェストの生成（探索込み）合計 1,020 ms。

## 項目6 ドラゴンの目レイヤー

**原因**：`enderDragonTextures.ts` の `DRAGON_EYES_PNG` が「dragon.png の紫のテクセルから生成した画像」（不透明の黒背景）で、公式 `dragon_eyes.png` が割り当てられていなかった。
**修正**：公式 `dragon_eyes.png`（client jar、sha1 `1a35bea7…`。Drive の ender-dragon-reference-1.21.1 の同ファイルとバイト一致）をそのまま割り当て。描画（emissive 加算）の割当ては変更なし。

| 計測 | 修正前 | 修正後 |
|---|---|---|
| 埋め込み PNG のデコード結果 vs 公式（RGBA 完全一致 px） | 40 / 65,536 | **65,536 / 65,536** |
| Engine 内：召喚したドラゴンの emissiveMap 画像 vs 公式 | 40 / 65,536（可視 40/86） | **65,536 / 65,536（可視 86/86）** |

---

## シード 849281 スポット件数（決定性つき）

`scripts/spot-849281.ts`（`{ vanilla: true }`、content＋content121 読込、OW 16×16〔-8..7〕/ Nether 4×4〔-2..1〕）。ベースで既報値と同一ハッシュを再現してから比較。

| | 修正前 | 修正後（1回目） | 修正後（2回目） |
|---|---|---|---|
| OW 非空気 | 8,353,771（`c95493e9…`） | 8,353,771（`c95493e9…`） | 8,353,771（`c95493e9…`） |
| Nether 非空気 | 389,038（`fd8e8639…`） | 389,038（`fd8e8639…`） | 389,038（`fd8e8639…`） |

**差分の理由（項目ごと）**：スポット範囲内のスカルク系・ジグソーは修正前から **sculk 0 / vein 0 / sensor 0 / shrieker 0 / catalyst 0 / jigsaw 0**（`watch`）で、項目1〜3の変更が及ぶブロックが無いため件数・ハッシュとも変化なし。
- 項目1：`/place jigsaw` はコマンド経路。worldgen の JigsawPlacement は共通コアに分離したが出力は不変（村 49 チャンク：ブロック SHA-256 `5e398bd8…`・ルートタグ 11 件とも修正前後一致）。
- 項目2：カタリストは実行時の仕組み。worldgen の SculkPatch は共通コアへ分離したが出力は不変。
- 項目3：**ヴェインのセルに面情報（state）が入るため、ヴェインのある場所の出力は変化**。深層暗域・古代都市（チャンク -62..-57 × 104..109、36 チャンク）：非空気・ブロック ID 配置は不変（ID ハッシュ `8c869680…` 一致、sculk 11,069／vein 4,826／sensor 115／catalyst 22／shrieker 6）、セルハッシュ `a1d06dee…` → `28c7284a…`。ヴェイン 4,826 個の state 分布：単面 4,030、床/天井＋壁 494、導出コード 302（`deepdark-final.txt`）。
- 項目4〜6：ワールド生成に影響なし。

## 変更ファイル

新規：`src/world/multiface.ts`、`src/systems/sculkCatalyst.ts`、`scripts/spot-849281.ts`、`scripts/hard-problems-20261119/*`（計測プローブ）、`reports/hard-problems-20261119/*`（本レポートと計測データ）。
変更：`src/world/chunk.worker.ts`、`src/world/raycast.ts`、`src/systems/magic.ts`、`src/textures/atlas.ts`、`src/world/vanillaDecoration.ts`、`src/world/struct/vanillaJigsaw.ts`、`src/world/struct/nbtStructure.ts`、`src/world/struct/loot.ts`、`src/world/terrain.ts`、`src/world/shapes.ts`、`src/world/mesher.ts`、`src/game/engine.ts`、`src/game/survival.ts`、`src/game/world121.ts`、`src/game/content.ts`、`src/game/data.ts`、`src/game/types.ts`、`src/entities/mobs.ts`、`src/entities/mobdata.ts`、`src/systems/mining.ts`、`src/systems/gameplay.ts`、`src/systems/maps.ts`、`src/render/enderDragonTextures.ts`、`src/ui/Stations.tsx`、`docs/world-generation.sha256`（21/21 OK で再生成、変更 4 ファイル分）。

## 残件の対応（初回報告の「既知の制限」6点）

| 初回の制限 | 対応 | 実測（Engine / Node） |
|---|---|---|
| `/place jigsaw` が地物ピースを置かない | ライブ世界の装飾 Region で `placePlacedFeature` を実行（`Engine.placeFeatureLive`）、地物の開始要素にも対応 | 村の通り d5：地物 7、`village/plains/trees`：オークの木 1 本（59 ブロック）。`remaining-after.json` / `remaining-feature-oak.json` |
| 海底遺跡の釣竿が無エンチャント | `enchant_randomly`（`#on_random_loot`）の一般実装、テーブル側で対象アイテムを指定 | 釣竿 129/129 本がエンチャント付き、付与は対応する 5 種のみ。`remaining-after.json` |
| 宝の地図の探索がリング内最近でない | 調査の結果、バニラも「リングごとに x 外側・z 内側の順で最初に見つかったもの」を返す（リング内の最近点ではない）ため既存実装が正しかった | 独立実装との比較 81/81 一致。`remaining-ringcheck.json` |
| 3面以上の一部を覆うヴェインが隣接推定になる | 正確な面を Engine 表（保存対象）とチャンク付随データで保持し、描画・選択枠・ドロップ・脱落・拡散で使用 | 3面ヴェインで正確な面・シルク 3 個・壁を壊すと 2 面が残る。生成ヴェイン 340/340 一致。`remaining-after.json` / `remaining-deepdark-engine.json` |
| worldgen ヴェインの水没がチャンクに載らない | チャンク付随データで水没を運び、読込時に水没状態へ。メッシャーは水として描く | 4,303/4,303 が水没。`remaining-deepdark-engine.json` / `remaining-wlcheck.json` |
| カタリストの bloom が粒子と音のみ | BLOOM=true を 8tick（scheduleTick）→ false、公式 bloom テクスチャで描画（併せて上・側面・底のテクスチャをバニラのモデルどおりに分離） | bloom 1 → 約14tick後に 0。`remaining-after.json` |

最終ビルドでの回帰確認：項目1〜6のプローブ再実行（`*-final-rerun.json`、項目4・6 は初回と同値）、シード 849281 スポット 2 回（`spot-final.txt`：OW 8,353,771 `c95493e9…`／Nether 389,038 `fd8e8639…`）、深層暗域 ID ハッシュ `8c869680…`・セルハッシュ `28c7284a…`（`deepdark-final-rerun.txt`、初回版と同一＝付随データはチャンクのセルを変えない）、村 49 チャンク `5e398bd8…`（`village-final.txt`）、tsc 既知 6 件のみ、26 スイートはベースと合否・失敗内容とも同一（`suites-final.txt`）。

## 成果物

- プロジェクト全体の zip：`minecraft-121-hard-problems-20261119-r2.zip`（残件対応を含む最終版。初回版 `…-20261119.zip` は置き換え済み、履歴はコミット `3e25ef5`）
  - 置き場所：GitHub `rhgrive3/arena` ブランチ `ccr-c9c87eed-h8xtvb` の `mc/hard-problems-20261119/`（コミット `db521d0`）
  - **エントリ数 506**（ベース 443 ＋ 新規 63：`src/world/multiface.ts`、`src/systems/sculkCatalyst.ts`、`scripts/spot-849281.ts`、`scripts/hard-problems-20261119/` 22、`reports/hard-problems-20261119/` 38）。`node_modules`・`dist` は含まない（ベースと同じ）。
  - ローカル SHA-256：`4faa46aeda3f52f9e2a7b28d05bef876a580d9242ea89bb034f7a71e5cbb002b`
  - **ダウンロードバック SHA-256**（push 後に GitHub から別ディレクトリへ clone し直して計測）：**`4faa46aeda3f52f9e2a7b28d05bef876a580d9242ea89bb034f7a71e5cbb002b`**（一致、506 エントリを再確認）
  - zip を展開した単体ツリーでも `tsc --noEmit` は既知の 6 件のみ、`src/` は作業ツリーとバイト一致。
- Google Drive へは zip を送れていない：コネクタの 1 回あたり上限（4.2MB）を zip が超えるため。zip 内の `reports/hard-problems-20261119/REPORT-claude-hard-problems-20261119.md` は本レポートからこの節を除いたもの。
