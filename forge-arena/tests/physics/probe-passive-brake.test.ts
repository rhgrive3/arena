import { describe, it, expect } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { CATALOG_MOTORS, CATALOG_WHEELS, GEAR_EFFICIENCY } from '@forge-arena/physics-probes';

/**
 * Helper: create a 1-DOF revolute joint along +X between a fixed (or dynamic) base
 * and a dynamic rotor with exact principal inertia I_x = inertiaX.
 */
function createRotorWorld(opts: {
  dt: number;
  inertiaX: number;
  baseDynamic?: boolean;
  baseInertiaX?: number;
  gravityY?: number;
  numSolverIterations?: number;
}) {
  const world = new RAPIER.World({ x: 0, y: opts.gravityY ?? 0, z: 0 });
  world.timestep = opts.dt;
  world.numSolverIterations = opts.numSolverIterations ?? 8;

  const baseDesc = opts.baseDynamic
    ? RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0, 0).setCanSleep(false)
    : RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 0);
  const base = world.createRigidBody(baseDesc);
  if (opts.baseDynamic) {
    const Ib = opts.baseInertiaX ?? 1.0;
    base.setAdditionalMassProperties(
      10.0,
      { x: 0, y: 0, z: 0 },
      { x: Ib, y: Ib, z: Ib },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
  }

  const rotorDesc = RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0, 0).setCanSleep(false);
  const rotor = world.createRigidBody(rotorDesc);
  rotor.setAdditionalMassProperties(
    1.0,
    { x: 0, y: 0, z: 0 },
    { x: opts.inertiaX, y: opts.inertiaX, z: opts.inertiaX },
    { x: 0, y: 0, z: 0, w: 1 },
    true,
  );

  const jointData = RAPIER.JointData.revolute(
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
  );
  const joint = world.createImpulseJoint(jointData, base, rotor, true) as RAPIER.RevoluteImpulseJoint;

  return { world, base, rotor, joint };
}

