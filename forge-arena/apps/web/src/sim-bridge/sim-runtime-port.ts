/**
 * FORGE ARENA — Simulation Runtime Port Interface (Spec v1.3 Sections 8.2, 8.3, 9.1, 10.4, 12)
 *
 * Strictly isolates P4/P5 UI & 3D rendering from P2/P3 physics simulation execution.
 * Every result carries explicit `runtimeMode` and `p2p3IntegrationGate` provenance flags
 * alongside Section 9.1's `resultVersion: "1.2"` and `verified: false` contract.
 */

import type { MachineIR } from '@forge-arena/assembly';
import type { MachineHashes } from '@forge-arena/protocol';
import type { BufferPoolStats } from '@forge-arena/web-worker';
import type {
  DecodedReplayV2,
  IncomingSnapshot,
  SnapshotBufferRef,
} from '@forge-arena/render/interpolation';
import type { CompetitionCourseKind, LabCourseId } from '@forge-arena/render/course-data';

export type SimRuntimeMode = 'TYPED_FIXTURE_ISOLATED' | 'LIVE_P2P3_WORKER';

export type P2P3IntegrationGate = 'NOT_RUN' | 'PASS' | 'FAIL';

export type SimCourseId =
  | 'practice-01'
  | LabCourseId
  | CompetitionCourseKind
  | (string & {});

export type SimRunMode =
  | 'practice'
  | 'arena'
  | 'lab-flat'
  | 'lab-hill'
  | 'lab-contact-step'
  | 'lab-endurance'
  | 'lab-manual';

/** Section 9 normative stop reasons. */
export type SimStopReason =
  | 'FINISHED'
  | 'TIME_LIMIT'
  | 'OUT_OF_BOUNDS'
  | 'ENVELOPE_LIMIT'
  | 'INVALID_DESIGN'
  | 'SIM_NUMERICAL_FAILURE'
  | 'VM_ERROR'
  | 'HOST_ABORT';

export type SimRunEventKind =
  | 'gate'
  | 'stall'
  | 'rollover'
  | 'airborne'
  | 'landing'
  | 'finish'
  | 'oob';

export interface SimRunEvent {
  readonly tick: number;
  readonly timeS: number;
  readonly kind: SimRunEventKind;
  readonly message: string;
  readonly progress: number;
  readonly details?: Readonly<Record<string, number | string | boolean | null>>;
}

/** Section 9.1 telemetry sample emitted during a simulation run. */
export interface TelemetrySample {
  readonly tick: number;
  readonly progress: number;
  readonly speedMps: number;
  readonly bodyUpDot: number;
  readonly batterySoc: number;
  readonly batteryPowerW: number;
  readonly motorCurrentA: number;
  readonly motorTorqueNm: number;
  readonly airborneS: number;
  readonly landingRelVelMps: number | null;
  readonly landingImpulseNs: number | null;
  readonly solverTrials: number;
  readonly contactCount: number;
  readonly batteryRemainingJ?: number;
  readonly contactAnomalies?: number;
  readonly constraintAnomalies?: number;
  readonly confirmedGateIndex?: number;
  readonly sensorValues?: Readonly<Record<string, number>>;
  readonly labMetrics?: { readonly contactStepTouched?: boolean; readonly contactStepCleared?: boolean; readonly enduranceShuttleCount?: number; readonly enduranceDistanceM?: number };
}

/** Section 8.3 score breakdown (initial calibration defaults: T_ref=6s, E_ref=3500J, C_max=1000cr). */
export interface SimScoreBreakdown {
  readonly progressPoints: number;
  readonly speedPoints: number;
  readonly energyPoints: number;
  readonly costPoints: number;
  readonly score: number;
  readonly tRefS: number;
  readonly eRefJ: number;
  readonly cMaxCr: number;
}

/** Section 9.1 exact JSON result schema + runtime provenance tags. */
export interface SimRunResult {
  readonly resultVersion: '1.2';
  readonly runId: string;
  readonly rawMachineHash: string;
  readonly machineHash: string;
  readonly physicsHash: string;
  readonly simCoreHash: string;
  readonly replayHash: string | null;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly courseHash: string;
  readonly dtNumerator: number;
  readonly dtDenominator: number;
  readonly ticks: number;
  readonly reason: SimStopReason;
  readonly progress: number;
  readonly energyJ: number;
  readonly massKg: number;
  readonly costCr: number;
  /** Numeric score for normal competition/practice runs; null for LAB modes and abnormal stops. */
  readonly score: number | null;
  readonly stateDigest: string;
  readonly verified: false;
  readonly runtimeMode: SimRuntimeMode;
  readonly p2p3IntegrationGate: P2P3IntegrationGate;
  readonly scoreBreakdown?: SimScoreBreakdown;
  readonly replayTruncated?: boolean;
}

export interface ManualActuatorChannelCommand {
  readonly command: number;
  readonly brake: boolean;
}

/**
 * Interactive LAB manual practice input snapshot (slider drive & brake maps keyed by actuator ID).
 */
export interface ManualActuatorInput {
  /** Signed drive commands in [-1, 1] keyed by actuator ID. */
  readonly drives?: Readonly<Record<string, number>>;
  /** Passive brake toggles (boolean or 0/1) keyed by actuator ID. */
  readonly brakes?: Readonly<Record<string, boolean | number>>;
  /** Alternative per-actuator command/brake records keyed by actuator ID. */
  readonly channels?: Readonly<Record<string, ManualActuatorChannelCommand>>;
}

