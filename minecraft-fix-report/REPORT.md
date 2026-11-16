# 本家との差が直らない4項目（＋2項目）の原因と直し方

対象: `minecraft-121-fixed.zip`（本家 Java Edition 1.21.1 を目標にしたワールド生成。`Terrain({ vanilla: true })` 経路）
調べた日: 2026-11-16

---

## 0. まとめ

| # | 症状 | 原因（今回見つけたもの） | 確度 | 直す難しさ |
|---|---|---|---|---|
| 1 | 鉱石の位置一致率 0.3% | **乱数の使い方が本家と違う（5か所）**、鉱脈の形のアルゴリズムが別物、チャンクの外にはみ出す分を捨てている、数値の誤り4件 | 高（下の検証つき） | 中（参照実装を同梱） |
| 2 | 凍った海の +2 | 本家の「氷山を少し溶かす（−2）」処理が丸ごと抜けている。ほかにも穴・雪・下端の深さが本家と違う | 高 | 小 |
| 3 | 要塞の深さ（-160,46 だけ 27 低い） | 本家の深さは「迷路を全部作り終えたあとの外枠の高さ ＋ 乱数1回」で決まる。ハッシュでは原理的に再現できない。迷路生成を本家の乱数で移植するしかない | 高 | 大 |
| 4 | チャンク生成が遅い | 時間の 60% が密度関数（地形ノイズ）の木構造の解釈実行。キャッシュは「木の中の値」を節約するだけで、木を辿る回数は減らない | 実測 | 中〜大 |
| 5 | 水→石の不一致 8 万超 | **プレ地表高さ（帯水層の基準）の判定しきい値が本家と違う**（0 と 0.390625）。42% の列で 8 ブロック以上高く出る | 高（実験で影響を確認） | 小 |
| 6 | 荒廃ポータルの回転 | **ミラー（鏡像）が一切適用されていない**。さらにミラーの判定が逆。回転だけ直しても半分は合わない | 高 | 小 |

一番効く順番のおすすめ: **5 → 2 → 6 → 1 → 4 → 3**（5・2・6 は数行〜数十行で直り、他の比較の土台にもなるため先に）。

### 調査の方法と限界
- コードは全部読んだうえで、Node 22 で実際に動かして計測・実験しました。
- 本家のデータ（バイオームの feature 一覧、placed_feature の JSON）は misode/mcmeta（本家 jar から自動抽出したもの）の 1.21.1 版で確認しました。
- 本家 jar のデコンパイルは、この環境の権限設定で止められたため**していません**。Java 側の処理（`OreFeature`、`WorldgenRandom` など）は、本家コードと公開実装（cubiomes など）についての知識に基づいています。確度「高」としたものも、直す前に下の「確認すべき本家クラス」と1度照合してください。
- 本家ワールドのダンプ（比較の正解データ）は手元にないので、「一致率が何%になるか」は測れていません。直したあと、いつもの比較スクリプトで確かめてください。

---

## 1. 鉱石の位置（一致率 0.3%）

### 1-1. 結論
`src/world/terrain.ts` の `placeChunkOres()` は、本家の乱数（Xoroshiro）を使い始めてはいますが、**乱数の取り出し方・種の作り方・鉱脈の形がすべて本家と違う**ため、1個目の鉱脈から位置がずれます。0.3% は「量は合っていて位置は偶然一致」の値なので、症状と合います。

### 1-2. 原因（重要な順）

**(A) 乱数の取り出し方が違う（最重要）**
本家の feature 用の乱数は `WorldgenRandom` です。中身は Xoroshiro ですが、`WorldgenRandom` は `LegacyRandomSource`（＝`BitRandomSource`）を継承しているので、**`nextInt` / `nextLong` / `nextFloat` / `nextDouble` はすべて `next(bits)` から組み立てられます**。

```
next(bits)      = (int)(xoroshiro.nextLong() >>> (64 - bits))
nextLong()      = ((long)next(32) << 32) + next(32)      ← Xoroshiro を2回進める
nextInt(n)      = java.util.Random と同じアルゴリズム（next(31) と剰余、2の累乗は掛け算）
nextFloat()     = next(24) * 2^-24
nextDouble()    = ((long)next(26) << 27 | next(27)) * 2^-53   ← 2回進める
```

いまのコードは deepslate の `XoroshiroRandom` のメソッドをそのまま呼んでいます。こちらは `XoroshiroRandomSource` 自身のメソッド（`nextInt` は掛け算方式、`nextLong` は1回、`nextDouble` は53ビット1回）なので、**最初の1回目から値が違い、消費回数も違います**。
（cubiomes の `xNextLongJ` / `xNextIntJ` がこの「J（Java）版」で、同じ挙動です。）

**(B) 装飾シード（decoration seed）の作り方が違う**
`setDecorationSeed` の中の `nextLong()` も (A) の方式なので、いまのコードの `decoRng.nextLong()` とは値が違います。実際にシード 849281・チャンク (10,-20) で計算すると:

```
本家方式:   294300356240000801
現在のコード: -763065693178683167
```

