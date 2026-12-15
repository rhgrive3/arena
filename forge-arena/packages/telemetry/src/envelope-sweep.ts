/**
 * FORGE ARENA — Pure Algebraic Swept Envelope & World Support Geometry
 * (Design Spec v1.3 Sections 8.1, 8.2, PH23)
 *
 * Strictly deterministic, pure algebraic geometry:
 * - ZERO Math.sin / cos / tan / asin / acos / atan / atan2
 * - ZERO DOM, Three.js, Node builtins, wall-clock time, or Math.random
 */

import {
  normalizeZero,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  type Quat,
  type ReadonlyQuat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';
import type { CourseLimits } from '@forge-arena/tracks';
import type { BodyKinematicState, EvaluatorColliderSpec } from './types';

export interface ColliderWorldSupport {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  /** Longitudinal support along s = -Z. */
  readonly minS: number;
  readonly maxS: number;
}

export interface SweptIntervalEvaluation {
  readonly outOfBounds: boolean;
  readonly envelopeViolated: boolean;
  readonly fellBelowPlane: boolean;
  readonly maxDynamicRadiusM: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minS: number;
  readonly maxS: number;
  readonly maxY: number;
}

export type ComResult =
  | { readonly ok: true; readonly com: Vec3; readonly totalMassKg: number }
  | { readonly ok: false; readonly reason: string };

interface BodyPose {
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
}

const BOX_SIGNS: readonly (readonly [number, number, number])[] = [
  [-1, -1, -1],
  [-1, -1, 1],
  [-1, 1, -1],
  [-1, 1, 1],
  [1, -1, -1],
  [1, -1, 1],
  [1, 1, -1],
  [1, 1, 1],
];

const IDENTITY_POSE: BodyPose = {
  position: [0, 0, 0],
  rotation: [0, 0, 0, 1],
};

const ZERO_POINT: ReadonlyVec3 = [0, 0, 0];

function isFiniteVec3(v: ReadonlyVec3): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

function isFiniteQuat(q: ReadonlyQuat): boolean {
  return (
    Number.isFinite(q[0]) &&
    Number.isFinite(q[1]) &&
    Number.isFinite(q[2]) &&
    Number.isFinite(q[3])
  );
}

/**
 * Non-throwing mass-weighted COM computation across all dynamic rigid bodies (Spec 8.1).
 * Returns `{ ok: false, reason }` if any mass/position is non-finite, mass < 0, or total mass <= 0.
 */
export function tryComputeMachineCom(bodies: readonly BodyKinematicState[]): ComResult {
  if (bodies.length === 0) {
    return { ok: false, reason: 'Empty dynamic body list' };
  }

  let totalMass = 0;
  let wx = 0;
  let wy = 0;
  let wz = 0;

  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i]!;
    const m = body.massKg;
    if (!Number.isFinite(m) || m < 0) {
      return { ok: false, reason: `Invalid body mass at bodyIndex ${body.bodyIndex}: ${String(m)}` };
    }
    const p = body.position;
    if (!isFiniteVec3(p)) {
      return { ok: false, reason: `Non-finite body position at bodyIndex ${body.bodyIndex}` };
    }
    totalMass += m;
    wx += m * p[0];
    wy += m * p[1];
    wz += m * p[2];
  }

  if (!(totalMass > 0) || !Number.isFinite(totalMass)) {
    return { ok: false, reason: `Non-positive or non-finite total mass: ${String(totalMass)}` };
  }

  const cx = wx / totalMass;
  const cy = wy / totalMass;
  const cz = wz / totalMass;
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) {
    return { ok: false, reason: 'Non-finite COM result' };
  }

  return {
    ok: true,
    com: [normalizeZero(cx), normalizeZero(cy), normalizeZero(cz)],
    totalMassKg: normalizeZero(totalMass),
  };
}

/**
 * Compute mass-weighted COM across all dynamic rigid bodies (Spec 8.1).
 * Throws RangeError if total mass <= 0 or any mass/position value is non-finite.
 */
export function computeMachineCom(bodies: readonly BodyKinematicState[]): Vec3 {
  const result = tryComputeMachineCom(bodies);
  if (!result.ok) {
    throw new RangeError(result.reason);
  }
  return result.com;
}

/**
 * Compute world-space center and normalized world rotation of a collider attached to a body pose.
 */
function computeColliderWorldTransform(
  pose: BodyPose,
  collider: EvaluatorColliderSpec,
): { readonly center: Vec3; readonly worldRot: Quat } {
  const bodyRot = quatNormalize(pose.rotation);
  const rotatedLocal = quatRotateVec3(bodyRot, collider.localPosition);
  const center: Vec3 = [
    normalizeZero(pose.position[0] + rotatedLocal[0]),
    normalizeZero(pose.position[1] + rotatedLocal[1]),
    normalizeZero(pose.position[2] + rotatedLocal[2]),
  ];
  const worldRot = quatNormalize(quatMultiply(bodyRot, collider.localRotation));
  return { center, worldRot };
}

