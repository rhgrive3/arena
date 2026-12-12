# R15 v7 最終退行解消 Stage 1：全生ログ網羅監査 ＆ 統計的統一 ABBA 計測仕様（担当⑤）

- **作成日**: 2026-12-12
- **担当**: 担当⑤（独立品質・統計監査担当）
- **監査対象納品コミット**: `1849c6105896793c73c05c2f540997c5578d9aee`（統合ソース HEAD: `14babdf`、基準ベースライン: `c9463f4` / ref `8d34406`）
- **監査対象ログ**: `/tmp/mc-r15-v7/logs/r3_*.log` 全 20 ファイル（Stage 1 制約に従い、CPU 干渉防止のため重いベンチマークは一切未実行・ソース編集なし）

---

## 1. 全 20 件の `r3_*.log` と Git コミット・実行環境の対応一覧

`/tmp/mc-r15-v7/wt-integrated` のコミット時刻と各ログの生成時刻・ヘッダを突き合わせた結果、**最終納品ソース `14babdf` に対する性能 ABBA ベンチマークおよびソーク計測ログは 1 件も存在しない**ことが判明した。また、`r3_w1w2_abba.log` のみ `Node v22.23.5` で実行されており、他のスイート（`Node v18.20.4`）とランタイムが混在している。

### 1.1 基準・統合コミット時系列（UTC）
| コミット | 時刻 (UTC) | 内容 |
| :--- | :--- | :--- |
| `c9463f4` | `07:07:19` | 基準ベースライン（ref `8d34406`） |
| `15ce15e` | `07:07:33` | 統合候補（ref `8441d57`） |
| `827a88f` | `07:38:37` | `perf(mobs)`（担当①） |
| `6d2ef54` | `07:54:59` | `perf(shapes,rtree)`（担当②） |
| `b33c178` | `07:56:34` | `perf(engine)`（担当③） |
| `14babdf` | `08:25:30` | `fix(mobs): rebuild spatial cells in offloadChunk and dirty index on enderman dodgeProjectile`（担当① Round 3 修正） |

### 1.2 全 20 ログのコミット帰属マッピング
| # | ログファイル名 | 生成時刻 (UTC) | 計測時点のソース状態 | Node 版 | 種別 |
| ---: | :--- | :--- | :--- | :--- | :--- |
| 1 | `r3_many_mobs_before.log` | `07:12:52` | `c9463f4` vs `15ce15e` | v18.20.4 | 性能 ABBA |
| 2 | `r3_many_mobs_ab.log` | `07:15:49` | `827a88f` 作成途中の作業ツリー | v18.20.4 | 途中検証 |
| 3 | `r3_many_mobs_abc.log` | `07:28:57` | `827a88f` 作成途中の作業ツリー（CPU 競合汚染） | v18.20.4 | 途中検証 |
| 4 | `r3_many_mobs_after.log` | `07:38:21` | `827a88f` コミット 16 秒前の作業ツリー | v18.20.4 | 性能 ABBA |
| 5 | `r3_w3w4_isolation_before.log` | `07:47:09` | `c9463f4` vs `827a88f` | v18.20.4 | 性能 ABBA |
| 6 | `r3_rtree_local_after_confirm.log` | `07:52:04` | `6d2ef54` コミット前の作業ツリー（ログ表記は `Cand_827a88f`） | v18.20.4 | 性能 ABBA |
| 7 | `r3_w3_integrated_after.log` | `07:53:07` | `6d2ef54` コミット前の作業ツリー（同上） | v18.20.4 | 性能 ABBA |
| 8 | `r3_w3w4_isolation_after.log` | `07:53:07` | `6d2ef54` コミット前の作業ツリー（同上） | v18.20.4 | 性能 ABBA |
| 9 | `r3_w1w2_abba.log` | `08:07:40` | `c9463f4` vs `b33c178` | **v22.23.5** | 性能 ABBA |
| 10 | `r3_full_equiv.log` | `08:11:44` | `b33c178` | v18.20.4 | 等価性 |
| 11 | `r3_final_tsc.log` | `08:12:00` | `b33c178` | v18.20.4 | 型検査 |
| 12 | `r3_final_verify.log` | `08:12:54` | `b33c178` | v18.20.4 | 検証 |
| 13 | `r3_final_regressions.log` | `08:13:20` | `b33c178` | v18.20.4 | 回帰テスト |
| 14 | `r3_final_build.log` | `08:13:56` | `b33c178` | v18.20.4 | ビルド |
| 15 | `r3_final_soak_leak.log` | `08:19:21` | `c9463f4` vs `b33c178` | v18.20.4 | ソーク/リーク |
| 16 | `r3_fix_tests.log` | `08:22:19` | `14babdf` コミット直前の作業ツリー | v18.20.4 | テスト |
| 17 | `r3_fix_tsc.log` | `08:22:38` | `14babdf` コミット直前の作業ツリー | v18.20.4 | 型検査 |
| 18 | `r3_fix_verify.log` | `08:23:38` | `14babdf` コミット直前の作業ツリー | v18.20.4 | 検証 |
| 19 | `r3_fix_build.log` | `08:24:16` | `14babdf` コミット直前の作業ツリー | v18.20.4 | ビルド |
| 20 | `r3_fix_poc.log` | `08:25:22` | `14babdf` コミット直前の作業ツリー | v18.20.4 | PoC 検証 |

