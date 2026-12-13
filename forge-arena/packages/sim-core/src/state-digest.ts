/**
 * FORGE ARENA — FORGE-STATE-1 Binary State Encoder & SHA-256 Digest (P2)
 *
 * Matches `docs/p2/state-layout-p2.json` byte-for-byte:
 *   Header (211 bytes):
 *     - 14 B ASCII magic "FORGE-STATE-1\0"
 *     - 6 x 32 B SHA-256 identity hashes (physics, ruleset, catalog, engine, course, simCore)
 *     - phase u8 (0 = SETTLING, 1 = COMPETITION)
 *     - tick u32 LE
 *   Sections (ascending tag order 1..7, each [u16 tag][u32 byteLength][payload]):
 *     - Tag 1 (bodies): u32 count + 105 B/body (pos3, sign-canonical quat4, linvel3, angvel3, sleep u8)
 *     - Tag 2 (joints): u32 count + 24 B/joint (position f64, velocity f64, unwrappedAngle f64)
 *     - Tag 3 (power_and_actuators): batteryRemainingJ f64, cumulativeEnergyJ f64, u32 count + 24 B/actuator
 *     - Tag 4 (controller_vm): P1 encodeVmStateSection(vm, actuatorOrder) or 28 B empty Tag 4 section
 *     - Tag 5 (contacts): u32 count + 2 B/collider (latchedContact u8, contactNow u8)
 *     - Tag 6 (course_progress_and_rules): 38 B base + UTF-8 terminationReason
 *     - Tag 7 (extension_state): raw bytes
 *
 * Pure deterministic module: uses @forge-arena/math sha256Hex/sha256Bytes/hexToBytes, NEVER node:crypto.
 */

import { hexToBytes, sha256Bytes, sha256Hex } from '@forge-arena/math';
import {
  encodeVmStateSection,
  STATE_TAG4_BASE_PAYLOAD_BYTES,
  STATE_TAG_CONTROLLER_VM,
  type ControllerVm,
  type VmSnapshot,
} from '@forge-arena/controller-vm';
import {
  createEmptyBodyState,
  createEmptyJointState,
  type PhysicsAdapter,
} from '@forge-arena/physics-rapier';
import type {
  BatteryLedgerState,
  ContactStateSnapshot,
  MappedMachine,
  RuleStateSnapshot,
  SimulationPhase,
  StateDigestHashes,
} from './types';

export const SIM_CORE_VERSION = '0.2.0-p2' as const;

export const FORGE_STATE_MAGIC = 'FORGE-STATE-1\0' as const;
export const FORGE_STATE_MAGIC_BYTES = new Uint8Array([
  0x46, 0x4f, 0x52, 0x47, 0x45, 0x2d, 0x53, 0x54, 0x41, 0x54, 0x45, 0x2d, 0x31, 0x00,
]);

export const FORGE_STATE_HEADER_BYTE_LENGTH = 211 as const;

export const FORGE_STATE_SECTION_TAG = Object.freeze({
  BODIES: 1,
  JOINTS: 2,
  POWER_AND_ACTUATORS: 3,
  CONTROLLER_VM: 4,
  CONTACTS: 5,
  COURSE_PROGRESS_AND_RULES: 6,
  EXTENSION_STATE: 7,
} as const);

const UTF8_ENCODER = new TextEncoder();
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

const SIM_CORE_CONTRACT_METADATA = Object.freeze({
  package: '@forge-arena/sim-core',
  version: SIM_CORE_VERSION,
  stateLayoutId: 'forge-state-layout-p2',
  stateLayoutSchemaVersion: '1.2',
  formatMagic: 'FORGE-STATE-1',
  outerHz: 120,
  internalSubsteps: 2,
  controlEveryTicks: 4,
  snapshotEveryTicks: 4,
  telemetryEveryTicks: 12,
  settlingTicks: 360,
  tag3Status: 'FROZEN_P2',
  tag4Status: 'FROZEN_P1',
});

let cachedSimCoreHash: string | null = null;

/**
 * Returns the deterministic SHA-256 hex digest of the canonical P2 sim-core contract metadata.
 */
export function getSimCoreHash(): string {
  if (cachedSimCoreHash === null) {
    cachedSimCoreHash = sha256Hex(JSON.stringify(SIM_CORE_CONTRACT_METADATA));
  }
  return cachedSimCoreHash;
}

