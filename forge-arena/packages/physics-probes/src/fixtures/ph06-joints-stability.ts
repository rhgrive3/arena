/**
 * PH06 Articulated 20-Joint Chain Stability & Joint-Limit Fixture (240 Hz, 3.0 s).
 *
 * Upgraded from PR #6 Req #9 for FORGE ARENA P0 integration:
 * - 20-link revolute pendulum chain @ 240 Hz (dt = 1/240 s) over 3.0 s (720 substeps)
 * - Sweeps solver iterations {4, 8, 16} with 8 iterations mandatory (Spec 2.1 / 14.2)
 * - Audits anchor error, axis error, and total mechanical energy on EVERY internal substep
 * - Strict Number.isFinite checks on all body states, joint states, and energies (zero NaN-blind max trackers)
 * - Includes revolute hinge and prismatic slider joint-limit subtests (both lower & upper stops)
 *
 * Pure deterministic TypeScript: zero DOM, Three.js, node:*, or Date.now dependencies.
 */

import {
  boxInertia,
  quatConjugate,
  quatMultiply,
  quatRotateVec3,
  vec3Dot,
  vec3Norm,
} from '@forge-arena/math';
import {
  DEFAULT_P0_ENGINE_CONFIG,
  RapierPhysicsAdapter,
  createEmptyBodyState,
  createEmptyJointState,
  type BodyState,
  type JointState,
  type Vec3,
} from '@forge-arena/physics-rapier';

export interface ChainStabilityConfig {
  /** Number of links/revolute joints in the chain. Default: 20. */
  readonly linkCount?: number;
  /** Length of each link along +X in meters. Default: 0.25. */
  readonly linkLengthM?: number;
  /** Mass of each link in kg. Default: 0.25. */
  readonly linkMassKg?: number;
  /** Total simulation duration in seconds. Default: 3.0 (720 substeps @ 240 Hz). */
  readonly durationSec?: number;
  /** Fixed internal substep in seconds. Default: DEFAULT_P0_ENGINE_CONFIG.substepDt (1/240). */
  readonly substepDt?: number;
  /** Constraint solver iterations per substep. Default: 8. */
  readonly numSolverIterations?: number;
  /** Optional symmetric joint angle limits [minRad, maxRad] applied to all chain joints. Default: null (unlimited). */
  readonly jointLimitsRad?: readonly [number, number] | null;
  /** Initial chain orientation: 'horizontal' (+X drop) or 'vertical' (-Y hanging). Default: 'horizontal'. */
  readonly initialOrientation?: 'horizontal' | 'vertical';
  /** Optional initial +X velocity (m/s) applied to links when starting vertically. Default: 0. */
  readonly initialSwingVelMps?: number;
}

export interface ChainStabilityResult {
  readonly linkCount: number;
  readonly numSolverIterations: number;
  readonly substepDt: number;
  readonly substepsExecuted: number;
  readonly auditedSubsteps: number;
  readonly simulatedSeconds: number;
  readonly wallTimeMs: number;
  readonly allFinite: boolean;
  readonly exploded: boolean;
  readonly maxAnchorErrorM: number;
  readonly maxAxisErrorRad: number;
  readonly maxLimitViolationRad: number;
  readonly maxLinearSpeedMps: number;
  readonly maxAngularSpeedRadps: number;
  readonly initialEnergyJ: number;
  readonly availablePotentialEnergyJ: number;
  readonly finalEnergyJ: number;
  readonly minEnergyJ: number;
  readonly maxEnergyJ: number;
  readonly maxEnergyGainJ: number;
  readonly maxEnergyGainRatio: number;
  readonly maxAbsEnergyDriftJ: number;
  readonly passed: boolean;
  readonly failureReasons: readonly string[];
}

export interface HingeLimitSubtestResult {
  readonly limitMinRad: number;
  readonly limitMaxRad: number;
  readonly substepsExecuted: number;
  readonly allFinite: boolean;
  readonly minAngleRad: number;
  readonly maxAngleRad: number;
  readonly maxLimitViolationRad: number;
  readonly maxAnchorErrorM: number;
  readonly maxAxisErrorRad: number;
  readonly upperStopEngaged: boolean;
  readonly lowerStopEngaged: boolean;
  readonly passed: boolean;
}

