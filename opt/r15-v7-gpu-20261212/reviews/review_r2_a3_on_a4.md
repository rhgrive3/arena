# Round 2 独立敵対的レビュー: A-4 改訂版設計書 (`a4_mesher_binary_greedy_design.md` Rev.2) 監査

- **レビュー担当**: 担当 A-3（レンダーパス・PostFX・Environment）
- **監査対象**: `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a4_mesher_binary_greedy_design.md`（Rev.2）
- **照合リファレンス**:
  - `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a1_packed_quad_design.md`（Rev.2）
  - `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a5_section_dirty_worker_design.md`（Rev.2）
  - `/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/src/world/mesher.ts`, `src/render/environment.ts`（読み取り専用）

---

## 総評

Round 1 の指摘（`slice` 値域 `-1..15`、3-bit $D_4$ `uvMode`、`tintKind` 別パレット、`grass_block_side_overlay`、`cOver`/`tile>=16384` フォールバック、Greedy Y 境界クランプ等）は概ね統合されている。一方で、実コード `mesher.ts` / `environment.ts` および A-1 Rev.2 / A-5 Rev.2 と厳密突合した結果、**色空間（Linear vs sRGB）の致命的乖離、全レイヤ `directPack` 途中フォールバック時のデータ破損、Sparse 経路でのセクション上境界（天井下面）欠落**の 3 件の Critical、および **座標転置時の 4 隅番号定義漏れ**等の 4 件の High が検出された。実装着手前に以下の修正が必須である。

---

## 1. Critical（実装・視覚等価性の致命的欠陥）

### C-1: `tintRgb` の Linear vs sRGB 色空間不整合（A-1 `MC_PACKED_QUAD_SRGB_VC` との致命的乖離）
- **根拠**:
  - `mesher.ts` L128–144, L2837–2850 および `environment.ts` L822 の実コードでは、`tint`（`Float32Array`）、`TINT_CONST`、`PLAINS_GRASS` / `PLAINS_FOLIAGE` はすべて **Linear RGB（`[0..1]`）** であり、GPU 側 `environment.ts:822` が `pow(max(vColor.rgb, 0.0), vec3(1.0 / 2.2))` で sRGB 変換して乗算している。
  - A-1 Rev.2（§2.2 L140, §2.5 L196）は 20B 圧縮フォーマットの `colorR/G/B` に **sRGB 8-bit** を格納し、シェーダ側（`#define MC_PACKED_QUAD_SRGB_VC`）では `pow(..., 1.0 / 2.2)` を**スキップ**する仕様としている。
  - これに対し A-4 Rev.2（§2.3 L169, §5.2 L43）は「量子化なし完全一致マップから元の RGB が復元でき」「`tintRgb: number // RGB888`」と記述するのみで、**Linear RGB → sRGB 8-bit 変換（`Math.round(Math.pow(clamp01(c), 1/2.2) * 255)`）を一切定義していない**。
- **影響**: 実装者が `tint` の Linear 値をそのまま `0..255` にパックすると、シェーダで sRGB 変換が抜けた暗色（ガンマ 2.2 分の大幅な輝度低下）となり、草・葉の全バイオームで 1px どころか画面全体の明度が破綻する。
- **修正要求**: §2.3 および §5.2 `GreedyQuadEmitParams.tintRgb` に「A-1 20B パス（`MC_PACKED_QUAD_SRGB_VC`）向けに出力する `tintRgb` は、Linear RGB から **sRGB 8-bit（`linearToSrgb8`: `Math.round(Math.pow(c, 1/2.2) * 255)`）へ変換した値**とする（レガシー `PackedMesh` フォールバック時は元の Linear `Float32` を維持）」と明記すること。

