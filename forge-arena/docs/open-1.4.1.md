# Terrain Open 1.4.1 運営記録

公開画面は `/`、旧フェーズ検証画面は `/diagnostics.html`。提出単位は機体 JSON 1 ファイル。設計の例は [Atlas](../fixtures/open/Atlas.json)、[Kestrel](../fixtures/open/Kestrel.json)、[Swift](../fixtures/open/Swift.json)。OS や表示 FPS は得点に使わない。

## 走行実験

起点 99d4b55 の既存 33 ケースを再実行。全件が監査内でも、完走は lab-flat の 2 件と offset（seed 20261214）の 1 件だけ。20 件は累積境界違反 120 tick、10 件は全 collider の落下。lab-endurance はそもそも完走判定がなく、直進制御では折返しができない。33 件は単一構造の物理監査であり、完走率の母集団としては偏る。

- 基準機の練習走行で 2.0 m 地点の横位置はほぼゼロ。10.4 m で +0.31 m、19.9 m で +1.08 m、27.3 m で +1.71 m。車幅を含めると境界に達する。段差コースでは 14.7 m から後退し、横位置が +1.43 m、+2.65 m と増えた。平地での完走と障害後の逸脱を切り分けた。
- 駆動指令はトルク上限の割合。0.75 を速度の指定とみなせない。練習と既定 5 コースの同じ車体で、元の制御は 0/6。操舵ゲインを 1.5、横ずれゲインを 0.45、上限を 0.5、出力を 0.5 にした比較でも 0/6。各車輪の実周速と目標の差を取り、ヨー角速度で操舵を減衰する Atlas 3 は 5/6。offset の失敗は残る。目標を上げると段差後の姿勢回復が間に合わず、同じ構造でも成績が落ちる。
- 条件を固定した [全90件](../fixtures/open/calibration.json) は車体長・幅・材質・車輪・モーターの異なる 3 機体 × 目標 3、3.5、4 m/s × 5 コース × 2 seed。校正 1 の完走数は順に Atlas 8、Kestrel 10、Swift 6、速度別に 14、6、4。検証 102 は Atlas 11、Kestrel 8、Swift 4、速度別に 10、7、6。軽量 Swift は 577 cr で効率に利点がある一方、校正で 3 件が時間切れ。大型 2 種は 810 / 879 cr。全パーツの優劣や最適解の不存在までは証明していない。
- 基準値は校正完走分のみで決定。15 秒、1,800 J。20% 改善の単独効果は基準点で時間 +1.667 点、消費 +1.111 点。校正の完走得点は 64.724–73.054、独立検証は 63.201–74.019。全 90 走で最大正残差は 0.139146 J/tick 未満、走行全体 0 J、電池超過 0 J、ギア最大 0.000910 J 未満、累積 0.001072 J 未満。異常終了は 0 件。障害高さ・コース幅・外形判定・誤差上限の変更なし。
- 別の速度制御で grip の tick 696 に後輪が逆回転。16 分割でも負のギア損失が 0.001086 J に達した。OPEN で 32、64 分割を追加し、同じ入力が 0.0001694 J 以下で tick 1117 のコースアウトまで到達。異常を 0 点に置換しない。速度を競う本番のほか、LAB 静止耐久は 72,000 tick、1,200.000000001474 J、精算 72,000 回、TIME_LIMIT、採点なし。

## 主催者の再計算

main の大会対象 commit を全提出で共通にする。Linux x64 で forge-arena に移動して実行する。

```sh
npm ci
npx playwright-core install --with-deps chromium
npm run build
npm run --silent adjudicate -- fixtures/open/Atlas.json fixtures/open/Kestrel.json fixtures/open/Swift.json > open-results.json
```

競技受付時は引数を実際の提出原本に変更する。1 提出でも異常・重複・照合失敗があれば順位確定を止め、事由を確認して再実行する。主催者は端末のローカル順位やダウンロードした点数を受理しない。出力の entryId は原本 SHA-256。official-recomputed は主催者の再計算手順を示し、電子署名ではない。公開サイトはアカウントや得点サーバーを使わない。端末の比較表はページ内で保持し、結果ファイルは明示的に保存・再検証する。

## 再現試験

```sh
npm run typecheck
npm test
npm run e2e:open
FORGE_V14_ENGINE_TEST=simd OPEN_ENDURANCE=1 npx vitest run tests/p2/open-calibration.test.ts
for f in Atlas Kestrel Swift; do
  FORGE_V14_ENGINE_TEST=simd OPEN_FRAME=$f npx vitest run tests/p2/open-calibration.test.ts -t reproduces
done
FORGE_V14_ENGINE_TEST=simd FORGE_ENERGY_REFINEMENT_RESEARCH=1 npx vitest run tests/p2/v14-energy-refinement-research.test.ts
```

WebKit の旧失敗ログは最終姿勢の Z が −1.99959 m と −31.45924 m。描画バッファ返却待ちで終端を欠落させる経路を修正した。SIMD 側で先頭バッファを返却しないブラウザ試験を追加し、最終 tick と姿勢、全テレメトリ、結果を別々に確認する。OPEN の再走は実行エンジンの組と WASM ハッシュも固定。旧 v1.4 の互換検証は既知の組のみ許す。

ソフトウェア描画環境で目標 60 FPS は未達。初回の Chromium SwiftShader で Swift 3.1、比 15、平地高速走行は 1,557 tick、転送 48 枚 6,720 bytes、59 draw calls、7,816 triangles、JS ヒープ 24.5 MB、約 15.6 FPS。視野・シャドウ範囲を調整し、同じ走行の描画サンプルで 47 calls、7,392 triangles を観測。操作・描画更新の停止から 1.5 秒で連続描画を休止する。描画フレーム欠落は物理ステップを削らない。仮想 GPU の計測を実機値としない。実機 iOS / Android の 10–30 分熱負荷、実 GPU 時間と全合法構造での 1.5 ms / 3 ms 達成は未認定。
