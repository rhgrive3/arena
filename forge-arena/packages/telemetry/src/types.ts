/**
 * FORGE ARENA — Telemetry, Scoring, StateDigest, and P2 Physics Contract Types
 * (Design Spec v1.3 Sections 6.1, 8.1-8.4, 9.1, 10.4)
 *
 * Pure deterministic types: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import type { ReadonlyQuat, ReadonlyVec3 } from '@forge-arena/math';

export type TerminationReason =
  | 'FINISHED'
  | 'TIME_LIMIT'
  | 'OUT_OF_BOUNDS'
  | 'ENVELOPE_LIMIT'
  | 'INVALID_DESIGN'
  | 'SIM_NUMERICAL_FAILURE'
  | 'VM_ERROR'
  | 'HOST_ABORT';

export const NORMAL_COMPETITION_REASONS: readonly TerminationReason[] = [
  'FINISHED',
  'TIME_LIMIT',
  'OUT_OF_BOUNDS',
  'ENVELOPE_LIMIT',
] as const;

export const ANOMALOUS_REASONS: readonly TerminationReason[] = [
  'INVALID_DESIGN',
  'SIM_NUMERICAL_FAILURE',
  'VM_ERROR',
  'HOST_ABORT',
] as const;

export type SimulationPhase = 0 | 1; // 0 = SETTLING, 1 = COMPETITION

/**
 * Scoring calibration constants (Spec Section 8.3).
 * Initial provisional candidates: T_ref = 6s, E_ref = 3500J, C_max = 1000cr.
 */
export interface ScoringConfig {
  readonly version: string;
  readonly tRefS: number;
  readonly eRefJ: number;
  readonly cMaxCr: number;
  readonly progressWeight: 40;
  readonly speedWeight: 30;
  readonly energyWeight: 20;
  readonly costWeight: 10;
  readonly calibrated: boolean;
}

export interface ScoreBreakdown {
  readonly progressPoints: number;
  readonly speedPoints: number;
  readonly energyPoints: number;
  readonly costPoints: number;
  readonly score: number;
}

/**
 * Official RunResult schema (Spec Section 9.1).
 */
export interface RunResult {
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
  readonly dtNumerator: 1;
  readonly dtDenominator: 120;
  readonly ticks: number;
  readonly reason: TerminationReason;
  readonly progress: number;
  readonly energyJ: number;
  readonly massKg: number;
  readonly costCr: number;
  readonly score: number | null;
  readonly stateDigest: string;
  /** Always false in V1 (unsigned client output; Spec 8.4 & 9.1). */
  readonly verified: false;
  /**
   * Honest provenance marker distinguishing real P2 physics execution from
   * P3 typed-fixture decoupled execution. Official P3 exit gates require real P2 physics.
   */
  readonly physicsBackend: 'P2_RAPIER_REAL' | 'P3_TYPED_FIXTURE';
  readonly officialPhysicsConnected: boolean;
  /** Optional LAB diagnostics (present only for LAB courses). */
  readonly labMetrics?: LabRunMetrics;
  /** Optional replay truncation / status metadata. */
  readonly replayStatus?: {
    readonly saved: boolean;
    readonly truncated: boolean;
    readonly lastRecordedTick: number | null;
    readonly byteLength: number;
  };
}

export interface LabRunMetrics {
  readonly labMode: 'flat' | 'hill' | 'contact-step' | 'endurance';
  readonly contactStepTouched?: boolean;
  readonly contactStepCleared?: boolean;
  readonly contactStepValidContactPass?: boolean;
  readonly enduranceDistanceM?: number;
  readonly enduranceShuttleCount?: number;
  readonly enduranceWhPerKm?: number | null;
  readonly enduranceBatteryRemainingJ?: number;
  readonly enduranceDepletionTick?: number | null;
}

/**
 * Per-tick telemetry sample (Spec Section 9.1).
 */
export interface TelemetrySample {
  readonly tick: number;
  readonly phase: SimulationPhase;
  readonly progress: number;
  readonly speedMps: number;
  readonly bodyUpDot: number;
  readonly batteryRemainingJ: number;
  readonly cumulativeEnergyJ: number;
  readonly solverTrialCount: number;
  readonly contactAnomalies: number;
  readonly constraintAnomalies: number;
  readonly airborneSubsteps: number;
  readonly landingPreRelSpeedMps: number | null;
  readonly landingImpulseNs: number | null;
  readonly outOfBoundsTicks: number;
  readonly confirmedGateIndex: number;
  readonly pendingGate: boolean;
  readonly physicalTelemetry?: {
    readonly batterySoc: number;
    readonly batteryPowerW: number;
    readonly motorCurrentA: number;
    readonly motorTorqueNm: number;
    readonly contactCount: number;
    readonly sensorValues: Readonly<Record<string, number>>;
  };
  readonly labMetrics?: LabRunMetrics;
}

/**
 * Snapshot of a dynamic rigid body at a substep endpoint.
 */
export interface BodyKinematicState {
  readonly bodyIndex: number;
  readonly massKg: number;
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
  readonly linvel: ReadonlyVec3;
  readonly angvel: ReadonlyVec3;
  readonly isSleeping: boolean;
}

export type EvaluatorColliderShape =
  | { readonly kind: 'box'; readonly halfExtents: ReadonlyVec3 }
  | { readonly kind: 'cylinderX'; readonly halfLength: number; readonly radius: number }
  | { readonly kind: 'sphere'; readonly radius: number }
  | { readonly kind: 'convex'; readonly vertices: readonly ReadonlyVec3[] };

