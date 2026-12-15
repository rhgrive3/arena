/**
 * Deterministic sensor quantization routines per Design Spec v1.3 Sections 3.2 & 7.
 *
 * - Finite check MUST happen before quantization/clamping (non-finite throws RangeError -> SIM_NUMERICAL_FAILURE).
 * - Continuous angles (`jointPosition` on continuous hinge, `headingError`):
 *     wrap to `[-π, π)` (canonicalizing ±π to -π) -> round to 0.001 rad half-away-from-zero
 *     -> clamp integer mrad to `[-3141, 3141]` (never emits ±3.142).
 * - Position: 0.001 m (exact decimal half-away-from-zero, saturated to ±10^6 m).
 * - Velocity: 0.01 SI (exact decimal half-away-from-zero, saturated to ±10^6 SI).
 * - Attitude components / SOC: 0.001 (exact decimal half-away-from-zero, saturated to ±10^6).
 * - Motor current: 0.01 A (exact decimal half-away-from-zero, saturated to ±10^6 A).
 * - Contact / headingValid: 0 or 1.
 */

import { normalizeZero } from '@forge-arena/math';
import type { SensorKind } from './types';

export type QuantizableSensorKind = SensorKind;

export interface SensorQuantizeOptions {
  /**
   * For `jointPosition`: true when the referenced joint is a continuous hinge (`limit === null`).
   */
  readonly isContinuousJoint?: boolean;
}

export const ANGLE_MRAD_MIN = -3141;
export const ANGLE_MRAD_MAX = 3141;

/** Real-value saturation bound matching Controller VM ±10^6 range (Spec Section 7). */
export const SENSOR_SATURATION_ABS = 1_000_000;

const TWO_PI = 2 * Math.PI;
const VM_FIXED_SCALE = 1_000_000n;

/**
 * Verify a raw sensor reading is a finite IEEE 754 number before any rounding/clamping.
 * Returns the number with `-0` normalized to `+0`.
 */
export function assertFiniteSensorValue(value: number, label = 'sensor value'): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`Non-finite ${label}: ${String(value)}`);
  }
  return normalizeZero(value);
}

/**
 * Deterministic half-away-from-zero rounding to the nearest integer.
 * Avoids `abs + 0.5` precision loss on `0.49999999999999994` by comparing `abs - floor >= 0.5`.
 * Normalizes `-0` to `+0`.
 */
export function roundHalfAwayFromZero(value: number): number {
  const finite = assertFiniteSensorValue(value, 'round input');
  if (finite === 0) {
    return 0;
  }
  const abs = Math.abs(finite);
  const floor = Math.floor(abs);
  const frac = abs - floor;
  const absRounded = frac >= 0.5 ? floor + 1 : floor;
  if (absRounded === 0) {
    return 0;
  }
  return finite < 0 ? -absRounded : absRounded;
}

/**
 * Parse a positive finite number's shortest decimal representation into exact
 * integer mantissa and base-10 exponent: `absValue === mantissa * 10^exp`.
 */
function parsePositiveDecimalToBigInt(absValue: number): { mantissa: bigint; exp: number } {
  const str = String(absValue);
  const eIdx = str.indexOf('e');
  const coefStr = eIdx === -1 ? str : str.slice(0, eIdx);
  const expPart = eIdx === -1 ? 0 : Number.parseInt(str.slice(eIdx + 1), 10);

  const dotIdx = coefStr.indexOf('.');
  if (dotIdx === -1) {
    return { mantissa: BigInt(coefStr), exp: expPart };
  }
  const fracDigits = coefStr.length - dotIdx - 1;
  const digits = coefStr.slice(0, dotIdx) + coefStr.slice(dotIdx + 1);
  return { mantissa: BigInt(digits), exp: expPart - fracDigits };
}

/**
 * Scale a finite sensor reading by `10^scaleExp` using exact decimal-to-BigInt arithmetic
 * with half-away-from-zero rounding and pre-saturation at `±SENSOR_SATURATION_ABS` (±10^6).
 *
 * Eliminates both float64 multiplication drift (e.g. `0.145 * 100 = 14.499999999999998`)
 * and float64 overflow on extreme finite inputs (e.g. `1e306 * 1000 -> Infinity`).
 */
