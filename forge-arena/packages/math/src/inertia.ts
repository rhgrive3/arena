/**
 * Rigid body mass, center of mass, inertia tensor composition, and normative
 * symmetric 3x3 Jacobi eigendecomposition per FORGE ARENA Design Spec v1.3 Section 5.
 * Pure deterministic module: zero dependency on DOM, Three.js, or wall-clock time.
 */

import {
  MAT3_IDENTITY,
  QUAT_IDENTITY,
  assertFinite,
  canonicalizeQuat,
  mat3Det,
  mat3FrobeniusDiff,
  mat3FrobeniusNorm,
  mat3Mul,
  mat3ToQuat,
  mat3Transpose,
  normalizeZero,
  quatToMat3,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type Mat3,
  type Quat,
  type ReadonlyMat3,
  type ReadonlyQuat,
  type ReadonlyVec3,
  type Vec3,
} from './quaternion';

export const JACOBI_MAX_SWEEPS = 32;
export const DEGENERATE_CLUSTER_REL_TOL = 1e-12;
export const RECONSTRUCTION_REL_FROBENIUS_TOL = 1e-10;
export const ORTHOGONALITY_TOL = 1e-12;

const JACOBI_PIVOTS: readonly (readonly [number, number])[] = [
  [0, 1],
  [0, 2],
  [1, 2],
];

const CARDINAL_AXES: readonly ReadonlyVec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

/** Error thrown when inertia tensor decomposition fails numerical validity checks. */
export class InertiaNumericalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InertiaNumericalError';
  }
}

export interface MassComponent {
  /** Component mass in kg (> 0). */
  mass: number;
  /** Component COM position in assembly/body local frame [x, y, z] (m). */
  position: ReadonlyVec3;
  /** Component orientation quaternion [x, y, z, w] (defaults to identity). */
  rotation?: ReadonlyQuat;
  /** Component local inertia tensor about its own COM (row-major 3x3 symmetric, kg*m^2). */
  inertia: ReadonlyMat3;
}

export interface InertiaDecompositionResult {
  principalInertia: Vec3;
  principalAxesMat3: Mat3;
  principalAxesQuat: Quat;
  frobeniusRelError: number;
  sweeps: number;
}

export interface CompositeMassProperties {
  mass: number;
  centerOfMass: Vec3;
  inertiaTensor: Mat3;
  principalInertia: Vec3;
  principalAxesQuat: Quat;
  frobeniusRelError: number;
  sweeps: number;
}

function assertPositiveFinite(v: number, label: string): number {
  const f = assertFinite(v, label);
  if (!(f > 0)) {
    throw new RangeError(`${label} must be > 0, got ${f}`);
  }
  return f;
}

function diagMat3(d0: number, d1: number, d2: number): Mat3 {
  return [
    normalizeZero(d0),
    0,
    0,
    0,
    normalizeZero(d1),
    0,
    0,
    0,
    normalizeZero(d2),
  ];
}

/**
 * Inertia tensor of a uniform solid box about its COM (Section 5):
 * diag(m/12*(sy^2 + sz^2), m/12*(sx^2 + sz^2), m/12*(sx^2 + sy^2)).
 */
export function boxInertia(m: number, sx: number, sy: number, sz: number): Mat3 {
  const mass = assertPositiveFinite(m, 'mass');
  const x = assertPositiveFinite(sx, 'sx');
  const y = assertPositiveFinite(sy, 'sy');
  const z = assertPositiveFinite(sz, 'sz');
  const k = mass / 12;
  return diagMat3(k * (y * y + z * z), k * (x * x + z * z), k * (x * x + y * y));
}

/**
 * Inertia tensor of a uniform cylinder or hollow tube aligned with the +X axis about its COM (Section 5):
 * Ix = (m/2) * (ro^2 + ri^2)
 * Iy = Iz = (m/12) * (3 * (ro^2 + ri^2) + length^2)
 */
export function cylinderXInertia(
  m: number,
  length: number,
  outerRadius: number,
  innerRadius = 0,
): Mat3 {
  const mass = assertPositiveFinite(m, 'mass');
  const len = assertPositiveFinite(length, 'length');
  const ro = assertPositiveFinite(outerRadius, 'outerRadius');
  const ri = assertFinite(innerRadius, 'innerRadius');
  if (ri < 0 || ri >= ro) {
    throw new RangeError(
      `innerRadius must satisfy 0 <= innerRadius < outerRadius, got ri=${ri}, ro=${ro}`,
    );
  }
  const r2Sum = ro * ro + ri * ri;
  const ix = 0.5 * mass * r2Sum;
  const iyz = (mass / 12) * (3 * r2Sum + len * len);
  return diagMat3(ix, iyz, iyz);
}