つまり**全チャンク・全 feature の種がずれています**。

**(C) feature の番号（index）の一部が違う**
`setFeatureSeed(decorationSeed, index, step)` の `index` は「そのバイオームの一覧の何番目か」ではなく、**全バイオームの feature をまとめて並べ替えた（`FeatureSorter`）あとの通し番号**です。本家の 53 バイオームの JSON から `FeatureSorter` を再現して計算した結果（`featureSorter.py`）:

| feature | 本家の index（step 6） | いまのコード |
|---|---|---|
| ore_dirt 〜 ore_lapis_buried | 0 〜 23 | 一致 |
| ore_copper_large | **24** | 銅は全部 24 |
| ore_copper | **25** | 24 ← ずれ |
| ore_gold_extra（荒野） | **28 か 29**（下記） | 26 ← ずれ |
| ore_emerald（山岳） | **33** | 26 ← ずれ |

ore_gold_extra は `disk_grass` との順番がバイオームの登録順で入れ替わるため 28/29 のどちらかです。下の「番号探索」で確定させてください。

**(D) 鉱脈の形（`OreFeature`）が本家のアルゴリズムではない**
主な違い:
- size ≤ 4（鉄の小鉱脈・ダイヤ小・エメラルド）に独自の別処理がある → 本家に別処理はなく、全部同じ `OreFeature`
- 球の数が `size+1`、`t = i/spheres` → 本家は `size` 個、`t = q/size`（1 に届かない）
- 半径の乱数が `nextFloat` → 本家は `nextDouble`
- y の端の乱数が `floor(rand*3)` → 本家は `nextInt(3)`
- 本家は「大きい球に含まれる小さい球を消す」処理がある（ない）
- 本家の `Mth.sin` は表引き（65536 要素の float 表）。`Math.sin` ではない
- 空気に触れたときに捨てる判定がハッシュ → 本家は**同じ乱数から `nextFloat`** を、しかも「置き換え対象のブロックだったときだけ」引く。ここで乱数の消費回数が変わり、次の鉱脈の位置にも影響する
- 本家は x → y → z の順にブロックを走査（乱数の消費順に効く）

**(E) チャンクの外にはみ出す分を捨てている**
`writeVoxel` は `lx < 0 || lx > 15` を捨てています。本家は装飾時に周囲 8 チャンクにも書き込めるので、**隣のチャンクの鉱脈がこのチャンクに入り込んできます**。石炭（size 17）などは端から数ブロックはみ出すので、境界付近は必ず合いません。空気チェックも隣のチャンクのブロックを見ます。

**(F) バイオームの判定が違う**
- 本家は「3×3 チャンクにあるバイオーム」の feature を全部走らせ、**置く位置ごとに 3D バイオーム（BiomeManager のファジーズーム付き）**で判定します。いまはチャンク中央 (8,8) のバイオームで荒野・山岳を決めています。
- 銅は鍾乳洞の位置ごとに size を 10/20 で切り替えていますが、本家では `ore_copper`(25) と `ore_copper_large`(24) は**別の feature で、乱数の流れも別**です。

**(G) 数値の誤り（本家 JSON で確認済み）**

| 項目 | 本家 1.21.1 | いまのコード |
|---|---|---|
| ore_redstone の上限 | **y=15** | 7 |
| ore_copper の回数 | **16** | 12 |
| ore_diamond_large / buried の上限 | **y=16**（above_bottom 80） | 0 |
| ore_gold_lower の回数 | **UniformInt(0,1) → `nextInt(2)`** | 確率 0.5 の `nextFloat` |
| ore_coal_upper / ore_gravel の上限 | **319**（below_top 0） | 320（`nextInt` の幅が 1 ずれて以降の全部がずれる） |

**(H) その他**
- 凝灰岩（tuff）の中の鉱石が石版になっている。本家は `deepslate_ore_replaceables`（深層岩・凝灰岩）なら深層岩版。
- 「鉱脈を置かない」判定が `maxColH` 比較。本家は鉱脈の外枠の各列で `OCEAN_FLOOR_WG` と比べ、**1列でも下なら置く**。
- 石の塊（土・砂利・花崗岩・閃緑岩・安山岩・凝灰岩、index 0〜8）も全部ハッシュ。鉱石はこれらの後に置かれ、土・砂利は鉱石で置き換えられないので、**これらも本家方式にしないと鉱石は完全には合いません**。

### 1-3. 直し方

同梱の **`vanillaOreReference.ts`** が、上の (A)(B)(C)(D)(G) を本家どおりに書いた参照実装です。
- `WorldgenRandom`（`BitRandomSource` 方式、BigInt を使わない高速版。deepslate の BigInt 版と 4 万値で一致を確認、約 10 倍速い）
- `setDecorationSeed` / `setFeatureSeed`
- `Mth.sin` の表
- `OreFeature.place` / `doPlace` の移植（球の除去、BitSet、x→y→z 順、`canPlaceOre` の乱数消費まで）
- count → in_square → height_range → biome の順で、位置サンプリングと鉱脈生成を交互に行う処理
- step 6 の鉱石表（index・回数・高さ・size・捨てる確率）

