/**
 * FORGE ARENA — Lazy 3D Viewport Loader (Spec v1.3 Sections 2, 10.1, 10.2, 10.3, 10.4, 11)
 *
 * Dynamically imports `@forge-arena/render` (and thus `three`) ONLY when entering
 * 3D views (GARAGE, ARENA, LAB). Ensures:
 * - Zero `<canvas>` elements and zero Three.js bytes on initial `/` (HOME / P0 Bench) load.
 * - Complete `dispose()` on unmount with tracked GPU resource release (`geometries === 0`, `textures === 0`).
 * - WebGL context-loss overlay isolated from Worker/physics execution.
 */

import type * as THREE from 'three';
import type { MachineIR } from '@forge-arena/assembly';
import type {
  GarageCameraMode,
  GarageQualityPreset,
  GarageViewportHandle,
  GarageViewportOptions,
} from './views/garage-view';
import type { ArenaCameraMode, ArenaGhostOverlaySpec, ArenaBodyPose } from './views/arena-view';
import { resolveCourseForRun } from '@forge-arena/web-worker/open';
import type { CourseData, TerrainMaterialId } from '@forge-arena/render/course-data';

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

const leakStats: ViewportLeakStats = {
  mountCount: 0,
  disposeCount: 0,
  activeViewports: 0,
  lastDisposeMemory: null,
  lastPerfSnapshot: null,
  contextLostCount: 0,
  contextRestoredCount: 0,
};

export function getViewportLeakStats(): ViewportLeakStats {
  return {
    ...leakStats,
    lastDisposeMemory: leakStats.lastDisposeMemory ? { ...leakStats.lastDisposeMemory } : null,
    lastPerfSnapshot: leakStats.lastPerfSnapshot ? { ...leakStats.lastPerfSnapshot } : null,
  };
}

function createContextLostOverlay(hostEl: HTMLElement): HTMLDivElement {
  if(getComputedStyle(hostEl).position==='static')hostEl.style.position = 'relative';
  const overlay = document.createElement('div');
  overlay.className = 'fa-context-loss-overlay';
  overlay.setAttribute('role', 'alert');
  overlay.hidden = true;
  const title = document.createElement('strong');
  title.textContent = 'WebGL コンテキストが一時停止しました';
  const desc = document.createElement('p');
  desc.textContent =
    '観戦描画のみ一時停止しています。物理計算・結果保存は影響を受けません。復旧後に自動で再開します。';
  overlay.append(title, desc);
  hostEl.append(overlay);
  return overlay;
}

function mapGarageCameraMode(mode: GarageCameraMode): 'orbit' | 'side' | 'top' | 'free' {
  switch (mode) {
    case 'side':
      return 'side';
    case 'top':
      return 'top';
    case 'front':
    case 'iso':
    case 'orbit':
    default:
      return 'orbit';
  }
}

