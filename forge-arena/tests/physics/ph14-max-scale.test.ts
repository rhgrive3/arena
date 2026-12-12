import { describe, expect, it } from 'vitest';
import {
  buildMaxScaleFixture,
  buildRepresentativeRoverFixture,
  runSnapshotRestoreBenchmark,
  runTickAndStabilityBenchmark,
} from '../../packages/physics-probes/src/max-scale-fixture';

describe('PH14: Max-Scale Boundary Fixture (48 bodies, 160 colliders, 47 joints)', () => {
  it('constructs exact Section 8.1 boundary counts and mass/ratio limits', () => {
    const fixture = buildMaxScaleFixture();
    try {
      expect(fixture.counts.dynamicBodies).toBe(48);
      expect(fixture.counts.dynamicColliders).toBe(160);
      expect(fixture.counts.movableJoints).toBe(47);
      expect(fixture.counts.revoluteJoints + fixture.counts.prismaticJoints).toBe(47);
      expect(fixture.counts.staticColliders).toBe(1);
      expect(fixture.counts.terrainTriangles).toBeGreaterThan(0);

      // Section 8.1 mass constraints
      expect(fixture.counts.totalMassKg).toBeLessThanOrEqual(50);
      expect(fixture.counts.minBodyMassKg).toBeGreaterThanOrEqual(0.05);
      expect(fixture.counts.maxJointMassRatio).toBeLessThanOrEqual(100);
    } finally {
      fixture.free();
    }
  });

  it('constructs Representative Rover scale fixture (5 bodies, 11 colliders, 4 hinges)', () => {
    const fixture = buildRepresentativeRoverFixture();
    try {
      expect(fixture.counts.dynamicBodies).toBe(5);
      expect(fixture.counts.dynamicColliders).toBe(11);
      expect(fixture.counts.movableJoints).toBe(4);
      expect(fixture.counts.revoluteJoints).toBe(4);
      expect(fixture.counts.totalMassKg).toBeCloseTo(19.226, 3);
      expect(fixture.counts.minBodyMassKg).toBeGreaterThanOrEqual(0.05);
      expect(fixture.counts.maxJointMassRatio).toBeLessThanOrEqual(100);
    } finally {
      fixture.free();
    }
  });

  it('maintains finite state, bounded joint error, and zero terrain penetration over 2400 ticks (20s @ 120Hz)', () => {
    const result = runTickAndStabilityBenchmark(
      () => buildMaxScaleFixture(),
      'optimized',
      {
        warmupTicks: 60,
        measuredTicks: 2400,
        enableDrive: true,
        auditIntervalTicks: 30,
      },
    );

    expect(result.stability.ticksExecuted).toBe(2400);
    expect(result.stability.simulatedSeconds).toBeCloseTo(20, 6);
    expect(result.stability.allFinite).toBe(true);
    expect(result.stability.terrainPenetrationDetected).toBe(false);
    expect(result.stability.minBodyYM).toBeGreaterThan(-0.1);
    expect(result.stability.maxJointAnchorErrorM).toBeLessThan(0.02);
    expect(result.stability.maxLinearSpeedMps).toBeLessThan(20);
    expect(result.stability.maxAngularSpeedRadps).toBeLessThan(100);
  });

  it('supports bit-exact checkpoint takeSnapshot/restoreSnapshot and handle re-acquisition at max scale', () => {
    const snapRes = runSnapshotRestoreBenchmark(() => buildMaxScaleFixture(), 10, 60);
    expect(snapRes.snapshotBytes).toBeGreaterThan(0);
    expect(snapRes.handleReacquisitionVerified).toBe(true);
    expect(snapRes.continuationBitExact).toBe(true);
  });
});
