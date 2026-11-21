# 統合タスク報告（hard problems #4 ＋ 全スイート判定）— 2026-11-21

対象: Minecraft Java 1.21.1 クローン（ブラウザ版 TypeScript）。指示書 `TASK-combined.md` の Part A・B・C。

## 0. 最初に確認してほしい点

- **Part C の `src/world` は変更していない。** 集約ハッシュは round 46 ベースのまま `d105d979…bbdc`。
- **Part C のベースは `base-round46-20261121.zip`。**
  - 指示（`base-round46*.zip` があればそれを使う）に従った。
  - フォルダには `base-round47-20261121.zip`（480 エントリ、SHA-256 `f58a15c6…6eb86d`）も置かれていたが、指示の対象名ではないので使っていない。必要なら round 47 で再実行する。
- **Part A/B のスポットアンカーは変わっていない。** 最終ツリーで Overworld 8,219,576 / `074db499…`、Nether 389,038 / `fd8e8639…`。
  - Part A のルール修正 2 件は、たまたまこのスポットの出力を変えなかった（下記 A-5）。
- **Part A の主な成果は、順序の近似の置き換えではない。** 本家の順序を実測して再生する方法で、残差の大部分の原因を特定し直した。
  - 原因は、順序と無関係な**ルールのバグ 2 件**（ガウス乱数のキャッシュ持ち越し、`VegetationPatchFeature.placeGround`）だった。2 件とも一般則で修正した。
  - 順序の規則は、実測と比較の結果、既存の「スポーン周りは距離順、それ以外は x 優先」・連鎖深さ 4 のまま残した。理由は A-4 の比較（有界で厳密な逐次順序はどれも悪化、深さを増やすと改善するが遅くなる）。
- **Part B の速度回復は小さい。** #3 の遅延を大部分取り戻すという目標は**達成していない**（B 節の実測と理由を参照）。出力の同一性は証明済み。
- サブエージェントの使い分け:
  - Part C の個別調査は Sonnet サブエージェント 1 体に任せた（Opus 不使用、エフォート最大は不使用）。
  - 結果は私が差分を読み、静かなマシンで全スイートを再実行して検証した（C 節）。
  - Part A/B は私が直接行った。

## 計測環境

- マシン: 4 コア、メモリ 15 GB、Linux 6.18、Node v22.23.5、OpenJDK 21.0.13。
- 本家: 公式 `server-1.21.1.jar`（SHA-1 `59353fb4…dc05c`、Mojang から取得して照合）。
  - マッピングの照合結果: `client-1.21.1-mappings.txt` は SHA-1 `2244b6f0…6de77992` で一致。`server-1.21.1-mappings.txt` は SHA-1 `03f89854…f570` で、Mojang の version JSON の値と一致。
  - SpecialSource で名前を解決し、Vineflower 1.10.1 で逆コンパイルした。
- ベース zip の SHA-256 は 3 つとも照合済み（指示書の値と一致）:

| zip | エントリ数 | SHA-256 |
|---|---|---|
| base-hardprobs3 | 489 | `cf70b6ef…792e` |
| base-round45 | 450 | `ed5008f4…2d61` |
| base-round46 | 480 | `83358e25dd9c8436ab7a5d4b62a70068952c8f539035da4757d16ba24070095d` |

---

## Part A — 装飾のチャンク間順序（ベース: base-hardprobs3）

### A-1. 本家の実際の意味論（逆コンパイルと実測）

**逆コンパイル**（公式マッピングで名前を解決）でわかったこと:

- `ChunkPyramid.GENERATION_PYRAMID`: FEATURES の段は CARVERS を半径 1 で要求し、`blockStateWriteRadius(1)`。
  - したがって装飾は 3×3 チャンク内を読み書きする。
  - 距離 2 以内のチャンクどうしで書き込み範囲が重なる。
- `ChunkStatusTasks.generateFeatures` → `ChunkGenerator.applyBiomeDecoration`:
  - 1 チャンク分の全段（構造物 → 地物）を、1 回の呼び出しでまとめて処理する。
  - その呼び出しの中で `new WorldgenRandom(...)` を 1 個作る。
- `ChunkMap.runGenerationTask`: タスクを単一の `ProcessorMailbox("worldgen")` に投入する。
- `ChunkGenerationTask.scheduleLayer`: 層ごとに x 外側・z 内側で走査し、FEATURES はタスク内で同期実行する。

**実測**: 本家サーバーに Java エージェントを入れ、`generateFeatures` の入口と出口を記録した（ツール `scripts/parity/hardprobs4/orderlog-agent`）。

- 装飾は**常に 1 チャンクずつ逐次**に行われる。同時実行数の最大は 1（ワーカースレッドは 3 本）。
- 順序はスポーン周辺（9×9）が先で、その後 forceload 範囲を**x 優先の列順**で処理する。タスクの 3×3 走査が混ざる。
- 実行ごとの順序の違いは小さい。L_s9a と L_s9b で、距離 2 以内のチャンク対の前後関係が 4,955 / 5,166 = 95.9% 一致した。それでも 2 つのワールドは 325,161 ブロック違う。
  - 木が隣の木で失敗すると、そのチャンクの乱数の消費が変わり、後続の配置が連鎖的にずれるため。
