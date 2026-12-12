import {
  DEFAULT_P0_WORLD_CONFIG,
  RapierPhysicsAdapter,
  type GateOutcome,
  type PhysicsWorldConfig,
  type Vec3,
} from '@forge-arena/physics-rapier';

interface CollisionCaseParams {
  readonly restitution: number;
  readonly m1: number;
  readonly m2: number;
  readonly p1: Vec3;
  readonly p2: Vec3;
  readonly v1: Vec3;
  readonly v2: Vec3;
  readonly radius?: number;
  readonly shape1Kind?: 'sphere' | 'box';
  readonly shape2Kind?: 'sphere' | 'box';
  readonly steps?: number;
}

interface CollisionCaseResult {
  readonly pBefore: Vec3;
  readonly pAfter: Vec3;
  readonly momentumAbsErr: number;
  readonly momentumNormErr: number;
  readonly v1After: Vec3;
  readonly v2After: Vec3;
  readonly w1After: Vec3;
  readonly w2After: Vec3;
  readonly keBefore: number;
  readonly keAfter: number;
  readonly measuredRestitution: number | null;
  readonly manifoldRestitution: number | null;
  readonly allFinite: boolean;
}

const RESTITUTION_TOL = 0.005;
const ELASTIC_KE_REL_TOL = 0.01;

function norm3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function isVec3Finite(v: Vec3): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

