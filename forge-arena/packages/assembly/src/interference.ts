/**
 * Initial volume interference detection for FORGE ARENA (Design Spec v1.3 Section 5 #3).
 *
 * Pipeline:
 * 1. Broadphase tight world AABB filter (returning exact AABB lower-bound separation on reject).
 * 2. Exact 3D narrowphase separation / minimum translation distance (MTD):
 *    - OBB-OBB: 15-axis SAT.
 *    - OBB-CylinderX & CylinderX-CylinderX:
 *      (a) Deterministic GJK separation test (max 32 iterations, pure arithmetic + Math.sqrt)
 *          using exact OBB and CylinderX support functions -> zero false-positive OVERLAP for
 *          any separated tilted cylinder/box configuration.
 *      (b) When intersecting, support-function minimization over enhanced analytical candidates
 *          (including box-edge vs cap-rim, rim-to-rim, rim-to-side) + precomputed 64-point
 *          Fibonacci sphere table + deterministic tangent-plane refinement.
 * 3. Conservative overlap volume bounds when 0 < MTD <= 0.0005 m:
 *    - Fast AABB intersection upper bound.
 *    - Deterministic adaptive longest-axis binary subdivision in local frame with exact
 *      convex 8-corner inside test and separating-axis outside pruning.
 *    - Unprovable boundary cases are conservatively rejected.
 * 4. Exemption: ONLY the designated nested (sleeve, rod) pair of the same S1 slider unit.
 *    Motor housings have NO exemption; tubes use their outer cylinder (blocking bore inserts).
 *
 * Pure deterministic module: zero DOM, Three.js, Node, trig, or wall-clock dependencies.
 */

import { deterministicHypot } from '@forge-arena/protocol';

import {
  normalizeZero,
  quatConjugate,
  quatRotateVec3,
  quatToMat3,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type Mat3,
  type Quat,
  type ReadonlyQuat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

/** Maximum allowed numerical penetration distance in meters (0.5 mm, Spec 5 #3). */
export const MAX_ALLOWED_PENETRATION_M = 0.0005;

/** Maximum allowed overlap volume ratio relative to min(volA, volB) (0.1%, Spec 5 #3). */
export const MAX_ALLOWED_VOLUME_RATIO = 0.001;

/** Touching tolerance below which shapes are treated as flush/non-penetrating. */
export const TOUCHING_EPS_M = 1e-9;

/** Default maximum subdivision cells for conservative volume integration. */
const DEFAULT_MAX_VOLUME_CELLS = 4096;

/** Maximum GJK iterations for deterministic convex separation proof. */
const GJK_MAX_ITERATIONS = 32;

export interface BoxInterferenceShape {
  readonly kind: 'box';
  /** Half-extents [hx, hy, hz] in local coordinates (m, all > 0). */
  readonly halfExtents: ReadonlyVec3;
}

export interface CylinderXInterferenceShape {
  readonly kind: 'cylinderX';
  /** Half-length along local +X axis (m, > 0). */
  readonly halfLength: number;
  /** Outer circular radius in local YZ plane (m, > 0). */
  readonly radius: number;
}

export type InterferenceShape = BoxInterferenceShape | CylinderXInterferenceShape;

export interface InterferenceCollider {
  readonly id: string;
  readonly partId: string;
  readonly shape: InterferenceShape;
  readonly worldCenter: ReadonlyVec3;
  readonly worldRotation: ReadonlyQuat;
  /** Set on S1 sleeve/rod colliders to identify the sole exempted nested pair. */
  readonly s1JointId?: string;
  readonly s1Role?: 'sleeve' | 'rod';
}

export interface Aabb3 {
  readonly min: Vec3;
  readonly max: Vec3;
}

export interface PairSeparationResult {
  /**
   * Signed separation distance (m):
   * - > 0: strictly separated (exact Euclidean distance or conservative lower bound).
   * - 0: flush / touching.
   * - < 0: penetrating, with `penetrationDepth = -signedSeparation`.
   */
  readonly signedSeparation: number;
  /** Minimum translation distance to separate (>= 0, 0 when touching or separated). */
  readonly penetrationDepth: number;
  /** Unit separating / minimum-overlap axis. */
  readonly axis: Vec3;
}

export interface OverlapVolumeBounds {
  /** Provably contained volume (m^3). */
  readonly lower: number;
  /** Conservative upper bound on overlap volume (m^3). */
  readonly upper: number;
  /** Number of subdivision cells evaluated. */
  readonly cellsEvaluated: number;
}

export type InterferenceRejectReason =
  | 'penetration_exceeded'
  | 'volume_ratio_exceeded'
  | 'volume_unprovable';

export interface PairInterferenceResult {
  readonly colliderA: string;
  readonly colliderB: string;
  readonly partA: string;
  readonly partB: string;
  readonly separated: boolean;
  readonly signedSeparation: number;
  readonly penetrationDepth: number;
  readonly overlapVolumeLower: number;
  readonly overlapVolumeUpper: number;
  readonly minColliderVolume: number;
  readonly volumeRatioLower: number;
  readonly volumeRatioUpper: number;
  readonly allowed: boolean;
  readonly exemptReason?: 's1_nested_pair';
  readonly rejectReason?: InterferenceRejectReason;
}

export interface InitialInterferenceReport {
  readonly violations: PairInterferenceResult[];
  readonly exemptedPairs: PairInterferenceResult[];
  readonly testedPairCount: number;
}

interface PreparedCollider {
  readonly collider: InterferenceCollider;
  readonly rotMat: Mat3;
  readonly axisX: Vec3;
  readonly axisY: Vec3;
  readonly axisZ: Vec3;
  readonly invRot: Quat;
  readonly aabb: Aabb3;
  readonly volume: number;
}

/**
 * Precomputed canonical 64-point Fibonacci sphere unit direction table.
 * Stored as IEEE 754 float64 numeric literals so runtime uses zero trig calls.
 */
const FIBONACCI_SPHERE_DIRS: readonly Vec3[] = [
  [0.17608480733726006, 0.984375, 0.0],
  [-0.22311073318820154, 0.953125, 0.20438770782809604],
  [0.03387636667527373, 0.921875, -0.38600372557254214],
  [0.27668057899237797, 0.890625, 0.360880820470474],
  [-0.5035291840643238, 0.859375, -0.08906722276189095],
  [0.4729615227533923, 0.828125, -0.30085940631762265],
  [-0.1568384393943196, 0.796875, 0.5834311770066409],
  [-0.296495567066451, 0.765625, -0.57088417221442],
  [0.6375586537073917, 0.734375, 0.2328353977766658],
  [-0.657270942922291, 0.703125, 0.27131189057069055],
  [0.3139277056945738, 0.671875, -0.6708452727509833],
  [0.22980628205915257, 0.640625, 0.7326586395458319],
  [-0.6860105272412337, 0.609375, -0.3975571228002394],
  [0.7969168510214679, 0.578125, -0.1751999341695868],
  [-0.48150656533876957, 0.546875, 0.6848935405671901],
  [-0.11010980532366277, 0.515625, -0.8497097681835751],
  [0.6689611871564978, 0.484375, 0.5638011967468403],
  [-0.8906857415156827, 0.453125, 0.03683265175979679],
  [0.6426630271806867, 0.42187500000000006, -0.6395355485584489],
  [-0.042521530715078804, 0.390625, 0.9195673052042719],
  [-0.5979054381466168, 0.359375, -0.7164905417447618],
  [0.9361981733488518, 0.328125, 0.12596414010849727],
  [-0.7838510465201524, 0.296875, 0.545383141694224],
  [0.21159681451541415, 0.265625, -0.940569055126698],
  [0.48333253032559875, 0.23437500000000003, 0.8434797119694428],
  [-0.9328318142586943, 0.203125, -0.2975987914656791],
  [0.8942820818781709, 0.17187500000000003, -0.4131810044116797],
  [-0.38222476698907004, 0.140625, 0.9133065404754042],
  [-0.3364217546663529, 0.109375, -0.9353381807465213],
  [0.8824839190100603, 0.078125, 0.4638088152069185],
  [-0.9659070760328131, 0.046875, 0.25461000539008943],
  [0.5407717140962143, 0.015625, -0.8410242639831756],
  [0.16935549543945927, -0.015625, 0.9854311622530797],
  [-0.7897540927167819, -0.046875, -0.6116299595442433],
  [0.9935396814284653, -0.07812500000000001, -0.08231273171280232],
  [-0.6750052493244947, -0.109375, 0.729660895731282],
  [0.004829801391683505, -0.14062500000000003, -0.990051151402551],
  [0.6618866869707114, -0.171875, 0.7296334682468557],
  [-0.9749744764429643, -0.203125, -0.09036041533640489],
  [0.7743722856595951, -0.234375, -0.5877209563877525],
  [-0.17255385351723249, -0.265625, 0.9485085803572646],
  [-0.5085937894852695, -0.296875, -0.8082064041270729],
  [0.9110404352134207, -0.328125, 0.24967841272553218],
  [-0.8302492360063659, -0.359375, 0.42607020018518765],
  [0.3199986260206788, -0.390625, -0.8631413492122121],
  [0.3418472327362204, -0.42187500000000006, 0.8397392177608406],
  [-0.8055612930008001, -0.453125, -0.3817705300227861],
  [0.8360278347780077, -0.484375, -0.25775631680212285],
  [-0.4332244981219977, -0.515625, 0.7392208016566791],
  [-0.1757751277808731, -0.546875, -0.818554114783267],
  [0.6651993770836362, -0.578125, 0.4725264787316605],
  [-0.7867953829706278, -0.609375, 0.09805679329400425],
  [0.497699465479315, -0.640625, -0.5847177536526527],
  [0.02699220371529747, -0.671875, 0.7401725510403583],
  [-0.49910714050739646, -0.703125, -0.5064654940561399],
  [0.6778584573739476, -0.734375, 0.03465935864398168],
  [-0.4959101352871499, -0.765625, 0.40974564926851953],
  [0.08348071572637865, -0.796875, -0.5983487314909354],
  [0.3178957953001336, -0.828125, 0.4616830597991392],
  [-0.49832414649111745, -0.859375, -0.11466322164887624],
  [0.3956506863211547, -0.890625, -0.2241598621265619],
  [-0.11957042111618797, -0.921875, 0.36857753427073864],
  [-0.12556607825354404, -0.953125, -0.27529237978379434],
  [0.16209996356578596, -0.984375, 0.06877107812860624],
];

/** Check whether two colliders form the sole S1 nested-pair exception (same S1 joint, sleeve vs rod). */
export function isS1NestedPair(a: InterferenceCollider, b: InterferenceCollider): boolean {
  if (a.s1JointId === undefined || b.s1JointId === undefined) {
    return false;
  }
  if (a.s1JointId !== b.s1JointId) {
    return false;
  }
  return (
    (a.s1Role === 'sleeve' && b.s1Role === 'rod') ||
    (a.s1Role === 'rod' && b.s1Role === 'sleeve')
  );
}

/** Compute exact physical collision volume (m^3) of a box or cylinderX shape. */
export function computeColliderVolume(shape: InterferenceShape): number {
  if (shape.kind === 'box') {
    return normalizeZero(
      8 * shape.halfExtents[0] * shape.halfExtents[1] * shape.halfExtents[2],
    );
  }
  return normalizeZero(Math.PI * shape.radius * shape.radius * (2 * shape.halfLength));
}

function tryNormalizeVec3(v: ReadonlyVec3): Vec3 | null {
  const len = vec3Norm(v);
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    return null;
  }
  return [normalizeZero(v[0] / len), normalizeZero(v[1] / len), normalizeZero(v[2] / len)];
}

