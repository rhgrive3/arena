/**
 * FORGE ARENA — Snapshot Interpolation Engine (Design Spec v1.3 Section 10.4 & CF13)
 *
 * Pure deterministic read-only render interpolation module:
 * - Accepts monotonic ticks for a single runId; rejects stale/out-of-order ticks and
 *   triggers immediate buffer recycling.
 * - Holds at most 2 snapshots (snapA, snapB) at any time; invokes onRecycle in a
 *   finally-safe, at-most-once manner whenever a snapshot is replaced, discarded,
 *   reset, or disposed.
 * - Default render delay of 4 ticks behind latest arrived tick, alpha clamped to [0, 1]
 *   (never extrapolates beyond snapB).
 * - Resets history and snaps to latest pose on: first snapshot, seek, runId change,
 *   bodyCount/continuousJointCount change, or large gap (tickB - tickA > 12).
 * - Standard body interpolation: linear position lerp + shortest-path quaternion slerp
 *   (negating one quaternion if dot < 0; nlerp when dot > 0.9995).
 * - Exact Continuous-Hinge Tree Reconstruction (Section 10.4):
 *   Reconstructs child poses from root through movable joints using Float64 cumulative
 *   angles theta = thetaA + alpha * (thetaB - thetaA) and endpoint error transforms
 *   D = RotX(theta)^-1 * A^-1 * T_parent^-1 * T_child * B, matching T_childA at alpha=0
 *   and T_childB at alpha=1 to floating-point precision.
 * - Limited hinges & sliders: interpolates parent-to-child relative transform
 *   T_rel = T_parent^-1 * T_child so rapid parent rotation propagates cleanly to children.
 */

import type { MachineIR } from '@forge-arena/assembly';
import type { Quat, ReadonlyQuat, ReadonlyVec3, Vec3 } from '@forge-arena/math';

export const RENDER_DELAY_TICKS = 4 as const;
export const MAX_INTERPOLATION_GAP_TICKS = 12 as const;
export const QUAT_NLERP_DOT_THRESHOLD = 0.9995 as const;
export const POSE_FLOATS_PER_BODY = 7 as const;
export const POSE_BYTES_PER_BODY = 28 as const;
export const ANGLE_BYTES_PER_JOINT = 8 as const;

export interface RigidTransform {
  readonly p: ReadonlyVec3;
  readonly q: ReadonlyQuat;
}

export type KinematicJointKind = 'root' | 'continuous_hinge' | 'limited_hinge' | 'slider';

/**
 * Kinematic tree node describing a rigid body in topological (root-to-leaf) order
 * for Section 10.4 continuous-hinge twist reconstruction and relative-transform propagation.
 */
export interface ContinuousHingeTreeNode {
  /** Index of this rigid body in the fixed body pose array. */
  readonly bodyIndex: number;
  /** Index of parent rigid body (-1 for root). */
  readonly parentBodyIndex: number;
  /** Joint kind connecting parentBodyIndex -> bodyIndex. */
  readonly jointKind: KinematicJointKind;
  /** Movable joint ID (null for root). */
  readonly jointId: string | null;
  /** Index into the Float64Array of continuous hinge angles (-1 unless continuous_hinge). */
  readonly continuousJointIndex: number;
  /** +1 when traversing joint a->b, -1 when traversing joint b->a. */
  readonly directionSign: 1 | -1;
  /** Parent-body local joint frame A where local +X is the hinge axis. */
  readonly frameParent: RigidTransform;
  /** Child-body local joint frame B where local +X is the hinge axis. */
  readonly frameChild: RigidTransform;
}

export interface SnapshotBufferRef {
  readonly workerEpoch: number;
  readonly runId: string;
  readonly poolGeneration: number;
  readonly bufferId: number;
  readonly byteLength: number;
  readonly buffer: ArrayBuffer;
}

export interface IncomingSnapshot {
  readonly workerEpoch: number;
  readonly runId: string;
  readonly poolGeneration: number;
  readonly bufferId: number;
  readonly tick: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly buffer: ArrayBuffer;
}

export type SnapshotPushReason =
  | 'ACCEPTED'
  | 'RESET_FIRST'
  | 'RESET_RUN_CHANGE'
  | 'RESET_LAYOUT_CHANGE'
  | 'RESET_LARGE_GAP'
  | 'REJECTED_DISPOSED'
  | 'REJECTED_STALE_RUN'
  | 'REJECTED_STALE_TICK'
  | 'REJECTED_INVALID_BUFFER';

