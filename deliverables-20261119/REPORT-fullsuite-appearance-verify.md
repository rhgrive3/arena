# REPORT — fullsuite-appearance-verify-1.21.1

ベース: `minecraft-121-integrated-round27-20261119.zip`（441エントリ、SHA-256 `d625521cb2821b9281bc874d82fe3bad99176f52e52e38b3f597ffaa08144271` をダウンロード後に実測一致）。Node v22.23.5、`npm ci`。
同一セッションで ender-dragon-reference-1.21.1 キット（REPORT-dragon-remainder.md）も実施したため、成果物 zip は両キット共通の1つです。

公式参照: `1.21.1.json` の client.jar / client.txt / server.jar / server.txt を piston-data から取得し sha1 全一致（client `30c73b1c…`、server `59353fb4…`、server 内部 jar `versions/1.21.1/server-1.21.1.jar` SHA-256 `c301de10…`）。Mojang マッピングを SRG に変換して SpecialSource で名前解決し、Vineflower 1.10.1 でデコンパイル（client 5,363 / server 4,064 ファイル）。さらに名前解決済み client jar を実際に JVM 上で起動し、`LayerDefinitions.createRoots()` で全 213 モデル層を bake（全ポリゴンの頂点・UV）、`BuiltInRegistries.ENTITY_TYPE` から全 130 EntityType の寸法・目の高さを取得して照合の基準にしました（＝デコンパイル表記ではなく実行結果）。

## 修正後の確認（最終ツリー実測）
| 項目 | 結果 |
|---|---|
| `tsc --noEmit` | 0 エラー（exit 0） |
| 進捗（advancements） | 123/123（AD_PASS=5/5） |
| モデル監査 | 312/312（元の310項目すべてPASS＋今回追加した dragon_head 定義の2項目） |
| living-world | 19/19 |
| render-batching | 11/11 |
| OWスポット（seed 849281, cx/cz −8..7, `{vanilla:true}`, content+content121 先読込） | non-air **8,353,771**、SHA-256（チャンクセル cx-major 連結）`c95493e91b75c3b5…` |
| Nether スポット（−2..1） | non-air **389,038**、SHA `fd8e8639dd8d169c…` |
| src/world 集約ハッシュ（`find src/world -type f \| sort \| xargs sha256sum \| sha256sum`） | `45dadbb7ebe443e7aa28446f2ab6c96b799084e53dd12a5c9196c637ab1bbae6`（ベースと一致、src/world 無変更） |
| 除外範囲 | src/world・src/render/environment.ts は無変更。ドラゴン（enderDragonModel/Textures）は本キットでは照合のみ（変更はドラゴンキット側で解除された範囲のみ：REPORT-dragon-remainder.md 参照） |

## 課題1：全93スイート
実行方法：`scripts/test-*` 93本（.ts 92＋.mjs 1）を1本ずつ `npx tsx`（.mjs は node）で実行、失敗でも継続、timeout 1800s。ベース実行：82 PASS / 11 FAIL。
- **実装の問題 → 修正 1件**：`test-block-audit` BA-4。落下ブロック（FallingBlockEntity）の物理が描画フレームごとに1ステップ進んでおり、フレームレート依存（20ブロック落下：dt=1/30 で 1.167s、1/60 で 0.583s、1/144 で 0.243s）。`src/systems/simulation.ts` で 0.05s 固定 tick に分離 → 修正後 1.767/1.750/1.750s（バニラ 0.04 b/t²・0.98 減衰で約35tick）。BA_PASS=4/4。
- **テスト側の問題（src を曲げず、期待値だけ直した一時コピーで残り全項目PASSを確認）**：categories-an 14/14、deep-an 13/13、deep-dl 30/30、deep-do 30/30、m3-stations 12/12、mob-audit 4/4、recipe-audit 4/4。根拠：GameRules に `doInsomnia`（GameRules.java:127）、BrewingStandBlockEntity.serverTick L95–115（fuel=20 → 開始時 fuel-- で 19）、Wolf.applyTamingSideEffects L401–407（手懐け HP 40）、Player.hurt L879–885（easy: min(a/2+1,a)、hard: a×1.5 の浮動小数）、レシピ増分は旧ビルド比で 26 件追加（全て本家 recipe JSON に存在）・8件改名・非バニラ2件（crimson/warped boat）削除。
- **テスト側/参照データ**：java121-audit・visual-effects は `docs/world-generation.sha256` の terrain.ts / NoiseChunkGenerator.ts 行が r-0101 統合後に再生成されていないのが原因（src/world は集約 45dadbb7… で正）。マニフェストを一時再生成すると 31/31・261/261。src/world 所有ラインの成果物のため docs ファイルは変更していません（再生成を推奨）。
- **環境**：wolf-leftovers はファイル先頭記載どおり `npx tsx --import ./scripts/soak-worker-register.mjs` で実行が必要（24/24）。
- **許容済み**：commercial-complete 9.3（時間依存）。ベース実行では 24/24 PASS、最終実行（高負荷時）で 9.3 のみ FAIL。
- **今回の変更で新たに落ちた3本（すべてテスト側、根拠付き）**：graphics-ui（旧独自12部品サドル構造を要求→バニラの HorseModel/CamelModel サドル部品に置換。該当1項目だけ置換した一時コピーで 154/154）、stone-3d（`deepslate_stairs` は `cobbled_deepslate_stairs` の別名で、公式 `models/block/cobbled_deepslate_stairs.json` は全面 `block/cobbled_deepslate`→一時コピーで 310/310）、m4-mobs M4-8（ドラゴン即死・即XPを要求→バニラは200tick死亡シーケンス。200tick進めるとドラゴン由来XPは12,000で一致）。wolf-leftovers D14（旧円柱ビームの scale.y を要求）はバニラ式の長さに直した一時コピーで 24/24。
- 時間依存：test-performance 14/14（PASS）、java121-audit 内のベンチは PASS（実測値はログのとおり、実行環境要因で変動しうる）。

