# REPORT — dragon-remainder-1.21.1（エンダードラゴン残部品4点）

fullsuite-appearance-verify と同一セッションで続けて作業したため、そちらの修正済みツリーの上に実装し、成果物 zip は両キット共通の1つです（README の指示どおり。ドラゴンの「報告のみ」除外は本4課題の範囲に限り解除）。
ベース：同フォルダの `minecraft-121-integrated-round27-20261119.zip`（ダウンロードして SHA-256 `d625521c…` 一致を確認。旧 `minecraft-121-fixed.zip` は不使用）。
同梱物の照合：`dragon_exploding.png`・`dragon_eyes.png` は公式 client jar（sha1 `30c73b1c…` 照合済み）の `textures/entity/enderdragon/` とピクセル 65,536/65,536 で完全一致。`dragon_exploding.png` の sha1 は `07ca730f7101f7ed7023fb54defe1f3c90701dc5`（同梱品＝jar）。
仕様の根拠は公式 jar を Mojang マッピングで名前解決して Vineflower 1.10.1 でデコンパイルしたソース（行番号はそのデコンパイル結果）。

## 課題1：死亡演出
### バニラ仕様
- `EnderDragon.tickDeath`（EnderDragon.java L541–584）：毎tick `dragonDeathTime++`。180〜200tick は毎tick EXPLOSION_EMITTER を (±4, 2±2, ±4) のランダム位置に1つ。XP は total=12000（初回撃破）/500 として、150tick 超かつ 5 の倍数で floor(total×0.08)、200tick で floor(total×0.2)。1tick目に globalLevelEvent 1028（LevelRenderer L2375–2397：ENDER_DRAGON_DEATH 音、音量5）。毎tick `move(0, 0.1, 0)` で上昇。200tick で `EndDragonFight.setDragonKilled` → 除去。
- `EndDragonFight.setDragonKilled`（L363–379）：ボスバー非表示、`spawnExitPortal(true)`（ポータル活性化）、`spawnNewGateway()`、初回のみポディウム最上部にドラゴンの卵。最終爆発（ブロック破壊やダメージを伴う爆発）はバニラに無い（爆発は 180〜200tick の EXPLOSION_EMITTER パーティクルのみ）。
- 光線 `EnderDragonRenderer.renderRays`（L91–130、呼出し L69–76）：t=(dragonDeathTime+partial)/200、本数 floor((t+t²)/2×60)（最大60）、RandomSource.create(432)、各光線ごとに pose へ rotationXYZ(r,r,r).rotateXYZ(r,r,r+t·π/2) を累積乗算、長さ r×20+5+fade×10・幅 r×2+1+fade×2（fade=clamp((t−0.8)/0.2)）、中心頂点は白でアルファ 1−fade、外周は 0x00FF00FF（マゼンタ・アルファ0）の三角形3枚。描画方式は `dragonRays`（lightning シェーダ、SRC_ALPHA/ONE 加算、色のみ）→ `dragonRaysDepth`（深度のみ）。原点は translate(0,−1,−2)（反転後のモデル空間）。

### 実装
- 死亡時にドラゴンを即時除去していたのを、`MobManager.kill` から 200tick の死亡シーケンス（`tickDragonDeath`、20Hz 固定tick）に置換。上昇・パーティクル・XP 分割・死亡音・200tick でのポータル/ゲートウェイ/卵（既存 `handleDragonDefeated`）をバニラどおりに。初回撃破の XP がベースでは 12,000＋11,500＝23,500 と二重に入っていた不具合も解消（engine.ts の上乗せ分を削除）。
- 光線：`src/render/dragonDeathFx.ts`（新規）に java.util.Random 互換 LCG（Java の `new Random(432).nextFloat()` 5値と完全一致を実測）と renderRays の頂点生成を移植。加算色パス＋深度パスの2メッシュ。ドラゴンのリグの translate(0,−1.501,0) 段に子として配置（`enderDragonModel.ts` に rays を追加）。

### Engine 実測（MobManager 実体、dt=0.05）
- 死亡シーケンス 200tick、`onDragonDefeated` 呼出しは 200tick 目、上昇量 tick50:+5.00 / tick100:+10.00 / tick199:+19.90。
- 光線本数 tick50:9 / tick100:22 / tick160:43 / tick199:59（式どおり。t=1 で 60）。
- XP 11回・合計 12,000、初回支給 tick155。死亡音 tick1。爆発パーティクル 180〜200tick。
- ポータル活性化・卵：既存処理が 200tick で呼ばれることを確認（ブロック設置そのものの Engine 実測は未確認）。