export interface SnapshotPushResult {
  readonly accepted: boolean;
  readonly resetHistory: boolean;
  readonly reason: SnapshotPushReason;
}

export interface InterpolatedFrame {
  readonly runId: string;
  readonly renderTick: number;
  readonly tickA: number;
  readonly tickB: number;
  readonly alpha: number;
  readonly snapped: boolean;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  /** Packed Float32Array [px, py, pz, qx, qy, qz, qw] per body. */
  readonly poses: Float32Array;
  /** Linearly interpolated Float64Array of continuous hinge cumulative angles (rad). */
  readonly continuousJointAngles: Float64Array;
}

export interface SnapshotInterpolatorOptions {
  /** Invoked at most once per buffer when a snapshot is replaced, rejected, reset, or disposed. */
  readonly onRecycle?: (ref: SnapshotBufferRef) => void;
  /** Number of simulation ticks behind latest arrived tick (default 4). */
  readonly renderDelayTicks?: number;
  /** Maximum tick gap before resetting history and snapping (default 12). */
  readonly maxGapTicks?: number;
  /** Optional kinematic tree in topological (parent-before-child) order. */
  readonly kinematicTree?: readonly ContinuousHingeTreeNode[];
  /** Optional locked runId; snapshots with any other runId are rejected and recycled immediately. */
  readonly expectedRunId?: string | null;
}

// ============================================================================
// Pure Transform & Quaternion Math Helpers (Internal & Exported)
// ============================================================================

export function align8Bytes(bytes: number): number {
  return Math.ceil(bytes / 8) * 8;
}

export function expectedSnapshotByteLength(
  bodyCount: number,
  continuousJointCount: number,
): number {
  return align8Bytes(bodyCount * POSE_BYTES_PER_BODY) + continuousJointCount * ANGLE_BYTES_PER_JOINT;
}

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function normalizeQuatRaw(x: number, y: number, z: number, w: number): Quat {
  const len = Math.hypot(x, y, z, w);
  if (!(len > 0) || !Number.isFinite(len)) {
    return [0, 0, 0, 1];
  }
  const inv = 1 / len;
  return [x * inv, y * inv, z * inv, w * inv];
}

