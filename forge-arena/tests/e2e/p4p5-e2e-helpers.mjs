/**
 * FORGE ARENA v1.3 — P4/P5 Reusable Playwright E2E Helper Utilities
 *
 * Designed for `tests/e2e/run-browser-p4p5.mjs`:
 * 1. Safe Chromium launch with WebGL2 SwiftShader, short AF_UNIX tmpdir (< 107 bytes),
 *    and `window.isSecureContext === true`.
 * 2. Viewport layout auditor for all 5 required viewports
 *    (`360x640`, `390x844`, `768x1024`, `1024x768`, `1280x800`):
 *    checks 0 px horizontal overflow, all visible buttons >= 44x44 CSS px, and no clipped buttons.
 * 3. Non-blank WebGL2 canvas pixel sampler (decodes real composited PNG screenshot pixels
 *    so it works reliably even when `preserveDrawingBuffer` is false).
 * 4. Network transfer size auditor (verifies initial `/` load compressed transfer <= 250 KiB
 *    excluding 3D/physics lazy chunks, and total compressed transfer <= 3 MiB).
 * 5. Honest environment & gate report builder that unconditionally forces
 *    `p2p3LiveIntegration`, `realDeviceIos`, `realDeviceAndroid`, `crossBrowserFirefox`,
 *    and `crossBrowserWebKit` to `'NOT_RUN'`.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { chromium } from 'playwright-core';

export const DEFAULT_PREVIEW_BIND_HOST = '127.0.0.1';
export const DEFAULT_BROWSER_HOST = process.env.FORGE_LOOPBACK==='1'?'127.0.0.1':'forge-arena.local';
export const DEFAULT_CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

/** Maximum AF_UNIX sun_path byte length on Linux (108 including NUL -> 107 usable). */
export const AF_UNIX_MAX_PATH_BYTES = 107;

/** Spec Section 14.4 required viewports. */
export const REQUIRED_VIEWPORTS = Object.freeze([
  Object.freeze({ name: 'mobile-small', width: 360, height: 640, isMobile: true, hasTouch: true }),
  Object.freeze({ name: 'mobile-standard', width: 390, height: 844, isMobile: true, hasTouch: true }),
  Object.freeze({ name: 'tablet-portrait', width: 768, height: 1024, isMobile: true, hasTouch: true }),
  Object.freeze({ name: 'tablet-landscape', width: 1024, height: 768, isMobile: false, hasTouch: true }),
  Object.freeze({ name: 'desktop-wide', width: 1280, height: 800, isMobile: false, hasTouch: false }),
]);

/** Spec Section 11 minimum touch target size in CSS pixels. */
export const MIN_TOUCH_TARGET_CSS_PX = 44;

/** Spec Section 10.3 compressed transfer budgets in bytes. */
export const TRANSFER_BUDGETS = Object.freeze({
  initialUiMaxBytes: 250 * 1024, // 250 KiB (excluding 3D/physics lazy chunks)
  totalMaxBytes: 3 * 1024 * 1024, // 3 MiB (including all required assets)
});

/** URL patterns for 3D / WebGL chunks that MUST NOT be fetched during initial '/' load. */
export const DEFAULT_3D_CHUNK_PATTERNS = Object.freeze([
  /(^|[/_-])(three-vendor|three|threejs|forge-render|render|webgl)([._/-]|$)/i,
]);

/** URL patterns for P0/P1 background physics WASM worker assets (Spec 10.3: 物理・3Dを除く). */
export const DEFAULT_PHYSICS_WASM_PATTERNS = Object.freeze([
  /\.wasm(\?|$)/i,
  /(^|[/_-])(rapier|rapier_wasm3d|physics|worker|p0-browser-suite)([._/-]|$)/i,
]);

/** Combined lazy 3D + physics patterns for disk-level dist audit classification. */
export const DEFAULT_LAZY_3D_PHYSICS_PATTERNS = Object.freeze([
  ...DEFAULT_3D_CHUNK_PATTERNS,
  ...DEFAULT_PHYSICS_WASM_PATTERNS,
]);

/**
 * Verify that apps/web/dist/index.html contains zero <link rel="modulepreload"> tags
 * referencing 3D/Three.js chunks (three-vendor, forge-render).
 *
 * @param {string} distIndexHtmlPath
 */
export async function verifyDistIndexHtmlNo3dPreload(distIndexHtmlPath) {
  const html = await fs.readFile(distIndexHtmlPath, 'utf8');
  const preloadMatches = Array.from(
    html.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*href=["']([^"']+)["'][^>]*>/gi),
  ).map((m) => m[1]);
  const forbidden3dPreloads = preloadMatches.filter((href) =>
    DEFAULT_3D_CHUNK_PATTERNS.some((re) => re.test(href)),
  );
  return {
    passed: forbidden3dPreloads.length === 0,
    preloadLinks: preloadMatches,
    forbidden3dPreloads,
  };
}

/**
 * Mandatory NOT_RUN gates for this headless Linux Chromium + SwiftShader sandbox.
 * Never allow callers to override these to PASS.
 */
export const FORCED_NOT_RUN_GATES = Object.freeze({
  p2p3LiveIntegration: 'NOT_RUN',
  realDeviceIos: 'NOT_RUN',
  realDeviceAndroid: 'NOT_RUN',
  crossBrowserFirefox: 'NOT_RUN',
  crossBrowserWebKit: 'NOT_RUN',
});

export const FORCED_NOT_RUN_REASONS = Object.freeze({
  p2p3LiveIntegration:
    'P2/P3 closed-loop live physics kernel is not merged in this P4/P5 worktree; live physics integration is NOT_RUN.',
  realDeviceIos:
    'No physical iOS/iPadOS device is available in this headless Linux sandbox.',
  realDeviceAndroid:
    'No physical Android device is available in this headless Linux sandbox.',
  crossBrowserFirefox:
    'Firefox browser engine is not executed in this Chromium-only sandbox.',
  crossBrowserWebKit:
    'WebKit/Safari browser engine is not executed in this Chromium-only sandbox.',
});

