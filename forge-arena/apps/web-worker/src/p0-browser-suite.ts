/**
 * FORGE ARENA — P0 Browser-Independent Physics & Conformance Test Suite
 * Runs strictly inside a browser Web Worker (zero DOM, zero Node, zero WebGL).
 * Shares production math, adapter, sha256, max-scale fixture, and probe modules.
 */

import type * as RapierModule from '@dimforge/rapier3d-deterministic';
import {
  canonicalizeQuat,
  decomposeInertiaTensor,
  invertMat3,
  mat3FrobeniusDiff,
  mat3FrobeniusNorm,
  normalizeZero,
  quatRotateVec3,
  reconstructInertiaTensor,
  type Mat3,
  type Quat as TupleQuat,
} from '@forge-arena/math';
import {
  DEFAULT_P0_ENGINE_CONFIG,
  RapierPhysicsAdapter,
  createEmptyBodyState,
} from '@forge-arena/physics-rapier';
import {
  CATALOG_MOTORS,
  CATALOG_WHEELS,
  GEAR_EFFICIENCY,
  buildMaxScaleFixture,
  buildRepresentativeRoverFixture,
  canonicalizeQuaternionSign,
  computeLatencyStats,
  computeRelativeHingeDeltaTheta,
  createOptimizedRunner,
  disposeSharedSerializationPipeline,
  drainEventQueueCanonical,
  readIntegrationParameters,
  restoreWorldWithPipeline,
  run20JointChainStability,
  sha256Hex,
  STATE_PHASE_COMPETITION,
  computeStateDigestV1,
  createP0FixtureIdentityHashes,
  solveCoupledImplicitStep,
  type BodyDigestRecord,
  type CoupledMotorConfig,
} from '@forge-arena/physics-probes';
import {
  FiniteMetricTracker,
  PROTOCOL_VERSION,
  TransferableBufferPool,
  align8,
  areGateMetricsFinite,
  assertFiniteStep,
  computeSnapshotByteLength,
  createSnapshotViews,
  type BenchPerformanceSummary,
  type BenchRunOptions,
  type GateResult,
  type GateStatus,
  type P0BrowserBenchReport,
  type PercentileStats,
  type RecycleBufferMessage,
  type SnapshotMessage,
  type WebApiStatus,
} from './protocol';

export type RapierApi = typeof RapierModule;

export const GRAVITY_Y = DEFAULT_P0_ENGINE_CONFIG.gravity[1];
export const EXTERNAL_HZ = 120;
export const INTERNAL_SUBSTEPS = DEFAULT_P0_ENGINE_CONFIG.internalSubsteps;
export const SUBSTEP_DT = DEFAULT_P0_ENGINE_CONFIG.substepDt;
export const NUM_SOLVER_ITERATIONS = DEFAULT_P0_ENGINE_CONFIG.numSolverIterations;
export const NUM_INTERNAL_PGS_ITERATIONS = DEFAULT_P0_ENGINE_CONFIG.numInternalPgsIterations;
export const CONTACT_NATURAL_FREQUENCY = 30;
export const LENGTH_UNIT = DEFAULT_P0_ENGINE_CONFIG.lengthUnit ?? 1.0;
export const NORMALIZED_ALLOWED_LINEAR_ERROR =
  DEFAULT_P0_ENGINE_CONFIG.normalizedAllowedLinearError ?? 0.001;
export const NORMALIZED_PREDICTION_DISTANCE =
  DEFAULT_P0_ENGINE_CONFIG.normalizedPredictionDistance ?? 0.02;
export const MAX_CCD_SUBSTEPS = DEFAULT_P0_ENGINE_CONFIG.maxCcdSubsteps;
export const RAPIER_PACKAGE_LABEL = '@dimforge/rapier3d-deterministic@0.21.0';

export interface SuiteProgressEvent {
  gateId: string;
  gateName: string;
  completedCount: number;
  totalCount: number;
  status: GateStatus | 'RUNNING';
  elapsedMs: number;
}

export interface RunP0SuiteParams {
  rapier: RapierApi;
  runId: string;
  workerEpoch: number;
  wasmInitMs: number;
  options?: BenchRunOptions;
  getWasmMemoryBytes?: () => number | null;
  isAborted?: () => boolean;
  onProgress?: (event: SuiteProgressEvent) => void;
}

// ============================================================================
// Configured World & Deterministic State Hashing Helpers (Zero DOM/Node)
// ============================================================================

function createConfiguredWorld(
  RAPIER: RapierApi,
  dt: number = SUBSTEP_DT,
  gravityY: number = GRAVITY_Y,
): RapierModule.World {
  const world = new RAPIER.World({ x: 0, y: gravityY, z: 0 });
  world.timestep = dt;
  world.numSolverIterations = NUM_SOLVER_ITERATIONS;
  world.numInternalPgsIterations = NUM_INTERNAL_PGS_ITERATIONS;
  world.maxCcdSubsteps = MAX_CCD_SUBSTEPS;
  world.integrationParameters.contact_natural_frequency = CONTACT_NATURAL_FREQUENCY;
  world.integrationParameters.lengthUnit = LENGTH_UNIT;
  world.integrationParameters.normalizedAllowedLinearError = NORMALIZED_ALLOWED_LINEAR_ERROR;
  world.integrationParameters.normalizedPredictionDistance = NORMALIZED_PREDICTION_DISTANCE;
  return world;
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function toPercentileStats(samples: readonly number[]): PercentileStats {
  const stats = computeLatencyStats(samples);
  return {
    samples: stats.count,
    minMs: round6(stats.minMs),
    p50Ms: round6(stats.p50Ms),
    p95Ms: round6(stats.p95Ms),
    p99Ms: round6(stats.p99Ms),
    maxMs: round6(stats.maxMs),
    meanMs: round6(stats.meanMs),
  };
}

function hashBodyStates(
  world: RapierModule.World,
  bodyHandles: readonly number[],
): { digest: string; values: Float64Array } {
  // 13 f64 per body: pos(3) + rot(4) + linvel(3) + angvel(3)
  const values = new Float64Array(bodyHandles.length * 13);
  const buffer = new ArrayBuffer(values.byteLength);
  const view = new DataView(buffer);
  let offset = 0;
  let idx = 0;

  for (const handle of bodyHandles) {
    const body = world.getRigidBody(handle);
    if (!body) {
      throw new Error(`Missing rigid body handle ${handle} during state hashing`);
    }
    const t = body.translation();
    const r = body.rotation();
    const lv = body.linvel();
    const av = body.angvel();

    // Canonicalize quaternion sign via w -> x -> y -> z first non-zero positive rule
    const [qx, qy, qz, qw] = canonicalizeQuaternionSign([r.x, r.y, r.z, r.w]);
    const nums = [t.x, t.y, t.z, qx, qy, qz, qw, lv.x, lv.y, lv.z, av.x, av.y, av.z];
    for (const raw of nums) {
      if (!Number.isFinite(raw)) {
        throw new Error(`Non-finite physical state detected on body handle ${handle}: ${raw}`);
      }
      const val = normalizeZero(raw);
      values[idx] = val;
      idx += 1;
      view.setFloat64(offset, val, true);
      offset += 8;
    }
  }

  const digest = sha256Hex(new Uint8Array(buffer));
  return { digest, values };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildSmallRoverOverStep(RAPIER: RapierApi): {
  world: RapierModule.World;
  bodyHandles: number[];
  colliderHandles: number[];
  wheelJointHandles: number[];
  chassisHandle: number;
  wheelHandles: number[];
} {
  const world = createConfiguredWorld(RAPIER);
  const colliderHandles: number[] = [];

  const floorBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.25, -4));
  colliderHandles.push(
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(4.0, 0.25, 8.0)
        .setFriction(Math.sqrt(0.85))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
      floorBody,
    ).handle,
  );
  const stepBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0.025, -1.5));
  colliderHandles.push(
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(2.0, 0.025, 0.25)
        .setFriction(Math.sqrt(0.75))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
      stepBody,
    ).handle,
  );

  const chassis = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(0, 0.25, 0)
      .setCanSleep(false)
      .setAdditionalMassProperties(
        10.0,
        { x: 0, y: 0.02, z: 0 },
        { x: 0.45, y: 0.55, z: 0.2 },
        { x: 0, y: 0, z: 0, w: 1 },
      ),
  );
  colliderHandles.push(
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(0.15, 0.015, 0.32)
        .setDensity(0)
        .setFriction(Math.sqrt(0.35))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
      chassis,
    ).handle,
  );
  colliderHandles.push(
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(0.06, 0.04, 0.08).setTranslation(0, 0.055, 0).setDensity(0),
      chassis,
    ).handle,
  );

  const motorOffsets: readonly [number, number][] = [
    [0.19, -0.22],
    [0.19, 0.22],
    [-0.19, -0.22],
    [-0.19, 0.22],
  ];
  for (const [mx, mz] of motorOffsets) {
    colliderHandles.push(
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.04, 0.03, 0.04).setTranslation(mx, 0, mz).setDensity(0),
        chassis,
      ).handle,
    );
  }

  const wheelPositions: readonly [number, number, number][] = [
    [0.3, 0.25, -0.22],
    [0.3, 0.25, 0.22],
    [-0.3, 0.25, -0.22],
    [-0.3, 0.25, 0.22],
  ];
  const wheelHandles: number[] = [];
  const wheelJointHandles: number[] = [];
  const bodyHandles: number[] = [chassis.handle];

  const cylRotX = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
  for (const [wx, wy, wz] of wheelPositions) {
    const wheel = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(wx, wy, wz)
        .setCanSleep(false)
        .setAdditionalMassProperties(
          1.8,
          { x: 0, y: 0, z: 0 },
          { x: 0.03969, y: 0.02166, z: 0.02166 },
          { x: 0, y: 0, z: 0, w: 1 },
        ),
    );
    colliderHandles.push(
      world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.055, 0.21)
          .setRotation(cylRotX)
          .setDensity(0)
          .setFriction(Math.sqrt(0.95))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
        wheel,
      ).handle,
    );
    const jd = RAPIER.JointData.revolute(
      { x: wx, y: 0, z: wz },
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    );
    const joint = world.createImpulseJoint(jd, chassis, wheel, true);
    joint.setContactsEnabled(false);
    wheelHandles.push(wheel.handle);
    wheelJointHandles.push(joint.handle);
    bodyHandles.push(wheel.handle);
  }

  return {
    world,
    bodyHandles,
    colliderHandles,
    wheelJointHandles,
    chassisHandle: chassis.handle,
    wheelHandles,
  };
}

// ============================================================================
// Individual P0 Gates
// ============================================================================

function runPH01(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();
  const y0 = 1.0;
  const durationS = 0.3;

  const evalRate = (
    hz: number,
    gravityY: number,
  ): { y: number; vy: number; discreteErr: number; contPosErr: number; contVelErr: number } => {
    const dt = 1 / hz;
    const steps = Math.round(durationS * hz);
    const world = createConfiguredWorld(RAPIER, dt, gravityY);
    try {
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, y0, 0)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      world.createCollider(RAPIER.ColliderDesc.ball(0.05).setDensity(1.0), body);
      for (let i = 0; i < steps; i += 1) {
        world.step();
      }
      const y = body.translation().y;
      const vy = body.linvel().y;
      // Rapier 0.21 TGS-Soft uses NUM_SOLVER_ITERATIONS internal velocity/position substeps per step
      const subStepsTotal = steps * NUM_SOLVER_ITERATIONS;
      const dtSub = dt / NUM_SOLVER_ITERATIONS;
      const yDiscrete = y0 + gravityY * dtSub * dtSub * (subStepsTotal * (subStepsTotal + 1)) * 0.5;
      const yCont = y0 + 0.5 * gravityY * durationS * durationS;
      const vCont = gravityY * durationS;
      return {
        y,
        vy,
        discreteErr: Math.abs(y - yDiscrete),
        contPosErr: Math.abs(y - yCont),
        contVelErr: Math.abs(vy - vCont),
      };
    } finally {
      world.free();
    }
  };

  const r60 = evalRate(60, GRAVITY_Y);
  const r120 = evalRate(120, GRAVITY_Y);
  const r240 = evalRate(240, GRAVITY_Y);

  // Negative control: wrong gravity g = -9.5 must fail against reference g = -9.80665
  const neg = evalRate(240, -9.5);
  const negVelErrVsRef = Math.abs(neg.vy - GRAVITY_Y * durationS);
  const negPosErrVsRef = Math.abs(neg.y - (y0 + 0.5 * GRAVITY_Y * durationS * durationS));
  const negativeControlRejected = negVelErrVsRef > 0.001 && negPosErrVsRef > 0.001;

  const ratio60to120 = r60.contPosErr / r120.contPosErr;
  const ratio120to240 = r120.contPosErr / r240.contPosErr;

  const tracker = new FiniteMetricTracker();
  tracker.checkFinite(
    'ph01',
    r60.y,
    r60.vy,
    r60.contPosErr,
    r120.y,
    r120.vy,
    r120.contPosErr,
    r240.y,
    r240.vy,
    r240.discreteErr,
    r240.contPosErr,
    r240.contVelErr,
    neg.y,
    neg.vy,
    negVelErrVsRef,
    negPosErrVsRef,
    ratio60to120,
    ratio120to240,
  );

  const passed =
    tracker.allFinite &&
    r240.discreteErr <= 0.001 &&
    r240.contVelErr <= 0.001 &&
    ratio60to120 >= 1.95 &&
    ratio60to120 <= 2.05 &&
    ratio120to240 >= 1.95 &&
    ratio120to240 <= 2.05 &&
    negativeControlRejected;

  return {
    id: 'PH01',
    name: '自由落下・TGS-Soft 1次収束 (60/120/240Hz)',
    category: 'physics',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `240Hz離散誤差 ${r240.discreteErr.toExponential(2)} m、速度誤差 ${r240.contVelErr.toExponential(2)} m/s、1次収束比 ${round6(ratio120to240)}`
      : 'PH01 自由落下誤差または収束比が基準外',
    metrics: {
      integratorModel: 'TGS-Soft (numSolverIterations=8 substeps)',
      y240: round6(r240.y),
      vy240: round6(r240.vy),
      discretePosErrM: Number(r240.discreteErr.toExponential(6)),
      velErrMs: Number(r240.contVelErr.toExponential(6)),
      convergenceRatio: round6(ratio120to240),
      negWrongGravityDiffMm: round6(negPosErrVsRef * 1000),
      y240DiscreteErrM: round6(r240.discreteErr),
      v240ContErrMs: round6(r240.contVelErr),
      contPosErr60HzM: round6(r60.contPosErr),
      contPosErr120HzM: round6(r120.contPosErr),
      contPosErr240HzM: round6(r240.contPosErr),
      convergenceRatio60to120: round6(ratio60to120),
      convergenceRatio120to240: round6(ratio120to240),
      negativeControlVelErrMs: round6(negVelErrVsRef),
      negativeControlRejected,
      allFinite: tracker.allFinite,
    },
  };
}