function runIsolatedCollisionCase(params: CollisionCaseParams): CollisionCaseResult {
  const {
    restitution,
    m1,
    m2,
    p1,
    p2,
    v1,
    v2,
    radius = 0.1,
    shape1Kind = 'sphere',
    shape2Kind = 'sphere',
    steps = 60,
  } = params;

  const config: PhysicsWorldConfig = {
    ...DEFAULT_P0_WORLD_CONFIG,
    gravity: [0, 0, 0],
    substepDt: 1 / 240,
    canSleepDefault: false,
    restitutionDefault: restitution,
    frictionCombineRule: 'multiply',
    restitutionCombineRule: 'average',
  };

  const adapter = new RapierPhysicsAdapter(config);
  try {
    const side = 2 * radius;
    const i1 =
      shape1Kind === 'box' ? (m1 / 6) * side * side : 0.4 * m1 * radius * radius;
    const i2 =
      shape2Kind === 'box' ? (m2 / 6) * side * side : 0.4 * m2 * radius * radius;
    const shape1 =
      shape1Kind === 'box'
        ? ({ kind: 'box', halfExtents: [radius, radius, radius] } as const)
        : ({ kind: 'sphere', radius } as const);
    const shape2 =
      shape2Kind === 'box'
        ? ({ kind: 'box', halfExtents: [radius, radius, radius] } as const)
        : ({ kind: 'sphere', radius } as const);

    adapter.createBody({
      id: 'b1',
      kind: 'dynamic',
      pose: { p: p1, q: [0, 0, 0, 1] },
      linvel: v1,
      angvel: [0, 0, 0],
      massProperties: {
        massKg: m1,
        localCom: [0, 0, 0],
        principalInertia: [i1, i1, i1],
        principalFrame: [0, 0, 0, 1],
      },
      canSleep: false,
      linearDamping: 0,
      angularDamping: 0,
    });

    adapter.createCollider({
      id: 'c1',
      bodyId: 'b1',
      shape: shape1,
      materialFrictionMu: 0,
      restitution,
      restitutionCombineRuleOverride: 'average',
      density: 0,
    });

    adapter.createBody({
      id: 'b2',
      kind: 'dynamic',
      pose: { p: p2, q: [0, 0, 0, 1] },
      linvel: v2,
      angvel: [0, 0, 0],
      massProperties: {
        massKg: m2,
        localCom: [0, 0, 0],
        principalInertia: [i2, i2, i2],
        principalFrame: [0, 0, 0, 1],
      },
      canSleep: false,
      linearDamping: 0,
      angularDamping: 0,
    });

    adapter.createCollider({
      id: 'c2',
      bodyId: 'b2',
      shape: shape2,
      materialFrictionMu: 0,
      restitution,
      restitutionCombineRuleOverride: 'average',
      density: 0,
    });

    const pBefore: Vec3 = [
      m1 * v1[0] + m2 * v2[0],
      m1 * v1[1] + m2 * v2[1],
      m1 * v1[2] + m2 * v2[2],
    ];
    const keBefore = 0.5 * m1 * (norm3(v1) ** 2) + 0.5 * m2 * (norm3(v2) ** 2);
    const momDenom = Math.max(m1 * norm3(v1) + m2 * norm3(v2), 1e-6);

    let manifoldRestitution: number | null = null;
    const dt = config.substepDt;

    for (let step = 1; step <= steps; step++) {
      adapter.step(dt);
      if (manifoldRestitution === null) {
        const contacts = adapter.getActiveContacts();
        for (const c of contacts) {
          if (
            (c.colliderA === 'c1' && c.colliderB === 'c2') ||
            (c.colliderA === 'c2' && c.colliderB === 'c1')
          ) {
            manifoldRestitution = c.restitution;
            break;
          }
        }
      }
    }

    const s1 = adapter.getBodyState('b1');
    const s2 = adapter.getBodyState('b2');

    const allFinite =
      isVec3Finite(s1.pose.p) &&
      isVec3Finite(s2.pose.p) &&
      isVec3Finite(s1.linvel) &&
      isVec3Finite(s2.linvel) &&
      isVec3Finite(s1.angvel) &&
      isVec3Finite(s2.angvel);

    const pAfter: Vec3 = [
      m1 * s1.linvel[0] + m2 * s2.linvel[0],
      m1 * s1.linvel[1] + m2 * s2.linvel[1],
      m1 * s1.linvel[2] + m2 * s2.linvel[2],
    ];

    const dp: Vec3 = [
      pAfter[0] - pBefore[0],
      pAfter[1] - pBefore[1],
      pAfter[2] - pBefore[2],
    ];
    const momentumAbsErr = norm3(dp);
    const momentumNormErr = momentumAbsErr / momDenom;

    const keAfter =
      0.5 * m1 * (norm3(s1.linvel) ** 2) +
      0.5 * m2 * (norm3(s2.linvel) ** 2) +
      0.5 * i1 * (norm3(s1.angvel) ** 2) +
      0.5 * i2 * (norm3(s2.angvel) ** 2);

    const relBeforeX = v1[0] - v2[0];
    const relAfterX = s1.linvel[0] - s2.linvel[0];
    const measuredRestitution =
      Math.abs(relBeforeX) > 1e-9 ? -relAfterX / relBeforeX : null;

    return {
      pBefore,
      pAfter,
      momentumAbsErr,
      momentumNormErr,
      v1After: s1.linvel,
      v2After: s2.linvel,
      w1After: s1.angvel,
      w2After: s2.angvel,
      keBefore,
      keAfter,
      measuredRestitution,
      manifoldRestitution,
      allFinite,
    };
  } finally {
    adapter.dispose();
  }
}

/**
 * PH05: Isolated 2-body collision test (Spec 6.3 & 14.2 PH05).
 * 5 subcases:
 *  (A) Inelastic e=0.05 asymmetric masses
 *  (B) Inelastic e=0.05 zero initial total momentum
 *  (C) Elastic e=1.0 separate fixture (with kinetic energy conservation <= 1%)
 *  (D) Resting contact (absolute momentum error <= 1e-8 kg·m/s)
 *  (E) Frictionless oblique sphere-vs-box-face collision (single contact point, exact ±X normal, zero lever arm)
 */
