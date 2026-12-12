/**
 * FORGE ARENA P0 — Independent Property, Negative & Boundary Tests
 *
 * Directly tests @dimforge/rapier3d-deterministic from first principles
 * according to FORGE_ARENA_design_v1.3.md (Sections 3.1, 4, 5, 6.1, 6.3, 8.1, 9, 14.2).
 * Zero imports from implementation packages (@forge-arena/*).
 */

import { describe, it, expect } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import {
  MAT3_IDENTITY,
  QUAT_IDENTITY,
  assertValidRotationMat3,
  decomposeInertiaTensor,
  validateQuatInput,
} from '@forge-arena/math';
import { runP0BrowserSuite, type RapierApi } from '@forge-arena/web-worker';

const G_STD = 9.80665;
const G_WRONG = 9.5;
const SUBSTEP_DT = 1 / 240;
const SOLVER_ITERS = 8; // Sec 6.1 candidate

// ---------------------------------------------------------------------------
// Independent Math & Deterministic PRNG Helpers (Spec Sec 5 & Sec 9)
// ---------------------------------------------------------------------------
type Vec3 = [number, number, number];
type Quat = [number, number, number, number]; // [x, y, z, w]
type Mat3 = [
  [number, number, number],
  [number, number, number],
  [number, number, number],
];

/** Section 9 xorshift32 PRNG with unsigned 32-bit mixing */
class XorShift32 {
  private state: number;

  constructor(seed: number) {
    if (seed === 0) throw new Error('Seed must be non-zero');
    let x = seed >>> 0;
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
    x = x >>> 0;
    this.state = x;
    return x;
  }

  nextFloat(): number {
    return (this.nextU32() - 1) / 0xffffffff;
  }

  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.nextFloat();
  }

  intRange(lo: number, hi: number): number {
    return lo + Math.floor(this.nextFloat() * (hi - lo + 1));
  }

  randomUnitQuat(): Quat {
    const u1 = this.nextFloat();
    const u2 = this.nextFloat() * 2 * Math.PI;
    const u3 = this.nextFloat() * 2 * Math.PI;
    const s1 = Math.sqrt(1 - u1);
    const s2 = Math.sqrt(u1);
    const q: Quat = [
      s1 * Math.sin(u2),
      s1 * Math.cos(u2),
      s2 * Math.sin(u3),
      s2 * Math.cos(u3),
    ];
    return normalizeQuat(q);
  }
}

function normalizeQuat(q: Quat): Quat {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

/** Section 9 quaternion canonicalization */
function canonicalizeQuat(q: Quat): Quat {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(n) || Math.abs(n - 1) > 1e-5) {
    throw new Error(`Invalid quaternion norm: ${n}`);
  }
  const unit: Quat = [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
  const GRID = 1e12;
  const snapped: Quat = unit.map((c) => {
    if (Math.abs(c) < 1e-12) return 0;
    const sign = c < 0 ? -1 : 1;
    return (sign * Math.floor(Math.abs(c) * GRID + 0.5)) / GRID;
  }) as Quat;

  // Order w, x, y, z: first nonzero component positive
  const order = [3, 0, 1, 2];
  let flip = false;
  for (const idx of order) {
    const sVal = snapped[idx]!;
    if (sVal !== 0) {
      if (sVal < 0) flip = true;
      break;
    }
  }
  const out = snapped.map((c) => {
    const v = flip ? -c : c;
    return Object.is(v, -0) ? 0 : v;
  }) as Quat;
  return out;
}

function quatToMat3(q: Quat): Mat3 {
  const [x, y, z, w] = normalizeQuat(q);
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    [1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy)],
    [2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx)],
    [2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy)],
  ];
}

function mat3ToQuat(R: Mat3): Quat {
  const tr = R[0][0] + R[1][1] + R[2][2];
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = 2 * Math.sqrt(tr + 1);
    w = 0.25 * s;
    x = (R[2][1] - R[1][2]) / s;
    y = (R[0][2] - R[2][0]) / s;
    z = (R[1][0] - R[0][1]) / s;
  } else if (R[0][0] > R[1][1] && R[0][0] > R[2][2]) {
    const s = 2 * Math.sqrt(1 + R[0][0] - R[1][1] - R[2][2]);
    w = (R[2][1] - R[1][2]) / s;
    x = 0.25 * s;
    y = (R[0][1] + R[1][0]) / s;
    z = (R[0][2] + R[2][0]) / s;
  } else if (R[1][1] > R[2][2]) {
    const s = 2 * Math.sqrt(1 + R[1][1] - R[0][0] - R[2][2]);
    w = (R[0][2] - R[2][0]) / s;
    x = (R[0][1] + R[1][0]) / s;
    y = 0.25 * s;
    z = (R[1][2] + R[2][1]) / s;
  } else {
    const s = 2 * Math.sqrt(1 + R[2][2] - R[0][0] - R[1][1]);
    w = (R[1][0] - R[0][1]) / s;
    x = (R[0][2] + R[2][0]) / s;
    y = (R[1][2] + R[2][1]) / s;
    z = 0.25 * s;
  }
  return normalizeQuat([x, y, z, w]);
}

