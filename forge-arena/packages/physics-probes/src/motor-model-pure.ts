/**
 * FORGE ARENA Spec Section 6.2.1 - 6.2.3
 * Pure deterministic f64 electrical drive model, battery bus allocation,
 * smooth gear-efficiency blending, and energy accounting.
 */

export type MotorSku = 'M200' | 'M400';
export type GearRatio = 1 | 3 | 5 | 10 | 20;

export const NOMINAL_BUS_VOLTAGE_V = 24.0;
export const VOLTAGE_RESERVE_MARGIN_V = 0.002;
export const POWER_RESERVE_MARGIN_W = 0.02;
export const GEAR_BLEND_POWER_W = 1.0;
export const LAMBDA_BISECTION_ITERATIONS = 24;

export interface MotorCatalogEntry {
  readonly sku: MotorSku;
  readonly ratedPowerW: number;
  readonly maxTorqueNm: number;
  readonly resistanceOhm: number;
  readonly ktNmPerA: number;
  readonly keVsPerRad: number;
}

export const MOTOR_CATALOG: Readonly<Record<MotorSku, MotorCatalogEntry>> = {
  M200: {
    sku: 'M200',
    ratedPowerW: 200,
    maxTorqueNm: 0.8,
    resistanceOhm: 0.7,
    ktNmPerA: 0.0382,
    keVsPerRad: 0.0382,
  },
  M400: {
    sku: 'M400',
    ratedPowerW: 400,
    maxTorqueNm: 1.6,
    resistanceOhm: 0.35,
    ktNmPerA: 0.0382,
    keVsPerRad: 0.0382,
  },
};

export const GEAR_EFFICIENCY_TABLE: Readonly<Record<GearRatio, number>> = {
  1: 0.95,
  3: 0.92,
  5: 0.9,
  10: 0.87,
  20: 0.82,
};

export interface MotorDriveSpec {
  readonly id: string;
  readonly sku: MotorSku;
  readonly ratio: GearRatio;
  readonly ratedPowerW: number;
  readonly maxTorqueNm: number;
  readonly resistanceOhm: number;
  readonly ktNmPerA: number;
  readonly keVsPerRad: number;
  readonly gearEfficiency: number;
}

export function createMotorDriveSpec(
  id: string,
  sku: MotorSku,
  ratio: GearRatio,
): MotorDriveSpec {
  const cat = MOTOR_CATALOG[sku];
  const eta = GEAR_EFFICIENCY_TABLE[ratio];
  return {
    id,
    sku,
    ratio,
    ratedPowerW: cat.ratedPowerW,
    maxTorqueNm: cat.maxTorqueNm,
    resistanceOhm: cat.resistanceOhm,
    ktNmPerA: cat.ktNmPerA,
    keVsPerRad: cat.keVsPerRad,
    gearEfficiency: eta,
  };
}

export interface ElectricalLimitOptions {
  /**
   * When true (default, Spec 6.2.1), uses Vlim = 24 - 0.002 V and Plim = Prated - 0.02 W
   * as numerical reservation margins. Set false when verifying final acceptance limits (24 V / Prated).
   */
  readonly useReserveMargin?: boolean;
}

export interface LocalCurrentInterval {
  readonly isOpenCircuit: boolean;
  /** Sign of commanded drive: -1, 0, or +1 */
  readonly sign: -1 | 0 | 1;
  /** Lower bound of admissible current magnitude x >= 0 (can be > 0 during reverse overspeed) */
  readonly lo: number;
  /** Upper bound of admissible current magnitude x >= 0 */
  readonly hi: number;
  /** Requested current magnitude |u| * tau_max / Kt */
  readonly iReqMag: number;
}

export interface BatteryAllocationResult {
  readonly lambda: number;
  readonly pCapW: number;
  readonly pGuardW: number;
  readonly pAllocW: number;
  readonly totalBusPowerW: number;
  /** Signed current per motor in caller's motor array order */
  readonly currentsA: readonly number[];
  /** Non-negative bus power per motor in caller's motor array order */
  readonly busPowersW: readonly number[];
  /** Local current intervals in caller's motor array order */
  readonly intervals: readonly LocalCurrentInterval[];
}

