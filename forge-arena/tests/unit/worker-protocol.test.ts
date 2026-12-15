import { describe, expect, it } from 'vitest';
import {
  FiniteMetricTracker,
  PROTOCOL_VERSION,
  TransferableBufferPool,
  align8,
  areGateMetricsFinite,
  assertFiniteStep,
  computeSnapshotByteLength,
  isArrayBufferDetached,
  trackMaxFinite,
  trackMinFinite,
} from '../../apps/web-worker/src/protocol';

describe('NaN/Infinity-safe metric tracking (PR #8 U06)', () => {
  it('trackMaxFinite immediately poisons on NaN, +Infinity, and -Infinity', () => {
    expect(trackMaxFinite(0, 0.001)).toBe(0.001);
    expect(trackMaxFinite(0.001, 0.0005)).toBe(0.001);

    const afterNaN = trackMaxFinite(0.001, Number.NaN);
    expect(Number.isNaN(afterNaN)).toBe(true);
    expect(afterNaN <= 0.002).toBe(false);
    // Subsequent valid samples cannot clear NaN
    expect(Number.isNaN(trackMaxFinite(afterNaN, 0.0001))).toBe(true);

    const afterPosInf = trackMaxFinite(0.001, Number.POSITIVE_INFINITY);
    expect(Number.isNaN(afterPosInf)).toBe(true);
    expect(afterPosInf <= 0.002).toBe(false);

    const afterNegInf = trackMaxFinite(0.001, Number.NEGATIVE_INFINITY);
    expect(Number.isNaN(afterNegInf)).toBe(true);
    expect(afterNegInf <= 0.002).toBe(false);
  });

  it('trackMinFinite immediately poisons on NaN, +Infinity, and -Infinity', () => {
    expect(trackMinFinite(Number.POSITIVE_INFINITY, 10)).toBe(10);
    expect(trackMinFinite(10, 2)).toBe(2);

    const afterNaN = trackMinFinite(2, Number.NaN);
    expect(Number.isNaN(afterNaN)).toBe(true);
    expect(afterNaN >= -1e-4).toBe(false);
    expect(Number.isNaN(trackMinFinite(afterNaN, 1))).toBe(true);

    expect(Number.isNaN(trackMinFinite(2, Number.POSITIVE_INFINITY))).toBe(true);
    expect(Number.isNaN(trackMinFinite(2, Number.NEGATIVE_INFINITY))).toBe(true);
  });

  it('assertFiniteStep throws on NaN or ±Infinity and passes on finite values', () => {
    expect(() => assertFiniteStep('valid', [0, -0, 1.5, -1e-6])).not.toThrow();
    expect(() => assertFiniteStep('nanStep', [0, Number.NaN, 1])).toThrow(/nanStep\[1\]/);
    expect(() => assertFiniteStep('posInf', [Number.POSITIVE_INFINITY])).toThrow(/posInf\[0\]/);
    expect(() => assertFiniteStep('negInf', [1, 2, Number.NEGATIVE_INFINITY])).toThrow(/negInf\[2\]/);
  });

  it('FiniteMetricTracker latches allFinite=false when any step produces NaN or ±Infinity', () => {
    const tracker = new FiniteMetricTracker();
    tracker.trackMax('hingeAnchorDriftM', 0.0005);
    expect(tracker.allFinite).toBe(true);
    expect(tracker.getMax('hingeAnchorDriftM')).toBe(0.0005);

    // Inject NaN on a later step (simulates corrupted PH06 pose)
    tracker.trackMax('hingeAnchorDriftM', Number.NaN);
    expect(tracker.allFinite).toBe(false);
    expect(tracker.firstViolation).toBe('hingeAnchorDriftM=NaN');
    expect(Number.isNaN(tracker.getMax('hingeAnchorDriftM'))).toBe(true);
    expect(tracker.getMax('hingeAnchorDriftM') <= 0.002).toBe(false);

    // Subsequent finite step MUST NOT recover allFinite or overwrite NaN
    tracker.trackMax('hingeAnchorDriftM', 0.0001);
    expect(tracker.allFinite).toBe(false);
    expect(Number.isNaN(tracker.getMax('hingeAnchorDriftM'))).toBe(true);
  });

  it('FiniteMetricTracker catches ±Infinity in checkFinite and trackMin', () => {
    const infTracker = new FiniteMetricTracker();
    expect(infTracker.checkFinite('pose', 1, 2, Number.POSITIVE_INFINITY)).toBe(false);
    expect(infTracker.allFinite).toBe(false);
    expect(infTracker.firstViolation).toBe('pose[2]=Infinity');

    const minTracker = new FiniteMetricTracker();
    minTracker.trackMin('omega', 5.0);
    minTracker.trackMin('omega', Number.NEGATIVE_INFINITY);
    expect(minTracker.allFinite).toBe(false);
    expect(minTracker.firstViolation).toBe('omega=-Infinity');
    expect(Number.isNaN(minTracker.getMin('omega'))).toBe(true);
  });

  it('areGateMetricsFinite rejects any NaN or ±Infinity numeric metric while allowing strings/booleans/null', () => {
    expect(
      areGateMetricsFinite({
        label: 'ok',
        flag: true,
        optional: null,
        value: 1.25,
      }),
    ).toBe(true);
    expect(areGateMetricsFinite({ value: Number.NaN })).toBe(false);
    expect(areGateMetricsFinite({ value: Number.POSITIVE_INFINITY })).toBe(false);
    expect(areGateMetricsFinite({ value: Number.NEGATIVE_INFINITY })).toBe(false);
  });
});

