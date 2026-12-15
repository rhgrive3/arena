/**
 * Replay v2 binary format constants, metadata types, seek table structures,
 * and validation result types for FORGE ARENA.
 *
 * Compliant with Design Spec v1.3 Sections 8.1, 9.2, 10.4, CF10, and CF13.
 * Pure TypeScript: zero DOM, Three.js, Node built-ins, wall-clock, or PRNG dependencies.
 */

/**
 * 12-byte ASCII magic header for Replay v2:
 * Bytes: [0x46, 0x4F, 0x52, 0x47, 0x45, 0x2D, 0x52, 0x50, 0x4C, 0x32, 0x00, 0x00]
 * ("FORGE-RPL2\0\0") — 12 bytes so the 20-byte fixed prefix
 * (magic 12B + version u32 4B + headerJsonLen u32 4B) aligns cleanly to 4 bytes.
 */
export const REPLAY_V2_MAGIC = 'FORGE-RPL2\0\0' as const;

/** Exact byte sequence of REPLAY_V2_MAGIC. */
export const REPLAY_V2_MAGIC_BYTES: readonly number[] = Object.freeze([
  0x46, // 'F'
  0x4f, // 'O'
  0x52, // 'R'
  0x47, // 'G'
  0x45, // 'E'
  0x2d, // '-'
  0x52, // 'R'
  0x50, // 'P'
  0x4c, // 'L'
  0x32, // '2'
  0x00, // '\0'
  0x00, // '\0'
]);

/** Fixed header prefix byte length: magic(12) + version(4) + headerJsonLen(4). */
export const REPLAY_V2_HEADER_PREFIX_BYTES = 20;

/** Replay binary format version. */
export const REPLAY_V2_VERSION = 2;

/** Maximum allowed replay file size in bytes (32 MiB = 33,554,432 bytes). */
export const REPLAY_MAX_BYTES = 32 * 1024 * 1024;

/** Maximum number of snapshots stored in a single independently decodable chunk. */
export const REPLAY_MAX_SNAPSHOTS_PER_CHUNK = 60;

/** Spec 8.1 upper bound on dynamic rigid bodies per machine. */
export const REPLAY_MAX_BODY_COUNT = 48;

/** Spec 8.1 upper bound on movable joints per machine. */
export const REPLAY_MAX_JOINT_COUNT = 47;

/** Strict per-chunk uncompressed byte cap (1 MiB) to prevent RLE decompression bombs. */
export const REPLAY_MAX_RAW_CHUNK_BYTES = 1_048_576;

/** Byte length of the 8-byte aligned raw chunk header (u32 snapshotCount + u32 reservedZero). */
export const REPLAY_V2_CHUNK_RAW_HEADER_BYTES = 8;

/** Uncompressed raw chunk payload codec ID. */
export const REPLAY_CODEC_RAW = 0;

/** Deterministic PackBits-style RLE chunk payload codec ID. */
export const REPLAY_CODEC_RLE = 1;

/** Supported chunk compression codec identifiers. */
export type ReplayCodecId = typeof REPLAY_CODEC_RAW | typeof REPLAY_CODEC_RLE;

/** Byte length of a single seek table entry (7 x u32 = 28 bytes). */
export const REPLAY_V2_SEEK_ENTRY_BYTES = 28;

/** Byte length of the Replay v2 footer (4 x u32 = 16 bytes). */
export const REPLAY_V2_FOOTER_BYTES = 16;

/** Little-endian footer tail magic ('RPL2' = 0x324C5052). */
export const REPLAY_V2_FOOTER_MAGIC = 0x324c5052;

/** Maximum tick gap allowed for interpolation before resetting history (Spec 10.4). */
export const REPLAY_MAX_INTERPOLATION_GAP_TICKS = 12;

/** 3D vector tuple [x, y, z]. */
export type ReplayVec3 = readonly [number, number, number];

/** Unit quaternion tuple [x, y, z, w]. */
export type ReplayQuat = readonly [number, number, number, number];

/**
 * Interpolation kind for a movable parent-child joint in the kinematic tree (Spec 10.4).
 * - `'continuous'`: unwrapped float64 twist-angle reconstruction (default when omitted).
 * - `'limitedHinge'`: parent-relative transform interpolation propagating parent rotation.
 * - `'slider'`: parent-relative transform interpolation propagating parent rotation.
 */
export type ReplayJointKind = 'continuous' | 'limitedHinge' | 'slider';

/**
 * Child part reference attached to a rigid body (including S1 auxiliary shapes).
 */
export interface ReplayBodyPartRef {
  readonly partId: string;
  readonly localPos: ReplayVec3;
  readonly localQuat: ReplayQuat;
  readonly auxiliaryShape?: boolean;
}

/**
 * Mapping from fixed physics body index to its root part and fixed-merged child parts.
 */
export interface ReplayBodyMapEntry {
  readonly bodyIndex: number;
  readonly rootPartId: string;
  readonly bodyId?: string;
  readonly isRoot?: boolean;
  readonly parts: readonly ReplayBodyPartRef[];
}

/**
 * Movable joint descriptor for root-to-leaf tree reconstruction in 30Hz -> 60/120FPS interpolation.
 * Defaults to `'continuous'` when `jointKind` is omitted for backward compatibility.
 */