/**
 * Inertia tensor of a uniform solid sphere (or equivalent joint fastener sphere) about its COM (Section 5):
 * I = (2/5) * m * r^2 * I3.
 */
export function sphereInertia(m: number, r: number): Mat3 {
  const mass = assertPositiveFinite(m, 'mass');
  const radius = assertPositiveFinite(r, 'radius');
  const val = 0.4 * mass * radius * radius;
  return diagMat3(val, val, val);
}

/** Reconstruct inertia tensor I = Q * diag(principalInertia) * Q^T from principal values and quaternion. */
export function reconstructInertiaTensor(
  principalInertia: ReadonlyVec3,
  principalAxesQuat: ReadonlyQuat,
): Mat3 {
  const qMat = quatToMat3(principalAxesQuat);
  return reconstructFromMat3(principalInertia, qMat);
}

function reconstructFromMat3(
  principalInertia: ReadonlyVec3,
  qMat: ReadonlyMat3,
): Mat3 {
  const d = diagMat3(principalInertia[0], principalInertia[1], principalInertia[2]);
  const qd = mat3Mul(qMat, d);
  return mat3Mul(qd, mat3Transpose(qMat));
}

function colsToMat3(c0: ReadonlyVec3, c1: ReadonlyVec3, c2: ReadonlyVec3): Mat3 {
  return [
    normalizeZero(c0[0]),
    normalizeZero(c1[0]),
    normalizeZero(c2[0]),
    normalizeZero(c0[1]),
    normalizeZero(c1[1]),
    normalizeZero(c2[1]),
    normalizeZero(c0[2]),
    normalizeZero(c1[2]),
    normalizeZero(c2[2]),
  ];
}

function canonicalizeEigenvectorSign(v: ReadonlyVec3): Vec3 {
  const a0 = Math.abs(v[0]);
  const a1 = Math.abs(v[1]);
  const a2 = Math.abs(v[2]);

  // Tie-break order: X (0), Y (1), Z (2) using strict '>'.
  let maxIdx = 0;
  let maxVal = a0;
  if (a1 > maxVal) {
    maxIdx = 1;
    maxVal = a1;
  }
  if (a2 > maxVal) {
    maxIdx = 2;
  }

  const sign = v[maxIdx]! < 0 ? -1 : 1;
  return [
    normalizeZero(sign * v[0]),
    normalizeZero(sign * v[1]),
    normalizeZero(sign * v[2]),
  ];
}

function signCanonicalizeBasis(cols: readonly [Vec3, Vec3, Vec3]): [Vec3, Vec3, Vec3] {
  const u0 = canonicalizeEigenvectorSign(cols[0]);
  const u1 = canonicalizeEigenvectorSign(cols[1]);
  let u2 = canonicalizeEigenvectorSign(cols[2]);

  const det = vec3Dot(u0, vec3Cross(u1, u2));
  if (det < 0) {
    u2 = [normalizeZero(-u2[0]), normalizeZero(-u2[1]), normalizeZero(-u2[2])];
  }
  return [u0, u1, u2];
}

function relDiff(a: number, b: number): number {
  const denom = Math.max(Math.abs(a), Math.abs(b), 1e-30);
  return Math.abs(a - b) / denom;
}

/**
 * Project X, Y, Z in order onto the 2D subspace orthogonal to `normal`
 * and apply Gram-Schmidt to obtain two orthonormal vectors spanning the subspace.
 */
function gramSchmidt2DSubspace(normal: ReadonlyVec3): [Vec3, Vec3] {
  const chosen: Vec3[] = [];
  for (const axis of CARDINAL_AXES) {
    // Project onto plane orthogonal to normal
    const dotN = vec3Dot(axis, normal);
    let proj = vec3Sub(axis, vec3Scale(normal, dotN));

    // Orthogonalize against previously chosen vector(s)
    for (const prev of chosen) {
      const dotP = vec3Dot(proj, prev);
      proj = vec3Sub(proj, vec3Scale(prev, dotP));
    }

    const norm = vec3Norm(proj);
    if (norm > 1e-9) {
      let unit = vec3Scale(proj, 1 / norm);
      // One re-orthogonalization pass for full float64 precision
      const rDotN = vec3Dot(unit, normal);
      unit = vec3Sub(unit, vec3Scale(normal, rDotN));
      for (const prev of chosen) {
        const rDotP = vec3Dot(unit, prev);
        unit = vec3Sub(unit, vec3Scale(prev, rDotP));
      }
      const rNorm = vec3Norm(unit);
      if (rNorm > 1e-9) {
        chosen.push(vec3Scale(unit, 1 / rNorm));
        if (chosen.length === 2) {
          break;
        }
      }
    }
  }

  if (chosen.length !== 2) {
    throw new InertiaNumericalError('Failed to construct 2D degenerate eigenbasis');
  }
  return [chosen[0]!, chosen[1]!];
}