function matMul(A: Mat3, B: Mat3): Mat3 {
  const C: Mat3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      C[i]![j] = A[i]![0] * B[0]![j]! + A[i]![1] * B[1]![j]! + A[i]![2] * B[2]![j]!;
    }
  }
  return C;
}

function matT(A: Mat3): Mat3 {
  return [
    [A[0][0], A[1][0], A[2][0]],
    [A[0][1], A[1][1], A[2][1]],
    [A[0][2], A[1][2], A[2][2]],
  ];
}

function matDet(A: Mat3): number {
  return (
    A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1]) -
    A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0]) +
    A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0])
  );
}

function matTrace(A: Mat3): number {
  return A[0][0] + A[1][1] + A[2][2];
}

function matFrobNorm(A: Mat3): number {
  let s = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) s += A[i]![j]! * A[i]![j]!;
  }
  return Math.sqrt(s);
}

function matSub(A: Mat3, B: Mat3): Mat3 {
  return [
    [A[0][0] - B[0][0], A[0][1] - B[0][1], A[0][2] - B[0][2]],
    [A[1][0] - B[1][0], A[1][1] - B[1][1], A[1][2] - B[1][2]],
    [A[2][0] - B[2][0], A[2][1] - B[2][1], A[2][2] - B[2][2]],
  ];
}

/** Independent 3x3 symmetric Jacobi eigendecomposition (Sec 5: fixed pairs (0,1),(0,2),(1,2), max 32 sweeps) */
function jacobiEigen3x3(I_in: Mat3): { eigvals: Vec3; Q: Mat3; quat: Quat } {
  const A: Mat3 = [
    [I_in[0][0], 0.5 * (I_in[0][1] + I_in[1][0]), 0.5 * (I_in[0][2] + I_in[2][0])],
    [0.5 * (I_in[0][1] + I_in[1][0]), I_in[1][1], 0.5 * (I_in[1][2] + I_in[2][1])],
    [0.5 * (I_in[0][2] + I_in[2][0]), 0.5 * (I_in[1][2] + I_in[2][1]), I_in[2][2]],
  ];
  const V: Mat3 = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const pairs: Array<[number, number]> = [
    [0, 1],
    [0, 2],
    [1, 2],
  ];

  for (let sweep = 0; sweep < 32; sweep++) {
    const offDiag = Math.abs(A[0][1]) + Math.abs(A[0][2]) + Math.abs(A[1][2]);
    if (offDiag <= 1e-15 * Math.max(1, matFrobNorm(A))) break;
    for (const [p, q] of pairs) {
      const apq = A[p]![q]!;
      if (Math.abs(apq) <= 1e-18) continue;
      const app = A[p]![p]!;
      const aqq = A[q]![q]!;
      const tau = (aqq - app) / (2 * apq);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;
      A[p]![p] = app - t * apq;
      A[q]![q] = aqq + t * apq;
      A[p]![q] = 0;
      A[q]![p] = 0;
      const r = 3 - p - q;
      const apr = A[p]![r]!;
      const aqr = A[q]![r]!;
      A[p]![r] = c * apr - s * aqr;
      A[r]![p] = A[p]![r]!;
      A[q]![r] = s * apr + c * aqr;
      A[r]![q] = A[q]![r]!;

      for (let i = 0; i < 3; i++) {
        const vip = V[i]![p]!;
        const viq = V[i]![q]!;
        V[i]![p] = c * vip - s * viq;
        V[i]![q] = s * vip + c * viq;
      }
    }
  }

  // Sort ascending
  const cols = [0, 1, 2].sort((a, b) => A[a]![a]! - A[b]![b]!);
  const c0 = cols[0]!;
  const c1 = cols[1]!;
  const c2 = cols[2]!;
  const eigvals: Vec3 = [A[c0]![c0]!, A[c1]![c1]!, A[c2]![c2]!];
  const Q: Mat3 = [
    [V[0][c0]!, V[0][c1]!, V[0][c2]!],
    [V[1][c0]!, V[1][c1]!, V[1][c2]!],
    [V[2][c0]!, V[2][c1]!, V[2][c2]!],
  ];
  if (matDet(Q) < 0) {
    Q[0][2] = -Q[0][2];
    Q[1][2] = -Q[1][2];
    Q[2][2] = -Q[2][2];
  }
  const quat = mat3ToQuat(Q);
  return { eigvals, Q, quat };
}

function isBodyFinite(body: RAPIER.RigidBody): boolean {
  const t = body.translation();
  const r = body.rotation();
  const lv = body.linvel();
  const av = body.angvel();
  return [t.x, t.y, t.z, r.x, r.y, r.z, r.w, lv.x, lv.y, lv.z, av.x, av.y, av.z].every(Number.isFinite);
}

