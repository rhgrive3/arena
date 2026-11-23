# 難題2件 hardprobs-20261123 報告（サンゴの乾き疑惑／セーブ・ロードのヒープじわ増え）

- ベース：`base-round57-20261123.zip`（598 エントリ、SHA-256 `1d650cd27373e6e499967a14dd3a71a1e7340adb2d7272a67133ddddb5544090`、受け取り時に一致を確認）。COMBINED2 のヒープ修正は入っていないベースなので、基準値はすべてこのベースで測り直しました。
- 納品物：`minecraft-121-hardprobs-20261123.zip`（修正済みツリー全体）、本ファイル、`logs/`（測定の生ログ）。ログの対応は末尾の「納品物」にあります。

## 要約

**タスクA（サンゴ）：実装の誤りでした。修正済みです。**
- 29,560 件の「濡れていない」は、そのまま再現しました（seed 849281、walk 4,000→5,000 区間のサンゴ礁 306 チャンク）。内訳は、壁ファン 21,821・ファン 3,037・サンゴ 3,052 が **waterlogged なしで生成されていた**もの、サンゴブロック 1,650 が隣に水がなかったものです。このブロックのうち 1,545 は「隣の植物型サンゴが waterlogged でなかった」ため、残り 105 は「水に接していない生成ブロックを、バニラにない読み込み時の判定で拾っていた」ためでした。
- 実プレイでは、**サンゴ礁に近づいて読み込んだ 3〜5 秒後に、サンゴ・ファン・壁ファンが 1 つ残らず枯れていました**（測った 54 チャンクで 3,707 個、続いてサンゴブロック 247 個）。
- バニラ 1.21.1 の規則どおりに直しました。生成時は既定状態 WATERLOGGED=true で置きます。濡れ判定は `scanForWater` と同じにしました。枯死判定の予約は設置・隣接変化のときだけにし、予約はチャンクが未ロードの間も保持します。修正後の予約は 0 件、ゲーム内 5 分ティックしても枯死は 0 です。
- 生成の差分はサンゴ植物型の waterlogged ビットだけでした（7,077 チャンク中 37,034 セル。サンゴブロックを含む他のブロックの変化は 0）。指定アンカー 4 本はベースと完全一致です。

**タスクB（セーブ／ロード）：エンジンのリークではありませんでした。エンジンは変更していません。直したのは計測側です。**
- 500 回で +1.3〜1.5 MB のじわ増えと、`dimensionStores` が OW 77・Nether 96・End 100 になることは再現しました。
- dimensionStores の件数は、ポータルの枠とエンドの足場（ちょうど 100）という**ワールド状態**です。ポータルを通ったときに一度だけ増え、その後の 2,000〜5,000 回では 1 件も増えません。容疑の本命ではありません。
- スナップショット差分で 1 回ごとに増えていたのは、(1) 計測ハーネスが終了済みのワーカーを放さないこと（1 回 2 個）と、(2) V8 の JIT コードだけでした。最適化コンパイラを止めた 5,000 回では、傾きが −0.004 MB / 1000 回、タイトルに戻ったときのヒープが 1,000 回目 107.51 → 5,000 回目 107.55 MB で、平らです。
- 修正後のツリーで、読み込みごとにフレームを回すセーブ→ロードを 5,000 回行いました。`dimensionStores` は 77/97/100 のまま、arrayBuffers は 75.09 → 75.11 MB、heapUsed の傾きは +0.20 MB / 1000 回（約 0.2 KB / 回）でした。この残りは上記の JIT 分で、最適化コンパイラを止めると 0 になります。
- 計測側の誤り 2 点を直しました。`inproc-worker.mjs` の `terminate()` と、ベースでは起動時点で失敗していた `test-save-load-soak.ts` です。

## タスクA：サンゴの「濡れていない」疑惑

### A-1. 元の観察が何を測っていたか

- 出所は COMBINED2 の REPORT 3.6 (1) と 3.8 です。walk ソーク（seed 849281、1 サイクル 1 チャンク東へ移動、`START=4000` で 4,000→5,000 サイクル区間を再生）の全アンロード後センサスで、`Farming.coralDecayTimers` が 83 → 29,560 件に増えていました。
- この表は「チャンク走査（`Farming.scanChunk`）がサンゴを見つけ、`isCoralWet()` が偽を返したときに入れる、60〜100 ティック後の枯死判定の予約」です。つまり 29,560 は「**読み込み時点で実装の `isCoralWet()` が乾いていると判定したサンゴの位置の数**」です（同じ位置は 1 件にまとまります）。
- COMBINED2 ではヒープの観点で「ティックすれば表は空になる」ことだけを確認していました（`FARM_TICKS=120` で 0 件）。ただしその確認は **全アンロードの後** にティックしているため、予約はチャンク未ロード（`getCell` = -1）として何もせず消えていました。読み込まれたままティックしたらどうなるかは測られていませんでした。

### A-2. 再現（ベース）

同じ walk ソークを、予約が入るたびにその場で分類する計測フック付きで再実行しました（`scripts/heap/hardprobs/coral-soak.mts`、`CORAL=1 START=4000`、ログ `logs/taskA/base-walk-4000to5000-coral.jsonl`）。

