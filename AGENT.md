# AGENT.md — rhgrive3/arena 作業ガイド

エージェント（Claude Code ほか）がこのリポジトリで作業するときの前提・ツール・ルール。
実測日: 2026-12-06（Kaggle ノートブック環境、復元後セッション）。

## リポジトリと作業場所

- リポジトリ: `/kaggle/working/arena`（`rhgrive3/arena`）。主に配布用 ZIP とハンドオフ資料を置く場所で、ソースツリーそのものは ZIP の中にある。
- 作業用の展開先: `/kaggle/working/work/<名前>/`。ZIP はここへ展開して作業し、リポジトリ内では展開しない。
  - `work/mc-current/` = `mc/minecraft-121-fixed.zip` を展開したもの。`npm install` と `npm run build` が通ることを確認済み（Vite 7 + React 19 + three 0.187、出力は `dist/index.html` の 1 ファイル）。
- `mc/minecraft-121-fixed.zip` が現行のリリース。**明示的に頼まれない限り上書きしない。** 成果物は別名の ZIP にする。
- 性能改善の作業内容は `minecraft-performance-handoff-r52.md` に書いてある。本体アーカイブ `minecraft-performance-handoff-r52.zip` はリポジトリに入っていないので、ユーザーから受け取って SHA-256 を確認してから使う。

## 使うツール（実測済み）

| ツール | バージョン | 用途・メモ |
|---|---|---|
| ripgrep `rg` | 15.2.0 | テキスト検索。grep より先にこれを使う |
| ast-grep `ast-grep` | 0.51.3 | 構文を見た検索や書き換え（TS/TSX）。**`sg` は使わない**（`/usr/bin/sg` は別物の shadow-utils の sg） |
| GitHub CLI `gh` | 2.63.2 | PR、issue、push。認証は `gh auth status` で確認する |
| Claude Code `claude` | 2.1.337 | — |
| Playwright（Python） | 1.65.3 / Chromium 159.0.8154.6 | ヘッドレスでの実行、計測、スクリーンショット。後述の GPU フラグを付ける |
| ccusage | 20.1.2 | トークン使用量とコストの確認（`ccusage daily`） |
| Spector.js | spectorjs 0.9.33（npm グローバル） | WebGL のフレームキャプチャ。ページに注入して使う（後述） |
| rtk（rtk-ai/rtk） | 0.49.0 | コマンド出力を圧縮してトークンを減らす。Claude Code にはグローバルの PreToolUse hook（`rtk hook claude`）で組み込み済みで、Bash のコマンドは自動で `rtk ...` に書き換わる。出力が空や壊れていて使えない時だけ `rtk bypass <cmd>` で生の出力を見る。節約量は `rtk gain` で確認 |

### MCP（`claude mcp list` で Connected を確認済み）

- **Context7**: ライブラリのドキュメント（three.js、Vite、Playwright など）。API を推測で書かず、ここで確認する。
- **Chrome DevTools**: ブラウザの操作、パフォーマンストレース、コンソールやネットワークの確認。
- **Exa**: Web 検索と取得。キーなしのホスト型なのでレート制限がある。必要な時だけまとめて使う。

## ブラウザ / GPU 計測

GPU は Tesla T4。ANGLE（Vulkan）で WebGL2 が実 GPU 上で動く。
GPU タイマー拡張 `EXT_disjoint_timer_query_webgl2` は、**次のフラグを全部付けたときだけ true になる**（フラグなしだと false）:

```python
from playwright.sync_api import sync_playwright
GPU_ARGS = ["--use-angle=vulkan", "--enable-gpu", "--ignore-gpu-blocklist",
            "--enable-privileged-webgl-extensions", "--enable-webgl-draft-extensions"]
with sync_playwright() as p:
    b = p.chromium.launch(args=GPU_ARGS)
```

- 計測の前に毎回、`WEBGL_debug_renderer_info` で renderer が `ANGLE (NVIDIA, Vulkan ... Tesla T4 ...)` になっていることと、タイマー拡張が取れることを確かめてログに残す。SwiftShader（ソフトウェア描画）での値は GPU の数値として扱わない。
- ここでの値は **T4 / Chromium の値で、iPad Safari の実機値ではない**。デバイスでの根拠と混ぜず、結果では「実機未検証」と明記する。
- 環境変数（`/root/tools/env.sh`）: `PLAYWRIGHT_BROWSERS_PATH=/root/tools/ms-playwright`、`LD_LIBRARY_PATH` と `VK_DRIVER_FILES` は `/root/tools/gpu-libs` を指す。シェルで動かないときは `source /root/tools/env.sh` を実行する。

### Spector.js

グローバルに入れただけでは使えない。ページ側で読み込む:

```python
page.add_init_script(path="/tools/node/lib/node_modules/spectorjs/dist/spector.bundle.js")
# ページ内: const s = new SPECTOR.Spector(); s.captureCanvas(canvas); s.onCapture.add(c => ...)
```

本番ビルドには入れない（`?debug` などのデバッグ経路か、テスト用ハーネスの中だけで使う）。

## 作業ルール

- ハンドオフ資料の制約を守る。品質を下げる、ゲームのティックを減らす、テストを弱める、のどれもしない。比較は条件をそろえて ABBA 順で各 10 回以上。数値は生データと一緒に残す。
- 未検証のことを成功と書かない。足りない根拠（実機、ピクセル一致など）は明記する。
- コミットとプッシュは頼まれた時だけ。デフォルトブランチ上ならブランチを切る。
- 環境の保存: `/root/tools/bin/save-env` で `~/tools` `~/.claude` `~/.config/gh` などを暗号化してバックアップする。Playwright のブラウザ本体はバックアップから外れるので、復元後は `python -m playwright install chromium` を実行する。
- rtk のインストール元は `cargo install --git https://github.com/rtk-ai/rtk --locked rtk`（crates.io の `rtk` は別物の Rust Type Kit）。`~/.config/rtk/` は save-env のバックアップに入らない。復元後に hook が無ければ `rtk init -g --auto-patch` を実行する。
