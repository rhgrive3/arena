/**
 * FORGE ARENA — Replay v2 Binary Encoder & Strict Decoder (Spec v1.3 Section 9.2 & CF10)
 *
 * Binary container layout (all integers little-endian):
 * - Header Prefix (16 bytes):
 *   - Magic: 8 bytes ASCII "FRGRPL2\0"
 *   - Version: u32 = 2
 *   - HeaderLength: u32 (UTF-8 JSON metadata byte length)
 * - Header Metadata: UTF-8 JSON (`ReplayV2Metadata`)
 * - Chunks (1..60 snapshots per chunk):
 *   - Chunk Header (8 bytes): snapshotCount (u32), reserved (u32 = 0)
 *   - Snapshot Record (8 + align8(bodyCount * 28) + continuousJointCount * 8 bytes):
 *     - tick (u32), flags (u32; bit 0 = keyframe, always 1 on chunk start)
 *     - poses: float32[bodyCount * 7]
 *     - padding: zero bytes to 8-byte boundary
 *     - continuousJointAngles: float64[continuousJointCount]
 * - Trailing Seek Table (chunkCount * 28 bytes):
 *   - Per chunk: startTick, endTick, byteOffset, storedLength, rawLength, crc32, compressionId (7 x u32)
 * - Footer (16 bytes):
 *   - seekTableOffset (u32)
 *   - chunkCount (u32)
 *   - footerMagic: 8 bytes ASCII "FRGEND2\0"
 *
 * Hard 32 MiB (33,554,432 bytes) cap:
 * - If encoding exceeds 32 MiB, truncates remaining snapshots cleanly and sets
 *   `truncated: true` and `lastTick` without throwing.
 *
 * Strict CF10 Decoder Validation:
 * - Verifies magic, version, header bounds, footer magic, seek table bounds,
 *   rejects overlapping or out-of-range chunk offsets, rejects invalid raw/stored
 *   lengths, verifies per-chunk IEEE 802.3 CRC32, and computes full-file SHA-256.
 */

import { sha256Hex, type ReadonlyQuat, type ReadonlyVec3 } from '@forge-arena/math';

export const REPLAY_V2_MAGIC_BYTES = new Uint8Array([
  0x46, 0x52, 0x47, 0x52, 0x50, 0x4c, 0x32, 0x00, // "FRGRPL2\0"
]);
export const REPLAY_V2_FOOTER_MAGIC_BYTES = new Uint8Array([
  0x46, 0x52, 0x47, 0x45, 0x4e, 0x44, 0x32, 0x00, // "FRGEND2\0"
]);
export const REPLAY_V2_VERSION = 2 as const;
export const REPLAY_V2_MAX_BYTES = 33_554_432 as const; // 32 MiB
export const REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK = 60 as const;
export const REPLAY_V2_COMPRESSION_NONE = 0 as const;

export const REPLAY_V2_HEADER_PREFIX_BYTES = 16 as const;
export const REPLAY_V2_SEEK_ENTRY_BYTES = 28 as const; // 7 x u32
export const REPLAY_V2_FOOTER_BYTES = 16 as const; // seekTableOffset(u32) + chunkCount(u32) + footerMagic(8)
export const REPLAY_V2_CHUNK_HEADER_BYTES = 8 as const; // snapshotCount(u32) + reserved(u32)
export const REPLAY_V2_SNAPSHOT_HEADER_BYTES = 8 as const; // tick(u32) + flags(u32)
export const REPLAY_V2_FLAG_KEYFRAME = 1 as const;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

// ============================================================================
// Replay v2 Types
// ============================================================================

export interface ReplayV2PartAttachment {
  readonly partId: string;
  readonly localPosition: ReadonlyVec3;
  readonly localRotation: ReadonlyQuat;
  readonly isS1Attachment?: boolean;
}

export interface ReplayV2BodyMapEntry {
  readonly bodyIndex: number;
  readonly bodyId: string;
  readonly isRoot: boolean;
  readonly partIds: readonly string[];
  readonly parts: readonly ReplayV2PartAttachment[];
}

export interface ReplayV2JointMapEntry {
  readonly jointId: string;
  readonly kind: 'continuous_hinge' | 'limited_hinge' | 'slider';
  readonly parentBodyIndex: number;
  readonly childBodyIndex: number;
  readonly continuousJointIndex: number;
  readonly directionSign: 1 | -1;
  readonly anchorParent: ReadonlyVec3;
  readonly axisParent: ReadonlyVec3;
  readonly anchorChild: ReadonlyVec3;
  readonly axisChild: ReadonlyVec3;
}

export interface ReplayV2Event {
  readonly tick: number;
  readonly kind: string;
  readonly message: string;
  readonly progress?: number;
}

