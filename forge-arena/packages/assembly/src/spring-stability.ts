/**
 * Explicit spring-damper 6-DOF effective mass and numerical stability validator.
 * Compliant with FORGE ARENA Design Spec v1.3 Section 6.3.
 *
 * Evaluates:
 *   1 / m_eff = 1/m_a + 1/m_b + (r_a x n)^T I_a^-1 (r_a x n) + (r_b x n)^T I_b^-1 (r_b x n)
 * and the conservative all-pose / all-stroke upper bound using:
 *   maxInvPrincipalInertia * maxLeverLength^2
 * verifying:
 *   dt * sqrt(k / m_eff) <= 0.25   and   c * dt / m_eff <= 0.5   (dt = 1/240 s).
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node built-ins, or wall-clock time.
 */

import {
  InertiaNumericalError,
  invertMat3,
  mat3MulVec3,
  normalizeZero,
  vec3Cross,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  type ReadonlyVec3,
} from '@forge-arena/math';

import {
  SPRING_STABILITY_SPEC,
  type MovableJointIR,
  type RigidBodyIR,
  type ValidationError,
} from './types';

export interface SpringStabilityEvaluation {
  readonly jointId: string;
  readonly k: number;
  readonly c: number;
  readonly dt: number;
  /** Exact initial-pose 6-DOF inverse effective mass (1/kg). */
  readonly invEffectiveMassInitial: number;
  /** Exact initial-pose 6-DOF effective mass (kg). */
  readonly effectiveMassInitialKg: number;
  /** Conservative all-pose / all-stroke inverse effective mass upper bound (1/kg). */
  readonly invEffectiveMassConservative: number;
  /** Conservative 6-DOF effective mass lower bound (kg). */
  readonly effectiveMassConservativeKg: number;
  /** dt * sqrt(k / m_eff_conservative). Must be <= 0.25. */
  readonly stiffnessRatio: number;
  /** c * dt / m_eff_conservative. Must be <= 0.5. */
  readonly dampingRatio: number;
  readonly stable: boolean;
}

export interface SpringStabilityResult {
  readonly ok: boolean;
  readonly evaluations: readonly SpringStabilityEvaluation[];
  readonly errors: readonly ValidationError[];
}

/**
 * Evaluate 6-DOF effective mass (both initial-pose exact and conservative all-pose/stroke bound)
 * and explicit integration stability bounds for a single spring-equipped slider joint.
 */
export function evaluateSpringStability(
  joint: Pick<
    MovableJointIR,
    'jointId' | 'anchorA' | 'anchorB' | 'worldAxis' | 'spring'
  >,
  bodyA: Pick<RigidBodyIR, 'bodyId' | 'massKg' | 'inertiaTensor' | 'principalInertia'>,
  bodyB: Pick<RigidBodyIR, 'bodyId' | 'massKg' | 'inertiaTensor' | 'principalInertia'>,
  dt: number = SPRING_STABILITY_SPEC.defaultSubstepDtS,
): SpringStabilityEvaluation {
  if (!Number.isFinite(dt) || dt <= 0) throw new RangeError('Spring timestep must be positive and finite');
  if (!Number.isFinite(bodyA.massKg) || !(bodyA.massKg > 0)) {
    throw new RangeError(
      `Body "${bodyA.bodyId}" massKg must be positive finite, got ${bodyA.massKg}`,
    );
  }
  if (!Number.isFinite(bodyB.massKg) || !(bodyB.massKg > 0)) {
    throw new RangeError(
      `Body "${bodyB.bodyId}" massKg must be positive finite, got ${bodyB.massKg}`,
    );
  }

  const minPrincipalA = Math.min(
    bodyA.principalInertia[0],
    bodyA.principalInertia[1],
    bodyA.principalInertia[2],
  );
  const minPrincipalB = Math.min(
    bodyB.principalInertia[0],
    bodyB.principalInertia[1],
    bodyB.principalInertia[2],
  );
  if (!Number.isFinite(minPrincipalA) || !(minPrincipalA > 0)) {
    throw new RangeError(
      `Body "${bodyA.bodyId}" minPrincipal inertia must be positive finite, got ${minPrincipalA}`,
    );
  }
  if (!Number.isFinite(minPrincipalB) || !(minPrincipalB > 0)) {
    throw new RangeError(
      `Body "${bodyB.bodyId}" minPrincipal inertia must be positive finite, got ${minPrincipalB}`,
    );
  }

  const spring = joint.spring;
  const k = spring ? spring.k : 0;
  const c = spring ? spring.c : 0;

  const axisNorm = vec3Norm(joint.worldAxis);
  const n: ReadonlyVec3 =
    axisNorm > 0 ? vec3Scale(joint.worldAxis, 1 / axisNorm) : [1, 0, 0];

  // anchorA and anchorB in MovableJointIR are already r_a = anchorWorldA - comA, r_b = anchorWorldB - comB
  const rA = joint.anchorA;
  const rB = joint.anchorB;

  const invIa = invertMat3(bodyA.inertiaTensor);
  const invIb = invertMat3(bodyB.inertiaTensor);

  const rxnA = vec3Cross(rA, n);
  const rxnB = vec3Cross(rB, n);

  const rotTermAInitial = Math.max(0, vec3Dot(rxnA, mat3MulVec3(invIa, rxnA)));
  const rotTermBInitial = Math.max(0, vec3Dot(rxnB, mat3MulVec3(invIb, rxnB)));

  const invLinear = 1 / bodyA.massKg + 1 / bodyB.massKg;
  const invEffectiveMassInitial = normalizeZero(
    invLinear + rotTermAInitial + rotTermBInitial,
  );
  const effectiveMassInitialKg = normalizeZero(1 / invEffectiveMassInitial);

  // Conservative all-pose / all-stroke bound:
  // max_{||n||=1} (r x n)^T I^-1 (r x n) <= (1 / I_min) * ||r||^2
  const leverA = vec3Norm(rA);
  const leverB = vec3Norm(rB);

  const rotTermABound = (leverA * leverA) / minPrincipalA;
  const rotTermBBound = (leverB * leverB) / minPrincipalB;

  const invEffectiveMassConservative = normalizeZero(
    invLinear +
      Math.max(rotTermAInitial, rotTermABound) +
      Math.max(rotTermBInitial, rotTermBBound),
  );
  const effectiveMassConservativeKg = normalizeZero(
    1 / invEffectiveMassConservative,
  );

  const stiffnessRatio = normalizeZero(
    k > 0 ? dt * Math.sqrt(k / effectiveMassConservativeKg) : 0,
  );
  const dampingRatio = normalizeZero(
    c > 0 ? (c * dt) / effectiveMassConservativeKg : 0,
  );

  const stable =
    Number.isFinite(stiffnessRatio) &&
    Number.isFinite(dampingRatio) &&
    stiffnessRatio <= SPRING_STABILITY_SPEC.maxStiffnessRatio &&
    dampingRatio <= SPRING_STABILITY_SPEC.maxDampingRatio;

  return {
    jointId: joint.jointId,
    k,
    c,
    dt,
    invEffectiveMassInitial,
    effectiveMassInitialKg,
    invEffectiveMassConservative,
    effectiveMassConservativeKg,
    stiffnessRatio,
    dampingRatio,
    stable,
  };
}

