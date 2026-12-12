/**
 * FORGE ARENA P0 Technical PoC: Constrained Implicit Drive Model (Spec 6.2.4)
 *
 * Implements the reference coupled average-speed motor solver:
 *   Stage 0: Initial prediction eval
 *   Stage 1: Damped relaxation z <- z + d*r(z), d in {1, 1/2, 1/4, 1/8, 1/16}, max 3 updates
 *   Stage 2: Finite-difference Jacobian + deterministic partial-pivot f64 Gaussian elimination
 *            Newton z + alpha*d, alpha in {1, 1/2, 1/4, 1/8, 1/16}, max 4 updates
 *            with positive-r relaxation fallback on singular/non-decreasing Jacobian
 *
 * Scenarios:
 *   CS01: Single motor, standard rotor (M400, ratio 10, W140 inertia) accel/reverse/coast
 *   CS02: Ultra-light rotor, high ratio (M400, ratio 20, I=1e-4, delta*b_eq/I ~ 69.5 >> 2)
 *   CS03: Grounded wheel load, wall-push stall, and 18.435 deg slope reverse-to-climb
 *   CS04: 4x M400 shared 1kW (B30, lambda~0.85) & 2kW (B50, lambda=1) grounded rover rig
 */

import RAPIER from '@dimforge/rapier3d-deterministic/rapier.js';
import type {
  GateOutcome,
  PercentileStatsMs,
  Vec3,
} from '../../../physics-rapier/src/types';
import {
  createMotorDriveSpec,
  evaluateDriveElectricalStep,
  type DriveElectricalStepResult,
  type MotorDriveSpec,
} from '../motor-model-pure';

const SUBSTEP_DT = 1 / 240;
const GRAVITY = 9.80665;
const SOLVER_ITERATIONS = 8;
const PASSIVE_DAMPING = 1e6;
const BEARING_FRICTION_NM = 0.01;
const RELAX_STEPS = [1, 0.5, 0.25, 0.125, 0.0625] as const;

export interface ImplicitActuatorBinding {
  readonly spec: MotorDriveSpec;
  readonly bodyAHandle: number;
  readonly bodyBHandle: number;
  /** Unit joint axis in bodyA local coordinates */
  readonly localAxisA: Vec3;
}

export interface ImplicitSubstepResult {
  readonly world: RAPIER.World;
  readonly converged: boolean;
  readonly stage: 0 | 1 | 2 | -1;
  readonly evalCount: number;
  readonly maxResidualRadS: number;
  readonly maxCurrentDiffA: number;
  readonly maxTorqueDiffNm: number;
  readonly maxAccountingErrJ: number;
  readonly minWGearJ: number;
  readonly zAvgRadS: readonly number[];
  readonly electrical: DriveElectricalStepResult;
  readonly substepDurationMs: number;
}

interface QuatXYZW {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

function quatMul(a: QuatXYZW, b: QuatXYZW): QuatXYZW {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

function quatConj(q: QuatXYZW): QuatXYZW {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

function rotateVecByQuat(q: QuatXYZW, v: Vec3): Vec3 {
  const ux = q.x;
  const uy = q.y;
  const uz = q.z;
  const s = q.w;
  const vx = v[0];
  const vy = v[1];
  const vz = v[2];
  const dotUV = ux * vx + uy * vy + uz * vz;
  const dotUU = ux * ux + uy * uy + uz * uz;
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  return [
    2 * dotUV * ux + (s * s - dotUU) * vx + 2 * s * cx,
    2 * dotUV * uy + (s * s - dotUU) * vy + 2 * s * cy,
    2 * dotUV * uz + (s * s - dotUU) * vz + 2 * s * cz,
  ];
}

/**
 * Exact relative rotation increment deltaTheta in (-pi, pi) around localAxisA (bodyA -> bodyB).
 */
function computeJointDeltaTheta(
  qA0: QuatXYZW,
  qB0: QuatXYZW,
  qA1: QuatXYZW,
  qB1: QuatXYZW,
  localAxisA: Vec3,
): number {
  const qRel0 = quatMul(quatConj(qA0), qB0);
  const qRel1 = quatMul(quatConj(qA1), qB1);
  // dqA = qRel1 * qRel0^-1 has rotation axis along localAxisA
  const dq = quatMul(qRel1, quatConj(qRel0));
  const sign = dq.w < 0 ? -1 : 1;
  const w = sign * dq.w;
  const proj =
    sign * (dq.x * localAxisA[0] + dq.y * localAxisA[1] + dq.z * localAxisA[2]);
  return 2 * Math.atan2(proj, w);
}

/**
 * Deterministic f64 Gaussian elimination with partial pivoting for A * x = b.
 * Returns null if singular.
 */
export function solveLinearSystemF64(
  matrix: readonly (readonly number[])[],
  rhs: readonly number[],
): number[] | null {
  const n = rhs.length;
  const a: number[][] = new Array(n);
  const b: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    a[i] = [...matrix[i]!];
    b[i] = rhs[i]!;
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col]![col]!);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(a[row]![col]!);
      if (val > pivotAbs) {
        pivotAbs = val;
        pivotRow = row;
      }
    }
    if (!Number.isFinite(pivotAbs) || pivotAbs < 1e-12) {
      return null;
    }
    if (pivotRow !== col) {
      const tmpRow = a[col]!;
      a[col] = a[pivotRow]!;
      a[pivotRow] = tmpRow;
      const tmpB = b[col]!;
      b[col] = b[pivotRow]!;
      b[pivotRow] = tmpB;
    }
    const pivotVal = a[col]![col]!;
    for (let row = col + 1; row < n; row++) {
      const factor = a[row]![col]! / pivotVal;
      a[row]![col] = 0;
      for (let k = col + 1; k < n; k++) {
        a[row]![k] = a[row]![k]! - factor * a[col]![k]!;
      }
      b[row] = b[row]! - factor * b[col]!;
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = b[i]!;
    for (let k = i + 1; k < n; k++) {
      sum -= a[i]![k]! * x[k]!;
    }
    const val = sum / a[i]![i]!;
    if (!Number.isFinite(val)) return null;
    x[i] = val === 0 ? 0 : val;
  }
  return x;
}

