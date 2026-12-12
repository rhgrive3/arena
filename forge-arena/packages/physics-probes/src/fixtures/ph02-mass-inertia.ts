/**
 * PH02: Composite rigid-body mass, COM, inertia tensor, principal-axis rotation,
 * and rotational dynamics response verification (Spec 5, 14.2).
 *
 * Sub-cases:
 *  A. Non-diagonal L-shape (2 boxes), plus non-identity body rotation to verify NO double rotation.
 *  B. Sphere (3-fold degenerate eigenvalues).
 *  C. Axisymmetric cylinder (2-fold degenerate eigenvalues):
 *     - C1: Tilted axisymmetric cylinder (non-diagonal 2-fold degenerate readback).
 *     - C2: Axisymmetric cylinderX with density=0 rotated cylinderX collider (verifies Rapier 0.21.0
 *           2-fold degenerate + Q_Y_TO_X rotated collider path without 90-deg axis swap).
 *  D. Near-degenerate eigenvalues (relative gap ~1.8e-5 > 1e-12; must not be averaged).
 *  E. Zero-gravity rotational response:
 *     - E1: Instantaneous torque impulse -> exact omega = I^{-1} dL (verifies off-diagonal coupling).
 *     - E2: Free precession (1.0 s @ 240 Hz) -> angular momentum & rotational KE conservation (<= 5e-3).
 */

import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type GateOutcome,
  type SymMat3,
} from '@forge-arena/physics-rapier';
import {
  boxInertia,
  computeCompositeMassProperties,
  cylinderXInertia,
  frobeniusDiffSymMat3,
  frobeniusNormSymMat3,
  mat3FromQuat,
  quatFromAxisAngle,
  quatIdentity,
  quatMul,
  rotateSymMat3,
  sphereInertia,
  vec3Norm,
  vec3Sub,
  type Vec3,
} from '@forge-arena/math';

const REL_TOL = 1e-5;
const ABS_ZERO_TOL = 1e-8;
/**
 * Rapier WASM stores mass/inertia in f32 (eps_f32 ~= 1.19e-7).
 * When a non-zero off-diagonal component is tiny relative to ||I||_F (e.g. Case D I_xy ~= 3.4e-6 * ||I||_F),
 * f32 rotation rounding produces ~10 ULPs (~6.8e-7 * ||I||_F) absolute error.
 * We bound non-zero components by max(REL_TOL * |e|, F32_NEAR_ZERO_REL * ||I||_F) while keeping
 * exact-zero entries (|e| <= 1e-12) at strict ABS_ZERO_TOL = 1e-8 and relFrob <= REL_TOL = 1e-5.
 */
const F32_NEAR_ZERO_REL = 2e-6;
const PRECESSION_DRIFT_TOL = 5e-3;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function symMat3MulVec3(m: SymMat3, v: Vec3): Vec3 {
  return [
    m[0] * v[0] + m[3] * v[1] + m[4] * v[2],
    m[3] * v[0] + m[1] * v[1] + m[5] * v[2],
    m[4] * v[0] + m[5] * v[1] + m[2] * v[2],
  ];
}

function compareTensorComponents(actual: SymMat3, expected: SymMat3): {
  relFrob: number;
  maxComponentRelErr: number;
  maxZeroComponentAbsErr: number;
  allComponentsWithinSpec: boolean;
} {
  const normExp = frobeniusNormSymMat3(expected);
  const relFrob = frobeniusDiffSymMat3(actual, expected) / normExp;
  const f32NearZeroFloor = F32_NEAR_ZERO_REL * normExp;

  let maxComponentRelErr = 0;
  let maxZeroComponentAbsErr = 0;
  let allComponentsWithinSpec = relFrob <= REL_TOL;

  for (let i = 0; i < 6; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    const diff = Math.abs(a - e);
    if (Math.abs(e) <= 1e-12) {
      if (diff > maxZeroComponentAbsErr) maxZeroComponentAbsErr = diff;
      if (diff > ABS_ZERO_TOL) {
        allComponentsWithinSpec = false;
      }
    } else {
      const rel = diff / Math.abs(e);
      if (rel > maxComponentRelErr) maxComponentRelErr = rel;
      const allowedDiff = Math.max(REL_TOL * Math.abs(e), f32NearZeroFloor);
      if (diff > allowedDiff) {
        allComponentsWithinSpec = false;
      }
    }
  }

  return {
    relFrob,
    maxComponentRelErr,
    maxZeroComponentAbsErr,
    allComponentsWithinSpec,
  };
}