> **重大な証跡ギャップ**: `many_mobs` は `827a88f`（`6d2ef54`/`b33c178`/`14babdf` 未反映）、`W3/W4` は `6d2ef54`、`W1/W2` および `soak` は `b33c178` 時点の測定であり、**最終 HEAD `14babdf` での統合性能・ソーク実測は未実施**である。

---

## 2. 全生ログ網羅監査：悪化・異常値・統計的不安定さの一覧

ユーザー指摘の 9 項目に加え、生ログ精査で新たに検出した **追加 4 項目（`particles_drops`, `W1_furnace_array_mixed`, `W1_redstone_active_grid`, ハーネス共通 `gc=0` 盲目＋ランタイム不整合）** を含め、悪化・異常値を 1 件残らず記録する。

### 2.1 ユーザー指摘項目の詳細監査（生数値）

#### (1) `many_mobs`（`r3_many_mobs_after.log`, 4 ABBA ペア, `827a88f` 相当）
- **COLD**（チェックサム `0x1cabf25f` 一致）:
  - `cpuUser`: `14624.871 ms` → `14628.670 ms`（**`+0.03%` 悪化**、実質フラット）
  - `p50`: `87.953 ms` → `90.557 ms`（**`+2.96%` 悪化**）
  - `gcCount`: `74.250` → `75.500`（**`+1.68%` 悪化**）
  - `heapDeltaKB`: `28766.453 KB` → `29166.893 KB`（**`+1.39%`, `+400.439 KB` 悪化**）
  - **激しい壁時計不安定性**: `B3` の `wall = 20761.3 ms` に対し `B1 = 13373.6 ms`（1.55x 振れ）。`ivcs`（非自発的コンテキストスイッチ）が `8634〜15168` と高水準で、ホスト CPU 競合を受けている。
- **WARM**（チェックサム `0xcd04d4f7` 一致）:
  - `p95`: `78.149 ms` → `78.987 ms`（**`+1.07%` 悪化**）
  - `p99`: `97.228 ms` → `110.908 ms`（**`+14.07%` 悪化**。`B1 = 121.175 ms`, `B3 = 137.646 ms` に対し `A` 最大は `117.411 ms`）
  - `heapDeltaKB`: `-7360.488 KB` → `-6562.338 KB`（**`+10.84%`, `+798.150 KB` 悪化**＝終了後ヒープ残留増加）
  - `cpuUser`: `5324.228 ms` → `5307.704 ms`（`-0.31%` だが、`A4 = 5169.4 ms` が全 `B` 実行より速く、`B4 = 5444.3 ms` が遅いなど完全にノイズ帯内）。
- **参考（途中ログ `r3_many_mobs_abc.log`）**: 非排他環境でホスト CPU 競合が発生し、壁時計が 2x〜3x（cold `36〜44s`, warm `8〜14s`）に膨張していた。

