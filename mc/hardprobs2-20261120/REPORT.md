# Hard problems #2 — 報告（base-round43 → hardprobs2）

- ベース: `base-round43.zip`（450 エントリ、SHA-256 `29367ecab3355fd1a854504a3c66cdc98bf21532f55b14abeea2f6385673b88c`、Drive `hard-problems2-20261120/` から取得し一致を確認）
- 成果物: `minecraft-121-hardprobs2-20261120.zip`（エントリ数・SHA-256 は末尾「成果物」節）
- 計測環境: Linux 4 コア / Node 22.23.5 / OpenJDK 21.0.13、公式 `server-1.21.1.jar`（piston-data、SHA-1 `59353fb40c36d304f2035d51e7d6e6baa98dc05c`）。
  計測の多くは 4 コアを複数プロセスで共有した状態で取ったため、**時間（ms/秒）の値は相対比較用**。ヒープ・tick 数・ブロック差は負荷の影響を受けない。

## 変更ファイル一覧

| ファイル | 項目 | 内容 |
|---|---|---|
| `src/world/terrain.ts` | A-1 | `_nonUniqueQuarts` を「全 quart の Set」→「チャンク単位ビットセット（`_biomeChunks` と同時に追い出し）」。`static DECO_CACHE` を新設し `_decoLevels` の各段上限に使用 |
| `src/world/chunk.worker.ts` | A-1 | `DECO_CACHE` を `in` ガードなしで設定。ワーカーでは読まれない `structTags` を生成ごとに破棄 |
| `src/game/engine.ts` | A-1, A-2/A-3 | メインスレッドの Terrain にも同じキャッシュ上限を適用。死亡画面中もレベルを tick（`tickLevelWhileDead`）。`mobs.host.dead` を配線 |
| `src/game/performance.ts` | A-1 | `workerCacheSizes` の装飾キャッシュ式を最大装飾段数（4）に合わせて修正 |
| `src/game/world121.ts` | A-1 | チャンク破棄時にそのチャンクの `monsterSpawners` を削除 |
| `src/entities/mobs.ts`, `src/entities/spawning.ts` | A-1/A-3 | 未ロードチャンクのモブを tick しない（遠方の消滅対象は破棄）、自然スポーンと上限計算をティッキング中のチャンクに限定 |
| `src/world/deepslate/worldgen/NoiseChunkGenerator.ts` | Part B | 存在しない `settings.aquifersEnabled` 参照を `settings.aquifers !== undefined` に（オーバーワールドの帯水層が常に無効だった） |
| `src/world/deepslate/math/Util.ts` | Part B | `Mth.getSeed` の x 項を int 乗算（オーバーフロー）にする（公式 jar のバイトコードどおり） |
| `docs/world-generation.sha256` | 台帳 | 上記で変わった `terrain.ts` / `NoiseChunkGenerator.ts` の 2 行を更新（下記「テスト期待値の変更」） |
| `scripts/longsession/*`（新規） | 計測 | 実 Engine をヘッドレスで駆動するハーネス（A-1/A-2/A-3） |
| `scripts/parity/hardprobs2/*`（新規） | 計測 | Part B の比較ツール（クローン vs バニラ複数リジェネ、床、安定差） |

---

## Part A — 計測方法（共通）

`scripts/longsession/`：**実際の `Engine` クラス**（`new Engine(canvas, …)` → `start()`）を Node で動かす。
- ブラウザ API は最小限のスタブ（`dom.mjs`）、`three` の `WebGLRenderer` のみ代替（描画なし）。
- `chunk.worker.ts` は**実物をそのまま同一プロセスで実行**（`inproc-worker.mjs`。応答は setImmediate で非同期に返す）。
  したがってチャンクのストリーミング（`stream/dispatch/receive/mountChunk/disposeChunk`）、ワーカー側 Terrain のキャッシュ、
  メインスレッドの Engine 状態がすべて 1 つの V8 ヒープに載る（元の測定で 1 プロセスが OOM になったのと同じ条件）。