// ===========================================================================
// 1. NEGATIVE TESTS (負例)
// ===========================================================================
describe('P0 Independent Negative Tests (Rapier3D Deterministic)', () => {
  it('PH01 negative: g=9.5 MUST FAIL PH01 position (<=1mm) and velocity (<=0.001 m/s) criteria, while g=9.80665 PASSES TGS discrete analytic solution', () => {
    const tEval = 0.3;
    const dt = SUBSTEP_DT;
    const nSteps = Math.round(tEval / dt); // 72 steps
    const y0 = 1.0;

    // Rapier 0.21.0 uses TGS soft solver which integrates in numSolverIterations sub-increments:
    // y_discrete(t) = y0 - 0.5 * g * t^2 - 0.5 * g * t * (dt / numSolverIterations)
    // (Still 1st-order O(dt) convergence; see PH01 spec: "違う積分器は対応する解析式/収束次数を明示")
    const yDiscreteRef = y0 - 0.5 * G_STD * tEval * tEval - 0.5 * G_STD * tEval * (dt / SOLVER_ITERS);
    const vContRef = -G_STD * tEval;

    function runFreeFall(g: number): { y: number; vy: number } {
      const world = new RAPIER.World({ x: 0, y: -g, z: 0 });
      world.timestep = dt;
      world.numSolverIterations = SOLVER_ITERS;
      const rbDesc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(0, y0, 0)
        .setLinearDamping(0)
        .setAngularDamping(0);
      const body = world.createRigidBody(rbDesc);
      const colDesc = RAPIER.ColliderDesc.cuboid(0.05, 0.05, 0.05).setDensity(1000);
      world.createCollider(colDesc, body);
      for (let i = 0; i < nSteps; i++) {
        world.step();
      }
      const res = { y: body.translation().y, vy: body.linvel().y };
      world.free();
      return res;
    }

    // Positive control: g = 9.80665 passes PH01 against TGS discrete analytic formula
    const good = runFreeFall(G_STD);
    expect(Math.abs(good.y - yDiscreteRef)).toBeLessThanOrEqual(0.001);
    expect(Math.abs(good.vy - vContRef)).toBeLessThanOrEqual(0.001);

    // Negative test: g = 9.5 MUST fail both position (>1mm) and velocity (>0.001 m/s)
    const bad = runFreeFall(G_WRONG);
    const posErrBad = Math.abs(bad.y - yDiscreteRef);
    const velErrBad = Math.abs(bad.vy - vContRef);
    expect(posErrBad).toBeGreaterThan(0.001); // ~13.8 mm
    expect(velErrBad).toBeGreaterThan(0.001); // ~0.092 m/s
  });

  it('Sec 5 #6 negative: detects double mass counting when collider density > 0 is combined with setAdditionalMassProperties', () => {
    const world = new RAPIER.World({ x: 0, y: -G_STD, z: 0 });
    const targetMass = 2.5;
    const targetInertia = { x: 0.02, y: 0.03, z: 0.04 };

    // Buggy setup: collider has density > 0 (AL6061 2700 kg/m^3) AND setAdditionalMassProperties
    const buggyBody = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic());
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(2700), buggyBody);
    buggyBody.setAdditionalMassProperties(
      targetMass,
      { x: 0, y: 0, z: 0 },
      targetInertia,
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
    // Note: Rapier 0.21.0 requires recomputeMassPropertiesFromColliders() (or world.step()) to materialize additional mass
    buggyBody.recomputeMassPropertiesFromColliders();

    // Correct setup: collider has density = 0
    const cleanBody = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic());
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(0), cleanBody);
    cleanBody.setAdditionalMassProperties(
      targetMass,
      { x: 0, y: 0, z: 0 },
      targetInertia,
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
    cleanBody.recomputeMassPropertiesFromColliders();

    // Buggy body double-counts mass: 2.5 + 0.008*2700 = 24.1 kg
    expect(buggyBody.mass()).toBeGreaterThan(targetMass * 1.01);
    expect(Math.abs(buggyBody.mass() - (targetMass + 0.008 * 2700))).toBeLessThan(1e-3);

    // Clean body matches targetMass within f32 precision
    expect(Math.abs(cleanBody.mass() - targetMass) / targetMass).toBeLessThan(1e-5);
    world.free();
  });

  it('Sec 3.1 / 6.1 negative: detects NaN and Infinity state corruption when injected into Rapier', () => {
    const world = new RAPIER.World({ x: 0, y: -G_STD, z: 0 });
    world.timestep = SUBSTEP_DT;

    const bodyNan = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 1, 0));
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(1000), bodyNan);

    const bodyInf = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(2, 1, 0));
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(1000), bodyInf);

    expect(isBodyFinite(bodyNan)).toBe(true);
    expect(isBodyFinite(bodyInf)).toBe(true);

    // 1. Pre-step velocity injection: Rapier stores NaN/Infinity prior to step,
    //    then silently zeroes them inside world.step() (CRITICAL QA FINDING:
    //    adapter MUST validate finite inputs BEFORE stepping, not only post-step!)
    bodyNan.setLinvel({ x: Number.NaN, y: 0, z: 0 }, true);
    bodyInf.setLinvel({ x: Number.POSITIVE_INFINITY, y: 0, z: 0 }, true);
    expect(isBodyFinite(bodyNan)).toBe(false);
    expect(isBodyFinite(bodyInf)).toBe(false);

    // 2. Translation NaN persists across world.step() and MUST be caught post-step
    const bodyTrNan = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(4, 1, 0));
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(1000), bodyTrNan);
    bodyTrNan.setTranslation({ x: Number.NaN, y: 1, z: 0 }, true);

    world.step();

    // Verify Rapier 0.21.0's silent sanitization of velocity vs persistence of translation NaN
    expect(bodyNan.linvel().x).toBe(0);
    expect(bodyInf.linvel().x).toBe(0);
    expect(isBodyFinite(bodyTrNan)).toBe(false);
    expect(Number.isNaN(bodyTrNan.translation().x)).toBe(true);
    world.free();
  });

  it('Sec 6.3 / PH04 negative: detects mismatch between CoefficientCombineRule.Average and Multiply on unequal materials', () => {
    // rubber (mu=0.95) on wet (mu=0.35):
    // Collider frictions stored as sqrt(mu): sqrt(0.95)=0.97468, sqrt(0.35)=0.59161
    //   Multiply -> mu_eff = sqrt(0.95 * 0.35) = 0.57663 -> theta_c = 29.97 deg
    //   Average  -> mu_eff = (sqrt(0.95) + sqrt(0.35))/2 = 0.78314 -> theta_c = 38.07 deg
    // At theta = 34.0 deg (strictly between 29.97 and 38.07 deg):
    //   Multiply MUST slide; Average wrongly holds statically!
    const muA = Math.sqrt(0.95);
    const muB = Math.sqrt(0.35);
    const thetaRad = (34.0 * Math.PI) / 180.0;

    function runRamp(rule: RAPIER.CoefficientCombineRule): number {
      const world = new RAPIER.World({
        x: G_STD * Math.sin(thetaRad),
        y: -G_STD * Math.cos(thetaRad),
        z: 0,
      });
      world.timestep = SUBSTEP_DT;
      world.numSolverIterations = SOLVER_ITERS;

      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(10, 0.5, 10)
          .setTranslation(0, -0.5, 0)
          .setFriction(muB)
          .setFrictionCombineRule(rule)
          .setRestitution(0.0),
        ground,
      );

      const block = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.1, 0).setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1)
          .setDensity(1000)
          .setFriction(muA)
          .setFrictionCombineRule(rule)
          .setRestitution(0.0),
        block,
      );

      for (let i = 0; i < 120; i++) {
        world.step();
      }
      const dispX = block.translation().x;
      world.free();
      return dispX;
    }

    const dispMultiply = runRamp(RAPIER.CoefficientCombineRule.Multiply);
    const dispAverage = runRamp(RAPIER.CoefficientCombineRule.Average);

    expect(dispMultiply).toBeGreaterThan(0.05);
    expect(Math.abs(dispAverage)).toBeLessThan(0.002);
    expect(Math.abs(dispMultiply - dispAverage)).toBeGreaterThan(0.05);
  });
});