- 予約数：**29,560 件**（COMBINED2 の数値と完全一致）。250 サイクルごとの推移は 0 → 0 → 83 → 29,560 → 29,560。
- 発生場所：seed 849281 の暖かい海のサンゴ礁 306 チャンク（多いのはチャンク (4564,2) 226 件、(4636,0) 219 件、(4560,2) 216 件、(4632,0) 197 件 …）。座標例：`(69388,50,30) brain_coral_wall_fan`、`(69388,51,31) tube_coral_fan`、`(69388,36,37) brain_coral`、`(72474,55,47) brain_coral`。

| 形 | tube | brain | bubble | fire | horn | 計 | 乾き判定の理由 |
|---|---:|---:|---:|---:|---:|---:|---|
| 壁ファン（`*_coral_wall_fan`） | 4,279 | 4,362 | 4,411 | 4,422 | 4,347 | **21,821** | 全件が状態 0（waterlogged ビットなし） |
| ファン（`*_coral_fan`） | 601 | 570 | 629 | 604 | 633 | **3,037** | 全件が状態 0 |
| サンゴ（`*_coral`） | 617 | 559 | 626 | 656 | 594 | **3,052** | 全件が状態 0 |
| サンゴブロック（`*_coral_block`） | 354 | 340 | 361 | 300 | 295 | **1,650** | 6 方向に水がない（うち 55 件は隣のチャンクが未ロード） |
| 計 | | | | | | **29,560** | |

### A-3. バニラ 1.21.1 との切り分け

| 項目 | バニラ 1.21.1 | ベース実装 | 判定 |
|---|---|---|---|
| 生成時の状態 | `CoralFeature.placeCoralBlock` は `corals` / `wall_corals` タグから選んだブロックを `defaultBlockState()` で置く。`BaseCoralPlantTypeBlock`（サンゴ・ファン・壁ファン、生死とも）の既定状態は **WATERLOGGED=true** | `vanillaDecoration.ts` の `randomOfTag()` がブロック ID だけを返し、状態 0（waterlogged なし）で置いていた | **実装の誤り** |
| 濡れ判定（植物型） | `BaseCoralPlantTypeBlock.scanForWater`：WATERLOGGED、**または 6 方向のどこかに水の流体** | 自分の waterlogged しか見ない | **実装の誤り** |
| 濡れ判定（ブロック） | `CoralBlock.scanForWater`：6 方向のどこかに水の流体（waterlogged ブロックも流体は水） | 同じ | 一致 |
| 枯死判定の予約 | 設置時（`getStateForPlacement` / `onPlace`）と隣接変化（`updateShape`）だけ。サンゴは `isRandomlyTicking` ではなく、チャンクの読み込みでは何も予約されない。生成中の `setBlock` は隣接更新もしない | 上記に加え、**チャンク読み込みのたび**（`scanChunk`）と**ランダムティック**（kind 17）でも予約していた | **実装の誤り**（生成されたままのサンゴまで判定対象になる） |
| 予約済み判定の保持 | 予約ティックはチャンクと一緒に保存され、再読み込み後に実行される | 予約時刻にチャンクが未ロードだと、何もせず予約を捨てていた。また未ロードの隣接位置への更新でも予約を消していた | **実装の誤り** |

結論：**計測の誤りではなく、実装側の問題です。** 観察の 94.4%（27,910 件）は「生成されたサンゴ・ファン・壁ファンが waterlogged でない」ことそのものです。残り 1,650 件のサンゴブロックのうち 1,545 件は、隣の植物型サンゴが waterlogged でなかったために乾いて見えたものです（生成だけ直すと消えることを A-6 で確認）。最後の 105 件は水に接していない生成ブロックで、バニラなら読み込み時に判定されず生き続けるものを、実装が読み込み時の予約で拾っていました。

### A-4. 実プレイへの影響（修正前）

walk ソークの読み込み経路で、プレイヤーをサンゴ礁（チャンク 4560〜4566 付近）に置いて 54 チャンクを読み込んだまま、ゲームループと同じく `Farming.tick` を回しました（`LIVE_TICKS`、ログ `logs/taskA/base-live-*.jsonl`）。

| 経過 | 生きている サンゴブロック | 壁ファン | サンゴ | ファン | 死んだサンゴ類 |
|---|---:|---:|---:|---:|---:|
| 読み込み直後 | 4,807 | 2,898 | 400 | 409 | 0 |
| 200 ティック（10 秒）後 | 4,560 | **0** | **0** | **0** | 3,954（壁ファン 2,898・サンゴ 400・ファン 409・ブロック 247） |
| 6,000 ティック（5 分）後 | 4,560 | 0 | 0 | 0 | 3,954 |

- **このままだと、暖かい海のサンゴ礁は、プレイヤーが近づいて読み込んだ 3〜5 秒後に、サンゴ・ファン・壁ファンが 1 つ残らず枯れたサンゴに変わります。** 対象は読み込まれたすべての生成サンゴ礁です（どのシードでも同じ生成コードを通ります。seed '42' でも同じことを A-6 で確認）。さらに、水に接しておらず、隣が waterlogged でない植物型サンゴなどだけだったサンゴブロック（この範囲で 247 個、5.1%）も枯れます。
- 枯れたものは編集として保存されるので、二度と戻りません。
- 見た目にも、waterlogged でないサンゴのマスは水が描かれず（メッシャーは状態ビット 3 で水を描く）、海中に空気の穴が開いて見えます。

