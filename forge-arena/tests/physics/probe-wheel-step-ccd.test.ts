import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';

const G = 9.80665;
const DT = 1 / 240;
const SOLVER_ITERATIONS = 8;
const RESTITUTION = 0.05;

const MU_RUBBER = 0.95;
const MU_ASPHALT = 0.85;
const MU_ROCK = 0.75;
const MU_METAL = 0.35;

describe('P0 Probe (Section 2.1): Wheel rolling, 0.08m step contact, CCD, and 5-tier stack stability', () => {
  it('1. rolls a +X cylinder wheel smoothly on flat asphalt with no-slip kinematics', () => {
    const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
    world.timestep = DT;
    world.numSolverIterations = SOLVER_ITERATIONS;
    world.maxCcdSubsteps = 2;

    try {
      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const groundCollider = world.createCollider(
        RAPIER.ColliderDesc.cuboid(5.0, 0.25, 10.0)
          .setTranslation(0, -0.25, -5.0)
          .setFriction(Math.sqrt(MU_ASPHALT))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(RESTITUTION)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        ground,
      );

      // W210 wheel: R=0.21m, width=0.11m, mass=1.80kg
      const R = 0.21;
      const halfW = 0.055;
      const cylToX = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };

      const wheel = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, R, 0)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      const wheelCollider = world.createCollider(
        RAPIER.ColliderDesc.cylinder(halfW, R)
          .setRotation(cylToX)
          .setMass(1.8)
          .setFriction(Math.sqrt(MU_RUBBER))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(RESTITUTION)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        wheel,
      );

      for (let i = 0; i < 60; i++) world.step();

      let maxAbsVy = 0;
      let maxHeightErr = 0;
      let maxSlipSpeed = 0;
      let contactSteps = 0;
      const driveTorque = -1.5; // N*m around +X -> accelerates in -Z

      for (let i = 0; i < 480; i++) {
        wheel.resetTorques(true);
        wheel.addTorque({ x: driveTorque, y: 0, z: 0 }, true);
        world.step();

        const p = wheel.translation();
        const v = wheel.linvel();
        const w = wheel.angvel();
        maxAbsVy = Math.max(maxAbsVy, Math.abs(v.y));
        maxHeightErr = Math.max(maxHeightErr, Math.abs(p.y - R));
        const contactSlip = Math.abs(v.z - w.x * R);
        maxSlipSpeed = Math.max(maxSlipSpeed, contactSlip);

        world.contactPair(wheelCollider, groundCollider, (m) => {
          if (m.numContacts() > 0) contactSteps++;
        });
      }

      const finalP = wheel.translation();
      const finalV = wheel.linvel();
      const finalW = wheel.angvel();
      const expectedAccel = Math.abs(driveTorque) / (1.5 * 1.8 * R);
      const expectedDist = 0.5 * expectedAccel * 2.0 * 2.0;
      const finalSlip = Math.abs(finalV.z - finalW.x * R);

      console.log(
        `[Probe-1 Flat Roll] finalS=${(-finalP.z).toFixed(3)}m (ana=${expectedDist.toFixed(3)}m), ` +
          `finalVz=${finalV.z.toFixed(3)}m/s, finalWx*R=${(finalW.x * R).toFixed(3)}m/s, ` +
          `finalSlip=${finalSlip.toExponential(3)}m/s, maxSlip=${maxSlipSpeed.toExponential(3)}m/s, ` +
          `max|vy|=${maxAbsVy.toExponential(3)}m/s, maxHeightErr=${maxHeightErr.toExponential(3)}m, contactSteps=${contactSteps}`,
      );

      expect(Math.abs(-finalP.z - expectedDist) / expectedDist).toBeLessThan(0.02);
      expect(finalSlip).toBeLessThan(0.05);
      expect(maxSlipSpeed).toBeLessThan(0.2);
      expect(maxAbsVy).toBeLessThan(0.1);
      expect(maxHeightErr).toBeLessThan(0.005);
      expect(contactSteps).toBe(480);
    } finally {
      world.free();
    }
  });

  it('2. approaches, contacts, and climbs a 0.08m practice-01 rock step without tunneling', () => {
    const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
    world.timestep = DT;
    world.numSolverIterations = SOLVER_ITERATIONS;
    world.maxCcdSubsteps = 2;

    try {
      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(5.0, 0.25, 10.0)
          .setTranslation(0, -0.25, -5.0)
          .setFriction(Math.sqrt(MU_ASPHALT))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(RESTITUTION)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        ground,
      );

      // practice-01 step: width 4m, depth 0.6m, height 0.08m, rock, centered at s=2.5m (z=-2.5)
      const stepH = 0.08;
      const stepDepth = 0.6;
      const stepS = 2.5;
      const stepCollider = world.createCollider(
        RAPIER.ColliderDesc.cuboid(2.0, stepH / 2, stepDepth / 2)
          .setTranslation(0, stepH / 2, -stepS)
          .setFriction(Math.sqrt(MU_ROCK))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(RESTITUTION)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        ground,
      );

      const R = 0.21;
      const halfW = 0.055;
      const cylToX = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
      const wheel = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, R, -0.5)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      const wheelCollider = world.createCollider(
        RAPIER.ColliderDesc.cylinder(halfW, R)
          .setRotation(cylToX)
          .setMass(1.8)
          .setFriction(Math.sqrt(MU_RUBBER))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(RESTITUTION)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        wheel,
      );

      for (let i = 0; i < 60; i++) world.step();

      let stepContactSteps = 0;
      let firstContactS = Number.NaN;
      let maxY = 0;
      let climbedOnTop = false;
      const driveTorque = -2.5;

      for (let i = 0; i < 720; i++) {
        wheel.resetTorques(true);
        wheel.addTorque({ x: driveTorque, y: 0, z: 0 }, true);
        world.step();

        const p = wheel.translation();
        const s = -p.z;
        if (p.y > maxY) maxY = p.y;
        if (s >= stepS - stepDepth / 2 && s <= stepS + stepDepth / 2 && p.y >= R + stepH - 0.01) {
          climbedOnTop = true;
        }

        world.contactPair(wheelCollider, stepCollider, (manifold) => {
          if (manifold.numContacts() > 0) {
            stepContactSteps++;
            if (Number.isNaN(firstContactS)) firstContactS = s;
          }
        });
      }

      const finalS = -wheel.translation().z;
      console.log(
        `[Probe-2 0.08m Step] firstContactS=${firstContactS.toFixed(3)}m (step front=${(stepS - stepDepth / 2).toFixed(2)}m), ` +
          `contactSteps=${stepContactSteps}, maxY=${maxY.toFixed(4)}m (expected >=${(R + stepH).toFixed(3)}m), ` +
          `climbedOnTop=${climbedOnTop}, finalS=${finalS.toFixed(3)}m`,
      );

      expect(stepContactSteps).toBeGreaterThan(0);
      expect(climbedOnTop).toBe(true);
      expect(maxY).toBeGreaterThanOrEqual(R + stepH - 0.005);
      expect(finalS).toBeGreaterThan(stepS + stepDepth / 2 + 0.5);
    } finally {
      world.free();
    }
  });

  it('3. CCD controlled experiment: verifies maxCcdSubsteps gating and tunneling prevention', () => {
    function runCcdTrial(opts: {
      ccdEnabled: boolean;
      maxCcdSubsteps: number;
      speed: number;
      plateZ: number;
      plateHalfZ: number;
    }) {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      world.timestep = DT;
      world.numSolverIterations = SOLVER_ITERATIONS;
      world.maxCcdSubsteps = opts.maxCcdSubsteps;

      try {
        const plateBody = world.createRigidBody(
          RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, opts.plateZ),
        );
        const plateCollider = world.createCollider(
          RAPIER.ColliderDesc.cuboid(2.0, 2.0, opts.plateHalfZ)
            .setRestitution(RESTITUTION)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          plateBody,
        );

        const projR = 0.015;
        const proj = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(0, 0, 0)
            .setLinvel(0, 0, -opts.speed)
            .setLinearDamping(0)
            .setAngularDamping(0)
            .setCanSleep(false)
            .setCcdEnabled(opts.ccdEnabled),
        );
        const projCollider = world.createCollider(
          RAPIER.ColliderDesc.ball(projR)
            .setMass(0.1)
            .setRestitution(RESTITUTION)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          proj,
        );

        let minZ = 0;
        let hitCount = 0;
        for (let i = 1; i <= 20; i++) {
          world.step();
          const z = proj.translation().z;
          if (z < minZ) minZ = z;
          world.contactPair(projCollider, plateCollider, (m) => {
            if (m.numContacts() > 0) hitCount++;
          });
        }

        return {
          finalZ: proj.translation().z,
          finalVz: proj.linvel().z,
          minZ,
          hitCount,
          tunneled: minZ < opts.plateZ - opts.plateHalfZ - projR,
          isCcd: proj.isCcdEnabled(),
        };
      } finally {
        world.free();
      }
    }

    // (A) 200 m/s (0.833 m/step) vs 10mm plate @ z=-1.20m:
    //   - maxCcdSubsteps=0 tunnels EVEN WHEN setCcdEnabled(true)
    //   - maxCcdSubsteps=2 stops the projectile cleanly
    const v200Sub0CcdOff = runCcdTrial({ ccdEnabled: false, maxCcdSubsteps: 0, speed: 200, plateZ: -1.20, plateHalfZ: 0.005 });
    const v200Sub0CcdOn = runCcdTrial({ ccdEnabled: true, maxCcdSubsteps: 0, speed: 200, plateZ: -1.20, plateHalfZ: 0.005 });
    const v200Sub2CcdOff = runCcdTrial({ ccdEnabled: false, maxCcdSubsteps: 2, speed: 200, plateZ: -1.20, plateHalfZ: 0.005 });
    const v200Sub2CcdOn = runCcdTrial({ ccdEnabled: true, maxCcdSubsteps: 2, speed: 200, plateZ: -1.20, plateHalfZ: 0.005 });

    // (B) 500 m/s (2.083 m/step) vs 10mm plate @ z=-1.20m:
    //   - maxCcdSubsteps=1 is insufficient and tunnels (negative control for substep count)
    //   - maxCcdSubsteps=2 catches and reflects the projectile
    const v500Sub1CcdOn = runCcdTrial({ ccdEnabled: true, maxCcdSubsteps: 1, speed: 500, plateZ: -1.20, plateHalfZ: 0.005 });
    const v500Sub2CcdOff = runCcdTrial({ ccdEnabled: false, maxCcdSubsteps: 2, speed: 500, plateZ: -1.20, plateHalfZ: 0.005 });
    const v500Sub2CcdOn = runCcdTrial({ ccdEnabled: true, maxCcdSubsteps: 2, speed: 500, plateZ: -1.20, plateHalfZ: 0.005 });

    console.log(
      `[Probe-3 CCD (10mm plate@z=-1.20m, r=0.015m)]\n` +
        `  200m/s maxSub=0 ccd=false: minZ=${v200Sub0CcdOff.minZ.toFixed(4)}m, hits=${v200Sub0CcdOff.hitCount}, tunneled=${v200Sub0CcdOff.tunneled}\n` +
        `  200m/s maxSub=0 ccd=true : minZ=${v200Sub0CcdOn.minZ.toFixed(4)}m, hits=${v200Sub0CcdOn.hitCount}, tunneled=${v200Sub0CcdOn.tunneled}\n` +
        `  200m/s maxSub=2 ccd=false: minZ=${v200Sub2CcdOff.minZ.toFixed(4)}m, hits=${v200Sub2CcdOff.hitCount}, tunneled=${v200Sub2CcdOff.tunneled}\n` +
        `  200m/s maxSub=2 ccd=true : minZ=${v200Sub2CcdOn.minZ.toFixed(4)}m, hits=${v200Sub2CcdOn.hitCount}, tunneled=${v200Sub2CcdOn.tunneled}\n` +
        `  500m/s maxSub=1 ccd=true : minZ=${v500Sub1CcdOn.minZ.toFixed(4)}m, hits=${v500Sub1CcdOn.hitCount}, tunneled=${v500Sub1CcdOn.tunneled}\n` +
        `  500m/s maxSub=2 ccd=false: minZ=${v500Sub2CcdOff.minZ.toFixed(4)}m, hits=${v500Sub2CcdOff.hitCount}, tunneled=${v500Sub2CcdOff.tunneled}\n` +
        `  500m/s maxSub=2 ccd=true : minZ=${v500Sub2CcdOn.minZ.toFixed(4)}m, hits=${v500Sub2CcdOn.hitCount}, tunneled=${v500Sub2CcdOn.tunneled}`,
    );

    // Negative controls:
    // 1) maxCcdSubsteps=0 tunnels cleanly even with setCcdEnabled(true)
    expect(v200Sub0CcdOff.tunneled).toBe(true);
    expect(v200Sub0CcdOff.hitCount).toBe(0);
    expect(v200Sub0CcdOn.tunneled).toBe(true);
    expect(v200Sub0CcdOn.hitCount).toBe(0);

    // 2) At 500 m/s, maxCcdSubsteps=1 tunnels past the plate, whereas maxCcdSubsteps=2 prevents tunneling
    expect(v500Sub1CcdOn.tunneled).toBe(true);
    expect(v500Sub2CcdOn.tunneled).toBe(false);
    expect(v500Sub2CcdOn.finalVz).toBeGreaterThan(0);

    // Positive verification at 200 m/s with competition config (maxCcdSubsteps=2, setCcdEnabled(true))
    expect(v200Sub2CcdOn.tunneled).toBe(false);
    expect(v200Sub2CcdOn.hitCount).toBeGreaterThan(0);
    expect(v200Sub2CcdOn.finalVz).toBeGreaterThan(0);
    expect(v200Sub2CcdOn.finalZ).toBeGreaterThan(-1.20);

    // Documented Rapier 0.21.0 quirk: when maxCcdSubsteps >= 1, ccdEnabled=false behaves identically to ccdEnabled=true
    expect(v200Sub2CcdOff.minZ).toBe(v200Sub2CcdOn.minZ);
    expect(v500Sub2CcdOff.minZ).toBe(v500Sub2CcdOn.minZ);
  });

  it('4. maintains long-term stability for a 5-tier stack of boxes over 10 seconds (2400 substeps)', () => {
    const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
    world.timestep = DT;
    world.numSolverIterations = SOLVER_ITERATIONS;
    world.maxCcdSubsteps = 2;

    try {
      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(5.0, 0.25, 5.0)
          .setTranslation(0, -0.25, 0)
          .setFriction(Math.sqrt(MU_ASPHALT))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(RESTITUTION),
        ground,
      );

      const boxH = 0.2;
      const boxW = 0.3;
      const boxes: RAPIER.RigidBody[] = [];

      for (let i = 0; i < 5; i++) {
        const y0 = boxH * (i + 0.5);
        const body = world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(0, y0, 0)
            .setLinearDamping(0)
            .setAngularDamping(0)
            .setCanSleep(false),
        );
        world.createCollider(
          RAPIER.ColliderDesc.cuboid(boxW / 2, boxH / 2, boxW / 2)
            .setMass(1.0)
            .setFriction(Math.sqrt(MU_METAL))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(RESTITUTION),
          body,
        );
        boxes.push(body);
      }

      const totalSteps = Math.round(10.0 / DT); // 2400 steps
      const finalSecStart = totalSteps - Math.round(1.0 / DT);
      let maxLinSpeedFinalSec = 0;
      let maxAngSpeedFinalSec = 0;
      let maxHorizDrift = 0;

      for (let step = 1; step <= totalSteps; step++) {
        world.step();
        for (const b of boxes) {
          const p = b.translation();
          const drift = Math.hypot(p.x, p.z);
          if (drift > maxHorizDrift) maxHorizDrift = drift;

          if (step >= finalSecStart) {
            const v = b.linvel();
            const w = b.angvel();
            maxLinSpeedFinalSec = Math.max(maxLinSpeedFinalSec, Math.hypot(v.x, v.y, v.z));
            maxAngSpeedFinalSec = Math.max(maxAngSpeedFinalSec, Math.hypot(w.x, w.y, w.z));
          }
        }
      }

      const finalYs = boxes.map((b) => b.translation().y);
      const expectedTopY = boxH * 4.5; // 0.90m
      const topY = finalYs[4] ?? Number.NaN;
      const topSag = expectedTopY - topY;

      console.log(
        `[Probe-4 5-Tier Stack (10s / 2400 steps)] finalYs=[${finalYs.map((y) => y.toFixed(5)).join(', ')}]\n` +
          `  topSag=${(topSag * 1000).toFixed(3)}mm, maxHorizDrift=${(maxHorizDrift * 1000).toFixed(4)}mm, ` +
          `finalSecMaxLinV=${maxLinSpeedFinalSec.toExponential(3)}m/s, finalSecMaxAngV=${maxAngSpeedFinalSec.toExponential(3)}rad/s`,
      );

      for (const y of finalYs) {
        expect(Number.isFinite(y)).toBe(true);
      }
      for (let i = 1; i < 5; i++) {
        expect((finalYs[i] ?? 0) - (finalYs[i - 1] ?? 0)).toBeGreaterThan(boxH * 0.95);
      }
      expect(Math.abs(topSag)).toBeLessThan(0.015);
      expect(maxHorizDrift).toBeLessThan(0.005);
      expect(maxLinSpeedFinalSec).toBeLessThan(0.01);
      expect(maxAngSpeedFinalSec).toBeLessThan(0.05);
    } finally {
      world.free();
    }
  });
  it('5. prevents tunneling on high-speed CCD bullet-to-bullet head-on contact and conserves linear momentum', () => {
    function runBulletToBullet(opts: {
      maxCcdSubsteps: number;
      ccdEnabled: boolean;
      softCcdPrediction: number;
    }) {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      world.timestep = DT;
      world.numSolverIterations = SOLVER_ITERATIONS;
      world.maxCcdSubsteps = opts.maxCcdSubsteps;

      try {
        const radius = 0.02; // 40 mm diameter
        const massA = 0.5;
        const massB = 0.5;
        const vInit = 100; // 200 m/s relative closing speed -> 0.833 m/substep (~20.8 diameters/substep)
        const restitution = 0.9;

        const descA = RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(-1.03, 0, 0)
          .setLinvel(vInit, 0, 0)
          .setCcdEnabled(opts.ccdEnabled)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false);
        const descB = RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(1.0, 0, 0)
          .setLinvel(-vInit, 0, 0)
          .setCcdEnabled(opts.ccdEnabled)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false);

        if (opts.softCcdPrediction > 0) {
          descA.setSoftCcdPrediction(opts.softCcdPrediction);
          descB.setSoftCcdPrediction(opts.softCcdPrediction);
        }

        const bodyA = world.createRigidBody(descA);
        const colA = world.createCollider(
          RAPIER.ColliderDesc.ball(radius)
            .setMass(massA)
            .setFriction(0)
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(restitution)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          bodyA,
        );

        const bodyB = world.createRigidBody(descB);
        const colB = world.createCollider(
          RAPIER.ColliderDesc.ball(radius)
            .setMass(massB)
            .setFriction(0)
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(restitution)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          bodyB,
        );

        const p0 = massA * vInit + massB * -vInit;
        let hitCount = 0;
        let crossedThrough = false;
        let maxMomentumErr = 0;

        for (let step = 1; step <= 20; step++) {
          world.step();
          const xA = bodyA.translation().x;
          const xB = bodyB.translation().x;
          if (xA > xB) crossedThrough = true;

          const vA = bodyA.linvel().x;
          const vB = bodyB.linvel().x;
          const pNow = massA * vA + massB * vB;
          const pErr = Math.abs(pNow - p0);
          if (pErr > maxMomentumErr) maxMomentumErr = pErr;

          world.contactPair(colA, colB, (m) => {
            if (m.numContacts() > 0) hitCount++;
          });
        }

        return {
          finalXA: bodyA.translation().x,
          finalXB: bodyB.translation().x,
          finalVA: bodyA.linvel().x,
          finalVB: bodyB.linvel().x,
          hitCount,
          crossedThrough,
          maxMomentumErr,
        };
      } finally {
        world.free();
      }
    }

    // Negative controls: without softCcdPrediction, dynamic-vs-dynamic 200 m/s spheres tunnel in Rapier 0.21
    const noCcd = runBulletToBullet({ maxCcdSubsteps: 0, ccdEnabled: false, softCcdPrediction: 0 });
    const hardCcdOnly = runBulletToBullet({ maxCcdSubsteps: 2, ccdEnabled: true, softCcdPrediction: 0 });
    // Positive verification: speculative CCD (softCcdPrediction >= half-step displacement) catches 200 m/s head-on impact
    const specCcd = runBulletToBullet({ maxCcdSubsteps: 2, ccdEnabled: true, softCcdPrediction: 0.5 });

    console.log(
      `[Probe-5 CCD Bullet-to-Bullet (200 m/s closing, d=40mm)]\n` +
        `  maxSub=0 pred=0  : crossed=${noCcd.crossedThrough}, hits=${noCcd.hitCount}, vA=${noCcd.finalVA.toFixed(2)}, vB=${noCcd.finalVB.toFixed(2)}\n` +
        `  maxSub=2 pred=0  : crossed=${hardCcdOnly.crossedThrough}, hits=${hardCcdOnly.hitCount}, vA=${hardCcdOnly.finalVA.toFixed(2)}, vB=${hardCcdOnly.finalVB.toFixed(2)}\n` +
        `  maxSub=2 pred=0.5: crossed=${specCcd.crossedThrough}, hits=${specCcd.hitCount}, vA=${specCcd.finalVA.toFixed(2)}, vB=${specCcd.finalVB.toFixed(2)}, maxPErr=${specCcd.maxMomentumErr.toExponential(3)}`,
    );

    // Negative control: discrete stepping tunnels straight through
    expect(noCcd.crossedThrough).toBe(true);
    expect(noCcd.hitCount).toBe(0);
    expect(noCcd.finalVA).toBeGreaterThan(95);
    expect(noCcd.finalVB).toBeLessThan(-95);

    // Documented Rapier 0.21 dynamic-vs-dynamic CCD behavior: hard CCD alone without softCcdPrediction tunnels at 200 m/s
    expect(hardCcdOnly.crossedThrough).toBe(true);

    // Positive verification: speculative CCD prevents tunneling, rebounds with e=0.9 (-90/+90 m/s), and conserves momentum
    expect(specCcd.crossedThrough).toBe(false);
    expect(specCcd.hitCount).toBeGreaterThan(0);
    expect(specCcd.finalVA).toBeCloseTo(-90.0, 1);
    expect(specCcd.finalVB).toBeCloseTo(90.0, 1);
    expect(specCcd.finalXA).toBeLessThan(specCcd.finalXB);
    expect(specCcd.maxMomentumErr).toBeLessThan(1e-3);
  });
});
