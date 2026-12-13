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

import type {
  ValidateMessage,
  ValidationMessage,
  ValidationDiagnostic,
  MachineHashes,
  ValidationIrSummary,
} from './p1-validate-handler';
export type {
  ValidateMessage,
  ValidationMessage,
  ValidationDiagnostic,
  MachineHashes,
  ValidationIrSummary,
};

import type {
  LoadSimMessage,
  StartSimMessage,
  PauseSimMessage,
  ResumeSimMessage,
  StepSimMessage,
  LoadedSimMessage,
  TelemetryMessage,
  ResultMessage,
} from './p2-sim-handler';
export type {
  LoadSimMessage,
  StartSimMessage,
  PauseSimMessage,
  ResumeSimMessage,
  StepSimMessage,
  LoadedSimMessage,
  TelemetryMessage,
  ResultMessage,
};

import type {
  P3GenerateCourseMessage,
  P3CourseGeneratedMessage,
  P3RunMessage,
  P3RunResultMessage,
  P3ControlMessage,
  P3TelemetryMessage,
  P3VerifyReplayMessage,
  P3ReplayVerifiedMessage,
} from './p3-headless-handler';
export type {
  P3GenerateCourseMessage,
  P3CourseGeneratedMessage,
  P3RunMessage,
  P3RunResultMessage,
  P3ControlMessage,
  P3TelemetryMessage,
  P3VerifyReplayMessage,
  P3ReplayVerifiedMessage,
};

export type MainToWorkerMessage =
  | InitMessage
  | ValidateMessage
  | P3GenerateCourseMessage
  | P3RunMessage
  | P3ControlMessage
  | P3VerifyReplayMessage
  | LoadSimMessage
  | StartSimMessage
  | PauseSimMessage
  | ResumeSimMessage
  | StepSimMessage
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
  | ValidationMessage
  | P3CourseGeneratedMessage
  | P3RunResultMessage
  | P3TelemetryMessage
  | P3ReplayVerifiedMessage
  | LoadedSimMessage
  | TelemetryMessage
  | ResultMessage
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
  if (!Number.isInteger(bytes) || bytes < 0) {
    throw new RangeError(`Invalid byte size for align8: ${bytes}`);
  }
  return Math.ceil(bytes / 8) * 8;
}

