import RAPIER from '@dimforge/rapier3d-deterministic';

// ============================================================================
// Catalog Constants & Types (FORGE ARENA design v1.3, Section 4 & 6.2)
// ============================================================================

export interface MotorSpec {
  readonly sku: string;
  readonly pRated: number; // W (shaft continuous equivalent)
  readonly vNominal: number; // V (24V fixed in V1)
  readonly tauMax: number; // N·m (motor shaft max torque)
  readonly R: number; // Ohm
  readonly Kt: number; // N·m/A
  readonly Ke: number; // V·s/rad (= Kt in SI)
}

export const CATALOG_MOTORS: Readonly<Record<'M200' | 'M400', MotorSpec>> = {
  M200: {
    sku: 'M200',
    pRated: 200,
    vNominal: 24,
    tauMax: 0.8,
    R: 0.7,
    Kt: 0.0382,
    Ke: 0.0382,
  },
  M400: {
    sku: 'M400',
    pRated: 400,
    vNominal: 24,
    tauMax: 1.6,
    R: 0.35,
    Kt: 0.0382,
    Ke: 0.0382,
  },
};

export type GearRatio = 1 | 3 | 5 | 10 | 20;

export const GEAR_EFFICIENCY: Readonly<Record<GearRatio, number>> = {
  1: 0.95,
  3: 0.92,
  5: 0.9,
  10: 0.87,
  20: 0.82,
};

export interface WheelSpec {
  readonly sku: string;
  readonly radius: number; // m
  readonly width: number; // m
  readonly mass: number; // kg
  readonly inertiaAxial: number; // kg·m² (I_x = 0.5*m*r^2)
  readonly inertiaRadial: number; // kg·m² (I_y = I_z = m/12*(3*r^2 + width^2))
}

function makeWheelSpec(sku: string, radius: number, width: number, mass: number): WheelSpec {
  return {
    sku,
    radius,
    width,
    mass,
    inertiaAxial: 0.5 * mass * radius * radius,
    inertiaRadial: (mass / 12) * (3 * radius * radius + width * width),
  };
}

export const CATALOG_WHEELS: Readonly<Record<'W090' | 'W140' | 'W210', WheelSpec>> = {
  W090: makeWheelSpec('W090', 0.09, 0.055, 0.4),
  W140: makeWheelSpec('W140', 0.14, 0.08, 0.85),
  W210: makeWheelSpec('W210', 0.21, 0.11, 1.8),
};

export interface BatterySpec {
  readonly sku: string;
  readonly energyJ: number;
  readonly vNominal: number;
  readonly maxDischargeW: number;
}

export const CATALOG_BATTERIES: Readonly<Record<'B30' | 'B50' | 'B100' | 'B200', BatterySpec>> = {
  B30: { sku: 'B30', energyJ: 108_000, vNominal: 24, maxDischargeW: 1000 },
  B50: { sku: 'B50', energyJ: 180_000, vNominal: 24, maxDischargeW: 2000 },
  B100: { sku: 'B100', energyJ: 360_000, vNominal: 24, maxDischargeW: 1000 },
  B200: { sku: 'B200', energyJ: 720_000, vNominal: 24, maxDischargeW: 2000 },
};

// Numerical reserve & acceptance constants (Section 6.2.1–6.2.4)
export const V_NOMINAL = 24.0;
export const V_LIM_RESERVE = 0.002;
export const P_LIM_RESERVE = 0.02;
export const P_BLEND_DEFAULT = 1.0;
export const COMPUTER_POWER_W = 2.0;

export const ACCEPT_RESIDUAL_RAD_S = 0.001;
export const ACCEPT_CURRENT_DIFF_A = 0.002;
export const ACCEPT_TORQUE_DIFF_NM = 0.002;
export const ACCEPT_GEAR_DISSIPATION_TOL_J = 1e-8;
export const BISECTION_ITERATIONS = 24;

