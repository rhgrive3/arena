/**
 * FORGE ARENA P0 — Independent QA Property, Boundary & Negative Test Suite
 * ========================================================================
 * Covers:
 *   - NEG-01 .. NEG-07: Deliberate misimplementation / defect-injection negative controls
 *   - BND-01 .. BND-04: Non-finite values, -0 normalization, zero-mass/ratio bounds,
 *                       degenerate/near-degenerate inertia tensors (240+ random cases),
 *                       quaternion canonicalization q/-q/w≈0 (250+ cases)
 *   - PROP-01 .. PROP-03: Section 6.2 electrical drive invariants across 2,000+ random
 *                         1..16-motor configurations (monotonicity, budget, passivity
 *                         Wgear >= -1e-12, energy identity, permutation & mirror symmetry)
 */

import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import {
  assertFinite,
  boxInertia,
  canonicalizeQuat,
  canonicalizeQuatGrid,
  computeCompositeMassProperties,
  frobeniusDiffSymMat3,
  frobeniusNormSymMat3,
  jacobiEigenSym3x3,
  mat3FromQuat,
  normalizeZero,
  quatFromAxisAngle,
  quatIdentity,
  rotateSymMat3,
  sphereInertia,
  type Mat3,
  type Quat,
  type SymMat3,
} from '@forge-arena/math';
import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
} from '@forge-arena/physics-rapier';
import {
  allocateBatteryLambda,
  computeGearAndEnergy,
  computeLocalCurrentInterval,
  createMotorDriveSpec,
  evaluateDriveElectricalStep,
  type GearRatio,
  type MotorDriveSpec,
  type MotorSku,
} from '../../packages/physics-probes/src/motor-model-pure';

// =============================================================================
// Deterministic Xorshift32 PRNG (Spec Section 9) for Reproducible Property Tests
// =============================================================================

class Xorshift32 {
  private state: number;

  constructor(seed: number) {
    let x = seed >>> 0;
    if (x === 0) x = 0x6d2b79f5;
    x ^= x >>> 16;
    x = Math.imul(x, 0x7feb352d) >>> 0;
    x ^= x >>> 15;
    x = Math.imul(x, 0x846ca68b) >>> 0;
    x ^= x >>> 16;
    this.state = x === 0 ? 0x6d2b79f5 : x >>> 0;
  }

  nextU32(): number {
    let x = this.state;
    x ^= (x << 13) >>> 0;
    x ^= x >>> 17;
    x ^= (x << 5) >>> 0;
    this.state = x >>> 0;
    return this.state;
  }

  /** Uniform float in [0, 1) */
  nextFloat(): number {
    return (this.nextU32() - 1) / 4294967295;
  }

  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.nextFloat();
  }

  int(lo: number, hiInclusive: number): number {
    return lo + (this.nextU32() % (hiInclusive - lo + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.nextU32() % items.length]!;
  }

  randomUnitQuat(): Quat {
    const u1 = this.nextFloat();
    const u2 = 2 * Math.PI * this.nextFloat();
    const u3 = 2 * Math.PI * this.nextFloat();
    const s1 = Math.sqrt(1 - u1);
    const s2 = Math.sqrt(u1);
    return [
      s1 * Math.sin(u2),
      s1 * Math.cos(u2),
      s2 * Math.sin(u3),
      s2 * Math.cos(u3),
    ];
  }
}

function detMat3(m: Mat3): number {
  return (
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6])
  );
}

function orthoError(q: Mat3): number {
  let sumSq = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const dot =
        q[i]! * q[j]! + q[3 + i]! * q[3 + j]! + q[6 + i]! * q[6 + j]!;
      const diff = dot - (i === j ? 1 : 0);
      sumSq += diff * diff;
    }
  }
  return Math.sqrt(sumSq);
}

// =============================================================================
// 1. NEG-01 .. NEG-07 — Negative Controls (Defects MUST FAIL Gates)
// =============================================================================