export interface EvaluatorColliderSpec {
  readonly colliderIndex: number;
  readonly bodyIndex: number;
  readonly localPosition: ReadonlyVec3;
  readonly localRotation: ReadonlyQuat;
  readonly shape: EvaluatorColliderShape;
}

export interface JointKinematicState {
  readonly jointIndex: number;
  readonly positionOrAngle: number;
  readonly velocity: number;
  readonly unwrappedAngle: number;
}

export interface ActuatorPowerState {
  readonly command: number;
  readonly actualCurrentA: number;
  readonly passiveBrake: number;
}

export interface PowerStateSnapshot {
  readonly batteryRemainingJ: number;
  readonly cumulativeEnergyJ: number;
  readonly actuators: readonly ActuatorPowerState[];
}

export interface ContactLatchState {
  readonly latchedContact: boolean;
  readonly contactNow: boolean;
}

export interface CourseProgressState {
  readonly progressDistanceM: number;
  readonly originM: number;
  readonly maxProjectionM: number;
  readonly confirmedGateIndex: number;
  readonly pendingGate: boolean;
  readonly outOfBoundsTicks: number;
  readonly envelopeViolated: boolean;
  readonly terminationReason: string;
}

/**
 * Full commit state for FORGE-STATE-1 Tag 1..7 digest computation (Spec 9.1 & state-layout-p1.json).
 */
export interface ForgeStateSnapshot {
  readonly physicsHashHex: string;
  readonly rulesetHashHex: string;
  readonly catalogHashHex: string;
  readonly engineHashHex: string;
  readonly courseHashHex: string;
  readonly simCoreHashHex: string;
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly bodies: readonly BodyKinematicState[];
  readonly joints: readonly JointKinematicState[];
  readonly power: PowerStateSnapshot;
  /** Pre-encoded Tag 4 section bytes (payload only, or full section from controller-vm). */
  readonly vmTag4Payload: Uint8Array;
  readonly contacts: readonly ContactLatchState[];
  readonly courseProgress: CourseProgressState;
  readonly extensionBytes: Uint8Array;
}

export interface SubstepOutcome {
  readonly bodiesStart: readonly BodyKinematicState[];
  readonly bodiesEnd: readonly BodyKinematicState[];
  readonly jointsEnd: readonly JointKinematicState[];
  readonly powerEnd: PowerStateSnapshot;
  readonly vmTag4Payload: Uint8Array;
  readonly contactsEnd: readonly ContactLatchState[];
  readonly solverTrialCount: number;
  readonly contactAnomalies: number;
  readonly constraintAnomalies: number;
  readonly hasExternalContact: boolean;
  readonly touchedStepCollider: boolean;
  readonly landingPreRelSpeedMps: number | null;
  readonly landingImpulseNs: number | null;
  readonly numericalFailureReason: string | null;
  readonly vmErrorReason: string | null;
  readonly invalidDesignReason?: string | null;
}

/** The live evaluator needs boundary states, contact flags and failure causes.
 * The legacy digest provider still supplies the full SubstepOutcome. */
export type RuleSubstep = Pick<SubstepOutcome,
  'bodiesStart' | 'bodiesEnd' | 'jointsEnd' | 'powerEnd' | 'hasExternalContact' |
  'touchedStepCollider' | 'numericalFailureReason' | 'vmErrorReason' | 'invalidDesignReason'>;

/**
 * Typed P2 Physics Step Adapter contract (Spec 6.1, 8.2, 9.1).
 *
 * P2 (`sim-core` + `physics-rapier`) implements this interface.
 * Before P2 integration, P3 tests use an explicitly labeled `FixturePhysicsStepProvider`
 * with `isRealPhysics === false` so results are never conflated with real physics.
 */
export interface P2PhysicsStepAdapter {
  readonly backendId: 'P2_RAPIER_REAL' | 'P3_TYPED_FIXTURE';
  readonly isRealPhysics: boolean;
  readonly engineHashHex: string;
  readonly simCoreHashHex: string;
  readonly colliders: readonly EvaluatorColliderSpec[];
  readonly continuousJointIndices: readonly number[];
  readonly massKg: number;
  readonly costCr: number;

  /** Read initial state at tick 0 before any step. */
  getInitialBodies(): readonly BodyKinematicState[];
  /** Real adapter provides actual initial joints, power, VM and contact state. */
  getInitialState?(): Pick<SubstepOutcome, 'jointsEnd' | 'powerEnd' | 'vmTag4Payload' | 'contactsEnd'>;
  readonly rootBodyIndex?: number;
  setManualCommands?(commands: Readonly<Record<string, { readonly command: number; readonly brake: boolean }>>): void;
  getPhysicalTelemetry?(): NonNullable<TelemetrySample['physicalTelemetry']>;

  /**
   * Execute 1 outer tick (2 internal substeps at 240Hz) and return both substep outcomes.
   * Must be strictly deterministic and rollback any rejected trial internally.
   */
  stepOuterTick(phase: SimulationPhase, outerTickIndex: number): readonly [SubstepOutcome, SubstepOutcome];

  /** Optional engine checkpoint digest (separate from public stateDigest). */
  getCheckpointDigest?(): string | null;

  dispose(): void;
}