#### (2) `rtree_local`（`r3_w3w4_isolation_after.log` vs `r3_rtree_local_after_confirm.log`）
- **初回測定 (`r3_w3w4_isolation_after.log`)**:
  - `cpuUser`: `350.3 ms` → `366.9 ms`（**`+4.74%` 悪化**）
  - `avg`: **`+4.87%` 悪化** / `p50`: **`+6.55%` 悪化** / `p95`: **`+8.95%` 悪化**
  - `p99`: `0.9267 ms` → `1.1244 ms`（**`+21.34%` 悪化**）
  - 原因の主因は R4 cand の `586.4 ms`（R1〜R3 は `275.2 / 317.3 / 288.5 ms` で 2 倍超の異常スパイク）。
- **再確認測定 (`r3_rtree_local_after_confirm.log`)**:
  - `cpuUser`: `337.3 ms` → `304.4 ms`（`-9.75%`）、`p99`: `-11.89%` と反転したが、**R3 cand (`314.3 ms`) は依然 R3 base (`306.2 ms`) より遅い**。非排他 CPU 干渉により初回・再確認で結論が真逆に振れる状態。

#### (3) `fluids`（`r3_w3w4_isolation_after.log`）
- `cpuUser`: `49.4 ms` → `54.5 ms`（**`+10.21%` 悪化**。4 ペア中 3 ペアで cand が明確に遅い：R1 `52.5` vs `44.4`, R2 `58.5` vs `50.5`, R4 `58.0` vs `50.6`）
- `p50`: `0.0878 ms` → `0.0887 ms`（**`+0.95%` 悪化**）
- `heapDelta`: `gc=0` と報告されながら base が `151.3 / 177.3 / 179.2 / 8439.0 KB`、cand が `-259.5 / -23.2 / -191.5 / +7887.7 KB` と激しく乱高下（未記録 GC による位相ズレ）。

#### (4) `shapes_mixed`（`r3_w3w4_isolation_after.log`）
- `cpuUser` は `157.1 ms` → `55.0 ms`（`-64.98%` 改善）だが、**`heapDelta` が `+127.9 KB`（base）から `+8774.1 KB`（cand）へ爆発（`+8646.2 KB` 悪化）**。
- 個別ペアでは cand R1/R2/R4 が `+11115.1 / +13364.0 / +13363.6 KB`、R3 が `-2746.2 KB` であり、すべて `gc=0` と誤報告されている。キャッシュ・一時確保増と未観測 GC の切り分けが必須。

#### (5) `physics`（`r3_w3w4_isolation_after.log`）
- `cpuUser`: `18.5 ms` → `18.9 ms`（**`+2.04%` 悪化**）
- `heapDelta`: `6870.3 KB` → `6888.7 KB`（**`+18.4 KB` 悪化**）
- 400 サンプル合計の実行時間がわずか約 `18.5 ms`（`0.046 ms/sample`）しかなく、タイマ分解能と OS ジッタが支配的（R1 base `14.9` vs cand `19.7 ms`、R2 cand `15.9` vs base `20.5 ms` で逆転）。

#### (6) `W1_hopper_drop_storm`（`r3_w1w2_abba.log`, Node v22.23.5）
- `p99`: `5.8296 ms` → `6.0902 ms`（**`+4.47%` 悪化**。R4 cand で `11.3856 ms` の大スパイク）
- `heapDelta`: `4948.7 KB` → `13325.5 KB`（**`+169.3%`, `+8376.8 KB` 悪化**。base は `1111.5 / 1323.8 / 1684.7 / 15674.9 KB` と振れ、cand は `13254〜13382 KB` で高止まり、全回 `gc=0`）

#### (7) `W1_comparator_storage_wall`（`r3_w1w2_abba.log`, Node v22.23.5）
- `heapDelta`: `13060.3 KB` → `15631.3 KB`（**`+19.7%`, `+2571.0 KB` 悪化**。全 4 ペアで cand が一貫して高い：cand `14980.6〜15880.6 KB` vs base `12244.7〜13806.4 KB`、全回 `gc=0`）
- R1 では cand `p95 = 6.229 ms` > base `5.4603 ms` と局所的な尾遅延悪化もあり。

#### (8) `W2_lightfield_cache`（`r3_w1w2_abba.log`, Node v22.23.5）
- `cpuUser`: `0.3881 ms` → `0.3922 ms`（**`+1.1%` 悪化**）
- `p50`: `0.0186 ms` → `0.0193 ms`（**`+3.8%` 悪化**）
- `p95`: `2.7396 ms` → `2.9124 ms`（**`+6.3%` 悪化**。R2 cand `3.8026 ms`）
- `heapDelta`: `9075.5 KB` → `9104.3 KB`（**`+28.8 KB` 悪化**）
- ペア間の勝敗が安定せず、微小悪化とノイズが混在。

