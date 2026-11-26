# 次元移動・リスポーン後の永久停止（F1〜F6）と襲撃状態反転（R1）— 調査・修正レポート（2026-11-26）

## 0. 結論

- **F1〜F6（凍結 6 件）**: R95 ベースで実エンジンを使い 33 ケース（死亡タイミング・死亡手段・転送方向・騎乗物を変えた変種）を測定し、**33/33 すべて回復（再現せず）**。
  報告された凍結シグネチャ（`respawn(); activate();` 後に `active` / `pendingPlay` が二度と立たない）は、`Engine.activate()` が読込中（`ready=false`）の再開要求を
  `pendingPlay` に保持する処理が無いと起きることを対照実験で確認した（その 1 行を外すと 8 ケース中 7 ケースが永久停止）。R95 にはこの処理があるため再現しない。
  F1〜F6 のための追加修正は入れていない（再現しないものは直さない、という依頼の順序に従った）。
- **R1（襲撃状態の反転）**: **実在する。R95 ベースで 5 条件中 4 条件で再現**（帰還直後 t=1 tick で `raid.status = "loss"`）。
  主測定とレビュアーで判定が割れた理由も特定した（§7）。根本原因は 2 層で、どちらも「転送先・帰還先のチャンクが未ロードの間に、未ロードを『無い』と判定する」こと。
  1. エンジン: ポータル通過などで **tick の途中に次元が切り替わっても、その tick の残り（`simulation` / `SV.tick` / `mobs.update` 等）が、チャンクが 1 つも無い新しい次元に対して実行されていた**。
  2. 襲撃: 村の判定（村人数・ベッド数）を **未ロードのチャンクでも実行し、0 人・0 床＝村が壊滅したとして敗北** にしていた（バニラの `Raid.tick` は中心チャンク未ロード中は休止する）。
- 修正後は R1 の 5 条件すべてで反転せず（休止→ロード後に再開して襲撃継続）、F1〜F6 の 33 ケースも引き続き全回復。ガード条件はすべてベースと一致。

## 1. 納品物

| 項目 | 値 |
|---|---|
| 修正 zip | `minecraft-121-freezefix-20261126.zip` |
| エントリ数 | **898**（ベース 884 + 再現スクリプト 6 + 計測データ 8） |
| SHA-256 | **`56805953048d6c14a358c80d09d41f30aee80c8b6db4494bbe9e02874febab9e`** |
| サイズ | 7,575,524 バイト（LZMA 圧縮、ベースと同じ方式・名前順） |
| ベース | `base-integrated-r95.zip`（884 エントリ、SHA-256 `27589fddc21a8e6219a1add52717f09e5bff46c0258bc7f1742df333bf4d37b5` を確認済み） |

変更したソース（3 ファイル、+32 行 / −4 行）:

| ファイル | 変更 |
|---|---|
| `src/game/engine.ts` | ① tick 開始時の `worldEpoch` を記録し、tick 途中でワールドが差し替わったら残りのワールド系処理を実行しない。② mobs ホストに副作用の無いチャンクロード判定 `chunkLoaded(cx, cz)` を追加。 |
| `src/systems/raid.ts` | `RaidWorld.isLoaded?()` を追加。`Raid.tick` は村の範囲が未ロードなら `active = false` で何もしない（バニラ `Raid.tick` と同じ規則）。 |
| `src/entities/mobs.ts` | `MobHost.chunkLoaded?` の型、`raidWorld().isLoaded`（村判定半径 32 m の全チャンク列がロード済みか）、休止中は襲撃ボスバーを出さない（バニラ `raidEvent.setVisible(active)`）。 |

追加ファイル: `scripts/freeze-20261126/`（`README.md`, `lib.ts`, `run.ts`, `matrix.sh`, `r1.ts`, `gen-20261267.ts`）、`reports/freeze-20261126/`（計測結果 8 ファイル）。
世界生成（`src/world/*` 195 ファイル）は無変更、保護 3 ファイルはバイト同一（§8）。

## 2. 測定方法

- **実エンジンをヘッドレスで駆動**: 既存の `scripts/longsession` ハーネス（`new Engine(canvas, …)` + `start()`、実チャンクワーカー `chunk.worker.ts` を同一プロセスで実行、
  実フレームループ `Engine.frame`）。1 フレーム = 50 ms = 1 tick。シード 849281、サバイバル、ノーマル、描画距離 4（R1 の一部は 2）。
