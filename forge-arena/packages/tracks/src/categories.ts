/**
 * FORGE ARENA — DESIGN & CONTROL Competition Category Assets and Validators
 * Conforms to FORGE_ARENA_design_v1.3.md Section 7.1 and PH28.
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import {
  quatNormalize,
  quatRotateVec3,
  sha256Hex,
  vec3Dot,
  vec3Norm,
  type ReadonlyVec3,
} from '@forge-arena/math';
import {
  serializeJcs,
  type ActuatorInput,
  type HingeJointInput,
  type JointInput,
  type NormalizedMachine,
  type PartInput,
  type SensorInput,
} from '@forge-arena/protocol';

/** Required root part ID for DESIGN category submissions (Spec 7.1). */
export const DESIGN_REQUIRED_ROOT_ID = 'chassis' as const;

/** Exact sorted actuator IDs required for DESIGN category submissions (Spec 7.1). */
export const DESIGN_REQUIRED_ACTUATOR_IDS = Object.freeze([
  'driveL',
  'driveR',
  'driveRearL',
  'driveRearR',
] as const);

export type DesignActuatorId = (typeof DESIGN_REQUIRED_ACTUATOR_IDS)[number];

/** Exact fixed sensors required for DESIGN category submissions (Spec 7.1, sorted by ASCII id). */
export const DESIGN_REQUIRED_SENSORS: readonly SensorInput[] = Object.freeze([
  Object.freeze({ id: 'heading', kind: 'headingError', target: 'chassis' }),
  Object.freeze({ id: 'lat', kind: 'lateralError', target: 'chassis' }),
  Object.freeze({ id: 'valid', kind: 'headingValid', target: 'chassis' }),
]);

/** Tolerance for unit axis dot-product alignment (1 - dot <= 1e-5, ~0.25 deg) and identity quaternion checks. */
const AXIS_ALIGNMENT_TOL = 1e-5;

const LOCAL_POS_X: ReadonlyVec3 = Object.freeze([1, 0, 0] as const);
const WORLD_POS_X: ReadonlyVec3 = Object.freeze([1, 0, 0] as const);
const WORLD_NEG_X: ReadonlyVec3 = Object.freeze([-1, 0, 0] as const);

/** Extracted common controller asset for the DESIGN category (Spec 7.1). */
export interface DesignControllerAsset {
  readonly controller: NormalizedMachine['controller'];
  readonly canonicalJson: string;
  readonly designControllerHash: string;
}

/** Normalized machine structure excluding `name` and `controller` for the CONTROL category (Spec 7.1). */
export type ControlMachineTemplate = Omit<NormalizedMachine, 'name' | 'controller'>;

/** Extracted common machine template asset for the CONTROL category (Spec 7.1). */
export interface ControlMachineTemplateAsset {
  readonly template: ControlMachineTemplate;
  readonly canonicalJson: string;
  readonly controlTemplateHash: string;
}

/** Validation outcome for DESIGN category submissions. */
export interface DesignCategoryValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly controllerHash: string;
}

/** Validation outcome for CONTROL category submissions. */
export interface ControlCategoryValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly templateHash: string;
}

function unitVec3(v: ReadonlyVec3): ReadonlyVec3 | null {
  const n = vec3Norm(v);
  if (!Number.isFinite(n) || n <= 1e-12) {
    return null;
  }
  return [v[0] / n, v[1] / n, v[2] / n];
}

function isIdentityRotation(q: readonly [number, number, number, number]): boolean {
  let unit: [number, number, number, number];
  try {
    unit = quatNormalize(q);
  } catch {
    return false;
  }
  return (
    Math.abs(unit[0]) <= AXIS_ALIGNMENT_TOL &&
    Math.abs(unit[1]) <= AXIS_ALIGNMENT_TOL &&
    Math.abs(unit[2]) <= AXIS_ALIGNMENT_TOL &&
    Math.abs(Math.abs(unit[3]) - 1) <= AXIS_ALIGNMENT_TOL
  );
}

