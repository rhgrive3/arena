import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type CombineRule,
  type GateOutcome,
  type PhysicsWorldConfig,
  type Quat,
  type Vec3,
} from '@forge-arena/physics-rapier';

const GRAVITY_Y = 9.80665;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

const MATERIAL_MU = {
  rubber: 0.95,
  wet: 0.35,
  asphalt: 0.85,
  polymer: 0.30,
} as const;

interface SlopePairSpec {
  readonly key: string;
  readonly blockMaterial: keyof typeof MATERIAL_MU;
  readonly slopeMaterial: keyof typeof MATERIAL_MU;
}

const REQUIRED_PAIRS: readonly SlopePairSpec[] = [
  { key: 'rubber_wet', blockMaterial: 'rubber', slopeMaterial: 'wet' },
  { key: 'rubber_asphalt', blockMaterial: 'rubber', slopeMaterial: 'asphalt' },
  { key: 'polymer_wet', blockMaterial: 'polymer', slopeMaterial: 'wet' },
];

interface SlopeTrialResult {
  readonly thetaDeg: number;
  readonly finalDispAlongSlopeM: number;
  readonly finalVelAlongSlopeMs: number;
  readonly steadyAccelMs2: number;
  readonly measuredFriction: number | null;
  readonly frictionSamplesCount: number;
  readonly frictionMin: number | null;
  readonly frictionMax: number | null;
  readonly frictionSpread: number;
  readonly allFinite: boolean;
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function isVec3Finite(v: Vec3): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

function runSingleSlopeTrial(params: {
  readonly thetaRad: number;
  readonly blockMu: number;
  readonly slopeMu: number;
  readonly combineRuleOverride?: CombineRule;
  readonly useRawFrictionOverride?: boolean;
  readonly durationSec?: number;
}): SlopeTrialResult {
  const {
    thetaRad,
    blockMu,
    slopeMu,
    combineRuleOverride,
    useRawFrictionOverride = false,
    durationSec = 2.0,
  } = params;

  const config: PhysicsWorldConfig = {
    ...DEFAULT_P0_WORLD_CONFIG,
    gravity: [0, -GRAVITY_Y, 0],
    substepDt: 1 / 240,
    canSleepDefault: false,
    restitutionDefault: 0.05,
    frictionCombineRule: 'multiply',
    restitutionCombineRule: 'average',
  };

  const adapter = new RapierPhysicsAdapter(config);
  try {
    // Rotate slope around local +X by -theta so:
    // outward normal n = (0, cos(theta), -sin(theta))
    // downslope tangent t = (0, -sin(theta), -cos(theta))
    const halfAngle = -thetaRad * 0.5;
    const slopeQuat: Quat = [Math.sin(halfAngle), 0, 0, Math.cos(halfAngle)];
    const normal: Vec3 = [0, Math.cos(thetaRad), -Math.sin(thetaRad)];
    const tangent: Vec3 = [0, -Math.sin(thetaRad), -Math.cos(thetaRad)];

    const slopeHalfThickness = 0.1;
    const blockHx = 0.2;
    const blockHy = 0.04; // width/height = 0.40/0.08 = 5.0 >> tan(45deg), prevents toppling
    const blockHz = 0.2;
    const blockMass = 2.0;

    // Exact solid box principal inertia (Spec 5 #5)
    const lx = blockHx * 2;
    const ly = blockHy * 2;
    const lz = blockHz * 2;
    const ix = (blockMass / 12) * (ly * ly + lz * lz);
    const iy = (blockMass / 12) * (lx * lx + lz * lz);
    const iz = (blockMass / 12) * (lx * lx + ly * ly);

    adapter.createBody({
      id: 'slope',
      kind: 'fixed',
      pose: { p: [0, 0, 0], q: slopeQuat },
    });

    adapter.createCollider({
      id: 'slope_col',
      bodyId: 'slope',
      shape: { kind: 'box', halfExtents: [2.0, slopeHalfThickness, 6.0] },
      materialFrictionMu: slopeMu,
      rawFrictionOverride: useRawFrictionOverride ? slopeMu : undefined,
      frictionCombineRuleOverride: combineRuleOverride,
      restitution: 0.05,
    });

    const centerOffset = slopeHalfThickness + blockHy;
    const p0: Vec3 = [
      normal[0] * centerOffset,
      normal[1] * centerOffset,
      normal[2] * centerOffset,
    ];

    adapter.createBody({
      id: 'block',
      kind: 'dynamic',
      pose: { p: p0, q: slopeQuat },
      massProperties: {
        massKg: blockMass,
        localCom: [0, 0, 0],
        principalInertia: [ix, iy, iz],
        principalFrame: [0, 0, 0, 1],
      },
      canSleep: false,
      linearDamping: 0,
      angularDamping: 0,
    });

    adapter.createCollider({
      id: 'block_col',
      bodyId: 'block',
      shape: { kind: 'box', halfExtents: [blockHx, blockHy, blockHz] },
      materialFrictionMu: blockMu,
      rawFrictionOverride: useRawFrictionOverride ? blockMu : undefined,
      frictionCombineRuleOverride: combineRuleOverride,
      restitution: 0.05,
      density: 0,
    });

    const dt = config.substepDt;
    const totalSteps = Math.round(durationSec / dt);
    const sampleStepStart = Math.round(0.5 / dt);
    const frictionSampleSteps = new Set<number>([
      4,
      Math.round(totalSteps * 0.25),
      Math.round(totalSteps * 0.5),
      Math.round(totalSteps * 0.75),
      totalSteps,
    ]);

    const frictionSamples: number[] = [];
    let velAtSampleStart = 0;
    let allFinite = true;

    for (let step = 1; step <= totalSteps; step++) {
      adapter.step(dt);

      if (frictionSampleSteps.has(step)) {
        const contacts = adapter.getActiveContacts();
        for (const c of contacts) {
          if (
            (c.colliderA === 'block_col' && c.colliderB === 'slope_col') ||
            (c.colliderA === 'slope_col' && c.colliderB === 'block_col')
          ) {
            frictionSamples.push(c.friction);
            break;
          }
        }
      }

      if (step === sampleStepStart) {
        const s = adapter.getBodyState('block');
        velAtSampleStart = dot3(s.linvel, tangent);
      }
    }

    const finalState = adapter.getBodyState('block');
    if (!isVec3Finite(finalState.pose.p) || !isVec3Finite(finalState.linvel)) {
      allFinite = false;
    }

    const dp: Vec3 = [
      finalState.pose.p[0] - p0[0],
      finalState.pose.p[1] - p0[1],
      finalState.pose.p[2] - p0[2],
    ];
    const finalDispAlongSlopeM = dot3(dp, tangent);
    const finalVelAlongSlopeMs = dot3(finalState.linvel, tangent);
    const sampleSpanSec = (totalSteps - sampleStepStart) * dt;
    const steadyAccelMs2 =
      sampleSpanSec > 0 ? (finalVelAlongSlopeMs - velAtSampleStart) / sampleSpanSec : 0;

    let frictionMin: number | null = null;
    let frictionMax: number | null = null;
    let measuredFriction: number | null = null;
    let frictionSpread = Number.POSITIVE_INFINITY;
    if (frictionSamples.length > 0) {
      frictionMin = Math.min(...frictionSamples);
      frictionMax = Math.max(...frictionSamples);
      measuredFriction =
        frictionSamples.reduce((acc, v) => acc + v, 0) / frictionSamples.length;
      frictionSpread = frictionMax - frictionMin;
    }

    return {
      thetaDeg: thetaRad * RAD_TO_DEG,
      finalDispAlongSlopeM,
      finalVelAlongSlopeMs,
      steadyAccelMs2,
      measuredFriction,
      frictionSamplesCount: frictionSamples.length,
      frictionMin,
      frictionMax,
      frictionSpread,
      allFinite,
    };
  } finally {
    adapter.dispose();
  }
}

/**
 * PH04: Coulomb friction slope test (Spec 6.3 & 14.2 PH04).
 * - Tests 3 material pairs: rubber×wet (3.05° difference vs arithmetic mean), rubber×asphalt, polymer×wet.
 * - Verifies static hold at atan(sqrt(muA*muB)) - 2° and kinetic slide at atan(sqrt(muA*muB)) + 2°.
 * - Verifies manifold.friction() matches geometric mean consistently across multiple steps and records mu_k_eff.
 * - Negative test: mixed/Average combine rule on rubber×wet produces detectable friction & slide discrepancy.
 */
export function runPh04FrictionSlope(): GateOutcome {
  const t0 = performance.now();
  const metrics: Record<string, number | string | boolean | null> = {};
  const failures: string[] = [];

  for (const pair of REQUIRED_PAIRS) {
    const muA = MATERIAL_MU[pair.blockMaterial];
    const muB = MATERIAL_MU[pair.slopeMaterial];
    const muGeo = Math.sqrt(muA * muB);
    const thetaCritRad = Math.atan(muGeo);
    const thetaHoldRad = thetaCritRad - 2.0 * DEG_TO_RAD;
    const thetaSlideRad = thetaCritRad + 2.0 * DEG_TO_RAD;

    const hold = runSingleSlopeTrial({
      thetaRad: thetaHoldRad,
      blockMu: muA,
      slopeMu: muB,
    });

    const slide = runSingleSlopeTrial({
      thetaRad: thetaSlideRad,
      blockMu: muA,
      slopeMu: muB,
    });

    const aTheory =
      GRAVITY_Y * (Math.sin(thetaSlideRad) - muGeo * Math.cos(thetaSlideRad));
    const accelRelErr =
      aTheory > 0 ? Math.abs(slide.steadyAccelMs2 - aTheory) / aTheory : Number.POSITIVE_INFINITY;
    const muKEff =
      Math.tan(thetaSlideRad) -
      slide.steadyAccelMs2 / (GRAVITY_Y * Math.cos(thetaSlideRad));

    const holdFrictionMaxErr =
      hold.frictionMin !== null && hold.frictionMax !== null
        ? Math.max(Math.abs(hold.frictionMin - muGeo), Math.abs(hold.frictionMax - muGeo))
        : Number.POSITIVE_INFINITY;
    const slideFrictionMaxErr =
      slide.frictionMin !== null && slide.frictionMax !== null
        ? Math.max(Math.abs(slide.frictionMin - muGeo), Math.abs(slide.frictionMax - muGeo))
        : Number.POSITIVE_INFINITY;
    const frictionRead = hold.measuredFriction ?? slide.measuredFriction;
    const frictionErr = Math.max(holdFrictionMaxErr, slideFrictionMaxErr);

    const holdPass =
      hold.allFinite &&
      Math.abs(hold.finalDispAlongSlopeM) <= 0.01 &&
      Math.abs(hold.finalVelAlongSlopeMs) <= 0.02;

    const slidePass =
      slide.allFinite &&
      slide.finalDispAlongSlopeM > 0.05 &&
      slide.steadyAccelMs2 > 0 &&
      accelRelErr <= 0.25 &&
      Math.abs(muKEff - muGeo) <= 0.03;

    const frictionMatchPass =
      hold.frictionSamplesCount >= 3 &&
      slide.frictionSamplesCount >= 3 &&
      hold.frictionSpread <= 1e-5 &&
      slide.frictionSpread <= 1e-5 &&
      frictionErr <= 1e-4;

    if (!holdPass) {
      failures.push(
        `${pair.key}: hold failed at ${hold.thetaDeg.toFixed(2)}deg (disp=${hold.finalDispAlongSlopeM.toFixed(5)}m, vel=${hold.finalVelAlongSlopeMs.toFixed(5)}m/s)`,
      );
    }
    if (!slidePass) {
      failures.push(
        `${pair.key}: slide failed at ${slide.thetaDeg.toFixed(2)}deg (disp=${slide.finalDispAlongSlopeM.toFixed(4)}m, aMeas=${slide.steadyAccelMs2.toFixed(4)}, aTh=${aTheory.toFixed(4)}, relErr=${accelRelErr.toFixed(4)}, muKEff=${muKEff.toFixed(4)})`,
      );
    }
    if (!frictionMatchPass) {
      failures.push(
        `${pair.key}: manifold friction mismatch/inconsistency (got=${String(frictionRead)}, expected=${muGeo.toFixed(6)}, holdN=${hold.frictionSamplesCount}, slideN=${slide.frictionSamplesCount}, maxErr=${frictionErr.toExponential(3)})`,
      );
    }

    const p = pair.key;
    metrics[`${p}_mu_geo`] = muGeo;
    metrics[`${p}_theta_crit_deg`] = thetaCritRad * RAD_TO_DEG;
    metrics[`${p}_manifold_friction`] = frictionRead;
    metrics[`${p}_manifold_friction_err`] = Number.isFinite(frictionErr) ? frictionErr : null;
    metrics[`${p}_manifold_friction_samples`] = hold.frictionSamplesCount + slide.frictionSamplesCount;
    metrics[`${p}_manifold_friction_spread`] = Math.max(hold.frictionSpread, slide.frictionSpread);
    metrics[`${p}_hold_disp_m`] = hold.finalDispAlongSlopeM;
    metrics[`${p}_hold_vel_ms`] = hold.finalVelAlongSlopeMs;
    metrics[`${p}_slide_disp_m`] = slide.finalDispAlongSlopeM;
    metrics[`${p}_slide_accel_ms2`] = slide.steadyAccelMs2;
    metrics[`${p}_slide_accel_theory_ms2`] = aTheory;
    metrics[`${p}_slide_accel_rel_err`] = accelRelErr;
    metrics[`${p}_mu_k_eff`] = muKEff;
    metrics[`${p}_pass`] = holdPass && slidePass && frictionMatchPass;
  }

  // Negative test: Average combine rule residual on rubber×wet (mu_avg = 0.65, theta_crit_avg = 33.024° vs geo 29.969°, diff = 3.055°)
  // Evaluated at theta_geo + 2° (= 31.969°): geometric mean slides, but Average rule wrongly holds!
  const rwMuGeo = Math.sqrt(MATERIAL_MU.rubber * MATERIAL_MU.wet);
  const rwMuAvg = 0.5 * (MATERIAL_MU.rubber + MATERIAL_MU.wet);
  const negThetaRad = Math.atan(rwMuGeo) + 2.0 * DEG_TO_RAD;
  const negTrial = runSingleSlopeTrial({
    thetaRad: negThetaRad,
    blockMu: MATERIAL_MU.rubber,
    slopeMu: MATERIAL_MU.wet,
    combineRuleOverride: 'average',
    useRawFrictionOverride: true,
  });

  const negFrictionDriftDetected =
    negTrial.frictionSamplesCount >= 3 &&
    negTrial.frictionSpread <= 1e-5 &&
    negTrial.measuredFriction !== null &&
    Math.abs(negTrial.measuredFriction - rwMuAvg) <= 1e-4 &&
    Math.abs(negTrial.measuredFriction - rwMuGeo) > 0.05;
  const negWronglyHeld =
    negTrial.allFinite &&
    Math.abs(negTrial.finalDispAlongSlopeM) <= 0.01 &&
    Math.abs(negTrial.finalVelAlongSlopeMs) <= 0.02;
  const negativeCheckPass = negFrictionDriftDetected && negWronglyHeld;

  if (!negativeCheckPass) {
    failures.push(
      `negative_average_rule: failed to detect rubber×wet Average combine drift (fric=${String(negTrial.measuredFriction)}, n=${negTrial.frictionSamplesCount}, disp=${negTrial.finalDispAlongSlopeM.toFixed(5)}m)`,
    );
  }

  metrics.neg_avg_theta_deg = negThetaRad * RAD_TO_DEG;
  metrics.neg_avg_expected_mu = rwMuAvg;
  metrics.neg_avg_measured_friction = negTrial.measuredFriction;
  metrics.neg_avg_disp_m = negTrial.finalDispAlongSlopeM;
  metrics.neg_avg_vel_ms = negTrial.finalVelAlongSlopeMs;
  metrics.neg_avg_drift_detected = negativeCheckPass;

  const durationMs = performance.now() - t0;

  return {
    id: 'PH04',
    name: 'Coulomb Friction Slope & Combine Rule Verification',
    category: 'physics_gate',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    durationMs,
    metrics,
    notes:
      failures.length === 0
        ? 'All 3 material pairs passed atan(sqrt(muA*muB))±2° hold/slide bounds (|mu_k_eff-mu_geo|<=0.03, accel relErr<=25%, multi-step manifold friction consistent); Average-rule negative check detected 3.05° critical-angle drift on rubber×wet.'
        : failures.join('; '),
  };
}