function prepareCollider(collider: InterferenceCollider): PreparedCollider {
  const rotMat = quatToMat3(collider.worldRotation);
  const axisX: Vec3 = [rotMat[0], rotMat[3], rotMat[6]];
  const axisY: Vec3 = [rotMat[1], rotMat[4], rotMat[7]];
  const axisZ: Vec3 = [rotMat[2], rotMat[5], rotMat[8]];
  const invRot = quatConjugate(collider.worldRotation);
  const aabb = computeColliderAabbFromAxes(collider, axisX, axisY, axisZ);
  const volume = computeColliderVolume(collider.shape);
  return {
    collider,
    rotMat,
    axisX,
    axisY,
    axisZ,
    invRot,
    aabb,
    volume,
  };
}

function computeColliderAabbFromAxes(
  collider: InterferenceCollider,
  axisX: ReadonlyVec3,
  axisY: ReadonlyVec3,
  axisZ: ReadonlyVec3,
): Aabb3 {
  const c = collider.worldCenter;
  let ex: number;
  let ey: number;
  let ez: number;

  if (collider.shape.kind === 'box') {
    const [hx, hy, hz] = collider.shape.halfExtents;
    ex = Math.abs(axisX[0]) * hx + Math.abs(axisY[0]) * hy + Math.abs(axisZ[0]) * hz;
    ey = Math.abs(axisX[1]) * hx + Math.abs(axisY[1]) * hy + Math.abs(axisZ[1]) * hz;
    ez = Math.abs(axisX[2]) * hx + Math.abs(axisY[2]) * hy + Math.abs(axisZ[2]) * hz;
  } else {
    const hl = collider.shape.halfLength;
    const r = collider.shape.radius;
    ex = Math.abs(axisX[0]) * hl + r * Math.sqrt(Math.max(0, 1 - axisX[0] * axisX[0]));
    ey = Math.abs(axisX[1]) * hl + r * Math.sqrt(Math.max(0, 1 - axisX[1] * axisX[1]));
    ez = Math.abs(axisX[2]) * hl + r * Math.sqrt(Math.max(0, 1 - axisX[2] * axisX[2]));
  }

  return {
    min: [normalizeZero(c[0] - ex), normalizeZero(c[1] - ey), normalizeZero(c[2] - ez)],
    max: [normalizeZero(c[0] + ex), normalizeZero(c[1] + ey), normalizeZero(c[2] + ez)],
  };
}

/** Compute tight world-space AABB for a collider. */
export function computeColliderAabb(collider: InterferenceCollider): Aabb3 {
  const m = quatToMat3(collider.worldRotation);
  return computeColliderAabbFromAxes(
    collider,
    [m[0], m[3], m[6]],
    [m[1], m[4], m[7]],
    [m[2], m[5], m[8]],
  );
}

/** Test whether two AABBs overlap (with optional tolerance; eps >= 0 expands test). */
export function aabbsOverlap(a: Aabb3, b: Aabb3, eps = 0): boolean {
  return (
    a.min[0] <= b.max[0] + eps &&
    a.max[0] >= b.min[0] - eps &&
    a.min[1] <= b.max[1] + eps &&
    a.max[1] >= b.min[1] - eps &&
    a.min[2] <= b.max[2] + eps &&
    a.max[2] >= b.min[2] - eps
  );
}

/** Exact minimum Euclidean separation distance between two AABBs (0 if touching/overlapping). */
export function aabbMinimumSeparation(a: Aabb3, b: Aabb3): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return normalizeZero(deterministicHypot(dx, dy, dz));
}

function aabbIntersectionVolume(a: Aabb3, b: Aabb3): number {
  const dx = Math.min(a.max[0], b.max[0]) - Math.max(a.min[0], b.min[0]);
  if (dx <= 0) return 0;
  const dy = Math.min(a.max[1], b.max[1]) - Math.max(a.min[1], b.min[1]);
  if (dy <= 0) return 0;
  const dz = Math.min(a.max[2], b.max[2]) - Math.max(a.min[2], b.min[2]);
  if (dz <= 0) return 0;
  return normalizeZero(dx * dy * dz);
}