/**
 * Rotate unit local X axis [1, 0, 0] by a unit quaternion [x, y, z, w].
 * Pure algebraic first column of rotation matrix.
 */
function rotateLocalXAxis(q: ReadonlyQuat): Vec3 {
  const x = q[0];
  const y = q[1];
  const z = q[2];
  const w = q[3];
  return [
    normalizeZero(1 - 2 * (y * y + z * z)),
    normalizeZero(2 * (x * y + w * z)),
    normalizeZero(2 * (x * z - w * y)),
  ];
}

function computeColliderWorldSupportFromPose(
  pose: BodyPose,
  collider: EvaluatorColliderSpec,
  transform: {center: ReadonlyVec3; worldRot: Quat} = computeColliderWorldTransform(pose, collider),
): ColliderWorldSupport {
  const { center, worldRot } = transform;
  const cx = center[0];
  const cy = center[1];
  const cz = center[2];
  const cs = normalizeZero(-cz);
  const shape = collider.shape;

  switch (shape.kind) {
    case 'sphere': {
      const r = shape.radius;
      if (!Number.isFinite(r) || r < 0) {
        throw new RangeError(`Invalid sphere radius: ${String(r)}`);
      }
      return {
        minX: normalizeZero(cx - r),
        maxX: normalizeZero(cx + r),
        minY: normalizeZero(cy - r),
        maxY: normalizeZero(cy + r),
        minS: normalizeZero(cs - r),
        maxS: normalizeZero(cs + r),
      };
    }

    case 'cylinderX': {
      const halfLength = shape.halfLength;
      const radius = shape.radius;
      if (!Number.isFinite(halfLength) || halfLength < 0 || !Number.isFinite(radius) || radius < 0) {
        throw new RangeError(
          `Invalid cylinderX dimensions: halfLength=${String(halfLength)}, radius=${String(radius)}`,
        );
      }
      const axis = rotateLocalXAxis(worldRot);
      const ax = axis[0];
      const ay = axis[1];
      const az = axis[2];

      // Exact analytical support along world axis dir:
      // |dot(axisWorld, dir)| * halfLength + sqrt(max(0, 1 - dot(axisWorld, dir)^2)) * radius
      // Using sum of squares of orthogonal components avoids sqrt(eps) cancellation when |dot| ~= 1.
      const extX = Math.abs(ax) * halfLength + Math.sqrt(ay * ay + az * az) * radius;
      const extY = Math.abs(ay) * halfLength + Math.sqrt(ax * ax + az * az) * radius;
      const extS = Math.abs(az) * halfLength + Math.sqrt(ax * ax + ay * ay) * radius;

      return {
        minX: normalizeZero(cx - extX),
        maxX: normalizeZero(cx + extX),
        minY: normalizeZero(cy - extY),
        maxY: normalizeZero(cy + extY),
        minS: normalizeZero(cs - extS),
        maxS: normalizeZero(cs + extS),
      };
    }

    case 'box': {
      const hx = shape.halfExtents[0];
      const hy = shape.halfExtents[1];
      const hz = shape.halfExtents[2];
      if (
        !Number.isFinite(hx) ||
        hx < 0 ||
        !Number.isFinite(hy) ||
        hy < 0 ||
        !Number.isFinite(hz) ||
        hz < 0
      ) {
        throw new RangeError('Invalid box halfExtents');
      }

      let minX = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let minS = Number.POSITIVE_INFINITY;
      let maxS = Number.NEGATIVE_INFINITY;

      for (let i = 0; i < BOX_SIGNS.length; i++) {
        const signs = BOX_SIGNS[i]!;
        const rotated = quatRotateVec3(worldRot, [signs[0] * hx, signs[1] * hy, signs[2] * hz]);
        const vx = cx + rotated[0];
        const vy = cy + rotated[1];
        const vs = -(cz + rotated[2]);
        if (vx < minX) minX = vx;
        if (vx > maxX) maxX = vx;
        if (vy < minY) minY = vy;
        if (vy > maxY) maxY = vy;
        if (vs < minS) minS = vs;
        if (vs > maxS) maxS = vs;
      }

      return {
        minX: normalizeZero(minX),
        maxX: normalizeZero(maxX),
        minY: normalizeZero(minY),
        maxY: normalizeZero(maxY),
        minS: normalizeZero(minS),
        maxS: normalizeZero(maxS),
      };
    }

    case 'convex': {
      const verts = shape.vertices;
      if (verts.length === 0) {
        throw new RangeError('Convex collider has no vertices');
      }

      let minX = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let minS = Number.POSITIVE_INFINITY;
      let maxS = Number.NEGATIVE_INFINITY;

      for (let i = 0; i < verts.length; i++) {
        const v = verts[i]!;
        const rotated = quatRotateVec3(worldRot, v);
        const vx = cx + rotated[0];
        const vy = cy + rotated[1];
        const vs = -(cz + rotated[2]);
        if (vx < minX) minX = vx;
        if (vx > maxX) maxX = vx;
        if (vy < minY) minY = vy;
        if (vy > maxY) maxY = vy;
        if (vs < minS) minS = vs;
        if (vs > maxS) maxS = vs;
      }

      return {
        minX: normalizeZero(minX),
        maxX: normalizeZero(maxX),
        minY: normalizeZero(minY),
        maxY: normalizeZero(maxY),
        minS: normalizeZero(minS),
        maxS: normalizeZero(maxS),
      };
    }
  }
}

