import { describe, expect, it } from 'vitest';
import { runPh01Freefall } from '../../packages/physics-probes/src/fixtures/ph01-freefall';
import { runPh02MassInertia } from '../../packages/physics-probes/src/fixtures/ph02-mass-inertia';
import { runPh06JointsStability } from '../../packages/physics-probes/src/fixtures/ph06-joints-stability';

describe('Physics Gates: PH01 / PH02 / PH06', () => {
  it('PH01: Free-fall matches semi-implicit Euler discrete solution, O(dt) convergence, and rejects g=9.5', () => {
    const res = runPh01Freefall();
    expect(res.id).toBe('PH01');
    expect(res.status).toBe('PASS');
    expect(res.metrics['posErr60HzM']).toBeLessThanOrEqual(0.001);
    expect(res.metrics['posErr120HzM']).toBeLessThanOrEqual(0.001);
    expect(res.metrics['posErr240HzM']).toBeLessThanOrEqual(0.001);
    expect(res.metrics['velErr240HzMs']).toBeLessThanOrEqual(0.001);
    expect(res.metrics['convergenceFirstOrderOk']).toBe(true);
    expect(res.metrics['negG95Rejected']).toBe(true);
  });

  it('PH02: Composite mass, COM, inertia tensor, principal-axis rotation, and rotational response', () => {
    const res = runPh02MassInertia();
    expect(res.id).toBe('PH02');
    expect(res.status).toBe('PASS');
    expect(res.metrics['lShapeMassRelErr']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['lShapeComErrM']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['lShapeRelFrobErr']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['lShapeRotatedRelFrobErr']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['sphereRelFrobErr']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['cylinderRelFrobErr']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['nearDegenerateRelFrobErr']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['torqueImpulseRelErr']).toBeLessThanOrEqual(1e-5);
    expect(res.metrics['torqueImpulseOmegaY']).toBeGreaterThan(1.0);
  });

  it('PH06: Hinge/slider constraints (<=2mm / <=0.02rad) & 20-joint chain stability', () => {
    const res = runPh06JointsStability();
    expect(res.id).toBe('PH06');
    expect(res.status).toBe('PASS');
    expect(res.metrics['hingePass']).toBe(true);
    expect(res.metrics['hingeMaxAnchorErrM']).toBeLessThanOrEqual(0.002);
    expect(res.metrics['hingeMaxLimitViolationRad']).toBeLessThanOrEqual(0.02);
    expect(res.metrics['sliderPass']).toBe(true);
    expect(res.metrics['sliderMaxLateralErrM']).toBeLessThanOrEqual(0.002);
    expect(res.metrics['sliderMaxLimitViolationM']).toBeLessThanOrEqual(0.002);
    expect(res.metrics['chain20Iter8Stable']).toBe(true);
  });
});
