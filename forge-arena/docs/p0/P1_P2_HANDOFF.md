# FORGE ARENA P0 → P1/P2 引き継ぎドキュメント

- **対象リポジトリ / ブランチ**: `rhgrive3/arena`（`feat/forge-arena-p0`）、ワークスペース `forge-arena/`
- **準拠仕様**: `FORGE_ARENA_design_v1.3.md`
- **P0 判定**: **GO**（Vitest 9/9・53/53 PASS、Chromium Web Worker E2E 18/18 PASS、独立 Python オラクル 42/42 PASS、WASM フル LEB128 監査 PASS、独立敵対的レビュー Round 1 & Round 2 完了・残存 Critical/High 0 件）

---

## 1. P0 検証済み範囲 vs P1〜P3 未検証範囲の厳格な分離

P0 の検証スコープは `scope: "P0_CORE_ONLY"` に限定されており、P1 以降の機能に依存するゲートはすべて `NOT_RUN` として `docs/p0/p0-bench-chromium.json` の `deferredGates` に明記されている。

| フェーズ | 項目 / ゲート ID | 状態 | 根拠 / 備考 |
| :--- | :--- | :--- | :--- |
| **P0（完了）** | `PH01`, `PH02`, `PH04`, `PH05`, `PH06`, `PH14_MAX_SCALE_48_160`, `CF01_DETERMINISM_10X` | **PASS** | 独立フィクスチャ・Chromium Web Worker・Python オラクル 42/42 で検証済み |
| **P0（完了）** | `PROBE_TRIMESH_INTERNAL_EDGES`, `PROBE_WHEEL_STEP`, `PROBE_CCD`, `PROBE_STACKING`, `P0-MOTOR-BRAKE` (PB01–PB06), `P0-IMPLICIT-DRIVE-POC` (CS01–CS04), `PROBE_CHECKPOINT_RESTORE`, `PERF_SMALL_ROVER`, `PERF_CHECKPOINT_COST`, `PERF_AB_FAST_RAW_STEP`, `PROBE_WORKER_POOL` | **PASS** | §2.1・§6.2.4・§10.4 全プローブ検証済み（18/18 ゲート PASS） |
| **P0（完了）** | WASM 決定性監査・SBOM・依存固定 | **PASS** | `scripts/audit-wasm-determinism.py`（全 2,939 関数デコード）、`deps.lock.json`、`docs/p0/sbom.cdx.json` |
| **P1（未検証）** | `PH03`, `CF05`, `CF06`, `CF08`, `CF12` | **NOT_RUN** | 固定結合剛体マージ、有界 JSON パーサ/スキーマ、固定小数点コントローラ VM、RFC 8785 正規化が必要 |
| **P2（未検証）** | `PH07`, `PH08`, `PH09`, `PH10`, `PH11`, `PH16`, `PH19`, `PH20`, `PH21`, `PH22`, `PH25`, `PH26`, `CF11` | **NOT_RUN** | `sim-core` 統合（電源・電池枯渇・ギア/ブレーキ/バネエネルギー監査・センサ量子化・自己衝突フィルタ）が必要 |
| **P3/P4（未検証）** | `PH12`, `PH13`, `PH15`, `PH17`, `PH18`, `PH23`, `PH24`, `PH27`, `PH28`, `CF02`, `CF03`, `CF04`, `CF07`, `CF09`, `CF10`, `CF13`, `CF14` | **NOT_RUN** | コース生成・Reference Rover・スコアリング・Replay v2・3D 描画分離・オフライン入出力が必要 |

### デバイス / ブラウザ検証マトリクス（`releaseMatrixComplete: false`）

| ターゲット環境 | 状態 | 実測環境 / 未実施理由 |
| :--- | :--- | :--- |
| **Desktop Chromium** | **PASS (`verified`)** | Linux x86_64 `/usr/bin/chromium` `156.0.8078.114` (`HeadlessChrome/156.0.0.0`), WebGL 無効, Web Worker, 5 ビューポート + 44px タッチターゲット検証済み |
| **Desktop Firefox** | **NOT_RUN (`unverified`)** | 本環境未導入のため未実施（P1〜P3 でクロスブラウザ CF02 と併せて実施） |
| **Desktop WebKit** | **NOT_RUN (`unverified`)** | 本環境未導入のため未実施（iOS 実機の代替にはならない） |
| **iOS (iPad mini 6)** | **NOT_RUN (`unverified`)** | 実機未接続のため未実施 |
| **Android (Nothing)** | **NOT_RUN (`unverified`)** | 実機未接続のため未実施 |

---

## 2. 再利用可能なモジュール構成と API 契約（P1/P2 向け）

P0 の物理コアは DOM・Three.js・実時間クロックから完全に分離されており（`tests/conformance/architecture-boundary.test.ts` で自動強制）、P1/P2 の `sim-core` から直接再利用できる。

