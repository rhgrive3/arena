/**
 * @forge-arena/render — Read-only 3D Visualization, Course Mesh, Camera & Snapshot Interpolation
 * Strictly isolated from authoritative physics and scoring (Spec v1.3 Section 1 & CF07).
 */
export const RENDER_PACKAGE_VERSION = '0.1.0-p4' as const;

export * from './machine/materials';
export * from './machine/geometry';
export * from './machine/machine-scene';

export * from './course/course-data';
export * from './course/course-renderer';

export {
  CameraController,
  type CameraMode,
  type Vec3Tuple,
  type CameraControllerOptions,
} from './camera/camera-controller';

export {
  SnapshotInterpolator,
  RENDER_DELAY_TICKS,
  MAX_INTERPOLATION_GAP_TICKS,
  align8Bytes,
  expectedSnapshotByteLength,
  slerpShortestQuat,
  type RigidTransform,
  type KinematicJointKind,
  type ContinuousHingeTreeNode,
  type SnapshotBufferRef,
  type IncomingSnapshot,
  type SnapshotPushReason,
  type SnapshotPushResult,
  type InterpolatedFrame,
  type SnapshotInterpolatorOptions,
} from './interpolation/snapshot-interpolator';

export {
  REPLAY_V2_MAGIC_BYTES,
  REPLAY_V2_FOOTER_MAGIC_BYTES,
  REPLAY_V2_VERSION,
  REPLAY_V2_MAX_BYTES,
  REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK,
  encodeReplayV2,
  decodeReplayV2,
  computeCrc32,
  computeReplaySnapshotRecordBytes,
  ReplayV2ValidationError,
  type ReplayV2PartAttachment,
  type ReplayV2BodyMapEntry,
  type ReplayV2JointMapEntry,
  type ReplayV2Event,
  type ReplayV2Metadata,
  type ReplayV2SnapshotInput,
  type ReplayV2EncodeInput,
  type ReplayV2SeekEntry,
  type EncodedReplayV2,
  type DecodedReplayV2Snapshot,
  type DecodedReplayV2,
  type ReplayV2ErrorCode,
} from './interpolation/replay-v2';

export * from './engine/quality-presets';
export * from './engine/perf-monitor';
export {
  ViewportEngine,
  disposeSceneResources,
  type ViewportErrorCode,
  type ViewportError,
  type RendererMemorySnapshot,
  type ViewportLightingRig,
  type ViewportEngineOptions,
  type DisposeOptions,
} from './engine/viewport-engine';
