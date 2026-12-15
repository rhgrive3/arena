/**
 * Core assembly IR types, input contracts, and normative constants for FORGE ARENA P1.
 * Compliant with Design Spec v1.3 Sections 3.1, 3.2, 4, 5, 6.3, and 8.1.
 * Pure deterministic module: zero dependency on DOM, Three.js, Node built-ins, or wall-clock time.
 */

import type {
  Mat3,
  Quat,
  ReadonlyMat3,
  ReadonlyQuat,
  ReadonlyVec3,
  Vec3,
} from '@forge-arena/math';

import type {
  ControllerInstructionInput,
  ValidationDiagnostic,
  ValidationErrorCode,
} from '@forge-arena/protocol';

// ---------------------------------------------------------------------------
// Normative Constants (Spec v1.3 Sections 3.2, 4, 5, 6.3, 8.1)
// ---------------------------------------------------------------------------

/** Maximum distance from fixed/hinge anchor point outside its own part shape (m). */
export const ANCHOR_SHAPE_TOL_M = 1e-6;

/**
 * Single normative surface-anchor tolerance (m), aligned with Section 5's 0.5mm
 * real-shape surface gap limit and shared with `s1-unit.ts`.
 */
export const ANCHOR_SURFACE_TOL_M = 0.0005;

/** Maximum initial world-space separation between fixed/hinge anchors (m). */
export const ANCHOR_WORLD_TOL_M = 0.001;

/** Maximum initial real-shape surface gap for fixed/hinge connections (m). */
export const SURFACE_GAP_TOL_M = 0.0005;

/** Unit-vector norm error tolerance for joint axes (Section 3.1/3.2). */
export const AXIS_UNIT_TOL = 1e-5;

/** Coarse minimum dot product for aligned joint axes (Section 3.2). */
export const AXIS_DOT_MIN = 0.99999;

/** Maximum lever-arm tip deflection L * 2 * sin(angle / 2) for joint axes (Section 5). */
export const AXIS_LEVER_TOL_M = 0.0005;

/** Geometric distance tolerance for motor output anchor [lengthAlongAxis/2, 0, 0] (m). */
export const MOTOR_ANCHOR_TOL_M = 1e-5;

/** Fixed joint fastener total mass (kg), split 50/50 at anchorA and anchorB. */
export const FIXED_FASTENER_MASS_KG = 0.02;

/** Hinge joint fastener total mass (kg), split 50/50 at anchorA and anchorB. */
export const HINGE_FASTENER_MASS_KG = 0.06;

/** Equivalent sphere radius for fasteners and spring-damper mass allocations (m). */
export const FASTENER_SPHERE_RADIUS_M = 0.01;

/** Fixed physical minimum mass for any merged rigid body (Section 8.1). */
export const MIN_BODY_MASS_KG = 0.05;

/** Fixed physical maximum mass ratio across any movable joint (Section 8.1). */
export const MAX_JOINT_MASS_RATIO = 100;

/** S1 linear slider unit normative geometry and mass parameters (Sections 3.2 & 4). */
export const S1_UNIT_SPEC = Object.freeze({
  initialSeparationM: 0.3,
  axialTolM: 0.001,
  lateralTolM: 0.001,
  strokeMinM: -0.06,
  strokeMaxM: 0.06,
  barrelLengthM: 0.2,
  barrelOuterRadiusM: 0.025,
  barrelInnerRadiusM: 0.014,
  barrelMassKg: 0.24,
  rodLengthM: 0.19,
  rodRadiusM: 0.012,
  rodMassKg: 0.24,
  initialInsertionM: 0.09,
  costCr: 20,
} as const);

/** Spring-damper stability bounds (Section 6.3). */
export const SPRING_STABILITY_SPEC = Object.freeze({
  defaultSubstepDtS: 1 / 240,
  maxStiffnessRatio: 0.25,
  maxDampingRatio: 0.5,
  baseMassKg: 0.05,
  massPerK: 0.00002,
  massPerC: 0.0001,
  sphereRadiusM: 0.01,
} as const);

