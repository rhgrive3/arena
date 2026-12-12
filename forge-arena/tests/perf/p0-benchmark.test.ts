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
  runABOptimizationComparison,
  runSnapshotRestoreBenchmark,
  runTickAndStabilityBenchmark,
  runWorldLifecycleLeakCheck,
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
    expect(repSnapshot.restoreComparison.reusedWasmMemoryDeltaBytes).toBe(0);
    expect(maxSnapshot.restoreComparison.reusedWasmMemoryDeltaBytes).toBe(0);

    // 20-cycle world create/dispose lifecycle leak assertion
    expect(lifecycleLeak.wasmMemoryAvailable).toBe(true);
    expect(lifecycleLeak.steadyStateWasmDeltaBytes).toBe(0);

    // Representative assertions
    expect(repTick.stability.allFinite).toBe(true);
    expect(repTick.stability.terrainPenetrationDetected).toBe(false);
    expect(repTick.totalCollisionEvents).toBeGreaterThan(0);
    expect(repSnapshot.handleReacquisitionVerified).toBe(true);
    expect(repSnapshot.continuationBitExact).toBe(true);
    expect(repSnapshot.restoreComparison.restoredStateBitExact).toBe(true);
    expect(repAB.bitExactStateMatch).toBe(true);
    expect(repAB.maxStateAbsDiff).toBe(0);
    expect(repAB.snapshotBytesIdentical).toBe(true);

    // Max-scale 14400-tick (120s) assertions
    expect(maxLongRun.stability.ticksExecuted).toBe(14400);
    expect(maxLongRun.stability.allFinite).toBe(true);
    expect(maxLongRun.stability.terrainPenetrationDetected).toBe(false);
    expect(maxLongRun.totalCollisionEvents).toBeGreaterThan(0);
    expect(maxLongRun.stability.maxJointAnchorErrorM).toBeLessThan(0.02);
    expect(maxSnapshot.handleReacquisitionVerified).toBe(true);
    expect(maxSnapshot.continuationBitExact).toBe(true);
    expect(maxSnapshot.restoreComparison.restoredStateBitExact).toBe(true);
    expect(maxAB.bitExactStateMatch).toBe(true);
    expect(maxAB.maxStateAbsDiff).toBe(0);
    expect(maxAB.snapshotBytesIdentical).toBe(true);
  }, 180000);
});
