import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import {
  CYLINDER_X_TO_Y_QUAT,
  DEFAULT_P0_ENGINE_CONFIG,
  RapierPhysicsAdapter,
  createEmptyBodyState,
  createEmptyJointState,
} from '@forge-arena/physics-rapier';

describe('RapierPhysicsAdapter', () => {
  describe('lifecycle, metadata, and deterministic ID order', () => {
    it('initializes with default P0 EngineConfig and exposes live metadata', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        const meta = adapter.getEngineMetadata();
        expect(meta.engineName).toBe('rapier3d-deterministic');
        expect(meta.engineVersion.length).toBeGreaterThan(0);
        expect(meta.config.gravity).toEqual([0, -9.80665, 0]);
        expect(meta.config.substepDt).toBeCloseTo(1 / 240, 12);
        expect(meta.config.internalSubsteps).toBe(2);
        expect(meta.config.numSolverIterations).toBe(8);
        expect(meta.config.maxCcdSubsteps).toBe(2);
        expect(meta.config.defaultRestitution).toBe(0.05);
        expect(meta.config.enableFixInternalEdges).toBe(true);
        expect(meta.integrationParameters.dt).toBeCloseTo(1 / 240, 6);
        expect(meta.integrationParameters.numSolverIterations).toBe(8);
        expect(meta.integrationParameters.maxCcdSubsteps).toBe(2);
        expect(meta.frictionCombineRule).toBe('Multiply');
        expect(meta.restitutionCombineRule).toBe('Average');
        expect(meta.substepCount).toBe(0);

        adapter.stepSubstep();
        expect(adapter.getEngineMetadata().substepCount).toBe(1);
        adapter.stepOuterTick();
        expect(adapter.getEngineMetadata().substepCount).toBe(3);
      } finally {
        adapter.dispose();
      }
    });

    it('preserves deterministic insertion order and cascades removeBody cleanup', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'b_first', type: 'fixed' });
        adapter.createBody({ id: 'b_second', type: 'dynamic', translation: [0, 1, 0] });
        adapter.createBody({ id: 'b_third', type: 'dynamic', translation: [1, 1, 0] });

        adapter.createCollider({
          id: 'c_1',
          bodyId: 'b_second',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          frictionMu: 0.5,
        });
        adapter.createCollider({
          id: 'c_2',
          bodyId: 'b_third',
          shape: { kind: 'sphere', radius: 0.1 },
          frictionMu: 0.5,
        });
        adapter.createJoint({
          id: 'j_12',
          kind: 'revolute',
          bodyA: 'b_first',
          bodyB: 'b_second',
          anchorA: [0, 1, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
        });

        expect(adapter.getBodyIds()).toEqual(['b_first', 'b_second', 'b_third']);
        expect(adapter.getColliderIds()).toEqual(['c_1', 'c_2']);
        expect(adapter.getJointIds()).toEqual(['j_12']);

        adapter.removeBody('b_second');

        expect(adapter.getBodyIds()).toEqual(['b_first', 'b_third']);
        expect(adapter.getColliderIds()).toEqual(['c_2']);
        expect(adapter.getJointIds()).toEqual([]);
      } finally {
        adapter.dispose();
      }
    });

    it('supports zero-allocation body and joint state reads via output buffers', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'base', type: 'fixed' });
        adapter.createBody({ id: 'arm', type: 'dynamic', translation: [0, 0, 0] });
        adapter.createCollider({
          id: 'arm_col',
          bodyId: 'arm',
          shape: { kind: 'box', halfExtents: [0.1, 0.2, 0.1] },
          frictionMu: 0.5,
        });
        adapter.createJoint({
          id: 'hinge',
          kind: 'revolute',
          bodyA: 'base',
          bodyB: 'arm',
          anchorA: [0, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
        });

        const bodyOut = createEmptyBodyState();
        const jointOut = createEmptyJointState();
        const returnedBody = adapter.getBodyState('arm', bodyOut);
        const returnedJoint = adapter.getJointState('hinge', jointOut);

        expect(returnedBody).toBe(bodyOut);
        expect(returnedJoint).toBe(jointOut);
        expect(jointOut.id).toBe('hinge');
        expect(jointOut.kind).toBe('revolute');
        expect(jointOut.position).toBeCloseTo(0, 6);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('+X axis cylinder (cylinderX) geometric conversion (Spec 3.1)', () => {
    it('maps cylinder width along +X and circular cross-section in YZ plane', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        // W210-like wheel: radius 0.21m, width 0.11m (halfLength = 0.055m along +X)
        const halfLength = 0.055;
        const radius = 0.21;

        adapter.createBody({ id: 'wheel_body', type: 'fixed', translation: [0, 0, 0] });
        adapter.createCollider({
          id: 'wheel_col',
          bodyId: 'wheel_body',
          shape: { kind: 'cylinderX', halfLength, radius },
          frictionMu: 0.95,
        });

        const col = adapter.getRapierCollider('wheel_col');

        // Verify stored quaternion matches CYLINDER_X_TO_Y_QUAT
        const q = col.rotation();
        expect(q.x).toBeCloseTo(CYLINDER_X_TO_Y_QUAT[0], 6);
        expect(q.y).toBeCloseTo(CYLINDER_X_TO_Y_QUAT[1], 6);
        expect(q.z).toBeCloseTo(CYLINDER_X_TO_Y_QUAT[2], 6);
        expect(q.w).toBeCloseTo(CYLINDER_X_TO_Y_QUAT[3], 6);

        // Along +X/-X: extent is +/- halfLength (0.055), NOT radius (0.21)
        expect(col.containsPoint({ x: 0.05, y: 0, z: 0 })).toBe(true);
        expect(col.containsPoint({ x: -0.05, y: 0, z: 0 })).toBe(true);
        expect(col.containsPoint({ x: 0.06, y: 0, z: 0 })).toBe(false);
        expect(col.containsPoint({ x: -0.06, y: 0, z: 0 })).toBe(false);

        // In YZ plane: circular cross-section of radius 0.21
        expect(col.containsPoint({ x: 0, y: 0.2, z: 0 })).toBe(true);
        expect(col.containsPoint({ x: 0, y: -0.2, z: 0 })).toBe(true);
        expect(col.containsPoint({ x: 0, y: 0, z: 0.2 })).toBe(true);
        expect(col.containsPoint({ x: 0, y: 0, z: -0.2 })).toBe(true);
        expect(col.containsPoint({ x: 0, y: 0.22, z: 0 })).toBe(false);
        expect(col.containsPoint({ x: 0, y: 0, z: 0.22 })).toBe(false);

        // Diagonal on YZ circle: r = 0.20 * sqrt(2)/2 = 0.1414 (inside), corner (0.16, 0.16) has r = 0.226 (outside)
        expect(col.containsPoint({ x: 0, y: 0.14, z: 0.14 })).toBe(true);
        expect(col.containsPoint({ x: 0, y: 0.16, z: 0.16 })).toBe(false);
      } finally {
        adapter.dispose();
      }
    });

    it('composes localRotation cleanly on top of cylinderX +X axis conversion', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        // Rotate local +X by +90 deg around Y -> maps +X to -Z (axis becomes Z, circle lies in XY)
        const rotY90: readonly [number, number, number, number] = [
          0,
          Math.SQRT1_2,
          0,
          Math.SQRT1_2,
        ];
        adapter.createBody({ id: 'b', type: 'fixed' });
        adapter.createCollider({
          id: 'c',
          bodyId: 'b',
          shape: { kind: 'cylinderX', halfLength: 0.05, radius: 0.2 },
          localRotation: rotY90,
          frictionMu: 0.5,
        });

        const col = adapter.getRapierCollider('c');
        // Width is now along Z (+/-0.05), circular cross-section in XY (radius 0.2)
        expect(col.containsPoint({ x: 0, y: 0, z: 0.045 })).toBe(true);
        expect(col.containsPoint({ x: 0, y: 0, z: 0.06 })).toBe(false);
        expect(col.containsPoint({ x: 0.19, y: 0, z: 0 })).toBe(true);
        expect(col.containsPoint({ x: 0, y: 0.19, z: 0 })).toBe(true);
        expect(col.containsPoint({ x: 0.21, y: 0, z: 0 })).toBe(false);
      } finally {
        adapter.dispose();
      }
    });

    it('rests a dynamic cylinderX wheel on flat ground at y = radius', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        const radius = 0.21;
        adapter.createBody({ id: 'ground', type: 'fixed', translation: [0, -0.5, 0] });
        adapter.createCollider({
          id: 'ground_col',
          bodyId: 'ground',
          shape: { kind: 'box', halfExtents: [5, 0.5, 5] },
          frictionMu: 0.85,
        });

        adapter.createBody({ id: 'wheel', type: 'dynamic', translation: [0, radius + 0.005, 0] });
        adapter.createCollider({
          id: 'wheel_col',
          bodyId: 'wheel',
          shape: { kind: 'cylinderX', halfLength: 0.055, radius },
          frictionMu: 0.95,
          density: 1000,
        });

        for (let i = 0; i < 60; i++) {
          adapter.stepOuterTick();
        }

        const state = adapter.getBodyState('wheel');
        expect(state.translation[1]).toBeCloseTo(radius, 2);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('friction sqrt(mu) and restitution combine rules (Spec 6.3)', () => {
    it('sets Rapier friction to sqrt(mu) with Multiply combine rule and fixed restitution rule', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'b', type: 'fixed' });
        adapter.createCollider({
          id: 'rubber',
          bodyId: 'b',
          shape: { kind: 'box', halfExtents: [0.5, 0.5, 0.5] },
          frictionMu: 0.95,
        });
        adapter.createCollider({
          id: 'asphalt',
          bodyId: 'b',
          shape: { kind: 'box', halfExtents: [0.5, 0.5, 0.5] },
          frictionMu: 0.85,
          restitution: 0.02,
        });

        const rubber = adapter.getRapierCollider('rubber');
        const asphalt = adapter.getRapierCollider('asphalt');

        expect(rubber.friction()).toBeCloseTo(Math.sqrt(0.95), 6);
        expect(asphalt.friction()).toBeCloseTo(Math.sqrt(0.85), 6);
        expect(rubber.friction() * asphalt.friction()).toBeCloseTo(Math.sqrt(0.95 * 0.85), 6);
        expect(rubber.frictionCombineRule()).toBe(RAPIER.CoefficientCombineRule.Multiply);
        expect(asphalt.frictionCombineRule()).toBe(RAPIER.CoefficientCombineRule.Multiply);

        expect(rubber.restitution()).toBeCloseTo(DEFAULT_P0_ENGINE_CONFIG.defaultRestitution, 6);
        expect(asphalt.restitution()).toBeCloseTo(0.02, 6);
        expect(rubber.restitutionCombineRule()).toBe(RAPIER.CoefficientCombineRule.Average);
        expect(asphalt.restitutionCombineRule()).toBe(RAPIER.CoefficientCombineRule.Average);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('explicitMassProperties and density=0 double-counting prevention (Spec 5 #6)', () => {
    it('forces collider density = 0 when parent body uses explicitMassProperties', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        const expectedMass = 4.25;
        const expectedCom: readonly [number, number, number] = [0.12, -0.04, 0.03];
        const expectedInertia: readonly [number, number, number] = [0.35, 0.55, 0.75];

        adapter.createBody({
          id: 'compound_body',
          type: 'dynamic',
          translation: [0, 2, 0],
          explicitMassProperties: {
            mass: expectedMass,
            centerOfMass: expectedCom,
            principalAngularInertia: expectedInertia,
            angularInertiaLocalFrame: [0, 0, 0, 1],
          },
        });

        // Deliberately pass huge STEEL & AL6061 densities; adapter must force density = 0
        adapter.createCollider({
          id: 'heavy_box',
          bodyId: 'compound_body',
          shape: { kind: 'box', halfExtents: [0.3, 0.2, 0.4] },
          frictionMu: 0.35,
          density: 7850,
        });
        adapter.createCollider({
          id: 'heavy_cyl',
          bodyId: 'compound_body',
          shape: { kind: 'cylinderX', halfLength: 0.2, radius: 0.1 },
          frictionMu: 0.35,
          density: 2700,
        });

        expect(adapter.getRapierCollider('heavy_box').density()).toBe(0);
        expect(adapter.getRapierCollider('heavy_cyl').density()).toBe(0);

        // H-03: Must reflect explicit mass/COM/inertia IMMEDIATELY before any world.step()
        const stateBeforeStep = adapter.getBodyState('compound_body');
        expect(stateBeforeStep.mass).toBeCloseTo(expectedMass, 5);
        expect(stateBeforeStep.localCom[0]).toBeCloseTo(expectedCom[0], 5);
        expect(stateBeforeStep.localCom[1]).toBeCloseTo(expectedCom[1], 5);
        expect(stateBeforeStep.localCom[2]).toBeCloseTo(expectedCom[2], 5);
        expect(stateBeforeStep.principalInertia[0]).toBeCloseTo(expectedInertia[0], 5);
        expect(stateBeforeStep.principalInertia[1]).toBeCloseTo(expectedInertia[1], 5);
        expect(stateBeforeStep.principalInertia[2]).toBeCloseTo(expectedInertia[2], 5);

        // Step once to ensure Rapier's internal mass property recomputation does not add collider mass
        adapter.stepSubstep();

        const state = adapter.getBodyState('compound_body');
        expect(state.mass).toBeCloseTo(expectedMass, 5);
        expect(state.localCom[0]).toBeCloseTo(expectedCom[0], 5);
        expect(state.localCom[1]).toBeCloseTo(expectedCom[1], 5);
        expect(state.localCom[2]).toBeCloseTo(expectedCom[2], 5);
        expect(state.principalInertia[0]).toBeCloseTo(expectedInertia[0], 5);
        expect(state.principalInertia[1]).toBeCloseTo(expectedInertia[1], 5);
        expect(state.principalInertia[2]).toBeCloseTo(expectedInertia[2], 5);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('equal and opposite torque pair & angular momentum conservation', () => {
    it('conserves total angular momentum across a free-floating revolute joint', () => {
      const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
      try {
        const iA = 2.0;
        const iB = 0.5;
        adapter.createBody({
          id: 'stator',
          type: 'dynamic',
          translation: [0, 0, 0],
          canSleep: false,
          explicitMassProperties: {
            mass: 5.0,
            centerOfMass: [0, 0, 0],
            principalAngularInertia: [iA, iA, iA],
            angularInertiaLocalFrame: [0, 0, 0, 1],
          },
        });
        adapter.createBody({
          id: 'rotor',
          type: 'dynamic',
          translation: [0, 0, 0],
          canSleep: false,
          explicitMassProperties: {
            mass: 1.5,
            centerOfMass: [0, 0, 0],
            principalAngularInertia: [iB, iB, iB],
            angularInertiaLocalFrame: [0, 0, 0, 1],
          },
        });
        adapter.createJoint({
          id: 'motor_joint',
          kind: 'revolute',
          bodyA: 'stator',
          bodyB: 'rotor',
          anchorA: [0, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
          contactsEnabled: false,
        });

        const appliedTorque = 2.0; // N*m along +X
        const substeps = 24;
        for (let i = 0; i < substeps; i++) {
          adapter.clearForcesAndTorques();
          adapter.applyEqualOppositeTorquePair({ jointId: 'motor_joint', torque: appliedTorque });
          adapter.stepSubstep();
        }
        adapter.clearForcesAndTorques();

        const sA = adapter.getBodyState('stator');
        const sB = adapter.getBodyState('rotor');
        const jState = adapter.getJointState('motor_joint');

        const elapsed = substeps * DEFAULT_P0_ENGINE_CONFIG.substepDt;
        const expectedOmegaA = (-appliedTorque / iA) * elapsed;
        const expectedOmegaB = (appliedTorque / iB) * elapsed;

        expect(sA.angvel[0]).toBeCloseTo(expectedOmegaA, 4);
        expect(sB.angvel[0]).toBeCloseTo(expectedOmegaB, 4);

        // Total angular momentum L = I_A * omega_A + I_B * omega_B must be 0
        const totalLx = iA * sA.angvel[0] + iB * sB.angvel[0];
        const totalLy = iA * sA.angvel[1] + iB * sB.angvel[1];
        const totalLz = iA * sA.angvel[2] + iB * sB.angvel[2];
        expect(Math.abs(totalLx)).toBeLessThan(1e-5);
        expect(Math.abs(totalLy)).toBeLessThan(1e-5);
        expect(Math.abs(totalLz)).toBeLessThan(1e-5);

        // Joint state reflects positive relative velocity and positive relative angle
        expect(jState.velocity).toBeCloseTo(expectedOmegaB - expectedOmegaA, 4);
        expect(jState.position).toBeGreaterThan(0);
      } finally {
        adapter.dispose();
      }
    });

    it('supports explicit bodyA/bodyB + worldAxis torque pair overload', () => {
      const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
      try {
        adapter.createBody({
          id: 'a',
          type: 'dynamic',
          explicitMassProperties: {
            mass: 1,
            centerOfMass: [0, 0, 0],
            principalAngularInertia: [1, 1, 1],
            angularInertiaLocalFrame: [0, 0, 0, 1],
          },
        });
        adapter.createBody({
          id: 'b',
          type: 'dynamic',
          explicitMassProperties: {
            mass: 1,
            centerOfMass: [0, 0, 0],
            principalAngularInertia: [1, 1, 1],
            angularInertiaLocalFrame: [0, 0, 0, 1],
          },
        });

        adapter.applyEqualOppositeTorquePair({
          bodyA: 'a',
          bodyB: 'b',
          worldAxis: [0, 2, 0], // non-unit axis should be normalized
          torque: 3.0,
        });
        adapter.stepSubstep();

        const sA = adapter.getBodyState('a');
        const sB = adapter.getBodyState('b');
        expect(sA.angvel[1]).toBeCloseTo(-sB.angvel[1], 6);
        expect(sB.angvel[1]).toBeGreaterThan(0);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('passive brake and contact events', () => {
    it('decelerates a spinning revolute rotor toward zero without reversing direction', () => {
      const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
      try {
        adapter.createBody({ id: 'base', type: 'fixed' });
        adapter.createBody({
          id: 'wheel',
          type: 'dynamic',
          angvel: [15, 0, 0],
          canSleep: false,
          explicitMassProperties: {
            mass: 1.0,
            centerOfMass: [0, 0, 0],
            principalAngularInertia: [0.05, 0.05, 0.05],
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
        });

        adapter.setPassiveBrake('axle', 2.0, 50.0);
        for (let i = 0; i < 120; i++) {
          adapter.stepSubstep();
          const omega = adapter.getJointState('axle').velocity;
          // Passive brake must never reverse direction into negative angular velocity
          expect(omega).toBeGreaterThanOrEqual(-1e-4);
        }

        const finalVel = adapter.getJointState('axle').velocity;
        expect(Math.abs(finalVel)).toBeLessThan(0.05);

        // Clearing passive brake allows torque to spin freely again
        adapter.clearPassiveBrake('axle');
        adapter.applyEqualOppositeTorquePair({ jointId: 'axle', torque: 1.0 });
        adapter.stepOuterTick();
        expect(adapter.getJointState('axle').velocity).toBeGreaterThan(0.1);
      } finally {
        adapter.dispose();
      }
    });

    it('captures collision contact events via EventQueue across substeps', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'floor', type: 'fixed', translation: [0, -0.5, 0] });
        adapter.createCollider({
          id: 'floor_col',
          bodyId: 'floor',
          shape: { kind: 'box', halfExtents: [5, 0.5, 5] },
          frictionMu: 0.85,
          activeEvents: 'collision',
        });

        adapter.createBody({ id: 'box', type: 'dynamic', translation: [0, 0.2, 0] });
        adapter.createCollider({
          id: 'box_col',
          bodyId: 'box',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          frictionMu: 0.5,
          density: 1000,
          activeEvents: 'collision',
        });

        let sawStart = false;
        for (let i = 0; i < 40; i++) {
          adapter.stepOuterTick();
          const events = adapter.drainContactEvents();
          for (const ev of events) {
            if (ev.kind === 'collision' && ev.started) {
              const pair = [ev.colliderA, ev.colliderB].sort();
              expect(pair).toEqual(['box_col', 'floor_col']);
              const bodies = [ev.bodyA, ev.bodyB].sort();
              expect(bodies).toEqual(['box', 'floor']);
              sawStart = true;
            }
          }
          if (sawStart) break;
        }
        expect(sawStart).toBe(true);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('checkpoint save/restore handle validity and bit-exact replay', () => {
    it('re-acquires valid handles, clears unaccepted events, and reproduces exact state', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'ground', type: 'fixed', translation: [0, -0.5, 0] });
        adapter.createCollider({
          id: 'ground_col',
          bodyId: 'ground',
          shape: { kind: 'box', halfExtents: [5, 0.5, 5] },
          frictionMu: 0.85,
          activeEvents: 'collision',
        });

        adapter.createBody({ id: 'chassis', type: 'dynamic', translation: [0, 0.5, 0] });
        adapter.createCollider({
          id: 'chassis_col',
          bodyId: 'chassis',
          shape: { kind: 'box', halfExtents: [0.2, 0.1, 0.3] },
          frictionMu: 0.5,
          density: 1000,
          activeEvents: 'collision',
        });

        adapter.createBody({ id: 'wheel', type: 'dynamic', translation: [0.3, 0.5, 0] });
        adapter.createCollider({
          id: 'wheel_col',
          bodyId: 'wheel',
          shape: { kind: 'cylinderX', halfLength: 0.05, radius: 0.15 },
          frictionMu: 0.95,
          density: 1000,
        });

        adapter.createJoint({
          id: 'axle',
          kind: 'revolute',
          bodyA: 'chassis',
          bodyB: 'wheel',
          anchorA: [0.3, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
        });

        // Advance a few ticks before checkpoint
        for (let i = 0; i < 5; i++) {
          adapter.stepOuterTick();
        }
        adapter.drainContactEvents();

        const checkpoint = adapter.takeCheckpoint();

        // Branch A: apply torque and run 25 outer ticks
        for (let i = 0; i < 25; i++) {
          adapter.clearForcesAndTorques();
          adapter.applyEqualOppositeTorquePair({ jointId: 'axle', torque: -1.2 });
          adapter.stepOuterTick();
        }
        const stateChassisA = adapter.getBodyState('chassis');
        const stateWheelA = adapter.getBodyState('wheel');
        const stateJointA = adapter.getJointState('axle');

        // Mutate world further with an extra body and un-drained contact events
        adapter.createBody({ id: 'ephemeral', type: 'dynamic', translation: [0, 0.05, 0] });
        adapter.createCollider({
          id: 'ephemeral_col',
          bodyId: 'ephemeral',
          shape: { kind: 'sphere', radius: 0.1 },
          frictionMu: 0.5,
          activeEvents: 'collision',
        });
        adapter.stepOuterTick();

        // Restore checkpoint
        adapter.restoreCheckpoint(checkpoint);

        // Verify extra body is gone and all original handles are valid
        expect(adapter.getBodyIds()).toEqual(['ground', 'chassis', 'wheel']);
        expect(adapter.getColliderIds()).toEqual(['ground_col', 'chassis_col', 'wheel_col']);
        expect(adapter.getJointIds()).toEqual(['axle']);
        expect(adapter.getRapierBody('chassis').isValid()).toBe(true);
        expect(adapter.getRapierCollider('wheel_col').isValid()).toBe(true);
        expect(adapter.getRapierJoint('axle').isValid()).toBe(true);

        // Unaccepted trial events from before restore must be cleared
        expect(adapter.drainContactEvents()).toEqual([]);

        // Branch B: repeat identical sequence and verify bit-exact equality
        for (let i = 0; i < 25; i++) {
          adapter.clearForcesAndTorques();
          adapter.applyEqualOppositeTorquePair({ jointId: 'axle', torque: -1.2 });
          adapter.stepOuterTick();
        }
        const stateChassisB = adapter.getBodyState('chassis');
        const stateWheelB = adapter.getBodyState('wheel');
        const stateJointB = adapter.getJointState('axle');

        expect(stateChassisB).toEqual(stateChassisA);
        expect(stateWheelB).toEqual(stateWheelA);
        expect(stateJointB).toEqual(stateJointA);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe('strict NaN/Infinity input rejection and dispose safety', () => {
    it('rejects NaN, Infinity, and invalid numeric inputs across all APIs', () => {
      expect(() => new RapierPhysicsAdapter({ substepDt: Number.NaN })).toThrow(RangeError);
      expect(() => new RapierPhysicsAdapter({ gravity: [0, Number.NEGATIVE_INFINITY, 0] })).toThrow(
        RangeError,
      );

      const adapter = new RapierPhysicsAdapter();
      try {
        expect(() =>
          adapter.createBody({ id: 'bad1', type: 'dynamic', translation: [Number.NaN, 0, 0] }),
        ).toThrow(RangeError);
        expect(() =>
          adapter.createBody({ id: 'bad2', type: 'dynamic', rotation: [0, 0, 0, 0] }),
        ).toThrow(RangeError);
        expect(() =>
          adapter.createBody({
            id: 'bad3',
            type: 'dynamic',
            explicitMassProperties: {
              mass: Number.POSITIVE_INFINITY,
              centerOfMass: [0, 0, 0],
              principalAngularInertia: [1, 1, 1],
              angularInertiaLocalFrame: [0, 0, 0, 1],
            },
          }),
        ).toThrow(RangeError);

        adapter.createBody({ id: 'a', type: 'dynamic' });
        adapter.createBody({ id: 'b', type: 'dynamic' });

        expect(() =>
          adapter.createCollider({
            id: 'bad_col_mu',
            bodyId: 'a',
            shape: { kind: 'sphere', radius: 0.1 },
            frictionMu: Number.NaN,
          }),
        ).toThrow(RangeError);

        expect(() =>
          adapter.createCollider({
            id: 'bad_col_cyl',
            bodyId: 'a',
            shape: { kind: 'cylinderX', halfLength: Number.POSITIVE_INFINITY, radius: 0.1 },
            frictionMu: 0.5,
          }),
        ).toThrow(RangeError);

        expect(() =>
          adapter.createCollider({
            id: 'bad_trimesh',
            bodyId: 'a',
            shape: {
              kind: 'trimesh',
              vertices: new Float32Array([0, 0, 0, 1, 0, 0, 0, Number.NaN, 1]),
              indices: new Uint32Array([0, 1, 2]),
            },
            frictionMu: 0.5,
          }),
        ).toThrow(RangeError);

        expect(() =>
          adapter.createJoint({
            id: 'bad_joint_axis',
            kind: 'revolute',
            bodyA: 'a',
            bodyB: 'b',
            anchorA: [0, 0, 0],
            anchorB: [0, 0, 0],
            axisA: [0, 0, 0],
          }),
        ).toThrow(RangeError);

        adapter.createJoint({
          id: 'good_joint',
          kind: 'revolute',
          bodyA: 'a',
          bodyB: 'b',
          anchorA: [0, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
        });

        expect(() =>
          adapter.applyEqualOppositeTorquePair({ jointId: 'good_joint', torque: Number.NaN }),
        ).toThrow(RangeError);
        expect(() => adapter.setPassiveBrake('good_joint', Number.POSITIVE_INFINITY, 10)).toThrow(
          RangeError,
        );
        expect(() => adapter.addForce('a', [0, Number.NaN, 0])).toThrow(RangeError);
      } finally {
        adapter.dispose();
      }
    });

    it('disposes cleanly, is idempotent, and rejects post-dispose operations', () => {
      const adapter = new RapierPhysicsAdapter();
      adapter.createBody({ id: 'b', type: 'dynamic' });
      expect(adapter.isDisposed()).toBe(false);

      adapter.dispose();
      expect(adapter.isDisposed()).toBe(true);
      // Second dispose must be a safe no-op
      expect(() => adapter.dispose()).not.toThrow();

      expect(() => adapter.stepSubstep()).toThrow(/disposed/i);
      expect(() => adapter.getBodyState('b')).toThrow(/disposed/i);
      expect(() => adapter.takeCheckpoint()).toThrow(/disposed/i);
    });
  });

  describe('cross-review regression suite (WASM leak, atomic restore, substep events, batch torque, wakeUp, immutability)', () => {
    it('survives 100 consecutive restoreCheckpoint cycles with zero use-after-free and exact determinism', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'floor', type: 'fixed', translation: [0, -0.5, 0] });
        adapter.createCollider({
          id: 'floor_col',
          bodyId: 'floor',
          shape: { kind: 'box', halfExtents: [5, 0.5, 5] },
          frictionMu: 0.85,
        });
        adapter.createBody({ id: 'ball', type: 'dynamic', translation: [0, 1.0, 0] });
        adapter.createCollider({
          id: 'ball_col',
          bodyId: 'ball',
          shape: { kind: 'sphere', radius: 0.15 },
          frictionMu: 0.95,
          density: 1000,
        });

        const cp = adapter.takeCheckpoint();
        adapter.stepOuterTick();
        const refState = adapter.getBodyState('ball');

        for (let i = 0; i < 100; i++) {
          adapter.restoreCheckpoint(cp);
          adapter.stepOuterTick();
        }
        expect(adapter.getBodyState('ball')).toEqual(refState);
      } finally {
        adapter.dispose();
      }
    });

    it('keeps live world intact on failed restoreCheckpoint (atomic exception safety)', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'b1', type: 'dynamic', translation: [0, 2, 0] });
        adapter.createCollider({
          id: 'c1',
          bodyId: 'b1',
          shape: { kind: 'sphere', radius: 0.1 },
          frictionMu: 0.5,
          density: 1000,
        });
        adapter.stepOuterTick();
        const cp = adapter.takeCheckpoint();
        const posBefore = adapter.getBodyState('b1').translation[1];

        // Tamper metadata with mismatched body count
        const badCp = {
          ...cp,
          metadata: {
            ...(cp.metadata as Record<string, unknown>),
            bodyRecords: [],
          },
        };
        expect(() => adapter.restoreCheckpoint(badCp)).toThrow(/body count mismatch/i);

        // Live world and handles must still be intact and usable
        expect(adapter.getRapierBody('b1').isValid()).toBe(true);
        expect(adapter.getBodyState('b1').translation[1]).toBe(posBefore);
        adapter.stepOuterTick();
        expect(adapter.getBodyState('b1').translation[1]).toBeLessThan(posBefore);
      } finally {
        adapter.dispose();
      }
    });

    it('preserves accepted substep-0 contact events while discarding unaccepted substep-1 trial events on restore', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'floor', type: 'fixed', translation: [0, -0.5, 0] });
        adapter.createCollider({
          id: 'floor_col',
          bodyId: 'floor',
          shape: { kind: 'box', halfExtents: [5, 0.5, 5] },
          frictionMu: 0.85,
          activeEvents: 'collision',
        });

        // Box A is already touching/entering floor on substep 0
        adapter.createBody({ id: 'boxA', type: 'dynamic', translation: [-1, 0.099, 0] });
        adapter.createCollider({
          id: 'col_z_boxA',
          bodyId: 'boxA',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          frictionMu: 0.5,
          density: 1000,
          activeEvents: 'collision',
        });

        // Box B is slightly higher so it won't touch until after substep 0
        adapter.createBody({ id: 'boxB', type: 'dynamic', translation: [1, 0.12, 0] });
        adapter.createCollider({
          id: 'col_a_boxB',
          bodyId: 'boxB',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          frictionMu: 0.5,
          density: 1000,
          activeEvents: 'collision',
        });

        // Accepted substep 0: boxA contacts floor
        adapter.stepSubstep();
        const cpAfterSubstep0 = adapter.takeCheckpoint();

        // Unaccepted trial: advance until boxB also hits floor
        for (let i = 0; i < 30; i++) {
          adapter.stepSubstep();
        }

        // Rollback to end of accepted substep 0
        adapter.restoreCheckpoint(cpAfterSubstep0);
        const drained = adapter.drainContactEvents();

        // Must contain boxA-floor event (canonicalized colliderA <= colliderB) and NOT boxB
        expect(drained.length).toBeGreaterThanOrEqual(1);
        const hasBoxA = drained.some(
          (e) => e.kind === 'collision' && e.colliderA === 'col_z_boxA' && e.colliderB === 'floor_col',
        );
        const hasBoxB = drained.some(
          (e) => e.kind === 'collision' && (e.colliderA === 'col_a_boxB' || e.colliderB === 'col_a_boxB'),
        );
        expect(hasBoxA).toBe(true);
        expect(hasBoxB).toBe(false);
      } finally {
        adapter.dispose();
      }
    });

    it('aggregates applyEqualOppositeTorquePairs deterministically regardless of request order and avoids -0', () => {
      const runBatch = (reverseOrder: boolean) => {
        const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
        try {
          adapter.createBody({
            id: 'chassis',
            type: 'dynamic',
            canSleep: false,
            explicitMassProperties: {
              mass: 5,
              centerOfMass: [0, 0, 0],
              principalAngularInertia: [2, 2, 2],
              angularInertiaLocalFrame: [0, 0, 0, 1],
            },
          });
          adapter.createBody({
            id: 'wheelL',
            type: 'dynamic',
            canSleep: false,
            explicitMassProperties: {
              mass: 1,
              centerOfMass: [0, 0, 0],
              principalAngularInertia: [0.5, 0.5, 0.5],
              angularInertiaLocalFrame: [0, 0, 0, 1],
            },
          });
          adapter.createBody({
            id: 'wheelR',
            type: 'dynamic',
            canSleep: false,
            explicitMassProperties: {
              mass: 1,
              centerOfMass: [0, 0, 0],
              principalAngularInertia: [0.5, 0.5, 0.5],
              angularInertiaLocalFrame: [0, 0, 0, 1],
            },
          });
          adapter.createJoint({
            id: 'jL',
            kind: 'revolute',
            bodyA: 'chassis',
            bodyB: 'wheelL',
            anchorA: [0, 0, 0],
            anchorB: [0, 0, 0],
            axisA: [1, 0, 0],
            contactsEnabled: false,
          });
          adapter.createJoint({
            id: 'jR',
            kind: 'revolute',
            bodyA: 'chassis',
            bodyB: 'wheelR',
            anchorA: [0, 0, 0],
            anchorB: [0, 0, 0],
            axisA: [1, 0, 0],
            contactsEnabled: false,
          });

          const reqs = [
            { jointId: 'jL', torque: 1.5 },
            { jointId: 'jR', torque: 0.75 },
          ];
          if (reverseOrder) reqs.reverse();
          adapter.applyEqualOppositeTorquePairs(reqs);

          const tChassis = adapter.getRapierBody('chassis').userTorque();
          expect(Object.is(tChassis.y, -0)).toBe(false);
          expect(Object.is(tChassis.z, -0)).toBe(false);
          expect(tChassis.x).toBeCloseTo(-2.25, 6);

          adapter.stepSubstep();
          return {
            chassis: adapter.getBodyState('chassis'),
            wheelL: adapter.getBodyState('wheelL'),
            wheelR: adapter.getBodyState('wheelR'),
          };
        } finally {
          adapter.dispose();
        }
      };

      const resA = runBatch(false);
      const resB = runBatch(true);
      expect(resA).toEqual(resB);

      // Total angular momentum along X conserved: 2*wC + 0.5*wL + 0.5*wR === 0
      const totalLx =
        2 * resA.chassis.angvel[0] + 0.5 * resA.wheelL.angvel[0] + 0.5 * resA.wheelR.angvel[0];
      expect(Math.abs(totalLx)).toBeLessThan(1e-5);
    });

    it('wakes sleeping dynamic bodies on setPassiveBrake and clearPassiveBrake', () => {
      const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
      try {
        adapter.createBody({ id: 'base', type: 'fixed' });
        adapter.createBody({ id: 'rotor', type: 'dynamic', canSleep: true });
        adapter.createJoint({
          id: 'axle',
          kind: 'revolute',
          bodyA: 'base',
          bodyB: 'rotor',
          anchorA: [0, 0, 0],
          anchorB: [0, 0, 0],
          axisA: [1, 0, 0],
        });

        const rb = adapter.getRapierBody('rotor');
        rb.sleep();
        expect(rb.isSleeping()).toBe(true);
        adapter.setPassiveBrake('axle', 1.0, 10.0);
        expect(rb.isSleeping()).toBe(false);

        rb.sleep();
        expect(rb.isSleeping()).toBe(true);
        adapter.clearPassiveBrake('axle');
        expect(rb.isSleeping()).toBe(false);
      } finally {
        adapter.dispose();
      }
    });

    it('returns frozen ID arrays and frozen checkpoint metadata to prevent caller mutation', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'b', type: 'fixed' });
        adapter.createCollider({
          id: 'c',
          bodyId: 'b',
          shape: { kind: 'sphere', radius: 0.1 },
          frictionMu: 0.5,
        });

        const bodyIds = adapter.getBodyIds();
        const colliderIds = adapter.getColliderIds();
        const jointIds = adapter.getJointIds();
        expect(Object.isFrozen(bodyIds)).toBe(true);
        expect(Object.isFrozen(colliderIds)).toBe(true);
        expect(Object.isFrozen(jointIds)).toBe(true);

        const cp = adapter.takeCheckpoint();
        expect(Object.isFrozen(cp)).toBe(true);
        expect(Object.isFrozen(cp.metadata)).toBe(true);
      } finally {
        adapter.dispose();
      }
    });
  });

    it('rejects zero or negative principalAngularInertia (strict positive-definite check)', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        expect(() =>
          adapter.createBody({
            id: 'zero_inertia',
            type: 'dynamic',
            explicitMassProperties: {
              mass: 1,
              centerOfMass: [0, 0, 0],
              principalAngularInertia: [0, 1, 1],
              angularInertiaLocalFrame: [0, 0, 0, 1],
            },
          }),
        ).toThrow(RangeError);
        expect(() =>
          adapter.createBody({
            id: 'neg_inertia',
            type: 'dynamic',
            explicitMassProperties: {
              mass: 1,
              centerOfMass: [0, 0, 0],
              principalAngularInertia: [1, -0.01, 1],
              angularInertiaLocalFrame: [0, 0, 0, 1],
            },
          }),
        ).toThrow(RangeError);
      } finally {
        adapter.dispose();
      }
    });

    it('totally orders multiple contactForce events for the same collider pair across substeps', () => {
      const adapter = new RapierPhysicsAdapter();
      try {
        adapter.createBody({ id: 'floor', type: 'fixed', translation: [0, -0.5, 0] });
        adapter.createCollider({
          id: 'floor_col',
          bodyId: 'floor',
          shape: { kind: 'box', halfExtents: [5, 0.5, 5] },
          frictionMu: 0.85,
          activeEvents: 'contactForce',
          contactForceEventThreshold: 0,
        });
        adapter.createBody({ id: 'cube', type: 'dynamic', translation: [0, 0.101, 0] });
        adapter.createCollider({
          id: 'cube_col',
          bodyId: 'cube',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          frictionMu: 0.5,
          density: 1000,
          activeEvents: 'contactForce',
          contactForceEventThreshold: 0,
        });

        // Accumulate multiple substeps before draining so same-pair contactForce events coexist
        for (let i = 0; i < 6; i++) {
          adapter.stepSubstep();
        }
        const events = adapter.drainContactEvents().filter((e) => e.kind === 'contactForce');
        expect(events.length).toBeGreaterThanOrEqual(2);
        for (let i = 1; i < events.length; i++) {
          const prev = events[i - 1]!;
          const curr = events[i]!;
          if (prev.kind === 'contactForce' && curr.kind === 'contactForce') {
            expect(prev.totalForceMagnitude).toBeLessThanOrEqual(curr.totalForceMagnitude);
          }
        }
      } finally {
        adapter.dispose();
      }
    });
});

