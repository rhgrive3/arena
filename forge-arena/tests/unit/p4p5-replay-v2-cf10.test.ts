/**
 * FORGE ARENA — P4/P5 Replay v2 (Section 9.2 & CF10) & Typed Fixture Adapter Isolation Tests
 */

import { describe, expect, it } from 'vitest';
import type { MachineIR } from '@forge-arena/assembly';
import { sha256Hex } from '@forge-arena/math';
import type { MachineHashes } from '@forge-arena/protocol';
import {
  computeCourseHash,
  generateLabCourse,
  generatePracticeCourse,
} from '@forge-arena/render/course-data';
import {
  REPLAY_V2_FOOTER_BYTES,
  REPLAY_V2_MAX_BYTES,
  REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK,
  REPLAY_V2_SEEK_ENTRY_BYTES,
  ReplayV2ValidationError,
  SnapshotInterpolator,
  buildContinuousHingeTree,
  computeCrc32,
  decodeReplayV2,
  encodeReplayV2,
  type ReplayV2SnapshotInput,
} from '@forge-arena/render/interpolation';
import {
  TypedP2P3FixtureAdapter,
  createTypedP2P3FixtureAdapter,
} from '../../apps/web/src/sim-bridge/p2p3-fixture-adapter';
import type { SimRunEvent, TelemetrySample } from '../../apps/web/src/sim-bridge/sim-runtime-port';

