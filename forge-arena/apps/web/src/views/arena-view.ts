/**
 * FORGE ARENA — ARENA Screen (Competition Runner, Playback, Multi-Entry Comparison & Replay v2)
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 7.1, 8.2, 8.3, 8.4, 9.1, 9.2, 10.1, 11.
 *
 * - All simulation runs execute through `SimRuntimePort` (zero inline mock generator).
 * - All Replay v2 (FRGRPL2) parsing delegates to `ctx.simRuntime.parseReplay(...)` (zero duplicate codec).
 * - Playback HUD updates are throttled to <= 10 Hz in-place without rebuilding comparison DOM.
 * - Strictly zero `innerHTML` with untrusted strings. All interactive buttons >= 44x44 CSS px.
 */

import { validateAndAssembleMachine, type MachineIR } from '@forge-arena/assembly';
import type { DecodedReplayV2 } from '@forge-arena/render/interpolation';
import { sampleReplayBodyPoses } from '../sim-bridge/p2p3-live-runtime';
import { sha256Hex } from '@forge-arena/math';
import { mountV14RunPanel } from './v14-run-panel';

import type {
  SimRunEvent,
  SimRunHandle,
  SimRuntimeMode,
  SimRuntimePort,
  TelemetrySample as PortTelemetrySample,
} from '../sim-bridge/sim-runtime-port';
import {
  computeSection83Score,
  toCanonicalResultJson,
  type AppStore,
  type CompetitionDivision,
  type LocalVerificationStatus,
  type StoredReplayRecord,
  type StoredRunRecord,
  type TelemetryEvent,
  type TelemetryEventKind,
  type TelemetrySample,
} from '../state/app-store';

// ============================================================================
// Public Types & Constants
// ============================================================================

export type ArenaCourseId =
  | 'practice-01'
  | 'hill'
  | 'step'
  | 'grip'
  | 'offset'
  | 'mixed';

export type ArenaCameraMode = 'chase' | 'orbit' | 'top' | 'side';

export type ArenaPlaybackSpeed = 0.25 | 0.5 | 1 | 2;

export type ArenaComparisonSyncMode = 'tick' | 'distance';

export interface ArenaCoursePreset {
  readonly id: ArenaCourseId;
  readonly label: string;
  readonly isFixed: boolean;
  readonly description: string;
}

export const ARENA_COURSE_PRESETS: readonly ArenaCoursePreset[] = [
  {
    id: 'practice-01',
    label: 'practice-01 (公開練習・固定コース / seedなし)',
    isFixed: true,
    description: '平地4m→18.4°登坂→段差0.08m→下り→交互突起→岩場→ゴール40m',
  },
  {
    id: 'hill',
    label: 'hill (本番生成器: 登坂中心)',
    isFixed: false,
    description: 'H: 2000-2600mm, step: 50-80mm, B/R: 70-100%',
  },
  {
    id: 'step',
    label: 'step (本番生成器: 段差中心)',
    isFixed: false,
    description: 'H: 1000-1600mm, step: 100-160mm, B/R: 100-130%',
  },
  {
    id: 'grip',
    label: 'grip (本番生成器: 低摩擦 wet)',
    isFixed: false,
    description: 'H: 1000-1600mm, s=4-20m wet材質',
  },
  {
    id: 'offset',
    label: 'offset (本番生成器: 左右非対称)',
    isFixed: false,
    description: 'H: 1400-2000mm, x jitter: ±200mm',
  },
  {
    id: 'mixed',
    label: 'mixed (本番生成器: 混合)',
    isFixed: false,
    description: 'H: 1600-2400mm, s=14-20m wet, B/R: 100-140%',
  },
];

export const ARENA_FIXTURE_MODE_BANNER =
  'TYPED FIXTURE MODE (P2/P3 NOT CONNECTED — Real Integration Gate: NOT_RUN)' as const;

export interface ArenaGhostOverlaySpec {
  readonly runId: string;
  readonly machineName: string;
  readonly slotNumber: number;
  readonly lineStyle: 'solid' | 'dashed' | 'dotted' | 'dash-dot';
  readonly colorHex: string;
  readonly activeTick: number | null;
  readonly unreached: boolean;
}

export interface ArenaQueueEntry {
  readonly queueId: string;
  readonly machineName: string;
  readonly rawJson: string;
  readonly division: CompetitionDivision;
  readonly courseId: ArenaCourseId;
  /** Strictly undefined for fixed courses (e.g. practice-01) per Section 9 & 12. */
  readonly seed?: number;
  status: 'queued' | 'running' | 'done' | 'aborted' | 'failed';
  runId: string | null;
}

export type ArenaBodyPose = { readonly position: readonly [number,number,number]; readonly quaternion: readonly [number,number,number,number] };
export interface ArenaPlaybackGhostFrameState {
  readonly runId: string;
  readonly slotNumber: number;
  readonly unreached: boolean;
  readonly progress: number;
  readonly bodyPos?: readonly [number, number, number];
  readonly bodyQuat?: readonly [number, number, number, number];
  readonly physicalPlayback?: boolean;
  readonly bodyPoses?: readonly ArenaBodyPose[];
  readonly machineIr?: MachineIR;
}

export interface ArenaViewContext {
  readonly store: AppStore;
  readonly simRuntime: SimRuntimePort;
  readonly onMountViewport?: (viewportEl: HTMLElement) => void;
  readonly onUnmountViewport?: (viewportEl: HTMLElement) => void;
  readonly onCameraModeChange?: (mode: ArenaCameraMode) => void;
  readonly onCourseChange?: (courseId: ArenaCourseId, seed?: number) => void;
  readonly onPlaybackFrame?: (info: {
    runId: string | null;
    tick: number;
    timeS: number;
    progress: number;
    bodyPos?: readonly [number, number, number];
    bodyQuat?: readonly [number, number, number, number];
    physicalPlayback?: boolean;
    bodyPoses?: readonly ArenaBodyPose[];
    machineIr?: MachineIR;
    courseId?: string;
    courseSeed?: number;
    ghosts: readonly ArenaGhostOverlaySpec[];
    ghostStates: readonly ArenaPlaybackGhostFrameState[];
  }) => void;
  readonly onNavigate?: (route: 'analysis' | 'ranking' | 'garage' | 'spec') => void;
}

export interface ArenaViewHandle {
  update(): void;
  dispose(): void;
  getViewportElement(): HTMLElement;
}

// ============================================================================
// Pure Helpers
// ============================================================================

const HUD_MIN_INTERVAL_MS = 100; // <= 10 Hz HUD refresh (Section 10.1)

/**
 * Resolves the honest local verification status for a run produced by `SimRuntimePort`.
 * Only LIVE_P2P3_WORKER runs may be recorded as `host_browser_recalculated`;
 * isolated fixture runs MUST remain `unrecalculated` (Spec Section 8.4 / E-4).
 */
export function resolveRunVerificationStatus(
  runtimeMode: SimRuntimeMode,
): LocalVerificationStatus {
  return runtimeMode === 'LIVE_P2P3_WORKER'
    ? 'host_browser_recalculated'
    : 'unrecalculated';
}

function pitchToQuat(pitchRad: number): readonly [number, number, number, number] {
  const half = (Number.isFinite(pitchRad) ? pitchRad : 0) * 0.5;
  return [Math.sin(half), 0, 0, Math.cos(half)];
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 96) : 'run';
}

/**
 * Finds the first tick where `run` reached `targetProgress` (Section 11 Distance-Sync).
 * Returns `{ tick: null, unreached: true }` if the run never legally reached `targetProgress`.
 */