### A-5. 修正（一般ルール）

| ファイル | 変更 |
|---|---|
| `src/world/vanillaDecoration.ts` | `randomOfTag()` が「タグから選んだブロックの既定状態」を返すようにした（`defaultStateCell()`）。既定状態が WATERLOGGED=true のブロック＝名前が `_coral` / `_coral_fan` / `_coral_wall_fan` で、waterlogged を状態ビット 3 で持つもの（生死とも）を表で求め、ビット 3 を立てる。その他のブロック（`coral_blocks` など）は従来どおり状態 0。 |
| `src/systems/farming.ts` | (1) `isCoralWet()`：植物型は「waterlogged、または 6 方向に水の流体」（`BaseCoralPlantTypeBlock.scanForWater`）。ブロックは従来どおり。 (2) サンゴをランダムティックの対象から外し、`scanChunk` での予約をやめた（予約は `register()` ＝設置・隣接変化と、waterlogged 変化イベントだけ）。 (3) `scheduleCoralCheck()` は未ロードの位置（`getCell` < 0）では何もしない。`tick()` は予約時刻にチャンクが未ロードなら予約を残し、読み込まれた後に実行する。 |
| `docs/world-generation.sha256` | `vanillaDecoration.ts` の行を再計算（HANDOVER の手順どおり）。 |
| `scripts/test-coral-decay.ts`（新規） | 上の規則を 18 項目で検証（生成リーフが全部 waterlogged、乾いたブロックは 60〜100 ティックで枯れる、水や waterlogged の隣は生存、隣に水のある非 waterlogged ファンは生存、水を取り除くと枯れる、チャンク読み込みとランダムティックでは予約しない、未ロード中は予約を保持し再読み込み後に実行）。ベースでは 8 項目が失敗し、修正後は 18/18 合格。 |

### A-6. 修正前後の測定

**予約数（walk 4,000→5,000、同じソーク）**

| | 予約（乾き判定）件数 | 内訳 |
|---|---:|---|
| ベース | 29,560 | 壁ファン 21,821・ファン 3,037・サンゴ 3,052・ブロック 1,650 |
| 生成の修正のみ（途中段階） | 105 | すべてサンゴブロック（水にも waterlogged ブロックにも接していない。うち 9 件は隣のチャンクが未ロード） |
| 最終（生成＋判定＋予約の規則） | **0** | 250 サイクルごとの推移も 0 → 0 → 0 → 0 → 0 |

**実プレイ（同じサンゴ礁、54 チャンク読み込みのままティック）**

| | 200 ティック後に枯れた数 | 6,000 ティック後に枯れた数 |
|---|---:|---:|
| ベース | 3,954（植物型 3,707 全部＋ブロック 247） | 3,954 |
| 生成の修正のみ | 15（隣接水のないブロック） | — |
| 最終 | **0** | **0** |

別シードでも同じことを確かめました。seed '42' の暖かい海（チャンク (−78〜−72, −125) 付近、座標 z = −2000 の列を歩かせて 54 チャンク読み込み）では、ベースは予約 127 件で、200 ティック後に植物型 123 個（壁ファン 97・ファン 17・サンゴ 9）が全部枯れ、サンゴブロックも 4 個枯れました。修正後は予約 0 件、枯死 0 です（`logs/taskA/{base,fix}-live-ticks-seed42-reef.jsonl`）。

**生成アンカー（ブロック単位の差分）**

| 範囲 | チャンク | 非空気ブロック数（前→後） | 変化したセル | 変化の種類 | サンゴ類の状態ビット以外の変化 |
|---|---:|---|---:|---|---:|
| spot seed 849281 OW（-8..7 × -8..7） | 256 | 8,219,576 → 8,219,576 | 0 | — | 0 |
| seed 849281 リーフ周辺（4540..4660 × -3..3） | 847 | 29,209,265 → 29,209,265 | 33,358 | すべて `*_coral[_fan/_wall_fan][0] → [8]` | **0** |
| seed 849281 walk 全区間（3995..5005 × -3..3） | 7,077 | 233,682,615 → 233,682,615 | 37,034 | すべて `*_coral[_fan/_wall_fan][0] → [8]`（15 種類） | **0** |
| seed '42' 暖かい海（-95..-60 × -140..-115） | 936 | 29,420,295 → 29,420,295 | 13,293 | すべて `*_coral[_fan/_wall_fan][0] → [8]`（15 種類） | **0** |

- 差分一覧（1 セル 1 行、座標・前・後）は `logs/taskA/diff-849281-*.tsv`。サンゴブロック（`*_coral_block`）を含め、他のブロックは 1 つも変わっていません。ブロック ID も変わらず、変わったのは植物型サンゴの waterlogged ビットだけです。
- 指定アンカー 4 本はすべてベースと完全一致です（このアンカー範囲には暖かい海のサンゴ礁がないため）。

| アンカー | 期待値 | ベース | 修正後 |
|---|---|---|---|
| spot 849281 OW | 8,219,576 / `074db499…` | 8,219,576 / `074db499da83…` | 8,219,576 / `074db499da83…` |
| spot 849281 Nether | 389,038 / `fd8e8639…` | 389,038 / `fd8e8639dd8d…` | 389,038 / `fd8e8639dd8d…` |
| 決定性 '42' OW | 8,183,835 / `65a84067…` | PASS（2 回一致） | PASS（2 回一致） |
| 決定性 '42' Nether | 431,493 / `4054d03e…` | PASS（2 回一致） | PASS（2 回一致） |

