/**
 * FORGE ARENA — Protocol Core Types, Validation Error Codes, and Bounded JSON AST
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 3.1, 3.2, 4, 5, 6.3, 7, 8.1, 9, 10.4, 12.
 * Pure deterministic module: zero dependency on DOM, Three.js, Node builtins, or wall-clock time.
 */

import type {
  Mat3,
  Quat,
  ReadonlyMat3,
  ReadonlyQuat,
  ReadonlyVec3,
  Vec3,
} from '@forge-arena/math';

export type { Mat3, Quat, ReadonlyMat3, ReadonlyQuat, ReadonlyVec3, Vec3 };

// ============================================================================
// Version & Normative Limit Constants (Sections 3.1, 3.2, 4, 7, 8.1, 12)
// ============================================================================

export const MACHINE_SCHEMA_VERSION = '1.0' as const;
export type MachineSchemaVersion = typeof MACHINE_SCHEMA_VERSION;

export const CATALOG_VERSION = 'ground-1.1' as const;
export type CatalogVersion = typeof CATALOG_VERSION;

/** Maximum number of diagnostics returned per validation call (Section 12). */
export const MAX_DIAGNOSTICS = 100 as const;

/** Identifier regex (Section 3.1). */
export const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/** Bounded JSON parser limits (Sections 3.2 & 7). */
export const BOUNDED_JSON_LIMITS = Object.freeze({
  maxBytes: 524_288, // 512 KiB
  maxDepth: 32,
  maxNodes: 20_000,
  maxNumberTokenLength: 64,
  maxNumberExponentAbs: 100,
} as const);

/** Machine name limits after NFC normalization (Section 3.2). */
export const NAME_LIMITS = Object.freeze({
  minUnicodeScalars: 1,
  maxUnicodeScalars: 80,
  maxUtf8Bytes: 320,
} as const);

/** Schema-level structural and dimensional limits (Sections 3.1, 3.2, 4, 7). */
export const SCHEMA_LIMITS = Object.freeze({
  maxPoseAbsM: 2,
  minParts: 1,
  maxParts: 128,
  minJoints: 0,
  maxJoints: 127,
  minActuators: 0,
  maxActuators: 32,
  minSensors: 0,
  maxSensors: 32,
  minRegisters: 1,
  maxRegisters: 128,
  minProgramLength: 1,
  maxProgramLength: 1024,
  boxMinSideM: 0.015,
  boxMaxSideM: 1.5,
  tubeMinLengthM: 0.03,
  tubeMaxLengthM: 1.5,
  tubeMinOuterRadiusM: 0.01,
  tubeMaxOuterRadiusM: 0.12,
  tubeMinWallM: 0.003,
  hingeLimitAbsRad: Math.PI,
  sliderLimitAbsM: 0.06,
  springKMin: 0,
  springKMax: 5000,
  springCMin: 0,
  springCMax: 300,
  springRestFixed: 0,
} as const);

/** Default V1 terrain-open-1 ruleset limits (Section 8.1). */
export const RULESET_OPEN_V1_LIMITS = Object.freeze({
  maxTotalMassKg: 50,
  maxInitialEnvelopeM: Object.freeze([1.5, 1.2, 1.8] as const), // [width X, height Y, length Z]
  maxDynamicEnvelopeRadiusM: 1.75,
  maxParts: 128,
  maxDynamicBodies: 48,
  maxColliders: 160,
  maxMovableJoints: 47,
  maxActuators: 16,
  maxSensors: 32,
  minDynamicBodyMassKg: 0.05,
  maxJointMassRatio: 100,
  maxMotorRatedPowerSumW: 2000,
  maxCostCr: 1000,
  maxJsonBytes: 524_288,
} as const);

// ============================================================================
// Stable Validation Error Codes & Diagnostics (Section 12)
// ============================================================================

