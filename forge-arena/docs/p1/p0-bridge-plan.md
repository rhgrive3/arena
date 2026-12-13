# FORGE ARENA — P0 → P1 最小・無破壊接続差分仕様書 (`p0-bridge-plan.md`)

**担当:** Agent 8（Web Worker validate / runId / epoch / ブラウザ / 性能）  
**準拠仕様:** `FORGE_ARENA_design_v1.3.md`（1.1節・10.3節・10.4節・12節・14.3節・14.4節）  
**方針:** 本ドキュメントは、P0 既存ファイルへ一切の破壊的変更を加えずに P1 機能（`validate` / `validation`、新設 4 パッケージ `@forge-arena/{protocol,catalog,assembly,controller-vm}` の解決・DAG 登録、およびブラウザ UI からの P1 検証呼び出し）を統合するための **最小補助パッチ仕様** を定義する。

---

## 0. 非破壊性保証（P0 退行ゼロ原則）

以下 7 ファイルへの差分はすべて **追加のみ（additive）** とし、既存の P0 メッセージ型（`init` / `bench` / `abort` / `dispose` / `recycleBuffer` / `ready` / `progress` / `benchResult` / `snapshot` / `error` / `disposed`）、`TransferableBufferPool`、および既存 P0 テスト（`npm run e2e`, `npm run test:physics`, `npm run test:unit`, `npm run test:conformance`, `npm run test:perf`）の挙動を一切変更しない。

---

## 1. `apps/web-worker/src/protocol.ts`

### 変更目的
- `p1-validate-handler.ts` で定義された `ValidateMessage` / `ValidationMessage` および関連型（`ValidationDiagnostic`, `MachineHashes`, `ValidationIrSummary`）を公式 Worker プロトコルの discriminated union へ接続する（仕様 10.4 節・12 節）。

### 最小差分
```diff
--- a/apps/web-worker/src/protocol.ts
+++ b/apps/web-worker/src/protocol.ts
@@ -148,11 +148,20 @@ export interface RecycleBufferMessage extends MessageEnvelope {
   buffer: ArrayBuffer;
 }
 
+import type {
+  ValidateMessage,
+  ValidationMessage,
+  ValidationDiagnostic,
+  MachineHashes,
+  ValidationIrSummary,
+} from './p1-validate-handler';
+export type { ValidateMessage, ValidationMessage, ValidationDiagnostic, MachineHashes, ValidationIrSummary };
+
 export type MainToWorkerMessage =
   | InitMessage
+  | ValidateMessage
   | BenchMessage
   | AbortMessage
   | DisposeMessage
   | RecycleBufferMessage;
@@ -211,6 +220,7 @@ export interface DisposedMessage extends MessageEnvelope {
 
 export type WorkerToMainMessage =
   | ReadyMessage
+  | ValidationMessage
   | ProgressMessage
   | BenchResultMessage
   | SnapshotMessage
```

---

## 2. `apps/web-worker/src/worker.ts`

### 変更目的
- `handleMessage()` の `switch (msg.type)` に `case 'validate':` を追加し、`handleValidateRequest(msg, { pipeline })`（および任意で VM プローブ付きハンドラ）へ委譲する。
- 既存の `msg.workerEpoch !== currentEpoch` ガード（99行目）により、古い epoch の `validate` は自動的に破棄される（仕様 10.4 節）。
- `activeRunId` 排他チェックを `validate` にも適用し、完了時 `finally` で `currentEpoch === validateEpoch && activeRunId === validateRunId` の場合のみ解放する。
- Agents 1–7 の実装統合後は、`@forge-arena/{protocol,catalog,assembly,controller-vm}` を `P1ValidationPipeline` 実装として注入する（未注入時は `REFERENCE_P1_PIPELINE` で動作）。

