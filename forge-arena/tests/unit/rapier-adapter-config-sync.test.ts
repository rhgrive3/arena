import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import p0Config from '../../rulesets/p0-physics-config.json';
import {
  DEFAULT_P0_ENGINE_CONFIG,
  RapierPhysicsAdapter,
  type EngineConfig,
} from '@forge-arena/physics-rapier';

function buildEngineConfigFromRuleset(): EngineConfig {
  const g = p0Config.world.gravity;
  return {
    gravity: [g[0]!, g[1]!, g[2]!],
    substepDt: p0Config.timing.substepDt,
    internalSubsteps: p0Config.timing.internalSubsteps,
    numSolverIterations: p0Config.solver.numSolverIterations,
    numInternalPgsIterations: p0Config.solver.numInternalPgsIterations,
    maxCcdSubsteps: p0Config.solver.maxCcdSubsteps,
    defaultRestitution: p0Config.contact.restitution,
    enableFixInternalEdges: p0Config.trimesh.trimeshFlags.includes('FIX_INTERNAL_EDGES'),
    lengthUnit: p0Config.world.lengthUnit,
    normalizedAllowedLinearError: p0Config.solver.normalizedAllowedLinearError,
    normalizedPredictionDistance: p0Config.solver.normalizedPredictionDistance,
  };
}

