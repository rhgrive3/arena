import { describe, expect, it } from 'vitest';
import { runCheckpointDeterminismProbes } from '@forge-arena/physics-probes';
import { DEFAULT_P0_WORLD_CONFIG, RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import { quatIdentity } from '@forge-arena/math';

describe('CF01 & 2.1 Checkpoint/Restore Determinism', () => {
  it('passes 2-point checkpoint/restore (pre-CCD + steady), rejected-trial isolation, contact/force events & CF01 10x all-tick repeat', () => {
    const outcomes = runCheckpointDeterminismProbes(10);
    expect(outcomes).toHaveLength(2);

    const ckpt = outcomes.find((o) => o.id === 'PROBE_CHECKPOINT_RESTORE');
    const cf01 = outcomes.find((o) => o.id === 'CF01_DETERMINISM_10X');

    expect(ckpt).toBeDefined();
    expect(ckpt?.status).toBe('PASS');
    expect(ckpt?.notes && ckpt.notes.trim().length > 0).toBe(true);
    expect(ckpt?.metrics.handlesValid).toBe(true);
    expect(ckpt?.metrics.restoreStateDigestIdentical).toBe(true);
    expect(ckpt?.metrics.restoreCheckpointDigestIdentical).toBe(true);
    expect(ckpt?.metrics.ccdPreImpactIdentical).toBe(true);
    expect(ckpt?.metrics.rejectedTrialIsolated).toBe(true);
    expect(ckpt?.metrics.contactEventsIdentical).toBe(true);
    expect(ckpt?.metrics.contactForceEventsIdentical).toBe(true);
    expect(ckpt?.metrics.ccdIdentical).toBe(true);

    expect(cf01).toBeDefined();
    expect(cf01?.status).toBe('PASS');
    expect(cf01?.notes && cf01.notes.trim().length > 0).toBe(true);
    expect(cf01?.metrics.allIdentical).toBe(true);
    expect(cf01?.metrics.ticksVerified).toBe(120);
    expect(cf01?.metrics.firstDivergenceRun).toBeNull();
    expect(cf01?.metrics.firstDivergenceTick).toBeNull();
    expect(String(cf01?.metrics.stateDigest)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(cf01?.metrics.checkpointDigest)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('maintains bit-exactness between useFastRawStep=false and true when excludedColliderPairs hooks are active', () => {
    const runWithFastFlag = (useFastRawStep: boolean) => {
      const adapter = new RapierPhysicsAdapter({
        ...DEFAULT_P0_WORLD_CONFIG,
        useFastRawStep,
      });
      try {
        adapter.createBody({
          id: 'ground',
          kind: 'fixed',
          pose: { p: [0, -0.1, 0], q: quatIdentity() },
        });
        adapter.createCollider({
          id: 'ground_col',
          bodyId: 'ground',
          shape: { kind: 'box', halfExtents: [5, 0.1, 5] },
          materialFrictionMu: 0.85,
        });

        adapter.createBody({
          id: 'body_a',
          kind: 'dynamic',
          pose: { p: [0, 0.4, 0], q: quatIdentity() },
          linvel: [0, 0, 0],
          canSleep: false,
        });
        adapter.createCollider({
          id: 'col_a',
          bodyId: 'body_a',
          shape: { kind: 'box', halfExtents: [0.2, 0.2, 0.2] },
          materialFrictionMu: 0.5,
          density: 1000,
          enableCollisionEvents: true,
        });

        adapter.createBody({
          id: 'body_b',
          kind: 'dynamic',
          pose: { p: [0, 1.0, 0], q: quatIdentity() },
          linvel: [0, -2.0, 0],
          canSleep: false,
        });
        adapter.createCollider({
          id: 'col_b',
          bodyId: 'body_b',
          shape: { kind: 'box', halfExtents: [0.2, 0.2, 0.2] },
          materialFrictionMu: 0.5,
          density: 1000,
          enableCollisionEvents: true,
        });

        // Exclude pair (col_a, col_b) so physicsHooks.filterContactPair is active
        adapter.setExcludedColliderPair('col_a', 'col_b', true);

        for (let tick = 0; tick < 60; tick++) {
          adapter.step(DEFAULT_P0_WORLD_CONFIG.substepDt);
          adapter.step(DEFAULT_P0_WORLD_CONFIG.substepDt);
          adapter.drainContactEvents();
        }

        const stateB = adapter.getBodyState('body_b');
        const stateDigest = adapter.computeStateDigestHex(1, 60);
        const ckpt = adapter.createCheckpoint();
        const ckptDigest = ckpt.sha256Hex;
        adapter.disposeCheckpoint(ckpt);
        return { stateB, stateDigest, ckptDigest };
      } finally {
        adapter.dispose();
      }
    };

    const ref = runWithFastFlag(false);
    const fast = runWithFastFlag(true);

    // Excluded pair must pass through body_a and settle onto the ground (y ~ 0.2, not stacked at y ~ 0.6)
    expect(ref.stateB.pose.p[1]).toBeLessThan(0.35);
    expect(fast.stateB.pose.p[1]).toBe(ref.stateB.pose.p[1]);
    expect(fast.stateDigest).toBe(ref.stateDigest);
    expect(fast.ckptDigest).toBe(ref.ckptDigest);
  });
});
