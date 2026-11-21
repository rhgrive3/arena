# 描画キット残件（雲・湿地の草色・草ブロック側面・モブ変種・洞窟のチャンク境界・水）対応レポート

- ベース：`base-realplay-20261121.zip`（484 エントリ、SHA-256 `fc8bf72cd957dcc0261917d15440b008c7c145802fcf8b1caa333455eb6481a5` を照合済み）
- 成果物：`minecraft-121-render2-20261122.zip`（490 エントリ＝484＋新規 6 ファイル、SHA-256 `44ba6c73139534b04be6dfc935fcad30565590403f63f719fb90b127cb2fb611`）、`render2-20261122.diff`（ベースとの差分、src / scripts / docs）
> zip（3.8MB）は Drive コネクタの 1 回あたりの送信上限（約 3.1MB）を超えるため **GitHub のみ**に置いた：rhgrive3/arena ブランチ `ccr-78b01686-no7xyr` の `mc/render2-20261122/minecraft-121-render2-20261122.zip`（SHA-256 上記）。REPORT.md と diff は Drive と GitHub の両方。

- 環境：Node v22.23.5、typescript 5.9.3（package-lock どおり `npm ci` した node_modules。「minecraft-121-env」の README の node_modules と同じ 107 パッケージ）。
- 判定はすべてスクリプトの実測。バニラとの比較には、Mojang 配布の 1.21.1 `client.jar`（SHA-1 `30c73b1c…9def88`、`docs/OFFICIAL-VISUAL-REFERENCES.md` と同じもの）と公式マッピング `client.txt` を**計測にだけ**使い、ツリーには同梱していない（`clouds.png` も同梱していない）。

## 回帰アンカーと制約の確認

| 項目 | ベース実測 | 今回 | 判定 |
|---|---|---|---|
| スポット seed 849281 OW | 8,219,576 / `074db499da83…` | 8,219,576 / `074db499da83…` | 一致 |
| スポット seed 849281 Nether | 389,038 / `fd8e8639dd8d…` | 389,038 / `fd8e8639dd8d…` | 一致 |
| `tsc --noEmit` | 0 エラー | 0 エラー | 一致 |
| advancements / model / living-world / render-batching | 5/5・312/312・19/19・11/11 | 5/5・312/312・19/19・11/11 | 一致 |
| `enderDragonModel.ts` / `enderDragonTextures.ts` | — | バイト同一（diff なし） | OK |
| ワールド生成の出力 | — | スポット値不変。生成コード（`generate`）は変更していない（追加した `fillSolidBorder` は生成後に描画用の境界だけを書く） | OK |
| `docs/world-generation.sha256` | — | `terrain.ts` を変更したため、手順どおり `terrain.ts` 行のみ再計算 | — |

全テスト（`node scripts/run-all-tests.mjs --jobs 4`、同じ VM で同じランナー）：同梱の `scripts/run-all-tests.mjs` はこの環境ではオフライン用 esbuild ローダーが本物の esbuild と衝突し、**ベースも今回も 93 本すべて起動時に失敗**する（`esbuild` に `transformSync` が無い）。そこで 93 本を `npx tsx` で直接実行した（4 並列、ベースと今回で同じ手順）。

| | 合格 | 失敗 |
|---|---|---|
| ベース | 89 | `test-wolf-leftovers`（B6/B7/D13/A2b）、`test-save-load-soak`（平均・p95 の性能しきい値）、`test-performance`・`test-commercial-complete`（時間しきい値） |
| 今回 | 90 | `test-wolf-leftovers`（同じ 4 項目）、`test-performance`・`test-java121-audit`（時間しきい値） |

並列実行で揺れた時間しきい値の 4 本（performance / commercial-complete / java121-audit / save-load-soak）を**1 本ずつ直列で**両ツリーで再実行：performance・commercial-complete・java121-audit は両方とも合格、save-load-soak は両方とも平均・p95 の性能しきい値だけ不合格（ベース avg 8.24ms・p95 17.2ms、今回 8.76ms・18.9ms、ヒープは両方とも 118〜168MB の範囲で上下し単調増加なし）。したがって**ベースと今回で失敗するスイート・項目は同じ（91 合格 / 2 失敗）**で、前回 REPORT の結果とも一致する。チャンクのメッシュ化の時間（`test-performance`、3 回）は今回 warm 25〜34ms・ベース 14〜38ms でばらつきの範囲。テストの期待値は一切変更していない。

