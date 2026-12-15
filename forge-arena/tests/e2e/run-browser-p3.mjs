#!/usr/bin/env node
/**
 * FORGE ARENA — Browser P3 E2E Runner (Chromium + Playwright Core)
 *
 * Follows tests/e2e/run-browser-p1.mjs safe launch conventions:
 * - Real Chromium (`/usr/bin/chromium`), GPU/WebGL disabled (`--disable-gpu`, `--use-gl=disabled`)
 * - Short AF_UNIX-safe temp directory (`/tmp/fa-p3-e2e-XXXXXX`)
 * - Production bundle served via `vite preview` (default `--mode=integrated`)
 * - `window.isSecureContext === true` via `--unsafely-treat-insecure-origin-as-secure`
 *
 * Verifies inside the real integrated Browser Module Web Worker (`apps/web-worker/src/worker.ts`)
 * via `window.__FORGE_P3_API__`:
 * 1. `practice-01` & 5-course procedural generation (`seed=1`) determinism and hash stability
 * 2. CF01: 10 consecutive headless runs in the real browser Worker produce bit-identical
 *    `stateDigest`, `score`, and `replayHash`
 * 3. Replay v2 round-trip verification (`verifyReplay`) passes on valid replay bytes and
 *    rejects corrupted replay bytes (CF10)
 * 4. CF12: Fixed-course seed rejection returns clean error (both course generation & run)
 * 5. Honest provenance: asserts `officialPhysicsConnected === false` and
 *    `physicsBackend === 'P3_TYPED_FIXTURE'`
 * 6. Writes `docs/p3/browser-p3-report.json` when `--write-report` is passed.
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
const reportOutPath = path.join(repoRoot, 'docs/p3/browser-p3-report.json');

const PREVIEW_BIND_HOST = '127.0.0.1';
const BROWSER_HOST = process.env.FORGE_LOOPBACK==='1'?'127.0.0.1':'forge-arena.local';
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`P3 E2E Assertion Failed: ${message}`);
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
  const writeReport = process.argv.includes('--write-report');
  const skipBuild = process.argv.includes('--skip-build');
  const modeArg = process.argv.find((a) => a.startsWith('--mode='));
  const mode = modeArg ? modeArg.split('=')[1] : 'integrated';

  if (mode !== 'integrated') {
    throw new Error(
      `Unsupported mode "${mode}". Integrated P3 mode (--mode=integrated) is the default and only supported mode.`,
    );
  }

  // Short AF_UNIX-safe temp directory (< 107 bytes for Chromium SingletonSocket)
  const shortTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fa-p3-e2e-'));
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
      console.log('[P3 E2E] Building integrated apps/web via npm run build:web ...');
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

    console.log(`[P3 E2E] Starting vite preview (${mode} mode) on ${localCheckUrl} ...`);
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

    console.log(
      `[P3 E2E] Launching Chromium (${CHROMIUM_PATH}, WebGL disabled, secureContext=true) -> ${browserUrl}`,
    );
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
        console.error(`[p3 console.error] ${msg.text()}`);
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      console.error(`[p3 pageerror] ${err.message}`);
      pageErrors.push(err.message);
    });
    page.on('worker', (w) => {
      workerUrls.push(w.url());
    });

    await page.goto(browserUrl, { waitUntil: 'networkidle' });

    const isSecureContext = await page.evaluate(() => window.isSecureContext);
    assert(
      isSecureContext === true,
      `Expected window.isSecureContext === true, got ${String(isSecureContext)}`,
    );
    const canvasCount = await page.evaluate(() => document.querySelectorAll('canvas').length);
    assert(canvasCount === 0, `Expected 0 <canvas> elements (WebGL-independent), got ${canvasCount}`);

    // Wait for integrated Module Web Worker to reach READY and expose window.__FORGE_P3_API__
    await page.waitForFunction(
      () => Boolean(window.__FORGE_P0_STATE__?.ready === true && window.__FORGE_P3_API__),
      null,
      { timeout: 20000 },
    );

    const results = await page.evaluate(async () => {
      const api = window.__FORGE_P3_API__;
      const p0 = window.__FORGE_P0_STATE__;
      if (!api) throw new Error('window.__FORGE_P3_API__ not found on page');

      // 1. practice-01 & 5-course procedural generation (seed=1) determinism & hash stability
      const practiceA = await api.generateCourse({
        requestId: 'p3-e2e-practice-a',
        mode: 'practice',
        runId: null,
      });
      const practiceB = await api.generateCourse({
        requestId: 'p3-e2e-practice-b',
        mode: 'practice',
        runId: null,
      });

      const compSeed1A = await api.generateCourse({
        requestId: 'p3-e2e-comp-1a',
        mode: 'competition-set',
        seed: 1,
        runId: null,
      });
      const compSeed1B = await api.generateCourse({
        requestId: 'p3-e2e-comp-1b',
        mode: 'competition-set',
        seed: 1,
        runId: null,
      });

      const practiceBundle = practiceA.courses?.[0];
      if (!practiceBundle) {
        throw new Error(`practice-01 generation failed: ${JSON.stringify(practiceA)}`);
      }

      // 2. CF01: 10 consecutive headless runs in the real browser Worker
      // Uses 48-body / 47-joint max-scale fixture (speedMps: 10.0) so each run finishes
      // cleanly and produces a schema-valid Replay v2 buffer.
      const cf01Runs = [];
      let firstReplayBytes = null;
      let firstReplayHash = null;

      for (let i = 0; i < 10; i++) {
        const t0 = performance.now();
        const runRes = await api.runHeadless({
          requestId: `p3-e2e-cf01-req-${i + 1}`,
          runId: 'p3-e2e-cf01-deterministic',
          course: practiceBundle.course,
          courseHash: practiceBundle.courseHash,
          fixtureScenario: 'max-scale-48-160-47',
          fixtureOptions: { speedMps: 10.0 },
          recordReplay: true,
          recordTelemetry: i === 0,
        });
        const elapsedMs = performance.now() - t0;

        if (i === 0 && runRes.replayBytes instanceof Uint8Array) {
          firstReplayBytes = runRes.replayBytes;
          firstReplayHash = runRes.replayHash;
        }

        cf01Runs.push({
          runIndex: i + 1,
          status: runRes.status,
          error: runRes.error,
          elapsedMs,
          reason: runRes.result?.reason ?? null,
          ticks: runRes.result?.ticks ?? null,
          score: runRes.result?.score ?? null,
          stateDigest: runRes.result?.stateDigest ?? null,
          replayHash: runRes.replayHash ?? null,
          replayByteLength: runRes.replayBytes ? runRes.replayBytes.byteLength : 0,
          officialPhysicsConnected: runRes.result?.officialPhysicsConnected ?? null,
          physicsBackend: runRes.result?.physicsBackend ?? null,
          verified: runRes.result?.verified ?? null,
          physicsIntegrationStatus: runRes.physicsIntegrationStatus ?? null,
          telemetryCount: Array.isArray(runRes.telemetry) ? runRes.telemetry.length : 0,
          checkpointDigestCount: Array.isArray(runRes.checkpointDigests)
            ? runRes.checkpointDigests.length
            : 0,
        });
      }

      if (!firstReplayBytes) {
        throw new Error('First CF01 run did not return replayBytes');
      }

      // 3. Replay v2 round-trip verification (max-scale + clean-finish + CF10 corrupted)
      const verifyValid = await api.verifyReplay({
        requestId: 'p3-e2e-verify-valid',
        runId: 'p3-e2e-cf01-run-1',
        replayBytes: firstReplayBytes,
        expectedReplayHash: firstReplayHash,
      });

      const cleanFinishRun = await api.runHeadless({
        requestId: 'p3-e2e-clean-finish-run',
        runId: 'p3-e2e-clean-finish-replay',
        course: practiceBundle.course,
        courseHash: practiceBundle.courseHash,
        fixtureScenario: 'clean-finish',
        recordReplay: true,
        recordTelemetry: false,
      });
      if (!(cleanFinishRun.replayBytes instanceof Uint8Array)) {
        throw new Error(`clean-finish run did not return replayBytes: ${JSON.stringify(cleanFinishRun)}`);
      }
      const verifyCleanFinish = await api.verifyReplay({
        requestId: 'p3-e2e-verify-clean-finish',
        runId: 'p3-e2e-clean-finish-replay',
        replayBytes: cleanFinishRun.replayBytes,
        expectedReplayHash: cleanFinishRun.replayHash,
      });

      const corruptedFooter = new Uint8Array(firstReplayBytes);
      corruptedFooter[corruptedFooter.length - 1] ^= 0xff;
      const verifyCorruptedFooter = await api.verifyReplay({
        requestId: 'p3-e2e-verify-corrupt-footer',
        runId: 'p3-e2e-cf01-run-1',
        replayBytes: corruptedFooter,
      });

      const corruptedPayload = new Uint8Array(firstReplayBytes);
      const midIdx = Math.floor(corruptedPayload.length / 2);
      corruptedPayload[midIdx] ^= 0x5a;
      const verifyCorruptedPayload = await api.verifyReplay({
        requestId: 'p3-e2e-verify-corrupt-payload',
        runId: 'p3-e2e-cf01-run-1',
        replayBytes: corruptedPayload,
      });

      // 4. CF12: Fixed-course seed rejection (both course generation and headless run)
      const cf12PracticeGenReject = await api.generateCourse({
        requestId: 'p3-e2e-cf12-gen',
        mode: 'practice',
        seed: 1,
        runId: null,
      });

      const cf12FixedRunReject = await api.runHeadless({
        requestId: 'p3-e2e-cf12-run',
        runId: 'p3-e2e-cf12-run',
        course: practiceBundle.course,
        courseHash: practiceBundle.courseHash,
        seed: 42,
        fixtureScenario: 'clean-finish',
      });

      return {
        env: {
          workerEpoch: api.getEpoch(),
          rapierVersion: p0?.rapierVersion ?? 'unknown',
          userAgent: navigator.userAgent,
          hardwareConcurrency: navigator.hardwareConcurrency || 0,
        },
        practice: {
          statusA: practiceA.status,
          statusB: practiceB.status,
          courseId: practiceBundle.course.id,
          courseHashA: practiceA.courses?.[0]?.courseHash ?? null,
          courseHashB: practiceB.courses?.[0]?.courseHash ?? null,
        },
        competitionSeed1: {
          statusA: compSeed1A.status,
          statusB: compSeed1B.status,
          setHashA: compSeed1A.setHash,
          setHashB: compSeed1B.setHash,
          courseIdsA: (compSeed1A.courses ?? []).map((c) => c.course.id),
          courseHashesA: (compSeed1A.courses ?? []).map((c) => c.courseHash),
          courseHashesB: (compSeed1B.courses ?? []).map((c) => c.courseHash),
        },
        cf01Runs,
        replayVerification: {
          valid: {
            status: verifyValid.status,
            valid: verifyValid.valid,
            hashMatches: verifyValid.hashMatches,
            replayHash: verifyValid.replayHash,
            chunkCount: verifyValid.index?.seekTable?.length ?? 0,
            error: verifyValid.error,
          },
          cleanFinishValid: {
            status: verifyCleanFinish.status,
            valid: verifyCleanFinish.valid,
            hashMatches: verifyCleanFinish.hashMatches,
            replayHash: verifyCleanFinish.replayHash,
            chunkCount: verifyCleanFinish.index?.seekTable?.length ?? 0,
            error: verifyCleanFinish.error,
          },
          corruptedFooter: {
            status: verifyCorruptedFooter.status,
            valid: verifyCorruptedFooter.valid,
            error: verifyCorruptedFooter.error,
          },
          corruptedPayload: {
            status: verifyCorruptedPayload.status,
            valid: verifyCorruptedPayload.valid,
            error: verifyCorruptedPayload.error,
          },
        },
        cf12: {
          practiceGenReject: {
            status: cf12PracticeGenReject.status,
            error: cf12PracticeGenReject.error,
          },
          fixedRunReject: {
            status: cf12FixedRunReject.status,
            result: cf12FixedRunReject.result,
            error: cf12FixedRunReject.error,
          },
        },
      };
    });

    await context.close();

    // ========================================================================
    // Strict Assertions
    // ========================================================================
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join('; ')}`);
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join('; ')}`);
    assert(workerUrls.length >= 1, `Expected >= 1 Module Web Worker, got ${workerUrls.length}`);

    // 1. Course generation determinism & hash stability
    assert(
      results.practice.statusA === 'OK' && results.practice.statusB === 'OK',
      `practice-01 generation failed: ${JSON.stringify(results.practice)}`,
    );
    assert(
      results.practice.courseId === 'practice-01',
      `Expected practice-01, got ${results.practice.courseId}`,
    );
    assert(
      /^[0-9a-f]{64}$/.test(results.practice.courseHashA) &&
        results.practice.courseHashA === results.practice.courseHashB,
      `practice-01 hash unstable: ${results.practice.courseHashA} vs ${results.practice.courseHashB}`,
    );

    assert(
      results.competitionSeed1.statusA === 'OK' && results.competitionSeed1.statusB === 'OK',
      `competition-set seed=1 generation failed: ${JSON.stringify(results.competitionSeed1)}`,
    );
    assert(
      results.competitionSeed1.courseIdsA.length === 5,
      `Expected 5 competition courses, got ${results.competitionSeed1.courseIdsA.length}`,
    );
    assert(
      /^[0-9a-f]{64}$/.test(results.competitionSeed1.setHashA) &&
        results.competitionSeed1.setHashA === results.competitionSeed1.setHashB,
      `competition-set setHash unstable: ${results.competitionSeed1.setHashA} vs ${results.competitionSeed1.setHashB}`,
    );
    assert(
      JSON.stringify(results.competitionSeed1.courseHashesA) ===
        JSON.stringify(results.competitionSeed1.courseHashesB),
      'competition-set per-course hashes diverged across calls',
    );

    // 2. CF01: 10 consecutive headless runs bit-identical + 5. Honest provenance
    assert(results.cf01Runs.length === 10, `Expected 10 CF01 runs, got ${results.cf01Runs.length}`);
    const refRun = results.cf01Runs[0];
    assert(
      refRun.status === 'OK' && refRun.reason === 'FINISHED',
      `Reference CF01 run did not finish cleanly: ${JSON.stringify(refRun)}`,
    );
    assert(/^[0-9a-f]{64}$/.test(refRun.stateDigest), `Invalid stateDigest: ${refRun.stateDigest}`);
    assert(/^[0-9a-f]{64}$/.test(refRun.replayHash), `Invalid replayHash: ${refRun.replayHash}`);
    assert(typeof refRun.score === 'number' && refRun.score > 0, `Invalid score: ${refRun.score}`);

    for (const runItem of results.cf01Runs) {
      assert(runItem.status === 'OK', `Run ${runItem.runIndex} failed: ${runItem.error}`);
      assert(
        runItem.stateDigest === refRun.stateDigest,
        `CF01 stateDigest mismatch on run ${runItem.runIndex}: ${runItem.stateDigest} !== ${refRun.stateDigest}`,
      );
      assert(
        runItem.score === refRun.score,
        `CF01 score mismatch on run ${runItem.runIndex}: ${runItem.score} !== ${refRun.score}`,
      );
      assert(
        runItem.replayHash === refRun.replayHash,
        `CF01 replayHash mismatch on run ${runItem.runIndex}: ${runItem.replayHash} !== ${refRun.replayHash}`,
      );
      assert(
        runItem.ticks === refRun.ticks,
        `CF01 ticks mismatch on run ${runItem.runIndex}: ${runItem.ticks} !== ${refRun.ticks}`,
      );
      // 5. Honest provenance checks
      assert(
        runItem.officialPhysicsConnected === false,
        `Expected officialPhysicsConnected === false, got ${String(runItem.officialPhysicsConnected)}`,
      );
      assert(
        runItem.physicsBackend === 'P3_TYPED_FIXTURE',
        `Expected physicsBackend === 'P3_TYPED_FIXTURE', got ${String(runItem.physicsBackend)}`,
      );
      assert(
        runItem.verified === false,
        `Expected verified === false in V1, got ${String(runItem.verified)}`,
      );
      assert(
        runItem.physicsIntegrationStatus?.p2Connected === false &&
          runItem.physicsIntegrationStatus?.mode === 'TYPED_FIXTURE_DECOUPLED',
        `Unexpected physicsIntegrationStatus: ${JSON.stringify(runItem.physicsIntegrationStatus)}`,
      );
    }

    // 3. Replay v2 round-trip & CF10 corruption detection
    assert(
      results.replayVerification.valid.status === 'OK' &&
        results.replayVerification.valid.valid === true &&
        results.replayVerification.valid.hashMatches === true &&
        results.replayVerification.valid.chunkCount > 0,
      `Valid Replay v2 failed verification: ${JSON.stringify(results.replayVerification.valid)}`,
    );
    assert(
      results.replayVerification.cleanFinishValid.status === 'OK' &&
        results.replayVerification.cleanFinishValid.valid === true &&
        results.replayVerification.cleanFinishValid.hashMatches === true &&
        results.replayVerification.cleanFinishValid.chunkCount > 0,
      `clean-finish Replay v2 failed verification: ${JSON.stringify(results.replayVerification.cleanFinishValid)}`,
    );
    assert(
      results.replayVerification.corruptedFooter.status === 'INVALID_INPUT' &&
        results.replayVerification.corruptedFooter.valid === false &&
        results.replayVerification.corruptedFooter.error !== null,
      `Corrupted footer replay was not rejected: ${JSON.stringify(results.replayVerification.corruptedFooter)}`,
    );
    assert(
      results.replayVerification.corruptedPayload.status === 'INVALID_INPUT' &&
        results.replayVerification.corruptedPayload.valid === false &&
        results.replayVerification.corruptedPayload.error !== null,
      `Corrupted payload replay was not rejected: ${JSON.stringify(results.replayVerification.corruptedPayload)}`,
    );

    // 4. CF12: Fixed-course seed rejection
    assert(
      results.cf12.practiceGenReject.status === 'INVALID_INPUT' &&
        typeof results.cf12.practiceGenReject.error === 'string' &&
        results.cf12.practiceGenReject.error.includes('must not receive a seed'),
      `CF12 practice generation seed rejection failed: ${JSON.stringify(results.cf12.practiceGenReject)}`,
    );
    assert(
      results.cf12.fixedRunReject.status === 'INVALID_INPUT' &&
        results.cf12.fixedRunReject.result === null &&
        typeof results.cf12.fixedRunReject.error === 'string' &&
        results.cf12.fixedRunReject.error.includes('must not receive a seed'),
      `CF12 fixed run seed rejection failed: ${JSON.stringify(results.cf12.fixedRunReject)}`,
    );

    const avgRunMs =
      results.cf01Runs.reduce((acc, r) => acc + r.elapsedMs, 0) / results.cf01Runs.length;

    const report = {
      reportVersion: '1.0',
      suite: 'forge-arena-p3-browser',
      mode,
      generatedAtIso: new Date().toISOString(),
      environment: {
        chromiumExecutable: CHROMIUM_PATH,
        userAgent: results.env.userAgent,
        hardwareConcurrency: results.env.hardwareConcurrency,
        rapierVersion: results.env.rapierVersion,
        workerEpoch: results.env.workerEpoch,
        secureContext: isSecureContext,
        webglUsed: false,
        workerCountSpawned: workerUrls.length,
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
      },
      provenance: {
        officialPhysicsConnected: refRun.officialPhysicsConnected,
        physicsBackend: refRun.physicsBackend,
        verified: refRun.verified,
        physicsIntegrationStatus: refRun.physicsIntegrationStatus,
      },
      courseGeneration: {
        practice01Hash: results.practice.courseHashA,
        practice01Deterministic: results.practice.courseHashA === results.practice.courseHashB,
        competitionSeed1SetHash: results.competitionSeed1.setHashA,
        competitionSeed1Deterministic:
          results.competitionSeed1.setHashA === results.competitionSeed1.setHashB,
        competitionSeed1CourseIds: results.competitionSeed1.courseIdsA,
        competitionSeed1CourseHashes: results.competitionSeed1.courseHashesA,
      },
      cf01Determinism: {
        consecutiveRuns: results.cf01Runs.length,
        allBitIdentical: true,
        reason: refRun.reason,
        ticks: refRun.ticks,
        score: refRun.score,
        stateDigest: refRun.stateDigest,
        replayHash: refRun.replayHash,
        replayByteLength: refRun.replayByteLength,
        avgRunElapsedMs: Number(avgRunMs.toFixed(2)),
      },
      replayVerification: results.replayVerification,
      cf12FixedCourseSeedRejection: results.cf12,
    };

    if (writeReport) {
      await fs.mkdir(path.dirname(reportOutPath), { recursive: true });
      await fs.writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`[P3 E2E] Saved report to ${reportOutPath}`);
    } else {
      console.log(
        '[P3 E2E] Skipping docs/p3/browser-p3-report.json write (pass --write-report to update).',
      );
    }

    console.log('\n=== FORGE ARENA P3 Browser Worker E2E Summary ===');
    console.log(
      `  Mode: ${mode} | SecureContext: ${isSecureContext} | Workers: ${workerUrls.length}`,
    );
    console.log(`  practice-01 hash:       ${results.practice.courseHashA}`);
    console.log(`  seed=1 5-course setHash: ${results.competitionSeed1.setHashA}`);
    console.log(
      `  CF01 (10x runs):        IDENTICAL | reason=${refRun.reason} ticks=${refRun.ticks} score=${refRun.score.toFixed(6)} (${avgRunMs.toFixed(2)} ms/run)`,
    );
    console.log(
      `  Replay v2 verify:       valid=${results.replayVerification.valid.valid} (${refRun.replayByteLength} B) | corruptFooter=${results.replayVerification.corruptedFooter.error?.code} | corruptPayload=${results.replayVerification.corruptedPayload.error?.code}`,
    );
    console.log(
      `  CF12 seed rejection:    gen=${results.cf12.practiceGenReject.status}, run=${results.cf12.fixedRunReject.status}`,
    );
    console.log(
      `  Provenance:             officialPhysicsConnected=${refRun.officialPhysicsConnected}, physicsBackend=${refRun.physicsBackend}`,
    );
    console.log('[P3 E2E] ALL BROWSER P3 CHECKS PASSED.');
  } catch (err) {
    if (previewLogs.trim()) {
      console.error('[P3 E2E] Preview server logs:\n', previewLogs);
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
  console.error('[P3 E2E] FAILED:', err);
  process.exit(1);
});