describe('Specialist #9 Integration Controls (RL-004, RL-005, RL-020, RL-056, RL-057, PR7-04)', () => {
  it('RL-004: restoreCheckpoint rejects a checkpoint with mismatched gravity', () => {
    const a1 = new RapierPhysicsAdapter({ gravity: [0, -9.80665, 0] });
    const a2 = new RapierPhysicsAdapter({ gravity: [0, -9.5, 0] });
    try {
      a1.createBody({ id: 'b', type: 'dynamic', translation: [0, 2, 0] });
      a1.createCollider({ id: 'c', bodyId: 'b', shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] }, frictionMu: 0.5 });
      const cp = a1.takeCheckpoint();

      expect(() => a2.restoreCheckpoint(cp)).toThrow();
    } finally {
      a1.dispose();
      a2.dispose();
    }
  });

  it('RL-005: createJoint limited revolute joint enforces limits (<= 0.02 rad past stop)', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({ id: 'base', type: 'fixed', translation: [0, 0, 0] });
      adapter.createBody({
        id: 'rotor',
        type: 'dynamic',
        translation: [0.2, 0, 0],
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
        explicitMassProperties: {
          mass: 1.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [0.01, 0.02, 0.02],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'rotor_col',
        bodyId: 'rotor',
        shape: { kind: 'box', halfExtents: [0.2, 0.05, 0.05] },
        frictionMu: 0.5,
        density: 0,
      });

      const maxRad = 0.4;
      adapter.createJoint({
        id: 'rev',
        kind: 'revolute',
        bodyA: 'base',
        bodyB: 'rotor',
        anchorA: [0, 0, 0],
        anchorB: [-0.2, 0, 0],
        axisA: [0, 0, 1],
        limits: [-maxRad, maxRad],
        contactsEnabled: false,
      });

      const raw = adapter.getRapierJoint('rev') as RAPIER.RevoluteImpulseJoint;
      expect(raw.limitsEnabled()).toBe(true);

      for (let i = 0; i < 240; i++) {
        adapter.clearForcesAndTorques();
        adapter.addTorque('rotor', [0, 0, 1.5]);
        adapter.stepSubstep();
      }
      const js = adapter.getJointState('rev');
      expect(js.position).toBeLessThanOrEqual(maxRad + 0.02);
    } finally {
      adapter.dispose();
    }
  });

  it('RL-056: mutating checkpoint.worldBytes externally does NOT corrupt restoreCheckpoint', () => {
    const adapter = new RapierPhysicsAdapter();
    try {
      adapter.createBody({ id: 'b', type: 'dynamic', translation: [0, 5, 0], canSleep: false });
      adapter.createCollider({ id: 'c', bodyId: 'b', shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] }, frictionMu: 0.5 });

      const cp = adapter.takeCheckpoint();
      const yAtCheckpoint = adapter.getBodyState('b').translation[1];

      // Step forward so state diverges
      for (let i = 0; i < 20; i++) {
        adapter.stepSubstep();
      }
      expect(adapter.getBodyState('b').translation[1]).not.toBeCloseTo(yAtCheckpoint, 3);

      // Zero-fill exposed worldBytes buffer (must not corrupt restoreCheckpoint)
      cp.worldBytes.fill(0);

      // Restore must still succeed cleanly with the original uncorrupted snapshot
      adapter.restoreCheckpoint(cp);
      expect(adapter.getBodyState('b').translation[1]).toBeCloseTo(yAtCheckpoint, 6);
    } finally {
      adapter.dispose();
    }
  });

  it('RL-057: foreign adapter checkpoint is rejected by restoreCheckpoint', () => {
    const a1 = new RapierPhysicsAdapter();
    const a2 = new RapierPhysicsAdapter();
    try {
      a1.createBody({ id: 'b', type: 'dynamic', translation: [0, 2, 0] });
      a1.createCollider({ id: 'c', bodyId: 'b', shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] }, frictionMu: 0.5 });
      const foreignCp = a1.takeCheckpoint();

      expect(() => a2.restoreCheckpoint(foreignCp)).toThrow();
    } finally {
      a1.dispose();
      a2.dispose();
    }
  });

  it('RL-020: setBodyPose updates kinematic body translation and rotation', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({ id: 'kin', type: 'kinematic', translation: [0, 0, 0] });
      adapter.createCollider({ id: 'kin_col', bodyId: 'kin', shape: { kind: 'box', halfExtents: [0.2, 0.2, 0.2] }, frictionMu: 0.5 });

      const adapterWithSetPose = adapter as RapierPhysicsAdapter & {
        setBodyPose?: (
          bodyId: string,
          translation: [number, number, number],
          rotation?: [number, number, number, number],
        ) => void;
      };
      expect(typeof adapterWithSetPose.setBodyPose).toBe('function');

      const halfAng = Math.PI / 4;
      const targetRot: [number, number, number, number] = [0, Math.sin(halfAng), 0, Math.cos(halfAng)];
      adapterWithSetPose.setBodyPose!('kin', [1.5, 2.0, -0.5], targetRot);
      adapter.stepSubstep();

      const st = adapter.getBodyState('kin');
      expect(st.translation[0]).toBeCloseTo(1.5, 5);
      expect(st.translation[1]).toBeCloseTo(2.0, 5);
      expect(st.translation[2]).toBeCloseTo(-0.5, 5);
      expect(Math.abs(st.rotation[1] - targetRot[1])).toBeLessThan(1e-5);
      expect(Math.abs(st.rotation[3] - targetRot[3])).toBeLessThan(1e-5);
    } finally {
      adapter.dispose();
    }
  });

  it('Red-Team PR7-04: getJointState().position is strictly in [-pi, pi) (never +pi)', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({ id: 'base', type: 'fixed', translation: [0, 0, 0], rotation: [0, 0, 0, 1] });
      // Exact 180-degree rotation around Z: q = [0, 0, 1, 0]
      adapter.createBody({
        id: 'arm_pi',
        type: 'dynamic',
        translation: [0, 0, 0],
        rotation: [0, 0, 1, 0],
        canSleep: false,
      });
      adapter.createJoint({
        id: 'rev_pi',
        kind: 'revolute',
        bodyA: 'base',
        bodyB: 'arm_pi',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axisA: [0, 0, 1],
      });

      const js = adapter.getJointState('rev_pi');
      expect(Number.isFinite(js.position)).toBe(true);
      expect(js.position).toBeGreaterThanOrEqual(-Math.PI);
      expect(js.position).toBeLessThan(Math.PI);
    } finally {
      adapter.dispose();
    }
  });
});

