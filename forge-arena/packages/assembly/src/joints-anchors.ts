/**
 * Joint anchor, surface gap, axis alignment, lever-arm deflection, S1 geometry,
 * and motor-drive contract validation for FORGE ARENA P1.
 * Compliant with Design Spec v1.3 Sections 3.1, 3.2, and 5.
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node built-ins, or wall-clock time.
 */

import { deterministicHypot } from '@forge-arena/protocol';

import {
  normalizeZero,
  quatConjugate,
  quatRotateVec3,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type ReadonlyQuat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

import {
  ANCHOR_SHAPE_TOL_M,
  ANCHOR_SURFACE_TOL_M,
  ANCHOR_WORLD_TOL_M,
  AXIS_DOT_MIN,
  AXIS_LEVER_TOL_M,
  AXIS_UNIT_TOL,
  MOTOR_ANCHOR_TOL_M,
  S1_UNIT_SPEC,
  SURFACE_GAP_TOL_M,
  type ActuatorInput,
  type ColliderShapeIR,
  type JointInput,
  type ResolvedPartInput,
  type ValidationError,
} from './types';

export { ANCHOR_SURFACE_TOL_M };

export interface PointShapeDistanceResult {
  /** Distance outside the shape (0 if inside or on surface). */
  readonly outsideDistanceM: number;
  /** Signed distance (<0 inside, 0 on surface, >0 outside). */
  readonly signedDistanceM: number;
  /** Unsigned distance to the outer boundary surface. */
  readonly surfaceDistanceM: number;
}

export interface JointGeometryValidationResult {
  readonly ok: boolean;
  readonly errors: readonly ValidationError[];
}

/**
 * Compute exact point-to-shape distances in the part's local frame
 * for `box` and `cylinderX` (+X aligned cylinder) shapes.
 */
export function pointToShapeDistance(
  localPoint: ReadonlyVec3,
  shape: ColliderShapeIR,
): PointShapeDistanceResult {
  const px = localPoint[0];
  const py = localPoint[1];
  const pz = localPoint[2];

  if (shape.kind === 'box') {
    const hx = shape.size[0] * 0.5;
    const hy = shape.size[1] * 0.5;
    const hz = shape.size[2] * 0.5;
    const dx = Math.abs(px) - hx;
    const dy = Math.abs(py) - hy;
    const dz = Math.abs(pz) - hz;

    const outsideDistanceM = deterministicHypot(
      Math.max(dx, 0),
      Math.max(dy, 0),
      Math.max(dz, 0),
    );
    const signedDistanceM =
      outsideDistanceM > 0 ? outsideDistanceM : Math.max(dx, dy, dz);
    return {
      outsideDistanceM: normalizeZero(outsideDistanceM),
      signedDistanceM: normalizeZero(signedDistanceM),
      surfaceDistanceM: normalizeZero(Math.abs(signedDistanceM)),
    };
  }

  // cylinderX: centered at origin, axis along local +X
  const halfLen = shape.length * 0.5;
  const radial = deterministicHypot(py, pz);
  const dx = Math.abs(px) - halfLen;
  const dr = radial - shape.radius;

  const outsideDistanceM = deterministicHypot(Math.max(dx, 0), Math.max(dr, 0));
  const signedDistanceM =
    outsideDistanceM > 0 ? outsideDistanceM : Math.max(dx, dr);
  return {
    outsideDistanceM: normalizeZero(outsideDistanceM),
    signedDistanceM: normalizeZero(signedDistanceM),
    surfaceDistanceM: normalizeZero(Math.abs(signedDistanceM)),
  };
}

/**
 * Transform a part-local point into initial machine world coordinates:
 * p_world = pose.p + quatRotateVec3(pose.q, localPoint).
 */
export function partLocalToWorld(
  part: Pick<ResolvedPartInput, 'pose'>,
  localPoint: ReadonlyVec3,
): Vec3 {
  return vec3Add(part.pose.p, quatRotateVec3(part.pose.q, localPoint));
}

/**
 * Maximum lever arm length L from a local anchor to any point on the part's real shape
 * (Section 5: used to verify `L * sqrt(max(0, 2 * (1 - dot))) <= 0.0005 m`).
 */
export function maxLeverArmFromAnchor(
  localAnchor: ReadonlyVec3,
  shape: ColliderShapeIR,
): number {
  const ax = Math.abs(localAnchor[0]);
  const ay = Math.abs(localAnchor[1]);
  const az = Math.abs(localAnchor[2]);

  if (shape.kind === 'box') {
    const hx = shape.size[0] * 0.5;
    const hy = shape.size[1] * 0.5;
    const hz = shape.size[2] * 0.5;
    return deterministicHypot(ax + hx, ay + hy, az + hz);
  }

  // cylinderX: farthest point has axial offset |ax| + L/2 and radial offset hypot(ay, az) + R
  const halfLen = shape.length * 0.5;
  const radialOffset = deterministicHypot(ay, az);
  return deterministicHypot(ax + halfLen, radialOffset + shape.radius);
}

// ---------------------------------------------------------------------------
// Exact Deterministic GJK Convex Surface Distance (box & cylinderX)
// ---------------------------------------------------------------------------

function localSupport(shape: ColliderShapeIR, dirLocal: ReadonlyVec3): Vec3 {
  if (shape.kind === 'box') {
    const hx = shape.size[0] * 0.5;
    const hy = shape.size[1] * 0.5;
    const hz = shape.size[2] * 0.5;
    return [
      dirLocal[0] >= 0 ? hx : -hx,
      dirLocal[1] >= 0 ? hy : -hy,
      dirLocal[2] >= 0 ? hz : -hz,
    ];
  }

  const halfLen = shape.length * 0.5;
  const sx = dirLocal[0] >= 0 ? halfLen : -halfLen;
  const rYZ = deterministicHypot(dirLocal[1], dirLocal[2]);
  if (rYZ > 1e-15) {
    const inv = shape.radius / rYZ;
    return [sx, dirLocal[1] * inv, dirLocal[2] * inv];
  }
  return [sx, shape.radius, 0];
}

function worldSupport(
  shape: ColliderShapeIR,
  pos: ReadonlyVec3,
  rot: ReadonlyQuat,
  dirWorld: ReadonlyVec3,
): Vec3 {
  const dirLocal = quatRotateVec3(quatConjugate(rot), dirWorld);
  const supLocal = localSupport(shape, dirLocal);
  return vec3Add(pos, quatRotateVec3(rot, supLocal));
}

function minkowskiSupport(
  shapeA: ColliderShapeIR,
  posA: ReadonlyVec3,
  rotA: ReadonlyQuat,
  shapeB: ColliderShapeIR,
  posB: ReadonlyVec3,
  rotB: ReadonlyQuat,
  dir: ReadonlyVec3,
): Vec3 {
  const negDir: Vec3 = [-dir[0], -dir[1], -dir[2]];
  const supA = worldSupport(shapeA, posA, rotA, dir);
  const supB = worldSupport(shapeB, posB, rotB, negDir);
  return vec3Sub(supA, supB);
}

interface ClosestSimplexResult {
  readonly point: Vec3;
  readonly simplex: Vec3[];
  readonly containsOrigin: boolean;
}

function closestPointOnSegmentToOrigin(a: Vec3, b: Vec3): ClosestSimplexResult {
  const ab = vec3Sub(b, a);
  const lenSq = vec3Dot(ab, ab);
  if (lenSq <= 1e-24) {
    return { point: a, simplex: [a], containsOrigin: false };
  }
  const t = -vec3Dot(a, ab) / lenSq;
  if (t <= 0) {
    return { point: a, simplex: [a], containsOrigin: false };
  }
  if (t >= 1) {
    return { point: b, simplex: [b], containsOrigin: false };
  }
  const q = vec3Add(a, vec3Scale(ab, t));
  return { point: q, simplex: [a, b], containsOrigin: false };
}

/**
 * Closest point on triangle (a, b, c) to the origin (Ericson Voronoi region method).
 */
function closestPointOnTriangleToOrigin(
  a: Vec3,
  b: Vec3,
  c: Vec3,
): ClosestSimplexResult {
  const ab = vec3Sub(b, a);
  const ac = vec3Sub(c, a);
  const ap: Vec3 = [-a[0], -a[1], -a[2]];

  const d1 = vec3Dot(ab, ap);
  const d2 = vec3Dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) {
    return { point: a, simplex: [a], containsOrigin: false };
  }

  const bp: Vec3 = [-b[0], -b[1], -b[2]];
  const d3 = vec3Dot(ab, bp);
  const d4 = vec3Dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) {
    return { point: b, simplex: [b], containsOrigin: false };
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return { point: vec3Add(a, vec3Scale(ab, v)), simplex: [a, b], containsOrigin: false };
  }

  const cp: Vec3 = [-c[0], -c[1], -c[2]];
  const d5 = vec3Dot(ab, cp);
  const d6 = vec3Dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) {
    return { point: c, simplex: [c], containsOrigin: false };
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return { point: vec3Add(a, vec3Scale(ac, w)), simplex: [a, c], containsOrigin: false };
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const bc = vec3Sub(c, b);
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return { point: vec3Add(b, vec3Scale(bc, w)), simplex: [b, c], containsOrigin: false };
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const q = vec3Add(a, vec3Add(vec3Scale(ab, v), vec3Scale(ac, w)));
  return { point: q, simplex: [a, b, c], containsOrigin: false };
}

