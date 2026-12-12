/**
 * Rigid-body inertia tensors, composite mass properties, and deterministic
 * symmetric 3x3 Jacobi eigendecomposition (Spec 5).
 *
 * SymMat3 layout: [Ixx, Iyy, Izz, Ixy, Ixz, Iyz] (kg·m²).
 */

import {
  assertFinite,
  assertFiniteVec3,
  normalizeZero,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type Vec3,
} from './vec3';
import { canonicalizeQuat, mat3FromQuat, quatFromMat3, type Mat3, type Quat } from './quat';

export type SymMat3 = readonly [
  ixx: number,
  iyy: number,
  izz: number,
  ixy: number,
  ixz: number,
  iyz: number,
];

export interface MassComponent {
  readonly massKg: number;
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly localInertia: SymMat3;
}

export interface JacobiEigenResult {
  readonly eigenvalues: Vec3;
  readonly eigenvectors: Mat3;
  readonly quaternion: Quat;
  readonly sweeps: number;
  readonly relativeFrobeniusError: number;
  readonly degenerateCluster: 'none' | 'double' | 'triple';
  readonly usedFallback: boolean;
}

export interface CompositeMassProperties {
  readonly massKg: number;
  readonly localCom: Vec3;
  readonly inertiaTensor: SymMat3;
  readonly principalInertia: Vec3;
  readonly principalFrame: Quat;
  readonly eigen: JacobiEigenResult;
}

const MAX_JACOBI_SWEEPS = 32;
const JACOBI_CONVERGENCE_REL = 1e-15;
const JACOBI_SKIP_REL = 1e-16;
const JACOBI_DEGENERATE_REL = 1e-12;
const MAX_RECONSTRUCTION_FROB_REL = 1e-10;
const ORTHO_TOL = 1e-12;
const TRIANGLE_REL_TOL = 1e-12;

export function symMat3FromDiag(d: Vec3): SymMat3 {
  return [
    assertFinite(d[0], 'diag[0]'),
    assertFinite(d[1], 'diag[1]'),
    assertFinite(d[2], 'diag[2]'),
    0,
    0,
    0,
  ];
}

/** Solid box inertia about COM: size = [sx, sy, sz] (Spec 5 #5). */
export function boxInertia(massKg: number, size: Vec3): SymMat3 {
  const m = assertFinite(massKg, 'massKg');
  const [sx, sy, sz] = assertFiniteVec3(size, 'boxSize');
  if (!(m > 0) || !(sx > 0) || !(sy > 0) || !(sz > 0)) {
    throw new RangeError(`boxInertia requires positive mass and size: m=${m}, size=[${sx},${sy},${sz}]`);
  }
  const c = m / 12;
  return [
    normalizeZero(c * (sy * sy + sz * sz)),
    normalizeZero(c * (sx * sx + sz * sz)),
    normalizeZero(c * (sx * sx + sy * sy)),
    0,
    0,
    0,
  ];
}

/**
 * Solid or hollow cylinder aligned with local +X axis (Spec 5 #5).
 * Ix = m/2 * (ro^2 + ri^2), Iy = Iz = m/12 * (3*(ro^2 + ri^2) + L^2).
 */
export function cylinderXInertia(
  massKg: number,
  length: number,
  outerRadius: number,
  innerRadius = 0,
): SymMat3 {
  const m = assertFinite(massKg, 'massKg');
  const L = assertFinite(length, 'length');
  const ro = assertFinite(outerRadius, 'outerRadius');
  const ri = assertFinite(innerRadius, 'innerRadius');
  if (!(m > 0) || !(L > 0) || !(ro > 0) || ri < 0 || ri >= ro) {
    throw new RangeError(
      `cylinderXInertia invalid params: m=${m}, L=${L}, ro=${ro}, ri=${ri}`,
    );
  }
  const r2 = ro * ro + ri * ri;
  const ix = 0.5 * m * r2;
  const iyz = (m / 12) * (3 * r2 + L * L);
  return [normalizeZero(ix), normalizeZero(iyz), normalizeZero(iyz), 0, 0, 0];
}

/** Equivalent solid sphere inertia: I = (2/5) * m * r^2 * I3 (Spec 5). */
export function sphereInertia(massKg: number, radius: number): SymMat3 {
  const m = assertFinite(massKg, 'massKg');
  const r = assertFinite(radius, 'radius');
  if (!(m > 0) || !(r > 0)) {
    throw new RangeError(`sphereInertia requires positive mass and radius: m=${m}, r=${r}`);
  }
  const val = normalizeZero(0.4 * m * r * r);
  return [val, val, val, 0, 0, 0];
}