interface BasisValidation {
  ok: boolean;
  frobeniusRelError: number;
  reason?: string;
}

function validateEigenBasis(
  origSym: ReadonlyMat3,
  origNorm: number,
  lambdas: ReadonlyVec3,
  qMat: ReadonlyMat3,
): BasisValidation {
  const [l0, l1, l2] = lambdas;
  if (!Number.isFinite(l0) || !Number.isFinite(l1) || !Number.isFinite(l2)) {
    return { ok: false, frobeniusRelError: Infinity, reason: 'Non-finite principal inertia' };
  }
  if (!(l0 > 0 && l1 > 0 && l2 > 0)) {
    return {
      ok: false,
      frobeniusRelError: Infinity,
      reason: `Inertia tensor is not positive definite: [${l0}, ${l1}, ${l2}]`,
    };
  }

  // Triangle inequality for physical rigid body inertia (sorted ascending: l0 + l1 >= l2).
  // Allow tiny float64 rounding slack (1e-12 * origNorm) for thin-plate limit.
  const triSlack = 1e-12 * origNorm;
  if (l0 + l1 < l2 - triSlack) {
    return {
      ok: false,
      frobeniusRelError: Infinity,
      reason: `Principal inertias violate triangle inequality: ${l0} + ${l1} < ${l2}`,
    };
  }

  // Orthogonality & det = +1
  const qtq = mat3Mul(mat3Transpose(qMat), qMat);
  const orthoErr = mat3FrobeniusDiff(qtq, MAT3_IDENTITY);
  if (!Number.isFinite(orthoErr) || orthoErr > ORTHOGONALITY_TOL) {
    return {
      ok: false,
      frobeniusRelError: Infinity,
      reason: `Eigenbasis not orthogonal: ||Q^T Q - I||_F = ${orthoErr}`,
    };
  }
  const det = mat3Det(qMat);
  if (!Number.isFinite(det) || Math.abs(det - 1) > ORTHOGONALITY_TOL) {
    return {
      ok: false,
      frobeniusRelError: Infinity,
      reason: `Eigenbasis not right-handed: det(Q) = ${det}`,
    };
  }

  // Reconstruction relative Frobenius error <= 1e-10
  const recon = reconstructFromMat3(lambdas, qMat);
  const relErr = mat3FrobeniusDiff(recon, origSym) / origNorm;
  if (!Number.isFinite(relErr) || relErr > RECONSTRUCTION_REL_FROBENIUS_TOL) {
    return {
      ok: false,
      frobeniusRelError: relErr,
      reason: `Reconstruction relative Frobenius error ${relErr} > ${RECONSTRUCTION_REL_FROBENIUS_TOL}`,
    };
  }

  return { ok: true, frobeniusRelError: relErr };
}

/**
 * Normative symmetric 3x3 Jacobi eigendecomposition per FORGE ARENA Section 5:
 * - Fixed pivot order (0,1), (0,2), (1,2), max 32 sweeps, off-diagonal residual check
 * - Ascending eigenvalue order
 * - Eigenvector sign canonicalization (max-abs component positive, tie-break X,Y,Z) & det(Q)=+1
 * - Degenerate cluster (relative <= 1e-12) X,Y,Z projection Gram-Schmidt right-handed basis
 * - Full validation (Frobenius rel err <= 1e-10, positive definite, orthonormal, det=+1, triangle inequality)
 *   with fallback to unmodified Jacobi eigenbasis before throwing InertiaNumericalError.
 */