- **転送はすべて実 tick 経路**: ポータルブロックを置いてフレームを進め、エンジン自身の判定で `travelNetherPortal` / `enterEndPortal` を通す（関数の直接呼び出しはしない）。
  例外は R1 の `*-direct` 条件のみ（フレームの外で `changeDimension()`、§7）。
- **依頼書の測定**: シナリオの後に `respawn(); activate();` を呼び、120 フレーム `active` / `pendingPlay` / `ready` を追跡（`lib.ts` の `respawnAndTrack`）。
  加えて、その後 40 フレームで `mobs.gameTick` が増える（＝シミュレーションが実際に進む）ことを確認。120 フレーム以内に `active && ready` になり tick が進めば RECOVERED。
- 表の 3 桁は `active` `pendingPlay` `ready`（例 `010` = 再開待ち・読込中、`101` = 稼働）。`fN:xyz` は N フレーム目にその状態へ変化したことを示す。
- 状態の確認: 次元、ワールドスポーンからの距離、所持品数、XP、騎乗状態、死亡時ドロップの所在（全次元＋ポータル転送中アイテム）、騎乗していた馬・ボートの所在。
- テスト用ポータルはワールドスポーンから 40 m 東に置いた（リスポーン地点の乱数半径 10 m に入って同じポータルを再びくぐるのを避けるため）。

## 3. R95 ベースでの再現可否（シナリオ別・測定条件）

| # | 変種（条件） | 死亡時の状態 `a p r` | R95 ベースの結果 |
|---|---|---|---|
| F1 | `immediate`: OW→エンド（実エンドポータル）→ 稼働 40 tick → エンドの出口（実ポータル）で帰還、初回なのでクレジット表示（`Engine.pause`）、直後に測定 | –（死亡なし） | **再現せず** `f0:010 f11:011 f14:101` |
| F1 | `settled`: 同上、帰還後に OW の読込完了＋40 フレーム待ってから測定 | – | **再現せず** `f0:101` |
| F1 | `seen-credits`: クレジット既視（`pause` されない経路） | – | **再現せず** `f0:110 f11:111 f12:101` |
| F2 | `settled`: ネザーで稼働 40 tick 後に死亡（実ダメージ経路 `SV.hurt`→死亡画面） | 101 | **再現せず** |
| F2 | `t0`: ネザー到着直後（転送先チャンク 0、`ready=false`）に死亡 | 100 | **再現せず** |
| F2 | `lava`: ネザーで溶岩ブロックによる環境死 | 101 | **再現せず** |
| F2 | `immediate`: `doImmediateRespawn` で溶岩死（tick 内でリスポーン＝tick 途中の次元変更） | 101 | **再現せず** |
| F2 | `dead-screen-100`: 死亡画面のまま 100 tick 経過してから測定 | 101 | **再現せず** |
| F3 | `charging`: ネザーポータル内で待機 40/80 tick 目に死亡（転送前） | 101 | **再現せず** |
| F3 | `t0` / `f1` / `f5` / `ready`: 転送直後・1・5 フレーム後・転送先が稼働した最初のフレームで死亡 | 100/100/100/101 | **すべて再現せず** |
| F3 | `back-t0` / `back-f5` / `back-ready`: ネザー→OW 方向の転送で同様 | 100/100/101 | **すべて再現せず** |
| F4 | `t0` / `f1` / `f5` / `ready`: OW→エンドの転送で同様 | 100/100/100/101 | **すべて再現せず** |
| F4 | `back-t0` / `back-ready`: エンド→OW（出口ポータル）の転送で同様 | 100/101 | **すべて再現せず** |
| F5 | `void`: エンド (0.5, 40, 600.5) から奈落へ落下、実際の奈落ダメージで死亡 | 001 | **再現せず** |
| F5 | `island-edge`: 主島の外縁 (0.5, 40, 160.5) から落下 | 001 | **再現せず** |
| F5 | `dead-screen-100`: 奈落死のあと死亡画面で 100 tick | 001 | **再現せず** |
| F6 | `horse-nether-{t0,f5,ready}`: 調教・鞍付きの馬に騎乗してネザーポータル通過、直後に死亡 | 100/100/101 | **すべて再現せず** |
| F6 | `boat-nether-{t0,ready}`: ボートに乗ってネザーポータル通過、直後に死亡 | 100/101 | **すべて再現せず** |
| F6 | `horse-end-{t0,ready}`, `boat-end-t0`: 騎乗したままエンドポータル通過、直後に死亡 | 100/101/100 | **すべて再現せず** |