export interface SimRunRequest {
  readonly runId: string;
  readonly machineIr: MachineIR;
  readonly machineJson?: string;
  readonly hashes: MachineHashes;
  readonly courseId: SimCourseId;
  readonly mode: SimRunMode;
  /** Deterministic PRNG seed when courseId selects a competition kind (hill/step/grip/offset/mixed). */
  readonly courseSeed?: number;
  readonly rulesetHash?: string;
  readonly catalogHash?: string;
  readonly courseHash?: string;
  /** Optional duration cap in seconds (defaults by course/mode). */
  readonly durationS?: number;
  /**
   * When true, paces ticks via setTimeout (~10 Hz) for live LAB & Manual Practice sessions.
   * Defaults to false for fast batch ARENA runs.
   */
  readonly realtimePace?: boolean;
  /** Wall-clock pacing multiplier when realtimePace is enabled (default 1). */
  readonly playbackSpeed?: number;
  /** If true, forces fast batch execution without wall-clock pacing. */
  readonly headless?: boolean;
  /** Whether to encode a Replay v2 binary (default true). */
  readonly recordReplay?: boolean;
  /** Pull-based manual actuator input provider sampled on each LAB manual tick. */
  readonly manualInputProvider?: () => ManualActuatorInput;
  /** Initial manual actuator commands for LAB manual practice mode. */
  readonly manualControls?: Readonly<Record<string, ManualActuatorChannelCommand>>;
}

export interface SimRunError {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface SimRunCallbacks {
  readonly onSnapshot?: (snapshot: IncomingSnapshot) => void;
  readonly onTelemetry?: (sample: TelemetrySample) => void;
  readonly onEvent?: (event: SimRunEvent) => void;
  readonly onComplete?: (result: SimRunResult, replayBytes: Uint8Array | null) => void;
  readonly onError?: (error: SimRunError) => void;
}

export interface SimRunCompletion {
  readonly result: SimRunResult;
  readonly replayBytes: Uint8Array | null;
}

export interface SimRunHandle {
  readonly runId: string;
  readonly runtimeMode: SimRuntimeMode;
  readonly p2p3IntegrationGate: P2P3IntegrationGate;
  readonly finished: Promise<SimRunCompletion>;
  pause(): void;
  resume(): void;
  step(ticks?: number): void;
  abort(reason?: string): void;
  recycleBuffer(ref: SnapshotBufferRef): void;
  /** Push updated manual slider/brake maps directly to a running LAB session. */
  setManualInput?(input: ManualActuatorInput): void;
  setManualControl?(actuatorId: string, command: number, brake: boolean): void;
  getBufferPoolStats?(): BufferPoolStats;
}

export interface SimRuntimePort {
  readonly runtimeMode: SimRuntimeMode;
  readonly p2p3IntegrationGate: P2P3IntegrationGate;
  runMachine(req: SimRunRequest, callbacks: SimRunCallbacks): SimRunHandle;
  parseReplay(bytes: Uint8Array): DecodedReplayV2;
}

// ============================================================================
// Section 8.3 Normative Scoring Formula Helper
// ============================================================================

export const SECTION_83_DEFAULT_T_REF_S = 6 as const;
export const SECTION_83_DEFAULT_E_REF_J = 3500 as const;
export const SECTION_83_DEFAULT_C_MAX_CR = 1000 as const;

export interface Section83ScoreInput {
  readonly progress: number;
  readonly finished: boolean;
  readonly finishTimeS: number;
  readonly energyJ: number;
  readonly costCr: number;
  readonly tRefS?: number;
  readonly eRefJ?: number;
  readonly cMaxCr?: number;
}

/**
 * Exact Section 8.3 score calculation:
 *   progressPoints = 40 * P
 *   speedPoints    = F * 30 * T_ref / (T_ref + T)
 *   energyPoints   = F * 20 * E_ref / (E_ref + E)
 *   costPoints     = F * 10 * (1 - C / C_max)
 *   score = clamp(progressPoints + speedPoints + energyPoints + costPoints, 0, 100)
 */
export function computeSection83Score(input: Section83ScoreInput): SimScoreBreakdown {
  const tRefS = input.tRefS ?? SECTION_83_DEFAULT_T_REF_S;
  const eRefJ = input.eRefJ ?? SECTION_83_DEFAULT_E_REF_J;
  const cMaxCr = input.cMaxCr ?? SECTION_83_DEFAULT_C_MAX_CR;

  const p = Math.min(1, Math.max(0, Number.isFinite(input.progress) ? input.progress : 0));
  const f = input.finished ? 1 : 0;
  const t = Math.max(0, Number.isFinite(input.finishTimeS) ? input.finishTimeS : 0);
  const e = Math.max(0, Number.isFinite(input.energyJ) ? input.energyJ : 0);
  const c = Math.max(0, Number.isFinite(input.costCr) ? input.costCr : 0);

  const progressPoints = 40 * p;
  const speedPoints = f * 30 * (tRefS / (tRefS + t));
  const energyPoints = f * 20 * (eRefJ / (eRefJ + e));
  const costPoints = f * 10 * (1 - c / cMaxCr);
  const rawScore = progressPoints + speedPoints + energyPoints + costPoints;
  const score = Math.min(100, Math.max(0, rawScore));

  return {
    progressPoints,
    speedPoints,
    energyPoints,
    costPoints,
    score,
    tRefS,
    eRefJ,
    cMaxCr,
  };
}
