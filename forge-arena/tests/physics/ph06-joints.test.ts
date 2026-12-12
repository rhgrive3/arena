import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';
import {
  boxInertia,
  composeCompositeMassProperties,
  quatConjugate,
  quatMultiply,
  quatRotateVec3,
  vec3Add,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type Quat,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

const G_STANDARD = 9.80665;
const DT = 1 / 240; // Section 6.1 internal substep candidate
const SOLVER_ITERS = 8; // Section 6.1 solver iterations candidate

const MAX_ANCHOR_DRIFT_M = 0.002; // 2 mm
const MAX_LIMIT_ANGLE_OVERSHOOT_RAD = 0.02; // 0.02 rad
const MAX_LIMIT_LINEAR_OVERSHOOT_M = 0.002; // 2 mm

function worldAnchor(body: RAPIER.RigidBody, localAnchor: ReadonlyVec3): Vec3 {
  const t = body.translation();
  const r = body.rotation();
  const rotated = quatRotateVec3([r.x, r.y, r.z, r.w], localAnchor);
  return vec3Add([t.x, t.y, t.z], rotated);
}

function worldAxis(body: RAPIER.RigidBody, localAxis: ReadonlyVec3): Vec3 {
  const r = body.rotation();
  return quatRotateVec3([r.x, r.y, r.z, r.w], localAxis);
}

function relativeQuat(a: RAPIER.RigidBody, b: RAPIER.RigidBody): Quat {
  const ra = a.rotation();
  const rb = b.rotation();
  const qa: Quat = [ra.x, ra.y, ra.z, ra.w];
  const qb: Quat = [rb.x, rb.y, rb.z, rb.w];
  return quatMultiply(quatConjugate(qa), qb);
}

/** Signed twist angle around `axis` in [-pi, pi], invariant to q vs -q sign flip. */
function relativeTwistAroundAxis(qRel: Quat, axis: ReadonlyVec3): number {
  const sign = qRel[3] < 0 ? -1 : 1;
  const proj = sign * (qRel[0] * axis[0] + qRel[1] * axis[1] + qRel[2] * axis[2]);
  const w = sign * qRel[3];
  return 2 * Math.atan2(proj, w);
}

function relativeRotationAngle(qRel: Quat): number {
  const wClamped = Math.min(1, Math.max(-1, Math.abs(qRel[3])));
  return 2 * Math.acos(wClamped);
}

describe('PH06: Hinge (continuous & limited) and Prismatic Slider Constraints', () => {
  it('continuous hinge maintains anchor drift <= 2mm and axis alignment under gravity and torque', () => {
    const world = new RAPIER.World({ x: 0, y: -G_STANDARD, z: 0 });
    try {
      world.timestep = DT;
      world.numSolverIterations = SOLVER_ITERS;

      // Base at x=-0.10 (half-x=0.05 => [-0.15, -0.05]); arm at x=+0.05 (half-x=0.04 => [+0.01, +0.09])
      // Non-overlapping colliders along the +X axle, sharing hinge anchor at world (0, 2.0, 0).
      const base = world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setTranslation(-0.1, 2.0, 0),
      );
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.05, 0.1, 0.1).setDensity(0), base);

      const armMass = 1.5;
      const armSize: Vec3 = [0.08, 0.08, 0.4];
      const armProps = composeCompositeMassProperties([
        {
          mass: armMass,
          position: [0, 0, 0],
          inertia: boxInertia(armMass, armSize[0], armSize[1], armSize[2]),
        },
      ]);

      const arm = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0.05, 2.0, -0.2)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(armSize[0] / 2, armSize[1] / 2, armSize[2] / 2).setDensity(0),
        arm,
      );
      arm.setAdditionalMassProperties(
        armProps.mass,
        { x: 0, y: 0, z: 0 },
        {
          x: armProps.principalInertia[0],
          y: armProps.principalInertia[1],
          z: armProps.principalInertia[2],
        },
        {
          x: armProps.principalAxesQuat[0],
          y: armProps.principalAxesQuat[1],
          z: armProps.principalAxesQuat[2],
          w: armProps.principalAxesQuat[3],
        },
        true,
      );
      arm.recomputeMassPropertiesFromColliders();

      const anchorA: Vec3 = [0.1, 0, 0];
      const anchorB: Vec3 = [-0.05, 0, 0.2];
      const axis: Vec3 = [1, 0, 0];

      const jointData = RAPIER.JointData.revolute(
        { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
        { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
        { x: axis[0], y: axis[1], z: axis[2] },
      );
      world.createImpulseJoint(jointData, base, arm, true);

      let maxAnchorDrift = 0;
      let maxAxisTiltRad = 0;
      let totalAbsAngle = 0;
      let prevAngle = 0;

      const totalSteps = 480; // 2.0s at 240Hz
      for (let i = 0; i < totalSteps; i++) {
        arm.resetTorques(true);
        const torqueX = i < 240 ? 2.5 : -2.5;
        arm.addTorque({ x: torqueX, y: 0, z: 0 }, true);
        world.step();

        const wA = worldAnchor(base, anchorA);
        const wB = worldAnchor(arm, anchorB);
        const drift = vec3Norm(vec3Sub(wB, wA));
        maxAnchorDrift = Math.max(maxAnchorDrift, drift);

        const axA = worldAxis(base, axis);
        const axB = worldAxis(arm, axis);
        const dot = Math.min(1, Math.max(-1, vec3Dot(axA, axB)));
        const tilt = Math.acos(dot);
        maxAxisTiltRad = Math.max(maxAxisTiltRad, tilt);

        const angle = relativeTwistAroundAxis(relativeQuat(base, arm), axis);
        let dAngle = angle - prevAngle;
        if (dAngle > Math.PI) dAngle -= 2 * Math.PI;
        if (dAngle < -Math.PI) dAngle += 2 * Math.PI;
        totalAbsAngle += Math.abs(dAngle);
        prevAngle = angle;
      }

      console.info(
        `[PH06 Continuous Hinge] maxAnchorDrift=${(maxAnchorDrift * 1000).toFixed(4)}mm (<=2mm), ` +
          `maxAxisTilt=${maxAxisTiltRad.toExponential(2)}rad, totalTravel=${totalAbsAngle.toFixed(2)}rad`,
      );

      expect(maxAnchorDrift).toBeLessThanOrEqual(MAX_ANCHOR_DRIFT_M);
      expect(maxAxisTiltRad).toBeLessThanOrEqual(MAX_LIMIT_ANGLE_OVERSHOOT_RAD);
      expect(totalAbsAngle).toBeGreaterThan(2.0);
    } finally {
      world.free();
    }
  });

  it('limited hinge enforces [-0.5, +0.5] rad limits within 0.02 rad and anchor drift <= 2mm', () => {
    const world = new RAPIER.World({ x: 0, y: -G_STANDARD, z: 0 });
    try {
      world.timestep = DT;
      world.numSolverIterations = SOLVER_ITERS;

      const base = world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setTranslation(-0.1, 2.0, 0),
      );
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.05, 0.1, 0.1).setDensity(0), base);

      const armMass = 1.5;
      const armSize: Vec3 = [0.08, 0.08, 0.4];
      const armProps = composeCompositeMassProperties([
        {
          mass: armMass,
          position: [0, 0, 0],
          inertia: boxInertia(armMass, armSize[0], armSize[1], armSize[2]),
        },
      ]);

      const arm = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0.05, 2.0, -0.2)
          .setLinearDamping(0)
          .setAngularDamping(0.2)
          .setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(armSize[0] / 2, armSize[1] / 2, armSize[2] / 2).setDensity(0),
        arm,
      );
      arm.setAdditionalMassProperties(
        armProps.mass,
        { x: 0, y: 0, z: 0 },
        {
          x: armProps.principalInertia[0],
          y: armProps.principalInertia[1],
          z: armProps.principalInertia[2],
        },
        {
          x: armProps.principalAxesQuat[0],
          y: armProps.principalAxesQuat[1],
          z: armProps.principalAxesQuat[2],
          w: armProps.principalAxesQuat[3],
        },
        true,
      );
      arm.recomputeMassPropertiesFromColliders();

      const anchorA: Vec3 = [0.1, 0, 0];
      const anchorB: Vec3 = [-0.05, 0, 0.2];
      const axis: Vec3 = [1, 0, 0];
      const limitMin = -0.5;
      const limitMax = 0.5;

      const jointData = RAPIER.JointData.revolute(
        { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
        { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
        { x: axis[0], y: axis[1], z: axis[2] },
      );
      const joint = world.createImpulseJoint(
        jointData,
        base,
        arm,
        true,
      ) as RAPIER.RevoluteImpulseJoint;
      // Rapier 0.21: JointData.revolute ignores jointData.limits; must call setLimits() on joint instance
      joint.setLimits(limitMin, limitMax);
      expect(joint.limitsEnabled()).toBe(true);

      let maxAnchorDrift = 0;
      let maxOvershootRad = 0;
      let minAngleObserved = Infinity;
      let maxAngleObserved = -Infinity;

      const totalSteps = 480; // 1.0s positive torque, 1.0s negative torque
      for (let i = 0; i < totalSteps; i++) {
        arm.resetTorques(true);
        const torqueX = i < 240 ? 5.0 : -5.0;
        arm.addTorque({ x: torqueX, y: 0, z: 0 }, true);
        world.step();

        const wA = worldAnchor(base, anchorA);
        const wB = worldAnchor(arm, anchorB);
        maxAnchorDrift = Math.max(maxAnchorDrift, vec3Norm(vec3Sub(wB, wA)));

        const angle = relativeTwistAroundAxis(relativeQuat(base, arm), axis);
        minAngleObserved = Math.min(minAngleObserved, angle);
        maxAngleObserved = Math.max(maxAngleObserved, angle);

        const overshoot = Math.max(0, angle - limitMax, limitMin - angle);
        maxOvershootRad = Math.max(maxOvershootRad, overshoot);
      }

      console.info(
        `[PH06 Limited Hinge] range=[${minAngleObserved.toFixed(4)}, ${maxAngleObserved.toFixed(4)}]rad, ` +
          `maxOvershoot=${maxOvershootRad.toExponential(3)}rad (<=0.02rad), ` +
          `maxAnchorDrift=${(maxAnchorDrift * 1000).toFixed(4)}mm (<=2mm)`,
      );

      expect(maxAnchorDrift).toBeLessThanOrEqual(MAX_ANCHOR_DRIFT_M);
      expect(maxOvershootRad).toBeLessThanOrEqual(MAX_LIMIT_ANGLE_OVERSHOOT_RAD);
      expect(maxAngleObserved).toBeGreaterThan(limitMax - 0.05);
      expect(minAngleObserved).toBeLessThan(limitMin + 0.05);
    } finally {
      world.free();
    }
  });

  it('limited prismatic slider (S1 +/-0.06m) maintains lateral drift <= 2mm and limit overshoot <= 2mm under axial + lateral gravity load', () => {
    const world = new RAPIER.World({ x: 0, y: -G_STANDARD, z: 0 });
    try {
      world.timestep = DT;
      world.numSolverIterations = SOLVER_ITERS;

      const base = world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setTranslation(0, 1.5, 0),
      );
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(0), base);

      const carriageMass = 2.0;
      const carriageSize: Vec3 = [0.2, 0.15, 0.15];
      const carriageProps = composeCompositeMassProperties([
        {
          mass: carriageMass,
          position: [0, 0, 0],
          inertia: boxInertia(carriageMass, carriageSize[0], carriageSize[1], carriageSize[2]),
        },
      ]);

      const carriage = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0.3, 1.5, 0)
          .setLinearDamping(0.5)
          .setAngularDamping(0.5)
          .setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(
          carriageSize[0] / 2,
          carriageSize[1] / 2,
          carriageSize[2] / 2,
        ).setDensity(0),
        carriage,
      );
      carriage.setAdditionalMassProperties(
        carriageProps.mass,
        { x: 0, y: 0, z: 0 },
        {
          x: carriageProps.principalInertia[0],
          y: carriageProps.principalInertia[1],
          z: carriageProps.principalInertia[2],
        },
        {
          x: carriageProps.principalAxesQuat[0],
          y: carriageProps.principalAxesQuat[1],
          z: carriageProps.principalAxesQuat[2],
          w: carriageProps.principalAxesQuat[3],
        },
        true,
      );
      carriage.recomputeMassPropertiesFromColliders();

      // Horizontal +X slide axis so gravity (~19.61N along -Y) creates continuous lateral load
      const anchorA: Vec3 = [0.3, 0, 0];
      const anchorB: Vec3 = [0, 0, 0];
      const axis: Vec3 = [1, 0, 0];
      const limitMin = -0.06;
      const limitMax = 0.06;

      const jointData = RAPIER.JointData.prismatic(
        { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
        { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
        { x: axis[0], y: axis[1], z: axis[2] },
      );
      jointData.limitsEnabled = true;
      jointData.limits = [limitMin, limitMax];
      const joint = world.createImpulseJoint(
        jointData,
        base,
        carriage,
        true,
      ) as RAPIER.PrismaticImpulseJoint;
      expect(joint.limitsEnabled()).toBe(true);

      let maxLateralDrift = 0;
      let maxRotDriftRad = 0;
      let maxLimitOvershoot = 0;
      let minSlideObserved = Infinity;
      let maxSlideObserved = -Infinity;

      const totalSteps = 360; // 0.75s +30N, 0.75s -30N
      for (let i = 0; i < totalSteps; i++) {
        carriage.resetForces(true);
        const fx = i < 180 ? 30.0 : -30.0;
        carriage.addForce({ x: fx, y: 0, z: 0 }, true);
        world.step();

        const wA = worldAnchor(base, anchorA);
        const wB = worldAnchor(carriage, anchorB);
        const delta = vec3Sub(wB, wA);
        const axW = worldAxis(base, axis);

        const slidePos = vec3Dot(delta, axW);
        const lateralVec = vec3Sub(delta, vec3Scale(axW, slidePos));
        const lateralDrift = vec3Norm(lateralVec);

        maxLateralDrift = Math.max(maxLateralDrift, lateralDrift);
        maxRotDriftRad = Math.max(maxRotDriftRad, relativeRotationAngle(relativeQuat(base, carriage)));

        minSlideObserved = Math.min(minSlideObserved, slidePos);
        maxSlideObserved = Math.max(maxSlideObserved, slidePos);

        const overshoot = Math.max(0, slidePos - limitMax, limitMin - slidePos);
        maxLimitOvershoot = Math.max(maxLimitOvershoot, overshoot);
      }

      console.info(
        `[PH06 Limited Slider] range=[${(minSlideObserved * 1000).toFixed(2)}, ${(maxSlideObserved * 1000).toFixed(2)}]mm, ` +
          `maxOvershoot=${(maxLimitOvershoot * 1000).toFixed(4)}mm (<=2mm), ` +
          `maxLateralDrift=${(maxLateralDrift * 1000).toFixed(4)}mm (<=2mm), ` +
          `maxRotDrift=${maxRotDriftRad.toExponential(2)}rad`,
      );

      expect(maxLateralDrift).toBeLessThanOrEqual(MAX_ANCHOR_DRIFT_M);
      expect(maxRotDriftRad).toBeLessThanOrEqual(MAX_LIMIT_ANGLE_OVERSHOOT_RAD);
      expect(maxLimitOvershoot).toBeLessThanOrEqual(MAX_LIMIT_LINEAR_OVERSHOOT_M);
      expect(maxSlideObserved).toBeGreaterThan(limitMax - 0.005);
      expect(minSlideObserved).toBeLessThan(limitMin + 0.005);
    } finally {
      world.free();
    }
  });
});

