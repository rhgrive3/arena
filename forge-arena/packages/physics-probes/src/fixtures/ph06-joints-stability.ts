/**
 * PH06: Hinge & prismatic (slider) joint constraints and 20-joint chain stability (Spec 14.2).
 * - Hinge under normal gravity + BOTH lower (-pi/3) and upper (+pi/3) limit stops with sustained torque:
 *     anchor error <= 2 mm (0.002 m), limit violation <= 0.02 rad.
 * - Prismatic (S1-compatible [-0.06, +0.06] m) under gravity lateral shear + +/-20 N axial load:
 *     lateral error <= 2 mm, limit violation <= 2 mm, axis/rotation error <= 0.02 rad.
 * - 20-joint serial hinge chain (3.0 s @ 240 Hz):
 *     finite state, maxAnchorErrM <= 0.01 m, maxEnergyJ <= initialEnergyJ + 0.5 J,
 *     plus solverIterations=4/8/16 sensitivity metrics.
 */

import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type GateOutcome,
} from '@forge-arena/physics-rapier';
import { boxInertia, quatIdentity, vec3Dot, vec3NormSq, type Vec3 } from '@forge-arena/math';

const SUBSTEP_DT = 1 / 240;
const GRAVITY = 9.80665;
const MAX_ANCHOR_ERR_M = 0.002; // 2 mm
const MAX_ANGLE_VIOLATION_RAD = 0.02; // 0.02 rad
const MAX_SLIDER_LIMIT_VIOLATION_M = 0.002; // 2 mm
const CHAIN_MAX_ANCHOR_ERR_M = 0.01; // 10 mm tightened bound for 20-link chain
const CHAIN_MAX_AXIS_ERR_RAD = 0.02;
const CHAIN_MAX_ENERGY_INCREASE_J = 0.5;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function runHingeSubtest(): {
  maxAnchorErrM: number;
  maxAxisErrRad: number;
  maxLimitViolationRad: number;
  minPosRad: number;
  maxPosRad: number;
  lowerLimitEngaged: boolean;
  upperLimitEngaged: boolean;
  pass: boolean;
} {
  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    substepDt: SUBSTEP_DT,
    canSleepDefault: false,
  });

  try {
    const m = 2.0;
    const I = boxInertia(m, [0.5, 0.06, 0.06]);
    adapter.createBody({
      id: 'base',
      kind: 'fixed',
      pose: { p: [0, 2.0, 0], q: quatIdentity() },
    });
    adapter.createBody({
      id: 'arm',
      kind: 'dynamic',
      pose: { p: [0.25, 2.0, 0], q: quatIdentity() },
      massProperties: {
        massKg: m,
        localCom: [0, 0, 0],
        principalInertia: [I[0], I[1], I[2]],
        principalFrame: quatIdentity(),
      },
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
    });

    const limitRad = Math.PI / 3;
    adapter.createJoint({
      id: 'hinge0',
      kind: 'hinge',
      bodyA: 'base',
      bodyB: 'arm',
      anchorA: [0, 0, 0],
      anchorB: [-0.25, 0, 0],
      axisA: [0, 0, 1],
      axisB: [0, 0, 1],
      limits: [-limitRad, limitRad],
      contactsEnabled: false,
    });

    let maxAnchorErrM = 0;
    let maxAxisErrRad = 0;
    let maxLimitViolationRad = 0;
    let minPosRad = Number.POSITIVE_INFINITY;
    let maxPosRad = Number.NEGATIVE_INFINITY;

    const record = (): void => {
      const js = adapter.getJointState('hinge0');
      if (js.anchorErrorM > maxAnchorErrM) maxAnchorErrM = js.anchorErrorM;
      if (js.axisErrorRad > maxAxisErrRad) maxAxisErrRad = js.axisErrorRad;
      if (js.limitViolation > maxLimitViolationRad) maxLimitViolationRad = js.limitViolation;
      if (js.position < minPosRad) minPosRad = js.position;
      if (js.position > maxPosRad) maxPosRad = js.position;
    };

    // Phase 1: 2.0 s swing under gravity into -pi/3 lower stop
    for (let i = 0; i < 480; i++) {
      adapter.step(SUBSTEP_DT);
      record();
    }

    // Phase 2: 0.5 s sustained -5 N·m torque pressing against -pi/3 lower limit
    for (let i = 0; i < 120; i++) {
      adapter.resetAllUserForcesAndTorques();
      adapter.applyEqualOppositeTorquePair('base', 'arm', [0, 0, -5.0]);
      adapter.step(SUBSTEP_DT);
      record();
    }

    // Phase 3: 1.0 s sustained +12 N·m torque overcoming gravity (~4.9 N·m) and pressing against +pi/3 upper limit
    for (let i = 0; i < 240; i++) {
      adapter.resetAllUserForcesAndTorques();
      adapter.applyEqualOppositeTorquePair('base', 'arm', [0, 0, 12.0]);
      adapter.step(SUBSTEP_DT);
      record();
    }

    const lowerLimitEngaged = minPosRad <= -limitRad + 0.05;
    const upperLimitEngaged = maxPosRad >= limitRad - 0.05;

    const pass =
      Number.isFinite(maxAnchorErrM) &&
      Number.isFinite(maxAxisErrRad) &&
      Number.isFinite(maxLimitViolationRad) &&
      lowerLimitEngaged &&
      upperLimitEngaged &&
      maxAnchorErrM <= MAX_ANCHOR_ERR_M &&
      maxAxisErrRad <= MAX_ANGLE_VIOLATION_RAD &&
      maxLimitViolationRad <= MAX_ANGLE_VIOLATION_RAD;

    return {
      maxAnchorErrM,
      maxAxisErrRad,
      maxLimitViolationRad,
      minPosRad,
      maxPosRad,
      lowerLimitEngaged,
      upperLimitEngaged,
      pass,
    };
  } finally {
    adapter.dispose();
  }
}