function isAlignedWithAxis(v: ReadonlyVec3, expected: ReadonlyVec3): boolean {
  const u = unitVec3(v);
  if (u === null) {
    return false;
  }
  return vec3Dot(u, expected) >= 1 - AXIS_ALIGNMENT_TOL;
}

function getWheelLateralXInChassisFrame(
  wheelPos: ReadonlyVec3,
  chassisPart: PartInput | undefined,
): number {
  if (chassisPart === undefined) {
    return wheelPos[0];
  }
  const delta: ReadonlyVec3 = [
    wheelPos[0] - chassisPart.pose.p[0],
    wheelPos[1] - chassisPart.pose.p[1],
    wheelPos[2] - chassisPart.pose.p[2],
  ];
  try {
    const qUnit = quatNormalize(chassisPart.pose.q);
    const qInv: readonly [number, number, number, number] = [-qUnit[0], -qUnit[1], -qUnit[2], qUnit[3]];
    return quatRotateVec3(qInv, delta)[0];
  } catch {
    return delta[0];
  }
}

function extractControlTemplateObject(machine: NormalizedMachine): ControlMachineTemplate {
  return {
    schemaVersion: machine.schemaVersion,
    catalogVersion: machine.catalogVersion,
    root: machine.root,
    parts: machine.parts,
    joints: machine.joints,
    actuators: machine.actuators,
    sensors: machine.sensors,
  };
}

/**
 * Extract the common DESIGN category controller asset (`design-controller.json` equivalent)
 * from the normalized Reference Rover and compute its canonical RFC 8785 JCS SHA-256 hash.
 */
export function extractDesignControllerAsset(
  referenceRoverNormalized: NormalizedMachine,
): DesignControllerAsset {
  const controller = referenceRoverNormalized.controller;
  const canonicalJson = serializeJcs(controller);
  const designControllerHash = sha256Hex(canonicalJson);
  return Object.freeze({
    controller,
    canonicalJson,
    designControllerHash,
  });
}

/**
 * Validate a normalized machine submission against DESIGN category rules (Spec 7.1 & PH28):
 * - `controller` JCS SHA-256 matches `referenceDesignControllerHash`
 * - `root === 'chassis'` and `chassis` initial local axes align with world axes (identity quaternion)
 * - Exact 4 actuators `['driveL', 'driveR', 'driveRearL', 'driveRearR']` (no missing/extra)
 * - Each actuator drives a distinct wheel via a distinct hinge joint (`joint.a === motor`, `joint.b === wheel`)
 * - Right wheels have `x > 0`, left wheels have `x < 0`
 * - Front wheels have `s > rear s` (where `s = -z`) on both left and right sides
 * - Hinge (`axisA`, `axisB`) and motor output (`local +X`) axes in initial machine frame are `+X` on right and `-X` on left
 * - Exact fixed sensors (`heading`, `lat`, `valid` matching Reference Rover kind/target/id; no missing/extra)
 */
