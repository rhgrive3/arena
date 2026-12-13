/**
 * FORGE ARENA — @forge-arena/sim-core Core Types & Inter-Phase Contracts (P2 -> P3 / P4 / P5)
 * Compliant with Design Spec v1.3 Sections 3.2, 5, 6, 7, 8, 9, 10.4, 14.
 * Pure deterministic module: zero DOM, Three.js, Node built-ins, wall clock, or Math.random.
 */

import type { Quat, ReadonlyQuat, ReadonlyVec3, Vec3 } from '@forge-arena/math';
import type {
  GearRatio,
  MotorSku,
  SensorKind,
} from '@forge-arena/protocol';
import type { MachineIR } from '@forge-arena/assembly';
import type { VmDiagCounts, VmSnapshot } from '@forge-arena/controller-vm';

export interface VmOutputCommand {
  readonly actuatorId: string;
  readonly mode: 'neutral' | 'drive' | 'brake';
  readonly drive: number;
  readonly brake: number;
}
import type {
  ActiveContactInfo,
  EngineConfig,
  PhysicsAdapter,
  PhysicsCheckpoint,
} from '@forge-arena/physics-rapier';

// ---------------------------------------------------------------------------
// Normative Timing & Electrical Constants (Spec v1.3 Sections 5, 6.1–6.3, 8.1)
// ---------------------------------------------------------------------------

export const SIM_OUTER_HZ = 120 as const;
export const SIM_OUTER_DT = 1 / 120;
export const SIM_INTERNAL_SUBSTEPS = 2 as const;
export const SIM_SUBSTEP_DT = 1 / 240;
export const SIM_CONTROL_EVERY_TICKS = 4 as const; // 30 Hz
export const SIM_SNAPSHOT_EVERY_TICKS = 4 as const; // 30 Hz
export const SIM_TELEMETRY_EVERY_TICKS = 12 as const; // 10 Hz
export const SIM_SETTLING_TICKS = 360 as const; // 3.0 s
export const SIM_SETTLING_WINDOW_TICKS = 60 as const; // last 0.5 s
export const SIM_DEFAULT_MAX_TICKS = 14_400 as const; // 120 s

export const SPAWN_GROUND_CLEARANCE_M = 0.005; // 5 mm
export const SETTLING_MAX_COM_XZ_DRIFT_M = 0.05; // 50 mm
export const SETTLING_MAX_LINVEL_MPS = 0.02; // 0.02 m/s
export const SETTLING_MAX_ANGVEL_RAD_S = 0.1; // 0.1 rad/s
export const SETTLING_MAX_COM_Y_RANGE_M = 0.005; // 5 mm

export const V_NOMINAL_V = 24.0;
export const V_LIM_RESERVE_V = 0.002;
export const P_LIM_RESERVE_W = 0.02;
export const P_BLEND_W = 1.0;
export const COMPUTER_POWER_W = 2.0;
export const P_GUARD_MAX_W = 0.1;
export const P_GUARD_REL = 1e-4;
export const BISECTION_ITERATIONS = 24 as const;

export const SOLVER_ACCEPT_RESIDUAL_RAD_S = 0.001;
export const SOLVER_ACCEPT_CURRENT_DIFF_A = 0.002;
export const SOLVER_ACCEPT_TORQUE_DIFF_NM = 0.002;
export const SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J = 1e-8;
export const SOLVER_BATTERY_ZERO_SNAP_J = -1e-9;
export const SOLVER_MAX_EVALS = 105 as const;
export const SOLVER_MAX_FIXED_POINT_ITERS = 3 as const;
export const SOLVER_MAX_NEWTON_ITERS = 4 as const;
export const SOLVER_MAX_SAFE_DELTA_THETA_RAD = Math.PI - 1e-3;
export const SOLVER_RELAXATION_FACTORS = [1, 0.5, 0.25, 0.125, 0.0625] as const;

