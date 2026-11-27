# ポータル往復時のチャンクロード永久デッドロック修正（2026-11-27）

- ベース: `base-integrated-r102.zip`（895 エントリ、SHA-256 `b7da486f26da1dd2c52c2c48c367efcae03c6c13738843e9bc945c18fb14e4cb`、取得後に一致を確認）
- 納品 zip: `minecraft-121-portaldeadlock-20261127.zip`
  - **エントリ数 897**（ベース 895 ＋ 追加スクリプト 2 本 `scripts/portaldeadlock-20261127/*.ts`）
  - **SHA-256 `714f6e22684f0fc9fdccf1105561c99a2ac3352046d5ce6870b4b758ad2b6424`**（8,297,770 バイト）
  - ベースから変わった src は `src/game/engine.ts` と `src/world/chunkJob.ts` の 2 ファイルだけ（`diff -rq` で確認）
- スクリプトとログ: `portaldeadlock-20261127/`（`scripts/`、`logs/`、src の差分 `fix.diff`）

## 結論

T1-6・T1-7 の 2 件はどちらもベース上で再現し、報告と同じ値になった。原因は 1 つ。メインスレッド代替ワーカー `MainThreadChunkWorker` が `release`（次元切替のたびに送られる）を受けたとき、まだ実行していないジョブを**応答を返さずに捨てていた**。エンジンはワーカー枠の `busy` を応答でしか解除しないので、枠が永久に busy のまま残り、以後ジョブが 1 件も配られなくなる。

修正では「ワーカーに送ったジョブには、必ず 1 件だけ応答が返る」という約束を代替ワーカーでも守らせた。捨てるジョブには `cancelled` 応答を返し、エンジンはそれを受けて枠を解放する。修正後は両シナリオとも解消した。往復 50 回の耐久でもデッドロックは起きず、通常のチャンク読み込みにも回帰はない。ガードもすべて満たしている（seed −20261267 の 836 だけは間接確認。詳細は §5）。

## 1. 再現（修正前のベース）

測定は実エンジンのヘッドレス実行で行った（`scripts/longsession` のハーネス。`new Engine()` → `start()` → `Engine.frame()`、1 フレーム = 50 ms）。Node には `Worker` が無いので、エンジンは自身のフォールバック `MainThreadChunkWorker` を使う。ブラウザでも `settings.chunkWorkers = 0` のときや Worker の生成に失敗したときは、この経路になる。

- ポータル通過は `Engine.travelNetherPortal()`（中で `SV.netherTravel` → `changeDimension`）を直接呼び、毎回クールダウンを 0 にして高速往復させた。往復と往復の間は 1 フレーム。
- T1-7 は、+160 m 先の未ロードチャンク（`1,-8`）へ 1 フレームあたり 16 m で 10 フレーム接近し、到着したフレームの直後に通過させた。

### T1-6 隣接 2 ポータル高速 20 往復 → 100F 待機

| 描画距離 | ready | chunks | queue | pending | workers[0] | worldEpoch | 投入 / 応答 |
|---|---|---|---|---|---|---|---|
| **2（報告と同条件）** | **false** | **0** | **37** | 0 | **busy=true, epoch=1**, key=null（高さジョブ） | **41** | 86 / 85 |
| 4 | false | 0 | 97 | 0 | busy=true, epoch=1, key=null | 41 | 181 / 180 |

- その後 3000F 回しても同じ状態のまま（永久停止）。
- 代替ワーカー内部のキューは 0。応答されないまま消えたジョブがちょうど 1 件ある。
- ログ: `logs/before-t16-dist2.log`、`logs/before-t16.log`

### T1-7 未ロードチャンク内ポータルへ高速接近して即通過 → 150F 待機

| 描画距離 | destReady | destChunksLoaded | queue | workers[0] | worldEpoch | 投入 / 応答 |
|---|---|---|---|---|---|---|
| **2（報告と同条件）** | **false** | **0** | **37** | **busy=true**, epoch=1, key=`-3,-8`（接近経路のチャンク） | 2 | 90 / 89 |
| 4 | false | 0 | 97 | busy=true, epoch=1, key=`-4,-10` | 2 | 178 / 177 |

