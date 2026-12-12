/**
 * FORGE ARENA — Web Worker Protocol & Transferable 4-Buffer Pool
 * Conforms to FORGE_ARENA_design_v1.3.md Section 10.4 & Section 12.
 */

export const PROTOCOL_VERSION = '1.0' as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

export type WebApiStatus =
  | 'OK'
  | 'INVALID_INPUT'
  | 'NUMERICAL_FAILURE'
  | 'HOST_ABORT'
  | 'BENCH_FAILED';

export type GateStatus = 'PASS' | 'FAIL' | 'NOT_RUN';

export type GateCategory = 'physics' | 'probe' | 'conformance' | 'perf';

export interface PercentileStats {
  samples: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

export interface GateResult {
  id: string;
  name: string;
  category: GateCategory;
  required: boolean;
  status: GateStatus;
  durationMs: number;
  summary: string;
  metrics: Record<string, number | string | boolean | null>;
  notes?: string[];
}

export interface BenchEnvironmentInfo {
  userAgent: string;
  hardwareConcurrency: number;
  rapierVersion: string;
  rapierPackage: string;
  runtime: 'browser-web-worker';
  webglUsed: false;
  workerEpoch: number;
  wasmInitMs: number;
  solverConfig: {
    externalHz: number;
    internalSubsteps: number;
    substepDt: number;
    numSolverIterations: number;
    maxCcdSubsteps: number;
    gravity: [number, number, number];
  };
}

export interface BenchPerformanceSummary {
  smallFixtureStepMs: PercentileStats;
  maxFixtureStepMs: PercentileStats;
  snapshotSmallMs: PercentileStats;
  restoreSmallMs: PercentileStats;
  snapshotMaxMs: PercentileStats;
  restoreMaxMs: PercentileStats;
  snapshotBytesSmall: number;
  snapshotBytesMax: number;
  wasmMemoryBytes: number | null;
  jsHeapUsedBytes: number | null;
}

export interface BenchSummaryCounts {
  totalGates: number;
  requiredGates: number;
  passed: number;
  failed: number;
  notRun: number;
  requiredPassed: number;
  requiredFailed: number;
  requiredNotRun: number;
  allRequiredPassed: boolean;
  totalDurationMs: number;
}

export interface P0BrowserBenchReport {
  reportVersion: '1.0';
  suite: 'forge-arena-p0-browser';
  protocolVersion: ProtocolVersion;
  runId: string;
  status: WebApiStatus;
  generatedAtIso: string;
  environment: BenchEnvironmentInfo;
  summary: BenchSummaryCounts;
  gates: GateResult[];
  performance: BenchPerformanceSummary;
}

export interface BenchRunOptions {
  /** Number of determinism runs for CF01 (default 10). */
  cf01Runs?: number;
  /** Number of external ticks for small-fixture performance benchmark (default 240). */
  perfSmallTicks?: number;
  /** Number of external ticks for max-fixture performance benchmark (default 120). */
  perfMaxTicks?: number;
}

/** Common envelope required on every message (Section 10.4). */
export interface MessageEnvelope {
  protocolVersion: ProtocolVersion;
  workerEpoch: number;
  runId: string | null;
  requestId?: string;
}

// ============================================================================
// Main -> Worker Discriminated Union
// ============================================================================

export interface InitMessage extends MessageEnvelope {
  type: 'init';
  runId: null;
}

export interface BenchMessage extends MessageEnvelope {
  type: 'bench';
  runId: string;
  options?: BenchRunOptions;
}

export interface AbortMessage extends MessageEnvelope {
  type: 'abort';
  reason?: string;
}

export interface DisposeMessage extends MessageEnvelope {
  type: 'dispose';
  runId: null;
}

export interface RecycleBufferMessage extends MessageEnvelope {
  type: 'recycleBuffer';
  poolGeneration: number;
  bufferId: number;
  byteLength: number;
  buffer: ArrayBuffer;
}

export type MainToWorkerMessage =
  | InitMessage
  | BenchMessage
  | AbortMessage
  | DisposeMessage
  | RecycleBufferMessage;

// ============================================================================
// Worker -> Main Discriminated Union
// ============================================================================

export interface ReadyMessage extends MessageEnvelope {
  type: 'ready';
  runId: null;
  rapierVersion: string;
  wasmInitMs: number;
  userAgent: string;
  hardwareConcurrency: number;
}

export interface ProgressMessage extends MessageEnvelope {
  type: 'progress';
  runId: string;
  gateId: string;
  gateName: string;
  completedCount: number;
  totalCount: number;
  status: GateStatus | 'RUNNING';
  elapsedMs: number;
}

export interface BenchResultMessage extends MessageEnvelope {
  type: 'benchResult';
  runId: string;
  report: P0BrowserBenchReport;
}

export interface SnapshotMessage extends MessageEnvelope {
  type: 'snapshot';
  runId: string;
  poolGeneration: number;
  bufferId: number;
  tick: number;
  bodyCount: number;
  continuousJointCount: number;
  buffer: ArrayBuffer;
}

export interface ErrorMessage extends MessageEnvelope {
  type: 'error';
  status: WebApiStatus;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface DisposedMessage extends MessageEnvelope {
  type: 'disposed';
  runId: null;
}

export type WorkerToMainMessage =
  | ReadyMessage
  | ProgressMessage
  | BenchResultMessage
  | SnapshotMessage
  | ErrorMessage
  | DisposedMessage;

// ============================================================================
// Transferable 4-Buffer Pool State Management (Section 10.4)
// ============================================================================

export const POOL_BUFFER_COUNT = 4 as const;
export const POSE_BYTES_PER_BODY = 28 as const; // float32 x 7 (pos3 + quat4)
export const ANGLE_BYTES_PER_JOINT = 8 as const; // float64 x 1

export type BufferOwnerState = 'FREE' | 'WORKER_FILL' | 'MAIN_OWNED';

export function align8(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError(`Invalid byte size for align8: ${bytes}`);
  }
  return Math.ceil(bytes / 8) * 8;
}

export function computeSnapshotByteLength(
  bodyCount: number,
  continuousJointCount: number,
): number {
  if (
    !Number.isInteger(bodyCount) ||
    bodyCount < 0 ||
    !Number.isInteger(continuousJointCount) ||
    continuousJointCount < 0
  ) {
    throw new RangeError(
      `Invalid snapshot counts: bodyCount=${bodyCount}, continuousJointCount=${continuousJointCount}`,
    );
  }
  return align8(bodyCount * POSE_BYTES_PER_BODY) + continuousJointCount * ANGLE_BYTES_PER_JOINT;
}

export interface PoolBufferSlot {
  readonly bufferId: number;
  state: BufferOwnerState;
  buffer: ArrayBuffer | null;
}

export interface AcquiredSnapshotBuffer {
  readonly workerEpoch: number;
  readonly poolGeneration: number;
  readonly bufferId: number;
  readonly byteLength: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly poseByteOffset: number;
  readonly angleByteOffset: number;
  readonly buffer: ArrayBuffer;
}

export interface RecycleResult {
  accepted: boolean;
  reason?: 'EPOCH_MISMATCH' | 'GENERATION_MISMATCH' | 'INVALID_BUFFER_ID' | 'STATE_MISMATCH' | 'BYTE_LENGTH_MISMATCH';
}

export interface BufferPoolStats {
  workerEpoch: number;
  poolGeneration: number;
  bodyCount: number;
  continuousJointCount: number;
  byteLength: number;
  freeCount: number;
  workerFillCount: number;
  mainOwnedCount: number;
  skippedSnapshots: number;
}

/**
 * Worker-side 4-buffer transferable pool implementing the Section 10.4
 * FREE -> WORKER_FILL -> MAIN_OWNED -> FREE lifecycle.
 */
export class TransferableBufferPool {
  private readonly workerEpoch: number;
  private poolGeneration = 0;
  private bodyCount = 0;
  private continuousJointCount = 0;
  private byteLength = 0;
  private slots: PoolBufferSlot[] = [];
  private skippedSnapshots = 0;