export interface SliderLimitSubtestResult {
  readonly limitMinM: number;
  readonly limitMaxM: number;
  readonly substepsExecuted: number;
  readonly allFinite: boolean;
  readonly minPositionM: number;
  readonly maxPositionM: number;
  readonly maxLimitViolationM: number;
  readonly maxLateralErrorM: number;
  readonly maxAxisErrorRad: number;
  readonly upperStopEngaged: boolean;
  readonly lowerStopEngaged: boolean;
  readonly passed: boolean;
}

export interface Ph06JointsStabilityReport {
  readonly chainByIterations: readonly ChainStabilityResult[];
  readonly mandatoryIter8: ChainStabilityResult;
  readonly hingeLimits: HingeLimitSubtestResult;
  readonly sliderLimits: SliderLimitSubtestResult;
  readonly mandatoryPass: boolean;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : 0;
}

function isVec3Finite(v: readonly number[]): boolean {
  return (
    v.length >= 3 &&
    Number.isFinite(v[0]!) &&
    Number.isFinite(v[1]!) &&
    Number.isFinite(v[2]!)
  );
}

function isQuatFinite(q: readonly number[]): boolean {
  return (
    q.length >= 4 &&
    Number.isFinite(q[0]!) &&
    Number.isFinite(q[1]!) &&
    Number.isFinite(q[2]!) &&
    Number.isFinite(q[3]!)
  );
}

function isBodyStateFinite(st: BodyState): boolean {
  return (
    isVec3Finite(st.translation) &&
    isQuatFinite(st.rotation) &&
    isVec3Finite(st.linvel) &&
    isVec3Finite(st.angvel) &&
    isVec3Finite(st.worldCom) &&
    isVec3Finite(st.localCom) &&
    Number.isFinite(st.mass) &&
    isVec3Finite(st.principalInertia) &&
    isQuatFinite(st.inertiaFrame)
  );
}

function isJointStateFinite(js: JointState): boolean {
  return (
    Number.isFinite(js.position) &&
    Number.isFinite(js.velocity) &&
    Number.isFinite(js.anchorError) &&
    isVec3Finite(js.worldAnchorA) &&
    isVec3Finite(js.worldAnchorB) &&
    isVec3Finite(js.worldAxis) &&
    (js.unwrapAngleRad === undefined || Number.isFinite(js.unwrapAngleRad))
  );
}

/**
 * Computes total mechanical energy (translational KE + rotational KE + gravitational PE)
 * for a single dynamic body. Returns NaN if any component is non-finite.
 */
function computeBodyMechanicalEnergy(st: BodyState, gMag: number): number {
  if (!isBodyStateFinite(st)) return Number.NaN;

  const v2 =
    st.linvel[0] * st.linvel[0] +
    st.linvel[1] * st.linvel[1] +
    st.linvel[2] * st.linvel[2];
  const keTrans = 0.5 * st.mass * v2;

  // Rotate world angular velocity into the body's principal inertia frame
  const qWorldPrincipal = quatMultiply(st.rotation, st.inertiaFrame);
  const wPrincipal = quatRotateVec3(quatConjugate(qWorldPrincipal), st.angvel);
  const keRot =
    0.5 *
    (st.principalInertia[0] * wPrincipal[0] * wPrincipal[0] +
      st.principalInertia[1] * wPrincipal[1] * wPrincipal[1] +
      st.principalInertia[2] * wPrincipal[2] * wPrincipal[2]);

  const pe = st.mass * gMag * st.worldCom[1];
  const total = keTrans + keRot + pe;
  return Number.isFinite(total) ? total : Number.NaN;
}

/**
 * Computes the angular alignment error (in radians) between the joint's local axis
 * transformed by bodyA and bodyB orientations. Returns NaN if non-finite.
 */
function computeAxisAlignmentErrorRad(
  rotA: BodyState['rotation'],
  rotB: BodyState['rotation'],
  localAxis: Vec3,
): number {
  if (!isQuatFinite(rotA) || !isQuatFinite(rotB)) return Number.NaN;
  const axA = quatRotateVec3(rotA, localAxis);
  const axB = quatRotateVec3(rotB, localAxis);
  const dotRaw = vec3Dot(axA, axB);
  if (!Number.isFinite(dotRaw)) return Number.NaN;
  const clamped = Math.max(-1, Math.min(1, dotRaw));
  const err = Math.acos(clamped);
  return Number.isFinite(err) ? err : Number.NaN;
}