- 1 フレーム = 50 ms = 1 ゲーム tick で `Engine.frame()` を呼ぶ。ヒープは `--expose-gc` で GC 後の `heapUsed`。
- 実行: `node --expose-gc --import ./scripts/longsession/register.mjs scripts/longsession/<a1-cycles|a2-mobs|a1-retention>.ts`

元の prog ハーネス（T3-*）は同梱されていなかったため、同じ意味の条件を上記で再構成した。

## A-1 チャンク読込/破棄サイクルでヒープが増え続ける

### 再現条件
シード 849281、描画距離 4、サバイバル。1 サイクル = プレイヤーを 1024 ブロック先へテレポート → 全チャンク破棄＋新規読込 →
ストリーミングが静止するまでフレームを回す（`a1-cycles.ts`、CYCLES=…）。

### 根本原因（保持経路をすべて列挙）
保持状況はサイクル 5→25（およびサイクル 30→70）のコンテナサイズ差分（`a1-retention.ts` / `introspect.ts`）で特定。

1. **`Terrain._nonUniqueQuarts`（主因）**：オーバーワールドで `vanillaBiomeAt` が計算した**全 quart のキーを Set に永久追加**していた。
   判定に使う `rtree.lastUnique` はどこでも設定されない（常に undefined）ため、計算した quart は必ず追加され、剪定なし。
   計測：サイクル 5→25 で 131 万 → 551 万エントリ（約 21 万/サイクル）。
   V8 の Set 上限 2^24（16,777,216）に**約 78 サイクルで到達**し、以降**すべてのチャンク生成が
   `RangeError: Set maximum size exceeded` で失敗**。`chunk.worker.ts` の catch がこれを `type:"error"` で返し、
   Engine が「再生成」を無限に繰り返すため、**例外は握りつぶされたまま、チャンクが 1 つも読み込まれなくなる**。
   修正：非一意フラグを「`_biomeChunks` と同じキーのチャンク単位ビットセット（256 バイト）」に移し、同時に追い出す。
   オーバーワールドで lookup が常にミスする挙動は従来と同じ（生成結果は不変、下記 sha 確認）。
2. **`_decoLevels` の上限が効いていない**：`chunk.worker.ts:24` は `"DECO_CACHE" in Terrain` のときだけ上限を設定するが、
   `Terrain` に `DECO_CACHE` が無いため常にスキップされ、各装飾段が固定の 4096 エントリまで保持（エントリは 1 段あたり数十 KB）。
   修正：`static DECO_CACHE` を新設し、両 FIFO 上限で使用。ワーカーは描画距離から設定、メインスレッドの Terrain にも同値を適用。
   上限式は最大装飾段数 4（lush caves / deep dark）が読む範囲（距離 + 1 + 4 チャンク）を覆う `(2d+11)^2`（256〜1024）に修正
   （旧式 `(2d+5)^2`=169 では該当バイオーム付近で再計算が多発）。
3. **ワーカーの `structTags`**：構造物ビルダーが置くたびにワーカー側 Terrain に書かれるが、読むのはメインスレッドの `lootTagAt` だけ
   （ミス時はメイン側でチャンクを生成し直して得る）。ワーカーでは生成ごとに破棄。
4. **`World121.monsterSpawners`**：チャンク破棄時に削除されず、見たスポナーが全部残り毎 tick 走査されていた。破棄時に削除
   （再読込時は `scanChunk` が再登録。遅延値はセーブにも含まれていないので挙動は保存/読込と同じ）。

