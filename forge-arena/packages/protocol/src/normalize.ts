/**
 * Domain normalization and three-level SHA-256 identity hashing for FORGE ARENA machines
 * per Design Spec v1.3 Sections 3.1, 3.2, 9, CF08, CF12.
 *
 * Domain normalization (performed BEFORE RFC 8785 JCS serialization):
 * - `name` normalized to Unicode NFC
 * - `parts`, `joints`, `actuators`, `sensors` sorted by ascending ASCII `id` code point order
 * - `controller.program` order preserved; constants canonicalized by exact VM semantics
 * - All part pose quaternions canonicalized via `@forge-arena/math` `canonicalizeQuat`
 * - All `-0` scalars normalized to `+0` via `@forge-arena/math` `normalizeZero`
 *
 * Hashes:
 * - `rawMachineHash`: SHA-256 of original UTF-8 input bytes
 * - `machineHash`: SHA-256 of RFC 8785 JCS of `NormalizedMachine`
 * - `physicsHash`: SHA-256 of RFC 8785 JCS of `PhysicsMachine` (`NormalizedMachine` without `name`)
 */

import { canonicalizeQuat, canonicalizeQuatSignOnly, quatNormalize, normalizeZero, sha256Hex } from '@forge-arena/math';
import { serializeJcs } from './jcs';
import { canonicalVmConstant } from './decimal-fixed';
import type {
  ActuatorInput,
  ControllerInstructionInput,
  JointInput,
  JointLimit,
  MachineHashes,
  MachineJson,
  NormalizedMachine,
  PartInput,
  PhysicsMachine,
  PoseInput,
  SensorInput,
  SpringSpec,
  Vec3,
} from './types';

/**
 * Compare two ASCII identifier strings by ascending code point order.
 */