手順:
1. `vanillaOreReference.ts` と `testVanillaOreReference.ts` を `scripts/` に置いて自己テストを通す（`npx tsx scripts/testVanillaOreReference.ts` → 不一致 0）。
2. **生成を「チャンクの段階」に分ける**（本家の ChunkStatus と同じ考え方）。
   - 段階1: ノイズ＋地表＋洞窟（今の `generateVanillaChunk` の前半）→ 結果をチャンク単位でキャッシュ（LRU）。
   - 段階2（装飾）: チャンク C を装飾するときは、周り 8 チャンクの段階1を用意し、`OreWorld` インターフェースを 3×3 の範囲で実装する。書き込みは周りのチャンクにも行う（＝本家の WorldGenRegion）。
   - 隣が先に装飾済みでも書き込んでよい（本家も同じ）。順番の差は境界のごく一部にしか出ません。
3. step 6 の feature を index の小さい順に、毎回 `setFeatureSeed(deco, index, 6)` してから `runOrePlaced` で実行する。石の塊（0〜8）も同じ方式で追加（configured feature: ore_dirt/ore_gravel は size 33、花崗岩・閃緑岩・安山岩・凝灰岩は size 64、対象は `base_stone_overworld`）。
4. `biomeHasFeature` は「その位置の 3D バイオーム（ファジーズーム付き、§5-3 のコード）の step 6 一覧にその feature があるか」で実装する。
5. 番号探索で確定させる（下記）。

### 1-4. 確かめ方（今回の失敗の繰り返しを防ぐ順番）
いきなり全体の一致率を見ると、どこが悪いのか分からなくなります。**1種類ずつ**確かめてください。
1. **ダイヤ鉱石だけ**（index 18〜21）で一致率を測る。深層なので地表の差の影響を受けにくい。
2. 一致しないときは、**index を 0〜40、step を 5〜7 の範囲で総当たり**して、どの組み合わせが本家の位置を再現するかを見る（1チャンクで数秒）。再現する組み合わせが見つかれば、乱数の実装は正しく、番号だけの問題と切り分けられます。どれも再現しなければ (A)(B) の実装か、鉱脈の形 (D) を疑う。
3. ダイヤが合ったら、鉄・石炭・銅…と 1 種類ずつ広げる。チャンク境界付近だけ合わない場合は (E)、荒野・山岳・鍾乳洞の境だけ合わない場合は (F)。
4. 最後に ore_gold_extra を 28 と 29 の両方で試して決める。

---

## 2. 凍った海の +2（4,061 列 → 4,031 列）

### 2-1. 結論
`src/world/deepslate/worldgen/MaterialSystem.ts` の `frozenOceanExtension()` に、本家の
```java
if (biome.shouldMeltFrozenOceanIcebergSlightly(pos.set(x, 63, z))) i -= 2.0;
```
が**ありません**。これがちょうど「+2」です。「氷の厚さ・高さの計算の簡略化」が原因という見立ては方向としては合っていますが、具体的にはこの1行です。

「溶かす」かどうかはバイオームの温度（温度補正 `frozen` 付き、y=63 なので高さ補正なし）が 0.1 より大きいかで決まります:
- **deep_frozen_ocean**: 基本温度 0.5 → 補正後も 0.5 か 0.2 → **常に −2**
- **frozen_ocean**: 基本温度 0.0 → 補正で 0.2 になる場所だけ −2。これは**表面が凍らない場所と同じ条件**なので、既存の `isFrozenOceanIce(x, z)` が false の場所 = −2

（温度の値は本家 JSON で確認: frozen_ocean 0.0、deep_frozen_ocean 0.5、どちらも temperature_modifier=frozen）

### 2-2. ほかの違い（「氷山が大きすぎる」の原因）
今の実装は「海面から下 floor(d) まで、全部を詰めた氷の柱」を作っていますが、本家は:
- 上端: `(int)(63 + i) - 1`（ここは同じ。違いは −2 だけ）
- **下端: `63 - i - 7` まで**（今は `63 - floor(d)`）
- **空気は 1%、水は 15% の確率で穴を残す**（`noiseRandom.at(x,0,z)` の `nextDouble`）
- **石・砂利などの固体は置き換えない**（空気と水だけ）。今は範囲内を全部置き換えている
- **上の方は雪ブロック**（`l = 2 + nextInt(4)` 個、`m = 63 + 18 + nextInt(10)` より上）。今は `if (false && ...)` で無効
- バイオームは「WORLD_SURFACE_WG の高さ +1」の位置を**ファジーズーム付き**で見る（今は y=63 をズームなしで見ている）
- `minSurfaceLevel` は §5-2 の補間版

なお、本当の「氷山」（青氷が入った大きい塊）は別の feature（`iceberg_packed`, `iceberg_blue`、step 2）で、vanilla 経路では**実装されていません**（`terrain.ts` 2163 行のコメントで地表処理に任せている）。比較で氷山の形を見るなら、こちらの移植（`IcebergFeature`）も必要です。