/** Compute R * sym * R^T where R is row-major 3x3. */
export function rotateSymMat3(r: Mat3, sym: SymMat3): SymMat3 {
  const ixx = sym[0], iyy = sym[1], izz = sym[2];
  const ixy = sym[3], ixz = sym[4], iyz = sym[5];

  const r00 = r[0], r01 = r[1], r02 = r[2];
  const r10 = r[3], r11 = r[4], r12 = r[5];
  const r20 = r[6], r21 = r[7], r22 = r[8];

  // B = R * sym
  const b00 = r00 * ixx + r01 * ixy + r02 * ixz;
  const b01 = r00 * ixy + r01 * iyy + r02 * iyz;
  const b02 = r00 * ixz + r01 * iyz + r02 * izz;

  const b10 = r10 * ixx + r11 * ixy + r12 * ixz;
  const b11 = r10 * ixy + r11 * iyy + r12 * iyz;
  const b12 = r10 * ixz + r11 * iyz + r12 * izz;

  const b20 = r20 * ixx + r21 * ixy + r22 * ixz;
  const b21 = r20 * ixy + r21 * iyy + r22 * iyz;
  const b22 = r20 * ixz + r21 * iyz + r22 * izz;

  // C = B * R^T (symmetrized)
  const cxx = b00 * r00 + b01 * r01 + b02 * r02;
  const cyy = b10 * r10 + b11 * r11 + b12 * r12;
  const czz = b20 * r20 + b21 * r21 + b22 * r22;
  const cxy = 0.5 * ((b00 * r10 + b01 * r11 + b02 * r12) + (b10 * r00 + b11 * r01 + b12 * r02));
  const cxz = 0.5 * ((b00 * r20 + b01 * r21 + b02 * r22) + (b20 * r00 + b21 * r01 + b22 * r02));
  const cyz = 0.5 * ((b10 * r20 + b11 * r21 + b12 * r22) + (b20 * r10 + b21 * r11 + b22 * r12));

  return [
    normalizeZero(cxx),
    normalizeZero(cyy),
    normalizeZero(czz),
    normalizeZero(cxy),
    normalizeZero(cxz),
    normalizeZero(cyz),
  ];
}

export function frobeniusNormSymMat3(a: SymMat3): number {
  const s =
    a[0] * a[0] +
    a[1] * a[1] +
    a[2] * a[2] +
    2 * (a[3] * a[3] + a[4] * a[4] + a[5] * a[5]);
  return Math.sqrt(s);
}

export function frobeniusDiffSymMat3(a: SymMat3, b: SymMat3): number {
  const d0 = a[0] - b[0];
  const d1 = a[1] - b[1];
  const d2 = a[2] - b[2];
  const d3 = a[3] - b[3];
  const d4 = a[4] - b[4];
  const d5 = a[5] - b[5];
  return Math.sqrt(
    d0 * d0 + d1 * d1 + d2 * d2 + 2 * (d3 * d3 + d4 * d4 + d5 * d5),
  );
}

function detMat3(m: Mat3): number {
  return (
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6])
  );
}

function orthoErrorMat3(q: Mat3): number {
  // ||Q^T Q - I||_F
  let sumSq = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const dot =
        q[i]! * q[j]! +
        q[3 + i]! * q[3 + j]! +
        q[6 + i]! * q[6 + j]!;
      const diff = dot - (i === j ? 1 : 0);
      sumSq += diff * diff;
    }
  }
  return Math.sqrt(sumSq);
}

function canonicalizeColumnSign(col: Vec3): Vec3 {
  const n = vec3Norm(col);
  if (!(n > 0)) {
    throw new RangeError('Zero-length eigenvector column');
  }
  const u: [number, number, number] = [col[0] / n, col[1] / n, col[2] / n];
  const ax = Math.abs(u[0]);
  const ay = Math.abs(u[1]);
  const az = Math.abs(u[2]);
  // Largest magnitude component; tie-break priority X, Y, Z.
  let idx = 0;
  if (ay > ax && ay >= az) {
    idx = 1;
  } else if (az > ax && az > ay) {
    idx = 2;
  }
  if (u[idx]! < 0) {
    u[0] = -u[0];
    u[1] = -u[1];
    u[2] = -u[2];
  }
  return [normalizeZero(u[0]), normalizeZero(u[1]), normalizeZero(u[2])];
}

