import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';

const G = 9.80665;
const DT = 1 / 240;
const SOLVER_ITERATIONS = 8;
const RESTITUTION = 0.05;

const MATERIALS = {
  rubber: 0.95,
  asphalt: 0.85,
  metal: 0.35,
  rock: 0.75,
  polymer: 0.30,
  wet: 0.35,
} as const;

interface SlopeTestResult {
  slopeDeg: number;
  muPair: number;
  atanMuDeg: number;
  displacementAfterSettle: number;
  totalDisplacement: number;
  finalSlopeSpeed: number;
  measuredAccel: number;
  theoryAccel: number;
  accelRelError: number | null;
}

function runSlopeSimulation(
  muBlock: number,
  muSlope: number,
  slopeDeg: number,
  options?: {
    useDirectAverage?: boolean;
    settleSeconds?: number;
    observeSeconds?: number;
  },
): SlopeTestResult {
  const settleSeconds = options?.settleSeconds ?? 0.25;
  const observeSeconds = options?.observeSeconds ?? 2.0;
  const muPair = Math.sqrt(muBlock * muSlope);
  const atanMuDeg = (Math.atan(muPair) * 180) / Math.PI;
  const theta = (slopeDeg * Math.PI) / 180;

  // Rotation around +X by +theta:
  // local +Y (surface normal) -> (0, cos(theta), sin(theta))
  // local +Z (down-slope)     -> (0, -sin(theta), cos(theta))
  const rot = { x: Math.sin(theta / 2), y: 0, z: 0, w: Math.cos(theta / 2) };
  const normalY = Math.cos(theta);
  const normalZ = Math.sin(theta);
  const downY = -Math.sin(theta);
  const downZ = Math.cos(theta);

  const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
  world.timestep = DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  world.maxCcdSubsteps = 2;

  try {
    const slopeHalfThickness = 0.25;
    const slopeBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed()
        .setTranslation(0, -slopeHalfThickness * normalY, -slopeHalfThickness * normalZ)
        .setRotation(rot),
    );
    const slopeColliderDesc = RAPIER.ColliderDesc.cuboid(5.0, slopeHalfThickness, 40.0)
      .setRestitution(RESTITUTION)
      .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average);

    if (options?.useDirectAverage) {
      slopeColliderDesc
        .setFriction(muPair)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average);
    } else {
      slopeColliderDesc
        .setFriction(Math.sqrt(muSlope))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply);
    }
    world.createCollider(slopeColliderDesc, slopeBody);

    // Wide, low-profile block (0.30 x 0.08 x 0.30 m) to prevent tipping even at ~44 deg
    const blockHalfH = 0.04;
    const startX = 0;
    const startY = blockHalfH * normalY;
    const startZ = blockHalfH * normalZ;

    const blockBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(startX, startY, startZ)
        .setRotation(rot)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setCanSleep(false),
    );
    const blockColliderDesc = RAPIER.ColliderDesc.cuboid(0.15, blockHalfH, 0.15)
      .setMass(2.0)
      .setRestitution(RESTITUTION)
      .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average);

    if (options?.useDirectAverage) {
      blockColliderDesc
        .setFriction(muPair)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average);
    } else {
      blockColliderDesc
        .setFriction(Math.sqrt(muBlock))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply);
    }
    world.createCollider(blockColliderDesc, blockBody);

    const settleSteps = Math.round(settleSeconds / DT);
    const observeSteps = Math.round(observeSeconds / DT);
    const totalSteps = settleSteps + observeSteps;

    const projectAlongSlope = (p: { x: number; y: number; z: number }) =>
      (p.y - startY) * downY + (p.z - startZ) * downZ;
    const projectSpeedAlongSlope = (v: { x: number; y: number; z: number }) =>
      v.y * downY + v.z * downZ;

    let sAtSettle = 0;
    let vAtWindowStart = 0;
    let vAtWindowEnd = 0;
    const accelStartStep = settleSteps + Math.round(0.25 / DT);
    const accelEndStep = totalSteps;

    for (let step = 1; step <= totalSteps; step++) {
      world.step();
      if (step === settleSteps) {
        sAtSettle = projectAlongSlope(blockBody.translation());
      }
      if (step === accelStartStep) {
        vAtWindowStart = projectSpeedAlongSlope(blockBody.linvel());
      }
      if (step === accelEndStep) {
        vAtWindowEnd = projectSpeedAlongSlope(blockBody.linvel());
      }
    }

    const finalPos = blockBody.translation();
    const finalVel = blockBody.linvel();
    const totalDisplacement = projectAlongSlope(finalPos);
    const displacementAfterSettle = totalDisplacement - sAtSettle;
    const finalSlopeSpeed = projectSpeedAlongSlope(finalVel);

    const accelWindowDuration = (accelEndStep - accelStartStep) * DT;
    const measuredAccel = (vAtWindowEnd - vAtWindowStart) / accelWindowDuration;
    const theoryAccel = Math.max(0, G * (Math.sin(theta) - muPair * Math.cos(theta)));
    const accelRelError =
      theoryAccel > 1e-6 ? Math.abs(measuredAccel - theoryAccel) / theoryAccel : null;

    return {
      slopeDeg,
      muPair,
      atanMuDeg,
      displacementAfterSettle,
      totalDisplacement,
      finalSlopeSpeed,
      measuredAccel,
      theoryAccel,
      accelRelError,
    };
  } finally {
    world.free();
  }
}

