// Self-test for vanillaOreReference.ts. Copy both files into scripts/ and run: npx tsx scripts/testVanillaOreReference.ts
import { Xoro32, WorldgenRandom } from './vanillaOreReference';
import { XoroshiroRandom } from '../src/world/deepslate/math/random/XoroshiroRandom';
// 1) Xoroshiro core vs deepslate BigInt implementation
let bad = 0;
for (let s = 0; s < 200; s++) {
  const seed = BigInt.asIntN(64, BigInt(s) * 0x9E3779B97F4A7C15n - 123456789n);
  const a = new Xoro32(); a.setSeed(seed);
  const b = XoroshiroRandom.create(seed);
  for (let i = 0; i < 200; i++) if (a.nextLongBig() !== BigInt.asIntN(64, b.next())) bad++;
}
console.log('xoroshiro mismatches:', bad);
// 2) BitRandomSource semantics vs a straightforward BigInt transcription of Java
class RefWR { x: any; constructor(seed: bigint) { this.x = XoroshiroRandom.create(seed); }
  next(bits: number) { const v = BigInt.asUintN(64, this.x.next()) >> BigInt(64 - bits); return Number(BigInt.asIntN(32, v)); }
  nextInt(n: number) { if ((n & -n) === n) return Number((BigInt(n) * BigInt(this.next(31))) >> 31n); let b, v; do { b = this.next(31); v = b % n; } while (((b - v + (n - 1)) | 0) < 0); return v; }
  nextLong() { return BigInt.asIntN(64, (BigInt(this.next(32)) << 32n) + BigInt(this.next(32))); }
  nextDouble() { return Number((BigInt(this.next(26)) << 27n) + BigInt(this.next(27))) * 1.1102230246251565e-16; }
  nextFloat() { return this.next(24) / 16777216; } }
let bad2 = 0;
for (let s = 0; s < 300; s++) {
  const seed = BigInt(s) * 7919n - 50000n;
  const a = new WorldgenRandom(); a.setSeed(seed); const b = new RefWR(seed);
  for (let i = 0; i < 100; i++) {
    const k = i % 5;
    const va = k === 0 ? a.nextInt(16) : k === 1 ? a.nextInt(3) : k === 2 ? a.nextLong() : k === 3 ? a.nextDouble() : a.nextFloat();
    const vb = k === 0 ? b.nextInt(16) : k === 1 ? b.nextInt(3) : k === 2 ? b.nextLong() : k === 3 ? b.nextDouble() : b.nextFloat();
    if (va !== vb) bad2++;
  }
}
console.log('WorldgenRandom mismatches vs BigInt transcription:', bad2);
// 3) show how far the current code's derivation is from vanilla
const seed = 849281n;
const wr = new WorldgenRandom(); const vanillaDeco = wr.setDecorationSeed(seed, 160, -320);
const d = XoroshiroRandom.create(seed); const lx = d.nextLong() | 1n, lz = d.nextLong() | 1n;
const portDeco = BigInt.asIntN(64, (160n * lx + -320n * lz) ^ seed);
console.log('decoration seed vanilla:', vanillaDeco, ' current code:', portDeco);
// 4) speed
const t0 = performance.now(); const w = new WorldgenRandom(); w.setSeed(1n); let acc = 0;
for (let i = 0; i < 2_000_000; i++) acc += w.nextInt(16);
const t1 = performance.now(); const x = XoroshiroRandom.create(1n);
for (let i = 0; i < 200_000; i++) acc += x.nextInt(16);
const t2 = performance.now();
console.log(`nextInt: Xoro32 ${((t1 - t0) / 2000).toFixed(4)} us/call, deepslate BigInt ${((t2 - t1) / 200).toFixed(4)} us/call`, acc > 0);
