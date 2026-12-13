import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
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

  it('enforces Rapier 0.21 joint limits on every limited prismatic & revolute joint in max and small fixtures (U05)', () => {
    // 1. Representative Rover (small): all 4 wheel revolute joints are continuous (unlimited)
    const small = buildRepresentativeRoverFixture();
    try {
      expect(small.joints.length).toBe(4);
      for (const jm of small.joints) {
        expect(jm.kind).toBe('revolute');
        expect(jm.limitMin).toBeNull();
        expect(jm.limitMax).toBeNull();
        const raw = small.world.getImpulseJoint(jm.handle) as RAPIER.RevoluteImpulseJoint | null;
        expect(raw).not.toBeNull();
        expect(raw!.limitsEnabled()).toBe(false);
      }
    } finally {
      small.free();
    }

    // 2. Max-scale fixture: 8 prismatic suspension [-0.05, 0.05], 8 continuous wheel axles, 31 limited arm revolutes [-0.3, 0.3]
    const maxFix = buildMaxScaleFixture();
    try {
      let prismaticLimited = 0;
      let revoluteLimited = 0;
      let revoluteContinuous = 0;

      for (const jm of maxFix.joints) {
        const raw = maxFix.world.getImpulseJoint(jm.handle);
        expect(raw).not.toBeNull();

        if (jm.kind === 'prismatic') {
          const pj = raw as RAPIER.PrismaticImpulseJoint;
          expect(jm.limitMin).toBe(-0.05);
          expect(jm.limitMax).toBe(0.05);
          expect(pj.limitsEnabled()).toBe(true);
          expect(pj.limitsMin()).toBeCloseTo(-0.05, 6);
          expect(pj.limitsMax()).toBeCloseTo(0.05, 6);
          prismaticLimited++;
        } else if (jm.limitMin !== null && jm.limitMax !== null) {
          const rj = raw as RAPIER.RevoluteImpulseJoint;
          expect(jm.limitMin).toBe(-0.3);
          expect(jm.limitMax).toBe(0.3);
          expect(rj.limitsEnabled()).toBe(true);
          expect(rj.limitsMin()).toBeCloseTo(-0.3, 6);
          expect(rj.limitsMax()).toBeCloseTo(0.3, 6);
          revoluteLimited++;
        } else {
          const rj = raw as RAPIER.RevoluteImpulseJoint;
          expect(rj.limitsEnabled()).toBe(false);
          revoluteContinuous++;
        }
      }

      expect(prismaticLimited).toBe(8);
      expect(revoluteLimited).toBe(31);
      expect(revoluteContinuous).toBe(8);
    } finally {
      maxFix.free();
    }
  });

  it('clamps prismatic suspension stroke within [-0.05, +0.05] m under +/- axial load on Rapier 0.21', () => {
    for (const sign of [1, -1] as const) {
      const maxFix = buildMaxScaleFixture();
      try {
        maxFix.world.gravity = { x: 0, y: 0, z: 0 };
        // Remove terrain collider so downward suspension stroke (-0.05 m) is not blocked by ground 5 mm below the wheel
        const terrainCol = maxFix.world.getCollider(maxFix.terrainColliderHandle);
        if (terrainCol) maxFix.world.removeCollider(terrainCol, false);
        const rootHandle = maxFix.dynamicBodyHandles[0]!;
        const rootBody = maxFix.world.getRigidBody(rootHandle)!;
        rootBody.setBodyType(RAPIER.RigidBodyType.Fixed, true);

        const suspJoint = maxFix.joints.find((j) => j.id === 'susp_R0')!;
        expect(suspJoint).toBeDefined();
        const carrierHandle = maxFix.dynamicBodyHandles[suspJoint.childBodyIndex]!;
        const carrierBody = maxFix.world.getRigidBody(carrierHandle)!;

        // Baseline anchor Y when chassis is fixed at origin rotation
        const rootY = rootBody.translation().y;
        const anchorParentY = rootY + suspJoint.anchorParent[1];

        let maxAbsStroke = 0;
        let finalStroke = 0;
        const axialForceN = sign * 250; // Strong axial load well beyond spring capacity

        for (let step = 0; step < 120; step++) {
          carrierBody.resetForces(true);
          carrierBody.addForce({ x: 0, y: axialForceN, z: 0 }, true);
          maxFix.world.step();

          const stroke = carrierBody.translation().y - anchorParentY;
          expect(Number.isFinite(stroke)).toBe(true);
          if (Math.abs(stroke) > maxAbsStroke) maxAbsStroke = Math.abs(stroke);
          finalStroke = stroke;
        }

        // Must engage the stop (>= 0.045 m in load direction) and remain clamped within 0.05 + 0.003 m
        expect(sign * finalStroke).toBeGreaterThan(0.045);
        expect(maxAbsStroke).toBeLessThanOrEqual(0.05 + 0.003);
      } finally {
        maxFix.free();
      }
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