### A-7. 残した差（今回は変更していないもの）

- 壁ファンの向き（FACING）：バニラは置いた方向を向けますが、この実装のメッシャーは壁ファンの向きを描画しないため、状態に入れても見た目は変わりません。濡れ判定にも関係しないので、今回は触れていません。
- 同じ `placeCoralBlock` の海のピクルス：バニラは個数 `nextInt(4)+1` を設定しますが、実装は乱数だけ消費して個数 1 で置いています。サンゴ以外のブロックを変えないという条件のため、記録だけにとどめます。

## タスクB：セーブ／ロード繰り返しでのヒープじわ増え

### B-1. 再現の方法

- 観察元は、実際の `Engine` を組み立ててフレームを回す `scripts/longsession` のハーネス（ワールド ID `prog-harness`）です。同じハーネスで、セーブ→ロードを繰り返す計測 `scripts/heap/hardprobs/saveload-soak.mts` を作りました。
  - 準備：seed 849281・サバイバル・描画距離 2 で読み込み、**ネザーポータルで往復 → エンドポータルで入場 → オーバーワールドへ戻る**。これで「ポータル生成に伴う編集」を観察と同じ形で作ります。
  - 1 回分：`e.save()` → `Storage.loadSave(id)` → `e.start(meta, save)`（ゲーム内「ワールドを開く」と同じ経路）→ フレーム 3 回（`FRAMES=3`、ゲーム内 0.15 秒。読み込んだ直後にチャンク生成・モブ・ティックが動く）。`FRAMES=0` は描画フレームを挟まない純粋な save→load です（イベントループは 1 回ずつ回します）。
  - 計測：強制 GC を 2 回行った後の `heapUsed`。`title()`（「保存してタイトルへ」と同じ。全チャンクを解放）の後の値を「クリア後」とします。
- 観察の `dimensionStores` の件数に相当する値（各次元の編集数）も毎回記録しました。

### B-2. 再現結果（ベース）

**dimensionStores**：ポータルで作られた編集は、オーバーワールド 15〜18 → 76〜82（ネザーポータルの枠と周りの空気）、ネザー 71〜96（地形で変わる）、エンド **100**（黒曜石 5×5 の足場＋上 3 段の空気＝25＋75）でした。観察の「Overworld 2→62 / Nether 60 / End 100」と同じ形です。**この件数はポータルを通った時点で決まり、その後のセーブ→ロード 2,000〜5,000 回では 1 件も増えません**（下の表の全行で一定）。

**heapUsed（ベース、元のハーネス、FRAMES=3、2,000 回）** `logs/taskB/base-frames3-2000.jsonl`

| 回数 | 250 | 500 | 750 | 1,000 | 1,250 | 1,500 | 1,750 | 2,000 | クリア後 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| heapUsed (MB) | 136.08 | 136.61 | 136.98 | 137.25 | 137.15 | 137.39 | 137.71 | 137.70 | 137.29 |
| dimensionStores（OW/N/E） | 77/96/100 | 同 | 同 | 同 | 同 | 同 | 同 | 同 | — |

- 最小二乗の傾きは 0〜2,000 回で +0.99、500〜2,000 回で +0.66、1,000〜2,000 回で **+0.43 MB / 1000 回**です。最初の 500 回で +1.3〜1.5 MB 増え（別の 500 回計測 `base-frames3-500.jsonl` では 25→500 回で 134.06→135.55 MB）、その後は鈍化します。観察の「500 回で +3.53 MB」と同じ向きのじわ増えを再現しました（絶対値の違いは、観察が 1 回目の読み込み直後からの暖機を含むことなど、計測の起点の違いと考えます）。

### B-3. 何が増えているか（スナップショット差分と保持経路）

| 区間 | 道具 | 増えたもの | 判定 |
|---|---|---|---|
| ベース FRAMES=3、50→250 回 | `snapdiff.cjs`（型別）・`ownerdiff.cjs`（保持元別）・`countctor.cjs`（個数） | 合計 +0.70 MB。うち V8 のコード関連（code 262 KB、deopt data 101 KB、TrustedFixedArray 91 KB、コード用 WeakArrayList 85 KB、relocation info 83 KB …）が約 0.65 MB。`InProcWorker` が 100 → 500 個（**1 回 2 個**）。保持元別では、モブの出入り（±50 KB）と `_mineshaftStarts`（上限つき）程度で、1 回ごとに増え続けるものはない | JIT と計測ハーネス |
| 修正ツリー FRAMES=3、500→2,000 回 | 同上＋コンテナ棚卸し（`introspect.ts`、Engine / MobManager / World121 / 地形を深さ 4 まで） | 合計 +0.75 MB。アップロード待ちキュー +334 KB とチャンク表 −192 KB（スナップショットの瞬間の差、一時的なもの）、メソッドの JIT コード、`Terrain._mineshaftStarts`（上限 20,000 件のキャッシュ）+40 KB。**件数が増えたコンテナは 0 個** | 保持の増加なし |
| ベース FRAMES=3、200→2,000 回 | コンテナ棚卸し | `mobs.materials` / `mobs.litMats` が 7→8（モブの種類で有限） | 保持の増加なし |
| 修正ツリー FRAMES=0、1,000→5,000 回 | `snapdiff.cjs` | 合計 +1.31 MB。**ほぼすべて V8 のコード関連**（code 572 KB、deopt data 205 KB、TrustedFixedArray 180 KB、relocation info 170 KB、コード用 WeakArrayList 97 KB …）。JS のオブジェクト・Map・配列は増えていない | JIT |