  constructor(workerEpoch: number) {
    this.workerEpoch = workerEpoch;
  }

  /**
   * Allocates a new generation of 4 zeroed ArrayBuffers whenever
   * bodyCount or continuousJointCount changes.
   */
  public configure(bodyCount: number, continuousJointCount: number): number {
    const nextByteLength = computeSnapshotByteLength(bodyCount, continuousJointCount);
    this.poolGeneration += 1;
    this.bodyCount = bodyCount;
    this.continuousJointCount = continuousJointCount;
    this.byteLength = nextByteLength;
    this.slots = [];
    for (let i = 0; i < POOL_BUFFER_COUNT; i += 1) {
      this.slots.push({
        bufferId: i,
        state: 'FREE',
        buffer: new ArrayBuffer(nextByteLength),
      });
    }
    return this.poolGeneration;
  }

  /**
   * Acquires a FREE buffer for worker fill. Returns null if all 4 buffers are in use
   * (caller must skip snapshot generation while continuing simulation/scoring).
   */
  public acquireForFill(): AcquiredSnapshotBuffer | null {
    for (const slot of this.slots) {
      if (slot.state === 'FREE' && slot.buffer !== null && slot.buffer.byteLength === this.byteLength) {
        slot.state = 'WORKER_FILL';
        const poseBytes = this.bodyCount * POSE_BYTES_PER_BODY;
        const angleByteOffset = align8(poseBytes);
        // Zero out any padding bytes between pose float32s and angle float64s.
        if (angleByteOffset > poseBytes) {
          new Uint8Array(slot.buffer, poseBytes, angleByteOffset - poseBytes).fill(0);
        }
        return {
          workerEpoch: this.workerEpoch,
          poolGeneration: this.poolGeneration,
          bufferId: slot.bufferId,
          byteLength: this.byteLength,
          bodyCount: this.bodyCount,
          continuousJointCount: this.continuousJointCount,
          poseByteOffset: 0,
          angleByteOffset,
          buffer: slot.buffer,
        };
      }
    }
    this.skippedSnapshots += 1;
    return null;
  }