5. **（CPU の蓄積）未ロードチャンクのモブも毎 tick 処理**：ヒープは頭打ちになった後も、長時間実行ではサイクルあたり時間が
   増え続けた（修正途中版でサイクル 140→150 に約 76 s/サイクル、新規プロセスの同じ地点では 10〜18 s）。実行中プロセスに
   インスペクタを接続した 60 秒の CPU プロファイルで、98% が `MobManager.update`、うち **74% が `isSkyExposed`**
   （置き去りのモブの位置＝未ロード列を `getCell` の低速経路で 1 列ずつ走査）。バニラは非ティッキングチャンクのエンティティを
   tick しない（チャンクと一緒に保存される）。
   修正：`MobHost.isEntityTicking`（Engine：読込済みチャンクか）を追加し、範囲外のモブは tick しない。ただし
   `removeWhenFarAway` で消滅距離を超えたモブは次の tick で `checkDespawn` により消えるため、その場で破棄（凍結したまま残さない）。
   あわせて自然スポーン（`NaturalSpawner.tick`）はティッキング中のチャンクだけを対象にし（`SpawnWorld.chunkTicking`）、
   上限計算（`categoryCounts`）も読込済みのモブだけを数える（バニラの `createState` は読み込まれたエンティティを数える）。
   ※ スポーン対象の制限を入れる前の試行では、非ティッキングチャンクに湧いたモブが凍結して 5 万 tick で 309 体まで増えた（是正済み）。

`terrain.ts:2050`（`vanillaSurfaceY` / `_surfaceYCache`、16384 で clear）、`terrain.ts:2068`（`BASE_CHUNK_CACHE`、
ワーカーには従来どおり届いていた）は上限付きで、保持経路ではないことを計測で確認した。

**生成結果は不変**：修正後のスポット sha（既定キャッシュ）と、`DECO_CACHE=100 BASE_CACHE=121` の極小キャッシュでの sha が
修正前と一致（`c95493e9…`、Part B の修正を入れる前の段階で確認）。

### 計測結果（同一条件）

ベースと最終版を同じハーネスで実行（最終版は下記 5 を含む最終コード）。

| サイクル | ベース heap (MB) | 最終版 heap (MB) |
|---:|---:|---:|
| 開始 | 148 | 127 |
| 10 | 323 | 196 |
| 20 | 460 | 224 |
| 50 | 836 | 310 |
| 60 | 1,069 | 431 |
| 70 | 1,122 | 285 |
| 80 | 1,128（**チャンク 0**、ワーカー例外 139,920 回） | 301 |
| 90 | 1,129（**チャンク 0**、例外 339,920 回）→ 打ち切り | 301 |
| 100 | — | 291 |
| 150 | — | 321 |
| 160〜190 | — | 391〜401 |
| 200 | — | 311 |
| 220 | — | **339**（RSS 1,425 MB、ワーカー例外 0、所要 4,533 s） |

- ベース：**約 78 サイクルで世界が読み込めなくなる**（`RangeError: Set maximum size exceeded` が以降のすべてのチャンク生成で発生し、
  catch で握りつぶされたまま無限に再試行）。ヒープは 1.13 GB で止まるが進行不能。元の報告（約 200 サイクル・2,018 MB で OOM）とは
  失敗の形が異なるが、同じ保持経路による（どちらが先に来るかはサイクルあたりの新規 quart 数とヒープ上限で決まる）。
- 最終版：**220 サイクル完走**、ヒープは 290〜401 MB の範囲で上下し単調増加なし（サイクル 160〜190 の山はその地域のキャッシュ
  エントリが大きいためで、200 で 311 MB に戻る）。サイクルあたり約 20.6 s で一定（後半に遅くならない）。
- 最終版で残る緩やかな増加（サイクル 30→70 の差分）は、上限付きキャッシュの充填（`_mineshaftStarts` ≤20000、`swampHutCache` ≤4096、
  `biomeCache` ≤30000 など）と、保存されるべきゲーム状態（`beh.populated`＝初回モブ配置済みチャンク、試練の間の vault/spawner 登録）。