## 1. 雲のパターン（`src/render/environment.ts`）

- **やったこと**：バニラ `clouds.png`（256×256 の白／透明マスク）の性質を実測し、それに合うよう雲マップの生成規則を作り直した。
- **生成規則（一般則）**：タイル可能な値ノイズを 4 オクターブ（格子 16/8/4/2 テクセル）、**双線形補間**（smoothstep をやめた：輪郭が軸に沿ったブロック状になる）＋テクセルごとの白色ノイズ 0.20。しきい値は固定値ではなく「上位 13,356 テクセル」（バニラの雲テクセル数そのもの）で切るので、被覆率は厳密に一致する。重みはバニラの統計に合わせて一度だけ探索して固定した。
- **数値**（`scripts/cloud-pattern-check.ts <clouds.png>`、トーラス状に 4 近傍連結で計測）：

| 指標 | バニラ clouds.png | 旧マスク | 新マスク |
|---|---|---|---|
| 雲テクセル数（被覆率） | 13,356（20.38%） | 22,177（33.84%） | **13,356（20.38%）** |
| 塊の数 | 1,195 | 502 | **1,249** |
| 1 テクセルだけの粒 | 498 | 133 | **534** |
| 最大の塊 | 594 | 1,212 | 716 |
| 輪郭の長さ／雲テクセル | 1.365 | 0.807 | **1.338** |
| 横方向の連続長（平均） | 2.99 | 4.82 | **2.95** |
| 自己相関 1/2/4/8/16 テクセル | .571/.363/.231/.111/.016 | .695/.465/.182/.013/.003 | **.580/.387/.235/.113/.023** |

  旧マスクは「大きくなめらかな塊が空の 1/3」で、バニラの「小さい塊と粒が散らばる 20%」と別物だった。新マスクはチェックの全 6 項目（テクセル数一致、塊数 ±10%、粒 ±15%、輪郭 ±5%、連続長 ±5%、自己相関 ±0.03）を満たす。
- `environment.ts` の変更箇所：`cloudMap()`（旧 1312–1337 行 → 新 1315–1352 行、`CLOUD_MAP_TEXELS` を追加し `cloudMap` を export）。雲メッシュの構造（12 ブロックのセル、厚さ 4、y=192.33、+X に 0.03 ブロック/tick、面陰影）は前回のまま。

## 2. 湿地の草色ノイズ（`src/world/biomeColors.ts`）

- **バニラの規則**（client.jar の逆アセンブルで確認）：`GrassColorModifier.SWAMP.modifyColor(x, z)` = `BIOME_INFO_NOISE.getValue(x·0.0225, z·0.0225, false) < −0.1 ? 0x4C763C : 0x6A7039`。`BIOME_INFO_NOISE = new PerlinSimplexNoise(new WorldgenRandom(new LegacyRandomSource(2345L)), ImmutableList.of(0))`。対象は `grass_color_modifier: "swamp"` のバイオーム＝**swamp と mangrove_swamp**（バイオーム JSON で確認）。葉の色は固定（swamp 0x6A7039、mangrove 0x8DB127）。
- **実装**：`swampGrass(x, z)`（既存の deepslate `SimplexNoise` + `LegacyRandom(2345)`、オフセット無し＝`vanillaDecoration.ts` の noise_based_count と同じノイズ）。`chunkTints` にチャンク原点を渡し、5×5 ブレンドの**各サンプル位置で**判定（Java の `ClientLevel.calculateBlockTint` が各サンプルを自分の座標で解決するのと同じ）。`terrain.ts` は `chunkTints(…, ox, oz)` の 1 箇所のみ。
- **数値**（`scripts/swamp-grass-check.ts`）：実クラス（client.jar の `PerlinSimplexNoise` を公式マッピングで呼ぶ Java プローブ）と 36,384 点で比較し、**ノイズ値の最大誤差 0、色の判定の不一致 0**。0x4C763C になる列は 43.0%（従来は全列 0x6A7039 だったので、湿地の約 4 割の列の色が違っていた）。チャンクの色合い配列は 5×5 整数平均の手計算と誤差 0、4 チャンクすべてで位置により色が変わる。

