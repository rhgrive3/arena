# FORGE ARENA v1.3 — P4/P5 API Contract & Integration Boundary

**Phase:** P4/P5 (3D Rendering, ReplayV2, 7-Screen Web Application, Mobile UX, SPEC Kit & Performance Instrumentation)  
**Normative Specification:** `FORGE_ARENA_design_v1.3.md` (Sections 1, 2, 3.1, 8.2–8.4, 9.1–9.2, 10.1–10.4, 11, 12, 13, 14.1–14.6)  
**Owner:** Subagent (10) — Integration Lead, API Contract & Independent Harsh Reviewer  
**Status:** Wave 5 — Round 1 Reconciled Contract (synced verbatim with compiled TypeScript exports & `git diff --stat`)

## 1. Workspace Dependency DAG & Isolation Invariants

P4/P5 introduces `@forge-arena/render` and extends `@forge-arena/web` without modifying the authoritative P0/P1 deterministic core or introducing any render-to-physics coupling.

```text
@forge-arena/math ──▶ @forge-arena/protocol ──▶ @forge-arena/catalog ──▶ @forge-arena/assembly
                                                                              │
                                                                              ▼
                                                      @forge-arena/render (Three.js 0.170.0, read-only)
                                                      ├── "."              (Three.js 3D — dynamic import() ONLY)
                                                      ├── "./interpolation" (pure deterministic, zero Three.js)
                                                      └── "./course-data"   (pure deterministic, zero Three.js)
                                                                              │
@forge-arena/web-worker (P0/P1 Worker + 4-buffer pool) ──────────────────────▶│
                                                                              ▼
                                                                      @forge-arena/web
```

### Mandatory Static Invariants (`tests/unit/architecture-deps.test.ts`)
- **Allowed workspace dependencies for `@forge-arena/render`:**
  - `@forge-arena/math`, `@forge-arena/protocol`, `@forge-arena/catalog`, `@forge-arena/assembly`, and exact-pinned `three@0.170.0` (`@types/three@0.170.0` in `devDependencies`).
  - **Strictly forbidden:** `@dimforge/rapier*`, `@forge-arena/physics-rapier`, `@forge-arena/physics-probes`, `@forge-arena/controller-vm`, `@forge-arena/web-worker`, and future `@forge-arena/sim-core`.
- **Allowed workspace dependencies for `@forge-arena/web`:**
  - `@forge-arena/math`, `@forge-arena/protocol`, `@forge-arena/catalog`, `@forge-arena/assembly`, `@forge-arena/render`, `@forge-arena/web-worker`.
  - **Lazy-load boundary:** `@forge-arena/render` (root Three.js entrypoint) and `three` MUST NEVER be statically imported in the initial `/` entry bundle (`apps/web/src/main.ts`). They are loaded exclusively via dynamic `import('@forge-arena/render')` in `apps/web/src/viewport-loader.ts` when entering a 3D view (`GARAGE`, `LAB`, `ARENA`). The pure, Three.js-free subpaths `@forge-arena/render/interpolation` and `@forge-arena/render/course-data` may be imported directly without pulling `three` into the initial bundle.
- **Read-only render invariant (Section 1 & CF07):**
  - No camera pose, viewport size, DPR, FPS, quality preset, or wall-clock timer may ever feed back into simulation stepping, sensor sampling, or scoring.
- **Exact semver pinning:** Every dependency in every `package.json` MUST use exact `X.Y.Z` (no `^`, `~`, `*`, `latest`, or `workspace:*`).

---

## 2. `@forge-arena/render` Public & Subpath Exports Contract

Declared in `packages/render/package.json`:

| Subpath | Source File | Three.js Dependency | Purpose |
|---|---|---|---|
| `@forge-arena/render` (`.`) | `packages/render/src/index.ts` | Yes (`three@0.170.0`) | Full 3D engine, machine/course renderers, camera, perf monitor, quality presets, and re-exports of interpolation/replay/course-data (`RENDER_PACKAGE_VERSION = '0.1.0-p4'`) |
| `@forge-arena/render/interpolation` (`./interpolation`) | `packages/render/src/interpolation/index.ts` | **No** (pure deterministic) | Re-exports `snapshot-interpolator.ts` and `replay-v2.ts` |
| `@forge-arena/render/course-data` (`./course-data`) | `packages/render/src/course/course-data.ts` | **No** (pure deterministic) | Normative Section 8.2 course definitions, deterministic generators, terrain sampler, and JCS SHA-256 course hashing |

### 2.1 Quality Presets (`packages/render/src/engine/quality-presets.ts`)

Explicit visual-only quality tiers separating visual fidelity from simulation semantics (Section 10.2). Changing `QualityPresetId` MUST NEVER alter physics, collision precision, movable parts, or omit collider/mechanism display.

```ts
export type QualityPresetId = 'low' | 'standard' | 'high';

export type LodDetailLevel = 'low' | 'medium' | 'high';

export interface QualityVisualOnlyGuarantee {
  readonly affectsPhysics: false;
  readonly affectsCollisionPrecision: false;
  readonly affectsMovableParts: false;
  readonly omitsColliderOrMechanismDisplay: false;
}

export interface QualityPresetConfig {
  readonly id: QualityPresetId;
  readonly label: string;
  readonly maxDpr: number;
  readonly shadows: boolean;
  readonly shadowMapSize: 512 | 1024 | 2048;
  readonly antialias: boolean;
  readonly lodDetail: LodDetailLevel;
  readonly guarantee: QualityVisualOnlyGuarantee;
}

export const QUALITY_VISUAL_ONLY_GUARANTEE: QualityVisualOnlyGuarantee;
export const QUALITY_PRESET_IDS: readonly QualityPresetId[]; // ['low', 'standard', 'high']
export const DEFAULT_QUALITY_PRESET: QualityPresetId; // 'standard'
export const QUALITY_PRESETS: Readonly<Record<QualityPresetId, QualityPresetConfig>>;

export function isQualityPresetId(value: unknown): value is QualityPresetId;
export function getQualityPreset(id?: QualityPresetId): QualityPresetConfig;
export function resolveEffectivePixelRatio(
  devicePixelRatio: number,
  preset: QualityPresetId | QualityPresetConfig,
): number;
export function doesPresetRequireContextRecreate(
  previous: QualityPresetConfig,
  next: QualityPresetConfig,
): boolean;
```