### 93本一覧（ベース実行／最終実行）
| # | スイート | ベース | 最終 | 最終出力（末尾） | 判定・分類 |
|---|---|---|---|---|---|
| 1 | test-13cat-round | PASS | PASS | 7/7 13-category round checks passed | — |
| 2 | test-4cat-final | PASS | PASS | 4/4 4-category final parity checks passed | — |
| 3 | test-4domains-parity | PASS | PASS | 45/45 4-domain parity checks passed | — |
| 4 | test-4domains-part2 | PASS | PASS | 8/8 4-domain part 2 parity checks passed | — |
| 5 | test-advancements-51 | PASS | PASS | 2/2 remaining advancements parity checks passed | — |
| 6 | test-advancements-audit | PASS | PASS | AD_PASS=5/5 | — |
| 7 | test-behaviors | PASS | PASS | 14/14 behaviour checks passed | — |
| 8 | test-block-audit | FAIL | PASS（修正済み） | BA_PASS=4/4 | 実装の問題→修正（落下ブロックを20TPS化） |
| 9 | test-boss-raid-adv | PASS | PASS | 9/9 boss/raid/beacon parity checks passed | — |
| 10 | test-categories-an | FAIL | FAIL | Summary: 11 passed, 3 failed | テスト側（ゲームルール数18/ステーション数17の古いスナップショット、sound.tsの文字列grep） |
| 11 | test-combat | PASS | PASS | 56/56 combat / explosion / light checks passed | — |
| 12 | test-command-audit | PASS | PASS | CM_PASS=4/4 | — |
| 13 | test-commercial-complete | PASS | FAIL | } | 9.3 のみ（許容済みの既知失敗、負荷時のみ。ベース実行では24/24 PASS） |
| 14 | test-deep-an | FAIL | FAIL | Summary: 11 passed, 2 failed | テスト側（同上） |
| 15 | test-deep-bz | PASS | PASS | Summary: 12 passed, 0 failed | — |
| 16 | test-deep-ca | PASS | PASS | Summary: 26 passed, 0 failed | — |
| 17 | test-deep-db | PASS | PASS | Summary: 26 passed, 0 failed | — |
| 18 | test-deep-dc | PASS | PASS | Summary: 26 passed, 0 failed | — |
| 19 | test-deep-dd | PASS | PASS | Summary: 26 passed, 0 failed | — |
| 20 | test-deep-de | PASS | PASS | Summary: 26 passed, 0 failed | — |
| 21 | test-deep-df | PASS | PASS | Summary: 27 passed, 0 failed | — |
| 22 | test-deep-dg | PASS | PASS | TOTAL: 26/26 PASS | — |
| 23 | test-deep-dh | PASS | PASS | TOTAL: 30/30 PASS | — |
| 24 | test-deep-di | PASS | PASS | TOTAL: 30/30 PASS | — |
| 25 | test-deep-dj | PASS | PASS | TOTAL: 30/30 PASS | — |
| 26 | test-deep-dk | PASS | PASS | TOTAL: 30/30 PASS | — |
| 27 | test-deep-dl | FAIL | FAIL | TOTAL: 29/30 PASS | テスト側（ソース文字列 Array(27).fill(null) のgrep。実装は storageSize()=27） |
| 28 | test-deep-dm | PASS | PASS | TOTAL: 30/30 PASS | — |
| 29 | test-deep-dn | PASS | PASS | TOTAL: 30/30 PASS | — |
| 30 | test-deep-do | FAIL | FAIL | TOTAL: 29/30 PASS | テスト側（ソース文字列 dt / 20 のgrep。実装は tick 積算 400tick=20s） |
| 31 | test-deep-dp | PASS | PASS | TOTAL: 30/30 PASS | — |
| 32 | test-deep-dq | PASS | PASS | TOTAL: 30/30 PASS | — |
| 33 | test-deep-dr | PASS | PASS | TOTAL: 30/30 PASS | — |
| 34 | test-deep-ds | PASS | PASS | TOTAL: 30/30 PASS | — |
| 35 | test-deep-dt | PASS | PASS | TOTAL: 30/30 PASS | — |
| 36 | test-deep-du | PASS | PASS | TOTAL: 30/30 PASS | — |
| 37 | test-deep-dv | PASS | PASS | TOTAL: 30/30 PASS | — |
| 38 | test-deep-dw | PASS | PASS | TOTAL: 30/30 PASS | — |
| 39 | test-deep-dx | PASS | PASS | TOTAL: 30/30 PASS | — |
| 40 | test-effect-audit | PASS | PASS | EF_PASS=4/4 | — |
| 41 | test-engine-integration | PASS | PASS | PASS: Real Engine + InputController integration tests (52/52) | — |
| 42 | test-farming | PASS | PASS | 12/12 farming / pathfinding checks passed | — |
| 43 | test-fidelity | PASS | PASS | 141/141 fidelity checks passed | — |
| 44 | test-fixed-slime4 | PASS | PASS | 4/4 slime-piston checks passed | — |
| 45 | test-gameplay | PASS | PASS | 282 passed, 0 failed | — |
| 46 | test-graphics-ui | PASS | FAIL | } | 今回の変更由来・テスト側（旧独自12部品サドル構造を要求。バニラ HorseModel/CamelModel サドルに置換） |
| 47 | test-item-audit | PASS | PASS | IA_PASS=6/6 | — |
| 48 | test-item-specs | PASS | PASS | 55/55 item-spec checks passed | — |
| 49 | test-java121-audit | FAIL | FAIL | 30/31 Java 1.21 audit & optimization checks passed | テスト側/データ（docs/world-generation.sha256 が r-0101 統合後に未再生成。src/world は 45dadbb7… のまま） |
| 50 | test-jigsaw-structures | PASS | PASS | 93/93 jigsaw structure checks passed | — |
| 51 | test-living-world | PASS | PASS | 19/19 unified living-world checks passed | — |
| 52 | test-m2-physics-combat | PASS | PASS | TOTAL: 6/6 PASS | — |
| 53 | test-m3-stations | FAIL | FAIL | } | テスト側（醸造燃料: バニラは開始時 fuel-- で19） |
| 54 | test-m4-mobs | PASS | FAIL | } | 今回の変更由来・テスト側（ドラゴン即死・即XPを要求。バニラは200tick死亡シーケンス） |
| 55 | test-m5-redstone | PASS | PASS | M5_PASS=9/9 | — |
| 56 | test-m6-engine-commands | PASS | PASS | M6_PASS=11/11 | — |
| 57 | test-magic-audit | PASS | PASS | MG_PASS=4/4 | — |
| 58 | test-mob-audit | FAIL | FAIL | } | テスト側（手懐けオオカミHP 40、難易度補正はPlayer.hurtの浮動小数） |
| 59 | test-mobs | PASS | PASS | 11/11 walk-cycle checks passed | — |
| 60 | test-model-audit | PASS | PASS | Model audit: 312 passed, 0 failed | — |
| 61 | test-optimization | PASS | PASS | 13/13 optimization checks passed. | — |
| 62 | test-particle-audit | PASS | PASS | PT_PASS=4/4 | — |
| 63 | test-particles-env | PASS | PASS | ENV_PASS=4/4 | — |
| 64 | test-performance | PASS | PASS | 14/14 performance & equivalence checks passed | — |
| 65 | test-player-physics | PASS | PASS | 47/47 player physics checks passed | — |
| 66 | test-realism | PASS | PASS | 16/16 realism checks passed | — |
| 67 | test-recipe-audit | FAIL | FAIL | } | テスト側（レシピ数859→875・石切164→167の古いスナップショット、追加分は全て本家JSONに存在） |
| 68 | test-redstone | PASS | PASS | 62/62 redstone device checks passed | — |
| 69 | test-redstone-100-wiki | PASS | PASS | ====================================================================== | — |
| 70 | test-redstone-audit | PASS | PASS | RS_PASS=4/4 | — |
| 71 | test-redstone2 | PASS | PASS | 30/30 redstone (record 014) checks passed | — |
| 72 | test-render-batching | PASS | PASS | 11 render-optimisation checks passed. | — |
| 73 | test-resource-pack | PASS | PASS | PASS: Resource pack E2E (sample zip, DEFLATE general zip, lang/*.json, block atlas, entity | — |
| 74 | test-round-1-13 | PASS | PASS | Summary: 15 passed, 0 failed | — |
| 75 | test-round-2-am | PASS | PASS | Summary: 6 passed, 0 failed | — |
| 76 | test-round-a-j | PASS | PASS | 13/13 round (A)-(J) checks passed | — |
| 77 | test-round-a-k | PASS | PASS | Summary: 10 passed, 0 failed | — |
| 78 | test-save-load-soak | PASS | PASS | Save/Load & Soak audit: 25 passed, 0 failed | — |
| 79 | test-sculk-trim-mob | PASS | PASS | 2/2 smithing/sculk/pathfinding parity checks passed | — |
| 80 | test-sound-audit | PASS | PASS | SD_PASS=4/4 | — |
| 81 | test-stone-3d | PASS | FAIL | } | 今回の変更由来・テスト側（deepslate_stairs=cobbled_deepslate_stairs の別名に deepslate 面を要求。公式モデルは cobbled_deepslate） |
| 82 | test-structures | PASS | PASS | 249/249 structure checks passed | — |
| 83 | test-survival | PASS | PASS | 54/54 survival checks passed | — |
| 84 | test-tricky-trials | PASS | PASS | 30 / 30 passed | — |
| 85 | test-ui-interactive-adv | PASS | PASS | 4/4 UI/interactive/particle parity checks passed | — |
| 86 | test-vanilla-e2e-integration | PASS | PASS | === E2E Integration Summary: 13 passed, 0 failed === | — |
| 87 | test-vanilla-parity-strict | PASS | PASS | === SUMMARY: 40 passed, 0 failed === | — |
| 88 | test-vanilla-physics | PASS | PASS | 36 / 36 checks passed | — |
| 89 | test-vanilla-plus | PASS | PASS | 41/41 Wiki-verified Vanilla+ checks passed | — |
| 90 | test-villager-trade-audit | PASS | PASS | VT_PASS=4/4 | — |
| 91 | test-visual-effects | FAIL | FAIL | 259/261 visual-effects checks passed | テスト側/データ（同上） |
| 92 | test-wolf-leftovers | FAIL | FAIL | 19 passed, 5 failed | 環境（ファイル記載の --import ./scripts/soak-worker-register.mjs が必要） |
| 93 | test-world-ticks | PASS | PASS | 25/25 random tick / weather / time checks passed | — |

## 課題2：「バニラに存在しない」判定2件の再検証
検索語と範囲（client/server 両デコンパイル全体）：`ServerBossEvent`（client 5/server 5 ファイル）、`CustomBossEvent`（9/9）、`BossEvent`（21/18）、`BossHealthOverlay`（2/0）、`ClientboundBossEventPacket`（7/5）、`LerpingBossEvent`（2/0）、`startSeenByPlayer`（3/3）、`bossEvent`（1/1）、warden パッケージと WardenRenderer/WardenModel/WardenEmissiveLayer の `boss|SeenByPlayer`（0件）、WitherBoss/WitherSkull/WitherBossRenderer/WitherBossModel の `charge|dash|lunge|ram|leap`（0件、WindCharge 型参照を除く）、`class .*Charge.*Goal`（Vex.VexChargeAttackGoal のみ）。

1. **ウォーデンのボスバー → 判定支持**。`new ServerBossEvent` は `WitherBoss.java:74`（PURPLE, PROGRESS）、`EndDragonFight.java:72`、`Raid.java:99` の3か所＋`/bossbar` 用 `CustomBossEvents.java:22` のみ。クライアントの `BossHealthOverlay.update` は `ClientPacketListener.java:1827 handleBossUpdate` からのみ呼ばれ、パケット生成は `ServerBossEvent.java:98/104/125` のみ。Warden 系クラスに Boss/SeenByPlayer 参照は 0 件。
2. **ウィザーの突進攻撃 → 判定支持**。`WitherBoss.registerGoals`（L98–106）は WitherDoNothingGoal / RangedAttackGoal(1.0, 40, 20) / WaterAvoidingRandomFlyingGoal / LookAtPlayerGoal / RandomLookAroundGoal と Hurt/NearestAttackable のみ。攻撃は `performRangedAttack`（L413–441：WitherSkull を発射、0.1% で `setDangerous(true)`＝青い頭蓋骨）と、被弾時の `destroyBlocksTick = 20`（L464–465）によるブロック破壊のみで、突進の実装は無い。クローン側にもウォーデンのボスバー・ウィザー突進は無く、実装不要。

## 課題3：エンティティ・モブの見た目
対象総数：モブ 79 種（SPECIES）、比較したモデル定義 102（VANILLA_MODEL_DEFS 101＋今回追加 dragon_head）＝ entity 系 84・block_entity 系 18、テクスチャ照合 144 組（モブ各バリアント・ボート9種×2・トロッコ・防具立て・エリトラ・チェスト3種＋ダブル2・シュルカーボックス・ベル・本・コンジット2・モブの頭5）。

### 発見した系統的な不具合と修正（一般規則）
1. **モデル空間→クローン座標の変換が鏡像だった**（`buildVanillaModel`）：位置は (x, −y, z)、回転は Rz(π) 前提の (−rx, −ry, rz) で不整合。バニラ（LivingEntityRenderer の scale(−1,−1,1)＋180° 回頭）＝ (−x, −y, z) に統一。これで右腕が右側に、回転付きパーツ（ブレイズの棒・ガストの触手・ガーディアンの棘・ボート側板など）が正位置に。
2. **面ごとの UV 割当が誤っていた**（`createVanillaBoxGeometry`）：例：ブタの顔テクスチャが頭の後ろ側（体に接する面）に貼られていた。ModelPart.Cube の DOWN/UP/WEST/NORTH/EAST/SOUTH ポリゴン表（デコンパイル ModelPart.java L258–292、Polygon.remap）をそのまま実装し、頂点ごとに対応する UV を割当。mirror() の min/max X 入替、非整数寸法の UV もバニラどおり。
3. ボート/いかだの手作業ミラー補正（xMirrored）を撤去（変換修正で不要に。世界座標の形はベースと同一を実測、wolf-leftovers X2 PASS）。
4. 個別定義の差：魚のヒレの負の texOffs 5件（cod top_fin (20,−6)、pufferfish_small back_fin (−3,0)、salmon right_fin (−4,0)、tropical A tail (22,−6)/top_fin (10,−5)）、ブレイズの棒の角度刻み（バイトコード `fadd 1.5707964f`＝π/2。md/デコンパイル表記の `$$2++` はデコンパイラの誤表示）、ガストの触手長（RandomSource.create(1660) の実値 8,13,9,11,11,10,12,9,12）、ガーディアンの棘の位置と回転（getSpikeX/Y/Z と SPIKE_*_ROT）、防具レイヤーの脚 deformation −0.1、ウィッチの hat_rim（addOrReplaceChild が子を保持）、飾り壺の側面（EnumSet.of(NORTH) の1面のみ）、ブリーズのテクスチャ 32×32 と主描画で eyes/wind を非表示（BreezeRenderer.enable）、ピグリンの外層（jacket/sleeves/pants、+0.25。ブルート・ゾンビピグリンのテクスチャに画素あり）、ウマ/ロバ/ラバ/ラクダのバニラ鞍部品（鞍装着で表示、ridingParts は騎乗中のみ）、ウマの子の脚（extend(0,5.5,0)）、スニッファーのルート高さ（19→標準 24、5px 地中にめり込んでいた）、ファントムの translate(0,1.3125,0.1875)。
5. **レンダラの scale() が未適用**：ガスト 4.5（クローンはバニラの22%の大きさ）、ウィザー 2.0、シロクマ 1.2、ウマ 1.1、ロバ 0.87、ラバ 0.92、ネコ 0.8、ハスク 1.0625、イリジャー系・村人・行商人・ウィッチ 0.9375、スライム/マグマキューブはサイズ倍率（サイズ4がバニラの1/4の大きさだった）。テーブル化（`VANILLA_RENDER_SCALE`）。
6. **子どものモデル**：バニラは AgeableListModel（頭と体を別倍率・別オフセット）／AgeableHierarchicalModel／Camel/Llama/Rabbit の renderToBuffer で縮める。クローンは一律0.5だった。各モデルのコンストラクタ値で頭/体グループ変換を実装（ゲーム側の group.scale 0.5 は維持し内側で補正）。ウサギは成体も常に 0.6 倍（RabbitModel.renderToBuffer）で、クローンは 1.67 倍大きかった。
7. **当たり判定と目の高さ**：79種の HITBOX を EntityType と全数照合 → スライム/マグマキューブ（サイズ4）2.04→2.08 を修正、他は一致。目の高さはクローンに種別の概念が無く全モブ 1.4 固定で視線判定していた → EntityType.eyeHeight 79種の表を追加し視線判定に使用。
8. **テクスチャ**：ベースは狼13枚以外すべて手続き生成（ピクセル完全一致 13/144）。公式 jar のエンティティテクスチャ 140 枚を可逆（パレット＋RLE）で `src/render/entityTextures.ts` に組込み、既存のリソースパック→組込みの順序の参照に接続。最終 142/144 完全一致（残り2つは村人/村人ゾンビで、バニラどおり biome type（plains）レイヤーを合成しているため素の画像とは異なる＝意図どおり）。パス誤り（ネコ tuxedo→cat/black、ヴェックス→illager/vex、行商人のラマ本体）を修正、ウマの毛色・模様（HorseMarkingLayer）を実装、染色ヒツジの毛（SheepFurLayer＝テクスチャ×色、色値はバニラ一致）を単色から修正。
9. **ブロックエンティティの向き**：開いたチェストのモデルは上下逆で地中に、ベルは上下逆に描かれていた（ブロック空間で描くレンダラ）→ ブロック空間に戻す変換を追加、蓋は後ろ蝶番で上に開くことを実測。

### 面レベル照合（位置＋頂点UV、公式 bake 結果との比較）
ベース 0/101 完全一致 → 最終 95/102。残り7は：armor_stand（hat はバニラで常時非表示）、player/piglin の cloak/ear（通常描画では非表示）、boat/chest_boat の water_patch（水を隠す深度マスク、不可視）、horse/chested_horse（子の脚はビルダー側で生成するため定義上は無し。モデル監査互換のため）。

### 描画結果での裏付け（実モブを MobManager で生成して計測した描画バウンディングボックス、単位ブロック）
例：ガスト高さ 1.75→7.875（バニラ 7.875）、ウィザー 1.546→3.092（3.092）、ウサギ 1.067→0.64（0.64）、ブタの子 0.5→0.75（0.75）、ウマの子 1.05→1.41（1.41）、スニッファー最下端 −0.31→0。成体・子とも 66 組のうち 50 組で一致、差が残る16組はゾンビ系の腕を前に出すポーズ（バニラ側は静止姿勢で計算）、ヒツジの毛（バニラ側は毛層を含めず）、giant/trader_llama（計測用スポーン不可）。

### モデル定義別判定（ベース→最終）
| def | バニラ層 | 面数 | ベース | 最終 | 欠落パーツ（最終） |
|---|---|---|---|---|---|
| allay | allay#main | 42 | pos 42/uv 2 | 一致 |  |
| armadillo | armadillo#main | 66 | pos 54/uv 0 | 一致 |  |
| armor_stand | armor_stand#main | 66 | pos 60/uv 0 | pos 60/uv 60/extra 0 | hat |
| axolotl | axolotl#main | 66 | pos 66/uv 2 | 一致 |  |
| banner | banner#main | 18 | pos 18/uv 0 | 一致 |  |
| bat | bat#main | 54 | pos 54/uv 0 | 一致 |  |
| bed_foot | bed_foot#main | 18 | pos 2/uv 0 | 一致 |  |
| bed_head | bed_head#main | 18 | pos 2/uv 0 | 一致 |  |
| bee | bee#main | 54 | pos 42/uv 1 | 一致 |  |
| bell | bell#main | 12 | pos 0/uv 0 | 一致 |  |
| blaze | blaze#main | 78 | pos 6/uv 0 | 一致 |  |
| boat | boat/oak#main | 60 | pos 54/uv 9 | pos 54/uv 54/extra 0 | water_patch |
| bogged | bogged#main | 78 | pos 42/uv 4 | 一致 |  |
| book | book#main | 42 | pos 12/uv 4 | 一致 |  |
| breeze | breeze#main | 84 | pos 72/uv 0 | 一致 |  |
| camel | camel#main | 138 | pos 67/uv 0 | 一致 |  |
| chest_boat | chest_boat/oak#main | 78 | pos 72/uv 12 | pos 72/uv 72/extra 0 | water_patch |
| chest_double_left | double_chest_left#main | 18 | pos 3/uv 0 | 一致 |  |
| chest_double_right | double_chest_right#main | 18 | pos 0/uv 0 | 一致 |  |
| chest_raft | chest_boat/bamboo#main | 54 | pos 54/uv 9 | 一致 |  |
| chest_single | chest#main | 18 | pos 0/uv 0 | 一致 |  |
| chested_horse | donkey#main | 150 | pos 54/uv 4 | pos 126/uv 126/extra 0 | right_hind_baby_leg,left_front_baby_leg,right_front_baby_leg,left_hind_baby_leg |
| chicken | chicken#main | 48 | pos 48/uv 0 | 一致 |  |
| cod | cod#main | 42 | pos 30/uv 1 | 一致 |  |
| conduit_cage | conduit#cage | 6 | pos 6/uv 0 | 一致 |  |
| conduit_eye | conduit#eye | 6 | pos 6/uv 0 | 一致 |  |
| conduit_shell | conduit#shell | 6 | pos 6/uv 0 | 一致 |  |
| conduit_wind | conduit#wind | 6 | pos 6/uv 0 | 一致 |  |
| cow | cow#main | 54 | pos 54/uv 0 | 一致 |  |
| creeper | creeper#main | 36 | pos 36/uv 0 | 一致 |  |
| decorated_pot_base | decorated_pot_base#main | 24 | pos 0/uv 0 | 一致 |  |
| decorated_pot_sides | decorated_pot_sides#main | 4 | pos 0/uv 0 | 一致 |  |
| dolphin | dolphin#main | 48 | pos 36/uv 0 | 一致 |  |
| dragon_head | dragon_skull#main | 42 | — | 一致 |  |
| drowned | drowned#main | 42 | pos 42/uv 0 | 一致 |  |
| elytra | elytra#main | 12 | pos 0/uv 0 | 一致 |  |
| enderman | enderman#main | 42 | pos 42/uv 4 | 一致 |  |
| endermite | endermite#main | 24 | pos 24/uv 0 | 一致 |  |
| evoker_fangs | evoker_fangs#main | 18 | pos 18/uv 10 | 一致 |  |
| fox | fox#main | 60 | pos 60/uv 0 | 一致 |  |
| frog | frog#main | 96 | pos 86/uv 8 | 一致 |  |
| ghast | ghast#main | 60 | pos 6/uv 0 | 一致 |  |
| goat | goat#main | 72 | pos 3/uv 0 | 一致 |  |
| guardian | guardian#main | 132 | pos 55/uv 2 | 一致 |  |
| hanging_sign | hanging_sign/oak#main | 42 | pos 42/uv 0 | 一致 |  |
| hoglin | hoglin#main | 66 | pos 54/uv 1 | 一致 |  |
| horse | horse#main | 138 | pos 66/uv 4 | pos 114/uv 114/extra 0 | right_hind_baby_leg,left_front_baby_leg,right_front_baby_leg,left_hind_baby_leg |
| humanoid | zombie#main | 42 | pos 42/uv 4 | 一致 |  |
| humanoid_armor_inner | zombie#inner_armor | 42 | pos 30/uv 2 | 一致 |  |
| humanoid_armor_outer | zombie#outer_armor | 42 | pos 30/uv 2 | 一致 |  |
| illager | pillager#main | 72 | pos 72/uv 6 | 一致 |  |
| iron_golem | iron_golem#main | 48 | pos 48/uv 0 | 一致 |  |
| leash_knot | leash_knot#main | 6 | pos 6/uv 0 | 一致 |  |
| llama | llama#main | 66 | pos 54/uv 0 | 一致 |  |
| llama_spit | llama_spit#main | 42 | pos 17/uv 0 | 一致 |  |
| magma_cube | magma_cube#main | 54 | pos 54/uv 0 | 一致 |  |
| minecart | minecart#main | 30 | pos 30/uv 10 | 一致 |  |
| ocelot | ocelot#main | 66 | pos 66/uv 0 | 一致 |  |
| panda | panda#main | 54 | pos 54/uv 0 | 一致 |  |
| parrot | parrot#main | 66 | pos 66/uv 1 | 一致 |  |
| phantom | phantom#main | 48 | pos 1/uv 0 | 一致 |  |
| pig | pig#main | 42 | pos 42/uv 0 | 一致 |  |
| piglin | piglin#main | 108 | pos 54/uv 0 | pos 96/uv 96/extra 0 | cloak,ear,hat |
| piglin_head | piglin_head#main | 36 | pos 24/uv 0 | 一致 |  |
| player | player#main | 84 | pos 72/uv 0 | pos 72/uv 72/extra 0 | cloak,ear |
| polar_bear | polar_bear#main | 60 | pos 60/uv 2 | 一致 |  |
| pufferfish_big | pufferfish_big#main | 78 | pos 58/uv 0 | 一致 |  |
| pufferfish_mid | pufferfish_medium#main | 66 | pos 30/uv 0 | 一致 |  |
| pufferfish_small | pufferfish_small#main | 36 | pos 36/uv 0 | 一致 |  |
| rabbit | rabbit#main | 72 | pos 60/uv 0 | 一致 |  |
| raft | boat/bamboo#main | 36 | pos 36/uv 6 | 一致 |  |
| ravager | ravager#main | 72 | pos 72/uv 6 | 一致 |  |
| salmon | salmon#main | 48 | pos 38/uv 4 | 一致 |  |
| sheep | sheep#main | 36 | pos 36/uv 0 | 一致 |  |
| sheep_fur | sheep#fur | 36 | pos 36/uv 0 | 一致 |  |
| shield | shield#main | 12 | pos 12/uv 0 | 一致 |  |
| shulker | shulker#main | 18 | pos 18/uv 0 | 一致 |  |
| shulker_bullet | shulker_bullet#main | 18 | pos 18/uv 0 | 一致 |  |
| sign | sign/oak#main | 12 | pos 12/uv 0 | 一致 |  |
| silverfish | silverfish#main | 60 | pos 60/uv 0 | 一致 |  |
| skeleton | skeleton#main | 42 | pos 42/uv 4 | 一致 |  |
| skull | player_head#main | 12 | pos 6/uv 0 | 一致 |  |
| slime_inner | slime#main | 24 | pos 19/uv 0 | 一致 |  |
| slime_outer | slime#outer | 6 | pos 6/uv 0 | 一致 |  |
| sniffer | sniffer#main | 90 | pos 90/uv 0 | 一致 |  |
| snow_golem | snow_golem#main | 30 | pos 18/uv 0 | 一致 |  |
| spider | spider#main | 66 | pos 66/uv 16 | 一致 |  |
| squid | squid#main | 54 | pos 54/uv 10 | 一致 |  |
| strider | strider#main | 54 | pos 18/uv 0 | 一致 |  |
| tadpole | tadpole#main | 12 | pos 12/uv 1 | 一致 |  |
| trident | trident#main | 30 | pos 30/uv 2 | 一致 |  |
| tropical_fish_a | tropical_fish_small#main | 30 | pos 18/uv 0 | 一致 |  |
| tropical_fish_b | tropical_fish_large#main | 36 | pos 24/uv 3 | 一致 |  |
| turtle | turtle#main | 48 | pos 48/uv 0 | 一致 |  |
| vex | vex#main | 42 | pos 42/uv 2 | 一致 |  |
| villager | villager#main | 66 | pos 66/uv 4 | 一致 |  |
| warden | warden#main | 60 | pos 60/uv 12 | 一致 |  |
| wind_charge | wind_charge#main | 18 | pos 18/uv 0 | 一致 |  |
| witch | witch#main | 90 | pos 60/uv 4 | 一致 |  |
| wither | wither#main | 54 | pos 24/uv 0 | 一致 |  |
| wolf | wolf#main | 66 | pos 66/uv 0 | 一致 |  |
| zombie_villager | zombie_villager#main | 60 | pos 60/uv 4 | 一致 |  |

### 差異のまま（理由）
- 定義は一致だが実描画が別実装（定義未使用）のもの：エヴォーカーの牙、ラマのつば、シュルカーの弾、ウィンドチャージ、トライデント（投擲）、リードの結び目、盾、旗、ベッド、看板、吊り看板、飾り壺、モブの頭（設置）、エンドクリスタル本体、アイテム/投射物/額縁 → 今回未着手（範囲が大きいため）。
- バリアント状態を持たない種（ラマ・ウサギ・オウム・ウーパールーパー・キツネ・パンダ・ムーシュルーム茶・熱帯魚の模様等）はデフォルトテクスチャ固定。村人の職業レイヤー、ネコの首輪テクスチャ、ブタ/ストライダーの鞍レイヤーは未実装。
- 発射位置（投射物の発射高さ）は 1.4 固定のまま（視線判定のみ目の高さ表に切替）。

### ドラゴン（照合のみ）
`vanilla-dragon-model-definition.md`/bake 結果と `enderDragonModel.ts`：キューブ 33/33 一致（翼8キューブはコード生成を読んで一致確認）。`dragon.png` は jar と 65,536/65,536 px 一致。目のレイヤーは dragon.png から派生生成したもので公式 `dragon_eyes.png` と 40/65,536 px しか一致しない（差異。ドラゴンキット同梱の公式 dragon_eyes.png は jar と完全一致）。

## 追加依頼：ベッド等の非エンティティ形状とブロックテクスチャの全方位照合
方法：公式 jar の blockstates/models/textures を解決（既定ステートの variant、x/y 回転を適用）し、クローン全 1,059 ブロックについて東西上下南北の6面のテクスチャをピクセル比較、既定ステートの形状ボックスを比較。
- クローンのタイル 608 枚（バニラと同名）は全て画素完全一致。
- 面割当：完全一致の面 4,215 → **4,254 / 4,917**、6面すべて一致のブロック 713 → **724**（＋既定向きの違いのみ 44）。修正（`src/game/data.ts faceTile`、一般規則＝公式モデルのテクスチャ名）：丸石深層岩の階段（deepslate→cobbled_deepslate）、ネザー水晶ブロック/ハーフ/階段の底面（quartz_block_top）、カボチャの正面（顔はくり抜かれたカボチャのみ）、金床の上面（anvil_top）、なめらかな石のハーフ側面（smooth_stone_slab_side）、樹皮を剥いだ真紅/歪んだ幹・菌糸（stripped_*_stem）、機織り機/鍛冶台の底面、養蜂箱の上下（beehive_end）・ハチの巣の底面、日照センサーの側面・底面、乾燥した昆布ブロック（dried_kelp_*：非バニラ画素だった）。
- 残り115ブロックは植木鉢・作物・二段植物・コマンドブロック・ピストン等、状態別の追加タイルで描画されるブロックで、6面表では判定不能（未確認）。
- 形状（既定ステート）：完全一致 524、外接箱一致 79、差 456（多くは向き・状態差。十字・松明・板ガラス・フェンス等は簡略形状）。ベッドは実描画が 16×9×16 の単一箱＋単色タイル（脚の空間なし）で、バニラ BedRenderer（マットレス y3–9 と 3×3×3 の脚、64×64 テクスチャ）と異なる。形状・描画は `src/world/shapes.ts`（modelBoxes, L463）と `src/world/mesher.ts`（除外範囲）にあり修正していません（根本原因として報告）。

## 変更ファイル一覧（このキット分）
- `src/systems/simulation.ts`（落下ブロック 20TPS）
- `src/render/vanillaModelDefs.ts`（変換・UV表・定義修正・faces/grow 対応・dragon_head 定義はドラゴンキット）
- `src/render/vanillaMobBuilder.ts`（レンダラ scale 表、子どもの変換、鞍、ブリーズ、毛の色、ウマの子の脚）
- `src/render/vanillaTextures.ts`（組込みテクスチャ接続、パス修正、ウマ模様・村人 type レイヤー）
- `src/render/entityTextures.ts`（新規、公式エンティティテクスチャ 140 枚）
- `src/render/blockEntities3d.ts`（チェスト/ベルのブロック空間化、蓋の向き）
- `src/entities/mobs.ts`（子どもの変換・騎乗部品・目の高さ・鞍の色・バッチ処理の bone 維持）
- `src/systems/combatRules.ts`（スライム当たり判定、目の高さ表）
- `src/game/data.ts`（ブロック面テクスチャ割当）
- ドラゴンキット分（`src/render/dragonDeathFx.ts` 新規、`enderDragonModel.ts`、`entities3d.ts`、`engine.ts`、`survival.ts`、`mobs.ts` の一部）は REPORT-dragon-remainder.md

## 成果物
- zip：`minecraft-121-integrated-round27-fullsuite-dragon-20261119.zip`、**443 エントリ**（ベース 441＋新規2）、dist/・node_modules・.git を除く全ツリー、ローカル SHA-256 `8cb8c2511ef6c4f47c0a99e0ae6af7358aa046222dfd96d682ddcf33f17e6888`（3,287,763 bytes）。
- **Drive へのアップロードとダウンロードバック SHA-256：未確認**。Drive コネクタの1回あたりの上限（ファイル約3.1MB）を超えたため送信されていません。配送方法をご指示ください。