## 3. 草ブロック側面のオーバーレイ（`src/world/mesher.ts`、`src/textures/atlas.ts`）

- **原因**：ワールドのメッシュは草ブロックの側面に `grass_block_side`（バニラの「草部分が平原の緑で塗られた」テクスチャ）を 1 枚貼るだけで、色合いを通していなかった。バニラ `models/block/grass_block.json` は側面に `grass_block_side` と、**同じ面に重ねた `grass_block_side_overlay`（グレースケール、tintindex 0）** の 2 枚を持ち、オーバーレイに上面と同じバイオームの草色が掛かる。
- **実装（バニラと同じ 2 面方式）**：側面ごとに、同じ 4 頂点（位置・光・AO・三角形の対角線まで同一）でオーバーレイ面をもう 1 枚出す。タイルは `grass_block_side_overlay`（アルファテストで透明部分は捨てる）、色は**そのブロック自身の列の草色 × AO**（上面と同じ `tintOf` を通す）。同じ頂点・同じシェーダなので深度は完全に同じになり、後に描くオーバーレイが LEQUAL で勝つ（Z ファイティングしない）。頂点色は AO×色合いの積なのでシェーダ側で分離できず、この方式にした。
- 上に雪・雪ブロック・粉雪がある草ブロック（`SnowyDirtBlock` の snowy=true、タグ `SNOW`）は `grass_block_snow` の側面にしてオーバーレイ無し（バニラ `grass_block_snow.json`）。これも同じ箇所で処理。
- 側面の列の取り方も修正：従来の上面用の計算（頂点 0 の座標）を側面に使うと、+X/+Z 向きの面は隣の列の色を拾う。側面はブロック自身の列（`sign > 0 ? slice : slice + 1`）で引く。
- **数値**（`scripts/grass-side-overlay-check.ts`）：合成チャンク（色の違う 2 列＋雪をかぶった 1 個）で、側面 8 枚すべてに同一頂点のオーバーレイ、色＝AO×自列の草色（許容 2/255）、雪の 1 個は 4 面とも `grass_block_snow`・オーバーレイ無し。実地形（seed 849281、6×6 チャンク）でオーバーレイ 23 枚、色の不一致 0、オーバーレイの無い側面 0。頂点の増加は露出した草ブロック側面の分だけ（同範囲の固体頂点の 0.015%（92 / 613,684 頂点））。

## 4. 同梱されていないモブ変種のテクスチャ（`src/render/entityVariantGen.ts` 新規、`src/render/vanillaTextures.ts`）

### 見つかった不具合（変種が同梱済みでもパレット描画だった）
モブ側は変種を `${種}:${変種}`（例 `fox:red`、`llama:creamy`）のキーでテクスチャを引くが、そのキーが対応表に無く、**同梱済みの既定変種（赤いキツネ、クリーム色のラマ、茶色のウサギ、通常のパンダ、赤青／青のオウム、ルーシーのウーパールーパー、赤いムーシュルーム）まで** パレットの手描き近似になっていた。キー→バニラのパスの対応（`MOB_VARIANT_PATHS`）を追加した。

### 生成規則（既存のパレット描画の流儀：数色の定数で塗る）
同梱されていない変種の多くは、同じモブの同梱テクスチャと**画素の配置・陰影が同じで色だけ違う**（実測：マスク一致 99.9〜100%）。そこで「基本テクスチャの各画素の輝度（0.299R+0.587G+0.114B）を、数色の停止点からなる色ランプ上の位置として塗り直す。領域外（目・くちばし・足など）は基本の色のまま」という規則にし、変種ごとに停止点（3〜6 色）と領域（全体／暗部以外／暖色／青／白以外）を定数として持つ。停止点はバニラのテクスチャに一度だけ当てはめて固定した。リソースパックの同名テクスチャがあればそちらが優先（パスで引くため）。