- **容疑の `dimensionStores` は本命ではありません。** `Engine.startFrom()` は読み込みのたびに `this.dimensionStores = {}` で作り直し、セーブの `dimensions` から中身を詰め直します。古いものはどこからも参照されません。スナップショットで数えると、`TrackedEditMap` は 500 回目 4 個・2,000 回目 4 個で同じでした（`Engine` 1・`Terrain` 3・`MobManager` 1・`World121` 1・`Farming` 1 も同じ。`scripts/heap/hardprobs/countctor.cjs`）。件数の増加は「ポータルを作った」という**ワールド状態の増加**で、セーブに入るべきもの（ポータルが消えたら困る）です。量も 1 回きりで、繰り返しでは増えません。
- 増えていた `InProcWorker` は**計測ハーネス側の誤り**です。エンジンはワールドを切り替えるとき、重い初回ジョブ中のワーカーを新しいものに差し替えて `terminate()` します（`Engine.replaceStaleWorkers`、実ブラウザではスレッドごと解放）。ところが `scripts/longsession/inproc-worker.mjs` の `terminate()` は空で、作ったワーカーを静的配列 `InProcWorker.all` に入れたまま放さないため、ハーネスの中でだけ 1 回 2 個ずつ溜まっていました。
- 残る増加（+0.2〜0.4 MB / 1000 回）は V8 の最適化コードです。次の対照実験で確かめました。

### B-4. 対照実験：JIT を止めると傾きは 0 になる

同じ純粋 save→load（FRAMES=0）5,000 回を、最適化コンパイラを止めて（`--no-opt --no-maglev --no-sparkplug`）実行しました。`--jitless` は Node 内部の WebAssembly と衝突して起動しないため、この組み合わせにしました。

| 条件（修正ツリー、FRAMES=0、5,000 回） | 1,250〜5,000 回の傾き | クリア後（タイトル）200 回目 → 1,000 → 5,000 回目 |
|---|---:|---|
| 通常（JIT あり） `fix-frames0-5000-title.jsonl` | +0.307 MB / 1000 回 | 131.79 → 132.12 → 133.29 MB |
| 最適化コンパイラなし `fix-frames0-5000-noopt.jsonl` | **−0.004 MB / 1000 回** | 110.02 → **107.51 → 107.55 MB**（4,000 回で +0.04 MB、1 回あたり約 10 バイト） |
| 参考：ベース・元ハーネス・JIT あり `base-frames0-5000.jsonl` | +0.328 MB / 1000 回 | — |

アプリ（エンジン・ワールド状態・キャッシュ）が保持し続けているものはありません。JIT ありで残る傾きは、V8 が関数を最適化し直すたびに作るコードオブジェクトの分で、アプリのデータとは関係しません。

### B-5. 結論と対処

- **実装側（エンジン）のリークではありません。** セーブ／ロードの経路で、繰り返しに比例して増える保持は見つかりませんでした。dimensionStores の件数はポータル生成によるワールド状態で、増えてよい（増えるべき）ものです。量は一定で、繰り返しでは増えません。
- 観察された「じわ増え」の中身は、(1) 最初の数百回の暖機（JIT コード、上限つきキャッシュの充填）、(2) 計測ハーネスが終了済みワーカーを保持していたこと（1 回 2 個）、(3) V8 の最適化コード、です。
- **エンジンのコードは変更していません**（タスクの指示どおり、無理にコードを変えない）。直したのは計測側の 2 点です。
  - `scripts/longsession/inproc-worker.mjs`：`terminate()` を実際の `Worker.terminate()` と同じにした（以後のメッセージを受けず、`InProcWorker.all` から外す）。
  - `scripts/test-save-load-soak.ts`：**ベースでは起動直後に失敗していました**（`TypeError: Cannot read properties of undefined (reading 'clear')`、engine.ts の `this.extraItemFrames.clear()`）。`Object.create(Engine.prototype)` で作るヘッドレスエンジンではクラスフィールドの初期化が走らないためで、同じ処理を共有ハーネス `scripts/lib/headless-engine.ts` は `e.extraItemFrames = new Map()` で済ませていました。同じ 1 行を足しました（テスト側の不具合で、エンジンの不具合ではありません）。

### B-6. 証明（修正ツリー、ハーネス修正後）

**(1) FRAMES=3（読み込みごとにチャンク生成・モブ・ティックが動く）、5,000 回、スナップショットなし** `logs/taskB/fix-frames3-5000.jsonl`

| 回数 | 500 | 1,000 | 1,500 | 2,000 | 2,500 | 3,000 | 3,500 | 4,000 | 4,500 | 5,000 | クリア後 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| heapUsed (MB) | 137.05 | 137.58 | 137.85 | 137.77 | 138.18 | 137.88 | 138.19 | 138.33 | 138.55 | 138.45 | 138.03 |
| arrayBuffers (MB) | 75.09 | 75.09 | 75.09 | 75.10 | 75.10 | 75.11 | 75.13 | 75.13 | 75.12 | 75.11 | 75.59 |
| dimensionStores（OW/N/E） | 77/97/100 | 同 | 同 | 同 | 同 | 同 | 同 | 同 | 同 | 同 | — |

