# 独立敵対的レビュー Round 1：担当③パッチ（`opt/agent3-redstone`）破壊監査報告

- **監査対象**: `/tmp/mc-r15-v7/patches/agent3-redstone.patch`（1,646行）および `/tmp/mc-r15-v7/wt-agent3`（commit `0ba9a39`, 基準 `8d34406`）
- **監査担当**: 担当⑤（独立レビュアー・読み取り専用監査、コード変更なし）
- **変更ファイル一覧 (`git diff --stat 8d34406..HEAD`)**:
  - `src/game/engine.ts` (+? / -?, 532 lines changed)
  - `src/game/survival.ts` (41 lines changed)
  - `src/systems/deviceOptimizations.ts` (+428 lines, new)
  - `src/systems/redstone.ts` (132 lines changed)
  - `src/ui/Stations.tsx` (+1)
  - `src/ui/inventoryChest.tsx` (2 lines changed)
- **総評**: **Critical 0件 / High 3件 / Medium 2件 / Low 2件**。
  `tsc --noEmit`（2048MB）は **0 エラー（`TSC_OK`）**、GPU 専管領域への違反も **0 行**。`DropGridIndex` と `ContainerMetaTable` の計算式自体はベースラインと一致することを確認した。一方で、**`ContainerMetaTable` の `markContainerDirty` 漏れがディスペンサー・`/clone`・UI操作・`clearChunks` に複数箇所残存**しており、さらに **`ActiveStationTracker` が `Stations.tsx` のかまど投入や `/clone` でスリープから復帰できない致命的欠陥**が実コード上で確認された。

---

## 1. 5つの必須監査項目：合否サマリ

| # | 監査対象 | 判定 | 根拠・検証結果 |
|---|---|---|---|
| 1 | `ContainerMetaTable`（世代・空き/満杯・ダブルチェスト信号キャッシュ） | **FAIL（High-1, High-2, Medium-1）** | `V.fullnessSignal` との計算等価性テスト（Test 2, 400通り）は **0 mismatches**。しかし、`ejectFrom`（ディスペンサー失敗戻し・空バケツ返却・シュルカー設置）、`/clone`（`survival.ts:6228-6248`）、UI操作（`dropContainerSlot` / `bundleContainerClick`）、`clearChunks()`、`seedNatural` 等のミューテーション経路で `markContainerDirty` / `delete` / `clear` が漏れており、古い `ContainerSummary`（`nonEmptySlots=0` / 誤った `singleSignal`）を返し続ける（PoC-1 再現済）。 |
| 2 | `DropGridIndex`（ホッパー×落下アイテム空間索引） | **PASS** | 負座標・`Math.floor` 境界・2×2 セル跨ぎ・SUCK_AABB 境界（`±0.625`, `0.625`, `2.0`）・`xp_orb` 除外・複数ホッパー同時吸い込み・枯渇圧縮を含む 1,169+ 個ドロップ × 81 ホッパーの比較テスト（Test 1）で **0 mismatches**、厳密降順および圧縮後残存数一致を確認。 |
| 3 | `ActiveStationTracker`（かまど・醸造台稼働リスト） | **FAIL（High-3）** | `Stations.tsx:346` (`furnacePut`) が `markContainerDirty(engine.stationKey)` を **第2引数 `wakeStation=true` なし** で呼んでいるため、UI を開いたまま精錬完了→スリープ後に再投入すると永遠にスリープしたまま動かない（PoC-2 再現済）。また `survival.ts:6244-6248` (`/clone`) で移動・複製した稼働中かまどが `wake` されない。 |
| 4 | `redstone.ts`（`hoppers`, `dueReps`, `_hopperOrder`, `burnoutUntil`） | **PASS（Low-1）** | `hoppers` は `register` / `onBlockChanged` / `unloadChunk` / `reset` の全4経路で同期。`dueReps` は 16 超過時に6配列一括倍増し、`hasAnySideLocker` の2パス（非ロック→ロック）は元の2値安定ソートと同順。`burnoutUntil` の重複ループ統合も機能等価。 |
| 5 | `tsc --noEmit` および GPU 専管領域境界 | **PASS** | `NODE_OPTIONS="--max-old-space-size=2048" ./node_modules/.bin/tsc --noEmit` で **`TSC_OK`（0 エラー）** を確認。`mesher.ts`, `meshPack.ts`, `postfx.ts`, `waterPass.ts`, worker mesh pipeline の変更は **0 行**。 |