### 2-3. 直し方（そのまま置き換えられるコード）

```ts
// MaterialSystem.ts — 呼び出し側: 列ごとの地表ルールの後で
//   const height = <WORLD_SURFACE_WG(列の一番上の空気でないブロック)+1> + 1
//   const biome = fuzzyBiome(blockX, height, blockZ)   // §5-3
//   if (biome === 'frozen_ocean' || biome === 'deep_frozen_ocean')
//     this.frozenOceanExtension(context.getMinSurfaceLevel(), biome, chunk, blockX, blockZ, height, seaLevel /* 63 */)

private frozenOceanExtension(minSurfaceLevel: number, biome: string, chunk: Chunk, x: number, z: number, height: number, seaLevel: number) {
  const d = Math.min(
    Math.abs(this.icebergSurfaceNoise.get3D(x, 0, z) * 8.25),
    this.icebergPillarNoise.get3D(x * 1.28, 0, z * 1.28) * 15.0,
  )
  if (d <= 1.8) return
  const e = Math.abs(this.icebergPillarRoofNoise.get3D(x * 1.17, 0, z * 1.17) * 1.5)
  let i = Math.min(d * d * 1.2, Math.ceil(e * 40.0) + 14.0)
  // shouldMeltFrozenOceanIcebergSlightly: 温度(frozen 補正後) > 0.1
  const melt = biome === 'deep_frozen_ocean' || !isFrozenOceanIce(x, z)
  if (melt) i -= 2.0
  let j: number
  if (i > 2.0) { j = seaLevel - i - 7.0; i += seaLevel } else { i = 0; j = 0 }
  const k = i
  const rnd = this.random.at(x, 0, z)            // SurfaceSystem.noiseRandom（getSurfaceDepth と同じもの）
  const snowCount = 2 + rnd.nextInt(4)
  const snowFrom = seaLevel + 18 + rnd.nextInt(10)
  let n = 0
  const ki = Math.trunc(k), ji = Math.trunc(j)
  for (let o = Math.max(height, ki + 1); o >= minSurfaceLevel; o--) {
    const pos = BlockPos.create(x, o, z)
    const st = chunk.getBlockState(pos)
    const fillAir = st.equals(BlockState.AIR) && o < ki && rnd.nextDouble() > 0.01
    // Java の && は短絡評価: fillAir が true なら水側の nextDouble は呼ばれない
    const fillWater = !fillAir && st.is(WATER) && o > ji && o < seaLevel && j !== 0 && rnd.nextDouble() > 0.15
    if (!fillAir && !fillWater) continue
    if (n <= snowCount && o > snowFrom) { chunk.setBlockState(pos, SNOW_BLOCK); n++; continue }
    chunk.setBlockState(pos, PACKED_ICE)
  }
}
```
`isFrozenOceanIce` は `terrain.ts` にある関数（本家の frozen 温度補正と同じノイズ）を共通化して使います。
※ `rnd` は Xoroshiro の**位置乱数そのもの**（`WorldgenRandom` ではない）なので、deepslate の `nextInt`/`nextDouble` のままで正しいです（§1 とは逆なので注意）。

### 2-4. 確かめ方
- 直す前後で「高さの差 = +2 の列数」が 4,031 → ほぼ 0 になるか。
- 残りが出た列は、バイオーム境界（ファジーズーム）か、下端・穴（乱数）か、で分けて数える。

---

## 3. 要塞の深さ（-160,46 だけ約 27 ブロック低い）

### 3-1. 結論
本家の要塞の深さは、**迷路を全部作り終えたあと**に次の処理で決まります（`StructurePiecesBuilder.moveBelowSeaLevel(63, -64, random, 10)`）:

```
上限 = 63 - 10 = 53
j = (全ピースを囲む外枠の高さ) + (-64) + 1
if (j < 53) j += random.nextInt(53 - j)     ← 迷路生成で使い終わった直後の乱数
全ピースを (j - 外枠の上端) だけ上下に動かす
```
- 開始ピースは y=64 で作られ、迷路が上下に伸びたあと、まとめて動かされます。
- 使う乱数は迷路生成と**同じ** `WorldgenRandom(LegacyRandomSource)`（`setLargeFeatureSeed(seed + 試行回数, chunkX, chunkZ)`。ポータル部屋ができるまで試行回数を増やしてやり直す）。

つまり深さは「迷路全体の高さ」と「迷路で何回乱数を使ったか」の両方に依存します。今の `vanillaStrongholdBaseY()` は 3 値（-9/18/39）のハッシュなので、**3件中2件が合ったのは偶然**で、Gemini の「ハッシュ方式では再現できない」は正しい判断です。

