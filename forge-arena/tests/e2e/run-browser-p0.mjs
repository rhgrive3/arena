#!/usr/bin/env node
/**
 * FORGE ARENA — Browser P0 E2E Runner (Chromium + Playwright Core)
 *
 * 1. Builds apps/web (`npm run build:web`)
 * 2. Serves production bundle via `vite preview`
 * 3. Opens the page in real Chromium (`/usr/bin/chromium`)
 * 4. Runs the full P0 physics/conformance/perf suite inside the browser Web Worker (no WebGL)
 * 5. Verifies 0 console errors, 0 page errors, all required P0 gates PASS, JSON export works,
 *    and both Desktop (1280x800) and Mobile (390x844) layouts have zero horizontal overflow
 *    and >=44px touch targets.
 * 6. Writes the structured report to `docs/p0/browser-p0-report.json`.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const webDir = path.join(repoRoot, 'apps/web');
const viteBin = path.join(repoRoot, 'node_modules/vite/bin/vite.js');
const reportOutPath = path.join(repoRoot, 'docs/p0/browser-p0-report.json');
const localRuntimeDir = path.join(repoRoot, '.e2e-runtime');

const PREVIEW_BIND_HOST = '127.0.0.1';
const BROWSER_HOST = 'forge-arena.local';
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
  // Ensure no /tmp usage by redirecting TMPDIR into workspace runtime folder
  await fs.mkdir(localRuntimeDir, { recursive: true });
  const envWithLocalTmp = {
    ...process.env,
    TMPDIR: localRuntimeDir,
    XDG_CACHE_HOME: path.join(localRuntimeDir, 'cache'),
  };

  console.log('[E2E] Building apps/web via npm run build:web ...');
  const buildRes = spawnSync('npm', ['run', 'build:web'], {
    cwd: repoRoot,
    env: envWithLocalTmp,
    stdio: 'inherit',
  });
  if (buildRes.status !== 0) {
    throw new Error(`npm run build:web failed with exit code ${buildRes.status}`);
  }

  const previewPort = await getFreePort(PREVIEW_BIND_HOST);
  const localCheckUrl = `http://${PREVIEW_BIND_HOST}:${previewPort}/`;
  const browserUrl = `http://${BROWSER_HOST}:${previewPort}/`;

  console.log(`[E2E] Starting vite preview on ${localCheckUrl} ...`);
  const previewProc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', PREVIEW_BIND_HOST, '--port', String(previewPort), '--strictPort'],
    {
      cwd: webDir,
      env: envWithLocalTmp,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let previewLogs = '';
  previewProc.stdout.on('data', (chunk) => {
    previewLogs += chunk.toString();
  });
  previewProc.stderr.on('data', (chunk) => {
    previewLogs += chunk.toString();
  });

  let browser = null;
  try {
    await waitForServer(localCheckUrl, 20000);
    console.log(`[E2E] Preview server ready. Launching Chromium -> ${browserUrl} ...`);

    browser = await chromium.launch({
      executablePath: CHROMIUM_PATH,
      headless: true,
      env: envWithLocalTmp,
      downloadsPath: path.join(localRuntimeDir, 'downloads'),
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        `--host-resolver-rules=MAP ${BROWSER_HOST} ${PREVIEW_BIND_HOST}`,
      ],
    });

    const consoleErrors = [];
    const pageErrors = [];

    // ------------------------------------------------------------------------
    // 1. Desktop Viewport (1280x800): Full P0 Run + JSON Export + Layout Check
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

    await desktopPage.goto(browserUrl, { waitUntil: 'networkidle' });
    await desktopPage.waitForFunction(
      () => window.__FORGE_P0_STATE__ && (window.__FORGE_P0_STATE__.ready === true || window.__FORGE_P0_STATE__.lastError !== null),
      { timeout: 30000 },
    );
    const initState = await desktopPage.evaluate(() => window.__FORGE_P0_STATE__);
    assert(initState && initState.ready === true, `Worker failed to become ready: ${JSON.stringify(initState)}`);

    const desktopPreLayout = await checkLayout(desktopPage, 'desktop-1280x800-pre');
    assert(desktopPreLayout.horizontalOverflowPx === 0, `Desktop pre-run overflow: ${desktopPreLayout.horizontalOverflowPx}px`);
    assert(desktopPreLayout.minButtonHeight >= 44, `Desktop button height < 44px: ${desktopPreLayout.minButtonHeight}`);
    assert(desktopPreLayout.canvasCount === 0, 'Unexpected canvas element found (must be WebGL-independent)');

    console.log('[E2E] Desktop Worker READY. Running P0 suite ...');
    await desktopPage.click('#btn-run-p0');
    await desktopPage.waitForFunction(
      () => window.__FORGE_P0_REPORT__ !== null && window.__FORGE_P0_REPORT__ !== undefined,
      { timeout: 120000 },
    );

    const report = await desktopPage.evaluate(() => window.__FORGE_P0_REPORT__);
    assert(report && typeof report === 'object', 'window.__FORGE_P0_REPORT__ is missing');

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
    // 2. Mobile Viewport (390x844): Layout + Touch Targets + Post-Run Overflow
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
    const mobilePostLayout = await checkLayout(mobilePage, 'mobile-390x844-post');
    assert(mobilePostLayout.horizontalOverflowPx === 0, `Mobile post-run overflow: ${mobilePostLayout.horizontalOverflowPx}px`);
    assert(!mobilePostLayout.anyButtonClipped, 'Mobile post-run button clipped');

    await mobileCtx.close();

    // ------------------------------------------------------------------------
    // 3. Validate Gate Results & Write docs/p0/browser-p0-report.json
    // ------------------------------------------------------------------------
    const finalOutput = {
      ...report,
      e2eVerification: {
        verifiedAtIso: new Date().toISOString(),
        chromiumExecutable: CHROMIUM_PATH,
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

    await fs.mkdir(path.dirname(reportOutPath), { recursive: true });
    await fs.writeFile(reportOutPath, `${JSON.stringify(finalOutput, null, 2)}\n`, 'utf8');
    console.log(`[E2E] Saved report to ${reportOutPath}`);

    // Print gate table summary
    console.log('\n=== FORGE ARENA P0 Browser Gate Summary ===');
    for (const g of report.gates) {
      console.log(`  [${g.status.padEnd(7)}] ${g.id.padEnd(17)} (${g.durationMs.toFixed(1)} ms) - ${g.summary}`);
    }
    console.log(
      `\nOverall: ${report.status} | Required: ${report.summary.requiredPassed}/${report.summary.requiredGates} | Console errors: ${consoleErrors.length} | Page errors: ${pageErrors.length}`,
    );

    assert(consoleErrors.length === 0, `Console errors detected:\n${consoleErrors.join('\n')}`);
    assert(pageErrors.length === 0, `Page errors detected:\n${pageErrors.join('\n')}`);
    assert(report.status === 'OK', `P0 bench status is ${report.status}, expected OK`);
    assert(report.summary.allRequiredPassed === true, 'Not all required P0 gates passed on desktop');
    assert(mobileReport.summary.allRequiredPassed === true, 'Not all required P0 gates passed on mobile');

    console.log('[E2E] ALL BROWSER P0 CHECKS PASSED.');
  } catch (err) {
    if (previewLogs.trim()) {
      console.error('[E2E] Preview server logs:\n', previewLogs);
    }
    throw err;
  } finally {
    if (browser) {
      await browser.close();
    }
    previewProc.kill('SIGTERM');
    await fs.rm(localRuntimeDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