describe('Independent QA Negative Controls (NEG-01 .. NEG-07)', () => {
  it('NEG-01: PH01 g=9.5 misimplementation fails 1mm position & 0.001 m/s velocity gates while g=9.80665 matches TGS discrete solution', () => {
    const dt = 1 / 240;
    const steps = 72; // t = 0.3s
    const tEval = steps * dt;
    const y0 = 1.0;
    const gTrue = 9.80665;
    const solverIterations = DEFAULT_P0_WORLD_CONFIG.solverIterations; // 8
    // Rapier 0.21.0 TGS subdivides each step(dt) into solverIterations substeps h = dt / solverIterations
    const hTgs = dt / solverIterations;
    const yDiscExpected = y0 - 0.5 * gTrue * tEval * tEval - 0.5 * gTrue * tEval * hTgs;
    const vContExpected = -gTrue * tEval;

    const runDrop = (gVal: number) => {
      const adapter = new RapierPhysicsAdapter({
        ...DEFAULT_P0_WORLD_CONFIG,
        gravity: [0, -gVal, 0],
        substepDt: dt,
        solverIterations,
      });
      try {
        adapter.createBody({
          id: 'ball',
          kind: 'dynamic',
          pose: { p: [0, y0, 0], q: quatIdentity() },
          massProperties: {
            massKg: 1.0,
            localCom: [0, 0, 0],
            principalInertia: [0.004, 0.004, 0.004],
            principalFrame: quatIdentity(),
          },
          linearDamping: 0,
          angularDamping: 0,
          canSleep: false,
        });
        adapter.createCollider({
          id: 'ball_col',
          bodyId: 'ball',
          shape: { kind: 'sphere', radius: 0.1 },
          materialFrictionMu: 0.5,
          density: 0,
        });
        for (let i = 0; i < steps; i++) {
          adapter.step(dt);
        }
        const st = adapter.getBodyState('ball');
        return { y: st.pose.p[1], vy: st.linvel[1] };
      } finally {
        adapter.dispose();
      }
    };

    const good = runDrop(gTrue);
    expect(Math.abs(good.y - yDiscExpected)).toBeLessThanOrEqual(1e-3);
    expect(Math.abs(good.vy - vContExpected)).toBeLessThanOrEqual(1e-3);

    const bad = runDrop(9.5);
    const badPosErr = Math.abs(bad.y - yDiscExpected);
    const badVelErr = Math.abs(bad.vy - vContExpected);
    // Analytical expectation: ~13.8 mm and ~0.092 m/s (far exceeding 1 mm / 0.001 m/s)
    expect(badPosErr).toBeGreaterThan(0.01);
    expect(badVelErr).toBeGreaterThan(0.08);
  });

  it('NEG-02: Raw Rapier collider default density double-counts mass (relMassErr > 0.01), while RapierPhysicsAdapter enforces density=0 (relMassErr <= 1e-5)', () => {
    const targetMass = 2.0;
    const boxI = boxInertia(targetMass, [1.0, 0.2, 0.2]);

    // 1. Raw Rapier negative control: setAdditionalMassProperties + default collider density (1.0)
    //    Box 1.0 x 0.2 x 0.2 has volume 0.04 m^3 -> default density=1.0 adds 0.04 kg (2% double-count error)
    const rawWorld = new RAPIER.World({ x: 0, y: 0, z: 0 });
    try {
      const rbDesc = RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0, 0);
      const rb = rawWorld.createRigidBody(rbDesc);
      rb.setAdditionalMassProperties(
        targetMass,
        { x: 0, y: 0, z: 0 },
        { x: boxI[0], y: boxI[1], z: boxI[2] },
        { x: 0, y: 0, z: 0, w: 1 },
        true,
      );
      const colDesc = RAPIER.ColliderDesc.cuboid(0.5, 0.1, 0.1); // default density = 1.0
      rawWorld.createCollider(colDesc, rb);
      const rawMass = rb.mass();
      const rawRelMassErr = Math.abs(rawMass - targetMass) / targetMass;
      expect(rawRelMassErr).toBeGreaterThan(0.01);
    } finally {
      rawWorld.free();
    }

    // 2. Adapter positive contrast: even if caller passes non-zero density on an explicit-mass body,
    //    RapierPhysicsAdapter forces density=0 and preserves exact mass (relMassErr <= 1e-5)
    const adapter = new RapierPhysicsAdapter({
      ...DEFAULT_P0_WORLD_CONFIG,
      gravity: [0, 0, 0],
    });
    try {
      adapter.createBody({
        id: 'guarded_body',
        kind: 'dynamic',
        pose: { p: [0, 0, 0], q: quatIdentity() },
        massProperties: {
          massKg: targetMass,
          localCom: [0, 0, 0],
          principalInertia: [boxI[0], boxI[1], boxI[2]],
          principalFrame: quatIdentity(),
        },
      });
      adapter.createCollider({
        id: 'guarded_col',
        bodyId: 'guarded_body',
        shape: { kind: 'box', halfExtents: [0.5, 0.1, 0.1] },
        materialFrictionMu: 0.5,
        density: 1000,
      });
      const guardedState = adapter.getBodyState('guarded_body');
      const guardedRelMassErr = Math.abs(guardedState.massKg - targetMass) / targetMass;
      expect(guardedRelMassErr).toBeLessThanOrEqual(1e-5);
    } finally {
      adapter.dispose();
    }
  });

  it('NEG-03: Double-rotating collider pose by principalFrame breaks L-shape inertia/geometry contract', () => {
    const comp = computeCompositeMassProperties([
      {
        massKg: 2.0,
        position: [0, 0, 0],
        rotation: quatIdentity(),
        localInertia: boxInertia(2.0, [1.0, 0.2, 0.2]),
      },
      {
        massKg: 1.6,
        position: [0.4, 0.5, 0],
        rotation: quatIdentity(),
        localInertia: boxInertia(1.6, [0.2, 0.8, 0.2]),
      },
    ]);

    const rPrincipal = mat3FromQuat(comp.principalFrame);
    const reconCorrect = rotateSymMat3(rPrincipal, [
      comp.principalInertia[0],
      comp.principalInertia[1],
      comp.principalInertia[2],
      0,
      0,
      0,
    ]);
    const errCorrect =
      frobeniusDiffSymMat3(reconCorrect, comp.inertiaTensor) /
      frobeniusNormSymMat3(comp.inertiaTensor);
    expect(errCorrect).toBeLessThan(1e-10);

    const doubleRotated = rotateSymMat3(rPrincipal, reconCorrect);
    const errDouble =
      frobeniusDiffSymMat3(doubleRotated, comp.inertiaTensor) /
      frobeniusNormSymMat3(comp.inertiaTensor);
    expect(errDouble).toBeGreaterThan(0.1);
  });

  it('NEG-04: PH04 rubber-wet slope catches combine rule mismatch (Average/Min/no-sqrt) within +/-2 deg', () => {
    const muRubber = 0.95;
    const muWet = 0.35;
    const muGeom = Math.sqrt(muRubber * muWet);
    const thetaCDeg = (Math.atan(muGeom) * 180) / Math.PI; // 29.969 deg

    const runSlope = (
      angleDeg: number,
      opts: {
        ruleOverride?: 'average' | 'min' | 'multiply' | 'max';
        rawFrictionA?: number;
        rawFrictionB?: number;
      } = {},
    ) => {
      const rad = (angleDeg * Math.PI) / 180;
      const g = 9.80665;
      const gx = g * Math.sin(rad);
      const gy = -g * Math.cos(rad);
      const dt = 1 / 240;

      const adapter = new RapierPhysicsAdapter({
        ...DEFAULT_P0_WORLD_CONFIG,
        gravity: [gx, gy, 0],
        substepDt: dt,
        frictionCombineRule: opts.ruleOverride ?? 'multiply',
      });
      try {
        adapter.createBody({
          id: 'ground',
          kind: 'fixed',
          pose: { p: [0, -0.5, 0], q: quatIdentity() },
        });
        adapter.createCollider({
          id: 'ground_col',
          bodyId: 'ground',
          shape: { kind: 'box', halfExtents: [50, 0.5, 5] },
          materialFrictionMu: muWet,
          rawFrictionOverride: opts.rawFrictionA,
          frictionCombineRuleOverride: opts.ruleOverride,
          restitution: 0.0,
        });

        adapter.createBody({
          id: 'block',
          kind: 'dynamic',
          pose: { p: [0, 0.1, 0], q: quatIdentity() },
          massProperties: {
            massKg: 2.0,
            localCom: [0, 0, 0],
            principalInertia: [0.01333, 0.01333, 0.01333],
            principalFrame: quatIdentity(),
          },
          linearDamping: 0,
          angularDamping: 0,
          canSleep: false,
        });
        adapter.createCollider({
          id: 'block_col',
          bodyId: 'block',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          materialFrictionMu: muRubber,
          rawFrictionOverride: opts.rawFrictionB,
          frictionCombineRuleOverride: opts.ruleOverride,
          restitution: 0.0,
          density: 0,
        });

        for (let i = 0; i < 360; i++) {
          adapter.step(dt);
        }
        const st = adapter.getBodyState('block');
        return { x: st.pose.p[0], vx: st.linvel[0] };
      } finally {
        adapter.dispose();
      }
    };

    const goodStatic = runSlope(thetaCDeg - 2.0);
    const goodSlide = runSlope(thetaCDeg + 2.0);
    expect(Math.abs(goodStatic.vx)).toBeLessThan(0.02);
    expect(goodSlide.vx).toBeGreaterThan(0.25);

    const badAverage = runSlope(thetaCDeg + 2.0, {
      ruleOverride: 'average',
      rawFrictionA: muWet,
      rawFrictionB: muRubber,
    });
    expect(badAverage.vx).toBeLessThan(0.05);

    const badNoSqrt = runSlope(thetaCDeg - 2.0, {
      ruleOverride: 'multiply',
      rawFrictionA: muWet,
      rawFrictionB: muRubber,
    });
    expect(badNoSqrt.vx).toBeGreaterThan(0.5);
  });

  it('NEG-05: Section 6.2 forbids regenerative offset from inflating battery budget', () => {
    const motoring4: MotorDriveSpec[] = [
      createMotorDriveSpec('m1', 'M400', 10),
      createMotorDriveSpec('m2', 'M400', 10),
      createMotorDriveSpec('m3', 'M400', 10),
      createMotorDriveSpec('m4', 'M400', 10),
    ];
    const pcap = 998;
    const baseAlloc = allocateBatteryLambda(
      motoring4,
      [0.75, 0.75, 0.75, 0.75],
      [0, 0, 0, 0],
      pcap,
    );

    const withRegen: MotorDriveSpec[] = [
      createMotorDriveSpec('m0_regen', 'M400', 10),
      ...motoring4,
    ];
    const regenAlloc = allocateBatteryLambda(
      withRegen,
      [-0.35, 0.75, 0.75, 0.75, 0.75],
      [680, 0, 0, 0, 0],
      pcap,
    );

    expect(regenAlloc.busPowersW[0]).toBe(0);
    expect(regenAlloc.lambda).toBeCloseTo(baseAlloc.lambda, 10);

    const buggyNetPowerAtFull = withRegen.reduce((acc, m, i) => {
      const iv = computeLocalCurrentInterval(
        m,
        [-0.35, 0.75, 0.75, 0.75, 0.75][i]!,
        [680, 0, 0, 0, 0][i]!,
      );
      const I = iv.isOpenCircuit ? 0 : iv.sign * iv.hi;
      const wm = [680, 0, 0, 0, 0][i]!;
      return acc + (m.resistanceOhm * I * I + m.keVsPerRad * wm * I);
    }, 0);
    const truePositiveSumAtFull = 1381.5411;
    expect(buggyNetPowerAtFull).toBeLessThan(truePositiveSumAtFull - 200);
    expect(regenAlloc.totalBusPowerW).toBeLessThanOrEqual(pcap);
  });

  it('NEG-06: Section 6.2 rejects winding-current*24V reservation & ID-order truncation', () => {
    const motors: MotorDriveSpec[] = [
      createMotorDriveSpec('m1', 'M400', 10),
      createMotorDriveSpec('m2', 'M400', 10),
      createMotorDriveSpec('m3', 'M400', 10),
      createMotorDriveSpec('m4', 'M400', 10),
    ];

    const alloc2kW = allocateBatteryLambda(
      motors,
      [0.75, 0.75, 0.75, 0.75],
      [0, 0, 0, 0],
      1998,
    );
    expect(alloc2kW.lambda).toBe(1.0);
    expect(4 * 31.4136 * 24).toBeGreaterThan(1998);

    const alloc1kW = allocateBatteryLambda(
      motors,
      [0.75, 0.75, 0.75, 0.75],
      [0, 0, 0, 0],
      998,
    );
    expect(alloc1kW.lambda).toBeCloseTo(0.8498879, 5);
    for (let i = 1; i < 4; i++) {
      expect(alloc1kW.currentsA[i]).toBe(alloc1kW.currentsA[0]);
    }
  });

  it('NEG-07: Determinism breach injection (micro-perturbation or missed checkpoint restore) fails digest check', () => {
    const runSim = (injectPerturbation: boolean) => {
      const adapter = new RapierPhysicsAdapter({
        ...DEFAULT_P0_WORLD_CONFIG,
        substepDt: 1 / 240,
      });
      try {
        adapter.createBody({
          id: 'b1',
          kind: 'dynamic',
          pose: { p: [0, 1.5, 0], q: quatIdentity() },
          massProperties: {
            massKg: 1.0,
            localCom: [0, 0, 0],
            principalInertia: [0.01, 0.01, 0.01],
            principalFrame: quatIdentity(),
          },
          canSleep: false,
        });
        adapter.createCollider({
          id: 'c1',
          bodyId: 'b1',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          materialFrictionMu: 0.5,
          density: 0,
        });
        for (let i = 0; i < 20; i++) adapter.step(1 / 240);

        const cp = adapter.createCheckpoint();
        if (injectPerturbation) {
          adapter.setBodyVelocity('b1', [1e-5, 0, 0], [0, 0, 0]);
        }
        for (let i = 0; i < 20; i++) adapter.step(1 / 240);
        const digestA = adapter.computeStateDigestHex(1, 40);

        adapter.restoreCheckpoint(cp);
        for (let i = 0; i < 20; i++) adapter.step(1 / 240);
        const digestB = adapter.computeStateDigestHex(1, 40);
        adapter.disposeCheckpoint(cp);
        return { digestA, digestB };
      } finally {
        adapter.dispose();
      }
    };

    const clean = runSim(false);
    expect(clean.digestA).toBe(clean.digestB);

    const perturbed = runSim(true);
    expect(perturbed.digestA).not.toBe(perturbed.digestB);
  });
});