export const PASSIVE_BRAKE_DAMPING_FACTOR = 1e6;
export const BEARING_RESISTANCE_MAX_NM = 0.01;
export const BEARING_DAMPING_FACTOR = 1e5;

export const DEFAULT_CONSTRAINT_ANCHOR_FAIL_M = 0.05; // 50 mm catastrophic divergence guard
export const DEFAULT_ENERGY_ANOMALY_ABS_J = 25.0; // generous non-false-positive numerical explosion guard

// ---------------------------------------------------------------------------
// Phase & Termination Reasons (Spec Section 9)
// ---------------------------------------------------------------------------

export type SimulationPhase = 'SETTLING' | 'COMPETITION';

export type TerminationReason =
  | 'FINISHED'
  | 'TIME_LIMIT'
  | 'OUT_OF_BOUNDS'
  | 'ENVELOPE_LIMIT'
  | 'INVALID_DESIGN'
  | 'SIM_NUMERICAL_FAILURE'
  | 'VM_ERROR'
  | 'HOST_ABORT';

// ---------------------------------------------------------------------------
// Environment / Terrain Fixture Contract (Decoupled from P3 courses)
// ---------------------------------------------------------------------------

export type TerrainMaterial = 'asphalt' | 'gravel' | 'wet' | 'rock' | 'rubber' | 'metal' | 'polymer';

export interface EnvironmentBoxColliderSpec {
  readonly id: string;
  readonly kind: 'box';
  readonly translation: ReadonlyVec3;
  readonly rotation?: ReadonlyQuat;
  readonly halfExtents: ReadonlyVec3;
  readonly material: TerrainMaterial;
  readonly frictionMu?: number;
  readonly restitution?: number;
}

export interface EnvironmentTriMeshColliderSpec {
  readonly id: string;
  readonly kind: 'trimesh';
  readonly translation?: ReadonlyVec3;
  readonly rotation?: ReadonlyQuat;
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly material: TerrainMaterial;
  readonly frictionMu?: number;
  readonly restitution?: number;
  readonly fixInternalEdges?: boolean;
}

export interface EnvironmentConvexHullColliderSpec {
  readonly id: string;
  readonly kind: 'convexHull';
  readonly translation?: ReadonlyVec3;
  readonly rotation?: ReadonlyQuat;
  readonly points: Float32Array;
  readonly material: TerrainMaterial;
  readonly frictionMu?: number;
  readonly restitution?: number;
}

export type EnvironmentColliderSpec =
  | EnvironmentBoxColliderSpec
  | EnvironmentTriMeshColliderSpec
  | EnvironmentConvexHullColliderSpec;

export interface StartAreaBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

/**
 * Typed environment fixture contract for P2 standalone verification and P3 course injection.
 * P3 provides full course.json terrain/obstacles through this interface without modifying sim-core.
 */
export interface EnvironmentSpec {
  readonly id: string;
  readonly courseHash: string;
  readonly groundY: number;
  readonly spawnComXZ: readonly [number, number];
  readonly centerlineX: number;
  readonly startArea: StartAreaBounds;
  readonly colliders: readonly EnvironmentColliderSpec[];
}

// ---------------------------------------------------------------------------
// Mapped Machine Runtime Metadata (Role 1: IR -> Rapier Mapping)
// ---------------------------------------------------------------------------

export interface MappedBodyInfo {
  readonly bodyIndex: number;
  readonly bodyId: string;
  readonly isRoot: boolean;
  readonly massKg: number;
  readonly partIds: readonly string[];
}

export interface MappedPartInfo {
  readonly partId: string;
  readonly partKind: string;
  readonly bodyIndex: number;
  readonly bodyId: string;
  readonly localPosition: ReadonlyVec3;
  readonly localRotation: ReadonlyQuat;
  readonly colliderIds: readonly string[];
}