export function runPh05IsolatedCollision(): GateOutcome {
  const t0 = performance.now();
  const metrics: Record<string, number | string | boolean | null> = {};
  const failures: string[] = [];

  // Case A: Inelastic e=0.05, asymmetric masses (m1=2, m2=1, v1=+2, v2=-1)
  const eComp = 0.05;
  const caseA = runIsolatedCollisionCase({
    restitution: eComp,
    m1: 2.0,
    m2: 1.0,
    p1: [-0.2, 0, 0],
    p2: [0.2, 0, 0],
    v1: [2.0, 0, 0],
    v2: [-1.0, 0, 0],
  });
  const v1ThA = (2.0 * 2.0 + 1.0 * -1.0 - 1.0 * eComp * (2.0 - -1.0)) / 3.0;
  const v2ThA = (2.0 * 2.0 + 1.0 * -1.0 + 2.0 * eComp * (2.0 - -1.0)) / 3.0;
  const passA =
    caseA.allFinite &&
    caseA.momentumNormErr <= 0.01 &&
    Math.abs(caseA.v1After[0] - v1ThA) <= 0.01 &&
    Math.abs(caseA.v2After[0] - v2ThA) <= 0.01 &&
    caseA.measuredRestitution !== null &&
    Math.abs(caseA.measuredRestitution - eComp) <= RESTITUTION_TOL;
  if (!passA) {
    failures.push(
      `Case A failed (pNormErr=${caseA.momentumNormErr.toExponential(3)}, eMeas=${String(caseA.measuredRestitution)}, v1=${caseA.v1After[0].toFixed(4)} vs ${v1ThA.toFixed(4)})`,
    );
  }
  metrics.caseA_momentum_norm_err = caseA.momentumNormErr;
  metrics.caseA_e_measured = caseA.measuredRestitution;
  metrics.caseA_manifold_restitution = caseA.manifoldRestitution;
  metrics.caseA_v1_after_x = caseA.v1After[0];
  metrics.caseA_v2_after_x = caseA.v2After[0];
  metrics.caseA_v1_theory_x = v1ThA;
  metrics.caseA_v2_theory_x = v2ThA;
  metrics.caseA_pass = passA;

  // Case B: Inelastic e=0.05, zero initial total momentum (m1=2, v1=+1.5; m2=1, v2=-3.0)
  const caseB = runIsolatedCollisionCase({
    restitution: eComp,
    m1: 2.0,
    m2: 1.0,
    p1: [-0.25, 0, 0],
    p2: [0.25, 0, 0],
    v1: [1.5, 0, 0],
    v2: [-3.0, 0, 0],
  });
  const passB =
    caseB.allFinite &&
    caseB.momentumNormErr <= 0.01 &&
    caseB.measuredRestitution !== null &&
    Math.abs(caseB.measuredRestitution - eComp) <= RESTITUTION_TOL;
  if (!passB) {
    failures.push(
      `Case B failed (pNormErr=${caseB.momentumNormErr.toExponential(3)}, eMeas=${String(caseB.measuredRestitution)})`,
    );
  }
  metrics.caseB_momentum_norm_err = caseB.momentumNormErr;
  metrics.caseB_e_measured = caseB.measuredRestitution;
  metrics.caseB_pass = passB;

  // Case C: Elastic e=1.0 separate fixture (m1=2, v1=+1.5; m2=1, v2=-3.0, zero initial momentum)
  const caseC = runIsolatedCollisionCase({
    restitution: 1.0,
    m1: 2.0,
    m2: 1.0,
    p1: [-0.25, 0, 0],
    p2: [0.25, 0, 0],
    v1: [1.5, 0, 0],
    v2: [-3.0, 0, 0],
  });
  const keRelErrC =
    caseC.keBefore > 0 ? Math.abs(caseC.keAfter - caseC.keBefore) / caseC.keBefore : 0;
  const passC =
    caseC.allFinite &&
    caseC.momentumNormErr <= 0.01 &&
    caseC.measuredRestitution !== null &&
    Math.abs(caseC.measuredRestitution - 1.0) <= RESTITUTION_TOL &&
    keRelErrC <= ELASTIC_KE_REL_TOL;
  if (!passC) {
    failures.push(
      `Case C (elastic e=1) failed (pNormErr=${caseC.momentumNormErr.toExponential(3)}, eMeas=${String(caseC.measuredRestitution)}, keRelErr=${keRelErrC.toExponential(3)})`,
    );
  }
  metrics.caseC_momentum_norm_err = caseC.momentumNormErr;
  metrics.caseC_e_measured = caseC.measuredRestitution;
  metrics.caseC_manifold_restitution = caseC.manifoldRestitution;
  metrics.caseC_ke_rel_err = keRelErrC;
  metrics.caseC_pass = passC;

  // Case D: Resting contact (zero initial velocity, absolute momentum error <= 1e-8 kg·m/s)
  const caseD = runIsolatedCollisionCase({
    restitution: eComp,
    m1: 1.0,
    m2: 1.0,
    p1: [-0.1, 0, 0],
    p2: [0.1, 0, 0],
    v1: [0, 0, 0],
    v2: [0, 0, 0],
  });
  const passD = caseD.allFinite && caseD.momentumAbsErr <= 1e-8;
  if (!passD) {
    failures.push(
      `Case D (resting) failed (pAbsErr=${caseD.momentumAbsErr.toExponential(3)} > 1e-8)`,
    );
  }
  metrics.caseD_momentum_abs_err = caseD.momentumAbsErr;
  metrics.caseD_pass = passD;

  // Case E: Frictionless oblique collision using a sphere (b1) against the flat -X face of
  // an axis-aligned cube (b2) with exact center alignment (z1 = z2 = 0) at impact.
  // A sphere-vs-box-face contact produces a single contact point with strictly [±1, 0, 0]
  // normal (avoiding 4-corner PGS asymmetry) and zero lever arm through both COMs.
  // Initial gap is 0.010 m (< normalizedPredictionDistance 0.02 m) and closes by
  // 3.0 / 240 = 0.0125 m on step 1 while relative tangential velocity is 1.5 m/s along Z.
  const v1zE = 1.0;
  const v2zE = -0.5;
  const caseE = runIsolatedCollisionCase({
    restitution: eComp,
    m1: 2.0,
    m2: 1.0,
    p1: [-0.105, 0, 0],
    p2: [0.105, 0, 0],
    v1: [2.0, 0, v1zE],
    v2: [-1.0, 0, v2zE],
    shape1Kind: 'sphere',
    shape2Kind: 'box',
  });
  const tangentErr1 = Math.abs(caseE.v1After[2] - v1zE);
  const tangentErr2 = Math.abs(caseE.v2After[2] - v2zE);
  const maxSpinE = Math.max(norm3(caseE.w1After), norm3(caseE.w2After));
  const passE =
    caseE.allFinite &&
    caseE.momentumNormErr <= 0.01 &&
    caseE.measuredRestitution !== null &&
    Math.abs(caseE.measuredRestitution - eComp) <= RESTITUTION_TOL &&
    tangentErr1 <= 1e-3 &&
    tangentErr2 <= 1e-3 &&
    maxSpinE <= 1e-3;
  if (!passE) {
    failures.push(
      `Case E (frictionless oblique) failed (pNormErr=${caseE.momentumNormErr.toExponential(3)}, eMeas=${String(caseE.measuredRestitution)}, tanErr1=${tangentErr1.toExponential(3)}, tanErr2=${tangentErr2.toExponential(3)}, maxSpin=${maxSpinE.toExponential(3)})`,
    );
  }
  metrics.caseE_momentum_norm_err = caseE.momentumNormErr;
  metrics.caseE_e_measured = caseE.measuredRestitution;
  metrics.caseE_tangent_vel_err_1 = tangentErr1;
  metrics.caseE_tangent_vel_err_2 = tangentErr2;
  metrics.caseE_max_spin_rads = maxSpinE;
  metrics.caseE_pass = passE;

  const durationMs = performance.now() - t0;

  return {
    id: 'PH05',
    name: 'Isolated Two-Body Collision (Inelastic, Elastic, Resting, Frictionless)',
    category: 'physics_gate',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    durationMs,
    metrics,
    notes:
      failures.length === 0
        ? 'All 5 isolated collision subcases (A-E) satisfied momentum conservation, restitution (<=0.005), and elastic KE (<=1%) bounds.'
        : failures.join('; '),
  };
}