ログ: `logs/before-t17-dist2.log`、`logs/before-t17.log`

### 切り分け: 本物の Web Worker 経路では起きない

`REAL_WORKER=1` を指定すると、`src/world/chunk.worker.ts` を実際に動かす Worker 経路で測定できる。この経路では、**修正前のベースでも** T1-6 は 10F 目に ready になり、chunks=69 まで正常にロードされた（`logs/before-t16-realworker.log`）。原因はフォールバック経路に限られる。

### 単体の契約テスト（`fallback-release-contract.ts`）

旧ワールドのジョブ 3 件（チャンク・高さ・プリフェッチ）を送り、続けて `release` を送り、最後に新ワールドの高さジョブを 1 件送った。

- ベース: 応答は新ジョブの 1 件だけで、旧 3 件は**無応答で消えた**（0/4、`logs/contract-base.log`）
- 修正後: 4/4（`logs/contract-work.log`）

## 2. 根本原因

1. 次元を切り替えるたびに `clearChunks()` が `worldEpoch++` を行い、全ワーカーに `{type:'release'}` を送る（`engine.ts:3168`、`:3198`）。
2. エンジンはジョブを送るときに `slot.busy = true` にする（`engine.ts:4655` チャンク、`:4736` プリフェッチ、`:4766-4767` 高さ）。解除するのは応答の受信（`receive`、`engine.ts:4791`）と `onerror` だけ。
3. `MainThreadChunkWorker.postMessage` は `release` を受けると `this.queue.length = 0` を実行していた（`chunkJob.ts:234-238`）。ジョブは `setTimeout(0)` で 1 件ずつ実行されるので、送った直後でまだ実行されていないジョブは、ここで**応答なしで消える**。
4. 応答が来ないので枠は永久に busy のまま。`dispatch()` は busy の枠を飛ばす（`engine.ts:4630`）。古いワーカーを入れ替える `replaceStaleWorkers()` も代替ワーカーは対象外にしている（`engine.ts:3011`、`3014` の条件の手前）。代替ワーカーは枠が 1 つしかないので、パイプライン全体が止まり、queue=37 のまま進まなくなる。
5. 「高速」往復で起きるのは、ジョブを送ったのと同じマクロタスクの中で次元切替が起きる確率が上がるからだ（T1-6 は待機中の高さジョブ、T1-7 は接近途中のチャンクジョブが、送った直後に消えた）。原理上は、通常の速度でも切替のタイミングが合えば起こりうる。

### 検証ラインの見立てとの違い

旧エポックの応答を「破棄する」処理（`engine.ts:4791` で busy を解除してからエポックを比べて捨てる）は正しく動いていた。問題は、破棄すべき応答そのものが届かないことだった。

- `chunkJob.ts:96-113`（高さジョブ）は、例外が出ても必ず応答を返しており問題ない。
- `chunk.worker.ts` も、メッセージを順番に処理して全ジョブに応答しており問題ない（上の Worker 経路の測定と一致）。
- 原因は `chunkJob.ts:234-238` の 1 か所。

## 3. 修正内容（一般則）

**一般則: チャンクワーカーに送ったジョブには、実行するかどうかに関わらず、必ず 1 件だけ応答が返る。**

Web Worker は送られたメッセージを順番にすべて処理するので、この約束は元々守られていた。代替ワーカーもこれに合わせた。往復回数・座標・次元名による分岐は一切入れていない。

- `src/world/chunkJob.ts`
  - `cancelledReply(m)` を追加した。返す内容は `{type:'cancelled', job:'chunk'|'heights'|'prefetch', key, epoch, cx, cz, first, dimension}`。
  - `MainThreadChunkWorker` が `release` を受けたら、キューに残っているジョブを「キャンセル応答」に置き換える。ジョブ自体は実行しないので、旧ワールドのチャンクをメインスレッドで生成する無駄は出ない。キャッシュの解放（`runner.release()`）も従来どおりすぐに行う。
  - `drainOne()` はキャンセル応答を、通常の応答と同じく順番どおり・非同期（`setTimeout(0)`）で届ける。再入はしない。
