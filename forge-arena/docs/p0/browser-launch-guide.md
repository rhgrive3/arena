# FORGE ARENA — P0 ブラウザ検証コンソール起動・実行ガイド

本書は `FORGE_ARENA_design_v1.3.md`（1節・2.1節・10.3節・10.4節・11節・12節・14.1節・14.4節）に基づく **P0 ブラウザ物理適合・決定性検証コンソール** の起動、ベンチマーク実行、JSON出力、および補助監査コマンドの手順をまとめたものである。

物理計算（`@dimforge/rapier3d-deterministic@0.21.0` WASM）は **ブラウザ内の Web Worker（WebGL 非依存）** 上で完結し、Node を採点・実行の前提としない。

---

## 1. 前提環境

- Node.js 18.20+ / 20+ および npm（ローカル開発サーバー・ビルド・テスト用）
- Python 3.11+ / NumPy（WASM 決定性監査・独立物理オラクル実行用）
- ES Module Worker および WebAssembly 対応ブラウザ（Chrome / Firefox / Safari 等）
- 自動 E2E 実行時のみ Chromium（例: `/usr/bin/chromium`）および `playwright-core`

## 2. 開発サーバーでの起動（ローカル開発 / Termux）

リポジトリルート（`forge-arena/`）で以下を実行する。

```bash
npm ci
npm run dev
# または npm run dev:web
```

同一 LAN 上のスマホ実機等からアクセスする場合のみ明示的に `--host` を付与する（通常開発時は `127.0.0.1` バインドを既定とし、DNS リバインディング保護を維持する）。

```bash
npm --workspace=apps/web run dev -- --host 0.0.0.0 --port 5173
```

ブラウザで表示された URL（例: `http://127.0.0.1:5173`）を開くと、Web Worker が `@dimforge/rapier3d-deterministic` WASM を自動初期化し、ステータスが `READY` になる。

## 3. 本番ビルドとプレビュー起動

```bash
npm run build
npm run preview
```

既定では `http://127.0.0.1:4173` で配信される。

## 4. ブラウザでの P0 試験実行と JSON ダウンロード（全 15 必須ゲート）

1. コンソール上部のステータスが `READY` になったことを確認する（`WebGL 非使用`、`rapier3d-deterministic 0.21.0`、WASM 初期化時間が表示される）。
2. **「P0 全ゲート実行」** をタップまたはクリックする（URL に `?autorun=1` を付与すると初期化完了後に自動実行される）。
3. Web Worker 内で以下の **全 15 件の必須 P0 ゲート**（`docs/p0/browser-p0-report.json` と 1:1 対応）が順次実行される。

| カテゴリ | ゲート ID | 検証内容 |
|---|---|---|
| **物理適合（6 件）** | `PH01` | 自由落下・TGS-Soft 60/120/240Hz 1 次収束・`g=9.5` 誤重力負例 |
| | `PH02` | 非対角複合剛体の質量 / COM / 慣性テンソル読戻し・回転応答 |
| | `PH04` | 摩擦斜面境界 `atan(sqrt(μa·μb)) ± 2°`・`Multiply` ルール検証 |
| | `PH05` | 孤立衝突・運動量保存（`e=0.05` / `e=1.0` / ゼロ運動量） |
| | `PH06` | ヒンジ / 直動拘束アンカーずれ（`≤ 2 mm`）・限界超過検証 |
| | `PH14` | 最大境界負荷（48 剛体 / 160 collider / 47 関節 + TriMesh + 駆動, 240 ticks） |
| **API / 物理 Probe（7 件）** | `PROBE_TRIMESH` | `FIX_INTERNAL_EDGES`（144）有効/無効の球・円柱転動および材質境界比較 |
| | `PROBE_BRAKE` | `ForceBased` 受動ブレーキの散逸・ゼロ交差防止・保持/滑り検証 |
| | `PROBE_CHECKPOINT` | `takeCheckpoint` / `restoreCheckpoint` のハンドル再取得・イベント・ビット完全一致 |
| | `PROBE_IMPLICIT_DRIVE` | 6.2 節陰的結合駆動（M400 `ratio=20`, 60 substep 収束・24V 制約・エネルギー収支） |
| | `PROBE_CCD_STEP` | 車輪 `0.08 m` 段差通過および 200 m/s 10 mm 壁の CCD トンネリング防止（負例含む） |
| | `PROBE_ANGVEL_CLAMP` | Rapier 0.21 内部角速度ハードクランプ `π/(4·δ) ≈ 188.4954 rad/s` 実測特性化 |
| | `PROBE_WORKER_POOL` | 10.4 節 4 バッファ `TransferableBufferPool` の実デタッチ/回収・整列・旧 epoch/runId 拒否 |
| **決定性・性能（2 件）** | `CF01` | 同一 Web Worker 10 回連続実行（120 ticks）の軌跡・状態・snapshot SHA-256 完全一致 |
| | `PERF_P0` | 小規模 / 最大 48 剛体の外部 tick p50/p95/p99・snapshot/restore p50/p95/p99・WASM メモリ計測 |