/** Support radius of a prepared collider along a unit world axis u. */
function preparedSupportRadius(p: PreparedCollider, u: ReadonlyVec3): number {
  if (p.collider.shape.kind === 'box') {
    const [hx, hy, hz] = p.collider.shape.halfExtents;
    return (
      Math.abs(vec3Dot(u, p.axisX)) * hx +
      Math.abs(vec3Dot(u, p.axisY)) * hy +
      Math.abs(vec3Dot(u, p.axisZ)) * hz
    );
  }
  const hl = p.collider.shape.halfLength;
  const r = p.collider.shape.radius;
  const d = vec3Dot(u, p.axisX);
  const sinTheta = Math.sqrt(Math.max(0, 1 - d * d));
  return Math.abs(d) * hl + r * sinTheta;
}

/** Exact support point on a prepared OBB or CylinderX in world direction `dir`. */
function preparedSupportPoint(p: PreparedCollider, dir: ReadonlyVec3): Vec3 {
  const c = p.collider.worldCenter;
  if (p.collider.shape.kind === 'box') {
    const [hx, hy, hz] = p.collider.shape.halfExtents;
    const sx = vec3Dot(dir, p.axisX) >= 0 ? hx : -hx;
    const sy = vec3Dot(dir, p.axisY) >= 0 ? hy : -hy;
    const sz = vec3Dot(dir, p.axisZ) >= 0 ? hz : -hz;
    return [
      normalizeZero(c[0] + sx * p.axisX[0] + sy * p.axisY[0] + sz * p.axisZ[0]),
      normalizeZero(c[1] + sx * p.axisX[1] + sy * p.axisY[1] + sz * p.axisZ[1]),
      normalizeZero(c[2] + sx * p.axisX[2] + sy * p.axisY[2] + sz * p.axisZ[2]),
    ];
  }
  const hl = p.collider.shape.halfLength;
  const r = p.collider.shape.radius;
  const projX = vec3Dot(dir, p.axisX);
  const sAx = projX >= 0 ? hl : -hl;
  const px = dir[0] - projX * p.axisX[0];
  const py = dir[1] - projX * p.axisX[1];
  const pz = dir[2] - projX * p.axisX[2];
  const pLen = deterministicHypot(px, py, pz);
  const rx = pLen > 1e-15 ? (r * px) / pLen : 0;
  const ry = pLen > 1e-15 ? (r * py) / pLen : 0;
  const rz = pLen > 1e-15 ? (r * pz) / pLen : 0;
  return [
    normalizeZero(c[0] + sAx * p.axisX[0] + rx),
    normalizeZero(c[1] + sAx * p.axisX[1] + ry),
    normalizeZero(c[2] + sAx * p.axisX[2] + rz),
  ];
}

/** Exact support radius of a collider along a unit world axis. */
export function supportRadiusAlongAxis(
  collider: InterferenceCollider,
  unitAxis: ReadonlyVec3,
): number {
  return preparedSupportRadius(prepareCollider(collider), unitAxis);
}

/** Exact signed distance from a point in local coordinates to a box or cylinderX shape. */
function signedDistanceLocal(shape: InterferenceShape, lp: ReadonlyVec3): number {
  if (shape.kind === 'box') {
    const dx = Math.abs(lp[0]) - shape.halfExtents[0];
    const dy = Math.abs(lp[1]) - shape.halfExtents[1];
    const dz = Math.abs(lp[2]) - shape.halfExtents[2];
    const ox = Math.max(dx, 0);
    const oy = Math.max(dy, 0);
    const oz = Math.max(dz, 0);
    const outside = deterministicHypot(ox, oy, oz);
    const inside = Math.min(Math.max(dx, dy, dz), 0);
    return normalizeZero(outside + inside);
  }
  const dx = Math.abs(lp[0]) - shape.halfLength;
  const dr = deterministicHypot(lp[1], lp[2]) - shape.radius;
  const ox = Math.max(dx, 0);
  const or = Math.max(dr, 0);
  const outside = deterministicHypot(ox, or);
  const inside = Math.min(Math.max(dx, dr), 0);
  return normalizeZero(outside + inside);
}

/** Exact signed distance from a world-space point to a collider's surface (< 0 inside, 0 on surface, > 0 outside). */
export function signedDistanceToCollider(
  collider: InterferenceCollider,
  worldPoint: ReadonlyVec3,
): number {
  const rel = vec3Sub(worldPoint, collider.worldCenter);
  const local = quatRotateVec3(quatConjugate(collider.worldRotation), rel);
  return signedDistanceLocal(collider.shape, local);
}

function signedDistancePrepared(p: PreparedCollider, worldPoint: ReadonlyVec3): number {
  const rel = vec3Sub(worldPoint, p.collider.worldCenter);
  const local = quatRotateVec3(p.invRot, rel);
  return signedDistanceLocal(p.collider.shape, local);
}

/** Overlap value along unit axis u: positive = overlapping, <= 0 = separated/touching. */
function axisOverlap(a: PreparedCollider, b: PreparedCollider, d: ReadonlyVec3, u: ReadonlyVec3): number {
  const rA = preparedSupportRadius(a, u);
  const rB = preparedSupportRadius(b, u);
  const dist = Math.abs(vec3Dot(d, u));
  return rA + rB - dist;
}

/** Closest point on segment [p0, p1] to point q. */
function closestPointOnSegment(p0: ReadonlyVec3, p1: ReadonlyVec3, q: ReadonlyVec3): Vec3 {
  const ab = vec3Sub(p1, p0);
  const lenSq = vec3Dot(ab, ab);
  if (lenSq <= 1e-24) {
    return [p0[0], p0[1], p0[2]];
  }
  const t = Math.max(0, Math.min(1, vec3Dot(vec3Sub(q, p0), ab) / lenSq));
  return vec3Add(p0, vec3Scale(ab, t));
}