### 対象一覧と結果（`scripts/mob-variant-texture-check.ts <client の textures/entity>`、不透明画素の平均誤差 /255）

| 変種キー | バニラのテクスチャ | 変更前（パレット） | 変更後 | 区分 |
|---|---|---|---|---|
| `llama:creamy` | `llama/creamy.png` | 104.18 | **0** | 同梱済み・対応表を修正 |
| `llama:white` | `llama/white.png` | 117.93 | **4.63** | 生成（輝度ランプ） |
| `llama:gray` | `llama/gray.png` | 97.76 | **5.17** | 生成（輝度ランプ） |
| `llama:brown` | `llama/brown.png` | 51.97 | 51.97 | できなかった（パレットのまま） |
| `rabbit:brown` | `rabbit/brown.png` | 30.64 | **0** | 同梱済み・対応表を修正 |
| `rabbit:white` | `rabbit/white.png` | 132.25 | **1.7** | 生成（輝度ランプ） |
| `rabbit:black` | `rabbit/black.png` | 63.56 | **1.42** | 生成（輝度ランプ） |
| `rabbit:gold` | `rabbit/gold.png` | 124.64 | **1.67** | 生成（輝度ランプ） |
| `rabbit:evil` | `rabbit/caerbannog.png` | 131.21 | **2.27** | 生成（輝度ランプ） |
| `rabbit:salt` | `rabbit/salt.png` | 57.99 | 57.99 | できなかった（パレットのまま） |
| `rabbit:white_splotched` | `rabbit/white_splotched.png` | 109.09 | 109.09 | できなかった（パレットのまま） |
| `panda:normal` | `panda/panda.png` | 93.22 | **0** | 同梱済み・対応表を修正 |
| `panda:lazy` | `panda/lazy_panda.png` | 93.19 | **0.14** | 基本テクスチャを使用 |
| `panda:worried` | `panda/worried_panda.png` | 93.11 | **0.22** | 基本テクスチャを使用 |
| `panda:playful` | `panda/playful_panda.png` | 92.99 | **0.18** | 基本テクスチャを使用 |
| `panda:aggressive` | `panda/aggressive_panda.png` | 92.81 | **0.71** | 基本テクスチャを使用 |
| `panda:weak` | `panda/weak_panda.png` | 93.04 | **0.25** | 基本テクスチャを使用 |
| `panda:brown` | `panda/brown_panda.png` | 80.09 | **0.29** | 生成（輝度ランプ） |
| `parrot:red_blue` | `parrot/parrot_red_blue.png` | 124.25 | **0** | 同梱済み・対応表を修正 |
| `parrot:blue` | `parrot/parrot_blue.png` | 119.98 | **0** | 同梱済み・対応表を修正 |
| `parrot:green` | `parrot/parrot_green.png` | 112.76 | **2.34** | 生成（輝度ランプ） |
| `parrot:gray` | `parrot/parrot_grey.png` | 118.15 | **8.77** | 生成（輝度ランプ） |
| `parrot:yellow_blue` | `parrot/parrot_yellow_blue.png` | 120.65 | 120.65 | できなかった（パレットのまま） |
| `fox:red` | `fox/fox.png` | 72.6 | **0** | 同梱済み・対応表を修正 |
| `fox:snow` | `fox/snow_fox.png` | 132.11 | 132.11 | できなかった（パレットのまま） |
| `axolotl:lucy` | `axolotl/axolotl_lucy.png` | 95.69 | **0** | 同梱済み・対応表を修正 |
| `axolotl:wild` | `axolotl/axolotl_wild.png` | 32.63 | **4.71** | 生成（輝度ランプ） |
| `axolotl:gold` | `axolotl/axolotl_gold.png` | 78.62 | **5.33** | 生成（輝度ランプ） |
| `axolotl:cyan` | `axolotl/axolotl_cyan.png` | 114.17 | 114.17 | できなかった（パレットのまま） |
| `axolotl:blue` | `axolotl/axolotl_blue.png` | 88.51 | 88.51 | できなかった（パレットのまま） |
| `mooshroom:red` | `cow/red_mooshroom.png` | 76.56 | **0** | 同梱済み・対応表を修正 |
| `mooshroom:brown` | `cow/brown_mooshroom.png` | 42.91 | **2.93** | 生成（輝度ランプ） |