export interface MappedColliderInfo {
  readonly colliderIndex: number;
  readonly colliderId: string;
  readonly bodyIndex: number;
  readonly bodyId: string;
  readonly partId: string;
  readonly ownerKind: 'part' | 's1_barrel' | 's1_rod';
  readonly contactMaterial: 'rubber' | 'metal' | 'polymer';
}

export interface MappedJointInfo {
  readonly jointIndex: number;
  readonly jointId: string;
  readonly kind: 'hinge' | 'slider';
  readonly bodyIndexA: number;
  readonly bodyIndexB: number;
  readonly bodyA: string;
  readonly bodyB: string;
  readonly anchorA: ReadonlyVec3;
  readonly anchorB: ReadonlyVec3;
  readonly axisA: ReadonlyVec3;
  readonly axisB: ReadonlyVec3;
  readonly limit: readonly [number, number] | null;
  readonly isContinuousHinge: boolean;
  readonly spring: { readonly k: number; readonly c: number; readonly rest: number } | null;
  readonly zeroOffsetM: number;
}

export interface MappedActuatorInfo {
  readonly actuatorIndex: number;
  readonly actuatorId: string;
  readonly jointIndex: number;
  readonly jointId: string;
  readonly motorPartId: string;
  readonly bodyA: string;
  readonly bodyB: string;
  readonly sku: MotorSku;
  readonly ratio: GearRatio;
  readonly ratedPowerW: number;
  readonly maxTorqueNm: number;
  readonly resistanceOhm: number;
  readonly ktNmPerA: number;
  readonly keVsPerRad: number;
  readonly gearEfficiency: number;
}

export interface MappedSensorInfo {
  readonly sensorIndex: number;
  readonly sensorId: string;
  readonly kind: SensorKind;
  readonly targetId: string;
  readonly bodyId?: string;
  readonly partId?: string;
  readonly jointId?: string;
  readonly actuatorId?: string;
  readonly isContinuousJoint: boolean;
}

export interface MappedMachine {
  readonly ir: MachineIR;
  readonly spawnOffset: ReadonlyVec3;
  readonly initialCom: ReadonlyVec3;
  readonly bodies: readonly MappedBodyInfo[];
  readonly bodyById: ReadonlyMap<string, MappedBodyInfo>;
  readonly parts: readonly MappedPartInfo[];
  readonly partById: ReadonlyMap<string, MappedPartInfo>;
  readonly colliders: readonly MappedColliderInfo[];
  readonly colliderById: ReadonlyMap<string, MappedColliderInfo>;
  readonly machineColliderIdSet: ReadonlySet<string>;
  readonly environmentColliderIdSet: ReadonlySet<string>;
  readonly joints: readonly MappedJointInfo[];
  readonly jointById: ReadonlyMap<string, MappedJointInfo>;
  readonly continuousHingeJointIndices: readonly number[];
  readonly actuators: readonly MappedActuatorInfo[];
  readonly actuatorById: ReadonlyMap<string, MappedActuatorInfo>;
  readonly actuatorByJointId: ReadonlyMap<string, MappedActuatorInfo>;
  readonly sensors: readonly MappedSensorInfo[];
  readonly hasBattery: boolean;
  readonly batteryCapacityJ: number;
  readonly batteryMaxDischargeW: number;
  readonly hasComputer: boolean;
}

// ---------------------------------------------------------------------------
// Motor / Gear / Battery Pure Electrical Model Types (Roles 2 & 3)
// ---------------------------------------------------------------------------

export interface MotorElectricalParams {
  readonly actuatorId: string;
  readonly sku: MotorSku;
  readonly ratio: GearRatio;
  readonly efficiency: number;
  readonly pRatedW: number;
  readonly vNominalV: number;
  readonly tauMaxNm: number;
  readonly resistanceOhm: number;
  readonly ktNmPerA: number;
  readonly keVsPerRad: number;
}

