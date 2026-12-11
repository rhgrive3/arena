# 独立敵対的レビュー Round 1：担当④パッチ（`opt/agent4-lighting`）破壊監査報告

- **監査対象**: `/tmp/mc-r15-v7/patches/agent4-lighting.patch`（1,384行）および `/tmp/mc-r15-v7/wt-agent4`（commit `1afa6c8`, 基準 `8d34406`）
- **監査担当**: 担当⑤（独立レビュアー・読み取り専用監査、コード変更なし）
- **変更ファイル一覧 (`git diff --stat 8d34406..HEAD`)**:
  - `src/game/engine.ts` (+44 / -4)
  - `src/game/world121.ts` (+56 / -26)
  - `src/systems/lighting.ts` (+179 / -24)
  - `src/world/lightField.ts` (+89 / -104)
- **総評**: **Critical バグは 0 件**。懸念された 4,096 要素リングキュー・`Uint16Array` ラップアラウンド・`PW_BUCKETS` 動的拡張・GPU境界はいずれも数学的および実測再現テストで安全性を確認した。一方で、**High 1 件（モジュールグローバル `s3Data` による最大 1.73 MiB チャンクバッファ強参照リーク）**、**Medium 2 件**、**Low 3 件** の実コード上の欠陥・エッジケースを検出した。

---

## 1. 7つの必須監査項目：合否サマリ

| # | 監査項目 | 判定 | 根拠・検証結果 |
|---|---|---|---|
| 1 | `lighting.ts` / `lightField.ts` 4,096 要素リングキュー溢れ | **PASS（条件付き・Low指摘1件）** | 3D マンハッタン球殻 $S(d)=4d^2+2$ かつ `nd <= 13` ガード＋重複排除により、最大同時キュー長は $S(12)+S(13)=1{,}256 < 4{,}096$、総プッシュ数も $\sum_{d=0}^{13} S(d)=3{,}303 < 4{,}096$。純暗黒巨大洞窟＋密光源クラスタの比較テスト（Test 1）でも **0 mismatches**。ただし `customLuts.maxEmit > 15` 時の実行時オーバーフローガードが存在しない（Low-1）。 |
| 2 | `lightField.ts` `Uint16Array` (`stamp` / `colRangeStamp` / `colOpqStamp`) ラップアラウンド | **PASS** | 全 5 箇所の `++gen`（L264, L1270, L2159, L2340, L3340）すべてが `if (++gen === 0xffff)` で3配列を一括ゼロクリアし `gen = 1` に戻す。66,000 回連続呼び出し（65,535 境界跨ぎ）の再現テスト（Test 2）で **wrapErrors = 0**。 |
| 3 | `PW_BUCKETS` 初期容量縮小 (`16384→2048`) と `pushPwBucket` 拡張 | **PASS** | 6 方向（`+X/-X/+Z/-Z/+Y/-Y`）すべてで `nextLen === nextCap` 時に倍増＋`PW_BUCKETS[nlv]` 更新＋ループ後 `bLenArr[nlv] = nextLen` 書き戻しを実施。読み取り `PW_BUCKETS[lv]` と書き込み `PW_BUCKETS[nlv]` (`nlv = lv - 1`) は非エイリアス。3,375 光源配置でバケット長 2,048 超過を強制した比較テスト（Test 3）で **0 / 4,096 mismatches**。 |
| 4 | `lighting.ts` `prefetchLightingSlices3x3` / `directSkyLightAt` スライス直接参照 | **FAIL（High 1件 / Medium 1件）** | `y` 範囲外・未ロード隣接チャンク・`EMPTY_CHUNK_DATA`（長さ `16*16*HEIGHT`）・`getLoadedChunk` と `getCell` の整合性は一致し Test 1 で 0 mismatches。しかしモジュールグローバル `s3Data[9]` が関数終了時・早期 return 時にクリアされず、**最大 9 チャンク（1.73 MiB）の `Uint16Array` がアンロード後も永続リーク**する（High-1）。また `sData.length < height * 256` の短縮スライス渡来時に境界未検査（Medium-2）。 |
| 5 | `engine.ts` `_dynLightBits` (512B) の網羅性・範囲外アクセス・68 KiB LUT 非再導入 | **PASS（Low指摘2件）** | 68 KiB emission LUT の再導入なし（512B ビットセットのみ）。全 1,098 ブロック（`maxId=1097`, 動的発光 61 種）および `bid=0..4100` の等価性テスト（Test 4）で **0 mismatches**。ただし `bid >= 4096` フォールバックで `ID.light..ID.ominous_vault` 判定が欠落（Low-2）、また `ensureDynLightBits` が配列長のみ監視（Low-3）。 |
| 6 | `world121.ts` `chunkTracked` と 4 マップの整合性 | **CONDITIONAL PASS（Medium 1件 / Low 1件）** | 全 `.set()` / `.delete()` / `apply()` で更新され、`untrackChunkEntry` L117 に 4 マップ残存チェックがあるため異種置換時の誤削除は防止されている。ただし `onBlockChanged` L840–849 で `spawner` を別の `rigKinds` ブロック（`trial_spawner`/`vault` 等）で直接上書きした際に `monsterSpawners` 削除・`untrackChunkEntry` がスキップされる既存欠陥が残存（Medium-1）。また `load()` 破損座標（非有限値）の `NaN` キー残留および 44-bit `HeapNumber` 割当（Low-4）。 |
| 7 | GPU 専管領域への無断変更・mesh dirty 契約違反 | **PASS** | `mesher.ts`, `meshPack.ts`, `postfx.ts`, `waterPass.ts`, worker mesh pipeline への変更は **0 行**。`getLightChunkSlice` / `_lightSlice` の更新・破棄契約（`engine.ts` L6060, L8694）も破壊なし。 |

