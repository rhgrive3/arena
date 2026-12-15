/**
 * Pure deterministic 3D quaternion, vector, and 3x3 matrix routines for FORGE ARENA.
 * Compliant with Design Spec v1.3 Sections 3.1 and 9.
 * Zero dependency on DOM, Three.js, or wall-clock time.
 */

export type Vec3 = [number, number, number];
export type ReadonlyVec3 = readonly [number, number, number];

/** Quaternion stored in [x, y, z, w] order (Section 3.1). */
export type Quat = [number, number, number, number];
export type ReadonlyQuat = readonly [number, number, number, number];

/** Row-major 3x3 matrix: [m00, m01, m02, m10, m11, m12, m20, m21, m22]. */
export type Mat3 = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];
export type ReadonlyMat3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export const QUAT_IDENTITY: ReadonlyQuat = Object.freeze([0, 0, 0, 1] as const);
export const MAT3_IDENTITY: ReadonlyMat3 = Object.freeze([
  1, 0, 0, 0, 1, 0, 0, 0, 1,
] as const);

/** Maximum allowed |norm(q) - 1| for raw input quaternions (Section 3.1). */
export const QUAT_INPUT_NORM_TOLERANCE = 1e-5;

/** Grid step and zero-snap threshold for canonical quaternions (Section 9). */
export const QUAT_CANON_GRID = 1e-12;
const QUAT_CANON_INV_GRID = 1e12;

/** Normalize IEEE 754 -0 to +0. */
export function normalizeZero(v: number): number {
  return v === 0 ? 0 : v;
}

/** Assert a scalar is a finite IEEE 754 number and return it with -0 normalized to 0. */
export function assertFinite(v: number, label = 'value'): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new RangeError(`Non-finite ${label}: ${String(v)}`);
  }
  return normalizeZero(v);
}

/** Half-away-from-zero quantization to a 1e-12 grid with |v| < 1e-12 snapped to 0 (Section 9). */
export function quantizeCanonicalComponent(v: number): number {
  const finite = assertFinite(v, 'quaternion component');
  const absV = Math.abs(finite);
  if (absV < QUAT_CANON_GRID) {
    return 0;
  }
  const scaled = absV * QUAT_CANON_INV_GRID;
  const roundedInt = Math.floor(scaled + 0.5);
  if (roundedInt === 0) {
    return 0;
  }
  const quantized = roundedInt / QUAT_CANON_INV_GRID;
  return normalizeZero(finite < 0 ? -quantized : quantized);
}

/** Euclidean norm of a quaternion. */
export function quatNorm(q: ReadonlyQuat): number {
  const x = assertFinite(q[0], 'q.x');
  const y = assertFinite(q[1], 'q.y');
  const z = assertFinite(q[2], 'q.z');
  const w = assertFinite(q[3], 'q.w');
  return Math.hypot(x, y, z, w);
}

/**
 * Validate input quaternion: all 4 components finite and |norm(q) - 1| <= normTol (default 1e-5).
 */
export function validateQuatInput(
  q: ReadonlyQuat,
  normTol: number = QUAT_INPUT_NORM_TOLERANCE,
): void {
  if (typeof normTol !== 'number' || !Number.isFinite(normTol) || normTol < 0) {
    throw new RangeError(`Invalid quaternion norm tolerance: ${String(normTol)}`);
  }
  if (q.length !== 4) {
    throw new RangeError(`Quaternion must have 4 components, got ${q.length}`);
  }
  const norm = quatNorm(q);
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > normTol) {
    throw new RangeError(
      `Quaternion norm error ${Math.abs(norm - 1)} exceeds tolerance ${normTol}`,
    );
  }
}

/** Normalize a quaternion to unit length (rejecting non-finite or zero-norm inputs). */
export function quatNormalize(q: ReadonlyQuat): Quat {
  const x = assertFinite(q[0], 'q.x');
  const y = assertFinite(q[1], 'q.y');
  const z = assertFinite(q[2], 'q.z');
  const w = assertFinite(q[3], 'q.w');
  const norm = Math.hypot(x, y, z, w);
  if (!(norm > 0) || !Number.isFinite(norm)) {
    throw new RangeError('Cannot normalize zero-norm quaternion');
  }
  return [
    normalizeZero(x / norm),
    normalizeZero(y / norm),
    normalizeZero(z / norm),
    normalizeZero(w / norm),
  ];
}