- 近傍の位置ごとに「先に装飾される確率」を集計した結果（3 回の記録）:

| 位置 | 確率 |
|---|---|
| 西 | 0.78〜0.89 |
| 北 | 0.80〜0.89 |
| 南 | 0.16〜0.28 |
| 北東 | 0.27〜0.40 |

→ 支配的な関係は x 優先（同じ x では z 昇順）で、クローンの `decoratedBefore` と同じ向き。

### A-2. 「近似」が残差の原因かを直接検証した（本家の順序をクローンで再生）

**再生の方法**:

- 記録した本家の順序をクローンでそのまま再生する。
- 各チャンクは、距離 2 以内で先に装飾されたチャンクの書き込みをすべて見る（厳密な逐次意味論）。
- 実装は `Terrain.SEQ_RANK` と `gen.mts` の `DECO_SEQ_FILE`。

**結果**:

- seed 99999999 スポット:
  - 再生と同じ回の本家との差は 118,038 と 48,293。ベースのクローンは 383,522。
  - 他の回の本家との比較では、1 個抜きの安定差が 31,515〜37,199。本家どうしの範囲 16,761〜44,668 に**入る**。
  - → このスポットとマングローブの残差の大部分は**順序そのもの**。
- 再生でも残る差を調べた。2 つの再生どうしが一致し、2 つの本家どうしも一致し、それでも両者が違う位置を数えた（`consist.mjs`）。
  - 洞窟領域は 11,590 か所で一貫していた。→ **順序では説明できないルールの差**がある。
  - ここから下の 2 件のバグを特定した（A-3）。

### A-3. 見つかったルールのバグ 2 件（一般則で修正）

1. **`WorldgenRandom` のガウス乱数キャッシュ**（`src/world/vanillaDecoration.ts`、`decorateChunk`）
   - 本家の挙動:
     - `WorldgenRandom extends LegacyRandomSource` は `setSeed` を上書きしており、中のソース（Xoroshiro）だけを再シードする。
     - `LegacyRandomSource.setSeed` にある `gaussianSource.reset()` は呼ばれない。
     - そのため Marsaglia 法の 2 個目のガウス値が、同じチャンクの装飾の中で次の構造物・地物へ**持ち越される**。キャッシュが消えるのは、チャンクごとに `new WorldgenRandom` が作られるときだけ。
   - クローンは地物と構造物の再シードのたびに `clearGaussian(r)` を呼んでいた。この 2 か所を削除した。
   - 特定の手順:
     1. 単独の地物では差 0（large_dripstone 0、dripstone_cluster 5、pointed_dripstone 0）。
     2. 2 種の組み合わせでは、cluster＋pointed だけが差を出した（チャンクあたり 100〜323）。
     3. 本家エージェントで `Feature.place` と `EnvironmentScanPlacement` の呼び出しを記録した。
     4. チャンク (4,-44) の pointed_dripstone の最初の起点から、乱数列が食い違っていた。
     5. 本家のクラスで同じ計算をすると、索引 3 のままではクローンと同じ列になった。本家は直前の cluster が残したガウス値を使っていた。
   - 効果:
     - 鍾乳石 3 地物のデータパックで再生した場合、dripstone_block が 4.95% → **0.01%**、pointed_dripstone が 8.15% → **0.04%**（同じ回の本家との不一致率）。
     - cluster＋pointed の組は差 3 になった（単独の cluster と同じ）。
2. **`VegetationPatchFeature.placeGround`**（同ファイル、`vegetationPatchGround`）
   - 本家の挙動: そのセルがすでに地面ブロック（`groundState.is(block)`）なら、置き換えず、**進みもしない**。進むのは置き換えたときだけ。
   - クローンは毎回 1 段進めていたため、苔のパッチが重なると 1 段深く苔を置いていた。比較もブロック単位（状態を無視）に合わせた。
   - 特定: 繁茂した洞窟の地物 8 種だけのデータパックと、それ以外の 225 種のデータパックに分けた。
     - 補集合は差 1,440（ほぼ全部が流体ティック）。
     - 繁茂側は 2,302（stone→moss_block 1,428、stone→clay 266）。
   - 効果: 繁茂側の差 2,302 → **575**（うち 493 は水の流れ）。
- 修正後の洞窟領域の再生:
  - 同じ回の本家との差は 18,314 → 10,031（うち水・溶岩の流れ 約 3,500）。
  - 一貫したルール差は 11,590 → 5,249。残りは苔と洞窟のつた。繁茂した洞窟とほかの地物の相互作用で、未特定。

### A-4. 順序の規則の比較（クローンの「一般則」として何を使うか）

8 回生成した本家との比較。指標の意味:

- 「安定」= 8 個の本家が一致し、クローンだけが違う位置の数。
- 「LOO」= 1 個抜きの安定差。クローン版の範囲と、本家どうしの範囲を並べる。