**再現しなかった測定条件のまとめ**: 実エンジン・実チャンクワーカー・実 tick 経路での転送、描画距離 4、ワーカー数はハーネス既定（`hardwareConcurrency=3`）、
死亡は実ダメージ経路（`Engine.damage` → `SV.hurt` → `Engine.pause` → 死亡画面）または環境（溶岩・奈落）、
転送先チャンクの状態は「0 個（`ready=false`、t0/f1/f5）」と「3×3 ロード済み（ready）」の両方、測定は依頼書どおり `respawn(); activate();` → 120 フレーム。
全 33 ケースで 0〜16 フレーム目に `active && ready` に戻り（読込済みのまま測ったケースは 0、転送直後は 10〜16）、その後 tick が 40 進んだ。**「直ったはず」ではなく、この条件で測って再現しなかった**、が結論。

## 4. 根本原因

### 4.1 F1〜F6: 報告された凍結シグネチャの発生機構（R95 では成立しない）

F1〜F6 はすべて `changeDimension()` を通る（ポータル、エンドの出口、リスポーン先の次元が違う場合の `respawn()` 内部）。`changeDimension()` は全チャンクを破棄して
`ready = false` にする。その状態で `activate()` が呼ばれると、R95 の実装は

```ts
activate() {
  if (!this.ready) { this.stationsInMenu = false; this.pendingPlay = true; return; }   // ← 再開要求を保持
```

として要求を `pendingPlay` に保持し、フレームループが 3×3 チャンクの読込完了（`ready = true`）を検出した時点で `activate()` をやり直す（`stepFrame` の `ready && pendingPlay` 分岐）。

さらに、エンドから帰還した直後（クレジット表示）と死亡直後は `Engine.pause()` により `active=false, pendingPlay=false` となり、転送直後は `ready=false` なので、
**この瞬間は 3 値とも false（`000`）** になる（F1 `immediate` の測定で `beforeRespawn = 000` を確認）。これは報告された凍結状態そのものである。
ここから抜け出せるかどうかは、上の「再開要求の保持」だけに依存する。

**対照実験**: R95 の `activate()` から `this.pendingPlay = true;` の 1 行だけを外したツリーで同じ測定をすると、

| ケース | 結果（`pendingPlay` 保持なし） |
|---|---|
| F1 immediate / F2 t0 / F2 settled / F3 t0 / F4 t0 / F5 void / F6 horse-nether-t0 | **FROZEN** `f0:000 → f11〜12:001`（読込は完了するが `active` / `pendingPlay` は二度と立たず、tick は 0 のまま） |
| F1 seen-credits | RECOVERED（`active` がもともと true のため） |

となり、F1〜F6 に共通する凍結機構は「**読込中（`ready=false`）に来た再開要求を捨てていたこと**」で再構成できる。R91 の統合記録（PARITY_REPORT.md「Integrated Round 91」M1）に
`engine.ts` の `pendingPlay` を保持した旨があり、R91 の再測定で凍結が消えたことと整合する。
ただし R88 のコードは手元に無いため、R88 がまさにこの形だったことまでは確認できていない。また報告では `ready` も false のままだったが、対照実験では `ready` は読込完了で true になる
（報告側のハーネスがチャンク読込を伴わなかった可能性がある）。この 2 点は推定として扱ってほしい。

### 4.2 R1: 未ロードの村を「村人 0・ベッド 0」と判定して敗北にする

`Raid.tick`（`src/systems/raid.ts`）は毎 tick、中心から半径 32 m の村人数（`mobs.ts` `raidWorld().villagers`: ロード済みの `this.mobs` を数える）と
ベッド数（`raidWorld().beds`: `getBlock` で読む。未ロードのセルは `-1` でベッドではない）を数え、波が 1 つ以上出た後に
`villagerCount === 0 || (hadBeds && bedCount === 0)` なら `status = 'loss'` にしていた。**未ロードは「わからない」なのに「無い」として扱っていた**。