describe('PH06: RapierPhysicsAdapter-backed limited joints & NEG-10 unlimited control (PR7-01, RL-005)', () => {
  it('enforces revolute joint limits (limitsEnabled() === true, stop violation <= 0.02 rad)', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({ id: 'base', type: 'fixed', translation: [0, 0, 0] });
      adapter.createBody({
        id: 'arm',
        type: 'dynamic',
        translation: [0.25, 0, 0],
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
        id: 'arm_col',
        bodyId: 'arm',
        shape: { kind: 'box', halfExtents: [0.25, 0.05, 0.05] },
        frictionMu: 0.5,
        density: 0,
      });

      const limitMax = 0.5;
      adapter.createJoint({
        id: 'hinge',
        kind: 'revolute',
        bodyA: 'base',
        bodyB: 'arm',
        anchorA: [0, 0, 0],
        anchorB: [-0.25, 0, 0],
        axisA: [0, 0, 1],
        limits: [-limitMax, limitMax],
        contactsEnabled: false,
      });

      const rawJoint = adapter.getRapierJoint('hinge') as RAPIER.RevoluteImpulseJoint;
      expect(rawJoint.limitsEnabled()).toBe(true);

      for (let i = 0; i < 240; i++) {
        adapter.clearForcesAndTorques();
        adapter.addTorque('arm', [0, 0, 1.5]);
        adapter.stepSubstep();
      }

      const js = adapter.getJointState('hinge');
      expect(js.position).toBeLessThanOrEqual(limitMax + 0.02);
      expect(js.position).toBeGreaterThanOrEqual(-limitMax - 0.02);
      expect(js.anchorError).toBeLessThanOrEqual(0.002);
    } finally {
      adapter.dispose();
    }
  });

  it('enforces prismatic joint limits (limitsEnabled() === true, stop violation <= 2 mm)', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({ id: 'rail', type: 'fixed', translation: [0, 0, 0] });
      adapter.createBody({
        id: 'carriage',
        type: 'dynamic',
        translation: [0, 0, 0],
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
        explicitMassProperties: {
          mass: 1.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [0.01, 0.01, 0.01],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'car_col',
        bodyId: 'carriage',
        shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
        frictionMu: 0.5,
        density: 0,
      });

      const limitMax = 0.2;
      adapter.createJoint({
        id: 'slider',
        kind: 'prismatic',
        bodyA: 'rail',
        bodyB: 'carriage',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axis: [1, 0, 0],
        limits: [-limitMax, limitMax],
        contactsEnabled: false,
      });

      const rawJoint = adapter.getRapierJoint('slider') as RAPIER.PrismaticImpulseJoint;
      expect(rawJoint.limitsEnabled()).toBe(true);

      for (let i = 0; i < 240; i++) {
        adapter.clearForcesAndTorques();
        adapter.addForce('carriage', [10.0, 0, 0]);
        adapter.stepSubstep();
      }

      const js = adapter.getJointState('slider');
      expect(js.position).toBeLessThanOrEqual(limitMax + 0.002);
      expect(js.position).toBeGreaterThanOrEqual(-limitMax - 0.002);
      expect(js.anchorError).toBeLessThanOrEqual(0.002);
    } finally {
      adapter.dispose();
    }
  });

  it('NEG-10: unlimited revolute joint under identical torque MUST exceed 0.5 + 0.02 rad stop check', () => {
    const adapter = new RapierPhysicsAdapter({ gravity: [0, 0, 0] });
    try {
      adapter.createBody({ id: 'base', type: 'fixed', translation: [0, 0, 0] });
      adapter.createBody({
        id: 'arm',
        type: 'dynamic',
        translation: [0.25, 0, 0],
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
        id: 'arm_col',
        bodyId: 'arm',
        shape: { kind: 'box', halfExtents: [0.25, 0.05, 0.05] },
        frictionMu: 0.5,
        density: 0,
      });

      adapter.createJoint({
        id: 'hinge_unlimited',
        kind: 'revolute',
        bodyA: 'base',
        bodyB: 'arm',
        anchorA: [0, 0, 0],
        anchorB: [-0.25, 0, 0],
        axisA: [0, 0, 1],
        limits: null,
        contactsEnabled: false,
      });

      let maxAbsAngle = 0;
      for (let i = 0; i < 60; i++) {
        adapter.clearForcesAndTorques();
        adapter.addTorque('arm', [0, 0, 1.5]);
        adapter.stepSubstep();
        maxAbsAngle = Math.max(maxAbsAngle, Math.abs(adapter.getJointState('hinge_unlimited').position));
      }

      // Must clearly exceed 0.5 + 0.02 rad under the same torque
      expect(maxAbsAngle).toBeGreaterThan(0.5 + 0.02);
    } finally {
      adapter.dispose();
    }
  });
});
