import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { BATTERIES, GEAR_UNITS, MOTORS } from '@forge-arena/catalog';
import type { GearRatio, MotorSku } from '@forge-arena/protocol';
import {
  SIM_INTERNAL_SUBSTEPS,
  SIM_OUTER_DT,
  SIM_SUBSTEP_DT,
  SOLVER_BATTERY_ZERO_SNAP_J,
  V_NOMINAL_V,
  allocateBatteryBudget,
  commitOuterTickBatteryLedger,
  computeBatterySoc,
  computeFeasibleCurrentInterval,
  computeGearEfficiencyFactor,
  computeMotorBusPowerW,
  computeMotorJointTorqueNm,
  computeMotorStepAccounting,
  computeSubstepPowerCap,
  createInitialBatteryLedger,
  reserveComputerEnergyForOuterTick,
  type MotorElectricalParams,
} from '@forge-arena/sim-core';

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../..',
);
const ORACLE_PATH = path.join(REPO_ROOT, 'docs/p2/python-p2-reference.json');

interface OracleInterval {
  feasible: boolean;
  sign: -1 | 0 | 1;
  lo: number;
  hi: number;
  i_req_mag: number;
  i_max_winding: number;
}

interface OracleRatioEntry {
  u: number;
  wm_rad_s: number;
  w_joint_rad_s: number;
  delta_theta_rad: number;
  current_A: number;
  tau_m_Nm: number;
  tau_j_Nm: number;
  p0_W: number;
  f_blend: number;
  v_term_V: number;
  Wm_J: number;
  Wj_J: number;
  Wgear_J: number;
  E_cu_J: number;
  E_bus_J: number;
  E_dump_J: number;
  P_bus_W: number;
  identity_residual_J: number;
  id?: string;
}

interface OracleRegimeEntry {
  u: number;
  wm_rad_s: number;
  interval: OracleInterval;
  by_ratio: Record<string, OracleRatioEntry>;
}

interface OracleGearBlendPoint {
  p0_W: number;
  f: number;
  gear_loss_rate_W: number;
}

interface OracleAllocation {
  lambda: number;
  lambda_exact_80iter: number;
  lambda_bisect_abs_err: number;
  p_cap_W: number;
  p_guard_W: number;
  p_alloc_W: number;
  total_bus_power_W: number;
  bisection_used: boolean;
  currents_A: number[];
  bus_powers_W: number[];
  accountings: OracleRatioEntry[];
  lambda_analytical?: number;
}

interface OracleDepletion {
  battery_sku: 'B30' | 'B50';
  capacity_J: number;
  max_discharge_W: number;
  first_energy_limited_tick: number;
  depletion_tick: number;
  depletion_time_s: number;
  final_remaining_J: number;
  cumulative_computer_J: number;
  cumulative_motor_bus_J: number;
  cumulative_copper_loss_J: number;
  total_accounted_J: number;
}

interface PythonP2Reference {
  sec6_2_electrical_model: {
    constants: {
      V_nom_V: number;
      V_lim_V: number;
      P_lim_reserve_W: number;
      P_blend_W: number;
      substep_dt_s: number;
    };
    regimes_matrix: Record<MotorSku, Record<string, OracleRegimeEntry>>;
    gear_blend_sweep: Record<string, OracleGearBlendPoint[]>;
  };
  sec6_2_2_battery_budget: {
    rover_4xM400_u075_stall_2kW: OracleAllocation;
    rover_4xM400_u075_stall_1kW: OracleAllocation;
    mixed_motoring_and_regen_no_offset: {
      mixed_1kW: OracleAllocation;
      motoring_only_1kW: OracleAllocation;
      lambda_diff: number;
      regen_dump_energy_per_substep_J: number;
      no_regen_offset_verified: boolean;
    };
    depletion_B30: OracleDepletion;
    depletion_B50: OracleDepletion;
  };
}

const oracle: PythonP2Reference = JSON.parse(
  fs.readFileSync(ORACLE_PATH, 'utf8'),
) as PythonP2Reference;