export interface ReplayJointMapEntry {
  readonly jointIndex: number;
  readonly jointId: string;
  readonly parentBodyIndex: number;
  readonly childBodyIndex: number;
  readonly anchorA: ReplayVec3;
  readonly anchorB: ReplayVec3;
  readonly axisA: ReplayVec3;
  readonly axisB: ReplayVec3;
  readonly bindFrameA: ReplayQuat;
  readonly bindFrameB: ReplayQuat;
  readonly treeOrder: number;
  /** Direction sign for unwrapped angle (+1 default, -1 if traversed in reverse). */
  readonly angleSign?: 1 | -1;
  /** Interpolation kind (Spec 10.4); defaults to `'continuous'` when omitted. */
  readonly jointKind?: ReplayJointKind;
}

/**
 * Optional diagnostic event stored in header metadata; dropped first if 32 MiB budget is exceeded.
 */
export interface ReplayDiagnosticEvent {
  readonly tick: number;
  readonly kind: string;
  readonly message?: string;
  readonly data?: Readonly<Record<string, number | string | boolean | null>>;
}

/**
 * Canonical JSON header metadata embedded in Replay v2 files.
 */
export interface ReplayHeaderMetadata {
  readonly rawMachineHash?: string;
  readonly machineHash?: string;
  readonly physicsHash: string;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly courseHash: string;
  readonly simCoreHash: string;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly bodyMap: readonly ReplayBodyMapEntry[];
  readonly jointMap: readonly ReplayJointMapEntry[];
  readonly truncated: boolean;
  readonly lastRecordedTick: number | null;
  readonly droppedDiagnostics: boolean;
  readonly runId?: string;
  readonly snapshotRateHz?: number;
  readonly simTickRateHz?: number;
  readonly diagnostics?: readonly ReplayDiagnosticEvent[];
}

/**
 * Input header metadata supplied when constructing a ReplayRecorder
 * (truncation/diagnostic flags are managed automatically by the recorder).
 */
export interface ReplayRecorderHeaderInput {
  readonly rawMachineHash?: string;
  readonly machineHash?: string;
  readonly physicsHash: string;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly courseHash: string;
  readonly simCoreHash: string;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly bodyMap: readonly ReplayBodyMapEntry[];
  readonly jointMap: readonly ReplayJointMapEntry[];
  readonly runId?: string;
  readonly snapshotRateHz?: number;
  readonly simTickRateHz?: number;
}

/**
 * Single 30Hz physics snapshot frame.
 * - posesF32: length bodyCount * 7 ([px, py, pz, qx, qy, qz, qw] per body)
 * - continuousAnglesF64: length continuousJointCount (unwrapped radians per continuous hinge)
 */
export interface ReplaySnapshotFrame {
  readonly tick: number;
  readonly posesF32: Float32Array;
  readonly continuousAnglesF64: Float64Array;
}

/**
 * Seek table entry indexing one independently decodable chunk.
 */
export interface ReplaySeekEntry {
  readonly startTick: number;
  readonly endTick: number;
  readonly byteOffset: number;
  readonly storedLength: number;
  readonly rawLength: number;
  readonly crc32: number;
  readonly codecId: ReplayCodecId;
}

/**
 * Finalized binary replay encoding output.
 */
export interface ReplayEncodeResult {
  readonly bytes: Uint8Array;
  readonly replayHash: string;
  readonly truncated: boolean;
  readonly lastRecordedTick: number | null;
  readonly chunkCount: number;
  readonly snapshotCount: number;
  readonly droppedDiagnostics: boolean;
}

/**
 * Structured error codes for CF10 replay corruption, truncation, overlap, and size-bomb detection.
 */
export type ReplayValidationErrorCode =
  | 'EMPTY_OR_TOO_SHORT'
  | 'SIZE_EXCEEDS_MAX'
  | 'INVALID_MAGIC'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_FOOTER_MAGIC'
  | 'FOOTER_CRC_MISMATCH'
  | 'HEADER_OUT_OF_BOUNDS'
  | 'HEADER_JSON_INVALID'
  | 'HEADER_SCHEMA_INVALID'
  | 'SEEK_TABLE_OUT_OF_BOUNDS'
  | 'SEEK_TABLE_SIZE_MISMATCH'
  | 'CHUNK_OUT_OF_BOUNDS'
  | 'CHUNK_OVERLAP'
  | 'CHUNK_UNSUPPORTED_CODEC'
  | 'CHUNK_RAW_SIZE_INVALID'
  | 'CHUNK_RAW_SIZE_EXCEEDS_LIMIT'
  | 'CHUNK_CRC_MISMATCH'
  | 'CHUNK_DECOMPRESS_FAILED'
  | 'CHUNK_TICKS_NOT_MONOTONIC'
  | 'CHUNK_PADDING_NON_ZERO'
  | 'CHUNK_SNAPSHOT_COUNT_INVALID'
  | 'CHUNK_NON_FINITE_DATA';

/**
 * Structured validation error descriptor.
 */
export interface ReplayValidationError {
  readonly code: ReplayValidationErrorCode;
  readonly message: string;
  readonly chunkIndex?: number;
  readonly byteOffset?: number;
}

/**
 * Verified index produced by parseAndVerifyReplay for lazy chunk decoding.
 */
export interface ParsedReplayIndex {
  readonly version: number;
  readonly header: ReplayHeaderMetadata;
  readonly headerByteOffset: number;
  readonly headerByteLength: number;
  readonly seekTableOffset: number;
  readonly seekTableByteLength: number;
  readonly seekTable: readonly ReplaySeekEntry[];
  readonly totalBytes: number;
  readonly snapshotCount: number;
  readonly replayHash: string;
}

/**
 * Result of parseAndVerifyReplay.
 */
export type ReplayValidationResult =
  | {
      readonly ok: true;
      readonly index: ParsedReplayIndex;
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error: ReplayValidationError;
    };