**Antialias & Context-Creation Note (Section 10.2):**
- `antialias` is a WebGL2 context-creation attribute and cannot be mutated on an existing WebGL2 context in place. When switching quality presets, callers / `ViewportEngine` MUST check `doesPresetRequireContextRecreate(previous, next)` to determine whether the `antialias` flag changed and requires recreating the WebGL2 context (while DPR, shadows, and `lodDetail` update dynamically without context recreation).

### 2.2 `ViewportEngine` (`packages/render/src/engine/viewport-engine.ts`)

Owns the WebGL2 `THREE.WebGLRenderer`, `THREE.Scene`, natural industrial lighting rig, `RenderPerfMonitor`, `ResizeObserver`, `requestAnimationFrame` loop, hidden-tab throttling, WebGL context loss/restoration recovery, and deterministic GPU resource disposal (Sections 10.1, 10.2, 10.4, 14.4).

```ts
export type ViewportErrorCode =
  | 'WEBGL2_UNAVAILABLE'
  | 'RENDERER_INIT_FAILED'
  | 'CONTEXT_LOST';

export interface ViewportError {
  readonly code: ViewportErrorCode;
  readonly message: string;
  readonly recoverable: boolean;
  readonly cause?: unknown;
}

export interface RendererMemorySnapshot {
  readonly geometries: number;
  readonly textures: number;
  readonly programs: number;
}

export interface ViewportLightingRig {
  readonly hemisphereLight: THREE.HemisphereLight;
  readonly keyLight: THREE.DirectionalLight;
  readonly fillLight: THREE.DirectionalLight;
  readonly rimLight: THREE.DirectionalLight;
}

export interface ViewportEngineOptions {
  readonly container: HTMLElement;
  readonly qualityPreset?: QualityPresetId;
  readonly camera?: THREE.Camera;
  readonly backgroundColor?: number;
  readonly shadowBoundsHalfExtent?: number;
  readonly hudUpdateHz?: number;
  readonly onFrame?: (dtMs: number, nowMs: number) => void;
  readonly onHudPerfUpdate?: (snapshot: RenderPerfSnapshot) => void;
  readonly onContextLost?: (event: Event) => void;
  readonly onContextRestored?: (event: Event) => void;
  readonly onQualityPresetChange?: (preset: QualityPresetId, config: QualityPresetConfig, requiresContextRecreate: boolean) => void;
  readonly onVisibilityChange?: (hidden: boolean) => void;
  readonly onError?: (error: ViewportError) => void;
}

export interface DisposeOptions {
  readonly forceContextLoss?: boolean;
}

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export function disposeSceneResources(root: THREE.Object3D): void;

export class ViewportEngine {
  readonly scene: THREE.Scene;
  readonly perfMonitor: RenderPerfMonitor;

  constructor(options: ViewportEngineOptions);

  isReady(): boolean;
  isContextLost(): boolean;
  isDisposed(): boolean;
  getError(): ViewportError | null;
  getRenderer(): THREE.WebGLRenderer | null;
  getCanvas(): HTMLCanvasElement | null;
  getCamera(): THREE.Camera;
  setCamera(camera: THREE.Camera): void;
  getLighting(): ViewportLightingRig;
  getQualityPreset(): QualityPresetConfig;
  getLodDetail(): LodDetailLevel;
  setQualityPreset(presetId: QualityPresetId): { config: QualityPresetConfig; requiresContextRecreate: boolean };
  updateShadowTarget(worldPosition: Vec3Like, halfExtent?: number): void;
  start(): void;
  stop(): void;
  renderOnce(nowMs?: number): boolean;
  resize(width?: number, height?: number): void;
  getPerfSnapshot(): RenderPerfSnapshot;
  getMemorySnapshot(): RendererMemorySnapshot;
  dispose(options?: DisposeOptions): RendererMemorySnapshot;
}
```

**Context Loss Contract (Section 10.4):**
- Listening to `webglcontextlost` calls `event.preventDefault()`, pauses rendering, invokes `onContextLost` (UI shows a spectator-paused overlay distinct from physics failure), and NEVER aborts or invalidates the simulation worker.
- Listening to `webglcontextrestored` rebuilds renderer state, invokes `onContextRestored`, and resumes interpolation from the next two fresh snapshots.

### 2.3 `MachineSceneView` (`packages/render/src/machine/machine-scene.ts`)

Constructs and updates the read-only 3D visual representation of a `MachineIR`, `NormalizedMachine`, or `MachineJson` in FORGE ARENA's right-handed coordinate frame (`+X` right, `+Y` up, `-Z` forward; wheel/cylinder/tube/S1 local axis `+X`, Section 3.1). `packages/render/src/index.ts` also re-exports all helpers/types from `./machine/materials` (`MaterialRegistry`, `THERMAL_POWER_LEGEND`, `getThermalColor`, etc.) and `./machine/geometry` (`GeometryCache`, procedural builders, instanced batching).

```ts
export type MachineSceneInput = MachineIR | NormalizedMachine | MachineJson;

export interface BodyPoseTransform {
  readonly position: readonly [number, number, number];
  readonly quaternion: readonly [number, number, number, number];
}

export interface MachineSceneOptions {
  readonly sourceMachine?: NormalizedMachine | MachineJson;
  readonly materials?: MaterialRegistry;
  readonly geometries?: GeometryCache;
  readonly enableInstancing?: boolean;
  readonly maxExplodeDistanceM?: number;
}

export interface MachineSceneStats {
  readonly partCount: number;
  readonly meshCount: number;
  readonly instancedBatchCount: number;
  readonly triangleCount: number;
}

export interface PickedPartInfo {
  readonly partId: string;
  readonly partKind: string;
  readonly bodyIndex: number;
}

export class MachineSceneView {
  public constructor(input: MachineSceneInput, options?: MachineSceneOptions);

  public getGroup(): THREE.Group;
  public getPowerLoadLegend(): ThermalPowerLegend;
  public resolvePartFromIntersection(hit: THREE.Intersection): PickedPartInfo | null;
  public applyBodyPoses(bodyTransforms: ReadonlyArray<BodyPoseTransform>): void;
  public setExplodedFactor(t: number): void;
  public setCollisionDebug(enabled: boolean): void;
  public setShowCom(enabled: boolean): void;
  public setShowAxes(enabled: boolean): void;
  public setSelectedPart(partId: string | null): void;
  public setPowerLoadMap(actuatorPowerRatio: ReadonlyMap<string, number> | null): void;
  public setGhostMode(slotIndex: number | null): void;
  public getPickableObjects(): THREE.Object3D[];
  public getStats(): MachineSceneStats;
  public dispose(): void;
}
```

