// Contract check for MainThreadChunkWorker (src/world/chunkJob.ts): every job posted gets exactly one reply, also when a
// "release" (world / dimension switch, Engine.clearChunks) arrives while jobs are still queued.
//   npx tsx scripts/portaldeadlock-20261127/fallback-release-contract.ts
import { MainThreadChunkWorker } from '../../src/world/chunkJob';

const w = new MainThreadChunkWorker();
const replies: any[] = [];
w.onmessage = (e) => replies.push(e.data);
w.onerror = (err) => replies.push({ type: 'onerror', err: String(err) });

// 1) Jobs of the old world still queued when release arrives (all posted in the same tick, before any of them ran).
const old = [
  { key: '0,0', cx: 0, cz: 0, version: 0, epoch: 1, seed: '849281', dimension: 'overworld', edits: [], structures: true, tiles: [] },
  { heights: true, cx: 1, cz: 0, first: 64, count: 64, seed: '849281', dimension: 'overworld', epoch: 1 },
  { prefetch: true, cx: 2, cz: 0, seed: '849281', dimension: 'overworld', structures: true },
];
for (const m of old) w.postMessage(m);
w.postMessage({ type: 'release' });
// 2) A job of the new world posted after the release: must run normally (heights job, cheap).
w.postMessage({ heights: true, cx: 0, cz: 0, first: 0, count: 64, seed: '849281', dimension: 'nether', epoch: 2 });

const deadline = Date.now() + 120000;
while (replies.length < old.length + 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
await new Promise(r => setTimeout(r, 50));

const summary = replies.map(r => ({ type: r.type, job: r.job, key: r.key, epoch: r.epoch, cx: r.cx, hasHeights: r.h != null }));
const checks = {
  oneReplyPerJob: replies.length === old.length + 1,
  oldJobsCancelledInOrder: replies.slice(0, 3).map(r => r.type + ':' + r.job).join(',') === 'cancelled:chunk,cancelled:heights,cancelled:prefetch',
  cancelledCarryEpochAndKey: replies[0]?.key === '0,0' && replies[0]?.epoch === 1 && replies[1]?.epoch === 1 && replies[1]?.first === 64,
  newJobRanAfterRelease: replies[3]?.type === 'heights' && replies[3]?.epoch === 2 && replies[3]?.h != null,
};
console.log(JSON.stringify({ replies: summary, checks }));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? 'PASS fallback-release-contract 4/4' : `FAIL fallback-release-contract ${Object.values(checks).filter(Boolean).length}/4`);
w.terminate();
process.exit(ok ? 0 : 1);
