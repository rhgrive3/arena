import { describe, expect, it } from 'vitest';
import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type PhysicsWorldConfig,
  type Quat,
  type SymMat3,
  type TriMeshFlagMode,
} from '@forge-arena/physics-rapier';
import {
  MainSnapshotReceiver,
  PROTOCOL_VERSION,
  WorkerSnapshotPool,
  align8,
  createSnapshotViews,
  snapshotByteLength,
  type RecycleBufferMessage,
  type SnapshotMessage,
} from '@forge-arena/web-worker';

const SUBSTEP_DT = 1 / 240;

function makeAdapter(overrides?: Partial<PhysicsWorldConfig>): RapierPhysicsAdapter {
  return new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    ...overrides,
  });
}

function normalizeQuat(q: Quat): Quat {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

function symMat3To3x3(m: SymMat3): readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
] {
  // SymMat3 = [Ixx, Iyy, Izz, Ixy, Ixz, Iyz]
  const [ixx, iyy, izz, ixy, ixz, iyz] = m;
  return [
    [ixx, ixy, ixz],
    [ixy, iyy, iyz],
    [ixz, iyz, izz],
  ];
}

function mat3MulIdentityMaxError(a: SymMat3, b: SymMat3): number {
  const A = symMat3To3x3(a);
  const B = symMat3To3x3(b);
  let maxErr = 0;
  for (let i = 0; i < 3; i += 1) {
    const rowA = A[i]!;
    for (let j = 0; j < 3; j += 1) {
      const sum =
        rowA[0] * B[0]![j]! +
        rowA[1] * B[1]![j]! +
        rowA[2] * B[2]![j]!;
      const target = i === j ? 1 : 0;
      maxErr = Math.max(maxErr, Math.abs(sum - target));
    }
  }
  return maxErr;
}

/**
 * Builds a flat rectangular TriMesh strip on y = 0 spanning x in [-halfWidth, +halfWidth],
 * z in [zStart, zEnd] (where zStart > zEnd, i.e., moving along -Z).
 * When invertWinding is false, triangle normals point +Y (CCW viewed from +Y).
 * When invertWinding is true, triangle normals point -Y (CW viewed from +Y).
 */
function buildFlatStripTriMesh(
  zStart: number,
  zEnd: number,
  segments: number,
  halfWidth: number,
  invertWinding: boolean,
): { vertices: Float32Array; indices: Uint32Array } {
  const rows = segments + 1;
  const vertices = new Float32Array(rows * 2 * 3);
  for (let i = 0; i < rows; i += 1) {
    const t = i / segments;
    const z = zStart + (zEnd - zStart) * t;
    const base = i * 6;
    // Left vertex (-X)
    vertices[base + 0] = -halfWidth;
    vertices[base + 1] = 0;
    vertices[base + 2] = z;
    // Right vertex (+X)
    vertices[base + 3] = halfWidth;
    vertices[base + 4] = 0;
    vertices[base + 5] = z;
  }

  const indices = new Uint32Array(segments * 2 * 3);
  for (let i = 0; i < segments; i += 1) {
    const bl = i * 2; // left at zStart side (+z)
    const br = i * 2 + 1; // right at zStart side (+z)
    const tl = (i + 1) * 2; // left at zEnd side (-z)
    const tr = (i + 1) * 2 + 1; // right at zEnd side (-z)
    const idx = i * 6;
    if (!invertWinding) {
      // Cross((br - bl), (tr - bl)) = (+X) x (+X - Z) = +Y (upward normal)
      indices[idx + 0] = bl;
      indices[idx + 1] = br;
      indices[idx + 2] = tr;
      // Cross((tr - bl), (tl - bl)) = (+X - Z) x (-Z) = +Y (upward normal)
      indices[idx + 3] = bl;
      indices[idx + 4] = tr;
      indices[idx + 5] = tl;
    } else {
      // Inverted winding: downward normal (-Y)
      indices[idx + 0] = bl;
      indices[idx + 1] = tr;
      indices[idx + 2] = br;
      indices[idx + 3] = bl;
      indices[idx + 4] = tl;
      indices[idx + 5] = tr;
    }
  }
  return { vertices, indices };
}

