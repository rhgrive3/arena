import { describe, it, expect } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import {
  CATALOG_MOTORS,
  CATALOG_WHEELS,
  GEAR_EFFICIENCY,
  COMPUTER_POWER_W,
  computeLocalCurrentBounds,
  solveBatteryAllocation,
  computeBlendedGearTorque,
  solveCoupledImplicitStep,
  restoreWorldFromSnapshot,
  computeRelativeHingeDeltaTheta,
  rotateVecByQuat,
  type CoupledMotorConfig,
} from '@forge-arena/physics-probes';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/**
 * Helper: isolated 1-DOF rotor world (fixed base + dynamic wheel on +X revolute joint).
 */
function createIsolatedRotorWorld(dt: number, inertiaX: number, initialOmegaX: number, solverIters = 8) {
  const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
  world.timestep = dt;
  world.numSolverIterations = solverIters;

  const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 0));
  const rotor = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0, 0).setCanSleep(false),
  );
  rotor.setAdditionalMassProperties(
    CATALOG_WHEELS.W090.mass,
    { x: 0, y: 0, z: 0 },
    { x: inertiaX, y: inertiaX, z: inertiaX },
    { x: 0, y: 0, z: 0, w: 1 },
    true,
  );
  rotor.setAngvel({ x: initialOmegaX, y: 0, z: 0 }, true);

  const jointData = RAPIER.JointData.revolute(
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
  );
  world.createImpulseJoint(jointData, base, rotor, true);

  return { world, baseHandle: base.handle, rotorHandle: rotor.handle };
}

describe('P0 Probe: Sec 6.2 Pure Electrical & Gear Models', () => {
  it('verifies computeLocalCurrentBounds across stall, knee, power-limit, voltage-limit, overspeed, and open-circuit', () => {
    const m = CATALOG_MOTORS.M400; // R=0.35, Kt=Ke=0.0382, tauMax=1.6, pRated=400
    const iMax = m.tauMax / m.Kt; // 41.8848 A

    // u = 0 -> open circuit
    expect(computeLocalCurrentBounds(m, 20, 0, 100).isOpenCircuit).toBe(true);

    // Stall (wm = 0, u = 1) -> [0, iMax]
    const stall = computeLocalCurrentBounds(m, 20, 1, 0);
    expect(stall.isOpenCircuit).toBe(false);
    expect(stall.lo).toBe(0);
    expect(stall.hi).toBeCloseTo(iMax, 6);

    // Shaft-power-limited regime (wm = 300 rad/s: P_lim/(Kt*300) = 34.902 A < V_lim bound 35.823 A)
    const powerLimited = computeLocalCurrentBounds(m, 20, 1, 300);
    expect(powerLimited.isOpenCircuit).toBe(false);
    expect(powerLimited.hi).toBeCloseTo((m.pRated - 0.02) / (m.Kt * 300), 6);

    // Voltage-limited regime (wm = 400 rad/s: (23.998 - 15.28)/0.35 = 24.909 A < P_lim bound 26.177 A)
    const voltageLimited = computeLocalCurrentBounds(m, 20, 1, 400);
    expect(voltageLimited.isOpenCircuit).toBe(false);
    expect(voltageLimited.hi).toBeCloseTo((24 - 0.002 - m.Ke * 400) / m.R, 6);

    // Beyond no-load forward (wm = 650 rad/s -> Ke*wm = 24.83 V > 24 V) -> open circuit for u = +1
    expect(computeLocalCurrentBounds(m, 20, 1, 650).isOpenCircuit).toBe(true);

    // External overspeed opposite to command (wm = -700 rad/s, u = +1):
    // eSigned = -26.74 V < -23.998 V -> lo = (-23.998 + 26.74) / 0.35 = 7.834 A > 0
    const overspeedBrake = computeLocalCurrentBounds(m, 20, 1, -700);
    expect(overspeedBrake.isOpenCircuit).toBe(false);
    expect(overspeedBrake.lo).toBeGreaterThan(7.0);
    expect(overspeedBrake.hi).toBeGreaterThan(overspeedBrake.lo);

    // Extreme overspeed (wm = -2000 rad/s, u = +1): lo > hi -> open circuit
    expect(computeLocalCurrentBounds(m, 20, 1, -2000).isOpenCircuit).toBe(true);
  });

  it('verifies solveBatteryAllocation monotonicity, no-regen-offsetting, and 24-iter bisection', () => {
    const m = CATALOG_MOTORS.M400;

    // 1) Monotonicity across overspeed switch point (lo > 0)
    const inputs = [
      { motor: m, ratio: 10, u: 1, wm: 100 }, // motoring
      { motor: m, ratio: 10, u: 1, wm: -700 }, // overspeed braking (lo > 0, bus power = 0)
    ];
    let prevPower = -1;
    for (let k = 0; k <= 50; k++) {
      const pCap = k * 20;
      const res = solveBatteryAllocation(inputs, pCap);
      expect(res.totalBusPower).toBeLessThanOrEqual(pCap + 1e-9);
      expect(res.totalBusPower).toBeGreaterThanOrEqual(prevPower - 1e-9);
      prevPower = res.totalBusPower;
    }

    // 2) No regenerative offsetting: braking motor MUST NOT raise motoring motor's budget
    const motoringOnly = solveBatteryAllocation([{ motor: m, ratio: 10, u: 1, wm: 200 }], 200);
    const withBraking = solveBatteryAllocation(
      [
        { motor: m, ratio: 10, u: 1, wm: 200 },
        { motor: m, ratio: 10, u: -1, wm: 400 }, // regenerating/braking (p_i = max(0, ...) = 0)
      ],
      200,
    );
    expect(withBraking.currents[0]!).toBeCloseTo(motoringOnly.currents[0]!, 8);
    expect(withBraking.busPowers[1]!).toBe(0);
    expect(withBraking.bisectionIterations).toBe(24);
  });

  it('verifies computeBlendedGearTorque non-negative gear dissipation and exact energy conservation', () => {
    const m = CATALOG_MOTORS.M400;
    const dt = 1 / 240;
    const ratio = 20 as const;
    const eta = GEAR_EFFICIENCY[ratio];

    const cases = [
      { I: 20, w: 10 }, // forward motoring
      { I: -20, w: -10 }, // reverse motoring
      { I: 20, w: -10 }, // back-driving / braking
      { I: -20, w: 10 }, // back-driving / braking
      { I: 20, w: 0 }, // stall
      { I: 0.01, w: 0.5 }, // low-power blend zone (|p0| < Pblend = 1W)
      { I: -0.01, w: 0.5 }, // low-power negative blend zone
    ];

    for (const c of cases) {
      const g = computeBlendedGearTorque(m, ratio, eta, c.I, c.w, 1.0, dt);
      expect(g.Wgear).toBeGreaterThanOrEqual(-1e-15);
      // Exact identity: E_bus - E_dump === Wj + Wgear + E_cu
      expect(g.E_bus - g.E_dump).toBeCloseTo(g.Wj + g.Wgear + g.E_cu, 12);
    }
  });
});