export interface GearAndEnergyResult {
  readonly tauMotorNm: number;
  readonly tauJointNm: number;
  readonly p0W: number;
  readonly blendFactorF: number;
  readonly wMotorJ: number;
  readonly wJointJ: number;
  readonly wGearJ: number;
  readonly eCuJ: number;
  readonly eBusJ: number;
  readonly eDumpJ: number;
  /** (eBus - eDump) - (wJoint + wGear + eCu), should be ~0 within f64 rounding */
  readonly accountingResidualJ: number;
}

export interface MotorElectricalStepOutcome {
  readonly id: string;
  readonly interval: LocalCurrentInterval;
  readonly currentA: number;
  readonly terminalVoltageV: number;
  readonly shaftPowerW: number;
  readonly busPowerW: number;
  readonly gear: GearAndEnergyResult;
}

export interface DriveElectricalStepResult {
  readonly lambda: number;
  readonly pCapW: number;
  readonly pGuardW: number;
  readonly pAllocW: number;
  readonly totalBusPowerW: number;
  readonly totalEBusJ: number;
  readonly totalECuJ: number;
  readonly totalEDumpJ: number;
  readonly totalWGearJ: number;
  readonly totalWJointJ: number;
  readonly maxAccountingResidualJ: number;
  readonly motors: readonly MotorElectricalStepOutcome[];
}

export function normalizeZero(v: number): number {
  return v === 0 ? 0 : v;
}

export function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return normalizeZero(v);
}

function assertFinite(v: number, label: string): void {
  if (!Number.isFinite(v)) {
    throw new Error(`Non-finite value for ${label}: ${String(v)}`);
  }
}

/**
 * Spec 6.2.1: Compute local admissible current magnitude interval [lo, hi]
 * for a single motor at candidate average motor speed wm (rad/s) and command u in [-1, 1].
 */
export function computeLocalCurrentInterval(
  motor: MotorDriveSpec,
  uRaw: number,
  wm: number,
  options?: ElectricalLimitOptions,
): LocalCurrentInterval {
  assertFinite(uRaw, `command(${motor.id})`);
  assertFinite(wm, `wm(${motor.id})`);

  const u = clamp(uRaw, -1, 1);
  if (u === 0) {
    return {
      isOpenCircuit: true,
      sign: 0,
      lo: 0,
      hi: 0,
      iReqMag: 0,
    };
  }

  const useReserve = options?.useReserveMargin ?? true;
  const vLim = useReserve
    ? NOMINAL_BUS_VOLTAGE_V - VOLTAGE_RESERVE_MARGIN_V
    : NOMINAL_BUS_VOLTAGE_V;
  const pLim = useReserve
    ? motor.ratedPowerW - POWER_RESERVE_MARGIN_W
    : motor.ratedPowerW;

  const sign: -1 | 1 = u > 0 ? 1 : -1;
  const iMaxWinding = motor.maxTorqueNm / motor.ktNmPerA;
  const iReqMag = Math.abs(u) * iMaxWinding;
  const es = sign * motor.keVsPerRad * wm;

  // |R * sign * x + Ke * wm| <= vLim  <=>  (-vLim - es)/R <= x <= (vLim - es)/R
  const loVoltage = Math.max(0, (-vLim - es) / motor.resistanceOhm);
  const hiVoltage = (vLim - es) / motor.resistanceOhm;

  // |Kt * I * wm| <= pLim
  const absWm = Math.abs(wm);
  const hiPower =
    absWm > 0 ? pLim / (motor.ktNmPerA * absWm) : Number.POSITIVE_INFINITY;

  const hi = Math.min(iReqMag, iMaxWinding, hiPower, hiVoltage);
  const lo = loVoltage;

  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= 0 || lo > hi) {
    return {
      isOpenCircuit: true,
      sign,
      lo: 0,
      hi: 0,
      iReqMag: normalizeZero(iReqMag),
    };
  }

  return {
    isOpenCircuit: false,
    sign,
    lo: normalizeZero(lo),
    hi: normalizeZero(hi),
    iReqMag: normalizeZero(iReqMag),
  };
}

/**
 * Returns canonical ID-sorted index permutation so summation is invariant to input array order.
 */
function canonicalOrderIndices(motors: readonly MotorDriveSpec[]): number[] {
  const indices = motors.map((_, idx) => idx);
  indices.sort((a, b) => {
    const idA = motors[a]!.id;
    const idB = motors[b]!.id;
    if (idA < idB) return -1;
    if (idA > idB) return 1;
    return 0;
  });
  return indices;
}

