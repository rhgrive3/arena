import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { TERRAIN_OPEN_1_RULESET } from '@forge-arena/catalog';
import {
  QUAT_IDENTITY,
  quatMultiply,
  quatNormalize,
  type Quat,
  type Vec3,
} from '@forge-arena/math';

import {
  MAX_ALLOWED_PENETRATION_M,
  MAX_ALLOWED_VOLUME_RATIO,
  S1_ROD_LENGTH_M,
  S1_ROD_MASS_KG,
  S1_ROD_RADIUS_M,
  S1_SLEEVE_INNER_RADIUS_M,
  S1_SLEEVE_LENGTH_M,
  S1_SLEEVE_MASS_KG,
  S1_SLEEVE_OUTER_RADIUS_M,
  checkInitialInterference,
  computeColliderVolume,
  computePairSeparation,
  deriveCollisionExclusions,
  detSinCos,
  evaluateHingePairExclusion,
  evaluatePairInterference,
  validateAndAssembleMachine,
  validateAndBuildS1Unit,
  type InterferenceCollider,
} from '@forge-arena/assembly';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

function makeBox(
  id: string,
  size: Vec3,
  center: Vec3,
  rotation: Quat = [0, 0, 0, 1],
): InterferenceCollider {
  return {
    id,
    partId: id,
    shape: {
      kind: 'box',
      halfExtents: [size[0] * 0.5, size[1] * 0.5, size[2] * 0.5],
    },
    worldCenter: center,
    worldRotation: rotation,
  };
}

function makeCylinderX(
  id: string,
  length: number,
  radius: number,
  center: Vec3,
  rotation: Quat = [0, 0, 0, 1],
): InterferenceCollider {
  return {
    id,
    partId: id,
    shape: {
      kind: 'cylinderX',
      halfLength: length * 0.5,
      radius,
    },
    worldCenter: center,
    worldRotation: rotation,
  };
}

function quatAxisAngle(axis: Vec3, angleRad: number): Quat {
  const s = Math.sin(angleRad * 0.5);
  const c = Math.cos(angleRad * 0.5);
  return quatNormalize([axis[0] * s, axis[1] * s, axis[2] * s, c]);
}

function quatZ(angleRad: number): Quat {
  return quatAxisAngle([0, 0, 1], angleRad);
}

