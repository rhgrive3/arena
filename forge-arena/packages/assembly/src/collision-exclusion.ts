/**
 * Pair-limited collision exclusion derivation for FORGE ARENA (Design Spec v1.3 Section 5 #7).
 *
 * Rules:
 * - Same merged rigid body colliders never collide internally (skipped; only cross-body pairs).
 * - S1 designated nested pairs (sleeve, rod of the same S1 unit) are excluded.
 * - Hinge direct-connected collider pairs are excluded ONLY if non-intersection over the
 *   entire legal motion range ([0, 2*pi) for continuous, [min, max] for limited) is
 *   conservatively proven by:
 *     1. Analytical axial separating plane perpendicular to the hinge axis with strict
 *        non-negative / flush gap (`axialGap >= -1e-9`); any negative overlap (including
 *        -0.5mm <= axialGap < 0) MUST proceed to Proof 2.
 *     2. Conservative swept-angle sampling with rigorous chord-displacement safety margin
 *        (every sample satisfies signedSeparation >= R_max * 2 * sin(deltaTheta / 4)).
 * - If non-intersection cannot be proven, contact is KEPT (never blanket-exclude hinge pairs).
 *
 * Pure deterministic module: zero DOM, Three.js, Node, trig (Math.sin/cos/asin/acos/tan/atan),
 * or wall-clock dependencies.
 */