export function assertE2E(condition, message) {
  if (!condition) {
    throw new Error(`P4/P5 E2E Assertion Failed: ${message}`);
  }
}

/**
 * Find an available ephemeral TCP port on the given host.
 * @param {string} [host='127.0.0.1']
 * @returns {Promise<number>}
 */
export async function getFreePort(host = DEFAULT_PREVIEW_BIND_HOST) {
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

/**
 * Poll a URL until HTTP 2xx or timeout.
 * @param {string} url
 * @param {number} [timeoutMs=20000]
 */
export async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until server binds
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for server at ${url} after ${timeoutMs}ms`);
}

/**
 * Create a short AF_UNIX-safe temporary directory (< 107 bytes including Chromium SingletonSocket).
 * Falls back to `/tmp` if `os.tmpdir()` would exceed the AF_UNIX socket limit.
 *
 * @param {string} [prefix='fa-p4-']
 * @returns {Promise<{
 *   tmpDir: string,
 *   cacheDir: string,
 *   socketProbeBytes: number,
 *   childEnv: NodeJS.ProcessEnv,
 *   cleanup: () => Promise<void>
 * }>}
 */
export async function createShortTmpDir(prefix = 'fa-p4-') {
  const candidateBase = os.tmpdir();
  const baseDir =
    Buffer.byteLength(path.join(candidateBase, `${prefix}XXXXXX`, 'SingletonSocket'), 'utf8') <
    AF_UNIX_MAX_PATH_BYTES
      ? candidateBase
      : '/tmp';

  const tmpDir = await fs.mkdtemp(path.join(baseDir, prefix));
  const socketProbePath = path.join(tmpDir, 'SingletonSocket');
  const socketProbeBytes = Buffer.byteLength(socketProbePath, 'utf8');

  if (socketProbeBytes >= AF_UNIX_MAX_PATH_BYTES) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw new Error(
      `AF_UNIX tmpdir path too long (${socketProbeBytes} >= ${AF_UNIX_MAX_PATH_BYTES} bytes): ${socketProbePath}`,
    );
  }

  const cacheDir = path.join(tmpDir, 'c');
  await fs.mkdir(cacheDir, { recursive: true });

  const childEnv = {
    ...process.env,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    XDG_CACHE_HOME: cacheDir,
  };

  return {
    tmpDir,
    cacheDir,
    socketProbeBytes,
    childEnv,
    cleanup: async () => {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/**
 * Start `vite preview` for `apps/web` on an ephemeral port.
 *
 * @param {{
 *   repoRoot: string,
 *   childEnv: NodeJS.ProcessEnv,
 *   bindHost?: string,
 *   browserHost?: string,
 *   timeoutMs?: number
 * }} options
 */
export async function startVitePreview({
  repoRoot,
  childEnv,
  bindHost = DEFAULT_PREVIEW_BIND_HOST,
  browserHost = DEFAULT_BROWSER_HOST,
  timeoutMs = 20000,
}) {
  const webDir = path.join(repoRoot, 'apps/web');
  const viteBin = path.join(repoRoot, 'node_modules/vite/bin/vite.js');
  const port = await getFreePort(bindHost);
  const localCheckUrl = `http://${bindHost}:${port}/`;
  const browserOrigin = `http://${browserHost}:${port}`;
  const browserUrl = `${browserOrigin}/`;

  let logs = '';
  const proc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', bindHost, '--strictPort', '--port', String(port)],
    {
      cwd: webDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  proc.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  proc.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });

  try {
    await waitForServer(localCheckUrl, timeoutMs);
  } catch (err) {
    proc.kill('SIGTERM');
    throw new Error(`${err.message}\nVite preview logs:\n${logs}`);
  }

  return {
    proc,
    port,
    localCheckUrl,
    browserOrigin,
    browserUrl,
    getLogs: () => logs,
    stop: async () => {
      if (!proc.killed) {
        proc.kill('SIGTERM');
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 3000);
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

/**
 * Build the safe Chromium launch arguments with WebGL2 SwiftShader and secureContext.
 *
 * @param {{
 *   browserOrigin: string,
 *   cacheDir: string,
 *   browserHost?: string,
 *   previewBindHost?: string,
 *   extraArgs?: string[]
 * }} options
 * @returns {string[]}
 */
export function buildSafeChromiumArgs({
  browserOrigin,
  cacheDir,
  browserHost = DEFAULT_BROWSER_HOST,
  previewBindHost = DEFAULT_PREVIEW_BIND_HOST,
  extraArgs = [],
}) {
  assertE2E(Boolean(browserOrigin), 'browserOrigin is required for secureContext launch flag');
  assertE2E(Boolean(cacheDir), 'cacheDir is required for safe Chromium launch');

  return [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    `--disk-cache-dir=${cacheDir}`,
    `--host-resolver-rules=MAP ${browserHost} ${previewBindHost}`,
    `--unsafely-treat-insecure-origin-as-secure=${browserOrigin}`,
    ...extraArgs,
  ];
}

/**
 * Launch real Chromium via Playwright Core with WebGL2 SwiftShader, short AF_UNIX tmpdir (< 107 bytes),
 * and `window.isSecureContext === true` for `browserOrigin`.
 *
 * @param {{
 *   browserOrigin: string,
 *   browserHost?: string,
 *   previewBindHost?: string,
 *   executablePath?: string,
 *   tmpInfo?: Awaited<ReturnType<typeof createShortTmpDir>>,
 *   headless?: boolean,
 *   extraArgs?: string[]
 * }} options
 */
export async function launchSafeChromium({
  browserOrigin,
  browserHost = DEFAULT_BROWSER_HOST,
  previewBindHost = DEFAULT_PREVIEW_BIND_HOST,
  executablePath = DEFAULT_CHROMIUM_PATH,
  tmpInfo,
  headless = true,
  extraArgs = [],
}) {
  const ownsTmp = !tmpInfo;
  const activeTmp = tmpInfo || (await createShortTmpDir('fa-p4-'));

  const launchArgs = buildSafeChromiumArgs({
    browserOrigin,
    cacheDir: activeTmp.cacheDir,
    browserHost,
    previewBindHost,
    extraArgs,
  });

  try {
    const browser = await chromium.launch({
      executablePath,
      headless,
      env: activeTmp.childEnv,
      args: launchArgs,
    });

    return {
      browser,
      executablePath,
      launchArgs,
      tmpDir: activeTmp.tmpDir,
      cacheDir: activeTmp.cacheDir,
      socketProbeBytes: activeTmp.socketProbeBytes,
      close: async () => {
        await browser.close().catch(() => {});
        if (ownsTmp) {
          await activeTmp.cleanup();
        }
      },
    };
  } catch (err) {
    if (ownsTmp) {
      await activeTmp.cleanup();
    }
    throw err;
  }
}

/**
 * Verify that the loaded page has `window.isSecureContext === true` and WebGL2 SwiftShader active.
 *
 * @param {import('playwright-core').Page} page
 */
export async function inspectRuntimeCapabilities(page) {
  return page.evaluate(() => {
    const probeCanvas = document.createElement('canvas');
    const gl = probeCanvas.getContext('webgl2');
    let renderer = null;
    let vendor = null;
    let version = null;
    let hasTimerQueryExt = false;
    if (gl) {
      version = gl.getParameter(gl.VERSION);
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) {
        renderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
        vendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL);
      } else {
        renderer = gl.getParameter(gl.RENDERER);
        vendor = gl.getParameter(gl.VENDOR);
      }
      hasTimerQueryExt = Boolean(gl.getExtension('EXT_disjoint_timer_query_webgl2'));
      const loseExt = gl.getExtension('WEBGL_lose_context');
      if (loseExt) loseExt.loseContext();
    }
    return {
      isSecureContext: window.isSecureContext === true,
      webgl2Available: Boolean(gl),
      webglVersion: version,
      webglVendor: vendor,
      webglRenderer: renderer,
      hasGpuTimerQuery: hasTimerQueryExt,
      userAgent: navigator.userAgent,
      devicePixelRatio: window.devicePixelRatio,
      hardwareConcurrency: navigator.hardwareConcurrency || 0,
    };
  });
}

