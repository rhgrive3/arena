/**
 * Binary State Codec for FORGE ARENA Spec Section 9.1 Tag 4 (`controller_vm`),
 * matching the formal P1 contract in `docs/p1/state-layout-p1.json`.
 *
 * All integers are little-endian:
 *   Section header (6 bytes):
 *     u16  tag = 4 (STATE_TAG_CONTROLLER_VM)
 *     u32  payloadByteLength
 *   Payload (base 28 bytes when regCount=0, actCount=0):
 *     u32  registerCount (<= 128)
 *     i64[registerCount]  registers (two's complement, in [-10^12, +10^12])
 *     u32  actuatorCount (<= 32)
 *     (i64 driveOutput, i64 brakeOutput)[actuatorCount]  in canonical actuator order
 *     u32  lastTickDiagFlags (upper bits ~0x0F must be 0)
 *     u32  cumulativeDiagCounts.divZero
 *     u32  cumulativeDiagCounts.modDomain
 *     u32  cumulativeDiagCounts.sqrtDomain
 *     u32  cumulativeDiagCounts.saturated
 */

import { sha256Hex } from '@forge-arena/math';
import { VM_MAX, VM_MIN, VM_SCALE } from './fixed-point';
import {
  DIAG_VALID_MASK,
  assertDiagCount,
  VM_MAX_ACTUATORS,
  VM_MAX_REGISTERS,
  VmError,
  ControllerVm,
  type VmDiagCounts,
  type VmSnapshot,
} from './vm';

export const STATE_TAG_CONTROLLER_VM = 4;
export const STATE_TAG4_HEADER_BYTES = 6; // u16 tag + u32 byteLength
export const STATE_TAG4_BASE_PAYLOAD_BYTES = 28; // 4 + 4 + 4 + 16

export interface DecodedVmState {
  readonly tag: number;
  readonly registers: BigInt64Array;
  readonly actuatorOutputs: ReadonlyArray<{
    readonly drive: bigint;
    readonly brake: bigint;
  }>;
  readonly lastTickDiagFlags: number;
  readonly cumulativeDiagCounts: Readonly<VmDiagCounts>;
}

function isControllerVm(source: ControllerVm | VmSnapshot): source is ControllerVm {
  return source instanceof ControllerVm;
}

function assertUniqueActuatorOrder(order: readonly string[]): void {
  if (order.length > VM_MAX_ACTUATORS) {
    throw new VmError(
      'VM_ERROR',
      `actuatorOrder length (${order.length}) exceeds limit ${VM_MAX_ACTUATORS}`,
    );
  }
  const seen = new Set<string>();
  for (const id of order) {
    if (seen.has(id)) {
      throw new VmError('VM_ERROR', `Duplicate actuator id "${id}" in actuatorOrder`);
    }
    seen.add(id);
  }
}

function resolveActuatorValues(
  source: ControllerVm | VmSnapshot,
  actuatorOrder?: readonly string[],
): {
  readonly order: readonly string[];
  readonly drives: readonly bigint[];
  readonly brakes: readonly bigint[];
} {
  const snapshot = isControllerVm(source) ? source.snapshot() : source;
  function checkedMap(entries: VmSnapshot['driveOutputs'], min: bigint, label: string): Map<string, bigint> {
    if (!Array.isArray(entries) || entries.length > VM_MAX_ACTUATORS) {
      throw new VmError('VM_ERROR', `Invalid ${label} entries`);
    }
    const result = new Map<string, bigint>();
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
          entry[0].length === 0 || result.has(entry[0]) || typeof entry[1] !== 'bigint' ||
          entry[1] < min || entry[1] > VM_SCALE) {
        throw new VmError('VM_ERROR', `Invalid ${label} entry`);
      }
      result.set(entry[0], entry[1]);
    }
    return result;
  }
  const driveMap = checkedMap(snapshot.driveOutputs, -VM_SCALE, 'drive');
  const brakeMap = checkedMap(snapshot.brakeOutputs, 0n, 'brake');
  const canonicalOrder = [...driveMap.keys()].sort();
  const order = actuatorOrder ?? canonicalOrder;
  assertUniqueActuatorOrder(order);
  if (order.length !== canonicalOrder.length || brakeMap.size !== canonicalOrder.length ||
      order.some((id, i) => id !== canonicalOrder[i] || !brakeMap.has(id))) {
    throw new VmError('VM_ERROR', 'Actuator sets/order do not match canonical state');
  }
  return { order, drives: order.map(id => driveMap.get(id)!), brakes: order.map(id => brakeMap.get(id)!) };
}