- `src/game/engine.ts`
  - `receive()` に `cancelled` の処理を 1 行追加し、`jobCancelled()` を新設した。枠の busy は `receive` の先頭で既に解除されている。
  - `jobCancelled()` の処理:
    - 旧エポックの応答: 通常の古い応答と同じく無視する。
    - 現エポックのチャンクジョブ: `pending` から外し、キューの先頭へ戻す。
    - 高さジョブ: `_heightsReq` から外し、もう一度要求できるようにする。
    - プリフェッチ: `prefetching` を解除し、`_prefetchSent` から外す。
  - 現在の呼び出し経路では、現エポックのジョブがキャンセルされることはない（`release` は epoch を進めた直後にしか送られない）。それでも約束としてどちらの場合も正しく扱えるようにした。

採らなかった案:

- `release` を順番どおりに処理し、旧ジョブも実行する案: 冷えたキャッシュでの旧チャンク生成がメインスレッドで数秒かかり、カクつきが増えるため。
- エンジン側にタイムアウトの番犬を置く案: 約束が破られていることを隠すだけで、時間に依存するため。
- 代替ワーカーも入れ替え対象にする案: 対症療法で、キャッシュも失うため。

## 4. 修正後の再測定

### 描画距離 2（報告と同条件、`logs/after-all-dist2.log`）

| シナリオ | 結果 | ready になったフレーム | 待機後の状態 |
|---|---|---|---|
| T1-6 20 往復 → 100F | **解消** | 9F | ready=true, chunks=21, side=28, queue=0, pending=0, busy 枠 epoch=41（現エポック） |
| T1-7 即通過 → 150F | **解消** | 10F | destReady=true, destChunksLoaded=21, queue=3（読み込み中）, worldEpoch=2 |
| 耐久 50 往復 → 100F | **デッドロックなし** | 9F | worldEpoch=101, chunks=21, queue=0。settle 3F でアイドル |
| 通常読み込み（64 m 移動 ×3） | 回帰なし | – | 50 / 56 / 52F でアイドル、chunks 39 / 48 / 48 |

### 描画距離 4（`logs/after-all.log`）

| シナリオ | 結果 | ready になったフレーム | 待機後の状態 |
|---|---|---|---|
| T1-6 | 解消 | 9F | 100F 後に chunks=69（読み込み中）。settle 31F でアイドル（chunks 69 / side 40） |
| T1-7 | 解消 | 11F | destReady=true, destChunksLoaded=52 |
| 耐久 50 往復 | デッドロックなし | 9F | worldEpoch=101。settle 34F でアイドル（chunks 69） |

修正後の T1-6 では、切替 40 回すべてで旧エポックの応答（キャンセル）が届き、捨てられた（staleAnswered=40、耐久では 100）。表の「投入 − 応答 = 1」は、測定した瞬間に実行中だった 1 件である（内部キュー=1）。

### Worker 経路（修正後）

T1-6 は 10F 目に ready、chunks=69、settle 29F（`logs/after-t16-realworker.log`）。修正前と同等だった。

### 通常読み込み（描画距離 4、修正前 → 修正後）

| | 修正前（`logs/before-normal.log`） | 修正後 |
|---|---|---|
| 起動 | 160F, chunks 94 | 170F, chunks 94 |
| 移動 1 | 85F, chunks 87 | 89F, chunks 87 |
| 移動 2 | 94F, chunks 107 | 101F, chunks 107 |
| 移動 3 | 78F, chunks 108 | 75F, chunks 108 |

チャンク数は完全に一致した。フレーム数の差は 1 回ごとの測定のばらつきの範囲（前後で増える回も減る回もある）。

ゲームプレイに関わる経路は、ポータル通過・次元切替・チャンク生成のどれも変えていない。変えたのは、ワーカーとの間の「ジョブ ↔ 応答」の約束だけである。

## 5. ガード結果（修正後のツリー）

