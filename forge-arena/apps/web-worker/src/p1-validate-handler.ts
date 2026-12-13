/**
 * FORGE ARENA — P1 Web Worker Validate Handler, Epoch/RunId Guard & VM Probe
 *
 * Thin connection layer conforming to FORGE_ARENA_design_v1.3.md Sections 10.3, 10.4, and 12.
 * Delegates all JSON parsing, schema validation, catalog resolution, assembly, and VM execution
 * directly to the canonical P1 packages via public entrypoints only (zero duplicate logic):
 *   - `@forge-arena/protocol`
 *   - `@forge-arena/catalog`
 *   - `@forge-arena/assembly`
 *   - `@forge-arena/controller-vm`
 */

import {
  validateAndAssembleMachine,
  type MachineIR,
  type ValidateAndAssembleResult,
} from '@forge-arena/assembly';
import {
  CATALOG_HASH,
  CATALOG_VERSION,
  TERRAIN_OPEN_1_RULESET,
  type CompetitionRuleset,
} from '@forge-arena/catalog';
import {
  ControllerVm,
  VM_MAX_PROGRAM_LENGTH,
  VM_MAX_REGISTERS,
  VM_SCALE,
  computeVmStateDigest,
  type ControllerProgram,
  type SensorInputMap,
  type VmDiagCounts,
  type VmInstruction,
} from '@forge-arena/controller-vm';
import {
  MAX_DIAGNOSTICS as PROTOCOL_MAX_DIAGNOSTICS,
  MAX_JSON_BYTES,
  VALIDATION_ERROR_CODES,
  getRawNumberAtPointer,
  parseBoundedJson,
  type MachineHashes,
  type NormalizedMachine,
  type ValidationDiagnostic,
  type ValidationErrorCode,
} from '@forge-arena/protocol';
import {
  PROTOCOL_VERSION,
  isValidProtocolVersion,
  type MessageEnvelope,
  type PercentileStats,
} from './protocol';

export type { MachineHashes, ValidationDiagnostic, ValidationErrorCode };

// ============================================================================
// Constants & Limits Derived from Canonical P1 Packages (Spec 8.1, 10.4, 12)
// ============================================================================

export const MAX_DIAGNOSTICS = PROTOCOL_MAX_DIAGNOSTICS;
export const MAX_MACHINE_JSON_BYTES = MAX_JSON_BYTES;
export const DEFAULT_CATALOG_VERSION = CATALOG_VERSION;
export const DEFAULT_CATALOG_HASH: string = CATALOG_HASH;
export const DEFAULT_RULESET_ID = TERRAIN_OPEN_1_RULESET.id;

/** P1 formally supports only `terrain-open-1` (Spec 8.1). */
export const SUPPORTED_RULESET_IDS = [TERRAIN_OPEN_1_RULESET.id] as const;

export type SupportedRulesetId = (typeof SUPPORTED_RULESET_IDS)[number];

const SUPPORTED_RULESET_MAP: ReadonlyMap<string, CompetitionRuleset> = new Map([
  [TERRAIN_OPEN_1_RULESET.id, TERRAIN_OPEN_1_RULESET],
]);

const PROTOCOL_ERROR_CODE_SET: ReadonlySet<string> = new Set(VALIDATION_ERROR_CODES);

/** Ruleset limits derived directly from `@forge-arena/catalog` (`TERRAIN_OPEN_1_RULESET`). */
export const P1_LIMITS = Object.freeze({
  maxMassKg: TERRAIN_OPEN_1_RULESET.maxMassKg,
  maxCostCr: TERRAIN_OPEN_1_RULESET.maxCostCr,
  maxParts: TERRAIN_OPEN_1_RULESET.maxParts,
  maxRigidBodies: TERRAIN_OPEN_1_RULESET.maxDynamicBodies,
  maxColliders: TERRAIN_OPEN_1_RULESET.maxColliders,
  maxMovableJoints: TERRAIN_OPEN_1_RULESET.maxMovableJoints,
  maxActuators: TERRAIN_OPEN_1_RULESET.maxActuators,
  maxSensors: TERRAIN_OPEN_1_RULESET.maxSensors,
  maxMotorRatedPowerW: TERRAIN_OPEN_1_RULESET.maxTotalMotorRatedPowerW,
  minBodyMassKg: TERRAIN_OPEN_1_RULESET.minDynamicBodyMassKg,
  maxBoundsM: TERRAIN_OPEN_1_RULESET.maxEnvelopeM,
  maxRegisters: VM_MAX_REGISTERS,
  maxInstructions: VM_MAX_PROGRAM_LENGTH,
} as const);