export const VALIDATION_ERROR_CODES = [
  // Bounded JSON / encoding layer (Sections 3.2 & 7)
  'JSON_SIZE_LIMIT',
  'JSON_UTF8_INVALID',
  'JSON_BOM_FORBIDDEN',
  'JSON_SURROGATE_INVALID',
  'JSON_DEPTH_LIMIT',
  'JSON_NODE_LIMIT',
  'JSON_DUPLICATE_KEY',
  'JSON_NUMBER_LENGTH_LIMIT',
  'JSON_NUMBER_EXPONENT_LIMIT',
  'JSON_NUMBER_TOKEN_LIMIT',
  'JSON_PARSE_ERROR',

  // Schema / identifier / scalar layer (Sections 3.1 & 3.2)
  'SCHEMA_INVALID',
  'UNKNOWN_KEY',
  'ID_INVALID',
  'DUPLICATE_ID',
  'ID_DUPLICATE',
  'REF_NOT_FOUND',
  'REF_UNKNOWN',
  'REF_KIND_MISMATCH',
  'NAME_INVALID',
  'QUAT_INVALID',
  'NON_FINITE_NUMBER',
  'DIMENSION_RANGE',

  // Component requirements (Sections 3.2, 4, 8.1)
  'BATTERY_REQUIRED',
  'BATTERY_LIMIT',
  'COMPUTER_REQUIRED',
  'COMPUTER_LIMIT',
  'MOTOR_UNATTACHED',

  // Budget / power / component / ruleset limits (Sections 3.2, 4, 7, 8.1)
  'PART_LIMIT',
  'BODY_LIMIT',
  'COLLIDER_LIMIT',
  'JOINT_LIMIT',
  'ACTUATOR_DUPLICATE',
  'ACTUATOR_INVALID',
  'ACTUATOR_LIMIT',
  'SENSOR_INVALID',
  'SENSOR_LIMIT',
  'CONTROLLER_INVALID',
  'MASS_LIMIT',
  'MIN_BODY_MASS',
  'MASS_RATIO_LIMIT',
  'COST_LIMIT',
  'POWER_LIMIT',
  'ENVELOPE_LIMIT',
  'DYNAMIC_RADIUS_LIMIT',

  // Geometry / assembly / kinematics layer (Sections 3.2, 5, 6.3)
  'DISCONNECTED',
  'JOINT_CYCLE',
  'ANCHOR_MISMATCH',
  'SURFACE_GAP',
  'AXIS_MISMATCH',
  'OVERLAP',
  'S1_GEOMETRY_INVALID',
  'S1_SWEEP_OVERLAP',
  'SPRING_UNSTABLE',

  // VM / runtime / catalog / ruleset verification failure (Sections 5, 7, 9, 12)
  'VM_ERROR',
  'INVALID_DESIGN',
  'NUMERICAL_FAILURE',
  'CATALOG_HASH_MISMATCH',
  'RULESET_UNSUPPORTED',
] as const;

export type ValidationErrorCode = (typeof VALIDATION_ERROR_CODES)[number];

export interface ValidationDiagnostic {
  code: ValidationErrorCode;
  path: string;
  message: string;
  details?: Record<string, unknown>;
}

// ============================================================================
// Bounded JSON AST (Sections 3.2 & 7)
// Re-exported from the canonical parser module (`./bounded-json`) so there is
// a single source of truth for AST node and parse result types.
// ============================================================================

import type {
  BoundedJsonArrayNode,
  BoundedJsonAstNode,
  BoundedJsonBooleanNode,
  BoundedJsonNullNode,
  BoundedJsonNumberNode,
  BoundedJsonObjectNode,
  BoundedJsonParseResult,
  BoundedJsonStringNode,
} from './bounded-json';

export type {
  BoundedJsonArrayNode,
  BoundedJsonBooleanNode,
  BoundedJsonNullNode,
  BoundedJsonNumberNode,
  BoundedJsonObjectNode,
  BoundedJsonParseResult,
  BoundedJsonStringNode,
};

/** Alias for the canonical `BoundedJsonAstNode` type from `./bounded-json`. */
export type BoundedJsonNode = BoundedJsonAstNode;

// ============================================================================
// Domain Enums & Literal Unions (Sections 3.2, 4, 6.3)
// ============================================================================

export const MATERIAL_IDS = ['AL6061', 'STEEL', 'HDPE'] as const;
export type MaterialId = (typeof MATERIAL_IDS)[number];

export const PART_CONTACT_CLASSES = ['rubber', 'metal', 'polymer'] as const;
export type PartContactClass = (typeof PART_CONTACT_CLASSES)[number];

export const TERRAIN_CONTACT_CLASSES = ['asphalt', 'gravel', 'wet', 'rock'] as const;
export type TerrainContactClass = (typeof TERRAIN_CONTACT_CLASSES)[number];

export type ContactMaterialClass = PartContactClass | TerrainContactClass;

export const WHEEL_SKUS = ['W090', 'W140', 'W210'] as const;
export type WheelSku = (typeof WHEEL_SKUS)[number];

export const MOTOR_SKUS = ['M200', 'M400'] as const;
export type MotorSku = (typeof MOTOR_SKUS)[number];