/** Closest pair of points between segment [a0, a1] and segment [b0, b1]. */
function closestPointsBetweenSegments(
  a0: ReadonlyVec3,
  a1: ReadonlyVec3,
  b0: ReadonlyVec3,
  b1: ReadonlyVec3,
): [Vec3, Vec3] {
  const d1 = vec3Sub(a1, a0);
  const d2 = vec3Sub(b1, b0);
  const r = vec3Sub(a0, b0);
  const a = vec3Dot(d1, d1);
  const e = vec3Dot(d2, d2);
  const f = vec3Dot(d2, r);
  const EPS = 1e-18;

  let s = 0;
  let t = 0;

  if (a <= EPS && e <= EPS) {
    return [[a0[0], a0[1], a0[2]], [b0[0], b0[1], b0[2]]];
  }
  if (a <= EPS) {
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = vec3Dot(d1, r);
    if (e <= EPS) {
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = vec3Dot(d1, d2);
      const denom = a * e - b * b;
      if (denom > EPS) {
        s = Math.max(0, Math.min(1, (b * f - c * e) / denom));
      } else {
        s = 0;
      }
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }

  return [vec3Add(a0, vec3Scale(d1, s)), vec3Add(b0, vec3Scale(d2, t))];
}

// ---------------------------------------------------------------------------
// Deterministic GJK Separation & Distance (pure arithmetic + Math.sqrt)
// ---------------------------------------------------------------------------

interface SimplexClosestResult {
  readonly point: Vec3;
  readonly reduced: Vec3[];
  readonly containsOrigin: boolean;
}

function closestPointOnTriangleToOrigin(a: Vec3, b: Vec3, c: Vec3): SimplexClosestResult {
  const ab = vec3Sub(b, a);
  const ac = vec3Sub(c, a);
  const ao: Vec3 = [-a[0], -a[1], -a[2]];

  const d1 = vec3Dot(ab, ao);
  const d2 = vec3Dot(ac, ao);
  if (d1 <= 0 && d2 <= 0) {
    return { point: a, reduced: [a], containsOrigin: false };
  }

  const bo: Vec3 = [-b[0], -b[1], -b[2]];
  const d3 = vec3Dot(ab, bo);
  const d4 = vec3Dot(ac, bo);
  if (d3 >= 0 && d4 <= d3) {
    return { point: b, reduced: [b], containsOrigin: false };
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return { point: vec3Add(a, vec3Scale(ab, v)), reduced: [a, b], containsOrigin: false };
  }

  const co: Vec3 = [-c[0], -c[1], -c[2]];
  const d5 = vec3Dot(ab, co);
  const d6 = vec3Dot(ac, co);
  if (d6 >= 0 && d5 <= d6) {
    return { point: c, reduced: [c], containsOrigin: false };
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return { point: vec3Add(a, vec3Scale(ac, w)), reduced: [a, c], containsOrigin: false };
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return { point: vec3Add(b, vec3Scale(vec3Sub(c, b), w)), reduced: [b, c], containsOrigin: false };
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const pt = vec3Add(a, vec3Add(vec3Scale(ab, v), vec3Scale(ac, w)));
  return { point: pt, reduced: [a, b, c], containsOrigin: vec3Norm(pt) <= 1e-12 };
}

function closestPointOnTetrahedronToOrigin(
  a: Vec3,
  b: Vec3,
  c: Vec3,
  d: Vec3,
): SimplexClosestResult {
  const faces: readonly [Vec3, Vec3, Vec3, Vec3][] = [
    [a, b, c, d],
    [a, c, d, b],
    [a, d, b, c],
    [b, d, c, a],
  ];

  let allInside = true;
  let bestDistSq = Infinity;
  let bestRes: SimplexClosestResult = { point: [0, 0, 0], reduced: [a, b, c, d], containsOrigin: true };

  for (let i = 0; i < 4; i++) {
    const [p0, p1, p2, opp] = faces[i]!;
    const n = vec3Cross(vec3Sub(p1, p0), vec3Sub(p2, p0));
    const signOpp = vec3Dot(vec3Sub(opp, p0), n);
    const signO = vec3Dot([-p0[0], -p0[1], -p0[2]], n);
    // Origin is strictly outside this face if signO and signOpp have opposite signs
    if (signO * signOpp < -1e-18) {
      allInside = false;
      const tri = closestPointOnTriangleToOrigin(p0, p1, p2);
      const dSq = vec3Dot(tri.point, tri.point);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestRes = tri;
      }
    }
  }

  if (allInside) {
    return { point: [0, 0, 0], reduced: [a, b, c, d], containsOrigin: true };
  }
  return bestRes;
}

function reduceSimplexClosestToOrigin(simplex: Vec3[]): SimplexClosestResult {
  if (simplex.length === 1) {
    const a = simplex[0]!;
    return { point: a, reduced: [a], containsOrigin: vec3Norm(a) <= 1e-12 };
  }
  if (simplex.length === 2) {
    const a = simplex[0]!;
    const b = simplex[1]!;
    const ab = vec3Sub(b, a);
    const lenSq = vec3Dot(ab, ab);
    if (lenSq <= 1e-24) {
      return { point: a, reduced: [a], containsOrigin: vec3Norm(a) <= 1e-12 };
    }
    const t = -vec3Dot(a, ab) / lenSq;
    if (t <= 0) {
      return { point: a, reduced: [a], containsOrigin: vec3Norm(a) <= 1e-12 };
    }
    if (t >= 1) {
      return { point: b, reduced: [b], containsOrigin: vec3Norm(b) <= 1e-12 };
    }
    const pt = vec3Add(a, vec3Scale(ab, t));
    return { point: pt, reduced: [a, b], containsOrigin: vec3Norm(pt) <= 1e-12 };
  }
  if (simplex.length === 3) {
    return closestPointOnTriangleToOrigin(simplex[0]!, simplex[1]!, simplex[2]!);
  }
  return closestPointOnTetrahedronToOrigin(simplex[0]!, simplex[1]!, simplex[2]!, simplex[3]!);
}

/**
 * Deterministic GJK separation test on Minkowski difference A - B.
 * Returns a `PairSeparationResult` with `penetrationDepth = 0` when separation or
 * flush contact is proven, or `null` when the shapes strictly overlap.
 */
function gjkTryProveSeparation(
  a: PreparedCollider,
  b: PreparedCollider,
): PairSeparationResult | null {
  const diff = vec3Sub(a.collider.worldCenter, b.collider.worldCenter);
  let dir = tryNormalizeVec3(diff) ?? [1, 0, 0];

  const minkowskiSupport = (d: ReadonlyVec3): Vec3 => {
    const negD: Vec3 = [-d[0], -d[1], -d[2]];
    return vec3Sub(preparedSupportPoint(a, d), preparedSupportPoint(b, negD));
  };

  let simplex: Vec3[] = [minkowskiSupport(dir)];
  let bestSep = -Infinity;
  let bestAxis: Vec3 = dir;

  for (let iter = 0; iter < GJK_MAX_ITERATIONS; iter++) {
    const res = reduceSimplexClosestToOrigin(simplex);
    if (res.containsOrigin) {
      return null;
    }

    const v = res.point;
    const vNorm = vec3Norm(v);
    if (vNorm <= TOUCHING_EPS_M) {
      return null;
    }

    // Search toward origin: searchDir = -v / ||v||
    const searchDir: Vec3 = [
      normalizeZero(-v[0] / vNorm),
      normalizeZero(-v[1] / vNorm),
      normalizeZero(-v[2] / vNorm),
    ];
    const w = minkowskiSupport(searchDir);

    // Separating plane check: along unit normal u = v / ||v||, every point x in (A - B)
    // satisfies dot(x, u) >= dot(w, u) = -dot(w, searchDir).
    const sepLowerBound = -vec3Dot(w, searchDir);
    if (sepLowerBound > bestSep) {
      bestSep = sepLowerBound;
      bestAxis = [normalizeZero(-searchDir[0]), normalizeZero(-searchDir[1]), normalizeZero(-searchDir[2])];
    }

    // Converged to exact distance between separated convex shapes
    if (vNorm - sepLowerBound <= 1e-11) {
      const signedSep = Math.max(0, sepLowerBound);
      return {
        signedSeparation: signedSep <= TOUCHING_EPS_M ? 0 : normalizeZero(signedSep),
        penetrationDepth: 0,
        axis: bestAxis,
      };
    }

    // Check duplicate vertex to prevent cycling
    let dup = false;
    for (let k = 0; k < res.reduced.length; k++) {
      if (vec3Norm(vec3Sub(w, res.reduced[k]!)) <= 1e-12) {
        dup = true;
        break;
      }
    }
    if (dup) {
      if (bestSep >= -TOUCHING_EPS_M) {
        const signedSep = Math.max(0, bestSep);
        return {
          signedSeparation: signedSep <= TOUCHING_EPS_M ? 0 : normalizeZero(signedSep),
          penetrationDepth: 0,
          axis: bestAxis,
        };
      }
      return null;
    }

    simplex = [...res.reduced, w];
  }

  if (bestSep >= -TOUCHING_EPS_M) {
    const signedSep = Math.max(0, bestSep);
    return {
      signedSeparation: signedSep <= TOUCHING_EPS_M ? 0 : normalizeZero(signedSep),
      penetrationDepth: 0,
      axis: bestAxis,
    };
  }
  return null;
}

/** Exact 15-axis SAT for OBB vs OBB. */
function computeObbObbSeparation(a: PreparedCollider, b: PreparedCollider): PairSeparationResult {
  const d = vec3Sub(b.collider.worldCenter, a.collider.worldCenter);
  const axesA: readonly Vec3[] = [a.axisX, a.axisY, a.axisZ];
  const axesB: readonly Vec3[] = [b.axisX, b.axisY, b.axisZ];

  let minOverlap = Infinity;
  let bestAxis: Vec3 = [1, 0, 0];

  const testAxis = (u: ReadonlyVec3): void => {
    const ov = axisOverlap(a, b, d, u);
    if (ov < minOverlap) {
      minOverlap = ov;
      bestAxis = [u[0], u[1], u[2]];
    }
  };

  for (let i = 0; i < 3; i++) {
    testAxis(axesA[i]!);
  }
  for (let j = 0; j < 3; j++) {
    testAxis(axesB[j]!);
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const c = tryNormalizeVec3(vec3Cross(axesA[i]!, axesB[j]!));
      if (c !== null) {
        testAxis(c);
      }
    }
  }

  const signedSeparation = normalizeZero(-minOverlap);
  const penetrationDepth = minOverlap > TOUCHING_EPS_M ? normalizeZero(minOverlap) : 0;
  return {
    signedSeparation: Math.abs(signedSeparation) <= TOUCHING_EPS_M ? 0 : signedSeparation,
    penetrationDepth,
    axis: bestAxis,
  };
}