const UTF8_ENCODER = new TextEncoder();
const VM_SCALE_NUM = Number(VM_SCALE);
/** Diagnostic-only bounded probe, not a competition run-length limit. */
export const MAX_VM_PROBE_TICKS = 1024;
function validProbeTicks(ticks: unknown): ticks is number {
  return typeof ticks === 'number' && Number.isSafeInteger(ticks) && ticks >= 1 && ticks <= MAX_VM_PROBE_TICKS;
}

// ============================================================================
// Protocol Message & Result Types (Spec Sections 10.4 & 12)
// ============================================================================

export type WorkerValidationErrorCode =
  | ValidationErrorCode
  | 'PROTOCOL_VERSION_MISMATCH'
  | 'CATALOG_HASH_MISMATCH'
  | 'RULESET_UNSUPPORTED';

export type WorkerValidationDiagnostic =
  | ValidationDiagnostic
  | {
      code: 'PROTOCOL_VERSION_MISMATCH' | 'CATALOG_HASH_MISMATCH' | 'RULESET_UNSUPPORTED';
      path: string;
      message: string;
      details?: Record<string, unknown>;
    };

export interface ValidateMessage extends MessageEnvelope {
  type: 'validate';
  runId: string;
  machineJson: string | Uint8Array;
  rulesetId?: string;
  expectedCatalogHash?: string;
  /** Optional number of VM control ticks to probe inside the Worker when valid. */
  probeVmTicks?: number;
}

export interface ValidationIrSummary {
  name: string;
  schemaVersion: string;
  catalogVersion: string;
  rulesetId: string;
  byteLength: number;
  partCount: number;
  rigidBodyCount: number;
  colliderCount: number;
  jointCount: number;
  fixedJointCount: number;
  movableJointCount: number;
  continuousJointCount: number;
  actuatorCount: number;
  sensorCount: number;
  totalMassKg: number;
  totalCostCr: number;
  totalMotorRatedPowerW: number;
  batteryCapacityWh: number;
  batteryMaxDischargeW: number;
  boundingBoxM: [number, number, number];
  initialCenterOfMassM: [number, number, number];
  maxDynamicRadiusM: number;
  controllerRegisters: number;
  controllerInstructions: number;
}

export interface ValidationMessage extends MessageEnvelope {
  type: 'validation';
  runId: string;
  status: 'OK' | 'INVALID_INPUT' | 'NUMERICAL_FAILURE';
  valid: boolean;
  catalogHash: string;
  hashes: MachineHashes | null;
  summary: ValidationIrSummary | null;
  diagnostics: WorkerValidationDiagnostic[];
  elapsedMs: number;
  vmProbe?: VmProbeResult | null;
}

export interface HandleValidateOptions {
  /** Optional ruleset override (defaults to lookup by `msg.rulesetId`). */
  rulesetOverride?: CompetitionRuleset;
  /** Optional catalog hash override for testing mismatch handling. */
  expectedCatalogHashOverride?: string;
  nowMs?: () => number;
}

export interface VmProbeOptions {
  /** Number of control ticks to execute (default: 10). */
  ticks?: number;
  /** Whether the VM is powered on each tick (default: true). */
  powered?: boolean;
  /** Optional sensor feed per tick (defaults to deterministic finite 0 for all machine sensors). */
  sensorFeed?: (tick: number) => SensorInputMap;
  /** Optional validate handler options. */
  validateOptions?: HandleValidateOptions;
}

export interface VmProbeResult {
  readonly executedTicks: number;
  readonly instructionCount: number;
  readonly registerCount: number;
  readonly finalDrives: Record<string, number>;
  readonly finalBrakes: Record<string, number>;
  readonly lastTickDiagFlags: number;
  readonly cumulativeDiagCounts: VmDiagCounts;
  readonly tickTimingMs: PercentileStats;
  readonly stateDigestHex: string;
}

export interface ValidateAndProbeVmResult {
  readonly validation: ValidationMessage;
  readonly vmProbe: VmProbeResult | null;
}

