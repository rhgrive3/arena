/**
 * FORGE ARENA — @forge-arena/sim-core Shared Battery Budget, Global Lambda Allocation & Accounting
 * Compliant with Design Spec v1.3 Sections 6.2.2 and 6.2.5.
 * Pure deterministic math module with zero external runtime or side-effecting dependencies.
 */

import {
  BISECTION_ITERATIONS,
  COMPUTER_POWER_W,
  P_GUARD_MAX_W,
  P_GUARD_REL,
  SOLVER_BATTERY_ZERO_SNAP_J,
  type BatteryAllocationResult,
  type BatteryLedgerState,
  type FeasibleCurrentInterval,
  type MotorElectricalParams,
} from './types';

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/**
 * Create the initial battery ledger state at simulation start (Spec 6.2.2 & 6.2.5).
 */
export function createInitialBatteryLedger(
  hasBattery: boolean,
  capacityJ: number,
  maxDischargeW: number,
): BatteryLedgerState {
  const safeCapacityJ =
    Number.isFinite(capacityJ) && capacityJ > 0 ? normalizeZero(capacityJ) : 0;
  const safeMaxDischargeW =
    Number.isFinite(maxDischargeW) && maxDischargeW > 0
      ? normalizeZero(maxDischargeW)
      : 0;
  const remainingJ = hasBattery ? safeCapacityJ : 0;

  return {
    hasBattery,
    capacityJ: safeCapacityJ,
    maxDischargeW: safeMaxDischargeW,
    remainingJ,
    cumulativeEnergyJ: 0,
    cumulativeComputerEnergyJ: 0,
    cumulativeMotorBusEnergyJ: 0,
    cumulativeCopperLossJ: 0,
    cumulativeGearLossJ: 0,
    cumulativeDumpEnergyJ: 0,
    powerAvailable: hasBattery && safeCapacityJ > 0,
  };
}

/**
 * Reserve computer energy (2 W * outerDt) at the start of an outer physics tick (Spec 6.2.2 & 6.2.5).
 * If no battery is present or remaining energy is below the required computer energy, consumes only
 * the remaining energy (no negative balance) and signals power unavailability.
 */
export function reserveComputerEnergyForOuterTick(
  ledger: BatteryLedgerState,
  outerDt: number,
): {
  readonly powerAvailable: boolean;
  readonly computerEnergyReservedJ: number;
  readonly motorEnergyRemainingJ: number;
  readonly depletedRemainingJ: number;
} {
  if (!Number.isFinite(outerDt) || outerDt < 0) {
    throw new RangeError(
      `reserveComputerEnergyForOuterTick: outerDt must be finite and non-negative, got ${outerDt}`,
    );
  }

  const reqJ = normalizeZero(COMPUTER_POWER_W * outerDt);
  const availJ =
    Number.isFinite(ledger.remainingJ) && ledger.remainingJ > 0
      ? normalizeZero(ledger.remainingJ)
      : 0;

  if (!ledger.hasBattery || availJ < reqJ) {
    return {
      powerAvailable: false,
      computerEnergyReservedJ: availJ,
      motorEnergyRemainingJ: 0,
      depletedRemainingJ: 0,
    };
  }

  const remainingAfterReserveJ = normalizeZero(availJ - reqJ);
  return {
    powerAvailable: true,
    computerEnergyReservedJ: reqJ,
    motorEnergyRemainingJ: remainingAfterReserveJ,
    depletedRemainingJ: remainingAfterReserveJ,
  };
}

/**
 * Compute substep motor power cap Pcap, numerical guard margin Pguard, and allocation budget Palloc (Spec 6.2.2).
 */
export function computeSubstepPowerCap(
  maxDischargeW: number,
  motorEnergyRemainingJ: number,
  substepDt: number,
  hasBattery: boolean,
): {
  readonly pCapW: number;
  readonly pGuardW: number;
  readonly pAllocW: number;
} {
  if (
    !hasBattery ||
    !Number.isFinite(motorEnergyRemainingJ) ||
    motorEnergyRemainingJ <= 0 ||
    !Number.isFinite(maxDischargeW) ||
    maxDischargeW <= COMPUTER_POWER_W ||
    !Number.isFinite(substepDt) ||
    substepDt <= 0
  ) {
    return { pCapW: 0, pGuardW: 0, pAllocW: 0 };
  }

  const pCapW = normalizeZero(
    Math.max(
      0,
      Math.min(
        maxDischargeW - COMPUTER_POWER_W,
        motorEnergyRemainingJ / substepDt,
      ),
    ),
  );
  const pGuardW =
    pCapW === 0
      ? 0
      : normalizeZero(Math.min(P_GUARD_MAX_W, pCapW * P_GUARD_REL));
  const pAllocW = normalizeZero(Math.max(0, pCapW - pGuardW));

  return { pCapW, pGuardW, pAllocW };
}

