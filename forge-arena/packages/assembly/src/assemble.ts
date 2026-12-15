/**
 * End-to-end FORGE ARENA P1 Machine Validation & Assembly Pipeline
 * (`validateAndAssembleMachine`), integrating:
 * 1. Bounded JSON parse (Spec 3.2 / 7)
 * 2. Schema validation (Spec 3.1 / 3.2) with lossless `constRawTokens` extraction
 * 3. Domain normalization & 3-level SHA-256 hashes (Spec 9)
 * 4. Catalog physical geometry & mass/inertia/cost resolution (Spec 4)
 * 5. Assembly graph & canonical Union-Find merging (Spec 3.2 / 5 #4)
 * 6. Joint anchors, axes, surface gap & actuator-motor contracts (Spec 3.2 / 5)
 * 7. S1 slider geometry & conservative continuous-stroke sweep interference (Spec 3.2 / 4 / 5)
 * 8. Initial 3D volume interference detection (Spec 5 #3)
 * 9. Composite mass, COM & Jacobi principal inertia decomposition (Spec 5 #5/#6)
 * 10. Explicit spring-damper stability bounds (Spec 6.3)
 * 11. Pair-limited collision exclusion derivation (Spec 5 #7)
 * 12. Ruleset limits (Spec 8.1) -> AssembledMachineIR
 *
 * Pure deterministic module: zero DOM, Three.js, Node, trig, or wall-clock dependencies.
 */

import {
  normalizeZero,
  sha256Hex,
  quatRotateVec3,
  vec3Add,
  type Vec3,
} from '@forge-arena/math';

import {
  computeMachineHashes,
  normalizeMachine,
  parseBoundedJson,
  validateMachineSchema,
  validateV14Geometry,
  Float64Controller,
  type BoundedJsonErrorCode,
  type MachineHashes,
  type NormalizedMachine,
  type PartInput,
  type ValidationErrorCode,
} from '@forge-arena/protocol';

import {
  BATTERIES,
  MOTORS,
  TERRAIN_OPEN_1_RULESET,
  computePartProperties,
  type BatterySku,
  type CatalogPartInput,
  type CompetitionRuleset,
  type GearRatio,
  type MotorSku,
  type WheelSku,
} from '@forge-arena/catalog';

import {
  deriveCollisionExclusions,
  type HingeExclusionCandidate,
  type HingeExclusionEvaluation,
  type S1ExclusionCandidate,
} from './collision-exclusion';
import { buildAssemblyGraph } from './graph';
import {
  checkInitialInterference,
  type InterferenceCollider,
  type InterferenceShape,
} from './interference';
import {
  validateActuatorMotorContracts,
  validateJointsAndAnchors,
} from './joints-anchors';
import { computeMassAndInertia } from './mass-inertia';
import {
  validateAndBuildS1Unit,
  type S1UnitGeometry,
  type S1ValidationIssue,
} from './s1-unit';
import { validateSpringStability } from './spring-stability';
import {
  SPRING_STABILITY_SPEC,
  type ActuatorIR,
  type ActuatorInput,
  type AssemblyErrorCode,
  type AssemblyMetrics,
  type ColliderShapeIR,
  type ContactMaterial,
  type ExcludedColliderPairIR,
  type JointInput,
  type MachineIR,
  type ResolvedPartInput,
  type SensorIR,
  type SensorInput,
} from './types';

export const MAX_ASSEMBLY_ERRORS = 100;

/**
 * Lossless union of all protocol, bounded-JSON, schema, assembly, and ruleset error codes.
 * No protocol or assembly error code is ever compressed or rewritten (R1-06 / F-01).
 */
export type PipelineErrorCode =
  | BoundedJsonErrorCode
  | ValidationErrorCode
  | AssemblyErrorCode
  | 'BATTERY_REQUIRED'
  | 'BATTERY_LIMIT'
  | 'COMPUTER_REQUIRED'
  | 'COMPUTER_LIMIT'
  | 'PART_LIMIT'
  | 'BODY_LIMIT'
  | 'COLLIDER_LIMIT'
  | 'JOINT_LIMIT'
  | 'ACTUATOR_LIMIT'
  | 'SENSOR_LIMIT'
  | 'MIN_BODY_MASS';