/**
 * Canonicalize a quaternion per Section 9:
 * 1. Validate finite components and input norm error <= normTol (default 1e-5).
 * 2. Normalize to unit length.
 * 3. Snap |component| < 1e-12 to 0.
 * 4. Quantize each component to 1e-12 grid with half-away-from-zero rounding.
 * 5. Flip sign so the first non-zero component in order (w, x, y, z) is positive.
 * 6. Normalize -0 to 0.
 */
export function canonicalizeQuat(
  q: ReadonlyQuat,
  normTol: number = QUAT_INPUT_NORM_TOLERANCE,
): Quat {
  validateQuatInput(q, normTol);
  const unit = quatNormalize(q);

  let x = quantizeCanonicalComponent(unit[0]);
  let y = quantizeCanonicalComponent(unit[1]);
  let z = quantizeCanonicalComponent(unit[2]);
  let w = quantizeCanonicalComponent(unit[3]);

  // First non-zero component in order (w, x, y, z) must be positive.
  let sign = 1;
  if (w !== 0) {
    sign = w < 0 ? -1 : 1;
  } else if (x !== 0) {
    sign = x < 0 ? -1 : 1;
  } else if (y !== 0) {
    sign = y < 0 ? -1 : 1;
  } else if (z !== 0) {
    sign = z < 0 ? -1 : 1;
  }

  if (sign < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }

  return [
    normalizeZero(x),
    normalizeZero(y),
    normalizeZero(z),
    normalizeZero(w),
  ];
}

/**
 * Sign-only quaternion canonicalization for runtime state and binary digest hashing (Section 9.1):
 * validates finiteness, normalizes -0 to +0, flips all 4 components if the first non-zero
 * component in (w, x, y, z) order is negative, and normalizes -0 to +0 again.
 * Performs NO grid quantization and NO zero-snapping.
 */
export function canonicalizeQuatSignOnly(q: ReadonlyQuat): Quat {
  if (q.length !== 4) {
    throw new RangeError(`Quaternion must have 4 components, got ${q.length}`);
  }
  let x = assertFinite(q[0], 'q.x');
  let y = assertFinite(q[1], 'q.y');
  let z = assertFinite(q[2], 'q.z');
  let w = assertFinite(q[3], 'q.w');

  let sign = 1;
  if (w !== 0) {
    sign = w < 0 ? -1 : 1;
  } else if (x !== 0) {
    sign = x < 0 ? -1 : 1;
  } else if (y !== 0) {
    sign = y < 0 ? -1 : 1;
  } else if (z !== 0) {
    sign = z < 0 ? -1 : 1;
  }

  if (sign < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }

  return [
    normalizeZero(x),
    normalizeZero(y),
    normalizeZero(z),
    normalizeZero(w),
  ];
}

/**
 * Full Section 9 quaternion canonicalization for physics and rendering:
 * applies 1e-12 grid canonicalization and re-normalizes to unit length via Math.hypot.
 */
export function canonicalizeQuatPhysics(
  q: ReadonlyQuat,
  normTol: number = QUAT_INPUT_NORM_TOLERANCE,
): Quat {
  return quatNormalize(canonicalizeQuat(q, normTol));
}

/** Hamilton product a * b of two quaternions [x, y, z, w]. */
export function quatMultiply(a: ReadonlyQuat, b: ReadonlyQuat): Quat {
  const ax = assertFinite(a[0], 'a.x');
  const ay = assertFinite(a[1], 'a.y');
  const az = assertFinite(a[2], 'a.z');
  const aw = assertFinite(a[3], 'a.w');

  const bx = assertFinite(b[0], 'b.x');
  const by = assertFinite(b[1], 'b.y');
  const bz = assertFinite(b[2], 'b.z');
  const bw = assertFinite(b[3], 'b.w');

  return [
    normalizeZero(aw * bx + ax * bw + ay * bz - az * by),
    normalizeZero(aw * by - ax * bz + ay * bw + az * bx),
    normalizeZero(aw * bz + ax * by - ay * bx + az * bw),
    normalizeZero(aw * bw - ax * bx - ay * by - az * bz),
  ];
}

