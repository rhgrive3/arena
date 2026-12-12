/**
 * FORGE ARENA — P0 Physics Web Worker Entrypoint
 * Loads @dimforge/rapier3d-deterministic WASM via vite-plugin-wasm (WebGL-independent)
 * and executes the P0 browser test suite according to protocol.ts (Section 10.4).
 */

import {
  PROTOCOL_VERSION,
  TransferableBufferPool,
  createSnapshotViews,
  isValidProtocolVersion,
  type MainToWorkerMessage,
  type WorkerToMainMessage,
} from './protocol';
import type { RapierApi } from './p0-browser-suite';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let rapierApi: RapierApi | null = null;
let wasmMemory: WebAssembly.Memory | null = null;
let wasmInitMs = 0;
let initialized = false;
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

function getWasmMemoryBytes(): number | null {
  if (wasmMemory && wasmMemory.buffer) {
    return wasmMemory.buffer.byteLength;
  }
  return null;
}

async function ensureRapierLoaded(): Promise<RapierApi> {
  if (rapierApi !== null) {
    return rapierApi;
  }
  const t0 = performance.now();
  const mod = await import('@dimforge/rapier3d-deterministic');
  wasmInitMs = performance.now() - t0;
  rapierApi = mod;

  // Inspect live WASM linear memory exported by rapier_wasm3d_bg.wasm
  try {
    const wasmExports = (await import(
      '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm'
    )) as unknown as { memory?: WebAssembly.Memory };
    if (wasmExports.memory instanceof WebAssembly.Memory) {
      wasmMemory = wasmExports.memory;
    }
  } catch {
    wasmMemory = null;
  }

  return mod;
}