- 速度：スポット生成の単体時間は修正前後で同等（13.1 s / 13.3 s、最終 12.3 s）。サイクルあたり時間はベースより長い（ベース初期 約
  13〜20 s、最終 約 20 s）。主因は (a) 帯水層の修正で乾いた洞窟に敵対モブが湧くようになりモブ AI が増えたこと（バニラどおりの挙動、
  1 体あたり約 0.5 ms/tick）、(b) 装飾キャッシュを実効 4096→361 に絞った再計算。速度優先なら `workerCacheSizes` の deco 上限を
  上げればよい（生成結果は上限に依存しない）。

## A-2 モブ 50 体で約 5,237 tick から進まない

### 根本原因
例外・無限ループ・ハードキャップではなく、**プレイヤーの死亡でワールド全体が停止**していた。
`survival.ts` の死亡処理が `e.pause()` を呼び（`active=false`）、`Engine.frame` のワールド更新はすべて `active && ready` の中にあるため、
時間・天候・モブ・ブロック tick・レッドストーンが止まる。人がリスポーンを押さない長時間実行では**最初の死亡 tick で永久に止まる**。
バニラ 1.21.1 では `DeathScreen` はポーズ画面ではなく（`Screen.isPauseScreen()` が false）、統合サーバーはリスポーンまで tick を続ける。
また `MobHost.dead` が Engine から配線されておらず、モブの「死亡プレイヤーを狙わない」分岐（`mobs.ts` の `!!this.host.dead`）が働いていなかった。

### 修正
`Engine.tickLevelWhileDead`：死亡画面中は、プレイヤー固有の処理（入力・移動・空腹・採掘）以外のレベル処理（時間/日付、天候、
シミュレーション、スカルク触媒、モブ、農業、World121、技術ブロック、爆発キュー、レッドストーン）を継続。`mobs.host.dead` を配線。

### 計測（`a2-mobs.ts`、モブ 50 体＋自然湧き、サバイバル normal、6,000 フレーム）

| | 死亡 | ワールド tick（`mobs.timeline×20`） |
|---|---|---|
| ベース | 約 160 tick で死亡 | **約 160 で停止**（以降 5,800 フレーム進まず、例外 0） |
| 最終版 | 約 100 tick で死亡 | **6,097 / 6,000 フレーム**（死亡後もモブ・時間が進む、例外 0） |
| 対照：ベース＋無敵（GOD） | 死亡なし | 10,500 tick まで停止なし（例外 0、1 tick 20〜49 ms） |

元の 5,237 は元ハーネスでの死亡 tick と考えられる（死亡時刻は湧き・乱数に依存するため同値の再現はできない）。

## A-3 10 万 tick がスポーン有効だと完走しない

### 根本原因
A-2 と同じ：スポーン有効では夜に敵対モブが湧き、プレイヤーが死亡した時点でワールドが停止する。
スポーンのコスト・エンティティ蓄積・リークではないことを対照実験で確認（ベース＋無敵＋スポーン有効で 10 万 tick 完走、ヒープ 157 MB で平坦）。
修正は A-2 と同一。加えて A-1 の 5（未ロードチャンクのモブを tick しない／スポーンをティッキング中のチャンクに限定）により、
長時間実行でもモブ数・1 tick の時間が増えない（最終実行：モブ 44〜49 体、13〜22 ms/tick で一定）。

### 計測（`a2-mobs.ts`、追加モブなし、10 万フレーム）

| 条件 | ベース | 修正後 |
|---|---|---|
| spawnEnv 有効 | 死亡で **10,308 tick で停止**（未完了） | **100,102 tick 完了**、モブ 44〜49 体で安定、heap 137 MB。この最終実行では死亡しなかったが、途中版（同じ死亡時処理）では約 1.1〜1.5 万 tick で死亡後も 100,104 tick まで継続 |
| spawnEnv = null | 今回の実行では簡易スポーナーの敵に倒され **47,807 tick で停止**（元報告では完走。死亡するかは乱数次第） | **100,100 tick 完了**（死亡なし）、heap 130 MB |
| 対照：spawnEnv 有効＋無敵 | **100,098 tick 完了**、heap 148→157 MB | — |