describe('PH04: Friction slope static/sliding boundary and kinetic acceleration', () => {
  const pairs = [
    { name: 'rubber on asphalt', block: 'rubber' as const, slope: 'asphalt' as const },
    { name: 'metal on rock', block: 'metal' as const, slope: 'rock' as const },
    { name: 'polymer on wet', block: 'polymer' as const, slope: 'wet' as const },
  ];

  for (const pair of pairs) {
    const muBlock = MATERIALS[pair.block];
    const muSlope = MATERIALS[pair.slope];
    const muPair = Math.sqrt(muBlock * muSlope);
    const atanMuDeg = (Math.atan(muPair) * 180) / Math.PI;

    it(`holds static at atan(mu)-2deg and slides at atan(mu)+2deg for ${pair.name} (mu=${muPair.toFixed(4)})`, () => {
      const staticRes = runSlopeSimulation(muBlock, muSlope, atanMuDeg - 2.0);
      const slideRes = runSlopeSimulation(muBlock, muSlope, atanMuDeg + 2.0);
      const steepRes = runSlopeSimulation(muBlock, muSlope, atanMuDeg + 10.0);

      console.log(
        `[PH04] ${pair.name} (mu=${muPair.toFixed(4)}, atan=${atanMuDeg.toFixed(2)}deg)\n` +
          `  STATIC (${staticRes.slopeDeg.toFixed(2)}deg): dispAfterSettle=${staticRes.displacementAfterSettle.toExponential(3)}m, ` +
          `totalDisp=${staticRes.totalDisplacement.toExponential(3)}m, finalV=${staticRes.finalSlopeSpeed.toExponential(3)}m/s\n` +
          `  SLIDE+2 (${slideRes.slopeDeg.toFixed(2)}deg): dispAfterSettle=${slideRes.displacementAfterSettle.toFixed(4)}m, ` +
          `finalV=${slideRes.finalSlopeSpeed.toFixed(4)}m/s, a_meas=${slideRes.measuredAccel.toFixed(4)} vs a_theory=${slideRes.theoryAccel.toFixed(4)} m/s^2 ` +
          `(relErr=${((slideRes.accelRelError ?? 0) * 100).toFixed(2)}%)\n` +
          `  SLIDE+10 (${steepRes.slopeDeg.toFixed(2)}deg): dispAfterSettle=${steepRes.displacementAfterSettle.toFixed(4)}m, ` +
          `finalV=${steepRes.finalSlopeSpeed.toFixed(4)}m/s, a_meas=${steepRes.measuredAccel.toFixed(4)} vs a_theory=${steepRes.theoryAccel.toFixed(4)} m/s^2 ` +
          `(relErr=${((steepRes.accelRelError ?? 0) * 100).toFixed(2)}%)`,
      );

      // Static boundary: negligible creep/drift after settling
      expect(Math.abs(staticRes.displacementAfterSettle)).toBeLessThan(0.005);
      expect(Math.abs(staticRes.finalSlopeSpeed)).toBeLessThan(0.005);

      // Sliding boundary (+2 deg): clear downward sliding and close match to Coulomb kinetic model
      expect(slideRes.displacementAfterSettle).toBeGreaterThan(0.2);
      expect(slideRes.finalSlopeSpeed).toBeGreaterThan(0.3);
      expect(slideRes.accelRelError!).toBeLessThan(0.05);

      // Steeper angle (+10 deg): tight match to analytical g*(sin(theta) - mu*cos(theta))
      expect(steepRes.accelRelError!).toBeLessThan(0.02);
    });
  }

  it('matches Multiply(sqrt(mu_a), sqrt(mu_b)) identically to direct Average(mu_pair)', () => {
    const muBlock = MATERIALS.rubber;
    const muSlope = MATERIALS.asphalt;
    const muPair = Math.sqrt(muBlock * muSlope);
    const angle = (Math.atan(muPair) * 180) / Math.PI + 5.0;

    const multiplyRes = runSlopeSimulation(muBlock, muSlope, angle, { useDirectAverage: false });
    const averageRes = runSlopeSimulation(muBlock, muSlope, angle, { useDirectAverage: true });

    console.log(
      `[PH04] Combine rule equivalence at ${angle.toFixed(2)}deg: ` +
        `Multiply a=${multiplyRes.measuredAccel.toFixed(6)}, Average a=${averageRes.measuredAccel.toFixed(6)}, ` +
        `diff=${Math.abs(multiplyRes.measuredAccel - averageRes.measuredAccel).toExponential(3)}`,
    );

    expect(Math.abs(multiplyRes.measuredAccel - averageRes.measuredAccel)).toBeLessThan(1e-4);
    expect(Math.abs(multiplyRes.totalDisplacement - averageRes.totalDisplacement)).toBeLessThan(1e-4);
  });
});