### C-2: `reusableCutout` / `reusableTranslucent` の `directPack` 途中フォールバック時のバッファ破損（§2.6 #2）
- **根拠**:
  - A-4 §2.6 #2（L275）は「`meshGreedy` 完了直後に **`solid` / `cutout` / `translucent` の全3レイヤで `directV = vCount`, `directI = iCount` を一括同期・不変条件アサート**」と記載している。
  - しかし `mesher.ts` L2731 では `dp = dst.directPack && !dst.cOver && start + 8 <= 65536`（H8 修正後は `<= 65535`）でクワッド単位に分岐しており、`meshGreedy` 途中で `cOver`（`grass_block_side_overlay` の `or/og/ob > 1` 含む）または頂点数 `65535` 超過が発生すると、**その時点以降のクワッドは `directPack` バッファ（`pn/pc/pt/pw/pl/pi16`）ではなく非圧縮バッファ（`n/c/t/w/l/i`）へ書き込まれる**。
  - また `mesher.ts:5984` の `finally` 節は `reusableOut.directPack = false` しかリセットしていない。
- **影響**: `cOver` や 65535 頂点超えが `meshGreedy` 中に発生したチャンクで一律 `directV = vCount` を上書きすると、`packToPacked()`（`mesher.ts:1095-1109`）が末尾の未パック頂点をスキップし、未初期化の `pn/pc/pt/pw/pl` が出力されて法線・色・タイルが崩壊する。
- **修正要求**:
  1. `dp === true` で書き込んだ直後にのみ `dst.directV = start + 4; dst.directI = ii + 6;` をインクリメンタル更新する（または `!dst.cOver && dst.vCount <= 65535 && !dst.hasUnpackedV` のときのみ `directV = vCount` とする）。
  2. `meshChunkPacked` の `finally` 節で `reusableCutout.directPack = false; reusableTranslucent.directPack = false;` のリセットを明記する。

### C-3: 疎セクション経路（Sparse Path, §2.5）における上位セクション下面（`ly = s*16 + 15`）の面欠落バグ
- **根拠**:
  - A-4 §5.3（L101）は、A-5 連携の境界整合ルールとして「セクション `s` が上境界 D1 スライス `ly = s*16 + 15`（`s` の上面および `s+1` の下面との境界）を担当する」と定義している。
  - ところが §2.5（L262）の Sparse 経路（`0 < nonAir <= 64` かつ `secOpaqueCount < 48`）は「セクション内非空気セルのリストを直接走査し、該当セルの 6 近傍のみ露出判定して出力」する設計となっている。
- **影響**: セクション `s` 内に松明 1 本だけが存在して Sparse 判定となり、`s` の最上層 `ly = s*16 + 15` は空気、かつ直上のセクション `s+1` 最下層 `ly = (s+1)*16` に不透明ブロック（浮島・庇・オーバーハング天井）がある場合、非空気セル走査だけでは `ly = s*16 + 15` の `-Y` 下向き面が一切出力されず、天井下面が抜け落ちる（`Skip` セクション §2.1 #1 に書いた例外条件が Sparse 経路から抜け落ちている）。
- **修正要求**: Sparse 経路でも、`s < 23 && secNonAirCount[s + 1] > 0` かつ `secTopOpaque[s] === 0` の場合は上境界 D1 スライス `ly = s*16 + 15`（`s+1` 最下層の `-Y` 露出面）を必ず処理する条件を追加すること。

---

## 2. High（インタフェース不整合・境界条件漏れ）

### H-1: `D0`/`D1` 軸転置に伴う頂点コーナー番号 `c = 0..3`（`ao4`/`sky4`/`blk4`/`flipDiag`）の契約未定義
- **根拠**:
  - A-4 §2.2（L136–140）はビットマスク走査最適化のため、`D0` を `(i=z, j=ly_local)`、`D1` を `(i=x, j=z)` と定義している。これは現行 `mesher.ts:2645–2657`（`D0: u=ly, v=z`、`D1: u=z, v=x`）と **`u/v` が転置**している。
  - しかし §5.2 `GreedyQuadEmitParams` には、`ao4`（`ao0..ao3`）、`sky4`、`blk4`、`flipDiag` が「`mesher.ts` の `(u, v)` 準拠の 4 隅」なのか「転置後 `(i, j)` 準拠の 4 隅」なのかが明記されておらず、`encodeUvModeD4` の入出力基準も曖昧である。
