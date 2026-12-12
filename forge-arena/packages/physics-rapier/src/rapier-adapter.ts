import RAPIER from '@dimforge/rapier3d-deterministic';
import type {
  ActiveEventsMode,
  BodyState,
  ColliderSpec,
  ContactEvent,
  EngineConfig,
  EngineMetadata,
  JointSpec,
  JointState,
  MutableQuat,
  MutableVec3,
  PhysicsAdapter,
  PhysicsCheckpoint,
  Quat,
  RigidBodySpec,
  TorquePairRequest,
  TriMeshFlagsSpec,
  Vec3,
} from './types';

/**
 * Default P0 physics configuration (Design Spec 3.1, 6.1, 6.3).
 */
export const DEFAULT_P0_ENGINE_CONFIG: EngineConfig = Object.freeze({
  gravity: Object.freeze([0, -9.80665, 0] as const),
  substepDt: 1 / 240,
  internalSubsteps: 2,
  numSolverIterations: 8,
  numInternalPgsIterations: 1,
  maxCcdSubsteps: 2,
  defaultRestitution: 0.05,
  enableFixInternalEdges: true,
  lengthUnit: 1.0,
  normalizedAllowedLinearError: 0.001,
  normalizedPredictionDistance: 0.02,
});

/**
 * Single authoritative quaternion rotating Rapier's native +Y cylinder axis onto
 * FORGE ARENA's unified +X cylinder/wheel/tube axis (Design Spec 3.1).
 *
 * Rotation by -pi/2 around +Z: [0, 0, -sin(pi/4), cos(pi/4)].
 * Maps (0, 1, 0) -> (1, 0, 0), and XZ circular cross-section -> YZ plane.
 */
export const CYLINDER_X_TO_Y_QUAT: Quat = Object.freeze([
  0,
  0,
  -Math.SQRT1_2,
  Math.SQRT1_2,
] as const);

const ENGINE_NAME = 'rapier3d-deterministic';
const NORM_EPSILON = 1e-12;
const DEFAULT_CONTACT_NATURAL_FREQUENCY = 30;

interface BodyRecord {
  id: string;
  handle: RAPIER.RigidBodyHandle;
  hasExplicitMassProperties: boolean;
  colliderIds: string[];
}

interface ColliderRecord {
  id: string;
  bodyId: string;
  handle: RAPIER.ColliderHandle;
}

interface JointRecord {
  id: string;
  kind: 'revolute' | 'prismatic' | 'fixed';
  bodyA: string;
  bodyB: string;
  handle: RAPIER.ImpulseJointHandle;
  anchorA: Vec3;
  anchorB: Vec3;
  axisA: Vec3;
  axisB: Vec3;
  /** Unit reference vector perpendicular to axisA in bodyA local frame (for revolute angle). */
  refA: Vec3;
  /** Corresponding unit reference vector in bodyB local frame aligned with refA at creation. */
  refB: Vec3;
}

interface RapierCheckpointMetadata {
  readonly bodyOrder: readonly string[];
  readonly bodyRecords: ReadonlyArray<{
    readonly id: string;
    readonly handle: number;
    readonly hasExplicitMassProperties: boolean;
    readonly colliderIds: readonly string[];
  }>;
  readonly colliderOrder: readonly string[];
  readonly colliderRecords: ReadonlyArray<{
    readonly id: string;
    readonly bodyId: string;
    readonly handle: number;
  }>;
  readonly jointOrder: readonly string[];
  readonly jointRecords: ReadonlyArray<{
    readonly id: string;
    readonly kind: 'revolute' | 'prismatic' | 'fixed';
    readonly bodyA: string;
    readonly bodyB: string;
    readonly handle: number;
    readonly anchorA: Vec3;
    readonly anchorB: Vec3;
    readonly axisA: Vec3;
    readonly axisB: Vec3;
    readonly refA: Vec3;
    readonly refB: Vec3;
  }>;
  readonly pendingContactEvents: readonly ContactEvent[];
}

function normZero(v: number): number {
  return v === 0 ? 0 : v;
}

function norm3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

function norm4(x: number, y: number, z: number, w: number): number {
  return Math.sqrt(x * x + y * y + z * z + w * w);
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertFinite(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`Expected finite number for ${label}, received ${String(value)}`);
  }
  return normZero(value);
}

function assertPositive(value: number, label: string): number {
  const v = assertFinite(value, label);
  if (v <= 0) {
    throw new RangeError(`Expected positive finite number for ${label}, received ${v}`);
  }
  return v;
}

function assertNonNegative(value: number, label: string): number {
  const v = assertFinite(value, label);
  if (v < 0) {
    throw new RangeError(`Expected non-negative finite number for ${label}, received ${v}`);
  }
  return v;
}

function assertPositiveInt(value: number, label: string): number {
  const v = assertFinite(value, label);
  if (!Number.isInteger(v) || v <= 0) {
    throw new RangeError(`Expected positive integer for ${label}, received ${v}`);
  }
  return v;
}

function assertNonNegativeInt(value: number, label: string): number {
  const v = assertFinite(value, label);
  if (!Number.isInteger(v) || v < 0) {
    throw new RangeError(`Expected non-negative integer for ${label}, received ${v}`);
  }
  return v;
}

function assertVec3(v: Vec3, label: string): [number, number, number] {
  if (!v || v.length !== 3) {
    throw new RangeError(`Expected 3-element vector for ${label}`);
  }
  return [
    assertFinite(v[0], `${label}[0]`),
    assertFinite(v[1], `${label}[1]`),
    assertFinite(v[2], `${label}[2]`),
  ];
}

function normalizeAxis(v: Vec3, label: string): [number, number, number] {
  const [x, y, z] = assertVec3(v, label);
  const len = norm3(x, y, z);
  if (!Number.isFinite(len) || len <= NORM_EPSILON) {
    throw new RangeError(`Expected non-zero axis vector for ${label}`);
  }
  const inv = 1 / len;
  return [normZero(x * inv), normZero(y * inv), normZero(z * inv)];
}

function normalizeQuat(q: Quat, label: string): [number, number, number, number] {
  if (!q || q.length !== 4) {
    throw new RangeError(`Expected 4-element quaternion for ${label}`);
  }
  const x = assertFinite(q[0], `${label}[0]`);
  const y = assertFinite(q[1], `${label}[1]`);
  const z = assertFinite(q[2], `${label}[2]`);
  const w = assertFinite(q[3], `${label}[3]`);
  const len = norm4(x, y, z, w);
  if (!Number.isFinite(len) || len <= NORM_EPSILON) {
    throw new RangeError(`Expected non-zero quaternion for ${label}`);
  }
  const inv = 1 / len;
  return [normZero(x * inv), normZero(y * inv), normZero(z * inv), normZero(w * inv)];
}

function quatMultiply(a: Quat, b: Quat): [number, number, number, number] {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0];
  const by = b[1];
  const bz = b[2];
  const bw = b[3];
  return [
    normZero(aw * bx + ax * bw + ay * bz - az * by),
    normZero(aw * by - ax * bz + ay * bw + az * bx),
    normZero(aw * bz + ax * by - ay * bx + az * bw),
    normZero(aw * bw - ax * bx - ay * by - az * bz),
  ];
}

function rotateVecByQuatInto(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
  out: MutableVec3,
): void {
  // t = 2 * (q_v x v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  // v' = v + qw * t + (q_v x t)
  out[0] = normZero(vx + qw * tx + (qy * tz - qz * ty));
  out[1] = normZero(vy + qw * ty + (qz * tx - qx * tz));
  out[2] = normZero(vz + qw * tz + (qx * ty - qy * tx));
}

function computePerpendicularUnit(axis: Vec3): [number, number, number] {
  const ax = axis[0];
  const ay = axis[1];
  const az = axis[2];
  // Pick a deterministic basis vector not parallel to axis
  const bx = Math.abs(ax) < 0.9 ? 1 : 0;
  const by = Math.abs(ax) < 0.9 ? 0 : 1;
  const bz = 0;
  // cross(b, axis)
  const cx = by * az - bz * ay;
  const cy = bz * ax - bx * az;
  const cz = bx * ay - by * ax;
  const len = norm3(cx, cy, cz);
  const inv = 1 / len;
  return [normZero(cx * inv), normZero(cy * inv), normZero(cz * inv)];
}

function assertFloat32ArrayFinite(
  arr: Float32Array,
  label: string,
  minElements: number,
  multipleOf: number,
): void {
  if (!(arr instanceof Float32Array)) {
    throw new TypeError(`Expected Float32Array for ${label}`);
  }
  if (arr.length < minElements || arr.length % multipleOf !== 0) {
    throw new RangeError(
      `Invalid length ${arr.length} for ${label} (expected >= ${minElements} and multiple of ${multipleOf})`,
    );
  }
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v === undefined || !Number.isFinite(v)) {
      throw new RangeError(`Non-finite value at ${label}[${i}]`);
    }
  }
}

function resolveActiveEvents(mode: ActiveEventsMode | undefined): RAPIER.ActiveEvents {
  switch (mode) {
    case undefined:
    case 'none':
      return RAPIER.ActiveEvents.NONE;
    case 'collision':
      return RAPIER.ActiveEvents.COLLISION_EVENTS;
    case 'contactForce':
      return RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
    case 'all':
      return RAPIER.ActiveEvents.COLLISION_EVENTS | RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
  }
}

