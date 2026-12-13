/**
 * FORGE ARENA — MachineIR to PhysicsAdapter Mapper (P2 Role 1)
 * Compliant with Design Spec v1.3 Sections 3.1, 3.2, 5 (#6, #7, #8), 6.3, 8.2.
 * Pure deterministic module: pure deterministic simulation module (no browser, rendering, Node built-ins, wall clock, or PRNG globals).
 */

import {
  quatRotateVec3,
  type ReadonlyQuat,
  type ReadonlyVec3,
} from '@forge-arena/math';
import type { SensorKind } from '@forge-arena/protocol';
import {
  DEFAULT_RESTITUTION,
  GEAR_UNITS,
  MOTORS,
  isGearRatio,
  isMotorSku,
} from '@forge-arena/catalog';
import type { ColliderIR, MachineIR } from '@forge-arena/assembly';
import type { ActiveEventsMode, ColliderShapeSpec, PhysicsAdapter } from '@forge-arena/physics-rapier';
import { TERRAIN_MATERIAL_MU } from './environments';
import {
  SPAWN_GROUND_CLEARANCE_M,
  type EnvironmentSpec,
  type MappedActuatorInfo,
  type MappedBodyInfo,
  type MappedColliderInfo,
  type MappedJointInfo,
  type MappedMachine,
  type MappedPartInfo,
  type MappedSensorInfo,
} from './types';

const IDENTITY_QUAT: ReadonlyQuat = Object.freeze([0, 0, 0, 1]);
const ZERO_VEC3: ReadonlyVec3 = Object.freeze([0, 0, 0]);
const UNIT_X: ReadonlyVec3 = Object.freeze([1, 0, 0]);
const DEFAULT_S1_SEPARATION_M = 0.3;

// ---------------------------------------------------------------------------
// Analytical Initial-Pose Lowest-Y Computation (Spec 5 #8 & 8.2)
// ---------------------------------------------------------------------------

function computeColliderLowestY(collider: ColliderIR): number {
  const cy = collider.worldPosition[1];
  const q = collider.worldRotation;
  const shape = collider.shape;

  if (shape.kind === 'box') {
    const hx = shape.size[0] / 2;
    const hy = shape.size[1] / 2;
    const hz = shape.size[2] / 2;

    let minY = Number.POSITIVE_INFINITY;
    for (let sx = -1; sx <= 1; sx += 2) {
      for (let sy = -1; sy <= 1; sy += 2) {
        for (let sz = -1; sz <= 1; sz += 2) {
          const rotated = quatRotateVec3(q, [sx * hx, sy * hy, sz * hz]);
          const cornerY = cy + rotated[1];
          if (cornerY < minY) {
            minY = cornerY;
          }
        }
      }
    }
    return minY;
  }

  // cylinderX: local symmetry axis is +X
  const axis = quatRotateVec3(q, UNIT_X);
  const halfLen = shape.length / 2;
  const axisY = axis[1];
  const radialY = shape.radius * Math.sqrt(Math.max(0, 1 - axisY * axisY));
  return cy - (Math.abs(axisY) * halfLen + radialY);
}

/**
 * Computes the exact analytical lowest Y coordinate across all colliders of a MachineIR
 * in its initial machine-frame pose.
 */
export function computeMachineLowestY(ir: MachineIR): number {
  let lowestY = Number.POSITIVE_INFINITY;
  let colliderCount = 0;

  for (const body of ir.bodies) {
    for (const collider of body.colliders) {
      const y = computeColliderLowestY(collider);
      if (!Number.isFinite(y)) {
        throw new Error(`Non-finite lowest Y computed for collider "${collider.colliderId}"`);
      }
      if (y < lowestY) {
        lowestY = y;
      }
      colliderCount += 1;
    }
  }

  if (colliderCount === 0 || !Number.isFinite(lowestY)) {
    throw new Error('MachineIR must contain at least one collider to compute lowest Y');
  }

  return lowestY;
}