export async function mountGarageViewport(
  hostEl: HTMLElement,
  options: GarageViewportOptions,
  onAnnounce?: (text: string, priority?: 'polite' | 'assertive') => void,
): Promise<GarageViewportHandle> {
  const renderMod = await import('@forge-arena/render');

  hostEl.textContent = '';
  const overlay = createContextLostOverlay(hostEl);

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let currentMachineView: InstanceType<typeof renderMod.MachineSceneView> | null = null;
  let cameraCtrl: InstanceType<typeof renderMod.CameraController> | null = null;
  let lastExploded = 0;
  let lastCollisionDebug = false;
  let lastCom = true;
  let lastAxes = true;
  let lastSelectedPart: string | null = null;
  let disposed = false;

  const engine = new renderMod.ViewportEngine({
    container: hostEl,
    qualityPreset: options.initialQuality ?? 'standard',
    hudUpdateHz: 6,
    onContextLost: () => {
      leakStats.contextLostCount += 1;
      overlay.hidden = false;
      onAnnounce?.('WebGLコンテキストが失われました。観戦描画を一時停止しています。', 'assertive');
    },
    onContextRestored: () => {
      leakStats.contextRestoredCount += 1;
      overlay.hidden = true;
      onAnnounce?.('WebGLコンテキストが復旧しました。', 'polite');
    },
    onError: (err) => {
      if (err.code === 'CONTEXT_LOST') return;
      overlay.hidden = false;
      overlay.textContent = `3D ビューポート初期化不可 (${err.code}): ${err.message}`;
      onAnnounce?.(`3Dビューポートエラー: ${err.code}`, 'assertive');
    },
    onFrame: (dtMs) => {
      cameraCtrl?.update(dtMs / 1000);
    },
    onHudPerfUpdate: (snap) => {
      leakStats.lastPerfSnapshot = {
        estimatedFps: snap.estimatedFps,
        frameIntervalP95Ms: snap.frameIntervalMs.p95,
        cpuRenderP95Ms: snap.cpuRenderMs.p95,
        drawCalls: snap.drawCalls,
        triangles: snap.triangles,
        gpuTimerAvailable: snap.gpuTimerAvailable,
        gpuTimeMs: snap.gpuTimeMs,
        jsHeapUsedBytes: snap.jsHeapUsedBytes,
        geometries: snap.gpuAssets.geometries,
        textures: snap.gpuAssets.textures,
      };
    },
  });

  leakStats.mountCount += 1;
  leakStats.activeViewports += 1;

  const canvas = engine.getCanvas();
  if (canvas) {
    cameraCtrl = new renderMod.CameraController(
      engine.getCamera() as THREE.PerspectiveCamera,
      canvas,
      {
        initialMode: mapGarageCameraMode(options.initialCameraMode ?? 'orbit'),
        reducedMotion,
        onPick: (ndcX, ndcY) => {
          if (!currentMachineView || !cameraCtrl) return;
          const picked = cameraCtrl.pickPart(ndcX, ndcY, currentMachineView.getPickableObjects());
          lastSelectedPart = picked;
          currentMachineView.setSelectedPart(picked);
          options.onPartSelect?.(picked);
        },
      },
    );
    cameraCtrl.resetView(0.9, [0, 0.25, 0]);
  }

  engine.start();

  const applyMachineOptions = (): void => {
    if (!currentMachineView) return;
    currentMachineView.setExplodedFactor(lastExploded);
    currentMachineView.setCollisionDebug(lastCollisionDebug);
    currentMachineView.setShowCom(lastCom);
    currentMachineView.setShowAxes(lastAxes);
    currentMachineView.setSelectedPart(lastSelectedPart);
  };

  const handle: GarageViewportHandle = {
    setMachine(ir: MachineIR | null): void {
      if (disposed) return;
      if (currentMachineView) {
        engine.scene.remove(currentMachineView.getGroup());
        currentMachineView.dispose();
        currentMachineView = null;
      }
      if (!ir) return;
      currentMachineView = new renderMod.MachineSceneView(ir);
      engine.scene.add(currentMachineView.getGroup());
      applyMachineOptions();

      const com = ir.metrics.centerOfMass;
      const env = ir.metrics.envelopeM;
      const radius = Math.max(0.5, 0.5 * Math.hypot(env[0], env[1], env[2]));
      cameraCtrl?.resetView(radius, [com[0], com[1], com[2]]);
      engine.updateShadowTarget({ x: com[0], y: com[1], z: com[2] });
      engine.renderOnce();
    },

    setExplodedFactor(factor: number): void {
      lastExploded = factor;
      currentMachineView?.setExplodedFactor(factor);
    },

    setCollisionDebug(enabled: boolean): void {
      lastCollisionDebug = enabled;
      currentMachineView?.setCollisionDebug(enabled);
    },

    setComMarker(enabled: boolean): void {
      lastCom = enabled;
      currentMachineView?.setShowCom(enabled);
    },

    setAxesVisible(enabled: boolean): void {
      lastAxes = enabled;
      currentMachineView?.setShowAxes(enabled);
    },

    setSelectedPart(partId: string | null): void {
      lastSelectedPart = partId;
      currentMachineView?.setSelectedPart(partId);
    },

    resetCamera(): void {
      cameraCtrl?.resetView();
      engine.renderOnce();
    },

    setCameraMode(mode: GarageCameraMode): void {
      cameraCtrl?.setMode(mapGarageCameraMode(mode));
      if (cameraCtrl && (mode === 'front' || mode === 'iso' || mode === 'orbit')) {
        const ctrlWithPreset = cameraCtrl as typeof cameraCtrl & {
          setOrbitPreset?: (preset: 'front' | 'iso' | 'orbit') => void;
        };
        if (typeof ctrlWithPreset.setOrbitPreset === 'function') {
          ctrlWithPreset.setOrbitPreset(mode);
        } else {
          // Safe fallback when CameraController does not expose setOrbitPreset
          const cam = cameraCtrl.getCamera();
          const dist = Math.max(1.2, cam.position.length() || 2.5);
          if (mode === 'front') {
            cam.position.set(0, dist * 0.25, -dist);
          } else if (mode === 'iso') {
            cam.position.set(dist * 0.65, dist * 0.55, dist * 0.65);
          } else {
            cameraCtrl.resetView();
          }
          cam.lookAt(0, 0.25, 0);
          cam.updateMatrixWorld();
        }
      }
      engine.renderOnce();
    },

    setQualityPreset(preset: GarageQualityPreset): void {
      engine.setQualityPreset(preset);
    },

    resize(): void {
      const rect = hostEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        engine.resize(rect.width, rect.height);
        cameraCtrl?.resize(rect.width, rect.height);
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      cameraCtrl?.dispose();
      cameraCtrl = null;
      if (currentMachineView) {
        engine.scene.remove(currentMachineView.getGroup());
        currentMachineView.dispose();
        currentMachineView = null;
      }
      const mem = engine.dispose({ forceContextLoss: true });
      overlay.remove();
      leakStats.disposeCount += 1;
      leakStats.activeViewports = Math.max(0, leakStats.activeViewports - 1);
      leakStats.lastDisposeMemory = mem;
    },
  };

  return handle;
}