/**
 * Audit layout on a single viewport:
 * - 0 px horizontal overflow (`scrollWidth <= innerWidth`)
 * - All visible interactive buttons >= 44x44 CSS px
 * - Zero clipped visible buttons (neither outside viewport nor clipped by ancestor `overflow: hidden|clip`)
 *
 * @param {import('playwright-core').Page} page
 * @param {{ name: string, width: number, height: number }} viewport
 * @param {{
 *   minTouchTargetPx?: number,
 *   sizeTolerancePx?: number,
 *   clipTolerancePx?: number,
 *   settleMs?: number,
 *   buttonSelector?: string
 * }} [options]
 */
export async function auditViewportLayout(page, viewport, options = {}) {
  const {
    minTouchTargetPx = MIN_TOUCH_TARGET_CSS_PX,
    sizeTolerancePx = 0.5,
    clipTolerancePx = 1.0,
    settleMs = 150,
    buttonSelector = 'button, [role="button"], input[type="button"], input[type="submit"], a[role="button"]',
  } = options;

  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
  if (settleMs > 0) {
    await page.waitForTimeout(settleMs);
  }

  const audit = await page.evaluate(
    ({ minTarget, sizeTol, clipTol, selector }) => {
      const docEl = document.documentElement;
      const body = document.body;
      const innerWidth = window.innerWidth;
      const innerHeight = window.innerHeight;
      const docScrollWidth = docEl ? docEl.scrollWidth : 0;
      const bodyScrollWidth = body ? body.scrollWidth : 0;
      const maxScrollWidth = Math.max(docScrollWidth, bodyScrollWidth);
      const horizontalOverflowPx = Math.max(0, maxScrollWidth - innerWidth);

      const describeEl = (el) => {
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : '';
        const cls =
          typeof el.className === 'string' && el.className.trim()
            ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
            : '';
        const label = (
          el.getAttribute('aria-label') ||
          el.textContent ||
          el.getAttribute('title') ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 40);
        return `${tag}${id}${cls}${label ? `[${label}]` : ''}`;
      };

      const isElementVisible = (el) => {
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const style = window.getComputedStyle(cur);
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.visibility === 'collapse' ||
            Number.parseFloat(style.opacity || '1') === 0 ||
            cur.hasAttribute('hidden')
          ) {
            return false;
          }
          cur = cur.parentElement;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 || rect.height > 0;
      };

      const candidates = Array.from(document.querySelectorAll(selector));
      const visibleButtons = candidates.filter(isElementVisible);

      const undersizedButtons = [];
      const clippedButtons = [];

      for (const el of visibleButtons) {
        const rect = el.getBoundingClientRect();
        const desc = describeEl(el);

        // 1. Minimum 44x44 CSS px touch target check
        if (rect.width + sizeTol < minTarget || rect.height + sizeTol < minTarget) {
          undersizedButtons.push({
            element: desc,
            width: Number(rect.width.toFixed(2)),
            height: Number(rect.height.toFixed(2)),
            requiredMinPx: minTarget,
          });
        }

        // 2. Viewport horizontal clipping check (and top edge check)
        const viewportClipReasons = [];
        if (rect.left < -clipTol) {
          viewportClipReasons.push(`left=${rect.left.toFixed(1)}<0`);
        }
        if (rect.right > innerWidth + clipTol) {
          viewportClipReasons.push(`right=${rect.right.toFixed(1)}>${innerWidth}`);
        }
        if (rect.top < -clipTol && rect.bottom > 0) {
          viewportClipReasons.push(`top=${rect.top.toFixed(1)}<0`);
        }

        // 3. Ancestor overflow clipping check (only for non-scrollable hidden/clip ancestors)
        let ancestor = el.parentElement;
        while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
          const aStyle = window.getComputedStyle(ancestor);
          const ox = aStyle.overflowX;
          const oy = aStyle.overflowY;
          const clipsX = ox === 'hidden' || ox === 'clip';
          const clipsY = oy === 'hidden' || oy === 'clip';
          if (clipsX || clipsY) {
            const aRect = ancestor.getBoundingClientRect();
            if (clipsX && (rect.left < aRect.left - clipTol || rect.right > aRect.right + clipTol)) {
              viewportClipReasons.push(
                `clippedX-by-${describeEl(ancestor)}(btn:[${rect.left.toFixed(1)},${rect.right.toFixed(1)}],box:[${aRect.left.toFixed(1)},${aRect.right.toFixed(1)}])`,
              );
              break;
            }
            if (clipsY && (rect.top < aRect.top - clipTol || rect.bottom > aRect.bottom + clipTol)) {
              viewportClipReasons.push(
                `clippedY-by-${describeEl(ancestor)}(btn:[${rect.top.toFixed(1)},${rect.bottom.toFixed(1)}],box:[${aRect.top.toFixed(1)},${aRect.bottom.toFixed(1)}])`,
              );
              break;
            }
          }
          ancestor = ancestor.parentElement;
        }

        if (viewportClipReasons.length > 0) {
          clippedButtons.push({
            element: desc,
            rect: {
              left: Number(rect.left.toFixed(1)),
              top: Number(rect.top.toFixed(1)),
              right: Number(rect.right.toFixed(1)),
              bottom: Number(rect.bottom.toFixed(1)),
              width: Number(rect.width.toFixed(1)),
              height: Number(rect.height.toFixed(1)),
            },
            reasons: viewportClipReasons,
          });
        }
      }

      return {
        innerWidth,
        innerHeight,
        docScrollWidth,
        bodyScrollWidth,
        horizontalOverflowPx,
        totalVisibleButtons: visibleButtons.length,
        undersizedButtons,
        clippedButtons,
      };
    },
    {
      minTarget: minTouchTargetPx,
      sizeTol: sizeTolerancePx,
      clipTol: clipTolerancePx,
      selector: buttonSelector,
    },
  );

  const issues = [];
  if (audit.horizontalOverflowPx > 0) {
    issues.push(
      `Horizontal overflow ${audit.horizontalOverflowPx}px (scrollWidth=${Math.max(audit.docScrollWidth, audit.bodyScrollWidth)} > innerWidth=${audit.innerWidth})`,
    );
  }
  if (audit.undersizedButtons.length > 0) {
    issues.push(
      `${audit.undersizedButtons.length} visible button(s) smaller than ${minTouchTargetPx}x${minTouchTargetPx} CSS px`,
    );
  }
  if (audit.clippedButtons.length > 0) {
    issues.push(`${audit.clippedButtons.length} visible button(s) clipped`);
  }

  return {
    viewport: { name: viewport.name, width: viewport.width, height: viewport.height },
    passed: issues.length === 0,
    ...audit,
    issues,
  };
}