describe('PH04: RapierPhysicsAdapter-backed friction slope & full state finiteness (PR7-01, RL-061)', () => {
  const runAdapterSlope = (angleDeg: number) => {
    const adapter = new RapierPhysicsAdapter();
    try {
      const rad = (angleDeg * Math.PI) / 180;
      const qRamp: [number, number, number, number] = [0, 0, Math.sin(-rad / 2), Math.cos(-rad / 2)];
      adapter.createBody({ id: 'ramp', type: 'fixed', translation: [0, 0, 0], rotation: qRamp });
      adapter.createCollider({
        id: 'ramp_col',
        bodyId: 'ramp',
        shape: { kind: 'box', halfExtents: [6.0, 0.25, 2.0] },
        frictionMu: 0.85, // asphalt
        restitution: 0.0,
      });

      const nX = Math.sin(rad);
      const nY = Math.cos(rad);
      const offset = 0.25 + 0.1 + 0.002;
      const startPos: [number, number, number] = [nX * offset, nY * offset, 0];

      adapter.createBody({
        id: 'block',
        type: 'dynamic',
        translation: startPos,
        rotation: qRamp,
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
        explicitMassProperties: {
          mass: 2.0,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [0.02, 0.02, 0.02],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: 'block_col',
        bodyId: 'block',
        shape: { kind: 'box', halfExtents: [0.2, 0.1, 0.2] },
        frictionMu: 0.95, // rubber -> mu_eff = sqrt(0.95*0.85) = 0.8986 (theta_c = 41.94 deg)
        restitution: 0.0,
        density: 0,
      });

      let allFinite = true;
      for (let i = 0; i < 240; i++) {
        adapter.stepSubstep();
        const st = adapter.getBodyState('block');
        const vals = [...st.translation, ...st.rotation, ...st.linvel, ...st.angvel];
        if (!vals.every((v) => Number.isFinite(v))) {
          allFinite = false;
        }
      }

      const endPos = adapter.getBodyState('block').translation;
      const disp = Math.hypot(endPos[0] - startPos[0], endPos[1] - startPos[1], endPos[2] - startPos[2]);
      return { disp, allFinite };
    } finally {
      adapter.dispose();
    }
  };

  it('holds below critical angle (25 deg) and slides above critical angle (50 deg) with finite pose, linvel, and angvel', () => {
    const hold = runAdapterSlope(25);
    const slide = runAdapterSlope(50);
    expect(hold.allFinite).toBe(true);
    expect(slide.allFinite).toBe(true);
    expect(hold.disp).toBeLessThan(0.05);
    expect(slide.disp).toBeGreaterThan(0.3);
  });
});
