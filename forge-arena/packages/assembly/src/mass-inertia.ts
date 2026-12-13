/**
 * Composite rigid-body mass, center of mass, inertia tensor, bounding envelope,
 * and dynamic outer radius calculation & fixed-physics validation for FORGE ARENA P1.
 * Compliant with Design Spec v1.3 Sections 4, 5, and 8.1.
 *
 * Ruleset-dependent limits (maxTotalMassKg, maxEnvelopeM, maxDynamicRadiusM, cost, power,
 * minDynamicBodyMassKg, maxJointMassRatio) are centralized in `assemble.ts` Stage 12 when
 * `skipRulesetMassChecks: true` is passed; standalone callers retain configurable defaults
 * (`MIN_BODY_MASS_KG = 0.05 kg`, `MAX_JOINT_MASS_RATIO = 100:1`).
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node built-ins, or wall-clock time.
 */

import { deterministicHypot } from '@forge-arena/protocol';

import {
  InertiaNumericalError,
  boxInertia,
  canonicalizeQuat,
  composeCompositeMassProperties,
  cylinderXInertia,
  normalizeZero,
  quatRotateVec3,
  quatToMat3,
  sphereInertia,
  vec3Add,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type MassComponent,
  type Mat3,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

import {
  computeSpringDamperCostCr,
  computeSpringDamperMassKg,
} from '@forge-arena/catalog';

import type { AssemblyGraphResult } from './graph';
import { partLocalToWorld } from './joints-anchors';
import { quatFromXAxis, type S1UnitGeometry } from './s1-unit';
import {
  FASTENER_SPHERE_RADIUS_M,
  FIXED_FASTENER_MASS_KG,
  HINGE_FASTENER_MASS_KG,
  MAX_JOINT_MASS_RATIO,
  MIN_BODY_MASS_KG,
  S1_UNIT_SPEC,
  SPRING_STABILITY_SPEC,
  type ActuatorInput,
  type ColliderIR,
  type ColliderShapeIR,
  type JointInput,
  type MovableJointIR,
  type PartTransformIR,
  type ResolvedPartInput,
  type RigidBodyIR,
  type S1UnitIR,
  type SensorInput,
  type ValidationError,
} from './types';

export interface MassInertiaOptions {
  readonly minDynamicBodyMassKg?: number;
  readonly maxJointMassRatio?: number;
  /**
   * When true, skips ruleset-configurable mass checks (`MIN_BODY_MASS`, `MASS_RATIO_LIMIT`)
   * so `assemble.ts` Stage 12 remains the single source of truth for ruleset validation.
   */
  readonly skipRulesetMassChecks?: boolean;
}

export interface MassInertiaComputationResult {
  readonly ok: boolean;
  readonly bodies: readonly RigidBodyIR[];
  readonly movableJoints: readonly MovableJointIR[];
  readonly totalMassKg: number;
  readonly centerOfMass: Vec3;
  readonly envelopeMin: Vec3;
  readonly envelopeMax: Vec3;
  readonly envelopeM: Vec3;
  readonly dynamicRadiusM: number;
  readonly colliderCount: number;
  readonly totalCostCr: number;
  readonly totalMotorRatedPowerW: number;
  readonly batteryEnergyJ: number;
  readonly batteryPowerW: number;
  readonly errors: readonly ValidationError[];
}

/**
 * Compute local principal inertia tensor for a part shape using `@forge-arena/math`.
 */
export function computeShapeLocalInertia(
  shape: ColliderShapeIR,
  massKg: number,
): Mat3 {
  if (shape.kind === 'box') {
    return boxInertia(massKg, shape.size[0], shape.size[1], shape.size[2]);
  }
  return cylinderXInertia(
    massKg,
    shape.length,
    shape.radius,
    shape.innerRadius ?? 0,
  );
}

/**
 * Compute exact world-space AABB half-extents for a box or cylinderX collider.
 */
export function computeColliderWorldAABB(
  collider: Pick<ColliderIR, 'shape' | 'worldPosition' | 'worldRotation'>,
): { min: Vec3; max: Vec3 } {
  const p = collider.worldPosition;
  let ex: number;
  let ey: number;
  let ez: number;

  if (collider.shape.kind === 'box') {
    const R = quatToMat3(collider.worldRotation);
    const sx = collider.shape.size[0] * 0.5;
    const sy = collider.shape.size[1] * 0.5;
    const sz = collider.shape.size[2] * 0.5;
    ex = Math.abs(R[0]) * sx + Math.abs(R[1]) * sy + Math.abs(R[2]) * sz;
    ey = Math.abs(R[3]) * sx + Math.abs(R[4]) * sy + Math.abs(R[5]) * sz;
    ez = Math.abs(R[6]) * sx + Math.abs(R[7]) * sy + Math.abs(R[8]) * sz;
  } else {
    const u = quatRotateVec3(collider.worldRotation, [1, 0, 0]);
    const halfLen = collider.shape.length * 0.5;
    const r = collider.shape.radius;
    ex = halfLen * Math.abs(u[0]) + r * Math.sqrt(Math.max(0, 1 - u[0] * u[0]));
    ey = halfLen * Math.abs(u[1]) + r * Math.sqrt(Math.max(0, 1 - u[1] * u[1]));
    ez = halfLen * Math.abs(u[2]) + r * Math.sqrt(Math.max(0, 1 - u[2] * u[2]));
  }

  return {
    min: [normalizeZero(p[0] - ex), normalizeZero(p[1] - ey), normalizeZero(p[2] - ez)],
    max: [normalizeZero(p[0] + ex), normalizeZero(p[1] + ey), normalizeZero(p[2] + ez)],
  };
}

/**
 * Compute exact maximum Euclidean distance from `centerOfMass` to any point of a collider
 * per Section 8.1:
 * - box: maximum distance across all 8 oriented vertices
 * - cylinderX: `sqrt((|a| + length/2)^2 + (b + radius)^2)` where a is axial offset and b is radial offset
 */
export function computeColliderDynamicRadius(
  collider: Pick<ColliderIR, 'shape' | 'worldPosition' | 'worldRotation'>,
  centerOfMass: ReadonlyVec3,
): number {
  const p = collider.worldPosition;
  const q = collider.worldRotation;

  if (collider.shape.kind === 'box') {
    const hx = collider.shape.size[0] * 0.5;
    const hy = collider.shape.size[1] * 0.5;
    const hz = collider.shape.size[2] * 0.5;
    const R = quatToMat3(q);
    const ax: Vec3 = [R[0] * hx, R[3] * hx, R[6] * hx];
    const ay: Vec3 = [R[1] * hy, R[4] * hy, R[7] * hy];
    const az: Vec3 = [R[2] * hz, R[5] * hz, R[8] * hz];
    const d0 = vec3Sub(p, centerOfMass);

    let maxDist = 0;
    for (const sx of [-1, 1] as const) {
      for (const sy of [-1, 1] as const) {
        for (const sz of [-1, 1] as const) {
          const vx = d0[0] + sx * ax[0] + sy * ay[0] + sz * az[0];
          const vy = d0[1] + sx * ax[1] + sy * ay[1] + sz * az[1];
          const vz = d0[2] + sx * ax[2] + sy * ay[2] + sz * az[2];
          const dist = deterministicHypot(vx, vy, vz);
          if (dist > maxDist) {
            maxDist = dist;
          }
        }
      }
    }
    return normalizeZero(maxDist);
  }

  // cylinderX analytical formula (Section 8.1)
  const d = vec3Sub(p, centerOfMass);
  const u = quatRotateVec3(q, [1, 0, 0]);
  const a = vec3Dot(d, u);
  const dPerp = vec3Sub(d, vec3Scale(u, a));
  const b = vec3Norm(dPerp);
  return normalizeZero(
    deterministicHypot(Math.abs(a) + collider.shape.length * 0.5, b + collider.shape.radius),
  );
}

/**
 * Compute composite mass properties, principal axes, colliders (including S1 barrel/rod),
 * movable joint IR anchors, overall COM, bounding envelope, and dynamic outer radius.
 * Validates fixed physical constraints (`MIN_BODY_MASS` >= 0.05kg, `MASS_RATIO_LIMIT` <= 100:1);
 * ruleset-dependent limits are checked centrally in `assemble.ts`.
 */
export function computeMassAndInertia(
  graph: AssemblyGraphResult,
  parts: readonly ResolvedPartInput[],
  joints: readonly JointInput[],
  actuators: readonly ActuatorInput[] = [],
  sensors: readonly SensorInput[] = [],
  s1Units?: readonly S1UnitGeometry[],
  options?: MassInertiaOptions,
): MassInertiaComputationResult {
  const errors: ValidationError[] = [];
  const minBodyMassKg = options?.minDynamicBodyMassKg ?? MIN_BODY_MASS_KG;
  const maxJointMassRatio = options?.maxJointMassRatio ?? MAX_JOINT_MASS_RATIO;
  const skipRulesetMassChecks = options?.skipRulesetMassChecks ?? false;

  const partMap = new Map<string, ResolvedPartInput>();
  for (const part of parts) {
    partMap.set(part.id, part);
  }

  const prebuiltS1ByJointId = new Map<string, S1UnitGeometry>();
  if (s1Units) {
    for (const unit of s1Units) {
      prebuiltS1ByJointId.set(unit.jointId, unit);
    }
  }

  // Per-body mass components and pending colliders
  const bodyMassComponents = new Map<string, MassComponent[]>();
  const bodyExtraColliders = new Map<
    string,
    Array<Omit<ColliderIR, 'localPosition' | 'localRotation'>>
  >();

  for (const group of graph.bodyGroups) {
    bodyMassComponents.set(group.bodyId, []);
    bodyExtraColliders.set(group.bodyId, []);
  }

  // 1. Add part masses & inertias once per part
  let totalCostCr = 0;
  let totalMotorRatedPowerW = 0;
  let batteryEnergyJ = 0;
  let batteryPowerW = 0;

  for (const group of graph.bodyGroups) {
    const comps = bodyMassComponents.get(group.bodyId)!;
    for (const partId of group.partIds) {
      const part = partMap.get(partId);
      if (!part) continue;
      totalCostCr += part.costCr;
      if (part.kind === 'motor' && part.motorRatedPowerW !== undefined) {
        totalMotorRatedPowerW += part.motorRatedPowerW;
      }
      if (part.kind === 'battery') {
        batteryEnergyJ += part.batteryEnergyJ ?? 0;
        batteryPowerW += part.batteryPowerW ?? 0;
      }
      comps.push({
        mass: part.massKg,
        position: part.pose.p,
        rotation: part.pose.q,
        inertia: part.localInertia,
      });
    }
  }

  // 2. Add joint fasteners (fixed/hinge), S1 barrel/rod, and spring-dampers ONCE per joint
  const s1UnitsByJointId = new Map<string, S1UnitIR>();

  for (const joint of joints) {
    const partA = partMap.get(joint.a);
    const partB = partMap.get(joint.b);
    const bodyAId = graph.partToBody.get(joint.a);
    const bodyBId = graph.partToBody.get(joint.b);
    if (!partA || !partB || !bodyAId || !bodyBId) continue;

    const worldAnchorA = partLocalToWorld(partA, joint.anchorA);
    const worldAnchorB = partLocalToWorld(partB, joint.anchorB);

    if (joint.kind === 'fixed') {
      totalCostCr += 2;
      const halfMass = FIXED_FASTENER_MASS_KG * 0.5;
      const halfInertia = sphereInertia(halfMass, FASTENER_SPHERE_RADIUS_M);
      bodyMassComponents.get(bodyAId)!.push({
        mass: halfMass,
        position: worldAnchorA,
        inertia: halfInertia,
      });
      bodyMassComponents.get(bodyBId)!.push({
        mass: halfMass,
        position: worldAnchorB,
        inertia: halfInertia,
      });
    } else if (joint.kind === 'hinge') {
      totalCostCr += 5;
      const halfMass = HINGE_FASTENER_MASS_KG * 0.5;
      const halfInertia = sphereInertia(halfMass, FASTENER_SPHERE_RADIUS_M);
      bodyMassComponents.get(bodyAId)!.push({
        mass: halfMass,
        position: worldAnchorA,
        inertia: halfInertia,
      });
      bodyMassComponents.get(bodyBId)!.push({
        mass: halfMass,
        position: worldAnchorB,
        inertia: halfInertia,
      });
    } else {
      // slider S1 unit: reuse prebuilt S1UnitGeometry from s1-unit.ts when provided,
      // or fall back to shared quatFromXAxis from s1-unit.ts.
      totalCostCr += S1_UNIT_SPEC.costCr;

      const prebuilt = prebuiltS1ByJointId.get(joint.id);
      let barrelCenter: Vec3;
      let barrelRot;
      let barrelInertia: Mat3;
      let barrelMassKg: number;
      let barrelLengthM: number;
      let barrelOuterRadiusM: number;
      let barrelInnerRadiusM: number;
      let barrelColliderId: string;

      let rodCenter: Vec3;
      let rodRot;
      let rodInertia: Mat3;
      let rodMassKg: number;
      let rodLengthM: number;
      let rodRadiusM: number;
      let rodColliderId: string;

      let initialSeparationM: number;
      let initialInsertionM: number;

      if (prebuilt) {
        barrelCenter = [...prebuilt.sleeve.collider.worldCenter] as Vec3;
        barrelRot = [...prebuilt.sleeve.collider.worldRotation] as [number, number, number, number];
        barrelInertia = prebuilt.sleeve.localInertia;
        barrelMassKg = prebuilt.sleeve.massKg;
        barrelLengthM = prebuilt.sleeve.lengthM;
        barrelOuterRadiusM = prebuilt.sleeve.outerRadiusM;
        barrelInnerRadiusM = prebuilt.sleeve.innerRadiusM;
        barrelColliderId = prebuilt.sleeve.collider.id;

        rodCenter = [...prebuilt.rod.collider.worldCenter] as Vec3;
        rodRot = [...prebuilt.rod.collider.worldRotation] as [number, number, number, number];
        rodInertia = prebuilt.rod.localInertia;
        rodMassKg = prebuilt.rod.massKg;
        rodLengthM = prebuilt.rod.lengthM;
        rodRadiusM = prebuilt.rod.outerRadiusM;
        rodColliderId = prebuilt.rod.collider.id;

        initialSeparationM = prebuilt.initialSeparationM;
        initialInsertionM = prebuilt.initialInsertionM;
      } else {
        const normAxisA = vec3Norm(joint.axisA);
        const localUnitA =
          normAxisA > 0 ? vec3Scale(joint.axisA, 1 / normAxisA) : ([1, 0, 0] as Vec3);
        const worldAxis = quatRotateVec3(partA.pose.q, localUnitA);
        const qS1 = quatFromXAxis(worldAxis);

        barrelLengthM = S1_UNIT_SPEC.barrelLengthM;
        barrelOuterRadiusM = S1_UNIT_SPEC.barrelOuterRadiusM;
        barrelInnerRadiusM = S1_UNIT_SPEC.barrelInnerRadiusM;
        barrelMassKg = S1_UNIT_SPEC.barrelMassKg;
        barrelCenter = vec3Add(worldAnchorA, vec3Scale(worldAxis, barrelLengthM * 0.5));
        barrelRot = qS1;
        barrelInertia = cylinderXInertia(
          barrelMassKg,
          barrelLengthM,
          barrelOuterRadiusM,
          barrelInnerRadiusM,
        );
        barrelColliderId = `s1_barrel:${joint.id}`;

        rodLengthM = S1_UNIT_SPEC.rodLengthM;
        rodRadiusM = S1_UNIT_SPEC.rodRadiusM;
        rodMassKg = S1_UNIT_SPEC.rodMassKg;
        rodCenter = vec3Add(worldAnchorB, vec3Scale(worldAxis, -rodLengthM * 0.5));
        rodRot = qS1;
        rodInertia = cylinderXInertia(rodMassKg, rodLengthM, rodRadiusM, 0);
        rodColliderId = `s1_rod:${joint.id}`;

        initialSeparationM = S1_UNIT_SPEC.initialSeparationM;
        initialInsertionM = S1_UNIT_SPEC.initialInsertionM;
      }

      bodyMassComponents.get(bodyAId)!.push({
        mass: barrelMassKg,
        position: barrelCenter,
        rotation: barrelRot,
        inertia: barrelInertia,
      });

      bodyExtraColliders.get(bodyAId)!.push({
        colliderId: barrelColliderId,
        bodyId: bodyAId,
        partId: partA.id,
        jointId: joint.id,
        ownerKind: 's1_barrel',
        shape: {
          kind: 'cylinderX',
          length: barrelLengthM,
          radius: barrelOuterRadiusM,
          innerRadius: barrelInnerRadiusM,
        },
        worldPosition: barrelCenter,
        worldRotation: barrelRot,
        contactMaterial: 'metal',
        density: 0,
      });

      bodyMassComponents.get(bodyBId)!.push({
        mass: rodMassKg,
        position: rodCenter,
        rotation: rodRot,
        inertia: rodInertia,
      });

      bodyExtraColliders.get(bodyBId)!.push({
        colliderId: rodColliderId,
        bodyId: bodyBId,
        partId: partB.id,
        jointId: joint.id,
        ownerKind: 's1_rod',
        shape: {
          kind: 'cylinderX',
          length: rodLengthM,
          radius: rodRadiusM,
          innerRadius: 0,
        },
        worldPosition: rodCenter,
        worldRotation: rodRot,
        contactMaterial: 'metal',
        density: 0,
      });

      s1UnitsByJointId.set(joint.id, {
        jointId: joint.id,
        initialSeparationM,
        barrelLengthM,
        barrelOuterRadiusM,
        barrelInnerRadiusM,
        barrelMassKg,
        barrelColliderId,
        rodLengthM,
        rodRadiusM,
        rodMassKg,
        rodColliderId,
        initialInsertionM,
      });

      // Optional spring-damper mass/cost via @forge-arena/catalog (50/50 split as r=0.01m spheres)
      if (joint.spring !== null) {
        totalCostCr += computeSpringDamperCostCr(joint.spring.k, joint.spring.c);
        const springMass = computeSpringDamperMassKg(joint.spring.k, joint.spring.c);
        const halfSpringMass = springMass * 0.5;
        const halfSpringInertia = sphereInertia(
          halfSpringMass,
          SPRING_STABILITY_SPEC.sphereRadiusM,
        );
        bodyMassComponents.get(bodyAId)!.push({
          mass: halfSpringMass,
          position: worldAnchorA,
          inertia: halfSpringInertia,
        });
        bodyMassComponents.get(bodyBId)!.push({
          mass: halfSpringMass,
          position: worldAnchorB,
          inertia: halfSpringInertia,
        });
      }
    }
  }

  // Sensors cost 2cr each (Section 4)
  totalCostCr += sensors.length * 2;
  // Actuators add zero mass and zero extra cost (Section 3.2)
  void actuators;

  // 3. Compose composite mass properties for each rigid body
  const bodies: RigidBodyIR[] = [];
  const bodyById = new Map<string, RigidBodyIR>();
  let totalMassKg = 0;
  let weightedComX = 0;
  let weightedComY = 0;
  let weightedComZ = 0;
  let colliderCount = 0;

  let envMinX = Infinity;
  let envMinY = Infinity;
  let envMinZ = Infinity;
  let envMaxX = -Infinity;
  let envMaxY = -Infinity;
  let envMaxZ = -Infinity;

  for (const group of graph.bodyGroups) {
    const comps = bodyMassComponents.get(group.bodyId) ?? [];
    if (comps.length === 0) {
      errors.push({
        code: 'NUMERICAL_FAILURE',
        path: `/bodies/${group.bodyId}`,
        message: `Rigid body "${group.bodyId}" has no mass components.`,
        details: { bodyId: group.bodyId },
      });
      continue;
    }

    let composite;
    try {
      composite = composeCompositeMassProperties(comps);
    } catch (err) {
      const msg =
        err instanceof InertiaNumericalError || err instanceof Error
          ? err.message
          : String(err);
      errors.push({
        code: 'NUMERICAL_FAILURE',
        path: `/bodies/${group.bodyId}`,
        message: `Rigid body "${group.bodyId}" inertia composition failed: ${msg}`,
        details: { bodyId: group.bodyId, partIds: group.partIds },
      });
      continue;
    }

    if (!skipRulesetMassChecks && composite.mass < minBodyMassKg - 1e-12) {
      errors.push({
        code: 'MIN_BODY_MASS',
        path: `/bodies/${group.bodyId}`,
        message: `Rigid body "${group.bodyId}" mass ${composite.mass.toFixed(6)}kg is below minimum ${minBodyMassKg}kg.`,
        details: {
          bodyId: group.bodyId,
          partIds: group.partIds,
          massKg: composite.mass,
          minMassKg: minBodyMassKg,
        },
      });
    }

    const partTransforms: PartTransformIR[] = [];
    const colliders: ColliderIR[] = [];

    for (const partId of group.partIds) {
      const part = partMap.get(partId);
      if (!part) continue;

      const worldPos: Vec3 = [
        normalizeZero(part.pose.p[0]),
        normalizeZero(part.pose.p[1]),
        normalizeZero(part.pose.p[2]),
      ];
      const worldRot = canonicalizeQuat(part.pose.q, 1e-4);
      const localPos = vec3Sub(worldPos, composite.centerOfMass);

      partTransforms.push({
        partId: part.id,
        partKind: part.kind,
        bodyId: group.bodyId,
        localPosition: localPos,
        localRotation: worldRot,
        worldPosition: worldPos,
        worldRotation: worldRot,
      });

      const partCollider: ColliderIR = {
        colliderId: `part:${part.id}`,
        bodyId: group.bodyId,
        partId: part.id,
        ownerKind: 'part',
        shape: part.shape,
        localPosition: localPos,
        localRotation: worldRot,
        worldPosition: worldPos,
        worldRotation: worldRot,
        contactMaterial: part.contactMaterial,
        density: 0,
      };
      colliders.push(partCollider);
    }

    // Add S1 barrel/rod colliders owned by this body
    for (const extra of bodyExtraColliders.get(group.bodyId) ?? []) {
      const localPos = vec3Sub(extra.worldPosition, composite.centerOfMass);
      colliders.push({
        ...extra,
        localPosition: localPos,
        localRotation: extra.worldRotation,
      });
    }

    for (const col of colliders) {
      colliderCount += 1;
      const aabb = computeColliderWorldAABB(col);
      if (aabb.min[0] < envMinX) envMinX = aabb.min[0];
      if (aabb.min[1] < envMinY) envMinY = aabb.min[1];
      if (aabb.min[2] < envMinZ) envMinZ = aabb.min[2];
      if (aabb.max[0] > envMaxX) envMaxX = aabb.max[0];
      if (aabb.max[1] > envMaxY) envMaxY = aabb.max[1];
      if (aabb.max[2] > envMaxZ) envMaxZ = aabb.max[2];
    }

    const bodyIr: RigidBodyIR = {
      bodyId: group.bodyId,
      canonicalKey: group.canonicalKey,
      isRoot: group.isRoot,
      partIds: group.partIds,
      massKg: composite.mass,
      centerOfMass: composite.centerOfMass,
      inertiaTensor: composite.inertiaTensor,
      principalInertia: composite.principalInertia,
      principalAxesQuat: composite.principalAxesQuat,
      parts: partTransforms,
      colliders,
    };

    bodies.push(bodyIr);
    bodyById.set(bodyIr.bodyId, bodyIr);

    totalMassKg += composite.mass;
    weightedComX += composite.mass * composite.centerOfMass[0];
    weightedComY += composite.mass * composite.centerOfMass[1];
    weightedComZ += composite.mass * composite.centerOfMass[2];
  }

  totalMassKg = normalizeZero(totalMassKg);
  const centerOfMass: Vec3 =
    totalMassKg > 0
      ? [
          normalizeZero(weightedComX / totalMassKg),
          normalizeZero(weightedComY / totalMassKg),
          normalizeZero(weightedComZ / totalMassKg),
        ]
      : [0, 0, 0];

  // 4. Build MovableJointIR and check fixed connected body mass ratio (<= 100:1)
  const movableJoints: MovableJointIR[] = [];
  for (const edge of graph.movableEdges) {
    const joint = joints[edge.jointIndex]!;
    if (joint.kind === 'fixed') continue;
    const partA = partMap.get(joint.a);
    const partB = partMap.get(joint.b);
    const bodyA = bodyById.get(edge.bodyA);
    const bodyB = bodyById.get(edge.bodyB);
    if (!partA || !partB || !bodyA || !bodyB) continue;

    const minMass = Math.min(bodyA.massKg, bodyB.massKg);
    const maxMass = Math.max(bodyA.massKg, bodyB.massKg);
    const ratio = minMass > 0 ? maxMass / minMass : Infinity;

    if (!skipRulesetMassChecks && ratio > maxJointMassRatio + 1e-12) {
      errors.push({
        code: 'MASS_RATIO_LIMIT',
        path: `/joints/${edge.jointIndex}`,
        message: `Movable joint "${joint.id}" connects bodies "${bodyA.bodyId}" (${bodyA.massKg.toFixed(4)}kg) and "${bodyB.bodyId}" (${bodyB.massKg.toFixed(4)}kg) with mass ratio ${ratio.toFixed(2)}:1 > ${maxJointMassRatio}:1.`,
        details: {
          jointId: joint.id,
          bodyA: bodyA.bodyId,
          bodyB: bodyB.bodyId,
          massA: bodyA.massKg,
          massB: bodyB.massKg,
          massRatio: ratio,
          maxRatio: maxJointMassRatio,
        },
      });
    }

    const worldAnchorA = partLocalToWorld(partA, joint.anchorA);
    const worldAnchorB = partLocalToWorld(partB, joint.anchorB);
    const normA = vec3Norm(joint.axisA);
    const normB = vec3Norm(joint.axisB);
    const unitLocalA =
      normA > 0 ? vec3Scale(joint.axisA, 1 / normA) : ([1, 0, 0] as Vec3);
    const unitLocalB =
      normB > 0 ? vec3Scale(joint.axisB, 1 / normB) : ([1, 0, 0] as Vec3);
    const worldAxisA = quatRotateVec3(partA.pose.q, unitLocalA);
    const worldAxisB = quatRotateVec3(partB.pose.q, unitLocalB);

    movableJoints.push({
      jointId: joint.id,
      jointIndex: edge.jointIndex,
      kind: joint.kind,
      partA: joint.a,
      partB: joint.b,
      bodyA: bodyA.bodyId,
      bodyB: bodyB.bodyId,
      anchorA: vec3Sub(worldAnchorA, bodyA.centerOfMass),
      anchorB: vec3Sub(worldAnchorB, bodyB.centerOfMass),
      partAnchorA: [
        normalizeZero(joint.anchorA[0]),
        normalizeZero(joint.anchorA[1]),
        normalizeZero(joint.anchorA[2]),
      ],
      partAnchorB: [
        normalizeZero(joint.anchorB[0]),
        normalizeZero(joint.anchorB[1]),
        normalizeZero(joint.anchorB[2]),
      ],
      axisA: worldAxisA,
      axisB: worldAxisB,
      worldAxis: worldAxisA,
      limit: joint.limit,
      spring: joint.kind === 'slider' ? joint.spring : null,
      s1: joint.kind === 'slider' ? s1UnitsByJointId.get(joint.id) : undefined,
    });
  }

  // 5. Compute bounding envelope & dynamic outer radius (ruleset bounds enforced in assemble.ts)
  const envelopeMin: Vec3 =
    colliderCount > 0 ? [envMinX, envMinY, envMinZ] : [0, 0, 0];
  const envelopeMax: Vec3 =
    colliderCount > 0 ? [envMaxX, envMaxY, envMaxZ] : [0, 0, 0];
  const envelopeM: Vec3 = [
    normalizeZero(envelopeMax[0] - envelopeMin[0]),
    normalizeZero(envelopeMax[1] - envelopeMin[1]),
    normalizeZero(envelopeMax[2] - envelopeMin[2]),
  ];

  let dynamicRadiusM = 0;
  for (const body of bodies) {
    for (const col of body.colliders) {
      const r = computeColliderDynamicRadius(col, centerOfMass);
      if (r > dynamicRadiusM) {
        dynamicRadiusM = r;
      }
    }
  }
  dynamicRadiusM = normalizeZero(dynamicRadiusM);

  return {
    ok: errors.length === 0,
    bodies,
    movableJoints,
    totalMassKg,
    centerOfMass,
    envelopeMin,
    envelopeMax,
    envelopeM,
    dynamicRadiusM,
    colliderCount,
    totalCostCr,
    totalMotorRatedPowerW,
    batteryEnergyJ,
    batteryPowerW,
    errors,
  };
}