describe('RapierPhysicsAdapter <-> rulesets/p0-physics-config.json sync', () => {
  it('matches DEFAULT_P0_ENGINE_CONFIG, combine rules, trimesh flags, and material friction table with zero drift', () => {
    const rulesetConfig = buildEngineConfigFromRuleset();

    // 1. DEFAULT_P0_ENGINE_CONFIG exact match with rulesets/p0-physics-config.json
    expect(DEFAULT_P0_ENGINE_CONFIG.gravity).toEqual(rulesetConfig.gravity);
    expect(DEFAULT_P0_ENGINE_CONFIG.substepDt).toBe(rulesetConfig.substepDt);
    expect(DEFAULT_P0_ENGINE_CONFIG.internalSubsteps).toBe(rulesetConfig.internalSubsteps);
    expect(DEFAULT_P0_ENGINE_CONFIG.numSolverIterations).toBe(rulesetConfig.numSolverIterations);
    expect(DEFAULT_P0_ENGINE_CONFIG.numInternalPgsIterations).toBe(
      rulesetConfig.numInternalPgsIterations,
    );
    expect(DEFAULT_P0_ENGINE_CONFIG.maxCcdSubsteps).toBe(rulesetConfig.maxCcdSubsteps);
    expect(DEFAULT_P0_ENGINE_CONFIG.defaultRestitution).toBe(rulesetConfig.defaultRestitution);
    expect(DEFAULT_P0_ENGINE_CONFIG.enableFixInternalEdges).toBe(
      rulesetConfig.enableFixInternalEdges,
    );
    expect(DEFAULT_P0_ENGINE_CONFIG.lengthUnit).toBe(rulesetConfig.lengthUnit);

    const adapter = new RapierPhysicsAdapter(rulesetConfig);
    try {
      const meta = adapter.getEngineMetadata();

      // 2. Engine version & integrationParameters match ruleset
      expect(meta.engineVersion).toBe(p0Config.engine.version);
      expect(meta.integrationParameters.dt).toBeCloseTo(p0Config.timing.substepDt, 6);
      expect(meta.integrationParameters.numSolverIterations).toBe(
        p0Config.solver.numSolverIterations,
      );
      expect(meta.integrationParameters.numInternalPgsIterations).toBe(
        p0Config.solver.numInternalPgsIterations,
      );
      expect(meta.integrationParameters.maxCcdSubsteps).toBe(p0Config.solver.maxCcdSubsteps);
      expect(meta.integrationParameters.lengthUnit).toBeCloseTo(p0Config.world.lengthUnit, 6);
      // Note: Rapier 0.21.0 TGS-Soft computes contact_erp from dt & contact_natural_frequency (30Hz).
      // At dt = 1/240 s, live contact_erp is ~0.037786 (not the legacy 0.2 doc comment).
      expect(meta.integrationParameters.contactErp).toBeCloseTo(p0Config.solver.contactErp, 6);
      expect(meta.integrationParameters.normalizedAllowedLinearError).toBeCloseTo(
        p0Config.solver.normalizedAllowedLinearError,
        6,
      );
      expect(meta.integrationParameters.normalizedPredictionDistance).toBeCloseTo(
        p0Config.solver.normalizedPredictionDistance,
        6,
      );

      // 3. Combine rules match ruleset enums
      expect(meta.frictionCombineRule).toBe(p0Config.contact.frictionCombineRule);
      expect(meta.restitutionCombineRule).toBe(p0Config.contact.restitutionCombineRule);
      expect(RAPIER.CoefficientCombineRule.Multiply).toBe(
        p0Config.contact.frictionCombineRuleRapierEnum,
      );
      expect(RAPIER.CoefficientCombineRule.Average).toBe(
        p0Config.contact.restitutionCombineRuleRapierEnum,
      );

      // 4. TriMesh FIX_INTERNAL_EDGES bitmask matches ruleset
      expect(RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).toBe(p0Config.trimesh.trimeshFlagsBitmask);

      // 5. Material friction table: every material produces exact sqrt(mu) in Rapier collider
      adapter.createBody({ id: 'mat_host', type: 'fixed' });
      for (const [matName, entry] of Object.entries(p0Config.materialFrictionTable)) {
        const colId = `col_${matName}`;
        adapter.createCollider({
          id: colId,
          bodyId: 'mat_host',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          frictionMu: entry.mu,
        });
        const col = adapter.getRapierCollider(colId);
        // Rapier stores f32 internally, so compare at f32 precision (~1e-6)
        expect(col.friction()).toBeCloseTo(entry.colliderFriction, 6);
        expect(col.frictionCombineRule()).toBe(p0Config.contact.frictionCombineRuleRapierEnum);
        expect(col.restitution()).toBeCloseTo(p0Config.contact.restitution, 6);
        expect(col.restitutionCombineRule()).toBe(
          p0Config.contact.restitutionCombineRuleRapierEnum,
        );
      }

      // 6. Explicit mass collider density === 0 matches ruleset
      adapter.createBody({
        id: 'explicit_body',
        type: 'dynamic',
        explicitMassProperties: {
          mass: 2.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [0.1, 0.1, 0.1],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'explicit_col',
        bodyId: 'explicit_body',
        shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
        frictionMu: p0Config.materialFrictionTable.metal.mu,
        density: 7850,
      });
      expect(adapter.getRapierCollider('explicit_col').density()).toBe(
        p0Config.contact.colliderDensityForExplicitMass,
      );
    } finally {
      adapter.dispose();
    }
  });

  it('preserves world.timestep, solver iterations, PGS iterations, maxCcdSubsteps, lengthUnit, and gravity after restoreCheckpoint()', () => {
    const rulesetConfig = buildEngineConfigFromRuleset();
    const adapter = new RapierPhysicsAdapter(rulesetConfig);
    try {
      adapter.createBody({ id: 'dyn', type: 'dynamic', translation: [0, 1, 0] });
      adapter.createCollider({
        id: 'dyn_col',
        bodyId: 'dyn',
        shape: { kind: 'sphere', radius: 0.1 },
        frictionMu: p0Config.materialFrictionTable.rubber.mu,
        density: 1000,
      });

      const cp = adapter.takeCheckpoint();

      // Step forward, then restore
      adapter.stepOuterTick();
      adapter.stepOuterTick();
      adapter.restoreCheckpoint(cp);

      const world = adapter.getRapierWorld();
      expect(world.timestep).toBeCloseTo(rulesetConfig.substepDt, 6);
      expect(world.numSolverIterations).toBe(rulesetConfig.numSolverIterations);
      expect(world.numInternalPgsIterations).toBe(rulesetConfig.numInternalPgsIterations);
      expect(world.maxCcdSubsteps).toBe(rulesetConfig.maxCcdSubsteps);
      expect(world.lengthUnit).toBeCloseTo(rulesetConfig.lengthUnit ?? 1.0, 6);
      expect(world.integrationParameters.normalizedAllowedLinearError).toBeCloseTo(
        rulesetConfig.normalizedAllowedLinearError ?? 0.001,
        6,
      );
      expect(world.integrationParameters.normalizedPredictionDistance).toBeCloseTo(
        rulesetConfig.normalizedPredictionDistance ?? 0.02,
        6,
      );
      expect(world.gravity.x).toBeCloseTo(rulesetConfig.gravity[0], 6);
      expect(world.gravity.y).toBeCloseTo(rulesetConfig.gravity[1], 5);
      expect(world.gravity.z).toBeCloseTo(rulesetConfig.gravity[2], 6);
    } finally {
      adapter.dispose();
    }
  });

  it('zeros out residual torque via clearForcesAndTorques() after applyEqualOppositeTorquePair (Spec 6.2.4)', () => {
    const rulesetConfig = buildEngineConfigFromRuleset();
    const adapter = new RapierPhysicsAdapter({
      ...rulesetConfig,
      gravity: [0, 0, 0],
    });
    try {
      adapter.createBody({
        id: 'stator',
        type: 'dynamic',
        canSleep: false,
        explicitMassProperties: {
          mass: 4.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [1.0, 1.0, 1.0],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createBody({
        id: 'rotor',
        type: 'dynamic',
        canSleep: false,
        explicitMassProperties: {
          mass: 1.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [0.25, 0.25, 0.25],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createJoint({
        id: 'hinge',
        kind: 'revolute',
        bodyA: 'stator',
        bodyB: 'rotor',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        contactsEnabled: false,
      });

      // Step 1: apply torque pair and step one substep
      adapter.applyEqualOppositeTorquePair({ jointId: 'hinge', torque: 2.5 });
      const statorBody = adapter.getRapierBody('stator');
      const rotorBody = adapter.getRapierBody('rotor');
      expect(statorBody.userTorque().x).toBeCloseTo(-2.5, 5);
      expect(rotorBody.userTorque().x).toBeCloseTo(2.5, 5);

      adapter.stepSubstep();

      // Clear forces and torques: residual userTorque must be identically 0
      adapter.clearForcesAndTorques();
      expect(statorBody.userTorque().x).toBe(0);
      expect(statorBody.userTorque().y).toBe(0);
      expect(statorBody.userTorque().z).toBe(0);
      expect(rotorBody.userTorque().x).toBe(0);
      expect(rotorBody.userTorque().y).toBe(0);
      expect(rotorBody.userTorque().z).toBe(0);

      const omegaStatorAfterClear = adapter.getBodyState('stator').angvel[0];
      const omegaRotorAfterClear = adapter.getBodyState('rotor').angvel[0];
      expect(omegaStatorAfterClear).toBeLessThan(0);
      expect(omegaRotorAfterClear).toBeGreaterThan(0);

      // Step 20 more substeps with NO torque applied: angular velocities must stay constant
      for (let i = 0; i < 20; i++) {
        adapter.stepSubstep();
      }
      expect(adapter.getBodyState('stator').angvel[0]).toBeCloseTo(omegaStatorAfterClear, 5);
      expect(adapter.getBodyState('rotor').angvel[0]).toBeCloseTo(omegaRotorAfterClear, 5);
    } finally {
      adapter.dispose();
    }
  });

  it('completely releases motor constraint after setPassiveBrake -> clearPassiveBrake so rotor coasts freely', () => {
    const rulesetConfig = buildEngineConfigFromRuleset();
    const adapter = new RapierPhysicsAdapter({
      ...rulesetConfig,
      gravity: [0, 0, 0],
    });
    try {
      adapter.createBody({ id: 'base', type: 'fixed' });
      adapter.createBody({
        id: 'wheel',
        type: 'dynamic',
        angvel: [20, 0, 0],
        canSleep: false,
        linearDamping: 0,
        angularDamping: 0,
        explicitMassProperties: {
          mass: 1.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [0.1, 0.1, 0.1],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createJoint({
        id: 'axle',
        kind: 'revolute',
        bodyA: 'base',
        bodyB: 'wheel',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [1, 0, 0],
        contactsEnabled: false,
      });

      // Engage passive brake for 10 substeps -> speed must drop by ~0.83 rad/s (tau/I * 10*dt)
      adapter.setPassiveBrake('axle', 2.0, 40.0);
      for (let i = 0; i < 10; i++) {
        adapter.stepSubstep();
      }
      const speedAfterBrake = adapter.getJointState('axle').velocity;
      expect(speedAfterBrake).toBeGreaterThan(5);
      expect(speedAfterBrake).toBeLessThan(19.5);

      // Release passive brake -> rotor must coast freely over 40 substeps with zero braking deceleration
      // (only f32 rotational/solver noise < 1e-3 rad/s, vs ~3.33 rad/s drop if brake remained active)
      adapter.clearPassiveBrake('axle');
      for (let i = 0; i < 40; i++) {
        adapter.stepSubstep();
      }
      const speedAfterCoast = adapter.getJointState('axle').velocity;
      expect(Math.abs(speedAfterCoast - speedAfterBrake)).toBeLessThan(1e-3);
      expect(speedAfterCoast).toBeGreaterThanOrEqual(speedAfterBrake - 1e-4);
    } finally {
      adapter.dispose();
    }
  });

  it('rejects restoring a checkpoint with mismatched IntegrationParameters without corrupting the live world', () => {
    const rulesetConfig = buildEngineConfigFromRuleset();
    const adapterP0 = new RapierPhysicsAdapter(rulesetConfig);
    const adapterOther = new RapierPhysicsAdapter({
      ...rulesetConfig,
      numSolverIterations: 4,
    });
    try {
      adapterP0.createBody({ id: 'b', type: 'dynamic', translation: [0, 3, 0] });
      adapterOther.createBody({ id: 'b', type: 'dynamic', translation: [0, 3, 0] });

      const foreignCp = adapterOther.takeCheckpoint();
      expect(() => adapterP0.restoreCheckpoint(foreignCp)).toThrow(/IntegrationParameters mismatch/i);

      // Live P0 adapter remains intact with solverIterations = 8
      expect(adapterP0.getRapierWorld().numSolverIterations).toBe(rulesetConfig.numSolverIterations);
      expect(adapterP0.getRapierBody('b').isValid()).toBe(true);
    } finally {
      adapterP0.dispose();
      adapterOther.dispose();
    }
  });

  it('rejects checkpoint restore when normalizedAllowedLinearError or lengthUnit mismatches', () => {
    const rulesetConfig = buildEngineConfigFromRuleset();
    const adapterP0 = new RapierPhysicsAdapter(rulesetConfig);
    const adapterOther = new RapierPhysicsAdapter({
      ...rulesetConfig,
      normalizedAllowedLinearError: 0.005,
    });
    try {
      adapterP0.createBody({ id: 'b', type: 'dynamic', translation: [0, 3, 0] });
      adapterOther.createBody({ id: 'b', type: 'dynamic', translation: [0, 3, 0] });

      const foreignCp = adapterOther.takeCheckpoint();
      expect(() => adapterP0.restoreCheckpoint(foreignCp)).toThrow(/IntegrationParameters mismatch/i);
      expect(adapterP0.getRapierBody('b').isValid()).toBe(true);
    } finally {
      adapterP0.dispose();
      adapterOther.dispose();
    }
  });
});