## 課題2：爆発テクスチャ（dragon_exploding.png）
### バニラ仕様
`EnderDragonRenderer.render` L55–65：dragonDeathTime>0 の間は、頂点アルファ = dragonDeathTime/200 で `RenderType.dragonExplosionAlpha(dragon_exploding.png)` を描画（`rendertype_entity_alpha.fsh`：`if (color.a < vertexColor.a) discard;` 出力は exploding の色）し、続けて `DECAL`（dragon.png、深度一致）で同じ断片に dragon.png を重ねる。対象区間は死亡1tick目〜200tick（全区間、閾値が 0→1 に上がる）。目のレイヤー（EYES）は従来どおり。
### 実装
`makeDragonDeathMaterial`（dragonDeathFx.ts）：dragon のマテリアルを複製し、フラグメントで exploding テクスチャのアルファ < 進行度なら discard、dragon.png が不透明（≥0.1）ならその色、透明なら exploding の色（＝2パスの合成結果を1パスで再現）。`setEnderDragonDeath` が死亡中にマテリアルを差し替え `uDeath = dragonDeathTime/200` を設定（`enderDragonModel.ts` の変更はこの差し替えと rays の追加のみ。モデル本体は未変更）。
### 確認
同梱 dragon_exploding.png を `DRAGON_EXPLODING_PNG` として組込み（埋め込んだ PNG は同梱ファイルと同一バイト列、jar とピクセル完全一致）。Engine 実測で uDeath tick1:0.005 / tick50:0.250 / tick100:0.500 / tick160:0.800 / tick199:0.995。シェーダの GPU 描画結果（スクリーンショット）は未確認。

## 課題3：エンドクリスタルの回復ビーム
### バニラ仕様
- `EnderDragon.checkCrystals`（L389–413）：1/10 の確率で 32 拡張範囲内の最寄りクリスタルを nearestCrystal に、10tick ごとに HP+1。
- `EnderDragonRenderer.render` L79–86 → `renderCrystalBeams`（L132–）：ドラゴン位置＋(0,2,0) から、(クリスタル位置 − ドラゴン位置) ＋ (0, `EndCrystalRenderer.getY`) へ。8角の筒、ドラゴン側は半径 0.75×0.2・黒、クリスタル側は半径 0.75・白、`entitySmoothCutout(end_crystal_beam.png)`、UV u=i/8、v は −t×0.01 から 長さ/32 − t×0.01（t=tick+partial）。getY = ((sin(t×0.2)/2+0.5)²+…)×0.4 − 1.4。
- 再召喚：`EndCrystalRenderer.render` は beamTarget があれば目標ブロック中心からクリスタルへ同じ筒を描く。`DragonRespawnAnimation`：START（全クリスタル→(0,128,0)）→ PREPARING_TO_SUMMON_PILLARS（100tick、0/50/51/52/95〜99 で ENDER_DRAGON_GROWL＝event 3001）→ SUMMONING_PILLARS（柱ごと 40tick：0 で柱頂上 (x,h+1,z) へビーム、39 で柱再生成と威力5の爆発）→ SUMMONING_DRAGON（0 で (0,128,0) へ、1〜4・80〜99 で咆哮、100 でクリスタルが威力6・ブロック破壊なしで爆発・消滅）→ END（新しいドラゴン）。`EndDragonFight.respawnDragon`（L504–522）で開始時にポータル非活性化。
### 実装
- 既存の回復ビーム（加算合成の円柱2本・固定色）を、`buildCrystalBeam/updateCrystalBeam`（dragonDeathFx.ts）によるバニラの筒・頂点色・UVスクロールに置換。ビームテクスチャ `end_crystal_beam.png`（16×256）は client jar から抽出して埋め込み。
- 再召喚：ベースは4つ置いた瞬間に即再召喚だったのを、`MobManager.beginDragonRespawn` のステートマシン（上記 tick 表）と各クリスタルのビームに置換（`survival.ts checkDragonRespawn` から起動）。
### Engine 実測
- 回復ビーム：表示 true、ドラゴン側半径 0.15・クリスタル側 0.75、筒の長さ＝ドラゴン→クリスタル(+getY) の距離（wolf-leftovers D14 をこの式に直した一時コピーで PASS）。
- 再召喚：preparing@0 → pillars@101 → dragon@502 → END@603（tick）、120tick 目のビーム表示 true・目標 [42, 95, 0]（柱頂上）、儀式クリスタル残数 0。
- 未実装：柱の再生成（END_SPIKE 地物の再配置、ワールド生成コード＝除外範囲 src/world 依存）。柱位置での爆発はパーティクルと音のみ。