/**
 * Spec 6.2.2: Exact 1D battery bus budget allocation via fixed 24-iteration bisection.
 * - Independent of motor array ordering (uses canonical ID order for summation).
 * - Regeneration on one motor never offsets consumption on another (per-motor max(0, ...)).
 */
export function allocateBatteryLambda(
  motors: readonly MotorDriveSpec[],
  commands: readonly number[],
  wm: readonly number[],
  pcapRaw: number,
  options?: ElectricalLimitOptions,
): BatteryAllocationResult {
  const n = motors.length;
  if (commands.length !== n || wm.length !== n) {
    throw new Error(
      `Mismatched lengths: motors=${n}, commands=${commands.length}, wm=${wm.length}`,
    );
  }
  assertFinite(pcapRaw, 'pcap');

  const pCapW = pcapRaw <= 0 ? 0 : normalizeZero(pcapRaw);
  const useReserve = options?.useReserveMargin ?? true;
  const pGuardW =
    !useReserve || pCapW === 0 ? 0 : Math.min(0.1, pCapW * 1e-4);
  const pAllocW = Math.max(0, pCapW - pGuardW);

  const intervals: LocalCurrentInterval[] = new Array(n);
  for (let i = 0; i < n; i++) {
    intervals[i] = computeLocalCurrentInterval(
      motors[i]!,
      commands[i]!,
      wm[i]!,
      options,
    );
  }

  const order = canonicalOrderIndices(motors);

  const evalCurrentAt = (idx: number, lam: number): number => {
    const iv = intervals[idx]!;
    if (lam <= 0 || iv.isOpenCircuit) {
      return 0;
    }
    const mag = lam * iv.hi;
    if (mag < iv.lo) {
      return 0;
    }
    return normalizeZero(iv.sign * mag);
  };

  const evalPowerAt = (idx: number, currentA: number): number => {
    if (currentA === 0) return 0;
    const m = motors[idx]!;
    const raw =
      m.resistanceOhm * currentA * currentA +
      m.keVsPerRad * wm[idx]! * currentA;
    return raw > 0 ? raw : 0;
  };

  const evalTotalBusPower = (lam: number): number => {
    let total = 0;
    for (let k = 0; k < order.length; k++) {
      const idx = order[k]!;
      const cur = evalCurrentAt(idx, lam);
      total += evalPowerAt(idx, cur);
    }
    return normalizeZero(total);
  };

  let lambda: number;
  if (evalTotalBusPower(1.0) <= pAllocW) {
    lambda = 1.0;
  } else if (pAllocW <= 0) {
    lambda = 0.0;
  } else {
    let loLam = 0.0;
    let hiLam = 1.0;
    for (let iter = 0; iter < LAMBDA_BISECTION_ITERATIONS; iter++) {
      const mid = 0.5 * (loLam + hiLam);
      if (evalTotalBusPower(mid) <= pAllocW) {
        loLam = mid;
      } else {
        hiLam = mid;
      }
    }
    lambda = normalizeZero(loLam);
  }

  const currentsA = new Array<number>(n);
  const busPowersW = new Array<number>(n);
  let totalBusPowerW = 0;
  for (let k = 0; k < order.length; k++) {
    const idx = order[k]!;
    const cur = evalCurrentAt(idx, lambda);
    const pwr = evalPowerAt(idx, cur);
    currentsA[idx] = cur;
    busPowersW[idx] = pwr;
    totalBusPowerW += pwr;
  }

  return {
    lambda,
    pCapW,
    pGuardW,
    pAllocW,
    totalBusPowerW: normalizeZero(totalBusPowerW),
    currentsA,
    busPowersW,
    intervals,
  };
}

/**
 * Spec 6.2.3: Smooth passive gear efficiency blend f(p0) and energy accounting.
 * Guarantees Wgear >= 0 for consistent (currentA, wJoint) and exact conservation:
 *   E_bus - E_dump = W_joint + W_gear + E_cu
 */