/** Render the exact terrain mesh sent to Rapier, not a second independent generator. */
function canonicalRenderCourse(courseId: string, seed?: number): CourseData {
  const c = resolveCourseForRun(courseId,seed).course;
  const friction: Record<TerrainMaterialId,number> = { asphalt:0.85,rock:0.75,gravel:0.55,wet:0.35 };
  const vertices = Array.from({length:c.terrain.combinedVertices.length/3},(_,i)=>[
    c.terrain.combinedVertices[3*i]!,c.terrain.combinedVertices[3*i+1]!,c.terrain.combinedVertices[3*i+2]!,
  ] as const);
  const triangles = Array.from({length:c.terrain.combinedIndices.length/3},(_,i)=>({
    indices:[c.terrain.combinedIndices[3*i]!,c.terrain.combinedIndices[3*i+1]!,c.terrain.combinedIndices[3*i+2]!] as const,
    material:c.terrain.samples[Math.floor(i/2)]!.material,
  }));
  return {
    version:'1.0',id:c.id,name:c.id,kind:c.kind,lengthM:c.lengthM,runoutM:c.terrain.totalLengthM,widthM:c.widthM,
    seed:c.kind==='competition'?(seed??101):null,
    startPose:{sM:c.startPose.spawnSM,position:[c.startPose.spawnXM,c.startPose.groundYM,-c.startPose.spawnSM],rotation:[0,0,0,1]},
    terrain:{sampleStepMm:c.terrain.sampleStepMm,sampleCount:c.terrain.samples.length,heightsMm:c.terrain.samples.map(s=>s.heightMm),
      materialZones:c.terrain.segments.map(s=>({startM:s.startSM,endM:s.endSM,startSampleIndex:Math.round(s.startSM*1000/c.terrain.sampleStepMm),endSampleIndex:Math.round(s.endSM*1000/c.terrain.sampleStepMm),material:s.material,friction:friction[s.material]})),
      vertices,triangles},
    obstacles:c.obstacles.map(o=>o.type==='box'?{...o,center:[o.xM,o.yM,-o.sM],size:[o.widthM,o.heightM,o.depthM],friction:friction[o.material]}:
      {...o,position:[o.xM,o.groundYM,-o.sM],triangles:Array.from({length:o.indices.length/3},(_,i)=>[o.indices[3*i]!,o.indices[3*i+1]!,o.indices[3*i+2]!] as const),friction:friction[o.material]}),
    gates:c.gates,limits:{widthHalfM:c.limits.halfWidthM,oobTolM:c.limits.boundaryToleranceM,fallY:c.limits.fallPlaneYM,oobMaxAccumulatedTicks:c.limits.maxOutOfBoundsTicks},
  };
}