#### (9) `r3_final_soak_leak.log`（20 サイクル × 各 2 ラン, `b33c178`）
- `heapUsed` 傾き（定常 16 サイクル）:
  - Base 平均 `95.148 KB/cycle`（Run1 `87.922`, Run2 `102.375`）
  - Cand 平均 `101.000 KB/cycle`（Run1 `119.075`, Run2 `82.924`、差 **`+5.852 KB/cycle` 悪化**）
  - わずか 2 ランのためラン間分散が非常に大きく（`±18 KB/cycle`）、かつ **Base・Cand ともに約 `95〜101 KB/cycle`（16 サイクルで +1.8〜2.5 MB）上昇し続けている**（既存ベースライン側のリーク／定常膨張も未収束）。
- `rss` 傾き・最終 Cycle 19 RSS:
  - Base 平均 `443.685 KB/cycle` vs Cand 平均 `521.441 KB/cycle`（**`+77.756 KB/cycle` 悪化**）
  - **Cycle 19 RSS が Cand で `+12,802.0 KB`（+12.5 MB）高い**（`263,846 KB` vs `251,044 KB`）。一方で `external`/`arrayBuffers` は Cand が `-1,293.6 KB` 低いため、V8 ヒープ領域（予約ページ・コードキャッシュ・Map/IC 肥大）またはネイティブアロケータ断片化が疑われる。

---

### 2.2 ユーザー指摘「以外」に検出した追加悪化・異常・構造欠陥（4 件）

#### (10) 【追加検出】`particles_drops`（`r3_w3w4_isolation_after.log`）
- 集計平均の `p99` は `-2.19%` 改善に見えるが、これは **R3 base の単独外れ値（`7.0284 ms`）による見かけ上の錯覚**。
- 実際のペア別 `p99` は **4 ペア中 3 ペアで cand が 1.5x〜4.2x 悪化**：
  - R1: base `0.7158 ms` vs cand **`1.7829 ms`**（2.49x 悪化）
  - R2: base `0.7113 ms` vs cand **`2.9710 ms`**（4.18x 悪化）
  - R4: base `0.7331 ms` vs cand **`1.1137 ms`**（1.52x 悪化）
- さらに `heapDelta` が `-13527.8 KB`（R2 base）〜`+2569.4 KB` と激しく振れながら `gc=0` を報告しており、尾遅延悪化と GC 発生が隠蔽されている。

#### (11) 【追加検出】`W1_furnace_array_mixed`（`r3_w1w2_abba.log`）
- Base の `heapDelta` が `513.2 / 2343.2 / 14484.4 / 15194.2 KB` と約 30 倍の幅で乱高下（全回 `gc=0`）している一方、Cand は `3484.7〜3485.5 KB` に固定。未観測 GC の発生タイミング差で `heapDelta` 比較が成立していない。

#### (12) 【追加検出】`W1_redstone_active_grid`（`r3_w1w2_abba.log`）
- `cpuUser` の改善幅が小さい（`0.9457 ms` → `0.8845 ms`, `-6.5%`）上にラン間分布が重複（R2 cand `0.9482 ms` > R1 base `0.9179 ms`）。
- さらに **`p99` は 4 ペア中 2 ペア（R3, R4）で cand が明確に悪化**：
  - R3: base `12.6199 ms` vs cand **`14.2889 ms`**（`+13.2%` 悪化）
  - R4: base `7.2809 ms` vs cand **`10.5955 ms`**（`+45.5%` 悪化）

