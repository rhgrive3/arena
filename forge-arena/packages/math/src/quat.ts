/**
 * Quaternion and 3x3 rotation matrix utilities (Spec 3.1, 9).
 * Quaternion layout: [x, y, z, w].
 * Mat3 layout: row-major 9-tuple [m00, m01, m02, m10, m11, m12, m20, m21, m22].
 */

import { assertFinite, normalizeZero, vec3Normalize, type Vec3 } from './vec3';

export type Quat = readonly [x: number, y: number, z: number, w: number];

/** Row-major 3x3 matrix. */
export type Mat3 = readonly [
  m00: number,
  m01: number,
  m02: number,
  m10: number,
  m11: number,
  m12: number,
  m20: number,
  m21: number,
  m22: number,
];

const QUAT_INPUT_NORM_TOL = 1e-5;
const QUAT_SNAP_EPS = 1e-12;
const QUAT_GRID_SCALE = 1e12;

export function quatIdentity(): Quat {
  return [0, 0, 0, 1];
}

export function quatNormalize(q: Quat): Quat {
  const x = assertFinite(q[0], 'quat.x');
  const y = assertFinite(q[1], 'quat.y');
  const z = assertFinite(q[2], 'quat.z');
  const w = assertFinite(q[3], 'quat.w');
  const n = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(n > 0) || !Number.isFinite(n)) {
    throw new RangeError('Cannot normalize zero-norm quaternion');
  }
  const inv = 1 / n;
  return [
    normalizeZero(x * inv),
    normalizeZero(y * inv),
    normalizeZero(z * inv),
    normalizeZero(w * inv),
  ];
}

function quantizeHalfAwayFromZero(v: number): number {
  if (Math.abs(v) < QUAT_SNAP_EPS) {
    return 0;
  }
  const sign = v < 0 ? -1 : 1;
  const ticks = Math.floor(Math.abs(v) * QUAT_GRID_SCALE + 0.5);
  return normalizeZero((sign * ticks) / QUAT_GRID_SCALE);
}

/**
 * Canonicalize quaternion onto the 1e-12 grid (Spec 9) WITHOUT final re-normalization.
 * Suitable for canonical JSON / JCS hashing.
 */
export function canonicalizeQuatGrid(q: Quat, checkInputNorm = true): Quat {
  const x0 = assertFinite(q[0], 'quat.x');
  const y0 = assertFinite(q[1], 'quat.y');
  const z0 = assertFinite(q[2], 'quat.z');
  const w0 = assertFinite(q[3], 'quat.w');
  const norm = Math.sqrt(x0 * x0 + y0 * y0 + z0 * z0 + w0 * w0);
  if (!(norm > 0) || !Number.isFinite(norm)) {
    throw new RangeError('Zero-norm quaternion');
  }
  if (checkInputNorm && Math.abs(norm - 1) > QUAT_INPUT_NORM_TOL) {
    throw new RangeError(
      `Quaternion norm ${norm} deviates from 1 by ${Math.abs(norm - 1)} > ${QUAT_INPUT_NORM_TOL}`,
    );
  }

  const inv = 1 / norm;
  let x = quantizeHalfAwayFromZero(x0 * inv);
  let y = quantizeHalfAwayFromZero(y0 * inv);
  let z = quantizeHalfAwayFromZero(z0 * inv);
  let w = quantizeHalfAwayFromZero(w0 * inv);

  // Sign canonicalization: first non-zero in order [w, x, y, z] must be positive.
  let flip = false;
  if (w !== 0) {
    flip = w < 0;
  } else if (x !== 0) {
    flip = x < 0;
  } else if (y !== 0) {
    flip = y < 0;
  } else if (z !== 0) {
    flip = z < 0;
  }
  if (flip) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }

  return [normalizeZero(x), normalizeZero(y), normalizeZero(z), normalizeZero(w)];
}

/**
 * Full Spec 9 quaternion canonicalization for physics & rendering:
 * norm check -> normalize -> snap < 1e-12 -> 1e-12 half-away-from-zero grid ->
 * sign canonicalization (w, x, y, z priority) -> -0 -> +0 -> re-normalize.
 */
