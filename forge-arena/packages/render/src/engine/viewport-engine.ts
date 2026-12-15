import * as THREE from 'three';
import {
  DEFAULT_QUALITY_PRESET,
  doesPresetRequireContextRecreate,
  getQualityPreset,
  resolveEffectivePixelRatio,
  type LodDetailLevel,
  type QualityPresetConfig,
  type QualityPresetId,
} from './quality-presets.js';
import { RenderPerfMonitor, type RenderPerfSnapshot } from './perf-monitor.js';

/**
 * WebGL2 Viewport Engine & Lifecycle Manager (FORGE ARENA Design Spec v1.3, Sections 10.1, 10.2, 10.4, 14.4).
 *
 * Responsibilities:
 * - Manages Three.js WebGLRenderer, Scene, natural industrial lighting, and bounded dynamic shadow frustum.
 * - Handles ResizeObserver, requestAnimationFrame loop, and `document.hidden` render suspension
 *   without touching Worker message or buffer-recycle handlers.
 * - Recovers cleanly from `webglcontextlost` / `webglcontextrestored`, notifying UI to show a
 *   spectator-paused overlay while authoritative physics/worker execution continues unaffected.
 * - Provides strict `dispose()` that cancels rAF, disconnects observers/listeners, disposes all
 *   scene GPU resources, optionally forces context loss, removes the canvas from DOM, and returns
 *   the post-dispose `renderer.info.memory` snapshot for leak auditing.
 * - Handles headless / missing WebGL2 environments gracefully via structured error callbacks.
 */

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
  /** DOM container that hosts the WebGL canvas and drives ResizeObserver sizing. */
  readonly container: HTMLElement;
  /** Visual-only quality preset (default: 'standard'). */
  readonly qualityPreset?: QualityPresetId;
  /** Optional externally constructed camera; otherwise a default PerspectiveCamera is created. */
  readonly camera?: THREE.Camera;
  /** Dark neutral background hex color (default: 0x14171c per Section 11). */
  readonly backgroundColor?: number;
  /** Half-extent (meters) of the orthographic shadow camera around the active machine (default: 18). */
  readonly shadowBoundsHalfExtent?: number;
  /** HUD perf update frequency in Hz (default: 8Hz, within Section 10.1 5-10Hz budget). */
  readonly hudUpdateHz?: number;
  /** Per-frame callback invoked before `renderer.render(scene, camera)`. */
  readonly onFrame?: (dtMs: number, nowMs: number) => void;
  /** Throttled HUD callback invoked at `hudUpdateHz` with latest performance snapshot. */
  readonly onHudPerfUpdate?: (snapshot: RenderPerfSnapshot) => void;
  /** Invoked when `webglcontextlost` fires so UI can show a spectator-paused overlay. */
  readonly onContextLost?: (event: Event) => void;
  /** Invoked when `webglcontextrestored` completes renderer recovery. */
  readonly onContextRestored?: (event: Event) => void;
  /** Invoked when `document.hidden` changes (true = hidden / paused, false = visible). */
  readonly onVisibilityChange?: (hidden: boolean) => void;
  /** Invoked when WebGL2 initialization fails or a fatal/recoverable viewport error occurs. */
  readonly onError?: (error: ViewportError) => void;
  /** Invoked whenever the visual quality preset changes, reporting whether renderer/context recreation is needed. */
  readonly onQualityPresetChange?: (
    preset: QualityPresetId,
    config: QualityPresetConfig,
    requiresContextRecreate: boolean,
  ) => void;
}

export interface DisposeOptions {
  /**
   * When true (default), calls `renderer.forceContextLoss()` after `renderer.dispose()`
   * for clean GPU context teardown (prevents context exhaustion across 20x reloads).
   */
  readonly forceContextLoss?: boolean;
}

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const DEFAULT_BACKGROUND_COLOR = 0x14171c;
const DEFAULT_SHADOW_HALF_EXTENT = 18;
const DEFAULT_HUD_HZ = 8;
const KEY_LIGHT_OFFSET = new THREE.Vector3(14, 24, 12);

/**
 * Recursively disposes all GPU geometries, materials, and texture maps attached to an Object3D subtree.
 */
