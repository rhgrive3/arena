import type {
  GateOutcome,
  GateStatus,
  PercentileStatsMs,
  WebApiStatus,
} from '@forge-arena/physics-rapier';

export const PROTOCOL_VERSION = 1 as const;
export const POOL_SIZE = 4 as const;

export type BufferId = 0 | 1 | 2 | 3;
export type BufferOwnerState = 'FREE' | 'WORKER_FILL' | 'MAIN_OWNED';

export interface ProtocolDiagnostic {
  readonly code: string;
  readonly path?: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface EngineRuntimeInfo {
  readonly packageName: '@dimforge/rapier3d-deterministic';
  readonly packageVersion: string;
  readonly rapierVersion: string;
  readonly wasmByteLength: number;
  readonly wasmSha256: string;
  readonly coldWasmInitMs: number;
}

export interface DeferredGateEntry {
  readonly id: string;
  readonly phase: 'P1' | 'P2' | 'P3';
  readonly status: 'NOT_RUN';
  readonly reason: string;
}

export interface CoverageMatrixEntry {
  readonly target:
    | 'desktop-chromium'
    | 'desktop-firefox'
    | 'desktop-webkit'
    | 'ios-ipad-mini-6'
    | 'android-nothing';
  readonly status: GateStatus;
  readonly reason: string;
}

export interface P0BenchReport {
  readonly reportVersion: 'p0-bench-1.0';
  readonly scope: 'P0_CORE_ONLY';
  readonly runId: string;
  readonly workerEpoch: number;
  readonly timestampIso: string;
  readonly status: WebApiStatus;
  readonly releaseMatrixComplete: boolean;
  readonly environment: {
    readonly userAgent: string;
    readonly platform: string;
    readonly hardwareConcurrency: number | null;
    readonly devicePixelRatio: number | null;
    readonly viewport: { readonly width: number; readonly height: number } | null;
    readonly secureContext: boolean;
    readonly online: boolean | null;
    readonly webglUsed: false;
  };
  readonly engine: EngineRuntimeInfo & {
    readonly solverConfig: {
      readonly dtNumerator: 1;
      readonly dtDenominator: 120;
      readonly substeps: 2;
      readonly solverIterations: number;
      readonly maxCcdSubsteps: number;
      readonly trimeshFlags: string;
    };
  };
  readonly performance: {
    readonly smallFixtureStepMs: PercentileStatsMs | null;
    readonly maxFixture48BodiesStepMs: PercentileStatsMs | null;
    readonly checkpointSerializeMs: PercentileStatsMs | null;
    readonly checkpointRestoreMs: PercentileStatsMs | null;
    readonly smallCheckpointSerializeMs: PercentileStatsMs | null;
    readonly smallCheckpointRestoreMs: PercentileStatsMs | null;
    readonly wasmMemoryBytes: number | null;
    readonly jsHeapUsedBytes: number | null;
  };
  readonly determinism: {
    readonly repeatCount: number;
    readonly stateDigest: string | null;
    readonly checkpointDigest: string | null;
    readonly allIdentical: boolean;
    readonly firstDivergenceRun: number | null;
  };
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly notRun: number;
  };
  readonly gates: readonly GateOutcome[];
  readonly deferredGates: readonly DeferredGateEntry[];
  readonly coverageMatrix: readonly CoverageMatrixEntry[];
}

export interface MessageEnvelope {
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly workerEpoch: number;
  readonly runId: string | null;
  readonly requestId?: string;
}

export interface RecycleBufferMessage extends MessageEnvelope {
  readonly type: 'recycleBuffer';
  readonly runId: string;
  readonly poolGeneration: number;
  readonly bufferId: BufferId;
  readonly buffer: ArrayBuffer;
}

export interface SnapshotMessage extends MessageEnvelope {
  readonly type: 'snapshot';
  readonly runId: string;
  readonly poolGeneration: number;
  readonly bufferId: BufferId;
  readonly tick: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly buffer: ArrayBuffer;
}

export type MainToWorkerMessage =
  | (MessageEnvelope & { readonly type: 'init'; readonly runId: null })
  | (MessageEnvelope & {
      readonly type: 'validate';
      readonly runId: string;
      readonly payload: unknown;
    })
  | (MessageEnvelope & {
      readonly type: 'load';
      readonly runId: string;
      readonly fixtureId: string;
      readonly config?: Record<string, unknown>;
    })
  | (MessageEnvelope & { readonly type: 'start'; readonly runId: string })
  | (MessageEnvelope & { readonly type: 'pause'; readonly runId: string })
  | (MessageEnvelope & { readonly type: 'resume'; readonly runId: string })
  | (MessageEnvelope & { readonly type: 'step'; readonly runId: string; readonly count: number })
  | (MessageEnvelope & { readonly type: 'abort'; readonly runId: string; readonly reason?: string })
  | (MessageEnvelope & { readonly type: 'dispose'; readonly runId: null })
  | RecycleBufferMessage
  | (MessageEnvelope & {
      readonly type: 'bench';
      readonly runId: string;
      readonly suite: 'p0-all' | readonly string[];
      readonly repeatDeterminism?: number;
      readonly clientEnv?: {
        readonly devicePixelRatio: number | null;
        readonly viewport: { readonly width: number; readonly height: number } | null;
        readonly online: boolean | null;
      };
    });

