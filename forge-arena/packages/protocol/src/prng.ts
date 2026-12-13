/**
 * Deterministic 32-bit xorshift32 PRNG reserved strictly for course generation (Spec Section 9).
 *
 * - Rejects `seed === 0` and non-u32 inputs.
 * - Initializes state via Murmur3 finalizer mix (unsigned 32-bit), mapping 0 -> 0x6d2b79f5.
 * - Step: `x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x >>>= 0`.
 * - Uniform integer sampling `nextInt(lo, hi)` via rejection sampling over `u = x - 1`, `N = 2^32 - 1`.
 */

export const PRNG_ZERO_FALLBACK_STATE = 0x6d2b79f5;
export const PRNG_RANGE_N = 0xffffffff; // 2^32 - 1

/**
 * Validate and mix a non-zero 32-bit unsigned seed using Murmur3 fmix32.
 */
export function mixSeed32(seed: number): number {
  if (
    typeof seed !== 'number' ||
    !Number.isInteger(seed) ||
    seed <= 0 ||
    seed > PRNG_RANGE_N
  ) {
    throw new RangeError(
      `Course PRNG seed must be an integer in [1, ${PRNG_RANGE_N}], got: ${String(seed)}`,
    );
  }

  let x = seed >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;

  return x === 0 ? PRNG_ZERO_FALLBACK_STATE : x;
}

/**
 * Deterministic xorshift32 PRNG for procedural course generation (Spec Section 9).
 */
export class Xorshift32 {
  private state: number;

  constructor(seed: number) {
    this.state = mixSeed32(seed);
  }

  /** Current internal unsigned 32-bit state (always in 1..2^32-1). */
  getState(): number {
    return this.state;
  }

  /** Advance state and return next unsigned 32-bit integer in [1, 2^32 - 1]. */
  nextU32(): number {
    let x = this.state;
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    this.state = x;
    return x;
  }

  /**
   * Unbiased uniform integer in the inclusive range `[lo, hi]` using rejection sampling.
   * Uses `u = x - 1` (0..N-1 where N = 2^32 - 1) and accepts `u < floor(N / n) * n`.
   */
  nextInt(lo: number, hi: number): number {
    if (
      typeof lo !== 'number' ||
      typeof hi !== 'number' ||
      !Number.isSafeInteger(lo) ||
      !Number.isSafeInteger(hi)
    ) {
      throw new RangeError(`nextInt bounds must be safe integers, got [${String(lo)}, ${String(hi)}]`);
    }
    if (lo > hi) {
      throw new RangeError(`nextInt requires lo <= hi, got lo=${lo}, hi=${hi}`);
    }

    const width = hi - lo + 1;
    if (!Number.isSafeInteger(width) || width < 1 || width > PRNG_RANGE_N) {
      throw new RangeError(`nextInt range width out of bounds [1, ${PRNG_RANGE_N}]: ${width}`);
    }

    const limit = Math.floor(PRNG_RANGE_N / width) * width;
    for (;;) {
      const u = this.nextU32() - 1;
      if (u < limit) {
        return lo + (u % width);
      }
    }
  }
}

/**
 * Create a new course-generation xorshift32 PRNG instance.
 */
export function createCoursePrng(seed: number): Xorshift32 {
  return new Xorshift32(seed);
}
