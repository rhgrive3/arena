import type * as THREE from 'three';

/**
 * Render Performance Monitor & Budget Auditor (FORGE ARENA Design Spec v1.3, Sections 10.1 & 10.3).
 *
 * Key honesty guarantees (Section 10.3):
 * - JS heap size uses `performance.memory?.usedJSHeapSize ?? null` and honestly reports `null`
 *   on iOS Safari, Firefox, and browsers where the non-standard memory API is unavailable.
 * - GPU elapsed time uses `EXT_disjoint_timer_query_webgl2` when present. When unavailable,
 *   reports `gpuTimerAvailable: false` and `gpuTimeMs: null` — NEVER fakes CPU time as GPU time.
 */

export interface PercentileStats {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly mean: number;
  readonly max: number;
}

export interface GpuTrackedAssetsSnapshot {
  readonly geometries: number;
  readonly textures: number;
}

export interface PerfBudgetTargets {
  readonly representativeDrawCallsMax: number;
  readonly absoluteDrawCallsMax: number;
  readonly representativeTrianglesMax: number;
  readonly absoluteTrianglesMax: number;
  readonly representativeFrameIntervalP95Ms: number;
  readonly maxMachineFrameIntervalP95Ms: number;
}

export const PERF_BUDGET_TARGETS: PerfBudgetTargets = Object.freeze({
  representativeDrawCallsMax: 100,
  absoluteDrawCallsMax: 200,
  representativeTrianglesMax: 100_000,
  absoluteTrianglesMax: 200_000,
  representativeFrameIntervalP95Ms: 16.8,
  maxMachineFrameIntervalP95Ms: 33.5,
});

export type BudgetTierStatus = 'within-representative' | 'within-max' | 'over-budget';

export interface PerfBudgetStatus {
  readonly drawCalls: BudgetTierStatus;
  readonly triangles: BudgetTierStatus;
  readonly frameIntervalP95: BudgetTierStatus;
  readonly withinRepresentativeBudget: boolean;
  readonly withinMaxBudget: boolean;
}

export interface RenderPerfSnapshot {
  readonly sampleCount: number;
  readonly frameIntervalMs: PercentileStats;
  readonly cpuRenderMs: PercentileStats;
  readonly estimatedFps: number;
  readonly drawCalls: number;
  readonly triangles: number;
  readonly gpuAssets: GpuTrackedAssetsSnapshot;
  readonly jsHeapUsedBytes: number | null;
  readonly jsHeapApiAvailable: boolean;
  readonly gpuTimerAvailable: boolean;
  readonly gpuTimeMs: number | null;
  readonly gpuTimeStatsMs: PercentileStats | null;
  readonly budget: PerfBudgetStatus;
}

export interface RenderPerfMonitorOptions {
  /** Maximum number of rolling frame samples retained (default: 120). */
  readonly windowSize?: number;
  /** Maximum pending WebGL2 timer queries kept in flight (default: 8). */
  readonly maxPendingGpuQueries?: number;
}

export interface ManualFrameSample {
  readonly frameIntervalMs?: number;
  readonly cpuRenderMs: number;
  readonly drawCalls?: number;
  readonly triangles?: number;
  readonly geometries?: number;
  readonly textures?: number;
  readonly gpuTimeMs?: number | null;
}

interface PerformanceMemoryLike {
  readonly usedJSHeapSize: number;
  readonly totalJSHeapSize?: number;
  readonly jsHeapSizeLimit?: number;
}

interface PerformanceWithMemory extends Performance {
  readonly memory?: PerformanceMemoryLike;
}

interface ExtDisjointTimerQueryWebGL2 {
  readonly QUERY_COUNTER_BITS_EXT: number;
  readonly TIME_ELAPSED_EXT: number;
  readonly TIMESTAMP_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

const DEFAULT_WINDOW_SIZE = 120;
const DEFAULT_MAX_PENDING_GPU_QUERIES = 8;

/**
 * Computes exact p50, p95, p99, mean, and max over a finite numeric array.
 * Uses linear interpolation on the sorted sample array (inclusive index `p * (n - 1)`).
 */
export function computePercentiles(samples: readonly number[]): PercentileStats {
  const count = samples.length;
  if (count === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, mean: 0, max: 0 };
  }

  const sorted = samples.slice().sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    sum += sorted[i]!;
  }

  const pick = (fraction: number): number => {
    if (count === 1) return sorted[0]!;
    const idx = fraction * (count - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const loVal = sorted[lo]!;
    if (lo === hi) return loVal;
    const hiVal = sorted[hi]!;
    return loVal + (hiVal - loVal) * (idx - lo);
  };

  return {
    count,
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    mean: sum / count,
    max: sorted[count - 1]!,
  };
}