export type WorkerToMainMessage =
  | (MessageEnvelope & {
      readonly type: 'ready';
      readonly runId: null;
      readonly engine: EngineRuntimeInfo;
    })
  | (MessageEnvelope & {
      readonly type: 'validation';
      readonly runId: string;
      readonly ok: boolean;
      readonly errors: readonly ProtocolDiagnostic[];
    })
  | SnapshotMessage
  | (MessageEnvelope & {
      readonly type: 'telemetry';
      readonly runId: string;
      readonly tick: number;
      readonly metrics: Record<string, number | null>;
    })
  | (MessageEnvelope & {
      readonly type: 'result';
      readonly runId: string;
      readonly status: WebApiStatus;
      readonly payload: unknown;
    })
  | (MessageEnvelope & {
      readonly type: 'benchProgress';
      readonly runId: string;
      readonly completedCount: number;
      readonly totalCount: number;
      readonly currentGateId: string;
    })
  | (MessageEnvelope & {
      readonly type: 'benchResult';
      readonly runId: string;
      readonly report: P0BenchReport;
    })
  | (MessageEnvelope & {
      readonly type: 'error';
      readonly code: string;
      readonly message: string;
      readonly fatal: boolean;
      readonly details?: Record<string, unknown>;
    })
  | (MessageEnvelope & { readonly type: 'disposed'; readonly runId: null });

export function align8(n: number): number {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`align8 expects a non-negative integer, got ${String(n)}`);
  }
  return 8 * Math.ceil(n / 8);
}

export function snapshotByteLength(bodyCount: number, continuousJointCount: number): number {
  if (!Number.isInteger(bodyCount) || bodyCount < 0) {
    throw new RangeError(`bodyCount must be a non-negative integer, got ${String(bodyCount)}`);
  }
  if (!Number.isInteger(continuousJointCount) || continuousJointCount < 0) {
    throw new RangeError(
      `continuousJointCount must be a non-negative integer, got ${String(continuousJointCount)}`,
    );
  }
  return align8(bodyCount * 28) + continuousJointCount * 8;
}

export interface SnapshotBufferViews {
  readonly poses: Float32Array;
  readonly padding: Uint8Array;
  readonly continuousJointAngles: Float64Array;
  readonly anglesByteOffset: number;
  readonly totalByteLength: number;
}

export function createSnapshotViews(
  buffer: ArrayBuffer,
  bodyCount: number,
  continuousJointCount: number,
): SnapshotBufferViews {
  const posesBytes = bodyCount * 28;
  const anglesByteOffset = align8(posesBytes);
  const totalByteLength = anglesByteOffset + continuousJointCount * 8;
  if (buffer.byteLength !== totalByteLength) {
    throw new RangeError(
      `Snapshot ArrayBuffer byteLength mismatch: expected ${totalByteLength}, got ${buffer.byteLength}`,
    );
  }
  const poses = new Float32Array(buffer, 0, bodyCount * 7);
  const padding = new Uint8Array(buffer, posesBytes, anglesByteOffset - posesBytes);
  const continuousJointAngles = new Float64Array(
    buffer,
    anglesByteOffset,
    continuousJointCount,
  );
  return { poses, padding, continuousJointAngles, anglesByteOffset, totalByteLength };
}

interface PoolSlot {
  readonly bufferId: BufferId;
  state: BufferOwnerState;
  buffer: ArrayBuffer | null;
}

export interface AcquiredSnapshotSlot {
  readonly poolGeneration: number;
  readonly bufferId: BufferId;
  readonly buffer: ArrayBuffer;
  readonly views: SnapshotBufferViews;
}

export type RecycleRejectionReason =
  | 'OK'
  | 'STALE_EPOCH'
  | 'STALE_GENERATION'
  | 'INVALID_BUFFER_ID'
  | 'INVALID_STATE'
  | 'BYTE_LENGTH_MISMATCH';

export interface RecycleOutcome {
  readonly accepted: boolean;
  readonly reason: RecycleRejectionReason;
}

/**
 * Spec 10.4 Transferable 4-buffer pool (Worker side).
 * Lifecycle per slot: FREE -> WORKER_FILL -> MAIN_OWNED -> FREE.
 */
