// Fixed benchmark for chunk generation. Put this file in scripts/ and run:  npx tsx scripts/benchChunkGen.ts
// Always paste the raw output; never quote a single number without saying cold/warm and which machine.
import { performance } from 'node:perf_hooks';
import '../src/game/content';
import { Terrain } from '../src/world/terrain';

const SEED = '849281';
const t0 = performance.now();
const t = new Terrain(SEED, 'overworld', { vanilla: true });
const [sx, , sz] = t.spawnPoint();
const scx = sx >> 4, scz = sz >> 4;
const tFirst = performance.now();
t.generate(scx, scz);
const cold = performance.now() - tFirst;

// 9x9 chunks around spawn, spiral order (like the game), measured one by one
const times: number[] = [];
const T0 = performance.now();
for (let r = 0; r <= 4; r++) for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
  if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
  const s = performance.now(); t.generate(scx + dx, scz + dz); times.push(performance.now() - s);
}
const total = performance.now() - T0;
times.sort((a, b) => a - b);
const q = (p: number) => times[Math.min(times.length - 1, Math.floor(times.length * p))].toFixed(0);
console.log(JSON.stringify({
  node: process.version, seed: SEED, spawnChunk: [scx, scz],
  initPlusFirstChunkMs: Math.round(performance.now() - t0 - total), firstChunkColdMs: Math.round(cold),
  chunks: times.length, totalMs: Math.round(total), medianMs: q(0.5), p90Ms: q(0.9), maxMs: q(1),
}, null, 1));