function resolveTriMeshFlags(
  specFlags: TriMeshFlagsSpec | undefined,
  defaultFixInternalEdges: boolean,
): RAPIER.TriMeshFlags {
  let flags = 0;
  const fixInternalEdges =
    specFlags?.fixInternalEdges !== undefined
      ? specFlags.fixInternalEdges
      : defaultFixInternalEdges;
  if (fixInternalEdges) {
    flags |= RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES;
  }
  if (specFlags?.fixInternalEdgesTwoSided) {
    flags |= RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES_TWO_SIDED;
  }
  if (specFlags?.oriented) {
    flags |= RAPIER.TriMeshFlags.ORIENTED;
  }
  if (specFlags?.mergeDuplicateVertices) {
    flags |= RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
  }
  if (specFlags?.deleteDegenerateTriangles) {
    flags |= RAPIER.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES;
  }
  if (specFlags?.deleteDuplicateTriangles) {
    flags |= RAPIER.TriMeshFlags.DELETE_DUPLICATE_TRIANGLES;
  }
  if (specFlags?.deleteBadTopologyTriangles) {
    flags |= RAPIER.TriMeshFlags.DELETE_BAD_TOPOLOGY_TRIANGLES;
  }
  return flags as RAPIER.TriMeshFlags;
}

