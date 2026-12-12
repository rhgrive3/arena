import { describe, expect, it } from 'vitest';
import { runPh04FrictionSlope } from '../../packages/physics-probes/src/fixtures/ph04-friction-slope';
import { runPh05IsolatedCollision } from '../../packages/physics-probes/src/fixtures/ph05-isolated-collision';
import { runContactMechanicsProbes } from '../../packages/physics-probes/src/fixtures/probe-contact-mechanics';

describe('Contact Mechanics Gates & Probes (PH04, PH05, Spec 2.1)', () => {
  it('PH04: Coulomb friction slope passes 3 material pairs and detects Average-rule drift', () => {
    const outcome = runPh04FrictionSlope();
    expect(outcome.id).toBe('PH04');
    expect(outcome.category).toBe('physics_gate');
    expect(outcome.status, outcome.notes).toBe('PASS');
    expect(outcome.metrics.rubber_wet_pass).toBe(true);
    expect(outcome.metrics.rubber_asphalt_pass).toBe(true);
    expect(outcome.metrics.polymer_wet_pass).toBe(true);
    expect(outcome.metrics.neg_avg_drift_detected).toBe(true);
  });

  it('PH05: Isolated 2-body collision passes inelastic, elastic, resting, and frictionless subcases', () => {
    const outcome = runPh05IsolatedCollision();
    expect(outcome.id).toBe('PH05');
    expect(outcome.category).toBe('physics_gate');
    expect(outcome.status, outcome.notes).toBe('PASS');
    expect(outcome.metrics.caseA_pass).toBe(true);
    expect(outcome.metrics.caseB_pass).toBe(true);
    expect(outcome.metrics.caseC_pass).toBe(true);
    expect(outcome.metrics.caseD_pass).toBe(true);
    expect(outcome.metrics.caseE_pass).toBe(true);
    expect(Number(outcome.metrics.caseD_momentum_abs_err)).toBeLessThanOrEqual(1e-8);
    expect(Number(outcome.metrics.caseE_tangent_vel_err_1)).toBeLessThanOrEqual(1e-3);
    expect(Number(outcome.metrics.caseE_tangent_vel_err_2)).toBeLessThanOrEqual(1e-3);
    expect(Number(outcome.metrics.caseE_max_spin_rads)).toBeLessThanOrEqual(1e-3);
  });

  it('Spec 2.1 Probes: TriMesh internal edges, wheel/step climb, CCD, and stacking stability', () => {
    const outcomes = runContactMechanicsProbes();
    expect(outcomes).toHaveLength(4);

    const byId = new Map(outcomes.map((o) => [o.id, o]));

    const trimesh = byId.get('PROBE_TRIMESH_INTERNAL_EDGES');
    expect(trimesh).toBeDefined();
    expect(trimesh!.status, trimesh!.notes).toBe('PASS');

    const wheelStep = byId.get('PROBE_WHEEL_STEP');
    expect(wheelStep).toBeDefined();
    expect(wheelStep!.status, wheelStep!.notes).toBe('PASS');
    expect(wheelStep!.metrics.step_climb_pass).toBe(true);

    const ccd = byId.get('PROBE_CCD');
    expect(ccd).toBeDefined();
    expect(ccd!.status, ccd!.notes).toBe('PASS');
    expect(ccd!.metrics.ccd_off_tunneled).toBe(true);
    expect(ccd!.metrics.ccd_on2_tunneled).toBe(false);

    const stacking = byId.get('PROBE_STACKING');
    expect(stacking).toBeDefined();
    expect(stacking!.status, stacking!.notes).toBe('PASS');
    expect(stacking!.metrics.stackA_pass).toBe(true);
    expect(stacking!.metrics.stackB_pass).toBe(true);
  });
});