---

## Part B — 計測方法

`scripts/parity/hardprobs2/cmp.ts`：`new Terrain(seed, 'overworld', {vanilla:true})`（`t.seed64` を使用）、
`content.ts` と `content121.ts` を先に import、ID を `& 4095` でマスクしブロック名で比較（cave_air/void_air→air、grass→short_grass）。
バニラ真値は公式 server.jar で `forceload` して生成したワールド（全チャンク `Status=minecraft:full` を確認）。
**同じ範囲を 2〜3 回独立に再生成**し、ワールド同士の差（＝バニラの非決定性の床）と、全リジェネが一致するのにクローンだけ違う「安定差」を出す。

### 測定領域について（正直な注記）
課題文の数値（cherry 15,722、99999999 96,649、seed 42 36,716、V49 6,419）の測定領域・手順は同梱資料に無く、同じ値は再現できなかった。
本報告ではベース round43 を同じ手法で**測り直した値**を「修正前」とする。V49 は `scripts/parity/checks/check_v49.mjs` の範囲
（-36..-30 × -19..-13）、village_taiga は `structures-vs-server` の構造関連差（ベース 157〜167 で課題の「162」と一致）。
桜・鍾乳洞・ディープダークは、シード 849281 で最も近い出現地点の 16×16 チャンクを使用（`findbiome.ts` / `findcherry.ts`）。

### 見つけて直した一般則の不具合（2 件）

1. **オーバーワールドの帯水層が常に無効**（`NoiseChunkGenerator.doFill`）
   `const aqEnabled = Boolean(settings.aquifersEnabled)` だが、`NoiseGeneratorSettings` にそのフィールドは無く（実体は
   `aquifers: AquiferConfig | undefined`）、常に false。そのため帯水層（`NoiseAquifer.computeSubstance`）を通らず、
   **海面（y=63）より下の洞窟がすべて水**、障壁（barrier）も乾いた/溶岩の帯水層も無かった。
   切り分け：密度値・帯水層の入力（12 セルの中心と状態）は旧版 v4 と完全一致し、新規に作った NoiseAquifer はバニラどおり
   「障壁」「空気」を返すのに、生成チャンクでは水になる → `doFill` の分岐が帯水層を使っていないことを特定。
   修正後、ノイズ段・カーバー段とも旧版（帯水層が正しかった版）と差 0。
2. **`Mth.getSeed` の x 項**（`deepslate/math/Util.ts` の `getSeed` / `getSeedU32`）
   公式 jar のバイトコード（`ayo.b(III)J`）は `iload_0; ldc 3129871; imul; i2l` ＝ **int 乗算でオーバーフローしてから long 化**。
   クローンは 64 bit で計算しており、|x| > 686 のすべての位置乱数（岩盤の床、深層岩の勾配、帯水層セル中心など）がずれていた
   （構造物用の `struct/javaRandom.ts` は既に `Math.imul` で正しかった）。スポット範囲（|x| ≤ 128）には影響しない。

### 結果（クローン vs バニラ 各リジェネ、床＝バニラ同士）

| 項目 / 範囲 | 修正前（ベース） | 修正後 | バニラ床（リジェネ間） | 判定 |
|---|---:|---:|---:|---|
| 849281 スポット -8..7（参考） | 201,522〜201,612 | **5,910〜5,926** | 2,140 | 残りはサーバー稼働中の流体（water→air 1,276 等） |
| **B-1** 桜 104..119 × -36..-21 | 956,217〜957,097 | **128,654〜130,708** | 17,057〜27,692 | 床超過。残差の主因は B-2（鍾乳石）と sculk |
| **B-2** 鍾乳洞 -3..12 × -49..-34 | 1,203,090〜1,206,661 | **53,247〜57,699** | 16,629〜31,058 | **未解決（実装差）**：下記 |
| **B-3** ディープダーク 19..34 × -33..-18 | 652,604〜656,514 | **21,830〜25,841** | 6,905〜12,214 | 床超過は小。sculk はほぼ床（下記） |
| **B-4** 99999999 スポット -8..7 | 607,616〜629,559 | **433,383〜452,592** | 305,403〜346,308 | 床超過。マングローブと鍾乳石 |
| **B-5** V49 -36..-30 × -19..-13 | 70,144〜70,950 | **5,508〜7,123** | 1,080〜2,050 | 床に接近 |
| **B-5** village_taiga（構造関連差） | 157〜167 | **14〜28** | — | 一致率 96.70% → 99.45% |
| **B-5** seed 42 スポット -8..7 | 571,936〜582,669 | **110,149〜119,622** | 95,146〜109,003 | 床の上端付近（安定差 45,445） |