export function computeDistanceSyncTick(
  run: StoredRunRecord,
  targetProgress: number,
): { tick: number | null; unreached: boolean } {
  if (run.telemetry.length === 0) {
    return { tick: null, unreached: true };
  }
  for (const sample of run.telemetry) {
    if (sample.progress >= targetProgress) {
      return { tick: sample.tick, unreached: false };
    }
  }
  return { tick: null, unreached: true };
}

function mapPortEventKind(kind: SimRunEvent['kind']): TelemetryEventKind {
  switch (kind) {
    case 'gate':
    case 'stall':
    case 'rollover':
    case 'airborne':
    case 'landing':
    case 'finish':
      return kind;
    case 'oob':
      return 'anomaly';
  }
}

function mapPortTelemetrySample(
  s: PortTelemetrySample,
  dtNumerator: number,
  dtDenominator: number,
  gateIndex: number,
): TelemetrySample {
  const timeS = dtDenominator > 0 ? (s.tick * dtNumerator) / dtDenominator : 0;
  const socPct = s.batterySoc <= 1 ? s.batterySoc * 100 : s.batterySoc;
  return {
    tick: s.tick,
    timeS,
    progress: s.progress,
    speedMs: s.speedMps,
    bodyUpDot: s.bodyUpDot,
    pitchRad: Math.acos(Math.max(-1, Math.min(1, s.bodyUpDot))),
    batterySocPct: Math.max(0, Math.min(100, socPct)),
    batteryRemainingJ: s.batteryRemainingJ ?? Math.max(0, (socPct / 100) * 180000),
    batteryPowerW: s.batteryPowerW,
    motorCurrentA: s.motorCurrentA,
    motorTorqueNm: s.motorTorqueNm,
    motorAvgVoltageV: s.motorCurrentA > 1e-6 ? s.batteryPowerW / s.motorCurrentA : 24,
    contactAnomaly: (s.contactAnomalies ?? 0) > 0,
    constraintAnomaly: (s.constraintAnomalies ?? 0) > 0,
    solverTrials: s.solverTrials,
    airborneS: s.airborneS,
    landingRelVelMs: s.landingRelVelMps,
    landingImpulseNs: s.landingImpulseNs,
    gateIndex,
  };
}

