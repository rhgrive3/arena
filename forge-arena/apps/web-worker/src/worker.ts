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
import type { P2WorkerSimSession } from './p2-sim-handler';
import type { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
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
let p2SimSession: P2WorkerSimSession | null = null;
let p3Control: { runId: string; paused: boolean; stepBudget: number; manual?: (commands: NonNullable<import('./p3-headless-handler').P3ControlMessage['controls']>) => void; pendingManual?: NonNullable<import('./p3-headless-handler').P3ControlMessage['controls']> } | null = null;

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
      p2SimSession?.dispose();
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
        if (currentEpoch !== initEpoch || disposed) {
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

    case 'validate': {
      const validateEpoch = currentEpoch;
      const validateRunId = msg.runId;
      // Never reserve the simulation while fetching the validator. A newer
      // validation may supersede this one before the chunk is ready.
      const busyAtReceipt = activeRunId;
      try {
        const { handleValidateRequest } = await import('./p1-validate-handler');
        if (currentEpoch !== validateEpoch || disposed) return;
        const busyRun = busyAtReceipt ?? activeRunId;
        if (busyRun !== null) {
          post({
            type: 'error',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: currentEpoch,
            runId: validateRunId,
            requestId: msg.requestId,
            status: 'INVALID_INPUT',
            code: 'RUN_ALREADY_ACTIVE',
            message: `Run ${busyRun} is already in progress.`,
          });
          return;
        }
        // Synchronous validation has no shared simulation state.
        const response = handleValidateRequest(msg);
        if (currentEpoch !== validateEpoch || disposed) {
          return;
        }
        post(response);
      } catch (err) {
        if (currentEpoch !== validateEpoch || disposed) {
          return;
        }
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: validateEpoch,
          runId: validateRunId,
          requestId: msg.requestId,
          status: 'NUMERICAL_FAILURE',
          code: 'VALIDATE_EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'load': {
      if (activeRunId !== null || p2SimSession?.hasActiveRun()) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ALREADY_ACTIVE',
          message: `Run ${activeRunId ?? p2SimSession?.getActiveRunId() ?? 'unknown'} is already in progress.`,
        });
        return;
      }
      const loadEpoch = currentEpoch;
      try {
        await ensureRapierLoaded();
        if (currentEpoch !== loadEpoch || disposed) return;
        if (!bufferPool) bufferPool = new TransferableBufferPool(loadEpoch);
        if (!p2SimSession) {
          const { P2WorkerSimSession: SessionCtor } = await import('./p2-sim-handler');
          if (currentEpoch !== loadEpoch || disposed) return;
          p2SimSession = new SessionCtor();
        }
        const loaded = p2SimSession.load(msg, loadEpoch, bufferPool);
        post(loaded);
      } catch (err) {
        if (currentEpoch !== loadEpoch || disposed) return;
        const message = err instanceof Error ? err.message : String(err);
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: loadEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: message.startsWith('INVALID_INPUT') ? 'INVALID_INPUT' : 'NUMERICAL_FAILURE',
          code: message.startsWith('INVALID_INPUT') ? 'INVALID_INPUT' : 'LOAD_FAILED',
          message,
        });
      }
      break;
    }

    case 'start': {
      if (activeRunId !== null || p2SimSession?.hasActiveRun()) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ALREADY_ACTIVE',
          message: `Run ${activeRunId ?? p2SimSession?.getActiveRunId() ?? 'unknown'} is already in progress.`,
        });
        return;
      }
      const loadedRunId = p2SimSession?.getActiveRunId() ?? null;
      if (!p2SimSession || loadedRunId === null) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'NO_ACTIVE_SIMULATION',
          message: 'No loaded simulation available for start.',
        });
        return;
      }
      if (msg.runId !== loadedRunId) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ID_MISMATCH',
          message: `Start runId ${msg.runId} does not match loaded simulation runId ${loadedRunId}.`,
        });
        return;
      }
      const startEpoch = currentEpoch;
      const startRunId = msg.runId;
      activeRunId = startRunId;
      abortRequested = false;
      try {
        if (!bufferPool) bufferPool = new TransferableBufferPool(startEpoch);
        p2SimSession.runToCompletion(msg.maxTicks, startEpoch, msg.requestId, bufferPool, {
          post: (m, transfer) => post(m, transfer ?? []),
          isAborted: () => abortRequested || disposed || currentEpoch !== startEpoch || activeRunId !== startRunId,
          onFinished: () => {
            if (currentEpoch === startEpoch && activeRunId === startRunId) {
              activeRunId = null;
              abortRequested = false;
            }
          },
          onError: (err) => {
            if (currentEpoch !== startEpoch || disposed) return;
            post({
              type: 'error',
              protocolVersion: PROTOCOL_VERSION,
              workerEpoch: startEpoch,
              runId: startRunId,
              requestId: msg.requestId,
              status: 'NUMERICAL_FAILURE',
              code: 'SIM_EXECUTION_ERROR',
              message: err instanceof Error ? err.message : String(err),
            });
          },
        });
      } catch (err) {
        if (currentEpoch === startEpoch && activeRunId === startRunId) {
          activeRunId = null;
          abortRequested = false;
        }
        if (currentEpoch !== startEpoch || disposed) return;
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: startEpoch,
          runId: startRunId,
          requestId: msg.requestId,
          status: 'NUMERICAL_FAILURE',
          code: 'SIM_EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'pause': {
      const loadedRunId = p2SimSession?.getActiveRunId() ?? null;
      if (!p2SimSession || loadedRunId === null) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'NO_ACTIVE_SIMULATION',
          message: 'No loaded simulation available for pause.',
        });
        return;
      }
      if (msg.runId !== loadedRunId) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ID_MISMATCH',
          message: `Pause runId ${msg.runId} does not match loaded simulation runId ${loadedRunId}.`,
        });
        return;
      }
      p2SimSession.pause();
      break;
    }

    case 'resume': {
      const loadedRunId = p2SimSession?.getActiveRunId() ?? null;
      if (!p2SimSession || loadedRunId === null) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'NO_ACTIVE_SIMULATION',
          message: 'No loaded simulation available for resume.',
        });
        return;
      }
      if (msg.runId !== loadedRunId) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ID_MISMATCH',
          message: `Resume runId ${msg.runId} does not match loaded simulation runId ${loadedRunId}.`,
        });
        return;
      }
      p2SimSession.resume();
      break;
    }

    case 'step': {
      const loadedRunId = p2SimSession?.getActiveRunId() ?? null;
      if (!p2SimSession || loadedRunId === null) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'NO_ACTIVE_SIMULATION',
          message: 'No loaded simulation available for step.',
        });
        return;
      }
      if (msg.runId !== loadedRunId) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ID_MISMATCH',
          message: `Step runId ${msg.runId} does not match loaded simulation runId ${loadedRunId}.`,
        });
        return;
      }
      if (activeRunId !== null && !(activeRunId === msg.runId && p2SimSession.isPaused())) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ALREADY_ACTIVE',
          message: `Cannot step while run ${activeRunId} is actively running.`,
        });
        return;
      }
      const stepEpoch = currentEpoch;
      try {
        if (!bufferPool) bufferPool = new TransferableBufferPool(stepEpoch);
        p2SimSession.stepTicks(msg.ticks ?? 1, stepEpoch, msg.requestId, bufferPool, {
          post: (m, transfer) => post(m, transfer ?? []),
          isAborted: () => abortRequested || disposed || currentEpoch !== stepEpoch,
        });
      } catch (err) {
        if (currentEpoch !== stepEpoch || disposed) return;
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: stepEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'NUMERICAL_FAILURE',
          code: 'SIM_STEP_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'p3_generate_course': {
      const reqEpoch = currentEpoch;
      try {
        const { handleP3GenerateCourse } = await import('./p3-headless-handler');
        if (currentEpoch !== reqEpoch || disposed) return;
        const response = handleP3GenerateCourse(msg);
        if (currentEpoch !== reqEpoch || disposed) return;
        post(response);
      } catch (err) {
        if (currentEpoch !== reqEpoch || disposed) return;
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: reqEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'P3_GENERATE_COURSE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'p3_control': {
      if (p3Control?.runId !== msg.runId) return;
      if (msg.action === 'pause') { p3Control.paused = true; p3Control.stepBudget = 0; }
      else if (msg.action === 'resume') { p3Control.paused = false; p3Control.stepBudget = 0; }
      else if (msg.action === 'step' && Number.isInteger(msg.ticks ?? 1) && (msg.ticks ?? 1) > 0) {
        p3Control.paused = true; p3Control.stepBudget = Math.min(1200, p3Control.stepBudget + (msg.ticks ?? 1));
      } else if (msg.action === 'manual' && msg.controls) {
        try { if (p3Control.manual) p3Control.manual(msg.controls); else p3Control.pendingManual = msg.controls; }
        catch (err) {
          post({ type: 'error', protocolVersion: PROTOCOL_VERSION, workerEpoch: currentEpoch, runId: msg.runId, status: 'INVALID_INPUT', code: 'INVALID_MANUAL_CONTROL', message: err instanceof Error ? err.message : String(err) });
        }
      }
      break;
    }

    case 'p3_run': {
      if (activeRunId !== null) {
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'RUN_ALREADY_ACTIVE',
          message: `Run ${activeRunId} is already in progress.`,
        });
        return;
      }
      const runEpoch = currentEpoch;
      const runId = msg.runId;
      activeRunId = runId;
      abortRequested = false;
      const control: NonNullable<typeof p3Control> = { runId, paused: false, stepBudget: 0 };
      p3Control = control;
      try {
        const { handleP3RunSteps } = await import('./p3-headless-handler');
        if (currentEpoch !== runEpoch || disposed || activeRunId !== runId) return;
        let createLiveContext: import('./p3-headless-handler').HandleP3RunOptions['createLiveContext'];
        if (msg.machineJsonBytes !== undefined) {
          await ensureRapierLoaded();
          if (currentEpoch !== runEpoch || disposed) return;
          const live = await import('./p2p3-live-adapter');
          if (currentEpoch !== runEpoch || disposed) return;
          createLiveContext = live.createLiveP3Context;
        }
        let poolConfigured = false;
        const stillOwned = () => currentEpoch === runEpoch && !disposed && activeRunId === runId;
        const aborted = () => abortRequested || !stillOwned();
        const iterator = handleP3RunSteps(msg, {
          createLiveContext: createLiveContext ? (request) => {
            const live = createLiveContext!(request);
            if (request.manualControls !== undefined && live.adapter.setManualCommands) {
              control.manual = (commands) => live.adapter.setManualCommands!(commands);
              if (control.pendingManual) control.manual(control.pendingManual);
              control.pendingManual = undefined;
            }
            return live;
          } : undefined,
          shouldAbort: aborted,
          snapshotEveryNTicks: msg.realtimePace === true ? 2 : 4,
          onSnapshot: msg.stream ? (snap) => {
            if (!stillOwned() || snap.phase !== 1) return;
            if (!bufferPool) bufferPool = new TransferableBufferPool(runEpoch);
            if (!poolConfigured) {
              bufferPool.configure(snap.bodyCount, snap.continuousJointCount, runId);
              poolConfigured = true;
            }
            const acquired = bufferPool.acquireForFill();
            if (!acquired) return;
            const views = createSnapshotViews(acquired.buffer, snap.bodyCount, snap.continuousJointCount);
            views.poses.set(snap.posesF32);
            views.continuousJointAngles.set(snap.continuousAnglesF64);
            bufferPool.commitTransfer(acquired.bufferId, (buffer) => post({
              type: 'snapshot', protocolVersion: PROTOCOL_VERSION, workerEpoch: runEpoch,
              runId, requestId: msg.requestId, poolGeneration: acquired.poolGeneration, bufferId: acquired.bufferId,
              tick: snap.tick, bodyCount: snap.bodyCount, continuousJointCount: snap.continuousJointCount, buffer,
            }, [buffer]));
          } : undefined,
          onTelemetry: msg.stream ? (telemetry) => {
            if (stillOwned()) post({ type: 'p3_telemetry', protocolVersion: PROTOCOL_VERSION, workerEpoch: runEpoch, runId, requestId: msg.requestId, telemetry });
          } : undefined,
        });
        let response: import('./p3-headless-handler').P3RunResultMessage;
        try {
          const pace = msg.realtimePace === true;
          const speed = typeof msg.playbackSpeed === 'number' && Number.isFinite(msg.playbackSpeed) && msg.playbackSpeed > 0 ? msg.playbackSpeed : 1;
          let deadline = performance.now();
          for (;;) {
            if (!stillOwned()) return;
            if (control.paused && control.stepBudget === 0 && !aborted()) {
              await new Promise<void>((resolve) => setTimeout(resolve, 16));
              deadline = performance.now();
              continue;
            }
            const chunkLimit = pace ? 2 : 12;
            const chunk = control.paused ? Math.min(chunkLimit, Math.max(1, control.stepBudget)) : chunkLimit;
            let finished = false;
            for (let i = 0; i < chunk; i++) {
              const next = iterator.next();
              if (next.done) { response = next.value; finished = true; break; }
              if (control.paused && control.stepBudget > 0) control.stepBudget--;
            }
            if (finished) break;
            let delay = 0;
            const now = performance.now();
            if (pace && !control.paused && !aborted()) {
              deadline += chunk * 1000 / (120 * speed);
              // Bound catch-up backlog without dropping or changing simulation ticks.
              if (now - deadline > 250) deadline = now;
              delay = Math.max(0, deadline - now);
            } else {
              deadline = now;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
        } finally {
          iterator.return(undefined as never);
          if (p3Control === control) p3Control = null;
        }
        if (currentEpoch !== runEpoch || disposed) return;
        const transfer: Transferable[] = [];
        if (response!.replayBytes && response!.replayBytes.byteLength > 0) {
          transfer.push(response!.replayBytes!.buffer);
        }
        post(response!, transfer);
      } catch (err) {
        if (currentEpoch !== runEpoch || disposed) return;
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: runEpoch,
          runId,
          requestId: msg.requestId,
          status: 'NUMERICAL_FAILURE',
          code: 'P3_RUN_EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (p3Control === control) p3Control = null;
        if (currentEpoch === runEpoch && activeRunId === runId) {
          activeRunId = null;
        }
      }
      break;
    }

    case 'p3_verify_replay': {
      const reqEpoch = currentEpoch;
      try {
        const { handleP3VerifyReplay } = await import('./p3-headless-handler');
        if (currentEpoch !== reqEpoch || disposed) return;
        const response = handleP3VerifyReplay(msg);
        if (currentEpoch !== reqEpoch || disposed) return;
        post(response);
      } catch (err) {
        if (currentEpoch !== reqEpoch || disposed) return;
        post({
          type: 'error',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: reqEpoch,
          runId: msg.runId,
          requestId: msg.requestId,
          status: 'INVALID_INPUT',
          code: 'P3_VERIFY_REPLAY_ERROR',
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

      // R1-07 / PR #8 #21: Configure the live 4-buffer transferable pool (odd bodyCount=3 exercises align8 padding)
      // and back every emitted snapshot with real RapierPhysicsAdapter body poses and revolute joint angles.
      if (!bufferPool) {
        bufferPool = new TransferableBufferPool(benchEpoch);
      }
      bufferPool.configure(3, 2, benchRunId);

      const snapshotBodyIds = ['snap_chassis', 'snap_wheel_l', 'snap_wheel_r'] as const;
      const snapshotJointIds = ['snap_joint_l', 'snap_joint_r'] as const;
      let snapAdapter: RapierPhysicsAdapter | null = null;

      const emitLiveSnapshot = (tick: number): void => {
        if (
          !bufferPool ||
          !snapAdapter ||
          currentEpoch !== benchEpoch ||
          activeRunId !== benchRunId ||
          disposed
        ) {
          return;
        }
        const acquired = bufferPool.acquireForFill();
        if (!acquired) {
          return;
        }
        try {
          snapAdapter.applyEqualOppositeTorquePair({ jointId: snapshotJointIds[0], torque: 0.25 });
          snapAdapter.applyEqualOppositeTorquePair({ jointId: snapshotJointIds[1], torque: 0.25 });
          snapAdapter.stepOuterTick();

          const views = createSnapshotViews(
            acquired.buffer,
            acquired.bodyCount,
            acquired.continuousJointCount,
          );
          for (let b = 0; b < snapshotBodyIds.length; b += 1) {
            const bodyId = snapshotBodyIds[b]!;
            const st = snapAdapter.getBodyState(bodyId);
            const o = b * 7;
            views.poses[o] = st.translation[0];
            views.poses[o + 1] = st.translation[1];
            views.poses[o + 2] = st.translation[2];
            views.poses[o + 3] = st.rotation[0];
            views.poses[o + 4] = st.rotation[1];
            views.poses[o + 5] = st.rotation[2];
            views.poses[o + 6] = st.rotation[3];
          }
          for (let j = 0; j < snapshotJointIds.length; j += 1) {
            const jointId = snapshotJointIds[j]!;
            const js = snapAdapter.getJointState(jointId);
            views.continuousJointAngles[j] = js.unwrapAngleRad ?? js.position;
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
        const { DEFAULT_P0_ENGINE_CONFIG, RapierPhysicsAdapter: AdapterCtor } = await import(
          '@forge-arena/physics-rapier'
        );
        snapAdapter = new AdapterCtor({ ...DEFAULT_P0_ENGINE_CONFIG });
        snapAdapter.createBody({
          id: 'snap_floor',
          type: 'fixed',
          translation: [0, -0.1, 0],
          rotation: [0, 0, 0, 1],
        });
        snapAdapter.createCollider({
          id: 'snap_floor_col',
          bodyId: 'snap_floor',
          shape: { kind: 'box', halfExtents: [5, 0.1, 5] },
          frictionMu: 0.8,
        });
        snapAdapter.createBody({
          id: snapshotBodyIds[0],
          type: 'dynamic',
          translation: [0, 0.25, 0],
          rotation: [0, 0, 0, 1],
        });
        snapAdapter.createCollider({
          id: 'snap_chassis_col',
          bodyId: snapshotBodyIds[0],
          shape: { kind: 'box', halfExtents: [0.15, 0.05, 0.12] },
          frictionMu: 0.5,
          density: 280,
        });
        snapAdapter.createBody({
          id: snapshotBodyIds[1],
          type: 'dynamic',
          translation: [-0.22, 0.25, 0],
          rotation: [0, 0, 0, 1],
        });
        snapAdapter.createCollider({
          id: 'snap_wheel_l_col',
          bodyId: snapshotBodyIds[1],
          shape: { kind: 'cylinderX', halfLength: 0.02, radius: 0.06 },
          frictionMu: 0.8,
          density: 650,
        });
        snapAdapter.createBody({
          id: snapshotBodyIds[2],
          type: 'dynamic',
          translation: [0.22, 0.25, 0],
          rotation: [0, 0, 0, 1],
        });
        snapAdapter.createCollider({
          id: 'snap_wheel_r_col',
          bodyId: snapshotBodyIds[2],
          shape: { kind: 'cylinderX', halfLength: 0.02, radius: 0.06 },
          frictionMu: 0.8,
          density: 650,
        });
        snapAdapter.createJoint({
          id: snapshotJointIds[0],
          kind: 'revolute',
          bodyA: snapshotBodyIds[0],
          bodyB: snapshotBodyIds[1],
          anchorA: [-0.22, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
          contactsEnabled: false,
        });
        snapAdapter.createJoint({
          id: snapshotJointIds[1],
          kind: 'revolute',
          bodyA: snapshotBodyIds[0],
          bodyB: snapshotBodyIds[2],
          anchorA: [0.22, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
          contactsEnabled: false,
        });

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
            if (currentEpoch !== benchEpoch || activeRunId !== benchRunId || disposed) {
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

        // PR #8 #7: Do not emit benchResult (including HOST_ABORT) if superseded by a newer epoch or disposed
        if (currentEpoch !== benchEpoch || disposed) {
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
        if (currentEpoch !== benchEpoch || disposed) {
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
        if (snapAdapter) {
          snapAdapter.dispose();
          snapAdapter = null;
        }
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
        if (
          p2SimSession?.hasActiveRun() &&
          (msg.runId === null || msg.runId === p2SimSession.getActiveRunId())
        ) {
          p2SimSession.abort();
        }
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
      p2SimSession?.dispose();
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