### 3-2. 直し方
深さだけを別に求める近道はありません。**`StrongholdPieces` を本家の乱数で移植する**のが唯一の方法で、これは迷路の形が本家と一致することと同じ作業です。
1. `src/world/struct/javaRandom.ts`（既存の LCG）で `setLargeFeatureSeed` を使う。今の `stronghold.ts` は `mulberry` という独自乱数なので、ここから全部置き換え。
2. 本家のピース表（11 種、重み・最大数、`StrongholdPieces.PieceWeight`）、`generatePieceFromSmallDoor` の選び方（重みの合計から `nextInt`、5回まで試す、失敗したら `FillerCorridor`）、各ピースのコンストラクタ内の乱数（ドアの種類 `nextInt(5)`、`Straight` の左右の枝 `nextInt(2)` など）、子ピースの追加順を、**乱数の呼び出し順まで**そのまま移植する。
3. 迷路が終わったら、全ピースの外枠（BoundingBox）を計算して上の `moveBelowSeaLevel` をそのまま適用。
4. 生成位置: 開始ピースはチャンクの (2, 64, 2)、向きは `getRandomHorizontalDirection`（`nextInt(4)`）。

移植は大きいですが、**本家の処理は全部 1 ファイル（`StrongholdPieces.java`）に閉じていて、外部（地形・バイオーム）に一切依存しない**ので、地形と独立にテストできます。

### 3-3. 確かめ方
- 地形を使わず、要塞だけを生成して「ポータル部屋の座標」と「外枠」を本家（`/locate structure stronghold` → その位置で F3 やストラクチャーブロックで確認）と比べる。3件全部の y と、ポータル部屋の x,z が合えば迷路の移植も正しいということ。
- 合わないときは、最初のピース（開始の階段）の向き → 最初の分岐 → … の順に、何個目のピースからずれるかを見る。

---

## 4. チャンク生成の遅さ

### 4-1. 測定結果（この環境: Node 22、`benchChunkGen.ts` 相当）
| 条件 | 時間 |
|---|---|
| 初期化 ＋ 最初の 1 チャンク（冷えた状態） | 約 575 ms |
| スポーン周り 9×9=81 チャンク | 合計 9.9 秒、**中央値 117 ms / チャンク**、上位 10% 147 ms、最大 300 ms |

あなたの 2074 → 1760 ms とも、Gemini の 260 / 174 ms とも違います。**測り方がそろっていない**のが「毎回数字が合わない」原因です（初期化込みか・最初の 1 チャンクか・温まった後か・メッシュ込みか・ブラウザかNodeか・端末）。同梱の **`benchChunkGen.ts`** に固定し、**Gemini には生の出力を貼らせる**ことをおすすめします（「直った」の判定はこの出力の比較だけで行う）。

### 4-2. どこに時間がかかっているか（CPU プロファイル、81 チャンク）
| 処理 | 割合 |
|---|---|
| `buildTerrain`（本家の地形） | 73.5% |
| └ `doFill`（密度関数でブロックを決める） | 48.0% |
| └ `buildSurface`（地表ルール） | 23.6% |
| 　 └ `getMinSurfaceLevel`（**列ごとに地表を探し直している**） | 10.5% |
| `vanillaSurfaceY`（構造物などのための地表高さ） | 5.3% |
| 帯水層の初期化 `NoiseAquifer`（`maxSurfaceLevel`） | 4.2% |
| 鉱石 | 3.3% |
| GC（ゴミ集め） | 7.4% |

1 チャンクあたりの密度関数ノードの呼び出し回数（実測）: 二項演算 32 万、MulOrAdd 31 万、Interpolated 30 万、単項 23 万、Cache2D 8 万 … 合計 **約 170 万回**。

### 4-3. 「キャッシュを入れても呼び出し回数が減らない」理由
deepslate の密度関数は**木構造をブロックごとに上から辿る**方式です。`Interpolated` や `Cache2D` を入れると「キャッシュの中身（ノイズ）」は計算しなくて済みますが、**キャッシュに届くまでの木を辿る回数は 1 ブロックごとに毎回発生**します（16×16×384 ≒ 9.8 万ブロック × 木の深さ）。だからキャッシュを足しても呼び出し回数は減らず、速さもあまり変わりません。

### 4-4. 直し方（効果が大きく、リスクが小さい順）
1. **`getMinSurfaceLevel` を本家方式に（約 −10%、しかも §5 の正しさの修正と同じ場所）**
   本家はチャンクの 4 隅（(cx,cz),(cx+1,cz),(cx,cz+1),(cx+1,cz+1) の各チャンク原点）だけでプレ地表を求め、列ごとは双線形補間（`Mth.lerp2`）します。今は 256 列それぞれで最大 48 回の密度計算をしています。
2. **`vanillaSurfaceY` をチャンクの高さマップから引く**（約 −4%）。生成済みチャンク内ならハイトマップをそのまま返し、外だけ計算。
3. **密度関数を JS の関数にコンパイルする**（`doFill` の 48% が対象。目安で数倍）
   木を 1 回だけ辿って `new Function` で直線的な JS コードを作る（`min(a, mul(0.64, b))` → `Math.min(a, 0.64*b)` のように展開）。仮想呼び出しと `{x,y,z}` オブジェクトの受け渡しが消えます。
   あわせて、本家の `NoiseChunk` と同じく **セル（4×8×4）の角の値を配列に一括計算してから、ブロックは配列の補間だけ**にする。`Interpolated` の `Map` 引き（ブロックごとに最大 8 回）がなくなります。`FlatCache` は 5×5 の配列に。