### 最小差分
```diff
--- a/apps/web-worker/src/worker.ts
+++ b/apps/web-worker/src/worker.ts
@@ -14,6 +14,10 @@ import {
   type MainToWorkerMessage,
   type WorkerToMainMessage,
 } from './protocol';
+import {
+  handleValidateRequest,
+  type P1ValidationPipeline,
+} from './p1-validate-handler';
 import type { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
 import type { RapierApi } from './p0-browser-suite';
 
@@ -26,6 +30,8 @@ let activeRunId: string | null = null;
 let abortRequested = false;
 let disposed = false;
 let bufferPool: TransferableBufferPool | null = null;
+// Optional: bind @forge-arena/{protocol,catalog,assembly,controller-vm} pipeline on integration
+let p1Pipeline: P1ValidationPipeline | undefined = undefined;
 
@@ -178,6 +184,41 @@ async function handleMessage(msg: MainToWorkerMessage): Promise<void> {
       break;
     }
 
+    case 'validate': {
+      if (activeRunId !== null) {
+        post({
+          type: 'error',
+          protocolVersion: PROTOCOL_VERSION,
+          workerEpoch: currentEpoch,
+          runId: msg.runId,
+          requestId: msg.requestId,
+          status: 'INVALID_INPUT',
+          code: 'RUN_ALREADY_ACTIVE',
+          message: `Run ${activeRunId} is already in progress.`,
+        });
+        return;
+      }
+      const validateEpoch = currentEpoch;
+      const validateRunId = msg.runId;
+      activeRunId = validateRunId;
+      try {
+        const response = handleValidateRequest(msg, { pipeline: p1Pipeline });
+        if (currentEpoch !== validateEpoch || disposed) {
+          return;
+        }
+        post(response);
+      } finally {
+        if (currentEpoch === validateEpoch && activeRunId === validateRunId) {
+          activeRunId = null;
+        }
+      }
+      break;
+    }
+
     case 'bench': {
```

---

## 3. `apps/web/src/main.ts`

### 変更目的
- `handleWorkerMessage()` に `case 'validation':` を追加し、`P1EpochRunGuard` による `workerEpoch` / `runId` 一致検証の上で、統合 E2E ランナー (`tests/e2e/run-browser-p1.mjs --mode=integrated`) 用の `window.__FORGE_P1_API__` フックを公開する。
- 既存の P0 UI DOM（ボタン数・レイアウト・44px タッチターゲット・0px オーバーフロー）は変更しない。

### 最小差分
```diff
--- a/apps/web/src/main.ts
+++ b/apps/web/src/main.ts
@@ -12,8 +12,13 @@ import {
   type GateResult,
   type GateStatus,
   type MainToWorkerMessage,
   type P0BrowserBenchReport,
+  type ValidateMessage,
+  type ValidationMessage,
   type WorkerToMainMessage,
 } from '../../web-worker/src/protocol';
+import { DEFAULT_CATALOG_HASH, P1EpochRunGuard } from '../../web-worker/src/p1-validate-handler';
 
@@ -30,10 +35,12 @@ interface ForgeP0WindowState {
 declare global {
   interface Window {
     __FORGE_P0_REPORT__?: P0BrowserBenchReport | null;
     __FORGE_P0_STATE__?: ForgeP0WindowState;
     __FORGE_RUN_P0__?: () => void;
+    __FORGE_P1_API__?: {
+      validate: (req: Omit<ValidateMessage, 'protocolVersion' | 'workerEpoch' | 'type'> & { workerEpoch?: number }) => Promise<ValidationMessage | { discardedByWorker: true }>;
+      getEpoch: () => number;
+      catalogHash: string;
+    };
   }
 }
@@ -66,6 +73,8 @@ let workerEpoch = 0;
 let activeRunId: string | null = null;
 let latestReport: P0BrowserBenchReport | null = null;
+const p1Guard = new P1EpochRunGuard(1);
+const pendingValidations = new Map<string, (msg: ValidationMessage) => void>();
 
@@ -250,6 +259,15 @@ function handleWorkerMessage(msg: WorkerToMainMessage): void {
       break;
     }
 
+    case 'validation': {
+      if (!p1Guard.shouldAcceptResponse(msg)) {
+        return;
+      }
+      const resolver = pendingValidations.get(msg.runId);
+      if (resolver) {
+        pendingValidations.delete(msg.runId);
+        resolver(msg);
+      }
+      break;
+    }
+
     case 'error': {
```
- `spawnWorker()` 内で `workerEpoch` 更新時に `p1Guard.advanceEpoch(workerEpoch)` を呼び出し、未解決の `pendingValidations` をクリーンアップする。