// ============================================================================
// DOM Utility Helpers (No innerHTML, >= 44x44 CSS px buttons)
// ============================================================================

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeButton(label: string, className = 'btn', onClick?: () => void): HTMLButtonElement {
  const btn = el('button', className, label);
  btn.type = 'button';
  btn.style.minWidth = '44px';
  btn.style.minHeight = '44px';
  if (onClick) {
    btn.addEventListener('click', onClick);
  }
  return btn;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const GHOST_STYLES: readonly { style: 'solid' | 'dashed' | 'dotted' | 'dash-dot'; color: string }[] = [
  { style: 'solid', color: '#d9a036' },
  { style: 'dashed', color: '#58b4e6' },
  { style: 'dotted', color: '#7ce2b0' },
  { style: 'dash-dot', color: '#e87fa8' },
];

// ============================================================================
// ARENA View Implementation
// ============================================================================

export function mountArenaView(
  container: HTMLElement,
  ctx: ArenaViewContext,
): ArenaViewHandle {
  container.textContent = '';

  let disposed = false;
  let selectedCourse: ArenaCourseId = 'practice-01';
  let selectedDivision: CompetitionDivision = 'OPEN';
  let cameraMode: ArenaCameraMode = 'chase';
  let playbackSpeed: ArenaPlaybackSpeed = 1;
  let playing = false;
  let currentTick = 0;
  let syncMode: ArenaComparisonSyncMode = 'tick';
  const ghostRunIds = new Set<string>();
  const queue: ArenaQueueEntry[] = [];
  let queueRunning = false;
  let queueAbortRequested = false;
  let activeSimHandle: SimRunHandle | null = null;
  let rafId: number | null = null;
  let lastFrameMs = 0;
  let lastHudUpdateMs = 0;
  let statusNotice = '';

  const root = el('div', 'forge-view forge-arena-view');
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '12px';

  // Prominent honest badge (P2/P3 not connected)
  const fixtureBanner = el(
    'div',
    'banner banner-warning',
    ctx.simRuntime.runtimeMode === 'LIVE_P2P3_WORKER'
      ? `LIVE P2/P3 WORKER MODE (Integration Gate: ${ctx.simRuntime.p2p3IntegrationGate})`
      : ARENA_FIXTURE_MODE_BANNER,
  );
  fixtureBanner.setAttribute('role', 'status');
  fixtureBanner.style.padding = '10px 14px';
  fixtureBanner.style.borderRadius = '6px';
  fixtureBanner.style.border = '1px solid var(--run-border, #84662a)';
  fixtureBanner.style.background = 'var(--run-bg, #292214)';
  fixtureBanner.style.color = 'var(--run-text, #f3cd7a)';
  fixtureBanner.style.fontFamily = 'var(--font-mono, monospace)';
  fixtureBanner.style.fontWeight = '700';
  root.appendChild(fixtureBanner);

  // Top Control Bar: Course, Seed (only for generator presets), Division, Queue actions
  const setupCard = el('section', 'card arena-setup-card');
  setupCard.appendChild(el('h2', 'section-title', 'ARENA 競技実行キュー'));

  const controlsRow = el('div', 'controls-row');
  controlsRow.style.display = 'flex';
  controlsRow.style.flexWrap = 'wrap';
  controlsRow.style.gap = '10px';
  controlsRow.style.alignItems = 'flex-end';

  // Course selector
  const courseWrap = el('label', 'field-label');
  courseWrap.appendChild(el('span', undefined, 'コース選択'));
  const courseSelect = el('select', 'field-select');
  courseSelect.style.minHeight = '44px';
  for (const preset of ARENA_COURSE_PRESETS) {
    const opt = el('option', undefined, preset.label);
    opt.value = preset.id;
    courseSelect.appendChild(opt);
  }
  courseWrap.appendChild(courseSelect);
  controlsRow.appendChild(courseWrap);

  // Seed input (Organizer mode, disabled on fixed course practice-01!)
  const seedWrap = el('label', 'field-label');
  seedWrap.appendChild(el('span', undefined, '生成器Seed (主催者モード / 固定コースは未使用)'));
  const seedInput = el('input', 'field-input');
  seedInput.type = 'number';
  seedInput.min = '1';
  seedInput.max = '4294967295';
  seedInput.value = '101';
  seedInput.style.minHeight = '44px';
  seedInput.disabled = true;
  seedWrap.appendChild(seedInput);
  controlsRow.appendChild(seedWrap);

  // Division selector
  const divWrap = el('label', 'field-label');
  divWrap.appendChild(el('span', undefined, '競技区分 (Section 7.1)'));
  const divSelect = el('select', 'field-select');
  divSelect.style.minHeight = '44px';
  for (const d of ['OPEN', 'DESIGN', 'CONTROL'] as const) {
    const opt = el('option', undefined, d);
    opt.value = d;
    divSelect.appendChild(opt);
  }
  divWrap.appendChild(divSelect);
  controlsRow.appendChild(divWrap);

  const btnEnqueue = makeButton('現在機体をキューに追加', 'btn btn-secondary', () => {
    const st = ctx.store.getState();
    const machine = st.currentMachine;
    if(String(machine.parsedMachine?.schemaVersion)==='1.1'){statusNotice='v1.4機体は上のv1.4リアルタイム走行を使ってください。';renderAll();return;}
    const preset = ARENA_COURSE_PRESETS.find((c) => c.id === selectedCourse)!;
    let seed: number | undefined;
    if (!preset.isFixed) {
      const parsed = Number.parseInt(seedInput.value, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 0xffffffff) {
        statusNotice = 'Seedは 1〜4294967295 の正の整数を指定してください（0は禁止）。';
        renderAll();
        return;
      }
      seed = parsed;
    }

    if (!machine.rawJson || machine.rawJson.trim().length === 0) {
      statusNotice = '機体JSONが未読込です。GARAGEまたはHOMEから機体を読み込んでください。';
      renderAll();
      return;
    }

    const name =
      machine.normalizedMachine?.name ?? machine.parsedMachine?.name ?? 'Loaded Machine';
    queue.push({
      queueId: `q-${Date.now().toString(36)}-${queue.length + 1}`,
      machineName: name,
      rawJson: machine.rawJson,
      division: selectedDivision,
      courseId: selectedCourse,
      // Fixed course run passes NO seed (Section 9 & 12)
      seed: preset.isFixed ? undefined : seed,
      status: 'queued',
      runId: null,
    });
    statusNotice = `${name} を ${selectedCourse} (${selectedDivision}) キューへ追加しました。`;
    renderAll();
  });

  const btnRunQueue = makeButton('順次走行を実行', 'btn btn-primary', () => {
    void runSequentialQueue();
  });

  const btnAbortQueue = makeButton('キュー中断', 'btn btn-danger', () => {
    queueAbortRequested = true;
    activeSimHandle?.abort('USER_ABORT');
    statusNotice = 'キュー中断を要求しました。';
    renderAll();
  });

  // v1.4: real execution is the normal viewing path. Batch and replay are opt-in.
  const liveWrap = el('label', 'field-label');
  const liveInput = el('input');
  liveInput.type = 'checkbox';
  liveInput.checked = true;
  liveInput.setAttribute('aria-label', 'リアルタイム観戦');
  liveWrap.append(liveInput, el('span', undefined, 'リアルタイム観戦（オフで高速バッチ）'));
  const replayWrap = el('label', 'field-label');
  const replayInput = el('input');
  replayInput.type = 'checkbox';
  replayInput.checked = false;
  replayInput.setAttribute('aria-label', 'リプレイ保存');
  replayWrap.append(replayInput, el('span', undefined, 'リプレイ保存（任意）'));
  controlsRow.append(liveWrap, replayWrap, btnEnqueue, btnRunQueue, btnAbortQueue);
  setupCard.appendChild(controlsRow);

  const queueListEl = el('div', 'arena-queue-list');
  setupCard.appendChild(queueListEl);
  const v14Panel = mountV14RunPanel(root, {
    canStart: () => !queueRunning && !disposed && ctx.simRuntime.runtimeMode === 'LIVE_P2P3_WORKER',
    initialMachineJson:String(ctx.store.getState().currentMachine.parsedMachine?.schemaVersion)==='1.1'?ctx.store.getState().currentMachine.rawJson:undefined,
    course: () => ({id:selectedCourse, seed: ARENA_COURSE_PRESETS.find(c=>c.id===selectedCourse)?.isFixed ? undefined : Number(seedInput.value)}),
    onStart: (id,seed) => { pausePlayback(); ctx.onCourseChange?.(id as ArenaCourseId,seed); },
    onPose: (runId,tick,progress,poses,ir,courseId,courseSeed) => {
      const index=ir.bodies.findIndex(b=>b.bodyId===ir.rootBodyId),p=poses[index];
      if(!p||disposed)return;
      ctx.onPlaybackFrame?.({runId,tick,timeS:tick/120,progress,bodyPos:p.position,bodyQuat:p.quaternion,
        bodyPoses:poses,machineIr:ir,physicalPlayback:true,courseId,courseSeed,ghosts:[],ghostStates:[]});
    },
  });
  root.appendChild(setupCard);

  // Main Stage: 3D Viewport + HUD
  const stageGrid = el('div', 'arena-stage-grid');
  stageGrid.style.display = 'grid';
  stageGrid.style.gridTemplateColumns = 'minmax(0, 1fr)';
  stageGrid.style.gap = '12px';

  const viewportCard = el('section', 'card arena-viewport-card');
  const viewportEl = el('div', 'arena-viewport-mount');
  viewportEl.style.width = '100%';
  viewportEl.style.minHeight = '320px';
  viewportEl.style.background = '#0a0c10';
  viewportEl.style.borderRadius = '6px';
  viewportEl.style.position = 'relative';
  // C-11: Isolate touch gestures inside 3D viewport
  viewportEl.style.touchAction = 'none';
  viewportEl.setAttribute('aria-label', 'ARENA 3D Viewport');
  viewportCard.appendChild(viewportEl);

  // Playback & Camera Controls
  const playbackBar = el('div', 'arena-playback-bar');
  playbackBar.style.display = 'flex';
  playbackBar.style.flexWrap = 'wrap';
  playbackBar.style.gap = '8px';
  playbackBar.style.alignItems = 'center';
  playbackBar.style.marginTop = '10px';

  function pausePlayback(): void {
    playing = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  const btnPlayPause = makeButton('再生', 'btn btn-primary', () => {
    if (playing) {
      pausePlayback();
    } else {
      playing = true;
      lastFrameMs = performance.now();
      schedulePlaybackLoop();
    }
    renderPlaybackControls();
  });

  // C-8: Step by exact 1 tick
  const btnStepBack = makeButton('-1 tick', 'btn btn-secondary', () => {
    pausePlayback();
    currentTick = Math.max(0, currentTick - 1);
    emitPlaybackFrame();
    updateHudInPlace();
    renderPlaybackControls();
  });

  const btnStepFwd = makeButton('+1 tick', 'btn btn-secondary', () => {
    pausePlayback();
    const activeRun = getActiveRun();
    const maxTick = activeRun?.ticks ?? 0;
    currentTick = Math.min(maxTick, currentTick + 1);
    emitPlaybackFrame();
    updateHudInPlace();
    renderPlaybackControls();
  });

  const speedButtons = new Map<ArenaPlaybackSpeed, HTMLButtonElement>();
  for (const spd of [0.25, 0.5, 1, 2] as const) {
    const btn = makeButton(`${spd}x`, 'btn btn-secondary', () => {
      playbackSpeed = spd;
      renderPlaybackControls();
    });
    speedButtons.set(spd, btn);
    playbackBar.appendChild(btn);
  }

  const seekSlider = el('input', 'arena-seek-slider');
  seekSlider.type = 'range';
  seekSlider.min = '0';
  seekSlider.max = '100';
  seekSlider.value = '0';
  seekSlider.style.flex = '1 1 180px';
  seekSlider.style.minHeight = '44px';
  seekSlider.setAttribute('aria-label', 'タイムラインシーク');
  seekSlider.addEventListener('input', () => {
    pausePlayback();
    currentTick = Number.parseInt(seekSlider.value, 10) || 0;
    emitPlaybackFrame();
    updateHudInPlace();
    renderPlaybackControls();
  });

  const cameraBar = el('div', 'arena-camera-bar');
  cameraBar.style.display = 'flex';
  cameraBar.style.flexWrap = 'wrap';
  cameraBar.style.gap = '6px';
  const cameraButtons = new Map<ArenaCameraMode, HTMLButtonElement>();
  for (const mode of ['chase', 'orbit', 'top', 'side'] as const) {
    const labelMap: Record<ArenaCameraMode, string> = {
      chase: '追跡',
      orbit: 'オービット',
      top: '真上',
      side: '側面',
    };
    const btn = makeButton(`カメラ: ${labelMap[mode]}`, 'btn btn-secondary', () => {
      cameraMode = mode;
      ctx.onCameraModeChange?.(mode);
      renderPlaybackControls();
    });
    cameraButtons.set(mode, btn);
    cameraBar.appendChild(btn);
  }

  playbackBar.prepend(btnPlayPause, btnStepBack, btnStepFwd);
  playbackBar.appendChild(seekSlider);
  viewportCard.appendChild(playbackBar);
  viewportCard.appendChild(cameraBar);
  stageGrid.appendChild(viewportCard);

  // C-1: Persistent HUD Panel (updated in-place at <= 10Hz during playback, zero DOM churn)
  const hudCard = el('section', 'card arena-hud-card');
  hudCard.appendChild(el('h3', 'section-title', '走行HUD・スコア内訳 (Section 8.3)'));
  const hudGrid = el('div', 'arena-hud-grid');
  hudGrid.style.display = 'grid';
  hudGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(150px, 1fr))';
  hudGrid.style.gap = '10px';

  function createPersistentKpi(label: string): { val: HTMLElement; sub: HTMLElement } {
    const box = el('div', 'kpi-box');
    box.style.padding = '10px';
    box.style.background = 'var(--bg-surface-alt, #1b2028)';
    box.style.borderRadius = '6px';
    box.appendChild(el('div', 'kpi-label', label));
    const val = el('div', 'kpi-value', '—');
    val.style.fontFamily = 'var(--font-mono, monospace)';
    val.style.fontWeight = '700';
    box.appendChild(val);
    const sub = el('div', 'text-muted', '');
    box.appendChild(sub);
    hudGrid.appendChild(box);
    return { val, sub };
  }

  const hudProgress = createPersistentKpi('進捗');
  const hudTime = createPersistentKpi('シミュレーション時刻');
  const hudReason = createPersistentKpi('終了理由');
  const hudScore = createPersistentKpi('総合スコア');

  hudCard.appendChild(hudGrid);
  stageGrid.appendChild(hudCard);
  root.appendChild(stageGrid);

  // Multi-Entry Comparison & Ghost Overlay Panel
  const cmpCard = el('section', 'card arena-comparison-card');
  const cmpHeader = el('div', 'controls-row');
  cmpHeader.style.display = 'flex';
  cmpHeader.style.flexWrap = 'wrap';
  cmpHeader.style.justifyContent = 'space-between';
  cmpHeader.style.alignItems = 'center';
  cmpHeader.style.gap = '8px';
  cmpHeader.appendChild(el('h3', 'section-title', '複数提出リプレイ比較・ゴースト表示 (別世界表示専用)'));

  const syncButtonsWrap = el('div', 'controls-row');
  syncButtonsWrap.style.display = 'flex';
  syncButtonsWrap.style.gap = '8px';
  const btnTickSync = makeButton('Tick同期 (既定)', 'btn btn-primary', () => {
    syncMode = 'tick';
    renderPlaybackControls();
    renderComparisonList();
    emitPlaybackFrame();
  });
  const btnDistSync = makeButton('距離同期 (到達tick)', 'btn btn-secondary', () => {
    syncMode = 'distance';
    renderPlaybackControls();
    renderComparisonList();
    emitPlaybackFrame();
  });
  syncButtonsWrap.append(btnTickSync, btnDistSync);
  cmpHeader.appendChild(syncButtonsWrap);
  cmpCard.appendChild(cmpHeader);

  const ghostCapNotice = el('p', 'text-muted');
  cmpCard.appendChild(ghostCapNotice);
  const cmpListEl = el('div', 'arena-comparison-list');
  cmpCard.appendChild(cmpListEl);
  root.appendChild(cmpCard);

  // Export & Re-Import Bar (Result JSON & Replay v2 via SimRuntimePort FRGRPL2)
  const ioCard = el('section', 'card arena-io-card');
  ioCard.appendChild(el('h3', 'section-title', 'Result JSON / Replay v2 (FRGRPL2) 出力・再読込'));
  const ioRow = el('div', 'controls-row');
  ioRow.style.display = 'flex';
  ioRow.style.flexWrap = 'wrap';
  ioRow.style.gap = '8px';

  const btnExportResult = makeButton('Result JSON 出力', 'btn btn-secondary', () => {
    const run = getActiveRun();
    if (!run) {
      statusNotice = '出力対象の結果がありません。';
      statusLine.textContent = statusNotice;
      return;
    }
    const canonical = toCanonicalResultJson(run);
    const blob = new Blob([JSON.stringify(canonical, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const safeId = sanitizeFilenameSegment(run.runId);
    triggerDownload(blob, `forge-result-${safeId}.json`);
    statusNotice = `Result JSON (${run.runId}) を出力しました（verified: false）。`;
    statusLine.textContent = statusNotice;
  });

  const btnExportReplay = makeButton('Replay v2 出力 (.forgerp2)', 'btn btn-secondary', () => {
    const run = getActiveRun();
    if (!run) {
      statusNotice = 'リプレイ出力対象がありません。';
      statusLine.textContent = statusNotice;
      return;
    }
    const stored = run.replayHash ? ctx.store.getState().replays[run.replayHash] : undefined;
    if (!stored) {
      statusNotice = 'この走行にはReplay v2 (FRGRPL2) バイナリが保存されていません。';
      statusLine.textContent = statusNotice;
      return;
    }
    const bytes = base64ToBytes(stored.payloadBase64);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
    const safeId = sanitizeFilenameSegment(run.runId);
    triggerDownload(blob, `forge-replay-v2-${safeId}.forgerp2`);
    statusNotice = `Replay v2 (${bytes.byteLength} bytes) を出力しました。`;
    statusLine.textContent = statusNotice;
  });

  const importResultInput = el('input');
  importResultInput.type = 'file';
  importResultInput.accept = '.json,application/json';
  importResultInput.hidden = true;
  importResultInput.addEventListener('change', () => {
    const file = importResultInput.files?.[0];
    if (!file) return;
    file
      .text()
      .then((text) => {
        if (disposed) return;
        const res = ctx.store.importRunsFromJson(text);
        if (res.error) {
          statusNotice = res.error;
        } else {
          const strippedNote =
            res.untrustedVerifiedStripped > 0
              ? ` / 外部のverified主張 ${res.untrustedVerifiedStripped} 件を破棄し「未再計算」に設定`
              : '';
          statusNotice = `Result JSONを ${res.importedCount} 件読込しました（拒否 ${res.rejectedCount} 件${strippedNote}）。`;
        }
        importResultInput.value = '';
        renderAll();
      })
      .catch((err: unknown) => {
        if (disposed) return;
        statusNotice = `Result JSON読込エラー: ${err instanceof Error ? err.message : String(err)}`;
        importResultInput.value = '';
        statusLine.textContent = statusNotice;
      });
  });

  const btnImportResult = makeButton('Result JSON 再読込', 'btn btn-secondary', () => {
    importResultInput.click();
  });

  const importReplayInput = el('input');
  importReplayInput.type = 'file';
  importReplayInput.accept = '.forgerp2,application/octet-stream';
  importReplayInput.hidden = true;
  importReplayInput.addEventListener('change', () => {
    const file = importReplayInput.files?.[0];
    if (!file) return;
    file
      .arrayBuffer()
      .then((buf) => {
        if (disposed) return;
        const bytes = new Uint8Array(buf);
        // Delegate strictly to SimRuntimePort.parseReplay (FRGRPL2 magic + CRC32 + bounds)
        const decoded = ctx.simRuntime.parseReplay(bytes);
        const replayHash = sha256Hex(bytes);
        const meta = decoded.metadata;
        ctx.store.saveReplay({
          replayHash,
          runId: meta.runId,
          formatVersion: 2,
          courseId: meta.courseHash.slice(0, 12),
          machineName: `Replay ${meta.runId}`,
          physicsHash: meta.physicsHash,
          rulesetHash: meta.rulesetHash,
          dtNumerator: meta.dtNumerator,
          dtDenominator: meta.dtDenominator,
          totalTicks: decoded.lastTick,
          truncated: decoded.truncated,
          lastTick: decoded.lastTick,
          byteLength: bytes.byteLength,
          savedAtIso: new Date().toISOString(),
          payloadBase64: bytesToBase64(bytes),
        });
        statusNotice = `Replay v2 (FRGRPL2, runId=${meta.runId}, SHA-256 ${replayHash.slice(0, 12)}…) をCRC32検証済みで読込しました。`;
        importReplayInput.value = '';
        renderAll();
      })
      .catch((err: unknown) => {
        if (disposed) return;
        statusNotice = `Replay v2 検証エラー: ${err instanceof Error ? err.message : String(err)}`;
        importReplayInput.value = '';
        statusLine.textContent = statusNotice;
      });
  });

  const btnImportReplay = makeButton('Replay v2 再読込', 'btn btn-secondary', () => {
    importReplayInput.click();
  });

  const btnGotoAnalysis = makeButton('ANALYSISで詳細分析', 'btn btn-secondary', () => {
    ctx.onNavigate?.('analysis');
    ctx.store.setRoute('analysis');
  });

  ioRow.append(
    btnExportResult,
    btnExportReplay,
    btnImportResult,
    btnImportReplay,
    btnGotoAnalysis,
    importResultInput,
    importReplayInput,
  );
  ioCard.appendChild(ioRow);

  const statusLine = el('p', 'text-secondary');
  statusLine.setAttribute('aria-live', 'polite');
  ioCard.appendChild(statusLine);
  root.appendChild(ioCard);

  container.appendChild(root);
  ctx.onMountViewport?.(viewportEl);

  function parseValidSeed(): number | undefined {
    const preset = ARENA_COURSE_PRESETS.find((p) => p.id === selectedCourse);
    if (!preset || preset.isFixed) return undefined;
    const parsed = Number.parseInt(seedInput.value, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 0xffffffff) {
      return undefined;
    }
    return parsed;
  }

  // Event listeners for selectors
  courseSelect.addEventListener('change', () => {
    selectedCourse = courseSelect.value as ArenaCourseId;
    const preset = ARENA_COURSE_PRESETS.find((p) => p.id === selectedCourse)!;
    seedInput.disabled = preset.isFixed;
    statusNotice = preset.isFixed
      ? '固定コース (practice-01) の実走にはseedを渡しません (Section 9/12)。'
      : `主催者生成コース (${selectedCourse}) — Seedを指定して実行します。`;
    statusLine.textContent = statusNotice;
    ctx.onCourseChange?.(selectedCourse, parseValidSeed());
  });

  seedInput.addEventListener('change', () => {
    const preset = ARENA_COURSE_PRESETS.find((p) => p.id === selectedCourse);
    if (!preset || preset.isFixed) return;
    const seed = parseValidSeed();
    if (seed !== undefined) {
      ctx.onCourseChange?.(selectedCourse, seed);
    }
  });

  divSelect.addEventListener('change', () => {
    selectedDivision = divSelect.value as CompetitionDivision;
  });

  function getMaxGhosts(): number {
    return typeof window !== 'undefined' && window.innerWidth < 900 ? 2 : 4;
  }

  // C-7: Prune ghost overlay set on viewport resize
  const onWindowResize = () => {
    if (disposed) return;
    const maxGhosts = getMaxGhosts();
    if (ghostRunIds.size > maxGhosts) {
      const kept = Array.from(ghostRunIds).slice(0, maxGhosts);
      ghostRunIds.clear();
      for (const id of kept) ghostRunIds.add(id);
      renderComparisonList();
      emitPlaybackFrame();
    } else {
      ghostCapNotice.textContent = `同時ゴースト上限: K<=${maxGhosts} (${maxGhosts === 2 ? 'モバイル' : 'デスクトップ'}) / 現在選択: ${ghostRunIds.size}/${maxGhosts} / 同期方式: ${syncMode === 'tick' ? '経過tick同期' : '合法進捗・距離同期'}`;
    }
  };
  window.addEventListener('resize', onWindowResize);

  function getCompetitionRuns(): StoredRunRecord[] {
    return ctx.store.getState().runs.filter((r) => !r.isLab && !r.isManualPractice);
  }

  function getActiveRun(): StoredRunRecord | null {
    const st = ctx.store.getState();
    const compRuns = getCompetitionRuns();
    if (st.selectedRunId) {
      const found = compRuns.find((r) => r.runId === st.selectedRunId);
      if (found) return found;
    }
    return compRuns[0] ?? null;
  }

  async function runSequentialQueue(): Promise<void> {
    if (queueRunning || disposed || v14Panel.busy) return;
    const pending = queue.filter((q) => q.status === 'queued');
    if (pending.length === 0) {
      btnEnqueue.click();
    }
    if (queue.filter((q) => q.status === 'queued').length === 0) {
      return;
    }

    queueRunning = true;
    queueAbortRequested = false;
    pausePlayback();
    const live = liveInput.checked;
    const recordReplay = replayInput.checked;
    liveInput.disabled = true;
    replayInput.disabled = true;
    renderAll();

    for (const item of queue) {
      if (disposed) break;
      if (item.status !== 'queued') continue;
      if (queueAbortRequested) {
        item.status = 'aborted';
        continue;
      }

      const assembled = validateAndAssembleMachine(item.rawJson);
      if (!assembled.ok) {
        item.status = 'failed';
        statusNotice = `${item.machineName}: 組立検証に失敗しました (${assembled.errors[0]?.code ?? 'INVALID_DESIGN'})。`;
        renderAll();
        continue;
      }

      item.status = 'running';
      ctx.onCourseChange?.(item.courseId, item.seed);
      renderQueue();

      const st = ctx.store.getState();
      const runId = `arena-${item.courseId}-${Date.now().toString(36)}-${Math.floor(Math.random() * 9000 + 1000)}`;
      const courseHash = sha256Hex(
        item.seed !== undefined
          ? `course:${item.courseId}:seed=${item.seed}`
          : `course:${item.courseId}:fixed`,
      );

      const collectedTelemetry: TelemetrySample[] = [];
      const collectedEvents: TelemetryEvent[] = [];
      let gateCount = 0;
      let latestProgress = 0;
      let lastLiveStatusMs = 0;
      const rootIndex = assembled.ir.bodies.findIndex(b => b.bodyId === assembled.ir.rootBodyId);

      const handle = ctx.simRuntime.runMachine(
        {
          runId,
          machineIr: assembled.ir,
          machineJson: item.rawJson,
          hashes: assembled.hashes,
          courseId: item.courseId,
          mode: item.courseId === 'practice-01' ? 'practice' : 'arena',
          rulesetHash: st.activeRulesetHash,
          catalogHash: st.activeCatalogHash,
          courseHash,
          courseSeed: item.seed,
          headless: !live,
          realtimePace: live,
          playbackSpeed: 1,
          recordReplay,
        },
        {
          onSnapshot: (snap) => {
            try {
              if (!live || disposed || activeSimHandle !== handle ||
                  ctx.simRuntime.runtimeMode !== 'LIVE_P2P3_WORKER') return;
              if (snap.bodyCount !== assembled.ir.bodies.length || rootIndex < 0 ||
                  snap.buffer.byteLength < snap.bodyCount * 28) return;
              const values = new Float32Array(snap.buffer, 0, snap.bodyCount * 7);
              const poses: ArenaBodyPose[] = [];
              for (let i = 0; i < snap.bodyCount; i++) {
                const at = i * 7;
                const position = [values[at]!, values[at+1]!, values[at+2]!] as const;
                const quaternion = [values[at+3]!, values[at+4]!, values[at+5]!, values[at+6]!] as const;
                if (![...position,...quaternion].every(Number.isFinite)) return;
                poses.push({ position, quaternion });
              }
              const rootPose = poses[rootIndex]!;
              currentTick = snap.tick;
              // Own the copied poses before recycling the transferred worker buffer.
              ctx.onPlaybackFrame?.({
                runId, tick: snap.tick, timeS: snap.tick / 120, progress: latestProgress,
                bodyPos: rootPose.position, bodyQuat: rootPose.quaternion,
                bodyPoses: poses, machineIr: assembled.ir, physicalPlayback: true,
                courseId: item.courseId, courseSeed: item.seed, ghosts: [], ghostStates: [],
              });
            } finally {
              handle.recycleBuffer({
                runId: snap.runId,
                workerEpoch: snap.workerEpoch,
                poolGeneration: snap.poolGeneration,
                bufferId: snap.bufferId,
                byteLength: snap.buffer.byteLength,
                buffer: snap.buffer,
              });
            }
          },
          onEvent: (ev) => {
            if (ev.kind === 'gate' || ev.kind === 'finish') {
              gateCount += 1;
            }
            collectedEvents.push({
              tick: ev.tick,
              timeS: ev.timeS,
              kind: mapPortEventKind(ev.kind),
              label: ev.message,
              detail: ev.details ? JSON.stringify(ev.details) : `progress=${(ev.progress * 100).toFixed(1)}%`,
              progress: ev.progress,
            });
          },
          onTelemetry: (sample) => {
            collectedTelemetry.push(mapPortTelemetrySample(sample, 1, 120, sample.confirmedGateIndex ?? gateCount));
            latestProgress = sample.progress;
            if (live && !disposed && activeSimHandle === handle) {
              const now = performance.now();
              if (now - lastLiveStatusMs >= 100) {
                lastLiveStatusMs = now;
                statusNotice = `リアルタイム走行中: ${item.machineName} / ${(sample.tick / 120).toFixed(2)}s / ${(sample.progress*100).toFixed(1)}%`;
                statusLine.textContent = statusNotice;
              }
            }
          },
        },
      );

      activeSimHandle = handle;
      let completion;
      try {
        completion = await handle.finished;
      } catch (err) {
        activeSimHandle = null;
        if (disposed) return;
        item.status = 'failed';
        statusNotice = `走行エラー: ${err instanceof Error ? err.message : String(err)}`;
        renderAll();
        continue;
      }
      activeSimHandle = null;
      if (disposed) return;

      const res = completion.result;
      const timeS = res.dtDenominator > 0 ? (res.ticks * res.dtNumerator) / res.dtDenominator : 0;
      const breakdown = res.score === null ? null : computeSection83Score({
        progress: res.progress,
        finished: res.reason === 'FINISHED',
        timeS,
        energyJ: res.energyJ,
        costCr: res.costCr,
      });

      const replayBytes = completion.replayBytes;
      const replayHash = replayBytes ? sha256Hex(replayBytes) : res.replayHash;

      if (replayBytes && replayHash) {
        const replayRecord: StoredReplayRecord = {
          replayHash,
          runId: res.runId,
          formatVersion: 2,
          courseId: item.courseId,
          machineName: item.machineName,
          physicsHash: res.physicsHash,
          rulesetHash: res.rulesetHash,
          dtNumerator: res.dtNumerator,
          dtDenominator: res.dtDenominator,
          totalTicks: res.ticks,
          truncated: res.replayTruncated ?? false,
          lastTick: res.ticks,
          byteLength: replayBytes.byteLength,
          savedAtIso: new Date().toISOString(),
          payloadBase64: bytesToBase64(replayBytes),
        };
        ctx.store.saveReplay(replayRecord);
      }

      const storedRun: StoredRunRecord = {
        resultVersion: '1.2',
        runId: res.runId,
        rawMachineHash: res.rawMachineHash,
        machineHash: res.machineHash,
        physicsHash: res.physicsHash,
        simCoreHash: res.simCoreHash,
        replayHash,
        rulesetHash: res.rulesetHash,
        catalogHash: res.catalogHash,
        engineHash: res.engineHash,
        courseHash: res.courseHash,
        dtNumerator: res.dtNumerator,
        dtDenominator: res.dtDenominator,
        ticks: res.ticks,
        reason: res.reason,
        progress: res.progress,
        energyJ: res.energyJ,
        massKg: res.massKg,
        costCr: res.costCr,
        score: res.score,
        stateDigest: res.stateDigest,
        verified: false,
        machineName: item.machineName,
        machineJson: item.rawJson,
        courseSeed: item.seed,
        courseId: item.courseId,
        competitionId: 'local-competition',
        division: item.division,
        isLab: false,
        isManualPractice: false,
        fixtureMode: res.runtimeMode !== 'LIVE_P2P3_WORKER',
        verificationStatus: resolveRunVerificationStatus(res.runtimeMode),
        recalculatedAtIso:
          res.runtimeMode === 'LIVE_P2P3_WORKER' ? new Date().toISOString() : null,
        createdAtIso: new Date().toISOString(),
        trialBudget: {
          modelName: res.runtimeMode === 'LIVE_P2P3_WORKER' ? 'Local Host Run' : 'Typed Fixture Adapter',
          trialId: 'trial-1',
          practiceRunsUsed: 1,
          maxPracticeRuns: 30,
          humanIntervention: false,
        },
        scoreBreakdown: breakdown,
        telemetry: collectedTelemetry,
        events: collectedEvents,
      };

      ctx.store.addRun(storedRun);
      item.status = res.reason === 'HOST_ABORT' ? 'aborted' : 'done';
      item.runId = storedRun.runId;
      currentTick = live ? res.ticks : 0;
      statusNotice = `走行完了 (${res.runtimeMode}): ${storedRun.machineName} @ ${storedRun.courseId} — score=${res.score?.toFixed(2) ?? 'N/A'} (${res.reason})`;
      renderAll();
    }

    queueRunning = false;
    liveInput.disabled = false;
    replayInput.disabled = false;
    if (!disposed) {
      renderAll();
    }
  }

  function getSampleAtTick(run: StoredRunRecord, tick: number): TelemetrySample | null {
    if (run.telemetry.length === 0) return null;
    let best = run.telemetry[0]!;
    for (const s of run.telemetry) {
      if (s.tick <= tick) best = s;
      else break;
    }
    return best;
  }

  function buildGhostSpecs(): ArenaGhostOverlaySpec[] {
    const active = getActiveRun();
    const activeSample = active ? getSampleAtTick(active, currentTick) : null;
    const refProgress = activeSample?.progress ?? 0;
    const cap = getMaxGhosts();
    const runs = getCompetitionRuns();

    const specs: ArenaGhostOverlaySpec[] = [];
    let slot = 1;
    for (const runId of ghostRunIds) {
      if (specs.length >= cap) break;
      const run = runs.find((r) => r.runId === runId);
      if (!run) continue;
      if (active && (!active.fixtureMode || !run.fixtureMode) && active.courseHash !== run.courseHash) continue;
      const styleInfo = GHOST_STYLES[(slot - 1) % GHOST_STYLES.length]!;
      let ghostTick: number | null = currentTick;
      let unreached = false;
      if (syncMode === 'distance') {
        const res = computeDistanceSyncTick(run, refProgress);
        ghostTick = res.tick;
        unreached = res.unreached;
      } else if (currentTick > run.ticks) {
        ghostTick = run.ticks;
      }
      specs.push({
        runId: run.runId,
        machineName: run.machineName,
        slotNumber: slot,
        lineStyle: styleInfo.style,
        colorHex: styleInfo.color,
        activeTick: ghostTick,
        unreached,
      });
      slot += 1;
    }
    return specs;
  }

  const physicalReplayCache = new Map<string, { replay: DecodedReplayV2; ir: MachineIR } | null>();
  function samplePhysicalRun(run: StoredRunRecord, tick: number): { poses: readonly ArenaBodyPose[]; ir: MachineIR; root: ArenaBodyPose } | null {
    if (run.fixtureMode || !run.replayHash || !run.machineJson) return null;
    let cached = physicalReplayCache.get(run.replayHash);
    if (cached === undefined) {
      try {
        const stored = ctx.store.getState().replays[run.replayHash];
        if (!stored) return null;
        const replay = ctx.simRuntime.parseReplay(base64ToBytes(stored.payloadBase64));
        const assembled = validateAndAssembleMachine(run.machineJson);
        if (!assembled.ok || replay.replayHash !== run.replayHash ||
          replay.metadata.physicsHash !== assembled.hashes.physicsHash ||
          replay.metadata.machineHash !== assembled.hashes.machineHash ||
          replay.metadata.courseHash !== run.courseHash ||
          replay.metadata.bodyCount !== assembled.ir.bodies.length ||
          replay.metadata.bodyMap.some(b => assembled.ir.bodies[b.bodyIndex]?.bodyId !== b.bodyId)) {
          throw new Error('Replay machine or course identity mismatch');
        }
        cached = { replay, ir: assembled.ir };
      } catch { cached = null; }
      if (physicalReplayCache.size >= 5) physicalReplayCache.delete(physicalReplayCache.keys().next().value!);
      physicalReplayCache.set(run.replayHash, cached);
    }
    if (!cached) return null;
    const poses = sampleReplayBodyPoses(cached.replay, tick);
    const rootIndex = cached.replay.metadata.bodyMap.find(b=>b.isRoot)?.bodyIndex;
    const root = rootIndex === undefined ? undefined : poses?.[rootIndex];
    return poses && root ? { poses, ir: cached.ir, root } : null;
  }

  function emitPlaybackFrame(): void {
    if (queueRunning) return;
    const active = getActiveRun();
    const dtNum = active?.dtNumerator ?? 1;
    const dtDen = active?.dtDenominator ?? 120;
    const activeSample = active ? getSampleAtTick(active, currentTick) : null;
    const activeProgress = activeSample
      ? Math.min(1, Math.max(0, activeSample.progress))
      : active && active.ticks > 0
        ? Math.min(1, Math.max(0, (currentTick / active.ticks) * active.progress))
        : 0;
    const physical = active ? samplePhysicalRun(active, currentTick) : null;
    const activeQuat = physical?.root.quaternion ?? (active?.fixtureMode && activeSample ? pitchToQuat(activeSample.pitchRad) : undefined);

    const ghosts = buildGhostSpecs();
    const runs = getCompetitionRuns();
    const ghostStates: ArenaPlaybackGhostFrameState[] = ghosts.map((g) => {
      if (g.unreached || g.activeTick === null) {
        return {
          runId: g.runId,
          slotNumber: g.slotNumber,
          unreached: true,
          progress: 0,
        };
      }
      const gRun = runs.find((r) => r.runId === g.runId);
      const gSample = gRun ? getSampleAtTick(gRun, g.activeTick) : null;
      const physicalGhost = gRun ? samplePhysicalRun(gRun, g.activeTick) : null;
      const gProgress = gSample
        ? Math.min(1, Math.max(0, gSample.progress))
        : gRun && gRun.ticks > 0
          ? Math.min(1, Math.max(0, (g.activeTick / gRun.ticks) * gRun.progress))
          : 0;
      return {
        runId: g.runId,
        slotNumber: g.slotNumber,
        unreached: false,
        progress: gProgress,
        bodyQuat: physicalGhost?.root.quaternion ?? (gRun?.fixtureMode && gSample ? pitchToQuat(gSample.pitchRad) : undefined),
        bodyPos: physicalGhost?.root.position,
        bodyPoses: physicalGhost?.poses,
        machineIr: physicalGhost?.ir,
        physicalPlayback: gRun ? !gRun.fixtureMode : false,
      };
    });

    ctx.onPlaybackFrame?.({
      runId: active?.runId ?? null,
      tick: currentTick,
      timeS: dtDen > 0 ? (currentTick * dtNum) / dtDen : 0,
      progress: activeProgress,
      bodyQuat: activeQuat,
      bodyPos: physical?.root.position,
      bodyPoses: physical?.poses,
      machineIr: physical?.ir,
      physicalPlayback: active ? !active.fixtureMode : false,
      courseId: active && ARENA_COURSE_PRESETS.some(p => p.id === active.courseId) ? active.courseId : undefined,
      courseSeed: active?.courseSeed,
      ghosts,
      ghostStates,
    });
  }

  function schedulePlaybackLoop(): void {
    if (rafId !== null) return;
    const step = (now: number) => {
      rafId = null;
      if (!playing || disposed) return;
      const active = getActiveRun();
      if (!active) {
        pausePlayback();
        renderPlaybackControls();
        return;
      }
      const dtS = Math.min(0.1, Math.max(0, (now - lastFrameMs) / 1000));
      lastFrameMs = now;
      const hz = active.dtDenominator > 0 ? active.dtDenominator / active.dtNumerator : 120;
      currentTick = Math.min(active.ticks, currentTick + Math.max(1, Math.round(dtS * hz * playbackSpeed)));
      if (currentTick >= active.ticks) {
        playing = false;
      }
      emitPlaybackFrame();

      // C-1: Throttle HUD & seek slider DOM updates to <= 10Hz in-place; NEVER rebuild cmpListEl here!
      if (!playing || now - lastHudUpdateMs >= HUD_MIN_INTERVAL_MS) {
        lastHudUpdateMs = now;
        updateHudInPlace();
        seekSlider.value = String(Math.min(currentTick, active.ticks));
        if (!playing) {
          btnPlayPause.textContent = '再生';
        }
      }

      if (playing) {
        rafId = requestAnimationFrame(step);
      }
    };
    rafId = requestAnimationFrame(step);
  }

  function renderQueue(): void {
    queueListEl.textContent = '';
    if (queue.length === 0) {
      queueListEl.appendChild(
        el('p', 'text-muted', 'キューは空です。機体を追加して順次走行を開始してください。'),
      );
      return;
    }
    const ul = el('ul', 'arena-queue-ul');
    ul.style.listStyle = 'none';
    ul.style.padding = '0';
    ul.style.margin = '8px 0 0 0';
    ul.style.display = 'flex';
    ul.style.flexDirection = 'column';
    ul.style.gap = '6px';
    for (const item of queue) {
      const li = el('li', 'arena-queue-item');
      li.style.display = 'flex';
      li.style.justifyContent = 'space-between';
      li.style.gap = '8px';
      li.style.padding = '6px 10px';
      li.style.background = 'var(--bg-surface-alt, #1b2028)';
      li.style.borderRadius = '4px';
      const seedLabel = item.seed !== undefined ? ` / seed=${item.seed}` : ' / fixed (no seed)';
      li.appendChild(
        el('span', undefined, `${item.machineName} — ${item.courseId} (${item.division}${seedLabel})`),
      );
      li.appendChild(el('span', 'badge badge-neutral', item.status.toUpperCase()));
      ul.appendChild(li);
    }
    queueListEl.appendChild(ul);
  }

  function renderPlaybackControls(): void {
    const active = getActiveRun();
    const canReplay = !queueRunning && active !== null && (active.fixtureMode || !!active.replayHash);
    btnPlayPause.disabled = !canReplay;
    btnStepBack.disabled = !canReplay;
    btnStepFwd.disabled = !canReplay;
    seekSlider.disabled = !canReplay;
    btnPlayPause.textContent = playing ? '一時停止' : '再生';
    seekSlider.max = String(active?.ticks ?? 0);
    seekSlider.value = String(Math.min(currentTick, active?.ticks ?? 0));

    for (const [spd, btn] of speedButtons) {
      btn.className = spd === playbackSpeed ? 'btn btn-primary' : 'btn btn-secondary';
    }
    for (const [mode, btn] of cameraButtons) {
      btn.className = mode === cameraMode ? 'btn btn-primary' : 'btn btn-secondary';
    }
    btnTickSync.className = syncMode === 'tick' ? 'btn btn-primary' : 'btn btn-secondary';
    btnDistSync.className = syncMode === 'distance' ? 'btn btn-primary' : 'btn btn-secondary';
  }

  function updateHudInPlace(): void {
    const active = getActiveRun();
    if (!active) {
      hudProgress.val.textContent = '—';
      hudProgress.sub.textContent = 'ARENAで走行を実行してください';
      hudTime.val.textContent = '0.00 s';
      hudTime.sub.textContent = '残り 120.00 s';
      hudReason.val.textContent = 'IDLE';
      hudReason.sub.textContent = '';
      hudScore.val.textContent = '—';
      hudScore.sub.textContent = '';
      return;
    }

    const sample = getSampleAtTick(active, currentTick);
    const elapsedS =
      active.dtDenominator > 0 ? (currentTick * active.dtNumerator) / active.dtDenominator : 0;
    const remainS = Math.max(0, 120 - elapsedS);
    const progPct = ((sample?.progress ?? active.progress) * 100).toFixed(1);
    const gateIdx = sample?.gateIndex ?? (active.reason === 'FINISHED' ? 7 : 0);
    const bd = active.scoreBreakdown;

    hudProgress.val.textContent = `${progPct}%`;
    hudProgress.sub.textContent = `ゲート ${gateIdx} / 7`;
    hudTime.val.textContent = `${elapsedS.toFixed(2)} s`;
    hudTime.sub.textContent = `残り ${remainS.toFixed(2)} s`;
    hudReason.val.textContent = active.reason;
    hudReason.sub.textContent = active.fixtureMode ? 'TYPED FIXTURE' : 'LIVE';
    hudScore.val.textContent = active.score !== null ? active.score.toFixed(3) : 'N/A';
    hudScore.sub.textContent = bd
      ? `進捗 ${bd.progressPoints.toFixed(1)} / 速度 ${bd.speedPoints.toFixed(1)} / 電力 ${bd.energyPoints.toFixed(1)} / 価格 ${bd.costPoints.toFixed(1)}`
      : 'スコア対象外';
  }

  function renderComparisonList(): void {
    const active = getActiveRun();
    const maxGhosts = getMaxGhosts();
    ghostCapNotice.textContent = `同時ゴースト上限: K<=${maxGhosts} (${maxGhosts === 2 ? 'モバイル' : 'デスクトップ'}) / 現在選択: ${ghostRunIds.size}/${maxGhosts} / 同期方式: ${syncMode === 'tick' ? '経過tick同期' : '合法進捗・距離同期'}`;

    cmpListEl.textContent = '';
    const runs = getCompetitionRuns();
    if (runs.length === 0) {
      cmpListEl.appendChild(el('p', 'text-muted', '比較可能な走行記録がありません。'));
      return;
    }

    const activeSample = active ? getSampleAtTick(active, currentTick) : null;
    const refProgress = activeSample?.progress ?? 0;

    for (const run of runs) {
      const row = el('div', 'arena-cmp-row');
      row.style.display = 'flex';
      row.style.flexWrap = 'wrap';
      row.style.alignItems = 'center';
      row.style.justifyContent = 'space-between';
      row.style.gap = '8px';
      row.style.padding = '8px 10px';
      row.style.marginTop = '6px';
      row.style.background = 'var(--bg-surface-alt, #1b2028)';
      row.style.borderRadius = '6px';

      const isPrimary = active?.runId === run.runId;
      const isGhost = ghostRunIds.has(run.runId);
      const ghostIdx = Array.from(ghostRunIds).indexOf(run.runId);
      const styleInfo = ghostIdx >= 0 ? GHOST_STYLES[ghostIdx % GHOST_STYLES.length]! : null;

      let syncInfo = '';
      if (syncMode === 'distance') {
        const res = computeDistanceSyncTick(run, refProgress);
        const dtFactor = run.dtDenominator > 0 ? run.dtNumerator / run.dtDenominator : 1 / 120;
        syncInfo = res.unreached
          ? ' [未到達 / Unreached]'
          : ` [到達tick: ${res.tick} (${((res.tick ?? 0) * dtFactor).toFixed(2)}s)]`;
      } else {
        const s = getSampleAtTick(run, currentTick);
        syncInfo = ` [tick ${Math.min(currentTick, run.ticks)}: ${((s?.progress ?? run.progress) * 100).toFixed(1)}%]`;
      }

      const labelText = `${isPrimary ? '★ ' : ''}${run.machineName} (${run.courseId} / ${run.division}) — score=${run.score !== null ? run.score.toFixed(2) : 'N/A'}${syncInfo}`;
      const infoSpan = el('span', undefined, labelText);
      if (styleInfo) {
        const badge = el('span', 'badge badge-neutral', `#${ghostIdx + 1} ${styleInfo.style}`);
        badge.style.marginLeft = '8px';
        badge.style.borderColor = styleInfo.color;
        infoSpan.appendChild(badge);
      }
      row.appendChild(infoSpan);

      const actions = el('div', 'controls-row');
      actions.style.display = 'flex';
      actions.style.gap = '6px';

      const btnSelect = makeButton(
        isPrimary ? '主表示中' : '主表示',
        isPrimary ? 'btn btn-primary' : 'btn btn-secondary',
        () => {
          // C-8: Pause playback & emit frame when switching primary run
          pausePlayback();
          ctx.store.selectRun(run.runId);
          currentTick = 0;
          emitPlaybackFrame();
          renderAll();
        },
      );

      const btnGhost = makeButton(
        isGhost ? 'ゴーストOFF' : 'ゴーストON',
        isGhost ? 'btn btn-primary' : 'btn btn-secondary',
        () => {
          if (ghostRunIds.has(run.runId)) {
            ghostRunIds.delete(run.runId);
          } else {
            if (ghostRunIds.size >= maxGhosts) {
              statusNotice = `ゴースト同時表示上限 (K<=${maxGhosts}) に達しています。いずれかをOFFにしてください。`;
              statusLine.textContent = statusNotice;
            } else {
              ghostRunIds.add(run.runId);
            }
          }
          emitPlaybackFrame();
          renderComparisonList();
        },
      );

      actions.append(btnSelect, btnGhost);
      row.appendChild(actions);
      cmpListEl.appendChild(row);
    }
  }

  function renderAll(): void {
    statusLine.textContent = statusNotice;
    renderQueue();
    renderPlaybackControls();
    updateHudInPlace();
    renderComparisonList();
  }

  const unsubscribe = ctx.store.subscribe(() => {
    if (!disposed) {
      renderAll();
    }
  });

  renderAll();

  return {
    update(): void {
      if (!disposed) renderAll();
    },
    dispose(): void {
      disposed = true;
      queueAbortRequested = true;
      activeSimHandle?.abort('VIEW_DISPOSED');
      activeSimHandle = null;
      v14Panel.dispose();
      pausePlayback();
      window.removeEventListener('resize', onWindowResize);
      unsubscribe();
      ctx.onUnmountViewport?.(viewportEl);
      container.textContent = '';
    },
    getViewportElement(): HTMLElement {
      return viewportEl;
    },
  };
}