/**
 * Runs the 20-joint articulated pendulum chain stability test at 240 Hz for 3.0 s.
 * Audits anchor error, axis error, speeds, limits, and total mechanical energy on
 * EVERY internal substep with strict finiteness enforcement.
 */
export function run20JointChainStability(
  config: ChainStabilityConfig = {},
): ChainStabilityResult {
  const linkCount = config.linkCount ?? 20;
  const linkLengthM = config.linkLengthM ?? 0.25;
  const linkMassKg = config.linkMassKg ?? 0.25;
  const durationSec = config.durationSec ?? 3.0;
  const substepDt = config.substepDt ?? DEFAULT_P0_ENGINE_CONFIG.substepDt;
  const numSolverIterations = config.numSolverIterations ?? 8;
  const jointLimitsRad = config.jointLimitsRad ?? null;
  const initialOrientation = config.initialOrientation ?? 'horizontal';
  const initialSwingVelMps = config.initialSwingVelMps ?? 0;

  const totalSubsteps = Math.round(durationSec / substepDt);
  const gMag = Math.abs(DEFAULT_P0_ENGINE_CONFIG.gravity[1]);
  const rootY = linkCount * linkLengthM + 1.0; // 6.0 m for 20 x 0.25 m links
  const linkWidth = 0.04;
  const linkHeight = 0.04;
  const isVertical = initialOrientation === 'vertical';
  const linkI = isVertical
    ? boxInertia(linkMassKg, linkHeight, linkLengthM, linkWidth)
    : boxInertia(linkMassKg, linkLengthM, linkWidth, linkHeight);
  const jointAxis: Vec3 = [0, 0, 1];

  const t0 = nowMs();
  const adapter = new RapierPhysicsAdapter({
    gravity: [0, -gMag, 0],
    substepDt,
    numSolverIterations,
    numInternalPgsIterations: DEFAULT_P0_ENGINE_CONFIG.numInternalPgsIterations,
  });

  try {
    adapter.createBody({
      id: 'root_anchor',
      type: 'fixed',
      translation: [0, rootY, 0],
    });

    const linkIds: string[] = [];
    const jointIds: string[] = [];

    for (let i = 0; i < linkCount; i++) {
      const id = `link_${i}`;
      linkIds.push(id);
      const translation: Vec3 = isVertical
        ? [0, rootY - (i + 0.5) * linkLengthM, 0]
        : [(i + 0.5) * linkLengthM, rootY, 0];
      const linvel: Vec3 = isVertical && initialSwingVelMps !== 0
        ? [initialSwingVelMps * ((i + 0.5) / linkCount), 0, 0]
        : [0, 0, 0];

      adapter.createBody({
        id,
        type: 'dynamic',
        translation,
        linvel,
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
        explicitMassProperties: {
          mass: linkMassKg,
          centerOfMass: [0, 0, 0],
          principalAngularInertia: [linkI[0], linkI[4], linkI[8]],
          angularInertiaLocalFrame: [0, 0, 0, 1],
        },
      });
      adapter.createCollider({
        id: `col_${i}`,
        bodyId: id,
        shape: {
          kind: 'box',
          halfExtents: isVertical
            ? [linkHeight * 0.5, linkLengthM * 0.5, linkWidth * 0.5]
            : [linkLengthM * 0.5, linkHeight * 0.5, linkWidth * 0.5],
        },
        frictionMu: 0.35,
        density: 0,
      });

      const jointId = `joint_${i}`;
      jointIds.push(jointId);
      const anchorA: Vec3 =
        i === 0
          ? [0, 0, 0]
          : isVertical
            ? [0, -linkLengthM * 0.5, 0]
            : [linkLengthM * 0.5, 0, 0];
      const anchorB: Vec3 = isVertical ? [0, linkLengthM * 0.5, 0] : [-linkLengthM * 0.5, 0, 0];
      adapter.createJoint({
        id: jointId,
        kind: 'revolute',
        bodyA: i === 0 ? 'root_anchor' : `link_${i - 1}`,
        bodyB: id,
        anchorA,
        anchorB,
        axisA: jointAxis,
        axisB: jointAxis,
        limits: jointLimitsRad,
        contactsEnabled: false,
      });
    }

    // Preallocate state buffers
    const rootState = createEmptyBodyState();
    const linkStates: BodyState[] = linkIds.map(() => createEmptyBodyState());
    const jointState = createEmptyJointState();

    // Compute initial mechanical energy E0 and available gravitational PE
    let allFinite = true;
    let initialEnergyJ = 0;
    let availablePotentialEnergyJ = 0;
    adapter.getBodyState('root_anchor', rootState);
    if (!isBodyStateFinite(rootState)) allFinite = false;

    for (let i = 0; i < linkCount; i++) {
      adapter.getBodyState(linkIds[i]!, linkStates[i]!);
      const e = computeBodyMechanicalEnergy(linkStates[i]!, gMag);
      if (!Number.isFinite(e)) {
        allFinite = false;
      } else {
        initialEnergyJ += e;
      }
      // Drop distance from horizontal to straight down for link i is (i + 0.5) * L
      availablePotentialEnergyJ += linkMassKg * gMag * (i + 0.5) * linkLengthM;
    }

    let maxAnchorErrorM = 0;
    let maxAxisErrorRad = 0;
    let maxLimitViolationRad = 0;
    let maxLinearSpeedMps = 0;
    let maxAngularSpeedRadps = 0;
    let minEnergyJ = initialEnergyJ;
    let maxEnergyJ = initialEnergyJ;
    let finalEnergyJ = initialEnergyJ;
    let maxEnergyGainJ = 0;
    let maxAbsEnergyDriftJ = 0;
    let auditedSubsteps = 0;

    for (let step = 1; step <= totalSubsteps; step++) {
      adapter.stepSubstep();
      auditedSubsteps++;

      adapter.getBodyState('root_anchor', rootState);
      if (!isBodyStateFinite(rootState)) {
        allFinite = false;
      }

      let stepEnergyJ = 0;
      let stepEnergyFinite = true;

      for (let i = 0; i < linkCount; i++) {
        const st = linkStates[i]!;
        adapter.getBodyState(linkIds[i]!, st);
        if (!isBodyStateFinite(st)) {
          allFinite = false;
          stepEnergyFinite = false;
          continue;
        }

        const vMag = vec3Norm(st.linvel);
        const wMag = vec3Norm(st.angvel);
        if (!Number.isFinite(vMag) || !Number.isFinite(wMag)) {
          allFinite = false;
        } else {
          if (vMag > maxLinearSpeedMps) maxLinearSpeedMps = vMag;
          if (wMag > maxAngularSpeedRadps) maxAngularSpeedRadps = wMag;
        }

        const eBody = computeBodyMechanicalEnergy(st, gMag);
        if (!Number.isFinite(eBody)) {
          allFinite = false;
          stepEnergyFinite = false;
        } else {
          stepEnergyJ += eBody;
        }
      }

      if (stepEnergyFinite && Number.isFinite(stepEnergyJ)) {
        finalEnergyJ = stepEnergyJ;
        if (stepEnergyJ < minEnergyJ) minEnergyJ = stepEnergyJ;
        if (stepEnergyJ > maxEnergyJ) maxEnergyJ = stepEnergyJ;
        const drift = stepEnergyJ - initialEnergyJ;
        if (drift > maxEnergyGainJ) maxEnergyGainJ = drift;
        const absDrift = Math.abs(drift);
        if (absDrift > maxAbsEnergyDriftJ) maxAbsEnergyDriftJ = absDrift;
      } else {
        allFinite = false;
        finalEnergyJ = Number.NaN;
      }

      for (let i = 0; i < linkCount; i++) {
        adapter.getJointState(jointIds[i]!, jointState);
        if (!isJointStateFinite(jointState)) {
          allFinite = false;
          continue;
        }

        if (jointState.anchorError > maxAnchorErrorM) {
          maxAnchorErrorM = jointState.anchorError;
        }

        const parentState = i === 0 ? rootState : linkStates[i - 1]!;
        const childState = linkStates[i]!;
        const axisErr = computeAxisAlignmentErrorRad(
          parentState.rotation,
          childState.rotation,
          jointAxis,
        );
        if (!Number.isFinite(axisErr)) {
          allFinite = false;
        } else if (axisErr > maxAxisErrorRad) {
          maxAxisErrorRad = axisErr;
        }

        if (jointLimitsRad !== null) {
          const [limMin, limMax] = jointLimitsRad;
          const viol = Math.max(0, limMin - jointState.position, jointState.position - limMax);
          if (!Number.isFinite(viol)) {
            allFinite = false;
          } else if (viol > maxLimitViolationRad) {
            maxLimitViolationRad = viol;
          }
        }
      }
    }

    const maxEnergyGainRatio =
      availablePotentialEnergyJ > 0 && Number.isFinite(maxEnergyGainJ)
        ? maxEnergyGainJ / availablePotentialEnergyJ
        : Number.NaN;

    const exploded =
      !allFinite ||
      maxAnchorErrorM > 0.5 ||
      maxLinearSpeedMps > 100 ||
      maxAngularSpeedRadps > 500;

    const failureReasons: string[] = [];
    if (!allFinite) failureReasons.push('Non-finite body, joint, or energy state detected');
    if (exploded) failureReasons.push('Chain simulation exploded');
    if (maxAnchorErrorM > 0.05) {
      failureReasons.push(`maxAnchorErrorM=${maxAnchorErrorM.toFixed(5)} > 0.05 m`);
    }
    if (maxAxisErrorRad > 0.05) {
      failureReasons.push(`maxAxisErrorRad=${maxAxisErrorRad.toFixed(5)} > 0.05 rad`);
    }
    if (maxEnergyGainRatio > 0.05 || !Number.isFinite(maxEnergyGainRatio)) {
      failureReasons.push(
        `maxEnergyGainRatio=${Number.isFinite(maxEnergyGainRatio) ? maxEnergyGainRatio.toFixed(5) : 'NaN'} > 0.05`,
      );
    }
    if (jointLimitsRad !== null && maxLimitViolationRad > 0.05) {
      failureReasons.push(`maxLimitViolationRad=${maxLimitViolationRad.toFixed(5)} > 0.05 rad`);
    }

    return {
      linkCount,
      numSolverIterations,
      substepDt,
      substepsExecuted: totalSubsteps,
      auditedSubsteps,
      simulatedSeconds: totalSubsteps * substepDt,
      wallTimeMs: nowMs() - t0,
      allFinite,
      exploded,
      maxAnchorErrorM,
      maxAxisErrorRad,
      maxLimitViolationRad,
      maxLinearSpeedMps,
      maxAngularSpeedRadps,
      initialEnergyJ,
      availablePotentialEnergyJ,
      finalEnergyJ,
      minEnergyJ,
      maxEnergyJ,
      maxEnergyGainJ,
      maxEnergyGainRatio,
      maxAbsEnergyDriftJ,
      passed: failureReasons.length === 0,
      failureReasons,
    };
  } finally {
    adapter.dispose();
  }
}

