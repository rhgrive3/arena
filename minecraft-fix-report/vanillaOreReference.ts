// Reference implementation: Java Edition 1.21.1 decoration RNG + OreFeature, for porting into src/world/terrain.ts.
//
// Why this file exists: the current placeChunkOres() uses deepslate's XoroshiroRandom methods directly. Vanilla features
// do NOT use XoroshiroRandomSource's own nextInt/nextLong/nextDouble. They run through WorldgenRandom, which extends
// LegacyRandomSource / BitRandomSource, so every method is built from next(bits) = (int)(xoroshiro.nextLong() >>> (64 - bits)).
// (Same behaviour as cubiomes' xNextLongJ / xNextIntJ.)
//
// Hot path is BigInt-free: the 128-bit Xoroshiro state is kept as four uint32 words. BigInt is used only when seeding.

const M64 = (1n << 64n) - 1n;

/** Xoroshiro128++ with the state in 4 x uint32 (lo/hi of seedLo, lo/hi of seedHi). */
export class Xoro32 {
  private a0 = 0; private a1 = 0; // seedLo (low word, high word)
  private b0 = 0; private b1 = 0; // seedHi
  /** Output of the last nextLong() as (hi, lo) uint32 words. */
  hi = 0; lo = 0;

  static mixStafford13(v: bigint): bigint {
    v = ((v ^ (v >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
    v = ((v ^ (v >> 27n)) * 0x94d049bb133111ebn) & M64;
    return (v ^ (v >> 31n)) & M64;
  }
  /** RandomSupport.upgradeSeedTo128bit (XoroshiroRandomSource(long) and setSeed(long)). */
  setSeed(seed: bigint) {
    const s = BigInt.asUintN(64, seed);
    const lo = s ^ 0x6a09e667f3bcc909n;
    const hi = (lo + 0x9e3779b97f4a7c15n) & M64;
    this.setState(Xoro32.mixStafford13(lo), Xoro32.mixStafford13(hi));
  }
  setState(lo: bigint, hi: bigint) {
    if (lo === 0n && hi === 0n) { lo = 0x9e3779b97f4a7c15n; hi = 0x6a09e667f3bcc909n; }
    this.a0 = Number(lo & 0xffffffffn) >>> 0; this.a1 = Number(lo >> 32n) >>> 0;
    this.b0 = Number(hi & 0xffffffffn) >>> 0; this.b1 = Number(hi >> 32n) >>> 0;
  }
  /** Advances once; result in this.hi / this.lo. */
  nextLong(): void {
    const a0 = this.a0, a1 = this.a1, b0 = this.b0, b1 = this.b1;
    // r = rotl(a + b, 17) + a
    let s0 = (a0 + b0) >>> 0;
    let s1 = (a1 + b1 + (s0 < a0 ? 1 : 0)) >>> 0;
    const r0 = ((s0 << 17) | (s1 >>> 15)) >>> 0;
    const r1 = ((s1 << 17) | (s0 >>> 15)) >>> 0;
    const o0 = (r0 + a0) >>> 0;
    this.lo = o0;
    this.hi = (r1 + a1 + (o0 < r0 ? 1 : 0)) >>> 0;
    // b ^= a; a = rotl(a, 49) ^ b ^ (b << 21); b = rotl(b, 28)
    const c0 = (b0 ^ a0) >>> 0, c1 = (b1 ^ a1) >>> 0;
    // rotl(a,49) = rotl(swap(a), 17)
    const ra0 = ((a1 << 17) | (a0 >>> 15)) >>> 0;
    const ra1 = ((a0 << 17) | (a1 >>> 15)) >>> 0;
    const sh0 = (c0 << 21) >>> 0;
    const sh1 = ((c1 << 21) | (c0 >>> 11)) >>> 0;
    this.a0 = (ra0 ^ c0 ^ sh0) >>> 0;
    this.a1 = (ra1 ^ c1 ^ sh1) >>> 0;
    this.b0 = ((c0 << 28) | (c1 >>> 4)) >>> 0;
    this.b1 = ((c1 << 28) | (c0 >>> 4)) >>> 0;
  }
  nextLongBig(): bigint { this.nextLong(); return BigInt.asIntN(64, (BigInt(this.hi) << 32n) | BigInt(this.lo)); }
}

/** net.minecraft.world.level.levelgen.WorldgenRandom wrapping a XoroshiroRandomSource (BitRandomSource semantics). */
export class WorldgenRandom {
  readonly x = new Xoro32();
  setSeed(seed: bigint) { this.x.setSeed(seed); }
  /** (int)(xoro.nextLong() >>> (64 - bits)), bits in 1..32 */
  next(bits: number): number {
    this.x.nextLong();
    const v = bits === 32 ? this.x.hi : this.x.hi >>> (32 - bits);
    return v | 0; // Java int
  }
  nextInt(bound: number): number {
    if (bound <= 0) throw new Error('bound must be positive');
    if ((bound & (bound - 1)) === 0) {
      // (int)((long)bound * next(31) >> 31)  == next(31) >> (31 - log2(bound)) for a power of two
      return this.next(31) >> (31 - Math.log2(bound));
    }
    let bits: number, val: number;
    do {
      bits = this.next(31);
      val = bits % bound;
    } while (((bits - val + (bound - 1)) | 0) < 0);
    return val;
  }
  nextLong(): bigint {
    const i = BigInt(this.next(32)), j = BigInt(this.next(32));
    return BigInt.asIntN(64, (i << 32n) + j);
  }
  nextFloat(): number { return this.next(24) / 16777216; } // 5.9604645E-8f is exactly 2^-24 as a Java float
  nextDouble(): number {
    const i = this.next(26), j = this.next(27);
    return (i * 134217728 + j) * 1.1102230246251565e-16;
  }
  /** WorldgenRandom.setDecorationSeed — block coords of the chunk's min corner. Returns the decoration seed. */
  setDecorationSeed(worldSeed: bigint, minBlockX: number, minBlockZ: number): bigint {
    this.setSeed(worldSeed);
    const a = this.nextLong() | 1n;
    const b = this.nextLong() | 1n;
    const s = BigInt.asIntN(64, (BigInt(minBlockX) * a + BigInt(minBlockZ) * b) ^ worldSeed);
    this.setSeed(s);
    return s;
  }
  /** WorldgenRandom.setFeatureSeed — index is the FeatureSorter index inside the step, NOT the position in one biome's list. */
  setFeatureSeed(decorationSeed: bigint, index: number, step: number) {
    this.setSeed(BigInt.asIntN(64, decorationSeed + BigInt(index) + BigInt(10000 * step)));
  }
}

/** Mth.sin — table based (65536 entries of float), NOT Math.sin. */
const SIN = (() => {
  const t = new Float32Array(65536);
  for (let i = 0; i < 65536; i++) t[i] = Math.sin((i * Math.PI * 2) / 65536);
  return t;
})();
export const mthSin = (f: number) => SIN[Math.trunc(Math.fround(Math.fround(f) * Math.fround(10430.378))) & 0xffff];
const f32 = Math.fround;

// ---- placement modifiers (only what the overworld ores use) -------------------------------------------------------
export type Height =
  | { kind: 'uniform'; min: number; max: number }
  | { kind: 'trapezoid'; min: number; max: number; plateau?: number };
export const sampleHeight = (r: WorldgenRandom, h: Height): number => {
  if (h.kind === 'uniform') return r.nextInt(h.max - h.min + 1) + h.min; // Mth.randomBetweenInclusive
  const k = h.max - h.min, plateau = h.plateau ?? 0;
  if (plateau >= k) return r.nextInt(k + 1) + h.min;
  const l = Math.trunc((k - plateau) / 2), m = k - l;
  return h.min + r.nextInt(m + 1) + r.nextInt(l + 1);
};

export interface OrePlaced {
  name: string;
  index: number; // FeatureSorter index in step 6 (UNDERGROUND_ORES)
  count: number | 'uniform0to1' | { rarity: number };
  height: Height;
  size: number;
  discard: number;
  stoneOre: number; // block ids to place for stone_ore_replaceables / deepslate_ore_replaceables targets
  deepslateOre: number;
}

/** Abstract world access in the 3x3-chunk WorldGenRegion. */
export interface OreWorld {
  getBlock(x: number, y: number, z: number): number;
  setBlock(x: number, y: number, z: number, id: number): void;
  /** OCEAN_FLOOR_WG heightmap value (top non-air, non-fluid block + 1). */
  oceanFloorWG(x: number, z: number): number;
  /** WorldGenRegion.ensureCanWrite: only the centre chunk and its 8 neighbours. */
  canWrite(x: number, z: number): boolean;
  isStoneOreReplaceable(id: number): boolean;      // stone, granite, diorite, andesite
  isDeepslateOreReplaceable(id: number): boolean;  // deepslate, tuff
  isAir(id: number): boolean;                       // air, cave_air, void_air
  /** BiomeFilter: biome at (x,y,z) via BiomeManager (fuzzy zoom) has this feature. */
  biomeHasFeature(x: number, y: number, z: number, featureName: string): boolean;
  minY: number; maxY: number; // build limits, e.g. -64 / 319
}

/** OreFeature.place + doPlace (1.21.1). Consumes `r` exactly like vanilla. */
export function placeOre(w: OreWorld, r: WorldgenRandom, ox: number, oy: number, oz: number, cfg: OrePlaced): boolean {
  const size = cfg.size;
  const f = f32(r.nextFloat() * f32(Math.PI));
  const g = f32(size / 8);
  const i = Math.ceil(f32(f32(f32(size / 16) * 2 + 1) / 2));
  const d = ox + Math.sin(f) * g;
  const e = ox - Math.sin(f) * g;
  const h = oz + Math.cos(f) * g;
  const j = oz - Math.cos(f) * g;
  const l = oy + r.nextInt(3) - 2;
  const m = oy + r.nextInt(3) - 2;
  const cg = Math.ceil(g);
  const n = ox - cg - i, o = oy - 2 - i, p = oz - cg - i;
  const q = 2 * (cg + i), rr = 2 * (2 + i);
  for (let s = n; s <= n + q; s++) {
    for (let t = p; t <= p + q; t++) {
      if (o > w.oceanFloorWG(s, t)) continue;
      return doPlace(w, r, cfg, d, e, h, j, l, m, n, o, p, q, rr);
    }
  }
  return false;
}

function doPlace(w: OreWorld, r: WorldgenRandom, cfg: OrePlaced, d: number, e: number, f: number, g: number,
  h: number, i: number, j: number, k: number, l: number, m: number, n: number): boolean {
  let placed = 0;
  const seen = new Uint8Array(m * n * m + m * n + m + 1);
  const p = cfg.size;
  const ds = new Float64Array(p * 4);
  for (let q = 0; q < p; q++) {
    const rf = f32(q / p);
    const s = d + rf * (e - d);   // Mth.lerp(double, double, double)
    const t = h + rf * (i - h);
    const u = f + rf * (g - f);
    const v = (r.nextDouble() * p) / 16.0;
    const ww = ((f32(mthSin(f32(f32(Math.PI) * rf)) + 1) * v) + 1.0) / 2.0;
    ds[q * 4] = s; ds[q * 4 + 1] = t; ds[q * 4 + 2] = u; ds[q * 4 + 3] = ww;
  }
  for (let q = 0; q < p - 1; q++) {
    if (ds[q * 4 + 3] <= 0) continue;
    for (let x = q + 1; x < p; x++) {
      if (ds[x * 4 + 3] <= 0) continue;
      const s = ds[q * 4] - ds[x * 4], t = ds[q * 4 + 1] - ds[x * 4 + 1], u = ds[q * 4 + 2] - ds[x * 4 + 2];
      const v = ds[q * 4 + 3] - ds[x * 4 + 3];
      if (!(v * v > s * s + t * t + u * u)) continue;
      if (v > 0) ds[x * 4 + 3] = -1; else ds[q * 4 + 3] = -1;
    }
  }
  for (let x = 0; x < p; x++) {
    const s = ds[x * 4 + 3];
    if (s < 0) continue;
    const t = ds[x * 4], u = ds[x * 4 + 1], v = ds[x * 4 + 2];
    const y0 = Math.max(Math.floor(t - s), j), z0 = Math.max(Math.floor(u - s), k), a0 = Math.max(Math.floor(v - s), l);
    const y1 = Math.max(Math.floor(t + s), y0), z1 = Math.max(Math.floor(u + s), z0), a1 = Math.max(Math.floor(v + s), a0);
    for (let ae = y0; ae <= y1; ae++) {               // block X
      const af = (ae + 0.5 - t) / s;
      if (af * af >= 1) continue;
      for (let ag = z0; ag <= z1; ag++) {             // block Y
        const ah = (ag + 0.5 - u) / s;
        if (af * af + ah * ah >= 1) continue;
        next: for (let ai = a0; ai <= a1; ai++) {     // block Z
          const aj = (ai + 0.5 - v) / s;
          if (af * af + ah * ah + aj * aj >= 1) continue;
          if (ag < w.minY || ag > w.maxY) continue;
          const al = ae - j + (ag - k) * m + (ai - l) * m * n;
          if (seen[al]) continue;
          seen[al] = 1;
          if (!w.canWrite(ae, ai)) continue;
          const state = w.getBlock(ae, ag, ai);
          // targets in config order: stone_ore_replaceables -> stone ore, deepslate_ore_replaceables -> deepslate ore
          const targets: [boolean, number][] = [
            [w.isStoneOreReplaceable(state), cfg.stoneOre],
            [w.isDeepslateOreReplaceable(state), cfg.deepslateOre],
          ];
          for (const [match, ore] of targets) {
            if (!match) continue;                       // RuleTest.test (TagMatchTest does not use the RNG)
            let ok: boolean;
            if (cfg.discard <= 0) ok = true;            // shouldSkipAirCheck
            else if (cfg.discard >= 1) ok = false;
            else ok = r.nextFloat() >= cfg.discard;     // consumes RNG only for matching blocks
            if (!ok) ok = !adjacentToAir(w, ae, ag, ai);
            if (!ok) continue;
            w.setBlock(ae, ag, ai, ore);
            placed++;
            continue next;
          }
        }
      }
    }
  }
  return placed > 0;
}

const adjacentToAir = (w: OreWorld, x: number, y: number, z: number) =>
  w.isAir(w.getBlock(x, y - 1, z)) || w.isAir(w.getBlock(x, y + 1, z)) || w.isAir(w.getBlock(x, y, z - 1)) ||
  w.isAir(w.getBlock(x, y, z + 1)) || w.isAir(w.getBlock(x - 1, y, z)) || w.isAir(w.getBlock(x + 1, y, z));

/** PlacedFeature.placeWithBiomeCheck for ores: count -> in_square -> height_range -> biome, interleaved with place(). */
export function runOrePlaced(w: OreWorld, r: WorldgenRandom, chunkMinX: number, chunkMinZ: number, cfg: OrePlaced) {
  let count: number;
  if (typeof cfg.count === 'number') count = cfg.count;
  else if (cfg.count === 'uniform0to1') count = r.nextInt(2);
  else count = r.nextFloat() < f32(1 / cfg.count.rarity) ? 1 : 0;
  for (let c = 0; c < count; c++) {
    const x = r.nextInt(16) + chunkMinX;
    const z = r.nextInt(16) + chunkMinZ;
    const y = sampleHeight(r, cfg.height);
    if (!w.biomeHasFeature(x, y, z, cfg.name)) continue;
    placeOre(w, r, x, y, z, cfg);
  }
}

/** Step 6 (UNDERGROUND_ORES) table for 1.21.1 overworld. Indices from FeatureSorter over all 53 overworld biomes. */
export const OVERWORLD_ORES_STEP6 = (ids: Record<string, number>): OrePlaced[] => {
  const o = (name: string, index: number, count: OrePlaced['count'], height: Height, size: number, discard: number, ore: string, deep = 'deepslate_' + ore): OrePlaced =>
    ({ name, index, count, height, size, discard, stoneOre: ids[ore], deepslateOre: ids[deep] ?? ids[ore] });
  const U = (min: number, max: number): Height => ({ kind: 'uniform', min, max });
  const T = (min: number, max: number): Height => ({ kind: 'trapezoid', min, max });
  return [
    o('ore_coal_upper', 9, 30, U(136, 319), 17, 0, 'coal_ore'),
    o('ore_coal_lower', 10, 20, T(0, 192), 17, 0.5, 'coal_ore'),
    o('ore_iron_upper', 11, 90, T(80, 384), 9, 0, 'iron_ore'),
    o('ore_iron_middle', 12, 10, T(-24, 56), 9, 0, 'iron_ore'),
    o('ore_iron_small', 13, 10, U(-64, 72), 4, 0, 'iron_ore'),
    o('ore_gold', 14, 4, T(-64, 32), 9, 0.5, 'gold_ore'),
    o('ore_gold_lower', 15, 'uniform0to1', U(-64, -48), 9, 0.5, 'gold_ore'),
    o('ore_redstone', 16, 4, U(-64, 15), 8, 0, 'redstone_ore'),
    o('ore_redstone_lower', 17, 8, T(-96, -32), 8, 0, 'redstone_ore'),
    o('ore_diamond', 18, 7, T(-144, 16), 4, 0.5, 'diamond_ore'),
    o('ore_diamond_medium', 19, 2, U(-64, -4), 8, 0.5, 'diamond_ore'),
    o('ore_diamond_large', 20, { rarity: 9 }, T(-144, 16), 12, 0.7, 'diamond_ore'),
    o('ore_diamond_buried', 21, 4, T(-144, 16), 8, 1.0, 'diamond_ore'),
    o('ore_lapis', 22, 2, T(-32, 32), 7, 0, 'lapis_ore'),
    o('ore_lapis_buried', 23, 4, U(-64, 64), 7, 1.0, 'lapis_ore'),
    o('ore_copper_large', 24, 16, T(-16, 112), 20, 0, 'copper_ore'),
    o('ore_copper', 25, 16, T(-16, 112), 10, 0, 'copper_ore'),
    // ore_gold_extra is 28 or 29 depending on biome iteration order (tie with disk_grass) -> confirm by index search.
    o('ore_gold_extra', 28, 50, U(32, 256), 9, 0, 'gold_ore'),
    o('ore_emerald', 33, 100, T(-16, 480), 3, 0, 'emerald_ore'),
  ];
};