| 方式 | s9: 総差が床内 | s9: 安定差 | 洞窟: dripstone_block | 洞窟: pointed | cherry: 安定差 | 洞窟: 呼び出し数 / 時間 |
|---|---|---|---|---|---|---|
| ベース（深さ 4、修正なし） | 6/8 | 65,455 | 5.0–5.8% | 8.0–9.2% | 4,882 | 2,016 / 21–22 s |
| **採用: 深さ 4 ＋ルール修正 2 件**（＝最終） | 6/8 | 64,434 | 1.1–1.8% | 0.6–1.8% | 2,705 | 2,016 / 同じ |
| 修正＋深さ 6（深い生物群系のみ） | 7/8 | 62,234 | 0.5–1.2% | 0.6–1.8% | — | 3,177 / 約 31 s |
| 修正＋深さ 8 | 7/8 | 56,953 | 0.1–0.8% | 0.3–1.5% | — | 4,614 / 約 42 s |
| 厳密な x 優先の逐次（領域が有限のときだけ可能。上限の参考） | 7/8 | 51,339 | 0.4–1.1% | 0.8–2.0% | 2,117 | 1 チャンク 1 回 |
| 有界の厳密逐次（4×4 タイル、2×2 位相） | 3/8 | 68,552 | 8.8–9.6% | 15.8–17.1% | 21,069 | — |
| 有界の厳密逐次（3×3 タイル、修正前） | 2/8 | 81,664 | — | — | — | — |
| 距離 2 の先行も見る（修正前） | 6/8 | 65,420 | 5.0–5.8% | 8.0–9.2% | 4,905 | 2,865 呼び出し |

床（本家どうし）の範囲:

| 指標 | 範囲 |
|---|---|
| s9 の総差 | 280,921〜411,195 |
| s9 の LOO | 16,761〜44,668 |
| 洞窟 dripstone_block | 0.0〜1.3% |
| 洞窟 pointed | 0.0〜1.9% |
| cherry の LOO | 303〜6,806 |

結論:

- **有界な範囲で厳密に逐次化する方式（タイル）は、どれもはっきり悪化した。**
  - 理由: 依存の連鎖を有界にするには、タイルの境界で x 優先の関係を反転させるしかない。本家の支配的な関係（A-1）に逆らう。
- **無界の厳密な x 優先は、無限の世界では計算できない。**
  - チャンク (x,z) が (x,z−1)、(x,z−2)… に際限なく依存する。
  - 有界で一貫した順序では、1 チャンクだけを生成するときの依存範囲が約 108 回の装飾と約 200 個の基礎チャンクになる（`cone.py` で算出）。
- 既存の段数方式は、この厳密な x 優先を有限の深さで打ち切ったものとして最も忠実だった。深さを増やすと単調に厳密版へ近づく。
- 深さ 6 では洞窟の 2 種が床に入るが、生成が約 30〜40% 遅くなり、Part B（速度回復）と真っ向から衝突する。**深さは 4 のままにした**。
  - 深さを上げる選択肢は、上の表の数値つきで所有者の判断に委ねる。
  - `Terrain.DEEP_LEVEL` 相当の切り替えは、実験ツリーでのみ使った。

### A-5. 4 領域の before / after（本家 8 回、最終ツリー＝Part A 後と出力同一）

順序の床は本家 8 回の全 28 ペアから取った。最初の regen 6 回の範囲も同じ傾向。

| 領域 | 指標 | before（hardprobs3） | after（最終） | 床（本家どうし） | 判定 |
|---|---|---|---|---|---|
| 鍾乳洞（849281、-3..12 × -49..-34） | dripstone_block | 5.0–5.8% | **1.1–1.8%** | 0.0–1.3% | 床の上端をわずかに超える（深さ 6 なら床内） |
| | pointed_dripstone | 8.0–9.2% | **0.6–1.8%** | 0.0–1.9% | **床内** |
| | 総差（各 regen と） | 37,670–44,230 | 34,152–40,506 | 6,964–31,825 | 床外（下記） |
| | 安定差（8 個一致） | 19,658 | 16,526 | LOO 1〜5,331 | 床外 |
| cherry（849281、104..119 × -36..-21、sculk 系を除外） | 総差 | 9,360–18,323 | 6,820–15,759 | 3,654–21,841 | **8/8 床内** |
| | 安定差 | 4,882 | **2,705** | LOO 303〜6,806 | **床内**（LOO 2,705〜3,259） |
| | dripstone_block | 2.5–5.9% | 1.3–5.0% | 0.1–8.2% | 床内 |
| | pointed_dripstone | 5.4–11.0% | 3.4–9.4% | 0.1–11.6% | 床内 |
| seed 99999999 スポット（-8..7） | 安定差（8 個一致） | 65,455 | 64,434 | LOO 16,761〜44,668 | 床外（LOO 66,897〜79,735） |
| | dripstone_block | 2.0–5.0% | 1.1–4.1% | 0.1–5.5% | 床内 |
| | pointed_dripstone | 4.2–8.9% | 2.7–7.6% | 0.1–9.4% | 床内 |
| マングローブ（同じスポットの全地物） | 総差（各 regen と） | 377,994–417,329 | 376,855–416,299 | 280,921–411,195 | 6/8 床内（#3 は 1/6） |
| | mangrove_leaves / mangrove_log / mangrove_roots | 40.4–45.8% / 55.2–62.8% / 51.2–57.8% | 同じ（修正の影響なし） | 28.6–44.7% / 39.5–61.2% / 36.1–57.4% | 範囲は重なるが、上端がわずかに床を超える |