async function handleMessage(msg: MainToWorkerMessage): Promise<void> {
  if (!msg || !isValidProtocolVersion(msg.protocolVersion)) {
    post({
      type: 'error',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: msg?.workerEpoch ?? currentEpoch,
      runId: msg?.runId ?? null,
      requestId: msg?.requestId,
      status: 'INVALID_INPUT',
      code: 'PROTOCOL_VERSION_MISMATCH',
      message: `Unsupported protocolVersion: ${String((msg as { protocolVersion?: unknown })?.protocolVersion)}`,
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

  // Section 10.4: Discard stale-epoch commands silently for all non-init messages
  if (msg.type !== 'init' && msg.workerEpoch !== currentEpoch) {
    if (msg.type === 'bench') {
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
    }
    return;
  }

  switch (msg.type) {
    case 'init': {
      // R1-06: Reject stale or duplicate init messages so they can never regress
      // currentEpoch or wipe an active in-flight run.
      if (
        !Number.isInteger(msg.workerEpoch) ||
        msg.workerEpoch < currentEpoch ||
        (initialized && msg.workerEpoch <= currentEpoch)
      ) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: null,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'EPOCH_MISMATCH',
          message: `Stale or duplicate init rejected: currentEpoch=${currentEpoch}, received=${msg.workerEpoch}`,
        });
        return;
      }

      // Advance epoch cleanly; any in-flight bench from an older epoch sees currentEpoch !== benchEpoch and aborts
      initialized = true;
      disposed = false;
      currentEpoch = msg.workerEpoch;
      activeRunId = null;
      abortRequested = false;
      bufferPool?.dispose();
      bufferPool = new TransferableBufferPool(currentEpoch);

      const initEpoch = currentEpoch;
      try {
        const rapier = await ensureRapierLoaded();
        if (currentEpoch !== initEpoch || disposed) {
          return;
        }
        post({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: initEpoch,
          runId: null,
          requestId: msg.requestId,
          rapierVersion: rapier.version(),
          wasmInitMs: Math.round(wasmInitMs * 1e6) / 1e6,
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
          hardwareConcurrency: typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 0) : 0,
        });
      } catch (err) {
        if (currentEpoch !== initEpoch) {
          return;
        }
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: initEpoch,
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

      const benchEpoch = currentEpoch;
      const benchRunId = msg.runId;
      activeRunId = benchRunId;
      abortRequested = false;

      // R1-07: Configure the live 4-buffer transferable pool for this run (odd bodyCount=3 exercises align8 padding)
      if (!bufferPool) {
        bufferPool = new TransferableBufferPool(benchEpoch);
      }
      bufferPool.configure(3, 2, benchRunId);

      const emitLiveSnapshot = (tick: number): void => {
        if (!bufferPool || currentEpoch !== benchEpoch || activeRunId !== benchRunId || disposed) {
          return;
        }
        const acquired = bufferPool.acquireForFill();
        if (!acquired) {
          return;
        }
        try {
          const views = createSnapshotViews(
            acquired.buffer,
            acquired.bodyCount,
            acquired.continuousJointCount,
          );
          for (let b = 0; b < acquired.bodyCount; b += 1) {
            const o = b * 7;
            views.poses[o] = b * 0.5;
            views.poses[o + 1] = 0.25 + tick * 0.01;
            views.poses[o + 2] = 0;
            views.poses[o + 3] = 0;
            views.poses[o + 4] = 0;
            views.poses[o + 5] = 0;
            views.poses[o + 6] = 1;
          }
          for (let j = 0; j < acquired.continuousJointCount; j += 1) {
            views.continuousJointAngles[j] = tick * 0.1 + j * 0.25;
          }
          bufferPool.commitTransfer(acquired.bufferId, (buf) => {
            post(
              {
                type: 'snapshot',
                protocolVersion: PROTOCOL_VERSION,
                workerEpoch: benchEpoch,
                runId: benchRunId,
                requestId: msg.requestId,
                poolGeneration: acquired.poolGeneration,
                bufferId: acquired.bufferId,
                tick,
                bodyCount: acquired.bodyCount,
                continuousJointCount: acquired.continuousJointCount,
                buffer: buf,
              },
              [buf],
            );
          });
        } catch {
          bufferPool.releaseUnstartedFill(acquired.bufferId);
        }
      };

      try {
        const rapier = await ensureRapierLoaded();
        const { runP0BrowserSuite } = await import('./p0-browser-suite');
        const report = await runP0BrowserSuite({
          rapier,
          runId: benchRunId,
          workerEpoch: benchEpoch,
          wasmInitMs,
          options: msg.options,
          getWasmMemoryBytes,
          isAborted: () =>
            abortRequested || disposed || currentEpoch !== benchEpoch || activeRunId !== benchRunId,
          onProgress: (ev) => {
            if (currentEpoch !== benchEpoch || activeRunId !== benchRunId) {
              return;
            }
            post({
              type: 'progress',
              protocolVersion: PROTOCOL_VERSION,
              workerEpoch: benchEpoch,
              runId: benchRunId,
              requestId: msg.requestId,
              gateId: ev.gateId,
              gateName: ev.gateName,
              completedCount: ev.completedCount,
              totalCount: ev.totalCount,
              status: ev.status,
              elapsedMs: ev.elapsedMs,
            });
            // R1-07: Transfer a live snapshot buffer across Worker <-> Main on completed gates
            if (ev.status !== 'RUNNING') {
              emitLiveSnapshot(ev.completedCount);
            }
          },
        });

        // Do not emit results if superseded by a newer epoch
        if (currentEpoch !== benchEpoch) {
          return;
        }

        post({
          type: 'benchResult',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: benchEpoch,
          runId: benchRunId,
          requestId: msg.requestId,
          report,
        });
      } catch (err) {
        if (currentEpoch !== benchEpoch) {
          return;
        }
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: benchEpoch,
          runId: benchRunId,
          requestId: msg.requestId,
          status: 'NUMERICAL_FAILURE',
          code: 'BENCH_EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        // Only clear active run state if this invocation still owns the current epoch/run
        if (currentEpoch === benchEpoch && activeRunId === benchRunId) {
          activeRunId = null;
          abortRequested = false;
        }
      }
      break;
    }

    case 'abort': {
      // msg.workerEpoch === currentEpoch is already enforced above
      if (msg.runId === null || msg.runId === activeRunId) {
        abortRequested = true;
      }
      break;
    }

    case 'recycleBuffer': {
      // msg.workerEpoch === currentEpoch is already enforced above
      bufferPool?.recycleFromMain(msg);
      break;
    }

    case 'dispose': {
      // msg.workerEpoch === currentEpoch is already enforced above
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