function quatMul(a: ReadonlyQuat, b: ReadonlyQuat): Quat {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0];
  const by = b[1];
  const bz = b[2];
  const bw = b[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function quatConj(q: ReadonlyQuat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

function quatRotateVec(q: ReadonlyQuat, v: ReadonlyVec3): Vec3 {
  const qx = q[0];
  const qy = q[1];
  const qz = q[2];
  const qw = q[3];
  const vx = v[0];
  const vy = v[1];
  const vz = v[2];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

/**
 * Shortest-path quaternion spherical linear interpolation (Section 10.4):
 * - Negates qB if dot(qA, qB) < 0 so interpolation always takes the shortest arc.
 * - Falls back to normalized linear interpolation (nlerp) when dot > 0.9995.
 */
export function slerpShortestQuat(a: ReadonlyQuat, b: ReadonlyQuat, alpha: number): Quat {
  const t = clamp01(alpha);
  const qa = normalizeQuatRaw(a[0], a[1], a[2], a[3]);
  const qb = normalizeQuatRaw(b[0], b[1], b[2], b[3]);

  let bx = qb[0];
  let by = qb[1];
  let bz = qb[2];
  let bw = qb[3];

  let dot = qa[0] * bx + qa[1] * by + qa[2] * bz + qa[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }

  if (dot > QUAT_NLERP_DOT_THRESHOLD) {
    return normalizeQuatRaw(
      qa[0] + t * (bx - qa[0]),
      qa[1] + t * (by - qa[1]),
      qa[2] + t * (bz - qa[2]),
      qa[3] + t * (bw - qa[3]),
    );
  }

  const clampedDot = dot > 1 ? 1 : dot;
  const theta0 = Math.acos(clampedDot);
  const sinTheta0 = Math.sin(theta0);
  if (!(sinTheta0 > 1e-12)) {
    return normalizeQuatRaw(
      qa[0] + t * (bx - qa[0]),
      qa[1] + t * (by - qa[1]),
      qa[2] + t * (bz - qa[2]),
      qa[3] + t * (bw - qa[3]),
    );
  }

  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const s0 = Math.cos(theta) - (clampedDot * sinTheta) / sinTheta0;
  const s1 = sinTheta / sinTheta0;

  return normalizeQuatRaw(
    s0 * qa[0] + s1 * bx,
    s0 * qa[1] + s1 * by,
    s0 * qa[2] + s1 * bz,
    s0 * qa[3] + s1 * bw,
  );
}

/** Pure rotation transform about local +X axis by angle theta (radians). */
export function rotXTransform(thetaRad: number): RigidTransform {
  const half = thetaRad * 0.5;
  return {
    p: [0, 0, 0],
    q: [Math.sin(half), 0, 0, Math.cos(half)],
  };
}

/** Rigid transform composition: T1 * T2. */
export function mulTransform(a: RigidTransform, b: RigidTransform): RigidTransform {
  const rp = quatRotateVec(a.q, b.p);
  return {
    p: [a.p[0] + rp[0], a.p[1] + rp[1], a.p[2] + rp[2]],
    q: normalizeQuatRaw(...quatMul(a.q, b.q)),
  };
}

/** Rigid transform inverse: T^-1. */
export function invTransform(t: RigidTransform): RigidTransform {
  const qInv = quatConj(normalizeQuatRaw(t.q[0], t.q[1], t.q[2], t.q[3]));
  const invP = quatRotateVec(qInv, [-t.p[0], -t.p[1], -t.p[2]]);
  return {
    p: invP,
    q: qInv,
  };
}

/** Interpolates two rigid transforms with linear translation lerp and shortest-path slerp. */
export function lerpSlerpTransform(
  a: RigidTransform,
  b: RigidTransform,
  alpha: number,
): RigidTransform {
  const t = clamp01(alpha);
  return {
    p: [
      a.p[0] + t * (b.p[0] - a.p[0]),
      a.p[1] + t * (b.p[1] - a.p[1]),
      a.p[2] + t * (b.p[2] - a.p[2]),
    ],
    q: slerpShortestQuat(a.q, b.q, t),
  };
}

/**
 * Builds a deterministic orthonormal local joint frame with origin at `anchor`
 * and local `+X` aligned with unit `axis`.
 */
export function buildLocalJointFrame(
  anchor: ReadonlyVec3,
  axis: ReadonlyVec3,
): RigidTransform {
  const axLen = Math.hypot(axis[0], axis[1], axis[2]);
  const ex: Vec3 =
    axLen > 1e-12 ? [axis[0] / axLen, axis[1] / axLen, axis[2] / axLen] : [1, 0, 0];

  // Choose a deterministic reference vector not parallel to ex.
  const ref: Vec3 = Math.abs(ex[1]) < 0.9 ? [0, 1, 0] : [0, 0, 1];

  // ez = normalize(cross(ex, ref))
  const zx = ex[1] * ref[2] - ex[2] * ref[1];
  const zy = ex[2] * ref[0] - ex[0] * ref[2];
  const zz = ex[0] * ref[1] - ex[1] * ref[0];
  const zLen = Math.hypot(zx, zy, zz);
  const ez: Vec3 = zLen > 1e-12 ? [zx / zLen, zy / zLen, zz / zLen] : [0, 0, 1];

  // ey = cross(ez, ex)
  const ey: Vec3 = [
    ez[1] * ex[2] - ez[2] * ex[1],
    ez[2] * ex[0] - ez[0] * ex[2],
    ez[0] * ex[1] - ez[1] * ex[0],
  ];

  // Rotation matrix columns are [ex, ey, ez].
  const m00 = ex[0];
  const m01 = ey[0];
  const m02 = ez[0];
  const m10 = ex[1];
  const m11 = ey[1];
  const m12 = ez[1];
  const m20 = ex[2];
  const m21 = ey[2];
  const m22 = ez[2];

  const trace = m00 + m11 + m22;
  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;

  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    qw = 0.25 * s;
    qx = (m21 - m12) / s;
    qy = (m02 - m20) / s;
    qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }

  return {
    p: [anchor[0], anchor[1], anchor[2]],
    q: normalizeQuatRaw(qx, qy, qz, qw),
  };
}

/**
 * Builds the topological kinematic tree descriptor (`ContinuousHingeTreeNode[]`)
 * from a validated `MachineIR`, rooted at `ir.rootBodyId`.
 */
export function buildContinuousHingeTree(ir: MachineIR): ContinuousHingeTreeNode[] {
  const bodyIndexById = new Map<string, number>();
  for (let i = 0; i < ir.bodies.length; i += 1) {
    const body = ir.bodies[i]!;
    bodyIndexById.set(body.bodyId, i);
  }

  const continuousIndexByJointId = new Map<string, number>();
  let contIdx = 0;
  for (const joint of ir.movableJoints) {
    if (joint.kind === 'hinge' && joint.limit === null) {
      continuousIndexByJointId.set(joint.jointId, contIdx);
      contIdx += 1;
    }
  }

  const rootBodyIndex = bodyIndexById.get(ir.rootBodyId) ?? 0;
  if (ir.bodies.length === 0) {
    return [];
  }

  // Adjacency list keyed by bodyIndex
  interface AdjacencyEdge {
    neighborBodyIndex: number;
    jointId: string;
    jointKind: 'continuous_hinge' | 'limited_hinge' | 'slider';
    continuousJointIndex: number;
    directionSign: 1 | -1;
    frameParent: RigidTransform;
    frameChild: RigidTransform;
  }

  const adj = new Map<number, AdjacencyEdge[]>();
  for (let i = 0; i < ir.bodies.length; i += 1) {
    adj.set(i, []);
  }

  for (const joint of ir.movableJoints) {
    const idxA = bodyIndexById.get(joint.bodyA);
    const idxB = bodyIndexById.get(joint.bodyB);
    if (idxA === undefined || idxB === undefined) continue;

    const isContinuous = joint.kind === 'hinge' && joint.limit === null;
    const jointKind: 'continuous_hinge' | 'limited_hinge' | 'slider' =
      joint.kind === 'slider'
        ? 'slider'
        : isContinuous
          ? 'continuous_hinge'
          : 'limited_hinge';
    const continuousJointIndex = isContinuous
      ? (continuousIndexByJointId.get(joint.jointId) ?? -1)
      : -1;

    const frameA = buildLocalJointFrame(joint.anchorA, joint.axisA);
    const frameB = buildLocalJointFrame(joint.anchorB, joint.axisB);

    adj.get(idxA)!.push({
      neighborBodyIndex: idxB,
      jointId: joint.jointId,
      jointKind,
      continuousJointIndex,
      directionSign: 1,
      frameParent: frameA,
      frameChild: frameB,
    });
    adj.get(idxB)!.push({
      neighborBodyIndex: idxA,
      jointId: joint.jointId,
      jointKind,
      continuousJointIndex,
      directionSign: -1,
      frameParent: frameB,
      frameChild: frameA,
    });
  }

  const identityFrame: RigidTransform = { p: [0, 0, 0], q: [0, 0, 0, 1] };
  const visited = new Set<number>([rootBodyIndex]);
  const queue: number[] = [rootBodyIndex];
  const nodes: ContinuousHingeTreeNode[] = [
    {
      bodyIndex: rootBodyIndex,
      parentBodyIndex: -1,
      jointKind: 'root',
      jointId: null,
      continuousJointIndex: -1,
      directionSign: 1,
      frameParent: identityFrame,
      frameChild: identityFrame,
    },
  ];

  while (queue.length > 0) {
    const parentIdx = queue.shift()!;
    const edges = adj.get(parentIdx);
    if (!edges) continue;
    for (const edge of edges) {
      if (visited.has(edge.neighborBodyIndex)) continue;
      visited.add(edge.neighborBodyIndex);
      queue.push(edge.neighborBodyIndex);
      nodes.push({
        bodyIndex: edge.neighborBodyIndex,
        parentBodyIndex: parentIdx,
        jointKind: edge.jointKind,
        jointId: edge.jointId,
        continuousJointIndex: edge.continuousJointIndex,
        directionSign: edge.directionSign,
        frameParent: edge.frameParent,
        frameChild: edge.frameChild,
      });
    }
  }

  return nodes;
}

// ============================================================================
// Internal Snapshot Slot Wrapper
// ============================================================================

interface HeldSnapshot {
  readonly workerEpoch: number;
  readonly runId: string;
  readonly poolGeneration: number;
  readonly bufferId: number;
  readonly tick: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly byteLength: number;
  readonly buffer: ArrayBuffer;
  readonly poses: Float32Array;
  readonly continuousJointAngles: Float64Array;
  recycled: boolean;
}

function readBodyTransform(poses: Float32Array, bodyIndex: number): RigidTransform {
  const base = bodyIndex * POSE_FLOATS_PER_BODY;
  return {
    p: [poses[base]!, poses[base + 1]!, poses[base + 2]!],
    q: normalizeQuatRaw(poses[base + 3]!, poses[base + 4]!, poses[base + 5]!, poses[base + 6]!),
  };
}

function writeBodyTransform(
  out: Float32Array,
  bodyIndex: number,
  transform: RigidTransform,
): void {
  const base = bodyIndex * POSE_FLOATS_PER_BODY;
  out[base] = transform.p[0];
  out[base + 1] = transform.p[1];
  out[base + 2] = transform.p[2];
  out[base + 3] = transform.q[0];
  out[base + 4] = transform.q[1];
  out[base + 5] = transform.q[2];
  out[base + 6] = transform.q[3];
}

// ============================================================================
// SnapshotInterpolator (Section 10.4 & CF13)
// ============================================================================

export class SnapshotInterpolator {
  private readonly onRecycle?: (ref: SnapshotBufferRef) => void;
  private readonly renderDelayTicks: number;
  private readonly maxGapTicks: number;

  private kinematicTree: readonly ContinuousHingeTreeNode[];
  private expectedRunId: string | null;
  private activeRunId: string | null = null;
  private activeBodyCount = 0;
  private activeContinuousJointCount = 0;

  private snapA: HeldSnapshot | null = null;
  private snapB: HeldSnapshot | null = null;
  private pacedRenderTick: number | null = null;
  private disposed = false;

  constructor(options: SnapshotInterpolatorOptions = {}) {
    this.onRecycle = options.onRecycle;
    this.renderDelayTicks = options.renderDelayTicks ?? RENDER_DELAY_TICKS;
    this.maxGapTicks = options.maxGapTicks ?? MAX_INTERPOLATION_GAP_TICKS;
    this.kinematicTree = options.kinematicTree ?? [];
    this.expectedRunId = options.expectedRunId ?? null;
  }

  public setKinematicTree(tree: readonly ContinuousHingeTreeNode[]): void {
    this.kinematicTree = tree;
  }

  /**
   * Locks the interpolator to a specific active runId (or null to accept run transitions).
   * Resets existing history and recycles any held buffers if the run changes.
   */
  public setExpectedRunId(runId: string | null): void {
    if (this.expectedRunId === runId) return;
    this.expectedRunId = runId;
    if (runId !== this.activeRunId) {
      this.resetHistory();
    }
  }

  public get latestTick(): number | null {
    return this.snapB ? this.snapB.tick : null;
  }

  public get oldestTick(): number | null {
    return this.snapA ? this.snapA.tick : this.snapB ? this.snapB.tick : null;
  }

  public get heldBufferCount(): number {
    return (this.snapA ? 1 : 0) + (this.snapB ? 1 : 0);
  }

  public get currentRunId(): string | null {
    return this.activeRunId;
  }

  public get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Pushes a newly received snapshot into the 2-slot interpolation window.
   * Any rejected, replaced, or superseded buffer is recycled immediately in a finally-safe manner.
   */
  public pushSnapshot(incoming: IncomingSnapshot): SnapshotPushResult {
    const rawRef: SnapshotBufferRef = {
      workerEpoch: incoming.workerEpoch,
      runId: incoming.runId,
      poolGeneration: incoming.poolGeneration,
      bufferId: incoming.bufferId,
      byteLength: incoming.buffer.byteLength,
      buffer: incoming.buffer,
    };

    if (this.disposed) {
      this.recycleRaw(rawRef);
      return { accepted: false, resetHistory: false, reason: 'REJECTED_DISPOSED' };
    }

    if (
      !Number.isInteger(incoming.tick) ||
      incoming.tick < 0 ||
      !Number.isInteger(incoming.bodyCount) ||
      incoming.bodyCount < 0 ||
      !Number.isInteger(incoming.continuousJointCount) ||
      incoming.continuousJointCount < 0
    ) {
      this.recycleRaw(rawRef);
      return { accepted: false, resetHistory: false, reason: 'REJECTED_INVALID_BUFFER' };
    }

    const expectedBytes = expectedSnapshotByteLength(
      incoming.bodyCount,
      incoming.continuousJointCount,
    );
    if (incoming.buffer.byteLength !== expectedBytes) {
      this.recycleRaw(rawRef);
      return { accepted: false, resetHistory: false, reason: 'REJECTED_INVALID_BUFFER' };
    }

    if (this.expectedRunId !== null && incoming.runId !== this.expectedRunId) {
      this.recycleRaw(rawRef);
      return { accepted: false, resetHistory: false, reason: 'REJECTED_STALE_RUN' };
    }

    // Same run: reject stale or duplicate (non-monotonic) ticks immediately.
    if (
      this.activeRunId === incoming.runId &&
      this.snapB !== null &&
      incoming.tick <= this.snapB.tick
    ) {
      this.recycleRaw(rawRef);
      return { accepted: false, resetHistory: false, reason: 'REJECTED_STALE_TICK' };
    }

    let nextEntry: HeldSnapshot;
    try {
      const angleByteOffset = align8Bytes(incoming.bodyCount * POSE_BYTES_PER_BODY);
      nextEntry = {
        workerEpoch: incoming.workerEpoch,
        runId: incoming.runId,
        poolGeneration: incoming.poolGeneration,
        bufferId: incoming.bufferId,
        tick: incoming.tick,
        bodyCount: incoming.bodyCount,
        continuousJointCount: incoming.continuousJointCount,
        byteLength: incoming.buffer.byteLength,
        buffer: incoming.buffer,
        poses: new Float32Array(incoming.buffer, 0, incoming.bodyCount * POSE_FLOATS_PER_BODY),
        continuousJointAngles: new Float64Array(
          incoming.buffer,
          angleByteOffset,
          incoming.continuousJointCount,
        ),
        recycled: false,
      };
    } catch (err) {
      this.recycleRaw(rawRef);
      throw err;
    }

    // Determine whether history must be reset and snapped to the new pose.
    const isFirst = this.snapB === null;
    const isRunChange = this.activeRunId !== null && this.activeRunId !== incoming.runId;
    const isLayoutChange =
      !isFirst &&
      (this.activeBodyCount !== incoming.bodyCount ||
        this.activeContinuousJointCount !== incoming.continuousJointCount);
    const isLargeGap =
      !isFirst &&
      !isRunChange &&
      !isLayoutChange &&
      incoming.tick - this.snapB!.tick > this.maxGapTicks;

    if (isFirst || isRunChange || isLayoutChange || isLargeGap) {
      const oldA = this.snapA;
      const oldB = this.snapB;
      this.snapA = null;
      this.snapB = nextEntry;
      this.activeRunId = incoming.runId;
      this.activeBodyCount = incoming.bodyCount;
      this.activeContinuousJointCount = incoming.continuousJointCount;
      this.pacedRenderTick = null;

      this.recyclePairSafe(oldA, oldB);

      const reason: SnapshotPushReason = isFirst
        ? 'RESET_FIRST'
        : isRunChange
          ? 'RESET_RUN_CHANGE'
          : isLayoutChange
            ? 'RESET_LAYOUT_CHANGE'
            : 'RESET_LARGE_GAP';
      return { accepted: true, resetHistory: true, reason };
    }

    // Normal monotonic advance: recycle old snapA, shift snapB -> snapA, store nextEntry -> snapB.
    const evictedA = this.snapA;
    this.snapA = this.snapB;
    this.snapB = nextEntry;

    this.recycleEntrySafe(evictedA);
    return { accepted: true, resetHistory: false, reason: 'ACCEPTED' };
  }

  /**
   * Computes the default delayed render tick (latestTick - RENDER_DELAY_TICKS),
   * never extrapolating beyond latestTick.
   */
  public getDefaultRenderTick(): number | null {
    if (this.snapB === null) return null;
    if (this.snapA === null) return this.snapB.tick;
    return this.snapB.tick - this.renderDelayTicks;
  }

  /**
   * Advances wall-clock paced renderTick by dtSeconds at simHz (default 120 Hz),
   * smoothly pulling toward (latestTick - renderDelayTicks) while never extrapolating
   * beyond snapB.tick.
   */
  public advanceRenderTick(dtSeconds: number, simHz = 120): number | null {
    if (this.snapB === null) return null;
    if (this.snapA === null) {
      this.pacedRenderTick = this.snapB.tick;
      return this.pacedRenderTick;
    }

    const target = this.snapB.tick - this.renderDelayTicks;
    if (this.pacedRenderTick === null || !Number.isFinite(dtSeconds) || dtSeconds < 0) {
      this.pacedRenderTick = Math.min(this.snapB.tick, Math.max(this.snapA.tick, target));
      return this.pacedRenderTick;
    }

    const advanced = this.pacedRenderTick + dtSeconds * simHz;
    // Gently pull toward delayed target, never exceeding snapB.tick (zero extrapolation).
    const blended = advanced + (target - advanced) * 0.15;
    this.pacedRenderTick = Math.min(this.snapB.tick, Math.max(this.snapA.tick, blended));
    return this.pacedRenderTick;
  }

  /**
   * Interpolates body poses and continuous hinge angles at `renderTick`.
   * Defaults to `snapB.tick - RENDER_DELAY_TICKS` when `renderTick` is omitted.
   * Never extrapolates beyond `snapB` (`alpha` is strictly clamped to `[0, 1]`).
   */
  public interpolate(
    renderTick?: number,
    outPoses?: Float32Array,
    outAngles?: Float64Array,
  ): InterpolatedFrame | null {
    if (this.snapB === null || this.activeRunId === null) {
      return null;
    }

    const bodyCount = this.snapB.bodyCount;
    const jointCount = this.snapB.continuousJointCount;
    const poses =
      outPoses && outPoses.length >= bodyCount * POSE_FLOATS_PER_BODY
        ? outPoses
        : new Float32Array(bodyCount * POSE_FLOATS_PER_BODY);
    const angles =
      outAngles && outAngles.length >= jointCount
        ? outAngles
        : new Float64Array(jointCount);

    // Single snapshot (after init, seek, run change, layout change, or large gap): snap to snapB.
    if (this.snapA === null) {
      poses.set(this.snapB.poses);
      angles.set(this.snapB.continuousJointAngles);
      return {
        runId: this.activeRunId,
        renderTick: this.snapB.tick,
        tickA: this.snapB.tick,
        tickB: this.snapB.tick,
        alpha: 1,
        snapped: true,
        bodyCount,
        continuousJointCount: jointCount,
        poses,
        continuousJointAngles: angles,
      };
    }

    const snapA = this.snapA;
    const snapB = this.snapB;
    const requestedTick =
      renderTick ?? this.pacedRenderTick ?? (snapB.tick - this.renderDelayTicks);
    const span = snapB.tick - snapA.tick;
    const alpha = span > 0 ? clamp01((requestedTick - snapA.tick) / span) : 1;
    const effectiveRenderTick = snapA.tick + alpha * span;

    // 1. Linearly interpolate Float64 continuous hinge cumulative angles.
    for (let j = 0; j < jointCount; j += 1) {
      const a0 = snapA.continuousJointAngles[j]!;
      const a1 = snapB.continuousJointAngles[j]!;
      angles[j] = a0 + alpha * (a1 - a0);
    }

    // 2. Interpolate all bodies with standard lerp + shortest-path slerp as baseline.
    const computedTransforms = new Array<RigidTransform>(bodyCount);
    for (let b = 0; b < bodyCount; b += 1) {
      const tA = readBodyTransform(snapA.poses, b);
      const tB = readBodyTransform(snapB.poses, b);
      const tInterp = lerpSlerpTransform(tA, tB, alpha);
      computedTransforms[b] = tInterp;
    }

    // 3. Apply Section 10.4 Kinematic Tree Reconstruction in topological order.
    if (this.kinematicTree.length > 0) {
      for (let i = 0; i < this.kinematicTree.length; i += 1) {
        const node = this.kinematicTree[i]!;
        if (
          node.bodyIndex < 0 ||
          node.bodyIndex >= bodyCount ||
          node.jointKind === 'root' ||
          node.parentBodyIndex < 0 ||
          node.parentBodyIndex >= bodyCount
        ) {
          continue;
        }

        const tParentA = readBodyTransform(snapA.poses, node.parentBodyIndex);
        const tParentB = readBodyTransform(snapB.poses, node.parentBodyIndex);
        const tChildA = readBodyTransform(snapA.poses, node.bodyIndex);
        const tChildB = readBodyTransform(snapB.poses, node.bodyIndex);
        const tParentRender = computedTransforms[node.parentBodyIndex]!;

        if (
          node.jointKind === 'continuous_hinge' &&
          node.continuousJointIndex >= 0 &&
          node.continuousJointIndex < jointCount
        ) {
          // Exact Section 10.4 Continuous-Hinge Tree Reconstruction:
          // theta = thetaA + alpha * (thetaB - thetaA)
          // D_A = RotX(thetaA)^-1 * A^-1 * T_parentA^-1 * T_childA * B
          // D_B = RotX(thetaB)^-1 * A^-1 * T_parentB^-1 * T_childB * B
          // T_child(render) = T_parent(render) * A * RotX(theta) * D(alpha) * B^-1
          const sign = node.directionSign;
          const thetaA = sign * snapA.continuousJointAngles[node.continuousJointIndex]!;
          const thetaB = sign * snapB.continuousJointAngles[node.continuousJointIndex]!;
          const thetaRender = thetaA + alpha * (thetaB - thetaA);

          const A = node.frameParent;
          const B = node.frameChild;
          const invA = invTransform(A);
          const invB = invTransform(B);

          const relA = mulTransform(invTransform(tParentA), tChildA);
          const relB = mulTransform(invTransform(tParentB), tChildB);

          const dA = mulTransform(
            mulTransform(rotXTransform(-thetaA), invA),
            mulTransform(relA, B),
          );
          const dB = mulTransform(
            mulTransform(rotXTransform(-thetaB), invA),
            mulTransform(relB, B),
          );

          const dAlpha = lerpSlerpTransform(dA, dB, alpha);
          const reconstructed = mulTransform(
            mulTransform(
              mulTransform(tParentRender, A),
              rotXTransform(thetaRender),
            ),
            mulTransform(dAlpha, invB),
          );
          computedTransforms[node.bodyIndex] = reconstructed;
        } else {
          // Limited hinges & sliders: interpolate parent-to-child relative transform
          // T_rel = T_parent^-1 * T_child and propagate parent's render transform.
          const relA = mulTransform(invTransform(tParentA), tChildA);
          const relB = mulTransform(invTransform(tParentB), tChildB);
          const relAlpha = lerpSlerpTransform(relA, relB, alpha);
          computedTransforms[node.bodyIndex] = mulTransform(tParentRender, relAlpha);
        }
      }
    }

    for (let b = 0; b < bodyCount; b += 1) {
      writeBodyTransform(poses, b, computedTransforms[b]!);
    }

    return {
      runId: this.activeRunId,
      renderTick: effectiveRenderTick,
      tickA: snapA.tick,
      tickB: snapB.tick,
      alpha,
      snapped: false,
      bodyCount,
      continuousJointCount: jointCount,
      poses,
      continuousJointAngles: angles,
    };
  }

  /**
   * Resets interpolation history on seek, recycling both held buffers safely.
   */
  public seek(): void {
    this.resetHistory();
  }

  /**
   * Resets interpolation history (used on seek, context loss recovery, or run switch),
   * recycling both held buffers safely in a finally-protected manner.
   */
  public resetHistory(): void {
    const oldA = this.snapA;
    const oldB = this.snapB;
    this.snapA = null;
    this.snapB = null;
    this.pacedRenderTick = null;
    this.recyclePairSafe(oldA, oldB);
  }

  /**
   * Permanently disposes the interpolator and recycles any held buffers.
   */
  public dispose(): void {
    this.disposed = true;
    this.activeRunId = null;
    this.expectedRunId = null;
    this.resetHistory();
  }

  private recycleRaw(ref: SnapshotBufferRef): void {
    if (!this.onRecycle) return;
    this.onRecycle(ref);
  }

  private recycleEntrySafe(entry: HeldSnapshot | null): void {
    if (entry === null || entry.recycled) return;
    try {
      // Mark recycled before invoking callback so re-entrant calls never double-recycle.
      entry.recycled = true;
    } finally {
      if (this.onRecycle) {
        this.onRecycle({
          workerEpoch: entry.workerEpoch,
          runId: entry.runId,
          poolGeneration: entry.poolGeneration,
          bufferId: entry.bufferId,
          byteLength: entry.byteLength,
          buffer: entry.buffer,
        });
      }
    }
  }

  private recyclePairSafe(first: HeldSnapshot | null, second: HeldSnapshot | null): void {
    try {
      this.recycleEntrySafe(first);
    } finally {
      this.recycleEntrySafe(second);
    }
  }
}