export function compareAsciiId(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalizeVec3(v: readonly [number, number, number]): Vec3 {
  return [normalizeZero(v[0]), normalizeZero(v[1]), normalizeZero(v[2])];
}

function normalizePose(pose: PoseInput, v14 = false): PoseInput {
  return {
    p: normalizeVec3(pose.p),
    q: v14 ? canonicalizeQuatSignOnly(quatNormalize(pose.q)) : canonicalizeQuat(pose.q),
  };
}

function normalizeLimit(limit: JointLimit): JointLimit {
  return [normalizeZero(limit[0]), normalizeZero(limit[1])];
}

function normalizeSpring(spring: SpringSpec | null): SpringSpec | null {
  if (spring === null) {
    return null;
  }
  return {
    k: normalizeZero(spring.k),
    c: normalizeZero(spring.c),
    rest: 0,
  };
}

function normalizePart(part: PartInput, v14 = false): PartInput {
  const pose = normalizePose(part.pose, v14);
  switch (part.kind) {
    case 'box':
      return {
        id: part.id,
        kind: 'box',
        pose,
        material: part.material,
        size: normalizeVec3(part.size),
      };
    case 'tube':
      return {
        id: part.id,
        kind: 'tube',
        pose,
        material: part.material,
        length: normalizeZero(part.length),
        outerRadius: normalizeZero(part.outerRadius),
        wall: normalizeZero(part.wall),
      };
    case 'wheel':
      return {
        id: part.id,
        kind: 'wheel',
        pose,
        sku: part.sku,
      };
    case 'motor':
      return {
        id: part.id,
        kind: 'motor',
        pose,
        sku: part.sku,
        ratio: part.ratio,
      };
    case 'battery':
      return {
        id: part.id,
        kind: 'battery',
        pose,
        sku: part.sku,
      };
    case 'computer':
      return {
        id: part.id,
        kind: 'computer',
        pose,
        sku: part.sku,
      };
    case 'ballast':
      return {
        id: part.id,
        kind: 'ballast',
        pose,
        size: normalizeVec3(part.size),
      };
  }
}

function normalizeJoint(joint: JointInput): JointInput {
  const anchorA = normalizeVec3(joint.anchorA);
  const anchorB = normalizeVec3(joint.anchorB);
  switch (joint.kind) {
    case 'fixed':
      return {
        id: joint.id,
        kind: 'fixed',
        a: joint.a,
        b: joint.b,
        anchorA,
        anchorB,
      };
    case 'hinge':
      return {
        id: joint.id,
        kind: 'hinge',
        a: joint.a,
        b: joint.b,
        anchorA,
        anchorB,
        axisA: normalizeVec3(joint.axisA),
        axisB: normalizeVec3(joint.axisB),
        limit: joint.limit === null ? null : normalizeLimit(joint.limit),
      };
    case 'slider':
      return {
        id: joint.id,
        kind: 'slider',
        a: joint.a,
        b: joint.b,
        anchorA,
        anchorB,
        axisA: normalizeVec3(joint.axisA),
        axisB: normalizeVec3(joint.axisB),
        limit: normalizeLimit(joint.limit),
        spring: normalizeSpring(joint.spring),
      };
  }
}

function normalizeActuator(actuator: ActuatorInput): ActuatorInput {
  return {
    id: actuator.id,
    joint: actuator.joint,
    motor: actuator.motor,
  };
}

function normalizeSensor(sensor: SensorInput): SensorInput {
  return {
    id: sensor.id,
    kind: sensor.kind,
    target: sensor.target,
  };
}

function normalizeInstruction(instr: ControllerInstructionInput, rawToken?: string): ControllerInstructionInput {
  switch (instr.op) {
    case 'const':
      return {
        op: 'const',
        d: normalizeZero(instr.d),
        value: canonicalVmConstant(rawToken ?? String(instr.value)),
      };
    case 'sensor':
      return {
        op: 'sensor',
        d: normalizeZero(instr.d),
        id: instr.id,
      };
    case 'time':
      return {
        op: 'time',
        d: normalizeZero(instr.d),
      };
    case 'copy':
    case 'abs':
    case 'neg':
    case 'sin':
    case 'cos':
    case 'sqrt':
      return {
        op: instr.op,
        d: normalizeZero(instr.d),
        a: normalizeZero(instr.a),
      };
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
    case 'min':
    case 'max':
    case 'lt':
    case 'gt':
    case 'mod':
      return {
        op: instr.op,
        d: normalizeZero(instr.d),
        a: normalizeZero(instr.a),
        b: normalizeZero(instr.b),
      };
    case 'select':
      return {
        op: 'select',
        d: normalizeZero(instr.d),
        c: normalizeZero(instr.c),
        a: normalizeZero(instr.a),
        b: normalizeZero(instr.b),
      };
    case 'output':
    case 'brake':
      return {
        op: instr.op,
        id: instr.id,
        a: normalizeZero(instr.a),
      };
  }
}

/**
 * Perform domain normalization on a validated machine JSON object.
 * For submitted JSON pass the schema validator's exact constRawTokens map.
 * Omitting it is for already canonical IR or programmatically supplied JS numbers only.
 * Does not mutate the input.
 */
export function normalizeMachine(
  machine: MachineJson | NormalizedMachine,
  constRawTokens?: ReadonlyMap<number, string>,
  v14Geometry = false,
): NormalizedMachine {
  const parts = [...machine.parts]
    .map(part => normalizePart(part, v14Geometry))
    .sort((a, b) => compareAsciiId(a.id, b.id));
  const joints = [...machine.joints]
    .map(normalizeJoint)
    .sort((a, b) => compareAsciiId(a.id, b.id));
  const actuators = [...machine.actuators]
    .map(normalizeActuator)
    .sort((a, b) => compareAsciiId(a.id, b.id));
  const sensors = [...machine.sensors]
    .map(normalizeSensor)
    .sort((a, b) => compareAsciiId(a.id, b.id));

  // controller.program order MUST be preserved.
  const program = machine.controller.program.map((instr, i) => {
    const raw = constRawTokens?.get(i);
    if (instr.op === 'const' && constRawTokens !== undefined && raw === undefined) {
      throw new RangeError(`Missing exact const token at instruction ${i}`);
    }
    return normalizeInstruction(instr, raw);
  });

  return {
    schemaVersion: machine.schemaVersion,
    catalogVersion: machine.catalogVersion,
    name: machine.name.normalize('NFC'),
    root: machine.root,
    parts,
    joints,
    actuators,
    sensors,
    controller: {
      registers: normalizeZero(machine.controller.registers),
      program,
    },
  };
}

/**
 * Strip display-only `name` from a normalized machine for `physicsHash` calculation.
 */
export function toPhysicsMachine(normalized: NormalizedMachine): PhysicsMachine {
  return {
    schemaVersion: normalized.schemaVersion,
    catalogVersion: normalized.catalogVersion,
    root: normalized.root,
    parts: normalized.parts,
    joints: normalized.joints,
    actuators: normalized.actuators,
    sensors: normalized.sensors,
    controller: normalized.controller,
  };
}

/**
 * Compute the three-level machine SHA-256 identity (Spec Section 9):
 * - `rawMachineHash`: SHA-256 of raw UTF-8 input bytes
 * - `machineHash`: SHA-256 of RFC 8785 JCS of `NormalizedMachine`
 * - `physicsHash`: SHA-256 of RFC 8785 JCS of `PhysicsMachine` (without `name`)
 */
export function computeMachineHashes(
  rawBytes: Uint8Array,
  normalized: NormalizedMachine,
): MachineHashes {
  const rawMachineHash = sha256Hex(rawBytes);
  const machineHash = sha256Hex(serializeJcs(normalized));
  const physicsHash = sha256Hex(serializeJcs(toPhysicsMachine(normalized)));
  return {
    rawMachineHash,
    machineHash,
    physicsHash,
  };
}