describe('Phase 3 Round-1 Regression Controls (R1-01, R1-02, R1-03)', () => {
  it('R1-01: setBodyPose propagates dynamic/fixed body pose to colliders immediately without stepping', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({ id: 'dyn', type: 'dynamic', translation: [0, 0, 0] });
      adapter.createCollider({
        id: 'dyn_col',
        bodyId: 'dyn',
        shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
        localTranslation: [0.25, 0, 0],
        frictionMu: 0.5,
      });

      const colBefore = adapter.getRapierCollider('dyn_col').translation();
      expect(colBefore.x).toBeCloseTo(0.25, 6);
      expect(colBefore.y).toBeCloseTo(0, 6);
      expect(colBefore.z).toBeCloseTo(0, 6);

      // Update dynamic body pose WITHOUT calling stepSubstep()
      adapter.setBodyPose('dyn', { translation: [3.0, -1.5, 2.25] });

      const colAfter = adapter.getRapierCollider('dyn_col').translation();
      expect(colAfter.x).toBeCloseTo(3.25, 5);
      expect(colAfter.y).toBeCloseTo(-1.5, 5);
      expect(colAfter.z).toBeCloseTo(2.25, 5);
    } finally {
      adapter.dispose();
    }
  });

  it('R1-02: breakDoubleDegenerateInertia separates chained-pair inertia [1, 1-4e-6, 1-8e-6] while preserving trace and preventing axis swap', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      const iExp: [number, number, number] = [1.0, 1.0 - 4e-6, 1.0 - 8e-6];
      const expectedTrace = iExp[0] + iExp[1] + iExp[2];

      adapter.createBody({
        id: 'chained_wheel',
        type: 'dynamic',
        explicitMassProperties: {
          mass: 1.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: iExp,
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'chained_col',
        bodyId: 'chained_wheel',
        shape: { kind: 'cylinderX', halfLength: 0.05, radius: 0.15 },
        frictionMu: 0.95,
      });

      const st = adapter.getBodyState('chained_wheel');
      const p = [...st.principalInertia].sort((a, b) => a - b);
      const maxComp = p[2]!;
      // Minimum pairwise spacing >= 6.5e-6 * maxComp (7e-6 target in f32)
      expect(p[1]! - p[0]!).toBeGreaterThanOrEqual(6.5e-6 * maxComp);
      expect(p[2]! - p[1]!).toBeGreaterThanOrEqual(6.5e-6 * maxComp);
      // Trace preserved within f32 precision
      const actualTrace = st.principalInertia[0] + st.principalInertia[1] + st.principalInertia[2];
      expect(Math.abs(actualTrace - expectedTrace)).toBeLessThan(1e-5);

      // Reconstruct 3x3 inertia tensor and verify relFrob <= 1e-5 (no 90-deg axis swap)
      const [qx, qy, qz, qw] = st.inertiaFrame;
      const xx = qx * qx, yy = qy * qy, zz = qz * qz;
      const xy = qx * qy, xz = qx * qz, yz = qy * qz;
      const wx = qw * qx, wy = qw * qy, wz = qw * qz;
      const R = [
        [1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy)],
        [2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx)],
        [2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy)],
      ];
      const diag = st.principalInertia;
      let diff2 = 0;
      let norm2 = 0;
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          const actual =
            R[i]![0]! * diag[0] * R[j]![0]! +
            R[i]![1]! * diag[1] * R[j]![1]! +
            R[i]![2]! * diag[2] * R[j]![2]!;
          const target = i === j ? iExp[i]! : 0;
          diff2 += (actual - target) ** 2;
          norm2 += target * target;
        }
      }
      const relFrob = Math.sqrt(diff2) / Math.sqrt(norm2);
      expect(relFrob).toBeLessThanOrEqual(1e-5);
    } finally {
      adapter.dispose();
    }
  });

  it('R1-03: restoreCheckpoint rejects duplicate or unknown IDs in bodyOrder/colliderOrder/jointOrder', () => {
    const adapter = new RapierPhysicsAdapter();
    try {
      adapter.createBody({ id: 'b1', type: 'dynamic', translation: [0, 2, 0] });
      adapter.createBody({ id: 'b2', type: 'dynamic', translation: [1, 2, 0] });
      adapter.createCollider({
        id: 'c1',
        bodyId: 'b1',
        shape: { kind: 'sphere', radius: 0.1 },
        frictionMu: 0.5,
      });
      adapter.createCollider({
        id: 'c2',
        bodyId: 'b2',
        shape: { kind: 'sphere', radius: 0.1 },
        frictionMu: 0.5,
      });
      adapter.createJoint({
        id: 'j1',
        kind: 'revolute',
        bodyA: 'b1',
        bodyB: 'b2',
        anchorA: [0.5, 0, 0],
        anchorB: [-0.5, 0, 0],
        axisA: [1, 0, 0],
      });

      const cp = adapter.takeCheckpoint();
      const meta = cp.metadata as Record<string, unknown>;

      // Duplicate ID in bodyOrder (same length as bodyRecords)
      const dupBodyCp = {
        ...cp,
        metadata: { ...meta, bodyOrder: ['b1', 'b1'] },
      };
      expect(() => adapter.restoreCheckpoint(dupBodyCp)).toThrow(/body bijection violation/i);

      // Duplicate ID in colliderOrder
      const dupColliderCp = {
        ...cp,
        metadata: { ...meta, colliderOrder: ['c1', 'c1'] },
      };
      expect(() => adapter.restoreCheckpoint(dupColliderCp)).toThrow(/collider bijection violation/i);

      // Unknown ID in jointOrder (same length as jointRecords)
      const unknownJointCp = {
        ...cp,
        metadata: { ...meta, jointOrder: ['ghost_joint'] },
      };
      expect(() => adapter.restoreCheckpoint(unknownJointCp)).toThrow(/joint bijection violation/i);

      // Live world must remain completely intact
      expect(adapter.getBodyIds()).toEqual(['b1', 'b2']);
      expect(adapter.getColliderIds()).toEqual(['c1', 'c2']);
      expect(adapter.getJointIds()).toEqual(['j1']);
    } finally {
      adapter.dispose();
    }
  });
});
