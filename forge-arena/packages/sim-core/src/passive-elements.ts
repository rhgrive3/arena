/**
 * FORGE ARENA — Passive Brake, Bearing Resistance, Slider Spring-Damper Forces & Mechanical Energy
 * Compliant with Design Spec v1.3 Sections 6.2.5 and 6.3.
 *
 * Pure deterministic module: zero DOM, Three.js, Node built-ins, wall clock, Math.random,
 * or direct Rapier imports (interacts exclusively through PhysicsAdapter and @forge-arena/math).
 */

import {
  assertFinite,
  normalizeZero,
  quatConjugate,
  quatMultiply,
  quatRotateVec3,
} from '@forge-arena/math';
import type { PhysicsAdapter, Vec3 } from '@forge-arena/physics-rapier';
import type { PhysicsStateReader } from './tick-readback';
import {
  BEARING_DAMPING_FACTOR,
  BEARING_RESISTANCE_MAX_NM,
  PASSIVE_BRAKE_DAMPING_FACTOR,
  type MappedActuatorInfo,
  type MappedMachine,
} from './types';

/** Default gravitational acceleration magnitude along world Y in m/s^2 (Spec 3.1). */
export const DEFAULT_GRAVITY_MAGNITUDE_MPS2 = 9.80665;

/**
 * Minimal structural view of a controller actuator command required for passive braking.
 * Structurally compatible with `VmOutputCommand`.
 */
export interface PassiveBrakeCommandLike {
  readonly mode: 'neutral' | 'drive' | 'brake';
  readonly brake: number;
  readonly drive?: number;
  readonly actuatorId?: string;
}

export interface PassiveBrakeCacheEntry {
  readonly maxTorque: number;
  readonly damping: number;
}

export interface SliderSpringDamperResult {
  readonly totalSpringEnergyJ: number;
  readonly maxSpringForceN: number;
}

export interface MechanicalAndSpringEnergy {
  readonly kineticEnergyJ: number;
  readonly potentialEnergyJ: number;
  readonly springEnergyJ: number;
  readonly totalMechanicalEnergyJ: number;
}

function assertNonNegativeFinite(value: number, label: string): number {
  const finite = assertFinite(value, label);
  if (finite < 0) {
    throw new RangeError(`${label} must be >= 0, got ${finite}`);
  }
  return finite;
}

function assertFiniteVec3(vec: readonly [number, number, number], label: string): readonly [number, number, number] {
  return [
    assertFinite(vec[0], `${label}[0]`),
    assertFinite(vec[1], `${label}[1]`),
    assertFinite(vec[2], `${label}[2]`),
  ];
}

function assertFiniteQuat(
  quat: readonly [number, number, number, number],
  label: string,
): readonly [number, number, number, number] {
  return [
    assertFinite(quat[0], `${label}[0]`),
    assertFinite(quat[1], `${label}[1]`),
    assertFinite(quat[2], `${label}[2]`),
    assertFinite(quat[3], `${label}[3]`),
  ];
}

/**
 * Computes the maximum passive brake torque on a revolute joint (Spec 6.2.5):
 *   b = clamp(brakeFactor, 0, 1)
 *   tau_brake_max = b * g * tau_max * eta
 */
export function computePassiveBrakeMaxTorqueNm(
  actuator: MappedActuatorInfo,
  brakeFactor: number,
): number {
  const finiteBrake = assertFinite(brakeFactor, `brakeFactor(${actuator.actuatorId})`);
  const ratio = assertNonNegativeFinite(actuator.ratio, `actuator.ratio(${actuator.actuatorId})`);
  const maxTorqueNm = assertNonNegativeFinite(
    actuator.maxTorqueNm,
    `actuator.maxTorqueNm(${actuator.actuatorId})`,
  );
  const gearEfficiency = assertNonNegativeFinite(
    actuator.gearEfficiency,
    `actuator.gearEfficiency(${actuator.actuatorId})`,
  );

  const clampedBrake = finiteBrake <= 0 ? 0 : finiteBrake >= 1 ? 1 : finiteBrake;
  const maxBrakeTorque = clampedBrake * ratio * maxTorqueNm * gearEfficiency;
  return assertFinite(maxBrakeTorque, `passiveBrakeMaxTorqueNm(${actuator.actuatorId})`);
}