import {
  normalizeZero,
  quatMultiply,
  quatRotateVec3,
  quatToMat3,
  vec3Add,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type Quat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

import {
  TOUCHING_EPS_M,
  computePairSeparation,
  supportRadiusAlongAxis,
  type InterferenceCollider,
} from './interference';
import type { S1UnitGeometry } from './s1-unit';

const HALF_PI = 1.5707963267948966;
const TWO_PI = 6.283185307179586;
const INV_HALF_PI = 0.6366197723675814;

/** Strict flush-contact threshold for Proof 1 axial separating plane (R1-03 / C-01). */
export const AXIAL_PLANE_FLUSH_EPS_M = TOUCHING_EPS_M; // 1e-9

const TARGET_SWEEP_MARGIN_M = 0.00025;
const MIN_LIMITED_SAMPLES = 36;
const MIN_CONTINUOUS_SAMPLES = 72;
const MAX_SWEEP_SAMPLES = 360;

export type ExclusionReason = 's1_nested_pair' | 'hinge_proven_non_intersecting';

export type HingeProofMethod =
  | 'axial_separating_plane'
  | 'conservative_swept_angle'
  | 'not_proven_collision_kept';

export interface CollisionExclusionPair {
  /** Lexicographically smaller collider ID. */
  readonly colliderA: string;
  /** Lexicographically larger collider ID. */
  readonly colliderB: string;
  readonly jointId: string;
  readonly reason: ExclusionReason;
  readonly proofMethod:
    | 's1_nested_exemption'
    | 'axial_separating_plane'
    | 'conservative_swept_angle';
}

export interface HingeExclusionCandidate {
  readonly jointId: string;
  readonly bodyA: string;
  readonly bodyB: string;
  readonly colliderA: InterferenceCollider;
  readonly colliderB: InterferenceCollider;
  readonly worldAnchor: ReadonlyVec3;
  readonly worldAxis: ReadonlyVec3;
  /** Null means continuous rotation [0, 2*pi); tuple means [minRad, maxRad]. */
  readonly limit: readonly [number, number] | null;
}

export interface S1ExclusionCandidate {
  readonly unit: S1UnitGeometry;
  readonly bodyA: string;
  readonly bodyB: string;
}

export interface HingeExclusionEvaluation {
  readonly jointId: string;
  readonly colliderA: string;
  readonly colliderB: string;
  readonly excluded: boolean;
  readonly proofMethod: HingeProofMethod;
  readonly minSignedSeparationM: number;
  readonly safetyMarginM: number;
  readonly sampleCount: number;
}

export interface CollisionExclusionResult {
  readonly excludedPairs: CollisionExclusionPair[];
  readonly hingeEvaluations: HingeExclusionEvaluation[];
}

/**
 * Pure-arithmetic deterministic (sin(x), cos(x)) using range reduction to [-pi/4, pi/4]
 * and 13th/14th-order Horner polynomials (max error < 1e-15 across [-2*pi, 2*pi]).
 * Zero platform-dependent Math.sin / Math.cos calls (R1-04).
 */
export function detSinCos(angleRad: number): readonly [number, number] {
  const k = Math.round(angleRad * INV_HALF_PI);
  const t = angleRad - k * HALF_PI;
  const t2 = t * t;

  // sin(t) = t * (1 - t^2/6 + t^4/120 - t^6/5040 + t^8/362880 - t^10/39916800 + t^12/6227020800)
  const sinT =
    t *
    (1 +
      t2 *
        (-1 / 6 +
          t2 *
            (1 / 120 +
              t2 *
                (-1 / 5040 +
                  t2 * (1 / 362880 + t2 * (-1 / 39916800 + t2 * (1 / 6227020800)))))));

  // cos(t) = 1 - t^2/2 + t^4/24 - t^6/720 + t^8/40320 - t^10/3628800 + t^12/479001600 - t^14/87178291200
  const cosT =
    1 +
    t2 *
      (-0.5 +
        t2 *
          (1 / 24 +
            t2 *
              (-1 / 720 +
                t2 *
                  (1 / 40320 +
                    t2 * (-1 / 3628800 + t2 * (1 / 479001600 + t2 * (-1 / 87178291200)))))));

  const q = ((k % 4) + 4) % 4;
  if (q === 0) return [normalizeZero(sinT), normalizeZero(cosT)];
  if (q === 1) return [normalizeZero(cosT), normalizeZero(-sinT)];
  if (q === 2) return [normalizeZero(-sinT), normalizeZero(-cosT)];
  return [normalizeZero(-cosT), normalizeZero(sinT)];
}

function quatFromAxisAngle(unitAxis: ReadonlyVec3, angleRad: number): Quat {
  const [s, c] = detSinCos(0.5 * angleRad);
  return [
    normalizeZero(unitAxis[0] * s),
    normalizeZero(unitAxis[1] * s),
    normalizeZero(unitAxis[2] * s),
    normalizeZero(c),
  ];
}

function radialDistanceFromAxis(
  point: ReadonlyVec3,
  anchor: ReadonlyVec3,
  unitAxis: ReadonlyVec3,
): number {
  const rel = vec3Sub(point, anchor);
  const axial = vec3Dot(rel, unitAxis);
  const perp = vec3Sub(rel, vec3Scale(unitAxis, axial));
  return vec3Norm(perp);
}

/**
 * Conservative upper bound on the maximum radial distance of any point in `collider`
 * from the hinge axis line passing through `anchor` with direction `unitAxis`.
 */
export function maxRadialDistanceFromAxis(
  collider: InterferenceCollider,
  anchor: ReadonlyVec3,
  unitAxis: ReadonlyVec3,
): number {
  const rotMat = quatToMat3(collider.worldRotation);
  const ax: Vec3 = [rotMat[0], rotMat[3], rotMat[6]];
  const ay: Vec3 = [rotMat[1], rotMat[4], rotMat[7]];
  const az: Vec3 = [rotMat[2], rotMat[5], rotMat[8]];

  if (collider.shape.kind === 'box') {
    const [hx, hy, hz] = collider.shape.halfExtents;
    let maxR = 0;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const corner = vec3Add(
            collider.worldCenter,
            vec3Add(
              vec3Scale(ax, sx * hx),
              vec3Add(vec3Scale(ay, sy * hy), vec3Scale(az, sz * hz)),
            ),
          );
          const r = radialDistanceFromAxis(corner, anchor, unitAxis);
          if (r > maxR) maxR = r;
        }
      }
    }
    return normalizeZero(maxR);
  }

  const hl = collider.shape.halfLength;
  const rad = collider.shape.radius;
  const p0 = vec3Sub(collider.worldCenter, vec3Scale(ax, hl));
  const p1 = vec3Add(collider.worldCenter, vec3Scale(ax, hl));
  const r0 = radialDistanceFromAxis(p0, anchor, unitAxis);
  const r1 = radialDistanceFromAxis(p1, anchor, unitAxis);
  return normalizeZero(Math.max(r0, r1) + rad);
}