export function decomposeInertiaTensor(inertia: ReadonlyMat3): InertiaDecompositionResult {
  for (let i = 0; i < 9; i++) {
    assertFinite(inertia[i]!, `inertia[${i}]`);
  }

  const rawNorm = mat3FrobeniusNorm(inertia);
  if (!(rawNorm > 0) || !Number.isFinite(rawNorm)) {
    throw new InertiaNumericalError('Inertia tensor has zero or non-finite Frobenius norm');
  }

  // Symmetry check
  const asym = Math.max(
    Math.abs(inertia[1] - inertia[3]),
    Math.abs(inertia[2] - inertia[6]),
    Math.abs(inertia[5] - inertia[7]),
  );
  if (asym > 1e-10 * rawNorm) {
    throw new InertiaNumericalError(`Inertia tensor is not symmetric (max asymmetry ${asym})`);
  }

  // Exact symmetric copy A and eigenvector matrix Q = I3
  const a01 = 0.5 * (inertia[1] + inertia[3]);
  const a02 = 0.5 * (inertia[2] + inertia[6]);
  const a12 = 0.5 * (inertia[5] + inertia[7]);
  const origSym: Mat3 = [
    normalizeZero(inertia[0]),
    normalizeZero(a01),
    normalizeZero(a02),
    normalizeZero(a01),
    normalizeZero(inertia[4]),
    normalizeZero(a12),
    normalizeZero(a02),
    normalizeZero(a12),
    normalizeZero(inertia[8]),
  ];
  const origNorm = mat3FrobeniusNorm(origSym);

  // Working 3x3 arrays
  const A: number[] = [...origSym];
  const Q: number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1];

  const offDiagTol = 1e-15 * origNorm;
  const pivotSkipTol = 1e-16 * origNorm;
  let sweeps = 0;

  const offDiagNorm = (): number =>
    Math.sqrt(2 * (A[1]! * A[1]! + A[2]! * A[2]! + A[5]! * A[5]!));

  for (let s = 1; s <= JACOBI_MAX_SWEEPS; s++) {
    if (offDiagNorm() <= offDiagTol) {
      break;
    }
    sweeps = s;
    for (const [p, q] of JACOBI_PIVOTS) {
      const apq = A[p * 3 + q]!;
      if (Math.abs(apq) <= pivotSkipTol) {
        continue;
      }
      const app = A[p * 3 + p]!;
      const aqq = A[q * 3 + q]!;
      const tau = (aqq - app) / (2 * apq);
      const t =
        tau >= 0
          ? 1 / (tau + Math.sqrt(1 + tau * tau))
          : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const sn = t * c;

      A[p * 3 + p] = app - t * apq;
      A[q * 3 + q] = aqq + t * apq;
      A[p * 3 + q] = 0;
      A[q * 3 + p] = 0;

      // Update the third index r
      const r = 3 - p - q;
      const arp = A[r * 3 + p]!;
      const arq = A[r * 3 + q]!;
      const newArp = c * arp - sn * arq;
      const newArq = sn * arp + c * arq;
      A[r * 3 + p] = newArp;
      A[p * 3 + r] = newArp;
      A[r * 3 + q] = newArq;
      A[q * 3 + r] = newArq;

      // Accumulate eigenvector matrix Q = Q * G
      for (let k = 0; k < 3; k++) {
        const qkp = Q[k * 3 + p]!;
        const qkq = Q[k * 3 + q]!;
        Q[k * 3 + p] = c * qkp - sn * qkq;
        Q[k * 3 + q] = sn * qkp + c * qkq;
      }
    }
  }

  const finalOffNorm = offDiagNorm();
  if (!Number.isFinite(finalOffNorm) || finalOffNorm / origNorm > RECONSTRUCTION_REL_FROBENIUS_TOL) {
    throw new InertiaNumericalError(
      `Jacobi did not converge within ${JACOBI_MAX_SWEEPS} sweeps: off-diagonal rel residual = ${finalOffNorm / origNorm}`,
    );
  }

  // Extract eigenvalues and eigenvector columns, then sort ascending
  const pairs: Array<{ lambda: number; vec: Vec3 }> = [
    { lambda: normalizeZero(A[0]!), vec: [Q[0]!, Q[3]!, Q[6]!] },
    { lambda: normalizeZero(A[4]!), vec: [Q[1]!, Q[4]!, Q[7]!] },
    { lambda: normalizeZero(A[8]!), vec: [Q[2]!, Q[5]!, Q[8]!] },
  ];
  pairs.sort((x, y) => x.lambda - y.lambda);

  const lambdas: Vec3 = [pairs[0]!.lambda, pairs[1]!.lambda, pairs[2]!.lambda];
  const rawBasis = signCanonicalizeBasis([pairs[0]!.vec, pairs[1]!.vec, pairs[2]!.vec]);
  const rawQ = colsToMat3(rawBasis[0], rawBasis[1], rawBasis[2]);

  // Degenerate cluster detection (relative 1e-12) without averaging eigenvalues
  const deg01 = relDiff(lambdas[0], lambdas[1]) <= DEGENERATE_CLUSTER_REL_TOL;
  const deg12 = relDiff(lambdas[1], lambdas[2]) <= DEGENERATE_CLUSTER_REL_TOL;
  const deg02 = relDiff(lambdas[0], lambdas[2]) <= DEGENERATE_CLUSTER_REL_TOL;

  let candidateQ: Mat3 = rawQ;
  let modifiedForDegeneracy = false;

  if (deg02) {
    // Triple degenerate (sphere): X, Y, Z projection Gram-Schmidt yields identity
    candidateQ = [...MAT3_IDENTITY] as Mat3;
    modifiedForDegeneracy = true;
  } else if (deg01) {
    // Double degenerate {0, 1}, distinct eigenvector u2
    const u2 = rawBasis[2];
    const [w0, w1Initial] = gramSchmidt2DSubspace(u2);
    let w1 = w1Initial;
    if (vec3Dot(w0, vec3Cross(w1, u2)) < 0) {
      w1 = [normalizeZero(-w1[0]), normalizeZero(-w1[1]), normalizeZero(-w1[2])];
    }
    candidateQ = colsToMat3(w0, w1, u2);
    modifiedForDegeneracy = true;
  } else if (deg12) {
    // Double degenerate {1, 2}, distinct eigenvector u0
    const u0 = rawBasis[0];
    const [w1, w2Initial] = gramSchmidt2DSubspace(u0);
    let w2 = w2Initial;
    if (vec3Dot(u0, vec3Cross(w1, w2)) < 0) {
      w2 = [normalizeZero(-w2[0]), normalizeZero(-w2[1]), normalizeZero(-w2[2])];
    }
    candidateQ = colsToMat3(u0, w1, w2);
    modifiedForDegeneracy = true;
  }

  let validation = validateEigenBasis(origSym, origNorm, lambdas, candidateQ);
  let chosenQ = candidateQ;

  if (!validation.ok && modifiedForDegeneracy) {
    // Fallback: re-validate with unmodified Jacobi eigenbasis per Section 5
    const fallbackValidation = validateEigenBasis(origSym, origNorm, lambdas, rawQ);
    if (fallbackValidation.ok) {
      validation = fallbackValidation;
      chosenQ = rawQ;
    } else {
      throw new InertiaNumericalError(
        `Inertia decomposition failed both degenerate-adjusted (${validation.reason}) and raw Jacobi (${fallbackValidation.reason}) validation`,
      );
    }
  } else if (!validation.ok) {
    throw new InertiaNumericalError(
      `Inertia decomposition validation failed: ${validation.reason}`,
    );
  }

  const principalAxesQuat = canonicalizeQuat(
    mat3ToQuat(chosenQ, { tol: 1e-8, canonicalize: false }),
  );

  // Verify quaternion-reconstructed inertia still meets physical accuracy
  const quatRecon = reconstructInertiaTensor(lambdas, principalAxesQuat);
  const quatRelErr = mat3FrobeniusDiff(quatRecon, origSym) / origNorm;
  if (!Number.isFinite(quatRelErr) || quatRelErr > RECONSTRUCTION_REL_FROBENIUS_TOL) {
    throw new InertiaNumericalError(
      `Canonical quaternion reconstruction relative Frobenius error ${quatRelErr} > ${RECONSTRUCTION_REL_FROBENIUS_TOL}`,
    );
  }

  return {
    principalInertia: lambdas,
    principalAxesMat3: chosenQ,
    principalAxesQuat,
    frobeniusRelError: Math.max(validation.frobeniusRelError, quatRelErr),
    sweeps,
  };
}

