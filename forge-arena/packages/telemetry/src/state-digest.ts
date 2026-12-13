/**
 * FORGE ARENA — FORGE-STATE-1 Binary Serialization & SHA-256 StateDigest
 * Conforms to FORGE_ARENA_design_v1.3.md Section 9.1 and docs/p1/state-layout-p1.json.
 *
 * Pure deterministic implementation: zero DOM, Three.js, Node builtins,
 * wall-clock time, PRNG, or JS transcendentals.
 */

import {
  assertFinite,
  bytesToHex,
  canonicalizeQuatSignOnly,
  hexToBytes,
  sha256Hex,
} from '@forge-arena/math';
import type { ForgeStateSnapshot, SimulationPhase } from './types';

export const FORGE_STATE_MAGIC = 'FORGE-STATE-1' as const;
export const FORGE_STATE_MAGIC_BYTES = 14 as const; // ASCII "FORGE-STATE-1\0"
export const FORGE_STATE_HEADER_BYTES = 211 as const; // 14 + 6*32 + 1 + 4
export const FORGE_STATE_SECTION_HEADER_BYTES = 6 as const; // u16 tag + u32 byteLength

export const FORGE_STATE_TAGS = {
  BODIES: 1,
  JOINTS: 2,
  POWER_AND_ACTUATORS: 3,
  CONTROLLER_VM: 4,
  CONTACTS: 5,
  COURSE_PROGRESS_AND_RULES: 6,
  EXTENSION_STATE: 7,
} as const;

export type ForgeStateTag = (typeof FORGE_STATE_TAGS)[keyof typeof FORGE_STATE_TAGS];

export const TAG1_BODY_ELEMENT_BYTES = 105 as const;
export const TAG2_JOINT_ELEMENT_BYTES = 24 as const;
export const TAG3_BASE_PAYLOAD_BYTES = 20 as const;
export const TAG3_ACTUATOR_ELEMENT_BYTES = 24 as const;
export const TAG4_BASE_PAYLOAD_BYTES = 28 as const;
export const TAG5_CONTACT_ELEMENT_BYTES = 2 as const;
export const TAG6_BASE_PAYLOAD_BYTES = 38 as const;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const MAGIC_BYTES = new Uint8Array([
  0x46, 0x4f, 0x52, 0x47, 0x45, 0x2d, 0x53, 0x54, 0x41, 0x54, 0x45, 0x2d, 0x31, 0x00,
]);

export interface DecodedForgeStateHeader {
  readonly magic: string;
  readonly physicsHashHex: string;
  readonly rulesetHashHex: string;
  readonly catalogHashHex: string;
  readonly engineHashHex: string;
  readonly courseHashHex: string;
  readonly simCoreHashHex: string;
  readonly phase: SimulationPhase;
  readonly tick: number;
}

export interface DecodedForgeStateSection {
  readonly tag: ForgeStateTag;
  readonly byteLength: number;
  readonly payload: Uint8Array;
}

export interface DecodedForgeState {
  readonly header: DecodedForgeStateHeader;
  readonly sections: readonly DecodedForgeStateSection[];
}

function decodeHash32(hex: string, label: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length !== 64) {
    throw new RangeError(`${label} must be a 64-char hex SHA-256 string, got length ${typeof hex === 'string' ? hex.length : -1}`);
  }
  const bytes = hexToBytes(hex);
  if (bytes.byteLength !== 32) {
    throw new RangeError(`${label} decoded to ${bytes.byteLength} bytes, expected 32`);
  }
  return bytes;
}

