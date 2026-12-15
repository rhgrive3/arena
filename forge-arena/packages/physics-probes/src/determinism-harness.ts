/**
 * FORGE ARENA P0 Determinism Harness
 *
 * Implements:
 * 1. Section 9.1 `stateDigest` binary contract v1 encoder + SHA-256 digest
 *    - Header: ASCII "FORGE-STATE-1\0", 6x 32-byte SHA-256 identity hashes,
 *      phase (u8), tick (u32 LE)
 *    - Sections: tag (u16 LE), byteLength (u32 LE), payload
 *    - Little-endian integers, u32-prefixed arrays, u8 bools, two's-complement i64,
 *      finite IEEE 754 f64 with -0 -> +0 bit normalization,
 *      quaternion sign canonicalization (w, x, y, z order, no quantization).
 * 2. Rapier checkpoint lifecycle management:
 *    - `world.takeSnapshot()` -> `checkpointDigest` (SHA-256)
 *    - `World.restoreSnapshot(bytes)` with empirical verification of:
 *      (a) body / collider / impulseJoint handle preservation & safe rebinding
 *      (b) `IntegrationParameters` preservation & re-application if needed
 *      (c) canonical `EventQueue` collision & contact-force draining
 */

import type RAPIER from '@dimforge/rapier3d-deterministic';
import { bytesToHex, hexToBytes, sha256Bytes, sha256Hex } from './sha256.js';
import p0PhysicsConfig from '../../../rulesets/p0-physics-config.json';
import p0StateLayout from '../../../docs/p0/state-layout-p0.json';

export type RapierModule = typeof RAPIER;

export const STATE_DIGEST_MAGIC = 'FORGE-STATE-1\0';
export const STATE_DIGEST_MAGIC_BYTES = new Uint8Array([
  0x46, 0x4f, 0x52, 0x47, 0x45, 0x2d, 0x53, 0x54, 0x41, 0x54, 0x45, 0x2d, 0x31, 0x00,
]);

export const STATE_PHASE_SETTLING = 0 as const;
export const STATE_PHASE_COMPETITION = 1 as const;
export type StatePhase = typeof STATE_PHASE_SETTLING | typeof STATE_PHASE_COMPETITION;

export const STATE_SECTION_TAG = {
  BODIES: 1,
  JOINTS: 2,
  POWER_ACTUATORS: 3,
  VM: 4,
  CONTACTS: 5,
  PROGRESS: 6,
  EXTRA: 7,
} as const;

export type Vec3Tuple = readonly [number, number, number];
export type QuaternionTuple = readonly [number, number, number, number]; // [x, y, z, w]

const UTF8_ENCODER = new TextEncoder();

/**
 * Normalizes a finite f64 value so that `-0` becomes `+0`.
 * Rejects NaN, +Infinity, and -Infinity per Section 3.1 / 9.1.
 */