describe('Adversarial Counter-Evidence Probes (Wave 2)', () => {
  it('1. SdpMatrix3 aliasing attack: consecutive getBodyState() calls must not corrupt prior worldInertia / worldInvInertia', () => {
    const adapter = makeAdapter({ gravity: [0, 0, 0] });
    try {
      const rot1 = normalizeQuat([0.15, 0.3, 0.2, 0.92]);
      adapter.createBody({
        id: 'body_heavy_rotated',
        kind: 'dynamic',
        pose: { p: [0, 1, 0], q: rot1 },
        massProperties: {
          massKg: 8.5,
          localCom: [0.05, -0.02, 0.03],
          principalInertia: [0.91, 2.34, 1.47],
          principalFrame: normalizeQuat([0.1, -0.2, 0.05, 0.97]),
        },
      });
      adapter.createCollider({
        id: 'col_heavy',
        bodyId: 'body_heavy_rotated',
        shape: { kind: 'box', halfExtents: [0.2, 0.2, 0.2] },
        materialFrictionMu: 0.5,
      });

      adapter.createBody({
        id: 'body_light_axis',
        kind: 'dynamic',
        pose: { p: [3, 1, 0], q: [0, 0, 0, 1] },
        massProperties: {
          massKg: 1.2,
          localCom: [0, 0, 0],
          principalInertia: [0.04, 0.09, 0.06],
          principalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'col_light',
        bodyId: 'body_light_axis',
        shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
        materialFrictionMu: 0.5,
      });

      const s1 = adapter.getBodyState('body_heavy_rotated');
      const s1InertiaSnapshot: readonly number[] = [...s1.worldInertia];
      const s1InvInertiaSnapshot: readonly number[] = [...s1.worldInvInertia];

      // Trigger subsequent Rapier getters that reuse the global f32 scratchBuffer
      const s2 = adapter.getBodyState('body_light_axis');
      const allStates = adapter.getAllBodyStatesInCanonicalOrder();
      expect(allStates).toHaveLength(2);

      // s1's arrays MUST remain bit-for-bit identical to before s2 was read
      expect([...s1.worldInertia]).toEqual(s1InertiaSnapshot);
      expect([...s1.worldInvInertia]).toEqual(s1InvInertiaSnapshot);

      // s1 and s2 must have strictly distinct tensors (not aliased to the same buffer)
      expect(Math.abs(s1.worldInertia[0] - s2.worldInertia[0])).toBeGreaterThan(0.5);
      expect(Math.abs(s1.worldInvInertia[0] - s2.worldInvInertia[0])).toBeGreaterThan(5.0);

      // Both bodies must satisfy I * I^-1 == I_3 within f32 precision
      expect(mat3MulIdentityMaxError(s1.worldInertia, s1.worldInvInertia)).toBeLessThan(1e-4);
      expect(mat3MulIdentityMaxError(s2.worldInertia, s2.worldInvInertia)).toBeLessThan(1e-4);
    } finally {
      adapter.dispose();
    }
  });

  it('2. addTorque/addForce persistence attack: resetAllUserForcesAndTorques() must eliminate all residual forces/torques', () => {
    const runCoastExperiment = (resetBeforeCoast: boolean) => {
      const adapter = makeAdapter({ gravity: [0, 0, 0] });
      try {
        for (const [id, x] of [
          ['body_a', 0],
          ['body_b', 2],
        ] as const) {
          adapter.createBody({
            id,
            kind: 'dynamic',
            pose: { p: [x, 0, 0], q: [0, 0, 0, 1] },
            massProperties: {
              massKg: 2.0,
              localCom: [0, 0, 0],
              principalInertia: [0.5, 0.5, 0.5],
              principalFrame: [0, 0, 0, 1],
            },
            linearDamping: 0,
            angularDamping: 0,
            canSleep: false,
          });
          adapter.createCollider({
            id: `${id}_col`,
            bodyId: id,
            shape: { kind: 'sphere', radius: 0.1 },
            materialFrictionMu: 0.5,
          });
        }

        // Substep 1: apply equal/opposite torque (10 N·m about +Y) and force (12 N along +X)
        adapter.resetAllUserForcesAndTorques();
        adapter.applyEqualOppositeTorquePair('body_a', 'body_b', [0, 10, 0]);
        adapter.applyEqualOppositeForceAtPoints('body_a', [0, 0, 0], 'body_b', [2, 0, 0], [12, 0, 0]);
        adapter.step(SUBSTEP_DT);

        const aAfter1 = adapter.getBodyState('body_a');
        const bAfter1 = adapter.getBodyState('body_b');

        const expectedOmegaY = (10 / 0.5) * SUBSTEP_DT;
        const expectedVx = (12 / 2.0) * SUBSTEP_DT;

        expect(Math.abs(bAfter1.angvel[1] - expectedOmegaY)).toBeLessThan(1e-4);
        expect(Math.abs(aAfter1.angvel[1] + expectedOmegaY)).toBeLessThan(1e-4);
        expect(Math.abs(bAfter1.linvel[0] - expectedVx)).toBeLessThan(1e-4);
        expect(Math.abs(aAfter1.linvel[0] + expectedVx)).toBeLessThan(1e-4);

        // Substeps 2..21: either reset once or leave Rapier userForce/userTorque persistent (control)
        if (resetBeforeCoast) {
          adapter.resetAllUserForcesAndTorques();
        }
        for (let i = 0; i < 20; i += 1) {
          adapter.step(SUBSTEP_DT);
        }

        const aAfterCoast = adapter.getBodyState('body_a');
        const bAfterCoast = adapter.getBodyState('body_b');

        return {
          deltaOmegaB: Math.abs(bAfterCoast.angvel[1] - bAfter1.angvel[1]),
          deltaOmegaA: Math.abs(aAfterCoast.angvel[1] - aAfter1.angvel[1]),
          deltaVxB: Math.abs(bAfterCoast.linvel[0] - bAfter1.linvel[0]),
          deltaVxA: Math.abs(aAfterCoast.linvel[0] - aAfter1.linvel[0]),
        };
      } finally {
        adapter.dispose();
      }
    };

    // Negative control: without reset, Rapier persists user forces/torques across all 20 substeps
    // (+1.6667 rad/s angular drift and +0.50 m/s linear drift)
    const persistent = runCoastExperiment(false);
    expect(persistent.deltaOmegaB).toBeGreaterThan(1.5);
    expect(persistent.deltaOmegaA).toBeGreaterThan(1.5);
    expect(persistent.deltaVxB).toBeGreaterThan(0.45);
    expect(persistent.deltaVxA).toBeGreaterThan(0.45);

    // Cleared run: residual drift must stay within f32 per-step rounding (< 1e-5 rad/s, < 1e-6 m/s)
    // and strictly below 1/100,000 of the persistent-torque control.
    const cleared = runCoastExperiment(true);
    expect(cleared.deltaOmegaB).toBeLessThan(1e-5);
    expect(cleared.deltaOmegaA).toBeLessThan(1e-5);
    expect(cleared.deltaVxB).toBeLessThan(1e-6);
    expect(cleared.deltaVxA).toBeLessThan(1e-6);

    expect(cleared.deltaOmegaB).toBeLessThan(persistent.deltaOmegaB * 1e-5);
    expect(cleared.deltaOmegaA).toBeLessThan(persistent.deltaOmegaA * 1e-5);
    expect(cleared.deltaVxB).toBeLessThan(persistent.deltaVxB * 1e-5);
    expect(cleared.deltaVxA).toBeLessThan(persistent.deltaVxA * 1e-5);
  });

  it('3. cylinderX double-rotation attack: +X wheel keeps upright contact radius, X principal inertia, and rolls -Z under -X torque', () => {
    const adapter = makeAdapter();
    try {
      // Flat asphalt floor with top surface at y = 0
      adapter.createBody({
        id: 'floor',
        kind: 'fixed',
        pose: { p: [0, -0.1, 0], q: [0, 0, 0, 1] },
      });
      adapter.createCollider({
        id: 'floor_col',
        bodyId: 'floor',
        shape: { kind: 'box', halfExtents: [10, 0.1, 10] },
        materialFrictionMu: 0.85,
      });

      // W210 wheel dimensions: radius 0.21m, width 0.11m (halfLength 0.055m), mass 1.80kg
      const r = 0.21;
      const halfL = 0.055;
      const L = halfL * 2;
      const mass = 1.8;
      const ix = 0.5 * mass * r * r; // 0.03969
      const iyz = (mass / 12) * (3 * r * r + L * L); // 0.02166

      adapter.createBody({
        id: 'wheel_x',
        kind: 'dynamic',
        pose: { p: [0, r + 0.002, 0], q: [0, 0, 0, 1] },
        massProperties: {
          massKg: mass,
          localCom: [0, 0, 0],
          principalInertia: [ix, iyz, iyz],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
      });
      adapter.createCollider({
        id: 'wheel_x_col',
        bodyId: 'wheel_x',
        shape: { kind: 'cylinderX', halfLength: halfL, radius: r },
        materialFrictionMu: 0.95,
      });

      // Verify principal inertia was NOT double-rotated onto Y
      const initState = adapter.getBodyState('wheel_x');
      expect(Math.abs(initState.worldInertia[0] - ix)).toBeLessThan(1e-4);
      expect(Math.abs(initState.worldInertia[1] - iyz)).toBeLessThan(1e-4);
      expect(Math.abs(initState.worldInertia[2] - iyz)).toBeLessThan(1e-4);
      expect(initState.worldInertia[0]).toBeGreaterThan(initState.worldInertia[1] * 1.5);

      // Settle onto floor: if cylinder stayed along Rapier's default Y axis, center y would drop to ~0.055m
      for (let i = 0; i < 60; i += 1) {
        adapter.step(SUBSTEP_DT);
      }
      const settled = adapter.getBodyState('wheel_x');
      expect(settled.pose.p[1]).toBeGreaterThan(0.18);
      expect(Math.abs(settled.pose.p[1] - r)).toBeLessThan(0.004);

      // Apply pure -X drive torque (reaction on fixed floor) -> wheel must roll forward along -Z
      for (let i = 0; i < 60; i += 1) {
        adapter.resetAllUserForcesAndTorques();
        adapter.applyEqualOppositeTorquePair('floor', 'wheel_x', [-2.5, 0, 0]);
        adapter.step(SUBSTEP_DT);
      }
      const rolled = adapter.getBodyState('wheel_x');
      expect(rolled.angvel[0]).toBeLessThan(-1.0);
      expect(rolled.linvel[2]).toBeLessThan(-0.2);
      expect(rolled.pose.p[2]).toBeLessThan(-0.02);
      expect(Math.abs(rolled.pose.p[0])).toBeLessThan(0.015);
      expect(Math.abs(rolled.pose.p[1] - r)).toBeLessThan(0.01);
    } finally {
      adapter.dispose();
    }
  });

  it('4. setDensity(0) double-counting attack: explicit 1.0kg mass with huge 64m^3 box collider must read back strictly 1.0kg before and after step', () => {
    const adapter = makeAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({
        id: 'huge_box',
        kind: 'dynamic',
        pose: { p: [0, 5, 0], q: [0, 0, 0, 1] },
        massProperties: {
          massKg: 1.0,
          localCom: [0.1, -0.05, 0.02],
          principalInertia: [0.2, 0.3, 0.4],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
      });

      // Omit density deliberately: Rapier's default density=1.0 on a 4x4x4m (64m^3) box would add +64kg!
      adapter.createCollider({
        id: 'huge_box_col',
        bodyId: 'huge_box',
        shape: { kind: 'box', halfExtents: [2.0, 2.0, 2.0] },
        materialFrictionMu: 0.5,
      });

      // Must be exact immediately (proving recomputeMassPropertiesFromColliders + density=0)
      const beforeStep = adapter.getBodyState('huge_box');
      expect(Math.abs(beforeStep.massKg - 1.0)).toBeLessThan(1e-5);
      expect(Math.abs(beforeStep.localCom[0] - 0.1)).toBeLessThan(1e-5);
      expect(Math.abs(beforeStep.localCom[1] + 0.05)).toBeLessThan(1e-5);
      expect(Math.abs(beforeStep.localCom[2] - 0.02)).toBeLessThan(1e-5);
      expect(Math.abs(beforeStep.principalInertia[0] - 0.2)).toBeLessThan(1e-5);
      expect(Math.abs(beforeStep.principalInertia[1] - 0.3)).toBeLessThan(1e-5);
      expect(Math.abs(beforeStep.principalInertia[2] - 0.4)).toBeLessThan(1e-5);

      adapter.step(SUBSTEP_DT);
      const afterStep = adapter.getBodyState('huge_box');
      expect(Math.abs(afterStep.massKg - 1.0)).toBeLessThan(1e-5);
      expect(Math.abs(afterStep.principalInertia[0] - 0.2)).toBeLessThan(1e-5);
      expect(Math.abs(afterStep.principalInertia[1] - 0.3)).toBeLessThan(1e-5);
      expect(Math.abs(afterStep.principalInertia[2] - 0.4)).toBeLessThan(1e-5);
    } finally {
      adapter.dispose();
    }
  });

  it('5. restoreCheckpoint leak, stale-handle & EventQueue non-leakage attack across 50 consecutive cycles', () => {
    const adapter = makeAdapter();
    try {
      adapter.createBody({
        id: 'floor',
        kind: 'fixed',
        pose: { p: [0, -0.1, 0], q: [0, 0, 0, 1] },
      });
      adapter.createCollider({
        id: 'floor_col',
        bodyId: 'floor',
        shape: { kind: 'box', halfExtents: [5, 0.1, 5] },
        materialFrictionMu: 0.85,
        enableCollisionEvents: true,
      });

      adapter.createBody({
        id: 'falling_box',
        kind: 'dynamic',
        pose: { p: [0, 0.14, 0], q: [0, 0, 0, 1] },
        massProperties: {
          massKg: 1.5,
          localCom: [0, 0, 0],
          principalInertia: [0.02, 0.02, 0.02],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
      });
      adapter.createCollider({
        id: 'falling_box_col',
        bodyId: 'falling_box',
        shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
        materialFrictionMu: 0.75,
        enableCollisionEvents: true,
      });

      // Advance 5 substeps while still in mid-air (y ~ 0.138, bottom ~ 0.038 > 0)
      for (let i = 0; i < 5; i += 1) {
        adapter.step(SUBSTEP_DT);
      }
      expect(adapter.drainContactEvents()).toHaveLength(0);

      const ckpt = adapter.createCheckpoint();
      const ckptState = adapter.getBodyState('falling_box');
      const memStart = adapter.getMemoryMetrics();
      expect(memStart.liveCheckpoints).toBeGreaterThanOrEqual(1);

      let baselineDigest: string | null = null;
      let baselineStartedContacts = 0;

      for (let cycle = 0; cycle < 50; cycle += 1) {
        adapter.restoreCheckpoint(ckpt);

        // EventQueue MUST be clean right after restore (zero leaked events from previous cycle)
        expect(adapter.drainContactEvents()).toHaveLength(0);

        // Handles must remain valid and body state must match checkpoint bit-for-bit
        const restored = adapter.getBodyState('falling_box');
        expect(restored.pose.p).toEqual(ckptState.pose.p);
        expect(restored.linvel).toEqual(ckptState.linvel);

        const handles = adapter.getHandleMapping();
        expect(handles.bodies).toHaveLength(2);
        expect(handles.colliders).toHaveLength(2);

        // Step 45 substeps so the box impacts the floor and emits collision events
        let startedCount = 0;
        for (let s = 0; s < 45; s += 1) {
          adapter.step(SUBSTEP_DT);
          const events = adapter.drainContactEvents();
          for (const ev of events) {
            if (ev.started) startedCount += 1;
          }
        }
        expect(startedCount).toBeGreaterThan(0);

        const digest = adapter.computeStateDigestHex(1, 50);
        if (baselineDigest === null) {
          baselineDigest = digest;
          baselineStartedContacts = startedCount;
        } else {
          expect(digest).toBe(baselineDigest);
          expect(startedCount).toBe(baselineStartedContacts);
        }
      }

      const memEnd = adapter.getMemoryMetrics();
      expect(memEnd.activeBodies).toBe(memStart.activeBodies);
      expect(memEnd.activeColliders).toBe(memStart.activeColliders);
      if (memStart.wasmLinearMemoryBytes !== null && memEnd.wasmLinearMemoryBytes !== null) {
        const growthBytes = memEnd.wasmLinearMemoryBytes - memStart.wasmLinearMemoryBytes;
        expect(growthBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
      }

      adapter.disposeCheckpoint(ckpt);
      expect(adapter.getMemoryMetrics().liveCheckpoints).toBe(0);
    } finally {
      adapter.dispose();
    }
  });

  it('6. Transferable buffer odd bodyCount alignment & stale poolGeneration/workerEpoch rejection attack', () => {
    const oddBodyCounts = [1, 3, 5, 47] as const;
    const jointCounts = [1, 47] as const;

    for (const bodyCount of oddBodyCounts) {
      for (const continuousJointCount of jointCounts) {
        const rawPosesBytes = bodyCount * 28;
        expect(rawPosesBytes % 8).toBe(4); // Confirm odd bodyCount triggers non-8-byte pose end
        const aligned = align8(rawPosesBytes);
        expect(aligned).toBe(rawPosesBytes + 4);
        expect(aligned % 8).toBe(0);

        const totalBytes = snapshotByteLength(bodyCount, continuousJointCount);
        expect(totalBytes).toBe(aligned + continuousJointCount * 8);

        // Direct view construction must NOT throw RangeError on Float64Array offset
        const buf = new ArrayBuffer(totalBytes);
        const dirtyBytes = new Uint8Array(buf);
        dirtyBytes.fill(0xaa);

        const views = createSnapshotViews(buf, bodyCount, continuousJointCount);
        expect(views.anglesByteOffset).toBe(aligned);
        expect(views.anglesByteOffset % 8).toBe(0);
        expect(views.poses.length).toBe(bodyCount * 7);
        expect(views.continuousJointAngles.length).toBe(continuousJointCount);
        expect(views.padding.byteLength).toBe(4);

        // Write sentinel values across poses & Float64 angles without aliasing
        views.poses.fill(1.25);
        views.padding.fill(0);
        for (let j = 0; j < continuousJointCount; j += 1) {
          views.continuousJointAngles[j] = 100.5 + j * Math.PI;
        }
        expect([...views.padding]).toEqual([0, 0, 0, 0]);
        expect(views.continuousJointAngles[0]).toBeCloseTo(100.5, 12);
        expect(views.continuousJointAngles[continuousJointCount - 1]).toBeCloseTo(
          100.5 + (continuousJointCount - 1) * Math.PI,
          12,
        );
      }
    }

    // WorkerSnapshotPool + MainSnapshotReceiver ownership, zero-padding, stale generation & epoch rejection
    const pool = new WorkerSnapshotPool(1);
    const gen1 = pool.reconfigure('run-1', 47, 47);
    const slot = pool.acquireForFill();
    expect(slot).not.toBeNull();
    if (!slot) throw new Error('Expected free slot');

    // Padding bytes must be zeroed by acquireForFill
    expect([...slot.views.padding]).toEqual([0, 0, 0, 0]);
    expect(slot.views.anglesByteOffset % 8).toBe(0);

    // Simulate transfer via structuredClone(..., { transfer }) to verify real ArrayBuffer detach
    let transferredToMain: ArrayBuffer | null = null;
    pool.commitTransfer(slot.bufferId, (buffer) => {
      transferredToMain = structuredClone(buffer, { transfer: [buffer] });
    });
    expect(slot.buffer.byteLength).toBe(0); // Detached on worker side
    expect(transferredToMain).not.toBeNull();

    // Reconfigure bumps generation to gen2; returning a gen1 buffer MUST be rejected as STALE_GENERATION
    const gen2 = pool.reconfigure('run-2', 3, 1);
    expect(gen2).toBeGreaterThan(gen1);

    const staleGenResult = pool.recycle({
      workerEpoch: 1,
      runId: 'run-1',
      poolGeneration: gen1,
      bufferId: slot.bufferId,
      buffer: transferredToMain!,
    });
    expect(staleGenResult).toEqual({ accepted: false, reason: 'STALE_GENERATION' });

    // Wrong workerEpoch MUST be rejected as STALE_EPOCH
    const staleEpochResult = pool.recycle({
      workerEpoch: 999,
      runId: 'run-2',
      poolGeneration: gen2,
      bufferId: 0,
      buffer: new ArrayBuffer(pool.byteLength),
    });
    expect(staleEpochResult).toEqual({ accepted: false, reason: 'STALE_EPOCH' });

    // MainSnapshotReceiver must drop stale workerEpoch for GC (no recycle to new worker) and recycle stale runId immediately
    const recycled: RecycleBufferMessage[] = [];
    const receiver = new MainSnapshotReceiver(2, (msg) => {
      recycled.push(msg);
    });
    receiver.setRun(2, 'run-active');

    const badEpochSnap: SnapshotMessage = {
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 1,
      runId: 'run-active',
      type: 'snapshot',
      poolGeneration: 1,
      bufferId: 0,
      tick: 1,
      bodyCount: 3,
      continuousJointCount: 1,
      buffer: new ArrayBuffer(snapshotByteLength(3, 1)),
    };
    expect(receiver.onSnapshot(badEpochSnap)).toEqual({ accepted: false, reason: 'STALE_EPOCH' });

    const badRunSnap: SnapshotMessage = {
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch: 2,
      runId: 'run-old',
      type: 'snapshot',
      poolGeneration: 1,
      bufferId: 1,
      tick: 2,
      bodyCount: 3,
      continuousJointCount: 1,
      buffer: new ArrayBuffer(snapshotByteLength(3, 1)),
    };
    expect(receiver.onSnapshot(badRunSnap)).toEqual({ accepted: false, reason: 'STALE_RUN' });
    expect(receiver.heldCount).toBe(0);
    expect(recycled).toHaveLength(1);
    expect(recycled[0]?.runId).toBe('run-old');
  });

  it('7. TriMeshFlags backface winding & material-boundary split-collider ghost collision attack', () => {
    // 7a. Backface winding attack: upward (+Y) vs inverted (-Y) winding under FIX_INTERNAL_EDGES vs TWO_SIDED
    const runDropOnTriMesh = (invertWinding: boolean, flags: TriMeshFlagMode): number => {
      const adapter = makeAdapter();
      try {
        const mesh = buildFlatStripTriMesh(2, -2, 8, 2, invertWinding);
        adapter.createBody({
          id: 'terrain',
          kind: 'fixed',
          pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
        });
        adapter.createCollider({
          id: 'terrain_col',
          bodyId: 'terrain',
          shape: {
            kind: 'trimesh',
            vertices: mesh.vertices,
            indices: mesh.indices,
            flags,
          },
          materialFrictionMu: 0.85,
        });

        adapter.createBody({
          id: 'ball',
          kind: 'dynamic',
          pose: { p: [0, 0.25, 0], q: [0, 0, 0, 1] },
          massProperties: {
            massKg: 1.0,
            localCom: [0, 0, 0],
            principalInertia: [0.01, 0.01, 0.01],
            principalFrame: [0, 0, 0, 1],
          },
          canSleep: false,
        });
        adapter.createCollider({
          id: 'ball_col',
          bodyId: 'ball',
          shape: { kind: 'sphere', radius: 0.1 },
          materialFrictionMu: 0.95,
        });

        for (let i = 0; i < 120; i += 1) {
          adapter.step(SUBSTEP_DT);
        }
        return adapter.getBodyState('ball').pose.p[1];
      } finally {
        adapter.dispose();
      }
    };

    const yCorrectOneSided = runDropOnTriMesh(false, 'fixInternalEdges');
    const yInvertedOneSided = runDropOnTriMesh(true, 'fixInternalEdges');
    const yInvertedTwoSided = runDropOnTriMesh(true, 'fixInternalEdgesTwoSided');

    // Correct upward winding must support the ball at y ~ radius (0.1m)
    expect(yCorrectOneSided).toBeGreaterThan(0.08);
    expect(yCorrectOneSided).toBeLessThan(0.13);
    // Two-sided flag must still catch inverted winding
    expect(yInvertedTwoSided).toBeGreaterThan(0.08);
    // Inverted one-sided must NOT silently behave identically to upward winding (falls through floor)
    expect(yInvertedOneSided).toBeLessThan(0.0);

    // 7b. Material-boundary split-collider seam measurement (asphalt z:[0.5,-2] + rock z:[-2,-4.5])
    const adapter = makeAdapter();
    try {
      adapter.createBody({
        id: 'terrain_split',
        kind: 'fixed',
        pose: { p: [0, 0, 0], q: [0, 0, 0, 1] },
      });

      const segA = buildFlatStripTriMesh(0.5, -2.0, 10, 2.0, false);
      const segB = buildFlatStripTriMesh(-2.0, -4.5, 10, 2.0, false);

      adapter.createCollider({
        id: 'terrain_asphalt',
        bodyId: 'terrain_split',
        shape: {
          kind: 'trimesh',
          vertices: segA.vertices,
          indices: segA.indices,
          flags: 'fixInternalEdges',
        },
        materialFrictionMu: 0.85,
        enableContactForceEvents: true,
        contactForceEventThreshold: 0,
      });
      adapter.createCollider({
        id: 'terrain_rock',
        bodyId: 'terrain_split',
        shape: {
          kind: 'trimesh',
          vertices: segB.vertices,
          indices: segB.indices,
          flags: 'fixInternalEdges',
        },
        materialFrictionMu: 0.75,
        enableContactForceEvents: true,
        contactForceEventThreshold: 0,
      });

      const r = 0.21;
      const halfL = 0.055;
      const mass = 1.8;
      const ix = 0.5 * mass * r * r;
      const iyz = (mass / 12) * (3 * r * r + (halfL * 2) ** 2);

      adapter.createBody({
        id: 'roller',
        kind: 'dynamic',
        pose: { p: [0, r + 0.001, -0.5], q: [0, 0, 0, 1] },
        linvel: [0, 0, -2.0],
        angvel: [-2.0 / r, 0, 0],
        massProperties: {
          massKg: mass,
          localCom: [0, 0, 0],
          principalInertia: [ix, iyz, iyz],
          principalFrame: [0, 0, 0, 1],
        },
        canSleep: false,
      });
      adapter.createCollider({
        id: 'roller_col',
        bodyId: 'roller',
        shape: { kind: 'cylinderX', halfLength: halfL, radius: r },
        materialFrictionMu: 0.95,
        enableContactForceEvents: true,
        contactForceEventThreshold: 0,
      });

      let seamSamples = 0;
      let seamContactCount = 0;
      let seamForceEventCount = 0;
      let hitAsphalt = false;
      let hitRock = false;
      let maxAbsVyAtSeam = 0;
      let minAbsNormalYAtSeam = 1.0;

      for (let i = 0; i < 360; i += 1) {
        adapter.step(SUBSTEP_DT);
        const st = adapter.getBodyState('roller');
        const forceEvents = adapter.drainContactForceEvents();
        for (const ev of forceEvents) {
          if (ev.colliderA === 'terrain_asphalt' || ev.colliderB === 'terrain_asphalt') {
            hitAsphalt = true;
          }
          if (ev.colliderA === 'terrain_rock' || ev.colliderB === 'terrain_rock') {
            hitRock = true;
          }
        }
        const z = st.pose.p[2];
        if (z <= -1.7 && z >= -2.3) {
          seamSamples += 1;
          maxAbsVyAtSeam = Math.max(maxAbsVyAtSeam, Math.abs(st.linvel[1]));
          seamForceEventCount += forceEvents.length;
          const contacts = adapter.getActiveContacts();
          for (const c of contacts) {
            if (c.solverContactCount > 0) {
              seamContactCount += 1;
              const nLen = Math.hypot(c.normal[0], c.normal[1], c.normal[2]);
              expect(Number.isFinite(nLen)).toBe(true);
              expect(Math.abs(nLen - 1.0)).toBeLessThan(1e-3);
              minAbsNormalYAtSeam = Math.min(minAbsNormalYAtSeam, Math.abs(c.normal[1]));
            }
          }
        }
        if (z < -3.0) break;
      }

      // Wheel must actually traverse the material seam and make physical contact with both TriMesh segments
      expect(adapter.getBodyState('roller').pose.p[2]).toBeLessThan(-2.5);
      expect(seamSamples).toBeGreaterThan(10);
      expect(hitAsphalt).toBe(true);
      expect(hitRock).toBe(true);
      expect(seamForceEventCount).toBeGreaterThan(0);

      // getActiveContacts() must ALSO report TriMesh contacts at the seam (catching Rapier 0.21.0
      // TriMesh numSolverContacts() === 0 blindness in rapier-adapter.ts getActiveContacts()).
      expect(
        seamContactCount,
        `roller had ${seamForceEventCount} contact force events across the TriMesh seam (asphalt=${hitAsphalt}, rock=${hitRock}), ` +
          `yet adapter.getActiveContacts() returned 0 TriMesh contacts (rapier-adapter.ts getActiveContacts() drops manifolds when manifold.numSolverContacts() === 0)`,
      ).toBeGreaterThan(0);
      expect(Number.isFinite(maxAbsVyAtSeam)).toBe(true);
      expect(minAbsNormalYAtSeam).toBeGreaterThan(0);
    } finally {
      adapter.dispose();
    }
  });
});