#### (13) 【追加検出・構造欠陥】W1/W2/W3/W4 ハーネス共通の `gc=0(0ms)` 盲目現象 ＆ 環境不統一
- `r3_w1w2_abba.log` および `r3_w3w4_isolation_*.log` の**全実行で `gc=0(0ms)`** が報告されているにもかかわらず、`particles_drops` R2 base で `-13,527.8 KB`、`shapes_mixed` R3 cand で `-2,746.2 KB` ものヒープ減少が起きている。
- **根本原因**: Node.js の `PerformanceObserver({ entryTypes: ['gc'] })` は GC エントリを非同期キュー経由でコールバック配信するため、同期ベンチマークループ直後にイベントループを譲らずカウンタを読むと、計測中に発生した Minor/Major GC が 0 件として切り捨てられる。結果として、未記録 GC によるヒープ急落が `±15 MB` の `heapDelta` 乱高下や P99 スパイクとして誤認されている。
- **ランタイム混在**: `r3_w1w2_abba.log` のみ `Node v22.23.5`（V8 12.x）、他は `Node v18.20.4`（V8 10.2）で実行されており、クロススイート比較の一貫性が損なわれている。

---

## 3. 統計的妥当性を備えた統一 ABBA 計測仕様（Stage 2〜最終判定用）

`c9463f4`（基準） vs `14babdf`（現状納品）および最終修正 HEAD を同一基準で厳密比較するため、以下の統一 ABBA ハーネス仕様を定義する。

### 3.1 実行環境・プロセス分離・CPU 排他制御
1. **単一ランタイム固定**: 全スイートを同一の Node バイナリ（例: `node -v` を事前固定しログヘッダにフルパス・バージョン・V8 バージョンを出力）で実行し、v18/v22 混在を禁止する。
2. **独立 `--expose-gc` プロセス**: 1 回の試行（A または B）ごとに必ず新規プロセスを起動（`node --expose-gc`）。JIT 状態・ヒープ断片化・IC キャッシュの持ち越しを完全に遮断する。
3. **CPU 排他ロック & コア固定**:
   - ベンチマーク実行全体（およびペア実行単位）を共通ロックファイル `flock /tmp/mc-r15-v7/bench.lock` で単一ジョブ排他制御し、他エージェントのビルド・テスト・ベンチとの同時実行を禁止する。
   - 利用可能な場合、`taskset -c <core>` で固定物理コアにピン留めし、コア間マイグレーションと L1/L2 キャッシュ無効化を抑止する。
4. **交互 ABBA スケジュール & ペア数**:
   - 実行順序は必ず **`A1 → B1 → B2 → A2 → A3 → B3 → B4 → A4 ...`**（時間ドリフト・サーマルスロットリング・バックグラウンド負荷の一次傾向を相殺）。
   - **ペア数 $N$**:
     - サブシステム / マイクロ系（`W1_*`, `W2_*`, `rtree_local`, `fluids`, `shapes_mixed`, `physics`, `particles_drops`）: **$N \ge 6$ ペア（12 プロセス）**（$df = 5$, $t_{0.975, 5} = 2.571$）。
     - 重負荷統合系（`many_mobs` COLD/WARM）: **$N \ge 4$ ペア（8 プロセス）**（$df = 3$, $t_{0.975, 3} = 3.182$）。
     - 長時間ソーク（`soak`）: **$N \ge 3$ ラン × 30 サイクル**（前半 5 サイクルをウォームアップ除外し、後半 25 サイクルで最小二乗傾きを算出）。
5. **1 プロセスあたり最低計測時間（量子化ノイズ排除）**:
   - `physics`（18.5 ms）や `fluids`（49.4 ms）のような短時間スイートは、**1 プロセスあたりの計測区間 CPU 時間が最低 `>= 300 ms`（推奨 `500〜1500 ms`）** になるよう反復回数を引き上げる。
   - ウォームアップ区間を計測区間と完全分離し、JIT 最適化（TurboFan/Maglev）完了後に計測を開始する（COLD シナリオを除く）。

### 3.2 必須計測指標と汚染検知
各プロセスで以下を JSON Lines 形式で出力・保存する：
- **CPU 時間**: `process.cpuUsage()` 差分による `cpuUserMs`, `cpuSysMs`, `cpuTotalMs = cpuUserMs + cpuSysMs`
- **壁時計**: `performance.now()` による総実行時間 `wallMs`、および単位 tick/操作あたりの `avg`, `p50`, `p95`, `p99`
- **OS 干渉指標**: Linux `/proc/self/status` の `voluntary_ctxt_switches` (`vcs`) および `nonvoluntary_ctxt_switches` (`ivcs`) 差分。
  - **汚染ゲート**: 同一条件ペア内で `ivcs` が中央値の 3 倍超かつ `wallMs / cpuTotalMs > 1.25` の試行は「CPU 競合汚染フラグ」を付与し、**隠蔽せず記録した上で**排他再実行を行う。