- 傾き：0〜5,000 回 +0.34、1,250〜5,000 回 **+0.20**、2,500〜5,000 回 **+0.20 MB / 1000 回**（1 回あたり約 0.2 KB）。B-3・B-4 のとおり、この残りは V8 の最適化コードです。同じ条件で最適化コンパイラを止めると 0 になります（FRAMES=0 で確認、−0.004 MB / 1000 回）。
- arrayBuffers（チャンクデータなど）は 5,000 回で 75.09 → 75.11 MB と平らです。
- クリア後（`title()`）は 138.03 MB で、開始時のクリア後の値（144.48 MB、ポータル移動の直後で一時的なデータを含む）を下回りました。暖機後のクリア後どうしの比較は (3) の `TITLE_AT` 計測にあります。
- 所要 5,458 秒（約 1.5 時間）。

**(2) FRAMES=3、2,000 回（500 回目と 2,000 回目にスナップショットを取った回。スナップショットの書き出し直後に +1.4 MB の段差が出るため、傾きは 550 回以降で評価）** `logs/taskB/fix-frames3-2000.jsonl`

| 回数 | 250 | 500 | 750 | 1,000 | 1,250 | 1,500 | 1,750 | 2,000 | クリア後 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| heapUsed (MB) | 136.38 | 137.13 | 138.77 | 138.95 | 138.99 | 139.38 | 139.32 | 139.36 | 138.48 |

傾き：550〜2,000 回 +0.50、1,000〜2,000 回 +0.40 MB / 1000 回。コンテナ棚卸し 500→2,000 回で件数の増えたコンテナ 0 個。

**(3) FRAMES=0（純粋な save→load）、5,000 回** — B-4 の表のとおりです。JIT ありでは +0.3 MB / 1000 回で、タイトルに戻ったときのヒープは 1,000 回目 132.12 → 5,000 回目 133.29 MB でした（増分は B-3 の差分どおり V8 のコード）。最適化コンパイラなしでは −0.004 MB / 1000 回で、タイトルに戻ったときのヒープは 1,000 回目 107.51 → 5,000 回目 107.55 MB と同じです。

**(4) スイート**：`test-save-recovery`（220/220、150 回の生成→保存→読み込みで破損注入を含む）、`test-save-load-soak`（25/25、ベースでは起動時に失敗）とも合格。

## 共通の検証

### 1. 型検査

`npx tsc --noEmit`：ベース・修正後ともエラー 0（終了コード 0）。`logs/anchors/{base,fix}/tsc.log`

### 2. 生成アンカー（ベースで測り直して基準化）

| アンカー | PROMPT の値 | ベース（再計測） | 修正後 |
|---|---|---|---|
| spot seed 849281 Overworld | 8,219,576 / `074db499…` | 8,219,576 / `074db499da837bdf…` | 8,219,576 / `074db499da837bdf…`（一致） |
| spot seed 849281 Nether | 389,038 / `fd8e8639…` | 389,038 / `fd8e8639dd8d169c…` | 389,038 / `fd8e8639dd8d169c…`（一致） |
| 決定性 seed '42' Overworld | 8,183,835 / `65a84067…` | PASS（2 回一致） | PASS（2 回一致） |
| 決定性 seed '42' Nether | 431,493 / `4054d03e…` | PASS（2 回一致） | PASS（2 回一致） |

ログ：`logs/anchors/{base,fix}/{spot-ow,spot-nether,det42}.log`。アンカーの範囲外（seed 849281 のサンゴ礁）でのサンゴ限定の差分は A-6 のとおりです。

### 3. 主要監査とセーブ／ロード関連スイート（1 本ずつ実行）

`scripts/heap/hardprobs/run-suites.sh`。`test-save-recovery` は自身の先頭コメントの指示どおり `--import ./scripts/soak-worker-register.mjs` を付けて実行しました。ログ：`logs/suites/{base,fix}/`。

| スイート | ベース | 修正後 |
|---|---|---|
| `test-model-audit` | 合格 — Model audit: 312 passed, 0 failed | 合格 — Model audit: 312 passed, 0 failed |
| `test-render-batching` | 合格 — 11 render-optimisation checks passed. | 合格 — 11 render-optimisation checks passed. |
| `test-advancements-audit` | 合格 — AD_PASS=5/5 | 合格 — AD_PASS=5/5 |
| `test-advancements-51` | 合格 — 2/2 remaining advancements parity checks passed | 合格 — 2/2 remaining advancements parity checks passed |
| `test-living-world` | 合格 — 19/19 unified living-world checks passed | 合格 — 19/19 unified living-world checks passed |
| `test-vanilla-parity-strict` | 合格 — === SUMMARY: 40 passed, 0 failed === | 合格 — === SUMMARY: 40 passed, 0 failed === |
| `test-java121-audit` | 合格 — 31/31 Java 1.21 audit & optimization checks passed | 合格 — 31/31 Java 1.21 audit & optimization checks passed |
| `test-farming` | 合格 — 12/12 farming / pathfinding checks passed | 合格 — 12/12 farming / pathfinding checks passed |
| `test-world-ticks` | 合格 — 25/25 random tick / weather / time checks passed | 合格 — 25/25 random tick / weather / time checks passed |
| `test-coral-decay` | （ベースに無し） | 合格 — coral decay: 18 passed, 0 failed |
| `test-save-recovery` | 合格 — save recovery: 220 passed, 0 failed | 合格 — save recovery: 220 passed, 0 failed |
| `test-save-load-soak` | **失敗** — 起動時に TypeError（B-5） | 合格 — Save/Load & Soak audit: 25 passed, 0 failed |

