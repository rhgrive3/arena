import { describe, expect, it } from 'vitest';
import {
  computePercentiles,
  runPh14ScalePerf,
  runWorldLifecycleLeakProbe,
} from '../../packages/physics-probes/src/fixtures/ph14-scale-perf';

describe('PH14 Max-Scale, Performance & A/B Determinism Suite', () => {
  it('computePercentiles handles empty, single, and multi-sample distributions', () => {
    const empty = computePercentiles([]);
    expect(empty.sampleCount).toBe(0);
    expect(empty.p50Ms).toBe(0);
    expect(empty.p95Ms).toBe(0);

    const single = computePercentiles([2.5]);
    expect(single.sampleCount).toBe(1);
    expect(single.minMs).toBe(2.5);
    expect(single.p50Ms).toBe(2.5);
    expect(single.maxMs).toBe(2.5);

    const seq = Array.from({ length: 101 }, (_, i) => i);
    const stats = computePercentiles(seq);
    expect(stats.sampleCount).toBe(101);
    expect(stats.minMs).toBe(0);
    expect(stats.p50Ms).toBeCloseTo(50, 6);
    expect(stats.p95Ms).toBeCloseTo(95, 6);
    expect(stats.p99Ms).toBeCloseTo(99, 6);
    expect(stats.maxMs).toBe(100);
    expect(stats.meanMs).toBeCloseTo(50, 6);
  });

  it('passes PH14 max-scale (48 bodies, 160 colliders, 47 joints), small rover budget, checkpoint cost, and bit-exact A/B comparison', () => {
    const outcomes = runPh14ScalePerf({ longDurationTicks: 600 });
    expect(outcomes.map((o) => o.id)).toEqual([
      'PH14_MAX_SCALE_48_160',
      'PERF_SMALL_ROVER',
      'PERF_CHECKPOINT_COST',
      'PERF_AB_FAST_RAW_STEP',
    ]);

    const [ph14, smallRover, checkpoint, ab] = outcomes;

    // 1. PH14 max-scale boundary
    expect(ph14?.status).toBe('PASS');
    expect(ph14?.metrics.dynamicBodyCount).toBe(48);
    expect(ph14?.metrics.machineColliderCount).toBe(160);
    expect(ph14?.metrics.movableJointCount).toBe(47);
    expect(ph14?.metrics.activeDriveCount).toBe(16);
    expect(ph14?.metrics.allFinite).toBe(true);
    expect(ph14?.metrics.diverged).toBe(false);
    expect(ph14?.metrics.contactObserved).toBe(true);
    expect(Number(ph14?.metrics.maxJointAnchorErrorM)).toBeLessThanOrEqual(0.05);
    expect(Number(ph14?.metrics.maxLimitViolation)).toBeLessThanOrEqual(0.05);

    // 2. Small representative rover (Spec 10.3: p95 <= 4.0ms within 120Hz 8.33ms budget)
    expect(smallRover?.status).toBe('PASS');
    expect(smallRover?.metrics.dynamicBodyCount).toBe(5);
    expect(smallRover?.metrics.machineColliderCount).toBe(11);
    expect(smallRover?.metrics.allFinite).toBe(true);
    expect(smallRover?.metrics.contactObserved).toBe(true);
    expect(Number(smallRover?.metrics.outerTickP95Ms)).toBeLessThanOrEqual(4.0);

    // 3. Checkpoint/restore cost & bit-exactness
    expect(checkpoint?.status).toBe('PASS');
    expect(checkpoint?.metrics.smallBitExactAfterRestore).toBe(true);
    expect(checkpoint?.metrics.maxBitExactAfterRestore).toBe(true);
    expect(Number(checkpoint?.metrics.smallByteLength)).toBeGreaterThan(0);
    expect(Number(checkpoint?.metrics.maxByteLength)).toBeGreaterThan(
      Number(checkpoint?.metrics.smallByteLength),
    );
    expect(checkpoint?.notes).toContain('upper bound');

    // 4. Same-condition A/B comparison (useFastRawStep: false vs true)
    expect(ab?.status).toBe('PASS');
    expect(ab?.metrics.bitExactStateDigestMatch).toBe(true);
    expect(ab?.metrics.rounds).toBe(4);
    expect(ab?.metrics.schedule).toBe('ABBAABBA');
    expect(typeof ab?.metrics.pairedDiffMedianOuterP50Ms).toBe('number');
    expect(typeof ab?.metrics.pairedDiffIqrOuterP50Ms).toBe('number');
    expect(typeof ab?.metrics.pairedDiffMedianOuterP95Ms).toBe('number');
    expect(typeof ab?.metrics.pairedDiffIqrOuterP95Ms).toBe('number');
    expect(typeof ab?.metrics.pairedDiffMedianSubstepP50Ms).toBe('number');
    expect(typeof ab?.metrics.pairedDiffIqrSubstepP50Ms).toBe('number');
  });

  it('maintains stability and zero WASM leak over 120s (14,400 ticks) on PH14 max-scale fixture', () => {
    const outcomes = runPh14ScalePerf({ longDurationTicks: 14400, abRounds: 4 });
    const ph14 = outcomes.find((o) => o.id === 'PH14_MAX_SCALE_48_160');

    expect(ph14?.status).toBe('PASS');
    expect(ph14?.metrics.ticksExecuted).toBe(14400);
    expect(ph14?.metrics.allFinite).toBe(true);
    expect(ph14?.metrics.diverged).toBe(false);
    expect(ph14?.metrics.contactObserved).toBe(true);
    expect(Number(ph14?.metrics.maxJointAnchorErrorM)).toBeLessThanOrEqual(0.05);
    expect(Number(ph14?.metrics.maxLimitViolation)).toBeLessThanOrEqual(0.05);

    const wasmDelta = ph14?.metrics.wasmDeltaAfterWarmup;
    if (typeof wasmDelta === 'number') {
      expect(wasmDelta).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
  }, 120000);

  it('shows no WASM linear memory leak across 20 world create/dispose lifecycle cycles', () => {
    const result = runWorldLifecycleLeakProbe(20);
    expect(result.cycles).toBe(20);
    expect(result.wasmBytesByCycle.length).toBe(20);
    expect(result.noLeak).toBe(true);
  });
});