function runSliderSubtest(): {
  maxLateralErrM: number;
  maxAxisErrRad: number;
  maxLimitViolationM: number;
  minPosM: number;
  maxPosM: number;
  pass: boolean;
} {
  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    substepDt: SUBSTEP_DT,
    canSleepDefault: false,
  });

  try {
    const m = 2.0;
    const I = boxInertia(m, [0.1, 0.1, 0.1]);
    adapter.createBody({
      id: 'rail',
      kind: 'fixed',
      pose: { p: [0, 2.0, 0], q: quatIdentity() },
    });
    adapter.createBody({
      id: 'sled',
      kind: 'dynamic',
      pose: { p: [0, 2.0, 0], q: quatIdentity() },
      massProperties: {
        massKg: m,
        localCom: [0, 0, 0],
        principalInertia: [I[0], I[1], I[2]],
        principalFrame: quatIdentity(),
      },
      linearDamping: 0,
      angularDamping: 0,
      canSleep: false,
    });

    adapter.createJoint({
      id: 'slider0',
      kind: 'slider',
      bodyA: 'rail',
      bodyB: 'sled',
      anchorA: [0, 0, 0],
      anchorB: [0, 0, 0],
      axisA: [1, 0, 0],
      axisB: [1, 0, 0],
      limits: [-0.06, 0.06],
      contactsEnabled: false,
    });

    let maxLateralErrM = 0;
    let maxAxisErrRad = 0;
    let maxLimitViolationM = 0;
    let minPosM = Number.POSITIVE_INFINITY;
    let maxPosM = Number.NEGATIVE_INFINITY;

    // Phase 1: +20 N axial push + gravity lateral shear for 1.0 s
    for (let i = 0; i < 240; i++) {
      adapter.resetAllUserForcesAndTorques();
      const sled = adapter.getBodyState('sled');
      adapter.applyEqualOppositeForceAtPoints('rail', [0, 2.0, 0], 'sled', sled.worldCom, [20, 0, 0]);
      adapter.step(SUBSTEP_DT);
      const js = adapter.getJointState('slider0');
      if (js.anchorErrorM > maxLateralErrM) maxLateralErrM = js.anchorErrorM;
      if (js.axisErrorRad > maxAxisErrRad) maxAxisErrRad = js.axisErrorRad;
      if (js.limitViolation > maxLimitViolationM) maxLimitViolationM = js.limitViolation;
      if (js.position < minPosM) minPosM = js.position;
      if (js.position > maxPosM) maxPosM = js.position;
    }

    // Phase 2: -20 N axial push + gravity lateral shear for 1.0 s
    for (let i = 0; i < 240; i++) {
      adapter.resetAllUserForcesAndTorques();
      const sled = adapter.getBodyState('sled');
      adapter.applyEqualOppositeForceAtPoints('rail', [0, 2.0, 0], 'sled', sled.worldCom, [-20, 0, 0]);
      adapter.step(SUBSTEP_DT);
      const js = adapter.getJointState('slider0');
      if (js.anchorErrorM > maxLateralErrM) maxLateralErrM = js.anchorErrorM;
      if (js.axisErrorRad > maxAxisErrRad) maxAxisErrRad = js.axisErrorRad;
      if (js.limitViolation > maxLimitViolationM) maxLimitViolationM = js.limitViolation;
      if (js.position < minPosM) minPosM = js.position;
      if (js.position > maxPosM) maxPosM = js.position;
    }

    const pass =
      Number.isFinite(maxLateralErrM) &&
      Number.isFinite(maxAxisErrRad) &&
      Number.isFinite(maxLimitViolationM) &&
      maxLateralErrM <= MAX_ANCHOR_ERR_M &&
      maxAxisErrRad <= MAX_ANGLE_VIOLATION_RAD &&
      maxLimitViolationM <= MAX_SLIDER_LIMIT_VIOLATION_M &&
      maxPosM > 0.05 &&
      minPosM < -0.05;

    return { maxLateralErrM, maxAxisErrRad, maxLimitViolationM, minPosM, maxPosM, pass };
  } finally {
    adapter.dispose();
  }
}