function columnsToMat3(c0: Vec3, c1: Vec3, c2: Vec3): Mat3 {
  return [
    normalizeZero(c0[0]), normalizeZero(c1[0]), normalizeZero(c2[0]),
    normalizeZero(c0[1]), normalizeZero(c1[1]), normalizeZero(c2[1]),
    normalizeZero(c0[2]), normalizeZero(c1[2]), normalizeZero(c2[2]),
  ];
}

function buildRightHandedEigenBasis(rawCols: readonly [Vec3, Vec3, Vec3]): Mat3 {
  const c0 = canonicalizeColumnSign(rawCols[0]);
  const c1 = canonicalizeColumnSign(rawCols[1]);
  let c2 = canonicalizeColumnSign(rawCols[2]);
  let q = columnsToMat3(c0, c1, c2);
  if (detMat3(q) < 0) {
    c2 = [normalizeZero(-c2[0]), normalizeZero(-c2[1]), normalizeZero(-c2[2])];
    q = columnsToMat3(c0, c1, c2);
  }
  return q;
}

function buildDegenerateDoubleBasis(
  uniqueAxis: Vec3,
  uniqueSlot: 0 | 2,
): Mat3 {
  const u = canonicalizeColumnSign(uniqueAxis);
  const stdAxes: readonly Vec3[] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  // Project X, Y, Z in order onto the orthogonal complement of u, pick first non-zero.
  let b0: Vec3 | null = null;
  for (const e of stdAxes) {
    const proj = vec3Sub(e, vec3Scale(u, vec3Dot(e, u)));
    const pn = vec3Norm(proj);
    if (pn > 1e-6) {
      b0 = vec3Scale(proj, 1 / pn);
      break;
    }
  }
  if (!b0) {
    throw new RangeError('Failed to construct degenerate orthogonal complement');
  }

  // Second vector via Gram-Schmidt on remaining standard axes (or cross product for exact orthogonality).
  const b1Raw = vec3Cross(u, b0);
  const b1Norm = vec3Norm(b1Raw);
  const b1 = vec3Scale(b1Raw, 1 / b1Norm);

  let cols: [Vec3, Vec3, Vec3];
  if (uniqueSlot === 0) {
    cols = [u, b0, b1];
  } else {
    cols = [b0, b1, u];
  }

  let q = columnsToMat3(cols[0], cols[1], cols[2]);
  if (detMat3(q) < 0) {
    const last = cols[2];
    cols[2] = [normalizeZero(-last[0]), normalizeZero(-last[1]), normalizeZero(-last[2])];
    q = columnsToMat3(cols[0], cols[1], cols[2]);
  }
  return q;
}

function validateEigenSolution(
  I: SymMat3,
  normI: number,
  eigenvalues: Vec3,
  q: Mat3,
): { ok: boolean; relFrobError: number; reason?: string } {
  const [l0, l1, l2] = eigenvalues;
  if (!Number.isFinite(l0) || !Number.isFinite(l1) || !Number.isFinite(l2)) {
    return { ok: false, relFrobError: Number.POSITIVE_INFINITY, reason: 'non-finite eigenvalue' };
  }
  if (!(l0 > 0) || !(l1 > 0) || !(l2 > 0)) {
    return { ok: false, relFrobError: Number.POSITIVE_INFINITY, reason: 'non-positive-definite inertia' };
  }
  // Triangle inequality for ascending eigenvalues: l0 + l1 >= l2
  if (l0 + l1 < l2 * (1 - TRIANGLE_REL_TOL)) {
    return { ok: false, relFrobError: Number.POSITIVE_INFINITY, reason: 'triangle inequality violated' };
  }
  const orthoErr = orthoErrorMat3(q);
  if (!(orthoErr <= ORTHO_TOL)) {
    return { ok: false, relFrobError: Number.POSITIVE_INFINITY, reason: `orthogonality error ${orthoErr}` };
  }
  const det = detMat3(q);
  if (!(Math.abs(det - 1) <= ORTHO_TOL)) {
    return { ok: false, relFrobError: Number.POSITIVE_INFINITY, reason: `det(Q) = ${det} != +1` };
  }
  const reconstructed = rotateSymMat3(q, symMat3FromDiag(eigenvalues));
  const relFrobError = frobeniusDiffSymMat3(reconstructed, I) / normI;
  if (!(relFrobError <= MAX_RECONSTRUCTION_FROB_REL)) {
    return { ok: false, relFrobError, reason: `Frobenius error ${relFrobError} > ${MAX_RECONSTRUCTION_FROB_REL}` };
  }
  return { ok: true, relFrobError };
}

