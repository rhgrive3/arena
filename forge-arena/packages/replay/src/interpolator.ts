/**
 * 30Hz -> 60/120FPS Snapshot Interpolator (Design Spec v1.3 Section 10.4 & CF13).
 *
 * - Root/free bodies: position lerp + shortest-path quaternion slerp
 *   (dot < 0 sign flip; normalized lerp when dot > 0.9995).
 * - Continuous hinges (`jointKind` omitted or `'continuous'`): root-to-leaf traversal
 *   in `treeOrder`, linearly interpolating unwrapped float64 angle
 *   `theta = thetaA + alpha * (thetaB - thetaA)`, computing endpoint error transforms:
 *     D_A = RotX(thetaA)^-1 * A^-1 * T_parentA^-1 * T_childA * B
 *     D_B = RotX(thetaB)^-1 * A^-1 * T_parentB^-1 * T_childB * B
 *   lerping D.pos & slerping small D.rot, and reconstructing:
 *     T_child(render) = T_parent(render) * A * RotX(theta) * D(render) * B^-1
 * - Limited hinges & sliders (`jointKind: 'limitedHinge' | 'slider'`): root-to-leaf
 *   parent-relative transform interpolation propagating high-speed parent rotation to children:
 *     q_rel0 = conj(q_parent0) * q_child0, p_rel0 = rotate(conj(q_parent0), p_child0 - p_parent0)
 *     p_rel(alpha) = lerp(p_rel0, p_rel1, alpha), q_rel(alpha) = slerp(q_rel0, q_rel1, alpha)
 *     p_child(alpha) = p_parent(alpha) + rotate(q_parent(alpha), p_rel(alpha))
 *     q_child(alpha) = normalize(q_parent(alpha) * q_rel(alpha))
 * - Exact at alpha = 0 and alpha = 1; handles +-240/400/1200+ deg deltas, reversals,
 *   parent high-speed rotation, and multi-level kinematic trees.
 * - Never extrapolates beyond snapB.tick (`alpha = clamp((renderTick - tickA) / (tickB - tickA), 0, 1)`).
 * - Resets history on first frame, seek, runId change, bodyCount/continuousJointCount change,
 *   or snapshot gap > 12 ticks.
 */