/**
 * Sign-only quaternion canonicalization for runtime state and binary digest hashing (Spec 9.1):
 * validates finiteness, normalizes -0 to +0, flips all 4 components if the first non-zero
 * component in [w, x, y, z] order is negative, and normalizes -0 to +0 again.
 * Performs NO grid quantization and NO zero-snapping.
 */
export function canonicalizeQuatSignOnly(q: Quat): Quat {
  let x = normalizeZero(assertFinite(q[0], 'quat.x'));
  let y = normalizeZero(assertFinite(q[1], 'quat.y'));
  let z = normalizeZero(assertFinite(q[2], 'quat.z'));
  let w = normalizeZero(assertFinite(q[3], 'quat.w'));

  let flip = false;
  if (w !== 0) {
    flip = w < 0;
  } else if (x !== 0) {
    flip = x < 0;
  } else if (y !== 0) {
    flip = y < 0;
  } else if (z !== 0) {
    flip = z < 0;
  }
  if (flip) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }

  return [normalizeZero(x), normalizeZero(y), normalizeZero(z), normalizeZero(w)];
}

export function canonicalizeQuat(q: Quat, checkInputNorm = true): Quat {
  const grid = canonicalizeQuatGrid(q, checkInputNorm);
  return quatNormalize(grid);
}

export function quatMul(a: Quat, b: Quat): Quat {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  return [
    normalizeZero(aw * bx + ax * bw + ay * bz - az * by),
    normalizeZero(aw * by - ax * bz + ay * bw + az * bx),
    normalizeZero(aw * bz + ax * by - ay * bx + az * bw),
    normalizeZero(aw * bw - ax * bx - ay * by - az * bz),
  ];
}

export function quatConj(q: Quat): Quat {
  return [
    normalizeZero(-q[0]),
    normalizeZero(-q[1]),
    normalizeZero(-q[2]),
    normalizeZero(q[3]),
  ];
}

export function quatRotateVec3(q: Quat, v: Vec3): Vec3 {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  // v' = v + qw * t + cross(q.xyz, t)
  return [
    normalizeZero(vx + qw * tx + (qy * tz - qz * ty)),
    normalizeZero(vy + qw * ty + (qz * tx - qx * tz)),
    normalizeZero(vz + qw * tz + (qx * ty - qy * tx)),
  ];
}

export function quatFromAxisAngle(axis: Vec3, angleRad: number): Quat {
  const a = assertFinite(angleRad, 'angleRad');
  const u = vec3Normalize(axis);
  const half = 0.5 * a;
  const s = Math.sin(half);
  const c = Math.cos(half);
  return quatNormalize([u[0] * s, u[1] * s, u[2] * s, c]);
}

export function mat3FromQuat(q: Quat): Mat3 {
  const nq = quatNormalize(q);
  const x = nq[0], y = nq[1], z = nq[2], w = nq[3];
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    normalizeZero(1 - 2 * (yy + zz)),
    normalizeZero(2 * (xy - wz)),
    normalizeZero(2 * (xz + wy)),
    normalizeZero(2 * (xy + wz)),
    normalizeZero(1 - 2 * (xx + zz)),
    normalizeZero(2 * (yz - wx)),
    normalizeZero(2 * (xz - wy)),
    normalizeZero(2 * (yz + wx)),
    normalizeZero(1 - 2 * (xx + yy)),
  ];
}

/**
 * Convert a proper 3x3 rotation matrix (row-major, det = +1) to a unit quaternion
 * using Shepperd's method for numerical stability near angle = pi.
 */
export function quatFromMat3(m: Mat3): Quat {
  const m00 = m[0], m01 = m[1], m02 = m[2];
  const m10 = m[3], m11 = m[4], m12 = m[5];
  const m20 = m[6], m21 = m[7], m22 = m[8];
  const trace = m00 + m11 + m22;

  let x: number;
  let y: number;
  let z: number;
  let w: number;

  if (trace > m00 && trace > m11 && trace > m22) {
    const s = Math.sqrt(Math.max(0, 1 + trace)) * 2;
    w = 0.25 * s;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(Math.max(0, 1 + m00 - m11 - m22)) * 2;
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(Math.max(0, 1 + m11 - m00 - m22)) * 2;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(Math.max(0, 1 + m22 - m00 - m11)) * 2;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }

  return quatNormalize([x, y, z, w]);
}
