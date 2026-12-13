/**
 * Replay v2 binary recorder, deterministic chunk codec, strict CF10 verifier,
 * and lazy single-chunk decoder for FORGE ARENA.
 *
 * Binary layout (all integers little-endian):
 * - Header Prefix (20 bytes):
 *     [0..11]  magic: 'FORGE-RPL2\0\0' (12 bytes)
 *     [12..15] version: u32 (2)
 *     [16..19] headerJsonLen: u32
 * - Header JSON (headerJsonLen bytes):
 *     UTF-8 RFC 8785 canonical JSON (ReplayHeaderMetadata)
 * - Chunks (0..N concatenated):
 *     Each chunk's raw payload:
 *       [u32 snapshotCount][u32 reservedZero = 0] (8 bytes)
 *       for each snapshot (stride = align8(4 + bodyCount * 28) + continuousJointCount * 8, always 0 mod 8):
 *         [u32 tick]
 *         [f32[bodyCount * 7]]
 *         [zero-pad to 8-byte boundary of (tick + poses) unit]
 *         [f64[continuousJointCount]] (every snapshot starts at exact 0 mod 8 byte offset)
 *     Stored either raw (REPLAY_CODEC_RAW = 0) or compressed (REPLAY_CODEC_RLE = 1).
 * - Seek Table (4 + chunkCount * 28 bytes):
 *     [u32 chunkCount]
 *     for each chunk (28 bytes):
 *       [u32 startTick, u32 endTick, u32 byteOffset, u32 storedLength,
 *        u32 rawLength, u32 crc32, u32 codecId]
 * - Footer (16 bytes):
 *     [u32 seekTableOffset]
 *     [u32 seekTableByteLength]
 *     [u32 footerCrc32] (CRC32 over seekTable bytes + footer[0..7])
 *     [u32 magicTail]   (0x324C5052 = 'RPL2' LE)
 */

import { sha256Hex } from '@forge-arena/math';
import { parseBoundedJson, serializeJcs } from '@forge-arena/protocol';
import { crc32 } from './crc32';
import {
  REPLAY_CODEC_RAW,
  REPLAY_CODEC_RLE,
  REPLAY_MAX_BODY_COUNT,
  REPLAY_MAX_BYTES,
  REPLAY_MAX_JOINT_COUNT,
  REPLAY_MAX_RAW_CHUNK_BYTES,
  REPLAY_MAX_SNAPSHOTS_PER_CHUNK,
  REPLAY_V2_CHUNK_RAW_HEADER_BYTES,
  REPLAY_V2_FOOTER_BYTES,
  REPLAY_V2_FOOTER_MAGIC,
  REPLAY_V2_HEADER_PREFIX_BYTES,
  REPLAY_V2_MAGIC_BYTES,
  REPLAY_V2_SEEK_ENTRY_BYTES,
  REPLAY_V2_VERSION,
  type ParsedReplayIndex,
  type ReplayBodyMapEntry,
  type ReplayBodyPartRef,
  type ReplayCodecId,
  type ReplayDiagnosticEvent,
  type ReplayEncodeResult,
  type ReplayHeaderMetadata,
  type ReplayJointKind,
  type ReplayJointMapEntry,
  type ReplayRecorderHeaderInput,
  type ReplaySeekEntry,
  type ReplaySnapshotFrame,
  type ReplayValidationError,
  type ReplayValidationErrorCode,
  type ReplayValidationResult,
} from './types';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/** Spec 8.1 limit: <= 48 dynamic rigid bodies per machine. */
export const MAX_BODY_COUNT = REPLAY_MAX_BODY_COUNT;
/** Spec 8.1 limit: <= 47 movable joints per machine. */
export const MAX_JOINT_COUNT = REPLAY_MAX_JOINT_COUNT;
/** Strict per-chunk uncompressed byte cap (1 MiB) to prevent RLE decompression bombs. */
export const MAX_RAW_CHUNK_BYTES = REPLAY_MAX_RAW_CHUNK_BYTES;

/**
 * Round `n` up to the next multiple of 8 (`Math.ceil(n / 8) * 8`).
 */
export function align8(n: number): number {
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`align8 requires a non-negative integer, got ${String(n)}`);
  }
  return Math.ceil(n / 8) * 8;
}

/**
 * Byte length (stride) of one Replay v2 snapshot record:
 * `align8(4 + bodyCount * 28) + continuousJointCount * 8`.
 * Always `0 mod 8` so every snapshot's `float64` continuous hinge angle array
 * starts at an exact 8-byte aligned offset.
 */
export function computeSnapshotByteLength(
  bodyCount: number,
  continuousJointCount: number,
): number {
  if (!Number.isInteger(bodyCount) || bodyCount < 0) {
    throw new RangeError(`Invalid bodyCount: ${String(bodyCount)}`);
  }
  if (!Number.isInteger(continuousJointCount) || continuousJointCount < 0) {
    throw new RangeError(`Invalid continuousJointCount: ${String(continuousJointCount)}`);
  }
  return align8(4 + bodyCount * 28) + continuousJointCount * 8;
}

/**
 * Deterministic PackBits-style byte RLE encoder.
 * Control byte `c`:
 * - `0..127`: literal run of `c + 1` bytes (1..128)
 * - `128..255`: repeat run of `(c - 128) + 3` copies (3..130) of next 1 byte
 */
export function compressRle(raw: Uint8Array): Uint8Array {
  const n = raw.length;
  if (n === 0) {
    return new Uint8Array(0);
  }
  // Worst-case expansion is ~1.008x; allocate conservative upper bound.
  const out = new Uint8Array(n + Math.ceil(n / 128) + 2);
  let inPos = 0;
  let outPos = 0;

  while (inPos < n) {
    // Count identical bytes starting at inPos (max 130).
    let runLen = 1;
    const first = raw[inPos]!;
    while (inPos + runLen < n && runLen < 130 && raw[inPos + runLen] === first) {
      runLen++;
    }

    if (runLen >= 3) {
      out[outPos++] = 128 + (runLen - 3);
      out[outPos++] = first;
      inPos += runLen;
      continue;
    }

    // Literal run: accumulate until a repeat run of >= 3 starts or length reaches 128.
    const litStart = inPos;
    let litLen = 0;
    while (inPos < n && litLen < 128) {
      if (
        inPos + 2 < n &&
        raw[inPos] === raw[inPos + 1] &&
        raw[inPos] === raw[inPos + 2]
      ) {
        break;
      }
      inPos++;
      litLen++;
    }

    out[outPos++] = litLen - 1;
    out.set(raw.subarray(litStart, litStart + litLen), outPos);
    outPos += litLen;
  }

  return out.subarray(0, outPos).slice();
}

/**
 * Strict deterministic RLE decoder with exact expected raw length verification
 * and hard `MAX_RAW_CHUNK_BYTES` (1 MiB) decompression-bomb cap.
 * Returns `null` on any malformed stream, size-limit violation, overrun, underflow, or trailing bytes.
 */
