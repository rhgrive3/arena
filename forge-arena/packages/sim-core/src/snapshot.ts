/**
 * FORGE ARENA — Replay Snapshot Layout Metadata & Binary Buffer Writer (Spec 9.2 / 10.4)
 *
 * Binary snapshot contract (P4/P5):
 *   - Body poses: float32[7] per body `[x, y, z, qx, qy, qz, qw]` (28 bytes/body, LE)
 *     in canonical `mapped.bodies` order.
 *   - Zero padding from `poseByteLength` to `jointAnglesByteOffset = align8(poseByteLength)`.
 *   - Continuous hinge cumulative unwrapped angles: float64 (8 bytes/joint, LE)
 *     in canonical `mapped.continuousHingeJointIndices` order.
 *
 * Pure deterministic module: zero DOM, Three.js, Node built-ins, wall clock, or Math.random.
 */

import type { ColliderIR } from '@forge-arena/assembly';
import {
  createEmptyBodyState,
  createEmptyJointState,
  type PhysicsAdapter,
} from '@forge-arena/physics-rapier';
import type {
  MappedMachine,
  SnapshotBodyMapEntry,
  SnapshotContinuousJointMapEntry,
  SnapshotLayoutMetadata,
} from './types';

export const SNAPSHOT_POSE_BYTES_PER_BODY = 28 as const; // 7 x float32
export const SNAPSHOT_ANGLE_BYTES_PER_JOINT = 8 as const; // 1 x float64

/**
 * Rounds `n` up to the next 8-byte boundary.
 */
export function align8(n: number): number {
  return Math.ceil(n / 8) * 8;
}

/**
 * Builds the static P4/P5 snapshot layout metadata emitted on machine load (Spec 9.2 / 10.4).
 */
export function buildSnapshotLayoutMetadata(mapped: MappedMachine): SnapshotLayoutMetadata {
  const bodyCount = mapped.bodies.length;
  const continuousJointCount = mapped.continuousHingeJointIndices.length;
  const poseByteLength = bodyCount * SNAPSHOT_POSE_BYTES_PER_BODY;
  const jointAnglesByteOffset = align8(poseByteLength);
  const totalByteLength = jointAnglesByteOffset + continuousJointCount * SNAPSHOT_ANGLE_BYTES_PER_JOINT;

  // Index ColliderIR by colliderId from MachineIR so collider local transforms are exact.
  const irColliderById = new Map<string, ColliderIR>();
  for (const irBody of mapped.ir.bodies) {
    for (const col of irBody.colliders) {
      irColliderById.set(col.colliderId, col);
    }
  }

  // Group mapped parts and colliders by bodyIndex in canonical order.
  const partsByBodyIndex: Array<
    Array<{
      readonly partId: string;
      readonly partKind: string;
      readonly localPosition: readonly [number, number, number];
      readonly localRotation: readonly [number, number, number, number];
    }>
  > = Array.from({ length: bodyCount }, () => []);

  for (const part of mapped.parts) {
    const bucket = partsByBodyIndex[part.bodyIndex];
    if (bucket) {
      bucket.push({
        partId: part.partId,
        partKind: part.partKind,
        localPosition: [part.localPosition[0], part.localPosition[1], part.localPosition[2]],
        localRotation: [
          part.localRotation[0],
          part.localRotation[1],
          part.localRotation[2],
          part.localRotation[3],
        ],
      });
    }
  }

  const collidersByBodyIndex: Array<
    Array<{
      readonly colliderId: string;
      readonly partId: string;
      readonly ownerKind: 'part' | 's1_barrel' | 's1_rod';
      readonly localPosition: readonly [number, number, number];
      readonly localRotation: readonly [number, number, number, number];
    }>
  > = Array.from({ length: bodyCount }, () => []);

  for (const col of mapped.colliders) {
    const bucket = collidersByBodyIndex[col.bodyIndex];
    if (bucket) {
      const irCol = irColliderById.get(col.colliderId);
      const localPosition: readonly [number, number, number] = irCol
        ? [irCol.localPosition[0], irCol.localPosition[1], irCol.localPosition[2]]
        : [0, 0, 0];
      const localRotation: readonly [number, number, number, number] = irCol
        ? [
            irCol.localRotation[0],
            irCol.localRotation[1],
            irCol.localRotation[2],
            irCol.localRotation[3],
          ]
        : [0, 0, 0, 1];
      bucket.push({
        colliderId: col.colliderId,
        partId: col.partId,
        ownerKind: col.ownerKind,
        localPosition,
        localRotation,
      });
    }
  }

  const bodyMap: SnapshotBodyMapEntry[] = mapped.bodies.map((body) => ({
    bodyIndex: body.bodyIndex,
    bodyId: body.bodyId,
    isRoot: body.isRoot,
    parts: partsByBodyIndex[body.bodyIndex] ?? [],
    colliders: collidersByBodyIndex[body.bodyIndex] ?? [],
  }));

  const continuousJointMap: SnapshotContinuousJointMapEntry[] =
    mapped.continuousHingeJointIndices.map((jointIndex, continuousJointIndex) => {
      const joint = mapped.joints[jointIndex]!;
      return {
        continuousJointIndex,
        jointIndex,
        jointId: joint.jointId,
        parentBodyIndex: joint.bodyIndexA,
        childBodyIndex: joint.bodyIndexB,
        anchorA: [joint.anchorA[0], joint.anchorA[1], joint.anchorA[2]],
        anchorB: [joint.anchorB[0], joint.anchorB[1], joint.anchorB[2]],
        axisA: [joint.axisA[0], joint.axisA[1], joint.axisA[2]],
        axisB: [joint.axisB[0], joint.axisB[1], joint.axisB[2]],
      };
    });

  return {
    bodyCount,
    continuousJointCount,
    poseByteLength,
    jointAnglesByteOffset,
    totalByteLength,
    bodyMap,
    continuousJointMap,
  };
}