`parity-strict`（`test-vanilla-parity-strict`）と `java121-audit`（`test-java121-audit`）はこのベースにあるので含めました。`test-java121-audit` は `docs/world-generation.sha256` の一致も検査します（vanillaDecoration.ts の行を更新済み）。

### 4. 回帰確認：`scripts/run-tests.sh` の 21 本（1 本ずつ）

`run-tests.sh` は最初の失敗で止まるため、`scripts/heap/hardprobs/run-19.sh` で 1 本ずつ実行しました。ログ：`logs/suites/run-tests-{base,fix}/`。

| スイート | ベース | 修正後 |
|---|---|---|
| `test-behaviors` | 失敗 — 12/14 behaviour checks passed | 失敗 — 12/14 behaviour checks passed |
| `test-farming` | 合格 — 12/12 farming / pathfinding checks passed | 合格 — 12/12 farming / pathfinding checks passed |
| `test-fidelity` | 合格 — 141/141 fidelity checks passed | 合格 — 141/141 fidelity checks passed |
| `test-gameplay` | 合格 — 283 passed, 0 failed | 合格 — 283 passed, 0 failed |
| `test-graphics-ui` | 合格 — All 154 graphics, shader, 3D model & UI checks passed! | 合格 — All 154 graphics, shader, 3D model & UI checks passed! |
| `test-living-world` | 合格 — 19/19 unified living-world checks passed | 合格 — 19/19 unified living-world checks passed |
| `test-mobs` | 合格 — 11/11 walk-cycle checks passed | 合格 — 11/11 walk-cycle checks passed |
| `test-performance` | 合格 — 14/14 performance & equivalence checks passed | 合格 — 14/14 performance & equivalence checks passed |
| `test-realism` | 合格 — 16/16 realism checks passed | 合格 — 16/16 realism checks passed |
| `test-redstone` | 合格 — 62/62 redstone device checks passed | 合格 — 62/62 redstone device checks passed |
| `test-redstone2` | 失敗 — 29/30 redstone (record 014) checks passed | 失敗 — 29/30 redstone (record 014) checks passed |
| `test-redstone-100-wiki` | 合格 — 100/100 Minecraft Java Edition Wiki Redstone contraptions passed | 合格 — 100/100 Minecraft Java Edition Wiki Redstone contraptions passed |
| `test-survival` | 合格 — 54/54 survival checks passed | 合格 — 54/54 survival checks passed |
| `test-tricky-trials` | 合格 — 30 / 30 passed | 合格 — 30 / 30 passed |
| `test-vanilla-plus` | 合格 — 41/41 Wiki-verified Vanilla+ checks passed | 合格 — 41/41 Wiki-verified Vanilla+ checks passed |
| `verify-biomes` | 合格 — checked biomes: 38 | 合格 — checked biomes: 38 |
| `test-structures` | 失敗 — 247/249 structure checks passed | 失敗 — 247/249 structure checks passed |
| `test-particles-env` | 合格 — ENV_PASS=4/4 | 合格 — ENV_PASS=4/4 |
| `test-visual-effects` | 合格 — 261/261 visual-effects checks passed | 合格 — 261/261 visual-effects checks passed |
| `test-jigsaw-structures` | 合格 — 93/93 jigsaw structure checks passed | 合格 — 93/93 jigsaw structure checks passed |
| `test-vanilla-physics` | 合格 — 36 / 36 checks passed | 合格 — 36 / 36 checks passed |

- 結果は 21 本ともベースと同じです。ベースから失敗している 3 本（`test-behaviors` 2 項目：ゾンビの装備拾い、ドラゴンのブレス／`test-redstone2` 1 項目：61 引っ込んだピストン／`test-structures` 2 項目：額縁）は、失敗した項目もベースと一字一句同じで、サンゴ・セーブとは無関係の既存の失敗です。今回は触れていません。

## 納品物

### `minecraft-121-hardprobs-20261123.zip`（修正済みツリー全体）

- エントリ数：**725**（ベースと同じく、ファイルのみでディレクトリ項目なし、`node_modules` なし）
- サイズ：4814199 バイト
- SHA-256：`e642a95b6f824143c8d8c629afb04118414ef78c65016ed6824425e7df9a45bc`
- ベースからの変更

