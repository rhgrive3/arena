#!/usr/bin/env node
/**
 * FORGE ARENA — Browser P2 E2E Runner (Chromium + Playwright Core)
 *
 * Follows tests/e2e/run-browser-p1.mjs launch conventions:
 * - Real headless Chromium (`/usr/bin/chromium` or `/usr/bin/google-chrome`), GPU/WebGL disabled
 * - Short AF_UNIX-safe temp directory (`/tmp/fa-p2-e2e-XXXXXX`)
 * - Production `apps/web/dist` served via `vite preview` on a free port
 * - `window.isSecureContext === true` via `--unsafely-treat-insecure-origin-as-secure`
 *
 * Exercises the real compiled `@forge-arena/web-worker` P2 lifecycle:
 * 1. `init` (workerEpoch = 1) -> `ready` (`rapierVersion`, `wasmInitMs`)
 * 2. `load` (`runId: 'p2-e2e-run-1'`, `fixtures/machines/reference-rover.json` UTF-8 bytes,
 *    `config: { skipSettling: true, maxCompetitionTicks: 120 }`) -> `loaded`
 *    (`poolGeneration`, `snapshotLayout` with `bodyCount === 5, continuousJointCount === 4`, `stateDigest`)
 * 3. `start` (`runId: 'p2-e2e-run-1'`, `maxTicks: 120`) -> verifies `snapshot` messages
 *    (`byteLength === 176`, `align8` padding bytes `140..143 === 0`, finite poses & continuous hinge angles,
 *    immediate `recycleBuffer`), `telemetry` messages (10 Hz), and final `result`
 *    (`resultVersion: '1.2'`, `verified: false`, `ticks === 120`, `energyJ > 0`, `stateDigest`)
 * 4. 3x determinism in real Chromium (`p2-e2e-run-1`, `p2-e2e-run-2`, `p2-e2e-run-3`) ->
 *    asserts 3/3 bit-identical `stateDigest` and identical `energyJ`
 * 5. `step` + `pause` + `resume` check (`runId: 'p2-e2e-step'`, `step` 12 ticks) ->
 *    verifies snapshots & telemetry arrive cleanly, then `dispose` -> `disposed`
 * 6. Writes full JSON report to `docs/p2/browser-p2-report.json`.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const webDir = path.join(repoRoot, 'apps/web');
const webDistIndex = path.join(webDir, 'dist/index.html');
const viteBin = path.join(repoRoot, 'node_modules/vite/bin/vite.js');
const refRoverPath = path.join(repoRoot, 'fixtures/machines/reference-rover.json');
const reportOutPath = path.join(repoRoot, 'docs/p2/browser-p2-report.json');

const PREVIEW_BIND_HOST = '127.0.0.1';
const BROWSER_HOST = process.env.FORGE_LOOPBACK==='1'?'127.0.0.1':'forge-arena.local';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`P2 E2E Assertion Failed: ${message}`);
  }
}

async function resolveChromiumPath() {
  if (process.env.CHROMIUM_PATH) {
    return process.env.CHROMIUM_PATH;
  }
  const candidates = ['/usr/bin/chromium', '/usr/bin/google-chrome'];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return '/usr/bin/chromium';
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(host) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 4175;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for preview server at ${url}`);
}

async function run() {
  const forceBuild = process.argv.includes('--build');
  const skipBuild = process.argv.includes('--skip-build');
  const chromiumPath = await resolveChromiumPath();

  // Short AF_UNIX-safe temp directory (< 107 bytes for Chromium SingletonSocket)
  const shortTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fa-p2-e2e-'));
  const cacheDir = path.join(shortTmpDir, 'c');
  await fs.mkdir(cacheDir, { recursive: true });

  process.env.TMPDIR = shortTmpDir;
  process.env.TEMP = shortTmpDir;
  process.env.TMP = shortTmpDir;
  process.env.XDG_CACHE_HOME = cacheDir;

  const childEnv = {
    ...process.env,
    TMPDIR: shortTmpDir,
    TEMP: shortTmpDir,
    TMP: shortTmpDir,
    XDG_CACHE_HOME: cacheDir,
  };

  let previewProc = null;
  let browser = null;
  let previewLogs = '';

  try {
    const distExists = await fileExists(webDistIndex);
    if ((forceBuild || !distExists) && !skipBuild) {
      console.log('[P2 E2E] Building integrated apps/web via npm run build:web ...');
      const buildRes = spawnSync('npm', ['run', 'build:web'], {
        cwd: repoRoot,
        env: childEnv,
        stdio: 'inherit',
      });
      if (buildRes.status !== 0) {
        throw new Error(`npm run build:web failed with exit code ${buildRes.status}`);
      }
    }

    const previewPort = await getFreePort(PREVIEW_BIND_HOST);
    const previewArgs = [
      viteBin,
      'preview',
      '--host',
      PREVIEW_BIND_HOST,
      '--strictPort',
      '--port',
      String(previewPort),
    ];
    const localCheckUrl = `http://${PREVIEW_BIND_HOST}:${previewPort}/`;
    const browserOrigin = `http://${BROWSER_HOST}:${previewPort}`;
    const browserUrl = `${browserOrigin}/diagnostics.html`;

    console.log(`[P2 E2E] Starting vite preview on ${localCheckUrl} ...`);
    previewProc = spawn(process.execPath, previewArgs, {
      cwd: webDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    previewProc.stdout.on('data', (c) => {
      previewLogs += c.toString();
    });
    previewProc.stderr.on('data', (c) => {
      previewLogs += c.toString();
    });

    await waitForServer(localCheckUrl, 20000);

    console.log(`[P2 E2E] Launching Chromium (${chromiumPath}, WebGL disabled, secureContext=true) -> ${browserUrl}`);
    browser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
      env: childEnv,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--use-gl=disabled',
        `--disk-cache-dir=${cacheDir}`,
        `--host-resolver-rules=MAP ${BROWSER_HOST} ${PREVIEW_BIND_HOST}`,
        `--unsafely-treat-insecure-origin-as-secure=${browserOrigin}`,
      ],
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    const workerUrls = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error(`[p2 console.error] ${msg.text()}`);
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      console.error(`[p2 pageerror] ${err.message}`);
      pageErrors.push(err.message);
    });
    page.on('worker', (w) => {
      workerUrls.push(w.url());
    });

    await page.goto(browserUrl, { waitUntil: 'networkidle' });

    const isSecureContext = await page.evaluate(() => window.isSecureContext);
    assert(isSecureContext === true, `Expected window.isSecureContext === true, got ${String(isSecureContext)}`);
    const canvasCount = await page.evaluate(() => document.querySelectorAll('canvas').length);
    assert(canvasCount === 0, `Expected 0 <canvas> elements (WebGL-independent), got ${canvasCount}`);

    // Wait for the built page's initial compiled Module Web Worker to spawn so we obtain its exact built URL
    await page.waitForFunction(
      () => Boolean(window.__FORGE_P0_STATE__?.ready === true),
      null,
      { timeout: 20000 },
    );

    assert(workerUrls.length >= 1, 'Expected built web app to spawn compiled @forge-arena/web-worker');
    const compiledWorkerUrl = workerUrls[0];
    console.log(`[P2 E2E] Compiled worker URL: ${compiledWorkerUrl}`);

    const refRoverJson = await fs.readFile(refRoverPath, 'utf8');

    const results = await page.evaluate(
      async ({ workerUrl, machineJson }) => {
        const PROTOCOL_VERSION = '1.0';
        const WORKER_EPOCH = 1;
        const encoder = new TextEncoder();

        const worker = new Worker(workerUrl, { type: 'module' });
        const pendingErrors = [];

        const listeners = new Set();
        worker.addEventListener('message', (event) => {
          const msg = event.data;
          if (msg && msg.type === 'error') {
            pendingErrors.push(msg);
          }
          for (const fn of [...listeners]) {
            fn(msg);
          }
        });
        worker.addEventListener('error', (err) => {
          pendingErrors.push({
            type: 'workererror',
            message: err.message || String(err),
          });
          for (const fn of [...listeners]) {
            fn({ type: 'workererror', message: err.message || String(err) });
          }
        });

        function waitForMessage(predicate, timeoutMs = 30000, label = 'message') {
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              listeners.delete(onMsg);
              reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
            }, timeoutMs);
            const onMsg = (msg) => {
              if (msg && (msg.type === 'error' || msg.type === 'workererror')) {
                clearTimeout(timer);
                listeners.delete(onMsg);
                reject(new Error(`Worker error while waiting for ${label}: ${JSON.stringify(msg)}`));
                return;
              }
              if (predicate(msg)) {
                clearTimeout(timer);
                listeners.delete(onMsg);
                resolve(msg);
              }
            };
            listeners.add(onMsg);
          });
        }

        function inspectAndRecycleSnapshot(msg) {
          const buf = msg.buffer;
          if (!(buf instanceof ArrayBuffer)) {
            throw new Error(`Snapshot buffer is not an ArrayBuffer at tick ${msg.tick}`);
          }
          const byteLength = buf.byteLength;
          if (byteLength !== 176) {
            throw new Error(`Expected snapshot byteLength === 176, got ${byteLength} at tick ${msg.tick}`);
          }
          const poses = new Float32Array(buf, 0, msg.bodyCount * 7);
          let allPosesFinite = true;
          for (let i = 0; i < poses.length; i += 1) {
            if (!Number.isFinite(poses[i])) {
              allPosesFinite = false;
              break;
            }
          }
          const padBytes = Array.from(new Uint8Array(buf, 140, 4));
          const align8PadZero = padBytes.every((b) => b === 0);

          const jointAngles = new Float64Array(buf, 144, msg.continuousJointCount);
          let allJointAnglesFinite = true;
          for (let i = 0; i < jointAngles.length; i += 1) {
            if (!Number.isFinite(jointAngles[i])) {
              allJointAnglesFinite = false;
              break;
            }
          }
          const sampleRootPos = [poses[0], poses[1], poses[2]];
          const sampleJointAngles = Array.from(jointAngles);

          // Immediately recycle transferable ArrayBuffer back to worker
          worker.postMessage(
            {
              type: 'recycleBuffer',
              protocolVersion: PROTOCOL_VERSION,
              workerEpoch: WORKER_EPOCH,
              runId: msg.runId,
              poolGeneration: msg.poolGeneration,
              bufferId: msg.bufferId,
              byteLength,
              buffer: buf,
            },
            [buf],
          );

          const detachedAfterRecycle = buf.byteLength === 0;

          return {
            tick: msg.tick,
            poolGeneration: msg.poolGeneration,
            bufferId: msg.bufferId,
            bodyCount: msg.bodyCount,
            continuousJointCount: msg.continuousJointCount,
            byteLength,
            align8PadZero,
            allPosesFinite,
            allJointAnglesFinite,
            detachedAfterRecycle,
            sampleRootPos,
            sampleJointAngles,
          };
        }

        try {
          // 1. init -> ready
          const readyPromise = waitForMessage((m) => m?.type === 'ready', 20000, 'ready');
          worker.postMessage({
            type: 'init',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: null,
            requestId: 'req-init-1',
          });
          const readyMsg = await readyPromise;

          // Helper to execute a full load + start run
          async function executeFullRun(runId) {
            const loadedPromise = waitForMessage(
              (m) => m?.type === 'loaded' && m.runId === runId,
              20000,
              `loaded(${runId})`,
            );
            const machineJsonBytes = encoder.encode(machineJson);
            worker.postMessage({
              type: 'load',
              protocolVersion: PROTOCOL_VERSION,
              workerEpoch: WORKER_EPOCH,
              runId,
              requestId: `req-load-${runId}`,
              machineJsonBytes,
              config: {
                skipSettling: true,
                maxCompetitionTicks: 120,
              },
            });
            const loadedMsg = await loadedPromise;

            const snapshots = [];
            const telemetryTicks = [];
            let lastTelemetry = null;
            let recycledCount = 0;

            const onRunStream = (msg) => {
              if (!msg || msg.runId !== runId) return;
              if (msg.type === 'snapshot') {
                const info = inspectAndRecycleSnapshot(msg);
                snapshots.push(info);
                if (info.detachedAfterRecycle) recycledCount += 1;
              } else if (msg.type === 'telemetry') {
                telemetryTicks.push(msg.telemetry.tick);
                lastTelemetry = msg.telemetry;
              }
            };
            listeners.add(onRunStream);

            const tStart = performance.now();
            const resultPromise = waitForMessage(
              (m) => m?.type === 'result' && m.runId === runId,
              60000,
              `result(${runId})`,
            );
            worker.postMessage({
              type: 'start',
              protocolVersion: PROTOCOL_VERSION,
              workerEpoch: WORKER_EPOCH,
              runId,
              requestId: `req-start-${runId}`,
              maxTicks: 120,
            });
            const resultMsg = await resultPromise;
            const elapsedMs = performance.now() - tStart;
            listeners.delete(onRunStream);

            const bufferIdCounts = [0, 0, 0, 0];
            for (const s of snapshots) {
              if (s.bufferId >= 0 && s.bufferId < 4) {
                bufferIdCounts[s.bufferId] += 1;
              }
            }
            const distinctBufferIds = bufferIdCounts.filter((c) => c > 0).length;
            const maxUsesPerBuffer = Math.max(...bufferIdCounts);
            const minUsesPerBuffer = Math.min(...bufferIdCounts);
            const maxReusesPerBuffer = Math.max(0, maxUsesPerBuffer - 1);

            return {
              runId,
              elapsedMs: Math.round(elapsedMs * 1000) / 1000,
              loaded: {
                poolGeneration: loadedMsg.poolGeneration,
                bodyCount: loadedMsg.snapshotLayout.bodyCount,
                continuousJointCount: loadedMsg.snapshotLayout.continuousJointCount,
                poseByteLength: loadedMsg.snapshotLayout.poseByteLength,
                jointAnglesByteOffset: loadedMsg.snapshotLayout.jointAnglesByteOffset,
                totalByteLength: loadedMsg.snapshotLayout.totalByteLength,
                initialStateDigest: loadedMsg.stateDigest,
              },
              snapshotCount: snapshots.length,
              recycledCount,
              bufferIdCounts,
              distinctBufferIds,
              minUsesPerBuffer,
              maxUsesPerBuffer,
              maxReusesPerBuffer,
              snapshots,
              telemetryCount: telemetryTicks.length,
              telemetryTicks,
              lastTelemetrySummary: lastTelemetry
                ? {
                    phase: lastTelemetry.phase,
                    tick: lastTelemetry.tick,
                    simTimeS: lastTelemetry.simTimeS,
                    speedMps: lastTelemetry.speedMps,
                    batteryRemainingJ: lastTelemetry.batteryRemainingJ,
                    batterySoc: lastTelemetry.batterySoc,
                    cumulativeEnergyJ: lastTelemetry.cumulativeEnergyJ,
                    maxSolverResidualRadS: lastTelemetry.maxSolverResidualRadS,
                  }
                : null,
              result: resultMsg.result,
            };
          }

          // 2 & 3. Run 1 (full lifecycle) + 4. Runs 2 & 3 (3x determinism)
          const run1 = await executeFullRun('p2-e2e-run-1');
          const run2 = await executeFullRun('p2-e2e-run-2');
          const run3 = await executeFullRun('p2-e2e-run-3');

          // 4b. Real mid-run pause -> resume check (120 ticks, must match run1 digest bit-identically)
          const pauseRunId = 'p2-e2e-pause-resume';
          const pauseLoadedPromise = waitForMessage(
            (m) => m?.type === 'loaded' && m.runId === pauseRunId,
            20000,
            'loaded(p2-e2e-pause-resume)',
          );
          worker.postMessage({
            type: 'load',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: pauseRunId,
            requestId: 'req-load-pause-resume',
            machineJsonBytes: encoder.encode(machineJson),
            config: {
              skipSettling: true,
              maxCompetitionTicks: 120,
            },
          });
          await pauseLoadedPromise;

          const pauseSnapshots = [];
          const pauseTelemetryTicks = [];
          let pauseRecycledCount = 0;
          let pauseSent = false;
          let pauseResultCount = 0;
          let pauseResultMsg = null;

          let resolvePauseTrigger;
          const pauseTriggerPromise = new Promise((resolve) => {
            resolvePauseTrigger = resolve;
          });

          const onPauseStream = (msg) => {
            if (!msg || msg.runId !== pauseRunId) return;
            if (msg.type === 'snapshot') {
              const info = inspectAndRecycleSnapshot(msg);
              pauseSnapshots.push(info);
              if (info.detachedAfterRecycle) pauseRecycledCount += 1;
              if (!pauseSent && pauseSnapshots.length >= 4) {
                pauseSent = true;
                worker.postMessage({
                  type: 'pause',
                  protocolVersion: PROTOCOL_VERSION,
                  workerEpoch: WORKER_EPOCH,
                  runId: pauseRunId,
                  requestId: 'req-pause-midrun',
                });
                resolvePauseTrigger();
              }
            } else if (msg.type === 'telemetry') {
              pauseTelemetryTicks.push(msg.telemetry.tick);
            } else if (msg.type === 'result') {
              pauseResultCount += 1;
              pauseResultMsg = msg;
            }
          };
          listeners.add(onPauseStream);

          const pauseResultPromise = waitForMessage(
            (m) => m?.type === 'result' && m.runId === pauseRunId,
            60000,
            'result(p2-e2e-pause-resume)',
          );
          worker.postMessage({
            type: 'start',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: pauseRunId,
            requestId: 'req-start-pause-resume',
            maxTicks: 120,
          });

          await pauseTriggerPromise;
          // Allow 1 in-flight chunk message to flush, then verify 160ms silence while paused
          await new Promise((r) => setTimeout(r, 30));
          const snapshotsAtPause = pauseSnapshots.length;
          const lastTickAtPause = pauseSnapshots.length > 0 ? pauseSnapshots[pauseSnapshots.length - 1].tick : 0;
          const resultBeforePauseWait = pauseResultCount;
          await new Promise((r) => setTimeout(r, 160));
          const snapshotsAfterPauseWait = pauseSnapshots.length;
          const snapshotsDuringPauseWindow = snapshotsAfterPauseWait - snapshotsAtPause;
          const resultDuringPauseWindow = pauseResultCount - resultBeforePauseWait;

          // Resume to completion
          worker.postMessage({
            type: 'resume',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: pauseRunId,
            requestId: 'req-resume-midrun',
          });
          const finalPauseResult = await pauseResultPromise;
          listeners.delete(onPauseStream);

          const pauseBufferIdCounts = [0, 0, 0, 0];
          for (const s of pauseSnapshots) {
            if (s.bufferId >= 0 && s.bufferId < 4) pauseBufferIdCounts[s.bufferId] += 1;
          }
          const pauseResumeCheck = {
            runId: pauseRunId,
            snapshotsAtPause,
            lastTickAtPause,
            snapshotsDuringPauseWindow,
            resultDuringPauseWindow,
            snapshotCount: pauseSnapshots.length,
            recycledCount: pauseRecycledCount,
            bufferIdCounts: pauseBufferIdCounts,
            telemetryCount: pauseTelemetryTicks.length,
            resultCount: pauseResultCount,
            result: finalPauseResult.result,
          };

          // 4c. Real mid-run abort check (240 ticks, aborted early)
          const abortRunId = 'p2-e2e-abort';
          const abortLoadedPromise = waitForMessage(
            (m) => m?.type === 'loaded' && m.runId === abortRunId,
            20000,
            'loaded(p2-e2e-abort)',
          );
          worker.postMessage({
            type: 'load',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: abortRunId,
            requestId: 'req-load-abort',
            machineJsonBytes: encoder.encode(machineJson),
            config: {
              skipSettling: true,
              maxCompetitionTicks: 240,
            },
          });
          await abortLoadedPromise;

          const abortSnapshots = [];
          let abortRecycledCount = 0;
          let abortSent = false;
          let abortResultCount = 0;

          const onAbortStream = (msg) => {
            if (!msg || msg.runId !== abortRunId) return;
            if (msg.type === 'snapshot') {
              const info = inspectAndRecycleSnapshot(msg);
              abortSnapshots.push(info);
              if (info.detachedAfterRecycle) abortRecycledCount += 1;
              if (!abortSent && abortSnapshots.length >= 4) {
                abortSent = true;
                worker.postMessage({
                  type: 'abort',
                  protocolVersion: PROTOCOL_VERSION,
                  workerEpoch: WORKER_EPOCH,
                  runId: abortRunId,
                  requestId: 'req-abort-midrun',
                });
              }
            } else if (msg.type === 'result') {
              abortResultCount += 1;
            }
          };
          listeners.add(onAbortStream);

          const abortResultPromise = waitForMessage(
            (m) => m?.type === 'result' && m.runId === abortRunId,
            30000,
            'result(p2-e2e-abort)',
          );
          worker.postMessage({
            type: 'start',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: abortRunId,
            requestId: 'req-start-abort',
            maxTicks: 240,
          });
          const abortResultMsg = await abortResultPromise;
          const snapshotsAtAbortResult = abortSnapshots.length;
          // Verify no duplicate results or stray snapshots arrive after abort result
          await new Promise((r) => setTimeout(r, 100));
          const snapshotsAfterAbortResult = abortSnapshots.length - snapshotsAtAbortResult;
          listeners.delete(onAbortStream);

          const abortCheck = {
            runId: abortRunId,
            snapshotCount: abortSnapshots.length,
            recycledCount: abortRecycledCount,
            resultCount: abortResultCount,
            snapshotsAfterAbortResult,
            result: abortResultMsg.result,
          };

          // 5. step + pause + resume check
          const stepRunId = 'p2-e2e-step';
          const stepLoadedPromise = waitForMessage(
            (m) => m?.type === 'loaded' && m.runId === stepRunId,
            20000,
            'loaded(p2-e2e-step)',
          );
          worker.postMessage({
            type: 'load',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: stepRunId,
            requestId: 'req-load-step',
            machineJsonBytes: encoder.encode(machineJson),
            config: {
              skipSettling: true,
              maxCompetitionTicks: 120,
            },
          });
          const stepLoadedMsg = await stepLoadedPromise;

          // Exercise pause -> resume -> step(12)
          worker.postMessage({
            type: 'pause',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: stepRunId,
            requestId: 'req-pause-step',
          });
          worker.postMessage({
            type: 'resume',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: stepRunId,
            requestId: 'req-resume-step',
          });

          const stepSnapshots = [];
          const stepTelemetryTicks = [];
          const stepDonePromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              listeners.delete(onStepMsg);
              reject(
                new Error(
                  `Timed out waiting for step(12) snapshots & telemetry (got snapshots=${stepSnapshots.length}, telemetry=${stepTelemetryTicks.length})`,
                ),
              );
            }, 20000);
            const onStepMsg = (msg) => {
              if (!msg) return;
              if (msg.type === 'error' || msg.type === 'workererror') {
                clearTimeout(timer);
                listeners.delete(onStepMsg);
                reject(new Error(`Worker error during step(12): ${JSON.stringify(msg)}`));
                return;
              }
              if (msg.runId !== stepRunId) return;
              if (msg.type === 'snapshot') {
                stepSnapshots.push(inspectAndRecycleSnapshot(msg));
              } else if (msg.type === 'telemetry') {
                stepTelemetryTicks.push(msg.telemetry.tick);
              }
              if (stepSnapshots.length >= 3 && stepTelemetryTicks.length >= 1) {
                clearTimeout(timer);
                listeners.delete(onStepMsg);
                resolve();
              }
            };
            listeners.add(onStepMsg);
          });

          worker.postMessage({
            type: 'step',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: stepRunId,
            requestId: 'req-step-12',
            ticks: 12,
          });
          await stepDonePromise;

          // Pause again before dispose to verify clean pause handling
          worker.postMessage({
            type: 'pause',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: stepRunId,
            requestId: 'req-pause-step-2',
          });

          // Dispose -> disposed
          const disposedPromise = waitForMessage((m) => m?.type === 'disposed', 10000, 'disposed');
          worker.postMessage({
            type: 'dispose',
            protocolVersion: PROTOCOL_VERSION,
            workerEpoch: WORKER_EPOCH,
            runId: null,
            requestId: 'req-dispose',
          });
          const disposedMsg = await disposedPromise;

          return {
            ready: {
              workerEpoch: readyMsg.workerEpoch,
              rapierVersion: readyMsg.rapierVersion,
              wasmInitMs: readyMsg.wasmInitMs,
              userAgent: readyMsg.userAgent,
              hardwareConcurrency: readyMsg.hardwareConcurrency,
            },
            runs: [run1, run2, run3],
            pauseResumeCheck,
            abortCheck,
            stepCheck: {
              runId: stepRunId,
              poolGeneration: stepLoadedMsg.poolGeneration,
              snapshotCount: stepSnapshots.length,
              snapshotTicks: stepSnapshots.map((s) => s.tick),
              telemetryCount: stepTelemetryTicks.length,
              telemetryTicks: stepTelemetryTicks,
              allSnapshotsValid: stepSnapshots.every(
                (s) =>
                  s.byteLength === 176 &&
                  s.align8PadZero &&
                  s.allPosesFinite &&
                  s.allJointAnglesFinite &&
                  s.detachedAfterRecycle,
              ),
              disposedConfirmed: disposedMsg.type === 'disposed',
            },
            workerErrorCount: pendingErrors.length,
          };
        } finally {
          worker.terminate();
        }
      },
      { workerUrl: compiledWorkerUrl, machineJson: refRoverJson },
    );

    await context.close();

    // Strict Assertions
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join('; ')}`);
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join('; ')}`);
    assert(results.workerErrorCount === 0, `Worker errors observed: ${results.workerErrorCount}`);
    assert(workerUrls.length >= 2, `Expected >= 2 workers (page + P2 E2E worker), got ${workerUrls.length}`);

    // 1. Ready check
    assert(results.ready.workerEpoch === 1, `Expected workerEpoch 1, got ${results.ready.workerEpoch}`);
    assert(typeof results.ready.rapierVersion === 'string' && results.ready.rapierVersion.length > 0, 'Missing rapierVersion');
    assert(typeof results.ready.wasmInitMs === 'number' && Number.isFinite(results.ready.wasmInitMs), 'Invalid wasmInitMs');

    // 2 & 3. Validate all 3 runs
    for (const r of results.runs) {
      assert(r.loaded.bodyCount === 5, `${r.runId}: expected bodyCount === 5, got ${r.loaded.bodyCount}`);
      assert(
        r.loaded.continuousJointCount === 4,
        `${r.runId}: expected continuousJointCount === 4, got ${r.loaded.continuousJointCount}`,
      );
      assert(
        r.loaded.totalByteLength === 176,
        `${r.runId}: expected totalByteLength === 176, got ${r.loaded.totalByteLength}`,
      );
      assert(
        /^[0-9a-f]{64}$/.test(r.loaded.initialStateDigest),
        `${r.runId}: invalid initialStateDigest ${r.loaded.initialStateDigest}`,
      );
      assert(
        r.snapshotCount >= 20,
        `${r.runId}: expected >= 20 snapshots (live 30 Hz pool recycling over 120 ticks), got ${r.snapshotCount}`,
      );
      assert(
        r.distinctBufferIds === 4,
        `${r.runId}: expected all 4 bufferIds (0..3) used, got ${r.distinctBufferIds} (${JSON.stringify(r.bufferIdCounts)})`,
      );
      assert(
        r.maxReusesPerBuffer >= 2,
        `${r.runId}: expected maxReusesPerBuffer >= 2, got ${r.maxReusesPerBuffer} (${JSON.stringify(r.bufferIdCounts)})`,
      );
      assert(
        r.recycledCount === r.snapshotCount,
        `${r.runId}: expected all ${r.snapshotCount} snapshots recycled, got ${r.recycledCount}`,
      );
      for (const s of r.snapshots) {
        assert(s.byteLength === 176, `${r.runId} tick ${s.tick}: snapshot byteLength ${s.byteLength} !== 176`);
        assert(s.align8PadZero === true, `${r.runId} tick ${s.tick}: align8 padding bytes 140..143 not zero`);
        assert(s.allPosesFinite === true, `${r.runId} tick ${s.tick}: non-finite body pose`);
        assert(s.allJointAnglesFinite === true, `${r.runId} tick ${s.tick}: non-finite continuous joint angle`);
        assert(s.detachedAfterRecycle === true, `${r.runId} tick ${s.tick}: buffer not detached after recycleBuffer`);
      }
      assert(r.telemetryCount === 10, `${r.runId}: expected 10 telemetry frames (10 Hz over 120 ticks), got ${r.telemetryCount}`);
      assert(r.result.resultVersion === '1.2', `${r.runId}: expected resultVersion '1.2', got ${r.result.resultVersion}`);
      assert(r.result.verified === false, `${r.runId}: expected verified === false, got ${r.result.verified}`);
      assert(r.result.ticks === 120, `${r.runId}: expected ticks === 120, got ${r.result.ticks}`);
      assert(
        typeof r.result.energyJ === 'number' && Number.isFinite(r.result.energyJ) && r.result.energyJ > 0,
        `${r.runId}: expected energyJ > 0, got ${r.result.energyJ}`,
      );
      assert(
        /^[0-9a-f]{64}$/.test(r.result.stateDigest),
        `${r.runId}: invalid final stateDigest ${r.result.stateDigest}`,
      );
    }

    // 4. 3/3 Determinism assertions
    const [run1, run2, run3] = results.runs;
    const digestsMatch3of3 =
      run1.result.stateDigest === run2.result.stateDigest &&
      run2.result.stateDigest === run3.result.stateDigest;
    const energyMatch3of3 =
      run1.result.energyJ === run2.result.energyJ &&
      run2.result.energyJ === run3.result.energyJ;

    assert(
      digestsMatch3of3,
      `3x determinism stateDigest mismatch: [${run1.result.stateDigest}, ${run2.result.stateDigest}, ${run3.result.stateDigest}]`,
    );
    assert(
      energyMatch3of3,
      `3x determinism energyJ mismatch: [${run1.result.energyJ}, ${run2.result.energyJ}, ${run3.result.energyJ}]`,
    );

    // 4b. Mid-run pause -> resume assertions
    const pr = results.pauseResumeCheck;
    assert(
      pr.snapshotsAtPause > 0 && pr.snapshotsAtPause < 25,
      `pause/resume: expected mid-run pause before completion, got snapshotsAtPause=${pr.snapshotsAtPause}`,
    );
    assert(
      pr.snapshotsDuringPauseWindow === 0,
      `pause/resume: expected 0 snapshots during 160ms pause window, got ${pr.snapshotsDuringPauseWindow}`,
    );
    assert(
      pr.resultDuringPauseWindow === 0,
      `pause/resume: expected no result emitted while paused, got ${pr.resultDuringPauseWindow}`,
    );
    assert(pr.resultCount === 1, `pause/resume: expected exactly 1 result, got ${pr.resultCount}`);
    assert(pr.result.ticks === 120, `pause/resume: expected ticks === 120, got ${pr.result.ticks}`);
    assert(
      pr.result.stateDigest === run1.result.stateDigest,
      `pause/resume: stateDigest mismatch (${pr.result.stateDigest} !== ${run1.result.stateDigest})`,
    );
    assert(
      pr.result.energyJ === run1.result.energyJ,
      `pause/resume: energyJ mismatch (${pr.result.energyJ} !== ${run1.result.energyJ})`,
    );
    assert(
      pr.snapshotCount >= 20 && pr.recycledCount === pr.snapshotCount,
      `pause/resume: expected >= 20 recycled snapshots, got ${pr.snapshotCount} (recycled=${pr.recycledCount})`,
    );

    // 4c. Mid-run abort assertions
    const ab = results.abortCheck;
    assert(ab.resultCount === 1, `abort: expected exactly 1 result, got ${ab.resultCount}`);
    assert(ab.result.reason === 'HOST_ABORT', `abort: expected reason HOST_ABORT, got ${ab.result.reason}`);
    assert(
      ab.result.ticks > 0 && ab.result.ticks < 240,
      `abort: expected stop tick in (0, 240), got ${ab.result.ticks}`,
    );
    assert(
      ab.snapshotsAfterAbortResult === 0,
      `abort: expected 0 stray snapshots after abort result, got ${ab.snapshotsAfterAbortResult}`,
    );

    // 5. step + pause + resume + dispose assertions
    assert(results.stepCheck.snapshotCount === 3, `step(12): expected 3 snapshots, got ${results.stepCheck.snapshotCount}`);
    assert(results.stepCheck.telemetryCount === 1, `step(12): expected 1 telemetry frame, got ${results.stepCheck.telemetryCount}`);
    assert(results.stepCheck.allSnapshotsValid === true, 'step(12): one or more snapshots failed validation');
    assert(results.stepCheck.disposedConfirmed === true, 'dispose did not return disposed message');

    // 6. Write full JSON report to docs/p2/browser-p2-report.json
    const report = {
      reportVersion: '1.0',
      suite: 'forge-arena-p2-browser',
      status: 'PASS',
      generatedAtIso: new Date().toISOString(),
      environment: {
        chromiumExecutable: chromiumPath,
        userAgent: results.ready.userAgent,
        hardwareConcurrency: results.ready.hardwareConcurrency,
        rapierVersion: results.ready.rapierVersion,
        wasmInitMs: results.ready.wasmInitMs,
        secureContext: isSecureContext,
        webglUsed: false,
        workerCountSpawned: workerUrls.length,
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
      },
      determinism: {
        runs: 3,
        bitIdenticalStateDigest: digestsMatch3of3,
        identicalEnergyJ: energyMatch3of3,
        stateDigest: run1.result.stateDigest,
        energyJ: run1.result.energyJ,
      },
      runs: results.runs.map((r) => ({
        runId: r.runId,
        elapsedMs: r.elapsedMs,
        loaded: r.loaded,
        snapshotCount: r.snapshotCount,
        recycledCount: r.recycledCount,
        bufferIdCounts: r.bufferIdCounts,
        distinctBufferIds: r.distinctBufferIds,
        minUsesPerBuffer: r.minUsesPerBuffer,
        maxUsesPerBuffer: r.maxUsesPerBuffer,
        maxReusesPerBuffer: r.maxReusesPerBuffer,
        telemetryCount: r.telemetryCount,
        telemetryTicks: r.telemetryTicks,
        lastTelemetrySummary: r.lastTelemetrySummary,
        result: r.result,
      })),
      pauseResumeCheck: {
        ...results.pauseResumeCheck,
        digestMatchesUninterrupted: results.pauseResumeCheck.result.stateDigest === run1.result.stateDigest,
      },
      abortCheck: results.abortCheck,
      stepPauseResumeCheck: results.stepCheck,
    };

    await fs.mkdir(path.dirname(reportOutPath), { recursive: true });
    await fs.writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`[P2 E2E] Saved report to ${reportOutPath}`);

    console.log('\n=== FORGE ARENA P2 Browser Worker E2E Summary ===');
    console.log(
      `  Rapier: ${results.ready.rapierVersion} | wasmInitMs: ${results.ready.wasmInitMs} ms | SecureContext: ${isSecureContext}`,
    );
    console.log(
      `  Layout: bodyCount=${run1.loaded.bodyCount}, continuousJointCount=${run1.loaded.continuousJointCount}, totalByteLength=${run1.loaded.totalByteLength} B`,
    );
    console.log(
      `  Run 1..3 elapsedMs: [${run1.elapsedMs}, ${run2.elapsedMs}, ${run3.elapsedMs}] ms`,
    );
    console.log(
      `  Result: ticks=${run1.result.ticks}, reason=${run1.result.reason}, energyJ=${run1.result.energyJ}, verified=${run1.result.verified}`,
    );
    console.log(
      `  Snapshots & Pool Recycling (Run 1..3): counts=[${run1.snapshotCount}, ${run2.snapshotCount}, ${run3.snapshotCount}], run1 bufferIdCounts=${JSON.stringify(run1.bufferIdCounts)}, maxReusesPerBuffer=${run1.maxReusesPerBuffer}`,
    );
    console.log(`  Determinism (3/3): digest=${run1.result.stateDigest} (IDENTICAL)`);
    console.log(
      `  Mid-run Pause/Resume: pausedAtTick=${pr.lastTickAtPause} (snaps=${pr.snapshotsAtPause}), duringPause=${pr.snapshotsDuringPauseWindow}, finalTicks=${pr.result.ticks}, totalSnaps=${pr.snapshotCount}, digestParity=${pr.result.stateDigest === run1.result.stateDigest}`,
    );
    console.log(
      `  Mid-run Abort: reason=${ab.result.reason}, stopTick=${ab.result.ticks}/240, snapshots=${ab.snapshotCount}, strayAfterResult=${ab.snapshotsAfterAbortResult}`,
    );
    console.log(
      `  Step(12)/Dispose: snapshots=${results.stepCheck.snapshotCount}, telemetry=${results.stepCheck.telemetryCount}, disposed=${results.stepCheck.disposedConfirmed}`,
    );
    console.log('[P2 E2E] ALL BROWSER P2 CHECKS PASSED.');
  } catch (err) {
    if (previewLogs.trim()) {
      console.error('[P2 E2E] Preview server logs:\n', previewLogs);
    }
    throw err;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (previewProc && !previewProc.killed) {
      previewProc.kill('SIGTERM');
    }
    await fs.rm(shortTmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('[P2 E2E] FAILED:', err);
  process.exit(1);
});
