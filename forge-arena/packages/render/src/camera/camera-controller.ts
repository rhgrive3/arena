/**
 * @forge-arena/render — Read-only 3D Camera Controller, Pointer/Touch/Keyboard Controls & Part Selection
 *
 * Strictly isolated from authoritative simulation and scoring (Spec v1.3 Section 1 & CF07):
 * - Reads follow pose `(position, forward)` via `setFollowTarget` without mutating inputs.
 * - Never emits state or timing back to physics, controller VM, or scoring.
 * - Enforces `touch-action: none` on the canvas element only (Spec v1.3 Section 11).
 * - Respects `prefers-reduced-motion` (instant camera transitions when `reducedMotion === true`).
 * - Cleans up all DOM/media listeners on `dispose()` for leak-free 20x reloads.
 */

import * as THREE from 'three';

export type CameraMode = 'orbit' | 'chase' | 'side' | 'top' | 'free';
export type OrbitPreset = 'orbit' | 'front' | 'iso';

export type Vec3Tuple = readonly [number, number, number];

export type Vec3Like =
  | Vec3Tuple
  | { readonly x: number; readonly y: number; readonly z: number };

export interface CameraControllerOptions {
  chasePolar?: number;
  /** Vertical field of view in degrees (used when creating a default camera). Default: 45. */
  fov?: number;
  /** Near clip plane in meters. Default: 0.05. */
  near?: number;
  /** Far clip plane in meters. Default: 300. */
  far?: number;
  /** Initial camera mode. Default: 'orbit'. */
  initialMode?: CameraMode;
  /** Minimum orbit distance in meters. Default: 0.35. */
  minDistance?: number;
  /** Maximum orbit distance in meters. Default: 60. */
  maxDistance?: number;
  /** Minimum polar angle in radians (> 0 to prevent gimbal flip). Default: 0.05. */
  minPolarAngle?: number;
  /** Maximum polar angle in radians (< PI to prevent gimbal flip). Default: Math.PI - 0.05. */
  maxPolarAngle?: number;
  /** Exponential damping rate (1/s) when reducedMotion is false. Default: 10. */
  dampingFactor?: number;
  /** Override reduced-motion behavior. Defaults to `prefers-reduced-motion: reduce`. */
  reducedMotion?: boolean;
  /** Callback invoked on short tap/click (< 6px movement, < 300ms) with NDC coordinates [-1, 1]. */
  onPick?: (ndcX: number, ndcY: number) => void;
  /** Callback invoked whenever the active camera mode changes. */
  onModeChange?: (mode: CameraMode) => void;
  /** Optional externally managed PerspectiveCamera instance. */
  camera?: THREE.PerspectiveCamera;
}

interface ActivePointer {
  pointerId: number;
  pointerType: string;
  button: number;
  shiftKey: boolean;
  clientX: number;
  clientY: number;
}

interface TapCandidate {
  pointerId: number;
  startX: number;
  startY: number;
  startTimeMs: number;
  maxMoveSq: number;
  multiTouchUsed: boolean;
}

const DEFAULT_MIN_DISTANCE = 0.35;
const DEFAULT_MAX_DISTANCE = 60;
const DEFAULT_MIN_POLAR = 0.05;
const DEFAULT_MAX_POLAR = Math.PI - 0.05;
const DEFAULT_DAMPING = 10;
const DEFAULT_FOV = 45;
const DEFAULT_NEAR = 0.05;
const DEFAULT_FAR = 300;

const TAP_MAX_DISTANCE_PX = 6;
const TAP_MAX_DISTANCE_SQ = TAP_MAX_DISTANCE_PX * TAP_MAX_DISTANCE_PX;
const TAP_MAX_DURATION_MS = 300;

const ORBIT_ROTATE_SPEED = 0.0065;
const WHEEL_ZOOM_SPEED = 0.0012;
const KEY_ORBIT_SPEED = 1.8; // rad/s
const KEY_PAN_SPEED = 1.4; // scaled by distance
const KEY_ZOOM_RATE = 1.6; // exp factor / s
const KEY_ZOOM_STEP = 0.85;

const DEFAULT_ORBIT_AZIMUTH = 0.65;
const DEFAULT_ORBIT_POLAR = 1.15;
const DEFAULT_CHASE_POLAR = 1.18;
const DEFAULT_SIDE_POLAR = 1.42;
const DEFAULT_TOP_POLAR = 0.06;