export function normalizeFiniteF64(value: number, label = 'f64'): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Non-finite IEEE 754 value for ${label}: ${String(value)}`);
  }
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Canonicalizes quaternion sign without quantization (Section 9.1):
 * - Validates all 4 components are finite
 * - Normalizes -0 -> +0
 * - Finds the first non-zero component in order (w, x, y, z)
 * - If negative, negates all 4 components so q and -q produce identical bytes
 */
export function canonicalizeQuaternionSign(q: QuaternionTuple): [number, number, number, number] {
  let x = normalizeFiniteF64(q[0], 'quat.x');
  let y = normalizeFiniteF64(q[1], 'quat.y');
  let z = normalizeFiniteF64(q[2], 'quat.z');
  let w = normalizeFiniteF64(q[3], 'quat.w');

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
 * Maximum byte capacity permitted for a single BinaryStateWriter instance (256 MiB).
 */
export const BINARY_STATE_WRITER_MAX_CAPACITY = 256 * 1024 * 1024;
const BINARY_STATE_WRITER_MIN_GROWTH = 64;

/**
 * Growable little-endian binary writer for Section 9.1 stateDigest v1.
 */
export class BinaryStateWriter {
  private buf: Uint8Array;
  private view: DataView;
  private offset = 0;
  private readonly maxCapacity: number;

  constructor(initialCapacity = 1024, maxCapacity = BINARY_STATE_WRITER_MAX_CAPACITY) {
    if (
      typeof maxCapacity !== 'number' ||
      !Number.isInteger(maxCapacity) ||
      maxCapacity <= 0 ||
      maxCapacity > BINARY_STATE_WRITER_MAX_CAPACITY
    ) {
      throw new RangeError(
        `Invalid BinaryStateWriter maxCapacity: ${String(maxCapacity)} (expected integer in [1, ${BINARY_STATE_WRITER_MAX_CAPACITY}])`,
      );
    }
    if (
      typeof initialCapacity !== 'number' ||
      !Number.isInteger(initialCapacity) ||
      initialCapacity < 0 ||
      initialCapacity > maxCapacity
    ) {
      throw new RangeError(
        `Invalid BinaryStateWriter initialCapacity: ${String(initialCapacity)} (expected integer in [0, ${maxCapacity}])`,
      );
    }
    this.maxCapacity = maxCapacity;
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    if (!Number.isInteger(extra) || extra < 0) {
      throw new RangeError(`Invalid BinaryStateWriter write size: ${String(extra)}`);
    }
    const needed = this.offset + extra;
    if (!Number.isSafeInteger(needed) || needed > this.maxCapacity) {
      throw new RangeError(
        `BinaryStateWriter capacity overflow: needed ${needed} bytes exceeds maxCapacity ${this.maxCapacity}`,
      );
    }
    if (needed <= this.buf.byteLength) return;
    let nextCap = Math.min(
      this.maxCapacity,
      Math.max(BINARY_STATE_WRITER_MIN_GROWTH, this.buf.byteLength * 2),
    );
    while (nextCap < needed && nextCap < this.maxCapacity) {
      nextCap = Math.min(this.maxCapacity, nextCap * 2);
    }
    if (nextCap < needed) {
      throw new RangeError(
        `BinaryStateWriter capacity overflow: needed ${needed} bytes exceeds maxCapacity ${this.maxCapacity}`,
      );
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

  writeI64LE(value: bigint): void {
    this.ensure(8);
    this.view.setBigInt64(this.offset, value, true);
    this.offset += 8;
  }

  writeF64LE(value: number, label?: string): void {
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

  writeSection(tag: number, writePayload: (sectionWriter: BinaryStateWriter) => void): void {
    const payloadWriter = new BinaryStateWriter(256);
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

export interface StateIdentityHashes {
  readonly physicsHash: Uint8Array;
  readonly rulesetHash: Uint8Array;
  readonly catalogHash: Uint8Array;
  readonly engineHash: Uint8Array;
  readonly courseHash: Uint8Array;
  readonly simCoreHash: Uint8Array;
}

export interface BodyDigestRecord {
  readonly position: Vec3Tuple;
  readonly rotation: QuaternionTuple; // [x, y, z, w]
  readonly linvel: Vec3Tuple;
  readonly angvel: Vec3Tuple;
  readonly isSleeping: boolean;
}

export interface JointDigestRecord {
  readonly positionOrAngle: number;
  readonly velocity: number;
  readonly unwrappedAngle: number;
}

export interface ActuatorDigestRecord {
  readonly command: number;
  readonly actualCurrentA: number;
  readonly passiveBrake: number;
}

export interface PowerDigestSection {
  readonly batteryRemainingJ: number;
  readonly cumulativeEnergyJ: number;
  readonly actuators: readonly ActuatorDigestRecord[];
}

export interface VmDigestSection {
  readonly registers: readonly bigint[];
  readonly outputLatches: readonly number[];
  readonly diagFlags: number;
  readonly cumulativeDiagCount: number;
}

export interface PartContactDigestRecord {
  readonly latchedContact: boolean;
  readonly contactNow: boolean;
}

export interface ProgressDigestSection {
  readonly progressDistanceM: number;
  readonly originM: number;
  readonly maxProjectionM: number;
  readonly confirmedGateIndex: number;
  readonly pendingGate: boolean;
  readonly outOfBoundsTicks: number;
  readonly envelopeViolated: boolean;
  readonly terminationReason: string;
}

export interface StateDigestInput {
  readonly identity: StateIdentityHashes;
  readonly phase: StatePhase;
  readonly tick: number;
  readonly bodies: readonly BodyDigestRecord[];
  readonly joints?: readonly JointDigestRecord[];
  readonly power?: PowerDigestSection;
  readonly vm?: VmDigestSection;
  readonly contacts?: readonly PartContactDigestRecord[];
  readonly progress?: ProgressDigestSection;
  readonly extra?: Uint8Array;
}

export interface StateDigestResult {
  readonly bytes: Uint8Array;
  readonly digestBytes: Uint8Array;
  readonly digestHex: string;
}

function assertHash32(bytes: Uint8Array, name: string): void {
  if (bytes.byteLength !== 32) {
    throw new RangeError(`${name} must be exactly 32 bytes, got ${bytes.byteLength}`);
  }
}

/**
 * Deterministic RFC 8785-style canonical JSON serializer:
 * - Object keys sorted by UTF-16 code units
 * - Finite IEEE 754 numbers only (-0 normalized to 0)
 * - No whitespace
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    const n = normalizeFiniteF64(value as number, 'canonicalJson.number');
    return JSON.stringify(n);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalizeJson(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`Unsupported JSON value type: ${t}`);
}

/**
 * Computes the SHA-256 (32 bytes) of canonical docs/p0/state-layout-p0.json.
 */
export function computeP0StateLayoutHashBytes(layout: unknown = p0StateLayout): Uint8Array {
  return sha256Bytes(canonicalizeJson(layout));
}

/**
 * Computes the P0 rulesetHash (32 bytes) from canonical rulesets/p0-physics-config.json
 * combined with the SHA-256 of docs/p0/state-layout-p0.json (Spec 9.1).
 */
export function computeP0RulesetHashBytes(
  physicsConfig: unknown = p0PhysicsConfig,
  stateLayout: unknown = p0StateLayout,
): Uint8Array {
  const stateLayoutSha256 = bytesToHex(computeP0StateLayoutHashBytes(stateLayout));
  return sha256Bytes(
    canonicalizeJson({
      physicsConfig,
      stateLayoutSha256,
    }),
  );
}

/**
 * Decodes the pinned rapier_wasm3d_bg.wasm SHA-256 hex digest into 32 raw bytes.
 */
export function getP0EngineWasmHashBytes(
  wasmSha256Hex: string = p0PhysicsConfig.engine.wasmSha256,
): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(wasmSha256Hex)) {
    throw new RangeError(`engineWasmSha256Hex must be 64 hex characters, got "${wasmSha256Hex}"`);
  }
  const bytes = hexToBytes(wasmSha256Hex.toLowerCase());
  assertHash32(bytes, 'engineHash');
  return bytes;
}

export const P0_STATE_LAYOUT_HASH_HEX = bytesToHex(computeP0StateLayoutHashBytes());
export const P0_RULESET_HASH_HEX = bytesToHex(computeP0RulesetHashBytes());
export const P0_ENGINE_WASM_HASH_HEX = p0PhysicsConfig.engine.wasmSha256.toLowerCase();

/**
 * Generates deterministic 32-byte identity hashes for independent P0 fixtures.
 * - `rulesetHash` is computed from canonical `rulesets/p0-physics-config.json` +
 *   `docs/p0/state-layout-p0.json` SHA-256 (Spec 9.1).
 * - `engineHash` is bound to the actual `rapier_wasm3d_bg.wasm` 32-byte SHA-256.
 */
export function createP0FixtureIdentityHashes(
  fixtureName: string,
  engineWasmSha256Hex: string = p0PhysicsConfig.engine.wasmSha256,
): StateIdentityHashes {
  return {
    physicsHash: sha256Bytes(`forge-arena:p0:physics:${fixtureName}`),
    rulesetHash: computeP0RulesetHashBytes(),
    catalogHash: sha256Bytes(`forge-arena:p0:catalog:p0-independent`),
    engineHash: getP0EngineWasmHashBytes(engineWasmSha256Hex),
    courseHash: sha256Bytes(`forge-arena:p0:course:${fixtureName}`),
    simCoreHash: sha256Bytes(`forge-arena:p0:sim-core:determinism-harness-v1`),
  };
}

/**
 * Encodes a committed simulation state according to Section 9.1 byte contract v1.
 */
export function encodeStateV1(input: StateDigestInput): Uint8Array {
  assertHash32(input.identity.physicsHash, 'physicsHash');
  assertHash32(input.identity.rulesetHash, 'rulesetHash');
  assertHash32(input.identity.catalogHash, 'catalogHash');
  assertHash32(input.identity.engineHash, 'engineHash');
  assertHash32(input.identity.courseHash, 'courseHash');
  assertHash32(input.identity.simCoreHash, 'simCoreHash');

  const writer = new BinaryStateWriter(512 + input.bodies.length * 112);

  // Header: ASCII "FORGE-STATE-1\0"
  writer.writeBytes(STATE_DIGEST_MAGIC_BYTES);

  // 6 x 32-byte SHA-256 identity hashes in exact specification order
  writer.writeBytes(input.identity.physicsHash);
  writer.writeBytes(input.identity.rulesetHash);
  writer.writeBytes(input.identity.catalogHash);
  writer.writeBytes(input.identity.engineHash);
  writer.writeBytes(input.identity.courseHash);
  writer.writeBytes(input.identity.simCoreHash);

  // phase u8, tick u32 LE
  writer.writeU8(input.phase);
  writer.writeU32LE(input.tick);

  // Tag 1: Bodies (position 3, canonical quaternion 4, linvel 3, angvel 3, sleep u8)
  writer.writeSection(STATE_SECTION_TAG.BODIES, (s) => {
    s.writeU32LE(input.bodies.length);
    for (let i = 0; i < input.bodies.length; i++) {
      const b = input.bodies[i]!;
      s.writeF64LE(b.position[0], `body[${i}].pos.x`);
      s.writeF64LE(b.position[1], `body[${i}].pos.y`);
      s.writeF64LE(b.position[2], `body[${i}].pos.z`);

      const q = canonicalizeQuaternionSign(b.rotation);
      s.writeF64LE(q[0], `body[${i}].rot.x`);
      s.writeF64LE(q[1], `body[${i}].rot.y`);
      s.writeF64LE(q[2], `body[${i}].rot.z`);
      s.writeF64LE(q[3], `body[${i}].rot.w`);

      s.writeF64LE(b.linvel[0], `body[${i}].linvel.x`);
      s.writeF64LE(b.linvel[1], `body[${i}].linvel.y`);
      s.writeF64LE(b.linvel[2], `body[${i}].linvel.z`);

      s.writeF64LE(b.angvel[0], `body[${i}].angvel.x`);
      s.writeF64LE(b.angvel[1], `body[${i}].angvel.y`);
      s.writeF64LE(b.angvel[2], `body[${i}].angvel.z`);

      s.writeBool(b.isSleeping);
    }
  });

  // Tag 2: Joints
  const joints = input.joints ?? [];
  writer.writeSection(STATE_SECTION_TAG.JOINTS, (s) => {
    s.writeU32LE(joints.length);
    for (let i = 0; i < joints.length; i++) {
      const j = joints[i]!;
      s.writeF64LE(j.positionOrAngle, `joint[${i}].posOrAngle`);
      s.writeF64LE(j.velocity, `joint[${i}].velocity`);
      s.writeF64LE(j.unwrappedAngle, `joint[${i}].unwrappedAngle`);
    }
  });

  // Tag 3: Power / Actuators
  const power = input.power ?? { batteryRemainingJ: 0, cumulativeEnergyJ: 0, actuators: [] };
  writer.writeSection(STATE_SECTION_TAG.POWER_ACTUATORS, (s) => {
    s.writeF64LE(power.batteryRemainingJ, 'power.batteryRemainingJ');
    s.writeF64LE(power.cumulativeEnergyJ, 'power.cumulativeEnergyJ');
    s.writeU32LE(power.actuators.length);
    for (let i = 0; i < power.actuators.length; i++) {
      const a = power.actuators[i]!;
      s.writeF64LE(a.command, `actuator[${i}].command`);
      s.writeF64LE(a.actualCurrentA, `actuator[${i}].actualCurrentA`);
      s.writeF64LE(a.passiveBrake, `actuator[${i}].passiveBrake`);
    }
  });

  // Tag 4: VM state
  const vm = input.vm ?? { registers: [], outputLatches: [], diagFlags: 0, cumulativeDiagCount: 0 };
  writer.writeSection(STATE_SECTION_TAG.VM, (s) => {
    s.writeU32LE(vm.registers.length);
    for (const r of vm.registers) {
      s.writeI64LE(r);
    }
    s.writeU32LE(vm.outputLatches.length);
    for (let i = 0; i < vm.outputLatches.length; i++) {
      s.writeF64LE(vm.outputLatches[i]!, `vm.latch[${i}]`);
    }
    s.writeU32LE(vm.diagFlags);
    s.writeU32LE(vm.cumulativeDiagCount);
  });

  // Tag 5: Contacts
  const contacts = input.contacts ?? [];
  writer.writeSection(STATE_SECTION_TAG.CONTACTS, (s) => {
    s.writeU32LE(contacts.length);
    for (const c of contacts) {
      s.writeBool(c.latchedContact);
      s.writeBool(c.contactNow);
    }
  });

  // Tag 6: Progress / Termination
  const progress = input.progress ?? {
    progressDistanceM: 0,
    originM: 0,
    maxProjectionM: 0,
    confirmedGateIndex: -1,
    pendingGate: false,
    outOfBoundsTicks: 0,
    envelopeViolated: false,
    terminationReason: '',
  };
  writer.writeSection(STATE_SECTION_TAG.PROGRESS, (s) => {
    s.writeF64LE(progress.progressDistanceM, 'progress.distanceM');
    s.writeF64LE(progress.originM, 'progress.originM');
    s.writeF64LE(progress.maxProjectionM, 'progress.maxProjectionM');
    s.writeI32LE(progress.confirmedGateIndex);
    s.writeBool(progress.pendingGate);
    s.writeU32LE(progress.outOfBoundsTicks);
    s.writeBool(progress.envelopeViolated);
    s.writeUtf8String(progress.terminationReason);
  });

  // Tag 7: Extra shared state
  const extra = input.extra ?? new Uint8Array(0);
  writer.writeSection(STATE_SECTION_TAG.EXTRA, (s) => {
    s.writeBytes(extra);
  });

  return writer.toUint8Array();
}

/**
 * Computes Section 9.1 stateDigest v1 (raw bytes + SHA-256 digest).
 */
export function computeStateDigestV1(input: StateDigestInput): StateDigestResult {
  const bytes = encodeStateV1(input);
  const digestBytes = sha256Bytes(bytes);
  return {
    bytes,
    digestBytes,
    digestHex: bytesToHex(digestBytes),
  };
}

// ---------------------------------------------------------------------------
// Rapier State Extraction & Handle Registry / Checkpoint Lifecycle
// ---------------------------------------------------------------------------

export interface TrackedEntityHandle {
  readonly id: string;
  readonly handle: number;
}

export interface TrackedJointHandle extends TrackedEntityHandle {
  readonly kind: 'revolute' | 'prismatic' | 'fixed';
  readonly bodyAId: string;
  readonly bodyBId: string;
  readonly axisLocalA: Vec3Tuple;
  readonly anchorLocalA?: Vec3Tuple;
  readonly anchorLocalB?: Vec3Tuple;
  readonly initialRelativeQuat?: QuaternionTuple;
}

export interface HandleRegistry {
  readonly bodies: readonly TrackedEntityHandle[];
  readonly colliders: readonly TrackedEntityHandle[];
  readonly joints: readonly TrackedJointHandle[];
}

export interface IntegrationParametersSnapshot {
  readonly dt: number;
  readonly numSolverIterations: number;
  readonly numInternalPgsIterations: number;
  readonly maxCcdSubsteps: number;
  readonly lengthUnit: number;
  readonly normalizedAllowedLinearError: number;
  readonly normalizedPredictionDistance: number;
  readonly contact_erp: number;
}

export function readIntegrationParameters(world: RAPIER.World): IntegrationParametersSnapshot {
  const p = world.integrationParameters;
  return {
    dt: p.dt,
    numSolverIterations: p.numSolverIterations,
    numInternalPgsIterations: p.numInternalPgsIterations,
    maxCcdSubsteps: p.maxCcdSubsteps,
    lengthUnit: p.lengthUnit,
    normalizedAllowedLinearError: p.normalizedAllowedLinearError,
    normalizedPredictionDistance: p.normalizedPredictionDistance,
    contact_erp: p.contact_erp,
  };
}

export interface ApplyIntegrationParametersInput extends Partial<IntegrationParametersSnapshot> {
  readonly contactNaturalFrequency?: number;
}

export function applyIntegrationParameters(
  world: RAPIER.World,
  params: ApplyIntegrationParametersInput,
): void {
  const p = world.integrationParameters;
  if (params.dt !== undefined) p.dt = params.dt;
  if (params.numSolverIterations !== undefined) p.numSolverIterations = params.numSolverIterations;
  if (params.numInternalPgsIterations !== undefined) {
    p.numInternalPgsIterations = params.numInternalPgsIterations;
  }
  if (params.maxCcdSubsteps !== undefined) p.maxCcdSubsteps = params.maxCcdSubsteps;
  if (params.lengthUnit !== undefined) p.lengthUnit = params.lengthUnit;
  if (params.normalizedAllowedLinearError !== undefined) {
    p.normalizedAllowedLinearError = params.normalizedAllowedLinearError;
  }
  if (params.normalizedPredictionDistance !== undefined) {
    p.normalizedPredictionDistance = params.normalizedPredictionDistance;
  }
  if (params.contactNaturalFrequency !== undefined) {
    p.contact_natural_frequency = params.contactNaturalFrequency;
  }
}

export interface CheckpointRecord {
  readonly bytes: Uint8Array;
  readonly digestHex: string;
  readonly byteLength: number;
  readonly captureMs: number;
  readonly integrationParams: IntegrationParametersSnapshot;
  readonly registry: HandleRegistry;
  readonly worldBodyHandles: readonly number[];
  readonly worldColliderHandles: readonly number[];
  readonly worldJointHandles: readonly number[];
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : 0;
}

function collectAllWorldHandles(world: RAPIER.World): {
  bodies: number[];
  colliders: number[];
  joints: number[];
} {
  const bodies: number[] = [];
  world.forEachRigidBody((b) => bodies.push(b.handle));

  const colliders: number[] = [];
  world.forEachCollider((c) => colliders.push(c.handle));

  const joints: number[] = [];
  world.impulseJoints.forEach((j) => joints.push(j.handle));

  return { bodies, colliders, joints };
}

/**
 * Captures a full Rapier world snapshot, SHA-256 checkpointDigest,
 * IntegrationParameters snapshot, and tracked handles.
 */
export function captureCheckpoint(
  world: RAPIER.World,
  registry: HandleRegistry,
): CheckpointRecord {
  const t0 = nowMs();
  const rawBytes = world.takeSnapshot();
  // Copy into an independent Uint8Array so later WASM heap growth never aliases it
  const bytes = new Uint8Array(rawBytes.byteLength);
  bytes.set(rawBytes);
  const captureMs = nowMs() - t0;

  const digestHex = sha256Hex(bytes);
  const integrationParams = readIntegrationParameters(world);
  const allHandles = collectAllWorldHandles(world);

  return {
    bytes,
    digestHex,
    byteLength: bytes.byteLength,
    captureMs,
    integrationParams,
    registry: {
      bodies: registry.bodies.map((b) => ({ ...b })),
      colliders: registry.colliders.map((c) => ({ ...c })),
      joints: registry.joints.map((j) => ({ ...j })),
    },
    worldBodyHandles: allHandles.bodies,
    worldColliderHandles: allHandles.colliders,
    worldJointHandles: allHandles.joints,
  };
}

export interface HandleVerificationReport {
  readonly bodiesPreserved: boolean;
  readonly collidersPreserved: boolean;
  readonly jointsPreserved: boolean;
  readonly allWorldHandlesExactMatch: boolean;
  readonly totalBodies: number;
  readonly totalColliders: number;
  readonly totalJoints: number;
  readonly mismatchedBodyIds: readonly string[];
  readonly mismatchedColliderIds: readonly string[];
  readonly mismatchedJointIds: readonly string[];
}

export interface IntegrationParamFieldDiff {
  readonly before: number;
  readonly after: number;
  readonly preserved: boolean;
}

export interface IntegrationParametersVerificationReport {
  readonly allPreserved: boolean;
  readonly fields: Readonly<Record<keyof IntegrationParametersSnapshot, IntegrationParamFieldDiff>>;
  readonly reappliedFields: readonly (keyof IntegrationParametersSnapshot)[];
}

export interface CheckpointRestoreResult {
  readonly world: RAPIER.World;
  readonly restoreMs: number;
  readonly handles: HandleVerificationReport;
  readonly integrationParams: IntegrationParametersVerificationReport;
  readonly reboundRegistry: HandleRegistry;
  readonly bodiesById: ReadonlyMap<string, RAPIER.RigidBody>;
  readonly collidersById: ReadonlyMap<string, RAPIER.Collider>;
  readonly jointsById: ReadonlyMap<string, RAPIER.ImpulseJoint>;
  readonly colliderHandleToId: ReadonlyMap<number, string>;
}

export interface RestoreCheckpointOptions {
  /**
   * When true (default), any IntegrationParameters field that was NOT preserved
   * by snapshot deserialization is explicitly re-applied after measurement.
   */
  readonly reapplyIntegrationParamsIfNeeded?: boolean;
  /**
   * Optional reusable SerializationPipeline to avoid per-restore pipeline allocation.
   * When omitted, a temporary pipeline is created and freed in `finally`.
   */
  readonly serializationPipeline?: RAPIER.SerializationPipeline;
}

/**
 * Restores a Rapier world from snapshot bytes using a SerializationPipeline and
 * explicitly freeing `RawDeserializedWorld` to prevent WASM heap leaks.
 */
export function restoreWorldWithPipeline(
  rapier: RapierModule,
  pipeline: RAPIER.SerializationPipeline,
  bytes: Uint8Array,
): RAPIER.World {
  const raw = pipeline.raw.deserializeAll(bytes);
  if (!raw) {
    throw new Error('SerializationPipeline.raw.deserializeAll returned null/undefined');
  }
  try {
    const world = rapier.World.fromRaw(raw);
    if (!world) {
      throw new Error('World.fromRaw returned null');
    }
    return world;
  } finally {
    raw.free();
  }
}

/**
 * Restores a Rapier world from a `CheckpointRecord`, verifies handle preservation
 * and `IntegrationParameters` preservation, and safely rebinds all body/collider/joint
 * wrappers in the new world.
 */
export function restoreCheckpoint(
  rapier: RapierModule,
  checkpoint: CheckpointRecord,
  options: RestoreCheckpointOptions = {},
): CheckpointRestoreResult {
  const t0 = nowMs();
  const ownedPipeline = options.serializationPipeline ? null : new rapier.SerializationPipeline();
  const pipeline = options.serializationPipeline ?? ownedPipeline!;
  let world: RAPIER.World;
  try {
    world = restoreWorldWithPipeline(rapier, pipeline, checkpoint.bytes);
  } finally {
    ownedPipeline?.free();
  }
  const restoreMs = nowMs() - t0;

  try {
  // 1. Measure IntegrationParameters preservation BEFORE any re-application
  const afterParams = readIntegrationParameters(world);
  const beforeParams = checkpoint.integrationParams;
  const paramKeys = Object.keys(beforeParams) as (keyof IntegrationParametersSnapshot)[];
  const fields = {} as Record<keyof IntegrationParametersSnapshot, IntegrationParamFieldDiff>;
  const reappliedFields: (keyof IntegrationParametersSnapshot)[] = [];
  let allParamsPreserved = true;

  for (const key of paramKeys) {
    const before = beforeParams[key];
    const after = afterParams[key];
    const preserved = Object.is(before, after) || (before === after);
    fields[key] = { before, after, preserved };
    if (!preserved) {
      allParamsPreserved = false;
    }
  }

  const shouldReapply = options.reapplyIntegrationParamsIfNeeded ?? true;
  if (!allParamsPreserved && shouldReapply) {
    const patch: Partial<Record<keyof IntegrationParametersSnapshot, number>> = {};
    for (const key of paramKeys) {
      if (!fields[key].preserved && key !== 'contact_erp') {
        patch[key] = beforeParams[key];
        reappliedFields.push(key);
      }
    }
    applyIntegrationParameters(world, patch);
  }

  // 2. Verify all raw world handle sets match pre-snapshot handles
  const restoredHandles = collectAllWorldHandles(world);
  const sameArray = (a: readonly number[], b: readonly number[]): boolean =>
    a.length === b.length && a.every((v, idx) => v === b[idx]);

  const allWorldHandlesExactMatch =
    sameArray(checkpoint.worldBodyHandles, restoredHandles.bodies) &&
    sameArray(checkpoint.worldColliderHandles, restoredHandles.colliders) &&
    sameArray(checkpoint.worldJointHandles, restoredHandles.joints);

  // 3. Rebind every tracked body, collider, and joint safely
  const bodiesById = new Map<string, RAPIER.RigidBody>();
  const collidersById = new Map<string, RAPIER.Collider>();
  const jointsById = new Map<string, RAPIER.ImpulseJoint>();
  const colliderHandleToId = new Map<number, string>();

  const mismatchedBodyIds: string[] = [];
  const mismatchedColliderIds: string[] = [];
  const mismatchedJointIds: string[] = [];

  const reboundBodies: TrackedEntityHandle[] = [];
  const reboundColliders: TrackedEntityHandle[] = [];
  const reboundJoints: TrackedJointHandle[] = [];

  // Build fallback index maps in case Rapier ever reassigned handles
  const restoredBodyList: RAPIER.RigidBody[] = [];
  world.forEachRigidBody((b) => restoredBodyList.push(b));
  const restoredColliderList: RAPIER.Collider[] = [];
  world.forEachCollider((c) => restoredColliderList.push(c));
  const restoredJointList: RAPIER.ImpulseJoint[] = [];
  world.impulseJoints.forEach((j) => restoredJointList.push(j));

  for (let i = 0; i < checkpoint.registry.bodies.length; i++) {
    const entry = checkpoint.registry.bodies[i]!;
    const direct = world.getRigidBody(entry.handle);
    if (direct && direct.handle === entry.handle) {
      bodiesById.set(entry.id, direct);
      reboundBodies.push({ id: entry.id, handle: direct.handle });
    } else {
      mismatchedBodyIds.push(entry.id);
      const fallback = restoredBodyList[i];
      if (!fallback) {
        throw new Error(`Failed to rebind rigid body '${entry.id}' (old handle ${entry.handle})`);
      }
      bodiesById.set(entry.id, fallback);
      reboundBodies.push({ id: entry.id, handle: fallback.handle });
    }
  }

  for (let i = 0; i < checkpoint.registry.colliders.length; i++) {
    const entry = checkpoint.registry.colliders[i]!;
    const direct = world.getCollider(entry.handle);
    if (direct && direct.handle === entry.handle) {
      collidersById.set(entry.id, direct);
      colliderHandleToId.set(direct.handle, entry.id);
      reboundColliders.push({ id: entry.id, handle: direct.handle });
    } else {
      mismatchedColliderIds.push(entry.id);
      const fallback = restoredColliderList[i];
      if (!fallback) {
        throw new Error(`Failed to rebind collider '${entry.id}' (old handle ${entry.handle})`);
      }
      collidersById.set(entry.id, fallback);
      colliderHandleToId.set(fallback.handle, entry.id);
      reboundColliders.push({ id: entry.id, handle: fallback.handle });
    }
  }

  for (let i = 0; i < checkpoint.registry.joints.length; i++) {
    const entry = checkpoint.registry.joints[i]!;
    const direct = world.getImpulseJoint(entry.handle);
    if (direct && direct.handle === entry.handle) {
      jointsById.set(entry.id, direct);
      reboundJoints.push({ ...entry, handle: direct.handle });
    } else {
      mismatchedJointIds.push(entry.id);
      const fallback = restoredJointList[i];
      if (!fallback) {
        throw new Error(`Failed to rebind impulse joint '${entry.id}' (old handle ${entry.handle})`);
      }
      jointsById.set(entry.id, fallback);
      reboundJoints.push({ ...entry, handle: fallback.handle });
    }
  }

  return {
    world,
    restoreMs,
    handles: {
      bodiesPreserved: mismatchedBodyIds.length === 0,
      collidersPreserved: mismatchedColliderIds.length === 0,
      jointsPreserved: mismatchedJointIds.length === 0,
      allWorldHandlesExactMatch,
      totalBodies: checkpoint.registry.bodies.length,
      totalColliders: checkpoint.registry.colliders.length,
      totalJoints: checkpoint.registry.joints.length,
      mismatchedBodyIds,
      mismatchedColliderIds,
      mismatchedJointIds,
    },
    integrationParams: {
      allPreserved: allParamsPreserved,
      fields,
      reappliedFields,
    },
    reboundRegistry: {
      bodies: reboundBodies,
      colliders: reboundColliders,
      joints: reboundJoints,
    },
    bodiesById,
    collidersById,
    jointsById,
    colliderHandleToId,
  };
  } catch (err) {
    world.free();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Rapier Extraction Helpers for StateDigest
// ---------------------------------------------------------------------------

function rotateVecByQuat(v: Vec3Tuple, q: QuaternionTuple): Vec3Tuple {
  const [vx, vy, vz] = v;
  const [qx, qy, qz, qw] = q;
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  // v' = v + qw * t + cross(q.xyz, t)
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function quatConj(q: QuaternionTuple): QuaternionTuple {
  return [-q[0], -q[1], -q[2], q[3]];
}

const TWO_PI = 2 * Math.PI;
const WRAPPED_ANGLE_PI_EPSILON = 1e-12;
/**
 * Spec 6.2.4 unwrap alias-risk boundary: |deltaTheta| >= 0.9 * pi (or |omega_rel| * dt >= 0.9 * pi).
 */
export const UNWRAP_ALIAS_THRESHOLD_RAD = 0.9 * Math.PI;

/**
 * Normalizes a finite revolute angle (rad) into the half-open interval [-pi, pi).
 * Maps +pi (within 1e-12 rad) to -pi so exact 180-degree poses yield -Math.PI
 * identically across both RapierPhysicsAdapter and determinism-harness (R1-05).
 */
export function normalizeWrappedAngleRad(angle: number, label = 'angle'): number {
  const finite = normalizeFiniteF64(angle, label);
  let wrapped = (finite + Math.PI) % TWO_PI;
  if (wrapped < 0) {
    wrapped += TWO_PI;
  }
  wrapped -= Math.PI;
  if (Math.abs(wrapped - Math.PI) <= WRAPPED_ANGLE_PI_EPSILON || wrapped < -Math.PI) {
    wrapped = -Math.PI;
  }
  return normalizeFiniteF64(wrapped, label);
}

/**
 * Updates cumulative unwrapped revolute joint angles (rad) from wrapped angles in [-pi, pi).
 * Accumulates the shortest signed delta across ±pi crossings so continuous rotations
 * beyond [-pi, pi) are preserved in Tag 2 `unwrappedAngle` (PR #8 #4).
 */
export function updateUnwrappedRevoluteAngles(
  prevUnwrapped: ReadonlyMap<string, number>,
  wrappedAngles: ReadonlyMap<string, number>,
): Map<string, number> {
  const next = new Map<string, number>(prevUnwrapped);
  for (const [jointId, rawWrapped] of wrappedAngles.entries()) {
    const currWrapped = normalizeWrappedAngleRad(rawWrapped, `joint(${jointId}).wrappedAngle`);
    const prevTotal = prevUnwrapped.get(jointId);
    if (prevTotal === undefined) {
      next.set(jointId, currWrapped);
    } else {
      const prevWrapped = normalizeWrappedAngleRad(prevTotal, `joint(${jointId}).prevUnwrapped`);
      const delta = normalizeWrappedAngleRad(
        currWrapped - prevWrapped,
        `joint(${jointId}).unwrappedDelta`,
      );
      next.set(jointId, normalizeFiniteF64(prevTotal + delta, `joint(${jointId}).unwrappedAngle`));
    }
  }
  return next;
}

export interface UnwrappedAngleEntry {
  readonly unwrappedAngle: number;
  readonly lastWrappedAngle: number;
  readonly aliasRisk: boolean;
  readonly maxObservedAbsDelta: number;
}

export interface UnwrappedAngleTrackerSnapshot {
  readonly entries: readonly (readonly [string, UnwrappedAngleEntry])[];
}

function computeRevoluteWrappedAndVel(
  bodyA: RAPIER.RigidBody,
  bodyB: RAPIER.RigidBody,
  j: TrackedJointHandle,
): { wrappedAngle: number; relAngVel: number } {
  const rA = bodyA.rotation();
  const rB = bodyB.rotation();
  const qA: QuaternionTuple = [rA.x, rA.y, rA.z, rA.w];
  const qB: QuaternionTuple = [rB.x, rB.y, rB.z, rB.w];
  const axisWorld = rotateVecByQuat(j.axisLocalA, qA);

  const qRelCurr = quatMul(quatConj(qA), qB);
  const qBind = j.initialRelativeQuat
    ? quatMul(qRelCurr, quatConj(j.initialRelativeQuat))
    : qRelCurr;
  // Canonicalize sign using full Spec 9.1 first-nonzero-component (w, x, y, z) rule
  // so exact 180-degree poses (w === 0) map q and -q identically without +pi/-pi flip
  const qSigned = canonicalizeQuaternionSign(qBind);
  const proj =
    qSigned[0] * j.axisLocalA[0] +
    qSigned[1] * j.axisLocalA[1] +
    qSigned[2] * j.axisLocalA[2];
  const wrappedAngle = normalizeWrappedAngleRad(
    2 * Math.atan2(proj, qSigned[3]),
    `joint(${j.id}).angle`,
  );
  const avA = bodyA.angvel();
  const avB = bodyB.angvel();
  const relAngVel = normalizeFiniteF64(
    (avB.x - avA.x) * axisWorld[0] +
      (avB.y - avA.y) * axisWorld[1] +
      (avB.z - avA.z) * axisWorld[2],
    `joint(${j.id}).relAngVel`,
  );
  return { wrappedAngle, relAngVel };
}

/**
 * Extracts wrapped revolute angles in [-pi, pi) for all revolute joints in `registry`.
 */
export function extractRapierRevoluteWrappedAngles(
  world: RAPIER.World,
  registry: HandleRegistry,
): Map<string, number> {
  const bodyHandleById = new Map<string, number>();
  for (const b of registry.bodies) {
    bodyHandleById.set(b.id, b.handle);
  }
  const out = new Map<string, number>();
  for (const j of registry.joints) {
    if (j.kind !== 'revolute') continue;
    const handleA = bodyHandleById.get(j.bodyAId);
    const handleB = bodyHandleById.get(j.bodyBId);
    if (handleA === undefined || handleB === undefined) {
      throw new Error(`Joint '${j.id}' references unknown body ('${j.bodyAId}' or '${j.bodyBId}')`);
    }
    const bodyA = world.getRigidBody(handleA);
    const bodyB = world.getRigidBody(handleB);
    if (!bodyA || !bodyB) {
      throw new Error(`Joint '${j.id}' bodies missing in world`);
    }
    out.set(j.id, computeRevoluteWrappedAndVel(bodyA, bodyB, j).wrappedAngle);
  }
  return out;
}

/**
 * Stateful cumulative unwrapped angle tracker for revolute joints (PR #8 U02/U04/U09).
 *
 * - Initialize at t=0 via `UnwrappedAngleTracker.fromWorld(world, registry)` or `initJoint(...)`.
 * - Update on every internal substep via `updateFromWorld(world, registry, substepDtSec)` or `update(...)`.
 * - Clone via `clone()` for rejected-trial rollback.
 * - Serialize/restore atomically with checkpoints via `snapshot()` / `restore()` / `fromSnapshot()`.
 */
export class UnwrappedAngleTracker {
  private entries = new Map<string, UnwrappedAngleEntry>();

  constructor(initial?: UnwrappedAngleTrackerSnapshot | ReadonlyMap<string, number>) {
    if (initial !== undefined) {
      if (initial instanceof Map || typeof (initial as ReadonlyMap<string, number>).entries === 'function') {
        for (const [jointId, angle] of (initial as ReadonlyMap<string, number>).entries()) {
          const finiteAngle = normalizeFiniteF64(angle, `joint(${jointId}).unwrappedAngle`);
          this.entries.set(jointId, {
            unwrappedAngle: finiteAngle,
            lastWrappedAngle: normalizeWrappedAngleRad(finiteAngle, `joint(${jointId}).lastWrappedAngle`),
            aliasRisk: false,
            maxObservedAbsDelta: 0,
          });
        }
      } else {
        this.restore(initial as UnwrappedAngleTrackerSnapshot);
      }
    }
  }

  static fromWorld(world: RAPIER.World, registry: HandleRegistry): UnwrappedAngleTracker {
    return new UnwrappedAngleTracker().initFromWorld(world, registry);
  }

  static fromSnapshot(snapshot: UnwrappedAngleTrackerSnapshot): UnwrappedAngleTracker {
    const tracker = new UnwrappedAngleTracker();
    tracker.restore(snapshot);
    return tracker;
  }

  initJoint(jointId: string, initialWrappedAngle: number): this {
    const wrapped = normalizeWrappedAngleRad(initialWrappedAngle, `joint(${jointId}).initialWrappedAngle`);
    this.entries.set(jointId, {
      unwrappedAngle: wrapped,
      lastWrappedAngle: wrapped,
      aliasRisk: false,
      maxObservedAbsDelta: 0,
    });
    return this;
  }

  initFromWorld(world: RAPIER.World, registry: HandleRegistry): this {
    const wrappedAngles = extractRapierRevoluteWrappedAngles(world, registry);
    this.entries.clear();
    for (const [jointId, wrapped] of wrappedAngles.entries()) {
      this.initJoint(jointId, wrapped);
    }
    return this;
  }

  update(
    wrappedAngles: ReadonlyMap<string, number>,
    relAngVelByJoint?: ReadonlyMap<string, number>,
    substepDtSec?: number,
  ): void {
    if (substepDtSec !== undefined) {
      const dt = normalizeFiniteF64(substepDtSec, 'substepDtSec');
      if (dt < 0) {
        throw new RangeError(`Expected non-negative substepDtSec, got ${substepDtSec}`);
      }
    }
    for (const [jointId, rawWrapped] of wrappedAngles.entries()) {
      const currWrapped = normalizeWrappedAngleRad(rawWrapped, `joint(${jointId}).wrappedAngle`);
      const prev = this.entries.get(jointId);
      if (!prev) {
        throw new Error(
          `UnwrappedAngleTracker.update called for uninitialized revolute joint '${jointId}'. ` +
            `Initialize at t=0 via initFromWorld() or initJoint() first.`,
        );
      }
      const delta = normalizeWrappedAngleRad(
        currWrapped - prev.lastWrappedAngle,
        `joint(${jointId}).unwrappedDelta`,
      );
      const absDelta = Math.abs(delta);
      let aliasRisk = absDelta >= UNWRAP_ALIAS_THRESHOLD_RAD;
      if (!aliasRisk && relAngVelByJoint !== undefined && substepDtSec !== undefined) {
        const omega = relAngVelByJoint.get(jointId);
        if (omega !== undefined) {
          const omegaFinite = normalizeFiniteF64(omega, `joint(${jointId}).relAngVel`);
          if (Math.abs(omegaFinite * substepDtSec) >= UNWRAP_ALIAS_THRESHOLD_RAD) {
            aliasRisk = true;
          }
        }
      }
      this.entries.set(jointId, {
        unwrappedAngle: normalizeFiniteF64(
          prev.unwrappedAngle + delta,
          `joint(${jointId}).unwrappedAngle`,
        ),
        lastWrappedAngle: currWrapped,
        aliasRisk,
        maxObservedAbsDelta: Math.max(prev.maxObservedAbsDelta, absDelta),
      });
    }
  }

  updateFromWorld(world: RAPIER.World, registry: HandleRegistry, substepDtSec?: number): void {
    const bodyHandleById = new Map<string, number>();
    for (const b of registry.bodies) {
      bodyHandleById.set(b.id, b.handle);
    }
    const wrappedAngles = new Map<string, number>();
    const relAngVelByJoint = new Map<string, number>();
    for (const j of registry.joints) {
      if (j.kind !== 'revolute') continue;
      const handleA = bodyHandleById.get(j.bodyAId);
      const handleB = bodyHandleById.get(j.bodyBId);
      if (handleA === undefined || handleB === undefined) {
        throw new Error(`Joint '${j.id}' references unknown body ('${j.bodyAId}' or '${j.bodyBId}')`);
      }
      const bodyA = world.getRigidBody(handleA);
      const bodyB = world.getRigidBody(handleB);
      if (!bodyA || !bodyB) {
        throw new Error(`Joint '${j.id}' bodies missing in world`);
      }
      const { wrappedAngle, relAngVel } = computeRevoluteWrappedAndVel(bodyA, bodyB, j);
      wrappedAngles.set(j.id, wrappedAngle);
      relAngVelByJoint.set(j.id, relAngVel);
    }
    this.update(wrappedAngles, relAngVelByJoint, substepDtSec);
  }

  get(jointId: string): number | undefined {
    return this.entries.get(jointId)?.unwrappedAngle;
  }

  getEntry(jointId: string): UnwrappedAngleEntry | undefined {
    const entry = this.entries.get(jointId);
    return entry ? { ...entry } : undefined;
  }

  has(jointId: string): boolean {
    return this.entries.has(jointId);
  }

  hasAliasRisk(jointId?: string): boolean {
    if (jointId !== undefined) {
      return this.entries.get(jointId)?.aliasRisk ?? false;
    }
    for (const entry of this.entries.values()) {
      if (entry.aliasRisk) return true;
    }
    return false;
  }

  toMap(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [id, entry] of this.entries.entries()) {
      out.set(id, entry.unwrappedAngle);
    }
    return out;
  }

  clone(): UnwrappedAngleTracker {
    return UnwrappedAngleTracker.fromSnapshot(this.snapshot());
  }

  snapshot(): UnwrappedAngleTrackerSnapshot {
    const entries: [string, UnwrappedAngleEntry][] = [];
    for (const [id, entry] of this.entries.entries()) {
      entries.push([id, { ...entry }]);
    }
    return { entries };
  }

  restore(snapshot: UnwrappedAngleTrackerSnapshot): void {
    if (!snapshot || !Array.isArray(snapshot.entries)) {
      throw new Error('Invalid UnwrappedAngleTrackerSnapshot: missing entries array');
    }
    // Validate completely before mutating live state (atomic restore)
    const next = new Map<string, UnwrappedAngleEntry>();
    for (const pair of snapshot.entries) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !pair[1]) {
        throw new Error('Invalid UnwrappedAngleTrackerSnapshot entry');
      }
      const [id, raw] = pair;
      next.set(id, {
        unwrappedAngle: normalizeFiniteF64(raw.unwrappedAngle, `snapshot(${id}).unwrappedAngle`),
        lastWrappedAngle: normalizeWrappedAngleRad(
          raw.lastWrappedAngle,
          `snapshot(${id}).lastWrappedAngle`,
        ),
        aliasRisk: Boolean(raw.aliasRisk),
        maxObservedAbsDelta: normalizeFiniteF64(
          raw.maxObservedAbsDelta,
          `snapshot(${id}).maxObservedAbsDelta`,
        ),
      });
    }
    this.entries = next;
  }
}

function quatMul(a: QuaternionTuple, b: QuaternionTuple): QuaternionTuple {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/**
 * Extracts deterministic BodyDigestRecord[] in the exact order of `registry.bodies`.
 */
export function extractRapierBodiesState(
  world: RAPIER.World,
  registry: HandleRegistry,
): BodyDigestRecord[] {
  const out: BodyDigestRecord[] = [];
  for (const entry of registry.bodies) {
    const body = world.getRigidBody(entry.handle);
    if (!body) {
      throw new Error(`Missing rigid body '${entry.id}' (handle ${entry.handle})`);
    }
    const t = body.translation();
    const r = body.rotation();
    const lv = body.linvel();
    const av = body.angvel();
    out.push({
      position: [t.x, t.y, t.z],
      rotation: [r.x, r.y, r.z, r.w],
      linvel: [lv.x, lv.y, lv.z],
      angvel: [av.x, av.y, av.z],
      isSleeping: body.isSleeping(),
    });
  }
  return out;
}

/**
 * Extracts deterministic JointDigestRecord[] in the exact order of `registry.joints`.
 */
export function extractRapierJointsState(
  world: RAPIER.World,
  registry: HandleRegistry,
  unwrappedAngles?: ReadonlyMap<string, number> | UnwrappedAngleTracker,
): JointDigestRecord[] {
  const bodyHandleById = new Map<string, number>();
  for (const b of registry.bodies) {
    bodyHandleById.set(b.id, b.handle);
  }

  const out: JointDigestRecord[] = [];
  for (const j of registry.joints) {
    const handleA = bodyHandleById.get(j.bodyAId);
    const handleB = bodyHandleById.get(j.bodyBId);
    if (handleA === undefined || handleB === undefined) {
      throw new Error(`Joint '${j.id}' references unknown body ('${j.bodyAId}' or '${j.bodyBId}')`);
    }
    const bodyA = world.getRigidBody(handleA);
    const bodyB = world.getRigidBody(handleB);
    if (!bodyA || !bodyB) {
      throw new Error(`Joint '${j.id}' bodies missing in world`);
    }

    const rA = bodyA.rotation();
    const rB = bodyB.rotation();
    const qA: QuaternionTuple = [rA.x, rA.y, rA.z, rA.w];
    const qB: QuaternionTuple = [rB.x, rB.y, rB.z, rB.w];
    const axisWorld = rotateVecByQuat(j.axisLocalA, qA);

    if (j.kind === 'revolute') {
      const { wrappedAngle: angle, relAngVel } = computeRevoluteWrappedAndVel(bodyA, bodyB, j);
      const rawUnwrapped =
        unwrappedAngles instanceof UnwrappedAngleTracker
          ? unwrappedAngles.get(j.id)
          : unwrappedAngles?.get(j.id);
      if (rawUnwrapped === undefined) {
        throw new Error(
          `Missing cumulative unwrapped angle for revolute joint '${j.id}'. ` +
            `Pass an initialized UnwrappedAngleTracker (updated every substep) or explicit unwrappedAngles map to extractRapierJointsState().`,
        );
      }
      const unwrappedAngle = normalizeFiniteF64(rawUnwrapped, `joint(${j.id}).unwrappedAngle`);
      out.push({
        positionOrAngle: angle,
        velocity: relAngVel,
        unwrappedAngle,
      });
    } else if (j.kind === 'prismatic') {
      const pA = bodyA.translation();
      const pB = bodyB.translation();
      const rA = rotateVecByQuat(j.anchorLocalA ?? [0, 0, 0], qA);
      const rB = rotateVecByQuat(j.anchorLocalB ?? [0, 0, 0], qB);
      const wAx = pA.x + rA[0];
      const wAy = pA.y + rA[1];
      const wAz = pA.z + rA[2];
      const wBx = pB.x + rB[0];
      const wBy = pB.y + rB[1];
      const wBz = pB.z + rB[2];
      const disp = normalizeFiniteF64(
        (wBx - wAx) * axisWorld[0] +
          (wBy - wAy) * axisWorld[1] +
          (wBz - wAz) * axisWorld[2],
        `joint(${j.id}).disp`,
      );
      // Anchor linear velocity: v_anchor = linvel + angvel x (worldAnchor - worldCom) (PR #8 #5)
      const comA = bodyA.worldCom();
      const comB = bodyB.worldCom();
      const leverAx = wAx - comA.x;
      const leverAy = wAy - comA.y;
      const leverAz = wAz - comA.z;
      const leverBx = wBx - comB.x;
      const leverBy = wBy - comB.y;
      const leverBz = wBz - comB.z;
      const lvA = bodyA.linvel();
      const lvB = bodyB.linvel();
      const avA = bodyA.angvel();
      const avB = bodyB.angvel();
      const vAx = lvA.x + (avA.y * leverAz - avA.z * leverAy);
      const vAy = lvA.y + (avA.z * leverAx - avA.x * leverAz);
      const vAz = lvA.z + (avA.x * leverAy - avA.y * leverAx);
      const vBx = lvB.x + (avB.y * leverBz - avB.z * leverBy);
      const vBy = lvB.y + (avB.z * leverBx - avB.x * leverBz);
      const vBz = lvB.z + (avB.x * leverBy - avB.y * leverBx);
      const relLinVel = normalizeFiniteF64(
        (vBx - vAx) * axisWorld[0] +
          (vBy - vAy) * axisWorld[1] +
          (vBz - vAz) * axisWorld[2],
        `joint(${j.id}).relLinVel`,
      );
      out.push({
        positionOrAngle: disp,
        velocity: relLinVel,
        unwrappedAngle: 0,
      });
    } else {
      out.push({
        positionOrAngle: 0,
        velocity: 0,
        unwrappedAngle: 0,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Canonical EventQueue Draining for Bit-Exact Verification
// ---------------------------------------------------------------------------

export interface CanonicalCollisionEvent {
  readonly colliderA: string;
  readonly colliderB: string;
  readonly started: boolean;
}

export interface CanonicalContactForceEvent {
  readonly colliderA: string;
  readonly colliderB: string;
  readonly fx: number;
  readonly fy: number;
  readonly fz: number;
  readonly magnitude: number;
}

export interface DrainedEventQueueSnapshot {
  readonly collisionEvents: readonly CanonicalCollisionEvent[];
  readonly contactForceEvents: readonly CanonicalContactForceEvent[];
  readonly digestHex: string;
}

/**
 * Drains a Rapier `EventQueue`, maps collider handles to stable IDs,
 * sorts deterministically, and computes a SHA-256 digest of all events.
 */
export function drainEventQueueCanonical(
  eventQueue: RAPIER.EventQueue,
  colliderHandleToId: ReadonlyMap<number, string>,
): DrainedEventQueueSnapshot {
  const collisionEvents: CanonicalCollisionEvent[] = [];
  const contactForceEvents: CanonicalContactForceEvent[] = [];

  eventQueue.drainCollisionEvents((h1, h2, started) => {
    const id1 = colliderHandleToId.get(h1) ?? `#${h1}`;
    const id2 = colliderHandleToId.get(h2) ?? `#${h2}`;
    const [colliderA, colliderB] = id1 <= id2 ? [id1, id2] : [id2, id1];
    collisionEvents.push({ colliderA, colliderB, started });
  });

  eventQueue.drainContactForceEvents((ev) => {
    const h1 = ev.collider1();
    const h2 = ev.collider2();
    const id1 = colliderHandleToId.get(h1) ?? `#${h1}`;
    const id2 = colliderHandleToId.get(h2) ?? `#${h2}`;
    const [colliderA, colliderB] = id1 <= id2 ? [id1, id2] : [id2, id1];
    const f = ev.totalForce();
    const mag = ev.totalForceMagnitude();
    contactForceEvents.push({
      colliderA,
      colliderB,
      fx: normalizeFiniteF64(f.x, 'contactForce.x'),
      fy: normalizeFiniteF64(f.y, 'contactForce.y'),
      fz: normalizeFiniteF64(f.z, 'contactForce.z'),
      magnitude: normalizeFiniteF64(mag, 'contactForce.magnitude'),
    });
  });

  collisionEvents.sort((a, b) => {
    if (a.colliderA !== b.colliderA) return a.colliderA < b.colliderA ? -1 : 1;
    if (a.colliderB !== b.colliderB) return a.colliderB < b.colliderB ? -1 : 1;
    return Number(a.started) - Number(b.started);
  });

  contactForceEvents.sort((a, b) => {
    if (a.colliderA !== b.colliderA) return a.colliderA < b.colliderA ? -1 : 1;
    if (a.colliderB !== b.colliderB) return a.colliderB < b.colliderB ? -1 : 1;
    if (a.magnitude !== b.magnitude) return a.magnitude - b.magnitude;
    if (a.fx !== b.fx) return a.fx - b.fx;
    if (a.fy !== b.fy) return a.fy - b.fy;
    return a.fz - b.fz;
  });

  const w = new BinaryStateWriter(256);
  w.writeU32LE(collisionEvents.length);
  for (const e of collisionEvents) {
    w.writeUtf8String(e.colliderA);
    w.writeUtf8String(e.colliderB);
    w.writeBool(e.started);
  }
  w.writeU32LE(contactForceEvents.length);
  for (const e of contactForceEvents) {
    w.writeUtf8String(e.colliderA);
    w.writeUtf8String(e.colliderB);
    w.writeF64LE(e.fx);
    w.writeF64LE(e.fy);
    w.writeF64LE(e.fz);
    w.writeF64LE(e.magnitude);
  }

  return {
    collisionEvents,
    contactForceEvents,
    digestHex: sha256Hex(w.toUint8Array()),
  };
}

/**
 * Compares two Uint8Arrays for exact byte-for-byte equality.
 * Returns -1 if equal, or the first differing byte index.
 */
export function findFirstByteDiff(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < minLen; i++) {
    if (a[i] !== b[i]) return i;
  }
  return a.byteLength === b.byteLength ? -1 : minLen;
}