これが起きる窓が 2 つある（どちらも次元移動の直後に開く）:

1. **tick 途中の次元変更（エンジン）**: `stepFrame` の 1 tick は `physics()`（ここでポータル判定→`travelNetherPortal()`→`changeDimension()`）の後、同じ tick のうちに
   `simulation.update` / `SV.tick` / `gameplay.update` / `mobs.update`（襲撃 tick を含む）/ `farming.tick` / `w121.update` を実行する。
   `changeDimension()` でチャンクが全て破棄され `ready = false` になっているのに、残りの処理が新しい次元（チャンク 0 個）に対して走り、
   帰還した瞬間（シミュレーション再開前）に襲撃が 1 tick 評価されて敗北になる。測定では帰還時点（`ready=false`、`ticksActive` 不変）で既に `loss`。
2. **帰還先の村が未ロード**: 次元移動後にシミュレーションが再開するのはプレイヤー周囲 3×3 チャンクが揃った時点で、48 m 先の村チャンクはまだ無い。最初の tick で同じ判定により敗北。

両者の共通機構は、**次元移動・リスポーン直後の「転送先がまだ読み込まれていない窓」（`ready=false`、または村チャンク未ロード）で、ワールド状態を読む処理が未ロードを不在と解釈すること**。
F1〜F6 の凍結（4.1）も同じ窓（`ready=false` 中の `activate()`）で起きていた。

## 5. 修正内容（一般規則）

シナリオごとのフラグやハックは入れていない。2 つの規則をライフサイクルとして入れた。

1. **規則 A（エンジン）: tick はその tick を始めたワールドの中で完結する。** `stepFrame` の稼働分岐の先頭で `worldEpoch`（`clearChunks()` が増やす世代番号）を記録し、
   tick の途中で世代が変わった（＝次元変更・ワールド切替が起きた）か `ready` が落ちたら、その tick の残りのワールド系処理（`simulation.update`・ボタン・ステーション、
   `SV.tick`・`gameplay`・触媒・バナー・`mobs.update`・`farming`・`w121`・技術ブロック・釣り）を実行しない。移動先は次のフレーム以降、チャンクが揃ってから tick する。
   ポータル・エンド出口・`doImmediateRespawn` によるリスポーン等、tick 内で次元が変わるすべての経路に同じ規則が効く。
2. **規則 B（襲撃）: 読み込まれていない村は判定しない。** `Raid.tick` は `active = world.isLoaded(中心, 32)` を毎 tick 求め、false ならその tick は何もしない
   （村人・ベッド判定、敗北判定、タイムアウト、波のタイマーすべて休止）。バニラ `Raid.tick` の `active = level.hasChunkAt(center); … if (!active) return;` と同じ規則。
   `isLoaded` は判定が読む範囲（中心 ±32 m）の全チャンク列がロード済みかを、エンジンの `chunkLoaded(cx, cz)`（`chunks`/`sideChunks` を見るだけで、
   `getCell` と違って未ロードチャンクの読込要求を出さない）で調べる。休止中は襲撃のボスバーを出さない（バニラ `raidEvent.setVisible(active)`）。
   スタブのホスト（`chunkLoaded` を持たない）では常にロード済み扱いなので、既存の監査の挙動は変わらない。

## 6. ビフォア／アフター測定

### 6.1 F1〜F6（33 ケース、R95 ベース → 修正版）

表の「状態遷移」は `respawn(); activate();` 後の `active pendingPlay ready`。リスポーン後の状態は修正版の値（ベースも同じ: 全ケースで OW・スポーン 13 m 以内・騎乗なし・体力 20）。
所持品はキット（ホットバー＋インベントリ計 275 個）、XP は 350 を持たせて開始。

