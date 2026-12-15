/**
 * FORGE ARENA — P4/P5 Snapshot Interpolation Unit & Conformance Tests (Section 10.4 & CF13)
 */

import { describe, expect, it } from 'vitest';
import type { Quat, ReadonlyQuat, ReadonlyVec3 } from '@forge-arena/math';
import { TransferableBufferPool, createSnapshotViews } from '@forge-arena/web-worker';
import {
  MAX_INTERPOLATION_GAP_TICKS,
  POSE_FLOATS_PER_BODY,
  RENDER_DELAY_TICKS,
  SnapshotInterpolator,
  align8Bytes,
  buildLocalJointFrame,
  expectedSnapshotByteLength,
  invTransform,
  mulTransform,
  rotXTransform,
  slerpShortestQuat,
  type ContinuousHingeTreeNode,
  type IncomingSnapshot,
  type RigidTransform,
  type SnapshotBufferRef,
} from '../../packages/render/src/interpolation/snapshot-interpolator';

function makeSnapshot(
  params: {
    runId?: string;
    workerEpoch?: number;
    poolGeneration?: number;
    bufferId?: number;
    tick: number;
    bodies: readonly RigidTransform[];
    continuousAngles?: readonly number[];
  },
): IncomingSnapshot {
  const bodyCount = params.bodies.length;
  const continuousJointCount = params.continuousAngles?.length ?? 0;
  const byteLength = expectedSnapshotByteLength(bodyCount, continuousJointCount);
  const buffer = new ArrayBuffer(byteLength);
  const poses = new Float32Array(buffer, 0, bodyCount * POSE_FLOATS_PER_BODY);
  const angleOffset = align8Bytes(bodyCount * 28);
  const angles = new Float64Array(buffer, angleOffset, continuousJointCount);

  for (let b = 0; b < bodyCount; b += 1) {
    const t = params.bodies[b]!;
    const base = b * POSE_FLOATS_PER_BODY;
    poses[base] = t.p[0];
    poses[base + 1] = t.p[1];
    poses[base + 2] = t.p[2];
    poses[base + 3] = t.q[0];
    poses[base + 4] = t.q[1];
    poses[base + 5] = t.q[2];
    poses[base + 6] = t.q[3];
  }
  for (let j = 0; j < continuousJointCount; j += 1) {
    angles[j] = params.continuousAngles![j]!;
  }

  return {
    workerEpoch: params.workerEpoch ?? 1,
    runId: params.runId ?? 'run-cf13',
    poolGeneration: params.poolGeneration ?? 1,
    bufferId: params.bufferId ?? 0,
    tick: params.tick,
    bodyCount,
    continuousJointCount,
    buffer,
  };
}

function readPose(poses: Float32Array, bodyIndex: number): RigidTransform {
  const base = bodyIndex * POSE_FLOATS_PER_BODY;
  return {
    p: [poses[base]!, poses[base + 1]!, poses[base + 2]!],
    q: [poses[base + 3]!, poses[base + 4]!, poses[base + 5]!, poses[base + 6]!],
  };
}

/**
 * Numerically stable geodesic angle between two unit quaternions (avoids acos(1 - eps) cancellation
 * on Float32-quantized quaternions).
 */
function quatAngularErrorRad(a: ReadonlyQuat, b: ReadonlyQuat): number {
  const la = Math.hypot(a[0], a[1], a[2], a[3]);
  const lb = Math.hypot(b[0], b[1], b[2], b[3]);
  const ax = a[0] / la;
  const ay = a[1] / la;
  const az = a[2] / la;
  const aw = a[3] / la;
  const bx = -b[0] / lb;
  const by = -b[1] / lb;
  const bz = -b[2] / lb;
  const bw = b[3] / lb;

  // qErr = a * conj(b)
  const ex = aw * bx + ax * bw + ay * bz - az * by;
  const ey = aw * by - ax * bz + ay * bw + az * bx;
  const ez = aw * bz + ax * by - ay * bx + az * bw;
  const ew = aw * bw - ax * bx - ay * by - az * bz;
  return 2 * Math.atan2(Math.hypot(ex, ey, ez), Math.abs(ew));
}

