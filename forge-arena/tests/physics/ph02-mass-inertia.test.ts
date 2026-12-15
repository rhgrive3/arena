import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import {
  boxInertia,
  canonicalizeQuat,
  composeCompositeMassProperties,
  cylinderXInertia,
  decomposeInertiaTensor,
  InertiaNumericalError,
  invertMat3,
  mat3FrobeniusDiff,
  mat3FrobeniusNorm,
  mat3Mul,
  mat3MulVec3,
  mat3Transpose,
  quatNormalize,
  quatToMat3,
  reconstructInertiaTensor,
  sphereInertia,
  vec3Norm,
  vec3Sub,
  type Mat3,
  type Quat,
  type ReadonlyMat3,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

const REL_TOL = 1e-5;
const ABS_ZERO_TOL = 1e-8;

function expectTensorClose(actual: ReadonlyMat3, expected: ReadonlyMat3, label: string): {
  frobRelErr: number;
  maxEntryErr: number;
} {
  const expectedNorm = mat3FrobeniusNorm(expected);
  const frobRelErr = mat3FrobeniusDiff(actual, expected) / expectedNorm;
  expect(frobRelErr, `${label}: Frobenius rel error`).toBeLessThanOrEqual(REL_TOL);

  let maxEntryErr = 0;
  for (let i = 0; i < 9; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    const absErr = Math.abs(a - e);
    if (Math.abs(e) <= 1e-6) {
      expect(absErr, `${label}[${i}] near-zero abs err`).toBeLessThanOrEqual(ABS_ZERO_TOL);
      maxEntryErr = Math.max(maxEntryErr, absErr);
    } else {
      const relErr = absErr / Math.abs(e);
      expect(relErr, `${label}[${i}] rel err`).toBeLessThanOrEqual(REL_TOL);
      maxEntryErr = Math.max(maxEntryErr, relErr);
    }
  }
  return { frobRelErr, maxEntryErr };
}

function verifyRapierMassReadback(
  label: string,
  mass: number,
  com: ReadonlyVec3,
  inertiaTensor: ReadonlyMat3,
  principalInertia: ReadonlyVec3,
  principalAxesQuat: Quat,
): {
  massRelErr: number;
  comErr: number;
  frobRelErr: number;
} {
  const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
  try {
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setCanSleep(false),
    );
    // Attach density=0 collider to verify zero double-counting (Section 5 #6)
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.2, 0.2, 0.2).setDensity(0), body);

    body.setAdditionalMassProperties(
      mass,
      { x: com[0], y: com[1], z: com[2] },
      { x: principalInertia[0], y: principalInertia[1], z: principalInertia[2] },
      {
        x: principalAxesQuat[0],
        y: principalAxesQuat[1],
        z: principalAxesQuat[2],
        w: principalAxesQuat[3],
      },
      true,
    );
    // Rapier defers recomputing total mass properties until step() or explicit recompute
    body.recomputeMassPropertiesFromColliders();

    const rbMass = body.mass();
    const rbCom = body.localCom();
    const rbPrincipal = body.principalInertia();
    const rbFrame = body.principalInertiaLocalFrame();

    const massRelErr = Math.abs(rbMass - mass) / mass;
    expect(massRelErr, `${label} mass rel err`).toBeLessThanOrEqual(REL_TOL);

    const comVec: Vec3 = [rbCom.x, rbCom.y, rbCom.z];
    const comErr = vec3Norm(vec3Sub(comVec, com));
    const comScale = vec3Norm(com);
    if (comScale <= 1e-6) {
      expect(comErr, `${label} COM abs err`).toBeLessThanOrEqual(ABS_ZERO_TOL);
    } else {
      expect(comErr / comScale, `${label} COM rel err`).toBeLessThanOrEqual(REL_TOL);
    }

    const rbReconstructed = reconstructInertiaTensor(
      [rbPrincipal.x, rbPrincipal.y, rbPrincipal.z],
      [rbFrame.x, rbFrame.y, rbFrame.z, rbFrame.w],
    );

    const { frobRelErr } = expectTensorClose(rbReconstructed, inertiaTensor, `${label} Rapier readback`);

    console.info(
      `[PH02 ${label}] massRelErr=${massRelErr.toExponential(2)}, comErr=${comErr.toExponential(2)}m, ` +
        `readbackFrobRelErr=${frobRelErr.toExponential(2)}`,
    );

    return { massRelErr, comErr, frobRelErr };
  } finally {
    world.free();
  }
}

