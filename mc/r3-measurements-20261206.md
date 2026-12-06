# R3（性能ライン ラウンド5）実機計測結果 — 2026-12-06

対象: mc/minecraft-121-r3-gpu.zip（R2ベース＋GPU最適化9ユニット）
計測端末: iPad（Safari、High品質、?debugパネル）

## R3 実機計測

### ユーザー実機・移動中（r3perfプレビュー、約68秒、719フレーム、チャンク読み込み継続中）
- FPS: 10.49
- CPU: 平均 35.11 ms
- GPU: 平均 42.57 ms / p95 58.98 ms（R50実機の42.35 msとほぼ同じ＝GPU時間は動かず）
- render-submit: 平均 16.44 ms
- draw calls: 平均 254 / triangles: 平均 約42.7万
- 解像度 1416×822 @ pixelRatio 1.25、全フレーム間隔 >50 ms

### メイン側・静止（r3perfプレビュー、新規ワールド、森・夜、キュー安定後 約2分）
- FPS: 17.5
- CPU: 20.5 ms / frame P95: 122 ms
- render-submit: 14.0 ms
- draw calls: 636 / triangles: 2,194,620（R2計測時より重いシーン）
- chunks 489 / queue 0

## 比較: R2 静止（iPad、サバンナ、キュー安定後 約2分）
- FPS: 14.8 → 17.4
- CPU: 21.6 → 17.3 ms
- render-submit: 6.0 → 5.0 ms（R50実機の5.21 msと同水準）
- draw calls: 618 → 584 / triangles: 1.52M → 1.34M

## 判定
- R3の render-submit は 14〜16.4 ms で、R2の 5〜6 ms から悪化（回帰シグナル）。原因の切り分けは未実施。
- GPU時間はR50比で改善なし。draw call削減の主張は同条件比較では未確認。
- シーンが異なるためFPSの単純比較は不可。R3は未採用。
