/**
 * FORGE ARENA — Motor & Gear Pure Electrical Model (Design Spec v1.3 Sections 6.2.1–6.2.3).
 *
 * Pure deterministic math module: zero Rapier, DOM, Three.js, Node built-ins,
 * wall-clock time, or Math.random dependencies.
 */

import {
  P_BLEND_W,
  P_LIM_RESERVE_W,
  V_LIM_RESERVE_V,
  V_NOMINAL_V,
  type FeasibleCurrentInterval,
  type MappedActuatorInfo,
  type MotorElectricalParams,
  type MotorStepAccounting,
} from './types';

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function assertFinite(value: number, name: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be finite, got ${value}`);
  }
}

function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be finite and > 0, got ${value}`);
  }
}

function assertNonNegativeFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be finite and >= 0, got ${value}`);
  }
}

function assertEfficiency(eta: number): void {
  if (!Number.isFinite(eta) || eta <= 0 || eta > 1) {
    throw new RangeError(`gear efficiency eta must be finite and in (0, 1], got ${eta}`);
  }
}

function assertMotorElectricalParams(params: MotorElectricalParams): void {
  assertPositiveFinite(params.ratio, 'params.ratio');
  assertEfficiency(params.efficiency);
  assertPositiveFinite(params.pRatedW, 'params.pRatedW');
  assertPositiveFinite(params.vNominalV, 'params.vNominalV');
  assertPositiveFinite(params.tauMaxNm, 'params.tauMaxNm');
  assertPositiveFinite(params.resistanceOhm, 'params.resistanceOhm');
  assertPositiveFinite(params.ktNmPerA, 'params.ktNmPerA');
  assertPositiveFinite(params.keVsPerRad, 'params.keVsPerRad');
}

/**
 * Builds validated pure electrical parameters from mapped actuator metadata.
 */
export function buildMotorElectricalParams(actuator: MappedActuatorInfo): MotorElectricalParams {
  const params: MotorElectricalParams = {
    actuatorId: actuator.actuatorId,
    sku: actuator.sku,
    ratio: actuator.ratio,
    efficiency: actuator.gearEfficiency,
    pRatedW: actuator.ratedPowerW,
    vNominalV: V_NOMINAL_V,
    tauMaxNm: actuator.maxTorqueNm,
    resistanceOhm: actuator.resistanceOhm,
    ktNmPerA: actuator.ktNmPerA,
    keVsPerRad: actuator.keVsPerRad,
  };
  assertMotorElectricalParams(params);
  return params;
}

/**
 * Spec 6.2.1: Computes the feasible winding current magnitude interval [lo, hi]
 * in the commanded direction (I = sign * x, x >= 0) given average motor speed wm.
 *
 * Intersects:
 * - Command & winding: 0 <= x <= min(|u| * tauMax / Kt, tauMax / Kt)
 * - Terminal voltage:  |R * (sign * x) + Ke * wm| <= vNominalV - vLimReserveV
 * - Shaft rated power: |Kt * (sign * x) * wm| <= pRatedW - pLimReserveW
 */
export function computeFeasibleCurrentInterval(
  params: MotorElectricalParams,
  commandU: number,
  motorAvgSpeedRadS: number,
  options?: { vLimReserveV?: number; pLimReserveW?: number },
): FeasibleCurrentInterval {
  assertMotorElectricalParams(params);
  assertFinite(commandU, 'commandU');
  assertFinite(motorAvgSpeedRadS, 'motorAvgSpeedRadS');

  const vLimReserveV = options?.vLimReserveV ?? V_LIM_RESERVE_V;
  const pLimReserveW = options?.pLimReserveW ?? P_LIM_RESERVE_W;
  assertNonNegativeFinite(vLimReserveV, 'options.vLimReserveV');
  assertNonNegativeFinite(pLimReserveW, 'options.pLimReserveW');

  const vLim = params.vNominalV - vLimReserveV;
  const pLim = params.pRatedW - pLimReserveW;
  assertNonNegativeFinite(vLim, 'vLim');
  assertNonNegativeFinite(pLim, 'pLim');

  const iMaxWinding = normalizeZero(params.tauMaxNm / params.ktNmPerA);

  if (commandU === 0) {
    return {
      feasible: false,
      sign: 0,
      lo: 0,
      hi: 0,
      iReqMag: 0,
      iMaxWinding,
    };
  }

  const sign: -1 | 1 = commandU > 0 ? 1 : -1;
  const uAbs = Math.min(1, Math.abs(commandU));
  const iReqMag = normalizeZero(uAbs * iMaxWinding);

  // Command & winding bounds: 0 <= x <= min(iReqMag, iMaxWinding)
  let lo = 0;
  let hi = Math.min(iReqMag, iMaxWinding);

  // Voltage bound: |R * x + sign * Ke * wm| <= vLim
  const signedBackEmfV = sign * params.keVsPerRad * motorAvgSpeedRadS;
  const vLo = (-vLim - signedBackEmfV) / params.resistanceOhm;
  const vHi = (vLim - signedBackEmfV) / params.resistanceOhm;
  lo = Math.max(lo, vLo);
  hi = Math.min(hi, vHi);

  // Shaft rated power bound: Kt * x * |wm| <= pLim
  const absWm = Math.abs(motorAvgSpeedRadS);
  if (absWm > 0) {
    const pHi = pLim / (params.ktNmPerA * absWm);
    hi = Math.min(hi, pHi);
  }

  if (hi < lo || hi <= 0) {
    return {
      feasible: false,
      sign,
      lo: 0,
      hi: 0,
      iReqMag,
      iMaxWinding,
    };
  }

  return {
    feasible: true,
    sign,
    lo: normalizeZero(lo),
    hi: normalizeZero(hi),
    iReqMag,
    iMaxWinding,
  };
}

/**
 * Spec 6.2.3: Smooth passivity-preserving gear efficiency blend factor f(p0).
 *
 * - p0 > 0 (motoring):  eta <= f <= 1
 * - p0 < 0 (backdrive): 1 <= f <= 1 / eta
 * - p0 === 0:           f === 1
 */
export function computeGearEfficiencyFactor(
  p0MotorMechW: number,
  eta: number,
  pBlendW: number = P_BLEND_W,
): number {
  assertFinite(p0MotorMechW, 'p0MotorMechW');
  assertEfficiency(eta);
  assertPositiveFinite(pBlendW, 'pBlendW');

  const a = Math.min(1, Math.max(0, p0MotorMechW / pBlendW));
  const b = Math.min(1, Math.max(0, -p0MotorMechW / pBlendW));
  const f = 1 - (1 - eta) * a + (1 / eta - 1) * b;
  return normalizeZero(f);
}

/**
 * Spec 6.2.2: Motor DC bus power draw (W), non-regenerative: max(0, R*I^2 + Ke*wm*I).
 */
export function computeMotorBusPowerW(
  params: MotorElectricalParams,
  currentA: number,
  motorAvgSpeedRadS: number,
): number {
  assertMotorElectricalParams(params);
  assertFinite(currentA, 'currentA');
  assertFinite(motorAvgSpeedRadS, 'motorAvgSpeedRadS');

  const rawPowerW =
    params.resistanceOhm * currentA * currentA +
    params.keVsPerRad * motorAvgSpeedRadS * currentA;
  return normalizeZero(Math.max(0, rawPowerW));
}

/**
 * Spec 6.2.3: Computes motor joint output torque tau_j = g * (Kt * I) * f(Kt * I * wm).
 */
export function computeMotorJointTorqueNm(
  params: MotorElectricalParams,
  currentA: number,
  motorAvgSpeedRadS: number,
  pBlendW: number = P_BLEND_W,
): number {
  assertMotorElectricalParams(params);
  assertFinite(currentA, 'currentA');
  assertFinite(motorAvgSpeedRadS, 'motorAvgSpeedRadS');
  assertPositiveFinite(pBlendW, 'pBlendW');

  const motorTorqueNm = params.ktNmPerA * currentA;
  const p0MotorMechW = motorTorqueNm * motorAvgSpeedRadS;
  const efficiencyFactorF = computeGearEfficiencyFactor(p0MotorMechW, params.efficiency, pBlendW);
  return normalizeZero(params.ratio * motorTorqueNm * efficiencyFactorF);
}

/**
 * Spec 6.2.3: Full substep work, torque, loss, and bus/dump energy accounting.
 */
export function computeMotorStepAccounting(
  params: MotorElectricalParams,
  commandU: number,
  currentA: number,
  deltaThetaRad: number,
  substepDt: number,
  pBlendW: number = P_BLEND_W,
): MotorStepAccounting {
  assertMotorElectricalParams(params);
  assertFinite(commandU, 'commandU');
  assertFinite(currentA, 'currentA');
  assertFinite(deltaThetaRad, 'deltaThetaRad');
  assertPositiveFinite(substepDt, 'substepDt');
  assertPositiveFinite(pBlendW, 'pBlendW');

  const jointAvgSpeedRadS = deltaThetaRad / substepDt;
  const motorAvgSpeedRadS = params.ratio * jointAvgSpeedRadS;

  const motorTorqueNm = params.ktNmPerA * currentA;
  const shaftPowerW = motorTorqueNm * motorAvgSpeedRadS;
  const efficiencyFactorF = computeGearEfficiencyFactor(shaftPowerW, params.efficiency, pBlendW);
  const jointTorqueNm = params.ratio * motorTorqueNm * efficiencyFactorF;

  const motorMechWorkJ = params.ktNmPerA * currentA * params.ratio * deltaThetaRad;
  const jointMechWorkJ = jointTorqueNm * deltaThetaRad;
  const gearLossJ = motorMechWorkJ - jointMechWorkJ;

  const copperLossJ = params.resistanceOhm * currentA * currentA * substepDt;
  const netElectricalJ = motorMechWorkJ + copperLossJ;
  const busEnergyJ = Math.max(0, netElectricalJ);
  const dumpEnergyJ = Math.max(0, -netElectricalJ);

  const terminalVoltageV =
    currentA === 0
      ? 0
      : params.resistanceOhm * currentA + params.keVsPerRad * motorAvgSpeedRadS;
  const busPowerW = computeMotorBusPowerW(params, currentA, motorAvgSpeedRadS);

  return {
    actuatorId: params.actuatorId,
    commandU: normalizeZero(commandU),
    currentA: normalizeZero(currentA),
    motorAvgSpeedRadS: normalizeZero(motorAvgSpeedRadS),
    jointAvgSpeedRadS: normalizeZero(jointAvgSpeedRadS),
    deltaThetaRad: normalizeZero(deltaThetaRad),
    motorTorqueNm: normalizeZero(motorTorqueNm),
    jointTorqueNm: normalizeZero(jointTorqueNm),
    efficiencyFactorF: normalizeZero(efficiencyFactorF),
    terminalVoltageV: normalizeZero(terminalVoltageV),
    shaftPowerW: normalizeZero(shaftPowerW),
    motorMechWorkJ: normalizeZero(motorMechWorkJ),
    jointMechWorkJ: normalizeZero(jointMechWorkJ),
    gearLossJ: normalizeZero(gearLossJ),
    copperLossJ: normalizeZero(copperLossJ),
    busEnergyJ: normalizeZero(busEnergyJ),
    dumpEnergyJ: normalizeZero(dumpEnergyJ),
    busPowerW,
  };
}