// ============================================================================
// Worker Epoch / RunId Exclusivity & Stale-Response Discard Guard (Spec 10.4)
// ============================================================================

export type GuardDecision =
  | { accept: true }
  | {
      accept: false;
      reason:
        | 'PROTOCOL_VERSION_MISMATCH'
        | 'STALE_EPOCH'
        | 'STALE_RUN_ID'
        | 'RUN_CONFLICT'
        | 'no_active_run';
    };

export interface P1GuardStats {
  readonly discardedStaleEpochCount: number;
  readonly discardedStaleRunCount: number;
}

/**
 * Pure check for whether an inbound/outbound message is stale relative to the
 * active `(workerEpoch, runId)` pair (Spec 10.4).
 * When `expectedRunId === null`, any message carrying a non-null `runId` is
 * rejected with `reason: 'no_active_run'`.
 */
export function evaluateEpochRunGuard(
  msg: Pick<MessageEnvelope, 'protocolVersion' | 'workerEpoch' | 'runId'>,
  expectedEpoch: number,
  expectedRunId: string | null,
): GuardDecision {
  if (!isValidProtocolVersion(msg.protocolVersion)) {
    return { accept: false, reason: 'PROTOCOL_VERSION_MISMATCH' };
  }
  if (msg.workerEpoch !== expectedEpoch) {
    return { accept: false, reason: 'STALE_EPOCH' };
  }
  if (expectedRunId === null) {
    if (msg.runId !== null) {
      return { accept: false, reason: 'no_active_run' };
    }
    return { accept: true };
  }
  if (msg.runId !== expectedRunId) {
    return { accept: false, reason: 'STALE_RUN_ID' };
  }
  return { accept: true };
}

/**
 * Stateful guard shared by worker-side and main-thread P1 validate orchestration.
 * Tracks monotonic `workerEpoch`, latest `activeRunId`, and observable stale discard counters.
 */
export class P1EpochRunGuard {
  private epoch: number;
  private activeRunId: string | null = null;
  private disposed = false;
  private _discardedStaleEpochCount = 0;
  private _discardedStaleRunCount = 0;

  constructor(initialEpoch = 1) {
    this.epoch = initialEpoch;
  }

  public get currentEpoch(): number {
    return this.epoch;
  }

  public get currentRunId(): string | null {
    return this.activeRunId;
  }

  public get isDisposed(): boolean {
    return this.disposed;
  }

  public get discardedStaleEpochCount(): number {
    return this._discardedStaleEpochCount;
  }

  public get discardedStaleRunCount(): number {
    return this._discardedStaleRunCount;
  }

  public getStats(): P1GuardStats {
    return {
      discardedStaleEpochCount: this._discardedStaleEpochCount,
      discardedStaleRunCount: this._discardedStaleRunCount,
    };
  }

  /** Explicitly record a stale-epoch message discarded by the host or worker. */
  public recordStaleEpochDiscard(): void {
    this._discardedStaleEpochCount += 1;
  }

  /** Advance epoch (e.g. on worker restart / new init); clears active run. */
  public advanceEpoch(nextEpoch?: number): number {
    const target = nextEpoch ?? this.epoch + 1;
    if (!Number.isInteger(target) || target <= this.epoch) {
      throw new RangeError(
        `Worker epoch must strictly increase: current=${this.epoch}, requested=${target}`,
      );
    }
    this.epoch = target;
    this.activeRunId = null;
    this.disposed = false;
    return this.epoch;
  }

  /** Register a new active runId for the current epoch with strict exclusivity. */
  public beginRun(runId: string, workerEpoch: number = this.epoch): GuardDecision {
    if (this.disposed || workerEpoch !== this.epoch) {
      this._discardedStaleEpochCount += 1;
      return { accept: false, reason: 'STALE_EPOCH' };
    }
    if (this.activeRunId !== null && this.activeRunId !== runId) {
      return { accept: false, reason: 'RUN_CONFLICT' };
    }
    this.activeRunId = runId;
    return { accept: true };
  }

  /** Complete an active run only if epoch & runId still match. */
  public endRun(runId: string, workerEpoch: number = this.epoch): boolean {
    if (workerEpoch !== this.epoch || this.activeRunId !== runId) {
      return false;
    }
    this.activeRunId = null;
    return true;
  }