| 種別 | ファイル | 内容 |
|---|---|---|
| 実装 | `src/world/vanillaDecoration.ts` | サンゴ類を既定状態（waterlogged）で生成（A-5） |
| 実装 | `src/systems/farming.ts` | サンゴの濡れ判定・枯死予約をバニラの規則に（A-5） |
| 台帳 | `docs/world-generation.sha256` | vanillaDecoration.ts の行を再計算 |
| テスト（新規） | `scripts/test-coral-decay.ts` | サンゴの規則 18 項目 |
| テスト（修正） | `scripts/test-save-load-soak.ts` | ヘッドレスエンジンに `extraItemFrames` の初期化を追加（ベースでは起動時に失敗） |
| 計測ハーネス（修正） | `scripts/longsession/inproc-worker.mjs` | `terminate()` を実際の Worker と同じに（終了済みワーカーを保持しない） |
| 計測ツール（新規） | `scripts/heap/hardprobs/` | `coral-soak.mts`（サンゴ分類付き walk ソーク）、`saveload-soak.mts`（セーブ→ロード計測）、`blockdiff.mts`（2 つのツリーの生成をセル単位で比較）、`find-biome.mts`（バイオームの場所探し）、`census.mts`、`snapdiff.cjs` / `ownerdiff.cjs` / `countctor.cjs`（スナップショット差分）、`summarize-b.py`、`run-suites.sh`、`run-19.sh` |
| 引き継ぎ | `HANDOVER.md` | 冒頭に今回の要約 |
| ログ | `reports/hardprobs-20261123/` | 下の `logs/` と同じもの |

ソースの差分は `logs/hardprobs-src.diff`（ツールとテストの新規ファイルを除く）。

### `logs/`（測定の生ログ）

| パス | 中身 |
|---|---|
| `taskA/base-walk-4000to5000-coral.jsonl` | ベースの walk ソーク（予約 29,560 件の分類、チャンク別上位、座標例） |
| `taskA/fixgenonly-walk-4000to5000-coral.jsonl` | 生成の修正だけを入れた途中段階（105 件） |
| `taskA/fix-walk-4000to5000-coral.jsonl` | 最終版（0 件） |
| `taskA/{base,fixgenonly,fix}-live-*ticks-reef-4560.jsonl`、`taskA/{base,fix}-live-ticks-seed42-reef.jsonl` | サンゴ礁を読み込んだままティックした実プレイ相当の結果（seed 849281 / seed 42） |
| `taskA/diff-849281-*.json` / `.tsv` | ブロック単位の差分（集計と、1 セル 1 行の一覧） |
| `taskB/base-*.jsonl` | ベースのセーブ→ロード計測（元のハーネス） |
| `taskB/fix-*.jsonl` | 修正ツリーの計測（`-noopt` は最適化コンパイラなし、`-title` はタイトルに戻して計測、`-snap` はスナップショット取得の回） |
| `taskB/snapdiff/` | スナップショット差分（型別 `snapdiff`、保持元別 `ownerdiff`、コンストラクタ別の個数） |
| `anchors/{base,fix}/` | tsc、spot 849281（OW / Nether）、決定性 '42' |
| `suites/{base,fix}/` | 主要監査とセーブ関連スイートのログと `summary.tsv` |
| `suites/run-tests-{base,fix}/` | `run-tests.sh` の 21 本を 1 本ずつ |
| `hardprobs-src.diff` | ソースの差分 |

### 再現コマンド（ツリーのルートで `npm ci` 後）

```sh
npx tsc --noEmit
npx tsx scripts/spot-849281.ts overworld && npx tsx scripts/spot-849281.ts nether
npx tsx scripts/verify-determinism-42.ts
npx tsx scripts/test-coral-decay.ts
bash scripts/heap/hardprobs/run-suites.sh . /tmp/suites
# タスクA
CORAL=1 START=4000 npx tsx --expose-gc --import ./scripts/soak-worker-register.mjs scripts/heap/hardprobs/coral-soak.mts . 1000 250
CORAL=1 START=4560 LIVE_TICKS=200 POPULATE=0 npx tsx --expose-gc --import ./scripts/soak-worker-register.mjs scripts/heap/hardprobs/coral-soak.mts . 6 6
npx tsx scripts/heap/hardprobs/blockdiff.mts <ベースのツリー> . overworld 849281 "3995..5005,-3..3" /tmp/diff.tsv
# タスクB
SETTLE=0 FRAMES=3 CYCLES=5000 EVERY=100 node --expose-gc --import ./scripts/longsession/register.mjs scripts/heap/hardprobs/saveload-soak.mts
TITLE_AT=200,1000,2000,3000,4000,5000 SETTLE=0 FRAMES=0 CYCLES=5000 EVERY=250 node --no-opt --no-maglev --no-sparkplug --expose-gc --import ./scripts/longsession/register.mjs scripts/heap/hardprobs/saveload-soak.mts
```

### 計測上の注意

- ヒープ値はすべて強制 GC（2 回）の後の `heapUsed` です。Node の V8 はコードオブジェクトもヒープに数えるため、JIT ありの長い計測ではわずかな正の傾きが出ます（B-4）。
- スナップショットを書き出した直後は、ヒープが 1 MB 強ずれます。傾きの証明にはスナップショットを取らない回（`fix-frames3-5000.jsonl`、`fix-frames0-5000-title.jsonl`、`fix-frames0-5000-noopt.jsonl`）を使いました。
- 自作の計測で、最初に描画フレームなしで save→load を同期ループで回したところ、`setImmediate` が溜まって見かけの増加（1 回 2 個）が出ました。イベントループを毎回 1 回まわす形に直してから測っています（ワーカーの返信が届く順序も実際と同じになります）。