4. **ブロックを `BlockState` オブジェクトではなく数値で持つ**（`equals` 2%、`isFluid` 1%、`getBlockState/setBlockState` 1.2%、地表ルール 3.5% の一部）。生成中は `Uint16Array` に直接書き、最後に変換する。
5. **GC を減らす**（7.4%）。`BlockPos.create` や `{x,y,z}` を毎回作らず使い回す。
6. 位置乱数（帯水層・地表）の Xoroshiro を BigInt なしに（`vanillaOreReference.ts` の `Xoro32` を流用。約 10 倍速い）。

1 と 2 は半日程度、3 が本命です。**3 は結果のブロックが 1 個も変わってはいけない変更**なので、「変更前後で 100 チャンクの全ブロックが同一」を確認するテストを先に作ってから着手してください。

---

## 5. 水→石の不一致（8 万超）

### 5-1. 結論
**プレ地表高さ（帯水層と地表ルールの基準になる「だいたいの地表」）の計算が本家と違います。**

`src/world/deepslate/worldgen/NoiseRouter.ts` 29 行:
```ts
chunkSurfaceLevel: new DensityFunction.FindTopSurface(
  fieldParser(root.initial_density_without_jaggedness), new DensityFunction.Constant(256), -64, 8)
```
`FindTopSurface` は「密度 **> 0**」の最初の y を返します。本家 1.21.1 の `NoiseChunk.computePreliminarySurfaceLevel` は:
```
y = minY + height (=320) から 8 ずつ下へ
  initial_density_without_jaggedness > 0.390625 になった最初の y を返す
見つからなければ Integer.MAX_VALUE
```
しきい値（0 と 0.390625）と開始の高さ（256 と 320）が違います。

### 5-2. 影響（実験）
- 4000×4000 の範囲で 5,929 列を比べると、**42% の列でプレ地表が 8 ブロック以上高く出る**（+8 が 2,435 列、+16 が 35、+24 が 24）。
- しきい値を本家の値に直したコピーと 24 チャンク分のブロックを比べると、**「今は固体→直すと水」が 414 ブロック、「今は空気→直すと水」が 2,102 ブロック**変わりました（逆向きは 0）。チャンクあたり約 100 ブロックで、比較範囲が数百チャンクなら 8 万という規模と合います。

帯水層は「近くの水たまりの水位の違い」から石の壁（バリア）を作るか決めます。水位はプレ地表から決まるので、ここがずれると水と石・空気が入れ替わります。

### 5-3. 直し方
1. `NoiseRouter.ts`（1行の修正）
```ts
chunkSurfaceLevel: new DensityFunction.FindTopSurface(
  new DensityFunction.Binary('add', fieldParser(root.initial_density_without_jaggedness), new DensityFunction.Constant(-0.390625)),
  new DensityFunction.Constant(320), -64, 8)
```
（見つからないときの戻り値も本家は `Integer.MAX_VALUE`。今は -64。影響はごく少ないですが、合わせるならここも。）

2. `MaterialSystem.ts` の `getMinSurfaceLevel()` を本家と同じ「チャンク 4 隅の補間」にする（§4-4 の 1 番と同じ）:
```ts
// 本家 SurfaceRules.Context.getMinSurfaceLevel
const cx = this.blockX >> 4, cz = this.blockZ >> 4
if (this.lastCell !== cx * 65536 + cz) {   // チャンクが変わったときだけ 4 隅を計算
  this.lastCell = cx * 65536 + cz
  const p = (x: number, z: number) => prelim(x << 4, z << 4)   // 5-3-1 の関数（4 ブロック単位に丸めてから）
  this.c00 = p(cx, cz); this.c10 = p(cx + 1, cz); this.c01 = p(cx, cz + 1); this.c11 = p(cx + 1, cz + 1)
}
const fx = Math.fround((this.blockX & 15) / 16), fz = Math.fround((this.blockZ & 15) / 16)
const lerp = (t: number, a: number, b: number) => a + t * (b - a)
const v = lerp(fz, lerp(fx, this.c00, this.c10), lerp(fx, this.c01, this.c11))   // Mth.lerp2 (float)
this.minSurfaceLevel = Math.floor(v) + this.surfaceDepth - 8
```