export interface FeasibleCurrentInterval {
  readonly feasible: boolean;
  readonly sign: -1 | 0 | 1;
  readonly lo: number; // >= 0
  readonly hi: number; // >= lo
  readonly iReqMag: number;
  readonly iMaxWinding: number;
}

export interface MotorStepAccounting {
  readonly actuatorId: string;
  readonly commandU: number;
  readonly currentA: number;
  readonly motorAvgSpeedRadS: number;
  readonly jointAvgSpeedRadS: number;
  readonly deltaThetaRad: number;
  readonly motorTorqueNm: number;
  readonly jointTorqueNm: number;
  readonly efficiencyFactorF: number;
  readonly terminalVoltageV: number;
  readonly shaftPowerW: number;
  readonly motorMechWorkJ: number; // Wm = Kt * I * g * dTheta
  readonly jointMechWorkJ: number; // Wj = tau_j * dTheta
  readonly gearLossJ: number; // Wgear = Wm - Wj >= 0
  readonly copperLossJ: number; // E_cu = R * I^2 * delta
  readonly busEnergyJ: number; // E_bus = max(0, Wm + E_cu)
  readonly dumpEnergyJ: number; // E_dump = max(0, -(Wm + E_cu))
  readonly busPowerW: number; // max(0, R*I^2 + Ke*wm*I)
}

export interface BatteryAllocationResult {
  readonly lambda: number;
  readonly pCapW: number;
  readonly pGuardW: number;
  readonly pAllocW: number;
  readonly totalBusPowerW: number;
  readonly currentsA: readonly number[];
  readonly busPowersW: readonly number[];
  readonly intervals: readonly FeasibleCurrentInterval[];
  readonly bisectionUsed: boolean;
}

export interface BatteryLedgerState {
  readonly hasBattery: boolean;
  readonly capacityJ: number;
  readonly maxDischargeW: number;
  readonly remainingJ: number;
  readonly cumulativeEnergyJ: number;
  readonly cumulativeComputerEnergyJ: number;
  readonly cumulativeMotorBusEnergyJ: number;
  readonly cumulativeCopperLossJ: number;
  readonly cumulativeGearLossJ: number;
  readonly cumulativeDumpEnergyJ: number;
  readonly powerAvailable: boolean;
}

// ---------------------------------------------------------------------------
// Implicit Coupled Drive Solver Types (Role 6)
// ---------------------------------------------------------------------------

export interface ImplicitSolverConfig {
  readonly vLimReserveV: number;
  readonly pLimReserveW: number;
  readonly pBlendW: number;
  readonly acceptResidualRadS: number;
  readonly acceptCurrentDiffA: number;
  readonly acceptTorqueDiffNm: number;
  readonly acceptGearDissipationTolJ: number;
  readonly maxFixedPointIters: number;
  readonly maxNewtonIters: number;
  readonly maxEvals: number;
  readonly maxSafeDeltaThetaRad: number;
  /**
   * Global common micro-substeps per 1/240s electrical substep (default 1 = 1/240s).
   * Set to 4 (= 1/960s) globally in a ruleset to raise Rapier's pi/(4*dt) clamp from
   * 188.4956 rad/s to 753.9822 rad/s without per-machine dt hacks.
   */
  readonly physicsMicroSubsteps: number;
}

export interface ImplicitSubstepFailureDiagnostic {
  readonly code:
    | 'NON_FINITE_STATE'
    | 'UNWRAP_ALIAS_RISK'
    | 'CONVERGENCE_FAILED'
    | 'BUDGET_EXCEEDED'
    | 'VOLTAGE_EXCEEDED'
    | 'POWER_EXCEEDED'
    | 'GEAR_DISSIPATION_NEGATIVE'
    | 'CURRENT_TORQUE_MISMATCH'
    | 'UNWARRANTED_OPEN_CIRCUIT';
  readonly message: string;
  readonly evalCount: number;
  readonly maxResidualRadS: number;
  readonly residualsRadS: readonly number[];
  readonly currentsA: readonly number[];
  readonly lambda: number;
  readonly totalBusPowerW: number;
  readonly pCapW: number;
  readonly activeContactCount: number;
}

