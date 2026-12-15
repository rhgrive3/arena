#!/usr/bin/env node
/**
 * FORGE ARENA — Browser P0 E2E Runner (Chromium + Playwright Core)
 *
 * 1. Builds apps/web (`npm run build:web`) unless `--skip-build` is passed
 * 2. Serves production bundle via `vite preview`
 * 3. Opens the page in real Chromium (`/usr/bin/chromium`) with GPU/WebGL disabled,
 *    a short AF_UNIX-safe temp directory (< 107 bytes for SingletonSocket), and
 *    `--unsafely-treat-insecure-origin-as-secure` so `window.isSecureContext === true`
 * 4. Verifies:
 *    - Real Module Web Worker execution (no Node-side scoring, zero WebGL)
 *    - Worker restart (`workerEpoch` increment 1 -> 2)
 *    - Cooperative mid-run Abort (`HOST_ABORT`) and recovery
 *    - Live Worker <-> Main transferable snapshot transfer & recycle (`snapshotsRecycled >= 1`)
 *    - Full P0 suite (15/15 required gates PASS including PROBE_WORKER_POOL, PROBE_ANGVEL_CLAMP,
 *      CF01 stateDigest v1, and live non-null wasmMemoryBytes)
 *    - JSON download export
 *    - Desktop (1280x800) & Mobile (390x844, touch tap) layouts: 0px horizontal overflow and
 *      both minButtonWidth >= 44px AND minButtonHeight >= 44px
 * 5. Writes `docs/p0/browser-p0-report.json` ONLY when `--write-report` is explicitly passed.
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
const reportOutPath = path.join(repoRoot, 'docs/p0/browser-p0-report.json');

const PREVIEW_BIND_HOST = '127.0.0.1';
const BROWSER_HOST = process.env.FORGE_LOOPBACK==='1'?'127.0.0.1':'forge-arena.local';
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`E2E Assertion Failed: ${message}`);
  }
}

async function getFreePort(host) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 4173;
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

async function checkLayout(page, label) {
  return page.evaluate((viewportLabel) => {
    const docEl = document.documentElement;
    const innerWidth = window.innerWidth;
    const scrollWidth = docEl.scrollWidth;
    const bodyScrollWidth = document.body.scrollWidth;
    const horizontalOverflowPx = Math.max(0, Math.max(scrollWidth, bodyScrollWidth) - innerWidth);

    const buttons = Array.from(document.querySelectorAll('button')).map((btn) => {
      const rect = btn.getBoundingClientRect();
      return {
        id: btn.id || btn.textContent?.trim() || 'button',
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
        left: Math.round(rect.left * 100) / 100,
        right: Math.round(rect.right * 100) / 100,
        clippedRight: rect.right > innerWidth + 1,
      };
    });

    const minButtonHeight = buttons.reduce((acc, b) => Math.min(acc, b.height), Infinity);
    const minButtonWidth = buttons.reduce((acc, b) => Math.min(acc, b.width), Infinity);
    const anyButtonClipped = buttons.some((b) => b.clippedRight || b.left < -1);
    const canvasCount = document.querySelectorAll('canvas').length;

    return {
      label: viewportLabel,
      innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth,
      bodyScrollWidth,
      horizontalOverflowPx,
      minButtonHeight,
      minButtonWidth,
      anyButtonClipped,
      canvasCount,
      buttons,
    };
  }, label);
}

async function run() {
  const skipBuild = process.argv.includes('--skip-build');
  const writeReport = process.argv.includes('--write-report');

  // Use a short temp directory under os.tmpdir() (e.g. /tmp/fa-e2e-XXXXXX, ~18 bytes)
  // so Chromium's SingletonSocket path stays well under Linux's 107-byte AF_UNIX sun_path limit.
  const shortTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fa-e2e-'));
  const cacheDir = path.join(shortTmpDir, 'c');
  const downloadsDir = path.join(shortTmpDir, 'd');
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(downloadsDir, { recursive: true });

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
      console.log('[E2E] Building apps/web via npm run build:web ...');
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
    const localCheckUrl = `http://${PREVIEW_BIND_HOST}:${previewPort}/`;
    const browserOrigin = `http://${BROWSER_HOST}:${previewPort}`;
    const browserUrl = `${browserOrigin}/diagnostics.html`;

    console.log(`[E2E] Starting vite preview on ${localCheckUrl} ...`);
    previewProc = spawn(
      process.execPath,
      [viteBin, 'preview', '--host', PREVIEW_BIND_HOST, '--port', String(previewPort), '--strictPort'],
      {
        cwd: webDir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    previewProc.stdout.on('data', (chunk) => {
      previewLogs += chunk.toString();
    });
    previewProc.stderr.on('data', (chunk) => {
      previewLogs += chunk.toString();
    });

    await waitForServer(localCheckUrl, 20000);
    console.log(`[E2E] Preview server ready. Launching Chromium (WebGL disabled, secureContext enabled) -> ${browserUrl} ...`);

    browser = await chromium.launch({
      executablePath: CHROMIUM_PATH,
      headless: true,
      env: childEnv,
      downloadsPath: downloadsDir,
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

    const consoleErrors = [];
    const pageErrors = [];
    const workerUrls = [];

    // ------------------------------------------------------------------------
    // 1. Desktop Viewport (1280x800): Worker Restart, Abort, Full P0 Run, JSON Export, Layout
    // ------------------------------------------------------------------------
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
    });
    const desktopPage = await desktopCtx.newPage();
    desktopPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error(`[desktop console.error] ${msg.text()}`);
        consoleErrors.push(`[desktop] ${msg.text()}`);
      }
    });
    desktopPage.on('pageerror', (err) => {
      console.error(`[desktop pageerror] ${err.message}`);
      pageErrors.push(`[desktop] ${err.message}`);
    });
    desktopPage.on('worker', (w) => {
      workerUrls.push(w.url());
    });

    await desktopPage.goto(browserUrl, { waitUntil: 'networkidle' });
    await desktopPage.waitForFunction(
      () => window.__FORGE_P0_STATE__ && (window.__FORGE_P0_STATE__.ready === true || window.__FORGE_P0_STATE__.lastError !== null),
      { timeout: 30000 },
    );
    const initState = await desktopPage.evaluate(() => window.__FORGE_P0_STATE__);
    assert(initState && initState.ready === true, `Worker failed to become ready: ${JSON.stringify(initState)}`);
    assert(workerUrls.length >= 1, 'Expected at least 1 real Module Web Worker');

    const isSecureContext = await desktopPage.evaluate(() => window.isSecureContext);
    assert(isSecureContext === true, `Expected window.isSecureContext === true, got ${String(isSecureContext)}`);

    const desktopPreLayout = await checkLayout(desktopPage, 'desktop-1280x800-pre');
    assert(desktopPreLayout.horizontalOverflowPx === 0, `Desktop pre-run overflow: ${desktopPreLayout.horizontalOverflowPx}px`);
    assert(desktopPreLayout.minButtonHeight >= 44, `Desktop button height < 44px: ${desktopPreLayout.minButtonHeight}`);
    assert(desktopPreLayout.minButtonWidth >= 44, `Desktop button width < 44px: ${desktopPreLayout.minButtonWidth}`);
    assert(desktopPreLayout.canvasCount === 0, 'Unexpected canvas element found (must be WebGL-independent)');

    // 1a. Verify Worker Restart increments workerEpoch (1 -> 2) and recovers READY
    const epochBefore = initState.workerEpoch;
    await desktopPage.click('#btn-restart-worker');
    await desktopPage.waitForFunction(
      (prevEpoch) =>
        window.__FORGE_P0_STATE__ &&
        window.__FORGE_P0_STATE__.ready === true &&
        window.__FORGE_P0_STATE__.workerEpoch > prevEpoch,
      epochBefore,
      { timeout: 30000 },
    );
    const restartedState = await desktopPage.evaluate(() => window.__FORGE_P0_STATE__);
    assert(
      restartedState.workerEpoch === epochBefore + 1,
      `Expected workerEpoch ${epochBefore + 1} after restart, got ${restartedState.workerEpoch}`,
    );

    // 1b. Verify cooperative mid-run Abort interrupts suite with HOST_ABORT
    console.log('[E2E] Testing cooperative mid-run Abort...');
    await desktopPage.click('#btn-run-p0');
    await desktopPage.waitForFunction(
      () => window.__FORGE_P0_STATE__ && window.__FORGE_P0_STATE__.running === true,
      { timeout: 10000 },
    );
    await desktopPage.click('#btn-abort-p0');
    await desktopPage.waitForFunction(
      () => window.__FORGE_P0_REPORT__ !== null && window.__FORGE_P0_REPORT__ !== undefined,
      { timeout: 30000 },
    );
    const abortedReport = await desktopPage.evaluate(() => window.__FORGE_P0_REPORT__);
    assert(
      abortedReport && abortedReport.status === 'HOST_ABORT',
      `Expected aborted run status HOST_ABORT, got ${String(abortedReport?.status)}`,
    );
    console.log(`[E2E] Cooperative Abort verified: status=${abortedReport.status} (${abortedReport.summary.notRun} gates skipped).`);

    // 1c. Run full P0 suite on Desktop
    console.log('[E2E] Desktop Worker READY. Running full P0 suite ...');
    await desktopPage.click('#btn-run-p0');
    await desktopPage.waitForFunction(
      () => window.__FORGE_P0_REPORT__ !== null && window.__FORGE_P0_REPORT__ !== undefined,
      { timeout: 120000 },
    );

    const report = await desktopPage.evaluate(() => window.__FORGE_P0_REPORT__);
    assert(report && typeof report === 'object', 'window.__FORGE_P0_REPORT__ is missing');

    const desktopPostState = await desktopPage.evaluate(() => window.__FORGE_P0_STATE__);
    assert(
      desktopPostState && desktopPostState.snapshotsRecycled >= 1,
      `Expected desktop snapshotsRecycled >= 1, got ${JSON.stringify(desktopPostState)}`,
    );
    assert(
      desktopPostState.snapshotsRecycled === desktopPostState.snapshotsReceived,
      `Desktop snapshot recycle mismatch: received=${desktopPostState.snapshotsReceived}, recycled=${desktopPostState.snapshotsRecycled}`,
    );

    const desktopPostLayout = await checkLayout(desktopPage, 'desktop-1280x800-post');
    assert(desktopPostLayout.horizontalOverflowPx === 0, `Desktop post-run overflow: ${desktopPostLayout.horizontalOverflowPx}px`);
    assert(!desktopPostLayout.anyButtonClipped, 'Desktop button clipped outside viewport');

    // Verify JSON download button is enabled and produces valid downloadable JSON
    const downloadBtnDisabled = await desktopPage.isDisabled('#btn-download-json');
    assert(!downloadBtnDisabled, 'Download JSON button remained disabled after run');

    const [download] = await Promise.all([
      desktopPage.waitForEvent('download', { timeout: 10000 }),
      desktopPage.click('#btn-download-json'),
    ]);
    const downloadMode = 'browser-download-event';
    const downloadedFilename = download.suggestedFilename();
    assert(downloadedFilename.endsWith('.json'), `Unexpected downloaded filename: ${downloadedFilename}`);
    const downloadStream = await download.createReadStream();
    assert(downloadStream !== null, 'Download stream unavailable');
    const chunks = [];
    for await (const chunk of downloadStream) {
      chunks.push(Buffer.from(chunk));
    }
    const downloadedJson = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert(downloadedJson.runId === report.runId, 'Downloaded JSON runId mismatch');
    assert(Array.isArray(downloadedJson.gates) && downloadedJson.gates.length === report.gates.length, 'Downloaded JSON gates mismatch');

    await desktopCtx.close();

    // ------------------------------------------------------------------------
    // 2. Mobile Viewport (390x844): Layout + Touch Targets + Tap + Post-Run Overflow
    // ------------------------------------------------------------------------
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobilePage = await mobileCtx.newPage();
    mobilePage.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error(`[mobile console.error] ${msg.text()}`);
        consoleErrors.push(`[mobile] ${msg.text()}`);
      }
    });
    mobilePage.on('pageerror', (err) => {
      console.error(`[mobile pageerror] ${err.message}`);
      pageErrors.push(`[mobile] ${err.message}`);
    });

    await mobilePage.goto(browserUrl, { waitUntil: 'networkidle' });
    await mobilePage.waitForFunction(
      () => window.__FORGE_P0_STATE__ && (window.__FORGE_P0_STATE__.ready === true || window.__FORGE_P0_STATE__.lastError !== null),
      { timeout: 30000 },
    );
    const mobileInitState = await mobilePage.evaluate(() => window.__FORGE_P0_STATE__);
    assert(mobileInitState && mobileInitState.ready === true, `Mobile worker failed to become ready: ${JSON.stringify(mobileInitState)}`);

    const mobilePreLayout = await checkLayout(mobilePage, 'mobile-390x844-pre');
    assert(mobilePreLayout.horizontalOverflowPx === 0, `Mobile pre-run overflow: ${mobilePreLayout.horizontalOverflowPx}px`);
    assert(mobilePreLayout.minButtonHeight >= 44, `Mobile button height < 44px: ${mobilePreLayout.minButtonHeight}`);
    assert(mobilePreLayout.minButtonWidth >= 44, `Mobile button width < 44px: ${mobilePreLayout.minButtonWidth}`);
    assert(!mobilePreLayout.anyButtonClipped, 'Mobile pre-run button clipped');

    console.log('[E2E] Mobile Worker READY. Running P0 suite on 390x844 viewport ...');
    await mobilePage.tap('#btn-run-p0');
    await mobilePage.waitForFunction(
      () => window.__FORGE_P0_REPORT__ !== null && window.__FORGE_P0_REPORT__ !== undefined,
      { timeout: 120000 },
    );

    const mobileReport = await mobilePage.evaluate(() => window.__FORGE_P0_REPORT__);
    const mobilePostState = await mobilePage.evaluate(() => window.__FORGE_P0_STATE__);
    assert(
      mobilePostState && mobilePostState.snapshotsRecycled >= 1,
      `Expected mobile snapshotsRecycled >= 1, got ${JSON.stringify(mobilePostState)}`,
    );

    const mobilePostLayout = await checkLayout(mobilePage, 'mobile-390x844-post');
    assert(mobilePostLayout.horizontalOverflowPx === 0, `Mobile post-run overflow: ${mobilePostLayout.horizontalOverflowPx}px`);
    assert(!mobilePostLayout.anyButtonClipped, 'Mobile post-run button clipped');

    await mobileCtx.close();

    // ------------------------------------------------------------------------
    // 3. Validate Gate Results & Optionally Write docs/p0/browser-p0-report.json
    // ------------------------------------------------------------------------
    const finalOutput = {
      ...report,
      e2eVerification: {
        verifiedAtIso: new Date().toISOString(),
        chromiumExecutable: CHROMIUM_PATH,
        secureContext: isSecureContext,
        workerRestartVerified: true,
        cooperativeAbortVerified: true,
        snapshotsRecycledDesktop: desktopPostState.snapshotsRecycled,
        snapshotsRecycledMobile: mobilePostState.snapshotsRecycled,
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
        downloadVerified: true,
        downloadMode,
        downloadedFilename,
        desktopViewport: {
          width: 1280,
          height: 800,
          preRunOverflowPx: desktopPreLayout.horizontalOverflowPx,
          postRunOverflowPx: desktopPostLayout.horizontalOverflowPx,
          minButtonHeightPx: desktopPreLayout.minButtonHeight,
          minButtonWidthPx: desktopPreLayout.minButtonWidth,
          canvasCount: desktopPreLayout.canvasCount,
        },
        mobileViewport: {
          width: 390,
          height: 844,
          preRunOverflowPx: mobilePreLayout.horizontalOverflowPx,
          postRunOverflowPx: mobilePostLayout.horizontalOverflowPx,
          minButtonHeightPx: mobilePreLayout.minButtonHeight,
          minButtonWidthPx: mobilePreLayout.minButtonWidth,
          mobileAllRequiredPassed: mobileReport.summary.allRequiredPassed,
        },
      },
    };

    if (writeReport) {
      await fs.mkdir(path.dirname(reportOutPath), { recursive: true });
      await fs.writeFile(reportOutPath, `${JSON.stringify(finalOutput, null, 2)}\n`, 'utf8');
      console.log(`[E2E] Saved report to ${reportOutPath}`);
    } else {
      console.log('[E2E] Skipping docs/p0/browser-p0-report.json write (pass --write-report to update).');
    }

    // Print gate table summary
    console.log('\n=== FORGE ARENA P0 Browser Gate Summary ===');
    for (const g of report.gates) {
      console.log(`  [${g.status.padEnd(7)}] ${g.id.padEnd(20)} (${g.durationMs.toFixed(1)} ms) - ${g.summary}`);
    }
    console.log(
      `\nOverall: ${report.status} | Required: ${report.summary.requiredPassed}/${report.summary.requiredGates} | Snapshots recycled: desktop=${desktopPostState.snapshotsRecycled}, mobile=${mobilePostState.snapshotsRecycled} | WASM mem: ${report.performance.wasmMemoryBytes} B | Console errors: ${consoleErrors.length} | Page errors: ${pageErrors.length}`,
    );

    assert(consoleErrors.length === 0, `Console errors detected:\n${consoleErrors.join('\n')}`);
    assert(pageErrors.length === 0, `Page errors detected:\n${pageErrors.join('\n')}`);
    assert(report.status === 'OK', `P0 bench status is ${report.status}, expected OK`);
    assert(report.summary.allRequiredPassed === true, 'Not all required P0 gates passed on desktop');
    assert(mobileReport.summary.allRequiredPassed === true, 'Not all required P0 gates passed on mobile');
    assert(
      report.gates.some((g) => g.id === 'PROBE_WORKER_POOL' && g.status === 'PASS'),
      'Expected PROBE_WORKER_POOL gate PASS',
    );
    assert(
      report.gates.some((g) => g.id === 'PROBE_ANGVEL_CLAMP' && g.status === 'PASS'),
      'Expected PROBE_ANGVEL_CLAMP gate PASS',
    );
    assert(
      typeof report.performance.wasmMemoryBytes === 'number' &&
        Number.isFinite(report.performance.wasmMemoryBytes) &&
        report.performance.wasmMemoryBytes > 0,
      `Expected live positive wasmMemoryBytes, got ${String(report.performance.wasmMemoryBytes)}`,
    );

    console.log('[E2E] ALL BROWSER P0 CHECKS PASSED.');
  } catch (err) {
    if (previewLogs.trim()) {
      console.error('[E2E] Preview server logs:\n', previewLogs);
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
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
