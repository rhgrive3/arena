# Minecraft 1.21.1 Web クローン 一致度 引き継ぎ（シード 849281）
## 再開メモ（構造物の本家移植フェーズ、最新・2026-11-17）

ブランチ `ccr-0cf3ca5c-ao2hty`、最新コミット `6f18f75`（砂漠神殿・ジャングル神殿）。このセクションが、下の古い「残りの差の内訳」より優先します。

### 目標と制約
- 全建造物の**構造ブロック**を本家 server.jar（シード 849281）と 99% 超で一致させる。
- 生成速度は元の実装より遅くしない（元の計測: オーバーワールド 81 チャンク 約 16.2 秒・最初のチャンク 約 1.8 秒、ネザー 約 28.5 秒・最初 約 3.9 秒）。
- 装飾段数の既定はオーバーワールド 1、ネザー 4 のまま（上げると遅くなるため却下済み）。

### 構造物の現状（ピース BB 内、一致率）
| 構造 | 一致率 | 備考 |
|---|---|---|
| トライアルチェンバー | 99.99% | |
| トレイルルイン | 99.93% | |
| 砦（bastion） | 99.96% | |
| 村（平原 / サバンナ / 雪 / タイガ） | 99.98 / 99.85 / 99.77 / 99.31% | |
| 分岐点（outpost） | 98.91% | 構造差分 0、残りは木 |
| 古代都市 | 95.76% | sculk が未解決（下記） |
| 沈没船 | 99.87% | |
| イグルー | 100% | |
| ネザー化石 / 埋没宝物 | 100% | |
| エンドシティ | 99.91% | |
| 小屋（swamp hut） | 99.77% | |
| 砂漠神殿 | 99.73% | 構造差分 0 |
| ジャングル神殿 | 97.72% | 構造差分 0、残りは葉（木の生成順）。DECO_LEVEL=3 で 97.17% |
| 要塞（stronghold） | 未移植 | 旧計測で約 1.7%。サーバー start chunk 76,83 に 226 ピース、開始位置は一致 |
| ネザー要塞（fortress） | 未移植 | 旧計測で約 52% |
| オーシャンモニュメント | 未移植 | 旧計測で約 80.7% |
| 森の洋館（mansion） | 未移植 | 旧計測で約 34% |

※ 未移植の 4 種の数値は旧計測。移植後に再計測すること。

### 古代都市 sculk（未解決）
- 調査は途中で中断。報告は届いていない。
- 分かっていること: ピースの一覧とテンプレートは一致。約 16,800 ブロックが違う（deepslate bricks/tiles と sculk の入れ替わり、sculk_vein の位置差）。
- 深い暗闇の自然 sculk 地物（`sculk_vein`、`sculk_patch_deep_dark`）も関係する可能性がある。
- 調査は sculk に絞ること。途中で dripstone（鍾乳石）の調査に逸れた。
- 参考: サーバー jar のデータ（`configured_feature/sculk_patch_ancient_city.json` など）は調査用の一時フォルダにあり、別環境には無い。

### 次の作業（優先順）
1. 要塞（StrongholdPieces）を vanilla のピース実装で移植。start chunk 76,83 の 226 ピースと照合。
2. ネザー要塞、オーシャンモニュメント、森の洋館を同じ方法で移植。
3. 古代都市 sculk の差を解消（上記の調査の続き）。
4. ジャングル神殿の葉の差（木の生成順）の調査。
5. 分岐点（98.91%）とタイガ村（99.31%）の木・自然ノイズの差。

### 再開の手順（別環境）
- 作業コードは `mc/minecraft-121-fixed.zip` にある。`unzip -q mc/minecraft-121-fixed.zip -d /tmp/mc_v4` のあと `npm install`。
- 参照データ（server.jar と参照ワールド、例: `/tmp/sv/F/world`）は Google Drive の共有フォルダにある。別環境では取得し直す必要がある。
- 構造物の比較（例: ジャングル神殿）:
  ```bash
  REG='data:text/javascript,import { register } from "node:module"; register("file:///tmp/ts_loader.mjs");'
  node --import "$REG" scripts/parity/structures-vs-server.mjs overworld /tmp/sv/F/world 358 361 -351 -348
  ```
  出力の「structure-related diffs」（構造ブロックの差分）を主な判定にする。