function runPH02(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();

  // Off-diagonal L-shaped composite body using @forge-arena/math
  const boxes = [
    { rho: 2700, sx: 0.4, sy: 0.1, sz: 0.1, px: 0.0, py: 0.0, pz: 0.0 },
    { rho: 7850, sx: 0.1, sy: 0.3, sz: 0.1, px: 0.25, py: 0.15, pz: 0.0 },
  ] as const;

  let totalMass = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  const masses = boxes.map((b) => b.rho * b.sx * b.sy * b.sz);
  for (let i = 0; i < boxes.length; i += 1) {
    const m = masses[i]!;
    totalMass += m;
    cx += m * boxes[i]!.px;
    cy += m * boxes[i]!.py;
    cz += m * boxes[i]!.pz;
  }
  cx /= totalMass;
  cy /= totalMass;
  cz /= totalMass;

  const I: Mat3 = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i]!;
    const m = masses[i]!;
    const ix = (m / 12) * (b.sy * b.sy + b.sz * b.sz);
    const iy = (m / 12) * (b.sx * b.sx + b.sz * b.sz);
    const iz = (m / 12) * (b.sx * b.sx + b.sy * b.sy);
    const dx = b.px - cx;
    const dy = b.py - cy;
    const dz = b.pz - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    I[0] += ix + m * (d2 - dx * dx);
    I[1] += m * (-dx * dy);
    I[2] += m * (-dx * dz);
    I[3] += m * (-dy * dx);
    I[4] += iy + m * (d2 - dy * dy);
    I[5] += m * (-dy * dz);
    I[6] += m * (-dz * dx);
    I[7] += m * (-dz * dy);
    I[8] += iz + m * (d2 - dz * dz);
  }

  const decomp = decomposeInertiaTensor(I);
  const [qx, qy, qz, qw] = canonicalizeQuat(decomp.principalAxesQuat);

  const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, 0);
  try {
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setCanSleep(false)
        .setAdditionalMassProperties(
          totalMass,
          { x: cx, y: cy, z: cz },
          {
            x: decomp.principalInertia[0],
            y: decomp.principalInertia[1],
            z: decomp.principalInertia[2],
          },
          { x: qx, y: qy, z: qz, w: qw },
        ),
    );
    for (const b of boxes) {
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(b.sx / 2, b.sy / 2, b.sz / 2)
          .setTranslation(b.px, b.py, b.pz)
          .setDensity(0),
        body,
      );
    }
    body.recomputeMassPropertiesFromColliders();

    const rbMass = body.mass();
    const rbCom = body.localCom();
    const rbPrincipal = body.principalInertia();
    const rbFrame = body.principalInertiaLocalFrame();

    const Irb = reconstructInertiaTensor(
      [rbPrincipal.x, rbPrincipal.y, rbPrincipal.z],
      [rbFrame.x, rbFrame.y, rbFrame.z, rbFrame.w],
    );

    const massRelErr = Math.abs(rbMass - totalMass) / totalMass;
    const comErr = Math.hypot(rbCom.x - cx, rbCom.y - cy, rbCom.z - cz);
    const inertiaRelFrobErr = mat3FrobeniusDiff(I, Irb) / mat3FrobeniusNorm(I);

    const tau = [0, 0, 2.0] as const;
    body.addTorque({ x: tau[0], y: tau[1], z: tau[2] }, true);
    world.step();
    const av = body.angvel();
    const Iinv = invertMat3(I);
    const expWx = (Iinv[0] * tau[0] + Iinv[1] * tau[1] + Iinv[2] * tau[2]) * SUBSTEP_DT;
    const expWy = (Iinv[3] * tau[0] + Iinv[4] * tau[1] + Iinv[5] * tau[2]) * SUBSTEP_DT;
    const expWz = (Iinv[6] * tau[0] + Iinv[7] * tau[1] + Iinv[8] * tau[2]) * SUBSTEP_DT;
    const expNorm = Math.hypot(expWx, expWy, expWz);
    const rotRespRelErr = Math.hypot(av.x - expWx, av.y - expWy, av.z - expWz) / expNorm;

    const tracker = new FiniteMetricTracker();
    tracker.checkFinite(
      'ph02',
      totalMass,
      rbMass,
      massRelErr,
      comErr,
      inertiaRelFrobErr,
      rotRespRelErr,
      I[1],
    );

    const passed =
      tracker.allFinite &&
      massRelErr <= 1e-5 &&
      comErr <= 1e-5 &&
      inertiaRelFrobErr <= 1e-5 &&
      rotRespRelErr <= 1e-3;

    return {
      id: 'PH02',
      name: '非対角複合剛体の質量・重心・慣性テンソル読戻しと回転応答',
      category: 'physics',
      required: true,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: round6(performance.now() - t0),
      summary: passed
        ? `質量誤差 ${massRelErr.toExponential(2)}、慣性Frobenius誤差 ${inertiaRelFrobErr.toExponential(2)}、回転応答誤差 ${rotRespRelErr.toExponential(2)}`
        : 'PH02 質量・慣性または回転応答誤差が許容超過',
      metrics: {
        analyticalMassKg: round6(totalMass),
        readbackMassKg: round6(rbMass),
        massRelErr: Number(massRelErr.toExponential(4)),
        comErrM: Number(comErr.toExponential(4)),
        frobRelErr: Number(inertiaRelFrobErr.toExponential(4)),
        torqueRelErr: Number(rotRespRelErr.toExponential(4)),
        inertiaRelFrobErr: Number(inertiaRelFrobErr.toExponential(4)),
        rotResponseRelErr: Number(rotRespRelErr.toExponential(4)),
        offDiagonalIxy: round6(I[1]),
        allFinite: tracker.allFinite,
      },
    };
  } finally {
    world.free();
  }
}

function runPH04(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();
  const muBox = 0.95;
  const muPlane = 0.55;
  const muEff = Math.sqrt(muBox * muPlane);
  const thetaCritDeg = (Math.atan(muEff) * 180) / Math.PI;
  const thetaHoldDeg = thetaCritDeg - 2.0;
  const thetaSlideDeg = thetaCritDeg + 2.0;

  const runSlope = (angleDeg: number): { downDispM: number; downSpeedMs: number; allFinite: boolean } => {
    const theta = (angleDeg * Math.PI) / 180;
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, GRAVITY_Y);
    try {
      const qPlane = { x: 0, y: 0, z: Math.sin(-theta / 2), w: Math.cos(-theta / 2) };
      const nx = Math.sin(theta);
      const ny = Math.cos(theta);
      const dx = Math.cos(theta);
      const dy = -Math.sin(theta);

      const planeBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setRotation(qPlane));
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(5.0, 0.05, 2.0)
          .setFriction(Math.sqrt(muPlane))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        planeBody,
      );

      const startOffset = 0.1;
      const sx = nx * startOffset;
      const sy = ny * startOffset;
      const boxBody = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(sx, sy, 0)
          .setRotation(qPlane)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.15, 0.05, 0.15)
          .setMass(2.0)
          .setFriction(Math.sqrt(muBox))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        boxBody,
      );

      let stepAllFinite = true;
      for (let i = 0; i < 240; i += 1) {
        world.step();
        const ps = boxBody.translation();
        const qs = boxBody.rotation();
        const vs = boxBody.linvel();
        const ws = boxBody.angvel();
        if (
          !Number.isFinite(ps.x) || !Number.isFinite(ps.y) || !Number.isFinite(ps.z) ||
          !Number.isFinite(qs.x) || !Number.isFinite(qs.y) || !Number.isFinite(qs.z) || !Number.isFinite(qs.w) ||
          !Number.isFinite(vs.x) || !Number.isFinite(vs.y) || !Number.isFinite(vs.z) ||
          !Number.isFinite(ws.x) || !Number.isFinite(ws.y) || !Number.isFinite(ws.z)
        ) {
          stepAllFinite = false;
        }
      }
      const p = boxBody.translation();
      const v = boxBody.linvel();
      return {
        downDispM: (p.x - sx) * dx + (p.y - sy) * dy,
        downSpeedMs: v.x * dx + v.y * dy,
        allFinite: stepAllFinite,
      };
    } finally {
      world.free();
    }
  };

  const hold = runSlope(thetaHoldDeg);
  const slide = runSlope(thetaSlideDeg);

  const tracker = new FiniteMetricTracker();
  tracker.checkFinite(
    'ph04',
    muEff,
    thetaCritDeg,
    hold.downDispM,
    hold.downSpeedMs,
    slide.downDispM,
    slide.downSpeedMs,
  );

  const passed =
    tracker.allFinite &&
    hold.allFinite &&
    slide.allFinite &&
    Math.abs(hold.downDispM) < 0.01 &&
    Math.abs(hold.downSpeedMs) < 0.02 &&
    slide.downDispM > 0.05 &&
    slide.downSpeedMs > 0.1;

  return {
    id: 'PH04',
    name: '摩擦斜面境界 (θ = atan(μ) ± 2°)',
    category: 'physics',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `μ=${round6(muEff)} (θcrit=${round6(thetaCritDeg)}°): 静止側変位 ${round6(hold.downDispM)} m / 滑り側変位 ${round6(slide.downDispM)} m`
      : 'PH04 摩擦斜面の静止/滑り分離に失敗',
    metrics: {
      muEff: round6(muEff),
      critAngleDeg: round6(thetaCritDeg),
      staticDispM: round6(hold.downDispM),
      muEffective: round6(muEff),
      thetaCritDeg: round6(thetaCritDeg),
      thetaHoldDeg: round6(thetaHoldDeg),
      thetaSlideDeg: round6(thetaSlideDeg),
      restitutionCombineRule: 'Average',
      holdDispM: round6(hold.downDispM),
      holdSpeedMs: round6(hold.downSpeedMs),
      slideDispM: round6(slide.downDispM),
      slideSpeedMs: round6(slide.downSpeedMs),
      allFinite: tracker.allFinite,
    },
  };
}

