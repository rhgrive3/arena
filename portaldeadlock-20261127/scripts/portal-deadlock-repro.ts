// T1-6 / T1-7 portal round-trip chunk-load deadlock reproduction & regression measurement (real Engine, headless).
//
//   node --expose-gc --import ./scripts/longsession/register.mjs scripts/portaldeadlock-20261127/portal-deadlock-repro.ts
//
// SCEN=t16 | t17 | soak | normal | all (default all). TRIPS (default 20, soak 50), WAIT frames (t16 100, t17 150).
// FRAMES_BETWEEN: frames run between two portal travels (default 1 = "high speed"). DIST: view distance (default 4).
// REAL_WORKER=1: Web Worker path instead of the main-thread fallback (see boot()).
// Runs on the harness of scripts/longsession (Node has no Worker, so the Engine uses its documented main-thread fallback,
// MainThreadChunkWorker — the same path a browser takes with settings.chunkWorkers = 0 or when Worker construction fails).
import { makeEngine, settle, frame, streamingIdle } from '../longsession/engine-harness.ts';

const SCEN = process.env.SCEN ?? 'all';
const BETWEEN = Number(process.env.FRAMES_BETWEEN ?? 1);

function snap(e: any) {
  return {
    dimension: e.dimension,
    ready: e.ready,
    chunks: e.chunks.size,
    side: e.sideChunks.size,
    queue: e.queue.length,
    pending: e.pending.size,
    uploadQueue: e.uploadQueue.length,
    worldEpoch: e.worldEpoch,
    workers: e.workers.map((s: any) => ({
      busy: s.busy, epoch: s.epoch, key: s.key ?? null, fallback: !!s.fallback, prefetching: !!s.prefetching,
      innerQueue: Array.isArray(s.worker?.queue) ? s.worker.queue.length : null,
    })),
  };
}
const log = (o: unknown) => console.log(JSON.stringify(o));

async function boot() {
  // REAL_WORKER=1: make the Engine take its Web Worker path (the harness maps the worker import to inproc-worker.mjs, which
  // runs the real src/world/chunk.worker.ts in-process) instead of the MainThreadChunkWorker fallback.
  if (process.env.REAL_WORKER === '1') (globalThis as any).Worker ??= class {};
  const e = makeEngine({ distance: Number(process.env.DIST ?? 4) });
  // Count worker replies per type so dropped jobs are visible (posted vs answered).
  const stats = { posted: 0, answered: 0, staleAnswered: 0, errors: 0 };
  const _recv = e.receive.bind(e);
  e.receive = (m: any, slot: any) => {
    stats.answered++;
    if (m?.epoch !== undefined && m.epoch !== e.worldEpoch) stats.staleAnswered++;
    if (m?.type === 'error') stats.errors++;
    return _recv(m, slot);
  };
  const wrapSlots = () => {
    for (const s of e.workers) {
      if (s._wrapped) continue;
      s._wrapped = true;
      const pm = s.worker.postMessage.bind(s.worker);
      s.worker.postMessage = (m: any, t?: any) => {
        if (m && !m.peer && !m.peerReset && m.type !== 'release') stats.posted++;
        return pm(m, t);
      };
    }
  };
  wrapSlots();
  const f = await settle(e);
  for (let i = 0; i < 40 && !e.active; i++) await frame(e);
  return { e, stats, wrapSlots, bootFrames: f };
}

async function travel(e: any) {
  e.portalCooldownTicks = 0;
  e.portalLock = false;
  e.travelNetherPortal();
}

async function waitFrames(e: any, n: number, wrapSlots: () => void) {
  for (let i = 0; i < n; i++) { wrapSlots(); await frame(e); }
}