- 公開（zip・sha256・commit・push）: `docs/world-generation.sha256` を再計算し、`npx tsc --noEmit` を通してから zip を作って commit・push する。別環境では `/tmp/tools/publish.sh` が無いため、同等の手順を手で行う。

### 注意（踏みやすい点）
- 構造物の gravity（地面に沿わせる処理）は、水を含む frozen WG の高さを使う。ノイズだけの高さ（wgSurfaceY）は陸で誤りになる。
- 旧来の近似生成（legacy）を `VANILLA_DECO` で止め忘れると、二重に生成される。新しく移植した構造は、`terrain.ts` の `nonJigsawMap` 周辺の分岐に追加すること。
- 比較は seed 849281 の 1 地点ずつ。他の地点での確認はまだ。
- 一致率の分母は、BB 内の全ブロック（自然地形を含む）。判定は「構造ブロックの差分」を併せて見ること。
- 装飾順序は本家がマルチスレッドのため、実行ごとに揺れる。本家どうしでも差が出る。

<!-- 以下は構造物移植前の旧メモ -->


## 現在の一致度（本家 server.jar 1.21.1 の参照ワールドとのブロック単位比較）

| 範囲 | 一致率（差） | 本家を再生成した場合の差 | 本家どうしの差 |
|---|---|---|---|
| オーバーワールド -8..7 | **99.975%**（6,350 / 25,165,824） | 3,018〜4,062 | 2,040 |
| 村 49 チャンク（-36..-30, -19..-13） | **99.7687%**（11,143 / 4,816,896） | 7,167〜8,507 | 2,015 |
| ネザー -4..3 | **99.0684%**（19,537 / 2,097,152） | 12,877〜14,956 | 5,452 |
| 廃ポータル 9 チャンク（22..24, 2..4） | **99.9749%**（222 / 884,736） | 20 | 142 |
| エンド -4..3 | **99.9977%**（96 / 4,194,304） | 0 | — |

既定設定（装飾順序の段数: オーバーワールド 1、ネザー 4）。生成速度は前回と同等以上
（81 チャンク: オーバーワールド 約 15.3 秒・最初 約 1.8 秒、ネザー 約 11.3 秒・最初 約 3.8 秒。前回は 16.2 秒、28.5 秒）。
段数を上げると村 7,924（オーバーワールド 4）、ネザー 13,942（ネザー 8）まで下がるが、生成が約 3 倍遅くなり、
ネザーは最初のチャンクも 3.8 秒 → 13 秒になるため既定にしていない。

- 「本家を再生成した場合の差」= 同じ server.jar・同じシード・同じ範囲を `forceload` で新規生成したワールドと参照ワールドの差。
- 「本家どうしの差」= 新規生成した 2 つのワールドどうしの差。
- 本家はチャンクの装飾（地物の配置）をマルチスレッドで行い、隣り合うチャンクの装飾順が実行ごとに変わる。
  このため前回の目標「村 ≤ 4,816、ネザー ≤ 2,097」は、本家 server.jar 自身でも参照ワールドに対して達成できない。
  村とネザーは本家の再生成と同水準。

## 残りの差の内訳

1. **装飾順序のゆらぎ**（村・ネザー・オーバーワールドの大半）: 木、苔／粘土の池、鉱石どうしの重なり（閃緑岩⇔安山岩⇔花崗岩）、
   巨大菌類、重なった氷山（後から置かれた氷山のくり抜きが先の氷山を削る）など。
   - 参照ワールドに最も合う順序は範囲ごとに違う（オーバーワールド本体と廃ポータルは x 優先の列順、村とネザーは z 優先の行順）。
     どれか 1 つに合わせると他が悪化するため、既定は「スポーン付近は距離順、それ以外は行順」のまま。
     `DECO_ORDER=xz++ DIST_LIMIT=-1` などの環境変数で比較できる（`terrain.ts` の `decoratedBefore`）。
2. **サーバー稼働中の流体**（オーバーワールドの水→空気 約 1,000、溶岩→空気 約 200）: 湧き水・溶岩の流れはワールド生成後の
   流体ティックの結果で、生成の差ではない。
3. **廃ポータル**（差 222、本家どうしは 142）: 本家 `RuinedPortalStructure` / `RuinedPortalPiece` を移植済み
   （`vanillaRuinedPortal.ts`）。残りは鉱石・木・雪の順序差のみ。