- **実装した（12 変種を生成）**：ラマ 白・灰（＋行商人のラマ）、ウサギ 白・黒・金・キラーラビット（`caerbannog`）、茶パンダ、オウム 緑・灰、ウーパールーパー 野生・金、茶ムーシュルーム。いずれも平均誤差 ≤ 8.8/255。
- **基本テクスチャで足りるもの（5 変種）**：パンダの性格（lazy / worried / playful / aggressive / weak）は panda.png との差が目と口の数画素（平均 0.1〜0.7/255）なので panda.png を使う。
- **同梱済みで対応表の欠けを直したもの（8 キー）**：上の「見つかった不具合」。誤差 0。
- **できなかったもの（7 変種、パレット描画のまま）**：茶ラマ（ぶち模様の配置が別：最良の当てはめでも 26/255）、ウサギのソルト（31）、白ぶち（72）、雪ギツネ（16）、オウムの黄青（18）、ウーパールーパーのシアン（14）・青（16）。いずれも模様や配色の配置そのものが基本テクスチャと違い、輝度ランプでは再現できない（数値は当てはめの最良値）。
- **対象外として残したもの**：シュルカーの 16 色（当てはめ誤差 3.9〜13.2/255 で多くは再現可能だが、現状シュルカーの色をテクスチャに反映する描画経路自体が無い）、熱帯魚の模様 12 種（模様オーバーレイ＋2 色の染色で、基本テクスチャからの色変換では作れない）、村人・ゾンビ村人の平原以外のバイオーム服と職業（重ね描きのレイヤー画像で、色変換の対象ではない。従来のパレットの重ね塗りのまま）。

## 5. 洞窟がチャンク境界にある場合の固体面と光（`src/world/terrain.ts` `fillSolidBorder` 新規、`src/world/chunk.worker.ts`）

### 原因（実測）
`generate` が返す 18×18 のパディング配列の境界 1 列は空気のまま（ネザーだけは生成中の溶岩流のために隣の**装飾前**の値が入る）。前回は流体だけ隣の値を入れた。固体はそのままなので：
1. 境界のブロックの隣チャンク側の面がすべて出る（隠れた壁。可視面の約 2 倍）。
2. 境界列は上から下まで空気なので**天空光 15 の縦穴**になり、チャンク端に接する洞窟に光が漏れる（チャンク線で終わる明るい帯）。境界面の AO も付かない。
3. 流体の境界に隣の水を入れたことで、隣が実際には固体のセルに水が入るケースがあり、また Nether の境界には隣の装飾前の値が残るため、**真値に対して面が欠ける**（下表の「欠け」：OW 8、Nether 9）。

### 直し方（流体と同じ考え方の一般化）
Java は隣のチャンクの実際のブロックに対してメッシュと光を作る。そこで境界の各セル（編集されたセルを除く）を「この生成ジョブが既に知っている隣の値」で置き換える：隣の**ベースチャンク**（noise＋surface＋carver。装飾のために既にキャッシュ済み）に、このチャンクの 3×3 の**装飾・構造物の書き込み**（この `generate` で計算・キャッシュ済み）のうち境界に落ちるものを、装飾と同じ順で重ねる。チャンク自身のデータは変更しない（生成ハッシュ不変）。2 つ離れたチャンクの装飾は計算しない（コストのため）。

### 数値（`scripts/chunk-border-solid-check.ts`：真値＝隣チャンクを完全生成した値を境界に入れて同じメッシャーで作ったもの。面は 1×1 単位で比較、光は各面の中心の補間値）

