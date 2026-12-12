/**
 * 3D Vector arithmetic and IEEE 754 finite/zero normalization (Spec 3.1).
 * Right-handed coordinate system: +X right, +Y up, -Z forward.
 */

export type Vec3 = readonly [x: number, y: number, z: number];

/** Normalize -0 to +0 (Spec 3.1). */
export function normalizeZero(v: number): number {
  return v === 0 ? 0 : v;
}

/** Assert value is a finite IEEE 754 number and normalize -0 to +0. */
export function assertFinite(v: number, label = 'value'): number {
  if (!Number.isFinite(v)) {
    throw new RangeError(`Non-finite ${label}: ${String(v)}`);
  }
  return normalizeZero(v);
}

export function assertFiniteVec3(v: Vec3, label = 'vec3'): Vec3 {
  return [
    assertFinite(v[0], `${label}[0]`),
    assertFinite(v[1], `${label}[1]`),
    assertFinite(v[2], `${label}[2]`),
  ];
}

export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  return [
    normalizeZero(a[0] + b[0]),
    normalizeZero(a[1] + b[1]),
    normalizeZero(a[2] + b[2]),
  ];
}

export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  return [
    normalizeZero(a[0] - b[0]),
    normalizeZero(a[1] - b[1]),
    normalizeZero(a[2] - b[2]),
  ];
}

export function vec3Scale(v: Vec3, s: number): Vec3 {
  return [
    normalizeZero(v[0] * s),
    normalizeZero(v[1] * s),
    normalizeZero(v[2] * s),
  ];
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  return normalizeZero(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
}

export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  return [
    normalizeZero(a[1] * b[2] - a[2] * b[1]),
    normalizeZero(a[2] * b[0] - a[0] * b[2]),
    normalizeZero(a[0] * b[1] - a[1] * b[0]),
  ];
}

export function vec3NormSq(v: Vec3): number {
  return normalizeZero(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}

export function vec3Norm(v: Vec3): number {
  return Math.sqrt(vec3NormSq(v));
}

export function vec3Normalize(v: Vec3): Vec3 {
  const f = assertFiniteVec3(v, 'vec3Normalize');
  const n = vec3Norm(f);
  if (!(n > 0) || !Number.isFinite(n)) {
    throw new RangeError(`Cannot normalize zero-length vector: [${f[0]}, ${f[1]}, ${f[2]}]`);
  }
  const inv = 1 / n;
  return [
    normalizeZero(f[0] * inv),
    normalizeZero(f[1] * inv),
    normalizeZero(f[2] * inv),
  ];
}
