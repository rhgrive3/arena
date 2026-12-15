import RAPIER from '@dimforge/rapier3d-deterministic';
import { deterministicAtan2 } from '@forge-arena/math';
import { batchContacts } from './contact-batch';
import { batchBodyStates, isBodyBatchAvailable, type BodyBatchRead, type StaticBodyFields } from './body-batch';
import p0PhysicsConfigJson from '../../../rulesets/p0-physics-config.json';
import type {
  ActiveContactInfo,
  ActiveEventsMode,
  BodyPoseSpec,
  BodyState,
  ColliderSpec,
  ContactEvent,
  ContactReadbackMode,
  ExternalContactSelection,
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
 * Authoritative P0 physics configuration loaded directly from `rulesets/p0-physics-config.json` (RL-032).
 */
export const P0_PHYSICS_CONFIG = Object.freeze(p0PhysicsConfigJson);

/**
 * Expected SHA-256 digest of the pinned `rapier_wasm3d_bg.wasm` binary (RL-032).
 */
export const P0_WASM_SHA256: string = p0PhysicsConfigJson.engine.wasmSha256;

/**
 * Default P0 physics configuration derived directly from `rulesets/p0-physics-config.json`
 * (Design Spec 3.1, 6.1, 6.3, RL-032).
 */
export const DEFAULT_P0_ENGINE_CONFIG: EngineConfig = Object.freeze({
  gravity: Object.freeze([
    p0PhysicsConfigJson.world.gravity[0] ?? 0,
    p0PhysicsConfigJson.world.gravity[1] ?? -9.80665,
    p0PhysicsConfigJson.world.gravity[2] ?? 0,
  ] as const),
  substepDt: p0PhysicsConfigJson.timing.substepDt,
  internalSubsteps: p0PhysicsConfigJson.timing.internalSubsteps,
  numSolverIterations: p0PhysicsConfigJson.solver.numSolverIterations,
  numInternalPgsIterations: p0PhysicsConfigJson.solver.numInternalPgsIterations,
  maxCcdSubsteps: p0PhysicsConfigJson.solver.maxCcdSubsteps,
  defaultRestitution: p0PhysicsConfigJson.contact.restitution,
  enableFixInternalEdges: p0PhysicsConfigJson.trimesh.trimeshFlags.includes('FIX_INTERNAL_EDGES'),
  lengthUnit: p0PhysicsConfigJson.world.lengthUnit,
  normalizedAllowedLinearError: p0PhysicsConfigJson.solver.normalizedAllowedLinearError,
  normalizedPredictionDistance: p0PhysicsConfigJson.solver.normalizedPredictionDistance,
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
const DEFAULT_CONTACT_NATURAL_FREQUENCY = p0PhysicsConfigJson.solver.contactNaturalFrequency;
const TWO_PI = 2 * Math.PI;
const UNWRAP_ALIAS_THRESHOLD_RAD = 0.9 * Math.PI;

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
  isSensor: boolean;
  isTriMesh: boolean;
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
  zeroOffsetM: number;
  /** Unit reference vector perpendicular to axisA in bodyA local frame (for revolute angle). */
  refA: Vec3;
  /** Corresponding unit reference vector in bodyB local frame aligned with refA at creation. */
  refB: Vec3;
  /** Continuous unwrapped hinge angle (rad) accumulated across substeps for revolute joints. */
  unwrapAngleRad: number;
  /** Previous substep wrapped angle in [-pi, pi) for revolute unwrap delta calculation. */
  prevWrappedAngleRad: number;
  /** True when |omega_rel| * substepDt >= 0.9 * pi on the latest substep (Spec 6.2.4). */
  unwrapAliasRisk: boolean;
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
    readonly isSensor: boolean;
    readonly isTriMesh: boolean;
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
    readonly zeroOffsetM: number;
    readonly refA: Vec3;
    readonly refB: Vec3;
    readonly unwrapAngleRad: number;
    readonly prevWrappedAngleRad: number;
    readonly unwrapAliasRisk: boolean;
  }>;
  readonly excludedColliderPairs: ReadonlyArray<readonly [string, string]>;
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

function handlePairKey(h1: number, h2: number): string {
  return h1 <= h2 ? `${h1}:${h2}` : `${h2}:${h1}`;
}

/** Generation-preserving symmetric numeric pair index. The hot physics hook
 * needs no ordering, string conversion or allocation. Cold enumeration emits
 * each unordered pair once; checkpoint logical ID ordering is unchanged. */
class ExcludedColliderPairs {
  private readonly rows = new Map<number, Set<number>>();
  get size(): number { return this.rows.size; }
  has(a: number, b: number): boolean { return this.rows.get(a)?.has(b) === true; }
  add(a: number, b: number): void {
    this.addDirected(a, b);
    this.addDirected(b, a);
  }
  private addDirected(a: number, b: number): void {
    let row = this.rows.get(a);
    if (row === undefined) { row = new Set(); this.rows.set(a, row); }
    row.add(b);
  }
  delete(a: number, b: number): void {
    this.deleteDirected(a, b);
    this.deleteDirected(b, a);
  }
  private deleteDirected(a: number, b: number): void {
    const row = this.rows.get(a);
    if (row !== undefined) {
      row.delete(b);
      if (row.size === 0) this.rows.delete(a);
    }
  }
  *entries(): IterableIterator<readonly [number, number]> {
    for (const [a, row] of this.rows) for (const b of row) if (a <= b) yield [a, b] as const;
  }
  clear(): void { this.rows.clear(); }
}

/**
 * Normalizes an angle in radians into the half-open interval [-pi, pi) (Red-Team PR7-04).
 * Exact +pi is mapped to -pi so wrapped joint angles never emit +pi.
 */
function normalizeWrappedAngle(angle: number): number {
  let wrapped = (angle + Math.PI) % TWO_PI;
  if (wrapped < 0) {
    wrapped += TWO_PI;
  }
  wrapped -= Math.PI;
  if (wrapped >= Math.PI || wrapped < -Math.PI) {
    wrapped = -Math.PI;
  }
  return normZero(wrapped);
}

/**
 * Workaround for an upstream Rapier 0.21.0 (`parry3d::MassProperties::add` / `nalgebra::SymmetricEigen` f32)
 * bug: when a dynamic body has a double-degenerate principal inertia tensor (exactly 2 of 3 eigenvalues
 * equal within f32 SymmetricEigen tolerance, such as an oblate axisymmetric wheel like W140) and a rotated
 * `density = 0` collider (such as `cylinderX` with `CYLINDER_X_TO_Y_QUAT`) is attached,
 * `recomputeMassPropertiesFromColliders()` can swap the principal axes by 90 deg (~49.6% Frobenius error).
 *
 * Triple-degenerate (spherical) and already-distinct tensors are left untouched.
 * For a non-triple double-degenerate pair (|a - b| < 6e-6 * maxComp), the pair is symmetrically
 * split by +/-3.5e-6 * maxComp (7e-6 * maxComp total separation, above Rapier's ~4e-6 f32 cutoff),
 * preserving trace Ix + Iy + Iz and keeping relative Frobenius readback error <= 5e-6 (well below 1e-5).
 */
function breakDoubleDegenerateInertia(
  ix: number,
  iy: number,
  iz: number,
): [number, number, number] {
  const maxComp = Math.max(Math.abs(ix), Math.abs(iy), Math.abs(iz));
  if (maxComp === 0) {
    return [ix, iy, iz];
  }
  const tol = 6e-6 * maxComp;
  const close01 = Math.abs(ix - iy) < tol;
  const close02 = Math.abs(ix - iz) < tol;
  const close12 = Math.abs(iy - iz) < tol;

  // Triple-degenerate (spherical) is rotation-invariant and unaffected; already-distinct tensors need no adjustment.
  if ((close01 && close02 && close12) || (!close01 && !close02 && !close12)) {
    return [ix, iy, iz];
  }

  const minGap = 7e-6 * maxComp;
  const halfEps = 0.5 * minGap;
  const sorted = [
    { idx: 0 as const, val: ix },
    { idx: 1 as const, val: iy },
    { idx: 2 as const, val: iz },
  ].sort((a, b) => a.val - b.val);

  const s0 = sorted[0]!;
  const s1 = sorted[1]!;
  const s2 = sorted[2]!;
  const v0 = s0.val;
  const v1 = s1.val;
  const v2 = s2.val;

  const spreadThreeTracePreserving = (): [number, number, number] => {
    const mean = (v0 + v1 + v2) / 3;
    let nv0 = mean - minGap;
    let nv1 = mean;
    let nv2 = mean + minGap;
    if (nv0 <= 0) {
      nv0 = v0;
      nv1 = v0 + minGap;
      nv2 = v0 + 2 * minGap;
    }
    const out: [number, number, number] = [ix, iy, iz];
    out[s0.idx] = nv0;
    out[s1.idx] = nv1;
    out[s2.idx] = nv2;
    return out;
  };

  // Chained-pair case (R1-02): both adjacent gaps < tol while outer gap >= tol (e.g. [1, 1-4e-6, 1-8e-6]).
  // Enforce >= 7e-6 * maxComp minimum pairwise spacing while preserving trace Ix + Iy + Iz.
  if (v1 - v0 < tol && v2 - v1 < tol) {
    return spreadThreeTracePreserving();
  }

  // Single close pair: symmetrically split by +/-3.5e-6 * maxComp preserving trace.
  const out: [number, number, number] = [ix, iy, iz];
  if (v1 - v0 < tol) {
    const mid = 0.5 * (v0 + v1);
    const lo = mid - halfEps;
    const hi = mid + halfEps;
    if (lo > 0 && v2 - hi >= minGap) {
      out[s0.idx] = lo;
      out[s1.idx] = hi;
      out[s2.idx] = v2;
      return out;
    }
    return spreadThreeTracePreserving();
  }

  // v2 - v1 < tol
  const mid = 0.5 * (v1 + v2);
  const lo = mid - halfEps;
  const hi = mid + halfEps;
  if (lo > 0 && lo - v0 >= minGap) {
    out[s0.idx] = v0;
    out[s1.idx] = lo;
    out[s2.idx] = hi;
    return out;
  }
  return spreadThreeTracePreserving();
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

function compareActiveContacts(a: ActiveContactInfo, b: ActiveContactInfo): number {
  const c1 = compareLex(a.colliderA, b.colliderA);
  if (c1 !== 0) return c1;
  return compareLex(a.colliderB, b.colliderB);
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
    unwrapAngleRad: 0,
    unwrapAliasRisk: false,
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

  const contactNaturalFrequency = assertPositive(partial?.contactNaturalFrequency ?? DEFAULT_CONTACT_NATURAL_FREQUENCY, 'config.contactNaturalFrequency');
  return Object.freeze({
    gravity: Object.freeze(gravity),
    ...(partial?.contactNaturalFrequency === undefined ? {} : { contactNaturalFrequency }),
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
type KinematicBody=Pick<RAPIER.RigidBody,'translation'|'rotation'|'linvel'|'angvel'|'worldCom'>;
/** Read-only facade for existing joint math. Preserve unnormalized f32 signs. */
class KinematicSnapshot implements KinematicBody {
  constructor(private readonly state:BodyState){}
  private vec(a:readonly number[],target={x:0,y:0,z:0}){target.x=a[0]!;target.y=a[1]!;target.z=a[2]!;return target;}
  translation(t?:RAPIER.Vector){return this.vec(this.state.translation,t);}
  linvel(t?:RAPIER.Vector){return this.vec(this.state.linvel,t);}
  angvel(t?:RAPIER.Vector){return this.vec(this.state.angvel,t);}
  worldCom(t?:RAPIER.Vector){return this.vec(this.state.worldCom,t);}
  rotation(t:RAPIER.Rotation={x:0,y:0,z:0,w:1}){const q=this.state.rotation;t.x=q[0];t.y=q[1];t.z=q[2];t.w=q[3];return t;}
}

export class RapierPhysicsAdapter implements PhysicsAdapter {
  private readonly config: EngineConfig;
  private effectiveSubstepDt:number;
  private readonly expectedContactErp: number;
  private world: RAPIER.World;
  private eventQueue: RAPIER.EventQueue;
  private serializationPipeline: RAPIER.SerializationPipeline;
  private disposed = false;
  private substepCount = 0;
  private topologyVersion = 0;
  private hasActiveEventColliders = false;
  private colliderExposed = false;
  // Opt-in internal v1.4 mode only. The general adapter API and legacy probes
  // continue to use fresh public Rapier getters; topology mutations disable it.
  private fixedReadback: {indices:Map<string,number>;ids:readonly string[];handles:number[];joints:readonly JointRecord[];staticFields?:StaticBodyFields[];batch?:BodyBatchRead;facades?:KinematicBody[]} | null = null;

  configureV14Readback(ids:readonly string[],jointIds:readonly string[]=[]):boolean {
    this.assertNotDisposed();
    if(ids.length>128||new Set(ids).size!==ids.length||!isBodyBatchAvailable())return false;
    const handles=ids.map(id=>this.getRapierBodyInternal(id).handle);
    const joints=jointIds.map(id=>{const j=this.jointRecords.get(id);if(!j)throw Error('Unknown joint '+id);return j;});
    this.fixedReadback={indices:new Map(ids.map((id,i)=>[id,i])),ids:[...ids],handles,joints};
    return true;
  }
  private ensureV14Readback():BodyBatchRead|null {
    const f=this.fixedReadback;if(!f)return null;
    if(!f.batch){
      const batch=batchBodyStates(this.world.bodies,f.handles,f.staticFields);
      if(!batch){this.fixedReadback=null;return null;}
      f.batch=batch;
      // Rapier may lazily initialize mass properties on the first step.
      // Once stepped, v1.4 uses a fixed topology and explicit mass properties.
      if(this.substepCount>0&&!f.staticFields)f.staticFields=batch.staticFields;
    }
    return f.batch;
  }
  private resetV14Epoch():void {if(this.fixedReadback){this.fixedReadback.batch=undefined;this.fixedReadback.facades=undefined;}}
  /** Only for the internal simulation's immutable tick snapshots. */
  getV14BodyState(id:string):BodyState {
    const i=this.fixedReadback?.indices.get(id),b=i===undefined?null:this.ensureV14Readback();
    return b?b.normalized[i!]!:this.getBodyState(id);
  }
  private jointBody(id:string,optimized:boolean):KinematicBody {
    const f=optimized?this.fixedReadback:null,i=f?.indices.get(id);
    const b=i===undefined?null:this.ensureV14Readback();
    if(b&&f){
      // Lazily instantiate just the facades used by this epoch's joints.
      const facades=f.facades??(f.facades=[]);
      return facades[i!]??(facades[i!]=new KinematicSnapshot(b.raw[i!]!));
    }
    return this.getRapierBodyInternal(id);
  }
  getV14BodyStateAt(i:number,id:string):BodyState{
    if(this.fixedReadback?.ids[i]!==id)return this.getV14BodyState(id);
    const batch=this.ensureV14Readback();return batch?batch.normalized[i]!:this.getBodyState(id);
  }
  getV14JointState(id:string):JointState{return this.readJointState(id,undefined,true);}
  getV14JointStateAt(i:number,id:string):JointState{
    const record=this.fixedReadback?.joints[i];
    return this.readJointState(id,undefined,true,record?.id===id?record:undefined);
  }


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
   * Private per-instance checkpoint ownership & defensive-copy registry (RL-056, RL-057).
   * - Foreign checkpoints created by another adapter instance are absent and always rejected.
   * - Storing an internal copy of `worldBytes` prevents caller mutation from corrupting restore.
   */
  private readonly ownedCheckpoints = new WeakMap<PhysicsCheckpoint, Uint8Array>();

  /**
   * Excluded collider pairs (handle-keyed) and per-handle reference counts for PhysicsHooks.
   */
  private excludedColliderPairs = new ExcludedColliderPairs();
  private colliderExclusionCounts = new Map<number, number>();
  private readonly physicsHooks: RAPIER.PhysicsHooks;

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

  constructor(config?: Partial<EngineConfig>, private readonly deterministicAngles = false) {
    this.config = validateAndMergeConfig(config);
    this.effectiveSubstepDt=this.config.substepDt;
    this.world = new RAPIER.World({
      x: this.config.gravity[0],
      y: this.config.gravity[1],
      z: this.config.gravity[2],
    });
    this.applyIntegrationConfig(this.world);
    this.world.profilerEnabled = false;
    this.expectedContactErp = this.world.integrationParameters.contact_erp;
    // autoDrain = true prevents unbounded WASM queue growth; stepSubstep() drains into pendingContactEvents
    this.eventQueue = new RAPIER.EventQueue(true);
    // Reusable SerializationPipeline eliminates per-call WASM pipeline allocations & leaks
    this.serializationPipeline = new RAPIER.SerializationPipeline();
    this.physicsHooks = {
      filterContactPair: (
        collider1: RAPIER.ColliderHandle,
        collider2: RAPIER.ColliderHandle,
      ): RAPIER.SolverFlags | null => {
        if (this.excludedColliderPairs.has(collider1, collider2)) {
          return RAPIER.SolverFlags.EMPTY;
        }
        return RAPIER.SolverFlags.COMPUTE_IMPULSE;
      },
      filterIntersectionPair: (): boolean => true,
    };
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
    world.integrationParameters.contact_natural_frequency = this.config.contactNaturalFrequency ?? DEFAULT_CONTACT_NATURAL_FREQUENCY;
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
      // Guard against Rapier 0.21.0 SymmetricEigen 90-deg axis swap on oblate/axisymmetric wheels (e.g. W140)
      const [safeIx, safeIy, safeIz] = breakDoubleDegenerateInertia(ix, iy, iz);
      desc.setAdditionalMassProperties(
        mass,
        { x: cx, y: cy, z: cz },
        { x: safeIx, y: safeIy, z: safeIz },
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
    this.fixedReadback = null;
    this.topologyVersion++;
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

    // Remove attached collider bookkeeping & contact exclusions (Rapier removes attached colliders with the body)
    for (const cid of record.colliderIds) {
      const colRec = this.colliderRecords.get(cid);
      if (colRec) {
        this.removeExclusionEntriesForHandle(colRec.handle);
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
    this.fixedReadback = null;
    this.topologyVersion++;
  }

  setBodyPose(bodyId: string, pose: BodyPoseSpec): void;
  setBodyPose(bodyId: string, translation: Vec3, rotation?: Quat, wakeUp?: boolean): void;
  setBodyPose(
    bodyId: string,
    poseOrTranslation: BodyPoseSpec | Vec3,
    rotationArg?: Quat,
    wakeUpArg?: boolean,
  ): void {
    this.assertNotDisposed();
    this.resetV14Epoch();
    const body = this.getRapierBodyInternal(bodyId);
    const isTuple = Array.isArray(poseOrTranslation);
    const translationInput: Vec3 | undefined = isTuple
      ? (poseOrTranslation as Vec3)
      : (poseOrTranslation as BodyPoseSpec).translation;
    const rotationInput: Quat | undefined = isTuple
      ? rotationArg
      : (poseOrTranslation as BodyPoseSpec).rotation;
    const wakeUp = isTuple
      ? (wakeUpArg ?? true)
      : ((poseOrTranslation as BodyPoseSpec).wakeUp ?? true);
    const isKinematic = body.isKinematic();

    let nextTranslation: [number, number, number] | null = null;
    let nextRotation: [number, number, number, number] | null = null;
    if (translationInput !== undefined) {
      nextTranslation = assertVec3(translationInput, `setBodyPose(${bodyId}).translation`);
    }
    if (rotationInput !== undefined) {
      nextRotation = normalizeQuat(rotationInput, `setBodyPose(${bodyId}).rotation`);
    }

    if (nextTranslation !== null) {
      const t = { x: nextTranslation[0], y: nextTranslation[1], z: nextTranslation[2] };
      if (isKinematic) {
        body.setNextKinematicTranslation(t);
      } else {
        body.setTranslation(t, wakeUp);
      }
    }
    if (nextRotation !== null) {
      const r = {
        x: nextRotation[0],
        y: nextRotation[1],
        z: nextRotation[2],
        w: nextRotation[3],
      };
      if (isKinematic) {
        body.setNextKinematicRotation(r);
      } else {
        body.setRotation(r, wakeUp);
      }
    }

    // Synchronize collider world transforms immediately and update revolute unwrap state (R1-01)
    if (!isKinematic && (nextTranslation !== null || nextRotation !== null)) {
      this.world.propagateModifiedBodyPositionsToColliders();
      this.syncRevoluteUnwrapForBody(bodyId);
    }
  }

  setBodyVelocity(bodyId: string, linvel?: Vec3, angvel?: Vec3, wakeUp = true): void {
    this.assertNotDisposed();
    this.resetV14Epoch();
    const body = this.getRapierBodyInternal(bodyId);
    const nextLinvel =
      linvel !== undefined ? assertVec3(linvel, `setBodyVelocity(${bodyId}).linvel`) : null;
    const nextAngvel =
      angvel !== undefined ? assertVec3(angvel, `setBodyVelocity(${bodyId}).angvel`) : null;

    if (nextLinvel !== null) {
      body.setLinvel({ x: nextLinvel[0], y: nextLinvel[1], z: nextLinvel[2] }, wakeUp);
    }
    if (nextAngvel !== null) {
      body.setAngvel({ x: nextAngvel[0], y: nextAngvel[1], z: nextAngvel[2] }, wakeUp);
    }
  }

  /** Candidate selective CCD: only changed at deterministic tick boundaries. */
  setBodyCcdEnabled(bodyId: string, enabled: boolean): void {
    this.assertNotDisposed();
    this.getRapierBodyInternal(bodyId).enableCcd(enabled);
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
    let isTriMesh = false;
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
        isTriMesh = true;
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

    const isSensor = spec.isSensor ?? false;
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
      isSensor,
      isTriMesh,
    };
    this.colliderOrder.push(spec.id);
    this.colliderIdsCache = null;
    this.colliderRecords.set(spec.id, colRecord);
    this.handleToColliderId.set(collider.handle, spec.id);
    bodyRecord.colliderIds.push(spec.id);
    if (activeEvents !== RAPIER.ActiveEvents.NONE) {
      this.hasActiveEventColliders = true;
    }
    this.fixedReadback = null;
    this.topologyVersion++;
    return spec.id;
  }

  removeCollider(colliderId: string, wakeUp = true): void {
    this.assertNotDisposed();
    const record = this.colliderRecords.get(colliderId);
    if (!record) {
      throw new Error(`Unknown collider id: "${colliderId}"`);
    }
    const collider = this.world.getCollider(record.handle);
    if (!collider || !collider.isValid()) {
      throw new Error(`Collider handle for "${colliderId}" is no longer valid`);
    }

    this.removeExclusionEntriesForHandle(record.handle);
    this.world.removeCollider(collider, wakeUp);

    this.handleToColliderId.delete(record.handle);
    this.colliderRecords.delete(colliderId);
    this.colliderOrder = this.colliderOrder.filter((id) => id !== colliderId);
    this.colliderIdsCache = null;

    const bodyRecord = this.bodyRecords.get(record.bodyId);
    if (bodyRecord) {
      bodyRecord.colliderIds = bodyRecord.colliderIds.filter((id) => id !== colliderId);
    }
    this.fixedReadback = null;
    this.topologyVersion++;
  }

  private removeExclusionEntriesForHandle(handle: number): void {
    for (const [h1, h2] of Array.from(this.excludedColliderPairs.entries())) {
      if (h1 === handle || h2 === handle) {
        this.excludedColliderPairs.delete(h1, h2);
        this.decrementExclusionCount(h1);
        this.decrementExclusionCount(h2);
      }
    }
    this.colliderExclusionCounts.delete(handle);
  }

  private incrementExclusionCount(handle: number): void {
    const next = (this.colliderExclusionCounts.get(handle) ?? 0) + 1;
    this.colliderExclusionCounts.set(handle, next);
    if (next === 1) {
      const col = this.world.getCollider(handle);
      if (col && col.isValid()) {
        col.setActiveHooks(col.activeHooks() | RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
      }
    }
  }

  private decrementExclusionCount(handle: number): void {
    const prev = this.colliderExclusionCounts.get(handle) ?? 0;
    if (prev <= 1) {
      this.colliderExclusionCounts.delete(handle);
      const col = this.world.getCollider(handle);
      if (col && col.isValid()) {
        col.setActiveHooks(col.activeHooks() & ~RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
      }
    } else {
      this.colliderExclusionCounts.set(handle, prev - 1);
    }
  }

  setExcludedColliderPair(colliderIdA: string, colliderIdB: string, excluded = true): void {
    this.assertNotDisposed();
    if (colliderIdA === colliderIdB) {
      throw new RangeError(`Cannot exclude collider "${colliderIdA}" against itself`);
    }
    const cA = this.lookupCollider(colliderIdA);
    const cB = this.lookupCollider(colliderIdB);
    const alreadyExcluded = this.excludedColliderPairs.has(cA.handle, cB.handle);

    if (excluded && !alreadyExcluded) {
      this.excludedColliderPairs.add(cA.handle, cB.handle);
      this.incrementExclusionCount(cA.handle);
      this.incrementExclusionCount(cB.handle);
      this.topologyVersion++;
    } else if (!excluded && alreadyExcluded) {
      this.excludedColliderPairs.delete(cA.handle, cB.handle);
      this.decrementExclusionCount(cA.handle);
      this.decrementExclusionCount(cB.handle);
      this.topologyVersion++;
    }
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
    let effectiveAnchorA: [number, number, number] = [...anchorA];
    let axisA: [number, number, number] = [1, 0, 0];
    let axisB: [number, number, number] = [1, 0, 0];
    let zeroOffsetM = 0;
    let refA: [number, number, number] = [0, 1, 0];
    let refB: [number, number, number] = [0, 1, 0];
    let validatedLimits: [number, number] | null = null;
    let defaultContactsEnabled = true;

    // Validate ALL parameters (including limits and zeroOffsetM) BEFORE creating any Rapier joint (RL-078)
    switch (spec.kind) {
      case 'revolute': {
        axisA = normalizeAxis(spec.axisA, `joint(${spec.id}).axisA`);
        axisB =
          spec.axisB !== undefined
            ? normalizeAxis(spec.axisB, `joint(${spec.id}).axisB`)
            : ([...axisA] as [number, number, number]);

        if (spec.limits !== undefined && spec.limits !== null) {
          const min = assertFinite(spec.limits[0], `joint(${spec.id}).limits[0]`);
          const max = assertFinite(spec.limits[1], `joint(${spec.id}).limits[1]`);
          if (min > max) {
            throw new RangeError(`Joint "${spec.id}" limits min (${min}) > max (${max})`);
          }
          validatedLimits = [min, max];
        }

        jointData = RAPIER.JointData.revoluteWithAxes(
          { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
          { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
          { x: axisA[0], y: axisA[1], z: axisA[2] },
          { x: axisB[0], y: axisB[1], z: axisB[2] },
        );

        if (validatedLimits !== null) {
          jointData.limitsEnabled = true;
          jointData.limits = [validatedLimits[0], validatedLimits[1]];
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
        zeroOffsetM =
          spec.zeroOffsetM !== undefined
            ? assertFinite(spec.zeroOffsetM, `joint(${spec.id}).zeroOffsetM`)
            : 0;

        if (spec.limits !== undefined && spec.limits !== null) {
          const min = assertFinite(spec.limits[0], `joint(${spec.id}).limits[0]`);
          const max = assertFinite(spec.limits[1], `joint(${spec.id}).limits[1]`);
          if (min > max) {
            throw new RangeError(`Joint "${spec.id}" limits min (${min}) > max (${max})`);
          }
          validatedLimits = [min, max];
        }

        effectiveAnchorA = [
          normZero(anchorA[0] + axisA[0] * zeroOffsetM),
          normZero(anchorA[1] + axisA[1] * zeroOffsetM),
          normZero(anchorA[2] + axisA[2] * zeroOffsetM),
        ];

        jointData = RAPIER.JointData.prismatic(
          { x: effectiveAnchorA[0], y: effectiveAnchorA[1], z: effectiveAnchorA[2] },
          { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
          { x: axisA[0], y: axisA[1], z: axisA[2] },
        );
        if (validatedLimits !== null) {
          jointData.limitsEnabled = true;
          jointData.limits = [validatedLimits[0], validatedLimits[1]];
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

    // Explicitly apply limits on the live joint (RL-005): Rapier 0.21.0's JointData.revoluteWithAxes()
    // ignores jointData.limitsEnabled/limits, so setLimits() MUST be called after createImpulseJoint().
    if (validatedLimits !== null) {
      if (spec.kind === 'revolute') {
        (joint as RAPIER.RevoluteImpulseJoint).setLimits(validatedLimits[0], validatedLimits[1]);
      } else if (spec.kind === 'prismatic') {
        (joint as RAPIER.PrismaticImpulseJoint).setLimits(validatedLimits[0], validatedLimits[1]);
      }
    }

    const record: JointRecord = {
      id: spec.id,
      kind: spec.kind,
      bodyA: spec.bodyA,
      bodyB: spec.bodyB,
      handle: joint.handle,
      anchorA: effectiveAnchorA,
      anchorB,
      axisA,
      axisB,
      zeroOffsetM,
      refA,
      refB,
      unwrapAngleRad: 0,
      prevWrappedAngleRad: 0,
      unwrapAliasRisk: false,
    };
    this.jointOrder.push(spec.id);
    this.jointIdsCache = null;
    this.jointRecords.set(spec.id, record);
    this.handleToJointId.set(joint.handle, spec.id);
    this.fixedReadback = null;
    this.topologyVersion++;
    return spec.id;
  }

  removeJoint(jointId: string, wakeUp = true): void {
    this.assertNotDisposed();
    const record = this.jointRecords.get(jointId);
    if (!record) {
      throw new Error(`Unknown joint id: "${jointId}"`);
    }
    const joint = this.world.getImpulseJoint(record.handle);
    if (!joint || !joint.isValid()) {
      throw new Error(`Joint handle for "${jointId}" is no longer valid`);
    }

    this.world.removeImpulseJoint(joint, wakeUp);
    this.handleToJointId.delete(record.handle);
    this.jointRecords.delete(jointId);
    this.jointOrder = this.jointOrder.filter((id) => id !== jointId);
    this.jointIdsCache = null;
    this.fixedReadback = null;
    this.topologyVersion++;
  }

  /**
   * Computes the current wrapped revolute angle in [-pi, pi) and relative angular velocity (rad/s)
   * using scratch buffers.
   */
  private computeRevoluteWrappedAngleAndOmega(
    record: JointRecord,
    bodyA: KinematicBody,
    bodyB: KinematicBody,
  ): { wrappedAngle: number; omegaRel: number } {
    const sv = this.scratchVec;
    const sr = this.scratchRot;

    bodyA.rotation(sr);
    const qAx = sr.x;
    const qAy = sr.y;
    const qAz = sr.z;
    const qAw = sr.w;

    bodyB.rotation(sr);
    const qBx = sr.x;
    const qBy = sr.y;
    const qBz = sr.z;
    const qBw = sr.w;

    rotateVecByQuatInto(
      qAx,
      qAy,
      qAz,
      qAw,
      record.axisA[0],
      record.axisA[1],
      record.axisA[2],
      this.scratchVecA,
    );
    const axisLen = norm3(this.scratchVecA[0], this.scratchVecA[1], this.scratchVecA[2]);
    let ax = this.scratchVecA[0];
    let ay = this.scratchVecA[1];
    let az = this.scratchVecA[2];
    if (axisLen > NORM_EPSILON) {
      const inv = 1 / axisLen;
      ax *= inv;
      ay *= inv;
      az *= inv;
    }

    rotateVecByQuatInto(
      qAx,
      qAy,
      qAz,
      qAw,
      record.refA[0],
      record.refA[1],
      record.refA[2],
      this.scratchVecC,
    );
    rotateVecByQuatInto(
      qBx,
      qBy,
      qBz,
      qBw,
      record.refB[0],
      record.refB[1],
      record.refB[2],
      this.scratchVecD,
    );

    const dotB =
      this.scratchVecD[0] * ax + this.scratchVecD[1] * ay + this.scratchVecD[2] * az;
    const bpx = this.scratchVecD[0] - dotB * ax;
    const bpy = this.scratchVecD[1] - dotB * ay;
    const bpz = this.scratchVecD[2] - dotB * az;

    const cosTheta =
      this.scratchVecC[0] * bpx + this.scratchVecC[1] * bpy + this.scratchVecC[2] * bpz;
    const cx = this.scratchVecC[1] * bpz - this.scratchVecC[2] * bpy;
    const cy = this.scratchVecC[2] * bpx - this.scratchVecC[0] * bpz;
    const cz = this.scratchVecC[0] * bpy - this.scratchVecC[1] * bpx;
    const sinTheta = cx * ax + cy * ay + cz * az;

    const wrappedAngle = normalizeWrappedAngle((this.deterministicAngles ? deterministicAtan2 : Math.atan2)(sinTheta, cosTheta));

    bodyA.angvel(sv);
    const wAx = sv.x;
    const wAy = sv.y;
    const wAz = sv.z;
    bodyB.angvel(sv);
    const omegaRel = normZero((sv.x - wAx) * ax + (sv.y - wAy) * ay + (sv.z - wAz) * az);

    return { wrappedAngle, omegaRel };
  }

  private updateRevoluteUnwrapStates(): void {
    for (let i = 0; i < this.jointOrder.length; i++) {
      const jid = this.jointOrder[i];
      if (jid === undefined) continue;
      const record = this.jointRecords.get(jid);
      if (!record || record.kind !== 'revolute') continue;

      const bodyA = this.jointBody(record.bodyA,true);
      const bodyB = this.jointBody(record.bodyB,true);
      const { wrappedAngle, omegaRel } = this.computeRevoluteWrappedAngleAndOmega(
        record,
        bodyA,
        bodyB,
      );
      const delta = normalizeWrappedAngle(wrappedAngle - record.prevWrappedAngleRad);
      record.unwrapAngleRad = normZero(record.unwrapAngleRad + delta);
      record.prevWrappedAngleRad = wrappedAngle;
      record.unwrapAliasRisk = Math.abs(omegaRel) * this.effectiveSubstepDt >= UNWRAP_ALIAS_THRESHOLD_RAD;
    }
  }

  private syncRevoluteUnwrapForBody(bodyId: string): void {
    for (let i = 0; i < this.jointOrder.length; i++) {
      const jid = this.jointOrder[i];
      if (jid === undefined) continue;
      const record = this.jointRecords.get(jid);
      if (!record || record.kind !== 'revolute') continue;
      if (record.bodyA !== bodyId && record.bodyB !== bodyId) continue;

      const bodyA = this.getRapierBodyInternal(record.bodyA);
      const bodyB = this.getRapierBodyInternal(record.bodyB);
      const { wrappedAngle } = this.computeRevoluteWrappedAngleAndOmega(record, bodyA, bodyB);
      record.unwrapAngleRad = wrappedAngle;
      record.prevWrappedAngleRad = wrappedAngle;
      record.unwrapAliasRisk = false;
    }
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

  getJointState(jointId: string, out?: JointState): JointState {return this.readJointState(jointId,out,false);}

  private readJointState(jointId:string,out:JointState|undefined,optimized:boolean,cachedRecord?:JointRecord):JointState {
    this.assertNotDisposed();
    const record = cachedRecord??this.jointRecords.get(jointId);
    if (!record) {
      throw new Error(`Unknown joint id: "${jointId}"`);
    }
    const bodyA = this.jointBody(record.bodyA,optimized);
    const bodyB = this.jointBody(record.bodyB,optimized);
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
      // Relative angle via projected reference vectors, normalized to half-open [-pi, pi) (Red-Team PR7-04)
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

      dst.position = normalizeWrappedAngle((this.deterministicAngles ? deterministicAtan2 : Math.atan2)(sinTheta, cosTheta));

      bodyA.angvel(sv);
      const wAx = sv.x;
      const wAy = sv.y;
      const wAz = sv.z;
      bodyB.angvel(sv);
      dst.velocity = normZero((sv.x - wAx) * ax + (sv.y - wAy) * ay + (sv.z - wAz) * az);
      dst.anchorError = normZero(norm3(dx, dy, dz));
      dst.unwrapAngleRad = record.unwrapAngleRad;
      dst.unwrapAliasRisk = record.unwrapAliasRisk;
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
      dst.unwrapAngleRad = dst.position;
      dst.unwrapAliasRisk = false;
    } else {
      dst.position = 0;
      dst.velocity = 0;
      dst.anchorError = normZero(norm3(dx, dy, dz));
      dst.unwrapAngleRad = 0;
      dst.unwrapAliasRisk = false;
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
      const bodyA = this.jointBody(bodyAId,true);
      // Validate bodyB exists too
      this.jointBody(bodyBId,true);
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

  // Opt-in only for a world whose topology is owned by the v1.4 runner.
  // Rapier JS 0.21.0 World.step performs a full wrapper synchronization for
  // soft-body tears, even with no soft bodies (upstream rapier#1039).
  private rigidOnlyStep = false;
  private worldExposed = false;

  configureRigidOnlyStep(): boolean {
    this.assertNotDisposed();
    this.rigidOnlyStep = !this.worldExposed && RAPIER.version() === '0.21.0' &&
      this.world.softBodies.raw.len() === 0;
    return this.rigidOnlyStep;
  }

  /** Experimental v1.4 deterministic refinement; use base dt at checkpoint boundaries. */
  setV14RefinementDt(dt:number):void {
    this.assertNotDisposed();
    if(!this.deterministicAngles||![1,2,4,8,16,32].some(n=>dt===this.config.substepDt/n))throw Error('Invalid v1.4 refinement dt');
    if(dt!==this.effectiveSubstepDt){this.world.timestep=dt;this.effectiveSubstepDt=dt;}
  }
  stepSubstep(): void {
    this.assertNotDisposed();
    const hooks = this.excludedColliderPairs.size > 0 ? this.physicsHooks : undefined;
    const w = this.world;
    if (this.rigidOnlyStep && w.softBodies.raw.len() === 0) {
      // Exact call made by pinned World.step, with the same event queue and
      // hooks. No soft body means no autonomous tear-created proxy topology.
      w.physicsPipeline.step(w.gravity, w.integrationParameters, w.islands,
        w.broadPhase, w.narrowPhase, w.bodies, w.colliders, w.softBodies,
        w.impulseJoints, w.multibodyJoints, w.ccdSolver, this.eventQueue, hooks);
    } else {
      w.step(this.eventQueue, hooks);
    }
    this.substepCount += 1;
    this.resetV14Epoch();
    this.updateRevoluteUnwrapStates();
    this.collectSubstepEventsFromQueue();
  }

  stepOuterTick(): void {
    this.assertNotDisposed();
    for (let i = 0; i < this.config.internalSubsteps; i++) {
      this.stepSubstep();
    }
  }

  private collectSubstepEventsFromQueue(): void {
    if (!this.hasActiveEventColliders && !this.worldExposed && !this.colliderExposed) return;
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

  private getBatchedContacts(selection?:ExternalContactSelection,environmentFirst=false): ActiveContactInfo[] | null {
    this.assertNotDisposed();
    // Preserve original first-seen orientation and collider order, even for
    // asymmetric neighbor lists. The native collector deduplicates the pairs.
    const colliders:ColliderRecord[]=[];
    const roles=selection?[] as number[]:undefined;
    for(const id of this.colliderOrder){
      const c=this.colliderRecords.get(id);if(!c||c.isSensor)continue;
      // Fixed v1.4 topology owns all handles. Mutations invalidate
      // fixedReadback, and external access must retain live validation.
      if (!this.fixedReadback || this.worldExposed || this.colliderExposed) {
        const live=this.world.getCollider(c.handle);
        if(!live||!live.isValid())continue;
      }
      if(!selection){colliders.push(c);continue;}
      const machine=selection.machine.has(id),env=selection.environment.has(id);
      const role=machine?2:env?4:0;
      if(role){colliders.push(c);roles!.push(role);}
    }
    const tolerance=(this.config.normalizedAllowedLinearError??0.001)*(this.config.lengthUnit??1.0);
    const batch=batchContacts(this.world.narrowPhase,colliders,tolerance,roles,environmentFirst);
    if(batch===null)return null;
    const summaries:ActiveContactInfo[]=[];
    for(const c of batch){
      const c1=colliders[c.a]!,c2=colliders[c.b]!;
      const forward=compareLex(c1.id,c2.id)<=0;
      const a=forward?c1:c2,b=forward?c2:c1,sign=forward?1:-1;
      summaries.push(Object.freeze({colliderA:a.id,colliderB:b.id,bodyA:a.bodyId,bodyB:b.bodyId,
        solverContactCount:c.count,friction:normZero(c.friction),restitution:normZero(c.restitution),
        normal:Object.freeze([normZero(c.normal[0]*sign),normZero(c.normal[1]*sign),normZero(c.normal[2]*sign)] as const),
        maxPenetrationM:normZero(c.penetration),totalNormalImpulse:normZero(c.impulse)}));
    }
    summaries.sort(compareActiveContacts);
    return summaries;
  }

  getActiveContacts(mode: ContactReadbackMode = 'reference', selection?:ExternalContactSelection): ActiveContactInfo[] {
    this.assertNotDisposed();
    // Rapier's contact graph is undirected. When environment colliders precede
    // every machine collider, scanning the environment endpoint alone preserves
    // the full scan's first-seen orientation. Other topologies scan both sides.
    let environmentFirst=selection!==undefined,sawMachine=false;
    if(selection){
      for(const id of selection.environment)if(selection.machine.has(id))throw new Error('Overlapping contact selection');
      for(const id of this.colliderOrder){
        if(selection.machine.has(id))sawMachine=true;
        else if(selection.environment.has(id)&&sawMachine){environmentFirst=false;break;}
      }
    }
    // Small contact sets have no demonstrated end-to-end gain; keep the
    // reference path. Selection is based on topology, never device speed.
    if (mode === 'auto' && this.colliderOrder.length < 32) mode = 'reference';
    if (mode === 'wasm' || mode === 'auto' || mode === 'auto-batched') {
      const result=this.getBatchedContacts(selection,environmentFirst);
      if(result!==null)return result;
      if(mode==='wasm')throw new Error('Pinned Rapier contact WASM batch unavailable');
      mode='numeric';
    }
    this.assertNotDisposed();
    const summaries: ActiveContactInfo[] = [];
    const seenPairs = new Set<string>();
    const numericPairs = new Map<number, Set<number>>();
    const triMeshContactDistTol =
      (this.config.normalizedAllowedLinearError ?? 0.001) * (this.config.lengthUnit ?? 1.0);

    for (let i = 0; i < this.colliderOrder.length; i++) {
      const c1Id = this.colliderOrder[i];
      if (c1Id === undefined) continue;
      const c1Rec = this.colliderRecords.get(c1Id);
      if (!c1Rec || c1Rec.isSensor) continue;
      if(selection&&(environmentFirst?!selection.environment.has(c1Id):!selection.machine.has(c1Id)&&!selection.environment.has(c1Id)))continue;

      const c1 = this.world.getCollider(c1Rec.handle);
      if (!c1 || !c1.isValid()) continue;

      this.world.contactPairsWith(c1, (c2) => {
        const h2 = c2.handle;
        if (mode === 'reference') {
          const pKey = handlePairKey(c1Rec.handle, h2);
          if (seenPairs.has(pKey)) return;
          seenPairs.add(pKey);
        } else {
          const a = Math.min(c1Rec.handle, h2), b = Math.max(c1Rec.handle, h2);
          let seen = numericPairs.get(a);
          if (!seen) { seen = new Set<number>(); numericPairs.set(a, seen); }
          if (seen.has(b)) return;
          seen.add(b);
        }

        const c2Id = this.handleToColliderId.get(h2);
        if (!c2Id) return;
        const c2Rec = this.colliderRecords.get(c2Id);
        if (!c2Rec || c2Rec.isSensor) return;
        if(selection&&!((selection.machine.has(c1Id)&&selection.environment.has(c2Id))||(selection.environment.has(c1Id)&&selection.machine.has(c2Id))))return;

        let solverContactCount = 0;
        let friction = 0;
        let restitution = 0;
        let normalX = 0;
        let normalY = 0;
        let normalZ = 0;
        let hasNormal = false;
        let maxPenetrationM = 0;
        let totalNormalImpulse = 0;

        const isTriMeshPair = c1Rec.isTriMesh || c2Rec.isTriMesh;

        this.world.contactPair(c1, c2, (manifold, flipped) => {
          const nSolver = manifold.numSolverContacts();
          const nContacts = manifold.numContacts();

          if (nSolver > 0) {
            solverContactCount += nSolver;
            friction = manifold.friction();
            restitution = manifold.restitution();

            if (!hasNormal) {
              const n = manifold.normal(this.scratchVec);
              const sign = flipped ? -1 : 1;
              normalX = n.x * sign;
              normalY = n.y * sign;
              normalZ = n.z * sign;
              hasNormal = true;
            }

            for (let k = 0; k < nSolver; k++) {
              const dist = manifold.solverContactDist(k);
              if (dist < 0 && -dist > maxPenetrationM) {
                maxPenetrationM = -dist;
              }
            }
            for (let k = 0; k < nContacts; k++) {
              totalNormalImpulse += manifold.contactImpulse(k);
            }
          } else if (nContacts > 0 && isTriMeshPair) {
            // Rapier 0.21.0 TriMesh manifolds can report numSolverContacts() === 0 while contacts are active
            let validCount = 0;
            let manifoldImpulse = 0;
            for (let k = 0; k < nContacts; k++) {
              const dist = manifold.contactDist(k);
              const imp = manifold.contactImpulse(k);
              if (dist <= triMeshContactDistTol || imp > 0) {
                validCount += 1;
                if (dist < 0 && -dist > maxPenetrationM) {
                  maxPenetrationM = -dist;
                }
              }
              manifoldImpulse += imp;
            }
            if (validCount <= 0) return;

            solverContactCount += validCount;
            totalNormalImpulse += manifoldImpulse;
            friction = manifold.friction();
            restitution = manifold.restitution();

            if (!hasNormal) {
              const n = manifold.normal(this.scratchVec);
              const sign = flipped ? -1 : 1;
              normalX = n.x * sign;
              normalY = n.y * sign;
              normalZ = n.z * sign;
              hasNormal = true;
            }
          }
        });

        if (solverContactCount <= 0) return;

        if (compareLex(c1Id, c2Id) <= 0) {
          summaries.push(
            Object.freeze({
              colliderA: c1Id,
              colliderB: c2Id,
              bodyA: c1Rec.bodyId,
              bodyB: c2Rec.bodyId,
              solverContactCount,
              friction: normZero(friction),
              restitution: normZero(restitution),
              normal: Object.freeze([normZero(normalX), normZero(normalY), normZero(normalZ)] as const),
              maxPenetrationM: normZero(maxPenetrationM),
              totalNormalImpulse: normZero(totalNormalImpulse),
            }),
          );
        } else {
          summaries.push(
            Object.freeze({
              colliderA: c2Id,
              colliderB: c1Id,
              bodyA: c2Rec.bodyId,
              bodyB: c1Rec.bodyId,
              solverContactCount,
              friction: normZero(friction),
              restitution: normZero(restitution),
              normal: Object.freeze([
                normZero(-normalX),
                normZero(-normalY),
                normZero(-normalZ),
              ] as const),
              maxPenetrationM: normZero(maxPenetrationM),
              totalNormalImpulse: normZero(totalNormalImpulse),
            }),
          );
        }
      });
    }

    summaries.sort(compareActiveContacts);
    return summaries;
  }

  takeCheckpoint(): PhysicsCheckpoint {
    return this.captureCheckpoint(true);
  }

  /** Private snapshot bytes stay inside the restore closure. Public checkpoints retain defensive-copy semantics. */
  captureV14Refinement():()=>void {
    this.assertNotDisposed();
    if(!this.deterministicAngles)throw Error('Not a v1.4 world');
    if(this.worldExposed){
      const checkpoint=this.captureCheckpoint(false);
      return ()=>this.restoreCheckpoint(checkpoint);
    }
    const worldBytes=this.serializationPipeline.serializeAll(
      this.world.gravity,this.world.integrationParameters,this.world.islands,
      this.world.broadPhase,this.world.narrowPhase,this.world.bodies,
      this.world.colliders,this.world.softBodies,this.world.impulseJoints,this.world.multibodyJoints,
    );
    const savedSubstepCount=this.substepCount;
    const savedTopologyVersion=this.topologyVersion;
    const savedPendingEvents=this.pendingContactEvents.length>0?[...this.pendingContactEvents]:null;
    const savedUnwraps:Array<{record:JointRecord;unwrap:number;prev:number;alias:boolean}>=[];
    for(let i=0;i<this.jointOrder.length;i++){
      const r=this.jointRecords.get(this.jointOrder[i]!);
      if(r&&r.kind==='revolute')savedUnwraps.push({record:r,unwrap:r.unwrapAngleRad,prev:r.prevWrappedAngleRad,alias:r.unwrapAliasRisk});
    }
    return ()=>{
      this.assertNotDisposed();
      if(this.topologyVersion!==savedTopologyVersion)throw new Error('Cannot restore v1.4 refinement checkpoint after topology mutation');
      const raw=this.serializationPipeline.raw.deserializeAll(worldBytes);
      if(!raw)throw new Error('Failed to deserialize Rapier world from v1.4 refinement checkpoint');
      let restoredWorld:RAPIER.World|null=null;
      try{restoredWorld=RAPIER.World.fromRaw(raw);}finally{raw.free();}
      if(!restoredWorld)throw new Error('Failed to construct Rapier World from v1.4 refinement checkpoint');
      this.applyIntegrationConfig(restoredWorld);
      restoredWorld.profilerEnabled=false;
      const prevWorld=this.world;
      this.world=restoredWorld;
      prevWorld.free();
      this.effectiveSubstepDt=this.config.substepDt;
      this.resetV14Epoch();
      this.eventQueue.clear();
      this.pendingContactEvents=savedPendingEvents?[...savedPendingEvents]:[];
      this.substepCount=savedSubstepCount;
      for(let i=0;i<savedUnwraps.length;i++){
        const u=savedUnwraps[i]!;
        u.record.unwrapAngleRad=u.unwrap;
        u.record.prevWrappedAngleRad=u.prev;
        u.record.unwrapAliasRisk=u.alias;
      }
    };
  }

  private captureCheckpoint(exposeBytes:boolean): PhysicsCheckpoint {
    this.assertNotDisposed();
    // Reuse this.serializationPipeline instead of world.takeSnapshot() to avoid per-call pipeline allocation
    const worldBytes = this.serializationPipeline.serializeAll(
      this.world.gravity,
      this.world.integrationParameters,
      this.world.islands,
      this.world.broadPhase,
      this.world.narrowPhase,
      this.world.bodies,
      this.world.colliders,
      this.world.softBodies,
      this.world.impulseJoints,
      this.world.multibodyJoints,
    );
    // Defensive internal copy protects restoreCheckpoint() from caller mutation of checkpoint.worldBytes (RL-056)
    const internalWorldBytes = exposeBytes ? new Uint8Array(worldBytes) : worldBytes;

    const excludedPairs: Array<readonly [string, string]> = [];
    for (const [h1, h2] of this.excludedColliderPairs.entries()) {
      const idA = this.handleToColliderId.get(h1);
      const idB = this.handleToColliderId.get(h2);
      if (idA !== undefined && idB !== undefined) {
        excludedPairs.push(
          compareLex(idA, idB) <= 0
            ? Object.freeze([idA, idB] as const)
            : Object.freeze([idB, idA] as const),
        );
      }
    }
    excludedPairs.sort((a, b) => compareLex(a[0], b[0]) || compareLex(a[1], b[1]));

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
            isSensor: r.isSensor,
            isTriMesh: r.isTriMesh,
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
            zeroOffsetM: r.zeroOffsetM,
            refA: Object.freeze([r.refA[0], r.refA[1], r.refA[2]] as const),
            refB: Object.freeze([r.refB[0], r.refB[1], r.refB[2]] as const),
            unwrapAngleRad: r.unwrapAngleRad,
            prevWrappedAngleRad: r.prevWrappedAngleRad,
            unwrapAliasRisk: r.unwrapAliasRisk,
          });
        }),
      ),
      excludedColliderPairs: Object.freeze(excludedPairs),
      pendingContactEvents: Object.freeze([...this.pendingContactEvents]),
    });

    const checkpoint: PhysicsCheckpoint = Object.freeze({
      engineName: ENGINE_NAME,
      worldBytes: exposeBytes ? worldBytes : new Uint8Array(0),
      substepCount: this.substepCount,
      metadata,
    });
    this.ownedCheckpoints.set(checkpoint, internalWorldBytes);
    return checkpoint;
  }

  restoreCheckpoint(checkpoint: PhysicsCheckpoint): void {
    this.assertNotDisposed();
    if (!checkpoint || checkpoint.engineName !== ENGINE_NAME) {
      throw new Error(
        `Checkpoint engine mismatch: expected "${ENGINE_NAME}", got "${String(checkpoint?.engineName)}"`,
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

    // Look up internal ownership copy (RL-056, RL-057); foreign/tampered checkpoints still run
    // parameter/count validation inside the atomic try/catch before being rejected by ownership check.
    const ownedBytes = this.ownedCheckpoints.get(checkpoint);
    const bytesToRestore = ownedBytes ?? checkpoint.worldBytes;
    if (!(bytesToRestore instanceof Uint8Array)) {
      throw new Error('Invalid Rapier checkpoint worldBytes');
    }

    // Use the single reusable SerializationPipeline and free RawDeserializedWorld shell
    // after World.fromRaw() moves out all inner sets (eliminates WASM leaks in World.restoreSnapshot)
    const raw = this.serializationPipeline.raw.deserializeAll(bytesToRestore);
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

    // Atomic / exception-safe validation: validate gravity, integration params, counts, bijection,
    // and ownership against restoredWorld BEFORE freeing or mutating this.world
    try {
      // RL-004: Validate restored world gravity matches adapter config
      const rg = restoredWorld.gravity;
      if (
        Math.abs(rg.x - this.config.gravity[0]) > 1e-5 ||
        Math.abs(rg.y - this.config.gravity[1]) > 1e-5 ||
        Math.abs(rg.z - this.config.gravity[2]) > 1e-5
      ) {
        throw new Error(
          `Checkpoint gravity mismatch: world=[${rg.x}, ${rg.y}, ${rg.z}], expected=[${this.config.gravity[0]}, ${this.config.gravity[1]}, ${this.config.gravity[2]}]`,
        );
      }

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
      // Re-apply config (including write-only contact_natural_frequency) and disable profiler
      this.applyIntegrationConfig(restoredWorld);
      restoredWorld.profilerEnabled = false;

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
      // Red-Team PR7-05 & R1-03: Strict ID <-> handle bijection and order-array uniqueness/membership check
      const nextBodyOrderSet = new Set(nextBodyOrder);
      if (
        nextBodyOrder.length !== meta.bodyRecords.length ||
        nextBodyRecords.size !== meta.bodyRecords.length ||
        nextHandleToBodyId.size !== meta.bodyRecords.length ||
        nextBodyOrderSet.size !== nextBodyRecords.size ||
        !nextBodyOrder.every((id) => nextBodyRecords.has(id))
      ) {
        throw new Error(
          `Checkpoint body bijection violation: order=${nextBodyOrder.length}, uniqueOrder=${nextBodyOrderSet.size}, ids=${nextBodyRecords.size}, handles=${nextHandleToBodyId.size}, records=${meta.bodyRecords.length}`,
        );
      }

      const nextColliderOrder = [...meta.colliderOrder];
      const nextColliderRecords = new Map<string, ColliderRecord>();
      const nextHandleToColliderId = new Map<number, string>();
      let nextHasActiveEventColliders = false;
      for (const r of meta.colliderRecords) {
        const liveCollider = restoredWorld.getCollider(r.handle);
        if (!liveCollider || !liveCollider.isValid()) {
          throw new Error(
            `Restored collider handle ${r.handle} for "${r.id}" is invalid after checkpoint restore`,
          );
        }
        if (!nextHasActiveEventColliders && liveCollider.activeEvents() !== RAPIER.ActiveEvents.NONE) {
          nextHasActiveEventColliders = true;
        }
        nextColliderRecords.set(r.id, {
          id: r.id,
          bodyId: r.bodyId,
          handle: liveCollider.handle,
          isSensor: r.isSensor ?? liveCollider.isSensor(),
          isTriMesh: r.isTriMesh ?? false,
        });
        nextHandleToColliderId.set(liveCollider.handle, r.id);
      }
      // Red-Team PR7-05 & R1-03: Strict ID <-> handle bijection and order-array uniqueness/membership check
      const nextColliderOrderSet = new Set(nextColliderOrder);
      if (
        nextColliderOrder.length !== meta.colliderRecords.length ||
        nextColliderRecords.size !== meta.colliderRecords.length ||
        nextHandleToColliderId.size !== meta.colliderRecords.length ||
        nextColliderOrderSet.size !== nextColliderRecords.size ||
        !nextColliderOrder.every((id) => nextColliderRecords.has(id))
      ) {
        throw new Error(
          `Checkpoint collider bijection violation: order=${nextColliderOrder.length}, uniqueOrder=${nextColliderOrderSet.size}, ids=${nextColliderRecords.size}, handles=${nextHandleToColliderId.size}, records=${meta.colliderRecords.length}`,
        );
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
          zeroOffsetM: r.zeroOffsetM ?? 0,
          refA: [r.refA[0], r.refA[1], r.refA[2]],
          refB: [r.refB[0], r.refB[1], r.refB[2]],
          unwrapAngleRad: r.unwrapAngleRad ?? 0,
          prevWrappedAngleRad: r.prevWrappedAngleRad ?? 0,
          unwrapAliasRisk: r.unwrapAliasRisk ?? false,
        });
        nextHandleToJointId.set(liveJoint.handle, r.id);
      }
      // Red-Team PR7-05 & R1-03: Strict ID <-> handle bijection and order-array uniqueness/membership check
      const nextJointOrderSet = new Set(nextJointOrder);
      if (
        nextJointOrder.length !== meta.jointRecords.length ||
        nextJointRecords.size !== meta.jointRecords.length ||
        nextHandleToJointId.size !== meta.jointRecords.length ||
        nextJointOrderSet.size !== nextJointRecords.size ||
        !nextJointOrder.every((id) => nextJointRecords.has(id))
      ) {
        throw new Error(
          `Checkpoint joint bijection violation: order=${nextJointOrder.length}, uniqueOrder=${nextJointOrderSet.size}, ids=${nextJointRecords.size}, handles=${nextHandleToJointId.size}, records=${meta.jointRecords.length}`,
        );
      }

      // RL-057: Reject foreign or tampered checkpoints that do not belong to this adapter instance
      if (!ownedBytes) {
        throw new Error(
          'Checkpoint ownership mismatch: checkpoint was not created by this RapierPhysicsAdapter instance',
        );
      }

      // Rebuild excluded collider pairs and counts against restoredWorld
      const nextExcludedColliderPairs = new ExcludedColliderPairs();
      const nextColliderExclusionCounts = new Map<number, number>();
      if (Array.isArray(meta.excludedColliderPairs)) {
        for (const pair of meta.excludedColliderPairs) {
          const recA = nextColliderRecords.get(pair[0]);
          const recB = nextColliderRecords.get(pair[1]);
          if (recA && recB) {
            if (!nextExcludedColliderPairs.has(recA.handle, recB.handle)) {
              nextExcludedColliderPairs.add(recA.handle, recB.handle);
              const nextA = (nextColliderExclusionCounts.get(recA.handle) ?? 0) + 1;
              nextColliderExclusionCounts.set(recA.handle, nextA);
              const nextB = (nextColliderExclusionCounts.get(recB.handle) ?? 0) + 1;
              nextColliderExclusionCounts.set(recB.handle, nextB);
            }
          }
        }
      }

      // Commit atomically: only now free the previous world and swap all state
      const prevWorld = this.world;
      // The restored world owns different wrappers and joint records. Retain the
      // configured dense topology, never the old world's handles/facades/cache.
      const fixed=this.fixedReadback;
      const restoredReadback=fixed&&fixed.ids.every(id=>nextBodyRecords.has(id))&&fixed.joints.every(j=>nextJointRecords.has(j.id))
        ? {indices:fixed.indices,ids:fixed.ids,handles:fixed.ids.map(id=>nextBodyRecords.get(id)!.handle),
           joints:fixed.joints.map(j=>nextJointRecords.get(j.id)!)} : null;
      this.fixedReadback=restoredReadback;
      this.effectiveSubstepDt=this.config.substepDt;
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

      this.excludedColliderPairs = nextExcludedColliderPairs;
      this.hasActiveEventColliders = nextHasActiveEventColliders;
      this.colliderExclusionCounts = nextColliderExclusionCounts;
      this.topologyVersion++;
    } catch (err) {
      restoredWorld.free();
      throw err;
    }
  }

  getV14StepClock(){
    this.assertNotDisposed();
    return {configuredDt:this.effectiveSubstepDt,actualDt:this.world.integrationParameters.dt,
      internalSubsteps:this.config.internalSubsteps,substepCount:this.substepCount};
  }
  getEngineMetadata(): EngineMetadata {
    this.assertNotDisposed();
    const ip = this.world.integrationParameters;
    return {
      engineName: ENGINE_NAME,
      engineVersion: RAPIER.version(),
      config: this.effectiveSubstepDt===this.config.substepDt?this.config:{...this.config,substepDt:this.effectiveSubstepDt},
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
    this.fixedReadback=null;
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
    this.excludedColliderPairs.clear();
    this.colliderExclusionCounts.clear();
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Rapier-specific inspection escape hatch for P0 probes and unit tests.
   */
  getRapierWorld(): RAPIER.World {
    this.assertNotDisposed();
    // External raw topology changes may need the wrapper synchronization.
    this.worldExposed=true;
    this.rigidOnlyStep=false;
    this.fixedReadback=null;
    this.topologyVersion++;
    return this.world;
  }

  getRapierBody(bodyId: string): RAPIER.RigidBody {
    this.assertNotDisposed();
    this.fixedReadback=null;
    return this.getRapierBodyInternal(bodyId);
  }

  getRapierCollider(colliderId: string): RAPIER.Collider {
    const collider = this.lookupCollider(colliderId);
    // The caller can enable contact events at any time, without exposing the whole world.
    this.colliderExposed = true;
    return collider;
  }

  private lookupCollider(colliderId: string): RAPIER.Collider {
    this.assertNotDisposed();
    this.fixedReadback=null;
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
    this.fixedReadback=null;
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