/** Construct an orthonormal tangent basis (t1, t2) orthogonal to unit vector u. */
function tangentBasis(u: ReadonlyVec3): [Vec3, Vec3] {
  const ref: Vec3 = Math.abs(u[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const t1 = tryNormalizeVec3(vec3Cross(u, ref)) ?? [0, 0, 1];
  const t2 = vec3Cross(u, t1);
  return [t1, t2];
}

/**
 * Deterministic tangent-plane pattern search on the unit sphere S^2 to minimize
 * `axisOverlap(a, b, d, u)` from a starting unit vector.
 */
function refineAxisOnSphere(
  a: PreparedCollider,
  b: PreparedCollider,
  d: ReadonlyVec3,
  startAxis: ReadonlyVec3,
  startOverlap: number,
): { axis: Vec3; overlap: number } {
  let bestU: Vec3 = [startAxis[0], startAxis[1], startAxis[2]];
  let bestOv = startOverlap;

  const cos45 = Math.SQRT1_2;
  const dirs2D: readonly (readonly [number, number])[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [cos45, cos45],
    [-cos45, cos45],
    [cos45, -cos45],
    [-cos45, -cos45],
  ];

  let step = 0.2;
  for (let iter = 0; iter < 32 && step >= 1e-10; iter++) {
    const [t1, t2] = tangentBasis(bestU);
    let improved = false;
    for (let k = 0; k < dirs2D.length; k++) {
      const [c1, c2] = dirs2D[k]!;
      const candRaw: Vec3 = [
        bestU[0] + step * (c1 * t1[0] + c2 * t2[0]),
        bestU[1] + step * (c1 * t1[1] + c2 * t2[1]),
        bestU[2] + step * (c1 * t1[2] + c2 * t2[2]),
      ];
      const cand = tryNormalizeVec3(candRaw);
      if (cand === null) continue;
      const ov = axisOverlap(a, b, d, cand);
      if (ov < bestOv - 1e-15) {
        bestOv = ov;
        bestU = cand;
        improved = true;
      }
    }
    if (!improved) {
      step *= 0.4;
    }
  }

  return { axis: bestU, overlap: bestOv };
}

/** Nearest point on a cylinder cap rim circle (center `capC`, normal `axis`, radius `r`) to `q`. */
function closestPointOnRim(
  capC: ReadonlyVec3,
  axis: ReadonlyVec3,
  r: number,
  q: ReadonlyVec3,
): Vec3 {
  const rel = vec3Sub(q, capC);
  const perp = vec3Sub(rel, vec3Scale(axis, vec3Dot(rel, axis)));
  const n = tryNormalizeVec3(perp);
  if (n === null) {
    return [capC[0], capC[1], capC[2]];
  }
  return vec3Add(capC, vec3Scale(n, r));
}

/** Collect analytical candidate separating axes for OBB vs CylinderX (including edge-vs-cap-rim). */
function collectObbCylinderCandidates(box: PreparedCollider, cyl: PreparedCollider): Vec3[] {
  const candidates: Vec3[] = [];
  const pushAxis = (v: ReadonlyVec3): void => {
    const n = tryNormalizeVec3(v);
    if (n !== null) candidates.push(n);
  };

  const bAxes: readonly Vec3[] = [box.axisX, box.axisY, box.axisZ];
  const cAxis = cyl.axisX;
  const d = vec3Sub(cyl.collider.worldCenter, box.collider.worldCenter);

  // 1. Box face normals & cylinder axis
  candidates.push(box.axisX, box.axisY, box.axisZ, cAxis);

  // 2. Cross products (cylinder side vs box edges)
  for (let i = 0; i < 3; i++) {
    pushAxis(vec3Cross(cAxis, bAxes[i]!));
  }

  // 3. Center difference and its projection perpendicular to cylinder axis
  pushAxis(d);
  pushAxis(vec3Sub(d, vec3Scale(cAxis, vec3Dot(d, cAxis))));

  // 4. Closest point on box to cylinder axis endpoints and center
  const cylShape = cyl.collider.shape as CylinderXInterferenceShape;
  const boxShape = box.collider.shape as BoxInterferenceShape;
  const [hx, hy, hz] = boxShape.halfExtents;
  const cCenter = cyl.collider.worldCenter;
  const cap0 = vec3Sub(cCenter, vec3Scale(cAxis, cylShape.halfLength));
  const cap1 = vec3Add(cCenter, vec3Scale(cAxis, cylShape.halfLength));

  const clampPointToBoxWorld = (wp: ReadonlyVec3): Vec3 => {
    const local = quatRotateVec3(box.invRot, vec3Sub(wp, box.collider.worldCenter));
    const clamped: Vec3 = [
      Math.max(-hx, Math.min(hx, local[0])),
      Math.max(-hy, Math.min(hy, local[1])),
      Math.max(-hz, Math.min(hz, local[2])),
    ];
    return vec3Add(box.collider.worldCenter, quatRotateVec3(box.collider.worldRotation, clamped));
  };

  for (const pt of [cCenter, cap0, cap1]) {
    const q = clampPointToBoxWorld(pt);
    const diff = vec3Sub(pt, q);
    pushAxis(diff);
    pushAxis(vec3Sub(diff, vec3Scale(cAxis, vec3Dot(diff, cAxis))));
  }

  // 5. All 8 box vertices to cylinder axis segment and both cap rims
  const corners: Vec3[] = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const corner = vec3Add(
          box.collider.worldCenter,
          vec3Add(
            vec3Scale(box.axisX, sx * hx),
            vec3Add(vec3Scale(box.axisY, sy * hy), vec3Scale(box.axisZ, sz * hz)),
          ),
        );
        corners.push(corner);
        const onSeg = closestPointOnSegment(cap0, cap1, corner);
        const diff = vec3Sub(onSeg, corner);
        pushAxis(diff);
        pushAxis(vec3Sub(diff, vec3Scale(cAxis, vec3Dot(diff, cAxis))));
        for (const cap of [cap0, cap1]) {
          const rimPt = closestPointOnRim(cap, cAxis, cylShape.radius, corner);
          pushAxis(vec3Sub(rimPt, corner));
        }
      }
    }
  }

  // 6. All 12 box edges vs cylinder axis segment and both cap rims (H-01)
  const edgePairs: readonly (readonly [number, number])[] = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  for (let e = 0; e < edgePairs.length; e++) {
    const [i0, i1] = edgePairs[e]!;
    const e0 = corners[i0]!;
    const e1 = corners[i1]!;
    const [pe, ps] = closestPointsBetweenSegments(e0, e1, cap0, cap1);
    const segDiff = vec3Sub(ps, pe);
    pushAxis(segDiff);
    pushAxis(vec3Sub(segDiff, vec3Scale(cAxis, vec3Dot(segDiff, cAxis))));

    for (const cap of [cap0, cap1]) {
      const p0Proj = vec3Sub(e0, vec3Scale(cAxis, vec3Dot(vec3Sub(e0, cap), cAxis)));
      const p1Proj = vec3Sub(e1, vec3Scale(cAxis, vec3Dot(vec3Sub(e1, cap), cAxis)));
      const closestProj = closestPointOnSegment(p0Proj, p1Proj, cap);
      const rimPt = closestPointOnRim(cap, cAxis, cylShape.radius, closestProj);
      const edgePt = closestPointOnSegment(e0, e1, rimPt);
      pushAxis(vec3Sub(rimPt, edgePt));
    }
  }

  return candidates;
}

