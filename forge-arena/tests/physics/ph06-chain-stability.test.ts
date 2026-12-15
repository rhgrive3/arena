import { describe, expect, it } from 'vitest';
import {
  run20JointChainStability,
  runHingeLimitSubtest,
  runPh06JointsStability,
  runSliderLimitSubtest,
} from '../../packages/physics-probes/src/fixtures/ph06-joints-stability';

describe('PH06 Articulated 20-Joint Chain Stability & Joint Limits (240 Hz, 3.0 s)', () => {
  it('runs the full solver iteration sweep {4, 8, 16} with 8 iterations mandatory', () => {
    const report = runPh06JointsStability([4, 8, 16]);

    expect(report.chainByIterations.length).toBe(3);
    expect(report.chainByIterations.map((r) => r.numSolverIterations)).toEqual([4, 8, 16]);

    for (const res of report.chainByIterations) {
      expect(res.linkCount).toBe(20);
      expect(res.substepsExecuted).toBe(720);
      expect(res.auditedSubsteps).toBe(720);
      expect(res.simulatedSeconds).toBeCloseTo(3.0, 6);
      expect(res.allFinite).toBe(true);
      expect(res.exploded).toBe(false);
      expect(Number.isFinite(res.initialEnergyJ)).toBe(true);
      expect(Number.isFinite(res.finalEnergyJ)).toBe(true);
      expect(Number.isFinite(res.maxEnergyGainJ)).toBe(true);
      expect(Number.isFinite(res.maxEnergyGainRatio)).toBe(true);
      expect(Number.isFinite(res.maxAnchorErrorM)).toBe(true);
      expect(Number.isFinite(res.maxAxisErrorRad)).toBe(true);
    }

    // Mandatory 8-iteration criteria
    expect(report.mandatoryIter8.numSolverIterations).toBe(8);
    expect(report.mandatoryIter8.passed).toBe(true);
    expect(report.mandatoryIter8.failureReasons).toEqual([]);
    expect(report.mandatoryIter8.maxAnchorErrorM).toBeLessThan(0.05);
    expect(report.mandatoryIter8.maxAxisErrorRad).toBeLessThan(0.05);
    expect(report.mandatoryIter8.maxEnergyGainRatio).toBeLessThan(0.05);

    // 16 iterations must also pass and not degrade stability
    const iter16 = report.chainByIterations.find((r) => r.numSolverIterations === 16)!;
    expect(iter16.passed).toBe(true);
    expect(iter16.maxAnchorErrorM).toBeLessThan(0.05);
    expect(iter16.maxEnergyGainRatio).toBeLessThan(0.05);

    // Hinge & slider limit subtests
    expect(report.hingeLimits.passed).toBe(true);
    expect(report.sliderLimits.passed).toBe(true);
    expect(report.mandatoryPass).toBe(true);
  });

  it('maintains bounded joint limits and energy on a limited 20-joint chain (±0.3 rad @ 8 iterations)', () => {
    const res = run20JointChainStability({
      linkCount: 20,
      durationSec: 3.0,
      numSolverIterations: 8,
      jointLimitsRad: [-0.3, 0.3],
      initialOrientation: 'vertical',
      initialSwingVelMps: 3.0,
    });

    expect(res.substepsExecuted).toBe(720);
    expect(res.auditedSubsteps).toBe(720);
    expect(res.allFinite).toBe(true);
    expect(res.exploded).toBe(false);
    expect(res.maxAnchorErrorM).toBeLessThan(0.05);
    expect(res.maxAxisErrorRad).toBeLessThan(0.05);
    expect(res.maxLimitViolationRad).toBeLessThan(0.05);
    expect(res.maxEnergyGainRatio).toBeLessThan(0.05);
    expect(res.passed).toBe(true);
  });

  it('enforces both upper and lower stops on revolute hinge and prismatic slider subtests', () => {
    const hinge = runHingeLimitSubtest(8);
    expect(hinge.allFinite).toBe(true);
    expect(hinge.upperStopEngaged).toBe(true);
    expect(hinge.lowerStopEngaged).toBe(true);
    expect(hinge.maxLimitViolationRad).toBeLessThanOrEqual(0.03);
    expect(hinge.maxAnchorErrorM).toBeLessThanOrEqual(0.002);
    expect(hinge.maxAxisErrorRad).toBeLessThanOrEqual(0.01);
    expect(hinge.passed).toBe(true);

    const slider = runSliderLimitSubtest(8);
    expect(slider.allFinite).toBe(true);
    expect(slider.upperStopEngaged).toBe(true);
    expect(slider.lowerStopEngaged).toBe(true);
    expect(slider.maxLimitViolationM).toBeLessThanOrEqual(0.003);
    expect(slider.maxLateralErrorM).toBeLessThanOrEqual(0.002);
    expect(slider.maxAxisErrorRad).toBeLessThanOrEqual(0.01);
    expect(slider.passed).toBe(true);
  });
});