export interface ReplayV2Metadata {
  readonly formatVersion: 2;
  readonly runId: string;
  readonly rawMachineHash: string;
  readonly machineHash: string;
  readonly physicsHash: string;
  readonly simCoreHash: string;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly courseHash: string;
  readonly dtNumerator: number;
  readonly dtDenominator: number;
  readonly snapshotHz: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly bodyMap: readonly ReplayV2BodyMapEntry[];
  readonly jointMap: readonly ReplayV2JointMapEntry[];
  readonly events?: readonly ReplayV2Event[];
  readonly truncated: boolean;
  readonly lastTick: number;
  readonly totalSnapshots: number;
}

export interface ReplayV2SnapshotInput {
  readonly tick: number;
  /** Length must equal bodyCount * 7 (px, py, pz, qx, qy, qz, qw). */
  readonly poses: Float32Array;
  /** Length must equal continuousJointCount (cumulative radians). */
  readonly continuousJointAngles: Float64Array;
}

export interface ReplayV2EncodeInput {
  readonly metadata: Omit<ReplayV2Metadata, 'formatVersion' | 'truncated' | 'lastTick' | 'totalSnapshots'>;
  readonly snapshots: readonly ReplayV2SnapshotInput[];
  /** Override max byte cap (clamped to <= REPLAY_V2_MAX_BYTES; useful for testing). */
  readonly maxBytes?: number;
}

export interface ReplayV2SeekEntry {
  readonly startTick: number;
  readonly endTick: number;
  readonly byteOffset: number;
  readonly storedLength: number;
  readonly rawLength: number;
  readonly crc32: number;
  readonly compressionId: number;
}

export interface EncodedReplayV2 {
  readonly bytes: Uint8Array;
  readonly replayHash: string;
  readonly metadata: ReplayV2Metadata;
  readonly seekTable: readonly ReplayV2SeekEntry[];
  readonly chunkCount: number;
  readonly truncated: boolean;
  readonly lastTick: number;
}

export interface DecodedReplayV2Snapshot {
  readonly tick: number;
  readonly isKeyframe: boolean;
  readonly poses: Float32Array;
  readonly continuousJointAngles: Float64Array;
}

export interface DecodedReplayV2 {
  readonly metadata: ReplayV2Metadata;
  readonly seekTable: readonly ReplayV2SeekEntry[];
  readonly snapshots: readonly DecodedReplayV2Snapshot[];
  readonly replayHash: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly lastTick: number;
}

export type ReplayV2ErrorCode =
  | 'SIZE_EXCEEDS_LIMIT'
  | 'FILE_TOO_SHORT'
  | 'INVALID_MAGIC'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_HEADER_BOUNDS'
  | 'INVALID_HEADER_JSON'
  | 'INVALID_METADATA'
  | 'INVALID_FOOTER_MAGIC'
  | 'INVALID_SEEK_TABLE_BOUNDS'
  | 'INVALID_CHUNK_OFFSET'
  | 'OVERLAPPING_CHUNK_OFFSET'
  | 'INVALID_CHUNK_LENGTH'
  | 'UNSUPPORTED_COMPRESSION'
  | 'CRC32_MISMATCH'
  | 'INVALID_CHUNK_CONTENT'
  | 'NON_MONOTONIC_TICK'
  | 'INVALID_PADDING';

export class ReplayV2ValidationError extends Error {
  public readonly code: ReplayV2ErrorCode;

  constructor(code: ReplayV2ErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'ReplayV2ValidationError';
    this.code = code;
  }
}