export function computeGearAndEnergy(
  motor: MotorDriveSpec,
  currentA: number,
  wJoint: number,
  delta: number,
): GearAndEnergyResult {
  assertFinite(currentA, `currentA(${motor.id})`);
  assertFinite(wJoint, `wJoint(${motor.id})`);
  assertFinite(delta, 'delta');
  if (delta <= 0) {
    throw new Error(`delta must be positive, got ${delta}`);
  }

  const tauMotorNm = normalizeZero(motor.ktNmPerA * currentA);
  const wm = motor.ratio * wJoint;
  const p0W = normalizeZero(tauMotorNm * wm);

  const a = clamp(p0W / GEAR_BLEND_POWER_W, 0, 1);
  const b = clamp(-p0W / GEAR_BLEND_POWER_W, 0, 1);
  const eta = motor.gearEfficiency;
  const blendFactorF = 1 - (1 - eta) * a + (1 / eta - 1) * b;

  const tauJointNm = normalizeZero(motor.ratio * tauMotorNm * blendFactorF);
  const dTheta = wJoint * delta;
  const wMotorJ = normalizeZero(tauMotorNm * motor.ratio * dTheta);
  const wJointJ = normalizeZero(tauJointNm * dTheta);
  const wGearJ = normalizeZero(wMotorJ - wJointJ);

  const eCuJ = normalizeZero(motor.resistanceOhm * currentA * currentA * delta);
  const netBusJ = wMotorJ + eCuJ;
  const eBusJ = netBusJ > 0 ? netBusJ : 0;
  const eDumpJ = netBusJ < 0 ? -netBusJ : 0;
  const accountingResidualJ = normalizeZero(
    eBusJ - eDumpJ - (wJointJ + wGearJ + eCuJ),
  );

  return {
    tauMotorNm,
    tauJointNm,
    p0W,
    blendFactorF,
    wMotorJ,
    wJointJ,
    wGearJ,
    eCuJ,
    eBusJ,
    eDumpJ,
    accountingResidualJ,
  };
}

/**
 * Combined 6.2.1 - 6.2.3 evaluation for a vector of motors at candidate average motor speeds wm.
 */
export function evaluateDriveElectricalStep(
  motors: readonly MotorDriveSpec[],
  commands: readonly number[],
  wm: readonly number[],
  pcap: number,
  delta: number,
  options?: ElectricalLimitOptions,
): DriveElectricalStepResult {
  const alloc = allocateBatteryLambda(motors, commands, wm, pcap, options);
  const order = canonicalOrderIndices(motors);
  const outcomes = new Array<MotorElectricalStepOutcome>(motors.length);

  let totalEBusJ = 0;
  let totalECuJ = 0;
  let totalEDumpJ = 0;
  let totalWGearJ = 0;
  let totalWJointJ = 0;
  let maxAccountingResidualJ = 0;

  for (let k = 0; k < order.length; k++) {
    const idx = order[k]!;
    const m = motors[idx]!;
    const cur = alloc.currentsA[idx]!;
    const wmVal = wm[idx]!;
    const wJoint = wmVal / m.ratio;
    const gear = computeGearAndEnergy(m, cur, wJoint, delta);
    const terminalVoltageV =
      cur === 0
        ? normalizeZero(m.keVsPerRad * wmVal)
        : normalizeZero(m.resistanceOhm * cur + m.keVsPerRad * wmVal);
    const shaftPowerW = normalizeZero(m.ktNmPerA * cur * wmVal);

    outcomes[idx] = {
      id: m.id,
      interval: alloc.intervals[idx]!,
      currentA: cur,
      terminalVoltageV,
      shaftPowerW,
      busPowerW: alloc.busPowersW[idx]!,
      gear,
    };

    totalEBusJ += gear.eBusJ;
    totalECuJ += gear.eCuJ;
    totalEDumpJ += gear.eDumpJ;
    totalWGearJ += gear.wGearJ;
    totalWJointJ += gear.wJointJ;
    const absRes = Math.abs(gear.accountingResidualJ);
    if (absRes > maxAccountingResidualJ) {
      maxAccountingResidualJ = absRes;
    }
  }

  return {
    lambda: alloc.lambda,
    pCapW: alloc.pCapW,
    pGuardW: alloc.pGuardW,
    pAllocW: alloc.pAllocW,
    totalBusPowerW: alloc.totalBusPowerW,
    totalEBusJ: normalizeZero(totalEBusJ),
    totalECuJ: normalizeZero(totalECuJ),
    totalEDumpJ: normalizeZero(totalEDumpJ),
    totalWGearJ: normalizeZero(totalWGearJ),
    totalWJointJ: normalizeZero(totalWJointJ),
    maxAccountingResidualJ: normalizeZero(maxAccountingResidualJ),
    motors: outcomes,
  };
}
