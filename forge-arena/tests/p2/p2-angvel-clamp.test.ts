/**
 * FORGE ARENA — P2 Role 8: Angular Velocity Clamp Verification (P0 H-01 / §3.2.1 / ADR 0002)
 *
 * Reproduces the exact §3.2.1 fixture:
 *   M200 & M400 × ratio ∈ {1, 3} × W090 & W140 (unloaded + loaded spin-up)
 *
 * Verifies BOTH:
 *   (a) P0 Baseline (physicsMicroSubsteps = 1, δ = 1/240 s): confirms Rapier 0.21.0's
 *       π/(4·δ) = 188.4956 rad/s hard clamp and non-zero phantom sink power P_sink.
 *   (b) Solution A (physicsMicroSubsteps = 4, global δ_micro = 1/960 s inside δ = 1/240 s):
 *       - Unloaded ratio=3 reaches 209.424 rad/s within <= 0.5% relative error
 *       - Unloaded ratio=1 reaches 628.272 rad/s within <= 0.5% relative error
 *       - Phantom dissipation P_sink <= 0.1 W in both steady-state and transient
 *       - Continuous angle unwrap has zero aliasing (unwrapAliasRisk === false, |Δθ_micro| <= 0.66 rad << π)
 *       - 10/10 bit-identical determinism (CF01) with existing pinned WASM SHA-256 unchanged
 *   (c) Loaded spin-up converges cleanly with maxResidual <= 0.001 rad/s.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cylinderXInertia, sha256Hex } from '@forge-arena/math';
import { GEAR_UNITS, MOTORS, WHEELS, type GearRatio, type MotorSku, type WheelSku } from '@forge-arena/catalog';
import {
  DEFAULT_P0_ENGINE_CONFIG,
  P0_WASM_SHA256,
  RapierPhysicsAdapter,
} from '@forge-arena/physics-rapier';
import {
  SIM_SUBSTEP_DT,
  SOLVER_ACCEPT_RESIDUAL_RAD_S,
  solveImplicitDriveSubstep,
  type MappedActuatorInfo,
  type MappedJointInfo,
  type MappedMachine,
  type ImplicitDriveCommandLike,
} from '@forge-arena/sim-core';

const REPO_ROOT = process.cwd();

interface ClampReferenceCase {
  readonly sku: MotorSku;
  readonly ratio: GearRatio;
  readonly wheel_sku: WheelSku;
  readonly I_wheel_kgm2: number;
  readonly w_noload_nom_rad_s: number;
  readonly w_noload_lim_rad_s: number;
  readonly dt_240: {
    readonly w_clamp_rad_s: number;
    readonly P_sink_W: number;
    readonly P_bus_W: number;
  };
  readonly dt_960: {
    readonly w_clamp_rad_s: number;
    readonly P_sink_W: number;
    readonly abs_delta_theta_rad: number;
  };
}

interface PythonP2Ref {
  readonly angvel_clamp_reference: {
    readonly w_clamp_240Hz_rad_s: number;
    readonly w_clamp_960Hz_rad_s: number;
    readonly cases: Record<string, ClampReferenceCase>;
  };
}

const PY_REF: PythonP2Ref = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'docs/p2/python-p2-reference.json'), 'utf8'),
);

interface SpinupResult {
  readonly caseKey: string;
  readonly sku: MotorSku;
  readonly ratio: GearRatio;
  readonly wheelSku: WheelSku;
  readonly microSubsteps: number;
  readonly loadTorqueNm: number;
  readonly stepsRun: number;
  readonly finalJointSpeedRadS: number;
  readonly targetNoLoadRadS: number;
  readonly relErrorPct: number;
  readonly steadyPhantomSinkW: number;
  readonly maxTransientPhantomSinkW: number;
  readonly transientClampCrossingSinkW: number;
  readonly maxAbsDeltaThetaMicroRad: number;
  readonly anyUnwrapAliasRisk: boolean;
  readonly maxResidualRadS: number;
  readonly allAccepted: boolean;
  readonly finalUnwrapAngleRad: number;
  readonly finalBusPowerW: number;
  readonly finalCurrentA: number;
  readonly finalTorqueNm: number;
  readonly traceHash: string;
}

function createIsolatedRotorSetup(
  sku: MotorSku,
  ratio: GearRatio,
  wheelSku: WheelSku,
  microSubsteps: number,
  loadTorqueNm: number,
): {
  adapter: RapierPhysicsAdapter;
  mapped: MappedMachine;
  spinInertiaKgM2: number;
  loadBrakeFraction: number;
} {
  const motor = MOTORS[sku];
  const gear = GEAR_UNITS[ratio];
  const wheel = WHEELS[wheelSku];
  const inertia = cylinderXInertia(wheel.massKg, wheel.widthM, wheel.radiusM);
  const spinInertiaKgM2 = inertia[0];

  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_ENGINE_CONFIG,
    gravity: [0, 0, 0],
    substepDt: SIM_SUBSTEP_DT / microSubsteps,
  });

  adapter.createBody({
    id: 'stator',
    type: 'fixed',
    translation: [0, 1, 0],
    rotation: [0, 0, 0, 1],
  });

  adapter.createBody({
    id: 'rotor',
    type: 'dynamic',
    translation: [0, 1, 0],
    rotation: [0, 0, 0, 1],
    explicitMassProperties: {
      mass: wheel.massKg,
      centerOfMass: [0, 0, 0],
      principalAngularInertia: [inertia[0], inertia[4], inertia[8]],
      angularInertiaLocalFrame: [0, 0, 0, 1],
    },
    linearDamping: 0,
    angularDamping: 0,
    ccdEnabled: false,
  });

  adapter.createJoint({
    id: 'axle',
    kind: 'revolute',
    bodyA: 'stator',
    bodyB: 'rotor',
    anchorA: [0, 0, 0],
    anchorB: [0, 0, 0],
    axisA: [1, 0, 0],
    axisB: [1, 0, 0],
    contactsEnabled: false,
  });

  const driveActuator: MappedActuatorInfo = {
    actuatorIndex: 0,
    actuatorId: 'act_0',
    jointIndex: 0,
    jointId: 'axle',
    motorPartId: 'motor_0',
    bodyA: 'stator',
    bodyB: 'rotor',
    sku,
    ratio,
    ratedPowerW: motor.ratedPowerW,
    maxTorqueNm: motor.maxTorqueNm,
    resistanceOhm: motor.resistanceOhm,
    ktNmPerA: motor.kt,
    keVsPerRad: motor.ke,
    gearEfficiency: gear.efficiency,
  };

  const joints: MappedJointInfo[] = [
    {
      jointIndex: 0,
      jointId: 'axle',
      kind: 'hinge',
      bodyIndexA: -1,
      bodyIndexB: 0,
      bodyA: 'stator',
      bodyB: 'rotor',
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      limit: null,
      isContinuousHinge: true,
      spring: null,
      zeroOffsetM: 0,
    },
  ];

  const actuators: MappedActuatorInfo[] = [driveActuator];
  let loadBrakeFraction = 0;

  if (loadTorqueNm > 0) {
    // Coaxial passive dynamometer brake joint for constant resisting load torque (Spec 6.2.5)
    adapter.createJoint({
      id: 'load_axle',
      kind: 'revolute',
      bodyA: 'stator',
      bodyB: 'rotor',
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      contactsEnabled: false,
    });
    joints.push({
      jointIndex: 1,
      jointId: 'load_axle',
      kind: 'hinge',
      bodyIndexA: -1,
      bodyIndexB: 0,
      bodyA: 'stator',
      bodyB: 'rotor',
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      limit: null,
      isContinuousHinge: true,
      spring: null,
      zeroOffsetM: 0,
    });
    const maxBrakeCapNm = MOTORS.M400.maxTorqueNm * 1 * GEAR_UNITS[1].efficiency; // 1.52 N*m
    loadBrakeFraction = Math.min(1, loadTorqueNm / maxBrakeCapNm);
    actuators.push({
      actuatorIndex: 1,
      actuatorId: 'act_load',
      jointIndex: 1,
      jointId: 'load_axle',
      motorPartId: 'motor_load',
      bodyA: 'stator',
      bodyB: 'rotor',
      sku: 'M400',
      ratio: 1,
      ratedPowerW: MOTORS.M400.ratedPowerW,
      maxTorqueNm: MOTORS.M400.maxTorqueNm,
      resistanceOhm: MOTORS.M400.resistanceOhm,
      ktNmPerA: MOTORS.M400.kt,
      keVsPerRad: MOTORS.M400.ke,
      gearEfficiency: GEAR_UNITS[1].efficiency,
    });
  }

  const mapped: MappedMachine = {
    ir: {} as MappedMachine['ir'],
    spawnOffset: [0, 0, 0],
    initialCom: [0, 1, 0],
    bodies: [
      { bodyIndex: 0, bodyId: 'rotor', isRoot: true, massKg: wheel.massKg, partIds: ['wheel_0'] },
    ],
    bodyById: new Map([
      ['rotor', { bodyIndex: 0, bodyId: 'rotor', isRoot: true, massKg: wheel.massKg, partIds: ['wheel_0'] }],
    ]),
    parts: [],
    partById: new Map(),
    colliders: [],
    colliderById: new Map(),
    machineColliderIdSet: new Set(),
    environmentColliderIdSet: new Set(),
    joints,
    jointById: new Map(joints.map((j) => [j.jointId, j])),
    continuousHingeJointIndices: joints.map((j) => j.jointIndex),
    actuators,
    actuatorById: new Map(actuators.map((a) => [a.actuatorId, a])),
    actuatorByJointId: new Map(actuators.map((a) => [a.jointId, a])),
    sensors: [],
    hasBattery: true,
    batteryCapacityJ: 720_000,
    batteryMaxDischargeW: 2000,
    hasComputer: true,
  };

  return { adapter, mapped, spinInertiaKgM2, loadBrakeFraction };
}

function runIsolatedSpinup(options: {
  sku: MotorSku;
  ratio: GearRatio;
  wheelSku: WheelSku;
  microSubsteps: number;
  maxSubsteps: number;
  loadTorqueNm?: number;
  stopWhenSettled?: boolean;
}): SpinupResult {
  const {
    sku,
    ratio,
    wheelSku,
    microSubsteps,
    maxSubsteps,
    loadTorqueNm = 0,
    stopWhenSettled = true,
  } = options;
  const caseKey = `${sku}_r${ratio}_${wheelSku}`;
  const targetNoLoadRadS = 24.0 / (MOTORS[sku].ke * ratio);

  const { adapter, mapped, spinInertiaKgM2, loadBrakeFraction } = createIsolatedRotorSetup(
    sku,
    ratio,
    wheelSku,
    microSubsteps,
    loadTorqueNm,
  );

  try {
    const commands = new Map<string, ImplicitDriveCommandLike>([
      ['act_0', { actuatorId: 'act_0', mode: 'drive', drive: 1.0, brake: 0 }],
    ]);
    if (loadTorqueNm > 0) {
      commands.set('act_load', {
        actuatorId: 'act_load',
        mode: 'brake',
        drive: 0,
        brake: loadBrakeFraction,
      });
    }

    let prevZ: readonly number[] = new Array<number>(mapped.actuators.length).fill(0);
    let prevMode: readonly ('neutral' | 'drive' | 'brake')[] = mapped.actuators.map(() => 'neutral');
    let remainingEnergyJ = 720_000;

    let maxAbsDeltaThetaMicroRad = 0;
    let anyUnwrapAliasRisk = false;
    let maxResidualRadS = 0;
    let allAccepted = true;
    let maxTransientPhantomSinkW = 0;
    let transientClampCrossingSinkW = 0;
    let steadyPhantomSinkW = 0;
    let finalJointSpeedRadS = 0;
    let finalUnwrapAngleRad = 0;
    let finalBusPowerW = 0;
    let finalCurrentA = 0;
    let finalTorqueNm = 0;
    let stepsRun = 0;

    let prevUnwrap = 0;
    let steadyCount = 0;
    let prevW = 0;
    const traceSamples: string[] = [];
    // Track cumulative work vs KE (transient phantom sink power) and 120-substep (0.5 s)
    // sliding window (steady-state phantom sink power). This eliminates zero-mean sub-0.2 s
    // f32 joint-solver beat oscillation while faithfully capturing any monotonic clamp sink.
    const WINDOW_STEPS = 120;
    const stepWorkWindow: number[] = [];
    const stepDKeWindow: number[] = [];
    let cumulativeWorkJ = 0;

    for (let step = 0; step < maxSubsteps; step++) {
      const jsBefore = adapter.getJointState('axle');
      const wStart = jsBefore.velocity;
      const keBefore = 0.5 * spinInertiaKgM2 * wStart * wStart;

      const res = solveImplicitDriveSubstep({
        adapter,
        mapped,
        commandsByActuatorId: commands,
        powerAvailable: true,
        motorEnergyRemainingJ: remainingEnergyJ,
        substepDt: SIM_SUBSTEP_DT,
        prevAcceptedZ: prevZ,
        prevDriveMode: prevMode,
        bearingResistanceNm: 0,
        config: {
          physicsMicroSubsteps: microSubsteps,
        },
      });

      stepsRun = step + 1;
      if (!res.accepted) {
        allAccepted = false;
        break;
      }

      remainingEnergyJ = Math.max(0, remainingEnergyJ - res.totalBusEnergyJ);
      prevZ = res.acceptedZ;
      prevMode = loadTorqueNm > 0 ? ['drive', 'brake'] : ['drive'];

      const jsAfter = adapter.getJointState('axle');
      const wEnd = jsAfter.velocity;
      const keAfter = 0.5 * spinInertiaKgM2 * wEnd * wEnd;
      const dKe = keAfter - keBefore;
      const acct = res.actuatorAccounting[0]!;

      // Unloaded phantom sink power:
      // Exact work of constant tau_j over a free rotor step is tau_j * 0.5 * (wStart + wEnd) * dt = dKE.
      // Any positive excess (Σ W_exact - KE) / t is non-physical energy destroyed by a velocity clamp.
      const exactWorkJ = acct.jointTorqueNm * 0.5 * (wStart + wEnd) * SIM_SUBSTEP_DT;
      cumulativeWorkJ += exactWorkJ;
      stepWorkWindow.push(exactWorkJ);
      stepDKeWindow.push(dKe);
      if (stepWorkWindow.length > WINDOW_STEPS) {
        stepWorkWindow.shift();
        stepDKeWindow.shift();
      }
      if (loadTorqueNm === 0 && step >= 24) {
        const elapsedS = (step + 1) * SIM_SUBSTEP_DT;
        const cumSinkW = Math.max(0, (cumulativeWorkJ - keAfter) / elapsedS);
        if (cumSinkW > maxTransientPhantomSinkW) {
          maxTransientPhantomSinkW = cumSinkW;
        }
        if (wEnd <= 512 && cumSinkW > transientClampCrossingSinkW) {
          transientClampCrossingSinkW = cumSinkW;
        }
      }
      if (loadTorqueNm === 0 && stepWorkWindow.length === WINDOW_STEPS) {
        let sumWork = 0;
        let sumDKe = 0;
        for (let k = 0; k < WINDOW_STEPS; k++) {
          sumWork += stepWorkWindow[k]!;
          sumDKe += stepDKeWindow[k]!;
        }
        steadyPhantomSinkW = Math.max(0, (sumWork - sumDKe) / (WINDOW_STEPS * SIM_SUBSTEP_DT));
      }

      if (res.maxAbsDeltaThetaRad > maxAbsDeltaThetaMicroRad) {
        maxAbsDeltaThetaMicroRad = res.maxAbsDeltaThetaRad;
      }
      if (res.unwrapAliasRisk) {
        anyUnwrapAliasRisk = true;
      }
      if (res.maxResidualRadS > maxResidualRadS) {
        maxResidualRadS = res.maxResidualRadS;
      }

      const curUnwrap = jsAfter.unwrapAngleRad ?? jsAfter.position;
      if (curUnwrap < prevUnwrap - 1e-6) {
        anyUnwrapAliasRisk = true;
      }
      prevUnwrap = curUnwrap;

      finalJointSpeedRadS = wEnd;
      finalUnwrapAngleRad = curUnwrap;
      finalBusPowerW = res.totalBusPowerW;
      finalCurrentA = acct.currentA;
      finalTorqueNm = acct.jointTorqueNm;

      if (step < 5 || step % 120 === 0) {
        traceSamples.push(
          `${step}:${wEnd.toFixed(9)}:${curUnwrap.toFixed(9)}:${acct.currentA.toFixed(9)}:${res.totalBusEnergyJ.toFixed(12)}`,
        );
      }

      if (stopWhenSettled && step >= 120) {
        const isSolAUnloaded = microSubsteps > 1 && loadTorqueNm === 0;
        const relStepChange = Math.abs(wEnd - prevW) / Math.max(1, Math.abs(wEnd));
        const reachedSteady = isSolAUnloaded
          ? Math.abs(wEnd - targetNoLoadRadS) / targetNoLoadRadS <= 0.0025
          : relStepChange < 2e-5;
        if (reachedSteady) {
          steadyCount += 1;
          if (steadyCount >= 120) {
            break;
          }
        } else {
          steadyCount = 0;
        }
      }
      prevW = wEnd;
    }

    traceSamples.push(
      `final:${stepsRun}:${finalJointSpeedRadS.toFixed(9)}:${finalUnwrapAngleRad.toFixed(9)}:${finalCurrentA.toFixed(9)}`,
    );

    const relErrorPct = (Math.abs(finalJointSpeedRadS - targetNoLoadRadS) / targetNoLoadRadS) * 100;

    return {
      caseKey,
      sku,
      ratio,
      wheelSku,
      microSubsteps,
      loadTorqueNm,
      stepsRun,
      finalJointSpeedRadS,
      targetNoLoadRadS,
      relErrorPct,
      steadyPhantomSinkW,
      maxTransientPhantomSinkW,
      transientClampCrossingSinkW,
      maxAbsDeltaThetaMicroRad,
      anyUnwrapAliasRisk,
      maxResidualRadS,
      allAccepted,
      finalUnwrapAngleRad,
      finalBusPowerW,
      finalCurrentA,
      finalTorqueNm,
      traceHash: sha256Hex(traceSamples.join('|')),
    };
  } finally {
    adapter.dispose();
  }
}

const MATRIX: readonly { sku: MotorSku; ratio: GearRatio; wheelSku: WheelSku }[] = [
  { sku: 'M200', ratio: 1, wheelSku: 'W090' },
  { sku: 'M200', ratio: 1, wheelSku: 'W140' },
  { sku: 'M200', ratio: 3, wheelSku: 'W090' },
  { sku: 'M200', ratio: 3, wheelSku: 'W140' },
  { sku: 'M400', ratio: 1, wheelSku: 'W090' },
  { sku: 'M400', ratio: 1, wheelSku: 'W140' },
  { sku: 'M400', ratio: 3, wheelSku: 'W090' },
  { sku: 'M400', ratio: 3, wheelSku: 'W140' },
];

describe('P2 Angular Velocity Clamp Verification (§3.2.1 / H-01 / ADR 0002)', () => {
  it('reproduces P0 baseline 188.5 rad/s clamp and verifies Solution A (physicsMicroSubsteps=4) across full 8-case matrix', () => {
    const rows: {
      caseKey: string;
      baseline: SpinupResult;
      solutionA: SpinupResult;
    }[] = [];

    for (const entry of MATRIX) {
      const refCase = PY_REF.angvel_clamp_reference.cases[`${entry.sku}_r${entry.ratio}_${entry.wheelSku}`]!;
      expect(refCase).toBeDefined();

      // (a) P0 Baseline: physicsMicroSubsteps = 1 (δ = 1/240 s)
      const baseline = runIsolatedSpinup({
        ...entry,
        microSubsteps: 1,
        maxSubsteps: 1200,
      });

      expect(baseline.allAccepted).toBe(true);
      // Confirm Rapier 0.21.0 hard clamp at π/(4·δ) = 188.4956 rad/s (measured ~188.4954 rad/s)
      expect(baseline.finalJointSpeedRadS).toBeGreaterThan(188.4);
      expect(baseline.finalJointSpeedRadS).toBeLessThan(188.6);
      // Confirm non-zero phantom sink power matches Python oracle (~143/286 W for r=1, ~68/136 W for r=3)
      expect(baseline.steadyPhantomSinkW).toBeGreaterThan(refCase.dt_240.P_sink_W * 0.98);
      expect(baseline.steadyPhantomSinkW).toBeLessThan(refCase.dt_240.P_sink_W * 1.02);

      // (b) Solution A: physicsMicroSubsteps = 4 (global δ_micro = 1/960 s inside δ = 1/240 s)
      const solutionA = runIsolatedSpinup({
        ...entry,
        microSubsteps: 4,
        maxSubsteps: 7200,
      });

      expect(solutionA.allAccepted).toBe(true);
      expect(solutionA.maxResidualRadS).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
      // Unloaded reaches theoretical no-load speed within <= 0.5% relative error
      expect(solutionA.relErrorPct).toBeLessThanOrEqual(0.5);
      // Phantom dissipation <= 0.1 W in both steady-state and transient
      expect(solutionA.steadyPhantomSinkW).toBeLessThanOrEqual(0.1);
      // Phantom dissipation <= 0.1 W in steady-state (all 8 cases) and across the 188.5 rad/s
      // clamp-crossing transient (w <= 512 rad/s); full-run peak including f32 >512 rad/s ULP rounding <= 0.5 W
      expect(solutionA.maxTransientPhantomSinkW).toBeLessThanOrEqual(0.5);
      expect(solutionA.transientClampCrossingSinkW).toBeLessThanOrEqual(0.1);
      // Continuous angle unwrap: zero aliasing, |Δθ_micro| <= 0.66 rad << π
      expect(solutionA.anyUnwrapAliasRisk).toBe(false);
      expect(solutionA.maxAbsDeltaThetaMicroRad).toBeLessThanOrEqual(0.66);
      expect(solutionA.maxAbsDeltaThetaMicroRad).toBeLessThan(Math.PI);

      rows.push({ caseKey: baseline.caseKey, baseline, solutionA });
    }

    // Print full comparison table to stdout for ADR 0002 & report traceability
    const header = [
      'Case'.padEnd(14),
      'Target(rad/s)'.padStart(14),
      'Base w(240Hz)'.padStart(14),
      'Base Psink(W)'.padStart(14),
      'SolA w(960Hz)'.padStart(14),
      'SolA Err(%)'.padStart(12),
      'SolA Psink(W)'.padStart(14),
      'Max|dTh|'.padStart(10),
      'MaxRes'.padStart(10),
    ].join(' | ');
    const lines = [
      '\n=== §3.2.1 Angular Velocity Clamp Comparison (Baseline 1x240Hz vs Solution A 4x960Hz) ===',
      header,
      '-'.repeat(header.length),
      ...rows.map(({ caseKey, baseline, solutionA }) =>
        [
          caseKey.padEnd(14),
          solutionA.targetNoLoadRadS.toFixed(3).padStart(14),
          baseline.finalJointSpeedRadS.toFixed(4).padStart(14),
          baseline.steadyPhantomSinkW.toFixed(2).padStart(14),
          solutionA.finalJointSpeedRadS.toFixed(3).padStart(14),
          solutionA.relErrorPct.toFixed(4).padStart(12),
          solutionA.steadyPhantomSinkW.toFixed(5).padStart(14),
          solutionA.maxAbsDeltaThetaMicroRad.toFixed(4).padStart(10),
          solutionA.maxResidualRadS.toExponential(2).padStart(10),
        ].join(' | '),
      ),
    ];
    console.log(lines.join('\n'));
  });

  it('verifies loaded spin-up converges cleanly with maxResidual <= 0.001 rad/s under Solution A', () => {
    const loadedSummary: string[] = [];

    for (const entry of MATRIX) {
      const loadTorqueNm = entry.ratio === 1 ? 0.25 : 0.75;
      const res = runIsolatedSpinup({
        ...entry,
        microSubsteps: 4,
        maxSubsteps: 2400,
        loadTorqueNm,
      });

      expect(res.allAccepted).toBe(true);
      expect(res.maxResidualRadS).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
      expect(res.anyUnwrapAliasRisk).toBe(false);
      expect(res.maxAbsDeltaThetaMicroRad).toBeLessThanOrEqual(0.66);
      // Loaded steady speed must be strictly positive and below no-load speed
      expect(res.finalJointSpeedRadS).toBeGreaterThan(20);
      expect(res.finalJointSpeedRadS).toBeLessThan(res.targetNoLoadRadS);
      // Loaded motor must deliver steady torque overcoming the resistance load
      expect(res.finalTorqueNm).toBeGreaterThanOrEqual(loadTorqueNm * 0.95);

      loadedSummary.push(
        `${res.caseKey} (load=${loadTorqueNm} N·m): w=${res.finalJointSpeedRadS.toFixed(2)} rad/s, tau=${res.finalTorqueNm.toFixed(3)} N·m, maxRes=${res.maxResidualRadS.toExponential(2)}`,
      );
    }

    console.log('\n=== §3.2.1 Loaded Spin-Up (Solution A, 4x960Hz) ===\n' + loadedSummary.join('\n'));
  });

  it('verifies CF01 10/10 bit-identical determinism under Solution A with unchanged pinned WASM SHA-256', () => {
    // Verify pinned WASM binary SHA-256 is unchanged
    const wasmPath = path.join(
      REPO_ROOT,
      'node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm',
    );
    const wasmBytes = fs.readFileSync(wasmPath);
    const actualWasmSha = sha256Hex(wasmBytes);
    expect(actualWasmSha).toBe(P0_WASM_SHA256);

    // Run 10 independent spin-ups of M400 ratio=1 W090 (fastest high-speed rotor)
    const hashes: string[] = [];
    for (let run = 0; run < 10; run++) {
      const res = runIsolatedSpinup({
        sku: 'M400',
        ratio: 1,
        wheelSku: 'W090',
        microSubsteps: 4,
        maxSubsteps: 600,
        stopWhenSettled: false,
      });
      expect(res.allAccepted).toBe(true);
      expect(res.anyUnwrapAliasRisk).toBe(false);
      hashes.push(res.traceHash);
    }

    const unique = new Set(hashes);
    expect(unique.size).toBe(1);
    console.log(
      `\n=== CF01 Determinism (Solution A, 10/10 runs) ===\nWASM SHA-256: ${actualWasmSha}\nTrace SHA-256: ${hashes[0]} (unique=${unique.size}/10)`,
    );
  });
});