/**
 * Evaluates current render metrics against Spec v1.3 Section 10.3 budgets.
 */
export function evaluatePerfBudget(
  drawCalls: number,
  triangles: number,
  frameIntervalP95Ms: number,
  targets: PerfBudgetTargets = PERF_BUDGET_TARGETS,
): PerfBudgetStatus {
  const classify = (value: number, repMax: number, absMax: number): BudgetTierStatus => {
    if (value <= repMax) return 'within-representative';
    if (value <= absMax) return 'within-max';
    return 'over-budget';
  };

  const drawCallsStatus = classify(
    drawCalls,
    targets.representativeDrawCallsMax,
    targets.absoluteDrawCallsMax,
  );
  const trianglesStatus = classify(
    triangles,
    targets.representativeTrianglesMax,
    targets.absoluteTrianglesMax,
  );
  const frameP95Status = classify(
    frameIntervalP95Ms,
    targets.representativeFrameIntervalP95Ms,
    targets.maxMachineFrameIntervalP95Ms,
  );

  const withinRepresentativeBudget =
    drawCallsStatus === 'within-representative' &&
    trianglesStatus === 'within-representative' &&
    frameP95Status === 'within-representative';

  const withinMaxBudget =
    drawCallsStatus !== 'over-budget' &&
    trianglesStatus !== 'over-budget' &&
    frameP95Status !== 'over-budget';

  return {
    drawCalls: drawCallsStatus,
    triangles: trianglesStatus,
    frameIntervalP95: frameP95Status,
    withinRepresentativeBudget,
    withinMaxBudget,
  };
}

/**
 * Safely reads `performance.memory.usedJSHeapSize` when available; returns `null`
 * on iOS Safari, Firefox, and environments without the non-standard memory API.
 */
export function readJsHeapUsedBytes(): number | null {
  if (typeof performance === 'undefined') return null;
  const perf = performance as PerformanceWithMemory;
  const used = perf.memory?.usedJSHeapSize;
  return typeof used === 'number' && Number.isFinite(used) ? used : null;
}

class RollingNumberBuffer {
  private readonly capacity: number;
  private readonly values: number[] = [];
  private cursor = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  push(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    if (this.values.length < this.capacity) {
      this.values.push(value);
    } else {
      this.values[this.cursor] = value;
      this.cursor = (this.cursor + 1) % this.capacity;
    }
  }

  toArray(): number[] {
    return this.values.slice();
  }

  get length(): number {
    return this.values.length;
  }

  clear(): void {
    this.values.length = 0;
    this.cursor = 0;
  }
}

export class RenderPerfMonitor {
  private readonly frameIntervals: RollingNumberBuffer;
  private readonly cpuRenderTimes: RollingNumberBuffer;
  private readonly gpuRenderTimes: RollingNumberBuffer;
  private readonly maxPendingGpuQueries: number;

  private lastFrameStartMs: number | null = null;
  private currentFrameStartMs: number | null = null;

  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private lastGeometries = 0;
  private lastTextures = 0;

  private lastHudEmitMs: number | null = null;

  // WebGL2 EXT_disjoint_timer_query_webgl2 state
  private gl: WebGL2RenderingContext | null = null;
  private timerExt: ExtDisjointTimerQueryWebGL2 | null = null;
  private activeQuery: WebGLQuery | null = null;
  private pendingQueries: WebGLQuery[] = [];
  private lastGpuTimeMs: number | null = null;

  constructor(options: RenderPerfMonitorOptions = {}) {
    const windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
    this.maxPendingGpuQueries = Math.max(
      1,
      Math.floor(options.maxPendingGpuQueries ?? DEFAULT_MAX_PENDING_GPU_QUERIES),
    );
    this.frameIntervals = new RollingNumberBuffer(windowSize);
    this.cpuRenderTimes = new RollingNumberBuffer(windowSize);
    this.gpuRenderTimes = new RollingNumberBuffer(windowSize);
  }

  /**
   * Attaches a Three.js WebGLRenderer to probe `EXT_disjoint_timer_query_webgl2`.
   * If the extension is unavailable (e.g. iOS/WebKit or software WebGL), GPU timing
   * honestly reports `gpuTimerAvailable: false, gpuTimeMs: null`.
   */
  attachRenderer(renderer: THREE.WebGLRenderer): void {
    this.detachRenderer();

    const ctx = renderer.getContext();
    if (typeof WebGL2RenderingContext !== 'undefined' && ctx instanceof WebGL2RenderingContext) {
      this.gl = ctx;
      if (!ctx.isContextLost()) {
        const ext = ctx.getExtension('EXT_disjoint_timer_query_webgl2') as
          | ExtDisjointTimerQueryWebGL2
          | null;
        this.timerExt = ext ?? null;
      }
    }
  }

