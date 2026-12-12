# Phase 2 独立敵対的レビュー（Round 2）: 担当 A-2 設計書（Rev.2）監査報告

- **レビュー担当**: 担当 A-1（圧縮Quad・整数座標・GPU復元）
- **監査対象**: `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a2_region_multidraw_design.md`（Rev.2）
- **照合基準**:
  - 担当 A-1 改訂版設計書: `/working_dir/c_c4eb16e9563bcf0e/design_outputs/a1_packed_quad_design.md`（Rev.2）
  - 先行別版（読み取り専用）: `/working_dir/c_c4eb16e9563bcf0e/ref_readonly_r15_mob_safe/source/`（`r15-mob-safe`）
- **作成日**: 2026-12-11

> **【先行別版参照・v7再照合必須注記】**
> 本レビューにおけるソースコード行番号・構造照合はすべて先行別版 `r15-mob-safe`（読み取り専用）に基づく。`minecraft-web-r15-reviewed-v7-verified-source.zip`（SHA256 `f935cc46...`）実物取得後、A-1・A-2 双方の v7 再照合チェックリストを完了した上で実装へ進むこと。

---

## 指摘事項サマリ

| 重大度 | 件数 | 主な内容 |
| --- | :---: | --- |
| **Critical** | 2 | Shadow Pass 明示フックの RT/Viewport/Scissor/Camera 状態前提の誤り、A-1 (20B `RGBA32UI`) と A-2 (`RG32UI` 24B) の契約・VTF回数不一致 |
| **High** | 4 | Tier 2 Coalesced Draw と `O-14` リージョン内 `dist2` ソートの構造的矛盾、`DEGENERATE_TRIGGER_GEO` のフラスタムカリング誤動作、`RG32UI` テクスチャ `grow()` と 2D 座標仕様欠落、`remigrating` 中の編集競合 |
| **Medium** | 3 | Level 2 `effectiveRenderDistance` ダウングレードの再リクエストループ懸念、`flip` 時 `(v+1u)&3u` のシェーダコーナー参照順序契約、`solidSub`/`cutoutSub` の配置経路明確化 |
| **Low** | 1 | `r15-mob-safe` 注記・v7 再照合リストの網羅性確認（`waterPass.ts` 追記推奨） |

---

## Critical（実装前に必ず解消すべき致命的不具合・契約矛盾）

### [C-1] Shadow Pass 明示フック（`environment.ts:1444-1460, 1835-1869`）の WebGL ステート前提誤り
- **該当箇所**: `a2_region_multidraw_design.md` §2.5(1)-2（151–153行）、§5.1（256行）
- **問題の詳細**:
  A-2 Rev.2 は `threeShadowRender(...)` 完了直後について「*同じシャドウマップ FBO・viewport・scissor が有効な状態*」と記述し、そのまま `regionArena.renderShadowPass(...)` を呼び出す設計としている。しかし先行別版 `r15-mob-safe` および Three.js `0.187.0` の実挙動と以下の点で大きく食い違う：
  1. **RenderTarget と Viewport の復元**: Three.js の `WebGLShadowMap.render()` は描画完了後、リターン前に以前の RenderTarget（通常は `null` またはメイン RT）および viewport を元に戻す。したがって `threeShadowRender` 復帰後にシャドウマップ FBO は既にバインドされていない。
  2. **Split Shadow 時の Scissor 解除と `clearViewOffset()`**: `environment.ts:1851-1854`（`drawSplitSlice`）の実コードでは、`threeShadowRender([this._splitLight], scene, camera)` の直後に **`shadow.map.scissorTest = false`（1853行）** と **`cam.clearViewOffset()`（1854行）** が即座に実行され、さらに `slice >= 4` 到達時（1858–1867行）に `this.sun.shadow.map` と `this._splitLight.shadow.map` がスワップされる。`threeShadowRender` 完了後に呼び出しても、象限 scissor と象限フラスタム（`viewOffset`）は既に失われており、誤った領域・カメラ行列で描画されてしまう。
  3. **通常フレームでの誤呼び出しリスク**: `environment.ts:1446-1455` の `shadowMap.render` ラッパーは `sm.needsUpdate === false` の通常フレームでも毎フレーム呼ばれ（`threeShadowRender` 側が内部で早期リターンする）、`drawSplitSlice` が走らないフレームでも `1454` を通過する。`needShadowPass`（1447行）でガードせずに `threeShadowRender` 直後へフックすると、毎フレーム無駄なシャドウ描画が走るか、前フレームのシャドウマップを破壊する。