describe('TransferableBufferPool protocol invariants', () => {
  it('enforces align8 padding and unconditional runId matching including null-runId pools', () => {
    expect(align8(84)).toBe(88);
    expect(computeSnapshotByteLength(3, 5)).toBe(128);

    const pool = new TransferableBufferPool(1);
    const gen = pool.configure(3, 2, null);
    const res = pool.recycleFromMain({
      workerEpoch: 1,
      runId: 'stale-run',
      poolGeneration: gen,
      bufferId: 0,
      byteLength: computeSnapshotByteLength(3, 2),
      buffer: new ArrayBuffer(computeSnapshotByteLength(3, 2)),
    });
    expect(res).toEqual({ accepted: false, reason: 'RUN_ID_MISMATCH' });
    pool.dispose();
  });

  it('handles configure(0, 0) detachment independently of byteLength and recovers from post-detach throw', () => {
    const pool = new TransferableBufferPool(2);
    pool.configure(0, 0, 'run-zero');
    const slot = pool.acquireForFill();
    expect(slot).not.toBeNull();
    expect(isArrayBufferDetached(slot!.buffer, 0)).toBe(false);

    // No-op transferFn must throw and never mark MAIN_OWNED
    expect(() => pool.commitTransfer(slot!.bufferId, () => {})).toThrow(/still attached/);
    expect(pool.getStats().mainOwnedCount).toBe(0);
    expect(pool.getStats().workerFillCount).toBe(1);

    // Post-detach throw must reallocate a fresh attached buffer in WORKER_FILL
    const channel = new MessageChannel();
    try {
      expect(() =>
        pool.commitTransfer(slot!.bufferId, (buf) => {
          channel.port1.postMessage({ protocolVersion: PROTOCOL_VERSION, buf }, [buf]);
          throw new Error('post-detach failure');
        }),
      ).toThrow(/post-detach failure/);
      expect(pool.getStats().mainOwnedCount).toBe(0);
      expect(pool.getStats().workerFillCount).toBe(1);
      pool.releaseUnstartedFill(slot!.bufferId);
      const reacquired = pool.acquireForFill();
      expect(reacquired).not.toBeNull();
      expect(isArrayBufferDetached(reacquired!.buffer, 0)).toBe(false);
    } finally {
      channel.port1.close();
      channel.port2.close();
      pool.dispose();
    }
  });
});