/**
 * Writes the current physics pose & continuous hinge angle snapshot into `buffer`.
 *
 * Layout (little-endian):
 *   - `[0, poseByteLength)`: float32 `[x, y, z, qx, qy, qz, qw]` per body in `mapped.bodies` order
 *   - `[poseByteLength, jointAnglesByteOffset)`: zero-filled alignment padding (0 or 4 bytes)
 *   - `[jointAnglesByteOffset, totalByteLength)`: float64 cumulative unwrapped angle per continuous hinge
 *     in `mapped.continuousHingeJointIndices` order.
 */
export function writeSnapshotToBuffer(
  adapter: PhysicsAdapter,
  mapped: MappedMachine,
  buffer: ArrayBuffer,
): void {
  const bodyCount = mapped.bodies.length;
  const continuousJointCount = mapped.continuousHingeJointIndices.length;
  const poseByteLength = bodyCount * SNAPSHOT_POSE_BYTES_PER_BODY;
  const jointAnglesByteOffset = align8(poseByteLength);
  const totalByteLength =
    jointAnglesByteOffset + continuousJointCount * SNAPSHOT_ANGLE_BYTES_PER_JOINT;

  if (buffer.byteLength < totalByteLength) {
    throw new RangeError(
      `Snapshot buffer too small: got ${buffer.byteLength} bytes, need at least ${totalByteLength} bytes`,
    );
  }

  const view = new DataView(buffer);
  const bodyState = createEmptyBodyState();

  for (let i = 0; i < bodyCount; i++) {
    const body = mapped.bodies[i]!;
    adapter.getBodyState(body.bodyId, bodyState);
    const base = i * SNAPSHOT_POSE_BYTES_PER_BODY;
    view.setFloat32(base + 0, bodyState.translation[0], true);
    view.setFloat32(base + 4, bodyState.translation[1], true);
    view.setFloat32(base + 8, bodyState.translation[2], true);
    view.setFloat32(base + 12, bodyState.rotation[0], true);
    view.setFloat32(base + 16, bodyState.rotation[1], true);
    view.setFloat32(base + 20, bodyState.rotation[2], true);
    view.setFloat32(base + 24, bodyState.rotation[3], true);
  }

  // Zero any alignment padding between poseByteLength and jointAnglesByteOffset.
  for (let off = poseByteLength; off < jointAnglesByteOffset; off++) {
    view.setUint8(off, 0);
  }

  const jointState = createEmptyJointState();
  for (let cIdx = 0; cIdx < continuousJointCount; cIdx++) {
    const jointIndex = mapped.continuousHingeJointIndices[cIdx]!;
    const joint = mapped.joints[jointIndex]!;
    adapter.getJointState(joint.jointId, jointState);
    const angle = jointState.unwrapAngleRad ?? jointState.position;
    view.setFloat64(
      jointAnglesByteOffset + cIdx * SNAPSHOT_ANGLE_BYTES_PER_JOINT,
      Object.is(angle, -0) ? 0 : angle,
      true,
    );
  }
}