---

## 4. `tsconfig.json`

### 変更目的
- P1 新設 4 パッケージの TypeScript パスエイリアスを追加し、`npm run typecheck`（`tsconfig.json` および継承先の `tsconfig.tests.json`）で解決可能にする。

### 最小差分
```diff
--- a/tsconfig.json
+++ b/tsconfig.json
@@ -6,6 +6,10 @@
     "paths": {
       "@forge-arena/math": ["packages/math/src/index.ts"],
+      "@forge-arena/protocol": ["packages/protocol/src/index.ts"],
+      "@forge-arena/catalog": ["packages/catalog/src/index.ts"],
+      "@forge-arena/assembly": ["packages/assembly/src/index.ts"],
+      "@forge-arena/controller-vm": ["packages/controller-vm/src/index.ts"],
       "@forge-arena/physics-rapier": ["packages/physics-rapier/src/index.ts"],
       "@forge-arena/physics-probes": ["packages/physics-probes/src/index.ts"],
       "@forge-arena/web-worker": ["apps/web-worker/src/index.ts"]
```

---

## 5. `vitest.config.ts`

### 変更目的
- Vitest のモジュール解決エイリアスへ P1 新設 4 パッケージを追加し、`tests/unit`, `tests/conformance`, `tests/perf` から `@forge-arena/{protocol,catalog,assembly,controller-vm}` を直接 import できるようにする。

### 最小差分
```diff
--- a/vitest.config.ts
+++ b/vitest.config.ts
@@ -20,6 +20,22 @@ export default defineConfig({
         find: '@forge-arena/math',
         replacement: path.resolve(__dirname, 'packages/math/src/index.ts'),
       },
+      {
+        find: '@forge-arena/protocol',
+        replacement: path.resolve(__dirname, 'packages/protocol/src/index.ts'),
+      },
+      {
+        find: '@forge-arena/catalog',
+        replacement: path.resolve(__dirname, 'packages/catalog/src/index.ts'),
+      },
+      {
+        find: '@forge-arena/assembly',
+        replacement: path.resolve(__dirname, 'packages/assembly/src/index.ts'),
+      },
+      {
+        find: '@forge-arena/controller-vm',
+        replacement: path.resolve(__dirname, 'packages/controller-vm/src/index.ts'),
+      },
       {
         find: '@forge-arena/physics-rapier',
         replacement: path.resolve(__dirname, 'packages/physics-rapier/src/index.ts'),
```

---

## 6. `apps/web/vite.config.ts`

### 変更目的
- Vite の本番ビルド・`vite preview`・Module Web Worker バンドルで P1 新設 4 パッケージを解決できるようにする。

### 最小差分
```diff
--- a/apps/web/vite.config.ts
+++ b/apps/web/vite.config.ts
@@ -12,6 +12,10 @@ export default defineConfig({
     alias: {
       '@forge-arena/web-worker': path.resolve(repoRoot, 'apps/web-worker/src/index.ts'),
       '@forge-arena/math': path.resolve(repoRoot, 'packages/math/src/index.ts'),
+      '@forge-arena/protocol': path.resolve(repoRoot, 'packages/protocol/src/index.ts'),
+      '@forge-arena/catalog': path.resolve(repoRoot, 'packages/catalog/src/index.ts'),
+      '@forge-arena/assembly': path.resolve(repoRoot, 'packages/assembly/src/index.ts'),
+      '@forge-arena/controller-vm': path.resolve(repoRoot, 'packages/controller-vm/src/index.ts'),
       '@forge-arena/physics-rapier': path.resolve(repoRoot, 'packages/physics-rapier/src/index.ts'),
       '@forge-arena/physics-probes': path.resolve(repoRoot, 'packages/physics-probes/src/index.ts'),
     },
```

---

## 7. `tests/unit/architecture-deps.test.ts`