/**
 * Encodes the Tag 4 (`controller_vm`) payload bytes (excluding the 6-byte section header).
 */
export function encodeVmStatePayload(
  source: ControllerVm | VmSnapshot,
  actuatorOrder?: readonly string[],
): Uint8Array {
  const regs = source.registers;
  if (!(regs instanceof BigInt64Array)) throw new VmError('VM_ERROR', 'Invalid registers');
  const regCount = regs.length;
  if (regCount > VM_MAX_REGISTERS) {
    throw new VmError('VM_ERROR', `registerCount (${regCount}) exceeds limit ${VM_MAX_REGISTERS}`);
  }
  for (const r of regs) {
    if (r < VM_MIN || r > VM_MAX) throw new VmError('VM_ERROR', 'Register out of range');
  }
  const flags = source.lastTickDiagFlags;
  if (!Number.isInteger(flags) || flags < 0 || flags > DIAG_VALID_MASK) {
    throw new VmError('VM_ERROR', 'Invalid diagnostic flags');
  }
  const counts = source.cumulativeDiagCounts;
  if (!counts || typeof counts !== 'object') throw new VmError('VM_ERROR', 'Missing diagnostic counters');
  const checkedCounts = {
    divZero: assertDiagCount(counts.divZero, 'divZero'),
    modDomain: assertDiagCount(counts.modDomain, 'modDomain'),
    sqrtDomain: assertDiagCount(counts.sqrtDomain, 'sqrtDomain'),
    saturated: assertDiagCount(counts.saturated, 'saturated'),
  };
  const { order, drives, brakes } = resolveActuatorValues(source, actuatorOrder);
  const actCount = order.length;

  const payloadBytes = 4 + regCount * 8 + 4 + actCount * 16 + 20;
  const buf = new ArrayBuffer(payloadBytes);
  const view = new DataView(buf);
  let offset = 0;

  // u32 registerCount + i64[] registers
  view.setUint32(offset, regCount, true);
  offset += 4;
  for (let i = 0; i < regCount; i++) {
    view.setBigInt64(offset, regs[i]!, true);
    offset += 8;
  }

  // u32 actuatorCount + (i64 drive, i64 brake)[] in actuator order
  view.setUint32(offset, actCount, true);
  offset += 4;
  for (let i = 0; i < actCount; i++) {
    view.setBigInt64(offset, drives[i]!, true);
    offset += 8;
    view.setBigInt64(offset, brakes[i]!, true);
    offset += 8;
  }

  // u32 lastTickDiagFlags
  view.setUint32(offset, flags, true);
  offset += 4;

  // u32 x 4 cumulativeDiagCounts
  view.setUint32(offset, checkedCounts.divZero, true);
  offset += 4;
  view.setUint32(offset, checkedCounts.modDomain, true);
  offset += 4;
  view.setUint32(offset, checkedCounts.sqrtDomain, true);
  offset += 4;
  view.setUint32(offset, checkedCounts.saturated, true);

  return new Uint8Array(buf);
}

/**
 * Encodes the complete Spec 9.1 Tag 4 (`controller_vm`) binary section:
 *   [u16 tag=4][u32 payloadByteLength][payload...]
 */
export function encodeVmStateSection(
  source: ControllerVm | VmSnapshot,
  actuatorOrder?: readonly string[],
): Uint8Array {
  const payload = encodeVmStatePayload(source, actuatorOrder);
  const section = new Uint8Array(STATE_TAG4_HEADER_BYTES + payload.byteLength);
  const view = new DataView(section.buffer, section.byteOffset, section.byteLength);
  view.setUint16(0, STATE_TAG_CONTROLLER_VM, true);
  view.setUint32(2, payload.byteLength, true);
  section.set(payload, STATE_TAG4_HEADER_BYTES);
  return section;
}

/**
 * Safely decodes and validates a Tag 4 (`controller_vm`) binary section.
 * Enforces regCount <= 128, actCount <= 32, and exact payload byte length BEFORE any array
 * allocation (OOM prevention), and validates all decoded value ranges and flag masks.
 * Throws VmError('VM_ERROR', ...) on any malformed or out-of-range input.
 */