function runPH05(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();

  const runCollision = (
    m1: number,
    v1: number,
    m2: number,
    v2: number,
    restitution: number,
  ): { momentumRelErr: number; eMeasured: number } => {
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, 0);
    try {
      const b1 = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(-0.3, 0, 0)
          .setLinvel(v1, 0, 0)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.ball(0.1)
          .setMass(m1)
          .setFriction(0)
          .setRestitution(restitution)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        b1,
      );

      const b2 = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0.3, 0, 0)
          .setLinvel(v2, 0, 0)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.ball(0.1)
          .setMass(m2)
          .setFriction(0)
          .setRestitution(restitution)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        b2,
      );

      for (let i = 0; i < 96; i += 1) {
        world.step();
      }
      const v1After = b1.linvel().x;
      const v2After = b2.linvel().x;
      const pBefore = m1 * v1 + m2 * v2;
      const pAfter = m1 * v1After + m2 * v2After;
      const denom = Math.max(m1 * Math.abs(v1) + m2 * Math.abs(v2), 1e-6);
      const momentumRelErr = Math.abs(pAfter - pBefore) / denom;
      const eMeasured = -(v2After - v1After) / (v2 - v1);

      return { momentumRelErr, eMeasured };
    } finally {
      world.free();
    }
  };

  const inelastic = runCollision(2.0, 2.0, 1.0, -1.0, 0.05);
  const elastic = runCollision(2.0, 2.0, 1.0, -1.0, 1.0);
  const zeroMomentum = runCollision(1.0, 1.5, 1.0, -1.5, 0.05);

  const tracker = new FiniteMetricTracker();
  tracker.checkFinite(
    'ph05',
    inelastic.momentumRelErr,
    inelastic.eMeasured,
    elastic.momentumRelErr,
    elastic.eMeasured,
    zeroMomentum.momentumRelErr,
  );
  tracker.trackMax('maxMomentumErr', inelastic.momentumRelErr);
  tracker.trackMax('maxMomentumErr', elastic.momentumRelErr);
  tracker.trackMax('maxMomentumErr', zeroMomentum.momentumRelErr);
  const maxMomentumErr = tracker.getMax('maxMomentumErr');

  const passed =
    tracker.allFinite &&
    maxMomentumErr <= 0.01 &&
    Math.abs(inelastic.eMeasured - 0.05) <= 0.02 &&
    Math.abs(elastic.eMeasured - 1.0) <= 0.02;

  return {
    id: 'PH05',
    name: '孤立衝突・運動量保存 (e=0.05 競技設定 / e=1.0 診断)',
    category: 'physics',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `e=0.05実測 ${round6(inelastic.eMeasured)} / e=1.0実測 ${round6(elastic.eMeasured)}、最大運動量誤差 ${maxMomentumErr.toExponential(2)}`
      : 'PH05 運動量保存または反発係数誤差が基準超過',
    metrics: {
      e005Meas: round6(inelastic.eMeasured),
      e100Meas: round6(elastic.eMeasured),
      maxMomentumErr: Number(maxMomentumErr.toExponential(4)),
      inelasticMomentumRelErr: Number(inelastic.momentumRelErr.toExponential(4)),
      inelasticMeasuredE: round6(inelastic.eMeasured),
      elasticMomentumRelErr: Number(elastic.momentumRelErr.toExponential(4)),
      elasticMeasuredE: round6(elastic.eMeasured),
      zeroMomentumRelErr: Number(zeroMomentum.momentumRelErr.toExponential(4)),
      allFinite: tracker.allFinite,
    },
  };
}

function runPH06(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();

  const tracker = new FiniteMetricTracker();
  {
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, GRAVITY_Y);
    try {
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 1.0, 0));
      const arm = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0.8, 0).setCanSleep(false),
      );
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.04, 0.2, 0.04).setMass(1.0), arm);

      const jd = RAPIER.JointData.revolute(
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0.2, z: 0 },
        { x: 1, y: 0, z: 0 },
      );
      const joint = world.createImpulseJoint(jd, base, arm, true) as RapierModule.RevoluteImpulseJoint;
      joint.setLimits(-0.8, 0.8);
      joint.setContactsEnabled(false);

      for (let i = 0; i < 240; i += 1) {
        arm.resetTorques(true);
        arm.addTorque({ x: 2.0, y: 0, z: 0 }, true);
        world.step();

        const tArm = arm.translation();
        const rArm = arm.rotation();
        const lvArm = arm.linvel();
        const avArm = arm.angvel();
        tracker.checkFinite(
          'hingeArmState',
          tArm.x,
          tArm.y,
          tArm.z,
          rArm.x,
          rArm.y,
          rArm.z,
          rArm.w,
          lvArm.x,
          lvArm.y,
          lvArm.z,
          avArm.x,
          avArm.y,
          avArm.z,
        );
        const qTuple: TupleQuat = [rArm.x, rArm.y, rArm.z, rArm.w];
        const rotatedAnchor = quatRotateVec3(qTuple, [0, 0.2, 0]);
        const drift = Math.hypot(
          tArm.x + rotatedAnchor[0],
          tArm.y + rotatedAnchor[1] - 1.0,
          tArm.z + rotatedAnchor[2],
        );
        tracker.trackMax('hingeAnchorDriftM', drift);

        const localDown = quatRotateVec3(qTuple, [0, -1, 0]);
        const angle = Math.atan2(localDown[2], -localDown[1]);
        tracker.checkFinite('hingeAngleRad', angle);
        const overshoot = Number.isFinite(angle) ? Math.max(0, Math.abs(angle) - 0.8) : Number.NaN;
        tracker.trackMax('hingeLimitOvershootRad', overshoot);
      }
    } finally {
      world.free();
    }
  }

  {
    const adapter = new RapierPhysicsAdapter(DEFAULT_P0_ENGINE_CONFIG);
    const sliderState = createEmptyBodyState();
    try {
      adapter.createBody({ id: 'base', type: 'fixed', translation: [0, 1.0, 0] });
      adapter.createBody({
        id: 'slider',
        type: 'dynamic',
        translation: [0, 1.0, 0],
        canSleep: false,
      });
      adapter.createCollider({
        id: 'slider_col',
        bodyId: 'slider',
        shape: { kind: 'box', halfExtents: [0.05, 0.05, 0.05] },
        frictionMu: 0.5,
        density: 1.0 / (0.1 * 0.1 * 0.1),
      });
      adapter.createJoint({
        id: 'slider_limited',
        kind: 'prismatic',
        bodyA: 'base',
        bodyB: 'slider',
        anchorA: [0, 0, 0],
        anchorB: [0, 0, 0],
        axis: [1, 0, 0],
        limits: [-0.06, 0.06],
        contactsEnabled: false,
      });

      for (let i = 0; i < 240; i += 1) {
        adapter.clearForcesAndTorques();
        adapter.addForce('slider', [15.0, 0, 0]);
        adapter.stepSubstep();
        adapter.getBodyState('slider', sliderState);

        tracker.checkFinite(
          'sliderState',
          ...sliderState.translation,
          ...sliderState.rotation,
          ...sliderState.linvel,
          ...sliderState.angvel,
        );
        const lateral = Math.hypot(sliderState.translation[1] - 1.0, sliderState.translation[2]);
        tracker.trackMax('sliderLateralDriftM', lateral);

        const sliderX = sliderState.translation[0];
        const overshoot = Number.isFinite(sliderX) ? Math.max(0, Math.abs(sliderX) - 0.06) : Number.NaN;
        tracker.trackMax('sliderLimitOvershootM', overshoot);
      }
    } finally {
      adapter.dispose();
    }
  }

  const maxHingeAnchorDriftM = tracker.getMax('hingeAnchorDriftM');
  const maxHingeLimitOvershootRad = tracker.getMax('hingeLimitOvershootRad');
  const maxSliderLateralDriftM = tracker.getMax('sliderLateralDriftM');
  const maxSliderLimitOvershootM = tracker.getMax('sliderLimitOvershootM');

  const chain20 = run20JointChainStability({ numSolverIterations: 8 });
  tracker.checkFinite(
    'chain20',
    chain20.maxAnchorErrorM,
    chain20.maxAxisErrorRad,
    chain20.maxEnergyGainRatio,
    chain20.initialEnergyJ,
    chain20.finalEnergyJ,
  );

  const passed =
    tracker.allFinite &&
    chain20.allFinite &&
    chain20.passed &&
    maxHingeAnchorDriftM <= 0.002 &&
    maxHingeLimitOvershootRad <= 0.02 &&
    maxSliderLateralDriftM <= 0.002 &&
    maxSliderLimitOvershootM <= 0.002;

  return {
    id: 'PH06',
    name: 'ヒンジ/直動拘束 + 20関節連鎖安定性 (RapierPhysicsAdapter)',
    category: 'physics',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `ヒンジずれ ${(maxHingeAnchorDriftM * 1000).toFixed(3)} mm (超過 ${maxHingeLimitOvershootRad.toFixed(4)} rad) / 直動横ずれ ${(maxSliderLateralDriftM * 1000).toFixed(3)} mm / 20関節連鎖 anchor=${(chain20.maxAnchorErrorM * 1000).toFixed(2)} mm`
      : 'PH06 関節ずれ・限界超過・20関節連鎖または非有限値を検出',
    metrics: {
      hingeAnchorErrMm: round6(maxHingeAnchorDriftM * 1000),
      hingeOvershootRad: round6(maxHingeLimitOvershootRad),
      sliderLateralErrMm: round6(maxSliderLateralDriftM * 1000),
      sliderOvershootMm: round6(maxSliderLimitOvershootM * 1000),
      maxHingeAnchorDriftMm: round6(maxHingeAnchorDriftM * 1000),
      maxHingeLimitOvershootRad: round6(maxHingeLimitOvershootRad),
      maxSliderLateralDriftMm: round6(maxSliderLateralDriftM * 1000),
      maxSliderLimitOvershootMm: round6(maxSliderLimitOvershootM * 1000),
      chain20Passed: chain20.passed,
      chain20AllFinite: chain20.allFinite,
      chain20AuditedSubsteps: chain20.auditedSubsteps,
      chain20MaxAnchorErrorMm: round6(chain20.maxAnchorErrorM * 1000),
      chain20MaxAxisErrorRad: round6(chain20.maxAxisErrorRad),
      chain20MaxEnergyGainRatio: round6(chain20.maxEnergyGainRatio),
      allFinite: tracker.allFinite && chain20.allFinite,
    },
  };
}

function runPH14(): GateResult {
  const t0 = performance.now();
  const fixture = buildMaxScaleFixture({ enableDrive: true });
  const runner = createOptimizedRunner(fixture);
  try {
    const tracker = new FiniteMetricTracker();

    for (let tick = 0; tick < 240; tick += 1) {
      runner.stepOuterTick(tick, true);

      // BEDA-01: Measure real anchor separation error across all 47 joints on every tick
      for (const joint of fixture.joints) {
        const parentBody = fixture.world.getRigidBody(fixture.dynamicBodyHandles[joint.parentBodyIndex]!);
        const childBody = fixture.world.getRigidBody(fixture.dynamicBodyHandles[joint.childBodyIndex]!);
        if (!parentBody || !childBody) {
          tracker.checkFinite(`ph14_joint_${joint.id}_missing`, Number.NaN);
          continue;
        }
        const tp = parentBody.translation();
        const rp = parentBody.rotation();
        const tc = childBody.translation();
        const rc = childBody.rotation();
        tracker.checkFinite(
          `ph14_joint_${joint.id}`,
          tp.x,
          tp.y,
          tp.z,
          rp.x,
          rp.y,
          rp.z,
          rp.w,
          tc.x,
          tc.y,
          tc.z,
          rc.x,
          rc.y,
          rc.z,
          rc.w,
        );
        const qp: TupleQuat = [rp.x, rp.y, rp.z, rp.w];
        const qc: TupleQuat = [rc.x, rc.y, rc.z, rc.w];
        const apW = quatRotateVec3(qp, joint.anchorParent);
        const acW = quatRotateVec3(qc, joint.anchorChild);
        const dx = tc.x + acW[0] - (tp.x + apW[0]);
        const dy = tc.y + acW[1] - (tp.y + apW[1]);
        const dz = tc.z + acW[2] - (tp.z + apW[2]);
        let anchorErrM: number;
        if (joint.kind === 'prismatic') {
          const axW = quatRotateVec3(qp, joint.axis);
          const axLen = Math.hypot(axW[0], axW[1], axW[2]);
          const invAxLen = axLen > 0 ? 1 / axLen : 0;
          const ux = axW[0] * invAxLen;
          const uy = axW[1] * invAxLen;
          const uz = axW[2] * invAxLen;
          const proj = dx * ux + dy * uy + dz * uz;
          anchorErrM = Math.hypot(dx - proj * ux, dy - proj * uy, dz - proj * uz);
        } else {
          anchorErrM = Math.hypot(dx, dy, dz);
        }
        tracker.trackMax('maxAnchorErrM', anchorErrM);
      }

      if (tick % 12 === 11) {
        const stateVec = runner.captureStateVector();
        for (let i = 0; i < fixture.dynamicBodyHandles.length; i += 1) {
          const base = i * 13;
          for (let k = 0; k < 13; k += 1) {
            tracker.checkFinite(`ph14_body${i}_c${k}`, stateVec[base + k]!);
          }
          const pn = Math.hypot(stateVec[base]!, stateVec[base + 1]!, stateVec[base + 2]!);
          const ls = Math.hypot(stateVec[base + 7]!, stateVec[base + 8]!, stateVec[base + 9]!);
          const as = Math.hypot(stateVec[base + 10]!, stateVec[base + 11]!, stateVec[base + 12]!);
          tracker.trackMax('maxPosNorm', pn);
          tracker.trackMax('maxLinSpeed', ls);
          tracker.trackMax('maxAngSpeed', as);
        }
      }
    }

    const allFinite = tracker.allFinite;
    const maxPosNorm = tracker.getMax('maxPosNorm');
    const maxLinSpeed = tracker.getMax('maxLinSpeed');
    const maxAngSpeed = tracker.getMax('maxAngSpeed');
    const maxAnchorErrM = tracker.getMax('maxAnchorErrM');

    const passed =
      fixture.counts.dynamicBodies === 48 &&
      fixture.counts.dynamicColliders === 160 &&
      fixture.counts.movableJoints === 47 &&
      allFinite &&
      maxAnchorErrM <= 0.01 &&
      maxPosNorm < 50 &&
      maxLinSpeed < 30 &&
      maxAngSpeed < 100;

    return {
      id: 'PH14',
      name: '最大境界負荷 (buildMaxScaleFixture: 48剛体 / 160 collider / 47関節)',
      category: 'physics',
      required: true,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: round6(performance.now() - t0),
      summary: passed
        ? `本番最大fixture (48剛体/160 collider/47関節+TriMesh+駆動) 240 tick 全値有限・発散なし (最大速度 ${round6(maxLinSpeed)} m/s, 最大アンカー誤差 ${round6(maxAnchorErrM * 1000)} mm)`
        : 'PH14 最大境界負荷で非有限値・発散またはアンカー誤差超過を検知',
      metrics: {
        bodyCount: fixture.counts.dynamicBodies,
        colliderCount: fixture.counts.dynamicColliders,
        jointCount: fixture.counts.movableJoints,
        ticks: 240,
        maxSpeedMs: round6(maxLinSpeed),
        maxAnchorErrMm: round6(maxAnchorErrM * 1000),
        dynamicBodyCount: fixture.counts.dynamicBodies,
        dynamicColliderCount: fixture.counts.dynamicColliders,
        outerTicks: 240,
        collisionEvents: runner.totalCollisionEvents,
        allFinite,
        maxPosNormM: round6(maxPosNorm),
        maxLinSpeedMs: round6(maxLinSpeed),
        maxAngSpeedRadS: round6(maxAngSpeed),
      },
    };
  } finally {
    runner.free();
    fixture.free();
  }
}

