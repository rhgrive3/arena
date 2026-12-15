/**
 * S1 standard linear slider unit geometry, validation, and full-stroke sweep check
 * per FORGE ARENA Design Spec v1.3 Sections 3.2, 4, and 5.
 *
 * Pure deterministic module: zero DOM, Three.js, Node, trig, or wall-clock dependencies.
 */

import {
  canonicalizeQuat,
  cylinderXInertia,
  mat3ToQuat,
  normalizeZero,
  quatRotateVec3,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type Mat3,
  type Quat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

import {
  computePairSeparation,
  MAX_ALLOWED_PENETRATION_M,
  MAX_ALLOWED_VOLUME_RATIO,
  evaluatePairInterference,
  signedDistanceToCollider,
  type InterferenceCollider,
  type PairInterferenceResult,
} from './interference';

// Normative S1 constants (Design Spec v1.3 Sections 3.2 & 4)
export const S1_INITIAL_SEPARATION_M = 0.3;
export const S1_AXIAL_TOL_M = 0.001;
export const S1_LATERAL_TOL_M = 0.001;
export const S1_AXIS_DOT_MIN = 0.99999;
export const S1_AXIS_NORM_TOL = 1e-5;
export const S1_LEVER_TILT_TOL_M = 0.0005;
/** Exterior surface anchor tolerance matching `joints-anchors.ts` (0.5 mm). */
export const S1_SURFACE_ANCHOR_TOL_M = 0.0005;

export const S1_LIMIT_MIN_M = -0.06;
export const S1_LIMIT_MAX_M = 0.06;

export const S1_SLEEVE_LENGTH_M = 0.2;
export const S1_SLEEVE_OUTER_RADIUS_M = 0.025;
export const S1_SLEEVE_INNER_RADIUS_M = 0.014;
export const S1_SLEEVE_MASS_KG = 0.24;

export const S1_ROD_LENGTH_M = 0.19;
export const S1_ROD_RADIUS_M = 0.012;
export const S1_ROD_MASS_KG = 0.24;

export const S1_COST_CR = 20;
export const S1_SPRING_K_MIN = 0;
export const S1_SPRING_K_MAX = 5000;
export const S1_SPRING_C_MIN = 0;
export const S1_SPRING_C_MAX = 300;

/** Initial uniform stroke intervals for conservative hostA-vs-hostB sweep verification. */
const SWEEP_SAMPLE_STEPS = 16;
/** Maximum adaptive bisection depth when separation < halfStep (leaf halfStep < 0.03 mm). */
const SWEEP_MAX_SUBDIV_DEPTH = 8;

export interface S1SpringSpec {
  readonly k: number;
  readonly c: number;
  readonly rest: number;
}

export interface S1SliderInput {
  readonly jointId: string;
  readonly hostA: InterferenceCollider;
  readonly hostB: InterferenceCollider;
  readonly anchorALocal: ReadonlyVec3;
  readonly anchorBLocal: ReadonlyVec3;
  readonly axisALocal: ReadonlyVec3;
  readonly axisBLocal: ReadonlyVec3;
  readonly limit: readonly [number, number];
  readonly spring: S1SpringSpec | null;
  /**
   * When true, skips axis alignment checks already performed by `joints-anchors.ts`
   * to avoid duplicate diagnostics in the integrated assembly pipeline.
   */
  readonly skipAxisAlignmentCheck?: boolean;
  /**
   * When true, skips exterior surface anchor checks already performed by `joints-anchors.ts`
   * to avoid duplicate diagnostics in the integrated assembly pipeline.
   */
  readonly skipSurfaceAnchorCheck?: boolean;
  /**
   * When true, skips initial 0.30m separation checks already performed by `joints-anchors.ts`
   * to avoid duplicate diagnostics in the integrated assembly pipeline.
   */
  readonly skipSeparationCheck?: boolean;
}

export interface S1ValidationIssue {
  readonly code:
    | 'S1_INVALID_LIMIT'
    | 'S1_INVALID_SPRING'
    | 'S1_INVALID_AXIS'
    | 'S1_AXIS_MISMATCH'
    | 'S1_SEPARATION_ERROR'
    | 'S1_ANCHOR_NOT_ON_SURFACE'
    | 'S1_SWEEP_INTERFERENCE';
  readonly jointId: string;
  readonly path: string;
  readonly message: string;
}

export interface S1PartGeometry {
  readonly collider: InterferenceCollider;
  readonly massKg: number;
  readonly lengthM: number;
  readonly outerRadiusM: number;
  readonly innerRadiusM: number;
  readonly localInertia: Mat3;
}

export interface S1UnitGeometry {
  readonly jointId: string;
  readonly hostAPartId: string;
  readonly hostBPartId: string;
  readonly worldAnchorA: Vec3;
  readonly worldAnchorB: Vec3;
  /** Unit axis pointing from host A toward host B. */
  readonly worldAxis: Vec3;
  /** Canonical quaternion aligning local +X to `worldAxis`. */
  readonly worldRotation: Quat;
  readonly initialSeparationM: number;
  readonly axialErrorM: number;
  readonly lateralErrorM: number;
  readonly limit: readonly [number, number];
  readonly initialInsertionM: number;
  readonly minInsertionM: number;
  readonly maxInsertionM: number;
  readonly minSleeveToHostBClearanceM: number;
  readonly minRodToHostAClearanceM: number;
  readonly sleeve: S1PartGeometry;
  readonly rod: S1PartGeometry;
}

export interface S1ValidationResult {
  readonly ok: boolean;
  readonly unit: S1UnitGeometry | null;
  readonly issues: S1ValidationIssue[];
  readonly sweepInterferences: PairInterferenceResult[];
}

/**
 * Single canonical right-handed unit quaternion aligning local +X to `unitX`.
 * Pure algebraic implementation (zero trig calls), canonicalized via `canonicalizeQuat`.
 */
export function quatFromXAxis(unitX: ReadonlyVec3): Quat {
  const nLen = vec3Norm(unitX);
  if (!(nLen > 1e-12) || !Number.isFinite(nLen)) {
    throw new RangeError('quatFromXAxis requires a non-zero finite axis');
  }
  const ex: Vec3 = [
    normalizeZero(unitX[0] / nLen),
    normalizeZero(unitX[1] / nLen),
    normalizeZero(unitX[2] / nLen),
  ];

  const ref: Vec3 = Math.abs(ex[1]) < 0.9 ? [0, 1, 0] : [0, 0, 1];
  const rawZ = vec3Cross(ex, ref);
  const zLen = vec3Norm(rawZ);
  const ez: Vec3 = [
    normalizeZero(rawZ[0] / zLen),
    normalizeZero(rawZ[1] / zLen),
    normalizeZero(rawZ[2] / zLen),
  ];
  const ey = vec3Cross(ez, ex);

  // Columns are [ex, ey, ez] => row-major Mat3
  const rotMat: Mat3 = [
    ex[0],
    ey[0],
    ez[0],
    ex[1],
    ey[1],
    ez[1],
    ex[2],
    ey[2],
    ez[2],
  ];

  return canonicalizeQuat(mat3ToQuat(rotMat, { tol: 1e-8, canonicalize: false }));
}

/**
 * Conservatively verify that `hostA` and translated `hostB(s)` do not interfere anywhere
 * on the continuous stroke interval `[sMin, sMax]` (H-02).
 *
 * Uses the Lipschitz translation bound: for any `s` in `[sMid - halfSpan, sMid + halfSpan]`,
 * every point of `hostB(s)` shifts by at most `halfSpan` relative to `hostB(sMid)`.
 * - If `signedSeparation(hostA, hostB(sMid)) >= halfSpan`, the entire interval is proven clear.
 * - Otherwise, adaptively bisects up to `SWEEP_MAX_SUBDIV_DEPTH` and checks exact interference.
 */
function checkHostSweepInterval(
  hostA: InterferenceCollider,
  hostB: InterferenceCollider,
  worldAxis: ReadonlyVec3,
  sMin: number,
  sMax: number,
  depth: number,
): { readonly strokeM: number; readonly interference: PairInterferenceResult } | null {
  const sMid = normalizeZero(0.5 * (sMin + sMax));
  const halfSpan = Math.max(0, 0.5 * (sMax - sMin));

  const shiftedMid: InterferenceCollider = {
    ...hostB,
    worldCenter: vec3Add(hostB.worldCenter, vec3Scale(worldAxis, sMid)),
  };

  const sepMid = computePairSeparation(hostA, shiftedMid);
  // Strictly proven clear over the entire continuous interval [sMin, sMax]
  if (sepMid.signedSeparation >= halfSpan + 1e-12) {
    return null;
  }

  // Direct violation at midpoint
  if (sepMid.penetrationDepth > 0) {
    const resMid = evaluatePairInterference(hostA, shiftedMid);
    if (!resMid.allowed) {
      return { strokeM: sMid, interference: resMid };
    }
  }

  if (depth >= SWEEP_MAX_SUBDIV_DEPTH || halfSpan <= 1e-6) {
    // Check endpoints at leaf
    for (const sEnd of [sMin, sMax]) {
      const shiftedEnd: InterferenceCollider = {
        ...hostB,
        worldCenter: vec3Add(hostB.worldCenter, vec3Scale(worldAxis, sEnd)),
      };
      const resEnd = evaluatePairInterference(hostA, shiftedEnd);
      if (!resEnd.allowed) {
        return { strokeM: sEnd, interference: resEnd };
      }
    }
    // A zero-width interval is exactly the pose already checked above.
    if (halfSpan === 0) return null;

    // Every translation in the leaf is contained in this expanded convex
    // collider. Bound overlap against ORIGINAL volumes, not the larger envelope.
    const mid = evaluatePairInterference(hostA, shiftedMid);
    const padding = halfSpan + 1e-12;
    const shape = shiftedMid.shape;
    const expanded: InterferenceCollider = {
      ...shiftedMid,
      shape: shape.kind === 'box'
        ? { kind: 'box', halfExtents: [
            shape.halfExtents[0] + padding,
            shape.halfExtents[1] + padding,
            shape.halfExtents[2] + padding,
          ] }
        : { kind: 'cylinderX', halfLength: shape.halfLength + padding, radius: shape.radius + padding },
    };
    const bound = evaluatePairInterference(hostA, expanded);
    const ratio = bound.overlapVolumeUpper / mid.minColliderVolume;
    if (bound.allowed && Number.isFinite(ratio) &&
        bound.penetrationDepth <= MAX_ALLOWED_PENETRATION_M &&
        ratio <= MAX_ALLOWED_VOLUME_RATIO) return null;
    return {
      strokeM: sMid,
      interference: {
        ...bound, allowed: false, minColliderVolume: mid.minColliderVolume,
        volumeRatioLower: 0, volumeRatioUpper: ratio, overlapVolumeLower: 0,
        rejectReason: 'volume_unprovable',
      },
    };
  }

  const leftHit = checkHostSweepInterval(hostA, hostB, worldAxis, sMin, sMid, depth + 1);
  if (leftHit !== null) return leftHit;
  return checkHostSweepInterval(hostA, hostB, worldAxis, sMid, sMax, depth + 1);
}

/**
 * Validate an S1 slider joint, build its sleeve and rod geometries,
 * and verify local interference across the entire continuous stroke `[limitMin, limitMax]`.
 */
export function validateAndBuildS1Unit(input: S1SliderInput): S1ValidationResult {
  const issues: S1ValidationIssue[] = [];
  const sweepInterferences: PairInterferenceResult[] = [];
  const {
    jointId,
    hostA,
    hostB,
    anchorALocal,
    anchorBLocal,
    axisALocal,
    axisBLocal,
    limit,
    spring,
    skipAxisAlignmentCheck = false,
    skipSurfaceAnchorCheck = false,
    skipSeparationCheck = false,
  } = input;

  // 1. Validate limit in [-0.06, +0.06] containing 0
  const [limitMin, limitMax] = limit;
  if (
    !Number.isFinite(limitMin) ||
    !Number.isFinite(limitMax) ||
    limitMin > limitMax ||
    limitMin < S1_LIMIT_MIN_M - 1e-12 ||
    limitMax > S1_LIMIT_MAX_M + 1e-12 ||
    limitMin > 1e-12 ||
    limitMax < -1e-12
  ) {
    issues.push({
      code: 'S1_INVALID_LIMIT',
      jointId,
      path: `joints.${jointId}.limit`,
      message: `S1 slider limit [${limitMin}, ${limitMax}] must lie within [${S1_LIMIT_MIN_M}, ${S1_LIMIT_MAX_M}] and include 0`,
    });
  }

  // 2. Validate spring (if present: rest === 0, k in [0, 5000], c in [0, 300])
  if (spring !== null) {
    if (!Number.isFinite(spring.rest) || spring.rest !== 0) {
      issues.push({
        code: 'S1_INVALID_SPRING',
        jointId,
        path: `joints.${jointId}.spring.rest`,
        message: `S1 slider spring.rest must be 0, got ${spring.rest}`,
      });
    }
    if (!Number.isFinite(spring.k) || spring.k < S1_SPRING_K_MIN || spring.k > S1_SPRING_K_MAX) {
      issues.push({
        code: 'S1_INVALID_SPRING',
        jointId,
        path: `joints.${jointId}.spring.k`,
        message: `S1 slider spring.k must be in [${S1_SPRING_K_MIN}, ${S1_SPRING_K_MAX}], got ${spring.k}`,
      });
    }
    if (!Number.isFinite(spring.c) || spring.c < S1_SPRING_C_MIN || spring.c > S1_SPRING_C_MAX) {
      issues.push({
        code: 'S1_INVALID_SPRING',
        jointId,
        path: `joints.${jointId}.spring.c`,
        message: `S1 slider spring.c must be in [${S1_SPRING_C_MIN}, ${S1_SPRING_C_MAX}], got ${spring.c}`,
      });
    }
  }

  // 3. Validate unit axes axisA, axisB and world alignment (zero trig: 2*sin(acos(d)/2) === sqrt(2*(1-d)))
  const normA = vec3Norm(axisALocal);
  const normB = vec3Norm(axisBLocal);
  if (!skipAxisAlignmentCheck) {
    if (!Number.isFinite(normA) || Math.abs(normA - 1) > S1_AXIS_NORM_TOL) {
      issues.push({
        code: 'S1_INVALID_AXIS',
        jointId,
        path: `joints.${jointId}.axisA`,
        message: `S1 slider axisA must be a unit vector (|norm - 1| <= ${S1_AXIS_NORM_TOL}), got norm ${normA}`,
      });
    }
    if (!Number.isFinite(normB) || Math.abs(normB - 1) > S1_AXIS_NORM_TOL) {
      issues.push({
        code: 'S1_INVALID_AXIS',
        jointId,
        path: `joints.${jointId}.axisB`,
        message: `S1 slider axisB must be a unit vector (|norm - 1| <= ${S1_AXIS_NORM_TOL}), got norm ${normB}`,
      });
    }
  }

  if (!Number.isFinite(normA) || !Number.isFinite(normB) || normA <= 1e-12 || normB <= 1e-12) {
    return { ok: false, unit: null, issues, sweepInterferences };
  }

  const unitAxisALocal = vec3Scale(axisALocal, 1 / normA);
  const unitAxisBLocal = vec3Scale(axisBLocal, 1 / normB);
  const worldAxisA = quatRotateVec3(hostA.worldRotation, unitAxisALocal);
  const worldAxisB = quatRotateVec3(hostB.worldRotation, unitAxisBLocal);

  if (!skipAxisAlignmentCheck) {
    const axisDot = Math.max(-1, Math.min(1, vec3Dot(worldAxisA, worldAxisB)));
    // Exact algebraic identity: 2 * sin(angle / 2) = sqrt(2 * (1 - cos(angle)))
    const chordFactor = Math.sqrt(Math.max(0, 2 * (1 - axisDot)));
    const leverTiltM = S1_SLEEVE_LENGTH_M * chordFactor;

    if (axisDot < S1_AXIS_DOT_MIN || leverTiltM > S1_LEVER_TILT_TOL_M + 1e-12) {
      issues.push({
        code: 'S1_AXIS_MISMATCH',
        jointId,
        path: `joints.${jointId}.axisB`,
        message: `S1 slider axes misaligned: dot=${axisDot.toFixed(8)} (min ${S1_AXIS_DOT_MIN}), lever tilt=${(leverTiltM * 1000).toFixed(4)}mm (max ${S1_LEVER_TILT_TOL_M * 1000}mm)`,
      });
    }
  }

  // Canonical world axis n (normalized worldAxisA)
  const worldAxisLen = vec3Norm(worldAxisA);
  const worldAxis: Vec3 = [
    normalizeZero(worldAxisA[0] / worldAxisLen),
    normalizeZero(worldAxisA[1] / worldAxisLen),
    normalizeZero(worldAxisA[2] / worldAxisLen),
  ];

  // 4. World anchor positions and separation worldB - worldA = 0.30 * n
  const worldAnchorA = vec3Add(
    hostA.worldCenter,
    quatRotateVec3(hostA.worldRotation, anchorALocal),
  );
  const worldAnchorB = vec3Add(
    hostB.worldCenter,
    quatRotateVec3(hostB.worldRotation, anchorBLocal),
  );

  const delta = vec3Sub(worldAnchorB, worldAnchorA);
  const axialProj = vec3Dot(delta, worldAxis);
  const axialErrorM = Math.abs(axialProj - S1_INITIAL_SEPARATION_M);
  const lateralVec = vec3Sub(delta, vec3Scale(worldAxis, axialProj));
  const lateralErrorM = vec3Norm(lateralVec);

  if (!skipSeparationCheck) {
    if (axialErrorM > S1_AXIAL_TOL_M + 1e-12) {
      issues.push({
        code: 'S1_SEPARATION_ERROR',
        jointId,
        path: `joints.${jointId}.anchorB`,
        message: `S1 slider axial separation is ${axialProj.toFixed(6)}m, expected ${S1_INITIAL_SEPARATION_M}m ± ${S1_AXIAL_TOL_M}m along a->b axis`,
      });
    }
    if (lateralErrorM > S1_LATERAL_TOL_M + 1e-12) {
      issues.push({
        code: 'S1_SEPARATION_ERROR',
        jointId,
        path: `joints.${jointId}.anchorB`,
        message: `S1 slider lateral anchor offset is ${(lateralErrorM * 1000).toFixed(4)}mm, exceeds ${S1_LATERAL_TOL_M * 1000}mm`,
      });
    }
  }

  // 5. Anchors must lie on the exterior surface of hostA and hostB
  if (!skipSurfaceAnchorCheck) {
    const sdAnchorA = signedDistanceToCollider(hostA, worldAnchorA);
    const sdAnchorB = signedDistanceToCollider(hostB, worldAnchorB);

    if (Math.abs(sdAnchorA) > S1_SURFACE_ANCHOR_TOL_M + 1e-12) {
      issues.push({
        code: 'S1_ANCHOR_NOT_ON_SURFACE',
        jointId,
        path: `joints.${jointId}.anchorA`,
        message: `S1 slider anchorA must lie on hostA exterior surface (|signedDist|=${(Math.abs(sdAnchorA) * 1000).toFixed(4)}mm > ${S1_SURFACE_ANCHOR_TOL_M * 1000}mm)`,
      });
    }
    if (Math.abs(sdAnchorB) > S1_SURFACE_ANCHOR_TOL_M + 1e-12) {
      issues.push({
        code: 'S1_ANCHOR_NOT_ON_SURFACE',
        jointId,
        path: `joints.${jointId}.anchorB`,
        message: `S1 slider anchorB must lie on hostB exterior surface (|signedDist|=${(Math.abs(sdAnchorB) * 1000).toFixed(4)}mm > ${S1_SURFACE_ANCHOR_TOL_M * 1000}mm)`,
      });
    }
  }

  // 6. Construct S1 sleeve (on hostA) and rod (on hostB)
  const worldRotation = quatFromXAxis(worldAxis);
  const sleeveCenter = vec3Add(worldAnchorA, vec3Scale(worldAxis, 0.5 * S1_SLEEVE_LENGTH_M));
  const rodCenter = vec3Sub(worldAnchorB, vec3Scale(worldAxis, 0.5 * S1_ROD_LENGTH_M));

  const sleeveCollider: InterferenceCollider = {
    id: `s1_barrel:${jointId}`,
    partId: hostA.partId,
    shape: {
      kind: 'cylinderX',
      halfLength: 0.5 * S1_SLEEVE_LENGTH_M,
      radius: S1_SLEEVE_OUTER_RADIUS_M,
    },
    worldCenter: sleeveCenter,
    worldRotation,
    s1JointId: jointId,
    s1Role: 'sleeve',
  };

  const rodCollider: InterferenceCollider = {
    id: `s1_rod:${jointId}`,
    partId: hostB.partId,
    shape: {
      kind: 'cylinderX',
      halfLength: 0.5 * S1_ROD_LENGTH_M,
      radius: S1_ROD_RADIUS_M,
    },
    worldCenter: rodCenter,
    worldRotation,
    s1JointId: jointId,
    s1Role: 'rod',
  };

  const sleeveInertia = cylinderXInertia(
    S1_SLEEVE_MASS_KG,
    S1_SLEEVE_LENGTH_M,
    S1_SLEEVE_OUTER_RADIUS_M,
    S1_SLEEVE_INNER_RADIUS_M,
  );
  const rodInertia = cylinderXInertia(
    S1_ROD_MASS_KG,
    S1_ROD_LENGTH_M,
    S1_ROD_RADIUS_M,
    0,
  );

  // Derived clearance / insertion metrics
  const effectiveMin = Number.isFinite(limitMin) ? Math.max(S1_LIMIT_MIN_M, Math.min(0, limitMin)) : 0;
  const effectiveMax = Number.isFinite(limitMax) ? Math.min(S1_LIMIT_MAX_M, Math.max(0, limitMax)) : 0;
  const initialInsertionM = normalizeZero(S1_SLEEVE_LENGTH_M + S1_ROD_LENGTH_M - axialProj);
  const minInsertionM = normalizeZero(S1_SLEEVE_LENGTH_M + S1_ROD_LENGTH_M - (axialProj + effectiveMax));
  const maxInsertionM = normalizeZero(S1_SLEEVE_LENGTH_M + S1_ROD_LENGTH_M - (axialProj + effectiveMin));
  const minSleeveToHostBClearanceM = normalizeZero(axialProj + effectiveMin - S1_SLEEVE_LENGTH_M);
  const minRodToHostAClearanceM = normalizeZero(axialProj + effectiveMin - S1_ROD_LENGTH_M);

  // 7. Full-stroke local interference check for {hostA, sleeve, rod, hostB}
  //    (nested pair sleeve-vs-rod is the sole exception).
  const checkLocalPair = (a: InterferenceCollider, b: InterferenceCollider, label: string): void => {
    const res = evaluatePairInterference(a, b);
    if (!res.allowed) {
      sweepInterferences.push(res);
      issues.push({
        code: 'S1_SWEEP_INTERFERENCE',
        jointId,
        path: `joints.${jointId}`,
        message: `S1 local interference (${label}): penetration=${(res.penetrationDepth * 1000).toFixed(3)}mm, volRatioUpper=${(res.volumeRatioUpper * 100).toFixed(4)}%`,
      });
    }
  };

  // 7a. Static sleeve vs hostA and rod vs hostB
  checkLocalPair(sleeveCollider, hostA, 'sleeve vs hostA');
  checkLocalPair(rodCollider, hostB, 'rod vs hostB');

  // 7b. Exact continuous swept rod cylinder over [effectiveMin, effectiveMax] vs hostA
  const strokeSpan = Math.max(0, effectiveMax - effectiveMin);
  const strokeMid = 0.5 * (effectiveMin + effectiveMax);

  const sweptRodCollider: InterferenceCollider = {
    id: `${jointId}:s1_rod_swept`,
    partId: hostB.partId,
    shape: {
      kind: 'cylinderX',
      halfLength: 0.5 * (S1_ROD_LENGTH_M + strokeSpan),
      radius: S1_ROD_RADIUS_M,
    },
    worldCenter: vec3Add(rodCenter, vec3Scale(worldAxis, strokeMid)),
    worldRotation,
  };
  checkLocalPair(sweptRodCollider, hostA, `swept rod [${effectiveMin}, ${effectiveMax}] vs hostA`);

  // 7c. Exact continuous swept sleeve cylinder (relative to hostB) vs hostB
  const sweptSleeveCollider: InterferenceCollider = {
    id: `${jointId}:s1_sleeve_swept`,
    partId: hostA.partId,
    shape: {
      kind: 'cylinderX',
      halfLength: 0.5 * (S1_SLEEVE_LENGTH_M + strokeSpan),
      radius: S1_SLEEVE_OUTER_RADIUS_M,
    },
    worldCenter: vec3Sub(sleeveCenter, vec3Scale(worldAxis, strokeMid)),
    worldRotation,
  };
  checkLocalPair(
    sweptSleeveCollider,
    hostB,
    `swept sleeve [${effectiveMin}, ${effectiveMax}] vs hostB`,
  );

  // 7d. Conservative continuous sweep check for hostA vs hostB(s) across [effectiveMin, effectiveMax]
  if (strokeSpan <= 1e-12) {
    const hit = checkHostSweepInterval(hostA, hostB, worldAxis, 0, 0, SWEEP_MAX_SUBDIV_DEPTH);
    if (hit !== null) {
      sweepInterferences.push(hit.interference);
      issues.push({
        code: 'S1_SWEEP_INTERFERENCE',
        jointId,
        path: `joints.${jointId}`,
        message: `S1 hostA vs hostB interference at stroke s=0.0000m: penetration=${(hit.interference.penetrationDepth * 1000).toFixed(3)}mm`,
      });
    }
  } else {
    const step = strokeSpan / SWEEP_SAMPLE_STEPS;
    for (let i = 0; i < SWEEP_SAMPLE_STEPS; i++) {
      const s0 = effectiveMin + i * step;
      const s1 = i === SWEEP_SAMPLE_STEPS - 1 ? effectiveMax : effectiveMin + (i + 1) * step;
      const hit = checkHostSweepInterval(hostA, hostB, worldAxis, s0, s1, 0);
      if (hit !== null) {
        sweepInterferences.push(hit.interference);
        issues.push({
          code: 'S1_SWEEP_INTERFERENCE',
          jointId,
          path: `joints.${jointId}`,
          message: `S1 hostA vs hostB interference at stroke s=${hit.strokeM.toFixed(4)}m: penetration=${(hit.interference.penetrationDepth * 1000).toFixed(3)}mm`,
        });
        break;
      }
    }
  }

  const unit: S1UnitGeometry = {
    jointId,
    hostAPartId: hostA.partId,
    hostBPartId: hostB.partId,
    worldAnchorA,
    worldAnchorB,
    worldAxis,
    worldRotation,
    initialSeparationM: normalizeZero(axialProj),
    axialErrorM: normalizeZero(axialErrorM),
    lateralErrorM: normalizeZero(lateralErrorM),
    limit: [normalizeZero(limitMin), normalizeZero(limitMax)],
    initialInsertionM,
    minInsertionM,
    maxInsertionM,
    minSleeveToHostBClearanceM,
    minRodToHostAClearanceM,
    sleeve: {
      collider: sleeveCollider,
      massKg: S1_SLEEVE_MASS_KG,
      lengthM: S1_SLEEVE_LENGTH_M,
      outerRadiusM: S1_SLEEVE_OUTER_RADIUS_M,
      innerRadiusM: S1_SLEEVE_INNER_RADIUS_M,
      localInertia: sleeveInertia,
    },
    rod: {
      collider: rodCollider,
      massKg: S1_ROD_MASS_KG,
      lengthM: S1_ROD_LENGTH_M,
      outerRadiusM: S1_ROD_RADIUS_M,
      innerRadiusM: 0,
      localInertia: rodInertia,
    },
  };

  return {
    ok: issues.length === 0,
    unit,
    issues,
    sweepInterferences,
  };
}