const MOTOR_SKUS: readonly MotorSku[] = ['M200', 'M400'];
const GEAR_RATIOS: readonly GearRatio[] = [1, 3, 5, 10, 20];
const REGIME_NAMES = [
  'zero_speed',
  'rated_knee',
  'near_no_load',
  'external_overspeed_open_circuit',
  'external_overspeed_reverse_braking',
  'reversal_through_zero',
] as const;

function makeMotorParams(
  sku: MotorSku,
  ratio: GearRatio,
  actuatorId = `${sku}_r${ratio}`,
): MotorElectricalParams {
  const motor = MOTORS[sku];
  const gear = GEAR_UNITS[ratio];
  return {
    actuatorId,
    sku,
    ratio,
    efficiency: gear.efficiency,
    pRatedW: motor.ratedPowerW,
    vNominalV: V_NOMINAL_V,
    tauMaxNm: motor.maxTorqueNm,
    resistanceOhm: motor.resistanceOhm,
    ktNmPerA: motor.kt,
    keVsPerRad: motor.ke,
  };
}

describe('P2 Electrical Model & Shared Battery Budget (Python Oracle Cross-Check)', () => {
  describe('Sec 6.2.1–6.2.3: 2 SKUs × 6 regimes × 5 ratios matrix', () => {
    for (const sku of MOTOR_SKUS) {
      for (const regimeName of REGIME_NAMES) {
        it(`matches Python oracle for ${sku} / ${regimeName} across all 5 gear ratios`, () => {
          const regime = oracle.sec6_2_electrical_model.regimes_matrix[sku][regimeName];
          expect(regime).toBeDefined();
          if (!regime) throw new Error('missing regime');

          const dt = oracle.sec6_2_electrical_model.constants.substep_dt_s;
          expect(Math.abs(dt - SIM_SUBSTEP_DT)).toBeLessThan(1e-15);

          for (const ratio of GEAR_RATIOS) {
            const params = makeMotorParams(sku, ratio);
            const expectedRatio = regime.by_ratio[String(ratio)]!;
            expect(expectedRatio).toBeDefined();

            // 1. Feasible current interval cross-check
            const iv = computeFeasibleCurrentInterval(params, regime.u, regime.wm_rad_s);
            expect(iv.feasible).toBe(regime.interval.feasible);
            expect(iv.sign).toBe(regime.interval.sign);
            expect(Math.abs(iv.lo - regime.interval.lo)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(iv.hi - regime.interval.hi)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(iv.iReqMag - regime.interval.i_req_mag)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(iv.iMaxWinding - regime.interval.i_max_winding)).toBeLessThanOrEqual(
              1e-9,
            );

            // 2. Full substep accounting cross-check
            const currentA = iv.feasible ? iv.sign * iv.hi : 0;
            expect(Math.abs(currentA - expectedRatio.current_A)).toBeLessThanOrEqual(1e-9);

            const acct = computeMotorStepAccounting(
              params,
              regime.u,
              currentA,
              expectedRatio.delta_theta_rad,
              dt,
            );

            expect(Math.abs(acct.motorTorqueNm - expectedRatio.tau_m_Nm)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.jointTorqueNm - expectedRatio.tau_j_Nm)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.shaftPowerW - expectedRatio.p0_W)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.efficiencyFactorF - expectedRatio.f_blend)).toBeLessThanOrEqual(
              1e-9,
            );
            expect(Math.abs(acct.motorMechWorkJ - expectedRatio.Wm_J)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.jointMechWorkJ - expectedRatio.Wj_J)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.gearLossJ - expectedRatio.Wgear_J)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.copperLossJ - expectedRatio.E_cu_J)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.busEnergyJ - expectedRatio.E_bus_J)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.dumpEnergyJ - expectedRatio.E_dump_J)).toBeLessThanOrEqual(1e-9);
            expect(Math.abs(acct.busPowerW - expectedRatio.P_bus_W)).toBeLessThanOrEqual(1e-9);

            // Terminal voltage: matches oracle when current flows; open-circuit (I === 0) reports 0 V on bus
            if (currentA !== 0) {
              expect(Math.abs(acct.terminalVoltageV - expectedRatio.v_term_V)).toBeLessThanOrEqual(
                1e-9,
              );
            } else {
              expect(acct.terminalVoltageV).toBe(0);
            }

            // Standalone helpers must agree with accounting
            const tauJHelper = computeMotorJointTorqueNm(params, currentA, regime.wm_rad_s);
            expect(Math.abs(tauJHelper - acct.jointTorqueNm)).toBeLessThanOrEqual(1e-12);
            const busPowerHelper = computeMotorBusPowerW(params, currentA, regime.wm_rad_s);
            expect(Math.abs(busPowerHelper - acct.busPowerW)).toBeLessThanOrEqual(1e-12);

            // Passivity & exact energy identity
            expect(acct.gearLossJ).toBeGreaterThanOrEqual(-1e-12);
            const lhs = acct.busEnergyJ - acct.dumpEnergyJ;
            const rhs = acct.jointMechWorkJ + acct.gearLossJ + acct.copperLossJ;
            expect(Math.abs(lhs - rhs)).toBeLessThanOrEqual(1e-12);
          }
        });
      }
    }
  });

  describe('Sec 6.2.3: Smooth gear blend Pblend = 1 W passivity & energy identity', () => {
    it('matches Python oracle gear_blend_sweep across all 5 ratios and preserves Wgear >= 0', () => {
      for (const ratio of GEAR_RATIOS) {
        const eta = GEAR_UNITS[ratio].efficiency;
        const sweep = oracle.sec6_2_electrical_model.gear_blend_sweep[String(ratio)]!;
        expect(sweep.length).toBeGreaterThan(0);

        for (const pt of sweep) {
          const f = computeGearEfficiencyFactor(pt.p0_W, eta, 1.0);
          expect(Math.abs(f - pt.f)).toBeLessThanOrEqual(1e-12);

          const gearLossRateW = pt.p0_W * (1 - f);
          expect(gearLossRateW).toBeGreaterThanOrEqual(-1e-12);
          expect(Math.abs(gearLossRateW - pt.gear_loss_rate_W)).toBeLessThanOrEqual(1e-12);
        }
      }
    });

    it('preserves Wgear >= -1e-12 and E_bus - E_dump === Wj + Wgear + E_cu across positive, zero, and negative powers', () => {
      const params = makeMotorParams('M400', 10);
      const testSpeedsRadS = [-50, -5, -1, -0.25, -0.05, 0, 0.05, 0.25, 1, 5, 50];
      const testCurrentsA = [-20, -1, -0.1, 0, 0.1, 1, 20];

      for (const wm of testSpeedsRadS) {
        const deltaTheta = (wm / params.ratio) * SIM_SUBSTEP_DT;
        for (const currentA of testCurrentsA) {
          const u = currentA === 0 ? 0 : currentA > 0 ? 1 : -1;
          const acct = computeMotorStepAccounting(params, u, currentA, deltaTheta, SIM_SUBSTEP_DT);

          expect(acct.gearLossJ).toBeGreaterThanOrEqual(-1e-12);
          const lhs = acct.busEnergyJ - acct.dumpEnergyJ;
          const rhs = acct.jointMechWorkJ + acct.gearLossJ + acct.copperLossJ;
          expect(Math.abs(lhs - rhs)).toBeLessThanOrEqual(1e-12);

          if (acct.shaftPowerW > 0) {
            expect(acct.efficiencyFactorF).toBeGreaterThanOrEqual(params.efficiency - 1e-15);
            expect(acct.efficiencyFactorF).toBeLessThanOrEqual(1 + 1e-15);
          } else if (acct.shaftPowerW < 0) {
            expect(acct.efficiencyFactorF).toBeGreaterThanOrEqual(1 - 1e-15);
            expect(acct.efficiencyFactorF).toBeLessThanOrEqual(1 / params.efficiency + 1e-15);
          } else {
            expect(acct.efficiencyFactorF).toBe(1);
          }
        }
      }
    });
  });

  describe('Sec 6.2.2: Shared battery budget allocation & global lambda', () => {
    function buildRover4xM400(u: number, wm = 0) {
      const motors = [0, 1, 2, 3].map((i) => makeMotorParams('M400', 10, `drive${i}`));
      const commandsU = [u, u, u, u];
      const speeds = [wm, wm, wm, wm];
      const intervals = motors.map((m, idx) =>
        computeFeasibleCurrentInterval(m, commandsU[idx]!, speeds[idx]!),
      );
      return { motors, commandsU, speeds, intervals };
    }

    it('allocates 4xM400 u=0.75 stall at 2 kW with lambda === 1 matching Python oracle', () => {
      const expected = oracle.sec6_2_2_battery_budget.rover_4xM400_u075_stall_2kW;
      const { motors, commandsU, speeds, intervals } = buildRover4xM400(0.75, 0);

      const res = allocateBatteryBudget(
        motors,
        commandsU,
        speeds,
        intervals,
        2000,
        180_000,
        SIM_SUBSTEP_DT,
        true,
      );

      expect(res.lambda).toBe(1);
      expect(res.bisectionUsed).toBe(false);
      expect(Math.abs(res.pCapW - expected.p_cap_W)).toBeLessThanOrEqual(1e-12);
      expect(Math.abs(res.pGuardW - expected.p_guard_W)).toBeLessThanOrEqual(1e-12);
      expect(Math.abs(res.pAllocW - expected.p_alloc_W)).toBeLessThanOrEqual(1e-12);
      expect(Math.abs(res.totalBusPowerW - expected.total_bus_power_W)).toBeLessThanOrEqual(1e-9);
      for (let i = 0; i < 4; i++) {
        expect(Math.abs(res.currentsA[i]! - expected.currents_A[i]!)).toBeLessThanOrEqual(1e-9);
        expect(Math.abs(res.busPowersW[i]! - expected.bus_powers_W[i]!)).toBeLessThanOrEqual(1e-9);
      }
    });

    it('allocates 4xM400 u=0.75 stall at 1 kW via 24-iter bisection (lambda ≈ 0.849888) matching Python oracle', () => {
      const expected = oracle.sec6_2_2_battery_budget.rover_4xM400_u075_stall_1kW;
      const { motors, commandsU, speeds, intervals } = buildRover4xM400(0.75, 0);

      const res = allocateBatteryBudget(
        motors,
        commandsU,
        speeds,
        intervals,
        1000,
        108_000,
        SIM_SUBSTEP_DT,
        true,
      );

      expect(res.bisectionUsed).toBe(true);
      expect(Math.abs(res.lambda - expected.lambda)).toBeLessThanOrEqual(1e-9);
      expect(Math.abs(res.lambda - (expected.lambda_analytical ?? expected.lambda))).toBeLessThan(
        1e-7,
      );
      expect(res.totalBusPowerW).toBeLessThanOrEqual(res.pAllocW);
      expect(Math.abs(res.pCapW - expected.p_cap_W)).toBeLessThanOrEqual(1e-12);
      expect(Math.abs(res.pGuardW - expected.p_guard_W)).toBeLessThanOrEqual(1e-12);
      expect(Math.abs(res.pAllocW - expected.p_alloc_W)).toBeLessThanOrEqual(1e-12);
      expect(Math.abs(res.totalBusPowerW - expected.total_bus_power_W)).toBeLessThanOrEqual(1e-9);
      for (let i = 0; i < 4; i++) {
        expect(Math.abs(res.currentsA[i]! - expected.currents_A[i]!)).toBeLessThanOrEqual(1e-9);
        expect(Math.abs(res.busPowersW[i]! - expected.bus_powers_W[i]!)).toBeLessThanOrEqual(1e-9);
      }
    });

    it('enforces strictly NO regen offset across mixed motoring + regenerating fleet', () => {
      const expected = oracle.sec6_2_2_battery_budget.mixed_motoring_and_regen_no_offset;
      expect(expected.no_regen_offset_verified).toBe(true);

      const motoringOnlyMotors = [
        makeMotorParams('M400', 10, 'mot0'),
        makeMotorParams('M400', 10, 'mot1'),
      ];
      const motoringOnlyCmds = [1.0, 1.0];
      const motoringOnlySpeeds = [200.0, 200.0];
      const motoringOnlyIntervals = motoringOnlyMotors.map((m, i) =>
        computeFeasibleCurrentInterval(m, motoringOnlyCmds[i]!, motoringOnlySpeeds[i]!),
      );

      const mixedMotors = [
        ...motoringOnlyMotors,
        makeMotorParams('M400', 10, 'reg0'),
        makeMotorParams('M400', 10, 'reg1'),
      ];
      const mixedCmds = [1.0, 1.0, -1.0, -1.0];
      const mixedSpeeds = [200.0, 200.0, 700.0, 700.0];
      const mixedIntervals = mixedMotors.map((m, i) =>
        computeFeasibleCurrentInterval(m, mixedCmds[i]!, mixedSpeeds[i]!),
      );

      const allocMotoring = allocateBatteryBudget(
        motoringOnlyMotors,
        motoringOnlyCmds,
        motoringOnlySpeeds,
        motoringOnlyIntervals,
        1000,
        108_000,
        SIM_SUBSTEP_DT,
        true,
      );
      const allocMixed = allocateBatteryBudget(
        mixedMotors,
        mixedCmds,
        mixedSpeeds,
        mixedIntervals,
        1000,
        108_000,
        SIM_SUBSTEP_DT,
        true,
      );

      // Strictly identical lambda, motoring currents, and total bus power (no regen offset!)
      expect(allocMixed.lambda).toBe(allocMotoring.lambda);
      expect(Math.abs(allocMixed.lambda - expected.mixed_1kW.lambda)).toBeLessThanOrEqual(1e-9);
      expect(allocMixed.currentsA[0]).toBe(allocMotoring.currentsA[0]);
      expect(allocMixed.currentsA[1]).toBe(allocMotoring.currentsA[1]);
      expect(allocMixed.totalBusPowerW).toBe(allocMotoring.totalBusPowerW);

      // Regenerating motors draw 0 W from bus and dump positive energy
      expect(allocMixed.busPowersW[2]).toBe(0);
      expect(allocMixed.busPowersW[3]).toBe(0);
      expect(allocMixed.currentsA[2]).toBeLessThan(0);
      expect(allocMixed.currentsA[3]).toBeLessThan(0);

      const regAcct0 = computeMotorStepAccounting(
        mixedMotors[2]!,
        mixedCmds[2]!,
        allocMixed.currentsA[2]!,
        (mixedSpeeds[2]! / 10) * SIM_SUBSTEP_DT,
        SIM_SUBSTEP_DT,
      );
      const regAcct1 = computeMotorStepAccounting(
        mixedMotors[3]!,
        mixedCmds[3]!,
        allocMixed.currentsA[3]!,
        (mixedSpeeds[3]! / 10) * SIM_SUBSTEP_DT,
        SIM_SUBSTEP_DT,
      );
      expect(regAcct0.busEnergyJ).toBe(0);
      expect(regAcct1.busEnergyJ).toBe(0);
      expect(
        Math.abs(
          regAcct0.dumpEnergyJ + regAcct1.dumpEnergyJ - expected.regen_dump_energy_per_substep_J,
        ),
      ).toBeLessThanOrEqual(1e-9);
    });
  });

  describe('Sec 6.2.2 & 6.2.5: B30 & B50 depletion trajectories', () => {
    function runDepletionTrajectory(batterySku: 'B30' | 'B50') {
      const bat = BATTERIES[batterySku];
      let ledger = createInitialBatteryLedger(true, bat.energyJ, bat.maxPowerW);
      const motors = [0, 1, 2, 3].map((i) => makeMotorParams('M400', 10, `drive${i}`));
      const commandsU = [1.0, 1.0, 1.0, 1.0];
      const speeds = [0, 0, 0, 0];
      const intervals = motors.map((m, i) =>
        computeFeasibleCurrentInterval(m, commandsU[i]!, speeds[i]!),
      );

      let tick = 0;
      let firstEnergyLimitedTick = -1;
      let depletionTick = -1;

      while (tick < 30_000) {
        const res = reserveComputerEnergyForOuterTick(ledger, SIM_OUTER_DT);
        if (!res.powerAvailable) {
          ledger = commitOuterTickBatteryLedger(ledger, {
            computerEnergyJ: res.computerEnergyReservedJ,
            motorBusEnergyJ: 0,
            copperLossJ: 0,
            gearLossJ: 0,
            dumpEnergyJ: 0,
            powerAvailableAfterReserve: false,
          });
          depletionTick = tick;
          break;
        }

        let motorEnergyRemaining = res.motorEnergyRemainingJ;
        let tickMotorBusJ = 0;
        let tickCopperJ = 0;
        let tickGearJ = 0;
        let tickDumpJ = 0;

        for (let sub = 0; sub < SIM_INTERNAL_SUBSTEPS; sub++) {
          const cap = computeSubstepPowerCap(
            ledger.maxDischargeW,
            motorEnergyRemaining,
            SIM_SUBSTEP_DT,
            true,
          );
          if (
            firstEnergyLimitedTick < 0 &&
            motorEnergyRemaining < (ledger.maxDischargeW - 2.0) * SIM_SUBSTEP_DT
          ) {
            firstEnergyLimitedTick = tick;
          }

          const alloc = allocateBatteryBudget(
            motors,
            commandsU,
            speeds,
            intervals,
            ledger.maxDischargeW,
            motorEnergyRemaining,
            SIM_SUBSTEP_DT,
            true,
          );
          expect(alloc.totalBusPowerW).toBeLessThanOrEqual(cap.pCapW + 1e-12);

          let subBusJ = 0;
          for (let i = 0; i < motors.length; i++) {
            const acct = computeMotorStepAccounting(
              motors[i]!,
              commandsU[i]!,
              alloc.currentsA[i]!,
              0,
              SIM_SUBSTEP_DT,
            );
            subBusJ += acct.busEnergyJ;
            tickCopperJ += acct.copperLossJ;
            tickGearJ += acct.gearLossJ;
            tickDumpJ += acct.dumpEnergyJ;
          }

          motorEnergyRemaining -= subBusJ;
          if (motorEnergyRemaining < 0 && motorEnergyRemaining >= SOLVER_BATTERY_ZERO_SNAP_J) {
            motorEnergyRemaining = 0;
          }
          expect(motorEnergyRemaining).toBeGreaterThanOrEqual(0);
          tickMotorBusJ += subBusJ;
        }

        ledger = commitOuterTickBatteryLedger(ledger, {
          computerEnergyJ: res.computerEnergyReservedJ,
          motorBusEnergyJ: tickMotorBusJ,
          copperLossJ: tickCopperJ,
          gearLossJ: tickGearJ,
          dumpEnergyJ: tickDumpJ,
          powerAvailableAfterReserve: true,
        });
        expect(ledger.remainingJ).toBeGreaterThanOrEqual(0);
        tick += 1;
      }

      return { ledger, firstEnergyLimitedTick, depletionTick };
    }

    it('matches Python oracle depletion trajectory for B30 (108 kJ, 1 kW) and never goes negative', () => {
      const expected = oracle.sec6_2_2_battery_budget.depletion_B30;
      const { ledger, firstEnergyLimitedTick, depletionTick } = runDepletionTrajectory('B30');

      expect(firstEnergyLimitedTick).toBe(expected.first_energy_limited_tick);
      expect(depletionTick).toBe(expected.depletion_tick);
      expect(Math.abs(depletionTick * SIM_OUTER_DT - expected.depletion_time_s)).toBeLessThan(
        1e-12,
      );
      expect(ledger.remainingJ).toBe(0);
      expect(ledger.powerAvailable).toBe(false);
      expect(computeBatterySoc(ledger)).toBe(0);
      expect(
        Math.abs(ledger.cumulativeComputerEnergyJ - expected.cumulative_computer_J),
      ).toBeLessThan(1e-6);
      expect(
        Math.abs(ledger.cumulativeMotorBusEnergyJ - expected.cumulative_motor_bus_J),
      ).toBeLessThan(1e-6);
      expect(
        Math.abs(ledger.cumulativeCopperLossJ - expected.cumulative_copper_loss_J),
      ).toBeLessThan(1e-6);
      expect(Math.abs(ledger.cumulativeEnergyJ - expected.total_accounted_J)).toBeLessThan(1e-6);
    });

    it('matches Python oracle depletion trajectory for B50 (180 kJ, 2 kW) and never goes negative', () => {
      const expected = oracle.sec6_2_2_battery_budget.depletion_B50;
      const { ledger, firstEnergyLimitedTick, depletionTick } = runDepletionTrajectory('B50');

      expect(firstEnergyLimitedTick).toBe(expected.first_energy_limited_tick);
      expect(depletionTick).toBe(expected.depletion_tick);
      expect(Math.abs(depletionTick * SIM_OUTER_DT - expected.depletion_time_s)).toBeLessThan(
        1e-12,
      );
      expect(ledger.remainingJ).toBe(0);
      expect(ledger.powerAvailable).toBe(false);
      expect(computeBatterySoc(ledger)).toBe(0);
      expect(
        Math.abs(ledger.cumulativeComputerEnergyJ - expected.cumulative_computer_J),
      ).toBeLessThan(1e-6);
      expect(
        Math.abs(ledger.cumulativeMotorBusEnergyJ - expected.cumulative_motor_bus_J),
      ).toBeLessThan(1e-6);
      expect(
        Math.abs(ledger.cumulativeCopperLossJ - expected.cumulative_copper_loss_J),
      ).toBeLessThan(1e-6);
      expect(Math.abs(ledger.cumulativeEnergyJ - expected.total_accounted_J)).toBeLessThan(1e-6);
    });
  });

  describe('Battery zero-snap, physical overrun & non-finite input guards', () => {
    it('snaps tiny negative residuals in [-1e-9 J, 0) to 0 and throws RangeError on overrun < -1e-9 J', () => {
      const ledger = createInitialBatteryLedger(true, 10.0, 1000);

      // Exact boundary: rem = -5e-10 J -> snaps to 0
      const snapped = commitOuterTickBatteryLedger(ledger, {
        computerEnergyJ: 1.0,
        motorBusEnergyJ: 9.0 + 5e-10,
        copperLossJ: 9.0,
        gearLossJ: 0,
        dumpEnergyJ: 0,
        powerAvailableAfterReserve: true,
      });
      expect(snapped.remainingJ).toBe(0);
      expect(snapped.powerAvailable).toBe(false);

      // Boundary at exact -1e-9 J (exact in IEEE-754: 1e-9 - 2e-9 === -1e-9) -> snaps to 0
      const tinyLedger = createInitialBatteryLedger(true, 1e-9, 1000);
      const snappedEdge = commitOuterTickBatteryLedger(tinyLedger, {
        computerEnergyJ: 0,
        motorBusEnergyJ: 2e-9,
        copperLossJ: 2e-9,
        gearLossJ: 0,
        dumpEnergyJ: 0,
        powerAvailableAfterReserve: true,
      });
      expect(snappedEdge.remainingJ).toBe(0);

      // Physical overrun: rem = -1.1e-9 J < -1e-9 J -> throws RangeError
      expect(() =>
        commitOuterTickBatteryLedger(ledger, {
          computerEnergyJ: 0,
          motorBusEnergyJ: 10.0 + 1.1e-9,
          copperLossJ: 10.0,
          gearLossJ: 0,
          dumpEnergyJ: 0,
          powerAvailableAfterReserve: true,
        }),
      ).toThrow(RangeError);

      // Large physical overrun -> throws RangeError
      expect(() =>
        commitOuterTickBatteryLedger(ledger, {
          computerEnergyJ: 5.0,
          motorBusEnergyJ: 6.0,
          copperLossJ: 6.0,
          gearLossJ: 0,
          dumpEnergyJ: 0,
          powerAvailableAfterReserve: true,
        }),
      ).toThrow(RangeError);
    });

    it('throws RangeError on non-finite inputs across motor-gear and battery-budget APIs', () => {
      const validParams = makeMotorParams('M400', 10);
      const ledger = createInitialBatteryLedger(true, 1000, 1000);

      // motor-gear non-finite inputs
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => computeFeasibleCurrentInterval(validParams, bad, 0)).toThrow(RangeError);
        expect(() => computeFeasibleCurrentInterval(validParams, 1, bad)).toThrow(RangeError);
        expect(() => computeGearEfficiencyFactor(bad, 0.9)).toThrow(RangeError);
        expect(() => computeGearEfficiencyFactor(10, bad)).toThrow(RangeError);
        expect(() => computeGearEfficiencyFactor(10, 0.9, bad)).toThrow(RangeError);
        expect(() => computeMotorBusPowerW(validParams, bad, 0)).toThrow(RangeError);
        expect(() => computeMotorBusPowerW(validParams, 1, bad)).toThrow(RangeError);
        expect(() => computeMotorJointTorqueNm(validParams, bad, 0)).toThrow(RangeError);
        expect(() => computeMotorJointTorqueNm(validParams, 1, bad)).toThrow(RangeError);
        expect(() =>
          computeMotorStepAccounting(validParams, bad, 1, 0, SIM_SUBSTEP_DT),
        ).toThrow(RangeError);
        expect(() =>
          computeMotorStepAccounting(validParams, 1, bad, 0, SIM_SUBSTEP_DT),
        ).toThrow(RangeError);
        expect(() =>
          computeMotorStepAccounting(validParams, 1, 1, bad, SIM_SUBSTEP_DT),
        ).toThrow(RangeError);
        expect(() => computeMotorStepAccounting(validParams, 1, 1, 0, bad)).toThrow(RangeError);

        // battery-budget non-finite inputs
        expect(() => reserveComputerEnergyForOuterTick(ledger, bad)).toThrow(RangeError);
        expect(() =>
          commitOuterTickBatteryLedger(ledger, {
            computerEnergyJ: bad,
            motorBusEnergyJ: 0,
            copperLossJ: 0,
            gearLossJ: 0,
            dumpEnergyJ: 0,
            powerAvailableAfterReserve: true,
          }),
        ).toThrow(RangeError);
        expect(() =>
          commitOuterTickBatteryLedger(ledger, {
            computerEnergyJ: 0,
            motorBusEnergyJ: bad,
            copperLossJ: 0,
            gearLossJ: 0,
            dumpEnergyJ: 0,
            powerAvailableAfterReserve: true,
          }),
        ).toThrow(RangeError);
      }

      // Invalid parameter bounds
      expect(() => reserveComputerEnergyForOuterTick(ledger, -0.01)).toThrow(RangeError);
      expect(() =>
        allocateBatteryBudget(
          [validParams],
          [1.0, 1.0],
          [0],
          [computeFeasibleCurrentInterval(validParams, 1, 0)],
          1000,
          1000,
          SIM_SUBSTEP_DT,
          true,
        ),
      ).toThrow(RangeError);
    });
  });
});
