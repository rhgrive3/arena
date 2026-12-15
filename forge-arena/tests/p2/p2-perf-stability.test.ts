/**
 * FORGE ARENA — P2 Role 8: Performance, Long-Running Stability (PH14/PH15) & Start Settling (PH18)
 *
 * Benchmarks:
 *   - Representative (`fixtures/machines/reference-rover.json`) at microSubsteps = 1 and 4
 *   - Articulated (`fixtures/machines/walker-4leg.json`) at microSubsteps = 1
 *   - Max-Scale (`fixtures/machines/max-scale-128.json`, PH14) at microSubsteps = 1
 *
 * Verifies:
 *   - PH18: Reference Rover passes 360-tick settling (COM XZ drift <= 0.05 m, last-60-tick speeds & Y range),
 *           and unstable/sloped negative settling fixture is rejected with INVALID_DESIGN.
 *   - PH15: 14,400 ticks (120 s) zero-input stability & energy audit on Reference Rover:
 *           finite state throughout, zero NaN, bounded anchor error, E_end <= E_settled + 0.5 J,
 *           and steady step-time ratio (late / early < 1.5).
 *   - Writes full measured JSON report to `docs/p2/p2-perf-report.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { validateAndAssembleMachine, type AssembledMachineIR } from '@forge-arena/assembly';
import { P0_WASM_SHA256 } from '@forge-arena/physics-rapier';
import {
  HeadlessSimulation,
  SETTLING_MAX_ANGVEL_RAD_S,
  SETTLING_MAX_COM_XZ_DRIFT_M,
  SETTLING_MAX_COM_Y_RANGE_M,
  SETTLING_MAX_LINVEL_MPS,
  SIM_SETTLING_TICKS,
  SOLVER_ACCEPT_RESIDUAL_RAD_S,
  createFlatAsphaltEnvironment,
  createSlopeEnvironment,
} from '@forge-arena/sim-core';

const REPO_ROOT = process.cwd();
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures/machines');
const REPORT_PATH = path.join(REPO_ROOT, 'docs/p2/p2-perf-report.json');

interface BenchmarkMetrics {
  readonly fixture: string;
  readonly physicsMicroSubsteps: number;
  readonly bodyCount: number;
  readonly jointCount: number;
  readonly actuatorCount: number;
  readonly warmupTicks: number;
  readonly measuredTicks: number;
  readonly tickMs: {
    readonly mean: number;
    readonly p50: number;
    readonly p95: number;
    readonly p99: number;
    readonly max: number;
  };
  readonly solverEvalsPerTick: {
    readonly avg: number;
    readonly p95: number;
    readonly max: number;
    readonly total: number;
  };
  readonly oneShotConvergenceRate: number;
  readonly maxSolverResidualRadS: number;
  readonly maxConstraintAnchorErrorM: number;
  readonly finalTick: number;
  readonly terminated: boolean;
  readonly reason: string | null;
}

interface Ph18Report {
  readonly positive: {
    readonly fixture: string;
    readonly settlingTicks: number;
    readonly finalPhase: string;
    readonly terminated: boolean;
    readonly comXzDriftM: number;
    readonly last60MaxLinVelMps: number;
    readonly last60MaxAngVelRadS: number;
    readonly last60MaxComYRangeM: number;
  };
  readonly negative: {
    readonly fixture: string;
    readonly environment: string;
    readonly terminated: boolean;
    readonly reason: string | null;
    readonly failedAtTick: number;
  };
}

interface Ph15Report {
  readonly fixture: string;
  readonly ticks: number;
  readonly simDurationS: number;
  readonly wallTimeMs: number;
  readonly terminated: boolean;
  readonly reason: string | null;
  readonly allFinite: boolean;
  readonly maxConstraintAnchorErrorM: number;
  readonly energySettledJ: number;
  readonly energyEndJ: number;
  readonly energyDeltaJ: number;
  readonly energyMaxJ: number;
  readonly energyMinJ: number;
  readonly cumulativeElectricalInputJ: number;
  readonly earlyMeanTickMs: number;
  readonly lateMeanTickMs: number;
  readonly lateOverEarlyRatio: number;
}

const reportData: {
  generatedAt: string;
  nodeVersion: string;
  wasmSha256: string;
  benchmarks: Record<string, BenchmarkMetrics>;
  microSubstepsComparison?: {
    fixture: string;
    p50Ratio4xOver1x: number;
    p95Ratio4xOver1x: number;
    meanRatio4xOver1x: number;
  };
  ph18?: Ph18Report;
  ph15?: Ph15Report;
} = {
  generatedAt: new Date().toISOString(),
  nodeVersion: String((process as unknown as { version?: string }).version ?? 'node'),
  wasmSha256: P0_WASM_SHA256,
  benchmarks: {},
};

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function loadAndAssemble(
  fixtureName: string,
  transform?: (raw: Record<string, unknown>) => void,
): AssembledMachineIR {
  const filePath = path.join(FIXTURES_DIR, fixtureName);
  const rawText = fs.readFileSync(filePath, 'utf8');
  let jsonText = rawText;
  if (transform) {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    transform(parsed);
    jsonText = JSON.stringify(parsed);
  }
  const res = validateAndAssembleMachine(jsonText);
  if (!res.ok || !res.ir) {
    throw new Error(
      `Failed to assemble ${fixtureName}: ${JSON.stringify(res.errors?.slice(0, 3) ?? [])}`,
    );
  }
  return res.ir;
}

function runBenchmark(options: {
  fixture: string;
  physicsMicroSubsteps: number;
  warmupTicks: number;
  measuredTicks: number;
  settleFirst?: boolean;
}): BenchmarkMetrics {
  const { fixture, physicsMicroSubsteps, warmupTicks, measuredTicks, settleFirst = true } = options;
  const ir = loadAndAssemble(fixture);
  const env = createFlatAsphaltEnvironment();
  const sim = new HeadlessSimulation(ir, env, {
    skipSettling: !settleFirst,
    settlingTicks: SIM_SETTLING_TICKS,
    maxCompetitionTicks: warmupTicks + measuredTicks + 60,
    computeDigestEveryTick: false,
    digestEveryTicks: 0,
    solverConfig: {
      physicsMicroSubsteps,
    },
  });

  try {
    if (settleFirst) {
      const settled = sim.runSettling();
      expect(settled.terminated).toBe(false);
      expect(sim.getPhase()).toBe('COMPETITION');
    }

    const mapped = sim.getMappedMachine();
    for (let t = 0; t < warmupTicks; t++) {
      const out = sim.stepOuterTick();
      if (!out.committed || out.terminated) {
        throw new Error(
          `Benchmark warmup failed for ${fixture} (micro=${physicsMicroSubsteps}) at tick ${t}: reason=${out.reason}, diag=${JSON.stringify(out.failureDiagnostic)}`,
        );
      }
    }

    const tickTimesMs: number[] = [];
    const evalCounts: number[] = [];
    let totalEvals = 0;
    let oneShotOuterTicks = 0;
    let maxResidualRadS = 0;
    let maxAnchorErrM = 0;

    for (let t = 0; t < measuredTicks; t++) {
      const t0 = performance.now();
      const out = sim.stepOuterTick();
      const dtMs = performance.now() - t0;

      if (!out.committed) {
        throw new Error(
          `Benchmark step failed for ${fixture} (micro=${physicsMicroSubsteps}) at tick ${t}: reason=${out.reason}, diag=${JSON.stringify(out.failureDiagnostic)}`,
        );
      }
      tickTimesMs.push(dtMs);
      evalCounts.push(out.solverEvalCount);
      totalEvals += out.solverEvalCount;
      // Outer tick has 2 inner electrical substeps; <= 2 evals means 1-shot convergence on both substeps
      if (out.solverEvalCount <= 2) {
        oneShotOuterTicks += 1;
      }
      if (out.maxResidualRadS > maxResidualRadS) {
        maxResidualRadS = out.maxResidualRadS;
      }

      if (t % 30 === 0 || t === measuredTicks - 1) {
        const tel = sim.getTelemetry();
        if (tel.maxConstraintAnchorErrorM > maxAnchorErrM) {
          maxAnchorErrM = tel.maxConstraintAnchorErrorM;
        }
      }

      if (out.terminated) break;
    }

    const sortedTimes = [...tickTimesMs].sort((a, b) => a - b);
    const sortedEvals = [...evalCounts].sort((a, b) => a - b);
    const meanMs = tickTimesMs.reduce((a, b) => a + b, 0) / Math.max(1, tickTimesMs.length);
    const avgEvals = totalEvals / Math.max(1, evalCounts.length);

    return {
      fixture,
      physicsMicroSubsteps,
      bodyCount: mapped.bodies.length,
      jointCount: mapped.joints.length,
      actuatorCount: mapped.actuators.length,
      warmupTicks,
      measuredTicks: tickTimesMs.length,
      tickMs: {
        mean: Number(meanMs.toFixed(4)),
        p50: Number(percentile(sortedTimes, 50).toFixed(4)),
        p95: Number(percentile(sortedTimes, 95).toFixed(4)),
        p99: Number(percentile(sortedTimes, 99).toFixed(4)),
        max: Number(sortedTimes[sortedTimes.length - 1]!.toFixed(4)),
      },
      solverEvalsPerTick: {
        avg: Number(avgEvals.toFixed(3)),
        p95: percentile(sortedEvals, 95),
        max: sortedEvals[sortedEvals.length - 1] ?? 0,
        total: totalEvals,
      },
      oneShotConvergenceRate: Number(
        (oneShotOuterTicks / Math.max(1, evalCounts.length)).toFixed(4),
      ),
      maxSolverResidualRadS: maxResidualRadS,
      maxConstraintAnchorErrorM: maxAnchorErrM,
      finalTick: sim.getTick(),
      terminated: sim.isTerminated(),
      reason: sim.getReason(),
    };
  } finally {
    sim.dispose();
  }
}

describe('P2 Performance, Long-Running Stability (PH14/PH15) & Start Settling (PH18)', () => {
  afterAll(() => {
    if (process.env.UPDATE_P2_PERF_REPORT === '1') {
      fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
      fs.writeFileSync(REPORT_PATH, JSON.stringify(reportData, null, 2) + '\n', 'utf8');
    }
  });

  it('benchmarks Representative, Articulated, Max-Scale (PH14) and compares microSubsteps 1 vs 4', () => {
    const rover1x = runBenchmark({
      fixture: 'reference-rover.json',
      physicsMicroSubsteps: 1,
      warmupTicks: 30,
      measuredTicks: 240,
    });
    const rover4x = runBenchmark({
      fixture: 'reference-rover.json',
      physicsMicroSubsteps: 4,
      warmupTicks: 10,
      measuredTicks: 240,
    });
    const walker1x = runBenchmark({
      fixture: 'walker-4leg.json',
      physicsMicroSubsteps: 1,
      warmupTicks: 5,
      measuredTicks: 240,
    });
    const maxScale1x = runBenchmark({
      fixture: 'max-scale-128.json',
      physicsMicroSubsteps: 1,
      warmupTicks: 20,
      measuredTicks: 120,
    });

    reportData.benchmarks['reference-rover-1x'] = rover1x;
    reportData.benchmarks['reference-rover-4x'] = rover4x;
    reportData.benchmarks['walker-4leg-1x'] = walker1x;
    reportData.benchmarks['max-scale-128-1x'] = maxScale1x;
    reportData.microSubstepsComparison = {
      fixture: 'reference-rover.json',
      p50Ratio4xOver1x: Number((rover4x.tickMs.p50 / Math.max(1e-6, rover1x.tickMs.p50)).toFixed(3)),
      p95Ratio4xOver1x: Number((rover4x.tickMs.p95 / Math.max(1e-6, rover1x.tickMs.p95)).toFixed(3)),
      meanRatio4xOver1x: Number(
        (rover4x.tickMs.mean / Math.max(1e-6, rover1x.tickMs.mean)).toFixed(3),
      ),
    };

    const expectedBenchmarks: ReadonlyArray<readonly [BenchmarkMetrics, number]> = [
      [rover1x, 240],
      [rover4x, 240],
      [walker1x, 240],
      [maxScale1x, 120],
    ];
    for (const [m, expectedTicks] of expectedBenchmarks) {
      expect(m.terminated).toBe(false);
      expect(m.measuredTicks).toBe(expectedTicks);
      expect(m.maxSolverResidualRadS).toBeLessThanOrEqual(SOLVER_ACCEPT_RESIDUAL_RAD_S);
      expect(Number.isFinite(m.tickMs.p95)).toBe(true);
      expect(m.maxConstraintAnchorErrorM).toBeLessThan(0.05);
    }

    const lines = [
      '\n=== P2 HeadlessSimulation Benchmarks (120 Hz Outer Tick) ===',
      ...[rover1x, rover4x, walker1x, maxScale1x].map(
        (m) =>
          `${m.fixture.padEnd(22)} (micro=${m.physicsMicroSubsteps}, B=${m.bodyCount}, J=${m.jointCount}, A=${m.actuatorCount}): ` +
          `p50=${m.tickMs.p50.toFixed(3)}ms p95=${m.tickMs.p95.toFixed(3)}ms p99=${m.tickMs.p99.toFixed(3)}ms max=${m.tickMs.max.toFixed(3)}ms | ` +
          `evals avg=${m.solverEvalsPerTick.avg.toFixed(2)} p95=${m.solverEvalsPerTick.p95} max=${m.solverEvalsPerTick.max} 1-shot=${(m.oneShotConvergenceRate * 100).toFixed(1)}% | ` +
          `maxRes=${m.maxSolverResidualRadS.toExponential(2)}`,
      ),
      `MicroSubsteps 4x/1x ratio (reference-rover): mean=${reportData.microSubstepsComparison.meanRatio4xOver1x}x, p50=${reportData.microSubstepsComparison.p50Ratio4xOver1x}x, p95=${reportData.microSubstepsComparison.p95Ratio4xOver1x}x`,
    ];
    console.log(lines.join('\n'));
  });

  it('PH18: passes 360-tick settling for Reference Rover and rejects unstable/sloped fixture with INVALID_DESIGN', () => {
    const roverIr = loadAndAssemble('reference-rover.json');

    // Positive PH18: flat asphalt, 360 ticks
    const simPos = new HeadlessSimulation(roverIr, createFlatAsphaltEnvironment(), {
      skipSettling: false,
      settlingTicks: SIM_SETTLING_TICKS,
      computeDigestEveryTick: false,
      digestEveryTicks: 0,
    });

    try {
      const mapped = simPos.getMappedMachine();
      const adapter = simPos.getAdapter();
      const comYMin = new Array<number>(mapped.bodies.length).fill(Number.POSITIVE_INFINITY);
      const comYMax = new Array<number>(mapped.bodies.length).fill(Number.NEGATIVE_INFINITY);
      let last60MaxLinVel = 0;
      let last60MaxAngVel = 0;
      let finalComXzDriftM = 0;

      for (let t = 0; t < SIM_SETTLING_TICKS; t++) {
        const out = simPos.stepOuterTick();
        expect(out.committed).toBe(true);
        expect(out.terminated).toBe(false);

        const inLast60 = t >= SIM_SETTLING_TICKS - 60;
        let totalMass = 0;
        let comX = 0;
        let comZ = 0;
        for (let i = 0; i < mapped.bodies.length; i++) {
          const b = mapped.bodies[i]!;
          const bs = adapter.getBodyState(b.bodyId);
          totalMass += b.massKg;
          comX += bs.worldCom[0] * b.massKg;
          comZ += bs.worldCom[2] * b.massKg;

          if (inLast60) {
            const lin = Math.hypot(bs.linvel[0], bs.linvel[1], bs.linvel[2]);
            const ang = Math.hypot(bs.angvel[0], bs.angvel[1], bs.angvel[2]);
            if (lin > last60MaxLinVel) last60MaxLinVel = lin;
            if (ang > last60MaxAngVel) last60MaxAngVel = ang;
            const cy = bs.worldCom[1];
            if (cy < comYMin[i]!) comYMin[i] = cy;
            if (cy > comYMax[i]!) comYMax[i] = cy;
          }
        }
        if (totalMass > 0) {
          finalComXzDriftM = Math.hypot(
            comX / totalMass - mapped.initialCom[0],
            comZ / totalMass - mapped.initialCom[2],
          );
        }
      }

      let last60MaxComYRangeM = 0;
      for (let i = 0; i < mapped.bodies.length; i++) {
        const r = comYMax[i]! - comYMin[i]!;
        if (r > last60MaxComYRangeM) last60MaxComYRangeM = r;
      }

      expect(simPos.getPhase()).toBe('COMPETITION');
      expect(simPos.isTerminated()).toBe(false);
      expect(finalComXzDriftM).toBeLessThanOrEqual(SETTLING_MAX_COM_XZ_DRIFT_M);
      expect(last60MaxLinVel).toBeLessThanOrEqual(SETTLING_MAX_LINVEL_MPS);
      expect(last60MaxAngVel).toBeLessThanOrEqual(SETTLING_MAX_ANGVEL_RAD_S);
      expect(last60MaxComYRangeM).toBeLessThanOrEqual(SETTLING_MAX_COM_Y_RANGE_M);

      // Negative PH18: steep 25 deg slope causes unbraked rover to drift > 0.05 m -> INVALID_DESIGN
      const simNeg = new HeadlessSimulation(roverIr, createSlopeEnvironment(25), {
        skipSettling: false,
        settlingTicks: SIM_SETTLING_TICKS,
        computeDigestEveryTick: false,
        digestEveryTicks: 0,
      });

      try {
        const negOut = simNeg.runSettling();
        expect(negOut.terminated).toBe(true);
        expect(negOut.reason).toBe('INVALID_DESIGN');
        expect(simNeg.isTerminated()).toBe(true);
        expect(simNeg.getReason()).toBe('INVALID_DESIGN');

        reportData.ph18 = {
          positive: {
            fixture: 'reference-rover.json',
            settlingTicks: SIM_SETTLING_TICKS,
            finalPhase: simPos.getPhase(),
            terminated: simPos.isTerminated(),
            comXzDriftM: Number(finalComXzDriftM.toFixed(6)),
            last60MaxLinVelMps: Number(last60MaxLinVel.toFixed(6)),
            last60MaxAngVelRadS: Number(last60MaxAngVel.toFixed(6)),
            last60MaxComYRangeM: Number(last60MaxComYRangeM.toFixed(6)),
          },
          negative: {
            fixture: 'reference-rover.json',
            environment: 'slope-25deg-asphalt',
            terminated: simNeg.isTerminated(),
            reason: simNeg.getReason(),
            failedAtTick: simNeg.getTick(),
          },
        };

        console.log(
          `\n=== PH18 Settling ===\n` +
            `Positive: phase=${simPos.getPhase()}, drift=${finalComXzDriftM.toFixed(6)}m, maxLin=${last60MaxLinVel.toFixed(5)}m/s, maxAng=${last60MaxAngVel.toFixed(5)}rad/s, maxYRange=${last60MaxComYRangeM.toFixed(6)}m\n` +
            `Negative (25° slope): terminated=${simNeg.isTerminated()}, reason=${simNeg.getReason()}, failedAtTick=${simNeg.getTick()}`,
        );
      } finally {
        simNeg.dispose();
      }
    } finally {
      simPos.dispose();
    }
  });

  it('PH15: 14,400-tick (120 s) zero-input stability, energy conservation & step-time steadiness', () => {
    const TOTAL_TICKS = 14_400;
    const zeroInputRoverIr = loadAndAssemble('reference-rover.json', (raw) => {
      raw.controller = {
        registers: 1,
        program: [{ op: 'const', d: 0, value: 0 }],
      };
    });

    const sim = new HeadlessSimulation(zeroInputRoverIr, createFlatAsphaltEnvironment(), {
      skipSettling: false,
      settlingTicks: SIM_SETTLING_TICKS,
      maxCompetitionTicks: TOTAL_TICKS,
      computeDigestEveryTick: false,
      digestEveryTicks: 0,
    });

    try {
      const settledOutcome = sim.runSettling();
      expect(settledOutcome.terminated).toBe(false);
      expect(sim.getPhase()).toBe('COMPETITION');

      const settledTel = sim.getTelemetry();
      const energySettledJ = settledTel.energyAudit.totalMechanicalEnergyJ;
      expect(Number.isFinite(energySettledJ)).toBe(true);

      let allFinite = true;
      let maxAnchorErrM = settledTel.maxConstraintAnchorErrorM;
      let energyMaxJ = energySettledJ;
      let energyMinJ = energySettledJ;
      let earlySumMs = 0;
      let earlyCount = 0;
      let lateSumMs = 0;
      let lateCount = 0;

      const wallStart = performance.now();
      for (let t = 0; t < TOTAL_TICKS; t++) {
        const t0 = performance.now();
        const out = sim.stepOuterTick();
        const dtMs = performance.now() - t0;

        if (!out.committed) {
          allFinite = false;
          break;
        }
        // Early window: ticks [120, 1320) after initial JIT warmup; Late window: ticks [13200, 14400)
        if (t >= 120 && t < 1320) {
          earlySumMs += dtMs;
          earlyCount += 1;
        } else if (t >= TOTAL_TICKS - 1200) {
          lateSumMs += dtMs;
          lateCount += 1;
        }

        if (t % 240 === 0 || t === TOTAL_TICKS - 1) {
          const tel = sim.getTelemetry();
          const e = tel.energyAudit.totalMechanicalEnergyJ;
          if (!Number.isFinite(e) || !Number.isFinite(tel.maxConstraintAnchorErrorM)) {
            allFinite = false;
            break;
          }
          if (e > energyMaxJ) energyMaxJ = e;
          if (e < energyMinJ) energyMinJ = e;
          if (tel.maxConstraintAnchorErrorM > maxAnchorErrM) {
            maxAnchorErrM = tel.maxConstraintAnchorErrorM;
          }
        }
      }
      const wallTimeMs = performance.now() - wallStart;

      const endTel = sim.getTelemetry();
      const energyEndJ = endTel.energyAudit.totalMechanicalEnergyJ;
      const energyDeltaJ = energyEndJ - energySettledJ;
      const earlyMeanTickMs = earlySumMs / Math.max(1, earlyCount);
      const lateMeanTickMs = lateSumMs / Math.max(1, lateCount);
      const lateOverEarlyRatio = lateMeanTickMs / Math.max(1e-6, earlyMeanTickMs);

      expect(allFinite).toBe(true);
      expect(sim.getTick()).toBe(TOTAL_TICKS);
      expect(sim.isTerminated()).toBe(true);
      expect(sim.getReason()).toBe('TIME_LIMIT');
      expect(maxAnchorErrM).toBeLessThan(0.01);
      expect(energyEndJ).toBeLessThanOrEqual(energySettledJ + 0.5);
      expect(endTel.energyAudit.cumulativeElectricalInputJ).toBe(0);
      expect(lateOverEarlyRatio).toBeLessThan(1.5);

      reportData.ph15 = {
        fixture: 'reference-rover.json (zero-input)',
        ticks: TOTAL_TICKS,
        simDurationS: TOTAL_TICKS / 120,
        wallTimeMs: Number(wallTimeMs.toFixed(2)),
        terminated: sim.isTerminated(),
        reason: sim.getReason(),
        allFinite,
        maxConstraintAnchorErrorM: Number(maxAnchorErrM.toFixed(6)),
        energySettledJ: Number(energySettledJ.toFixed(6)),
        energyEndJ: Number(energyEndJ.toFixed(6)),
        energyDeltaJ: Number(energyDeltaJ.toFixed(6)),
        energyMaxJ: Number(energyMaxJ.toFixed(6)),
        energyMinJ: Number(energyMinJ.toFixed(6)),
        cumulativeElectricalInputJ: endTel.energyAudit.cumulativeElectricalInputJ,
        earlyMeanTickMs: Number(earlyMeanTickMs.toFixed(4)),
        lateMeanTickMs: Number(lateMeanTickMs.toFixed(4)),
        lateOverEarlyRatio: Number(lateOverEarlyRatio.toFixed(3)),
      };

      console.log(
        `\n=== PH15 14,400-Tick (120 s) Stability & Energy Audit ===\n` +
          `wallTime=${(wallTimeMs / 1000).toFixed(2)}s, reason=${sim.getReason()}, allFinite=${allFinite}, maxAnchorErr=${maxAnchorErrM.toFixed(6)}m\n` +
          `E_settled=${energySettledJ.toFixed(6)}J, E_end=${energyEndJ.toFixed(6)}J, dE=${energyDeltaJ.toFixed(6)}J, E_range=[${energyMinJ.toFixed(6)}, ${energyMaxJ.toFixed(6)}]J\n` +
          `stepTime early=${earlyMeanTickMs.toFixed(4)}ms, late=${lateMeanTickMs.toFixed(4)}ms, ratio=${lateOverEarlyRatio.toFixed(3)}x`,
      );
    } finally {
      sim.dispose();
    }
  });
});