function assertU32(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} must be an unsigned 32-bit integer, got ${String(value)}`);
  }
  return value;
}

function assertI32(value: number, label: string): number {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new RangeError(`${label} must be a signed 32-bit integer, got ${String(value)}`);
  }
  return value;
}

function writeF64(view: DataView, offset: number, value: number, label: string): number {
  const finite = assertFinite(value, label);
  view.setFloat64(offset, finite, true);
  return offset + 8;
}

/**
 * Returns a valid empty Tag 4 (`controller_vm`) payload (28 zero bytes:
 * 0 registers, 0 actuators, 0 diag flags, 4x0 cumulative diag counts).
 */
export function createEmptyVmTag4Payload(): Uint8Array {
  return new Uint8Array(TAG4_BASE_PAYLOAD_BYTES);
}

/**
 * Normalizes Tag 4 (`controller_vm`) bytes:
 * - If passed a full framed Tag 4 section from `@forge-arena/controller-vm`'s `encodeVmStateSection`
 *   (`[u16 tag=4 LE][u32 byteLength LE][payload]`), strips the 6-byte section header and returns payload.
 * - Otherwise returns the payload bytes directly.
 */
export function normalizeVmTag4Payload(vmTag4Payload: Uint8Array): Uint8Array {
  if (!(vmTag4Payload instanceof Uint8Array)) {
    throw new TypeError('vmTag4Payload must be a Uint8Array');
  }
  let payload = vmTag4Payload;
  if (vmTag4Payload.byteLength >= FORGE_STATE_SECTION_HEADER_BYTES) {
    const view = new DataView(
      vmTag4Payload.buffer,
      vmTag4Payload.byteOffset,
      vmTag4Payload.byteLength,
    );
    const maybeTag = view.getUint16(0, true);
    const maybeLen = view.getUint32(2, true);
    if (
      maybeTag === FORGE_STATE_TAGS.CONTROLLER_VM &&
      maybeLen === vmTag4Payload.byteLength - FORGE_STATE_SECTION_HEADER_BYTES
    ) {
      payload = vmTag4Payload.subarray(FORGE_STATE_SECTION_HEADER_BYTES);
    }
  }
  if (payload.byteLength < TAG4_BASE_PAYLOAD_BYTES) {
    throw new RangeError(
      `Tag 4 (controller_vm) payload must be at least ${TAG4_BASE_PAYLOAD_BYTES} bytes, got ${payload.byteLength}`,
    );
  }
  return payload;
}

/**
 * Serializes a `ForgeStateSnapshot` into the exact `FORGE-STATE-1` binary layout
 * specified in Section 9.1 and `docs/p1/state-layout-p1.json`.
 */
export function encodeForgeState(snapshot: ForgeStateSnapshot): Uint8Array {
  if (snapshot.phase !== 0 && snapshot.phase !== 1) {
    throw new RangeError(`Invalid simulation phase: ${String(snapshot.phase)}`);
  }
  const tick = assertU32(snapshot.tick, 'tick');

  const physicsHash = decodeHash32(snapshot.physicsHashHex, 'physicsHashHex');
  const rulesetHash = decodeHash32(snapshot.rulesetHashHex, 'rulesetHashHex');
  const catalogHash = decodeHash32(snapshot.catalogHashHex, 'catalogHashHex');
  const engineHash = decodeHash32(snapshot.engineHashHex, 'engineHashHex');
  const courseHash = decodeHash32(snapshot.courseHashHex, 'courseHashHex');
  const simCoreHash = decodeHash32(snapshot.simCoreHashHex, 'simCoreHashHex');

  const bodyCount = assertU32(snapshot.bodies.length, 'bodies.length');
  const jointCount = assertU32(snapshot.joints.length, 'joints.length');
  const actuatorCount = assertU32(snapshot.power.actuators.length, 'power.actuators.length');
  const vmPayload = normalizeVmTag4Payload(snapshot.vmTag4Payload);
  const contactCount = assertU32(snapshot.contacts.length, 'contacts.length');
  const terminationReasonBytes = UTF8_ENCODER.encode(snapshot.courseProgress.terminationReason);
  const extensionBytes = snapshot.extensionBytes;
  if (!(extensionBytes instanceof Uint8Array)) {
    throw new TypeError('extensionBytes must be a Uint8Array');
  }

  const tag1PayloadLen = 4 + bodyCount * TAG1_BODY_ELEMENT_BYTES;
  const tag2PayloadLen = 4 + jointCount * TAG2_JOINT_ELEMENT_BYTES;
  const tag3PayloadLen = TAG3_BASE_PAYLOAD_BYTES + actuatorCount * TAG3_ACTUATOR_ELEMENT_BYTES;
  const tag4PayloadLen = assertU32(vmPayload.byteLength, 'tag4.byteLength');
  const tag5PayloadLen = 4 + contactCount * TAG5_CONTACT_ELEMENT_BYTES;
  const tag6PayloadLen = TAG6_BASE_PAYLOAD_BYTES + terminationReasonBytes.byteLength;
  const tag7PayloadLen = assertU32(extensionBytes.byteLength, 'tag7.byteLength');

  const totalBytes =
    FORGE_STATE_HEADER_BYTES +
    7 * FORGE_STATE_SECTION_HEADER_BYTES +
    tag1PayloadLen +
    tag2PayloadLen +
    tag3PayloadLen +
    tag4PayloadLen +
    tag5PayloadLen +
    tag6PayloadLen +
    tag7PayloadLen;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;

  // --- Header (211 bytes) ---
  out.set(MAGIC_BYTES, offset);
  offset += FORGE_STATE_MAGIC_BYTES;

  out.set(physicsHash, offset);
  offset += 32;
  out.set(rulesetHash, offset);
  offset += 32;
  out.set(catalogHash, offset);
  offset += 32;
  out.set(engineHash, offset);
  offset += 32;
  out.set(courseHash, offset);
  offset += 32;
  out.set(simCoreHash, offset);
  offset += 32;

  view.setUint8(offset, snapshot.phase);
  offset += 1;
  view.setUint32(offset, tick, true);
  offset += 4;

  // --- Tag 1: bodies ---
  view.setUint16(offset, FORGE_STATE_TAGS.BODIES, true);
  offset += 2;
  view.setUint32(offset, tag1PayloadLen, true);
  offset += 4;
  view.setUint32(offset, bodyCount, true);
  offset += 4;
  for (let i = 0; i < bodyCount; i++) {
    const b = snapshot.bodies[i]!;
    offset = writeF64(view, offset, b.position[0], `bodies[${i}].position[0]`);
    offset = writeF64(view, offset, b.position[1], `bodies[${i}].position[1]`);
    offset = writeF64(view, offset, b.position[2], `bodies[${i}].position[2]`);

    // Sign-canonicalized only (NO grid quantization, NO zero-snapping)
    const q = canonicalizeQuatSignOnly(b.rotation);
    offset = writeF64(view, offset, q[0], `bodies[${i}].rotation[0]`);
    offset = writeF64(view, offset, q[1], `bodies[${i}].rotation[1]`);
    offset = writeF64(view, offset, q[2], `bodies[${i}].rotation[2]`);
    offset = writeF64(view, offset, q[3], `bodies[${i}].rotation[3]`);

    offset = writeF64(view, offset, b.linvel[0], `bodies[${i}].linvel[0]`);
    offset = writeF64(view, offset, b.linvel[1], `bodies[${i}].linvel[1]`);
    offset = writeF64(view, offset, b.linvel[2], `bodies[${i}].linvel[2]`);

    offset = writeF64(view, offset, b.angvel[0], `bodies[${i}].angvel[0]`);
    offset = writeF64(view, offset, b.angvel[1], `bodies[${i}].angvel[1]`);
    offset = writeF64(view, offset, b.angvel[2], `bodies[${i}].angvel[2]`);

    view.setUint8(offset, b.isSleeping ? 1 : 0);
    offset += 1;
  }

  // --- Tag 2: joints ---
  view.setUint16(offset, FORGE_STATE_TAGS.JOINTS, true);
  offset += 2;
  view.setUint32(offset, tag2PayloadLen, true);
  offset += 4;
  view.setUint32(offset, jointCount, true);
  offset += 4;
  for (let i = 0; i < jointCount; i++) {
    const j = snapshot.joints[i]!;
    offset = writeF64(view, offset, j.positionOrAngle, `joints[${i}].positionOrAngle`);
    offset = writeF64(view, offset, j.velocity, `joints[${i}].velocity`);
    offset = writeF64(view, offset, j.unwrappedAngle, `joints[${i}].unwrappedAngle`);
  }

  // --- Tag 3: power_and_actuators ---
  view.setUint16(offset, FORGE_STATE_TAGS.POWER_AND_ACTUATORS, true);
  offset += 2;
  view.setUint32(offset, tag3PayloadLen, true);
  offset += 4;
  offset = writeF64(view, offset, snapshot.power.batteryRemainingJ, 'power.batteryRemainingJ');
  offset = writeF64(view, offset, snapshot.power.cumulativeEnergyJ, 'power.cumulativeEnergyJ');
  view.setUint32(offset, actuatorCount, true);
  offset += 4;
  for (let i = 0; i < actuatorCount; i++) {
    const a = snapshot.power.actuators[i]!;
    offset = writeF64(view, offset, a.command, `power.actuators[${i}].command`);
    offset = writeF64(view, offset, a.actualCurrentA, `power.actuators[${i}].actualCurrentA`);
    offset = writeF64(view, offset, a.passiveBrake, `power.actuators[${i}].passiveBrake`);
  }

  // --- Tag 4: controller_vm ---
  view.setUint16(offset, FORGE_STATE_TAGS.CONTROLLER_VM, true);
  offset += 2;
  view.setUint32(offset, tag4PayloadLen, true);
  offset += 4;
  out.set(vmPayload, offset);
  offset += tag4PayloadLen;

  // --- Tag 5: contacts ---
  view.setUint16(offset, FORGE_STATE_TAGS.CONTACTS, true);
  offset += 2;
  view.setUint32(offset, tag5PayloadLen, true);
  offset += 4;
  view.setUint32(offset, contactCount, true);
  offset += 4;
  for (let i = 0; i < contactCount; i++) {
    const c = snapshot.contacts[i]!;
    view.setUint8(offset, c.latchedContact ? 1 : 0);
    offset += 1;
    view.setUint8(offset, c.contactNow ? 1 : 0);
    offset += 1;
  }

  // --- Tag 6: course_progress_and_rules ---
  const cp = snapshot.courseProgress;
  view.setUint16(offset, FORGE_STATE_TAGS.COURSE_PROGRESS_AND_RULES, true);
  offset += 2;
  view.setUint32(offset, tag6PayloadLen, true);
  offset += 4;
  offset = writeF64(view, offset, cp.progressDistanceM, 'courseProgress.progressDistanceM');
  offset = writeF64(view, offset, cp.originM, 'courseProgress.originM');
  offset = writeF64(view, offset, cp.maxProjectionM, 'courseProgress.maxProjectionM');
  view.setInt32(offset, assertI32(cp.confirmedGateIndex, 'courseProgress.confirmedGateIndex'), true);
  offset += 4;
  view.setUint8(offset, cp.pendingGate ? 1 : 0);
  offset += 1;
  view.setUint32(offset, assertU32(cp.outOfBoundsTicks, 'courseProgress.outOfBoundsTicks'), true);
  offset += 4;
  view.setUint8(offset, cp.envelopeViolated ? 1 : 0);
  offset += 1;
  view.setUint32(offset, terminationReasonBytes.byteLength, true);
  offset += 4;
  out.set(terminationReasonBytes, offset);
  offset += terminationReasonBytes.byteLength;

  // --- Tag 7: extension_state ---
  view.setUint16(offset, FORGE_STATE_TAGS.EXTENSION_STATE, true);
  offset += 2;
  view.setUint32(offset, tag7PayloadLen, true);
  offset += 4;
  out.set(extensionBytes, offset);
  offset += tag7PayloadLen;

  if (offset !== totalBytes) {
    throw new Error(`FORGE-STATE-1 internal byte length mismatch: wrote ${offset}, expected ${totalBytes}`);
  }

  return out;
}

/**
 * Computes the SHA-256 hex digest over the `FORGE-STATE-1` binary encoding of `snapshot`.
 */
export function computeForgeStateDigest(snapshot: ForgeStateSnapshot): string {
  return sha256Hex(encodeForgeState(snapshot));
}

/**
 * Decodes and validates the `FORGE-STATE-1` header and all 7 tag-framed sections
 * for round-trip and layout conformance verification.
 */
export function decodeForgeStateHeaderAndTags(bytes: Uint8Array): DecodedForgeState {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('Input must be a Uint8Array');
  }
  if (bytes.byteLength < FORGE_STATE_HEADER_BYTES) {
    throw new RangeError(
      `FORGE-STATE-1 buffer too short: ${bytes.byteLength} < ${FORGE_STATE_HEADER_BYTES}`,
    );
  }

  for (let i = 0; i < FORGE_STATE_MAGIC_BYTES; i++) {
    if (bytes[i] !== MAGIC_BYTES[i]) {
      throw new RangeError(`Invalid FORGE-STATE-1 magic at byte ${i}`);
    }
  }
  const magic = UTF8_DECODER.decode(bytes.subarray(0, FORGE_STATE_MAGIC_BYTES - 1));

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset: number = FORGE_STATE_MAGIC_BYTES;

  const readHashHex = (): string => {
    const hex = bytesToHex(bytes.subarray(offset, offset + 32));
    offset += 32;
    return hex;
  };

  const physicsHashHex = readHashHex();
  const rulesetHashHex = readHashHex();
  const catalogHashHex = readHashHex();
  const engineHashHex = readHashHex();
  const courseHashHex = readHashHex();
  const simCoreHashHex = readHashHex();

  const rawPhase = view.getUint8(offset);
  offset += 1;
  if (rawPhase !== 0 && rawPhase !== 1) {
    throw new RangeError(`Invalid FORGE-STATE-1 phase byte: ${rawPhase}`);
  }
  const phase: SimulationPhase = rawPhase;

  const tick = view.getUint32(offset, true);
  offset += 4;

  const sections: DecodedForgeStateSection[] = [];
  for (let expectedTag = 1; expectedTag <= 7; expectedTag++) {
    if (offset + FORGE_STATE_SECTION_HEADER_BYTES > bytes.byteLength) {
      throw new RangeError(`Truncated section header for tag ${expectedTag} at offset ${offset}`);
    }
    const tag = view.getUint16(offset, true);
    offset += 2;
    const byteLength = view.getUint32(offset, true);
    offset += 4;

    if (tag !== expectedTag) {
      throw new RangeError(
        `Out-of-order or invalid section tag: expected ${expectedTag}, got ${tag}`,
      );
    }
    if (offset + byteLength > bytes.byteLength) {
      throw new RangeError(
        `Truncated payload for tag ${tag}: need ${byteLength} bytes at offset ${offset}, buffer has ${bytes.byteLength}`,
      );
    }

    const payload = bytes.slice(offset, offset + byteLength);
    offset += byteLength;
    sections.push({
      tag: tag as ForgeStateTag,
      byteLength,
      payload,
    });
  }

  if (offset !== bytes.byteLength) {
    throw new RangeError(
      `Trailing bytes after Tag 7: consumed ${offset}, total ${bytes.byteLength}`,
    );
  }

  return {
    header: {
      magic,
      physicsHashHex,
      rulesetHashHex,
      catalogHashHex,
      engineHashHex,
      courseHashHex,
      simCoreHashHex,
      phase,
      tick,
    },
    sections,
  };
}