ブロック種ごとの不一致率（クローン vs バニラ / バニラ同士）で非決定性かどうかを判定した：

| ブロック | 領域 | クローン | バニラ同士 | 判定 |
|---|---|---:|---:|---|
| dripstone_block | 鍾乳洞 | 43.5% | 2.7% | **実装差**（非決定性ではない） |
| pointed_dripstone | 鍾乳洞 | 73.2% | 4.1% | 同上 |
| dripstone_block | 桜領域 / 99999999 | 40.0% / 36.1% | 4.3% / 2.0% | 同上（x に依存しない＝量の違いだけ） |
| sculk / sculk_vein | ディープダーク | 8.4% / 23.3% | 6.3% / 17.6% | 床に近い（既判定の sculk 床と同種） |
| mangrove_leaves / roots / log | 99999999 | 48% / 61% / 66% | 34% / 43% / 48% | バニラ自体が大きく非決定的だが、クローンはそれを上回る |

- **B-2（未解決・根拠付き）**：クローンは鍾乳石ブロックをほぼ同量置く（鍾乳洞領域：一致 4,805、バニラのみ 3,702、クローンのみ 4,305）が
  位置がずれる。床の 10 倍の不一致率なので非決定性ではない。原因の特定には `dripstone_cluster` / `large_dripstone` /
  `pointed_dripstone` を 1 つずつ有効にしたデータパックでのバニラ生成（`scripts/parity/mkfeaturepack.py`）による分離が必要で、
  今回の時間内には行っていない。
- **B-3**：sculk は床に近い。残る安定差 17,898 は地表のトウヒ・雪（2,404 + 2,130 + 1,846 + 1,531）と鉱石・石の塊の順序差が中心。
- **B-4**：床を 9〜11 万上回る。マングローブ（バニラ自体が 34〜48% 不一致）と鍾乳石（B-2）。B-2 解決後に再評価が必要。
- 「Do NOT chase」の既判定項目（-555555555 ネザー、1234567890、古代都市、sculk 拡散、seed 8 鉱石）には触れていない。

### スポットアンカー（意図的な変更）

| | 修正前 | 修正後 | バニラ（2 リジェネ） |
|---|---:|---:|---:|
| Overworld 非空気（849281, 16×16） | 8,353,771（sha `c95493e9…`） | **8,219,576**（sha `074db499…`） | 8,220,573 / 8,220,605 |
| Nether 非空気 | 389,038（sha `fd8e8639…`） | **389,038**（sha 同一） | — |

オーバーワールドの変化（−134,195）は帯水層修正で乾いた洞窟が空気に戻った分で、バニラとの差は +133,166 → −1,013 に縮小。
ネザーは帯水層無効の設定なので不変。`getSeed` 修正はスポット範囲に影響しない。

### テスト期待値の変更（旧 → 新、根拠）
- `docs/world-generation.sha256`（`test-java121-audit.ts` の「worldgen files match … bit-for-bit」が参照する台帳）
  - `src/world/terrain.ts`: `7411cdb5…` → `26ecf4bd…`（A-1 のキャッシュ修正。生成結果は sha 一致で不変を確認）
  - `src/world/deepslate/worldgen/NoiseChunkGenerator.ts`: `4340d581…` → `bc850218…`（帯水層の有効化。根拠＝公式 server.jar で
    生成した 849281 / 42 / 99999999 / 3 領域との比較で差が大幅に縮小、旧版で検証済みの帯水層挙動と差 0）
