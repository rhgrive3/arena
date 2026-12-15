import { describe, expect, it } from 'vitest';
import * as RAPIER from '@dimforge/rapier3d-deterministic';
import {
  INTERNAL_DELTA,
  INTERNAL_SUBSTEPS,
  MAX_CCD_SUBSTEPS,
  OUTER_TICK_HZ,
  SOLVER_ITERATIONS,
  buildMaxScaleFixture,
  buildRepresentativeRoverFixture,
  computeLatencyStats,
  createOptimizedRunner,
  readMemorySnapshot,
  restoreWorldWithPipeline,
  runABOptimizationComparison,
  runSnapshotRestoreBenchmark,
  runTickAndStabilityBenchmark,
  runWorldLifecycleLeakCheck,
  type LatencyStats,
  type MemorySnapshot,
  type PhysicsFixture,
  type StabilityReport,
} from '../../packages/physics-probes/src/max-scale-fixture';

interface NodeFsLike {
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  writeFileSync(path: string, data: string, encoding: string): void;
  existsSync(path: string): boolean;
}

interface NodeOsLike {
  cpus(): { model: string }[];
}

interface NodePathLike {
  resolve(...paths: string[]): string;
  dirname(p: string): string;
}

interface NodeProcessLike {
  version: string;
  platform: string;
  arch: string;
  env?: Record<string, string | undefined>;
  cwd(): string;
}

interface ColdVsWarmRestoreResult {
  readonly fixtureName: string;
  readonly snapshotBytes: number;
  readonly coldIterations: number;
  readonly warmIterations: number;
  readonly coldFirstRestoreMs: number;
  readonly coldPipelineStats: LatencyStats;
  readonly warmPipelineStats: LatencyStats;
  readonly warmVsColdP50ImprovementPct: number;
  readonly warmVsColdP95ImprovementPct: number;
  readonly warmVsColdMeanImprovementPct: number;
  readonly coldMemoryBefore: MemorySnapshot;
  readonly coldMemoryAfter: MemorySnapshot;
  readonly coldWasmMemoryDeltaBytes: number | null;
  readonly warmMemoryBefore: MemorySnapshot;
  readonly warmMemoryAfter: MemorySnapshot;
  readonly warmWasmMemoryDeltaBytes: number | null;
  readonly coldHandleReacquisitionVerified: boolean;
  readonly warmHandleReacquisitionVerified: boolean;
  readonly coldVsWarmBitExact: boolean;
}

async function loadNodeModules(): Promise<{
  fs: NodeFsLike;
  os: NodeOsLike;
  path: NodePathLike;
  proc: NodeProcessLike;
}> {
  const fsSpec = 'node:fs';
  const osSpec = 'node:os';
  const pathSpec = 'node:path';
  const [fsMod, osMod, pathMod] = await Promise.all([
    import(/* @vite-ignore */ fsSpec) as Promise<NodeFsLike>,
    import(/* @vite-ignore */ osSpec) as Promise<NodeOsLike>,
    import(/* @vite-ignore */ pathSpec) as Promise<NodePathLike>,
  ]);
  const proc = (globalThis as unknown as { process: NodeProcessLike }).process;
  return { fs: fsMod, os: osMod, path: pathMod, proc };
}