/** Collect analytical candidate separating axes for CylinderX vs CylinderX (including rim-rim & rim-side). */
function collectCylinderCylinderCandidates(a: PreparedCollider, b: PreparedCollider): Vec3[] {
  const candidates: Vec3[] = [];
  const pushAxis = (v: ReadonlyVec3): void => {
    const n = tryNormalizeVec3(v);
    if (n !== null) candidates.push(n);
  };

  const shapeA = a.collider.shape as CylinderXInterferenceShape;
  const shapeB = b.collider.shape as CylinderXInterferenceShape;
  const axA = a.axisX;
  const axB = b.axisX;
  const d = vec3Sub(b.collider.worldCenter, a.collider.worldCenter);

  candidates.push(axA, axB);
  pushAxis(vec3Cross(axA, axB));
  pushAxis(d);
  pushAxis(vec3Sub(d, vec3Scale(axA, vec3Dot(d, axA))));
  pushAxis(vec3Sub(d, vec3Scale(axB, vec3Dot(d, axB))));

  const a0 = vec3Sub(a.collider.worldCenter, vec3Scale(axA, shapeA.halfLength));
  const a1 = vec3Add(a.collider.worldCenter, vec3Scale(axA, shapeA.halfLength));
  const b0 = vec3Sub(b.collider.worldCenter, vec3Scale(axB, shapeB.halfLength));
  const b1 = vec3Add(b.collider.worldCenter, vec3Scale(axB, shapeB.halfLength));

  const [pa, pb] = closestPointsBetweenSegments(a0, a1, b0, b1);
  const segDiff = vec3Sub(pb, pa);
  pushAxis(segDiff);
  pushAxis(vec3Sub(segDiff, vec3Scale(axA, vec3Dot(segDiff, axA))));
  pushAxis(vec3Sub(segDiff, vec3Scale(axB, vec3Dot(segDiff, axB))));

  // Cap-to-segment and rim-to-side (H-01)
  for (const capA of [a0, a1]) {
    const qB = closestPointOnSegment(b0, b1, capA);
    pushAxis(vec3Sub(qB, capA));
    const rimA = closestPointOnRim(capA, axA, shapeA.radius, qB);
    const qB2 = closestPointOnSegment(b0, b1, rimA);
    const diff = vec3Sub(qB2, rimA);
    pushAxis(diff);
    pushAxis(vec3Sub(diff, vec3Scale(axB, vec3Dot(diff, axB))));
  }
  for (const capB of [b0, b1]) {
    const qA = closestPointOnSegment(a0, a1, capB);
    pushAxis(vec3Sub(capB, qA));
    const rimB = closestPointOnRim(capB, axB, shapeB.radius, qA);
    const qA2 = closestPointOnSegment(a0, a1, rimB);
    const diff = vec3Sub(rimB, qA2);
    pushAxis(diff);
    pushAxis(vec3Sub(diff, vec3Scale(axA, vec3Dot(diff, axA))));
  }

  // Rim-to-rim (H-01)
  for (const capA of [a0, a1]) {
    for (const capB of [b0, b1]) {
      const rimA = closestPointOnRim(capA, axA, shapeA.radius, capB);
      const rimB = closestPointOnRim(capB, axB, shapeB.radius, rimA);
      pushAxis(vec3Sub(rimB, rimA));
    }
  }

  return candidates;
}

/** Support-function minimization for any pair involving a cylinderX. */
function computeConvexSupportSeparation(
  a: PreparedCollider,
  b: PreparedCollider,
  analyticalCandidates: readonly Vec3[],
): PairSeparationResult {
  // First run exact deterministic GJK separation test: guarantees zero false-positive
  // OVERLAP for any separated or flush-touching tilted cylinder/box pair (H-01).
  const gjkSep = gjkTryProveSeparation(a, b);
  if (gjkSep !== null) {
    return gjkSep;
  }

  const d = vec3Sub(b.collider.worldCenter, a.collider.worldCenter);

  const top: Array<{ axis: Vec3; overlap: number }> = [];
  const consider = (u: ReadonlyVec3): void => {
    const ov = axisOverlap(a, b, d, u);
    for (let i = 0; i < top.length; i++) {
      if (Math.abs(vec3Dot(top[i]!.axis, u)) > 0.995) {
        if (ov < top[i]!.overlap) {
          top[i] = { axis: [u[0], u[1], u[2]], overlap: ov };
        }
        return;
      }
    }
    if (top.length < 4) {
      top.push({ axis: [u[0], u[1], u[2]], overlap: ov });
    } else {
      let worstIdx = 0;
      for (let i = 1; i < top.length; i++) {
        if (top[i]!.overlap > top[worstIdx]!.overlap) {
          worstIdx = i;
        }
      }
      if (ov < top[worstIdx]!.overlap) {
        top[worstIdx] = { axis: [u[0], u[1], u[2]], overlap: ov };
      }
    }
  };

  for (let i = 0; i < analyticalCandidates.length; i++) {
    consider(analyticalCandidates[i]!);
  }
  for (let i = 0; i < FIBONACCI_SPHERE_DIRS.length; i++) {
    consider(FIBONACCI_SPHERE_DIRS[i]!);
  }

  let bestAxis: Vec3 = top[0]?.axis ?? [1, 0, 0];
  let bestOv = top[0]?.overlap ?? Infinity;

  for (let i = 0; i < top.length; i++) {
    const refined = refineAxisOnSphere(a, b, d, top[i]!.axis, top[i]!.overlap);
    if (refined.overlap < bestOv) {
      bestOv = refined.overlap;
      bestAxis = refined.axis;
    }
  }

  const signedSeparation = normalizeZero(-bestOv);
  const penetrationDepth = bestOv > TOUCHING_EPS_M ? normalizeZero(bestOv) : 0;
  return {
    signedSeparation: Math.abs(signedSeparation) <= TOUCHING_EPS_M ? 0 : signedSeparation,
    penetrationDepth,
    axis: bestAxis,
  };
}

function computePreparedSeparation(a: PreparedCollider, b: PreparedCollider): PairSeparationResult {
  if (a.collider.shape.kind === 'box' && b.collider.shape.kind === 'box') {
    return computeObbObbSeparation(a, b);
  }
  if (a.collider.shape.kind === 'box' && b.collider.shape.kind === 'cylinderX') {
    return computeConvexSupportSeparation(a, b, collectObbCylinderCandidates(a, b));
  }
  if (a.collider.shape.kind === 'cylinderX' && b.collider.shape.kind === 'box') {
    return computeConvexSupportSeparation(b, a, collectObbCylinderCandidates(b, a));
  }
  return computeConvexSupportSeparation(a, b, collectCylinderCylinderCandidates(a, b));
}

/**
 * Compute exact signed separation and minimum translation distance (MTD)
 * between two 3D colliders (box or cylinderX).
 */
export function computePairSeparation(
  a: InterferenceCollider,
  b: InterferenceCollider,
): PairSeparationResult {
  return computePreparedSeparation(prepareCollider(a), prepareCollider(b));
}

interface SubdivCell {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly vol: number;
}

/**
 * Conservative upper & lower bounds on intersection volume Vol(A ∩ B)
 * using deterministic adaptive longest-axis binary subdivision in the
 * local frame of the smaller-volume collider.
 */
