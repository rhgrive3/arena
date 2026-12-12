/// <reference types="vite/client" />
/// <reference lib="webworker" />

import wasmUrl from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm?url';
import { sha256Hex } from '@forge-arena/math';
import type {
  GateOutcome,
  PercentileStatsMs,
  PhysicsWorldConfig,
  WebApiStatus,
} from '@forge-arena/physics-rapier';
import {
  MainSnapshotReceiver,
  PROTOCOL_VERSION,
  WorkerSnapshotPool,
  align8,
  createSnapshotViews,
  snapshotByteLength,
  type CoverageMatrixEntry,
  type DeferredGateEntry,
  type EngineRuntimeInfo,
  type MainToWorkerMessage,
  type P0BenchReport,
  type SnapshotMessage,
  type WorkerToMainMessage,
} from './protocol.js';

declare const self: DedicatedWorkerGlobalScope;

const RAPIER_PACKAGE_VERSION = '0.21.0';

const P0_DEFERRED_GATES: readonly DeferredGateEntry[] = [
  // Phase P1 (Schema / Catalog / Assembly / Controller VM)
  { id: 'PH03', phase: 'P1', status: 'NOT_RUN', reason: 'Requires P1 fixed-joint rigid-body assembly & merger' },
  { id: 'CF05', phase: 'P1', status: 'NOT_RUN', reason: 'Requires P1 bounded JSON parser, schema & assembly validator' },
  { id: 'CF06', phase: 'P1', status: 'NOT_RUN', reason: 'Requires P1 fixed-point controller VM' },
  { id: 'CF08', phase: 'P1', status: 'NOT_RUN', reason: 'Requires P1 RFC 8785 canonicalization & IR normalization' },
  { id: 'CF12', phase: 'P1', status: 'NOT_RUN', reason: 'Requires P1 canonical parser & course seed guard' },
  // Phase P2 (Coupled Motor/Battery/Energy/Sensors/Fixed Tick)
  { id: 'PH07', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 full motor/battery stall accounting in sim-core' },
  { id: 'PH08', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 isolated motor work/KE energy audit in sim-core' },
  { id: 'PH09', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 gear-ratio & no-load speed sim-core integration' },
  { id: 'PH10', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 battery depletion & shared power budget in sim-core' },
  { id: 'PH11', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 integrated brake & spring energy non-increase audit' },
  { id: 'PH16', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 full machine self-collision & terrain filtering' },
  { id: 'PH19', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 4-quadrant constrained drive & reverse recovery' },
  { id: 'PH20', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 power budget rejection & rollback audit' },
  { id: 'PH21', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 S1 slider unit mass, clearance & 6-DOF effective mass' },
  { id: 'PH22', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 sensor sampling, contact latch & quantization' },
  { id: 'PH25', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 full voltage/implicit coupled drive convergence' },
  { id: 'PH26', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 multi-motor bus allocation & gear dissipation audit' },
  { id: 'CF11', phase: 'P2', status: 'NOT_RUN', reason: 'Requires P2 sim-core failure classification separation' },
  // Phase P3 (Courses / Scoring / Replay / Cross-Browser Release Gate)
  { id: 'PH12', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 course & Reference Rover full run' },
  { id: 'PH13', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 60/120/240Hz full-course convergence' },
  { id: 'PH15', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 120s passive energy budget audit on full rover' },
  { id: 'PH17', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 mirror symmetry & ID-order scoring sensitivity' },
  { id: 'PH18', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 360-tick start settling protocol' },
  { id: 'PH23', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 course bounds, gate progression & sweep envelope' },
  { id: 'PH24', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 material Pareto & budget competitiveness evaluation' },
  { id: 'PH27', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 scoring discrimination, jump & endurance LAB' },
  { id: 'PH28', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 course generator reproducibility & DESIGN/CONTROL divisions' },
  { id: 'CF02', phase: 'P3', status: 'NOT_RUN', reason: 'Requires cross-browser (Chrome/Firefox/WebKit) & x86_64/ARM64 comparison' },
  { id: 'CF03', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3/P4 render-rate & pause/resume digest invariance' },
  { id: 'CF04', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 scoring monotonicity & ranking tiebreak property tests' },
  { id: 'CF07', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3/P4 render-to-score isolation audit' },
  { id: 'CF09', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 ruleset/course/catalog hash isolation' },
  { id: 'CF10', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3 replay v2 CRC/seek-table corruption detection' },
  { id: 'CF13', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P3/P4 30Hz->60/120FPS continuous-hinge interpolation' },
  { id: 'CF14', phase: 'P3', status: 'NOT_RUN', reason: 'Requires P4 full offline import->run->compare->export->reimport' },
];


let currentEpoch = 1;
let initialized = false;
let engineInfo: EngineRuntimeInfo | null = null;
let rapierModule: typeof import('@dimforge/rapier3d-deterministic') | null = null;
let probesModule: typeof import('@forge-arena/physics-probes') | null = null;
let defaultWorldConfig: PhysicsWorldConfig | null = null;
let activePool: WorkerSnapshotPool | null = null;
let activeBenchAbort: AbortController | null = null;

function post(msg: WorkerToMainMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    self.postMessage(msg, transfer);
  } else {
    self.postMessage(msg);
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function readJsHeapUsedBytes(): number | null {
  const perf = performance as Performance & {
    memory?: { usedJSHeapSize?: number };
  };
  const used = perf.memory?.usedJSHeapSize;
  return typeof used === 'number' && Number.isFinite(used) ? used : null;
}

function detectBrowserTarget(ua: string): CoverageMatrixEntry['target'] {
  if (/Firefox\//i.test(ua)) return 'desktop-firefox';
  if (/Safari\//i.test(ua) && !/Chrome\/|Chromium\/|Edg\//i.test(ua)) return 'desktop-webkit';
  return 'desktop-chromium';
}

function buildCoverageMatrix(
  ua: string,
  suiteStatus: WebApiStatus,
): readonly CoverageMatrixEntry[] {
  const activeTarget = detectBrowserTarget(ua);
  const activeStatus = suiteStatus === 'OK' ? 'PASS' : 'FAIL';

  const targets: Array<{
    target: CoverageMatrixEntry['target'];
    notRunReason: string;
  }> = [
    {
      target: 'desktop-chromium',
      notRunReason: 'Not executed in this browser session',
    },
    {
      target: 'desktop-firefox',
      notRunReason: 'Firefox browser environment not executed in this run',
    },
    {
      target: 'desktop-webkit',
      notRunReason: 'WebKit browser environment not executed in this run (not a substitute for iOS device)',
    },
    {
      target: 'ios-ipad-mini-6',
      notRunReason: 'Physical iOS (iPad mini 6) device testing not executed in this run',
    },
    {
      target: 'android-nothing',
      notRunReason: 'Physical Android (Nothing) device testing not executed in this run',
    },
  ];

  return targets.map(({ target, notRunReason }) =>
    target === activeTarget
      ? {
          target,
          status: activeStatus,
          reason: `Executed in current Web Worker (${ua})`,
        }
      : {
          target,
          status: 'NOT_RUN',
          reason: notRunReason,
        },
  );
}

/**
 * Self-verifying probe for Spec 10.4 transferable 4-buffer pool inside a real Worker context.
 * Uses a real MessageChannel to confirm genuine ArrayBuffer detachment (byteLength === 0).
 */
async function runWorkerPoolProbe(
  workerEpoch: number,
  runId: string,
): Promise<GateOutcome> {
  const start = nowMs();
  const checks: Record<string, boolean> = {};
  const details: Record<string, number | string | boolean | null> = {};

  try {
    // 1. Odd bodyCount alignment check (Spec 10.4: align8(bodyCount * 28) + continuousJointCount * 8)
    const oddBodyCount = 3;
    const jointCount = 5;
    const rawPoseBytes = oddBodyCount * 28; // 84
    const alignedOffset = align8(rawPoseBytes); // 88
    const expectedTotal = snapshotByteLength(oddBodyCount, jointCount); // 128
    checks.oddBodyAlignment =
      rawPoseBytes === 84 && alignedOffset === 88 && expectedTotal === 128 && alignedOffset % 8 === 0;
    details.oddBodyCount = oddBodyCount;
    details.continuousJointCount = jointCount;
    details.alignedAnglesOffset = alignedOffset;
    details.snapshotByteLength = expectedTotal;

    // 2. Real MessageChannel transfer & detach lifecycle
    const channel = new MessageChannel();
    const pool = new WorkerSnapshotPool(workerEpoch);
    const gen1 = pool.reconfigure(runId, oddBodyCount, jointCount);

    const receivedSnapshots: SnapshotMessage[] = [];
    const receiver = new MainSnapshotReceiver(workerEpoch, (recycleMsg, transfer) => {
      channel.port2.postMessage(recycleMsg, transfer);
    });
    receiver.setRun(workerEpoch, runId);

    const recycleResults: Array<{ accepted: boolean; reason: string }> = [];

    channel.port1.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { type: string };
      if (msg.type === 'recycleBuffer') {
        const res = pool.recycle(ev.data);
        recycleResults.push(res);
      }
    };

    const waitNextPort2 = (): Promise<SnapshotMessage> =>
      new Promise((resolve) => {
        channel.port2.onmessage = (ev: MessageEvent) => {
          resolve(ev.data as SnapshotMessage);
        };
      });

    // Exhaust all 4 slots first without recycling to verify 5th acquire returns null (skip, no stall)
    const heldAtPort2: SnapshotMessage[] = [];
    for (let tick = 1; tick <= 4; tick += 1) {
      const slot = pool.acquireForFill();
      if (!slot) throw new Error(`Expected FREE slot at tick ${tick}`);
      slot.views.poses[0] = tick;
      slot.views.continuousJointAngles[0] = tick * Math.PI;

      const p = waitNextPort2();
      pool.commitTransfer(slot.bufferId, (buf) => {
        const snap: SnapshotMessage = {
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch,
          runId,
          type: 'snapshot',
          poolGeneration: slot.poolGeneration,
          bufferId: slot.bufferId,
          tick,
          bodyCount: oddBodyCount,
          continuousJointCount: jointCount,
          buffer: buf,
        };
        channel.port1.postMessage(snap, [buf]);
      });
      const got = await p;
      heldAtPort2.push(got);
    }

    checks.detachVerifiedOnAll4 = pool.stats.mainOwnedCount === 4 && pool.stats.freeCount === 0;

    // 5th acquire while all 4 are MAIN_OWNED must skip without stalling
    const droppedSlot = pool.acquireForFill();
    checks.exhaustionSkipsGracefully =
      droppedSlot === null && pool.stats.droppedSnapshots === 1;

    // Feed the 4 received snapshots into MainSnapshotReceiver (holds max 2, recycles older 2)
    for (const snap of heldAtPort2) {
      const views = createSnapshotViews(snap.buffer, snap.bodyCount, snap.continuousJointCount);
      const padAllZero = views.padding.every((b) => b === 0);
      if (!padAllZero) {
        throw new Error('Padding bytes were not zero-filled');
      }
      const r = receiver.onSnapshot(snap);
      if (r.accepted) receivedSnapshots.push(snap);
    }

    // Allow port2 -> port1 recycle messages to drain
    await new Promise((r) => setTimeout(r, 15));

    checks.mainHoldsAtMost2 = receiver.heldCount === 2;
    checks.recycledFirst2BackToFree =
      pool.stats.freeCount === 2 && pool.stats.mainOwnedCount === 2 && pool.stats.totalRecycled === 2;

    // Flush remaining 2 from receiver
    receiver.flushAndRecycleAll();
    await new Promise((r) => setTimeout(r, 15));
    checks.all4ReturnedFree = pool.stats.freeCount === 4 && pool.stats.mainOwnedCount === 0;

    // 3. Stale epoch / stale generation / byteLength mismatch rejection
    const staleEpochRes = pool.recycle({
      workerEpoch: workerEpoch + 99,
      runId,
      poolGeneration: gen1,
      bufferId: 0,
      buffer: new ArrayBuffer(expectedTotal),
    });
    checks.rejectsStaleEpoch = !staleEpochRes.accepted && staleEpochRes.reason === 'STALE_EPOCH';

    const gen2 = pool.reconfigure(runId, 4, 2);
    const staleGenRes = pool.recycle({
      workerEpoch,
      runId,
      poolGeneration: gen1,
      bufferId: 0,
      buffer: new ArrayBuffer(expectedTotal),
    });
    checks.rejectsStaleGeneration =
      gen2 === gen1 + 1 && !staleGenRes.accepted && staleGenRes.reason === 'STALE_GENERATION';

    const slotForBadLen = pool.acquireForFill();
    if (!slotForBadLen) throw new Error('Expected FREE slot in gen2');
    const pBad = waitNextPort2();
    pool.commitTransfer(slotForBadLen.bufferId, (buf) => {
      channel.port1.postMessage(
        {
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch,
          runId,
          type: 'snapshot',
          poolGeneration: slotForBadLen.poolGeneration,
          bufferId: slotForBadLen.bufferId,
          tick: 10,
          bodyCount: 4,
          continuousJointCount: 2,
          buffer: buf,
        },
        [buf],
      );
    });
    await pBad;

    const badLenRes = pool.recycle({
      workerEpoch,
      runId,
      poolGeneration: gen2,
      bufferId: slotForBadLen.bufferId,
      buffer: new ArrayBuffer(16),
    });
    checks.rejectsByteLengthMismatch =
      !badLenRes.accepted && badLenRes.reason === 'BYTE_LENGTH_MISMATCH';

    channel.port1.close();
    channel.port2.close();
    pool.dispose();

    const allPass = Object.values(checks).every(Boolean);
    for (const [k, v] of Object.entries(checks)) {
      details[k] = v;
    }
    details.receivedAcceptedCount = receivedSnapshots.length;
    details.recycleMessagesProcessed = recycleResults.length;

    return {
      id: 'PROBE_WORKER_POOL',
      name: '10.4 Transferable 4-Buffer Pool & Alignment Probe',
      category: 'worker_protocol',
      status: allPass ? 'PASS' : 'FAIL',
      durationMs: Math.max(0, nowMs() - start),
      metrics: details,
      notes: allPass
        ? 'Verified FREE->WORKER_FILL->MAIN_OWNED->FREE, real MessageChannel detach, align8 odd bodyCount padding, drop-without-stall, and stale epoch/generation/length rejection.'
        : 'One or more Worker 4-buffer pool invariants failed.',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'PROBE_WORKER_POOL',
      name: '10.4 Transferable 4-Buffer Pool & Alignment Probe',
      category: 'worker_protocol',
      status: 'FAIL',
      durationMs: Math.max(0, nowMs() - start),
      metrics: { ...details, error: message },
      notes: `Worker pool probe threw: ${message}`,
    };
  }
}

function readNumericMetric(
  gate: GateOutcome | undefined,
  keys: readonly string[],
): number | null {
  if (!gate) return null;
  for (const key of keys) {
    const val = gate.metrics[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return null;
}

function readStringMetric(
  gate: GateOutcome | undefined,
  keys: readonly string[],
): string | null {
  if (!gate) return null;
  for (const key of keys) {
    const val = gate.metrics[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return null;
}

function buildPercentileFromMetrics(
  gate: GateOutcome | undefined,
  prefix: string,
  defaultSampleCount = 1,
): PercentileStatsMs | null {
  if (!gate) return null;
  const p50 = readNumericMetric(gate, [`${prefix}P50Ms`, `${prefix}_p50_ms`]);
  const p95 = readNumericMetric(gate, [`${prefix}P95Ms`, `${prefix}_p95_ms`]);
  const p99 = readNumericMetric(gate, [`${prefix}P99Ms`, `${prefix}_p99_ms`]);
  if (p50 === null || p95 === null || p99 === null) return null;
  const minMs = readNumericMetric(gate, [`${prefix}MinMs`, `${prefix}_min_ms`]) ?? p50;
  const maxMs = readNumericMetric(gate, [`${prefix}MaxMs`, `${prefix}_max_ms`]) ?? p99;
  const meanMs = readNumericMetric(gate, [`${prefix}MeanMs`, `${prefix}_mean_ms`]) ?? p50;
  const sampleCount =
    readNumericMetric(gate, [`${prefix}Samples`, `${prefix}Count`, 'sampleCount']) ??
    defaultSampleCount;
  return { sampleCount, minMs, p50Ms: p50, p95Ms: p95, p99Ms: p99, maxMs, meanMs };
}

async function handleInit(msg: Extract<MainToWorkerMessage, { type: 'init' }>): Promise<void> {
  currentEpoch = msg.workerEpoch;
  try {
    const t0 = nowMs();
    if (!rapierModule) {
      rapierModule = await import('@dimforge/rapier3d-deterministic');
    }
    if (!probesModule) {
      probesModule = await import('@forge-arena/physics-probes');
    }
    if (!defaultWorldConfig) {
      const pr = await import('@forge-arena/physics-rapier');
      defaultWorldConfig = pr.DEFAULT_P0_WORLD_CONFIG;
    }
    const resp = await fetch(wasmUrl);
    if (!resp.ok) {
      throw new Error(`Failed to fetch Rapier WASM at ${wasmUrl}: HTTP ${resp.status}`);
    }
    const wasmBytes = new Uint8Array(await resp.arrayBuffer());
    const wasmSha256 = sha256Hex(wasmBytes);
    const coldWasmInitMs = Math.max(0, nowMs() - t0);
    const rapierVersion =
      typeof rapierModule.version === 'function' ? String(rapierModule.version()) : 'unknown';

    engineInfo = {
      packageName: '@dimforge/rapier3d-deterministic',
      packageVersion: RAPIER_PACKAGE_VERSION,
      rapierVersion,
      wasmByteLength: wasmBytes.byteLength,
      wasmSha256,
      coldWasmInitMs,
    };
    initialized = true;
    activePool = new WorkerSnapshotPool(currentEpoch);

    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: null,
      requestId: msg.requestId,
      type: 'ready',
      engine: engineInfo,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: null,
      requestId: msg.requestId,
      type: 'error',
      code: 'WASM_INIT_FAILED',
      message,
      fatal: true,
    });
  }
}

async function handleBench(msg: Extract<MainToWorkerMessage, { type: 'bench' }>): Promise<void> {
  if (!initialized || !engineInfo) {
    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: msg.runId,
      requestId: msg.requestId,
      type: 'error',
      code: 'WORKER_NOT_INITIALIZED',
      message: 'Worker must be initialized via init before running bench.',
      fatal: false,
    });
    return;
  }

  activeBenchAbort?.abort();
  const abortController = new AbortController();
  activeBenchAbort = abortController;

  const include = msg.suite === 'p0-all' ? undefined : msg.suite;
  let totalStepsKnown = 11; // 10 physics-probes steps + 1 worker pool probe

  try {
    if (!probesModule) throw new Error('physics-probes not loaded');
    const suiteResult = await probesModule.runP0Suite({
      include,
      abortSignal: abortController.signal,
      onProgress: (ev) => {
        totalStepsKnown = ev.totalSteps + 1;
        post({
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: currentEpoch,
          runId: msg.runId,
          type: 'benchProgress',
          completedCount: ev.phase === 'done' ? ev.stepIndex + 1 : ev.stepIndex,
          totalCount: totalStepsKnown,
          currentGateId: ev.stepId,
        });
      },
    });

    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: msg.runId,
      type: 'benchProgress',
      completedCount: totalStepsKnown - 1,
      totalCount: totalStepsKnown,
      currentGateId: 'PROBE_WORKER_POOL',
    });

    const workerPoolGate = await runWorkerPoolProbe(currentEpoch, msg.runId);
    const allGates: GateOutcome[] = [...suiteResult.gates, workerPoolGate];

    let passed = 0;
    let failed = 0;
    let notRun = 0;
    for (const g of allGates) {
      if (g.status === 'PASS') passed += 1;
      else if (g.status === 'FAIL') failed += 1;
      else notRun += 1;
    }

    let overallStatus: WebApiStatus = suiteResult.status;
    if (workerPoolGate.status !== 'PASS' && overallStatus === 'OK') {
      overallStatus = 'BENCH_FAILED';
    }
    if (failed > 0 || notRun > 0) {
      if (overallStatus === 'OK') overallStatus = 'BENCH_FAILED';
    }

    // Extract performance & determinism metrics by explicit gate ID (no cross-gate fallbacks)
    const smallRoverGate = allGates.find((g) => g.id === 'PERF_SMALL_ROVER');
    const ph14Gate = allGates.find((g) => g.id === 'PH14_MAX_SCALE_48_160');
    const perfCheckpointGate = allGates.find((g) => g.id === 'PERF_CHECKPOINT_COST');
    const cf01Gate = allGates.find((g) => g.id === 'CF01_DETERMINISM_10X');

    const smallFixtureStepMs =
      smallRoverGate?.timings ??
      buildPercentileFromMetrics(smallRoverGate, 'outerTick') ??
      null;

    const maxFixture48BodiesStepMs =
      ph14Gate?.timings ??
      buildPercentileFromMetrics(ph14Gate, 'outerTick') ??
      null;

    const cpSampleCount = perfCheckpointGate?.timings?.sampleCount ?? 30;
    const checkpointSerializeMs = buildPercentileFromMetrics(
      perfCheckpointGate,
      'maxTake',
      cpSampleCount,
    );
    const checkpointRestoreMs =
      buildPercentileFromMetrics(perfCheckpointGate, 'maxRestore', cpSampleCount) ??
      perfCheckpointGate?.timings ??
      null;
    const smallCheckpointSerializeMs = buildPercentileFromMetrics(
      perfCheckpointGate,
      'smallTake',
      cpSampleCount,
    );
    const smallCheckpointRestoreMs = buildPercentileFromMetrics(
      perfCheckpointGate,
      'smallRestore',
      cpSampleCount,
    );

    const wasmMemoryBytes =
      readNumericMetric(ph14Gate, ['wasmFinalBytes', 'wasmPeakBytes', 'wasmLinearMemoryBytes', 'wasmMemoryBytes']) ??
      readNumericMetric(smallRoverGate, ['wasmFinalBytes', 'wasmPostWarmupBytes']);

    const stateDigest = readStringMetric(cf01Gate, ['stateDigest']);
    const checkpointDigest = readStringMetric(cf01Gate, ['checkpointDigest']);
    const repeatCount =
      readNumericMetric(cf01Gate, ['repeatCount', 'repeats']) ??
      msg.repeatDeterminism ??
      10;
    const allIdentical = cf01Gate?.metrics.allIdentical === true;
    const firstDivergenceRun = allIdentical
      ? null
      : (readNumericMetric(cf01Gate, ['firstDivergenceRun']) ?? 1);

    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown';
    const platform = typeof navigator !== 'undefined' ? navigator.platform ?? 'unknown' : 'unknown';
    const hardwareConcurrency =
      typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : null;

    const coverageMatrix = buildCoverageMatrix(ua, overallStatus);
    const releaseMatrixComplete = coverageMatrix.every((c) => c.status === 'PASS');

    const report: P0BenchReport = {
      reportVersion: 'p0-bench-1.0',
      scope: 'P0_CORE_ONLY',
      runId: msg.runId,
      workerEpoch: currentEpoch,
      timestampIso: new Date().toISOString(),
      status: overallStatus,
      releaseMatrixComplete,
      environment: {
        userAgent: ua,
        platform,
        hardwareConcurrency,
        devicePixelRatio: msg.clientEnv?.devicePixelRatio ?? null,
        viewport: msg.clientEnv?.viewport ?? null,
        secureContext: typeof self.isSecureContext === 'boolean' ? self.isSecureContext : false,
        online: msg.clientEnv?.online ?? (typeof navigator !== 'undefined' ? navigator.onLine : null),
        webglUsed: false,
      },
      engine: {
        ...engineInfo,
        solverConfig: {
          dtNumerator: 1,
          dtDenominator: 120,
          substeps: 2,
          solverIterations: defaultWorldConfig?.solverIterations ?? 8,
          maxCcdSubsteps: defaultWorldConfig?.maxCcdSubsteps ?? 2,
          trimeshFlags: 'FIX_INTERNAL_EDGES',
        },
      },
      performance: {
        smallFixtureStepMs,
        maxFixture48BodiesStepMs,
        checkpointSerializeMs,
        checkpointRestoreMs,
        smallCheckpointSerializeMs,
        smallCheckpointRestoreMs,
        wasmMemoryBytes,
        jsHeapUsedBytes: readJsHeapUsedBytes(),
      },
      determinism: {
        repeatCount,
        stateDigest,
        checkpointDigest,
        allIdentical,
        firstDivergenceRun,
      },
      summary: {
        total: allGates.length,
        passed,
        failed,
        notRun,
      },
      gates: allGates,
      deferredGates: P0_DEFERRED_GATES,
      coverageMatrix,
    };

    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: msg.runId,
      type: 'benchProgress',
      completedCount: totalStepsKnown,
      totalCount: totalStepsKnown,
      currentGateId: 'DONE',
    });

    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: msg.runId,
      requestId: msg.requestId,
      type: 'benchResult',
      report,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: msg.runId,
      requestId: msg.requestId,
      type: 'error',
      code: 'BENCH_EXECUTION_ERROR',
      message,
      fatal: false,
    });
  } finally {
    if (activeBenchAbort === abortController) {
      activeBenchAbort = null;
    }
  }
}

self.onmessage = (event: MessageEvent<MainToWorkerMessage>) => {
  const msg = event.data;
  if (!msg || msg.protocolVersion !== PROTOCOL_VERSION) {
    post({
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: currentEpoch,
      runId: null,
      type: 'error',
      code: 'PROTOCOL_VERSION_MISMATCH',
      message: `Unsupported protocolVersion: ${String((msg as { protocolVersion?: unknown })?.protocolVersion)}`,
      fatal: false,
    });
    return;
  }

  if (msg.type !== 'init' && msg.workerEpoch !== currentEpoch) {
    // Discard stale-epoch commands silently per Spec 10.4
    return;
  }

  switch (msg.type) {
    case 'init':
      void handleInit(msg);
      break;
    case 'bench':
      void handleBench(msg);
      break;
    case 'abort':
      activeBenchAbort?.abort();
      break;
    case 'recycleBuffer':
      if (activePool) {
        const res = activePool.recycle(msg);
        if (!res.accepted && res.reason !== 'STALE_GENERATION' && res.reason !== 'STALE_EPOCH') {
          post({
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: currentEpoch,
            runId: msg.runId,
            type: 'error',
            code: 'RECYCLE_BUFFER_REJECTED',
            message: `recycleBuffer rejected: ${res.reason}`,
            fatal: false,
            details: { bufferId: msg.bufferId, poolGeneration: msg.poolGeneration },
          });
        }
      }
      break;
    case 'dispose':
      activeBenchAbort?.abort();
      activePool?.dispose();
      activePool = null;
      initialized = false;
      post({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: currentEpoch,
        runId: null,
        requestId: msg.requestId,
        type: 'disposed',
      });
      break;
    case 'validate':
      post({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: currentEpoch,
        runId: msg.runId,
        requestId: msg.requestId,
        type: 'validation',
        ok: false,
        errors: [
          {
            code: 'NOT_IMPLEMENTED_IN_P0',
            message: 'Machine JSON validation is scheduled for Phase P1.',
          },
        ],
      });
      break;
    case 'load':
    case 'start':
    case 'pause':
    case 'resume':
    case 'step':
      post({
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: currentEpoch,
        runId: msg.runId,
        requestId: msg.requestId,
        type: 'error',
        code: 'NOT_IMPLEMENTED_IN_P0',
        message: `Command "${msg.type}" is reserved for Phase P1–P3 interactive runs.`,
        fatal: false,
      });
      break;
    default: {
      const _exhaustive: never = msg;
      void _exhaustive;
    }
  }
};