function infNorm(v: readonly number[]): number {
  let m = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i]!);
    if (a > m) m = a;
  }
  return m;
}

interface EvalOutcome {
  readonly world: RAPIER.World;
  readonly z: readonly number[];
  readonly F: readonly number[];
  readonly r: readonly number[];
  readonly rInf: number;
  readonly electrical: DriveElectricalStepResult;
  readonly accepted: boolean;
  readonly maxCurrentDiffA: number;
  readonly maxTorqueDiffNm: number;
  readonly maxAccountingErrJ: number;
  readonly minWGearJ: number;
}

/**
 * Spec 6.2.4 Reference Coupled Implicit Drive Solver for a single substep.
 * Consumes `world` (frees it upon commit) and returns the accepted next `world`.
 */
export function solveImplicitDriveSubstep(params: {
  world: RAPIER.World;
  actuators: readonly ImplicitActuatorBinding[];
  commands: readonly number[];
  initialZ: readonly number[];
  pcapW: number;
  eRemainingJ: number;
  delta: number;
}): ImplicitSubstepResult {
  const t0 = performance.now();
  const { world, actuators, commands, initialZ, pcapW, eRemainingJ, delta } =
    params;

  const nAll = actuators.length;
  const activeIndices: number[] = [];
  for (let i = 0; i < nAll; i++) {
    if (commands[i]! !== 0) {
      activeIndices.push(i);
    }
  }

  // Fast path (Spec 6.2.4): no active drive -> single normal step, no nonlinear iteration
  if (activeIndices.length === 0) {
    world.bodies.forEach((b) => {
      if (b.isDynamic()) b.resetTorques(true);
    });
    const startPoses = actuators.map((a) => ({
      qA: world.bodies.get(a.bodyAHandle)!.rotation(),
      qB: world.bodies.get(a.bodyBHandle)!.rotation(),
    }));
    world.step();
    const zOut = actuators.map((a, i) => {
      const qA1 = world.bodies.get(a.bodyAHandle)!.rotation();
      const qB1 = world.bodies.get(a.bodyBHandle)!.rotation();
      const dTheta = computeJointDeltaTheta(
        startPoses[i]!.qA,
        startPoses[i]!.qB,
        qA1,
        qB1,
        a.localAxisA,
      );
      return (a.spec.ratio * dTheta) / delta;
    });
    const electrical = evaluateDriveElectricalStep(
      actuators.map((a) => a.spec),
      commands,
      zOut,
      pcapW,
      delta,
    );
    return {
      world,
      converged: true,
      stage: 0,
      evalCount: 1,
      maxResidualRadS: 0,
      maxCurrentDiffA: 0,
      maxTorqueDiffNm: 0,
      maxAccountingErrJ: electrical.maxAccountingResidualJ,
      minWGearJ: 0,
      zAvgRadS: zOut,
      electrical,
      substepDurationMs: performance.now() - t0,
    };
  }

  // Freeze substep start state
  const activeSpecs = activeIndices.map((idx) => actuators[idx]!.spec);
  const activeCmds = activeIndices.map((idx) => commands[idx]!);
  const startQuats = actuators.map((a) => {
    const bA = world.bodies.get(a.bodyAHandle)!;
    const bB = world.bodies.get(a.bodyBHandle)!;
    const qA = bA.rotation();
    const qB = bB.rotation();
    return {
      qA: { x: qA.x, y: qA.y, z: qA.z, w: qA.w },
      qB: { x: qB.x, y: qB.y, z: qB.z, w: qB.w },
      worldAxis: rotateVecByQuat(
        { x: qA.x, y: qA.y, z: qA.z, w: qA.w },
        a.localAxisA,
      ),
    };
  });

  const snapshot = world.takeSnapshot();
  const n = activeIndices.length;
  const maxEvals = Math.min(105, 1 + 3 * 5 + 4 * (n + 5) + 5);
  let evalCount = 0;

  const evaluateCandidate = (zCand: readonly number[]): EvalOutcome => {
    evalCount++;
    const elec = evaluateDriveElectricalStep(
      activeSpecs,
      activeCmds,
      zCand,
      pcapW,
      delta,
      { useReserveMargin: true },
    );

    const trialWorld = RAPIER.World.restoreSnapshot(snapshot);
    trialWorld.bodies.forEach((b) => {
      if (b.isDynamic()) b.resetTorques(true);
    });

    // Accumulate equal & opposite torques in canonical actuator order before applying
    const torqueAccum = new Map<number, [number, number, number]>();
    const addAccum = (handle: number, tx: number, ty: number, tz: number) => {
      const prev = torqueAccum.get(handle);
      if (prev) {
        prev[0] += tx;
        prev[1] += ty;
        prev[2] += tz;
      } else {
        torqueAccum.set(handle, [tx, ty, tz]);
      }
    };

    for (let k = 0; k < n; k++) {
      const idx = activeIndices[k]!;
      const act = actuators[idx]!;
      const tauJ = elec.motors[k]!.gear.tauJointNm;
      if (tauJ !== 0) {
        const ax = startQuats[idx]!.worldAxis;
        const tx = tauJ * ax[0];
        const ty = tauJ * ax[1];
        const tz = tauJ * ax[2];
        addAccum(act.bodyBHandle, tx, ty, tz);
        addAccum(act.bodyAHandle, -tx, -ty, -tz);
      }
    }

    for (const [handle, t] of torqueAccum) {
      const body = trialWorld.bodies.get(handle);
      if (body && body.isDynamic()) {
        body.addTorque({ x: t[0], y: t[1], z: t[2] }, true);
      }
    }

    trialWorld.step();

    const F = new Array<number>(n);
    const r = new Array<number>(n);
    const dThetas = new Array<number>(n);
    let allFinite = Number.isFinite(elec.lambda);

    for (let k = 0; k < n; k++) {
      const idx = activeIndices[k]!;
      const act = actuators[idx]!;
      const bA = trialWorld.bodies.get(act.bodyAHandle)!;
      const bB = trialWorld.bodies.get(act.bodyBHandle)!;
      const qA1 = bA.rotation();
      const qB1 = bB.rotation();
      const dTheta = computeJointDeltaTheta(
        startQuats[idx]!.qA,
        startQuats[idx]!.qB,
        { x: qA1.x, y: qA1.y, z: qA1.z, w: qA1.w },
        { x: qB1.x, y: qB1.y, z: qB1.z, w: qB1.w },
        act.localAxisA,
      );
      dThetas[k] = dTheta;
      const fVal = (act.spec.ratio * dTheta) / delta;
      F[k] = fVal;
      r[k] = fVal - zCand[k]!;
      if (!Number.isFinite(fVal) || Math.abs(dTheta) >= Math.PI - 1e-3) {
        allFinite = false;
      }
    }

    const rInf = infNorm(r);

    // Spec 6.2.4 #4 Acceptance verification against actual displacement F(z)
    let accepted = allFinite && rInf <= 0.001;
    let maxCurrentDiffA = 0;
    let maxTorqueDiffNm = 0;
    let minWGearJ = Infinity;
    let maxAccountingErrJ = elec.maxAccountingResidualJ;

    if (allFinite) {
      // Re-evaluate same electrical model at actual average speed F(z) to check I/tau consistency
      const elecAtActual = evaluateDriveElectricalStep(
        activeSpecs,
        activeCmds,
        F,
        pcapW,
        delta,
        { useReserveMargin: true },
      );

      let realBusPowerTotal = 0;
      let realEBusTotal = 0;
      let totalRealWorkAndLossJ = 0;

      for (let k = 0; k < n; k++) {
        const spec = activeSpecs[k]!;
        const applied = elec.motors[k]!;
        const recomputed = elecAtActual.motors[k]!;
        const iApp = applied.currentA;
        const fSpeed = F[k]!;
        const dTheta = dThetas[k]!;

        const iDiff = Math.abs(iApp - recomputed.currentA);
        const tDiff = Math.abs(
          applied.gear.tauJointNm - recomputed.gear.tauJointNm,
        );
        if (iDiff > maxCurrentDiffA) maxCurrentDiffA = iDiff;
        if (tDiff > maxTorqueDiffNm) maxTorqueDiffNm = tDiff;

        if (iDiff > 0.002 || tDiff > 0.002) {
          accepted = false;
        }

        if (iApp !== 0) {
          const vActual = Math.abs(
            spec.resistanceOhm * iApp + spec.keVsPerRad * fSpeed,
          );
          const pShaftActual = Math.abs(spec.ktNmPerA * iApp * fSpeed);
          const iWindingMax = spec.maxTorqueNm / spec.ktNmPerA;
          if (
            vActual > 24.0 + 1e-9 ||
            pShaftActual > spec.ratedPowerW + 1e-9 ||
            Math.abs(iApp) > iWindingMax + 1e-9
          ) {
            accepted = false;
          }
        } else if (activeCmds[k]! !== 0) {
          // Verify open-circuit legitimacy at actual speed F
          const ivActual = recomputed.interval;
          if (
            !ivActual.isOpenCircuit &&
            elec.lambda * ivActual.hi >= ivActual.lo + 1e-3 &&
            pcapW > 1e-6
          ) {
            accepted = false;
          }
        }

        const pRaw =
          spec.resistanceOhm * iApp * iApp + spec.keVsPerRad * fSpeed * iApp;
        const pBus = pRaw > 0 ? pRaw : 0;
        realBusPowerTotal += pBus;

        const wMReal = applied.gear.tauMotorNm * spec.ratio * dTheta;
        const wJReal = applied.gear.tauJointNm * dTheta;
        const wGearReal = wMReal - wJReal;
        const eCuReal = spec.resistanceOhm * iApp * iApp * delta;
        const eBusReal = Math.max(0, wMReal + eCuReal);
        const realWorkAndLossJ = wJReal + wGearReal + eCuReal;
        totalRealWorkAndLossJ += realWorkAndLossJ;

        // Compare electrical-model energy evaluated at candidate speed z
        // against committed mechanical work + gear/copper losses from actual dTheta
        const perMotorAccErr = Math.abs(
          applied.gear.eBusJ - applied.gear.eDumpJ - realWorkAndLossJ,
        );
        if (perMotorAccErr > maxAccountingErrJ) {
          maxAccountingErrJ = perMotorAccErr;
        }
        if (wGearReal < minWGearJ) minWGearJ = wGearReal;
        realEBusTotal += eBusReal;

        if (wGearReal < -1e-8) {
          accepted = false;
        }
      }

      const totalAccErr = Math.abs(
        elec.totalEBusJ - elec.totalEDumpJ - totalRealWorkAndLossJ,
      );
      if (totalAccErr > maxAccountingErrJ) {
        maxAccountingErrJ = totalAccErr;
      }

      if (
        maxAccountingErrJ > 1e-4 ||
        realBusPowerTotal > pcapW + 1e-6 ||
        realEBusTotal > eRemainingJ + 1e-9
      ) {
        accepted = false;
      }
    } else {
      minWGearJ = 0;
    }

    return {
      world: trialWorld,
      z: [...zCand],
      F,
      r,
      rInf,
      electrical: elec,
      accepted,
      maxCurrentDiffA,
      maxTorqueDiffNm,
      maxAccountingErrJ,
      minWGearJ,
    };
  };

  // Stage 0: Initial guess
  let current = evaluateCandidate(
    activeIndices.map((idx) => initialZ[idx]!),
  );
  let stageUsed: 0 | 1 | 2 | -1 = current.accepted ? 0 : -1;

  // Stage 1: Damped relaxation, max 3 updates
  if (!current.accepted) {
    for (let relaxIter = 0; relaxIter < 3 && !current.accepted; relaxIter++) {
      let improved = false;
      for (const d of RELAX_STEPS) {
        if (evalCount >= maxEvals) break;
        const zCand = current.z.map((zi, k) => zi + d * current.r[k]!);
        const cand = evaluateCandidate(zCand);
        if (cand.accepted || cand.rInf < current.rInf) {
          current.world.free();
          current = cand;
          improved = true;
          if (current.accepted) {
            stageUsed = 1;
          }
          break;
        }
        cand.world.free();
      }
      if (!improved) break;
    }
  }

  // Stage 2: Finite-difference Jacobian Newton, max 4 updates
  if (!current.accepted) {
    for (let newtonIter = 0; newtonIter < 4 && !current.accepted; newtonIter++) {
      if (evalCount + n >= maxEvals) break;
      const J: number[][] = Array.from({ length: n }, () =>
        new Array<number>(n).fill(0),
      );
      let jacOk = true;
      for (let col = 0; col < n; col++) {
        const h = Math.max(0.01, 1e-4 * Math.abs(current.z[col]!));
        const zPert = [...current.z];
        zPert[col] = zPert[col]! + h;
        const pert = evaluateCandidate(zPert);
        if (pert.accepted) {
          current.world.free();
          current = pert;
          stageUsed = 2;
          jacOk = false;
          break;
        }
        for (let row = 0; row < n; row++) {
          J[row]![col] = (pert.r[row]! - current.r[row]!) / h;
        }
        pert.world.free();
      }
      if (current.accepted) break;
      if (!jacOk) break;

      const negR = current.r.map((rv) => -rv);
      const stepDir = solveLinearSystemF64(J, negR);
      let improved = false;

      if (stepDir !== null) {
        for (const alpha of RELAX_STEPS) {
          if (evalCount >= maxEvals) break;
          const zCand = current.z.map((zi, k) => zi + alpha * stepDir[k]!);
          const cand = evaluateCandidate(zCand);
          if (cand.accepted || cand.rInf < current.rInf) {
            current.world.free();
            current = cand;
            improved = true;
            if (current.accepted) {
              stageUsed = 2;
            }
            break;
          }
          cand.world.free();
        }
      }

      // Fallback on singular/discontinuous Jacobian: try positive r relaxation
      if (!improved && !current.accepted) {
        for (const d of RELAX_STEPS) {
          if (evalCount >= maxEvals) break;
          const zCand = current.z.map((zi, k) => zi + d * current.r[k]!);
          const cand = evaluateCandidate(zCand);
          if (cand.accepted || cand.rInf < current.rInf) {
            current.world.free();
            current = cand;
            improved = true;
            if (current.accepted) {
              stageUsed = 2;
            }
            break;
          }
          cand.world.free();
        }
      }

      if (!improved) break;
    }
  }

  // Reconstruct full zAvg vector (including inactive motors)
  const fullZ = new Array<number>(nAll).fill(0);
  for (let i = 0; i < nAll; i++) {
    const actPos = activeIndices.indexOf(i);
    if (actPos >= 0) {
      fullZ[i] = current.F[actPos]!;
    } else {
      const a = actuators[i]!;
      const qA1 = current.world.bodies.get(a.bodyAHandle)!.rotation();
      const qB1 = current.world.bodies.get(a.bodyBHandle)!.rotation();
      const dTheta = computeJointDeltaTheta(
        startQuats[i]!.qA,
        startQuats[i]!.qB,
        { x: qA1.x, y: qA1.y, z: qA1.z, w: qA1.w },
        { x: qB1.x, y: qB1.y, z: qB1.z, w: qB1.w },
        a.localAxisA,
      );
      fullZ[i] = (a.spec.ratio * dTheta) / delta;
    }
  }

  const fullElectrical = evaluateDriveElectricalStep(
    actuators.map((a) => a.spec),
    commands,
    fullZ,
    pcapW,
    delta,
    { useReserveMargin: true },
  );

  // Free previous world since current.world is the new state
  world.free();

  return {
    world: current.world,
    converged: current.accepted,
    stage: current.accepted ? stageUsed : -1,
    evalCount,
    maxResidualRadS: current.rInf,
    maxCurrentDiffA: current.maxCurrentDiffA,
    maxTorqueDiffNm: current.maxTorqueDiffNm,
    maxAccountingErrJ: current.maxAccountingErrJ,
    minWGearJ: Number.isFinite(current.minWGearJ) ? current.minWGearJ : 0,
    zAvgRadS: fullZ,
    electrical: fullElectrical,
    substepDurationMs: performance.now() - t0,
  };
}