function computeConservativeOverlapVolumeBounds(
  a: PreparedCollider,
  b: PreparedCollider,
  minVol: number,
  maxCells: number = DEFAULT_MAX_VOLUME_CELLS,
): OverlapVolumeBounds {
  const worldAabbVol = aabbIntersectionVolume(a.aabb, b.aabb);
  if (worldAabbVol <= 0) {
    return { lower: 0, upper: 0, cellsEvaluated: 0 };
  }
  if (worldAabbVol / minVol <= MAX_ALLOWED_VOLUME_RATIO) {
    return { lower: 0, upper: worldAabbVol, cellsEvaluated: 0 };
  }

  const primary =
    a.volume < b.volume || (a.volume === b.volume && a.collider.shape.kind === 'box') ? a : b;
  const secondary = primary === a ? b : a;

  const pLocalHalf: Vec3 =
    primary.collider.shape.kind === 'box'
      ? [
          primary.collider.shape.halfExtents[0],
          primary.collider.shape.halfExtents[1],
          primary.collider.shape.halfExtents[2],
        ]
      : [
          primary.collider.shape.halfLength,
          primary.collider.shape.radius,
          primary.collider.shape.radius,
        ];

  const relCenter = quatRotateVec3(
    primary.invRot,
    vec3Sub(secondary.collider.worldCenter, primary.collider.worldCenter),
  );
  const secR0 = preparedSupportRadius(secondary, primary.axisX);
  const secR1 = preparedSupportRadius(secondary, primary.axisY);
  const secR2 = preparedSupportRadius(secondary, primary.axisZ);

  const rootMinX = Math.max(-pLocalHalf[0], relCenter[0] - secR0);
  const rootMaxX = Math.min(pLocalHalf[0], relCenter[0] + secR0);
  const rootMinY = Math.max(-pLocalHalf[1], relCenter[1] - secR1);
  const rootMaxY = Math.min(pLocalHalf[1], relCenter[1] + secR1);
  const rootMinZ = Math.max(-pLocalHalf[2], relCenter[2] - secR2);
  const rootMaxZ = Math.min(pLocalHalf[2], relCenter[2] + secR2);

  if (rootMaxX <= rootMinX || rootMaxY <= rootMinY || rootMaxZ <= rootMinZ) {
    return { lower: 0, upper: 0, cellsEvaluated: 0 };
  }

  const rootVol = (rootMaxX - rootMinX) * (rootMaxY - rootMinY) * (rootMaxZ - rootMinZ);
  const initialUpper = Math.min(worldAabbVol, rootVol);
  if (initialUpper / minVol <= MAX_ALLOWED_VOLUME_RATIO) {
    return { lower: 0, upper: normalizeZero(initialUpper), cellsEvaluated: 0 };
  }

  const primaryIsBox = primary.collider.shape.kind === 'box';
  const primaryCenter = primary.collider.worldCenter;
  const primaryRot = primary.collider.worldRotation;

  const localToWorld = (lx: number, ly: number, lz: number): Vec3 => {
    const rotated = quatRotateVec3(primaryRot, [lx, ly, lz]);
    return [
      primaryCenter[0] + rotated[0],
      primaryCenter[1] + rotated[1],
      primaryCenter[2] + rotated[2],
    ];
  };

  const classifyCell = (cell: SubdivCell): 'inside' | 'outside' | 'boundary' => {
    const cx = 0.5 * (cell.minX + cell.maxX);
    const cy = 0.5 * (cell.minY + cell.maxY);
    const cz = 0.5 * (cell.minZ + cell.maxZ);
    const hx = 0.5 * (cell.maxX - cell.minX);
    const hy = 0.5 * (cell.maxY - cell.minY);
    const hz = 0.5 * (cell.maxZ - cell.minZ);
    const diagR = deterministicHypot(hx, hy, hz);

    if (!primaryIsBox) {
      const sdP = signedDistanceLocal(primary.collider.shape, [cx, cy, cz]);
      if (sdP > diagR + 1e-12) {
        return 'outside';
      }
    }

    const worldCenter = localToWorld(cx, cy, cz);
    const sdS = signedDistancePrepared(secondary, worldCenter);
    if (sdS > diagR + 1e-12) {
      return 'outside';
    }

    const dCell = vec3Sub(secondary.collider.worldCenter, worldCenter);
    const secAxes: readonly Vec3[] =
      secondary.collider.shape.kind === 'box'
        ? [secondary.axisX, secondary.axisY, secondary.axisZ]
        : [secondary.axisX];
    for (let i = 0; i < secAxes.length; i++) {
      const u = secAxes[i]!;
      const rCell =
        Math.abs(vec3Dot(u, primary.axisX)) * hx +
        Math.abs(vec3Dot(u, primary.axisY)) * hy +
        Math.abs(vec3Dot(u, primary.axisZ)) * hz;
      const rSec = preparedSupportRadius(secondary, u);
      if (Math.abs(vec3Dot(dCell, u)) > rCell + rSec + 1e-12) {
        return 'outside';
      }
    }

    const xs = [cell.minX, cell.maxX];
    const ys = [cell.minY, cell.maxY];
    const zs = [cell.minZ, cell.maxZ];
    let allInside = true;
    for (let ix = 0; ix < 2 && allInside; ix++) {
      for (let iy = 0; iy < 2 && allInside; iy++) {
        for (let iz = 0; iz < 2 && allInside; iz++) {
          const lx = xs[ix]!;
          const ly = ys[iy]!;
          const lz = zs[iz]!;
          if (!primaryIsBox && signedDistanceLocal(primary.collider.shape, [lx, ly, lz]) > 1e-12) {
            allInside = false;
            break;
          }
          const wp = localToWorld(lx, ly, lz);
          if (signedDistancePrepared(secondary, wp) > 1e-12) {
            allInside = false;
            break;
          }
        }
      }
    }
    if (allInside) {
      return 'inside';
    }

    return 'boundary';
  };

  const heap: SubdivCell[] = [];
  const pushHeap = (cell: SubdivCell): void => {
    heap.push(cell);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent]!.vol >= heap[i]!.vol) break;
      const tmp = heap[parent]!;
      heap[parent] = heap[i]!;
      heap[i] = tmp;
      i = parent;
    }
  };
  const popHeap = (): SubdivCell => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      while (true) {
        const left = 2 * i + 1;
        const right = 2 * i + 2;
        let largest = i;
        if (left < heap.length && heap[left]!.vol > heap[largest]!.vol) largest = left;
        if (right < heap.length && heap[right]!.vol > heap[largest]!.vol) largest = right;
        if (largest === i) break;
        const tmp = heap[i]!;
        heap[i] = heap[largest]!;
        heap[largest] = tmp;
        i = largest;
      }
    }
    return top;
  };

  let volInside = 0;
  let volQueued = 0;
  let cellsEvaluated = 0;

  const rootCell: SubdivCell = {
    minX: rootMinX,
    maxX: rootMaxX,
    minY: rootMinY,
    maxY: rootMaxY,
    minZ: rootMinZ,
    maxZ: rootMaxZ,
    vol: rootVol,
  };

  const rootCls = classifyCell(rootCell);
  cellsEvaluated = 1;
  if (rootCls === 'inside') {
    return { lower: normalizeZero(rootVol), upper: normalizeZero(rootVol), cellsEvaluated };
  }
  if (rootCls === 'outside') {
    return { lower: 0, upper: 0, cellsEvaluated };
  }
  pushHeap(rootCell);
  volQueued = rootVol;

  const targetVolLimit = MAX_ALLOWED_VOLUME_RATIO * minVol;

  while (heap.length > 0 && cellsEvaluated < maxCells) {
    if (volInside + volQueued <= targetVolLimit) {
      break;
    }
    if (volInside > targetVolLimit) {
      break;
    }

    const cell = popHeap();
    volQueued = Math.max(0, volQueued - cell.vol);

    const dx = cell.maxX - cell.minX;
    const dy = cell.maxY - cell.minY;
    const dz = cell.maxZ - cell.minZ;

    let c1: SubdivCell;
    let c2: SubdivCell;
    const halfVol = 0.5 * cell.vol;

    if (dx >= dy && dx >= dz) {
      const mid = 0.5 * (cell.minX + cell.maxX);
      c1 = { ...cell, maxX: mid, vol: halfVol };
      c2 = { ...cell, minX: mid, vol: halfVol };
    } else if (dy >= dz) {
      const mid = 0.5 * (cell.minY + cell.maxY);
      c1 = { ...cell, maxY: mid, vol: halfVol };
      c2 = { ...cell, minY: mid, vol: halfVol };
    } else {
      const mid = 0.5 * (cell.minZ + cell.maxZ);
      c1 = { ...cell, maxZ: mid, vol: halfVol };
      c2 = { ...cell, minZ: mid, vol: halfVol };
    }

    for (const child of [c1, c2]) {
      cellsEvaluated++;
      const cls = classifyCell(child);
      if (cls === 'inside') {
        volInside += child.vol;
      } else if (cls === 'boundary') {
        pushHeap(child);
        volQueued += child.vol;
      }
    }
  }

  const lower = normalizeZero(volInside);
  const upper = normalizeZero(Math.min(worldAabbVol, volInside + volQueued));
  return { lower, upper, cellsEvaluated };
}

