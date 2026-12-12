/**
 * FORGE ARENA — P0 Physics Web Worker Entrypoint
 * Loads @dimforge/rapier3d-deterministic WASM via vite-plugin-wasm (WebGL-independent)
 * and executes the P0 browser test suite according to protocol.ts (Section 10.4).
 */

import {
  PROTOCOL_VERSION,
  TransferableBufferPool,
  isValidProtocolVersion,
  type MainToWorkerMessage,
  type WorkerToMainMessage,
} from './protocol';
import type { RapierApi } from './p0-browser-suite';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let rapierApi: RapierApi | null = null;
let wasmInitMs = 0;
let currentEpoch = 0;
let activeRunId: string | null = null;
let abortRequested = false;
let disposed = false;
let bufferPool: TransferableBufferPool | null = null;

function post(message: WorkerToMainMessage, transfer: Transferable[] = []): void {
  if (transfer.length > 0) {
    ctx.postMessage(message, transfer);
  } else {
    ctx.postMessage(message);
  }
}

async function ensureRapierLoaded(): Promise<RapierApi> {
  if (rapierApi !== null) {
    return rapierApi;
  }
  const t0 = performance.now();
  const mod = await import('@dimforge/rapier3d-deterministic');
  wasmInitMs = performance.now() - t0;
  rapierApi = mod;
  return mod;
}

async function handleMessage(msg: MainToWorkerMessage): Promise<void> {
  if (!isValidProtocolVersion(msg.protocolVersion)) {
    post({
      type: 'error',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: msg.workerEpoch ?? currentEpoch,
      runId: msg.runId ?? null,
      requestId: msg.requestId,
      status: 'INVALID_INPUT',
      code: 'PROTOCOL_VERSION_MISMATCH',
      message: `Unsupported protocolVersion: ${String(msg.protocolVersion)}`,
    });
    return;
  }

  if (disposed && msg.type !== 'init') {
    post({
      type: 'error',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: msg.workerEpoch,
      runId: msg.runId,
      requestId: msg.requestId,
      status: 'HOST_ABORT',
      code: 'WORKER_DISPOSED',
      message: 'Worker has been disposed.',
    });
    return;
  }

  switch (msg.type) {
    case 'init': {
      disposed = false;
      currentEpoch = msg.workerEpoch;
      activeRunId = null;
      abortRequested = false;
      bufferPool?.dispose();
      bufferPool = new TransferableBufferPool(currentEpoch);

      try {
        const rapier = await ensureRapierLoaded();
        post({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: null,
          requestId: msg.requestId,
          rapierVersion: rapier.version(),
          wasmInitMs: Math.round(wasmInitMs * 1e6) / 1e6,
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
          hardwareConcurrency: typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 0) : 0,
        });
      } catch (err) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: null,
          requestId: msg.requestId,
          status: 'NUMERICAL_FAILURE',
          code: 'WASM_INIT_FAILED',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'bench': {
      if (msg.workerEpoch !== currentEpoch) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'EPOCH_MISMATCH',
          message: `Worker epoch mismatch: expected ${currentEpoch}, got ${msg.workerEpoch}`,
        });
        return;
      }
      if (activeRunId !== null) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ALREADY_ACTIVE',
          message: `Benchmark run ${activeRunId} is already in progress.`,
        });
        return;
      }

      activeRunId = msg.runId;
      abortRequested = false;

      try {
        const rapier = await ensureRapierLoaded();
        const { runP0BrowserSuite } = await import('./p0-browser-suite');
        const report = await runP0BrowserSuite({
          rapier,
          runId: msg.runId,
          workerEpoch: currentEpoch,
          wasmInitMs,
          options: msg.options,
          isAborted: () => abortRequested || disposed,
          onProgress: (ev) => {
            post({
              type: 'progress',
              protocolVersion: PROTOCOL_VERSION,
              workerEpoch: currentEpoch,
              runId: msg.runId,
              requestId: msg.requestId,
              gateId: ev.gateId,
              gateName: ev.gateName,
              completedCount: ev.completedCount,
              totalCount: ev.totalCount,
              status: ev.status,
              elapsedMs: ev.elapsedMs,
            });
          },
        });

        post({
          type: 'benchResult',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          report,
        });
      } catch (err) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'NUMERICAL_FAILURE',
          code: 'BENCH_EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        activeRunId = null;
        abortRequested = false;
      }
      break;
    }

    case 'abort': {
      if (msg.runId === null || msg.runId === activeRunId) {
        abortRequested = true;
      }
      break;
    }

    case 'recycleBuffer': {
      bufferPool?.recycleFromMain(msg);
      break;
    }

    case 'dispose': {
      abortRequested = true;
      activeRunId = null;
      disposed = true;
      bufferPool?.dispose();
      bufferPool = null;
      post({
        type: 'disposed',
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: currentEpoch,
        runId: null,
        requestId: msg.requestId,
      });
      break;
    }
  }
}

ctx.addEventListener('message', (event: MessageEvent<MainToWorkerMessage>) => {
  void handleMessage(event.data);
});