function runTriMeshProbe(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();

  const buildStripMesh = (
    zStart: number,
    segments: number,
    segLen: number,
  ): { vertices: Float32Array; indices: Uint32Array } => {
    const verts: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i <= segments; i += 1) {
      const z = zStart - i * segLen;
      verts.push(-2.0, 0.0, z);
      verts.push(2.0, 0.0, z);
    }
    for (let i = 0; i < segments; i += 1) {
      const l0 = i * 2;
      const r0 = l0 + 1;
      const l1 = l0 + 2;
      const r1 = l0 + 3;
      idx.push(l0, r0, r1);
      idx.push(l0, r1, l1);
    }
    return { vertices: new Float32Array(verts), indices: new Uint32Array(idx) };
  };

  const rollAcrossMesh = (
    shape: 'sphere' | 'cylinder',
    flags: number,
    splitMaterialSeam: boolean,
  ): { maxUpwardVy: number; maxDeltaY: number; finalZ: number; allFinite: boolean } => {
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, GRAVITY_Y);
    try {
      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      if (!splitMaterialSeam) {
        const mesh = buildStripMesh(0, 20, 0.5);
        world.createCollider(
          RAPIER.ColliderDesc.trimesh(mesh.vertices, mesh.indices, flags)
            .setFriction(Math.sqrt(0.85))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(0.05)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          ground,
        );
      } else {
        const meshA = buildStripMesh(0, 8, 0.5);
        const meshB = buildStripMesh(-4.0, 8, 0.5);
        world.createCollider(
          RAPIER.ColliderDesc.trimesh(meshA.vertices, meshA.indices, flags)
            .setFriction(Math.sqrt(0.85))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(0.05)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          ground,
        );
        world.createCollider(
          RAPIER.ColliderDesc.trimesh(meshB.vertices, meshB.indices, flags)
            .setFriction(Math.sqrt(0.75))
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
            .setRestitution(0.05)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
          ground,
        );
      }

      const radius = 0.21;
      const vForward = -3.0;
      const wheel = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, radius, -0.5)
          .setLinvel(0, 0, vForward)
          .setAngvel({ x: vForward / radius, y: 0, z: 0 })
          .enabledRotations(true, false, false)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      const cylRotX = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
      const colliderDesc =
        shape === 'sphere'
          ? RAPIER.ColliderDesc.ball(radius)
          : RAPIER.ColliderDesc.cylinder(0.055, radius).setRotation(cylRotX);
      world.createCollider(
        colliderDesc
          .setMass(1.8)
          .setFriction(Math.sqrt(0.95))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        wheel,
      );

      const rollTracker = new FiniteMetricTracker();
      for (let i = 0; i < 360; i += 1) {
        world.step();
        if (i >= 12) {
          const pos = wheel.translation();
          const vel = wheel.linvel();
          rollTracker.checkFinite('trimeshStep', pos.x, pos.y, pos.z, vel.x, vel.y, vel.z);
          const vy = vel.y;
          const dy = Math.abs(pos.y - radius);
          rollTracker.trackMax('maxUpwardVy', vy);
          rollTracker.trackMax('maxDeltaY', dy);
        }
      }
      const finalZ = wheel.translation().z;
      rollTracker.checkFinite('trimeshFinalZ', finalZ);
      return {
        maxUpwardVy: rollTracker.getMax('maxUpwardVy'),
        maxDeltaY: rollTracker.getMax('maxDeltaY'),
        finalZ,
        allFinite: rollTracker.allFinite,
      };
    } finally {
      world.free();
    }
  };

  const fixFlagValue = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES;
  const sphereNoFix = rollAcrossMesh('sphere', 0, false);
  const sphereWithFix = rollAcrossMesh('sphere', fixFlagValue, false);
  const cylNoFix = rollAcrossMesh('cylinder', 0, false);
  const cylWithFix = rollAcrossMesh('cylinder', fixFlagValue, false);
  const cylSplitSeam = rollAcrossMesh('cylinder', fixFlagValue, true);

  const sphereClean = sphereWithFix.maxUpwardVy < 0.02 && sphereWithFix.maxDeltaY < 0.002;
  const cylImproved =
    cylWithFix.maxDeltaY < cylNoFix.maxDeltaY &&
    cylWithFix.maxUpwardVy < cylNoFix.maxUpwardVy &&
    cylWithFix.maxDeltaY < 0.005;
  const splitBounded = cylSplitSeam.maxDeltaY < 0.005;

  const allFinite =
    sphereNoFix.allFinite &&
    sphereWithFix.allFinite &&
    cylNoFix.allFinite &&
    cylWithFix.allFinite &&
    cylSplitSeam.allFinite;
  const passed = allFinite && fixFlagValue === 144 && sphereClean && cylImproved && splitBounded;

  return {
    id: 'PROBE_TRIMESH',
    name: 'TriMesh FIX_INTERNAL_EDGES 継ぎ目ゴースト衝突 Probe',
    category: 'probe',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `FIX_INTERNAL_EDGES(${fixFlagValue}): 球 maxVy=${round6(sphereWithFix.maxUpwardVy)} m/s、円柱 ΔY=${(cylWithFix.maxDeltaY * 1000).toFixed(2)}mm (無効時 ${(cylNoFix.maxDeltaY * 1000).toFixed(2)}mm)、材質境界 ${(cylSplitSeam.maxDeltaY * 1000).toFixed(2)}mm`
      : 'TriMesh FIX_INTERNAL_EDGES 転動プローブが基準未達',
    metrics: {
      fixInternalEdgesFlag: fixFlagValue,
      sphereDisabledMaxVyMs: round6(sphereNoFix.maxUpwardVy),
      sphereEnabledMaxVyMs: round6(sphereWithFix.maxUpwardVy),
      sphereEnabledMaxDeltaYM: round6(sphereWithFix.maxDeltaY),
      sphereEnabledFinalZM: round6(sphereWithFix.finalZ),
      cylinderDisabledMaxVyMs: round6(cylNoFix.maxUpwardVy),
      cylinderDisabledMaxDeltaYM: round6(cylNoFix.maxDeltaY),
      cylinderEnabledMaxVyMs: round6(cylWithFix.maxUpwardVy),
      cylinderEnabledMaxDeltaYM: round6(cylWithFix.maxDeltaY),
      cylinderEnabledFinalZM: round6(cylWithFix.finalZ),
      materialBoundaryMaxVyMs: round6(cylSplitSeam.maxUpwardVy),
      materialBoundaryMaxDeltaYM: round6(cylSplitSeam.maxDeltaY),
      allFinite,
    },
  };
}

