#!/usr/bin/env node
/**
 * FORGE ARENA v1.3 — P4/P5 Hardened Real Browser E2E Runner (Chromium + WebGL2 SwiftShader)
 *
 * Implements Round 1 Audit Fixes (A-M01, A-M04, A-M05, C-3, C-14) with ZERO test weakening:
 * 1. Honest initial bundle budget (A-M04): zero `three-vendor`/3D requests during initial `/` load,
 *    zero `<link rel="modulepreload">` for 3D chunks in `dist/diagnostics.html`, true initial UI gzip <= 250 KiB,
 *    total compressed transfer <= 3 MiB.
 * 2. Full 7 screens x 5 viewports = 35 layout audit combinations (A-M01, C-3):
 *    (`home`, `garage`, `lab`, `arena`, `analysis`, `ranking`, `spec`) x
 *    (`360x640`, `390x844`, `768x1024`, `1024x768`, `1280x800`) — 0px overflow, >= 44x44px buttons, 0 clipped.
 * 3. Hardened GARAGE, ARENA, LAB, ANALYSIS, RANKING, SPEC journey with ZERO silent skips (C-3):
 *    - WebGL2 non-blank canvas verification on BOTH `#garage` and `#arena`.
 *    - Real `WEBGL_lose_context` (`loseContext()` -> `restoreContext()`) recovery + post-restore non-blank canvas check.
 *    - ARENA playback/seek HUD delta assertion, ghost toggle & desktop K<=4 vs mobile K<=2 cap,
 *      `.forgerp2` Replay v2 download (`FRGRPL2\0` 8-byte magic) + CRC32-verified re-import.
 *    - ANALYSIS SVG chart + mandatory event jump cursor update + raw JSONL export.
 * 4. Expanded 20x mount/unmount leak test across `#garage`, `#arena`, and `#lab` (C-14).
 * 5. Honest SwiftShader GPU timer labeling (`gpuTimerMode: "SWIFTSHADER_SOFTWARE_EMULATED"`, `hardwareGpuTimeMs: null`) (A-M05).
 *
 * Usage:
 *   node tests/e2e/run-browser-p4p5.mjs [--skip-build] [--write-report]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  DEFAULT_BROWSER_HOST,
  DEFAULT_CHROMIUM_PATH,
  DEFAULT_LAZY_3D_PHYSICS_PATTERNS,
  DEFAULT_PREVIEW_BIND_HOST,
  REQUIRED_VIEWPORTS,
  TRANSFER_BUDGETS,
  assertE2E,
  assertNonBlankWebGLCanvas,
  auditViewportLayout,
  buildP4P5GateReport,
  createNetworkTransferAuditor,
  createShortTmpDir,
  inspectRuntimeCapabilities,
  launchSafeChromium,
  startVitePreview,
  verifyDistIndexHtmlNo3dPreload,
} from './p4p5-e2e-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const distDir = path.join(repoRoot, 'apps/web/dist');
const distIndexHtmlPath = path.join(distDir, 'diagnostics.html');
const distAssetsDir = path.join(distDir, 'assets');
const reportOutPath = path.join(repoRoot, 'docs/p4p5/browser-p4p5-report.json');

const ALL_7_ROUTES = ['home', 'garage', 'lab', 'arena', 'analysis', 'ranking', 'spec'];
const REPLAY_V2_MAGIC = [0x46, 0x52, 0x47, 0x52, 0x50, 0x4c, 0x32, 0x00]; // "FRGRPL2\0" (canonical replay-v2.ts)

/**
 * Cross-check gzipped asset sizes directly in `apps/web/dist/assets/`.
 */
async function measureDistAssetBudgets() {
  const entries = await fs.readdir(distAssetsDir);
  const assets = [];
  for (const name of entries) {
    const full = path.join(distAssetsDir, name);
    const stat = await fs.stat(full);
    if (!stat.isFile()) continue;
    const raw = await fs.readFile(full);
    const gzipBytes = zlib.gzipSync(raw, { level: 6 }).length;
    const isLazy3dOrPhysics = DEFAULT_LAZY_3D_PHYSICS_PATTERNS.some((re) => re.test(name));
    assets.push({
      name,
      rawBytes: raw.byteLength,
      gzipBytes,
      isLazy3dOrPhysics,
    });
  }
  const initialUiGzipBytes = assets
    .filter((a) => !a.isLazy3dOrPhysics)
    .reduce((sum, a) => sum + a.gzipBytes, 0);
  const totalGzipBytes = assets.reduce((sum, a) => sum + a.gzipBytes, 0);
  return {
    assets,
    initialUiGzipBytes,
    initialUiGzipKiB: Number((initialUiGzipBytes / 1024).toFixed(2)),
    totalGzipBytes,
    totalGzipMiB: Number((totalGzipBytes / (1024 * 1024)).toFixed(3)),
  };
}

async function waitForDownloadBytes(page, triggerAction, timeoutMs = 15000) {
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: timeoutMs }),
    triggerAction(),
  ]);
  const suggestedFilename = download.suggestedFilename();
  const dlPath = await download.path();
  assertE2E(Boolean(dlPath), `Download path unavailable for ${suggestedFilename}`);
  const bytes = await fs.readFile(dlPath);
  return { suggestedFilename, bytes };
}

