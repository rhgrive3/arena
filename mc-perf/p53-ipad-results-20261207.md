# P53 — iPad 実機計測（2026-12-07）

対象: `perf/p53-anim-upload` のソースをビルドし、専用プレビュー（minecraft-121-p53）にデプロイして計測。
生データ: `p53-ipad-measurement-20261207.json`（?debug のエクスポートそのもの）。

## 条件
- 端末: iPad（iPadOS 18.7、Safari 27.0）、画面 744×1133、描画 1274×777 @ pixelRatio 1.125
- 場面: オーバーワールド、frozen_ocean、飛行中、チャンク読み込み継続中（中盤で queue 33）＝安定後の静止計測ではない
- 記録: 2026-12-07 01:34:39〜01:36:36 JST、1,017 フレーム

## 結果
- FPS: 18.17
- CPU: 平均 15.71 ms（p50 14 / p95 28）
- GPU: 平均 39.55 ms（p50 37.90 / p95 56.51）※GPUタイマ取得可
- render-submit: 平均 3.01 ms（p95 5）
- atlas-and-resolution: 平均 0.03 ms
- gameplay-and-ticks: 平均 10.25 ms
- draw calls: 282 / triangles: 413,299（中盤フレーム）
- フレーム間隔: 平均 55.03 ms、>50 ms が 659/1016

## 所見
- P53 が狙ったアトラス転送まわり（atlas-and-resolution、render-submit）は実機でも軽い（0.03 ms / 3.01 ms）。R52 実機ログの render-submit 15.52 ms とは別水準。
- 現在のボトルネックは GPU 約40 ms。場面が読み込み中・飛行中のため、安定シーンでの再計測が別途必要。