function runPassiveBrakeProbe(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();
  const inertiaX = 0.05;
  const maxBrakeTorque = 2.0;

  const tracker = new FiniteMetricTracker();
  let finalOmegaSpindown = 0;
  {
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, 0);
    try {
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const rotor = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setAngvel({ x: 20.0, y: 0, z: 0 })
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false)
          .setAdditionalMassProperties(
            1.0,
            { x: 0, y: 0, z: 0 },
            { x: inertiaX, y: inertiaX, z: inertiaX },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      world.createCollider(RAPIER.ColliderDesc.ball(0.05).setDensity(0), rotor);
      const jd = RAPIER.JointData.revolute({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
      const joint = world.createImpulseJoint(jd, base, rotor, true) as RapierModule.RevoluteImpulseJoint;
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 200.0);
      joint.setMotorMaxForce(maxBrakeTorque);

      let prevEnergy = 0.5 * inertiaX * 20.0 * 20.0;
      for (let i = 0; i < 240; i += 1) {
        world.step();
        const p = rotor.translation();
        const r = rotor.rotation();
        const lv = rotor.linvel();
        const av = rotor.angvel();
        tracker.checkFinite(
          'brakeSpindownState',
          p.x,
          p.y,
          p.z,
          r.x,
          r.y,
          r.z,
          r.w,
          lv.x,
          lv.y,
          lv.z,
          av.x,
          av.y,
          av.z,
        );
        const wx = av.x;
        tracker.trackMin('minOmegaSpindown', wx, Infinity);
        const energy = 0.5 * inertiaX * wx * wx;
        const inc = energy - prevEnergy;
        tracker.trackMax('maxEnergyIncreaseJ', inc, 0);
        prevEnergy = energy;
      }
      finalOmegaSpindown = rotor.angvel().x;
      tracker.checkFinite('finalOmegaSpindown', finalOmegaSpindown);
    } finally {
      world.free();
    }
  }

  const runTorqueLoad = (extTorque: number): number => {
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, 0);
    try {
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const rotor = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setCanSleep(false)
          .setAdditionalMassProperties(
            1.0,
            { x: 0, y: 0, z: 0 },
            { x: inertiaX, y: inertiaX, z: inertiaX },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      world.createCollider(RAPIER.ColliderDesc.ball(0.05).setDensity(0), rotor);
      const jd = RAPIER.JointData.revolute({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
      const joint = world.createImpulseJoint(jd, base, rotor, true) as RapierModule.RevoluteImpulseJoint;
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 200.0);
      joint.setMotorMaxForce(maxBrakeTorque);

      for (let i = 0; i < 120; i += 1) {
        rotor.resetTorques(true);
        rotor.addTorque({ x: extTorque, y: 0, z: 0 }, true);
        world.step();
        const p = rotor.translation();
        const r = rotor.rotation();
        const lv = rotor.linvel();
        const av = rotor.angvel();
        tracker.checkFinite(
          `brakeLoad_${extTorque}`,
          p.x,
          p.y,
          p.z,
          r.x,
          r.y,
          r.z,
          r.w,
          lv.x,
          lv.y,
          lv.z,
          av.x,
          av.y,
          av.z,
        );
      }
      return rotor.angvel().x;
    } finally {
      world.free();
    }
  };

  const holdOmega = runTorqueLoad(1.5);
  const slipOmega = runTorqueLoad(3.0);
  tracker.checkFinite('brakeLoads', holdOmega, slipOmega);
  const minOmegaSpindown = tracker.getMin('minOmegaSpindown', Infinity);
  const maxEnergyIncreaseJ = tracker.getMax('maxEnergyIncreaseJ', 0);

  const passed =
    tracker.allFinite &&
    minOmegaSpindown >= -1e-4 &&
    Math.abs(finalOmegaSpindown) < 0.05 &&
    maxEnergyIncreaseJ <= 1e-6 &&
    Math.abs(holdOmega) < 0.05 &&
    slipOmega > 5.0 &&
    slipOmega < 15.0;

  return {
    id: 'PROBE_BRAKE',
    name: '受動ブレーキ API Probe (ForceBased / ゼロ交差防止 / 保持・滑り)',
    category: 'probe',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `減速終端 ${round6(finalOmegaSpindown)} rad/s (逆転なし)、保持 ${round6(holdOmega)} rad/s、超過滑り ${round6(slipOmega)} rad/s`
      : '受動ブレーキ API Probe が散逸・保持・滑り基準を満たさず',
    metrics: {
      motorModel: 'ForceBased',
      maxBrakeTorqueNm: maxBrakeTorque,
      spindownMinOmegaRadS: round6(minOmegaSpindown),
      spindownFinalOmegaRadS: round6(finalOmegaSpindown),
      maxEnergyIncreaseJ: Number(maxEnergyIncreaseJ.toExponential(4)),
      holdOmegaAt1_5NmRadS: round6(holdOmega),
      slipOmegaAt3_0NmRadS: round6(slipOmega),
      allFinite: tracker.allFinite,
    },
  };
}

function runCheckpointProbe(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();
  const fixture = buildSmallRoverOverStep(RAPIER);
  const pipeline = new RAPIER.SerializationPipeline();
  const eqA = new RAPIER.EventQueue(true);
  const eqB = new RAPIER.EventQueue(true);
  let restoredWorld: RapierModule.World | null = null;
  try {
    const driveStep = (
      w: RapierModule.World,
      eq: RapierModule.EventQueue,
      wheelHandles: readonly number[],
      chassisHandle: number,
      torqueX: number,
    ): void => {
      const chassis = w.getRigidBody(chassisHandle);
      if (chassis) chassis.resetTorques(true);
      for (const wh of wheelHandles) {
        const wheel = w.getRigidBody(wh);
        if (wheel) {
          wheel.resetTorques(true);
          wheel.addTorque({ x: torqueX, y: 0, z: 0 }, true);
        }
        if (chassis) {
          chassis.addTorque({ x: -torqueX, y: 0, z: 0 }, true);
        }
      }
      w.step(eq);
    };

    const colliderMap = new Map<number, string>();
    fixture.colliderHandles.forEach((h, idx) => colliderMap.set(h, `c_${idx}`));

    // Phase 1: run 120 substeps and take checkpoint
    for (let i = 0; i < 120; i += 1) {
      driveStep(fixture.world, eqA, fixture.wheelHandles, fixture.chassisHandle, -12.0);
    }
    const snap = fixture.world.takeSnapshot();
    const expectedParams = readIntegrationParameters(fixture.world);
    eqA.clear();

    // Phase 2: continue stepping the ORIGINAL world uninterrupted (never restored) as continuous baseline
    const eventsA: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      driveStep(fixture.world, eqA, fixture.wheelHandles, fixture.chassisHandle, -12.0);
      const drainedA = drainEventQueueCanonical(eqA, colliderMap);
      eventsA.push(JSON.stringify(drainedA));
    }
    const stateA = hashBodyStates(fixture.world, fixture.bodyHandles);
    const finalSnapA = fixture.world.takeSnapshot();

    // Phase 3: pollute original world with rejected-trial perturbation, then rewind from checkpoint
    for (let i = 0; i < 10; i += 1) {
      driveStep(fixture.world, eqA, fixture.wheelHandles, fixture.chassisHandle, 45.0);
    }
    eqA.clear();

    restoredWorld = restoreWorldWithPipeline(pipeline, snap);
    const paramsMatch =
      JSON.stringify(readIntegrationParameters(restoredWorld)) === JSON.stringify(expectedParams);

    const handlesReacquired =
      fixture.bodyHandles.every((h) => restoredWorld!.getRigidBody(h) !== undefined) &&
      fixture.colliderHandles.every((h) => restoredWorld!.getCollider(h) !== undefined) &&
      fixture.wheelJointHandles.every((h) => restoredWorld!.getImpulseJoint(h) !== undefined);

    const eventsB: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      driveStep(restoredWorld, eqB, fixture.wheelHandles, fixture.chassisHandle, -12.0);
      const drainedB = drainEventQueueCanonical(eqB, colliderMap);
      eventsB.push(JSON.stringify(drainedB));
    }

    const eventsMatch =
      eventsA.length === eventsB.length && eventsA.every((ev, idx) => ev === eventsB[idx]);

    const stateB = hashBodyStates(restoredWorld, fixture.bodyHandles);
    const finalSnapB = restoredWorld.takeSnapshot();

    const tracker = new FiniteMetricTracker();
    for (let i = 0; i < stateA.values.length; i += 1) {
      const va = stateA.values[i]!;
      const vb = stateB.values[i]!;
      tracker.checkFinite(`checkpointState_${i}`, va, vb);
      tracker.trackMax('maxAbsDiff', Math.abs(va - vb));
    }
    const maxAbsDiff = tracker.getMax('maxAbsDiff');

    const digestsMatch = stateA.digest === stateB.digest;
    const snapshotsByteIdentical = bytesEqual(finalSnapA, finalSnapB);
    const passed =
      tracker.allFinite &&
      paramsMatch &&
      handlesReacquired &&
      eventsMatch &&
      digestsMatch &&
      snapshotsByteIdentical &&
      maxAbsDiff === 0;

    return {
      id: 'PROBE_CHECKPOINT',
      name: 'Checkpoint 保存・復元 決定性 Probe (連続実行基準 vs 汚染ロールバック完全一致)',
      category: 'probe',
      required: true,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: round6(performance.now() - t0),
      summary: passed
        ? `非復元連続実行と汚染ロールバック後120 substep の状態digest・EventQueue・IntegrationParams・snapshotバイト列が完全一致 (${snap.byteLength} bytes)`
        : 'Checkpoint 復元後に連続実行基準との状態・EventQueue・ハンドルまたはパラメータ不一致を検知',
      metrics: {
        checkpointBytes: snap.byteLength,
        paramsMatch,
        handlesReacquired,
        eventsMatch,
        digestsMatch,
        snapshotsByteIdentical,
        maxStateDiff: maxAbsDiff,
        stateVectorLength: stateA.values.length,
        eventStepsCompared: eventsA.length,
        digestPrefix: stateA.digest.slice(0, 16),
        allFinite: tracker.allFinite,
      },
    };
  } finally {
    restoredWorld?.free();
    eqA.free();
    eqB.free();
    pipeline.free();
    fixture.world.free();
  }
}

function runImplicitDriveProbe(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();
  const motor = CATALOG_MOTORS.M400;
  const wheel = CATALOG_WHEELS.W090;
  const ratio = 20 as const;
  const eta = GEAR_EFFICIENCY[ratio];
  const inertiaX = 0.5 * wheel.mass * wheel.radius * wheel.radius;

  let liveWorld = createConfiguredWorld(RAPIER, SUBSTEP_DT, 0);
  const base = liveWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const rotor = liveWorld.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setLinearDamping(0)
      .setAngularDamping(0)
      .setCanSleep(false)
      .setAdditionalMassProperties(
        wheel.mass,
        { x: 0, y: 0, z: 0 },
        { x: inertiaX, y: inertiaX, z: inertiaX },
        { x: 0, y: 0, z: 0, w: 1 },
      ),
  );
  liveWorld.createCollider(RAPIER.ColliderDesc.ball(wheel.radius).setDensity(0), rotor);
  const jd = RAPIER.JointData.revolute(
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
  );
  liveWorld.createImpulseJoint(jd, base, rotor, true);

  const baseHandle = base.handle;
  const rotorHandle = rotor.handle;

  try {
    const tracker = new FiniteMetricTracker();
    let allAccepted = true;
    let totalEnergyBusJ = 0;
    let z0 = 0;

    for (let step = 0; step < 60; step += 1) {
      const motorCfg: CoupledMotorConfig = {
        id: 'm_probe',
        motor,
        ratio,
        eta,
        u: 0.75,
        initialMotorSpeedRadS: z0,
      };

      const res = solveCoupledImplicitStep(
        liveWorld,
        (trialWorld, jointTorques) => {
          const rbA = trialWorld.getRigidBody(baseHandle)!;
          const rbB = trialWorld.getRigidBody(rotorHandle)!;
          const rAStart = rbA.rotation();
          const rBStart = rbB.rotation();
          rbB.resetTorques(true);
          rbB.addTorque({ x: jointTorques[0]!, y: 0, z: 0 }, true);
          trialWorld.step();
          const rAEnd = rbA.rotation();
          const rBEnd = rbB.rotation();

          const dTheta = computeRelativeHingeDeltaTheta(
            rAStart,
            rBStart,
            rAEnd,
            rBEnd,
            { x: 1, y: 0, z: 0 },
          );
          return { deltaThetas: [dTheta] };
        },
        {
          dt: SUBSTEP_DT,
          pCap: 1998.0,
          motors: [motorCfg],
        },
      );

      if (!res.accepted || !res.world) {
        allAccepted = false;
        break;
      }
      liveWorld.free();
      liveWorld = res.world;

      tracker.trackMax('maxResidual', res.maxResidual);
      tracker.checkFinite('busEnergyStep', res.totalBusEnergyJ);
      totalEnergyBusJ += res.totalBusEnergyJ;
      const mRes = res.motorSummaries[0]!;
      const vMag = Math.abs(mRes.terminalVoltageV);
      if (!mRes.isOpenCircuit) {
        tracker.trackMax('maxVoltage', vMag);
      }
      tracker.checkFinite('wGear', mRes.Wgear);
      tracker.trackMax('maxGearNegError', mRes.Wgear < 0 ? -mRes.Wgear : 0);
      z0 = res.z[0]!;
      tracker.checkFinite('z0', z0);
    }

    const finalOmega = liveWorld.getRigidBody(rotorHandle)!.angvel().x;
    const keFinal = 0.5 * inertiaX * finalOmega * finalOmega;
    tracker.checkFinite('implicitFinal', finalOmega, keFinal, totalEnergyBusJ);
    const maxResidual = tracker.getMax('maxResidual');
    const maxVoltage = tracker.getMax('maxVoltage');
    const maxGearNegError = tracker.getMax('maxGearNegError');

    const passed =
      tracker.allFinite &&
      allAccepted &&
      maxResidual <= 0.001 &&
      maxVoltage <= 24.0001 &&
      maxGearNegError <= 1e-8 &&
      finalOmega > 5.0 &&
      totalEnergyBusJ > keFinal;

    return {
      id: 'PROBE_IMPLICIT_DRIVE',
      name: '6.2節 陰的結合駆動・電気/ギア会計 Probe (M400 ratio=20)',
      category: 'probe',
      required: true,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: round6(performance.now() - t0),
      summary: passed
        ? `60 substep 全受理: 最大残差 ${maxResidual.toExponential(2)} rad/s、最大電圧 ${round6(maxVoltage)} V、終端速度 ${round6(finalOmega)} rad/s`
        : '6.2節 陰的駆動プローブが収束または電圧/エネルギー制約に違反',
      metrics: {
        allAccepted,
        substepsRun: 60,
        maxResidualRadS: Number(maxResidual.toExponential(4)),
        maxTerminalVoltageV: round6(maxVoltage),
        maxGearNegErrorJ: Number(maxGearNegError.toExponential(4)),
        finalOmegaRadS: round6(finalOmega),
        totalBusEnergyJ: round6(totalEnergyBusJ),
        kineticEnergyJ: round6(keFinal),
        allFinite: tracker.allFinite,
      },
    };
  } finally {
    disposeSharedSerializationPipeline();
    liveWorld.free();
  }
}

