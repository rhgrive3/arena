import { describe, it, expect } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { CATALOG_MOTORS, CATALOG_WHEELS, GEAR_EFFICIENCY } from '@forge-arena/physics-probes';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';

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
    ? RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(0, 0, 0)
        .setCanSleep(false)
        .setLinearDamping(0)
        .setAngularDamping(0)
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

  const rotorDesc = RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(0, 0, 0)
    .setCanSleep(false)
    .setLinearDamping(0)
    .setAngularDamping(0);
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

    for (const row of unsaturatedProbe) {
      if (row.model === 'ForceBased') {
        expect(row.omega1).toBeCloseTo(row.tgsPredForce, 3);
      } else {
        expect(row.omega1).toBeCloseTo(row.tgsPredAccel, 3);
      }
    }
  });

  it('verifies sign convention, equal-and-opposite reaction torque, mirrored axes (+X/-X), and zero self-acceleration / zero-crossing', () => {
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

    // 4) Mirrored-axis brake reaction (+X on bodyA, -X on bodyB rotated 180 deg around Y via revoluteWithAxes)
    for (const initW2 of [10.0, -10.0]) {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      world.timestep = dt;
      world.numSolverIterations = 8;

      const i1 = 0.05;
      const i2 = 0.01;
      const b1 = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setAdditionalMassProperties(2.0, { x: 0, y: 0, z: 0 }, { x: i1, y: i1, z: i1 }, { x: 0, y: 0, z: 0, w: 1 }),
      );
      const b2 = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setRotation({ x: 0, y: 1, z: 0, w: 0 })
          .setAngvel({ x: initW2, y: 0, z: 0 })
          .setAdditionalMassProperties(1.0, { x: 0, y: 0, z: 0 }, { x: i2, y: i2, z: i2 }, { x: 0, y: 0, z: 0, w: 1 }),
      );

      const jData = RAPIER.JointData.revoluteWithAxes(
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        { x: -1, y: 0, z: 0 },
      );
      const joint = world.createImpulseJoint(jData, b1, b2, true) as RAPIER.RevoluteImpulseJoint;
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(0.8);

      const L0 = i1 * 0 + i2 * initW2;
      let prevAbsRel = Math.abs(initW2);
      for (let step = 0; step < 30; step++) {
        world.step();
        const w1 = b1.angvel().x;
        const w2 = b2.angvel().x;
        const L = i1 * w1 + i2 * w2;
        expect(Math.abs(L - L0)).toBeLessThan(1e-5);
        const absRel = Math.abs(w2 - w1);
        expect(absRel).toBeLessThanOrEqual(prevAbsRel + 1e-6);
        prevAbsRel = absRel;
      }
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

  it('PROBE_ANGVEL_CLAMP: characterizes free-body Rapier π/(4·δ) angular velocity clamp across δ ∈ {1/120, 1/240, 1/480} and documents ratio 1 & ratio 3 impact', () => {
    const dts = [1 / 120, 1 / 240, 1 / 480] as const;
    const w0s = [150, 188, 210, 628.27] as const;
    const rows: Array<{
      dt: number;
      w0: number;
      w1: number;
      expectedClamp: number;
      expectedW1: number;
      clamped: boolean;
    }> = [];

    for (const dt of dts) {
      // Rapier 0.21 default max angular velocity per substep is π/4 rad -> ω_clamp = π / (4·δ)
      const expectedClamp = Math.PI / (4 * dt);
      for (const w0 of w0s) {
        const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
        world.timestep = dt;
        world.numSolverIterations = 8;

        // Clean free dynamic rigid body: no joints, no colliders, zero damping
        const body = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setCanSleep(false)
            .setLinearDamping(0)
            .setAngularDamping(0)
            .setAngvel({ x: w0, y: 0, z: 0 })
            .setAdditionalMassProperties(
              1.0,
              { x: 0, y: 0, z: 0 },
              { x: 0.01, y: 0.01, z: 0.01 },
              { x: 0, y: 0, z: 0, w: 1 },
            ),
        );

        world.step();
        const w1 = body.angvel().x;
        const expectedW1 = Math.min(w0, expectedClamp);
        rows.push({
          dt,
          w0,
          w1,
          expectedClamp,
          expectedW1,
          clamped: w0 > expectedClamp,
        });

        // Assert exact Rapier π/(4·δ) clamp within f32 tolerance
        expect(Math.abs(w1 - expectedW1)).toBeLessThan(1e-2);
        world.free();
      }
    }

    // Explicit characterization at FORGE ARENA substep δ = 1/240 s:
    //   ω_clamp = π / (4 / 240) = 60π ≈ 188.4956 rad/s
    //   M400 no-load motor speed = 24 / 0.0382 = 628.2723 rad/s
    //   - ratio = 1 -> joint no-load = 628.27 rad/s > 188.50 rad/s (CLAMPED by Rapier!)
    //   - ratio = 3 -> joint no-load = 209.42 rad/s > 188.50 rad/s (CLAMPED by Rapier!)
    //   - ratio = 5 -> joint no-load = 125.65 rad/s < 188.50 rad/s (unclamped)
    //   - ratio = 10 -> joint no-load = 62.83 rad/s < 188.50 rad/s (unclamped)
    //   - ratio = 20 -> joint no-load = 31.41 rad/s < 188.50 rad/s (unclamped)
    const clamp240 = Math.PI / (4 * (1 / 240));
    const m400NoLoad = CATALOG_MOTORS.M400.vNominal / CATALOG_MOTORS.M400.Ke;
    expect(clamp240).toBeCloseTo(188.495559, 4);
    expect(m400NoLoad / 1).toBeGreaterThan(clamp240);
    expect(m400NoLoad / 3).toBeGreaterThan(clamp240);
    expect(m400NoLoad / 5).toBeLessThan(clamp240);
    expect(m400NoLoad / 10).toBeLessThan(clamp240);
    expect(m400NoLoad / 20).toBeLessThan(clamp240);

    console.log(
      `[PROBE_ANGVEL_CLAMP] π/(4·δ) verified (δ=1/240 -> ${clamp240.toFixed(4)} rad/s; ` +
        `M400 ratio=1 [${(m400NoLoad / 1).toFixed(2)} rad/s] & ratio=3 [${(m400NoLoad / 3).toFixed(2)} rad/s] EXCEED clamp):`,
      JSON.stringify(rows),
    );
  });

  it('verifies overspeed braking does not vanish and strictly dissipates kinetic energy (PH11/PH19)', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const tauBrakeMax = 1.0 * ratio * motor.tauMax * eta; // 13.92 N·m
    const I = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m²

    // Extreme overspeed below Rapier's 60π clamp: joint speed = 150 rad/s (motor speed = 1500 rad/s >> 628 rad/s no-load)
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

  it('verifies bearing resistance (0.01 N·m), brake release residual (10 -> 0.01 N·m), addTorque coexistence, and prismatic passive friction (Sec 6.3)', () => {
    const dt = 1 / 240;
    const tauBearing = 0.01; // N·m (Section 6.3)
    const I = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m²

    // (a) High speed: constant 0.01 N·m resisting torque
    {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
      rotor.setAngvel({ x: 10.0, y: 0, z: 0 }, true);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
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

    // (b) Low speed near zero: stops cleanly without zero-crossing or oscillation
    {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I });
      rotor.setAngvel({ x: 0.01, y: 0, z: 0 }, true);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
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

    // (c) Brake release residual check: high brake (10 N·m) -> bearing only (0.01 N·m)
    {
      const inertia = 0.01;
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: inertia });
      rotor.setAngvel({ x: 50.0, y: 0, z: 0 }, true);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(10.0);
      for (let s = 0; s < 5; s++) {
        world.step();
      }
      const wBeforeRelease = rotor.angvel().x;
      joint.setMotorMaxForce(tauBearing);
      world.step();
      const wAfterRelease = rotor.angvel().x;
      const tauAfterRelease = -((inertia * (wAfterRelease - wBeforeRelease)) / dt);
      expect(Math.abs(tauAfterRelease - tauBearing)).toBeLessThan(1e-3);
      world.free();
    }

    // (d) Active addTorque + 0.01 N·m bearing friction coexistence
    {
      const inertia = 0.01;
      // Sub-threshold torque (0.005 N·m < 0.01 N·m) must be held at rest
      const sub = createRotorWorld({ dt, inertiaX: inertia });
      sub.joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      sub.joint.configureMotorVelocity(0, 1e6);
      sub.joint.setMotorMaxForce(tauBearing);
      sub.rotor.addTorque({ x: 0.005, y: 0, z: 0 }, true);
      sub.world.step();
      expect(Math.abs(sub.rotor.angvel().x)).toBeLessThan(1e-5);
      sub.world.free();

      // Above-threshold torque (0.5 N·m) must yield net 0.49 N·m acceleration
      const above = createRotorWorld({ dt, inertiaX: inertia });
      above.joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      above.joint.configureMotorVelocity(0, 1e6);
      above.joint.setMotorMaxForce(tauBearing);
      above.rotor.addTorque({ x: 0.5, y: 0, z: 0 }, true);
      above.world.step();
      const netAccelTorque = (inertia * above.rotor.angvel().x) / dt;
      expect(Math.abs(netAccelTorque - 0.49)).toBeLessThan(1e-3);
      above.world.free();
    }

    // (e) Prismatic joint passive friction check (1.5 N cap)
    {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      world.timestep = dt;
      world.numSolverIterations = 8;
      const mass = 1.0;
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const slider = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setLinvel(2.0, 0, 0)
          .setAdditionalMassProperties(
            mass,
            { x: 0, y: 0, z: 0 },
            { x: 0.01, y: 0.01, z: 0.01 },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      const pJoint = world.createImpulseJoint(
        RAPIER.JointData.prismatic(
          { x: 0, y: 0, z: 0 },
          { x: 0, y: 0, z: 0 },
          { x: 1, y: 0, z: 0 },
        ),
        base,
        slider,
        true,
      ) as RAPIER.PrismaticImpulseJoint;
      pJoint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      pJoint.configureMotorVelocity(0, 1e6);
      pJoint.setMotorMaxForce(1.5);
      world.step();
      const effForceN = -((mass * (slider.linvel().x - 2.0)) / dt);
      expect(Math.abs(effForceN - 1.5)).toBeLessThan(1e-2);
      world.free();
    }
  });

  it('NEG-09 negative control: explicit fixed-torque brake on W090 at w0=0.05 rad/s overshoots zero (w1*w0 < 0) and MUST FAIL passivity check', () => {
    const dt = 1 / 240;
    const I = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m²
    const w0 = 0.05; // rad/s
    const fixedBrakeTorqueNm = 1.0; // naive explicit opposing torque -sign(w0) * 1.0 N·m

    const { world, rotor } = createRotorWorld({ dt, inertiaX: I });
    rotor.setAngvel({ x: w0, y: 0, z: 0 }, true);
    const keBefore = 0.5 * I * w0 * w0;

    // Naive explicit fixed-torque brake (anti-pattern forbidden by Spec 6.2.5 & 6.3)
    rotor.addTorque({ x: -Math.sign(w0) * fixedBrakeTorqueNm, y: 0, z: 0 }, true);
    world.step();

    const w1 = rotor.angvel().x;
    const keAfter = 0.5 * I * w1 * w1;

    // Passivity verifier used by PH11/PH19: must have no zero-crossing AND non-increasing KE
    const passivityCheckPassed = w1 * w0 >= -1e-7 && keAfter <= keBefore + 1e-9;

    expect(w1 * w0).toBeLessThan(0); // Overshot zero into reverse!
    expect(keAfter).toBeGreaterThan(keBefore); // Injected spurious kinetic energy!
    expect(passivityCheckPassed).toBe(false); // Negative control MUST fail passivity!

    console.log(
      `[NEG-09] Explicit fixed-torque brake on W090: w0=${w0} -> w1=${w1.toFixed(4)} rad/s, ` +
        `KE=${keBefore.toExponential(3)} -> ${keAfter.toExponential(3)} J, passivityCheckPassed=${passivityCheckPassed}`,
    );
    world.free();
  });

  it('R1-04 adapter-backed: RapierPhysicsAdapter equal-opposite torque pairs, passive brake dissipation, and clearPassiveBrake free-spin / bearing restore', () => {
    const dt = 1 / 240;
    const I_chassis = 0.4; // kg·m²
    const I_wheel = CATALOG_WHEELS.W210.inertiaAxial; // 0.03969 kg·m²
    const I_eff = (I_chassis * I_wheel) / (I_chassis + I_wheel);

    const adapter = new RapierPhysicsAdapter({
      gravity: [0, 0, 0],
      substepDt: dt,
      internalSubsteps: 2,
      numSolverIterations: 8,
    });

    try {
      adapter.createBody({
        id: 'chassis',
        type: 'dynamic',
        translation: [0, 0, 0],
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        explicitMassProperties: {
          mass: 10.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [I_chassis, I_chassis, I_chassis],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });

      adapter.createBody({
        id: 'wheel',
        type: 'dynamic',
        translation: [0, 0, 0],
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        explicitMassProperties: {
          mass: CATALOG_WHEELS.W210.mass,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [I_wheel, 0.02, 0.02],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });

      adapter.createJoint({
        id: 'hinge',
        kind: 'revolute',
        bodyA: 'chassis',
        bodyB: 'wheel',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        contactsEnabled: false,
      });

      // (1a) Single pair via applyEqualOppositeTorquePair({ jointId, torque })
      const tauSingle = 2.0; // N·m (+ on wheel, - on chassis)
      const singleSteps = 20;
      for (let i = 0; i < singleSteps; i++) {
        adapter.clearForcesAndTorques();
        adapter.applyEqualOppositeTorquePair({ jointId: 'hinge', torque: tauSingle });
        adapter.stepSubstep();
      }

      const chassisAfterSingle = adapter.getBodyState('chassis');
      const wheelAfterSingle = adapter.getBodyState('wheel');
      const wC1 = chassisAfterSingle.angvel[0];
      const wW1 = wheelAfterSingle.angvel[0];
      const tSingle = singleSteps * dt;
      const L1 = I_chassis * wC1 + I_wheel * wW1;

      expect(wW1).toBeGreaterThan(0);
      expect(wC1).toBeLessThan(0);
      expect(Math.abs(wW1 - (tauSingle / I_wheel) * tSingle)).toBeLessThan(2e-2);
      expect(Math.abs(wC1 - (-tauSingle / I_chassis) * tSingle)).toBeLessThan(2e-2);
      expect(Math.abs(L1)).toBeLessThan(1e-5);

      // (1b) Batched pairs via applyEqualOppositeTorquePairs (jointId + explicit worldAxis)
      const tauBatchA = 1.0;
      const tauBatchB = 1.5;
      const tauBatchTotal = tauBatchA + tauBatchB; // 2.5 N·m
      const batchSteps = 10;
      for (let i = 0; i < batchSteps; i++) {
        adapter.clearForcesAndTorques();
        adapter.applyEqualOppositeTorquePairs([
          { jointId: 'hinge', torque: tauBatchA },
          { bodyA: 'chassis', bodyB: 'wheel', worldAxis: [1, 0, 0], torque: tauBatchB },
        ]);
        adapter.stepSubstep();
      }

      const chassisAfterBatch = adapter.getBodyState('chassis');
      const wheelAfterBatch = adapter.getBodyState('wheel');
      const wC2 = chassisAfterBatch.angvel[0];
      const wW2 = wheelAfterBatch.angvel[0];
      const tBatch = batchSteps * dt;
      const L2 = I_chassis * wC2 + I_wheel * wW2;
      const wRelStart = wW2 - wC2;

      expect(Math.abs(wW2 - wW1 - (tauBatchTotal / I_wheel) * tBatch)).toBeLessThan(2e-2);
      expect(Math.abs(wC2 - wC1 - (-tauBatchTotal / I_chassis) * tBatch)).toBeLessThan(2e-2);
      expect(Math.abs(L2)).toBeLessThan(1e-5);
      expect(wRelStart).toBeGreaterThan(5.0);

      // (2) setPassiveBrake(): monotonic KE dissipation to 0 without sign reversal
      adapter.clearForcesAndTorques();
      adapter.setPassiveBrake('hinge', 3.0, 1e6);

      let prevWheelKe = 0.5 * I_wheel * wW2 * wW2;
      let prevTotalKe = 0.5 * I_chassis * wC2 * wC2 + prevWheelKe;
      let minRelW = wRelStart;
      let maxMomentumDrift = Math.abs(L2);

      for (let step = 0; step < 120; step++) {
        adapter.stepSubstep();
        const c = adapter.getBodyState('chassis');
        const w = adapter.getBodyState('wheel');
        const wRel = w.angvel[0] - c.angvel[0];
        const wheelKe = 0.5 * I_wheel * w.angvel[0] * w.angvel[0];
        const totalKe = 0.5 * I_chassis * c.angvel[0] * c.angvel[0] + wheelKe;
        const L = I_chassis * c.angvel[0] + I_wheel * w.angvel[0];

        if (wRel < minRelW) minRelW = wRel;
        if (Math.abs(L) > maxMomentumDrift) maxMomentumDrift = Math.abs(L);

        expect(wRel).toBeGreaterThanOrEqual(-1e-6); // No sign reversal
        expect(wheelKe).toBeLessThanOrEqual(prevWheelKe + 1e-8); // Monotonic wheel KE dissipation
        expect(totalKe).toBeLessThanOrEqual(prevTotalKe + 1e-8); // Monotonic total KE dissipation

        prevWheelKe = wheelKe;
        prevTotalKe = totalKe;
      }

      const cBraked = adapter.getBodyState('chassis');
      const wBraked = adapter.getBodyState('wheel');
      const wRelBraked = wBraked.angvel[0] - cBraked.angvel[0];
      expect(Math.abs(wRelBraked)).toBeLessThan(1e-4);
      expect(Math.abs(wBraked.angvel[0])).toBeLessThan(1e-4);
      expect(prevWheelKe).toBeLessThan(1e-7);
      expect(maxMomentumDrift).toBeLessThan(1e-5);

      // (3) clearPassiveBrake(): restores free-spin, then low 0.01 N·m bearing resistance
      adapter.clearPassiveBrake('hinge');
      adapter.setBodyVelocity('chassis', [0, 0, 0], [0, 0, 0], true);
      adapter.setBodyVelocity('wheel', [0, 0, 0], [10.0, 0, 0], true);

      for (let i = 0; i < 24; i++) {
        adapter.stepSubstep();
      }
      const cFree = adapter.getBodyState('chassis');
      const wFree = adapter.getBodyState('wheel');
      const wRelFree = wFree.angvel[0] - cFree.angvel[0];
      expect(Math.abs(wRelFree - 10.0)).toBeLessThan(1e-3);

      // Low bearing resistance (0.01 N·m) after high-torque brake release
      adapter.setPassiveBrake('hinge', 0.01, 1e6);
      adapter.stepSubstep();
      const cBear = adapter.getBodyState('chassis');
      const wBear = adapter.getBodyState('wheel');
      const wRelBear = wBear.angvel[0] - cBear.angvel[0];
      const measuredBearingTorque = (I_eff * (wRelFree - wRelBear)) / dt;
      expect(Math.abs(measuredBearingTorque - 0.01)).toBeLessThan(1e-3);

      console.log(
        `[R1-04 adapter] wRelStart=${wRelStart.toFixed(3)} rad/s, L_drift=${maxMomentumDrift.toExponential(2)}, ` +
          `braked_wRel=${wRelBraked.toExponential(2)} (min=${minRelW.toExponential(2)}), ` +
          `freeSpin_wRel=${wRelFree.toFixed(4)}, bearingTorque=${measuredBearingTorque.toFixed(5)} N·m`,
      );
    } finally {
      adapter.dispose();
    }
  });

  it('verifies 240Hz passive brake static hold vs breakaway threshold, simultaneous active drive + brake row coexistence, and reaction torque conservation', () => {
    const dt = 1 / 240; // v1.3 240 Hz internal substep
    const I_chassis = 0.4; // kg·m²
    const I_wheel = CATALOG_WHEELS.W210.inertiaAxial; // 0.03969 kg·m²
    const I_eff = (I_chassis * I_wheel) / (I_chassis + I_wheel);

    // (a) Passive brake static hold vs breakaway threshold sweep
    const tauBrake = 4.0; // N·m
    const subThresholdFractions = [0.5, 0.95, 0.99];
    for (const frac of subThresholdFractions) {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I_wheel });
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(tauBrake);

      let maxAbsW = 0;
      for (let i = 0; i < 48; i++) {
        rotor.resetTorques(true);
        rotor.addTorque({ x: frac * tauBrake, y: 0, z: 0 }, true);
        world.step();
        maxAbsW = Math.max(maxAbsW, Math.abs(rotor.angvel().x));
      }
      expect(maxAbsW).toBeLessThan(1e-3);
      world.free();
    }

    const superThresholdFractions = [1.05, 1.25, 1.5];
    for (const frac of superThresholdFractions) {
      const { world, rotor, joint } = createRotorWorld({ dt, inertiaX: I_wheel });
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(tauBrake);

      const tauExt = frac * tauBrake;
      const steps = 24;
      for (let i = 0; i < steps; i++) {
        rotor.resetTorques(true);
        rotor.addTorque({ x: tauExt, y: 0, z: 0 }, true);
        world.step();
      }
      const expectedW = ((tauExt - tauBrake) / I_wheel) * (steps * dt);
      const measuredW = rotor.angvel().x;
      expect(measuredW).toBeGreaterThan(0);
      expect(Math.abs(measuredW - expectedW) / expectedW).toBeLessThan(0.02);
      world.free();
    }

    // (b) & (c) Simultaneous active drive torque + independent revolute passive brake row coexistence
    //           and equal-and-opposite reaction torque conservation on a 2-body dynamic rig
    const adapter = new RapierPhysicsAdapter({
      gravity: [0, 0, 0],
      substepDt: dt,
      internalSubsteps: 2,
      numSolverIterations: 8,
    });
    try {
      adapter.createBody({
        id: 'chassis',
        type: 'dynamic',
        translation: [0, 0, 0],
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        explicitMassProperties: {
          mass: 10.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [I_chassis, I_chassis, I_chassis],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createBody({
        id: 'wheel',
        type: 'dynamic',
        translation: [0, 0, 0],
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        explicitMassProperties: {
          mass: CATALOG_WHEELS.W210.mass,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [I_wheel, 0.02, 0.02],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createJoint({
        id: 'hinge',
        kind: 'revolute',
        bodyA: 'chassis',
        bodyB: 'wheel',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        contactsEnabled: false,
      });

      const brakeRowNm = 1.5;
      adapter.setPassiveBrake('hinge', brakeRowNm, 1e6);

      // Sub-threshold drive torque (1.0 N·m < 1.5 N·m brake row) -> holds static while conserving L=0
      for (let i = 0; i < 24; i++) {
        adapter.clearForcesAndTorques();
        adapter.applyEqualOppositeTorquePair({ jointId: 'hinge', torque: 1.0 });
        adapter.stepSubstep();
      }
      const cHold = adapter.getBodyState('chassis');
      const wHold = adapter.getBodyState('wheel');
      expect(Math.abs(wHold.angvel[0] - cHold.angvel[0])).toBeLessThan(1e-3);
      expect(Math.abs(I_chassis * cHold.angvel[0] + I_wheel * wHold.angvel[0])).toBeLessThan(1e-5);

      // Super-threshold active drive torque (4.0 N·m) + 1.5 N·m passive brake row -> net 2.5 N·m
      const driveNm = 4.0;
      const coexistSteps = 48;
      let maxLx = 0;
      let maxOffAxisL = 0;
      for (let i = 0; i < coexistSteps; i++) {
        adapter.clearForcesAndTorques();
        adapter.applyEqualOppositeTorquePair({ jointId: 'hinge', torque: driveNm });
        adapter.stepSubstep();
        const c = adapter.getBodyState('chassis');
        const w = adapter.getBodyState('wheel');
        const lx = I_chassis * c.angvel[0] + I_wheel * w.angvel[0];
        const ly = I_chassis * c.angvel[1] + 0.02 * w.angvel[1];
        const lz = I_chassis * c.angvel[2] + 0.02 * w.angvel[2];
        maxLx = Math.max(maxLx, Math.abs(lx));
        maxOffAxisL = Math.max(maxOffAxisL, Math.abs(ly), Math.abs(lz));
      }

      const cEnd = adapter.getBodyState('chassis');
      const wEnd = adapter.getBodyState('wheel');
      const wRelMeasured = wEnd.angvel[0] - cEnd.angvel[0];
      const wRelExpected = ((driveNm - brakeRowNm) / I_eff) * (coexistSteps * dt);

      expect(wEnd.angvel[0]).toBeGreaterThan(0);
      expect(cEnd.angvel[0]).toBeLessThan(0);
      expect(Math.abs(wRelMeasured - wRelExpected) / wRelExpected).toBeLessThan(0.01);
      expect(maxLx).toBeLessThan(1e-5);
      expect(maxOffAxisL).toBeLessThan(1e-5);
    } finally {
      adapter.dispose();
    }
  });
});