function createSampleMachineIr(batteryEnergyJ = 180_000): MachineIR {
  return {
    schemaVersion: '1.0',
    catalogVersion: 'ground-1.1',
    name: 'CF10/CF13 Test Rover',
    rootPartId: 'chassis',
    rootBodyId: 'body_root',
    bodies: [
      {
        bodyId: 'body_root',
        canonicalKey: 'chassis',
        isRoot: true,
        partIds: ['chassis', 'batt', 'comp', 'm_fl', 'm_fr'],
        massKg: 10.0,
        centerOfMass: [0, 0.35, 0],
        inertiaTensor: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        principalInertia: [1, 1, 1],
        principalAxesQuat: [0, 0, 0, 1],
        parts: [
          {
            partId: 'chassis',
            partKind: 'box',
            bodyId: 'body_root',
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [0, 0.35, 0],
            worldRotation: [0, 0, 0, 1],
          },
        ],
        colliders: [
          {
            colliderId: 'col_chassis',
            bodyId: 'body_root',
            partId: 'chassis',
            ownerKind: 'part',
            shape: { kind: 'box', size: [0.5, 0.12, 0.8] },
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [0, 0.35, 0],
            worldRotation: [0, 0, 0, 1],
            contactMaterial: 'metal',
            density: 0,
          },
        ],
      },
      {
        bodyId: 'body_wheel_l',
        canonicalKey: 'wheel_l',
        isRoot: false,
        partIds: ['wheel_l'],
        massKg: 1.5,
        centerOfMass: [-0.35, 0.14, -0.25],
        inertiaTensor: [0.02, 0, 0, 0, 0.01, 0, 0, 0, 0.01],
        principalInertia: [0.01, 0.01, 0.02],
        principalAxesQuat: [0, 0, 0, 1],
        parts: [
          {
            partId: 'wheel_l',
            partKind: 'wheel',
            bodyId: 'body_wheel_l',
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [-0.35, 0.14, -0.25],
            worldRotation: [0, 0, 0, 1],
          },
        ],
        colliders: [
          {
            colliderId: 'col_wheel_l',
            bodyId: 'body_wheel_l',
            partId: 'wheel_l',
            ownerKind: 'part',
            shape: { kind: 'cylinderX', length: 0.08, radius: 0.14 },
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [-0.35, 0.14, -0.25],
            worldRotation: [0, 0, 0, 1],
            contactMaterial: 'rubber',
            density: 0,
          },
        ],
      },
      {
        bodyId: 'body_wheel_r',
        canonicalKey: 'wheel_r',
        isRoot: false,
        partIds: ['wheel_r'],
        massKg: 1.5,
        centerOfMass: [0.35, 0.14, -0.25],
        inertiaTensor: [0.02, 0, 0, 0, 0.01, 0, 0, 0, 0.01],
        principalInertia: [0.01, 0.01, 0.02],
        principalAxesQuat: [0, 0, 0, 1],
        parts: [
          {
            partId: 'wheel_r',
            partKind: 'wheel',
            bodyId: 'body_wheel_r',
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [0.35, 0.14, -0.25],
            worldRotation: [0, 0, 0, 1],
          },
        ],
        colliders: [
          {
            colliderId: 'col_wheel_r',
            bodyId: 'body_wheel_r',
            partId: 'wheel_r',
            ownerKind: 'part',
            shape: { kind: 'cylinderX', length: 0.08, radius: 0.14 },
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [0.35, 0.14, -0.25],
            worldRotation: [0, 0, 0, 1],
            contactMaterial: 'rubber',
            density: 0,
          },
        ],
      },
      {
        bodyId: 'body_slider_arm',
        canonicalKey: 'arm_rear',
        isRoot: false,
        partIds: ['arm_rear'],
        massKg: 1.2,
        centerOfMass: [0, 0.25, 0.35],
        inertiaTensor: [0.02, 0, 0, 0, 0.02, 0, 0, 0, 0.02],
        principalInertia: [0.02, 0.02, 0.02],
        principalAxesQuat: [0, 0, 0, 1],
        parts: [
          {
            partId: 'arm_rear',
            partKind: 'box',
            bodyId: 'body_slider_arm',
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [0, 0.25, 0.35],
            worldRotation: [0, 0, 0, 1],
          },
        ],
        colliders: [
          {
            colliderId: 'col_arm_rear',
            bodyId: 'body_slider_arm',
            partId: 'arm_rear',
            ownerKind: 's1_rod',
            shape: { kind: 'cylinderX', length: 0.19, radius: 0.012 },
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0, 1],
            worldPosition: [0, 0.25, 0.35],
            worldRotation: [0, 0, 0, 1],
            contactMaterial: 'metal',
            density: 0,
          },
        ],
      },
    ],
    movableJoints: [
      {
        jointId: 'hinge_l',
        kind: 'hinge',
        partA: 'm_fl',
        partB: 'wheel_l',
        bodyA: 'body_root',
        bodyB: 'body_wheel_l',
        anchorA: [-0.35, -0.21, -0.25],
        anchorB: [0, 0, 0],
        partAnchorA: [-0.35, -0.21, -0.25],
        partAnchorB: [0, 0, 0],
        axisA: [-1, 0, 0],
        axisB: [-1, 0, 0],
        worldAxis: [-1, 0, 0],
        limit: null,
        spring: null,
      },
      {
        jointId: 'hinge_r',
        kind: 'hinge',
        partA: 'm_fr',
        partB: 'wheel_r',
        bodyA: 'body_root',
        bodyB: 'body_wheel_r',
        anchorA: [0.35, -0.21, -0.25],
        anchorB: [0, 0, 0],
        partAnchorA: [0.35, -0.21, -0.25],
        partAnchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        axisB: [1, 0, 0],
        worldAxis: [1, 0, 0],
        limit: null,
        spring: null,
      },
      {
        jointId: 'slider_rear',
        kind: 'slider',
        partA: 'chassis',
        partB: 'arm_rear',
        bodyA: 'body_root',
        bodyB: 'body_slider_arm',
        anchorA: [0, -0.1, 0.35],
        anchorB: [0, 0, 0],
        partAnchorA: [0, -0.1, 0.35],
        partAnchorB: [0, 0, 0],
        axisA: [0, 1, 0],
        axisB: [0, 1, 0],
        worldAxis: [0, 1, 0],
        limit: [-0.06, 0.06],
        spring: { k: 600, c: 25, rest: 0 },
      },
    ],
    actuators: [
      {
        actuatorId: 'act_l',
        jointId: 'hinge_l',
        motorPartId: 'm_fl',
        bodyA: 'body_root',
        bodyB: 'body_wheel_l',
        ratio: 5,
        ratedPowerW: 400,
        sku: 'M400',
      },
      {
        actuatorId: 'act_r',
        jointId: 'hinge_r',
        motorPartId: 'm_fr',
        bodyA: 'body_root',
        bodyB: 'body_wheel_r',
        ratio: 5,
        ratedPowerW: 400,
        sku: 'M400',
      },
    ],
    sensors: [],
    excludedColliderPairs: [],
    metrics: {
      totalMassKg: 14.2,
      totalCostCr: 380,
      envelopeM: [0.85, 0.5, 0.9],
      envelopeMin: [-0.425, 0, -0.45],
      envelopeMax: [0.425, 0.5, 0.45],
      dynamicRadiusM: 0.7,
      partCount: 8,
      bodyCount: 4,
      colliderCount: 4,
      movableJointCount: 3,
      actuatorCount: 2,
      sensorCount: 0,
      totalMotorRatedPowerW: 800,
      batteryEnergyJ,
      batteryPowerW: batteryEnergyJ > 0 ? 1200 : 0,
      centerOfMass: [0, 0.3, 0],
    },
  };
}

const SAMPLE_HASHES: MachineHashes = {
  rawMachineHash: sha256Hex('raw-sample-machine'),
  machineHash: sha256Hex('norm-sample-machine'),
  physicsHash: sha256Hex('phys-sample-machine'),
};

function makeMetadataBase(bodyCount: number, continuousJointCount: number) {
  return {
    runId: 'replay-test-001',
    rawMachineHash: SAMPLE_HASHES.rawMachineHash,
    machineHash: SAMPLE_HASHES.machineHash,
    physicsHash: SAMPLE_HASHES.physicsHash,
    simCoreHash: sha256Hex('sim-core'),
    rulesetHash: sha256Hex('ruleset'),
    catalogHash: sha256Hex('catalog'),
    engineHash: sha256Hex('engine'),
    courseHash: sha256Hex('course'),
    dtNumerator: 1,
    dtDenominator: 120,
    snapshotHz: 30,
    bodyCount,
    continuousJointCount,
    bodyMap: [],
    jointMap: [],
  };
}