4. 完了後、**「結果JSONダウンロード」** を押すと、`forge-arena-p0-report-<runId>.json`（12 節 `bench` 仕様準拠）が保存される。
5. 自動テスト・診断用途では、`window.__FORGE_P0_REPORT__` から同じ構造化 JSON オブジェクトを取得できる。

## 5. 自動検証・監査・ベースライン生成コマンド

リポジトリルート（`forge-arena/`）から以下のコマンドを実行できる。

```bash
# 1. WASM バイナリ全関数 LEB128 決定性監査（0 SIMD / 0 Relaxed SIMD / 0 Atomics）
npm run audit:wasm

# 2. Python 独立物理オラクル自己検証
npm run verify:oracle

# 3. 実ブラウザ（Chromium）自動 E2E 検証（--write-report で docs/p0/browser-p0-report.json を更新）
node tests/e2e/run-browser-p0.mjs
node tests/e2e/run-browser-p0.mjs --write-report

# 4. Node 性能ベースライン計測（WRITE_PERF_BASELINE=1 で docs/p0/perf-baseline.json を更新）
WRITE_PERF_BASELINE=1 npx vitest run tests/perf/p0-benchmark.test.ts
```

`tests/e2e/run-browser-p0.mjs` は以下を自動検証する。

- コンソールエラー 0 件・ページエラー 0 件
- WebGL `<canvas>` 非生成（WebGL 非依存の証明）
- 全 15 件の P0 必須ゲート `PASS`（`FAIL` / `NOT_RUN` が 0 件）
- Worker 再起動・協調 abort・JSON ダウンロード動作と `runId` 一致
- デスクトップ（`1280×800`）およびモバイル（`390×844`）での水平はみ出し `0 px`・タッチターゲット `44 CSS px` 以上

## 6. 検証済み環境と未検証端末の明記（2.1節・14.4節）

| 環境 / 端末 | 検証状態 | 備考 |
|---|---|---|
| Linux Headless Chromium 156 (`/usr/bin/chromium`) | **検証済み** | `node tests/e2e/run-browser-p0.mjs --write-report` で 15/15 PASS・`docs/p0/browser-p0-report.json` に記録 |
| デスクトップ Firefox | **未検証** | 本環境未導入のため未測定 |
| デスクトップ Safari / WebKit | **未検証** | macOS / WebKit 実機未確保のため未測定 |
| iPad mini 6 (iOS Safari) | **未検証** | 実機未測定（Playwright WebKit で代替しない） |
| Android 実機 (Nothing 系 / Chrome) | **未検証** | 実機未測定 |

未検証のブラウザ・端末での決定性（CF02）および実機フレーム時間・長時間耐久は、実機測定が完了するまで合格とみなさない。