export interface ImplicitSubstepResult {
  readonly accepted: boolean;
  readonly evalCount: number;
  readonly fixedPointIters: number;
  readonly newtonIters: number;
  readonly usedFastPath: boolean;
  readonly maxResidualRadS: number;
  readonly lambda: number;
  readonly pCapW: number;
  readonly totalBusPowerW: number;
  readonly totalBusEnergyJ: number;
  readonly totalCopperLossJ: number;
  readonly totalGearLossJ: number;
  readonly totalDumpEnergyJ: number;
  readonly acceptedZ: readonly number[];
  readonly actuatorAccounting: readonly MotorStepAccounting[];
  readonly activeContacts: readonly ActiveContactInfo[];
  readonly maxAbsDeltaThetaRad: number;
  readonly unwrapAliasRisk: boolean;
  readonly failureDiagnostic?: ImplicitSubstepFailureDiagnostic;
}

// ---------------------------------------------------------------------------
// Contacts, Sensors & Airtime Diagnostics Types (Role 5)
// ---------------------------------------------------------------------------

export interface ContactStateSnapshot {
  /** Indexed by colliderIndex (canonical machine collider order) */
  readonly latchedContact: readonly boolean[];
  readonly contactNow: readonly boolean[];
  /** Per-part aggregated view for sensor lookup */
  readonly partLatchedContact: Readonly<Record<string, boolean>>;
  readonly partContactNow: Readonly<Record<string, boolean>>;
}

export interface AirtimeDiagnostics {
  readonly currentAirtimeSubsteps: number;
  readonly currentAirtimeS: number;
  readonly maxAirtimeS: number;
  readonly lastLandingNormalRelVelMps: number | null;
  readonly lastLandingNormalImpulseNs: number | null;
  readonly landingCount: number;
}

// ---------------------------------------------------------------------------
// P3 Rule / Progress Hook Contract (Decoupled Tag 6 Provider)
// ---------------------------------------------------------------------------

export interface RuleStateSnapshot {
  readonly progressDistanceM: number;
  readonly originM: number;
  readonly maxProjectionM: number;
  readonly confirmedGateIndex: number;
  readonly pendingGate: boolean;
  readonly outOfBoundsTicks: number;
  readonly envelopeViolated: boolean;
  readonly terminationReason: string;
}

export interface P3RuleEvaluatorHook {
  /** Called once after each committed competition outer tick. Returns optional termination reason. */
  onCommittedCompetitionTick(context: {
    readonly tick: number;
    readonly adapter: PhysicsAdapter;
    readonly mapped: MappedMachine;
    readonly activeContacts: readonly ActiveContactInfo[];
  }): {
    readonly ruleState: RuleStateSnapshot;
    readonly terminateReason?: TerminationReason;
  };
  getRuleState(): RuleStateSnapshot;
  takeCheckpoint(): unknown;
  restoreCheckpoint(checkpoint: unknown): void;
}

// ---------------------------------------------------------------------------
// State Digest, Telemetry & Snapshot Contracts (Roles 7, P3, P4/P5)
// ---------------------------------------------------------------------------

export interface StateDigestHashes {
  readonly physicsHash: string;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly courseHash: string;
  readonly simCoreHash: string;
}

export interface ActuatorTelemetry {
  readonly actuatorId: string;
  readonly mode: 'neutral' | 'drive' | 'brake';
  readonly commandDrive: number;
  readonly commandBrake: number;
  readonly actualCurrentA: number;
  readonly jointTorqueNm: number;
  readonly avgTerminalVoltageV: number;
  readonly jointSpeedRadS: number;
}