/**
 * Verifies revolute hinge joint limits on both upper and lower stops at 240 Hz,
 * auditing every substep with strict finiteness checks.
 */
export function runHingeLimitSubtest(
  numSolverIterations: number = DEFAULT_P0_ENGINE_CONFIG.numSolverIterations,
): HingeLimitSubtestResult {
  const limitMinRad = -Math.PI / 3;
  const limitMaxRad = Math.PI / 3;
  const axis: Vec3 = [0, 0, 1];
  const armLen = 0.4;
  const armMass = 1.0;
  const armI = boxInertia(armMass, armLen, 0.05, 0.05);

  const adapter = new RapierPhysicsAdapter({
    gravity: [0, 0, 0],
    substepDt: DEFAULT_P0_ENGINE_CONFIG.substepDt,
    numSolverIterations,
  });

  try {
    adapter.createBody({ id: 'base', type: 'fixed', translation: [0, 0, 0] });
    adapter.createBody({
      id: 'arm',
      type: 'dynamic',
      translation: [armLen * 0.5, 0, 0],
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
      explicitMassProperties: {
        mass: armMass,
        centerOfMass: [0, 0, 0],
        principalAngularInertia: [armI[0], armI[4], armI[8]],
        angularInertiaLocalFrame: [0, 0, 0, 1],
      },
    });
    adapter.createCollider({
      id: 'arm_col',
      bodyId: 'arm',
      shape: { kind: 'box', halfExtents: [armLen * 0.5, 0.025, 0.025] },
      frictionMu: 0.35,
      density: 0,
    });
    adapter.createJoint({
      id: 'hinge',
      kind: 'revolute',
      bodyA: 'base',
      bodyB: 'arm',
      anchorA: [0, 0, 0],
      anchorB: [-armLen * 0.5, 0, 0],
      axisA: axis,
      axisB: axis,
      limits: [limitMinRad, limitMaxRad],
      contactsEnabled: false,
    });

    const baseSt = createEmptyBodyState();
    const armSt = createEmptyBodyState();
    const js = createEmptyJointState();

    let allFinite = true;
    let minAngleRad = 0;
    let maxAngleRad = 0;
    let maxLimitViolationRad = 0;
    let maxAnchorErrorM = 0;
    let maxAxisErrorRad = 0;

    const upperSteps = 240; // 1.0 s +torque
    const lowerSteps = 360; // 1.5 s -torque
    const totalSteps = upperSteps + lowerSteps;

    for (let step = 1; step <= totalSteps; step++) {
      adapter.clearForcesAndTorques();
      const torque = step <= upperSteps ? 1.5 : -1.5;
      adapter.applyEqualOppositeTorquePair({ jointId: 'hinge', torque });
      adapter.stepSubstep();

      adapter.getBodyState('base', baseSt);
      adapter.getBodyState('arm', armSt);
      adapter.getJointState('hinge', js);

      if (!isBodyStateFinite(baseSt) || !isBodyStateFinite(armSt) || !isJointStateFinite(js)) {
        allFinite = false;
        continue;
      }

      if (js.position < minAngleRad) minAngleRad = js.position;
      if (js.position > maxAngleRad) maxAngleRad = js.position;
      if (js.anchorError > maxAnchorErrorM) maxAnchorErrorM = js.anchorError;

      const viol = Math.max(0, limitMinRad - js.position, js.position - limitMaxRad);
      if (!Number.isFinite(viol)) {
        allFinite = false;
      } else if (viol > maxLimitViolationRad) {
        maxLimitViolationRad = viol;
      }

      const axErr = computeAxisAlignmentErrorRad(baseSt.rotation, armSt.rotation, axis);
      if (!Number.isFinite(axErr)) {
        allFinite = false;
      } else if (axErr > maxAxisErrorRad) {
        maxAxisErrorRad = axErr;
      }
    }

    const upperStopEngaged = maxAngleRad >= limitMaxRad - 0.05;
    const lowerStopEngaged = minAngleRad <= limitMinRad + 0.05;
    const passed =
      allFinite &&
      upperStopEngaged &&
      lowerStopEngaged &&
      maxLimitViolationRad <= 0.03 &&
      maxAnchorErrorM <= 0.002 &&
      maxAxisErrorRad <= 0.01;

    return {
      limitMinRad,
      limitMaxRad,
      substepsExecuted: totalSteps,
      allFinite,
      minAngleRad,
      maxAngleRad,
      maxLimitViolationRad,
      maxAnchorErrorM,
      maxAxisErrorRad,
      upperStopEngaged,
      lowerStopEngaged,
      passed,
    };
  } finally {
    adapter.dispose();
  }
}