### 変更目的
- `discoverWorkspaces()` が自動検出する P1 新設 4 パッケージを `WORKSPACE_DIRS`・`ALLOWED_WORKSPACE_DEPS`（非巡回 DAG）・`coreTargets`（DOM / Three.js / `node:*` / `Math.random` / `Date.now` / `performance.now` 禁止スキャン対象）へ登録する（`docs/p0/p1-p2-handoff.md` 1節ルール準拠）。

### 最小差分
```diff
--- a/tests/unit/architecture-deps.test.ts
+++ b/tests/unit/architecture-deps.test.ts
@@ -8,6 +8,10 @@ const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname),
 const WORKSPACE_DIRS = [
   'packages/math',
+  'packages/protocol',
+  'packages/catalog',
+  'packages/assembly',
+  'packages/controller-vm',
   'packages/physics-rapier',
   'packages/physics-probes',
   'apps/web-worker',
@@ -24,11 +28,23 @@ const WORKSPACE_DIRS = [
 const ALLOWED_WORKSPACE_DEPS: Record<string, ReadonlySet<string>> = {
   '@forge-arena/math': new Set([]),
+  '@forge-arena/protocol': new Set(['@forge-arena/math']),
+  '@forge-arena/catalog': new Set(['@forge-arena/math', '@forge-arena/protocol']),
+  '@forge-arena/assembly': new Set([
+    '@forge-arena/math',
+    '@forge-arena/protocol',
+    '@forge-arena/catalog',
+  ]),
+  '@forge-arena/controller-vm': new Set(['@forge-arena/math', '@forge-arena/protocol']),
   '@forge-arena/physics-rapier': new Set(['@forge-arena/math']),
   '@forge-arena/physics-probes': new Set(['@forge-arena/math', '@forge-arena/physics-rapier']),
   '@forge-arena/web-worker': new Set([
     '@forge-arena/math',
+    '@forge-arena/protocol',
+    '@forge-arena/catalog',
+    '@forge-arena/assembly',
+    '@forge-arena/controller-vm',
     '@forge-arena/physics-rapier',
     '@forge-arena/physics-probes',
   ]),
   '@forge-arena/web': new Set(['@forge-arena/web-worker']),
 };
@@ -496,6 +512,10 @@ describe('P0 Architecture & Dependency Integrity', () => {
   it('ensures packages/math, packages/physics-rapier, and packages/physics-probes/src have zero forbidden dependencies', () => {
     const coreTargets = [
       path.join(REPO_ROOT, 'packages/math/src'),
+      path.join(REPO_ROOT, 'packages/protocol/src'),
+      path.join(REPO_ROOT, 'packages/catalog/src'),
+      path.join(REPO_ROOT, 'packages/assembly/src'),
+      path.join(REPO_ROOT, 'packages/controller-vm/src'),
       path.join(REPO_ROOT, 'packages/physics-rapier/src'),
     ];
```

---

## 8. 補助メタファイル（統合時の推奨追従）

1. **`apps/web-worker/package.json`**: `dependencies` へ `@forge-arena/protocol: "0.1.0-p1"`, `@forge-arena/catalog: "0.1.0-p1"`, `@forge-arena/assembly: "0.1.0-p1"`, `@forge-arena/controller-vm: "0.1.0-p1"`（厳密固定 semver）を追加。
2. **`apps/web-worker/src/index.ts`**: `export * from './p1-validate-handler';` を 1 行追加。
3. **`package.json`**: 任意で `"e2e:p1": "node tests/e2e/run-browser-p1.mjs"` スクリプトを追加。

---

## 9. 統合パッチ適用後の検証手順

```bash
# 1. 型チェック（本体 + 全テスト）
npm run typecheck

# 2. P0 + P1 ユニット / 依存DAG / 性能テスト
npm run test:unit
npx vitest run tests/perf/p1-benchmark.test.ts

# 3. リアルブラウザ P0 退行確認 + P1 統合 E2E 検証 & レポート出力
npm run e2e
node tests/e2e/run-browser-p1.mjs --mode=integrated --write-report
```
