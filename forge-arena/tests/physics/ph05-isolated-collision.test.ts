import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';

const DT = 1 / 240;
const SOLVER_ITERATIONS = 8;

interface CollisionParams {
  m1: number;
  m2: number;
  v1: number;
  v2: number;
  e1: number;
  e2: number;
  combineRule1?: RAPIER.CoefficientCombineRule;
  combineRule2?: RAPIER.CoefficientCombineRule;
  radius?: number;
  initialGap?: number;
  steps?: number;
}

interface CollisionResult {
  v1After: number;
  v2After: number;
  pBefore: [number, number, number];
  pAfter: [number, number, number];
  absMomentumErr: number;
  relMomentumErr: number;
  vRelBefore: number;
  vRelAfter: number;
  eMeasured: number | null;
  keBefore: number;
  keAfter: number;
  keRelErr: number | null;
}

function runHeadOnCollision(params: CollisionParams): CollisionResult {
  const radius = params.radius ?? 0.2;
  const initialGap = params.initialGap ?? 0.1;
  const steps = params.steps ?? 120;
  const combineRule1 = params.combineRule1 ?? RAPIER.CoefficientCombineRule.Average;
  const combineRule2 = params.combineRule2 ?? RAPIER.CoefficientCombineRule.Average;

  const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
  world.timestep = DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  world.maxCcdSubsteps = 2;

  try {
    const b1 = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(-(radius + initialGap / 2), 0, 0)
        .setLinvel(params.v1, 0, 0)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setCanSleep(false),
    );
    world.createCollider(
      RAPIER.ColliderDesc.ball(radius)
        .setMass(params.m1)
        .setFriction(0)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(params.e1)
        .setRestitutionCombineRule(combineRule1),
      b1,
    );

    const b2 = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(radius + initialGap / 2, 0, 0)
        .setLinvel(params.v2, 0, 0)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setCanSleep(false),
    );
    world.createCollider(
      RAPIER.ColliderDesc.ball(radius)
        .setMass(params.m2)
        .setFriction(0)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(params.e2)
        .setRestitutionCombineRule(combineRule2),
      b2,
    );

    const pBefore: [number, number, number] = [params.m1 * params.v1 + params.m2 * params.v2, 0, 0];
    const sumMagPBefore = Math.abs(params.m1 * params.v1) + Math.abs(params.m2 * params.v2);
    const keBefore = 0.5 * params.m1 * params.v1 * params.v1 + 0.5 * params.m2 * params.v2 * params.v2;

    for (let i = 0; i < steps; i++) {
      world.step();
    }

    const vel1 = b1.linvel();
    const vel2 = b2.linvel();

    const pAfter: [number, number, number] = [
      params.m1 * vel1.x + params.m2 * vel2.x,
      params.m1 * vel1.y + params.m2 * vel2.y,
      params.m1 * vel1.z + params.m2 * vel2.z,
    ];
    const dpX = pAfter[0] - pBefore[0];
    const dpY = pAfter[1] - pBefore[1];
    const dpZ = pAfter[2] - pBefore[2];
    const absMomentumErr = Math.hypot(dpX, dpY, dpZ);
    const relMomentumErr = absMomentumErr / Math.max(sumMagPBefore, 1e-6);

    const vRelBefore = params.v1 - params.v2;
    const vRelAfter = vel1.x - vel2.x;
    const eMeasured = Math.abs(vRelBefore) > 1e-9 ? -vRelAfter / vRelBefore : null;

    const keAfter =
      0.5 * params.m1 * (vel1.x * vel1.x + vel1.y * vel1.y + vel1.z * vel1.z) +
      0.5 * params.m2 * (vel2.x * vel2.x + vel2.y * vel2.y + vel2.z * vel2.z);
    const keRelErr = keBefore > 1e-9 ? Math.abs(keAfter - keBefore) / keBefore : null;

    return {
      v1After: vel1.x,
      v2After: vel2.x,
      pBefore,
      pAfter,
      absMomentumErr,
      relMomentumErr,
      vRelBefore,
      vRelAfter,
      eMeasured,
      keBefore,
      keAfter,
      keRelErr,
    };
  } finally {
    world.free();
  }
}