/**
 * Compose total mass, center of mass, and inertia tensor about the composite COM
 * using the parallel axis theorem (Section 5), then decompose into principal axes.
 */
export function composeCompositeMassProperties(
  components: readonly MassComponent[],
): CompositeMassProperties {
  if (components.length === 0) {
    throw new RangeError('composeCompositeMassProperties requires at least one component');
  }

  let totalMass = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;

  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    const m = assertPositiveFinite(comp.mass, `components[${i}].mass`);
    const px = assertFinite(comp.position[0], `components[${i}].position[0]`);
    const py = assertFinite(comp.position[1], `components[${i}].position[1]`);
    const pz = assertFinite(comp.position[2], `components[${i}].position[2]`);
    totalMass += m;
    cx += m * px;
    cy += m * py;
    cz += m * pz;
  }

  if (!(totalMass > 0) || !Number.isFinite(totalMass)) {
    throw new InertiaNumericalError(`Invalid total mass: ${totalMass}`);
  }

  const centerOfMass: Vec3 = [
    normalizeZero(cx / totalMass),
    normalizeZero(cy / totalMass),
    normalizeZero(cz / totalMass),
  ];

  // Accumulate I = sum(R_i I_i R_i^T + m_i * ((d_i . d_i) I3 - d_i d_i^T))
  let i00 = 0;
  let i01 = 0;
  let i02 = 0;
  let i11 = 0;
  let i12 = 0;
  let i22 = 0;

  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    const m = comp.mass;
    const rot = comp.rotation ?? QUAT_IDENTITY;
    const R = quatToMat3(rot);
    const Rt = mat3Transpose(R);
    const Irot = mat3Mul(mat3Mul(R, comp.inertia), Rt);

    const dx = comp.position[0] - centerOfMass[0];
    const dy = comp.position[1] - centerOfMass[1];
    const dz = comp.position[2] - centerOfMass[2];
    const d2 = dx * dx + dy * dy + dz * dz;

    i00 += Irot[0] + m * (d2 - dx * dx);
    i01 += 0.5 * (Irot[1] + Irot[3]) - m * dx * dy;
    i02 += 0.5 * (Irot[2] + Irot[6]) - m * dx * dz;
    i11 += Irot[4] + m * (d2 - dy * dy);
    i12 += 0.5 * (Irot[5] + Irot[7]) - m * dy * dz;
    i22 += Irot[8] + m * (d2 - dz * dz);
  }

  const inertiaTensor: Mat3 = [
    normalizeZero(i00),
    normalizeZero(i01),
    normalizeZero(i02),
    normalizeZero(i01),
    normalizeZero(i11),
    normalizeZero(i12),
    normalizeZero(i02),
    normalizeZero(i12),
    normalizeZero(i22),
  ];

  const decomp = decomposeInertiaTensor(inertiaTensor);

  return {
    mass: normalizeZero(totalMass),
    centerOfMass,
    inertiaTensor,
    principalInertia: decomp.principalInertia,
    principalAxesQuat: decomp.principalAxesQuat,
    frobeniusRelError: decomp.frobeniusRelError,
    sweeps: decomp.sweeps,
  };
}