function computePercentiles(samples: readonly number[]): PercentileStatsMs {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return {
      sampleCount: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
    };
  }
  const at = (p: number) =>
    sorted[Math.min(n - 1, Math.floor(p * (n - 1)))]!;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i]!;
  return {
    sampleCount: n,
    minMs: sorted[0]!,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
    maxMs: sorted[n - 1]!,
    meanMs: sum / n,
  };
}

interface ScenarioStats {
  readonly steps: number;
  readonly convergedSteps: number;
  readonly maxEvals: number;
  readonly totalEvals: number;
  readonly stage0Count: number;
  readonly stage1Count: number;
  readonly stage2Count: number;
  readonly maxResidualRadS: number;
  readonly maxAccountingErrJ: number;
  readonly minWGearJ: number;
  readonly stepDurationsMs: number[];
  readonly extra: Record<string, number | string | boolean | null>;
}

function makeWorld(gravityY: number): RAPIER.World {
  const world = new RAPIER.World({ x: 0, y: gravityY, z: 0 });
  world.timestep = SUBSTEP_DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  world.numInternalPgsIterations = 1;
  world.maxCcdSubsteps = 2;
  return world;
}

function runSingleMotorScenario(params: {
  ratio: 10 | 20;
  inertia: number;
  mass: number;
  steps: number;
  commandFn: (step: number) => number;
  withBearingFriction: boolean;
}): ScenarioStats {
  let world = makeWorld(0);
  const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const rotor = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setCanSleep(false)
      .setLinearDamping(0)
      .setAngularDamping(0)
      .setAdditionalMassProperties(
        params.mass,
        { x: 0, y: 0, z: 0 },
        { x: params.inertia, y: params.inertia, z: params.inertia },
        { x: 0, y: 0, z: 0, w: 1 },
      ),
  );
  const joint = world.createImpulseJoint(
    RAPIER.JointData.revolute(
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    ),
    base,
    rotor,
    true,
  ) as RAPIER.RevoluteImpulseJoint;
  if (params.withBearingFriction) {
    joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    joint.configureMotorVelocity(0, PASSIVE_DAMPING);
    joint.setMotorMaxForce(BEARING_FRICTION_NM);
  }

  const actuator: ImplicitActuatorBinding = {
    spec: createMotorDriveSpec('m0', 'M400', params.ratio),
    bodyAHandle: base.handle,
    bodyBHandle: rotor.handle,
    localAxisA: [1, 0, 0],
  };

  let zPrev = [0];
  let eRem = 180000;
  let convergedSteps = 0;
  let maxEvals = 0;
  let totalEvals = 0;
  let stage0Count = 0;
  let stage1Count = 0;
  let stage2Count = 0;
  let maxResidualRadS = 0;
  let maxAccountingErrJ = 0;
  let minWGearJ = Infinity;
  const durations: number[] = [];
  let peakMotorSpeedRadS = 0;

  try {
    for (let s = 0; s < params.steps; s++) {
      const u = params.commandFn(s);
      const res = solveImplicitDriveSubstep({
        world,
        actuators: [actuator],
        commands: [u],
        initialZ: zPrev,
        pcapW: 1998,
        eRemainingJ: eRem,
        delta: SUBSTEP_DT,
      });
      world = res.world;
      zPrev = [...res.zAvgRadS];
      eRem -= res.electrical.totalEBusJ;
      if (res.converged) convergedSteps++;
      if (res.evalCount > maxEvals) maxEvals = res.evalCount;
      totalEvals += res.evalCount;
      if (res.stage === 0) stage0Count++;
      else if (res.stage === 1) stage1Count++;
      else if (res.stage === 2) stage2Count++;
      if (res.maxResidualRadS > maxResidualRadS) {
        maxResidualRadS = res.maxResidualRadS;
      }
      if (res.maxAccountingErrJ > maxAccountingErrJ) {
        maxAccountingErrJ = res.maxAccountingErrJ;
      }
      if (res.minWGearJ < minWGearJ) minWGearJ = res.minWGearJ;
      durations.push(res.substepDurationMs);
      const absWm = Math.abs(res.zAvgRadS[0]!);
      if (absWm > peakMotorSpeedRadS) peakMotorSpeedRadS = absWm;
    }
  } finally {
    world.free();
  }

  return {
    steps: params.steps,
    convergedSteps,
    maxEvals,
    totalEvals,
    stage0Count,
    stage1Count,
    stage2Count,
    maxResidualRadS,
    maxAccountingErrJ,
    minWGearJ,
    stepDurationsMs: durations,
    extra: {
      peakMotorSpeedRadS,
      finalMotorSpeedRadS: zPrev[0]!,
    },
  };
}