- **完全等価性チェックサム**: 全ペアで Base と Cand のチェックサムがビット単位で 100% 一致することを機械検証（不一致は即 FAIL）。

### 3.3 ペア差分 t 分布 95% 信頼区間（95% CI）による統計判定基準
各 ABBA ペア $i \in \{1, \dots, N\}$ に対し、絶対差分 $d_i = B_i - A_i$ および対数変化率 $r_i = \ln(B_i / A_i)$ を計算する（指標は小さいほど良い前提：CPU 時間・遅延・アロケーション・保持メモリ）。

$$\bar{d} = \frac{1}{N}\sum_{i=1}^{N} d_i, \quad s_d = \sqrt{\frac{1}{N-1}\sum_{i=1}^{N}(d_i - \bar{d})^2}, \quad SE = \frac{s_d}{\sqrt{N}}$$

両側 95% 信頼区間（自由度 $df = N - 1$）：
$$\text{CI}_{95\%} = \left[\bar{d} - t_{0.975, N-1} \cdot SE,\; \bar{d} + t_{0.975, N-1} \cdot SE\right]$$
（相対変化率 % 表示は $\exp(\bar{r} \pm t_{0.975, N-1} \cdot SE_r) - 1$ を併用し、非対称分布への頑健性を確保する。）

| 判定区分 | 条件 | 解釈・アクション |
| :--- | :--- | :--- |
| **有意改善 (SIGNIFICANT_IMPROVEMENT)** | $\text{CI}_{\text{upper}} < 0$ かつ $|\Delta\%| \ge \text{MDE}$ | 95% 水準で有意な改善。採用根拠として確定。 |
| **有意悪化 (SIGNIFICANT_REGRESSION)** | $\text{CI}_{\text{lower}} > 0$ かつ $|\Delta\%| \ge \text{MDE}$ | 95% 水準で有意な退行。**原因調査・修正が必須（リリースブロッカー）**。 |
| **実用上同等 (EQUIVALENT)** | $\text{CI}_{95\%}$ が $[-\text{MDE}, +\text{MDE}]$ の範囲内に収まる | 変化が実用閾値未満。退行なしと判定。 |
| **ノイズ / 判定保留 (INCONCLUSIVE)** | $\text{CI}_{95\%}$ が 0 を跨ぎ、かつ幅が $\text{MDE}$ を超える | 検出力不足または外れ値汚染。ペア数を $N \to 2N$ に増加、または `ivcs` 汚染を除去して再計測。 |

- **最小検出効果量（MDE）の目安**:
  - `cpuUser` / `avg` / `p50`: `±1.5%`
  - `p95` / `p99`: `±3.0%`
  - `allocBytesPerTick`: `±2.0%`
  - `retainedDeltaKB` / `soak` 傾き: `±5.0 KB/cycle`（または `±256 KB` 絶対差）
- **補助チェック（符号一貫性）**: 1 点の巨大外れ値による t 検定歪み（例：`particles_drops` R3 のような事象）を防ぐため、「Cand が Base より悪化したペア数（例: `3/4` や `5/6`）」と中央値差も併記する。

### 3.4 GC 位相ズレと実アロケーションの完全分離プロトコル
従来の `heapDelta = heapAfter - heapBefore`（かつ `gc=0` 盲目）を廃止し、以下の手順で **「GC の発生タイミング差（ノコギリ波）」** と **「真のアロケーション量・真のメモリ保持量」** を完全に分離計測する。

1. **非同期 GC 観測の確実なフラッシュ**:
   - `PerformanceObserver`（`entryTypes: ['gc']`）を計測開始前に登録する。
   - GC カウンタ読取り直前に必ず `await flushGcObserver()`（`obs.takeRecords()` + `await new Promise(r => setImmediate(r))` を 2 ティック）を実行し、未配信の GC エントリを 100% 回収する。
   - 記録項目: `gcCount`, `minorGcCount` (`NODE_PERFORMANCE_GC_MINOR`), `majorGcCount` (`NODE_PERFORMANCE_GC_MAJOR`), `incrementalGcCount`, `gcTotalMs`。