export interface PipelineValidationError {
  readonly code: PipelineErrorCode;
  readonly path: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type AssembledMachineIR = MachineIR;

export interface AssembleMachineOptions {
  /** Competition ruleset limits (defaults to `TERRAIN_OPEN_1_RULESET`). */
  readonly ruleset?: CompetitionRuleset;
  /** Internal physics substep duration in seconds for spring stability (defaults to ruleset.substepDt or 1/240). */
  readonly substepDt?: number;
  /** Maximum number of errors returned (defaults to 100). */
  readonly maxErrors?: number;
}

export type ValidateAndAssembleResult =
  | {
      readonly ok: true;
      readonly ir: MachineIR;
      readonly errors: readonly [];
      readonly hashes: MachineHashes;
      readonly normalizedMachine: NormalizedMachine;
      readonly constRawTokens: ReadonlyMap<number, string>;
      readonly hingeExclusionEvaluations: readonly HingeExclusionEvaluation[];
    }
  | {
      readonly ok: false;
      readonly ir?: undefined;
      readonly errors: readonly PipelineValidationError[];
      readonly hashes?: MachineHashes;
      readonly normalizedMachine?: NormalizedMachine;
      readonly constRawTokens?: ReadonlyMap<number, string>;
      readonly hingeExclusionEvaluations?: readonly HingeExclusionEvaluation[];
    };

function mapS1IssueCode(code: S1ValidationIssue['code']): PipelineErrorCode {
  switch (code) {
    case 'S1_INVALID_LIMIT':
    case 'S1_INVALID_SPRING':
      return 'DIMENSION_RANGE';
    case 'S1_INVALID_AXIS':
    case 'S1_AXIS_MISMATCH':
      return 'AXIS_MISMATCH';
    case 'S1_SEPARATION_ERROR':
      return 'ANCHOR_MISMATCH';
    case 'S1_ANCHOR_NOT_ON_SURFACE':
      return 'SURFACE_GAP';
    case 'S1_SWEEP_INTERFERENCE':
      return 'OVERLAP';
  }
}

function finalizeErrors(
  rawErrors: readonly PipelineValidationError[],
  maxErrors: number,
): PipelineValidationError[] {
  const seen = new Set<string>();
  const unique: PipelineValidationError[] = [];
  for (let i = 0; i < rawErrors.length; i++) {
    const err = rawErrors[i]!;
    const key = `${err.code}\0${err.path}\0${err.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(err);
    }
  }
  unique.sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.message !== b.message) return a.message < b.message ? -1 : 1;
    return 0;
  });
  return unique.slice(0, Math.max(1, maxErrors));
}

function constRawTokensToRecord(
  tokens: ReadonlyMap<number, string>,
): Readonly<Record<number, string>> {
  const record: Record<number, string> = {};
  const keys = Array.from(tokens.keys()).sort((a, b) => a - b);
  for (let i = 0; i < keys.length; i++) {
    const idx = keys[i]!;
    const raw = tokens.get(idx);
    if (raw !== undefined) {
      record[idx] = raw;
    }
  }
  return record;
}

function toCatalogPartInput(part: PartInput): CatalogPartInput {
  switch (part.kind) {
    case 'box':
      return { kind: 'box', material: part.material, size: part.size };
    case 'tube':
      return {
        kind: 'tube',
        material: part.material,
        length: part.length,
        outerRadius: part.outerRadius,
        wall: part.wall,
      };
    case 'wheel':
      return { kind: 'wheel', sku: part.sku as WheelSku };
    case 'motor':
      return { kind: 'motor', sku: part.sku as MotorSku, ratio: part.ratio as GearRatio };
    case 'battery':
      return { kind: 'battery', sku: part.sku as BatterySku };
    case 'computer':
      return { kind: 'computer', sku: part.sku };
    case 'ballast':
      return { kind: 'ballast', size: part.size };
  }
}

function toContactMaterial(contactClass: string): ContactMaterial {
  if (contactClass === 'rubber' || contactClass === 'metal' || contactClass === 'polymer') {
    return contactClass;
  }
  return 'metal';
}

function resolvePartsFromCatalog(normalized: NormalizedMachine): ResolvedPartInput[] {
  const resolved: ResolvedPartInput[] = [];

  for (let i = 0; i < normalized.parts.length; i++) {
    const part = normalized.parts[i]!;
    const props = computePartProperties(toCatalogPartInput(part));

    let shape: ColliderShapeIR;
    if (props.collider.kind === 'box') {
      shape = {
        kind: 'box',
        size: [
          normalizeZero(props.collider.halfExtents[0] * 2),
          normalizeZero(props.collider.halfExtents[1] * 2),
          normalizeZero(props.collider.halfExtents[2] * 2),
        ],
      };
    } else {
      shape = {
        kind: 'cylinderX',
        length: props.collider.length,
        radius: props.collider.radius,
        innerRadius:
          part.kind === 'tube' ? normalizeZero(part.outerRadius - part.wall) : 0,
      };
    }

    let motorLengthAlongAxisM: number | undefined;
    let motorRatedPowerW: number | undefined;
    let motorRatio: number | undefined;
    let sku: string | undefined;
    let batteryEnergyJ: number | undefined;
    let batteryPowerW: number | undefined;

    if (part.kind === 'motor') {
      const mSpec = MOTORS[part.sku as MotorSku];
      sku = part.sku;
      motorRatio = part.ratio;
      motorLengthAlongAxisM = props.sizeM[0];
      motorRatedPowerW = mSpec.ratedPowerW;
    } else if (part.kind === 'battery') {
      const bSpec = BATTERIES[part.sku as BatterySku];
      sku = part.sku;
      batteryEnergyJ = bSpec.energyJ;
      batteryPowerW = bSpec.maxPowerW;
    } else if (part.kind === 'wheel' || part.kind === 'computer') {
      sku = part.sku;
    }

    resolved.push({
      id: part.id,
      kind: part.kind,
      pose: {
        p: part.pose.p,
        q: part.pose.q,
      },
      shape,
      massKg: props.massKg,
      localInertia: props.inertia,
      contactMaterial: toContactMaterial(props.contactClass),
      costCr: props.costCr,
      motorLengthAlongAxisM,
      motorRatedPowerW,
      motorRatio,
      sku,
      batteryEnergyJ,
      batteryPowerW,
    });
  }

  return resolved;
}

function toInterferenceShape(shape: ColliderShapeIR): InterferenceShape {
  if (shape.kind === 'box') {
    return {
      kind: 'box',
      halfExtents: [
        normalizeZero(shape.size[0] * 0.5),
        normalizeZero(shape.size[1] * 0.5),
        normalizeZero(shape.size[2] * 0.5),
      ],
    };
  }
  return {
    kind: 'cylinderX',
    halfLength: normalizeZero(shape.length * 0.5),
    radius: shape.radius,
  };
}

function partToInterferenceCollider(part: ResolvedPartInput): InterferenceCollider {
  return {
    id: `part:${part.id}`,
    partId: part.id,
    shape: toInterferenceShape(part.shape),
    worldCenter: part.pose.p,
    worldRotation: part.pose.q,
  };
}

/**
 * Full FORGE ARENA P1 validation and assembly pipeline.
 * Accepts raw UTF-8 JSON bytes or a JSON string and produces a deterministic `AssembledMachineIR`
 * (plus 3-level SHA-256 hashes, normalized machine, and `constRawTokens`) or up to 100
 * deterministically sorted lossless validation errors.
 */
export function validateAndAssembleMachine(
  input: Uint8Array | string,
  options?: AssembleMachineOptions,
): ValidateAndAssembleResult {
  const maxErrors = options?.maxErrors ?? MAX_ASSEMBLY_ERRORS;

  // Stage 1: Bounded JSON parse (lossless error code pass-through)
  const parsed = parseBoundedJson(input);
  if (!parsed.ok) {
    const errors = finalizeErrors(
      parsed.diagnostics.map((d) => ({
        code: d.code,
        path: d.path,
        message: d.message,
        details: d.details,
      })),
      maxErrors,
    );
    return { ok: false, errors };
  }

  // Stage 2: Schema validation (lossless error code pass-through)
  const schemaRes = validateMachineSchema(parsed.ast, parsed.value);
  if (!schemaRes.ok) {
    const errors = finalizeErrors(
      schemaRes.diagnostics.map((d) => ({
        code: d.code,
        path: d.path,
        message: d.message,
        details: d.details,
      })),
      maxErrors,
    );
    return { ok: false, errors };
  }

  const constRawTokens = schemaRes.constRawTokens;

  // Stage 3: Domain normalization & 3-level hashes
  const normalized = normalizeMachine(schemaRes.machine, constRawTokens);
  const hashes = computeMachineHashes(parsed.rawBytes, normalized);
  return assembleGeometry(normalized, hashes, constRawTokens, options);
}

function assembleGeometry(normalized: NormalizedMachine, hashes: MachineHashes, constRawTokens: ReadonlyMap<number, string>, options?: AssembleMachineOptions): ValidateAndAssembleResult {
  const ruleset = options?.ruleset ?? TERRAIN_OPEN_1_RULESET;
  const substepDt = options?.substepDt ?? ruleset.substepDt ?? SPRING_STABILITY_SPEC.defaultSubstepDtS;
  const maxErrors = options?.maxErrors ?? MAX_ASSEMBLY_ERRORS;
  const errors: PipelineValidationError[] = [];

  // Stage 4: Catalog physical geometry resolution
  const resolvedParts = resolvePartsFromCatalog(normalized);
  const partMap = new Map<string, ResolvedPartInput>();
  const partColliderMap = new Map<string, InterferenceCollider>();
  for (let i = 0; i < resolvedParts.length; i++) {
    const p = resolvedParts[i]!;
    partMap.set(p.id, p);
    partColliderMap.set(p.id, partToInterferenceCollider(p));
  }

  const jointInputs: JointInput[] = normalized.joints.map((j) => {
    if (j.kind === 'fixed') {
      return {
        id: j.id,
        kind: 'fixed',
        a: j.a,
        b: j.b,
        anchorA: j.anchorA,
        anchorB: j.anchorB,
      };
    }
    if (j.kind === 'hinge') {
      return {
        id: j.id,
        kind: 'hinge',
        a: j.a,
        b: j.b,
        anchorA: j.anchorA,
        anchorB: j.anchorB,
        axisA: j.axisA,
        axisB: j.axisB,
        limit: j.limit,
      };
    }
    return {
      id: j.id,
      kind: 'slider',
      a: j.a,
      b: j.b,
      anchorA: j.anchorA,
      anchorB: j.anchorB,
      axisA: j.axisA,
      axisB: j.axisB,
      limit: j.limit,
      spring: j.spring,
    };
  });

  const actuatorInputs: ActuatorInput[] = normalized.actuators.map((a) => ({
    id: a.id,
    joint: a.joint,
    motor: a.motor,
  }));

  const sensorInputs: SensorInput[] = normalized.sensors.map((s) => ({
    id: s.id,
    kind: s.kind,
    target: s.target,
  }));

  // Battery & computer count checks (Spec 3.2) with distinct error codes
  let batteryCount = 0;
  let computerCount = 0;
  for (const p of resolvedParts) {
    if (p.kind === 'battery') batteryCount++;
    if (p.kind === 'computer') computerCount++;
  }
  if (batteryCount > 1) {
    errors.push({
      code: 'BATTERY_LIMIT',
      path: '/parts',
      message: `At most 1 battery part is allowed, found ${batteryCount}.`,
    });
  }
  if (actuatorInputs.length > 0 && batteryCount === 0) {
    errors.push({
      code: 'BATTERY_REQUIRED',
      path: '/parts',
      message: 'A battery part is required when actuators are present.',
    });
  }
  if (computerCount === 0) {
    errors.push({
      code: 'COMPUTER_REQUIRED',
      path: '/parts',
      message: 'Exactly 1 computer part is required, found 0.',
    });
  } else if (computerCount > 1) {
    errors.push({
      code: 'COMPUTER_LIMIT',
      path: '/parts',
      message: `Exactly 1 computer part is required, found ${computerCount}.`,
    });
  }

  // Stage 5: Assembly graph & canonical Union-Find merging
  const graph = buildAssemblyGraph(
    resolvedParts.map((p) => ({ id: p.id, kind: p.kind })),
    jointInputs,
    normalized.root,
  );
  errors.push(...graph.errors);

  // Stage 6: Joint anchors, axes, surface gaps & actuator-motor contracts
  const jointGeomRes = validateJointsAndAnchors(resolvedParts, jointInputs);
  errors.push(...jointGeomRes.errors);

  const actuatorRes = validateActuatorMotorContracts(
    resolvedParts,
    jointInputs,
    actuatorInputs,
  );
  errors.push(...actuatorRes.errors);

  // Stage 7: S1 slider geometry & conservative continuous-stroke sweep interference
  // Axis alignment and exterior surface anchor checks are already performed in Stage 6 (`joints-anchors.ts`),
  // so skip duplicate checks here (M-02 / R2-02).
  const s1Units: S1UnitGeometry[] = [];
  const s1Colliders: InterferenceCollider[] = [];
  for (let i = 0; i < jointInputs.length; i++) {
    const j = jointInputs[i]!;
    if (j.kind !== 'slider') continue;
    const hostA = partColliderMap.get(j.a);
    const hostB = partColliderMap.get(j.b);
    if (!hostA || !hostB) continue;

    const s1Res = validateAndBuildS1Unit({
      jointId: j.id,
      hostA,
      hostB,
      anchorALocal: j.anchorA,
      anchorBLocal: j.anchorB,
      axisALocal: j.axisA,
      axisBLocal: j.axisB,
      limit: j.limit,
      spring: j.spring,
      skipAxisAlignmentCheck: true,
      skipSurfaceAnchorCheck: true,
      skipSeparationCheck: true,
    });
    for (const issue of s1Res.issues) {
      errors.push({
        code: mapS1IssueCode(issue.code),
        path: `/joints/${i}`,
        message: issue.message,
        details: { s1Code: issue.code, jointId: issue.jointId },
      });
    }
    if (s1Res.unit !== null) {
      s1Units.push(s1Res.unit);
      s1Colliders.push(s1Res.unit.sleeve.collider, s1Res.unit.rod.collider);
    }
  }

  // Stage 8: Initial 3D volume interference check across all part + S1 colliders
  const allInitialColliders: InterferenceCollider[] = [
    ...partColliderMap.values(),
    ...s1Colliders,
  ];
  const interferenceReport = checkInitialInterference(allInitialColliders);
  for (const v of interferenceReport.violations) {
    errors.push({
      code: 'OVERLAP',
      path: '/parts',
      message: `Initial interference between "${v.colliderA}" (${v.partA}) and "${v.colliderB}" (${v.partB}): penetration=${(v.penetrationDepth * 1000).toFixed(3)}mm, volRatioUpper=${(v.volumeRatioUpper * 100).toFixed(4)}% (${v.rejectReason ?? 'overlap'}).`,
      details: {
        colliderA: v.colliderA,
        colliderB: v.colliderB,
        partA: v.partA,
        partB: v.partB,
        penetrationDepthM: v.penetrationDepth,
        volumeRatioLower: v.volumeRatioLower,
        volumeRatioUpper: v.volumeRatioUpper,
        rejectReason: v.rejectReason,
      },
    });
  }

  // Stage 9: Composite mass, COM & Jacobi principal inertia
  // Ruleset-configurable mass checks (`MIN_BODY_MASS`, `MASS_RATIO_LIMIT`) are centralized in Stage 12 (R2-01).
  const massRes = computeMassAndInertia(
    graph,
    resolvedParts,
    jointInputs,
    actuatorInputs,
    sensorInputs,
    s1Units,
    { skipRulesetMassChecks: true },
  );
  errors.push(...massRes.errors);

  // Stage 10: Explicit spring-damper stability
  const springRes = validateSpringStability(
    massRes.bodies,
    massRes.movableJoints,
    substepDt,
  );
  errors.push(...springRes.errors);

  // Stage 11: Pair-limited collision exclusion derivation (Spec 5 #7)
  const s1ExclusionCandidates: S1ExclusionCandidate[] = [];
  for (const unit of s1Units) {
    const bodyA = graph.partToBody.get(unit.hostAPartId);
    const bodyB = graph.partToBody.get(unit.hostBPartId);
    if (bodyA && bodyB) {
      s1ExclusionCandidates.push({ unit, bodyA, bodyB });
    }
  }

  const hingeExclusionCandidates: HingeExclusionCandidate[] = [];
  for (const mj of massRes.movableJoints) {
    if (mj.kind !== 'hinge') continue;
    const colA = partColliderMap.get(mj.partA);
    const colB = partColliderMap.get(mj.partB);
    const partA = partMap.get(mj.partA);
    if (!colA || !colB || !partA) continue;

    const worldAnchor: Vec3 = vec3Add(
      partA.pose.p,
      quatRotateVec3(partA.pose.q, mj.partAnchorA),
    );
    hingeExclusionCandidates.push({
      jointId: mj.jointId,
      bodyA: mj.bodyA,
      bodyB: mj.bodyB,
      colliderA: colA,
      colliderB: colB,
      worldAnchor,
      worldAxis: mj.worldAxis,
      limit: mj.limit,
    });
  }

  const exclusionRes = deriveCollisionExclusions(
    s1ExclusionCandidates,
    hingeExclusionCandidates,
  );
  // Preserve `'hinge_proven_non_intersecting'` verbatim without rewriting (L-02)
  const excludedColliderPairs: ExcludedColliderPairIR[] =
    exclusionRes.excludedPairs.map((pair) => ({
      colliderA: pair.colliderA,
      colliderB: pair.colliderB,
      jointId: pair.jointId,
      reason:
        pair.reason === 's1_nested_pair'
          ? 's1_unit_internal'
          : 'hinge_proven_non_intersecting',
    }));

  // Stage 12: Competition ruleset limits (Spec 8.1) with granular error codes
  const envTol = 1e-6;
  if (massRes.totalMassKg > ruleset.maxMassKg + 1e-9) {
    errors.push({
      code: 'MASS_LIMIT',
      path: '/parts',
      message: `Total machine mass ${massRes.totalMassKg.toFixed(4)}kg exceeds ruleset maximum ${ruleset.maxMassKg}kg.`,
      details: { totalMassKg: massRes.totalMassKg, maxMassKg: ruleset.maxMassKg },
    });
  }
  const bodyById = new Map(massRes.bodies.map((b) => [b.bodyId, b]));
  for (const body of massRes.bodies) {
    if (body.massKg < ruleset.minDynamicBodyMassKg - 1e-12) {
      errors.push({
        code: 'MIN_BODY_MASS',
        path: `/bodies/${body.bodyId}`,
        message: `Dynamic rigid body "${body.bodyId}" mass ${body.massKg.toFixed(4)}kg is below ruleset minimum ${ruleset.minDynamicBodyMassKg}kg.`,
        details: {
          bodyId: body.bodyId,
          massKg: body.massKg,
          minMassKg: ruleset.minDynamicBodyMassKg,
        },
      });
    }
  }
  for (const mj of massRes.movableJoints) {
    const bodyA = bodyById.get(mj.bodyA);
    const bodyB = bodyById.get(mj.bodyB);
    if (!bodyA || !bodyB) continue;
    const minMass = Math.min(bodyA.massKg, bodyB.massKg);
    const maxMass = Math.max(bodyA.massKg, bodyB.massKg);
    const ratio = minMass > 0 ? maxMass / minMass : Infinity;
    if (ratio > ruleset.maxJointMassRatio + 1e-12) {
      errors.push({
        code: 'MASS_RATIO_LIMIT',
        path: `/joints/${mj.jointIndex}`,
        message: `Movable joint "${mj.jointId}" connects bodies "${bodyA.bodyId}" (${bodyA.massKg.toFixed(4)}kg) and "${bodyB.bodyId}" (${bodyB.massKg.toFixed(4)}kg) with mass ratio ${ratio.toFixed(2)}:1 > ${ruleset.maxJointMassRatio}:1.`,
        details: {
          jointId: mj.jointId,
          bodyA: bodyA.bodyId,
          bodyB: bodyB.bodyId,
          massA: bodyA.massKg,
          massB: bodyB.massKg,
          massRatio: ratio,
          maxRatio: ruleset.maxJointMassRatio,
        },
      });
    }
  }
  if (massRes.totalCostCr > ruleset.maxCostCr) {
    errors.push({
      code: 'COST_LIMIT',
      path: '/parts',
      message: `Total machine cost ${massRes.totalCostCr}cr exceeds ruleset maximum ${ruleset.maxCostCr}cr.`,
      details: { totalCostCr: massRes.totalCostCr, maxCostCr: ruleset.maxCostCr },
    });
  }
  if (
    massRes.envelopeM[0] > ruleset.maxEnvelopeM[0] + envTol ||
    massRes.envelopeM[1] > ruleset.maxEnvelopeM[1] + envTol ||
    massRes.envelopeM[2] > ruleset.maxEnvelopeM[2] + envTol
  ) {
    errors.push({
      code: 'ENVELOPE_LIMIT',
      path: '/parts',
      message: `Initial machine envelope [${massRes.envelopeM.map((v) => v.toFixed(4)).join(', ')}]m exceeds ruleset maximum [${ruleset.maxEnvelopeM.join(', ')}]m.`,
      details: { envelopeM: massRes.envelopeM, maxEnvelopeM: ruleset.maxEnvelopeM },
    });
  }
  if (massRes.dynamicRadiusM > ruleset.maxDynamicRadiusM + envTol) {
    errors.push({
      code: 'ENVELOPE_LIMIT',
      path: '/parts',
      message: `Dynamic outer radius ${massRes.dynamicRadiusM.toFixed(6)}m exceeds ruleset maximum ${ruleset.maxDynamicRadiusM}m.`,
      details: {
        dynamicRadiusM: massRes.dynamicRadiusM,
        maxDynamicRadiusM: ruleset.maxDynamicRadiusM,
      },
    });
  }
  if (resolvedParts.length > ruleset.maxParts) {
    errors.push({
      code: 'PART_LIMIT',
      path: '/parts',
      message: `Part count ${resolvedParts.length} exceeds ruleset maximum ${ruleset.maxParts}.`,
    });
  }
  if (massRes.bodies.length > ruleset.maxDynamicBodies) {
    errors.push({
      code: 'BODY_LIMIT',
      path: '/parts',
      message: `Dynamic rigid body count ${massRes.bodies.length} exceeds ruleset maximum ${ruleset.maxDynamicBodies}.`,
    });
  }
  if (massRes.colliderCount > ruleset.maxColliders) {
    errors.push({
      code: 'COLLIDER_LIMIT',
      path: '/parts',
      message: `Collider count ${massRes.colliderCount} exceeds ruleset maximum ${ruleset.maxColliders}.`,
    });
  }
  if (massRes.movableJoints.length > ruleset.maxMovableJoints) {
    errors.push({
      code: 'JOINT_LIMIT',
      path: '/joints',
      message: `Movable joint count ${massRes.movableJoints.length} exceeds ruleset maximum ${ruleset.maxMovableJoints}.`,
    });
  }
  if (actuatorInputs.length > ruleset.maxActuators) {
    errors.push({
      code: 'ACTUATOR_LIMIT',
      path: '/actuators',
      message: `Actuator count ${actuatorInputs.length} exceeds ruleset maximum ${ruleset.maxActuators}.`,
    });
  }
  if (sensorInputs.length > ruleset.maxSensors) {
    errors.push({
      code: 'SENSOR_LIMIT',
      path: '/sensors',
      message: `Sensor count ${sensorInputs.length} exceeds ruleset maximum ${ruleset.maxSensors}.`,
    });
  }
  if (massRes.totalMotorRatedPowerW > ruleset.maxTotalMotorRatedPowerW + 1e-9) {
    errors.push({
      code: 'POWER_LIMIT',
      path: '/parts',
      message: `Total motor rated power ${massRes.totalMotorRatedPowerW}W exceeds ruleset maximum ${ruleset.maxTotalMotorRatedPowerW}W.`,
    });
  }
  if (massRes.batteryEnergyJ > ruleset.maxBatteryEnergyJ + 1e-9) {
    errors.push({
      code: 'POWER_LIMIT',
      path: '/parts',
      message: `Battery energy ${massRes.batteryEnergyJ}J exceeds ruleset maximum ${ruleset.maxBatteryEnergyJ}J.`,
    });
  }
  if (massRes.batteryPowerW > ruleset.maxBatteryPowerW + 1e-9) {
    errors.push({
      code: 'POWER_LIMIT',
      path: '/parts',
      message: `Battery discharge power ${massRes.batteryPowerW}W exceeds ruleset maximum ${ruleset.maxBatteryPowerW}W.`,
    });
  }

  const finalErrors = finalizeErrors(errors, maxErrors);
  if (finalErrors.length > 0 || graph.rootBodyId === null) {
    return {
      ok: false,
      errors: finalErrors,
      hashes,
      normalizedMachine: normalized,
      constRawTokens,
      hingeExclusionEvaluations: exclusionRes.hingeEvaluations,
    };
  }

  // Stage 13: Build AssembledMachineIR
  const movableJointById = new Map(massRes.movableJoints.map((j) => [j.jointId, j]));

  const actuatorsIR: ActuatorIR[] = actuatorInputs.map((a) => {
    const mj = movableJointById.get(a.joint)!;
    const motorPart = partMap.get(a.motor)!;
    return {
      actuatorId: a.id,
      jointId: a.joint,
      motorPartId: a.motor,
      bodyA: mj.bodyA,
      bodyB: mj.bodyB,
      ratio: motorPart.motorRatio ?? 1,
      ratedPowerW: motorPart.motorRatedPowerW ?? 0,
      sku: motorPart.sku ?? '',
    };
  });

  const sensorsIR: SensorIR[] = sensorInputs.map((s) => {
    if (s.kind === 'jointPosition' || s.kind === 'jointVelocity') {
      return {
        sensorId: s.id,
        kind: s.kind,
        targetId: s.target,
        jointId: s.target,
      };
    }
    if (s.kind === 'motorCurrent') {
      return {
        sensorId: s.id,
        kind: s.kind,
        targetId: s.target,
        actuatorId: s.target,
      };
    }
    const bodyId = graph.partToBody.get(s.target);
    return {
      sensorId: s.id,
      kind: s.kind,
      targetId: s.target,
      partId: s.target,
      bodyId,
    };
  });

  const metrics: AssemblyMetrics = {
    totalMassKg: massRes.totalMassKg,
    totalCostCr: massRes.totalCostCr,
    envelopeM: massRes.envelopeM,
    envelopeMin: massRes.envelopeMin,
    envelopeMax: massRes.envelopeMax,
    dynamicRadiusM: massRes.dynamicRadiusM,
    partCount: resolvedParts.length,
    bodyCount: massRes.bodies.length,
    colliderCount: massRes.colliderCount,
    movableJointCount: massRes.movableJoints.length,
    actuatorCount: actuatorsIR.length,
    sensorCount: sensorsIR.length,
    totalMotorRatedPowerW: massRes.totalMotorRatedPowerW,
    batteryEnergyJ: massRes.batteryEnergyJ,
    batteryPowerW: massRes.batteryPowerW,
    centerOfMass: massRes.centerOfMass,
  };

  const ir: MachineIR = {
    schemaVersion: normalized.schemaVersion,
    catalogVersion: normalized.catalogVersion,
    name: normalized.name,
    rootPartId: normalized.root,
    rootBodyId: graph.rootBodyId,
    bodies: massRes.bodies,
    movableJoints: massRes.movableJoints,
    actuators: actuatorsIR,
    sensors: sensorsIR,
    excludedColliderPairs,
    controller: {
      registers: normalized.controller.registers,
      program: normalized.controller.program,
      constRawTokens: constRawTokensToRecord(constRawTokens),
    },
    metrics,
  };

  return {
    ok: true,
    ir,
    errors: [],
    hashes,
    normalizedMachine: normalized,
    constRawTokens,
    hingeExclusionEvaluations: exclusionRes.hingeEvaluations,
  };
}

/** Explicit v1.4 candidate contract, never a v1.3 VM program or a certified ruleset. */
export type V14AssemblyResult =
  | { readonly ok: true; readonly ir: MachineIR; readonly controllerDefinition: unknown;
      readonly machineHash: string; readonly errors: readonly [] }
  | { readonly ok: false; readonly errors: readonly PipelineValidationError[] };

export function validateAndAssembleMachineV14(input: Uint8Array | string): V14AssemblyResult {
  const parsed = parseBoundedJson(input);
  if (!parsed.ok) return { ok: false, errors: parsed.diagnostics };
  const geometry = validateV14Geometry(parsed.ast, parsed.value);
  if (!geometry.ok) return { ok: false, errors: geometry.diagnostics };
  const controllerDefinition = (parsed.value as Record<string, unknown>).controller;
  try {
    // Same compiler as execution. Validate expression syntax and declared references before geometry work.
    new Float64Controller(controllerDefinition, geometry.machine.sensors.map(s => s.id), geometry.machine.actuators.map(a => a.id));
  } catch (err) {
    return { ok: false, errors: [{ code: 'CONTROLLER_INVALID', path: '/controller', message: err instanceof Error ? err.message : String(err) }] };
  }
  const normalized = normalizeMachine(geometry.machine, geometry.constRawTokens, true);
  const machineHash = sha256Hex(parsed.rawBytes);
  // The shared geometry routine has a legacy result shape. Internal placeholders
  // are never exposed as normalized-equivalence or legacy VM identities for v1.4.
  const result = assembleGeometry(normalized, { rawMachineHash: machineHash, machineHash, physicsHash: machineHash },
    geometry.constRawTokens, { substepDt: 1 / 120 });
  if (!result.ok) return { ok: false, errors: result.errors };
  const { controller: _legacyPlaceholder, ...ir } = result.ir;
  return { ok: true, ir: { ...ir, schemaVersion: '1.1', catalogVersion: 'ground-1.2' },
    controllerDefinition, machineHash, errors: [] };
}