**Procedural Geometry & Batching Rules (Sections 10.1 & 11):**
- Repeated part geometries/materials share `GeometryCache` / `MaterialRegistry` instances and use `THREE.InstancedMesh` when `count > 1` (`enableInstancing: true`) to stay within Section 10.3 draw-call budgets (`<= 100` representative, `<= 200` max).
- Hollow `tube` parts render with inner/outer visual wall while explicitly showing the outer-cylinder collision approximation when `setCollisionDebug(true)` is enabled (Section 3.2).
- `S1` linear slider units render both barrel (`0.20 m`, `r_o=0.025 m`) and rod (`0.19 m`, `r=0.012 m`) anchored to their respective host rigid bodies.

### 2.4 Course Data (`@forge-arena/render/course-data`) & `CourseSceneView` (`packages/render/src/course/course-renderer.ts`)

Both authoritative simulation and Three.js rendering consume the exact same deterministic `CourseData` source (Section 8.2).

```ts
// packages/render/src/course/course-data.ts (subpath: @forge-arena/render/course-data)
export const COURSE_DATA_VERSION = '1.0' as const;
export type CourseDataVersion = typeof COURSE_DATA_VERSION;

export type CourseKind = 'practice' | 'competition' | 'lab';
export type CompetitionCourseKind = 'hill' | 'step' | 'grip' | 'offset' | 'mixed';
export type LabCourseId = 'lab-flat' | 'lab-hill' | 'lab-contact-step' | 'lab-endurance';
export type TerrainMaterialId = 'asphalt' | 'rock' | 'gravel' | 'wet';

export const TERRAIN_MATERIAL_FRICTION: Readonly<Record<TerrainMaterialId, number>>;
export const COURSE_RESTITUTION = 0.05 as const;
export const STANDARD_COURSE_LENGTH_M = 40 as const;
export const STANDARD_COURSE_RUNOUT_M = 44 as const;
export const STANDARD_COURSE_WIDTH_M = 4 as const;
export const STANDARD_COURSE_WIDTH_HALF_M = 2 as const;
export const STANDARD_COURSE_START_S_M = 2 as const;
export const STANDARD_TERRAIN_SAMPLE_STEP_MM = 50 as const;
export const STANDARD_TERRAIN_SAMPLE_COUNT = 881 as const;
export const STANDARD_TRANSITION_HALF_WIDTH_M = 0.5 as const;
export const STANDARD_OOB_TOL_M = 0.01 as const;
export const STANDARD_FALL_Y_M = -2 as const;
export const STANDARD_OOB_MAX_TICKS = 120 as const;
export const STANDARD_GATE_DISTANCES_M: readonly number[]; // [4, 10, 14, 20, 28, 36, 40]
export const CONVEX_FRUSTUM_TRIANGLES: readonly (readonly [number, number, number])[];
export const COMPETITION_COURSE_RANGES: Readonly<Record<CompetitionCourseKind, unknown>>;

export interface CourseStartPose {
  readonly sM: number;
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
}

export interface TerrainMaterialZone {
  readonly startM: number;
  readonly endM: number;
  readonly startSampleIndex: number;
  readonly endSampleIndex: number;
  readonly material: TerrainMaterialId;
  readonly friction: number;
}

export interface TerrainTriangle {
  readonly indices: readonly [number, number, number];
  readonly material: TerrainMaterialId;
}

export interface CourseTerrain {
  readonly sampleStepMm: number;
  readonly sampleCount: number;
  readonly heightsMm: readonly number[];
  readonly materialZones: readonly TerrainMaterialZone[];
  readonly vertices: readonly ReadonlyVec3[];
  readonly triangles: readonly TerrainTriangle[];
}

export interface CourseBoxObstacle {
  readonly id: string;
  readonly type: 'box';
  readonly xM: number;
  readonly sM: number;
  readonly widthM: number;
  readonly depthM: number;
  readonly heightM: number;
  readonly groundYM: number;
  readonly center: ReadonlyVec3;
  readonly size: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
  readonly material: TerrainMaterialId;
  readonly friction: number;
}

export interface CourseConvexObstacle {
  readonly id: string;
  readonly type: 'convex';
  readonly xM: number;
  readonly sM: number;
  readonly widthM: number;
  readonly depthM: number;
  readonly heightM: number;
  readonly groundYM: number;
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
  readonly vertices: readonly ReadonlyVec3[];
  readonly triangles: readonly (readonly [number, number, number])[];
  readonly material: TerrainMaterialId;
  readonly friction: number;
}

export type CourseObstacle = CourseBoxObstacle | CourseConvexObstacle;

export interface CourseGate {
  readonly index: number;
  readonly id: string;
  readonly sM: number;
  readonly center: ReadonlyVec3;
  readonly normal: ReadonlyVec3;
  readonly widthM: number;
  readonly minHeightM: number;
  readonly maxHeightM: number | null;
  readonly isGoal: boolean;
}

export interface CourseLimits {
  readonly widthHalfM: number;
  readonly oobTolM: number;
  readonly fallY: number;
  readonly oobMaxAccumulatedTicks: number;
}

export interface CourseData {
  readonly version: CourseDataVersion;
  readonly id: string;
  readonly name: string;
  readonly kind: CourseKind;
  readonly lengthM: number;
  readonly runoutM: number;
  readonly widthM: number;
  readonly seed: number | null;
  readonly startPose: CourseStartPose;
  readonly terrain: CourseTerrain;
  readonly obstacles: readonly CourseObstacle[];
  readonly gates: readonly CourseGate[];
  readonly limits: CourseLimits;
}

export function roundHalfAwayFromZero(value: number): number;
export function roundDivHalfAwayFromZero(numerator: number, denominator: number): number;
export function evaluateHillProfileM(sM: number, plateauHeightM: number): number;
export function generatePracticeCourse(): CourseData;
export function generateLabCourse(labId: LabCourseId): CourseData;
export function generateCompetitionCourse(courseKind: CompetitionCourseKind, seed: number): CourseData;
export function sampleCourseTerrainHeight(course: CourseData, s: number): number;
export function computeCourseHash(course: CourseData): string;
```

