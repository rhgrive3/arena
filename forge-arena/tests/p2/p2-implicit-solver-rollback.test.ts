import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { validateAndAssembleMachine, type MachineIR } from '@forge-arena/assembly';
import { GEAR_UNITS, MOTORS, type GearRatio } from '@forge-arena/catalog';
import {
  DEFAULT_P0_ENGINE_CONFIG,
  RapierPhysicsAdapter,
  createEmptyBodyState,
  createEmptyJointState,
  type PhysicsAdapter,
} from '@forge-arena/physics-rapier';
import {
  HeadlessSimulation,
  SIM_OUTER_DT,
  SIM_SUBSTEP_DT,
  SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J,
  SOLVER_ACCEPT_RESIDUAL_RAD_S,
  V_NOMINAL_V,
  allocateBatteryBudget,
  buildMotorElectricalParams,
  commitOuterTickBatteryLedger,
  computeFeasibleCurrentInterval,
  computeMotorStepAccounting,
  createInitialBatteryLedger,
  createFlatAsphaltEnvironment,
  createSlopeEnvironment,
  createWallStallEnvironment,
  reserveComputerEnergyForOuterTick,
  solveImplicitDriveSubstep,
  type ImplicitDriveCommandLike,
  type MappedActuatorInfo,
  type MappedMachine,
  type MotorElectricalParams,
} from '@forge-arena/sim-core';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const ROVER_JSON_PATH = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
const ORACLE_JSON_PATH = path.join(REPO_ROOT, 'docs/p2/python-p2-reference.json');

interface PythonOracleReference {
  readonly sec6_2_electrical_model: {
    readonly regimes_matrix: Record<
      string,
      Record<
        string,
        {
          readonly u: number;
          readonly wm_rad_s: number;
          readonly interval: {
            readonly feasible: boolean;
            readonly sign: number;
            readonly lo: number;
            readonly hi: number;
          };
          readonly by_ratio: Record<
            string,
            {
              readonly current_A: number;
              readonly tau_m_Nm: number;
              readonly tau_j_Nm: number;
              readonly v_term_V: number;
              readonly Wgear_J: number;
              readonly E_cu_J: number;
              readonly E_bus_J: number;
              readonly E_dump_J: number;
              readonly P_bus_W: number;
            }
          >;
        }
      >
    >;
  };
  readonly sec6_2_2_battery_budget: {
    readonly rover_4xM400_u075_stall_2kW: {
      readonly lambda: number;
      readonly p_cap_W: number;
      readonly total_bus_power_W: number;
      readonly currents_A: readonly number[];
    };
    readonly rover_4xM400_u075_stall_1kW: {
      readonly lambda: number;
      readonly p_cap_W: number;
      readonly total_bus_power_W: number;
      readonly currents_A: readonly number[];
    };
    readonly depletion_B30: {
      readonly capacity_J: number;
      readonly max_discharge_W: number;
      readonly depletion_tick: number;
      readonly final_remaining_J: number;
    };
    readonly depletion_B50: {
      readonly capacity_J: number;
      readonly max_discharge_W: number;
      readonly depletion_tick: number;
      readonly final_remaining_J: number;
    };
  };
  readonly sec6_2_4_implicit_rotor_ode: {
    readonly fixture: {
      readonly sku: 'M400';
      readonly ratio: 20;
      readonly wheel_sku: 'W090';
      readonly I_wheel_kgm2: number;
      readonly u: number;
      readonly t_end_s: number;
    };
    readonly implicit_240Hz_reference: {
      readonly hz: number;
      readonly n_steps: number;
      readonly w_final_rad_s: number;
      readonly theta_final_rad: number;
      readonly I_final_A: number;
      readonly V_final_V: number;
      readonly E_bus_J: number;
      readonly E_cu_J: number;
      readonly Wgear_J: number;
      readonly KE_J: number;
      readonly checkpoints: readonly {
        readonly substep: number;
        readonly t_s: number;
        readonly w_rad_s: number;
        readonly theta_rad: number;
        readonly I_A: number;
        readonly V_V: number;
        readonly E_bus_J: number;
        readonly E_cu_J: number;
        readonly Wgear_J: number;
        readonly KE_J: number;
      }[];
    };
  };
}

const ORACLE = JSON.parse(fs.readFileSync(ORACLE_JSON_PATH, 'utf8')) as PythonOracleReference;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadReferenceRoverRaw(): any {
  return JSON.parse(fs.readFileSync(ROVER_JSON_PATH, 'utf8'));
}

function assembleFromJson(raw: unknown): MachineIR {
  const res = validateAndAssembleMachine(JSON.stringify(raw));
  if (!res.ok) {
    throw new Error(
      `Assembly failed: ${res.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')}`,
    );
  }
  return res.ir;
}

/**
 * Builds an isolated 2-body stator + W090 rotor rig in zero gravity for direct
 * `solveImplicitDriveSubstep` ODE comparison, gear-ratio scaling, and stator reaction checks.
 */