- **要求する修正**:
  - `renderShadowPass` 呼び出しを `needShadowPass`（フルシャドウ更新時）および `drawSplitSlice` 内（`clearViewOffset()` **前** かつスワップ **前**）へ明確に分離して配置すること。
  - `renderShadowPass` 内部で必ず **(a) `prevRT = renderer.getRenderTarget()` の退避**、**(b) 対象シャドウ RT（split 時は `this._splitLight.shadow.map`、full 時は `this.sun.shadow.map`）の `renderer.setRenderTarget(targetMap)`**、**(c) viewport と scissor（split 時は `qx * half, qy * half, half, half`、`scissorTest = true`）の明示設定**、**(d) `this._splitLight.shadow.camera` / `this.sun.shadow.camera` の行列・uniform（`uShadowCastWind` / `uShadowWindTime`）適用**、**(e) 終了後の `renderer.setRenderTarget(prevRT)` と `scissorTest` 復元** を明記すること。

### [C-2] A-1（20B `Uint32Array` / `RGBA32UI`）と A-2（`RG32UI` 24B × 3テクセル）のフォーマット・契約不一致
- **該当箇所**: `a2_region_multidraw_design.md` §2.3（104–106行）、§2.7 `RegionSlotPayload`（185–186行）、§5.2（264行）
- **照合根拠**: `a1_packed_quad_design.md` §2.2（20 B/quad: `w0..w4`）、§2.7（217–222行: Worker→Main は常に 20 B/quad 不変契約、Mode B1 第一候補は `RGBA32UI`）
- **問題の詳細**:
  1. A-2 §2.3（106行）および §2.7（185行）は `RegionSlotPayload.mesh` に「*A-1 PackedQuad 24B 配列*」を要求し、`RG32UI`（8B/テクセル）× 3 テクセル/quad = **24 B/quad** を主方式としている。しかし A-1 Rev.2 は Worker→Main 転送削減を最優先に **20 B/quad (`uint32 × 5`) を不変契約** として確定しており、24B 配列は送信しない。24B を強制すると、Main Thread で全 Quad を `5×u32 → 6×u32` へ CPU 再パックするコピーが発生する（または Worker 転送量が +20% 増加する）。
  2. さらに **`RG32UI` × 3 テクセル/quad は 1 頂点あたり 3 回の `texelFetch`（1 Quad あたり 12 回）** を発行することになり、16 B/テクセルの `RGBA32UI`（例：1 テクセル 4 word + 2 テクセル目共有、あるいは 1D/2D 線形 `uint32` インデックス `q * 5 + 0..4` 読み出しで最大 2 回、または 2 テクセル 32B で `texelFetch` 2 回）に比べてモバイル GPU の VTF レイテンシ・テクスチャキャッシュ効率で大きく不利になる。
- **要求する修正**:
  - `RegionSlotPayload.mesh` の契約を A-1 Rev.2 と一致させ、**入力は常に `20 B/quad` (`Uint32Array`, length = `quadCount * 5`)** として受け取る仕様に統一すること。
  - レイアウト A のテクスチャ形式について、A-1 側 `RGBA32UI`（Mode B1）との関係を確定すること（`RG32UI` 3テクセルを採る場合でも、なぜ 20B 入力からアップロード時にパディングするのか／`RGBA32UI` 2テクセルまたは 5-word パッキングと比較してどうなのかを A-1・A-2 間で一本化し、`?regionLayout` でベンチ対象を明示する）。

---

## High（設計上の重大な破綻リスク・性能劣化要因）

### [H-1] Tier 2 Coalesced Draw（215行）と A-3 `O-14` リージョン内 `dist2` ソート（98行, 168行）の構造的矛盾
- **該当箇所**: `a2_region_multidraw_design.md` §2.2（98行）、§2.6（168行）、§2.8（215行）
- **問題の詳細**:
  - §2.6（168行）は「`solid` パスはリージョン内の `visibleEntries` を **`dist2` 昇順に挿入ソート**してから `countsList` / `offsetsList` へ詰める」と規定している。
  - 一方、§2.8 Tier 2（215行：iOS Safari / iPad 等 `WEBGL_multi_draw` 非対応環境）は「A-5（24セクション）統合時に **IBO オフセットが連続する可視スロット（`prevEnd === curStart`）を 1 回の `gl.drawElements` に結合する（Coalesced Draw）**」ことで Draw Call 爆発を防ぐ設計になっている。
  - しかし `dist2` 昇順に並べ替えると、IBO 上で隣接配置された同一チャンク内セクション（`sy = 0..23`）や隣接チャンクのスロットがカメラからの距離順（非連続な順）にシャッフルされ、`prevEnd === curStart` がほぼ成立しなくなる。結果として Tier 2 の Coalesced Draw が機能せず、24 セクション × リージョン数分の Draw Call がそのまま発生する。