function quantizeDecimalScaled(value: number, scaleExp: 2 | 3, label: string): number {
  const finite = assertFiniteSensorValue(value, label);
  if (finite === 0) {
    return 0;
  }

  const maxScaled = scaleExp === 3 ? SENSOR_SATURATION_ABS * 1000 : SENSOR_SATURATION_ABS * 100;
  if (finite >= SENSOR_SATURATION_ABS) {
    return maxScaled;
  }
  if (finite <= -SENSOR_SATURATION_ABS) {
    return -maxScaled;
  }

  const abs = Math.abs(finite);
  // Fast-path for tiny magnitudes well below half an LSB (0.5 * 10^-3 = 5e-4)
  if (abs < 1e-9) {
    return 0;
  }

  const { mantissa, exp } = parsePositiveDecimalToBigInt(abs);
  const targetExp = exp + scaleExp;

  let rounded: bigint;
  if (targetExp >= 0) {
    rounded = mantissa * (10n ** BigInt(targetExp));
  } else {
    const denom = 10n ** BigInt(-targetExp);
    const q = mantissa / denom;
    const r = mantissa % denom;
    rounded = r * 2n >= denom ? q + 1n : q;
  }

  const maxScaledBig = BigInt(maxScaled);
  if (rounded > maxScaledBig) {
    rounded = maxScaledBig;
  }
  if (rounded === 0n) {
    return 0;
  }

  const mag = Number(rounded);
  return finite < 0 ? -mag : mag;
}

/**
 * Wrap an angle in radians into `[-π, π)`, canonicalizing both `+π` and `-π` to `-π`.
 */