- `packages/math`: 決定論的 3×3 対称行列 Jacobi 固有値分解（`jacobiEigenSymMat3`）、複合剛体慣性合成（`composeRigidBodyInertia`）、符号正規化クォータニオン（`canonicalizeQuatSignOnly` — 1e-12 量子化なし）、SHA-256 ユーティリティ。
- `packages/physics-rapier`:
  - `PhysicsAdapter` インターフェース（`packages/physics-rapier/src/types.ts`）および `RapierPhysicsAdapter`（`packages/physics-rapier/src/rapier-adapter.ts`）。
  - **決定性保証**: `world.profilerEnabled = false` を生成時・復元時の双方で強制。`createBody()` 時に `recomputeMassPropertiesFromColliders()` と `breakDoubleDegenerateInertia()` を自動適用。`restoreCheckpoint()` は旧 `World` 置換前にハンドル・トポロジ整合性を検証し、`SerializationPipeline` 再利用＋`.free()` でリークゼロを保証。
  - **6.3 節接触設定**: 摩擦は `sqrt(μ)` + `CoefficientCombineRule.Multiply`、反発は `CoefficientCombineRule.Max` をコライダー両側で強制。
  - **状態ダイジェスト**: `computeStateDigestHex(phase, tick, headerHashes)` により `FORGE-STATE-1\0` ヘッダ + 6×32B SHA-256 スロット + Tag 1（剛体状態）+ Tag 2（関節 `unwrapAngleRad` / `prevRelQuat`）をハッシュ化。
- `packages/physics-probes`: PH01/PH02/PH04/PH05/PH06/PH14・§2.1 全プローブ・6.2.4 制約付き陰的駆動 PoC（`solveConstrainedMotorStep`, `probe-implicit-drive.ts`）。
- `apps/web-worker`: WebGL 非依存の独立 P0 ベンチ Worker（`p0.worker.ts`）と §10.4 Transferable 4 バッファプール・epoch/generation 世代管理（`protocol.ts`）。
- `apps/web`: ブラウザ独立テストランナー UI（`main.ts`、`window.__FORGE_P0_BENCH__` API 公開、JSON エクスポート機能）。

---

## 3. ビルド・テスト・ブラウザ起動・検証手順

すべてのコマンドは `/working_dir/c_959e730581080f37/arena/forge-arena` で実行する（`/tmp` は一切使用しない）。

```bash
# 1. 型チェック
npm run typecheck

# 2. 全 Vitest 回帰テスト（9 ファイル・53 テスト、PH14 14,400 tick 長時間試験含む）
npm test

# 3. プロダクションビルド
npm run build

# 4. ブラウザ開発サーバ起動（手動で独立ランナーを開く場合）
npm run dev
# またはビルド済みバンドルのプレビュー:
npm run preview -- --host 127.0.0.1 --port 4173

# 5. ヘッドレス Chromium による実ブラウザ Web Worker E2E ＆ 実測 JSON 生成
node tests/e2e/p0-browser.mjs --out docs/p0/p0-bench-chromium.json

# 6. 独立 Python 数値オラクル（自己検算 ＋ 実測 JSON 42 項目 fail-close 照合）
python3 tests/physics/oracle/verify_p0_oracle.py --self-test
python3 tests/physics/oracle/verify_p0_oracle.py docs/p0/p0-bench-chromium.json

# 7. WASM バイナリ決定性監査（全 2,939 関数フル LEB128 デコード）
python3 scripts/audit-wasm-determinism.py
```

---

## 4. 依存関係・ライセンス・SBOM マニフェスト

- **完全ピン留めロックファイル**: `forge-arena/deps.lock.json`（バージョン・SHA-512 integrity・WASM SHA-256・互換マトリクス記録済み）および `forge-arena/package-lock.json`。
- **CycloneDX SBOM**: `forge-arena/docs/p0/sbom.cdx.json`。
- **主要ランタイム依存**: `@dimforge/rapier3d-deterministic@0.21.0`（Apache-2.0、唯一のランタイム外部依存、WASM `3,105,893 B` / brotli-11 `855,167 B`）。
- **主要開発・検証依存**: `typescript@5.6.3`, `vite@5.4.11`, `vitest@2.1.8`, `playwright-core@1.49.1`（すべて完全固定バージョン、`^`/`~` なし）。

---

## 5. 独立レビュー・修正履歴（Round 1 & Round 2）