// ============================================================================
// IEEE 802.3 CRC32 (Pure Deterministic Lookup Table)
// ============================================================================

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function computeCrc32(bytes: Uint8Array, offset = 0, length = bytes.length - offset): number {
  let crc = 0xffffffff;
  const end = offset + length;
  for (let i = offset; i < end; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ============================================================================
// Binary Layout Helpers
// ============================================================================

function align8(bytes: number): number {
  return Math.ceil(bytes / 8) * 8;
}

export function computeReplaySnapshotRecordBytes(
  bodyCount: number,
  continuousJointCount: number,
): number {
  return (
    REPLAY_V2_SNAPSHOT_HEADER_BYTES +
    align8(bodyCount * 28) +
    continuousJointCount * 8
  );
}

function bytesEqual(a: Uint8Array, aOffset: number, b: Uint8Array): boolean {
  if (aOffset < 0 || aOffset + b.length > a.length) return false;
  for (let i = 0; i < b.length; i += 1) {
    if (a[aOffset + i] !== b[i]) return false;
  }
  return true;
}

function encodeChunkBytes(
  chunkSnapshots: readonly ReplayV2SnapshotInput[],
  bodyCount: number,
  continuousJointCount: number,
): Uint8Array {
  const poseBytes = bodyCount * 28;
  const alignedPoseBytes = align8(poseBytes);
  const recordBytes = REPLAY_V2_SNAPSHOT_HEADER_BYTES + alignedPoseBytes + continuousJointCount * 8;
  const totalBytes = REPLAY_V2_CHUNK_HEADER_BYTES + chunkSnapshots.length * recordBytes;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Chunk header: snapshotCount (u32 LE), reserved (u32 LE = 0)
  view.setUint32(0, chunkSnapshots.length, true);
  view.setUint32(4, 0, true);

  let cursor = REPLAY_V2_CHUNK_HEADER_BYTES;
  for (let i = 0; i < chunkSnapshots.length; i += 1) {
    const snap = chunkSnapshots[i]!;
    view.setUint32(cursor, snap.tick >>> 0, true);
    view.setUint32(cursor + 4, i === 0 ? REPLAY_V2_FLAG_KEYFRAME : 0, true);

    const poseStart = cursor + REPLAY_V2_SNAPSHOT_HEADER_BYTES;
    for (let p = 0; p < bodyCount * 7; p += 1) {
      view.setFloat32(poseStart + p * 4, snap.poses[p]!, true);
    }

    // Zero padding to 8-byte boundary (out is already zero-initialized).
    const angleStart = poseStart + alignedPoseBytes;
    for (let j = 0; j < continuousJointCount; j += 1) {
      view.setFloat64(angleStart + j * 8, snap.continuousJointAngles[j]!, true);
    }

    cursor += recordBytes;
  }

  return out;
}

// ============================================================================
// Replay v2 Encoder (Section 9.2)
// ============================================================================

export function encodeReplayV2(input: ReplayV2EncodeInput): EncodedReplayV2 {
  const { bodyCount, continuousJointCount } = input.metadata;
  if (!Number.isInteger(bodyCount) || bodyCount < 0) {
    throw new RangeError(`Invalid Replay v2 bodyCount: ${bodyCount}`);
  }
  if (!Number.isInteger(continuousJointCount) || continuousJointCount < 0) {
    throw new RangeError(`Invalid Replay v2 continuousJointCount: ${continuousJointCount}`);
  }

  const hardCap =
    input.maxBytes !== undefined
      ? Math.min(REPLAY_V2_MAX_BYTES, Math.max(REPLAY_V2_HEADER_PREFIX_BYTES + REPLAY_V2_FOOTER_BYTES, Math.floor(input.maxBytes)))
      : REPLAY_V2_MAX_BYTES;

  // Validate snapshot shapes and monotonic ticks.
  for (let i = 0; i < input.snapshots.length; i += 1) {
    const snap = input.snapshots[i]!;
    if (!Number.isInteger(snap.tick) || snap.tick < 0 || snap.tick > 0xffffffff) {
      throw new RangeError(`Invalid snapshot tick at index ${i}: ${snap.tick}`);
    }
    if (i > 0 && snap.tick <= input.snapshots[i - 1]!.tick) {
      throw new RangeError(
        `Snapshots must have strictly increasing ticks (${snap.tick} <= ${input.snapshots[i - 1]!.tick})`,
      );
    }
    if (snap.poses.length !== bodyCount * 7) {
      throw new RangeError(
        `Snapshot[${i}] poses length mismatch: expected ${bodyCount * 7}, got ${snap.poses.length}`,
      );
    }
    if (snap.continuousJointAngles.length !== continuousJointCount) {
      throw new RangeError(
        `Snapshot[${i}] continuousJointAngles length mismatch: expected ${continuousJointCount}, got ${snap.continuousJointAngles.length}`,
      );
    }
    for (let p = 0; p < snap.poses.length; p += 1) {
      const value = snap.poses[p]!;
      if (!Number.isFinite(value)) {
        throw new RangeError(
          `Snapshot[${i}] contains non-finite pose value at index ${p}: ${value}`,
        );
      }
    }
    for (let j = 0; j < snap.continuousJointAngles.length; j += 1) {
      const angle = snap.continuousJointAngles[j]!;
      if (!Number.isFinite(angle)) {
        throw new RangeError(
          `Snapshot[${i}] contains non-finite continuousJointAngle at index ${j}: ${angle}`,
        );
      }
    }
  }

  const recordBytes = computeReplaySnapshotRecordBytes(bodyCount, continuousJointCount);

  // Helper to compute exact total file bytes for `count` included snapshots.
  // `eventsOverride`: undefined = keep original events, null = omit events, array = truncated events.
  const buildMetadataBytes = (
    includedCount: number,
    truncated: boolean,
    eventsOverride?: readonly ReplayV2Event[] | null,
  ): { metadata: ReplayV2Metadata; headerBytes: Uint8Array } => {
    const lastTick = includedCount > 0 ? input.snapshots[includedCount - 1]!.tick : -1;
    const baseMeta = { ...input.metadata };
    if (eventsOverride === null) {
      delete (baseMeta as { events?: readonly ReplayV2Event[] }).events;
    } else if (eventsOverride !== undefined) {
      (baseMeta as { events?: readonly ReplayV2Event[] }).events = eventsOverride;
    }
    const metadata: ReplayV2Metadata = {
      ...baseMeta,
      formatVersion: 2,
      truncated,
      lastTick,
      totalSnapshots: includedCount,
    };
    const headerBytes = UTF8_ENCODER.encode(JSON.stringify(metadata));
    return { metadata, headerBytes };
  };

  const computeTotalBytes = (includedCount: number, headerByteLength: number): number => {
    const chunkCount = Math.ceil(includedCount / REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK);
    const chunksBytes =
      chunkCount * REPLAY_V2_CHUNK_HEADER_BYTES + includedCount * recordBytes;
    const seekTableBytes = chunkCount * REPLAY_V2_SEEK_ENTRY_BYTES;
    return (
      REPLAY_V2_HEADER_PREFIX_BYTES +
      headerByteLength +
      chunksBytes +
      seekTableBytes +
      REPLAY_V2_FOOTER_BYTES
    );
  };

  // Determine maximum data that fits cleanly within hardCap (<= 32 MiB).
  // B-3: Strip/truncate optional metadata.events FIRST so 30Hz pose snapshots are preserved.
  let includedCount = input.snapshots.length;
  let truncated = false;
  let activeEventsOverride: readonly ReplayV2Event[] | null | undefined = undefined;
  let { metadata, headerBytes } = buildMetadataBytes(includedCount, false);

  if (computeTotalBytes(includedCount, headerBytes.byteLength) > hardCap) {
    truncated = true;
    const origEvents = input.metadata.events;

    if (origEvents && origEvents.length > 0) {
      const strippedAllSnaps = buildMetadataBytes(input.snapshots.length, true, null);
      if (computeTotalBytes(input.snapshots.length, strippedAllSnaps.headerBytes.byteLength) <= hardCap) {
        // Stripping events allows keeping ALL pose snapshots; binary search max fitting event prefix.
        let evLo = 0;
        let evHi = origEvents.length - 1;
        while (evLo < evHi) {
          const evMid = Math.ceil((evLo + evHi) / 2);
          const evSlice = origEvents.slice(0, evMid);
          const trial = buildMetadataBytes(input.snapshots.length, true, evSlice);
          if (computeTotalBytes(input.snapshots.length, trial.headerBytes.byteLength) <= hardCap) {
            evLo = evMid;
          } else {
            evHi = evMid - 1;
          }
        }
        activeEventsOverride = evLo > 0 ? origEvents.slice(0, evLo) : null;
        const resolved = buildMetadataBytes(input.snapshots.length, true, activeEventsOverride);
        metadata = resolved.metadata;
        headerBytes = resolved.headerBytes;
      } else {
        // Even with events fully stripped, snapshots still exceed hardCap -> strip events before truncating snapshots.
        activeEventsOverride = null;
        metadata = strippedAllSnaps.metadata;
        headerBytes = strippedAllSnaps.headerBytes;
      }
    }

    if (computeTotalBytes(includedCount, headerBytes.byteLength) > hardCap) {
      // Binary search for the largest includedCount that fits within hardCap.
      let lo = 0;
      let hi = input.snapshots.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const trial = buildMetadataBytes(mid, true, activeEventsOverride);
        if (computeTotalBytes(mid, trial.headerBytes.byteLength) <= hardCap) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      includedCount = lo;
      const finalMeta = buildMetadataBytes(includedCount, true, activeEventsOverride);
      metadata = finalMeta.metadata;
      headerBytes = finalMeta.headerBytes;

      // Edge case: even if truncated=true made metadata slightly longer at lo, decrement if needed.
      while (
        includedCount > 0 &&
        computeTotalBytes(includedCount, headerBytes.byteLength) > hardCap
      ) {
        includedCount -= 1;
        const adjusted = buildMetadataBytes(includedCount, true, activeEventsOverride);
        metadata = adjusted.metadata;
        headerBytes = adjusted.headerBytes;
      }
    }

    const finalSize = computeTotalBytes(includedCount, headerBytes.byteLength);
    if (finalSize > hardCap) {
      throw new RangeError(
        `Replay v2 minimal header (${finalSize} bytes) exceeds hardCap (${hardCap} bytes)`,
      );
    }
  }

  // Build chunks (<= 60 snapshots per chunk).
  const chunks: Uint8Array[] = [];
  const seekTable: ReplayV2SeekEntry[] = [];
  let currentOffset = REPLAY_V2_HEADER_PREFIX_BYTES + headerBytes.byteLength;

  for (let start = 0; start < includedCount; start += REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK) {
    const end = Math.min(includedCount, start + REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK);
    const slice = input.snapshots.slice(start, end);
    const chunkBytes = encodeChunkBytes(slice, bodyCount, continuousJointCount);
    const crc32 = computeCrc32(chunkBytes);

    seekTable.push({
      startTick: slice[0]!.tick,
      endTick: slice[slice.length - 1]!.tick,
      byteOffset: currentOffset,
      storedLength: chunkBytes.byteLength,
      rawLength: chunkBytes.byteLength,
      crc32,
      compressionId: REPLAY_V2_COMPRESSION_NONE,
    });

    chunks.push(chunkBytes);
    currentOffset += chunkBytes.byteLength;
  }

  const seekTableOffset = currentOffset;
  const seekTableBytes = seekTable.length * REPLAY_V2_SEEK_ENTRY_BYTES;
  const totalBytes = seekTableOffset + seekTableBytes + REPLAY_V2_FOOTER_BYTES;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // 1. Header prefix
  out.set(REPLAY_V2_MAGIC_BYTES, 0);
  view.setUint32(8, REPLAY_V2_VERSION, true);
  view.setUint32(12, headerBytes.byteLength, true);

  // 2. Header JSON metadata
  out.set(headerBytes, REPLAY_V2_HEADER_PREFIX_BYTES);

  // 3. Chunks
  let writePos = REPLAY_V2_HEADER_PREFIX_BYTES + headerBytes.byteLength;
  for (const chunk of chunks) {
    out.set(chunk, writePos);
    writePos += chunk.byteLength;
  }

  // 4. Seek table
  for (const entry of seekTable) {
    view.setUint32(writePos, entry.startTick >>> 0, true);
    view.setUint32(writePos + 4, entry.endTick >>> 0, true);
    view.setUint32(writePos + 8, entry.byteOffset >>> 0, true);
    view.setUint32(writePos + 12, entry.storedLength >>> 0, true);
    view.setUint32(writePos + 16, entry.rawLength >>> 0, true);
    view.setUint32(writePos + 20, entry.crc32 >>> 0, true);
    view.setUint32(writePos + 24, entry.compressionId >>> 0, true);
    writePos += REPLAY_V2_SEEK_ENTRY_BYTES;
  }

  // 5. Footer
  view.setUint32(writePos, seekTableOffset >>> 0, true);
  view.setUint32(writePos + 4, seekTable.length >>> 0, true);
  out.set(REPLAY_V2_FOOTER_MAGIC_BYTES, writePos + 8);

  const replayHash = sha256Hex(out);

  return {
    bytes: out,
    replayHash,
    metadata,
    seekTable,
    chunkCount: seekTable.length,
    truncated,
    lastTick: metadata.lastTick,
  };
}

// ============================================================================
// Strict Replay v2 Decoder (Section 9.2 & CF10)
// ============================================================================

function validateMetadataObject(raw: unknown): ReplayV2Metadata {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ReplayV2ValidationError('INVALID_METADATA', 'Replay metadata must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.formatVersion !== 2) {
    throw new ReplayV2ValidationError(
      'INVALID_METADATA',
      `Invalid metadata.formatVersion: ${String(obj.formatVersion)}`,
    );
  }
  if (typeof obj.runId !== 'string' || obj.runId.length === 0) {
    throw new ReplayV2ValidationError('INVALID_METADATA', 'Missing or invalid metadata.runId');
  }
  const intFields = [
    'dtNumerator',
    'dtDenominator',
    'bodyCount',
    'continuousJointCount',
    'totalSnapshots',
  ] as const;
  for (const field of intFields) {
    const val = obj[field];
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      throw new ReplayV2ValidationError(
        'INVALID_METADATA',
        `Invalid integer metadata.${field}: ${String(val)}`,
      );
    }
  }
  if ((obj.dtNumerator as number) <= 0 || (obj.dtDenominator as number) <= 0) {
    throw new ReplayV2ValidationError(
      'INVALID_METADATA',
      'dtNumerator and dtDenominator must be positive integers',
    );
  }
  if (
    typeof obj.snapshotHz !== 'number' ||
    !Number.isFinite(obj.snapshotHz) ||
    obj.snapshotHz <= 0
  ) {
    throw new ReplayV2ValidationError(
      'INVALID_METADATA',
      `metadata.snapshotHz must be a positive finite number, got ${String(obj.snapshotHz)}`,
    );
  }
  if (typeof obj.truncated !== 'boolean') {
    throw new ReplayV2ValidationError('INVALID_METADATA', 'metadata.truncated must be boolean');
  }
  if (typeof obj.lastTick !== 'number' || !Number.isInteger(obj.lastTick) || obj.lastTick < -1) {
    throw new ReplayV2ValidationError('INVALID_METADATA', 'metadata.lastTick must be integer >= -1');
  }
  if (!Array.isArray(obj.bodyMap) || !Array.isArray(obj.jointMap)) {
    throw new ReplayV2ValidationError('INVALID_METADATA', 'metadata.bodyMap and jointMap must be arrays');
  }
  return obj as unknown as ReplayV2Metadata;
}

/**
 * Strictly validates and decodes a Replay v2 binary buffer (CF10):
 * - Verifies magic, version, header bounds, footer magic, and seek table bounds.
 * - Rejects overlapping or out-of-range chunk offsets and invalid stored/raw lengths.
 * - Verifies IEEE 802.3 CRC32 for every chunk.
 * - Verifies strictly monotonic ticks, keyframe headers, and zero padding.
 * - Computes full-file SHA-256 (`replayHash`).
 */
export function decodeReplayV2(bytes: Uint8Array): DecodedReplayV2 {
  if (bytes.byteLength > REPLAY_V2_MAX_BYTES) {
    throw new ReplayV2ValidationError(
      'SIZE_EXCEEDS_LIMIT',
      `Replay size ${bytes.byteLength} exceeds 32 MiB limit (${REPLAY_V2_MAX_BYTES})`,
    );
  }
  if (bytes.byteLength < REPLAY_V2_HEADER_PREFIX_BYTES + REPLAY_V2_FOOTER_BYTES) {
    throw new ReplayV2ValidationError(
      'FILE_TOO_SHORT',
      `Replay file too short (${bytes.byteLength} bytes)`,
    );
  }

  // 1. Header magic & version
  if (!bytesEqual(bytes, 0, REPLAY_V2_MAGIC_BYTES)) {
    throw new ReplayV2ValidationError('INVALID_MAGIC', 'Invalid Replay v2 header magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(8, true);
  if (version !== REPLAY_V2_VERSION) {
    throw new ReplayV2ValidationError(
      'UNSUPPORTED_VERSION',
      `Unsupported Replay version ${version} (expected ${REPLAY_V2_VERSION})`,
    );
  }
  const headerLength = view.getUint32(12, true);
  const chunksStart = REPLAY_V2_HEADER_PREFIX_BYTES + headerLength;
  const footerOffset = bytes.byteLength - REPLAY_V2_FOOTER_BYTES;
  if (headerLength === 0 || chunksStart > footerOffset) {
    throw new ReplayV2ValidationError(
      'INVALID_HEADER_BOUNDS',
      `Header length ${headerLength} out of file bounds (${bytes.byteLength} bytes)`,
    );
  }

  // 2. Parse header metadata JSON
  let parsedJson: unknown;
  try {
    const headerSlice = bytes.subarray(REPLAY_V2_HEADER_PREFIX_BYTES, chunksStart);
    parsedJson = JSON.parse(UTF8_DECODER.decode(headerSlice));
  } catch (err) {
    throw new ReplayV2ValidationError(
      'INVALID_HEADER_JSON',
      `Failed to decode Replay v2 metadata JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const metadata = validateMetadataObject(parsedJson);

  // 3. Footer magic & seek table bounds
  if (!bytesEqual(bytes, footerOffset + 8, REPLAY_V2_FOOTER_MAGIC_BYTES)) {
    throw new ReplayV2ValidationError('INVALID_FOOTER_MAGIC', 'Invalid Replay v2 footer magic');
  }
  const seekTableOffset = view.getUint32(footerOffset, true);
  const chunkCount = view.getUint32(footerOffset + 4, true);
  const expectedSeekTableBytes = chunkCount * REPLAY_V2_SEEK_ENTRY_BYTES;

  if (
    seekTableOffset < chunksStart ||
    seekTableOffset > footerOffset ||
    seekTableOffset + expectedSeekTableBytes !== footerOffset
  ) {
    throw new ReplayV2ValidationError(
      'INVALID_SEEK_TABLE_BOUNDS',
      `Seek table bounds invalid (offset=${seekTableOffset}, chunkCount=${chunkCount}, footerOffset=${footerOffset})`,
    );
  }

  // 4. Parse & validate seek table entries
  const seekTable: ReplayV2SeekEntry[] = [];
  let prevChunkEndTick = -1;
  for (let i = 0; i < chunkCount; i += 1) {
    const base = seekTableOffset + i * REPLAY_V2_SEEK_ENTRY_BYTES;
    const startTick = view.getUint32(base, true);
    const endTick = view.getUint32(base + 4, true);
    const byteOffset = view.getUint32(base + 8, true);
    const storedLength = view.getUint32(base + 12, true);
    const rawLength = view.getUint32(base + 16, true);
    const crc32 = view.getUint32(base + 20, true);
    const compressionId = view.getUint32(base + 24, true);

    if (startTick > endTick) {
      throw new ReplayV2ValidationError(
        'NON_MONOTONIC_TICK',
        `Chunk ${i} has startTick (${startTick}) > endTick (${endTick})`,
      );
    }
    if (startTick <= prevChunkEndTick) {
      throw new ReplayV2ValidationError(
        'NON_MONOTONIC_TICK',
        `Chunk ${i} startTick (${startTick}) is not strictly greater than previous endTick (${prevChunkEndTick})`,
      );
    }
    prevChunkEndTick = endTick;

    if (compressionId !== REPLAY_V2_COMPRESSION_NONE) {
      throw new ReplayV2ValidationError(
        'UNSUPPORTED_COMPRESSION',
        `Chunk ${i} uses unsupported compressionId ${compressionId}`,
      );
    }
    if (storedLength === 0 || rawLength === 0 || storedLength !== rawLength) {
      throw new ReplayV2ValidationError(
        'INVALID_CHUNK_LENGTH',
        `Chunk ${i} has invalid stored/raw length (${storedLength}/${rawLength})`,
      );
    }
    if (byteOffset < chunksStart || byteOffset + storedLength > seekTableOffset) {
      throw new ReplayV2ValidationError(
        'INVALID_CHUNK_OFFSET',
        `Chunk ${i} range [${byteOffset}, ${byteOffset + storedLength}) outside chunk region [${chunksStart}, ${seekTableOffset})`,
      );
    }

    seekTable.push({
      startTick,
      endTick,
      byteOffset,
      storedLength,
      rawLength,
      crc32,
      compressionId,
    });
  }

  // 5. Reject overlapping chunk byte ranges
  const sortedRanges = [...seekTable].sort((a, b) => a.byteOffset - b.byteOffset);
  for (let i = 1; i < sortedRanges.length; i += 1) {
    const prev = sortedRanges[i - 1]!;
    const curr = sortedRanges[i]!;
    if (prev.byteOffset + prev.storedLength > curr.byteOffset) {
      throw new ReplayV2ValidationError(
        'OVERLAPPING_CHUNK_OFFSET',
        `Overlapping chunk ranges: [${prev.byteOffset}, ${prev.byteOffset + prev.storedLength}) and [${curr.byteOffset}, ${curr.byteOffset + curr.storedLength})`,
      );
    }
  }

  // 6. Verify CRC32 and decode every chunk
  const bodyCount = metadata.bodyCount;
  const continuousJointCount = metadata.continuousJointCount;
  const poseBytes = bodyCount * 28;
  const alignedPoseBytes = align8(poseBytes);
  const recordBytes = computeReplaySnapshotRecordBytes(bodyCount, continuousJointCount);

  const snapshots: DecodedReplayV2Snapshot[] = [];

  for (let i = 0; i < seekTable.length; i += 1) {
    const entry = seekTable[i]!;
    const actualCrc = computeCrc32(bytes, entry.byteOffset, entry.storedLength);
    if (actualCrc !== entry.crc32) {
      throw new ReplayV2ValidationError(
        'CRC32_MISMATCH',
        `Chunk ${i} CRC32 mismatch: expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc.toString(16)}`,
      );
    }

    if (entry.rawLength < REPLAY_V2_CHUNK_HEADER_BYTES) {
      throw new ReplayV2ValidationError(
        'INVALID_CHUNK_LENGTH',
        `Chunk ${i} rawLength ${entry.rawLength} smaller than chunk header`,
      );
    }

    const chunkStart = entry.byteOffset;
    const snapshotCount = view.getUint32(chunkStart, true);
    const chunkReserved = view.getUint32(chunkStart + 4, true);
    if (chunkReserved !== 0) {
      throw new ReplayV2ValidationError(
        'INVALID_CHUNK_CONTENT',
        `Chunk ${i} reserved header bytes must be 0, got 0x${chunkReserved.toString(16)}`,
      );
    }
    if (snapshotCount < 1 || snapshotCount > REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK) {
      throw new ReplayV2ValidationError(
        'INVALID_CHUNK_CONTENT',
        `Chunk ${i} snapshotCount ${snapshotCount} outside [1, ${REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK}]`,
      );
    }

    const expectedRawLength = REPLAY_V2_CHUNK_HEADER_BYTES + snapshotCount * recordBytes;
    if (entry.rawLength !== expectedRawLength) {
      throw new ReplayV2ValidationError(
        'INVALID_CHUNK_LENGTH',
        `Chunk ${i} rawLength mismatch: expected ${expectedRawLength}, got ${entry.rawLength}`,
      );
    }

    let cursor = chunkStart + REPLAY_V2_CHUNK_HEADER_BYTES;
    let prevSnapTick = -1;
    for (let s = 0; s < snapshotCount; s += 1) {
      const tick = view.getUint32(cursor, true);
      const flags = view.getUint32(cursor + 4, true);
      const isKeyframe = (flags & REPLAY_V2_FLAG_KEYFRAME) !== 0;

      if (s === 0 && !isKeyframe) {
        throw new ReplayV2ValidationError(
          'INVALID_CHUNK_CONTENT',
          `Chunk ${i} first snapshot is missing keyframe flag`,
        );
      }
      if (s === 0 && tick !== entry.startTick) {
        throw new ReplayV2ValidationError(
          'INVALID_CHUNK_CONTENT',
          `Chunk ${i} first snapshot tick (${tick}) != seekTable startTick (${entry.startTick})`,
        );
      }
      if (s === snapshotCount - 1 && tick !== entry.endTick) {
        throw new ReplayV2ValidationError(
          'INVALID_CHUNK_CONTENT',
          `Chunk ${i} last snapshot tick (${tick}) != seekTable endTick (${entry.endTick})`,
        );
      }
      if (s > 0 && tick <= prevSnapTick) {
        throw new ReplayV2ValidationError(
          'NON_MONOTONIC_TICK',
          `Chunk ${i} snapshot[${s}] tick (${tick}) <= previous (${prevSnapTick})`,
        );
      }
      prevSnapTick = tick;

      const poseStart = cursor + REPLAY_V2_SNAPSHOT_HEADER_BYTES;
      const poses = new Float32Array(bodyCount * 7);
      for (let p = 0; p < bodyCount * 7; p += 1) {
        const val = view.getFloat32(poseStart + p * 4, true);
        if (!Number.isFinite(val)) {
          throw new ReplayV2ValidationError(
            'INVALID_CHUNK_CONTENT',
            `Chunk ${i} snapshot[${s}] pose[${p}] is non-finite (${String(val)})`,
          );
        }
        poses[p] = val;
      }

      // Verify zero padding to 8-byte boundary.
      for (let pad = poseStart + poseBytes; pad < poseStart + alignedPoseBytes; pad += 1) {
        if (bytes[pad] !== 0) {
          throw new ReplayV2ValidationError(
            'INVALID_PADDING',
            `Chunk ${i} snapshot[${s}] has non-zero padding byte at offset ${pad}`,
          );
        }
      }

      const angleStart = poseStart + alignedPoseBytes;
      const continuousJointAngles = new Float64Array(continuousJointCount);
      for (let j = 0; j < continuousJointCount; j += 1) {
        const angle = view.getFloat64(angleStart + j * 8, true);
        if (!Number.isFinite(angle)) {
          throw new ReplayV2ValidationError(
            'INVALID_CHUNK_CONTENT',
            `Chunk ${i} snapshot[${s}] continuousJointAngle[${j}] is non-finite (${String(angle)})`,
          );
        }
        continuousJointAngles[j] = angle;
      }

      snapshots.push({
        tick,
        isKeyframe,
        poses,
        continuousJointAngles,
      });

      cursor += recordBytes;
    }
  }

  if (metadata.totalSnapshots !== snapshots.length) {
    throw new ReplayV2ValidationError(
      'INVALID_METADATA',
      `metadata.totalSnapshots (${metadata.totalSnapshots}) != decoded snapshots length (${snapshots.length})`,
    );
  }
  const expectedLastTick = snapshots.length > 0 ? snapshots[snapshots.length - 1]!.tick : -1;
  if (metadata.lastTick !== expectedLastTick) {
    throw new ReplayV2ValidationError(
      'INVALID_METADATA',
      `metadata.lastTick (${metadata.lastTick}) != decoded lastTick (${expectedLastTick})`,
    );
  }

  const replayHash = sha256Hex(bytes);

  return {
    metadata,
    seekTable,
    snapshots,
    replayHash,
    byteLength: bytes.byteLength,
    truncated: metadata.truncated,
    lastTick: metadata.lastTick,
  };
}