/**
 * Verifies prismatic slider joint limits on both upper and lower stops at 240 Hz,
 * auditing every substep with strict finiteness checks.
 */
export function runSliderLimitSubtest(
  numSolverIterations: number = DEFAULT_P0_ENGINE_CONFIG.numSolverIterations,
): SliderLimitSubtestResult {
  const limitMinM = -0.06;
  const limitMaxM = 0.06;
  const axis: Vec3 = [1, 0, 0];
  const mass = 1.0;
  const inertia = boxInertia(mass, 0.12, 0.12, 0.12);

  const adapter = new RapierPhysicsAdapter({
    gravity: [0, 0, 0],
    substepDt: DEFAULT_P0_ENGINE_CONFIG.substepDt,
    numSolverIterations,
  });

  try {
    adapter.createBody({ id: 'rail', type: 'fixed', translation: [0, 0, 0] });
    adapter.createBody({
      id: 'carriage',
      type: 'dynamic',
      translation: [0, 0, 0],
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
      explicitMassProperties: {
        mass,
        centerOfMass: [0, 0, 0],
        principalAngularInertia: [inertia[0], inertia[4], inertia[8]],
        angularInertiaLocalFrame: [0, 0, 0, 1],
      },
    });
    adapter.createCollider({
      id: 'car_col',
      bodyId: 'carriage',
      shape: { kind: 'box', halfExtents: [0.06, 0.06, 0.06] },
      frictionMu: 0.35,
      density: 0,
    });
    adapter.createJoint({
      id: 'slider',
      kind: 'prismatic',
      bodyA: 'rail',
      bodyB: 'carriage',
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
      axis,
      limits: [limitMinM, limitMaxM],
      contactsEnabled: false,
    });

    const railSt = createEmptyBodyState();
    const carSt = createEmptyBodyState();
    const js = createEmptyJointState();

    let allFinite = true;
    let minPositionM = 0;
    let maxPositionM = 0;
    let maxLimitViolationM = 0;
    let maxLateralErrorM = 0;
    let maxAxisErrorRad = 0;

    const upperSteps = 180; // 0.75 s +force
    const lowerSteps = 240; // 1.0 s -force
    const totalSteps = upperSteps + lowerSteps;

    for (let step = 1; step <= totalSteps; step++) {
      adapter.clearForcesAndTorques();
      const fx = step <= upperSteps ? 15.0 : -15.0;
      adapter.addForce('carriage', [fx, 0, 0]);
      adapter.stepSubstep();

      adapter.getBodyState('rail', railSt);
      adapter.getBodyState('carriage', carSt);
      adapter.getJointState('slider', js);

      if (!isBodyStateFinite(railSt) || !isBodyStateFinite(carSt) || !isJointStateFinite(js)) {
        allFinite = false;
        continue;
      }

      if (js.position < minPositionM) minPositionM = js.position;
      if (js.position > maxPositionM) maxPositionM = js.position;
      if (js.anchorError > maxLateralErrorM) maxLateralErrorM = js.anchorError;

      const viol = Math.max(0, limitMinM - js.position, js.position - limitMaxM);
      if (!Number.isFinite(viol)) {
        allFinite = false;
      } else if (viol > maxLimitViolationM) {
        maxLimitViolationM = viol;
      }

      const axErr = computeAxisAlignmentErrorRad(railSt.rotation, carSt.rotation, axis);
      if (!Number.isFinite(axErr)) {
        allFinite = false;
      } else if (axErr > maxAxisErrorRad) {
        maxAxisErrorRad = axErr;
      }
    }

    const upperStopEngaged = maxPositionM >= limitMaxM - 0.005;
    const lowerStopEngaged = minPositionM <= limitMinM + 0.005;
    const passed =
      allFinite &&
      upperStopEngaged &&
      lowerStopEngaged &&
      maxLimitViolationM <= 0.003 &&
      maxLateralErrorM <= 0.002 &&
      maxAxisErrorRad <= 0.01;

    return {
      limitMinM,
      limitMaxM,
      substepsExecuted: totalSteps,
      allFinite,
      minPositionM,
      maxPositionM,
      maxLimitViolationM,
      maxLateralErrorM,
      maxAxisErrorRad,
      upperStopEngaged,
      lowerStopEngaged,
      passed,
    };
  } finally {
    adapter.dispose();
  }
}

/**
 * Executes the full PH06 20-joint chain stability sweep across solver iterations {4, 8, 16}
 * plus hinge and slider joint-limit subtests.
 */
export function runPh06JointsStability(
  solverIterationsList: readonly number[] = [4, 8, 16],
): Ph06JointsStabilityReport {
  const iterations = solverIterationsList.includes(8)
    ? [...solverIterationsList]
    : [...solverIterationsList, 8];

  const chainByIterations = iterations.map((numSolverIterations) =>
    run20JointChainStability({
      linkCount: 20,
      durationSec: 3.0,
      substepDt: DEFAULT_P0_ENGINE_CONFIG.substepDt,
      numSolverIterations,
    }),
  );

  const mandatoryIter8 = chainByIterations.find((r) => r.numSolverIterations === 8)!;
  const hingeLimits = runHingeLimitSubtest(8);
  const sliderLimits = runSliderLimitSubtest(8);

  return {
    chainByIterations,
    mandatoryIter8,
    hingeLimits,
    sliderLimits,
    mandatoryPass: mandatoryIter8.passed && hingeLimits.passed && sliderLimits.passed,
  };
}