---

## 2. 検出事項一覧（Severity 別）

### [High-1] `lighting.ts` モジュールグローバル `s3Data` による最大 1.73 MiB チャンクバッファ永続リーク
- **箇所**: `src/systems/lighting.ts` L197–224 (`s3Data`, `prefetchLightingSlices3x3`), L274–398 (`directionalBlockLightAt`), L590–695 (`directionalSkyLightAt`)
- **根拠・反例**:
  - `s3Data: (Uint16Array | null)[] = new Array(9).fill(null)` はモジュールスコープの強参照配列である。
  - `prefetchLightingSlices3x3(getChunkSlice, cx0, cx1, cz0, cz1)` は `cx0..cx1`, `cz0..cz1` の範囲（チャンク境界付近でない場合は 2×2 = 4 スロット）しか上書きせず、未使用スロット（`2, 5, 6, 7, 8`）には過去のクエリで参照した別チャンク・別ディメンションの `Uint16Array` が残存し続ける。
  - さらに `directionalBlockLightAt` / `directionalSkyLightAt` の正常終了時・早期 return 時（`need` 達成や `selfMask === FACE_ALL` 等）のいずれでも `s3Data.fill(null)` を実行しない。
  - 結果として、ワールド切替・ディメンション移動・チャンクアンロード・`Engine.dispose()` 実行後も、最大 **9 チャンク × 192 KiB = 1.73 MiB** の `Uint16Array` が GC 回収不能のままモジュールスコープにピン留めされる（担当⑤の長時間メモリリーク防止要件と真っ向から衝突）。
- **修正案**:
  - `directionalBlockLightAt` および `directionalSkyLightAt` において `prefetchLightingSlices3x3` 呼び出し後の全 return 経路を `try { ... } finally { s3Data.fill(null); }` で保護するか、アンロード／ワールド破棄フックから呼ばれる `clearLightingSliceCache()` を追加し、加えて `prefetchLightingSlices3x3` の冒頭で未使用スロットを含めクリアする（9 要素の `null` 代入は数 ns でホットパス影響は無視可能）。

---