/**
 * Evaluate initial interference between a pair of colliders per Spec Section 5 #3.
 */
export function evaluatePairInterference(
  colliderA: InterferenceCollider,
  colliderB: InterferenceCollider,
  options?: { readonly ignoreS1Exemption?: boolean; readonly maxVolumeCells?: number },
): PairInterferenceResult {
  const [first, second] =
    colliderA.id <= colliderB.id ? [colliderA, colliderB] : [colliderB, colliderA];

  const volA = computeColliderVolume(first.shape);
  const volB = computeColliderVolume(second.shape);
  const minVol = Math.min(volA, volB);

  if (!options?.ignoreS1Exemption && isS1NestedPair(first, second)) {
    return {
      colliderA: first.id,
      colliderB: second.id,
      partA: first.partId,
      partB: second.partId,
      separated: false,
      signedSeparation: 0,
      penetrationDepth: 0,
      overlapVolumeLower: 0,
      overlapVolumeUpper: 0,
      minColliderVolume: minVol,
      volumeRatioLower: 0,
      volumeRatioUpper: 0,
      allowed: true,
      exemptReason: 's1_nested_pair',
    };
  }

  const pA = prepareCollider(first);
  const pB = prepareCollider(second);

  // Broadphase AABB reject: return exact AABB minimum separation lower bound (L-03)
  if (!aabbsOverlap(pA.aabb, pB.aabb, TOUCHING_EPS_M)) {
    return {
      colliderA: first.id,
      colliderB: second.id,
      partA: first.partId,
      partB: second.partId,
      separated: true,
      signedSeparation: aabbMinimumSeparation(pA.aabb, pB.aabb),
      penetrationDepth: 0,
      overlapVolumeLower: 0,
      overlapVolumeUpper: 0,
      minColliderVolume: minVol,
      volumeRatioLower: 0,
      volumeRatioUpper: 0,
      allowed: true,
    };
  }

  const sep = computePreparedSeparation(pA, pB);

  // Separated or flush touching (distance >= 0, penetration === 0) => strictly legal!
  if (sep.penetrationDepth <= TOUCHING_EPS_M) {
    return {
      colliderA: first.id,
      colliderB: second.id,
      partA: first.partId,
      partB: second.partId,
      separated: true,
      signedSeparation: sep.signedSeparation,
      penetrationDepth: 0,
      overlapVolumeLower: 0,
      overlapVolumeUpper: 0,
      minColliderVolume: minVol,
      volumeRatioLower: 0,
      volumeRatioUpper: 0,
      allowed: true,
    };
  }

  // Penetration strictly exceeds 0.5 mm => immediate rejection
  if (sep.penetrationDepth > MAX_ALLOWED_PENETRATION_M + 1e-12) {
    const aabbVol = aabbIntersectionVolume(pA.aabb, pB.aabb);
    const upperRatio = minVol > 0 ? normalizeZero(aabbVol / minVol) : Infinity;
    return {
      colliderA: first.id,
      colliderB: second.id,
      partA: first.partId,
      partB: second.partId,
      separated: false,
      signedSeparation: sep.signedSeparation,
      penetrationDepth: sep.penetrationDepth,
      overlapVolumeLower: 0,
      overlapVolumeUpper: aabbVol,
      minColliderVolume: minVol,
      volumeRatioLower: 0,
      volumeRatioUpper: upperRatio,
      allowed: false,
      rejectReason: 'penetration_exceeded',
    };
  }

  // 0 < penetration <= 0.5 mm: require conservative proof that overlapVolume / minVol <= 0.001
  const volBounds = computeConservativeOverlapVolumeBounds(
    pA,
    pB,
    minVol,
    options?.maxVolumeCells ?? DEFAULT_MAX_VOLUME_CELLS,
  );
  const ratioLower = minVol > 0 ? normalizeZero(volBounds.lower / minVol) : Infinity;
  const ratioUpper = minVol > 0 ? normalizeZero(volBounds.upper / minVol) : Infinity;

  if (ratioUpper <= MAX_ALLOWED_VOLUME_RATIO + 1e-12) {
    return {
      colliderA: first.id,
      colliderB: second.id,
      partA: first.partId,
      partB: second.partId,
      separated: false,
      signedSeparation: sep.signedSeparation,
      penetrationDepth: sep.penetrationDepth,
      overlapVolumeLower: volBounds.lower,
      overlapVolumeUpper: volBounds.upper,
      minColliderVolume: minVol,
      volumeRatioLower: ratioLower,
      volumeRatioUpper: ratioUpper,
      allowed: true,
    };
  }

  const rejectReason: InterferenceRejectReason =
    ratioLower > MAX_ALLOWED_VOLUME_RATIO + 1e-12
      ? 'volume_ratio_exceeded'
      : 'volume_unprovable';

  return {
    colliderA: first.id,
    colliderB: second.id,
    partA: first.partId,
    partB: second.partId,
    separated: false,
    signedSeparation: sep.signedSeparation,
    penetrationDepth: sep.penetrationDepth,
    overlapVolumeLower: volBounds.lower,
    overlapVolumeUpper: volBounds.upper,
    minColliderVolume: minVol,
    volumeRatioLower: ratioLower,
    volumeRatioUpper: ratioUpper,
    allowed: false,
    rejectReason,
  };
}

/**
 * Run broadphase AABB + narrowphase 3D interference check across all collider pairs.
 * Returns violations and exempted pairs in deterministic lexicographic order.
 */
export function checkInitialInterference(
  colliders: readonly InterferenceCollider[],
): InitialInterferenceReport {
  const sorted = [...colliders].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const prepared = sorted.map(prepareCollider);

  const violations: PairInterferenceResult[] = [];
  const exemptedPairs: PairInterferenceResult[] = [];
  let testedPairCount = 0;

  for (let i = 0; i < prepared.length; i++) {
    const pA = prepared[i]!;
    for (let j = i + 1; j < prepared.length; j++) {
      const pB = prepared[j]!;

      if (isS1NestedPair(pA.collider, pB.collider)) {
        exemptedPairs.push({
          colliderA: pA.collider.id,
          colliderB: pB.collider.id,
          partA: pA.collider.partId,
          partB: pB.collider.partId,
          separated: false,
          signedSeparation: 0,
          penetrationDepth: 0,
          overlapVolumeLower: 0,
          overlapVolumeUpper: 0,
          minColliderVolume: Math.min(pA.volume, pB.volume),
          volumeRatioLower: 0,
          volumeRatioUpper: 0,
          allowed: true,
          exemptReason: 's1_nested_pair',
        });
        continue;
      }

      if (!aabbsOverlap(pA.aabb, pB.aabb, TOUCHING_EPS_M)) {
        continue;
      }

      testedPairCount++;
      const res = evaluatePairInterference(pA.collider, pB.collider);
      if (!res.allowed) {
        violations.push(res);
      }
    }
  }

  return {
    violations,
    exemptedPairs,
    testedPairCount,
  };
}