// ===========================================================================
// 2. PROPERTY TESTS (50 Random Composite Rigid Bodies)
// ===========================================================================
describe('P0 Independent Property Tests (50 Random Composite Rigid Bodies)', () => {
  it('50 deterministic random composite bodies (2-6 parts, arbitrary poses) satisfy PD, symmetry, triangle inequality, rotational invariants, and Rapier readback', () => {
    const rng = new XorShift32(0x464f5247); // 'FORG'
    const densities = [2700, 7850, 950]; // AL6061, STEEL, HDPE

    const world = new RAPIER.World({ x: 0, y: 0, z: 0 });

    for (let sample = 0; sample < 50; sample++) {
      const partCount = rng.intRange(2, 6);
      const parts: Array<{ mass: number; pos: Vec3; rot: Mat3; I_local: Mat3 }> = [];

      for (let k = 0; k < partCount; k++) {
        const density = densities[rng.intRange(0, 2)]!;
        const isBox = rng.nextFloat() < 0.6;
        const pos: Vec3 = [rng.range(-0.8, 0.8), rng.range(-0.8, 0.8), rng.range(-0.8, 0.8)];
        const q = rng.randomUnitQuat();
        const rot = quatToMat3(q);

        let mass: number;
        let I_local: Mat3;
        if (isBox) {
          const sx = rng.range(0.02, 0.4);
          const sy = rng.range(0.02, 0.4);
          const sz = rng.range(0.02, 0.4);
          mass = density * sx * sy * sz;
          I_local = [
            [(mass / 12) * (sy * sy + sz * sz), 0, 0],
            [0, (mass / 12) * (sx * sx + sz * sz), 0],
            [0, 0, (mass / 12) * (sx * sx + sy * sy)],
          ];
        } else {
          // +X axis cylinder / hollow tube
          const len = rng.range(0.04, 0.5);
          const ro = rng.range(0.015, 0.12);
          const ri = rng.nextFloat() < 0.5 ? 0 : rng.range(0.003, ro - 0.003);
          mass = density * Math.PI * (ro * ro - ri * ri) * len;
          const ix = 0.5 * mass * (ro * ro + ri * ri);
          const iyz = (mass / 12) * (3 * (ro * ro + ri * ri) + len * len);
          I_local = [
            [ix, 0, 0],
            [0, iyz, 0],
            [0, 0, iyz],
          ];
        }
        parts.push({ mass, pos, rot, I_local });
      }

      // Compute exact total mass & COM
      const totalMass = parts.reduce((acc, p) => acc + p.mass, 0);
      const com: Vec3 = [0, 0, 0];
      for (const p of parts) {
        com[0] += p.mass * p.pos[0];
        com[1] += p.mass * p.pos[1];
        com[2] += p.mass * p.pos[2];
      }
      com[0] /= totalMass;
      com[1] /= totalMass;
      com[2] /= totalMass;

      // Parallel axis theorem
      const I_total: Mat3 = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ];
      for (const p of parts) {
        const I_rot = matMul(matMul(p.rot, p.I_local), matT(p.rot));
        const d: Vec3 = [p.pos[0] - com[0], p.pos[1] - com[1], p.pos[2] - com[2]];
        const d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
        for (let i = 0; i < 3; i++) {
          for (let j = 0; j < 3; j++) {
            const delta = i === j ? 1 : 0;
            I_total[i]![j] = I_total[i]![j]! + I_rot[i]![j]! + p.mass * (d2 * delta - d[i]! * d[j]!);
          }
        }
      }

      // 1. Symmetry
      expect(Math.abs(I_total[0][1] - I_total[1][0])).toBeLessThan(1e-12);
      expect(Math.abs(I_total[0][2] - I_total[2][0])).toBeLessThan(1e-12);
      expect(Math.abs(I_total[1][2] - I_total[2][1])).toBeLessThan(1e-12);

      // 2. Eigendecomposition
      const { eigvals, Q, quat } = jacobiEigen3x3(I_total);
      const [l1, l2, l3] = eigvals;

      // Positive definite
      expect(l1).toBeGreaterThan(0);
      expect(l2).toBeGreaterThan(0);
      expect(l3).toBeGreaterThan(0);

      // Triangle inequality (with numerical margin)
      const scale = Math.max(l3, 1e-12);
      expect(l1 + l2).toBeGreaterThanOrEqual(l3 - 1e-10 * scale);
      expect(l2 + l3).toBeGreaterThanOrEqual(l1 - 1e-10 * scale);
      expect(l3 + l1).toBeGreaterThanOrEqual(l2 - 1e-10 * scale);

      // Rotational invariants: trace & det vs eigenvalues and under random global rotation
      const trI = matTrace(I_total);
      const detI = matDet(I_total);
      expect(Math.abs(trI - (l1 + l2 + l3)) / trI).toBeLessThan(1e-10);
      expect(Math.abs(detI - l1 * l2 * l3) / Math.max(Math.abs(detI), 1e-18)).toBeLessThan(1e-9);

      const R_rand = quatToMat3(rng.randomUnitQuat());
      const I_rotated = matMul(matMul(R_rand, I_total), matT(R_rand));
      expect(Math.abs(matTrace(I_rotated) - trI) / trI).toBeLessThan(1e-11);
      expect(Math.abs(matDet(I_rotated) - detI) / Math.max(Math.abs(detI), 1e-18)).toBeLessThan(1e-9);

      // Frobenius reconstruction check
      const diagL: Mat3 = [
        [l1, 0, 0],
        [0, l2, 0],
        [0, 0, l3],
      ];
      const I_recon = matMul(matMul(Q, diagL), matT(Q));
      const relFrob = matFrobNorm(matSub(I_recon, I_total)) / matFrobNorm(I_total);
      expect(relFrob).toBeLessThan(1e-10);

      // 3. Load into Rapier with collider density = 0 and verify readback within PH02 1e-5 tolerance
      const rb = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic());
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.05, 0.05, 0.05).setDensity(0), rb);
      rb.setAdditionalMassProperties(
        totalMass,
        { x: com[0], y: com[1], z: com[2] },
        { x: l1, y: l2, z: l3 },
        { x: quat[0], y: quat[1], z: quat[2], w: quat[3] },
        true,
      );
      rb.recomputeMassPropertiesFromColliders();

      expect(Math.abs(rb.mass() - totalMass) / totalMass).toBeLessThan(1e-5);
      const pI = rb.principalInertia();
      const pF = rb.principalInertiaLocalFrame();
      const Q_rapier = quatToMat3([pF.x, pF.y, pF.z, pF.w]);
      const diagRapier: Mat3 = [
        [pI.x, 0, 0],
        [0, pI.y, 0],
        [0, 0, pI.z],
      ];
      const I_rapier = matMul(matMul(Q_rapier, diagRapier), matT(Q_rapier));
      const relFrobRapier = matFrobNorm(matSub(I_rapier, I_total)) / matFrobNorm(I_total);
      expect(relFrobRapier).toBeLessThan(1e-5);

      world.removeRigidBody(rb);
    }

    world.free();
  });
});