```ts
// packages/render/src/course/course-renderer.ts
export interface CourseSceneOptions {
  readonly maxChunkLengthM?: number;
  readonly showFallPlane?: boolean;
  readonly disableProceduralTextures?: boolean;
}

export interface CourseSceneStats {
  readonly chunkCount: number;
  readonly obstacleCount: number;
  readonly gateCount: number;
  readonly triangleCount: number;
}

export class CourseSceneView {
  public readonly group: THREE.Group;
  public readonly course: CourseData;

  constructor(course: CourseData, options?: CourseSceneOptions);

  public highlightGate(gateIndex: number): void;
  public setFallPlaneVisible(visible: boolean): void;
  public getStats(): CourseSceneStats;
  public dispose(): void;
}
```

### 2.5 `CameraController` (`packages/render/src/camera/camera-controller.ts`)

Read-only spectator camera controller supporting desktop mouse/keyboard and mobile touch gestures (Section 11).

```ts
export type CameraMode = 'orbit' | 'chase' | 'side' | 'top' | 'free';

export type Vec3Tuple = readonly [number, number, number];

export type Vec3Like =
  | Vec3Tuple
  | { readonly x: number; readonly y: number; readonly z: number };

export interface CameraControllerOptions {
  fov?: number;
  near?: number;
  far?: number;
  initialMode?: CameraMode;
  minDistance?: number;
  maxDistance?: number;
  minPolarAngle?: number;
  maxPolarAngle?: number;
  dampingFactor?: number;
  reducedMotion?: boolean;
  onPick?: (ndcX: number, ndcY: number) => void;
  onModeChange?: (mode: CameraMode) => void;
  camera?: THREE.PerspectiveCamera;
}

export class CameraController {
  constructor(
    camera: THREE.PerspectiveCamera,
    canvas: HTMLCanvasElement,
    options?: CameraControllerOptions,
  );
  constructor(canvas: HTMLCanvasElement, options?: CameraControllerOptions);

  public getCamera(): THREE.PerspectiveCamera;
  public setFollowTarget(pos: Vec3Like, forward?: Vec3Like): void;
  public clearFollowTarget(): void;
  public setMode(mode: CameraMode): void;
  public getMode(): CameraMode;
  public setOrbitPreset(preset: 'orbit' | 'front' | 'iso'): void;
  public setReducedMotion(enabled: boolean): void;
  public isReducedMotion(): boolean;
  public resize(width: number, height: number): void;
  public resetView(boundsRadius?: number, center?: [number, number, number]): void;
  public pickPart(ndcX: number, ndcY: number, pickables: THREE.Object3D[]): string | null;
  public update(dtSeconds: number): void;
  public dispose(): void;
}
```

**Gesture & Accessibility Contract (Section 11):**
- 1-finger drag = orbit, 2-finger drag = pan, 2-finger pinch = zoom, short tap (`< 6px`, `< 300ms`) = `onPick(ndcX, ndcY)`, Reset button / `R` key = `resetView()`.
- Keyboard: Arrow keys / `WASD` orbit/pan, `+`/`-` zoom, `1`–`5` camera modes, `R` reset.
- Canvas sets `touch-action: none` to separate 3D orbit from page/sheet scrolling cleanly.

### 2.6 `SnapshotInterpolator` (`packages/render/src/interpolation/snapshot-interpolator.ts`, subpath `@forge-arena/render/interpolation`)

Implements the exact Section 10.4 & CF13 30 Hz-to-60/120 FPS interpolation contract, including continuous hinge twist reconstruction via tree traversal and strict 4-buffer ownership recycling.

```ts
export const RENDER_DELAY_TICKS = 4 as const;
export const MAX_INTERPOLATION_GAP_TICKS = 12 as const;
export const QUAT_NLERP_DOT_THRESHOLD = 0.9995 as const;
export const POSE_FLOATS_PER_BODY = 7 as const;
export const POSE_BYTES_PER_BODY = 28 as const;
export const ANGLE_BYTES_PER_JOINT = 8 as const;

export interface RigidTransform {
  readonly p: ReadonlyVec3;
  readonly q: ReadonlyQuat;
}

export type KinematicJointKind = 'root' | 'continuous_hinge' | 'limited_hinge' | 'slider';

export interface ContinuousHingeTreeNode {
  readonly bodyIndex: number;
  readonly parentBodyIndex: number;
  readonly jointKind: KinematicJointKind;
  readonly jointId: string | null;
  readonly continuousJointIndex: number;
  readonly directionSign: 1 | -1;
  readonly frameParent: RigidTransform;
  readonly frameChild: RigidTransform;
}

export interface SnapshotBufferRef {
  readonly workerEpoch: number;
  readonly runId: string;
  readonly poolGeneration: number;
  readonly bufferId: number;
  readonly byteLength: number;
  readonly buffer: ArrayBuffer;
}

export interface IncomingSnapshot {
  readonly workerEpoch: number;
  readonly runId: string;
  readonly poolGeneration: number;
  readonly bufferId: number;
  readonly tick: number;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly buffer: ArrayBuffer;
}

export type SnapshotPushReason =
  | 'ACCEPTED'
  | 'RESET_FIRST'
  | 'RESET_RUN_CHANGE'
  | 'RESET_LAYOUT_CHANGE'
  | 'RESET_LARGE_GAP'
  | 'REJECTED_DISPOSED'
  | 'REJECTED_STALE_RUN'
  | 'REJECTED_STALE_TICK'
  | 'REJECTED_INVALID_BUFFER';

export interface SnapshotPushResult {
  readonly accepted: boolean;
  readonly resetHistory: boolean;
  readonly reason: SnapshotPushReason;
}

export interface InterpolatedFrame {
  readonly runId: string;
  readonly renderTick: number;
  readonly tickA: number;
  readonly tickB: number;
  readonly alpha: number;
  readonly snapped: boolean;
  readonly bodyCount: number;
  readonly continuousJointCount: number;
  readonly poses: Float32Array;
  readonly continuousJointAngles: Float64Array;
}

export interface SnapshotInterpolatorOptions {
  readonly onRecycle?: (ref: SnapshotBufferRef) => void;
  readonly renderDelayTicks?: number;
  readonly maxGapTicks?: number;
  readonly kinematicTree?: readonly ContinuousHingeTreeNode[];
  readonly expectedRunId?: string | null;
}

export function align8Bytes(bytes: number): number;
export function expectedSnapshotByteLength(bodyCount: number, continuousJointCount: number): number;
export function slerpShortestQuat(a: ReadonlyQuat, b: ReadonlyQuat, alpha: number): Quat;
export function rotXTransform(thetaRad: number): RigidTransform;
export function mulTransform(a: RigidTransform, b: RigidTransform): RigidTransform;
export function invTransform(t: RigidTransform): RigidTransform;
export function lerpSlerpTransform(a: RigidTransform, b: RigidTransform, alpha: number): RigidTransform;
export function buildLocalJointFrame(anchor: ReadonlyVec3, axis: ReadonlyVec3): RigidTransform;
export function buildContinuousHingeTree(ir: MachineIR): ContinuousHingeTreeNode[];

export class SnapshotInterpolator {
  constructor(options?: SnapshotInterpolatorOptions);

  public setKinematicTree(tree: readonly ContinuousHingeTreeNode[]): void;
  public setExpectedRunId(runId: string | null): void;
  public get latestTick(): number | null;
  public get oldestTick(): number | null;
  public get heldBufferCount(): number;
  public get currentRunId(): string | null;
  public get isDisposed(): boolean;
  public pushSnapshot(incoming: IncomingSnapshot): SnapshotPushResult;
  public getDefaultRenderTick(): number | null;
  public advanceRenderTick(dtSeconds: number, simHz?: number): number | null;
  public interpolate(
    renderTick?: number,
    outPoses?: Float32Array,
    outAngles?: Float64Array,
  ): InterpolatedFrame | null;
  public seek(): void;
  public resetHistory(): void;
  public dispose(): void;
}
```