/** Competition physical limits for terrain-open-1 (Section 8.1). */
export const ASSEMBLY_LIMITS = Object.freeze({
  minBodyMassKg: MIN_BODY_MASS_KG,
  maxTotalMassKg: 50,
  maxJointMassRatio: MAX_JOINT_MASS_RATIO,
  maxEnvelopeM: [1.5, 1.2, 1.8] as ReadonlyVec3,
  maxDynamicRadiusM: 1.75,
  maxParts: 128,
  maxBodies: 48,
  maxColliders: 160,
  maxMovableJoints: 47,
  maxActuators: 16,
  maxSensors: 32,
  maxCostCr: 1000,
  maxMotorRatedPowerW: 2000,
  maxBatteryEnergyJ: 720000,
  maxBatteryPowerW: 2000,
} as const);

// ---------------------------------------------------------------------------
// Error & Validation Types (unified with @forge-arena/protocol)
// ---------------------------------------------------------------------------

export type AssemblyErrorCode = ValidationErrorCode;
export type AssemblyDiagnostic = ValidationDiagnostic;
export type ValidationError = ValidationDiagnostic;

// ---------------------------------------------------------------------------
// Shape & Input Types
// ---------------------------------------------------------------------------

export type PartKind =
  | 'box'
  | 'tube'
  | 'wheel'
  | 'motor'
  | 'battery'
  | 'computer'
  | 'ballast';

export type ContactMaterial = 'rubber' | 'metal' | 'polymer';

export interface PoseInput {
  readonly p: ReadonlyVec3;
  readonly q: ReadonlyQuat;
}

export interface BoxShapeIR {
  readonly kind: 'box';
  /** Full box dimensions [sx, sy, sz] in meters. */
  readonly size: Vec3;
}

export interface CylinderXShapeIR {
  readonly kind: 'cylinderX';
  /** Cylinder length along local +X axis in meters. */
  readonly length: number;
  /** Outer collision radius in meters. */
  readonly radius: number;
  /** Inner radius in meters (0 for solid cylinder/wheel, >0 for hollow tube/barrel). */
  readonly innerRadius?: number;
}

export type ColliderShapeIR = BoxShapeIR | CylinderXShapeIR;

export interface ResolvedPartInput {
  readonly id: string;
  readonly kind: PartKind;
  readonly pose: PoseInput;
  readonly shape: ColliderShapeIR;
  readonly massKg: number;
  readonly localInertia: ReadonlyMat3;
  readonly contactMaterial: ContactMaterial;
  readonly costCr: number;
  /** For motor parts: housing length along local +X axis (includes gearbox extension). */
  readonly motorLengthAlongAxisM?: number;
  /** For motor parts: rated shaft power in W. */
  readonly motorRatedPowerW?: number;
  /** For motor parts: gearbox ratio (1 | 3 | 5 | 10 | 20). */
  readonly motorRatio?: number;
  /** For motor / wheel / battery / computer parts: catalog SKU. */
  readonly sku?: string;
  /** For battery parts: energy capacity in Joules. */
  readonly batteryEnergyJ?: number;
  /** For battery parts: maximum discharge power in Watts. */
  readonly batteryPowerW?: number;
}

export interface SpringSpec {
  readonly k: number;
  readonly c: number;
  readonly rest: number;
}

export interface FixedJointInput {
  readonly id: string;
  readonly kind: 'fixed';
  readonly a: string;
  readonly b: string;
  readonly anchorA: ReadonlyVec3;
  readonly anchorB: ReadonlyVec3;
}

export interface HingeJointInput {
  readonly id: string;
  readonly kind: 'hinge';
  readonly a: string;
  readonly b: string;
  readonly anchorA: ReadonlyVec3;
  readonly anchorB: ReadonlyVec3;
  readonly axisA: ReadonlyVec3;
  readonly axisB: ReadonlyVec3;
  readonly limit: readonly [number, number] | null;
}