function makeSyntheticSnapshots(
  count: number,
  bodyCount: number,
  continuousJointCount: number,
): ReplayV2SnapshotInput[] {
  const out: ReplayV2SnapshotInput[] = [];
  for (let i = 0; i < count; i += 1) {
    const poses = new Float32Array(bodyCount * 7);
    for (let b = 0; b < bodyCount; b += 1) {
      const base = b * 7;
      poses[base] = b * 0.5;
      poses[base + 1] = 0.25 + 0.01 * Math.sin(i * 0.1);
      poses[base + 2] = -i * 0.08;
      poses[base + 3] = 0;
      poses[base + 4] = 0;
      poses[base + 5] = 0;
      poses[base + 6] = 1;
    }
    const angles = new Float64Array(continuousJointCount);
    for (let j = 0; j < continuousJointCount; j += 1) {
      angles[j] = (j % 2 === 0 ? 1 : -1) * (i * 0.75 + 0.123456789012);
    }
    out.push({ tick: i * 4, poses, continuousJointAngles: angles });
  }
  return out;
}

describe('Replay v2 Binary Codec — Section 9.2 & CF10', () => {
  it('roundtrips multi-chunk (>60 snapshots) with odd bodyCount 8-byte padding, float64 angles, CRC32, and SHA-256', () => {
    const bodyCount = 3; // 3 * 28 = 84 bytes -> requires 4-byte zero pad to 88
    const jointCount = 2;
    const snapshots = makeSyntheticSnapshots(135, bodyCount, jointCount); // 60 + 60 + 15 = 3 chunks

    const encoded = encodeReplayV2({
      metadata: makeMetadataBase(bodyCount, jointCount),
      snapshots,
    });

    expect(encoded.truncated).toBe(false);
    expect(encoded.chunkCount).toBe(3);
    expect(encoded.lastTick).toBe(134 * 4);
    expect(encoded.replayHash).toBe(sha256Hex(encoded.bytes));
    expect(encoded.seekTable).toHaveLength(3);
    expect(encoded.seekTable[0]!.startTick).toBe(0);
    expect(encoded.seekTable[0]!.endTick).toBe(59 * 4);
    expect(encoded.seekTable[1]!.startTick).toBe(60 * 4);
    expect(encoded.seekTable[1]!.endTick).toBe(119 * 4);
    expect(encoded.seekTable[2]!.startTick).toBe(120 * 4);
    expect(encoded.seekTable[2]!.endTick).toBe(134 * 4);

    const decoded = decodeReplayV2(encoded.bytes);
    expect(decoded.replayHash).toBe(encoded.replayHash);
    expect(decoded.truncated).toBe(false);
    expect(decoded.lastTick).toBe(134 * 4);
    expect(decoded.snapshots).toHaveLength(135);

    expect(decoded.snapshots[0]!.isKeyframe).toBe(true);
    expect(decoded.snapshots[REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK]!.isKeyframe).toBe(true);
    expect(decoded.snapshots[REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK * 2]!.isKeyframe).toBe(true);

    for (const idx of [0, 59, 60, 120, 134]) {
      expect(decoded.snapshots[idx]!.tick).toBe(snapshots[idx]!.tick);
      expect(Array.from(decoded.snapshots[idx]!.poses)).toEqual(Array.from(snapshots[idx]!.poses));
      expect(Array.from(decoded.snapshots[idx]!.continuousJointAngles)).toEqual(
        Array.from(snapshots[idx]!.continuousJointAngles),
      );
    }
  });

  it('rejects corrupted magic, CRC32 mismatch, overlapping/OOB offsets, and invalid chunk lengths (CF10)', () => {
    const snapshots = makeSyntheticSnapshots(125, 3, 2); // 3 chunks
    const encoded = encodeReplayV2({
      metadata: makeMetadataBase(3, 2),
      snapshots,
    });

    const expectErrorCode = (mutator: (copy: Uint8Array) => void, expectedCode: string): void => {
      const copy = new Uint8Array(encoded.bytes);
      mutator(copy);
      try {
        decodeReplayV2(copy);
        expect.unreachable(`Expected ReplayV2ValidationError(${expectedCode})`);
      } catch (err) {
        expect(err).toBeInstanceOf(ReplayV2ValidationError);
        expect((err as ReplayV2ValidationError).code).toBe(expectedCode);
      }
    };

    expectErrorCode((buf) => {
      buf[0] = 0x58;
    }, 'INVALID_MAGIC');

    expectErrorCode((buf) => {
      new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(8, 99, true);
    }, 'UNSUPPORTED_VERSION');

    expectErrorCode((buf) => {
      const target = encoded.seekTable[0]!.byteOffset + 12;
      buf[target] = (buf[target]! ^ 0xff) & 0xff;
    }, 'CRC32_MISMATCH');

    expectErrorCode((buf) => {
      buf[buf.length - 1] = 0x42;
    }, 'INVALID_FOOTER_MAGIC');

    const footerOffset = encoded.bytes.byteLength - REPLAY_V2_FOOTER_BYTES;
    const seekTableOffset = new DataView(
      encoded.bytes.buffer,
      encoded.bytes.byteOffset,
      encoded.bytes.byteLength,
    ).getUint32(footerOffset, true);

    expectErrorCode((buf) => {
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      view.setUint32(seekTableOffset + 8, seekTableOffset + 100, true);
    }, 'INVALID_CHUNK_OFFSET');

    expectErrorCode((buf) => {
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      view.setUint32(
        seekTableOffset + REPLAY_V2_SEEK_ENTRY_BYTES + 8,
        encoded.seekTable[0]!.byteOffset + 16,
        true,
      );
    }, 'OVERLAPPING_CHUNK_OFFSET');

    expectErrorCode((buf) => {
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      view.setUint32(seekTableOffset + 16, encoded.seekTable[0]!.rawLength + 8, true);
    }, 'INVALID_CHUNK_LENGTH');

    expectErrorCode((buf) => {
      const entry0 = encoded.seekTable[0]!;
      const padOffset = entry0.byteOffset + 8 + 8 + 84;
      buf[padOffset] = 0xab;
      const newCrc = computeCrc32(buf, entry0.byteOffset, entry0.storedLength);
      new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(
        seekTableOffset + 20,
        newCrc,
        true,
      );
    }, 'INVALID_PADDING');
  });

  it('B-3: strips/truncates optional metadata.events before truncating pose snapshots and throws RangeError if 0-snapshot header exceeds cap', () => {
    const bodyCount = 2;
    const jointCount = 1;
    const snapshots = makeSyntheticSnapshots(10, bodyCount, jointCount);
    const manyEvents = Array.from({ length: 40 }, (_, i) => ({
      tick: i * 4,
      kind: 'telemetry_marker',
      message: `Event payload #${i} with extra diagnostic text to grow header size`,
    }));

    const baseMeta = makeMetadataBase(bodyCount, jointCount);
    const withEvents = encodeReplayV2({
      metadata: { ...baseMeta, events: manyEvents },
      snapshots,
    });
    const withoutEvents = encodeReplayV2({
      metadata: baseMeta,
      snapshots,
    });

    // Pick a cap that fits ALL 10 snapshots without events (plus truncated=true),
    // but cannot fit all 40 events + 10 snapshots.
    const tightCap = withoutEvents.bytes.byteLength + 128;
    expect(tightCap).toBeLessThan(withEvents.bytes.byteLength);

    const capped = encodeReplayV2({
      metadata: { ...baseMeta, events: manyEvents },
      snapshots,
      maxBytes: tightCap,
    });
    expect(capped.truncated).toBe(true);
    expect(capped.bytes.byteLength).toBeLessThanOrEqual(tightCap);

    const decoded = decodeReplayV2(capped.bytes);
    // All 10 pose snapshots MUST be preserved because events were truncated/stripped first
    expect(decoded.snapshots.length).toBe(10);
    expect((decoded.metadata.events?.length ?? 0)).toBeLessThan(manyEvents.length);

    // If even a 0-snapshot minimal header exceeds hardCap, encodeReplayV2 MUST throw RangeError
    expect(() =>
      encodeReplayV2({
        metadata: baseMeta,
        snapshots,
        maxBytes: 64,
      }),
    ).toThrow(RangeError);
  });

  it('B-4: strictly rejects NaN/Infinity poses & joint angles, totalSnapshots/lastTick mismatch, and invalid snapshotHz', () => {
    const bodyCount = 2;
    const jointCount = 1;
    const snapshots = makeSyntheticSnapshots(4, bodyCount, jointCount);
    const encoded = encodeReplayV2({
      metadata: makeMetadataBase(bodyCount, jointCount),
      snapshots,
    });

    const footerOffset = encoded.bytes.byteLength - REPLAY_V2_FOOTER_BYTES;
    const seekTableOffset = new DataView(
      encoded.bytes.buffer,
      encoded.bytes.byteOffset,
      encoded.bytes.byteLength,
    ).getUint32(footerOffset, true);
    const entry0 = encoded.seekTable[0]!;

    // 1. Corrupt Float32 pose to NaN (with valid recomputed CRC32) -> INVALID_CHUNK_CONTENT
    const nanPoseBuf = encoded.bytes.slice();
    const nanPoseView = new DataView(nanPoseBuf.buffer, nanPoseBuf.byteOffset, nanPoseBuf.byteLength);
    nanPoseView.setFloat32(entry0.byteOffset + 8 + 8, Number.NaN, true);
    nanPoseView.setUint32(
      seekTableOffset + 20,
      computeCrc32(nanPoseBuf, entry0.byteOffset, entry0.storedLength),
      true,
    );
    expect(() => decodeReplayV2(nanPoseBuf)).toThrow(ReplayV2ValidationError);

    // 2. Corrupt Float64 continuous joint angle to Infinity (with valid CRC32) -> INVALID_CHUNK_CONTENT
    const infAngleBuf = encoded.bytes.slice();
    const infAngleView = new DataView(infAngleBuf.buffer, infAngleBuf.byteOffset, infAngleBuf.byteLength);
    // bodyCount=2 => poseBytes=56 (already 8-byte aligned)
    infAngleView.setFloat64(entry0.byteOffset + 8 + 8 + 56, Number.POSITIVE_INFINITY, true);
    infAngleView.setUint32(
      seekTableOffset + 20,
      computeCrc32(infAngleBuf, entry0.byteOffset, entry0.storedLength),
      true,
    );
    expect(() => decodeReplayV2(infAngleBuf)).toThrow(ReplayV2ValidationError);

    // Helper to rebuild container with tampered metadata JSON (valid CRC32 & offsets)
    const buildWithTamperedMeta = (patch: Record<string, unknown>): Uint8Array => {
      const origHeaderLen = new DataView(
        encoded.bytes.buffer,
        encoded.bytes.byteOffset,
        encoded.bytes.byteLength,
      ).getUint32(12, true);
      const origChunksStart = 16 + origHeaderLen;
      const origMeta = JSON.parse(
        new TextDecoder().decode(encoded.bytes.subarray(16, origChunksStart)),
      ) as Record<string, unknown>;
      const newHeaderBytes = new TextEncoder().encode(JSON.stringify({ ...origMeta, ...patch }));
      const delta = newHeaderBytes.byteLength - origHeaderLen;
      const tail = encoded.bytes.subarray(origChunksStart);
      const out = new Uint8Array(16 + newHeaderBytes.byteLength + tail.byteLength);
      out.set(encoded.bytes.subarray(0, 16), 0);
      const v = new DataView(out.buffer, out.byteOffset, out.byteLength);
      v.setUint32(12, newHeaderBytes.byteLength, true);
      out.set(newHeaderBytes, 16);
      out.set(tail, 16 + newHeaderBytes.byteLength);

      // Shift seekTableOffset in footer & byteOffset in each seek table entry
      const newSeekOffset = seekTableOffset + delta;
      const newFooterOffset = out.byteLength - REPLAY_V2_FOOTER_BYTES;
      v.setUint32(newFooterOffset, newSeekOffset, true);
      for (let i = 0; i < encoded.seekTable.length; i += 1) {
        v.setUint32(
          newSeekOffset + i * REPLAY_V2_SEEK_ENTRY_BYTES + 8,
          encoded.seekTable[i]!.byteOffset + delta,
          true,
        );
      }
      return out;
    };

    // 3. Mismatched totalSnapshots
    expect(() => decodeReplayV2(buildWithTamperedMeta({ totalSnapshots: 99 }))).toThrow(
      ReplayV2ValidationError,
    );
    // 4. Mismatched lastTick
    expect(() => decodeReplayV2(buildWithTamperedMeta({ lastTick: 9999 }))).toThrow(
      ReplayV2ValidationError,
    );
    // 5. Invalid snapshotHz (<= 0)
    expect(() => decodeReplayV2(buildWithTamperedMeta({ snapshotHz: 0 }))).toThrow(
      ReplayV2ValidationError,
    );
    expect(() => decodeReplayV2(buildWithTamperedMeta({ snapshotHz: -30 }))).toThrow(
      ReplayV2ValidationError,
    );
  });

  it('cleanly truncates replays exceeding the 32 MiB hard cap without throwing', () => {
    const bodyCount = 48;
    const jointCount = 47;
    const sharedPoses = new Float32Array(bodyCount * 7);
    for (let b = 0; b < bodyCount; b += 1) {
      sharedPoses[b * 7 + 6] = 1;
    }
    const sharedAngles = new Float64Array(jointCount);
    const snapshots: ReplayV2SnapshotInput[] = new Array(20_000);
    for (let i = 0; i < snapshots.length; i += 1) {
      snapshots[i] = {
        tick: i * 4,
        poses: sharedPoses,
        continuousJointAngles: sharedAngles,
      };
    }

    const encoded = encodeReplayV2({
      metadata: makeMetadataBase(bodyCount, jointCount),
      snapshots,
    });

    expect(encoded.bytes.byteLength).toBeLessThanOrEqual(REPLAY_V2_MAX_BYTES);
    expect(encoded.truncated).toBe(true);
    expect(encoded.metadata.truncated).toBe(true);
    expect(encoded.metadata.totalSnapshots).toBeLessThan(20_000);
    expect(encoded.metadata.totalSnapshots).toBeGreaterThan(19_000);
    expect(encoded.lastTick).toBe((encoded.metadata.totalSnapshots - 1) * 4);

    const decoded = decodeReplayV2(encoded.bytes);
    expect(decoded.truncated).toBe(true);
    expect(decoded.lastTick).toBe(encoded.lastTick);
    expect(decoded.snapshots).toHaveLength(encoded.metadata.totalSnapshots);
    expect(decoded.replayHash).toBe(encoded.replayHash);
  });
});