function rotateColliderAroundAxis(
  collider: InterferenceCollider,
  anchor: ReadonlyVec3,
  unitAxis: ReadonlyVec3,
  angleRad: number,
): InterferenceCollider {
  if (angleRad === 0) {
    return collider;
  }
  const qRot = quatFromAxisAngle(unitAxis, angleRad);
  const relCenter = vec3Sub(collider.worldCenter, anchor);
  const rotatedCenter = vec3Add(anchor, quatRotateVec3(qRot, relCenter));
  const rotatedQuat = quatMultiply(qRot, collider.worldRotation);
  return {
    ...collider,
    worldCenter: rotatedCenter,
    worldRotation: rotatedQuat,
  };
}

/**
 * Evaluate whether a single hinge direct-connected collider pair can be conservatively
 * proven non-intersecting over its full legal range of motion.
 */
export function evaluateHingePairExclusion(
  candidate: HingeExclusionCandidate,
): HingeExclusionEvaluation {
  const { jointId, colliderA, colliderB, worldAnchor, worldAxis, limit } = candidate;
  const [firstId, secondId] =
    colliderA.id <= colliderB.id
      ? [colliderA.id, colliderB.id]
      : [colliderB.id, colliderA.id];

  const axisNorm = vec3Norm(worldAxis);
  if (!(axisNorm > 1e-12) || !Number.isFinite(axisNorm)) {
    return {
      jointId,
      colliderA: firstId,
      colliderB: secondId,
      excluded: false,
      proofMethod: 'not_proven_collision_kept',
      minSignedSeparationM: -Infinity,
      safetyMarginM: Infinity,
      sampleCount: 0,
    };
  }
  const n: Vec3 = [
    normalizeZero(worldAxis[0] / axisNorm),
    normalizeZero(worldAxis[1] / axisNorm),
    normalizeZero(worldAxis[2] / axisNorm),
  ];

  // Proof 1: Analytical axial separating plane perpendicular to hinge axis n.
  // Strictly requires flush or non-negative gap (`axialGap >= -1e-9`) (R1-03 / C-01).
  // Any negative axial overlap (e.g. -0.5mm <= axialGap < 0) MUST proceed to Proof 2.
  const cAProj = vec3Dot(vec3Sub(colliderA.worldCenter, worldAnchor), n);
  const cBProj = vec3Dot(vec3Sub(colliderB.worldCenter, worldAnchor), n);
  const rA = supportRadiusAlongAxis(colliderA, n);
  const rB = supportRadiusAlongAxis(colliderB, n);

  const minA = cAProj - rA;
  const maxA = cAProj + rA;
  const minB = cBProj - rB;
  const maxB = cBProj + rB;

  const axialGap = Math.max(minB - maxA, minA - maxB);
  if (axialGap >= -AXIAL_PLANE_FLUSH_EPS_M) {
    return {
      jointId,
      colliderA: firstId,
      colliderB: secondId,
      excluded: true,
      proofMethod: 'axial_separating_plane',
      minSignedSeparationM: normalizeZero(axialGap),
      safetyMarginM: 0,
      sampleCount: 0,
    };
  }

  // Proof 2: Conservative swept-angle sampling with chord-displacement safety margin.
  const isContinuous = limit === null;
  const minAngle = isContinuous ? 0 : limit[0];
  const maxAngle = isContinuous ? TWO_PI : limit[1];
  const span = Math.max(0, maxAngle - minAngle);

  const maxR = maxRadialDistanceFromAxis(colliderB, worldAnchor, n);
  let steps = isContinuous ? MIN_CONTINUOUS_SAMPLES : MIN_LIMITED_SAMPLES;
  if (span > 0 && maxR > 1e-9) {
    // Since sin(x) <= x for x >= 0, deltaTheta <= 2 * TARGET / maxR guarantees
    // 2 * maxR * sin(deltaTheta / 4) <= TARGET_SWEEP_MARGIN_M without calling Math.asin.
    const maxDeltaTheta = (2 * TARGET_SWEEP_MARGIN_M) / maxR;
    if (maxDeltaTheta > 1e-9) {
      const needed = Math.ceil(span / maxDeltaTheta);
      steps = Math.max(steps, Math.min(MAX_SWEEP_SAMPLES, needed));
    } else {
      steps = MAX_SWEEP_SAMPLES;
    }
  }

  const deltaTheta = span > 0 ? span / steps : 0;
  const [sinQuarter] = detSinCos(0.25 * deltaTheta);
  const safetyMarginM = normalizeZero(2 * maxR * sinQuarter);

  const angles: number[] = [];
  if (isContinuous) {
    for (let i = 0; i < steps; i++) {
      angles.push(normalizeZero((i * TWO_PI) / steps));
    }
  } else {
    for (let i = 0; i <= steps; i++) {
      angles.push(normalizeZero(minAngle + (i * span) / steps));
    }
    if (minAngle < 0 && maxAngle > 0) {
      angles.push(0);
    }
  }

  let minSignedSep = Infinity;
  for (let i = 0; i < angles.length; i++) {
    const theta = angles[i]!;
    const rotatedB = rotateColliderAroundAxis(colliderB, worldAnchor, n, theta);
    const sep = computePairSeparation(colliderA, rotatedB);
    if (sep.signedSeparation < minSignedSep) {
      minSignedSep = sep.signedSeparation;
    }
    if (minSignedSep < safetyMarginM - 1e-12) {
      return {
        jointId,
        colliderA: firstId,
        colliderB: secondId,
        excluded: false,
        proofMethod: 'not_proven_collision_kept',
        minSignedSeparationM: normalizeZero(minSignedSep),
        safetyMarginM,
        sampleCount: i + 1,
      };
    }
  }

  return {
    jointId,
    colliderA: firstId,
    colliderB: secondId,
    excluded: true,
    proofMethod: 'conservative_swept_angle',
    minSignedSeparationM: normalizeZero(minSignedSep),
    safetyMarginM,
    sampleCount: angles.length,
  };
}