export function wrapAngleNegPiToPi(rad: number): number {
  const finite = assertFiniteSensorValue(rad, 'angle');
  if (finite === Math.PI || finite === -Math.PI) {
    return -Math.PI;
  }
  let wrapped = (((finite + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI - Math.PI;
  if (wrapped >= Math.PI) {
    wrapped = -Math.PI;
  }
  return normalizeZero(wrapped);
}

/**
 * Quantize a continuous angle (rad) to integer milliradians in `[-3141, 3141]`.
 * Wraps to `[-π, π)` first (with ±π -> -π), rounds half-away-from-zero to 0.001 rad,
 * then clamps to `[-3141, 3141]` so ±3.142 is never produced.
 */
export function quantizeAngleMrad(rad: number): number {
  const wrapped = wrapAngleNegPiToPi(rad);
  const mrad = quantizeDecimalScaled(wrapped, 3, 'angle');
  if (mrad < ANGLE_MRAD_MIN) {
    return ANGLE_MRAD_MIN;
  }
  if (mrad > ANGLE_MRAD_MAX) {
    return ANGLE_MRAD_MAX;
  }
  return normalizeZero(mrad);
}

/**
 * Quantize a continuous angle (rad) to 0.001 rad in `[-3.141, 3.141]`.
 */
export function quantizeAngleRad(rad: number): number {
  return normalizeZero(quantizeAngleMrad(rad) / 1000);
}

/** Quantize position (m) or bounded joint coordinate to integer 0.001 units. */
export function quantizePositionMilli(meters: number): number {
  return quantizeDecimalScaled(meters, 3, 'position');
}

/** Quantize position (m) to 0.001 m resolution. */
export function quantizePositionM(meters: number): number {
  return normalizeZero(quantizePositionMilli(meters) / 1000);
}

/** Quantize velocity (m/s or rad/s) to integer 0.01 SI units. */
export function quantizeVelocityCenti(velSi: number): number {
  return quantizeDecimalScaled(velSi, 2, 'velocity');
}

/** Quantize velocity (m/s or rad/s) to 0.01 SI resolution. */
export function quantizeVelocitySi(velSi: number): number {
  return normalizeZero(quantizeVelocityCenti(velSi) / 100);
}

/** Quantize attitude component or battery SOC to integer 0.001 units. */
export function quantizeAttitudeOrSocMilli(val: number): number {
  return quantizeDecimalScaled(val, 3, 'attitude/soc');
}

/** Quantize attitude component or battery SOC to 0.001 resolution. */
export function quantizeAttitudeOrSoc(val: number): number {
  return normalizeZero(quantizeAttitudeOrSocMilli(val) / 1000);
}

/** Quantize motor current (A) to integer 0.01 A units. */
export function quantizeCurrentCentiA(amps: number): number {
  return quantizeDecimalScaled(amps, 2, 'motorCurrent');
}

/** Quantize motor current (A) to 0.01 A resolution. */
export function quantizeCurrentA(amps: number): number {
  return normalizeZero(quantizeCurrentCentiA(amps) / 100);
}

/** Quantize contact / headingValid flag to `0` or `1` (rejecting non-finite numbers). */
export function quantizeFlag(val: number | boolean): 0 | 1 {
  if (typeof val === 'boolean') {
    return val ? 1 : 0;
  }
  const finite = assertFiniteSensorValue(val, 'flag');
  return finite !== 0 ? 1 : 0;
}

/**
 * Quantize a raw sensor value according to its sensor kind (Spec Section 3.2).
 */
export function quantizeSensorReading(
  kind: SensorKind,
  value: number,
  options?: SensorQuantizeOptions,
): number {
  switch (kind) {
    case 'headingError':
      return quantizeAngleRad(value);
    case 'jointPosition':
      return options?.isContinuousJoint ? quantizeAngleRad(value) : quantizePositionM(value);
    case 'lateralError':
      return quantizePositionM(value);
    case 'jointVelocity':
    case 'bodyLinearVelocityX':
    case 'bodyLinearVelocityY':
    case 'bodyLinearVelocityZ':
    case 'bodyAngularVelocityX':
    case 'bodyAngularVelocityY':
    case 'bodyAngularVelocityZ':
      return quantizeVelocitySi(value);
    case 'bodyUpDot':
    case 'bodyUpX':
    case 'bodyUpY':
    case 'bodyUpZ':
    case 'bodyForwardX':
    case 'bodyForwardY':
    case 'bodyForwardZ':
    case 'batterySoc':
      return quantizeAttitudeOrSoc(value);
    case 'motorCurrent':
      return quantizeCurrentA(value);
    case 'contact':
    case 'contactNow':
    case 'headingValid':
      return quantizeFlag(value);
  }
}

/**
 * Quantize a raw sensor value directly into the Controller VM fixed-point integer (scale S = 1,000,000).
 * Avoids intermediate float division drift.
 */
export function quantizeSensorToFixedPoint(
  kind: SensorKind,
  value: number,
  options?: SensorQuantizeOptions,
): bigint {
  switch (kind) {
    case 'headingError':
      return BigInt(quantizeAngleMrad(value)) * 1_000n;
    case 'jointPosition':
      return options?.isContinuousJoint
        ? BigInt(quantizeAngleMrad(value)) * 1_000n
        : BigInt(quantizePositionMilli(value)) * 1_000n;
    case 'lateralError':
      return BigInt(quantizePositionMilli(value)) * 1_000n;
    case 'jointVelocity':
    case 'bodyLinearVelocityX':
    case 'bodyLinearVelocityY':
    case 'bodyLinearVelocityZ':
    case 'bodyAngularVelocityX':
    case 'bodyAngularVelocityY':
    case 'bodyAngularVelocityZ':
      return BigInt(quantizeVelocityCenti(value)) * 10_000n;
    case 'bodyUpDot':
    case 'bodyUpX':
    case 'bodyUpY':
    case 'bodyUpZ':
    case 'bodyForwardX':
    case 'bodyForwardY':
    case 'bodyForwardZ':
    case 'batterySoc':
      return BigInt(quantizeAttitudeOrSocMilli(value)) * 1_000n;
    case 'motorCurrent':
      return BigInt(quantizeCurrentCentiA(value)) * 10_000n;
    case 'contact':
    case 'contactNow':
    case 'headingValid':
      return BigInt(quantizeFlag(value)) * VM_FIXED_SCALE;
  }
}