### [Medium-1] `world121.ts` `onBlockChanged` で `spawner` を他の `rigKinds` ブロックで直接上書きした際の `monsterSpawners` / `chunkTracked` 取り残し
- **箇所**: `src/game/world121.ts` L840–849
- **根拠・反例**:
  ```ts
  const rkNow = this.rigKinds.get(id);
  if (rkNow) {
    this.netherRigs?.set(`${x},${y},${z}`, x, y, z, rkNow, this.rigOptions(rkNow, x, y, z));
    if (rkNow === 'spawner' && !this.monsterSpawners.has(`${x},${y},${z}`)) { ... }
  } else if (this.rigKinds.has(previousId)) {
    const sk = `${x},${y},${z}`;
    this.netherRigs?.remove(sk);
    this.monsterSpawners.delete(sk);
    this.untrackChunkEntry(x, z, sk);
  }
  ```
  - 座標 `(x, y, z)` にあった `spawner`（`rigKinds` 登録済み）を、`trial_spawner` や `vault`、`ominous_vault` などの別種 `rigKinds` ブロックで直接置換した場合、`rkNow` が truthy（かつ `'spawner'` 以外）となるため `else if` 節が実行されない。
  - その結果、`this.monsterSpawners` と `this.chunkTracked` に消滅済みスポナーのエントリが残留し、次回ティックまたは `unloadChunk` まで不要なスポナー処理・追跡状態が残る（基準 `8d34406` 由来の既存バグだが、担当④が `chunkTracked` 導入時にそのまま引き継いでいる）。
- **修正案**:
  - `if (rkNow)` ブロック内でも `if (rkNow !== 'spawner' && this.rigKinds.get(previousId) === 'spawner')` の場合に `this.monsterSpawners.delete(sk); this.untrackChunkEntry(x, z, sk);` を実行する。

---

### [Medium-2] `lighting.ts` `sData` / `sl.data` の配列長未検証による短縮バッファ混入時の契約脆弱性
- **箇所**: `src/systems/lighting.ts` L257, L352, L394, L451, L515, L563, L587
- **根拠・反例**:
  - `LightingChunkSlice` は公開インターフェース（`export interface LightingChunkSlice`）であり、`data.length >= height * 256` が呼び出し側暗黙契約になっている。
  - 現行 `engine.ts` の `EMPTY_CHUNK_DATA` は `16 * 16 * HEIGHT` 確保のため実害は出ないが、テスト・モック・将来の疎スライス実装から `data.length < height * 256` が渡された場合、`sData[idx]` が `undefined` になり `if (c === 0)` 等の fast-path 分岐を素通りし、`undefined` が数値演算に混入する（V8 の配列アクセス・算術 IC の多相化も誘発）。
- **修正案**:
  - `prefetchLightingSlices3x3` および `selfSlice` 取得時に `sl.data.length >= (sl.height << 8)` を検証し、満たさない場合は `null`（`getCell` フォールバック）に落とす。

---

### [Low-1] `lighting.ts` / `lightField.ts` 4,096 要素リングキューの防御的上限チェック欠如（`maxEmit > 15` 拡張耐性）
- **箇所**: `src/systems/lighting.ts` L190–193, L310, L626 / `src/world/lightField.ts` L170–173, L625–627, L3360–3361
- **根拠**:
  - バニラ仕様 `MAX_LIGHT === 15` かつ `nd <= 13` においては、3D マンハッタン距離 $d$ の球殻格子点数 $S(d) = 4d^2 + 2$ より、最大同時キュー要素数は $S(12) + S(13) = 578 + 678 = 1{,}256 < 4{,}096$、探索全体の総エンキュー数も $\sum_{d=0}^{13} S(d) = 3{,}303 < 4{,}096$ であり、**現行仕様では絶対に溢れない**。
  - ただし `lightField.ts` は `LightFieldLuts.maxEmit` を外部オプションとして受け取る構造であり、仮に将来 `maxEmit > 15` のカスタム LUT が渡された場合、リングキュー上書き・`VOL` 境界外アクセスがサイレントに発生する。
  - また `lighting.ts` L188–189 および `lightField.ts` L170 のコメントにある `<= 1464`（$S(13)+S(14)$ 相当）は実際の上界 `1256` より保守的で無害だが、実コードの `nd <= 13` 条件と微小にズレている。
- **修正案**:
  - `LightFieldLuts` 生成・受領時に `maxEmit = Math.min(15, luts.maxEmit)` でクランプする（ホットパス外なのでコスト 0）。

---

### [Low-2] `engine.ts` `_dynLightBits` の `bid >= 4096` フォールバック分岐での `ID.*` 判定欠落
- **箇所**: `src/game/engine.ts`（`blockLightAtUncached` 内 `isDynamicId` コールバック）
- **根拠**:
  - 現行カタログは `ALL_BLOCKS.length === 1098`（`maxId = 1097 < 4096`）であり、かつセル形式が 12-bit ブロック ID（`cell & 0x0fff`）のため現行環境では到達不能（Test 4 で 0 mismatches）。
  - ただし `bid >= 4096` 分岐を書いているにもかかわらず `ID.light..ID.ominous_vault` チェックが抜け、名前部分一致（`candle`/`copper_bulb`）しか残っていないため、将来 12-bit 拡張時に不整合を生む。
