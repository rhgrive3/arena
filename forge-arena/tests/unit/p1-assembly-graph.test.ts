import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { computeSpringDamperMassKg } from '@forge-arena/catalog';
import {
  boxInertia,
  cylinderXInertia,
  mat3FrobeniusDiff,
  mat3FrobeniusNorm,
  quatToMat3,
  reconstructInertiaTensor,
  sphereInertia,
  type Mat3,
  type Quat,
  type Vec3,
} from '@forge-arena/math';

import {
  ANCHOR_SURFACE_TOL_M,
  ASSEMBLY_LIMITS,
  S1_UNIT_SPEC,
  SPRING_STABILITY_SPEC,
  buildAssemblyGraph,
  computeColliderDynamicRadius,
  computeMassAndInertia,
  computeShapeLocalInertia,
  evaluateSpringStability,
  maxLeverArmFromAnchor,
  pointToShapeDistance,
  shapeSurfaceDistance,
  validateActuatorMotorContracts,
  validateJointsAndAnchors,
  validateSpringStability,
  type ActuatorInput,
  type JointInput,
  type ResolvedPartInput,
  type SensorInput,
} from '@forge-arena/assembly';

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../..',
);

const Q_ID: Quat = [0, 0, 0, 1];

function makeBoxPart(
  id: string,
  size: Vec3,
  p: Vec3,
  massKg: number,
  q: Quat = Q_ID,
  costCr = 10,
): ResolvedPartInput {
  return {
    id,
    kind: 'box',
    pose: { p, q },
    shape: { kind: 'box', size },
    massKg,
    localInertia: boxInertia(massKg, size[0], size[1], size[2]),
    contactMaterial: 'metal',
    costCr,
  };
}

function makeCylinderPart(
  id: string,
  kind: 'wheel' | 'tube',
  length: number,
  radius: number,
  p: Vec3,
  massKg: number,
  q: Quat = Q_ID,
  innerRadius = 0,
  costCr = 20,
): ResolvedPartInput {
  return {
    id,
    kind,
    pose: { p, q },
    shape: { kind: 'cylinderX', length, radius, innerRadius },
    massKg,
    localInertia: cylinderXInertia(massKg, length, radius, innerRadius),
    contactMaterial: kind === 'wheel' ? 'rubber' : 'metal',
    costCr,
  };
}

function makeMotorPart(
  id: string,
  p: Vec3,
  q: Quat = Q_ID,
  sku: 'M200' | 'M400' = 'M400',
  ratio: 1 | 3 | 5 | 10 | 20 = 10,
): ResolvedPartInput {
  const base =
    sku === 'M400'
      ? { sx: 0.07, sy: 0.06, sz: 0.08, mass: 0.55, cost: 75, power: 400 }
      : { sx: 0.05, sy: 0.05, sz: 0.06, mass: 0.3, cost: 40, power: 200 };
  const gearMap: Record<number, { mass: number; cost: number }> = {
    1: { mass: 0.05, cost: 5 },
    3: { mass: 0.08, cost: 8 },
    5: { mass: 0.12, cost: 12 },
    10: { mass: 0.18, cost: 18 },
    20: { mass: 0.3, cost: 30 },
  };
  const gear = gearMap[ratio]!;
  const sx = Math.round((base.sx + 0.02 + 0.001 * ratio) * 1e9) / 1e9;
  const size: Vec3 = [sx, base.sy, base.sz];
  const massKg = Math.round((base.mass + gear.mass) * 1e9) / 1e9;
  return {
    id,
    kind: 'motor',
    pose: { p, q },
    shape: { kind: 'box', size },
    massKg,
    localInertia: boxInertia(massKg, size[0], size[1], size[2]),
    contactMaterial: 'metal',
    costCr: base.cost + gear.cost,
    motorLengthAlongAxisM: sx,
    motorRatedPowerW: base.power,
    motorRatio: ratio,
    sku,
  };
}