/**
 * Exact world-space support intervals `[minX, maxX]`, `[minY, maxY]`, `[minS, maxS]` (s = -z)
 * for box (8 vertices), cylinderX (exact analytical), sphere, and convex (all vertices).
 */
export function computeColliderWorldSupport(
  body: BodyKinematicState,
  collider: EvaluatorColliderSpec,
): ColliderWorldSupport {
  return computeColliderWorldSupportFromPose(body, collider);
}

function computeColliderMaxDistanceFromPose(
  pose: BodyPose,
  collider: EvaluatorColliderSpec,
  point: ReadonlyVec3,
  transform: {center: ReadonlyVec3; worldRot: Quat} = computeColliderWorldTransform(pose, collider),
): number {
  const { center, worldRot } = transform;
  const cx = center[0];
  const cy = center[1];
  const cz = center[2];
  const px = point[0];
  const py = point[1];
  const pz = point[2];
  const shape = collider.shape;

  switch (shape.kind) {
    case 'sphere': {
      const dx = cx - px;
      const dy = cy - py;
      const dz = cz - pz;
      return normalizeZero(Math.sqrt(dx * dx + dy * dy + dz * dz) + shape.radius);
    }

    case 'cylinderX': {
      // Exact Spec 8.1 formula:
      // d = center - point, a = dot(d, axisWorld), b = sqrt(max(0, |d|^2 - a^2)),
      // maxDist = sqrt((|a| + halfLength)^2 + (b + radius)^2)
      const dx = cx - px;
      const dy = cy - py;
      const dz = cz - pz;
      const axis = rotateLocalXAxis(worldRot);
      const ax = axis[0];
      const ay = axis[1];
      const az = axis[2];
      const a = dx * ax + dy * ay + dz * az;
      // Perpendicular distance b = ||d x axis|| avoids sqrt(eps) cancellation when d || axis.
      const cxp = dy * az - dz * ay;
      const cyp = dz * ax - dx * az;
      const czp = dx * ay - dy * ax;
      const b = Math.sqrt(cxp * cxp + cyp * cyp + czp * czp);
      const axial = Math.abs(a) + shape.halfLength;
      const radial = b + shape.radius;
      return normalizeZero(Math.sqrt(axial * axial + radial * radial));
    }

    case 'box': {
      const hx = shape.halfExtents[0];
      const hy = shape.halfExtents[1];
      const hz = shape.halfExtents[2];
      let maxDistSq = 0;

      for (let i = 0; i < BOX_SIGNS.length; i++) {
        const signs = BOX_SIGNS[i]!;
        const rotated = quatRotateVec3(worldRot, [signs[0] * hx, signs[1] * hy, signs[2] * hz]);
        const dx = cx + rotated[0] - px;
        const dy = cy + rotated[1] - py;
        const dz = cz + rotated[2] - pz;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > maxDistSq) {
          maxDistSq = distSq;
        }
      }

      return normalizeZero(Math.sqrt(maxDistSq));
    }

    case 'convex': {
      const verts = shape.vertices;
      if (verts.length === 0) {
        throw new RangeError('Convex collider has no vertices');
      }
      let maxDistSq = 0;

      for (let i = 0; i < verts.length; i++) {
        const v = verts[i]!;
        const rotated = quatRotateVec3(worldRot, v);
        const dx = cx + rotated[0] - px;
        const dy = cy + rotated[1] - py;
        const dz = cz + rotated[2] - pz;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > maxDistSq) {
          maxDistSq = distSq;
        }
      }

      return normalizeZero(Math.sqrt(maxDistSq));
    }
  }
}

/** Evaluate support and COM distance using one identical world-space vertex transform.
 * Preserve the reference arithmetic (including the additional normalization in
 * quatRotateVec3); only remove duplicate computations. */