---

## 2. 検出事項一覧（Severity 別）

### [High-1] `engine.ts` ディスペンサー発射失敗・バケツ返却・シュルカー設置・UI操作等での `markContainerDirty` 漏れ
- **箇所**:
  - `src/game/engine.ts:16829, 16841, 16848, 16889, 16918, 16921, 16930, 16943, 16949, 16958, 17340`（`ejectFrom` 内 `insertStack(this.containers[...], ...)` 戻し・バケツ返却）
  - `src/game/engine.ts:17333`（ディスペンサーによるシュルカーボックス設置時の `this.containers[tx,ty,tz] = slots`）
  - `src/game/engine.ts:18899-18907`（`bundleContainerClick`）、`src/game/engine.ts:27484-27492`（`dropContainerSlot`）
  - `src/game/engine.ts:16543`（`shatterDecoratedPot` の `delete this.containers[cKey]`）、`src/game/engine.ts:32928-32931`（`promoteExtraItemFrame`）
  - `src/game/survival.ts:4883-4906`（`seedNatural` によるコンテナ初期化）
- **根拠・反例（PoC-1 再現済）**:
  - `ejectFrom` は冒頭の `stackFrom()`（L16618）でアイテムを1個取り出して `markContainerDirty(key)` を呼ぶ。
  - ディスペンサー内に `water_bucket` 等が **1個だけ** 入っていた場合、`stackFrom()` 時点でスロットが空（`nonEmptySlots = 0`, `singleSignal = 0`）になった状態が `ContainerMetaTable` にキャッシュされ得る。
  - 直後に発射が失敗（または水汲み・水設置成功で空バケツを返却）して `insertStack(this.containers[key], ...)` でアイテムを書き戻しても `markContainerDirty(key)` が呼ばれないため、**キャッシュ上は `nonEmptySlots = 0`, `singleSignal = 0` のまま固まる**（コンパレータ出力が 0 のままになり、かつ下向きホッパーが「空」と誤認してバケツを吸い出さなくなる）。
  - 同様にプレイヤーがコンテナ UI 上で Q キーによるドロップ（`dropContainerSlot`）やバンドル右クリック（`bundleContainerClick`）を行っても `markContainerDirty` が呼ばれず、ホッパーの空き判定・コンパレータ出力が古いままになる。
- **修正案**:
  - `ejectFrom` の全 `insertStack(this.containers[key], ...)` 経路および L17333 で `this.markContainerDirty(...)` を呼ぶ。
  - `dropContainerSlot`（変更成功時）・`bundleContainerClick`（`changed === true` 時）・`seedNatural`（代入時）で `markContainerDirty` を呼び、`shatterDecoratedPot` / `promoteExtraItemFrame` の削除時に `_containerMeta.delete` を呼ぶ。

---

### [High-2] `survival.ts` `/clone` コマンドおよび `engine.ts` `clearChunks()` でのキャッシュ・ステーション追跡同期漏れ
- **箇所**:
  - `src/game/survival.ts:6228-6249`（`runCommand` 内 `/clone`）
  - `src/game/engine.ts:4808-4865`（`clearChunks`）