- **影響**: A-1 の Vertex Shader（`CORNER_LUT` + `(du, dv)` 復元）とコーナー順が一致しないと、AO・Smooth Light の 4 隅が鏡像回転し、対角線フリップ方向（`a0+a2 > a1+a3`）およびカリング巻方向（CCW/CW）が破綻する。
- **修正要求**: §5.2 に全 3 軸（`axis = 0, 1, 2`）および `sign = ±1` ごとの 4 隅 `c = 0, 1, 2, 3` の実座標対応表（例: `(u0, v0), (u0+w, v0), (u0+w, v0+h), (u0, v0+h)` と `sign < 0` 時の反転有無）と、`uvMode` が A-4 転置後 `(w, h)` 基準で畳み込まれる旨を厳密に定義し、A-1 と合意すること。

### H-2: `grass_block_side_overlay`・`cOver` のフォールバック粒度（Quad 単位 vs チャンク単位）と `translucent` Phase 1 境界
- **根拠**:
  - A-1 Rev.2 §2.4（L165）は `cOver` や `tile >= 16384` の圧縮逸脱面に対し、チャンク全体ではなく **「該当 Quad 1 枚だけ」を `solidSub`/`cutoutSub` へ逃がす Quad 単位ガード** を契約している。一方 A-4 §5.2（L59）は「該当チャンク（または該当クワッド群）をレガシー PackedMesh 経路へフォールバック」と記載し粒度が曖昧。
  - また `grass_block_side_overlay` は 1 回目（`layer: 0`, `tintRgb: 0xffffff`）は `cOver` にならず 2 回目（`layer: 1`, `overlayTile`）のみ `or/og/ob > 1` で `cOver` になり得るが、両回の独立判定が明記されていない。
  - さらに `layer: 2`（`translucent`）は A-1 Rev.2 §2.4（L169）により Phase 1 では現行 `PackedMesh` 維持（20B 対象外）である点も §5.2 で触れていない。
- **修正要求**: `requiresLegacyFallback` 時はチャンク全体ではなく**該当 Quad のみ**を A-1 の `solidSub`/`cutoutSub` へルーティングする契約に統一し、`grass_block_side_overlay` の 2 回目単独フォールバック可否および `layer: 2` の Phase 1 `PackedMesh` 出力境界を明記すること。

### H-3: Sparse 経路における `s = 0, ly = 0` `-Y` 面スキップ、Fancy Leaves `p = 3`、Cover カリングの仕様漏れ
- **根拠**: §2.5（L262）の Sparse 経路は「該当セルの 6 近傍のみ露出判定して出力」と要約されているが、以下の `mesher.ts` 必須仕様が欠落している:
  1. `s = 0, ly = 0` の `-Y` 面（ワールド最下面 `y = -64`）の常時スキップ（`mesher.ts:2970`）。
  2. `activeFancyLeaves = true` 時の `p = 3`（隣接チャンク境界 `slice = 15` / `slice = -1` での下位座標チャンク所有権、`mesher.ts:2399, 2467`）および `p = 2`（異種透明両面出力）。
  3. `LUT_CELL_COVER` による共面 Z-fighting 抑止（`mesher.ts:2326, 2367, 2435`）。
- **修正要求**: Sparse 経路でも必ず `LUT_GREEDY_PAIR` + `LUT_CELL_COVER` + チャンク境界所有権 + `y = -64` 下面スキップを密経路と同一ルールで適用する旨を明記し、§4.1 の等価性テストに「Sparse セクション境界（Fancy Leaves / Cover / `y = -64`）」を追加すること。

### H-4: WASM SIMD 採択ゲート（§3.3）に A-5 セクション部分再生成（1–2 セクション更新）シナリオが欠落
- **根拠**: A-4 §3.2/§3.3 の G1（p50/p95 >= 15% 短縮）はフルチャンク `meshChunkPacked` の 6 シナリオ（S1–S6）のみを対象としている。しかし A-5 と統合した実運用時の編集更新では 1〜2 セクションのみの `meshSectionsPacked` が大半を占め、毎回 `padded`（64〜248 KB）を WASM 線形メモリへコピーする K2+K4 構成ではコピー負けして JS 版より遅くなる可能性が高い。
- **修正要求**: §3.3 G1/G2 に「A-5 セクション部分再生成（1〜2 セクション Dirty）シナリオにおいても A2 <= A1（遅延悪化 0%）」を採択必須条件として追加すること（満たさない場合は部分更新時のみ JS 経路を使用するか WASM SIMD を棄却）。