## 課題4：ドラゴンの頭
### バニラ仕様
- 優先順位：頭類は `StandingAndWallBlockItem`（BlockItem）で、ブロックを指していれば `useOn` で設置。`Equipable` の装着はブロックを指していない時の `use` のみ。
- `DragonHeadModel`（同梱 java）：head（upper_lip/upper_head/scale×2/nostril×2、256×256）＋ jaw (0,4,−8)。`setupAnim`：jaw.xRot=(sin(anim×π×0.2)+1)×0.2。renderToBuffer で translate(0,−0.374375,0)・scale 0.75。
- 着用：CustomHeadLayer で scale(1.1875,−1.1875,−1.1875)・translate(−0.5,0,−0.5)、SkullBlockRenderer.renderSkull（yRot 180）。
### 実装
- 優先順位の不具合を一般規則で修正（`survival.ts useItem`：ブロックを指していて手持ちがブロックとして設置可能なら装着しない。頭・頭蓋骨・くり抜かれたカボチャ共通）。
- 着用描画：ベースは単色の 0.54 立方体だった → DragonHeadModel 定義（`vanillaModelDefs.ts dragon_head`、公式 bake 層 dragon_skull#main と面・UV 42/42 一致）と dragon.png（組込み）で描画、変換は上記の合成（一様 0.890625 倍、頭の支点から 0.44457 上）、顎は anim=0 の開き 0.2。
### Engine 実測
- 石を指して右クリック：useItem は装着せず false（→設置処理へ）、頭装備 null。何も指さず右クリック：装着 true、頭装備 dragon_head。
- **未確認／未実装（除外範囲が原因）**：設置後の床置き16方向・壁掛け形状・当たり判定（バニラ SkullBlock は box(4,0,4,12,8,12)、クローンは `src/world/shapes.ts` L95 の HEAD=[3,0,2,13,11,14]/16）、レッドストーンでの口の開閉アニメーション（`SkullBlockEntity` の animationTickCount）。設置された頭の形状と描画は `src/world/mesher.ts` L1635 の静的メッシュ、当たり判定は shapes.ts にあり、いずれも除外範囲のため変更していません。着用時の描画の画面上の見え方（スクリーンショット）は未確認。

## 修正後の確認（最終ツリー実測）
tsc 0、進捗 123/123、モデル監査 312/312（元310＋dragon_head 定義の2）、living-world 19/19、render-batching 11/11、OWスポット 8,353,771（SHA c95493e9…）、Nether 389,038（SHA fd8e8639…）、src/world 集約 `45dadbb7ebe443e7…`（無変更）。本課題で落ちたテスト（m4-mobs M4-8：即死前提、wolf-leftovers D14：旧ビーム寸法前提）はテスト側の前提がバニラと異なるため src は曲げず、バニラ前提に直した一時コピーで確認（D14 PASS、M4-8 はドラゴン由来 XP 12,000・撃破フラグ true）。

## 変更ファイル一覧（本キット分）
- `src/render/dragonDeathFx.ts`（新規：LCG、光線、死亡マテリアル、クリスタルビーム、getY、テクスチャ2枚）
- `src/render/enderDragonModel.ts`（rays グループ追加と死亡時のマテリアル差し替え関数のみ。パーツ・UV・姿勢は無変更）
- `src/entities/mobs.ts`（死亡シーケンス、ビーム置換、再召喚ステートマシン）
- `src/game/engine.ts`（初回撃破 XP の二重加算削除）
- `src/game/survival.ts`（頭の設置優先、再召喚の開始）
- `src/render/entities3d.ts`（着用ドラゴンの頭）
- `src/render/vanillaModelDefs.ts`（dragon_head 定義）、`src/render/vanillaTextures.ts`・`src/render/entityTextures.ts`（dragon.png の参照）

## 成果物
- zip：`minecraft-121-integrated-round27-fullsuite-dragon-20261119.zip`、**443 エントリ**、ローカル SHA-256 `8cb8c2511ef6c4f47c0a99e0ae6af7358aa046222dfd96d682ddcf33f17e6888`。
- **Drive へのアップロードとダウンロードバック SHA-256：未確認**（Drive コネクタの1回あたりのファイル上限 約3.1MB を超え、送信されていません）。