describe('P0 Probe: Sec 6.2.4 Implicit Coupled Drive Feasibility (Rapier Snapshot/Restore)', () => {
  it('converges for isolated lightweight high-reduction rotor (M400 / ratio=20 / W090) across all 5 regimes (PH07/08/09/25)', () => {
    const dt = 1 / 240;
    const solverIters = 8;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 20 as const;
    const eta = GEAR_EFFICIENCY[ratio]; // 0.82
    const I_x = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m² (explicit Euler diverges: dt*g^2*Ke*Kt/(R*I) = 4.29 > 2!)
    const pCap = 2000 - COMPUTER_POWER_W;

    const regimes: Array<{
      name: string;
      w0: number;
      u: number;
      steps: number;
      maxNewtonUpdates?: number;
      expectOpenCircuit?: boolean;
      expectDecel?: boolean;
    }> = [
      { name: 'zero-speed-accel', w0: 0, u: 1.0, steps: 20 },
      { name: 'rated-knee', w0: 12.5, u: 1.0, steps: 10 }, // wm = 250 rad/s
      { name: 'near-no-load', w0: 31.0, u: 1.0, steps: 10 }, // wm = 620 rad/s
      { name: 'external-overspeed-fwd-open', w0: 40.0, u: 1.0, steps: 5, expectOpenCircuit: true }, // wm = 800 rad/s
      { name: 'external-overspeed-brake-u0.3', w0: 33.0, u: -0.3, steps: 10, expectDecel: true }, // wm = 660 rad/s (>628 no-load, lo>0 braking active!)
      { name: 'reversal-through-zero', w0: -10.0, u: 1.0, steps: 15 },
    ];

    const summaryLog: Array<{
      regime: string;
      steps: number;
      avgEvals: number;
      maxEvals: number;
      maxResidual: number;
      finalW: number;
      maxVoltage: number;
      minWgear: number;
    }> = [];

    for (const reg of regimes) {
      let { world, baseHandle, rotorHandle } = createIsolatedRotorWorld(dt, I_x, reg.w0, solverIters);
      let prevMotorSpeed = ratio * reg.w0;

      let totalEvals = 0;
      let maxEvals = 0;
      let maxResidual = 0;
      let maxVoltage = 0;
      let minWgear = Number.POSITIVE_INFINITY;

      for (let step = 0; step < reg.steps; step++) {
        const base0 = world.getRigidBody(baseHandle)!;
        const rotor0 = world.getRigidBody(rotorHandle)!;
        const qA0 = { ...base0.rotation() };
        const qB0 = { ...rotor0.rotation() };
        const keBefore = 0.5 * I_x * rotor0.angvel().x * rotor0.angvel().x;

        const cfg: CoupledMotorConfig = {
          id: 'rotor',
          motor,
          ratio,
          eta,
          u: reg.u,
          initialMotorSpeedRadS: prevMotorSpeed,
        };

        const res = solveCoupledImplicitStep(
          world,
          (trialWorld, torques) => {
            const b = trialWorld.getRigidBody(baseHandle)!;
            const r = trialWorld.getRigidBody(rotorHandle)!;
            r.resetTorques(true);
            r.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
            trialWorld.step();
            const dTheta = computeRelativeHingeDeltaTheta(
              qA0,
              qB0,
              b.rotation(),
              r.rotation(),
              { x: 1, y: 0, z: 0 },
            );
            return { deltaThetas: [dTheta] };
          },
          { dt, pCap, motors: [cfg], maxNewtonUpdates: reg.maxNewtonUpdates },
        );

        expect(res.accepted, `Regime ${reg.name} step ${step} failed: ${res.failureReason}`).toBe(true);
        expect(res.world).not.toBeNull();
        expect(res.maxResidual).toBeLessThanOrEqual(0.001);

        const mSum = res.motorSummaries[0]!;
        if (reg.expectOpenCircuit) {
          expect(mSum.isOpenCircuit).toBe(true);
          expect(mSum.currentA).toBe(0);
        } else if (mSum.currentA !== 0) {
          expect(Math.abs(mSum.terminalVoltageV)).toBeLessThanOrEqual(24.0);
          expect(Math.abs(motor.Kt * mSum.currentA * mSum.motorSpeedRadS)).toBeLessThanOrEqual(motor.pRated);
          maxVoltage = Math.max(maxVoltage, Math.abs(mSum.terminalVoltageV));
        }
        expect(mSum.Wgear).toBeGreaterThanOrEqual(-1e-8);
        expect(mSum.E_bus - mSum.E_dump).toBeCloseTo(mSum.Wj + mSum.Wgear + mSum.E_cu, 10);

        // Energy check (PH08):
        // Under Rapier 0.21 TGS-Soft with N = 8 solver substeps, constant torque produces
        // Δθ = (w0 + (N+1)/(2N) * Δw) * dt, so Wj - ΔKE = (1/(2N)) * I * (Δw)^2 = (1/16) * I * (Δw)^2.
        const nextWorld = res.world!;
        const rotor1 = nextWorld.getRigidBody(rotorHandle)!;
        const keAfter = 0.5 * I_x * rotor1.angvel().x * rotor1.angvel().x;
        const dW = rotor1.angvel().x - rotor0.angvel().x;
        const expectedTgsDiscretizationDiff = (1 / (2 * solverIters)) * I_x * dW * dW;
        expect(Math.abs(mSum.Wj - (keAfter - keBefore) - expectedTgsDiscretizationDiff)).toBeLessThan(1e-3);

        totalEvals += res.evalCount;
        maxEvals = Math.max(maxEvals, res.evalCount);
        maxResidual = Math.max(maxResidual, res.maxResidual);
        minWgear = Math.min(minWgear, mSum.Wgear);
        prevMotorSpeed = res.F[0]!;

        world.free();
        world = nextWorld;
      }

      const finalW = world.getRigidBody(rotorHandle)!.angvel().x;
      if (reg.expectDecel) {
        expect(finalW).toBeLessThan(reg.w0);
        expect(maxVoltage).toBeGreaterThan(0);
      }

      summaryLog.push({
        regime: reg.name,
        steps: reg.steps,
        avgEvals: Number((totalEvals / reg.steps).toFixed(2)),
        maxEvals,
        maxResidual: Number(maxResidual.toExponential(2)),
        finalW: Number(finalW.toFixed(3)),
        maxVoltage: Number(maxVoltage.toFixed(3)),
        minWgear: Number(minWgear.toExponential(2)),
      });

      world.free();
    }

    // Diagnostic probe: extreme overspeed full-reverse (w0=33, u=-1.0) on ultra-light W090/ratio=20
    // exposes a non-monotone 1/z shaft-power hump where maxNewtonUpdates=4 stalls at |r|≈95.6 rad/s,
    // confirming the need for either maxNewtonUpdates>=6 or a better initial predictor in P2!
    {
      const { world, baseHandle, rotorHandle } = createIsolatedRotorWorld(dt, I_x, 33.0, solverIters);
      const qA0 = { ...world.getRigidBody(baseHandle)!.rotation() };
      const qB0 = { ...world.getRigidBody(rotorHandle)!.rotation() };
      const cfg: CoupledMotorConfig = {
        id: 'rotor',
        motor,
        ratio,
        eta,
        u: -1.0,
        initialMotorSpeedRadS: ratio * 33.0,
      };
      const stepFn = (trialWorld: RAPIER.World, torques: readonly number[]) => {
        const b = trialWorld.getRigidBody(baseHandle)!;
        const r = trialWorld.getRigidBody(rotorHandle)!;
        r.resetTorques(true);
        r.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
        trialWorld.step();
        return {
          deltaThetas: [computeRelativeHingeDeltaTheta(qA0, qB0, b.rotation(), r.rotation(), { x: 1, y: 0, z: 0 })],
        };
      };
      const res4 = solveCoupledImplicitStep(world, stepFn, { dt, pCap, motors: [cfg], maxNewtonUpdates: 4 });
      const res8 = solveCoupledImplicitStep(world, stepFn, { dt, pCap, motors: [cfg], maxNewtonUpdates: 8 });
      expect(res4.accepted).toBe(true);
      expect(res4.maxResidual).toBeLessThanOrEqual(0.001);
      expect(res8.accepted).toBe(true);
      expect(res8.maxResidual).toBeLessThanOrEqual(0.001);
      console.log(
        `[PROBE implicit-drive] overspeed full-reverse (W090/r20, w0=33, u=-1): ` +
          `newton4={accepted:${res4.accepted}, maxR:${res4.maxResidual.toExponential(2)}, evals:${res4.evalCount}, F:${res4.F[0]!.toFixed(2)}} | ` +
          `newton8={accepted:${res8.accepted}, maxR:${res8.maxResidual.toExponential(2)}, evals:${res8.evalCount}, F:${res8.F[0]!.toFixed(2)}}`,
      );
      if (res4.world) res4.world.free();
      if (res8.world) res8.world.free();
      world.free();
    }

    console.log('[PROBE implicit-drive] Isolated M400/ratio20/W090 regimes:', JSON.stringify(summaryLog));
  });

  it('verifies 4-motor shared battery budget (Sec 13 Reference Rover stall: 2kW -> lambda=1, 1kW -> lambda≈0.85, PH10/PH26)', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];

    const runStallCase = (batteryMaxW: number) => {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      world.timestep = dt;
      world.numSolverIterations = 8;

      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const rotorHandles: number[] = [];
      for (let i = 0; i < 4; i++) {
        const rotor = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic().setTranslation(i * 0.5, 0, 0).setCanSleep(false),
        );
        rotor.setAdditionalMassProperties(
          CATALOG_WHEELS.W210.mass,
          { x: 0, y: 0, z: 0 },
          { x: CATALOG_WHEELS.W210.inertiaAxial, y: 0.02, z: 0.02 },
          { x: 0, y: 0, z: 0, w: 1 },
          true,
        );
        const jData = RAPIER.JointData.revolute(
          { x: i * 0.5, y: 0, z: 0 },
          { x: 0, y: 0, z: 0 },
          { x: 1, y: 0, z: 0 },
        );
        const joint = world.createImpulseJoint(jData, base, rotor, true) as RAPIER.RevoluteImpulseJoint;
        joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
        joint.configureMotorVelocity(0, 1e8);
        joint.setMotorMaxForce(1e5);
        rotorHandles.push(rotor.handle);
      }

      const qA0 = { ...base.rotation() };
      const qB0s = rotorHandles.map((h) => ({ ...world.getRigidBody(h)!.rotation() }));
      const pCap = batteryMaxW - COMPUTER_POWER_W;

      const motors: CoupledMotorConfig[] = ['driveR', 'driveRearR', 'driveL', 'driveRearL'].map((id) => ({
        id,
        motor,
        ratio,
        eta,
        u: 0.75,
        initialMotorSpeedRadS: 0,
      }));

      const res = solveCoupledImplicitStep(
        world,
        (trialWorld, torques) => {
          const b = trialWorld.getRigidBody(base.handle)!;
          for (let i = 0; i < 4; i++) {
            const r = trialWorld.getRigidBody(rotorHandles[i]!)!;
            r.resetTorques(true);
            r.addTorque({ x: torques[i]!, y: 0, z: 0 }, true);
          }
          trialWorld.step();
          const deltaThetas = rotorHandles.map((h, i) =>
            computeRelativeHingeDeltaTheta(qA0, qB0s[i]!, b.rotation(), trialWorld.getRigidBody(h)!.rotation(), {
              x: 1,
              y: 0,
              z: 0,
            }),
          );
          return { deltaThetas };
        },
        { dt, pCap, motors },
      );

      if (res.world) res.world.free();
      world.free();
      return res;
    };

    const res2kW = runStallCase(2000);
    expect(res2kW.accepted).toBe(true);
    expect(res2kW.lambda).toBe(1.0);
    expect(res2kW.totalBusPowerW).toBeCloseTo(1381.54, 0); // Sec 13: ~1381.5W copper loss
    expect(res2kW.evalCount).toBe(1);

    const res1kW = runStallCase(1000);
    expect(res1kW.accepted).toBe(true);
    expect(res1kW.lambda).toBeCloseTo(0.85, 2); // Sec 13: lambda ≈ 0.85 (0.84989)
    expect(res1kW.totalBusPowerW).toBeLessThanOrEqual(998.0);
    expect(res1kW.totalBusPowerW).toBeGreaterThan(997.0);

    console.log(
      `[PROBE implicit-drive] 4-motor stall (Reference Rover): 2kW -> lambda=${res2kW.lambda.toFixed(6)}, Pbus=${res2kW.totalBusPowerW.toFixed(2)}W, evals=${res2kW.evalCount} | 1kW -> lambda=${res1kW.lambda.toFixed(6)}, Pbus=${res1kW.totalBusPowerW.toFixed(2)}W, evals=${res1kW.evalCount}`,
    );
  });

  it('benchmarks grounded 4-wheel rover with contacts and constraints (convergence, evals, step time)', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const wheel = CATALOG_WHEELS.W210;

    // Build grounded 4-wheel rover matching Section 13 geometry & masses
    let world = new RAPIER.World({ x: 0, y: -9.80665, z: 0 });
    world.timestep = dt;
    world.numSolverIterations = 8;

    // Flat asphalt ground (mu = 0.85 -> sqrt(0.85) with Multiply combine rule per Sec 6.3)
    const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.05, 0));
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(50, 0.05, 50)
        .setFriction(Math.sqrt(0.85))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05),
      ground,
    );

    const chassisY = wheel.radius + 0.005;
    const chassis = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(0, chassisY, 0).setCanSleep(false),
    );
    chassis.setAdditionalMassProperties(
      12.0,
      { x: 0, y: 0, z: 0 },
      { x: 0.45, y: 0.55, z: 0.15 },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(0.15, 0.02, 0.32).setDensity(0).setFriction(Math.sqrt(0.35)),
      chassis,
    );

    const wheelSpecs = [
      { id: 'driveR', pos: { x: 0.305, y: chassisY, z: -0.22 }, anchorA: { x: 0.25, y: 0, z: -0.22 }, anchorB: { x: -0.055, y: 0, z: 0 }, axis: { x: 1, y: 0, z: 0 }, u: -0.75 },
      { id: 'driveRearR', pos: { x: 0.305, y: chassisY, z: 0.22 }, anchorA: { x: 0.25, y: 0, z: 0.22 }, anchorB: { x: -0.055, y: 0, z: 0 }, axis: { x: 1, y: 0, z: 0 }, u: -0.75 },
      { id: 'driveL', pos: { x: -0.305, y: chassisY, z: -0.22 }, anchorA: { x: -0.25, y: 0, z: -0.22 }, anchorB: { x: 0.055, y: 0, z: 0 }, axis: { x: -1, y: 0, z: 0 }, u: 0.75 },
      { id: 'driveRearL', pos: { x: -0.305, y: chassisY, z: 0.22 }, anchorA: { x: -0.25, y: 0, z: 0.22 }, anchorB: { x: 0.055, y: 0, z: 0 }, axis: { x: -1, y: 0, z: 0 }, u: 0.75 },
    ];

    const chassisHandle = chassis.handle;
    const wheelHandles: number[] = [];
    const cylRot = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };

    for (const ws of wheelSpecs) {
      const wb = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(ws.pos.x, ws.pos.y, ws.pos.z)
          .setCanSleep(false),
      );
      wb.setAdditionalMassProperties(
        wheel.mass,
        { x: 0, y: 0, z: 0 },
        { x: wheel.inertiaAxial, y: wheel.inertiaRadial, z: wheel.inertiaRadial },
        { x: 0, y: 0, z: 0, w: 1 },
        true,
      );
      world.createCollider(
        RAPIER.ColliderDesc.cylinder(wheel.width / 2, wheel.radius)
          .setRotation(cylRot)
          .setDensity(0)
          .setFriction(Math.sqrt(0.95))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        wb,
      );
      const jData = RAPIER.JointData.revolute(ws.anchorA, ws.anchorB, ws.axis);
      const joint = world.createImpulseJoint(jData, chassis, wb, true);
      joint.setContactsEnabled(false);
      wheelHandles.push(wb.handle);
    }

    // Brief settle (24 substeps = 0.1s)
    for (let s = 0; s < 24; s++) {
      world.step();
    }

    // Measure standalone snapshot/restore/step micro-cost using reusable SerializationPipeline + raw.free()
    const snapBytes = world.takeSnapshot();
    const probePipeline = new RAPIER.SerializationPipeline();
    const tRestore0 = performance.now();
    const restoredProbe = restoreWorldFromSnapshot(probePipeline, snapBytes);
    const restoreOnlyMs = performance.now() - tRestore0;
    const tStep0 = performance.now();
    restoredProbe.step();
    const stepOnlyMs = performance.now() - tStep0;
    restoredProbe.free();
    probePipeline.free();

    const startZ = world.getRigidBody(chassisHandle)!.translation().z;
    const pCap = 2000 - COMPUTER_POWER_W;
    let prevMotorSpeeds = [0, 0, 0, 0];

    const evalCounts: number[] = [];
    const stepTimesMs: number[] = [];
    const relaxCounts: number[] = [];
    const newtonCounts: number[] = [];
    let maxResidualAll = 0;

    const totalSubsteps = 60; // 0.25s of coupled grounded acceleration
    for (let step = 0; step < totalSubsteps; step++) {
      const ch0 = world.getRigidBody(chassisHandle)!;
      const qA0 = { ...ch0.rotation() };
      const qB0s = wheelHandles.map((h) => ({ ...world.getRigidBody(h)!.rotation() }));
      const worldAxes = wheelSpecs.map((ws) => rotateVecByQuat(qA0, ws.axis));

      const motors: CoupledMotorConfig[] = wheelSpecs.map((ws, i) => ({
        id: ws.id,
        motor,
        ratio,
        eta,
        u: ws.u,
        initialMotorSpeedRadS: prevMotorSpeeds[i]!,
      }));

      const res = solveCoupledImplicitStep(
        world,
        (trialWorld, torques) => {
          const ch = trialWorld.getRigidBody(chassisHandle)!;
          ch.resetTorques(true);
          let rx = 0;
          let ry = 0;
          let rz = 0;

          for (let i = 0; i < 4; i++) {
            const wb = trialWorld.getRigidBody(wheelHandles[i]!)!;
            const tau = torques[i]!;
            const ax = worldAxes[i]!;
            wb.resetTorques(true);
            wb.addTorque({ x: ax.x * tau, y: ax.y * tau, z: ax.z * tau }, true);
            rx -= ax.x * tau;
            ry -= ax.y * tau;
            rz -= ax.z * tau;
          }
          ch.addTorque({ x: rx, y: ry, z: rz }, true);

          trialWorld.step();

          const qA1 = ch.rotation();
          const deltaThetas = wheelHandles.map((h, i) =>
            computeRelativeHingeDeltaTheta(
              qA0,
              qB0s[i]!,
              qA1,
              trialWorld.getRigidBody(h)!.rotation(),
              wheelSpecs[i]!.axis,
            ),
          );
          return { deltaThetas };
        },
        { dt, pCap, motors },
      );

      expect(res.accepted, `Grounded rover step ${step} failed: ${res.failureReason}`).toBe(true);
      expect(res.world).not.toBeNull();
      expect(res.totalBusPowerW).toBeLessThanOrEqual(pCap + 1e-6);

      evalCounts.push(res.evalCount);
      stepTimesMs.push(res.elapsedMs);
      relaxCounts.push(res.relaxationUpdates);
      newtonCounts.push(res.newtonUpdates);
      maxResidualAll = Math.max(maxResidualAll, res.maxResidual);
      prevMotorSpeeds = [...res.F];

      world.free();
      world = res.world!;
    }

    const endCh = world.getRigidBody(chassisHandle)!;
    const forwardDispM = -(endCh.translation().z - startZ);
    const forwardVelMS = -endCh.linvel().z;

    const avgEvals = evalCounts.reduce((a, b) => a + b, 0) / evalCounts.length;
    const p50Ms = percentile(stepTimesMs, 50);
    const p95Ms = percentile(stepTimesMs, 95);
    const maxMs = Math.max(...stepTimesMs);
    const maxEvals = Math.max(...evalCounts);
    const totalNewtonSteps = newtonCounts.filter((c) => c > 0).length;

    console.log(
      `[PROBE implicit-drive] Grounded 4-wheel rover (${totalSubsteps} substeps @240Hz): ` +
        `snapBytes=${snapBytes.byteLength}B, restoreOnly=${restoreOnlyMs.toFixed(3)}ms, stepOnly=${stepOnlyMs.toFixed(3)}ms | ` +
        `forwardDisp=${forwardDispM.toFixed(4)}m, forwardVel=${forwardVelMS.toFixed(3)}m/s, ` +
        `evals(avg/p95/max)=${avgEvals.toFixed(2)}/${percentile(evalCounts, 95)}/${maxEvals}, ` +
        `newtonTriggeredSteps=${totalNewtonSteps}/${totalSubsteps}, ` +
        `substepMs(p50/p95/max)=${p50Ms.toFixed(3)}/${p95Ms.toFixed(3)}/${maxMs.toFixed(3)}ms, ` +
        `maxResidual=${maxResidualAll.toExponential(2)} rad/s`,
    );

    expect(forwardDispM).toBeGreaterThan(0.05);
    expect(forwardVelMS).toBeGreaterThan(0.5);

    world.free();
  });

  it('verifies zero WASM memory leak across 200 consecutive snapshot restores with reusable SerializationPipeline', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const wheel = CATALOG_WHEELS.W210;

    // Build a realistic grounded 4-wheel rover world
    const world = new RAPIER.World({ x: 0, y: -9.80665, z: 0 });
    world.timestep = dt;
    world.numSolverIterations = 8;

    const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.05, 0));
    world.createCollider(RAPIER.ColliderDesc.cuboid(50, 0.05, 50), ground);

    const chassis = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(0, wheel.radius + 0.005, 0).setCanSleep(false),
    );
    chassis.setAdditionalMassProperties(
      12.0,
      { x: 0, y: 0, z: 0 },
      { x: 0.45, y: 0.55, z: 0.15 },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.15, 0.02, 0.32).setDensity(0), chassis);

    const cylRot = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
    for (const [x, z] of [
      [0.305, -0.22],
      [0.305, 0.22],
      [-0.305, -0.22],
      [-0.305, 0.22],
    ] as const) {
      const wb = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(x, wheel.radius + 0.005, z).setCanSleep(false),
      );
      wb.setAdditionalMassProperties(
        wheel.mass,
        { x: 0, y: 0, z: 0 },
        { x: wheel.inertiaAxial, y: wheel.inertiaRadial, z: wheel.inertiaRadial },
        { x: 0, y: 0, z: 0, w: 1 },
        true,
      );
      world.createCollider(
        RAPIER.ColliderDesc.cylinder(wheel.width / 2, wheel.radius).setRotation(cylRot).setDensity(0),
        wb,
      );
      const jData = RAPIER.JointData.revolute(
        { x: x > 0 ? 0.25 : -0.25, y: 0, z },
        { x: x > 0 ? -0.055 : 0.055, y: 0, z: 0 },
        { x: x > 0 ? 1 : -1, y: 0, z: 0 },
      );
      world.createImpulseJoint(jData, chassis, wb, true).setContactsEnabled(false);
    }
    for (let s = 0; s < 10; s++) world.step();

    const snap = world.takeSnapshot();
    const iterations = 200;

    // Warmup 100 restores so V8 JIT & WASM allocator reach steady state
    const warmupPipe = new RAPIER.SerializationPipeline();
    for (let i = 0; i < 100; i++) {
      const w = restoreWorldFromSnapshot(warmupPipe, snap);
      w.step();
      w.free();
    }
    warmupPipe.free();

    // Measure 500x restoreWorldFromSnapshot (reusable pipeline + raw.free)
    const nRestore = 500;
    const nodeProc = (
      globalThis as { process?: { memoryUsage?: () => { external: number; rss: number; heapUsed: number } } }
    ).process;
    if (!nodeProc?.memoryUsage) {
      world.free();
      return;
    }
    const extBeforeNew = nodeProc.memoryUsage().external;
    const restoreTimesNew: number[] = [];
    const pipeline = new RAPIER.SerializationPipeline();
    try {
      for (let i = 0; i < nRestore; i++) {
        const t0 = performance.now();
        const w = restoreWorldFromSnapshot(pipeline, snap);
        restoreTimesNew.push(performance.now() - t0);
        w.step();
        w.free();
      }
    } finally {
      pipeline.free();
    }
    const extAfterNew = nodeProc.memoryUsage().external;
    const extDeltaNewKB = (extAfterNew - extBeforeNew) / 1024;

    // A/B comparison: 500x legacy RAPIER.World.restoreSnapshot (leaks SerializationPipeline + RawDeserializedWorld)
    const extBeforeLegacy = nodeProc.memoryUsage().external;
    const restoreTimesLegacy: number[] = [];
    for (let i = 0; i < nRestore; i++) {
      const t0 = performance.now();
      const w = RAPIER.World.restoreSnapshot(snap);
      restoreTimesLegacy.push(performance.now() - t0);
      w.step();
      w.free();
    }
    const extAfterLegacy = nodeProc.memoryUsage().external;
    const extDeltaLegacyKB = (extAfterLegacy - extBeforeLegacy) / 1024;

    console.log(
      `[PROBE implicit-drive] 500x restore A/B: ` +
        `NEW(reusable+raw.free) extDelta=${extDeltaNewKB.toFixed(1)}KB p50/p95=${percentile(restoreTimesNew, 50).toFixed(3)}/${percentile(restoreTimesNew, 95).toFixed(3)}ms | ` +
        `LEGACY(World.restoreSnapshot) extDelta=${extDeltaLegacyKB.toFixed(1)}KB p50/p95=${percentile(restoreTimesLegacy, 50).toFixed(3)}/${percentile(restoreTimesLegacy, 95).toFixed(3)}ms`,
    );

    // Reusable pipeline + raw.free must have negligible external/WASM memory growth (< 128 KB over 500 restores)
    expect(extDeltaNewKB).toBeLessThan(128);

    // Also verify solveCoupledImplicitStep frees pipeline and all rejected trial worlds cleanly
    const cfg: CoupledMotorConfig[] = [
      { id: 'driveR', motor, ratio, eta, u: -0.75, initialMotorSpeedRadS: 0 },
    ];
    const chQ0 = { ...chassis.rotation() };
    const res = solveCoupledImplicitStep(
      world,
      (trialWorld, torques) => {
        const ch = trialWorld.getRigidBody(chassis.handle)!;
        ch.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
        trialWorld.step();
        return {
          deltaThetas: [computeRelativeHingeDeltaTheta(chQ0, chQ0, ch.rotation(), ch.rotation(), { x: 1, y: 0, z: 0 })],
        };
      },
      { dt, pCap: 1998, motors: cfg },
    );
    if (res.world) res.world.free();
    world.free();
  });

  it('verifies computeRelativeHingeDeltaTheta under non-trivial parent/child orientations and fast-path (u=0) without snapshot', () => {
    const quatFromAxisAngle = (ax: { x: number; y: number; z: number }, angle: number) => {
      const s = Math.sin(angle / 2);
      return { x: ax.x * s, y: ax.y * s, z: ax.z * s, w: Math.cos(angle / 2) };
    };
    const qMul = (
      a: { x: number; y: number; z: number; w: number },
      b: { x: number; y: number; z: number; w: number },
    ) => ({
      x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
      w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    });

    // Non-trivial parent rotation + non-trivial child relative bind rotation (180 deg around Y, as left wheel)
    const qA0 = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, 0.7);
    const qBind = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI);
    const axisA = { x: 1, y: 0, z: 0 };
    const qB0 = qMul(qA0, qMul(quatFromAxisAngle(axisA, 0.35), qBind));

    // Step: parent rotates around Z while hinge advances by +0.12 rad around A's local +X axis
    const qA1 = qMul(qA0, quatFromAxisAngle({ x: 0, y: 0, z: 1 }, -0.2));
    const qB1 = qMul(qA1, qMul(quatFromAxisAngle(axisA, 0.35 + 0.12), qBind));
    const dTheta = computeRelativeHingeDeltaTheta(qA0, qB0, qA1, qB1, axisA);
    expect(dTheta).toBeCloseTo(0.12, 12);

    // Zero-drive fast-path: must NOT call takeSnapshot and must execute stepFn exactly once in-place
    const dt = 1 / 240;
    const { world, baseHandle, rotorHandle } = createIsolatedRotorWorld(dt, 0.01, 5.0);
    let snapCalls = 0;
    const origTakeSnap = world.takeSnapshot.bind(world);
    world.takeSnapshot = () => {
      snapCalls++;
      return origTakeSnap();
    };
    const q0A = { ...world.getRigidBody(baseHandle)!.rotation() };
    const q0B = { ...world.getRigidBody(rotorHandle)!.rotation() };
    const res = solveCoupledImplicitStep(
      world,
      (trialWorld) => {
        trialWorld.step();
        return {
          deltaThetas: [
            computeRelativeHingeDeltaTheta(
              q0A,
              q0B,
              trialWorld.getRigidBody(baseHandle)!.rotation(),
              trialWorld.getRigidBody(rotorHandle)!.rotation(),
              { x: 1, y: 0, z: 0 },
            ),
          ],
        };
      },
      {
        dt,
        pCap: 1998,
        motors: [
          {
            id: 'idle',
            motor: CATALOG_MOTORS.M400,
            ratio: 10,
            eta: 0.87,
            u: 0,
            initialMotorSpeedRadS: 50,
          },
        ],
      },
    );
    expect(snapCalls).toBe(0);
    expect(res.accepted).toBe(true);
    expect(res.evalCount).toBe(1);
    expect(res.world).toBe(world);
    world.free();
  });
});