| 範囲（3×3 チャンク） | 方式 | 欠けた面 | 余分な面 | 光が違う面（>1/30） | 固体頂点（真値） |
|---|---|---|---|---|---|
| OW −2..0, −2..0 | 空気 | 0 | 67,531 | 5,490 / 32,497 | 144,136（118,060） |
| 〃 | 前回（流体のみ） | 0 | 67,531 | 4,750 / 32,497 | 156,156 |
| 〃 | **今回** | **0** | **0** | **0** | **118,060** |
| OW −12..−10, 8..10 | 前回 | **8** | 65,914 | 5,431 / 34,494 | 190,292（148,172） |
| 〃 | **今回** | **0** | **0** | **0** | **148,172** |
| OW 4..6, −6..−4 | 前回 | 0 | 71,234 | 3,101 / 22,689 | 179,928（140,472） |
| 〃 | **今回** | **0** | **0** | **0** | **140,472** |
| Nether −1..1, −1..1 | 前回 | **9** | 39,357 | 11,101 / 41,198 | 229,292（153,756） |
| 〃 | **今回** | **0** | **0** | **0** | **153,756** |
| Nether 3..5, −4..−2 | **今回** | **0** | **0** | **0** | **142,652** |

（「光が違う面」の最大差は前回 1.0＝全段階、今回 0。真値との境界セルの不一致は今回 0〜6 セルで、面と光には影響なし）

- **性能**（`scripts/bench-chunk-pipeline.ts`、81 チャンク、`NO_SOLID_BORDER=1` で旧挙動）：固体頂点 1,260,196 → **842,536（−33%）**、水頂点 55,948 → 52,432、メインスレッドへの転送量 50.21MB → **34.14MB（−32%）**、メッシュ化の中央値 3.63 → 2.61ms、境界埋めの追加コスト中央値 0.11 → 1.34ms/チャンク。
- **限界**：光は 1 ブロック幅の境界までしか見ない（その先の隣チャンクの光源・天窓は入らない。真値側も同条件での比較）。2 つ離れたチャンクの装飾が境界列に届く稀なケース（大きな地物）は入らない。隣の編集は、エンジンが既に 3×3 の編集を渡しているので反映される。

## 6. 浅瀬の水（シェーダの水面・側面の色計算の再点検、`src/render/environment.ts`）

- **バニラの規則**：`water_still` / `water_flow` / `water_overlay` はグレースケール（平均 177/255、α は全画素 180/255）。これにバイオームの水の色（5×5 ブレンド）・ライトマップ・面陰影（上 1.0、南北 0.8、東西 0.6、下 0.5）を掛け、半透明レイヤーで**sRGB のまま** α=180/255 で背後と合成。裏から見た水面（backward up face）も同じ色。
- **点検結果**：面陰影の値は一致していた。食い違いは次の 4 点：
  1. 高品質（屈折）モードは「背後の色に水色を掛けて濾す」だけで、水自身の色（0.706 の不透明度で足される分）が無かった。
  2. 同モードの Beer–Lambert 吸収が 1 ブロックで赤の 46% を落とす（バニラに無い。深い水の暗さはバニラでは床の光が水で 1 段ずつ減ることで出る＝このエンジンの光計算でも既に出ている）。
  3. 低品質（フォールバック）は水の色が約 1.3 倍明るく、α が深さで 0.66〜0.93、見る角度でさらに上がる。
  4. 水の色のバイオームブレンドが無く、列ごとの値だった（バイオーム境界で色が段になる）。
- **数値**（同じ入力でシェーダの式を評価、出力 sRGB、バニラとの平均差 /255）：

| 水の色 / 背後 | バニラ | 旧・高品質（厚さ 0.5 / 3） | 旧・低品質 | 新（両モード） |
|---|---|---|---|---|
| 海 #3F76E4 / 砂 | #5f76a1 | #8995b2（30）/ #4e6eae（13） | #6780ab（9） | #5f76a1（0） |
| 海 / 土 | #415483 | #494e5f（17）/ #36567b（7） | #465c8a（7） | 0 |
| 海 / 暗い床 | #264176 | #1e354c（21）/ #2c5172（9） | #2a477c（6） | 0 |
| 湿地 #617B64 / 砂 | #707863 | #969876（29）/ #637159（10） | #79826c（10） | 0 |
| 湿地 / 土 | #515744 | #54503b（6）/ #4d5948（4） | #595f4b（8） | 0 |
| 湿地 / 暗い床 | #374337 | #2d362d（11）/ #445446（15） | #3d4a3d（6） | 0 |

  旧・高品質は浅い所ほど白っぽい灰青にずれていた（砂の上で 30/255）。