- **要求する修正**:
  - **Tier 2（`shared-vao-coalesced`）実行時は、リージョン内の `dist2` 挿入ソートを行わず「IBO オフセット昇順（スロット順）」に詰めて結合率を最大化する**（リージョン間の `RegionProxyMesh.renderOrder` のみ `O-14` を維持する）という明確な分岐仕様を §2.6 / §2.8 に明記すること。

### [H-2] `DEGENERATE_TRIGGER_GEO`（面積0三角形）による Three.js フラスタムカリング誤動作リスク
- **該当箇所**: `a2_region_multidraw_design.md` §2.5(1)-1（149行）
- **問題の詳細**:
  - `RegionProxyMesh` に「面積0三角形1個」の共有 `DEGENERATE_TRIGGER_GEO` を割り当てると、Three.js 既定の `mesh.frustumCulled === true` のままでは、Three.js の `WebGLRenderer` が `DEGENERATE_TRIGGER_GEO.boundingSphere` をリージョン原点 `(rx * 64, 0, rz * 64)` 基準でフラスタム判定する。
  - リージョン原点 `(rx * 64, 0, rz * 64)` がカメラ背後・視野外にある一方で、同リージョンの残り範囲（`+64m × 384m × +64m`）が視界に入っている場合、Three.js が `RegionProxyMesh` 自体をカリングして `onAfterRender` を呼ばず、リージョン全体が丸ごと消える（カメラがリージョン境界を跨ぐ瞬間に発生する典型バグ）。
- **要求する修正**:
  - `RegionProxyMesh` には **`proxyMesh.frustumCulled = false`** を必ず設定する（既に `cullChunks()` が `proxyMesh.visible = (reg.drawCount > 0)` を制御しているため二重カリングは不要）か、またはリージョン全体（`0..64, -64..320, 0..64`）を内包する `boundingSphere` を明示設定することを仕様に必須化すること。

### [H-3] `RG32UI` 整数テクスチャ `grow()` の `copyTexSubImage2D` 互換性・2D 座標仕様の欠落
- **該当箇所**: `a2_region_multidraw_design.md` §2.3（105–106行）、§2.4(1)（125行）
- **問題の詳細**:
  - §2.4(1)（125行）はテクスチャ `grow()` 時に「*FBO+`copyTexSubImage2D` または PBO/再移住*」と記載しているが、WebGL2 で非フィルタ可能整数テクスチャ（`RG32UI` / `RGBA32UI`）を FBO カラーアタッチメントに貼って `copyTexSubImage2D` を行う場合、2D テクスチャの幅（`texWidth`）と高さ（`texHeight`）をどう配置し、`gl_VertexID >> 2` から 2D 座標 `(u, v)` をどう算出するかが未定義。
  - また `copyTexSubImage2D` は横幅が変わると 1D 的な連続インデックスが崩れるため、`texWidth` は固定（例：`2048` 固定、`MAX_TEXTURE_SIZE` 以下）にして **`texHeight` のみを拡張する** 制約が必須となる。さらに iOS ANGLE Metal / Android Adreno における `RG32UI` FBO アタッチ＋`copyTexSubImage2D` の実機安定性もリスクがあるため、整数テクスチャの `grow()` は FBO コピーより **リージョン再移住（Re-migration）に一本化** するか、固定幅・可変高さルールを明記すべきである。
- **要求する修正**:
  - 2D テクスチャの固定幅・可変高さレイアウト（例：`WIDTH = 2048`, `ivec2(idx & 2047, idx >> 11)`）を明記し、`grow()` 時の横幅不変条件、および実機 FBO 非対応時の再移住フォールバックを明確化すること。

### [H-4] `RegionArena` の `remigrating` 中にチャンク編集・`removeChunk` が発生した場合の競合未定義
- **該当箇所**: `a2_region_multidraw_design.md` §2.4(2)（130–133行）
- **問題の詳細**:
  - `remigrating = true` とマークされた旧リージョンから「フレームあたり最大 1 チャンク」ずつ新リージョンへ移住する場合、移住完了までに数十フレームを要する。
  - その間にプレイヤーが旧リージョン所属チャンクのブロックを編集して `upsertSlot(cx, cz, sy, pass)` が呼ばれた場合、あるいは `removeChunk` が呼ばれた場合の処理が未定義である。もし移住キューが古いスロットを後追いで新リージョンへ書き込むと、最新の編集内容が古いデータで上書きされる（ロールバックバグ）。
