# FORGE ARENA — P0 ブラウザ検証コンソール起動・実行ガイド

本書は `FORGE_ARENA_design_v1.3.md`（1節・2.1節・10.3節・10.4節・11節・12節・14.1節・14.4節）に基づく **P0 ブラウザ物理適合・決定性検証コンソール** の起動、ベンチマーク実行、JSON出力手順をまとめたものである。

物理計算（`@dimforge/rapier3d-deterministic@0.21.0` WASM）は **ブラウザ内の Web Worker（WebGL 非依存）** 上で完結し、Node を採点・実行の前提としない。

---

## 1. 前提環境

- Node.js 20+ / npm（ローカル開発サーバー・ビルド用）
- ES Module Worker および WebAssembly 対応ブラウザ（Chrome / Firefox / Safari 等）
- 自動E2E実行時のみ Chromium（例: `/usr/bin/chromium`）および `playwright-core`

## 2. 開発サーバーでの起動（ローカル開発 / Termux）

リポジトリルート（`forge-arena/`）で以下を実行する。

```bash
npm ci
npm run dev:web
```

Termux など同一LAN上のスマホ実機からアクセスする場合は、`--host` を付与して起動する。

```bash
npm --workspace=apps/web run dev -- --host 0.0.0.0 --port 5173
```

ブラウザで表示された URL（例: `http://localhost:5173`）を開くと、Web Worker が `@dimforge/rapier3d-deterministic` WASM を自動初期化し、ステータスが `READY` になる。

## 3. 本番ビルドとプレビュー起動

```bash
npm run build:web
npm --workspace=apps/web run preview
```

既定では `http://127.0.0.1:4173` で配信される。

## 4. ブラウザでの P0 試験実行と JSON ダウンロード

1. コンソール上部のステータスが `READY` になったことを確認する（`WebGL 非使用`、`rapier3d-deterministic` バージョン、WASM 初期化時間が表示される）。
2. **「P0 全ゲート実行」** をタップまたはクリックする。
   - URL に `?autorun=1` を付与して開くと初期化完了後に自動実行される。
3. Web Worker 内で以下の P0 ゲートが順次実行される。
   - **物理適合**: `PH01`（自由落下・60/120/240Hz 1次収束・誤重力負例）、`PH02`（非対角複合剛体の質量/COM/慣性読戻し・回転応答）、`PH04`（摩擦斜面 `atan(μ)±2°`）、`PH05`（孤立衝突・運動量保存）、`PH06`（ヒンジ/直動拘束）、`PH14`（48剛体/160 collider/47関節 最大境界負荷）
   - **API Probe**: `PROBE_TRIMESH`（`FIX_INTERNAL_EDGES` 有効/無効および材質境界比較）、`PROBE_BRAKE`（`ForceBased` 受動ブレーキの散逸・ゼロ交差防止・保持/滑り）、`PROBE_CHECKPOINT`（`takeSnapshot` / `restoreSnapshot` の handle 再取得およびビット一致）
   - **決定性・性能**: `CF01`（同一 Web Worker 10回実行 SHA-256 完全一致）、`PERF_P0`（小規模/最大48剛体の external tick p50/p95/p99、snapshot/restore p50/p95/p99、メモリ情報）
4. 完了後、**「結果JSONダウンロード」** を押すと、`forge-arena-p0-report-<runId>.json`（12節 `bench` 仕様準拠）が保存される。
5. 自動テスト・診断用途では、`window.__FORGE_P0_REPORT__` から同じ構造化 JSON オブジェクトを取得できる。

## 5. 実ブラウザ（Chromium）自動 E2E 検証

以下のコマンドで `vite build` → `vite preview` → `/usr/bin/chromium` + `playwright-core` による実ブラウザ Web Worker 実行を一括検証し、結果を `docs/p0/browser-p0-report.json` に保存する。

```bash
node tests/e2e/run-browser-p0.mjs
```

E2E スクリプトは以下を自動検証する。

- コンソールエラー 0 件・ページエラー 0 件
- WebGL `<canvas>` 非生成（WebGL 非依存の証明）
- 全 P0 必須ゲート `PASS`（`FAIL` / `NOT_RUN` が 0 件）
- JSON ダウンロード動作と `runId` 一致
- デスクトップ（`1280×800`）およびモバイル（`390×844`）での水平はみ出し 0 px・タッチターゲット 44 CSS px 以上

## 6. 検証済み環境と未検証端末の明記（2.1節・14.4節）

| 環境 / 端末 | 検証状態 | 備考 |
|---|---|---|
| Linux Headless Chromium (`/usr/bin/chromium`) | **検証済み** | `tests/e2e/run-browser-p0.mjs` で実測・`docs/p0/browser-p0-report.json` に記録 |
| デスクトップ Firefox | **未検証** | 本環境未導入のため未測定 |
| デスクトップ Safari / WebKit | **未検証** | macOS / WebKit 実機未確保のため未測定 |
| iPad mini 6 (iOS Safari) | **未検証** | 実機未測定（Playwright WebKit で代替しない） |
| Android 実機 (Nothing 系 / Chrome) | **未検証** | 実機未測定 |

未検証のブラウザ・端末での決定性（CF02）および実機フレーム時間・長時間耐久は、実機測定が完了するまで合格とみなさない。