3. **バイオームのファジーズーム**（地表ルール・凍った海・鉱石のバイオーム判定で使う）。vanilla 経路にはまだありません（`overworld.ts` にあるのは独自の近似で、本家の式ではない）。本家 `BiomeManager.getBiome`:
```ts
// zoomSeed = 世界シードを 8 バイト(リトルエンディアン)にして SHA-256 → 先頭 8 バイトをリトルエンディアンで long（起動時に 1 回）
const lcg = (l: bigint, m: bigint) => BigInt.asIntN(64, BigInt.asIntN(64, l * BigInt.asIntN(64, l * 6364136223846793005n + 1442695040888963407n)) + m)
const fiddle = (l: bigint) => (Number((((l >> 24n) % 1024n) + 1024n) % 1024n) / 1024 - 0.5) * 0.9
function fiddledDistance(seed: bigint, x: number, y: number, z: number, dx: number, dy: number, dz: number) {
  let m = lcg(seed, BigInt(x)); m = lcg(m, BigInt(y)); m = lcg(m, BigInt(z))
  m = lcg(m, BigInt(x)); m = lcg(m, BigInt(y)); m = lcg(m, BigInt(z))
  const g = fiddle(m); m = lcg(m, seed); const h = fiddle(m); m = lcg(m, seed); const o = fiddle(m)
  return (dz + o) ** 2 + (dy + h) ** 2 + (dx + g) ** 2
}
export function fuzzyBiome(zoomSeed: bigint, x: number, y: number, z: number, quartBiome: (qx: number, qy: number, qz: number) => string) {
  const i = x - 2, j = y - 2, k = z - 2
  const l = i >> 2, m = j >> 2, n = k >> 2
  const d = (i & 3) / 4, e = (j & 3) / 4, f = (k & 3) / 4
  let best = 0, bestD = Infinity
  for (let p = 0; p < 8; p++) {
    const bx = (p & 4) === 0, by = (p & 2) === 0, bz = (p & 1) === 0
    const v = fiddledDistance(zoomSeed, bx ? l : l + 1, by ? m : m + 1, bz ? n : n + 1, bx ? d : d - 1, by ? e : e - 1, bz ? f : f - 1)
    if (bestD > v) { best = p; bestD = v }
  }
  return quartBiome((best & 4) === 0 ? l : l + 1, (best & 2) === 0 ? m : m + 1, (best & 1) === 0 ? n : n + 1)
}
```
（BigInt なので重めです。地表ルールではチャンク内の結果をキャッシュしてください。）

### 5-4. 確かめ方
直す前後で比較スクリプトを回し、「水→石」「空気→水」がどれだけ減るかを見る。減り方が足りなければ、残りを y 帯で分けて見る（海面付近なら地表ルール、深いところなら帯水層の他の部分）。

---

## 6. 荒廃ポータルの回転（「直った」が 3 回とも誤り）

### 6-1. 結論
回転の向き自体は合っていますが、**ミラー（鏡像）が使われていません**。本家は回転に加えて 50% の確率で前後反転（`Mirror.FRONT_BACK`）します。ミラーされた形は「別の回転」に見えるので、**回転をいじっても半分のポータルは合いようがありません**。これが 3 回とも「直った」が誤りだった理由と考えられます。

### 6-2. 具体的な違い（`src/world/dungeons.ts`, `src/world/struct/nbtStructure.ts`）
1. `placeCompiledStructure()` にミラーの引数がない → NBT テンプレートは常に鏡像なしで置かれている。
2. `rollVanillaRuinedPortalRng()` の `mirror = r.nextFloat() < 0.5` は**逆**。本家は `nextFloat() < 0.5 ? Mirror.NONE : Mirror.FRONT_BACK`。
3. 置き方: 本家はテンプレートの原点を**チャンクの角 (chunkX*16, chunkZ*16)** に置き、回転の中心（pivot）を `(sizeX/2, 0, sizeZ/2)`（整数除算）にして変換します。今は `p.x - (幅>>1)` で中心合わせ → サイズが奇数・偶数で 1 ブロックずれる。y は回転後の外枠の中心で地表を測る。
4. 階段・ハーフなどの向きも、ミラー → 回転の順で変換する（パレットにミラー版が必要）。
5. 乱数の消費の違い: 沼の荒廃ポータルは `airPocket` の確率が 0 なので**乱数を使わない**（今は使っている）。ネザー版は設定 1 つで `airPocket` 0.5 → `nextFloat` を 1 回使う（今は使っていない）。これで沼・ネザーの回転がずれます。

### 6-3. 直し方
本家の座標変換（`StructureTemplate.transform`）をそのまま使う:
```ts
// rot: 0=NONE, 1=CLOCKWISE_90, 2=CLOCKWISE_180, 3=COUNTERCLOCKWISE_90（Rotation.values() の順）
// mirror: true = FRONT_BACK（x を反転）
function transform(x: number, z: number, mirror: boolean, rot: number, px: number, pz: number): [number, number] {
  if (mirror) x = -x
  switch (rot) {
    case 3: return [px - pz + z, px + pz - x]   // COUNTERCLOCKWISE_90
    case 1: return [px + pz - z, pz - px + x]   // CLOCKWISE_90
    case 2: return [px + px - x, pz + pz - z]   // CLOCKWISE_180
    default: return [x, z]
  }
}
// 世界座標 = (chunkX*16, y, chunkZ*16) + transform(ローカル x, z, mirror, rot, sizeX>>1, sizeZ>>1)
```
乱数の順番（本家 `RuinedPortalStructure.findGenerationPoint`）:
```
[設定が2つある種類だけ] 設定の選択 nextFloat
[airPocket が 0 でも 1 でもないときだけ] nextFloat < airPocket
nextFloat < 0.05 → 巨大（nextInt(3)） / 通常（nextInt(10)）
回転 nextInt(4)
ミラー nextFloat < 0.5 ? なし : FRONT_BACK
```
| 種類 | 設定 | 乱数 |
|---|---|---|
| 通常・山岳 | 地下(airPocket 1.0) / 地上(0.5) を 50:50 | 選択 1 回 ＋ 地上なら 1 回 |
| 砂漠・海・沼 | 1 つ、airPocket 0 | なし |
| ジャングル | 1 つ、airPocket 0.5 | 1 回 |
| ネザー | 1 つ、airPocket 0.5 | 1 回 |