/** Invert an invertible 3x3 matrix (used for analytical angular acceleration I^-1 * tau). */
export function invertMat3(m: ReadonlyMat3): Mat3 {
  const norm = mat3FrobeniusNorm(m);
  const scale = norm * norm * norm;
  const det = mat3Det(m);
  if (
    !Number.isFinite(norm) ||
    !Number.isFinite(scale) ||
    scale === 0 ||
    !Number.isFinite(det) ||
    Math.abs(det) <= 1e-30 * scale
  ) {
    throw new InertiaNumericalError(`Matrix is singular (det = ${det}, norm = ${norm})`);
  }
  const invDet = 1 / det;
  const m00 = m[0], m01 = m[1], m02 = m[2];
  const m10 = m[3], m11 = m[4], m12 = m[5];
  const m20 = m[6], m21 = m[7], m22 = m[8];

  const inv: Mat3 = [
    normalizeZero((m11 * m22 - m12 * m21) * invDet),
    normalizeZero((m02 * m21 - m01 * m22) * invDet),
    normalizeZero((m01 * m12 - m02 * m11) * invDet),
    normalizeZero((m12 * m20 - m10 * m22) * invDet),
    normalizeZero((m00 * m22 - m02 * m20) * invDet),
    normalizeZero((m02 * m10 - m00 * m12) * invDet),
    normalizeZero((m10 * m21 - m11 * m20) * invDet),
    normalizeZero((m01 * m20 - m00 * m21) * invDet),
    normalizeZero((m00 * m11 - m01 * m10) * invDet),
  ];
  for (let i = 0; i < 9; i++) {
    if (!Number.isFinite(inv[i]!)) {
      throw new InertiaNumericalError(`Matrix inverse produced non-finite entry at index ${i}`);
    }
  }
  return inv;
}