/**
 * Run layout audit across all 5 required viewports (`360x640`, `390x844`, `768x1024`, `1024x768`, `1280x800`).
 *
 * @param {import('playwright-core').Page} page
 * @param {{
 *   viewports?: readonly { name: string, width: number, height: number }[],
 *   beforeViewport?: (page: import('playwright-core').Page, vp: { name: string, width: number, height: number }) => Promise<void>,
 *   minTouchTargetPx?: number,
 *   sizeTolerancePx?: number,
 *   clipTolerancePx?: number,
 *   settleMs?: number
 * }} [options]
 */
export async function auditAllRequiredViewports(page, options = {}) {
  const viewports = options.viewports || REQUIRED_VIEWPORTS;
  const results = [];

  for (const vp of viewports) {
    if (typeof options.beforeViewport === 'function') {
      await options.beforeViewport(page, vp);
    }
    const res = await auditViewportLayout(page, vp, options);
    results.push(res);
  }

  const failedViewports = results.filter((r) => !r.passed).map((r) => r.viewport.name);
  const totalIssues = results.reduce((sum, r) => sum + r.issues.length, 0);

  return {
    passed: failedViewports.length === 0,
    checkedCount: results.length,
    failedViewports,
    totalIssues,
    viewports: results,
  };
}

// ---------------------------------------------------------------------------
// Pure-Node PNG Decoder for Non-Blank WebGL2 Canvas Pixel Sampling
// ---------------------------------------------------------------------------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Minimal RFC 2083 PNG decoder (8-bit RGB/RGBA/Grayscale/Grayscale+Alpha, non-interlaced)
 * for sampling Playwright PNG canvas screenshots with zero external dependencies.
 *
 * @param {Buffer} pngBuffer
 * @returns {{ width: number, height: number, channels: number, pixels: Uint8Array }}
 */