function runCcdStepProbe(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();
  const tracker = new FiniteMetricTracker();

  // 1) 0.08m transverse step contact with W210 wheel
  let stepContactOk = false;
  let stepMaxZ = 0;
  {
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, GRAVITY_Y);
    try {
      const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(4.0, 0.25, 6.0)
          .setTranslation(0, -0.25, -3.0)
          .setFriction(Math.sqrt(0.85))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        ground,
      );
      world.createCollider(
        RAPIER.ColliderDesc.cuboid(2.0, 0.04, 0.3)
          .setTranslation(0, 0.04, -1.5)
          .setFriction(Math.sqrt(0.75))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        ground,
      );

      const R = 0.21;
      const wheel = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, R, -0.4)
          .enabledRotations(true, false, false)
          .setCanSleep(false),
      );
      world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.055, R)
          .setRotation({ x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 })
          .setMass(1.8)
          .setFriction(Math.sqrt(0.95))
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setRestitution(0.05)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average),
        wheel,
      );

      for (let i = 0; i < 360; i += 1) {
        wheel.resetTorques(true);
        wheel.addTorque({ x: -6.0, y: 0, z: 0 }, true);
        world.step();
        const wp = wheel.translation();
        const wr = wheel.rotation();
        const wlv = wheel.linvel();
        const wav = wheel.angvel();
        tracker.checkFinite(
          'ccdStepWheel',
          wp.x,
          wp.y,
          wp.z,
          wr.x,
          wr.y,
          wr.z,
          wr.w,
          wlv.x,
          wlv.y,
          wlv.z,
          wav.x,
          wav.y,
          wav.z,
        );
      }
      const p = wheel.translation();
      stepMaxZ = p.z;
      stepContactOk = Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) && p.z < -1.8 && p.y >= R - 0.01;
    } finally {
      world.free();
    }
  }

  // 2) CCD anti-tunneling check with negative control:
  //    200 m/s ball (radius 15 mm) vs 10 mm thick wall at z = -1.0 (travels 0.833 m/substep).
  //    Negative control (maxCcdSubsteps = 0, ccdEnabled = false) MUST tunnel past z = -1.05;
  //    Positive CCD (maxCcdSubsteps = 2, ccdEnabled = true) MUST prevent tunneling (z > -1.0).
  const runThinWallImpact = (enableCcd: boolean): number => {
    const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, 0);
    world.maxCcdSubsteps = enableCcd ? MAX_CCD_SUBSTEPS : 0;
    try {
      const wall = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, -1.0));
      world.createCollider(RAPIER.ColliderDesc.cuboid(2.0, 2.0, 0.005).setRestitution(0.5), wall);

      const ball = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, 0, -0.5)
          .setLinvel(0, 0, -200.0)
          .setCcdEnabled(enableCcd)
          .setCanSleep(false),
      );
      world.createCollider(RAPIER.ColliderDesc.ball(0.015).setMass(1.0).setRestitution(0.5), ball);

      for (let i = 0; i < 6; i += 1) {
        world.step();
        const bp = ball.translation();
        const br = ball.rotation();
        const blv = ball.linvel();
        const bav = ball.angvel();
        tracker.checkFinite(
          enableCcd ? 'ccdBallOn' : 'ccdBallOff',
          bp.x,
          bp.y,
          bp.z,
          br.x,
          br.y,
          br.z,
          br.w,
          blv.x,
          blv.y,
          blv.z,
          bav.x,
          bav.y,
          bav.z,
        );
      }
      return ball.translation().z;
    } finally {
      world.free();
    }
  };

  const ccdDisabledFinalZ = runThinWallImpact(false);
  const ccdDisabledTunneled = Number.isFinite(ccdDisabledFinalZ) && ccdDisabledFinalZ < -1.05;

  const ballFinalZ = runThinWallImpact(true);
  const ccdPreventedTunneling = Number.isFinite(ballFinalZ) && ballFinalZ > -1.0;

  tracker.checkFinite('ccdStep', stepMaxZ, ccdDisabledFinalZ, ballFinalZ);
  const passed = tracker.allFinite && stepContactOk && ccdDisabledTunneled && ccdPreventedTunneling;

  return {
    id: 'PROBE_CCD_STEP',
    name: '2.1節 車輪0.08m段差乗り上げ & CCDトンネリング防止 Probe (負の対照含む)',
    category: 'probe',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `0.08m段差通過 (z=${round6(stepMaxZ)} m)、200 m/s 10mm壁で CCD無効は貫通 (z=${round6(ccdDisabledFinalZ)} m) / CCD有効は阻止 (z=${round6(ballFinalZ)} m)`
      : '車輪段差乗り上げ、CCD負の対照貫通、または CCD トンネリング防止に失敗',
    metrics: {
      stepClimbPassed: stepContactOk,
      wheelFinalZM: round6(stepMaxZ),
      ccdDisabledTunneled,
      ccdDisabledFinalZM: round6(ccdDisabledFinalZ),
      ccdPreventedTunneling,
      ccdBallFinalZM: round6(ballFinalZ),
      allFinite: tracker.allFinite,
    },
  };
}

function extractBodyDigestRecords(
  world: RapierModule.World,
  bodyHandles: readonly number[],
): BodyDigestRecord[] {
  const records: BodyDigestRecord[] = [];
  for (const handle of bodyHandles) {
    const body = world.getRigidBody(handle);
    if (!body) {
      throw new Error(`Missing rigid body handle ${handle} during stateDigest extraction`);
    }
    const t = body.translation();
    const r = body.rotation();
    const lv = body.linvel();
    const av = body.angvel();
    assertFiniteStep(`cf01_body_${handle}`, [
      t.x,
      t.y,
      t.z,
      r.x,
      r.y,
      r.z,
      r.w,
      lv.x,
      lv.y,
      lv.z,
      av.x,
      av.y,
      av.z,
    ]);
    records.push({
      position: [t.x, t.y, t.z],
      rotation: [r.x, r.y, r.z, r.w],
      linvel: [lv.x, lv.y, lv.z],
      angvel: [av.x, av.y, av.z],
      isSleeping: body.isSleeping(),
    });
  }
  return records;
}

function runCF01(RAPIER: RapierApi, runs: number): GateResult {
  const t0 = performance.now();
  const traceDigests: string[] = [];
  const finalStateDigests: string[] = [];
  const finalSnapDigests: string[] = [];
  const externalTicks = 120;
  const identity = createP0FixtureIdentityHashes('cf01-browser-rover');

  for (let r = 0; r < runs; r += 1) {
    const fixture = buildSmallRoverOverStep(RAPIER);
    try {
      const perTickHashes: string[] = [];
      let lastDigest = '';
      for (let tick = 0; tick < externalTicks; tick += 1) {
        for (let sub = 0; sub < INTERNAL_SUBSTEPS; sub += 1) {
          const chassis = fixture.world.getRigidBody(fixture.chassisHandle);
          if (chassis) chassis.resetTorques(true);
          for (const wh of fixture.wheelHandles) {
            const wheel = fixture.world.getRigidBody(wh);
            if (wheel) {
              wheel.resetTorques(true);
              wheel.addTorque({ x: -12.0, y: 0, z: 0 }, true);
            }
            if (chassis) {
              chassis.addTorque({ x: 12.0, y: 0, z: 0 }, true);
            }
          }
          fixture.world.step();
        }
        const bodies = extractBodyDigestRecords(fixture.world, fixture.bodyHandles);
        const stateDigest = computeStateDigestV1({
          identity,
          phase: STATE_PHASE_COMPETITION,
          tick: tick + 1,
          bodies,
        });
        lastDigest = stateDigest.digestHex;
        perTickHashes.push(lastDigest);
      }

      const traceDigest = sha256Hex(perTickHashes.join('\n'));
      const snapDigest = sha256Hex(fixture.world.takeSnapshot());
      traceDigests.push(traceDigest);
      finalStateDigests.push(lastDigest);
      finalSnapDigests.push(snapDigest);
    } finally {
      fixture.world.free();
    }
  }

  const uniqueTraces = new Set(traceDigests);
  const uniqueStates = new Set(finalStateDigests);
  const uniqueSnaps = new Set(finalSnapDigests);
  const passed =
    traceDigests.length === runs &&
    uniqueTraces.size === 1 &&
    uniqueStates.size === 1 &&
    uniqueSnaps.size === 1;

  return {
    id: 'CF01',
    name: `同一Web Worker ${runs}回実行ビット完全一致 (stateDigest v1 + 最終snapshot)`,
    category: 'conformance',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `${runs}/${runs} 回 毎tick stateDigest v1 (${externalTicks} ticks)および最終snapshot SHA-256が完全一致`
      : `CF01 不一致: 軌跡=${uniqueTraces.size}種 / stateDigest=${uniqueStates.size}種 / snapshot=${uniqueSnaps.size}種`,
    metrics: {
      runs,
      externalTicksPerRun: externalTicks,
      uniqueTraceCount: uniqueTraces.size,
      uniqueStateDigestCount: uniqueStates.size,
      uniqueSnapshotCount: uniqueSnaps.size,
      stateDigestSha256: finalStateDigests[0] ?? '',
      traceDigestSha256: traceDigests[0] ?? '',
      finalSnapshotSha256: finalSnapDigests[0] ?? '',
      allFinite: true,
    },
  };
}

/**
 * Verifies Rapier's high angular velocity behavior (up to 200 rad/s, relevant for fast
 * M400/wheel rotors) in zero-gravity free space without unexpected silent clamping or NaN.
 */
function runAngvelClampProbe(RAPIER: RapierApi): GateResult {
  const t0 = performance.now();
  const unclampedRatesRadS = [50, 100, 150];
  const clampProbeRateRadS = 200;
  const world = createConfiguredWorld(RAPIER, SUBSTEP_DT, 0);
  const tracker = new FiniteMetricTracker();
  let omega200After = 0;
  const measured: Record<string, number> = {};

  try {
    for (const targetOmega of [...unclampedRatesRadS, clampProbeRateRadS]) {
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, 0, 0)
          .setAngularDamping(0)
          .setCanSleep(false),
      );
      world.createCollider(RAPIER.ColliderDesc.ball(0.05).setMass(0.2), body);
      body.setAngvel({ x: targetOmega, y: 0, z: 0 }, true);
      world.step();

      const av = body.angvel();
      tracker.checkFinite(`angvel_${targetOmega}`, av.x, av.y, av.z);
      const omegaAfter = Math.hypot(av.x, av.y, av.z);
      tracker.checkFinite(`omegaAfter_${targetOmega}`, omegaAfter);
      measured[`omega_${targetOmega}_after`] = round6(omegaAfter);
      if (targetOmega <= 150) {
        const relErr = Math.abs(omegaAfter - targetOmega) / targetOmega;
        tracker.trackMax('maxUnclampedRelErr', relErr);
      } else {
        omega200After = omegaAfter;
      }
      world.removeRigidBody(body);
    }
  } finally {
    world.free();
  }

  const allFinite = tracker.allFinite;
  const maxUnclampedRelErr = tracker.getMax('maxUnclampedRelErr');
  // Rapier 0.21.0 preserves angvel accurately up to 150 rad/s at 240Hz and applies an internal
  // per-substep clamp (~188.5 rad/s = (pi/4)/dt) at 200 rad/s. Verify both behaviors deterministically.
  const rapierInternalClampDetectedAt200 = omega200After < 195 && omega200After > 180;
  const passed = allFinite && maxUnclampedRelErr <= 1e-4 && rapierInternalClampDetectedAt200;
  return {
    id: 'PROBE_ANGVEL_CLAMP',
    name: '高角速度保持・Rapier内部クランプ境界検査 (50–200 rad/s)',
    category: 'probe',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: passed
      ? `50–150 rad/s 非クランプ保持 (最大相対誤差 ${maxUnclampedRelErr.toExponential(2)}), 200 rad/s 実測 ${omega200After.toFixed(2)} rad/s`
      : `角速度異常を検知 (maxUnclampedRelErr=${maxUnclampedRelErr.toExponential(2)}, omega200=${omega200After.toFixed(2)})`,
    metrics: {
      allFinite,
      maxUnclampedRelErr: round6(maxUnclampedRelErr),
      rapierInternalClampDetectedAt200,
      ...measured,
    },
  };
}

/**
 * Live Section 10.4 transferable 4-buffer pool verification inside the real Web Worker
 * using a real MessageChannel to confirm genuine ArrayBuffer detachment (byteLength === 0).
 */