function createIsolatedRotorRig(options: {
  ratio: GearRatio;
  statorFixed: boolean;
  statorInertiaX?: number;
  rotorInertiaX?: number;
  rotorInitialAngVelX?: number;
  batteryCapacityJ?: number;
  batteryMaxDischargeW?: number;
  substepDt?: number;
  numSolverIterations?: number;
}): {
  adapter: RapierPhysicsAdapter;
  mapped: MappedMachine;
  dispose: () => void;
} {
  const {
    ratio,
    statorFixed,
    statorInertiaX = 0.05,
    rotorInertiaX = 0.00162, // W090: 0.5 * 0.4 kg * (0.09 m)^2
    rotorInitialAngVelX = 0,
    batteryCapacityJ = 180_000,
    batteryMaxDischargeW = 2000,
    substepDt = SIM_SUBSTEP_DT,
    numSolverIterations = DEFAULT_P0_ENGINE_CONFIG.numSolverIterations,
  } = options;

  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_ENGINE_CONFIG,
    gravity: [0, 0, 0],
    substepDt,
    numSolverIterations,
  });

  if (statorFixed) {
    adapter.createBody({
      id: 'stator',
      type: 'fixed',
      translation: [0, 0, 0],
      rotation: [0, 0, 0, 1],
    });
  } else {
    adapter.createBody({
      id: 'stator',
      type: 'dynamic',
      translation: [0, 0, 0],
      rotation: [0, 0, 0, 1],
      canSleep: false,
      explicitMassProperties: {
        mass: 5.0,
        centerOfMass: [0, 0, 0],
        principalAngularInertia: [statorInertiaX, 0.05, 0.05],
        angularInertiaLocalFrame: [0, 0, 0, 1],
      },
    });
  }

  adapter.createBody({
    id: 'rotor',
    type: 'dynamic',
    translation: [0.1, 0, 0],
    rotation: [0, 0, 0, 1],
    angvel: [rotorInitialAngVelX, 0, 0],
    canSleep: false,
    explicitMassProperties: {
      mass: 0.4,
      centerOfMass: [0, 0, 0],
      principalAngularInertia: [rotorInertiaX, 0.0009108333333333334, 0.0009108333333333334],
      angularInertiaLocalFrame: [0, 0, 0, 1],
    },
  });

  adapter.createJoint({
    id: 'axle',
    kind: 'revolute',
    bodyA: 'stator',
    bodyB: 'rotor',
    anchorA: [0.1, 0, 0],
    anchorB: [0, 0, 0],
    axisA: [1, 0, 0],
    axisB: [1, 0, 0],
    limits: undefined,
  });

  const motorSpec = MOTORS.M400;
  const gearSpec = GEAR_UNITS[ratio];

  const actuatorInfo: MappedActuatorInfo = {
    actuatorIndex: 0,
    actuatorId: 'drive0',
    jointIndex: 0,
    jointId: 'axle',
    motorPartId: 'm0',
    bodyA: 'stator',
    bodyB: 'rotor',
    sku: 'M400',
    ratio,
    ratedPowerW: motorSpec.ratedPowerW,
    maxTorqueNm: motorSpec.maxTorqueNm,
    resistanceOhm: motorSpec.resistanceOhm,
    ktNmPerA: motorSpec.kt,
    keVsPerRad: motorSpec.ke,
    gearEfficiency: gearSpec.efficiency,
  };

  const bodies = [
    { bodyIndex: 0, bodyId: 'stator', isRoot: true, massKg: 5.0, partIds: ['stator'] },
    { bodyIndex: 1, bodyId: 'rotor', isRoot: false, massKg: 0.4, partIds: ['rotor'] },
  ];
  const joints = [
    {
      jointIndex: 0,
      jointId: 'axle',
      kind: 'hinge' as const,
      bodyIndexA: 0,
      bodyIndexB: 1,
      bodyA: 'stator',
      bodyB: 'rotor',
      anchorA: [0.1, 0, 0] as const,
      anchorB: [0, 0, 0] as const,
      axisA: [1, 0, 0] as const,
      axisB: [1, 0, 0] as const,
      limit: null,
      isContinuousHinge: true,
      spring: null,
      zeroOffsetM: 0,
    },
  ];

  const mapped: MappedMachine = {
    ir: {} as MachineIR,
    spawnOffset: [0, 0, 0],
    initialCom: [0, 0, 0],
    bodies,
    bodyById: new Map(bodies.map((b) => [b.bodyId, b])),
    parts: [],
    partById: new Map(),
    colliders: [],
    colliderById: new Map(),
    machineColliderIdSet: new Set(),
    environmentColliderIdSet: new Set(),
    joints,
    jointById: new Map(joints.map((j) => [j.jointId, j])),
    continuousHingeJointIndices: [0],
    actuators: [actuatorInfo],
    actuatorById: new Map([[actuatorInfo.actuatorId, actuatorInfo]]),
    actuatorByJointId: new Map([[actuatorInfo.jointId, actuatorInfo]]),
    sensors: [],
    hasBattery: true,
    batteryCapacityJ,
    batteryMaxDischargeW,
    hasComputer: true,
  };

  return {
    adapter,
    mapped,
    dispose: () => adapter.dispose(),
  };
}

function makeM400Params(id: string, ratio: GearRatio): MotorElectricalParams {
  const m = MOTORS.M400;
  return {
    actuatorId: id,
    sku: 'M400',
    ratio,
    efficiency: GEAR_UNITS[ratio].efficiency,
    pRatedW: m.ratedPowerW,
    vNominalV: V_NOMINAL_V,
    tauMaxNm: m.maxTorqueNm,
    resistanceOhm: m.resistanceOhm,
    ktNmPerA: m.kt,
    keVsPerRad: m.ke,
  };
}