/**
 * Applies passive brake and bearing resistance constraints across all mapped joints in canonical order
 * (Spec 6.2.5 & 6.3).
 *
 * - Hinge joints:
 *   - When `powerAvailable` is true, an actuator is attached, and its command is `{ mode: 'brake', brake > 0 }`:
 *     sets ForceBased zero-velocity passive brake with torque `computePassiveBrakeMaxTorqueNm + bearing`
 *     and `PASSIVE_BRAKE_DAMPING_FACTOR`.
 *   - Otherwise (no actuator, power off, neutral/drive mode, or brake == 0):
 *     sets bearing resistance with `bearing` and `BEARING_DAMPING_FACTOR` when `bearing > 0`,
 *     or clears passive brake when `bearing === 0`.
 * - Slider joints:
 *   - Always clears passive brake so slider springs operate cleanly without artificial drag.
 */
export function applyPassiveBrakesAndBearingResistance(
  adapter: PhysicsAdapter,
  mapped: MappedMachine,
  commandsByActuatorId: ReadonlyMap<string, PassiveBrakeCommandLike>,
  powerAvailable: boolean,
  bearingResistanceNm?: number,
  passiveBrakeCache?: Map<string, PassiveBrakeCacheEntry>,
): void {
  const bearing = assertNonNegativeFinite(
    bearingResistanceNm ?? BEARING_RESISTANCE_MAX_NM,
    'bearingResistanceNm',
  );
  if (bearing > BEARING_RESISTANCE_MAX_NM) {
    throw new RangeError(
      `bearingResistanceNm (${bearing}) exceeds normative maximum ${BEARING_RESISTANCE_MAX_NM} N*m`,
    );
  }

  const applyTarget = (jointId: string, maxTorque: number, damping: number): void => {
    if (passiveBrakeCache !== undefined) {
      const cached = passiveBrakeCache.get(jointId);
      if (cached !== undefined && cached.maxTorque === maxTorque && cached.damping === damping) {
        return;
      }
      if (maxTorque > 0 || damping > 0) {
        adapter.setPassiveBrake(jointId, maxTorque, damping);
      } else {
        adapter.clearPassiveBrake(jointId);
      }
      passiveBrakeCache.set(jointId, { maxTorque, damping });
      return;
    }

    if (maxTorque > 0 || damping > 0) {
      adapter.setPassiveBrake(jointId, maxTorque, damping);
    } else {
      adapter.clearPassiveBrake(jointId);
    }
  };

  for (const joint of mapped.joints) {
    if (joint.kind === 'hinge') {
      const actuator = mapped.actuatorByJointId.get(joint.jointId);
      let appliedActiveBrake = false;

      if (powerAvailable && actuator) {
        const cmd = commandsByActuatorId.get(actuator.actuatorId);
        if (cmd?.mode === 'brake') {
          const brakeValue = assertFinite(cmd.brake, `cmd.brake(${actuator.actuatorId})`);
          if (brakeValue > 0) {
            const brakeTorque = assertFinite(
              computePassiveBrakeMaxTorqueNm(actuator, brakeValue) + bearing,
              `totalBrakeTorqueNm(${joint.jointId})`,
            );
            applyTarget(joint.jointId, brakeTorque, PASSIVE_BRAKE_DAMPING_FACTOR);
            appliedActiveBrake = true;
          }
        }
      }

      if (!appliedActiveBrake) {
        if (bearing > 0) {
          applyTarget(joint.jointId, bearing, BEARING_DAMPING_FACTOR);
        } else {
          applyTarget(joint.jointId, 0, 0);
        }
      }
    } else if (joint.kind === 'slider') {
      applyTarget(joint.jointId, 0, 0);
    }
  }
}