/**
 * Normalizes a finite f64 value so that `-0` becomes `+0`.
 * Throws RangeError on NaN or Infinity.
 */
function normalizeFiniteF64(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Non-finite IEEE 754 value for ${label}: ${String(value)}`);
  }
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Sign-canonicalizes quaternion `[x, y, z, w]` WITHOUT grid quantization:
 * - Validates all 4 components are finite and normalizes `-0 -> +0`
 * - Finds the first non-zero component in `(w, x, y, z)` order
 * - If negative, negates all 4 components so `q` and `-q` serialize identically.
 */
function canonicalizeQuatSign(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): [number, number, number, number] {
  let x = normalizeFiniteF64(qx, 'quat.x');
  let y = normalizeFiniteF64(qy, 'quat.y');
  let z = normalizeFiniteF64(qz, 'quat.z');
  let w = normalizeFiniteF64(qw, 'quat.w');

  let firstNonZero = 0;
  if (w !== 0) firstNonZero = w;
  else if (x !== 0) firstNonZero = x;
  else if (y !== 0) firstNonZero = y;
  else if (z !== 0) firstNonZero = z;

  if (firstNonZero < 0) {
    x = Object.is(-x, -0) ? 0 : -x;
    y = Object.is(-y, -0) ? 0 : -y;
    z = Object.is(-z, -0) ? 0 : -z;
    w = Object.is(-w, -0) ? 0 : -w;
  }

  return [x, y, z, w];
}

/**
 * Converts a 64-char hex SHA-256 string directly to 32 raw bytes, or hashes an
 * arbitrary non-hex string deterministically via SHA-256 to 32 bytes.
 */
function resolveHash32Bytes(value: string): Uint8Array {
  if (HEX_64_RE.test(value)) {
    return hexToBytes(value.toLowerCase());
  }
  return sha256Bytes(value);
}

class BinaryWriter {
  private buf: Uint8Array;
  private view: DataView;
  private offset = 0;

  constructor(initialCapacity = 1024) {
    this.buf = new Uint8Array(Math.max(64, initialCapacity));
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.offset + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) {
      nextCap *= 2;
    }
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.offset));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.offset);
    this.offset += bytes.byteLength;
  }

  writeU8(value: number): void {
    this.ensure(1);
    this.view.setUint8(this.offset, value & 0xff);
    this.offset += 1;
  }

  writeBool(value: boolean): void {
    this.writeU8(value ? 1 : 0);
  }

  writeU16LE(value: number): void {
    this.ensure(2);
    this.view.setUint16(this.offset, value >>> 0, true);
    this.offset += 2;
  }

  writeU32LE(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.offset, value >>> 0, true);
    this.offset += 4;
  }

  writeI32LE(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.offset, value | 0, true);
    this.offset += 4;
  }

  writeF64LE(value: number, label: string): void {
    const normalized = normalizeFiniteF64(value, label);
    this.ensure(8);
    this.view.setFloat64(this.offset, normalized, true);
    this.offset += 8;
  }

  writeUtf8String(value: string): void {
    const encoded = UTF8_ENCODER.encode(value);
    this.writeU32LE(encoded.byteLength);
    this.writeBytes(encoded);
  }

  writeSection(tag: number, writePayload: (sectionWriter: BinaryWriter) => void): void {
    const payloadWriter = new BinaryWriter(256);
    writePayload(payloadWriter);
    const payload = payloadWriter.toUint8Array();
    this.writeU16LE(tag);
    this.writeU32LE(payload.byteLength);
    this.writeBytes(payload);
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.offset);
  }
}

export interface ActuatorStateDigestInput {
  readonly command: number;
  readonly actualCurrentA: number;
  readonly passiveBrake: number;
}

export interface EncodeForgeStateParams {
  readonly hashes: StateDigestHashes;
  readonly phase: SimulationPhase;
  readonly tick: number;
  readonly adapter: PhysicsAdapter;
  readonly mapped: MappedMachine;
  readonly battery: Pick<BatteryLedgerState, 'remainingJ' | 'cumulativeEnergyJ'>;
  readonly actuators: readonly ActuatorStateDigestInput[];
  readonly vm?: ControllerVm | VmSnapshot | null;
  readonly actuatorOrder?: readonly string[];
  readonly contacts: Pick<ContactStateSnapshot, 'latchedContact' | 'contactNow'>;
  readonly ruleState?: RuleStateSnapshot | null;
  readonly extensionStateBytes?: Uint8Array | null;
}

const DEFAULT_RULE_STATE: RuleStateSnapshot = Object.freeze({
  progressDistanceM: 0,
  originM: 0,
  maxProjectionM: 0,
  confirmedGateIndex: -1,
  pendingGate: false,
  outOfBoundsTicks: 0,
  envelopeViolated: false,
  terminationReason: '',
});

/**
 * Encodes a valid empty Tag 4 (`controller_vm`) section (6-byte header + 28-byte zero payload).
 */
function encodeEmptyTag4Section(): Uint8Array {
  const buf = new Uint8Array(6 + STATE_TAG4_BASE_PAYLOAD_BYTES);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint16(0, STATE_TAG_CONTROLLER_VM, true);
  view.setUint32(2, STATE_TAG4_BASE_PAYLOAD_BYTES, true);
  // Remaining 28 bytes (regCount=0, actCount=0, lastTickDiagFlags=0, 4x diag counts=0) are zero-initialized.
  return buf;
}

/**
 * Encodes the committed simulation state into FORGE-STATE-1 binary bytes
 * matching `docs/p2/state-layout-p2.json` byte-for-byte.
 */
export function encodeForgeStateV1(params: EncodeForgeStateParams): Uint8Array {
  const {
    hashes,
    phase,
    tick,
    adapter,
    mapped,
    battery,
    actuators,
    vm,
    actuatorOrder,
    contacts,
    ruleState,
    extensionStateBytes,
  } = params;

  if (!Number.isInteger(tick) || tick < 0 || tick > 0xffff_ffff) {
    throw new RangeError(`Invalid tick for FORGE-STATE-1 header: ${String(tick)}`);
  }

  const writer = new BinaryWriter(
    FORGE_STATE_HEADER_BYTE_LENGTH +
      mapped.bodies.length * 105 +
      mapped.joints.length * 24 +
      mapped.actuators.length * 24 +
      256,
  );

  // Header (211 bytes): magic (14B) + 6x32B hashes + phase (1B) + tick (4B)
  writer.writeBytes(FORGE_STATE_MAGIC_BYTES);
  writer.writeBytes(resolveHash32Bytes(hashes.physicsHash));
  writer.writeBytes(resolveHash32Bytes(hashes.rulesetHash));
  writer.writeBytes(resolveHash32Bytes(hashes.catalogHash));
  writer.writeBytes(resolveHash32Bytes(hashes.engineHash));
  writer.writeBytes(resolveHash32Bytes(hashes.courseHash));
  writer.writeBytes(resolveHash32Bytes(hashes.simCoreHash));
  writer.writeU8(phase === 'COMPETITION' ? 1 : 0);
  writer.writeU32LE(tick);

  // Tag 1: bodies (canonical mapped.bodies order, 105 B/body)
  const bodyState = createEmptyBodyState();
  writer.writeSection(FORGE_STATE_SECTION_TAG.BODIES, (s) => {
    s.writeU32LE(mapped.bodies.length);
    for (let i = 0; i < mapped.bodies.length; i++) {
      const bodyInfo = mapped.bodies[i]!;
      adapter.getBodyState(bodyInfo.bodyId, bodyState);

      s.writeF64LE(bodyState.translation[0], `body[${i}].pos.x`);
      s.writeF64LE(bodyState.translation[1], `body[${i}].pos.y`);
      s.writeF64LE(bodyState.translation[2], `body[${i}].pos.z`);

      const q = canonicalizeQuatSign(
        bodyState.rotation[0],
        bodyState.rotation[1],
        bodyState.rotation[2],
        bodyState.rotation[3],
      );
      s.writeF64LE(q[0], `body[${i}].rot.x`);
      s.writeF64LE(q[1], `body[${i}].rot.y`);
      s.writeF64LE(q[2], `body[${i}].rot.z`);
      s.writeF64LE(q[3], `body[${i}].rot.w`);

      s.writeF64LE(bodyState.linvel[0], `body[${i}].linvel.x`);
      s.writeF64LE(bodyState.linvel[1], `body[${i}].linvel.y`);
      s.writeF64LE(bodyState.linvel[2], `body[${i}].linvel.z`);

      s.writeF64LE(bodyState.angvel[0], `body[${i}].angvel.x`);
      s.writeF64LE(bodyState.angvel[1], `body[${i}].angvel.y`);
      s.writeF64LE(bodyState.angvel[2], `body[${i}].angvel.z`);

      s.writeBool(bodyState.isSleeping);
    }
  });

  // Tag 2: joints (canonical mapped.joints order, 24 B/joint)
  const jointState = createEmptyJointState();
  writer.writeSection(FORGE_STATE_SECTION_TAG.JOINTS, (s) => {
    s.writeU32LE(mapped.joints.length);
    for (let i = 0; i < mapped.joints.length; i++) {
      const jointInfo = mapped.joints[i]!;
      adapter.getJointState(jointInfo.jointId, jointState);
      const unwrapped = jointState.unwrapAngleRad ?? jointState.position;
      s.writeF64LE(jointState.position, `joint[${i}].position`);
      s.writeF64LE(jointState.velocity, `joint[${i}].velocity`);
      s.writeF64LE(unwrapped, `joint[${i}].unwrappedAngle`);
    }
  });

  // Tag 3: power_and_actuators (20 B base + 24 B/actuator in canonical mapped.actuators order)
  writer.writeSection(FORGE_STATE_SECTION_TAG.POWER_AND_ACTUATORS, (s) => {
    s.writeF64LE(battery.remainingJ, 'power.batteryRemainingJ');
    s.writeF64LE(battery.cumulativeEnergyJ, 'power.cumulativeEnergyJ');
    const actCount = mapped.actuators.length;
    s.writeU32LE(actCount);
    for (let i = 0; i < actCount; i++) {
      const a = actuators[i];
      s.writeF64LE(a ? a.command : 0, `actuator[${i}].command`);
      s.writeF64LE(a ? a.actualCurrentA : 0, `actuator[${i}].actualCurrentA`);
      s.writeF64LE(a ? a.passiveBrake : 0, `actuator[${i}].passiveBrake`);
    }
  });

  // Tag 4: controller_vm (exact P1 section encoder, or 28B empty section when VM absent)
  if (vm != null) {
    const tag4Section = encodeVmStateSection(vm, actuatorOrder);
    writer.writeBytes(tag4Section);
  } else {
    writer.writeBytes(encodeEmptyTag4Section());
  }

  // Tag 5: contacts (canonical mapped.colliders order, 2 B/collider)
  writer.writeSection(FORGE_STATE_SECTION_TAG.CONTACTS, (s) => {
    const colliderCount = mapped.colliders.length;
    s.writeU32LE(colliderCount);
    for (let i = 0; i < colliderCount; i++) {
      s.writeBool(Boolean(contacts.latchedContact[i]));
      s.writeBool(Boolean(contacts.contactNow[i]));
    }
  });

  // Tag 6: course_progress_and_rules (38 B base + UTF-8 terminationReason)
  const rules = ruleState ?? DEFAULT_RULE_STATE;
  writer.writeSection(FORGE_STATE_SECTION_TAG.COURSE_PROGRESS_AND_RULES, (s) => {
    s.writeF64LE(rules.progressDistanceM, 'rules.progressDistanceM');
    s.writeF64LE(rules.originM, 'rules.originM');
    s.writeF64LE(rules.maxProjectionM, 'rules.maxProjectionM');
    s.writeI32LE(rules.confirmedGateIndex);
    s.writeBool(rules.pendingGate);
    s.writeU32LE(rules.outOfBoundsTicks);
    s.writeBool(rules.envelopeViolated);
    s.writeUtf8String(rules.terminationReason);
  });

  // Tag 7: extension_state (raw bytes, default empty)
  const ext = extensionStateBytes ?? new Uint8Array(0);
  writer.writeSection(FORGE_STATE_SECTION_TAG.EXTENSION_STATE, (s) => {
    s.writeBytes(ext);
  });

  return writer.toUint8Array();
}

/**
 * Computes the SHA-256 hex digest of the FORGE-STATE-1 binary representation.
 */
export function computeForgeStateDigest(params: EncodeForgeStateParams): string {
  return sha256Hex(encodeForgeStateV1(params));
}
