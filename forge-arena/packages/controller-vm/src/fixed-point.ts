/**
 * BigInt Fixed-Point Arithmetic for FORGE ARENA Controller VM (Spec Section 7).
 *
 * Scale S = 1,000,000 (10^6), internal integer range [-10^12, +10^12] (real [-10^6, +10^6]).
 * All intermediate operations use arbitrary-precision BigInt (handling 10^24+ intermediates
 * without overflow), half-away-from-zero rounding, and post-operation saturation.
 *
 * Pure deterministic TypeScript: zero floating-point drift, zero platform APIs.
 */

import { VM_SCALE, VM_MIN, VM_MAX, roundDiv, saturateFixed, parseDecimalToFixed, type FixedResult } from '@forge-arena/protocol';
export { VM_SCALE, VM_MIN, VM_MAX, MAX_DECIMAL_TOKEN_LENGTH, MAX_DECIMAL_EXPONENT_ABS, roundDiv, saturateFixed, parseDecimalToFixed, type FixedResult } from '@forge-arena/protocol';

export interface FixedDivResult extends FixedResult { readonly divZero: boolean }
export interface FixedModResult extends FixedResult { readonly modDomain: boolean }
export interface FixedSqrtResult extends FixedResult { readonly sqrtDomain: boolean }

/**
 * Quantizes a finite JavaScript number into fixed-point BigInt using exact decimal
 * rounding (half-away-from-zero) and saturation.
 * Throws RangeError if input is NaN or +/-Infinity (never masks non-finite values).
 */
export function quantizeFiniteNumberToFixed(v: number): FixedResult {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new RangeError(`Non-finite numeric value: ${String(v)}`);
  }
  if (v === 0) {
    // Normalizes -0 to 0n
    return { value: 0n, saturated: false };
  }
  // Fast range guards before string formatting so extreme finite floats (e.g. 1e200, 1e-200)
  // do not fail the JSON token |exp| <= 100 check.
  if (v > 1e7) {
    return { value: VM_MAX, saturated: true };
  }
  if (v < -1e7) {
    return { value: VM_MIN, saturated: true };
  }
  if (v > -1e-9 && v < 1e-9) {
    return { value: 0n, saturated: false };
  }
  return parseDecimalToFixed(v.toString());
}

/**
 * Fixed-point addition with saturation.
 */
export function fixedAdd(a: bigint, b: bigint): FixedResult {
  return saturateFixed(a + b);
}

/**
 * Fixed-point subtraction with saturation.
 */
export function fixedSub(a: bigint, b: bigint): FixedResult {
  return saturateFixed(a - b);
}

/**
 * Fixed-point multiplication: saturateFixed(roundDiv(a * b, VM_SCALE)).
 */
export function fixedMul(a: bigint, b: bigint): FixedResult {
  return saturateFixed(roundDiv(a * b, VM_SCALE));
}

/**
 * Fixed-point division:
 * - b === 0n -> { value: 0n, divZero: true, saturated: false }
 * - otherwise -> saturateFixed(roundDiv(a * VM_SCALE, b))
 */
export function fixedDiv(a: bigint, b: bigint): FixedDivResult {
  if (b === 0n) {
    return { value: 0n, divZero: true, saturated: false };
  }
  const res = saturateFixed(roundDiv(a * VM_SCALE, b));
  return { value: res.value, divZero: false, saturated: res.saturated };
}

/**
 * Euclidean modulo for positive divisors:
 * - b <= 0n -> { value: 0n, modDomain: true, saturated: false }
 * - otherwise -> ((a % b) + b) % b in [0, b)
 */
export function fixedMod(a: bigint, b: bigint): FixedModResult {
  if (b <= 0n) {
    return { value: 0n, modDomain: true, saturated: false };
  }
  const r = ((a % b) + b) % b;
  const res = saturateFixed(r);
  return { value: res.value, modDomain: false, saturated: res.saturated };
}

/**
 * Exact BigInt integer square root floor(sqrt(n)) via Newton's method.
 * Precondition: n >= 0n.
 */
export function isqrtFloor(n: bigint): bigint {
  if (n < 0n) {
    throw new RangeError('isqrtFloor: negative input');
  }
  if (n < 2n) {
    return n;
  }
  const bitLen = n.toString(2).length;
  let r = 1n << BigInt((bitLen + 1) >> 1);
  while (true) {
    const next = (r + n / r) >> 1n;
    if (next >= r) {
      return r;
    }
    r = next;
  }
}

/**
 * Fixed-point square root:
 * - a < 0n -> { value: 0n, sqrtDomain: true, saturated: false }
 * - a >= 0n -> exact nearest integer to sqrt(a * VM_SCALE), breaking ties upward:
 *   r = floor(sqrt(N)), return (4*r*r + 4*r + 1 <= 4*N) ? r + 1n : r
 */
export function fixedSqrt(a: bigint): FixedSqrtResult {
  if (a < 0n) {
    return { value: 0n, sqrtDomain: true, saturated: false };
  }
  if (a === 0n) {
    return { value: 0n, sqrtDomain: false, saturated: false };
  }
  const n = a * VM_SCALE;
  const r = isqrtFloor(n);
  const rounded = 4n * r * r + 4n * r + 1n <= 4n * n ? r + 1n : r;
  const res = saturateFixed(rounded);
  return { value: res.value, sqrtDomain: false, saturated: res.saturated };
}

/**
 * Fixed-point absolute value with saturation.
 */
export function fixedAbs(a: bigint): FixedResult {
  return saturateFixed(a < 0n ? -a : a);
}

/**
 * Fixed-point negation with saturation.
 */
export function fixedNeg(a: bigint): FixedResult {
  return saturateFixed(-a);
}