/**
 * Deterministic symmetric 3x3 Jacobi eigendecomposition (Spec 5 additional rules).
 * Fixed pivot order (0,1), (0,2), (1,2), max 32 sweeps, ascending eigenvalues,
 * max-abs positive sign canonicalization (X,Y,Z tie-break), det(Q)=+1,
 * relative 1e-12 degenerate cluster Gram-Schmidt, post-validation + unmodified-basis fallback.
 */
export function jacobiEigenSym3x3(I: SymMat3): JacobiEigenResult {
  const sym: SymMat3 = [
    assertFinite(I[0], 'Ixx'),
    assertFinite(I[1], 'Iyy'),
    assertFinite(I[2], 'Izz'),
    assertFinite(I[3], 'Ixy'),
    assertFinite(I[4], 'Ixz'),
    assertFinite(I[5], 'Iyz'),
  ];
  const normI = frobeniusNormSymMat3(sym);
  if (!(normI > 0) || !Number.isFinite(normI)) {
    throw new RangeError('Zero or non-finite inertia tensor');
  }

  // Mutable 3x3 symmetric working matrix A and eigenvector matrix V (row-major)
  const a = [
    sym[0], sym[3], sym[4],
    sym[3], sym[1], sym[5],
    sym[4], sym[5], sym[2],
  ];
  const v = [
    1, 0, 0,
    0, 1, 0,
    0, 0, 1,
  ];

  const pivots: readonly (readonly [number, number])[] = [
    [0, 1],
    [0, 2],
    [1, 2],
  ];

  let sweeps = 0;
  for (let sweep = 0; sweep < MAX_JACOBI_SWEEPS; sweep++) {
    const offNorm = Math.sqrt(
      2 * (a[1]! * a[1]! + a[2]! * a[2]! + a[5]! * a[5]!),
    );
    if (offNorm <= JACOBI_CONVERGENCE_REL * normI) {
      break;
    }
    sweeps = sweep + 1;

    for (const [p, q] of pivots) {
      const apq = a[p * 3 + q]!;
      if (Math.abs(apq) <= JACOBI_SKIP_REL * normI) {
        continue;
      }
      const app = a[p * 3 + p]!;
      const aqq = a[q * 3 + q]!;
      const tau = (aqq - app) / (2 * apq);
      const t =
        tau >= 0
          ? 1 / (tau + Math.sqrt(1 + tau * tau))
          : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;

      // Update A = G^T A G
      a[p * 3 + p] = app - t * apq;
      a[q * 3 + q] = aqq + t * apq;
      a[p * 3 + q] = 0;
      a[q * 3 + p] = 0;

      const r = 3 - p - q;
      const arp = a[r * 3 + p]!;
      const arq = a[r * 3 + q]!;
      const newArp = c * arp - s * arq;
      const newArq = s * arp + c * arq;
      a[r * 3 + p] = newArp;
      a[p * 3 + r] = newArp;
      a[r * 3 + q] = newArq;
      a[q * 3 + r] = newArq;

      // Update V = V G
      for (let row = 0; row < 3; row++) {
        const vip = v[row * 3 + p]!;
        const viq = v[row * 3 + q]!;
        v[row * 3 + p] = c * vip - s * viq;
        v[row * 3 + q] = s * vip + c * viq;
      }
    }
  }

  const finalOffNorm = Math.sqrt(
    2 * (a[1]! * a[1]! + a[2]! * a[2]! + a[5]! * a[5]!),
  );
  if (finalOffNorm > 1e-12 * normI) {
    throw new RangeError(
      `Jacobi eigensolver did not converge in ${MAX_JACOBI_SWEEPS} sweeps: offNorm=${finalOffNorm}`,
    );
  }

  // Extract eigenpairs and sort ascending by eigenvalue
  const pairs: Array<{ val: number; col: Vec3; origIdx: number }> = [
    { val: a[0]!, col: [v[0]!, v[3]!, v[6]!], origIdx: 0 },
    { val: a[4]!, col: [v[1]!, v[4]!, v[7]!], origIdx: 1 },
    { val: a[8]!, col: [v[2]!, v[5]!, v[8]!], origIdx: 2 },
  ];
  pairs.sort((x, y) => (x.val !== y.val ? x.val - y.val : x.origIdx - y.origIdx));

  const eigenvalues: Vec3 = [
    normalizeZero(pairs[0]!.val),
    normalizeZero(pairs[1]!.val),
    normalizeZero(pairs[2]!.val),
  ];
  const rawCols: readonly [Vec3, Vec3, Vec3] = [
    pairs[0]!.col,
    pairs[1]!.col,
    pairs[2]!.col,
  ];

  // Check relative 1e-12 degeneracy clusters (never unconditionally average distinct eigenvalues)
  const rel01 =
    Math.abs(eigenvalues[1] - eigenvalues[0]) <=
    JACOBI_DEGENERATE_REL * Math.max(Math.abs(eigenvalues[0]), Math.abs(eigenvalues[1]), 1e-30);
  const rel12 =
    Math.abs(eigenvalues[2] - eigenvalues[1]) <=
    JACOBI_DEGENERATE_REL * Math.max(Math.abs(eigenvalues[1]), Math.abs(eigenvalues[2]), 1e-30);

  let degenerateCluster: 'none' | 'double' | 'triple' = 'none';
  let candidateQ: Mat3;

  if (rel01 && rel12) {
    degenerateCluster = 'triple';
    candidateQ = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  } else if (rel01) {
    degenerateCluster = 'double';
    candidateQ = buildDegenerateDoubleBasis(rawCols[2], 2);
  } else if (rel12) {
    degenerateCluster = 'double';
    candidateQ = buildDegenerateDoubleBasis(rawCols[0], 0);
  } else {
    candidateQ = buildRightHandedEigenBasis(rawCols);
  }

  let usedFallback = false;
  let check = validateEigenSolution(sym, normI, eigenvalues, candidateQ);

  if (!check.ok && degenerateCluster !== 'none') {
    // Fallback: re-validate using the unmodified Jacobi eigenbasis (Spec 5)
    usedFallback = true;
    candidateQ = buildRightHandedEigenBasis(rawCols);
    check = validateEigenSolution(sym, normI, eigenvalues, candidateQ);
  }

  if (!check.ok) {
    throw new RangeError(
      `Inertia eigendecomposition validation failed: ${check.reason ?? 'unknown error'}`,
    );
  }

  const quaternion = canonicalizeQuat(quatFromMat3(candidateQ), false);

  return {
    eigenvalues,
    eigenvectors: candidateQ,
    quaternion,
    sweeps,
    relativeFrobeniusError: check.relFrobError,
    degenerateCluster,
    usedFallback,
  };
}

