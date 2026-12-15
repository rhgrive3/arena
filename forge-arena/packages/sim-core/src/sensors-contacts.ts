/**
 * FORGE ARENA — External Contact Tracking, All 22 Sensors & Airtime/Landing Diagnostics
 * Compliant with Design Spec v1.3 Sections 3.2 and 9.1.
 *
 * Pure deterministic module: zero DOM, Three.js, Node built-ins, wall clock,
 * Math.random, or direct Rapier imports.
 */

import {
  normalizeZero,
  controllerMath,
  quatConjugate,
  quatMultiply,
  quatRotateVec3,
  vec3Add,
  vec3Cross,
  vec3Dot,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';
import { quantizeSensorToFixedPoint } from '@forge-arena/protocol';
import type {
  ActiveContactInfo,
  BodyState,
  JointState,
} from '@forge-arena/physics-rapier';
import { readBody, type PhysicsStateReader } from './tick-readback';
import type {
  AirtimeDiagnostics,
  ContactStateSnapshot,
  MappedMachine,
  MappedPartInfo,
} from './types';

const WORLD_UP: ReadonlyVec3 = [0, 1, 0];
const LOCAL_FORWARD: ReadonlyVec3 = [0, 0, -1];
const HEADING_HORIZ_NORM_EPS = 1e-4;

export interface ContactAndAirtimeCheckpoint {
  readonly latched: boolean[];
  readonly now: boolean[];
  readonly airtime: AirtimeDiagnostics;
  readonly wasAirborne: boolean;
  readonly prevBodyLinvels: Array<[string, Vec3]>;
}

/**
 * Tracks per-collider external environment contacts (never propagating across
 * fixed-merged parts on the same rigid body, and strictly ignoring self-contacts)
 * as well as Spec 9.1 airtime and landing diagnostics.
 */
export class ContactAndAirtimeTracker {
  private readonly mapped: MappedMachine;
  private readonly latchedContact: boolean[];
  private readonly contactNow: boolean[];
  private readonly currentOuterTickContact: boolean[];

  private currentAirtimeSubsteps = 0;
  private currentAirtimeS = 0;
  private maxAirtimeS = 0;
  private lastLandingNormalRelVelMps: number | null = null;
  private lastLandingNormalImpulseNs: number | null = null;
  private landingCount = 0;
  private wasAirborne = false;
  private readonly prevBodyLinvels = new Map<string, Vec3>();

  constructor(mapped: MappedMachine, private readonly variableDt = false) {
    this.mapped = mapped;
    const colliderCount = mapped.colliders.length;
    this.latchedContact = new Array<boolean>(colliderCount).fill(false);
    this.contactNow = new Array<boolean>(colliderCount).fill(false);
    this.currentOuterTickContact = new Array<boolean>(colliderCount).fill(false);
  }

  /**
   * Processes active contacts from a single committed physics substep.
   * Only contacts with solverContactCount > 0 between one machine collider and one
   * environment collider are counted.
   */
  recordSubstepContacts(
    activeContacts: readonly ActiveContactInfo[],
    adapter: PhysicsStateReader,
    substepDt: number,
  ): void {
    let hasExternalContact = false;
    let landingRelVelMps: number | null = null;
    let landingImpulseNs: number | null = null;

    const machineSet = this.mapped.machineColliderIdSet;
    const envSet = this.mapped.environmentColliderIdSet;

    for (let i = 0; i < activeContacts.length; i++) {
      const contact = activeContacts[i]!;
      if (contact.solverContactCount <= 0) {
        continue;
      }

      const aIsMachine = machineSet.has(contact.colliderA);
      const bIsEnv = envSet.has(contact.colliderB);
      const bIsMachine = machineSet.has(contact.colliderB);
      const aIsEnv = envSet.has(contact.colliderA);

      if (!((aIsMachine && bIsEnv) || (bIsMachine && aIsEnv))) {
        continue;
      }

      const machineColliderId = aIsMachine ? contact.colliderA : contact.colliderB;
      const colInfo = this.mapped.colliderById.get(machineColliderId);
      if (!colInfo) {
        continue;
      }

      this.latchedContact[colInfo.colliderIndex] = true;
      this.currentOuterTickContact[colInfo.colliderIndex] = true;
      hasExternalContact = true;

      if (this.wasAirborne) {
        // ActiveContactInfo.normal points from colliderA toward colliderB.
        // Orient normal from the machine collider into the environment collider.
        const normalIntoEnv: ReadonlyVec3 = aIsMachine
          ? contact.normal
          : [-contact.normal[0], -contact.normal[1], -contact.normal[2]];

        const prevLinvel = this.prevBodyLinvels.get(colInfo.bodyId);
        if (prevLinvel !== undefined) {
          const relVel = vec3Dot(prevLinvel, normalIntoEnv);
          if (Number.isFinite(relVel)) {
            if (landingRelVelMps === null || relVel > landingRelVelMps) {
              landingRelVelMps = relVel;
            }
          }
        }

        if (Number.isFinite(contact.totalNormalImpulse)) {
          landingImpulseNs = (landingImpulseNs ?? 0) + contact.totalNormalImpulse;
        }
      }
    }

    if (!hasExternalContact) {
      this.currentAirtimeSubsteps += 1;
      const airtimeS = normalizeZero(this.variableDt ? this.currentAirtimeS + substepDt : this.currentAirtimeSubsteps * substepDt);
      this.currentAirtimeS = airtimeS;
      if (airtimeS > this.maxAirtimeS) {
        this.maxAirtimeS = airtimeS;
      }
      this.wasAirborne = true;
    } else if (this.wasAirborne) {
      this.lastLandingNormalRelVelMps =
        landingRelVelMps !== null ? normalizeZero(landingRelVelMps) : null;
      this.lastLandingNormalImpulseNs =
        landingImpulseNs !== null ? normalizeZero(landingImpulseNs) : null;
      this.landingCount += 1;
      this.currentAirtimeSubsteps = 0;
      this.currentAirtimeS = 0;
      this.wasAirborne = false;
    } else {
      this.currentAirtimeSubsteps = 0;
      this.currentAirtimeS = 0;
    }

    // Snapshot current body linear velocities for pre-landing velocity on the next substep.
    for (let i = 0; i < this.mapped.bodies.length; i++) {
      const body = this.mapped.bodies[i]!;
      const bodyState = readBody(adapter,body);
      this.prevBodyLinvels.set(body.bodyId, [
        normalizeZero(bodyState.linvel[0]),
        normalizeZero(bodyState.linvel[1]),
        normalizeZero(bodyState.linvel[2]),
      ]);
    }
  }

  /** Clears per-outer-tick contact accumulator at the start of an outer tick. */
  beginOuterTick(): void {
    this.currentOuterTickContact.fill(false);
  }

  /** Commits the outer tick's accumulated external contacts into `contactNow`. */
  commitOuterTickContacts(): void {
    for (let i = 0; i < this.contactNow.length; i++) {
      this.contactNow[i] = this.currentOuterTickContact[i]!;
    }
  }

  /** Clears control-period contact latches right after control tick sampling (Spec 3.2). */
  clearControlLatches(): void {
    this.latchedContact.fill(false);
  }

  /**
   * Clears contact latches at tick `settlingTicks - 4` so competition tick 0
   * observes the last 4 settling ticks (Spec 3.2).
   */
  resetForSettlingWindow(): void {
    this.latchedContact.fill(false);
  }

  /** Returns an immutable snapshot of per-collider and per-part contact states. */
  getSnapshot(): ContactStateSnapshot {
    const latchedCopy = this.latchedContact.slice();
    const nowCopy = this.contactNow.slice();

    const partLatchedContact: Record<string, boolean> = Object.create(null);
    const partContactNow: Record<string, boolean> = Object.create(null);

    for (let i = 0; i < this.mapped.parts.length; i++) {
      const partId = this.mapped.parts[i]!.partId;
      partLatchedContact[partId] = false;
      partContactNow[partId] = false;
    }

    for (let i = 0; i < this.mapped.colliders.length; i++) {
      const col = this.mapped.colliders[i]!;
      const partId = col.partId;
      if (partLatchedContact[partId] === undefined) {
        partLatchedContact[partId] = false;
      }
      if (partContactNow[partId] === undefined) {
        partContactNow[partId] = false;
      }
      if (latchedCopy[col.colliderIndex]) {
        partLatchedContact[partId] = true;
      }
      if (nowCopy[col.colliderIndex]) {
        partContactNow[partId] = true;
      }
    }

    return {
      latchedContact: latchedCopy,
      contactNow: nowCopy,
      partLatchedContact,
      partContactNow,
    };
  }

  /** Returns current Spec 9.1 airtime and landing diagnostics. */
  getAirtimeDiagnostics(): AirtimeDiagnostics {
    return {
      currentAirtimeSubsteps: this.currentAirtimeSubsteps,
      currentAirtimeS: this.currentAirtimeS,
      maxAirtimeS: this.maxAirtimeS,
      lastLandingNormalRelVelMps: this.lastLandingNormalRelVelMps,
      lastLandingNormalImpulseNs: this.lastLandingNormalImpulseNs,
      landingCount: this.landingCount,
    };
  }

  /** Captures deterministic tracker state for checkpointing/rollback. */
  takeCheckpoint(): ContactAndAirtimeCheckpoint {
    const prevBodyLinvels: Array<[string, Vec3]> = [];
    for (let i = 0; i < this.mapped.bodies.length; i++) {
      const bodyId = this.mapped.bodies[i]!.bodyId;
      const v = this.prevBodyLinvels.get(bodyId);
      if (v !== undefined) {
        prevBodyLinvels.push([bodyId, [v[0], v[1], v[2]]]);
      }
    }
    return {
      latched: this.latchedContact.slice(),
      now: this.contactNow.slice(),
      airtime: this.getAirtimeDiagnostics(),
      wasAirborne: this.wasAirborne,
      prevBodyLinvels,
    };
  }

  /** Restores tracker state from a previously captured checkpoint. */
  restoreCheckpoint(cp: ContactAndAirtimeCheckpoint): void {
    const expectedLen = this.mapped.colliders.length;
    if (cp.latched.length !== expectedLen || cp.now.length !== expectedLen) {
      throw new RangeError(
        `Contact checkpoint length mismatch: expected ${expectedLen}, got latched=${cp.latched.length}, now=${cp.now.length}`,
      );
    }

    for (let i = 0; i < expectedLen; i++) {
      this.latchedContact[i] = Boolean(cp.latched[i]);
      const nowVal = Boolean(cp.now[i]);
      this.contactNow[i] = nowVal;
      this.currentOuterTickContact[i] = nowVal;
    }

    this.currentAirtimeSubsteps = cp.airtime.currentAirtimeSubsteps;
    this.currentAirtimeS = cp.airtime.currentAirtimeS;
    this.maxAirtimeS = cp.airtime.maxAirtimeS;
    this.lastLandingNormalRelVelMps = cp.airtime.lastLandingNormalRelVelMps;
    this.lastLandingNormalImpulseNs = cp.airtime.lastLandingNormalImpulseNs;
    this.landingCount = cp.airtime.landingCount;
    this.wasAirborne = cp.wasAirborne;

    this.prevBodyLinvels.clear();
    for (let i = 0; i < cp.prevBodyLinvels.length; i++) {
      const [bodyId, vel] = cp.prevBodyLinvels[i]!;
      this.prevBodyLinvels.set(bodyId, [
        normalizeZero(vel[0]),
        normalizeZero(vel[1]),
        normalizeZero(vel[2]),
      ]);
    }
  }
}

export interface SampleSensorsParams {
  readonly adapter: PhysicsStateReader;
  readonly mapped: MappedMachine;
  readonly contactSnapshot: ContactStateSnapshot;
  readonly batterySoc: number;
  readonly actuatorCurrentsA: ReadonlyMap<string, number>;
  readonly centerlineX: number;
}

export interface SampledSensorsResult {
  readonly fixedValues: ReadonlyMap<string, bigint>;
  readonly rawValues: ReadonlyMap<string, number>;
}

interface ComputedPartKinematics {
  readonly pWorld: Vec3;
  readonly vPartLocal: Vec3;
  readonly wPartLocal: Vec3;
  readonly upInPartLocal: Vec3;
  readonly fwdWorld: Vec3;
  readonly headingValid: number;
  readonly headingError: number;
}

function assertFiniteTuple(
  tuple: readonly number[],
  sensorId: string,
  fieldLabel: string,
): void {
  for (let i = 0; i < tuple.length; i++) {
    const v = tuple[i]!;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new RangeError(
        `SIM_NUMERICAL_FAILURE: non-finite sensor "${sensorId}" input ${fieldLabel}[${i}]=${String(v)}`,
      );
    }
  }
}