export const BATTERY_SKUS = ['B30', 'B50', 'B100', 'B200'] as const;
export type BatterySku = (typeof BATTERY_SKUS)[number];

export const COMPUTER_SKUS = ['C1'] as const;
export type ComputerSku = (typeof COMPUTER_SKUS)[number];

export type CatalogSku = WheelSku | MotorSku | BatterySku | ComputerSku;

export const GEAR_RATIOS = [1, 3, 5, 10, 20] as const;
export const V14_GEAR_RATIOS = [10, 15, 20] as const;
export type GearRatio = (typeof GEAR_RATIOS)[number] | (typeof V14_GEAR_RATIOS)[number];

export const PART_KINDS = [
  'box',
  'tube',
  'wheel',
  'motor',
  'battery',
  'computer',
  'ballast',
] as const;
export type PartKind = (typeof PART_KINDS)[number];

export const JOINT_KINDS = ['fixed', 'hinge', 'slider'] as const;
export type JointKind = (typeof JOINT_KINDS)[number];

// ============================================================================
// Pose Types (Section 3.1)
// ============================================================================

export interface PoseInput {
  p: Vec3;
  q: Quat;
}

export interface CanonicalPose {
  readonly p: ReadonlyVec3;
  readonly q: ReadonlyQuat;
}

// ============================================================================
// Part Input Discriminated Union (Section 3.2)
// ============================================================================

export interface PartBaseInput {
  id: string;
  pose: PoseInput;
}

export interface BoxPartInput extends PartBaseInput {
  kind: 'box';
  material: MaterialId;
  size: Vec3;
}

export interface TubePartInput extends PartBaseInput {
  kind: 'tube';
  material: MaterialId;
  length: number;
  outerRadius: number;
  wall: number;
}

export interface WheelPartInput extends PartBaseInput {
  kind: 'wheel';
  sku: WheelSku;
}

export interface MotorPartInput extends PartBaseInput {
  kind: 'motor';
  sku: MotorSku;
  ratio: GearRatio;
}

export interface BatteryPartInput extends PartBaseInput {
  kind: 'battery';
  sku: BatterySku;
}

export interface ComputerPartInput extends PartBaseInput {
  kind: 'computer';
  sku: ComputerSku;
}

export interface BallastPartInput extends PartBaseInput {
  kind: 'ballast';
  size: Vec3;
}

export type PartInput =
  | BoxPartInput
  | TubePartInput
  | WheelPartInput
  | MotorPartInput
  | BatteryPartInput
  | ComputerPartInput
  | BallastPartInput;

// ============================================================================
// Joint Input Discriminated Union (Section 3.2)
// ============================================================================

export type JointLimit = [number, number];

export interface SpringSpec {
  /** Spring stiffness in N/m: [0, 5000]. */
  k: number;
  /** Spring damping in N*s/m: [0, 300]. */
  c: number;
  /** Rest displacement in m: fixed to 0 in V1 (no free preload). */
  rest: 0;
}

export interface JointBaseInput {
  id: string;
  a: string;
  b: string;
  anchorA: Vec3;
  anchorB: Vec3;
}

export interface FixedJointInput extends JointBaseInput {
  kind: 'fixed';
}

export interface HingeJointInput extends JointBaseInput {
  kind: 'hinge';
  axisA: Vec3;
  axisB: Vec3;
  /** null for continuous rotation, or [min, max] in rad within [-pi, pi] containing 0. */
  limit: JointLimit | null;
}

export interface SliderJointInput extends JointBaseInput {
  kind: 'slider';
  axisA: Vec3;
  axisB: Vec3;
  /** [min, max] in m within [-0.06, 0.06] containing 0 (S1 linear unit). */
  limit: JointLimit;
  spring: SpringSpec | null;
}

export type JointInput = FixedJointInput | HingeJointInput | SliderJointInput;

// ============================================================================
// Actuator Input (Section 3.2)
// ============================================================================

export interface ActuatorInput {
  id: string;
  /** Hinge joint ID whose `a` is `motor`. */
  joint: string;
  /** Part ID with kind === 'motor'. */
  motor: string;
}

// ============================================================================
// Sensor Input — All 22 Expanded Kinds (Section 3.2)
// ============================================================================