describe('P2 Implicit Solver, Electrical Regimes, Battery Budget & Rollback', () => {
  it('PH07: wall-push stall on Reference Rover against createWallStallEnvironment', () => {
    const stallRaw = loadReferenceRoverRaw();
    // Steady forward wall-push drive (u = 0.25) so the rover presses firmly into the wall and stalls without climbing it
    stallRaw.controller = {
      registers: 2,
      program: [
        { op: 'const', d: 0, value: 0.25 },
        { op: 'neg', d: 1, a: 0 },
        { op: 'output', id: 'driveR', a: 1 },
        { op: 'output', id: 'driveRearR', a: 1 },
        { op: 'output', id: 'driveL', a: 0 },
        { op: 'output', id: 'driveRearL', a: 0 },
      ],
    };
    const ir = assembleFromJson(stallRaw);
    // Place rigid vertical wall close in front of the rover (spawn COM Z = -2.0, front wheel ~ -2.43)
    const env = createWallStallEnvironment(-2.46, 'asphalt');
    const sim = new HeadlessSimulation(ir, env, {
      skipSettling: true,
      maxCompetitionTicks: 600,
    });

    try {
      expect(sim.getPhase()).toBe('COMPETITION');

      // Drive into the wall and hold stall for 180 ticks (1.5 s)
      let maxVoltageV = 0;
      let maxBusPowerW = 0;
      let maxResidual = 0;
      const pCapW = 2000 - 2; // B50: 2000 W - 2 W computer

      for (let t = 0; t < 180; t++) {
        const out = sim.stepOuterTick();
        expect(out.committed, `tick ${t} failed: ${out.reason} ${JSON.stringify(out.failureDiagnostic)}`).toBe(true);
        expect(out.terminated).toBe(false);
        maxResidual = Math.max(maxResidual, out.maxResidualRadS);

        const tel = sim.getTelemetry();
        expect(tel.batteryRemainingJ).toBeGreaterThanOrEqual(0);
        expect(tel.totalBusPowerW).toBeLessThanOrEqual(pCapW + 1e-6);
        maxBusPowerW = Math.max(maxBusPowerW, tel.totalBusPowerW);

        for (const act of tel.actuators) {
          maxVoltageV = Math.max(maxVoltageV, Math.abs(act.avgTerminalVoltageV));
          expect(Math.abs(act.avgTerminalVoltageV)).toBeLessThanOrEqual(V_NOMINAL_V + 1e-6);
        }
      }

      // Measure stall window over ticks 180..240 (0.5 s while firmly stalled against the wall)
      const beforeStall = sim.getTelemetry();
      const rootPosBefore = sim.getAdapter().getBodyState(ir.rootBodyId).translation;

      for (let t = 0; t < 60; t++) {
        const out = sim.stepOuterTick();
        expect(out.committed, `tick ${t} failed: ${out.reason} ${JSON.stringify(out.failureDiagnostic)}`).toBe(true);
        expect(out.terminated).toBe(false);
        maxResidual = Math.max(maxResidual, out.maxResidualRadS);

        const tel = sim.getTelemetry();
        expect(tel.batteryRemainingJ).toBeGreaterThanOrEqual(0);
        expect(tel.totalBusPowerW).toBeLessThanOrEqual(pCapW + 1e-6);
        maxBusPowerW = Math.max(maxBusPowerW, tel.totalBusPowerW);
        for (const act of tel.actuators) {
          maxVoltageV = Math.max(maxVoltageV, Math.abs(act.avgTerminalVoltageV));
          expect(Math.abs(act.avgTerminalVoltageV)).toBeLessThanOrEqual(V_NOMINAL_V + 1e-6);
        }
      }

      const afterStall = sim.getTelemetry();
      const rootPosAfter = sim.getAdapter().getBodyState(ir.rootBodyId).translation;

      const deltaCopperLossJ =
        afterStall.energyAudit.cumulativeCopperLossJ -
        beforeStall.energyAudit.cumulativeCopperLossJ;
      const deltaElecInJ =
        afterStall.energyAudit.cumulativeElectricalInputJ -
        beforeStall.energyAudit.cumulativeElectricalInputJ;
      const deltaMechEnergyJ = Math.abs(
        afterStall.energyAudit.totalMechanicalEnergyJ -
          beforeStall.energyAudit.totalMechanicalEnergyJ,
      );
      const forwardProgressDuringStallM = Math.abs(rootPosAfter[2] - rootPosBefore[2]);

      // Stalled against wall: significant copper loss > 0, near-zero forward displacement & mechanical work
      expect(deltaCopperLossJ).toBeGreaterThan(30);
      expect(deltaElecInJ).toBeGreaterThan(30);
      expect(forwardProgressDuringStallM).toBeLessThan(0.05);
      expect(deltaMechEnergyJ).toBeLessThan(1.0);
      // Nearly all electrical input during stall goes to copper loss (or slip/gear loss)
      expect(afterStall.speedMps).toBeLessThan(0.15);
      expect(afterStall.batteryRemainingJ).toBeGreaterThanOrEqual(0);
      expect(maxVoltageV).toBeLessThanOrEqual(V_NOMINAL_V + 1e-6);
      expect(maxBusPowerW).toBeLessThanOrEqual(pCapW + 1e-6);
      expect(maxResidual).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
    } finally {
      sim.dispose();
    }
  });

  it('PH08 & PH25: isolated M400/ratio=20/W090 spin-up matches 240Hz Python ODE (<=1%), equal/opposite stator reaction, and all 6 electrical regimes', () => {
    const ref240 = ORACLE.sec6_2_4_implicit_rotor_ode.implicit_240Hz_reference;

    // 1. Fixed stator spin-up vs 240 Hz Python implicit ODE reference at normative SIM_SUBSTEP_DT = 1/240 s
    const ph08SubstepDt = SIM_SUBSTEP_DT; // 240 Hz normative electrical/physics substep
    const ph08Steps = ref240.n_steps; // 60 steps = 0.25 s
    const rig = createIsolatedRotorRig({
      ratio: 20,
      statorFixed: true,
      rotorInertiaX: ORACLE.sec6_2_4_implicit_rotor_ode.fixture.I_wheel_kgm2,
      substepDt: ph08SubstepDt,
      numSolverIterations: 1, // Single-pass TGS aligns Rapier's dTheta/dt with Backward-Euler 240 Hz ODE
    });

    try {
      const cmdMap = new Map<string, ImplicitDriveCommandLike>([
        ['drive0', { actuatorId: 'drive0', mode: 'drive', drive: 1.0, brake: 0 }],
      ]);

      let prevZ = [0];
      let prevMode: ('neutral' | 'drive' | 'brake')[] = ['neutral'];
      let energyRemJ = 180_000;
      let cumBusJ = 0;
      let cumCuJ = 0;
      let cumGearJ = 0;
      let maxResidual = 0;
      let maxAbsV = 0;
      let minWGearJ = Number.POSITIVE_INFINITY;

      const checkpointBySubstep = new Map(ref240.checkpoints.map((cp) => [cp.substep, cp]));

      for (let step = 1; step <= ph08Steps; step++) {
        const res = solveImplicitDriveSubstep({
          adapter: rig.adapter,
          mapped: rig.mapped,
          commandsByActuatorId: cmdMap,
          powerAvailable: true,
          motorEnergyRemainingJ: energyRemJ,
          substepDt: ph08SubstepDt,
          prevAcceptedZ: prevZ,
          prevDriveMode: prevMode,
          bearingResistanceNm: 0, // match pure ODE fixture
        });

        expect(res.accepted, `step ${step} diag: ${JSON.stringify(res.failureDiagnostic)}`).toBe(true);
        expect(res.maxResidualRadS).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
        maxResidual = Math.max(maxResidual, res.maxResidualRadS);

        const acct = res.actuatorAccounting[0]!;
        expect(Math.abs(acct.terminalVoltageV)).toBeLessThanOrEqual(V_NOMINAL_V + 1e-6);
        expect(acct.gearLossJ).toBeGreaterThanOrEqual(-SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J);
        maxAbsV = Math.max(maxAbsV, Math.abs(acct.terminalVoltageV));
        minWGearJ = Math.min(minWGearJ, acct.gearLossJ);

        cumBusJ += res.totalBusEnergyJ;
        cumCuJ += res.totalCopperLossJ;
        cumGearJ += res.totalGearLossJ;
        energyRemJ -= res.totalBusEnergyJ;
        prevZ = [...res.acceptedZ];
        prevMode = ['drive'];

        const cp = checkpointBySubstep.get(step);
        if (cp) {
          const js = rig.adapter.getJointState('axle');
          const wActual = js.velocity;
          const thetaActual = js.unwrapAngleRad ?? js.position;
          const wRelErr = Math.abs(wActual - cp.w_rad_s) / Math.max(1e-9, Math.abs(cp.w_rad_s));
          const thetaRelErr =
            Math.abs(thetaActual - cp.theta_rad) / Math.max(1e-9, Math.abs(cp.theta_rad));
          expect(wRelErr).toBeLessThanOrEqual(0.01);
          expect(thetaRelErr).toBeLessThanOrEqual(0.01);
        }
      }

      const finalJs = rig.adapter.getJointState('axle');
      const wFinalRelErr =
        Math.abs(finalJs.velocity - ref240.w_final_rad_s) / ref240.w_final_rad_s;
      const thetaFinalRelErr =
        Math.abs((finalJs.unwrapAngleRad ?? finalJs.position) - ref240.theta_final_rad) /
        ref240.theta_final_rad;
      const keActual = 0.5 * ORACLE.sec6_2_4_implicit_rotor_ode.fixture.I_wheel_kgm2 * finalJs.velocity * finalJs.velocity;
      const eBusRelErr = Math.abs(cumBusJ - ref240.E_bus_J) / ref240.E_bus_J;
      const eCuRelErr = Math.abs(cumCuJ - ref240.E_cu_J) / ref240.E_cu_J;
      const wGearRelErr = Math.abs(cumGearJ - ref240.Wgear_J) / ref240.Wgear_J;
      const keRelErr = Math.abs(keActual - ref240.KE_J) / ref240.KE_J;

      expect(wFinalRelErr).toBeLessThanOrEqual(0.01);
      expect(thetaFinalRelErr).toBeLessThanOrEqual(0.01);
      expect(eBusRelErr).toBeLessThanOrEqual(0.01);
      expect(eCuRelErr).toBeLessThanOrEqual(0.01);
      expect(wGearRelErr).toBeLessThanOrEqual(0.01);
      expect(keRelErr).toBeLessThanOrEqual(0.01);
      expect(maxResidual).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
      expect(maxAbsV).toBeLessThanOrEqual(V_NOMINAL_V + 1e-6);
      expect(minWGearJ).toBeGreaterThanOrEqual(-SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J);
    } finally {
      rig.dispose();
    }

    // 2. Dynamic stator in zero-g: verify equal and opposite reaction torque (angular momentum conservation)
    const freeRig = createIsolatedRotorRig({
      ratio: 20,
      statorFixed: false,
      statorInertiaX: 0.05,
      rotorInertiaX: 0.00162,
    });

    try {
      const cmdMap = new Map<string, ImplicitDriveCommandLike>([
        ['drive0', { actuatorId: 'drive0', mode: 'drive', drive: 1.0, brake: 0 }],
      ]);
      let prevZ = [0];
      let prevMode: ('neutral' | 'drive' | 'brake')[] = ['neutral'];

      for (let step = 0; step < 12; step++) {
        const res = solveImplicitDriveSubstep({
          adapter: freeRig.adapter,
          mapped: freeRig.mapped,
          commandsByActuatorId: cmdMap,
          powerAvailable: true,
          motorEnergyRemainingJ: 180_000,
          substepDt: SIM_SUBSTEP_DT,
          prevAcceptedZ: prevZ,
          prevDriveMode: prevMode,
          bearingResistanceNm: 0,
        });
        expect(res.accepted).toBe(true);
        prevZ = [...res.acceptedZ];
        prevMode = ['drive'];
      }

      const statorState = freeRig.adapter.getBodyState('stator');
      const rotorState = freeRig.adapter.getBodyState('rotor');
      // Rotor spins +X, stator must react -X with equal & opposite angular momentum L = I * omega
      expect(rotorState.angvel[0]).toBeGreaterThan(10);
      expect(statorState.angvel[0]).toBeLessThan(-0.3);
      const lStator = 0.05 * statorState.angvel[0];
      const lRotor = 0.00162 * rotorState.angvel[0];
      expect(Math.abs(lStator + lRotor)).toBeLessThan(1e-4);
    } finally {
      freeRig.dispose();
    }

    // 3. All 6 electrical regimes (zero-speed, rated-knee, near-no-load, overspeed open-circuit,
    //    overspeed reverse-braking, reversal through zero) verified against Python oracle + live solver
    const m400Regimes = ORACLE.sec6_2_electrical_model.regimes_matrix.M400!;
    const regimeNames = [
      'zero_speed',
      'rated_knee',
      'near_no_load',
      'external_overspeed_open_circuit',
      'external_overspeed_reverse_braking',
      'reversal_through_zero',
    ] as const;

    const motorParams20 = makeM400Params('drive0', 20);
    for (const regimeName of regimeNames) {
      const refRegime = m400Regimes[regimeName]!;
      const refRatio20 = refRegime.by_ratio['20']!;

      // Direct electrical model verification
      const interval = computeFeasibleCurrentInterval(motorParams20, refRegime.u, refRegime.wm_rad_s);
      expect(interval.feasible).toBe(refRegime.interval.feasible);
      expect(interval.lo).toBeCloseTo(refRegime.interval.lo, 9);
      expect(interval.hi).toBeCloseTo(refRegime.interval.hi, 9);

      const currentA = interval.feasible ? interval.sign * interval.hi : 0;
      const dTheta = (refRegime.wm_rad_s / 20) * SIM_SUBSTEP_DT;
      const acct = computeMotorStepAccounting(
        motorParams20,
        refRegime.u,
        currentA,
        dTheta,
        SIM_SUBSTEP_DT,
      );

      expect(acct.currentA).toBeCloseTo(refRatio20.current_A, 9);
      expect(acct.jointTorqueNm).toBeCloseTo(refRatio20.tau_j_Nm, 9);
      expect(acct.gearLossJ).toBeCloseTo(refRatio20.Wgear_J, 9);
      expect(acct.gearLossJ).toBeGreaterThanOrEqual(-SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J);
      expect(acct.copperLossJ).toBeCloseTo(refRatio20.E_cu_J, 9);
      expect(acct.busEnergyJ).toBeCloseTo(refRatio20.E_bus_J, 9);
      expect(acct.dumpEnergyJ).toBeCloseTo(refRatio20.E_dump_J, 9);
      if (acct.currentA !== 0) {
        expect(Math.abs(acct.terminalVoltageV)).toBeLessThanOrEqual(V_NOMINAL_V + 1e-6);
      }

      // Live implicit solver substep initialized at the exact regime joint speed
      const wJointInit = refRegime.wm_rad_s / 20;
      const regimeRig = createIsolatedRotorRig({
        ratio: 20,
        statorFixed: true,
        rotorInertiaX: 0.05, // moderate inertia so speed stays cleanly within each regime during 1 substep
        rotorInitialAngVelX: wJointInit,
      });
      try {
        const cmdMap = new Map<string, ImplicitDriveCommandLike>([
          ['drive0', { actuatorId: 'drive0', mode: 'drive', drive: refRegime.u, brake: 0 }],
        ]);
        const subRes = solveImplicitDriveSubstep({
          adapter: regimeRig.adapter,
          mapped: regimeRig.mapped,
          commandsByActuatorId: cmdMap,
          powerAvailable: true,
          motorEnergyRemainingJ: 180_000,
          substepDt: SIM_SUBSTEP_DT,
          prevAcceptedZ: [refRegime.wm_rad_s],
          prevDriveMode: ['drive'],
          bearingResistanceNm: 0,
        });
        expect(subRes.accepted).toBe(true);
        expect(subRes.maxResidualRadS).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
        const subAcct = subRes.actuatorAccounting[0]!;
        expect(subAcct.gearLossJ).toBeGreaterThanOrEqual(-SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J);
        if (subAcct.currentA !== 0) {
          expect(Math.abs(subAcct.terminalVoltageV)).toBeLessThanOrEqual(V_NOMINAL_V + 1e-6);
        }
        if (regimeName === 'external_overspeed_open_circuit') {
          expect(subAcct.currentA).toBe(0);
          expect(subAcct.busEnergyJ).toBe(0);
        } else if (regimeName === 'external_overspeed_reverse_braking') {
          expect(subAcct.currentA).toBeLessThan(0);
          expect(subAcct.busEnergyJ).toBe(0);
          expect(subAcct.dumpEnergyJ).toBeGreaterThan(0);
        } else if (regimeName === 'reversal_through_zero') {
          expect(subAcct.currentA).toBeGreaterThan(0);
          expect(subAcct.jointTorqueNm).toBeGreaterThan(0);
        }
      } finally {
        regimeRig.dispose();
      }
    }
  });

  it('PH09: gear ratio speed/torque relationship across ratio = 5, 10, 20', () => {
    const ratios: readonly GearRatio[] = [5, 10, 20];
    const stallTorqueByRatio = new Map<GearRatio, number>();
    const noLoadSpeedByRatio = new Map<GearRatio, number>();

    for (const ratio of ratios) {
      // 1. Stall torque (locked/huge inertia at zero speed)
      const stallRig = createIsolatedRotorRig({
        ratio,
        statorFixed: true,
        rotorInertiaX: 1e6,
      });
      try {
        const cmdMap = new Map<string, ImplicitDriveCommandLike>([
          ['drive0', { actuatorId: 'drive0', mode: 'drive', drive: 1.0, brake: 0 }],
        ]);
        const res = solveImplicitDriveSubstep({
          adapter: stallRig.adapter,
          mapped: stallRig.mapped,
          commandsByActuatorId: cmdMap,
          powerAvailable: true,
          motorEnergyRemainingJ: 180_000,
          substepDt: SIM_SUBSTEP_DT,
          prevAcceptedZ: [0],
          prevDriveMode: ['neutral'],
          bearingResistanceNm: 0,
        });
        expect(res.accepted).toBe(true);
        stallTorqueByRatio.set(ratio, res.actuatorAccounting[0]!.jointTorqueNm);
      } finally {
        stallRig.dispose();
      }

      // 2. No-load steady-state speed (W210-class rotor inertia spun up to no-load equilibrium)
      const spinRig = createIsolatedRotorRig({
        ratio,
        statorFixed: true,
        rotorInertiaX: 0.015,
      });
      try {
        const cmdMap = new Map<string, ImplicitDriveCommandLike>([
          ['drive0', { actuatorId: 'drive0', mode: 'drive', drive: 1.0, brake: 0 }],
        ]);
        let prevZ = [0];
        let prevMode: ('neutral' | 'drive' | 'brake')[] = ['neutral'];
        for (let s = 0; s < 400; s++) {
          const res = solveImplicitDriveSubstep({
            adapter: spinRig.adapter,
            mapped: spinRig.mapped,
            commandsByActuatorId: cmdMap,
            powerAvailable: true,
            motorEnergyRemainingJ: 180_000,
            substepDt: SIM_SUBSTEP_DT,
            prevAcceptedZ: prevZ,
            prevDriveMode: prevMode,
            bearingResistanceNm: 0,
          });
          expect(res.accepted).toBe(true);
          prevZ = [...res.acceptedZ];
          prevMode = ['drive'];
        }
        noLoadSpeedByRatio.set(ratio, spinRig.adapter.getJointState('axle').velocity);
      } finally {
        spinRig.dispose();
      }
    }

    const tau5 = stallTorqueByRatio.get(5)!;
    const tau10 = stallTorqueByRatio.get(10)!;
    const tau20 = stallTorqueByRatio.get(20)!;
    const w5 = noLoadSpeedByRatio.get(5)!;
    const w10 = noLoadSpeedByRatio.get(10)!;
    const w20 = noLoadSpeedByRatio.get(20)!;

    // Torque scales linearly with gear ratio: tau(20) = 2 * tau(10) = 4 * tau(5)
    expect(tau10 / tau5).toBeCloseTo(2.0, 3);
    expect(tau20 / tau10).toBeCloseTo(2.0, 3);
    expect(tau20 / tau5).toBeCloseTo(4.0, 3);

    // No-load speed scales inversely with gear ratio: w(5) = 2 * w(10) = 4 * w(20)
    expect(w5 / w10).toBeCloseTo(2.0, 2);
    expect(w10 / w20).toBeCloseTo(2.0, 2);
    expect(w5 / w20).toBeCloseTo(4.0, 2);
  });

  it('PH10 & PH26: 4-motor Reference Rover shared battery budget (2kW lambda=1, 1kW lambda≈0.85), B30/B50 depletion -> coasting, and mirror/ID symmetry', () => {
    const ref2kW = ORACLE.sec6_2_2_battery_budget.rover_4xM400_u075_stall_2kW;
    const ref1kW = ORACLE.sec6_2_2_battery_budget.rover_4xM400_u075_stall_1kW;

    // 1. Direct shared battery allocation check at 2kW (B50) and 1kW (B30)
    const ids = ['driveL', 'driveR', 'driveRearL', 'driveRearR'] as const;
    const motors = ids.map((id) => makeM400Params(id, 10));
    const commands = [0.75, 0.75, 0.75, 0.75];
    const speeds = [0, 0, 0, 0];
    const intervals = motors.map((m, i) => computeFeasibleCurrentInterval(m, commands[i]!, speeds[i]!));

    const alloc2kW = allocateBatteryBudget(motors, commands, speeds, intervals, 2000, 180_000, SIM_SUBSTEP_DT, true);
    expect(alloc2kW.lambda).toBe(1);
    expect(alloc2kW.totalBusPowerW).toBeCloseTo(ref2kW.total_bus_power_W, 6);
    for (let i = 0; i < 4; i++) {
      expect(alloc2kW.currentsA[i]).toBeCloseTo(ref2kW.currents_A[i]!, 6);
    }

    const alloc1kW = allocateBatteryBudget(motors, commands, speeds, intervals, 1000, 108_000, SIM_SUBSTEP_DT, true);
    expect(alloc1kW.lambda).toBeCloseTo(ref1kW.lambda, 6);
    expect(alloc1kW.lambda).toBeGreaterThan(0.84);
    expect(alloc1kW.lambda).toBeLessThan(0.86);
    expect(alloc1kW.totalBusPowerW).toBeLessThanOrEqual(alloc1kW.pCapW);
    expect(alloc1kW.totalBusPowerW).toBeCloseTo(ref1kW.total_bus_power_W, 4);
    for (let i = 0; i < 4; i++) {
      expect(alloc1kW.currentsA[i]).toBeCloseTo(ref1kW.currents_A[i]!, 6);
    }

    // 2. ID permutation invariance (PH26)
    const reversedMotors = [...motors].reverse();
    const reversedIntervals = [...intervals].reverse();
    const alloc1kWRev = allocateBatteryBudget(
      reversedMotors,
      commands,
      speeds,
      reversedIntervals,
      1000,
      108_000,
      SIM_SUBSTEP_DT,
      true,
    );
    expect(alloc1kWRev.lambda).toBe(alloc1kW.lambda);
    expect(alloc1kWRev.totalBusPowerW).toBe(alloc1kW.totalBusPowerW);
    for (let i = 0; i < 4; i++) {
      expect(alloc1kWRev.currentsA[i]).toBe(alloc1kW.currentsA[3 - i]);
    }

    // 3. Exact B30 & B50 depletion tick counts matching Python oracle (at full stall u=1.0)
    const runLedgerDepletion = (capacityJ: number, maxDischargeW: number) => {
      let ledger = createInitialBatteryLedger(true, capacityJ, maxDischargeW);
      const uFull = [1, 1, 1, 1];
      const ivFull = motors.map((m, i) => computeFeasibleCurrentInterval(m, uFull[i]!, 0));
      let depletionTick = -1;
      for (let tick = 0; tick <= 20_000; tick++) {
        const resv = reserveComputerEnergyForOuterTick(ledger, SIM_OUTER_DT);
        if (!resv.powerAvailable) {
          ledger = commitOuterTickBatteryLedger(ledger, {
            computerEnergyJ: resv.computerEnergyReservedJ,
            motorBusEnergyJ: 0,
            copperLossJ: 0,
            gearLossJ: 0,
            dumpEnergyJ: 0,
            powerAvailableAfterReserve: false,
          });
          depletionTick = tick;
          break;
        }
        const a0 = allocateBatteryBudget(
          motors,
          uFull,
          speeds,
          ivFull,
          maxDischargeW,
          resv.motorEnergyRemainingJ,
          SIM_SUBSTEP_DT,
          true,
        );
        const e0 = a0.totalBusPowerW * SIM_SUBSTEP_DT;
        const remAfter0 = Math.max(0, resv.motorEnergyRemainingJ - e0);
        const a1 = allocateBatteryBudget(
          motors,
          uFull,
          speeds,
          ivFull,
          maxDischargeW,
          remAfter0,
          SIM_SUBSTEP_DT,
          true,
        );
        const e1 = a1.totalBusPowerW * SIM_SUBSTEP_DT;
        ledger = commitOuterTickBatteryLedger(ledger, {
          computerEnergyJ: resv.computerEnergyReservedJ,
          motorBusEnergyJ: e0 + e1,
          copperLossJ: e0 + e1,
          gearLossJ: 0,
          dumpEnergyJ: 0,
          powerAvailableAfterReserve: true,
        });
        expect(ledger.remainingJ).toBeGreaterThanOrEqual(0);
      }
      return { depletionTick, ledger };
    };

    const depB30 = runLedgerDepletion(
      ORACLE.sec6_2_2_battery_budget.depletion_B30.capacity_J,
      ORACLE.sec6_2_2_battery_budget.depletion_B30.max_discharge_W,
    );
    expect(depB30.depletionTick).toBe(ORACLE.sec6_2_2_battery_budget.depletion_B30.depletion_tick);
    expect(depB30.ledger.remainingJ).toBe(0);
    expect(depB30.ledger.powerAvailable).toBe(false);

    const depB50 = runLedgerDepletion(
      ORACLE.sec6_2_2_battery_budget.depletion_B50.capacity_J,
      ORACLE.sec6_2_2_battery_budget.depletion_B50.max_discharge_W,
    );
    expect(depB50.depletionTick).toBe(ORACLE.sec6_2_2_battery_budget.depletion_B50.depletion_tick);
    expect(depB50.ledger.remainingJ).toBe(0);
    expect(depB50.ledger.powerAvailable).toBe(false);

    // 4. Live HeadlessSimulation B30 Rover depletion -> clean power-off coasting with E >= 0 & L/R mirror symmetry
    const b30Raw = loadReferenceRoverRaw();
    for (const part of b30Raw.parts) {
      if (part.id === 'battery') {
        part.sku = 'B30';
        part.pose.p[1] = 0.0375;
      } else if (part.id === 'computer') {
        part.pose.p[1] = 0.0825;
      }
    }
    for (const joint of b30Raw.joints) {
      if (joint.id === 'batteryMount') {
        joint.anchorB[1] = -0.03;
      } else if (joint.id === 'computerMount') {
        joint.anchorA[1] = 0.03;
      }
    }
    const b30Ir = assembleFromJson(b30Raw);
    const flatEnv = createFlatAsphaltEnvironment();
    const sim = new HeadlessSimulation(b30Ir, flatEnv, {
      skipSettling: true,
      maxCompetitionTicks: 600,
    });

    try {
      // Run 20 ticks to get the rover moving forward, check L/R mirror symmetry
      for (let t = 0; t < 20; t++) {
        const out = sim.stepOuterTick();
        expect(out.committed, `tick ${t} failed: ${out.reason} ${JSON.stringify(out.failureDiagnostic)}`).toBe(true);
      }
      const movingTel = sim.getTelemetry();
      expect(movingTel.speedMps).toBeGreaterThan(0.5);
      // Mirror symmetry: chassis stays near centerline X=0 and frontL/frontR have symmetric |current|
      const chassisState = sim.getAdapter().getBodyState(b30Ir.rootBodyId);
      expect(Math.abs(chassisState.translation[0])).toBeLessThan(1e-3);
      const actById = new Map(movingTel.actuators.map((a) => [a.actuatorId, a]));
      expect(Math.abs(actById.get('driveL')!.actualCurrentA)).toBeCloseTo(
        Math.abs(actById.get('driveR')!.actualCurrentA),
        1,
      );

      // Restore checkpoint with small remaining battery (40 J) so it depletes cleanly mid-motion
      const cp = sim.takeCheckpoint();
      sim.restoreCheckpoint({
        ...cp,
        battery: {
          ...cp.battery,
          remainingJ: 40.0,
        },
      });

      let sawPowerOff = false;
      for (let t = 0; t < 120; t++) {
        const out = sim.stepOuterTick();
        expect(out.committed, `tick ${t} failed: ${out.reason} ${JSON.stringify(out.failureDiagnostic)}`).toBe(true);
        expect(out.terminated).toBe(false);
        const ledger = sim.getBatteryLedger();
        expect(ledger.remainingJ).toBeGreaterThanOrEqual(0);
        if (!ledger.powerAvailable) {
          sawPowerOff = true;
          const tel = sim.getTelemetry();
          expect(tel.batteryRemainingJ).toBe(0);
          expect(tel.totalBusPowerW).toBe(0);
          for (const a of tel.actuators) {
            expect(a.mode).toBe('neutral');
            expect(a.actualCurrentA).toBe(0);
          }
        }
      }
      expect(sawPowerOff).toBe(true);
    } finally {
      sim.dispose();
    }
  });

  it('PH19: grounded 4-wheel rover on 18.435° slope — rollback-to-climb without deadlock and explicit passive brake holding', () => {
    const slopeEnv = createSlopeEnvironment(18.435, 'asphalt');

    // 1. Rollback-to-climb: hold neutral for first 0.25 s (let gravity accelerate rover downhill +Z),
    //    then drive full forward (u = 1.0) to reverse wheel rotation through zero and climb uphill (-Z, +Y).
    const climbRaw = loadReferenceRoverRaw();
    climbRaw.controller = {
      registers: 5,
      program: [
        { op: 'time', d: 0 },
        { op: 'const', d: 1, value: 72 },
        { op: 'gt', d: 2, a: 0, b: 1 }, // 1 if t > 0.25 s else 0
        { op: 'const', d: 3, value: 0.75 },
        { op: 'const', d: 4, value: 0.0 },
        { op: 'select', d: 3, c: 2, a: 3, b: 4 },
        { op: 'neg', d: 4, a: 3 },
        { op: 'output', id: 'driveR', a: 4 },
        { op: 'output', id: 'driveRearR', a: 4 },
        { op: 'output', id: 'driveL', a: 3 },
        { op: 'output', id: 'driveRearL', a: 3 },
      ],
    };

    const climbIr = assembleFromJson(climbRaw);
    const climbSim = new HeadlessSimulation(climbIr, slopeEnv, {
      skipSettling: true,
      maxCompetitionTicks: 600,
    });

    try {
      let maxResidual = 0;
      let sawDownhillRoll = false;
      let zAtReverse = 0;

      // Run 240 ticks (2.0 s): first 30 ticks roll downhill, then 210 ticks climb uphill
      for (let t = 0; t < 300; t++) {
        const out = climbSim.stepOuterTick();
        expect(out.committed, `tick ${t} failed: ${out.reason} ${JSON.stringify(out.failureDiagnostic)}`).toBe(true);
        expect(out.terminated).toBe(false);
        expect(out.maxResidualRadS).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
        maxResidual = Math.max(maxResidual, out.maxResidualRadS);

        const rootState = climbSim.getAdapter().getBodyState(climbIr.rootBodyId);
        if (t === 74) {
          // Should be rolling downhill (+Z velocity) when drive engages
          if (rootState.linvel[2] > 0.2) {
            sawDownhillRoll = true;
          }
          zAtReverse = rootState.translation[2];
        }
      }

      const finalRoot = climbSim.getAdapter().getBodyState(climbIr.rootBodyId);
      expect(sawDownhillRoll).toBe(true);
      // Climbed significantly uphill (-Z) from the reversal point without deadlock
      expect(finalRoot.translation[2]).toBeLessThan(zAtReverse - 1.0);
      expect(finalRoot.linvel[2]).toBeLessThan(-0.5);
      expect(maxResidual).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
    } finally {
      climbSim.dispose();
    }

    // 2. Explicit passive brake holding on 18.435° slope
    const brakeRaw = loadReferenceRoverRaw();
    brakeRaw.controller = {
      registers: 1,
      program: [
        { op: 'const', d: 0, value: 1.0 },
        { op: 'brake', id: 'driveR', a: 0 },
        { op: 'brake', id: 'driveRearR', a: 0 },
        { op: 'brake', id: 'driveL', a: 0 },
        { op: 'brake', id: 'driveRearL', a: 0 },
      ],
    };

    const brakeIr = assembleFromJson(brakeRaw);
    const brakeSim = new HeadlessSimulation(brakeIr, slopeEnv, {
      skipSettling: true,
      maxCompetitionTicks: 600,
    });

    try {
      // Let rover drop onto slope for 40 ticks with full brake engaged
      for (let t = 0; t < 40; t++) {
        const out = brakeSim.stepOuterTick();
        expect(out.committed, `tick ${t} failed: ${out.reason} ${JSON.stringify(out.failureDiagnostic)}`).toBe(true);
      }

      const posAfterLand = [...brakeSim.getAdapter().getBodyState(brakeIr.rootBodyId).translation];
      const motorBusBefore = brakeSim.getBatteryLedger().cumulativeMotorBusEnergyJ;

      // Hold on slope for 120 more ticks (1.0 s)
      for (let t = 0; t < 120; t++) {
        const out = brakeSim.stepOuterTick();
        expect(out.committed, `tick ${t} failed: ${out.reason} ${JSON.stringify(out.failureDiagnostic)}`).toBe(true);
        expect(out.terminated).toBe(false);
      }

      const posAfterHold = brakeSim.getAdapter().getBodyState(brakeIr.rootBodyId).translation;
      const telHold = brakeSim.getTelemetry();
      const driftZ = Math.abs(posAfterHold[2]! - posAfterLand[2]!);

      expect(driftZ).toBeLessThan(0.05);
      expect(telHold.speedMps).toBeLessThan(0.05);
      // Passive brake draws zero motor bus energy
      expect(brakeSim.getBatteryLedger().cumulativeMotorBusEnergyJ).toBe(motorBusBefore);
      for (const a of telHold.actuators) {
        expect(a.mode).toBe('brake');
        expect(a.actualCurrentA).toBe(0);
      }
    } finally {
      brakeSim.dispose();
    }
  });

  it('PH20: strict outer-tick rollback on solver failure leaves stateDigest, battery, VM, contacts, and body poses bit-for-bit identical', () => {
    const ir = assembleFromJson(loadReferenceRoverRaw());
    const env = createFlatAsphaltEnvironment();

    const mutableSolverConfig: { maxEvals?: number; acceptResidualRadS?: number } = {};
    const failSim = new HeadlessSimulation(ir, env, {
      skipSettling: true,
      maxCompetitionTicks: 600,
      solverConfig: mutableSolverConfig,
    });

    try {
      // Advance 12 ticks (3 control cycles) so VM registers, battery, contacts, and velocities are all active
      for (let t = 0; t < 12; t++) {
        const o = failSim.stepOuterTick();
        expect(o.committed).toBe(true);
      }

      // Now inject impossible solver thresholds (maxEvals: 1, acceptResidualRadS: 1e-12) on transient control tick 12
      mutableSolverConfig.maxEvals = 1;
      mutableSolverConfig.acceptResidualRadS = 1e-12;

      // Snapshot every observable piece of pre-tick state on failSim
      const preDigest = failSim.getStateDigest();
      const preBattery = failSim.getBatteryLedger();
      const preCp = failSim.takeCheckpoint();
      const preTick = failSim.getTick();
      const prePhase = failSim.getPhase();

      const adapter: PhysicsAdapter = failSim.getAdapter();
      const mapped = failSim.getMappedMachine();
      const preBodies = mapped.bodies.map((b) => {
        const s = createEmptyBodyState();
        adapter.getBodyState(b.bodyId, s);
        return {
          bodyId: b.bodyId,
          translation: [...s.translation],
          rotation: [...s.rotation],
          linvel: [...s.linvel],
          angvel: [...s.angvel],
          isSleeping: s.isSleeping,
        };
      });
      const preJoints = mapped.joints.map((j) => {
        const s = createEmptyJointState();
        adapter.getJointState(j.jointId, s);
        return {
          jointId: j.jointId,
          position: s.position,
          velocity: s.velocity,
          unwrapAngleRad: s.unwrapAngleRad,
        };
      });

      // Step tick 12 (which is also a VM control tick: 12 % 4 === 0!) -> solver MUST fail and rollback!
      const outcome = failSim.stepOuterTick();

      expect(outcome.committed).toBe(false);
      expect(outcome.terminated).toBe(true);
      expect(outcome.reason).toBe('SIM_NUMERICAL_FAILURE');
      expect(outcome.failureDiagnostic).toBeDefined();
      expect(outcome.failureDiagnostic!.code).toBe('CONVERGENCE_FAILED');
      expect(outcome.failureDiagnostic!.evalCount).toBe(1);
      expect(outcome.failureDiagnostic!.maxResidualRadS).toBeGreaterThan(1e-12);
      expect(outcome.failureDiagnostic!.message.length).toBeGreaterThan(0);

      // Verify post-failure state is BIT-FOR-BIT identical to pre-tick state
      // (Note: Tag 6 of stateDigest intentionally binds terminationReason='SIM_NUMERICAL_FAILURE'.)
      expect(failSim.getTick()).toBe(preTick);
      expect(failSim.getPhase()).toBe(prePhase);
      expect(failSim.getStateDigest()).toBe(outcome.stateDigest);
      expect(outcome.stateDigest).not.toBe(preDigest);

      // Battery ledger bit-for-bit identical
      expect(failSim.getBatteryLedger()).toEqual(preBattery);

      // VM snapshot bit-for-bit identical (even though tick 12 executed the VM before substep 0!)
      const postCp = failSim.takeCheckpoint();
      expect(postCp.vmSnapshot).not.toBeNull();
      expect(Array.from(postCp.vmSnapshot!.registers)).toEqual(
        Array.from(preCp.vmSnapshot!.registers),
      );
      expect(postCp.vmSnapshot!.driveOutputs).toEqual(preCp.vmSnapshot!.driveOutputs);
      expect(postCp.vmSnapshot!.brakeOutputs).toEqual(preCp.vmSnapshot!.brakeOutputs);
      expect(postCp.vmSnapshot!.lastTickDiagFlags).toBe(preCp.vmSnapshot!.lastTickDiagFlags);
      expect(postCp.vmSnapshot!.cumulativeDiagCounts).toEqual(
        preCp.vmSnapshot!.cumulativeDiagCounts,
      );

      // Contact latches & airtime bit-for-bit identical
      expect(postCp.contactLatched).toEqual(preCp.contactLatched);
      expect(postCp.contactNow).toEqual(preCp.contactNow);
      expect(postCp.airtime).toEqual(preCp.airtime);

      // Body poses & velocities bit-for-bit identical
      for (let i = 0; i < mapped.bodies.length; i++) {
        const s = createEmptyBodyState();
        adapter.getBodyState(mapped.bodies[i]!.bodyId, s);
        const pre = preBodies[i]!;
        expect([...s.translation]).toEqual(pre.translation);
        expect([...s.rotation]).toEqual(pre.rotation);
        expect([...s.linvel]).toEqual(pre.linvel);
        expect([...s.angvel]).toEqual(pre.angvel);
        expect(s.isSleeping).toBe(pre.isSleeping);
      }

      // Joint states bit-for-bit identical
      for (let i = 0; i < mapped.joints.length; i++) {
        const s = createEmptyJointState();
        adapter.getJointState(mapped.joints[i]!.jointId, s);
        const pre = preJoints[i]!;
        expect(s.position).toBe(pre.position);
        expect(s.velocity).toBe(pre.velocity);
        expect(s.unwrapAngleRad).toBe(pre.unwrapAngleRad);
      }

      // Restoring pre-tick checkpoint clears terminationReason and reproduces preDigest bit-for-bit
      failSim.restoreCheckpoint(preCp);
      expect(failSim.getStateDigest()).toBe(preDigest);
    } finally {
      failSim.dispose();
    }
  });
});
