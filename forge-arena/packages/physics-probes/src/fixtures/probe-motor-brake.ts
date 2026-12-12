/**
 * FORGE ARENA P0 API Probe: Passive Brake, Joint Motor API & Bearing Friction
 * Spec Sections 2.1, 6.2.5, 6.3, PH11, PH19.
 *
 * Probes PB01-PB06 against @dimforge/rapier3d-deterministic directly.
 */

import RAPIER from '@dimforge/rapier3d-deterministic/rapier.js';
import type { GateOutcome } from '../../../physics-rapier/src/types';

const DEFAULT_DT = 1 / 240;
const GRAVITY = 9.80665;
const BEARING_FRICTION_NM = 0.01;
const SOLVER_ITERATIONS = 8;

function makeWorld(dt: number, gravityY = 0): RAPIER.World {
  const world = new RAPIER.World({ x: 0, y: gravityY, z: 0 });
  world.timestep = dt;
  world.numSolverIterations = SOLVER_ITERATIONS;
  world.numInternalPgsIterations = 1;
  world.maxCcdSubsteps = 2;
  return world;
}

function createZeroDampingRotor(
  world: RAPIER.World,
  mass: number,
  inertiaX: number,
  initWx: number,
): RAPIER.RigidBody {
  const desc = RAPIER.RigidBodyDesc.dynamic()
    .setCanSleep(false)
    .setLinearDamping(0)
    .setAngularDamping(0)
    .setAngvel({ x: initWx, y: 0, z: 0 })
    .setAdditionalMassProperties(
      mass,
      { x: 0, y: 0, z: 0 },
      { x: inertiaX, y: inertiaX, z: inertiaX },
      { x: 0, y: 0, z: 0, w: 1 },
    );
  return world.createRigidBody(desc);
}

interface SingleStepBrakeMeasurement {
  readonly w1: number;
  readonly dw: number;
  readonly dThetaApprox: number;
  readonly effTorqueNm: number;
  readonly dK: number;
  readonly wBrakeJ: number;
}

function runSingleRotorBrakeStep(params: {
  dt: number;
  inertia: number;
  initW: number;
  damping: number;
  maxForce: number;
  extTorque?: number;
  model?: RAPIER.MotorModel;
}): SingleStepBrakeMeasurement {
  const {
    dt,
    inertia,
    initW,
    damping,
    maxForce,
    extTorque = 0,
    model = RAPIER.MotorModel.ForceBased,
  } = params;
  const world = makeWorld(dt, 0);
  try {
    const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const rotor = createZeroDampingRotor(world, 1.0, inertia, initW);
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

    joint.configureMotorModel(model);
    joint.configureMotorVelocity(0, damping);
    joint.setMotorMaxForce(maxForce);

    if (extTorque !== 0) {
      rotor.addTorque({ x: extTorque, y: 0, z: 0 }, true);
    }

    const q0 = rotor.rotation();
    world.step();
    const w1 = rotor.angvel().x;
    const q1 = rotor.rotation();

    // Exact X-axis rotation increment from quaternion delta q_delta = q0^-1 * q1
    const dqW = q0.w * q1.w + q0.x * q1.x + q0.y * q1.y + q0.z * q1.z;
    const dqX = q0.w * q1.x - q0.x * q1.w - q0.y * q1.z + q0.z * q1.y;
    const s = dqW < 0 ? -1 : 1;
    const dTheta = 2 * Math.atan2(s * dqX, s * dqW);

    const dw = w1 - initW;
    // I * dw / dt = extTorque + tau_brake => tau_brake = I * dw / dt - extTorque
    const effTorqueNm = (inertia * dw) / dt - extTorque;
    const dK = 0.5 * inertia * (w1 * w1 - initW * initW);
    // External work under semi-implicit Euler: extTorque * dTheta
    const wBrakeJ = dK - extTorque * dTheta;

    return { w1, dw, dThetaApprox: dTheta, effTorqueNm, dK, wBrakeJ };
  } finally {
    world.free();
  }
}