function vecDistance(a: ReadonlyVec3, b: ReadonlyVec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function axisAngleQuat(axis: ReadonlyVec3, angleRad: number): Quat {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  const nx = axis[0] / len;
  const ny = axis[1] / len;
  const nz = axis[2] / len;
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  return [nx * s, ny * s, nz * s, Math.cos(half)];
}

describe('SnapshotInterpolator — Section 10.4 & CF13', () => {
  it('accepts monotonic ticks, rejects stale/duplicate ticks, and immediately recycles buffers', () => {
    const recycled: SnapshotBufferRef[] = [];
    const interp = new SnapshotInterpolator({
      onRecycle: (ref) => recycled.push(ref),
    });

    const idTransform: RigidTransform = { p: [0, 0, 0], q: [0, 0, 0, 1] };

    const r1 = interp.pushSnapshot(makeSnapshot({ tick: 4, bufferId: 0, bodies: [idTransform] }));
    expect(r1).toEqual({ accepted: true, resetHistory: true, reason: 'RESET_FIRST' });
    expect(interp.heldBufferCount).toBe(1);
    expect(recycled).toHaveLength(0);

    const r2 = interp.pushSnapshot(makeSnapshot({ tick: 8, bufferId: 1, bodies: [idTransform] }));
    expect(r2).toEqual({ accepted: true, resetHistory: false, reason: 'ACCEPTED' });
    expect(interp.heldBufferCount).toBe(2);
    expect(recycled).toHaveLength(0);

    // Duplicate tick (tick === snapB.tick) rejected & immediately recycled
    const rDup = interp.pushSnapshot(makeSnapshot({ tick: 8, bufferId: 2, bodies: [idTransform] }));
    expect(rDup).toEqual({ accepted: false, resetHistory: false, reason: 'REJECTED_STALE_TICK' });
    expect(recycled).toHaveLength(1);
    expect(recycled[0]!.bufferId).toBe(2);

    // Out-of-order / stale tick (tick < snapB.tick) rejected & immediately recycled
    const rStale = interp.pushSnapshot(makeSnapshot({ tick: 6, bufferId: 3, bodies: [idTransform] }));
    expect(rStale).toEqual({ accepted: false, resetHistory: false, reason: 'REJECTED_STALE_TICK' });
    expect(recycled).toHaveLength(2);
    expect(recycled[1]!.bufferId).toBe(3);

    // Next monotonic tick evicts and recycles snapA (bufferId 0), keeping at most 2 snapshots
    const r3 = interp.pushSnapshot(makeSnapshot({ tick: 12, bufferId: 2, bodies: [idTransform] }));
    expect(r3).toEqual({ accepted: true, resetHistory: false, reason: 'ACCEPTED' });
    expect(interp.heldBufferCount).toBe(2);
    expect(recycled).toHaveLength(3);
    expect(recycled[2]!.bufferId).toBe(0);

    // Dispose recycles both remaining held buffers (1 and 2)
    interp.dispose();
    expect(interp.heldBufferCount).toBe(0);
    expect(recycled.map((r) => r.bufferId)).toEqual([2, 3, 0, 1, 2]);

    // Push after dispose is rejected and immediately recycled
    const rAfter = interp.pushSnapshot(makeSnapshot({ tick: 16, bufferId: 3, bodies: [idTransform] }));
    expect(rAfter).toEqual({ accepted: false, resetHistory: false, reason: 'REJECTED_DISPOSED' });
    expect(recycled).toHaveLength(6);
    expect(recycled[5]!.bufferId).toBe(3);
  });

  it('enforces 4-tick render delay and never extrapolates beyond latest tick (alpha <= 1)', () => {
    expect(RENDER_DELAY_TICKS).toBe(4);
    const interp = new SnapshotInterpolator();

    interp.pushSnapshot(
      makeSnapshot({
        tick: 10,
        bufferId: 0,
        bodies: [{ p: [0, 0, 0], q: [0, 0, 0, 1] }],
      }),
    );
    interp.pushSnapshot(
      makeSnapshot({
        tick: 18,
        bufferId: 1,
        bodies: [{ p: [8, 0, 0], q: [0, 0, 0, 1] }],
      }),
    );

    // Default renderTick = snapB.tick - 4 = 14 -> alpha = (14 - 10) / (18 - 10) = 0.5
    const defaultFrame = interp.interpolate();
    expect(defaultFrame).not.toBeNull();
    expect(defaultFrame!.renderTick).toBe(14);
    expect(defaultFrame!.alpha).toBeCloseTo(0.5, 6);
    expect(readPose(defaultFrame!.poses, 0).p[0]).toBeCloseTo(4, 5);

    // Requested tick beyond snapB.tick MUST clamp to alpha = 1 (no extrapolation)
    const futureFrame = interp.interpolate(100);
    expect(futureFrame!.alpha).toBe(1);
    expect(futureFrame!.renderTick).toBe(18);
    expect(readPose(futureFrame!.poses, 0).p[0]).toBeCloseTo(8, 5);

    // Requested tick before snapA.tick clamps to alpha = 0
    const pastFrame = interp.interpolate(2);
    expect(pastFrame!.alpha).toBe(0);
    expect(pastFrame!.renderTick).toBe(10);
    expect(readPose(pastFrame!.poses, 0).p[0]).toBeCloseTo(0, 5);
  });

  it('performs shortest-path quaternion slerp (q vs -q sign flip) and near-identical nlerp', () => {
    const qA = axisAngleQuat([0, 1, 0], 0.1);
    const qB = axisAngleQuat([0, 1, 0], 0.5);
    const qBNeg: Quat = [-qB[0], -qB[1], -qB[2], -qB[3]];

    const midPos = slerpShortestQuat(qA, qB, 0.5);
    const midNeg = slerpShortestQuat(qA, qBNeg, 0.5);
    const expectedMid = axisAngleQuat([0, 1, 0], 0.3);

    expect(quatAngularErrorRad(midPos, expectedMid)).toBeLessThan(1e-6);
    expect(quatAngularErrorRad(midNeg, expectedMid)).toBeLessThan(1e-6);

    // Near-identical quaternions (dot > 0.9995) take nlerp branch cleanly
    const qNearA = axisAngleQuat([0, 0, 1], 0.0);
    const qNearB = axisAngleQuat([0, 0, 1], 0.01); // dot = cos(0.005) ≈ 0.9999875 > 0.9995
    const qNearMid = slerpShortestQuat(qNearA, qNearB, 0.5);
    expect(quatAngularErrorRad(qNearMid, axisAngleQuat([0, 0, 1], 0.005))).toBeLessThan(1e-6);
  });

  it.each([
    240,
    -240,
    400,
    -400,
    1200,
    -1200,
  ])('reconstructs exact continuous-hinge twist for %d deg/interval and matches alpha=0/1 < 1e-5', (deltaDeg) => {
    const deltaRad = (deltaDeg * Math.PI) / 180;
    const thetaA = 0.35;
    const thetaB = thetaA + deltaRad;

    const frameA = buildLocalJointFrame([0.3, 0.1, -0.2], [1, 0, 0]);
    const frameB = buildLocalJointFrame([-0.05, 0, 0], [1, 0, 0]);

    const tree: ContinuousHingeTreeNode[] = [
      {
        bodyIndex: 0,
        parentBodyIndex: -1,
        jointKind: 'root',
        jointId: null,
        continuousJointIndex: -1,
        directionSign: 1,
        frameParent: { p: [0, 0, 0], q: [0, 0, 0, 1] },
        frameChild: { p: [0, 0, 0], q: [0, 0, 0, 1] },
      },
      {
        bodyIndex: 1,
        parentBodyIndex: 0,
        jointKind: 'continuous_hinge',
        jointId: 'wheel_hinge',
        continuousJointIndex: 0,
        directionSign: 1,
        frameParent: frameA,
        frameChild: frameB,
      },
    ];

    // Include realistic small solver drift D_A != D_B to prove exact endpoint agreement.
    const driftA: RigidTransform = { p: [0.001, -0.0005, 0.0002], q: axisAngleQuat([0, 1, 0], 0.004) };
    const driftB: RigidTransform = { p: [-0.0008, 0.0006, -0.0003], q: axisAngleQuat([0, 0, 1], -0.003) };

    const tParentA: RigidTransform = { p: [0, 0.4, 0], q: axisAngleQuat([0, 1, 0], 0.1) };
    const tParentB: RigidTransform = { p: [0, 0.45, -0.5], q: axisAngleQuat([0, 1, 0], 0.25) };

    const invB = invTransform(frameB);
    const tChildA = mulTransform(mulTransform(mulTransform(tParentA, frameA), rotXTransform(thetaA)), mulTransform(driftA, invB));
    const tChildB = mulTransform(mulTransform(mulTransform(tParentB, frameA), rotXTransform(thetaB)), mulTransform(driftB, invB));

    const interp = new SnapshotInterpolator({ kinematicTree: tree });
    interp.pushSnapshot(makeSnapshot({ tick: 0, bufferId: 0, bodies: [tParentA, tChildA], continuousAngles: [thetaA] }));
    interp.pushSnapshot(makeSnapshot({ tick: 4, bufferId: 1, bodies: [tParentB, tChildB], continuousAngles: [thetaB] }));

    // Exact endpoint match at alpha = 0 (error < 1e-5)
    const f0 = interp.interpolate(0)!;
    const child0 = readPose(f0.poses, 1);
    expect(vecDistance(child0.p, tChildA.p)).toBeLessThan(1e-5);
    expect(quatAngularErrorRad(child0.q, tChildA.q)).toBeLessThan(1e-5);

    // Exact endpoint match at alpha = 1 (error < 1e-5)
    const f1 = interp.interpolate(4)!;
    const child1 = readPose(f1.poses, 1);
    expect(vecDistance(child1.p, tChildB.p)).toBeLessThan(1e-5);
    expect(quatAngularErrorRad(child1.q, tChildB.q)).toBeLessThan(1e-5);

    // Midpoint (alpha = 0.5) MUST follow cumulative twist thetaMid = thetaA + 0.5 * deltaRad,
    // NOT shortest-path slerp!
    const fMid = interp.interpolate(2)!;
    expect(fMid.continuousJointAngles[0]).toBeCloseTo(thetaA + 0.5 * deltaRad, 10);

    // Check against analytical midpoint transform with zero-drift baseline at alpha=0.5
    const tParentMid = readPose(fMid.poses, 0);
    const thetaMid = thetaA + 0.5 * deltaRad;
    const approxMid = mulTransform(
      mulTransform(mulTransform(tParentMid, frameA), rotXTransform(thetaMid)),
      invB,
    );
    const childMid = readPose(fMid.poses, 1);
    // Difference from zero-drift analytical midpoint is bounded by the tiny drift (~0.005 rad / 0.002 m)
    expect(quatAngularErrorRad(childMid.q, approxMid.q)).toBeLessThan(0.01);
    expect(vecDistance(childMid.p, approxMid.p)).toBeLessThan(0.005);
  });

  it('handles sign reversal, reversed b->a traversal, and multi-level continuous-hinge chains', () => {
    const frameA1 = buildLocalJointFrame([0.2, 0, 0], [1, 0, 0]);
    const frameB1 = buildLocalJointFrame([0, 0, 0], [1, 0, 0]);
    const frameA2 = buildLocalJointFrame([0, 0.25, 0], [0, 0, 1]);
    const frameB2 = buildLocalJointFrame([0, -0.05, 0], [0, 0, 1]);

    // 3-body chain: body 0 (root) -> body 1 (continuous hinge, reversed b->a sign=-1) -> body 2 (continuous hinge, +1)
    const tree: ContinuousHingeTreeNode[] = [
      {
        bodyIndex: 0,
        parentBodyIndex: -1,
        jointKind: 'root',
        jointId: null,
        continuousJointIndex: -1,
        directionSign: 1,
        frameParent: { p: [0, 0, 0], q: [0, 0, 0, 1] },
        frameChild: { p: [0, 0, 0], q: [0, 0, 0, 1] },
      },
      {
        bodyIndex: 1,
        parentBodyIndex: 0,
        jointKind: 'continuous_hinge',
        jointId: 'h1_rev',
        continuousJointIndex: 0,
        directionSign: -1, // reversed b -> a traversal!
        frameParent: frameA1,
        frameChild: frameB1,
      },
      {
        bodyIndex: 2,
        parentBodyIndex: 1,
        jointKind: 'continuous_hinge',
        jointId: 'h2_child',
        continuousJointIndex: 1,
        directionSign: 1,
        frameParent: frameA2,
        frameChild: frameB2,
      },
    ];

    const buildChain = (phi0: number, phi1: number): [RigidTransform, RigidTransform, RigidTransform] => {
      const t0: RigidTransform = { p: [0, 0.5, 0], q: [0, 0, 0, 1] };
      // directionSign = -1 -> theta1 = -phi0
      const t1 = mulTransform(mulTransform(mulTransform(t0, frameA1), rotXTransform(-phi0)), invTransform(frameB1));
      const t2 = mulTransform(mulTransform(mulTransform(t1, frameA2), rotXTransform(phi1)), invTransform(frameB2));
      return [t0, t1, t2];
    };

    const interp = new SnapshotInterpolator({ kinematicTree: tree });

    // Interval 1: +400 deg on joint 0, -240 deg on joint 1
    const rad400 = (400 * Math.PI) / 180;
    const rad240 = (240 * Math.PI) / 180;
    const poseT0 = buildChain(0, 0);
    const poseT4 = buildChain(rad400, -rad240);
    // Interval 2: sign reversal (-400 deg back to 0 on joint 0, +480 deg on joint 1)
    const poseT8 = buildChain(0, rad240);

    interp.pushSnapshot(makeSnapshot({ tick: 0, bufferId: 0, bodies: poseT0, continuousAngles: [0, 0] }));
    interp.pushSnapshot(makeSnapshot({ tick: 4, bufferId: 1, bodies: poseT4, continuousAngles: [rad400, -rad240] }));

    const mid1 = interp.interpolate(2)!;
    const expectedMid1 = buildChain(rad400 * 0.5, -rad240 * 0.5);
    expect(vecDistance(readPose(mid1.poses, 1).p, expectedMid1[1].p)).toBeLessThan(1e-5);
    expect(quatAngularErrorRad(readPose(mid1.poses, 1).q, expectedMid1[1].q)).toBeLessThan(1e-5);
    expect(vecDistance(readPose(mid1.poses, 2).p, expectedMid1[2].p)).toBeLessThan(1e-5);
    expect(quatAngularErrorRad(readPose(mid1.poses, 2).q, expectedMid1[2].q)).toBeLessThan(1e-5);

    // Push reversed-direction snapshot at tick 8
    interp.pushSnapshot(makeSnapshot({ tick: 8, bufferId: 2, bodies: poseT8, continuousAngles: [0, rad240] }));
    const mid2 = interp.interpolate(6)!;
    const expectedMid2 = buildChain(rad400 * 0.5, 0);
    expect(vecDistance(readPose(mid2.poses, 1).p, expectedMid2[1].p)).toBeLessThan(1e-5);
    expect(quatAngularErrorRad(readPose(mid2.poses, 1).q, expectedMid2[1].q)).toBeLessThan(1e-5);
    expect(vecDistance(readPose(mid2.poses, 2).p, expectedMid2[2].p)).toBeLessThan(1e-5);
    expect(quatAngularErrorRad(readPose(mid2.poses, 2).q, expectedMid2[2].q)).toBeLessThan(1e-5);
  });

  it('propagates fast parent rotation cleanly to limited-hinge and slider children', () => {
    const identityFrame: RigidTransform = { p: [0, 0, 0], q: [0, 0, 0, 1] };
    const tree: ContinuousHingeTreeNode[] = [
      {
        bodyIndex: 0,
        parentBodyIndex: -1,
        jointKind: 'root',
        jointId: null,
        continuousJointIndex: -1,
        directionSign: 1,
        frameParent: identityFrame,
        frameChild: identityFrame,
      },
      {
        bodyIndex: 1,
        parentBodyIndex: 0,
        jointKind: 'slider',
        jointId: 's1_susp',
        continuousJointIndex: -1,
        directionSign: 1,
        frameParent: identityFrame,
        frameChild: identityFrame,
      },
      {
        bodyIndex: 2,
        parentBodyIndex: 0,
        jointKind: 'limited_hinge',
        jointId: 'steer_hinge',
        continuousJointIndex: -1,
        directionSign: 1,
        frameParent: identityFrame,
        frameChild: identityFrame,
      },
    ];

    // Parent rotates rapidly by 120 deg about Y between tick 0 and tick 4
    const tParentA: RigidTransform = { p: [0, 0, 0], q: axisAngleQuat([0, 1, 0], 0) };
    const tParentB: RigidTransform = { p: [0, 0, 0], q: axisAngleQuat([0, 1, 0], (120 * Math.PI) / 180) };

    // Slider translates along local +X from 1.0 to 1.04 while parent rotates
    const relSliderA: RigidTransform = { p: [1.0, 0, 0], q: [0, 0, 0, 1] };
    const relSliderB: RigidTransform = { p: [1.04, 0, 0], q: [0, 0, 0, 1] };

    // Limited hinge stays at local [0, 0, -1.0] and steers from -0.2 to +0.2 rad
    const relSteerA: RigidTransform = { p: [0, 0, -1.0], q: axisAngleQuat([0, 1, 0], -0.2) };
    const relSteerB: RigidTransform = { p: [0, 0, -1.0], q: axisAngleQuat([0, 1, 0], 0.2) };

    const interp = new SnapshotInterpolator({ kinematicTree: tree });
    interp.pushSnapshot(
      makeSnapshot({
        tick: 0,
        bufferId: 0,
        bodies: [
          tParentA,
          mulTransform(tParentA, relSliderA),
          mulTransform(tParentA, relSteerA),
        ],
      }),
    );
    interp.pushSnapshot(
      makeSnapshot({
        tick: 4,
        bufferId: 1,
        bodies: [
          tParentB,
          mulTransform(tParentB, relSliderB),
          mulTransform(tParentB, relSteerB),
        ],
      }),
    );

    const fMid = interp.interpolate(2)!;
    const sliderMid = readPose(fMid.poses, 1);
    const steerMid = readPose(fMid.poses, 2);

    // At 60 deg parent rotation, slider must lie on the circular arc of radius 1.02 (NOT chord 0.51!)
    const sliderRadius = Math.hypot(sliderMid.p[0], sliderMid.p[1], sliderMid.p[2]);
    expect(sliderRadius).toBeCloseTo(1.02, 5);
    // Steer child must remain at exact radius 1.0 from parent origin
    const steerRadius = Math.hypot(steerMid.p[0], steerMid.p[1], steerMid.p[2]);
    expect(steerRadius).toBeCloseTo(1.0, 5);
  });

  it('resets history and snaps on >12 tick gap, seek, runId change, and layout change', () => {
    const recycled: number[] = [];
    const interp = new SnapshotInterpolator({
      onRecycle: (ref) => recycled.push(ref.bufferId),
    });

    const poseA: RigidTransform = { p: [0, 0, 0], q: [0, 0, 0, 1] };
    const poseB: RigidTransform = { p: [10, 0, 0], q: [0, 0, 0, 1] };

    interp.pushSnapshot(makeSnapshot({ runId: 'run-1', tick: 0, bufferId: 0, bodies: [poseA] }));
    interp.pushSnapshot(makeSnapshot({ runId: 'run-1', tick: 4, bufferId: 1, bodies: [poseB] }));
    expect(interp.interpolate(2)!.snapped).toBe(false);

    // 1. Large gap (> 12 ticks: 4 -> 17 is gap 13 > MAX_INTERPOLATION_GAP_TICKS)
    expect(MAX_INTERPOLATION_GAP_TICKS).toBe(12);
    const rGap = interp.pushSnapshot(makeSnapshot({ runId: 'run-1', tick: 17, bufferId: 2, bodies: [poseB] }));
    expect(rGap).toEqual({ accepted: true, resetHistory: true, reason: 'RESET_LARGE_GAP' });
    expect(interp.interpolate(10)!.snapped).toBe(true);
    expect(recycled).toEqual([0, 1]);

    // 2. Seek resets history and recycles held buffer
    interp.seek();
    expect(interp.heldBufferCount).toBe(0);
    expect(recycled).toEqual([0, 1, 2]);

    // 3. runId change resets history
    interp.pushSnapshot(makeSnapshot({ runId: 'run-1', tick: 20, bufferId: 0, bodies: [poseA] }));
    const rRun = interp.pushSnapshot(makeSnapshot({ runId: 'run-2', tick: 0, bufferId: 1, bodies: [poseB] }));
    expect(rRun).toEqual({ accepted: true, resetHistory: true, reason: 'RESET_RUN_CHANGE' });
    expect(interp.currentRunId).toBe('run-2');

    // 4. bodyCount / continuousJointCount change resets history
    const rLayout = interp.pushSnapshot(
      makeSnapshot({ runId: 'run-2', tick: 4, bufferId: 2, bodies: [poseA, poseB], continuousAngles: [1.5] }),
    );
    expect(rLayout).toEqual({ accepted: true, resetHistory: true, reason: 'RESET_LAYOUT_CHANGE' });
    expect(interp.interpolate()!.bodyCount).toBe(2);
    expect(interp.interpolate()!.continuousJointCount).toBe(1);

    // 5. Locked expectedRunId rejects foreign runId immediately
    interp.setExpectedRunId('run-2');
    const rForeign = interp.pushSnapshot(makeSnapshot({ runId: 'run-old', tick: 8, bufferId: 3, bodies: [poseA] }));
    expect(rForeign).toEqual({ accepted: false, resetHistory: false, reason: 'REJECTED_STALE_RUN' });
    expect(recycled[recycled.length - 1]).toBe(3);
  });

  it('enforces 8-byte float64 alignment, zero-padding, and graceful 4-buffer pool exhaustion skip', () => {
    // Odd bodyCounts (1, 3, 5) require 4 bytes of zero padding so Float64Array is 8-byte aligned
    expect(align8Bytes(1 * 28)).toBe(32);
    expect(align8Bytes(3 * 28)).toBe(88);
    expect(align8Bytes(2 * 28)).toBe(56);

    const pool = new TransferableBufferPool(1);
    pool.configure(3, 2, 'run-pool'); // 3*28 = 84 -> align8 = 88 -> + 16 = 104 bytes

    const acquiredList = [];
    for (let i = 0; i < 4; i += 1) {
      const acq = pool.acquireForFill();
      expect(acq).not.toBeNull();
      expect(acq!.angleByteOffset).toBe(88);
      expect(acq!.angleByteOffset % 8).toBe(0);
      expect(acq!.byteLength).toBe(104);

      const views = createSnapshotViews(acq!.buffer, acq!.bodyCount, acq!.continuousJointCount);
      expect(views.padding.byteLength).toBe(4);
      expect(Array.from(views.padding)).toEqual([0, 0, 0, 0]);
      views.continuousJointAngles[0] = 123.4567890123;
      views.continuousJointAngles[1] = -987.6543210987;

      let transferred: ArrayBuffer | null = null;
      pool.commitTransfer(acq!.bufferId, (buf) => {
        transferred = structuredClone(buf, { transfer: [buf] });
      });
      acquiredList.push({ acq: acq!, transferred: transferred! });
    }

    // 5th acquire MUST return null (pool exhaustion -> skip snapshot without crashing)
    expect(pool.acquireForFill()).toBeNull();
    const statsExhausted = pool.getStats();
    expect(statsExhausted.skippedSnapshots).toBe(1);
    expect(statsExhausted.freeCount).toBe(0);
    expect(statsExhausted.mainOwnedCount).toBe(4);

    // Feed all 4 transferred buffers into SnapshotInterpolator wired to recycle back into pool
    const interp = new SnapshotInterpolator({
      onRecycle: (ref) => {
        const returned = structuredClone(ref.buffer, { transfer: [ref.buffer] });
        const res = pool.recycleFromMain({
          workerEpoch: ref.workerEpoch,
          runId: ref.runId,
          poolGeneration: ref.poolGeneration,
          bufferId: ref.bufferId,
          byteLength: ref.byteLength,
          buffer: returned,
        });
        expect(res.accepted).toBe(true);
      },
    });

    for (let i = 0; i < acquiredList.length; i += 1) {
      const item = acquiredList[i]!;
      interp.pushSnapshot({
        workerEpoch: item.acq.workerEpoch,
        runId: 'run-pool',
        poolGeneration: item.acq.poolGeneration,
        bufferId: item.acq.bufferId,
        tick: i * 4,
        bodyCount: 3,
        continuousJointCount: 2,
        buffer: item.transferred,
      });
    }

    // Interpolator holds at most 2 snapshots -> 2 already recycled back to FREE
    expect(interp.heldBufferCount).toBe(2);
    expect(pool.getStats().freeCount).toBe(2);

    // Dispose recycles the remaining 2 buffers -> all 4 FREE again
    interp.dispose();
    const statsFinal = pool.getStats();
    expect(statsFinal.freeCount).toBe(4);
    expect(statsFinal.mainOwnedCount).toBe(0);
    expect(statsFinal.totalRecycled).toBe(4);
  });

  it('B-9: advanceRenderTick(dt) drives interpolate() alpha smoothly via pacedRenderTick without extrapolation', () => {
    const interp = new SnapshotInterpolator({ renderDelayTicks: 4 });
    const bodyA: RigidTransform = { p: [0, 0, 0], q: [0, 0, 0, 1] };
    const bodyB: RigidTransform = { p: [12, 0, 0], q: [0, 0, 0, 1] };

    interp.pushSnapshot(
      makeSnapshot({ runId: 'run-pace', bufferId: 0, tick: 0, bodies: [bodyA] }),
    );
    interp.pushSnapshot(
      makeSnapshot({ runId: 'run-pace', bufferId: 1, tick: 12, bodies: [bodyB] }),
    );

    // Advance render tick in steps and verify interpolate() consumes pacedRenderTick
    const t1 = interp.advanceRenderTick(1 / 60, 120);
    const f1 = interp.interpolate();
    expect(t1).not.toBeNull();
    expect(f1).not.toBeNull();
    expect(f1!.renderTick).toBeCloseTo(t1!, 6);

    const t2 = interp.advanceRenderTick(1 / 60, 120);
    const f2 = interp.interpolate();
    expect(t2).not.toBeNull();
    expect(f2).not.toBeNull();
    expect(f2!.alpha).toBeGreaterThan(f1!.alpha);
    expect(f2!.renderTick).toBeCloseTo(t2!, 6);

    // Even after many advanceRenderTick calls, never extrapolates beyond snapB.tick (alpha <= 1)
    for (let i = 0; i < 20; i += 1) {
      interp.advanceRenderTick(1 / 60, 120);
    }
    const fEnd = interp.interpolate();
    expect(fEnd).not.toBeNull();
    expect(fEnd!.alpha).toBeLessThanOrEqual(1);
    expect(fEnd!.renderTick).toBeLessThanOrEqual(12);

    interp.dispose();
  });
});
