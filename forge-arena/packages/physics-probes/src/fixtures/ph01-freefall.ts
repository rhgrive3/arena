/**
 * PH01: Free-fall verification (Spec 14.2).
 * - Initial height y0 = 1.0 m, v0 = 0, duration t = 0.3 s (pre-impact), g = 9.80665 m/s².
 * - Rapier 0.21.0 uses the TGS (`small_steps`) integrator, subdividing each `world.step(dt)`
 *   into `solverIterations` (default 8) semi-implicit Euler substeps of size `h = dt / solverIterations`.
 *   Exact discrete solution (Spec 14.2 requires explicit formula for the actual integrator):
 *     v_N = -g * t
 *     y_N = y0 - 0.5 * g * t^2 - 0.5 * g * t * h,   h = dt / solverIterations
 * - Verifies <= 1 mm discrete position error, <= 0.001 m/s velocity error,
 *   first-order O(dt) convergence across 60 / 120 / 240 / 480 Hz, and negative example (g = 9.5) rejection.
 */

import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type GateOutcome,
} from '@forge-arena/physics-rapier';
import { quatIdentity, sphereInertia } from '@forge-arena/math';

const GRAVITY_STD = 9.80665;
const GRAVITY_BAD = 9.5;
const Y0 = 1.0;
const DURATION_S = 0.3;

const MAX_DISCRETE_POS_ERR_M = 0.001; // 1 mm
const MAX_VEL_ERR_MS = 0.001; // 0.001 m/s
const CONVERGENCE_SLOPE_MIN = 0.95;
const CONVERGENCE_SLOPE_MAX = 1.05;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

interface FreefallRunResult {
  readonly hz: number;
  readonly steps: number;
  readonly dt: number;
  readonly solverIterations: number;
  readonly tgsSubstepDt: number;
  readonly ySim: number;
  readonly vySim: number;
  readonly yCont: number;
  readonly vyCont: number;
  readonly yDisc: number;
  readonly discretePosErrM: number;
  readonly continuousVelErrMs: number;
  readonly continuousPosLagM: number;
  readonly expectedLagM: number;
  readonly pass: boolean;
}

function runSingleFreefall(hz: number, gravityMag: number, refGravityMag = GRAVITY_STD): FreefallRunResult {
  const dt = 1 / hz;
  const steps = Math.round(DURATION_S * hz);
  const t = steps * dt;
  const solverIterations = DEFAULT_P0_WORLD_CONFIG.solverIterations;
  const tgsSubstepDt = dt / solverIterations;

  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    gravity: [0, -gravityMag, 0],
    substepDt: dt,
    solverIterations,
    canSleepDefault: false,
  });

  try {
    const inertia = sphereInertia(1.0, 0.1);
    adapter.createBody({
      id: 'ball',
      kind: 'dynamic',
      pose: { p: [0, Y0, 0], q: quatIdentity() },
      linvel: [0, 0, 0],
      angvel: [0, 0, 0],
      massProperties: {
        massKg: 1.0,
        localCom: [0, 0, 0],
        principalInertia: [inertia[0], inertia[1], inertia[2]],
        principalFrame: quatIdentity(),
      },
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
    });

    for (let i = 0; i < steps; i++) {
      adapter.step(dt);
    }

    const state = adapter.getBodyState('ball');
    const ySim = state.pose.p[1];
    const vySim = state.linvel[1];

    const yCont = Y0 - 0.5 * refGravityMag * t * t;
    const vyCont = -refGravityMag * t;
    const expectedLagM = 0.5 * refGravityMag * t * tgsSubstepDt;
    const yDisc = yCont - expectedLagM;

    const discretePosErrM = Math.abs(ySim - yDisc);
    const continuousVelErrMs = Math.abs(vySim - vyCont);
    const continuousPosLagM = yCont - ySim;

    const pass =
      Number.isFinite(ySim) &&
      Number.isFinite(vySim) &&
      discretePosErrM <= MAX_DISCRETE_POS_ERR_M &&
      continuousVelErrMs <= MAX_VEL_ERR_MS;

    return {
      hz,
      steps,
      dt,
      solverIterations,
      tgsSubstepDt,
      ySim,
      vySim,
      yCont,
      vyCont,
      yDisc,
      discretePosErrM,
      continuousVelErrMs,
      continuousPosLagM,
      expectedLagM,
      pass,
    };
  } finally {
    adapter.dispose();
  }
}