- **修正**：水の基本色をバニラの式にした（`layer = sRGB→線形(177/255 × 水の色) × 光 × 面陰影`、高品質は屈折した背景と sRGB 空間で α=180/255 の合成、低品質は α=180/255 の GPU 合成）。吸収・散乱の項と深さ依存の α・暗化を削除。裏面も同じ式。水の色は `blendedWaterColors`（`src/world/waterColor.ts`）で 5×5 の整数平均にしてワーカーから渡す。**残したバニラ外の効果**：波による屈折のゆらぎ、フレネル反射（F0=0.02 なので正面ではほぼ 0）、太陽のきらめき、岸の泡、流れの筋。
- `environment.ts` の変更箇所：水シェーダ冒頭コメント（604–607 行）、`s2l` / `l2s` 追加（642–643 行）、`WATER_A` と `layer`（692–697 行）、屈折モードの合成（717–723 行、旧 709–719 行）、フォールバック（728–733 行、旧 724–730 行）。
- ヘッドレス Chromium（SwiftShader）で両品質のシェーダがコンパイル・リンクされ実行可能、コンソールエラー 0 を確認（低品質 34 チャンク・高品質 25 チャンク表示、プログラム 18 / 21 個すべて runnable）。**実機での見え方の確認はオーナー側でお願いしたい**（SwiftShader の深度テクスチャは実機と同じではないため、屈折・泡の見た目は断言しない）。

## 追加・変更したファイル

- 新規：`src/render/entityVariantGen.ts`、`scripts/cloud-pattern-check.ts`、`scripts/swamp-grass-check.ts`、`scripts/grass-side-overlay-check.ts`、`scripts/mob-variant-texture-check.ts`、`scripts/chunk-border-solid-check.ts`
- 変更：`src/render/environment.ts`（雲・水。箇所は上記）、`src/render/vanillaTextures.ts`、`src/world/biomeColors.ts`、`src/world/mesher.ts`、`src/world/terrain.ts`（`fillSolidBorder` 追加、`chunkTints` 呼び出し 1 行）、`src/world/chunk.worker.ts`、`src/world/waterColor.ts`、`src/textures/atlas.ts`（`tilesFor` の草ブロックに 2 タイル追加）、`scripts/bench-chunk-pipeline.ts`（境界埋めの on/off）、`docs/world-generation.sha256`（`terrain.ts` 行）
- 変更していない：`src/render/enderDragonModel.ts`、`src/render/enderDragonTextures.ts`、ワールド生成の各ステップ

## 検証スクリプトの使い方（client.jar は同梱しない）

```sh
# バニラの参照（計測用、展開先は任意）
curl -O https://piston-data.mojang.com/v1/objects/30c73b1c5da787909b2f73340419fdf13b9def88/client.jar
unzip -q client.jar 'assets/minecraft/textures/*' -d mc
npx tsx scripts/cloud-pattern-check.ts mc/assets/minecraft/textures/environment/clouds.png
npx tsx scripts/mob-variant-texture-check.ts mc/assets/minecraft/textures/entity
npx tsx scripts/swamp-grass-check.ts > pts.txt          # → Java プローブ（BIOME_INFO_NOISE を実クラスで評価）に通す
npx tsx scripts/swamp-grass-check.ts vanilla-values.txt
npx tsx scripts/grass-side-overlay-check.ts
npx tsx scripts/chunk-border-solid-check.ts -2 -2 3 worker     # DIM=nether も可。mode: worker | fluid | air
```

## 未完了として残すもの

- モブ変種：茶ラマ、ウサギのソルト・白ぶち、雪ギツネ、黄青のオウム、シアン・青のウーパールーパー（模様が別物で色変換では作れない）。シュルカーの色（描画経路が無い）、熱帯魚の模様、村人のバイオーム服・職業（重ね描きレイヤー）。
- チャンク境界：光は境界 1 ブロック先までしか参照しない。2 つ離れたチャンクの装飾が境界に届くケースは未対応。
- 雲は統計的にバニラに近いパターンであって、`clouds.png` と同じ画像ではない（画像は同梱しない方針のまま）。
- 水：実機での見た目の最終確認（屈折のゆらぎ・泡の強さ）。