### 2.7 Replay v2 Codec (`packages/render/src/interpolation/replay-v2.ts`, subpath `@forge-arena/render/interpolation`)

Implements Section 9.2 & CF10 binary replay encoding, chunked decoding, IEEE 802.3 CRC32 & SHA-256 verification, seek table validation, and 32 MiB hard-cap truncation via pure exported functions and `ReplayV2ValidationError`.

```ts
export const REPLAY_V2_MAGIC_BYTES: Uint8Array;        // ASCII "FRGRPL2\0" (8 bytes)
export const REPLAY_V2_FOOTER_MAGIC_BYTES: Uint8Array; // ASCII "FRGEND2\0" (8 bytes)
export const REPLAY_V2_VERSION = 2 as const;
export const REPLAY_V2_MAX_BYTES = 33_554_432 as const; // 32 MiB hard cap
export const REPLAY_V2_MAX_SNAPSHOTS_PER_CHUNK = 60 as const;
export const REPLAY_V2_COMPRESSION_NONE = 0 as const;
export const REPLAY_V2_HEADER_PREFIX_BYTES = 16 as const;
export const REPLAY_V2_SEEK_ENTRY_BYTES = 28 as const;
export const REPLAY_V2_FOOTER_BYTES = 16 as const;
export const REPLAY_V2_CHUNK_HEADER_BYTES = 8 as const;
export const REPLAY_V2_SNAPSHOT_HEADER_BYTES = 8 as const;
export const REPLAY_V2_FLAG_KEYFRAME = 1 as const;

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
  readonly poses: Float32Array;
  readonly continuousJointAngles: Float64Array;
}

export interface ReplayV2EncodeInput {
  readonly metadata: Omit<ReplayV2Metadata, 'formatVersion' | 'truncated' | 'lastTick' | 'totalSnapshots'>;
  readonly snapshots: readonly ReplayV2SnapshotInput[];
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
  constructor(code: ReplayV2ErrorCode, message: string);
}

export function computeCrc32(bytes: Uint8Array, offset?: number, length?: number): number;
export function computeReplaySnapshotRecordBytes(bodyCount: number, continuousJointCount: number): number;
export function encodeReplayV2(input: ReplayV2EncodeInput): EncodedReplayV2;
export function decodeReplayV2(bytes: Uint8Array): DecodedReplayV2;
```

### 2.8 `RenderPerfMonitor` (`packages/render/src/engine/perf-monitor.ts`)

Tracks frame timing and renderer telemetry per Sections 10.1 & 10.3 with strict honesty rules: if `EXT_disjoint_timer_query_webgl2` is unavailable, `gpuTimeMs` and `gpuTimeStatsMs` MUST be `null` (NEVER populated from CPU frame time).

```ts
export interface PercentileStats {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly mean: number;
  readonly max: number;
}

export interface GpuTrackedAssetsSnapshot {
  readonly geometries: number;
  readonly textures: number;
}

export interface PerfBudgetTargets {
  readonly representativeDrawCallsMax: number;
  readonly absoluteDrawCallsMax: number;
  readonly representativeTrianglesMax: number;
  readonly absoluteTrianglesMax: number;
  readonly representativeFrameIntervalP95Ms: number;
  readonly maxMachineFrameIntervalP95Ms: number;
}

export const PERF_BUDGET_TARGETS: PerfBudgetTargets;

export type BudgetTierStatus = 'within-representative' | 'within-max' | 'over-budget';

export interface PerfBudgetStatus {
  readonly drawCalls: BudgetTierStatus;
  readonly triangles: BudgetTierStatus;
  readonly frameIntervalP95: BudgetTierStatus;
  readonly withinRepresentativeBudget: boolean;
  readonly withinMaxBudget: boolean;
}

export interface RenderPerfSnapshot {
  readonly sampleCount: number;
  readonly frameIntervalMs: PercentileStats;
  readonly cpuRenderMs: PercentileStats;
  readonly estimatedFps: number;
  readonly drawCalls: number;
  readonly triangles: number;
  readonly gpuAssets: GpuTrackedAssetsSnapshot;
  readonly jsHeapUsedBytes: number | null;
  readonly jsHeapApiAvailable: boolean;
  readonly gpuTimerAvailable: boolean;
  readonly gpuTimeMs: number | null;
  readonly gpuTimeStatsMs: PercentileStats | null;
  readonly budget: PerfBudgetStatus;
}

export interface RenderPerfMonitorOptions {
  readonly windowSize?: number;
  readonly maxPendingGpuQueries?: number;
}

export interface ManualFrameSample {
  readonly frameIntervalMs?: number;
  readonly cpuRenderMs: number;
  readonly drawCalls?: number;
  readonly triangles?: number;
  readonly geometries?: number;
  readonly textures?: number;
  readonly gpuTimeMs?: number | null;
}

export function computePercentiles(samples: readonly number[]): PercentileStats;
export function evaluatePerfBudget(
  drawCalls: number,
  triangles: number,
  frameIntervalP95Ms: number,
  targets?: PerfBudgetTargets,
): PerfBudgetStatus;
export function readJsHeapUsedBytes(): number | null;

export class RenderPerfMonitor {
  constructor(options?: RenderPerfMonitorOptions);

  attachRenderer(renderer: THREE.WebGLRenderer): void;
  detachRenderer(): void;
  beginFrame(nowMs?: number, renderStartMs?: number): void;
  endFrame(renderer?: THREE.WebGLRenderer, nowMs?: number, explicitCpuRenderMs?: number): void;
  recordFrameSample(sample: ManualFrameSample): void;
  notifyPause(): void;
  shouldEmitHud(nowMs: number, hz?: number): boolean;
  isGpuTimerAvailable(): boolean;
  getSnapshot(): RenderPerfSnapshot;
  reset(): void;
  dispose(): void;
}
```

