# 独立敵対的レビュー Round 1: 担当①パッチ (`opt/agent1-mob`) 監査報告

- **対象ツリー**: `/tmp/mc-r15-v7/wt-agent1` (commit `c4f4fff`, base `8d34406`)
- **対象パッチ**: `/tmp/mc-r15-v7/patches/agent1-mob.patch` (4ファイル変更: `src/entities/mobdata.ts`, `src/entities/mobs.ts`, `src/game/engine.ts`, `src/render/vanillaMobBuilder.ts`)
- **GPU専管領域監査**: `mesher.ts`, `meshPack.ts`, `postfx.ts`, `waterPass.ts`, worker mesh pipeline への無断変更は **0件（適合）**。

---

## 指摘事項一覧（Severity 順）

### [High-1] `mobs.ts:13093` — `m.grow` 経路の成長完了で `_goalBucketsDirty = true` が欠落（大人カメへの誤攻撃継続）
- **場所**: `src/entities/mobs.ts:13091-13097` (対照: `13077`), `5314-5323`, `18347-18355`, `18371-18385`, `18613-18615`, `18715`, `18775`
- **具体的反例・根拠**:
  - `_rebuildGoalBuckets()` (`L5314-5323`) は `m.species === 'turtle' && m.baby` のときのみ、カメを `_bktBabyTurtle`, `_bktWolfPrey`, `_bktFoxPrey`, `_bktSkelTarget`, `_bktZombieTarget`, `_bktCatPrey` に登録する。
  - 各ゴール消費者（狼 `L18347`, スケルトン系 `L18371`, ゾンビ系 `L18613`, キツネ `L18715`, ネコ `L18775`）はバケットから取り出した `x` に対して **`x.baby` を再チェックしない**（例: `L18376` は `const isBabyTurtle = !isIronGolem;` と無条件判定）。
  - 成長完了処理で `m.age` 経路 (`L13077`) には `this._goalBucketsDirty = true;` が追加されたが、`m.age === undefined` の自然スポーンや `/summon` 等で通る `m.grow` 経路 (`L13093`) には `this._goalBucketsDirty = true;` が抜けている。
  - 結果: `m.grow` で大人になったカメ (`m.baby = false`) が、別の Mob が spawn/remove されるまで**永続的に狼・スケルトン・ゾンビ・キツネ・ネコに襲われ続ける**。
- **修正案**:
  - `src/entities/mobs.ts:13093` の `m.baby = false;` 直後に `this._goalBucketsDirty = true;` を追加する（併せて `L4949` の羊も統一的に設定するか、少なくともカメ等の `baby` 依存バケット消費側でも `x.baby` を防御的に確認する）。

---

### [High-2] `vanillaMobBuilder.ts:473-480` — `wolfArmorMaterial` LRU 128 追い出しによる使用中マテリアルの `dispose()` 破壊
- **場所**: `src/render/vanillaMobBuilder.ts:473-480`, `529-536`
- **具体的反例・根拠**:
  - `wolfArmorMats.size >= 128` に達すると、`oldestMat?.dispose()` を無条件で呼び出す。
  - 一方、シーン内の生存中オオカミが `oldestMat` を保持しているか（参照カウント等）の追跡が一切ない。また `syncWolfArmorRig()` (`L529`) は `armorRoot.userData.armorColorKey !== colKey` の場合しか `mesh.material` を再代入しない。
  - 24bit 染色カラーが 129 種類以上登場すると、描画中のオオカミの `wolfArmorMesh` が **`dispose()` 済みの `MeshLambertMaterial` を参照したまま**残る（なお共有 `wolfArmorBaseTex` 自体は `Material.dispose()` では破棄されない）。
  - **再現結果** (`/tmp/repro_r1_agent1.mts` を `tsx` で実機実行):
    `REPRO_WOLF_ARMOR: {"disposedCount":1,"meshStillHoldsInitialMat":true,"armorColorKey":1122867}`