export interface ArenaPlaybackGhostState {
  readonly runId: string;
  readonly slotNumber: number;
  readonly unreached: boolean;
  readonly progress?: number;
  readonly bodyPos?: readonly [number, number, number];
  readonly bodyQuat?: readonly [number, number, number, number];
  readonly physicalPlayback?: boolean;
  readonly bodyPoses?: readonly ArenaBodyPose[];
  readonly machineIr?: MachineIR;
}

export interface ArenaPlaybackFrameOptions {
  readonly progress?: number;
  readonly bodyPos?: readonly [number, number, number];
  readonly bodyQuat?: readonly [number, number, number, number];
  readonly physicalPlayback?: boolean;
  readonly bodyPoses?: readonly ArenaBodyPose[];
  readonly machineIr?: MachineIR;
  readonly courseId?: string;
  readonly courseSeed?: number;
  readonly ghostStates?: readonly ArenaPlaybackGhostState[];
}

export interface GridCar {ir:MachineIR;color:string;painted:boolean}
export interface ArenaViewportController {
  startGrid?(cars:GridCar[]):void;
  updateGrid?(lanes:import('@forge-arena/web-worker/open').GridLane[]):void;
  focusGrid?(index:number):void;
  stopGrid?():void;
  setLivery?(enabled:boolean):void;
  setMoving?(moving:boolean):void;
  setMachine(ir: MachineIR | null): void;
  setCourse(courseId: string, seed?: number): void;
  setCameraMode(mode: ArenaCameraMode): void;
  setQualityPreset(preset: GarageQualityPreset): void;
  updatePlaybackFrame(
    tick: number,
    timeS: number,
    ghosts: readonly ArenaGhostOverlaySpec[],
    options?: ArenaPlaybackFrameOptions,
  ): void;
  dispose(): void;
}