/**
 * Validate explicit spring stability across all movable slider joints in an assembly.
 */
export function validateSpringStability(
  bodies: readonly RigidBodyIR[],
  movableJoints: readonly MovableJointIR[],
  dt: number = SPRING_STABILITY_SPEC.defaultSubstepDtS,
): SpringStabilityResult {
  const bodyMap = new Map<string, RigidBodyIR>();
  for (const body of bodies) {
    bodyMap.set(body.bodyId, body);
  }

  const evaluations: SpringStabilityEvaluation[] = [];
  const errors: ValidationError[] = [];

  for (let i = 0; i < movableJoints.length; i++) {
    const joint = movableJoints[i]!;
    if (joint.kind !== 'slider' || joint.spring === null) {
      continue;
    }

    const bodyA = bodyMap.get(joint.bodyA);
    const bodyB = bodyMap.get(joint.bodyB);
    if (!bodyA || !bodyB) {
      continue;
    }

    const jointIndex = joint.jointIndex ?? i;
    const diagnosticPath = `/joints/${jointIndex}/spring`;

    let evalRes: SpringStabilityEvaluation;
    try {
      evalRes = evaluateSpringStability(joint, bodyA, bodyB, dt);
    } catch (err) {
      const msg =
        err instanceof InertiaNumericalError || err instanceof Error
          ? err.message
          : String(err);
      errors.push({
        code: 'SPRING_UNSTABLE',
        path: diagnosticPath,
        message: `Spring stability evaluation failed for slider "${joint.jointId}": ${msg}`,
        details: { jointId: joint.jointId, jointIndex },
      });
      continue;
    }

    evaluations.push(evalRes);

    if (!evalRes.stable) {
      errors.push({
        code: 'SPRING_UNSTABLE',
        path: diagnosticPath,
        message: `Slider "${joint.jointId}" spring (k=${evalRes.k}, c=${evalRes.c}) violates stability bounds at dt=${dt}: dt*sqrt(k/m_eff)=${evalRes.stiffnessRatio.toFixed(6)} (limit ${SPRING_STABILITY_SPEC.maxStiffnessRatio}), c*dt/m_eff=${evalRes.dampingRatio.toFixed(6)} (limit ${SPRING_STABILITY_SPEC.maxDampingRatio}), m_eff_conservative=${evalRes.effectiveMassConservativeKg.toFixed(6)}kg.`,
        details: {
          jointId: joint.jointId,
          jointIndex,
          k: evalRes.k,
          c: evalRes.c,
          dt: evalRes.dt,
          effectiveMassInitialKg: evalRes.effectiveMassInitialKg,
          effectiveMassConservativeKg: evalRes.effectiveMassConservativeKg,
          stiffnessRatio: evalRes.stiffnessRatio,
          stiffnessLimit: SPRING_STABILITY_SPEC.maxStiffnessRatio,
          dampingRatio: evalRes.dampingRatio,
          dampingLimit: SPRING_STABILITY_SPEC.maxDampingRatio,
        },
      });
    }
  }

  return {
    ok: errors.length === 0,
    evaluations,
    errors,
  };
}