---

## 3. `SimRuntimePort` Isolation Boundary for P2/P3

P4/P5 runs against a strict TypeScript port (`SimRuntimePort`) so the 3D viewer, telemetry charts, replay player, LAB manual controls, ARENA comparator, and RANKING screens are 100% decoupled from whether P2/P3 authoritative physics is wired in yet.

### 3.1 Authoritative Port Interface (`apps/web/src/sim-bridge/sim-runtime-port.ts`)

```ts
export type SimRuntimeMode = 'TYPED_FIXTURE_ISOLATED' | 'LIVE_P2P3_WORKER';

export type P2P3IntegrationGate = 'NOT_RUN' | 'PASS' | 'FAIL';

export type SimCourseId =
  | 'practice-01'
  | LabCourseId
  | CompetitionCourseKind
  | (string & {});

export type SimRunMode =
  | 'practice'
  | 'arena'
  | 'lab-flat'
  | 'lab-hill'
  | 'lab-contact-step'
  | 'lab-endurance'
  | 'lab-manual';

export type SimStopReason =
  | 'FINISHED'
  | 'TIME_LIMIT'
  | 'OUT_OF_BOUNDS'
  | 'ENVELOPE_LIMIT'
  | 'INVALID_DESIGN'
  | 'SIM_NUMERICAL_FAILURE'
  | 'VM_ERROR'
  | 'HOST_ABORT';

export type SimRunEventKind =
  | 'gate'
  | 'stall'
  | 'rollover'
  | 'airborne'
  | 'landing'
  | 'finish'
  | 'oob';

export interface SimRunEvent {
  readonly tick: number;
  readonly timeS: number;
  readonly kind: SimRunEventKind;
  readonly message: string;
  readonly progress: number;
  readonly details?: Readonly<Record<string, number | string | boolean | null>>;
}

export interface TelemetrySample {
  readonly tick: number;
  readonly progress: number;
  readonly speedMps: number;
  readonly bodyUpDot: number;
  readonly batterySoc: number;
  readonly batteryPowerW: number;
  readonly motorCurrentA: number;
  readonly motorTorqueNm: number;
  readonly airborneS: number;
  readonly landingRelVelMps: number | null;
  readonly landingImpulseNs: number | null;
  readonly solverTrials: number;
  readonly contactCount: number;
}

export interface SimScoreBreakdown {
  readonly progressPoints: number;
  readonly speedPoints: number;
  readonly energyPoints: number;
  readonly costPoints: number;
  readonly score: number;
  readonly tRefS: number;
  readonly eRefJ: number;
  readonly cMaxCr: number;
}

/** Section 9.1 exact JSON result schema + runtime provenance tags. */
export interface SimRunResult {
  readonly resultVersion: '1.2';
  readonly runId: string;
  readonly rawMachineHash: string;
  readonly machineHash: string;
  readonly physicsHash: string;
  readonly simCoreHash: string;
  readonly replayHash: string | null;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly courseHash: string;
  readonly dtNumerator: number;
  readonly dtDenominator: number;
  readonly ticks: number;
  readonly reason: SimStopReason;
  readonly progress: number;
  readonly energyJ: number;
  readonly massKg: number;
  readonly costCr: number;
  /** Numeric score for normal competition/practice runs; null for LAB modes and abnormal stops. */
  readonly score: number | null;
  readonly stateDigest: string;
  readonly verified: false;
  readonly runtimeMode: SimRuntimeMode;
  readonly p2p3IntegrationGate: P2P3IntegrationGate;
  readonly scoreBreakdown?: SimScoreBreakdown;
  readonly replayTruncated?: boolean;
}

export interface ManualActuatorChannelCommand {
  readonly command: number;
  readonly brake: boolean;
}

export interface ManualActuatorInput {
  readonly drives?: Readonly<Record<string, number>>;
  readonly brakes?: Readonly<Record<string, boolean | number>>;
  readonly channels?: Readonly<Record<string, ManualActuatorChannelCommand>>;
}

export interface SimRunRequest {
  readonly runId: string;
  readonly machineIr: MachineIR;
  readonly hashes: MachineHashes;
  readonly courseId: SimCourseId;
  readonly mode: SimRunMode;
  readonly courseSeed?: number;
  readonly rulesetHash?: string;
  readonly catalogHash?: string;
  readonly courseHash?: string;
  readonly durationS?: number;
  readonly realtimePace?: boolean;
  readonly playbackSpeed?: number;
  readonly headless?: boolean;
  readonly recordReplay?: boolean;
  readonly manualInputProvider?: () => ManualActuatorInput;
  readonly manualControls?: Readonly<Record<string, ManualActuatorChannelCommand>>;
}

export interface SimRunError {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface SimRunCallbacks {
  readonly onSnapshot?: (snapshot: IncomingSnapshot) => void;
  readonly onTelemetry?: (sample: TelemetrySample) => void;
  readonly onEvent?: (event: SimRunEvent) => void;
  readonly onComplete?: (result: SimRunResult, replayBytes: Uint8Array | null) => void;
  readonly onError?: (error: SimRunError) => void;
}

export interface SimRunCompletion {
  readonly result: SimRunResult;
  readonly replayBytes: Uint8Array | null;
}

export interface SimRunHandle {
  readonly runId: string;
  readonly runtimeMode: SimRuntimeMode;
  readonly p2p3IntegrationGate: P2P3IntegrationGate;
  readonly finished: Promise<SimRunCompletion>;
  pause(): void;
  resume(): void;
  step(ticks?: number): void;
  abort(reason?: string): void;
  recycleBuffer(ref: SnapshotBufferRef): void;
  setManualInput?(input: ManualActuatorInput): void;
  setManualControl?(actuatorId: string, command: number, brake: boolean): void;
  getBufferPoolStats?(): BufferPoolStats;
}

export interface SimRuntimePort {
  readonly runtimeMode: SimRuntimeMode;
  readonly p2p3IntegrationGate: P2P3IntegrationGate;
  runMachine(req: SimRunRequest, callbacks: SimRunCallbacks): SimRunHandle;
  parseReplay(bytes: Uint8Array): DecodedReplayV2;
}

export const SECTION_83_DEFAULT_T_REF_S = 6 as const;
export const SECTION_83_DEFAULT_E_REF_J = 3500 as const;
export const SECTION_83_DEFAULT_C_MAX_CR = 1000 as const;

export interface Section83ScoreInput {
  readonly progress: number;
  readonly finished: boolean;
  readonly finishTimeS: number;
  readonly energyJ: number;
  readonly costCr: number;
  readonly tRefS?: number;
  readonly eRefJ?: number;
  readonly cMaxCr?: number;
}

export function computeSection83Score(input: Section83ScoreInput): SimScoreBreakdown;
```

