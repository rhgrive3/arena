#!/usr/bin/env node
/**
 * FORGE ARENA — Browser P1 E2E Runner (Chromium + Playwright Core)
 *
 * Follows tests/e2e/run-browser-p0.mjs safe launch conventions:
 * - Real Chromium (`/usr/bin/chromium`), GPU/WebGL disabled (`--disable-gpu`, `--use-gl=disabled`)
 * - Short AF_UNIX-safe temp directory (`/tmp/fa-p1-e2e-XXXXXX`)
 * - Production bundle served via `vite preview` (default `--mode=integrated`)
 * - `window.isSecureContext === true` via `--unsafely-treat-insecure-origin-as-secure`
 *
 * Verifies inside the real integrated Browser Module Web Worker (`apps/web-worker/src/worker.ts`)
 * via `window.__FORGE_P1_API__`:
 * 1. All 6 official valid fixtures (`reference-rover.json`, `walker-4leg.json`,
 *    `transformer-s1.json`, `gait-12joint-vm.json`, `max-scale-128.json`, `boundary-valid.json`)
 *    validated AND VM-probed (`probeVmTicks: 10`) inside the real Module Web Worker
 * 2. Invalid JSON cases: duplicate key (`JSON_DUPLICATE_KEY`), malformed syntax (`JSON_PARSE_ERROR`),
 *    catalog hash mismatch (`CATALOG_HASH_MISMATCH`), unsupported ruleset (`RULESET_UNSUPPORTED`)
 * 3. `getGuardStats()` discard counters (`discardedStaleRunCount`, `discardedStaleEpochCount`)
 *    for stale `runId` discard and `workerEpoch` restart (1 -> 2) + stale-epoch discard
 * 4. Immediate Worker error / rejection handling without hanging for full timeout
 * 5. Writes `docs/p1/browser-p1-report.json` when `--write-report` is passed.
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
const viteBin = path.join(repoRoot, 'node_modules/vite/bin/vite.js');
const fixturesDir = path.join(repoRoot, 'fixtures/machines');
const reportOutPath = path.join(repoRoot, 'docs/p1/browser-p1-report.json');

const PREVIEW_BIND_HOST = '127.0.0.1';
const BROWSER_HOST = process.env.FORGE_LOOPBACK==='1'?'127.0.0.1':'forge-arena.local';
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`P1 E2E Assertion Failed: ${message}`);
  }
}

async function getFreePort(host) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 4174;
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
  const writeReport = process.argv.includes('--write-report');
  const skipBuild = process.argv.includes('--skip-build');
  const modeArg = process.argv.find((a) => a.startsWith('--mode='));
  const mode = modeArg ? modeArg.split('=')[1] : 'integrated';

  if (mode !== 'integrated') {
    throw new Error(`Unsupported mode "${mode}". Integrated P1 mode (--mode=integrated) is the default and only supported mode.`);
  }

  // Short AF_UNIX-safe temp directory (< 107 bytes for Chromium SingletonSocket)
  const shortTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fa-p1-e2e-'));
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
    if (!skipBuild) {
      console.log('[P1 E2E] Building integrated apps/web via npm run build:web ...');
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

    console.log(`[P1 E2E] Starting vite preview (${mode} mode) on ${localCheckUrl} ...`);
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

    console.log(`[P1 E2E] Launching Chromium (${CHROMIUM_PATH}, WebGL disabled, secureContext=true) -> ${browserUrl}`);
    browser = await chromium.launch({
      executablePath: CHROMIUM_PATH,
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
        console.error(`[p1 console.error] ${msg.text()}`);
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      console.error(`[p1 pageerror] ${err.message}`);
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

    // Wait for integrated Module Web Worker (Rapier + P1 validate) to reach READY
    await page.waitForFunction(
      () => Boolean(window.__FORGE_P0_STATE__?.ready === true && window.__FORGE_P1_API__),
      null,
      { timeout: 20000 },
    );

    // Load all 6 official valid fixtures from fixtures/machines/
    const [
      refRoverJson,
      walkerJson,
      transformingJson,
      gait12Json,
      maxScaleJson,
      boundaryValidJson,
    ] = await Promise.all([
      fs.readFile(path.join(fixturesDir, 'reference-rover.json'), 'utf8'),
      fs.readFile(path.join(fixturesDir, 'walker-4leg.json'), 'utf8'),
      fs.readFile(path.join(fixturesDir, 'transformer-s1.json'), 'utf8'),
      fs.readFile(path.join(fixturesDir, 'gait-12joint-vm.json'), 'utf8'),
      fs.readFile(path.join(fixturesDir, 'max-scale-128.json'), 'utf8'),
      fs.readFile(path.join(fixturesDir, 'boundary-valid.json'), 'utf8'),
    ]);
    const invalidDupKeyJson = '{"schemaVersion":"1.0","schemaVersion":"1.0"}';
    const invalidSyntaxJson = '{"schemaVersion": "1.0", broken}';

    const results = await page.evaluate(
      async ({
        refRoverJson: refJson,
        walkerJson: walkJson,
        transformingJson: transJson,
        gait12Json: gaitJson,
        maxScaleJson: maxJson,
        boundaryValidJson: boundaryJson,
        invalidDupKeyJson: dupJson,
        invalidSyntaxJson: synJson,
      }) => {
        const api = window.__FORGE_P1_API__;
        if (!api) throw new Error('window.__FORGE_P1_API__ not found on page');

        const waitReadyEpoch = async (expectedEpoch, timeoutMs = 20000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const st = window.__FORGE_P0_STATE__;
            if (st && st.ready === true && api.getEpoch() === expectedEpoch) {
              return {
                workerEpoch: st.workerEpoch,
                rapierVersion: st.rapierVersion,
                userAgent: navigator.userAgent,
                hardwareConcurrency: navigator.hardwareConcurrency || 0,
              };
            }
            await new Promise((r) => setTimeout(r, 50));
          }
          throw new Error(`Timed out waiting for worker READY at epoch ${expectedEpoch}`);
        };

        const epoch1 = api.getEpoch();
        const ready1 = await waitReadyEpoch(epoch1);
        const catalogHash = api.catalogHash;

        // 1. Validate & probe VM (probeVmTicks: 10) inside the real Module Web Worker for all 6 valid fixtures
        const refRover = await api.validate({
          runId: 'p1-e2e-ref-rover',
          machineJson: refJson,
          rulesetId: 'terrain-open-1',
          expectedCatalogHash: catalogHash,
          probeVmTicks: 10,
        });

        const walker = await api.validate({
          runId: 'p1-e2e-walker',
          machineJson: walkJson,
          rulesetId: 'terrain-open-1',
          expectedCatalogHash: catalogHash,
          probeVmTicks: 10,
        });

        const transforming = await api.validate({
          runId: 'p1-e2e-transforming',
          machineJson: transJson,
          rulesetId: 'terrain-open-1',
          expectedCatalogHash: catalogHash,
          probeVmTicks: 10,
        });

        const gait12 = await api.validate({
          runId: 'p1-e2e-gait-12joint',
          machineJson: gaitJson,
          rulesetId: 'terrain-open-1',
          expectedCatalogHash: catalogHash,
          probeVmTicks: 10,
        });

        const maxScale = await api.validate({
          runId: 'p1-e2e-max-scale',
          machineJson: maxJson,
          rulesetId: 'terrain-open-1',
          expectedCatalogHash: catalogHash,
          probeVmTicks: 10,
        });

        const boundaryValid = await api.validate({
          runId: 'p1-e2e-boundary-valid',
          machineJson: boundaryJson,
          rulesetId: 'terrain-open-1',
          expectedCatalogHash: catalogHash,
          probeVmTicks: 10,
        });

        // 2. Invalid JSON & protocol guard cases over the real Module Web Worker
        const invalidDupKey = await api.validate({
          runId: 'p1-e2e-invalid-dup',
          machineJson: dupJson,
        });
        const invalidSyntax = await api.validate({
          runId: 'p1-e2e-invalid-syntax',
          machineJson: synJson,
        });
        const invalidCatalogHash = await api.validate({
          runId: 'p1-e2e-invalid-cat',
          machineJson: refJson,
          expectedCatalogHash: 'f'.repeat(64),
        });
        const invalidRulesetStub = await api.validate({
          runId: 'p1-e2e-invalid-ruleset-stub',
          machineJson: refJson,
          rulesetId: 'terrain-design-1',
        });
        const invalidRulesetUnknown = await api.validate({
          runId: 'p1-e2e-invalid-ruleset-unknown',
          machineJson: refJson,
          rulesetId: 'nonexistent-ruleset-99',
        });

        // 3. Stale runId discard check + guard stats observation (F-04)
        const guardStatsBefore = typeof api.getGuardStats === 'function' ? api.getGuardStats() : null;
        const pStaleRun = api.validate(
          {
            runId: 'p1-e2e-stale-run-1',
            machineJson: maxJson,
            rulesetId: 'terrain-open-1',
            expectedCatalogHash: catalogHash,
          },
          400,
        );
        const pActiveRun = api.validate(
          {
            runId: 'p1-e2e-active-run-2',
            machineJson: refJson,
            rulesetId: 'terrain-open-1',
            expectedCatalogHash: catalogHash,
          },
          10000,
        );
        const [staleRunRes, activeRunRes] = await Promise.all([pStaleRun, pActiveRun]);
        const guardStatsAfterStaleRun = typeof api.getGuardStats === 'function' ? api.getGuardStats() : null;

        // 4. Worker restart (epoch 1 -> 2) & stale-epoch discard check + guard stats
        api.restartWorker();
        const ready2 = await waitReadyEpoch(epoch1 + 1);
        const epoch2 = api.getEpoch();
        const staleEpochAttempt = await api.validate(
          {
            runId: 'p1-e2e-stale-epoch',
            workerEpoch: epoch1,
            machineJson: refJson,
          },
          350,
        );
        // Also verify main-thread P1EpochRunGuard rejects a real epoch-1 ValidationMessage after epoch-2 restart
        const staleEpochGuardAccepted =
          typeof api.checkGuardResponse === 'function' ? api.checkGuardResponse(refRover) : null;
        const guardStatsAfterStaleEpoch = typeof api.getGuardStats === 'function' ? api.getGuardStats() : null;

        const postRestartRefRover = await api.validate({
          runId: 'p1-e2e-post-restart',
          machineJson: refJson,
          rulesetId: 'terrain-open-1',
          expectedCatalogHash: catalogHash,
          probeVmTicks: 10,
        });

        return {
          ready1,
          ready2,
          epoch1,
          epoch2,
          catalogHash,
          refRover,
          walker,
          transforming,
          gait12,
          maxScale,
          boundaryValid,
          invalidDupKey,
          invalidSyntax,
          invalidCatalogHash,
          invalidRulesetStub,
          invalidRulesetUnknown,
          guardStatsBefore,
          staleRunRes,
          activeRunRes,
          guardStatsAfterStaleRun,
          staleEpochAttempt,
          staleEpochGuardAccepted,
          guardStatsAfterStaleEpoch,
          postRestartRefRover,
        };
      },
      {
        refRoverJson,
        walkerJson,
        transformingJson,
        gait12Json,
        maxScaleJson,
        boundaryValidJson,
        invalidDupKeyJson,
        invalidSyntaxJson,
      },
    );

    await context.close();

    // Strict Assertions
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join('; ')}`);
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join('; ')}`);
    assert(workerUrls.length >= 2, `Expected >= 2 Module Web Workers (initial + restart), got ${workerUrls.length}`);

    const assertValidFixtureWithWorkerVm = (label, res) => {
      assert(
        res.status === 'OK' && res.valid === true,
        `${label} failed validation: ${JSON.stringify(res.diagnostics)}`,
      );
      assert(res.catalogHash === results.catalogHash, `${label} missing/mismatched top-level catalogHash`);
      assert(/^[0-9a-f]{64}$/.test(res.hashes.rawMachineHash), `${label} invalid rawMachineHash`);
      assert(/^[0-9a-f]{64}$/.test(res.hashes.machineHash), `${label} invalid machineHash`);
      assert(/^[0-9a-f]{64}$/.test(res.hashes.physicsHash), `${label} invalid physicsHash`);
      assert(
        Array.isArray(res.summary.initialCenterOfMassM) && res.summary.initialCenterOfMassM.length === 3,
        `${label} missing summary.initialCenterOfMassM`,
      );
      assert(
        typeof res.summary.maxDynamicRadiusM === 'number' && res.summary.maxDynamicRadiusM > 0,
        `${label} missing/invalid summary.maxDynamicRadiusM`,
      );
      assert(
        res.vmProbe && res.vmProbe.executedTicks === 10,
        `${label} Worker-side VM probe did not run 10 ticks: ${JSON.stringify(res.vmProbe)}`,
      );
      assert(/^[0-9a-f]{64}$/.test(res.vmProbe.stateDigestHex), `${label} invalid VM stateDigestHex`);
    };

    // 1. All 6 valid fixtures verified inside the real Web Worker
    assertValidFixtureWithWorkerVm('reference-rover', results.refRover);
    assert(
      results.refRover.summary.totalMassKg === 19.226,
      `Expected Reference Rover mass 19.226 kg, got ${results.refRover.summary.totalMassKg}`,
    );
    assert(
      results.refRover.summary.totalCostCr === 800,
      `Expected Reference Rover cost 800 cr, got ${results.refRover.summary.totalCostCr}`,
    );
    assert(results.refRover.summary.rigidBodyCount === 5, `Expected 5 bodies, got ${results.refRover.summary.rigidBodyCount}`);
    assert(results.refRover.summary.colliderCount === 11, `Expected 11 colliders, got ${results.refRover.summary.colliderCount}`);

    assertValidFixtureWithWorkerVm('walker-4leg', results.walker);

    assertValidFixtureWithWorkerVm('transformer-s1', results.transforming);
    assert(
      results.transforming.summary.colliderCount === results.transforming.summary.partCount + 4,
      `Expected +4 S1 slider colliders on transformer-s1, got ${results.transforming.summary.colliderCount} vs ${results.transforming.summary.partCount}`,
    );

    assertValidFixtureWithWorkerVm('gait-12joint-vm', results.gait12);

    assertValidFixtureWithWorkerVm('max-scale-128', results.maxScale);
    assert(results.maxScale.summary.partCount === 128, `Expected 128 parts, got ${results.maxScale.summary.partCount}`);
    assert(results.maxScale.summary.rigidBodyCount === 48, `Expected 48 rigid bodies, got ${results.maxScale.summary.rigidBodyCount}`);
    assert(results.maxScale.summary.movableJointCount === 47, `Expected 47 movable joints, got ${results.maxScale.summary.movableJointCount}`);
    assert(results.maxScale.summary.controllerInstructions === 1024, `Expected 1024 instructions, got ${results.maxScale.summary.controllerInstructions}`);
    assert(results.maxScale.vmProbe.instructionCount === 1024, `Expected 1024 VM probe instructions, got ${results.maxScale.vmProbe.instructionCount}`);
    assert(results.maxScale.elapsedMs < 1000, `Max-scale validate exceeded 1000ms budget: ${results.maxScale.elapsedMs}ms`);

    assertValidFixtureWithWorkerVm('boundary-valid', results.boundaryValid);

    // 2. Invalid JSON & protocol guard assertions
    assert(
      results.invalidDupKey.status === 'INVALID_INPUT' &&
        results.invalidDupKey.diagnostics.some((d) => d.code === 'JSON_DUPLICATE_KEY'),
      `Duplicate key was not rejected with JSON_DUPLICATE_KEY: ${JSON.stringify(results.invalidDupKey.diagnostics)}`,
    );
    assert(
      results.invalidSyntax.status === 'INVALID_INPUT' &&
        results.invalidSyntax.valid === false &&
        results.invalidSyntax.diagnostics.some((d) => d.code === 'JSON_PARSE_ERROR'),
      `Malformed JSON was not rejected with JSON_PARSE_ERROR: ${JSON.stringify(results.invalidSyntax.diagnostics)}`,
    );
    assert(
      results.invalidCatalogHash.status === 'INVALID_INPUT' &&
        results.invalidCatalogHash.diagnostics.some((d) => d.code === 'CATALOG_HASH_MISMATCH'),
      'Catalog hash mismatch was not detected',
    );
    assert(
      results.invalidRulesetStub.status === 'INVALID_INPUT' &&
        results.invalidRulesetStub.diagnostics.some((d) => d.code === 'RULESET_UNSUPPORTED'),
      `Unimplemented ruleset terrain-design-1 was not rejected with RULESET_UNSUPPORTED: ${JSON.stringify(results.invalidRulesetStub.diagnostics)}`,
    );
    assert(
      results.invalidRulesetUnknown.status === 'INVALID_INPUT' &&
        results.invalidRulesetUnknown.diagnostics.some((d) => d.code === 'RULESET_UNSUPPORTED'),
      `Unknown ruleset was not rejected with RULESET_UNSUPPORTED: ${JSON.stringify(results.invalidRulesetUnknown.diagnostics)}`,
    );

    // 3. Epoch / RunId exclusivity, stale discard & observable guard stats assertions (F-04)
    assert(results.guardStatsBefore !== null, 'window.__FORGE_P1_API__.getGuardStats() not available');
    assert(results.epoch2 === results.epoch1 + 1, `Expected workerEpoch ${results.epoch1 + 1}, got ${results.epoch2}`);
    assert(
      results.staleRunRes.discardedByMainGuard === true || results.staleRunRes.code === 'RUN_ALREADY_ACTIVE',
      `Superseded stale runId response was neither discarded nor rejected: ${JSON.stringify(results.staleRunRes)}`,
    );
    assert(
      results.activeRunRes.status === 'OK' && results.activeRunRes.runId === 'p1-e2e-active-run-2',
      'Active superseding runId did not complete cleanly',
    );
    assert(
      results.guardStatsAfterStaleRun.discardedStaleRunCount > results.guardStatsBefore.discardedStaleRunCount,
      `Expected discardedStaleRunCount to increase: before=${JSON.stringify(results.guardStatsBefore)}, after=${JSON.stringify(results.guardStatsAfterStaleRun)}`,
    );
    assert(results.staleEpochAttempt.timedOut === true && results.staleEpochAttempt.reason === 'STALE_EPOCH_NO_RESPONSE', 'Stale-epoch request unexpectedly received a response');
    assert(results.staleEpochGuardAccepted === false, 'Main-thread P1EpochRunGuard accepted a stale epoch-1 ValidationMessage');
    assert(
      results.guardStatsAfterStaleEpoch.discardedStaleEpochCount > results.guardStatsAfterStaleRun.discardedStaleEpochCount,
      `Expected discardedStaleEpochCount to increase: before=${JSON.stringify(results.guardStatsAfterStaleRun)}, after=${JSON.stringify(results.guardStatsAfterStaleEpoch)}`,
    );
    assert(
      results.postRestartRefRover.status === 'OK' && results.postRestartRefRover.workerEpoch === results.epoch2,
      'Post-restart validate failed',
    );
    assert(
      results.postRestartRefRover.hashes.physicsHash === results.refRover.hashes.physicsHash,
      'Post-restart physicsHash mismatch',
    );
    assert(
      results.postRestartRefRover.vmProbe?.stateDigestHex === results.refRover.vmProbe?.stateDigestHex,
      'Post-restart Worker VM stateDigestHex mismatch',
    );

    const report = {
      reportVersion: '1.1',
      suite: 'forge-arena-p1-browser',
      mode,
      generatedAtIso: new Date().toISOString(),
      environment: {
        chromiumExecutable: CHROMIUM_PATH,
        userAgent: results.ready1.userAgent,
        hardwareConcurrency: results.ready1.hardwareConcurrency,
        rapierVersion: results.ready1.rapierVersion,
        secureContext: isSecureContext,
        webglUsed: false,
        workerCountSpawned: workerUrls.length,
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
      },
      epochAndRunIdVerification: {
        initialEpoch: results.epoch1,
        restartedEpoch: results.epoch2,
        guardStatsBefore: results.guardStatsBefore,
        guardStatsAfterStaleRun: results.guardStatsAfterStaleRun,
        guardStatsAfterStaleEpoch: results.guardStatsAfterStaleEpoch,
        staleEpochNoResponse: results.staleEpochAttempt.timedOut === true,
        staleEpochDiscardAcknowledged: false,
        staleRunIdDiscardedByMainGuard:
          results.guardStatsAfterStaleRun.discardedStaleRunCount > results.guardStatsBefore.discardedStaleRunCount,
        activeRunIdAcceptedByMainGuard: results.activeRunRes.status === 'OK',
        postRestartHashMatch:
          results.postRestartRefRover.hashes.physicsHash === results.refRover.hashes.physicsHash,
        postRestartVmDigestMatch:
          results.postRestartRefRover.vmProbe?.stateDigestHex === results.refRover.vmProbe?.stateDigestHex,
      },
      fixtures: {
        referenceRover: {
          status: results.refRover.status,
          valid: results.refRover.valid,
          elapsedMs: results.refRover.elapsedMs,
          catalogHash: results.refRover.catalogHash,
          hashes: results.refRover.hashes,
          summary: results.refRover.summary,
          vmProbe: results.refRover.vmProbe,
        },
        walker: {
          status: results.walker.status,
          valid: results.walker.valid,
          elapsedMs: results.walker.elapsedMs,
          hashes: results.walker.hashes,
          summary: results.walker.summary,
          vmProbe: results.walker.vmProbe,
        },
        transforming: {
          status: results.transforming.status,
          valid: results.transforming.valid,
          elapsedMs: results.transforming.elapsedMs,
          hashes: results.transforming.hashes,
          summary: results.transforming.summary,
          vmProbe: results.transforming.vmProbe,
        },
        gait12JointVm: {
          status: results.gait12.status,
          valid: results.gait12.valid,
          elapsedMs: results.gait12.elapsedMs,
          hashes: results.gait12.hashes,
          summary: results.gait12.summary,
          vmProbe: results.gait12.vmProbe,
        },
        maxScale: {
          status: results.maxScale.status,
          valid: results.maxScale.valid,
          elapsedMs: results.maxScale.elapsedMs,
          hashes: results.maxScale.hashes,
          summary: results.maxScale.summary,
          vmProbe: results.maxScale.vmProbe,
        },
        boundaryValid: {
          status: results.boundaryValid.status,
          valid: results.boundaryValid.valid,
          elapsedMs: results.boundaryValid.elapsedMs,
          hashes: results.boundaryValid.hashes,
          summary: results.boundaryValid.summary,
          vmProbe: results.boundaryValid.vmProbe,
        },
        invalidInputs: {
          duplicateKeyCode: results.invalidDupKey.diagnostics[0]?.code ?? null,
          malformedSyntaxCode: results.invalidSyntax.diagnostics[0]?.code ?? null,
          catalogHashMismatchCode: results.invalidCatalogHash.diagnostics[0]?.code ?? null,
          rulesetStubUnsupportedCode: results.invalidRulesetStub.diagnostics[0]?.code ?? null,
          rulesetUnknownUnsupportedCode: results.invalidRulesetUnknown.diagnostics[0]?.code ?? null,
        },
      },
    };

    if (writeReport) {
      await fs.mkdir(path.dirname(reportOutPath), { recursive: true });
      await fs.writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`[P1 E2E] Saved report to ${reportOutPath}`);
    } else {
      console.log('[P1 E2E] Skipping docs/p1/browser-p1-report.json write (pass --write-report to update).');
    }

    console.log('\n=== FORGE ARENA P1 Browser Worker E2E Summary ===');
    console.log(`  Mode: ${mode} | SecureContext: ${isSecureContext} | Workers: ${workerUrls.length}`);
    console.log(
      `  Reference Rover: ${results.refRover.summary.totalMassKg} kg, ${results.refRover.summary.totalCostCr} cr (${results.refRover.elapsedMs.toFixed(2)} ms)`,
    );
    console.log(
      `  Walker (4-leg):  ${results.walker.summary.totalMassKg} kg, ${results.walker.summary.totalCostCr} cr (${results.walker.elapsedMs.toFixed(2)} ms)`,
    );
    console.log(
      `  Transforming S1: ${results.transforming.summary.totalMassKg} kg, ${results.transforming.summary.totalCostCr} cr (${results.transforming.elapsedMs.toFixed(2)} ms)`,
    );
    console.log(
      `  Gait 12-Joint:   ${results.gait12.summary.totalMassKg} kg, ${results.gait12.summary.totalCostCr} cr (${results.gait12.elapsedMs.toFixed(2)} ms)`,
    );
    console.log(
      `  Max-Scale 128:   ${results.maxScale.summary.partCount}p / ${results.maxScale.summary.rigidBodyCount}b / ${results.maxScale.summary.colliderCount}c (${results.maxScale.elapsedMs.toFixed(2)} ms)`,
    );
    console.log(
      `  Boundary Valid:  ${results.boundaryValid.summary.totalMassKg} kg, ${results.boundaryValid.summary.totalCostCr} cr (${results.boundaryValid.elapsedMs.toFixed(2)} ms)`,
    );
    console.log(
      `  Epoch/RunId:     epoch ${results.epoch1} -> ${results.epoch2}, guardStats=${JSON.stringify(results.guardStatsAfterStaleEpoch)}`,
    );
    console.log('[P1 E2E] ALL BROWSER P1 CHECKS PASSED.');
  } catch (err) {
    if (previewLogs.trim()) {
      console.error('[P1 E2E] Preview server logs:\n', previewLogs);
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
  console.error('[P1 E2E] FAILED:', err);
  process.exit(1);
});