/**
 * Allocate shared battery budget across all motors via a single global scale factor lambda in [0, 1] (Spec 6.2.2).
 * Uses exact local maxima when total bus power fits within Palloc, otherwise runs exactly
 * BISECTION_ITERATIONS (24) deterministic bisection steps maintaining feasible lower bound lo.
 * Strictly prohibits per-motor regen offset across motors and ID-order dropping.
 */
export function allocateBatteryBudget(
  motors: readonly MotorElectricalParams[],
  commandsU: readonly number[],
  motorAvgSpeedsRadS: readonly number[],
  intervals: readonly FeasibleCurrentInterval[],
  maxDischargeW: number,
  motorEnergyRemainingJ: number,
  substepDt: number,
  hasBattery: boolean,
): BatteryAllocationResult {
  const n = motors.length;
  if (
    commandsU.length !== n ||
    motorAvgSpeedsRadS.length !== n ||
    intervals.length !== n
  ) {
    throw new RangeError(
      `allocateBatteryBudget: mismatched input lengths (motors=${n}, commandsU=${commandsU.length}, motorAvgSpeedsRadS=${motorAvgSpeedsRadS.length}, intervals=${intervals.length})`,
    );
  }

  const { pCapW, pGuardW, pAllocW } = computeSubstepPowerCap(
    maxDischargeW,
    motorEnergyRemainingJ,
    substepDt,
    hasBattery,
  );

  if (pAllocW <= 0 || pCapW <= 0) {
    return {
      lambda: 0,
      pCapW,
      pGuardW,
      pAllocW,
      totalBusPowerW: 0,
      currentsA: new Array<number>(n).fill(0),
      busPowersW: new Array<number>(n).fill(0),
      intervals,
      bisectionUsed: false,
    };
  }

  const evalLambdaFull = (
    lam: number,
  ): {
    readonly currentsA: number[];
    readonly busPowersW: number[];
    readonly totalBusPowerW: number;
  } => {
    const currentsA = new Array<number>(n);
    const busPowersW = new Array<number>(n);
    let totalBusPowerW = 0;

    for (let i = 0; i < n; i += 1) {
      const motor = motors[i]!;
      const iv = intervals[i]!;
      const wm = motorAvgSpeedsRadS[i]!;

      if (
        lam === 0 ||
        !iv.feasible ||
        iv.sign === 0 ||
        lam * iv.hi < iv.lo
      ) {
        currentsA[i] = 0;
        busPowersW[i] = 0;
      } else {
        const currentA = normalizeZero(iv.sign * lam * iv.hi);
        const rawPowerW =
          motor.resistanceOhm * currentA * currentA +
          motor.keVsPerRad * wm * currentA;
        const busPowerW = rawPowerW > 0 ? rawPowerW : 0;
        currentsA[i] = currentA;
        busPowersW[i] = busPowerW;
        totalBusPowerW += busPowerW;
      }
    }

    return {
      currentsA,
      busPowersW,
      totalBusPowerW: normalizeZero(totalBusPowerW),
    };
  };

  const evalLambdaTotalPower = (lam: number): number => {
    let totalBusPowerW = 0;

    for (let i = 0; i < n; i += 1) {
      const motor = motors[i]!;
      const iv = intervals[i]!;
      const wm = motorAvgSpeedsRadS[i]!;

      if (
        lam === 0 ||
        !iv.feasible ||
        iv.sign === 0 ||
        lam * iv.hi < iv.lo
      ) {
        continue;
      }

      const currentA = normalizeZero(iv.sign * lam * iv.hi);
      const rawPowerW =
        motor.resistanceOhm * currentA * currentA +
        motor.keVsPerRad * wm * currentA;
      if (rawPowerW > 0) {
        totalBusPowerW += rawPowerW;
      }
    }

    return normalizeZero(totalBusPowerW);
  };

  const atOne = evalLambdaFull(1);
  if (atOne.totalBusPowerW <= pAllocW) {
    return {
      lambda: 1,
      pCapW,
      pGuardW,
      pAllocW,
      totalBusPowerW: atOne.totalBusPowerW,
      currentsA: atOne.currentsA,
      busPowersW: atOne.busPowersW,
      intervals,
      bisectionUsed: false,
    };
  }

  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < BISECTION_ITERATIONS; iter += 1) {
    const mid = 0.5 * (lo + hi);
    if (evalLambdaTotalPower(mid) <= pAllocW) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const finalEval = evalLambdaFull(lo);
  return {
    lambda: normalizeZero(lo),
    pCapW,
    pGuardW,
    pAllocW,
    totalBusPowerW: finalEval.totalBusPowerW,
    currentsA: finalEval.currentsA,
    busPowersW: finalEval.busPowersW,
    intervals,
    bisectionUsed: true,
  };
}