### 3.2 `TypedP2P3FixtureAdapter` (`apps/web/src/sim-bridge/p2p3-fixture-adapter.ts`)

```ts
export class TypedP2P3FixtureAdapter implements SimRuntimePort {
  public readonly runtimeMode: SimRuntimeMode = 'TYPED_FIXTURE_ISOLATED';
  public readonly p2p3IntegrationGate: P2P3IntegrationGate = 'NOT_RUN';

  public parseReplay(bytes: Uint8Array): DecodedReplayV2;
  public runMachine(req: SimRunRequest, callbacks: SimRunCallbacks): SimRunHandle;
}

export function createTypedP2P3FixtureAdapter(): TypedP2P3FixtureAdapter;
```

- **Behavior:**
  - Uses real P1 validation (`@forge-arena/protocol` + `@forge-arena/catalog` + `@forge-arena/assembly`) for all machine mass, inertia, cost, bounds, and hashes.
  - Consumes the normative Section 8.2 `CourseData` generators from `@forge-arena/render/course-data` (`practice-01`, `lab-flat`, `lab-hill`, `lab-contact-step`, `lab-endurance`, and competition courses `hill`/`step`/`grip`/`offset`/`mixed`).
  - Exercises the exact Section 10.4 `TransferableBufferPool` 4-buffer lifecycle (`FREE -> WORKER_FILL -> MAIN_OWNED -> FREE`, `align8(bodyCount * 28) + continuousJointCount * 8`), emitting 30 Hz `IncomingSnapshot` buffers, `TelemetrySample` streams, `ReplayV2` binaries (`encodeReplayV2` / `decodeReplayV2`), and `SimRunResult` (`score: null` for all LAB modes and abnormal stops, unfinished progress capped at `1 - 1e-9`, Section 4 `C1 = 2 W` computer draw).
  - **Honesty contract:** NEVER claims to run live P2/P3 Rapier vehicle/motor physics, NEVER marks `p2p3IntegrationGate` as `'PASS'`, and always tags results with `verified: false`, `runtimeMode: 'TYPED_FIXTURE_ISOLATED'`, `p2p3IntegrationGate: 'NOT_RUN'`.

### 3.3 Exact Drop-In Integration Point for the P2/P3 Team

To connect authoritative P2/P3 simulation (`@forge-arena/sim-core`, `@forge-arena/tracks`, `@forge-arena/replay`, `@forge-arena/telemetry`):
1. Implement a worker-backed adapter `implements SimRuntimePort` in `apps/web/src/sim-bridge/` with `runtimeMode: 'LIVE_P2P3_WORKER'` and `p2p3IntegrationGate: 'PASS'` (after P2/P3 gates PH01–PH28 & CF01–CF14 pass).
2. Wire the adapter to `apps/web-worker/src/worker.ts` using the Section 10.4 message union (`load`, `start`, `pause`, `resume`, `step`, `abort`, `recycleBuffer` / `snapshot`, `telemetry`, `result`, `error`).
3. Swap `createTypedP2P3FixtureAdapter()` in `apps/web/src/p4p5-bootstrap.ts`. Zero changes required in `@forge-arena/render`, views, charts, replay player, or SPEC kit.

---

## 4. Worker Protocol, P0/P1 Compatibility & `window.__FORGE_P4P5_API__`

### 4.1 `apps/web-worker/src/protocol.ts` Invariants

P4/P5 preserves 100% backward compatibility with the existing P0/P1 worker protocol:
- `PROTOCOL_VERSION = '1.0'`
- `MessageEnvelope`: `{ protocolVersion, workerEpoch, runId, requestId? }`
- `TransferableBufferPool`: `POOL_BUFFER_COUNT = 4`, `POSE_BYTES_PER_BODY = 28`, `ANGLE_BYTES_PER_JOINT = 8`, `align8()`, `computeSnapshotByteLength()`, `createSnapshotViews()`, `FREE -> WORKER_FILL -> MAIN_OWNED -> FREE` ownership state machine.
- Existing `MainToWorkerMessage` variants: `init`, `validate`, `bench`, `abort`, `dispose`, `recycleBuffer`.
- Existing `WorkerToMainMessage` variants: `ready`, `validation`, `progress`, `benchResult`, `snapshot`, `error`, `disposed`.

### 4.2 Browser Window Globals & `/` Landing Contract