export interface SliderJointInput {
  readonly id: string;
  readonly kind: 'slider';
  readonly a: string;
  readonly b: string;
  readonly anchorA: ReadonlyVec3;
  readonly anchorB: ReadonlyVec3;
  readonly axisA: ReadonlyVec3;
  readonly axisB: ReadonlyVec3;
  readonly limit: readonly [number, number];
  readonly spring: SpringSpec | null;
}

export type JointInput = FixedJointInput | HingeJointInput | SliderJointInput;

export interface ActuatorInput {
  readonly id: string;
  readonly joint: string;
  readonly motor: string;
}

export interface SensorInput {
  readonly id: string;
  readonly kind: string;
  readonly target: string;
}

// ---------------------------------------------------------------------------
// Machine Intermediate Representation (IR) Types
// ---------------------------------------------------------------------------

/** Reserved internal extension namespace. V1.4 rejects extension keys in user JSON
 * and never executes or serializes future extension semantics. */
export type V15ReservedExtensions=Readonly<Record<string,never>>;

export interface PartTransformIR {
  readonly extensions?:V15ReservedExtensions;
  readonly partId: string;
  readonly partKind: PartKind;
  readonly bodyId: string;
  /** Part origin relative to its rigid body COM in the body frame (m). */
  readonly localPosition: Vec3;
  /** Part orientation relative to its rigid body frame [x, y, z, w]. */
  readonly localRotation: Quat;
  /** Initial machine-frame part origin (m). */
  readonly worldPosition: Vec3;
  /** Initial machine-frame part orientation [x, y, z, w]. */
  readonly worldRotation: Quat;
}

export type ColliderOwnerKind = 'part' | 's1_barrel' | 's1_rod';

export interface ColliderIR {
  readonly colliderId: string;
  readonly bodyId: string;
  readonly partId: string;
  readonly jointId?: string;
  readonly ownerKind: ColliderOwnerKind;
  readonly shape: ColliderShapeIR;
  /** Collider center relative to its rigid body COM in the body frame (m). */
  readonly localPosition: Vec3;
  /** Collider orientation relative to its rigid body frame [x, y, z, w]. */
  readonly localRotation: Quat;
  /** Initial machine-frame collider center (m). */
  readonly worldPosition: Vec3;
  /** Initial machine-frame collider orientation [x, y, z, w]. */
  readonly worldRotation: Quat;
  readonly contactMaterial: ContactMaterial;
  /** Always 0 because mass/inertia are set explicitly on the rigid body (Section 5 #6). */
  readonly density: 0;
}

export interface RigidBodyIR {
  readonly extensions?:V15ReservedExtensions;
  readonly bodyId: string;
  /** Canonical minimum part ID in this fixed-merged rigid body group. */
  readonly canonicalKey: string;
  readonly isRoot: boolean;
  /** Sorted ascending part IDs belonging to this rigid body. */
  readonly partIds: readonly string[];
  readonly massKg: number;
  /** Initial machine-frame center of mass (also serves as the rigid body origin). */
  readonly centerOfMass: Vec3;
  /** Symmetric 3x3 inertia tensor about COM in the body frame (kg*m^2). */
  readonly inertiaTensor: Mat3;
  /** Principal moments of inertia sorted ascending [I0, I1, I2] (kg*m^2). */
  readonly principalInertia: Vec3;
  /** Canonical principal-axes quaternion [x, y, z, w] for physics mass properties only. */
  readonly principalAxesQuat: Quat;
  readonly parts: readonly PartTransformIR[];
  readonly colliders: readonly ColliderIR[];
}

export interface S1UnitIR {
  readonly jointId: string;
  readonly initialSeparationM: number;
  readonly barrelLengthM: number;
  readonly barrelOuterRadiusM: number;
  readonly barrelInnerRadiusM: number;
  readonly barrelMassKg: number;
  readonly barrelColliderId: string;
  readonly rodLengthM: number;
  readonly rodRadiusM: number;
  readonly rodMassKg: number;
  readonly rodColliderId: string;
  readonly initialInsertionM: number;
}