export const SENSOR_KINDS = [
  'jointPosition',
  'jointVelocity',
  'bodyLinearVelocityX',
  'bodyLinearVelocityY',
  'bodyLinearVelocityZ',
  'bodyAngularVelocityX',
  'bodyAngularVelocityY',
  'bodyAngularVelocityZ',
  'bodyUpDot',
  'bodyUpX',
  'bodyUpY',
  'bodyUpZ',
  'bodyForwardX',
  'bodyForwardY',
  'bodyForwardZ',
  'headingError',
  'headingValid',
  'lateralError',
  'batterySoc',
  'contact',
  'contactNow',
  'motorCurrent',
] as const;

export type SensorKind = (typeof SENSOR_KINDS)[number];

export type SensorTargetDomain = 'joint' | 'part' | 'battery' | 'actuator';

/** Normative mapping from each sensor kind to its required target entity domain (Section 3.2). */
export const SENSOR_TARGET_DOMAIN: Readonly<Record<SensorKind, SensorTargetDomain>> = Object.freeze({
  jointPosition: 'joint',
  jointVelocity: 'joint',
  bodyLinearVelocityX: 'part',
  bodyLinearVelocityY: 'part',
  bodyLinearVelocityZ: 'part',
  bodyAngularVelocityX: 'part',
  bodyAngularVelocityY: 'part',
  bodyAngularVelocityZ: 'part',
  bodyUpDot: 'part',
  bodyUpX: 'part',
  bodyUpY: 'part',
  bodyUpZ: 'part',
  bodyForwardX: 'part',
  bodyForwardY: 'part',
  bodyForwardZ: 'part',
  headingError: 'part',
  headingValid: 'part',
  lateralError: 'part',
  batterySoc: 'battery',
  contact: 'part',
  contactNow: 'part',
  motorCurrent: 'actuator',
});

export interface SensorInput {
  id: string;
  kind: SensorKind;
  target: string;
}

// ============================================================================
// Controller VM Input — All 21 Normative Instructions (Section 7)
// ============================================================================

export const CONTROLLER_OPCODES = [
  'const',
  'sensor',
  'time',
  'copy',
  'add',
  'sub',
  'mul',
  'div',
  'min',
  'max',
  'lt',
  'gt',
  'abs',
  'neg',
  'sin',
  'cos',
  'sqrt',
  'mod',
  'select',
  'output',
  'brake',
] as const;

export type ControllerOpcode = (typeof CONTROLLER_OPCODES)[number];

export interface ConstInstructionInput {
  op: 'const';
  d: number;
  value: number;
}

export interface SensorInstructionInput {
  op: 'sensor';
  d: number;
  id: string;
}

export interface TimeInstructionInput {
  op: 'time';
  d: number;
}

export interface CopyInstructionInput {
  op: 'copy';
  d: number;
  a: number;
}

export interface AddInstructionInput {
  op: 'add';
  d: number;
  a: number;
  b: number;
}

export interface SubInstructionInput {
  op: 'sub';
  d: number;
  a: number;
  b: number;
}

export interface MulInstructionInput {
  op: 'mul';
  d: number;
  a: number;
  b: number;
}

export interface DivInstructionInput {
  op: 'div';
  d: number;
  a: number;
  b: number;
}

export interface MinInstructionInput {
  op: 'min';
  d: number;
  a: number;
  b: number;
}

export interface MaxInstructionInput {
  op: 'max';
  d: number;
  a: number;
  b: number;
}

export interface LtInstructionInput {
  op: 'lt';
  d: number;
  a: number;
  b: number;
}

export interface GtInstructionInput {
  op: 'gt';
  d: number;
  a: number;
  b: number;
}

export interface AbsInstructionInput {
  op: 'abs';
  d: number;
  a: number;
}

export interface NegInstructionInput {
  op: 'neg';
  d: number;
  a: number;
}

export interface SinInstructionInput {
  op: 'sin';
  d: number;
  a: number;
}

export interface CosInstructionInput {
  op: 'cos';
  d: number;
  a: number;
}

export interface SqrtInstructionInput {
  op: 'sqrt';
  d: number;
  a: number;
}

export interface ModInstructionInput {
  op: 'mod';
  d: number;
  a: number;
  b: number;
}

export interface SelectInstructionInput {
  op: 'select';
  d: number;
  c: number;
  a: number;
  b: number;
}

export interface OutputInstructionInput {
  op: 'output';
  id: string;
  a: number;
}

export interface BrakeInstructionInput {
  op: 'brake';
  id: string;
  a: number;
}