function computePartKinematics(
  part: MappedPartInfo,
  bodyState: BodyState,
  sensorId: string,
  fixedPoint: boolean,
): ComputedPartKinematics {
  assertFiniteTuple(bodyState.rotation, sensorId, 'body.rotation');
  assertFiniteTuple(bodyState.worldCom, sensorId, 'body.worldCom');
  assertFiniteTuple(bodyState.linvel, sensorId, 'body.linvel');
  assertFiniteTuple(bodyState.angvel, sensorId, 'body.angvel');

  const qPart = quatMultiply(bodyState.rotation, part.localRotation);
  const qPartConj = quatConjugate(qPart);

  // Body origin == COM, so part.localPosition is the offset from body COM to part origin.
  const rWorld = quatRotateVec3(bodyState.rotation, part.localPosition);
  const pWorld = vec3Add(bodyState.worldCom, rWorld);

  const omegaCrossR = vec3Cross(bodyState.angvel, rWorld);
  const vPartWorld = vec3Add(bodyState.linvel, omegaCrossR);
  const vPartLocal = quatRotateVec3(qPartConj, vPartWorld);
  const wPartLocal = quatRotateVec3(qPartConj, bodyState.angvel);

  const upInPartLocal = quatRotateVec3(qPartConj, WORLD_UP);
  const fwdWorld = quatRotateVec3(qPart, LOCAL_FORWARD);

  const horizNorm = Math.hypot(fwdWorld[0], fwdWorld[2]);
  let headingValid: number;
  let headingError: number;
  if (horizNorm < HEADING_HORIZ_NORM_EPS) {
    headingValid = 0;
    headingError = 0;
  } else {
    headingValid = 1;
    headingError = (fixedPoint ? Math.atan2 : controllerMath.atan2)(fwdWorld[0], -fwdWorld[2]);
  }

  return {
    pWorld,
    vPartLocal,
    wPartLocal,
    upInPartLocal,
    fwdWorld,
    headingValid,
    headingError,
  };
}