export function disposeSceneResources(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  root.traverse((obj) => {
    const meshLike = obj as {
      geometry?: THREE.BufferGeometry;
      material?: THREE.Material | THREE.Material[];
      shadow?: { map?: THREE.WebGLRenderTarget | null; mapPass?: THREE.WebGLRenderTarget | null };
    };

    if (meshLike.geometry && typeof meshLike.geometry.dispose === 'function') {
      geometries.add(meshLike.geometry);
    }

    if (meshLike.material) {
      const matList = Array.isArray(meshLike.material)
        ? meshLike.material
        : [meshLike.material];
      for (const mat of matList) {
        if (!mat) continue;
        materials.add(mat);
        for (const value of Object.values(mat)) {
          if (value instanceof THREE.Texture) {
            textures.add(value);
          }
        }
      }
    }

    if (meshLike.shadow?.map) {
      meshLike.shadow.map.dispose();
      meshLike.shadow.map = null;
    }
    if (meshLike.shadow?.mapPass) {
      meshLike.shadow.mapPass.dispose();
      meshLike.shadow.mapPass = null;
    }
  });

  for (const tex of textures) {
    tex.dispose();
  }
  for (const mat of materials) {
    mat.dispose();
  }
  for (const geo of geometries) {
    geo.dispose();
  }
}

export class ViewportEngine {
  readonly scene: THREE.Scene;
  readonly perfMonitor: RenderPerfMonitor;

  private readonly container: HTMLElement;
  private readonly hudUpdateHz: number;
  private readonly onFrame?: (dtMs: number, nowMs: number) => void;
  private readonly onHudPerfUpdate?: (snapshot: RenderPerfSnapshot) => void;
  private readonly onContextLostCallback?: (event: Event) => void;
  private readonly onContextRestoredCallback?: (event: Event) => void;
  private readonly onVisibilityChangeCallback?: (hidden: boolean) => void;
  private readonly onErrorCallback?: (error: ViewportError) => void;
  private readonly onQualityPresetChangeCallback?: (
    preset: QualityPresetId,
    config: QualityPresetConfig,
    requiresContextRecreate: boolean,
  ) => void;

  private camera: THREE.Camera;
  private renderer: THREE.WebGLRenderer | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private lighting: ViewportLightingRig;
  private qualityPreset: QualityPresetConfig;
  private lodDetail: LodDetailLevel;
  private shadowHalfExtent: number;

  private resizeObserver: ResizeObserver | null = null;
  private windowResizeBound: (() => void) | null = null;
  private rafId: number | null = null;
  private lastTickMs: number | null = null;

  private running = false;
  private contextLost = false;
  private hidden = false;
  private disposed = false;
  private initError: ViewportError | null = null;
  private lastMemorySnapshot: RendererMemorySnapshot = {
    geometries: 0,
    textures: 0,
    programs: 0,
  };

  private readonly handleContextLostBound = (event: Event): void => {
    this.handleContextLost(event);
  };

  private readonly handleContextRestoredBound = (event: Event): void => {
    this.handleContextRestored(event);
  };

  private readonly handleVisibilityChangeBound = (): void => {
    this.handleVisibilityChange();
  };

  private readonly tickBound = (nowMs: number): void => {
    this.tick(nowMs);
  };

  constructor(options: ViewportEngineOptions) {
    this.container = options.container;
    this.qualityPreset = getQualityPreset(options.qualityPreset ?? DEFAULT_QUALITY_PRESET);
    this.lodDetail = this.qualityPreset.lodDetail;
    this.shadowHalfExtent = options.shadowBoundsHalfExtent ?? DEFAULT_SHADOW_HALF_EXTENT;
    this.hudUpdateHz = options.hudUpdateHz ?? DEFAULT_HUD_HZ;
    this.onFrame = options.onFrame;
    this.onHudPerfUpdate = options.onHudPerfUpdate;
    this.onContextLostCallback = options.onContextLost;
    this.onContextRestoredCallback = options.onContextRestored;
    this.onVisibilityChangeCallback = options.onVisibilityChange;
    this.onErrorCallback = options.onError;
    this.onQualityPresetChangeCallback = options.onQualityPresetChange;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(options.backgroundColor ?? DEFAULT_BACKGROUND_COLOR);
    this.scene.userData.lodDetail = this.lodDetail;

    this.perfMonitor = new RenderPerfMonitor();

    const { width, height } = this.measureContainer();
    const aspect = height > 0 ? width / height : 16 / 9;
    this.camera =
      options.camera ??
      new THREE.PerspectiveCamera(45, aspect, 0.1, 1000);

    if (!options.camera) {
      this.camera.position.set(8, 5, 10);
      this.camera.lookAt(0, 1, 0);
    }

    this.lighting = this.createIndustrialLighting();
    this.hidden = typeof document !== 'undefined' ? Boolean(document.hidden) : false;

    this.initRenderer(width, height);
    if (this.renderer) {
      this.attachResizeObserver();
      this.attachVisibilityListener();
    }
  }