// ---------------------------------------------------------------------------
// MachineIR -> PhysicsAdapter Mapping
// ---------------------------------------------------------------------------

/**
 * Maps a validated MachineIR into a PhysicsAdapter world at the deterministic spawn pose
 * defined by `env` (Spec 5 #6, #7, #8 and Section 8.2), registering all bodies, colliders,
 * movable joints, and explicit collider-pair exclusions in canonical order.
 */
export function mapMachineIrToAdapter(
  adapter: PhysicsAdapter,
  ir: MachineIR,
  env: EnvironmentSpec,
  options?: {
    ccdEnabled?: boolean;
    defaultRestitution?: number;
    envColliderIds?: ReadonlySet<string>;
    activeEvents?: ActiveEventsMode;
  },
): MappedMachine {
  const ccdEnabled = options?.ccdEnabled ?? true;
  const defaultRestitution = options?.defaultRestitution ?? DEFAULT_RESTITUTION;

  const lowestY = computeMachineLowestY(ir);
  const offsetX = env.spawnComXZ[0] - ir.metrics.centerOfMass[0];
  const offsetY = env.groundY + SPAWN_GROUND_CLEARANCE_M - lowestY;
  const offsetZ = env.spawnComXZ[1] - ir.metrics.centerOfMass[2];

  const spawnOffset: ReadonlyVec3 = [offsetX, offsetY, offsetZ];
  const initialCom: ReadonlyVec3 = [
    ir.metrics.centerOfMass[0] + offsetX,
    ir.metrics.centerOfMass[1] + offsetY,
    ir.metrics.centerOfMass[2] + offsetZ,
  ];

  // 1. Create dynamic rigid bodies in exact ir.bodies order
  const bodies: MappedBodyInfo[] = [];
  const bodyById = new Map<string, MappedBodyInfo>();
  const parts: MappedPartInfo[] = [];
  const partById = new Map<string, MappedPartInfo>();
  const colliders: MappedColliderInfo[] = [];
  const colliderById = new Map<string, MappedColliderInfo>();
  const machineColliderIdSet = new Set<string>();

  for (let bodyIndex = 0; bodyIndex < ir.bodies.length; bodyIndex += 1) {
    const b = ir.bodies[bodyIndex]!;

    adapter.createBody({
      id: b.bodyId,
      type: 'dynamic',
      translation: [
        b.centerOfMass[0] + offsetX,
        b.centerOfMass[1] + offsetY,
        b.centerOfMass[2] + offsetZ,
      ],
      rotation: IDENTITY_QUAT,
      linvel: ZERO_VEC3,
      angvel: ZERO_VEC3,
      ccdEnabled,
      explicitMassProperties: {
        mass: b.massKg,
        centerOfMass: ZERO_VEC3,
        principalAngularInertia: b.principalInertia,
        angularInertiaLocalFrame: b.principalAxesQuat,
      },
    });

    const bodyInfo: MappedBodyInfo = {
      bodyIndex,
      bodyId: b.bodyId,
      isRoot: b.isRoot,
      massKg: b.massKg,
      partIds: [...b.partIds],
    };
    bodies.push(bodyInfo);
    bodyById.set(b.bodyId, bodyInfo);

    // Track per-part collider IDs in exact body.colliders order
    const colliderIdsByPart = new Map<string, string[]>();

    // 2. Create colliders in exact body/collider order
    for (const c of b.colliders) {
      const shape: ColliderShapeSpec =
        c.shape.kind === 'box'
          ? {
              kind: 'box',
              halfExtents: [c.shape.size[0] / 2, c.shape.size[1] / 2, c.shape.size[2] / 2],
            }
          : {
              kind: 'cylinderX',
              halfLength: c.shape.length / 2,
              radius: c.shape.radius,
            };

      adapter.createCollider({
        id: c.colliderId,
        bodyId: b.bodyId,
        shape,
        localTranslation: c.localPosition,
        localRotation: c.localRotation,
        frictionMu: TERRAIN_MATERIAL_MU[c.contactMaterial],
        restitution: defaultRestitution,
        density: 0,
        activeEvents: options?.activeEvents ?? 'all',
      });

      const colliderIndex = colliders.length;
      const colliderInfo: MappedColliderInfo = {
        colliderIndex,
        colliderId: c.colliderId,
        bodyIndex,
        bodyId: b.bodyId,
        partId: c.partId,
        ownerKind: c.ownerKind,
        contactMaterial: c.contactMaterial,
      };
      colliders.push(colliderInfo);
      colliderById.set(c.colliderId, colliderInfo);
      machineColliderIdSet.add(c.colliderId);

      let partColliderList = colliderIdsByPart.get(c.partId);
      if (partColliderList === undefined) {
        partColliderList = [];
        colliderIdsByPart.set(c.partId, partColliderList);
      }
      partColliderList.push(c.colliderId);
    }

    for (const p of b.parts) {
      const partInfo: MappedPartInfo = {
        partId: p.partId,
        partKind: p.partKind,
        bodyIndex,
        bodyId: b.bodyId,
        localPosition: p.localPosition,
        localRotation: p.localRotation,
        colliderIds: colliderIdsByPart.get(p.partId) ?? [],
      };
      parts.push(partInfo);
      partById.set(p.partId, partInfo);
    }
  }

  // 3. Create movable joints in exact ir.movableJoints order (NEVER blanket-disable contacts!)
  const joints: MappedJointInfo[] = [];
  const jointById = new Map<string, MappedJointInfo>();
  const continuousHingeJointIndices: number[] = [];

  for (let jointIndex = 0; jointIndex < ir.movableJoints.length; jointIndex += 1) {
    const j = ir.movableJoints[jointIndex]!;
    const bodyInfoA = bodyById.get(j.bodyA);
    const bodyInfoB = bodyById.get(j.bodyB);
    if (bodyInfoA === undefined || bodyInfoB === undefined) {
      throw new Error(
        `Movable joint "${j.jointId}" references unknown body (${j.bodyA}, ${j.bodyB})`,
      );
    }

    let isContinuousHinge = false;
    let zeroOffsetM = 0;

    if (j.kind === 'hinge') {
      adapter.createJoint({
        id: j.jointId,
        kind: 'revolute',
        bodyA: j.bodyA,
        bodyB: j.bodyB,
        anchorA: j.anchorA,
        anchorB: j.anchorB,
        axisA: j.axisA,
        axisB: j.axisB,
        limits: j.limit,
        contactsEnabled: true,
      });
      isContinuousHinge = j.limit === null;
      if (isContinuousHinge) {
        continuousHingeJointIndices.push(jointIndex);
      }
    } else {
      zeroOffsetM = j.s1?.initialSeparationM ?? DEFAULT_S1_SEPARATION_M;
      adapter.createJoint({
        id: j.jointId,
        kind: 'prismatic',
        bodyA: j.bodyA,
        bodyB: j.bodyB,
        anchorA: j.anchorA,
        anchorB: j.anchorB,
        axis: j.axisA,
        zeroOffsetM,
        limits: j.limit,
        contactsEnabled: true,
      });
    }

    const jointInfo: MappedJointInfo = {
      jointIndex,
      jointId: j.jointId,
      kind: j.kind,
      bodyIndexA: bodyInfoA.bodyIndex,
      bodyIndexB: bodyInfoB.bodyIndex,
      bodyA: j.bodyA,
      bodyB: j.bodyB,
      anchorA: j.anchorA,
      anchorB: j.anchorB,
      axisA: j.axisA,
      axisB: j.axisB,
      limit: j.limit,
      isContinuousHinge,
      spring: j.spring ? { k: j.spring.k, c: j.spring.c, rest: j.spring.rest } : null,
      zeroOffsetM,
    };
    joints.push(jointInfo);
    jointById.set(j.jointId, jointInfo);
  }

  // 4. Register every explicit collider-pair exclusion via PhysicsHooks
  for (const pair of ir.excludedColliderPairs) {
    adapter.setExcludedColliderPair(pair.colliderA, pair.colliderB, true);
  }

  // 5. Populate actuator metadata from @forge-arena/catalog
  const actuators: MappedActuatorInfo[] = [];
  const actuatorById = new Map<string, MappedActuatorInfo>();
  const actuatorByJointId = new Map<string, MappedActuatorInfo>();

  for (let actuatorIndex = 0; actuatorIndex < ir.actuators.length; actuatorIndex += 1) {
    const a = ir.actuators[actuatorIndex]!;
    const jointInfo = jointById.get(a.jointId);
    if (jointInfo === undefined) {
      throw new Error(`Actuator "${a.actuatorId}" references unknown joint "${a.jointId}"`);
    }
    if (!isMotorSku(a.sku)) {
      throw new Error(`Actuator "${a.actuatorId}" references unknown motor SKU "${a.sku}"`);
    }
    if (!isGearRatio(a.ratio)) {
      throw new Error(`Actuator "${a.actuatorId}" references unsupported gear ratio ${a.ratio}`);
    }

    const motorSpec = MOTORS[a.sku];
    const gearSpec = GEAR_UNITS[a.ratio];

    const actuatorInfo: MappedActuatorInfo = {
      actuatorIndex,
      actuatorId: a.actuatorId,
      jointIndex: jointInfo.jointIndex,
      jointId: a.jointId,
      motorPartId: a.motorPartId,
      bodyA: a.bodyA,
      bodyB: a.bodyB,
      sku: motorSpec.sku,
      ratio: gearSpec.ratio,
      ratedPowerW: motorSpec.ratedPowerW,
      maxTorqueNm: motorSpec.maxTorqueNm,
      resistanceOhm: motorSpec.resistanceOhm,
      ktNmPerA: motorSpec.kt,
      keVsPerRad: motorSpec.ke,
      gearEfficiency: gearSpec.efficiency,
    };
    actuators.push(actuatorInfo);
    actuatorById.set(a.actuatorId, actuatorInfo);
    actuatorByJointId.set(a.jointId, actuatorInfo);
  }

  // 6. Populate sensor metadata
  const sensors: MappedSensorInfo[] = [];
  for (let sensorIndex = 0; sensorIndex < ir.sensors.length; sensorIndex += 1) {
    const s = ir.sensors[sensorIndex]!;
    const linkedJoint = s.jointId !== undefined ? jointById.get(s.jointId) : undefined;
    const sensorInfo: MappedSensorInfo = {
      sensorIndex,
      sensorId: s.sensorId,
      kind: s.kind as SensorKind,
      targetId: s.targetId,
      bodyId: s.bodyId,
      partId: s.partId,
      jointId: s.jointId,
      actuatorId: s.actuatorId,
      isContinuousJoint: linkedJoint?.isContinuousHinge ?? false,
    };
    sensors.push(sensorInfo);
  }

  const environmentColliderIdSet =
    options?.envColliderIds !== undefined
      ? new Set<string>(options.envColliderIds)
      : new Set<string>(env.colliders.map((c) => c.id));

  const batteryCapacityJ = ir.metrics.batteryEnergyJ;
  const batteryMaxDischargeW = ir.metrics.batteryPowerW;
  const hasBattery =
    parts.some((p) => p.partKind === 'battery') || batteryCapacityJ > 0;
  const hasComputer = parts.some((p) => p.partKind === 'computer');

  return {
    ir,
    spawnOffset,
    initialCom,
    bodies,
    bodyById,
    parts,
    partById,
    colliders,
    colliderById,
    machineColliderIdSet,
    environmentColliderIdSet,
    joints,
    jointById,
    continuousHingeJointIndices,
    actuators,
    actuatorById,
    actuatorByJointId,
    sensors,
    hasBattery,
    batteryCapacityJ,
    batteryMaxDischargeW,
    hasComputer,
  };
}