- それ以外のテストは変更していない。

---

## 最終確認

- `tsc --noEmit`：既知の 2 件のみ
  ```
  src/entities/behaviors.ts(1244,39): error TS6133: 'explosionDamage' is declared but its value is never read.
  src/game/survival.ts(2082,155): error TS2345: Argument of type '(m: { species: string; group: { position: { distanceTo: (p: unknown) => number; }; }; }) => boolean' is not assignable to parameter of type '(value: Mob, index: number, array: Mob[]) => unknown'.
  ```
- 監査（修正後ツリー）：test-vanilla-parity-strict **40/40**、test-java121-audit **31/31**、test-advancements-audit **5/5**、
  test-advancements-51 **2/2**、test-model-audit **312/0**、test-living-world **19/19**、test-render-batching **11 PASS**。
- 追加で実行（最終ツリーとベースを同条件で比較）：test-survival / test-mobs / test-world-ticks / test-gameplay / test-m6-engine-commands /
  test-mob-audit はベース・最終とも PASS。test-m4-mobs はベース・最終とも同じ既存の assertion で FAIL（同一出力）。
  test-performance はベース・修正後とも同じ項目（単一チャンク生成時間、負荷下）で FAIL（既存・負荷依存）。test-save-load-soak はベース・修正後とも同じ既存 FAIL（`roundtrip: weather & WeatherCycle`）の後、
  12,000 tick ソーク部で 1,200 s のタイムアウト（負荷下）— 両者同一の挙動。
- 補足：java121-audit の「100k rayAABB < 50ms」は CPU 飽和中に 1 度 96.7 ms で落ちたが、負荷が下がった状態の再実行で PASS。

## 成果物
- `minecraft-121-hardprobs2-20261120.zip`：**480 エントリ**（ベース 450 + 新規 30：`scripts/longsession/` 15、`scripts/parity/hardprobs2/` 15）、
  SHA-256 **`99ebd461d133c0ac6b22d0a3bfdc12d6672dade6df12f4542641c1ff930a2c3c`**。レイアウトはベース zip と同じ（ルート直下にプロジェクト、
  ディレクトリエントリなし、ベースの 450 ファイルはベースと同じ順序）。
- 展開後の検証：`tsc --noEmit` 既知 2 件のみ、スポット OW 8,219,576（sha `074db499…`）。
- ソース差分（ベース → 最終、`src/` と `docs/` のみ）：`hardprobs2-src.diff`（このブランチに同梱）。

## 未解決・注意点（まとめ）
- **B-2 鍾乳石**：決定的な実装差（クローン不一致率 36〜44% vs バニラ同士 2〜4%）。原因の特定は地物単位の分離生成が必要で、今回は未着手。
  B-1（桜領域）と B-4 の床超過の一部もこれが原因。
- **B-4 マングローブ**：バニラ自体の非決定性が大きく（34〜48%）、クローンはそれをやや上回る（48〜66%）。3 リジェネでは床内とは言えない。
- **B-3**：sculk はほぼ床。地表のトウヒ・雪の順序差などで床を約 1 万上回る。
- 課題文記載の「修正前」の数値（15,722 等）は測定領域が不明で再現できず、同じ手法で測り直した値で報告した。
- A-2/A-3 の元の tick 値（5,237 等）は元ハーネスの死亡 tick で、同値の再現はしていない（死亡時刻は乱数依存）。
- 死亡中のレベル tick は、プレイヤー固有の処理を止めて Engine の主要なワールド系（時間・天候・シミュレーション・モブ・農業・World121・
  技術ブロック・レッドストーン）を回す。それ以外の副次的な処理（パーティクル以外の演出、ステーション UI など）は死亡中は止まったまま。

