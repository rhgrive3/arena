/** Shared Float64 control math. No browser-specific determinism guarantee. */
export const controllerMath = Object.freeze({
  abs: Math.abs, min: Math.min, max: Math.max, sign: Math.sign,
  floor: Math.floor, ceil: Math.ceil, sin: Math.sin, cos: Math.cos,
  atan2: Math.atan2, sqrt: Math.sqrt,
  clamp: (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x)),
  round: (x: number): number => {
    const integer = Math.trunc(x);
    return Math.abs(x - integer) >= 0.5 ? integer + Math.sign(x) : integer;
  },
});