export interface MovableJointIR {
  readonly extensions?:V15ReservedExtensions;
  readonly jointId: string;
  /** Original index in the normalized joints array (used for RFC 6901 JSON Pointer paths). */
  readonly jointIndex?: number;
  readonly kind: 'hinge' | 'slider';
  readonly partA: string;
  readonly partB: string;
  readonly bodyA: string;
  readonly bodyB: string;
  /** Anchor position relative to bodyA COM in bodyA frame (m). */
  readonly anchorA: Vec3;
  /** Anchor position relative to bodyB COM in bodyB frame (m). */
  readonly anchorB: Vec3;
  /** Original anchor in partA local frame (m). */
  readonly partAnchorA: Vec3;
  /** Original anchor in partB local frame (m). */
  readonly partAnchorB: Vec3;
  /** Unit joint axis in bodyA frame. */
  readonly axisA: Vec3;
  /** Unit joint axis in bodyB frame. */
  readonly axisB: Vec3;
  /** Initial machine-frame unit joint axis. */
  readonly worldAxis: Vec3;
  readonly limit: readonly [number, number] | null;
  readonly spring: SpringSpec | null;
  readonly s1?: S1UnitIR;
}

export interface ActuatorIR {
  readonly actuatorId: string;
  readonly jointId: string;
  readonly motorPartId: string;
  readonly bodyA: string;
  readonly bodyB: string;
  readonly ratio: number;
  readonly ratedPowerW: number;
  readonly sku: string;
}

export interface SensorIR {
  readonly sensorId: string;
  readonly kind: string;
  readonly targetId: string;
  readonly bodyId?: string;
  readonly partId?: string;
  readonly jointId?: string;
  readonly actuatorId?: string;
}

export type ExcludedPairReason =
  | 'same_rigid_body'
  | 's1_unit_internal'
  | 'hinge_proven_non_intersecting';

export interface ExcludedColliderPairIR {
  readonly colliderA: string;
  readonly colliderB: string;
  readonly reason: ExcludedPairReason;
  readonly jointId: string;
}

export interface ControllerIR {
  readonly registers: number;
  readonly program: readonly ControllerInstructionInput[];
  /** Exact raw decimal tokens keyed by instruction index for deterministic fixed-point VM compilation. */
  readonly constRawTokens: Readonly<Record<number, string>>;
}

export interface AssemblyMetrics {
  readonly totalMassKg: number;
  readonly totalCostCr: number;
  /** Initial machine bounding box dimensions [widthX, heightY, lengthZ] in meters. */
  readonly envelopeM: Vec3;
  readonly envelopeMin: Vec3;
  readonly envelopeMax: Vec3;
  /** Maximum distance from overall machine COM to any point on any collider (m). */
  readonly dynamicRadiusM: number;
  readonly partCount: number;
  readonly bodyCount: number;
  readonly colliderCount: number;
  readonly movableJointCount: number;
  readonly actuatorCount: number;
  readonly sensorCount: number;
  readonly totalMotorRatedPowerW: number;
  readonly batteryEnergyJ: number;
  readonly batteryPowerW: number;
  readonly centerOfMass: Vec3;
}

export interface MachineIR {
  readonly extensions?:V15ReservedExtensions;
  readonly schemaVersion: string;
  readonly catalogVersion: string;
  readonly name: string;
  readonly rootPartId: string;
  readonly rootBodyId: string;
  readonly bodies: readonly RigidBodyIR[];
  readonly movableJoints: readonly MovableJointIR[];
  readonly actuators: readonly ActuatorIR[];
  readonly sensors: readonly SensorIR[];
  readonly excludedColliderPairs: readonly ExcludedColliderPairIR[];
  readonly controller?: ControllerIR;
  readonly metrics: AssemblyMetrics;
}

export type AssemblyResult =
  | {
      readonly ok: true;
      readonly ir: MachineIR;
      readonly errors: readonly [];
    }
  | {
      readonly ok: false;
      readonly ir?: undefined;
      readonly errors: readonly ValidationError[];
    };