describe('P1 Initial Volume Interference (Section 5 #3)', () => {
  it('accepts flush touching box-box, motor-chassis, and wheel-motor contacts with zero false rejections', () => {
    // 1. Flush box-box
    const boxA = makeBox('boxA', [0.3, 0.015, 0.64], [0, 0, 0]);
    const boxB = makeBox('boxB', [0.12, 0.08, 0.16], [0, 0.0475, 0]);
    const resBoxBox = evaluatePairInterference(boxA, boxB);
    expect(resBoxBox.allowed).toBe(true);
    expect(resBoxBox.penetrationDepth).toBe(0);

    // 2. Flush motor-chassis
    const motorR = makeBox('motorR', [0.1, 0.06, 0.08], [0.2, 0, -0.22]);
    const resMotorChassis = evaluatePairInterference(boxA, motorR);
    expect(resMotorChassis.allowed).toBe(true);
    expect(resMotorChassis.penetrationDepth).toBe(0);

    // 3. Flush wheel-motor
    const wheelR = makeCylinderX('frontR', 0.11, 0.21, [0.305, 0, -0.22]);
    const resWheelMotor = evaluatePairInterference(motorR, wheelR);
    expect(resWheelMotor.allowed).toBe(true);
    expect(resWheelMotor.penetrationDepth).toBe(0);

    // 4. Rotated 45-degree flush box-box
    const q45 = quatZ(Math.PI / 4);
    const rotA = makeBox('rotA', [0.2, 0.2, 0.2], [0, 0, 0], q45);
    const c = Math.SQRT1_2;
    const rotB = makeBox('rotB', [0.2, 0.2, 0.2], [0.2 * c, 0.2 * c, 0], q45);
    const resRot = evaluatePairInterference(rotA, rotB);
    expect(resRot.allowed).toBe(true);
    expect(resRot.penetrationDepth).toBe(0);

    // 5. Flush cylinderX-cylinderX end-to-end and side-to-side
    const cyl1 = makeCylinderX('cyl1', 0.2, 0.05, [0, 0, 0]);
    const cyl2 = makeCylinderX('cyl2', 0.2, 0.05, [0.2, 0, 0]);
    const cyl3 = makeCylinderX('cyl3', 0.2, 0.05, [0, 0.1, 0]);
    expect(evaluatePairInterference(cyl1, cyl2).allowed).toBe(true);
    expect(evaluatePairInterference(cyl1, cyl3).allowed).toBe(true);
  });

  it('H-01 regression: tilted OBB and cylinder in close edge-vs-cap-rim non-intersecting proximity produces zero false OVERLAP', () => {
    // Tilt an OBB by 35 deg around Z and 25 deg around X, and place a tilted cylinder
    // near its edge/cap-rim with a small ~2mm clearance (AABBs overlap, shapes do NOT!)
    const qBox = quatMultiply(quatAxisAngle([1, 0, 0], 0.43), quatAxisAngle([0, 0, 1], 0.61));
    const qCyl = quatMultiply(quatAxisAngle([0, 1, 0], 0.52), quatAxisAngle([0, 0, 1], -0.78));

    // OBB [0.2, 0.2, 0.2] at origin; max radius from origin along [1,1,0]/sqrt(2) is ~0.1414
    const box = makeBox('tiltedBox', [0.2, 0.2, 0.2], [0, 0, 0], qBox);
    // Cylinder halfLength=0.10, radius=0.06 placed near (+X,+Y) corner with small real clearance
    // while world AABBs clearly overlap!
    const cyl = makeCylinderX('tiltedCyl', 0.2, 0.06, [0.165, 0.155, 0.02], qCyl);

    const sep = computePairSeparation(box, cyl);
    expect(sep.penetrationDepth).toBe(0);
    expect(sep.signedSeparation).toBeGreaterThan(0);

    const res = evaluatePairInterference(box, cyl);
    expect(res.allowed).toBe(true);
    expect(res.separated).toBe(true);
    expect(res.penetrationDepth).toBe(0);

    // Also test two tilted cylinders in close non-intersecting rim-to-rim proximity
    const cylA = makeCylinderX('cylA', 0.2, 0.05, [0, 0, 0], quatZ(0.6));
    const cylB = makeCylinderX('cylB', 0.2, 0.05, [0.16, 0.11, 0], quatZ(-0.6));
    const resCylCyl = evaluatePairInterference(cylA, cylB);
    expect(resCylCyl.allowed).toBe(true);
    expect(resCylCyl.penetrationDepth).toBe(0);
    expect(resCylCyl.signedSeparation).toBeGreaterThan(0);
  });

  it('L-03 regression: broadphase AABB rejection returns actual AABB separation lower bound instead of 1', () => {
    const a = makeBox('a', [0.1, 0.1, 0.1], [0, 0, 0]);
    const b = makeBox('b', [0.1, 0.1, 0.1], [0.25, 0, 0]); // gap = 0.25 - 0.10 = 0.15m
    const res = evaluatePairInterference(a, b);
    expect(res.allowed).toBe(true);
    expect(res.separated).toBe(true);
    expect(res.signedSeparation).toBeCloseTo(0.15, 9);
  });

  it('allows tiny numerical overlap of 0.4 mm with 0.05% volume ratio', () => {
    const a = makeBox('a', [0.2, 0.2, 0.2], [0, 0, 0]);
    const b = makeBox('b', [0.2, 0.2, 0.2], [0.2 - 0.0004, 0.1, 0.1]);

    const res = evaluatePairInterference(a, b);
    expect(res.penetrationDepth).toBeCloseTo(0.0004, 6);
    expect(res.penetrationDepth).toBeLessThanOrEqual(MAX_ALLOWED_PENETRATION_M);
    expect(res.volumeRatioUpper).toBeLessThanOrEqual(MAX_ALLOWED_VOLUME_RATIO);
    expect(res.volumeRatioUpper).toBeCloseTo(0.0005, 5);
    expect(res.allowed).toBe(true);
  });

  it('rejects 0.6 mm penetration even when overlap volume ratio is tiny (< 0.1%)', () => {
    const a = makeBox('a', [0.2, 0.2, 0.2], [0, 0, 0]);
    const b = makeBox('b', [0.2, 0.2, 0.2], [0.2 - 0.0006, 0.18, 0.18]);

    const res = evaluatePairInterference(a, b);
    expect(res.penetrationDepth).toBeCloseTo(0.0006, 6);
    expect(res.allowed).toBe(false);
    expect(res.rejectReason).toBe('penetration_exceeded');
  });

  it('rejects 0.4 mm penetration when overlap volume ratio exceeds 0.1%', () => {
    const thin = makeBox('thin', [0.02, 0.2, 0.2], [0, 0, 0]);
    const thick = makeBox('thick', [0.2, 0.2, 0.2], [0.11 - 0.0004, 0, 0]);

    const res = evaluatePairInterference(thin, thick);
    expect(res.penetrationDepth).toBeCloseTo(0.0004, 6);
    expect(res.volumeRatioLower).toBeGreaterThan(MAX_ALLOWED_VOLUME_RATIO);
    expect(res.allowed).toBe(false);
    expect(res.rejectReason).toBe('volume_ratio_exceeded');
  });

  it('rejects inserting a part inside a tube bore (tube uses outer cylinder)', () => {
    const tubeOuter = makeCylinderX('tube1', 0.4, 0.05, [0, 0, 0]);
    const innerRod = makeCylinderX('innerRod', 0.3, 0.01, [0, 0, 0]);

    const res = evaluatePairInterference(tubeOuter, innerRod);
    expect(res.allowed).toBe(false);
    expect(res.penetrationDepth).toBeGreaterThan(0.05);
  });

  it('rejects motor housing overlap (no exemption for motors)', () => {
    const chassis = makeBox('chassis', [0.3, 0.05, 0.4], [0, 0, 0]);
    const motor = makeBox('motorR', [0.1, 0.06, 0.08], [0.195, 0, 0]);

    const report = checkInitialInterference([chassis, motor]);
    expect(report.violations.length).toBe(1);
    expect(report.violations[0]!.allowed).toBe(false);
    expect(report.violations[0]!.penetrationDepth).toBeCloseTo(0.005, 5);
  });
});