import {
  quatConjugate,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  type Quat,
  type ReadonlyQuat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';
import {
  REPLAY_MAX_INTERPOLATION_GAP_TICKS,
  type ReplayJointMapEntry,
  type ReplaySnapshotFrame,
} from './types';

interface RigidTransform {
  readonly pos: Vec3;
  readonly rot: Quat;
}

const SLERP_NLERP_THRESHOLD = 0.9995;

function clamp01(v: number): number {
  if (!Number.isFinite(v) || v <= 0) {
    return 0;
  }
  if (v >= 1) {
    return 1;
  }
  return v;
}

function lerpVec3(a: ReadonlyVec3, b: ReadonlyVec3, alpha: number): Vec3 {
  return [
    a[0] + alpha * (b[0] - a[0]),
    a[1] + alpha * (b[1] - a[1]),
    a[2] + alpha * (b[2] - a[2]),
  ];
}

/**
 * Shortest-path quaternion spherical linear interpolation.
 * Flips sign when dot < 0; falls back to normalized lerp when dot > 0.9995.
 */
export function slerpShortestQuat(a: ReadonlyQuat, b: ReadonlyQuat, alpha: number): Quat {
  const qa = quatNormalize(a);
  if (!Number.isFinite(alpha) || alpha <= 0) {
    return qa;
  }
  const qb = quatNormalize(b);
  if (alpha >= 1) {
    return qb;
  }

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

  if (dot > SLERP_NLERP_THRESHOLD) {
    return quatNormalize([
      qa[0] + alpha * (bx - qa[0]),
      qa[1] + alpha * (by - qa[1]),
      qa[2] + alpha * (bz - qa[2]),
      qa[3] + alpha * (bw - qa[3]),
    ]);
  }

  const clampedDot = dot > 1 ? 1 : dot;
  const theta = Math.acos(clampedDot);
  const sinTheta = Math.sin(theta);
  const wA = Math.sin((1 - alpha) * theta) / sinTheta;
  const wB = Math.sin(alpha * theta) / sinTheta;

  return quatNormalize([
    wA * qa[0] + wB * bx,
    wA * qa[1] + wB * by,
    wA * qa[2] + wB * bz,
    wA * qa[3] + wB * bw,
  ]);
}

function rotXQuat(thetaRad: number): Quat {
  const half = thetaRad * 0.5;
  return [Math.sin(half), 0, 0, Math.cos(half)];
}

function transformMul(a: RigidTransform, b: RigidTransform): RigidTransform {
  const rotPos = quatRotateVec3(a.rot, b.pos);
  return {
    pos: [a.pos[0] + rotPos[0], a.pos[1] + rotPos[1], a.pos[2] + rotPos[2]],
    rot: quatNormalize(quatMultiply(a.rot, b.rot)),
  };
}

function transformInv(t: RigidTransform): RigidTransform {
  const invRot = quatConjugate(t.rot);
  const negPos: Vec3 = [-t.pos[0], -t.pos[1], -t.pos[2]];
  return {
    pos: quatRotateVec3(invRot, negPos),
    rot: invRot,
  };
}

function readBodyTransform(posesF32: Float32Array, bodyIndex: number): RigidTransform {
  const base = bodyIndex * 7;
  return {
    pos: [posesF32[base]!, posesF32[base + 1]!, posesF32[base + 2]!],
    rot: quatNormalize([
      posesF32[base + 3]!,
      posesF32[base + 4]!,
      posesF32[base + 5]!,
      posesF32[base + 6]!,
    ]),
  };
}

function writeBodyTransform(outPosesF32: Float32Array, bodyIndex: number, t: RigidTransform): void {
  const base = bodyIndex * 7;
  outPosesF32[base] = t.pos[0];
  outPosesF32[base + 1] = t.pos[1];
  outPosesF32[base + 2] = t.pos[2];
  outPosesF32[base + 3] = t.rot[0];
  outPosesF32[base + 4] = t.rot[1];
  outPosesF32[base + 5] = t.rot[2];
  outPosesF32[base + 6] = t.rot[3];
}

function sortJointMapByTreeOrder(
  jointMap: readonly ReplayJointMapEntry[],
): readonly ReplayJointMapEntry[] {
  return [...jointMap].sort((a, b) =>
    a.treeOrder !== b.treeOrder ? a.treeOrder - b.treeOrder : a.jointIndex - b.jointIndex,
  );
}

export interface InterpolatedPoseResult {
  readonly posesF32: Float32Array;
  readonly continuousAnglesF64: Float64Array;
  readonly tickA: number;
  readonly tickB: number;
  readonly renderTick: number;
  readonly alpha: number;
}

/**
 * Pure stateless interpolation between two snapshots `(snapA, snapB)` at `alpha in [0, 1]`.
 */
export function interpolateSnapshots(
  snapA: ReplaySnapshotFrame,
  snapB: ReplaySnapshotFrame,
  alphaInput: number,
  jointMap: readonly ReplayJointMapEntry[] = [],
  outPosesF32?: Float32Array,
): { posesF32: Float32Array; continuousAnglesF64: Float64Array; alpha: number } {
  if (snapA.posesF32.length !== snapB.posesF32.length) {
    throw new RangeError(
      `Snapshot posesF32 length mismatch: ${snapA.posesF32.length} vs ${snapB.posesF32.length}`,
    );
  }
  if (snapA.continuousAnglesF64.length !== snapB.continuousAnglesF64.length) {
    throw new RangeError(
      `Snapshot continuousAnglesF64 length mismatch: ${snapA.continuousAnglesF64.length} vs ${snapB.continuousAnglesF64.length}`,
    );
  }

  const alpha = clamp01(alphaInput);
  const bodyCount = snapA.posesF32.length / 7;
  const jointCount = snapA.continuousAnglesF64.length;
  const posesOut =
    outPosesF32 && outPosesF32.length === snapA.posesF32.length
      ? outPosesF32
      : new Float32Array(snapA.posesF32.length);
  const anglesOut = new Float64Array(jointCount);

  // 1. Interpolate unwrapped continuous hinge angles linearly in float64.
  for (let j = 0; j < jointCount; j++) {
    const thetaA = snapA.continuousAnglesF64[j]!;
    const thetaB = snapB.continuousAnglesF64[j]!;
    anglesOut[j] = thetaA + alpha * (thetaB - thetaA);
  }

  // 2. Interpolate all bodies with position lerp + shortest-path quaternion slerp.
  //    Keep float64 transforms for accurate parent->child kinematic tree reconstruction.
  const renderTransforms: RigidTransform[] = new Array(bodyCount);
  const transformsA: RigidTransform[] = new Array(bodyCount);
  const transformsB: RigidTransform[] = new Array(bodyCount);

  for (let b = 0; b < bodyCount; b++) {
    const tA = readBodyTransform(snapA.posesF32, b);
    const tB = readBodyTransform(snapB.posesF32, b);
    transformsA[b] = tA;
    transformsB[b] = tB;
    renderTransforms[b] = {
      pos: lerpVec3(tA.pos, tB.pos, alpha),
      rot: slerpShortestQuat(tA.rot, tB.rot, alpha),
    };
  }

  // 3. Reconstruct movable joint children in ascending treeOrder from root.
  if (jointMap.length > 0) {
    const sortedJoints = sortJointMapByTreeOrder(jointMap);
    for (let i = 0; i < sortedJoints.length; i++) {
      const joint = sortedJoints[i]!;
      const pIdx = joint.parentBodyIndex;
      const cIdx = joint.childBodyIndex;
      if (pIdx < 0 || pIdx >= bodyCount || cIdx < 0 || cIdx >= bodyCount) {
        continue;
      }

      const jointKind = joint.jointKind ?? 'continuous';

      if (jointKind === 'continuous') {
        const jIdx = joint.jointIndex;
        if (jIdx < 0 || jIdx >= jointCount) {
          continue;
        }

        const sign = joint.angleSign ?? 1;
        const thetaA = sign * snapA.continuousAnglesF64[jIdx]!;
        const thetaB = sign * snapB.continuousAnglesF64[jIdx]!;
        const thetaRender = thetaA + alpha * (thetaB - thetaA);

        const frameA: RigidTransform = {
          pos: [joint.anchorA[0], joint.anchorA[1], joint.anchorA[2]],
          rot: quatNormalize(joint.bindFrameA),
        };
        const frameB: RigidTransform = {
          pos: [joint.anchorB[0], joint.anchorB[1], joint.anchorB[2]],
          rot: quatNormalize(joint.bindFrameB),
        };
        const frameAInv = transformInv(frameA);
        const frameBInv = transformInv(frameB);

        const rotXA: RigidTransform = { pos: [0, 0, 0], rot: rotXQuat(thetaA) };
        const rotXB: RigidTransform = { pos: [0, 0, 0], rot: rotXQuat(thetaB) };
        const rotXRender: RigidTransform = { pos: [0, 0, 0], rot: rotXQuat(thetaRender) };

        // Endpoint error transforms:
        // D_A = RotX(thetaA)^-1 * A^-1 * T_parentA^-1 * T_childA * B
        // D_B = RotX(thetaB)^-1 * A^-1 * T_parentB^-1 * T_childB * B
        const tParentAInv = transformInv(transformsA[pIdx]!);
        const tParentBInv = transformInv(transformsB[pIdx]!);

        const relA = transformMul(tParentAInv, transformsA[cIdx]!);
        const relB = transformMul(tParentBInv, transformsB[cIdx]!);

        const dA = transformMul(
          transformInv(rotXA),
          transformMul(frameAInv, transformMul(relA, frameB)),
        );
        const dB = transformMul(
          transformInv(rotXB),
          transformMul(frameAInv, transformMul(relB, frameB)),
        );

        // Interpolate small endpoint error transform D(render).
        const dRender: RigidTransform = {
          pos: lerpVec3(dA.pos, dB.pos, alpha),
          rot: slerpShortestQuat(dA.rot, dB.rot, alpha),
        };

        // Reconstruct child transform from already-interpolated parent:
        // T_child(render) = T_parent(render) * A * RotX(thetaRender) * D(render) * B^-1
        const tParentRender = renderTransforms[pIdx]!;
        const tChildRender = transformMul(
          tParentRender,
          transformMul(
            frameA,
            transformMul(rotXRender, transformMul(dRender, frameBInv)),
          ),
        );

        renderTransforms[cIdx] = tChildRender;
      } else {
        // Limited hinge / slider (Spec 10.4): interpolate parent-relative transform
        // so high-speed parent rotation propagates cleanly to child bodies.
        const tParentA = transformsA[pIdx]!;
        const tChildA = transformsA[cIdx]!;
        const tParentB = transformsB[pIdx]!;
        const tChildB = transformsB[cIdx]!;

        const invParentRotA = quatConjugate(tParentA.rot);
        const invParentRotB = quatConjugate(tParentB.rot);

        const pRelA = quatRotateVec3(invParentRotA, [
          tChildA.pos[0] - tParentA.pos[0],
          tChildA.pos[1] - tParentA.pos[1],
          tChildA.pos[2] - tParentA.pos[2],
        ]);
        const qRelA = quatNormalize(quatMultiply(invParentRotA, tChildA.rot));

        const pRelB = quatRotateVec3(invParentRotB, [
          tChildB.pos[0] - tParentB.pos[0],
          tChildB.pos[1] - tParentB.pos[1],
          tChildB.pos[2] - tParentB.pos[2],
        ]);
        const qRelB = quatNormalize(quatMultiply(invParentRotB, tChildB.rot));

        const pRelAlpha = lerpVec3(pRelA, pRelB, alpha);
        const qRelAlpha = slerpShortestQuat(qRelA, qRelB, alpha);

        const tParentRender = renderTransforms[pIdx]!;
        const rotatedRelPos = quatRotateVec3(tParentRender.rot, pRelAlpha);
        renderTransforms[cIdx] = {
          pos: [
            tParentRender.pos[0] + rotatedRelPos[0],
            tParentRender.pos[1] + rotatedRelPos[1],
            tParentRender.pos[2] + rotatedRelPos[2],
          ],
          rot: quatNormalize(quatMultiply(tParentRender.rot, qRelAlpha)),
        };
      }
    }
  }

  // 4. Write final poses to Float32Array.
  for (let b = 0; b < bodyCount; b++) {
    writeBodyTransform(posesOut, b, renderTransforms[b]!);
  }

  return { posesF32: posesOut, continuousAnglesF64: anglesOut, alpha };
}

export interface PushSnapshotOptions {
  readonly runId?: string | null;
  readonly seek?: boolean;
}

export interface PushSnapshotOutcome {
  readonly resetOccurred: boolean;
  readonly droppedDuplicate: boolean;
}

/**
 * Stateful 30Hz -> 60/120FPS snapshot interpolator tracking a monotonic `(snapA, snapB)` pair.
 */
export class SnapshotInterpolator {
  private sortedJointMap: readonly ReplayJointMapEntry[];
  private maxGapTicks: number;
  private runId: string | null = null;
  private bodyCount = -1;
  private continuousJointCount = -1;
  private snapA: ReplaySnapshotFrame | null = null;
  private snapB: ReplaySnapshotFrame | null = null;

  constructor(
    jointMap: readonly ReplayJointMapEntry[] = [],
    options?: { readonly maxGapTicks?: number },
  ) {
    this.sortedJointMap = sortJointMapByTreeOrder(jointMap);
    this.maxGapTicks = options?.maxGapTicks ?? REPLAY_MAX_INTERPOLATION_GAP_TICKS;
  }

  /**
   * Update the movable joint map (sorted by ascending `treeOrder`).
   */
  setJointMap(jointMap: readonly ReplayJointMapEntry[]): void {
    this.sortedJointMap = sortJointMapByTreeOrder(jointMap);
  }

  /**
   * Reset interpolation history (e.g. on seek, run change, hidden/context loss recovery).
   */
  reset(runId?: string | null): void {
    this.snapA = null;
    this.snapB = null;
    this.bodyCount = -1;
    this.continuousJointCount = -1;
    if (runId !== undefined) {
      this.runId = runId;
    }
  }

  /**
   * Push a newly arrived 30Hz snapshot into the interpolator window.
   * Clones typed arrays so caller buffer recycling never mutates internal state.
   */
  pushSnapshot(
    frame: ReplaySnapshotFrame,
    options?: PushSnapshotOptions,
  ): PushSnapshotOutcome {
    const incomingBodyCount = frame.posesF32.length / 7;
    if (!Number.isInteger(incomingBodyCount) || incomingBodyCount < 0) {
      throw new RangeError(`Invalid posesF32 length: ${frame.posesF32.length}`);
    }
    const incomingJointCount = frame.continuousAnglesF64.length;

    const incomingRunId = options?.runId;
    const runChanged =
      incomingRunId !== undefined && this.snapB !== null && incomingRunId !== this.runId;
    const layoutChanged =
      this.snapB !== null &&
      (incomingBodyCount !== this.bodyCount ||
        incomingJointCount !== this.continuousJointCount);
    const explicitSeek = options?.seek === true;

    const cloneFrame = (): ReplaySnapshotFrame => ({
      tick: frame.tick,
      posesF32: new Float32Array(frame.posesF32),
      continuousAnglesF64: new Float64Array(frame.continuousAnglesF64),
    });

    if (this.snapB === null || runChanged || layoutChanged || explicitSeek) {
      this.snapA = null;
      this.snapB = cloneFrame();
      this.bodyCount = incomingBodyCount;
      this.continuousJointCount = incomingJointCount;
      if (incomingRunId !== undefined) {
        this.runId = incomingRunId;
      }
      return { resetOccurred: true, droppedDuplicate: false };
    }

    // Non-monotonic tick (backward seek without explicit flag): reset history.
    if (frame.tick < this.snapB.tick) {
      this.snapA = null;
      this.snapB = cloneFrame();
      return { resetOccurred: true, droppedDuplicate: false };
    }

    // Duplicate tick: ignore without disturbing history.
    if (frame.tick === this.snapB.tick) {
      return { resetOccurred: false, droppedDuplicate: true };
    }

    // Gap > maxGapTicks (default 12): reset history and resume from latest pose.
    if (frame.tick - this.snapB.tick > this.maxGapTicks) {
      this.snapA = null;
      this.snapB = cloneFrame();
      return { resetOccurred: true, droppedDuplicate: false };
    }

    // Normal monotonic advance.
    this.snapA = this.snapB;
    this.snapB = cloneFrame();
    return { resetOccurred: false, droppedDuplicate: false };
  }

  /**
   * Interpolate poses at `renderTick`. Never extrapolates past `snapB.tick`.
   * Returns `null` if no snapshots have been pushed yet.
   */
  interpolate(renderTick: number, outPosesF32?: Float32Array): InterpolatedPoseResult | null {
    if (this.snapB === null) {
      return null;
    }

    // Only one snapshot available (first frame, after seek/reset/gap): return snapB verbatim.
    if (this.snapA === null) {
      const poses =
        outPosesF32 && outPosesF32.length === this.snapB.posesF32.length
          ? outPosesF32
          : new Float32Array(this.snapB.posesF32.length);
      poses.set(this.snapB.posesF32);
      return {
        posesF32: poses,
        continuousAnglesF64: new Float64Array(this.snapB.continuousAnglesF64),
        tickA: this.snapB.tick,
        tickB: this.snapB.tick,
        renderTick: this.snapB.tick,
        alpha: 1,
      };
    }

    const tickA = this.snapA.tick;
    const tickB = this.snapB.tick;
    const dt = tickB - tickA;
    const rawAlpha = dt > 0 ? (renderTick - tickA) / dt : 1;
    const alpha = clamp01(rawAlpha);
    const clampedRenderTick = tickA + alpha * dt;

    const result = interpolateSnapshots(
      this.snapA,
      this.snapB,
      alpha,
      this.sortedJointMap,
      outPosesF32,
    );

    return {
      posesF32: result.posesF32,
      continuousAnglesF64: result.continuousAnglesF64,
      tickA,
      tickB,
      renderTick: clampedRenderTick,
      alpha: result.alpha,
    };
  }

  /**
   * Inspect the current `(snapA, snapB)` interpolation window.
   */
  getWindow(): {
    readonly snapA: ReplaySnapshotFrame | null;
    readonly snapB: ReplaySnapshotFrame | null;
    readonly runId: string | null;
  } {
    return {
      snapA: this.snapA,
      snapB: this.snapB,
      runId: this.runId,
    };
  }
}