export function runPh01Freefall(): GateOutcome {
  const t0 = nowMs();

  const r60 = runSingleFreefall(60, GRAVITY_STD);
  const r120 = runSingleFreefall(120, GRAVITY_STD);
  const r240 = runSingleFreefall(240, GRAVITY_STD);
  const r480 = runSingleFreefall(480, GRAVITY_STD);

  // Negative example: wrong gravity g = 9.5 evaluated against true g = 9.80665
  const rNeg = runSingleFreefall(240, GRAVITY_BAD, GRAVITY_STD);
  const negRejected =
    !rNeg.pass &&
    rNeg.discretePosErrM > MAX_DISCRETE_POS_ERR_M &&
    rNeg.continuousVelErrMs > MAX_VEL_ERR_MS;

  const slope60To120 = Math.log2(r60.continuousPosLagM / r120.continuousPosLagM);
  const slope120To240 = Math.log2(r120.continuousPosLagM / r240.continuousPosLagM);
  const slope240To480 = Math.log2(r240.continuousPosLagM / r480.continuousPosLagM);

  const convergenceOk =
    slope60To120 >= CONVERGENCE_SLOPE_MIN &&
    slope60To120 <= CONVERGENCE_SLOPE_MAX &&
    slope120To240 >= CONVERGENCE_SLOPE_MIN &&
    slope120To240 <= CONVERGENCE_SLOPE_MAX &&
    slope240To480 >= CONVERGENCE_SLOPE_MIN &&
    slope240To480 <= CONVERGENCE_SLOPE_MAX;

  const allPass = r60.pass && r120.pass && r240.pass && r480.pass && convergenceOk && negRejected;

  return {
    id: 'PH01',
    name: 'Free-fall (1m, 0.3s, Rapier TGS small_steps 60/120/240Hz O(dt) convergence & g=9.5 negative test)',
    category: 'physics_gate',
    status: allPass ? 'PASS' : 'FAIL',
    durationMs: nowMs() - t0,
    metrics: {
      solverIterations: r240.solverIterations,
      tgsSubstepDt: r240.tgsSubstepDt,
      posErr60HzM: r60.discretePosErrM,
      posErr120HzM: r120.discretePosErrM,
      posErr240HzM: r240.discretePosErrM,
      posErr480HzM: r480.discretePosErrM,
      velErr60HzMs: r60.continuousVelErrMs,
      velErr120HzMs: r120.continuousVelErrMs,
      velErr240HzMs: r240.continuousVelErrMs,
      lag60HzCm: r60.continuousPosLagM * 100,
      lag120HzCm: r120.continuousPosLagM * 100,
      lag240HzCm: r240.continuousPosLagM * 100,
      lag480HzCm: r480.continuousPosLagM * 100,
      expectedLag240HzCm: r240.expectedLagM * 100,
      slope60To120,
      slope120To240,
      slope240To480,
      convergenceFirstOrderOk: convergenceOk,
      negG95PosErrMm: rNeg.discretePosErrM * 1000,
      negG95VelErrMs: rNeg.continuousVelErrMs,
      negG95Rejected: negRejected,
    },
    notes: allPass
      ? `Exact Rapier TGS small_steps discrete match (h = dt / ${r240.solverIterations}) across 60/120/240/480Hz with O(dt) convergence; g=9.5 negative example rejected.`
      : 'PH01 gate failed; inspect position/velocity errors or convergence slopes.',
  };
}