function pointOutsidePlane(
  p: ReadonlyVec3,
  a: ReadonlyVec3,
  b: ReadonlyVec3,
  c: ReadonlyVec3,
  d: ReadonlyVec3,
): boolean {
  const n = vec3Cross(vec3Sub(b, a), vec3Sub(c, a));
  const signP = vec3Dot(vec3Sub(p, a), n);
  const signD = vec3Dot(vec3Sub(d, a), n);
  return signP * signD < 0;
}

function closestPointOnTetrahedronToOrigin(
  a: Vec3,
  b: Vec3,
  c: Vec3,
  d: Vec3,
): ClosestSimplexResult {
  const origin: ReadonlyVec3 = [0, 0, 0];
  const faces: readonly [Vec3, Vec3, Vec3, Vec3][] = [
    [a, b, c, d],
    [a, c, d, b],
    [a, d, b, c],
    [b, d, c, a],
  ];

  let best: ClosestSimplexResult | null = null;
  let bestDistSq = Infinity;

  for (const [f0, f1, f2, opp] of faces) {
    if (pointOutsidePlane(origin, f0, f1, f2, opp)) {
      const res = closestPointOnTriangleToOrigin(f0, f1, f2);
      const distSq = vec3Dot(res.point, res.point);
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = res;
      }
    }
  }

  if (best === null) {
    // Origin is inside or on the boundary of the tetrahedron -> shapes touch/overlap
    return { point: [0, 0, 0], simplex: [a, b, c, d], containsOrigin: true };
  }
  return best;
}