/**
 * Compute composite rigid-body mass, local COM, inertia tensor about COM,
 * and principal axes via Jacobi eigendecomposition (Spec 5 #5).
 */
export function computeCompositeMassProperties(
  components: readonly MassComponent[],
): CompositeMassProperties {
  if (components.length === 0) {
    throw new RangeError('computeCompositeMassProperties requires at least one component');
  }

  let totalMass = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;

  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    const m = assertFinite(comp.massKg, `components[${i}].massKg`);
    if (!(m > 0)) {
      throw new RangeError(`components[${i}].massKg must be positive: ${m}`);
    }
    const p = assertFiniteVec3(comp.position, `components[${i}].position`);
    totalMass += m;
    cx += m * p[0];
    cy += m * p[1];
    cz += m * p[2];
  }

  const invM = 1 / totalMass;
  const localCom: Vec3 = [
    normalizeZero(cx * invM),
    normalizeZero(cy * invM),
    normalizeZero(cz * invM),
  ];

  let ixx = 0;
  let iyy = 0;
  let izz = 0;
  let ixy = 0;
  let ixz = 0;
  let iyz = 0;

  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    const m = comp.massKg;
    const rMat = mat3FromQuat(comp.rotation);
    const rotI = rotateSymMat3(rMat, comp.localInertia);
    const dx = comp.position[0] - localCom[0];
    const dy = comp.position[1] - localCom[1];
    const dz = comp.position[2] - localCom[2];
    const dSq = dx * dx + dy * dy + dz * dz;

    ixx += rotI[0] + m * (dSq - dx * dx);
    iyy += rotI[1] + m * (dSq - dy * dy);
    izz += rotI[2] + m * (dSq - dz * dz);
    ixy += rotI[3] - m * dx * dy;
    ixz += rotI[4] - m * dx * dz;
    iyz += rotI[5] - m * dy * dz;
  }

  const inertiaTensor: SymMat3 = [
    normalizeZero(ixx),
    normalizeZero(iyy),
    normalizeZero(izz),
    normalizeZero(ixy),
    normalizeZero(ixz),
    normalizeZero(iyz),
  ];

  const eigen = jacobiEigenSym3x3(inertiaTensor);

  return {
    massKg: normalizeZero(totalMass),
    localCom,
    inertiaTensor,
    principalInertia: eigen.eigenvalues,
    principalFrame: eigen.quaternion,
    eigen,
  };
}