- **根拠・反例**:
  - `/clone`（`move` 時のソース削除 L6228-6229 およびターゲットへのコピー/削除 L6238-6248）で `e.containers` と `e.furnaces` を直接書き換え・削除しているが、`ContainerMetaTable`（`markDirty` / `delete`）も `ActiveStationTracker`（`wake` / `remove`）も一切更新されない。
  - その結果、`/clone` 先にコピーされたチェスト・ホッパーの `ContainerSummary` がコピー前の空/別状態のキャッシュを返し続け、`/clone` で移動・複製した稼働中かまど（`burn > 0` や燃料+材料あり）は `ActiveStationTracker` に登録されず**永遠に精錬が停止する**。
  - また `engine.ts:4562`（`applyDimensionStore`）には `_containerMeta.clear()` / `_activeStations.clear()` がある一方、`clearChunks()`（L4808）には欠落しているため、ワールドリセットや新規ロード時に旧キャッシュが残る経路がある。
- **修正案**:
  - `/clone` 内で `e.containers` 削除時に `_containerMeta.delete(sk/dk)`（または `markContainerDirty`）、代入時に `markContainerDirty(dk, true)`、および `e.furnaces` 削除・代入時に `_activeStations.remove` / `wake` を呼ぶ（あるいは Public ヘルパー `syncClonedBlockEntity(key)` を用意する）。
  - `clearChunks()` 内にも `this._containerMeta.clear(); this._activeStations.clear(); this._stationDirty = true;` を追加する。

---

### [High-3] `Stations.tsx:346` (`furnacePut`) で `wakeStation = true` 欠落によりかまどがスリープから復帰しない
- **箇所**: `src/ui/Stations.tsx:346`
- **根拠・反例（PoC-2 再現済）**:
  ```ts
  if (slots[dest]) slots[dest]!.count += n; else slots[dest] = { ...s, count: n };
  engine.markContainerDirty?.(engine.stationKey); // ← 第2引数 wakeStation=true が無い！
  ```
  - プレイヤーがかまど UI を開いた状態で 1 回目の精錬が完了し、`burn <= 0 && progress <= 0 && !canIgnite` により `updateStations` が `active.delete(key)` でかまどをスリープさせる。
  - その後 UI を閉じずに `furnacePut`（クリック投入やレシピブック投入）で燃料や材料を入れても、`markContainerDirty(key)` のデフォルトが `wakeStation = false` のため `_activeStations.wake(key)` が呼ばれず、**UI 上に材料・燃料が揃っているのに精錬が一切始まらない**。
- **修正案**:
  - `src/ui/Stations.tsx:346` を `engine.markContainerDirty?.(engine.stationKey, true);` に変更する。

---

### [Medium-1] `engine.ts` `getContainerAnalogSignal` / `getDoubleChestAnalogSignal` で `AnalogSignal` の `new Array(27).fill(null)` 初期化時の追跡漏れ・安全ガード
- **箇所**: `src/game/survival.ts:6732-6748` (`analogSignal`), `src/systems/deviceOptimizations.ts:1040-1085`
- **根拠**:
  - `analogSignal` でダブルチェストの片側 `e.containers[key]` が未初期化だった場合、`e.containers[key] = new Array(27).fill(null)` を生成して `getDoubleChestAnalogSignal` に渡す。空配列同士なら問題ないが、外部スクリプトやテストが `e.containers[key]` に直接 `Stack[]` を代入した場合（`markContainerDirty` を経由しない直接代入）、`metas` 上の `gen` と `summaryGen` が一致し続けるため変更を検知できない。
  - 同様に `engine.ts:21766`（構造物ロード時のアイテムフレームコンテナ設定）等でも直接代入が存在する（アイテムフレームは `ANALOG_CONTAINERS` 外だが `containers` 共有のため `markContainerDirty` 統一が望ましい）。
- **修正案**:
  - ミューテーション経路の漏れを全て塞ぐとともに、`ContainerMetaTable` に「開発/検証時のみ参照一致＋要素比較するアサーションモード」を用意して回帰テスト可能にすることを推奨する。