interface ChainRunResult {
  readonly solverIterations: number;
  readonly internalPgsIterations: number;
  readonly allFinite: boolean;
  readonly maxAnchorErrM: number;
  readonly maxAxisErrRad: number;
  readonly initialEnergyJ: number;
  readonly maxEnergyJ: number;
  readonly finalEnergyJ: number;
  readonly noDivergence: boolean;
}

function run20JointChain(solverIterations: number, internalPgsIterations: number): ChainRunResult {
  const adapter = new RapierPhysicsAdapter({
    ...DEFAULT_P0_WORLD_CONFIG,
    substepDt: SUBSTEP_DT,
    solverIterations,
    internalPgsIterations,
    canSleepDefault: false,
  });

  try {
    const linkCount = 20;
    const linkLen = 0.2;
    const linkMass = 0.5;
    const I = boxInertia(linkMass, [linkLen, 0.04, 0.04]);

    adapter.createBody({
      id: 'chain_anchor',
      kind: 'fixed',
      pose: { p: [0, 5.0, 0], q: quatIdentity() },
    });

    const linkIds: string[] = [];
    const jointIds: string[] = [];

    for (let i = 0; i < linkCount; i++) {
      const id = `link_${String(i).padStart(2, '0')}`;
      linkIds.push(id);
      adapter.createBody({
        id,
        kind: 'dynamic',
        pose: { p: [(i + 0.5) * linkLen, 5.0, 0], q: quatIdentity() },
        massProperties: {
          massKg: linkMass,
          localCom: [0, 0, 0],
          principalInertia: [I[0], I[1], I[2]],
          principalFrame: quatIdentity(),
        },
        linearDamping: 0,
        angularDamping: 0,
        canSleep: false,
      });

      const jid = `chain_j_${String(i).padStart(2, '0')}`;
      jointIds.push(jid);
      adapter.createJoint({
        id: jid,
        kind: 'hinge',
        bodyA: i === 0 ? 'chain_anchor' : linkIds[i - 1]!,
        bodyB: id,
        anchorA: i === 0 ? [0, 0, 0] : [0.5 * linkLen, 0, 0],
        anchorB: [-0.5 * linkLen, 0, 0],
        axisA: [0, 0, 1],
        axisB: [0, 0, 1],
        limits: null,
        contactsEnabled: false,
      });
    }

    const computeMechanicalEnergy = (): number => {
      let total = 0;
      for (const id of linkIds) {
        const st = adapter.getBodyState(id);
        const v2 = vec3NormSq(st.linvel);
        const w = st.angvel;
        const Iw: Vec3 = [
          st.worldInertia[0] * w[0] + st.worldInertia[3] * w[1] + st.worldInertia[4] * w[2],
          st.worldInertia[3] * w[0] + st.worldInertia[1] * w[1] + st.worldInertia[5] * w[2],
          st.worldInertia[4] * w[0] + st.worldInertia[5] * w[1] + st.worldInertia[2] * w[2],
        ];
        const rotKe = 0.5 * vec3Dot(w, Iw);
        const linKe = 0.5 * st.massKg * v2;
        const pe = st.massKg * GRAVITY * st.worldCom[1];
        total += linKe + rotKe + pe;
      }
      return total;
    };

    const initialEnergyJ = computeMechanicalEnergy();
    let maxEnergyJ = initialEnergyJ;
    let maxAnchorErrM = 0;
    let maxAxisErrRad = 0;
    let allFinite = true;

    // 3.0 s @ 240 Hz = 720 substeps
    for (let step = 0; step < 720; step++) {
      adapter.step(SUBSTEP_DT);
      for (const jid of jointIds) {
        const js = adapter.getJointState(jid);
        if (!Number.isFinite(js.anchorErrorM) || !Number.isFinite(js.axisErrorRad)) {
          allFinite = false;
        }
        if (js.anchorErrorM > maxAnchorErrM) maxAnchorErrM = js.anchorErrorM;
        if (js.axisErrorRad > maxAxisErrRad) maxAxisErrRad = js.axisErrorRad;
      }
      if ((step + 1) % 24 === 0) {
        const e = computeMechanicalEnergy();
        if (!Number.isFinite(e)) allFinite = false;
        if (e > maxEnergyJ) maxEnergyJ = e;
      }
    }

    const finalEnergyJ = computeMechanicalEnergy();
    if (!Number.isFinite(finalEnergyJ)) allFinite = false;

    const noDivergence =
      allFinite &&
      initialEnergyJ > 0 &&
      maxEnergyJ <= initialEnergyJ + CHAIN_MAX_ENERGY_INCREASE_J &&
      maxAnchorErrM <= CHAIN_MAX_ANCHOR_ERR_M &&
      maxAxisErrRad <= CHAIN_MAX_AXIS_ERR_RAD;

    return {
      solverIterations,
      internalPgsIterations,
      allFinite,
      maxAnchorErrM,
      maxAxisErrRad,
      initialEnergyJ,
      maxEnergyJ,
      finalEnergyJ,
      noDivergence,
    };
  } finally {
    adapter.dispose();
  }
}