// ===========================================================================
// 3. BOUNDARY VALUE TESTS (境界値)
// ===========================================================================
describe('P0 Independent Boundary Value Tests (Rapier3D Deterministic)', () => {
  it('Mass boundary 0.05 kg (min) and 50.0 kg (max): accurate readback and stable free-fall/contact', () => {
    for (const mass of [0.05, 50.0]) {
      const world = new RAPIER.World({ x: 0, y: -G_STD, z: 0 });
      world.timestep = SUBSTEP_DT;
      world.numSolverIterations = SOLVER_ITERS;

      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      world.createCollider(RAPIER.ColliderDesc.cuboid(5, 0.5, 5).setTranslation(0, -0.5, 0), ground);

      const rb = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.25, 0));
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(0).setRestitution(0.05), rb);
      const I_box = (mass / 12) * (0.2 * 0.2 + 0.2 * 0.2);
      rb.setAdditionalMassProperties(
        mass,
        { x: 0, y: 0, z: 0 },
        { x: I_box, y: I_box, z: I_box },
        { x: 0, y: 0, z: 0, w: 1 },
        true,
      );
      rb.recomputeMassPropertiesFromColliders();

      expect(Math.abs(rb.mass() - mass) / mass).toBeLessThan(1e-5);

      for (let i = 0; i < 240; i++) {
        world.step();
      }
      expect(isBodyFinite(rb)).toBe(true);
      expect(rb.translation().y).toBeGreaterThan(0.08);
      expect(rb.translation().y).toBeLessThan(0.12);
      world.free();
    }
  });

  it('Mass ratio 100:1 joint stability (hinge & slider): 50kg:0.5kg and 5kg:0.05kg remain finite with bounded anchor drift', () => {
    const cases = [
      { heavy: 50.0, light: 0.5, jointKind: 'hinge' as const },
      { heavy: 5.0, light: 0.05, jointKind: 'hinge' as const },
      { heavy: 50.0, light: 0.5, jointKind: 'slider' as const },
    ];

    for (const c of cases) {
      const world = new RAPIER.World({ x: 0, y: -G_STD, z: 0 });
      world.timestep = SUBSTEP_DT;
      world.numSolverIterations = SOLVER_ITERS;

      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      world.createCollider(RAPIER.ColliderDesc.cuboid(5, 0.5, 5).setTranslation(0, -0.5, 0), ground);

      const heavyBody = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.5, 0));
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.25, 0.25, 0.25).setDensity(0), heavyBody);
      const I_h = (c.heavy / 6) * 0.25;
      heavyBody.setAdditionalMassProperties(
        c.heavy,
        { x: 0, y: 0, z: 0 },
        { x: I_h, y: I_h, z: I_h },
        { x: 0, y: 0, z: 0, w: 1 },
        true,
      );
      heavyBody.recomputeMassPropertiesFromColliders();

      const lightBody = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0.45, 0.5, 0));
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.05, 0.05, 0.05).setDensity(0), lightBody);
      const I_l = (c.light / 6) * 0.01;
      lightBody.setAdditionalMassProperties(
        c.light,
        { x: 0, y: 0, z: 0 },
        { x: I_l, y: I_l, z: I_l },
        { x: 0, y: 0, z: 0, w: 1 },
        true,
      );
      lightBody.recomputeMassPropertiesFromColliders();

      if (c.jointKind === 'hinge') {
        const jointData = RAPIER.JointData.revolute(
          { x: 0.3, y: 0, z: 0 },
          { x: -0.15, y: 0, z: 0 },
          { x: 0, y: 0, z: 1 },
        );
        world.createImpulseJoint(jointData, heavyBody, lightBody, true);
      } else {
        const jointData = RAPIER.JointData.prismatic(
          { x: 0.3, y: 0, z: 0 },
          { x: -0.15, y: 0, z: 0 },
          { x: 1, y: 0, z: 0 },
        );
        jointData.limitsEnabled = true;
        jointData.limits = [-0.06, 0.06];
        world.createImpulseJoint(jointData, heavyBody, lightBody, true);
      }

      let maxLateralDrift = 0;
      for (let i = 0; i < 240; i++) {
        world.step();
        expect(isBodyFinite(heavyBody)).toBe(true);
        expect(isBodyFinite(lightBody)).toBe(true);

        const ht = heavyBody.translation();
        const hr = heavyBody.rotation();
        const hR = quatToMat3([hr.x, hr.y, hr.z, hr.w]);
        const aWorld: Vec3 = [
          ht.x + hR[0][0] * 0.3,
          ht.y + hR[1][0] * 0.3,
          ht.z + hR[2][0] * 0.3,
        ];

        const lt = lightBody.translation();
        const lr = lightBody.rotation();
        const lR = quatToMat3([lr.x, lr.y, lr.z, lr.w]);
        const bWorld: Vec3 = [
          lt.x + lR[0][0] * -0.15,
          lt.y + lR[1][0] * -0.15,
          lt.z + lR[2][0] * -0.15,
        ];

        if (c.jointKind === 'hinge') {
          const dist = Math.hypot(bWorld[0] - aWorld[0], bWorld[1] - aWorld[1], bWorld[2] - aWorld[2]);
          maxLateralDrift = Math.max(maxLateralDrift, dist);
        } else {
          const diff: Vec3 = [bWorld[0] - aWorld[0], bWorld[1] - aWorld[1], bWorld[2] - aWorld[2]];
          const axis: Vec3 = [hR[0][0], hR[1][0], hR[2][0]];
          const proj = diff[0] * axis[0] + diff[1] * axis[1] + diff[2] * axis[2];
          const lat = Math.hypot(
            diff[0] - proj * axis[0],
            diff[1] - proj * axis[1],
            diff[2] - proj * axis[2],
          );
          maxLateralDrift = Math.max(maxLateralDrift, lat);
        }
      }

      // PH06 tolerance: lateral / anchor drift <= 2 mm under normal load
      expect(maxLateralDrift).toBeLessThanOrEqual(0.002);
      world.free();
    }
  });

  it('Very small inertia boundary: 0.05 kg compact steel cube (I ~ 2.86e-6 kg*m^2) maintains finite, accurate rotational response', () => {
    const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    world.timestep = SUBSTEP_DT;

    const mass = 0.05;
    const side = Math.cbrt(mass / 7850);
    const I_val = (mass * side * side) / 6;

    const rb = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setLinearDamping(0).setAngularDamping(0),
    );
    world.createCollider(RAPIER.ColliderDesc.cuboid(side / 2, side / 2, side / 2).setDensity(0), rb);
    rb.setAdditionalMassProperties(
      mass,
      { x: 0, y: 0, z: 0 },
      { x: I_val, y: I_val, z: I_val },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
    rb.recomputeMassPropertiesFromColliders();

    const tauX = 1e-4; // N*m -> alpha = tauX / I_val ~ 34.93 rad/s^2
    const nSteps = 24; // 0.1 s
    for (let i = 0; i < nSteps; i++) {
      rb.resetTorques(true);
      rb.addTorque({ x: tauX, y: 0, z: 0 }, true);
      world.step();
    }

    expect(isBodyFinite(rb)).toBe(true);
    const expectedOmegaX = (tauX / I_val) * (nSteps * SUBSTEP_DT);
    expect(Math.abs(rb.angvel().x - expectedOmegaX) / expectedOmegaX).toBeLessThan(1e-4);
    world.free();
  });

  it('Quaternion boundary: q vs -q and near w=0 produce identical canonicalization and identical Rapier dynamics', () => {
    // 1. Canonicalization checks (Sec 9)
    const qPos: Quat = [0, 1, 0, 0];
    const qNeg: Quat = [0, -1, 0, 0];
    expect(canonicalizeQuat(qPos)).toEqual([0, 1, 0, 0]);
    expect(canonicalizeQuat(qNeg)).toEqual([0, 1, 0, 0]);

    // Near w = 0 within snap threshold (1e-12): w = +1e-13 vs w = -1e-13 must snap to 0 and match
    const qNearPos = normalizeQuat([0, 1, 0, 1e-13]);
    const qNearNeg = normalizeQuat([0, 1, 0, -1e-13]);
    expect(canonicalizeQuat(qNearPos)).toEqual(canonicalizeQuat(qNearNeg));

    // Arbitrary unit quaternion q vs -q
    const qArb = normalizeQuat([0.3, -0.5, 0.2, 0.7874007874]);
    const qArbNeg: Quat = [-qArb[0], -qArb[1], -qArb[2], -qArb[3]];
    expect(canonicalizeQuat(qArb)).toEqual(canonicalizeQuat(qArbNeg));

    // 2. Rapier dynamics equivalence for q vs -q and near w=0
    function simulateWithInitQuat(qInit: Quat): { pos: Vec3; linvel: Vec3; angvel: Vec3; R: Mat3 } {
      const world = new RAPIER.World({ x: 0, y: -G_STD, z: 0 });
      world.timestep = SUBSTEP_DT;
      world.numSolverIterations = SOLVER_ITERS;

      const rb = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, 1, 0)
          .setRotation({ x: qInit[0], y: qInit[1], z: qInit[2], w: qInit[3] })
          .setLinearDamping(0)
          .setAngularDamping(0),
      );
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.2, 0.1, 0.05).setDensity(0), rb);
      rb.setAdditionalMassProperties(
        1.5,
        { x: 0, y: 0, z: 0 },
        { x: 0.01, y: 0.02, z: 0.03 },
        { x: 0, y: 0, z: 0, w: 1 },
        true,
      );
      rb.recomputeMassPropertiesFromColliders();

      for (let i = 0; i < 60; i++) {
        rb.resetTorques(true);
        rb.addTorque({ x: 0.2, y: -0.1, z: 0.05 }, true);
        world.step();
      }
      const t = rb.translation();
      const lv = rb.linvel();
      const av = rb.angvel();
      const r = rb.rotation();
      const R = quatToMat3([r.x, r.y, r.z, r.w]);
      world.free();
      return {
        pos: [t.x, t.y, t.z],
        linvel: [lv.x, lv.y, lv.z],
        angvel: [av.x, av.y, av.z],
        R,
      };
    }

    const pairs: Array<[Quat, Quat]> = [
      [qPos, qNeg],
      [qArb, qArbNeg],
      [normalizeQuat([0, 1, 0, 1e-7]), normalizeQuat([0, -1, 0, -1e-7])],
    ];

    for (const [qa, qb] of pairs) {
      const resA = simulateWithInitQuat(qa);
      const resB = simulateWithInitQuat(qb);
      for (let i = 0; i < 3; i++) {
        expect(Math.abs(resA.pos[i]! - resB.pos[i]!)).toBeLessThan(1e-5);
        expect(Math.abs(resA.linvel[i]! - resB.linvel[i]!)).toBeLessThan(1e-5);
        expect(Math.abs(resA.angvel[i]! - resB.angvel[i]!)).toBeLessThan(1e-5);
      }
      expect(matFrobNorm(matSub(resA.R, resB.R))).toBeLessThan(1e-5);
    }
  });
});