export type ControllerInstructionInput =
  | ConstInstructionInput
  | SensorInstructionInput
  | TimeInstructionInput
  | CopyInstructionInput
  | AddInstructionInput
  | SubInstructionInput
  | MulInstructionInput
  | DivInstructionInput
  | MinInstructionInput
  | MaxInstructionInput
  | LtInstructionInput
  | GtInstructionInput
  | AbsInstructionInput
  | NegInstructionInput
  | SinInstructionInput
  | CosInstructionInput
  | SqrtInstructionInput
  | ModInstructionInput
  | SelectInstructionInput
  | OutputInstructionInput
  | BrakeInstructionInput;

export interface ControllerInput {
  registers: number;
  program: ControllerInstructionInput[];
}

// ============================================================================
// Raw MachineJson, Domain-Normalized Machine, and Hashes (Sections 3.2 & 9)
// ============================================================================

/** Raw machine JSON contract matching machine.schema.json. */
export interface MachineJson {
  schemaVersion: MachineSchemaVersion;
  catalogVersion: CatalogVersion;
  name: string;
  root: string;
  parts: PartInput[];
  joints: JointInput[];
  actuators: ActuatorInput[];
  sensors: SensorInput[];
  controller: ControllerInput;
}

/**
 * Domain-normalized machine prior to RFC 8785 JCS serialization (Section 9):
 * - `name` is NFC-normalized
 * - `parts`, `joints`, `actuators`, `sensors` are sorted by ASCII `id` ascending
 * - all quaternions are canonicalized on the 1e-12 grid with sign canonicalization
 * - all `-0` scalars are normalized to `+0`
 * - `controller.program` retains exact instruction order
 */
export interface NormalizedMachine {
  readonly schemaVersion: MachineSchemaVersion;
  readonly catalogVersion: CatalogVersion;
  readonly name: string;
  readonly root: string;
  readonly parts: readonly PartInput[];
  readonly joints: readonly JointInput[];
  readonly actuators: readonly ActuatorInput[];
  readonly sensors: readonly SensorInput[];
  readonly controller: {
    readonly registers: number;
    readonly program: readonly ControllerInstructionInput[];
  };
}

/** Physics-relevant normalized machine (excludes display-only `name`, Section 9). */
export type PhysicsMachine = Omit<NormalizedMachine, 'name'>;

/** Three-level machine SHA-256 identity (Section 9). */
export interface MachineHashes {
  /** SHA-256 of raw UTF-8 input bytes. */
  readonly rawMachineHash: string;
  /** SHA-256 of RFC 8785 JCS of `NormalizedMachine`. */
  readonly machineHash: string;
  /** SHA-256 of RFC 8785 JCS of `PhysicsMachine` (display `name` excluded). */
  readonly physicsHash: string;
}

/**
 * Bundle returned by normalization so the Controller VM can parse exact source
 * decimal tokens for `const` instructions without polluting JCS-serialized fields.
 */
export interface NormalizedMachineBundle {
  readonly machine: NormalizedMachine;
  readonly hashes: MachineHashes;
  /** Map from `controller.program` index -> exact raw decimal token string for `op === 'const'`. */
  readonly constRawTokens: ReadonlyMap<number, string>;
}

// ============================================================================
// Ruleset & Validation Summary Types (Sections 8.1, 10.4, 12)
// ============================================================================

export interface MachineRulesetLimits {
  readonly maxTotalMassKg: number;
  readonly maxInitialEnvelopeM: ReadonlyVec3;
  readonly maxDynamicEnvelopeRadiusM: number;
  readonly maxParts: number;
  readonly maxDynamicBodies: number;
  readonly maxColliders: number;
  readonly maxMovableJoints: number;
  readonly maxActuators: number;
  readonly maxSensors: number;
  readonly minDynamicBodyMassKg: number;
  readonly maxJointMassRatio: number;
  readonly maxMotorRatedPowerSumW: number;
  readonly maxCostCr: number;
  readonly maxJsonBytes: number;
}

export interface MachineValidationSummary {
  readonly partCount: number;
  readonly bodyCount: number;
  readonly colliderCount: number;
  readonly fixedJointCount: number;
  readonly movableJointCount: number;
  readonly continuousHingeCount: number;
  readonly actuatorCount: number;
  readonly sensorCount: number;
  readonly totalMassKg: number;
  readonly totalCostCr: number;
  readonly totalMotorRatedPowerW: number;
  readonly batteryCapacityJ: number;
  readonly batteryMaxDischargeW: number;
  readonly initialEnvelopeM: ReadonlyVec3;
  readonly initialCenterOfMassM: ReadonlyVec3;
  readonly maxDynamicRadiusM: number;
}
