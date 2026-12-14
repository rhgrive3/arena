/** Fixed-operation Float64 atan2 for v1.4. ECMAScript permits host-specific
 * transcendental implementations; these basic IEEE-754 operations avoid that
 * dependency. Range reduction bounds |t| by sqrt(2)-1; the 21-term alternating
 * atan series has truncation error below 9e-19 radians before rounding. */
const TAN_PI_8 = 0.41421356237309503;
const PI_4 = Math.PI / 4;
const PI_2 = Math.PI / 2;
function atanUnit(r: number): number {
  const reduced = r > TAN_PI_8;
  const t = reduced ? (r - 1) / (r + 1) : r;
  const z = t * t;
  let p = 1 / 41;
  for (let k = 19; k >= 0; --k) p = 1 / (2 * k + 1) - z * p;
  const a = t * p;
  return reduced ? PI_4 + a : a;
}
export function deterministicAtan2(y: number, x: number): number {
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  const negativeY = y < 0 || Object.is(y, -0);
  const negativeX = x < 0 || Object.is(x, -0);
  const ay = Math.abs(y), ax = Math.abs(x);
  let angle: number;
  if (ay === 0) angle = negativeX ? Math.PI : 0;
  else if (ax === 0) angle = PI_2;
  else if (ay === Infinity && ax === Infinity) angle = negativeX ? 3 * PI_4 : PI_4;
  else {
    angle = ay > ax ? PI_2 - atanUnit(ax / ay) : atanUnit(ay / ax);
    if (negativeX) angle = Math.PI - angle;
  }
  return negativeY ? -angle : angle;
}

/** Shared Float64 control math. No browser-specific determinism guarantee. */
export const controllerMath = Object.freeze({
  abs: Math.abs, min: Math.min, max: Math.max, sign: Math.sign,
  floor: Math.floor, ceil: Math.ceil, sin: Math.sin, cos: Math.cos,
  atan2: deterministicAtan2, sqrt: Math.sqrt,
  clamp: (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x)),
  round: (x: number): number => {
    const integer = Math.trunc(x);
    return Math.abs(x - integer) >= 0.5 ? integer + Math.sign(x) : integer;
  },
});