function analytical1D(m1: number, m2: number, v1: number, v2: number, e: number) {
  const v1After = (m1 * v1 + m2 * v2 - m2 * e * (v1 - v2)) / (m1 + m2);
  const v2After = (m1 * v1 + m2 * v2 + m1 * e * (v1 - v2)) / (m1 + m2);
  return { v1After, v2After, vRelAfter: -e * (v1 - v2) };
}

describe('PH05: Isolated head-on collision in zero-gravity, zero-friction space', () => {
  it('(a) competition inelastic collision e=0.05 matches analytical solution & conserves momentum', () => {
    const res = runHeadOnCollision({ m1: 2.0, m2: 2.0, v1: 4.0, v2: 0.0, e1: 0.05, e2: 0.05 });
    const ana = analytical1D(2.0, 2.0, 4.0, 0.0, 0.05);

    console.log(
      `[PH05-a] e=0.05 (2kg vs 2kg, v=4,0): v1=${res.v1After.toFixed(6)} (ana ${ana.v1After.toFixed(6)}), ` +
        `v2=${res.v2After.toFixed(6)} (ana ${ana.v2After.toFixed(6)}), e_meas=${res.eMeasured?.toFixed(6)}, ` +
        `relP_err=${res.relMomentumErr.toExponential(3)}`,
    );

    expect(res.relMomentumErr).toBeLessThanOrEqual(0.01);
    expect(Math.abs(res.v1After - ana.v1After)).toBeLessThan(0.02);
    expect(Math.abs(res.v2After - ana.v2After)).toBeLessThan(0.02);
    expect(Math.abs((res.eMeasured ?? 0) - 0.05)).toBeLessThan(0.01);
  });

  it('(b) diagnostic elastic collision e=1.0 conserves momentum & kinetic energy (and probes bounce velocity threshold)', () => {
    const res = runHeadOnCollision({ m1: 2.0, m2: 2.0, v1: 4.0, v2: 0.0, e1: 1.0, e2: 1.0 });
    const ana = analytical1D(2.0, 2.0, 4.0, 0.0, 1.0);

    console.log(
      `[PH05-b] e=1.0 (2kg vs 2kg, v=4,0): v1=${res.v1After.toFixed(6)} (ana ${ana.v1After.toFixed(6)}), ` +
        `v2=${res.v2After.toFixed(6)} (ana ${ana.v2After.toFixed(6)}), e_meas=${res.eMeasured?.toFixed(6)}, ` +
        `relP_err=${res.relMomentumErr.toExponential(3)}, keRelErr=${res.keRelErr?.toExponential(3)}`,
    );

    expect(res.relMomentumErr).toBeLessThanOrEqual(0.01);
    expect(Math.abs(res.v1After - ana.v1After)).toBeLessThan(0.02);
    expect(Math.abs(res.v2After - ana.v2After)).toBeLessThan(0.02);
    expect(res.keRelErr!).toBeLessThan(0.01);

    // Probe low-velocity restitution threshold behavior in Rapier
    const speeds = [0.2, 0.5, 0.9, 1.1, 2.0, 4.0];
    const probeLines: string[] = [];
    for (const v of speeds) {
      const r = runHeadOnCollision({
        m1: 2.0,
        m2: 2.0,
        v1: v,
        v2: 0,
        e1: 1.0,
        e2: 1.0,
        initialGap: 0.02,
        steps: Math.max(120, Math.ceil((0.05 / v) / DT) + 40),
      });
      probeLines.push(`v_rel=${v.toFixed(1)}->e_meas=${(r.eMeasured ?? 0).toFixed(4)}`);
    }
    console.log(`[PH05-b threshold probe] ${probeLines.join(', ')}`);
  });

  it('(c) zero initial total momentum (equal mass, opposite velocities) for e=0.05 and e=1.0', () => {
    for (const e of [0.05, 1.0]) {
      const res = runHeadOnCollision({ m1: 2.0, m2: 2.0, v1: 2.5, v2: -2.5, e1: e, e2: e });
      const ana = analytical1D(2.0, 2.0, 2.5, -2.5, e);

      console.log(
        `[PH05-c] p0=0, e=${e}: v1=${res.v1After.toFixed(6)} (ana ${ana.v1After.toFixed(6)}), ` +
          `v2=${res.v2After.toFixed(6)} (ana ${ana.v2After.toFixed(6)}), e_meas=${res.eMeasured?.toFixed(6)}, ` +
          `relP_err=${res.relMomentumErr.toExponential(3)}`,
      );

      expect(res.relMomentumErr).toBeLessThanOrEqual(0.01);
      expect(Math.abs(res.v1After - ana.v1After)).toBeLessThan(0.02);
      expect(Math.abs(res.v2After - ana.v2After)).toBeLessThan(0.02);
    }
  });

  it('(d) stationary fixture maintains absolute momentum error <= 1e-8 kg*m/s', () => {
    const separated = runHeadOnCollision({
      m1: 2.0,
      m2: 3.0,
      v1: 0,
      v2: 0,
      e1: 0.05,
      e2: 0.05,
      initialGap: 0.1,
    });
    const touching = runHeadOnCollision({
      m1: 2.0,
      m2: 3.0,
      v1: 0,
      v2: 0,
      e1: 0.05,
      e2: 0.05,
      initialGap: 0.0,
    });

    console.log(
      `[PH05-d] stationary: separated absP_err=${separated.absMomentumErr.toExponential(3)}, ` +
        `touching absP_err=${touching.absMomentumErr.toExponential(3)} kg*m/s`,
    );

    expect(separated.absMomentumErr).toBeLessThanOrEqual(1e-8);
    expect(touching.absMomentumErr).toBeLessThanOrEqual(1e-8);
  });

  it('(e) unequal mass 3:1 collision for e=0.05 and e=1.0', () => {
    for (const e of [0.05, 1.0]) {
      const res = runHeadOnCollision({ m1: 3.0, m2: 1.0, v1: 4.0, v2: 0.0, e1: e, e2: e });
      const ana = analytical1D(3.0, 1.0, 4.0, 0.0, e);

      console.log(
        `[PH05-e] 3:1 mass, e=${e}: v1=${res.v1After.toFixed(6)} (ana ${ana.v1After.toFixed(6)}), ` +
          `v2=${res.v2After.toFixed(6)} (ana ${ana.v2After.toFixed(6)}), e_meas=${res.eMeasured?.toFixed(6)}, ` +
          `relP_err=${res.relMomentumErr.toExponential(3)}, keRelErr=${res.keRelErr?.toExponential(3)}`,
      );

      expect(res.relMomentumErr).toBeLessThanOrEqual(0.01);
      expect(Math.abs(res.v1After - ana.v1After)).toBeLessThan(0.02);
      expect(Math.abs(res.v2After - ana.v2After)).toBeLessThan(0.02);
      if (e === 1.0) {
        expect(res.keRelErr!).toBeLessThan(0.01);
      }
    }
  });

  it('(f) empirical probe of Rapier restitutionCombineRule and mixed-rule precedence', () => {
    const e1 = 0.2;
    const e2 = 0.8;

    const rules: Array<{
      label: string;
      r1: RAPIER.CoefficientCombineRule;
      r2: RAPIER.CoefficientCombineRule;
      expected: number;
    }> = [
      { label: 'Average/Average', r1: RAPIER.CoefficientCombineRule.Average, r2: RAPIER.CoefficientCombineRule.Average, expected: 0.5 },
      { label: 'Min/Min', r1: RAPIER.CoefficientCombineRule.Min, r2: RAPIER.CoefficientCombineRule.Min, expected: 0.2 },
      { label: 'Multiply/Multiply', r1: RAPIER.CoefficientCombineRule.Multiply, r2: RAPIER.CoefficientCombineRule.Multiply, expected: 0.16 },
      { label: 'Max/Max', r1: RAPIER.CoefficientCombineRule.Max, r2: RAPIER.CoefficientCombineRule.Max, expected: 0.8 },
      // Rapier combine rule precedence: Average(0) < Min(1) < Multiply(2) < Max(3) -> max(r1, r2) wins
      { label: 'Average/Min (expect Min=0.2)', r1: RAPIER.CoefficientCombineRule.Average, r2: RAPIER.CoefficientCombineRule.Min, expected: 0.2 },
      { label: 'Min/Multiply (expect Multiply=0.16)', r1: RAPIER.CoefficientCombineRule.Min, r2: RAPIER.CoefficientCombineRule.Multiply, expected: 0.16 },
      { label: 'Multiply/Max (expect Max=0.8)', r1: RAPIER.CoefficientCombineRule.Multiply, r2: RAPIER.CoefficientCombineRule.Max, expected: 0.8 },
      { label: 'Average/Max (expect Max=0.8)', r1: RAPIER.CoefficientCombineRule.Average, r2: RAPIER.CoefficientCombineRule.Max, expected: 0.8 },
    ];

    const summary: string[] = [];
    for (const tc of rules) {
      const res = runHeadOnCollision({
        m1: 2.0,
        m2: 2.0,
        v1: 5.0,
        v2: 0.0,
        e1,
        e2,
        combineRule1: tc.r1,
        combineRule2: tc.r2,
      });
      summary.push(`${tc.label}: e_meas=${(res.eMeasured ?? 0).toFixed(4)} (exp ${tc.expected.toFixed(2)})`);
      expect(Math.abs((res.eMeasured ?? 0) - tc.expected)).toBeLessThan(0.02);
    }
    console.log(`[PH05-f restitutionCombineRule]\n  ${summary.join('\n  ')}`);
  });
});