export function validateDesignCategorySubmission(
  submission: NormalizedMachine,
  referenceDesignControllerHash: string,
): DesignCategoryValidationResult {
  const errors: string[] = [];

  // 1. Controller identity hash check
  const controllerHash = sha256Hex(serializeJcs(submission.controller));
  if (controllerHash !== referenceDesignControllerHash) {
    errors.push(
      `DESIGN controller hash mismatch: expected ${referenceDesignControllerHash}, got ${controllerHash}`,
    );
  }

  // Index parts and joints using Maps (immune to prototype pollution)
  const partsById = new Map<string, PartInput>();
  for (let i = 0; i < submission.parts.length; i++) {
    const part = submission.parts[i]!;
    partsById.set(part.id, part);
  }
  const jointsById = new Map<string, JointInput>();
  for (let i = 0; i < submission.joints.length; i++) {
    const joint = submission.joints[i]!;
    jointsById.set(joint.id, joint);
  }

  // 2. Root === 'chassis' with identity orientation
  if (submission.root !== DESIGN_REQUIRED_ROOT_ID) {
    errors.push(
      `DESIGN submission root must be "${DESIGN_REQUIRED_ROOT_ID}", got "${submission.root}"`,
    );
  }
  const chassisPart = partsById.get(DESIGN_REQUIRED_ROOT_ID);
  if (chassisPart === undefined) {
    errors.push(`DESIGN submission is missing required root part "${DESIGN_REQUIRED_ROOT_ID}"`);
  } else if (!isIdentityRotation(chassisPart.pose.q)) {
    errors.push(
      `DESIGN root part "${DESIGN_REQUIRED_ROOT_ID}" initial local axes must align with world axes (identity quaternion)`,
    );
  }

  // 3. Exact 4 actuators in sorted order: ['driveL', 'driveR', 'driveRearL', 'driveRearR']
  const actuatorsById = new Map<string, ActuatorInput>();
  const actualActuatorIds: string[] = [];
  for (let i = 0; i < submission.actuators.length; i++) {
    const act = submission.actuators[i]!;
    actualActuatorIds.push(act.id);
    actuatorsById.set(act.id, act);
  }
  const sortedActualActuatorIds = [...actualActuatorIds].sort();
  const actuatorsExactMatch =
    sortedActualActuatorIds.length === DESIGN_REQUIRED_ACTUATOR_IDS.length &&
    DESIGN_REQUIRED_ACTUATOR_IDS.every((id, idx) => sortedActualActuatorIds[idx] === id);

  if (!actuatorsExactMatch) {
    errors.push(
      `DESIGN actuators must be exactly [${DESIGN_REQUIRED_ACTUATOR_IDS.join(', ')}], got [${sortedActualActuatorIds.join(', ')}]`,
    );
  }

  // 4. Validate each required actuator's motor, hinge joint, driven wheel, position, and axes
  const usedMotorIds = new Set<string>();
  const usedJointIds = new Set<string>();
  const usedWheelIds = new Set<string>();
  const drivenWheelByActuator = new Map<DesignActuatorId, PartInput>();

  for (let i = 0; i < DESIGN_REQUIRED_ACTUATOR_IDS.length; i++) {
    const actuatorId = DESIGN_REQUIRED_ACTUATOR_IDS[i]!;
    const actuator = actuatorsById.get(actuatorId);
    if (actuator === undefined) {
      continue;
    }

    const isRight = actuatorId === 'driveR' || actuatorId === 'driveRearR';
    const expectedWorldAxis = isRight ? WORLD_POS_X : WORLD_NEG_X;
    const expectedAxisLabel = isRight ? '+X' : '-X';

    if (usedMotorIds.has(actuator.motor)) {
      errors.push(`DESIGN actuator "${actuatorId}" reuses motor "${actuator.motor}"`);
    } else {
      usedMotorIds.add(actuator.motor);
    }

    if (usedJointIds.has(actuator.joint)) {
      errors.push(`DESIGN actuator "${actuatorId}" reuses joint "${actuator.joint}"`);
    } else {
      usedJointIds.add(actuator.joint);
    }

    const motorPart = partsById.get(actuator.motor);
    if (motorPart === undefined || motorPart.kind !== 'motor') {
      errors.push(
        `DESIGN actuator "${actuatorId}" must reference a motor part, got "${actuator.motor}"`,
      );
      continue;
    }

    const joint = jointsById.get(actuator.joint);
    if (joint === undefined || joint.kind !== 'hinge') {
      errors.push(
        `DESIGN actuator "${actuatorId}" must reference a hinge joint, got "${actuator.joint}"`,
      );
      continue;
    }

    const hingeJoint: HingeJointInput = joint;
    if (hingeJoint.a !== actuator.motor) {
      errors.push(
        `DESIGN actuator "${actuatorId}" hinge joint "${hingeJoint.id}" must have a === "${actuator.motor}", got "${hingeJoint.a}"`,
      );
      continue;
    }

    const wheelPart = partsById.get(hingeJoint.b);
    if (wheelPart === undefined || wheelPart.kind !== 'wheel') {
      errors.push(
        `DESIGN actuator "${actuatorId}" hinge joint "${hingeJoint.id}" must drive a wheel part, got "${hingeJoint.b}"`,
      );
      continue;
    }

    if (usedWheelIds.has(wheelPart.id)) {
      errors.push(`DESIGN actuator "${actuatorId}" drives duplicate wheel "${wheelPart.id}"`);
    } else {
      usedWheelIds.add(wheelPart.id);
    }
    drivenWheelByActuator.set(actuatorId, wheelPart);

    // Lateral placement relative to root chassis: right local x > 0, left local x < 0
    const wheelLocalX = getWheelLateralXInChassisFrame(wheelPart.pose.p, chassisPart);
    if (isRight && !(wheelLocalX > 0)) {
      errors.push(
        `DESIGN right wheel "${wheelPart.id}" (${actuatorId}) must have local x > 0 relative to chassis, got ${wheelLocalX}`,
      );
    } else if (!isRight && !(wheelLocalX < 0)) {
      errors.push(
        `DESIGN left wheel "${wheelPart.id}" (${actuatorId}) must have local x < 0 relative to chassis, got ${wheelLocalX}`,
      );
    }

    // Motor output axis (local +X) in initial machine frame
    const motorAxisWorld = quatRotateVec3(motorPart.pose.q, LOCAL_POS_X);
    if (!isAlignedWithAxis(motorAxisWorld, expectedWorldAxis)) {
      errors.push(
        `DESIGN motor "${motorPart.id}" (${actuatorId}) output axis must align with ${expectedAxisLabel} in initial machine frame`,
      );
    }

    // Hinge axisA (motor frame -> initial machine frame)
    const unitAxisA = unitVec3(hingeJoint.axisA);
    if (unitAxisA === null) {
      errors.push(`DESIGN hinge "${hingeJoint.id}" (${actuatorId}) has degenerate axisA`);
    } else {
      const hingeAxisAWorld = quatRotateVec3(motorPart.pose.q, unitAxisA);
      if (!isAlignedWithAxis(hingeAxisAWorld, expectedWorldAxis)) {
        errors.push(
          `DESIGN hinge "${hingeJoint.id}" (${actuatorId}) axisA must align with ${expectedAxisLabel} in initial machine frame`,
        );
      }
    }

    // Hinge axisB (wheel frame -> initial machine frame)
    const unitAxisB = unitVec3(hingeJoint.axisB);
    if (unitAxisB === null) {
      errors.push(`DESIGN hinge "${hingeJoint.id}" (${actuatorId}) has degenerate axisB`);
    } else {
      const hingeAxisBWorld = quatRotateVec3(wheelPart.pose.q, unitAxisB);
      if (!isAlignedWithAxis(hingeAxisBWorld, expectedWorldAxis)) {
        errors.push(
          `DESIGN hinge "${hingeJoint.id}" (${actuatorId}) axisB must align with ${expectedAxisLabel} in initial machine frame`,
        );
      }
    }
  }

  // Front wheel s > rear wheel s (where forward s = -z) on both right and left sides
  const frontR = drivenWheelByActuator.get('driveR');
  const rearR = drivenWheelByActuator.get('driveRearR');
  if (frontR !== undefined && rearR !== undefined) {
    const frontRS = -frontR.pose.p[2];
    const rearRS = -rearR.pose.p[2];
    if (!(frontRS > rearRS)) {
      errors.push(
        `DESIGN right front wheel "${frontR.id}" (s=${frontRS}) must be ahead of rear wheel "${rearR.id}" (s=${rearRS})`,
      );
    }
  }

  const frontL = drivenWheelByActuator.get('driveL');
  const rearL = drivenWheelByActuator.get('driveRearL');
  if (frontL !== undefined && rearL !== undefined) {
    const frontLS = -frontL.pose.p[2];
    const rearLS = -rearL.pose.p[2];
    if (!(frontLS > rearLS)) {
      errors.push(
        `DESIGN left front wheel "${frontL.id}" (s=${frontLS}) must be ahead of rear wheel "${rearL.id}" (s=${rearLS})`,
      );
    }
  }

  // 5. Exact fixed sensors: heading, lat, valid (no extra, no missing, exact kind/target/id)
  const sensorsById = new Map<string, SensorInput>();
  for (let i = 0; i < submission.sensors.length; i++) {
    const sensor = submission.sensors[i]!;
    sensorsById.set(sensor.id, sensor);
  }

  if (submission.sensors.length !== DESIGN_REQUIRED_SENSORS.length) {
    errors.push(
      `DESIGN sensors must contain exactly ${DESIGN_REQUIRED_SENSORS.length} fixed sensors (heading, lat, valid), got ${submission.sensors.length}`,
    );
  }

  for (let i = 0; i < DESIGN_REQUIRED_SENSORS.length; i++) {
    const req = DESIGN_REQUIRED_SENSORS[i]!;
    const actual = sensorsById.get(req.id);
    if (actual === undefined) {
      errors.push(`DESIGN submission is missing required sensor "${req.id}"`);
    } else if (actual.kind !== req.kind || actual.target !== req.target) {
      errors.push(
        `DESIGN sensor "${req.id}" must have kind="${req.kind}" and target="${req.target}", got kind="${actual.kind}" target="${actual.target}"`,
      );
    }
  }

  const requiredSensorIds = new Set(DESIGN_REQUIRED_SENSORS.map((s) => s.id));
  for (let i = 0; i < submission.sensors.length; i++) {
    const sensor = submission.sensors[i]!;
    if (!requiredSensorIds.has(sensor.id)) {
      errors.push(`DESIGN submission contains forbidden extra sensor "${sensor.id}"`);
    }
  }

  return Object.freeze({
    ok: errors.length === 0,
    errors: Object.freeze(errors),
    controllerHash,
  });
}

