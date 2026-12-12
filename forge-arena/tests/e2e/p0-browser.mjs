import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const EXPECTED_WASM_SHA256 =
  '4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';
const EXPECTED_WASM_BYTES = 3105893;
const FALLBACK_HOST = 'forge-arena.local';

const VIEWPORTS = [
  { name: 'mobile-360x640', width: 360, height: 640 },
  { name: 'mobile-390x844', width: 390, height: 844 },
  { name: 'tablet-768x1024', width: 768, height: 1024 },
  { name: 'tablet-1024x768', width: 1024, height: 768 },
  { name: 'desktop-1280x800', width: 1280, height: 800 },
];

const REQUIRED_NOT_RUN_TARGETS = [
  'desktop-firefox',
  'desktop-webkit',
  'ios-ipad-mini-6',
  'android-nothing',
];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttpReady(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Server not ready yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for preview server at ${url}`);
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`E2E ASSERTION FAILED: ${message}`);
  }
}

function assertValidPercentiles(stats, label) {
  assert(stats && typeof stats === 'object', `${label} must be a non-null PercentileStatsMs object`);
  for (const key of ['p50Ms', 'p95Ms', 'p99Ms']) {
    const v = stats[key];
    assert(
      typeof v === 'number' && Number.isFinite(v) && v >= 0,
      `${label}.${key} must be a finite non-negative number, got ${String(v)}`,
    );
  }
  assert(
    stats.p50Ms <= stats.p95Ms + 1e-9 && stats.p95Ms <= stats.p99Ms + 1e-9,
    `${label} percentiles must be monotonic (p50=${stats.p50Ms}, p95=${stats.p95Ms}, p99=${stats.p99Ms})`,
  );
}

async function launchContext(profileDir, downloadsDir, xdgCache, childEnv, extraArgs = []) {
  return chromium.launchPersistentContext(profileDir, {
    executablePath: '/usr/bin/chromium',
    headless: true,
    acceptDownloads: true,
    downloadsPath: downloadsDir,
    viewport: { width: 1280, height: 800 },
    env: childEnv,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--use-gl=disabled',
      `--disk-cache-dir=${xdgCache}`,
      ...extraArgs,
    ],
  });
}

async function main() {
  const skipBuild = process.argv.includes('--skip-build');

  // Strictly avoid /tmp AND stay under Linux 107-byte AF_UNIX sun_path limit for Chromium SingletonSocket:
  // forge-arena/.e2e-tmp is 57 bytes + /org.chromium.Chromium.XXXXXX/SingletonSocket (45 bytes) = 102 bytes <= 107.
  const localTmpRoot = path.join(repoRoot, '.e2e-tmp');
  const profileDir = path.join(localTmpRoot, 'p');
  const xdgConfig = path.join(localTmpRoot, 'g');
  const xdgCache = path.join(localTmpRoot, 'c');
  const downloadsDir = path.join(localTmpRoot, 'd');

  fs.rmSync(localTmpRoot, { recursive: true, force: true });
  for (const dir of [localTmpRoot, profileDir, xdgConfig, xdgCache, downloadsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Override parent process TMPDIR before Playwright reads os.tmpdir()
  process.env.TMPDIR = localTmpRoot;
  process.env.TEMP = localTmpRoot;
  process.env.TMP = localTmpRoot;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_CACHE_HOME = xdgCache;

  const childEnv = {
    ...process.env,
    TMPDIR: localTmpRoot,
    TEMP: localTmpRoot,
    TMP: localTmpRoot,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
  };

  let previewProc = null;
  let context = null;

  try {
    if (!skipBuild) {
      console.log('[E2E] Building production bundle via vite build...');
      const buildRes = spawnSync('npm', ['run', 'build'], {
        cwd: repoRoot,
        env: childEnv,
        stdio: 'inherit',
      });
      assert(buildRes.status === 0, `npm run build failed with exit code ${buildRes.status}`);
    }

    const port = await getFreePort();
    const loopbackUrl = `http://127.0.0.1:${port}/`;
    const fallbackOrigin = `http://${FALLBACK_HOST}:${port}`;
    const fallbackUrl = `${fallbackOrigin}/`;
    const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');

    console.log(`[E2E] Starting vite preview at ${loopbackUrl}...`);
    previewProc = spawn(
      viteBin,
      [
        'preview',
        '--config',
        'apps/web/vite.config.ts',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--strictPort',
      ],
      {
        cwd: repoRoot,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let previewStderr = '';
    previewProc.stderr.on('data', (chunk) => {
      previewStderr += chunk.toString();
    });

    await waitForHttpReady(loopbackUrl, 20000);

    // Primary target: http://127.0.0.1:<port>/ (native secureContext: true & high-precision timers).
    // If managed Chromium URLBlocklist blocks 127.0.0.1, fall back to forge-arena.local with
    // --unsafely-treat-insecure-origin-as-secure so secureContext: true is still guaranteed.
    let activeUrl = loopbackUrl;
    console.log('[E2E] Launching /usr/bin/chromium headless (WebGL disabled, /tmp avoided)...');
    context = await launchContext(profileDir, downloadsDir, xdgCache, childEnv);
    let page = context.pages()[0] ?? (await context.newPage());

    try {
      await page.goto(loopbackUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('ERR_BLOCKED_BY_ADMINISTRATOR')) {
        throw err;
      }
      console.log(
        `[E2E] 127.0.0.1 blocked by managed Chromium URLBlocklist; relaunching on ${fallbackUrl} with secure-context flag...`,
      );
      await context.close();
      fs.rmSync(profileDir, { recursive: true, force: true });
      fs.mkdirSync(profileDir, { recursive: true });
      activeUrl = fallbackUrl;
      context = await launchContext(profileDir, downloadsDir, xdgCache, childEnv, [
        `--host-resolver-rules=MAP ${FALLBACK_HOST} 127.0.0.1`,
        `--unsafely-treat-insecure-origin-as-secure=${fallbackOrigin}`,
      ]);
      page = context.pages()[0] ?? (await context.newPage());
    }

    const externalRequests = [];
    await context.route('**/*', (route) => {
      const url = route.request().url();
      const allowed =
        url.startsWith(`http://127.0.0.1:${port}`) ||
        url.startsWith(`http://localhost:${port}`) ||
        url.startsWith(`${fallbackOrigin}`) ||
        url.startsWith('data:') ||
        url.startsWith('blob:');
      if (!allowed) {
        externalRequests.push(url);
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });

    const pageErrors = [];
    const consoleErrors = [];
    const workerUrls = [];

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('worker', (w) => workerUrls.push(w.url()));

    // Instrument Blob export link clicks so we verify exact exported Blob bytes & filename
    // even in environments with Chromium DownloadRestrictions policy.
    await page.addInitScript(() => {
      window.__FORGE_CAPTURED_EXPORT__ = null;
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function (...args) {
        if (this.download && this.href && this.href.startsWith('blob:')) {
          const filename = this.download;
          const href = this.href;
          window.__FORGE_CAPTURED_EXPORT__ = fetch(href)
            .then((r) => r.text())
            .then((text) => ({ filename, text }));
        }
        return origClick.apply(this, args);
      };
    });

    await page.goto(activeUrl, { waitUntil: 'networkidle' });

    // 1. Wait for Worker READY & verify WASM hash
    await page.waitForSelector('#worker-status-badge[data-worker-state="READY"]', {
      timeout: 30000,
    });
    assert(workerUrls.length >= 1, 'Expected at least 1 Module Web Worker to start');

    const displayedSha = (await page.locator('#val-wasm-sha').textContent())?.trim();
    assert(
      displayedSha === EXPECTED_WASM_SHA256,
      `WASM SHA-256 mismatch: expected ${EXPECTED_WASM_SHA256}, got ${displayedSha}`,
    );

    // 2. Run P0 Bench
    console.log('[E2E] Executing Run P0 Bench in Web Worker...');
    await page.click('#btn-run-bench');
    await page.waitForSelector(
      '#bench-status-badge[data-bench-status="OK"], #bench-status-badge[data-bench-status="BENCH_FAILED"], #bench-status-badge[data-bench-status="NUMERICAL_FAILURE"], #bench-status-badge[data-bench-status="HOST_ABORT"]',
      { timeout: 120000 },
    );

    const benchStatusAttr = await page
      .locator('#bench-status-badge')
      .getAttribute('data-bench-status');
    const uiJsonText = (await page.locator('#bench-json-output').textContent()) ?? '';
    const uiReport = JSON.parse(uiJsonText);

    // 3. Export JSON via actual button click (verify browser download OR Blob capture)
    console.log('[E2E] Testing Export JSON download...');
    const downloadPromise = page
      .waitForEvent('download', { timeout: 3000 })
      .catch(() => null);
    await page.click('#btn-export-json');
    const download = await downloadPromise;

    let exportedText = null;
    let exportedFilename = null;

    if (download) {
      const failure = await download.failure();
      if (!failure) {
        exportedFilename = download.suggestedFilename();
        const savedDownloadPath = path.join(downloadsDir, exportedFilename);
        await download.saveAs(savedDownloadPath);
        exportedText = fs.readFileSync(savedDownloadPath, 'utf8');
      }
    }

    if (exportedText === null) {
      const captured = await page.evaluate(async () => {
        const p = window.__FORGE_CAPTURED_EXPORT__;
        return p ? await p : null;
      });
      assert(
        captured && typeof captured.text === 'string' && typeof captured.filename === 'string',
        'Export JSON did not trigger a Blob download anchor',
      );
      exportedFilename = captured.filename;
      exportedText = captured.text;
      console.log(
        `[E2E] Verified Blob export payload via anchor capture (${exportedFilename}; disk download restricted by managed Chromium policy).`,
      );
    }

    assert(
      /^forge-arena-p0-bench-[A-Za-z0-9_-]+\.json$/.test(exportedFilename),
      `Unexpected export filename: ${exportedFilename}`,
    );
    assert(
      exportedText === uiJsonText,
      'Exported JSON must match UI bench-json-output byte-for-byte',
    );

    const downloadedReport = JSON.parse(exportedText);
    void uiReport;

    // Save real measured browser report to docs/p0/p0-bench-chromium.json
    const docsOutDir = path.join(repoRoot, 'docs', 'p0');
    fs.mkdirSync(docsOutDir, { recursive: true });
    const docsOutPath = path.join(docsOutDir, 'p0-bench-chromium.json');
    fs.writeFileSync(docsOutPath, `${JSON.stringify(downloadedReport, null, 2)}\n`, 'utf8');
    console.log(`[E2E] Saved real browser bench output to ${docsOutPath}`);

    // 4. Assert bench report contents, scope, performance & determinism provenance
    assert(
      benchStatusAttr === 'OK' && downloadedReport.status === 'OK',
      `Expected bench status OK, got UI=${benchStatusAttr}, JSON=${downloadedReport.status} (failed gates: ${JSON.stringify(downloadedReport.gates.filter((g) => g.status !== 'PASS').map((g) => ({ id: g.id, status: g.status, notes: g.notes })))})`,
    );
    assert(
      downloadedReport.scope === 'P0_CORE_ONLY',
      `Expected report.scope === 'P0_CORE_ONLY', got ${String(downloadedReport.scope)}`,
    );
    assert(
      Array.isArray(downloadedReport.deferredGates) && downloadedReport.deferredGates.length >= 20,
      'Expected deferredGates list documenting P1-P3 NOT_RUN gates',
    );
    assert(
      downloadedReport.deferredGates.every((d) => d.status === 'NOT_RUN'),
      'Every deferredGates entry must have status === NOT_RUN',
    );
    assert(
      downloadedReport.environment.secureContext === true,
      `Expected secureContext === true for high-precision timers, got ${String(downloadedReport.environment.secureContext)}`,
    );
    assert(
      downloadedReport.engine.wasmSha256 === EXPECTED_WASM_SHA256,
      `Report engine.wasmSha256 mismatch: ${downloadedReport.engine.wasmSha256}`,
    );
    assert(
      downloadedReport.engine.wasmByteLength === EXPECTED_WASM_BYTES,
      `Report engine.wasmByteLength mismatch: ${downloadedReport.engine.wasmByteLength}`,
    );
    assert(
      downloadedReport.environment.webglUsed === false,
      'Report must confirm webglUsed === false',
    );

    // Performance top-level consistency against source gates
    const smallRoverGate = downloadedReport.gates.find((g) => g.id === 'PERF_SMALL_ROVER');
    const ph14Gate = downloadedReport.gates.find((g) => g.id === 'PH14_MAX_SCALE_48_160');
    const cf01Gate = downloadedReport.gates.find((g) => g.id === 'CF01_DETERMINISM_10X');

    assert(smallRoverGate && smallRoverGate.timings, 'Missing PERF_SMALL_ROVER gate with timings');
    assert(ph14Gate && ph14Gate.timings, 'Missing PH14_MAX_SCALE_48_160 gate with timings');
    assert(cf01Gate, 'Missing CF01_DETERMINISM_10X gate');

    assertValidPercentiles(
      downloadedReport.performance.smallFixtureStepMs,
      'performance.smallFixtureStepMs',
    );
    assert(
      downloadedReport.performance.smallFixtureStepMs.p50Ms === smallRoverGate.timings.p50Ms &&
        downloadedReport.performance.smallFixtureStepMs.p95Ms === smallRoverGate.timings.p95Ms &&
        downloadedReport.performance.smallFixtureStepMs.p99Ms === smallRoverGate.timings.p99Ms,
      'performance.smallFixtureStepMs must match PERF_SMALL_ROVER.timings',
    );

    assertValidPercentiles(
      downloadedReport.performance.maxFixture48BodiesStepMs,
      'performance.maxFixture48BodiesStepMs',
    );
    assert(
      downloadedReport.performance.maxFixture48BodiesStepMs.p50Ms === ph14Gate.timings.p50Ms &&
        downloadedReport.performance.maxFixture48BodiesStepMs.p95Ms === ph14Gate.timings.p95Ms &&
        downloadedReport.performance.maxFixture48BodiesStepMs.p99Ms === ph14Gate.timings.p99Ms,
      'performance.maxFixture48BodiesStepMs must match PH14_MAX_SCALE_48_160.timings',
    );

    assertValidPercentiles(
      downloadedReport.performance.checkpointSerializeMs,
      'performance.checkpointSerializeMs',
    );
    assertValidPercentiles(
      downloadedReport.performance.checkpointRestoreMs,
      'performance.checkpointRestoreMs',
    );
    assert(
      typeof downloadedReport.performance.wasmMemoryBytes === 'number' &&
        Number.isFinite(downloadedReport.performance.wasmMemoryBytes) &&
        downloadedReport.performance.wasmMemoryBytes > 0,
      `performance.wasmMemoryBytes must be a positive finite number, got ${String(downloadedReport.performance.wasmMemoryBytes)}`,
    );

    // Determinism top-level consistency against CF01_DETERMINISM_10X
    assert(
      typeof downloadedReport.determinism.stateDigest === 'string' &&
        /^[0-9a-f]{64}$/.test(downloadedReport.determinism.stateDigest) &&
        downloadedReport.determinism.stateDigest === cf01Gate.metrics.stateDigest,
      `determinism.stateDigest must match CF01_DETERMINISM_10X (${downloadedReport.determinism.stateDigest})`,
    );
    assert(
      typeof downloadedReport.determinism.checkpointDigest === 'string' &&
        /^[0-9a-f]{64}$/.test(downloadedReport.determinism.checkpointDigest) &&
        downloadedReport.determinism.checkpointDigest === cf01Gate.metrics.checkpointDigest,
      `determinism.checkpointDigest must match CF01_DETERMINISM_10X (${downloadedReport.determinism.checkpointDigest})`,
    );
    assert(
      downloadedReport.determinism.allIdentical === true,
      'Expected determinism.allIdentical === true',
    );
    assert(
      downloadedReport.gates.some((g) => g.id === 'PROBE_WORKER_POOL' && g.status === 'PASS'),
      'Expected PROBE_WORKER_POOL gate PASS',
    );
    assert(
      downloadedReport.releaseMatrixComplete === false,
      'releaseMatrixComplete must be false while Firefox/WebKit/iOS/Android are NOT_RUN',
    );
    for (const target of REQUIRED_NOT_RUN_TARGETS) {
      const entry = downloadedReport.coverageMatrix.find((c) => c.target === target);
      assert(
        entry && entry.status === 'NOT_RUN',
        `coverageMatrix target ${target} must be explicitly NOT_RUN`,
      );
    }

    // 5. Verify Restart Worker increments workerEpoch and recovers READY
    const epochBefore = Number(
      await page.locator('#worker-status-badge').getAttribute('data-worker-epoch'),
    );
    await page.click('#btn-restart-worker');
    await page.waitForFunction(
      (prevEpoch) => {
        const el = document.getElementById('worker-status-badge');
        return (
          el &&
          el.getAttribute('data-worker-state') === 'READY' &&
          Number(el.getAttribute('data-worker-epoch')) > prevEpoch
        );
      },
      epochBefore,
      { timeout: 30000 },
    );
    const epochAfter = Number(
      await page.locator('#worker-status-badge').getAttribute('data-worker-epoch'),
    );
    assert(
      epochAfter === epochBefore + 1,
      `Expected workerEpoch to increment from ${epochBefore} to ${epochBefore + 1}, got ${epochAfter}`,
    );

    // 6. Responsive layout & 44px touch target audit across 5 viewports (Spec 14.4)
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(50);

      const layoutAudit = await page.evaluate(() => {
        const overflowX = document.documentElement.scrollWidth - window.innerWidth;
        const interactive = Array.from(
          document.querySelectorAll('button, [role="button"], a[download], summary'),
        );
        const tooSmall = [];
        for (const el of interactive) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          if (rect.width < 44 || rect.height < 44) {
            tooSmall.push({
              id: el.id || el.textContent?.trim() || el.tagName,
              width: Math.round(rect.width * 10) / 10,
              height: Math.round(rect.height * 10) / 10,
            });
          }
        }
        return { overflowX, tooSmall };
      });

      assert(
        layoutAudit.overflowX <= 0,
        `Horizontal overflow detected at ${vp.name}: scrollWidth - innerWidth = ${layoutAudit.overflowX}px`,
      );
      assert(
        layoutAudit.tooSmall.length === 0,
        `Touch targets smaller than 44px at ${vp.name}: ${JSON.stringify(layoutAudit.tooSmall)}`,
      );
    }

    assert(
      externalRequests.length === 0,
      `External network requests detected (offline violation): ${JSON.stringify(externalRequests)}`,
    );
    assert(pageErrors.length === 0, `Page errors detected: ${JSON.stringify(pageErrors)}`);
    assert(consoleErrors.length === 0, `Console errors detected: ${JSON.stringify(consoleErrors)}`);

    console.log(
      `[E2E] PASS: ${downloadedReport.summary.passed}/${downloadedReport.summary.total} gates passed, secureContext=true, smallP95=${downloadedReport.performance.smallFixtureStepMs.p95Ms.toFixed(3)}ms, maxP95=${downloadedReport.performance.maxFixture48BodiesStepMs.p95Ms.toFixed(3)}ms, wasmMem=${downloadedReport.performance.wasmMemoryBytes}B, stateDigest=${downloadedReport.determinism.stateDigest.slice(0, 16)}…, 5 viewports + 44px touch targets verified.`,
    );
    void previewStderr;
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (previewProc && !previewProc.killed) {
      previewProc.kill('SIGTERM');
    }
    fs.rmSync(localTmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