/**
 * Evaluates and applies equal-and-opposite linear spring-damper forces at the world anchors
 * of every slider joint configured with a spring (Spec 6.3):
 *   F = -k * (x - rest) - c * v
 * applied as +F * worldAxis at worldAnchorB on bodyB and -F * worldAxis at worldAnchorA on bodyA.
 */
export function applySliderSpringDamperForces(
  adapter: PhysicsAdapter,
  mapped: MappedMachine,
  reader: PhysicsStateReader = adapter,
): SliderSpringDamperResult {
  let totalSpringEnergyJ = 0;
  let maxSpringForceN = 0;

  for (const joint of mapped.joints) {
    if (joint.kind !== 'slider' || joint.spring === null) {
      continue;
    }

    const k = assertNonNegativeFinite(joint.spring.k, `spring.k(${joint.jointId})`);
    const c = assertNonNegativeFinite(joint.spring.c, `spring.c(${joint.jointId})`);
    const rest = assertFinite(joint.spring.rest, `spring.rest(${joint.jointId})`);

    const js = reader.getJointState(joint.jointId);
    const position = assertFinite(js.position, `jointState.position(${joint.jointId})`);
    const velocity = assertFinite(js.velocity, `jointState.velocity(${joint.jointId})`);
    const worldAxis = assertFiniteVec3(js.worldAxis, `jointState.worldAxis(${joint.jointId})`);
    const worldAnchorA = assertFiniteVec3(
      js.worldAnchorA,
      `jointState.worldAnchorA(${joint.jointId})`,
    );
    const worldAnchorB = assertFiniteVec3(
      js.worldAnchorB,
      `jointState.worldAnchorB(${joint.jointId})`,
    );

    const dx = assertFinite(position - rest, `spring.dx(${joint.jointId})`);
    const forceScalar = assertFinite(
      -k * dx - c * velocity,
      `spring.forceScalar(${joint.jointId})`,
    );

    const fbX = assertFinite(worldAxis[0] * forceScalar, `spring.forceB[0](${joint.jointId})`);
    const fbY = assertFinite(worldAxis[1] * forceScalar, `spring.forceB[1](${joint.jointId})`);
    const fbZ = assertFinite(worldAxis[2] * forceScalar, `spring.forceB[2](${joint.jointId})`);

    const forceB: Vec3 = [fbX, fbY, fbZ];
    const forceA: Vec3 = [normalizeZero(-fbX), normalizeZero(-fbY), normalizeZero(-fbZ)];

    adapter.addForceAtPoint(joint.bodyB, forceB, worldAnchorB);
    adapter.addForceAtPoint(joint.bodyA, forceA, worldAnchorA);

    const springEnergy = assertFinite(0.5 * k * dx * dx, `spring.energyJ(${joint.jointId})`);
    totalSpringEnergyJ = assertFinite(
      totalSpringEnergyJ + springEnergy,
      'totalSpringEnergyJ',
    );

    const absForce = Math.abs(forceScalar);
    if (absForce > maxSpringForceN) {
      maxSpringForceN = absForce;
    }
  }

  return {
    totalSpringEnergyJ: assertFinite(totalSpringEnergyJ, 'totalSpringEnergyJ'),
    maxSpringForceN: assertFinite(maxSpringForceN, 'maxSpringForceN'),
  };
}

/**
 * Computes exact translational + rotational kinetic energy, gravitational potential energy,
 * and slider spring elastic potential energy across the mapped machine (Spec 6.2.5 & 6.3).
 */