4. **エンド**（差 96）: 出口ポータルの台座と到着時の黒曜石の足場。本家ではプレイヤー到着時に作られるが、ゲームの都合で生成時に置いている。
5. **他の非ジグソー構造物**（難破船、埋もれた宝、イグルー、砂漠／ジャングルの寺院、ウィッチの小屋）: `terrain.ts` の
   装飾後の経路で近似実装のまま。今回の比較範囲にはほぼ出ないが、海底遺跡・廃ポータルと同じ方法で移植できる。
6. **速度を落とさずに装飾順序を深くするには**: 最初のチャンクは装飾段数ぶん広い範囲の地形ノイズ（1 チャンク約 30〜46 ms）が必要。
   ノイズ計算の高速化が前提になる（プロファイル: PerlinNoise.sampleAndLerp、DensityFunction、Climate.search が上位）。

## セットアップ（Linux / Node 22 / Java 21）

```bash
mkdir -p /tmp/mc_v4 /tmp/mc_srv_849281
unzip -q minecraft-121-fixed.zip -d /tmp/mc_v4
unzip -q mc_srv_849281_overworld.zip -d /tmp/mc_srv_849281
unzip -q mc_srv_849281_nether_end.zip -d /tmp/mc_srv_849281
cd /tmp/mc_v4 && npm install
cp scripts/parity/checks/*.mjs /tmp/
REG='data:text/javascript,import { register } from "node:module"; register("file:///tmp/ts_loader.mjs");'
npx tsc --noEmit
node --import "$REG" /tmp/check_v49.mjs
node --import "$REG" /tmp/check_nether.mjs
node --import "$REG" /tmp/check_rp.mjs
node --import "$REG" /tmp/check_end.mjs
node --import "$REG" scripts/parity-vs-server.ts /tmp/mc_srv_849281/world/region 849281 -8 7
```

server.jar 1.21.1 は Mojang の公式配布（piston-meta の 1.21.1 バージョン JSON）から取得できる。

## 本家ワールドの再生成（ノイズフロアの測定）

```bash
mkdir -p /tmp/sv/A && cd /tmp/sv && cp <server.jar> server.jar
printf 'eula=true\n' > A/eula.txt
printf 'level-seed=849281\nserver-port=25565\nonline-mode=false\n' > A/server.properties
bash /tmp/mc_v4/scripts/parity/regen-server.sh A "forceload add -128 -128 127 127"
node /tmp/mc_v4/scripts/parity/world-vs-world.mjs /tmp/mc_srv_849281/world/region /tmp/sv/A/world/region -8 7 -8 7
```

- ネザー／エンド: `"execute in minecraft:the_nether run forceload add -64 -80 63 63"` など。
- 地物を限定したワールド: `scripts/parity/mkfeaturepack.py`（`scripts/mc/wg/data` に server.jar の `data/` を置く）で作った
  データパックを `world/datapacks/only` に置き、`server.properties` に `initial-enabled-packs=vanilla,file/only`。
  クローン側は環境変数 `DECO_ONLY=iceberg_packed,iceberg_blue` で同じ地物だけを装飾できる。
- `scripts/parity/stable-vs-clone.mjs`: 本家 3 ワールドがすべて一致しているのにクローンだけ違う位置（＝決定論的な差）を抽出。

## 調整用の設定（`src/world/terrain.ts`）

| 設定 | 既定 | 内容 |
|---|---|---|
| `Terrain.DECORATION_LEVEL`（env `DECO_LEVEL`） | 1 | オーバーワールドで隣接チャンクの装飾結果を反映する段数。4 で村の差 7,924 だが約 3 倍遅い |
| `Terrain.NETHER_DECORATION_LEVEL`（env `NDECO_LEVEL`） | 4 | ネザーの同段数。8 で差 13,942 だが最初のチャンクが約 3.5 倍遅い |
| `Terrain.BASE_CHUNK_CACHE`（env `BASE_CACHE`） | 512 | 地形（ノイズ）チャンクの LRU キャッシュ数。1 チャンク約 0.2 MB |
| env `DECO_ORDER` / `DIST_LIMIT` | — | 装飾順序の実験用（例 `xz++`、`zx+-`） |
| env `DECO_TRACE` | — | 地物ごとの配置位置のトレース（`iceberg_params` で氷山の乱数パラメータ） |