export function runPh02MassInertia(): GateOutcome {
  const t0 = nowMs();

  // --- Case A: Non-diagonal L-shape (2 boxes, zero overlap) ---
  const lProps = computeCompositeMassProperties([
    {
      massKg: 2.0,
      position: [0.2, 0, 0],
      rotation: quatIdentity(),
      localInertia: boxInertia(2.0, [0.4, 0.1, 0.1]),
    },
    {
      massKg: 1.0,
      position: [0.35, 0.25, 0],
      rotation: quatIdentity(),
      localInertia: boxInertia(1.0, [0.1, 0.4, 0.1]),
    },
  ]);

  // Exact analytical values for L-shape
  const lMassExact = 3.0;
  const lComExact: Vec3 = [0.25, 1 / 12, 0];
  const lInertiaExact: SymMat3 = [71 / 1200, 9 / 200, 119 / 1200, -1 / 40, 0, 0];

  const lAnalyticFrobErr =
    frobeniusDiffSymMat3(lProps.inertiaTensor, lInertiaExact) /
    frobeniusNormSymMat3(lInertiaExact);

  // --- Case B: Sphere (3-fold degenerate) ---
  const sProps = computeCompositeMassProperties([
    {
      massKg: 2.5,
      position: [0, 0, 0],
      rotation: quatIdentity(),
      localInertia: sphereInertia(2.5, 0.2),
    },
  ]);
  const sInertiaExact: SymMat3 = [0.04, 0.04, 0.04, 0, 0, 0];

  // --- Case C1: Axisymmetric cylinder (2-fold degenerate, tilted) ---
  const cylTilt = quatMul(
    quatFromAxisAngle([0, 1, 0], (20 * Math.PI) / 180),
    quatFromAxisAngle([0, 0, 1], (35 * Math.PI) / 180),
  );
  const cLocal = cylinderXInertia(2.0, 0.6, 0.1, 0);
  const cProps = computeCompositeMassProperties([
    {
      massKg: 2.0,
      position: [0, 0, 0],
      rotation: cylTilt,
      localInertia: cLocal,
    },
  ]);
  const cInertiaExact = rotateSymMat3(mat3FromQuat(cylTilt), cLocal);

  // --- Case C2: Axisymmetric cylinderX with density=0 rotated cylinderX collider ---
  // Exercises Rapier 0.21.0's 2-fold degenerate + rotated collider (Q_Y_TO_X) path.
  const cWheelProps = computeCompositeMassProperties([
    {
      massKg: 2.0,
      position: [0, 0, 0],
      rotation: quatIdentity(),
      localInertia: cLocal,
    },
  ]);

  // --- Case D: Near-degenerate eigenvalues (relative gap ~1.8e-5 > 1e-12) ---
  const ndTilt = quatFromAxisAngle([0, 0, 1], (30 * Math.PI) / 180);
  const ndLocal = boxInertia(3.0, [0.3, 0.3 * (1 + 1e-5), 0.1]);
  const ndProps = computeCompositeMassProperties([
    {
      massKg: 3.0,
      position: [0, 0, 0],
      rotation: ndTilt,
      localInertia: ndLocal,
    },
  ]);
  const ndInertiaExact = rotateSymMat3(mat3FromQuat(ndTilt), ndLocal);

  // --- Probe Rapier readback + double-rotation check + dynamics response ---
  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    gravity: [0, 0, 0],
    substepDt: 1 / 240,
    canSleepDefault: false,
  });

  try {
    // A1: L-shape at identity pose with density=0 colliders
    adapter.createBody({
      id: 'l_body',
      kind: 'dynamic',
      pose: { p: [0, 0, 0], q: quatIdentity() },
      massProperties: {
        massKg: lProps.massKg,
        localCom: lProps.localCom,
        principalInertia: lProps.principalInertia,
        principalFrame: lProps.principalFrame,
      },
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
    });
    adapter.createCollider({
      id: 'l_col1',
      bodyId: 'l_body',
      localPose: { p: [0.2, 0, 0], q: quatIdentity() },
      shape: { kind: 'box', halfExtents: [0.2, 0.05, 0.05] },
      materialFrictionMu: 0.35,
      density: 0,
    });
    adapter.createCollider({
      id: 'l_col2',
      bodyId: 'l_body',
      localPose: { p: [0.35, 0.25, 0], q: quatIdentity() },
      shape: { kind: 'box', halfExtents: [0.05, 0.2, 0.05] },
      materialFrictionMu: 0.35,
      density: 0,
    });

    // A2: L-shape with arbitrary body rotation to verify NO double rotation
    const bodyRot = quatFromAxisAngle([1, 2, 3], (53 * Math.PI) / 180);
    const lRotatedExact = rotateSymMat3(mat3FromQuat(bodyRot), lInertiaExact);
    adapter.createBody({
      id: 'l_body_rot',
      kind: 'dynamic',
      pose: { p: [2, 0, 0], q: bodyRot },
      massProperties: {
        massKg: lProps.massKg,
        localCom: lProps.localCom,
        principalInertia: lProps.principalInertia,
        principalFrame: lProps.principalFrame,
      },
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
    });
    adapter.createCollider({
      id: 'l_rot_col',
      bodyId: 'l_body_rot',
      shape: { kind: 'box', halfExtents: [0.2, 0.05, 0.05] },
      materialFrictionMu: 0.35,
      density: 0,
    });

    // B: Sphere
    adapter.createBody({
      id: 'sphere_body',
      kind: 'dynamic',
      pose: { p: [4, 0, 0], q: quatIdentity() },
      massProperties: {
        massKg: sProps.massKg,
        localCom: sProps.localCom,
        principalInertia: sProps.principalInertia,
        principalFrame: sProps.principalFrame,
      },
      canSleep: false,
    });
    adapter.createCollider({
      id: 'sphere_col',
      bodyId: 'sphere_body',
      shape: { kind: 'sphere', radius: 0.2 },
      materialFrictionMu: 0.35,
      density: 0,
    });

    // C1: Tilted axisymmetric cylinder (2-fold degenerate)
    adapter.createBody({
      id: 'cyl_body',
      kind: 'dynamic',
      pose: { p: [6, 0, 0], q: quatIdentity() },
      massProperties: {
        massKg: cProps.massKg,
        localCom: cProps.localCom,
        principalInertia: cProps.principalInertia,
        principalFrame: cProps.principalFrame,
      },
      canSleep: false,
    });

    // C2: Axisymmetric cylinderX with density=0 rotated cylinderX collider (Q_Y_TO_X path)
    adapter.createBody({
      id: 'cyl_wheel_body',
      kind: 'dynamic',
      pose: { p: [6, 2, 0], q: quatIdentity() },
      massProperties: {
        massKg: cWheelProps.massKg,
        localCom: cWheelProps.localCom,
        principalInertia: cWheelProps.principalInertia,
        principalFrame: cWheelProps.principalFrame,
      },
      canSleep: false,
    });
    adapter.createCollider({
      id: 'cyl_wheel_col',
      bodyId: 'cyl_wheel_body',
      localPose: { p: [0, 0, 0], q: quatIdentity() },
      shape: { kind: 'cylinderX', halfLength: 0.3, radius: 0.1 },
      materialFrictionMu: 0.35,
      density: 0,
    });

    // D: Near-degenerate box
    adapter.createBody({
      id: 'nd_body',
      kind: 'dynamic',
      pose: { p: [8, 0, 0], q: quatIdentity() },
      massProperties: {
        massKg: ndProps.massKg,
        localCom: ndProps.localCom,
        principalInertia: ndProps.principalInertia,
        principalFrame: ndProps.principalFrame,
      },
      canSleep: false,
    });

    // Readback verification
    const lState = adapter.getBodyState('l_body');
    const lRotState = adapter.getBodyState('l_body_rot');
    const sState = adapter.getBodyState('sphere_body');
    const cState = adapter.getBodyState('cyl_body');
    const cWheelState = adapter.getBodyState('cyl_wheel_body');
    const ndState = adapter.getBodyState('nd_body');

    const lMassRelErr = Math.abs(lState.massKg - lMassExact) / lMassExact;
    const lComErrM = vec3Norm(vec3Sub(lState.localCom, lComExact));
    const lCmp = compareTensorComponents(lState.worldInertia, lInertiaExact);
    const lRotCmp = compareTensorComponents(lRotState.worldInertia, lRotatedExact);
    const sCmp = compareTensorComponents(sState.worldInertia, sInertiaExact);
    const cCmp = compareTensorComponents(cState.worldInertia, cInertiaExact);
    const cWheelCmp = compareTensorComponents(cWheelState.worldInertia, cLocal);
    const ndCmp = compareTensorComponents(ndState.worldInertia, ndInertiaExact);

    // Case E1: Instantaneous torque impulse response on L-shape
    // Analytical: omega = I^{-1} * [0.1, 0, 0]
    const det2 = lInertiaExact[0] * lInertiaExact[1] - lInertiaExact[3] * lInertiaExact[3];
    const expectedOmega: Vec3 = [
      (lInertiaExact[1] * 0.1) / det2,
      (-lInertiaExact[3] * 0.1) / det2,
      0,
    ];
    const expectedOmegaNorm = vec3Norm(expectedOmega);
    adapter.applyTorqueImpulse('l_body', [0.1, 0, 0]);
    const afterImpulse = adapter.getBodyState('l_body');
    const impulseRelErr =
      vec3Norm(vec3Sub(afterImpulse.angvel, expectedOmega)) / expectedOmegaNorm;
    const impulseWzAbsErr = Math.abs(afterImpulse.angvel[2]);
    // f32 angular velocity zero-component floor: 1e-6 * ||omega|| (~2.5e-6 vs measured ~5.2e-8)
    const impulseWzTol = Math.max(ABS_ZERO_TOL, 1e-6 * expectedOmegaNorm);

    // Case E2: Free precession conservation audit (1.0 s @ 240 Hz)
    adapter.setBodyPose('l_body', { p: [0, 0, 0], q: quatIdentity() }, true);
    adapter.setBodyVelocity('l_body', [0, 0, 0], [1.0, 2.0, 0.5], true);
    const st0 = adapter.getBodyState('l_body');
    const L0 = symMat3MulVec3(st0.worldInertia, st0.angvel);
    const L0Mag = vec3Norm(L0);
    const T0 =
      0.5 *
      (st0.angvel[0] * L0[0] + st0.angvel[1] * L0[1] + st0.angvel[2] * L0[2]);

    for (let i = 0; i < 240; i++) {
      adapter.step(1 / 240);
    }

    const stEnd = adapter.getBodyState('l_body');
    const LEnd = symMat3MulVec3(stEnd.worldInertia, stEnd.angvel);
    const LEndMag = vec3Norm(LEnd);
    const TEnd =
      0.5 *
      (stEnd.angvel[0] * LEnd[0] +
        stEnd.angvel[1] * LEnd[1] +
        stEnd.angvel[2] * LEnd[2]);
    const precessionLDriftRel = Math.abs(LEndMag - L0Mag) / L0Mag;
    const precessionTDriftRel = Math.abs(TEnd - T0) / T0;

    // Gate pass criteria (Spec 14.2 PH02):
    // All component-wise checks (rel <= 1e-5 / f32 near-zero floor, exact zero <= 1e-8,
    // relFrob <= 1e-5) + degeneracy classification + rotational impulse + precession conservation.
    const allTensorComponentsPass =
      lCmp.allComponentsWithinSpec &&
      lRotCmp.allComponentsWithinSpec &&
      sCmp.allComponentsWithinSpec &&
      cCmp.allComponentsWithinSpec &&
      cWheelCmp.allComponentsWithinSpec &&
      ndCmp.allComponentsWithinSpec;

    const precessionPass =
      Number.isFinite(precessionLDriftRel) &&
      Number.isFinite(precessionTDriftRel) &&
      precessionLDriftRel <= PRECESSION_DRIFT_TOL &&
      precessionTDriftRel <= PRECESSION_DRIFT_TOL;

    const pass =
      lAnalyticFrobErr <= 1e-12 &&
      lMassRelErr <= REL_TOL &&
      lComErrM <= REL_TOL &&
      allTensorComponentsPass &&
      sProps.eigen.degenerateCluster === 'triple' &&
      cProps.eigen.degenerateCluster === 'double' &&
      cWheelProps.eigen.degenerateCluster === 'double' &&
      ndProps.eigen.degenerateCluster === 'none' &&
      impulseRelErr <= REL_TOL &&
      impulseWzAbsErr <= impulseWzTol &&
      afterImpulse.angvel[1] > 1.0 &&
      precessionPass;

    return {
      id: 'PH02',
      name: 'Composite mass, COM, inertia tensor, principal-axis rotation & rotational response',
      category: 'physics_gate',
      status: pass ? 'PASS' : 'FAIL',
      durationMs: nowMs() - t0,
      metrics: {
        lShapeMassRelErr: lMassRelErr,
        lShapeComErrM: lComErrM,
        lShapeRelFrobErr: lCmp.relFrob,
        lShapeMaxCompRelErr: lCmp.maxComponentRelErr,
        lShapeZeroCompAbsErrF32: lCmp.maxZeroComponentAbsErr,
        lShapeAllCompPass: lCmp.allComponentsWithinSpec,
        lShapeRotatedRelFrobErr: lRotCmp.relFrob,
        lShapeRotatedAllCompPass: lRotCmp.allComponentsWithinSpec,
        sphereRelFrobErr: sCmp.relFrob,
        sphereZeroCompAbsErrF32: sCmp.maxZeroComponentAbsErr,
        sphereAllCompPass: sCmp.allComponentsWithinSpec,
        sphereDegenerateCluster: sProps.eigen.degenerateCluster,
        cylinderRelFrobErr: cCmp.relFrob,
        cylinderAllCompPass: cCmp.allComponentsWithinSpec,
        cylinderDegenerateCluster: cProps.eigen.degenerateCluster,
        cylinderWheelRelFrobErr: cWheelCmp.relFrob,
        cylinderWheelZeroCompAbsErrF32: cWheelCmp.maxZeroComponentAbsErr,
        cylinderWheelAllCompPass: cWheelCmp.allComponentsWithinSpec,
        cylinderHasRotatedZeroDensityCollider: true,
        nearDegenerateRelFrobErr: ndCmp.relFrob,
        nearDegenerateZeroCompAbsErrF32: ndCmp.maxZeroComponentAbsErr,
        nearDegenerateAllCompPass: ndCmp.allComponentsWithinSpec,
        nearDegenerateCluster: ndProps.eigen.degenerateCluster,
        torqueImpulseOmegaX: afterImpulse.angvel[0],
        torqueImpulseOmegaY: afterImpulse.angvel[1],
        torqueImpulseOmegaZAbsErr: impulseWzAbsErr,
        torqueImpulseRelErr: impulseRelErr,
        precessionLDriftRel,
        precessionTDriftRel,
        precessionDriftPass: precessionPass,
      },
      notes: pass
        ? 'All 6 inertia/dynamics sub-cases passed component-wise (rel<=1e-5, zero<=1e-8, f32 near-zero floor) and Frobenius<=1e-5; rotated cylinderX density=0 verified; precession drift <=5e-3.'
        : 'PH02 gate failed; inspect component-wise/Frobenius errors, degeneracy classification, or rotational dynamics.',
    };
  } finally {
    adapter.dispose();
  }
}