P0 (`tests/e2e/run-browser-p0.mjs`) and P1 (`tests/e2e/run-browser-p1.mjs`) E2E suites load `/` directly and assert all of the following. P4/P5 preserves every single one without weakening or altering those tests:
- `window.__FORGE_P0_REPORT__`
- `window.__FORGE_P0_STATE__` (`ready`, `running`, `status`, `workerEpoch`, `runId`, `rapierVersion`, `lastError`, `snapshotsReceived`, `snapshotsRecycled`)
- `window.__FORGE_RUN_P0__`
- `window.__FORGE_P1_API__` (`validate`, `validateAndProbeVm`, `getGuardStats`, `checkGuardResponse`, `getEpoch`, `restartWorker`, `catalogHash`)
- All P0 DOM element IDs (`#worker-status-badge`, `#overall-status-badge`, `#btn-run-p0`, `#btn-abort-p0`, `#btn-download-json`, `#btn-restart-worker`, `#gates-tbody`, etc.) remain present and functional on `/`.
- **Zero-canvas initial `/` rule:** `document.querySelectorAll('canvas').length === 0` on initial `/` load (and P0/P1 bench console view). WebGL2 `<canvas>` is mounted ONLY when the user navigates to a 3D route (`#garage`, `#lab`, `#arena`).

### 4.3 `window.__FORGE_P4P5_API__` (`apps/web/src/p4p5-bootstrap.ts`)

Exposed on `window.__FORGE_P4P5_API__` by `initP4P5App(bridge)` for deterministic Playwright E2E inspection and leak/gate verification:

```ts
// apps/web/src/p4p5-bootstrap.ts
export interface P4P5WorkerValidateBridge {
  validateViaWorker(rawJson: string): Promise<GarageValidationResult>;
}

export interface ForgeP4P5PublicApi {
  getRoute(): AppRoute;
  navigate(route: AppRoute): void;
  getViewportLeakStats(): ViewportLeakStats;
  getRuntimeStatus(): {
    readonly runtimeMode: SimRuntimeMode;
    readonly p2p3IntegrationGate: P2P3IntegrationGate;
    readonly realDeviceIosGate: 'NOT_RUN';
    readonly realDeviceAndroidGate: 'NOT_RUN';
  };
  getStoreState(): ReturnType<AppStore['getState']>;
}

export function initP4P5App(bridge: P4P5WorkerValidateBridge): void;
export function adaptWorkerValidationOutcome(outcome: unknown): GarageValidationResult;
```

Referenced return types (`apps/web/src/viewport-loader.ts` & `apps/web/src/state/app-store.ts`):

```ts
// apps/web/src/viewport-loader.ts
export interface ViewportLeakStats {
  mountCount: number;
  disposeCount: number;
  activeViewports: number;
  lastDisposeMemory: {
    geometries: number;
    textures: number;
    programs: number;
  } | null;
  lastPerfSnapshot: {
    estimatedFps: number;
    frameIntervalP95Ms: number;
    cpuRenderP95Ms: number;
    drawCalls: number;
    triangles: number;
    gpuTimerAvailable: boolean;
    gpuTimeMs: number | null;
    jsHeapUsedBytes: number | null;
    geometries: number;
    textures: number;
  } | null;
  contextLostCount: number;
  contextRestoredCount: number;
}

export interface ArenaViewportController {
  setMachine(ir: MachineIR | null): void;
  setCourse(courseId: string, seed?: number): void;
  setCameraMode(mode: ArenaCameraMode): void;
  setQualityPreset(preset: GarageQualityPreset): void;
  updatePlaybackFrame(
    tick: number,
    timeS: number,
    ghosts: readonly ArenaGhostOverlaySpec[],
  ): void;
  dispose(): void;
}

// apps/web/src/state/app-store.ts
export type AppRoute =
  | 'home'
  | 'garage'
  | 'lab'
  | 'arena'
  | 'analysis'
  | 'ranking'
  | 'spec';

export interface AppState {
  readonly activeRoute: AppRoute;
  readonly qualityPreset: QualityPreset;
  readonly currentMachine: CurrentMachineState;
  readonly runs: readonly StoredRunRecord[];
  readonly replays: Readonly<Record<string, StoredReplayRecord>>;
  readonly selectedRunId: string | null;
  readonly activeRulesetHash: string;
  readonly activeCatalogHash: string;
  readonly activeEngineHash: string;
  readonly activeSimCoreHash: string;
  readonly persistenceBackend: 'indexeddb' | 'localstorage' | 'memory';
  readonly lastPersistenceError: string | null;
}
```

---

## 5. Shared Bridge Patch Boundary

To keep merges clean and prevent regressions in P0/P1, file ownership is strictly partitioned. The exact 10 modified shared files verified via `git diff --stat` are listed below:

| Boundary Tier | Files | Modification Policy |
|---|---|---|
| **Immutable P0/P1 Core** | `packages/{math,protocol,catalog,assembly,controller-vm,physics-rapier,physics-probes}/**`, `apps/web-worker/src/{p0-browser-suite,p1-validate-handler,protocol,worker}.ts`, `rulesets/p0-physics-config.json`, `docs/p0/**`, `docs/p1/**`, `tests/e2e/run-browser-p0.mjs`, `tests/e2e/run-browser-p1.mjs` | **DO NOT MODIFY.** Zero edits allowed. |
| **Minimal Shared Bridge (Exact 10 Modified Files)** | 1. `apps/web/index.html`<br>2. `apps/web/package.json`<br>3. `apps/web/src/main.ts`<br>4. `apps/web/src/styles.css`<br>5. `apps/web/vite.config.ts`<br>6. `package-lock.json`<br>7. `package.json`<br>8. `tests/unit/architecture-deps.test.ts`<br>9. `tsconfig.json`<br>10. `vitest.config.ts` | **Minimal additive bridge only.** Must keep P0/P1 globals, DOM IDs, `canvasCount === 0` on `/`, and `< 250 KiB` gzip initial bundle. |
| **P4/P5-Owned Surface** | `packages/render/**`, `apps/web/src/{a11y,data,sim-bridge,state,ui,views}/**`, `apps/web/src/{p4p5-bootstrap,viewport-loader}.ts`, `apps/web/src/styles-p4p5.css`, `tests/unit/p4p5-*.test.ts`, `tests/conformance/cf10-*.test.ts`, `tests/conformance/cf13-*.test.ts`, `tests/conformance/cf14-*.test.ts`, `tests/e2e/{p4p5-e2e-helpers.mjs,run-browser-p4p5.mjs}`, `docs/p4p5/**` | **Full P4/P5 ownership.** Subject to 100-point independent review rubric. |