export interface EnergyBalanceAudit {
  readonly kineticEnergyJ: number;
  readonly potentialEnergyJ: number;
  readonly springEnergyJ: number;
  readonly totalMechanicalEnergyJ: number;
  readonly cumulativeElectricalInputJ: number;
  readonly cumulativeCopperLossJ: number;
  readonly cumulativeGearLossJ: number;
  readonly cumulativeDumpEnergyJ: number;
  readonly cumulativeComputerEnergyJ: number;
}

export interface TelemetryFrame {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly simTimeS: number;
  readonly progress: number;
  readonly speedMps: number;
  readonly bodyUpDot: number;
  readonly batteryRemainingJ: number;
  readonly batterySoc: number;
  readonly totalBusPowerW: number;
  readonly cumulativeEnergyJ: number;
  readonly actuators: readonly ActuatorTelemetry[];
  readonly maxConstraintAnchorErrorM: number;
  readonly activeExternalContactCount: number;
  readonly solverTrialCount: number;
  readonly maxSolverResidualRadS: number;
  readonly airtime: AirtimeDiagnostics;
  readonly vmLastTickDiagFlags: number;
  readonly vmCumulativeDiagCounts: Readonly<VmDiagCounts>;
  readonly energyAudit: EnergyBalanceAudit;
}

/** P4/P5 Body/Joint static mapping metadata emitted on load (Spec 9.2 / 10.4). */
export interface SnapshotBodyMapEntry {
  readonly bodyIndex: number;
  readonly bodyId: string;
  readonly isRoot: boolean;
  readonly parts: readonly {
    readonly partId: string;
    readonly partKind: string;
    readonly localPosition: ReadonlyVec3;
    readonly localRotation: ReadonlyQuat;
  }[];
  readonly colliders: readonly {
    readonly colliderId: string;
    readonly partId: string;
    readonly ownerKind: 'part' | 's1_barrel' | 's1_rod';
    readonly localPosition: ReadonlyVec3;
    readonly localRotation: ReadonlyQuat;
  }[];
}

export interface SnapshotContinuousJointMapEntry {
  readonly continuousJointIndex: number;
  readonly jointIndex: number;
  readonly jointId: string;
  readonly parentBodyIndex: number;
  readonly childBodyIndex: number;
  readonly anchorA: ReadonlyVec3;
  readonly anchorB: ReadonlyVec3;
  readonly axisA: ReadonlyVec3;
  readonly axisB: ReadonlyVec3;
}

export interface SnapshotLayoutMetadata {
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly poseByteLength: number;
  readonly jointAnglesByteOffset: number; // 8-byte aligned
  readonly totalByteLength: number;
  readonly bodyMap: readonly SnapshotBodyMapEntry[];
  readonly continuousJointMap: readonly SnapshotContinuousJointMapEntry[];
}

/** Real Rapier readback, captured only when requested. Never exposes mutable engine state. */
export interface P2RuleBodyState {
  readonly bodyIndex: number;
  readonly massKg: number;
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
  readonly linvel: ReadonlyVec3;
  readonly angvel: ReadonlyVec3;
  readonly isSleeping: boolean;
}
export interface P2RuleSubstepReadback {
  readonly bodiesStart: readonly P2RuleBodyState[];
  readonly bodiesEnd: readonly P2RuleBodyState[];
  readonly jointsEnd: readonly { readonly jointIndex: number; readonly positionOrAngle: number; readonly velocity: number; readonly unwrappedAngle: number }[];
  readonly activeContacts: readonly ActiveContactInfo[];
  readonly landingPreRelSpeedMps: number | null;
  readonly landingImpulseNs: number | null;
  readonly solverTrialCount: number;
  readonly powerEnd: { readonly batteryRemainingJ: number; readonly cumulativeEnergyJ: number; readonly actuators: readonly { readonly command: number; readonly actualCurrentA: number; readonly passiveBrake: number }[] };
}
export interface P2RuleCommittedState {
  readonly bodies: readonly P2RuleBodyState[];
  readonly jointsEnd: P2RuleSubstepReadback['jointsEnd'];
  readonly powerEnd: P2RuleSubstepReadback['powerEnd'];
  readonly vmTag4Payload: Uint8Array;
  readonly contactsEnd: readonly { readonly latchedContact: boolean; readonly contactNow: boolean }[];
}
export interface TickStepOutcome {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly committed: boolean;
  readonly terminated: boolean;
  readonly reason: TerminationReason | null;
  readonly solverEvalCount: number;
  readonly maxResidualRadS: number;
  readonly stateDigest?: string;
  readonly telemetry?: TelemetryFrame;
  readonly failureDiagnostic?: ImplicitSubstepFailureDiagnostic;
  readonly substeps?: readonly [P2RuleSubstepReadback, P2RuleSubstepReadback];
}