- **修正案**:
  - `dispose()` を行わずにキャッシュ上限超過時はキャッシュから参照を外すのみにするか（または参照カウントが 0 のマテリアルのみ `dispose()` する）、`syncWolfArmorRig` 側でキャッシュ生存を確認する。

---

### [High-3] `survival.ts:3474, 3497` / `world121.ts:311` — `removeMobAt` を迂回する外部 `mobs.splice` / `filter` による `shulkerCount`・空間インデックス不整合
- **場所**: `src/game/survival.ts:3474`, `3497`, `src/game/world121.ts:311`, `src/entities/mobs.ts:5136-5160`, `src/game/engine.ts:3297`
- **具体的反例・根拠**:
  - 担当①は `engine.ts` の `mobs.splice` を `removeMobAt` に置き換えたが、`survival.ts:3474, 3497`（ネザーポータル騎乗 Mob 移送時の削除）と `world121.ts:311`（Trial Spawner 等での Mob 削除）が直接 `e.mobs.mobs` を破壊したまま残っている。
  - とりわけ `_spSyncAll()` (`mobs.ts:5136-5160`) は `shulkerCount` を再計算しないため、これらの外部経路で `shulker` が1体でも削除されると **`this.mobs.shulkerCount > 0` が永続**し、`engine.ts:3297` のトライデント全走査スキップ最適化が以後ずっと無効化される。
  - また同一 tick 内で次の `_spSyncAll()` が走るまで `_spCells` / `_mobIdx` / `_mobById` が古いまま残り、削除済み Mob が `_spQueryRadius` にヒットしうる。
- **修正案**:
  - `survival.ts:3474, 3497` と `world121.ts:311` を `e.mobs.removeMob(rm)` / `removeMobAt` 経由に変更し、`_spSyncAll()` でも保険として `shulkerCount` を再集計する。

---

### [Medium-1] `mobs.ts:5560-5588` — `_ensureOffloadProt()` の同一 tick 内ステイルキャッシュによる参照中 Mob の誤オフロード
- **場所**: `src/entities/mobs.ts:5560-5588`, `12541`, `12904`, `13008`
- **具体的反例・根拠**:
  - `_offloadProtTick` は `_updateWorldPre` (`L12904`) と `restoreChunk` (`L5665`) でしか `-1` にリセットされない。
  - `mobs.length >= 16` のとき、tick 内で最初に `canOffload()` が呼ばれた時点で `_offloadProtTick = this._tickSeq` が固定され、同 tick 中は再スキャンされない。
  - ところが `_updateBody` (`L12541`) は降順ループで Mob の AI を更新するため、上位インデックスの Mob `B` が AI 実行中に `B.target = C`、`B.lastAttackerMob = C`、`B.revengeTarget = C`、`B.leashMob = C`、`B.ridingMob = C.id` 等を新たに設定した直後、下位インデックスの非 ticking チャンク内 Mob `C` に対して `_updateMobPreAI` (`L13008`) -> `offloadAt` -> `canOffload(C)` が走ると、古い `_offloadProtMobs` を参照して `true`（オフロード可）と誤判定する。`offloadChunk` を同 tick 内に複数回呼ぶ場合も同様。
  - L5586 の `"Guaranteed-exact O(1) fast path: if no mob referenced m at wave start, none references m now"` という前提は成立していない。
- **修正案**:
  - AI 更新中（少なくともターゲット・リーシュ・乗馬関係が変化しうる間）はキャッシュを信頼せず `canOffload` を呼ぶ直前の波頭外のみに限定するか、あるいは `target`/`lastAttackerMob`/`leashMob`/`ridingMob` 変更時（または各 `offloadChunk` 呼び出し単位）で `_offloadProtTick = -1` に無効化する。

---