2. **計測前後の 2 段階正規化**:
   - ウォームアップ終了後、計測開始前に `global.gc(); global.gc(); await flushGcObserver();` を実行し、その時点の `process.memoryUsage()` を **`preMeasureHeapKB`**（ベースライン）として記録する（ここで GC カウンタを 0 リセット）。
   - 計測ループ実行中、サンプリング間隔（または各サンプル終了時）に `process.memoryUsage().heapUsed` を追跡して **`peakHeapKB`** を記録する。
   - 計測ループ直後（GC を呼ぶ前）に `await flushGcObserver()` を行い、**`preGcHeapKB`** とループ中の `gcCount` / `gcTotalMs` を記録する。
   - 続いて `global.gc(); global.gc(); await flushGcObserver();` を実行し、強制回収後の **`postGcHeapKB`**, `externalKB`, `arrayBuffersKB`, `rssKB` を記録する。
3. **実アロケーション量（`allocBytesTotal` / `allocBytesPerTick`）の算出**:
   - ループ中に発生した各 GC による回収量 `gcReclaimedKB` を計測（`v8.getHeapStatistics()` / `gc()` 前後差分またはチャンク単位の `heapUsed` 減少幅の積算、あるいは V8 `--trace-gc` パーサによる正確な `before -> after` 回収バイト合算）し、次式で **GC 位相非依存の実アロケーション総量** を算出する：
     $$\text{allocBytesTotal} = \max\Big(0,\; (\text{preGcHeapBytes} - \text{preMeasureHeapBytes}) + \sum_{\text{GC in loop}} \text{gcReclaimedBytes}\Big)$$
     $$\text{allocBytesPerTick} = \frac{\text{allocBytesTotal}}{\text{measuredTicks}}$$
   - **実保持メモリ増分（リーク・キャッシュ肥大指標）**:
     $$\text{retainedDeltaKB} = \text{postGcHeapKB} - \text{preMeasureHeapKB}$$
   - これにより、たとえば `shapes_mixed` や `W1_hopper_drop_storm` で観測された「`heapDelta` が `+13 MB` に見える現象」が、①本当にキャッシュ保持が増えた（`retainedDeltaKB` 増）、②一時オブジェクト確保が増えた（`allocBytesPerTick` 増）、③単に GC が直前に走らなかっただけ（`preGcHeapKB` のみ増、`retainedDeltaKB`・`allocBytesPerTick` は同等以下）のどれであるかを一意に判別できる。

---

## 4. Stage 2 以降の修正・再検証優先度（監査所見）

1. **最優先（実退行の疑いが強い項目）**:
   - `fluids`（`cpuUser +10.21%`, 3/4 ペア悪化）
   - `particles_drops`（3/4 ペアで `p99` 1.5x〜4.2x 悪化）
   - `W1_comparator_storage_wall`（全 4 ペアで `heapDelta +19.7%` 増）
   - `shapes_mixed`（`heapDelta +127.9 KB → +8774.1 KB` の実体切り分け：キャッシュ肥大 vs GC 位相ズレ）
   - `W1_hopper_drop_storm`（`p99 +4.47%` / `heapDelta +169.3%`）
   - `soak`（Cand 最終 RSS `+12.8 MB` 増、および Base/Cand 共通の `+95〜101 KB/cycle` 膨張要因の確認）
2. **次優先（ノイズ切り分け・`14babdf` 反映確認が必要な項目）**:
   - `many_mobs`（COLD `p50 +2.96%` / WARM `p99 +14.07%` かつ `14babdf` 変更直撃対象）
   - `W2_lightfield_cache`（`cpuUser +1.1%` / `p95 +6.3%`）
   - `W1_redstone_active_grid`（R3/R4 `p99` 悪化）
   - `rtree_local`（初回 vs 再確認の符号反転）・`physics`（18.5 ms 短時間量子化ノイズ）
3. **最終ゲート**:
   - Stage 2 の修正適用後、**全スイートを単一 Node 版・単一 `flock` 排他・統一統計 ABBA ハーネス（Section 3 仕様）で最終 HEAD 対 `c9463f4` として一括再計測**し、有意悪化（`SIGNIFICANT_REGRESSION`）が 0 件であることを証明する。