async function run() {
  const writeReport = process.argv.includes('--write-report');
  const skipBuild = process.argv.includes('--skip-build');

  const tmpInfo = await createShortTmpDir('fa-p4p5-');
  let preview = null;
  let browserSession = null;

  const consoleErrors = [];
  const pageErrors = [];
  const automatedGates = {};

  try {
    if (!skipBuild) {
      console.log('[P4/P5 E2E] Building apps/web via npm run build:web ...');
      const buildRes = spawnSync('npm', ['run', 'build:web'], {
        cwd: repoRoot,
        env: tmpInfo.childEnv,
        stdio: 'inherit',
      });
      if (buildRes.status !== 0) {
        throw new Error(`npm run build:web failed with exit code ${buildRes.status}`);
      }
    }

    // =========================================================================
    // 0. Static dist/diagnostics.html No-3D-Modulepreload Check (A-M04)
    // =========================================================================
    const preloadAudit = await verifyDistIndexHtmlNo3dPreload(distIndexHtmlPath);
    assertE2E(
      preloadAudit.passed,
      `dist/diagnostics.html contains forbidden 3D modulepreload link(s): ${preloadAudit.forbidden3dPreloads.join(', ')}`,
    );
    const distAudit = await measureDistAssetBudgets();
    console.log(
      `[P4/P5 E2E] dist/diagnostics.html preload check PASS (0 3D preloads); dist/assets gzip: initialUi=${distAudit.initialUiGzipKiB} KiB, total=${distAudit.totalGzipMiB} MiB`,
    );

    preview = await startVitePreview({
      repoRoot,
      childEnv: tmpInfo.childEnv,
      bindHost: DEFAULT_PREVIEW_BIND_HOST,
      browserHost: DEFAULT_BROWSER_HOST,
    });
    console.log(
      `[P4/P5 E2E] vite preview listening at ${preview.localCheckUrl} (origin ${preview.browserOrigin})`,
    );

    browserSession = await launchSafeChromium({
      browserOrigin: preview.browserOrigin,
      browserHost: DEFAULT_BROWSER_HOST,
      previewBindHost: DEFAULT_PREVIEW_BIND_HOST,
      executablePath: DEFAULT_CHROMIUM_PATH,
      tmpInfo,
      headless: true,
    });

    const context = await browserSession.browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error(`[p4p5 console.error] ${msg.text()}`);
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      console.error(`[p4p5 pageerror] ${err.message}`);
      pageErrors.push(err.message);
    });

    const networkAuditor = await createNetworkTransferAuditor(page, {
      targetOrigin: preview.browserOrigin,
      distDir,
      initialUiMaxBytes: TRANSFER_BUDGETS.initialUiMaxBytes,
      totalMaxBytes: TRANSFER_BUDGETS.totalMaxBytes,
    });

    // =========================================================================
    // 1. Initial `/` (HOME) Load Checks (A-M04)
    // =========================================================================
    console.log(`[P4/P5 E2E] Loading initial HOME at ${preview.browserUrl} ...`);
    await page.goto(new URL('diagnostics.html?fixture=1', preview.browserUrl).href, { waitUntil: 'networkidle' });

    await page.waitForFunction(
      () => Boolean(window.__FORGE_P4P5_API__ && window.__FORGE_P0_STATE__?.ready === true),
      null,
      { timeout: 25000 },
    );

    const runtimeCaps = await inspectRuntimeCapabilities(page);
    assertE2E(
      runtimeCaps.isSecureContext === true,
      `Expected window.isSecureContext === true, got ${runtimeCaps.isSecureContext}`,
    );
    assertE2E(
      runtimeCaps.webgl2Available === true,
      `Expected WebGL2 SwiftShader available, got webgl2Available=${runtimeCaps.webgl2Available}`,
    );

    const initialCanvasCount = await page.locator('canvas').count();
    assertE2E(
      initialCanvasCount === 0,
      `Expected 0 <canvas> elements on initial '/', got ${initialCanvasCount}`,
    );

    const getHeaderWebglPillText = () =>
      page.evaluate(() => {
        const direct = document.getElementById('webgl-status-pill');
        if (direct) return (direct.textContent || '').trim();
        const pills = Array.from(document.querySelectorAll('.top-bar .status-cluster .meta-pill'));
        const webglPill = pills.find((el) => /WebGL/i.test(el.textContent || ''));
        return webglPill ? (webglPill.textContent || '').trim() : null;
      });

    const initialWebglPill = await getHeaderWebglPillText();
    assertE2E(
      initialWebglPill !== null && initialWebglPill.includes('WebGL 非使用'),
      `Expected header WebGL pill to show "WebGL 非使用" on initial '/', got ${JSON.stringify(initialWebglPill)}`,
    );

    const runtimeStatus = await page.evaluate(() => window.__FORGE_P4P5_API__.getRuntimeStatus());
    assertE2E(
      runtimeStatus.runtimeMode === 'TYPED_FIXTURE_ISOLATED',
      `Expected runtimeMode === 'TYPED_FIXTURE_ISOLATED', got ${runtimeStatus.runtimeMode}`,
    );
    assertE2E(
      runtimeStatus.p2p3IntegrationGate === 'NOT_RUN' &&
        runtimeStatus.realDeviceIosGate === 'NOT_RUN' &&
        runtimeStatus.realDeviceAndroidGate === 'NOT_RUN',
      `Expected NOT_RUN runtime gates, got ${JSON.stringify(runtimeStatus)}`,
    );

    // Honest initial transfer audit: ZERO 3D chunks on '/', true initial UI gzip <= 250 KiB
    const initialTransferSnapshot = await networkAuditor.evaluate();
    console.log(
      `[P4/P5 E2E] Initial '/' transfer: initialUi=${initialTransferSnapshot.initialUiKiB} KiB (<= 250 KiB), initial3dChunks=${initialTransferSnapshot.initial3dChunkCount}, initialPhysicsChunks=${initialTransferSnapshot.initialPhysicsChunkCount}`,
    );
    assertE2E(
      initialTransferSnapshot.zeroInitial3dChunks,
      `Forbidden 3D chunks fetched on initial '/': ${JSON.stringify(initialTransferSnapshot.initial3dChunks)}`,
    );
    assertE2E(
      initialTransferSnapshot.initialUiWithinBudget,
      `Initial UI transfer exceeded 250 KiB: ${initialTransferSnapshot.issues.join('; ')}`,
    );
    networkAuditor.setPhase('interactive');

    automatedGates.distIndexNo3dPreload = 'PASS';
    automatedGates.initialHomeZeroCanvas = 'PASS';
    automatedGates.initialZero3dChunks = 'PASS';
    automatedGates.initialTransferBudget250KiB = 'PASS';
    automatedGates.runtimeStatusHonestNotRun = 'PASS';

    // =========================================================================
    // 2. Full 7 Screens x 5 Viewports = 35 Combinations Layout Audit (A-M01, C-3)
    // =========================================================================
    console.log('[P4/P5 E2E] Running 7 screens x 5 viewports (35 combinations) layout audit ...');
    const matrixEntries = [];
    const perScreenSummary = {};
    let totalMatrixIssues = 0;

    for (const route of ALL_7_ROUTES) {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.click(`#nav-tab-${route}`);
      if (route === 'garage' || route === 'arena') {
        await page.waitForSelector('canvas', { state: 'visible', timeout: 20000 });
        await page.waitForTimeout(250);
      } else {
        await page.waitForTimeout(200);
      }

      const screenViewports = [];
      for (const vp of REQUIRED_VIEWPORTS) {
        const res = await auditViewportLayout(page, vp, {
          minTouchTargetPx: 44,
          settleMs: 100,
        });
        screenViewports.push(res);
        matrixEntries.push({
          screen: route,
          viewport: res.viewport,
          passed: res.passed,
          horizontalOverflowPx: res.horizontalOverflowPx,
          totalVisibleButtons: res.totalVisibleButtons,
          undersizedButtonCount: res.undersizedButtons.length,
          clippedButtonCount: res.clippedButtons.length,
          issues: res.issues,
        });
        totalMatrixIssues += res.issues.length;
        assertE2E(
          res.passed,
          `Layout audit failed on screen "${route}" @ ${vp.name} (${vp.width}x${vp.height}): ${JSON.stringify({
            issues: res.issues,
            undersized: res.undersizedButtons.slice(0, 5),
            clipped: res.clippedButtons.slice(0, 5),
          })}`,
        );
      }
      perScreenSummary[route] = {
        passed: screenViewports.every((v) => v.passed),
        checkedViewports: screenViewports.length,
      };
    }

    assertE2E(
      matrixEntries.length === 35,
      `Expected 35 screen x viewport layout entries, got ${matrixEntries.length}`,
    );
    console.log('[P4/P5 E2E] 7x5 (35/35) layout audit matrix PASS (0px overflow, >=44px buttons, 0 clipped)');
    automatedGates.viewportLayout7x5Matrix = 'PASS';

    // =========================================================================
    // 3. Desktop (1280x800) Hardened E2E User Journey (Zero Silent Skips)
    // =========================================================================
    await page.setViewportSize({ width: 1280, height: 800 });

    // --- 3A. GARAGE + WebGL Context-Lost Recovery (C-3) ---
    console.log('[P4/P5 E2E] Testing GARAGE (WebGL2 pixels, Worker validate, controls, WebGL context-loss recovery) ...');
    await page.click('#nav-tab-garage');
    await page.waitForSelector('canvas', { state: 'visible', timeout: 20000 });
    await page.waitForTimeout(300);

    const garageCanvasSample = await assertNonBlankWebGLCanvas(page, {
      selector: 'canvas',
      sampleGrid: 48,
      minNonBlackRatio: 0.02,
      minUniqueColorBuckets: 4,
      minLumaStdDev: 1.5,
      settleFrames: 5,
    });
    const garageWebglPill = await getHeaderWebglPillText();
    assertE2E(
      garageWebglPill !== null && /WebGL2/i.test(garageWebglPill),
      `Expected header WebGL pill to switch to "WebGL2" on #garage, got ${JSON.stringify(garageWebglPill)}`,
    );
    console.log(
      `[P4/P5 E2E] GARAGE WebGL2 canvas verified (header pill="${garageWebglPill}"): nonBlackRatio=${garageCanvasSample.nonBlackRatio}, colorBuckets=${garageCanvasSample.uniqueColorBuckets}, lumaStdDev=${garageCanvasSample.lumaStdDev}`,
    );

    // Worker validation: VALID on Reference Rover
    await page.getByRole('button', { name: '検証 (Validate)' }).click();
    await page.waitForFunction(
      () => {
        const badge = document.querySelector('[data-testid="garage-validation-badge"]');
        return badge && /VALID|合格/i.test(badge.textContent || '');
      },
      null,
      { timeout: 15000 },
    );

    // Invalid duplicate-key JSON -> INVALID_INPUT / JSON_DUPLICATE_KEY
    const textarea = page.locator('textarea[aria-label="machine.json ソースエディタ"]');
    const validRoverJson = await textarea.inputValue();
    await textarea.fill('{"schemaVersion":"1.0","schemaVersion":"1.0"}');
    await page.getByRole('button', { name: '検証 (Validate)' }).click();
    await page.waitForFunction(
      () => {
        const badge = document.querySelector('[data-testid="garage-validation-badge"]');
        const diag = document.querySelector('.garage-diag-list');
        return (
          badge &&
          /INVALID|不合格|ERROR/i.test(badge.textContent || '') &&
          diag &&
          /JSON_DUPLICATE_KEY|INVALID_INPUT/i.test(diag.textContent || '')
        );
      },
      null,
      { timeout: 15000 },
    );

    // Restore Reference Rover & re-validate
    await textarea.fill(validRoverJson);
    await page.getByRole('button', { name: '検証 (Validate)' }).click();
    await page.waitForFunction(
      () => {
        const badge = document.querySelector('[data-testid="garage-validation-badge"]');
        return badge && /VALID|合格/i.test(badge.textContent || '');
      },
      null,
      { timeout: 15000 },
    );

    // Hard assertions (zero silent skips): exploded slider, collision toggle, part selection
    const explodedSlider = page.locator('input[aria-label*="分解表示スライダー"]');
    assertE2E((await explodedSlider.count()) === 1, 'GARAGE exploded slider missing');
    await explodedSlider.fill('45');
    await explodedSlider.dispatchEvent('input');
    const garageTextAfterExplode = await page.locator('#route-outlet').innerText();
    assertE2E(
      garageTextAfterExplode.includes('45%'),
      'GARAGE exploded slider did not update displayed percentage to 45%',
    );

    const collisionBtn = page.getByRole('button', { name: '衝突形状デバッグ' });
    assertE2E((await collisionBtn.count()) === 1, 'GARAGE collision debug button missing');
    const colPressedBefore = await collisionBtn.getAttribute('aria-pressed');
    await collisionBtn.click();
    const colPressedAfter = await collisionBtn.getAttribute('aria-pressed');
    assertE2E(
      colPressedBefore !== colPressedAfter,
      `GARAGE collision debug toggle did not flip aria-pressed (${colPressedBefore} -> ${colPressedAfter})`,
    );

    const chassisPartBtn = page.locator('[data-view="garage"] button', { hasText: 'chassis' }).first();
    assertE2E((await chassisPartBtn.count()) === 1, 'GARAGE part selection button for "chassis" missing');
    await chassisPartBtn.click();
    await page.waitForTimeout(100);
    const garageTextAfterPart = await page.locator('#route-outlet').innerText();
    assertE2E(
      /chassis/i.test(garageTextAfterPart) && /kg/i.test(garageTextAfterPart),
      'GARAGE part selection did not display part telemetry (chassis / kg)',
    );

    // WebGL Context-Lost Recovery Test (WEBGL_lose_context loseContext -> restoreContext)
    console.log('[P4/P5 E2E] Triggering real WEBGL_lose_context loseContext() -> restoreContext() on GARAGE ...');
    const ctxLossResult = await page.evaluate(async () => {
      const canvas = document.querySelector('canvas');
      if (!canvas) throw new Error('Canvas not found for context-loss test');
      const gl = canvas.getContext('webgl2');
      if (!gl) throw new Error('WebGL2 context not retrievable from canvas');
      const ext = gl.getExtension('WEBGL_lose_context');
      if (!ext) throw new Error('WEBGL_lose_context extension unavailable');

      const before = window.__FORGE_P4P5_API__.getViewportLeakStats();
      ext.loseContext();
      await new Promise((r) => setTimeout(r, 150));
      const duringLost = window.__FORGE_P4P5_API__.getViewportLeakStats();
      const activeOverlayEl = document.querySelector('.fa-context-loss-overlay:not([hidden])');
      const overlayVisibleDuringLoss = Boolean(activeOverlayEl);
      const overlayPositionDuringLoss = activeOverlayEl
        ? window.getComputedStyle(activeOverlayEl).position
        : null;
      const overlayPreservesSpectatorMessage = Boolean(
        activeOverlayEl &&
          activeOverlayEl.querySelector('strong') &&
          !(activeOverlayEl.textContent || '').includes('初期化不可'),
      );

      ext.restoreContext();
      await new Promise((r) => setTimeout(r, 250));
      const afterRestore = window.__FORGE_P4P5_API__.getViewportLeakStats();
      const overlayHiddenAfterRestore = !document.querySelector(
        '.fa-context-loss-overlay:not([hidden])',
      );

      return {
        beforeLost: before.contextLostCount,
        duringLost: duringLost.contextLostCount,
        afterRestored: afterRestore.contextRestoredCount,
        overlayVisibleDuringLoss,
        overlayPositionDuringLoss,
        overlayPreservesSpectatorMessage,
        overlayHiddenAfterRestore,
      };
    });
    assertE2E(
      ctxLossResult.duringLost >= ctxLossResult.beforeLost + 1,
      `Expected contextLostCount to increment on loseContext(), got ${JSON.stringify(ctxLossResult)}`,
    );
    assertE2E(
      ctxLossResult.afterRestored >= 1,
      `Expected contextRestoredCount >= 1 after restoreContext(), got ${JSON.stringify(ctxLossResult)}`,
    );
    assertE2E(
      ctxLossResult.overlayVisibleDuringLoss === true,
      `Expected spectator-paused context-loss overlay (.fa-context-loss-overlay) visible during loseContext(), got ${JSON.stringify(ctxLossResult)}`,
    );
    assertE2E(
      ctxLossResult.overlayPositionDuringLoss === 'absolute',
      `Expected .fa-context-loss-overlay to have computed position === 'absolute' (styled overlay) during context loss, got ${JSON.stringify(ctxLossResult)}`,
    );
    assertE2E(
      ctxLossResult.overlayPreservesSpectatorMessage === true,
      `Expected context-loss overlay to preserve structured spectator-paused message (not overwritten by fatal error), got ${JSON.stringify(ctxLossResult)}`,
    );
    assertE2E(
      ctxLossResult.overlayHiddenAfterRestore === true,
      `Expected context-loss overlay hidden after restoreContext(), got ${JSON.stringify(ctxLossResult)}`,
    );
    const garageCanvasAfterRestore = await assertNonBlankWebGLCanvas(page, {
      selector: 'canvas',
      sampleGrid: 48,
      minNonBlackRatio: 0.02,
      minUniqueColorBuckets: 4,
      minLumaStdDev: 1.5,
      settleFrames: 5,
    });
    console.log(
      `[P4/P5 E2E] WebGL context-loss recovery PASS (lost=${ctxLossResult.duringLost}, restored=${ctxLossResult.afterRestored}, postRestoreBuckets=${garageCanvasAfterRestore.uniqueColorBuckets})`,
    );

    automatedGates.garageJourneyAndWebGL2 = 'PASS';
    automatedGates.webglContextLossRecovery = 'PASS';

    // --- 3B. ARENA (WebGL2 pixels, 2 runs, seek HUD delta, ghost toggle + K<=4/K<=2 cap, FRGRPL2 export + re-import) ---
    console.log('[P4/P5 E2E] Testing ARENA (WebGL2 pixels, 2 runs, seek delta, ghost K cap, FRGRPL2 replay round-trip) ...');
    await page.click('#nav-tab-arena');
    await page.waitForSelector('canvas', { state: 'visible', timeout: 20000 });
    await page.waitForTimeout(350);

    const arenaCanvasSample = await assertNonBlankWebGLCanvas(page, {
      selector: 'canvas',
      sampleGrid: 48,
      minNonBlackRatio: 0.02,
      minUniqueColorBuckets: 4,
      minLumaStdDev: 1.5,
      settleFrames: 5,
    });
    console.log(
      `[P4/P5 E2E] ARENA WebGL2 canvas verified: nonBlackRatio=${arenaCanvasSample.nonBlackRatio}, colorBuckets=${arenaCanvasSample.uniqueColorBuckets}, lumaStdDev=${arenaCanvasSample.lumaStdDev}`,
    );

    const arenaText = await page.locator('#route-outlet').innerText();
    assertE2E(
      /TYPED FIXTURE|NOT_RUN|フィクスチャ/i.test(arenaText),
      'ARENA must visibly display TYPED FIXTURE MODE / NOT_RUN notice',
    );

    // Enqueue 4 runs so 3 ghosts can be enabled on desktop (K<=4) and pruned to 2 on mobile (K<=2)
    // v1.4 defaults to live observation and does not record replay unless requested.
    assertE2E(await page.getByRole('checkbox', { name: 'リアルタイム観戦', exact: true }).isChecked(), 'ARENA must default to live');
    assertE2E(!(await page.getByRole('checkbox', { name: 'リプレイ保存', exact: true }).isChecked()), 'Replay must be opt-in');
    await page.getByRole('checkbox', { name: 'リアルタイム観戦', exact: true }).uncheck();
    await page.getByRole('checkbox', { name: 'リプレイ保存', exact: true }).check();
    const enqueueBtn = page.getByRole('button', { name: '現在機体をキューに追加' });
    await enqueueBtn.click();
    await enqueueBtn.click();
    await enqueueBtn.click();
    await enqueueBtn.click();
    await page.getByRole('button', { name: '順次走行を実行' }).click();
    await page.waitForFunction(
      () => {
        const st = window.__FORGE_P4P5_API__?.getStoreState();
        return Boolean(st && Array.isArray(st.runs) && st.runs.length >= 4);
      },
      null,
      { timeout: 30000 },
    );

    // Verify playback/seek actually changes HUD/tick text
    const seekSlider = page.locator('input[aria-label="タイムラインシーク"]');
    assertE2E((await seekSlider.count()) === 1, 'ARENA seek slider missing');
    const maxTickAttr = Number(await seekSlider.getAttribute('max')) || 120;
    await seekSlider.fill('0');
    await seekSlider.dispatchEvent('input');
    await page.waitForTimeout(100);
    const hudBeforeSeek = await page.locator('#route-outlet').innerText();

    const targetSeekTick = String(Math.max(10, Math.floor(maxTickAttr * 0.5)));
    await seekSlider.fill(targetSeekTick);
    await seekSlider.dispatchEvent('input');
    await page.waitForTimeout(100);
    const hudAfterSeek = await page.locator('#route-outlet').innerText();
    assertE2E(
      hudBeforeSeek !== hudAfterSeek,
      `ARENA seek slider change (0 -> ${targetSeekTick}) did not update HUD/tick text`,
    );

    // Playback toggle
    const playPauseBtn = page.locator('#route-outlet button').filter({ hasText: /^(再生|一時停止)$/ }).first();
    assertE2E((await playPauseBtn.count()) === 1, 'ARENA play/pause button missing');
    const labelBeforePlay = await playPauseBtn.innerText();
    await playPauseBtn.click();
    await page.waitForTimeout(120);
    const labelAfterPlay = await playPauseBtn.innerText();
    assertE2E(labelBeforePlay !== labelAfterPlay, 'ARENA play/pause button did not toggle state');
    await playPauseBtn.click(); // pause again

    // Camera switcher (verify active button class switches)
    const camBtns = page.locator('#route-outlet button', { hasText: 'カメラ:' });
    assertE2E((await camBtns.count()) >= 2, 'Expected >= 2 camera switcher buttons in ARENA');
    await camBtns.nth(1).click();
    await page.waitForTimeout(80);
    const cam0Class = (await camBtns.nth(0).getAttribute('class')) || '';
    const cam1Class = (await camBtns.nth(1).getAttribute('class')) || '';
    assertE2E(
      cam1Class.includes('btn-primary') && !cam0Class.includes('btn-primary'),
      `ARENA camera switcher did not activate clicked camera button: cam0=${cam0Class}, cam1=${cam1Class}`,
    );

    // Ghost overlay toggle + Desktop K<=4 (enable 3 ghosts) -> Mobile K<=2 pruning (3 -> 2)
    const desktopArenaText = await page.locator('#route-outlet').innerText();
    assertE2E(
      desktopArenaText.includes('K<=4'),
      'ARENA desktop viewport (1280x800) must display ghost cap K<=4',
    );
    for (let g = 0; g < 3; g++) {
      const nextGhostOn = page.locator('#route-outlet button', { hasText: 'ゴーストON' }).first();
      assertE2E((await nextGhostOn.count()) === 1, `Expected ゴーストON button #${g + 1} on desktop`);
      await nextGhostOn.click();
      await page.waitForTimeout(80);
    }
    const desktopGhostOffCount = await page.locator('#route-outlet button', { hasText: 'ゴーストOFF' }).count();
    assertE2E(
      desktopGhostOffCount === 3,
      `Expected 3 active ghosts on desktop (K<=4), got ${desktopGhostOffCount}`,
    );

    // Resize to mobile (390x844) and verify mobile ghost cap K<=2 prunes 3 -> 2
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(200);
    const mobileArenaText = await page.locator('#route-outlet').innerText();
    assertE2E(
      mobileArenaText.includes('K<=2'),
      'ARENA mobile viewport (390x844) must display ghost cap K<=2',
    );
    const mobileGhostOffCount = await page.locator('#route-outlet button', { hasText: 'ゴーストOFF' }).count();
    assertE2E(
      mobileGhostOffCount === 2,
      `Expected mobile resize (390x844) to prune ghosts from 3 to 2, got ${mobileGhostOffCount}`,
    );
    // Restore desktop viewport
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(150);

    // Result JSON export
    const arenaExport = await waitForDownloadBytes(page, () =>
      page.getByRole('button', { name: 'Result JSON 出力' }).click(),
    );
    const exportedResultJson = JSON.parse(arenaExport.bytes.toString('utf8'));
    assertE2E(
      exportedResultJson.verified === false,
      `Expected exported Result JSON verified === false, got ${exportedResultJson.verified}`,
    );

    // Replay v2 (.forgerp2) export -> verify exact 8-byte FRGRPL2\0 magic -> re-import cleanly
    const replayExport = await waitForDownloadBytes(page, () =>
      page.getByRole('button', { name: 'Replay v2 出力 (.forgerp2)' }).click(),
    );
    assertE2E(
      replayExport.bytes.length >= 32 &&
        REPLAY_V2_MAGIC.every((b, idx) => replayExport.bytes[idx] === b),
      `Expected Replay v2 (.forgerp2) to start with canonical 8-byte FRGRPL2\\0 magic, got [${Array.from(replayExport.bytes.subarray(0, 8)).map((x) => x.toString(16)).join(', ')}]`,
    );
    const replayFileInput = page.locator('#route-outlet input[type="file"][accept*=".forgerp2"]').first();
    assertE2E((await replayFileInput.count()) === 1, 'ARENA Replay v2 file input missing');
    await replayFileInput.setInputFiles({
      name: replayExport.suggestedFilename || 'e2e-test.forgerp2',
      mimeType: 'application/octet-stream',
      buffer: replayExport.bytes,
    });
    await page.waitForFunction(
      () => {
        const txt = document.getElementById('route-outlet')?.innerText || '';
        return /FRGRPL2.*CRC32検証済み/i.test(txt);
      },
      null,
      { timeout: 10000 },
    );

    automatedGates.arenaJourneyWebGL2AndReplayFrgrpl2 = 'PASS';

    // --- 3C. LAB ---
    console.log('[P4/P5 E2E] Testing LAB (4 modes, manual practice slider/brake exclusivity, blur neutralize) ...');
    await page.click('#nav-tab-lab');
    await page.waitForTimeout(250);

    const labText = await page.locator('#route-outlet').innerText();
    assertE2E(labText.includes('正式ランキング対象外'), 'LAB must display "正式ランキング対象外" notice');
    for (const modeKeyword of ['平地', '登坂', '段差', '耐久']) {
      assertE2E(labText.includes(modeKeyword), `LAB missing expected mode label "${modeKeyword}"`);
    }

    const driveSlider = page.locator('input[aria-label$="signed drive"]').first();
    assertE2E((await driveSlider.count()) === 1, 'Expected manual actuator drive slider in LAB');
    await driveSlider.fill('0.75');
    await driveSlider.dispatchEvent('input');
    assertE2E(Number(await driveSlider.inputValue()) > 0.5, 'Manual drive slider did not accept 0.75');

    const brakeBtn = page.locator('#route-outlet button', { hasText: 'ブレーキ:' }).first();
    assertE2E((await brakeBtn.count()) === 1, 'Expected manual brake toggle button in LAB');
    await brakeBtn.click();
    assertE2E(
      Number(await driveSlider.inputValue()) === 0,
      'Enabling brake must reset signed drive slider to 0 (mutual exclusion)',
    );
    assertE2E((await brakeBtn.innerText()).includes('ON'), 'Brake toggle button did not switch to ON');

    await driveSlider.fill('-0.6');
    await driveSlider.dispatchEvent('input');
    assertE2E((await brakeBtn.innerText()).includes('OFF'), 'Moving drive slider must turn brake OFF');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(100);
    assertE2E(Number(await driveSlider.inputValue()) === 0, 'Window blur must neutralize drive slider to 0');

    automatedGates.labModesAndManualSafety = 'PASS';

    // --- 3D. ANALYSIS (Zero silent skips on event jump) ---
    console.log('[P4/P5 E2E] Testing ANALYSIS (SVG chart, mandatory event jump cursor update, JSONL export) ...');
    await page.click('#nav-tab-analysis');
    await page.waitForTimeout(250);

    const svgCount = await page.locator('#route-outlet svg').count();
    assertE2E(svgCount >= 1, `Expected >= 1 SVG telemetry chart in ANALYSIS, got ${svgCount}`);

    const eventButtons = page.locator('#route-outlet .analysis-events-list button');
    const eventBtnCount = await eventButtons.count();
    assertE2E(eventBtnCount >= 1, `Expected >= 1 event jump button in ANALYSIS, got ${eventBtnCount}`);
    const analysisBeforeJump = await page.locator('#route-outlet').innerText();
    await eventButtons.last().click();
    await page.waitForTimeout(100);
    const analysisAfterJump = await page.locator('#route-outlet').innerText();
    // Clicking an event button must keep telemetry cursor valid (and change text if jumping to a different tick)
    assertE2E(
      analysisAfterJump.length > 0 && (analysisBeforeJump !== analysisAfterJump || eventBtnCount === 1),
      'ANALYSIS event jump button click did not update cursor summary',
    );

    const jsonlDownload = await waitForDownloadBytes(page, () =>
      page.getByRole('button', { name: '生テレメトリ JSONL 出力 (非集約)' }).click(),
    );
    const jsonlLines = jsonlDownload.bytes
      .toString('utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assertE2E(jsonlLines.length >= 1, 'Expected non-empty JSONL telemetry export from ANALYSIS');
    JSON.parse(jsonlLines[0]);

    automatedGates.analysisChartsEventJumpAndExport = 'PASS';

    // --- 3E. RANKING ---
    console.log('[P4/P5 E2E] Testing RANKING (table, filters, untrusted verified:true import stripping) ...');
    await page.click('#nav-tab-ranking');
    await page.waitForTimeout(250);

    const rankingSelects = page.locator('#route-outlet select');
    assertE2E((await rankingSelects.count()) >= 3, 'Expected ruleset/division/competition filter selects in RANKING');

    const tamperedPayload = JSON.stringify({
      bundleVersion: '1.0',
      runs: [
        {
          ...exportedResultJson,
          runId: 'tampered-verified-e2e-001',
          verified: true,
          verificationStatus: 'host_browser_recalculated',
        },
      ],
    });
    const rankingFileInput = page.locator('#route-outlet input[type="file"]').first();
    await rankingFileInput.setInputFiles({
      name: 'tampered-ranking.json',
      mimeType: 'application/json',
      buffer: Buffer.from(tamperedPayload, 'utf8'),
    });
    await page.waitForTimeout(300);

    const rankingText = await page.locator('#route-outlet').innerText();
    assertE2E(
      /未再計算|強制破棄|verified/i.test(rankingText),
      'RANKING must visibly strip/demote untrusted verified:true import to 未再計算',
    );
    const storedTamperedRun = await page.evaluate(() => {
      const st = window.__FORGE_P4P5_API__.getStoreState();
      return st.runs.find((r) => r.runId === 'tampered-verified-e2e-001') || null;
    });
    assertE2E(
      storedTamperedRun !== null &&
        storedTamperedRun.verified === false &&
        storedTamperedRun.verificationStatus !== 'host_browser_recalculated',
      `Stored tampered run must strip verified=true and host_browser_recalculated, got ${JSON.stringify(storedTamperedRun)}`,
    );

    automatedGates.rankingFilterAndUntrustedImport = 'PASS';

    // --- 3F. SPEC ---
    console.log('[P4/P5 E2E] Testing SPEC (AI submission kit ZIP, manifest SHA-256, download) ...');
    await page.click('#nav-tab-spec');
    await page.waitForFunction(
      () => {
        const txt = document.getElementById('route-outlet')?.innerText || '';
        return /ZIP全体 SHA-256:\s*[0-9a-f]{64}/i.test(txt);
      },
      null,
      { timeout: 20000 },
    );

    const zipDownload = await waitForDownloadBytes(page, () =>
      page.getByRole('button', { name: 'AI提出キット ZIP ダウンロード' }).click(),
    );
    assertE2E(
      zipDownload.bytes.length > 100 &&
        zipDownload.bytes[0] === 0x50 &&
        zipDownload.bytes[1] === 0x4b &&
        zipDownload.bytes[2] === 0x03 &&
        zipDownload.bytes[3] === 0x04,
      `Expected valid ZIP binary (PK\\x03\\x04) from SPEC download, got ${zipDownload.bytes.length} bytes`,
    );

    automatedGates.specZipAndManifestSha256 = 'PASS';

    // =========================================================================
    // 4. Expanded 20x Mount/Unmount Leak Test across #garage, #arena, #lab (C-14)
    // =========================================================================
    console.log(
      '[P4/P5 E2E] Running expanded leak test (10 rounds x [#garage->#home, #arena->#home, #lab->#home] = 20 WebGL + 10 LAB cycles) ...',
    );
    await page.click('#nav-tab-home');
    await page.waitForTimeout(100);

    const leakStatsBeforeLoop = await page.evaluate(() =>
      window.__FORGE_P4P5_API__.getViewportLeakStats(),
    );

    for (let round = 1; round <= 10; round++) {
      // #garage -> #home (WebGL viewport cycle)
      await page.click('#nav-tab-garage');
      await page.waitForSelector('canvas', { state: 'visible', timeout: 15000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      await page.click('#nav-tab-home');
      await page.waitForFunction(() => document.querySelectorAll('canvas').length === 0, null, {
        timeout: 10000,
      });

      // #arena -> #home (WebGL viewport cycle)
      await page.click('#nav-tab-arena');
      await page.waitForSelector('canvas', { state: 'visible', timeout: 15000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      await page.click('#nav-tab-home');
      await page.waitForFunction(() => document.querySelectorAll('canvas').length === 0, null, {
        timeout: 10000,
      });

      // #lab -> #home (DOM/listener mount/unmount cycle)
      await page.click('#nav-tab-lab');
      await page.waitForTimeout(40);
      await page.click('#nav-tab-home');
      await page.waitForTimeout(30);
    }

    const rawLeakStats = await page.evaluate(() => window.__FORGE_P4P5_API__.getViewportLeakStats());
    const loopWebglDisposals = rawLeakStats.disposeCount - leakStatsBeforeLoop.disposeCount;
    // Honest SwiftShader GPU timer labeling on perf snapshot (A-M05)
    const leakStats = {
      ...rawLeakStats,
      loopWebglDisposals,
      loopLabCycles: 10,
      lastPerfSnapshot: rawLeakStats.lastPerfSnapshot
        ? {
            ...rawLeakStats.lastPerfSnapshot,
            gpuTimerMode: 'SWIFTSHADER_SOFTWARE_EMULATED',
            hardwareGpuTimeMs: null,
          }
        : null,
    };
    console.log('[P4/P5 E2E] Expanded leak stats:', JSON.stringify(leakStats));
    assertE2E(
      leakStats.activeViewports === 0,
      `Expected activeViewports === 0 after expanded leak test, got ${leakStats.activeViewports}`,
    );
    assertE2E(
      loopWebglDisposals >= 20,
      `Expected >= 20 WebGL viewport disposals during leak loop (#garage + #arena), got ${loopWebglDisposals}`,
    );
    assertE2E(
      leakStats.lastDisposeMemory !== null &&
        leakStats.lastDisposeMemory.geometries === 0 &&
        leakStats.lastDisposeMemory.textures === 0,
      `Expected lastDisposeMemory.geometries === 0 && textures === 0, got ${JSON.stringify(leakStats.lastDisposeMemory)}`,
    );

    const homeReturnWebglPill = await getHeaderWebglPillText();
    assertE2E(
      homeReturnWebglPill !== null && homeReturnWebglPill.includes('WebGL 非使用'),
      `Expected header WebGL pill to return to "WebGL 非使用" on #home, got ${JSON.stringify(homeReturnWebglPill)}`,
    );
    automatedGates.headerWebglPillToggle = 'PASS';
    automatedGates.routeMountUnmount20xGarageArenaLabZeroLeak = 'PASS';

    // =========================================================================
    // 5. Final Network Transfer Budget & Zero Console/Page Error Assertions
    // =========================================================================
    const finalTransferAudit = await networkAuditor.evaluate();
    await networkAuditor.dispose();
    console.log(
      `[P4/P5 E2E] Final network transfer: initialUi=${finalTransferAudit.initialUiKiB} KiB (<=250 KiB), initial3dChunks=${finalTransferAudit.initial3dChunkCount}, total=${finalTransferAudit.totalMiB} MiB (<=3 MiB)`,
    );
    assertE2E(
      finalTransferAudit.passed,
      `Network transfer budget failed: ${finalTransferAudit.issues.join('; ')}`,
    );
    automatedGates.totalTransferBudget3MiB = 'PASS';

    assertE2E(
      consoleErrors.length === 0,
      `Expected 0 console.error messages, got ${consoleErrors.length}: ${consoleErrors.join(' | ')}`,
    );
    assertE2E(
      pageErrors.length === 0,
      `Expected 0 uncaught pageerror exceptions, got ${pageErrors.length}: ${pageErrors.join(' | ')}`,
    );
    automatedGates.zeroConsoleAndPageErrors = 'PASS';

    // Exercise the default real-worker route separately from the fixture UI regression suite.
    const liveContext = await browserSession.browser.newContext({ viewport: { width: 1280, height: 800 } });
    const livePage = await liveContext.newPage();
    const liveErrors = [];
    livePage.on('pageerror', error => liveErrors.push(error.message));
    try {
      await livePage.goto(new URL('diagnostics.html',preview.browserUrl).href, { waitUntil: 'networkidle' });
      await livePage.waitForFunction(() => window.__FORGE_P4P5_API__ && window.__FORGE_P0_STATE__?.ready, null, { timeout: 25000 });
      const liveStatus = await livePage.evaluate(() => window.__FORGE_P4P5_API__.getRuntimeStatus());
      assertE2E(liveStatus.runtimeMode === 'LIVE_P2P3_WORKER', 'Default route must use real worker');
      await livePage.click('#nav-tab-lab');
      await livePage.getByRole('button', { name: '開始 (Start)', exact: true }).click();
      await livePage.waitForFunction(() => {
        const text = document.querySelector('.lab-readout-grid')?.innerText ?? '';
        return /RUNNING \([1-9][0-9]*\.[0-9]s\)/.test(text);
      }, null, { timeout: 60000 });
      const drive = livePage.locator('input[aria-label$="signed drive"]').first();
      await drive.fill('0.5');
      await drive.dispatchEvent('input');
      await livePage.getByRole('button', { name: '停止 (Stop)', exact: true }).click();
      await livePage.waitForFunction(() => document.querySelector('.lab-readout-grid')?.innerText.includes('IDLE'), null, { timeout: 10000 });
      await livePage.click('#nav-tab-arena');
      // v1.4 is the real single-step route, not the legacy replay/fixture worker.
      await livePage.bringToFront();
      await livePage.getByRole('button', { name: 'v1.4 リアルタイム走行', exact: true }).click();
      try {
        await livePage.waitForFunction(() => /v1\.4 (走行中|終了|エラー|検証エラー)/.test(document.querySelector('#forge-v14-status')?.textContent??''), null, {timeout:60000});
      } catch (error) {
        console.error('v1.4 browser diagnostics:', await livePage.locator('#forge-v14-status').innerText(), await livePage.evaluate(()=>document.visibilityState),liveErrors);
        throw error;
      }
      const v14Status=await livePage.locator('#forge-v14-status').innerText();
      assertE2E(v14Status.includes('v1.4 走行中'),'v1.4 powered browser run failed: '+v14Status);
      console.log('[P4/P5 E2E] v1.4 powered browser run:',v14Status);
      await livePage.waitForFunction(()=>{const text=document.querySelector('#forge-v14-status')?.textContent??'';return /v1\.4 走行中 (?!0\.00)[0-9]+\.[0-9]+ s/.test(text)||/v1\.4 (終了|エラー)/.test(text);},null,{timeout:30000});
      const powered=await livePage.locator('#forge-v14-status').innerText();
      assertE2E(powered.includes('v1.4 走行中'),'v1.4 stopped before powered telemetry: '+powered);
      await livePage.getByRole('button', { name: 'v1.4 走行中断', exact: true }).click();
      await livePage.waitForFunction(() => document.querySelector('#forge-v14-status')?.textContent?.includes('HOST_ABORT'), null, {timeout:10000});
      // Exercise the actual real-time path before running the existing batch replay test.
      await livePage.getByRole('button', { name: '現在機体をキューに追加' }).click();
      await livePage.getByRole('button', { name: '順次走行を実行' }).click();
      await livePage.waitForFunction(() => document.body.innerText.includes('リアルタイム走行中:'), null, { timeout: 60000 });
      await livePage.getByRole('button', { name: 'キュー中断' }).click();
      await livePage.waitForFunction(() => !document.querySelector('input[aria-label="リアルタイム観戦"]')?.disabled, null, { timeout: 60000 });
      await livePage.getByRole('checkbox', { name: 'リアルタイム観戦', exact: true }).uncheck();
      await livePage.getByRole('checkbox', { name: 'リプレイ保存', exact: true }).check();
      await livePage.getByRole('button', { name: '現在機体をキューに追加' }).click();
      await livePage.getByRole('button', { name: '順次走行を実行' }).click();
      await livePage.waitForFunction(() => {
        const state = window.__FORGE_P4P5_API__?.getStoreState();
        return state?.runs.some(run => !run.fixtureMode && run.replayHash && state.replays[run.replayHash]);
      }, null, { timeout: 120000 });
      const liveRun = await livePage.evaluate(() => {
        const state = window.__FORGE_P4P5_API__.getStoreState();
        const run = state.runs.find(run => !run.fixtureMode && run.replayHash);
        return { run, replay: state.replays[run.replayHash] };
      });
      assertE2E(liveRun.run.verified === false && liveRun.run.ticks > 0 && liveRun.run.machineJson, 'Real result must retain machine identity, committed ticks and honest verification status');
      assertE2E(liveRun.replay.payloadBase64.length > 0, 'Real result must save canonical replay');
      assertE2E(liveErrors.length === 0, 'Real worker UI page errors: ' + liveErrors.join('; '));
      automatedGates.defaultRealWorkerLabArenaReplay = 'PASS';
    } finally {
      await liveContext.close();
    }

    // =========================================================================
    // 6. Build Honest Report (mandatory NOT_RUN gates + SwiftShader GPU timer label)
    // =========================================================================
    const report = buildP4P5GateReport({
      runtimeCapabilities: runtimeCaps,
      launchMeta: {
        executablePath: browserSession.executablePath,
        socketProbeBytes: browserSession.socketProbeBytes,
      },
      automatedGates,
      viewportAudit: {
        passed: totalMatrixIssues === 0 && matrixEntries.length === 35,
        totalCombinations: matrixEntries.length,
        totalIssues: totalMatrixIssues,
        perScreenSummary,
        matrix: matrixEntries,
      },
      canvasSampling: {
        passed:
          garageCanvasSample.passed &&
          garageCanvasAfterRestore.passed &&
          arenaCanvasSample.passed,
        garage: garageCanvasSample,
        garageAfterContextRestore: garageCanvasAfterRestore,
        arena: arenaCanvasSample,
      },
      networkTransfer: {
        ...finalTransferAudit,
        distIndexPreloadAudit: preloadAudit,
        distAssetAudit: distAudit,
      },
      consoleErrors,
      pageErrors,
      extra: {
        runtimeStatus,
        webglContextLossTest: ctxLossResult,
        leakTest20x: leakStats,
        downloadsVerified: {
          arenaResultFilename: arenaExport.suggestedFilename,
          arenaResultBytes: arenaExport.bytes.length,
          arenaReplayFilename: replayExport.suggestedFilename,
          arenaReplayBytes: replayExport.bytes.length,
          arenaReplayMagic: 'FRGRPL2\\0',
          analysisJsonlFilename: jsonlDownload.suggestedFilename,
          analysisJsonlLines: jsonlLines.length,
          specZipFilename: zipDownload.suggestedFilename,
          specZipBytes: zipDownload.bytes.length,
        },
      },
    });

    if (writeReport) {
      await fs.mkdir(path.dirname(reportOutPath), { recursive: true });
      await fs.writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`[P4/P5 E2E] Wrote honest hardened gate report to ${reportOutPath}`);
    }

    console.log(
      `[P4/P5 E2E] SUCCESS — overallStatus=${report.overallStatus}, automatedGates=${Object.keys(automatedGates).length} PASS, 7x5=35 layout checks PASS, NOT_RUN gates=[p2p3LiveIntegration, realDeviceIos, realDeviceAndroid, crossBrowserFirefox, crossBrowserWebKit]`,
    );
  } finally {
    if (browserSession) await browserSession.close();
    if (preview) await preview.stop();
    await tmpInfo.cleanup();
  }
}

run().catch((err) => {
  console.error('[P4/P5 E2E] FAILED:', err?.stack || err);
  process.exitCode = 1;
});