/** Resolve reference-rover.json using ground-1.1 catalog constants from Spec Section 4. */
function loadResolvedReferenceRover(): {
  root: string;
  parts: ResolvedPartInput[];
  joints: JointInput[];
  actuators: ActuatorInput[];
  sensors: SensorInput[];
} {
  const rawPath = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
  const raw = JSON.parse(fs.readFileSync(rawPath, 'utf-8')) as {
    root: string;
    parts: Array<{
      id: string;
      kind: string;
      pose: { p: Vec3; q: Quat };
      material?: string;
      size?: Vec3;
      sku?: string;
      ratio?: 1 | 3 | 5 | 10 | 20;
    }>;
    joints: JointInput[];
    actuators: ActuatorInput[];
    sensors: SensorInput[];
  };

  const parts: ResolvedPartInput[] = raw.parts.map((p) => {
    if (p.kind === 'box') {
      const size = p.size!;
      const vol = size[0] * size[1] * size[2];
      const density = p.material === 'AL6061' ? 2700 : p.material === 'STEEL' ? 7850 : 950;
      const pricePerKg = p.material === 'AL6061' ? 8 : p.material === 'STEEL' ? 2 : 30;
      const massKg = vol * density;
      const costCr = Math.ceil(massKg * pricePerKg);
      return makeBoxPart(p.id, size, p.pose.p, massKg, p.pose.q, costCr);
    }
    if (p.kind === 'battery' && p.sku === 'B50') {
      const size: Vec3 = [0.12, 0.08, 0.16];
      return {
        id: p.id,
        kind: 'battery',
        pose: p.pose,
        shape: { kind: 'box', size },
        massKg: 0.85,
        localInertia: boxInertia(0.85, size[0], size[1], size[2]),
        contactMaterial: 'metal',
        costCr: 72,
        sku: 'B50',
        batteryEnergyJ: 180000,
        batteryPowerW: 2000,
      };
    }
    if (p.kind === 'computer' && p.sku === 'C1') {
      const size: Vec3 = [0.08, 0.03, 0.06];
      return {
        id: p.id,
        kind: 'computer',
        pose: p.pose,
        shape: { kind: 'box', size },
        massKg: 0.12,
        localInertia: boxInertia(0.12, size[0], size[1], size[2]),
        contactMaterial: 'polymer',
        costCr: 15,
        sku: 'C1',
      };
    }
    if (p.kind === 'motor') {
      return makeMotorPart(
        p.id,
        p.pose.p,
        p.pose.q,
        (p.sku as 'M200' | 'M400') ?? 'M400',
        p.ratio ?? 10,
      );
    }
    if (p.kind === 'wheel' && p.sku === 'W210') {
      return makeCylinderPart(p.id, 'wheel', 0.11, 0.21, p.pose.p, 1.8, p.pose.q, 0, 60);
    }
    throw new Error(`Unexpected fixture part: ${p.id} (${p.kind})`);
  });

  return {
    root: raw.root,
    parts,
    joints: raw.joints,
    actuators: raw.actuators,
    sensors: raw.sensors,
  };
}

// ===========================================================================
// 1. Assembly Graph & Union-Find Tests
// ===========================================================================