describe('P1 S1 Linear Slider Unit (Sections 3.2, 4, 5)', () => {
  const hostA = makeBox('hostA', [0.2, 0.04, 0.2], [0, 0, 0]);
  const hostB = makeBox('hostB', [0.2, 0.04, 0.2], [0, 0.34, 0]);

  it('validates a compliant S1 unit and verifies all normative geometry & clearances', () => {
    const res = validateAndBuildS1Unit({
      jointId: 'susp1',
      hostA,
      hostB,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.06, 0.06],
      spring: { k: 1200, c: 40, rest: 0 },
    });

    expect(res.ok).toBe(true);
    expect(res.issues).toHaveLength(0);
    expect(res.unit).not.toBeNull();

    const u = res.unit!;
    expect(u.initialSeparationM).toBeCloseTo(0.3, 9);
    expect(u.axialErrorM).toBeLessThan(1e-9);
    expect(u.lateralErrorM).toBeLessThan(1e-9);
    expect(u.initialInsertionM).toBeCloseTo(0.09, 9);
    expect(u.minInsertionM).toBeCloseTo(0.03, 9);
    expect(u.maxInsertionM).toBeCloseTo(0.15, 9);
    expect(u.minSleeveToHostBClearanceM).toBeCloseTo(0.04, 9);
    expect(u.minRodToHostAClearanceM).toBeCloseTo(0.05, 9);

    expect(u.sleeve.lengthM).toBe(S1_SLEEVE_LENGTH_M);
    expect(u.sleeve.outerRadiusM).toBe(S1_SLEEVE_OUTER_RADIUS_M);
    expect(u.sleeve.innerRadiusM).toBe(S1_SLEEVE_INNER_RADIUS_M);
    expect(u.sleeve.massKg).toBe(S1_SLEEVE_MASS_KG);
    expect(u.sleeve.collider.worldCenter[0]).toBeCloseTo(0, 9);
    expect(u.sleeve.collider.worldCenter[1]).toBeCloseTo(0.12, 9);
    expect(u.sleeve.collider.worldCenter[2]).toBeCloseTo(0, 9);

    expect(u.rod.lengthM).toBe(S1_ROD_LENGTH_M);
    expect(u.rod.outerRadiusM).toBe(S1_ROD_RADIUS_M);
    expect(u.rod.massKg).toBe(S1_ROD_MASS_KG);
    expect(u.rod.collider.worldCenter[0]).toBeCloseTo(0, 9);
    expect(u.rod.collider.worldCenter[1]).toBeCloseTo(0.225, 9);
    expect(u.rod.collider.worldCenter[2]).toBeCloseTo(0, 9);

    const report = checkInitialInterference([hostA, hostB, u.sleeve.collider, u.rod.collider]);
    expect(report.violations).toHaveLength(0);
    expect(report.exemptedPairs).toHaveLength(1);
    expect(report.exemptedPairs[0]!.exemptReason).toBe('s1_nested_pair');
  });

  it('rejects S1 axis misalignment, axial/lateral anchor errors, out-of-range stroke, and non-zero rest', () => {
    const tilt = (2 * Math.PI) / 180;
    const badAxis = validateAndBuildS1Unit({
      jointId: 's1_bad_axis',
      hostA,
      hostB,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [Math.sin(tilt), Math.cos(tilt), 0],
      limit: [-0.06, 0.06],
      spring: null,
    });
    expect(badAxis.ok).toBe(false);
    expect(badAxis.issues.some((i) => i.code === 'S1_AXIS_MISMATCH')).toBe(true);

    const hostBFar = makeBox('hostBFar', [0.2, 0.04, 0.2], [0, 0.345, 0]);
    const badSep = validateAndBuildS1Unit({
      jointId: 's1_bad_sep',
      hostA,
      hostB: hostBFar,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.06, 0.06],
      spring: null,
    });
    expect(badSep.ok).toBe(false);
    expect(badSep.issues.some((i) => i.code === 'S1_SEPARATION_ERROR')).toBe(true);

    const badLat = validateAndBuildS1Unit({
      jointId: 's1_bad_lat',
      hostA,
      hostB,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0.003, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.06, 0.06],
      spring: null,
    });
    expect(badLat.ok).toBe(false);
    expect(badLat.issues.some((i) => i.code === 'S1_SEPARATION_ERROR')).toBe(true);

    const badLimit = validateAndBuildS1Unit({
      jointId: 's1_bad_limit',
      hostA,
      hostB,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.08, 0.06],
      spring: null,
    });
    expect(badLimit.ok).toBe(false);
    expect(badLimit.issues.some((i) => i.code === 'S1_INVALID_LIMIT')).toBe(true);

    const badRest = validateAndBuildS1Unit({
      jointId: 's1_bad_rest',
      hostA,
      hostB,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.06, 0.06],
      spring: { k: 500, c: 20, rest: 0.01 },
    });
    expect(badRest.ok).toBe(false);
    expect(badRest.issues.some((i) => i.code === 'S1_INVALID_SPRING')).toBe(true);
  });

  it('rejects third-part interference with S1 sleeve/rod', () => {
    const s1 = validateAndBuildS1Unit({
      jointId: 'susp1',
      hostA,
      hostB,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.06, 0.06],
      spring: null,
    });
    expect(s1.ok).toBe(true);
    const u = s1.unit!;

    const thirdPart = makeBox('blocker', [0.05, 0.05, 0.05], [0.02, 0.15, 0]);
    const report = checkInitialInterference([
      hostA,
      hostB,
      u.sleeve.collider,
      u.rod.collider,
      thirdPart,
    ]);
    expect(report.violations.length).toBeGreaterThanOrEqual(1);
    expect(
      report.violations.some(
        (v) =>
          (v.partA === 'blocker' || v.partB === 'blocker') &&
          (v.colliderA === u.sleeve.collider.id || v.colliderB === u.sleeve.collider.id),
      ),
    ).toBe(true);
  });

  it('rejects host interference during full-stroke compression sweep', () => {
    const hostAFlat = makeBox('hostA', [0.2, 0.04, 0.2], [0, 0, 0]);
    const hostBHanging = makeBox('hostBHanging', [0.2, 0.14, 0.2], [0.1, 0.32, 0]);

    const res = validateAndBuildS1Unit({
      jointId: 's1_host_hit',
      hostA: hostAFlat,
      hostB: hostBHanging,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [-0.1, 0, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.06, 0.06],
      spring: null,
    });

    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === 'S1_SWEEP_INTERFERENCE')).toBe(true);
  });
});