/**
 * Extract the common CONTROL category machine template (`control-machine.json` equivalent:
 * all normalized fields except `controller` and `name`, including `sensors`) and compute
 * its canonical RFC 8785 JCS SHA-256 hash.
 */
export function extractControlMachineTemplate(
  referenceRoverNormalized: NormalizedMachine,
): ControlMachineTemplateAsset {
  const template = extractControlTemplateObject(referenceRoverNormalized);
  const canonicalJson = serializeJcs(template);
  const controlTemplateHash = sha256Hex(canonicalJson);
  return Object.freeze({
    template,
    canonicalJson,
    controlTemplateHash,
  });
}

/**
 * Validate a normalized machine submission against CONTROL category rules (Spec 7.1 & PH28):
 * every normalized field except `controller` and `name` (including `sensors`) must produce
 * the exact `referenceControlTemplateHash`.
 */
export function validateControlCategorySubmission(
  submission: NormalizedMachine,
  referenceControlTemplateHash: string,
): ControlCategoryValidationResult {
  const template = extractControlTemplateObject(submission);
  const templateHash = sha256Hex(serializeJcs(template));
  const errors: string[] = [];

  if (templateHash !== referenceControlTemplateHash) {
    errors.push(
      `CONTROL machine template hash mismatch: expected ${referenceControlTemplateHash}, got ${templateHash}`,
    );
  }

  return Object.freeze({
    ok: errors.length === 0,
    errors: Object.freeze(errors),
    templateHash,
  });
}