/**
 * CS03: Grounded wheel load -> wall-push stall -> 18.435 deg slope reverse-to-climb
 */
function runCS03GroundedStallAndSlope(): ScenarioStats {
  const slopeRad = Math.atan(1 / 3);
  const wheelRadius = 0.14;
  const wheelMass = 0.85;
  const chassisMass = 4.15;
  const qYtoX = { x: 0, y: 0, z: -Math.SQRT1_2, w: Math.SQRT1_2 };

  let convergedSteps = 0;
  let totalSteps = 0;
  let maxEvals = 0;
  let totalEvals = 0;
  let stage0Count = 0;
  let stage1Count = 0;
  let stage2Count = 0;
  let maxResidualRadS = 0;
  let maxAccountingErrJ = 0;
  let minWGearJ = Infinity;
  const durations: number[] = [];

  const recordRes = (res: ImplicitSubstepResult) => {
    totalSteps++;
    if (res.converged) convergedSteps++;
    if (res.evalCount > maxEvals) maxEvals = res.evalCount;
    totalEvals += res.evalCount;
    if (res.stage === 0) stage0Count++;
    else if (res.stage === 1) stage1Count++;
    else if (res.stage === 2) stage2Count++;
    if (res.maxResidualRadS > maxResidualRadS) {
      maxResidualRadS = res.maxResidualRadS;
    }
    if (res.maxAccountingErrJ > maxAccountingErrJ) {
      maxAccountingErrJ = res.maxAccountingErrJ;
    }
    if (res.minWGearJ < minWGearJ) minWGearJ = res.minWGearJ;
    durations.push(res.substepDurationMs);
  };

  // Sub-scenario (a): Flat ground launch + wall-push stall
  let wallStallCuEnergyJ = 0;
  let wallStallFinalSpeedMps = 0;
  {
    let world = makeWorld(-GRAVITY);
    const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(5, 0.1, 10)
        .setTranslation(0, -0.1, 0)
        .setFriction(Math.sqrt(0.85))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05),
      ground,
    );
    // Rigid wall at z = -0.35 m so wheel hits quickly and stalls
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(2, 0.5, 0.1)
        .setTranslation(0, 0.5, -0.45)
        .setFriction(Math.sqrt(0.85))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05),
      ground,
    );

    const chassis = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setCanSleep(false)
        .setTranslation(0, wheelRadius + 0.001, 0)
        .lockRotations()
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setAdditionalMassProperties(
          chassisMass,
          { x: 0, y: 0, z: 0 },
          { x: 0.2, y: 0.2, z: 0.2 },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    const iWheelX = 0.5 * wheelMass * wheelRadius * wheelRadius;
    const wheel = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setCanSleep(false)
        .setTranslation(0, wheelRadius + 0.001, 0)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setAdditionalMassProperties(
          wheelMass,
          { x: 0, y: 0, z: 0 },
          { x: iWheelX, y: iWheelX, z: iWheelX },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    world.createCollider(
      RAPIER.ColliderDesc.cylinder(0.04, wheelRadius)
        .setRotation(qYtoX)
        .setDensity(0)
        .setFriction(Math.sqrt(0.95))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05),
      wheel,
    );
    const joint = world.createImpulseJoint(
      RAPIER.JointData.revolute(
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
      ),
      chassis,
      wheel,
      true,
    ) as RAPIER.RevoluteImpulseJoint;
    joint.setContactsEnabled(false);
    joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    joint.configureMotorVelocity(0, PASSIVE_DAMPING);
    joint.setMotorMaxForce(BEARING_FRICTION_NM);

    const act: ImplicitActuatorBinding = {
      spec: createMotorDriveSpec('wheel0', 'M400', 10),
      bodyAHandle: chassis.handle,
      bodyBHandle: wheel.handle,
      localAxisA: [1, 0, 0],
    };

    try {
      for (let i = 0; i < 10; i++) world.step(); // settle
      let zPrev = [0];
      let eRem = 180000;
      for (let s = 0; s < 80; s++) {
        // Negative torque around +X drives wheel forward toward -Z wall
        const res = solveImplicitDriveSubstep({
          world,
          actuators: [act],
          commands: [-0.6],
          initialZ: zPrev,
          pcapW: 1998,
          eRemainingJ: eRem,
          delta: SUBSTEP_DT,
        });
        world = res.world;
        zPrev = [...res.zAvgRadS];
        eRem -= res.electrical.totalEBusJ;
        if (s >= 50) {
          wallStallCuEnergyJ += res.electrical.totalECuJ;
        }
        recordRes(res);
      }
      wallStallFinalSpeedMps = Math.abs(
        world.bodies.get(chassis.handle)!.linvel().z,
      );
    } finally {
      world.free();
    }
  }

  // Sub-scenario (b): 18.435 deg slope rolling backward -> reverse drive to climb (PH19)
  let slopeStartedRollingBack = false;
  let slopeRecoveredForwardClimb = false;
  {
    let world = makeWorld(-GRAVITY);
    const qSlope = {
      x: Math.sin(slopeRad / 2),
      y: 0,
      z: 0,
      w: Math.cos(slopeRad / 2),
    };
    const ground = world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setRotation(qSlope),
    );
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(2, 0.1, 8)
        .setTranslation(0, -0.1, 0)
        .setFriction(Math.sqrt(0.85))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05),
      ground,
    );

    const nY = Math.cos(slopeRad);
    const nZ = Math.sin(slopeRad);
    const spawnY = wheelRadius * nY + 0.001;
    const spawnZ = wheelRadius * nZ;

    const chassis = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setCanSleep(false)
        .setTranslation(0, spawnY, spawnZ)
        .lockRotations()
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setAdditionalMassProperties(
          chassisMass,
          { x: 0, y: 0, z: 0 },
          { x: 0.2, y: 0.2, z: 0.2 },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    const iWheelX = 0.5 * wheelMass * wheelRadius * wheelRadius;
    const wheel = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setCanSleep(false)
        .setTranslation(0, spawnY, spawnZ)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setAdditionalMassProperties(
          wheelMass,
          { x: 0, y: 0, z: 0 },
          { x: iWheelX, y: iWheelX, z: iWheelX },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    world.createCollider(
      RAPIER.ColliderDesc.cylinder(0.04, wheelRadius)
        .setRotation(qYtoX)
        .setDensity(0)
        .setFriction(Math.sqrt(0.95))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05),
      wheel,
    );
    const joint = world.createImpulseJoint(
      RAPIER.JointData.revolute(
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
      ),
      chassis,
      wheel,
      true,
    ) as RAPIER.RevoluteImpulseJoint;
    joint.setContactsEnabled(false);
    joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    joint.configureMotorVelocity(0, PASSIVE_DAMPING);
    joint.setMotorMaxForce(BEARING_FRICTION_NM);

    const act: ImplicitActuatorBinding = {
      spec: createMotorDriveSpec('slopeWheel', 'M400', 10),
      bodyAHandle: chassis.handle,
      bodyBHandle: wheel.handle,
      localAxisA: [1, 0, 0],
    };

    try {
      // Let it roll backward downhill (+Z) for 30 substeps with u=0
      let zPrev = [0];
      let eRem = 180000;
      for (let s = 0; s < 30; s++) {
        const res = solveImplicitDriveSubstep({
          world,
          actuators: [act],
          commands: [0],
          initialZ: zPrev,
          pcapW: 1998,
          eRemainingJ: eRem,
          delta: SUBSTEP_DT,
        });
        world = res.world;
        zPrev = [...res.zAvgRadS];
      }
      const vBack = world.bodies.get(chassis.handle)!.linvel().z;
      slopeStartedRollingBack = vBack > 0.1;

      // Apply forward climb command (-0.8) for 70 substeps -> must stop and climb (-Z)
      for (let s = 0; s < 70; s++) {
        const res = solveImplicitDriveSubstep({
          world,
          actuators: [act],
          commands: [-0.8],
          initialZ: zPrev,
          pcapW: 1998,
          eRemainingJ: eRem,
          delta: SUBSTEP_DT,
        });
        world = res.world;
        zPrev = [...res.zAvgRadS];
        eRem -= res.electrical.totalEBusJ;
        recordRes(res);
      }
      const vClimb = world.bodies.get(chassis.handle)!.linvel().z;
      slopeRecoveredForwardClimb = vClimb < -0.1;
    } finally {
      world.free();
    }
  }

  return {
    steps: totalSteps,
    convergedSteps,
    maxEvals,
    totalEvals,
    stage0Count,
    stage1Count,
    stage2Count,
    maxResidualRadS,
    maxAccountingErrJ,
    minWGearJ,
    stepDurationsMs: durations,
    extra: {
      wallStallCuEnergyJ,
      wallStallFinalSpeedMps,
      slopeStartedRollingBack,
      slopeRecoveredForwardClimb,
    },
  };
}

