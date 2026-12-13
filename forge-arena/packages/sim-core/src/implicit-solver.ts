/**
 * FORGE ARENA — Implicit Coupled Drive Solver & Failure Rollback (Role 6)
 * Compliant with Design Spec v1.3 Sections 6.2.1–6.2.5.
 *
 * Pure deterministic module: zero DOM, Three.js, Node built-ins, wall-clock,
 * Math.random, or direct Rapier imports (interacts exclusively through PhysicsAdapter).
 */

import { quatRotateVec3 } from '@forge-arena/math';
import type {
  ActiveContactInfo,
  PhysicsAdapter,
  TorquePairRequest,
  Vec3,
} from '@forge-arena/physics-rapier';
import {
  P_BLEND_W,
  P_LIM_RESERVE_W,
  SOLVER_ACCEPT_CURRENT_DIFF_A,
  SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J,
  SOLVER_ACCEPT_RESIDUAL_RAD_S,
  SOLVER_ACCEPT_TORQUE_DIFF_NM,
  SOLVER_MAX_EVALS,
  SOLVER_MAX_FIXED_POINT_ITERS,
  SOLVER_MAX_NEWTON_ITERS,
  SOLVER_MAX_SAFE_DELTA_THETA_RAD,
  V_LIM_RESERVE_V,
  type ImplicitSolverConfig,
  type ImplicitSubstepFailureDiagnostic,
  type ImplicitSubstepResult,
  type MappedJointInfo,
  type MappedMachine,
  type MotorElectricalParams,
  type MotorStepAccounting,
} from './types';
import {
  buildMotorElectricalParams,
  computeFeasibleCurrentInterval,
  computeMotorJointTorqueNm,
  computeMotorStepAccounting,
} from './motor-gear';
import {
  allocateBatteryBudget,
  computeSubstepPowerCap,
} from './battery-budget';
import {
  applyPassiveBrakesAndBearingResistance,
  applySliderSpringDamperForces,
} from './passive-elements';

const PIVOT_MIN_ABS = 1e-12;
const VOLTAGE_LIMIT_EPS_V = 1e-9;
const POWER_LIMIT_EPS_W = 1e-6;
const CURRENT_LIMIT_EPS_A = 1e-9;
const BUDGET_LIMIT_EPS = 1e-9;

const FP_RELAXATION_FACTORS = [1, 0.5, 0.25] as const;
const LM_MU_SCHEDULE = [1e-2, 1.0] as const;
const POLISH_STEP_FACTORS = [0.5, 1.0, 0.25, 0.0625] as const;

/**
 * Structural view of a controller actuator command compatible with `VmOutputCommand`
 * and `PassiveBrakeCommandLike`.
 */
export interface ImplicitDriveCommandLike {
  readonly mode: 'neutral' | 'drive' | 'brake';
  readonly drive: number;
  readonly brake: number;
  readonly actuatorId?: string;
}

export interface SolveImplicitDriveSubstepParams {
  readonly adapter: PhysicsAdapter;
  readonly mapped: MappedMachine;
  readonly commandsByActuatorId: ReadonlyMap<string, ImplicitDriveCommandLike>;
  readonly powerAvailable: boolean;
  readonly motorEnergyRemainingJ: number;
  readonly substepDt: number;
  readonly prevAcceptedZ: readonly number[];
  readonly prevDriveMode: readonly ('neutral' | 'drive' | 'brake')[];
  readonly bearingResistanceNm: number;
  readonly config?: Partial<ImplicitSolverConfig>;
}

export const DEFAULT_IMPLICIT_SOLVER_CONFIG: ImplicitSolverConfig = Object.freeze({
  vLimReserveV: V_LIM_RESERVE_V,
  pLimReserveW: P_LIM_RESERVE_W,
  pBlendW: P_BLEND_W,
  acceptResidualRadS: SOLVER_ACCEPT_RESIDUAL_RAD_S,
  acceptCurrentDiffA: SOLVER_ACCEPT_CURRENT_DIFF_A,
  acceptTorqueDiffNm: SOLVER_ACCEPT_TORQUE_DIFF_NM,
  acceptGearDissipationTolJ: SOLVER_ACCEPT_GEAR_DISSIPATION_TOL_J,
  maxFixedPointIters: SOLVER_MAX_FIXED_POINT_ITERS,
  maxNewtonIters: SOLVER_MAX_NEWTON_ITERS,
  maxEvals: SOLVER_MAX_EVALS,
  maxSafeDeltaThetaRad: SOLVER_MAX_SAFE_DELTA_THETA_RAD,
  physicsMicroSubsteps: 1,
});

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function assertPositiveFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be finite and > 0, got ${value}`);
  }
  return value;
}

function assertNonNegativeFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and >= 0, got ${value}`);
  }
  return value;
}

function resolveSolverConfig(override?: Partial<ImplicitSolverConfig>): ImplicitSolverConfig {
  const cfg: ImplicitSolverConfig = {
    vLimReserveV: override?.vLimReserveV ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.vLimReserveV,
    pLimReserveW: override?.pLimReserveW ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.pLimReserveW,
    pBlendW: override?.pBlendW ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.pBlendW,
    acceptResidualRadS:
      override?.acceptResidualRadS ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.acceptResidualRadS,
    acceptCurrentDiffA:
      override?.acceptCurrentDiffA ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.acceptCurrentDiffA,
    acceptTorqueDiffNm:
      override?.acceptTorqueDiffNm ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.acceptTorqueDiffNm,
    acceptGearDissipationTolJ:
      override?.acceptGearDissipationTolJ ??
      DEFAULT_IMPLICIT_SOLVER_CONFIG.acceptGearDissipationTolJ,
    maxFixedPointIters:
      override?.maxFixedPointIters ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.maxFixedPointIters,
    maxNewtonIters: override?.maxNewtonIters ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.maxNewtonIters,
    maxEvals: override?.maxEvals ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.maxEvals,
    maxSafeDeltaThetaRad:
      override?.maxSafeDeltaThetaRad ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.maxSafeDeltaThetaRad,
    physicsMicroSubsteps:
      override?.physicsMicroSubsteps ?? DEFAULT_IMPLICIT_SOLVER_CONFIG.physicsMicroSubsteps,
  };

  assertNonNegativeFinite(cfg.vLimReserveV, 'config.vLimReserveV');
  assertNonNegativeFinite(cfg.pLimReserveW, 'config.pLimReserveW');
  assertPositiveFinite(cfg.pBlendW, 'config.pBlendW');
  assertNonNegativeFinite(cfg.acceptResidualRadS, 'config.acceptResidualRadS');
  assertNonNegativeFinite(cfg.acceptCurrentDiffA, 'config.acceptCurrentDiffA');
  assertNonNegativeFinite(cfg.acceptTorqueDiffNm, 'config.acceptTorqueDiffNm');
  assertNonNegativeFinite(cfg.acceptGearDissipationTolJ, 'config.acceptGearDissipationTolJ');
  assertNonNegativeFinite(cfg.maxFixedPointIters, 'config.maxFixedPointIters');
  assertNonNegativeFinite(cfg.maxNewtonIters, 'config.maxNewtonIters');
  assertPositiveFinite(cfg.maxEvals, 'config.maxEvals');
  assertPositiveFinite(cfg.maxSafeDeltaThetaRad, 'config.maxSafeDeltaThetaRad');
  if (!Number.isInteger(cfg.physicsMicroSubsteps) || cfg.physicsMicroSubsteps < 1) {
    throw new RangeError(
      `config.physicsMicroSubsteps must be an integer >= 1, got ${cfg.physicsMicroSubsteps}`,
    );
  }
  return cfg;
}

/**
 * Deterministic IEEE-754 float64 Gaussian elimination with partial pivoting for A * x = b.
 * Uses strictly `>` pivot comparison so ties stay in canonical row order.
 * Returns `null` if matrix dimensions are invalid, any entry is non-finite, or pivot < 1e-12.
 */
export function solveLinearSystemDeterministic(
  A: readonly (readonly number[])[],
  b: readonly number[],
): number[] | null {
  const n = b.length;
  if (n === 0) {
    return A.length === 0 ? [] : null;
  }
  if (A.length !== n) {
    return null;
  }

  const M: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const row = A[i];
    const bi = b[i]!;
    if (!row || row.length !== n || !Number.isFinite(bi)) {
      return null;
    }
    const augRow = new Array<number>(n + 1);
    for (let j = 0; j < n; j++) {
      const aij = row[j]!;
      if (!Number.isFinite(aij)) {
        return null;
      }
      augRow[j] = aij;
    }
    augRow[n] = bi;
    M[i] = augRow;
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col]![col]!);
    for (let row = col + 1; row < n; row++) {
      const candidateAbs = Math.abs(M[row]![col]!);
      if (candidateAbs > maxAbs) {
        maxAbs = candidateAbs;
        pivotRow = row;
      }
    }

    if (!Number.isFinite(maxAbs) || maxAbs < PIVOT_MIN_ABS) {
      return null;
    }

    if (pivotRow !== col) {
      const tmp = M[col]!;
      M[col] = M[pivotRow]!;
      M[pivotRow] = tmp;
    }

    const pivotVal = M[col]![col]!;
    const pivotRowArr = M[col]!;
    for (let row = col + 1; row < n; row++) {
      const targetRow = M[row]!;
      const factor = targetRow[col]! / pivotVal;
      if (!Number.isFinite(factor)) {
        return null;
      }
      targetRow[col] = 0;
      for (let k = col + 1; k <= n; k++) {
        targetRow[k] = targetRow[k]! - factor * pivotRowArr[k]!;
      }
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    const rowArr = M[row]!;
    let sum = rowArr[n]!;
    for (let k = row + 1; k < n; k++) {
      sum -= rowArr[k]! * x[k]!;
    }
    const val = sum / rowArr[row]!;
    if (!Number.isFinite(val)) {
      return null;
    }
    x[row] = normalizeZero(val);
  }

  return x;
}

function isVec3Finite(v: readonly [number, number, number]): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

function isQuatFinite(q: readonly [number, number, number, number]): boolean {
  return (
    Number.isFinite(q[0]) &&
    Number.isFinite(q[1]) &&
    Number.isFinite(q[2]) &&
    Number.isFinite(q[3])
  );
}

/**
 * Recomputes the live world-space revolute joint axis from bodyA's current rotation
 * and local `joint.axisA` (R1-01: prevents frozen axis drift across microsubsteps).
 */