describe('P0 Probe: Rapier RevoluteImpulseJoint Passive Brake API (Sec 2.1 & 6.2.5)', () => {
  it('identifies units, inertia scaling, and timestep dependence of ForceBased vs AccelerationBased', () => {
    const dts = [1 / 240, 1 / 120];
    const inertias = [0.00162, 0.03969, 0.25]; // W090, W210, heavy rotor
    const tauLimit = 2.0; // N·m
    const omega0 = 50.0; // rad/s
    const highDamping = 1e6;
    const solverIters = 8;

    const forceBasedResults: Array<{ dt: number; I: number; measuredTorque: number; ratio: number }> = [];
    const accelBasedResults: Array<{ dt: number; I: number; measuredTorque: number; measuredAlpha: number }> = [];

    for (const dt of dts) {
      for (const I of inertias) {
        // 1) ForceBased saturated at maxForce = tauLimit
        {
          const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I, numSolverIterations: solverIters });
          rotor.setAngvel({ x: omega0, y: 0, z: 0 }, true);
          joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
          joint.configureMotorVelocity(0, highDamping);
          joint.setMotorMaxForce(tauLimit);

          world.step();
          const omega1 = rotor.angvel().x;
          const deltaOmega = omega1 - omega0;
          const measuredTorque = -I * (deltaOmega / dt);
          forceBasedResults.push({ dt, I, measuredTorque, ratio: measuredTorque / tauLimit });

          // In ForceBased, setMotorMaxForce(tauLimit) caps torque at tauLimit [N·m]
          // independent of both inertia I and timestep dt (within Rapier f32 tolerance).
          expect(measuredTorque).toBeCloseTo(tauLimit, 2);
          world.free();
        }

        // 2) AccelerationBased saturated at maxForce = tauLimit
        {
          const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I, numSolverIterations: solverIters });
          rotor.setAngvel({ x: omega0, y: 0, z: 0 }, true);
          joint.configureMotorModel(RAPIER.MotorModel.AccelerationBased);
          joint.configureMotorVelocity(0, highDamping);
          joint.setMotorMaxForce(tauLimit);

          world.step();
          const omega1 = rotor.angvel().x;
          const deltaOmega = omega1 - omega0;
          const measuredTorque = -I * (deltaOmega / dt);
          const measuredAlpha = -deltaOmega / dt;
          accelBasedResults.push({ dt, I, measuredTorque, measuredAlpha });
          world.free();
        }
      }
    }

    // Measure unsaturated damping behavior (small dampingFactor, large maxForce)
    // Rapier 0.21 uses TGS-Soft with `numSolverIterations` substeps (subDt = dt / numSolverIterations)
    const unsaturatedProbe: Array<{
      model: string;
      dt: number;
      I: number;
      damping: number;
      omega1: number;
      tgsPredForce: number;
      tgsPredAccel: number;
    }> = [];
    for (const dt of dts) {
      const I = 0.03969;
      const damping = 0.5;
      const subDt = dt / solverIters;
      for (const [name, model] of [
        ['ForceBased', RAPIER.MotorModel.ForceBased],
        ['AccelerationBased', RAPIER.MotorModel.AccelerationBased],
      ] as const) {
        const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I, numSolverIterations: solverIters });
        rotor.setAngvel({ x: 20.0, y: 0, z: 0 }, true);
        joint.configureMotorModel(model);
        joint.configureMotorVelocity(0, damping);
        joint.setMotorMaxForce(1e6);
        world.step();
        const omega1 = rotor.angvel().x;
        // TGS-Soft 8-substep implicit damping predictions:
        // ForceBased: w1 = w0 * (I / (I + subDt*c))^N
        // AccelBased: w1 = w0 * (1 / (1 + subDt*c))^N
        const tgsPredForce = 20.0 * Math.pow(I / (I + subDt * damping), solverIters);
        const tgsPredAccel = 20.0 * Math.pow(1 / (1 + subDt * damping), solverIters);
        unsaturatedProbe.push({ model: name, dt, I, damping, omega1, tgsPredForce, tgsPredAccel });
        world.free();
      }
    }

    console.log('[PROBE passive-brake] ForceBased saturated (N·m):', JSON.stringify(forceBasedResults));
    console.log('[PROBE passive-brake] AccelerationBased saturated:', JSON.stringify(accelBasedResults));
    console.log('[PROBE passive-brake] Unsaturated damping (TGS-8):', JSON.stringify(unsaturatedProbe));

    // Verify ForceBased unsaturated matches TGS-8 implicit damping (I / (I + (dt/8)*c))^8
    for (const row of unsaturatedProbe) {
      if (row.model === 'ForceBased') {
        expect(row.omega1).toBeCloseTo(row.tgsPredForce, 3);
      } else {
        expect(row.omega1).toBeCloseTo(row.tgsPredAccel, 3);
      }
    }
  });

  it('verifies sign convention, equal-and-opposite reaction torque, and zero self-acceleration / zero-crossing', () => {
    const dt = 1 / 240;
    const I_rotor = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m²
    const I_base = 0.2;

    // 1) Starting from rest -> stays exactly at 0
    {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I_rotor });
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e5);
      joint.setMotorMaxForce(10.0);
      for (let i = 0; i < 60; i++) {
        world.step();
        expect(Math.abs(rotor.angvel().x)).toBeLessThan(1e-7);
      }
      world.free();
    }

    // 2) Both positive and negative initial velocities stop cleanly without zero-crossing (no reverse self-acceleration)
    for (const w0 of [2.0, -2.0, 0.05, -0.05]) {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I_rotor });
      rotor.setAngvel({ x: w0, y: 0, z: 0 }, true);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e5);
      joint.setMotorMaxForce(10.0);

      const prevSign = Math.sign(w0);
      let prevSpeed = Math.abs(w0);
      for (let step = 0; step < 20; step++) {
        world.step();
        const w = rotor.angvel().x;
        if (Math.abs(w) > 1e-6) {
          expect(Math.sign(w)).toBe(prevSign);
        }
        expect(Math.abs(w)).toBeLessThanOrEqual(prevSpeed + 1e-6);
        prevSpeed = Math.abs(w);
      }
      expect(Math.abs(rotor.angvel().x)).toBeLessThan(1e-4);
      world.free();
    }

    // 3) Equal-and-opposite reaction torque on dynamic base (angular momentum conservation)
    {
      const { world, base, rotor, joint } = createRotorWorld({
        dt,
        inertiaX: I_rotor,
        baseDynamic: true,
        baseInertiaX: I_base,
      });
      rotor.setAngvel({ x: 40.0, y: 0, z: 0 }, true);
      base.setAngvel({ x: 0.0, y: 0, z: 0 }, true);
      const L0 = I_base * base.angvel().x + I_rotor * rotor.angvel().x;

      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e5);
      joint.setMotorMaxForce(0.5);

      for (let step = 0; step < 120; step++) {
        world.step();
        const L = I_base * base.angvel().x + I_rotor * rotor.angvel().x;
        expect(Math.abs(L - L0)).toBeLessThan(1e-4);
      }
      expect(Math.abs(rotor.angvel().x - base.angvel().x)).toBeLessThan(1e-3);
      world.free();
    }
  });

  it('verifies hill-hold (holding when |tau_ext| <= b*g*tauMax*eta, dissipative slip when exceeded)', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio]; // 0.87
    const b = 0.5;
    const tauBrakeMax = b * ratio * motor.tauMax * eta; // 6.96 N·m

    // Case A: External torque <= tauBrakeMax (90% load) -> holds stationary
    {
      const I = CATALOG_WHEELS.W210.inertiaAxial;
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(tauBrakeMax);

      const tauExt = 0.9 * tauBrakeMax; // 6.264 N·m
      let maxSpeed = 0;
      for (let step = 0; step < 240; step++) {
        rotor.resetTorques(true);
        rotor.addTorque({ x: tauExt, y: 0, z: 0 }, true);
        world.step();
        const w = Math.abs(rotor.angvel().x);
        if (w > maxSpeed) maxSpeed = w;
      }
      console.log(
        `[PROBE passive-brake] Hill-hold 90% load (${tauExt.toFixed(3)} / ${tauBrakeMax.toFixed(3)} N·m): maxSpeed=${maxSpeed.toExponential(3)} rad/s`,
      );
      expect(maxSpeed).toBeLessThan(1e-3);
      world.free();
    }

    // Case B: External torque > tauBrakeMax (120% load) -> slips at (tauExt - tauBrakeMax)/I
    {
      const I = CATALOG_WHEELS.W210.inertiaAxial;
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(tauBrakeMax);

      const tauExt = 1.2 * tauBrakeMax; // 8.352 N·m
      const expectedAlpha = (tauExt - tauBrakeMax) / I;
      for (let step = 0; step < 24; step++) {
        rotor.resetTorques(true);
        rotor.addTorque({ x: tauExt, y: 0, z: 0 }, true);
        world.step();
      }
      const actualAlpha = rotor.angvel().x / (24 * dt);
      console.log(
        `[PROBE passive-brake] Hill-slip 120% load: actualAlpha=${actualAlpha.toFixed(3)}, expectedAlpha=${expectedAlpha.toFixed(3)} rad/s²`,
      );
      expect(actualAlpha).toBeCloseTo(expectedAlpha, 0);
      expect(actualAlpha).toBeLessThan(tauExt / I);
      world.free();
    }
  });

  it('verifies overspeed braking does not vanish and strictly dissipates kinetic energy (PH11/PH19)', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const tauBrakeMax = 1.0 * ratio * motor.tauMax * eta; // 13.92 N·m
    const I = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m²

    // Diagnostic: Rapier 0.21 internal angular velocity cap (~60*pi = 188.4956 rad/s at dt=1/240)
    const diag: Array<{ label: string; w0: number; w1: number; measuredTorque: number }> = [];
    for (const w0 of [100, 150, 200, 250]) {
      {
        const { world, rotor } = createRotorWorld({ dt, inertiaX: I });
        rotor.setAngvel({ x: w0, y: 0, z: 0 }, true);
        world.step();
        const w1 = rotor.angvel().x;
        diag.push({ label: 'no-motor', w0, w1, measuredTorque: -I * ((w1 - w0) / dt) });
        world.free();
      }
      {
        const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
        rotor.setAngvel({ x: w0, y: 0, z: 0 }, true);
        joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
        joint.configureMotorVelocity(0, 1e6);
        joint.setMotorMaxForce(tauBrakeMax);
        world.step();
        const w1 = rotor.angvel().x;
        diag.push({ label: 'brake-13.92Nm', w0, w1, measuredTorque: -I * ((w1 - w0) / dt) });
        world.free();
      }
    }
    console.log('[PROBE passive-brake] Overspeed diagnostic:', JSON.stringify(diag));

    // Extreme overspeed: joint speed = 150 rad/s (motor speed = 1500 rad/s >> 628 rad/s no-load)
    const w0 = 150.0;
    const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
    rotor.setAngvel({ x: w0, y: 0, z: 0 }, true);
    joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    joint.configureMotorVelocity(0, 1e6);
    joint.setMotorMaxForce(tauBrakeMax);

    let prevKE = 0.5 * I * w0 * w0;
    let firstStepTorque = 0;

    for (let step = 0; step < 60; step++) {
      const wBefore = rotor.angvel().x;
      world.step();
      const wAfter = rotor.angvel().x;
      const ke = 0.5 * I * wAfter * wAfter;
      if (step === 0) {
        firstStepTorque = -I * ((wAfter - wBefore) / dt);
      }
      expect(ke).toBeLessThanOrEqual(prevKE + 1e-9);
      expect(wAfter).toBeGreaterThanOrEqual(-1e-5);
      prevKE = ke;
    }

    console.log(
      `[PROBE passive-brake] Overspeed (150 rad/s): firstStepTorque=${firstStepTorque.toFixed(3)} N·m (expected ${tauBrakeMax.toFixed(3)}), finalW=${rotor.angvel().x.toExponential(3)} rad/s`,
    );
    expect(firstStepTorque).toBeCloseTo(tauBrakeMax, 2);
    expect(Math.abs(rotor.angvel().x)).toBeLessThan(1e-3);
    world.free();
  });

  it('verifies bearing resistance (0.01 N·m cap) as a passive friction constraint (Sec 6.3)', () => {
    const dt = 1 / 240;
    const tauBearing = 0.01; // N·m (Section 6.3)
    const I = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m²

    // High speed: constant 0.01 N·m resisting torque
    {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
      rotor.setAngvel({ x: 10.0, y: 0, z: 0 }, true);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e4);
      joint.setMotorMaxForce(tauBearing);

      world.step();
      const w1 = rotor.angvel().x;
      const measuredTorque = -I * ((w1 - 10.0) / dt);
      console.log(
        `[PROBE passive-brake] Bearing resistance @10 rad/s: measuredTorque=${measuredTorque.toFixed(5)} N·m`,
      );
      expect(measuredTorque).toBeCloseTo(tauBearing, 4);
      world.free();
    }

    // Low speed near zero: stops cleanly without zero-crossing or oscillation
    {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
      rotor.setAngvel({ x: 0.01, y: 0, z: 0 }, true);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e4);
      joint.setMotorMaxForce(tauBearing);

      for (let step = 0; step < 30; step++) {
        world.step();
        const w = rotor.angvel().x;
        expect(w).toBeGreaterThanOrEqual(-1e-6);
        expect(w).toBeLessThanOrEqual(0.01 + 1e-6);
      }
      expect(Math.abs(rotor.angvel().x)).toBeLessThan(1e-5);
      world.free();
    }
  });
});