  /**
   * Detaches the current WebGL2 context and frees any pending timer queries.
   * Safe to call on `webglcontextlost` or before renderer recreation.
   */
  detachRenderer(): void {
    if (this.gl && !this.gl.isContextLost()) {
      if (this.activeQuery) {
        try {
          if (this.timerExt) {
            this.gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
          }
          this.gl.deleteQuery(this.activeQuery);
        } catch {
          // Ignore errors during context teardown
        }
      }
      for (const query of this.pendingQueries) {
        try {
          this.gl.deleteQuery(query);
        } catch {
          // Ignore errors during context teardown
        }
      }
    }
    this.activeQuery = null;
    this.pendingQueries = [];
    this.timerExt = null;
    this.gl = null;
  }

  /**
   * Marks the start of a render frame. Call immediately before `renderer.render(...)`.
   */
  beginFrame(
    nowMs: number = performance.now(),
    renderStartMs?: number,
  ): void {
    if (this.lastFrameStartMs !== null) {
      const interval = nowMs - this.lastFrameStartMs;
      if (Number.isFinite(interval) && interval >= 0) {
        this.frameIntervals.push(interval);
      }
    }
    this.lastFrameStartMs = nowMs;
    this.currentFrameStartMs = renderStartMs ?? nowMs;

    this.pollCompletedGpuQueries();
    this.beginGpuQuery();
  }

  /**
   * Marks the end of a render frame. Call immediately after `renderer.render(...)`.
   */
  endFrame(
    renderer?: THREE.WebGLRenderer,
    nowMs: number = performance.now(),
    explicitCpuRenderMs?: number,
  ): void {
    this.endGpuQuery();

    if (explicitCpuRenderMs !== undefined) {
      if (Number.isFinite(explicitCpuRenderMs) && explicitCpuRenderMs >= 0) {
        this.cpuRenderTimes.push(explicitCpuRenderMs);
      }
      this.currentFrameStartMs = null;
    } else if (this.currentFrameStartMs !== null) {
      const cpuMs = nowMs - this.currentFrameStartMs;
      if (Number.isFinite(cpuMs) && cpuMs >= 0) {
        this.cpuRenderTimes.push(cpuMs);
      }
      this.currentFrameStartMs = null;
    }

    if (renderer) {
      this.lastDrawCalls = renderer.info.render.calls;
      this.lastTriangles = renderer.info.render.triangles;
      this.lastGeometries = renderer.info.memory.geometries;
      this.lastTextures = renderer.info.memory.textures;
    }
  }

  /**
   * Records a synthetic/manual frame sample (useful for headless testing and offline audits).
   */
  recordFrameSample(sample: ManualFrameSample): void {
    if (sample.frameIntervalMs !== undefined) {
      this.frameIntervals.push(sample.frameIntervalMs);
    }
    this.cpuRenderTimes.push(sample.cpuRenderMs);
    if (sample.drawCalls !== undefined) this.lastDrawCalls = sample.drawCalls;
    if (sample.triangles !== undefined) this.lastTriangles = sample.triangles;
    if (sample.geometries !== undefined) this.lastGeometries = sample.geometries;
    if (sample.textures !== undefined) this.lastTextures = sample.textures;
    if (typeof sample.gpuTimeMs === 'number' && Number.isFinite(sample.gpuTimeMs)) {
      this.lastGpuTimeMs = sample.gpuTimeMs;
      this.gpuRenderTimes.push(sample.gpuTimeMs);
    }
  }

  /**
   * Resets frame timestamp tracking after a pause (e.g., `document.hidden` or context loss)
   * so the next resumed frame does not record an artificial multi-second interval spike.
   */
  notifyPause(): void {
    this.lastFrameStartMs = null;
    this.currentFrameStartMs = null;
  }

  /**
   * HUD throttling helper (Section 10.1): decouples 5-10Hz DOM updates from the 60Hz
   * WebGL render loop. Returns `true` when at least `1000 / hz` ms have elapsed since
   * the previous emission.
   */
  shouldEmitHud(nowMs: number, hz = 8): boolean {
    if (!Number.isFinite(nowMs)) return false;
    const safeHz = Number.isFinite(hz) && hz > 0 ? hz : 8;
    const intervalMs = 1000 / safeHz;

    if (this.lastHudEmitMs === null || nowMs - this.lastHudEmitMs >= intervalMs) {
      this.lastHudEmitMs = nowMs;
      return true;
    }
    return false;
  }