const MODE_KEYS: Readonly<Record<string, CameraMode>> = {
  '1': 'orbit',
  '2': 'chase',
  '3': 'side',
  '4': 'top',
  '5': 'free',
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Wraps an angle delta into (-PI, PI] for shortest-arc azimuth damping. */
function wrapAngleDelta(delta: number): number {
  let d = (delta + Math.PI) % (2 * Math.PI);
  if (d < 0) d += 2 * Math.PI;
  return d - Math.PI;
}

function readVec3Into(src: Vec3Like, out: THREE.Vector3): boolean {
  let x: number;
  let y: number;
  let z: number;
  if (Array.isArray(src)) {
    x = src[0];
    y = src[1];
    z = src[2];
  } else {
    const v = src as { readonly x: number; readonly y: number; readonly z: number };
    x = v.x;
    y = v.y;
    z = v.z;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return false;
  }
  out.set(x, y, z);
  return true;
}

function isPerspectiveCamera(value: unknown): value is THREE.PerspectiveCamera {
  return (
    value instanceof THREE.PerspectiveCamera ||
    (typeof value === 'object' &&
      value !== null &&
      'isPerspectiveCamera' in value &&
      (value as { isPerspectiveCamera?: unknown }).isPerspectiveCamera === true)
  );
}

export class CameraController {
  public readonly camera: THREE.PerspectiveCamera;
  private readonly canvas: HTMLCanvasElement;

  private readonly minDistance: number;
  private readonly maxDistance: number;
  private readonly minPolarAngle: number;
  private readonly maxPolarAngle: number;
  private readonly dampingFactor: number;

  private mode: CameraMode;
  private readonly chasePolar: number;
  private reducedMotion: boolean;
  private reducedMotionOverridden = false;
  private reducedMotionMediaQuery: MediaQueryList | null = null;

  private onPickCallback: ((ndcX: number, ndcY: number) => void) | undefined;
  private onModeChangeCallback: ((mode: CameraMode) => void) | undefined;

  // Spherical coordinates (current smoothed vs desired target)
  private currentAzimuth = DEFAULT_ORBIT_AZIMUTH;
  private currentPolar = DEFAULT_ORBIT_POLAR;
  private currentDistance = 6;

  private desiredAzimuth = DEFAULT_ORBIT_AZIMUTH;
  private desiredPolar = DEFAULT_ORBIT_POLAR;
  private desiredDistance = 6;

  // User orbit offsets applied in follow modes (chase/side/top)
  private followAzimuthOffset = 0;

  // Target tracking (strictly read-only copy of simulation pose)
  private readonly baseTarget = new THREE.Vector3(0, 0.5, 0);
  private readonly panOffset = new THREE.Vector3(0, 0, 0);
  private readonly freeTarget = new THREE.Vector3(0, 0.5, 0);
  private readonly followPosition = new THREE.Vector3(0, 0.5, 0);
  // Spec v1.3 Section 3.1: right-handed, +X right, +Y up, -Z forward
  private readonly followForward = new THREE.Vector3(0, 0, -1);
  private hasFollowTarget = false;

  private readonly currentTarget = new THREE.Vector3(0, 0.5, 0);
  private readonly desiredTarget = new THREE.Vector3(0, 0.5, 0);

  // Last resetView framing parameters (reused by 'R' key and resetView())
  private lastResetBoundsRadius = 1.5;
  private lastResetCenter: [number, number, number] = [0, 0.5, 0];

  // Pointer / touch / keyboard state
  private readonly activePointers = new Map<number, ActivePointer>();
  private tapCandidate: TapCandidate | null = null;
  private readonly pressedKeys = new Set<string>();

  // Saved canvas attributes to restore on dispose()
  private readonly previousTouchAction: string;
  private readonly modifiedTabIndex: boolean;
  private readonly previousTabIndex: number;

  // Reusable scratch objects (zero per-frame/per-pick allocations)
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndcVec = new THREE.Vector2();
  private readonly scratchForward = new THREE.Vector3();
  private readonly scratchRight = new THREE.Vector3();
  private readonly scratchUp = new THREE.Vector3();
  private readonly scratchPan = new THREE.Vector3();
  private readonly scratchOffset = new THREE.Vector3();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);

  private disposed = false;

  constructor(
    camera: THREE.PerspectiveCamera,
    canvas: HTMLCanvasElement,
    options?: CameraControllerOptions,
  );
  constructor(canvas: HTMLCanvasElement, options?: CameraControllerOptions);
  constructor(
    cameraOrCanvas: THREE.PerspectiveCamera | HTMLCanvasElement,
    canvasOrOptions?: HTMLCanvasElement | CameraControllerOptions,
    maybeOptions?: CameraControllerOptions,
  ) {
    let options: CameraControllerOptions;
    if (isPerspectiveCamera(cameraOrCanvas)) {
      this.camera = cameraOrCanvas;
      this.canvas = canvasOrOptions as HTMLCanvasElement;
      options = maybeOptions ?? {};
    } else {
      this.canvas = cameraOrCanvas;
      options = (canvasOrOptions as CameraControllerOptions | undefined) ?? {};
      const width = this.canvas.clientWidth || this.canvas.width || 16;
      const height = this.canvas.clientHeight || this.canvas.height || 9;
      const aspect = height > 0 ? width / height : 16 / 9;
      this.camera =
        options.camera ??
        new THREE.PerspectiveCamera(
          options.fov ?? DEFAULT_FOV,
          aspect,
          options.near ?? DEFAULT_NEAR,
          options.far ?? DEFAULT_FAR,
        );
    }

    this.minDistance = Math.max(0.05, options.minDistance ?? DEFAULT_MIN_DISTANCE);
    this.maxDistance = Math.max(this.minDistance, options.maxDistance ?? DEFAULT_MAX_DISTANCE);
    this.minPolarAngle = clamp(options.minPolarAngle ?? DEFAULT_MIN_POLAR, 0.01, Math.PI * 0.49);
    this.maxPolarAngle = clamp(
      options.maxPolarAngle ?? DEFAULT_MAX_POLAR,
      this.minPolarAngle + 0.01,
      Math.PI - 0.01,
    );
    this.dampingFactor = Math.max(0.1, options.dampingFactor ?? DEFAULT_DAMPING);
    this.chasePolar = options.chasePolar ?? DEFAULT_CHASE_POLAR;
    this.mode = options.initialMode ?? 'orbit';
    this.onPickCallback = options.onPick;
    this.onModeChangeCallback = options.onModeChange;

    if (typeof options.reducedMotion === 'boolean') {
      this.reducedMotion = options.reducedMotion;
      this.reducedMotionOverridden = true;
    } else {
      this.reducedMotion = this.detectReducedMotion();
    }

    // Isolate canvas touch gestures from surrounding page scroll (Spec v1.3 Section 11)
    this.previousTouchAction = this.canvas.style.touchAction;
    this.canvas.style.touchAction = 'none';

    // Ensure canvas can receive keyboard focus when clicked/tapped
    this.previousTabIndex = this.canvas.tabIndex;
    if (this.canvas.tabIndex < 0) {
      this.canvas.tabIndex = 0;
      this.modifiedTabIndex = true;
    } else {
      this.modifiedTabIndex = false;
    }

    this.attachListeners();
    this.resetView(this.lastResetBoundsRadius, this.lastResetCenter);
    this.snapToDesired();
  }

  /** Returns the managed Three.js PerspectiveCamera. */
  public getCamera(): THREE.PerspectiveCamera {
    return this.camera;
  }

  /**
   * Updates the read-only follow target pose from the latest render snapshot.
   * Inputs are copied by value and never mutated; nothing is emitted back to simulation (CF07).
   */
  public setFollowTarget(pos: Vec3Like, forward?: Vec3Like): void {
    if (!readVec3Into(pos, this.followPosition)) {
      return;
    }
    this.hasFollowTarget = true;

    if (forward !== undefined) {
      if (readVec3Into(forward, this.scratchForward)) {
        const lenSq = this.scratchForward.lengthSq();
        if (lenSq > 1e-8) {
          this.followForward.copy(this.scratchForward).multiplyScalar(1 / Math.sqrt(lenSq));
        }
      }
    }
  }

  /** Clears the active follow target so orbit/follow modes anchor on the static base target. */
  public clearFollowTarget(): void {
    this.hasFollowTarget = false;
  }

  /** Switches the active camera mode. */
  public setMode(mode: CameraMode): void {
    if (this.mode === mode) {
      return;
    }
    const prevMode = this.mode;
    this.mode = mode;

    if (mode === 'free') {
      this.freeTarget.copy(this.currentTarget);
      this.desiredAzimuth = this.currentAzimuth;
      this.desiredPolar = this.currentPolar;
    } else if (prevMode === 'free') {
      this.panOffset.set(0, 0, 0);
      this.followAzimuthOffset = 0;
    }

    if (mode === 'chase') {
      this.followAzimuthOffset = 0;
      this.desiredPolar = clamp(this.chasePolar, this.minPolarAngle, this.maxPolarAngle);
    } else if (mode === 'side') {
      this.followAzimuthOffset = 0;
      this.desiredPolar = clamp(DEFAULT_SIDE_POLAR, this.minPolarAngle, this.maxPolarAngle);
    } else if (mode === 'top') {
      this.followAzimuthOffset = 0;
      this.desiredPolar = clamp(DEFAULT_TOP_POLAR, this.minPolarAngle, this.maxPolarAngle);
    } else if (mode === 'orbit') {
      this.desiredAzimuth = this.currentAzimuth;
      this.desiredPolar = clamp(
        prevMode === 'top' ? DEFAULT_ORBIT_POLAR : this.currentPolar,
        this.minPolarAngle,
        this.maxPolarAngle,
      );
    }

    if (this.reducedMotion) {
      this.computeDesiredState();
      this.snapToDesired();
    }

    this.onModeChangeCallback?.(mode);
  }

  /** Returns the current camera mode. */
  public getMode(): CameraMode {
    return this.mode;
  }

  /**
   * Immediately switches the camera to a named orbit preset angle:
   * - `'front'`: front slightly elevated (azimuth = 0, polar = Math.PI * 0.46)
   * - `'iso'`: isometric 3/4 view (azimuth = Math.PI * 0.25, polar = Math.PI * 0.33)
   * - `'orbit'`: default studio orbit angle
   */
  public setOrbitPreset(preset: 'orbit' | 'front' | 'iso'): void {
    if (this.disposed) {
      return;
    }
    const modeChanged = this.mode !== 'orbit';
    this.mode = 'orbit';
    this.panOffset.set(0, 0, 0);
    this.followAzimuthOffset = 0;

    switch (preset) {
      case 'front':
        this.desiredAzimuth = 0;
        this.desiredPolar = clamp(Math.PI * 0.46, this.minPolarAngle, this.maxPolarAngle);
        break;
      case 'iso':
        this.desiredAzimuth = Math.PI * 0.25;
        this.desiredPolar = clamp(Math.PI * 0.33, this.minPolarAngle, this.maxPolarAngle);
        break;
      case 'orbit':
        this.desiredAzimuth = DEFAULT_ORBIT_AZIMUTH;
        this.desiredPolar = clamp(DEFAULT_ORBIT_POLAR, this.minPolarAngle, this.maxPolarAngle);
        break;
    }

    this.computeDesiredState();
    this.snapToDesired();
    if (modeChanged) {
      this.onModeChangeCallback?.('orbit');
    }
  }

  /** Enables or disables reduced-motion mode (instant transitions when enabled). */
  public setReducedMotion(enabled: boolean): void {
    this.reducedMotion = enabled;
    this.reducedMotionOverridden = true;
    if (enabled) {
      this.computeDesiredState();
      this.snapToDesired();
    }
  }

  /** Returns whether reduced-motion mode is currently active. */
  public isReducedMotion(): boolean {
    return this.reducedMotion;
  }

  /** Updates the camera aspect ratio and projection matrix for a viewport resize. */
  public resize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  /**
   * Frames a machine or course cleanly based on its bounding sphere radius and center.
   * Passing no arguments re-frames the most recently supplied bounds and center.
   */
  public resetView(boundsRadius?: number, center?: [number, number, number]): void {
    if (boundsRadius !== undefined && Number.isFinite(boundsRadius) && boundsRadius > 0) {
      this.lastResetBoundsRadius = boundsRadius;
    }
    if (
      center !== undefined &&
      Number.isFinite(center[0]) &&
      Number.isFinite(center[1]) &&
      Number.isFinite(center[2])
    ) {
      this.lastResetCenter = [center[0], center[1], center[2]];
    }

    const radius = this.lastResetBoundsRadius;
    const [cx, cy, cz] = this.lastResetCenter;

    this.baseTarget.set(cx, cy, cz);
    this.freeTarget.set(cx, cy, cz);
    this.panOffset.set(0, 0, 0);
    this.followAzimuthOffset = 0;

    // Fit bounding sphere into the narrower of vertical and horizontal FOV with margin
    const vFovRad = THREE.MathUtils.degToRad(clamp(this.camera.fov, 10, 120));
    const aspect = Number.isFinite(this.camera.aspect) && this.camera.aspect > 0 ? this.camera.aspect : 16 / 9;
    const hFovRad = 2 * Math.atan(Math.tan(vFovRad * 0.5) * aspect);
    const minHalfFov = Math.min(vFovRad, hFovRad) * 0.5;
    const fitDistance = (radius / Math.max(Math.sin(minHalfFov), 0.1)) * 1.25;

    this.desiredDistance = clamp(fitDistance, this.minDistance, this.maxDistance);

    switch (this.mode) {
      case 'chase':
        this.desiredPolar = clamp(this.chasePolar, this.minPolarAngle, this.maxPolarAngle);
        break;
      case 'side':
        this.desiredPolar = clamp(DEFAULT_SIDE_POLAR, this.minPolarAngle, this.maxPolarAngle);
        break;
      case 'top':
        this.desiredPolar = clamp(DEFAULT_TOP_POLAR, this.minPolarAngle, this.maxPolarAngle);
        break;
      case 'orbit':
      case 'free':
        this.desiredAzimuth = DEFAULT_ORBIT_AZIMUTH;
        this.desiredPolar = clamp(DEFAULT_ORBIT_POLAR, this.minPolarAngle, this.maxPolarAngle);
        break;
    }

    this.computeDesiredState();
    if (this.reducedMotion) {
      this.snapToDesired();
    }
  }

  /**
   * Raycasts from normalized device coordinates `[-1, 1]` against `pickables`
   * and returns the `userData.partId` of the closest intersected object (or its ancestor).
   */
  public pickPart(ndcX: number, ndcY: number, pickables: THREE.Object3D[]): string | null {
    if (
      !Number.isFinite(ndcX) ||
      !Number.isFinite(ndcY) ||
      pickables.length === 0
    ) {
      return null;
    }

    this.camera.updateMatrixWorld();
    this.ndcVec.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndcVec, this.camera);

    const intersections = this.raycaster.intersectObjects(pickables, true);
    for (const hit of intersections) {
      if (
        hit.object.userData?.isInstancedBatch === true &&
        typeof hit.instanceId === 'number'
      ) {
        const instancePartIds = hit.object.userData.instancePartIds as
          | readonly string[]
          | undefined;
        const instancedPartId = instancePartIds?.[hit.instanceId];
        if (typeof instancedPartId === 'string' && instancedPartId.length > 0) {
          return instancedPartId;
        }
      }

      let current: THREE.Object3D | null = hit.object;
      while (current !== null) {
        const partId = current.userData?.partId;
        if (typeof partId === 'string' && partId.length > 0) {
          return partId;
        }
        current = current.parent;
      }
    }
    return null;
  }

  /**
   * Advances camera damping and continuous keyboard controls by `dtSeconds`.
   * Read-only with respect to simulation.
   */
  public update(dtSeconds: number): void {
    if (this.disposed) {
      return;
    }
    const dt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? Math.min(dtSeconds, 0.1) : 0;

    if (dt > 0 && this.pressedKeys.size > 0) {
      this.applyKeyboardInput(dt);
    }

    this.computeDesiredState();

    if (this.reducedMotion) {
      this.snapToDesired();
      return;
    }

    if (dt > 0) {
      const alpha = 1 - Math.exp(-this.dampingFactor * dt);
      this.currentAzimuth += wrapAngleDelta(this.desiredAzimuth - this.currentAzimuth) * alpha;
      this.currentPolar = clamp(
        this.currentPolar + (this.desiredPolar - this.currentPolar) * alpha,
        this.minPolarAngle,
        this.maxPolarAngle,
      );
      this.currentDistance = clamp(
        this.currentDistance + (this.desiredDistance - this.currentDistance) * alpha,
        this.minDistance,
        this.maxDistance,
      );
      this.currentTarget.lerp(this.desiredTarget, alpha);
    }

    this.applyCameraTransform();
  }

  /** Removes all DOM & media listeners and restores canvas styles cleanly. */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerCancel);
    this.canvas.removeEventListener('lostpointercapture', this.handlePointerCancel);
    this.canvas.removeEventListener('wheel', this.handleWheel);
    this.canvas.removeEventListener('contextmenu', this.handleContextMenu);
    this.canvas.removeEventListener('keydown', this.handleKeyDown);
    this.canvas.removeEventListener('keyup', this.handleKeyUp);
    this.canvas.removeEventListener('blur', this.handleBlur);

    if (this.reducedMotionMediaQuery !== null) {
      this.reducedMotionMediaQuery.removeEventListener('change', this.handleReducedMotionChange);
      this.reducedMotionMediaQuery = null;
    }

    this.canvas.style.touchAction = this.previousTouchAction;
    if (this.modifiedTabIndex) {
      this.canvas.tabIndex = this.previousTabIndex;
    }

    this.activePointers.clear();
    this.pressedKeys.clear();
    this.tapCandidate = null;
    this.onPickCallback = undefined;
    this.onModeChangeCallback = undefined;
  }

  // ---------------------------------------------------------------------------
  // Internal State & Transform Helpers
  // ---------------------------------------------------------------------------

  private detectReducedMotion(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    try {
      const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotionMediaQuery = mql;
      mql.addEventListener('change', this.handleReducedMotionChange);
      return mql.matches;
    } catch {
      return false;
    }
  }

  private readonly handleReducedMotionChange = (event: MediaQueryListEvent): void => {
    if (this.reducedMotionOverridden || this.disposed) {
      return;
    }
    this.reducedMotion = event.matches;
    if (this.reducedMotion) {
      this.computeDesiredState();
      this.snapToDesired();
    }
  };

  private getHorizontalForward(out: THREE.Vector3): THREE.Vector3 {
    out.set(this.followForward.x, 0, this.followForward.z);
    const lenSq = out.lengthSq();
    if (lenSq < 1e-6) {
      return out.set(0, 0, -1);
    }
    return out.multiplyScalar(1 / Math.sqrt(lenSq));
  }

  private computeDesiredState(): void {
    const anchor = this.hasFollowTarget ? this.followPosition : this.baseTarget;

    switch (this.mode) {
      case 'orbit': {
        this.desiredTarget.copy(anchor).add(this.panOffset);
        break;
      }
      case 'chase': {
        const fwd = this.getHorizontalForward(this.scratchForward);
        // Camera positioned behind the machine (-fwd) looking toward it
        const chaseAzimuth = Math.atan2(-fwd.x, -fwd.z);
        this.desiredAzimuth = chaseAzimuth + this.followAzimuthOffset;
        this.desiredTarget.copy(anchor).add(this.panOffset);
        break;
      }
      case 'side': {
        const fwd = this.getHorizontalForward(this.scratchForward);
        // Right vector = fwd x +Y = (-fwd.z, 0, fwd.x)
        const sideAzimuth = Math.atan2(-fwd.z, fwd.x);
        this.desiredAzimuth = sideAzimuth + this.followAzimuthOffset;
        this.desiredTarget.copy(anchor).add(this.panOffset);
        break;
      }
      case 'top': {
        const fwd = this.getHorizontalForward(this.scratchForward);
        const topAzimuth = Math.atan2(-fwd.x, -fwd.z);
        this.desiredAzimuth = topAzimuth + this.followAzimuthOffset;
        this.desiredTarget.copy(anchor).add(this.panOffset);
        break;
      }
      case 'free': {
        this.desiredTarget.copy(this.freeTarget);
        break;
      }
    }

    this.desiredPolar = clamp(this.desiredPolar, this.minPolarAngle, this.maxPolarAngle);
    this.desiredDistance = clamp(this.desiredDistance, this.minDistance, this.maxDistance);
  }

  private snapToDesired(): void {
    this.currentAzimuth = this.desiredAzimuth;
    this.currentPolar = this.desiredPolar;
    this.currentDistance = this.desiredDistance;
    this.currentTarget.copy(this.desiredTarget);
    this.applyCameraTransform();
  }

  private applyCameraTransform(): void {
    const sinPolar = Math.sin(this.currentPolar);
    const cosPolar = Math.cos(this.currentPolar);
    const sinAzimuth = Math.sin(this.currentAzimuth);
    const cosAzimuth = Math.cos(this.currentAzimuth);

    this.scratchOffset.set(
      this.currentDistance * sinPolar * sinAzimuth,
      this.currentDistance * cosPolar,
      this.currentDistance * sinPolar * cosAzimuth,
    );

    this.camera.position.copy(this.currentTarget).add(this.scratchOffset);
    this.camera.lookAt(this.currentTarget);
    this.camera.updateMatrixWorld();
  }

  private rotateBy(deltaAzimuth: number, deltaPolar: number): void {
    if (this.mode === 'chase' || this.mode === 'side' || this.mode === 'top') {
      this.followAzimuthOffset = wrapAngleDelta(this.followAzimuthOffset + deltaAzimuth);
    } else {
      this.desiredAzimuth += deltaAzimuth;
    }
    this.desiredPolar = clamp(
      this.desiredPolar + deltaPolar,
      this.minPolarAngle,
      this.maxPolarAngle,
    );
  }

  private panByScreenDelta(deltaX: number, deltaY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const viewportHeight = Math.max(1, rect.height || this.canvas.clientHeight || 600);
    const vFovRad = THREE.MathUtils.degToRad(clamp(this.camera.fov, 10, 120));
    const worldUnitsPerPixel =
      (2 * this.currentDistance * Math.tan(vFovRad * 0.5)) / viewportHeight;

    this.camera.updateMatrixWorld();
    this.scratchRight.setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    this.scratchUp.setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();

    this.scratchPan
      .set(0, 0, 0)
      .addScaledVector(this.scratchRight, -deltaX * worldUnitsPerPixel)
      .addScaledVector(this.scratchUp, deltaY * worldUnitsPerPixel);

    if (this.mode === 'free') {
      this.freeTarget.add(this.scratchPan);
    } else {
      this.panOffset.add(this.scratchPan);
    }
  }

  private panOnHorizontalPlane(rightAmount: number, forwardAmount: number): void {
    // Camera horizontal forward projected onto XZ plane
    this.scratchForward.set(-Math.sin(this.currentAzimuth), 0, -Math.cos(this.currentAzimuth));
    if (this.scratchForward.lengthSq() < 1e-6) {
      this.scratchForward.set(0, 0, -1);
    } else {
      this.scratchForward.normalize();
    }
    this.scratchRight.crossVectors(this.scratchForward, this.worldUp).normalize();

    this.scratchPan
      .set(0, 0, 0)
      .addScaledVector(this.scratchRight, rightAmount)
      .addScaledVector(this.scratchForward, forwardAmount);

    if (this.mode === 'free') {
      this.freeTarget.add(this.scratchPan);
    } else {
      this.panOffset.add(this.scratchPan);
    }
  }

  private zoomByScale(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) {
      return;
    }
    this.desiredDistance = clamp(
      this.desiredDistance * scale,
      this.minDistance,
      this.maxDistance,
    );
  }

  private applyKeyboardInput(dt: number): void {
    const shiftHeld =
      this.pressedKeys.has('ShiftLeft') || this.pressedKeys.has('ShiftRight');

    const arrowLeft = this.pressedKeys.has('ArrowLeft') ? 1 : 0;
    const arrowRight = this.pressedKeys.has('ArrowRight') ? 1 : 0;
    const arrowUp = this.pressedKeys.has('ArrowUp') ? 1 : 0;
    const arrowDown = this.pressedKeys.has('ArrowDown') ? 1 : 0;

    const keyW = this.pressedKeys.has('KeyW') ? 1 : 0;
    const keyS = this.pressedKeys.has('KeyS') ? 1 : 0;
    const keyA = this.pressedKeys.has('KeyA') ? 1 : 0;
    const keyD = this.pressedKeys.has('KeyD') ? 1 : 0;

    const panStep = KEY_PAN_SPEED * Math.max(0.5, this.currentDistance * 0.45) * dt;

    // Arrow keys: orbit by default, pan when Shift is held
    const arrowX = arrowRight - arrowLeft;
    const arrowY = arrowUp - arrowDown;
    if (arrowX !== 0 || arrowY !== 0) {
      if (shiftHeld) {
        this.panOnHorizontalPlane(arrowX * panStep, arrowY * panStep);
      } else {
        this.rotateBy(-arrowX * KEY_ORBIT_SPEED * dt, -arrowY * KEY_ORBIT_SPEED * dt);
      }
    }

    // WASD: pan horizontally in camera frame
    const wasdRight = keyD - keyA;
    const wasdForward = keyW - keyS;
    if (wasdRight !== 0 || wasdForward !== 0) {
      this.panOnHorizontalPlane(wasdRight * panStep, wasdForward * panStep);
    }

    // Continuous zoom when +/- held
    const zoomIn =
      this.pressedKeys.has('Equal') || this.pressedKeys.has('NumpadAdd') ? 1 : 0;
    const zoomOut =
      this.pressedKeys.has('Minus') || this.pressedKeys.has('NumpadSubtract') ? 1 : 0;
    const zoomDir = zoomOut - zoomIn;
    if (zoomDir !== 0) {
      this.zoomByScale(Math.exp(zoomDir * KEY_ZOOM_RATE * dt));
    }
  }

  // ---------------------------------------------------------------------------
  // Event Listeners
  // ---------------------------------------------------------------------------

  private attachListeners(): void {
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerCancel);
    this.canvas.addEventListener('lostpointercapture', this.handlePointerCancel);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this.handleContextMenu);
    this.canvas.addEventListener('keydown', this.handleKeyDown);
    this.canvas.addEventListener('keyup', this.handleKeyUp);
    this.canvas.addEventListener('blur', this.handleBlur);
  }

  private readonly handleContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (this.disposed) {
      return;
    }

    // Focus canvas so keyboard shortcuts work after clicking/tapping the viewport
    if (typeof document !== 'undefined' && document.activeElement !== this.canvas) {
      try {
        this.canvas.focus({ preventScroll: true });
      } catch {
        // Ignore focus errors in headless/non-focusable environments
      }
    }

    const pointer: ActivePointer = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      button: event.button,
      shiftKey: event.shiftKey,
      clientX: event.clientX,
      clientY: event.clientY,
    };

    const wasEmpty = this.activePointers.size === 0;
    this.activePointers.set(event.pointerId, pointer);

    if (wasEmpty && (event.pointerType === 'touch' || event.button === 0)) {
      this.tapCandidate = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTimeMs: performance.now(),
        maxMoveSq: 0,
        multiTouchUsed: false,
      };
    } else if (this.tapCandidate !== null) {
      this.tapCandidate.multiTouchUsed = true;
    }

    try {
      this.canvas.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.disposed) {
      return;
    }
    const existing = this.activePointers.get(event.pointerId);
    if (existing === undefined) {
      return;
    }

    const prevX = existing.clientX;
    const prevY = existing.clientY;
    const nextX = event.clientX;
    const nextY = event.clientY;

    if (this.tapCandidate !== null && this.tapCandidate.pointerId === event.pointerId) {
      const totalDx = nextX - this.tapCandidate.startX;
      const totalDy = nextY - this.tapCandidate.startY;
      const moveSq = totalDx * totalDx + totalDy * totalDy;
      if (moveSq > this.tapCandidate.maxMoveSq) {
        this.tapCandidate.maxMoveSq = moveSq;
      }
    }

    if (this.activePointers.size === 1) {
      const dx = nextX - prevX;
      const dy = nextY - prevY;
      existing.clientX = nextX;
      existing.clientY = nextY;
      existing.shiftKey = event.shiftKey;

      const isPan =
        existing.button === 2 ||
        existing.button === 1 ||
        (existing.pointerType !== 'touch' && existing.shiftKey);

      if (isPan) {
        this.panByScreenDelta(dx, dy);
      } else {
        this.rotateBy(-dx * ORBIT_ROTATE_SPEED, -dy * ORBIT_ROTATE_SPEED);
      }
    } else if (this.activePointers.size >= 2) {
      const pointers = Array.from(this.activePointers.values());
      const p0 = pointers[0]!;
      const p1 = pointers[1]!;

      if (event.pointerId === p0.pointerId || event.pointerId === p1.pointerId) {
        const prevMidX = (p0.clientX + p1.clientX) * 0.5;
        const prevMidY = (p0.clientY + p1.clientY) * 0.5;
        const prevDist = Math.hypot(p1.clientX - p0.clientX, p1.clientY - p0.clientY);

        existing.clientX = nextX;
        existing.clientY = nextY;

        const nextMidX = (p0.clientX + p1.clientX) * 0.5;
        const nextMidY = (p0.clientY + p1.clientY) * 0.5;
        const nextDist = Math.hypot(p1.clientX - p0.clientX, p1.clientY - p0.clientY);

        // 2-finger drag pans target
        this.panByScreenDelta(nextMidX - prevMidX, nextMidY - prevMidY);

        // 2-finger pinch zooms distance
        if (prevDist > 1e-3 && nextDist > 1e-3) {
          this.zoomByScale(prevDist / nextDist);
        }
      } else {
        existing.clientX = nextX;
        existing.clientY = nextY;
      }
    }
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (this.disposed) {
      return;
    }

    const candidate = this.tapCandidate;
    if (candidate !== null && candidate.pointerId === event.pointerId) {
      const totalDx = event.clientX - candidate.startX;
      const totalDy = event.clientY - candidate.startY;
      const moveSq = Math.max(candidate.maxMoveSq, totalDx * totalDx + totalDy * totalDy);
      const elapsedMs = performance.now() - candidate.startTimeMs;

      if (
        !candidate.multiTouchUsed &&
        moveSq < TAP_MAX_DISTANCE_SQ &&
        elapsedMs < TAP_MAX_DURATION_MS
      ) {
        this.emitPick(event.clientX, event.clientY);
      }
      this.tapCandidate = null;
    }

    this.activePointers.delete(event.pointerId);
    try {
      this.canvas.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore if pointer was not captured
    }
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    if (this.tapCandidate !== null && this.tapCandidate.pointerId === event.pointerId) {
      this.tapCandidate = null;
    }
    this.activePointers.delete(event.pointerId);
    try {
      this.canvas.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore if pointer was not captured
    }
  };

  private emitPick(clientX: number, clientY: number): void {
    if (this.onPickCallback === undefined) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;
    if (Number.isFinite(ndcX) && Number.isFinite(ndcY)) {
      this.onPickCallback(ndcX, ndcY);
    }
  }

  private readonly handleWheel = (event: WheelEvent): void => {
    if (this.disposed) {
      return;
    }
    event.preventDefault();

    let deltaY = event.deltaY;
    if (event.deltaMode === 1) {
      deltaY *= 16; // DOM_DELTA_LINE
    } else if (event.deltaMode === 2) {
      deltaY *= 400; // DOM_DELTA_PAGE
    }

    if (Number.isFinite(deltaY) && deltaY !== 0) {
      this.zoomByScale(Math.exp(deltaY * WHEEL_ZOOM_SPEED));
    }
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (this.disposed || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }

    const modeForKey = MODE_KEYS[event.key];
    if (modeForKey !== undefined) {
      event.preventDefault();
      this.setMode(modeForKey);
      return;
    }

    if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      this.resetView();
      return;
    }

    if (event.key === '+' || event.key === '=' || event.code === 'NumpadAdd') {
      event.preventDefault();
      if (!event.repeat) {
        this.zoomByScale(KEY_ZOOM_STEP);
      }
      this.pressedKeys.add(event.code || 'Equal');
      return;
    }

    if (event.key === '-' || event.key === '_' || event.code === 'NumpadSubtract') {
      event.preventDefault();
      if (!event.repeat) {
        this.zoomByScale(1 / KEY_ZOOM_STEP);
      }
      this.pressedKeys.add(event.code || 'Minus');
      return;
    }

    if (
      event.code === 'ArrowUp' ||
      event.code === 'ArrowDown' ||
      event.code === 'ArrowLeft' ||
      event.code === 'ArrowRight' ||
      event.code === 'KeyW' ||
      event.code === 'KeyA' ||
      event.code === 'KeyS' ||
      event.code === 'KeyD' ||
      event.code === 'ShiftLeft' ||
      event.code === 'ShiftRight'
    ) {
      if (event.code.startsWith('Arrow')) {
        event.preventDefault();
      }
      this.pressedKeys.add(event.code);
    }
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    if (event.code) {
      this.pressedKeys.delete(event.code);
    }
  };

  private readonly handleBlur = (): void => {
    this.pressedKeys.clear();
    this.activePointers.clear();
    this.tapCandidate = null;
  };
}