function compareNum(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareContactEvents(a: ContactEvent, b: ContactEvent): number {
  const kindCmp = compareLex(a.kind, b.kind);
  if (kindCmp !== 0) return kindCmp;
  const colACmp = compareLex(a.colliderA ?? '', b.colliderA ?? '');
  if (colACmp !== 0) return colACmp;
  const colBCmp = compareLex(a.colliderB ?? '', b.colliderB ?? '');
  if (colBCmp !== 0) return colBCmp;
  if (a.kind === 'collision' && b.kind === 'collision') {
    if (a.started !== b.started) return a.started ? -1 : 1;
    const bodyACmp = compareLex(a.bodyA ?? '', b.bodyA ?? '');
    if (bodyACmp !== 0) return bodyACmp;
    return compareLex(a.bodyB ?? '', b.bodyB ?? '');
  }
  if (a.kind === 'contactForce' && b.kind === 'contactForce') {
    const tfm = compareNum(a.totalForceMagnitude, b.totalForceMagnitude);
    if (tfm !== 0) return tfm;
    const mfm = compareNum(a.maxForceMagnitude, b.maxForceMagnitude);
    if (mfm !== 0) return mfm;
    const fx = compareNum(a.totalForce[0], b.totalForce[0]);
    if (fx !== 0) return fx;
    const fy = compareNum(a.totalForce[1], b.totalForce[1]);
    if (fy !== 0) return fy;
    const fz = compareNum(a.totalForce[2], b.totalForce[2]);
    if (fz !== 0) return fz;
    const dx = compareNum(a.maxForceDirection[0], b.maxForceDirection[0]);
    if (dx !== 0) return dx;
    const dy = compareNum(a.maxForceDirection[1], b.maxForceDirection[1]);
    if (dy !== 0) return dy;
    const dz = compareNum(a.maxForceDirection[2], b.maxForceDirection[2]);
    if (dz !== 0) return dz;
    const bodyACmp = compareLex(a.bodyA ?? '', b.bodyA ?? '');
    if (bodyACmp !== 0) return bodyACmp;
    return compareLex(a.bodyB ?? '', b.bodyB ?? '');
  }
  return 0;
}

/**
 * Allocates an empty mutable BodyState buffer for zero-allocation `getBodyState` calls.
 */
export function createEmptyBodyState(): BodyState {
  return {
    translation: [0, 0, 0],
    rotation: [0, 0, 0, 1],
    linvel: [0, 0, 0],
    angvel: [0, 0, 0],
    worldCom: [0, 0, 0],
    localCom: [0, 0, 0],
    mass: 0,
    principalInertia: [0, 0, 0],
    inertiaFrame: [0, 0, 0, 1],
    isSleeping: false,
  };
}

/**
 * Allocates an empty mutable JointState buffer for zero-allocation `getJointState` calls.
 */
export function createEmptyJointState(): JointState {
  return {
    id: '',
    kind: 'revolute',
    position: 0,
    velocity: 0,
    worldAnchorA: [0, 0, 0],
    worldAnchorB: [0, 0, 0],
    worldAxis: [1, 0, 0],
    anchorError: 0,
  };
}

function validateAndMergeConfig(partial?: Partial<EngineConfig>): EngineConfig {
  const gravity = partial?.gravity
    ? assertVec3(partial.gravity, 'config.gravity')
    : ([...DEFAULT_P0_ENGINE_CONFIG.gravity] as [number, number, number]);
  const substepDt = assertPositive(
    partial?.substepDt ?? DEFAULT_P0_ENGINE_CONFIG.substepDt,
    'config.substepDt',
  );
  const internalSubsteps = assertPositiveInt(
    partial?.internalSubsteps ?? DEFAULT_P0_ENGINE_CONFIG.internalSubsteps,
    'config.internalSubsteps',
  );
  const numSolverIterations = assertPositiveInt(
    partial?.numSolverIterations ?? DEFAULT_P0_ENGINE_CONFIG.numSolverIterations,
    'config.numSolverIterations',
  );
  const numInternalPgsIterations = assertPositiveInt(
    partial?.numInternalPgsIterations ?? DEFAULT_P0_ENGINE_CONFIG.numInternalPgsIterations,
    'config.numInternalPgsIterations',
  );
  const maxCcdSubsteps = assertNonNegativeInt(
    partial?.maxCcdSubsteps ?? DEFAULT_P0_ENGINE_CONFIG.maxCcdSubsteps,
    'config.maxCcdSubsteps',
  );
  const defaultRestitution = assertNonNegative(
    partial?.defaultRestitution ?? DEFAULT_P0_ENGINE_CONFIG.defaultRestitution,
    'config.defaultRestitution',
  );
  if (defaultRestitution > 1) {
    throw new RangeError(
      `Expected config.defaultRestitution in [0, 1], received ${defaultRestitution}`,
    );
  }
  const enableFixInternalEdges =
    partial?.enableFixInternalEdges ?? DEFAULT_P0_ENGINE_CONFIG.enableFixInternalEdges;
  const lengthUnit = assertPositive(
    partial?.lengthUnit ?? DEFAULT_P0_ENGINE_CONFIG.lengthUnit ?? 1.0,
    'config.lengthUnit',
  );
  const normalizedAllowedLinearError = assertNonNegative(
    partial?.normalizedAllowedLinearError ??
      DEFAULT_P0_ENGINE_CONFIG.normalizedAllowedLinearError ??
      0.001,
    'config.normalizedAllowedLinearError',
  );
  const normalizedPredictionDistance = assertNonNegative(
    partial?.normalizedPredictionDistance ??
      DEFAULT_P0_ENGINE_CONFIG.normalizedPredictionDistance ??
      0.02,
    'config.normalizedPredictionDistance',
  );

  return Object.freeze({
    gravity: Object.freeze(gravity),
    substepDt,
    internalSubsteps,
    numSolverIterations,
    numInternalPgsIterations,
    maxCcdSubsteps,
    defaultRestitution,
    enableFixInternalEdges,
    lengthUnit,
    normalizedAllowedLinearError,
    normalizedPredictionDistance,
  });
}

/**
 * Deterministic Rapier3D (`@dimforge/rapier3d-deterministic`) implementation of `PhysicsAdapter`.
 */
export class RapierPhysicsAdapter implements PhysicsAdapter {
  private readonly config: EngineConfig;
  private readonly expectedContactErp: number;
  private world: RAPIER.World;
  private eventQueue: RAPIER.EventQueue;
  private serializationPipeline: RAPIER.SerializationPipeline;
  private disposed = false;
  private substepCount = 0;

  private bodyOrder: string[] = [];
  private bodyIdsCache: readonly string[] | null = null;
  private bodyRecords = new Map<string, BodyRecord>();
  private handleToBodyId = new Map<number, string>();

  private colliderOrder: string[] = [];
  private colliderIdsCache: readonly string[] | null = null;
  private colliderRecords = new Map<string, ColliderRecord>();
  private handleToColliderId = new Map<number, string>();

  private jointOrder: string[] = [];
  private jointIdsCache: readonly string[] | null = null;
  private jointRecords = new Map<string, JointRecord>();
  private handleToJointId = new Map<number, string>();

  /**
   * JS-side contact event staging buffer.
   * `eventQueue` uses `autoDrain = true` so WASM memory never grows unbounded;
   * `stepSubstep()` immediately transfers each substep's events here, and
   * `takeCheckpoint()` / `restoreCheckpoint()` snapshot & restore this watermark
   * so unaccepted trials never corrupt previously accepted substep events.
   */
  private pendingContactEvents: ContactEvent[] = [];

  // Pre-allocated scratch buffers for zero-allocation state reads and joint math
  private readonly scratchVec = { x: 0, y: 0, z: 0 };
  private readonly scratchRot = { x: 0, y: 0, z: 0, w: 1 };
  private readonly scratchVecA: MutableVec3 = [0, 0, 0];
  private readonly scratchVecB: MutableVec3 = [0, 0, 0];
  private readonly scratchVecC: MutableVec3 = [0, 0, 0];
  private readonly scratchVecD: MutableVec3 = [0, 0, 0];
  private readonly scratchVecE: MutableVec3 = [0, 0, 0];
  private readonly scratchVecF: MutableVec3 = [0, 0, 0];
  private readonly scratchRotA: MutableQuat = [0, 0, 0, 1];
  private readonly scratchRotB: MutableQuat = [0, 0, 0, 1];

  constructor(config?: Partial<EngineConfig>) {
    this.config = validateAndMergeConfig(config);
    this.world = new RAPIER.World({
      x: this.config.gravity[0],
      y: this.config.gravity[1],
      z: this.config.gravity[2],
    });
    this.applyIntegrationConfig(this.world);
    this.expectedContactErp = this.world.integrationParameters.contact_erp;
    // autoDrain = true prevents unbounded WASM queue growth; stepSubstep() drains into pendingContactEvents
    this.eventQueue = new RAPIER.EventQueue(true);
    // Reusable SerializationPipeline eliminates per-restore WASM pipeline leaks in World.restoreSnapshot()
    this.serializationPipeline = new RAPIER.SerializationPipeline();
  }

  private applyIntegrationConfig(world: RAPIER.World): void {
    world.timestep = this.config.substepDt;
    world.numSolverIterations = this.config.numSolverIterations;
    world.numInternalPgsIterations = this.config.numInternalPgsIterations;
    world.maxCcdSubsteps = this.config.maxCcdSubsteps;
    if (this.config.lengthUnit !== undefined) {
      world.lengthUnit = this.config.lengthUnit;
    }
    if (this.config.normalizedAllowedLinearError !== undefined) {
      world.integrationParameters.normalizedAllowedLinearError =
        this.config.normalizedAllowedLinearError;
    }
    if (this.config.normalizedPredictionDistance !== undefined) {
      world.integrationParameters.normalizedPredictionDistance =
        this.config.normalizedPredictionDistance;
    }
    world.integrationParameters.contact_natural_frequency = DEFAULT_CONTACT_NATURAL_FREQUENCY;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('RapierPhysicsAdapter has been disposed');
    }
  }

  private assertValidId(id: string, label: string): void {
    if (typeof id !== 'string' || id.length === 0) {
      throw new RangeError(`Expected non-empty string for ${label}`);
    }
  }

  createBody(spec: RigidBodySpec): string {
    this.assertNotDisposed();
    this.assertValidId(spec.id, 'body.id');
    if (this.bodyRecords.has(spec.id)) {
      throw new Error(`Duplicate rigid-body id: "${spec.id}"`);
    }

    let desc: RAPIER.RigidBodyDesc;
    switch (spec.type) {
      case 'dynamic':
        desc = RAPIER.RigidBodyDesc.dynamic();
        break;
      case 'fixed':
        desc = RAPIER.RigidBodyDesc.fixed();
        break;
      case 'kinematic':
        desc = RAPIER.RigidBodyDesc.kinematicPositionBased();
        break;
      default: {
        const exhaustive: never = spec.type;
        throw new RangeError(`Unsupported rigid-body type: ${String(exhaustive)}`);
      }
    }

    if (spec.translation !== undefined) {
      const [tx, ty, tz] = assertVec3(spec.translation, `body(${spec.id}).translation`);
      desc.setTranslation(tx, ty, tz);
    }
    if (spec.rotation !== undefined) {
      const [rx, ry, rz, rw] = normalizeQuat(spec.rotation, `body(${spec.id}).rotation`);
      desc.setRotation({ x: rx, y: ry, z: rz, w: rw });
    }
    if (spec.linvel !== undefined) {
      const [vx, vy, vz] = assertVec3(spec.linvel, `body(${spec.id}).linvel`);
      desc.setLinvel(vx, vy, vz);
    }
    if (spec.angvel !== undefined) {
      const [wx, wy, wz] = assertVec3(spec.angvel, `body(${spec.id}).angvel`);
      desc.setAngvel({ x: wx, y: wy, z: wz });
    }
    if (spec.ccdEnabled !== undefined) {
      desc.setCcdEnabled(spec.ccdEnabled);
    }
    if (spec.canSleep !== undefined) {
      desc.setCanSleep(spec.canSleep);
    }
    if (spec.linearDamping !== undefined) {
      desc.setLinearDamping(assertNonNegative(spec.linearDamping, `body(${spec.id}).linearDamping`));
    }
    if (spec.angularDamping !== undefined) {
      desc.setAngularDamping(
        assertNonNegative(spec.angularDamping, `body(${spec.id}).angularDamping`),
      );
    }
    if (spec.gravityScale !== undefined) {
      desc.setGravityScale(assertFinite(spec.gravityScale, `body(${spec.id}).gravityScale`));
    }

    let hasExplicitMassProperties = false;
    if (spec.explicitMassProperties !== undefined) {
      const emp = spec.explicitMassProperties;
      const mass = assertPositive(emp.mass, `body(${spec.id}).explicitMassProperties.mass`);
      const [cx, cy, cz] = assertVec3(
        emp.centerOfMass,
        `body(${spec.id}).explicitMassProperties.centerOfMass`,
      );
      const [ix, iy, iz] = assertVec3(
        emp.principalAngularInertia,
        `body(${spec.id}).explicitMassProperties.principalAngularInertia`,
      );
      if (
        !Number.isFinite(ix) ||
        !Number.isFinite(iy) ||
        !Number.isFinite(iz) ||
        ix <= 0 ||
        iy <= 0 ||
        iz <= 0
      ) {
        throw new RangeError(
          `Expected strictly positive finite principalAngularInertia for body(${spec.id}), received [${ix}, ${iy}, ${iz}]`,
        );
      }
      const [fx, fy, fz, fw] = normalizeQuat(
        emp.angularInertiaLocalFrame,
        `body(${spec.id}).explicitMassProperties.angularInertiaLocalFrame`,
      );
      desc.setAdditionalMassProperties(
        mass,
        { x: cx, y: cy, z: cz },
        { x: ix, y: iy, z: iz },
        { x: fx, y: fy, z: fz, w: fw },
      );
      hasExplicitMassProperties = true;
    }

    const body = this.world.createRigidBody(desc);
    // Ensure explicit mass/COM/inertia are immediately readable before the first world.step() (H-03)
    if (hasExplicitMassProperties) {
      body.recomputeMassPropertiesFromColliders();
    }

    const record: BodyRecord = {
      id: spec.id,
      handle: body.handle,
      hasExplicitMassProperties,
      colliderIds: [],
    };
    this.bodyOrder.push(spec.id);
    this.bodyIdsCache = null;
    this.bodyRecords.set(spec.id, record);
    this.handleToBodyId.set(body.handle, spec.id);
    return spec.id;
  }

  removeBody(bodyId: string): void {
    this.assertNotDisposed();
    const record = this.bodyRecords.get(bodyId);
    if (!record) {
      throw new Error(`Unknown rigid-body id: "${bodyId}"`);
    }

    const body = this.world.getRigidBody(record.handle);
    if (!body || !body.isValid()) {
      throw new Error(`Rigid-body handle for "${bodyId}" is no longer valid`);
    }

    // Remove attached collider bookkeeping (Rapier removes attached colliders with the body)
    for (const cid of record.colliderIds) {
      const colRec = this.colliderRecords.get(cid);
      if (colRec) {
        this.handleToColliderId.delete(colRec.handle);
        this.colliderRecords.delete(cid);
      }
    }
    if (record.colliderIds.length > 0) {
      const removedSet = new Set(record.colliderIds);
      this.colliderOrder = this.colliderOrder.filter((id) => !removedSet.has(id));
      this.colliderIdsCache = null;
    }

    // Remove incident joint bookkeeping (Rapier removes attached joints with the body)
    const removedJoints: string[] = [];
    for (const jid of this.jointOrder) {
      const jRec = this.jointRecords.get(jid);
      if (jRec && (jRec.bodyA === bodyId || jRec.bodyB === bodyId)) {
        this.handleToJointId.delete(jRec.handle);
        this.jointRecords.delete(jid);
        removedJoints.push(jid);
      }
    }
    if (removedJoints.length > 0) {
      const removedSet = new Set(removedJoints);
      this.jointOrder = this.jointOrder.filter((id) => !removedSet.has(id));
      this.jointIdsCache = null;
    }

    this.world.removeRigidBody(body);
    this.handleToBodyId.delete(record.handle);
    this.bodyRecords.delete(bodyId);
    this.bodyOrder = this.bodyOrder.filter((id) => id !== bodyId);
    this.bodyIdsCache = null;
  }

  createCollider(spec: ColliderSpec): string {
    this.assertNotDisposed();
    this.assertValidId(spec.id, 'collider.id');
    if (this.colliderRecords.has(spec.id)) {
      throw new Error(`Duplicate collider id: "${spec.id}"`);
    }

    const bodyRecord = this.bodyRecords.get(spec.bodyId);
    if (!bodyRecord) {
      throw new Error(`Unknown parent bodyId "${spec.bodyId}" for collider "${spec.id}"`);
    }
    const parentBody = this.world.getRigidBody(bodyRecord.handle);
    if (!parentBody || !parentBody.isValid()) {
      throw new Error(`Parent body handle for "${spec.bodyId}" is invalid`);
    }

    const frictionMu = assertNonNegative(spec.frictionMu, `collider(${spec.id}).frictionMu`);
    const restitution = assertNonNegative(
      spec.restitution ?? this.config.defaultRestitution,
      `collider(${spec.id}).restitution`,
    );
    if (restitution > 1) {
      throw new RangeError(
        `Expected restitution in [0, 1] for collider(${spec.id}), received ${restitution}`,
      );
    }

    const localTranslation: [number, number, number] =
      spec.localTranslation !== undefined
        ? assertVec3(spec.localTranslation, `collider(${spec.id}).localTranslation`)
        : [0, 0, 0];
    let localRotation: [number, number, number, number] =
      spec.localRotation !== undefined
        ? normalizeQuat(spec.localRotation, `collider(${spec.id}).localRotation`)
        : [0, 0, 0, 1];

    let desc: RAPIER.ColliderDesc;
    switch (spec.shape.kind) {
      case 'box': {
        const [hx, hy, hz] = assertVec3(
          spec.shape.halfExtents,
          `collider(${spec.id}).shape.halfExtents`,
        );
        if (hx <= 0 || hy <= 0 || hz <= 0) {
          throw new RangeError(
            `Expected positive halfExtents for box collider(${spec.id}), received [${hx}, ${hy}, ${hz}]`,
          );
        }
        desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz);
        break;
      }
      case 'cylinderX': {
        const halfLength = assertPositive(
          spec.shape.halfLength,
          `collider(${spec.id}).shape.halfLength`,
        );
        const radius = assertPositive(spec.shape.radius, `collider(${spec.id}).shape.radius`);
        desc = RAPIER.ColliderDesc.cylinder(halfLength, radius);
        // Single authoritative +X <-> +Y axis conversion composed with localRotation (Design Spec 3.1)
        localRotation = normalizeQuat(
          quatMultiply(localRotation, CYLINDER_X_TO_Y_QUAT),
          `collider(${spec.id}).cylinderXComposedRotation`,
        );
        break;
      }
      case 'sphere': {
        const radius = assertPositive(spec.shape.radius, `collider(${spec.id}).shape.radius`);
        desc = RAPIER.ColliderDesc.ball(radius);
        break;
      }
      case 'trimesh': {
        assertFloat32ArrayFinite(
          spec.shape.vertices,
          `collider(${spec.id}).shape.vertices`,
          9,
          3,
        );
        if (!(spec.shape.indices instanceof Uint32Array)) {
          throw new TypeError(`Expected Uint32Array for collider(${spec.id}).shape.indices`);
        }
        if (spec.shape.indices.length < 3 || spec.shape.indices.length % 3 !== 0) {
          throw new RangeError(
            `Invalid trimesh indices length ${spec.shape.indices.length} for collider(${spec.id})`,
          );
        }
        const vertexCount = spec.shape.vertices.length / 3;
        for (let i = 0; i < spec.shape.indices.length; i++) {
          const idx = spec.shape.indices[i];
          if (idx === undefined || idx >= vertexCount) {
            throw new RangeError(
              `TriMesh index out of bounds at indices[${i}]=${String(idx)} (vertexCount=${vertexCount})`,
            );
          }
        }
        const flags = resolveTriMeshFlags(spec.trimeshFlags, this.config.enableFixInternalEdges);
        desc = RAPIER.ColliderDesc.trimesh(spec.shape.vertices, spec.shape.indices, flags);
        break;
      }
      case 'convexHull': {
        assertFloat32ArrayFinite(
          spec.shape.points,
          `collider(${spec.id}).shape.points`,
          12,
          3,
        );
        const maybeDesc = RAPIER.ColliderDesc.convexHull(spec.shape.points);
        if (!maybeDesc) {
          throw new Error(
            `Failed to compute non-degenerate convex hull for collider "${spec.id}"`,
          );
        }
        desc = maybeDesc;
        break;
      }
      default: {
        const exhaustive: never = spec.shape;
        throw new RangeError(`Unsupported collider shape: ${String(exhaustive)}`);
      }
    }

    desc.setTranslation(localTranslation[0], localTranslation[1], localTranslation[2]);
    desc.setRotation({
      x: localRotation[0],
      y: localRotation[1],
      z: localRotation[2],
      w: localRotation[3],
    });

    // Geometric-mean friction: sqrt(muA) * sqrt(muB) = sqrt(muA * muB) (Design Spec 6.3)
    desc.setFriction(Math.sqrt(frictionMu));
    desc.setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply);

    // Fixed restitution combine rule (Design Spec 6.3)
    desc.setRestitution(restitution);
    desc.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average);

    // Prevent mass/inertia double counting when explicitMassProperties is active (Design Spec 5 #6)
    if (bodyRecord.hasExplicitMassProperties) {
      desc.setDensity(0);
    } else if (spec.density !== undefined) {
      desc.setDensity(assertNonNegative(spec.density, `collider(${spec.id}).density`));
    }

    if (spec.isSensor !== undefined) {
      desc.setSensor(spec.isSensor);
    }
    const activeEvents = resolveActiveEvents(spec.activeEvents);
    if (activeEvents !== RAPIER.ActiveEvents.NONE) {
      desc.setActiveEvents(activeEvents);
    }
    if (spec.contactForceEventThreshold !== undefined) {
      desc.setContactForceEventThreshold(
        assertNonNegative(
          spec.contactForceEventThreshold,
          `collider(${spec.id}).contactForceEventThreshold`,
        ),
      );
    }
    if (spec.collisionGroups !== undefined) {
      desc.setCollisionGroups(
        assertNonNegativeInt(spec.collisionGroups, `collider(${spec.id}).collisionGroups`),
      );
    }
    if (spec.solverGroups !== undefined) {
      desc.setSolverGroups(
        assertNonNegativeInt(spec.solverGroups, `collider(${spec.id}).solverGroups`),
      );
    }

    const collider = this.world.createCollider(desc, parentBody);
    // Keep explicit mass properties immediately synchronized before any world.step() (H-03)
    if (bodyRecord.hasExplicitMassProperties) {
      parentBody.recomputeMassPropertiesFromColliders();
    }

    const colRecord: ColliderRecord = {
      id: spec.id,
      bodyId: spec.bodyId,
      handle: collider.handle,
    };
    this.colliderOrder.push(spec.id);
    this.colliderIdsCache = null;
    this.colliderRecords.set(spec.id, colRecord);
    this.handleToColliderId.set(collider.handle, spec.id);
    bodyRecord.colliderIds.push(spec.id);
    return spec.id;
  }

  createJoint(spec: JointSpec): string {
    this.assertNotDisposed();
    this.assertValidId(spec.id, 'joint.id');
    if (this.jointRecords.has(spec.id)) {
      throw new Error(`Duplicate joint id: "${spec.id}"`);
    }
    if (spec.bodyA === spec.bodyB) {
      throw new RangeError(`Joint "${spec.id}" cannot connect body "${spec.bodyA}" to itself`);
    }

    const bodyA = this.getRapierBodyInternal(spec.bodyA);
    const bodyB = this.getRapierBodyInternal(spec.bodyB);

    const anchorA = assertVec3(spec.anchorA, `joint(${spec.id}).anchorA`);
    const anchorB = assertVec3(spec.anchorB, `joint(${spec.id}).anchorB`);

    let jointData: RAPIER.JointData;
    let axisA: [number, number, number] = [1, 0, 0];
    let axisB: [number, number, number] = [1, 0, 0];
    let refA: [number, number, number] = [0, 1, 0];
    let refB: [number, number, number] = [0, 1, 0];
    let defaultContactsEnabled = true;

    switch (spec.kind) {
      case 'revolute': {
        axisA = normalizeAxis(spec.axisA, `joint(${spec.id}).axisA`);
        axisB =
          spec.axisB !== undefined
            ? normalizeAxis(spec.axisB, `joint(${spec.id}).axisB`)
            : ([...axisA] as [number, number, number]);

        jointData = RAPIER.JointData.revoluteWithAxes(
          { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
          { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
          { x: axisA[0], y: axisA[1], z: axisA[2] },
          { x: axisB[0], y: axisB[1], z: axisB[2] },
        );

        if (spec.limits !== undefined && spec.limits !== null) {
          const min = assertFinite(spec.limits[0], `joint(${spec.id}).limits[0]`);
          const max = assertFinite(spec.limits[1], `joint(${spec.id}).limits[1]`);
          if (min > max) {
            throw new RangeError(`Joint "${spec.id}" limits min (${min}) > max (${max})`);
          }
          jointData.limitsEnabled = true;
          jointData.limits = [min, max];
        }

        // Compute deterministic reference perpendicular vectors so initial relative angle = 0
        refA = computePerpendicularUnit(axisA);
        const qA = bodyA.rotation(this.scratchRot);
        const wRef0: MutableVec3 = [0, 0, 0];
        rotateVecByQuatInto(qA.x, qA.y, qA.z, qA.w, refA[0], refA[1], refA[2], wRef0);

        const qB = bodyB.rotation(this.scratchRot);
        const wAxisB0: MutableVec3 = [0, 0, 0];
        rotateVecByQuatInto(qB.x, qB.y, qB.z, qB.w, axisB[0], axisB[1], axisB[2], wAxisB0);

        // Project wRef0 perpendicular to wAxisB0, then rotate into bodyB local frame
        const proj = wRef0[0] * wAxisB0[0] + wRef0[1] * wAxisB0[1] + wRef0[2] * wAxisB0[2];
        const px = wRef0[0] - proj * wAxisB0[0];
        const py = wRef0[1] - proj * wAxisB0[1];
        const pz = wRef0[2] - proj * wAxisB0[2];
        const pLen = norm3(px, py, pz);
        if (pLen > NORM_EPSILON) {
          const localRefB: MutableVec3 = [0, 0, 0];
          rotateVecByQuatInto(-qB.x, -qB.y, -qB.z, qB.w, px / pLen, py / pLen, pz / pLen, localRefB);
          refB = [localRefB[0], localRefB[1], localRefB[2]];
        } else {
          refB = computePerpendicularUnit(axisB);
        }
        break;
      }
      case 'prismatic': {
        axisA = normalizeAxis(spec.axis, `joint(${spec.id}).axis`);
        axisB = [...axisA] as [number, number, number];
        jointData = RAPIER.JointData.prismatic(
          { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
          { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
          { x: axisA[0], y: axisA[1], z: axisA[2] },
        );
        if (spec.limits !== undefined && spec.limits !== null) {
          const min = assertFinite(spec.limits[0], `joint(${spec.id}).limits[0]`);
          const max = assertFinite(spec.limits[1], `joint(${spec.id}).limits[1]`);
          if (min > max) {
            throw new RangeError(`Joint "${spec.id}" limits min (${min}) > max (${max})`);
          }
          jointData.limitsEnabled = true;
          jointData.limits = [min, max];
        }
        break;
      }
      case 'fixed': {
        const frameA =
          spec.frameA !== undefined
            ? normalizeQuat(spec.frameA, `joint(${spec.id}).frameA`)
            : ([0, 0, 0, 1] as [number, number, number, number]);
        const frameB =
          spec.frameB !== undefined
            ? normalizeQuat(spec.frameB, `joint(${spec.id}).frameB`)
            : ([0, 0, 0, 1] as [number, number, number, number]);
        jointData = RAPIER.JointData.fixed(
          { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
          { x: frameA[0], y: frameA[1], z: frameA[2], w: frameA[3] },
          { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
          { x: frameB[0], y: frameB[1], z: frameB[2], w: frameB[3] },
        );
        defaultContactsEnabled = false;
        break;
      }
      default: {
        const exhaustive: never = spec;
        throw new RangeError(`Unsupported joint kind: ${String(exhaustive)}`);
      }
    }

    const joint = this.world.createImpulseJoint(jointData, bodyA, bodyB, true);
    joint.setContactsEnabled(spec.contactsEnabled ?? defaultContactsEnabled);

    const record: JointRecord = {
      id: spec.id,
      kind: spec.kind,
      bodyA: spec.bodyA,
      bodyB: spec.bodyB,
      handle: joint.handle,
      anchorA,
      anchorB,
      axisA,
      axisB,
      refA,
      refB,
    };
    this.jointOrder.push(spec.id);
    this.jointIdsCache = null;
    this.jointRecords.set(spec.id, record);
    this.handleToJointId.set(joint.handle, spec.id);
    return spec.id;
  }

  getBodyState(bodyId: string, out?: BodyState): BodyState {
    this.assertNotDisposed();
    const body = this.getRapierBodyInternal(bodyId);
    const dst = out ?? createEmptyBodyState();

    const sv = this.scratchVec;
    const sr = this.scratchRot;

    body.translation(sv);
    dst.translation[0] = normZero(sv.x);
    dst.translation[1] = normZero(sv.y);
    dst.translation[2] = normZero(sv.z);

    body.rotation(sr);
    dst.rotation[0] = normZero(sr.x);
    dst.rotation[1] = normZero(sr.y);
    dst.rotation[2] = normZero(sr.z);
    dst.rotation[3] = normZero(sr.w);

    body.linvel(sv);
    dst.linvel[0] = normZero(sv.x);
    dst.linvel[1] = normZero(sv.y);
    dst.linvel[2] = normZero(sv.z);

    body.angvel(sv);
    dst.angvel[0] = normZero(sv.x);
    dst.angvel[1] = normZero(sv.y);
    dst.angvel[2] = normZero(sv.z);

    body.worldCom(sv);
    dst.worldCom[0] = normZero(sv.x);
    dst.worldCom[1] = normZero(sv.y);
    dst.worldCom[2] = normZero(sv.z);

    body.localCom(sv);
    dst.localCom[0] = normZero(sv.x);
    dst.localCom[1] = normZero(sv.y);
    dst.localCom[2] = normZero(sv.z);

    dst.mass = normZero(body.mass());

    body.principalInertia(sv);
    dst.principalInertia[0] = normZero(sv.x);
    dst.principalInertia[1] = normZero(sv.y);
    dst.principalInertia[2] = normZero(sv.z);

    body.principalInertiaLocalFrame(sr);
    dst.inertiaFrame[0] = normZero(sr.x);
    dst.inertiaFrame[1] = normZero(sr.y);
    dst.inertiaFrame[2] = normZero(sr.z);
    dst.inertiaFrame[3] = normZero(sr.w);

    dst.isSleeping = body.isSleeping();
    return dst;
  }

  getJointState(jointId: string, out?: JointState): JointState {
    this.assertNotDisposed();
    const record = this.jointRecords.get(jointId);
    if (!record) {
      throw new Error(`Unknown joint id: "${jointId}"`);
    }
    const bodyA = this.getRapierBodyInternal(record.bodyA);
    const bodyB = this.getRapierBodyInternal(record.bodyB);
    const dst = out ?? createEmptyJointState();

    const sv = this.scratchVec;
    const sr = this.scratchRot;

    // Read bodyA pose
    bodyA.translation(sv);
    const posAx = sv.x;
    const posAy = sv.y;
    const posAz = sv.z;
    bodyA.rotation(sr);
    this.scratchRotA[0] = sr.x;
    this.scratchRotA[1] = sr.y;
    this.scratchRotA[2] = sr.z;
    this.scratchRotA[3] = sr.w;

    // Read bodyB pose
    bodyB.translation(sv);
    const posBx = sv.x;
    const posBy = sv.y;
    const posBz = sv.z;
    bodyB.rotation(sr);
    this.scratchRotB[0] = sr.x;
    this.scratchRotB[1] = sr.y;
    this.scratchRotB[2] = sr.z;
    this.scratchRotB[3] = sr.w;

    // World anchors
    rotateVecByQuatInto(
      this.scratchRotA[0],
      this.scratchRotA[1],
      this.scratchRotA[2],
      this.scratchRotA[3],
      record.anchorA[0],
      record.anchorA[1],
      record.anchorA[2],
      this.scratchVecA,
    );
    dst.worldAnchorA[0] = normZero(posAx + this.scratchVecA[0]);
    dst.worldAnchorA[1] = normZero(posAy + this.scratchVecA[1]);
    dst.worldAnchorA[2] = normZero(posAz + this.scratchVecA[2]);

    rotateVecByQuatInto(
      this.scratchRotB[0],
      this.scratchRotB[1],
      this.scratchRotB[2],
      this.scratchRotB[3],
      record.anchorB[0],
      record.anchorB[1],
      record.anchorB[2],
      this.scratchVecB,
    );
    dst.worldAnchorB[0] = normZero(posBx + this.scratchVecB[0]);
    dst.worldAnchorB[1] = normZero(posBy + this.scratchVecB[1]);
    dst.worldAnchorB[2] = normZero(posBz + this.scratchVecB[2]);

    // World axis (derived from bodyA)
    rotateVecByQuatInto(
      this.scratchRotA[0],
      this.scratchRotA[1],
      this.scratchRotA[2],
      this.scratchRotA[3],
      record.axisA[0],
      record.axisA[1],
      record.axisA[2],
      dst.worldAxis,
    );
    const axisLen = norm3(dst.worldAxis[0], dst.worldAxis[1], dst.worldAxis[2]);
    if (axisLen > NORM_EPSILON) {
      const inv = 1 / axisLen;
      dst.worldAxis[0] = normZero(dst.worldAxis[0] * inv);
      dst.worldAxis[1] = normZero(dst.worldAxis[1] * inv);
      dst.worldAxis[2] = normZero(dst.worldAxis[2] * inv);
    }

    const dx = dst.worldAnchorB[0] - dst.worldAnchorA[0];
    const dy = dst.worldAnchorB[1] - dst.worldAnchorA[1];
    const dz = dst.worldAnchorB[2] - dst.worldAnchorA[2];

    dst.id = record.id;
    dst.kind = record.kind;

    if (record.kind === 'revolute') {
      // Relative angle via projected reference vectors
      rotateVecByQuatInto(
        this.scratchRotA[0],
        this.scratchRotA[1],
        this.scratchRotA[2],
        this.scratchRotA[3],
        record.refA[0],
        record.refA[1],
        record.refA[2],
        this.scratchVecC,
      );
      rotateVecByQuatInto(
        this.scratchRotB[0],
        this.scratchRotB[1],
        this.scratchRotB[2],
        this.scratchRotB[3],
        record.refB[0],
        record.refB[1],
        record.refB[2],
        this.scratchVecD,
      );
      const ax = dst.worldAxis[0];
      const ay = dst.worldAxis[1];
      const az = dst.worldAxis[2];
      const dotB =
        this.scratchVecD[0] * ax + this.scratchVecD[1] * ay + this.scratchVecD[2] * az;
      const bpx = this.scratchVecD[0] - dotB * ax;
      const bpy = this.scratchVecD[1] - dotB * ay;
      const bpz = this.scratchVecD[2] - dotB * az;

      const cosTheta =
        this.scratchVecC[0] * bpx + this.scratchVecC[1] * bpy + this.scratchVecC[2] * bpz;
      // cross(wRefA, wRefB_perp) . wAxis
      const cx = this.scratchVecC[1] * bpz - this.scratchVecC[2] * bpy;
      const cy = this.scratchVecC[2] * bpx - this.scratchVecC[0] * bpz;
      const cz = this.scratchVecC[0] * bpy - this.scratchVecC[1] * bpx;
      const sinTheta = cx * ax + cy * ay + cz * az;

      dst.position = normZero(Math.atan2(sinTheta, cosTheta));

      bodyA.angvel(sv);
      const wAx = sv.x;
      const wAy = sv.y;
      const wAz = sv.z;
      bodyB.angvel(sv);
      dst.velocity = normZero((sv.x - wAx) * ax + (sv.y - wAy) * ay + (sv.z - wAz) * az);
      dst.anchorError = normZero(norm3(dx, dy, dz));
    } else if (record.kind === 'prismatic') {
      const ax = dst.worldAxis[0];
      const ay = dst.worldAxis[1];
      const az = dst.worldAxis[2];
      const pos = dx * ax + dy * ay + dz * az;
      dst.position = normZero(pos);

      // Lateral error perpendicular to axis
      const lx = dx - pos * ax;
      const ly = dy - pos * ay;
      const lz = dz - pos * az;
      dst.anchorError = normZero(norm3(lx, ly, lz));

      // Anchor linear velocities: v_anchor = linvel + angvel x (worldAnchor - worldCom)
      bodyA.linvel(sv);
      this.scratchVecC[0] = sv.x;
      this.scratchVecC[1] = sv.y;
      this.scratchVecC[2] = sv.z;
      bodyA.angvel(sv);
      this.scratchVecD[0] = sv.x;
      this.scratchVecD[1] = sv.y;
      this.scratchVecD[2] = sv.z;
      bodyA.worldCom(sv);
      const rAx = dst.worldAnchorA[0] - sv.x;
      const rAy = dst.worldAnchorA[1] - sv.y;
      const rAz = dst.worldAnchorA[2] - sv.z;
      const vAx = this.scratchVecC[0] + (this.scratchVecD[1] * rAz - this.scratchVecD[2] * rAy);
      const vAy = this.scratchVecC[1] + (this.scratchVecD[2] * rAx - this.scratchVecD[0] * rAz);
      const vAz = this.scratchVecC[2] + (this.scratchVecD[0] * rAy - this.scratchVecD[1] * rAx);

      bodyB.linvel(sv);
      this.scratchVecE[0] = sv.x;
      this.scratchVecE[1] = sv.y;
      this.scratchVecE[2] = sv.z;
      bodyB.angvel(sv);
      this.scratchVecF[0] = sv.x;
      this.scratchVecF[1] = sv.y;
      this.scratchVecF[2] = sv.z;
      bodyB.worldCom(sv);
      const rBx = dst.worldAnchorB[0] - sv.x;
      const rBy = dst.worldAnchorB[1] - sv.y;
      const rBz = dst.worldAnchorB[2] - sv.z;
      const vBx = this.scratchVecE[0] + (this.scratchVecF[1] * rBz - this.scratchVecF[2] * rBy);
      const vBy = this.scratchVecE[1] + (this.scratchVecF[2] * rBx - this.scratchVecF[0] * rBz);
      const vBz = this.scratchVecE[2] + (this.scratchVecF[0] * rBy - this.scratchVecF[1] * rBx);

      dst.velocity = normZero((vBx - vAx) * ax + (vBy - vAy) * ay + (vBz - vAz) * az);
    } else {
      dst.position = 0;
      dst.velocity = 0;
      dst.anchorError = normZero(norm3(dx, dy, dz));
    }

    return dst;
  }

  getBodyIds(): readonly string[] {
    this.assertNotDisposed();
    if (this.bodyIdsCache === null) {
      this.bodyIdsCache = Object.freeze([...this.bodyOrder]);
    }
    return this.bodyIdsCache;
  }

  getColliderIds(): readonly string[] {
    this.assertNotDisposed();
    if (this.colliderIdsCache === null) {
      this.colliderIdsCache = Object.freeze([...this.colliderOrder]);
    }
    return this.colliderIdsCache;
  }

  getJointIds(): readonly string[] {
    this.assertNotDisposed();
    if (this.jointIdsCache === null) {
      this.jointIdsCache = Object.freeze([...this.jointOrder]);
    }
    return this.jointIdsCache;
  }

  private resolveTorquePair(request: TorquePairRequest): {
    bodyAId: string;
    bodyBId: string;
    tx: number;
    ty: number;
    tz: number;
  } {
    const torque = assertFinite(request.torque, 'torquePair.torque');

    let bodyAId: string;
    let bodyBId: string;
    let ax: number;
    let ay: number;
    let az: number;

    if ('jointId' in request) {
      const record = this.jointRecords.get(request.jointId);
      if (!record) {
        throw new Error(`Unknown joint id: "${request.jointId}"`);
      }
      bodyAId = record.bodyA;
      bodyBId = record.bodyB;
      const bodyA = this.getRapierBodyInternal(bodyAId);
      // Validate bodyB exists too
      this.getRapierBodyInternal(bodyBId);
      const qA = bodyA.rotation(this.scratchRot);
      rotateVecByQuatInto(
        qA.x,
        qA.y,
        qA.z,
        qA.w,
        record.axisA[0],
        record.axisA[1],
        record.axisA[2],
        this.scratchVecA,
      );
      const len = norm3(this.scratchVecA[0], this.scratchVecA[1], this.scratchVecA[2]);
      if (len <= NORM_EPSILON) {
        throw new RangeError(`Degenerate world axis for joint "${request.jointId}"`);
      }
      const inv = 1 / len;
      ax = this.scratchVecA[0] * inv;
      ay = this.scratchVecA[1] * inv;
      az = this.scratchVecA[2] * inv;
    } else {
      bodyAId = request.bodyA;
      bodyBId = request.bodyB;
      // Validate both bodies exist
      this.getRapierBodyInternal(bodyAId);
      this.getRapierBodyInternal(bodyBId);
      const [ux, uy, uz] = normalizeAxis(request.worldAxis, 'torquePair.worldAxis');
      ax = ux;
      ay = uy;
      az = uz;
    }

    return {
      bodyAId,
      bodyBId,
      tx: normZero(torque * ax),
      ty: normZero(torque * ay),
      tz: normZero(torque * az),
    };
  }

  applyEqualOppositeTorquePair(request: TorquePairRequest): void {
    this.assertNotDisposed();
    const { bodyAId, bodyBId, tx, ty, tz } = this.resolveTorquePair(request);
    if (tx === 0 && ty === 0 && tz === 0) {
      return;
    }

    const bodyA = this.getRapierBodyInternal(bodyAId);
    const bodyB = this.getRapierBodyInternal(bodyBId);

    // Drive torque +tau on bodyB, equal and opposite reaction -tau on bodyA (Design Spec 3.2, 6.2.3)
    if (bodyA.isDynamic()) {
      bodyA.addTorque({ x: normZero(-tx), y: normZero(-ty), z: normZero(-tz) }, true);
    }
    if (bodyB.isDynamic()) {
      bodyB.addTorque({ x: normZero(tx), y: normZero(ty), z: normZero(tz) }, true);
    }
  }

  applyEqualOppositeTorquePairs(requests: readonly TorquePairRequest[]): void {
    this.assertNotDisposed();
    if (requests.length === 0) {
      return;
    }

    // Evaluate all requests against the same start-of-step state and aggregate per body (Spec 6.2.3)
    const totals = new Map<string, [number, number, number]>();
    const addAccum = (bodyId: string, dx: number, dy: number, dz: number): void => {
      let acc = totals.get(bodyId);
      if (!acc) {
        acc = [0, 0, 0];
        totals.set(bodyId, acc);
      }
      acc[0] = normZero(acc[0] + dx);
      acc[1] = normZero(acc[1] + dy);
      acc[2] = normZero(acc[2] + dz);
    };

    for (let i = 0; i < requests.length; i++) {
      const req = requests[i];
      if (!req) continue;
      const { bodyAId, bodyBId, tx, ty, tz } = this.resolveTorquePair(req);
      if (tx === 0 && ty === 0 && tz === 0) continue;
      addAccum(bodyAId, normZero(-tx), normZero(-ty), normZero(-tz));
      addAccum(bodyBId, normZero(tx), normZero(ty), normZero(tz));
    }

    // Apply aggregated torques in deterministic body insertion order
    for (let i = 0; i < this.bodyOrder.length; i++) {
      const bodyId = this.bodyOrder[i];
      if (bodyId === undefined) continue;
      const acc = totals.get(bodyId);
      if (!acc) continue;
      if (acc[0] === 0 && acc[1] === 0 && acc[2] === 0) continue;
      const body = this.getRapierBodyInternal(bodyId);
      if (body.isDynamic()) {
        body.addTorque({ x: normZero(acc[0]), y: normZero(acc[1]), z: normZero(acc[2]) }, true);
      }
    }
  }

  addForceAtPoint(bodyId: string, force: Vec3, worldPoint: Vec3): void {
    this.assertNotDisposed();
    const body = this.getRapierBodyInternal(bodyId);
    const [fx, fy, fz] = assertVec3(force, `addForceAtPoint(${bodyId}).force`);
    const [px, py, pz] = assertVec3(worldPoint, `addForceAtPoint(${bodyId}).worldPoint`);
    if (body.isDynamic()) {
      body.addForceAtPoint({ x: fx, y: fy, z: fz }, { x: px, y: py, z: pz }, true);
    }
  }

  addForce(bodyId: string, force: Vec3): void {
    this.assertNotDisposed();
    const body = this.getRapierBodyInternal(bodyId);
    const [fx, fy, fz] = assertVec3(force, `addForce(${bodyId}).force`);
    if (body.isDynamic()) {
      body.addForce({ x: fx, y: fy, z: fz }, true);
    }
  }

  addTorque(bodyId: string, torque: Vec3): void {
    this.assertNotDisposed();
    const body = this.getRapierBodyInternal(bodyId);
    const [tx, ty, tz] = assertVec3(torque, `addTorque(${bodyId}).torque`);
    if (body.isDynamic()) {
      body.addTorque({ x: tx, y: ty, z: tz }, true);
    }
  }

  setPassiveBrake(jointId: string, maxTorque: number, dampingFactor: number): void {
    this.assertNotDisposed();
    const validMaxTorque = assertNonNegative(maxTorque, `setPassiveBrake(${jointId}).maxTorque`);
    const validDamping = assertNonNegative(
      dampingFactor,
      `setPassiveBrake(${jointId}).dampingFactor`,
    );
    const { unitJoint, record } = this.getUnitImpulseJointInternal(jointId);
    unitJoint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    unitJoint.configureMotorVelocity(0, validDamping);
    unitJoint.setMotorMaxForce(validMaxTorque);
    this.wakeJointDynamicBodies(record);
  }

  clearPassiveBrake(jointId: string): void {
    this.assertNotDisposed();
    const { unitJoint, record } = this.getUnitImpulseJointInternal(jointId);
    unitJoint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    unitJoint.configureMotorVelocity(0, 0);
    unitJoint.setMotorMaxForce(0);
    this.wakeJointDynamicBodies(record);
  }

  private wakeJointDynamicBodies(record: JointRecord): void {
    const bodyA = this.getRapierBodyInternal(record.bodyA);
    const bodyB = this.getRapierBodyInternal(record.bodyB);
    if (bodyA.isDynamic()) bodyA.wakeUp();
    if (bodyB.isDynamic()) bodyB.wakeUp();
  }

  clearForcesAndTorques(): void {
    this.assertNotDisposed();
    for (let i = 0; i < this.bodyOrder.length; i++) {
      const id = this.bodyOrder[i];
      if (id === undefined) continue;
      const body = this.getRapierBodyInternal(id);
      if (body.isDynamic()) {
        body.resetForces(false);
        body.resetTorques(false);
      }
    }
  }

  stepSubstep(): void {
    this.assertNotDisposed();
    this.world.step(this.eventQueue);
    this.substepCount += 1;
    this.collectSubstepEventsFromQueue();
  }

  stepOuterTick(): void {
    this.assertNotDisposed();
    for (let i = 0; i < this.config.internalSubsteps; i++) {
      this.stepSubstep();
    }
  }

  private collectSubstepEventsFromQueue(): void {
    this.eventQueue.drainCollisionEvents((handle1, handle2, started) => {
      let colliderA = this.handleToColliderId.get(handle1) ?? null;
      let colliderB = this.handleToColliderId.get(handle2) ?? null;
      let bodyA = colliderA !== null ? (this.colliderRecords.get(colliderA)?.bodyId ?? null) : null;
      let bodyB = colliderB !== null ? (this.colliderRecords.get(colliderB)?.bodyId ?? null) : null;

      // Canonicalize symmetric collision pair ordering (colliderA <= colliderB)
      if (compareLex(colliderA ?? '', colliderB ?? '') > 0) {
        const tmpCol = colliderA;
        colliderA = colliderB;
        colliderB = tmpCol;
        const tmpBody = bodyA;
        bodyA = bodyB;
        bodyB = tmpBody;
      }

      this.pendingContactEvents.push(
        Object.freeze({
          kind: 'collision' as const,
          colliderA,
          colliderB,
          bodyA,
          bodyB,
          started,
        }),
      );
    });

    this.eventQueue.drainContactForceEvents((ev) => {
      const handle1 = ev.collider1();
      const handle2 = ev.collider2();
      const colliderA = this.handleToColliderId.get(handle1) ?? null;
      const colliderB = this.handleToColliderId.get(handle2) ?? null;
      const bodyA = colliderA !== null ? (this.colliderRecords.get(colliderA)?.bodyId ?? null) : null;
      const bodyB = colliderB !== null ? (this.colliderRecords.get(colliderB)?.bodyId ?? null) : null;

      const tf = ev.totalForce(this.scratchVec);
      const totalForce: Vec3 = Object.freeze([
        assertFinite(tf.x, 'contactForce.totalForce.x'),
        assertFinite(tf.y, 'contactForce.totalForce.y'),
        assertFinite(tf.z, 'contactForce.totalForce.z'),
      ] as const);
      const totalForceMagnitude = assertFinite(
        ev.totalForceMagnitude(),
        'contactForce.totalForceMagnitude',
      );
      const mfd = ev.maxForceDirection(this.scratchVec);
      const maxForceDirection: Vec3 = Object.freeze([
        assertFinite(mfd.x, 'contactForce.maxForceDirection.x'),
        assertFinite(mfd.y, 'contactForce.maxForceDirection.y'),
        assertFinite(mfd.z, 'contactForce.maxForceDirection.z'),
      ] as const);
      const maxForceMagnitude = assertFinite(
        ev.maxForceMagnitude(),
        'contactForce.maxForceMagnitude',
      );

      this.pendingContactEvents.push(
        Object.freeze({
          kind: 'contactForce' as const,
          colliderA,
          colliderB,
          bodyA,
          bodyB,
          totalForce,
          totalForceMagnitude,
          maxForceDirection,
          maxForceMagnitude,
        }),
      );
    });
  }

  drainContactEvents(): ContactEvent[] {
    this.assertNotDisposed();
    if (this.pendingContactEvents.length === 0) {
      return [];
    }
    const events = this.pendingContactEvents;
    this.pendingContactEvents = [];
    events.sort(compareContactEvents);
    return events;
  }

  takeCheckpoint(): PhysicsCheckpoint {
    this.assertNotDisposed();
    const worldBytes = this.world.takeSnapshot();

    const metadata: RapierCheckpointMetadata = Object.freeze({
      bodyOrder: Object.freeze([...this.bodyOrder]),
      bodyRecords: Object.freeze(
        this.bodyOrder.map((id) => {
          const r = this.bodyRecords.get(id)!;
          return Object.freeze({
            id: r.id,
            handle: r.handle,
            hasExplicitMassProperties: r.hasExplicitMassProperties,
            colliderIds: Object.freeze([...r.colliderIds]),
          });
        }),
      ),
      colliderOrder: Object.freeze([...this.colliderOrder]),
      colliderRecords: Object.freeze(
        this.colliderOrder.map((id) => {
          const r = this.colliderRecords.get(id)!;
          return Object.freeze({
            id: r.id,
            bodyId: r.bodyId,
            handle: r.handle,
          });
        }),
      ),
      jointOrder: Object.freeze([...this.jointOrder]),
      jointRecords: Object.freeze(
        this.jointOrder.map((id) => {
          const r = this.jointRecords.get(id)!;
          return Object.freeze({
            id: r.id,
            kind: r.kind,
            bodyA: r.bodyA,
            bodyB: r.bodyB,
            handle: r.handle,
            anchorA: Object.freeze([r.anchorA[0], r.anchorA[1], r.anchorA[2]] as const),
            anchorB: Object.freeze([r.anchorB[0], r.anchorB[1], r.anchorB[2]] as const),
            axisA: Object.freeze([r.axisA[0], r.axisA[1], r.axisA[2]] as const),
            axisB: Object.freeze([r.axisB[0], r.axisB[1], r.axisB[2]] as const),
            refA: Object.freeze([r.refA[0], r.refA[1], r.refA[2]] as const),
            refB: Object.freeze([r.refB[0], r.refB[1], r.refB[2]] as const),
          });
        }),
      ),
      pendingContactEvents: Object.freeze([...this.pendingContactEvents]),
    });

    return Object.freeze({
      engineName: ENGINE_NAME,
      worldBytes,
      substepCount: this.substepCount,
      metadata,
    });
  }

  restoreCheckpoint(checkpoint: PhysicsCheckpoint): void {
    this.assertNotDisposed();
    if (checkpoint.engineName !== ENGINE_NAME) {
      throw new Error(
        `Checkpoint engine mismatch: expected "${ENGINE_NAME}", got "${checkpoint.engineName}"`,
      );
    }
    const meta = checkpoint.metadata as RapierCheckpointMetadata | null;
    if (
      !meta ||
      !Array.isArray(meta.bodyOrder) ||
      !Array.isArray(meta.bodyRecords) ||
      !Array.isArray(meta.colliderOrder) ||
      !Array.isArray(meta.colliderRecords) ||
      !Array.isArray(meta.jointOrder) ||
      !Array.isArray(meta.jointRecords) ||
      !Array.isArray(meta.pendingContactEvents)
    ) {
      throw new Error('Invalid Rapier checkpoint metadata');
    }

    // Use the single reusable SerializationPipeline and free RawDeserializedWorld shell
    // after World.fromRaw() moves out all inner sets (eliminates WASM leaks in World.restoreSnapshot)
    const raw = this.serializationPipeline.raw.deserializeAll(checkpoint.worldBytes);
    if (!raw) {
      throw new Error('Failed to deserialize Rapier world from checkpoint bytes');
    }
    let restoredWorld: RAPIER.World | null = null;
    try {
      restoredWorld = RAPIER.World.fromRaw(raw);
    } finally {
      raw.free();
    }
    if (!restoredWorld) {
      throw new Error('Failed to construct Rapier World from deserialized checkpoint');
    }

    // Atomic / exception-safe validation: build all maps and verify counts & integration params
    // against restoredWorld BEFORE freeing or mutating this.world
    try {
      const ip = restoredWorld.integrationParameters;
      const expectedLengthUnit = this.config.lengthUnit ?? 1.0;
      const expectedAllowedError = this.config.normalizedAllowedLinearError ?? 0.001;
      const expectedPredictionDistance = this.config.normalizedPredictionDistance ?? 0.02;
      if (
        Math.abs(ip.dt - this.config.substepDt) > 1e-6 ||
        ip.numSolverIterations !== this.config.numSolverIterations ||
        ip.numInternalPgsIterations !== this.config.numInternalPgsIterations ||
        ip.maxCcdSubsteps !== this.config.maxCcdSubsteps ||
        Math.abs(ip.lengthUnit - expectedLengthUnit) > 1e-6 ||
        Math.abs(ip.normalizedAllowedLinearError - expectedAllowedError) > 1e-6 ||
        Math.abs(ip.normalizedPredictionDistance - expectedPredictionDistance) > 1e-6 ||
        Math.abs(ip.contact_erp - this.expectedContactErp) > 1e-6
      ) {
        throw new Error(
          `Checkpoint IntegrationParameters mismatch: dt=${ip.dt}, solverIters=${ip.numSolverIterations}, pgsIters=${ip.numInternalPgsIterations}, maxCcd=${ip.maxCcdSubsteps}, lengthUnit=${ip.lengthUnit}, allowedError=${ip.normalizedAllowedLinearError}, prediction=${ip.normalizedPredictionDistance}, contactErp=${ip.contact_erp}`,
        );
      }
      // Re-apply config (including write-only contact_natural_frequency) to ensure exact parity
      this.applyIntegrationConfig(restoredWorld);

      if (restoredWorld.bodies.len() !== meta.bodyRecords.length) {
        throw new Error(
          `Checkpoint body count mismatch: world=${restoredWorld.bodies.len()}, metadata=${meta.bodyRecords.length}`,
        );
      }
      if (restoredWorld.colliders.len() !== meta.colliderRecords.length) {
        throw new Error(
          `Checkpoint collider count mismatch: world=${restoredWorld.colliders.len()}, metadata=${meta.colliderRecords.length}`,
        );
      }
      if (restoredWorld.impulseJoints.len() !== meta.jointRecords.length) {
        throw new Error(
          `Checkpoint joint count mismatch: world=${restoredWorld.impulseJoints.len()}, metadata=${meta.jointRecords.length}`,
        );
      }

      const nextBodyOrder = [...meta.bodyOrder];
      const nextBodyRecords = new Map<string, BodyRecord>();
      const nextHandleToBodyId = new Map<number, string>();
      for (const r of meta.bodyRecords) {
        const liveBody = restoredWorld.getRigidBody(r.handle);
        if (!liveBody || !liveBody.isValid()) {
          throw new Error(
            `Restored rigid-body handle ${r.handle} for "${r.id}" is invalid after checkpoint restore`,
          );
        }
        nextBodyRecords.set(r.id, {
          id: r.id,
          handle: liveBody.handle,
          hasExplicitMassProperties: r.hasExplicitMassProperties,
          colliderIds: [...r.colliderIds],
        });
        nextHandleToBodyId.set(liveBody.handle, r.id);
      }

      const nextColliderOrder = [...meta.colliderOrder];
      const nextColliderRecords = new Map<string, ColliderRecord>();
      const nextHandleToColliderId = new Map<number, string>();
      for (const r of meta.colliderRecords) {
        const liveCollider = restoredWorld.getCollider(r.handle);
        if (!liveCollider || !liveCollider.isValid()) {
          throw new Error(
            `Restored collider handle ${r.handle} for "${r.id}" is invalid after checkpoint restore`,
          );
        }
        nextColliderRecords.set(r.id, {
          id: r.id,
          bodyId: r.bodyId,
          handle: liveCollider.handle,
        });
        nextHandleToColliderId.set(liveCollider.handle, r.id);
      }

      const nextJointOrder = [...meta.jointOrder];
      const nextJointRecords = new Map<string, JointRecord>();
      const nextHandleToJointId = new Map<number, string>();
      for (const r of meta.jointRecords) {
        const liveJoint = restoredWorld.getImpulseJoint(r.handle);
        if (!liveJoint || !liveJoint.isValid()) {
          throw new Error(
            `Restored joint handle ${r.handle} for "${r.id}" is invalid after checkpoint restore`,
          );
        }
        nextJointRecords.set(r.id, {
          id: r.id,
          kind: r.kind,
          bodyA: r.bodyA,
          bodyB: r.bodyB,
          handle: liveJoint.handle,
          anchorA: [r.anchorA[0], r.anchorA[1], r.anchorA[2]],
          anchorB: [r.anchorB[0], r.anchorB[1], r.anchorB[2]],
          axisA: [r.axisA[0], r.axisA[1], r.axisA[2]],
          axisB: [r.axisB[0], r.axisB[1], r.axisB[2]],
          refA: [r.refA[0], r.refA[1], r.refA[2]],
          refB: [r.refB[0], r.refB[1], r.refB[2]],
        });
        nextHandleToJointId.set(liveJoint.handle, r.id);
      }

      // Commit atomically: only now free the previous world and swap all state
      const prevWorld = this.world;
      this.world = restoredWorld;
      prevWorld.free();

      this.eventQueue.clear();
      this.pendingContactEvents = [...meta.pendingContactEvents];
      this.substepCount = checkpoint.substepCount;

      this.bodyOrder = nextBodyOrder;
      this.bodyIdsCache = null;
      this.bodyRecords = nextBodyRecords;
      this.handleToBodyId = nextHandleToBodyId;

      this.colliderOrder = nextColliderOrder;
      this.colliderIdsCache = null;
      this.colliderRecords = nextColliderRecords;
      this.handleToColliderId = nextHandleToColliderId;

      this.jointOrder = nextJointOrder;
      this.jointIdsCache = null;
      this.jointRecords = nextJointRecords;
      this.handleToJointId = nextHandleToJointId;
    } catch (err) {
      restoredWorld.free();
      throw err;
    }
  }

  getEngineMetadata(): EngineMetadata {
    this.assertNotDisposed();
    const ip = this.world.integrationParameters;
    return {
      engineName: ENGINE_NAME,
      engineVersion: RAPIER.version(),
      config: this.config,
      integrationParameters: {
        dt: ip.dt,
        numSolverIterations: ip.numSolverIterations,
        numInternalPgsIterations: ip.numInternalPgsIterations,
        maxCcdSubsteps: ip.maxCcdSubsteps,
        lengthUnit: ip.lengthUnit,
        contactErp: ip.contact_erp,
        normalizedAllowedLinearError: ip.normalizedAllowedLinearError,
        normalizedPredictionDistance: ip.normalizedPredictionDistance,
      },
      frictionCombineRule: 'Multiply',
      restitutionCombineRule: 'Average',
      bodyCount: this.bodyOrder.length,
      colliderCount: this.colliderOrder.length,
      jointCount: this.jointOrder.length,
      substepCount: this.substepCount,
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.eventQueue.free();
    this.serializationPipeline.free();
    this.world.free();
    this.pendingContactEvents = [];
    this.bodyOrder = [];
    this.bodyIdsCache = null;
    this.bodyRecords.clear();
    this.handleToBodyId.clear();
    this.colliderOrder = [];
    this.colliderIdsCache = null;
    this.colliderRecords.clear();
    this.handleToColliderId.clear();
    this.jointOrder = [];
    this.jointIdsCache = null;
    this.jointRecords.clear();
    this.handleToJointId.clear();
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Rapier-specific inspection escape hatch for P0 probes and unit tests.
   */
  getRapierWorld(): RAPIER.World {
    this.assertNotDisposed();
    return this.world;
  }

  getRapierBody(bodyId: string): RAPIER.RigidBody {
    this.assertNotDisposed();
    return this.getRapierBodyInternal(bodyId);
  }

  getRapierCollider(colliderId: string): RAPIER.Collider {
    this.assertNotDisposed();
    const record = this.colliderRecords.get(colliderId);
    if (!record) {
      throw new Error(`Unknown collider id: "${colliderId}"`);
    }
    const collider = this.world.getCollider(record.handle);
    if (!collider || !collider.isValid()) {
      throw new Error(`Collider handle for "${colliderId}" is invalid`);
    }
    return collider;
  }

  getRapierJoint(jointId: string): RAPIER.ImpulseJoint {
    this.assertNotDisposed();
    const record = this.jointRecords.get(jointId);
    if (!record) {
      throw new Error(`Unknown joint id: "${jointId}"`);
    }
    const joint = this.world.getImpulseJoint(record.handle);
    if (!joint || !joint.isValid()) {
      throw new Error(`Joint handle for "${jointId}" is invalid`);
    }
    return joint;
  }

  private getRapierBodyInternal(bodyId: string): RAPIER.RigidBody {
    const record = this.bodyRecords.get(bodyId);
    if (!record) {
      throw new Error(`Unknown rigid-body id: "${bodyId}"`);
    }
    const body = this.world.getRigidBody(record.handle);
    if (!body || !body.isValid()) {
      throw new Error(`Rigid-body handle for "${bodyId}" is invalid`);
    }
    return body;
  }

  private getUnitImpulseJointInternal(jointId: string): {
    unitJoint: RAPIER.UnitImpulseJoint;
    record: JointRecord;
  } {
    const record = this.jointRecords.get(jointId);
    if (!record) {
      throw new Error(`Unknown joint id: "${jointId}"`);
    }
    if (record.kind === 'fixed') {
      throw new RangeError(`Passive brake is not supported on fixed joint "${jointId}"`);
    }
    const joint = this.world.getImpulseJoint(record.handle);
    if (!joint || !joint.isValid()) {
      throw new Error(`Joint handle for "${jointId}" is invalid`);
    }
    return { unitJoint: joint as RAPIER.UnitImpulseJoint, record };
  }
}