  /** Main-thread helper to register/supersede the active runId for in-flight validate requests. */
  public registerRun(runId: string): void {
    this.activeRunId = runId;
  }

  /** Alias for `registerRun` when explicitly superseding an older in-flight validate. */
  public supersedeRun(runId: string): void {
    this.activeRunId = runId;
  }

  /** Verify whether a Worker -> Main validation response should be applied or discarded. */
  public shouldAcceptResponse(
    response: Pick<MessageEnvelope, 'protocolVersion' | 'workerEpoch' | 'runId'>,
  ): boolean {
    if (this.disposed) {
      this._discardedStaleEpochCount += 1;
      return false;
    }
    const decision = evaluateEpochRunGuard(response, this.epoch, this.activeRunId);
    if (!decision.accept) {
      if (decision.reason === 'STALE_EPOCH') {
        this._discardedStaleEpochCount += 1;
      } else if (decision.reason === 'STALE_RUN_ID' || decision.reason === 'no_active_run') {
        this._discardedStaleRunCount += 1;
      }
      return false;
    }
    return true;
  }

  public dispose(): void {
    this.disposed = true;
    this.activeRunId = null;
  }
}

// ============================================================================
// Internal Helpers
// ============================================================================

function roundToMicro(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function nowDefault(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : 0;
}

function inputByteLength(input: string | Uint8Array): number {
  if (input instanceof Uint8Array) return input.byteLength;
  if (typeof input === 'string') return UTF8_ENCODER.encode(input).byteLength;
  return 0;
}

function computePercentiles(samples: readonly number[]): PercentileStats {
  if (samples.length === 0) {
    return { samples: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return roundToMicro(sorted[idx]!);
  };
  let sum = 0;
  for (const s of sorted) sum += s;
  return {
    samples: sorted.length,
    minMs: roundToMicro(sorted[0]!),
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
    maxMs: roundToMicro(sorted[sorted.length - 1]!),
    meanMs: roundToMicro(sum / sorted.length),
  };
}

function buildIrSummary(
  ir: MachineIR,
  normalized: NormalizedMachine,
  rulesetId: string,
  byteLength: number,
): ValidationIrSummary {
  const m = ir.metrics;
  const totalJoints = normalized.joints.length;
  const fixedJointCount = Math.max(0, totalJoints - m.movableJointCount);
  const continuousJointCount = ir.movableJoints.filter(
    (j) => j.kind === 'hinge' && j.limit === null,
  ).length;

  return {
    name: ir.name,
    schemaVersion: ir.schemaVersion,
    catalogVersion: ir.catalogVersion,
    rulesetId,
    byteLength,
    partCount: m.partCount,
    rigidBodyCount: m.bodyCount,
    colliderCount: m.colliderCount,
    jointCount: totalJoints,
    fixedJointCount,
    movableJointCount: m.movableJointCount,
    continuousJointCount,
    actuatorCount: m.actuatorCount,
    sensorCount: m.sensorCount,
    totalMassKg: roundToMicro(m.totalMassKg),
    totalCostCr: m.totalCostCr,
    totalMotorRatedPowerW: m.totalMotorRatedPowerW,
    batteryCapacityWh: roundToMicro(m.batteryEnergyJ / 3600),
    batteryMaxDischargeW: m.batteryPowerW,
    boundingBoxM: [
      roundToMicro(m.envelopeM[0]),
      roundToMicro(m.envelopeM[1]),
      roundToMicro(m.envelopeM[2]),
    ],
    initialCenterOfMassM: [
      roundToMicro(m.centerOfMass[0]),
      roundToMicro(m.centerOfMass[1]),
      roundToMicro(m.centerOfMass[2]),
    ],
    maxDynamicRadiusM: roundToMicro(m.dynamicRadiusM),
    controllerRegisters: normalized.controller.registers,
    controllerInstructions: normalized.controller.program.length,
  };
}

function resolveCanonicalDiagnosticCode(
  rawCode: string,
  details?: Readonly<Record<string, unknown>>,
): ValidationErrorCode {
  const protoCode = details && typeof details.protocolCode === 'string' ? details.protocolCode : null;
  if (rawCode === 'SCHEMA_INVALID' && protoCode && PROTOCOL_ERROR_CODE_SET.has(protoCode)) {
    return protoCode as ValidationErrorCode;
  }
  if (rawCode === 'MASS_MIN') {
    return 'MIN_BODY_MASS';
  }
  if (PROTOCOL_ERROR_CODE_SET.has(rawCode)) {
    return rawCode as ValidationErrorCode;
  }
  return 'SCHEMA_INVALID';
}

function mapDiagnostics(result: ValidateAndAssembleResult): ValidationDiagnostic[] {
  return result.errors.slice(0, MAX_DIAGNOSTICS).map((err) => ({
    code: resolveCanonicalDiagnosticCode(err.code, err.details),
    path: err.path,
    message: err.message,
    ...(err.details !== undefined ? { details: { ...err.details } } : {}),
  }));
}

function resolveConstRawTokens(
  assembly: Extract<ValidateAndAssembleResult, { readonly ok: true }>,
  machineJson: string | Uint8Array,
): ReadonlyMap<number, string> | null {
  const fromAssembly = (
    assembly as { readonly constRawTokens?: ReadonlyMap<number, string> }
  ).constRawTokens;
  if (fromAssembly instanceof Map && fromAssembly.size > 0) {
    return fromAssembly;
  }
  const fromIr = (
    assembly.ir as {
      readonly controller?: {
        readonly constRawTokens?: ReadonlyMap<number, string> | Readonly<Record<string, string>>;
      };
    }
  ).controller?.constRawTokens;
  if (fromIr instanceof Map && fromIr.size > 0) {
    return fromIr;
  }
  if (fromIr && typeof fromIr === 'object') {
    const tokensFromIr = new Map<number, string>();
    for (const [key, raw] of Object.entries(fromIr)) {
      if (!/^(?:0|[1-9]\d*)$/.test(key) || typeof raw !== 'string') {
        continue;
      }
      const idx = Number(key);
      if (Number.isSafeInteger(idx)) {
        tokensFromIr.set(idx, raw);
      }
    }
    if (tokensFromIr.size > 0) {
      return tokensFromIr;
    }
  }

  // Fallback: extract exact decimal source tokens directly via @forge-arena/protocol's bounded parser
  const parsed = parseBoundedJson(machineJson);
  if (!parsed.ok) {
    return null;
  }
  const tokens = new Map<number, string>();
  const prog = assembly.normalizedMachine.controller.program;
  for (let i = 0; i < prog.length; i += 1) {
    if (prog[i]?.op === 'const') {
      const raw = getRawNumberAtPointer(parsed.ast, `/controller/program/${i}/value`);
      if (raw !== undefined) {
        tokens.set(i, raw);
      }
    }
  }
  return tokens;
}

interface InternalValidateResult {
  readonly message: ValidationMessage;
  readonly assembly: ValidateAndAssembleResult | null;
}

function executeValidateCore(
  msg: ValidateMessage,
  options: HandleValidateOptions = {},
): InternalValidateResult {
  const now = options.nowMs ?? nowDefault;
  const t0 = now();
  const rulesetId = msg?.rulesetId ?? DEFAULT_RULESET_ID;
  const expectedCatalogHash = options.expectedCatalogHashOverride ?? msg?.expectedCatalogHash;

  if (!msg || !isValidProtocolVersion(msg.protocolVersion)) {
    return {
      assembly: null,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: msg?.workerEpoch ?? 0,
        runId: msg?.runId ?? '',
        requestId: msg?.requestId,
        type: 'validation',
        status: 'INVALID_INPUT',
        valid: false,
        catalogHash: CATALOG_HASH,
        hashes: null,
        summary: null,
        diagnostics: [
          {
            code: 'PROTOCOL_VERSION_MISMATCH',
            path: '/protocolVersion',
            message: `Unsupported protocolVersion: ${String((msg as { protocolVersion?: unknown })?.protocolVersion)}`,
          },
        ],
        elapsedMs: roundToMicro(Math.max(0, now() - t0)),
      },
    };
  }

  if (typeof msg.runId !== 'string' || msg.runId.length === 0) {
    return {
      assembly: null,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: msg.workerEpoch,
        runId: '',
        requestId: msg.requestId,
        type: 'validation',
        status: 'INVALID_INPUT',
        valid: false,
        catalogHash: CATALOG_HASH,
        hashes: null,
        summary: null,
        diagnostics: [
          {
            code: 'SCHEMA_INVALID',
            path: '/runId',
            message: 'validate request requires a non-empty string runId.',
          },
        ],
        elapsedMs: roundToMicro(Math.max(0, now() - t0)),
      },
    };
  }

  const preDiags: WorkerValidationDiagnostic[] = [];
  const ruleset = options.rulesetOverride ?? SUPPORTED_RULESET_MAP.get(rulesetId);
  if (!ruleset) {
    preDiags.push({
      code: 'RULESET_UNSUPPORTED',
      path: '/rulesetId',
      message: `Unsupported rulesetId "${rulesetId}". P1 supports only: ${SUPPORTED_RULESET_IDS.join(', ')}.`,
      details: { rulesetId, supported: [...SUPPORTED_RULESET_IDS] },
    });
  }
  if (expectedCatalogHash !== undefined && expectedCatalogHash !== CATALOG_HASH) {
    preDiags.push({
      code: 'CATALOG_HASH_MISMATCH',
      path: '/catalogHash',
      message: `Catalog hash mismatch: expected ${expectedCatalogHash}, active ${CATALOG_HASH}.`,
      details: { expectedCatalogHash, actualCatalogHash: CATALOG_HASH },
    });
  }

  if (preDiags.length > 0 || !ruleset) {
    return {
      assembly: null,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: msg.workerEpoch,
        runId: msg.runId,
        requestId: msg.requestId,
        type: 'validation',
        status: 'INVALID_INPUT',
        valid: false,
        catalogHash: CATALOG_HASH,
        hashes: null,
        summary: null,
        diagnostics: preDiags.slice(0, MAX_DIAGNOSTICS),
        elapsedMs: roundToMicro(Math.max(0, now() - t0)),
      },
    };
  }

  if (typeof msg.machineJson !== 'string' && !(msg.machineJson instanceof Uint8Array)) {
    return {
      assembly: null,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: msg.workerEpoch,
        runId: msg.runId,
        requestId: msg.requestId,
        type: 'validation',
        status: 'INVALID_INPUT',
        valid: false,
        catalogHash: CATALOG_HASH,
        hashes: null,
        summary: null,
        diagnostics: [
          {
            code: 'SCHEMA_INVALID',
            path: '/machineJson',
            message: 'machineJson must be a string or Uint8Array.',
          },
        ],
        elapsedMs: roundToMicro(Math.max(0, now() - t0)),
      },
    };
  }

  const assembled = validateAndAssembleMachine(msg.machineJson, {
    ruleset,
    maxErrors: MAX_DIAGNOSTICS,
  });

  if (!assembled.ok) {
    const diagnostics = mapDiagnostics(assembled);
    const hasNumericalFailure = diagnostics.some((d) => d.code === 'NUMERICAL_FAILURE');
    return {
      assembly: assembled,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: msg.workerEpoch,
        runId: msg.runId,
        requestId: msg.requestId,
        type: 'validation',
        status: hasNumericalFailure ? 'NUMERICAL_FAILURE' : 'INVALID_INPUT',
        valid: false,
        catalogHash: CATALOG_HASH,
        hashes: null,
        summary: null,
        diagnostics,
        elapsedMs: roundToMicro(Math.max(0, now() - t0)),
      },
    };
  }

  const hashes: MachineHashes = {
    rawMachineHash: assembled.hashes.rawMachineHash,
    machineHash: assembled.hashes.machineHash,
    physicsHash: assembled.hashes.physicsHash,
  };

  const summary = buildIrSummary(
    assembled.ir,
    assembled.normalizedMachine,
    rulesetId,
    inputByteLength(msg.machineJson),
  );

  return {
    assembly: assembled,
    message: {
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: msg.workerEpoch,
      runId: msg.runId,
      requestId: msg.requestId,
      type: 'validation',
      status: 'OK',
      valid: true,
      catalogHash: CATALOG_HASH,
      hashes,
      summary,
      diagnostics: [],
      elapsedMs: roundToMicro(Math.max(0, now() - t0)),
    },
  };
}