export function runPh06JointsStability(): GateOutcome {
  const t0 = nowMs();

  const hinge = runHingeSubtest();
  const slider = runSliderSubtest();
  const chainIter4 = run20JointChain(4, 1);
  const chainIter8 = run20JointChain(8, 1);
  const chainIter16 = run20JointChain(16, 1);

  const pass = hinge.pass && slider.pass && chainIter8.noDivergence;

  return {
    id: 'PH06',
    name: 'Hinge/slider constraints (<=2mm / <=0.02rad) & 20-joint chain stability',
    category: 'physics_gate',
    status: pass ? 'PASS' : 'FAIL',
    durationMs: nowMs() - t0,
    metrics: {
      hingeMaxAnchorErrM: hinge.maxAnchorErrM,
      hingeMaxAxisErrRad: hinge.maxAxisErrRad,
      hingeMaxLimitViolationRad: hinge.maxLimitViolationRad,
      hingeMinPosRad: hinge.minPosRad,
      hingeMaxPosRad: hinge.maxPosRad,
      hingeLowerLimitEngaged: hinge.lowerLimitEngaged,
      hingeUpperLimitEngaged: hinge.upperLimitEngaged,
      hingePass: hinge.pass,
      sliderMaxLateralErrM: slider.maxLateralErrM,
      sliderMaxAxisErrRad: slider.maxAxisErrRad,
      sliderMaxLimitViolationM: slider.maxLimitViolationM,
      sliderMinPosM: slider.minPosM,
      sliderMaxPosM: slider.maxPosM,
      sliderPass: slider.pass,
      chain20Iter4MaxAnchorErrM: chainIter4.maxAnchorErrM,
      chain20Iter8MaxAnchorErrM: chainIter8.maxAnchorErrM,
      chain20Iter8MaxAxisErrRad: chainIter8.maxAxisErrRad,
      chain20Iter8InitialEnergyJ: chainIter8.initialEnergyJ,
      chain20Iter8MaxEnergyJ: chainIter8.maxEnergyJ,
      chain20Iter8FinalEnergyJ: chainIter8.finalEnergyJ,
      chain20Iter8Stable: chainIter8.noDivergence,
      chain20Iter16MaxAnchorErrM: chainIter16.maxAnchorErrM,
    },
    notes: pass
      ? 'Hinge (both -pi/3 and +pi/3 stops) and S1-range slider met 2mm/0.02rad bounds; 20-joint chain met tightened <=10mm / +0.5J stability bounds.'
      : 'PH06 gate failed; inspect hinge/slider residuals or 20-joint chain stability.',
  };
}