function measureColliderPose(pose: BodyPose, collider: EvaluatorColliderSpec, point: ReadonlyVec3): {support:ColliderWorldSupport;distance:number} {
  const p = collider.localPosition;
  const q = collider.localRotation;
  // Centered, aligned wheel colliders need neither a rotated offset nor
  // a Hamilton product. Preserve both normalizations of the reference path.
  const transform = p[0] === 0 && p[1] === 0 && p[2] === 0 &&
    q[0] === 0 && q[1] === 0 && q[2] === 0 && q[3] === 1
    ? {center: pose.position, worldRot: quatNormalize(quatNormalize(pose.rotation))}
    : computeColliderWorldTransform(pose,collider);
  const shape=collider.shape;
  if(shape.kind!=='box'&&shape.kind!=='convex')return {support:computeColliderWorldSupportFromPose(pose,collider,transform),distance:computeColliderMaxDistanceFromPose(pose,collider,point,transform)};
  const {center,worldRot}=transform;
  const [cx,cy,cz]=center,[px,py,pz]=point;
  let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity,minS=Infinity,maxS=-Infinity,maxDistSq=0;
  let count:number;
  const isBox=shape.kind==='box';
  let hx=0,hy=0,hz=0;
  if(isBox){
    hx=shape.halfExtents[0];hy=shape.halfExtents[1];hz=shape.halfExtents[2];
    if(!Number.isFinite(hx)||!Number.isFinite(hy)||!Number.isFinite(hz)||hx<0||hy<0||hz<0)throw new RangeError('Invalid box halfExtents');
    // Each of the first four corners has an opposite among the last
    // four. Rotation is odd, including IEEE round-to-nearest (modulo -0).
    // Still translate both corners separately before subtracting the COM.
    count=BOX_SIGNS.length/2;
  }else{
    count=shape.vertices.length;
    if(count===0)throw new RangeError('Convex collider has no vertices');
  }
  const [qx,qy,qz,qw]=quatNormalize(worldRot);
  for(let i=0;i<count;i++){
    let rvx:number,rvy:number,rvz:number;
    if(isBox){
      const s=BOX_SIGNS[i]!;
      rvx=s[0]*hx;rvy=s[1]*hy;rvz=s[2]*hz;
    }else{
      const v=shape.vertices[i]!;
      rvx=v[0];rvy=v[1];rvz=v[2];
    }
    if(!Number.isFinite(rvx)||!Number.isFinite(rvy)||!Number.isFinite(rvz))throw new RangeError('Non-finite collider vertex');
    const vx=normalizeZero(rvx),vy=normalizeZero(rvy),vz=normalizeZero(rvz);
    const tx=2*(qy*vz-qz*vy),ty=2*(qz*vx-qx*vz),tz=2*(qx*vy-qy*vx);
    const rx=normalizeZero(vx+qw*tx+(qy*tz-qz*ty));
    const ry=normalizeZero(vy+qw*ty+(qz*tx-qx*tz));
    const rz=normalizeZero(vz+qw*tz+(qx*ty-qy*tx));
    for(let side=0;side<(isBox?2:1);side++){
      const x=side===0?cx+rx:cx-rx;
      const y=side===0?cy+ry:cy-ry;
      const z=side===0?cz+rz:cz-rz;
      const vs=-z;
      if(x<minX)minX=x;if(x>maxX)maxX=x;
      if(y<minY)minY=y;if(y>maxY)maxY=y;
      if(vs<minS)minS=vs;if(vs>maxS)maxS=vs;
      const dx=x-px,dy=y-py,dz=z-pz;
      const distSq=dx*dx+dy*dy+dz*dz;
      if(distSq>maxDistSq)maxDistSq=distSq;
    }
  }
  return {support:{minX:normalizeZero(minX),maxX:normalizeZero(maxX),minY:normalizeZero(minY),maxY:normalizeZero(maxY),minS:normalizeZero(minS),maxS:normalizeZero(maxS)},distance:normalizeZero(Math.sqrt(maxDistSq))};
}

/**
 * Exact Spec 8.1 maximum Euclidean distance from any point in `collider` (in world space)
 * to `point` (typically the machine's mass-weighted COM).
 */
export function computeColliderMaxDistanceFromPoint(
  body: BodyKinematicState,
  collider: EvaluatorColliderSpec,
  point: ReadonlyVec3,
): number {
  return computeColliderMaxDistanceFromPose(body, collider, point);
}

/**
 * Build fast body lookup by bodyIndex.
 */
function findBodyByIndex(
  bodies: readonly BodyKinematicState[],
  bodyIndex: number,
  fallbackMap: Map<number, BodyKinematicState> | null,
): BodyKinematicState {
  const direct = bodies[bodyIndex];
  if (direct !== undefined && direct.bodyIndex === bodyIndex) {
    return direct;
  }
  if (fallbackMap !== null) {
    const mapped = fallbackMap.get(bodyIndex);
    if (mapped !== undefined) {
      return mapped;
    }
  }
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i]!;
    if (b.bodyIndex === bodyIndex) {
      return b;
    }
  }
  throw new RangeError(`Missing bodyIndex ${bodyIndex} in bodies snapshot`);
}

function buildBodyLookupMap(
  bodies: readonly BodyKinematicState[],
): Map<number, BodyKinematicState> | null {
  for (let i = 0; i < bodies.length; i++) {
    if (bodies[i]!.bodyIndex !== i) {
      const map = new Map<number, BodyKinematicState>();
      for (let j = 0; j < bodies.length; j++) {
        const b = bodies[j]!;
        map.set(b.bodyIndex, b);
      }
      return map;
    }
  }
  return null;
}

/**
 * Compute aggregate world-space support across all colliders of a machine at a single instant.
 */