### Round 1（5 名の独立読み取り専任レビュアーによる敵対的・クロスレビュー）
- **検出・トリアージされた有効指摘 10 件（R1-01〜R1-10）を並列修正**:
  - **R1-01 (Critical)**: `verify_p0_oracle.py` のキー不一致によるサイレントスキップを廃止し、42 項目の fail-close 検証へ刷新。
  - **R1-02 (Critical)**: `audit-wasm-determinism.py` の `v128_local_decls == 0` スキップと生バイト検索を廃止し、全 2,939 関数のフル LEB128 オペコードデコーダへ刷新。
  - **R1-03 (Critical)**: 状態ダイジェストの `1e-12` 量子化を撤廃し、`canonicalizeQuatSignOnly`・6×32B SHA-256 ヘッダスロット・`phase`/`tick` 厳格検証・Tag 2 `prevRelQuat` を実装。
  - **R1-04 (Critical)**: `p0.worker.ts` のトップレベル指標マッピング修正（null ゼロ化）、`scope: 'P0_CORE_ONLY'` と 35 件の `deferredGates` 追加、`p0-browser.mjs` の `secureContext: true` 検証強化。
  - **R1-05 (Critical/High)**: `PH14` の `maxLimitViolation = 1.756` 原因（受動ばね無し 7 段倒立振子）をシャーシ背骨スパニングツリー＋受動ねじりバネダンパで物理的に解消し、`maxLimitViolation = 0.0`（合否基準 `<= 0.05` 追加）を達成。A/B 比較を偶数 4 ラウンド `ABBAABBA` ＋ペア差分中央値/IQR に刷新。
  - **R1-06 (High)**: `breakDoubleDegenerateInertia` の第 3 成分衝突回避、`getActiveContacts` の TriMesh 限定 1mm フォールバック、`restoreCheckpoint` の事前トポロジ検証と完全状態復元を実装。
  - **R1-07 (High)**: `STALE_EPOCH` 時の `recycleBuffer` 非送信、`spawnWorker` の旧ハンドラ解除、`copyJson` 連打対策を実装。
  - **R1-08 (High)**: `ph02`（成分別チェック・回転 `cylinderX`・歳差 `<= 5e-3`）、`ph04`（多ステップ manifold 摩擦・`|μk-μgeo|<=0.03`）、`ph05`（`e<=0.005`・弾性 KE `<= 1%`）、`ph06`（ヒンジ両端リミット・20 連鎖エネルギー/アンカー厳格化）を強化。
  - **R1-09 (High)**: `probe-checkpoint-determinism` の 2 点復元（CCD 前 tick 6 + 定常 tick 60）・未採択 3 試行隔離・`contactForceEvents` 検証を追加。`probe-implicit-drive` の `max_accounting_err_j` を恒等式から実変位 `dTheta` ベースの物理エネルギー収支へ修正（実測 `5.67e-6 J <= 1e-4 J`）。
  - **R1-10 (High)**: `deps.lock.json` の `desktopChromium` を `verified`（`156.0.8078.114`）へ更新し、他 4 環境は `unverified` を維持。

### Round 2（3 名の独立読み取り専任レビュアーによる最終監査）
- **敵対的レビュー担当**: R1-01〜R1-10 すべて `VERIFIED_FIXED`、**Critical 0 / High 0 / Medium 0** / Low 2 → **GO**。
- **システム設計担当**: **Critical 0 / High 0** / Medium 2 / Low 3 → **GO**。
- **物理エンジン担当（未編集領域クロスレビュー）**: **Critical 0 / High 0** / Medium 2 / Low 3 → **GO**。

---

## 6. P1 着手時の優先バックログ（Round 2 Medium / Low 申し送り事項）

いずれも P0 ゲート非ブロッカーだが、P1/P2 統合前に解消しておくと仕様整合と保守性がさらに高まる項目である。

1. **Medium — `FORGE-STATE-1` ヘッダフィールド順の仕様 9.1 節厳密一致** (`packages/physics-rapier/src/rapier-adapter.ts:1822-1834`): P1 で Replay v2 フォーマットを凍結する前に、6×32B SHA-256 スロットを `phase u8`・`tick u32` の前へ並べ替え、Tag 1 の `bodyId` 出力有無を `sim-core` 側仕様と統一する。
2. **Medium — `probe-implicit-drive.ts` CS04 の `RapierPhysicsAdapter` 経由化** (`probe-implicit-drive.ts:1193-1214`): 生 `RAPIER.World` 直接呼び出しを `RapierPhysicsAdapter` 経由へ移行し、2 重縮退ホイール慣性保護を自動適用する。
3. **Medium — `ph14-scale-perf.ts` のバネダンパ更新周期コメント整合と高頻度監査オプション** (`ph14-scale-perf.ts:825-866, 1049`): ZOH 120Hz 更新に合わせた安定指標コメント更新と、必要に応じた高頻度リミット監査モードの追加。
4. **Medium — Python オラクルの追加厳格化同期** (`verify_p0_oracle.py`): `PH02` Case C2 (`cylinderWheelRelFrobErr`)・歳差 `5e-3`、`PH05` `0.005`・`caseC_ke_rel_err`、`PH06` リミット接触フラグをオラクル側にも同期する。
5. **Low**: `PERF_CHECKPOINT_COST` の真の `min`/`mean`/`max` 出力、`audit-wasm-determinism.py` の `pass` 条件への `standard_simd_opcodes == 0` 明示追加、`setJointLimits(id, null)` の `-1e12..1e12` 回避策の JSDoc 明記。