export async function mountArenaViewport(
  hostEl: HTMLElement,
  initialQuality: GarageQualityPreset,
  initialIr: MachineIR | null,
  onAnnounce?: (text: string, priority?: 'polite' | 'assertive') => void,
  open = false,
): Promise<ArenaViewportController> {
  const renderMod = await import('@forge-arena/render');

  hostEl.textContent = '';
  const overlay = createContextLostOverlay(hostEl);

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let courseData = canonicalRenderCourse('practice-01');
  let currentCourseKey = 'practice-01:fixed';
  let courseView: InstanceType<typeof renderMod.CourseSceneView> | null = null;
  let machineView: InstanceType<typeof renderMod.MachineSceneView> | null = null;
  let currentIr: MachineIR | null = initialIr;
  let cameraCtrl: InstanceType<typeof renderMod.CameraController> | null = null;
  const ghostViews = new Map<string, InstanceType<typeof renderMod.MachineSceneView>>();
  let disposed = false;

  // Limit fill rate only while following a live car, after a sustained
  // deficit. The DOM controls and readouts always remain at native resolution.
  let moving=false,slowFrames=0,fastFrames=0;
  const budget=(dt:number)=>{
    if(!moving||dt<=0)return;
    slowFrames=dt>1000/30?slowFrames+1:0;
    fastFrames=dt<1000/55?fastFrames+1:0;
    if(slowFrames<6&&fastFrames<90)return;
    const renderer=engine.getRenderer();
    if(renderer){
      const full=Math.min(window.devicePixelRatio||1,1.5);
      const ratio=renderer.getPixelRatio();
      const next=slowFrames>=6?Math.max(full*.75,ratio*.85):Math.min(full,ratio*1.1);
      if(Math.abs(next-ratio)>.001)renderer.setPixelRatio(next);
    }
    slowFrames=fastFrames=0;
  };
  const engine = new renderMod.ViewportEngine({
    container: hostEl,
    qualityPreset: initialQuality,
    backgroundColor:open?0x23384b:undefined,
    shadowBoundsHalfExtent:open?6:undefined,
    hudUpdateHz: 6,
    onContextLost: () => {
      leakStats.contextLostCount += 1;
      overlay.hidden = false;
      onAnnounce?.('ARENA WebGLコンテキストが一時停止しました。', 'assertive');
    },
    onContextRestored: () => {
      leakStats.contextRestoredCount += 1;
      overlay.hidden = true;
      onAnnounce?.('ARENA WebGLコンテキストが復旧しました。', 'polite');
    },
    onError: (err) => {
      if (err.code === 'CONTEXT_LOST') return;
      overlay.hidden = false;
      overlay.textContent = `3D ARENA ビューポート初期化不可 (${err.code}): ${err.message}`;
      onAnnounce?.(`ARENA 3Dビューポートエラー: ${err.code}`, 'assertive');
    },
    onFrame: (dtMs) => {
      budget(dtMs);
      if(grid){
        engine.updateShadowTarget(grid.camera(engine.getCamera() as THREE.PerspectiveCamera));
        return;
      }
      cameraCtrl?.update(dtMs / 1000);
    },
    onHudPerfUpdate: (snap) => {
      leakStats.lastPerfSnapshot = {
        estimatedFps: snap.estimatedFps,
        frameIntervalP95Ms: snap.frameIntervalMs.p95,
        cpuRenderP95Ms: snap.cpuRenderMs.p95,
        drawCalls: snap.drawCalls,
        triangles: snap.triangles,
        gpuTimerAvailable: snap.gpuTimerAvailable,
        gpuTimeMs: snap.gpuTimeMs,
        jsHeapUsedBytes: snap.jsHeapUsedBytes,
        geometries: snap.gpuAssets.geometries,
        textures: snap.gpuAssets.textures,
      };
    },
  });

  let grid:ReturnType<typeof import('./race-art').parallelTrack>|undefined;
  const art=open?await import('./race-art'):null;
  // Gate text is rasterized only once. Start loading the face before painting,
  // and keep the canvas fallback usable if the font is unavailable.
  if(art&&document.fonts)await document.fonts.load('88px "Arena Timing"').catch(()=>[]);
  const artwork=art ? {paintAsphalt:art.createAsphaltPainter(),paintGate:art.paintGate} : undefined;
  const removeSky=art?.skyline(engine.scene);
  let removeCanyon=art?.canyon(engine.scene,courseData,renderMod.sampleCourseTerrainHeight);
  let removePaint:(()=>void)|undefined;
  let paintEnabled=open;
  const updateCanyon=()=>{
    removeCanyon?.();
    removeCanyon=art?.canyon(engine.scene,courseData,renderMod.sampleCourseTerrainHeight);
  };
  if(open){
    const lights=engine.getLighting();
    lights.hemisphereLight.intensity=1.75;
    lights.hemisphereLight.groundColor.set(0xffc894);
    lights.keyLight.intensity=3.05;
    lights.keyLight.color.set(0xffe5c5);
    const cam=engine.getCamera() as THREE.PerspectiveCamera;
    cam.fov=54;cam.near=.035;cam.updateProjectionMatrix();
  }
  leakStats.mountCount += 1;
  leakStats.activeViewports += 1;

  courseView = new renderMod.CourseSceneView(courseData,artwork);
  engine.scene.add(courseView.group);

  const rebuildMachine = (ir: MachineIR | null): void => {
    removePaint?.();removePaint=undefined;
    if (machineView) {
      engine.scene.remove(machineView.getGroup());
      machineView.dispose();
      machineView = null;
    }
    currentIr = ir;
    if (!ir) return;
    machineView = new renderMod.MachineSceneView(ir);
    if(paintEnabled)removePaint=art?.livery(machineView.getGroup(),ir);
    machineView.setShowCom(false);
    machineView.setShowAxes(false);
    engine.scene.add(machineView.getGroup());
  };

  rebuildMachine(initialIr);

  const canvas = engine.getCanvas();
  if (canvas) {
    cameraCtrl = new renderMod.CameraController(
      engine.getCamera() as THREE.PerspectiveCamera,
      canvas,
      {
        initialMode: 'chase',
        chasePolar:open?1.47:undefined,
        reducedMotion,
      },
    );
    cameraCtrl.setFollowTarget([0, 0.35, -2.0], [0, 0, -1]);
    cameraCtrl.resetView(open?0.66:2.5, [0, 0.35, -2.0]);
    if(open){
      cameraCtrl.setReducedMotion(true);
      cameraCtrl.setReducedMotion(reducedMotion);
    }
  }

  // Stop issuing identical draws while the designer is reading or editing.
  // Keep the full quality and animation cadence whenever the view changes.
  let idleTimer:number|undefined;
  const wake=()=>{
    if(disposed)return;
    engine.start();
    if(open){
      window.clearTimeout(idleTimer);
      idleTimer=window.setTimeout(()=>engine.stop(),1500);
    }
  };
  const events=new AbortController();
  let portrait=hostEl.clientHeight>hostEl.clientWidth;
  const resize=open?new ResizeObserver(()=>{
    const next=hostEl.clientHeight>hostEl.clientWidth;
    if(next!==portrait&&cameraCtrl?.getMode()==='chase'){
      cameraCtrl.resize(hostEl.clientWidth,hostEl.clientHeight);
      cameraCtrl.resetView(.66);
    }
    portrait=next;wake();
  }):null;
  if(open){
    resize?.observe(hostEl);
    for(const type of ['pointerdown','pointermove','wheel','webglcontextrestored']){
      canvas?.addEventListener(type,wake,{signal:events.signal,passive:true});
    }
    window.addEventListener('keydown',wake,{signal:events.signal});
    document.addEventListener('visibilitychange',wake,{signal:events.signal});
  }
  wake();

  const clearGhosts = (): void => {
    for (const gv of ghostViews.values()) {
      engine.scene.remove(gv.getGroup());
      gv.dispose();
    }
    ghostViews.clear();
  };

  return {
    startGrid(cars){
      if(!courseView||!art||grid||disposed)throw Error('3D コースを準備中です');
      removeCanyon?.();removeCanyon=undefined;
      grid=art.parallelTrack(engine.scene,courseView.group,courseData,cars,hostEl);
      courseView.group.visible=false;
      if(machineView)machineView.getGroup().visible=false;
      wake();
    },
    updateGrid(lanes){grid?.update(lanes);wake();},
    focusGrid(index){grid?.focus(index);wake();},
    stopGrid(){
      if(!grid)return;
      grid.dispose();grid=undefined;
      if(courseView)courseView.group.visible=true;
      if(machineView)machineView.getGroup().visible=true;
      updateCanyon();wake();
    },
    setMoving(active:boolean){
      if(disposed||!open||moving===active)return;
      moving=active;slowFrames=fastFrames=0;
      if(!active){engine.resize();wake();}
    },
    setLivery(enabled:boolean){
      if(disposed||!art||enabled===paintEnabled)return;
      paintEnabled=enabled;removePaint?.();
      removePaint=enabled&&machineView&&currentIr?art.livery(machineView.getGroup(),currentIr):undefined;
      wake();
    },
    setMachine(ir: MachineIR | null): void {
      if (disposed) return;
      rebuildMachine(ir);
      engine.renderOnce();
    },

    setCourse(courseId: string, seed?: number): void {
      if (disposed) return;
      if (courseView) {
        engine.scene.remove(courseView.group);
        courseView.dispose();
      }
      courseData = canonicalRenderCourse(courseId, seed);updateCanyon();
      currentCourseKey = courseId + ':' + (seed ?? (courseData.kind === 'competition' ? 101 : 'fixed'));
      courseView = new renderMod.CourseSceneView(courseData,artwork);
      engine.scene.add(courseView.group);
      engine.renderOnce();
    },

    setCameraMode(mode: ArenaCameraMode): void {
      if (disposed) return;
      wake();
      cameraCtrl?.setMode(mode);
    },

    setQualityPreset(preset: GarageQualityPreset): void {
      if (disposed) return;
      engine.setQualityPreset(preset);
    },

    updatePlaybackFrame(
      _tick: number,
      _timeS: number,
      ghosts: readonly ArenaGhostOverlaySpec[],
      options?: ArenaPlaybackFrameOptions,
    ): void {
      if (disposed) return;

      wake();
      if (options?.courseId) {
        const key = options.courseId + ':' + (options.courseSeed ?? (options.courseId === 'practice-01' || options.courseId.startsWith('lab-') ? 'fixed' : 101));
        if (key !== currentCourseKey) {
          const next = canonicalRenderCourse(options.courseId, options.courseSeed);
          if (courseView) { engine.scene.remove(courseView.group); courseView.dispose(); }
          courseData = next; currentCourseKey = key;updateCanyon();
          courseView = new renderMod.CourseSceneView(courseData,artwork); engine.scene.add(courseView.group);
        }
      }
      if (options?.machineIr && options.machineIr !== currentIr) rebuildMachine(options.machineIr);
      const startS = 2;
      const spanM = Math.max(1, courseData.lengthM - startS);
      const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

      let px: number;
      let py: number;
      let pz: number;
      let s: number;
      if (options?.bodyPos) {
        px = options.bodyPos[0];
        py = options.bodyPos[1];
        pz = options.bodyPos[2];
        s = Math.max(0, -pz);
      } else {
        const prog = clamp01(options?.progress ?? 0);
        s = startS + prog * spanM;
        px = 0;
        py = renderMod.sampleCourseTerrainHeight(courseData, s) + (open&&currentIr
          ? Math.max(...currentIr.bodies.flatMap(b=>b.colliders.map(c=>
            (c.shape.kind==='box'?c.shape.size[1]/2:c.shape.radius)-c.worldPosition[1])),0)
          : .25);
        pz = -s;
      }

      const pQuat: [number, number, number, number] = options?.bodyQuat
        ? [options.bodyQuat[0], options.bodyQuat[1], options.bodyQuat[2], options.bodyQuat[3]]
        : [0, 0, 0, 1];

      if (machineView && currentIr) {
        machineView.getGroup().visible = !options?.physicalPlayback || !!options.bodyPoses;
        const bodyPoses = options?.bodyPoses ?? currentIr.bodies.map((b) => ({
          position: [
            px + b.centerOfMass[0],
            py + b.centerOfMass[1],
            pz + b.centerOfMass[2],
          ] as [number, number, number],
          quaternion: pQuat,
        }));
        if (machineView.getGroup().visible) machineView.applyBodyPoses(bodyPoses);
      }

      const gateIdx = courseData.gates.findIndex((g) => s < g.sM);
      courseView?.highlightGate(gateIdx === -1 ? courseData.gates.length : gateIdx);

      cameraCtrl?.setFollowTarget([px, py+(open ? .175 : 0), pz], open&&!options?.physicalPlayback?[0.33,0,-0.944]:[0,0,-1]);
      engine.updateShadowTarget({ x: px, y: py, z: pz });

      const activeIds = new Set(ghosts.map((g) => g.runId));
      for (const [id, gv] of ghostViews.entries()) {
        if (!activeIds.has(id)) {
          engine.scene.remove(gv.getGroup());
          gv.dispose();
          ghostViews.delete(id);
        }
      }

      const ghostStateById = new Map<string, ArenaPlaybackGhostState>();
      if (options?.ghostStates) {
        for (const gs of options.ghostStates) {
          ghostStateById.set(gs.runId, gs);
        }
      }

      if (currentIr) {
        for (const ghost of ghosts) {
          const gState = ghostStateById.get(ghost.runId);
          let gv = ghostViews.get(ghost.runId);
          if (!gv) {
            if (gState?.physicalPlayback && !gState.machineIr) continue;
            gv = new renderMod.MachineSceneView(gState?.machineIr ?? currentIr);
            gv.setGhostMode(ghost.slotNumber);
            engine.scene.add(gv.getGroup());
            ghostViews.set(ghost.runId, gv);
          }

          const isUnreached = (gState ? gState.unreached : ghost.unreached) || (gState?.physicalPlayback === true && !gState.bodyPoses);
          if (isUnreached) {
            gv.getGroup().visible = false;
            continue;
          }

          gv.getGroup().visible = true;
          let gx: number;
          let gy: number;
          let gz: number;
          if (gState?.bodyPos) {
            gx = gState.bodyPos[0];
            gy = gState.bodyPos[1];
            gz = gState.bodyPos[2];
          } else {
            const gProg = clamp01(gState?.progress ?? options?.progress ?? 0);
            const gS = startS + gProg * spanM;
            gx = ghost.slotNumber % 2 === 0 ? 0.02 : -0.02;
            gy = renderMod.sampleCourseTerrainHeight(courseData, gS) + 0.25;
            gz = -gS;
          }
          const gQuat: [number, number, number, number] = gState?.bodyQuat
            ? [gState.bodyQuat[0], gState.bodyQuat[1], gState.bodyQuat[2], gState.bodyQuat[3]]
            : [0, 0, 0, 1];

          const ghostPoses = gState?.bodyPoses ?? currentIr.bodies.map((b) => ({
            position: [
              gx + b.centerOfMass[0],
              gy + b.centerOfMass[1],
              gz + b.centerOfMass[2],
            ] as [number, number, number],
            quaternion: gQuat,
          }));
          gv.applyBodyPoses(ghostPoses);
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      grid?.dispose();removePaint?.();removeCanyon?.();removeSky?.();
      events.abort();resize?.disconnect();window.clearTimeout(idleTimer);
      cameraCtrl?.dispose();
      cameraCtrl = null;
      clearGhosts();
      if (machineView) {
        engine.scene.remove(machineView.getGroup());
        machineView.dispose();
        machineView = null;
      }
      if (courseView) {
        engine.scene.remove(courseView.group);
        courseView.dispose();
        courseView = null;
      }
      const mem = engine.dispose({ forceContextLoss: true });
      overlay.remove();
      leakStats.disposeCount += 1;
      leakStats.activeViewports = Math.max(0, leakStats.activeViewports - 1);
      leakStats.lastDisposeMemory = mem;
    },
  };
}