**床外の 2 項目の判定**:

1. **seed 99999999 の安定差**: 本家の順序を再生すると床内に入る（A-2: LOO 31,515〜37,199 ⊂ 16,761〜44,668）。
   - したがって残差は本家の非決定的な順序を、決定的な 1 つの順序で代表させていることによる。順序非決定性として判定する（証拠は再生の数値と、順序の一致率 95.9%）。
   - 規則ではなく固定順序の選び方の問題で、領域の形（forceload の矩形）に依存する本家順序を一般則として再現することはできない。
2. **鍾乳洞の総差と安定差**: 本家の順序を再生しても、同じ回の本家と 10,031 違う。うち約 3,500 は流体ティック（生成後の稼働中の流れ。既存の判定どおり生成差ではない）、5,249 は一貫したルール差。
   - 内訳は繁茂した洞窟の苔とつた（A-3 末尾）。**未解決**として報告する。
   - この領域の本家どうしの床が非常に小さい（0〜1.3%）のは、forceload の順序がこの領域ではほぼ決定的なため（記録 2 回で列順がほぼ同じ）。

### A-6. 変更ファイル（Part A）

- `src/world/vanillaDecoration.ts`
  - `decorateChunk` の `clearGaussian` 呼び出しを 2 か所削除し、本家の根拠をコメントに書いた。呼び出し元がなくなった `clearGaussian` 関数も削除した（tsc の未使用エラーを出さないため）。
  - `vegetationPatchGround` を `placeGround` の意味論に合わせた。
- `src/world/terrain.ts`
  - 計測用の再生フック `Terrain.SEQ_RANK` を追加した。既定は未設定で、出力は変わらない。
- `docs/world-generation.sha256`: 上の 2 ファイルの行を更新した。
- `scripts/parity/hardprobs4/`: 計測ツールと本家の順序記録エージェント（README 参照）。

---

## Part B — 装飾パスの速度（出力不変）

### B-1. プロファイル（洞窟領域、最終と同じ出力）

- 装飾の呼び出しは 2,016 回（L0 540 / L1 479 / L2 403 / L3 324 / L4 270）で、基礎地形は約 8.4 s。
- 地物ごとの上位:

| 地物 | 時間 | 備考 |
|---|---|---|
| ore_dirt ＋ ore_gravel | 約 6 s | 最初に読み書きする地物なので、領域のコピーオンライトも含む |
| monster_room ＋ monster_room_deep | 約 2.0〜2.5 s | |
| pointed_dripstone | 約 1.4 s | |
| sculk 系 | 約 1.2 s | 初回の生物群系判定 |

### B-2. 試したことと結果

| 案 | 出力 | 効果 | 採否 |
|---|---|---|---|
| 先行の書き込みを自分の 3×3 に限って合成し、段どうしで同じなら再利用 | 同一 | 該当 0 件（鍾乳洞では重なり部分も毎段変わる） | 不採用 |
| 収束判定の事前計算（L−2）の省略 | 同一 | 呼び出し数 2,016 のまま（下位の段は連鎖でどのみち必要） | 不採用 |
| quart 生物群系キャッシュの拡大（16K → 128K） | 同一 | `searchFlat` の時間が不変（強制ミスが大半） | 不採用 |
| **monster_room の判定順の変更** | 同一 | 約 3%（洞窟） | **採用** |

- monster_room の変更内容:
  - 壁の輪の開口を先に数える。0 個または 6 個以上なら、その場で false を返す。
  - 本家の判定は副作用も乱数消費もなく、失敗はすべて false なので、順序を変えても結果は同じ。
- 大きく効く案（未実装）: 段ごとの再装飾のうち、読み取り位置に段どうしの差分が当たらない地物の結果を再利用する方法（読み取り集合の追跡）。
  - 読み取り経路が `get` / `getFast` / `getCell` / `height` / 地面層ヘルパー / セクション直接アクセスと多い。今回の時間内では、正しさを保証できる形で入れられなかった。

### B-3. タイミング（同じハーネス `scripts/parity/hardprobs4/gen.mts`、単一プロセス、静かなマシン、各 2 回）

**計測条件**:

- 4 コア、load average 約 1.0〜1.4。ほかの計算は止めた（本家サーバーも停止）。
- Node v22.23.5、tsx。
- 値は `t.generate()` の合計時間（ms）。領域の定義は #3 と同じ:

| 名前 | 内容 |
|---|---|
| cave | 849281、-3..12 × -49..-34 |
| s9 | 99999999、-8..7 × -8..7 |
| mangrove trees-only | s9 と同じ範囲、`DECO_ONLY=trees_mangrove` |
| spot | 849281、-8..7 × -8..7 |