describe('P1 Pair-Limited Collision Exclusion (Section 5 #7)', () => {
  it('excludes motor-wheel hinge via analytical axial separating plane even for continuous rotation', () => {
    const motorR = makeBox('part:motorR', [0.1, 0.06, 0.08], [0.2, 0, -0.22]);
    const wheelR = makeCylinderX('part:frontR', 0.11, 0.21, [0.305, 0, -0.22]);

    const evalRes = evaluateHingePairExclusion({
      jointId: 'driveFR',
      bodyA: 'body_chassis',
      bodyB: 'body_frontR',
      colliderA: motorR,
      colliderB: wheelR,
      worldAnchor: [0.25, 0, -0.22],
      worldAxis: [1, 0, 0],
      limit: null,
    });

    expect(evalRes.excluded).toBe(true);
    expect(evalRes.proofMethod).toBe('axial_separating_plane');
  });

  it('R1-03 regression: hinge pair with -0.4 mm axial overlap is NOT excluded (bypasses Proof 1 and fails Proof 2)', () => {
    // motorR +X face at 0.2500; wheelR shifted -0.4mm so its -X face is at 0.2496 (axialGap = -0.0004m)
    const motorR = makeBox('part:motorR', [0.1, 0.06, 0.08], [0.2, 0, -0.22]);
    const wheelOverlapped = makeCylinderX('part:frontR', 0.11, 0.21, [0.3046, 0, -0.22]);

    const evalRes = evaluateHingePairExclusion({
      jointId: 'driveFR_overlap',
      bodyA: 'body_chassis',
      bodyB: 'body_frontR',
      colliderA: motorR,
      colliderB: wheelOverlapped,
      worldAnchor: [0.25, 0, -0.22],
      worldAxis: [1, 0, 0],
      limit: null,
    });

    expect(evalRes.excluded).toBe(false);
    expect(evalRes.proofMethod).toBe('not_proven_collision_kept');
  });

  it('excludes cleared limited-range hinge via conservative swept-angle proof', () => {
    const base = makeBox('part:base', [0.1, 0.1, 0.1], [-0.05, 0, 0]);
    const arm = makeBox('part:arm', [0.2, 0.02, 0.02], [0.12, 0, 0]);

    const evalRes = evaluateHingePairExclusion({
      jointId: 'armHinge',
      bodyA: 'body_base',
      bodyB: 'body_arm',
      colliderA: base,
      colliderB: arm,
      worldAnchor: [0.01, 0, 0],
      worldAxis: [0, 0, 1],
      limit: [-0.4, 0.4],
    });

    expect(evalRes.excluded).toBe(true);
    expect(evalRes.proofMethod).toBe('conservative_swept_angle');
    expect(evalRes.minSignedSeparationM).toBeGreaterThanOrEqual(evalRes.safetyMarginM);
  });

  it('keeps collision enabled when hinge non-intersection cannot be proven', () => {
    const base = makeBox('part:base', [0.1, 0.1, 0.1], [-0.05, 0, 0]);
    const arm = makeBox('part:arm', [0.2, 0.04, 0.04], [0.1, 0, 0]);

    const evalLimited = evaluateHingePairExclusion({
      jointId: 'digHinge',
      bodyA: 'body_base',
      bodyB: 'body_arm',
      colliderA: base,
      colliderB: arm,
      worldAnchor: [0, 0, 0],
      worldAxis: [0, 0, 1],
      limit: [-0.5, 0.5],
    });

    expect(evalLimited.excluded).toBe(false);
    expect(evalLimited.proofMethod).toBe('not_proven_collision_kept');

    const evalContinuous = evaluateHingePairExclusion({
      jointId: 'sweepThrough',
      bodyA: 'body_base',
      bodyB: 'body_arm',
      colliderA: base,
      colliderB: makeBox('part:armClear', [0.2, 0.02, 0.02], [0.12, 0, 0]),
      worldAnchor: [0.01, 0, 0],
      worldAxis: [0, 0, 1],
      limit: null,
    });

    expect(evalContinuous.excluded).toBe(false);
    expect(evalContinuous.proofMethod).toBe('not_proven_collision_kept');
  });

  it('registers S1 nested pairs and skips same-body pairs deterministically', () => {
    const hostA = makeBox('part:hostA', [0.2, 0.04, 0.2], [0, 0, 0]);
    const hostB = makeBox('part:hostB', [0.2, 0.04, 0.2], [0, 0.34, 0]);
    const s1 = validateAndBuildS1Unit({
      jointId: 'susp1',
      hostA,
      hostB,
      anchorALocal: [0, 0.02, 0],
      anchorBLocal: [0, -0.02, 0],
      axisALocal: [0, 1, 0],
      axisBLocal: [0, 1, 0],
      limit: [-0.06, 0.06],
      spring: null,
    });
    expect(s1.ok).toBe(true);

    const result = deriveCollisionExclusions(
      [
        { unit: s1.unit!, bodyA: 'body_0', bodyB: 'body_1' },
        { unit: s1.unit!, bodyA: 'body_0', bodyB: 'body_0' },
      ],
      [],
    );

    expect(result.excludedPairs).toHaveLength(1);
    expect(result.excludedPairs[0]).toEqual({
      colliderA: 's1_barrel:susp1',
      colliderB: 's1_rod:susp1',
      jointId: 'susp1',
      reason: 's1_nested_pair',
      proofMethod: 's1_nested_exemption',
    });
  });

  it('verifies detSinCos matches Math.sin/Math.cos to < 1e-13 across [-2pi, 2pi]', () => {
    for (let i = -36; i <= 36; i++) {
      const a = (i * Math.PI) / 18;
      const [s, c] = detSinCos(a);
      expect(Math.abs(s - Math.sin(a))).toBeLessThan(1e-13);
      expect(Math.abs(c - Math.cos(a))).toBeLessThan(1e-13);
    }
  });
});