  /**
   * Returns whether real WebGL2 GPU timer queries are available on the attached context.
   */
  isGpuTimerAvailable(): boolean {
    return this.gl !== null && this.timerExt !== null && !this.gl.isContextLost();
  }

  /**
   * Computes a point-in-time performance & budget snapshot.
   */
  getSnapshot(): RenderPerfSnapshot {
    const frameIntervalStats = computePercentiles(this.frameIntervals.toArray());
    const cpuRenderStats = computePercentiles(this.cpuRenderTimes.toArray());
    const estimatedFps =
      frameIntervalStats.mean > 0 ? 1000 / frameIntervalStats.mean : 0;

    const jsHeapUsedBytes = readJsHeapUsedBytes();
    const gpuTimerAvailable = this.isGpuTimerAvailable();

    // Never report a GPU time when the GPU timer extension is unavailable
    const gpuTimeMs = gpuTimerAvailable ? this.lastGpuTimeMs : null;
    const gpuTimeStatsMs =
      gpuTimerAvailable && this.gpuRenderTimes.length > 0
        ? computePercentiles(this.gpuRenderTimes.toArray())
        : null;

    const budget = evaluatePerfBudget(
      this.lastDrawCalls,
      this.lastTriangles,
      frameIntervalStats.p95,
    );

    return {
      sampleCount: frameIntervalStats.count,
      frameIntervalMs: frameIntervalStats,
      cpuRenderMs: cpuRenderStats,
      estimatedFps,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      gpuAssets: {
        geometries: this.lastGeometries,
        textures: this.lastTextures,
      },
      jsHeapUsedBytes,
      jsHeapApiAvailable: jsHeapUsedBytes !== null,
      gpuTimerAvailable,
      gpuTimeMs,
      gpuTimeStatsMs,
      budget,
    };
  }

  /**
   * Clears rolling statistics without detaching the WebGL2 renderer.
   */
  reset(): void {
    this.frameIntervals.clear();
    this.cpuRenderTimes.clear();
    this.gpuRenderTimes.clear();
    this.lastFrameStartMs = null;
    this.currentFrameStartMs = null;
    this.lastDrawCalls = 0;
    this.lastTriangles = 0;
    this.lastGeometries = 0;
    this.lastTextures = 0;
    this.lastGpuTimeMs = null;
    this.lastHudEmitMs = null;
  }

  /**
   * Releases all WebGL2 query handles and clears all rolling state.
   */
  dispose(): void {
    this.detachRenderer();
    this.reset();
  }

  private beginGpuQuery(): void {
    if (!this.gl || !this.timerExt || this.gl.isContextLost()) return;
    if (this.activeQuery !== null) return;
    if (this.pendingQueries.length >= this.maxPendingGpuQueries) return;

    const query = this.gl.createQuery();
    if (!query) return;

    try {
      this.gl.beginQuery(this.timerExt.TIME_ELAPSED_EXT, query);
      this.activeQuery = query;
    } catch {
      this.gl.deleteQuery(query);
      this.activeQuery = null;
    }
  }

  private endGpuQuery(): void {
    if (!this.gl || !this.timerExt || !this.activeQuery) return;
    const query = this.activeQuery;
    this.activeQuery = null;

    if (this.gl.isContextLost()) {
      return;
    }

    try {
      this.gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
      this.pendingQueries.push(query);
    } catch {
      this.gl.deleteQuery(query);
    }
  }

  private pollCompletedGpuQueries(): void {
    if (!this.gl || !this.timerExt || this.pendingQueries.length === 0) return;
    if (this.gl.isContextLost()) {
      this.pendingQueries = [];
      return;
    }

    const disjoint = Boolean(this.gl.getParameter(this.timerExt.GPU_DISJOINT_EXT));

    while (this.pendingQueries.length > 0) {
      const oldest = this.pendingQueries[0]!;
      const available = Boolean(
        this.gl.getQueryParameter(oldest, this.gl.QUERY_RESULT_AVAILABLE),
      );
      if (!available) break;

      this.pendingQueries.shift();

      if (!disjoint) {
        const elapsedNs = Number(
          this.gl.getQueryParameter(oldest, this.gl.QUERY_RESULT),
        );
        if (Number.isFinite(elapsedNs) && elapsedNs >= 0) {
          const elapsedMs = elapsedNs / 1_000_000;
          this.lastGpuTimeMs = elapsedMs;
          this.gpuRenderTimes.push(elapsedMs);
        }
      }

      this.gl.deleteQuery(oldest);
    }
  }
}