/**
 * CS04: 4x M400 Reference Rover-like grounded rig under shared 1kW (B30) and 2kW (B50) battery caps.
 */
function runCS04FourMotorSharedBus(pcapW: number, steps: number): ScenarioStats {
  let world = makeWorld(-GRAVITY);
  const wheelRadius = 0.21;
  const wheelMass = 1.8;
  const qYtoX = { x: 0, y: 0, z: -Math.SQRT1_2, w: Math.SQRT1_2 };

  const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(6, 0.1, 20)
      .setTranslation(0, -0.1, -8)
      .setFriction(Math.sqrt(0.85))
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
      .setRestitution(0.05),
    ground,
  );

  const chassis = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setCanSleep(false)
      .setTranslation(0, wheelRadius + 0.002, 0)
      .setLinearDamping(0)
      .setAngularDamping(0)
      .setAdditionalMassProperties(
        12.0,
        { x: 0, y: 0, z: 0 },
        { x: 0.45, y: 0.55, z: 0.35 },
        { x: 0, y: 0, z: 0, w: 1 },
      ),
  );
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(0.15, 0.05, 0.32)
      .setDensity(0)
      .setFriction(Math.sqrt(0.35))
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
      .setRestitution(0.05),
    chassis,
  );

  const wheelDefs: ReadonlyArray<{
    id: string;
    x: number;
    z: number;
    axisSign: 1 | -1;
    cmd: number;
  }> = [
    { id: 'driveL', x: -0.305, z: -0.22, axisSign: -1, cmd: 0.75 },
    { id: 'driveR', x: 0.305, z: -0.22, axisSign: 1, cmd: -0.75 },
    { id: 'driveRearL', x: -0.305, z: 0.22, axisSign: -1, cmd: 0.75 },
    { id: 'driveRearR', x: 0.305, z: 0.22, axisSign: 1, cmd: -0.75 },
  ];

  const iWheelX = 0.5 * wheelMass * wheelRadius * wheelRadius;
  const iWheelPerp =
    (wheelMass / 12) * (3 * wheelRadius * wheelRadius + 0.11 * 0.11);
  const actuators: ImplicitActuatorBinding[] = [];
  const commands: number[] = [];

  for (const wd of wheelDefs) {
    const wheel = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setCanSleep(false)
        .setTranslation(wd.x, wheelRadius + 0.002, wd.z)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setAdditionalMassProperties(
          wheelMass,
          { x: 0, y: 0, z: 0 },
          { x: iWheelX, y: iWheelPerp, z: iWheelPerp },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    world.createCollider(
      RAPIER.ColliderDesc.cylinder(0.055, wheelRadius)
        .setRotation(qYtoX)
        .setDensity(0)
        .setFriction(Math.sqrt(0.95))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05),
      wheel,
    );
    const axis = { x: wd.axisSign, y: 0, z: 0 };
    const joint = world.createImpulseJoint(
      RAPIER.JointData.revolute(
        { x: wd.x, y: 0, z: wd.z },
        { x: 0, y: 0, z: 0 },
        axis,
      ),
      chassis,
      wheel,
      true,
    ) as RAPIER.RevoluteImpulseJoint;
    joint.setContactsEnabled(false);
    joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
    joint.configureMotorVelocity(0, PASSIVE_DAMPING);
    joint.setMotorMaxForce(BEARING_FRICTION_NM);

    actuators.push({
      spec: createMotorDriveSpec(wd.id, 'M400', 10),
      bodyAHandle: chassis.handle,
      bodyBHandle: wheel.handle,
      localAxisA: [wd.axisSign, 0, 0],
    });
    commands.push(wd.cmd);
  }

  let convergedSteps = 0;
  let maxEvals = 0;
  let totalEvals = 0;
  let stage0Count = 0;
  let stage1Count = 0;
  let stage2Count = 0;
  let maxResidualRadS = 0;
  let maxAccountingErrJ = 0;
  let minWGearJ = Infinity;
  let minLambda = 1;
  let firstStepLambda = 1;
  let maxBusPowerW = 0;
  const durations: number[] = [];

  try {
    // Settle on ground for 20 substeps
    for (let i = 0; i < 20; i++) world.step();

    let zPrev = [0, 0, 0, 0];
    let eRem = 108000;
    for (let s = 0; s < steps; s++) {
      const res = solveImplicitDriveSubstep({
        world,
        actuators,
        commands,
        initialZ: zPrev,
        pcapW,
        eRemainingJ: eRem,
        delta: SUBSTEP_DT,
      });
      world = res.world;
      zPrev = [...res.zAvgRadS];
      eRem -= res.electrical.totalEBusJ;
      if (s === 0) firstStepLambda = res.electrical.lambda;
      if (res.electrical.lambda < minLambda) minLambda = res.electrical.lambda;
      if (res.electrical.totalBusPowerW > maxBusPowerW) {
        maxBusPowerW = res.electrical.totalBusPowerW;
      }
      if (res.converged) convergedSteps++;
      if (res.evalCount > maxEvals) maxEvals = res.evalCount;
      totalEvals += res.evalCount;
      if (res.stage === 0) stage0Count++;
      else if (res.stage === 1) stage1Count++;
      else if (res.stage === 2) stage2Count++;
      if (res.maxResidualRadS > maxResidualRadS) {
        maxResidualRadS = res.maxResidualRadS;
      }
      if (res.maxAccountingErrJ > maxAccountingErrJ) {
        maxAccountingErrJ = res.maxAccountingErrJ;
      }
      if (res.minWGearJ < minWGearJ) minWGearJ = res.minWGearJ;
      durations.push(res.substepDurationMs);
    }
  } finally {
    world.free();
  }

  return {
    steps,
    convergedSteps,
    maxEvals,
    totalEvals,
    stage0Count,
    stage1Count,
    stage2Count,
    maxResidualRadS,
    maxAccountingErrJ,
    minWGearJ,
    stepDurationsMs: durations,
    extra: {
      firstStepLambda,
      minLambda,
      maxBusPowerW,
    },
  };
}

