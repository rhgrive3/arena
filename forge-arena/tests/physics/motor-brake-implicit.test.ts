import { describe, expect, it } from 'vitest';
import {
  allocateBatteryLambda,
  computeGearAndEnergy,
  computeLocalCurrentInterval,
  createMotorDriveSpec,
  evaluateDriveElectricalStep,
} from '../../packages/physics-probes/src/motor-model-pure';
import { runMotorBrakeProbe } from '../../packages/physics-probes/src/fixtures/probe-motor-brake';
import { runImplicitDrivePoc } from '../../packages/physics-probes/src/fixtures/probe-implicit-drive';

describe('Spec 6.2.1-6.2.3 Pure Deterministic Electrical Drive Model', () => {
  it('6.2.1: computes local current intervals across stall, knee, no-load, and overspeed regimes', () => {
    const m400 = createMotorDriveSpec('m1', 'M400', 10);
    const iMax = m400.maxTorqueNm / m400.ktNmPerA; // ~41.8848 A

    // Stall u=1.0 -> limited by winding torque
    const stall = computeLocalCurrentInterval(m400, 1.0, 0);
    expect(stall.isOpenCircuit).toBe(false);
    expect(stall.sign).toBe(1);
    expect(stall.lo).toBe(0);
    expect(stall.hi).toBeCloseTo(iMax, 8);

    // u=0 -> open circuit
    const zero = computeLocalCurrentInterval(m400, 0, 100);
    expect(zero.isOpenCircuit).toBe(true);
    expect(zero.hi).toBe(0);

    // Rated power knee (wm = 300 rad/s -> Plim / (Kt * 300) < iMax)
    const knee = computeLocalCurrentInterval(m400, 1.0, 300);
    expect(knee.isOpenCircuit).toBe(false);
    expect(knee.hi).toBeCloseTo((400 - 0.02) / (0.0382 * 300), 8);

    // Same-sign overspeed (wm = 700 rad/s, Ke*wm = 26.74 V > 23.998 V) -> open circuit
    const sameOverspeed = computeLocalCurrentInterval(m400, 1.0, 700);
    expect(sameOverspeed.isOpenCircuit).toBe(true);

    // Reverse-sign overspeed (PH19: u=+1, wm=-700 rad/s -> es=-26.74 V, lo > 0 admissible braking current!)
    const revOverspeed = computeLocalCurrentInterval(m400, 1.0, -700);
    expect(revOverspeed.isOpenCircuit).toBe(false);
    expect(revOverspeed.lo).toBeGreaterThan(7.8); // (26.74 - 23.998) / 0.35 = 7.834 A
    expect(revOverspeed.hi).toBeGreaterThan(revOverspeed.lo);
    // Check terminal voltage at lo is within Vlim
    const vAtLo = Math.abs(
      m400.resistanceOhm * revOverspeed.lo + m400.keVsPerRad * -700,
    );
    expect(vAtLo).toBeCloseTo(23.998, 6);

    // Extreme reverse-sign overspeed where lo > hi -> open circuit
    const extremeRev = computeLocalCurrentInterval(m400, 1.0, -2000);
    expect(extremeRev.isOpenCircuit).toBe(true);
  });

  it('6.2.2: allocates shared battery budget (PH26: M400x4 2kW->1.0, 1kW->~0.85, no regen offset, ID-order invariant)', () => {
    const motors = [
      createMotorDriveSpec('driveR', 'M400', 10),
      createMotorDriveSpec('driveL', 'M400', 10),
      createMotorDriveSpec('driveRearR', 'M400', 10),
      createMotorDriveSpec('driveRearL', 'M400', 10),
    ];
    const cmds = [-0.75, 0.75, -0.75, 0.75];
    const wm = [0, 0, 0, 0];

    // 2kW battery (1998 W after 2W computer) -> lambda = 1
    const alloc2k = allocateBatteryLambda(motors, cmds, wm, 1998);
    expect(alloc2k.lambda).toBe(1);
    expect(alloc2k.totalBusPowerW).toBeCloseTo(1381.54, 1);

    // 1kW battery (998 W after 2W computer) -> lambda ~ 0.85
    const alloc1k = allocateBatteryLambda(motors, cmds, wm, 998);
    expect(alloc1k.lambda).toBeGreaterThan(0.849);
    expect(alloc1k.lambda).toBeLessThan(0.851);
    expect(alloc1k.totalBusPowerW).toBeLessThanOrEqual(alloc1k.pAllocW + 1e-9);

    // Permutation invariance (exact bit-for-bit lambda and totalBusPowerW)
    const permMotors = [motors[2]!, motors[0]!, motors[3]!, motors[1]!];
    const permCmds = [cmds[2]!, cmds[0]!, cmds[3]!, cmds[1]!];
    const permAlloc = allocateBatteryLambda(permMotors, permCmds, wm, 998);
    expect(permAlloc.lambda).toBe(alloc1k.lambda);
    expect(permAlloc.totalBusPowerW).toBe(alloc1k.totalBusPowerW);

    // No regeneration offsetting: motor A regenerating does NOT increase budget for motor B
    const pair = [
      createMotorDriveSpec('mA', 'M400', 10),
      createMotorDriveSpec('mB', 'M400', 10),
    ];
    const regenPair = allocateBatteryLambda(pair, [1.0, 1.0], [-400, 0], 400);
    const soloB = allocateBatteryLambda([pair[1]!], [1.0], [0], 400);
    expect(regenPair.busPowersW[0]).toBe(0);
    expect(regenPair.currentsA[1]).toBeCloseTo(soloB.currentsA[0]!, 9);

    // Local restriction on fast motor does NOT scale down another motor when within battery cap
    const fastSlow = allocateBatteryLambda(pair, [1.0, 1.0], [620, 0], 1998);
    expect(fastSlow.lambda).toBe(1.0);
    expect(fastSlow.currentsA[1]).toBeCloseTo(1.6 / 0.0382, 8);
  });

  it('6.2.3: enforces smooth gear blend passivity (Wgear >= 0) and exact energy accounting identity', () => {
    const m400 = createMotorDriveSpec('m1', 'M400', 10);
    const delta = 1 / 240;

    for (const cur of [-30, -5, -0.5, 0, 0.5, 5, 30]) {
      for (const wJoint of [-50, -1, -0.05, 0, 0.05, 1, 50]) {
        const res = computeGearAndEnergy(m400, cur, wJoint, delta);
        expect(res.wGearJ).toBeGreaterThanOrEqual(-1e-15);
        expect(Math.abs(res.accountingResidualJ)).toBeLessThanOrEqual(1e-12);
        if (res.p0W > 0) {
          expect(res.blendFactorF).toBeGreaterThanOrEqual(m400.gearEfficiency - 1e-12);
          expect(res.blendFactorF).toBeLessThanOrEqual(1 + 1e-12);
        } else if (res.p0W < 0) {
          expect(res.blendFactorF).toBeGreaterThanOrEqual(1 - 1e-12);
          expect(res.blendFactorF).toBeLessThanOrEqual(1 / m400.gearEfficiency + 1e-12);
        } else {
          expect(res.blendFactorF).toBe(1);
        }
      }
    }

    // Stall copper loss > 0 even when wJoint = 0
    const stallStep = evaluateDriveElectricalStep(
      [m400],
      [1.0],
      [0],
      1998,
      delta,
    );
    expect(stallStep.totalWJointJ).toBe(0);
    expect(stallStep.totalWGearJ).toBe(0);
    expect(stallStep.totalECuJ).toBeGreaterThan(0);
    expect(stallStep.totalEBusJ).toBeCloseTo(stallStep.totalECuJ, 12);
  });
});