| # | 変種 | ベース 状態遷移 | 修正版 状態遷移 | 修正版: 次元・スポーンからの距離 | 所持品 / XP | ドロップ（死亡次元 / 全次元＋転送中） | 馬・ボートの所在 |
|---|---|---|---|---|---|---|---|
| F1 | immediate | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 7.8 m | 275 / 350（保持） | – | – |
| F1 | seen-credits | RECOVERED `f0:110 f11:111 f12:101` | RECOVERED `f0:110 f11:111 f14:101` | OW, 7.2 m | 275 / 350 | – | – |
| F1 | settled | RECOVERED `f0:101` | RECOVERED `f0:101` | OW, 3.2 m | 275 / 350 | – | – |
| F2 | settled | RECOVERED `f0:010 f12:011 f13:101` | RECOVERED `f0:010 f12:011 f15:101` | OW, 9.8 m | 0 / 0 | nether 275 / 275 | – |
| F2 | t0 | RECOVERED `f0:010 f12:011 f15:101` | RECOVERED `f0:010 f12:011 f14:101` | OW, 9.2 m | 0 / 0 | nether 275 / 275 | – |
| F2 | lava | RECOVERED `f0:010 f11:011 f16:101` | RECOVERED `f0:010 f11:011 f16:101` | OW, 10.4 m | 0 / 0 | nether 275 / 275 | – |
| F2 | immediate | RECOVERED `f0:110 f11:111 f12:101` | RECOVERED `f0:110 f11:111 f12:101` | OW, 3.6 m | 0 / 0 | nether 275 / 275 | – |
| F2 | dead-screen-100 | RECOVERED `f0:010 f12:011 f13:101` | RECOVERED `f0:010 f12:011 f13:101` | OW, 10.4 m | 0 / 0 | nether 0 / 275 ※1 | – |
| F3 | charging | RECOVERED `f0:101` | RECOVERED `f0:101` | OW, 10.3 m | 0 / 0 | OW 0 / 275 ※1 | – |
| F3 | t0 | RECOVERED `f0:010 f12:011 f15:101` | RECOVERED `f0:010 f12:011 f13:101` | OW, 10.0 m | 0 / 0 | nether 275 / 275 | – |
| F3 | f1 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f16:101` | OW, 7.2 m | 0 / 0 | nether 275 / 275 | – |
| F3 | f5 | RECOVERED `f0:010 f11:011 f16:101` | RECOVERED `f0:010 f11:011 f12:101` | OW, 10.3 m | 0 / 0 | nether 275 / 275 | – |
| F3 | ready | RECOVERED `f0:010 f12:011 f13:101` | RECOVERED `f0:010 f12:011 f15:101` | OW, 4.5 m | 0 / 0 | nether 275 / 275 | – |
| F3 | back-t0 | RECOVERED `f0:010 f12:011 f13:101` | RECOVERED `f0:010 f12:011 f13:101` | OW, 9.8 m | 0 / 0 | OW 0 / 275 ※1 | – |
| F3 | back-f5 | RECOVERED `f0:010 f9:011 f10:101` | RECOVERED `f0:010 f9:011 f10:101` | OW, 8.1 m | 0 / 0 | OW 0 / 275 ※1 | – |
| F3 | back-ready | RECOVERED `f0:101` | RECOVERED `f0:101` | OW, 3.2 m | 0 / 0 | OW 0 / 275 ※1 | – |
| F4 | t0 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 3.2 m | 0 / 0 | end 275 / 275 | – |
| F4 | f1 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 10.8 m | 0 / 0 | end 275 / 275 | – |
| F4 | f5 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 7.8 m | 0 / 0 | end 275 / 275 | – |
| F4 | ready | RECOVERED `f0:010 f12:011 f15:101` | RECOVERED `f0:010 f12:011 f15:101` | OW, 4.1 m | 0 / 0 | end 275 / 275 | – |
| F4 | back-t0 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 8.6 m | 0 / 292 ※2 | OW 275 / 275 | – |
| F4 | back-ready | RECOVERED `f0:101` | RECOVERED `f0:101` | OW, 6.1 m | 0 / 292 ※2 | OW 275 / 275 | – |
| F5 | void | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 10.3 m | 0 / 0 | end 0 / 0 ※3 | – |
| F5 | island-edge | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 3.6 m | 0 / 0 | end 0 / 0 ※3 | – |
| F5 | dead-screen-100 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 8.6 m | 0 / 0 | end 0 / 0 ※3 | – |
| F6 | horse-nether-t0 | RECOVERED `f0:010 f11:011 f12:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 8.1 m | 0 / 0 | nether 275 / 275 | 馬: ネザー 1、OW 1（自然湧き 1） |
| F6 | horse-nether-f5 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f14:101` | OW, 2.0 m | 0 / 0 | nether 275 / 275 | 馬: ネザー 1、OW 1（自然湧き 1） |
| F6 | horse-nether-ready | RECOVERED `f0:010 f12:011 f13:101` | RECOVERED `f0:010 f12:011 f15:101` | OW, 12.8 m | 0 / 0 | nether 275 / 275 | 馬: ネザー 1、OW 1（自然湧き 1） |
| F6 | boat-nether-t0 | RECOVERED `f0:010 f11:011 f14:101` | RECOVERED `f0:010 f11:011 f12:101` | OW, 2.2 m | 0 / 0 | nether 275 / 275 | ボート: ネザー 1 |
| F6 | boat-nether-ready | RECOVERED `f0:010 f12:011 f13:101` | RECOVERED `f0:010 f12:011 f13:101` | OW, 7.2 m | 0 / 0 | nether 275 / 275 | ボート: ネザー 1 |
| F6 | horse-end-t0 | RECOVERED `f0:010 f12:011 f15:101` | RECOVERED `f0:010 f12:011 f15:101` | OW, 10.2 m | 0 / 0 | end 275 / 275 | 馬: エンド 1、OW 1（自然湧き 1） |
| F6 | horse-end-ready | RECOVERED `f0:010 f12:011 f15:101` | RECOVERED `f0:010 f12:011 f15:101` | OW, 9.2 m | 0 / 0 | end 275 / 275 | 馬: エンド 1、OW 1（自然湧き 1） |
| F6 | boat-end-t0 | RECOVERED `f0:010 f12:011 f15:101` | RECOVERED `f0:010 f12:011 f15:101` | OW, 4.0 m | 0 / 0 | end 275 / 275 | ボート: エンド 1 |

- 全ケース共通（ベース・修正版とも）: リスポーン直後に体力 20・死亡フラグ解除、騎乗なし（`mobs.riding` / `vehicles.riding` とも null）、所持品の複製なし。
  F6 の馬・ボートは死亡した次元に残り、オーバーワールドに複製されない（OW の馬 1 頭は開始時からいる自然湧きの個体で、測定開始前に数えて差し引いている）。
- ※1 ポータルの中またはすぐ横で死亡したケース。ドロップがポータルに入り、反対側の次元へ転送された（`dimensionStores[次元].pendingItems`）。全次元合計で 275 個が保存されている。正常な挙動。
- ※2 エンドから帰還した直後にスポーン付近で死亡し、約 4 m 先にリスポーンして自分の経験値オーブ（73 個）を拾ったため。死亡時点の XP は 0（`deathState.xp = 0`）。ベースではリスポーン位置の乱数で離れていただけ。
- ※3 奈落に落ちたドロップは消滅する（バニラと同じ）。
- 修正版のフレーム数がベースと 1〜4 フレーム違うのは、チャンクワーカーの非同期応答とリスポーン位置の乱数（`spawnRadius` 10）によるもの。どちらも 120 フレーム以内に回復し、その後 tick が 40 進んだ。
- F1 seen-credits の所持品がベースの 1 回の測定で 277（+2）になったのは、リスポーン後にスポーン付近の落ちていたアイテム（卵等）を拾ったため。減少ではない。

### 6.2 R1（襲撃中にネザーへ行って戻る）

村はスポーンの 60 m 東の地表に作った（ベッド 3 台・村人 3 人、各村人がベッドを所有）。実 `MobManager.startRaid` で襲撃を開始し、実 tick で第 1 波が出る
（`groupsSpawned = 1`）まで進めてから、ネザーポータルでネザーへ行き 100 tick 以上滞在、同じポータルで帰還。帰還直後から最大 400〜600 tick、襲撃の状態を追跡した。

| 条件 | 内容 | R95 ベース | 修正版 |
|---|---|---|---|
| `loaded` | 帰還ポータルが村の中（中心から 6 m）。実 tick のポータル通過で帰還 | **LOSS**（帰還した時点＝`ready=false` で既に `loss`。最初の tick では村人 3・ベッド 6 が見えている） | **反転なし**（37 tick 休止→再開、`ongoing` 継続、`ticksActive` 694） |
| `unloaded-t0` | 帰還ポータルが村の中心から 48 m（レビュアー条件）。描画距離 4 | **LOSS**（帰還時点で `loss`。最初の tick は村チャンク未ロード、村人 0・ベッド 0） | **反転なし**（133 tick 休止→村チャンク読込後に再開、`ongoing` 継続） |
| `unloaded-far` | 48 m、描画距離 2（待機中は村チャンクが読み込まれない）。200 tick 後に村へ歩く | **LOSS**（帰還時点で `loss`、600 tick 後に襲撃終了） | **反転なし**（村へ移動するまで休止、241 tick で再開、第 2 波が出現） |
| `loaded-direct` | 村の中、フレームの外で `changeDimension('overworld')` して帰還（主測定の条件） | 反転なし | 反転なし（33 tick 休止→再開） |
| `unloaded-t0-direct` | 48 m、フレームの外で `changeDimension()`（レビュアー条件: 未ロード村・帰還直後 t=0） | **LOSS**（シミュレーション再開の最初の tick で `loss`。村人 0・ベッド 0、村チャンク未ロード） | **反転なし**（157 tick 休止→再開） |

修正 2 点を片方ずつ入れたツリー（`reports/freeze-20261126/r1-split.jsonl`）:

| ツリー | `loaded`（実ポータル） | `unloaded-t0`（実ポータル） |
|---|---|---|
| R95 ベース | LOSS | LOSS |
| 規則 A（エンジン）のみ | 反転なし | **LOSS**（再開の最初の tick、村が未ロード） |
| 規則 B（襲撃）のみ | 反転なし | 反転なし |
| A + B（納品版） | 反転なし | 反転なし |

規則 B だけでも R1 は止まるが、規則 A は襲撃に限らず「tick 途中の次元変更後に、移動先の空のワールドへ旧ワールドの tick の残りを流す」こと自体を止める一般規則として入れた
（同じ窓で `mobs.update` や `farming.tick` などがチャンク 0 個の世界を読んでいた）。F1〜F6 の 33 ケースは規則 A を入れても全ケース回復のまま（§6.1）。

## 7. 襲撃 R1 の決着

- **実在する**。R95 ベースで 5 条件中 4 条件で再現した（帰還直後、最初の tick で `raid.status = "loss"`）。
- **主測定とレビュアーで判定が割れた理由**: 主測定の条件（村チャンクがロード済み、かつフレームの外で次元を切り替える）では窓が両方とも閉じているので反転しない（`loaded-direct` で再現）。
  レビュアーの条件（村が 48 m 先の未ロードチャンク、帰還直後）では窓 2（未ロードの村）が開いて反転する（`unloaded-t0-direct` で再現）。
  さらに、実際のプレイと同じ**ポータル通過での帰還では窓 1（tick 途中の次元変更）が開くので、村がロード済みでも反転する**（`loaded` で再現。今回の測定で新たに分かった条件）。
- 仮説「未ロードチャンクの村を『村人・ベッドが存在しない』と誤判定して敗北に倒している」は正しかった（未ロード時の最初の tick で村人 0・ベッド 0 を観測）。
  加えて、窓 1 ではチャンクが 1 つも無いのでロード済みの村でもベッドが 0 に見えていた。
- 修正: §5 の規則 A・B。修正後は 5 条件すべてで反転せず、村が読み込まれた時点で襲撃が再開し、波の出現・`ticksActive` の増加まで確認した。

## 8. ガード条件の確認

ベース（R95 無改変）と修正版で同じスクリプトを実行（結果ファイル `reports/freeze-20261126/guards-{base,fix}.txt`）。

| ガード | 期待値 | R95 ベース | 修正版 |
|---|---|---|---|
| スポット 849281 オーバーワールド | 8,219,347 / `9f818eba…` | 8,219,347 / `9f818eba22146650…` | 8,219,347 / `9f818eba22146650…` |
| スポット 849281 ネザー | 389,038 / `fd8e8639…` | 389,038 / `fd8e8639dd8d169c…` | 389,038 / `fd8e8639dd8d169c…` |
| 決定性 '42' オーバーワールド | 8,184,276 / `95bf4594…` | PASS（2 回一致）`95bf45945687a9ee…` | PASS（2 回一致）`95bf45945687a9ee…` |
| 決定性 '42' ネザー | 431,493 / `4054d03e…` | PASS（2 回一致）`4054d03ed1f23597…` | PASS（2 回一致）`4054d03ed1f23597…` |
| シード -20261267 水／空気ミスマッチ | 836 のまま | クローン側出力 SHA `1ad7cebb…`、水 129,635、非空気 1,949,657 | **同一**（`1ad7cebb2128cc43…`、129,635、1,949,657） |
| `tsc --noEmit` | エラー 0 | 0 | **0** |
| 進捗（advancements） | 5/5 | 5/5 | 5/5 |
| モデル | 312/312 | 312/312 | 312/312 |
| 生物世界（living-world） | 19/19 | 19/19 | 19/19 |
| 描画バッチ | 11/11 | 11/11 | 11/11 |
| parity-strict | 40/40 | 40/40 | 40/40 |
| java121 | 31/31 | 31/31 | 31/31 |
| WASM 差分（aquifer / carver / fuzzy / rng64 / rtree） | すべて 0 | 0 / 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 / 0 |
| 保護ファイル `enderDragonModel.ts` | バイト同一 | `7513cb55…` | `7513cb55…`（同一） |
| 保護ファイル `enderDragonTextures.ts` | バイト同一 | `c7f0ec33…` | `c7f0ec33…`（同一） |
| 保護ファイル `environment.ts` | バイト同一 | `9ec3f16f…` | `9ec3f16f…`（同一） |
| 世界生成 `src/world/*` | 無変更 | 195 ファイル、集約 `1205f193…` | 同一（`1205f1931bfc5f57…`） |

- -20261267 の 836 は、クローンの生成結果とバニラ 1.21.1 のダンプを比べた値で、比較スクリプト（`scripts/d-20261267-compare-r60.ts`）が読むバニラ側ダンプはこの環境に無い。
  そのため比較のクローン側入力（同じ `Terrain.generate`、OW チャンク -4..3 の 64 チャンク）をハッシュし、ベースと修正版でビット同一であることを確認した
  （`scripts/freeze-20261126/gen-20261267.ts`）。バニラ側は固定なので、ミスマッチ数は 836 のまま変わらない。836 という値そのものはこの環境では再計測していない。
- WASM の差分件数は各テストの `diffMismatches`（aquifer 500,000 件、carver 5,000 トンネル、fuzzy 1,000,000 件、rng64 1,060,300 件、rtree 500,000 件）。

## 9. 制限・注意

- 測定はヘッドレス（描画は WebGL のスタブ）。レンダリングとブラウザの UI 遷移（死亡画面のボタン、クレジット画面の終了処理）は App 側の実装どおり
  `respawn()` / `activate()` を直接呼んで代替した。
- 修正後、襲撃は村の判定範囲（中心 ±32 m、最大 5×5 チャンク）が全て読み込まれるまで休止する。帰還直後は 30〜160 tick ほど止まってから再開した（§6.2）。
  バニラは中心チャンク 1 つだけを見るが、このクローンは村人とベッドをロード済みデータから数えるため、判定が読む範囲すべてを条件にした。
  休止中は襲撃のボスバーが消える（バニラと同じ）。プレイヤーが村から離れて村のチャンクが外れた場合も同じく休止する。
- 規則 A により、tick の途中で次元が変わった tick は、移動先の次元ではワールド系処理を行わない（空腹・効果時間・mob などがその 1 tick 進まない）。バニラの次元移動と同等の扱い。
- F1〜F6 を「R91 で直った」とする根拠は、§4.1 の対照実験（機構の再構成）と R95 での 33 ケースの測定。R88 のコードそのものでの検証はしていない。

## 10. 再現手順

```bash
python3 -c "import zipfile; zipfile.ZipFile('minecraft-121-freezefix-20261126.zip').extractall('mc')"   # LZMA 圧縮
cd mc && npm install
# F1〜F6 の全 33 ケース（4 並列で約 15 分）。第 2 引数に別ツリーの src を渡すと、そのツリーを測る
JOBS=4 scripts/freeze-20261126/matrix.sh /tmp/fix.jsonl
# 1 ケースだけ
node --import ./scripts/longsession/register.mjs scripts/freeze-20261126/run.ts F3 t0
# R1（変種: loaded / unloaded-t0 / unloaded-far / loaded-direct / unloaded-t0-direct）
node --import ./scripts/longsession/register.mjs scripts/freeze-20261126/r1.ts unloaded-t0
# ベースを測る: SRC_ROOT=<ベースを展開した場所>/src を付ける（そのツリーから node_modules と package.json が解決できること）
```

詳細は `scripts/freeze-20261126/README.md`、生データは `reports/freeze-20261126/`。
