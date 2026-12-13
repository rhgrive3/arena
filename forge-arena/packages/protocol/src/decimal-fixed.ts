/** Shared exact decimal-to-VM conversion; Spec 7. */
export const VM_SCALE = 1_000_000n;
export const VM_MIN = -1_000_000_000_000n;
export const VM_MAX = 1_000_000_000_000n;

export const MAX_DECIMAL_TOKEN_LENGTH = 64;
export const MAX_DECIMAL_EXPONENT_ABS = 100;

export interface FixedResult {
  readonly value: bigint;
  readonly saturated: boolean;
}

const STRICT_JSON_DECIMAL_RE = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

/**
 * Half-away-from-zero integer division.
 * Normalizes divisor to d > 0, then computes:
 *   sign(n) * floor((2 * |n| + d) / (2 * d))
 *
 * Exact for arbitrarily large BigInt inputs (including 10^24+ intermediates).
 */
export function roundDiv(n: bigint, d: bigint): bigint {
  if (d === 0n) {
    throw new RangeError('roundDiv: division by zero');
  }
  let num = n;
  let den = d;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  if (num === 0n) {
    return 0n;
  }
  const neg = num < 0n;
  const absN = neg ? -num : num;
  const q = (2n * absN + den) / (2n * den);
  return neg ? -q : q;
}

/**
 * Saturates a BigInt value into [VM_MIN, VM_MAX] = [-10^12, +10^12].
 */
export function saturateFixed(v: bigint): FixedResult {
  if (v > VM_MAX) {
    return { value: VM_MAX, saturated: true };
  }
  if (v < VM_MIN) {
    return { value: VM_MIN, saturated: true };
  }
  return { value: v, saturated: false };
}

/**
 * Strictly parses a raw JSON decimal token (optional '-', integer part, optional fraction,
 * optional exponent e/E) directly into a BigInt rational num/den -> roundDiv(num * VM_SCALE, den)
 * -> saturateFixed, NEVER passing through IEEE-754 float64.
 *
 * Constraints (Spec Section 7):
 * - Token length <= 64 characters
 * - |exponent| <= 100
 * - Strict RFC 8259 JSON number grammar (rejects NaN, Infinity, leading '+', leading zeros, whitespace)
 * - '-0' normalizes to 0n
 */
export function parseDecimalToFixed(rawToken: string): FixedResult {
  if (typeof rawToken !== 'string' || rawToken.length === 0) {
    throw new RangeError('parseDecimalToFixed: empty or non-string token');
  }
  if (rawToken.length > MAX_DECIMAL_TOKEN_LENGTH) {
    throw new RangeError(
      `parseDecimalToFixed: token length ${rawToken.length} exceeds limit ${MAX_DECIMAL_TOKEN_LENGTH}`,
    );
  }

  const match = STRICT_JSON_DECIMAL_RE.exec(rawToken);
  if (match === null) {
    throw new RangeError(`parseDecimalToFixed: invalid JSON decimal token "${rawToken}"`);
  }

  const signStr = match[1];
  const intPart = match[2]!;
  const fracPart = match[3] ?? '';
  const expStr = match[4];

  let exp = 0;
  if (expStr !== undefined) {
    const expBig = BigInt(expStr);
    if (expBig > BigInt(MAX_DECIMAL_EXPONENT_ABS) || expBig < BigInt(-MAX_DECIMAL_EXPONENT_ABS)) {
      throw new RangeError(
        `parseDecimalToFixed: exponent ${expStr} exceeds |exp| <= ${MAX_DECIMAL_EXPONENT_ABS}`,
      );
    }
    exp = Number(expBig);
  }

  const digits = BigInt(intPart + fracPart);
  if (digits === 0n) {
    return { value: 0n, saturated: false };
  }

  const sign = signStr === '-' ? -1n : 1n;
  // Value = sign * digits * 10^(exp - fracPart.length)
  // Scaled by VM_SCALE (10^6): sign * digits * 10^(exp - fracPart.length + 6)
  const scaledExp = exp - fracPart.length + 6;

  if (scaledExp >= 0) {
    const scaled = sign * digits * 10n ** BigInt(scaledExp);
    return saturateFixed(scaled);
  }

  const den = 10n ** BigInt(-scaledExp);
  const rounded = roundDiv(sign * digits, den);
  return saturateFixed(rounded);
}

/** Numeric canonical representative preserving both the fixed integer and saturation flag. */
export function canonicalVmConstant(raw: string): number {
  const q = parseDecimalToFixed(raw);
  // A saturated bound and an exact bound produce different diagnostic state.
  // Use the same legal, exactly representable out-of-range representative for each sign.
  return q.saturated ? (q.value < 0n ? -1_000_001 : 1_000_001) : Number(q.value) / Number(VM_SCALE);
}