export function computeMachineWorldSupport(
  bodies: readonly BodyKinematicState[],
  colliders: readonly EvaluatorColliderSpec[],
): ColliderWorldSupport {
  if (colliders.length === 0) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, minS: 0, maxS: 0 };
  }

  const bodyMap = buildBodyLookupMap(bodies);
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let minS = Number.POSITIVE_INFINITY;
  let maxS = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < colliders.length; i++) {
    const collider = colliders[i]!;
    const body = findBodyByIndex(bodies, collider.bodyIndex, bodyMap);
    const sup = computeColliderWorldSupportFromPose(body, collider);
    if (sup.minX < minX) minX = sup.minX;
    if (sup.maxX > maxX) maxX = sup.maxX;
    if (sup.minY < minY) minY = sup.minY;
    if (sup.maxY > maxY) maxY = sup.maxY;
    if (sup.minS < minS) minS = sup.minS;
    if (sup.maxS > maxS) maxS = sup.maxS;
  }

  return {
    minX: normalizeZero(minX),
    maxX: normalizeZero(maxX),
    minY: normalizeZero(minY),
    maxY: normalizeZero(maxY),
    minS: normalizeZero(minS),
    maxS: normalizeZero(maxS),
  };
}

/**
 * Shortest-path normalized linear interpolation (`nlerp`) between two unit quaternions.
 * Pure algebraic (zero transcendentals).
 */
function nlerpQuat(q0: ReadonlyQuat, q1: ReadonlyQuat, t: number): Quat {
  const dot = q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3];
  const sign = dot < 0 ? -1 : 1;
  const omt = 1 - t;
  const rx = omt * q0[0] + t * sign * q1[0];
  const ry = omt * q0[1] + t * sign * q1[1];
  const rz = omt * q0[2] + t * sign * q1[2];
  const rw = omt * q0[3] + t * sign * q1[3];
  return quatNormalize([rx, ry, rz, rw]);
}

function lerpVec3(a: ReadonlyVec3, b: ReadonlyVec3, t: number): Vec3 {
  const omt = 1 - t;
  return [
    normalizeZero(omt * a[0] + t * b[0]),
    normalizeZero(omt * a[1] + t * b[1]),
    normalizeZero(omt * a[2] + t * b[2]),
  ];
}

/**
 * Exact conservative algebraic upper bound on angular displacement Δθ ∈ [0, π] between q0 and q1
 * without calling Math.acos:
 *   dot = |q0 · q1| = cos(Δθ / 2)
 *   sinHalf = sqrt(max(0, 1 - dot^2)) = sin(Δθ / 2)
 *   Since θ/2 <= (π/2) * sin(θ/2) for all θ ∈ [0, π], Δθ <= π * sinHalf is a strict upper bound.
 */
export function computeAngularDisplacementUpperBound(q0: ReadonlyQuat, q1: ReadonlyQuat): number {
  const dotRaw = Math.abs(q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3]);
  const dot = dotRaw > 1 ? 1 : dotRaw;
  const sinHalf = Math.sqrt(Math.max(0, 1 - dot * dot));
  return normalizeZero(Math.PI * sinHalf);
}

/**
 * Maximum distance from body origin to any point on the collider in body-local space.
 * Used as the rotation radius R_rot for conservative swept-interval bounds (Spec 8.2).
 */
const COLLIDER_ROT_RADIUS_CACHE = new WeakMap<EvaluatorColliderSpec, number>();
function computeColliderBodyRotationRadius(collider: EvaluatorColliderSpec): number {
  const cached = COLLIDER_ROT_RADIUS_CACHE.get(collider);
  if (cached !== undefined) return cached;
  const radius = computeColliderMaxDistanceFromPose(IDENTITY_POSE, collider, ZERO_POINT);
  COLLIDER_ROT_RADIUS_CACHE.set(collider, radius);
  return radius;
}

function isSupportOob(
  sup: ColliderWorldSupport,
  maxAbsX: number,
  minAllowedS: number | null,
  maxAllowedS: number | null,
): boolean {
  if (sup.minX < -maxAbsX || sup.maxX > maxAbsX) {
    return true;
  }
  if (minAllowedS !== null && sup.minS < minAllowedS) {
    return true;
  }
  if (maxAllowedS !== null && sup.maxS > maxAllowedS) {
    return true;
  }
  return false;
}

function isSweptSupportPotentiallyOob(
  sup0: ColliderWorldSupport,
  sup1: ColliderWorldSupport,
  slack: number,
  maxAbsX: number,
  minAllowedS: number | null,
  maxAllowedS: number | null,
): boolean {
  if (Math.min(sup0.minX, sup1.minX) - slack < -maxAbsX) {
    return true;
  }
  if (Math.max(sup0.maxX, sup1.maxX) + slack > maxAbsX) {
    return true;
  }
  if (minAllowedS !== null && Math.min(sup0.minS, sup1.minS) - slack < minAllowedS) {
    return true;
  }
  if (maxAllowedS !== null && Math.max(sup0.maxS, sup1.maxS) + slack > maxAllowedS) {
    return true;
  }
  return false;
}