async function runWorkerPoolProbe(workerEpoch: number, runId: string): Promise<GateResult> {
  const t0 = performance.now();
  const checks: Record<string, boolean> = {};
  const details: Record<string, number | string | boolean | null> = {};
  let channelRef: MessageChannel | null = null;
  let poolRef: TransferableBufferPool | null = null;

  try {
    // 1. Odd bodyCount 8-byte alignment check
    const oddBodyCount = 3;
    const jointCount = 5;
    const rawPoseBytes = oddBodyCount * 28; // 84
    const alignedOffset = align8(rawPoseBytes); // 88
    const expectedTotal = computeSnapshotByteLength(oddBodyCount, jointCount); // 128
    checks.oddBodyAlignment =
      rawPoseBytes === 84 && alignedOffset === 88 && expectedTotal === 128 && alignedOffset % 8 === 0;
    details.alignedAnglesOffset = alignedOffset;
    details.snapshotByteLength = expectedTotal;

    // 2. Real MessageChannel transfer & detach lifecycle
    const channel = new MessageChannel();
    const pool = new TransferableBufferPool(workerEpoch);
    channelRef = channel;
    poolRef = pool;
    const gen1 = pool.configure(oddBodyCount, jointCount, runId);

    const recycleOutcomes: Array<{ accepted: boolean; reason?: string }> = [];
    channel.port1.onmessage = (ev: MessageEvent<RecycleBufferMessage>) => {
      if (ev.data?.type === 'recycleBuffer') {
        recycleOutcomes.push(pool.recycleFromMain(ev.data));
      }
    };

    const waitPort2 = (): Promise<SnapshotMessage> =>
      new Promise((resolve) => {
        channel.port2.onmessage = (ev: MessageEvent<SnapshotMessage>) => {
          resolve(ev.data);
        };
      });

    // Exception-safety test: throwing transferFn must NOT strand slot in MAIN_OWNED
    const probeSlot = pool.acquireForFill();
    if (!probeSlot) throw new Error('Expected FREE slot for exception-safety check');
    const expectedSlotBytes = probeSlot.buffer.byteLength;
    let threwAsExpected = false;
    try {
      pool.commitTransfer(probeSlot.bufferId, () => {
        throw new Error('simulated postMessage failure');
      });
    } catch {
      threwAsExpected = true;
    }
    const statsAfterThrow = pool.getStats();
    // Also exercise post-detach throw reallocation (R1-08 / R2-02)
    let postDetachThrew = false;
    try {
      pool.commitTransfer(probeSlot.bufferId, (detachedBuf) => {
        const scratch = new MessageChannel();
        scratch.port1.postMessage(detachedBuf, [detachedBuf]);
        scratch.port1.close();
        scratch.port2.close();
        throw new Error('simulated post-detach failure');
      });
    } catch {
      postDetachThrew = true;
    }
    const statsAfterPostDetach = pool.getStats();
    pool.releaseUnstartedFill(probeSlot.bufferId);
    const reacquired = pool.acquireForFill();
    const reallocatedOk = reacquired !== null && reacquired.buffer.byteLength === expectedSlotBytes;
    if (reacquired) pool.releaseUnstartedFill(reacquired.bufferId);
    checks.exceptionSafeCommit =
      threwAsExpected &&
      postDetachThrew &&
      reallocatedOk &&
      statsAfterThrow.workerFillCount === 1 &&
      statsAfterThrow.mainOwnedCount === 0 &&
      statsAfterPostDetach.workerFillCount === 1 &&
      statsAfterPostDetach.mainOwnedCount === 0;

    // Transfer all 4 slots through MessageChannel & verify real detach (byteLength === 0)
    const receivedAtMain: SnapshotMessage[] = [];
    for (let tick = 1; tick <= 4; tick += 1) {
      const slot = pool.acquireForFill();
      if (!slot) throw new Error(`Expected FREE slot at tick ${tick}`);
      const views = createSnapshotViews(slot.buffer, slot.bodyCount, slot.continuousJointCount);
      views.poses[0] = tick;
      views.continuousJointAngles[0] = tick * Math.PI;

      const nextMsg = waitPort2();
      pool.commitTransfer(slot.bufferId, (buf) => {
        const snap: SnapshotMessage = {
          type: 'snapshot',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch,
          runId,
          poolGeneration: slot.poolGeneration,
          bufferId: slot.bufferId,
          tick,
          bodyCount: oddBodyCount,
          continuousJointCount: jointCount,
          buffer: buf,
        };
        channel.port1.postMessage(snap, [buf]);
      });
      const got = await nextMsg;
      const rxViews = createSnapshotViews(got.buffer, got.bodyCount, got.continuousJointCount);
      if (!rxViews.padding.every((b) => b === 0)) {
        throw new Error('Padding bytes were not zero-filled');
      }
      receivedAtMain.push(got);
    }

    const exhaustedStats = pool.getStats();
    checks.detachVerifiedOnAll4 =
      exhaustedStats.mainOwnedCount === 4 &&
      exhaustedStats.freeCount === 0 &&
      exhaustedStats.totalTransferred === 4;

    // 5th acquire while all 4 are MAIN_OWNED must skip without stalling
    const skipped = pool.acquireForFill();
    checks.exhaustionSkipsGracefully = skipped === null && pool.getStats().skippedSnapshots === 1;

    // Recycle all 4 buffers back over MessageChannel
    for (const snap of receivedAtMain) {
      const buf = snap.buffer;
      const recycleMsg: RecycleBufferMessage = {
        type: 'recycleBuffer',
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: snap.workerEpoch,
        runId: snap.runId,
        poolGeneration: snap.poolGeneration,
        bufferId: snap.bufferId,
        byteLength: buf.byteLength,
        buffer: buf,
      };
      channel.port2.postMessage(recycleMsg, [buf]);
    }
    await new Promise<void>((r) => setTimeout(r, 20));
    const afterRecycle = pool.getStats();
    checks.all4RecycledFree =
      afterRecycle.freeCount === 4 &&
      afterRecycle.mainOwnedCount === 0 &&
      afterRecycle.totalRecycled === 4;

    // 3. Stale epoch, runId mismatch, stale generation, and byteLength mismatch rejection
    const staleEpoch = pool.recycleFromMain({
      workerEpoch: workerEpoch + 99,
      runId,
      poolGeneration: gen1,
      bufferId: 0,
      byteLength: expectedTotal,
      buffer: new ArrayBuffer(expectedTotal),
    });
    checks.rejectsStaleEpoch = !staleEpoch.accepted && staleEpoch.reason === 'EPOCH_MISMATCH';

    const wrongRun = pool.recycleFromMain({
      workerEpoch,
      runId: `${runId}-stale`,
      poolGeneration: gen1,
      bufferId: 0,
      byteLength: expectedTotal,
      buffer: new ArrayBuffer(expectedTotal),
    });
    checks.rejectsRunIdMismatch = !wrongRun.accepted && wrongRun.reason === 'RUN_ID_MISMATCH';

    const gen2 = pool.configure(4, 2, runId);
    const staleGen = pool.recycleFromMain({
      workerEpoch,
      runId,
      poolGeneration: gen1,
      bufferId: 0,
      byteLength: expectedTotal,
      buffer: new ArrayBuffer(expectedTotal),
    });
    checks.rejectsStaleGeneration =
      gen2 === gen1 + 1 && !staleGen.accepted && staleGen.reason === 'GENERATION_MISMATCH';

    const slotBadLen = pool.acquireForFill();
    if (!slotBadLen) throw new Error('Expected FREE slot in gen2');
    const pBad = waitPort2();
    pool.commitTransfer(slotBadLen.bufferId, (buf) => {
      channel.port1.postMessage(
        {
          type: 'snapshot',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch,
          runId,
          poolGeneration: slotBadLen.poolGeneration,
          bufferId: slotBadLen.bufferId,
          tick: 10,
          bodyCount: 4,
          continuousJointCount: 2,
          buffer: buf,
        } satisfies SnapshotMessage,
        [buf],
      );
    });
    await pBad;

    const badLen = pool.recycleFromMain({
      workerEpoch,
      runId,
      poolGeneration: gen2,
      bufferId: slotBadLen.bufferId,
      byteLength: 16,
      buffer: new ArrayBuffer(16),
    });
    checks.rejectsByteLengthMismatch = !badLen.accepted && badLen.reason === 'BYTE_LENGTH_MISMATCH';

    // 4. PR #8 #8: null-runId pool must reject non-null message.runId
    const genNullRun = pool.configure(3, 2, null);
    const nullRunReject = pool.recycleFromMain({
      workerEpoch,
      runId: `${runId}-stale-non-null`,
      poolGeneration: genNullRun,
      bufferId: 0,
      byteLength: computeSnapshotByteLength(3, 2),
      buffer: new ArrayBuffer(computeSnapshotByteLength(3, 2)),
    });
    checks.rejectsNonNullRunIdWhenPoolNull =
      !nullRunReject.accepted && nullRunReject.reason === 'RUN_ID_MISMATCH';

    // 5. PR #8 #9: configure(0, 0) zero-byte buffer must reject no-op transferFn,
    // keep pre-detach throws in WORKER_FILL, and accept genuine MessageChannel detach
    pool.configure(0, 0, runId);
    const zeroSlot = pool.acquireForFill();
    if (!zeroSlot) throw new Error('Expected FREE slot in configure(0, 0)');
    let zeroNoOpThrew = false;
    try {
      pool.commitTransfer(zeroSlot.bufferId, () => {
        // intentional no-op: buffer remains attached
      });
    } catch {
      zeroNoOpThrew = true;
    }
    const zeroStatsAfterNoOp = pool.getStats();
    let zeroPreThrowThrew = false;
    try {
      pool.commitTransfer(zeroSlot.bufferId, () => {
        throw new Error('simulated pre-detach throw on 0-byte buffer');
      });
    } catch {
      zeroPreThrowThrew = true;
    }
    const zeroStatsAfterPreThrow = pool.getStats();
    const pZero = waitPort2();
    pool.commitTransfer(zeroSlot.bufferId, (buf) => {
      channel.port1.postMessage(
        {
          type: 'snapshot',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch,
          runId,
          poolGeneration: zeroSlot.poolGeneration,
          bufferId: zeroSlot.bufferId,
          tick: 11,
          bodyCount: 0,
          continuousJointCount: 0,
          buffer: buf,
        } satisfies SnapshotMessage,
        [buf],
      );
    });
    await pZero;
    const zeroStatsAfterRealTransfer = pool.getStats();
    checks.zeroByteConfigureSafe =
      zeroNoOpThrew &&
      zeroStatsAfterNoOp.mainOwnedCount === 0 &&
      zeroStatsAfterNoOp.workerFillCount === 1 &&
      zeroPreThrowThrew &&
      zeroStatsAfterPreThrow.mainOwnedCount === 0 &&
      zeroStatsAfterPreThrow.workerFillCount === 1 &&
      zeroStatsAfterRealTransfer.mainOwnedCount === 1;

    const allPass = Object.values(checks).every(Boolean);
    for (const [k, v] of Object.entries(checks)) {
      details[k] = v;
    }
    details.recycleMessagesProcessed = recycleOutcomes.length;
    details.poolBufferCount = 4;
    details.transferredCount = exhaustedStats.totalTransferred;
    details.recycledCount = afterRecycle.totalRecycled;
    details.skippedSnapshots = pool.getStats().skippedSnapshots;
    details.allFinite = true;

    return {
      id: 'PROBE_WORKER_POOL',
      name: '10.4節 Transferable 4バッファプール・所有権/detach 検証',
      category: 'probe',
      required: true,
      status: allPass ? 'PASS' : 'FAIL',
      durationMs: round6(performance.now() - t0),
      summary: allPass
        ? 'MessageChannel 実転送で detach(byteLength=0)・align8 zero-padding・例外安全・stale epoch/runId/gen/length 拒否を検証'
        : 'Transferable 4バッファプールの不変条件に違反',
      metrics: details,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'PROBE_WORKER_POOL',
      name: '10.4節 Transferable 4バッファプール・所有権/detach 検証',
      category: 'probe',
      required: true,
      status: 'FAIL',
      durationMs: round6(performance.now() - t0),
      summary: `PROBE_WORKER_POOL 例外: ${message}`,
      metrics: { ...details, error: message },
    };
  } finally {
    channelRef?.port1.close();
    channelRef?.port2.close();
    poolRef?.dispose();
  }
}