---

### [Medium-2] `engine.ts` ホッパー `hopperTransfer` で `composter` / `jukebox` / `chiseled_bookshelf` との連携時の周辺更新確認
- **箇所**: `src/game/engine.ts:17670-17780`
- **根拠**:
  - `hopperTransfer` の `pushed` / `pulled` 分岐では最後に `markContainerDirty(ownKey)` および `markContainerDirty(destKey/aboveKey, true)` が呼ばれており、ホッパー自身の `ownSummary` も再取得されている。ここは正常に設計されているが、`destIsSingleRaw`（L17638）が `destination === this.containers[destKey]` で判定されるため、ダブルチェスト時は `destFullSkip` 最適化がスキップされる（安全側の挙動だが、ダブルチェストではフルスキップの恩恵がない）。

---

### [Low-1] `redstone.ts:2926` `unloadChunk` の早期 return ガードと `hoppers` の整合性前提
- **箇所**: `src/systems/redstone.ts:2922-2932`
- **根拠**:
  - `unloadChunk` は `const n = this.active.takeChunkCoords(...); if (n === 0) return;` の後に `this.hoppers.deleteCoord(x, y, z)` を行う。現状 `register` が常に `active` と `hoppers` を同時登録するため乖離しないが、将来 `active` から外れたホッパーを `hoppers` に残す変更を加えると `unloadChunk` でリークする。

---

### [Low-2] `deviceOptimizations.ts:969` `maxStackCache` のモジュールグローバル保持
- **箇所**: `src/systems/deviceOptimizations.ts:968-982`
- **根拠**:
  - 4,096 エントリ上限で抑えられており通常プレイでは安全だが、テストやホットリロードで `resolve(name)?.stack` が動的に変わる場合はキャッシュがクリアされない。

---

## 3. 検証・再現テスト結果（`/tmp/mc-r15-v7/audit_agent3_repro.mts`）

- **`./node_modules/.bin/tsc --noEmit` (`--max-old-space-size=2048`)**: **`TSC_OK`（0 エラー）**
- **GPU 専管領域チェック (`git diff --stat 8d34406..HEAD`)**: `mesher.ts`, `meshPack.ts`, `postfx.ts`, `waterPass.ts`, worker mesh pipeline への変更 **0 行**。
- **再現スクリプト実行結果**:
  ```text
  === TEST 1: DropGridIndex vs Baseline Reverse Loop (5,000 drops, negative coords, 2x2 borders, multi-hopper) ===
  PASS Test 1 (DropGridIndex): hoppers=81, remaining=1031, 0 mismatches
  === TEST 2: ContainerMetaTable vs V.fullnessSignal parity (single & double chest) ===
  PASS Test 2 (ContainerMetaTable fullnessSignal parity): 400 comparisons, 0 mismatches
  === TEST 3: PoC Reproduction of ContainerMetaTable & ActiveStationTracker Stale Cache Bugs ===
  POC-1 (Dispenser return/fail without markDirty): staleSig=0 (actual=2), staleNonEmpty=0 (actual=1)
  POC-2 (Stations.tsx:346 furnacePut without wakeStation=true): active.has(key)=false (expected=true)
  ```

## 4. 統合判定・推奨アクション

- **現時点の判定**: **要修正（High 3件の修正がマージ前必須）**。
- **マージ前必須修正**:
  1. **[High-1]** `engine.ts` のディスペンサー失敗戻し／バケツ返却／シュルカー設置、`dropContainerSlot`、`bundleContainerClick`、`seedNatural` 等への `markContainerDirty` 追加。
  2. **[High-2]** `survival.ts` `/clone` および `engine.ts` `clearChunks()` への `ContainerMetaTable` / `ActiveStationTracker` 同期・クリア追加。
  3. **[High-3]** `src/ui/Stations.tsx:346` の `markContainerDirty(engine.stationKey, true)` 修正。