export interface SimulationCheckpoint {
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly settled: boolean;
  readonly terminated: boolean;
  readonly reason: TerminationReason | null;
  readonly physicsCheckpoint: PhysicsCheckpoint;
  readonly vmSnapshot: VmSnapshot | null;
  readonly battery: BatteryLedgerState;
  readonly latchedOutputs: readonly VmOutputCommand[];
  readonly lastActuatorCurrentsA: readonly number[];
  readonly lastActuatorDrive: readonly number[];
  readonly lastActuatorBrake: readonly number[];
  readonly lastActuatorTorqueNm: readonly number[];
  readonly lastActuatorAvgVoltageV: readonly number[];
  readonly lastSubstepZ: readonly number[];
  readonly lastSubstepDriveMode: readonly ('neutral' | 'drive' | 'brake')[];
  readonly totalSolverEvals: number;
  readonly maxSolverResidualRadS: number;
  readonly lastTickSolverEvals: number;
  readonly lastTickMaxResidualRadS: number;
  readonly lastTickBusPowerW: number;
  readonly lastFailureDiagnostic: ImplicitSubstepFailureDiagnostic | null;
  readonly lastRuleState: RuleStateSnapshot | null;
  readonly passiveBrakeCacheEntries: ReadonlyArray<readonly [string, number, number]>;
  readonly contactLatched: readonly boolean[];
  readonly contactNow: readonly boolean[];
  readonly airtime: AirtimeDiagnostics;
  readonly settlingComYMin: readonly number[];
  readonly settlingComYMax: readonly number[];
  readonly settlingFailedReason: string | null;
  readonly ruleHookCheckpoint: unknown;
  readonly extensionStateBytes: Uint8Array;
}

export interface SimulationConfig {
  readonly engineConfig?: Partial<EngineConfig>;
  readonly solverConfig?: Partial<ImplicitSolverConfig>;
  readonly maxCompetitionTicks?: number;
  readonly settlingTicks?: number;
  readonly skipSettling?: boolean;
  readonly bearingResistanceNm?: number;
  readonly ccdEnabled?: boolean;
  readonly computeDigestEveryTick?: boolean;
  readonly digestEveryTicks?: number;
  readonly hashes?: Partial<StateDigestHashes>;
  readonly ruleHook?: P3RuleEvaluatorHook;
  /** Capture both accepted 240Hz endpoints for real course evaluation. Off by default. */
  readonly captureRuleSubsteps?: boolean;
  /** Host-driven LAB only; never enable for scored competition runs. */
  readonly manualControlMode?: boolean;
}

export interface RunSummaryResult {
  readonly resultVersion: '1.2';
  readonly runId: string;
  readonly phase: SimulationPhase;
  readonly ticks: number;
  readonly dtNumerator: 1;
  readonly dtDenominator: 120;
  readonly reason: TerminationReason;
  readonly energyJ: number;
  readonly massKg: number;
  readonly costCr: number;
  readonly stateDigest: string;
  readonly totalSolverEvals: number;
  readonly maxSolverResidualRadS: number;
  readonly failureDiagnostic?: ImplicitSubstepFailureDiagnostic;
  readonly verified: false;
}