async function tryGetRapierWasmMemory(): Promise<WebAssembly.Memory | null> {
  try {
    // Load the underlying WASM module directly in Vitest/Node to inspect linear memory size
    const wasmMod = (await import(
      '../../node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm'
    )) as { memory?: WebAssembly.Memory };
    return wasmMod.memory instanceof WebAssembly.Memory ? wasmMod.memory : null;
  } catch {
    return null;
  }
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Enforces Number.isFinite and ordering invariants on every LatencyStats field
 * so a NaN or Infinity can never silently pass a threshold comparison.
 */
function assertFiniteLatencyStats(stats: LatencyStats, label: string, expectedCount?: number): void {
  expect(Number.isFinite(stats.count), `${label}.count must be finite`).toBe(true);
  expect(stats.count, `${label}.count must be > 0`).toBeGreaterThan(0);
  if (expectedCount !== undefined) {
    expect(stats.count, `${label}.count`).toBe(expectedCount);
  }
  for (const [key, val] of [
    ['minMs', stats.minMs],
    ['meanMs', stats.meanMs],
    ['p50Ms', stats.p50Ms],
    ['p95Ms', stats.p95Ms],
    ['p99Ms', stats.p99Ms],
    ['maxMs', stats.maxMs],
    ['totalMs', stats.totalMs],
  ] as const) {
    expect(Number.isFinite(val), `${label}.${key} must be finite (got ${val})`).toBe(true);
    expect(val, `${label}.${key} must be >= 0`).toBeGreaterThanOrEqual(0);
  }
  expect(stats.minMs, `${label}: minMs <= p50Ms`).toBeLessThanOrEqual(stats.p50Ms);
  expect(stats.p50Ms, `${label}: p50Ms <= p95Ms`).toBeLessThanOrEqual(stats.p95Ms);
  expect(stats.p95Ms, `${label}: p95Ms <= p99Ms`).toBeLessThanOrEqual(stats.p99Ms);
  expect(stats.p99Ms, `${label}: p99Ms <= maxMs`).toBeLessThanOrEqual(stats.maxMs);
}

/**
 * Enforces Number.isFinite on every numeric metric in StabilityReport so
 * NaN-blind max/min trackers can never silently hide a divergence.
 */
function assertFiniteStabilityReport(stability: StabilityReport, label: string): void {
  expect(stability.allFinite, `${label}.allFinite`).toBe(true);
  for (const [key, val] of [
    ['ticksExecuted', stability.ticksExecuted],
    ['simulatedSeconds', stability.simulatedSeconds],
    ['maxJointAnchorErrorM', stability.maxJointAnchorErrorM],
    ['maxLinearSpeedMps', stability.maxLinearSpeedMps],
    ['maxAngularSpeedRadps', stability.maxAngularSpeedRadps],
    ['minBodyYM', stability.minBodyYM],
    ['minColliderLowestYM', stability.minColliderLowestYM],
    ['earlyP95Ms', stability.earlyP95Ms],
    ['lateP95Ms', stability.lateP95Ms],
    ['stepTimeRatioLateOverEarly', stability.stepTimeRatioLateOverEarly],
  ] as const) {
    expect(Number.isFinite(val), `${label}.${key} must be finite (got ${val})`).toBe(true);
  }
  expect(stability.maxJointAnchorErrorM, `${label}.maxJointAnchorErrorM >= 0`).toBeGreaterThanOrEqual(0);
  expect(stability.maxLinearSpeedMps, `${label}.maxLinearSpeedMps >= 0`).toBeGreaterThanOrEqual(0);
  expect(stability.maxAngularSpeedRadps, `${label}.maxAngularSpeedRadps >= 0`).toBeGreaterThanOrEqual(0);
  expect(stability.earlyP95Ms, `${label}.earlyP95Ms >= 0`).toBeGreaterThanOrEqual(0);
  expect(stability.lateP95Ms, `${label}.lateP95Ms >= 0`).toBeGreaterThanOrEqual(0);
  expect(stability.stepTimeRatioLateOverEarly, `${label}.stepTimeRatioLateOverEarly > 0`).toBeGreaterThan(0);
}

function assertFiniteMemorySnapshot(snap: MemorySnapshot, label: string): void {
  expect(snap.wasmMemoryBytes, `${label}.wasmMemoryBytes must not be null`).not.toBeNull();
  expect(Number.isFinite(snap.wasmMemoryBytes!), `${label}.wasmMemoryBytes must be finite`).toBe(true);
  expect(snap.wasmMemoryBytes!, `${label}.wasmMemoryBytes must be > 0`).toBeGreaterThan(0);
  if (snap.jsHeapUsedBytes !== null) {
    expect(Number.isFinite(snap.jsHeapUsedBytes), `${label}.jsHeapUsedBytes must be finite`).toBe(true);
  }
  if (snap.jsHeapTotalBytes !== null) {
    expect(Number.isFinite(snap.jsHeapTotalBytes), `${label}.jsHeapTotalBytes must be finite`).toBe(true);
  }
}

/**
 * Independent Cold vs Warm Restore Benchmark (Req #11):
 * Compares restoring a snapshot with a freshly constructed SerializationPipeline
 * per restore (cold path) against a warmed, reused SerializationPipeline (warm path),
 * measuring both latency distribution and WASM linear memory delta.
 */
function runColdVsWarmRestoreBenchmark(
  buildFixture: () => PhysicsFixture,
  options: {
    readonly settleTicks?: number;
    readonly coldIterations?: number;
    readonly warmIterations?: number;
    readonly warmupRestores?: number;
    readonly wasmMemory: WebAssembly.Memory | null;
  },
): ColdVsWarmRestoreResult {
  const settleTicks = options.settleTicks ?? 60;
  const coldIterations = options.coldIterations ?? 30;
  const warmIterations = options.warmIterations ?? 50;
  const warmupRestores = options.warmupRestores ?? 5;
  const wasmMemory = options.wasmMemory;

  const fixture = buildFixture();
  const runner = createOptimizedRunner(fixture);
  try {
    for (let t = 0; t < settleTicks; t++) {
      runner.stepOuterTick(t, true);
    }
    const snap = fixture.world.takeSnapshot();
    const snapshotBytes = snap.byteLength;

    // 1. Cold restore path: freshly constructed SerializationPipeline every iteration
    const coldMemoryBefore = readMemorySnapshot(wasmMemory);
    const coldSamples = new Float64Array(coldIterations);
    let coldHandleReacquisitionVerified = true;
    for (let i = 0; i < coldIterations; i++) {
      const t0 = performance.now();
      const coldPipeline = new RAPIER.SerializationPipeline();
      let restored: RAPIER.World | null = null;
      try {
        restored = restoreWorldWithPipeline(coldPipeline, snap);
        const t1 = performance.now();
        const dt = t1 - t0;
        expect(Number.isFinite(dt) && dt >= 0, `cold restore sample[${i}] finite`).toBe(true);
        coldSamples[i] = dt;

        if (i === 0) {
          for (let b = 0; b < fixture.dynamicBodyHandles.length; b++) {
            if (!restored.getRigidBody(fixture.dynamicBodyHandles[b]!)) {
              coldHandleReacquisitionVerified = false;
            }
          }
        }
      } finally {
        restored?.free();
        coldPipeline.free();
      }
    }
    const coldMemoryAfter = readMemorySnapshot(wasmMemory);

    // 2. Warm restore path: single reused SerializationPipeline after warmup restores
    const warmPipeline = new RAPIER.SerializationPipeline();
    const warmSamples = new Float64Array(warmIterations);
    let warmHandleReacquisitionVerified = true;
    let warmMemoryBefore = readMemorySnapshot(wasmMemory);
    let warmMemoryAfter = warmMemoryBefore;
    try {
      for (let w = 0; w < warmupRestores; w++) {
        const rw = restoreWorldWithPipeline(warmPipeline, snap);
        if (w === 0) {
          for (let b = 0; b < fixture.dynamicBodyHandles.length; b++) {
            if (!rw.getRigidBody(fixture.dynamicBodyHandles[b]!)) {
              warmHandleReacquisitionVerified = false;
            }
          }
        }
        rw.free();
      }

      warmMemoryBefore = readMemorySnapshot(wasmMemory);
      for (let i = 0; i < warmIterations; i++) {
        const t0 = performance.now();
        const restored = restoreWorldWithPipeline(warmPipeline, snap);
        const t1 = performance.now();
        const dt = t1 - t0;
        expect(Number.isFinite(dt) && dt >= 0, `warm restore sample[${i}] finite`).toBe(true);
        warmSamples[i] = dt;
        restored.free();
      }
      warmMemoryAfter = readMemorySnapshot(wasmMemory);

      // 3. Verify bit-exact equivalence between cold-restored and warm-restored worlds
      const coldVerifyPipeline = new RAPIER.SerializationPipeline();
      const coldWorld = restoreWorldWithPipeline(coldVerifyPipeline, snap);
      const warmWorld = restoreWorldWithPipeline(warmPipeline, snap);
      let coldVsWarmBitExact = false;
      try {
        coldVsWarmBitExact = uint8ArraysEqual(coldWorld.takeSnapshot(), warmWorld.takeSnapshot());
      } finally {
        coldWorld.free();
        warmWorld.free();
        coldVerifyPipeline.free();
      }

      const coldPipelineStats = computeLatencyStats(coldSamples);
      const warmPipelineStats = computeLatencyStats(warmSamples);
      const pct = (base: number, opt: number): number => (base > 0 ? ((base - opt) / base) * 100 : 0);

      return {
        fixtureName: fixture.name,
        snapshotBytes,
        coldIterations,
        warmIterations,
        coldFirstRestoreMs: coldSamples[0]!,
        coldPipelineStats,
        warmPipelineStats,
        warmVsColdP50ImprovementPct: pct(coldPipelineStats.p50Ms, warmPipelineStats.p50Ms),
        warmVsColdP95ImprovementPct: pct(coldPipelineStats.p95Ms, warmPipelineStats.p95Ms),
        warmVsColdMeanImprovementPct: pct(coldPipelineStats.meanMs, warmPipelineStats.meanMs),
        coldMemoryBefore,
        coldMemoryAfter,
        coldWasmMemoryDeltaBytes:
          coldMemoryBefore.wasmMemoryBytes !== null && coldMemoryAfter.wasmMemoryBytes !== null
            ? coldMemoryAfter.wasmMemoryBytes - coldMemoryBefore.wasmMemoryBytes
            : null,
        warmMemoryBefore,
        warmMemoryAfter,
        warmWasmMemoryDeltaBytes:
          warmMemoryBefore.wasmMemoryBytes !== null && warmMemoryAfter.wasmMemoryBytes !== null
            ? warmMemoryAfter.wasmMemoryBytes - warmMemoryBefore.wasmMemoryBytes
            : null,
        coldHandleReacquisitionVerified,
        warmHandleReacquisitionVerified,
        coldVsWarmBitExact,
      };
    } finally {
      warmPipeline.free();
    }
  } finally {
    runner.free();
    fixture.free();
  }
}

describe('P0 Performance Benchmark & A/B Optimization Suite', () => {
  it('measures representative & max-scale fixtures, 14400-tick stability, snapshot/restore, memory, lifecycle leak check, and A/B gains', async () => {
    const [{ fs, os, path, proc }, wasmMemory] = await Promise.all([
      loadNodeModules(),
      tryGetRapierWasmMemory(),
    ]);

    // 1. Representative Rover (5 bodies, 11 colliders, 4 hinges) - 2400 ticks (20s)
    const repTick = runTickAndStabilityBenchmark(
      () => buildRepresentativeRoverFixture(),
      'optimized',
      {
        warmupTicks: 120,
        measuredTicks: 2400,
        enableDrive: true,
        wasmMemory,
        auditIntervalTicks: 60,
      },
    );

    const repSnapshot = runSnapshotRestoreBenchmark(
      () => buildRepresentativeRoverFixture(),
      100,
      60,
      wasmMemory,
    );

    const repAB = runABOptimizationComparison(() => buildRepresentativeRoverFixture(), {
      rounds: 5,
      warmupTicks: 60,
      ticksPerRound: 600,
      enableDrive: true,
    });

    // 2. Max-Scale Fixture (48 bodies, 160 colliders, 47 joints) - full 14400 ticks (120s competition run)
    const maxLongRun = runTickAndStabilityBenchmark(
      () => buildMaxScaleFixture(),
      'optimized',
      {
        warmupTicks: 120,
        measuredTicks: 14400,
        enableDrive: true,
        wasmMemory,
        auditIntervalTicks: 120,
      },
    );

    const maxSnapshot = runSnapshotRestoreBenchmark(
      () => buildMaxScaleFixture(),
      100,
      60,
      wasmMemory,
    );

    const maxAB = runABOptimizationComparison(() => buildMaxScaleFixture(), {
      rounds: 5,
      warmupTicks: 60,
      ticksPerRound: 600,
      enableDrive: true,
    });

    // 3. 20-cycle world create/dispose lifecycle leak check (zero steady-state WASM growth)
    const lifecycleLeak = runWorldLifecycleLeakCheck(() => buildMaxScaleFixture(), {
      cycles: 20,
      ticksPerCycle: 10,
      enableDrive: true,
      wasmMemory,
    });

    // Section 10.3 budgets
    const BUDGET_120HZ_MS = 1000 / OUTER_TICK_HZ; // 8.3333 ms
    const BUDGET_TARGET_P95_MS = 4.0;

    const cpus = os.cpus();
    const report = {
      schemaVersion: 'p0-perf-baseline-1.0',
      generatedAt: new Date().toISOString(),
      environment: {
        runtime: `node ${proc.version}`,
        platform: proc.platform,
        arch: proc.arch,
        cpuModel: cpus[0]?.model ?? 'unknown',
        cpuCores: cpus.length,
        rapierVersion: RAPIER.version(),
        wasmLinearMemoryAvailable: wasmMemory !== null,
        wasmLinearMemoryBytesAtEnd: wasmMemory ? wasmMemory.buffer.byteLength : null,
      },
      physicsConfig: {
        outerTickHz: OUTER_TICK_HZ,
        internalSubsteps: INTERNAL_SUBSTEPS,
        internalDeltaS: INTERNAL_DELTA,
        solverIterations: SOLVER_ITERATIONS,
        maxCcdSubsteps: MAX_CCD_SUBSTEPS,
        triMeshFlags: 'FIX_INTERNAL_EDGES',
      },
      budgetsSection10_3: {
        realtime120HzMs: BUDGET_120HZ_MS,
        targetPhysicsTickP95Ms: BUDGET_TARGET_P95_MS,
        representativeTickP95Ms: repTick.tickStats.p95Ms,
        representativeWithin4msTarget: repTick.tickStats.p95Ms <= BUDGET_TARGET_P95_MS,
        representativeWithin8_33msBudget: repTick.tickStats.p95Ms <= BUDGET_120HZ_MS,
        maxScaleTickP95Ms: maxLongRun.tickStats.p95Ms,
        maxScaleWithin4msTarget: maxLongRun.tickStats.p95Ms <= BUDGET_TARGET_P95_MS,
        maxScaleWithin8_33msBudget: maxLongRun.tickStats.p95Ms <= BUDGET_120HZ_MS,
      },
      representativeRover: {
        tickBenchmark: repTick,
        snapshotRestore: repSnapshot,
        abComparison: repAB,
      },
      maxScalePH14: {
        longRun14400Ticks: maxLongRun,
        snapshotRestore: maxSnapshot,
        abComparison: maxAB,
        worldLifecycleLeakCheck: lifecycleLeak,
      },
    };

    // CI Hygiene: only write tracked baseline JSON when explicitly requested via WRITE_PERF_BASELINE=1
    if (proc.env?.WRITE_PERF_BASELINE === '1') {
      const outPath = path.resolve(proc.cwd(), 'docs/p0/perf-baseline.json');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      expect(fs.existsSync(outPath)).toBe(true);
    }

    // RL-027: WASM linear memory instrumentation & zero-leak reused restore assertions
    expect(report.environment.wasmLinearMemoryAvailable).toBe(true);
    expect(Number.isFinite(report.environment.wasmLinearMemoryBytesAtEnd!)).toBe(true);
    expect(repSnapshot.restoreComparison.reusedWasmMemoryDeltaBytes).toBe(0);
    expect(maxSnapshot.restoreComparison.reusedWasmMemoryDeltaBytes).toBe(0);

    // 20-cycle world create/dispose lifecycle leak assertion (finite per-cycle readings + 0 steady-state delta)
    expect(lifecycleLeak.wasmMemoryAvailable).toBe(true);
    expect(lifecycleLeak.cycles).toBe(20);
    for (let i = 0; i < lifecycleLeak.wasmMemoryBytesPerCycle.length; i++) {
      const bytes = lifecycleLeak.wasmMemoryBytesPerCycle[i];
      expect(bytes !== null && bytes !== undefined && Number.isFinite(bytes) && bytes > 0, `lifecycle cycle[${i}] WASM bytes`).toBe(true);
    }
    expect(Number.isFinite(lifecycleLeak.steadyStateWasmDeltaBytes!)).toBe(true);
    expect(lifecycleLeak.steadyStateWasmDeltaBytes).toBe(0);

    // Strict Number.isFinite enforcement on every measured tick/snapshot/AB metric
    assertFiniteLatencyStats(repTick.tickStats, 'repTick.tickStats', 2400);
    assertFiniteStabilityReport(repTick.stability, 'repTick.stability');
    expect(Number.isFinite(repTick.realtimeFactor) && repTick.realtimeFactor > 0).toBe(true);
    assertFiniteMemorySnapshot(repTick.memoryBefore, 'repTick.memoryBefore');
    assertFiniteMemorySnapshot(repTick.memoryAfter, 'repTick.memoryAfter');
    expect(Number.isFinite(repTick.wasmMemoryDeltaBytes!)).toBe(true);

    assertFiniteLatencyStats(repSnapshot.takeSnapshotStats, 'repSnapshot.takeSnapshotStats', 100);
    assertFiniteLatencyStats(repSnapshot.restoreSnapshotStats, 'repSnapshot.restoreSnapshotStats', 100);
    assertFiniteLatencyStats(repSnapshot.legacyRestoreSnapshotStats, 'repSnapshot.legacyRestoreSnapshotStats', 100);
    expect(Number.isFinite(repSnapshot.snapshotBytes) && repSnapshot.snapshotBytes > 0).toBe(true);

    assertFiniteLatencyStats(maxLongRun.tickStats, 'maxLongRun.tickStats', 14400);
    assertFiniteStabilityReport(maxLongRun.stability, 'maxLongRun.stability');
    expect(Number.isFinite(maxLongRun.realtimeFactor) && maxLongRun.realtimeFactor > 0).toBe(true);
    assertFiniteMemorySnapshot(maxLongRun.memoryBefore, 'maxLongRun.memoryBefore');
    assertFiniteMemorySnapshot(maxLongRun.memoryAfter, 'maxLongRun.memoryAfter');
    expect(Number.isFinite(maxLongRun.wasmMemoryDeltaBytes!)).toBe(true);

    assertFiniteLatencyStats(maxSnapshot.takeSnapshotStats, 'maxSnapshot.takeSnapshotStats', 100);
    assertFiniteLatencyStats(maxSnapshot.restoreSnapshotStats, 'maxSnapshot.restoreSnapshotStats', 100);
    assertFiniteLatencyStats(maxSnapshot.legacyRestoreSnapshotStats, 'maxSnapshot.legacyRestoreSnapshotStats', 100);
    expect(Number.isFinite(maxSnapshot.snapshotBytes) && maxSnapshot.snapshotBytes > 0).toBe(true);

    for (const [label, ab] of [
      ['repAB', repAB],
      ['maxAB', maxAB],
    ] as const) {
      for (const [k, v] of [
        ['baselineMedianP50Ms', ab.baselineMedianP50Ms],
        ['baselineMedianP95Ms', ab.baselineMedianP95Ms],
        ['baselineMedianP99Ms', ab.baselineMedianP99Ms],
        ['baselineMedianMeanMs', ab.baselineMedianMeanMs],
        ['optimizedMedianP50Ms', ab.optimizedMedianP50Ms],
        ['optimizedMedianP95Ms', ab.optimizedMedianP95Ms],
        ['optimizedMedianP99Ms', ab.optimizedMedianP99Ms],
        ['optimizedMedianMeanMs', ab.optimizedMedianMeanMs],
        ['p50ImprovementPct', ab.p50ImprovementPct],
        ['p95ImprovementPct', ab.p95ImprovementPct],
        ['p99ImprovementPct', ab.p99ImprovementPct],
        ['meanImprovementPct', ab.meanImprovementPct],
        ['maxStateAbsDiff', ab.maxStateAbsDiff],
      ] as const) {
        expect(Number.isFinite(v), `${label}.${k} must be finite`).toBe(true);
      }
      for (const rd of ab.roundDetails) {
        assertFiniteLatencyStats(rd.baseline, `${label}.round${rd.round}.baseline`, 600);
        assertFiniteLatencyStats(rd.optimized, `${label}.round${rd.round}.optimized`, 600);
        expect(rd.bitExact, `${label}.round${rd.round}.bitExact`).toBe(true);
      }
    }

    // Spec Section 10.3 real-time budget assertions:
    // Representative rover must stay within 4.0ms p95 target; max-scale PH14 must stay within 120Hz (8.333ms) hard budget
    // (4.0ms p95 target on max-scale is recorded in report.budgetsSection10_3.maxScaleWithin4msTarget for isolated-CPU gating).
    expect(report.budgetsSection10_3.representativeWithin4msTarget).toBe(true);
    expect(report.budgetsSection10_3.representativeWithin8_33msBudget).toBe(true);
    expect(report.budgetsSection10_3.maxScaleWithin8_33msBudget).toBe(true);

    console.info(
      JSON.stringify({
        p0PerfSummary: {
          representativeTickMs: {
            p50: Number(repTick.tickStats.p50Ms.toFixed(3)),
            p95: Number(repTick.tickStats.p95Ms.toFixed(3)),
            p99: Number(repTick.tickStats.p99Ms.toFixed(3)),
          },
          maxScale14400TickMs: {
            p50: Number(maxLongRun.tickStats.p50Ms.toFixed(3)),
            p95: Number(maxLongRun.tickStats.p95Ms.toFixed(3)),
            p99: Number(maxLongRun.tickStats.p99Ms.toFixed(3)),
            within4msTarget: report.budgetsSection10_3.maxScaleWithin4msTarget,
            maxJointAnchorErrorM: Number(maxLongRun.stability.maxJointAnchorErrorM.toFixed(6)),
            minColliderLowestYM: Number(maxLongRun.stability.minColliderLowestYM.toFixed(4)),
            stepTimeRatioLateOverEarly: Number(maxLongRun.stability.stepTimeRatioLateOverEarly.toFixed(3)),
            totalCollisionEvents: maxLongRun.totalCollisionEvents,
          },
          lifecycleSteadyStateWasmDeltaBytes: lifecycleLeak.steadyStateWasmDeltaBytes,
        },
      }),
    );

    // Representative assertions
    expect(repTick.counts.dynamicBodies).toBe(5);
    expect(repTick.counts.dynamicColliders).toBe(11);
    expect(repTick.counts.movableJoints).toBe(4);
    expect(repTick.stability.ticksExecuted).toBe(2400);
    expect(repTick.stability.terrainPenetrationDetected).toBe(false);
    expect(repTick.stability.maxJointAnchorErrorM).toBeLessThan(0.02);
    expect(repTick.totalCollisionEvents).toBeGreaterThan(0);
    expect(repSnapshot.handleReacquisitionVerified).toBe(true);
    expect(repSnapshot.continuationBitExact).toBe(true);
    expect(repSnapshot.restoreComparison.restoredStateBitExact).toBe(true);
    expect(repAB.bitExactStateMatch).toBe(true);
    expect(repAB.maxStateAbsDiff).toBe(0);
    expect(repAB.snapshotBytesIdentical).toBe(true);

    // Max-scale 14400-tick (120s) PH14 boundary & stability assertions
    expect(maxLongRun.counts.dynamicBodies).toBe(48);
    expect(maxLongRun.counts.dynamicColliders).toBe(160);
    expect(maxLongRun.counts.movableJoints).toBe(47);
    expect(maxLongRun.stability.ticksExecuted).toBe(14400);
    expect(maxLongRun.stability.terrainPenetrationDetected).toBe(false);
    expect(maxLongRun.stability.minBodyYM).toBeGreaterThan(-0.1);
    expect(maxLongRun.stability.minColliderLowestYM).toBeGreaterThan(-0.15);
    expect(maxLongRun.stability.maxLinearSpeedMps).toBeLessThan(20);
    expect(maxLongRun.stability.maxAngularSpeedRadps).toBeLessThan(100);
    expect(maxLongRun.stability.stepTimeRatioLateOverEarly).toBeLessThan(3.0);
    expect(maxLongRun.totalCollisionEvents).toBeGreaterThan(0);
    expect(maxLongRun.stability.maxJointAnchorErrorM).toBeLessThan(0.02);
    expect(maxSnapshot.handleReacquisitionVerified).toBe(true);
    expect(maxSnapshot.continuationBitExact).toBe(true);
    expect(maxSnapshot.restoreComparison.restoredStateBitExact).toBe(true);
    expect(maxAB.bitExactStateMatch).toBe(true);
    expect(maxAB.maxStateAbsDiff).toBe(0);
    expect(maxAB.snapshotBytesIdentical).toBe(true);
  }, 180000);

  it('compares cold vs warm snapshot restore latency, WASM memory delta, and bit-exactness (Req #11)', async () => {
    const wasmMemory = await tryGetRapierWasmMemory();
    expect(wasmMemory).not.toBeNull();

    const repColdWarm = runColdVsWarmRestoreBenchmark(() => buildRepresentativeRoverFixture(), {
      settleTicks: 60,
      coldIterations: 30,
      warmIterations: 50,
      warmupRestores: 5,
      wasmMemory,
    });

    const maxColdWarm = runColdVsWarmRestoreBenchmark(() => buildMaxScaleFixture(), {
      settleTicks: 60,
      coldIterations: 30,
      warmIterations: 50,
      warmupRestores: 5,
      wasmMemory,
    });

    for (const [label, res] of [
      ['repColdWarm', repColdWarm],
      ['maxColdWarm', maxColdWarm],
    ] as const) {
      expect(Number.isFinite(res.snapshotBytes) && res.snapshotBytes > 0, `${label}.snapshotBytes`).toBe(true);
      expect(Number.isFinite(res.coldFirstRestoreMs) && res.coldFirstRestoreMs >= 0, `${label}.coldFirstRestoreMs`).toBe(true);
      assertFiniteLatencyStats(res.coldPipelineStats, `${label}.coldPipelineStats`, 30);
      assertFiniteLatencyStats(res.warmPipelineStats, `${label}.warmPipelineStats`, 50);
      expect(Number.isFinite(res.warmVsColdP50ImprovementPct), `${label}.warmVsColdP50ImprovementPct`).toBe(true);
      expect(Number.isFinite(res.warmVsColdP95ImprovementPct), `${label}.warmVsColdP95ImprovementPct`).toBe(true);
      expect(Number.isFinite(res.warmVsColdMeanImprovementPct), `${label}.warmVsColdMeanImprovementPct`).toBe(true);
      assertFiniteMemorySnapshot(res.coldMemoryBefore, `${label}.coldMemoryBefore`);
      assertFiniteMemorySnapshot(res.coldMemoryAfter, `${label}.coldMemoryAfter`);
      assertFiniteMemorySnapshot(res.warmMemoryBefore, `${label}.warmMemoryBefore`);
      assertFiniteMemorySnapshot(res.warmMemoryAfter, `${label}.warmMemoryAfter`);
      expect(Number.isFinite(res.coldWasmMemoryDeltaBytes!), `${label}.coldWasmMemoryDeltaBytes`).toBe(true);
      expect(res.warmWasmMemoryDeltaBytes, `${label}.warmWasmMemoryDeltaBytes must be 0`).toBe(0);
      expect(res.coldHandleReacquisitionVerified, `${label}.coldHandleReacquisitionVerified`).toBe(true);
      expect(res.warmHandleReacquisitionVerified, `${label}.warmHandleReacquisitionVerified`).toBe(true);
      expect(res.coldVsWarmBitExact, `${label}.coldVsWarmBitExact`).toBe(true);
    }

    // Emit structured summary line for audit visibility
    console.info(
      JSON.stringify({
        coldVsWarmRestore: {
          representative: {
            snapshotBytes: repColdWarm.snapshotBytes,
            coldFirstMs: Number(repColdWarm.coldFirstRestoreMs.toFixed(3)),
            coldP50Ms: Number(repColdWarm.coldPipelineStats.p50Ms.toFixed(3)),
            coldP95Ms: Number(repColdWarm.coldPipelineStats.p95Ms.toFixed(3)),
            coldP99Ms: Number(repColdWarm.coldPipelineStats.p99Ms.toFixed(3)),
            warmP50Ms: Number(repColdWarm.warmPipelineStats.p50Ms.toFixed(3)),
            warmP95Ms: Number(repColdWarm.warmPipelineStats.p95Ms.toFixed(3)),
            warmP99Ms: Number(repColdWarm.warmPipelineStats.p99Ms.toFixed(3)),
            coldWasmDeltaBytes: repColdWarm.coldWasmMemoryDeltaBytes,
            warmWasmDeltaBytes: repColdWarm.warmWasmMemoryDeltaBytes,
            bitExact: repColdWarm.coldVsWarmBitExact,
          },
          maxScalePH14: {
            snapshotBytes: maxColdWarm.snapshotBytes,
            coldFirstMs: Number(maxColdWarm.coldFirstRestoreMs.toFixed(3)),
            coldP50Ms: Number(maxColdWarm.coldPipelineStats.p50Ms.toFixed(3)),
            coldP95Ms: Number(maxColdWarm.coldPipelineStats.p95Ms.toFixed(3)),
            coldP99Ms: Number(maxColdWarm.coldPipelineStats.p99Ms.toFixed(3)),
            warmP50Ms: Number(maxColdWarm.warmPipelineStats.p50Ms.toFixed(3)),
            warmP95Ms: Number(maxColdWarm.warmPipelineStats.p95Ms.toFixed(3)),
            warmP99Ms: Number(maxColdWarm.warmPipelineStats.p99Ms.toFixed(3)),
            coldWasmDeltaBytes: maxColdWarm.coldWasmMemoryDeltaBytes,
            warmWasmDeltaBytes: maxColdWarm.warmWasmMemoryDeltaBytes,
            bitExact: maxColdWarm.coldVsWarmBitExact,
          },
        },
      }),
    );
  }, 60000);
});