describe('P1 Assembly Graph & Union-Find (graph.ts)', () => {
  it('merges fixed joints canonically and assigns permutation-invariant bodyIds sorted by min partId', () => {
    const partsA = [
      { id: 'wheel_z', kind: 'wheel' as const },
      { id: 'chassis', kind: 'box' as const },
      { id: 'arm_b', kind: 'box' as const },
      { id: 'bracket_a', kind: 'box' as const },
    ];
    const partsB = [...partsA].reverse();

    const joints: JointInput[] = [
      {
        id: 'j_fix_1',
        kind: 'fixed',
        a: 'chassis',
        b: 'bracket_a',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
      },
      {
        id: 'j_hinge_1',
        kind: 'hinge',
        a: 'chassis',
        b: 'wheel_z',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
      {
        id: 'j_hinge_2',
        kind: 'hinge',
        a: 'bracket_a',
        b: 'arm_b',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [0, 1, 0],
        axisB: [0, 1, 0],
        limit: [-1, 1],
      },
    ];

    const resA = buildAssemblyGraph(partsA, joints, 'chassis');
    const resB = buildAssemblyGraph(partsB, [...joints].reverse(), 'chassis');

    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);

    expect(
      resA.bodyGroups.map((g) => ({
        bodyId: g.bodyId,
        partIds: g.partIds,
        isRoot: g.isRoot,
      })),
    ).toEqual([
      { bodyId: 'body_0', partIds: ['arm_b'], isRoot: false },
      { bodyId: 'body_1', partIds: ['bracket_a', 'chassis'], isRoot: true },
      { bodyId: 'body_2', partIds: ['wheel_z'], isRoot: false },
    ]);
    expect(resB.bodyGroups).toEqual(resA.bodyGroups);
    expect(resA.rootBodyId).toBe('body_1');
    expect(resB.rootBodyId).toBe('body_1');
  });

  it('permits fixed loops and deduplicates redundant fixed constraints', () => {
    const parts = [
      { id: 'a', kind: 'box' as const },
      { id: 'b', kind: 'box' as const },
      { id: 'c', kind: 'box' as const },
    ];
    const joints: JointInput[] = [
      { id: 'f1', kind: 'fixed', a: 'a', b: 'b', anchorA: [0, 0, 0], anchorB: [0, 0, 0] },
      { id: 'f2', kind: 'fixed', a: 'b', b: 'c', anchorA: [0, 0, 0], anchorB: [0, 0, 0] },
      { id: 'f3', kind: 'fixed', a: 'c', b: 'a', anchorA: [0, 0, 0], anchorB: [0, 0, 0] },
    ];

    const res = buildAssemblyGraph(parts, joints, 'a');
    expect(res.ok).toBe(true);
    expect(res.bodyGroups).toHaveLength(1);
    expect(res.bodyGroups[0]!.partIds).toEqual(['a', 'b', 'c']);
    expect(res.keptFixedJointIds).toEqual(['f1', 'f2']);
    expect(res.redundantFixedJointIds).toEqual(['f3']);
  });

  it('rejects movable closed loops with JOINT_CYCLE', () => {
    const parts = [
      { id: 'p0', kind: 'box' as const },
      { id: 'p1', kind: 'box' as const },
      { id: 'p2', kind: 'box' as const },
    ];
    const joints: JointInput[] = [
      {
        id: 'h1',
        kind: 'hinge',
        a: 'p0',
        b: 'p1',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
      {
        id: 'h2',
        kind: 'hinge',
        a: 'p1',
        b: 'p2',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
      {
        id: 'h3',
        kind: 'hinge',
        a: 'p2',
        b: 'p0',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
    ];

    const res = buildAssemblyGraph(parts, joints, 'p0');
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === 'JOINT_CYCLE')).toBe(true);
  });

  it('rejects parallel movable edges and intra-body movable joints with JOINT_CYCLE', () => {
    const parts = [
      { id: 'a1', kind: 'box' as const },
      { id: 'a2', kind: 'box' as const },
      { id: 'b1', kind: 'box' as const },
    ];
    const parallelJoints: JointInput[] = [
      { id: 'f1', kind: 'fixed', a: 'a1', b: 'a2', anchorA: [0, 0, 0], anchorB: [0, 0, 0] },
      {
        id: 'h1',
        kind: 'hinge',
        a: 'a1',
        b: 'b1',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
      {
        id: 'h2',
        kind: 'hinge',
        a: 'a2',
        b: 'b1',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
    ];
    const resParallel = buildAssemblyGraph(parts, parallelJoints, 'a1');
    expect(resParallel.ok).toBe(false);
    expect(resParallel.errors.some((e) => e.code === 'JOINT_CYCLE')).toBe(true);

    const intraJoints: JointInput[] = [
      { id: 'f1', kind: 'fixed', a: 'a1', b: 'a2', anchorA: [0, 0, 0], anchorB: [0, 0, 0] },
      {
        id: 'h_intra',
        kind: 'hinge',
        a: 'a1',
        b: 'a2',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
      {
        id: 'h_out',
        kind: 'hinge',
        a: 'a1',
        b: 'b1',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
    ];
    const resIntra = buildAssemblyGraph(parts, intraJoints, 'a1');
    expect(resIntra.ok).toBe(false);
    expect(resIntra.errors.some((e) => e.code === 'JOINT_CYCLE')).toBe(true);
  });

  it('rejects disconnected parts with DISCONNECTED', () => {
    const parts = [
      { id: 'chassis', kind: 'box' as const },
      { id: 'orphan', kind: 'box' as const },
    ];
    const res = buildAssemblyGraph(parts, [], 'chassis');
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === 'DISCONNECTED')).toBe(true);
  });

  it('rejects floating/unattached motors with MOTOR_UNATTACHED', () => {
    const parts = [
      { id: 'chassis', kind: 'box' as const },
      { id: 'floatingMotor', kind: 'motor' as const },
      { id: 'wheel', kind: 'wheel' as const },
    ];
    const joints: JointInput[] = [
      {
        id: 'h_bad',
        kind: 'hinge',
        a: 'chassis',
        b: 'floatingMotor',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
      {
        id: 'h_wheel',
        kind: 'hinge',
        a: 'floatingMotor',
        b: 'wheel',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
    ];
    const res = buildAssemblyGraph(parts, joints, 'chassis');
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === 'MOTOR_UNATTACHED')).toBe(true);
  });
});

// ===========================================================================
// 2. Joints, Anchors, Surface Distance, Lever-Arm Tilt & Motor Contract Tests
// ===========================================================================

describe('P1 Joints, Anchors, Surface Distance & Motor Contracts (joints-anchors.ts)', () => {
  it('computes exact point-to-shape distances for box and cylinderX', () => {
    const box = { kind: 'box' as const, size: [0.2, 0.1, 0.4] as Vec3 };
    expect(pointToShapeDistance([0, 0, 0], box).outsideDistanceM).toBe(0);
    expect(pointToShapeDistance([0.1, 0, 0], box).surfaceDistanceM).toBeCloseTo(0, 12);
    expect(pointToShapeDistance([0.105, 0, 0], box).outsideDistanceM).toBeCloseTo(0.005, 12);

    const cyl = { kind: 'cylinderX' as const, length: 0.2, radius: 0.05 };
    expect(pointToShapeDistance([0, 0.05, 0], cyl).surfaceDistanceM).toBeCloseTo(0, 12);
    expect(pointToShapeDistance([0.1, 0, 0], cyl).surfaceDistanceM).toBeCloseTo(0, 12);
    expect(pointToShapeDistance([0.1, 0.08, 0], cyl).outsideDistanceM).toBeCloseTo(0.03, 12);
    expect(pointToShapeDistance([0, 0, 0], cyl).signedDistanceM).toBeCloseTo(-0.05, 12);
  });

  it('computes exact GJK surface distances for box-box and box-cylinderX pairs', () => {
    const boxA = { kind: 'box' as const, size: [0.2, 0.2, 0.2] as Vec3 };
    const boxB = { kind: 'box' as const, size: [0.2, 0.2, 0.2] as Vec3 };
    expect(shapeSurfaceDistance(boxA, [0, 0, 0], Q_ID, boxB, [0.2, 0, 0], Q_ID)).toBeCloseTo(0, 10);
    expect(shapeSurfaceDistance(boxA, [0, 0, 0], Q_ID, boxB, [0.2004, 0, 0], Q_ID)).toBeCloseTo(0.0004, 9);
    expect(shapeSurfaceDistance(boxA, [0, 0, 0], Q_ID, boxB, [0.2006, 0, 0], Q_ID)).toBeCloseTo(0.0006, 9);

    const cyl = { kind: 'cylinderX' as const, length: 0.1, radius: 0.1 };
    expect(shapeSurfaceDistance(boxA, [0, 0, 0], Q_ID, cyl, [0, 0.2008, 0], Q_ID)).toBeCloseTo(0.0008, 9);
  });

  it('rejects anchor outside part, world anchor mismatch (>1mm), and surface gap (>0.5mm)', () => {
    const pA = makeBoxPart('a', [0.2, 0.2, 0.2], [0, 0, 0], 1);
    const pB = makeBoxPart('b', [0.2, 0.2, 0.2], [0.2, 0, 0], 1);
    const outAnchor = validateJointsAndAnchors(
      [pA, pB],
      [{ id: 'f1', kind: 'fixed', a: 'a', b: 'b', anchorA: [0.1001, 0, 0], anchorB: [-0.1, 0, 0] }],
    );
    expect(outAnchor.ok).toBe(false);
    expect(outAnchor.errors.some((e) => e.code === 'ANCHOR_MISMATCH')).toBe(true);

    const pB_gap = makeBoxPart('b', [0.2, 0.2, 0.2], [0.2006, 0, 0], 1);
    const gapRes = validateJointsAndAnchors(
      [pA, pB_gap],
      [{ id: 'f_gap', kind: 'fixed', a: 'a', b: 'b', anchorA: [0.1, 0, 0], anchorB: [-0.1, 0, 0] }],
    );
    expect(gapRes.ok).toBe(false);
    expect(gapRes.errors.some((e) => e.code === 'SURFACE_GAP')).toBe(true);

    const pB_ok = makeBoxPart('b', [0.2, 0.2, 0.2], [0.2004, 0, 0], 1);
    const okRes = validateJointsAndAnchors(
      [pA, pB_ok],
      [{ id: 'f_ok', kind: 'fixed', a: 'a', b: 'b', anchorA: [0.1, 0, 0], anchorB: [-0.1, 0, 0] }],
    );
    expect(okRes.ok).toBe(true);
  });

  it('enforces Section 5 lever-arm axis tilt limit L * 2 * sin(angle / 2) <= 0.0005m', () => {
    const base = makeBoxPart('base', [0.2, 0.2, 0.2], [0, 0, 0], 2);
    const longArm = makeBoxPart('arm', [1.4, 0.05, 0.05], [0.8, 0, 0], 2);
    expect(maxLeverArmFromAnchor([-0.7, 0, 0], longArm.shape)).toBeGreaterThan(1.4);

    const thetaFail = 0.002;
    const axisTiltedFail: Vec3 = [Math.cos(thetaFail), Math.sin(thetaFail), 0];
    const failRes = validateJointsAndAnchors(
      [base, longArm],
      [
        {
          id: 'h_tilt',
          kind: 'hinge',
          a: 'base',
          b: 'arm',
          anchorA: [0.1, 0, 0],
          anchorB: [-0.7, 0, 0],
          axisA: [1, 0, 0],
          axisB: axisTiltedFail,
          limit: null,
        },
      ],
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.errors.some((e) => e.code === 'AXIS_MISMATCH')).toBe(true);

    const thetaPass = 0.0002;
    const axisTiltedPass: Vec3 = [Math.cos(thetaPass), Math.sin(thetaPass), 0];
    const passRes = validateJointsAndAnchors(
      [base, longArm],
      [
        {
          id: 'h_ok',
          kind: 'hinge',
          a: 'base',
          b: 'arm',
          anchorA: [0.1, 0, 0],
          anchorB: [-0.7, 0, 0],
          axisA: [1, 0, 0],
          axisB: axisTiltedPass,
          limit: null,
        },
      ],
    );
    expect(passRes.ok).toBe(true);
  });

  it('validates S1 slider host outer-surface anchor with unified ANCHOR_SURFACE_TOL_M=0.0005m and 0.30*n separation', () => {
    expect(ANCHOR_SURFACE_TOL_M).toBe(0.0005);

    const hostA = makeBoxPart('hostA', [0.2, 0.2, 0.2], [0, 0, 0], 2);
    const hostB = makeBoxPart('hostB', [0.2, 0.2, 0.2], [0.5, 0, 0], 2);

    // Anchor at 0.4mm inside surface (<= 0.5mm ANCHOR_SURFACE_TOL_M) -> passes
    const withinTol = validateJointsAndAnchors(
      [hostA, hostB],
      [
        {
          id: 's1_ok',
          kind: 'slider',
          a: 'hostA',
          b: 'hostB',
          anchorA: [0.0996, 0, 0],
          anchorB: [-0.1, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          limit: [-0.05, 0.05],
          spring: { k: 200, c: 10, rest: 0 },
        },
      ],
    );
    expect(withinTol.ok).toBe(true);

    // Anchor at 0.6mm inside surface (> 0.5mm ANCHOR_SURFACE_TOL_M) -> ANCHOR_MISMATCH
    const buriedS1 = validateJointsAndAnchors(
      [hostA, hostB],
      [
        {
          id: 's1_buried',
          kind: 'slider',
          a: 'hostA',
          b: 'hostB',
          anchorA: [0.0994, 0, 0],
          anchorB: [-0.1, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          limit: [-0.05, 0.05],
          spring: null,
        },
      ],
    );
    expect(buriedS1.ok).toBe(false);
    expect(buriedS1.errors.some((e) => e.code === 'ANCHOR_MISMATCH')).toBe(true);
  });

  it('validates motor drive contract including algebraic lever-arm tilt check for axisA vs [1,0,0] (M-01)', () => {
    const motor = makeMotorPart('m1', [0, 0, 0], Q_ID, 'M400', 10); // lengthAlongAxis = 0.10 -> half = 0.05
    const wheel = makeCylinderPart('w1', 'wheel', 0.11, 0.21, [0.105, 0, 0], 1.8);

    const ok = validateActuatorMotorContracts(
      [motor, wheel],
      [
        {
          id: 'axle',
          kind: 'hinge',
          a: 'm1',
          b: 'w1',
          anchorA: [0.05 + 1e-12, 0, 0],
          anchorB: [-0.055, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          limit: null,
        },
      ],
      [{ id: 'act1', joint: 'axle', motor: 'm1' }],
    );
    expect(ok.ok).toBe(true);

    // Wrong anchorA (offset by 2mm) -> ANCHOR_MISMATCH
    const badAnchor = validateActuatorMotorContracts(
      [motor, wheel],
      [
        {
          id: 'axle',
          kind: 'hinge',
          a: 'm1',
          b: 'w1',
          anchorA: [0.048, 0, 0],
          anchorB: [-0.055, 0, 0],
          axisA: [1, 0, 0],
          axisB: [1, 0, 0],
          limit: null,
        },
      ],
      [{ id: 'act1', joint: 'axle', motor: 'm1' }],
    );
    expect(badAnchor.ok).toBe(false);
    expect(badAnchor.errors.some((e) => e.code === 'ANCHOR_MISMATCH')).toBe(true);

    // Wrong axisA ([-1, 0, 0]) -> AXIS_MISMATCH
    const badAxis = validateActuatorMotorContracts(
      [motor, wheel],
      [
        {
          id: 'axle',
          kind: 'hinge',
          a: 'm1',
          b: 'w1',
          anchorA: [0.05, 0, 0],
          anchorB: [-0.055, 0, 0],
          axisA: [-1, 0, 0],
          axisB: [-1, 0, 0],
          limit: null,
        },
      ],
      [{ id: 'act1', joint: 'axle', motor: 'm1' }],
    );
    expect(badAxis.ok).toBe(false);
    expect(badAxis.errors.some((e) => e.code === 'AXIS_MISMATCH')).toBe(true);

    // M-01: Long driven arm (1.4m) with tiny axisA tilt (0.002 rad -> dotX = 0.999998 >= 0.99999)
    // Must be rejected by L * sqrt(2*(1 - dotX)) > 0.0005m!
    const longArm = makeBoxPart('longArm', [1.4, 0.05, 0.05], [0.75, 0, 0], 1.5);
    const thetaTilt = 0.002;
    const tiltedAxis: Vec3 = [Math.cos(thetaTilt), Math.sin(thetaTilt), 0];
    const leverFail = validateActuatorMotorContracts(
      [motor, longArm],
      [
        {
          id: 'armJoint',
          kind: 'hinge',
          a: 'm1',
          b: 'longArm',
          anchorA: [0.05, 0, 0],
          anchorB: [-0.7, 0, 0],
          axisA: tiltedAxis,
          axisB: tiltedAxis,
          limit: null,
        },
      ],
      [{ id: 'actArm', joint: 'armJoint', motor: 'm1' }],
    );
    expect(leverFail.ok).toBe(false);
    expect(leverFail.errors.some((e) => e.code === 'AXIS_MISMATCH')).toBe(true);
  });
});

// ===========================================================================
// 3. Mass, COM, Inertia (PH02/PH03) & Reference Rover Verification
// ===========================================================================

describe('P1 Mass, COM, Inertia, Envelope & Dynamic Radius (mass-inertia.ts)', () => {
  it('matches PH02/PH03 analytical mass, COM, and full 3x3 inertia tensor for an L-shaped fixed composite', () => {
    const p1 = makeBoxPart('barA', [0.2, 0.1, 0.1], [0, 0, 0], 2.0);
    const p2 = makeBoxPart('barB', [0.1, 0.3, 0.1], [0.15, 0.1, 0], 3.0);
    const joints: JointInput[] = [
      {
        id: 'fixAB',
        kind: 'fixed',
        a: 'barA',
        b: 'barB',
        anchorA: [0.1, 0, 0],
        anchorB: [-0.05, -0.1, 0],
      },
    ];

    const graph = buildAssemblyGraph(
      [
        { id: 'barA', kind: 'box' },
        { id: 'barB', kind: 'box' },
      ],
      joints,
      'barA',
    );
    expect(graph.ok).toBe(true);

    const res = computeMassAndInertia(graph, [p1, p2], joints);
    expect(res.ok).toBe(true);
    expect(res.bodies).toHaveLength(1);

    const body = res.bodies[0]!;
    const mTotal = 2.0 + 3.0 + 0.02;
    const comX = (2.0 * 0 + 3.0 * 0.15 + 0.02 * 0.1) / mTotal;
    const comY = (2.0 * 0 + 3.0 * 0.1 + 0.02 * 0) / mTotal;
    const comZ = 0;

    expect(body.massKg).toBeCloseTo(mTotal, 12);
    expect(body.centerOfMass[0]).toBeCloseTo(comX, 12);
    expect(body.centerOfMass[1]).toBeCloseTo(comY, 12);
    expect(body.centerOfMass[2]).toBeCloseTo(comZ, 12);

    const items: Array<{ m: number; pos: Vec3; I: Mat3 }> = [
      { m: 2.0, pos: [0, 0, 0], I: boxInertia(2.0, 0.2, 0.1, 0.1) },
      { m: 3.0, pos: [0.15, 0.1, 0], I: boxInertia(3.0, 0.1, 0.3, 0.1) },
      { m: 0.02, pos: [0.1, 0, 0], I: sphereInertia(0.02, 0.01) },
    ];
    const expectedI: Mat3 = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (const it of items) {
      const dx = it.pos[0] - comX;
      const dy = it.pos[1] - comY;
      const dz = it.pos[2] - comZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      expectedI[0] += it.I[0] + it.m * (d2 - dx * dx);
      expectedI[1] += it.I[1] - it.m * dx * dy;
      expectedI[2] += it.I[2] - it.m * dx * dz;
      expectedI[3] += it.I[3] - it.m * dy * dx;
      expectedI[4] += it.I[4] + it.m * (d2 - dy * dy);
      expectedI[5] += it.I[5] - it.m * dy * dz;
      expectedI[6] += it.I[6] - it.m * dz * dx;
      expectedI[7] += it.I[7] - it.m * dz * dy;
      expectedI[8] += it.I[8] + it.m * (d2 - dz * dz);
    }

    const relFrob =
      mat3FrobeniusDiff(body.inertiaTensor, expectedI) /
      mat3FrobeniusNorm(expectedI);
    expect(relFrob).toBeLessThan(1e-12);

    const recon = reconstructInertiaTensor(body.principalInertia, body.principalAxesQuat);
    const reconErr = mat3FrobeniusDiff(recon, expectedI) / mat3FrobeniusNorm(expectedI);
    expect(reconErr).toBeLessThan(1e-10);

    expect(body.colliders).toHaveLength(2);
    expect(body.colliders.every((c) => c.density === 0)).toBe(true);
    expect(computeShapeLocalInertia(p1.shape, p1.massKg)).toEqual(p1.localInertia);
  });

  it('validates Reference Rover fixture and matches Spec Section 13 metrics (19.226kg, 800cr, [0.72, 0.42, 0.86]m)', () => {
    const rover = loadResolvedReferenceRover();

    const graph = buildAssemblyGraph(
      rover.parts.map((p) => ({ id: p.id, kind: p.kind })),
      rover.joints,
      rover.root,
    );
    expect(graph.ok).toBe(true);
    expect(graph.bodyGroups).toHaveLength(5);

    const geomRes = validateJointsAndAnchors(rover.parts, rover.joints);
    expect(geomRes.ok).toBe(true);

    const actRes = validateActuatorMotorContracts(
      rover.parts,
      rover.joints,
      rover.actuators,
    );
    expect(actRes.ok).toBe(true);

    const massRes = computeMassAndInertia(
      graph,
      rover.parts,
      rover.joints,
      rover.actuators,
      rover.sensors,
    );
    expect(massRes.ok).toBe(true);
    expect(massRes.totalMassKg).toBeCloseTo(19.226, 6);
    expect(massRes.totalCostCr).toBe(800);
    expect(massRes.envelopeM[0]).toBeCloseTo(0.72, 6);
    expect(massRes.envelopeM[1]).toBeCloseTo(0.42, 6);
    expect(massRes.envelopeM[2]).toBeCloseTo(0.86, 6);
    expect(massRes.colliderCount).toBe(11);
    expect(massRes.totalMotorRatedPowerW).toBe(1600);
    expect(massRes.batteryEnergyJ).toBe(180000);
    expect(massRes.batteryPowerW).toBe(2000);
    expect(massRes.dynamicRadiusM).toBeLessThanOrEqual(ASSEMBLY_LIMITS.maxDynamicRadiusM);
  });

  it('accounts for S1 barrel/rod mass, inertia, colliders, and @forge-arena/catalog spring-damper mass once', () => {
    const hostA = makeBoxPart('hostA', [0.2, 0.2, 0.2], [0, 0, 0], 2.0);
    const hostB = makeBoxPart('hostB', [0.2, 0.2, 0.2], [0.5, 0, 0], 1.5);
    const joints: JointInput[] = [
      {
        id: 'susp',
        kind: 'slider',
        a: 'hostA',
        b: 'hostB',
        anchorA: [0.1, 0, 0],
        anchorB: [-0.1, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: [-0.05, 0.05],
        spring: { k: 500, c: 20, rest: 0 },
      },
    ];
    const graph = buildAssemblyGraph(
      [
        { id: 'hostA', kind: 'box' },
        { id: 'hostB', kind: 'box' },
      ],
      joints,
      'hostA',
    );
    const res = computeMassAndInertia(graph, [hostA, hostB], joints);
    expect(res.ok).toBe(true);

    const springMass = computeSpringDamperMassKg(500, 20); // 0.05 + 0.01 + 0.002 = 0.062 kg
    expect(springMass).toBeCloseTo(0.062, 12);

    const bodyA = res.bodies.find((b) => b.partIds.includes('hostA'))!;
    const bodyB = res.bodies.find((b) => b.partIds.includes('hostB'))!;
    expect(bodyA.massKg).toBeCloseTo(2.0 + S1_UNIT_SPEC.barrelMassKg + springMass * 0.5, 12);
    expect(bodyB.massKg).toBeCloseTo(1.5 + S1_UNIT_SPEC.rodMassKg + springMass * 0.5, 12);
    expect(res.colliderCount).toBe(4);
  });

  it('enforces fixed MIN_BODY_MASS (<0.05kg) and MASS_RATIO_LIMIT (>100:1) while delegating ruleset limits to assemble.ts', () => {
    // 1. Body mass < 0.05kg -> MIN_BODY_MASS (C-04)
    const tiny = makeBoxPart('tiny', [0.02, 0.02, 0.02], [0, 0, 0], 0.03);
    const gTiny = buildAssemblyGraph([{ id: 'tiny', kind: 'box' }], [], 'tiny');
    const rTiny = computeMassAndInertia(gTiny, [tiny], []);
    expect(rTiny.ok).toBe(false);
    expect(rTiny.errors.some((e) => e.code === 'MIN_BODY_MASS')).toBe(true);

    // 2. Mass ratio > 100:1 -> MASS_RATIO_LIMIT
    const heavy = makeBoxPart('heavy', [0.4, 0.4, 0.4], [0, 0, 0], 20.0);
    const light = makeBoxPart('light', [0.05, 0.05, 0.05], [0.225, 0, 0], 0.05);
    const ratioJoints: JointInput[] = [
      {
        id: 'h_ratio',
        kind: 'hinge',
        a: 'heavy',
        b: 'light',
        anchorA: [0.2, 0, 0],
        anchorB: [-0.025, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        limit: null,
      },
    ];
    const gRatio = buildAssemblyGraph(
      [
        { id: 'heavy', kind: 'box' },
        { id: 'light', kind: 'box' },
      ],
      ratioJoints,
      'heavy',
    );
    const rRatio = computeMassAndInertia(gRatio, [heavy, light], ratioJoints);
    expect(rRatio.ok).toBe(false);
    expect(rRatio.errors.some((e) => e.code === 'MASS_RATIO_LIMIT')).toBe(true);

    // 3. Ruleset-dependent total mass (>50kg) is computed without hardcoded error in mass-inertia.ts (R1-06 / H-03)
    const massive = makeBoxPart('massive', [0.5, 0.5, 0.5], [0, 0, 0], 55.0);
    const gMass = buildAssemblyGraph([{ id: 'massive', kind: 'box' }], [], 'massive');
    const rMass = computeMassAndInertia(gMass, [massive], []);
    expect(rMass.ok).toBe(true);
    expect(rMass.totalMassKg).toBeCloseTo(55.0, 12);

    // 4. Dynamic radius analytical check for cylinderX
    const cylCol = {
      shape: { kind: 'cylinderX' as const, length: 0.4, radius: 0.1 },
      worldPosition: [1.5, 0.5, 0] as Vec3,
      worldRotation: Q_ID,
    };
    expect(computeColliderDynamicRadius(cylCol, [0, 0, 0])).toBeCloseTo(
      Math.sqrt(3.25),
      12,
    );
    expect(quatToMat3(Q_ID)[0]).toBe(1);
  });
});

// ===========================================================================
// 4. Spring Stability Boundary Tests (Section 6.3 + L-01)
// ===========================================================================

describe('P1 Spring 6-DOF Effective Mass & Stability Bounds (spring-stability.ts)', () => {
  it('computes exact 6-DOF effective mass, uses RFC 6901 /joints/<index>/spring paths, and guards invalid mass/inertia', () => {
    const hostA = makeBoxPart('hostA', [0.4, 0.2, 0.2], [0, 0, 0], 2.0);
    const hostB = makeBoxPart('hostB', [0.2, 0.2, 0.2], [0.5, 0.08, 0], 1.0);
    const baseJoint: JointInput = {
      id: 'susp1',
      kind: 'slider',
      a: 'hostA',
      b: 'hostB',
      anchorA: [0.2, 0.08, 0],
      anchorB: [-0.1, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      limit: [-0.05, 0.05],
      spring: { k: 100, c: 5, rest: 0 },
    };

    const graph = buildAssemblyGraph(
      [
        { id: 'hostA', kind: 'box' },
        { id: 'hostB', kind: 'box' },
      ],
      [baseJoint],
      'hostA',
    );
    const massRes = computeMassAndInertia(graph, [hostA, hostB], [baseJoint]);
    expect(massRes.ok).toBe(true);

    const bodyA = massRes.bodies.find((b) => b.partIds.includes('hostA'))!;
    const bodyB = massRes.bodies.find((b) => b.partIds.includes('hostB'))!;
    const movJoint = massRes.movableJoints[0]!;

    const evalBase = evaluateSpringStability(movJoint, bodyA, bodyB);
    expect(evalBase.stable).toBe(true);
    const linearMeff = 1 / (1 / bodyA.massKg + 1 / bodyB.massKg);
    expect(evalBase.effectiveMassInitialKg).toBeLessThan(linearMeff);
    expect(evalBase.effectiveMassConservativeKg).toBeLessThanOrEqual(
      evalBase.effectiveMassInitialKg + 1e-12,
    );

    const dt = SPRING_STABILITY_SPEC.defaultSubstepDtS;
    const mEff = evalBase.effectiveMassConservativeKg;

    // Stiffness boundary
    const kCrit = Math.pow(0.25 / dt, 2) * mEff;
    const passK = validateSpringStability(massRes.bodies, [
      { ...movJoint, jointIndex: 3, spring: { k: kCrit * 0.99, c: 0, rest: 0 } },
    ]);
    expect(passK.ok).toBe(true);

    const failK = validateSpringStability(massRes.bodies, [
      { ...movJoint, jointIndex: 3, spring: { k: kCrit * 1.01, c: 0, rest: 0 } },
    ]);
    expect(failK.ok).toBe(false);
    expect(failK.errors[0]?.code).toBe('SPRING_UNSTABLE');
    expect(failK.errors[0]?.path).toBe('/joints/3/spring');

    // Damping boundary
    const cCrit = (0.5 * mEff) / dt;
    const passC = validateSpringStability(massRes.bodies, [
      { ...movJoint, jointIndex: 4, spring: { k: 0, c: cCrit * 0.99, rest: 0 } },
    ]);
    expect(passC.ok).toBe(true);

    const failC = validateSpringStability(massRes.bodies, [
      { ...movJoint, jointIndex: 4, spring: { k: 0, c: cCrit * 1.01, rest: 0 } },
    ]);
    expect(failC.ok).toBe(false);
    expect(failC.errors[0]?.code).toBe('SPRING_UNSTABLE');
    expect(failC.errors[0]?.path).toBe('/joints/4/spring');

    // Explicit guards for massKg <= 0 and minPrincipal <= 0 (L-01)
    expect(() =>
      evaluateSpringStability(movJoint, { ...bodyA, massKg: 0 }, bodyB),
    ).toThrow(RangeError);
    expect(() =>
      evaluateSpringStability(
        movJoint,
        bodyA,
        { ...bodyB, principalInertia: [0, 0.01, 0.02] },
      ),
    ).toThrow(RangeError);

    const badMassRes = validateSpringStability(
      [{ ...bodyA, massKg: -1 }, bodyB],
      [{ ...movJoint, jointIndex: 2 }],
    );
    expect(badMassRes.ok).toBe(false);
    expect(badMassRes.errors[0]?.code).toBe('SPRING_UNSTABLE');
    expect(badMassRes.errors[0]?.path).toBe('/joints/2/spring');
  });
});

// ===========================================================================
// 5. Pure Determinism & Forbidden-API Static Scan for packages/assembly/src
// ===========================================================================

describe('P1 Assembly Package Purity (zero DOM / Three.js / node:* / clock / random / trig)', () => {
  it('ensures all files in packages/assembly/src contain zero forbidden APIs and joints-anchors has zero trig calls', () => {
    const srcDir = path.join(REPO_ROOT, 'packages/assembly/src');
    const files = fs
      .readdirSync(srcDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => path.join(srcDir, f));

    expect(files.length).toBeGreaterThanOrEqual(5);

    const forbidden: Array<{ name: string; re: RegExp }> = [
      { name: 'window', re: /\bwindow\b/ },
      { name: 'document', re: /\bdocument\b/ },
      { name: 'three', re: /['"]three(?:\/[^'"]*)?['"]/ },
      { name: 'node:*', re: /['"]node:[^'"]+['"]/ },
      { name: 'Date.now', re: /\bDate\s*\.\s*now\b/ },
      { name: 'performance.now', re: /\bperformance\s*\.\s*now\b/ },
      { name: 'Math.random', re: /\bMath\s*\.\s*random\b/ },
    ];

    for (const file of files) {
      const raw = fs.readFileSync(file, 'utf-8');
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
      for (const rule of forbidden) {
        expect(
          rule.re.test(stripped),
          `Forbidden API "${rule.name}" found in ${path.relative(REPO_ROOT, file)}`,
        ).toBe(false);
      }
    }

    // Verify joints-anchors.ts contains zero trig calls (R1-04 / M-01)
    const jointsCode = fs
      .readFileSync(path.join(srcDir, 'joints-anchors.ts'), 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
    expect(/\bMath\.(?:acos|asin|sin|cos)\b/.test(jointsCode)).toBe(false);
  });
});