function decodePngBuffer(pngBuffer) {
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (pngBuffer.length < 33 || !pngBuffer.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG signature in canvas screenshot');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 8 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuffer.length) break;

    if (type === 'IHDR') {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      bitDepth = pngBuffer[dataStart + 8];
      colorType = pngBuffer[dataStart + 9];
      interlace = pngBuffer[dataStart + 12];
    } else if (type === 'IDAT') {
      idatChunks.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, interlace=${interlace})`);
  }

  const bppByColorType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppByColorType[colorType];
  if (!bpp) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const reconstructed = new Uint8Array(height * stride);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inPos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[inPos++];
      const a = x >= bpp ? reconstructed[rowStart + x - bpp] : 0;
      const b = y > 0 ? reconstructed[rowStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? reconstructed[rowStart - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      reconstructed[rowStart + x] = out;
    }
  }

  // Normalize to RGBA Uint8Array
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const src = i * bpp;
    if (colorType === 6) {
      rgba[p] = reconstructed[src];
      rgba[p + 1] = reconstructed[src + 1];
      rgba[p + 2] = reconstructed[src + 2];
      rgba[p + 3] = reconstructed[src + 3];
    } else if (colorType === 2) {
      rgba[p] = reconstructed[src];
      rgba[p + 1] = reconstructed[src + 1];
      rgba[p + 2] = reconstructed[src + 2];
      rgba[p + 3] = 255;
    } else if (colorType === 4) {
      const g = reconstructed[src];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = reconstructed[src + 1];
    } else {
      const g = reconstructed[src];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = 255;
    }
  }

  return { width, height, channels: 4, pixels: rgba };
}

/**
 * Sample pixels from a real rendered WebGL2 `<canvas>` via Playwright's composited element screenshot
 * and verify that real 3D pixels are rendered (not solid black, not transparent, and not a flat blank clear).
 *
 * @param {import('playwright-core').Page} page
 * @param {{
 *   selector?: string,
 *   sampleGrid?: number,
 *   blackThreshold?: number,
 *   minNonBlackRatio?: number,
 *   minUniqueColorBuckets?: number,
 *   minLumaStdDev?: number,
 *   settleFrames?: number
 * }} [options]
 */
export async function sampleWebGLCanvasPixels(page, options = {}) {
  const {
    selector = 'canvas',
    sampleGrid = 48,
    blackThreshold = 4,
    minNonBlackRatio = 0.02,
    minUniqueColorBuckets = 4,
    minLumaStdDev = 1.5,
    settleFrames = 3,
  } = options;

  await page.evaluate(
    (frames) =>
      new Promise((resolve) => {
        let remaining = frames;
        const step = () => {
          if (remaining <= 0) resolve();
          else {
            remaining -= 1;
            requestAnimationFrame(step);
          }
        };
        requestAnimationFrame(step);
      }),
    settleFrames,
  );

  const locator = page.locator(selector).first();
  const count = await page.locator(selector).count();
  if (count === 0) {
    return {
      passed: false,
      selector,
      reason: `No canvas element matched selector "${selector}"`,
    };
  }

  const canvasMeta = await locator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      cssWidth: Math.round(rect.width),
      cssHeight: Math.round(rect.height),
      backingWidth: el.width,
      backingHeight: el.height,
    };
  });

  if (
    canvasMeta.cssWidth <= 0 ||
    canvasMeta.cssHeight <= 0 ||
    canvasMeta.backingWidth <= 0 ||
    canvasMeta.backingHeight <= 0
  ) {
    return {
      passed: false,
      selector,
      ...canvasMeta,
      reason: 'Canvas has zero CSS or backing store dimensions',
    };
  }

  const pngBuffer = await locator.screenshot({ type: 'png' });
  const { width, height, pixels } = decodePngBuffer(pngBuffer);

  const cols = Math.min(sampleGrid, width);
  const rows = Math.min(sampleGrid, height);
  let sampled = 0;
  let nonTransparent = 0;
  let nonBlack = 0;
  let lumaSum = 0;
  let lumaSqSum = 0;
  const colorBuckets = new Map();

  for (let gy = 0; gy < rows; gy++) {
    const y = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const x = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / cols));
      const idx = (y * width + x) * 4;
      const r = pixels[idx];
      const g = pixels[idx + 1];
      const b = pixels[idx + 2];
      const a = pixels[idx + 3];

      sampled += 1;
      if (a > 0) nonTransparent += 1;
      if (a > 0 && (r > blackThreshold || g > blackThreshold || b > blackThreshold)) {
        nonBlack += 1;
      }

      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumaSum += luma;
      lumaSqSum += luma * luma;

      // Quantize to 4-bit per channel buckets to detect real multi-toned 3D rendering vs flat clear color
      const bucket = `${r >> 4},${g >> 4},${b >> 4},${a >> 4}`;
      colorBuckets.set(bucket, (colorBuckets.get(bucket) || 0) + 1);
    }
  }

  const nonTransparentRatio = sampled > 0 ? nonTransparent / sampled : 0;
  const nonBlackRatio = sampled > 0 ? nonBlack / sampled : 0;
  const lumaMean = sampled > 0 ? lumaSum / sampled : 0;
  const lumaVariance = sampled > 0 ? Math.max(0, lumaSqSum / sampled - lumaMean * lumaMean) : 0;
  const lumaStdDev = Math.sqrt(lumaVariance);
  const uniqueColorBuckets = colorBuckets.size;

  let maxBucketCount = 0;
  for (const c of colorBuckets.values()) {
    if (c > maxBucketCount) maxBucketCount = c;
  }
  const dominantColorRatio = sampled > 0 ? maxBucketCount / sampled : 1;

  const isBlankTransparent = nonTransparent === 0;
  const isBlankBlack = nonBlackRatio < minNonBlackRatio;
  const isFlatSolidColor = uniqueColorBuckets < minUniqueColorBuckets && lumaStdDev < minLumaStdDev;

  const issues = [];
  if (isBlankTransparent) issues.push('Canvas pixels are 100% transparent');
  if (isBlankBlack) {
    issues.push(
      `Non-black pixel ratio ${(nonBlackRatio * 100).toFixed(2)}% < ${(minNonBlackRatio * 100).toFixed(2)}%`,
    );
  }
  if (isFlatSolidColor) {
    issues.push(
      `Canvas appears flat/unrendered (uniqueColorBuckets=${uniqueColorBuckets} < ${minUniqueColorBuckets}, lumaStdDev=${lumaStdDev.toFixed(2)} < ${minLumaStdDev})`,
    );
  }

  return {
    passed: issues.length === 0,
    selector,
    ...canvasMeta,
    screenshotWidth: width,
    screenshotHeight: height,
    sampledPixels: sampled,
    nonTransparentPixels: nonTransparent,
    nonBlackPixels: nonBlack,
    nonTransparentRatio: Number(nonTransparentRatio.toFixed(4)),
    nonBlackRatio: Number(nonBlackRatio.toFixed(4)),
    uniqueColorBuckets,
    lumaMean: Number(lumaMean.toFixed(2)),
    lumaStdDev: Number(lumaStdDev.toFixed(2)),
    dominantColorRatio: Number(dominantColorRatio.toFixed(4)),
    issues,
  };
}

/**
 * Convenience assertion wrapper around `sampleWebGLCanvasPixels`.
 */
export async function assertNonBlankWebGLCanvas(page, options = {}) {
  const result = await sampleWebGLCanvasPixels(page, options);
  assertE2E(
    result.passed,
    `WebGL canvas blank/invalid (${result.selector}): ${(result.issues || [result.reason]).join('; ')}`,
  );
  return result;
}

/**
 * Attach a network transfer size auditor to a Playwright page BEFORE navigation.
 * Uses Chrome DevTools Protocol (`Network.loadingFinished`) when available to capture exact
 * compressed wire bytes (`encodedDataLength`), with `content-length` / gzip fallback.
 *
 * Verifies Spec Section 10.3 budgets:
 * - Initial `/` load compressed transfer <= 250 KiB (excluding 3D/physics lazy chunks)
 * - Total compressed transfer <= 3 MiB (including all required assets)
 *
 * @param {import('playwright-core').Page} page
 * @param {{
 *   targetOrigin: string,
 *   initialUiMaxBytes?: number,
 *   totalMaxBytes?: number,
 *   lazyChunkPatterns?: readonly RegExp[]
 * }} options
 */
const DEFAULT_WEB_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../apps/web/dist',
);

async function measureDistFallbackGzipBytes(distDir, pathname) {
  if (!distDir || !pathname) return 0;
  try {
    const cleanPath = pathname.split('?')[0].split('#')[0];
    const rel = cleanPath === '/' || cleanPath === '' ? 'index.html' : cleanPath.replace(/^\/+/, '');
    const resolved = path.resolve(distDir, rel);
    if (!resolved.startsWith(path.resolve(distDir))) return 0;
    const raw = await fs.readFile(resolved);
    return zlib.gzipSync(raw, { level: 6 }).length;
  } catch {
    return 0;
  }
}

export async function createNetworkTransferAuditor(page, options) {
  const {
    targetOrigin,
    distDir = DEFAULT_WEB_DIST_DIR,
    initialUiMaxBytes = TRANSFER_BUDGETS.initialUiMaxBytes,
    totalMaxBytes = TRANSFER_BUDGETS.totalMaxBytes,
    lazyChunkPatterns = DEFAULT_LAZY_3D_PHYSICS_PATTERNS,
  } = options;

  let currentPhase = 'initial';
  /** @type {Map<string, any>} */
  const entriesByRequestId = new Map();
  /** @type {Array<any>} */
  const fallbackEntries = [];
  let cdp = null;

  const isLazy3dOrPhysicsUrl = (urlStr) => {
    try {
      const parsed = new URL(urlStr);
      return lazyChunkPatterns.some((re) => re.test(parsed.pathname));
    } catch {
      return lazyChunkPatterns.some((re) => re.test(urlStr));
    }
  };

  try {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');

    cdp.on('Network.requestWillBeSent', (params) => {
      if (!params.request?.url?.startsWith(targetOrigin)) return;
      entriesByRequestId.set(params.requestId, {
        requestId: params.requestId,
        url: params.request.url,
        pathname: new URL(params.request.url).pathname,
        phase: currentPhase,
        resourceType: params.type || 'Other',
        status: null,
        contentEncoding: null,
        encodedBytes: 0,
        finished: false,
        isLazy3dOrPhysics: isLazy3dOrPhysicsUrl(params.request.url),
      });
    });

    cdp.on('Network.responseReceived', (params) => {
      const entry = entriesByRequestId.get(params.requestId);
      if (!entry) return;
      entry.status = params.response.status;
      const headers = params.response.headers || {};
      entry.contentEncoding =
        headers['content-encoding'] || headers['Content-Encoding'] || null;
      const cl = headers['content-length'] || headers['Content-Length'];
      if (cl && Number.isFinite(Number(cl))) {
        entry.headerContentLength = Number(cl);
      }
      if (params.response.encodedDataLength > 0) {
        entry.encodedBytes = params.response.encodedDataLength;
      }
    });

    cdp.on('Network.loadingFinished', (params) => {
      const entry = entriesByRequestId.get(params.requestId);
      if (!entry) return;
      entry.finished = true;
      if (typeof params.encodedDataLength === 'number' && params.encodedDataLength >= 0) {
        entry.encodedBytes = params.encodedDataLength;
      } else if (typeof entry.headerContentLength === 'number') {
        entry.encodedBytes = entry.headerContentLength;
      }
    });
  } catch {
    cdp = null;
  }

  const pendingResponses = new Set();

  // Response listener capturing true compressed bytes (or gzip-level-6 when local vite preview omits Content-Encoding)
  const onResponse = (response) => {
    const url = response.url();
    if (!url.startsWith(targetOrigin)) return;
    const phaseAtCapture = currentPhase;
    const pathname = new URL(url).pathname;
    const task = (async () => {
      const headers = response.headers();
      const contentEncoding = headers['content-encoding'] || null;
      const cl = headers['content-length'] ? Number(headers['content-length']) : null;
      let bodyCompressedBytes = 0;
      let measurementMethod = 'content-length-fallback';

      try {
        const body = await response.body();
        // Playwright's response.body() always returns the decompressed payload.
        // Use Content-Length only when the server sent Content-Encoding with a fixed length;
        // otherwise (chunked gzip or uncompressed local preview) measure true gzip-level-6 bytes.
        if (contentEncoding && cl !== null && cl > 0) {
          bodyCompressedBytes = cl;
          measurementMethod = `wire-${contentEncoding}`;
        } else if (body && body.length > 0) {
          bodyCompressedBytes = zlib.gzipSync(body, { level: 6 }).length;
          measurementMethod = contentEncoding
            ? `gzip-level-6-from-body(${contentEncoding})`
            : 'gzip-level-6-over-local-preview';
        }
      } catch {
        if (contentEncoding && cl !== null && cl > 0) {
          bodyCompressedBytes = cl;
          measurementMethod = `wire-${contentEncoding}`;
        }
      }

      // E-5: Eliminate 0 B measurement gaps (e.g., worker-*.js where body/CDP length is 0)
      if (!bodyCompressedBytes || bodyCompressedBytes <= 0) {
        const distFallbackBytes = await measureDistFallbackGzipBytes(distDir, pathname);
        if (distFallbackBytes > 0) {
          bodyCompressedBytes = distFallbackBytes;
          measurementMethod = 'dist-gzip-level-6-fallback';
        }
      }

      fallbackEntries.push({
        url,
        pathname,
        phase: phaseAtCapture,
        status: response.status(),
        contentEncoding,
        compressedBytes: bodyCompressedBytes ?? 0,
        measurementMethod,
        isLazy3dOrPhysics: isLazy3dOrPhysicsUrl(url),
      });
    })();
    pendingResponses.add(task);
    task.finally(() => pendingResponses.delete(task));
  };

  page.on('response', onResponse);

  return {
    setPhase(phaseName) {
      currentPhase = phaseName;
    },
    async evaluate() {
      if (pendingResponses.size > 0) {
        await Promise.allSettled(Array.from(pendingResponses));
      }
      const cdpEntries = Array.from(entriesByRequestId.values());
      const rawRecords = [];

      if (fallbackEntries.length > 0) {
        for (const e of fallbackEntries) {
          rawRecords.push({
            url: e.url,
            pathname: e.pathname,
            phase: e.phase,
            status: e.status,
            compressedBytes: e.compressedBytes,
            measurementMethod: e.measurementMethod,
            isLazy3dOrPhysics: e.isLazy3dOrPhysics,
          });
        }
      }

      // Merge any CDP-only resources (e.g., worker subresources not emitted on page 'response')
      const seenInFallback = new Set(rawRecords.map((r) => r.pathname));
      for (const e of cdpEntries) {
        if (seenInFallback.has(e.pathname)) continue;
        let bytes = e.encodedBytes > 0 ? e.encodedBytes : 0;
        let method = e.contentEncoding ? `cdp-${e.contentEncoding}` : 'cdp-encoded';
        if (bytes <= 0) {
          const distBytes = await measureDistFallbackGzipBytes(distDir, e.pathname);
          if (distBytes > 0) {
            bytes = distBytes;
            method = 'dist-gzip-level-6-fallback';
          }
        }
        rawRecords.push({
          url: e.url,
          pathname: e.pathname,
          phase: e.phase,
          status: e.status,
          compressedBytes: bytes,
          measurementMethod: method,
          isLazy3dOrPhysics: e.isLazy3dOrPhysics,
        });
      }

      // E-5: Deduplicate by URL pathname so the same resource (e.g. rapier_wasm3d_bg-*.wasm)
      // is never double-counted in initial or total transfer budgets.
      const dedupByPathname = new Map();
      let duplicateRequestCount = 0;
      for (const rec of rawRecords) {
        const existing = dedupByPathname.get(rec.pathname);
        if (!existing) {
          dedupByPathname.set(rec.pathname, { ...rec, fetchCount: 1 });
        } else {
          duplicateRequestCount += 1;
          existing.fetchCount += 1;
          // Preserve earliest phase ('initial' takes precedence over later phases)
          if (rec.phase === 'initial') {
            existing.phase = 'initial';
          }
          // Prefer non-zero measured byte length if earlier entry was 0
          if (rec.compressedBytes > existing.compressedBytes) {
            existing.compressedBytes = rec.compressedBytes;
            existing.measurementMethod = rec.measurementMethod;
          }
        }
      }

      // Final safety pass: ensure no deduplicated entry remains 0 B if the asset exists in distDir
      const records = Array.from(dedupByPathname.values());
      for (const rec of records) {
        if (rec.compressedBytes <= 0) {
          const distBytes = await measureDistFallbackGzipBytes(distDir, rec.pathname);
          if (distBytes > 0) {
            rec.compressedBytes = distBytes;
            rec.measurementMethod = 'dist-gzip-level-6-fallback';
          }
        }
      }

      const is3dUrl = (pathname) => DEFAULT_3D_CHUNK_PATTERNS.some((re) => re.test(pathname));
      const isPhysicsWasmUrl = (pathname) => DEFAULT_PHYSICS_WASM_PATTERNS.some((re) => re.test(pathname));

      const initialRecords = records.filter((r) => r.phase === 'initial');
      const initial3dRecords = initialRecords.filter((r) => is3dUrl(r.pathname));
      const initialPhysicsRecords = initialRecords.filter((r) => isPhysicsWasmUrl(r.pathname));
      // NEVER subtract or exclude 3D chunks from initialUiBytes! Only P0/P1 background physics WASM
      // (Spec 10.3: 物理・3Dを除く) is separated into initialPhysicsBytes, while any 3D chunk on '/'
      // both counts against initialUiBytes AND triggers an explicit hard failure.
      const initialUiRecords = initialRecords.filter((r) => !isPhysicsWasmUrl(r.pathname));

      const initialUiBytes = initialUiRecords.reduce((s, r) => s + r.compressedBytes, 0);
      const initialAllRequestsBytes = initialRecords.reduce((s, r) => s + r.compressedBytes, 0);
      const totalBytes = records.reduce((s, r) => s + r.compressedBytes, 0);

      const zeroInitial3dChunks = initial3dRecords.length === 0;
      const initialUiWithinBudget = initialUiBytes <= initialUiMaxBytes;
      const totalWithinBudget = totalBytes <= totalMaxBytes;

      const issues = [];
      if (!zeroInitial3dChunks) {
        issues.push(
          `Forbidden 3D/Three.js chunk(s) fetched during initial '/' load: ${initial3dRecords.map((r) => r.pathname).join(', ')}`,
        );
      }
      if (!initialUiWithinBudget) {
        issues.push(
          `Initial UI compressed transfer ${initialUiBytes} B (${(initialUiBytes / 1024).toFixed(1)} KiB) exceeds budget ${initialUiMaxBytes} B (${(initialUiMaxBytes / 1024).toFixed(1)} KiB)`,
        );
      }
      if (!totalWithinBudget) {
        issues.push(
          `Total compressed transfer ${totalBytes} B (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB) exceeds budget ${totalMaxBytes} B (${(totalMaxBytes / (1024 * 1024)).toFixed(2)} MiB)`,
        );
      }

      return {
        passed: zeroInitial3dChunks && initialUiWithinBudget && totalWithinBudget,
        budgets: {
          initialUiMaxBytes,
          totalMaxBytes,
        },
        initialUiBytes,
        initialUiKiB: Number((initialUiBytes / 1024).toFixed(2)),
        initialAllRequestsBytes,
        initialAllRequestsKiB: Number((initialAllRequestsBytes / 1024).toFixed(2)),
        initial3dChunkCount: initial3dRecords.length,
        initial3dChunks: initial3dRecords.map((r) => ({
          pathname: r.pathname,
          compressedBytes: r.compressedBytes,
        })),
        initialPhysicsChunkCount: initialPhysicsRecords.length,
        initialPhysicsChunks: initialPhysicsRecords.map((r) => ({
          pathname: r.pathname,
          compressedBytes: r.compressedBytes,
        })),
        totalBytes,
        totalMiB: Number((totalBytes / (1024 * 1024)).toFixed(3)),
        zeroInitial3dChunks,
        initialUiWithinBudget,
        totalWithinBudget,
        requestCount: records.length,
        rawRequestCount: rawRecords.length,
        duplicateRequestCount,
        records,
        issues,
      };
    },
    async dispose() {
      page.off('response', onResponse);
      if (cdp) {
        await cdp.detach().catch(() => {});
      }
    },
  };
}

/**
 * Build an honest, canonical P4/P5 environment & gate report.
 * Unconditionally forces `p2p3LiveIntegration`, `realDeviceIos`, `realDeviceAndroid`,
 * `crossBrowserFirefox`, and `crossBrowserWebKit` to `'NOT_RUN'`.
 *
 * @param {{
 *   runtimeCapabilities?: Record<string, any>,
 *   launchMeta?: Record<string, any>,
 *   automatedGates?: Record<string, 'PASS' | 'FAIL' | 'NOT_RUN'>,
 *   viewportAudit?: Record<string, any>,
 *   canvasSampling?: Record<string, any>,
 *   networkTransfer?: Record<string, any>,
 *   consoleErrors?: string[],
 *   pageErrors?: string[],
 *   extra?: Record<string, any>
 * }} input
 */
export function buildP4P5GateReport(input = {}) {
  const {
    runtimeCapabilities = {},
    launchMeta = {},
    automatedGates = {},
    viewportAudit = null,
    canvasSampling = null,
    networkTransfer = null,
    consoleErrors = [],
    pageErrors = [],
    extra = {},
  } = input;

  // Merge automated gates first, then unconditionally overwrite mandatory NOT_RUN gates
  const gates = {
    ...automatedGates,
    ...FORCED_NOT_RUN_GATES,
  };

  // Explicit defensive check so no caller can sneak in a non-NOT_RUN value
  for (const key of Object.keys(FORCED_NOT_RUN_GATES)) {
    gates[key] = 'NOT_RUN';
  }

  const automatedEntries = Object.entries(automatedGates).filter(
    ([key]) => !(key in FORCED_NOT_RUN_GATES),
  );
  const failedAutomatedGates = automatedEntries
    .filter(([, status]) => status !== 'PASS')
    .map(([key]) => key);

  const hasErrors = consoleErrors.length > 0 || pageErrors.length > 0;
  const viewportPassed = viewportAudit ? viewportAudit.passed === true : true;
  const canvasPassed = canvasSampling ? canvasSampling.passed === true : true;
  const transferPassed = networkTransfer ? networkTransfer.passed === true : true;

  const allAutomatedPassed =
    failedAutomatedGates.length === 0 &&
    !hasErrors &&
    viewportPassed &&
    canvasPassed &&
    transferPassed;

  return {
    reportVersion: '1.0-p4p5',
    generatedAt: new Date().toISOString(),
    overallStatus: allAutomatedPassed ? 'PASS_WITH_NOT_RUN_GATES' : 'FAIL',
    allAutomatedPassed,
    failedAutomatedGates,
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      chromiumPath: launchMeta.executablePath || DEFAULT_CHROMIUM_PATH,
      socketProbeBytes: launchMeta.socketProbeBytes ?? null,
      swiftShaderWebGL2: true,
      gpuTimerMode: 'SWIFTSHADER_SOFTWARE_EMULATED',
      hardwareGpuTimeMs: null,
      ...runtimeCapabilities,
    },
    gates,
    notRunReasons: { ...FORCED_NOT_RUN_REASONS },
    audits: {
      viewportAudit,
      canvasSampling,
      networkTransfer,
    },
    diagnostics: {
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      consoleErrors,
      pageErrors,
    },
    ...extra,
  };
}