export function decodeVmStateSection(bytes: Uint8Array): DecodedVmState {
  if (bytes.byteLength < STATE_TAG4_HEADER_BYTES + STATE_TAG4_BASE_PAYLOAD_BYTES) {
    throw new VmError('VM_ERROR', `Tag 4 section too short: ${bytes.byteLength} bytes`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = view.getUint16(0, true);
  if (tag !== STATE_TAG_CONTROLLER_VM) {
    throw new VmError('VM_ERROR', `Expected Tag ${STATE_TAG_CONTROLLER_VM}, got ${tag}`);
  }
  const payloadLen = view.getUint32(2, true);
  if (STATE_TAG4_HEADER_BYTES + payloadLen !== bytes.byteLength) {
    throw new VmError(
      'VM_ERROR',
      `Tag 4 payload length mismatch: header=${payloadLen}, actual=${bytes.byteLength - STATE_TAG4_HEADER_BYTES}`,
    );
  }

  // Validate regCount, actCount, and exact payload length BEFORE allocating BigInt64Array.
  const regCount = view.getUint32(STATE_TAG4_HEADER_BYTES, true);
  if (regCount > VM_MAX_REGISTERS) {
    throw new VmError(
      'VM_ERROR',
      `Tag 4 regCount (${regCount}) exceeds maximum allowed (${VM_MAX_REGISTERS})`,
    );
  }

  const actCountOffset = STATE_TAG4_HEADER_BYTES + 4 + regCount * 8;
  if (actCountOffset + 4 > bytes.byteLength) {
    throw new VmError(
      'VM_ERROR',
      `Tag 4 section truncated before actuatorCount (regCount=${regCount}, bytes=${bytes.byteLength})`,
    );
  }

  const actCount = view.getUint32(actCountOffset, true);
  if (actCount > VM_MAX_ACTUATORS) {
    throw new VmError(
      'VM_ERROR',
      `Tag 4 actCount (${actCount}) exceeds maximum allowed (${VM_MAX_ACTUATORS})`,
    );
  }

  const expectedPayloadLen = 4 + regCount * 8 + 4 + actCount * 16 + 20;
  if (payloadLen !== expectedPayloadLen) {
    throw new VmError(
      'VM_ERROR',
      `Tag 4 payload length (${payloadLen}) does not match expected (${expectedPayloadLen}) for regCount=${regCount}, actCount=${actCount}`,
    );
  }

  // Safe to allocate now that bounds and exact byte length are verified.
  let offset = STATE_TAG4_HEADER_BYTES + 4;
  const registers = new BigInt64Array(regCount);
  for (let i = 0; i < regCount; i++) {
    const val = view.getBigInt64(offset, true);
    if (val < VM_MIN || val > VM_MAX) {
      throw new VmError(
        'VM_ERROR',
        `Tag 4 register[${i}] (${val}) out of valid range [${VM_MIN}, ${VM_MAX}]`,
      );
    }
    registers[i] = val;
    offset += 8;
  }

  // Advance past actuatorCount (already read and validated)
  offset += 4;

  const actuatorOutputs: Array<{ readonly drive: bigint; readonly brake: bigint }> = [];
  for (let i = 0; i < actCount; i++) {
    const drive = view.getBigInt64(offset, true);
    offset += 8;
    const brake = view.getBigInt64(offset, true);
    offset += 8;
    if (drive < -VM_SCALE || drive > VM_SCALE) {
      throw new VmError(
        'VM_ERROR',
        `Tag 4 actuator[${i}].drive (${drive}) out of valid range [${-VM_SCALE}, ${VM_SCALE}]`,
      );
    }
    if (brake < 0n || brake > VM_SCALE) {
      throw new VmError(
        'VM_ERROR',
        `Tag 4 actuator[${i}].brake (${brake}) out of valid range [0, ${VM_SCALE}]`,
      );
    }
    actuatorOutputs.push({ drive, brake });
  }

  const lastTickDiagFlags = view.getUint32(offset, true);
  offset += 4;
  if ((lastTickDiagFlags & ~DIAG_VALID_MASK) !== 0) {
    throw new VmError(
      'VM_ERROR',
      `Tag 4 lastTickDiagFlags (0x${lastTickDiagFlags.toString(16)}) has invalid upper bits`,
    );
  }

  const divZero = view.getUint32(offset, true);
  offset += 4;
  const modDomain = view.getUint32(offset, true);
  offset += 4;
  const sqrtDomain = view.getUint32(offset, true);
  offset += 4;
  const saturated = view.getUint32(offset, true);
  offset += 4;

  return {
    tag,
    registers,
    actuatorOutputs,
    lastTickDiagFlags,
    cumulativeDiagCounts: { divZero, modDomain, sqrtDomain, saturated },
  };
}

/**
 * Computes the canonical SHA-256 hex digest of the Tag 4 (`controller_vm`) state section
 * using `@forge-arena/math`'s pure-TS `sha256Hex`.
 */
export function computeVmStateDigest(
  source: ControllerVm | VmSnapshot,
  actuatorOrder?: readonly string[],
): string {
  return sha256Hex(encodeVmStateSection(source, actuatorOrder));
}
