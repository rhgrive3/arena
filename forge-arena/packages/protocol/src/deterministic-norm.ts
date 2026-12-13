/** Fixed evaluation order for P1 geometric length comparisons.
 * Avoid Math.hypot's implementation-dependent summation. This is not a claim
 * that different browser engines have already passed the full determinism gate.
 */
export function deterministicHypot(x: number, y: number, z = 0): number {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return Number.NaN;
  }
  const scale = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (scale === 0) return 0;
  const a = x / scale;
  const b = y / scale;
  const c = z / scale;
  return scale * Math.sqrt((a * a + b * b) + c * c);
}