export function decompressRle(
  stored: Uint8Array,
  expectedRawLength: number,
  maxRawLength: number = MAX_RAW_CHUNK_BYTES,
): Uint8Array | null {
  if (
    !Number.isInteger(expectedRawLength) ||
    expectedRawLength < 0 ||
    !Number.isInteger(maxRawLength) ||
    maxRawLength < 0
  ) {
    return null;
  }
  const effectiveMax = Math.min(maxRawLength, MAX_RAW_CHUNK_BYTES);
  if (expectedRawLength > effectiveMax) {
    return null;
  }
  const out = new Uint8Array(expectedRawLength);
  let inPos = 0;
  let outPos = 0;
  const inLen = stored.length;

  while (inPos < inLen) {
    const ctrl = stored[inPos++]!;
    if (ctrl <= 127) {
      const litLen = ctrl + 1;
      if (inPos + litLen > inLen || outPos + litLen > expectedRawLength) {
        return null;
      }
      out.set(stored.subarray(inPos, inPos + litLen), outPos);
      inPos += litLen;
      outPos += litLen;
    } else {
      const runLen = ctrl - 128 + 3;
      if (inPos >= inLen || outPos + runLen > expectedRawLength) {
        return null;
      }
      const val = stored[inPos++]!;
      out.fill(val, outPos, outPos + runLen);
      outPos += runLen;
    }
  }

  if (outPos !== expectedRawLength) {
    return null;
  }
  return out;
}

function encodeRawChunkPayload(
  snapshots: readonly ReplaySnapshotFrame[],
  bodyCount: number,
  continuousJointCount: number,
): Uint8Array {
  const poseBlockUnalignedBytes = 4 + bodyCount * 28;
  const poseBlockBytes = align8(poseBlockUnalignedBytes);
  const padBytes = poseBlockBytes - poseBlockUnalignedBytes;
  const stride = poseBlockBytes + continuousJointCount * 8;
  const totalRawBytes = REPLAY_V2_CHUNK_RAW_HEADER_BYTES + snapshots.length * stride;

  const raw = new Uint8Array(totalRawBytes);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  view.setUint32(0, snapshots.length, true);
  view.setUint32(4, 0, true); // reservedZero = 0 (8-byte aligned chunk header)

  let offset = REPLAY_V2_CHUNK_RAW_HEADER_BYTES;
  for (let s = 0; s < snapshots.length; s++) {
    const snap = snapshots[s]!;
    view.setUint32(offset, snap.tick >>> 0, true);
    offset += 4;

    const poses = snap.posesF32;
    for (let i = 0; i < poses.length; i++) {
      view.setFloat32(offset, poses[i]!, true);
      offset += 4;
    }

    // Explicit zero-pad of (u32 tick + body poses) unit to 8-byte boundary.
    for (let p = 0; p < padBytes; p++) {
      raw[offset++] = 0;
    }

    const angles = snap.continuousAnglesF64;
    for (let j = 0; j < angles.length; j++) {
      view.setFloat64(offset, angles[j]!, true);
      offset += 8;
    }
  }

  return raw;
}

interface EncodedChunk {
  readonly startTick: number;
  readonly endTick: number;
  readonly snapshotCount: number;
  readonly rawLength: number;
  readonly storedBytes: Uint8Array;
  readonly crc32: number;
  readonly codecId: ReplayCodecId;
  readonly snapshots: readonly ReplaySnapshotFrame[];
}

function buildEncodedChunk(
  snapshots: readonly ReplaySnapshotFrame[],
  bodyCount: number,
  continuousJointCount: number,
  enableCompression: boolean,
): EncodedChunk {
  const raw = encodeRawChunkPayload(snapshots, bodyCount, continuousJointCount);
  let storedBytes = raw;
  let codecId: ReplayCodecId = REPLAY_CODEC_RAW;

  if (enableCompression) {
    const compressed = compressRle(raw);
    if (compressed.length < raw.length) {
      storedBytes = compressed;
      codecId = REPLAY_CODEC_RLE;
    }
  }

  return {
    startTick: snapshots[0]!.tick,
    endTick: snapshots[snapshots.length - 1]!.tick,
    snapshotCount: snapshots.length,
    rawLength: raw.length,
    storedBytes,
    crc32: crc32(storedBytes),
    codecId,
    snapshots,
  };
}

export interface ReplayRecorderOptions {
  readonly maxBytes?: number;
  readonly maxSnapshotsPerChunk?: number;
  readonly enableCompression?: boolean;
}

/**
 * Stateful 30Hz Replay v2 recorder with independent 60-snapshot chunking
 * and strict 32 MiB total file budget enforcement (CF10).
 */
export class ReplayRecorder {
  private readonly baseHeader: ReplayRecorderHeaderInput;
  private readonly maxBytes: number;
  private readonly maxSnapshotsPerChunk: number;
  private readonly enableCompression: boolean;

  private readonly chunks: EncodedChunk[] = [];
  private pendingSnapshots: ReplaySnapshotFrame[] = [];
  private diagnostics: ReplayDiagnosticEvent[] = [];

  private committedChunkBytes = 0;
  private totalSnapshots = 0;
  private lastTick: number | null = null;
  private truncated = false;
  private droppedDiagnostics = false;
  private finalized = false;

  constructor(header: ReplayRecorderHeaderInput, options?: ReplayRecorderOptions) {
    if (!Number.isInteger(header.bodyCount) || header.bodyCount < 0 || header.bodyCount > MAX_BODY_COUNT) {
      throw new RangeError(`Invalid bodyCount: ${String(header.bodyCount)}`);
    }
    if (
      !Number.isInteger(header.continuousJointCount) ||
      header.continuousJointCount < 0 ||
      header.continuousJointCount > MAX_JOINT_COUNT
    ) {
      throw new RangeError(`Invalid continuousJointCount: ${String(header.continuousJointCount)}`);
    }
    const maxBytes = options?.maxBytes ?? REPLAY_MAX_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < REPLAY_V2_HEADER_PREFIX_BYTES + REPLAY_V2_FOOTER_BYTES + 4) {
      throw new RangeError(`Invalid maxBytes: ${String(maxBytes)}`);
    }
    const maxPerChunk = options?.maxSnapshotsPerChunk ?? REPLAY_MAX_SNAPSHOTS_PER_CHUNK;
    if (!Number.isInteger(maxPerChunk) || maxPerChunk < 1 || maxPerChunk > REPLAY_MAX_SNAPSHOTS_PER_CHUNK) {
      throw new RangeError(`Invalid maxSnapshotsPerChunk: ${String(maxPerChunk)}`);
    }