describe('P0 API Probe: Passive Brake, Motor API & Bearing Friction (PB01-PB06)', () => {
  it('passes all PB01-PB06 probes against rapier3d-deterministic', () => {
    const outcome = runMotorBrakeProbe();
    expect(outcome.metrics['pb01_unit_is_torque_nm']).toBe(true);
    expect(outcome.metrics['pb02_pass']).toBe(true);
    expect(outcome.metrics['pb03_pass']).toBe(true);
    expect(outcome.metrics['pb04_pass']).toBe(true);
    expect(outcome.metrics['pb05_pass']).toBe(true);
    expect(outcome.metrics['pb06_pass']).toBe(true);
    expect(outcome.status).toBe('PASS');
  });
});

describe('P0 Technical PoC: Constrained Implicit Drive Model (Spec 6.2.4, CS01-CS04)', () => {
  it('converges across CS01-CS04 including stiff ultra-light rotor Newton convergence and 4-motor shared bus', () => {
    const outcome = runImplicitDrivePoc();
    expect(outcome.metrics['convergence_rate']).toBe(1);
    expect(outcome.metrics['cs02_newton_stage2_verified']).toBe(true);
    expect(outcome.metrics['cs03_wall_stall_cu_verified']).toBe(true);
    expect(outcome.metrics['cs03_slope_reverse_climb_verified']).toBe(true);
    expect(outcome.metrics['cs04_1kw_lambda_verified']).toBe(true);
    expect(outcome.metrics['cs04_2kw_lambda_verified']).toBe(true);
    expect(outcome.status).toBe('PASS');
  });
});