- **要求する修正**:
  - `remigrating = true` のリージョンに属するスロットへ `upsertSlot` が来た場合は **即座に旧リージョンから削除（`retireFrame` 積込）し、新リージョンへ直接 `upsertSlot` して移住対象から除外する** ルールを明記すること。

---

## Medium（整合性・運用上の注意点）

### [M-1] Level 2 退去の `effectiveRenderDistance` 自動ダウングレードによる再リクエストループ懸念
- **該当箇所**: `a2_region_multidraw_design.md` §2.4(2)（139行）
- **問題の詳細**:
  - VRAM が実効上限（80MB / 224MB）を超過した際に `effectiveRenderDistance` を自動 1 段階ダウングレードする方針自体は安全だが、`Engine` のチャンクロードキュー（`queue` / `pending`）や設定値と同期していない場合、アンロード後に再ロード要求が走る、あるいは復帰条件（ヒステリシス）がなく描画距離が最低値まで落ち続ける可能性がある。
- **要求する修正**:
  - ダウングレード後の復帰ヒステリシス（例：使用量 `< 65%` が N 秒継続で復元、それまでは設定値より小さい `effectiveRenderDistance` を上限クランプ）と、進行中 Worker ジョブのキャンセル連携を追記すること。

### [M-2] 静的共有 IBO ＋ `flip` 時 `(v + 1u) & 3u` ローテーションのコーナー参照順序契約
- **該当箇所**: `a2_region_multidraw_design.md` §2.3（109行）
- **問題の詳細**:
  - 静的共有 IBO `[0,1,2, 0,2,3]` に対し、`flip == 1u` でローカル頂点番号 `v = uint(gl_VertexID) & 3u` を `(v + 1u) & 3u` へローテートする手法自体は、三角形が `[1,2,3, 1,3,0]` となり、対角線 `(1,3)` と CCW ワインディングを維持できるため数学的に正しい。
  - ただし A-1 のシェーダ（`a1_packed_quad_design.md:186-187`）はコーナー番号 `c` を使って位置 `(du, dv)`・`uvMode`・4 隅 `AO`・4 隅 `Light` をすべて参照するため、**Mode B1（静的共有 IBO）側では必ず `c = (flip == 1u) ? ((v + 1u) & 3u) : v` を最初に評価し、その `c` で座標・UV・AO・光を統一ルックアップする** ことを A-1 / A-2 間のシェーダ契約として明記する必要がある（Mode A の `lut` 方式と混同して二重フリップしないため）。

### [M-3] A-1 の `solidSub` / `cutoutSub` と `skirt` の Region Arena 収容方針の明確化
- **該当箇所**: `a2_region_multidraw_design.md` §2.1（88行）、§2.3（113行）
- **問題の詳細**:
  - §2.1 表（83–89行）に `solidSub` / `cutoutSub`（A-1 圧縮条件逸脱・特殊形状フォールバックストリーム）の記載がなく、§2.3（113行）に「レイアウト B 対象」とだけ書かれている。
  - A-1 Rev.2（`a1_packed_quad_design.md:171-175`）は `cullChunks()` 内で `solidSub` / `cutoutSub` をチャンク単位でカリングする設計も持っているため、A-2 有効時に `solidSub` / `cutoutSub` を **A-2 レイアウト B リージョンへ統合する（`pass` 型に `'solidSub' | 'cutoutSub'` を追加するか、レイアウト B 専用リージョンにする）** のか、個別 Mesh のままにするのかを §2.1 / §2.7（`RegionTerrainPass`）に明記しておく必要がある。

---

## Low（軽微な改善提案・記録事項）

### [L-1] 先行別版 `r15-mob-safe` 注記および v7 再照合チェックリストの確認
- **該当箇所**: `a2_region_multidraw_design.md` 冒頭（9–10行）、§5.2（259–265行）
- **監査結果**:
  - 冒頭・§1・§5.2 ともに先行別版 `r15-mob-safe` 参照である旨と v7（SHA256 `f935cc46...`）取得後の再照合要件が適切に明記されている。
  - `engine.ts` および `environment.ts` の参照行番号も概ね実コードと整合している（微細点として `environment.ts:1444-1460` のうち `shadowMap.render` ラッパー本体は `1446-1460`、`1835-1869` が `drawSplitSlice`）。§5.2 に `src/render/waterPass.ts`（`LAYER_FLUID` / `userData.fluid` 判定箇所）の再照合項目を 1 行追加しておくとより万全である。