function measurePerformance(
  RAPIER: RapierApi,
  smallTicks: number,
  maxTicks: number,
  getWasmMemoryBytes?: () => number | null,
): { gate: GateResult; perf: BenchPerformanceSummary } {
  const t0 = performance.now();

  const smallStepSamples: number[] = [];
  const snapSmallSamples: number[] = [];
  const restoreSmallSamples: number[] = [];
  let snapshotBytesSmall = 0;

  const maxStepSamples: number[] = [];
  const snapMaxSamples: number[] = [];
  const restoreMaxSamples: number[] = [];
  let snapshotBytesMax = 0;

  const pipeline = new RAPIER.SerializationPipeline();
  try {
    // 1) Representative Rover fixture with drive enabled
    {
      const fixture = buildRepresentativeRoverFixture({ enableDrive: true });
      const runner = createOptimizedRunner(fixture);
      try {
        for (let w = 0; w < 10; w += 1) {
          runner.stepOuterTick(w, true);
        }
        for (let t = 0; t < smallTicks; t += 1) {
          const s0 = performance.now();
          runner.stepOuterTick(10 + t, true);
          smallStepSamples.push(performance.now() - s0);
        }
        for (let i = 0; i < 20; i += 1) {
          const s0 = performance.now();
          const snap = fixture.world.takeSnapshot();
          snapSmallSamples.push(performance.now() - s0);
          snapshotBytesSmall = snap.byteLength;

          const r0 = performance.now();
          const restored = restoreWorldWithPipeline(pipeline, snap);
          restoreSmallSamples.push(performance.now() - r0);
          restored.free();
        }
      } finally {
        runner.free();
        fixture.free();
      }
    }

    // 2) Max boundary fixture (48 dynamic bodies, 160 colliders, 47 joints, TriMesh, drive enabled)
    {
      const fixture = buildMaxScaleFixture({ enableDrive: true });
      const runner = createOptimizedRunner(fixture);
      try {
        for (let w = 0; w < 5; w += 1) {
          runner.stepOuterTick(w, true);
        }
        for (let t = 0; t < maxTicks; t += 1) {
          const s0 = performance.now();
          runner.stepOuterTick(5 + t, true);
          maxStepSamples.push(performance.now() - s0);
        }
        for (let i = 0; i < 15; i += 1) {
          const s0 = performance.now();
          const snap = fixture.world.takeSnapshot();
          snapMaxSamples.push(performance.now() - s0);
          snapshotBytesMax = snap.byteLength;

          const r0 = performance.now();
          const restored = restoreWorldWithPipeline(pipeline, snap);
          restoreMaxSamples.push(performance.now() - r0);
          restored.free();
        }
      } finally {
        runner.free();
        fixture.free();
      }
    }
  } finally {
    pipeline.free();
  }

  const perfWithMemory = performance as Performance & {
    memory?: { usedJSHeapSize?: number };
  };
  const jsHeapUsedBytes =
    typeof perfWithMemory.memory?.usedJSHeapSize === 'number'
      ? perfWithMemory.memory.usedJSHeapSize
      : null;

  const wasmMemoryBytes = getWasmMemoryBytes?.() ?? null;

  const perf: BenchPerformanceSummary = {
    smallFixtureStepMs: toPercentileStats(smallStepSamples),
    maxFixtureStepMs: toPercentileStats(maxStepSamples),
    snapshotSmallMs: toPercentileStats(snapSmallSamples),
    restoreSmallMs: toPercentileStats(restoreSmallSamples),
    snapshotMaxMs: toPercentileStats(snapMaxSamples),
    restoreMaxMs: toPercentileStats(restoreMaxSamples),
    snapshotBytesSmall,
    snapshotBytesMax,
    wasmMemoryBytes,
    jsHeapUsedBytes,
  };

  const perfTracker = new FiniteMetricTracker();
  perfTracker.checkFinite('smallStepSamples', ...smallStepSamples);
  perfTracker.checkFinite('maxStepSamples', ...maxStepSamples);
  perfTracker.checkFinite('snapSmallSamples', ...snapSmallSamples);
  perfTracker.checkFinite('restoreSmallSamples', ...restoreSmallSamples);
  perfTracker.checkFinite('snapMaxSamples', ...snapMaxSamples);
  perfTracker.checkFinite('restoreMaxSamples', ...restoreMaxSamples);
  perfTracker.checkFinite(
    'perfSummary',
    perf.smallFixtureStepMs.p50Ms,
    perf.smallFixtureStepMs.p95Ms,
    perf.smallFixtureStepMs.p99Ms,
    perf.maxFixtureStepMs.p50Ms,
    perf.maxFixtureStepMs.p95Ms,
    perf.maxFixtureStepMs.p99Ms,
    snapshotBytesSmall,
    snapshotBytesMax,
  );

  // Section 10.3: Representative rover target p95 <= 4.0ms (within 8.33ms 120Hz budget); max 48-body fixture < 8.33ms
  const smallTickMeets4msTarget =
    perfTracker.allFinite &&
    perf.smallFixtureStepMs.samples > 0 &&
    perf.smallFixtureStepMs.p95Ms <= 4.0;
  const passed =
    perfTracker.allFinite &&
    smallTickMeets4msTarget &&
    perf.maxFixtureStepMs.samples > 0 &&
    perf.maxFixtureStepMs.p95Ms < 8.33;

  const gate: GateResult = {
    id: 'PERF_P0',
    name: '性能計測 (代表機体/最大48剛体・駆動あり p50/p95/p99, snapshot/restore, メモリ)',
    category: 'perf',
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: round6(performance.now() - t0),
    summary: `代表機体 p50=${perf.smallFixtureStepMs.p50Ms}ms / p95=${perf.smallFixtureStepMs.p95Ms}ms (<=4.0ms予算) / p99=${perf.smallFixtureStepMs.p99Ms}ms、最大48剛体 p95=${perf.maxFixtureStepMs.p95Ms}ms、WASM=${wasmMemoryBytes ?? 'n/a'}B`,
    metrics: {
      smallTickSamples: perf.smallFixtureStepMs.samples,
      smallTickP50Ms: perf.smallFixtureStepMs.p50Ms,
      smallTickP95Ms: perf.smallFixtureStepMs.p95Ms,
      smallTickP99Ms: perf.smallFixtureStepMs.p99Ms,
      smallTickBudgetP95Ms: 4.0,
      smallTickMeets4msTarget,
      maxTickSamples: perf.maxFixtureStepMs.samples,
      maxTickP50Ms: perf.maxFixtureStepMs.p50Ms,
      maxTickP95Ms: perf.maxFixtureStepMs.p95Ms,
      maxTickP99Ms: perf.maxFixtureStepMs.p99Ms,
      snapshotSmallP95Ms: perf.snapshotSmallMs.p95Ms,
      restoreSmallP95Ms: perf.restoreSmallMs.p95Ms,
      snapshotMaxP95Ms: perf.snapshotMaxMs.p95Ms,
      restoreMaxP95Ms: perf.restoreMaxMs.p95Ms,
      snapshotBytesSmall,
      snapshotBytesMax,
      jsHeapUsedBytes,
      wasmMemoryBytes,
      allFinite: perfTracker.allFinite,
    },
  };

  return { gate, perf };
}

// ============================================================================
// Suite Runner
// ============================================================================

interface GateSpec {
  id: string;
  name: string;
  category: GateResult['category'];
  required: boolean;
  run: () => Promise<GateResult> | GateResult;
}

function clampFiniteInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export async function runP0BrowserSuite(params: RunP0SuiteParams): Promise<P0BrowserBenchReport> {
  const suiteStart = performance.now();
  const { rapier, runId, workerEpoch, wasmInitMs, options, getWasmMemoryBytes, isAborted, onProgress } = params;

  const cf01Runs = clampFiniteInt(options?.cf01Runs, 2, 30, 10);
  const perfSmallTicks = clampFiniteInt(options?.perfSmallTicks, 30, 1000, 240);
  const perfMaxTicks = clampFiniteInt(options?.perfMaxTicks, 20, 500, 120);

  let perfSummary: BenchPerformanceSummary = {
    smallFixtureStepMs: toPercentileStats([]),
    maxFixtureStepMs: toPercentileStats([]),
    snapshotSmallMs: toPercentileStats([]),
    restoreSmallMs: toPercentileStats([]),
    snapshotMaxMs: toPercentileStats([]),
    restoreMaxMs: toPercentileStats([]),
    snapshotBytesSmall: 0,
    snapshotBytesMax: 0,
    wasmMemoryBytes: getWasmMemoryBytes?.() ?? null,
    jsHeapUsedBytes: null,
  };

  const specs: GateSpec[] = [
    { id: 'PH01', name: '自由落下・TGS-Soft 1次収束', category: 'physics', required: true, run: () => runPH01(rapier) },
    { id: 'PH02', name: '非対角複合剛体の質量・重心・慣性', category: 'physics', required: true, run: () => runPH02(rapier) },
    { id: 'PH04', name: '摩擦斜面境界 (atan(μ) ± 2°)', category: 'physics', required: true, run: () => runPH04(rapier) },
    { id: 'PH05', name: '孤立衝突・運動量保存', category: 'physics', required: true, run: () => runPH05(rapier) },
    { id: 'PH06', name: 'ヒンジ/直動拘束 (RapierPhysicsAdapter)', category: 'physics', required: true, run: () => runPH06(rapier) },
    { id: 'PH14', name: '最大境界負荷 (48剛体/160 collider)', category: 'physics', required: true, run: () => runPH14() },
    { id: 'PROBE_TRIMESH', name: 'TriMesh FIX_INTERNAL_EDGES Probe', category: 'probe', required: true, run: () => runTriMeshProbe(rapier) },
    { id: 'PROBE_BRAKE', name: '受動ブレーキ API Probe', category: 'probe', required: true, run: () => runPassiveBrakeProbe(rapier) },
    { id: 'PROBE_CHECKPOINT', name: 'Checkpoint 保存・復元 決定性 Probe', category: 'probe', required: true, run: () => runCheckpointProbe(rapier) },
    { id: 'PROBE_IMPLICIT_DRIVE', name: '6.2節 陰的結合駆動 Probe', category: 'probe', required: true, run: () => runImplicitDriveProbe(rapier) },
    { id: 'PROBE_CCD_STEP', name: '2.1節 車輪段差・CCD Probe', category: 'probe', required: true, run: () => runCcdStepProbe(rapier) },
    { id: 'PROBE_ANGVEL_CLAMP', name: '高角速度保持・非クランプ Probe', category: 'probe', required: true, run: () => runAngvelClampProbe(rapier) },
    { id: 'PROBE_WORKER_POOL', name: '10.4節 Transferable 4バッファプール Probe', category: 'probe', required: true, run: () => runWorkerPoolProbe(workerEpoch, runId) },
    { id: 'CF01', name: `同一Worker ${cf01Runs}回実行一致 (CF01 / stateDigest v1)`, category: 'conformance', required: true, run: () => runCF01(rapier, cf01Runs) },
    {
      id: 'PERF_P0',
      name: '性能計測 (代表機体/最大48剛体・駆動あり p50/p95/p99)',
      category: 'perf',
      required: true,
      run: () => {
        const res = measurePerformance(rapier, perfSmallTicks, perfMaxTicks, getWasmMemoryBytes);
        perfSummary = res.perf;
        return res.gate;
      },
    },
  ];

  const gates: GateResult[] = [];
  let aborted = false;

  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    // Yield to macrotask queue so queued abort/dispose messages are processed between gates
    await yieldMacrotask();

    if (isAborted?.()) {
      aborted = true;
      gates.push({
        id: spec.id,
        name: spec.name,
        category: spec.category,
        required: spec.required,
        status: 'NOT_RUN',
        durationMs: 0,
        summary: '中断要求により未実施',
        metrics: {},
      });
      onProgress?.({
        gateId: spec.id,
        gateName: spec.name,
        completedCount: i + 1,
        totalCount: specs.length,
        status: 'NOT_RUN',
        elapsedMs: round6(performance.now() - suiteStart),
      });
      continue;
    }

    onProgress?.({
      gateId: spec.id,
      gateName: spec.name,
      completedCount: i,
      totalCount: specs.length,
      status: 'RUNNING',
      elapsedMs: round6(performance.now() - suiteStart),
    });

    try {
      const rawResult = await spec.run();
      const result: GateResult =
        rawResult.status === 'PASS' && !areGateMetricsFinite(rawResult.metrics)
          ? {
              ...rawResult,
              status: 'FAIL',
              summary: `${rawResult.summary} [FAIL: non-finite metric detected]`,
              metrics: { ...rawResult.metrics, allFinite: false },
            }
          : rawResult;
      gates.push(result);
      onProgress?.({
        gateId: result.id,
        gateName: result.name,
        completedCount: i + 1,
        totalCount: specs.length,
        status: result.status,
        elapsedMs: round6(performance.now() - suiteStart),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failedResult: GateResult = {
        id: spec.id,
        name: spec.name,
        category: spec.category,
        required: spec.required,
        status: 'FAIL',
        durationMs: 0,
        summary: `例外発生: ${message}`,
        metrics: { error: message },
      };
      gates.push(failedResult);
      onProgress?.({
        gateId: spec.id,
        gateName: spec.name,
        completedCount: i + 1,
        totalCount: specs.length,
        status: 'FAIL',
        elapsedMs: round6(performance.now() - suiteStart),
      });
    }
  }

  // Final macrotask yield + recheck so an abort arriving during the last gate marks HOST_ABORT
  await yieldMacrotask();
  if (isAborted?.()) {
    aborted = true;
  }

  let passed = 0;
  let failed = 0;
  let notRun = 0;
  let requiredGates = 0;
  let requiredPassed = 0;
  let requiredFailed = 0;
  let requiredNotRun = 0;

  for (const g of gates) {
    if (g.status === 'PASS') passed += 1;
    else if (g.status === 'FAIL') failed += 1;
    else notRun += 1;

    if (g.required) {
      requiredGates += 1;
      if (g.status === 'PASS') requiredPassed += 1;
      else if (g.status === 'FAIL') requiredFailed += 1;
      else requiredNotRun += 1;
    }
  }

  const allRequiredPassed = requiredFailed === 0 && requiredNotRun === 0 && requiredPassed === requiredGates;
  let status: WebApiStatus;
  if (aborted) {
    status = 'HOST_ABORT';
  } else if (allRequiredPassed) {
    status = 'OK';
  } else {
    status = 'BENCH_FAILED';
  }

  return {
    reportVersion: '1.0',
    suite: 'forge-arena-p0-browser',
    protocolVersion: PROTOCOL_VERSION,
    runId,
    status,
    generatedAtIso: new Date().toISOString(),
    environment: {
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      hardwareConcurrency: typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 0) : 0,
      rapierVersion: rapier.version(),
      rapierPackage: RAPIER_PACKAGE_LABEL,
      runtime: 'browser-web-worker',
      webglUsed: false,
      workerEpoch,
      wasmInitMs: round6(wasmInitMs),
      solverConfig: {
        externalHz: EXTERNAL_HZ,
        internalSubsteps: INTERNAL_SUBSTEPS,
        substepDt: SUBSTEP_DT,
        numSolverIterations: NUM_SOLVER_ITERATIONS,
        maxCcdSubsteps: MAX_CCD_SUBSTEPS,
        gravity: [0, GRAVITY_Y, 0],
      },
    },
    summary: {
      totalGates: gates.length,
      requiredGates,
      passed,
      failed,
      notRun,
      requiredPassed,
      requiredFailed,
      requiredNotRun,
      allRequiredPassed,
      totalDurationMs: round6(performance.now() - suiteStart),
    },
    gates,
    performance: perfSummary,
  };
}