    this.baseHeader = header;
    this.maxBytes = maxBytes;
    this.maxSnapshotsPerChunk = maxPerChunk;
    this.enableCompression = options?.enableCompression ?? true;
  }

  /**
   * Record an optional diagnostic event. Dropped first if the replay approaches the 32 MiB cap.
   */
  recordDiagnostic(event: ReplayDiagnosticEvent): boolean {
    if (this.finalized) {
      throw new Error('ReplayRecorder already finalized');
    }
    if (this.truncated || this.droppedDiagnostics) {
      this.droppedDiagnostics = true;
      return false;
    }
    if (!Number.isInteger(event.tick) || event.tick < 0 || event.tick > 0xffffffff) {
      throw new RangeError(`Invalid diagnostic tick: ${String(event.tick)}`);
    }
    this.diagnostics.push(event);
    return true;
  }

  /**
   * Record one 30Hz physics snapshot frame.
   * Returns `true` if accepted, or `false` if dropped because the 32 MiB budget was reached.
   */
  recordSnapshot(frame: ReplaySnapshotFrame): boolean {
    if (this.finalized) {
      throw new Error('ReplayRecorder already finalized');
    }
    if (!Number.isInteger(frame.tick) || frame.tick < 0 || frame.tick > 0xffffffff) {
      throw new RangeError(`Invalid snapshot tick: ${String(frame.tick)}`);
    }
    if (this.lastTick !== null && frame.tick <= this.lastTick) {
      throw new RangeError(
        `Snapshot ticks must be strictly increasing: got ${frame.tick} after ${this.lastTick}`,
      );
    }
    const expectedPoseLen = this.baseHeader.bodyCount * 7;
    if (frame.posesF32.length !== expectedPoseLen) {
      throw new RangeError(
        `posesF32 length mismatch: expected ${expectedPoseLen}, got ${frame.posesF32.length}`,
      );
    }
    if (frame.continuousAnglesF64.length !== this.baseHeader.continuousJointCount) {
      throw new RangeError(
        `continuousAnglesF64 length mismatch: expected ${this.baseHeader.continuousJointCount}, got ${frame.continuousAnglesF64.length}`,
      );
    }
    for (let i = 0; i < frame.posesF32.length; i++) {
      if (!Number.isFinite(frame.posesF32[i]!)) {
        throw new RangeError(`Non-finite pose value at index ${i}`);
      }
    }
    for (let j = 0; j < frame.continuousAnglesF64.length; j++) {
      if (!Number.isFinite(frame.continuousAnglesF64[j]!)) {
        throw new RangeError(`Non-finite continuous angle at index ${j}`);
      }
    }

    if (this.truncated) {
      return false;
    }

    // Clone typed arrays so caller buffer recycling cannot mutate recorded history.
    const cloned: ReplaySnapshotFrame = {
      tick: frame.tick,
      posesF32: new Float32Array(frame.posesF32),
      continuousAnglesF64: new Float64Array(frame.continuousAnglesF64),
    };

    this.pendingSnapshots.push(cloned);
    this.totalSnapshots++;
    this.lastTick = frame.tick;

    if (this.pendingSnapshots.length >= this.maxSnapshotsPerChunk) {
      this.flushPendingChunk();
      if (this.truncated) {
        return false;
      }
    }

    return true;
  }

  private flushPendingChunk(): void {
    if (this.pendingSnapshots.length === 0) {
      return;
    }
    const snaps = this.pendingSnapshots;
    this.pendingSnapshots = [];

    const chunk = buildEncodedChunk(
      snaps,
      this.baseHeader.bodyCount,
      this.baseHeader.continuousJointCount,
      this.enableCompression,
    );

    // Check if adding this chunk (even without diagnostics) would blow past maxBytes.
    const baseHeaderBytes = this.serializeHeaderBytes(
      false,
      chunk.endTick,
      this.droppedDiagnostics,
      false,
    ).length;
    const nextChunkCount = this.chunks.length + 1;
    const overhead =
      REPLAY_V2_HEADER_PREFIX_BYTES +
      baseHeaderBytes +
      4 +
      nextChunkCount * REPLAY_V2_SEEK_ENTRY_BYTES +
      REPLAY_V2_FOOTER_BYTES;

    if (overhead + this.committedChunkBytes + chunk.storedBytes.length > this.maxBytes) {
      // Drop diagnostics first if any were present.
      if (this.diagnostics.length > 0) {
        this.diagnostics = [];
        this.droppedDiagnostics = true;
      }
      // Try fitting a prefix of `snaps` inside the remaining budget.
      const fitted = this.fitChunkPrefix(snaps);
      if (fitted !== null) {
        this.chunks.push(fitted);
        this.committedChunkBytes += fitted.storedBytes.length;
        this.totalSnapshots = this.countCommittedSnapshots();
        this.lastTick = fitted.endTick;
      } else {
        this.totalSnapshots = this.countCommittedSnapshots();
        this.lastTick =
          this.chunks.length > 0 ? this.chunks[this.chunks.length - 1]!.endTick : null;
      }
      this.truncated = true;
      return;
    }

    this.chunks.push(chunk);
    this.committedChunkBytes += chunk.storedBytes.length;
  }

  private countCommittedSnapshots(): number {
    let total = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      total += this.chunks[i]!.snapshotCount;
    }
    return total;
  }

  private fitChunkPrefix(snaps: readonly ReplaySnapshotFrame[]): EncodedChunk | null {
    // Binary search for the largest non-empty prefix [0 .. mid) that fits with truncated=true.
    let lo = 1;
    let hi = snaps.length;
    let best: EncodedChunk | null = null;
    const nextChunkCount = this.chunks.length + 1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = buildEncodedChunk(
        snaps.slice(0, mid),
        this.baseHeader.bodyCount,
        this.baseHeader.continuousJointCount,
        this.enableCompression,
      );
      const headerBytes = this.serializeHeaderBytes(
        true,
        candidate.endTick,
        this.droppedDiagnostics,
        false,
      ).length;
      const totalSize =
        REPLAY_V2_HEADER_PREFIX_BYTES +
        headerBytes +
        this.committedChunkBytes +
        candidate.storedBytes.length +
        4 +
        nextChunkCount * REPLAY_V2_SEEK_ENTRY_BYTES +
        REPLAY_V2_FOOTER_BYTES;

      if (totalSize <= this.maxBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    return best;
  }

  private buildHeaderMetadata(
    truncated: boolean,
    lastRecordedTick: number | null,
    droppedDiagnostics: boolean,
    includeDiagnostics: boolean,
  ): ReplayHeaderMetadata {
    const base: ReplayHeaderMetadata = {
      ...(this.baseHeader.rawMachineHash !== undefined ? { rawMachineHash: this.baseHeader.rawMachineHash } : {}),
      ...(this.baseHeader.machineHash !== undefined ? { machineHash: this.baseHeader.machineHash } : {}),
      physicsHash: this.baseHeader.physicsHash,
      rulesetHash: this.baseHeader.rulesetHash,
      catalogHash: this.baseHeader.catalogHash,
      engineHash: this.baseHeader.engineHash,
      courseHash: this.baseHeader.courseHash,
      simCoreHash: this.baseHeader.simCoreHash,
      bodyCount: this.baseHeader.bodyCount,
      continuousJointCount: this.baseHeader.continuousJointCount,
      bodyMap: this.baseHeader.bodyMap,
      jointMap: this.baseHeader.jointMap,
      truncated,
      lastRecordedTick,
      droppedDiagnostics,
      ...(this.baseHeader.runId !== undefined ? { runId: this.baseHeader.runId } : {}),
      ...(this.baseHeader.snapshotRateHz !== undefined
        ? { snapshotRateHz: this.baseHeader.snapshotRateHz }
        : {}),
      ...(this.baseHeader.simTickRateHz !== undefined
        ? { simTickRateHz: this.baseHeader.simTickRateHz }
        : {}),
      ...(includeDiagnostics && this.diagnostics.length > 0
        ? { diagnostics: this.diagnostics }
        : {}),
    };
    return base;
  }

  private serializeHeaderBytes(
    truncated: boolean,
    lastRecordedTick: number | null,
    droppedDiagnostics: boolean,
    includeDiagnostics: boolean,
  ): Uint8Array {
    const meta = this.buildHeaderMetadata(
      truncated,
      lastRecordedTick,
      droppedDiagnostics,
      includeDiagnostics,
    );
    return UTF8_ENCODER.encode(serializeJcs(meta));
  }

  private computeTotalFileSize(headerBytesLen: number): number {
    const seekTableLen = 4 + this.chunks.length * REPLAY_V2_SEEK_ENTRY_BYTES;
    return (
      REPLAY_V2_HEADER_PREFIX_BYTES +
      headerBytesLen +
      this.committedChunkBytes +
      seekTableLen +
      REPLAY_V2_FOOTER_BYTES
    );
  }

  getSnapshotCount(): number {
    return this.totalSnapshots;
  }

  getChunkCount(): number {
    return this.chunks.length + (this.pendingSnapshots.length > 0 ? 1 : 0);
  }

  isTruncated(): boolean {
    return this.truncated;
  }

  hasDroppedDiagnostics(): boolean {
    return this.droppedDiagnostics;
  }

  getLastRecordedTick(): number | null {
    return this.lastTick;
  }

  /**
   * Finalize the recording into a verified Replay v2 binary buffer and compute its SHA-256 hash.
   */
  finalize(): ReplayEncodeResult {
    if (this.finalized) {
      throw new Error('ReplayRecorder already finalized');
    }
    this.finalized = true;

    if (this.pendingSnapshots.length > 0) {
      this.flushPendingChunk();
    }

    // Ensure snapshot count & lastRecordedTick strictly reflect committed chunks only.
    this.totalSnapshots = this.countCommittedSnapshots();
    this.lastTick =
      this.chunks.length > 0 ? this.chunks[this.chunks.length - 1]!.endTick : null;

    let includeDiagnostics = !this.droppedDiagnostics && this.diagnostics.length > 0;
    let headerBytes = this.serializeHeaderBytes(
      this.truncated,
      this.lastTick,
      this.droppedDiagnostics,
      includeDiagnostics,
    );

    // Step 1: If over budget, drop optional diagnostics first while preserving all 30Hz snapshots.
    if (this.computeTotalFileSize(headerBytes.length) > this.maxBytes && includeDiagnostics) {
      includeDiagnostics = false;
      this.diagnostics = [];
      this.droppedDiagnostics = true;
      headerBytes = this.serializeHeaderBytes(
        this.truncated,
        this.lastTick,
        this.droppedDiagnostics,
        false,
      );
    }

    // Step 2: If still over budget, trim trailing chunks/snapshots cleanly and mark truncated=true.
    if (this.computeTotalFileSize(headerBytes.length) > this.maxBytes) {
      this.truncated = true;
      while (this.chunks.length > 0) {
        const popped = this.chunks.pop()!;
        this.committedChunkBytes -= popped.storedBytes.length;

        // Check if a prefix of the popped chunk fits within the remaining budget.
        const fitted = this.fitChunkPrefix(popped.snapshots);
        if (fitted !== null) {
          this.chunks.push(fitted);
          this.committedChunkBytes += fitted.storedBytes.length;
          break;
        }

        const curLastTick =
          this.chunks.length > 0 ? this.chunks[this.chunks.length - 1]!.endTick : null;
        headerBytes = this.serializeHeaderBytes(
          true,
          curLastTick,
          this.droppedDiagnostics,
          false,
        );
        if (this.computeTotalFileSize(headerBytes.length) <= this.maxBytes) {
          break;
        }
      }

      this.totalSnapshots = this.countCommittedSnapshots();
      this.lastTick =
        this.chunks.length > 0 ? this.chunks[this.chunks.length - 1]!.endTick : null;
      headerBytes = this.serializeHeaderBytes(
        true,
        this.lastTick,
        this.droppedDiagnostics,
        false,
      );
    }

    const totalSize = this.computeTotalFileSize(headerBytes.length);
    if (totalSize > this.maxBytes) {
      throw new RangeError(
        `Replay header alone (${totalSize} bytes) exceeds maxBytes (${this.maxBytes})`,
      );
    }

    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

    // 1. Header Prefix (20 bytes)
    for (let i = 0; i < REPLAY_V2_MAGIC_BYTES.length; i++) {
      out[i] = REPLAY_V2_MAGIC_BYTES[i]!;
    }
    view.setUint32(12, REPLAY_V2_VERSION, true);
    view.setUint32(16, headerBytes.length, true);

    // 2. Canonical Header JSON
    let offset = REPLAY_V2_HEADER_PREFIX_BYTES;
    out.set(headerBytes, offset);
    offset += headerBytes.length;

    // 3. Chunks
    const chunkOffsets: number[] = new Array(this.chunks.length);
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      chunkOffsets[i] = offset;
      out.set(chunk.storedBytes, offset);
      offset += chunk.storedBytes.length;
    }

    // 4. Seek Table
    const seekTableOffset = offset;
    const seekTableByteLength = 4 + this.chunks.length * REPLAY_V2_SEEK_ENTRY_BYTES;
    view.setUint32(offset, this.chunks.length, true);
    offset += 4;

    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      view.setUint32(offset, chunk.startTick >>> 0, true);
      view.setUint32(offset + 4, chunk.endTick >>> 0, true);
      view.setUint32(offset + 8, chunkOffsets[i]! >>> 0, true);
      view.setUint32(offset + 12, chunk.storedBytes.length >>> 0, true);
      view.setUint32(offset + 16, chunk.rawLength >>> 0, true);
      view.setUint32(offset + 20, chunk.crc32 >>> 0, true);
      view.setUint32(offset + 24, chunk.codecId >>> 0, true);
      offset += REPLAY_V2_SEEK_ENTRY_BYTES;
    }

    // 5. Footer (16 bytes)
    view.setUint32(offset, seekTableOffset >>> 0, true);
    view.setUint32(offset + 4, seekTableByteLength >>> 0, true);
    const footerCrc = crc32(out, seekTableOffset, seekTableByteLength + 8);
    view.setUint32(offset + 8, footerCrc >>> 0, true);
    view.setUint32(offset + 12, REPLAY_V2_FOOTER_MAGIC >>> 0, true);

    const replayHash = sha256Hex(out);

    return {
      bytes: out,
      replayHash,
      truncated: this.truncated,
      lastRecordedTick: this.lastTick,
      chunkCount: this.chunks.length,
      snapshotCount: this.totalSnapshots,
      droppedDiagnostics: this.droppedDiagnostics,
    };
  }
}