describe('PH02: Mass, COM, Full Inertia Tensor, Jacobi Eigendecomposition & Torque Response', () => {
  it('verifies non-diagonal L-shaped 2-body composite mass properties and Rapier readback', () => {
    const m1 = 2.4;
    const s1: Vec3 = [0.6, 0.12, 0.1];
    const p1: Vec3 = [0.3, 0.0, 0.0];

    const m2 = 1.6;
    const s2: Vec3 = [0.1, 0.45, 0.14];
    const p2: Vec3 = [0.05, 0.25, 0.18];

    const props = composeCompositeMassProperties([
      { mass: m1, position: p1, inertia: boxInertia(m1, s1[0], s1[1], s1[2]) },
      { mass: m2, position: p2, inertia: boxInertia(m2, s2[0], s2[1], s2[2]) },
    ]);

    const expectedMass = m1 + m2;
    const expectedCom: Vec3 = [
      (m1 * p1[0] + m2 * p2[0]) / expectedMass,
      (m1 * p1[1] + m2 * p2[1]) / expectedMass,
      (m1 * p1[2] + m2 * p2[2]) / expectedMass,
    ];

    expect(Math.abs(props.mass - expectedMass) / expectedMass).toBeLessThanOrEqual(1e-14);
    expect(vec3Norm(vec3Sub(props.centerOfMass, expectedCom))).toBeLessThanOrEqual(1e-14);

    // Significant off-diagonal inertia terms
    expect(Math.abs(props.inertiaTensor[1])).toBeGreaterThan(0.01);
    expect(Math.abs(props.inertiaTensor[2])).toBeGreaterThan(0.01);
    expect(Math.abs(props.inertiaTensor[5])).toBeGreaterThan(0.01);

    // Jacobi reconstruction relative Frobenius error <= 1e-10
    expect(props.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    expect(props.sweeps).toBeGreaterThan(0);
    expect(props.sweeps).toBeLessThanOrEqual(32);

    expect(props.principalInertia[0]).toBeLessThanOrEqual(props.principalInertia[1]);
    expect(props.principalInertia[1]).toBeLessThanOrEqual(props.principalInertia[2]);

    console.info(
      `[PH02 L-shape Jacobi] sweeps=${props.sweeps}, frobRelErr=${props.frobeniusRelError.toExponential(2)}, ` +
        `principal=[${props.principalInertia.map((v) => v.toFixed(6)).join(', ')}]`,
    );

    verifyRapierMassReadback(
      'L-shape',
      props.mass,
      props.centerOfMass,
      props.inertiaTensor,
      props.principalInertia,
      props.principalAxesQuat,
    );
  });

  it('handles sphere (triple degeneracy) with canonical identity basis and Rapier readback', () => {
    const m = 3.5;
    const r = 0.25;
    const props = composeCompositeMassProperties([
      { mass: m, position: [0.1, -0.2, 0.3], inertia: sphereInertia(m, r) },
    ]);

    const expectedI = 0.4 * m * r * r;
    expect(props.principalInertia[0]).toBeCloseTo(expectedI, 12);
    expect(props.principalInertia[1]).toBeCloseTo(expectedI, 12);
    expect(props.principalInertia[2]).toBeCloseTo(expectedI, 12);
    expect(props.principalAxesQuat).toEqual([0, 0, 0, 1]);
    expect(props.frobeniusRelError).toBeLessThanOrEqual(1e-10);

    verifyRapierMassReadback(
      'Sphere (triple-deg)',
      props.mass,
      props.centerOfMass,
      props.inertiaTensor,
      props.principalInertia,
      props.principalAxesQuat,
    );
  });

  it('handles axisymmetric cylinder/tube (double degeneracy) in rotated frame and Rapier readback', () => {
    const m = 1.8;
    const length = 0.5;
    const ro = 0.08;
    const ri = 0.05;
    const rot = quatNormalize([0.25, -0.4, 0.3, 0.83]);

    const props = composeCompositeMassProperties([
      {
        mass: m,
        position: [0.0, 0.15, -0.1],
        rotation: rot,
        inertia: cylinderXInertia(m, length, ro, ri),
      },
    ]);

    const ix = 0.5 * m * (ro * ro + ri * ri);
    const iyz = (m / 12) * (3 * (ro * ro + ri * ri) + length * length);
    expect(props.principalInertia[0]).toBeCloseTo(ix, 12);
    expect(props.principalInertia[1]).toBeCloseTo(iyz, 12);
    expect(props.principalInertia[2]).toBeCloseTo(iyz, 12);
    expect(props.frobeniusRelError).toBeLessThanOrEqual(1e-10);

    verifyRapierMassReadback(
      'Cylinder (double-deg)',
      props.mass,
      props.centerOfMass,
      props.inertiaTensor,
      props.principalInertia,
      props.principalAxesQuat,
    );
  });

  it('handles near-degenerate eigenvalues: 1e-6 (distinct, unaveraged) and 1e-13 (degenerate cluster)', () => {
    const rot = quatNormalize([0.3, 0.5, -0.2, 0.78]);
    const R = quatToMat3(rot);
    const Rt = mat3Transpose(R);

    // Case A: relative diff = 1e-6 (> 1e-12) -> must NOT average eigenvalues
    const lamA: Vec3 = [1.0, 1.0 + 1e-6, 1.5];
    const diagA: Mat3 = [lamA[0], 0, 0, 0, lamA[1], 0, 0, 0, lamA[2]];
    const tensorA = mat3Mul(mat3Mul(R, diagA), Rt);
    const decA = decomposeInertiaTensor(tensorA);

    expect(decA.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    expect(Math.abs(decA.principalInertia[1] - decA.principalInertia[0] - 1e-6)).toBeLessThan(1e-12);

    verifyRapierMassReadback(
      'Near-deg 1e-6',
      5.0,
      [0, 0, 0],
      tensorA,
      decA.principalInertia,
      decA.principalAxesQuat,
    );

    // Case B: relative diff = 1e-13 (<= 1e-12) -> degenerate cluster Gram-Schmidt, still unaveraged
    const lamB: Vec3 = [1.0, 1.0 + 1e-13, 1.5];
    const diagB: Mat3 = [lamB[0], 0, 0, 0, lamB[1], 0, 0, 0, lamB[2]];
    const tensorB = mat3Mul(mat3Mul(R, diagB), Rt);
    const decB = decomposeInertiaTensor(tensorB);

    expect(decB.frobeniusRelError).toBeLessThanOrEqual(1e-10);
    expect(decB.principalInertia[0]).toBeLessThanOrEqual(decB.principalInertia[1]);

    verifyRapierMassReadback(
      'Near-deg 1e-13',
      5.0,
      [0, 0, 0],
      tensorB,
      decB.principalInertia,
      decB.principalAxesQuat,
    );
  });

  it('verifies pure torque angular acceleration response alpha = I^-1 * tau in Rapier (identity and rotated poses)', () => {
    const props = composeCompositeMassProperties([
      { mass: 2.0, position: [0.35, 0.0, 0.0], inertia: boxInertia(2.0, 0.5, 0.1, 0.12) },
      { mass: 1.5, position: [0.0, 0.28, 0.15], inertia: boxInertia(1.5, 0.12, 0.4, 0.1) },
    ]);

    const poses: Array<{ name: string; rot: Quat }> = [
      { name: 'identity-pose', rot: [0, 0, 0, 1] },
      { name: 'rotated-pose', rot: quatNormalize([0.2, -0.35, 0.45, 0.79]) },
    ];

    const dt = 1 / 240;
    const tauWorld: Vec3 = [1.2, -0.85, 0.65];

    for (const pose of poses) {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      try {
        world.timestep = dt;

        const body = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setRotation({ x: pose.rot[0], y: pose.rot[1], z: pose.rot[2], w: pose.rot[3] })
            .setLinearDamping(0)
            .setAngularDamping(0)
            .setCanSleep(false),
        );
        world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(0), body);

        body.setAdditionalMassProperties(
          props.mass,
          { x: props.centerOfMass[0], y: props.centerOfMass[1], z: props.centerOfMass[2] },
          {
            x: props.principalInertia[0],
            y: props.principalInertia[1],
            z: props.principalInertia[2],
          },
          {
            x: props.principalAxesQuat[0],
            y: props.principalAxesQuat[1],
            z: props.principalAxesQuat[2],
            w: props.principalAxesQuat[3],
          },
          true,
        );
        body.recomputeMassPropertiesFromColliders();

        // Single small step from rest (omega=0 => gyroscopic term = 0)
        body.addTorque({ x: tauWorld[0], y: tauWorld[1], z: tauWorld[2] }, true);
        world.step();

        const angvel = body.angvel();
        const alphaMeasured: Vec3 = [angvel.x / dt, angvel.y / dt, angvel.z / dt];

        // Analytical world inertia: I_world = R_body * I_local * R_body^T
        const Rbody = quatToMat3(pose.rot);
        const Iworld = mat3Mul(mat3Mul(Rbody, props.inertiaTensor), mat3Transpose(Rbody));
        const alphaExact = mat3MulVec3(invertMat3(Iworld), tauWorld);

        const relErr = vec3Norm(vec3Sub(alphaMeasured, alphaExact)) / vec3Norm(alphaExact);
        console.info(
          `[PH02 Torque ${pose.name}] alphaExact=[${alphaExact.map((v) => v.toFixed(5)).join(', ')}], ` +
            `alphaMeas=[${alphaMeasured.map((v) => v.toFixed(5)).join(', ')}], relErr=${relErr.toExponential(2)}`,
        );

        expect(relErr).toBeLessThanOrEqual(1e-4);
      } finally {
        world.free();
      }
    }
  });

  it('validates quaternion canonicalization rules (Section 9) and rejects invalid inertia tensors', () => {
    const q1 = canonicalizeQuat([0.5, -0.5, 0.5, 0.5]);
    const q2 = canonicalizeQuat([-0.5, 0.5, -0.5, -0.5]);
    expect(q1).toEqual(q2);

    const qNearZeroW = canonicalizeQuat([-0, -1, 0, -5e-13]);
    expect(qNearZeroW).toEqual([0, 1, 0, 0]);
    expect(Object.is(qNearZeroW[0], -0)).toBe(false);

    expect(() => canonicalizeQuat([0, 0, 0, 1.0001])).toThrow(RangeError);
    expect(() => canonicalizeQuat([Number.NaN, 0, 0, 1])).toThrow(RangeError);

    expect(() => decomposeInertiaTensor([1, 0, 0, 0, -0.1, 0, 0, 0, 1])).toThrow(
      InertiaNumericalError,
    );

    expect(() => decomposeInertiaTensor([0.2, 0, 0, 0, 0.2, 0, 0, 0, 1.0])).toThrow(
      InertiaNumericalError,
    );
  });
});

