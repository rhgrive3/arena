import { describe, it, expect } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import {
  CATALOG_MOTORS,
  CATALOG_WHEELS,
  GEAR_EFFICIENCY,
  COMPUTER_POWER_W,
  MAX_EVALS,
  V_LIM_RESERVE,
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
 * Clean substep-start helper (Spec 6.2.4): clears stale user forces and torques
 * from the previous substep BEFORE non-motor external/spring loads are applied
 * and BEFORE `solveCoupledImplicitStep` takes the substep checkpoint.
 */
function clearDynamicForcesAndTorques(world: RAPIER.World): void {
  world.bodies.forEach((b) => {
    if (b.isDynamic()) {
      b.resetForces(false);
      b.resetTorques(false);
    }
  });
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
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(0, 0, 0)
      .setCanSleep(false)
      .setLinearDamping(0)
      .setAngularDamping(0),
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
  it('verifies computeLocalCurrentBounds across stall, knee, power-limit, voltage-limit, overspeed, open-circuit, and NaN rejection', () => {
    const m = CATALOG_MOTORS.M400; // R=0.35, Kt=Ke=0.0382, tauMax=1.6, pRated=400
    const iMax = m.tauMax / m.Kt; // 41.8848 A

    // u = 0 -> open circuit
    expect(computeLocalCurrentBounds(m, 20, 0, 100).isOpenCircuit).toBe(true);

    // Non-finite inputs MUST throw (Spec 3.1)
    expect(() => computeLocalCurrentBounds(m, 20, Number.NaN, 100)).toThrow();
    expect(() => computeLocalCurrentBounds(m, 20, 1, Number.POSITIVE_INFINITY)).toThrow();
    expect(() => computeLocalCurrentBounds(m, 0, 1, 100)).toThrow();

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

  it('verifies solveBatteryAllocation monotonicity, no-regen-offsetting, 24-iter bisection, and canonical ID-order permutation invariance (CF08/PH26)', () => {
    const m = CATALOG_MOTORS.M400;

    // 1) Monotonicity across overspeed switch point (lo > 0)
    const inputs = [
      { id: 'mA', motor: m, ratio: 10, u: 1, wm: 100 }, // motoring
      { id: 'mB', motor: m, ratio: 10, u: 1, wm: -700 }, // overspeed braking (lo > 0, bus power = 0)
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
    const motoringOnly = solveBatteryAllocation([{ id: 'm1', motor: m, ratio: 10, u: 1, wm: 200 }], 200);
    const withBraking = solveBatteryAllocation(
      [
        { id: 'm1', motor: m, ratio: 10, u: 1, wm: 200 },
        { id: 'm2', motor: m, ratio: 10, u: -1, wm: 400 }, // regenerating/braking (p_i = max(0, ...) = 0)
      ],
      200,
    );
    expect(withBraking.currents[0]!).toBeCloseTo(motoringOnly.currents[0]!, 8);
    expect(withBraking.busPowers[1]!).toBe(0);
    expect(withBraking.bisectionIterations).toBe(24);

    // 3) Canonical ID-order permutation invariance (bit-exact lambda and totalBusPower)
    const baseMotors = [
      { id: 'driveR', motor: m, ratio: 10, u: -0.75, wm: 12.3456789 },
      { id: 'driveL', motor: m, ratio: 10, u: 0.75, wm: -11.9876543 },
      { id: 'driveRearR', motor: m, ratio: 10, u: -0.65, wm: 9.8765432 },
      { id: 'driveRearL', motor: m, ratio: 10, u: 0.85, wm: -14.1234567 },
    ];
    const permutedMotors = [baseMotors[2]!, baseMotors[0]!, baseMotors[3]!, baseMotors[1]!];
    const allocBase = solveBatteryAllocation(baseMotors, 998);
    const allocPerm = solveBatteryAllocation(permutedMotors, 998);
    expect(allocPerm.lambda).toBe(allocBase.lambda);
    expect(allocPerm.totalBusPower).toBe(allocBase.totalBusPower);
    expect(Object.is(allocBase.lambda, -0)).toBe(false);

    // 4) Non-finite pCap must throw
    expect(() => solveBatteryAllocation(baseMotors, Number.NaN)).toThrow();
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
  it('converges for isolated lightweight high-reduction rotor (M400 / ratio=20 / W090) across all 6 regimes (PH07/08/09/25)', () => {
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
        // Clean substep lifecycle: clear stale forces/torques BEFORE taking snapshot
        clearDynamicForcesAndTorques(world);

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
            // Never resetTorques inside trial stepFn — only add candidate motor torque!
            const b = trialWorld.getRigidBody(baseHandle)!;
            const r = trialWorld.getRigidBody(rotorHandle)!;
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
        expect(res.evalCount).toBeLessThanOrEqual(MAX_EVALS);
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
    {
      const { world, baseHandle, rotorHandle } = createIsolatedRotorWorld(dt, I_x, 33.0, solverIters);
      clearDynamicForcesAndTorques(world);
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
        r.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
        trialWorld.step();
        return {
          deltaThetas: [computeRelativeHingeDeltaTheta(qA0, qB0, b.rotation(), r.rotation(), { x: 1, y: 0, z: 0 })],
        };
      };
      const res4 = solveCoupledImplicitStep(world, stepFn, { dt, pCap, motors: [cfg], maxNewtonUpdates: 4 });
      const res8 = solveCoupledImplicitStep(world, stepFn, { dt, pCap, motors: [cfg], maxNewtonUpdates: 8 });
      expect(res4.accepted).toBe(true);
      expect(res4.evalCount).toBeLessThanOrEqual(MAX_EVALS);
      expect(res4.maxResidual).toBeLessThanOrEqual(0.001);
      expect(res8.accepted).toBe(true);
      expect(res8.evalCount).toBeLessThanOrEqual(MAX_EVALS);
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

  it('preserves off-center external force (addForceAtPoint) and external torque across multi-trial implicit drive steps without accumulating prior trial or prior substep motor torques', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 20 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const I_rotor = CATALOG_WHEELS.W090.inertiaAxial; // 0.00162 kg·m² -> triggers multiple trials per substep
    const pCap = 2000 - COMPUTER_POWER_W;

    let world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    world.timestep = dt;
    world.numSolverIterations = 8;

    const chassis = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(0, 0, 0)
        .setCanSleep(false)
        .setLinearDamping(0)
        .setAngularDamping(0),
    );
    chassis.setAdditionalMassProperties(
      4.0,
      { x: 0, y: 0, z: 0 },
      { x: 0.25, y: 0.25, z: 0.25 },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );

    const rotor = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(0, 0, 0)
        .setCanSleep(false)
        .setLinearDamping(0)
        .setAngularDamping(0),
    );
    rotor.setAdditionalMassProperties(
      CATALOG_WHEELS.W090.mass,
      { x: 0, y: 0, z: 0 },
      { x: I_rotor, y: I_rotor, z: I_rotor },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );

    const joint = world.createImpulseJoint(
      RAPIER.JointData.revolute({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
      chassis,
      rotor,
      true,
    );
    joint.setContactsEnabled(false);

    const chassisHandle = chassis.handle;
    const rotorHandle = rotor.handle;
    let prevMotorSpeed = 0;
    let sawMultiTrialStep = false;

    // Constant Spec-6.3-style off-center spring force on chassis + explicit external torque on rotor
    const springForce = { x: 0, y: 12.0, z: -5.0 };
    const springOffset = { x: 0, y: 0.15, z: 0.3 }; // lever arm r = (0, 0.15, 0.3) -> r × F = (-0.75 - 3.6 = -4.35, 0, 0)
    const extRotorTorque = { x: -1.25, y: 0, z: 0 };

    for (let step = 0; step < 5; step++) {
      // 1. Clean substep start: clear stale forces/torques from previous substep
      clearDynamicForcesAndTorques(world);

      const ch0 = world.getRigidBody(chassisHandle)!;
      const r0 = world.getRigidBody(rotorHandle)!;
      const chPos = ch0.translation();
      const worldSpringPoint = {
        x: chPos.x + springOffset.x,
        y: chPos.y + springOffset.y,
        z: chPos.z + springOffset.z,
      };

      // 2. Apply external/spring loads ONCE before taking the substep checkpoint
      ch0.addForceAtPoint(springForce, worldSpringPoint, true);
      r0.addTorque(extRotorTorque, true);

      // Snapshot the exact pre-motor userForce/userTorque on both bodies
      const expectedChForce = { ...ch0.userForce() };
      const expectedChTorque = { ...ch0.userTorque() };
      const expectedRForce = { ...r0.userForce() };
      const expectedRTorque = { ...r0.userTorque() };

      // Verify addForceAtPoint actually produced BOTH linear force and off-center torque
      expect(Math.abs(expectedChForce.y - 12.0)).toBeLessThan(1e-5);
      expect(Math.abs(expectedChTorque.x)).toBeGreaterThan(1.0);
      expect(Math.abs(expectedRTorque.x - extRotorTorque.x)).toBeLessThan(1e-5);

      // Also save a clean pre-step snapshot to verify committed state against an independent reference step
      const refSnap = world.takeSnapshot();

      const qA0 = { ...ch0.rotation() };
      const qB0 = { ...r0.rotation() };
      const worldAxis = rotateVecByQuat(qA0, { x: 1, y: 0, z: 0 });

      const cfg: CoupledMotorConfig = {
        id: 'drive0',
        motor,
        ratio,
        eta,
        u: 0.85,
        initialMotorSpeedRadS: prevMotorSpeed,
      };

      let trialIndex = 0;
      const res = solveCoupledImplicitStep(
        world,
        (trialWorld, torques) => {
          trialIndex++;
          const ch = trialWorld.getRigidBody(chassisHandle)!;
          const r = trialWorld.getRigidBody(rotorHandle)!;

          // (a) Verify external force + off-center spring torque + external rotor torque are
          //     preserved identically on EVERY trial, with ZERO leak from prior trials or prior substeps
          const chF = ch.userForce();
          const chT = ch.userTorque();
          const rF = r.userForce();
          const rT = r.userTorque();

          expect(chF.x).toBeCloseTo(expectedChForce.x, 5);
          expect(chF.y).toBeCloseTo(expectedChForce.y, 5);
          expect(chF.z).toBeCloseTo(expectedChForce.z, 5);
          expect(chT.x).toBeCloseTo(expectedChTorque.x, 5);
          expect(chT.y).toBeCloseTo(expectedChTorque.y, 5);
          expect(chT.z).toBeCloseTo(expectedChTorque.z, 5);

          expect(rF.x).toBeCloseTo(expectedRForce.x, 5);
          expect(rF.y).toBeCloseTo(expectedRForce.y, 5);
          expect(rF.z).toBeCloseTo(expectedRForce.z, 5);
          expect(rT.x).toBeCloseTo(expectedRTorque.x, 5);
          expect(rT.y).toBeCloseTo(expectedRTorque.y, 5);
          expect(rT.z).toBeCloseTo(expectedRTorque.z, 5);

          // (b) Add ONLY candidate equal-and-opposite motor torque (NEVER resetTorques!)
          const tau = torques[0]!;
          r.addTorque({ x: worldAxis.x * tau, y: worldAxis.y * tau, z: worldAxis.z * tau }, true);
          ch.addTorque({ x: -worldAxis.x * tau, y: -worldAxis.y * tau, z: -worldAxis.z * tau }, true);

          trialWorld.step();
          return {
            deltaThetas: [
              computeRelativeHingeDeltaTheta(qA0, qB0, ch.rotation(), r.rotation(), { x: 1, y: 0, z: 0 }),
            ],
          };
        },
        { dt, pCap, motors: [cfg] },
      );

      expect(res.accepted, `External-force preservation step ${step} failed: ${res.failureReason}`).toBe(true);
      expect(res.world).not.toBeNull();
      if (trialIndex > 1) sawMultiTrialStep = true;

      // (c) Verify committed world matches an independent single-step reference world with
      //     the exact same pre-step external/spring loads + committed motor torque
      const pipe = new RAPIER.SerializationPipeline();
      const refWorld = restoreWorldFromSnapshot(pipe, refSnap);
      pipe.free();
      const refCh = refWorld.getRigidBody(chassisHandle)!;
      const refR = refWorld.getRigidBody(rotorHandle)!;
      const committedTau = res.motorSummaries[0]!.torqueNm;
      refR.addTorque(
        { x: worldAxis.x * committedTau, y: worldAxis.y * committedTau, z: worldAxis.z * committedTau },
        true,
      );
      refCh.addTorque(
        { x: -worldAxis.x * committedTau, y: -worldAxis.y * committedTau, z: -worldAxis.z * committedTau },
        true,
      );
      refWorld.step();

      const nextCh = res.world!.getRigidBody(chassisHandle)!;
      const nextR = res.world!.getRigidBody(rotorHandle)!;
      expect(nextCh.linvel().y).toBe(refCh.linvel().y);
      expect(nextCh.linvel().z).toBe(refCh.linvel().z);
      expect(nextCh.angvel().x).toBe(refCh.angvel().x);
      expect(nextR.angvel().x).toBe(refR.angvel().x);
      // Chassis must have accelerated along +Y from the preserved off-center spring force
      expect(nextCh.linvel().y).toBeGreaterThan(0);

      refWorld.free();
      prevMotorSpeed = res.F[0]!;
      world.free();
      world = res.world!;
    }

    expect(sawMultiTrialStep).toBe(true);
    world.free();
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

      clearDynamicForcesAndTorques(world);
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

  it('benchmarks grounded 4-wheel rover with contacts and constraints (convergence, evals, step time, eRemainingJ)', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const wheel = CATALOG_WHEELS.W210;

    // Build grounded 4-wheel rover matching Section 13 geometry & masses
    let world = new RAPIER.World({ x: 0, y: -9.80665, z: 0 });
    world.timestep = dt;
    world.numSolverIterations = 8;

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

    for (let s = 0; s < 24; s++) {
      world.step();
    }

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
    let eRemainingJ = 180_000;
    let prevMotorSpeeds = [0, 0, 0, 0];

    const evalCounts: number[] = [];
    const stepTimesMs: number[] = [];
    const newtonCounts: number[] = [];
    let maxResidualAll = 0;

    const totalSubsteps = 60;
    for (let step = 0; step < totalSubsteps; step++) {
      clearDynamicForcesAndTorques(world);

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
          let rx = 0;
          let ry = 0;
          let rz = 0;

          for (let i = 0; i < 4; i++) {
            const wb = trialWorld.getRigidBody(wheelHandles[i]!)!;
            const tau = torques[i]!;
            const ax = worldAxes[i]!;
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
        { dt, pCap, eRemainingJ, motors },
      );

      expect(res.accepted, `Grounded rover step ${step} failed: ${res.failureReason}`).toBe(true);
      expect(res.world).not.toBeNull();
      expect(res.evalCount).toBeLessThanOrEqual(MAX_EVALS);
      expect(res.totalBusPowerW).toBeLessThanOrEqual(pCap + 1e-6);
      expect(res.totalBusEnergyJ).toBeLessThanOrEqual(eRemainingJ);

      eRemainingJ -= res.totalBusEnergyJ;
      evalCounts.push(res.evalCount);
      stepTimesMs.push(res.elapsedMs);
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

  it('verifies grounded wall-push stall (RL-065) and 18.435 deg slope rollback-to-climb (PH19)', () => {
    const dt = 1 / 240;
    const gravity = 9.80665;
    const slopeRad = Math.atan(1 / 3); // 18.4349488 deg (practice-01)
    const wheelRadius = 0.14;
    const wheelMass = 0.85;
    const chassisMass = 4.15;
    const iWheelX = 0.5 * wheelMass * wheelRadius * wheelRadius;
    const qYtoX = { x: 0, y: 0, z: -Math.SQRT1_2, w: Math.SQRT1_2 };
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const pCap = 2000 - COMPUTER_POWER_W;

    // (a) Flat ground launch + wall-push stall (RL-065: must check BOTH Cu loss > 0.1 AND final speed < 0.1)
    let wallStallCuEnergyJ = 0;
    let wallStallFinalSpeedMps = 0;
    {
      let world = new RAPIER.World({ x: 0, y: -gravity, z: 0 });
      world.timestep = dt;
      world.numSolverIterations = 8;

      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(5, 0.1, 10)
          .setTranslation(0, -0.1, 0)
          .setFriction(Math.sqrt(0.85))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        ground,
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(2, 0.5, 0.1)
          .setTranslation(0, 0.5, -0.45)
          .setFriction(Math.sqrt(0.85))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        ground,
      );

      const chassis = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setTranslation(0, wheelRadius + 0.001, 0)
          .lockRotations()
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setAdditionalMassProperties(
            chassisMass,
            { x: 0, y: 0, z: 0 },
            { x: 0.2, y: 0.2, z: 0.2 },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      const wheel = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setTranslation(0, wheelRadius + 0.001, 0)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setAdditionalMassProperties(
            wheelMass,
            { x: 0, y: 0, z: 0 },
            { x: iWheelX, y: iWheelX, z: iWheelX },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.04, wheelRadius)
          .setRotation(qYtoX)
          .setDensity(0)
          .setFriction(Math.sqrt(0.95))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        wheel,
      );
      const joint = world.createImpulseJoint(
        RAPIER.JointData.revolute({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
        chassis,
        wheel,
        true,
      ) as RAPIER.RevoluteImpulseJoint;
      joint.setContactsEnabled(false);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(0.01);

      const chHandle = chassis.handle;
      const whHandle = wheel.handle;
      for (let i = 0; i < 10; i++) world.step();

      let zPrev = 0;
      for (let s = 0; s < 80; s++) {
        clearDynamicForcesAndTorques(world);
        const qA0 = { ...world.getRigidBody(chHandle)!.rotation() };
        const qB0 = { ...world.getRigidBody(whHandle)!.rotation() };
        const res = solveCoupledImplicitStep(
          world,
          (trialWorld, torques) => {
            const ch = trialWorld.getRigidBody(chHandle)!;
            const wh = trialWorld.getRigidBody(whHandle)!;
            wh.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
            ch.addTorque({ x: -torques[0]!, y: 0, z: 0 }, true);
            trialWorld.step();
            return {
              deltaThetas: [
                computeRelativeHingeDeltaTheta(qA0, qB0, ch.rotation(), wh.rotation(), { x: 1, y: 0, z: 0 }),
              ],
            };
          },
          {
            dt,
            pCap,
            motors: [{ id: 'wheel0', motor, ratio, eta, u: -0.6, initialMotorSpeedRadS: zPrev }],
          },
        );
        expect(res.accepted, `Wall-stall step ${s} failed: ${res.failureReason}`).toBe(true);
        if (s >= 50) wallStallCuEnergyJ += res.totalCopperLossJ;
        zPrev = res.F[0]!;
        world.free();
        world = res.world!;
      }
      wallStallFinalSpeedMps = Math.abs(world.getRigidBody(chHandle)!.linvel().z);
      world.free();
    }

    expect(wallStallCuEnergyJ).toBeGreaterThan(0.1);
    expect(wallStallFinalSpeedMps).toBeLessThan(0.1);

    // (b) 18.435 deg slope rollback -> reverse drive to climb (PH19)
    let slopeStartedRollingBack = false;
    let slopeRecoveredForwardClimb = false;
    {
      let world = new RAPIER.World({ x: 0, y: -gravity, z: 0 });
      world.timestep = dt;
      world.numSolverIterations = 8;

      const qSlope = { x: Math.sin(slopeRad / 2), y: 0, z: 0, w: Math.cos(slopeRad / 2) };
      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setRotation(qSlope));
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(2, 0.1, 8)
          .setTranslation(0, -0.1, 0)
          .setFriction(Math.sqrt(0.85))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        ground,
      );

      const spawnY = wheelRadius * Math.cos(slopeRad) + 0.001;
      const spawnZ = wheelRadius * Math.sin(slopeRad);
      const chassis = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setTranslation(0, spawnY, spawnZ)
          .lockRotations()
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setAdditionalMassProperties(
            chassisMass,
            { x: 0, y: 0, z: 0 },
            { x: 0.2, y: 0.2, z: 0.2 },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      const wheel = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setTranslation(0, spawnY, spawnZ)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setAdditionalMassProperties(
            wheelMass,
            { x: 0, y: 0, z: 0 },
            { x: iWheelX, y: iWheelX, z: iWheelX },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.04, wheelRadius)
          .setRotation(qYtoX)
          .setDensity(0)
          .setFriction(Math.sqrt(0.95))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05),
        wheel,
      );
      const joint = world.createImpulseJoint(
        RAPIER.JointData.revolute({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
        chassis,
        wheel,
        true,
      ) as RAPIER.RevoluteImpulseJoint;
      joint.setContactsEnabled(false);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(0.01);

      const chHandle = chassis.handle;
      const whHandle = wheel.handle;
      let zPrev = 0;

      // Coast downhill (+Z) for 30 substeps with u = 0
      for (let s = 0; s < 30; s++) {
        clearDynamicForcesAndTorques(world);
        const qA0 = { ...world.getRigidBody(chHandle)!.rotation() };
        const qB0 = { ...world.getRigidBody(whHandle)!.rotation() };
        const res = solveCoupledImplicitStep(
          world,
          (trialWorld) => {
            trialWorld.step();
            return {
              deltaThetas: [
                computeRelativeHingeDeltaTheta(
                  qA0,
                  qB0,
                  trialWorld.getRigidBody(chHandle)!.rotation(),
                  trialWorld.getRigidBody(whHandle)!.rotation(),
                  { x: 1, y: 0, z: 0 },
                ),
              ],
            };
          },
          {
            dt,
            pCap,
            motors: [{ id: 'slopeWheel', motor, ratio, eta, u: 0, initialMotorSpeedRadS: zPrev }],
          },
        );
        expect(res.accepted).toBe(true);
        zPrev = res.F[0]!;
        world.free();
        world = res.world!;
      }
      slopeStartedRollingBack = world.getRigidBody(chHandle)!.linvel().z > 0.1;

      // Apply forward climb command (-0.8) for 70 substeps -> must arrest rollback and climb (-Z)
      for (let s = 0; s < 70; s++) {
        clearDynamicForcesAndTorques(world);
        const qA0 = { ...world.getRigidBody(chHandle)!.rotation() };
        const qB0 = { ...world.getRigidBody(whHandle)!.rotation() };
        const res = solveCoupledImplicitStep(
          world,
          (trialWorld, torques) => {
            const ch = trialWorld.getRigidBody(chHandle)!;
            const wh = trialWorld.getRigidBody(whHandle)!;
            wh.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
            ch.addTorque({ x: -torques[0]!, y: 0, z: 0 }, true);
            trialWorld.step();
            return {
              deltaThetas: [
                computeRelativeHingeDeltaTheta(qA0, qB0, ch.rotation(), wh.rotation(), { x: 1, y: 0, z: 0 }),
              ],
            };
          },
          {
            dt,
            pCap,
            motors: [{ id: 'slopeWheel', motor, ratio, eta, u: -0.8, initialMotorSpeedRadS: zPrev }],
          },
        );
        expect(res.accepted, `Slope climb step ${s} failed: ${res.failureReason}`).toBe(true);
        zPrev = res.F[0]!;
        world.free();
        world = res.world!;
      }
      slopeRecoveredForwardClimb = world.getRigidBody(chHandle)!.linvel().z < -0.1;
      world.free();
    }

    expect(slopeStartedRollingBack).toBe(true);
    expect(slopeRecoveredForwardClimb).toBe(true);
    console.log(
      `[PROBE implicit-drive] Wall-stall: Cu=${wallStallCuEnergyJ.toFixed(3)}J, finalSpeed=${wallStallFinalSpeedMps.toFixed(4)}m/s | Slope 18.435deg rollback=${slopeStartedRollingBack}, climb=${slopeRecoveredForwardClimb}`,
    );
  });

  it('verifies zero WASM memory leak across 500 consecutive snapshot restores with reusable SerializationPipeline', () => {
    const dt = 1 / 240;
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const wheel = CATALOG_WHEELS.W210;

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

    const warmupPipe = new RAPIER.SerializationPipeline();
    for (let i = 0; i < 100; i++) {
      const w = restoreWorldFromSnapshot(warmupPipe, snap);
      w.step();
      w.free();
    }
    warmupPipe.free();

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

    expect(extDeltaNewKB).toBeLessThan(128);

    clearDynamicForcesAndTorques(world);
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

  it('verifies computeRelativeHingeDeltaTheta quaternion double-cover sign canonicalization (Red-Team PR7-02) and wrap rejection', () => {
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
    const qNeg = (q: { x: number; y: number; z: number; w: number }) => ({
      x: -q.x,
      y: -q.y,
      z: -q.z,
      w: -q.w,
    });

    const axisA = { x: 1, y: 0, z: 0 };
    const id = { x: 0, y: 0, z: 0, w: 1 };

    // Red-Team PR7-02 regression: negated qB1 (qDelta.w < 0) MUST return +0.01 rad, NOT -6.273 rad!
    const qB1Pos = quatFromAxisAngle(axisA, 0.01);
    const qB1Neg = qNeg(qB1Pos);
    expect(computeRelativeHingeDeltaTheta(id, id, id, qB1Pos, axisA)).toBeCloseTo(0.01, 12);
    expect(computeRelativeHingeDeltaTheta(id, id, id, qB1Neg, axisA)).toBeCloseTo(0.01, 12);

    // Non-trivial parent rotation + 180 deg bind rotation + negated qB1
    const qA0 = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, 0.7);
    const qBind = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI);
    const qB0 = qMul(qA0, qMul(quatFromAxisAngle(axisA, 0.35), qBind));
    const qA1 = qMul(qA0, quatFromAxisAngle({ x: 0, y: 0, z: 1 }, -0.2));
    const qB1 = qMul(qA1, qMul(quatFromAxisAngle(axisA, 0.35 + 0.12), qBind));
    expect(computeRelativeHingeDeltaTheta(qA0, qB0, qA1, qB1, axisA)).toBeCloseTo(0.12, 12);
    expect(computeRelativeHingeDeltaTheta(qA0, qB0, qA1, qNeg(qB1), axisA)).toBeCloseTo(0.12, 12);

    // Wrap-exceeded guard (|Δθ| >= π - 1e-3) must be rejected by solveCoupledImplicitStep
    const dt = 1 / 240;
    const { world } = createIsolatedRotorWorld(dt, 0.01, 0);
    const wrapRes = solveCoupledImplicitStep(
      world,
      (trialWorld) => {
        trialWorld.step();
        return { deltaThetas: [Math.PI] };
      },
      {
        dt,
        pCap: 1998,
        motors: [
          {
            id: 'wrap',
            motor: CATALOG_MOTORS.M400,
            ratio: 10,
            eta: 0.87,
            u: 0,
            initialMotorSpeedRadS: 0,
          },
        ],
      },
    );
    expect(wrapRes.accepted).toBe(false);
    expect(wrapRes.world).toBeNull();
    expect(wrapRes.failureReason).toBe('DELTA_THETA_WRAP_EXCEEDED');
    world.free();
  });

  it('verifies zero-drive fast-path single-eval execution and rollback safety on failure (RL-024)', () => {
    const dt = 1 / 240;

    // 1) Healthy zero-drive step: single eval, zero nonlinear iterations, returns newly stepped world
    {
      const { world, baseHandle, rotorHandle } = createIsolatedRotorWorld(dt, 0.01, 5.0);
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
      expect(res.accepted).toBe(true);
      expect(res.evalCount).toBe(1);
      expect(res.relaxationUpdates).toBe(0);
      expect(res.newtonUpdates).toBe(0);
      expect(res.world).not.toBeNull();
      expect(res.world).not.toBe(world);
      res.world!.free();
      world.free();
    }

    // 2) Failed zero-drive step (RL-024): non-finite deltaTheta MUST NOT leave caller's `world` mutated!
    {
      const { world, rotorHandle } = createIsolatedRotorWorld(dt, 0.01, 5.0);
      const rBefore = world.getRigidBody(rotorHandle)!;
      const rotBefore = { ...rBefore.rotation() };
      const angvelBefore = { ...rBefore.angvel() };

      const res = solveCoupledImplicitStep(
        world,
        (trialWorld) => {
          // Mutates trialWorld by stepping it, then reports a non-finite deltaTheta
          trialWorld.step();
          return { deltaThetas: [Number.NaN] };
        },
        {
          dt,
          pCap: 1998,
          motors: [
            {
              id: 'idleFail',
              motor: CATALOG_MOTORS.M400,
              ratio: 10,
              eta: 0.87,
              u: 0,
              initialMotorSpeedRadS: 50,
            },
          ],
        },
      );

      expect(res.accepted).toBe(false);
      expect(res.world).toBeNull();
      expect(res.failureReason).toBe('NON_FINITE_STATE');

      // Caller's `world` MUST be bit-for-bit untouched
      const rAfter = world.getRigidBody(rotorHandle)!;
      expect(rAfter.rotation().x).toBe(rotBefore.x);
      expect(rAfter.rotation().y).toBe(rotBefore.y);
      expect(rAfter.rotation().z).toBe(rotBefore.z);
      expect(rAfter.rotation().w).toBe(rotBefore.w);
      expect(rAfter.angvel().x).toBe(angvelBefore.x);
      expect(rAfter.angvel().y).toBe(angvelBefore.y);
      expect(rAfter.angvel().z).toBe(angvelBefore.z);
      world.free();
    }
  });

  it('populates res.z[inactiveIdx] with actual motor speed F on mixed active/inactive steps (PR8 #14)', () => {
    const dt = 1 / 240;
    const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    world.timestep = dt;
    world.numSolverIterations = 8;

    const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const I = CATALOG_WHEELS.W090.inertiaAxial;
    const makeRotor = (xPos: number, w0: number) => {
      const r = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(xPos, 0, 0)
          .setCanSleep(false)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setAngvel({ x: w0, y: 0, z: 0 })
          .setAdditionalMassProperties(
            CATALOG_WHEELS.W090.mass,
            { x: 0, y: 0, z: 0 },
            { x: I, y: I, z: I },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      const j = world.createImpulseJoint(
        RAPIER.JointData.revolute({ x: xPos, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
        base,
        r,
        true,
      );
      j.setContactsEnabled(false);
      return r.handle;
    };

    const activeHandle = makeRotor(-0.5, 2.0);
    const inactiveHandle = makeRotor(0.5, 12.0); // spinning at 12 rad/s, motor command u=0
    const baseHandle = base.handle;

    const qBase0 = { ...world.getRigidBody(baseHandle)!.rotation() };
    const qAct0 = { ...world.getRigidBody(activeHandle)!.rotation() };
    const qInact0 = { ...world.getRigidBody(inactiveHandle)!.rotation() };

    const ratio = 10 as const;
    const res = solveCoupledImplicitStep(
      world,
      (trialWorld, torques) => {
        const b = trialWorld.getRigidBody(baseHandle)!;
        const a = trialWorld.getRigidBody(activeHandle)!;
        const inact = trialWorld.getRigidBody(inactiveHandle)!;
        a.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
        inact.addTorque({ x: torques[1]!, y: 0, z: 0 }, true);
        trialWorld.step();
        return {
          deltaThetas: [
            computeRelativeHingeDeltaTheta(qBase0, qAct0, b.rotation(), a.rotation(), { x: 1, y: 0, z: 0 }),
            computeRelativeHingeDeltaTheta(qBase0, qInact0, b.rotation(), inact.rotation(), { x: 1, y: 0, z: 0 }),
          ],
        };
      },
      {
        dt,
        pCap: 1998,
        motors: [
          {
            id: 'm_active',
            motor: CATALOG_MOTORS.M400,
            ratio,
            eta: GEAR_EFFICIENCY[ratio],
            u: 0.5,
            initialMotorSpeedRadS: 20,
          },
          {
            id: 'm_inactive',
            motor: CATALOG_MOTORS.M400,
            ratio,
            eta: GEAR_EFFICIENCY[ratio],
            u: 0,
            initialMotorSpeedRadS: 120,
          },
        ],
      },
    );

    try {
      expect(res.accepted).toBe(true);
      expect(res.world).not.toBeNull();
      // Inactive motor (index 1) is spinning at 12 rad/s -> motor-side speed F ≈ 120 rad/s
      expect(res.F[1]!).toBeGreaterThan(100);
      expect(res.z[1]!).toBe(res.F[1]!);
      expect(res.z[1]!).not.toBe(0);
      expect(res.residuals[1]!).toBe(0);
    } finally {
      res.world?.free();
      world.free();
    }
  });

  it('rejects NaN and negative solver tolerances/limits with RangeError before solving (PR8 #15)', () => {
    const dt = 1 / 240;
    const { world } = createIsolatedRotorWorld(dt, 0.01, 5.0);
    const stepFn = () => {
      throw new Error('stepFn must not be invoked when solver options are invalid');
    };
    const baseOpts = {
      dt,
      pCap: 1998,
      motors: [
        {
          id: 'm0',
          motor: CATALOG_MOTORS.M400,
          ratio: 10 as const,
          eta: GEAR_EFFICIENCY[10],
          u: 0.5,
          initialMotorSpeedRadS: 50,
        },
      ],
    };

    try {
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, residualTolRadS: Number.NaN }),
      ).toThrow(RangeError);
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, residualTolRadS: -1 }),
      ).toThrow(RangeError);
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, currentDiffTolA: Number.NaN }),
      ).toThrow(RangeError);
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, currentDiffTolA: -0.01 }),
      ).toThrow(RangeError);
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, torqueDiffTolNm: -0.01 }),
      ).toThrow(RangeError);
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, gearDissipationTolJ: -1e-9 }),
      ).toThrow(RangeError);
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, maxEvals: 0 }),
      ).toThrow(RangeError);
      expect(() =>
        solveCoupledImplicitStep(world, stepFn, { ...baseOpts, maxNewtonUpdates: -1 }),
      ).toThrow(RangeError);
    } finally {
      world.free();
    }
  });

  it('U10: classifies initial, intermediate, and final/fallback non-finite Δθ as NON_FINITE_STATE with atomic rollback and clean WASM ownership', () => {
    const dt = 1 / 240;

    const runScenario = (label: string, failOnCall: number, maxRelax: number, maxNewt: number) => {
      const { world, rotorHandle } = createIsolatedRotorWorld(dt, CATALOG_WHEELS.W090.inertiaAxial, 5.0);
      const rBefore = world.getRigidBody(rotorHandle)!;
      const rotBefore = { ...rBefore.rotation() };
      const angvelBefore = { ...rBefore.angvel() };

      let callCount = 0;
      const res = solveCoupledImplicitStep(
        world,
        (trialWorld, torques) => {
          callCount++;
          const r = trialWorld.getRigidBody(rotorHandle)!;
          r.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
          trialWorld.step();
          if (callCount === failOnCall) {
            return { deltaThetas: [Number.NaN] };
          }
          // Return a finite but intentionally non-converging deltaTheta so solver advances to later stages
          return { deltaThetas: [0.05] };
        },
        {
          dt,
          pCap: 1998,
          maxRelaxationUpdates: maxRelax,
          maxNewtonUpdates: maxNewt,
          motors: [
            {
              id: `m_${label}`,
              motor: CATALOG_MOTORS.M400,
              ratio: 10,
              eta: GEAR_EFFICIENCY[10],
              u: 0.8,
              initialMotorSpeedRadS: 50,
            },
          ],
        },
      );

      // Must NEVER throw assertFinite; must classify as NON_FINITE_STATE with world === null
      expect(res.accepted).toBe(false);
      expect(res.world).toBeNull();
      expect(res.failureReason).toBe('NON_FINITE_STATE');
      expect(res.maxResidual).toBe(Number.POSITIVE_INFINITY);
      expect(callCount).toBe(failOnCall);

      // Caller's world must remain bit-for-bit untouched (atomic rollback) and still valid/freeable
      const rAfter = world.getRigidBody(rotorHandle)!;
      expect(rAfter.isValid()).toBe(true);
      expect(rAfter.rotation().x).toBe(rotBefore.x);
      expect(rAfter.rotation().y).toBe(rotBefore.y);
      expect(rAfter.rotation().z).toBe(rotBefore.z);
      expect(rAfter.rotation().w).toBe(rotBefore.w);
      expect(rAfter.angvel().x).toBe(angvelBefore.x);
      expect(rAfter.angvel().y).toBe(angvelBefore.y);
      expect(rAfter.angvel().z).toBe(angvelBefore.z);

      // Cleanly free caller's world (verifies no double-free or dangling pointer)
      world.free();
    };

    // (a) Initial evaluation (Step 1, call #1)
    runScenario('initial', 1, 3, 4);
    // (b) Intermediate relaxation evaluation (Step 2, call #2)
    runScenario('intermediate_relax', 2, 3, 4);
    // (c) Intermediate Newton Jacobian probe (Step 3, maxRelax=0 so call #2 is Jacobian probe)
    runScenario('intermediate_newton', 2, 0, 2);
    // (d) Final/fallback Step 4 zero-seed restart (maxRelax=0, maxNewt=0 -> call #1 is z0=50, call #2 is z=0 restart)
    runScenario('fallback_restart', 2, 0, 0);
  });

  it('matches independent 240Hz backward-Euler DC motor analytical trajectory and verifies motor/torque readback constraints', () => {
    const dt = 1 / 240; // v1.3 240 Hz internal substep
    const motor = CATALOG_MOTORS.M400;
    const ratio = 10 as const;
    const eta = GEAR_EFFICIENCY[ratio];
    const I_w = CATALOG_WHEELS.W210.inertiaAxial; // 0.03969 kg·m²
    const w0 = 45.0; // rad/s -> wm0 = 450 rad/s (strictly voltage-limited linear back-EMF regime)
    const vLim = motor.vNominal - V_LIM_RESERVE;
    const pCap = 1998;
    const steps = 48; // 0.2 s @ 240 Hz

    const setup = createIsolatedRotorWorld(dt, I_w, w0);
    let world = setup.world;
    const { baseHandle, rotorHandle } = setup;

    let wAnalytical = w0;
    let zPrev = ratio * w0;
    let maxRelSpeedErr = 0;

    try {
      for (let s = 0; s < steps; s++) {
        clearDynamicForcesAndTorques(world);
        const qA0 = { ...world.getRigidBody(baseHandle)!.rotation() };
        const qB0 = { ...world.getRigidBody(rotorHandle)!.rotation() };

        const res = solveCoupledImplicitStep(
          world,
          (trialWorld, torques) => {
            const b = trialWorld.getRigidBody(baseHandle)!;
            const r = trialWorld.getRigidBody(rotorHandle)!;
            r.addTorque({ x: torques[0]!, y: 0, z: 0 }, true);
            trialWorld.step();
            return {
              deltaThetas: [
                computeRelativeHingeDeltaTheta(qA0, qB0, b.rotation(), r.rotation(), { x: 1, y: 0, z: 0 }),
              ],
            };
          },
          {
            dt,
            pCap,
            motors: [
              {
                id: 'm_analytical',
                motor,
                ratio,
                eta,
                u: 1.0,
                initialMotorSpeedRadS: zPrev,
              },
            ],
          },
        );

        expect(res.accepted).toBe(true);
        expect(res.world).not.toBeNull();
        world.free();
        world = res.world!;
        zPrev = res.z[0]!;

        // Independent backward-Euler analytical step in voltage-limited linear back-EMF regime:
        // w_{k+1} = (w_k + (eta * g * Kt * V_lim / (I_w * R)) * dt) / (1 + (eta * g^2 * Kt * Ke / (I_w * R)) * dt)
        const num = wAnalytical + ((eta * ratio * motor.Kt * vLim) / (I_w * motor.R)) * dt;
        const den = 1 + ((eta * ratio * ratio * motor.Kt * motor.Ke) / (I_w * motor.R)) * dt;
        wAnalytical = num / den;

        const wMeasured = world.getRigidBody(rotorHandle)!.angvel().x;
        const relErr = Math.abs(wMeasured - wAnalytical) / Math.max(1e-6, Math.abs(wAnalytical));
        if (relErr > maxRelSpeedErr) maxRelSpeedErr = relErr;

        // Verify motor/torque readback constraints on every substep
        const sum = res.motorSummaries[0]!;
        const iMaxWinding = motor.tauMax / motor.Kt;
        expect(Math.abs(sum.terminalVoltageV)).toBeLessThanOrEqual(motor.vNominal);
        expect(Math.abs(sum.currentA)).toBeLessThanOrEqual(iMaxWinding + 1e-12);
        expect(Math.abs(motor.Kt * sum.currentA * sum.motorSpeedRadS)).toBeLessThanOrEqual(motor.pRated);
        expect(sum.Wgear).toBeGreaterThanOrEqual(-1e-8);
        // Driving regime (P0 >> Pblend=1W): torque readback matches eta * ratio * Kt * I
        expect(Math.abs(sum.torqueNm - eta * ratio * motor.Kt * sum.currentA)).toBeLessThan(1e-6);
        // Exact energy conservation: E_bus - E_dump = Wj + Wgear + E_cu
        expect(
          Math.abs(sum.E_bus - sum.E_dump - (sum.Wj + sum.Wgear + sum.E_cu)),
        ).toBeLessThan(1e-9);
      }

      const wFinal = world.getRigidBody(rotorHandle)!.angvel().x;
      expect(wFinal).toBeGreaterThan(w0 + 2.0);
      expect(maxRelSpeedErr).toBeLessThan(5e-3); // < 0.5% agreement over 48 substeps @ 240Hz
      console.log(
        `[PROBE implicit-drive] 240Hz backward-Euler DC analytical comparison (${steps} steps): ` +
          `wFinal=${wFinal.toFixed(4)} vs analytical=${wAnalytical.toFixed(4)} rad/s, maxRelErr=${(maxRelSpeedErr * 100).toFixed(4)}%`,
      );
    } finally {
      world.free();
    }
  });
});