  /**
   * Returns true if the WebGL2 renderer initialized cleanly and has not been disposed.
   */
  isReady(): boolean {
    return this.renderer !== null && !this.disposed;
  }

  isContextLost(): boolean {
    return this.contextLost;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getError(): ViewportError | null {
    return this.initError;
  }

  getRenderer(): THREE.WebGLRenderer | null {
    return this.renderer;
  }

  getCanvas(): HTMLCanvasElement | null {
    return this.canvas;
  }

  getCamera(): THREE.Camera {
    return this.camera;
  }

  setCamera(camera: THREE.Camera): void {
    this.camera = camera;
    const { width, height } = this.measureContainer();
    this.updateCameraProjection(width, height);
  }

  getLighting(): ViewportLightingRig {
    return this.lighting;
  }

  getQualityPreset(): QualityPresetConfig {
    return this.qualityPreset;
  }

  /**
   * Returns the active visual-only LOD detail level derived from the current quality preset.
   */
  getLodDetail(): 'low' | 'medium' | 'high' {
    return this.lodDetail;
  }

  /**
   * Applies a visual-only quality preset (Section 10.2).
   * Never alters physics step, collision precision, or movable parts.
   * Returns whether changing from the previous preset requires WebGL context recreation (e.g. antialias toggle).
   */
  setQualityPreset(presetId: QualityPresetId): {
    readonly config: QualityPresetConfig;
    readonly requiresContextRecreate: boolean;
  } {
    const next = getQualityPreset(presetId);
    const prev = this.qualityPreset;
    const requiresContextRecreate = doesPresetRequireContextRecreate(prev, next);
    this.qualityPreset = next;
    this.lodDetail = next.lodDetail;
    this.scene.userData.lodDetail = this.lodDetail;

    if (this.renderer && !this.disposed) {
      this.applyQualityPresetToRenderer(prev, next);
    }

    this.onQualityPresetChangeCallback?.(presetId, next, requiresContextRecreate);
    return { config: next, requiresContextRecreate };
  }

  /**
   * Centers and bounds the directional key light's shadow frustum around the active
   * dynamic machine (Section 10.1 "シャドウカメラの範囲制限 — 動的機体の影は保持").
   * Snaps the shadow target to shadow-map texel increments to prevent shimmering.
   */
  updateShadowTarget(worldPosition: Vec3Like, halfExtent?: number): void {
    if (halfExtent !== undefined && Number.isFinite(halfExtent) && halfExtent > 0) {
      this.shadowHalfExtent = halfExtent;
    }

    const extent = this.shadowHalfExtent;
    const shadowCam = this.lighting.keyLight.shadow.camera;
    const mapSize = this.qualityPreset.shadowMapSize;
    const texelWorldSize = (extent * 2) / mapSize;

    const snappedX = Math.round(worldPosition.x / texelWorldSize) * texelWorldSize;
    const snappedY = Math.round(worldPosition.y / texelWorldSize) * texelWorldSize;
    const snappedZ = Math.round(worldPosition.z / texelWorldSize) * texelWorldSize;

    this.lighting.keyLight.target.position.set(snappedX, snappedY, snappedZ);
    this.lighting.keyLight.position.set(
      snappedX + KEY_LIGHT_OFFSET.x,
      snappedY + KEY_LIGHT_OFFSET.y,
      snappedZ + KEY_LIGHT_OFFSET.z,
    );

    if (
      shadowCam.left !== -extent ||
      shadowCam.right !== extent ||
      shadowCam.top !== extent ||
      shadowCam.bottom !== -extent
    ) {
      shadowCam.left = -extent;
      shadowCam.right = extent;
      shadowCam.top = extent;
      shadowCam.bottom = -extent;
      shadowCam.updateProjectionMatrix();
    }

    this.lighting.keyLight.target.updateMatrixWorld();
  }

  /**
   * Starts the requestAnimationFrame render loop.
   * Respects `document.hidden` and `webglcontextlost` states automatically.
   */
  start(): void {
    if (this.disposed || !this.renderer) return;
    this.running = true;
    this.scheduleNextFrame();
  }

  /**
   * Pauses the requestAnimationFrame render loop without disposing GPU resources.
   */
  stop(): void {
    this.running = false;
    this.cancelScheduledFrame();
    this.lastTickMs = null;
    this.perfMonitor.notifyPause();
  }

  /**
   * Renders a single frame immediately (useful for deterministic screenshot capture or manual stepping).
   */
  renderOnce(nowMs: number = performance.now()): boolean {
    if (this.disposed || !this.renderer || this.contextLost) {
      return false;
    }

    const dtMs =
      this.lastTickMs !== null ? Math.max(0, nowMs - this.lastTickMs) : 0;
    this.lastTickMs = nowMs;

    this.onFrame?.(dtMs, nowMs);

    const renderStartMs = performance.now();
    this.perfMonitor.beginFrame(nowMs, renderStartMs);
    this.renderer.render(this.scene, this.camera);
    const cpuRenderMs = Math.max(0, performance.now() - renderStartMs);
    this.perfMonitor.endFrame(this.renderer, performance.now(), cpuRenderMs);

    if (this.onHudPerfUpdate && this.perfMonitor.shouldEmitHud(nowMs, this.hudUpdateHz)) {
      this.onHudPerfUpdate(this.perfMonitor.getSnapshot());
    }

    return true;
  }

  /**
   * Explicitly resizes renderer and camera to match either provided dimensions or container bounds.
   */
  resize(width?: number, height?: number): void {
    if (this.disposed || !this.renderer) return;

    const measured =
      width !== undefined && height !== undefined
        ? { width, height }
        : this.measureContainer();

    const safeW = Math.max(1, Math.floor(measured.width));
    const safeH = Math.max(1, Math.floor(measured.height));

    const dpr = resolveEffectivePixelRatio(
      typeof window !== 'undefined' ? window.devicePixelRatio : 1,
      this.qualityPreset,
    );
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(safeW, safeH, false);
    this.updateCameraProjection(safeW, safeH);
  }

  /**
   * Returns current performance and Section 10.3 budget snapshot.
   */
  getPerfSnapshot(): RenderPerfSnapshot {
    return this.perfMonitor.getSnapshot();
  }

  /**
   * Returns current `renderer.info.memory` snapshot for leak auditing.
   */
  getMemorySnapshot(): RendererMemorySnapshot {
    if (!this.renderer) {
      return { ...this.lastMemorySnapshot };
    }
    return {
      geometries: this.renderer.info.memory.geometries,
      textures: this.renderer.info.memory.textures,
      programs: this.renderer.info.programs?.length ?? 0,
    };
  }

  /**
   * Strict teardown (Section 10.1 & 14.4):
   * - Cancels rAF
   * - Disconnects ResizeObserver & removes context-loss and visibility listeners
   * - Traverses and disposes all scene geometries, materials, textures, and shadow maps
   * - Calls `renderer.dispose()` and optionally `renderer.forceContextLoss()`
   * - Removes canvas from DOM
   * - Returns post-dispose `renderer.info.memory` snapshot for leak auditing
   */
  dispose(options: DisposeOptions = {}): RendererMemorySnapshot {
    if (this.disposed) {
      return { ...this.lastMemorySnapshot };
    }

    this.disposed = true;
    this.running = false;
    this.cancelScheduledFrame();

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.windowResizeBound && typeof window !== 'undefined') {
      window.removeEventListener('resize', this.windowResizeBound);
      this.windowResizeBound = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChangeBound);
    }