export function runImplicitDrivePoc(): GateOutcome {
  const tStart = performance.now();
  const metrics: Record<string, number | string | boolean | null> = {};

  // CS01: Single motor, standard rotor (accel 100 -> reverse 80 -> coast 40)
  const cs01 = runSingleMotorScenario({
    ratio: 10,
    inertia: 0.00833,
    mass: 0.85,
    steps: 220,
    commandFn: (s) => (s < 100 ? 1.0 : s < 180 ? -1.0 : 0.0),
    withBearingFriction: true,
  });

  // CS02: Ultra-light rotor, ratio 20, I=0.0006 kg*m^2 (delta*b_eq/I ~ 11.58 >> 2 -> explicit diverges, Newton converges)
  const cs02 = runSingleMotorScenario({
    ratio: 20,
    inertia: 0.0006,
    mass: 0.15,
    steps: 60,
    commandFn: (s) => (s < 30 ? 1.0 : -1.0),
    withBearingFriction: true,
  });

  // CS03: Grounded wheel + wall-push stall + 18.435 deg slope reverse-to-climb
  const cs03 = runCS03GroundedStallAndSlope();

  // CS04: 4x M400 shared battery bus (1kW B30 & 2kW B50)
  const cs04_1kw = runCS04FourMotorSharedBus(998, 60);
  const cs04_2kw = runCS04FourMotorSharedBus(1998, 60);

  const scenarios: ReadonlyArray<[string, ScenarioStats]> = [
    ['cs01', cs01],
    ['cs02', cs02],
    ['cs03', cs03],
    ['cs04_1kw', cs04_1kw],
    ['cs04_2kw', cs04_2kw],
  ];

  let totalSteps = 0;
  let totalConverged = 0;
  let globalMaxEvals = 0;
  let globalMaxResidual = 0;
  let globalMaxAccountingErr = 0;
  let globalMinWGear = Infinity;
  const allDurations: number[] = [];

  for (const [prefix, st] of scenarios) {
    const convRate = st.steps > 0 ? st.convergedSteps / st.steps : 0;
    const timing = computePercentiles(st.stepDurationsMs);
    metrics[`${prefix}_steps`] = st.steps;
    metrics[`${prefix}_converged_steps`] = st.convergedSteps;
    metrics[`${prefix}_convergence_rate`] = convRate;
    metrics[`${prefix}_max_evals`] = st.maxEvals;
    metrics[`${prefix}_mean_evals`] =
      st.steps > 0 ? st.totalEvals / st.steps : 0;
    metrics[`${prefix}_stage0_count`] = st.stage0Count;
    metrics[`${prefix}_stage1_count`] = st.stage1Count;
    metrics[`${prefix}_stage2_count`] = st.stage2Count;
    metrics[`${prefix}_max_residual_rads`] = st.maxResidualRadS;
    metrics[`${prefix}_max_accounting_err_j`] = st.maxAccountingErrJ;
    metrics[`${prefix}_min_wgear_j`] = st.minWGearJ;
    metrics[`${prefix}_mean_substep_ms`] = timing.meanMs;
    metrics[`${prefix}_p95_substep_ms`] = timing.p95Ms;
    for (const [k, v] of Object.entries(st.extra)) {
      metrics[`${prefix}_${k}`] = v;
    }

    totalSteps += st.steps;
    totalConverged += st.convergedSteps;
    if (st.maxEvals > globalMaxEvals) globalMaxEvals = st.maxEvals;
    if (st.maxResidualRadS > globalMaxResidual) {
      globalMaxResidual = st.maxResidualRadS;
    }
    if (st.maxAccountingErrJ > globalMaxAccountingErr) {
      globalMaxAccountingErr = st.maxAccountingErrJ;
    }
    if (st.minWGearJ < globalMinWGear) globalMinWGear = st.minWGearJ;
    for (const d of st.stepDurationsMs) allDurations.push(d);
  }

  const globalTimings = computePercentiles(allDurations);
  const globalConvergenceRate =
    totalSteps > 0 ? totalConverged / totalSteps : 0;

  metrics['total_steps'] = totalSteps;
  metrics['total_converged_steps'] = totalConverged;
  metrics['convergence_rate'] = globalConvergenceRate;
  metrics['max_evals'] = globalMaxEvals;
  metrics['max_residual_rads'] = globalMaxResidual;
  metrics['max_accounting_err_j'] = globalMaxAccountingErr;
  metrics['min_wgear_j'] = globalMinWGear;
  metrics['mean_substep_ms'] = globalTimings.meanMs;
  metrics['p95_substep_ms'] = globalTimings.p95Ms;

  const cs02NewtonUsed = cs02.stage2Count > 0;
  const cs03WallCuOk = (cs03.extra['wallStallCuEnergyJ'] as number) > 0.1;
  const cs03SlopeOk =
    cs03.extra['slopeStartedRollingBack'] === true &&
    cs03.extra['slopeRecoveredForwardClimb'] === true;
  const cs04Lambda1kwOk =
    Math.abs((cs04_1kw.extra['firstStepLambda'] as number) - 0.85) < 0.05;
  const cs04Lambda2kwOk =
    (cs04_2kw.extra['firstStepLambda'] as number) === 1.0;

  metrics['cs02_newton_stage2_verified'] = cs02NewtonUsed;
  metrics['cs03_wall_stall_cu_verified'] = cs03WallCuOk;
  metrics['cs03_slope_reverse_climb_verified'] = cs03SlopeOk;
  metrics['cs04_1kw_lambda_verified'] = cs04Lambda1kwOk;
  metrics['cs04_2kw_lambda_verified'] = cs04Lambda2kwOk;

  const allPass =
    globalConvergenceRate === 1.0 &&
    globalMaxResidual <= 0.001 &&
    globalMaxAccountingErr <= 1e-4 &&
    globalMinWGear >= -1e-8 &&
    cs02NewtonUsed &&
    cs03WallCuOk &&
    cs03SlopeOk &&
    cs04Lambda1kwOk &&
    cs04Lambda2kwOk;

  const durationMs = performance.now() - tStart;
  return {
    id: 'P0-IMPLICIT-DRIVE-POC',
    name: 'Constrained Implicit Drive Model PoC (Spec 6.2.1-6.2.4, CS01-CS04)',
    category: 'physics_gate',
    status: allPass ? 'PASS' : 'FAIL',
    durationMs,
    timings: globalTimings,
    metrics,
    notes: allPass
      ? `All CS01-CS04 scenarios converged (${totalConverged}/${totalSteps}, maxEvals=${globalMaxEvals}, p95=${globalTimings.p95Ms.toFixed(2)}ms/substep).`
      : `Implicit drive PoC failed: converged=${totalConverged}/${totalSteps}, maxRes=${globalMaxResidual}.`,
  };
}
