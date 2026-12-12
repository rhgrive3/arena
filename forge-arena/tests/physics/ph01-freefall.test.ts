import { describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-deterministic';
import { RapierPhysicsAdapter } from '@forge-arena/physics-rapier';

const G_STANDARD = 9.80665;
const Y0 = 1.0;
const T_MEASURE = 0.3;

interface FreefallSample {
  hz: number;
  dt: number;
  steps: number;
  solverIterations: number;
  t: number;
  y: number;
  vy: number;
  yDiscreteExact: number;
  vyDiscreteExact: number;
  yContinuousExact: number;
  vyContinuousExact: number;
  discretePosErr: number;
  discreteVelErr: number;
  continuousPosErr: number;
  continuousVelErr: number;
  expectedEulerPosErr: number;
}

/**
 * Run 1m freefall for 0.3s in Rapier 0.21 deterministic.
 * Note: Rapier 0.21's TGS Soft solver performs K = numSolverIterations internal
 * semi-implicit Euler substeps of h = dt / K inside each world.step().
 * - With solverIterations = 1: exact 1-substep semi-implicit Euler per world.step(dt).
 * - With solverIterations = K: exact K-substep semi-implicit Euler (h = dt / K).
 */
function runFreefall(hz: number, gravity: number, solverIterations = 1): FreefallSample {
  const dt = 1 / hz;
  const steps = Math.round(T_MEASURE * hz);
  const t = steps * dt;

  const world = new RAPIER.World({ x: 0, y: -gravity, z: 0 });
  try {
    world.timestep = dt;
    world.numSolverIterations = solverIterations;

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(0, Y0, 0)
      .setLinearDamping(0)
      .setAngularDamping(0)
      .setCanSleep(false);
    const body = world.createRigidBody(bodyDesc);

    const colliderDesc = RAPIER.ColliderDesc.cuboid(0.1, 0.1, 0.1).setDensity(1000);
    world.createCollider(colliderDesc, body);

    for (let i = 0; i < steps; i++) {
      world.step();
    }

    const pos = body.translation();
    const vel = body.linvel();

    const h = dt / solverIterations;
    const totalSubsteps = steps * solverIterations;
    const yDiscreteExact = Y0 - (gravity * h * h * totalSubsteps * (totalSubsteps + 1)) / 2;
    const vyDiscreteExact = -gravity * totalSubsteps * h;

    const yContinuousExact = Y0 - 0.5 * gravity * t * t;
    const vyContinuousExact = -gravity * t;

    const discretePosErr = Math.abs(pos.y - yDiscreteExact);
    const discreteVelErr = Math.abs(vel.y - vyDiscreteExact);
    const continuousPosErr = Math.abs(pos.y - yContinuousExact);
    const continuousVelErr = Math.abs(vel.y - vyContinuousExact);
    const expectedEulerPosErr = 0.5 * gravity * t * h;

    return {
      hz,
      dt,
      steps,
      solverIterations,
      t,
      y: pos.y,
      vy: vel.y,
      yDiscreteExact,
      vyDiscreteExact,
      yContinuousExact,
      vyContinuousExact,
      discretePosErr,
      discreteVelErr,
      continuousPosErr,
      continuousVelErr,
      expectedEulerPosErr,
    };
  } finally {
    world.free();
  }
}

function passesPh01Gate(sample: FreefallSample, referenceGravity = G_STANDARD): boolean {
  const h = sample.dt / sample.solverIterations;
  const totalSubsteps = sample.steps * sample.solverIterations;
  const yDiscreteRef = Y0 - (referenceGravity * h * h * totalSubsteps * (totalSubsteps + 1)) / 2;
  const vyContinuousRef = -referenceGravity * sample.t;
  const posErrVsDiscrete = Math.abs(sample.y - yDiscreteRef);
  const velErrVsContinuous = Math.abs(sample.vy - vyContinuousRef);
  return posErrVsDiscrete <= 1e-3 && velErrVsContinuous <= 1e-3;
}

describe('PH01: 1m Freefall (0.3s pre-collision) with Rapier deterministic', () => {
  it('matches semi-implicit Euler discrete analytical solution and exhibits 1st-order convergence across 60/120/240Hz', () => {
    // solverIterations = 1 isolates pure 1-substep semi-implicit Euler per world.step(dt)
    const s60 = runFreefall(60, G_STANDARD, 1);
    const s120 = runFreefall(120, G_STANDARD, 1);
    const s240 = runFreefall(240, G_STANDARD, 1);

    for (const s of [s60, s120, s240]) {
      console.info(
        `[PH01 Semi-Implicit Euler ${s.hz}Hz] y=${s.y.toFixed(6)}m, vy=${s.vy.toFixed(6)}m/s, ` +
          `discretePosErr=${(s.discretePosErr * 1000).toExponential(3)}mm, ` +
          `continuousVelErr=${s.continuousVelErr.toExponential(3)}m/s, ` +
          `continuousPosErr=${(s.continuousPosErr * 100).toFixed(4)}cm (theory ${(s.expectedEulerPosErr * 100).toFixed(4)}cm)`,
      );

      // Must stay well above ground (y=0) at t=0.3s
      expect(s.y).toBeGreaterThan(0.5);

      // Discrete semi-implicit Euler position error <= 1mm (actually float32 precision ~1e-6m)
      expect(s.discretePosErr).toBeLessThanOrEqual(1e-3);
      expect(s.discreteVelErr).toBeLessThanOrEqual(1e-3);

      // Continuous velocity error <= 0.001 m/s
      expect(s.continuousVelErr).toBeLessThanOrEqual(1e-3);

      // Continuous position error matches 0.5 * g * t * dt within 0.01mm
      expect(Math.abs(s.continuousPosErr - s.expectedEulerPosErr)).toBeLessThanOrEqual(1e-5);

      expect(passesPh01Gate(s, G_STANDARD)).toBe(true);
    }

    // Verify 120Hz ≈ 1.226cm and 240Hz ≈ 0.613cm
    expect(s120.continuousPosErr).toBeCloseTo(0.0122583125, 5);
    expect(s240.continuousPosErr).toBeCloseTo(0.00612915625, 5);

    // First-order convergence ratio ≈ 2.0
    const ratio60To120 = s60.continuousPosErr / s120.continuousPosErr;
    const ratio120To240 = s120.continuousPosErr / s240.continuousPosErr;
    console.info(
      `[PH01 Convergence K=1] ratio(60/120)=${ratio60To120.toFixed(6)}, ratio(120/240)=${ratio120To240.toFixed(6)}`,
    );

    expect(ratio60To120).toBeGreaterThan(1.99);
    expect(ratio60To120).toBeLessThan(2.01);
    expect(ratio120To240).toBeGreaterThan(1.99);
    expect(ratio120To240).toBeLessThan(2.01);
  });

  it('characterizes Rapier 0.21 TGS Soft internal substepping (K=4 default, K=8 Section 6.1 candidate)', () => {
    for (const k of [4, 8]) {
      const s60 = runFreefall(60, G_STANDARD, k);
      const s120 = runFreefall(120, G_STANDARD, k);
      const s240 = runFreefall(240, G_STANDARD, k);

      for (const s of [s60, s120, s240]) {
        expect(s.discretePosErr).toBeLessThanOrEqual(1e-3);
        expect(s.continuousVelErr).toBeLessThanOrEqual(1e-3);
        expect(Math.abs(s.continuousPosErr - s.expectedEulerPosErr)).toBeLessThanOrEqual(1e-5);
      }

      const ratio60To120 = s60.continuousPosErr / s120.continuousPosErr;
      const ratio120To240 = s120.continuousPosErr / s240.continuousPosErr;
      console.info(
        `[PH01 TGS-Soft K=${k}] 120Hz posErr=${(s120.continuousPosErr * 100).toFixed(4)}cm, ` +
          `240Hz posErr=${(s240.continuousPosErr * 100).toFixed(4)}cm, ` +
          `discretePosErr=${(s240.discretePosErr * 1000).toExponential(2)}mm, ` +
          `ratio(120/240)=${ratio120To240.toFixed(5)}`,
      );
      expect(ratio60To120).toBeGreaterThan(1.99);
      expect(ratio60To120).toBeLessThan(2.01);
      expect(ratio120To240).toBeGreaterThan(1.99);
      expect(ratio120To240).toBeLessThan(2.01);
    }
  });

  it('negative control: rejects wrong gravity g = 9.5 m/s^2', () => {
    const wrongGravity = 9.5;
    const sample = runFreefall(120, wrongGravity, 1);

    const refYDiscrete =
      Y0 - (G_STANDARD * sample.dt * sample.dt * sample.steps * (sample.steps + 1)) / 2;
    const refVy = -G_STANDARD * sample.t;
    const posDiff = Math.abs(sample.y - refYDiscrete);
    const velDiff = Math.abs(sample.vy - refVy);

    console.info(
      `[PH01 Negative g=9.5] posDiff=${(posDiff * 1000).toFixed(3)}mm (>1mm), velDiff=${velDiff.toFixed(4)}m/s (>0.001m/s)`,
    );

    expect(posDiff).toBeGreaterThan(1e-3);
    expect(velDiff).toBeGreaterThan(1e-3);
    expect(passesPh01Gate(sample, G_STANDARD)).toBe(false);
  });
});

describe('PH01: RapierPhysicsAdapter-backed freefall & g=9.5 negative control (PR7-01)', () => {
  it('matches exact semi-implicit Euler freefall through RapierPhysicsAdapter (240 Hz, K=8)', () => {
    const adapter = new RapierPhysicsAdapter();
    try {
      const dt = 1 / 240;
      const y0 = 1.0;
      const outerTicks = 36; // 36 outer ticks * 2 substeps = 72 substeps = 0.3 s
      const totalSubsteps = outerTicks * 2;

      adapter.createBody({
        id: 'drop_body',
        type: 'dynamic',
        translation: [0, y0, 0],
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
        id: 'drop_col',
        bodyId: 'drop_body',
        shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
        frictionMu: 0.5,
        density: 0,
      });

      for (let i = 0; i < outerTicks; i++) {
        adapter.stepOuterTick();
      }

      const st = adapter.getBodyState('drop_body');
      const kSolver = adapter.getEngineMetadata().config.numSolverIterations; // K = 8 TGS-Soft substeps
      const nEff = totalSubsteps * kSolver;
      const dtEff = dt / kSolver;
      const yDiscreteExact = y0 - G_STANDARD * dtEff * dtEff * ((nEff * (nEff + 1)) / 2);
      const vyDiscreteExact = -G_STANDARD * dtEff * nEff;

      expect(Number.isFinite(st.translation[1])).toBe(true);
      expect(Number.isFinite(st.linvel[1])).toBe(true);
      expect(Math.abs(st.translation[1] - yDiscreteExact)).toBeLessThan(1e-5);
      expect(Math.abs(st.linvel[1] - vyDiscreteExact)).toBeLessThan(1e-4);
    } finally {
      adapter.dispose();
    }
  });

  it('negative control: g=9.5 m/s^2 through RapierPhysicsAdapter MUST fail PH01 1 mm gate tolerance', () => {
    const stdAdapter = new RapierPhysicsAdapter({ gravity: [0, -G_STANDARD, 0] });
    const wrongAdapter = new RapierPhysicsAdapter({ gravity: [0, -9.5, 0] });
    try {
      for (const a of [stdAdapter, wrongAdapter]) {
        a.createBody({
          id: 'b',
          type: 'dynamic',
          translation: [0, 10.0, 0],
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
        a.createCollider({
          id: 'c',
          bodyId: 'b',
          shape: { kind: 'box', halfExtents: [0.1, 0.1, 0.1] },
          frictionMu: 0.5,
          density: 0,
        });
      }

      // 1.0 s = 120 outer ticks = 240 substeps
      for (let i = 0; i < 120; i++) {
        stdAdapter.stepOuterTick();
        wrongAdapter.stepOuterTick();
      }

      const yStd = stdAdapter.getBodyState('b').translation[1];
      const yWrong = wrongAdapter.getBodyState('b').translation[1];
      expect(Math.abs(yWrong - yStd)).toBeGreaterThan(0.15);
    } finally {
      stdAdapter.dispose();
      wrongAdapter.dispose();
    }
  });
});