describe('PH02: RapierPhysicsAdapter-backed W140 rotated cylinderX & vector L conservation (PR7-01, RL-041)', () => {
  it('preserves W140 flat-wheel inertia (Ix > Iy = Iz) with rotated density=0 cylinderX collider (relFrob <= 1e-5) and torque response', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      const m = 0.85;
      const r = 0.14;
      const w = 0.08;
      const expectedI = cylinderXInertia(m, w, r);
      const Ix = expectedI[0]; // 0.00833
      const Iy = expectedI[4]; // 0.0046183333...
      const Iz = expectedI[8]; // 0.0046183333...
      expect(Ix).toBeCloseTo(0.00833, 8);
      expect(Iy).toBeCloseTo(0.004618333333333333, 8);
      expect(Ix).toBeGreaterThan(Iy);

      adapter.createBody({
        id: 'w140',
        type: 'dynamic',
        translation: [0, 1, 0],
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
        explicitMassProperties: {
          mass: m,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [Ix, Iy, Iz],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });

      // Attach rotated density=0 cylinderX collider (30 deg around Z)
      const halfAngle = Math.PI / 12;
      adapter.createCollider({
        id: 'w140_col',
        bodyId: 'w140',
        shape: { kind: 'cylinderX', halfLength: w / 2, radius: r },
        localRotation: [0, 0, Math.sin(halfAngle), Math.cos(halfAngle)],
        frictionMu: 0.95,
        density: 0,
      });

      const st0 = adapter.getBodyState('w140');
      expect(Math.abs(st0.mass - m)).toBeLessThan(1e-6);

      const readbackI = reconstructInertiaTensor(st0.principalInertia, st0.inertiaFrame);
      const relFrob = mat3FrobeniusDiff(readbackI, expectedI) / mat3FrobeniusNorm(expectedI);
      expect(relFrob).toBeLessThanOrEqual(1e-5);

      // Torque response along principal axes (small torque over 0.1 s = 24 substeps so gyroscopic coupling is tiny)
      const tau: [number, number, number] = [0.005, 0.003, -0.002];
      const steps = 24;
      const t = steps / 240;
      for (let i = 0; i < steps; i++) {
        adapter.clearForcesAndTorques();
        adapter.addTorque('w140', tau);
        adapter.stepSubstep();
      }
      const st1 = adapter.getBodyState('w140');
      const expectedOmegaX = (tau[0] / Ix) * t;
      const expectedOmegaY = (tau[1] / Iy) * t;
      const expectedOmegaZ = (tau[2] / Iz) * t;
      expect(Math.abs(st1.angvel[0] - expectedOmegaX) / Math.abs(expectedOmegaX)).toBeLessThan(0.01);
      expect(Math.abs(st1.angvel[1] - expectedOmegaY) / Math.abs(expectedOmegaY)).toBeLessThan(0.01);
      expect(Math.abs(st1.angvel[2] - expectedOmegaZ) / Math.abs(expectedOmegaZ)).toBeLessThan(0.01);
    } finally {
      adapter.dispose();
    }
  });

  it('conserves world-frame VECTOR angular momentum ||L_end - L_0|| / ||L_0|| during torque-free precession (RL-041)', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      const I: [number, number, number] = [0.04, 0.07, 0.11];
      const omega0: [number, number, number] = [3.0, 2.0, 1.5];

      adapter.createBody({
        id: 'gyro',
        type: 'dynamic',
        translation: [0, 2, 0],
        rotation: [0, 0, 0, 1],
        angvel: omega0,
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
        explicitMassProperties: {
          mass: 2.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: I,
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'gyro_col',
        bodyId: 'gyro',
        shape: { kind: 'box', halfExtents: [0.2, 0.15, 0.1] },
        frictionMu: 0.5,
        density: 0,
      });

      const computeWorldL = (q: readonly [number, number, number, number], wWorld: readonly [number, number, number]): [number, number, number] => {
        const R = quatToMat3(q); // row-major 9-element
        // wBody = R^T * wWorld
        const wb0 = R[0] * wWorld[0] + R[3] * wWorld[1] + R[6] * wWorld[2];
        const wb1 = R[1] * wWorld[0] + R[4] * wWorld[1] + R[7] * wWorld[2];
        const wb2 = R[2] * wWorld[0] + R[5] * wWorld[1] + R[8] * wWorld[2];
        // Lb = I * wBody
        const lb0 = I[0] * wb0;
        const lb1 = I[1] * wb1;
        const lb2 = I[2] * wb2;
        // Lworld = R * Lb
        return [
          R[0] * lb0 + R[1] * lb1 + R[2] * lb2,
          R[3] * lb0 + R[4] * lb1 + R[5] * lb2,
          R[6] * lb0 + R[7] * lb1 + R[8] * lb2,
        ];
      };

      const st0 = adapter.getBodyState('gyro');
      const L0 = computeWorldL(st0.rotation, st0.angvel);
      const L0Norm = Math.hypot(L0[0], L0[1], L0[2]);

      for (let i = 0; i < 240; i++) {
        adapter.stepSubstep();
      }

      const stEnd = adapter.getBodyState('gyro');
      const LEnd = computeWorldL(stEnd.rotation, stEnd.angvel);
      const vecDiff = Math.hypot(LEnd[0] - L0[0], LEnd[1] - L0[1], LEnd[2] - L0[2]);
      const vecRelErr = vecDiff / L0Norm;

      // Verify non-trivial precession occurred (omega actually changed direction)
      const omegaDiff = Math.hypot(
        stEnd.angvel[0] - omega0[0],
        stEnd.angvel[1] - omega0[1],
        stEnd.angvel[2] - omega0[2],
      );
      expect(omegaDiff).toBeGreaterThan(0.1);
      // Vector L conservation
      expect(vecRelErr).toBeLessThan(0.02);
    } finally {
      adapter.dispose();
    }
  });

  it('conserves world-frame angular momentum vector L (component-wise & vector norm) and rotational KE T for asymmetric torque-free body (I1 < I2 < I3, non-axis-aligned omega) across 240Hz steps', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      // Physically realizable asymmetric box (3.0 kg, 0.50 x 0.30 x 0.16 m):
      // I1 = 0.0289 < I2 = 0.0689 < I3 = 0.0850 (I1 + I2 = 0.0978 > I3)
      const I: Vec3 = [0.0289, 0.0689, 0.085];
      const qFrame = canonicalizeQuat(quatNormalize([0.2, -0.3, 0.15, 0.92]));
      const qInit = canonicalizeQuat(quatNormalize([-0.15, 0.25, -0.35, 0.89]));
      const omega0: Vec3 = [2.4, 3.1, -1.7];

      adapter.createBody({
        id: 'asym_gyro',
        type: 'dynamic',
        translation: [0, 2, 0],
        rotation: qInit,
        angvel: omega0,
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
        explicitMassProperties: {
          mass: 3.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: I,
          angularInertiaLocalFrame: qFrame,
        },
      });
      adapter.createCollider({
        id: 'asym_gyro_col',
        bodyId: 'asym_gyro',
        shape: { kind: 'box', halfExtents: [0.25, 0.15, 0.08] },
        frictionMu: 0.5,
        density: 0,
      });

      const RFrame = quatToMat3(qFrame);
      const computeWorldLandT = (
        qBody: readonly [number, number, number, number],
        wWorld: readonly [number, number, number],
      ): { L: Vec3; T: number } => {
        const RBody = quatToMat3(qBody);
        const RTotal = mat3Mul(RBody, RFrame);
        // wPrincipal = RTotal^T * wWorld
        const wp0 = RTotal[0] * wWorld[0] + RTotal[3] * wWorld[1] + RTotal[6] * wWorld[2];
        const wp1 = RTotal[1] * wWorld[0] + RTotal[4] * wWorld[1] + RTotal[7] * wWorld[2];
        const wp2 = RTotal[2] * wWorld[0] + RTotal[5] * wWorld[1] + RTotal[8] * wWorld[2];
        // LPrincipal = diag(I1, I2, I3) * wPrincipal
        const lp0 = I[0] * wp0;
        const lp1 = I[1] * wp1;
        const lp2 = I[2] * wp2;
        // LWorld = RTotal * LPrincipal
        const L: Vec3 = [
          RTotal[0] * lp0 + RTotal[1] * lp1 + RTotal[2] * lp2,
          RTotal[3] * lp0 + RTotal[4] * lp1 + RTotal[5] * lp2,
          RTotal[6] * lp0 + RTotal[7] * lp1 + RTotal[8] * lp2,
        ];
        const T = 0.5 * (wWorld[0] * L[0] + wWorld[1] * L[1] + wWorld[2] * L[2]);
        return { L, T };
      };

      const st0 = adapter.getBodyState('asym_gyro');
      const { L: L0, T: T0 } = computeWorldLandT(st0.rotation, st0.angvel);
      const L0Norm = Math.hypot(L0[0], L0[1], L0[2]);
      expect(L0Norm).toBeGreaterThan(0.1);
      expect(T0).toBeGreaterThan(0.1);

      let maxLVecRelErr = 0;
      const maxLCompRelErr: [number, number, number] = [0, 0, 0];
      let maxTDriftRel = 0;
      let maxOmegaChange = 0;

      // 240 substeps = 1.0 s at 240 Hz
      for (let step = 0; step < 240; step++) {
        adapter.stepSubstep();
        const st = adapter.getBodyState('asym_gyro');
        for (let k = 0; k < 3; k++) {
          expect(Number.isFinite(st.angvel[k]!)).toBe(true);
        }
        for (let k = 0; k < 4; k++) {
          expect(Number.isFinite(st.rotation[k]!)).toBe(true);
        }

        const { L, T } = computeWorldLandT(st.rotation, st.angvel);
        const lVecErr = Math.hypot(L[0] - L0[0], L[1] - L0[1], L[2] - L0[2]) / L0Norm;
        maxLVecRelErr = Math.max(maxLVecRelErr, lVecErr);
        for (let k = 0; k < 3; k++) {
          const compErr = Math.abs(L[k]! - L0[k]!) / L0Norm;
          if (compErr > maxLCompRelErr[k]!) {
            maxLCompRelErr[k] = compErr;
          }
        }
        const tErr = Math.abs(T - T0) / T0;
        maxTDriftRel = Math.max(maxTDriftRel, tErr);

        const wChange = Math.hypot(
          st.angvel[0] - omega0[0],
          st.angvel[1] - omega0[1],
          st.angvel[2] - omega0[2],
        );
        maxOmegaChange = Math.max(maxOmegaChange, wChange);
      }

      console.info(
        `[PH02 Asymmetric Torque-Free 240Hz] maxLVecRelErr=${maxLVecRelErr.toExponential(3)}, ` +
          `maxLCompRelErr=[${maxLCompRelErr.map((v) => v.toExponential(3)).join(', ')}], ` +
          `maxTDriftRel=${maxTDriftRel.toExponential(3)}, maxOmegaChange=${maxOmegaChange.toFixed(4)}rad/s`,
      );

      // Genuine 3D asymmetric precession occurred
      expect(maxOmegaChange).toBeGreaterThan(0.5);
      // World-frame vector L conservation (both vector norm and every component)
      expect(maxLVecRelErr).toBeLessThan(0.02);
      expect(maxLCompRelErr[0]).toBeLessThan(0.02);
      expect(maxLCompRelErr[1]).toBeLessThan(0.02);
      expect(maxLCompRelErr[2]).toBeLessThan(0.02);
      // Rotational kinetic energy T conservation
      expect(maxTDriftRel).toBeLessThan(0.02);
    } finally {
      adapter.dispose();
    }
  });
});