- **修正案**:
  - `bid >= 4096` フォールバックにも `ID.light` 等を含めるか、12-bit 制約を前提に `bid & 0x0fff` で統一する。

---

### [Low-3] `engine.ts` `ensureDynLightBits()` の無効化条件が配列長依存
- **箇所**: `src/game/engine.ts`（`ensureDynLightBits`）
- **根拠**:
  - `ALL_BLOCKS.length` と `BLOCKS.length` の変化しか見ていないため、配列長を変えずに要素を差し替えた場合（ホットリロード・単体テストでのモック差し替え等）にビットセットが再構築されない。通常プレイでは問題ない。

---

### [Low-4] `world121.ts` `load()` 非有限座標耐性と `chunkTrackKey` の 44-bit `HeapNumber` 割当
- **箇所**: `src/game/world121.ts` L109 (`chunkTrackKey`), L1690–1696 (`apply` / `load`)
- **根拠**:
  - 破損セーブデータ等で `x` / `z` に `NaN` や `Infinity` が入った場合、`chunkTracked` に `NaN` キーで登録され、`unloadChunk(cx, cz)` で二度と回収できない。
  - また `chunkTrackKey` の `(cx + 2097152) * 4194304 + (cz + 2097152)` は V8 の 31-bit Smi 範囲（`[-2^30, 2^30 - 1]`）を超える 44-bit 数値になるため、`trackChunkEntry` / `untrackChunkEntry` / `unloadChunk` のたびに `HeapNumber` が割り当てられる（`Math.abs(cx) < 16384 && Math.abs(cz) < 16384` の常用座標なら 30-bit Smi に収められる）。

---

## 3. 再現・ストレステスト生結果（`/tmp/mc-r15-v7/audit_agent4_repro.mts`）

基準 `8d34406`（`/tmp/mc-r15-v7/work/source`）と担当④ `1afa6c8`（`/tmp/mc-r15-v7/wt-agent4`）をフルブロックカタログ（`ALL_BLOCKS = 1,098`, `maxId = 1,097`）上で直接比較した実測結果：

```text
Loaded catalog: ALL_BLOCKS=1098, glowstone=96 (light=15), stone=3, water=8
=== TEST 1: lighting.ts 3D BFS worst-case open-air & dense cluster parity ===
Test 1 mismatches: 0 (nonZeroBlk=2/13, nonZeroSky=11/13, darkBlk=0, darkSky=0)
=== TEST 2: lightField.ts Uint16Array gen wraparound (66,000 calls) ===
Test 2 (66,000 calls): expectedBlk=12, expectedSky=13, wrapErrors=0, darkExpected=0, darkGot=0
=== TEST 3: PW_BUCKETS growth > 2048 & LightFieldCache parity ===
Test 3 (emitters=3375, PW_BUCKETS growth > 2048): cacheMismatches=0 / 4096 (nonZero=4096)
=== TEST 4: _dynLightBits parity against baseline isDynamicId ===
Test 4 (_dynLightBits parity, maxId=1097, ALL_BLOCKS=1098, dynTrue=61): dynMismatches=0
```

## 4. 統合判定・推奨アクション

- **現時点の判定**: **条件付き承認（Conditional Approve）— High-1 の修正を統合前必須とする**。
- **マージ前必須修正**:
  1. **[High-1]** `src/systems/lighting.ts` の `s3Data` 参照をクエリ終了時（`finally`）に必ず `null` クリアし、最大 1.73 MiB のチャンクバッファ強参照リークを塞ぐこと。
- **推奨修正（併せて対応）**:
  2. **[Medium-1]** `src/game/world121.ts` L840–849 で `spawner` → 別 `rigKinds` 上書き時にも `monsterSpawners` / `chunkTracked` を削除すること。
  3. **[Medium-2]** `src/systems/lighting.ts` のスライス受領時に `sl.data.length >= (sl.height << 8)` を検証すること。