/** T1-6: adjacent-portal high-speed round trips, then WAIT normal frames. */
async function t16(trips: number, wait: number, label: string) {
  const { e, stats, wrapSlots, bootFrames } = await boot();
  log({ scen: label, phase: 'boot', bootFrames, ...snap(e) });
  for (let i = 0; i < trips; i++) {
    await travel(e); await waitFrames(e, BETWEEN, wrapSlots);
    await travel(e); await waitFrames(e, BETWEEN, wrapSlots);
  }
  log({ scen: label, phase: 'after-trips', trips, ...snap(e), stats });
  let readyAt = -1;
  for (let i = 1; i <= wait; i++) {
    await waitFrames(e, 1, wrapSlots);
    if (readyAt < 0 && e.ready && e.chunks.size >= 9) readyAt = i;
  }
  const s = snap(e);
  const ok = e.ready && e.chunks.size > 0 && !e.workers.some((w: any) => w.busy && w.epoch !== e.worldEpoch);
  log({ scen: label, phase: `after-${wait}F`, readyAtFrame: readyAt, ...s, stats, verdict: ok ? 'OK' : 'DEADLOCK' });
  // Full settle afterwards (streaming finishes around the destination).
  const sf = await settle(e, 3000);
  log({ scen: label, phase: 'settle', frames: sf, idle: streamingIdle(e), ...snap(e) });
  return ok;
}

/** T1-7: portal inside an unloaded chunk +160 m away, approached at high speed and passed through immediately. */
async function t17(wait: number) {
  const label = 't17';
  const { e, stats, wrapSlots, bootFrames } = await boot();
  log({ scen: label, phase: 'boot', bootFrames, ...snap(e) });
  const x0 = e.position.x, z0 = e.position.z;
  const targetX = x0 + 160;
  const portalChunk = `${Math.floor(targetX / 16)},${Math.floor(z0 / 16)}`;
  log({ scen: label, phase: 'portal-chunk', portalChunk, loaded: e.chunks.has(portalChunk) });
  // High-speed approach: 16 m per frame for 10 frames (chunks along the way get queued / dispatched but not finished).
  for (let i = 1; i <= 10; i++) {
    e.position.x = x0 + 16 * i; e.velocity.set(0, 0, 0);
    e.streamAt = -10;
    await waitFrames(e, 1, wrapSlots);
  }
  log({ scen: label, phase: 'arrived', portalChunkLoaded: e.chunks.has(portalChunk), ...snap(e) });
  await travel(e); // pass through immediately
  log({ scen: label, phase: 'after-pass', ...snap(e), stats });
  let readyAt = -1;
  for (let i = 1; i <= wait; i++) {
    await waitFrames(e, 1, wrapSlots);
    if (readyAt < 0 && e.ready && e.chunks.size >= 9) readyAt = i;
  }
  const s = snap(e);
  const ok = e.ready && e.chunks.size > 0 && !e.workers.some((w: any) => w.busy && w.epoch !== e.worldEpoch);
  log({ scen: label, phase: `after-${wait}F`, readyAtFrame: readyAt, destReady: e.ready, destChunksLoaded: e.chunks.size, ...s, stats, verdict: ok ? 'OK' : 'DEADLOCK' });
  return ok;
}

/** Normal chunk loading (no portal): boot + walk 3 × 64 m; time to idle and chunk count. */
async function normal() {
  const t0 = Date.now();
  const { e, stats, wrapSlots, bootFrames } = await boot();
  log({ scen: 'normal', phase: 'boot', bootFrames, ms: Date.now() - t0, ...snap(e) });
  for (let k = 1; k <= 3; k++) {
    e.teleport(e.position.x + 64, e.position.y, e.position.z);
    const t1 = Date.now();
    const f = await settle(e, 5000);
    wrapSlots();
    log({ scen: 'normal', phase: `walk${k}`, frames: f, ms: Date.now() - t1, idle: streamingIdle(e), ...snap(e), stats });
  }
  return streamingIdle(e) && e.ready;
}

const results: Record<string, boolean> = {};
if (SCEN === 't16' || SCEN === 'all') results.t16 = await t16(Number(process.env.TRIPS ?? 20), Number(process.env.WAIT ?? 100), 't16');
if (SCEN === 't17' || SCEN === 'all') results.t17 = await t17(Number(process.env.WAIT17 ?? 150));
if (SCEN === 'soak' || SCEN === 'all') results.soak50 = await t16(Number(process.env.SOAK_TRIPS ?? 50), Number(process.env.WAIT ?? 100), 'soak50');
if (SCEN === 'normal' || SCEN === 'all') results.normal = await normal();
log({ results });
process.exit(0);