**結果**（単位 秒。左右の数値は 1 回目 / 2 回目）:

| ツリー | cave | s9 | mangrove trees-only | 849281 spot | 装飾呼び出し（cave / s9 / mangrove） |
|---|---|---|---|---|---|
| ベース hardprobs3 | 20.4 / 21.4 | 29.6 / 30.2 | 16.3 / 16.3 | 10.8 / 10.6 | 2,016 / 2,159 / 1,866 |
| Part A 後 | 20.9 / 20.5 | 30.6 / 29.9 | 16.5 / 16.6 | 10.9 / 10.6 | 同じ |
| **Part A＋B（最終）** | 21.1 / 20.6 | 29.8 / 29.7 | 16.9 / 16.4 | 10.8 / 11.0 | 同じ |
| （参考）#3 前の設定の模擬 | 22.4 / 22.0 | 23.1 / 22.6 | 13.2 / 13.1 | 11.8 / 12.8 | 1,891 / 1,322 / 1,140 |

「#3 前の設定の模擬」は、深さ 4 の対象から dripstone_caves を外し、mangrove_swamp を深さ 2 にしたもの。#3 以前の正確なツリーは手元にないため模擬であり、出力も異なる。

**読み取り**:

- このマシンでの #3 の遅延は、s9 で約 +7 s（23 → 30 s）、マングローブの木で約 +3.4 s（13 → 16.5 s）。cave はほぼ差がない。
  - cave は以前から lush_caves で深さ 4 だった。
- **Part B の最終ツリーは、この遅延をほとんど取り戻していない**（差は計測のばらつき ±0.5 s の範囲）。
- 原因の内訳（s9）:
  - 遅延の本体は、マングローブのチャンクが 5 段ぶん（L0〜L4）再装飾されること。呼び出しは 1,322 → 2,159。
  - 1 回あたりの最大の項目は `trees_mangrove`（6.4 s／30 s）。中身は乱数（`nextInt` 1.6 s）と装飾子のリスト処理（`decoratorList` 0.6 s）で、出力を変えずに削れる余地は数 % にとどまる。
- 出力を変えずに大きく回復するには、段ごとの差分に当たらない地物を再利用する必要がある（B-2 末尾）。今回は正しさを保証できる形で入れられなかったため、**未達として報告する**。

### B-4. 出力同一性の証明（Part A 後のツリー対 最終ツリー）

| 項目 | Part A 後 | 最終（A＋B） |
|---|---|---|
| cave 生ハッシュ（`t.generate().data` 全チャンクの sha256） | `8c8ac9b7…bd682` | 同一 |
| s9 | `ece8b129…4d28d` | 同一 |
| cherry | `1a9e9933…409f9` | 同一 |
| mangrove trees-only | `c4b91dc4…d166c` | 同一 |
| 849281 スポット（＝アンカー） | 8,219,576 / `074db499…2ed0` | 同一 |
| ネザー アンカー | 389,038 / `fd8e8639…6aa86` | 同一 |

- 生ハッシュがすべて同一なので、領域の差・ブロック種ごとの率・安定差の集合も同一（A-5 の after 列は、このツリーと同じ出力のダンプで計算した。ハッシュで照合済み）。
- 最終ツリーで `DECO_SEQ_FILE` による再生も再現した。D_cave1 の再生で dripstone_block 0.01%、pointed_dripstone 0.04%（A-3 と同じ）。

---

## Part C — 全スイート判定（ベース: base-round46）

### C-1. 実行方法と環境の事実

- `scripts/test-*.{ts,mjs}` の 93 スイートを、毎回 zip から新しく展開したツリーで実行した。実行は `node_modules/.bin/tsx scripts/test-x.ts`。
  - ランナーは私のもの（`tools/runsuites.mjs` 相当）で、各スイートに上限 600〜900 s を設けた。
- **環境の事実**: 同梱の `scripts/esbuild-offline-loader.mjs`（`run-all-tests.mjs` が使う）は `esbuild` をスタブ化する。この環境では tsx 自身が本物の esbuild を読むため、**全スイートが 0.2 秒で SyntaxError になる**。
  - この環境には esbuild が入っているので、素の tsx で実行した。
  - 指示書にある「tsx worker-inline SyntaxError」はこれとは別件で、Vite の `?worker&inline` import が原因（C-3 の D）。
- ベースは round 46（0 節）。round 45 の基準値（tsc 0、アンカーは指示書の値）は round 46 で再計測した:

| 項目 | round 46 の値 |
|---|---|
| `tsc --noEmit` | 0 エラー |
| `src/world` 集約 | `d105d979807217a917eeea6db123b5137e146a6a55c23ccc01f9fc024ba9bbdc` |

  - round 45 の集約は `584e36fc…`（照合済み）。
  - round 46 は round 45 から `src/world` の 4 ファイル（terrain.ts、chunk.worker.ts、deepslate/math/Util.ts、NoiseChunkGenerator.ts）が変わっている。