/**
 * Conservative swept-interval evaluation (Spec 8.1 & 8.2):
 * - Checks exact endpoints and conservative rotation-radius * angular-displacement upper bounds.
 * - Uses fixed-depth interval bisection (`limits.sweepBisectionDepth`, default 6) with nlerp
 *   whenever the conservative bound crosses a boundary or dynamic envelope limit.
 * - If the upper bound still exceeds tolerance at max bisection depth, marks the interval illegal.
 */
export interface SweptEndpointCache {
  readonly bodies: readonly BodyKinematicState[];
  readonly com: ReadonlyVec3;
  readonly quats: (Quat | undefined)[];
  readonly measured: ({ readonly support: ColliderWorldSupport; readonly distance: number } | undefined)[];
}

export function evaluateSweptInterval(
  bodiesStart: readonly BodyKinematicState[],
  bodiesEnd: readonly BodyKinematicState[],
  colliders: readonly EvaluatorColliderSpec[],
  limits: CourseLimits,
  mode: 'legacy' | 'v14-candidate' = 'legacy',
  dt = 1 / 120,
  reuseGeometry = mode === 'v14-candidate',
  precomputedComStart?: ReadonlyVec3,
  precomputedComEnd?: ReadonlyVec3,
  prevEndCache?: SweptEndpointCache,
  nextEndCache?: SweptEndpointCache,
): SweptIntervalEvaluation {
  const comStart = precomputedComStart ?? computeMachineCom(bodiesStart);
  const comEnd = precomputedComEnd ?? computeMachineCom(bodiesEnd);

  if (colliders.length === 0) {
    return {
      outOfBounds: false,
      envelopeViolated: false,
      fellBelowPlane: false,
      maxDynamicRadiusM: 0,
      minX: 0,
      maxX: 0,
      minS: 0,
      maxS: 0,
      maxY: 0,
    };
  }

  const startMap = buildBodyLookupMap(bodiesStart);
  const endMap = buildBodyLookupMap(bodiesEnd);

  const maxAbsX = limits.halfWidthM + limits.boundaryToleranceM;
  const minAllowedS =
    limits.longitudinalBoundsM !== null
      ? limits.longitudinalBoundsM[0] - limits.boundaryToleranceM
      : null;
  const maxAllowedS =
    limits.longitudinalBoundsM !== null
      ? limits.longitudinalBoundsM[1] + limits.boundaryToleranceM
      : null;
  const maxAllowedRadius = limits.maxDynamicRadiusM + limits.dynamicRadiusToleranceM;
  const maxDepth = Math.max(0, Math.min(mode === 'v14-candidate' ? 4 : Infinity, Math.floor(limits.sweepBisectionDepth)));
  // These are observed-motion bounds, not proof of an unobserved contact/CCD trajectory.
  // Extra slack is retained through subdivision; an unresolved near-boundary interval fails closed.
  const excessTranslation = (a: BodyKinematicState, b: BodyKinematicState): number => {
    const displacement = Math.hypot(b.position[0]-a.position[0], b.position[1]-a.position[1], b.position[2]-a.position[2]);
    const va = Math.hypot(a.linvel[0], a.linvel[1], a.linvel[2]);
    const vb = Math.hypot(b.linvel[0], b.linvel[1], b.linvel[2]);
    return Math.max(0, dt*(va > vb ? va : vb)-displacement);
  };
  let comExtra = 0;
  let bodyExcess: number[] | null = null;
  let bodyExcessMap: Map<number, number> | null = null;
  let bodyAngTravel: number[] | null = null;
  let bodyAngTravelMap: Map<number, number> | null = null;
  if (mode === 'v14-candidate') {
    let mass = 0;
    const dense = startMap === null && endMap === null && bodiesStart.length === bodiesEnd.length;
    if (reuseGeometry) {
      if (dense) {
        bodyExcess = new Array<number>(bodiesStart.length);
        bodyAngTravel = new Array<number>(bodiesStart.length);
      } else {
        bodyExcessMap = new Map<number, number>();
        bodyAngTravelMap = new Map<number, number>();
      }
    }
    for (let bi = 0; bi < bodiesStart.length; bi++) {
      const a = bodiesStart[bi]!;
      const b = dense ? bodiesEnd[bi]! : findBodyByIndex(bodiesEnd, a.bodyIndex, endMap);
      const ex = excessTranslation(a, b);
      if (bodyExcess !== null) bodyExcess[bi] = ex;
      else if (bodyExcessMap !== null) bodyExcessMap.set(a.bodyIndex, ex);
      comExtra += a.massKg * ex;
      mass += a.massKg;
    }
    comExtra = mass > 0 ? comExtra/mass : 0;
  }

  let outOfBounds = false;
  let envelopeViolated = false;
  let maxDynamicRadiusM = 0;

  let overallMinX = Number.POSITIVE_INFINITY;
  let overallMaxX = Number.NEGATIVE_INFINITY;
  let overallMinS = Number.POSITIVE_INFINITY;
  let overallMaxS = Number.NEGATIVE_INFINITY;
  let startMaxY = Number.NEGATIVE_INFINITY;
  let endMaxY = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < colliders.length; i++) {
    const collider = colliders[i]!;
    const body0 = findBodyByIndex(bodiesStart, collider.bodyIndex, startMap);
    const body1 = findBodyByIndex(bodiesEnd, collider.bodyIndex, endMap);

    if (
      !isFiniteVec3(body0.position) ||
      !isFiniteQuat(body0.rotation) ||
      !isFiniteVec3(body1.position) ||
      !isFiniteQuat(body1.rotation)
    ) {
      throw new RangeError(`Non-finite body pose for bodyIndex ${collider.bodyIndex}`);
    }

    const canReuseStart =
      reuseGeometry &&
      prevEndCache !== undefined &&
      prevEndCache.bodies === bodiesStart &&
      prevEndCache.com === comStart;
    const qStart = (canReuseStart ? prevEndCache.quats[i] : undefined) ?? quatNormalize(body0.rotation);
    const qEndRaw = quatNormalize(body1.rotation);
    // Align qEnd to shortest hemisphere relative to qStart for monotone nlerp bisection.
    const qDot =
      qStart[0] * qEndRaw[0] +
      qStart[1] * qEndRaw[1] +
      qStart[2] * qEndRaw[2] +
      qStart[3] * qEndRaw[3];
    const qEnd: Quat =
      qDot < 0
        ? [
            normalizeZero(-qEndRaw[0]),
            normalizeZero(-qEndRaw[1]),
            normalizeZero(-qEndRaw[2]),
            normalizeZero(-qEndRaw[3]),
          ]
        : qEndRaw;

    const pose0: BodyPose = { position: body0.position, rotation: qStart };
    const pose1: BodyPose = { position: body1.position, rotation: qEnd };

    const measured0 = reuseGeometry
      ? ((canReuseStart ? prevEndCache.measured[i] : undefined) ?? measureColliderPose(pose0, collider, comStart))
      : undefined;
    const measured1 = reuseGeometry ? measureColliderPose(pose1, collider, comEnd) : undefined;
    if (reuseGeometry && nextEndCache !== undefined && qDot >= 0) {
      nextEndCache.quats[i] = qEndRaw;
      nextEndCache.measured[i] = measured1;
    }
    const sup0 = measured0?.support ?? computeColliderWorldSupportFromPose(pose0, collider);
    const sup1 = measured1?.support ?? computeColliderWorldSupportFromPose(pose1, collider);

    if (sup0.minX < overallMinX) overallMinX = sup0.minX;
    if (sup1.minX < overallMinX) overallMinX = sup1.minX;
    if (sup0.maxX > overallMaxX) overallMaxX = sup0.maxX;
    if (sup1.maxX > overallMaxX) overallMaxX = sup1.maxX;
    if (sup0.minS < overallMinS) overallMinS = sup0.minS;
    if (sup1.minS < overallMinS) overallMinS = sup1.minS;
    if (sup0.maxS > overallMaxS) overallMaxS = sup0.maxS;
    if (sup1.maxS > overallMaxS) overallMaxS = sup1.maxS;
    if (sup0.maxY > startMaxY) startMaxY = sup0.maxY;
    if (sup1.maxY > endMaxY) endMaxY = sup1.maxY;

    const d0 = measured0?.distance ?? computeColliderMaxDistanceFromPose(pose0, collider, comStart);
    const d1 = measured1?.distance ?? computeColliderMaxDistanceFromPose(pose1, collider, comEnd);
    if (d0 > maxDynamicRadiusM) maxDynamicRadiusM = d0;
    if (d1 > maxDynamicRadiusM) maxDynamicRadiusM = d1;

    if (d0 > maxAllowedRadius || d1 > maxAllowedRadius) {
      envelopeViolated = true;
    }
    if (
      isSupportOob(sup0, maxAbsX, minAllowedS, maxAllowedS) ||
      isSupportOob(sup1, maxAbsX, minAllowedS, maxAllowedS)
    ) {
      outOfBounds = true;
    }

    // If both violations are already confirmed, no need to bisect further for this collider.
    if (envelopeViolated && outOfBounds) {
      continue;
    }

    const rotRadius = computeColliderBodyRotationRadius(collider);
    const endpointAngleUpper = computeAngularDisplacementUpperBound(pose0.rotation, pose1.rotation);
    let observedAngularTravel = 0;
    let bodyEx = 0;
    if (mode === 'v14-candidate') {
      if (bodyAngTravel !== null) {
        let cachedAng = bodyAngTravel[collider.bodyIndex];
        if (cachedAng === undefined) {
          cachedAng = dt * Math.max(
            Math.hypot(body0.angvel[0], body0.angvel[1], body0.angvel[2]),
            Math.hypot(body1.angvel[0], body1.angvel[1], body1.angvel[2]),
          );
          bodyAngTravel[collider.bodyIndex] = cachedAng;
        }
        observedAngularTravel = cachedAng;
        bodyEx = bodyExcess![collider.bodyIndex]!;
      } else if (bodyAngTravelMap !== null) {
        let cachedAng = bodyAngTravelMap.get(collider.bodyIndex);
        if (cachedAng === undefined) {
          cachedAng = dt * Math.max(
            Math.hypot(body0.angvel[0], body0.angvel[1], body0.angvel[2]),
            Math.hypot(body1.angvel[0], body1.angvel[1], body1.angvel[2]),
          );
          bodyAngTravelMap.set(collider.bodyIndex, cachedAng);
        }
        observedAngularTravel = cachedAng;
        bodyEx = bodyExcessMap!.get(collider.bodyIndex) ?? excessTranslation(body0, body1);
      } else {
        observedAngularTravel = dt * Math.max(
          Math.hypot(body0.angvel[0], body0.angvel[1], body0.angvel[2]),
          Math.hypot(body1.angvel[0], body1.angvel[1], body1.angvel[2]),
        );
        bodyEx = excessTranslation(body0, body1);
      }
    }
    const extraMotion = mode === 'v14-candidate'
      ? bodyEx + rotRadius * Math.max(0, observedAngularTravel - endpointAngleUpper)
      : 0;
    if (!Number.isFinite(extraMotion + comExtra)) throw new RangeError('Non-finite motion bound');

    // Recursive fixed-depth interval bisection for any unconfirmed violation near boundary.
    const checkSubInterval = (
      pA: BodyPose,
      pB: BodyPose,
      cA: ReadonlyVec3,
      cB: ReadonlyVec3,
      sA: ColliderWorldSupport,
      sB: ColliderWorldSupport,
      rA: number,
      rB: number,
      depth: number,
    ): void => {
      const deltaThetaUpper = computeAngularDisplacementUpperBound(pA.rotation, pB.rotation);
      const slack = rotRadius * deltaThetaUpper + extraMotion;

      const needEnvCheck = !envelopeViolated && Math.max(rA, rB) + slack + comExtra > maxAllowedRadius;
      const needOobCheck =
        !outOfBounds &&
        isSweptSupportPotentiallyOob(sA, sB, slack, maxAbsX, minAllowedS, maxAllowedS);

      if (!needEnvCheck && !needOobCheck) {
        return;
      }

      if (depth >= maxDepth) {
        // Spec 8.2: if conservative upper bound still exceeds tolerance at max depth, interval is illegal.
        if (needEnvCheck) {
          envelopeViolated = true;
        }
        if (needOobCheck) {
          outOfBounds = true;
        }
        return;
      }

      const midPose: BodyPose = {
        position: lerpVec3(pA.position, pB.position, 0.5),
        rotation: nlerpQuat(pA.rotation, pB.rotation, 0.5),
      };
      const midCom = lerpVec3(cA, cB, 0.5);
      const mid= reuseGeometry?measureColliderPose(midPose,collider,midCom):undefined;
      const sMid = mid?.support ?? computeColliderWorldSupportFromPose(midPose, collider);
      const rMid = mid?.distance ?? computeColliderMaxDistanceFromPose(midPose, collider, midCom);

      if (rMid > maxDynamicRadiusM) maxDynamicRadiusM = rMid;
      if (sMid.minX < overallMinX) overallMinX = sMid.minX;
      if (sMid.maxX > overallMaxX) overallMaxX = sMid.maxX;
      if (sMid.minS < overallMinS) overallMinS = sMid.minS;
      if (sMid.maxS > overallMaxS) overallMaxS = sMid.maxS;

      if (rMid > maxAllowedRadius) {
        envelopeViolated = true;
      }
      if (isSupportOob(sMid, maxAbsX, minAllowedS, maxAllowedS)) {
        outOfBounds = true;
      }

      if (envelopeViolated && outOfBounds) {
        return;
      }

      checkSubInterval(pA, midPose, cA, midCom, sA, sMid, rA, rMid, depth + 1);
      if (envelopeViolated && outOfBounds) {
        return;
      }
      checkSubInterval(midPose, pB, midCom, cB, sMid, sB, rMid, rB, depth + 1);
    };

    checkSubInterval(pose0, pose1, comStart, comEnd, sup0, sup1, d0, d1, 0);
  }

  const fellBelowPlane = startMaxY < limits.fallPlaneYM || endMaxY < limits.fallPlaneYM;
  const maxY = Math.max(startMaxY, endMaxY);

  return {
    outOfBounds,
    envelopeViolated,
    fellBelowPlane,
    maxDynamicRadiusM: normalizeZero(maxDynamicRadiusM),
    minX: normalizeZero(overallMinX),
    maxX: normalizeZero(overallMaxX),
    minS: normalizeZero(overallMinS),
    maxS: normalizeZero(overallMaxS),
    maxY: normalizeZero(maxY),
  };
}