export class WorkerSnapshotPool {
  readonly workerEpoch: number;
  private runId: string | null = null;
  private poolGeneration = 0;
  private bodyCount = 0;
  private continuousJointCount = 0;
  private expectedByteLength = 0;
  private slots: PoolSlot[] = [];
  private droppedSnapshots = 0;
  private totalTransferred = 0;
  private totalRecycled = 0;

  constructor(workerEpoch: number) {
    if (!Number.isInteger(workerEpoch) || workerEpoch < 1) {
      throw new RangeError(`workerEpoch must be a positive integer, got ${String(workerEpoch)}`);
    }
    this.workerEpoch = workerEpoch;
  }

  get currentGeneration(): number {
    return this.poolGeneration;
  }

  get currentRunId(): string | null {
    return this.runId;
  }

  get currentBodyCount(): number {
    return this.bodyCount;
  }

  get currentContinuousJointCount(): number {
    return this.continuousJointCount;
  }

  get byteLength(): number {
    return this.expectedByteLength;
  }

  get stats(): {
    readonly poolGeneration: number;
    readonly freeCount: number;
    readonly workerFillCount: number;
    readonly mainOwnedCount: number;
    readonly droppedSnapshots: number;
    readonly totalTransferred: number;
    readonly totalRecycled: number;
  } {
    let freeCount = 0;
    let workerFillCount = 0;
    let mainOwnedCount = 0;
    for (const slot of this.slots) {
      if (slot.state === 'FREE') freeCount += 1;
      else if (slot.state === 'WORKER_FILL') workerFillCount += 1;
      else mainOwnedCount += 1;
    }
    return {
      poolGeneration: this.poolGeneration,
      freeCount,
      workerFillCount,
      mainOwnedCount,
      droppedSnapshots: this.droppedSnapshots,
      totalTransferred: this.totalTransferred,
      totalRecycled: this.totalRecycled,
    };
  }

  reconfigure(runId: string, bodyCount: number, continuousJointCount: number): number {
    const byteLen = snapshotByteLength(bodyCount, continuousJointCount);
    this.poolGeneration += 1;
    this.runId = runId;
    this.bodyCount = bodyCount;
    this.continuousJointCount = continuousJointCount;
    this.expectedByteLength = byteLen;
    this.slots = ([0, 1, 2, 3] as const).map((bufferId) => ({
      bufferId,
      state: 'FREE' as BufferOwnerState,
      buffer: new ArrayBuffer(byteLen),
    }));
    return this.poolGeneration;
  }

  acquireForFill(): AcquiredSnapshotSlot | null {
    for (const slot of this.slots) {
      if (slot.state === 'FREE' && slot.buffer !== null) {
        slot.state = 'WORKER_FILL';
        const views = createSnapshotViews(
          slot.buffer,
          this.bodyCount,
          this.continuousJointCount,
        );
        views.padding.fill(0);
        return {
          poolGeneration: this.poolGeneration,
          bufferId: slot.bufferId,
          buffer: slot.buffer,
          views,
        };
      }
    }
    this.droppedSnapshots += 1;
    return null;
  }

  abortFill(bufferId: BufferId): void {
    const slot = this.slots[bufferId];
    if (!slot || slot.state !== 'WORKER_FILL' || slot.buffer === null) {
      throw new Error(`Cannot abort fill for slot ${bufferId}: invalid state`);
    }
    slot.state = 'FREE';
  }

  /**
   * Executes the transfer callback, transitions WORKER_FILL -> MAIN_OWNED, drops local reference,
   * and verifies that the transferred ArrayBuffer was actually detached (byteLength === 0).
   */
  commitTransfer(bufferId: BufferId, transferFn: (buffer: ArrayBuffer) => void): void {
    const slot = this.slots[bufferId];
    if (!slot || slot.state !== 'WORKER_FILL' || slot.buffer === null) {
      throw new Error(`Cannot transfer slot ${bufferId}: expected WORKER_FILL with owned buffer`);
    }
    const buf = slot.buffer;
    slot.buffer = null;
    slot.state = 'MAIN_OWNED';
    this.totalTransferred += 1;
    transferFn(buf);
    if (buf.byteLength !== 0) {
      throw new Error(
        `Transferable detach verification failed for slot ${bufferId}: byteLength=${buf.byteLength} (expected 0)`,
      );
    }
  }