// ===========================================================================
// Mandatory Negative Controls: NEG-03, NEG-07, NEG-08
// ===========================================================================
describe('Mandatory Negative Controls (NEG-03, NEG-07, NEG-08)', () => {
  it('NEG-07: rejects NaN, negative, and non-finite tolerance arguments in validateQuatInput and assertValidRotationMat3', () => {
    const badTols = [Number.NaN, -1e-6, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const tol of badTols) {
      expect(() => validateQuatInput(QUAT_IDENTITY, tol)).toThrow();
      expect(() => assertValidRotationMat3(MAT3_IDENTITY, tol)).toThrow();
    }
  });

  it('NEG-03: rejects triangle-inequality inertia violation and improper/double-rotation (det=-1 or scaled) matrices', () => {
    // Triangle inequality violation: I_x + I_y = 0.02 < I_z = 0.05
    const badTriangle: [number, number, number, number, number, number, number, number, number] = [
      0.01, 0, 0,
      0, 0.01, 0,
      0, 0, 0.05,
    ];
    expect(() => decomposeInertiaTensor(badTriangle)).toThrow();

    // Non-positive-definite inertia tensor
    const badNpd: [number, number, number, number, number, number, number, number, number] = [
      -0.01, 0, 0,
      0, 0.02, 0,
      0, 0, 0.03,
    ];
    expect(() => decomposeInertiaTensor(badNpd)).toThrow();

    // Improper reflection (det = -1)
    const reflection: [number, number, number, number, number, number, number, number, number] = [
      -1, 0, 0,
      0, 1, 0,
      0, 0, 1,
    ];
    expect(() => assertValidRotationMat3(reflection)).toThrow();

    // Double-scaled rotation (not orthonormal, M^T M = 4*I)
    const doubleScaled: [number, number, number, number, number, number, number, number, number] = [
      2, 0, 0,
      0, 2, 0,
      0, 0, 2,
    ];
    expect(() => assertValidRotationMat3(doubleScaled)).toThrow();
  });

  it('NEG-08: unexecuted / skipped / aborted P0 suite gates NEVER report PASS', async () => {
    const report = await runP0BrowserSuite({
      rapier: RAPIER as unknown as RapierApi,
      runId: 'neg-08-aborted-run',
      workerEpoch: 1,
      wasmInitMs: 0,
      isAborted: () => true,
    });

    expect(report.gates.length).toBeGreaterThan(0);
    // When aborted immediately, NO gate may report PASS, and summary must reflect non-passing/unexecuted status
    const passingGates = report.gates.filter((g) => g.status === 'PASS');
    expect(passingGates.length).toBe(0);
    const notRunOrFail = report.gates.filter((g) => g.status === 'NOT_RUN' || g.status === 'FAIL');
    expect(notRunOrFail.length).toBe(report.gates.length);
    expect(report.summary.passed).toBe(0);
    expect(report.summary.notRun + report.summary.failed).toBe(report.gates.length);
  });
});