/**
 * Commit outer-tick energy deductions and loss accounting once per accepted outer tick (Spec 6.2.5).
 * Snaps tiny floating-point rounding residuals in [SOLVER_BATTERY_ZERO_SNAP_J, 0) to 0,
 * and throws RangeError on any physical overrun below SOLVER_BATTERY_ZERO_SNAP_J.
 */
export function commitOuterTickBatteryLedger(
  ledger: BatteryLedgerState,
  params: {
    readonly computerEnergyJ: number;
    readonly motorBusEnergyJ: number;
    readonly copperLossJ: number;
    readonly gearLossJ: number;
    readonly dumpEnergyJ: number;
    readonly powerAvailableAfterReserve: boolean;
  },
): BatteryLedgerState {
  const {
    computerEnergyJ,
    motorBusEnergyJ,
    copperLossJ,
    gearLossJ,
    dumpEnergyJ,
    powerAvailableAfterReserve,
  } = params;

  if (
    !Number.isFinite(computerEnergyJ) ||
    !Number.isFinite(motorBusEnergyJ) ||
    !Number.isFinite(copperLossJ) ||
    !Number.isFinite(gearLossJ) ||
    !Number.isFinite(dumpEnergyJ)
  ) {
    throw new RangeError(
      'commitOuterTickBatteryLedger: energy accounting parameters must be finite',
    );
  }

  const totalSpent = computerEnergyJ + motorBusEnergyJ;
  const rawRem = ledger.remainingJ - totalSpent;

  if (rawRem < SOLVER_BATTERY_ZERO_SNAP_J) {
    throw new RangeError(
      `commitOuterTickBatteryLedger: physical battery overrun (remainingJ=${ledger.remainingJ}, totalSpent=${totalSpent}, rawRem=${rawRem})`,
    );
  }

  const remainingJ = rawRem < 0 ? 0 : normalizeZero(rawRem);

  return {
    hasBattery: ledger.hasBattery,
    capacityJ: normalizeZero(ledger.capacityJ),
    maxDischargeW: normalizeZero(ledger.maxDischargeW),
    remainingJ,
    cumulativeEnergyJ: normalizeZero(ledger.cumulativeEnergyJ + totalSpent),
    cumulativeComputerEnergyJ: normalizeZero(
      ledger.cumulativeComputerEnergyJ + computerEnergyJ,
    ),
    cumulativeMotorBusEnergyJ: normalizeZero(
      ledger.cumulativeMotorBusEnergyJ + motorBusEnergyJ,
    ),
    cumulativeCopperLossJ: normalizeZero(
      ledger.cumulativeCopperLossJ + copperLossJ,
    ),
    cumulativeGearLossJ: normalizeZero(ledger.cumulativeGearLossJ + gearLossJ),
    cumulativeDumpEnergyJ: normalizeZero(
      ledger.cumulativeDumpEnergyJ + dumpEnergyJ,
    ),
    powerAvailable:
      ledger.hasBattery && powerAvailableAfterReserve && remainingJ > 0,
  };
}

/**
 * Compute battery state-of-charge clamped to [0, 1].
 */
export function computeBatterySoc(ledger: BatteryLedgerState): number {
  if (!ledger.hasBattery || ledger.capacityJ <= 0) {
    return 0;
  }
  const soc = Math.max(0, Math.min(1, ledger.remainingJ / ledger.capacityJ));
  return normalizeZero(soc);
}
