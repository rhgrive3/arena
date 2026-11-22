# REPORT：統合課題（メモリ保持の完全停止 第2弾 ＋ 全テストスイート 92 本の実行・分類）

- 対象：ブラウザ製 Minecraft 1.21.1 クローン（TypeScript / React 19 / Three.js / Vite）
- ベース：`base-round54-20261122.zip`（539 エントリ、4,041,284 バイト、SHA-256 `cb19dda62d93712011d7496958547dc955ef8a46742092e68713d73354834587`。展開前に一致を確認）
- 納品物：`minecraft-121-combined2-20261122.zip`（課題A 修正済みのツリー全体。エントリ数と SHA-256 は 5 章）と本 REPORT
- 作業順序：課題B前半（ベースで全本実行・分類、コード変更なし）→ 課題A（メモリ修正）→ 課題B後半（修正後に再実行）
- 実行環境：Linux（4 コア、15 GB）、Node 22.23.5、OpenJDK 21.0.13、TypeScript 5.9.3、tsx 4.23.15、Chromium（Playwright 同梱、SwiftShader）

## 1. 結論（要約）

**課題B前半（ベース）**
- 土台は健全でした。tsc 0 エラー、スポット・決定性ともアンカーと一致しています。
- 92 本中 90 本合格・2 本不合格です。不合格は 3 回とも同じ assert で、揺れはありません。
- 不合格の 2 本（3 assert）は、どちらも **(b) テスト側の期待値違い**です。根拠はバニラ 1.21.1 の実データです。
  - heavy_core の爆発耐性：公式 server.jar を反射で実測すると 1200.0（テストの期待値は 30）。
  - 回収コンパスの針色：公式 client.jar のテクスチャに #3FF2D6 は存在しない。
- 実装バグ (a) はありません。
- 負荷時にだけ落ちる (c)「揺れる」スイートが 1 本見つかりました（`test-commercial-complete.ts` 9.3 の時間制限）。
- 実行できなかったスイートはありません。

**課題A（メモリ）**
- 残っていた保持経路を実測で特定し、一般則で修正しました。
  1. 帯水層の中心メモ：上限 40 万件で、解放もされない。
  2. prelim メモ：`clearCaches` が空振りで、解放されない。
  3. 未ロードチャンクの永続モブ：凍結したまま保持され続ける。
  4. 空チャンクの構造物マーカー：無上限。
  5. メインスレッドの `structTags`：無上限。
  6. 暖機が 3,000 チャンクを超える上限設定のメモ（バイオーム、廃坑の開始点）。
- 修正後は次のとおりです（数値は 3.6・3.7 章）。
  - walk 5,000 サイクル、pingpong 10,000 サイクル、生成 3,000 チャンクのいずれも、暖機後の heapUsed / arrayBuffers の傾きは誤差範囲。RSS は、ヒープの山に合わせて段階的に上がる high-water で、ページを再利用することを実測で確認しています（3.6・3.8）。
  - 全アンロード後のヒープは、一度きりの暖機とワールド状態を除いて横ばい（ベースは 100 サイクルごとに +10 MB）。ソークがワールドをティックしないことによる見かけの増加 1 件（サンゴ判定予約）も特定し、ティックありの再測定で消えることを確認しました。
  - ブラウザでもワーカーのヒープが頭打ち。
- 残した保持は 2 種類です。
  - 件数上限のある設計キャッシュ（上限値を実測）。
  - ワールド状態（セーブ対象の編集・ブロックエンティティ・退避した実体など）。量を実測し、3.8 章に明記しています。
- 生成結果は 1 ブロックも変わっていません。アンカーは完全一致し、キャッシュの追い出しを多発させた 6,000 チャンクの生成ハッシュもベースと一致しています。

**課題B後半（修正後）**
- 前半で失敗した 2 本は、同じ失敗のまま変化なし。
- アンカーはすべて完全一致。
- 新たに失敗したのは 2 本でした。原因は、課題A で terrain.ts を変えたことによるワールド生成ファイル台帳（`docs/world-generation.sha256`）の更新漏れです。HANDOVER の手順どおり再計算し、両方とも合格に戻りました。機能上の回帰はありません。

## 2. 課題B（前半）：ベースで全92スイートを実行し、失敗を分類

### 2.1 土台確認（ベース、コード変更前）

| 項目 | 期待値（アンカー） | 実測（ベース） | 判定 |
|---|---|---|---|
| `npx tsc --noEmit`（TS 5.9.3） | 0 エラー | 0 エラー（`error TS` 0 行、29.8 s） | 一致 |
| スポット seed 849281 OW 16×16（`scripts/spot-849281.ts overworld`） | 非空気 8,219,576 / sha16 `074db499` | 8,219,576 / `074db499da837bdf…`（17.0 s） | 一致 |
| スポット seed 849281 Nether 4×4（`scripts/spot-849281.ts nether`） | 389,038 / sha16 `fd8e8639` | 389,038 / `fd8e8639dd8d169c…`（3.2 s） | 一致 |
| 決定性 seed '42'（`scripts/verify-determinism-42.ts`） | OW 8,183,835（Run1 = Run2） | OW 8,183,835 / `65a84067…`（Run2 一致）、Nether 431,493 / `4054d03e…`（Run2 一致） | 一致 |

ベース zip は SHA-256 `cb19dda6…4587`・539 エントリ・4,041,284 バイトを確認してから展開しました（課題文の記載どおり）。Node 22.23.5、依存関係は `package-lock.json` から `npm ci` で導入（typescript 5.9.3 / tsx 4.23.15 / three 0.187.0）。

### 2.2 実行方法

- `scripts/test-*.ts` の 92 本を **1 本ずつ順番に**実行（並列なし）。ランナーは `scripts/heap/round2-tools/run-suites.sh`（`timeout 1500 s`、終了コードと壁時計時間を記録）。
- ワーカー読み込みを伴うスイートは既存の流儀に従いました。`test-wolf-leftovers.ts` はファイル先頭の指示どおり `--import ./scripts/soak-worker-register.mjs` を付けて実行しています。`test-save-load-soak.ts` は自分でフックを登録し、必要なら `--import` 付きで再実行する作りなので、そのまま実行しました。
- **全 92 本を 3 回**通しで実行しました（run1〜run3）。終了コードは 3 回とも全スイートで同一でした。

### 2.3 全 92 本の一覧（ベース）

「内訳」は各スイート自身の出力（最終行）そのままです。所要時間は tsx の起動を含む壁時計時間です。run1〜run3 はいずれも他の計測プロセスなしで実行しました（run3 の終了 12:45、課題A の計測開始 12:47）。