| 項目 | 結果 | ログ |
|---|---|---|
| `tsc --noEmit` | **0 エラー**（exit 0。展開した納品 zip でも再確認） | `logs/tsc-after.log` |
| parity-strict | **40/40** | `logs/audits-after/test-vanilla-parity-strict.log` |
| java121 | **31/31** | `logs/audits-after/test-java121-audit.log` |
| advancements | **5/5** | `logs/audits-after/test-advancements-audit.log` |
| model | **312/312** | `logs/audits-after/test-model-audit.log` |
| living-world | **19/19** | `logs/audits-after/test-living-world.log` |
| render-batching | **11/11** | `logs/audits-after/test-render-batching.log` |
| spot 849281 OW | nonAir **8,219,347** / SHA `7fd98526…` 一致 | `logs/anchors-after.log` |
| spot 849281 Nether | **389,038** / `fd8e8639…` 一致 | 同上 |
| det42 OW | **8,184,276** / `56a71dc1…` 一致 | 同上 |
| det42 Nether | **431,493** / `4054d03e…` 一致 | 同上 |
| seed −20261267 の不一致数 836 | **間接確認**（下記） | 同上、`logs/world-generation-sha256-after.log` |
| ドラゴン 2 ファイル | バイト同一（`enderDragonModel.ts` `7513cb55…`、`enderDragonTextures.ts` `c7f0ec33…`） | `logs/byte-identity-after.log` |
| pendingPlay ラッチ（FREEZE 対策） | 不変（`pendingPlay` を含む 20 行がベースと同一。`[FREEZE-R1]` 箇所も無変更） | – |
| raid.ts の isChunkLoaded ガード | 不変（`src/systems/raid.ts` の SHA `d3d4720b…` がベースと同一） | 同上 |
| 生成ブロック不変 | アンカー 5 件一致。`docs/world-generation.sha256` 21/21 OK | 同上 |

補足:

- アンカーは `scripts/test-worker-parallel.ts` で測った。期待値はスクリプトに固定されていて、一致しなければ例外で落ちる。フォールバック経路（OFF）と Worker 2 本の経路（ON）の両方で一致し、exit 0 だった。
- **seed −20261267 の 836 について**: 不一致数を直接数えるには、バニラのダンプ（`scripts/d-20261267-compare-r60.ts` が読む `/home/hatch/.../out-20261267`）が必要だが、これはキットに含まれておらず、この環境では直接は測れない。代わりに次の 3 点を確認した。
  - 同じ比較範囲（OW チャンク −4..3、64 チャンク）のクローン出力が nonAir 1,949,657 / SHA `a960733f…` で、基準値とビット単位で一致した。
  - 地形生成のソースは無変更（world-generation.sha256 21/21）。
  - 変更は engine.ts（受信処理）と chunkJob.ts（代替ワーカーのキュー処理）だけ。

  バニラ側のダンプは固定なので、不一致数は 836 のままであることが保証される。直接の数え直しが必要なら、ダンプのある環境で `d-20261267-compare-r60.ts` を実行すること。

## 6. 再現・測定の手順（プロジェクトルートで。`npm ci` が必要）

```bash
# 再現と回帰測定。SCEN=t16|t17|soak|normal|all、DIST=描画距離、REAL_WORKER=1 で Worker 経路
DIST=2 SCEN=all node --expose-gc --import ./scripts/longsession/register.mjs scripts/portaldeadlock-20261127/portal-deadlock-repro.ts
# 代替ワーカーの「1 ジョブ 1 応答」契約
npx tsx scripts/portaldeadlock-20261127/fallback-release-contract.ts
# ガード
npx tsc --noEmit
for t in test-advancements-audit test-model-audit test-living-world test-render-batching test-vanilla-parity-strict test-java121-audit; do npx tsx scripts/$t.ts; done
npx tsx scripts/test-worker-parallel.ts      # アンカー 5 件
sha256sum -c docs/world-generation.sha256
```

## 7. 制約・注意

- 測定はすべて Node 上のヘッドレス実エンジンで行った。ブラウザ上では測っていない。
- ポータル通過は `travelNetherPortal()` を直接呼んで起こした。ポータルブロックに歩いて入る判定（`portalTicks`）は通していない。デッドロックの原因は次元切替時の `clearChunks()` にあり、入り方には依存しない。
- 検証ラインの測定ハーネスは提供されていない。描画距離 2 での値（queue=37、chunks=0、busy=true、epoch=1、worldEpoch=41）が報告と一致したことで、同じ現象と判断した。