### C-2. 実行結果（per-suite の前後）

| 実行 | 条件 | 結果 |
|---|---|---|
| 1 回目（前） | round 46 そのまま、2 並列、高負荷（本家サーバー 2 台と同時、load 8 以上） | **87 PASS / 6 FAIL / 0 TIMEOUT** |
| 静かな再実行（前、失敗 6 スイートのみ） | round 46 そのまま、1 並列、load 約 1.2 | 4 FAIL / 2 PASS（test-combat と test-behaviors は今回 PASS＝不安定） |
| 最終（後） | 修正済みツリーを新しく展開、1 並列、load 約 1.0〜1.4 | **92 PASS / 1 FAIL / 0 TIMEOUT** |

- 指示書の「85 PASS / 7 FAIL / 1 TIMEOUT」（round 45 の統合実行）は、round 46 では再現しなかった。私の実行ではタイムアウトは 0。
- test-save-load-soak の Part 2 は 59〜127 s で完走した（上限 600 s）。
- 1 回目に PASS し、最終でも PASS したスイート（87 本）は、一覧を `ledger/`（成果物と同じフォルダの PARTC-LEDGER.md）に載せている。

### C-3. 失敗台帳（失敗した全スイート）

| スイート | 前 | 失敗したアサーション | 分類と根拠 | 処置 | 後 |
|---|---|---|---|---|---|
| test-combat | FAIL（高負荷）/ PASS（静か） | `6 TNT chain: … 10‥29 ticks later` と `6 chain timing is identical at dt=1/30,1/60,1/144` | **(a)＋(b)**。下の A | `src/systems/simulation.ts` の PrimedTnt を 20 TPS 固定ステップにした。テストは乱数を固定し、40 方向で検証するようにした | PASS 57/57（3 回連続、静か） |
| test-behaviors | FAIL（51.4 ms）/ PASS | `periodic populateStructures … never freeze`（最悪値 < 50 ms） | **(c) 負荷依存**。連続 4 回 PASS。最悪値は 5.0〜23.0 ms、51.4 ms は load 8 以上での外れ値 | 変更なし | PASS 14/14 |
| test-java121-audit | FAIL | `all worldgen files match docs/world-generation.sha256` | **(b) 台帳の古さ**。下の C | 台帳の 1 行を更新 | PASS 31/31 |
| test-visual-effects | FAIL | `world-generation unchanged: src/world/struct/vanillaJigsaw.ts` | **(b)** 同じ台帳を読むだけ | 同上 | PASS 261/261 |
| test-wolf-leftovers | FAIL ×4 | B6 jukebox / B7 盾の旗 / D13 bundle / A2b チェスト付きボート。4 件とも `SyntaxError: … chunk.worker?worker&inline … 'default'` | **(b) テストの実行環境**。下の D | テストが `?worker` のスタブフックを自分で登録するようにした | **PASS 24/24（4 件とも実行され PASS）** |
| test-save-load-soak | FAIL ×2 | `avg tick < 5ms`（8.79 静か / 10.2 高負荷）、`p95 < 10ms`（17.5 / 18.4） | **(a)＋(b)＋(c)**。下の E | `src/entities/behaviors.ts` の寝床探索を間引いた。テストで初回 tick を別集計にした | avg **4.00 ms PASS**、p95 **10.31 ms FAIL**（(c) として判定、下の E） |

**A. TNT（test-combat）**

- 本家との照合（逆コンパイル）:
  - `TntBlock.wasExploded`: fuse = `nextInt(fuse/4) + fuse/8`（80 → 10〜29 tick）。実装と一致。
  - `PrimedTnt` のコンストラクタは `random.nextDouble()*2π` の向きで跳ねる。実装も `Math.random` で同じ。そのため旧テストは実行ごとに向きが変わる非決定的なもので、静かな実行では PASS、高負荷では FAIL になった。
- 実装バグ:
  - PrimedTnt を毎フレーム `dt*20` で連続積分しており、抗力 0.98 と地面摩擦 0.7 も「1 フレーム 1 回」掛けていた。
  - そのため爆発位置（最初の爆発の穴に落ちる高さ）がフレームレートで変わり、3 個目の TNT に連鎖が届くかが dt で変わった。
  - 本家の PrimedTnt は Entity として 20 TPS で tick する。
- 修正: 0.05 s 固定ステップ（アキュムレータ）にした。爆発で生まれた TNT は次の tick から動く（本家の `addFreshEntity` と同じ）。
- 期待値の変更（old → new）:
  - old: `Math.random` を固定せず、3 つの dt を 1 回ずつ走らせる。
  - new: seed を固定（実行ごとに元に戻す）して同じ向きで 3 つの dt を走らせ、さらに 40 方向で、爆発の回数と時刻が dt に依存しないことを確認する。
  - 期待する仕様（10〜29 tick、dt に依存しない）は変えていない。
  - 修正前のコードでは、新しいアサーションが seed 7 / 24 / 31 で失敗する。

**C. 台帳（test-java121-audit / test-visual-effects）**