describe('P1 End-to-End validateAndAssembleMachine Pipeline', () => {
  it('assembles fixtures/machines/reference-rover.json with zero errors, hinge_proven_non_intersecting, and constRawTokens', () => {
    const roverPath = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
    const rawBytes = fs.readFileSync(roverPath);
    const res = validateAndAssembleMachine(rawBytes);

    expect(res.ok, res.ok ? '' : JSON.stringify(res.errors, null, 2)).toBe(true);
    if (!res.ok) return;

    expect(res.ir.rootPartId).toBe('chassis');
    expect(res.ir.bodies.length).toBe(5);
    expect(res.ir.movableJoints.length).toBe(4);
    expect(res.ir.actuators.length).toBe(4);
    expect(res.ir.excludedColliderPairs.length).toBe(4);
    for (const pair of res.ir.excludedColliderPairs) {
      expect(pair.reason).toBe('hinge_proven_non_intersecting');
    }
    expect(res.constRawTokens.size).toBeGreaterThan(0);
    expect(res.ir.controller).toBeDefined();
    expect(Object.keys(res.ir.controller!.constRawTokens).length).toBe(res.constRawTokens.size);
    expect(res.hashes.rawMachineHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.hashes.machineHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.hashes.physicsHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('assembles a valid S1 slider machine end-to-end and propagates constRawTokens losslessly', () => {
    const machine = {
      schemaVersion: '1.0',
      catalogVersion: 'ground-1.1',
      name: 'S1 Slider Test Rig',
      root: 'base',
      parts: [
        {
          id: 'base',
          kind: 'box',
          pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
          material: 'AL6061',
          size: [0.2, 0.04, 0.2],
        },
        {
          id: 'comp',
          kind: 'computer',
          pose: { p: [0, -0.035, 0], q: [0, 0, 0, 1] },
          sku: 'C1',
        },
        {
          id: 'topPlate',
          kind: 'box',
          pose: { p: [0, 0.34, 0], q: [0, 0, 0, 1] },
          material: 'AL6061',
          size: [0.2, 0.04, 0.2],
        },
      ],
      joints: [
        {
          id: 'compFix',
          kind: 'fixed',
          a: 'base',
          b: 'comp',
          anchorA: [0, -0.02, 0],
          anchorB: [0, 0.015, 0],
        },
        {
          id: 'susp1',
          kind: 'slider',
          a: 'base',
          b: 'topPlate',
          anchorA: [0, 0.02, 0],
          anchorB: [0, -0.02, 0],
          axisA: [0, 1, 0],
          axisB: [0, 1, 0],
          limit: [-0.06, 0.06],
          spring: { k: 400, c: 20, rest: 0 },
        },
      ],
      actuators: [],
      sensors: [],
      controller: {
        registers: 4,
        program: [{ op: 'const', d: 0, value: 0.125 }],
      },
    };

    const res = validateAndAssembleMachine(JSON.stringify(machine));
    expect(res.ok, res.ok ? '' : JSON.stringify(res.errors, null, 2)).toBe(true);
    if (!res.ok) return;

    expect(res.ir.bodies.length).toBe(2);
    expect(res.ir.metrics.colliderCount).toBe(5);
    expect(res.ir.excludedColliderPairs).toContainEqual({
      colliderA: 's1_barrel:susp1',
      colliderB: 's1_rod:susp1',
      jointId: 'susp1',
      reason: 's1_unit_internal',
    });
    expect(res.ir.controller?.constRawTokens[0]).toBe('0.125');
    expect(res.constRawTokens.get(0)).toBe('0.125');
  });

  it('passes protocol bounded-JSON and schema error codes through without compression (R1-06)', () => {
    // UTF-8 BOM must preserve JSON_BOM_FORBIDDEN verbatim
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
    const bomRes = validateAndAssembleMachine(bomBytes);
    expect(bomRes.ok).toBe(false);
    if (!bomRes.ok) {
      expect(bomRes.errors.some((e) => e.code === 'JSON_BOM_FORBIDDEN')).toBe(true);
    }

    // Unknown top-level key must preserve UNKNOWN_KEY verbatim
    const unknownRes = validateAndAssembleMachine(JSON.stringify({ extraKey: 1 }));
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) {
      expect(unknownRes.errors.some((e) => e.code === 'UNKNOWN_KEY')).toBe(true);
    }
  });

  it('rejects overlapping parts in full pipeline with OVERLAP error', () => {
    const roverPath = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
    const rover = JSON.parse(fs.readFileSync(roverPath, 'utf-8')) as {
      parts: Array<{ id: string; pose: { p: number[] } }>;
    };
    const motorR = rover.parts.find((p) => p.id === 'motorR')!;
    motorR.pose.p[0] = 0.195;

    const res = validateAndAssembleMachine(JSON.stringify(rover));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.some((e) => e.code === 'OVERLAP')).toBe(true);
  });

  it('R2-01: emits single non-duplicate MIN_BODY_MASS & MASS_RATIO_LIMIT under default ruleset and honors custom ruleset thresholds', () => {
    const bvPath = path.join(REPO_ROOT, 'fixtures/machines/boundary-valid.json');
    const machine = JSON.parse(fs.readFileSync(bvPath, 'utf-8')) as {
      parts: Array<{ id: string; material?: string }>;
    };
    // Make minMassLink lighter than 0.05kg (HDPE: 0.007125kg + 0.03kg hinge fastener = 0.037125kg)
    // and make frame STEEL (~12.06kg) so joint mass ratio (~340:1) exceeds 100:1 while total mass stays < 20kg.
    machine.parts.find((part) => part.id === 'minMassLink')!.material = 'HDPE';
    machine.parts.find((part) => part.id === 'frame')!.material = 'STEEL';

    const defaultRes = validateAndAssembleMachine(JSON.stringify(machine));
    expect(defaultRes.ok).toBe(false);
    if (!defaultRes.ok) {
      const minMassErrors = defaultRes.errors.filter((e) => e.code === 'MIN_BODY_MASS');
      const massRatioErrors = defaultRes.errors.filter((e) => e.code === 'MASS_RATIO_LIMIT');
      expect(minMassErrors).toHaveLength(1);
      expect(massRatioErrors).toHaveLength(1);
    }

    // Custom ruleset with relaxed minDynamicBodyMassKg and maxJointMassRatio must pass
    const customRes = validateAndAssembleMachine(JSON.stringify(machine), {
      ruleset: {
        ...TERRAIN_OPEN_1_RULESET,
        minDynamicBodyMassKg: 0.01,
        maxJointMassRatio: 400,
      },
    });
    expect(customRes.ok).toBe(true);
  });

  it('R2-02: emits no duplicate surface-anchor diagnostic when an S1 slider anchor is 1mm off host exterior surface', () => {
    const s1Path = path.join(REPO_ROOT, 'fixtures/machines/transformer-s1.json');
    const machine = JSON.parse(fs.readFileSync(s1Path, 'utf-8')) as {
      parts: Array<{ id: string; pose: { p: [number, number, number] } }>;
      joints: Array<{ id: string; anchorA: [number, number, number] }>;
    };

    // Shift sliderR anchorA by +1mm off core's +X exterior face (0.12 -> 0.121)
    // and shift podR / motR / wheelR by +1mm so initial separation remains exact 0.30m.
    const sliderR = machine.joints.find((j) => j.id === 'sliderR')!;
    sliderR.anchorA[0] += 0.001;
    for (const partId of ['podR', 'motR', 'wheelR']) {
      const part = machine.parts.find((part) => part.id === partId)!;
      part.pose.p[0] += 0.001;
    }

    const res = validateAndAssembleMachine(JSON.stringify(machine));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const anchorErrors = res.errors.filter((e) => e.code === 'ANCHOR_MISMATCH');
    expect(anchorErrors).toHaveLength(1);
    expect(anchorErrors[0]?.path).toMatch(/^\/joints\/\d+\/anchorA$/);
    expect(anchorErrors[0]?.details?.jointId).toBe('sliderR');
  });

  it('R1-04 & hygiene: zero forbidden runtime APIs and zero Math trig calls in Agent 6 assembly modules', () => {
    const assemblyDir = path.join(REPO_ROOT, 'packages/assembly/src');
    const agent6Files = [
      's1-unit.ts',
      'interference.ts',
      'collision-exclusion.ts',
      'assemble.ts',
      'index.ts',
    ];

    const forbidden = [
      /\bwindow\b/,
      /\bdocument\b/,
      /['"]three['"]/,
      /['"]node:/,
      /\bDate\.now\b/,
      /\bperformance\.now\b/,
      /\bMath\.random\b/,
      /\bMath\.(?:sin|cos|tan|asin|acos|atan|atan2)\b/,
      /['"]\.\.\/\.\.\//,
    ];

    for (const file of agent6Files) {
      const raw = fs.readFileSync(path.join(assemblyDir, file), 'utf-8');
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
      for (const re of forbidden) {
        expect(re.test(stripped), `Forbidden pattern ${re} found in ${file}`).toBe(false);
      }
    }

    const s = computePairSeparation(
      makeBox('a', [0.1, 0.1, 0.1], [0, 0, 0], [0, 0, 0, 1]),
      makeBox('b', [0.1, 0.1, 0.1], [0.2, 0, 0], [0, 0, 0, 1]),
    );
    expect(s.signedSeparation).toBeCloseTo(0.1, 9);
    expect(s.penetrationDepth).toBe(0);
    expect(computeColliderVolume(makeBox('a', [0.1, 0.2, 0.3], [0, 0, 0]).shape)).toBeCloseTo(
      0.006,
      12,
    );
    expect(QUAT_IDENTITY).toEqual([0, 0, 0, 1]);
  });
});