function fail(
  code: ReplayValidationErrorCode,
  message: string,
  extra?: { chunkIndex?: number; byteOffset?: number },
): ReplayValidationResult {
  const error: ReplayValidationError = {
    code,
    message,
    ...(extra?.chunkIndex !== undefined ? { chunkIndex: extra.chunkIndex } : {}),
    ...(extra?.byteOffset !== undefined ? { byteOffset: extra.byteOffset } : {}),
  };
  return { ok: false, error };
}

function isFiniteTuple(value: unknown, length: number): value is readonly number[] {
  if (!Array.isArray(value) || value.length !== length) {
    return false;
  }
  for (let i = 0; i < length; i++) {
    if (typeof value[i] !== 'number' || !Number.isFinite(value[i])) {
      return false;
    }
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateHeaderSchema(raw: unknown): ReplayHeaderMetadata | null {
  if (!isPlainRecord(raw)) {
    return null;
  }

  const requiredStrings = [
    'physicsHash',
    'rulesetHash',
    'catalogHash',
    'engineHash',
    'courseHash',
    'simCoreHash',
  ] as const;

  for (const key of requiredStrings) {
    if (typeof raw[key] !== 'string' || raw[key].length === 0) {
      return null;
    }
  }

  for (const key of ['rawMachineHash', 'machineHash'] as const) {
    const value = raw[key];
    if (value !== undefined && (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))) return null;
  }
  const bodyCount = raw['bodyCount'];
  const continuousJointCount = raw['continuousJointCount'];
  if (
    typeof bodyCount !== 'number' ||
    !Number.isInteger(bodyCount) ||
    bodyCount < 0 ||
    bodyCount > MAX_BODY_COUNT
  ) {
    return null;
  }
  if (
    typeof continuousJointCount !== 'number' ||
    !Number.isInteger(continuousJointCount) ||
    continuousJointCount < 0 ||
    continuousJointCount > MAX_JOINT_COUNT
  ) {
    return null;
  }

  if (typeof raw['truncated'] !== 'boolean') {
    return null;
  }
  if (typeof raw['droppedDiagnostics'] !== 'boolean') {
    return null;
  }
  const lastRecordedTick = raw['lastRecordedTick'];
  if (
    lastRecordedTick !== null &&
    (typeof lastRecordedTick !== 'number' ||
      !Number.isInteger(lastRecordedTick) ||
      lastRecordedTick < 0 ||
      lastRecordedTick > 0xffffffff)
  ) {
    return null;
  }

  if (
    !Array.isArray(raw['bodyMap']) ||
    !Array.isArray(raw['jointMap']) ||
    raw['bodyMap'].length > MAX_BODY_COUNT ||
    raw['jointMap'].length > MAX_JOINT_COUNT
  ) {
    return null;
  }

  const bodyMap: ReplayBodyMapEntry[] = [];
  for (let i = 0; i < raw['bodyMap'].length; i++) {
    const entry = raw['bodyMap'][i];
    if (!isPlainRecord(entry)) {
      return null;
    }
    const bodyIndex = entry['bodyIndex'];
    const rootPartId = entry['rootPartId'];
    const partsRaw = entry['parts'];
    if (
      typeof bodyIndex !== 'number' ||
      !Number.isInteger(bodyIndex) ||
      bodyIndex < 0 ||
      bodyIndex >= bodyCount ||
      typeof rootPartId !== 'string' ||
      !Array.isArray(partsRaw)
    ) {
      return null;
    }
    const parts: ReplayBodyPartRef[] = [];
    for (let p = 0; p < partsRaw.length; p++) {
      const part = partsRaw[p];
      if (!isPlainRecord(part)) {
        return null;
      }
      if (
        typeof part['partId'] !== 'string' ||
        !isFiniteTuple(part['localPos'], 3) ||
        !isFiniteTuple(part['localQuat'], 4)
      ) {
        return null;
      }
      if (part['auxiliaryShape'] !== undefined && typeof part['auxiliaryShape'] !== 'boolean') {
        return null;
      }
      parts.push({
        partId: part['partId'],
        localPos: [part['localPos'][0]!, part['localPos'][1]!, part['localPos'][2]!],
        localQuat: [
          part['localQuat'][0]!,
          part['localQuat'][1]!,
          part['localQuat'][2]!,
          part['localQuat'][3]!,
        ],
        ...(part['auxiliaryShape'] !== undefined ? { auxiliaryShape: part['auxiliaryShape'] } : {}),
      });
    }
    if (entry['bodyId'] !== undefined && typeof entry['bodyId'] !== 'string') return null;
    if (entry['isRoot'] !== undefined && typeof entry['isRoot'] !== 'boolean') return null;
    bodyMap.push({ bodyIndex, rootPartId, parts,
      ...(entry['bodyId'] !== undefined ? { bodyId: entry['bodyId'] } : {}),
      ...(entry['isRoot'] !== undefined ? { isRoot: entry['isRoot'] } : {}),
    });
  }

  const jointMap: ReplayJointMapEntry[] = [];
  for (let i = 0; i < raw['jointMap'].length; i++) {
    const entry = raw['jointMap'][i];
    if (!isPlainRecord(entry)) {
      return null;
    }
    const jointIndex = entry['jointIndex'];
    const jointId = entry['jointId'];
    const parentBodyIndex = entry['parentBodyIndex'];
    const childBodyIndex = entry['childBodyIndex'];
    const treeOrder = entry['treeOrder'];
    const angleSign = entry['angleSign'];
    const jointKindRaw = entry['jointKind'];

    if (
      jointKindRaw !== undefined &&
      jointKindRaw !== 'continuous' &&
      jointKindRaw !== 'limitedHinge' &&
      jointKindRaw !== 'slider'
    ) {
      return null;
    }
    const jointKind: ReplayJointKind | undefined = jointKindRaw;
    const isContinuous = jointKind === undefined || jointKind === 'continuous';

    if (
      typeof jointIndex !== 'number' ||
      !Number.isInteger(jointIndex) ||
      (isContinuous
        ? jointIndex < 0 || jointIndex >= continuousJointCount
        : jointIndex < -1 || jointIndex >= MAX_JOINT_COUNT) ||
      typeof jointId !== 'string' ||
      typeof parentBodyIndex !== 'number' ||
      !Number.isInteger(parentBodyIndex) ||
      parentBodyIndex < 0 ||
      parentBodyIndex >= bodyCount ||
      typeof childBodyIndex !== 'number' ||
      !Number.isInteger(childBodyIndex) ||
      childBodyIndex < 0 ||
      childBodyIndex >= bodyCount ||
      typeof treeOrder !== 'number' ||
      !Number.isInteger(treeOrder) ||
      treeOrder < 0 ||
      !isFiniteTuple(entry['anchorA'], 3) ||
      !isFiniteTuple(entry['anchorB'], 3) ||
      !isFiniteTuple(entry['axisA'], 3) ||
      !isFiniteTuple(entry['axisB'], 3) ||
      !isFiniteTuple(entry['bindFrameA'], 4) ||
      !isFiniteTuple(entry['bindFrameB'], 4)
    ) {
      return null;
    }
    if (angleSign !== undefined && angleSign !== 1 && angleSign !== -1) {
      return null;
    }

    jointMap.push({
      jointIndex,
      jointId,
      parentBodyIndex,
      childBodyIndex,
      anchorA: [entry['anchorA'][0]!, entry['anchorA'][1]!, entry['anchorA'][2]!],
      anchorB: [entry['anchorB'][0]!, entry['anchorB'][1]!, entry['anchorB'][2]!],
      axisA: [entry['axisA'][0]!, entry['axisA'][1]!, entry['axisA'][2]!],
      axisB: [entry['axisB'][0]!, entry['axisB'][1]!, entry['axisB'][2]!],
      bindFrameA: [
        entry['bindFrameA'][0]!,
        entry['bindFrameA'][1]!,
        entry['bindFrameA'][2]!,
        entry['bindFrameA'][3]!,
      ],
      bindFrameB: [
        entry['bindFrameB'][0]!,
        entry['bindFrameB'][1]!,
        entry['bindFrameB'][2]!,
        entry['bindFrameB'][3]!,
      ],
      treeOrder,
      ...(angleSign !== undefined ? { angleSign } : {}),
      ...(jointKind !== undefined ? { jointKind } : {}),
    });
  }

  if (raw['runId'] !== undefined && typeof raw['runId'] !== 'string') {
    return null;
  }
  if (
    raw['snapshotRateHz'] !== undefined &&
    (typeof raw['snapshotRateHz'] !== 'number' || !Number.isFinite(raw['snapshotRateHz']))
  ) {
    return null;
  }
  if (
    raw['simTickRateHz'] !== undefined &&
    (typeof raw['simTickRateHz'] !== 'number' || !Number.isFinite(raw['simTickRateHz']))
  ) {
    return null;
  }

  let diagnostics: ReplayDiagnosticEvent[] | undefined;
  if (raw['diagnostics'] !== undefined) {
    if (!Array.isArray(raw['diagnostics'])) {
      return null;
    }
    diagnostics = [];
    for (let i = 0; i < raw['diagnostics'].length; i++) {
      const ev = raw['diagnostics'][i];
      if (!isPlainRecord(ev)) {
        return null;
      }
      if (
        typeof ev['tick'] !== 'number' ||
        !Number.isInteger(ev['tick']) ||
        ev['tick'] < 0 ||
        typeof ev['kind'] !== 'string'
      ) {
        return null;
      }
      if (ev['message'] !== undefined && typeof ev['message'] !== 'string') {
        return null;
      }
      diagnostics.push({
        tick: ev['tick'],
        kind: ev['kind'],
        ...(ev['message'] !== undefined ? { message: ev['message'] } : {}),
        ...(isPlainRecord(ev['data'])
          ? { data: ev['data'] as Record<string, number | string | boolean | null> }
          : {}),
      });
    }
  }

  return {
    ...(typeof raw['rawMachineHash'] === 'string' ? { rawMachineHash: raw['rawMachineHash'] } : {}),
    ...(typeof raw['machineHash'] === 'string' ? { machineHash: raw['machineHash'] } : {}),
    physicsHash: raw['physicsHash'] as string,
    rulesetHash: raw['rulesetHash'] as string,
    catalogHash: raw['catalogHash'] as string,
    engineHash: raw['engineHash'] as string,
    courseHash: raw['courseHash'] as string,
    simCoreHash: raw['simCoreHash'] as string,
    bodyCount,
    continuousJointCount,
    bodyMap,
    jointMap,
    truncated: raw['truncated'],
    lastRecordedTick,
    droppedDiagnostics: raw['droppedDiagnostics'],
    ...(raw['runId'] !== undefined ? { runId: raw['runId'] } : {}),
    ...(raw['snapshotRateHz'] !== undefined ? { snapshotRateHz: raw['snapshotRateHz'] } : {}),
    ...(raw['simTickRateHz'] !== undefined ? { simTickRateHz: raw['simTickRateHz'] } : {}),
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  };
}

export interface ParseAndVerifyReplayOptions {
  readonly maxRawChunkBytes?: number;
}

/**
 * Strictly parse and verify a Replay v2 binary buffer (CF10).
 * Validates magic, version, 32 MiB cap, footer magic & CRC, header bounds & JSON schema,
 * seek table bounds, non-overlapping chunk offsets, monotonic ticks, per-chunk CRC32,
 * and decompressed chunk size limits without eagerly decompressing all chunks.
 */
export function parseAndVerifyReplay(
  bytes: Uint8Array,
  options?: ParseAndVerifyReplayOptions,
): ReplayValidationResult {
  const minBytes = REPLAY_V2_HEADER_PREFIX_BYTES + 4 + REPLAY_V2_FOOTER_BYTES;
  if (bytes.length < minBytes) {
    return fail(
      'EMPTY_OR_TOO_SHORT',
      `Replay buffer too short: ${bytes.length} bytes (minimum ${minBytes})`,
    );
  }
  if (bytes.length > REPLAY_MAX_BYTES) {
    return fail(
      'SIZE_EXCEEDS_MAX',
      `Replay size ${bytes.length} exceeds maximum ${REPLAY_MAX_BYTES} bytes`,
    );
  }

  // 1. Magic check
  for (let i = 0; i < REPLAY_V2_MAGIC_BYTES.length; i++) {
    if (bytes[i] !== REPLAY_V2_MAGIC_BYTES[i]) {
      return fail('INVALID_MAGIC', 'Replay v2 magic bytes do not match', { byteOffset: i });
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 2. Version check
  const version = view.getUint32(12, true);
  if (version !== REPLAY_V2_VERSION) {
    return fail('UNSUPPORTED_VERSION', `Unsupported replay version: ${version}`, {
      byteOffset: 12,
    });
  }

  // 3. Footer check
  const footerOffset = bytes.length - REPLAY_V2_FOOTER_BYTES;
  const seekTableOffset = view.getUint32(footerOffset, true);
  const seekTableByteLength = view.getUint32(footerOffset + 4, true);
  const expectedFooterCrc = view.getUint32(footerOffset + 8, true);
  const footerMagic = view.getUint32(footerOffset + 12, true);

  if (footerMagic !== REPLAY_V2_FOOTER_MAGIC) {
    return fail(
      'INVALID_FOOTER_MAGIC',
      `Invalid footer magic: 0x${footerMagic.toString(16)}`,
      { byteOffset: footerOffset + 12 },
    );
  }

  if (
    seekTableOffset < REPLAY_V2_HEADER_PREFIX_BYTES ||
    seekTableByteLength < 4 ||
    seekTableOffset + seekTableByteLength !== footerOffset
  ) {
    return fail(
      'SEEK_TABLE_OUT_OF_BOUNDS',
      `Seek table range [${seekTableOffset}, ${seekTableOffset + seekTableByteLength}) does not align with footer at ${footerOffset}`,
      { byteOffset: footerOffset },
    );
  }

  const actualFooterCrc = crc32(bytes, seekTableOffset, seekTableByteLength + 8);
  if (actualFooterCrc !== expectedFooterCrc) {
    return fail(
      'FOOTER_CRC_MISMATCH',
      `Footer/seek table CRC32 mismatch: expected 0x${expectedFooterCrc.toString(16)}, got 0x${actualFooterCrc.toString(16)}`,
      { byteOffset: footerOffset + 8 },
    );
  }

  // 4. Header JSON bounds & parsing
  const headerJsonLen = view.getUint32(16, true);
  const headerStart = REPLAY_V2_HEADER_PREFIX_BYTES;
  const headerEnd = headerStart + headerJsonLen;
  if (headerJsonLen === 0 || headerEnd > seekTableOffset) {
    return fail(
      'HEADER_OUT_OF_BOUNDS',
      `Header JSON length ${headerJsonLen} exceeds available space before seek table at ${seekTableOffset}`,
      { byteOffset: 16 },
    );
  }

  let headerText: string;
  try {
    headerText = UTF8_DECODER.decode(bytes.subarray(headerStart, headerEnd));
  } catch {
    return fail('HEADER_JSON_INVALID', 'Header JSON is not valid UTF-8', {
      byteOffset: headerStart,
    });
  }

  const parsedJson = parseBoundedJson(headerText);
  if (!parsedJson.ok) {
    return fail(
      'HEADER_JSON_INVALID',
      `Header JSON parse error: ${parsedJson.diagnostics[0]?.message ?? 'invalid JSON'}`,
      { byteOffset: headerStart },
    );
  }

  const header = validateHeaderSchema(parsedJson.value);
  if (header === null) {
    return fail('HEADER_SCHEMA_INVALID', 'Header metadata failed Replay v2 schema validation', {
      byteOffset: headerStart,
    });
  }

  // 5. Seek table parsing & chunk verification
  const chunkCount = view.getUint32(seekTableOffset, true);
  const expectedSeekTableLen = 4 + chunkCount * REPLAY_V2_SEEK_ENTRY_BYTES;
  if (seekTableByteLength !== expectedSeekTableLen) {
    return fail(
      'SEEK_TABLE_SIZE_MISMATCH',
      `Seek table byte length ${seekTableByteLength} does not match chunkCount ${chunkCount} (expected ${expectedSeekTableLen})`,
      { byteOffset: seekTableOffset },
    );
  }

  const stride = computeSnapshotByteLength(header.bodyCount, header.continuousJointCount);
  const requestedMaxRaw = options?.maxRawChunkBytes ?? MAX_RAW_CHUNK_BYTES;
  const maxAllowedRawChunkBytes = Math.min(
    Number.isFinite(requestedMaxRaw) ? Math.max(0, Math.floor(requestedMaxRaw)) : MAX_RAW_CHUNK_BYTES,
    MAX_RAW_CHUNK_BYTES,
  );
  const maxStructuralRawChunkBytes =
    REPLAY_V2_CHUNK_RAW_HEADER_BYTES + REPLAY_MAX_SNAPSHOTS_PER_CHUNK * stride;

  const seekTable: ReplaySeekEntry[] = [];
  const intervals: Array<{ start: number; end: number; chunkIndex: number }> = [];
  let totalSnapshotCount = 0;
  let prevEndTick: number | null = null;

  for (let i = 0; i < chunkCount; i++) {
    const entryOff = seekTableOffset + 4 + i * REPLAY_V2_SEEK_ENTRY_BYTES;
    const startTick = view.getUint32(entryOff, true);
    const endTick = view.getUint32(entryOff + 4, true);
    const byteOffset = view.getUint32(entryOff + 8, true);
    const storedLength = view.getUint32(entryOff + 12, true);
    const rawLength = view.getUint32(entryOff + 16, true);
    const expectedCrc = view.getUint32(entryOff + 20, true);
    const codecIdRaw = view.getUint32(entryOff + 24, true);

    if (codecIdRaw !== REPLAY_CODEC_RAW && codecIdRaw !== REPLAY_CODEC_RLE) {
      return fail(
        'CHUNK_UNSUPPORTED_CODEC',
        `Chunk ${i} uses unsupported codecId ${codecIdRaw}`,
        { chunkIndex: i, byteOffset: entryOff + 24 },
      );
    }
    const codecId: ReplayCodecId = codecIdRaw;

    if (
      byteOffset < headerEnd ||
      storedLength === 0 ||
      byteOffset + storedLength > seekTableOffset
    ) {
      return fail(
        'CHUNK_OUT_OF_BOUNDS',
        `Chunk ${i} byte range [${byteOffset}, ${byteOffset + storedLength}) is outside [${headerEnd}, ${seekTableOffset})`,
        { chunkIndex: i, byteOffset },
      );
    }

    if (startTick > endTick || (prevEndTick !== null && startTick <= prevEndTick)) {
      return fail(
        'CHUNK_TICKS_NOT_MONOTONIC',
        `Chunk ${i} ticks [${startTick}, ${endTick}] are not strictly monotonic after ${String(prevEndTick)}`,
        { chunkIndex: i, byteOffset: entryOff },
      );
    }
    prevEndTick = endTick;

    if (rawLength > maxAllowedRawChunkBytes) {
      return fail(
        'CHUNK_RAW_SIZE_EXCEEDS_LIMIT',
        `Chunk ${i} rawLength ${rawLength} exceeds limit ${maxAllowedRawChunkBytes}`,
        { chunkIndex: i, byteOffset: entryOff + 16 },
      );
    }

    if (
      rawLength < REPLAY_V2_CHUNK_RAW_HEADER_BYTES + stride ||
      rawLength > maxStructuralRawChunkBytes ||
      (rawLength - REPLAY_V2_CHUNK_RAW_HEADER_BYTES) % stride !== 0
    ) {
      return fail(
        'CHUNK_RAW_SIZE_INVALID',
        `Chunk ${i} rawLength ${rawLength} is not a valid multiple of snapshot stride ${stride}`,
        { chunkIndex: i, byteOffset: entryOff + 16 },
      );
    }

    if (codecId === REPLAY_CODEC_RAW && storedLength !== rawLength) {
      return fail(
        'CHUNK_RAW_SIZE_INVALID',
        `Uncompressed chunk ${i} has storedLength ${storedLength} !== rawLength ${rawLength}`,
        { chunkIndex: i, byteOffset: entryOff + 12 },
      );
    }

    const actualCrc = crc32(bytes, byteOffset, storedLength);
    if (actualCrc !== expectedCrc) {
      return fail(
        'CHUNK_CRC_MISMATCH',
        `Chunk ${i} CRC32 mismatch: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
        { chunkIndex: i, byteOffset },
      );
    }

    const chunkSnaps = (rawLength - REPLAY_V2_CHUNK_RAW_HEADER_BYTES) / stride;
    totalSnapshotCount += chunkSnaps;
    intervals.push({ start: byteOffset, end: byteOffset + storedLength, chunkIndex: i });
    seekTable.push({
      startTick,
      endTick,
      byteOffset,
      storedLength,
      rawLength,
      crc32: expectedCrc,
      codecId,
    });
  }

  // 6. Check for overlapping chunk byte ranges (independent of seek table order).
  intervals.sort((a, b) => a.start - b.start);
  for (let i = 1; i < intervals.length; i++) {
    const prev = intervals[i - 1]!;
    const curr = intervals[i]!;
    if (curr.start < prev.end) {
      return fail(
        'CHUNK_OVERLAP',
        `Chunk ${curr.chunkIndex} at ${curr.start} overlaps chunk ${prev.chunkIndex} ending at ${prev.end}`,
        { chunkIndex: curr.chunkIndex, byteOffset: curr.start },
      );
    }
  }

  // 7. Verify header.lastRecordedTick matches seek table endTick (or null when empty).
  if (seekTable.length === 0) {
    if (header.lastRecordedTick !== null) {
      return fail(
        'HEADER_SCHEMA_INVALID',
        `Header lastRecordedTick must be null when seek table is empty, got ${String(header.lastRecordedTick)}`,
        { byteOffset: headerStart },
      );
    }
  } else {
    const finalEndTick = seekTable[seekTable.length - 1]!.endTick;
    if (header.lastRecordedTick !== finalEndTick) {
      return fail(
        'HEADER_SCHEMA_INVALID',
        `Header lastRecordedTick (${String(header.lastRecordedTick)}) does not match final chunk endTick (${finalEndTick})`,
        { byteOffset: headerStart },
      );
    }
  }

  const warnings: string[] = [];
  if (header.truncated) {
    warnings.push(
      `Replay was truncated at tick ${String(header.lastRecordedTick)} due to 32 MiB limit.`,
    );
  }
  if (header.droppedDiagnostics) {
    warnings.push('Optional diagnostics were dropped to stay within the 32 MiB replay budget.');
  }

  const index: ParsedReplayIndex = {
    version,
    header,
    headerByteOffset: headerStart,
    headerByteLength: headerJsonLen,
    seekTableOffset,
    seekTableByteLength,
    seekTable,
    totalBytes: bytes.length,
    snapshotCount: totalSnapshotCount,
    replayHash: sha256Hex(bytes),
  };

  return { ok: true, index, warnings };
}

/**
 * Error thrown by `decodeReplayChunk` when a chunk fails integrity or structural checks.
 */
export class ReplayChunkDecodeError extends Error {
  readonly code: ReplayValidationErrorCode;
  readonly chunkIndex: number;

  constructor(code: ReplayValidationErrorCode, message: string, chunkIndex: number) {
    super(message);
    this.name = 'ReplayChunkDecodeError';
    this.code = code;
    this.chunkIndex = chunkIndex;
  }
}

export interface DecodeReplayChunkOptions {
  readonly maxRawChunkBytes?: number;
}

/**
 * Lazily decode and verify a single chunk from a verified Replay v2 buffer.
 * Verifies CRC32, decompression bounds, snapshot count, monotonic ticks,
 * 8-byte alignment zero-padding, and finite floating-point values.
 */
export function decodeReplayChunk(
  bytes: Uint8Array,
  parsed: ParsedReplayIndex,
  chunkIndex: number,
  options?: DecodeReplayChunkOptions,
): ReplaySnapshotFrame[] {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= parsed.seekTable.length) {
    throw new RangeError(
      `chunkIndex ${String(chunkIndex)} out of bounds [0, ${parsed.seekTable.length})`,
    );
  }

  const entry = parsed.seekTable[chunkIndex]!;
  if (entry.byteOffset + entry.storedLength > bytes.length) {
    throw new ReplayChunkDecodeError(
      'CHUNK_OUT_OF_BOUNDS',
      `Chunk ${chunkIndex} exceeds buffer length ${bytes.length}`,
      chunkIndex,
    );
  }

  const requestedMaxRaw = options?.maxRawChunkBytes ?? MAX_RAW_CHUNK_BYTES;
  const maxRaw = Math.min(
    Number.isFinite(requestedMaxRaw) ? Math.max(0, Math.floor(requestedMaxRaw)) : MAX_RAW_CHUNK_BYTES,
    MAX_RAW_CHUNK_BYTES,
  );
  if (entry.rawLength > maxRaw) {
    throw new ReplayChunkDecodeError(
      'CHUNK_RAW_SIZE_EXCEEDS_LIMIT',
      `Chunk ${chunkIndex} rawLength ${entry.rawLength} exceeds limit ${maxRaw}`,
      chunkIndex,
    );
  }

  // Re-verify stored CRC32 before decoding.
  const actualCrc = crc32(bytes, entry.byteOffset, entry.storedLength);
  if (actualCrc !== entry.crc32) {
    throw new ReplayChunkDecodeError(
      'CHUNK_CRC_MISMATCH',
      `Chunk ${chunkIndex} CRC32 mismatch`,
      chunkIndex,
    );
  }

  const stored = bytes.subarray(entry.byteOffset, entry.byteOffset + entry.storedLength);
  let raw: Uint8Array;
  if (entry.codecId === REPLAY_CODEC_RAW) {
    if (stored.length !== entry.rawLength) {
      throw new ReplayChunkDecodeError(
        'CHUNK_RAW_SIZE_INVALID',
        `Raw chunk ${chunkIndex} length mismatch`,
        chunkIndex,
      );
    }
    raw = stored;
  } else if (entry.codecId === REPLAY_CODEC_RLE) {
    const decompressed = decompressRle(stored, entry.rawLength, maxRaw);
    if (decompressed === null) {
      throw new ReplayChunkDecodeError(
        'CHUNK_DECOMPRESS_FAILED',
        `Chunk ${chunkIndex} failed RLE decompression`,
        chunkIndex,
      );
    }
    raw = decompressed;
  } else {
    throw new ReplayChunkDecodeError(
      'CHUNK_UNSUPPORTED_CODEC',
      `Chunk ${chunkIndex} has unsupported codec ${String(entry.codecId)}`,
      chunkIndex,
    );
  }

  const { bodyCount, continuousJointCount } = parsed.header;
  const poseBlockUnalignedBytes = 4 + bodyCount * 28;
  const poseBlockBytes = align8(poseBlockUnalignedBytes);
  const padBytes = poseBlockBytes - poseBlockUnalignedBytes;
  const stride = poseBlockBytes + continuousJointCount * 8;

  if (
    raw.length < REPLAY_V2_CHUNK_RAW_HEADER_BYTES + stride ||
    (raw.length - REPLAY_V2_CHUNK_RAW_HEADER_BYTES) % stride !== 0
  ) {
    throw new ReplayChunkDecodeError(
      'CHUNK_RAW_SIZE_INVALID',
      `Chunk ${chunkIndex} raw length ${raw.length} invalid for stride ${stride}`,
      chunkIndex,
    );
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const snapshotCount = view.getUint32(0, true);
  const reservedZero = view.getUint32(4, true);
  if (reservedZero !== 0) {
    throw new ReplayChunkDecodeError(
      'CHUNK_PADDING_NON_ZERO',
      `Chunk ${chunkIndex} header reservedZero field is non-zero (0x${reservedZero.toString(16)})`,
      chunkIndex,
    );
  }
  const expectedSnapshotCount = (raw.length - REPLAY_V2_CHUNK_RAW_HEADER_BYTES) / stride;
  if (
    snapshotCount !== expectedSnapshotCount ||
    snapshotCount < 1 ||
    snapshotCount > REPLAY_MAX_SNAPSHOTS_PER_CHUNK
  ) {
    throw new ReplayChunkDecodeError(
      'CHUNK_SNAPSHOT_COUNT_INVALID',
      `Chunk ${chunkIndex} header snapshotCount ${snapshotCount} !== expected ${expectedSnapshotCount}`,
      chunkIndex,
    );
  }

  const frames: ReplaySnapshotFrame[] = new Array(snapshotCount);
  let offset = REPLAY_V2_CHUNK_RAW_HEADER_BYTES;
  let prevTick = -1;

  for (let s = 0; s < snapshotCount; s++) {
    const tick = view.getUint32(offset, true);
    offset += 4;

    if (s > 0 && tick <= prevTick) {
      throw new ReplayChunkDecodeError(
        'CHUNK_TICKS_NOT_MONOTONIC',
        `Chunk ${chunkIndex} snapshot ${s} tick ${tick} is not strictly greater than ${prevTick}`,
        chunkIndex,
      );
    }
    if (s === 0 && tick !== entry.startTick) {
      throw new ReplayChunkDecodeError(
        'CHUNK_TICKS_NOT_MONOTONIC',
        `Chunk ${chunkIndex} first snapshot tick ${tick} !== seek entry startTick ${entry.startTick}`,
        chunkIndex,
      );
    }
    if (s === snapshotCount - 1 && tick !== entry.endTick) {
      throw new ReplayChunkDecodeError(
        'CHUNK_TICKS_NOT_MONOTONIC',
        `Chunk ${chunkIndex} last snapshot tick ${tick} !== seek entry endTick ${entry.endTick}`,
        chunkIndex,
      );
    }
    prevTick = tick;

    const posesF32 = new Float32Array(bodyCount * 7);
    for (let i = 0; i < posesF32.length; i++) {
      const val = view.getFloat32(offset, true);
      if (!Number.isFinite(val)) {
        throw new ReplayChunkDecodeError(
          'CHUNK_NON_FINITE_DATA',
          `Chunk ${chunkIndex} snapshot ${s} contains non-finite pose float32`,
          chunkIndex,
        );
      }
      posesF32[i] = val;
      offset += 4;
    }

    // Verify zero-padding to 8-byte boundary.
    for (let p = 0; p < padBytes; p++) {
      if (raw[offset++] !== 0) {
        throw new ReplayChunkDecodeError(
          'CHUNK_PADDING_NON_ZERO',
          `Chunk ${chunkIndex} snapshot ${s} contains non-zero alignment padding byte`,
          chunkIndex,
        );
      }
    }

    const continuousAnglesF64 = new Float64Array(continuousJointCount);
    for (let j = 0; j < continuousJointCount; j++) {
      const ang = view.getFloat64(offset, true);
      if (!Number.isFinite(ang)) {
        throw new ReplayChunkDecodeError(
          'CHUNK_NON_FINITE_DATA',
          `Chunk ${chunkIndex} snapshot ${s} contains non-finite continuous angle float64`,
          chunkIndex,
        );
      }
      continuousAnglesF64[j] = ang;
      offset += 8;
    }

    frames[s] = { tick, posesF32, continuousAnglesF64 };
  }

  return frames;
}