export function isArrayBufferDetached(
  buffer: ArrayBuffer,
  expectedByteLength?: number,
): boolean {
  const maybeDetached = (buffer as ArrayBuffer & { readonly detached?: boolean }).detached;
  if (typeof maybeDetached === 'boolean') {
    return maybeDetached;
  }
  if (expectedByteLength !== undefined && expectedByteLength > 0) {
    return buffer.byteLength === 0;
  }
  return false;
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

export interface SnapshotBufferViews {
  readonly poses: Float32Array;
  readonly padding: Uint8Array;
  readonly continuousJointAngles: Float64Array;
  readonly angleByteOffset: number;
  readonly totalByteLength: number;
}

export function createSnapshotViews(
  buffer: ArrayBuffer,
  bodyCount: number,
  continuousJointCount: number,
): SnapshotBufferViews {
  const poseBytes = bodyCount * POSE_BYTES_PER_BODY;
  const angleByteOffset = align8(poseBytes);
  const totalByteLength = angleByteOffset + continuousJointCount * ANGLE_BYTES_PER_JOINT;
  if (buffer.byteLength !== totalByteLength) {
    throw new RangeError(
      `Snapshot ArrayBuffer byteLength mismatch: expected ${totalByteLength}, got ${buffer.byteLength}`,
    );
  }
  return {
    poses: new Float32Array(buffer, 0, bodyCount * 7),
    padding: new Uint8Array(buffer, poseBytes, angleByteOffset - poseBytes),
    continuousJointAngles: new Float64Array(buffer, angleByteOffset, continuousJointCount),
    angleByteOffset,
    totalByteLength,
  };
}

export interface PoolBufferSlot {
  readonly bufferId: number;
  state: BufferOwnerState;
  buffer: ArrayBuffer | null;
}

export interface AcquiredSnapshotBuffer {
  readonly workerEpoch: number;
  readonly runId: string | null;
  readonly poolGeneration: number;
  readonly bufferId: number;
  readonly byteLength: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly poseByteOffset: number;
  readonly angleByteOffset: number;
  readonly buffer: ArrayBuffer;
}

export type RecycleRejectionReason =
  | 'EPOCH_MISMATCH'
  | 'RUN_ID_MISMATCH'
  | 'GENERATION_MISMATCH'
  | 'INVALID_BUFFER_ID'
  | 'STATE_MISMATCH'
  | 'BYTE_LENGTH_MISMATCH';

export interface RecycleResult {
  accepted: boolean;
  reason?: RecycleRejectionReason;
}

export interface BufferPoolStats {
  workerEpoch: number;
  runId: string | null;
  poolGeneration: number;
  bodyCount: number;
  continuousJointCount: number;
  byteLength: number;
  freeCount: number;
  workerFillCount: number;
  mainOwnedCount: number;
  skippedSnapshots: number;
  totalTransferred: number;
  totalRecycled: number;
}

/**
 * Worker-side 4-buffer transferable pool implementing the Section 10.4
 * FREE -> WORKER_FILL -> MAIN_OWNED -> FREE lifecycle.
 */
export class TransferableBufferPool {
  private readonly workerEpoch: number;
  private runId: string | null = null;
  private poolGeneration = 0;
  private bodyCount = 0;
  private continuousJointCount = 0;
  private byteLength = 0;
  private slots: PoolBufferSlot[] = [];
  private nextAcquireIndex = 0;
  private skippedSnapshots = 0;
  private totalTransferred = 0;
  private totalRecycled = 0;

  constructor(workerEpoch: number) {
    this.workerEpoch = workerEpoch;
  }

  /**
   * Allocates a new generation of 4 zeroed ArrayBuffers whenever
   * bodyCount, continuousJointCount, or runId changes.
   */
  public configure(
    bodyCount: number,
    continuousJointCount: number,
    runId: string | null = null,
  ): number {
    const nextByteLength = computeSnapshotByteLength(bodyCount, continuousJointCount);
    this.poolGeneration += 1;
    this.runId = runId;
    this.bodyCount = bodyCount;
    this.continuousJointCount = continuousJointCount;
    this.byteLength = nextByteLength;
    this.slots = [];
    this.nextAcquireIndex = 0;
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
    const slotCount = this.slots.length;
    for (let offset = 0; offset < slotCount; offset += 1) {
      const idx = (this.nextAcquireIndex + offset) % slotCount;
      const slot = this.slots[idx]!;
      if (
        slot.state === 'FREE' &&
        slot.buffer !== null &&
        !isArrayBufferDetached(slot.buffer, this.byteLength) &&
        slot.buffer.byteLength === this.byteLength
      ) {
        this.nextAcquireIndex = (idx + 1) % slotCount;
        slot.state = 'WORKER_FILL';
        const poseBytes = this.bodyCount * POSE_BYTES_PER_BODY;
        const angleByteOffset = align8(poseBytes);
        // Zero out any padding bytes between pose float32s and angle float64s.
        if (angleByteOffset > poseBytes) {
          new Uint8Array(slot.buffer, poseBytes, angleByteOffset - poseBytes).fill(0);
        }
        return {
          workerEpoch: this.workerEpoch,
          runId: this.runId,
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
   * Exception-safe transferable commit (Section 10.4):
   * Invokes transferFn(buffer), verifies genuine ArrayBuffer detachment independently
   * of byteLength (handling 0-byte configure(0, 0) buffers cleanly), and transitions
   * WORKER_FILL -> MAIN_OWNED only after transfer succeeds.
   * If transferFn throws before detaching, the slot remains intact in WORKER_FILL;
   * if transferFn throws after already detaching the buffer, a fresh ArrayBuffer is
   * reallocated for the slot before rethrowing so no detached buffer is ever stranded.
   */
  public commitTransfer(bufferId: number, transferFn: (buffer: ArrayBuffer) => void): void {
    const slot = this.slots[bufferId];
    if (!slot || slot.state !== 'WORKER_FILL' || slot.buffer === null) {
      throw new Error(
        `Cannot transfer buffer ${bufferId}: expected WORKER_FILL with owned buffer (got ${slot?.state ?? 'MISSING'})`,
      );
    }
    const buf = slot.buffer;
    try {
      transferFn(buf);
    } catch (err) {
      if (isArrayBufferDetached(buf, this.byteLength)) {
        slot.buffer = new ArrayBuffer(this.byteLength);
      }
      throw err;
    }
    if (!isArrayBufferDetached(buf, this.byteLength)) {
      throw new Error(
        `Transferable detach verification failed for buffer ${bufferId}: buffer is still attached (byteLength=${buf.byteLength})`,
      );
    }
    slot.buffer = null;
    slot.state = 'MAIN_OWNED';
    this.totalTransferred += 1;
  }

  /**
   * Marks a buffer as transferred to the main thread after postMessage has already detached it.
   * Verifies that the buffer was genuinely detached before clearing reference.
   */
  public markTransferredToMain(bufferId: number): void {
    const slot = this.slots[bufferId];
    if (!slot || slot.state !== 'WORKER_FILL' || slot.buffer === null) {
      throw new Error(`Cannot transfer buffer ${bufferId}: invalid state ${slot?.state ?? 'MISSING'}`);
    }
    if (!isArrayBufferDetached(slot.buffer, this.byteLength)) {
      throw new Error(
        `Cannot mark buffer ${bufferId} as MAIN_OWNED: buffer is not detached (byteLength=${slot.buffer.byteLength})`,
      );
    }
    slot.state = 'MAIN_OWNED';
    slot.buffer = null;
    this.totalTransferred += 1;
  }

  /**
   * Returns a buffer to FREE if a fill was aborted before transfer.
   */
  public releaseUnstartedFill(bufferId: number): void {
    const slot = this.slots[bufferId];
    if (!slot || slot.state !== 'WORKER_FILL' || slot.buffer === null) {
      return;
    }
    slot.state = 'FREE';
  }

  /**
   * Validates and recycles a buffer returned from the main thread.
   * Buffers from older epochs, runs, or generations are safely discarded without mixing into the active pool.
   */
  public recycleFromMain(message: Pick<
    RecycleBufferMessage,
    'workerEpoch' | 'runId' | 'poolGeneration' | 'bufferId' | 'byteLength' | 'buffer'
  >): RecycleResult {
    if (
      !(message.buffer instanceof ArrayBuffer) ||
      isArrayBufferDetached(message.buffer, this.byteLength)
    ) {
      return { accepted: false, reason: 'BYTE_LENGTH_MISMATCH' };
    }
    if (message.workerEpoch !== this.workerEpoch) {
      return { accepted: false, reason: 'EPOCH_MISMATCH' };
    }
    if (message.runId !== this.runId) {
      return { accepted: false, reason: 'RUN_ID_MISMATCH' };
    }
    if (message.poolGeneration !== this.poolGeneration) {
      return { accepted: false, reason: 'GENERATION_MISMATCH' };
    }
    const slot = this.slots[message.bufferId];
    if (!slot) {
      return { accepted: false, reason: 'INVALID_BUFFER_ID' };
    }
    if (slot.state !== 'MAIN_OWNED' || slot.buffer !== null) {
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
    this.totalRecycled += 1;
    return { accepted: true };
  }

  public dispose(): void {
    this.poolGeneration += 1;
    this.runId = null;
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
      runId: this.runId,
      poolGeneration: this.poolGeneration,
      bodyCount: this.bodyCount,
      continuousJointCount: this.continuousJointCount,
      byteLength: this.byteLength,
      freeCount,
      workerFillCount,
      mainOwnedCount,
      skippedSnapshots: this.skippedSnapshots,
      totalTransferred: this.totalTransferred,
      totalRecycled: this.totalRecycled,
    };
  }
}

export function isValidProtocolVersion(version: unknown): version is ProtocolVersion {
  return version === PROTOCOL_VERSION;
}

// ============================================================================
// NaN/Infinity-Safe Metric Tracking (PR #8 U06)
// ============================================================================

/**
 * Stateless NaN-safe max helper: returns NaN if either `currentMax` or `candidate`
 * is non-finite (never silently drops NaN via `NaN > currentMax === false`).
 */
export function trackMaxFinite(currentMax: number, candidate: number): number {
  if (!Number.isFinite(currentMax) || !Number.isFinite(candidate)) {
    return Number.NaN;
  }
  return candidate > currentMax ? candidate : currentMax;
}

/**
 * Stateless NaN-safe min helper: returns NaN if `candidate` is non-finite or `currentMin` is NaN.
 * Allows `currentMin === Infinity` as an uninitialized sentinel.
 */
export function trackMinFinite(currentMin: number, candidate: number): number {
  if (Number.isNaN(currentMin) || !Number.isFinite(candidate)) {
    return Number.NaN;
  }
  return candidate < currentMin ? candidate : currentMin;
}

/**
 * Asserts every numeric value in `values` is finite; throws a descriptive Error
 * if any value is NaN or ±Infinity.
 */
export function assertFiniteStep(label: string, values: readonly number[]): void {
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]!;
    if (!Number.isFinite(v)) {
      throw new Error(`Non-finite value detected in ${label}[${i}]: ${String(v)}`);
    }
  }
}

/**
 * Returns true iff every numeric entry in a gate metrics record is finite (not NaN or ±Infinity).
 */
export function areGateMetricsFinite(
  metrics: Readonly<Record<string, number | string | boolean | null>>,
): boolean {
  for (const val of Object.values(metrics)) {
    if (typeof val === 'number' && !Number.isFinite(val)) {
      return false;
    }
  }
  return true;
}

/**
 * Latched NaN/Infinity-safe accumulator for multi-step physics gates.
 * Any non-finite observation latches `allFinite = false` and records `firstViolation`,
 * preventing `NaN > max` or `NaN < min` from silently passing a corrupted step.
 */
export class FiniteMetricTracker {
  private _allFinite = true;
  private _firstViolation: string | null = null;
  private readonly _maxValues = new Map<string, number>();
  private readonly _minValues = new Map<string, number>();

  public get allFinite(): boolean {
    return this._allFinite;
  }

  public get firstViolation(): string | null {
    return this._firstViolation;
  }

  private recordViolation(label: string, value: number): void {
    if (this._allFinite) {
      this._allFinite = false;
      this._firstViolation = `${label}=${String(value)}`;
    }
  }

  public checkFinite(label: string, ...values: readonly number[]): boolean {
    for (let i = 0; i < values.length; i += 1) {
      const v = values[i]!;
      if (!Number.isFinite(v)) {
        this.recordViolation(values.length === 1 ? label : `${label}[${i}]`, v);
        return false;
      }
    }
    return true;
  }

  public trackMax(label: string, value: number, initial = 0): number {
    if (!Number.isFinite(value)) {
      this.recordViolation(label, value);
      this._maxValues.set(label, Number.NaN);
      return Number.NaN;
    }
    const prev = this._maxValues.has(label) ? this._maxValues.get(label)! : initial;
    const next = trackMaxFinite(prev, value);
    this._maxValues.set(label, next);
    return next;
  }

  public trackMin(label: string, value: number, initial = Infinity): number {
    if (!Number.isFinite(value)) {
      this.recordViolation(label, value);
      this._minValues.set(label, Number.NaN);
      return Number.NaN;
    }
    const prev = this._minValues.has(label) ? this._minValues.get(label)! : initial;
    const next = trackMinFinite(prev, value);
    this._minValues.set(label, next);
    return next;
  }

  public getMax(label: string, fallback = 0): number {
    return this._maxValues.has(label) ? this._maxValues.get(label)! : fallback;
  }

  public getMin(label: string, fallback = 0): number {
    return this._minValues.has(label) ? this._minValues.get(label)! : fallback;
  }
}