/** Conjugate q* = [-x, -y, -z, w]. */
export function quatConjugate(q: ReadonlyQuat): Quat {
  return [
    normalizeZero(-assertFinite(q[0], 'q.x')),
    normalizeZero(-assertFinite(q[1], 'q.y')),
    normalizeZero(-assertFinite(q[2], 'q.z')),
    normalizeZero(assertFinite(q[3], 'q.w')),
  ];
}

/** Rotate 3D vector v by unit quaternion q (normalizes q internally). */
export function quatRotateVec3(q: ReadonlyQuat, v: ReadonlyVec3): Vec3 {
  const [qx, qy, qz, qw] = quatNormalize(q);
  const vx = assertFinite(v[0], 'v.x');
  const vy = assertFinite(v[1], 'v.y');
  const vz = assertFinite(v[2], 'v.z');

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

/** Determinant of a row-major 3x3 matrix. */
export function mat3Det(m: ReadonlyMat3): number {
  const m00 = assertFinite(m[0], 'm[0]');
  const m01 = assertFinite(m[1], 'm[1]');
  const m02 = assertFinite(m[2], 'm[2]');
  const m10 = assertFinite(m[3], 'm[3]');
  const m11 = assertFinite(m[4], 'm[4]');
  const m12 = assertFinite(m[5], 'm[5]');
  const m20 = assertFinite(m[6], 'm[6]');
  const m21 = assertFinite(m[7], 'm[7]');
  const m22 = assertFinite(m[8], 'm[8]');

  return normalizeZero(
    m00 * (m11 * m22 - m12 * m21) -
      m01 * (m10 * m22 - m12 * m20) +
      m02 * (m10 * m21 - m11 * m20),
  );
}

/** Transpose of a row-major 3x3 matrix. */
export function mat3Transpose(m: ReadonlyMat3): Mat3 {
  return [
    normalizeZero(m[0]),
    normalizeZero(m[3]),
    normalizeZero(m[6]),
    normalizeZero(m[1]),
    normalizeZero(m[4]),
    normalizeZero(m[7]),
    normalizeZero(m[2]),
    normalizeZero(m[5]),
    normalizeZero(m[8]),
  ];
}

/** Matrix product A * B for row-major 3x3 matrices. */
export function mat3Mul(a: ReadonlyMat3, b: ReadonlyMat3): Mat3 {
  return [
    normalizeZero(a[0] * b[0] + a[1] * b[3] + a[2] * b[6]),
    normalizeZero(a[0] * b[1] + a[1] * b[4] + a[2] * b[7]),
    normalizeZero(a[0] * b[2] + a[1] * b[5] + a[2] * b[8]),
    normalizeZero(a[3] * b[0] + a[4] * b[3] + a[5] * b[6]),
    normalizeZero(a[3] * b[1] + a[4] * b[4] + a[5] * b[7]),
    normalizeZero(a[3] * b[2] + a[4] * b[5] + a[5] * b[8]),
    normalizeZero(a[6] * b[0] + a[7] * b[3] + a[8] * b[6]),
    normalizeZero(a[6] * b[1] + a[7] * b[4] + a[8] * b[7]),
    normalizeZero(a[6] * b[2] + a[7] * b[5] + a[8] * b[8]),
  ];
}

/** Matrix-vector product M * v for a row-major 3x3 matrix. */
export function mat3MulVec3(m: ReadonlyMat3, v: ReadonlyVec3): Vec3 {
  return [
    normalizeZero(m[0] * v[0] + m[1] * v[1] + m[2] * v[2]),
    normalizeZero(m[3] * v[0] + m[4] * v[1] + m[5] * v[2]),
    normalizeZero(m[6] * v[0] + m[7] * v[1] + m[8] * v[2]),
  ];
}

/** Frobenius norm of a 3x3 matrix. */
export function mat3FrobeniusNorm(m: ReadonlyMat3): number {
  let sumSq = 0;
  for (let i = 0; i < 9; i++) {
    const val = assertFinite(m[i]!, `m[${i}]`);
    sumSq += val * val;
  }
  return Math.sqrt(sumSq);
}

/** Frobenius norm of (A - B). */
export function mat3FrobeniusDiff(a: ReadonlyMat3, b: ReadonlyMat3): number {
  let sumSq = 0;
  for (let i = 0; i < 9; i++) {
    const d = assertFinite(a[i]!, `a[${i}]`) - assertFinite(b[i]!, `b[${i}]`);
    sumSq += d * d;
  }
  return Math.sqrt(sumSq);
}

/** Verify that a 3x3 matrix is a valid right-handed rotation matrix (M^T M = I, det = +1). */
export function assertValidRotationMat3(m: ReadonlyMat3, tol = 1e-6): void {
  if (typeof tol !== 'number' || !Number.isFinite(tol) || tol < 0) {
    throw new RangeError(`Invalid rotation matrix tolerance: ${String(tol)}`);
  }
  const mt = mat3Transpose(m);
  const mtm = mat3Mul(mt, m);
  const orthoErr = mat3FrobeniusDiff(mtm, MAT3_IDENTITY);
  if (!Number.isFinite(orthoErr) || orthoErr > tol) {
    throw new RangeError(
      `Matrix is not orthogonal: ||M^T M - I||_F = ${orthoErr} > ${tol}`,
    );
  }
  const det = mat3Det(m);
  if (!Number.isFinite(det) || Math.abs(det - 1) > tol) {
    throw new RangeError(
      `Matrix is not right-handed (det != +1): det = ${det}`,
    );
  }
}

/**
 * Convert unit quaternion [x, y, z, w] to a right-handed 3x3 rotation matrix (row-major).
 * Verifies det = +1.
 */
export function quatToMat3(q: ReadonlyQuat): Mat3 {
  const [x, y, z, w] = quatNormalize(q);

  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  const m: Mat3 = [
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

  const det = mat3Det(m);
  if (Math.abs(det - 1) > 1e-6) {
    throw new RangeError(`quatToMat3 produced invalid determinant: ${det}`);
  }
  return m;
}

/**
 * Convert a right-handed 3x3 rotation matrix (row-major) to a unit quaternion [x, y, z, w]
 * using Shepperd's numerically stable method.
 * Verifies orthogonality and det = +1.
 */
export function mat3ToQuat(
  m: ReadonlyMat3,
  options?: { tol?: number; canonicalize?: boolean },
): Quat {
  const tol = options?.tol ?? 1e-6;
  const shouldCanonicalize = options?.canonicalize ?? true;

  assertValidRotationMat3(m, tol);

  const m00 = m[0];
  const m01 = m[1];
  const m02 = m[2];
  const m10 = m[3];
  const m11 = m[4];
  const m12 = m[5];
  const m20 = m[6];
  const m21 = m[7];
  const m22 = m[8];

  const trace = m00 + m11 + m22;
  let x: number;
  let y: number;
  let z: number;
  let w: number;

  if (trace > 0) {
    const s = 2 * Math.sqrt(1 + trace);
    w = 0.25 * s;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 >= m11 && m00 >= m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 >= m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }

  const unit = quatNormalize([x, y, z, w]);
  return shouldCanonicalize ? canonicalizeQuat(unit) : unit;
}

/** 3D vector dot product. */
export function vec3Dot(a: ReadonlyVec3, b: ReadonlyVec3): number {
  return normalizeZero(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
}

/** 3D vector cross product a x b. */
export function vec3Cross(a: ReadonlyVec3, b: ReadonlyVec3): Vec3 {
  return [
    normalizeZero(a[1] * b[2] - a[2] * b[1]),
    normalizeZero(a[2] * b[0] - a[0] * b[2]),
    normalizeZero(a[0] * b[1] - a[1] * b[0]),
  ];
}

/** 3D vector Euclidean norm. */
export function vec3Norm(v: ReadonlyVec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

/** 3D vector subtraction a - b. */
export function vec3Sub(a: ReadonlyVec3, b: ReadonlyVec3): Vec3 {
  return [
    normalizeZero(a[0] - b[0]),
    normalizeZero(a[1] - b[1]),
    normalizeZero(a[2] - b[2]),
  ];
}

/** 3D vector addition a + b. */
export function vec3Add(a: ReadonlyVec3, b: ReadonlyVec3): Vec3 {
  return [
    normalizeZero(a[0] + b[0]),
    normalizeZero(a[1] + b[1]),
    normalizeZero(a[2] + b[2]),
  ];
}

/** 3D vector scalar multiplication s * v. */
export function vec3Scale(v: ReadonlyVec3, s: number): Vec3 {
  return [
    normalizeZero(v[0] * s),
    normalizeZero(v[1] * s),
    normalizeZero(v[2] * s),
  ];
}