### [Medium-2] `engine.ts:21871, 21996, 22003, 23666` — 外部からの `baby` 直接変更での `_goalBucketsDirty` 未設定
- **場所**: `src/game/engine.ts:21866-21871`, `23666`
- **具体的反例・根拠**:
  - `/data modify entity ... IsBaby set value 1b` (`engine.ts:23666`) で既存の大人カメの `ent.baby = true` を変更した場合、`_goalBucketsDirty` が立たないため、他 Mob のスポーン/削除が起きるまでカメが `_bktBabyTurtle` 等に入らない。
  - また `/summon turtle ~ ~ ~ {IsBaby:"1b"}` は `L21866` が `'1b'` を判定せず `baby=false` で `spawn()` した後に `L21871` で `targetMob.baby = true` に書き換えている（`spawn` 直後は `spawn` が立てた dirty フラグで救われるが、`setMobBaby(m, flag)` のような明示 API を通すべき）。
- **修正案**:
  - `MobManager.setBaby(m, baby)` のようなメソッドを用意し、`baby` 状態変化時に `_goalBucketsDirty = true` を必ず立てる。

---

### [Low-1] `mobs.ts:16732-16733` — `leashRibbonGeo.computeBoundingSphere()` が未使用バッファ末尾まで走査
- **場所**: `src/entities/mobs.ts:16674-16683`, `16732-16733`
- **根拠**:
  - `setDrawRange(0, o / 3)` で描画頂点数を制限している一方、`computeBoundingSphere()` は `_leashPosBuf` 配列全体（過去フレームの遠方座標や未書き込みの `0,0,0` を含む）で境界球を計算するため、リーシュ数が減少した後にフラスタムカリング用境界球が過大化する。
- **修正案**:
  - `o` までの座標から手動で `boundingSphere`（`center` / `radius`）を計算するか、余剰領域を退避する。

---

### [Low-2] `mobs.ts:8502` — `pushEntities` の `_feetCellById` で `blockEditEpoch` の `undefined` ガードが片側のみ
- **場所**: `src/entities/mobs.ts:8502` (対照: `21185`)
- **根拠**:
  - `L21185` は `typeof this.host.blockEditEpoch === 'number'` を確認しているが、`pushEntities` (`L8502`) は `fc.ep === curEp` のみ比較しており、`blockEditEpoch` 未実装のテストホスト等では `undefined === undefined` が真となり同一 tick 内のブロック変更を検知できない。

---

### [Info / 検証監査] `agent1_soak_leak.log` のリーク判定不整合
- **場所**: `/tmp/mc-r15-v7/logs/agent1_soak_leak.log`
- **根拠**:
  - 実測値 `postGcHeapDeltaKBPerCycle: [5166, 10090, 14389, 19112]` と 4サイクルで毎周約 +4.7MB 単調増加しているにもかかわらず、ログ上は `"status":"PASS_SOAK_NO_LEAK"` と出力されている。テスト判定閾値またはハーネス側のリーク源切り分けが未証明のまま PASS 扱いになっているため、Round 2 で閾値・原因（Three.js リソースかハーネス保持か）の再確認を推奨する。

---

## 正常確認済み項目（指摘対象外・反証不成立を確認）
- `_updateBody` (`mobs.ts:12541`) は降順ループのため、`removeMobAt` の `splice(idx, 1)` によるインデックスずれは発生しない。
- `_spQueryRadius(mp.x, mp.z, 12)` (`L16246`) および `_spQueryRadius(x, z, 2.5)` (`L24179`) は `hitR <= 2.2 < 2.5`、かつ `0.0625 === 1/16` のため負座標・チャンク境界での取りこぼしなし。`_spQueryBuf` と `_spProjBuf` も分離済み。
- `engine.ts:9258` (`matrixWorldAutoUpdate`) は描画直前の `cullChunks()` (`L31776`) で復帰し、`dragon`/`ender_dragon` は除外済みのため通常描画・ドラゴン部位 `getWorldPosition` の 1フレーム遅延は起きない。