/**
 * Samples all 22 Spec 3.2 sensor kinds from the live physics adapter, contact snapshot,
 * battery state, and actuator currents, verifies finiteness on every raw reading before
 * quantization, and quantizes into Controller VM fixed-point integers (scale 10^6).
 */
export function sampleSensorsToFixedPoint(params: SampleSensorsParams): SampledSensorsResult {
  return sampleSensors(params, true);
}

/** v1.4 reads finite native Float64 values without running the legacy fixed-point quantizer. */
export function sampleSensorsFloat64(params: SampleSensorsParams): ReadonlyMap<string, number> {
  return sampleSensors(params, false).rawValues;
}

function sampleSensors(params: SampleSensorsParams, fixedPoint: boolean): SampledSensorsResult {
  const { adapter, mapped, contactSnapshot, batterySoc, actuatorCurrentsA, centerlineX } = params;

  const fixedValues = new Map<string, bigint>();
  const rawValues = new Map<string, number>();

  const bodyStateCache = new Map<string, BodyState>();
  const jointStateCache = new Map<string, JointState>();
  const partKinematicsCache = new Map<string, ComputedPartKinematics>();

  const getBodyStateCached = (bodyId: string): BodyState => {
    let state = bodyStateCache.get(bodyId);
    if (state === undefined) {
      state = adapter.getBodyState(bodyId);
      bodyStateCache.set(bodyId, state);
    }
    return state;
  };

  const getJointStateCached = (jointId: string): JointState => {
    let state = jointStateCache.get(jointId);
    if (state === undefined) {
      state = adapter.getJointState(jointId);
      jointStateCache.set(jointId, state);
    }
    return state;
  };

  const getPartKinematicsCached = (partId: string, sensorId: string): ComputedPartKinematics => {
    let kin = partKinematicsCache.get(partId);
    if (kin === undefined) {
      const part = mapped.partById.get(partId);
      if (!part) {
        throw new RangeError(
          `SIM_NUMERICAL_FAILURE: unknown part "${partId}" referenced by sensor "${sensorId}"`,
        );
      }
      const bodyState = getBodyStateCached(part.bodyId);
      kin = computePartKinematics(part, bodyState, sensorId, fixedPoint);
      partKinematicsCache.set(partId, kin);
    }
    return kin;
  };

  for (let i = 0; i < mapped.sensors.length; i++) {
    const sensor = mapped.sensors[i]!;
    let raw: number;

    switch (sensor.kind) {
      case 'jointPosition': {
        const jointId = sensor.jointId ?? sensor.targetId;
        raw = getJointStateCached(jointId).position;
        break;
      }
      case 'jointVelocity': {
        const jointId = sensor.jointId ?? sensor.targetId;
        raw = getJointStateCached(jointId).velocity;
        break;
      }
      case 'bodyLinearVelocityX': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).vPartLocal[0];
        break;
      }
      case 'bodyLinearVelocityY': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).vPartLocal[1];
        break;
      }
      case 'bodyLinearVelocityZ': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).vPartLocal[2];
        break;
      }
      case 'bodyAngularVelocityX': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).wPartLocal[0];
        break;
      }
      case 'bodyAngularVelocityY': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).wPartLocal[1];
        break;
      }
      case 'bodyAngularVelocityZ': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).wPartLocal[2];
        break;
      }
      case 'bodyUpDot': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).upInPartLocal[1];
        break;
      }
      case 'bodyUpX': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).upInPartLocal[0];
        break;
      }
      case 'bodyUpY': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).upInPartLocal[1];
        break;
      }
      case 'bodyUpZ': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).upInPartLocal[2];
        break;
      }
      case 'bodyForwardX': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).fwdWorld[0];
        break;
      }
      case 'bodyForwardY': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).fwdWorld[1];
        break;
      }
      case 'bodyForwardZ': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).fwdWorld[2];
        break;
      }
      case 'headingError': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).headingError;
        break;
      }
      case 'headingValid': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).headingValid;
        break;
      }
      case 'lateralError': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = getPartKinematicsCached(partId, sensor.sensorId).pWorld[0] - centerlineX;
        break;
      }
      case 'batterySoc': {
        raw = batterySoc;
        break;
      }
      case 'contact': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = contactSnapshot.partLatchedContact[partId] ? 1 : 0;
        break;
      }
      case 'contactNow': {
        const partId = sensor.partId ?? sensor.targetId;
        raw = contactSnapshot.partContactNow[partId] ? 1 : 0;
        break;
      }
      case 'motorCurrent': {
        const actuatorId = sensor.actuatorId ?? sensor.targetId;
        raw = actuatorCurrentsA.get(actuatorId) ?? 0;
        break;
      }
      default: {
        const exhaustive: never = sensor.kind;
        throw new RangeError(
          `SIM_NUMERICAL_FAILURE: unsupported sensor kind "${String(exhaustive)}" for sensor "${sensor.sensorId}"`,
        );
      }
    }

    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new RangeError(
        `SIM_NUMERICAL_FAILURE: non-finite sensor "${sensor.sensorId}" (${sensor.kind}): ${String(raw)}`,
      );
    }

    const angle = sensor.kind === 'headingError' || (sensor.kind === 'jointPosition' && sensor.isContinuousJoint);
    const normalizedRaw = normalizeZero(!fixedPoint && angle && raw === Math.PI ? -Math.PI : raw);
    rawValues.set(sensor.sensorId, normalizedRaw);
    if (fixedPoint) {
      const fixed = quantizeSensorToFixedPoint(sensor.kind, normalizedRaw, {
        isContinuousJoint: sensor.isContinuousJoint,
      });
      fixedValues.set(sensor.sensorId, fixed);
    }
  }

  return {
    fixedValues,
    rawValues,
  };
}