describe('PH05: RapierPhysicsAdapter-backed isolated collision & resting contact manifold (PR7-01, RL-064)', () => {
  it('emits collision events and maintains an active resting contact manifold at settle', () => {
    const adapter = new RapierPhysicsAdapter();
    try {
      adapter.createBody({ id: 'ground', type: 'fixed', translation: [0, -0.5, 0] });
      adapter.createCollider({
        id: 'ground_col',
        bodyId: 'ground',
        shape: { kind: 'box', halfExtents: [5, 0.5, 5] },
        frictionMu: 0.85,
        restitution: 0.05,
        activeEvents: 'all',
      });

      adapter.createBody({
        id: 'box',
        type: 'dynamic',
        translation: [0, 0.6, 0],
        canSleep: false,
        explicitMassProperties: {
          mass: 2.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [0.02, 0.02, 0.02],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'box_col',
        bodyId: 'box',
        shape: { kind: 'box', halfExtents: [0.15, 0.15, 0.15] },
        frictionMu: 0.95,
        restitution: 0.05,
        density: 0,
        activeEvents: 'all',
      });

      let eventCount = 0;
      for (let i = 0; i < 240; i++) {
        adapter.stepSubstep();
        eventCount += adapter.drainContactEvents().length;
      }

      const st = adapter.getBodyState('box');
      expect(eventCount).toBeGreaterThan(0);
      expect(st.translation[1]).toBeGreaterThan(0.13);
      expect(st.translation[1]).toBeLessThan(0.17);
      expect(Math.abs(st.linvel[1])).toBeLessThan(0.02);

      // RL-064: verify resting contact manifold is actively present with >= 1 contact point
      let manifoldCount = 0;
      let totalContactPoints = 0;
      const world = adapter.getRapierWorld();
      const boxCol = adapter.getRapierCollider('box_col');
      const groundCol = adapter.getRapierCollider('ground_col');
      world.contactPair(boxCol, groundCol, (manifold) => {
        manifoldCount += 1;
        totalContactPoints += manifold.numContacts();
      });
      expect(manifoldCount).toBeGreaterThan(0);
      expect(totalContactPoints).toBeGreaterThan(0);
    } finally {
      adapter.dispose();
    }
  });
});