- 21 行中 1 行だけが不一致だった:
  - 対象: `src/world/struct/vanillaJigsaw.ts`
  - 台帳 `bccfe0e5…7136` → 実ファイル `fdf74314…7f5a`
  - round 45 の台帳も同じく古かった。
- ファイルの差分は、新しい export 関数 `jigsawStartBiomeSamplePos`（78 行）の追加だけ。台帳の更新漏れ。
- **`src/world` は変更せず**、台帳の行だけを更新した。

**D. test-wolf-leftovers**

- テストのコメントは `--import ./scripts/soak-worker-register.mjs` を付けた実行を前提にしていた。
- `loadEngine` が Engine を import する直前に、既存の `scripts/soak-worker-hook.mjs` を `register` するようにした。アサーションは変えていない。
- 実行時の判定:
  - B6（jukebox の信号 15、曲の長さ＋1 s で 0）: PASS
  - B7（ShieldDecorationRecipe、レシピ本と crafter の両方）: PASS
  - D13 bundle（重さ 64、カーソル上の bundle を右クリックすると最新のスタックを取り出す、ステーション／コンテナのスロットも同様）: PASS
  - A2b（チェスト付きボートのインベントリ 27 スロット）: PASS
- **D13 は実装済みだった**（`src/systems/vanillaPlus.ts` の `bundleInsert` / `bundleRemoveOne` と、`engine.ts` のクリック処理）。新規の実装はしていない。

**E. test-save-load-soak**

- 疑われていた 3 項目は、round 46 では **PASS** する。理由を確認した:
  1. 天気: 本家 `TimeArgument` の単位表は d=24000 / s=20 / t=1 / 単位なし=1（tick）。`/weather thunder 45s` は 900 tick。
     - 実装も tick として解釈し、`WeatherCycle` の秒数フィールドは 900/20 = 45。
     - テストの `weatherTimer === 45` は秒フィールドで、既定値 25 とは違う値。storm / raining / thundering も同時に確認しており、空虚な検査ではない。
     - round 45 と round 46 でテストは同一なので、45 → 45/20 の換算を含む修正は不要だった（実装側が tick 単位で正しい）。
  2. スコアボード: `@s` は `resolveSelectorNames` で 'Steve' になる（本家と同じ）。期待値は正しい。
  3. チーム: 同上。
  - 3 件とも変更なし。
- Part 2（12,000 tick）は 59〜127 s で完走した。タイムアウトではない。
- 最大 20.7 s の tick は **tick 0**（スポーン周辺の地形生成。静かなときは 8.7 s）。
  - 旧テストはこれを平均と p95 に含めていた。
  - 期待値の変更: old は全 12,000 tick で集計、new は初回 tick を別に表示して除外。しきい値（avg 5 ms、p95 10 ms）は変えていない。
  - 根拠: 初回 tick は 1 回だけの読み込みコストで、定常 tick の予算（本家 50 ms/tick）の指標ではない。
- 実装の性能問題 (a):
  - CPU プロファイルで、`sleepTick → scanBeds`（41×41×9 の全走査）が約 45 s／112 s を占めていた。寝床のない村人が夜間に毎 tick 再走査していた。
  - 本家 `AcquirePoi` は 20 + nextInt(20) tick ごとにしか探索しない。探索に失敗したら id 由来のゆらぎを付けて 1〜2 s 待つようにした。
- 結果:

| 条件 | avg（ms） | p95（ms） |
|---|---|---|
| 前（静か、初回 tick 込み） | 8.79 | 17.5 |
| 後（静か） | **4.00**（PASS） | **10.31**（FAIL） |
| 後（load 約 4） | 4.12 | 10.68 |
| 後（load 約 8） | 4.11 | 10.70 |

- **p95 の判定は (c) とした**:
  - p95 は負荷でほとんど動かない（10.31〜10.70）ので、マシンの揺れではない。
  - プロファイル上、残りの主な時間は、モブが歩いた先のチャンク生成（`populateStructures` / `decorateChunk` / `generateChunk`）。ヘッドレス実行では tick と同じスレッドで同期生成される。実際のゲームではワーカー（`chunk.worker`）で生成される。
  - しきい値は変えず、実装もこれ以上は変えていない。`src/world` は変更不可で、変える根拠となる失敗もない。
  - **未達として記録する**。

### C-4. テストの変更一覧（old → new と本家の根拠）

1. `scripts/test-combat.ts`: 上の A（乱数の固定と 40 方向の検証を追加）。根拠は `PrimedTnt`（コンストラクタの向き、Entity の 20 TPS tick）と `TntBlock.wasExploded`。
2. `scripts/test-save-load-soak.ts`: 上の E（初回 tick を別集計）。しきい値は変更なし。
3. `scripts/test-wolf-leftovers.ts`: ハーネスだけを変更（`?worker` フックの自己登録）。期待値の変更はない。
4. `docs/world-generation.sha256`: `vanillaJigsaw.ts` の行（上の C）。

### C-5. 変更ファイル（Part C）