    if (this.canvas) {
      this.canvas.removeEventListener('webglcontextlost', this.handleContextLostBound);
      this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestoredBound);
    }

    this.perfMonitor.dispose();

    disposeSceneResources(this.scene);
    this.scene.clear();

    const forceLoss = options.forceContextLoss ?? true;
    if (this.renderer) {
      this.renderer.renderLists.dispose();
      this.renderer.dispose();

      this.lastMemorySnapshot = {
        geometries: this.renderer.info.memory.geometries,
        textures: this.renderer.info.memory.textures,
        programs: this.renderer.info.programs?.length ?? 0,
      };

      if (forceLoss && !this.contextLost) {
        try {
          this.renderer.forceContextLoss();
        } catch {
          // Ignore if context was already torn down by the browser
        }
      }

      this.renderer = null;
    }

    if (this.canvas && this.canvas.parentNode) {
      this.canvas.parentNode.removeChild(this.canvas);
    }
    this.canvas = null;

    return { ...this.lastMemorySnapshot };
  }

  private createIndustrialLighting(): ViewportLightingRig {
    // Natural industrial studio / motorsport lighting (Section 11):
    // cool skylight over warm asphalt bounce + bounded key directional + neutral fill + rim.
    const hemisphereLight = new THREE.HemisphereLight(0xd8e2ec, 0x3b3d42, 0.75);
    hemisphereLight.position.set(0, 30, 0);
    this.scene.add(hemisphereLight);

    const keyLight = new THREE.DirectionalLight(0xfff6ea, 1.8);
    keyLight.position.copy(KEY_LIGHT_OFFSET);
    keyLight.castShadow = this.qualityPreset.shadows;
    keyLight.shadow.mapSize.set(
      this.qualityPreset.shadowMapSize,
      this.qualityPreset.shadowMapSize,
    );
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.02;

    const extent = this.shadowHalfExtent;
    keyLight.shadow.camera.left = -extent;
    keyLight.shadow.camera.right = extent;
    keyLight.shadow.camera.top = extent;
    keyLight.shadow.camera.bottom = -extent;
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 90;
    keyLight.shadow.camera.updateProjectionMatrix();

    this.scene.add(keyLight);
    this.scene.add(keyLight.target);

    const fillLight = new THREE.DirectionalLight(0xbcd0e6, 0.55);
    fillLight.position.set(-14, 10, -8);
    fillLight.castShadow = false;
    this.scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xeef3f8, 0.35);
    rimLight.position.set(0, 8, -18);
    rimLight.castShadow = false;
    this.scene.add(rimLight);

    return { hemisphereLight, keyLight, fillLight, rimLight };
  }

  private initRenderer(width: number, height: number): void {
    if (typeof document === 'undefined') {
      this.emitError({
        code: 'WEBGL2_UNAVAILABLE',
        message: 'DOM document is unavailable; cannot create WebGL2 canvas.',
        recoverable: false,
      });
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext('webgl2', {
        antialias: this.qualityPreset.antialias,
        alpha: false,
        depth: true,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      });
    } catch (cause) {
      this.emitError({
        code: 'WEBGL2_UNAVAILABLE',
        message: 'Failed to acquire a WebGL2 context.',
        recoverable: false,
        cause,
      });
      return;
    }

    if (!gl) {
      this.emitError({
        code: 'WEBGL2_UNAVAILABLE',
        message: 'WebGL2 is not supported or is disabled in this environment.',
        recoverable: false,
      });
      return;
    }

    try {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        context: gl,
        antialias: this.qualityPreset.antialias,
        powerPreference: 'high-performance',
      });

      this.configureRendererState(renderer, width, height);

      canvas.addEventListener('webglcontextlost', this.handleContextLostBound, false);
      canvas.addEventListener('webglcontextrestored', this.handleContextRestoredBound, false);

      this.container.appendChild(canvas);
      this.canvas = canvas;
      this.renderer = renderer;
      this.perfMonitor.attachRenderer(renderer);
    } catch (cause) {
      this.emitError({
        code: 'RENDERER_INIT_FAILED',
        message: 'Failed to initialize Three.js WebGLRenderer.',
        recoverable: false,
        cause,
      });
    }
  }

  private configureRendererState(
    renderer: THREE.WebGLRenderer,
    width: number,
    height: number,
  ): void {
    const dpr = resolveEffectivePixelRatio(
      typeof window !== 'undefined' ? window.devicePixelRatio : 1,
      this.qualityPreset,
    );
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = this.qualityPreset.shadows;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.setPixelRatio(dpr);
    renderer.setSize(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)), false);
  }

  private applyQualityPresetToRenderer(
    previous: QualityPresetConfig,
    next: QualityPresetConfig,
  ): void {
    if (!this.renderer) return;

    const dpr = resolveEffectivePixelRatio(
      typeof window !== 'undefined' ? window.devicePixelRatio : 1,
      next,
    );
    this.renderer.setPixelRatio(dpr);

    this.renderer.shadowMap.enabled = next.shadows;
    this.lighting.keyLight.castShadow = next.shadows;

    if (previous.shadowMapSize !== next.shadowMapSize || previous.shadows !== next.shadows) {
      if (this.lighting.keyLight.shadow.map) {
        this.lighting.keyLight.shadow.map.dispose();
        this.lighting.keyLight.shadow.map = null;
      }
      this.lighting.keyLight.shadow.mapSize.set(next.shadowMapSize, next.shadowMapSize);
      this.lighting.keyLight.shadow.needsUpdate = true;
      this.renderer.shadowMap.needsUpdate = true;
    }
  }

  private attachResizeObserver(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.resize();
      });
      this.resizeObserver.observe(this.container);
    } else if (typeof window !== 'undefined') {
      this.windowResizeBound = () => this.resize();
      window.addEventListener('resize', this.windowResizeBound);
    }
  }

  private attachVisibilityListener(): void {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChangeBound);
    }
  }

  private handleContextLost(event: Event): void {
    // Allow browser to restore the WebGL2 context
    event.preventDefault();
    this.contextLost = true;
    this.cancelScheduledFrame();
    this.lastTickMs = null;
    this.perfMonitor.notifyPause();
    this.perfMonitor.detachRenderer();

    this.onContextLostCallback?.(event);
    this.onErrorCallback?.({
      code: 'CONTEXT_LOST',
      message: 'WebGL2 context lost; spectator rendering paused while physics continues.',
      recoverable: true,
    });
  }

  private handleContextRestored(event: Event): void {
    if (this.disposed || !this.renderer) return;

    this.contextLost = false;
    const { width, height } = this.measureContainer();
    this.configureRendererState(this.renderer, width, height);

    // Rebuild shadow map and mark scene materials for re-upload
    if (this.lighting.keyLight.shadow.map) {
      this.lighting.keyLight.shadow.map.dispose();
      this.lighting.keyLight.shadow.map = null;
    }
    this.lighting.keyLight.shadow.needsUpdate = true;
    this.renderer.shadowMap.needsUpdate = true;

    this.scene.traverse((obj) => {
      const mat = (obj as { material?: THREE.Material | THREE.Material[] }).material;
      if (!mat) return;
      if (Array.isArray(mat)) {
        for (const m of mat) {
          if (m) m.needsUpdate = true;
        }
      } else {
        mat.needsUpdate = true;
      }
    });

    this.perfMonitor.attachRenderer(this.renderer);
    this.lastTickMs = null;

    this.onContextRestoredCallback?.(event);

    if (this.running && !this.hidden) {
      this.scheduleNextFrame();
    }
  }

  private handleVisibilityChange(): void {
    if (this.disposed) return;
    const isHidden = typeof document !== 'undefined' ? Boolean(document.hidden) : false;
    if (isHidden === this.hidden) return;

    this.hidden = isHidden;
    if (isHidden) {
      // Section 10.1: pause rAF rendering when hidden without touching worker handlers
      this.cancelScheduledFrame();
      this.lastTickMs = null;
      this.perfMonitor.notifyPause();
    } else if (this.running && !this.contextLost) {
      this.lastTickMs = null;
      this.scheduleNextFrame();
    }

    this.onVisibilityChangeCallback?.(isHidden);
  }

  private tick(nowMs: number): void {
    this.rafId = null;
    if (this.disposed || !this.running || this.contextLost || this.hidden) {
      return;
    }

    this.renderOnce(nowMs);

    if (this.running && !this.disposed && !this.contextLost && !this.hidden) {
      this.scheduleNextFrame();
    }
  }

  private scheduleNextFrame(): void {
    if (this.rafId !== null || this.disposed || !this.running || this.contextLost || this.hidden) {
      return;
    }
    if (typeof requestAnimationFrame !== 'undefined') {
      this.rafId = requestAnimationFrame(this.tickBound);
    }
  }

  private cancelScheduledFrame(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private measureContainer(): { width: number; height: number } {
    const rect = this.container.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : this.container.clientWidth || 640;
    const height = rect.height > 0 ? rect.height : this.container.clientHeight || 360;
    return { width, height };
  }

  private updateCameraProjection(width: number, height: number): void {
    if (height <= 0) return;
    if (this.camera instanceof THREE.PerspectiveCamera) {
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
    } else if (this.camera instanceof THREE.OrthographicCamera) {
      const aspect = width / height;
      const halfHeight = (this.camera.top - this.camera.bottom) / 2;
      this.camera.left = -halfHeight * aspect;
      this.camera.right = halfHeight * aspect;
      this.camera.updateProjectionMatrix();
    }
  }

  private emitError(error: ViewportError): void {
    this.initError = error;
    this.onErrorCallback?.(error);
  }
}