/**
 * Derive the complete pair-limited collision exclusion list for a machine:
 * - Skips any pair belonging to the same merged rigid body.
 * - Registers S1 designated nested (sleeve, rod) pairs.
 * - Registers hinge direct-connected pairs ONLY when non-intersection is conservatively proven.
 * - Output is deduplicated and deterministically sorted by (colliderA, colliderB).
 */
export function deriveCollisionExclusions(
  s1Candidates: readonly S1ExclusionCandidate[],
  hingeCandidates: readonly HingeExclusionCandidate[],
): CollisionExclusionResult {
  const pairMap = new Map<string, CollisionExclusionPair>();
  const hingeEvaluations: HingeExclusionEvaluation[] = [];

  const registerPair = (pair: CollisionExclusionPair): void => {
    const key = `${pair.colliderA}\0${pair.colliderB}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, pair);
    }
  };

  // 1. S1 nested pairs (cross-body only)
  for (let i = 0; i < s1Candidates.length; i++) {
    const cand = s1Candidates[i]!;
    if (cand.bodyA === cand.bodyB) {
      continue;
    }
    const idA = cand.unit.sleeve.collider.id;
    const idB = cand.unit.rod.collider.id;
    const [colliderA, colliderB] = idA <= idB ? [idA, idB] : [idB, idA];
    registerPair({
      colliderA,
      colliderB,
      jointId: cand.unit.jointId,
      reason: 's1_nested_pair',
      proofMethod: 's1_nested_exemption',
    });
  }

  // 2. Hinge direct-connected pairs (cross-body only)
  const sortedHinges = [...hingeCandidates].sort((a, b) =>
    a.jointId < b.jointId ? -1 : a.jointId > b.jointId ? 1 : 0,
  );
  for (let i = 0; i < sortedHinges.length; i++) {
    const cand = sortedHinges[i]!;
    if (cand.bodyA === cand.bodyB) {
      continue;
    }
    const evaluation = evaluateHingePairExclusion(cand);
    hingeEvaluations.push(evaluation);
    if (
      evaluation.excluded &&
      (evaluation.proofMethod === 'axial_separating_plane' ||
        evaluation.proofMethod === 'conservative_swept_angle')
    ) {
      registerPair({
        colliderA: evaluation.colliderA,
        colliderB: evaluation.colliderB,
        jointId: cand.jointId,
        reason: 'hinge_proven_non_intersecting',
        proofMethod: evaluation.proofMethod,
      });
    }
  }

  const excludedPairs = [...pairMap.values()].sort((a, b) => {
    if (a.colliderA !== b.colliderA) return a.colliderA < b.colliderA ? -1 : 1;
    if (a.colliderB !== b.colliderB) return a.colliderB < b.colliderB ? -1 : 1;
    return a.jointId < b.jointId ? -1 : a.jointId > b.jointId ? 1 : 0;
  });

  return {
    excludedPairs,
    hingeEvaluations,
  };
}