function reduceSimplexToOrigin(simplex: Vec3[]): ClosestSimplexResult {
  if (simplex.length === 1) {
    return { point: simplex[0]!, simplex: [simplex[0]!], containsOrigin: false };
  }
  if (simplex.length === 2) {
    return closestPointOnSegmentToOrigin(simplex[0]!, simplex[1]!);
  }
  if (simplex.length === 3) {
    return closestPointOnTriangleToOrigin(simplex[0]!, simplex[1]!, simplex[2]!);
  }
  return closestPointOnTetrahedronToOrigin(
    simplex[0]!,
    simplex[1]!,
    simplex[2]!,
    simplex[3]!,
  );
}

/**
 * Compute exact minimum Euclidean surface distance between two convex shapes
 * (`box` or `cylinderX`) in world space using deterministic GJK distance.
 * Returns 0 when the shapes touch or overlap.
 */
export function shapeSurfaceDistance(
  shapeA: ColliderShapeIR,
  posA: ReadonlyVec3,
  rotA: ReadonlyQuat,
  shapeB: ColliderShapeIR,
  posB: ReadonlyVec3,
  rotB: ReadonlyQuat,
): number {
  let dir = vec3Sub(posA, posB);
  if (vec3Norm(dir) <= 1e-12) {
    dir = [1, 0, 0];
  }

  let simplex: Vec3[] = [
    minkowskiSupport(shapeA, posA, rotA, shapeB, posB, rotB, dir),
  ];

  const MAX_GJK_ITERS = 64;
  for (let iter = 0; iter < MAX_GJK_ITERS; iter++) {
    const reduced = reduceSimplexToOrigin(simplex);
    if (reduced.containsOrigin) {
      return 0;
    }
    const q = reduced.point;
    const distSq = vec3Dot(q, q);
    if (distSq <= 1e-24) {
      return 0;
    }

    simplex = reduced.simplex;
    const searchDir: Vec3 = [-q[0], -q[1], -q[2]];
    const w = minkowskiSupport(shapeA, posA, rotA, shapeB, posB, rotB, searchDir);

    // Check progress toward origin: q . (q - w) <= tol
    const progress = distSq - vec3Dot(q, w);
    if (progress <= 1e-14 * Math.max(1, distSq)) {
      return normalizeZero(Math.sqrt(distSq));
    }

    // Check duplicate vertex
    let dup = false;
    for (const v of simplex) {
      const diff = vec3Sub(w, v);
      if (vec3Dot(diff, diff) <= 1e-24) {
        dup = true;
        break;
      }
    }
    if (dup) {
      return normalizeZero(Math.sqrt(distSq));
    }

    simplex.push(w);
  }

  const finalRes = reduceSimplexToOrigin(simplex);
  return finalRes.containsOrigin ? 0 : normalizeZero(vec3Norm(finalRes.point));
}