- `src/systems/simulation.ts`
- `src/entities/behaviors.ts`
- `scripts/test-combat.ts`
- `scripts/test-save-load-soak.ts`
- `scripts/test-wolf-leftovers.ts`
- `docs/world-generation.sha256`

`src/world` と、`src/render/enderDragonModel.ts` / `enderDragonTextures.ts` / `environment.ts` は触れていない。

---

## 各ツリーの最終状態

| 項目 | Part A/B（`minecraft-121-hardprobs4-20261121.zip`） | Part C（`minecraft-121-fullsuite-20261121.zip`） |
|---|---|---|
| ベース | base-hardprobs3.zip | base-round46-20261121.zip |
| `tsc --noEmit` | 既知の 2 件だけ（behaviors.ts(1244,39) TS6133、survival.ts(2082,155) TS2345） | **0 エラー** |
| 監査 | parity-strict 40/40、java121 31/31、advancements 5/5、model 312/0、living-world 19/19、render-batching 11、visual-effects 261/261（すべて PASS） | 全 93 スイート中 92 PASS（上記） |
| スポットアンカー（849281） | Overworld 8,219,576 / `074db499da837bdfc57417a5fdb33efc45e877e323bf6fa9ac361afb33532ed0`、Nether 389,038 / `fd8e8639dd8d169cb63cc5a6f48b85ced0e03ab3617149b7b21895599444aa86`（ベースと同一） | 変更なし（`src/world` 不変） |
| `src/world` 集約 | `03a6d477fa1e3c1bfb89a03ed8aab550a84a4f4143d7506096614da3eb5c0d05`（ベース `a5f7fa8e…`） | `d105d979807217a917eeea6db123b5137e146a6a55c23ccc01f9fc024ba9bbdc`（不変） |
| `docs/world-generation.sha256` の更新 | `terrain.ts` → `555848f7…`、`vanillaDecoration.ts` → `fd6ddb0c…` | `struct/vanillaJigsaw.ts` → `fdf74314…` |
| zip のエントリ数 | 502（ベース 489 ＋ `scripts/parity/hardprobs4/` の 13） | 480（ベースと同じ構成） |
| zip の SHA-256 | `8b819681b59f1185bfffba5cecc1cb30ed901f3e2ec4a92b22af7a89b4732092` | `8661e90be20d750eef01fe27e279e407cea22c608121c32727b3f76114f67673` |

`tsc` の出力（Part A/B）:

```
src/entities/behaviors.ts(1244,39): error TS6133: 'explosionDamage' is declared but its value is never read.
src/game/survival.ts(2082,155): error TS2345: Argument of type '(m: { species: string; group: { position: { distanceTo: (p: unknown) => number; }; }; }) => boolean' is not assignable to parameter of type '(value: Mob, index: number, array: Mob[]) => unknown'.
```

`tsc` の出力（Part C）: なし（終了コード 0）。

## 成果物

- `minecraft-121-hardprobs4-20261121.zip` — Part A/B の修正済みプロジェクト。
- `minecraft-121-fullsuite-20261121.zip` — Part C の修正済みプロジェクト。
- `REPORT.md` — この報告。
- `combined-src.diff` — Part A/B の `src/` と `docs/` の差分。
- `fullsuite.diff` — Part C の `src/`・`scripts/`・`docs/` の差分。
- `PARTC-LEDGER.md` — Part C の補足台帳。サブエージェントが作成し、私が静かな再実行で検証した。全スイートの PASS 一覧つき。

## 本家ワールド（計測に使った regen の一覧）

- 通常の regen 各 8 回（Status=full 256/256 を全回で確認）:
  - 鍾乳洞: cave1〜8
  - cherry: cherry1〜8
  - seed 99999999 スポット: s91〜s98
  - 生成は 1 回 58〜106 s。
- 順序記録つきの regen:
  - L_s9a / b / c、L_cave_a / b、L_cherry_a / b
- 地物を絞ったデータパックの regen:

| 名前 | 範囲 | 残した地物 |
|---|---|---|
| D_cave1〜3 | 鍾乳洞領域 | 鍾乳石 3 地物 |
| F_* | 2..9 × -46..-38 | 単独地物 |
| P_* | 同上 | 2 地物の組 |
| T_cp / T2_cp | 同上 | cluster＋pointed（地物と走査を記録） |
| LU_only / LU_comp | -1..3 × -47..-37 | 繁茂した洞窟 8 種 / 補集合 225 種 |

## 再現できなかったこと・未達

- 鍾乳洞領域の総差と安定差は床の外。
  - 本家の順序を再生しても、繁茂した洞窟まわりの一貫した差が 5,249 残る（原因未特定）。
  - dripstone_block は 1.1〜1.8% で、床（〜1.3%）をわずかに超える（深さ 6 なら床内。速度とのトレードオフは A-4）。
- seed 99999999 スポットの安定差は床の外（順序非決定性と判定。再生の証拠つき）。
- Part B の速度回復は達成していない（B-3）。
- test-save-load-soak の p95 は 10.31 ms で、しきい値 10 ms を超える（(c) と判定）。