// ============================================================================
// Public Pure Handler & Browser VM Probe Helper
// ============================================================================

/**
 * Pure P1 `validate` message handler (Spec 10.4 & 12).
 * Calls `@forge-arena/assembly` (`validateAndAssembleMachine`) + `@forge-arena/catalog` directly.
 */
export function handleValidateRequest(
  msg: ValidateMessage,
  options: HandleValidateOptions = {},
): ValidationMessage {
  if (msg.probeVmTicks !== undefined) {
    return validateAndProbeVm(msg, { ticks: msg.probeVmTicks, validateOptions: options }).validation;
  }
  return executeValidateCore(msg, options).message;
}

/**
 * Validates & assembles a machine JSON via `@forge-arena/assembly` and, when valid,
 * instantiates `@forge-arena/controller-vm`'s `ControllerVm` with exact source decimal
 * `constRawTokens` (preventing float64 degradation) to execute `ticks` deterministic
 * control ticks and measure per-tick timing & Tag 4 state digest.
 */
export function validateAndProbeVm(
  msg: ValidateMessage,
  probeOptions: VmProbeOptions = {},
): ValidateAndProbeVmResult {
  const ticks = probeOptions.ticks === undefined ? 10 : probeOptions.ticks;
  if (!validProbeTicks(ticks)) {
    return {
      validation: {
        protocolVersion: PROTOCOL_VERSION, workerEpoch: msg.workerEpoch, runId: msg.runId,
        requestId: msg.requestId, type: 'validation', status: 'INVALID_INPUT', valid: false,
        catalogHash: CATALOG_HASH, hashes: null, summary: null, elapsedMs: 0,
        diagnostics: [{ code: 'SCHEMA_INVALID', path: '/probeVmTicks', message: `Expected integer ticks in [1, ${MAX_VM_PROBE_TICKS}]` }],
      },
      vmProbe: null,
    };
  }
  const { message: validation, assembly } = executeValidateCore(msg, probeOptions.validateOptions);
  if (!validation.valid || !assembly || !assembly.ok) {
    return { validation, vmProbe: null };
  }

  const now = probeOptions.validateOptions?.nowMs ?? nowDefault;
  const powered = probeOptions.powered ?? true;
  const normalized = assembly.normalizedMachine;
  const constRawTokens = resolveConstRawTokens(assembly, msg.machineJson);

  const sensorIds = normalized.sensors.map((s) => s.id);
  const actuatorIds = normalized.actuators.map((a) => a.id);
  const instructions: VmInstruction[] = normalized.controller.program.map((inst, idx) => {
    if (inst.op === 'const') {
      const rawToken = constRawTokens?.get(idx);
      if (rawToken !== undefined) {
        return { ...(inst as Extract<VmInstruction, { op: 'const' }>), rawToken };
      }
    }
    return inst as VmInstruction;
  });

  const program: ControllerProgram = {
    registers: normalized.controller.registers,
    program: instructions,
  };

  const vm = new ControllerVm(program, { actuatorIds, sensorIds });

  const defaultSensors: Record<string, number> = {};
  for (const sId of sensorIds) {
    defaultSensors[sId] = 0;
  }

  const tickDurations: number[] = new Array(ticks);
  let lastFlags = 0;

  for (let t = 0; t < ticks; t += 1) {
    const provided = probeOptions.sensorFeed ? probeOptions.sensorFeed(t) : defaultSensors;
    const sensors: SensorInputMap =
      provided instanceof Map ? new Map<string, number | bigint>([...Object.entries(defaultSensors), ...provided]) : { ...defaultSensors, ...provided };
    const t0 = now();
    const out = vm.step({ tick: t, powered, sensors });
    tickDurations[t] = Math.max(0, now() - t0);
    lastFlags = out.lastTickDiagFlags;
  }

  const finalDrives: Record<string, number> = {};
  const finalBrakes: Record<string, number> = {};
  for (const actId of vm.actuatorOrder) {
    finalDrives[actId] = Number(vm.driveOutputs.get(actId) ?? 0n) / VM_SCALE_NUM;
    finalBrakes[actId] = Number(vm.brakeOutputs.get(actId) ?? 0n) / VM_SCALE_NUM;
  }

  const vmProbe: VmProbeResult = {
    executedTicks: ticks,
    instructionCount: program.program.length,
    registerCount: vm.registerCount,
    finalDrives,
    finalBrakes,
    lastTickDiagFlags: lastFlags,
    cumulativeDiagCounts: { ...vm.cumulativeDiagCounts },
    tickTimingMs: computePercentiles(tickDurations),
    stateDigestHex: computeVmStateDigest(vm),
  };

  return {
    validation: { ...validation, vmProbe },
    vmProbe,
  };
}