describe('TypedP2P3FixtureAdapter — Normative 40m Course, LAB Null Score, Pool Safety & Determinism', () => {
  it('uses normative 40m practice-01 (spawn s=2m, 7 gates), C1=2W idle power, recycles pool, and disposes cleanly', async () => {
    const adapter = createTypedP2P3FixtureAdapter();
    expect(adapter).toBeInstanceOf(TypedP2P3FixtureAdapter);
    expect(adapter.runtimeMode).toBe('TYPED_FIXTURE_ISOLATED');
    expect(adapter.p2p3IntegrationGate).toBe('NOT_RUN');

    const ir = createSampleMachineIr();
    const tree = buildContinuousHingeTree(ir);
    const telemetry: TelemetrySample[] = [];
    const events: SimRunEvent[] = [];
    let maxWheelAngleRad = 0;
    let firstRootZ: number | null = null;

    let handleRef!: ReturnType<TypedP2P3FixtureAdapter['runMachine']>;
    const interpolator = new SnapshotInterpolator({
      kinematicTree: tree,
      onRecycle: (ref) => handleRef.recycleBuffer(ref),
    });

    handleRef = adapter.runMachine(
      {
        runId: 'fixture-run-01',
        machineIr: ir,
        hashes: SAMPLE_HASHES,
        courseId: 'practice-01',
        mode: 'practice',
        recordReplay: true,
      },
      {
        onSnapshot: (snap) => {
          const pushRes = interpolator.pushSnapshot(snap);
          expect(pushRes.accepted).toBe(true);
          const frame = interpolator.interpolate();
          if (frame) {
            if (firstRootZ === null) {
              firstRootZ = frame.poses[2]!;
            }
            for (let j = 0; j < frame.continuousJointAngles.length; j += 1) {
              maxWheelAngleRad = Math.max(
                maxWheelAngleRad,
                Math.abs(frame.continuousJointAngles[j]!),
              );
            }
          }
        },
        onTelemetry: (sample) => telemetry.push(sample),
        onEvent: (event) => events.push(event),
      },
    );

    const { result, replayBytes } = await handleRef.finished;
    // Pool is disposed in finalizeRun(), so late recycle calls from interpolator.dispose() must be safe
    expect(() => interpolator.dispose()).not.toThrow();

    // Normative Section 8.2 practice-01 hash & spawn at s = 2m (Z = -2.0m)
    const practiceCourse = generatePracticeCourse();
    expect(result.courseHash).toBe(computeCourseHash(practiceCourse));
    expect(firstRootZ).toBeCloseTo(-2.0, 5);

    // All 7 normative gates [4, 10, 14, 20, 28, 36, 40] passed
    const gateEvents = events.filter((e) => e.kind === 'gate');
    expect(gateEvents.map((g) => g.details?.sM)).toEqual([4, 10, 14, 20, 28, 36, 40]);

    // Section 4 C1 computer idle power at tick 0 (speed=0) === 2 W
    expect(telemetry[0]!.tick).toBe(0);
    expect(telemetry[0]!.speedMps).toBe(0);
    expect(telemetry[0]!.batteryPowerW).toBe(2);

    // Strict isolation provenance flags
    expect(result.resultVersion).toBe('1.2');
    expect(result.verified).toBe(false);
    expect(result.runtimeMode).toBe('TYPED_FIXTURE_ISOLATED');
    expect(result.p2p3IntegrationGate).toBe('NOT_RUN');
    expect(result.reason).toBe('FINISHED');
    expect(result.progress).toBe(1);
    expect(result.score).not.toBeNull();
    expect(result.score!).toBeGreaterThan(40);
    expect(result.score!).toBeLessThanOrEqual(100);

    // Continuous wheel hinges rotated > 360 deg
    expect(maxWheelAngleRad).toBeGreaterThan(2 * Math.PI);

    // TransferableBufferPool recycled during run and cleanly disposed on finalizeRun()
    const poolStats = handleRef.getBufferPoolStats!();
    expect(poolStats.totalTransferred).toBeGreaterThan(20);
    expect(poolStats.totalRecycled).toBeGreaterThan(0);
    expect(poolStats.freeCount).toBe(0);
    expect(poolStats.mainOwnedCount).toBe(0);
    expect(poolStats.workerFillCount).toBe(0);

    // Replay v2 binary validates strictly and matches result.replayHash
    expect(replayBytes).not.toBeNull();
    const decoded = adapter.parseReplay(replayBytes!);
    expect(decoded.replayHash).toBe(result.replayHash);
    expect(decoded.truncated).toBe(false);
    expect(decoded.snapshots.length).toBeGreaterThan(20);
  });

  it('emits score = null for LAB modes & abnormal stops, caps unfinished progress <= 1 - 1e-9, and handles detached buffers safely', async () => {
    const adapter = createTypedP2P3FixtureAdapter();
    const ir = createSampleMachineIr();

    // 1. LAB mode (`lab-hill`) must emit score: null and match normative generateLabCourse('lab-hill')
    const labHandle = adapter.runMachine(
      {
        runId: 'lab-hill-01',
        machineIr: ir,
        hashes: SAMPLE_HASHES,
        courseId: 'lab-hill',
        mode: 'lab-hill',
        recordReplay: false,
      },
      {},
    );
    const labDone = await labHandle.finished;
    expect(labDone.result.score).toBeNull();
    expect(labDone.result.scoreBreakdown).toBeUndefined();
    expect(labDone.result.courseHash).toBe(computeCourseHash(generateLabCourse('lab-hill')));

    // 2. Unfinished practice run (short durationS -> TIME_LIMIT) must cap progress <= 1 - 1e-9
    const unfinishedHandle = adapter.runMachine(
      {
        runId: 'unfinished-01',
        machineIr: ir,
        hashes: SAMPLE_HASHES,
        courseId: 'practice-01',
        mode: 'practice',
        durationS: 2.0,
        recordReplay: false,
      },
      {},
    );
    const unfinishedDone = await unfinishedHandle.finished;
    expect(unfinishedDone.result.reason).toBe('TIME_LIMIT');
    expect(unfinishedDone.result.progress).toBeLessThanOrEqual(1 - 1e-9);
    expect(unfinishedDone.result.progress).toBeGreaterThan(0);
    expect(unfinishedDone.result.score).not.toBeNull();
    expect(unfinishedDone.result.score!).toBeLessThan(40);

    // 3. Abnormal stop (HOST_ABORT) emits score: null & caps progress <= 1 - 1e-9
    const abortHandle = adapter.runMachine(
      {
        runId: 'abort-01',
        machineIr: ir,
        hashes: SAMPLE_HASHES,
        courseId: 'practice-01',
        mode: 'practice',
        realtimePace: true,
        recordReplay: false,
      },
      {},
    );
    // Detached / empty buffer recycle must NEVER throw DataCloneError
    const detachedBuf = new ArrayBuffer(16);
    structuredClone(detachedBuf, { transfer: [detachedBuf] });
    expect(() =>
      abortHandle.recycleBuffer({
        workerEpoch: 1,
        runId: 'abort-01',
        poolGeneration: 1,
        bufferId: 0,
        byteLength: 16,
        buffer: detachedBuf,
      }),
    ).not.toThrow();

    abortHandle.abort('user-cancel');
    const abortDone = await abortHandle.finished;
    expect(abortDone.result.reason).toBe('HOST_ABORT');
    expect(abortDone.result.score).toBeNull();
    expect(abortDone.result.progress).toBeLessThanOrEqual(1 - 1e-9);

    // 4. Zero-battery machine emits 0W computer power (Section 4)
    const noBattIr = createSampleMachineIr(0);
    const noBattTelemetry: TelemetrySample[] = [];
    const noBattHandle = adapter.runMachine(
      {
        runId: 'nobatt-01',
        machineIr: noBattIr,
        hashes: SAMPLE_HASHES,
        courseId: 'lab-flat',
        mode: 'lab-flat',
        durationS: 0.2,
        recordReplay: false,
      },
      {
        onTelemetry: (s) => noBattTelemetry.push(s),
      },
    );
    await noBattHandle.finished;
    expect(noBattTelemetry[0]!.batteryPowerW).toBe(0);
  });

  it('supports interactive LAB manualInputProvider and setManualInput with score: null', async () => {
    const adapter = createTypedP2P3FixtureAdapter();
    const ir = createSampleMachineIr();
    let driveCmd = 0.8;
    const telemetry: TelemetrySample[] = [];

    const handle = adapter.runMachine(
      {
        runId: 'lab-manual-01',
        machineIr: ir,
        hashes: SAMPLE_HASHES,
        courseId: 'lab-flat',
        mode: 'lab-manual',
        durationS: 0.5,
        recordReplay: false,
        manualInputProvider: () => ({
          drives: { act_l: driveCmd, act_r: driveCmd },
          brakes: { act_l: false, act_r: false },
        }),
      },
      {
        onTelemetry: (s) => telemetry.push(s),
      },
    );

    // Verify setManualInput exists and accepts updated drive/brake maps
    expect(typeof handle.setManualInput).toBe('function');
    handle.setManualInput!({ drives: { act_l: 0.5, act_r: 0.5 }, brakes: { act_l: 0, act_r: 0 } });
    driveCmd = 0.8;

    const done = await handle.finished;
    expect(done.result.score).toBeNull();
    expect(telemetry.some((t) => t.speedMps > 0.5)).toBe(true);
  });

  it('produces bit-identical deterministic results across repeated runs and survives pool exhaustion', async () => {
    const adapter = createTypedP2P3FixtureAdapter();
    const ir = createSampleMachineIr();

    const runOnce = async (recycleSnapshots: boolean) => {
      let handle!: ReturnType<TypedP2P3FixtureAdapter['runMachine']>;
      handle = adapter.runMachine(
        {
          runId: 'det-run-01',
          machineIr: ir,
          hashes: SAMPLE_HASHES,
          courseId: 'practice-01',
          mode: 'practice',
          recordReplay: true,
        },
        {
          onSnapshot: (snap) => {
            if (recycleSnapshots) {
              handle.recycleBuffer({
                workerEpoch: snap.workerEpoch,
                runId: snap.runId,
                poolGeneration: snap.poolGeneration,
                bufferId: snap.bufferId,
                byteLength: snap.buffer.byteLength,
                buffer: snap.buffer,
              });
            }
          },
        },
      );
      const completion = await handle.finished;
      return { completion, stats: handle.getBufferPoolStats!() };
    };

    const runA = await runOnce(true);
    const runB = await runOnce(true);
    const runC = await runOnce(false);

    expect(runA.completion.result).toEqual(runB.completion.result);
    expect(runC.completion.result).toEqual(runA.completion.result);
    expect(runC.stats.totalTransferred).toBe(4);
    expect(runC.stats.skippedSnapshots).toBeGreaterThan(0);
  });

  it('B-10: normalizes progress from startPose.sM (2m) over 38m span so immobile start yields progress === 0', async () => {
    const adapter = createTypedP2P3FixtureAdapter();
    const ir = createSampleMachineIr();
    const firstTelems: number[] = [];
    const handle = adapter.runMachine(
      {
        runId: 'b10-immobile-01',
        machineIr: ir,
        hashes: SAMPLE_HASHES,
        courseId: 'practice-01',
        mode: 'lab-manual',
        manualControls: {},
      },
      {
        onTelemetry: (t) => {
          firstTelems.push(t.progress);
        },
      },
    );
    const completion = await handle.finished;
    expect(firstTelems.length).toBeGreaterThan(0);
    expect(firstTelems[0]).toBe(0);
    expect(completion.result.progress).toBe(0);
  });

  it('D-5: encodeReplayV2 rejects non-finite poses and continuousJointAngles', () => {
    const badPoseSnapshots = makeSyntheticSnapshots(3, 2, 2);
    badPoseSnapshots[1]!.poses[4] = Number.NaN;
    expect(() =>
      encodeReplayV2({
        metadata: makeMetadataBase(2, 2),
        snapshots: badPoseSnapshots,
      }),
    ).toThrow(RangeError);

    const infPoseSnapshots = makeSyntheticSnapshots(3, 2, 2);
    infPoseSnapshots[2]!.poses[0] = Number.POSITIVE_INFINITY;
    expect(() =>
      encodeReplayV2({
        metadata: makeMetadataBase(2, 2),
        snapshots: infPoseSnapshots,
      }),
    ).toThrow(RangeError);

    const badAngleSnapshots = makeSyntheticSnapshots(3, 2, 2);
    badAngleSnapshots[0]!.continuousJointAngles[1] = Number.NEGATIVE_INFINITY;
    expect(() =>
      encodeReplayV2({
        metadata: makeMetadataBase(2, 2),
        snapshots: badAngleSnapshots,
      }),
    ).toThrow(RangeError);
  });

  it('D-5: decodeReplayV2 rejects non-zero reserved 4 bytes in chunk header even with valid CRC32', () => {
    const snapshots = makeSyntheticSnapshots(10, 2, 1);
    const encoded = encodeReplayV2({
      metadata: makeMetadataBase(2, 1),
      snapshots,
    });

    const tampered = new Uint8Array(encoded.bytes);
    const view = new DataView(tampered.buffer, tampered.byteOffset, tampered.byteLength);
    const entry0 = encoded.seekTable[0]!;
    // Write non-zero value into chunk header reserved bytes [chunkStart + 4 .. chunkStart + 7]
    view.setUint32(entry0.byteOffset + 4, 0x00000001, true);

    // Recompute chunk CRC32 in seek table so CRC check passes and reserved-byte check triggers
    const footerOffset = tampered.byteLength - REPLAY_V2_FOOTER_BYTES;
    const seekTableOffset = view.getUint32(footerOffset, true);
    const newCrc = computeCrc32(tampered, entry0.byteOffset, entry0.storedLength);
    view.setUint32(seekTableOffset + 20, newCrc, true);

    try {
      decodeReplayV2(tampered);
      expect.unreachable('Expected ReplayV2ValidationError(INVALID_CHUNK_CONTENT)');
    } catch (err) {
      expect(err).toBeInstanceOf(ReplayV2ValidationError);
      expect((err as ReplayV2ValidationError).code).toBe('INVALID_CHUNK_CONTENT');
    }
  });
});