  /**
   * Marks a buffer as transferred to the main thread. Clears the worker's
   * local reference so the detached buffer is never touched again.
   */
  public markTransferredToMain(bufferId: number): void {
    const slot = this.slots[bufferId];
    if (!slot || slot.state !== 'WORKER_FILL') {
      throw new Error(`Cannot transfer buffer ${bufferId}: invalid state ${slot?.state ?? 'MISSING'}`);
    }
    slot.state = 'MAIN_OWNED';
    slot.buffer = null;
  }

  /**
   * Returns a buffer to FREE if a fill was aborted before transfer.
   */
  public releaseUnstartedFill(bufferId: number): void {
    const slot = this.slots[bufferId];
    if (!slot || slot.state !== 'WORKER_FILL') {
      return;
    }
    slot.state = 'FREE';
  }

  /**
   * Validates and recycles a buffer returned from the main thread.
   * Buffers from older generations are safely discarded without mixing into the active pool.
   */
  public recycleFromMain(message: Pick<
    RecycleBufferMessage,
    'workerEpoch' | 'poolGeneration' | 'bufferId' | 'byteLength' | 'buffer'
  >): RecycleResult {
    if (!(message.buffer instanceof ArrayBuffer)) {
      return { accepted: false, reason: 'BYTE_LENGTH_MISMATCH' };
    }
    if (message.workerEpoch !== this.workerEpoch) {
      return { accepted: false, reason: 'EPOCH_MISMATCH' };
    }
    if (message.poolGeneration !== this.poolGeneration) {
      return { accepted: false, reason: 'GENERATION_MISMATCH' };
    }
    const slot = this.slots[message.bufferId];
    if (!slot) {
      return { accepted: false, reason: 'INVALID_BUFFER_ID' };
    }
    if (slot.state !== 'MAIN_OWNED') {
      return { accepted: false, reason: 'STATE_MISMATCH' };
    }
    if (
      message.byteLength !== this.byteLength ||
      message.buffer.byteLength !== this.byteLength
    ) {
      return { accepted: false, reason: 'BYTE_LENGTH_MISMATCH' };
    }
    slot.buffer = message.buffer;
    slot.state = 'FREE';
    return { accepted: true };
  }

  public dispose(): void {
    this.slots = [];
    this.byteLength = 0;
  }

  public getStats(): BufferPoolStats {
    let freeCount = 0;
    let workerFillCount = 0;
    let mainOwnedCount = 0;
    for (const slot of this.slots) {
      if (slot.state === 'FREE') freeCount += 1;
      else if (slot.state === 'WORKER_FILL') workerFillCount += 1;
      else if (slot.state === 'MAIN_OWNED') mainOwnedCount += 1;
    }
    return {
      workerEpoch: this.workerEpoch,
      poolGeneration: this.poolGeneration,
      bodyCount: this.bodyCount,
      continuousJointCount: this.continuousJointCount,
      byteLength: this.byteLength,
      freeCount,
      workerFillCount,
      mainOwnedCount,
      skippedSnapshots: this.skippedSnapshots,
    };
  }
}

export function isValidProtocolVersion(version: unknown): version is ProtocolVersion {
  return version === PROTOCOL_VERSION;
}