// ============================================================================
// Quaternion & Vector Helpers (for exact relative hinge Δθ measurement)
// ============================================================================

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export function quatConjugate(q: Quat): Quat {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

export function quatMultiply(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

export function rotateVecByQuat(q: Quat, v: Vec3): Vec3 {
  const qv: Quat = { x: v.x, y: v.y, z: v.z, w: 0 };
  const res = quatMultiply(quatMultiply(q, qv), quatConjugate(q));
  return { x: res.x, y: res.y, z: res.z };
}

/**
 * Computes the signed relative hinge angle increment Δθ (rad) of body B with
 * respect to body A about A's local unit axis `axisA`, over a single substep.
 * Valid for |Δθ| < π.
 */
export function computeRelativeHingeDeltaTheta(
  qA0: Quat,
  qB0: Quat,
  qA1: Quat,
  qB1: Quat,
  axisA: Vec3,
): number {
  const qRel0 = quatMultiply(quatConjugate(qA0), qB0);
  const qRel1 = quatMultiply(quatConjugate(qA1), qB1);
  // Relative rotation expressed in parent body A's frame: qRel1 = qDelta * qRel0 => qDelta = qRel1 * qRel0^*
  const qDelta = quatMultiply(qRel1, quatConjugate(qRel0));
  const sinHalf = qDelta.x * axisA.x + qDelta.y * axisA.y + qDelta.z * axisA.z;
  const cosHalf = qDelta.w;
  return 2 * Math.atan2(sinHalf, cosHalf);
}

// ============================================================================
// Section 6.2.1: Local Electrical Model (Current Bounds)
// ============================================================================

export interface LocalCurrentBounds {
  readonly sign: -1 | 0 | 1;
  readonly lo: number; // >= 0, magnitude in commanded sign direction
  readonly hi: number; // >= 0, magnitude in commanded sign direction
  readonly isOpenCircuit: boolean;
  readonly iReqAbs: number;
}

/**
 * Computes the feasible current magnitude interval [lo, hi] (in the commanded sign
 * direction) for a single motor at candidate motor-side average angular velocity `wm`.
 *
 * Intersects:
 *  - Terminal voltage: |R*I + Ke*wm| <= vLim
 *  - Winding limit:    |I| <= tauMax / Kt
 *  - Shaft rating:     |Kt*I*wm| <= pLim
 *  - Commanded drive:  sign(I) = sign(u), |I| <= |u| * tauMax / Kt
 *
 * Returns open circuit (lo=0, hi=0, isOpenCircuit=true) if u=0 or intersection is empty.
 */
export function computeLocalCurrentBounds(
  motor: MotorSpec,
  ratio: number,
  u: number,
  wm: number,
  vLim: number = motor.vNominal - V_LIM_RESERVE,
  pLim: number = motor.pRated - P_LIM_RESERVE,
): LocalCurrentBounds {
  if (
    !Number.isFinite(u) ||
    !Number.isFinite(wm) ||
    !Number.isFinite(ratio) ||
    ratio <= 0 ||
    !Number.isFinite(vLim) ||
    !Number.isFinite(pLim) ||
    vLim < 0 ||
    pLim < 0 ||
    u === 0
  ) {
    return { sign: 0, lo: 0, hi: 0, isOpenCircuit: true, iReqAbs: 0 };
  }

  const uClamped = Math.max(-1, Math.min(1, u));
  const sign: -1 | 1 = uClamped > 0 ? 1 : -1;
  const iMaxWinding = motor.tauMax / motor.Kt;
  const iReqAbs = Math.abs(uClamped) * iMaxWinding;

  // Command & winding upper bound
  let hi = Math.min(iReqAbs, iMaxWinding);

  // Shaft power rating: |Kt * I * wm| <= pLim
  const absKtWm = motor.Kt * Math.abs(wm);
  if (absKtWm > 0) {
    hi = Math.min(hi, pLim / absKtWm);
  }

  // Terminal voltage: |R*(s*x) + Ke*wm| <= vLim
  // Equivalent to: -vLim <= R*x + s*Ke*wm <= vLim
  const eSigned = sign * motor.Ke * wm;
  const vLo = (-vLim - eSigned) / motor.R;
  const vHi = (vLim - eSigned) / motor.R;

  const lo = Math.max(0, vLo);
  hi = Math.min(hi, vHi);

  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi || hi <= 0) {
    return { sign, lo: 0, hi: 0, isOpenCircuit: true, iReqAbs };
  }

  return {
    sign,
    lo,
    hi,
    isOpenCircuit: false,
    iReqAbs,
  };
}

// ============================================================================
// Section 6.2.2: Shared Battery Budget Allocation (Fixed 24-iter Bisection)
// ============================================================================

export interface BatteryAllocationMotorInput {
  readonly motor: MotorSpec;
  readonly ratio: number;
  readonly u: number;
  readonly wm: number;
  readonly bounds?: LocalCurrentBounds;
  readonly vLim?: number;
  readonly pLim?: number;
}

export interface BatteryAllocationResult {
  readonly lambda: number;
  readonly pCap: number;
  readonly pGuard: number;
  readonly pAlloc: number;
  readonly totalBusPower: number;
  readonly currents: readonly number[];
  readonly busPowers: readonly number[];
  readonly isOpenCircuit: readonly boolean[];
  readonly bounds: readonly LocalCurrentBounds[];
  readonly bisectionIterations: number;
}

function evaluateAllocationAtLambda(
  motors: readonly BatteryAllocationMotorInput[],
  boundsList: readonly LocalCurrentBounds[],
  lambda: number,
): {
  totalBusPower: number;
  currents: number[];
  busPowers: number[];
  isOpenCircuit: boolean[];
} {
  const n = motors.length;
  const currents = new Array<number>(n);
  const busPowers = new Array<number>(n);
  const isOpenCircuit = new Array<boolean>(n);
  let totalBusPower = 0;

  for (let i = 0; i < n; i++) {
    const m = motors[i]!;
    const b = boundsList[i]!;
    if (b.isOpenCircuit || lambda <= 0 || lambda * b.hi < b.lo) {
      currents[i] = 0;
      busPowers[i] = 0;
      isOpenCircuit[i] = true;
    } else {
      const I = b.sign * lambda * b.hi;
      // Per-motor max(0, ...) — regenerative offsetting across motors is forbidden
      const p = Math.max(0, m.motor.R * I * I + m.motor.Ke * m.wm * I);
      currents[i] = I;
      busPowers[i] = p;
      isOpenCircuit[i] = false;
      totalBusPower += p;
    }
  }

  return { totalBusPower, currents, busPowers, isOpenCircuit };
}

/**
 * Solves the 1D shared battery budget allocation problem (Section 6.2.2).
 *
 * - P_guard = min(0.1, pCap * 1e-4) (0 if pCap <= 0)
 * - P_alloc = max(0, pCap - P_guard)
 * - If all motors at lambda = 1 fit within P_alloc, returns lambda = 1 immediately.
 * - Otherwise executes exactly 24 iterations of bisection maintaining a feasible lower
 *   bound `lo` and infeasible upper bound `hi`, returning `lambda = lo`.
 */
export function solveBatteryAllocation(
  motors: readonly BatteryAllocationMotorInput[],
  pCapInput: number,
): BatteryAllocationResult {
  const pCap = Number.isFinite(pCapInput) && pCapInput > 0 ? pCapInput : 0;
  const pGuard = pCap <= 0 ? 0 : Math.min(0.1, pCap * 1e-4);
  const pAlloc = Math.max(0, pCap - pGuard);

  const boundsList: LocalCurrentBounds[] = motors.map((m) =>
    m.bounds ??
    computeLocalCurrentBounds(
      m.motor,
      m.ratio,
      m.u,
      m.wm,
      m.vLim ?? m.motor.vNominal - V_LIM_RESERVE,
      m.pLim ?? m.motor.pRated - P_LIM_RESERVE,
    ),
  );

  // Check lambda = 1 first: if within P_alloc, MUST return lambda = 1
  const atOne = evaluateAllocationAtLambda(motors, boundsList, 1.0);
  if (atOne.totalBusPower <= pAlloc) {
    return {
      lambda: 1.0,
      pCap,
      pGuard,
      pAlloc,
      totalBusPower: atOne.totalBusPower,
      currents: atOne.currents,
      busPowers: atOne.busPowers,
      isOpenCircuit: atOne.isOpenCircuit,
      bounds: boundsList,
      bisectionIterations: 0,
    };
  }

  // Fixed 24-iteration bisection: lo is always feasible, hi is always infeasible
  let lo = 0.0;
  let hi = 1.0;
  for (let iter = 0; iter < BISECTION_ITERATIONS; iter++) {
    const mid = 0.5 * (lo + hi);
    const evalMid = evaluateAllocationAtLambda(motors, boundsList, mid);
    if (evalMid.totalBusPower <= pAlloc) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const finalEval = evaluateAllocationAtLambda(motors, boundsList, lo);
  return {
    lambda: lo,
    pCap,
    pGuard,
    pAlloc,
    totalBusPower: finalEval.totalBusPower,
    currents: finalEval.currents,
    busPowers: finalEval.busPowers,
    isOpenCircuit: finalEval.isOpenCircuit,
    bounds: boundsList,
    bisectionIterations: BISECTION_ITERATIONS,
  };
}

// ============================================================================
// Section 6.2.3: Reaction Torque, Blended Gear Efficiency & Energy Accounting
// ============================================================================

export interface BlendedGearTorqueResult {
  readonly tauM: number; // N·m (motor shaft torque = Kt * I)
  readonly wm: number; // rad/s (motor-side speed = ratio * w)
  readonly p0: number; // W (motor-side mechanical power = tauM * wm)
  readonly a: number; // clamp(p0 / Pblend, 0, 1)
  readonly b: number; // clamp(-p0 / Pblend, 0, 1)
  readonly f: number; // 1 - (1 - eta)*a + (1/eta - 1)*b
  readonly tauJ: number; // N·m (joint-side torque = ratio * tauM * f)
  readonly Wm: number; // J (motor-side mechanical work = tauM * wm * dt)
  readonly Wj: number; // J (joint-side mechanical work = tauJ * w * dt)
  readonly Wgear: number; // J (gear dissipation = Wm - Wj >= 0)
  readonly E_cu: number; // J (copper loss = R * I^2 * dt)
  readonly E_bus: number; // J (battery bus draw = max(0, Wm + E_cu))
  readonly E_dump: number; // J (braking resistor dissipation = max(0, -(Wm + E_cu)))
  readonly V_avg: number; // V (average terminal voltage = R*I + Ke*wm)
}

function clamp01(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x;
}

/**
 * Computes passive-blended gear output torque and energy accounting (Section 6.2.3).
 *
 * Guarantees Wgear = Wm - Wj >= 0 for all I, w, eta ∈ (0, 1], and exact conservation:
 *   E_bus - E_dump = Wj + Wgear + E_cu.
 */
export function computeBlendedGearTorque(
  motor: MotorSpec,
  ratio: number,
  eta: number,
  I: number,
  w: number,
  Pblend: number = P_BLEND_DEFAULT,
  dt: number = 1 / 240,
): BlendedGearTorqueResult {
  const tauM = motor.Kt * I;
  const wm = ratio * w;
  const p0 = tauM * wm;
  const a = clamp01(p0 / Pblend);
  const b = clamp01(-p0 / Pblend);
  const f = 1 - (1 - eta) * a + (1 / eta - 1) * b;
  const tauJ = ratio * tauM * f;

  const deltaTheta = w * dt;
  const Wm = tauM * ratio * deltaTheta;
  const Wj = tauJ * deltaTheta;
  const Wgear = Wm - Wj;

  const E_cu = motor.R * I * I * dt;
  const E_bus = Math.max(0, Wm + E_cu);
  const E_dump = Math.max(0, -(Wm + E_cu));
  const V_avg = motor.R * I + motor.Ke * wm;

  return {
    tauM,
    wm,
    p0,
    a,
    b,
    f,
    tauJ,
    Wm,
    Wj,
    Wgear,
    E_cu,
    E_bus,
    E_dump,
    V_avg,
  };
}

// ============================================================================
// Section 6.2.4: Coupled Implicit Reference Solver (Checkpoint-Based)
// ============================================================================

export interface CoupledMotorConfig {
  readonly id: string;
  readonly motor: MotorSpec;
  readonly ratio: number;
  readonly eta: number;
  readonly u: number; // signed drive in [-1, 1]
  readonly initialMotorSpeedRadS: number; // z0_i (prev accepted avg speed or start speed)
}

export interface CoupledStepFnResult {
  /** Actual relative joint angle increments Δθ_i (rad) for each motor in config order */
  readonly deltaThetas: readonly number[];
}

export type CoupledStepFn = (
  trialWorld: RAPIER.World,
  jointTorques: readonly number[],
) => CoupledStepFnResult;

export interface CoupledImplicitSolverOptions {
  readonly dt: number; // internal substep δ (e.g. 1/240)
  readonly pCap: number; // available motor power budget W
  readonly motors: readonly CoupledMotorConfig[];
  readonly pBlend?: number;
  readonly vLimAlloc?: number; // default 24 - 0.002
  readonly pLimReserve?: number; // default 0.02
  readonly maxRelaxationUpdates?: number; // default 3
  readonly maxNewtonUpdates?: number; // default 4
  readonly residualTolRadS?: number; // default 0.001
  readonly currentDiffTolA?: number; // default 0.002
  readonly torqueDiffTolNm?: number; // default 0.002
  readonly gearDissipationTolJ?: number; // default 1e-8
}

export interface CoupledMotorEnergySummary {
  readonly id: string;
  readonly currentA: number;
  readonly torqueNm: number;
  readonly deltaThetaRad: number;
  readonly motorSpeedRadS: number;
  readonly terminalVoltageV: number;
  readonly Wm: number;
  readonly Wj: number;
  readonly Wgear: number;
  readonly E_cu: number;
  readonly E_bus: number;
  readonly E_dump: number;
  readonly isOpenCircuit: boolean;
}

export interface CoupledImplicitStepResult {
  readonly accepted: boolean;
  /** Caller takes ownership of `world` when accepted === true and must free old world */
  readonly world: RAPIER.World | null;
  readonly z: readonly number[]; // motor-side candidate speeds (all motors)
  readonly F: readonly number[]; // actual motor-side average speeds g_i * Δθ_i / δ
  readonly residuals: readonly number[]; // F_i - z_i
  readonly maxResidual: number;
  readonly lambda: number;
  readonly motorSummaries: readonly CoupledMotorEnergySummary[];
  readonly totalBusEnergyJ: number;
  readonly totalBusPowerW: number;
  readonly totalCopperLossJ: number;
  readonly totalGearLossJ: number;
  readonly totalDumpEnergyJ: number;
  readonly evalCount: number;
  readonly relaxationUpdates: number;
  readonly newtonUpdates: number;
  readonly failureReason: string | null;
  readonly elapsedMs: number;
}

const STEP_SCALES: readonly number[] = [1, 0.5, 0.25, 0.125, 0.0625];

/**
 * Deterministic f64 Gaussian elimination with partial pivoting for J * x = b.
 * Returns null if singular or non-finite.
 */
function solveLinearSystemF64(
  J: readonly (readonly number[])[],
  b: readonly number[],
): number[] | null {
  const n = b.length;
  const A: number[][] = Array.from({ length: n }, (_, i) => [...J[i]!, b[i]!]);

  for (let col = 0; col < n; col++) {
    // Partial pivoting (deterministic tie-break: first max index)
    let pivotRow = col;
    let maxAbs = Math.abs(A[col]![col]!);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(A[row]![col]!);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = row;
      }
    }

    if (!Number.isFinite(maxAbs) || maxAbs < 1e-12) {
      return null;
    }

    if (pivotRow !== col) {
      const tmp = A[col]!;
      A[col] = A[pivotRow]!;
      A[pivotRow] = tmp;
    }

    const pivotVal = A[col]![col]!;
    for (let row = col + 1; row < n; row++) {
      const factor = A[row]![col]! / pivotVal;
      A[row]![col] = 0;
      for (let k = col + 1; k <= n; k++) {
        A[row]![k] = A[row]![k]! - factor * A[col]![k]!;
      }
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let sum = A[row]![n]!;
    for (let k = row + 1; k < n; k++) {
      sum -= A[row]![k]! * x[k]!;
    }
    const val = sum / A[row]![row]!;
    if (!Number.isFinite(val)) {
      return null;
    }
    x[row] = val;
  }

  return x;
}

interface EvalCandidate {
  world: RAPIER.World;
  zActive: number[];
  zFull: number[];
  fFull: number[];
  rActive: number[];
  rFull: number[];
  maxResidual: number;
  lambda: number;
  currentsFull: number[];
  torquesFull: number[];
  isOpenCircuitFull: boolean[];
  deltaThetasFull: number[];
  accepted: boolean;
  failureReason: string | null;
  motorSummaries: CoupledMotorEnergySummary[];
  totalBusEnergyJ: number;
  totalBusPowerW: number;
  totalCopperLossJ: number;
  totalGearLossJ: number;
  totalDumpEnergyJ: number;
}

/**
 * Reference coupled implicit solver (FORGE ARENA v1.3, Section 6.2.4).
 *
 * Uses Rapier `takeSnapshot` / `World.restoreSnapshot` so every candidate evaluation
 * starts from the exact same substep checkpoint.
 *
 * Memory contract:
 *  - Rejected trial worlds are immediately `.free()`d.
 *  - When `result.accepted === true`, `result.world` is the newly stepped world
 *    (caller must replace its world reference and `.free()` the old world).
 *  - When `result.accepted === false`, `result.world` is `null` and the original
 *    `world` passed in remains untouched.
 */
let sharedSerializationPipeline: RAPIER.SerializationPipeline | null = null;

export function getSharedSerializationPipeline(): RAPIER.SerializationPipeline {
  if (!sharedSerializationPipeline) {
    sharedSerializationPipeline = new RAPIER.SerializationPipeline();
  }
  return sharedSerializationPipeline;
}

export function disposeSharedSerializationPipeline(): void {
  if (sharedSerializationPipeline) {
    sharedSerializationPipeline.free();
    sharedSerializationPipeline = null;
  }
}

/**
 * Restores a Rapier World from a snapshot Uint8Array using a reusable SerializationPipeline
 * and explicitly freeing the intermediate RawDeserializedWorld to prevent WASM memory leaks.
 */
export function restoreWorldFromSnapshot(
  pipeline: RAPIER.SerializationPipeline,
  snapshot: Uint8Array,
): RAPIER.World {
  const raw = pipeline.raw.deserializeAll(snapshot);
  if (!raw) {
    throw new Error('Failed to deserialize Rapier snapshot');
  }
  try {
    return RAPIER.World.fromRaw(raw);
  } finally {
    raw.free();
  }
}

export function solveCoupledImplicitStep(
  world: RAPIER.World,
  stepFn: CoupledStepFn,
  options: CoupledImplicitSolverOptions,
): CoupledImplicitStepResult {
  const tStart = performance.now();
  const {
    dt,
    pCap,
    motors,
    pBlend = P_BLEND_DEFAULT,
    vLimAlloc = V_NOMINAL - V_LIM_RESERVE,
    pLimReserve = P_LIM_RESERVE,
    maxRelaxationUpdates = 3,
    maxNewtonUpdates = 4,
    residualTolRadS = ACCEPT_RESIDUAL_RAD_S,
    currentDiffTolA = ACCEPT_CURRENT_DIFF_A,
    torqueDiffTolNm = ACCEPT_TORQUE_DIFF_NM,
    gearDissipationTolJ = ACCEPT_GEAR_DISSIPATION_TOL_J,
  } = options;

  const numMotors = motors.length;
  const activeIndices: number[] = [];
  for (let i = 0; i < numMotors; i++) {
    if (motors[i]!.u !== 0) {
      activeIndices.push(i);
    }
  }

  // Fast path: no motors or all drive commands are 0 -> single step in-place, zero snapshot/restore
  if (activeIndices.length === 0) {
    const zeroTorques = new Array<number>(numMotors).fill(0);
    const { deltaThetas } = stepFn(world, zeroTorques);
    const fFull = motors.map((m, i) => (m.ratio * deltaThetas[i]!) / dt);
    const summaries: CoupledMotorEnergySummary[] = motors.map((m, i) => ({
      id: m.id,
      currentA: 0,
      torqueNm: 0,
      deltaThetaRad: deltaThetas[i]!,
      motorSpeedRadS: fFull[i]!,
      terminalVoltageV: m.motor.Ke * fFull[i]!,
      Wm: 0,
      Wj: 0,
      Wgear: 0,
      E_cu: 0,
      E_bus: 0,
      E_dump: 0,
      isOpenCircuit: true,
    }));
    const allFinite = deltaThetas.every(Number.isFinite) && fFull.every(Number.isFinite);
    if (!allFinite) {
      return {
        accepted: false,
        world: null,
        z: new Array<number>(numMotors).fill(0),
        F: fFull,
        residuals: new Array<number>(numMotors).fill(0),
        maxResidual: Number.POSITIVE_INFINITY,
        lambda: 1,
        motorSummaries: summaries,
        totalBusEnergyJ: 0,
        totalBusPowerW: 0,
        totalCopperLossJ: 0,
        totalGearLossJ: 0,
        totalDumpEnergyJ: 0,
        evalCount: 1,
        relaxationUpdates: 0,
        newtonUpdates: 0,
        failureReason: 'NON_FINITE_STATE',
        elapsedMs: performance.now() - tStart,
      };
    }
    return {
      accepted: true,
      world,
      z: fFull,
      F: fFull,
      residuals: new Array<number>(numMotors).fill(0),
      maxResidual: 0,
      lambda: 1,
      motorSummaries: summaries,
      totalBusEnergyJ: 0,
      totalBusPowerW: 0,
      totalCopperLossJ: 0,
      totalGearLossJ: 0,
      totalDumpEnergyJ: 0,
      evalCount: 1,
      relaxationUpdates: 0,
      newtonUpdates: 0,
      failureReason: null,
      elapsedMs: performance.now() - tStart,
    };
  }

  // Freeze substep start checkpoint and reuse module-level SerializationPipeline
  const pipeline = getSharedSerializationPipeline();
  const snapshot = world.takeSnapshot();
  const nActive = activeIndices.length;
  let evalCount = 0;
  let relaxationUpdates = 0;
  let newtonUpdates = 0;

  const evaluate = (zActive: readonly number[]): EvalCandidate => {
    evalCount++;

    // 1. Compute currents & torques at candidate zActive (Section 6.2.1–6.2.3)
    const activeAllocInputs: BatteryAllocationMotorInput[] = activeIndices.map((idx, aIdx) => {
      const cfg = motors[idx]!;
      return {
        motor: cfg.motor,
        ratio: cfg.ratio,
        u: cfg.u,
        wm: zActive[aIdx]!,
        vLim: vLimAlloc,
        pLim: Math.max(0, cfg.motor.pRated - pLimReserve),
      };
    });

    const alloc = solveBatteryAllocation(activeAllocInputs, pCap);

    const zFull = new Array<number>(numMotors).fill(0);
    const currentsFull = new Array<number>(numMotors).fill(0);
    const torquesFull = new Array<number>(numMotors).fill(0);
    const isOpenCircuitFull = new Array<boolean>(numMotors).fill(true);

    for (let aIdx = 0; aIdx < nActive; aIdx++) {
      const idx = activeIndices[aIdx]!;
      const cfg = motors[idx]!;
      const wmCand = zActive[aIdx]!;
      const I = alloc.currents[aIdx]!;
      const gear = computeBlendedGearTorque(
        cfg.motor,
        cfg.ratio,
        cfg.eta,
        I,
        wmCand / cfg.ratio,
        pBlend,
        dt,
      );
      zFull[idx] = wmCand;
      currentsFull[idx] = I;
      torquesFull[idx] = gear.tauJ;
      isOpenCircuitFull[idx] = alloc.isOpenCircuit[aIdx]!;
    }

    // 2. Restore checkpoint & step world once
    const trialWorld = restoreWorldFromSnapshot(pipeline, snapshot);
    const { deltaThetas } = stepFn(trialWorld, torquesFull);

    // 3. Measure actual motor-side speeds F_i = g_i * Δθ_i / δ & residuals
    const fFull = new Array<number>(numMotors);
    const rFull = new Array<number>(numMotors).fill(0);
    const rActive = new Array<number>(nActive);
    let maxResidual = 0;
    let allFinite = true;

    for (let i = 0; i < numMotors; i++) {
      const dTheta = deltaThetas[i]!;
      const F = (motors[i]!.ratio * dTheta) / dt;
      fFull[i] = F;
      if (!Number.isFinite(dTheta) || !Number.isFinite(F)) {
        allFinite = false;
      }
    }

    for (let aIdx = 0; aIdx < nActive; aIdx++) {
      const idx = activeIndices[aIdx]!;
      const r = fFull[idx]! - zActive[aIdx]!;
      rActive[aIdx] = r;
      rFull[idx] = r;
      if (!Number.isFinite(r)) {
        allFinite = false;
        maxResidual = Number.POSITIVE_INFINITY;
      } else {
        const absR = Math.abs(r);
        if (absR > maxResidual) maxResidual = absR;
      }
    }

    // 4. Actual energy accounting at actual displacement Δθ
    const motorSummaries: CoupledMotorEnergySummary[] = new Array(numMotors);
    let totalBusEnergyJ = 0;
    let totalCopperLossJ = 0;
    let totalGearLossJ = 0;
    let totalDumpEnergyJ = 0;

    for (let i = 0; i < numMotors; i++) {
      const cfg = motors[i]!;
      const I = currentsFull[i]!;
      const tauJ = torquesFull[i]!;
      const dTheta = deltaThetas[i]!;
      const F = fFull[i]!;
      const Wm = cfg.motor.Kt * I * cfg.ratio * dTheta;
      const Wj = tauJ * dTheta;
      const Wgear = Wm - Wj;
      const E_cu = cfg.motor.R * I * I * dt;
      const E_bus = Math.max(0, Wm + E_cu);
      const E_dump = Math.max(0, -(Wm + E_cu));
      const V_avg = cfg.motor.R * I + cfg.motor.Ke * F;

      totalBusEnergyJ += E_bus;
      totalCopperLossJ += E_cu;
      totalGearLossJ += Wgear;
      totalDumpEnergyJ += E_dump;

      motorSummaries[i] = {
        id: cfg.id,
        currentA: I,
        torqueNm: tauJ,
        deltaThetaRad: dTheta,
        motorSpeedRadS: F,
        terminalVoltageV: V_avg,
        Wm,
        Wj,
        Wgear,
        E_cu,
        E_bus,
        E_dump,
        isOpenCircuit: isOpenCircuitFull[i]!,
      };
    }

    const totalBusPowerW = totalBusEnergyJ / dt;

    // 5. Acceptance check (Section 6.2.4 step 4)
    let accepted = true;
    let failureReason: string | null = null;

    if (!allFinite || !Number.isFinite(totalBusEnergyJ)) {
      accepted = false;
      failureReason = 'NON_FINITE_STATE';
    } else if (maxResidual > residualTolRadS) {
      accepted = false;
      failureReason = `RESIDUAL_EXCEEDED(${maxResidual.toFixed(6)}>${residualTolRadS})`;
    } else {
      // Re-evaluate electrical allocation at actual speed F
      const actualAllocInputs: BatteryAllocationMotorInput[] = activeIndices.map((idx) => {
        const cfg = motors[idx]!;
        return {
          motor: cfg.motor,
          ratio: cfg.ratio,
          u: cfg.u,
          wm: fFull[idx]!,
          vLim: vLimAlloc,
          pLim: Math.max(0, cfg.motor.pRated - pLimReserve),
        };
      });
      const actualAlloc = solveBatteryAllocation(actualAllocInputs, pCap);

      for (let aIdx = 0; aIdx < nActive; aIdx++) {
        const idx = activeIndices[aIdx]!;
        const cfg = motors[idx]!;
        const sum = motorSummaries[idx]!;
        const I = sum.currentA;
        const tauJ = sum.torqueNm;
        const F = sum.motorSpeedRadS;

        const iActual = actualAlloc.currents[aIdx]!;
        const gearActual = computeBlendedGearTorque(
          cfg.motor,
          cfg.ratio,
          cfg.eta,
          iActual,
          F / cfg.ratio,
          pBlend,
          dt,
        );

        if (Math.abs(I - iActual) > currentDiffTolA) {
          accepted = false;
          failureReason = `CURRENT_MISMATCH(${cfg.id}:|${I.toFixed(4)}-${iActual.toFixed(4)}|>${currentDiffTolA})`;
          break;
        }
        if (Math.abs(tauJ - gearActual.tauJ) > torqueDiffTolNm) {
          accepted = false;
          failureReason = `TORQUE_MISMATCH(${cfg.id}:|${tauJ.toFixed(4)}-${gearActual.tauJ.toFixed(4)}|>${torqueDiffTolNm})`;
          break;
        }

        // Strict physical limits when energized (I !== 0)
        if (I !== 0) {
          if (Math.abs(sum.terminalVoltageV) > cfg.motor.vNominal) {
            accepted = false;
            failureReason = `VOLTAGE_EXCEEDED(${cfg.id}:|${sum.terminalVoltageV.toFixed(4)}|>${cfg.motor.vNominal})`;
            break;
          }
          const iMaxWinding = cfg.motor.tauMax / cfg.motor.Kt;
          const iReqAbs = Math.abs(cfg.u) * iMaxWinding;
          if (Math.abs(I) > iMaxWinding + 1e-12 || Math.abs(I) > iReqAbs + 1e-12) {
            accepted = false;
            failureReason = `CURRENT_LIMIT_EXCEEDED(${cfg.id})`;
            break;
          }
          if (Math.sign(I) !== Math.sign(cfg.u)) {
            accepted = false;
            failureReason = `CURRENT_SIGN_MISMATCH(${cfg.id})`;
            break;
          }
          const shaftPower = Math.abs(cfg.motor.Kt * I * F);
          if (shaftPower > cfg.motor.pRated) {
            accepted = false;
            failureReason = `SHAFT_POWER_EXCEEDED(${cfg.id}:${shaftPower.toFixed(4)}>${cfg.motor.pRated})`;
            break;
          }
        } else if (!actualAlloc.isOpenCircuit[aIdx]! && Math.abs(iActual) > currentDiffTolA) {
          // Open-circuit consistency: do not wrongly cut off drive if actual speed allows legal demand
          accepted = false;
          failureReason = `SPURIOUS_OPEN_CIRCUIT(${cfg.id})`;
          break;
        }

        // Non-negative gear dissipation
        if (sum.Wgear < -gearDissipationTolJ) {
          accepted = false;
          failureReason = `NEGATIVE_GEAR_DISSIPATION(${cfg.id}:${sum.Wgear.toExponential(3)})`;
          break;
        }
      }

      // Strict battery budget check (Section 6.2.4: never accept over-budget even if residual is small)
      const pCapClamped = Number.isFinite(pCap) && pCap > 0 ? pCap : 0;
      if (accepted && totalBusPowerW > pCapClamped) {
        accepted = false;
        failureReason = `BATTERY_POWER_EXCEEDED(${totalBusPowerW.toFixed(4)}>${pCapClamped.toFixed(4)})`;
      }
    }

    return {
      world: trialWorld,
      zActive: [...zActive],
      zFull,
      fFull,
      rActive,
      rFull,
      maxResidual,
      lambda: alloc.lambda,
      currentsFull,
      torquesFull,
      isOpenCircuitFull,
      deltaThetasFull: [...deltaThetas],
      accepted,
      failureReason,
      motorSummaries,
      totalBusEnergyJ,
      totalBusPowerW,
      totalCopperLossJ,
      totalGearLossJ,
      totalDumpEnergyJ,
    };
  };

  const toFinalResult = (cand: EvalCandidate, accepted: boolean): CoupledImplicitStepResult => ({
    accepted,
    world: accepted ? cand.world : null,
    z: cand.zFull,
    F: cand.fFull,
    residuals: cand.rFull,
    maxResidual: cand.maxResidual,
    lambda: cand.lambda,
    motorSummaries: cand.motorSummaries,
    totalBusEnergyJ: cand.totalBusEnergyJ,
    totalBusPowerW: cand.totalBusPowerW,
    totalCopperLossJ: cand.totalCopperLossJ,
    totalGearLossJ: cand.totalGearLossJ,
    totalDumpEnergyJ: cand.totalDumpEnergyJ,
    evalCount,
    relaxationUpdates,
    newtonUpdates,
    failureReason: accepted ? null : cand.failureReason,
    elapsedMs: performance.now() - tStart,
  });

  // Step 1: Initial evaluation at z0
  const z0Active = activeIndices.map((idx) => motors[idx]!.initialMotorSpeedRadS);
  let current = evaluate(z0Active);
  if (current.accepted) {
    return toFinalResult(current, true);
  }
  // Free the trial world of `current` immediately once we know it's not accepted
  // (we only keep its numerical vectors; accepted candidates return immediately)
  current.world.free();

  // Step 2: Fixed-point relaxation z <- z + d * r(z), d = 1, 1/2, 1/4, 1/8, 1/16, max 3 updates
  for (let relIter = 0; relIter < maxRelaxationUpdates; relIter++) {
    let improved = false;
    for (const d of STEP_SCALES) {
      const zCand = current.zActive.map((zi, i) => zi + d * current.rActive[i]!);
      const cand = evaluate(zCand);
      if (cand.accepted) {
        relaxationUpdates++;
        return toFinalResult(cand, true);
      }
      cand.world.free();
      if (cand.maxResidual < current.maxResidual) {
        current = cand;
        relaxationUpdates++;
        improved = true;
        break;
      }
    }
    if (!improved) {
      break;
    }
  }

  // Step 3: Finite-difference Jacobian Newton, max 4 updates
  for (let newtIter = 0; newtIter < maxNewtonUpdates; newtIter++) {
    // Build Jacobian column-by-column in canonical order
    const J: number[][] = Array.from({ length: nActive }, () => new Array<number>(nActive).fill(0));
    for (let col = 0; col < nActive; col++) {
      const h = Math.max(0.01, 1e-4 * Math.abs(current.zActive[col]!));
      const zPerturbed = [...current.zActive];
      zPerturbed[col] = zPerturbed[col]! + h;
      const probe = evaluate(zPerturbed);
      probe.world.free();
      for (let row = 0; row < nActive; row++) {
        J[row]![col] = (probe.rActive[row]! - current.rActive[row]!) / h;
      }
    }

    const negR = current.rActive.map((v) => -v);
    const delta = solveLinearSystemF64(J, negR);

    let improved = false;
    if (delta !== null) {
      for (const alpha of STEP_SCALES) {
        const zCand = current.zActive.map((zi, i) => zi + alpha * delta[i]!);
        const cand = evaluate(zCand);
        if (cand.accepted) {
          newtonUpdates++;
          return toFinalResult(cand, true);
        }
        cand.world.free();
        if (cand.maxResidual < current.maxResidual) {
          current = cand;
          newtonUpdates++;
          improved = true;
          break;
        }
      }
    }

    // Fallback: if singular or Newton did not reduce residual, retry positive r relaxation
    if (!improved) {
      for (const d of STEP_SCALES) {
        const zCand = current.zActive.map((zi, i) => zi + d * current.rActive[i]!);
        const cand = evaluate(zCand);
        if (cand.accepted) {
          newtonUpdates++;
          return toFinalResult(cand, true);
        }
        cand.world.free();
        if (cand.maxResidual < current.maxResidual) {
          current = cand;
          newtonUpdates++;
          improved = true;
          break;
        }
      }
    }

    if (!improved) {
      break;
    }
  }

  // Step 4 (discontinuity / local-minimum escape fallback):
  // When trapped on a non-monotone 1/z power hump or open-circuit boundary (e.g. overspeed full-reverse),
  // restart once from z = 0 (or F(z0)) if not already near zero, and run up to 2 Newton updates.
  const maxAbsZ = current.zActive.reduce((acc, v) => Math.max(acc, Math.abs(v)), 0);
  if (maxAbsZ > 1.0) {
    const zeroSeed = new Array<number>(nActive).fill(0);
    let restartCurr = evaluate(zeroSeed);
    if (restartCurr.accepted) {
      newtonUpdates++;
      return toFinalResult(restartCurr, true);
    }
    restartCurr.world.free();
    if (restartCurr.maxResidual < current.maxResidual) {
      current = restartCurr;
    }

    for (let rIter = 0; rIter < Math.min(2, maxNewtonUpdates); rIter++) {
      const J: number[][] = Array.from({ length: nActive }, () => new Array<number>(nActive).fill(0));
      for (let col = 0; col < nActive; col++) {
        const h = Math.max(0.01, 1e-4 * Math.abs(restartCurr.zActive[col]!));
        const zPerturbed = [...restartCurr.zActive];
        zPerturbed[col] = zPerturbed[col]! + h;
        const probe = evaluate(zPerturbed);
        probe.world.free();
        for (let row = 0; row < nActive; row++) {
          J[row]![col] = (probe.rActive[row]! - restartCurr.rActive[row]!) / h;
        }
      }
      const negR = restartCurr.rActive.map((v) => -v);
      const delta = solveLinearSystemF64(J, negR);
      if (delta === null) break;

      let rImproved = false;
      for (const alpha of STEP_SCALES) {
        const zCand = restartCurr.zActive.map((zi, i) => zi + alpha * delta[i]!);
        const cand = evaluate(zCand);
        if (cand.accepted) {
          newtonUpdates++;
          return toFinalResult(cand, true);
        }
        cand.world.free();
        if (cand.maxResidual < restartCurr.maxResidual) {
          restartCurr = cand;
          if (cand.maxResidual < current.maxResidual) {
            current = cand;
          }
          newtonUpdates++;
          rImproved = true;
          break;
        }
      }
      if (!rImproved) break;
    }
  }

  return toFinalResult(current, false);
}