| # | スイート | 結果 | 内訳（スイート出力のまま） | 所要時間 run1 / run2 / run3 (ms) | 再実行 |
|---:|---|---|---|---|---|
| 1 | `test-13cat-round.ts` | 合格 | 7/7 13-category round checks passed | 836 / 432 / 449 | 3回実行（全回同一結果） |
| 2 | `test-4cat-final.ts` | 合格 | 4/4 4-category final parity checks passed | 642 / 427 / 481 | 3回実行（全回同一結果） |
| 3 | `test-4domains-parity.ts` | 合格 | 45/45 4-domain parity checks passed | 1,572 / 842 / 934 | 3回実行（全回同一結果） |
| 4 | `test-4domains-part2.ts` | 合格 | 8/8 4-domain part 2 parity checks passed | 596 / 447 / 511 | 3回実行（全回同一結果） |
| 5 | `test-advancements-51.ts` | 合格 | 2/2 remaining advancements parity checks passed | 754 / 616 / 764 | 3回実行（全回同一結果） |
| 6 | `test-advancements-audit.ts` | 合格 | AD_PASS=5/5 | 1,997 / 1,430 / 1,504 | 3回実行（全回同一結果） |
| 7 | `test-behaviors.ts` | 合格 | 14/14 behaviour checks passed | 10,455 / 9,145 / 8,693 | 3回実行（全回同一結果） |
| 8 | `test-block-audit.ts` | **不合格** | 1 PASS → BA-2 で AssertionError 中断（1200 !== 30） | 505 / 389 / 345 | 3回実行（全回同一結果） |
| 9 | `test-boss-raid-adv.ts` | 合格 | 9/9 boss/raid/beacon parity checks passed | 1,157 / 970 / 810 | 3回実行（全回同一結果） |
| 10 | `test-categories-an.ts` | 合格 | Summary: 14 passed, 0 failed | 1,764 / 1,186 / 1,314 | 3回実行（全回同一結果） |
| 11 | `test-combat.ts` | 合格 | 57/57 combat / explosion / light checks passed | 2,229 / 1,916 / 1,779 | 3回実行（全回同一結果） |
| 12 | `test-command-audit.ts` | 合格 | CM_PASS=4/4 | 1,691 / 1,334 / 1,338 | 3回実行（全回同一結果） |
| 13 | `test-commercial-complete.ts` | 合格 | === Commercial Complete Suite: 24 passed === | 11,515 / 10,061 / 10,488 | 3回実行（全回同一結果） |
| 14 | `test-deep-an.ts` | 合格 | Summary: 13 passed, 0 failed | 1,471 / 1,249 / 1,203 | 3回実行（全回同一結果） |
| 15 | `test-deep-bz.ts` | 合格 | Summary: 12 passed, 0 failed | 1,390 / 1,042 / 1,107 | 3回実行（全回同一結果） |
| 16 | `test-deep-ca.ts` | 合格 | Summary: 26 passed, 0 failed | 609 / 575 / 444 | 3回実行（全回同一結果） |
| 17 | `test-deep-db.ts` | 合格 | Summary: 26 passed, 0 failed | 624 / 482 / 469 | 3回実行（全回同一結果） |
| 18 | `test-deep-dc.ts` | 合格 | Summary: 26 passed, 0 failed | 930 / 787 / 645 | 3回実行（全回同一結果） |
| 19 | `test-deep-dd.ts` | 合格 | Summary: 26 passed, 0 failed | 607 / 578 / 518 | 3回実行（全回同一結果） |
| 20 | `test-deep-de.ts` | 合格 | Summary: 26 passed, 0 failed | 766 / 729 / 704 | 3回実行（全回同一結果） |
| 21 | `test-deep-df.ts` | 合格 | Summary: 27 passed, 0 failed | 521 / 461 / 453 | 3回実行（全回同一結果） |
| 22 | `test-deep-dg.ts` | 合格 | TOTAL: 26/26 PASS | 2,158 / 1,968 / 1,957 | 3回実行（全回同一結果） |
| 23 | `test-deep-dh.ts` | 合格 | TOTAL: 30/30 PASS | 1,813 / 1,234 / 1,179 | 3回実行（全回同一結果） |
| 24 | `test-deep-di.ts` | 合格 | TOTAL: 30/30 PASS | 2,676 / 2,157 / 1,901 | 3回実行（全回同一結果） |
| 25 | `test-deep-dj.ts` | 合格 | TOTAL: 30/30 PASS | 2,283 / 2,136 / 2,007 | 3回実行（全回同一結果） |
| 26 | `test-deep-dk.ts` | 合格 | TOTAL: 30/30 PASS | 1,576 / 1,406 / 1,155 | 3回実行（全回同一結果） |
| 27 | `test-deep-dl.ts` | 合格 | TOTAL: 30/30 PASS | 1,365 / 1,275 / 1,222 | 3回実行（全回同一結果） |
| 28 | `test-deep-dm.ts` | 合格 | TOTAL: 30/30 PASS | 1,597 / 1,623 / 1,592 | 3回実行（全回同一結果） |
| 29 | `test-deep-dn.ts` | 合格 | TOTAL: 30/30 PASS | 1,406 / 1,354 / 1,501 | 3回実行（全回同一結果） |
| 30 | `test-deep-do.ts` | 合格 | TOTAL: 30/30 PASS | 1,570 / 1,351 / 1,177 | 3回実行（全回同一結果） |
| 31 | `test-deep-dp.ts` | 合格 | TOTAL: 30/30 PASS | 1,622 / 1,316 / 1,370 | 3回実行（全回同一結果） |
| 32 | `test-deep-dq.ts` | 合格 | TOTAL: 30/30 PASS | 1,614 / 1,410 / 1,304 | 3回実行（全回同一結果） |
| 33 | `test-deep-dr.ts` | 合格 | TOTAL: 30/30 PASS | 1,556 / 1,401 / 1,329 | 3回実行（全回同一結果） |
| 34 | `test-deep-ds.ts` | 合格 | TOTAL: 30/30 PASS | 1,724 / 1,546 / 1,388 | 3回実行（全回同一結果） |
| 35 | `test-deep-dt.ts` | 合格 | TOTAL: 30/30 PASS | 1,558 / 1,488 / 1,316 | 3回実行（全回同一結果） |
| 36 | `test-deep-du.ts` | 合格 | TOTAL: 30/30 PASS | 1,428 / 1,641 / 1,280 | 3回実行（全回同一結果） |
| 37 | `test-deep-dv.ts` | 合格 | TOTAL: 30/30 PASS | 1,636 / 1,438 / 1,354 | 3回実行（全回同一結果） |
| 38 | `test-deep-dw.ts` | 合格 | TOTAL: 30/30 PASS | 1,595 / 1,604 / 1,323 | 3回実行（全回同一結果） |
| 39 | `test-deep-dx.ts` | 合格 | TOTAL: 30/30 PASS | 1,488 / 1,433 / 1,449 | 3回実行（全回同一結果） |
| 40 | `test-effect-audit.ts` | 合格 | EF_PASS=4/4 | 1,158 / 1,052 / 978 | 3回実行（全回同一結果） |
| 41 | `test-farming.ts` | 合格 | 12/12 farming / pathfinding checks passed | 958 / 990 / 750 | 3回実行（全回同一結果） |
| 42 | `test-fidelity.ts` | 合格 | 141/141 fidelity checks passed | 2,062 / 1,603 / 1,807 | 3回実行（全回同一結果） |
| 43 | `test-fixed-slime4.ts` | 合格 | 4/4 slime-piston checks passed | 493 / 332 / 378 | 3回実行（全回同一結果） |
| 44 | `test-gameplay.ts` | 合格 | 283 passed, 0 failed | 908 / 865 / 774 | 3回実行（全回同一結果） |
| 45 | `test-graphics-ui.ts` | 合格 | All 154 graphics, shader, 3D model & UI checks passed! | 1,750 / 1,381 / 1,300 | 3回実行（全回同一結果） |
| 46 | `test-item-audit.ts` | 合格 | IA_PASS=6/6 | 1,607 / 1,347 / 1,522 | 3回実行（全回同一結果） |
| 47 | `test-item-specs.ts` | 合格 | 55/55 item-spec checks passed | 621 / 588 / 545 | 3回実行（全回同一結果） |
| 48 | `test-java121-audit.ts` | 合格 | 31/31 Java 1.21 audit & optimization checks passed | 2,701 / 3,083 / 2,980 | 3回実行（全回同一結果） |
| 49 | `test-jigsaw-structures.ts` | 合格 | 93/93 jigsaw structure checks passed | 7,200 / 6,775 / 5,923 | 3回実行（全回同一結果） |
| 50 | `test-living-world.ts` | 合格 | 19/19 unified living-world checks passed | 2,600 / 2,915 / 2,186 | 3回実行（全回同一結果） |
| 51 | `test-m2-physics-combat.ts` | 合格 | TOTAL: 6/6 PASS | 1,589 / 1,297 / 1,365 | 3回実行（全回同一結果） |
| 52 | `test-m3-stations.ts` | 合格 | M3_PASS=12/12 | 1,330 / 1,437 / 1,387 | 3回実行（全回同一結果） |
| 53 | `test-m4-mobs.ts` | 合格 | M4_PASS=10/10 | 1,444 / 1,452 / 1,443 | 3回実行（全回同一結果） |
| 54 | `test-m5-redstone.ts` | 合格 | M5_PASS=9/9 | 633 / 517 / 538 | 3回実行（全回同一結果） |
| 55 | `test-m6-engine-commands.ts` | 合格 | M6_PASS=11/11 | 1,494 / 1,484 / 1,367 | 3回実行（全回同一結果） |
| 56 | `test-magic-audit.ts` | 合格 | MG_PASS=4/4 | 1,451 / 1,398 / 1,218 | 3回実行（全回同一結果） |
| 57 | `test-mob-audit.ts` | 合格 | MA_PASS=4/4 | 1,616 / 1,503 / 1,326 | 3回実行（全回同一結果） |
| 58 | `test-mobs.ts` | 合格 | 11/11 walk-cycle checks passed | 2,093 / 1,676 / 2,068 | 3回実行（全回同一結果） |
| 59 | `test-model-audit.ts` | 合格 | Model audit: 312 passed, 0 failed | 1,261 / 1,126 / 953 | 3回実行（全回同一結果） |
| 60 | `test-optimization.ts` | 合格 | 13/13 optimization checks passed. | 1,011 / 863 / 795 | 3回実行（全回同一結果） |
| 61 | `test-particle-audit.ts` | 合格 | PT_PASS=4/4 | 635 / 500 / 572 | 3回実行（全回同一結果） |
| 62 | `test-particles-env.ts` | 合格 | ENV_PASS=4/4 | 680 / 464 / 636 | 3回実行（全回同一結果） |
| 63 | `test-performance.ts` | 合格 | 14/14 performance & equivalence checks passed | 1,427 / 1,215 / 1,253 | 3回実行（全回同一結果） |
| 64 | `test-player-physics.ts` | 合格 | 47/47 player physics checks passed | 548 / 400 / 432 | 3回実行（全回同一結果） |
| 65 | `test-realism.ts` | 合格 | 16/16 realism checks passed | 7,355 / 5,525 / 5,122 | 3回実行（全回同一結果） |
| 66 | `test-recipe-audit.ts` | 合格 | RC_PASS=4/4 | 1,591 / 1,297 / 1,225 | 3回実行（全回同一結果） |
| 67 | `test-redstone.ts` | 合格 | 62/62 redstone device checks passed | 432 / 434 / 341 | 3回実行（全回同一結果） |
| 68 | `test-redstone-100-wiki.ts` | 合格 | 100/100 Minecraft Java Edition Wiki Redstone contraptions passed | 1,141 / 767 / 673 | 3回実行（全回同一結果） |
| 69 | `test-redstone-audit.ts` | 合格 | RS_PASS=4/4 | 1,563 / 1,357 / 1,181 | 3回実行（全回同一結果） |
| 70 | `test-redstone2.ts` | 合格 | 30/30 redstone (record 014) checks passed | 500 / 351 / 351 | 3回実行（全回同一結果） |
| 71 | `test-render-batching.ts` | 合格 | 11 render-optimisation checks passed. | 1,807 / 1,774 / 1,691 | 3回実行（全回同一結果） |
| 72 | `test-resource-pack.ts` | 合格 | PASS: Resource pack E2E (sample zip, DEFLATE general zip, lang/*.json, block atlas, entity textures, reset, er | 689 / 515 / 524 | 3回実行（全回同一結果） |
| 73 | `test-round-1-13.ts` | 合格 | Summary: 15 passed, 0 failed | 1,356 / 1,027 / 872 | 3回実行（全回同一結果） |
| 74 | `test-round-2-am.ts` | 合格 | Summary: 6 passed, 0 failed | 961 / 885 / 836 | 3回実行（全回同一結果） |
| 75 | `test-round-a-j.ts` | 合格 | 13/13 round (A)-(J) checks passed | 1,074 / 928 / 1,075 | 3回実行（全回同一結果） |
| 76 | `test-round-a-k.ts` | 合格 | Summary: 10 passed, 0 failed | 1,101 / 877 / 1,065 | 3回実行（全回同一結果） |
| 77 | `test-save-load-soak.ts` | 合格 | Save/Load & Soak audit: 25 passed, 0 failed | 51,964 / 50,272 / 47,922 | 3回実行（全回同一結果） |
| 78 | `test-sculk-trim-mob.ts` | 合格 | 2/2 smithing/sculk/pathfinding parity checks passed | 417 / 389 / 298 | 3回実行（全回同一結果） |
| 79 | `test-sound-audit.ts` | 合格 | SD_PASS=4/4 | 298 / 229 / 219 | 3回実行（全回同一結果） |
| 80 | `test-stone-3d.ts` | 合格 | All 310 stone 3D appearance & 3-pass review checks passed! | 625 / 576 / 543 | 3回実行（全回同一結果） |
| 81 | `test-structures.ts` | 合格 | 249/249 structure checks passed | 8,538 / 8,462 / 7,498 | 3回実行（全回同一結果） |
| 82 | `test-survival.ts` | 合格 | 54/54 survival checks passed | 1,159 / 976 / 1,053 | 3回実行（全回同一結果） |
| 83 | `test-tricky-trials.ts` | 合格 | 30 / 30 passed | 2,452 / 2,156 / 2,432 | 3回実行（全回同一結果） |
| 84 | `test-ui-interactive-adv.ts` | 合格 | 4/4 UI/interactive/particle parity checks passed | 567 / 424 / 425 | 3回実行（全回同一結果） |
| 85 | `test-vanilla-e2e-integration.ts` | 合格 | === E2E Integration Summary: 13 passed, 0 failed === | 2,673 / 2,000 / 2,041 | 3回実行（全回同一結果） |
| 86 | `test-vanilla-parity-strict.ts` | 合格 | === SUMMARY: 40 passed, 0 failed === | 1,648 / 1,349 / 1,814 | 3回実行（全回同一結果） |
| 87 | `test-vanilla-physics.ts` | 合格 | 36 / 36 checks passed | 5,266 / 6,178 / 6,750 | 3回実行（全回同一結果） |
| 88 | `test-vanilla-plus.ts` | 合格 | 41/41 Wiki-verified Vanilla+ checks passed | 1,043 / 816 / 1,052 | 3回実行（全回同一結果） |
| 89 | `test-villager-trade-audit.ts` | 合格 | VT_PASS=4/4 | 591 / 507 / 479 | 3回実行（全回同一結果） |
| 90 | `test-visual-effects.ts` | 合格 | 261/261 visual-effects checks passed | 1,315 / 1,558 / 1,125 | 3回実行（全回同一結果） |
| 91 | `test-wolf-leftovers.ts` | **不合格** | 23 passed, 1 failed | 6,428 / 6,102 / 6,238 | 3回実行（全回同一結果） |
| 92 | `test-world-ticks.ts` | 合格 | 25/25 random tick / weather / time checks passed | 9,259 / 8,276 / 7,823 | 3回実行（全回同一結果） |

集計：**90 本合格 / 2 本不合格**（`test-block-audit.ts`、`test-wolf-leftovers.ts`）。不合格の 2 本は 3 回とも同じ assert で失敗しており（決定的）、揺れはありません。実行できなかったスイートはありません（全 92 本が完走）。

### 2.4 失敗の切り分け（assert ごと）

#### (1) `test-block-audit.ts` — BA-2「Hardness, Blast Resistance & Light Levels」

- 失敗 assert：`assert.equal(blastResistance(ID.heavy_core), 30)` → 実測 **1200**（`1200 !== 30`）。
- このスイートは最初の失敗で `throw` して止まるため、後続の assert が実行されません。そこで、**ツリーを変更せず**に、別ディレクトリのコピーで assert を「記録して続行」に差し替えて全 assert を評価しました（`scripts/heap/round2-tools/soft-assert.ts` の方式）。失敗はこの 1 件だけで、BA-2 の残り 14 件、BA-3、BA-4 はすべて合格です。
- **分類：(b) テスト側の期待値違い。**
  - 根拠（バニラ 1.21.1 の実測）：Mojang 公式の `server.jar` 1.21.1（SHA-1 `59353fb4…dc05c`、バージョン JSON の記載と一致）と公式マッピング `server.txt`（SHA-1 `03f89854…f570`、同じく一致）を使い、ブートストラップ後に反射で `Blocks.HEAVY_CORE.getExplosionResistance()` と `defaultBlockState().getDestroySpeed()` を呼び出しました（プローブ：`scripts/heap/round2-tools/vanilla-probe/`）。結果は **explosionResistance = 1200.0、destroyTime = 10.0** です。`Blocks.HEAVY_CORE` は `strength(10.0F, 1200.0F)` に相当します。
  - 実装（`blastResistance(heavy_core) = 1200`）がバニラと一致しており、テストの期待値 30 がバニラと異なります。テスト自身が出力する `heavyCoreBlast=30` も実測値ではなく固定文字列です。
  - 再現：`npx tsx scripts/test-block-audit.ts`

#### (2) `test-wolf-leftovers.ts` — D10「recovery compass needle follows the last death point」

- 失敗 assert（同じテスト内の 2 件）：`assert.notEqual(tip(0), tip(8))`、`assert.notEqual(tip(8), tip(16))`。`tip(fr)` は `needleCanvas('recovery_compass', fr)` の 16×16 画像から色 **#3FF2D6** の画素を探す関数ですが、どのフレームでも見つからず `''` を返すため、`'' !== ''` で失敗します。D10 の他の assert（フレーム番号 0/8/16/24/8、別次元・死亡地点なしで回転、コンパス正面がフレーム 0）はすべて合格です（上記と同じソフト assert 方式で確認）。他の 23 テストも合格です。
- 原因の実測：`needleCanvas` は compass / recovery_compass で `renderCompassDial`（`src/textures/itemIcons.ts:1923`）を使います。その針先の色は **#29D9C8**（中央 #188A82、尾 #0D363A）です。#3FF2D6 は `src/textures/pixelArt.ts:1478` の旧描画経路にしか現れず、`needleCanvas` からは使われていません。プローブで実画素を確認すると、フレーム間で画素は変化しており（0↔8：28 px、8↔16：7 px）、#29D9C8 の針先画素も (7,5)(8,5)(7,6)(8,6) → (9,7)(10,7) → (8,8) と動いています。つまり「描画された針がフレームごとに変わる」というテストの意図は満たされています。
- **分類：(b) テスト側の期待値違い。**
  - 根拠（バニラ 1.21.1 の公式データ）：公式 `client.jar` 1.21.1（SHA-1 `30c73b1c…ef88`、バージョン JSON と一致）の `assets/minecraft/textures/item/recovery_compass_00/08/16.png` を解析しました。使われている色は 13〜14 色で、**#3FF2D6 は存在しません**（針の色は #29DFEB / #14BBC6 / #138E99 系）。フレーム 00 と 08 の差は 9 px です。テストが固定している色はバニラの値ではありません。描画経路を切り替えた際に更新されずに残った旧描画経路の色です。
  - 補足（失敗ではない観察）：現行実装の針色 #29D9C8 も、バニラの #29DFEB とはわずかに異なります。外観の忠実度の問題で、本課題の範囲外のため記録のみにとどめます。
  - 再現：`npx tsx --import ./scripts/soak-worker-register.mjs scripts/test-wolf-leftovers.ts D10`

#### (3) 負荷時のみ落ちるもの（揺れ）：`test-commercial-complete.ts` 9.3

ベースの通常実行（3 回）では合格しました。一方、課題A後の全本実行（後述 4 章。ソーク 4 本と並行し CPU が飽和）では 9.3「… in < 500ms/chunk」で落ちたため、ベースでも同じ条件で確認しました。テストは真偽値しか返さないので、9.3 の条件を個別に出力するプローブ（`scripts/heap/round2-tools/p93.mts`）で測っています。

| ツリー | 負荷 | 平均 ms/チャンク（9 チャンク、初回の暖機込み） | 内容条件（岩盤・露出石 0・原木・葉・鉱石・草花） | 9.3 |
|---|---|---:|---|---|
| ベース | 通常（run1〜3、スイート本体） | — | 合格 | **合格 ×3** |
| ベース | CPU 飽和（load avg 6.3〜6.7） | 527.9 / 645.9 | すべて合格（同じ値） | **不合格 ×2** |
| 修正後 | CPU 飽和 | 683.7 / 615.5 | すべて合格（ベースと同じ値） | 不合格 ×2 |
| 修正後 | 通常（4 章の再実行） | 408.5 / 453.7 / 402.0（ベース同条件：428.2 / 382.6 / 417.3） | 合格 | **合格 ×3**（スイート本体も 24 passed ×3。ベースも同じく ×3 合格） |

- 9.3 の制限時間には、Terrain を作った直後の 1 チャンク目（ノイズ関数の構築を含めて 2.9〜3.8 s）が含まれます。そのため CPU 競合があると、平均 500 ms の閾値を越えます。内容条件はすべて一致しています。
- **分類：(c) 環境・タイミング要因（揺れる）。** CPU 競合のない状態では合格し、飽和時にはベースでも不合格になります（上表のとおり複数回実行で確認）。

### 2.5 一覧

- **実装側のバグ (a)：なし。** 92 本の失敗 assert の中に、実装側が原因のものはありませんでした。
- **テスト側の期待値違い (b)：2 件（3 assert）。**
  1. `test-block-audit.ts` BA-2：`blastResistance(heavy_core)` の期待値 30 → バニラ 1.21.1 の実測は 1200.0（server.jar の反射で確認）。
  2. `test-wolf-leftovers.ts` D10（2 assert）：針先の色 #3FF2D6 を探している → 現行の描画（`renderCompassDial`）は #29D9C8 で、バニラのテクスチャにも #3FF2D6 は存在しない（client.jar で確認）。フレーム差分という本来の検査対象は満たしている。
- **環境要因 (c)：1 件。** `test-commercial-complete.ts` 9.3 の 1 チャンクあたり 500 ms 制限。負荷時のみ落ちる（揺れる）。
- **実行できなかったスイート：なし。**
- 指示どおり、課題Bで見つけたものは記録のみで、コードもテストも変更していません。

## 3. 課題A：チャンクのロード／アンロードを繰り返すとヒープが増え続ける問題（第2弾）

### 3.1 第1弾の修正の再発確認

- `vanillaTemplatePlace.ts` の `localCache` は `WeightedLru`（上限 131,072 ブロック）のままで、実測でも上限内で頭打ちでした（生成 3,000 チャンク時点の保持量 11.3 MB。2,000→3,000 チャンクで +0.57 MB、これはエントリの入れ替わり分）。
- `Terrain.clearCaches()` がテンプレート系のモジュールキャッシュ 4 種を解放していること、`Engine.clearChunks()` がワーカーへ `{type:'release'}` を送ることも確認しました（全アンロード後のスナップショットで、これらのキャッシュは 0 件）。**再発はありません。**

### 3.2 再現手順とベース実測値

使用スクリプト（すべてツリー同梱）：

- `scripts/heap/engine-soak2.mts`：第1弾の `engine-soak.mts` を拡張したもの。実際の `Engine.prototype`（`stream → dispatch → [実ワーカーモジュール chunk.worker.ts] → receive → mountChunk → disposeChunk`）と構造物モブの配置処理を回します。追加した機能は次のとおりです。
  - `CLEAR_EVERY`：一定サイクルごとに全アンロード（`clearChunks`）し、強制 GC 後に計測
  - `CLEAR_AT0`：開始直後に全アンロードしてベースラインを取る
  - `CENSUS_AT`：エンジンから辿れる全コンテナのサイズ一覧（センサス）
  - `NOGC`：GC を強制しない計測
  - 再生モード（`GEN=0`）でのエポック修正
- `scripts/heap/gen-soak.mts` / `gen-soak2.mts`：生成ワーカー 1 本分（`Terrain.generate` + `meshChunk`）を直進方向に 3,000 チャンク。
- `scripts/heap/browser-soak.cjs`：ビルド済みの `dist/index.html` をヘッドレス Chromium で動かし、実ワーカー（3 本）で 1 サイクルごとにテレポートします。メインスレッドと各ワーカーのヒープは CDP で取得します。
- コマンド例：`cd <tree> && CLEAR_EVERY=100 npx tsx --expose-gc --import ./scripts/soak-worker-register.mjs scripts/heap/engine-soak2.mts . 600 100`
- モード：`walk` は毎サイクル 1 チャンク前進します（新しい地形を生成し、後方を破棄）。`pingpong` は離れた 2 地点を往復し、毎サイクル全チャンクを破棄して読み直します。描画距離は 2（第1弾と同じ）、seed 849281。

**ベース：walk（強制 GC あり）** — `heapUsed` が止まりません（100→900 サイクルで 180.1 → 269.5 MB、300〜900 サイクルの傾き +77 MB／1000 サイクル）。

| ラベル | サイクル | 経過(s) | heapUsed (MB) | arrayBuffers (MB) | rss (MB) | 読込チャンク | モブ(生存) | 退避モブ | populated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cycle | 0 |  | 125.46 | 141.83 | 416.7 | 21 | 16 | — | 37 |
| cycle | 100 |  | 180.09 | 274.20 | 733.6 | 52 | 16 | — | 737 |
| cycle | 200 |  | 206.14 | 321.30 | 836.0 | 52 | 16 | — | 1437 |
| cycle | 300 |  | 214.82 | 286.11 | 946.9 | 52 | 43 | — | 2137 |
| cycle | 400 |  | 231.79 | 298.98 | 953.9 | 52 | 45 | — | 2837 |
| cycle | 500 |  | 240.76 | 284.94 | 1025.9 | 52 | 45 | — | 3537 |
| cycle | 600 |  | 260.56 | 293.12 | 1029.8 | 52 | 45 | — | 4237 |
| cycle | 700 |  | 249.91 | 319.92 | 1093.3 | 52 | 45 | — | 4937 |
| cycle | 800 |  | 253.16 | 307.03 | 1099.2 | 52 | 47 | — | 5637 |
| cycle | 900 |  | 269.47 | 291.00 | 1111.0 | 52 | 57 | — | 6337 |

- 傾き（cycle, heapUsed, サイクル 300〜900, n=7）: **+77.086 MB / 1000 サイクル**（残差σ 8.57 MB）
- 傾き（cycle, arrayBuffers, サイクル 300〜900, n=7）: **+23.482 MB / 1000 サイクル**（残差σ 12.57 MB）
- 傾き（cycle, rss, サイクル 300〜900, n=7）: **+303.732 MB / 1000 サイクル**（残差σ 19.44 MB）

**ベース：walk ＋ 100 サイクルごとの全アンロード（強制 GC あり）** — 全アンロード直後の値（postClear）が区間ごとに **+9.4〜+15.4 MB** ずつ上がります。第1弾の別ラインで観測された「1 区間ごとにプラトーが +7.87〜+10.05 MB 上がる」と同じ現象です。

| ラベル | サイクル | 経過(s) | heapUsed (MB) | arrayBuffers (MB) | rss (MB) | 読込チャンク | モブ(生存) | 退避モブ | populated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cycle | 0 |  | 125.42 | 141.82 | 417.6 | 21 | 16 | — | 37 |
| cycle | 100 |  | 180.03 | 274.19 | 699.0 | 52 | 16 | — | 737 |
| postClear | 100 |  | 126.12 | 34.21 | 690.3 | 0 | 16 | — | 737 |
| cycle | 200 |  | 203.40 | 282.84 | 962.0 | 29 | 16 | — | 1437 |
| postClear | 200 |  | 141.55 | 34.81 | 958.6 | 0 | 16 | — | 1437 |
| cycle | 300 |  | 209.22 | 247.13 | 1042.6 | 29 | 43 | — | 2137 |
| postClear | 300 |  | 151.39 | 36.61 | 1041.5 | 0 | 43 | — | 2137 |
| cycle | 400 |  | 216.04 | 227.10 | 1055.2 | 29 | 45 | — | 2837 |
| postClear | 400 |  | 163.97 | 36.64 | 1050.9 | 0 | 45 | — | 2837 |
| cycle | 500 |  | 227.28 | 225.30 | 1059.3 | 29 | 45 | — | 3537 |
| postClear | 500 |  | 173.37 | 36.63 | 1057.8 | 0 | 45 | — | 3537 |
| cycle | 600 |  | 243.46 | 253.49 | 1058.4 | 29 | 45 | — | 4237 |
| postClear | 600 |  | 175.75 | 36.66 | 1057.5 | 0 | 45 | — | 4237 |
| afterClearChunks | 600 |  | 175.69 | 36.66 | 1414.5 | 0 | 45 | — | 4237 |

- 傾き（postClear, heapUsed, サイクル 100〜600, n=6）: **+101.769 MB / 1000 サイクル**（残差σ 3.98 MB）
- 傾き（postClear, arrayBuffers, サイクル 100〜600, n=6）: **+5.069 MB / 1000 サイクル**（残差σ 0.65 MB）
- 傾き（postClear, rss, サイクル 100〜600, n=6）: **+612.291 MB / 1000 サイクル**（残差σ 99.45 MB）

**ベース：walk（強制 GC なし）**

| ラベル | サイクル | 経過(s) | heapUsed (MB) | arrayBuffers (MB) | rss (MB) | 読込チャンク | モブ(生存) | 退避モブ | populated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cycle | 0 | 21 | 139.57 | 153.02 | 414.4 | 21 | 16 | — | 37 |
| cycle | 100 | 259 | 195.82 | 292.66 | 795.1 | 52 | 16 | — | 737 |
| cycle | 200 | 540 | 259.36 | 345.94 | 874.5 | 52 | 16 | — | 1437 |
| cycle | 300 | 776 | 231.85 | 300.70 | 969.1 | 52 | 43 | — | 2137 |
| cycle | 400 | 910 | 250.23 | 357.44 | 973.7 | 52 | 45 | — | 2837 |
| cycle | 500 | 1244 | 269.38 | 344.29 | 1011.0 | 52 | 45 | — | 3537 |

- 傾き（cycle, heapUsed, サイクル 100〜500, n=5）: **+137.990 MB / 1000 サイクル**（残差σ 21.97 MB）
- 傾き（cycle, arrayBuffers, サイクル 100〜500, n=5）: **+114.760 MB / 1000 サイクル**（残差σ 26.65 MB）
- 傾き（cycle, rss, サイクル 100〜500, n=5）: **+531.080 MB / 1000 サイクル**（残差σ 31.33 MB）

**ベース：pingpong（同じ地点の読み直しのみ。再生モード GEN=0、強制 GC あり）**

| ラベル | サイクル | 経過(s) | heapUsed (MB) | arrayBuffers (MB) | rss (MB) | 読込チャンク | モブ(生存) | 退避モブ | populated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cycle | 0 | 14 | 125.11 | 163.65 | 424.5 | 21 | 16 | — | 37 |
| baseline0 | 0 | 15 | 110.60 | 53.22 | 424.2 | 0 | 16 | — | 37 |
| cycle | 500 | 58 | 133.33 | 191.20 | 575.6 | 21 | 16 | — | 74 |
| cycle | 1000 | 87 | 133.37 | 191.20 | 577.2 | 21 | 16 | — | 74 |
| cycle | 1500 | 118 | 133.40 | 191.20 | 583.7 | 21 | 16 | — | 74 |
| cycle | 2000 | 148 | 133.45 | 191.20 | 580.8 | 21 | 16 | — | 74 |
| postClear | 2000 | 148 | 113.75 | 75.66 | 580.8 | 0 | 16 | — | 74 |
| cycle | 2500 | 176 | 114.60 | 97.51 | 580.1 | 21 | 16 | — | 74 |
| cycle | 3000 | 203 | 114.63 | 97.51 | 580.1 | 21 | 16 | — | 74 |
| cycle | 3500 | 231 | 114.65 | 97.51 | 580.2 | 21 | 16 | — | 74 |
| cycle | 4000 | 260 | 114.65 | 97.51 | 580.1 | 21 | 16 | — | 74 |
| postClear | 4000 | 261 | 113.86 | 75.66 | 580.1 | 0 | 16 | — | 74 |
| cycle | 4500 | 290 | 114.66 | 97.51 | 580.6 | 21 | 16 | — | 74 |
| cycle | 5000 | 320 | 114.66 | 97.51 | 580.7 | 21 | 16 | — | 74 |
| cycle | 5500 | 349 | 114.66 | 97.51 | 580.7 | 21 | 16 | — | 74 |
| cycle | 6000 | 377 | 114.66 | 97.51 | 580.8 | 21 | 16 | — | 74 |
| postClear | 6000 | 377 | 113.86 | 75.66 | 580.8 | 0 | 16 | — | 74 |
| cycle | 6500 | 407 | 114.66 | 97.51 | 580.9 | 21 | 16 | — | 74 |
| cycle | 7000 | 434 | 114.66 | 97.51 | 580.9 | 21 | 16 | — | 74 |
| cycle | 7500 | 463 | 114.67 | 97.51 | 580.9 | 21 | 16 | — | 74 |
| cycle | 8000 | 493 | 114.67 | 97.51 | 580.9 | 21 | 16 | — | 74 |
| postClear | 8000 | 493 | 113.87 | 75.66 | 580.9 | 0 | 16 | — | 74 |
| cycle | 8500 | 523 | 114.69 | 97.51 | 581.0 | 21 | 16 | — | 74 |
| cycle | 9000 | 552 | 114.69 | 97.51 | 581.0 | 21 | 16 | — | 74 |
| cycle | 9500 | 581 | 114.69 | 97.51 | 580.9 | 21 | 16 | — | 74 |
| cycle | 10000 | 610 | 114.69 | 97.51 | 581.0 | 21 | 16 | — | 74 |
| postClear | 10000 | 611 | 113.89 | 75.66 | 581.0 | 0 | 16 | — | 74 |
| afterClearChunks | 10000 | 611 | 113.89 | 75.66 | 581.0 | 0 | 16 | — | 74 |

- 傾き（cycle, heapUsed, サイクル 1000〜10000, n=19）: **-1.573 MB / 1000 サイクル**（残差σ 5.61 MB）
- 傾き（cycle, arrayBuffers, サイクル 1000〜10000, n=19）: **-7.890 MB / 1000 サイクル**（残差σ 27.98 MB）
- 傾き（cycle, rss, サイクル 1000〜10000, n=19）: **+0.099 MB / 1000 サイクル**（残差σ 1.11 MB）
- 傾き（postClear, heapUsed, サイクル 2000〜10000, n=5）: **+0.015 MB / 1000 サイクル**（残差σ 0.04 MB）
- 傾き（postClear, arrayBuffers, サイクル 2000〜10000, n=5）: **+0.000 MB / 1000 サイクル**（残差σ 0.00 MB）
- 傾き（postClear, rss, サイクル 2000〜10000, n=5）: **+0.059 MB / 1000 サイクル**（残差σ 0.35 MB）

（pingpong では同じ地点を読み直すだけなので、ベースでも増えません。増加は新しい地形を読み込む walk で起きています。）

**ベース：ブラウザ（ヘッドレス Chromium、実ワーカー 3 本、描画距離 4、walk、強制 GC あり）**

| サイクル | メインスレッド heap (MB) | ワーカー heap 合計 (MB)（各本） | レンダラ RSS (MB) | geometries | textures | 生存モブ | 退避モブ | populated | edits | inhabited |
|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 39.56 | 94.17（31.6 / 31.1 / 31.4） | 782.3 | 113 | 70 | 21 | — | 109 | 9 | 69 |
| 20 | 49.18 | 172.83（57.5 / 57.6 / 57.7） | 1182.1 | 79 | 108 | 28 | — | 2276 | 637 | 1449 |
| 40 | 57.50 | 201.78（67.6 / 66.5 / 67.7） | 1294.3 | 84 | 114 | 33 | — | 4446 | 1183 | 2829 |
| 60 | 60.79 | 238.49（79.3 / 79.6 / 79.6） | 1327.2 | 91 | 122 | 40 | — | 6616 | 1834 | 4209 |

（ベースのブラウザ計測は、他のソーク 3 本と並行して CPU が飽和していたため、60 サイクルで打ち切りました。ワーカー 1 本あたり 31.5 → 57.6 → 67.6 → 79.6 MB と、20 サイクルごとに +10 MB 前後ずつ増え続けています。geometries も 79 → 84 → 91 と増加。）

### 3.3 保持経路の全数棚卸し

#### 方法

1. **静的な全数抽出**：`scripts/heap/round2-tools/inventory.cjs` で src/ 全体（268 ファイル、メインスレッドと生成ワーカーの両方）の TypeScript AST を走査しました。次のものをすべて抽出しています。
   - モジュールレベルの Map/Set/WeakMap/配列/型付き配列/空オブジェクト
   - クラスフィールド（static を含む）
   - コンストラクタ内の `this.x = new Map()` など

   合計 **1,184 件** です。各件について、上限の有無（`size >= N` 判定、`boundedMapSet`、`WeightedLru`）と、解放の有無（`clear()`・再代入）を静的に判定しました。全件の一覧は `reports/memory-round2/inventory-classified.tsv` にあります。内訳は「上限あり＋解放あり 94」「上限あり＋解放なし 8」「上限なし＋解放あり 905」「上限なし＋解放なし 144」「WeakMap/WeakSet 33」です。
2. **実測での白黒**：「上限なし」または「解放なし」のものは、すべて次の 2 つの実測で判定しました。
   - **(a) センサス**：エンジンオブジェクトから深さ 4 で辿れる全コンテナ（約 700 個）のサイズを、ソークの各段階で比較
   - **(b) モジュール文脈スナップショット**：ヒープスナップショットの支配木からモジュールスコープ変数ごとの保持量を求め（約 3,000〜4,000 個）、段階間で比較

   判定結果は TSV の `measured` 列に記載しています。名前一致での自動突き合わせのため、同名の変数は代表値になります。
3. **増えたものの経路特定**：段階ごとのヒープスナップショットについて、支配木の保持サイズ（`retained.cjs`）を求めて差分を取り、さらに大きいコンテナの保持パス（`BIG=` モード）を出しました。

#### 棚卸し表（プレイの進行で増え得るもの。実測の結論つき）

「ベース実測」は walk ソーク（描画距離 2）の値です。「1 生成スレッドあたり」はワーカー各本とメインスレッドの Terrain それぞれに 1 組ずつあるものを指します。

| # | 保持（場所） | 種別 | 上限（ベース → 修正後） | 解放のタイミング | ベース実測 | 判定 → 対応 |
|---:|---|---|---|---|---|---|
| 1 | `NoiseAquifer.sharedLocations`（`deepslate/worldgen/Aquifer.ts:83`）乱数ごとの帯水層中心メモ | static WeakMap→Map | 400,000 件（満杯で全消去）→ **32,768 件 FIFO** | **なし**（Terrain 生存中は WeakMap のキーが生きている）→ `RandomState.clearCaches()` で空にする | postClear 100→600：ワーカー側 +19.7 MB、メイン側 +17.8 MB（合計 +37.5 MB／500 サイクル） | **保持経路①** 上限が作業集合の数十倍で、解放もない → 修正 |
| 2 | `RandomState.prelimCache`（`RandomState.ts:22`） | Map | 200,000 件（全消去）→ **32,768 件 FIFO** | **なし**（`clearCaches` が未実装で、`Terrain.clearCaches` の `?.()` 呼び出しは空振り）→ 実装 | +7.8 MB／500 サイクル（全アンロード後も 2 Terrain 分が残る） | **保持経路②** → 修正 |
| 3 | `MobManager.mobs` のうち未ロードチャンクにいる永続モブ（村人・ゴーレム・構造物モブなど） | 配列＋シーングラフ | **無上限**（凍結したまま保持）→ チャンクの実体ストレージへ退避 | **なし** → チャンクのアンロード時に保存形式へ、再ロード時に復元 | 16→57 体／900 サイクル。1 体あたり約 70 KB（Group、ジオメトリ、行列） | **保持経路③** → 修正 |
| 4 | `MobBehaviors.populated`（構造物モブ配置済みマーカー） | Set<string> | **無上限**（探索チャンクごとに 1 件）→ 実体のあったチャンクのみ | なし → 空チャンクの判定はロード中だけ保持（`populatedEmpty`、アンロードで破棄） | +700 件／100 サイクル（描画距離 4 のブラウザでは +108 件／サイクル） | **保持経路④** → 修正 |
| 5 | `Terrain._biomeChunks` / `_nonUniqueQuarts`（`terrain.ts`） | Map<number,Int16Array> | 4,096 FIFO → **2,048 FIFO**（作業集合 1,849 を上回る） | `clearCaches` | 3,000 チャンク目でようやく上限 4,096 に到達（1 件 4 KB） | 上限ありだが暖機が長すぎ、3,000 チャンクで横ばいにならない → 上限を作業集合に合わせる |
| 6 | `Terrain._mineshaftStarts` | Map<string,…> | 20,000（全消去）→ **4,096 FIFO** | `clearCaches` | +4,322 件／300 サイクル、全消去まで約 5,300 チャンク | 同上 |
| 7 | `structTags`（`struct/common.ts:64`、`struct/loot.ts:195`）宝箱のルートテーブルタグ | Map | **無上限**（メインスレッド）→ **4,096 FIFO** | ワーカーは毎チャンク clear。メインは `clearCaches` のみ | メイン：+178 件／300 サイクル | **保持経路⑤** 無上限 → 修正 |
| 8 | `Engine.edits` / `versions` / `editsByChunk` / `_chunkEditEpochs` / `_chunkBedEditEpochs` | Map | 無上限（ワールドの変更点） | セーブ対象。全アンロードでは消さない（ワールド状態） | Node ソーク：0 件（ティックなし）。ブラウザ：+30 件／サイクル（ランダムティック 108・35・13・13・8・8・5 件、流体などのシミュレーション 96 件、試練スポナーの状態遷移 7 件。`TRACE_EDITS` で発生元を特定） | **ワールド状態（セーブデータ）**。ランダムティックや流体が実際にブロックを書き換えた記録で、バニラなら領域ファイルに書かれる。消すとワールドの変化が失われるため残す（3.8 で実測コストを記載） |
| 9 | `Engine.chunkInhabitedTicks` | Map<string,number> | 無上限 | なし | ブラウザ：+69 件／サイクル（シミュレーション距離内のチャンク） | **ワールド状態**（バニラの InhabitedTime に相当するチャンク単位の値）。地域難易度に使われるため残す。セーブに含まれないのは既存仕様（本課題の範囲外） |
| 10 | `World121.hives` / `Engine.blockEntityData`（自然の巣） / `TrialSystem.spawners`・`vaults` / `eggs` / `snifferEggs` | Map | 無上限（ブロックエンティティの登録） | セーブ対象（`stash` / `save`） | +67 / +67 / +17 / +24 件／900 サイクル | **ワールド状態（セーブデータ）**。数 KB 程度 |
| 11 | `Terrain._baseChunkCache` | Map | `BASE_CHUNK_CACHE`（描画距離から 121〜512） | `clearCaches` | 42.5 MB（描画距離 4、225 件） | **設計された上限** → 残す（3.8） |
| 12 | `Terrain._decoLevels`（最大 5 段） | Map[] | `DECO_CACHE`（256〜1,024）×段数 | `clearCaches` | 41.8 MB | 設計された上限 |
| 13 | `Terrain._decoRecs` | Map | min(`DECO_CACHE`, 512) | `clearCaches` | 30.4 MB | 設計された上限 |
| 14 | `localCache`（`vanillaTemplatePlace.ts`、第1弾） | WeightedLru | 131,072 ブロック | `clearCaches` | 11.3 MB | 設計された上限 |
| 15 | `reusableOut` / `reusableWater`（mesher） | MeshBuf | 最大チャンクに合わせて伸びる（high-water） | 再利用 | 10.3 MB | 設計された上限（最大メッシュ 1 枚分） |
| 16 | その他の Terrain メモ：`_surfaceYCache` 16,384、`_owLvlCache`/`_netherLvlCache`/`_netherBdCache` 4,096、`_canPlaceCache` 1,024、`structCache` 1,024、`footprintCache` 512、`_jigsawCache` 512、`_endCityCache` 512、`_netherFossilCache` 4,096、`_spreadChunkCache`/`_structPickCache`（セットごとに 4,096）、`_decoSharedCache.deadFeats` 4,096、`_strongholdResolved`（要塞数 ≤128） | Map | 上限あり | `clearCaches` | 3,000 チャンク時点で合計 0.6 MB 未満 | 設計された上限 |
| 17 | DensityFunction の列キャッシュ `Interpolated._ccols` など | 配列 | 256 スロット | 再利用 | 固定位置で 12,000 ティック：+0.23 MB で頭打ち | 設計された上限 |
| 18 | モジュールのテンプレート・レイアウト系（`LAYOUTS`×6、`CITY_CACHE`、`MANSIONS`、`decodedGridCache`、`sparseVoxelCache`、`unpackedJigsawCache`、`cellCache`、`paletteCache` など） | Map | 件数上限あり／語彙（ブロック状態×回転、テンプレート数）で有限 | `clearCaches`（第1弾）または不要 | 100→600 サイクル：合計 +0.4 MB で頭打ち | 設計された上限／有限 |
| 19 | 描画資源のキャッシュ：`geoCache`（vanillaModelDefs）、`matCache`（entities3d / vanillaTextures）、`NetherBlockRigMeshes.mats`/`geos`、`VehicleManager.mats` | Map | モデル種・バリアント・タイル数で有限 | 共有資源のため解放しない | 種が出揃うまで増える（+113 KB / +78 KB / +13 件） | 有限の共有資源 |
| 20 | チャンクのメッシュ（`Engine.chunks`/`sideChunks`）、ジオメトリ、モブの焼き込みジオメトリ | Three.js | 描画距離 | `disposeChunk` で `geometry.dispose()`。モブは `'removed'` イベントで dispose | ブラウザ `renderer.info.memory.geometries` は横ばい（3.7） | 漏れなし |
| 21 | レッドストーン系の開番地ハッシュ（`CoordIntMap` など 12 種の型付き配列） | Int32Array | 同時に存在する件数の最大値で伸びる（high-water） | `reset` | 4,096 → 16,384 で頭打ち | 設計された上限 |
| 22 | `vanillaDecoration` の `ovPool` / `secPool` / `regBufPool` | 配列プール | 512 本 | 再利用 | +0.25 MB で頭打ち | 設計された上限 |
| 23 | イベントリスナ | — | — | add と remove が対になっている（App 7/7、engine 2/2、multitouch 5/5、Inventory 2/2、EffectsLab 2/2、Stations 1/1、controller 1/1）。mobs の 1 件は各モブの Group 上の `'removed'` で、Group と一緒に回収される | — | 漏れなし |
| 24 | ワーカー参照 | — | ワーカー数（端末で最大 2〜4） | 終了時に `terminate()`、全アンロード時に `{type:'release'}` | — | 漏れなし |

注：時間経過だけで増えるもの（チャンク移動なし）も確認しました。`test-save-load-soak.ts` の Part 2（固定位置で 12,000 ティック）は、GC なしで 154→280 MB に見えます。そこでコピー上で各サンプル前に強制 GC を入れて測ると、ベース 133.6→135.7 MB、修正後 134.5→136.6 MB でした。スナップショット差分で増えたのは、上の 17（列キャッシュ）・5（バイオーム）と V8 の JIT コードだけで、いずれも上限内です。

### 3.4 特定した保持パス（スナップショット差分の根拠）

ベースの walk ソーク（100 サイクルごとに全アンロード）で、postClear 100 と postClear 600 のスナップショットを比較しました（支配木の保持サイズ。`snapdiff`/`retained.cjs`）。

| 増分 | 保持パス（GC ルートからの最短経路） |
|---:|---|
| +19.7 MB | `…NoiseAquifer.sharedLocations`（WeakMap）`[XoroshiroPositionalRandom@worker → Map]`（ワーカー側 Terrain の帯水層乱数がキー） |
| +17.8 MB | `e.terrain._vanillaCtx.randomState.positionalRandoms → XoroshiroPositionalRandom → (WeakMap の値) Map`（メインスレッド側） |
| +7.8 MB | `e.terrain._vanillaCtx.randomState.prelimCache`（メイン＋ワーカーそれぞれ） |
| +0.34 MB | `e.mobs.beh.populated` |
| +0.8 MB | `e.scene.children → Group(モブ) → SkinnedMesh.geometry / matrixWorld …`（未ロードチャンクの永続モブ 16→45 体） |
| +0.36 MB | `LAYOUTS`（上限付き、頭打ち） |

修正後に同じ条件で取ったスナップショットでは、全アンロード後にも帯水層の Map が `randomState.surfaceSystem._topCtx.noiseChunk.aquifer.locationCache` から参照され続けていました（最後のノイズチャンクを MaterialSystem が保持しているため）。そこで、解放は「WeakMap から外す」のではなく **「Map を空にする」** 方式に変えています。

### 3.5 修正内容（一般則）

一般則は次の 3 つです。いずれも特定のケースをハードコードしていません。

**一般則 1：生成メモは純関数のメモであり、(i) 作業集合に見合う件数上限で古いものから追い出し（FIFO）、(ii) `Terrain.clearCaches()` で必ず空にする。** 上限は値を変えず、再計算の頻度だけを決めます。

- `Aquifer.ts`：`SHARED_LOCATION_CACHE = 32768`（FIFO）、`releaseShared(random)`（Map を空にする）。
- `RandomState.ts`：`PRELIM_CACHE = 32768`（FIFO）。`clearCaches()` を新設し、`prelimCache` を空にして、自分の位置乱数すべてについて `NoiseAquifer.releaseShared` を呼びます。`Terrain.clearCaches()` の既存呼び出し `randomState.clearCaches?.()` が、これで実際に働くようになります。
  - 上限値は実測から決めました（`scripts/heap/memo-caps.mts`）。直進する生成で増える件数は、帯水層中心が約 41 件／チャンク、prelim が約 51 列／チャンクでした。32,768 件あれば直近 640〜800 チャンク分を保持でき、最大の基底チャンクキャッシュ（512 件）を上回ります。
  - 当初は HANDOVER.md（2026-11-17）にある設計値 100,000 / 65,536 で修正しました。しかしこの値では、帯水層メモが上限に達するのが約 3,000 チャンク目でした（実測：3,000 チャンクで 100,000 件、16.1 MB）。そのため生成側が 3,000 チャンクまで横ばいにならず、作業集合に合わせた値に下げています。
- `terrain.ts`：`BIOME_CHUNK_CACHE = 2048`（4,096 から変更。最大描画距離 16 での装飾の作業集合 (2·16+11)² = 1,849 チャンクを上回る値）。`_mineshaftStarts` は 4,096 の FIFO（20,000 で全消去からの変更。最大描画距離で ±8 チャンク探索をまかなえる値）。
- `struct/common.ts`・`struct/loot.ts`：`structTags` への書き込みを `boundedMapSet(…, 4096)` に統一しました（取りこぼしたタグは、既存の仕組みどおり該当チャンクの再生成で求め直されます）。

**一般則 2：未ロードのチャンクに属する実体は、そのチャンクの実体ストレージ（保存形式）へ移し、チャンクが再ロードされたら復元する（バニラの EntityStorage と同じ扱い）。**

- `mobs.ts`：`offloaded: Map<"dim:cx,cz", MobSave[]>` を追加しました。
  - `offloadChunk(cx,cz)`：チャンク内のモブのうち、他から参照されていない自己完結したものを `saveLive([m])` で保存形式にしてから、シーンとリストから外します。
  - `restoreChunk(cx,cz)`：`appendSaves` で復元します（`load()` から全消去部分を切り出したもの）。
  - `save()` は生きているモブに加えて退避分も返すので、セーブには全モブが入ります。`clear()` で退避分も破棄します。
  - `update()` の非ティック分岐では、`isEntityLoaded` が偽のモブ（ワールド読み込み直後など）も退避します。
- 退避の対象外（そのまま生かしておくもの）：騎乗中・乗られている・リード（持つ側／持たれる側）・乗り物・襲撃隊・ドラゴン／ウィザー・死亡処理中・他のモブのプロパティから参照されているもの・ホストが追加データ（`/summon` の NBT など、`mobExtraData`）を持つもの。
- `engine.ts`：`disposeChunk`（再マウントでない場合）で `offloadChunk`、`mountChunk` で `restoreChunk` を呼びます。ホストには `canOffloadMob` を追加しました。
- 検証：`scripts/heap/offload-roundtrip.mts` で、27 体中 25 体を退避（リードでつながった 2 体は残留）しました。`save()` が返す 27 件は退避前の各モブの保存内容と完全一致し、復元後の 27 体の `saveOne` も完全一致します。

**一般則 3：再計算で同じ結果になる「処理済み」マーカーは永続化しない。** 再計算できない状態を守るマーカーだけを残します。

- `behaviors.ts`：構造物モブの配置チェックで「何も出さなかった」チャンクは、永続の `populated` ではなく `populatedEmpty` に記録し、チャンクのアンロード時（`forgetEmptyChunk`）に消します。再ロードされると同じ空の結果が再計算されるため、挙動は変わりません（ロード済みチャンクには必ずワーカーからの `structEnts` があり、メインスレッドでの再生成も起きません）。実体を出したチャンクのマーカーは従来どおり永続です。

`docs/world-generation.sha256` は、`src/world/terrain.ts` を変更したため HANDOVER の手順どおり再計算しました（変更されたのは terrain.ts の 1 行のみ）。

### 3.6 修正後のソーク（「完全に止まった」ことの証明）

#### (1) walk 5,000 サイクル（新しい地形の読み込みと破棄、強制 GC あり、1,000 サイクルごとに全アンロード）

| ラベル | サイクル | 経過(s) | heapUsed (MB) | arrayBuffers (MB) | rss (MB) | 読込チャンク | モブ(生存) | 退避モブ | populated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cycle | 0 | 17 | 124.57 | 133.35 | 411.4 | 21 | 16 | 0 | 3 |
| baseline0 | 0 | 17 | 109.69 | 31.41 | 411.0 | 0 | 15 | 1 | 3 |
| cycle | 250 | 1045 | 188.58 | 276.30 | 943.7 | 51 | 16 | 14 | 36 |
| cycle | 500 | 1437 | 192.31 | 266.75 | 927.0 | 51 | 16 | 29 | 65 |
| cycle | 750 | 1922 | 198.14 | 273.31 | 1042.7 | 51 | 16 | 31 | 99 |
| cycle | 1000 | 2309 | 199.09 | 275.36 | 1041.2 | 51 | 16 | 43 | 124 |
| postClear | 1000 | 2309 | 117.06 | 36.82 | 1032.1 | 0 | 15 | 44 | 124 |
| cycle | 1250 | 2855 | 194.48 | 268.83 | 1073.1 | 29 | 15 | 46 | 160 |
| cycle | 1500 | 3267 | 281.99 | 293.44 | 1071.8 | 29 | 15 | 48 | 184 |
| cycle | 1750 | 3736 | 227.72 | 280.91 | 1064.7 | 29 | 15 | 65 | 227 |
| cycle | 2000 | 4338 | 212.18 | 297.09 | 1061.8 | 29 | 15 | 82 | 280 |
| postClear | 2000 | 4338 | 119.41 | 49.75 | 1048.7 | 0 | 15 | 82 | 280 |
| cycle | 2250 | 4724 | 196.46 | 268.35 | 1059.0 | 29 | 15 | 104 | 303 |
| cycle | 2500 | 5183 | 261.60 | 284.72 | 1097.2 | 29 | 15 | 105 | 322 |
| cycle | 2750 | 5841 | 203.73 | 281.38 | 1065.8 | 29 | 15 | 123 | 362 |
| cycle | 3000 | 6337 | 347.66 | 283.80 | 1143.8 | 29 | 15 | 125 | 383 |
| postClear | 3000 | 6338 | 120.66 | 50.64 | 1047.4 | 0 | 15 | 125 | 383 |
| cycle | 3250 | 6867 | 197.16 | 290.67 | 1058.6 | 29 | 15 | 138 | 416 |
| cycle | 3500 | 7461 | 231.94 | 304.31 | 1067.6 | 29 | 15 | 142 | 430 |
| cycle | 3750 | 8097 | 231.49 | 278.21 | 1189.3 | 29 | 15 | 142 | 459 |
| cycle | 4000 | 8656 | 199.16 | 258.26 | 1157.2 | 29 | 15 | 175 | 485 |
| postClear | 4000 | 8656 | 121.01 | 51.70 | 1148.2 | 0 | 15 | 175 | 485 |
| cycle | 4250 | 9260 | 203.44 | 302.06 | 1157.5 | 29 | 15 | 205 | 525 |
| cycle | 4500 | 9916 | 199.80 | 271.09 | 1209.3 | 29 | 15 | 205 | 551 |
| cycle | 4750 | 10403 | 217.07 | 272.97 | 1218.8 | 29 | 15 | 206 | 573 |
| cycle | 5000 | 10798 | 213.79 | 263.57 | 1214.3 | 29 | 15 | 206 | 597 |
| postClear | 5000 | 10798 | 130.57 | 51.96 | 1205.0 | 0 | 15 | 206 | 597 |
| afterClearChunks | 5000 | 10798 | 130.52 | 51.96 | 1205.0 | 0 | 15 | 206 | 597 |

- 傾き（cycle, heapUsed, サイクル 1000〜5000, n=17）: **-3.448 MB / 1000 サイクル**（残差σ 40.98 MB）
- 傾き（cycle, arrayBuffers, サイクル 1000〜5000, n=17）: **-1.676 MB / 1000 サイクル**（残差σ 13.60 MB）
- 傾き（cycle, rss, サイクル 1000〜5000, n=17）: **+43.141 MB / 1000 サイクル**（残差σ 34.40 MB）
- 傾き（postClear, heapUsed, サイクル 1000〜5000, n=5）: **+2.862 MB / 1000 サイクル**（残差σ 2.89 MB）
- 傾き（postClear, arrayBuffers, サイクル 1000〜5000, n=5）: **+3.223 MB / 1000 サイクル**（残差σ 4.49 MB）
- 傾き（postClear, rss, サイクル 1000〜5000, n=5）: **+44.532 MB / 1000 サイクル**（残差σ 33.95 MB）

**読み方と内訳**

- 「cycle」行（読み込み中）は 188〜348 MB の範囲で上下します。山は 1,500（282 MB）、2,500（262 MB）、3,000（348 MB）サイクルにあり、どれも次のサンプルで 200 MB 前後に戻ります。1,000〜5,000 サイクルの傾きは −3.4 MB／1000 サイクル（残差 σ 41 MB）で、上昇傾向はありません。
  - 上下の原因は、件数上限に達したメインスレッド Terrain の装飾キャッシュ（5 段×256）と基底チャンクキャッシュ（121）の 1 件あたりの大きさが、通過する地形（構造物、深い暗闇、海底など）によって変わることです。
  - 1,500 サイクル付近の山（282 MB）は、途中ビルドでの同じ経路（`P1old`）でも 305 MB として現れ、1,750 サイクルで戻ります。地形が決まっているので再現します。
  - ベースは 300〜900 サイクルで +77 MB／1000 サイクルの単調増加でした。
- 「postClear」行（全アンロード＋強制 GC 後）：117.06 → 119.41 → 120.66 → 121.01 → 130.57 MB。区間ごとの内訳は次のとおりです。
  - **1,000→2,000（+2.35 MB / arrayBuffers +12.9 MB）**：スナップショット差分（`F9-walk-snap-2000`）で特定しました。
    - メッシュ生成の再利用バッファ `MeshBuf` が最大チャンクに合わせて 4.2 → 16.9 MB に伸びた（high-water、設計上限）。
    - サンゴ判定予約 +0.68 MB（後述）。
    - 構造物レイアウトのキャッシュ（件数上限あり）+0.6 MB。
    - JIT コード +0.84 MB。
    - 退避モブ +0.14 MB。
  - **2,000→3,000（+1.25 MB）、3,000→4,000（+0.35 MB）**：増分が縮小しています。中身はワールド状態（実体を出したチャンクのマーカー +100 件前後／1,000 サイクル、退避モブ +40〜50 体、巣の登録 +10〜25 件）と JIT です。
  - **4,000→5,000（+9.56 MB）**：同じ区間だけを再生した `START=4000` のソーク（`F10-walk-4000to5000`）で再現しました（postClear 117.53 → 126.68 MB、+9.15 MB）。センサスで特定した中身は **`Farming.coralDecayTimers` の 83 → 29,560 件**です。この区間は暖かい海のサンゴ礁を通ります。チャンクの走査はサンゴごとに 60〜100 ティック後の判定予約を入れ、ゲームループの `Farming.tick` がそれを消化します。しかし、このソークはワールドをティックしないため予約が残り続けます。
  - **確認**：同じ区間を、全アンロード後の計測前に `Farming.tick` を 120 回（ゲーム内 6 秒）実行してから測り直しました（`FARM_TICKS=120`、`F11-walk-4000to5000-farmticks`）。結果は postClear 4,500 → 5,000 が **116.32 → 117.16 MB（+0.84 MB）**、`coralDecayTimers` は **0 件**（ティックなしの同じ区間では 117.53 → 126.68 MB、29,560 件） です。つまり、ゲームループを動かせばこの表は空になり、+9 MB は Node ソーク特有の見かけの増加です。
- **RSS**：1,000〜5,000 サイクルの回帰は +43 MB／1000 サイクルです。ただし増え方は階段状で、heapUsed の山（3,000 サイクルの 348 MB など）に合わせて V8 がヒープ領域を広げ、その後 OS に返さないことによる high-water です。heapUsed と arrayBuffers は横ばいなので、JS からの保持ではありません。同じ量の生成を繰り返しても RSS が増えないことは 3.8 で示しました（736.2 → 735.8 MB）。ブラウザのレンダラ RSS も 1,090〜1,250 MB の範囲で上下し、タイトルに戻ると開始時以下（667.8 MB）まで下がっています（3.7）。
- サンゴ判定予約の分を除いた postClear（1,000〜4,000）は 117.06 → 121.01 MB で、増分は +2.35（MeshBuf の high-water を含む）→ +1.25 → +0.35 MB と縮小しています。
- 以上から、**全アンロード後に残るのは、一度きりの暖機（JIT、プール、最大メッシュ分のバッファ、モデル・材質・レイアウトのキャッシュ）と、ワールド状態（3.8 (2)）だけ**です。ベースのように 100 サイクルごとに +10 MB ずつ積み上がる経路は残っていません。
- 観察（メモリの課題の範囲外、未検証）：このサンゴ礁では、走査の時点で 29,560 個のサンゴが「濡れていない」と判定されていました。実プレイでも生成されたサンゴが乾いていると判定されると、予約時刻に死んだサンゴへ置き換わる可能性があります。本課題では記録のみにとどめます。

#### (2) pingpong 10,000 サイクル（全チャンクの破棄と読み直しのみ。再生モード、強制 GC あり、2,000 サイクルごとに全アンロード）

| ラベル | サイクル | 経過(s) | heapUsed (MB) | arrayBuffers (MB) | rss (MB) | 読込チャンク | モブ(生存) | 退避モブ | populated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cycle | 0 | 17 | 124.39 | 155.20 | 421.3 | 21 | 16 | 0 | 3 |
| baseline0 | 0 | 17 | 109.51 | 53.26 | 421.0 | 0 | 15 | 1 | 3 |
| cycle | 500 | 116 | 135.43 | 193.01 | 572.2 | 21 | 16 | 0 | 3 |
| cycle | 1000 | 193 | 135.40 | 193.01 | 566.9 | 21 | 16 | 0 | 3 |
| cycle | 1500 | 271 | 135.49 | 193.01 | 573.5 | 21 | 16 | 0 | 3 |
| cycle | 2000 | 348 | 135.54 | 193.01 | 578.4 | 21 | 16 | 0 | 3 |
| postClear | 2000 | 349 | 111.25 | 72.31 | 577.3 | 0 | 15 | 1 | 3 |
| cycle | 2500 | 446 | 127.13 | 166.10 | 587.0 | 21 | 16 | 0 | 3 |
| cycle | 3000 | 537 | 127.11 | 166.10 | 586.7 | 21 | 16 | 0 | 3 |
| cycle | 3500 | 610 | 127.14 | 166.10 | 586.7 | 21 | 16 | 0 | 3 |
| cycle | 4000 | 681 | 127.14 | 166.10 | 586.9 | 21 | 16 | 0 | 3 |
| postClear | 4000 | 681 | 111.56 | 75.69 | 586.5 | 0 | 15 | 1 | 3 |
| cycle | 4500 | 768 | 122.01 | 137.91 | 592.5 | 21 | 16 | 0 | 3 |
| cycle | 5000 | 826 | 122.00 | 137.91 | 592.5 | 21 | 16 | 0 | 3 |
| cycle | 5500 | 873 | 122.00 | 137.91 | 592.6 | 21 | 16 | 0 | 3 |
| cycle | 6000 | 917 | 122.00 | 137.91 | 592.6 | 21 | 16 | 0 | 3 |
| postClear | 6000 | 917 | 111.51 | 75.69 | 592.2 | 0 | 15 | 1 | 3 |
| cycle | 6500 | 976 | 122.05 | 137.91 | 589.6 | 21 | 16 | 0 | 3 |
| cycle | 7000 | 1029 | 122.04 | 137.91 | 589.6 | 21 | 16 | 0 | 3 |
| cycle | 7500 | 1084 | 122.06 | 137.91 | 589.6 | 21 | 16 | 0 | 3 |
| cycle | 8000 | 1128 | 122.06 | 137.91 | 589.6 | 21 | 16 | 0 | 3 |
| postClear | 8000 | 1128 | 111.56 | 75.69 | 589.2 | 0 | 15 | 1 | 3 |
| cycle | 8500 | 1171 | 122.08 | 137.91 | 588.7 | 21 | 16 | 0 | 3 |
| cycle | 9000 | 1210 | 122.07 | 137.91 | 588.4 | 21 | 16 | 0 | 3 |
| cycle | 9500 | 1253 | 122.07 | 137.91 | 588.3 | 21 | 16 | 0 | 3 |
| cycle | 10000 | 1305 | 122.07 | 137.91 | 588.4 | 21 | 16 | 0 | 3 |
| postClear | 10000 | 1305 | 111.57 | 75.69 | 588.0 | 0 | 15 | 1 | 3 |
| afterClearChunks | 10000 | 1305 | 111.57 | 75.69 | 588.0 | 0 | 15 | 1 | 3 |

- 傾き（cycle, heapUsed, サイクル 1000〜10000, n=19）: **-1.448 MB / 1000 サイクル**（残差σ 3.00 MB）
- 傾き（cycle, arrayBuffers, サイクル 1000〜10000, n=19）: **-6.420 MB / 1000 サイクル**（残差σ 11.74 MB）
- 傾き（cycle, rss, サイクル 1000〜10000, n=19）: **+1.474 MB / 1000 サイクル**（残差σ 5.47 MB）
- 傾き（postClear, heapUsed, サイクル 2000〜10000, n=5）: **+0.032 MB / 1000 サイクル**（残差σ 0.11 MB）
- 傾き（postClear, arrayBuffers, サイクル 2000〜10000, n=5）: **+0.338 MB / 1000 サイクル**（残差σ 1.23 MB）
- 傾き（postClear, rss, サイクル 2000〜10000, n=5）: **+1.202 MB / 1000 サイクル**（残差σ 4.79 MB）

（全アンロード直後の区間で「読み込み中」の値が 135.5 → 127.1 → 122.0 MB と下がっていくのは、最初の 1 回だけ実際に生成したメインスレッド Terrain のキャッシュが、全アンロードで解放されて再生モードでは埋め直されないためです。各区間の中では ±0.05 MB で横ばいです。）

#### (3) walk（強制 GC なし）

| ラベル | サイクル | 経過(s) | heapUsed (MB) | arrayBuffers (MB) | rss (MB) | 読込チャンク | モブ(生存) | 退避モブ | populated |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cycle | 0 | 15 | 138.61 | 144.50 | 387.5 | 21 | 16 | 0 | 3 |
| cycle | 100 | 157 | 186.56 | 272.92 | 763.5 | 52 | 16 | 0 | 11 |
| cycle | 200 | 350 | 221.26 | 324.80 | 832.8 | 52 | 16 | 0 | 22 |
| cycle | 300 | 513 | 200.48 | 278.30 | 959.8 | 52 | 29 | 14 | 39 |
| cycle | 400 | 631 | 220.24 | 338.86 | 961.9 | 52 | 16 | 29 | 58 |
| cycle | 500 | 757 | 210.43 | 314.65 | 957.1 | 52 | 16 | 29 | 65 |
| cycle | 600 | 909 | 237.70 | 318.80 | 960.3 | 52 | 16 | 29 | 75 |
| afterClearChunks | 600 | 909 | 237.84 | 318.80 | 960.3 | 0 | 15 | 30 | 75 |

- 傾き（cycle, heapUsed, サイクル 200〜600, n=5）: **+42.830 MB / 1000 サイクル**（残差σ 13.96 MB）
- 傾き（cycle, arrayBuffers, サイクル 200〜600, n=5）: **+24.350 MB / 1000 サイクル**（残差σ 25.61 MB）
- 傾き（cycle, rss, サイクル 200〜600, n=5）: **+252.170 MB / 1000 サイクル**（残差σ 46.70 MB）

（GC を強制しない heapUsed には未回収のごみが含まれ、GC のタイミング次第で ±15 MB ほど揺れます（残差 σ 14 MB）。そのため、この表の傾きは保持の指標になりません。保持の判定には強制 GC ありの (1)(2)(4) を使っています。GC なしで比べやすいのは RSS です。修正後は 300〜600 サイクルで 957〜962 MB と横ばいでした。ベース（3.2）は同じ区間で 969 → 1,011 MB と上昇を続けていました。）

#### (4) 全アンロード＋強制 GC 後の戻り（ベースライン比）

| ソーク | 時点 | heapUsed (MB) | 開始時比 | arrayBuffers (MB) | 開始時比 |
|---|---|---:|---:|---:|---:|
| walk 5,000（修正後） | baseline0 0 | 109.69 | +0.0% | 31.41 | +0.00 MB |
| walk 5,000（修正後） | postClear 1000 | 117.06 | +6.7% | 36.82 | +5.41 MB |
| walk 5,000（修正後） | postClear 2000 | 119.41 | +8.9% | 49.75 | +18.34 MB |
| walk 5,000（修正後） | postClear 3000 | 120.66 | +10.0% | 50.64 | +19.23 MB |
| walk 5,000（修正後） | postClear 4000 | 121.01 | +10.3% | 51.70 | +20.29 MB |
| walk 5,000（修正後） | postClear 5000 | 130.57 | +19.0% | 51.96 | +20.55 MB |
| pingpong 10,000（修正後） | baseline0 0 | 109.51 | +0.0% | 53.26 | +0.00 MB |
| pingpong 10,000（修正後） | postClear 2000 | 111.25 | +1.6% | 72.31 | +19.05 MB |
| pingpong 10,000（修正後） | postClear 4000 | 111.56 | +1.9% | 75.69 | +22.43 MB |
| pingpong 10,000（修正後） | postClear 6000 | 111.51 | +1.8% | 75.69 | +22.43 MB |
| pingpong 10,000（修正後） | postClear 8000 | 111.56 | +1.9% | 75.69 | +22.43 MB |
| pingpong 10,000（修正後） | postClear 10000 | 111.57 | +1.9% | 75.69 | +22.43 MB |
| walk（ベース、100 サイクルごと） | postClear 100 | 126.12 | （100 サイクル時点 126.12 比 +0.0%） | 34.21 | |
| walk（ベース、100 サイクルごと） | postClear 200 | 141.55 | （100 サイクル時点 126.12 比 +12.2%） | 34.81 | |
| walk（ベース、100 サイクルごと） | postClear 300 | 151.39 | （100 サイクル時点 126.12 比 +20.0%） | 36.61 | |
| walk（ベース、100 サイクルごと） | postClear 400 | 163.97 | （100 サイクル時点 126.12 比 +30.0%） | 36.64 | |
| walk（ベース、100 サイクルごと） | postClear 500 | 173.37 | （100 サイクル時点 126.12 比 +37.5%） | 36.63 | |
| walk（ベース、100 サイクルごと） | postClear 600 | 175.75 | （100 サイクル時点 126.12 比 +39.4%） | 36.66 | |
| 生成 3,000（修正後） | start → clearCaches → Terrain 破棄 → 再生成 3,000 → 再解放 | 62.59 → 84.02 → 82.14 → 125.99 → 83.19 | 1 回目解放比 +1.3% | 31.28 → 39.75 | |

- **開始時（baseline0）**は、最初の読み込み直後にいったん全アンロードした「冷えた」状態です。walk の 1,000 サイクル目までに増える +7 MB 前後は、スナップショット差分（baseline0 → postClear 500。帯水層・prelim の上限が 100,000 / 65,536 だった途中ビルドで取得した `P6-walk-snap-1000`。上限値の違いは解放後の値に影響しません）で内訳を確認しました。JIT コード +4.15 MB、上限 512 本のプール（`ovPool` / `secPool` / `dirtyPosPool` / `regBufPool`）、DensityFunction の列キャッシュ（256 スロット）、モデル・材質キャッシュ（種類数で有限）、静的な表で、いずれも探索量に比例しない一度きりの暖機です。
- 暖機後（postClear 1,000 以降）の差は 3.6 (1) の内訳のとおりで、一度きりの high-water（最大メッシュ分のバッファ）、ワールド状態、ティックしないソーク特有のサンゴ判定予約に分解できます。ゲームループどおりにティックした再測定では、4,500 → 5,000 サイクルで +0.84 MB でした（ワールド状態と JIT）。
- walk の postClear 1,000 → 2,000 で arrayBuffers が +12.9 MB 段上がりした原因は、スナップショット差分（`F9-walk-snap-2000`、postClear 1,000 と 2,000 の比較）で特定しました。メッシュ生成の再利用バッファ `reusableOut`（`MeshBuf`）が、1,500 サイクル付近の非常に重いチャンクに合わせて 4.2 → 16.9 MB に伸びたもので、最大チャンク 1 枚分という設計された上限（high-water）です。同じ区間の heapUsed の増加 +2.35 MB の内訳は次のとおりです。
  - `Farming.coralDecayTimers` +0.68 MB（後述）
  - `LAYOUTS` / `layouts`（構造物レイアウト、件数上限あり）+0.6 MB
  - JIT コード +0.84 MB
  - `mobs.offloaded` +0.14 MB（ワールド状態）
  - プール（上限 512 本）
- `Farming.coralDecayTimers`：チャンクの走査で「濡れていない」と判定されたサンゴに、60〜100 ティック後の判定予約を入れる表です。`Farming.tick` が予約時刻に必ず消化・削除するため、実プレイでは直近 100 ティック分しか残りません。実測：予約 5,000 件 → 120 ティック後に 0 件（`scripts/heap/coral-timer-drain.mts`）。Node のソークはワールドをティックしないため、表に残り続けます（計測環境による見かけの増加）。
- ベースでは、全アンロード後の値が 100 サイクルごとに +9.4〜+15.4 MB ずつ上がり続けていました。

#### (5) 生成側 3,000 チャンク（ワーカー 1 本相当、描画距離 4 のキャッシュサイズ、強制 GC あり）

**修正後（最終コード）**

| 段階 | 生成チャンク数 | heapUsed (MB) | arrayBuffers (MB) | rss (MB) |
|---|---:|---:|---:|---:|
| start | 0 | 62.73 | 19.01 | 169.5 |
| gen | 250 | 100.90 | 115.43 | 356.0 |
| gen | 500 | 108.57 | 139.25 | 449.5 |
| gen | 750 | 116.31 | 142.10 | 551.2 |
| gen | 1000 | 121.77 | 142.23 | 573.8 |
| gen | 1250 | 124.34 | 149.70 | 588.4 |
| gen | 1500 | 124.46 | 145.40 | 599.4 |
| gen | 1750 | 126.66 | 157.56 | 607.4 |
| gen | 2000 | 126.43 | 163.63 | 842.0 |
| gen | 2250 | 124.73 | 148.81 | 839.8 |
| gen | 2500 | 125.58 | 142.59 | 848.5 |
| gen | 2750 | 126.56 | 144.87 | 848.8 |
| gen | 3000 | 125.83 | 144.66 | 856.6 |
| done | 3000 | 125.91 | 144.66 | 851.9 |
| clearCaches | 3000 | 84.09 | 34.64 | 847.9 |
| terrainDropped | 3000 | 82.21 | 31.30 | 847.6 |

- 傾き（1250〜3000 チャンク、n=8）：heapUsed **+0.76**、arrayBuffers **-4.65**、rss **+183.15** MB / 1000 チャンク
- 傾き（1500〜3000 チャンク、n=7）：heapUsed **+0.44**、arrayBuffers **-6.95**、rss **+180.17** MB / 1000 チャンク
- 傾き（2000〜3000 チャンク、n=5）：heapUsed **+0.25**、arrayBuffers **-16.75**、rss **+15.30** MB / 1000 チャンク

**ベース（同条件）**

| 段階 | 生成チャンク数 | heapUsed (MB) | arrayBuffers (MB) | rss (MB) |
|---|---:|---:|---:|---:|
| start | 0 | 62.76 | 18.99 | 171.5 |
| gen | 250 | 100.96 | 115.41 | 356.5 |
| gen | 500 | 108.60 | 139.23 | 449.6 |
| gen | 750 | 116.46 | 142.08 | 545.8 |
| gen | 1000 | 122.26 | 142.30 | 629.6 |
| gen | 1250 | 126.31 | 151.97 | 629.9 |
| gen | 1500 | 129.41 | 149.82 | 640.5 |
| gen | 1750 | 134.91 | 164.44 | 654.2 |
| gen | 2000 | 136.41 | 172.11 | 858.6 |
| gen | 2250 | 135.88 | 157.29 | 858.5 |
| gen | 2500 | 137.54 | 151.07 | 865.1 |
| gen | 2750 | 139.48 | 153.35 | 871.9 |
| gen | 3000 | 139.59 | 153.13 | 870.0 |
| done | 3000 | 139.57 | 153.13 | 872.0 |
| clearCaches | 3000 | 102.75 | 34.61 | 860.4 |
| terrainDropped | 3000 | 82.22 | 31.28 | 853.2 |

- 傾き（1250〜3000 チャンク、n=8）：heapUsed **+7.17**、arrayBuffers **-1.39**、rss **+165.26** MB / 1000 チャンク
- 傾き（1500〜3000 チャンク、n=7）：heapUsed **+5.83**、arrayBuffers **-4.76**、rss **+161.51** MB / 1000 チャンク
- 傾き（2000〜3000 チャンク、n=5）：heapUsed **+3.98**、arrayBuffers **-16.76**、rss **+14.50** MB / 1000 チャンク

- 修正後は 1,250 チャンク以降の heapUsed が 124.3〜126.7 MB の範囲に収まり、傾きは +0.4〜0.8 MB／1000 チャンクです（ベースは +5.8〜7.2）。この残りの揺れは、件数が上限に達した `_decoRecs` / `_jigsawCache` の中身の大きさが地形で変わる分です（3.8）。
- arrayBuffers は上下するだけで、上昇傾向はありません。
- RSS は 2,000 チャンク付近でアロケータが一段伸び、その後は横ばいです（2,000〜3,000 の傾き +15 MB／1000）。解放後に新しい Terrain で 3,000 チャンクを再生成しても RSS は 736.2 → 735.8 MB で、増えていません（`REGEN=3000`、`reports/memory-round2/fix/F7-gen-3000-regen.jsonl`）。

### 3.7 ブラウザ実測（ヘッドレス Chromium、実ワーカー 3 本、描画距離 4、walk、強制 GC あり）

**修正後（最終ビルド）**

| サイクル | メインスレッド heap (MB) | ワーカー heap 合計 (MB)（各本） | レンダラ RSS (MB) | geometries | textures | 生存モブ | 退避モブ | populated | edits | inhabited |
|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 39.27 | 93.66（31.7 / 31.5 / 30.4） | 774.8 | 109 | 63 | 18 | 0 | 0 | 12 | 69 |
| 10 | 47.77 | 141.09（47.1 / 46.5 / 47.5） | 1139.7 | 65 | 84 | 14 | 4 | 15 | 513 | 759 |
| 20 | 50.44 | 140.31（46.8 / 46.7 / 46.7） | 1089.6 | 65 | 103 | 14 | 13 | 33 | 812 | 1449 |
| 30 | 51.60 | 149.13（50.1 / 50.9 / 48.1） | 1163 | 65 | 107 | 14 | 17 | 50 | 1241 | 2139 |
| 40 | 56.11 | 155.85（52.1 / 52.0 / 51.8） | 1160.9 | 65 | 112 | 14 | 20 | 72 | 1524 | 2829 |
| 50 | 58.30 | 151.47（51.0 / 50.2 / 50.2） | 1223.6 | 65 | 116 | 14 | 23 | 79 | 2033 | 3519 |
| 60 | 57.83 | 148.23（49.6 / 49.3 / 49.3） | 1149.7 | 65 | 120 | 14 | 27 | 99 | 2302 | 4209 |
| 70 | 59.23 | 153.65（51.0 / 52.2 / 50.5） | 1117 | 65 | 124 | 14 | 30 | 113 | 2971 | 4899 |
| 80 | 63.01 | 158.08（53.2 / 53.2 / 51.7） | 1156.7 | 65 | 124 | 14 | 30 | 134 | 6510 | 5589 |
| 90 | 64.38 | 150.81（49.8 / 50.7 / 50.3） | 1109.5 | 65 | 124 | 14 | 30 | 149 | 6819 | 6279 |
| 100 | 67.48 | 218.64（73.3 / 72.7 / 72.6） | 1253.3 | 65 | 126 | 14 | 32 | 176 | 7308 | 6969 |

- タイトルへ戻った後（全チャンク破棄、2242.592 s 経過）：メイン 48.35 MB、ワーカー [23.56, 28.25, 22.12] MB、レンダラ RSS 667.8 MB、エラー 0 件

**参考：修正版の途中ビルド（帯水層・prelim の上限 100,000 / 65,536 だった版）、120 サイクル**

| サイクル | メインスレッド heap (MB) | ワーカー heap 合計 (MB)（各本） | レンダラ RSS (MB) | geometries | textures | 生存モブ | 退避モブ | populated | edits | inhabited |
|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 38.98 | 95.36（31.8 / 31.3 / 32.3） | 782.3 | 113 | 68 | 19 | 0 | 0 | 15 | 69 |
| 10 | 48.56 | 147.25（48.8 / 49.4 / 49.0） | 1094.3 | 67 | 86 | 14 | 4 | 15 | 486 | 759 |
| 20 | 49.22 | 158.94（53.4 / 52.6 / 53.0） | 1135.5 | 67 | 106 | 14 | 15 | 33 | 789 | 1449 |
| 30 | 51.15 | 173.02（58.2 / 57.8 / 57.0） | 1199 | 67 | 110 | 14 | 19 | 50 | 1153 | 2139 |
| 40 | 55.74 | 180.93（60.1 / 60.4 / 60.4） | 1169.4 | 67 | 114 | 14 | 22 | 72 | 1405 | 2829 |
| 50 | 57.81 | 175.11（58.4 / 58.4 / 58.3） | 1243.1 | 67 | 118 | 14 | 25 | 79 | 1873 | 3519 |
| 60 | 57.97 | 171.84（57.2 / 57.2 / 57.5） | 1183.2 | 67 | 122 | 14 | 29 | 99 | 2090 | 4209 |
| 70 | 58.40 | 177.86（59.2 / 58.6 / 60.1） | 1136.4 | 67 | 126 | 14 | 32 | 113 | 2762 | 4899 |
| 80 | 64.39 | 181.24（60.9 / 61.0 / 59.4） | 1211 | 67 | 126 | 14 | 32 | 134 | 6409 | 5589 |
| 90 | 65.49 | 177.25（59.5 / 58.7 / 59.1） | 1129.5 | 67 | 126 | 14 | 32 | 149 | 6744 | 6279 |
| 100 | 66.00 | 238.18（80.3 / 79.0 / 78.9） | 1279.1 | 67 | 128 | 14 | 34 | 177 | 7241 | 6969 |
| 110 | 69.17 | 207.40（68.8 / 70.2 / 68.4） | 1260.5 | 67 | 131 | 14 | 34 | 200 | 7617 | 7659 |
| 120 | 74.10 | 190.83（64.1 / 63.2 / 63.5） | 1332.8 | 83 | 155 | 30 | 34 | 233 | 8074 | 8349 |

- タイトルへ戻った後（全チャンク破棄、3119.284 s 経過）：メイン 50.04 MB、ワーカー [21.19, 21.2, 22.19] MB、レンダラ RSS 665.6 MB、エラー 0 件

**ベース**（3.2 の再掲）：ワーカー 1 本あたり 31.5 → 57.6 → 67.6 → 79.6 MB（0 / 20 / 40 / 60 サイクル）、geometries 113 → 79 → 84 → 91。

- **ワーカー**：修正後は 1 本あたり 47〜53 MB で頭打ちです（10〜90 サイクル）。100 サイクル目で一時的に 73 MB になりますが、これは装飾の重い地域を通過したことによる件数上限内の変動です。同じ経路を通る途中ビルドでも 100 サイクル目に 80 MB、110・120 サイクル目には 69 → 64 MB に戻っています。ベースは 60 サイクルの時点ですでに 79.6 MB で、増え続けていました。
- **Three.js 資源**：`renderer.info.memory.geometries` は 65 で一定（チャンクのメッシュ・モブのジオメトリとも dispose されている）。textures は初めて出会うモブの種類・バリアントごとに作られ、70 サイクル以降は 124〜126 で頭打ちです（ベースも同じ増え方）。
- **メインスレッド**：47.8 → 67.5 MB の増加の主な内訳は、ワールド状態（edits 7,308 件、chunkInhabitedTicks 6,969 件など。3.8 (2)）と、メインスレッド側 Terrain の設計上限です。タイトルに戻る（全チャンク破棄）と、メイン 48.35 MB、ワーカー 23.6 / 28.3 / 22.1 MB（開始時 31.7 / 31.5 / 30.4 を下回る）、レンダラ RSS 667.8 MB（開始時 774.8）まで下がります。エラーは 0 件です。

### 3.8 残した保持（上限値の実測）

#### (1) 件数上限のある設計キャッシュ（1 生成スレッドあたり）

`scripts/heap/memo-caps.mts` で直進生成を 4,500 チャンク行い、各メモが上限に達したことを件数で確認しました。そのうえで、最後にメモを 1 つずつ空にし、GC で解放された量を「上限時のサイズ」としています。描画距離 4 のキャッシュサイズ（`workerCacheSizes(4)`：base 225、deco 361）、最終コードでの値です。

| メモ | 件数上限 | 上限に達した時点 | 上限時のサイズ（実測） |
|---|---|---|---:|
| 帯水層の中心 `sharedLocations` | 32,768 | 1,000 チャンク | 4.73 MB |
| `prelimCache` | 32,768 | 1,000 チャンク | 2.25 MB |
| `_biomeChunks` + `_nonUniqueQuarts` | 2,048 | 1,000 チャンク | 9.43 MB |
| `_mineshaftStarts` | 4,096 | 1,000 チャンク | 0.90 MB |
| `_baseChunkCache` | 225（`BASE_CHUNK_CACHE`、描画距離から 121〜512） | 500 チャンク | 42.71 MB |
| `_decoRecs` | 361（min(`DECO_CACHE`, 512)） | 500 チャンク | 43.76 MB |
| `_decoLevels`（5 段） | 361×5（`DECO_CACHE`） | 1,500 チャンク | 64.82 MB |
| `localCache`（第1弾） | 131,072 ブロック | — | 11.50 MB |
| mesher の再利用バッファ | 最大チャンク 1 枚分 | — | 10.3 MB |
| その他の Terrain メモ（表の 16） | 各上限 | — | 合計 < 0.7 MB |

- 合計すると、**1 生成スレッドあたり約 190 MB（描画距離 4）** が設計された上限です。base / deco は描画距離に比例して 121〜512 / 256〜1,024 件まで変わります（`src/game/performance.ts` の `workerCacheSizes`）。ブラウザではワーカー各本とメインスレッドの Terrain が、それぞれこの上限を持ちます。
- 生成ソーク（3.6 (5)）とブラウザ（3.7）のワーカーヒープが頭打ちになる値は、この上限と整合しています。
- 修正前は、帯水層中心（最大 400,000 件 ≒ 50〜65 MB）と prelim（200,000 件 ≒ 14 MB）が上限に達するまで約 10,000 チャンクかかり、しかも解放されませんでした。それが「止まらない増加」に見えていた主因です。
- `_decoRecs` と `_jigsawCache` は件数が上限で固定された後も、1 件あたりの大きさが地形によって変わるため、保持量は上限付近で上下します（実測：3,000→6,000 チャンクの間で ±6 MB の幅）。
- 一度だけ構築される静的な表（バイオーム源の R 木 4.4 MB、レジストリ、DensityFunction の構築物、JIT コード）は、全解放後も残ります。生成ソークの「解放後に新しい Terrain で 3,000 チャンク再生成」（`REGEN=3000`）で確かめたところ、ヒープは 82.14 → 83.19 MB、RSS は 736.2 → 735.8 MB で、増えていません。つまり積み上がらない、一度きりの保持です。

#### (2) ワールド状態（セーブ対象）：探索した範囲・プレイした量に比例する

これらはワールドの変化を記録したデータです。バニラであれば領域ファイル（ディスク）に書かれます。このゲームにはチャンク単位のディスク保存がないため、メモリ上とセーブデータに保持されます。消すとプレイヤーに見える変化（ブロックの変更、村人、ミツバチの数など）が失われるため、上限は設けていません。量の実測は次のとおりです。

| 項目 | 増え方（実測） | 1 件あたり | 比較 |
|---|---|---:|---|
| `edits`（+ `versions`、`editsByChunk`、編集エポック） | ブラウザ（描画距離 4、毎サイクル 2 チャンク分テレポート）で約 30〜80 件／サイクル。ランダムティック、流体、試練スポナーによる実際のブロック変更 | 約 150 B | 修正前後で同じ（課題A の対象外。ワールドの変化） |
| `chunkInhabitedTicks` | +69 件／サイクル（ブラウザ） | 約 80 B | 同上 |
| `populated`（実体を出したチャンクのみ） | walk：+124 件／1,000 サイクル | 約 80 B | ベース：+7,000 件／1,000 サイクル（空チャンクも記録していた） |
| 退避した実体（`MobManager.offloaded`） | walk：+43 体／1,000 サイクル | `MobSave` 1 体で JSON 換算 0.38〜0.57 KB（村人 572 B、ゴーレム 400 B、ピリジャー 486 B を実測） | ベースは同数を約 70 KB／体の生きたオブジェクトとシーングラフで保持 |
| 巣・ブロックエンティティ・試練の登録 | +73 件／1,000 サイクル | 約 0.2 KB | 同じ |

Node の walk ソーク（ティックなし）では、ワールド状態の増加は約 0.1〜0.2 MB／1,000 サイクルです。ヒープの測定ノイズ（残差 σ）より小さい値です。

### 3.9 行動不変の証明（アンカー照合と生成の同一性）

| 項目 | ベース | 修正後（最終） | 判定 |
|---|---|---|---|
| `tsc --noEmit` | 0 エラー | 0 エラー | 一致 |
| スポット 849281 OW 16×16 | 8,219,576 / `074db499da837bdfc57417a5fdb33efc45e877e323bf6fa9ac361afb33532ed0` | 8,219,576 / `074db499da837bdfc57417a5fdb33efc45e877e323bf6fa9ac361afb33532ed0` | 完全一致 |
| スポット 849281 Nether 4×4 | 389,038 / `fd8e8639dd8d169cb63cc5a6f48b85ced0e03ab3617149b7b21895599444aa86` | 389,038 / `fd8e8639dd8d169cb63cc5a6f48b85ced0e03ab3617149b7b21895599444aa86` | 完全一致 |
| 決定性 seed '42' OW 16×16 | 8,183,835 / `65a840679a01466b3a266446a7133dcaf0d0c7d3d9cda05e1728868fd7313280`（Run1 = Run2） | 同じ（Run1 = Run2） | 完全一致 |
| 決定性 seed '42' Nether 4×4 | 431,493 / `4054d03ed1f23597c29c42de9b6dec009728f420bbc01feb94cc29b08b5b8586` | 同じ | 完全一致 |
| `test-vanilla-parity-strict.ts` | 40/40 | 40/40 | 一致 |
| `test-java121-audit.ts` | 31/31 | 31/31 | 一致 |

| 生成の同一性（追い出し多発の条件：`BASE_CACHE=121 DECO_CACHE=256`） | ベース | 修正後（最終） | 判定 |
|---|---|---|---|
| OW 直進 6,000 チャンク（ブロック＋構造物エンティティ、`scripts/heap/gen-hash.mts`） | `434966aa5aa8634c…`、エンティティ 144（`b8fa8509…`） | `434966aa5aa8634c…`、エンティティ 144（`b8fa8509…`） | 完全一致 |
| Nether 直進 1,200 チャンク | `d8be3f58e3f443b7…`、エンティティ 10（`bb36dc8a…`） | 同じ | 完全一致 |
| 構造物 6 種の周辺 5×5 チャンク（村、試練の間、前哨基地、古代都市、森の洋館、海底遺跡。`gen-hash-structs.mts`） | 全体 `cc9645040501a3d3` | 全体 `cc9645040501a3d3` | 完全一致 |
| 退避・復元の往復（`scripts/heap/offload-roundtrip.mts`） | — | 27 体中 25 体を退避（リード中の 2 体は残留）。`save()` 27 件、復元後の 27 件とも保存内容が完全一致 | 合格 |

- 変更禁止の `src/render/enderDragonModel.ts`（SHA-256 `49b51609cb411bd9…`）と `src/render/enderDragonTextures.ts`（`c7f0ec33c6dfb709…`）は、ベースとバイト同一です。
- `docs/world-generation.sha256`：terrain.ts の行のみ再計算（`3c26e26bae0b…`）。`sha256sum -c` で 21/21 が OK です。

### 3.10 直せなかった点・注意点

- **ワールド状態の増加は止めていません（意図的）。** 探索とティックによって生じる編集（`edits` など）、`chunkInhabitedTicks`、実体を出した構造物チャンクのマーカー、退避したモブの保存形式、ブロックエンティティの登録は、ワールドを探索した量に比例して増えます（3.8 (2) で実測）。いずれもゲームが覚えておくべき状態なので、上限を設けると挙動が変わります。抜本的な対策は、チャンク単位のディスク（IndexedDB）保存をバニラの領域ファイルのように実装することです。セーブ形式の変更を伴うため、「必要最小限の修正」の範囲外として見送りました。
- **`chunkInhabitedTicks` はセーブに含まれていません（既存仕様）。** ワールドを読み直すと 0 に戻ります。メモリの課題ではないため、記録のみとします。
- **設計キャッシュの上限自体（base / deco 系で描画距離 4 のとき 1 スレッド約 150 MB）は変えていません。** 過去の版で速度とのトレードオフとして決められた値（`workerCacheSizes`）だからです。ブラウザでの合計は「ワーカー本数＋1（メイン）」× この上限が目安です。メモリの少ない端末でさらに下げる余地はありますが、生成速度に影響するため本課題では扱っていません。
- **モブの退避は、自己完結したモブに限っています。** リード・騎乗・乗り物・襲撃隊・ボス・他のモブから参照されているもの・`/summon` の NBT など追加データを持つものは、従来どおり生かしたまま凍結します。こうした関係を持つモブは数が少なく、探索に比例しては増えません。
- **RSS（OS から見たプロセスのメモリ）は、全解放後もピーク近くに残ります。** これは V8／アロケータが確保済みのページを OS に返さないためで、保持ではありません。解放後に新しい Terrain で同量を再生成しても RSS が増えない（736.2 → 735.8 MB）ことを実測で示しました（3.8）。heapUsed と arrayBuffers は解放後に戻ります。
- **実機ブラウザ（GPU あり）での約 2,000 MB クラッシュの再確認はできていません。** 代わりに、ヘッドレス Chromium（SwiftShader、実ワーカー 3 本、描画距離 4）で実際に移動し続けるセッションを測定しました（3.7）。レンダラプロセスの RSS には SwiftShader の作業領域も含まれます。
- **Node の walk ソークは描画距離 2・ティックなし**（第1弾と同じ条件）です。ティックによる編集の増加はブラウザ側で測っています。

## 4. 課題B（後半）：修正後ツリーでの再実行

### 4.1 前半で失敗したスイートの再実行

| スイート | ベース（前半、3 回） | 修正後 | 変化 |
|---|---|---|---|
| `test-block-audit.ts` | BA-2 で `1200 !== 30`（1 PASS で中断） | 同じ（BA-2 `1200 !== 30`、1 PASS で中断）×3 回 | 変化なし（(b) テスト側の期待値違いのまま。修正対象外） |
| `test-wolf-leftovers.ts` | 23 passed, 1 failed（D10 の針先色） | 同じ（23 passed, 1 failed、D10 の同じ 2 assert）×3 回 | 変化なし（(b)） |

直ったもの・新たに壊れたものはありません（課題A の修正は、この 2 本の対象であるブロック定義・コンパス描画に触れていません）。

### 4.2 アンカー系の再実行（修正後ツリー）

| 項目 | ベース | 修正後 | 判定 |
|---|---|---|---|
| `tsc --noEmit` | 0 エラー | 0 エラー | 一致 |
| スポット 849281 OW | 8,219,576 / `074db499da837bdfc57417a5fdb33efc45e877e323bf6fa9ac361afb33532ed0` | 8,219,576 / `074db499da837bdfc57417a5fdb33efc45e877e323bf6fa9ac361afb33532ed0` | 完全一致 |
| スポット 849281 Nether | 389,038 / `fd8e8639dd8d169cb63cc5a6f48b85ced0e03ab3617149b7b21895599444aa86` | 389,038 / `fd8e8639dd8d169cb63cc5a6f48b85ced0e03ab3617149b7b21895599444aa86` | 完全一致 |
| 決定性 seed '42' OW | 8,183,835 / `65a84067…7313280`（Run1 = Run2） | 8,183,835 / `65a84067…7313280`（Run1 = Run2） | 完全一致 |
| 決定性 seed '42' Nether | 431,493 / `4054d03e…8b5b8586` | 431,493 / `4054d03e…8b5b8586` | 完全一致 |
| `test-vanilla-parity-strict.ts` | 40/40 | 40/40 | 一致 |
| `test-java121-audit.ts` | 31/31 | 31/31（台帳再計算後。下記 4.3） | 一致 |

### 4.3 新たに失敗したスイートと切り分け（課題A の修正による回帰か）

修正後ツリーで 92 本を順番に全実行しました。

1. **1 回目（台帳更新前）**：`test-java121-audit.ts`「Independent Audit: all worldgen files match docs/world-generation.sha256 bit-for-bit」と、`test-visual-effects.ts`「world-generation unchanged: src/world/terrain.ts」の 2 件が新たに失敗しました。
   - **原因**：課題A で `src/world/terrain.ts` を変更（キャッシュ上限 2 か所）したのに、ワールド生成ファイルの台帳 `docs/world-generation.sha256` の terrain.ts の行が古いままだった。
   - **分類**：**課題A の修正による回帰（台帳の更新漏れ）**。生成結果は変わっていません（アンカー一致、6,000 チャンクの生成ハッシュ一致。3.9 参照）。
   - **対処**：HANDOVER.md の公開手順（「`docs/world-generation.sha256` を再計算」）に従い、terrain.ts の行だけを再計算しました（他の 20 行はベースと同一、`sha256sum -c` で 21/21 OK）。テストの期待値やテストコードには手を加えていません。台帳は、変更したファイルの現在のハッシュを記録するためのもので、手順上も再計算が前提です。
   - 再計算後、2 本とも合格（31/31、261/261）に戻りました。
2. **2 回目（台帳更新後、最終ツリー、CPU 飽和下）**：`test-commercial-complete.ts` 9.3 が「< 500 ms/チャンク」で失敗しました。
   - **分類**：**(c) 環境・タイミング要因（揺れ）であり、回帰ではありません**。同じ負荷条件ではベースでも失敗し（2.4 (3) の表）、内容条件の値はベースと完全に同じです。
   - CPU が空いた状態での再実行は 4.4 のとおりです。
3. **3 回目（最終ツリー、CPU 競合なし）**：最終ツリーで 92 本を順番に全実行しました（walk ソーク 1 本だけを並行。load average 約 3）。結果は **90 本合格・2 本不合格（`test-block-audit.ts`、`test-wolf-leftovers.ts`）**で、全 92 本の出力最終行（内訳）はベースの run1 と**完全に同一**です（diff で差分 0）。

### 4.4 タイミング依存スイートの複数回実行（CPU 競合なし）

| スイート | 条件 | ベース | 修正後 |
|---|---|---|---|
| `test-commercial-complete.ts`（本体） | CPU 競合なし〜軽負荷（load avg 約 3） | 24 passed ×3（前半の run1〜3）＋ 24 passed ×3 | 24 passed ×3 |
| 同 9.3 の条件別プローブ（`p93.mts`） | 同上 | 平均 428.2 / 382.6 / 417.3 ms → 合格 ×3 | 平均 408.5 / 453.7 / 402.0 ms → 合格 ×3 |
| 同 9.3 の条件別プローブ | CPU 飽和（load avg 6.3〜6.7） | 527.9 / 645.9 ms → 不合格 ×2 | 683.7 / 615.5 ms → 不合格 ×2 |
| `test-block-audit.ts` | — | 不合格 ×3（同じ assert） | 不合格 ×3（同じ assert） |
| `test-wolf-leftovers.ts` | — | 23/1 ×3（同じ assert） | 23/1 ×3（同じ assert） |

9.3 の時間制限（閾値 500 ms／チャンク、Terrain 作成直後の 1 チャンク目を含む平均）は、通常負荷でも 380〜450 ms と余裕が少なく、CPU 競合下ではベースでも落ちます。内容条件の値（原木 645、葉 2,083、鉱石 1,179、草花 154、露出石 0、岩盤 100%）はベースと修正後で同一です。

### 4.5 結論

- 課題A の修正による**機能上の回帰はありません**。生じたのは台帳（`docs/world-generation.sha256`）の更新漏れだけで、手順どおり再計算して解消しました。
- 修正後ツリーの最終結果は、ベースと同じく 90 本合格・2 本不合格（いずれも (b)）です。

## 5. 納品物

- `mc/combined2-20261122/minecraft-121-combined2-20261122.zip`：課題A 修正済みのツリー全体です。ベース zip と同じ構成（最上位にファイルを直接配置、`node_modules`・`dist`・`.git` は含まない）にしています。
  - エントリ数：634
  - サイズ：4,153,357 バイト
  - SHA-256：`82985abba0bd15949a82061616066cdaa82382fd2651161d961c2f4ac64b1301`
  - ベースとの差分：ソース 8 ファイル（`src/entities/behaviors.ts`、`src/entities/mobs.ts`、`src/game/engine.ts`、`src/world/deepslate/worldgen/Aquifer.ts`、`src/world/deepslate/worldgen/RandomState.ts`、`src/world/struct/common.ts`、`src/world/struct/loot.ts`、`src/world/terrain.ts`）、`docs/world-generation.sha256`（terrain.ts の行）、`HANDOVER.md`（冒頭に今回の要約）、`scripts/heap/browser-soak.cjs`（計測項目の追加）。
  - 追加したもの：`scripts/heap/engine-soak2.mts`、`gen-soak2.mts`、`census.mts`、`memo-caps.mts`、`offload-roundtrip.mts`、`coral-timer-drain.mts`、`round2-tools/`（スイート実行、表作成、ソフト assert、9.3 プローブ、D10 プローブ、バニラ反射プローブ、AST 棚卸し、支配木解析）、`reports/memory-round2/`（本 REPORT の数値の元になった計測ログ：ソーク jsonl、ブラウザ jsonl、生成ハッシュ、全スイートの summary.tsv、棚卸し TSV、アンカーのログ、ソース差分 `round2-src.diff`）。
- `mc/combined2-20261122/REPORT.md`：本ファイルです。

再現コマンド（ツリーのルートで `npm ci` 後に実行）：

```sh
npx tsc --noEmit
npx tsx scripts/spot-849281.ts overworld && npx tsx scripts/spot-849281.ts nether
npx tsx scripts/verify-determinism-42.ts
bash scripts/heap/round2-tools/run-suites.sh . /tmp/suites            # 92 本を 1 本ずつ
CLEAR_EVERY=1000 CLEAR_AT0=1 npx tsx --expose-gc --import ./scripts/soak-worker-register.mjs scripts/heap/engine-soak2.mts . 5000 250
MODE=pingpong GEN=0 CLEAR_EVERY=2000 CLEAR_AT0=1 npx tsx --expose-gc --import ./scripts/soak-worker-register.mjs scripts/heap/engine-soak2.mts . 10000 500
npx tsx --expose-gc scripts/heap/gen-soak.mts . 3000 250
npx tsx --expose-gc scripts/heap/memo-caps.mts . 4500 500
npx tsx scripts/heap/offload-roundtrip.mts
npx vite build && node scripts/heap/browser-soak.cjs "$PWD/dist/index.html" 100 10 walk 4
```