function computeLiveWorldAxis(
  adapter: PhysicsAdapter,
  joint: MappedJointInfo | undefined,
  fallbackAxis: Vec3,
): Vec3 {
  if (!joint) {
    return fallbackAxis;
  }
  const bsA = adapter.getBodyState(joint.bodyA);
  if (!isQuatFinite(bsA.rotation)) {
    return fallbackAxis;
  }
  const rotated = quatRotateVec3(bsA.rotation, joint.axisA);
  const len = Math.hypot(rotated[0], rotated[1], rotated[2]);
  if (!Number.isFinite(len) || len < 1e-12) {
    return fallbackAxis;
  }
  return [
    normalizeZero(rotated[0] / len),
    normalizeZero(rotated[1] / len),
    normalizeZero(rotated[2] / len),
  ];
}

/**
 * Merges active contacts across microsubsteps (R1-05), deduplicating by canonical
 * `(colliderA, colliderB)` pair and preserving the strongest normal impulse/penetration.
 */
export function mergeMicrostepContacts(
  target: Map<string, ActiveContactInfo>,
  contacts: readonly ActiveContactInfo[],
): void {
  for (let i = 0; i < contacts.length; i++) {
    const c = contacts[i]!;
    const key =
      c.colliderA <= c.colliderB
        ? `${c.colliderA}\0${c.colliderB}`
        : `${c.colliderB}\0${c.colliderA}`;
    const prev = target.get(key);
    if (!prev) {
      target.set(key, c);
    } else {
      const winner = c.totalNormalImpulse > prev.totalNormalImpulse ? c : prev;
      target.set(key, {
        ...winner,
        solverContactCount: Math.max(prev.solverContactCount, c.solverContactCount),
        maxPenetrationM: Math.max(prev.maxPenetrationM, c.maxPenetrationM),
        totalNormalImpulse: Math.max(prev.totalNormalImpulse, c.totalNormalImpulse),
      });
    }
  }
}

export function finalizeMergedContacts(merged: Map<string, ActiveContactInfo>): ActiveContactInfo[] {
  const result = Array.from(merged.values());
  result.sort((a, b) => {
    if (a.colliderA < b.colliderA) return -1;
    if (a.colliderA > b.colliderA) return 1;
    if (a.colliderB < b.colliderB) return -1;
    if (a.colliderB > b.colliderB) return 1;
    return 0;
  });
  return result;
}

/**
 * Verifies that every body pose/velocity and every joint state in the mapped machine is finite,
 * and checks whether any hinge joint reported an unwrap alias risk.
 */
function inspectWorldFinitenessAndAliasRisk(
  adapter: PhysicsAdapter,
  mapped: MappedMachine,
): { readonly allFinite: boolean; readonly jointAliasRisk: boolean } {
  for (const body of mapped.bodies) {
    const bs = adapter.getBodyState(body.bodyId);
    if (
      !isVec3Finite(bs.translation) ||
      !isQuatFinite(bs.rotation) ||
      !isVec3Finite(bs.linvel) ||
      !isVec3Finite(bs.angvel) ||
      !isVec3Finite(bs.worldCom)
    ) {
      return { allFinite: false, jointAliasRisk: false };
    }
  }

  let jointAliasRisk = false;
  for (const joint of mapped.joints) {
    const js = adapter.getJointState(joint.jointId);
    if (
      !Number.isFinite(js.position) ||
      !Number.isFinite(js.velocity) ||
      !Number.isFinite(js.anchorError) ||
      !isVec3Finite(js.worldAxis) ||
      !isVec3Finite(js.worldAnchorA) ||
      !isVec3Finite(js.worldAnchorB) ||
      (js.unwrapAngleRad !== undefined && !Number.isFinite(js.unwrapAngleRad))
    ) {
      return { allFinite: false, jointAliasRisk };
    }
    if (js.unwrapAliasRisk === true) {
      jointAliasRisk = true;
    }
  }

  return { allFinite: true, jointAliasRisk };
}

function makeNonFiniteAccounting(
  params: MotorElectricalParams,
  commandU: number,
): MotorStepAccounting {
  return {
    actuatorId: params.actuatorId,
    commandU: Number.isFinite(commandU) ? normalizeZero(commandU) : 0,
    currentA: 0,
    motorAvgSpeedRadS: Number.NaN,
    jointAvgSpeedRadS: Number.NaN,
    deltaThetaRad: Number.NaN,
    motorTorqueNm: 0,
    jointTorqueNm: 0,
    efficiencyFactorF: 1,
    terminalVoltageV: Number.NaN,
    shaftPowerW: 0,
    motorMechWorkJ: 0,
    jointMechWorkJ: 0,
    gearLossJ: 0,
    copperLossJ: 0,
    busEnergyJ: 0,
    dumpEnergyJ: 0,
    busPowerW: 0,
  };
}

interface TrialEvaluation {
  readonly evalId: number;
  readonly stepped: boolean;
  readonly accepted: boolean;
  readonly allFinite: boolean;
  readonly unwrapAliasRisk: boolean;
  readonly maxAbsDeltaThetaRad: number;
  readonly zActive: readonly number[];
  readonly fFull: readonly number[];
  readonly rActive: readonly number[];
  readonly rFull: readonly number[];
  readonly maxResidualRadS: number;
  readonly l2NormSq: number;
  readonly lambda: number;
  readonly pCapW: number;
  readonly currentsFull: readonly number[];
  readonly totalBusPowerW: number;
  readonly totalBusEnergyJ: number;
  readonly totalCopperLossJ: number;
  readonly totalGearLossJ: number;
  readonly totalDumpEnergyJ: number;
  readonly actuatorAccounting: readonly MotorStepAccounting[];
  readonly activeContacts: readonly ActiveContactInfo[];
  readonly failureCode: ImplicitSubstepFailureDiagnostic['code'] | null;
  readonly failureMessage: string | null;
}

/**
 * Deterministic merit comparison for damped Newton / Levenberg-Marquardt descent:
 * accepts strict `||r||_∞` decrease OR meaningful `||r||_2` decrease without `||r||_∞` blowup.
 */
function isBetterMerit(cand: TrialEvaluation, ref: TrialEvaluation): boolean {
  if (!cand.allFinite) return false;
  if (cand.maxResidualRadS < ref.maxResidualRadS) {
    return true;
  }
  if (
    cand.l2NormSq < ref.l2NormSq * (1 - 1e-6) &&
    cand.maxResidualRadS <= ref.maxResidualRadS * 1.25
  ) {
    return true;
  }
  return false;
}

/**
 * Computes a noise-robust finite-difference perturbation step `h` above Rapier's f32 quantization
 * and multi-contact jitter floor.
 */
function computeFiniteDiffStep(zVal: number, rVal: number, coarseKinkSafe = false): number {
  const absR = Math.abs(rVal);
  const absZ = Math.abs(zVal);
  if (coarseKinkSafe) {
    const mag = Math.max(0.005, 1e-4 * absZ, Math.min(0.25, 0.2 * absR));
    if (absZ > 0 && absZ < mag) {
      return zVal > 0 ? mag : -mag;
    }
    return rVal < 0 ? -mag : mag;
  }
  const mag =
    absR < 0.1
      ? Math.max(1e-3, Math.min(0.05, Math.max(0.5 * absR, 1e-4 * absZ)))
      : Math.max(0.01, Math.min(0.5, Math.max(1e-4 * absZ, 0.2 * absR)));
  return rVal < 0 ? -mag : mag;
}

/**
 * Builds deterministic normal equations `(J^T J + mu * diag) * step = -J^T r`
 * and solves with `solveLinearSystemDeterministic`.
 */
function solveLevenbergMarquardtStep(
  J: readonly (readonly number[])[],
  r: readonly number[],
  mu: number,
): number[] | null {
  const n = r.length;
  const jtj: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const negJtr = new Array<number>(n).fill(0);

  for (let i = 0; i < n; i++) {
    let rhs = 0;
    for (let k = 0; k < n; k++) {
      rhs -= J[k]![i]! * r[k]!;
    }
    negJtr[i] = rhs;

    for (let j = 0; j < n; j++) {
      let sum = 0;
      for (let k = 0; k < n; k++) {
        sum += J[k]![i]! * J[k]![j]!;
      }
      jtj[i]![j] = sum;
    }
  }

  for (let i = 0; i < n; i++) {
    const diagScale = Math.max(1.0, jtj[i]![i]!);
    jtj[i]![i] = jtj[i]![i]! + mu * diagScale;
  }

  return solveLinearSystemDeterministic(jtj, negJtr);
}

/**
 * Executes a single coupled implicit drive substep per FORGE ARENA Design Spec v1.3 Section 6.2.4.
 *
 * Guarantees:
 * - Fast path (zero nonlinear iterations) when no active motor is commanded with power available.
 * - Identical passive brakes, bearing resistance, and slider spring-damper forces across trials.
 * - Live world joint axis refresh and contact aggregation across all `physicsMicroSubsteps >= 1`.
 * - Exact checkpoint rollback on failure (`accepted: false`) so rejected state never leaks.
 */