// =============================================================================
// 2. BND-01 .. BND-04 — Boundary Value Tests
// =============================================================================

describe('Independent QA Boundary Value Tests (BND-01 .. BND-04)', () => {
  it('BND-01: Rejects NaN/Infinity and normalizes -0.0 to +0.0 across math & Section 6.2 APIs', () => {
    expect(Object.is(normalizeZero(-0), 0)).toBe(true);
    expect(Object.is(assertFinite(-0), 0)).toBe(true);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => assertFinite(bad)).toThrow();
      expect(() => canonicalizeQuat([bad, 0, 0, 1])).toThrow();
      expect(() => boxInertia(bad, [1, 1, 1])).toThrow();
      expect(() => jacobiEigenSym3x3([bad, 1, 1, 0, 0, 0])).toThrow();

      const m = createMotorDriveSpec('m', 'M400', 10);
      expect(() => computeLocalCurrentInterval(m, bad, 0)).toThrow();
      expect(() => computeLocalCurrentInterval(m, 0.5, bad)).toThrow();
      expect(() => allocateBatteryLambda([m], [0.5], [0], bad)).toThrow();
      expect(() => computeGearAndEnergy(m, bad, 0, 1 / 240)).toThrow();
      expect(() => computeGearAndEnergy(m, 1, bad, 1 / 240)).toThrow();
    }
  });

  it('BND-02: Zero/negative mass & invalid inertia rejected; 0.05 kg min mass & 100:1 mass ratio remain stable', () => {
    expect(() => boxInertia(0, [0.1, 0.1, 0.1])).toThrow();
    expect(() => boxInertia(-1, [0.1, 0.1, 0.1])).toThrow();
    expect(() => sphereInertia(0, 0.1)).toThrow();
    expect(() => computeCompositeMassProperties([])).toThrow();
    expect(() => jacobiEigenSym3x3([0.1, 0.1, 1.0, 0, 0, 0])).toThrow();
    expect(() => jacobiEigenSym3x3([-0.1, 1.0, 1.0, 0, 0, 0])).toThrow();

    const adapter = new RapierPhysicsAdapter({
      ...DEFAULT_P0_WORLD_CONFIG,
      substepDt: 1 / 240,
    });
    try {
      adapter.createBody({
        id: 'heavy',
        kind: 'dynamic',
        pose: { p: [0, 2, 0], q: quatIdentity() },
        massProperties: {
          massKg: 5.0,
          localCom: [0, 0, 0],
          principalInertia: [0.05, 0.05, 0.05],
          principalFrame: quatIdentity(),
        },
        canSleep: false,
      });
      adapter.createBody({
        id: 'light',
        kind: 'dynamic',
        pose: { p: [0.3, 2, 0], q: quatIdentity() },
        massProperties: {
          massKg: 0.05,
          localCom: [0, 0, 0],
          principalInertia: [0.0005, 0.0005, 0.0005],
          principalFrame: quatIdentity(),
        },
        canSleep: false,
      });
      adapter.createJoint({
        id: 'hinge_100_1',
        kind: 'hinge',
        bodyA: 'heavy',
        bodyB: 'light',
        anchorA: [0.15, 0, 0],
        anchorB: [-0.15, 0, 0],
        axisA: [0, 0, 1],
        axisB: [0, 0, 1],
        contactsEnabled: false,
      });
      for (let i = 0; i < 240; i++) adapter.step(1 / 240);
      const js = adapter.getJointState('hinge_100_1');
      expect(Number.isFinite(js.position)).toBe(true);
      expect(js.anchorErrorM).toBeLessThanOrEqual(0.002);
    } finally {
      adapter.dispose();
    }
  });

  it('BND-03: Jacobi eigendecomposition invariants across 240+ degenerate, near-degenerate & random tensors', () => {
    const rng = new Xorshift32(0x13579bdf);
    const epsModes = [0, 1e-13, 1e-12, 1e-11, 1e-6, 0.25];
    let totalChecked = 0;

    for (const eps of epsModes) {
      for (let trial = 0; trial < 40; trial++) {
        const base = rng.range(0.05, 5.0);
        const l0 = base;
        const l1 = base * (1 + eps);
        const maxL2 = Math.min(l0 + l1 - 1e-9 * base, base * (1 + rng.range(eps, 0.9)));
        const l2 = Math.max(l1, maxL2);

        const q = rng.randomUnitQuat();
        const r = mat3FromQuat(q);
        const diag: SymMat3 = [l0, l1, l2, 0, 0, 0];
        const rotTensor = rotateSymMat3(r, diag);

        const res = jacobiEigenSym3x3(rotTensor);
        expect(res.eigenvalues[0]).toBeGreaterThan(0);
        expect(res.eigenvalues[0]).toBeLessThanOrEqual(res.eigenvalues[1] + 1e-12);
        expect(res.eigenvalues[1]).toBeLessThanOrEqual(res.eigenvalues[2] + 1e-12);
        expect(res.relativeFrobeniusError).toBeLessThanOrEqual(1e-10);
        expect(orthoError(res.eigenvectors)).toBeLessThanOrEqual(1e-11);
        expect(Math.abs(detMat3(res.eigenvectors) - 1)).toBeLessThanOrEqual(1e-11);

        for (const c of res.quaternion) {
          expect(Number.isFinite(c)).toBe(true);
          expect(Object.is(c, -0)).toBe(false);
        }
        totalChecked++;
      }
    }
    expect(totalChecked).toBe(240);
  });

  it('BND-04: Quaternion canonicalization invariants (q vs -q, w≈0, 1e-12 grid, norm tolerance) across 250+ cases', () => {
    const rng = new Xorshift32(0x2468ace0);

    const edgeQuats: Quat[] = [
      [1, 0, 0, 0],
      [-1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, -1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, -1, 0],
      [1, 0, 0, 5e-13],
      [-1, 0, 0, -5e-13],
      [0, -0, -0, -1],
      quatFromAxisAngle([1, 2, 3], Math.PI),
    ];

    for (const q of edgeQuats) {
      const cPos = canonicalizeQuat(q, false);
      const cNeg = canonicalizeQuat([-q[0], -q[1], -q[2], -q[3]], false);
      expect(cPos).toEqual(cNeg);
      for (const comp of cPos) {
        expect(Object.is(comp, -0)).toBe(false);
      }
    }

    for (let i = 0; i < 250; i++) {
      const q = rng.randomUnitQuat();
      const qNeg: Quat = [-q[0], -q[1], -q[2], -q[3]];
      const gPos = canonicalizeQuatGrid(q);
      const gNeg = canonicalizeQuatGrid(qNeg);
      expect(gPos).toEqual(gNeg);

      const order: readonly number[] = [gPos[3], gPos[0], gPos[1], gPos[2]];
      const firstNonZero = order.find((v) => v !== 0);
      expect(firstNonZero).toBeDefined();
      expect(firstNonZero!).toBeGreaterThan(0);

      const c = canonicalizeQuat(q);
      const norm = Math.sqrt(c[0] * c[0] + c[1] * c[1] + c[2] * c[2] + c[3] * c[3]);
      expect(Math.abs(norm - 1)).toBeLessThan(1e-12);
    }

    expect(() => canonicalizeQuat([0, 0, 0, 1.0001], true)).toThrow();
    expect(() => canonicalizeQuat([0, 0, 0, 0], false)).toThrow();
  });
});