export function runMotorBrakeProbe(): GateOutcome {
  const tStart = performance.now();
  const metrics: Record<string, number | string | boolean | null> = {};

  // =========================================================================
  // PB01: Unit & dt/step dependency (N*m vs impulse N*m*s)
  // =========================================================================
  const pb01Dts = [1 / 60, 1 / 120, 1 / 240, 1 / 480] as const;
  const pb01TargetTorque = 0.5;
  const pb01Taus: number[] = [];
  for (const dt of pb01Dts) {
    const res = runSingleRotorBrakeStep({
      dt,
      inertia: 0.01,
      initW: 20,
      damping: 1e6,
      maxForce: pb01TargetTorque,
    });
    pb01Taus.push(-res.effTorqueNm);
  }
  const pb01MaxRelErrTorque = Math.max(
    ...pb01Taus.map((tau) => Math.abs(tau - pb01TargetTorque) / pb01TargetTorque),
  );
  const pb01UnitIsTorqueNm = pb01MaxRelErrTorque <= 1e-3;
  metrics['pb01_tau_dt60_nm'] = pb01Taus[0]!;
  metrics['pb01_tau_dt120_nm'] = pb01Taus[1]!;
  metrics['pb01_tau_dt240_nm'] = pb01Taus[2]!;
  metrics['pb01_tau_dt480_nm'] = pb01Taus[3]!;
  metrics['pb01_max_rel_err'] = pb01MaxRelErrTorque;
  metrics['pb01_unit_is_torque_nm'] = pb01UnitIsTorqueNm;

  // =========================================================================
  // PB02: Equal & opposite reaction, angular momentum conservation, mirrored axes
  // =========================================================================
  let pb02MaxAngMomErr = 0;
  let pb02AllMonotonic = true;
  const pb02Cases: ReadonlyArray<{ initW2: number; mirrorAxisB: boolean }> = [
    { initW2: 10, mirrorAxisB: false },
    { initW2: -10, mirrorAxisB: false },
    { initW2: 10, mirrorAxisB: true },
    { initW2: -10, mirrorAxisB: true },
  ];
  for (const c of pb02Cases) {
    const world = makeWorld(DEFAULT_DT, 0);
    try {
      const i1 = 0.05;
      const i2 = 0.01;
      const b1 = createZeroDampingRotor(world, 2.0, i1, 0);
      const b2 = createZeroDampingRotor(world, 1.0, i2, c.initW2);
      if (c.mirrorAxisB) {
        b2.setRotation({ x: 0, y: 1, z: 0, w: 0 }, true);
      }
      const jData = c.mirrorAxisB
        ? RAPIER.JointData.revoluteWithAxes(
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
            { x: -1, y: 0, z: 0 },
          )
        : RAPIER.JointData.revolute(
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: 0 },
            { x: 1, y: 0, z: 0 },
          );
      const joint = world.createImpulseJoint(
        jData,
        b1,
        b2,
        true,
      ) as RAPIER.RevoluteImpulseJoint;
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, 1e6);
      joint.setMotorMaxForce(0.8);

      const l0 = i1 * 0 + i2 * c.initW2;
      let prevAbsRel = Math.abs(c.initW2);
      for (let s = 0; s < 20; s++) {
        world.step();
        const w1 = b1.angvel().x;
        const w2 = b2.angvel().x;
        const lNow = i1 * w1 + i2 * w2;
        const err = Math.abs(lNow - l0);
        if (err > pb02MaxAngMomErr) pb02MaxAngMomErr = err;
        const absRel = Math.abs(w2 - w1);
        if (absRel > prevAbsRel + 1e-6) {
          pb02AllMonotonic = false;
        }
        prevAbsRel = absRel;
      }
    } finally {
      world.free();
    }
  }
  const pb02Pass = pb02MaxAngMomErr <= 1e-5 && pb02AllMonotonic;
  metrics['pb02_max_angmom_err'] = pb02MaxAngMomErr;
  metrics['pb02_monotonic_decay'] = pb02AllMonotonic;
  metrics['pb02_pass'] = pb02Pass;

  // =========================================================================
  // PB03: Damping sweep, zero-crossing prevention, passivity under external torque
  // =========================================================================
  const dampingSweep = [1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e8] as const;
  const recommendedDamping = 1e6;
  let pb03ZeroCrossViolations = 0;
  let pb03MaxDkFreeJ = -Infinity;
  let pb03MaxWBrakeExtJ = -Infinity;
  let pb03SatRatioAtRec = 0;

  for (const d of dampingSweep) {
    // Saturation test at high speed
    const sat = runSingleRotorBrakeStep({
      dt: DEFAULT_DT,
      inertia: 0.01,
      initW: 20,
      damping: d,
      maxForce: 0.5,
    });
    const satRatio = -sat.effTorqueNm / 0.5;
    metrics[`pb03_sat_ratio_d${d.toExponential(0)}`] = satRatio;
    if (d === recommendedDamping) {
      pb03SatRatioAtRec = satRatio;
    }

    // Near-zero stopping (no overshoot / reverse acceleration)
    for (const w0 of [0.01, 0.1, 1.0, -0.1]) {
      const stop = runSingleRotorBrakeStep({
        dt: DEFAULT_DT,
        inertia: 0.01,
        initW: w0,
        damping: d,
        maxForce: 10.0,
      });
      if (stop.w1 * w0 < -1e-7 || Math.abs(stop.w1) > Math.abs(w0) + 1e-7) {
        pb03ZeroCrossViolations++;
      }
      if (stop.dK > pb03MaxDkFreeJ) {
        pb03MaxDkFreeJ = stop.dK;
      }
    }

    // Passivity under external torque: brake must never do positive work
    for (const extT of [0.2, 2.0, -2.0]) {
      for (const w0 of [0, 5.0, -5.0]) {
        const ext = runSingleRotorBrakeStep({
          dt: DEFAULT_DT,
          inertia: 0.01,
          initW: w0,
          damping: d,
          maxForce: 0.5,
          extTorque: extT,
        });
        if (ext.wBrakeJ > pb03MaxWBrakeExtJ) {
          pb03MaxWBrakeExtJ = ext.wBrakeJ;
        }
      }
    }
  }
  const pb03Pass =
    pb03ZeroCrossViolations === 0 &&
    pb03MaxDkFreeJ <= 1e-9 &&
    pb03MaxWBrakeExtJ <= 1e-8 &&
    pb03SatRatioAtRec >= 0.999;
  metrics['pb03_recommended_damping'] = recommendedDamping;
  metrics['pb03_sat_ratio_at_rec'] = pb03SatRatioAtRec;
  metrics['pb03_zero_cross_violations'] = pb03ZeroCrossViolations;
  metrics['pb03_max_dk_free_j'] = pb03MaxDkFreeJ;
  metrics['pb03_max_w_brake_ext_j'] = pb03MaxWBrakeExtJ;
  metrics['pb03_pass'] = pb03Pass;

  // =========================================================================
  // PB04: 18.435 deg slope hill-hold & controlled braking slip
  // =========================================================================
  const slopeRad = Math.atan(1 / 3); // 18.4349488 deg (practice-01)
  const wheelRadius = 0.14;
  const chassisMass = 4.15;
  const wheelMass = 0.85;
  const totalMass = chassisMass + wheelMass;
  const tauHold = totalMass * GRAVITY * wheelRadius * Math.sin(slopeRad);

  const runSlopeCase = (brakeTorque: number, steps: number) => {
    const world = makeWorld(DEFAULT_DT, -GRAVITY);
    try {
      // Slope surface tilted around X axis so -Z goes uphill (+Y)
      const qSlope = {
        x: Math.sin(slopeRad / 2),
        y: 0,
        z: 0,
        w: Math.cos(slopeRad / 2),
      };
      const ground = world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setRotation(qSlope),
      );
      const groundCol = RAPIER.ColliderDesc.cuboid(2.0, 0.1, 6.0)
        .setTranslation(0, -0.1, 0)
        .setFriction(Math.sqrt(0.85))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05);
      world.createCollider(groundCol, ground);

      // Spawn wheel center at normal offset wheelRadius above slope origin
      const nY = Math.cos(slopeRad);
      const nZ = Math.sin(slopeRad);
      const spawnY = wheelRadius * nY + 0.0005;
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

      const iWheelAxis = 0.5 * wheelMass * wheelRadius * wheelRadius;
      const iWheelPerp =
        (wheelMass / 12) * (3 * wheelRadius * wheelRadius + 0.08 * 0.08);
      const wheel = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setTranslation(0, spawnY, spawnZ)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setAdditionalMassProperties(
            wheelMass,
            { x: 0, y: 0, z: 0 },
            { x: iWheelAxis, y: iWheelPerp, z: iWheelPerp },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );

      // Cylinder collider oriented along +X (Rapier cylinder is along +Y by default)
      const qYtoX = { x: 0, y: 0, z: -Math.SQRT1_2, w: Math.SQRT1_2 };
      const wheelCol = RAPIER.ColliderDesc.cylinder(0.04, wheelRadius)
        .setRotation(qYtoX)
        .setDensity(0)
        .setFriction(Math.sqrt(0.95))
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setRestitution(0.05);
      world.createCollider(wheelCol, wheel);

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
      joint.configureMotorVelocity(0, recommendedDamping);
      joint.setMotorMaxForce(brakeTorque);

      // Short settle (20 substeps)
      for (let i = 0; i < 20; i++) {
        world.step();
      }
      const p0 = chassis.translation();
      const v0 = chassis.linvel();
      const s0 = p0.z * Math.cos(slopeRad) - p0.y * Math.sin(slopeRad);
      const vSlope0 = v0.z * Math.cos(slopeRad) - v0.y * Math.sin(slopeRad);

      for (let i = 0; i < steps; i++) {
        world.step();
      }
      const p1 = chassis.translation();
      const v1 = chassis.linvel();
      const s1 = p1.z * Math.cos(slopeRad) - p1.y * Math.sin(slopeRad);
      const vSlope = v1.z * Math.cos(slopeRad) - v1.y * Math.sin(slopeRad);
      const elapsed = steps * DEFAULT_DT;
      return {
        driftDownSlopeM: s1 - s0,
        finalSpeedDownSlopeMps: vSlope,
        avgAccelDownSlopeMps2: (vSlope - vSlope0) / elapsed,
      };
    } finally {
      world.free();
    }
  };

  const pb04Hold = runSlopeCase(1.5 * tauHold, 720); // 3.0 s
  const pb04Slip = runSlopeCase(0.5 * tauHold, 240); // 1.0 s
  const mEffSlip =
    totalMass + (0.5 * wheelMass * wheelRadius * wheelRadius) / (wheelRadius * wheelRadius);
  const expectedSlipAccel =
    (totalMass * GRAVITY * Math.sin(slopeRad) - (0.5 * tauHold) / wheelRadius) /
    mEffSlip;
  const pb04SlipAccelRatio = pb04Slip.avgAccelDownSlopeMps2 / expectedSlipAccel;
  const pb04Pass =
    Math.abs(pb04Hold.driftDownSlopeM) <= 0.005 &&
    Math.abs(pb04Hold.finalSpeedDownSlopeMps) <= 0.005 &&
    pb04Hold.driftDownSlopeM >= -0.001 &&
    pb04SlipAccelRatio >= 0.9 &&
    pb04SlipAccelRatio <= 1.1;

  metrics['pb04_tau_hold_nm'] = tauHold;
  metrics['pb04_hold_drift_m'] = pb04Hold.driftDownSlopeM;
  metrics['pb04_hold_final_speed_mps'] = pb04Hold.finalSpeedDownSlopeMps;
  metrics['pb04_slip_accel_mps2'] = pb04Slip.avgAccelDownSlopeMps2;
  metrics['pb04_slip_expected_accel_mps2'] = expectedSlipAccel;
  metrics['pb04_slip_accel_ratio'] = pb04SlipAccelRatio;
  metrics['pb04_pass'] = pb04Pass;

  // =========================================================================
  // PB05: Overspeed braking persistence (100 & 200 rad/s, M400/ratio10/b=1)
  // =========================================================================
  const pb05BrakeMax = 10 * 1.6 * 0.87; // 13.92 N*m
  const pb05ExtTorque = 2.0;
  let pb05MinTauRatio = Infinity;
  let pb05MaxTauRatio = -Infinity;
  let pb05ZeroCross = false;
  let pb05Init200Step0W = 0;

  for (const initW of [100, 150, 200]) {
    const world = makeWorld(DEFAULT_DT, 0);
    try {
      const inertia = 0.05;
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const rotor = createZeroDampingRotor(world, 1.0, inertia, initW);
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
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, recommendedDamping);
      joint.setMotorMaxForce(pb05BrakeMax);

      let prevW = initW;
      for (let s = 0; s < 120; s++) {
        rotor.resetTorques(true);
        rotor.addTorque({ x: pb05ExtTorque, y: 0, z: 0 }, true);
        world.step();
        const wNow = rotor.angvel().x;
        if (initW === 200 && s === 0) {
          // Rapier clamps angvel near ~188.5 rad/s (60*pi) on step 0 when initW=200;
          // record this engine boundary explicitly and measure sustained braking from s >= 1.
          pb05Init200Step0W = wNow;
        } else if (prevW > 5.0 && wNow > 5.0) {
          const tauBrake = -((inertia * (wNow - prevW)) / DEFAULT_DT - pb05ExtTorque);
          const ratio = tauBrake / pb05BrakeMax;
          if (ratio < pb05MinTauRatio) pb05MinTauRatio = ratio;
          if (ratio > pb05MaxTauRatio) pb05MaxTauRatio = ratio;
        }
        if (wNow < -1e-5) {
          pb05ZeroCross = true;
        }
        prevW = wNow;
      }
    } finally {
      world.free();
    }
  }
  const pb05Pass =
    pb05MinTauRatio >= 0.99 && pb05MaxTauRatio <= 1.005 && !pb05ZeroCross;
  metrics['pb05_brake_max_nm'] = pb05BrakeMax;
  metrics['pb05_init200_step0_clamped_w_rads'] = pb05Init200Step0W;
  metrics['pb05_min_tau_ratio'] = pb05MinTauRatio;
  metrics['pb05_max_tau_ratio'] = pb05MaxTauRatio;
  metrics['pb05_zero_cross'] = pb05ZeroCross;
  metrics['pb05_pass'] = pb05Pass;

  // =========================================================================
  // PB06: Bearing friction (0.01 N*m) integration, tiny inertia, active+bearing,
  //       brake release residual check, and prismatic passive friction check
  // =========================================================================
  // (a) Tiny inertia zero-crossing check
  let pb06TinyMaxAbsW = 0;
  let pb06TinyZeroCross = false;
  {
    const world = makeWorld(DEFAULT_DT, 0);
    try {
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const rotor = createZeroDampingRotor(world, 0.05, 1e-4, 0.05);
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
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, recommendedDamping);
      joint.setMotorMaxForce(BEARING_FRICTION_NM);

      for (let s = 0; s < 100; s++) {
        world.step();
        const w = rotor.angvel().x;
        if (w < -1e-6) pb06TinyZeroCross = true;
        if (Math.abs(w) > pb06TinyMaxAbsW) pb06TinyMaxAbsW = Math.abs(w);
      }
    } finally {
      world.free();
    }
  }

  // (b) Active addTorque + bearing friction coexistence
  const subThreshold = runSingleRotorBrakeStep({
    dt: DEFAULT_DT,
    inertia: 0.01,
    initW: 0,
    damping: recommendedDamping,
    maxForce: BEARING_FRICTION_NM,
    extTorque: 0.005,
  });
  const aboveThreshold = runSingleRotorBrakeStep({
    dt: DEFAULT_DT,
    inertia: 0.01,
    initW: 0,
    damping: recommendedDamping,
    maxForce: BEARING_FRICTION_NM,
    extTorque: 0.5,
  });
  const pb06AboveEffAccelTorque = (0.01 * aboveThreshold.w1) / DEFAULT_DT;

  // (c) Brake release residual check: high brake (10 N*m) -> bearing only (0.01 N*m)
  let pb06ReleaseResidualErr = 0;
  {
    const world = makeWorld(DEFAULT_DT, 0);
    try {
      const inertia = 0.01;
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const rotor = createZeroDampingRotor(world, 1.0, inertia, 50.0);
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
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, recommendedDamping);
      joint.setMotorMaxForce(10.0);
      for (let s = 0; s < 5; s++) {
        world.step();
      }
      const wBeforeRelease = rotor.angvel().x;
      // Release brake back to bearing friction only
      joint.setMotorMaxForce(BEARING_FRICTION_NM);
      world.step();
      const wAfterRelease = rotor.angvel().x;
      const tauAfterRelease = -((inertia * (wAfterRelease - wBeforeRelease)) / DEFAULT_DT);
      pb06ReleaseResidualErr = Math.abs(tauAfterRelease - BEARING_FRICTION_NM);
    } finally {
      world.free();
    }
  }

  // (d) Prismatic joint passive friction check
  let pb06PrismaticPass = false;
  let pb06PrismaticEffForceN = 0;
  {
    const world = makeWorld(DEFAULT_DT, 0);
    try {
      const mass = 1.0;
      const base = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const slider = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setCanSleep(false)
          .setLinearDamping(0)
          .setAngularDamping(0)
          .setLinvel(2.0, 0, 0)
          .setAdditionalMassProperties(
            mass,
            { x: 0, y: 0, z: 0 },
            { x: 0.01, y: 0.01, z: 0.01 },
            { x: 0, y: 0, z: 0, w: 1 },
          ),
      );
      const joint = world.createImpulseJoint(
        RAPIER.JointData.prismatic(
          { x: 0, y: 0, z: 0 },
          { x: 0, y: 0, z: 0 },
          { x: 1, y: 0, z: 0 },
        ),
        base,
        slider,
        true,
      ) as RAPIER.PrismaticImpulseJoint;
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      joint.configureMotorVelocity(0, recommendedDamping);
      joint.setMotorMaxForce(1.5);
      world.step();
      const v1 = slider.linvel().x;
      pb06PrismaticEffForceN = -((mass * (v1 - 2.0)) / DEFAULT_DT);
      pb06PrismaticPass = Math.abs(pb06PrismaticEffForceN - 1.5) <= 1e-2;
    } finally {
      world.free();
    }
  }

  const pb06Pass =
    !pb06TinyZeroCross &&
    pb06TinyMaxAbsW <= 1e-5 &&
    Math.abs(subThreshold.w1) <= 1e-5 &&
    Math.abs(pb06AboveEffAccelTorque - 0.49) <= 1e-3 &&
    pb06ReleaseResidualErr <= 1e-3 &&
    pb06PrismaticPass;

  metrics['pb06_tiny_inertia_max_abs_w'] = pb06TinyMaxAbsW;
  metrics['pb06_tiny_inertia_zero_cross'] = pb06TinyZeroCross;
  metrics['pb06_sub_threshold_w'] = subThreshold.w1;
  metrics['pb06_above_threshold_eff_tau_nm'] = pb06AboveEffAccelTorque;
  metrics['pb06_release_residual_err_nm'] = pb06ReleaseResidualErr;
  metrics['pb06_prismatic_eff_force_n'] = pb06PrismaticEffForceN;
  metrics['pb06_prismatic_pass'] = pb06PrismaticPass;
  metrics['pb06_pass'] = pb06Pass;

  const allPass =
    pb01UnitIsTorqueNm &&
    pb02Pass &&
    pb03Pass &&
    pb04Pass &&
    pb05Pass &&
    pb06Pass;

  const durationMs = performance.now() - tStart;
  return {
    id: 'P0-MOTOR-BRAKE',
    name: 'Passive Brake, Joint Motor API & Bearing Friction Probe (PB01-PB06)',
    category: 'api_probe',
    status: allPass ? 'PASS' : 'FAIL',
    durationMs,
    metrics,
    notes: allPass
      ? 'All PB01-PB06 probes passed: ForceBased setMotorMaxForce is in N*m (torque), dissipative, zero-crossing free, hill-hold/overspeed verified, bearing friction 0.01 N*m integrated.'
      : 'One or more PB01-PB06 probes failed; inspect metrics.',
  };
}