export function solveImplicitDriveSubstep(
  params: SolveImplicitDriveSubstepParams,
): ImplicitSubstepResult {
  const {
    adapter,
    mapped,
    commandsByActuatorId,
    powerAvailable,
    motorEnergyRemainingJ,
    substepDt,
    prevAcceptedZ,
    prevDriveMode,
    bearingResistanceNm,
  } = params;

  assertPositiveFinite(substepDt, 'substepDt');
  if (!Number.isFinite(motorEnergyRemainingJ)) {
    throw new RangeError(
      `motorEnergyRemainingJ must be finite, got ${motorEnergyRemainingJ}`,
    );
  }

  const config = resolveSolverConfig(params.config);
  const microSubsteps = config.physicsMicroSubsteps;
  const evalCap = Math.max(1, Math.floor(config.maxEvals));

  // When physicsMicroSubsteps > 1 (e.g. Solution A 4x960Hz), solve each microsubstep
  // sequentially with full implicit coupling, live worldAxis refresh, contact union,
  // strict per-microstep Spec 6.2.4 acceptance gates, and atomic rollback to substep start.
  if (microSubsteps > 1) {
    const outerStartCp = adapter.takeCheckpoint();
    const chunkMicroSchedule: number[] =
      microSubsteps >= 4 && microSubsteps % 2 === 0 ? [1, 2] : [1];
    for (const chunkMicro of chunkMicroSchedule) {
    const chunkCount = microSubsteps / chunkMicro;
    const microDt = substepDt / chunkCount;
    const microConfig: ImplicitSolverConfig = {
      ...config,
      physicsMicroSubsteps: chunkMicro,
    };

    const numAct = mapped.actuators.length;
    const sumDeltaTheta = new Array<number>(numAct).fill(0);
    const sumCurrentWeighted = new Array<number>(numAct).fill(0);
    const sumMotorTorqueWeighted = new Array<number>(numAct).fill(0);
    const sumJointTorqueWeighted = new Array<number>(numAct).fill(0);
    const sumTermVoltageWeighted = new Array<number>(numAct).fill(0);
    const sumMotorMechWork = new Array<number>(numAct).fill(0);
    const sumJointMechWork = new Array<number>(numAct).fill(0);
    const sumGearLoss = new Array<number>(numAct).fill(0);
    const sumCopperLoss = new Array<number>(numAct).fill(0);
    const sumBusEnergy = new Array<number>(numAct).fill(0);
    const sumDumpEnergy = new Array<number>(numAct).fill(0);

    const mergedContacts = new Map<string, ActiveContactInfo>();
    let remainingEnergyJ = motorEnergyRemainingJ;
    let curPrevZ = prevAcceptedZ;
    let curPrevMode = prevDriveMode;
    let totalEvals = 0;
    let totalFpIters = 0;
    let totalNewtonIters = 0;
    let allFastPath = true;
    let worstResidual = 0;
    let minLambda = 1;
    let lastPCapW = 0;
    let sumBusEnergyJ = 0;
    let sumCopperLossJ = 0;
    let sumGearLossJ = 0;
    let sumDumpEnergyJ = 0;
    let maxAbsDeltaThetaMicro = 0;
    let lastAcceptedZ: readonly number[] = new Array<number>(numAct).fill(0);
    let lastAccounting: readonly MotorStepAccounting[] = [];
    let microSeqFailedConvergence = false;

    for (let m = 0; m < chunkCount; m++) {
      const microRes = solveImplicitDriveSubstep({
        adapter,
        mapped,
        commandsByActuatorId,
        powerAvailable,
        motorEnergyRemainingJ: remainingEnergyJ,
        substepDt: microDt,
        prevAcceptedZ: curPrevZ,
        prevDriveMode: curPrevMode,
        bearingResistanceNm,
        config: microConfig,
      });

      totalEvals += microRes.evalCount;
      totalFpIters += microRes.fixedPointIters;
      totalNewtonIters += microRes.newtonIters;
      allFastPath = allFastPath && microRes.usedFastPath;
      worstResidual = Math.max(worstResidual, microRes.maxResidualRadS);
      minLambda = Math.min(minLambda, microRes.lambda);
      lastPCapW = microRes.pCapW;
      maxAbsDeltaThetaMicro = Math.max(maxAbsDeltaThetaMicro, microRes.maxAbsDeltaThetaRad);
      mergeMicrostepContacts(mergedContacts, microRes.activeContacts);

      if (!microRes.accepted) {
        adapter.restoreCheckpoint(outerStartCp);
        // If a 960Hz microstep hit the f32 quaternion ULP quantization floor (g/dt_micro = 19,200),
        // fall through to the full-substep 240Hz multi-microstep implicit solve (4x lower ULP floor)
        // while keeping every Spec 6.2.4 acceptance gate strictly unchanged.
        if (microRes.failureDiagnostic?.code === 'CONVERGENCE_FAILED') {
          microSeqFailedConvergence = true;
          break;
        }
        return {
          ...microRes,
          evalCount: totalEvals,
          fixedPointIters: totalFpIters,
          newtonIters: totalNewtonIters,
          usedFastPath: allFastPath,
          activeContacts: finalizeMergedContacts(mergedContacts),
          maxAbsDeltaThetaRad: maxAbsDeltaThetaMicro,
        };
      }

      sumBusEnergyJ += microRes.totalBusEnergyJ;
      sumCopperLossJ += microRes.totalCopperLossJ;
      sumGearLossJ += microRes.totalGearLossJ;
      sumDumpEnergyJ += microRes.totalDumpEnergyJ;
      remainingEnergyJ = Math.max(0, remainingEnergyJ - microRes.totalBusEnergyJ);
      curPrevZ = microRes.acceptedZ;
      curPrevMode = mapped.actuators.map((act) => {
        const cmd = commandsByActuatorId.get(act.actuatorId);
        if (!powerAvailable || !cmd) return 'neutral';
        return cmd.mode;
      });
      lastAcceptedZ = microRes.acceptedZ;
      lastAccounting = microRes.actuatorAccounting;

      for (let i = 0; i < numAct; i++) {
        const a = microRes.actuatorAccounting[i]!;
        sumDeltaTheta[i] = sumDeltaTheta[i]! + a.deltaThetaRad;
        sumCurrentWeighted[i] = sumCurrentWeighted[i]! + a.currentA;
        sumMotorTorqueWeighted[i] = sumMotorTorqueWeighted[i]! + a.motorTorqueNm;
        sumJointTorqueWeighted[i] = sumJointTorqueWeighted[i]! + a.jointTorqueNm;
        sumTermVoltageWeighted[i] = sumTermVoltageWeighted[i]! + a.terminalVoltageV;
        sumMotorMechWork[i] = sumMotorMechWork[i]! + a.motorMechWorkJ;
        sumJointMechWork[i] = sumJointMechWork[i]! + a.jointMechWorkJ;
        sumGearLoss[i] = sumGearLoss[i]! + a.gearLossJ;
        sumCopperLoss[i] = sumCopperLoss[i]! + a.copperLossJ;
        sumBusEnergy[i] = sumBusEnergy[i]! + a.busEnergyJ;
        sumDumpEnergy[i] = sumDumpEnergy[i]! + a.dumpEnergyJ;
      }
    }

    if (!microSeqFailedConvergence) {
    const invM = 1 / chunkCount;
    const aggAccounting: MotorStepAccounting[] = new Array(numAct);
    for (let i = 0; i < numAct; i++) {
      const refAcct = lastAccounting[i]!;
      const dTheta = sumDeltaTheta[i]!;
      const jointAvg = normalizeZero(dTheta / substepDt);
      const motorAvg = normalizeZero(mapped.actuators[i]!.ratio * jointAvg);
      const busE = normalizeZero(sumBusEnergy[i]!);
      aggAccounting[i] = {
        actuatorId: refAcct.actuatorId,
        commandU: refAcct.commandU,
        currentA: normalizeZero(sumCurrentWeighted[i]! * invM),
        motorAvgSpeedRadS: motorAvg,
        jointAvgSpeedRadS: jointAvg,
        deltaThetaRad: normalizeZero(dTheta),
        motorTorqueNm: normalizeZero(sumMotorTorqueWeighted[i]! * invM),
        jointTorqueNm: normalizeZero(sumJointTorqueWeighted[i]! * invM),
        efficiencyFactorF: refAcct.efficiencyFactorF,
        terminalVoltageV: normalizeZero(sumTermVoltageWeighted[i]! * invM),
        shaftPowerW: normalizeZero(sumMotorMechWork[i]! / substepDt),
        motorMechWorkJ: normalizeZero(sumMotorMechWork[i]!),
        jointMechWorkJ: normalizeZero(sumJointMechWork[i]!),
        gearLossJ: normalizeZero(sumGearLoss[i]!),
        copperLossJ: normalizeZero(sumCopperLoss[i]!),
        busEnergyJ: busE,
        dumpEnergyJ: normalizeZero(sumDumpEnergy[i]!),
        busPowerW: normalizeZero(busE / substepDt),
      };
    }

    const totalBusE = normalizeZero(sumBusEnergyJ);
    return {
      accepted: true,
      evalCount: totalEvals,
      fixedPointIters: totalFpIters,
      newtonIters: totalNewtonIters,
      usedFastPath: allFastPath,
      maxResidualRadS: worstResidual,
      lambda: minLambda,
      pCapW: lastPCapW,
      totalBusPowerW: normalizeZero(totalBusE / substepDt),
      totalBusEnergyJ: totalBusE,
      totalCopperLossJ: normalizeZero(sumCopperLossJ),
      totalGearLossJ: normalizeZero(sumGearLossJ),
      totalDumpEnergyJ: normalizeZero(sumDumpEnergyJ),
      acceptedZ: lastAcceptedZ,
      actuatorAccounting: aggAccounting,
      activeContacts: finalizeMergedContacts(mergedContacts),
      maxAbsDeltaThetaRad: maxAbsDeltaThetaMicro,
      unwrapAliasRisk: false,
    };
    }
    }
  }

  const actuators = mapped.actuators;
  const numActuators = actuators.length;
  const motorParams: MotorElectricalParams[] = new Array(numActuators);
  const actuatorJoints: (MappedJointInfo | undefined)[] = new Array(numActuators);
  const commandsU = new Array<number>(numActuators).fill(0);
  const activeIndices: number[] = [];
  let commandNonFinite = false;

  for (let i = 0; i < numActuators; i++) {
    const actuator = actuators[i]!;
    motorParams[i] = buildMotorElectricalParams(actuator);
    actuatorJoints[i] =
      mapped.joints[actuator.jointIndex] ?? mapped.jointById?.get(actuator.jointId);
    const cmd = commandsByActuatorId.get(actuator.actuatorId);
    if (powerAvailable && cmd?.mode === 'drive') {
      if (!Number.isFinite(cmd.drive)) {
        commandNonFinite = true;
      } else if (cmd.drive !== 0) {
        commandsU[i] = normalizeZero(Math.max(-1, Math.min(1, cmd.drive)));
        activeIndices.push(i);
      }
    }
  }

  // Canonical ID order for energy/power summation (CF08/PH26 permutation invariance)
  const summaryOrder = actuators
    .map((_, idx) => idx)
    .sort((a, b) => {
      const idA = actuators[a]!.actuatorId;
      const idB = actuators[b]!.actuatorId;
      if (idA < idB) return -1;
      if (idA > idB) return 1;
      return a - b;
    });

  const hasBatteryAndPower = mapped.hasBattery && powerAvailable;
  const { pCapW } = computeSubstepPowerCap(
    mapped.batteryMaxDischargeW,
    motorEnergyRemainingJ,
    substepDt,
    hasBatteryAndPower,
  );

  // Guard invalid non-finite command without mutating world
  if (commandNonFinite) {
    const contacts = adapter.getActiveContacts();
    const zeroArr = new Array<number>(numActuators).fill(0);
    const nanAccounting = motorParams.map((mp, i) => makeNonFiniteAccounting(mp, commandsU[i]!));
    return {
      accepted: false,
      evalCount: 0,
      fixedPointIters: 0,
      newtonIters: 0,
      usedFastPath: activeIndices.length === 0,
      maxResidualRadS: Number.POSITIVE_INFINITY,
      lambda: 0,
      pCapW,
      totalBusPowerW: 0,
      totalBusEnergyJ: 0,
      totalCopperLossJ: 0,
      totalGearLossJ: 0,
      totalDumpEnergyJ: 0,
      acceptedZ: zeroArr,
      actuatorAccounting: nanAccounting,
      activeContacts: contacts,
      maxAbsDeltaThetaRad: 0,
      unwrapAliasRisk: false,
      failureDiagnostic: {
        code: 'NON_FINITE_STATE',
        message: 'Non-finite drive command encountered at substep start',
        evalCount: 0,
        maxResidualRadS: Number.POSITIVE_INFINITY,
        residualsRadS: zeroArr,
        currentsA: zeroArr,
        lambda: 0,
        totalBusPowerW: 0,
        pCapW,
        activeContactCount: contacts.length,
      },
    };
  }

  // Capture substep start checkpoint (used for rollback on failure and trial resets)
  const startCp = adapter.takeCheckpoint();
  let worldAtStartCp = true;

  // Record initial unwrapped angles, initial joint velocities, and fallback start world axes
  const thetaStart = new Array<number>(numActuators);
  const initialJointVelocity = new Array<number>(numActuators);
  const worldAxisStart: Vec3[] = new Array(numActuators);
  for (let i = 0; i < numActuators; i++) {
    const js = adapter.getJointState(actuators[i]!.jointId);
    thetaStart[i] = js.unwrapAngleRad ?? js.position;
    initialJointVelocity[i] = js.velocity;
    worldAxisStart[i] = [js.worldAxis[0], js.worldAxis[1], js.worldAxis[2]];
  }

  // =========================================================================
  // Fast Path: No active motors (Spec 6.2.4)
  // =========================================================================
  if (activeIndices.length === 0) {
    const prevMicroTheta = [...thetaStart];
    const deltaThetaTotal = new Array<number>(numActuators).fill(0);
    let maxAbsDeltaThetaMicro = 0;
    let unwrapAliasRisk = false;
    let allFinite = true;
    const mergedContacts = microSubsteps > 1 ? new Map<string, ActiveContactInfo>() : null;
    let singleStepContacts: ActiveContactInfo[] = [];

    worldAtStartCp = false;
    try {
      for (let m = 0; m < microSubsteps; m++) {
        adapter.clearForcesAndTorques();
        applyPassiveBrakesAndBearingResistance(
          adapter,
          mapped,
          commandsByActuatorId,
          powerAvailable,
          bearingResistanceNm,
        );
        applySliderSpringDamperForces(adapter, mapped);
        adapter.stepSubstep();

        if (mergedContacts) {
          mergeMicrostepContacts(mergedContacts, adapter.getActiveContacts());
        } else {
          singleStepContacts = adapter.getActiveContacts();
        }

        for (let i = 0; i < numActuators; i++) {
          const js = adapter.getJointState(actuators[i]!.jointId);
          const thetaCur = js.unwrapAngleRad ?? js.position;
          const dThetaMicro = thetaCur - prevMicroTheta[i]!;
          if (!Number.isFinite(thetaCur) || !Number.isFinite(dThetaMicro)) {
            allFinite = false;
          } else {
            const absMicro = Math.abs(dThetaMicro);
            if (absMicro > maxAbsDeltaThetaMicro) {
              maxAbsDeltaThetaMicro = absMicro;
            }
            if (absMicro >= config.maxSafeDeltaThetaRad || js.unwrapAliasRisk === true) {
              unwrapAliasRisk = true;
            }
            deltaThetaTotal[i] = deltaThetaTotal[i]! + dThetaMicro;
            prevMicroTheta[i] = thetaCur;
          }
        }
      }
    } catch {
      allFinite = false;
    }

    if (allFinite) {
      const worldCheck = inspectWorldFinitenessAndAliasRisk(adapter, mapped);
      if (!worldCheck.allFinite) {
        allFinite = false;
      }
      if (worldCheck.jointAliasRisk) {
        unwrapAliasRisk = true;
      }
    }

    const acceptedZ = new Array<number>(numActuators);
    const actuatorAccounting: MotorStepAccounting[] = new Array(numActuators);
    for (let i = 0; i < numActuators; i++) {
      const mp = motorParams[i]!;
      const dTheta = deltaThetaTotal[i]!;
      if (allFinite && Number.isFinite(dTheta)) {
        const acct = computeMotorStepAccounting(mp, 0, 0, dTheta, substepDt, config.pBlendW);
        actuatorAccounting[i] = acct;
        acceptedZ[i] = acct.motorAvgSpeedRadS;
        if (!Number.isFinite(acct.motorAvgSpeedRadS)) {
          allFinite = false;
        }
      } else {
        allFinite = false;
        actuatorAccounting[i] = makeNonFiniteAccounting(mp, 0);
        acceptedZ[i] = Number.NaN;
      }
    }

    const activeContacts = mergedContacts
      ? finalizeMergedContacts(mergedContacts)
      : singleStepContacts;

    if (!allFinite || unwrapAliasRisk) {
      adapter.restoreCheckpoint(startCp);
      const code: ImplicitSubstepFailureDiagnostic['code'] = !allFinite
        ? 'NON_FINITE_STATE'
        : 'UNWRAP_ALIAS_RISK';
      const message = !allFinite
        ? 'Non-finite body or joint state on fast path'
        : `Fast-path joint deltaTheta (${maxAbsDeltaThetaMicro.toFixed(6)} rad) exceeded safe unwrap threshold (${config.maxSafeDeltaThetaRad.toFixed(6)} rad)`;
      return {
        accepted: false,
        evalCount: 1,
        fixedPointIters: 0,
        newtonIters: 0,
        usedFastPath: true,
        maxResidualRadS: Number.POSITIVE_INFINITY,
        lambda: 1,
        pCapW,
        totalBusPowerW: 0,
        totalBusEnergyJ: 0,
        totalCopperLossJ: 0,
        totalGearLossJ: 0,
        totalDumpEnergyJ: 0,
        acceptedZ,
        actuatorAccounting,
        activeContacts,
        maxAbsDeltaThetaRad: maxAbsDeltaThetaMicro,
        unwrapAliasRisk,
        failureDiagnostic: {
          code,
          message,
          evalCount: 1,
          maxResidualRadS: Number.POSITIVE_INFINITY,
          residualsRadS: new Array<number>(numActuators).fill(0),
          currentsA: new Array<number>(numActuators).fill(0),
          lambda: 1,
          totalBusPowerW: 0,
          pCapW,
          activeContactCount: activeContacts.length,
        },
      };
    }

    return {
      accepted: true,
      evalCount: 1,
      fixedPointIters: 0,
      newtonIters: 0,
      usedFastPath: true,
      maxResidualRadS: 0,
      lambda: 1,
      pCapW,
      totalBusPowerW: 0,
      totalBusEnergyJ: 0,
      totalCopperLossJ: 0,
      totalGearLossJ: 0,
      totalDumpEnergyJ: 0,
      acceptedZ,
      actuatorAccounting,
      activeContacts,
      maxAbsDeltaThetaRad: maxAbsDeltaThetaMicro,
      unwrapAliasRisk: false,
    };
  }

  // =========================================================================
  // Active Motors Coupled Implicit Path (Spec 6.2.4)
  // =========================================================================
  const nActive = activeIndices.length;
  const activeMotorParams: MotorElectricalParams[] = activeIndices.map((idx) => motorParams[idx]!);
  const activeCommandsU: number[] = activeIndices.map((idx) => commandsU[idx]!);
  const activeJoints: (MappedJointInfo | undefined)[] = activeIndices.map(
    (idx) => actuatorJoints[idx],
  );

  let evalCount = 0;
  let fixedPointIters = 0;
  let newtonIters = 0;
  let lastSteppedEvalId = 0;

  const makeNonFiniteTrial = (
    evalId: number,
    zActive: readonly number[],
    message: string,
  ): TrialEvaluation => {
    const fFull = new Array<number>(numActuators).fill(Number.NaN);
    const rFull = new Array<number>(numActuators).fill(Number.NaN);
    const rActive = new Array<number>(nActive).fill(Number.NaN);
    const currentsFull = new Array<number>(numActuators).fill(0);
    const actuatorAccounting = motorParams.map((mp, i) => makeNonFiniteAccounting(mp, commandsU[i]!));
    return {
      evalId,
      stepped: false,
      accepted: false,
      allFinite: false,
      unwrapAliasRisk: false,
      maxAbsDeltaThetaRad: 0,
      zActive: [...zActive],
      fFull,
      rActive,
      rFull,
      maxResidualRadS: Number.POSITIVE_INFINITY,
      l2NormSq: Number.POSITIVE_INFINITY,
      lambda: 0,
      pCapW,
      currentsFull,
      totalBusPowerW: 0,
      totalBusEnergyJ: 0,
      totalCopperLossJ: 0,
      totalGearLossJ: 0,
      totalDumpEnergyJ: 0,
      actuatorAccounting,
      activeContacts: adapter.getActiveContacts(),
      failureCode: 'NON_FINITE_STATE',
      failureMessage: message,
    };
  };

  const evalCandidate = (zActive: readonly number[]): TrialEvaluation => {
    evalCount += 1;
    const evalId = evalCount;

    if (!zActive.every(Number.isFinite)) {
      return makeNonFiniteTrial(evalId, zActive, 'Non-finite candidate motor speed vector z');
    }

    // 1. Compute feasible intervals at zActive using allocation reserves (Spec 6.2.1)
    const intervalsActive = new Array(nActive);
    for (let k = 0; k < nActive; k++) {
      intervalsActive[k] = computeFeasibleCurrentInterval(
        activeMotorParams[k]!,
        activeCommandsU[k]!,
        zActive[k]!,
        {
          vLimReserveV: config.vLimReserveV,
          pLimReserveW: config.pLimReserveW,
        },
      );
    }

    // 2. Shared battery allocation across active motors (Spec 6.2.2)
    const alloc = allocateBatteryBudget(
      activeMotorParams,
      activeCommandsU,
      zActive,
      intervalsActive,
      mapped.batteryMaxDischargeW,
      motorEnergyRemainingJ,
      substepDt,
      hasBatteryAndPower,
    );

    // 3. Compute joint output torques for each active motor (Spec 6.2.3)
    const currentsFull = new Array<number>(numActuators).fill(0);
    const tauJActive = new Array<number>(nActive);

    for (let k = 0; k < nActive; k++) {
      const idx = activeIndices[k]!;
      const currentA = alloc.currentsA[k]!;
      const tauJ = computeMotorJointTorqueNm(
        activeMotorParams[k]!,
        currentA,
        zActive[k]!,
        config.pBlendW,
      );
      currentsFull[idx] = currentA;
      tauJActive[k] = tauJ;
    }

    // 4. Restore checkpoint (skipped only on eval #1 when world is already at startCp) & step microSubsteps
    if (!worldAtStartCp) {
      adapter.restoreCheckpoint(startCp);
    }
    worldAtStartCp = false;
    lastSteppedEvalId = evalId;

    const prevMicroTheta = [...thetaStart];
    const deltaThetaTotal = new Array<number>(numActuators).fill(0);
    let maxAbsDeltaThetaMicro = 0;
    let unwrapAliasRisk = false;
    let allFinite = true;
    const mergedContacts = microSubsteps > 1 ? new Map<string, ActiveContactInfo>() : null;
    let singleStepContacts: ActiveContactInfo[] = [];

    try {
      for (let m = 0; m < microSubsteps; m++) {
        adapter.clearForcesAndTorques();
        applyPassiveBrakesAndBearingResistance(
          adapter,
          mapped,
          commandsByActuatorId,
          powerAvailable,
          bearingResistanceNm,
        );
        applySliderSpringDamperForces(adapter, mapped);

        // Refresh live world joint axis from bodyA.rotation on every microstep (R1-01)
        const torquePairs: TorquePairRequest[] = new Array(nActive);
        for (let k = 0; k < nActive; k++) {
          const idx = activeIndices[k]!;
          const actuator = actuators[idx]!;
          const liveAxis = computeLiveWorldAxis(
            adapter,
            activeJoints[k],
            worldAxisStart[idx]!,
          );
          torquePairs[k] = {
            bodyA: actuator.bodyA,
            bodyB: actuator.bodyB,
            worldAxis: liveAxis,
            torque: tauJActive[k]!,
          };
        }

        adapter.applyEqualOppositeTorquePairs(torquePairs);
        adapter.stepSubstep();

        // Aggregate contacts across every microstep (R1-05)
        if (mergedContacts) {
          mergeMicrostepContacts(mergedContacts, adapter.getActiveContacts());
        } else {
          singleStepContacts = adapter.getActiveContacts();
        }

        for (let i = 0; i < numActuators; i++) {
          const js = adapter.getJointState(actuators[i]!.jointId);
          const thetaCur = js.unwrapAngleRad ?? js.position;
          const dThetaMicro = thetaCur - prevMicroTheta[i]!;
          if (!Number.isFinite(thetaCur) || !Number.isFinite(dThetaMicro)) {
            allFinite = false;
          } else {
            const absMicro = Math.abs(dThetaMicro);
            if (absMicro > maxAbsDeltaThetaMicro) {
              maxAbsDeltaThetaMicro = absMicro;
            }
            if (absMicro >= config.maxSafeDeltaThetaRad || js.unwrapAliasRisk === true) {
              unwrapAliasRisk = true;
            }
            deltaThetaTotal[i] = deltaThetaTotal[i]! + dThetaMicro;
            prevMicroTheta[i] = thetaCur;
          }
        }
      }
    } catch {
      allFinite = false;
    }

    if (allFinite) {
      const worldCheck = inspectWorldFinitenessAndAliasRisk(adapter, mapped);
      if (!worldCheck.allFinite) {
        allFinite = false;
      }
      if (worldCheck.jointAliasRisk) {
        unwrapAliasRisk = true;
      }
    }

    // 5. Measure actual motor-side speeds F_i = g_i * dTheta_i / substepDt and residuals r_k = F_k - z_k
    const fFull = new Array<number>(numActuators);
    const fActive = new Array<number>(nActive);
    const rFull = new Array<number>(numActuators).fill(0);
    const rActive = new Array<number>(nActive);
    let maxResidualRadS = 0;
    let l2NormSq = 0;

    for (let i = 0; i < numActuators; i++) {
      const dTheta = deltaThetaTotal[i]!;
      const F = normalizeZero((motorParams[i]!.ratio * dTheta) / substepDt);
      fFull[i] = F;
      if (!Number.isFinite(dTheta) || !Number.isFinite(F)) {
        allFinite = false;
      }
    }

    for (let k = 0; k < nActive; k++) {
      const idx = activeIndices[k]!;
      const Fk = fFull[idx]!;
      fActive[k] = Fk;
      const rk = normalizeZero(Fk - zActive[k]!);
      rActive[k] = rk;
      rFull[idx] = rk;
      if (!Number.isFinite(rk)) {
        allFinite = false;
        maxResidualRadS = Number.POSITIVE_INFINITY;
        l2NormSq = Number.POSITIVE_INFINITY;
      } else {
        const absR = Math.abs(rk);
        if (absR > maxResidualRadS) {
          maxResidualRadS = absR;
        }
        l2NormSq += rk * rk;
      }
    }

    // 6. Actual substep accounting in canonical ID order (Spec 6.2.3)
    const actuatorAccounting: MotorStepAccounting[] = new Array(numActuators);
    let totalBusEnergyJ = 0;
    let totalCopperLossJ = 0;
    let totalGearLossJ = 0;
    let totalDumpEnergyJ = 0;
    let totalBusPowerFromF = 0;

    for (let s = 0; s < summaryOrder.length; s++) {
      const i = summaryOrder[s]!;
      const mp = motorParams[i]!;
      const dTheta = deltaThetaTotal[i]!;
      const I = currentsFull[i]!;
      const u = commandsU[i]!;
      if (allFinite && Number.isFinite(dTheta)) {
        const acct = computeMotorStepAccounting(mp, u, I, dTheta, substepDt, config.pBlendW);
        actuatorAccounting[i] = acct;
        totalBusEnergyJ += acct.busEnergyJ;
        totalCopperLossJ += acct.copperLossJ;
        totalGearLossJ += acct.gearLossJ;
        totalDumpEnergyJ += acct.dumpEnergyJ;
        totalBusPowerFromF += acct.busPowerW;
      } else {
        actuatorAccounting[i] = makeNonFiniteAccounting(mp, u);
      }
    }

    totalBusEnergyJ = normalizeZero(totalBusEnergyJ);
    totalCopperLossJ = normalizeZero(totalCopperLossJ);
    totalGearLossJ = normalizeZero(totalGearLossJ);
    totalDumpEnergyJ = normalizeZero(totalDumpEnergyJ);
    totalBusPowerFromF = normalizeZero(totalBusPowerFromF);
    const totalBusPowerW = allFinite ? normalizeZero(totalBusEnergyJ / substepDt) : Number.NaN;

    if (
      !Number.isFinite(totalBusEnergyJ) ||
      !Number.isFinite(totalBusPowerW) ||
      !Number.isFinite(totalBusPowerFromF) ||
      !Number.isFinite(totalCopperLossJ) ||
      !Number.isFinite(totalGearLossJ) ||
      !Number.isFinite(totalDumpEnergyJ)
    ) {
      allFinite = false;
    }

    const activeContacts = mergedContacts
      ? finalizeMergedContacts(mergedContacts)
      : singleStepContacts;

    // 7. Full Spec 6.2.4 #4 acceptance check (strict, zero relaxation)
    let accepted = true;
    let failureCode: ImplicitSubstepFailureDiagnostic['code'] | null = null;
    let failureMessage: string | null = null;

    if (!allFinite) {
      accepted = false;
      failureCode = 'NON_FINITE_STATE';
      failureMessage = 'Non-finite physics or electrical state during trial evaluation';
    } else if (unwrapAliasRisk) {
      accepted = false;
      failureCode = 'UNWRAP_ALIAS_RISK';
      failureMessage = `Joint deltaTheta (${maxAbsDeltaThetaMicro.toFixed(6)} rad) reached unwrap alias threshold (${config.maxSafeDeltaThetaRad.toFixed(6)} rad)`;
    } else if (maxResidualRadS > config.acceptResidualRadS) {
      accepted = false;
      failureCode = 'CONVERGENCE_FAILED';
      failureMessage = `Residual infinity norm (${maxResidualRadS.toFixed(6)} rad/s) exceeded tolerance (${config.acceptResidualRadS} rad/s)`;
    } else {
      const reservedIntervalsAtF = new Array(nActive);
      const trueIntervalsAtF = new Array(nActive);
      for (let k = 0; k < nActive; k++) {
        reservedIntervalsAtF[k] = computeFeasibleCurrentInterval(
          activeMotorParams[k]!,
          activeCommandsU[k]!,
          fActive[k]!,
          {
            vLimReserveV: config.vLimReserveV,
            pLimReserveW: config.pLimReserveW,
          },
        );
        trueIntervalsAtF[k] = computeFeasibleCurrentInterval(
          activeMotorParams[k]!,
          activeCommandsU[k]!,
          fActive[k]!,
          {
            vLimReserveV: 0,
            pLimReserveW: 0,
          },
        );
      }

      const allocRe = allocateBatteryBudget(
        activeMotorParams,
        activeCommandsU,
        fActive,
        reservedIntervalsAtF,
        mapped.batteryMaxDischargeW,
        motorEnergyRemainingJ,
        substepDt,
        hasBatteryAndPower,
      );

      for (let k = 0; k < nActive; k++) {
        const idx = activeIndices[k]!;
        const motor = activeMotorParams[k]!;
        const u = activeCommandsU[k]!;
        const I = currentsFull[idx]!;
        const tauJ = tauJActive[k]!;
        const Fk = fActive[k]!;
        const dTheta = deltaThetaTotal[idx]!;
        const acct = actuatorAccounting[idx]!;
        const trueIv = trueIntervalsAtF[k]!;

        const iRe = allocRe.currentsA[k]!;
        const tauJRe = computeMotorJointTorqueNm(motor, iRe, Fk, config.pBlendW);

        // Open-circuit consistency check
        if (I === 0) {
          const reserveCurrentBandA =
            motor.resistanceOhm > 0 ? config.vLimReserveV / motor.resistanceOhm : 0;
          const openCircuitThresholdA = Math.max(
            config.acceptCurrentDiffA,
            reserveCurrentBandA + 1e-9,
          );
          if (
            Math.abs(iRe) > config.acceptCurrentDiffA ||
            (alloc.lambda > 0 &&
              alloc.pCapW > 0 &&
              trueIv.feasible &&
              trueIv.lo === 0 &&
              trueIv.hi > 0 &&
              !(alloc.lambda * trueIv.hi < trueIv.lo) &&
              alloc.lambda * trueIv.hi > openCircuitThresholdA)
          ) {
            accepted = false;
            failureCode = 'UNWARRANTED_OPEN_CIRCUIT';
            failureMessage = `Motor ${motor.actuatorId} was open-circuited (I=0) despite feasible demand at actual speed F=${Fk.toFixed(4)} rad/s`;
            break;
          }
        }

        // Fixed-point consistency of current and joint torque at actual speed F
        if (
          Math.abs(iRe - I) > config.acceptCurrentDiffA ||
          Math.abs(tauJRe - tauJ) > config.acceptTorqueDiffNm
        ) {
          accepted = false;
          failureCode = 'CURRENT_TORQUE_MISMATCH';
          failureMessage = `Motor ${motor.actuatorId} mismatch at F=${Fk.toFixed(4)}: |dI|=${Math.abs(iRe - I).toFixed(5)} A, |dTau|=${Math.abs(tauJRe - tauJ).toFixed(5)} N*m`;
          break;
        }

        // Strict physical limits when energized (I !== 0)
        if (I !== 0) {
          const terminalVoltageV = motor.resistanceOhm * I + motor.keVsPerRad * Fk;
          if (Math.abs(terminalVoltageV) > motor.vNominalV + VOLTAGE_LIMIT_EPS_V) {
            accepted = false;
            failureCode = 'VOLTAGE_EXCEEDED';
            failureMessage = `Motor ${motor.actuatorId} terminal voltage |${terminalVoltageV.toFixed(6)} V| exceeded ${motor.vNominalV} V`;
            break;
          }

          const iMaxWinding = motor.tauMaxNm / motor.ktNmPerA;
          const iCmdMax = Math.abs(u) * iMaxWinding;
          if (
            Math.abs(I) > iMaxWinding + CURRENT_LIMIT_EPS_A ||
            Math.abs(I) > iCmdMax + CURRENT_LIMIT_EPS_A ||
            Math.sign(I) !== Math.sign(u)
          ) {
            accepted = false;
            failureCode = 'CURRENT_TORQUE_MISMATCH';
            failureMessage = `Motor ${motor.actuatorId} current ${I.toFixed(6)} A violated winding/command bounds (max=${iMaxWinding.toFixed(4)}, cmd=${iCmdMax.toFixed(4)})`;
            break;
          }

          const shaftPowerAbsW = Math.abs(motor.ktNmPerA * I * Fk);
          if (shaftPowerAbsW > motor.pRatedW + POWER_LIMIT_EPS_W) {
            accepted = false;
            failureCode = 'POWER_EXCEEDED';
            failureMessage = `Motor ${motor.actuatorId} shaft power ${shaftPowerAbsW.toFixed(4)} W exceeded rated ${motor.pRatedW} W`;
            break;
          }
        }

        // Non-negative gear dissipation: check both applied torque Wgear and recomputed Wgear (Spec 6.2.3)
        const wmWorkJ = motor.ktNmPerA * I * motor.ratio * dTheta;
        const wjAppliedJ = tauJ * dTheta;
        const wGearAppliedJ = wmWorkJ - wjAppliedJ;
        if (
          wGearAppliedJ < -config.acceptGearDissipationTolJ ||
          acct.gearLossJ < -config.acceptGearDissipationTolJ
        ) {
          accepted = false;
          failureCode = 'GEAR_DISSIPATION_NEGATIVE';
          failureMessage = `Motor ${motor.actuatorId} negative gear dissipation (applied=${wGearAppliedJ.toExponential(3)} J, actual=${acct.gearLossJ.toExponential(3)} J)`;
          break;
        }
      }

      // Strict shared battery power & remaining energy checks (Spec 6.2.2 & 6.2.4)
      if (accepted) {
        const energyCapJ = Math.max(0, motorEnergyRemainingJ);
        if (
          totalBusPowerFromF > alloc.pCapW + BUDGET_LIMIT_EPS ||
          totalBusPowerW > alloc.pCapW + BUDGET_LIMIT_EPS ||
          totalBusEnergyJ > energyCapJ + BUDGET_LIMIT_EPS
        ) {
          accepted = false;
          failureCode = 'BUDGET_EXCEEDED';
          failureMessage = `Shared battery budget exceeded (P_bus=${totalBusPowerFromF.toFixed(4)} W vs P_cap=${alloc.pCapW.toFixed(4)} W, E_bus=${totalBusEnergyJ.toFixed(6)} J vs E_rem=${energyCapJ.toFixed(6)} J)`;
        }
      }
    }

    return {
      evalId,
      stepped: true,
      accepted,
      allFinite,
      unwrapAliasRisk,
      maxAbsDeltaThetaRad: maxAbsDeltaThetaMicro,
      zActive: [...zActive],
      fFull,
      rActive,
      rFull,
      maxResidualRadS,
      l2NormSq,
      lambda: alloc.lambda,
      pCapW: alloc.pCapW,
      currentsFull,
      totalBusPowerW,
      totalBusEnergyJ,
      totalCopperLossJ,
      totalGearLossJ,
      totalDumpEnergyJ,
      actuatorAccounting,
      activeContacts,
      failureCode,
      failureMessage,
    };
  };

  const finalizeAccepted = (trial: TrialEvaluation): ImplicitSubstepResult => {
    // Spec 6.2.4 #5: guarantee adapter world is at the exact accepted trial state
    if (!trial.stepped || lastSteppedEvalId !== trial.evalId) {
      evalCandidate(trial.zActive);
    }
    return {
      accepted: true,
      evalCount,
      fixedPointIters,
      newtonIters,
      usedFastPath: false,
      maxResidualRadS: trial.maxResidualRadS,
      lambda: trial.lambda,
      pCapW: trial.pCapW,
      totalBusPowerW: trial.totalBusPowerW,
      totalBusEnergyJ: trial.totalBusEnergyJ,
      totalCopperLossJ: trial.totalCopperLossJ,
      totalGearLossJ: trial.totalGearLossJ,
      totalDumpEnergyJ: trial.totalDumpEnergyJ,
      acceptedZ: trial.fFull,
      actuatorAccounting: trial.actuatorAccounting,
      activeContacts: trial.activeContacts,
      maxAbsDeltaThetaRad: trial.maxAbsDeltaThetaRad,
      unwrapAliasRisk: false,
    };
  };

  const finalizeFailure = (trial: TrialEvaluation): ImplicitSubstepResult => {
    // Spec 6.2.4 #5: rollback cleanly to substep start checkpoint so rejected state never leaks
    if (!worldAtStartCp) {
      adapter.restoreCheckpoint(startCp);
      worldAtStartCp = true;
    }
    const code: ImplicitSubstepFailureDiagnostic['code'] =
      trial.failureCode ?? 'CONVERGENCE_FAILED';
    const message =
      trial.failureMessage ??
      `Implicit coupled drive solver failed to converge after ${evalCount} evaluations`;
    return {
      accepted: false,
      evalCount,
      fixedPointIters,
      newtonIters,
      usedFastPath: false,
      maxResidualRadS: trial.maxResidualRadS,
      lambda: trial.lambda,
      pCapW: trial.pCapW,
      totalBusPowerW: trial.totalBusPowerW,
      totalBusEnergyJ: trial.totalBusEnergyJ,
      totalCopperLossJ: trial.totalCopperLossJ,
      totalGearLossJ: trial.totalGearLossJ,
      totalDumpEnergyJ: trial.totalDumpEnergyJ,
      acceptedZ: trial.fFull,
      actuatorAccounting: trial.actuatorAccounting,
      activeContacts: trial.activeContacts,
      maxAbsDeltaThetaRad: trial.maxAbsDeltaThetaRad,
      unwrapAliasRisk: trial.unwrapAliasRisk,
      failureDiagnostic: {
        code,
        message,
        evalCount,
        maxResidualRadS: trial.maxResidualRadS,
        residualsRadS: trial.rFull,
        currentsA: trial.currentsFull,
        lambda: trial.lambda,
        totalBusPowerW: trial.totalBusPowerW,
        pCapW: trial.pCapW,
        activeContactCount: trial.activeContacts.length,
      },
    };
  };

  /**
   * Builds a noise-robust finite-difference Jacobian column-by-column in canonical order.
   * Returns an accepted or non-finite trial immediately if encountered during probing.
   */
  const buildJacobian = (
    base: TrialEvaluation,
    coarseKinkSafe = false,
  ):
    | { readonly kind: 'jacobian'; readonly J: number[][] }
    | { readonly kind: 'accepted'; readonly trial: TrialEvaluation }
    | { readonly kind: 'nonFinite'; readonly trial: TrialEvaluation } => {
    const J: number[][] = Array.from({ length: nActive }, () => new Array<number>(nActive).fill(0));
    for (let col = 0; col < nActive; col++) {
      let h = computeFiniteDiffStep(base.zActive[col]!, base.rActive[col]!, coarseKinkSafe);
      const zPerturbed = [...base.zActive];
      zPerturbed[col] = zPerturbed[col]! + h;
      let probe = evalCandidate(zPerturbed);
      if (probe.accepted) {
        return { kind: 'accepted', trial: probe };
      }
      if (!probe.allFinite || probe.failureCode === 'NON_FINITE_STATE') {
        return { kind: 'nonFinite', trial: probe };
      }

      let colNorm = 0;
      for (let row = 0; row < nActive; row++) {
        const deriv = (probe.rActive[row]! - base.rActive[row]!) / h;
        J[row]![col] = deriv;
        colNorm += Math.abs(deriv);
      }

      // If f32 quantization produced a near-zero column, retry once with a larger deterministic h
      if (colNorm < 1e-6 && evalCount + (nActive - col) < evalCap) {
        const retryMag = Math.max(0.05, 1e-3 * Math.abs(base.zActive[col]!));
        h = base.rActive[col]! < 0 ? -retryMag : retryMag;
        const zRetry = [...base.zActive];
        zRetry[col] = zRetry[col]! + h;
        probe = evalCandidate(zRetry);
        if (probe.accepted) {
          return { kind: 'accepted', trial: probe };
        }
        if (!probe.allFinite || probe.failureCode === 'NON_FINITE_STATE') {
          return { kind: 'nonFinite', trial: probe };
        }
        for (let row = 0; row < nActive; row++) {
          J[row]![col] = (probe.rActive[row]! - base.rActive[row]!) / h;
        }
      }
    }
    return { kind: 'jacobian', J };
  };

  /**
   * Executes one damped Newton + Levenberg-Marquardt + positive-r step from `base`.
   */
  const runNewtonLmStep = (
    base: TrialEvaluation,
    coarseKinkSafe = false,
  ):
    | { readonly kind: 'accepted'; readonly trial: TrialEvaluation }
    | { readonly kind: 'nonFinite'; readonly trial: TrialEvaluation }
    | { readonly kind: 'improved'; readonly trial: TrialEvaluation }
    | { readonly kind: 'stalled' } => {
    const jacRes = buildJacobian(base, coarseKinkSafe);
    if (jacRes.kind === 'accepted' || jacRes.kind === 'nonFinite') {
      return jacRes;
    }
    const J = jacRes.J;
    const negR = base.rActive.map((v) => -v);

    // (a) Raw Newton step with backtracking on L_inf / L_2 merit
    const newtonStep = solveLinearSystemDeterministic(J, negR);
    if (newtonStep !== null && newtonStep.every(Number.isFinite)) {
      for (const alpha of FP_RELAXATION_FACTORS) {
        if (evalCount >= evalCap) break;
        const zTry = new Array<number>(nActive);
        for (let k = 0; k < nActive; k++) {
          zTry[k] = base.zActive[k]! + alpha * newtonStep[k]!;
        }
        const cand = evalCandidate(zTry);
        if (cand.accepted) {
          return { kind: 'accepted', trial: cand };
        }
        if (!cand.allFinite || cand.failureCode === 'NON_FINITE_STATE') {
          return { kind: 'nonFinite', trial: cand };
        }
        if (isBetterMerit(cand, base)) {
          return { kind: 'improved', trial: cand };
        }
      }
    }

    // (b) Levenberg-Marquardt damped normal equations (J^T J + mu * diag) dx = -J^T r
    for (let muIdx = 0; muIdx < LM_MU_SCHEDULE.length && evalCount < evalCap; muIdx++) {
      const mu = LM_MU_SCHEDULE[muIdx]!;
      const lmStep = solveLevenbergMarquardtStep(J, base.rActive, mu);
      if (lmStep === null || !lmStep.every(Number.isFinite)) {
        continue;
      }
      const lmAlphas = [1.0] as const;
      for (const alpha of lmAlphas) {
        if (evalCount >= evalCap) break;
        const zTry = new Array<number>(nActive);
        for (let k = 0; k < nActive; k++) {
          zTry[k] = base.zActive[k]! + alpha * lmStep[k]!;
        }
        const cand = evalCandidate(zTry);
        if (cand.accepted) {
          return { kind: 'accepted', trial: cand };
        }
        if (!cand.allFinite || cand.failureCode === 'NON_FINITE_STATE') {
          return { kind: 'nonFinite', trial: cand };
        }
        if (isBetterMerit(cand, base)) {
          return { kind: 'improved', trial: cand };
        }
      }
    }

    // (c) Positive-r damped relaxation fallback
    for (const alpha of [0.5, 0.125] as const) {
      if (evalCount >= evalCap) break;
      const zTry = new Array<number>(nActive);
      for (let k = 0; k < nActive; k++) {
        zTry[k] = base.zActive[k]! + alpha * base.rActive[k]!;
      }
      const cand = evalCandidate(zTry);
      if (cand.accepted) {
        return { kind: 'accepted', trial: cand };
      }
      if (!cand.allFinite || cand.failureCode === 'NON_FINITE_STATE') {
        return { kind: 'nonFinite', trial: cand };
      }
      if (isBetterMerit(cand, base)) {
        return { kind: 'improved', trial: cand };
      }
    }

    return { kind: 'stalled' };
  };

  // Compute initial guess z0 for active motors (Spec 6.2.4 #1)
  const z0Active = new Array<number>(nActive);
  for (let k = 0; k < nActive; k++) {
    const idx = activeIndices[k]!;
    const prevZ = prevAcceptedZ[idx];
    if (prevDriveMode[idx] === 'drive' && prevZ !== undefined && Number.isFinite(prevZ)) {
      z0Active[k] = normalizeZero(prevZ);
    } else {
      z0Active[k] = normalizeZero(motorParams[idx]!.ratio * initialJointVelocity[idx]!);
    }
  }

  // Step 1: Initial evaluation at z0
  let current = evalCandidate(z0Active);
  if (current.accepted) {
    return finalizeAccepted(current);
  }
  if (!current.allFinite || current.failureCode === 'NON_FINITE_STATE') {
    return finalizeFailure(current);
  }
  let bestByInf = current;

  const trackBest = (cand: TrialEvaluation): void => {
    if (cand.allFinite && cand.maxResidualRadS < bestByInf.maxResidualRadS) {
      bestByInf = cand;
    }
  };

  // Step 2: Fixed-point relaxation z <- z + d * r(z), d in [1, 0.5, 0.25]
  for (let fpIter = 0; fpIter < config.maxFixedPointIters && evalCount < evalCap; fpIter++) {
    let improved = false;
    for (const d of FP_RELAXATION_FACTORS) {
      if (evalCount >= evalCap) {
        break;
      }
      const zTry = new Array<number>(nActive);
      for (let k = 0; k < nActive; k++) {
        zTry[k] = current.zActive[k]! + d * current.rActive[k]!;
      }
      const cand = evalCandidate(zTry);
      if (cand.accepted) {
        fixedPointIters += 1;
        return finalizeAccepted(cand);
      }
      if (!cand.allFinite || cand.failureCode === 'NON_FINITE_STATE') {
        return finalizeFailure(cand);
      }
      trackBest(cand);
      if (cand.maxResidualRadS < current.maxResidualRadS) {
        current = cand;
        fixedPointIters += 1;
        improved = true;
        break;
      }
    }
    if (!improved) {
      break;
    }
  }

  // Step 3: Noise-robust Finite-Difference Jacobian Newton + Levenberg-Marquardt (Spec 6.2.4 #3)
  for (
    let newtIter = 0;
    newtIter < config.maxNewtonIters && evalCount + nActive < evalCap;
    newtIter++
  ) {
    const res = runNewtonLmStep(current);
    if (res.kind === 'accepted') {
      newtonIters += 1;
      return finalizeAccepted(res.trial);
    }
    if (res.kind === 'nonFinite') {
      return finalizeFailure(res.trial);
    }
    if (res.kind === 'improved') {
      current = res.trial;
      trackBest(res.trial);
      newtonIters += 1;
    } else if (evalCount + nActive + 2 < evalCap) {
      const coarseRes = runNewtonLmStep(current, true);
      if (coarseRes.kind === 'accepted') {
        newtonIters += 1;
        return finalizeAccepted(coarseRes.trial);
      }
      if (coarseRes.kind === 'nonFinite') {
        return finalizeFailure(coarseRes.trial);
      }
      if (coarseRes.kind === 'improved') {
        current = coarseRes.trial;
        trackBest(coarseRes.trial);
        newtonIters += 1;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  // Step 4: Targeted coordinate / bracketed bisection-secant polish for near-threshold residuals
  // (strictly within evalCap, reserving budget for Step 5a branch-hop if residual is large)
  const polishEvalBudget =
    bestByInf.maxResidualRadS > 0.05 ? Math.max(evalCount, evalCap - 24) : evalCap;
  if (evalCount < polishEvalBudget) {
    let polishBase = bestByInf;
    let triedPostPolishNewton = false;
    const maxPolishRounds = 6;
    for (let round = 0; round < maxPolishRounds && evalCount < polishEvalBudget; round++) {
      // Find worst residual actuator in canonical order
      let worstIdx = 0;
      let worstAbs = Math.abs(polishBase.rActive[0]!);
      for (let k = 1; k < nActive; k++) {
        const absK = Math.abs(polishBase.rActive[k]!);
        if (absK > worstAbs) {
          worstAbs = absK;
          worstIdx = k;
        }
      }

      let roundImproved = false;
      let prevProbeZ = polishBase.zActive[worstIdx]!;
      let prevProbeR = polishBase.rActive[worstIdx]!;

      // (a) Coupled damped update across all active actuators (preserves shared-bus & multi-contact balance)
      for (const d of POLISH_STEP_FACTORS) {
        if (evalCount >= polishEvalBudget) break;
        const zTry = new Array<number>(nActive);
        for (let k = 0; k < nActive; k++) {
          zTry[k] = polishBase.zActive[k]! + d * polishBase.rActive[k]!;
        }

        const cand = evalCandidate(zTry);
        if (cand.accepted) {
          newtonIters += 1;
          return finalizeAccepted(cand);
        }
        if (!cand.allFinite || cand.failureCode === 'NON_FINITE_STATE') {
          return finalizeFailure(cand);
        }
        trackBest(cand);

        const candZ = cand.zActive[worstIdx]!;
        const candR = cand.rActive[worstIdx]!;
        if (isBetterMerit(cand, polishBase)) {
          polishBase = cand;
          current = cand;
          newtonIters += 1;
          roundImproved = true;
          break;
        }

        // (b) Coupled segment bracketed secant / bisection when worst residual flips sign
        const baseR = polishBase.rActive[worstIdx]!;
        const bracketsZero = (baseR > 0 && candR < 0) || (baseR < 0 && candR > 0);
        if (bracketsZero && evalCount < polishEvalBudget) {
          let zAVec = [...polishBase.zActive];
          let rA = baseR;
          let zBVec = [...cand.zActive];
          let rB = candR;
          for (let bIter = 0; bIter < 6 && evalCount < polishEvalBudget; bIter++) {
            const drB = rB - rA;
            const dzB = zBVec[worstIdx]! - zAVec[worstIdx]!;
            if (Math.abs(dzB) < 1e-12) break;
            const t =
              bIter === 0 && Math.abs(drB) > 1e-9
                ? Math.max(0.05, Math.min(0.95, -rA / drB))
                : 0.5;
            const zBr = new Array<number>(nActive);
            for (let k = 0; k < nActive; k++) {
              zBr[k] = zAVec[k]! + t * (zBVec[k]! - zAVec[k]!);
            }
            const brCand = evalCandidate(zBr);
            if (brCand.accepted) {
              newtonIters += 1;
              return finalizeAccepted(brCand);
            }
            if (!brCand.allFinite || brCand.failureCode === 'NON_FINITE_STATE') {
              return finalizeFailure(brCand);
            }
            trackBest(brCand);
            if (isBetterMerit(brCand, polishBase)) {
              polishBase = brCand;
              current = brCand;
              newtonIters += 1;
              roundImproved = true;
              break;
            }
            const brR = brCand.rActive[worstIdx]!;
            if ((rA > 0 && brR < 0) || (rA < 0 && brR > 0)) {
              zBVec = [...brCand.zActive];
              rB = brR;
            } else {
              zAVec = [...brCand.zActive];
              rA = brR;
            }
          }
          break;
        } else {
          const dr = candR - prevProbeR;
          const dz = candZ - prevProbeZ;
          if (
            evalCount < polishEvalBudget &&
            Math.abs(dr) > 1e-9 &&
            Math.abs(dz) > 1e-9 &&
            Math.abs(candR) < Math.abs(prevProbeR) * 4
          ) {
            const rawStep = (-prevProbeR * dz) / dr;
            const maxStep = Math.max(0.25, 4.0 * Math.abs(prevProbeR), Math.abs(dz));
            if (Number.isFinite(rawStep) && Math.abs(rawStep) <= maxStep) {
              const zSec = [...polishBase.zActive];
              zSec[worstIdx] = prevProbeZ + rawStep;
              const secCand = evalCandidate(zSec);
              if (secCand.accepted) {
                newtonIters += 1;
                return finalizeAccepted(secCand);
              }
              if (!secCand.allFinite || secCand.failureCode === 'NON_FINITE_STATE') {
                return finalizeFailure(secCand);
              }
              trackBest(secCand);
              if (isBetterMerit(secCand, polishBase)) {
                polishBase = secCand;
                current = secCand;
                newtonIters += 1;
                roundImproved = true;
                break;
              }
            }
          }
        }
        prevProbeZ = candZ;
        prevProbeR = candR;
      }

      if (!roundImproved && !triedPostPolishNewton && evalCount + nActive < polishEvalBudget) {
        triedPostPolishNewton = true;
        const res = runNewtonLmStep(polishBase);
        if (res.kind === 'accepted') {
          newtonIters += 1;
          return finalizeAccepted(res.trial);
        }
        if (res.kind === 'nonFinite') {
          return finalizeFailure(res.trial);
        }
        if (res.kind === 'improved') {
          polishBase = res.trial;
          current = res.trial;
          trackBest(res.trial);
          newtonIters += 1;
          roundImproved = true;
        }
      }

      if (!roundImproved) {
        break;
      }
    }
  }

  // Step 4c: Coupled hyperplane crease escape for f32 quantization / contact-flip creases
  // right above acceptResidualRadS (zero relaxation: returns strictly cand.accepted only)
  if (
    nActive > 1 &&
    bestByInf.maxResidualRadS > config.acceptResidualRadS &&
    bestByInf.maxResidualRadS <= 0.003 &&
    evalCount < evalCap
  ) {
    const creaseBase = bestByInf;
    let worstIdx = 0;
    let worstAbs = Math.abs(creaseBase.rActive[0]!);
    for (let k = 1; k < nActive; k++) {
      const absK = Math.abs(creaseBase.rActive[k]!);
      if (absK > worstAbs) {
        worstAbs = absK;
        worstIdx = k;
      }
    }
    const rW = creaseBase.rActive[worstIdx]!;
    const signW = rW >= 0 ? 1 : -1;
    const minDeltaW =
      signW * Math.max(0.05 * config.acceptResidualRadS, worstAbs - 0.96 * config.acceptResidualRadS);
    const deltaW =
      signW * Math.max(0.15 * config.acceptResidualRadS, worstAbs - 0.88 * config.acceptResidualRadS);

    const tryCreaseCandidate = (zTry: number[]): TrialEvaluation | null => {
      const cand = evalCandidate(zTry);
      if (cand.accepted) {
        return cand;
      }
      if (!cand.allFinite || cand.failureCode === 'NON_FINITE_STATE') {
        return cand;
      }
      trackBest(cand);
      return null;
    };

    // Tier 0: ultra-fine 1D probes right across the crease (catches narrow <= tol windows on the opposite side)
    for (const microStep of [0.02, 0.08, 0.18] as const) {
      if (evalCount >= evalCap) break;
      const zTry = [...creaseBase.zActive];
      zTry[worstIdx] = zTry[worstIdx]! + signW * microStep * config.acceptResidualRadS;
      const hit = tryCreaseCandidate(zTry);
      if (hit) {
        if (hit.accepted) {
          newtonIters += 1;
          return finalizeAccepted(hit);
        }
        return finalizeFailure(hit);
      }
    }

    // Tier 1: minimal-disturbance 0.45*tol sibling shifts (keeps trajectory tightly on manifold)
    // Tier 2: same-side (dW = 0) 0.70*tol sibling hyperplane shifts (avoids crossing an adjacent cliff)
    // Tier 3: wider 0.90*tol sibling shifts with minimal worst-axis step (only if Tiers 1-2 missed)
    const tiers: readonly (readonly [number, number])[] = [
      [deltaW, 0.45 * config.acceptResidualRadS],
      [0, 0.70 * config.acceptResidualRadS],
      [minDeltaW, 0.90 * config.acceptResidualRadS],
    ];

    for (const [dW, sibMag] of tiers) {
      if (evalCount >= evalCap) break;

      // Single-sibling hyperplane shifts in canonical order
      for (let sib = 0; sib < nActive && evalCount < evalCap; sib++) {
        if (sib === worstIdx) continue;
        for (const sibSign of [-1, 1] as const) {
          if (evalCount >= evalCap) break;
          const zTry = [...creaseBase.zActive];
          zTry[worstIdx] = zTry[worstIdx]! + dW;
          zTry[sib] = zTry[sib]! + sibSign * sibMag;
          const hit = tryCreaseCandidate(zTry);
          if (hit) {
            if (hit.accepted) {
              newtonIters += 1;
              return finalizeAccepted(hit);
            }
            return finalizeFailure(hit);
          }
        }
      }

      // Sibling corner shifts: enumerate all 2^(nActive-1) corners when nActive <= 4,
      // otherwise uniform + command-sign-aligned corners (deterministic canonical order)
      if (nActive <= 4) {
        const sibCount = nActive - 1;
        const totalMasks = 1 << sibCount;
        for (let mask = 0; mask < totalMasks && evalCount < evalCap; mask++) {
          const zTry = [...creaseBase.zActive];
          let bit = 0;
          for (let k = 0; k < nActive; k++) {
            if (k === worstIdx) {
              zTry[k] = zTry[k]! + dW;
            } else {
              const dir = ((mask >> bit) & 1) === 0 ? -1 : 1;
              zTry[k] = zTry[k]! + dir * sibMag;
              bit += 1;
            }
          }
          const hit = tryCreaseCandidate(zTry);
          if (hit) {
            if (hit.accepted) {
              newtonIters += 1;
              return finalizeAccepted(hit);
            }
            return finalizeFailure(hit);
          }
        }
      } else {
        for (const alignCmd of [false, true] as const) {
          for (const sibSign of [-1, 1] as const) {
            if (evalCount >= evalCap) break;
            const zTry = [...creaseBase.zActive];
            for (let k = 0; k < nActive; k++) {
              if (k === worstIdx) {
                zTry[k] = zTry[k]! + dW;
              } else {
                const dir = alignCmd && activeCommandsU[k]! < 0 ? -sibSign : sibSign;
                zTry[k] = zTry[k]! + dir * sibMag;
              }
            }
            const hit = tryCreaseCandidate(zTry);
            if (hit) {
              if (hit.accepted) {
                newtonIters += 1;
                return finalizeAccepted(hit);
              }
              return finalizeFailure(hit);
            }
          }
        }
      }
    }
  }

  // Step 5a: Contact stick-slip branch-hop via unguarded full fixed-point continuation (z <- F(z))
  // Escapes narrow contact islands where merit temporarily spikes, then polishes with Newton/LM
  if (evalCount + nActive + 2 < evalCap) {
    let hopCurr = bestByInf;
    for (let hop = 0; hop < 4 && evalCount < evalCap; hop++) {
      const zHop = new Array<number>(nActive);
      const stepFactor = hop < 2 ? 1.0 : 0.5;
      for (let k = 0; k < nActive; k++) {
        zHop[k] = hopCurr.zActive[k]! + stepFactor * hopCurr.rActive[k]!;
      }
      const cand = evalCandidate(zHop);
      if (cand.accepted) {
        fixedPointIters += 1;
        return finalizeAccepted(cand);
      }
      if (!cand.allFinite || cand.failureCode === 'NON_FINITE_STATE') {
        return finalizeFailure(cand);
      }
      trackBest(cand);
      hopCurr = cand;
    }

    for (
      let hopNewt = 0;
      hopNewt < 3 && evalCount + nActive < evalCap;
      hopNewt++
    ) {
      const res = runNewtonLmStep(hopCurr);
      if (res.kind === 'accepted') {
        newtonIters += 1;
        return finalizeAccepted(res.trial);
      }
      if (res.kind === 'nonFinite') {
        return finalizeFailure(res.trial);
      }
      if (res.kind === 'improved') {
        hopCurr = res.trial;
        trackBest(res.trial);
        newtonIters += 1;
      } else {
        break;
      }
    }
  }

  // Step 5b: Discontinuity / local-minimum escape restart (strictly within evalCap)
  // Uses z = 0 when high-speed, or physical initialJointVelocity when low-speed & distinct from z0
  let maxAbsZ = 0;
  for (let k = 0; k < nActive; k++) {
    const absZ = Math.abs(bestByInf.zActive[k]!);
    if (absZ > maxAbsZ) {
      maxAbsZ = absZ;
    }
  }

  const restartSeed =
    maxAbsZ > 1.0
      ? new Array<number>(nActive).fill(0)
      : activeIndices.map((idx) =>
          normalizeZero(motorParams[idx]!.ratio * initialJointVelocity[idx]!),
        );
  let seedDiff = 0;
  for (let k = 0; k < nActive; k++) {
    const d = Math.abs(restartSeed[k]! - bestByInf.zActive[k]!);
    if (d > seedDiff) seedDiff = d;
  }

  if ((maxAbsZ > 1.0 || seedDiff > 1e-4) && evalCount < evalCap) {
    let restartCurr = evalCandidate(restartSeed);
    if (restartCurr.accepted) {
      newtonIters += 1;
      return finalizeAccepted(restartCurr);
    }
    if (!restartCurr.allFinite || restartCurr.failureCode === 'NON_FINITE_STATE') {
      return finalizeFailure(restartCurr);
    }
    trackBest(restartCurr);

    const maxRestartIters = Math.min(3, Math.max(2, config.maxNewtonIters));
    for (
      let rIter = 0;
      rIter < maxRestartIters && evalCount + nActive < evalCap;
      rIter++
    ) {
      const res = runNewtonLmStep(restartCurr);
      if (res.kind === 'accepted') {
        newtonIters += 1;
        return finalizeAccepted(res.trial);
      }
      if (res.kind === 'nonFinite') {
        return finalizeFailure(res.trial);
      }
      if (res.kind === 'improved') {
        restartCurr = res.trial;
        trackBest(res.trial);
        newtonIters += 1;
      } else {
        break;
      }
    }
  }

  return finalizeFailure(bestByInf);
}