// ---------------------------------------------------------------------------
// Joint & Anchor Validation
// ---------------------------------------------------------------------------

/**
 * Validate all joint anchors, real-shape surface gaps, hinge/slider axes,
 * Section 5 lever-arm inclination limits, and S1 initial separation/alignment.
 */
export function validateJointsAndAnchors(
  parts: readonly ResolvedPartInput[],
  joints: readonly JointInput[],
): JointGeometryValidationResult {
  const errors: ValidationError[] = [];
  const partMap = new Map<string, ResolvedPartInput>();
  for (const part of parts) {
    partMap.set(part.id, part);
  }

  for (let i = 0; i < joints.length; i++) {
    const joint = joints[i]!;
    const partA = partMap.get(joint.a);
    const partB = partMap.get(joint.b);
    if (!partA || !partB) {
      continue;
    }

    const basePath = `/joints/${i}`;

    // 1. Anchor containment / outer-surface checks
    const distA = pointToShapeDistance(joint.anchorA, partA.shape);
    const distB = pointToShapeDistance(joint.anchorB, partB.shape);

    if (joint.kind === 'slider') {
      // S1 requires anchors on the outer surface of each host part (unified ANCHOR_SURFACE_TOL_M = 0.0005m)
      if (distA.surfaceDistanceM > ANCHOR_SURFACE_TOL_M) {
        errors.push({
          code: 'ANCHOR_MISMATCH',
          path: `${basePath}/anchorA`,
          message: `Slider joint "${joint.id}" anchorA must lie on the outer surface of host part "${partA.id}" (surface distance ${distA.surfaceDistanceM.toExponential(3)}m > ${ANCHOR_SURFACE_TOL_M}m).`,
          details: {
            jointId: joint.id,
            partId: partA.id,
            surfaceDistanceM: distA.surfaceDistanceM,
            limitM: ANCHOR_SURFACE_TOL_M,
          },
        });
      }
      if (distB.surfaceDistanceM > ANCHOR_SURFACE_TOL_M) {
        errors.push({
          code: 'ANCHOR_MISMATCH',
          path: `${basePath}/anchorB`,
          message: `Slider joint "${joint.id}" anchorB must lie on the outer surface of host part "${partB.id}" (surface distance ${distB.surfaceDistanceM.toExponential(3)}m > ${ANCHOR_SURFACE_TOL_M}m).`,
          details: {
            jointId: joint.id,
            partId: partB.id,
            surfaceDistanceM: distB.surfaceDistanceM,
            limitM: ANCHOR_SURFACE_TOL_M,
          },
        });
      }
    } else {
      // fixed / hinge: anchor must be inside or on the surface of its part
      if (distA.outsideDistanceM > ANCHOR_SHAPE_TOL_M) {
        errors.push({
          code: 'ANCHOR_MISMATCH',
          path: `${basePath}/anchorA`,
          message: `Joint "${joint.id}" anchorA lies outside part "${partA.id}" (distance ${distA.outsideDistanceM.toExponential(3)}m > ${ANCHOR_SHAPE_TOL_M}m).`,
          details: {
            jointId: joint.id,
            partId: partA.id,
            outsideDistanceM: distA.outsideDistanceM,
            limitM: ANCHOR_SHAPE_TOL_M,
          },
        });
      }
      if (distB.outsideDistanceM > ANCHOR_SHAPE_TOL_M) {
        errors.push({
          code: 'ANCHOR_MISMATCH',
          path: `${basePath}/anchorB`,
          message: `Joint "${joint.id}" anchorB lies outside part "${partB.id}" (distance ${distB.outsideDistanceM.toExponential(3)}m > ${ANCHOR_SHAPE_TOL_M}m).`,
          details: {
            jointId: joint.id,
            partId: partB.id,
            outsideDistanceM: distB.outsideDistanceM,
            limitM: ANCHOR_SHAPE_TOL_M,
          },
        });
      }
    }

    const worldAnchorA = partLocalToWorld(partA, joint.anchorA);
    const worldAnchorB = partLocalToWorld(partB, joint.anchorB);

    // 2. Fixed & Hinge world anchor separation + real-shape surface gap
    if (joint.kind === 'fixed' || joint.kind === 'hinge') {
      const anchorGapM = vec3Norm(vec3Sub(worldAnchorB, worldAnchorA));
      if (anchorGapM > ANCHOR_WORLD_TOL_M) {
        errors.push({
          code: 'ANCHOR_MISMATCH',
          path: basePath,
          message: `Joint "${joint.id}" initial world anchor separation ${anchorGapM.toFixed(6)}m exceeds ${ANCHOR_WORLD_TOL_M}m.`,
          details: {
            jointId: joint.id,
            distanceM: anchorGapM,
            limitM: ANCHOR_WORLD_TOL_M,
          },
        });
      }

      const surfaceGapM = shapeSurfaceDistance(
        partA.shape,
        partA.pose.p,
        partA.pose.q,
        partB.shape,
        partB.pose.p,
        partB.pose.q,
      );
      if (surfaceGapM > SURFACE_GAP_TOL_M) {
        errors.push({
          code: 'SURFACE_GAP',
          path: basePath,
          message: `Joint "${joint.id}" real-shape surface distance ${surfaceGapM.toFixed(6)}m exceeds ${SURFACE_GAP_TOL_M}m between "${partA.id}" and "${partB.id}".`,
          details: {
            jointId: joint.id,
            partA: partA.id,
            partB: partB.id,
            surfaceGapM,
            limitM: SURFACE_GAP_TOL_M,
          },
        });
      }
    }

    // 3. Hinge & Slider axis unit-norm, world alignment, and Section 5 lever-arm deflection
    if (joint.kind === 'hinge' || joint.kind === 'slider') {
      const normA = vec3Norm(joint.axisA);
      const normB = vec3Norm(joint.axisB);
      let axesUnitValid = true;

      if (!Number.isFinite(normA) || Math.abs(normA - 1) > AXIS_UNIT_TOL) {
        errors.push({
          code: 'AXIS_MISMATCH',
          path: `${basePath}/axisA`,
          message: `Joint "${joint.id}" axisA is not a unit vector (norm ${normA}, tol ${AXIS_UNIT_TOL}).`,
          details: {
            jointId: joint.id,
            norm: normA,
            limit: AXIS_UNIT_TOL,
          },
        });
        axesUnitValid = false;
      }

      if (!Number.isFinite(normB) || Math.abs(normB - 1) > AXIS_UNIT_TOL) {
        errors.push({
          code: 'AXIS_MISMATCH',
          path: `${basePath}/axisB`,
          message: `Joint "${joint.id}" axisB is not a unit vector (norm ${normB}, tol ${AXIS_UNIT_TOL}).`,
          details: {
            jointId: joint.id,
            norm: normB,
            limit: AXIS_UNIT_TOL,
          },
        });
        axesUnitValid = false;
      }

      if (axesUnitValid) {
        const unitLocalA = vec3Scale(joint.axisA, 1 / normA);
        const unitLocalB = vec3Scale(joint.axisB, 1 / normB);
        const worldAxisA = quatRotateVec3(partA.pose.q, unitLocalA);
        const worldAxisB = quatRotateVec3(partB.pose.q, unitLocalB);

        const dot = vec3Dot(worldAxisA, worldAxisB);
        // Algebraic equivalent of 2 * sin(angle / 2) = ||wA - wB|| (zero trig calls)
        const chordLength = vec3Norm(vec3Sub(worldAxisA, worldAxisB));
        const leverA = maxLeverArmFromAnchor(joint.anchorA, partA.shape);
        const leverB = maxLeverArmFromAnchor(joint.anchorB, partB.shape);
        const maxLeverL = Math.max(leverA, leverB);
        const leverDeflectionM = maxLeverL * chordLength;

        if (dot < AXIS_DOT_MIN) {
          errors.push({
            code: 'AXIS_MISMATCH',
            path: basePath,
            message: `Joint "${joint.id}" world axes are not aligned (dot ${dot} < ${AXIS_DOT_MIN}).`,
            details: {
              jointId: joint.id,
              dot,
              minDot: AXIS_DOT_MIN,
              leverLengthM: maxLeverL,
              leverDeflectionM,
            },
          });
        } else if (maxLeverL > 0 && leverDeflectionM > AXIS_LEVER_TOL_M) {
          errors.push({
            code: 'AXIS_MISMATCH',
            path: basePath,
            message: `Joint "${joint.id}" axis tilt produces lever deflection ${leverDeflectionM.toFixed(6)}m > ${AXIS_LEVER_TOL_M}m (L=${maxLeverL.toFixed(4)}m).`,
            details: {
              jointId: joint.id,
              dot,
              leverLengthM: maxLeverL,
              leverDeflectionM,
              limitM: AXIS_LEVER_TOL_M,
            },
          });
        }

        // 4. Slider S1 initial separation check: worldB - worldA = 0.30 * n (±1mm axial, ±1mm lateral)
        if (joint.kind === 'slider') {
          const delta = vec3Sub(worldAnchorB, worldAnchorA);
          const axialProj = vec3Dot(delta, worldAxisA);
          const axialErr = Math.abs(axialProj - S1_UNIT_SPEC.initialSeparationM);
          const lateralVec = vec3Sub(delta, vec3Scale(worldAxisA, axialProj));
          const lateralErr = vec3Norm(lateralVec);

          if (
            axialErr > S1_UNIT_SPEC.axialTolM ||
            lateralErr > S1_UNIT_SPEC.lateralTolM
          ) {
            errors.push({
              code: 'ANCHOR_MISMATCH',
              path: basePath,
              message: `Slider S1 joint "${joint.id}" initial separation violates 0.30*n (axial=${axialProj.toFixed(6)}m, axialErr=${axialErr.toFixed(6)}m, lateralErr=${lateralErr.toFixed(6)}m).`,
              details: {
                jointId: joint.id,
                expectedSeparationM: S1_UNIT_SPEC.initialSeparationM,
                actualAxialM: axialProj,
                axialErrorM: axialErr,
                axialLimitM: S1_UNIT_SPEC.axialTolM,
                lateralErrorM: lateralErr,
                lateralLimitM: S1_UNIT_SPEC.lateralTolM,
              },
            });
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Motor Drive Contract Validation (Section 3.2)
// ---------------------------------------------------------------------------

/**
 * Compute the canonical decimal motor output anchor [lengthAlongAxis / 2, 0, 0].
 * Avoids floating-point strict equality by normalizing decimal millimeter geometry.
 */
export function computeMotorOutputAnchor(motorPart: ResolvedPartInput): Vec3 {
  const rawLength =
    motorPart.motorLengthAlongAxisM ??
    (motorPart.shape.kind === 'box' ? motorPart.shape.size[0] : 0);
  // Decimal-exact rounding to nanometer grid before halving
  const halfLength = normalizeZero(Math.round(rawLength * 1e9) / 2e9);
  return [halfLength, 0, 0];
}

/**
 * Validate actuator-to-motor-to-hinge drive contracts per Section 3.2:
 * - Each actuator references an existing hinge joint and motor part.
 * - At most 1 actuator per joint and 1 actuator per motor; every motor part has 1 actuator.
 * - `joint.a === actuator.motor`.
 * - `joint.anchorA` matches `[lengthAlongAxis / 2, 0, 0]` within geometric distance tolerance.
 * - `joint.axisA` matches `[1, 0, 0]` within angular tolerance AND Section 5 lever-arm
 *   deflection `L * sqrt(max(0, 2 * (1 - dotX))) <= 0.0005m` (no float `===`, no trig).
 */
export function validateActuatorMotorContracts(
  parts: readonly ResolvedPartInput[],
  joints: readonly JointInput[],
  actuators: readonly ActuatorInput[],
): JointGeometryValidationResult {
  const errors: ValidationError[] = [];

  const partMap = new Map<string, ResolvedPartInput>();
  for (const part of parts) {
    partMap.set(part.id, part);
  }

  const jointMap = new Map<string, { joint: JointInput; index: number }>();
  for (let i = 0; i < joints.length; i++) {
    const j = joints[i]!;
    jointMap.set(j.id, { joint: j, index: i });
  }

  const seenJoints = new Map<string, string>();
  const seenMotors = new Map<string, string>();

  for (let i = 0; i < actuators.length; i++) {
    const act = actuators[i]!;
    const basePath = `/actuators/${i}`;

    const motorPart = partMap.get(act.motor);
    const jointEntry = jointMap.get(act.joint);

    if (!motorPart) {
      errors.push({
        code: 'REF_UNKNOWN',
        path: `${basePath}/motor`,
        message: `Actuator "${act.id}" references unknown motor part "${act.motor}".`,
        details: { actuatorId: act.id, motorId: act.motor },
      });
    } else if (motorPart.kind !== 'motor') {
      errors.push({
        code: 'ACTUATOR_INVALID',
        path: `${basePath}/motor`,
        message: `Actuator "${act.id}" motor target "${act.motor}" has kind "${motorPart.kind}" instead of "motor".`,
        details: { actuatorId: act.id, partId: act.motor, kind: motorPart.kind },
      });
    }

    if (!jointEntry) {
      errors.push({
        code: 'REF_UNKNOWN',
        path: `${basePath}/joint`,
        message: `Actuator "${act.id}" references unknown joint "${act.joint}".`,
        details: { actuatorId: act.id, jointId: act.joint },
      });
    }

    const existingJointAct = seenJoints.get(act.joint);
    if (existingJointAct !== undefined) {
      errors.push({
        code: 'ACTUATOR_DUPLICATE',
        path: `${basePath}/joint`,
        message: `Joint "${act.joint}" is driven by multiple actuators ("${existingJointAct}" and "${act.id}").`,
        details: { jointId: act.joint, existingActuatorId: existingJointAct, actuatorId: act.id },
      });
    } else {
      seenJoints.set(act.joint, act.id);
    }

    const existingMotorAct = seenMotors.get(act.motor);
    if (existingMotorAct !== undefined) {
      errors.push({
        code: 'ACTUATOR_DUPLICATE',
        path: `${basePath}/motor`,
        message: `Motor "${act.motor}" is bound to multiple actuators ("${existingMotorAct}" and "${act.id}").`,
        details: { motorId: act.motor, existingActuatorId: existingMotorAct, actuatorId: act.id },
      });
    } else {
      seenMotors.set(act.motor, act.id);
    }

    if (!motorPart || motorPart.kind !== 'motor' || !jointEntry) {
      continue;
    }

    const { joint } = jointEntry;
    if (joint.kind !== 'hinge') {
      errors.push({
        code: 'ACTUATOR_INVALID',
        path: `${basePath}/joint`,
        message: `Actuator "${act.id}" must drive a hinge joint, but "${joint.id}" is "${joint.kind}".`,
        details: { actuatorId: act.id, jointId: joint.id, jointKind: joint.kind },
      });
      continue;
    }

    if (joint.a !== act.motor) {
      errors.push({
        code: 'ACTUATOR_INVALID',
        path: basePath,
        message: `Actuator "${act.id}" requires joint "${joint.id}".a === "${act.motor}", got "${joint.a}".`,
        details: {
          actuatorId: act.id,
          jointId: joint.id,
          expectedMotorA: act.motor,
          actualA: joint.a,
        },
      });
      continue;
    }

    // Check anchorA matches [lengthAlongAxis/2, 0, 0] within geometric distance tolerance
    const expectedAnchor = computeMotorOutputAnchor(motorPart);
    const anchorErrM = vec3Norm(vec3Sub(joint.anchorA, expectedAnchor));
    if (anchorErrM > MOTOR_ANCHOR_TOL_M) {
      errors.push({
        code: 'ANCHOR_MISMATCH',
        path: `/joints/${jointEntry.index}/anchorA`,
        message: `Actuator "${act.id}" hinge "${joint.id}" anchorA deviates from motor output face [${expectedAnchor.join(', ')}] by ${anchorErrM.toExponential(3)}m > ${MOTOR_ANCHOR_TOL_M}m.`,
        details: {
          actuatorId: act.id,
          jointId: joint.id,
          expectedAnchor,
          actualAnchor: joint.anchorA,
          distanceM: anchorErrM,
          limitM: MOTOR_ANCHOR_TOL_M,
        },
      });
    }

    // Check axisA matches [1, 0, 0] within angular tolerance AND lever-arm deflection limit (M-01)
    const axisANorm = vec3Norm(joint.axisA);
    if (Number.isFinite(axisANorm) && axisANorm > 0) {
      const unitAxisA = vec3Scale(joint.axisA, 1 / axisANorm);
      const dotX = vec3Dot(unitAxisA, [1, 0, 0]);
      const drivenPart = partMap.get(joint.b);
      const leverMotor = maxLeverArmFromAnchor(joint.anchorA, motorPart.shape);
      const leverDriven = drivenPart
        ? maxLeverArmFromAnchor(joint.anchorB, drivenPart.shape)
        : 0;
      const maxLeverL = Math.max(leverMotor, leverDriven);
      // Algebraic equivalent of L * 2 * sin(angle / 2) = L * sqrt(max(0, 2 * (1 - dotX)))
      const motorLeverDeflectionM =
        maxLeverL * Math.sqrt(Math.max(0, 2 * (1 - dotX)));

      if (dotX < AXIS_DOT_MIN) {
        errors.push({
          code: 'AXIS_MISMATCH',
          path: `/joints/${jointEntry.index}/axisA`,
          message: `Actuator "${act.id}" hinge "${joint.id}" axisA must align with motor +X output axis [1, 0, 0] (dot ${dotX} < ${AXIS_DOT_MIN}).`,
          details: {
            actuatorId: act.id,
            jointId: joint.id,
            axisA: joint.axisA,
            dotWithLocalX: dotX,
            minDot: AXIS_DOT_MIN,
            leverLengthM: maxLeverL,
            leverDeflectionM: motorLeverDeflectionM,
          },
        });
      } else if (maxLeverL > 0 && motorLeverDeflectionM > AXIS_LEVER_TOL_M) {
        errors.push({
          code: 'AXIS_MISMATCH',
          path: `/joints/${jointEntry.index}/axisA`,
          message: `Actuator "${act.id}" hinge "${joint.id}" axisA tilt from [1, 0, 0] produces lever deflection ${motorLeverDeflectionM.toFixed(6)}m > ${AXIS_LEVER_TOL_M}m (L=${maxLeverL.toFixed(4)}m).`,
          details: {
            actuatorId: act.id,
            jointId: joint.id,
            axisA: joint.axisA,
            dotWithLocalX: dotX,
            leverLengthM: maxLeverL,
            leverDeflectionM: motorLeverDeflectionM,
            limitM: AXIS_LEVER_TOL_M,
          },
        });
      }
    }
  }

  // Every motor part must correspond to 1 actuator (Section 3.2)
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.kind === 'motor' && !seenMotors.has(part.id)) {
      errors.push({
        code: 'ACTUATOR_INVALID',
        path: `/parts/${i}`,
        message: `Motor part "${part.id}" has no corresponding actuator.`,
        details: { motorId: part.id },
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}