export function computeMechanicalAndSpringEnergy(
  reader: PhysicsStateReader,
  mapped: MappedMachine,
  gravityY: number = DEFAULT_GRAVITY_MAGNITUDE_MPS2,
): MechanicalAndSpringEnergy {
  const gAbs = Math.abs(assertFinite(gravityY, 'gravityY'));

  let kineticEnergyJ = 0;
  let potentialEnergyJ = 0;

  for (const mappedBody of mapped.bodies) {
    const body = reader.getBodyState(mappedBody.bodyId);

    const mass = assertNonNegativeFinite(body.mass, `body.mass(${mappedBody.bodyId})`);
    const linvel = assertFiniteVec3(body.linvel, `body.linvel(${mappedBody.bodyId})`);
    const angvel = assertFiniteVec3(body.angvel, `body.angvel(${mappedBody.bodyId})`);
    const worldCom = assertFiniteVec3(body.worldCom, `body.worldCom(${mappedBody.bodyId})`);
    const rotation = assertFiniteQuat(body.rotation, `body.rotation(${mappedBody.bodyId})`);
    const inertiaFrame = assertFiniteQuat(
      body.inertiaFrame,
      `body.inertiaFrame(${mappedBody.bodyId})`,
    );
    const principalInertia = assertFiniteVec3(
      body.principalInertia,
      `body.principalInertia(${mappedBody.bodyId})`,
    );
    const ix = assertNonNegativeFinite(
      principalInertia[0],
      `body.principalInertia[0](${mappedBody.bodyId})`,
    );
    const iy = assertNonNegativeFinite(
      principalInertia[1],
      `body.principalInertia[1](${mappedBody.bodyId})`,
    );
    const iz = assertNonNegativeFinite(
      principalInertia[2],
      `body.principalInertia[2](${mappedBody.bodyId})`,
    );

    // Translational kinetic energy: 0.5 * m * |v|^2
    const vSq = linvel[0] * linvel[0] + linvel[1] * linvel[1] + linvel[2] * linvel[2];
    const keTrans = assertFinite(0.5 * mass * vSq, `keTrans(${mappedBody.bodyId})`);

    // Rotational kinetic energy in body principal inertia frame:
    // q_world_principal = q_body * q_inertia_local
    // w_principal = rotate(conj(q_world_principal), angvel_world)
    const qWorldPrincipal = quatMultiply(rotation, inertiaFrame);
    const wPrincipal = quatRotateVec3(quatConjugate(qWorldPrincipal), angvel);
    const keRot = assertFinite(
      0.5 *
        (ix * wPrincipal[0] * wPrincipal[0] +
          iy * wPrincipal[1] * wPrincipal[1] +
          iz * wPrincipal[2] * wPrincipal[2]),
      `keRot(${mappedBody.bodyId})`,
    );

    kineticEnergyJ = assertFinite(kineticEnergyJ + keTrans + keRot, 'kineticEnergyJ');

    // Gravitational potential energy: m * |g_y| * y_com
    const peGrav = assertFinite(mass * gAbs * worldCom[1], `peGrav(${mappedBody.bodyId})`);
    potentialEnergyJ = assertFinite(potentialEnergyJ + peGrav, 'potentialEnergyJ');
  }

  let springEnergyJ = 0;
  for (const joint of mapped.joints) {
    if (joint.kind !== 'slider' || joint.spring === null) {
      continue;
    }

    const k = assertNonNegativeFinite(joint.spring.k, `spring.k(${joint.jointId})`);
    const rest = assertFinite(joint.spring.rest, `spring.rest(${joint.jointId})`);
    const js = reader.getJointState(joint.jointId);
    const position = assertFinite(js.position, `jointState.position(${joint.jointId})`);
    const dx = assertFinite(position - rest, `spring.dx(${joint.jointId})`);

    const peSpring = assertFinite(0.5 * k * dx * dx, `peSpring(${joint.jointId})`);
    springEnergyJ = assertFinite(springEnergyJ + peSpring, 'springEnergyJ');
  }

  const totalMechanicalEnergyJ = assertFinite(
    kineticEnergyJ + potentialEnergyJ + springEnergyJ,
    'totalMechanicalEnergyJ',
  );

  return {
    kineticEnergyJ: assertFinite(kineticEnergyJ, 'kineticEnergyJ'),
    potentialEnergyJ: assertFinite(potentialEnergyJ, 'potentialEnergyJ'),
    springEnergyJ: assertFinite(springEnergyJ, 'springEnergyJ'),
    totalMechanicalEnergyJ,
  };
}