### 6-4. 確かめ方
1 つのポータルで「テンプレート名・回転・ミラー」の 3 つを本家と比べる（形で目視せず、金ブロックやチェストの座標など、非対称な目印の座標で比べる）。3 つとも合っていれば座標も合うはずです。

---

## 7. 「直すたびに別のところが壊れる」への対策

今回の 6 件はどれも「本家の処理を近い別物で置き換えた」ことが原因です。近似は一部の比較だけ合わせられるので、別の比較が崩れやすくなります。

1. **項目ごとの回帰テストを固定する**
   いまの比較（列の高さ、ブロック種類ごとの不一致、構造物の座標…）を、項目別の数値として `reports/parity.json` に毎回書き出し、**前回より悪化した項目があれば失敗**にする。「迷路が消えた」「ジャングルの木が消えた」はこれで即座に分かります。
2. **1 ラウンド 1 項目**
   1 回の依頼で直すのは 1 項目だけにし、他の項目の数値が変わっていないことを必ず確認する。
3. **「直った」の根拠は生の出力だけ**
   Gemini の報告には、固定スクリプト（比較・`benchChunkGen.ts`）の**生の出力**を貼らせる。「260ms」「直りました」のような文章だけの報告は受け取らない。
4. **近似禁止のルール**
   本家と比べる部分では、ハッシュ・独自乱数（`coordHash`、`mulberry` など）を使わない。本家の乱数が分からない部分は「未実装」と明記して比較対象から外す方が、近似で埋めるより安全です。
5. **本家と同じ単位で分ける**
   本家は feature ごとに乱数の種が独立しています（`setFeatureSeed`）。この構造に合わせて移植すれば、1 つの feature を直しても他の feature の乱数は変わらないので、モグラたたきが起きにくくなります。

---

## 8. Gemini に渡すときの指示文の例

> 次の 1 項目だけ直してください。他のファイルは変えないでください。
> 項目: （例）§5 プレ地表高さのしきい値
> 参照: REPORT.md §5-3 のコード
> 完了条件: 比較スクリプトと `benchChunkGen.ts` の**生の出力**を、変更前と変更後の両方貼ること。他の項目の数値が悪化していないこと。

---

## 9. 確認すべき本家クラス（デコンパイルできる環境で照合するとき）

| 項目 | クラス（公式マッピング名） | 見る場所 |
|---|---|---|
| 鉱石の乱数 | `WorldgenRandom`, `BitRandomSource`, `XoroshiroRandomSource` | `next`, `nextInt`, `nextLong`, `setDecorationSeed`, `setFeatureSeed` |
| 鉱石の番号 | `FeatureSorter`, `ChunkGenerator.applyBiomeDecoration` | index の付け方、3×3 のバイオーム集合 |
| 鉱脈の形 | `OreFeature` | `place`, `doPlace`, `canPlaceOre` |
| 凍った海 | `SurfaceSystem.frozenOceanExtension`, `Biome.shouldMeltFrozenOceanIcebergSlightly` | −2、穴、雪、下端 |
| 要塞 | `StrongholdStructure`, `StrongholdPieces`, `StructurePiecesBuilder.moveBelowSeaLevel` | |
| プレ地表 | `NoiseChunk.computePreliminarySurfaceLevel`, `SurfaceRules.Context.getMinSurfaceLevel` | 0.390625、開始 y、4 隅補間 |
| ズーム | `BiomeManager.getBiome`, `getFiddledDistance` | |
| 荒廃ポータル | `RuinedPortalStructure`, `StructureTemplate.transform` | 乱数の順番、pivot |

---

## 付属ファイル

| ファイル | 内容 |
|---|---|
| `vanillaOreReference.ts` | §1 の参照実装（`WorldgenRandom`・装飾シード・`OreFeature`・step 6 の鉱石表）。BigInt なしの高速 Xoroshiro 付き |
| `testVanillaOreReference.ts` | 上の自己テスト（deepslate の実装と 4 万値の一致、BitRandomSource の一致、速度） |
| `benchChunkGen.ts` | §4 の固定ベンチマーク（`scripts/` に置いて `npx tsx scripts/benchChunkGen.ts`） |
| `featureSorter.py` | §1-2(C) の FeatureSorter 再現（本家のバイオーム JSON から step ごとの番号を計算） |