---

## 3. Medium（境界条件・保守性リスク）

### M-1: `TINT_CONST`（シラカバ・トウヒの葉等）および `tint === undefined` 時のパレット復元分岐の明確化
- **根拠**: `mesher.ts:137–144, 2550` では `birch_leaves` / `spruce_leaves` / `lily_pad` は `TINT_CONST[tintKind]` を持ち、`hasVarTint === false` となるため `key1` の `tintIdx` は常に `0` になる。しかし `tinted` フラグ自体は `true` であり、`emitMergedQuad` が `tintIdx = 0` で `foliagePalette[0]` を引いてしまうと定数葉の色が別バイオームの色に化ける。
- **修正要求**: §2.3 に「`emitMergedQuad` 内の色解決は `TINT_CONST[tintKind]` を最優先し、次に `tint === undefined` なら `PLAINS_GRASS`/`PLAINS_FOLIAGE`、それ以外（`hasVarTint === true`）のみ `grassPalette[tintIdx]`/`foliagePalette[tintIdx]` を参照する」分岐を明記すること。

### M-2: `seamEnable` のコメント誤記（`meshSkirtsPacked` との混同）
- **根拠**: §5.2 L55 に `seamEnable: 0 | 1; // meshSkirtsPacked / 境界シーム有効化フラグ` とあるが、A-1 §2.4（L167）で `skirt` は 20B 圧縮対象外と確定しており、`seamEnable` は Greedy 面全数に適用される `SEAM = 0.002`（`mesher.ts:2645–2665`）制御用フラグである（Greedy 面は原則 `1`）。
- **修正要求**: コメントを `// Greedy面の微小シーム拡張 (SEAM = 0.002) 有効化フラグ（Greedy面は常に 1）` へ訂正すること。

### M-3: `secSubMask` と `subKind === 2`（`berOnly`: RP オーバーライド専用）の連動
- **根拠**: §2.5（L265）で光パス中に `secSubMask` を収集し `meshSubBlocks` を高速化する際、`LUT_CELL_CORE` の `subKind === 2`（`berOnly`）を無条件に `secSubMask` に含めると RP 無効時に空走し、逆に除外すると RP 有効時に欠落する。
- **修正要求**: 光パス内の `secSubMask` 収集時に `rpActive`（`hasActiveModelOrBlockstateOverrides()`）を参照して `subKind === 1 || (subKind === 2 && rpActive)` でビットを立てる仕様を明記すること。

---

## 4. Low（表記整合・チェックリスト拡充）

### L-1: `GreedyQuadEmitParams.w / h` のコメント値域
- **内容**: §2.3 #4（L221）で quad 数 +3% 超時に 2 セクション（32-bit）マージを検討するオプションを残しているが、§5.2 L37 のコメントが `w: number; h: number; // マージ幅・高さ (1..16)` 固定になっている。A-1 の `sizeLongM1`（9-bit, `1..384`）と整合するよう `1..16 (拡張時 1..32)` 等へ表現を合わせておくと誤解がない。

### L-2: §5.4 v7 再照合チェックリストの拡充
- **内容**: 現在の C1–C6 に加え、**C7** として以下を追加することを推奨する:
  - `src/render/atlas.ts` の総タイル数（`tile >= 16384` フォールバックの発火頻度確認）
  - `src/render/environment.ts` の `MC_PACKED_QUAD_SRGB_VC`（Linear vs sRGB 契約の最終確認）
  - `src/world/chunkJob.ts` の `MainThreadChunkWorker`（Worker 無効時フォールバック経路でのスクラッチ・`directPack` 整合性）