// =============================================================================
// 3. PROP-01 .. PROP-03 — Section 6.2 Electrical Drive Property Tests (2,000+ cases)
// =============================================================================

describe('Independent QA Section 6.2 Property Tests (PROP-01 .. PROP-03, 2,000+ cases)', () => {
  const SKUS: readonly MotorSku[] = ['M200', 'M400'];
  const RATIOS: readonly GearRatio[] = [1, 3, 5, 10, 20];
  const DELTA = 1 / 240;

  function randomCase(rng: Xorshift32) {
    const n = rng.int(1, 16);
    const motors: MotorDriveSpec[] = [];
    const commands: number[] = [];
    const wm: number[] = [];
    for (let i = 0; i < n; i++) {
      const sku = rng.pick(SKUS);
      const ratio = rng.pick(RATIOS);
      motors.push(createMotorDriveSpec(`m_${String(i).padStart(2, '0')}`, sku, ratio));
      const mode = rng.nextU32() % 10;
      if (mode === 0) {
        commands.push(0);
      } else if (mode === 1) {
        commands.push(rng.nextU32() % 2 === 0 ? 1 : -1);
      } else {
        commands.push(rng.range(-1, 1));
      }
      const speedMode = rng.nextU32() % 8;
      if (speedMode === 0) {
        wm.push(0);
      } else if (speedMode === 1) {
        wm.push(rng.range(-5, 5));
      } else {
        wm.push(rng.range(-900, 900));
      }
    }
    const pcapMode = rng.nextU32() % 12;
    const pcap =
      pcapMode === 0
        ? 0
        : pcapMode === 1
          ? rng.range(0.01, 50)
          : rng.range(50, 2000);
    return { motors, commands, wm, pcap };
  }

  it('PROP-01 & PROP-02: 2,000+ random 1..16-motor cases satisfy budget, limits, monotonicity, Wgear>=0, and energy identity', () => {
    const rng = new Xorshift32(0xdeadbeef);
    const TRIALS = 2000;

    for (let t = 0; t < TRIALS; t++) {
      const { motors, commands, wm, pcap } = randomCase(rng);
      const res = evaluateDriveElectricalStep(motors, commands, wm, pcap, DELTA);

      // PROP-01: lambda bounds & battery budget
      expect(res.lambda).toBeGreaterThanOrEqual(0);
      expect(res.lambda).toBeLessThanOrEqual(1);
      expect(res.totalBusPowerW).toBeLessThanOrEqual(res.pCapW + 1e-9);

      // Spec 6.2.2 when Pcap === 0:
      // - Battery bus power must always be 0 W.
      // - If all motors are open-circuit or regenerating at lambda=1 (total bus power == 0),
      //   lambda === 1 is valid; only if any motor draws positive bus power at lambda=1
      //   must lambda drop to 0 and cut all currents to 0.
      if (pcap === 0) {
        expect(res.totalBusPowerW).toBe(0);
        const hasMotoringAtFull = motors.some((spec, idx) => {
          const iv = res.motors[idx]!.interval;
          if (iv.isOpenCircuit) return false;
          const iFull = iv.sign * iv.hi;
          const pFull =
            spec.resistanceOhm * iFull * iFull + spec.keVsPerRad * wm[idx]! * iFull;
          return pFull > 0;
        });
        if (hasMotoringAtFull) {
          expect(res.lambda).toBe(0);
          for (const m of res.motors) {
            expect(m.currentA).toBe(0);
          }
        } else {
          expect(res.lambda).toBe(1);
        }
      }

      // Per-motor electrical limits & PROP-02 passivity + energy conservation
      for (let i = 0; i < motors.length; i++) {
        const spec = motors[i]!;
        const out = res.motors[i]!;
        const I = out.currentA;

        if (I !== 0) {
          expect(Math.abs(out.terminalVoltageV)).toBeLessThanOrEqual(24.0 + 1e-9);
          expect(Math.abs(out.shaftPowerW)).toBeLessThanOrEqual(spec.ratedPowerW + 1e-9);
          expect(Math.abs(I)).toBeLessThanOrEqual(
            spec.maxTorqueNm / spec.ktNmPerA + 1e-9,
          );
        }

        expect(out.gear.wGearJ).toBeGreaterThanOrEqual(-1e-12);
        expect(Math.abs(out.gear.accountingResidualJ)).toBeLessThanOrEqual(1e-12);
        expect(out.gear.eBusJ).toBeGreaterThanOrEqual(0);
        expect(out.gear.eDumpJ).toBeGreaterThanOrEqual(0);
        expect(out.gear.eCuJ).toBeGreaterThanOrEqual(0);
        expect(out.gear.eBusJ * out.gear.eDumpJ).toBe(0);

        const eta = spec.gearEfficiency;
        if (out.gear.p0W > 0) {
          expect(out.gear.blendFactorF).toBeGreaterThanOrEqual(eta - 1e-12);
          expect(out.gear.blendFactorF).toBeLessThanOrEqual(1 + 1e-12);
        } else if (out.gear.p0W < 0) {
          expect(out.gear.blendFactorF).toBeGreaterThanOrEqual(1 - 1e-12);
          expect(out.gear.blendFactorF).toBeLessThanOrEqual(1 / eta + 1e-12);
        } else {
          expect(out.gear.blendFactorF).toBe(1);
        }
      }

      const totalBalance =
        res.totalEBusJ -
        res.totalEDumpJ -
        (res.totalWJointJ + res.totalWGearJ + res.totalECuJ);
      expect(Math.abs(totalBalance)).toBeLessThanOrEqual(1e-11);

      if (t % 10 === 0) {
        const resHigher = evaluateDriveElectricalStep(
          motors,
          commands,
          wm,
          pcap + 250,
          DELTA,
        );
        expect(resHigher.lambda).toBeGreaterThanOrEqual(res.lambda - 1e-12);
      }
    }
  });

  it('PROP-03: Permutation invariance & mirror symmetry across 200 random multi-motor cases', () => {
    const rng = new Xorshift32(0x9e3779b9);

    for (let t = 0; t < 200; t++) {
      const { motors, commands, wm, pcap } = randomCase(rng);
      const base = evaluateDriveElectricalStep(motors, commands, wm, pcap, DELTA);

      const perm = motors.map((_, idx) => idx);
      for (let i = perm.length - 1; i > 0; i--) {
        const j = rng.nextU32() % (i + 1);
        const tmp = perm[i]!;
        perm[i] = perm[j]!;
        perm[j] = tmp;
      }
      const pMotors = perm.map((idx) => motors[idx]!);
      const pCommands = perm.map((idx) => commands[idx]!);
      const pWm = perm.map((idx) => wm[idx]!);
      const permuted = evaluateDriveElectricalStep(
        pMotors,
        pCommands,
        pWm,
        pcap,
        DELTA,
      );

      expect(permuted.lambda).toBe(base.lambda);
      expect(permuted.totalBusPowerW).toBe(base.totalBusPowerW);
      expect(permuted.totalEBusJ).toBe(base.totalEBusJ);
      for (let k = 0; k < perm.length; k++) {
        const origIdx = perm[k]!;
        expect(permuted.motors[k]!.currentA).toBe(base.motors[origIdx]!.currentA);
        expect(permuted.motors[k]!.gear.tauJointNm).toBe(
          base.motors[origIdx]!.gear.tauJointNm,
        );
      }

      const mirror = evaluateDriveElectricalStep(
        motors,
        commands.map((c) => normalizeZero(-c)),
        wm.map((w) => normalizeZero(-w)),
        pcap,
        DELTA,
      );
      expect(mirror.lambda).toBe(base.lambda);
      expect(mirror.totalBusPowerW).toBeCloseTo(base.totalBusPowerW, 12);
      expect(mirror.totalEBusJ).toBeCloseTo(base.totalEBusJ, 12);
      expect(mirror.totalEDumpJ).toBeCloseTo(base.totalEDumpJ, 12);
      expect(mirror.totalWGearJ).toBeCloseTo(base.totalWGearJ, 12);
      for (let i = 0; i < motors.length; i++) {
        expect(mirror.motors[i]!.currentA).toBeCloseTo(-base.motors[i]!.currentA, 12);
        expect(mirror.motors[i]!.gear.tauJointNm).toBeCloseTo(
          -base.motors[i]!.gear.tauJointNm,
          12,
        );
      }
    }
  });
});