  recycle(msg: {
    readonly workerEpoch: number;
    readonly runId: string;
    readonly poolGeneration: number;
    readonly bufferId: BufferId;
    readonly buffer: ArrayBuffer;
  }): RecycleOutcome {
    if (msg.workerEpoch !== this.workerEpoch) {
      return { accepted: false, reason: 'STALE_EPOCH' };
    }
    if (msg.poolGeneration !== this.poolGeneration || msg.runId !== this.runId) {
      // Spec 10.4: never mix stale generation buffers into the new pool
      return { accepted: false, reason: 'STALE_GENERATION' };
    }
    const slot = this.slots[msg.bufferId];
    if (!slot) {
      return { accepted: false, reason: 'INVALID_BUFFER_ID' };
    }
    if (slot.state !== 'MAIN_OWNED' || slot.buffer !== null) {
      return { accepted: false, reason: 'INVALID_STATE' };
    }
    if (!(msg.buffer instanceof ArrayBuffer) || msg.buffer.byteLength !== this.expectedByteLength) {
      return { accepted: false, reason: 'BYTE_LENGTH_MISMATCH' };
    }
    slot.buffer = msg.buffer;
    slot.state = 'FREE';
    this.totalRecycled += 1;
    return { accepted: true, reason: 'OK' };
  }

  dispose(): void {
    this.poolGeneration += 1;
    this.runId = null;
    this.slots = [];
  }
}

export type SnapshotReceiveReason =
  | 'OK'
  | 'STALE_EPOCH'
  | 'STALE_RUN'
  | 'NON_MONOTONIC_TICK'
  | 'VIEW_INACTIVE';

export interface SnapshotReceiveResult {
  readonly accepted: boolean;
  readonly reason: SnapshotReceiveReason;
}

/**
 * Spec 10.4 Main-thread snapshot receiver.
 * Holds at most 2 snapshots (prev, curr) and guarantees single recycle via try/finally.
 */
export class MainSnapshotReceiver {
  private workerEpoch: number;
  private activeRunId: string | null = null;
  private prev: SnapshotMessage | null = null;
  private curr: SnapshotMessage | null = null;
  private viewHidden = false;
  private contextLost = false;
  private readonly sendRecycle: (msg: RecycleBufferMessage, transfer: Transferable[]) => void;

  constructor(
    workerEpoch: number,
    sendRecycle: (msg: RecycleBufferMessage, transfer: Transferable[]) => void,
  ) {
    this.workerEpoch = workerEpoch;
    this.sendRecycle = sendRecycle;
  }

  get heldCount(): number {
    return (this.prev ? 1 : 0) + (this.curr ? 1 : 0);
  }

  get latestTick(): number | null {
    return this.curr ? this.curr.tick : null;
  }

  setRun(workerEpoch: number, runId: string | null): void {
    this.flushAndRecycleAll();
    this.workerEpoch = workerEpoch;
    this.activeRunId = runId;
  }

  setViewState(opts: { hidden?: boolean; contextLost?: boolean }): void {
    if (opts.hidden !== undefined) this.viewHidden = opts.hidden;
    if (opts.contextLost !== undefined) this.contextLost = opts.contextLost;
    if (this.viewHidden || this.contextLost) {
      this.flushAndRecycleAll();
    }
  }

  onSnapshot(msg: SnapshotMessage): SnapshotReceiveResult {
    if (msg.workerEpoch !== this.workerEpoch) {
      // Old worker is already terminated; drop buffer for GC instead of misrouting to the new worker
      return { accepted: false, reason: 'STALE_EPOCH' };
    }
    if (this.activeRunId === null || msg.runId !== this.activeRunId) {
      this.recycleMessage(msg);
      return { accepted: false, reason: 'STALE_RUN' };
    }
    if (this.viewHidden || this.contextLost) {
      this.recycleMessage(msg);
      return { accepted: false, reason: 'VIEW_INACTIVE' };
    }
    if (this.curr !== null && msg.tick <= this.curr.tick) {
      this.recycleMessage(msg);
      return { accepted: false, reason: 'NON_MONOTONIC_TICK' };
    }

    const toRelease = this.prev;
    try {
      this.prev = this.curr;
      this.curr = msg;
    } finally {
      if (toRelease !== null) {
        this.recycleMessage(toRelease);
      }
    }
    return { accepted: true, reason: 'OK' };
  }

  flushAndRecycleAll(): void {
    const first = this.prev;
    const second = this.curr;
    this.prev = null;
    this.curr = null;
    try {
      if (first !== null) this.recycleMessage(first);
    } finally {
      if (second !== null) this.recycleMessage(second);
    }
  }

  private recycleMessage(msg: SnapshotMessage): void {
    const buf = msg.buffer;
    if (buf.byteLength === 0) {
      return;
    }
    const recycleMsg: RecycleBufferMessage = {
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: msg.workerEpoch,
      runId: msg.runId,
      type: 'recycleBuffer',
      poolGeneration: msg.poolGeneration,
      bufferId: msg.bufferId,
      buffer: buf,
    };
    this.sendRecycle(recycleMsg, [buf]);
  }
}
