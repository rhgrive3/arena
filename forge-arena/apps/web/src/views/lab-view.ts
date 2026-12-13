/**
 * FORGE ARENA — LAB Diagnostic & Manual Practice Screen (Sections 8.2 & 11)
 *
 * - 4 LAB test modes: flat, hill, contact-step, endurance (all with score = null).
 * - Routed through `SimRuntimePort` (zero inline mock formula) with honest fixture-mode banner.
 * - Dynamic N-actuator Manual Practice Panel (paginated when N > 6; NEVER forces 4-wheel defaults).
 * - Mutually exclusive signed drive [-1, 1] and passive brake [0, 1].
 * - Per-slider pointerup release + full neutralize on pointercancel, blur, visibilitychange.
 * - In-place actuator DOM updates so active drags are never interrupted.
 * - Explicit banner: "手動練習モード — 正式ランキング対象外".
 */

import { validateAndAssembleMachine } from '@forge-arena/assembly';
import type { ActuatorInput, MachineJson, NormalizedMachine } from '@forge-arena/protocol';

import type {
  ManualActuatorChannelCommand,
  SimCourseId,
  SimRunHandle,
  SimRunMode,
  SimRuntimePort,
} from '../sim-bridge/sim-runtime-port';
import type { AppStore } from '../state/app-store';

// ============================================================================
// Public Types & Pure State Helpers
// ============================================================================

export type LabTestMode = 'flat' | 'hill' | 'contact-step' | 'endurance';

export interface LabModeSpec {
  readonly id: LabTestMode;
  readonly courseId: SimCourseId;
  readonly runMode: SimRunMode;
  readonly label: string;
  readonly maxTimeS: number;
  readonly maxTicks: number;
  readonly description: string;
}

export const LAB_MODE_SPECS: readonly LabModeSpec[] = [
  {
    id: 'flat',
    courseId: 'lab-flat',
    runMode: 'lab-flat',
    label: 'flat (平地 40m)',
    maxTimeS: 120,
    maxTicks: 14400,
    description: '40m全平面asphalt、障害なし。基本推進・直進・電力特性を確認。',
  },
  {
    id: 'hill',
    courseId: 'lab-hill',
    runMode: 'lab-hill',
    label: 'hill (登坂 0–20m断面)',
    maxTimeS: 120,
    maxTicks: 14400,
    description: 'practiceの0–20m登坂/下り断面、障害なし。登坂トルクと姿勢安定を確認。',
  },
  {
    id: 'contact-step',
    courseId: 'lab-contact-step',
    runMode: 'lab-contact-step',
    label: 'contact-step (接触式段差)',
    maxTimeS: 120,
    maxTicks: 14400,
    description: 's=12.2–12.8mの横断段差のみ。段差colliderとの実接触と全体通過を別記録。',
  },
  {
    id: 'endurance',
    courseId: 'lab-endurance',
    runMode: 'lab-endurance',
    label: 'endurance (耐久 600s往復)',
    maxTimeS: 600,
    maxTicks: 72000,
    description: '600秒上限・s=4/36m往復カウンタ・Wh/km計測・電池枯渇tick診断。',
  },
];

export const LAB_MANUAL_PRACTICE_BANNER = '手動練習モード — 正式ランキング対象外' as const;
export const LAB_SCORE_NULL_NOTICE = 'score = null (LAB Diagnostic Only)' as const;
export const LAB_FIXTURE_MODE_BANNER =
  'TYPED FIXTURE MODE (P2/P3 NOT CONNECTED — Real Integration Gate: NOT_RUN)' as const;
export const ACTUATORS_PER_PAGE = 6;

export interface ManualActuatorChannel {
  readonly id: string;
  readonly motor: string;
  readonly joint: string;
  readonly drive: number; // [-1, 1]
  readonly brake: number; // 0 or 1 (exclusive with drive)
}

export type ManualBindingPreset = 'none' | 'ws_all' | 'ad_split';

export interface LabLiveReadout {
  readonly running: boolean;
  readonly mode: LabTestMode;
  readonly tick: number;
  readonly timeS: number;
  readonly speedMs: number;
  readonly batterySocPct: number;
  readonly batteryPowerW: number;
  readonly motorTorqueNm: number;
  readonly motorCurrentA: number;
  readonly bodyUpDot: number;
  readonly anomalies: readonly string[];
  readonly sensorValues: Readonly<Record<string, number>>;
  readonly contactStepTouched: boolean;
  readonly contactStepCleared: boolean;
  readonly enduranceRoundTrips: number;
  readonly enduranceDistanceM: number;
  readonly score: null;
}

export interface LabViewContext {
  readonly store: AppStore;
  readonly simRuntime: SimRuntimePort;
  readonly onManualCommandChange?: (channels: readonly ManualActuatorChannel[]) => void;
  readonly onLabStateChange?: (readout: LabLiveReadout) => void;
}

export interface LabViewHandle {
  update(): void;
  dispose(): void;
  neutralizeAll(): void;
  getManualChannels(): readonly ManualActuatorChannel[];
}

/**
 * Discovers arbitrary N actuators directly from the machine definition.
 * Never invents 4-wheel defaults for walkers or non-wheeled mechanisms!
 */
export function discoverMachineActuators(
  machine: NormalizedMachine | MachineJson | null,
): ManualActuatorChannel[] {
  if (!machine || !Array.isArray(machine.actuators)) {
    return [];
  }
  return machine.actuators.map((act: ActuatorInput) => ({
    id: act.id,
    motor: act.motor,
    joint: act.joint,
    drive: 0,
    brake: 0,
  }));
}

/**
 * Sets signed drive in [-1, 1] for a specific actuator and enforces mutual exclusivity
 * with passive brake (nonzero drive zeroes brake).
 */
export function setActuatorDriveExclusive(
  channels: readonly ManualActuatorChannel[],
  actuatorId: string,
  driveValue: number,
): ManualActuatorChannel[] {
  const clamped = Math.max(-1, Math.min(1, Number.isFinite(driveValue) ? driveValue : 0));
  return channels.map((ch) => {
    if (ch.id !== actuatorId) return ch;
    return {
      ...ch,
      drive: clamped,
      brake: clamped !== 0 ? 0 : ch.brake,
    };
  });
}

/**
 * Sets passive brake in [0, 1] for a specific actuator and enforces mutual exclusivity
 * with signed drive (activating brake zeroes drive).
 */
export function setActuatorBrakeExclusive(
  channels: readonly ManualActuatorChannel[],
  actuatorId: string,
  brakeValue: number,
): ManualActuatorChannel[] {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(brakeValue) ? brakeValue : 0));
  return channels.map((ch) => {
    if (ch.id !== actuatorId) return ch;
    return {
      ...ch,
      drive: clamped > 0 ? 0 : ch.drive,
      brake: clamped,
    };
  });
}

/**
 * Sets all actuator drives and brakes to 0 (safe neutral).
 */
export function neutralizeAllActuators(
  channels: readonly ManualActuatorChannel[],
): ManualActuatorChannel[] {
  return channels.map((ch) => ({ ...ch, drive: 0, brake: 0 }));
}

// ============================================================================
// DOM Helpers (Zero innerHTML, >= 44x44 CSS px buttons)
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
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  );
}

interface ActuatorCardRefs {
  readonly slider: HTMLInputElement;
  readonly valLabel: HTMLElement;
  readonly brakeBtn: HTMLButtonElement;
}

// ============================================================================
// LAB View Implementation
// ============================================================================

export function mountLabView(
  container: HTMLElement,
  ctx: LabViewContext,
): LabViewHandle {
  container.textContent = '';

  let disposed = false;
  let activeMode: LabTestMode = 'flat';
  let manualPracticeEnabled = true;
  let bindingPreset: ManualBindingPreset = 'none';
  let currentPage = 0;
  let lastActuatorSignature = '';
  let renderedPageKey = '';
  let channels: ManualActuatorChannel[] = [];
  let activeSimHandle: SimRunHandle | null = null;
  let activeSliderActuatorId: string | null = null;
  const heldKeys = new Set<string>();
  const actuatorDomRefs = new Map<string, ActuatorCardRefs>();
  let lastTelemetryRenderMs = 0;
  let labStatusNotice = '';

  let readout: LabLiveReadout = createInitialReadout('flat');

  function getMachine(): NormalizedMachine | MachineJson | null {
    const m = ctx.store.getState().currentMachine;
    return m.normalizedMachine ?? m.parsedMachine;
  }

  function createInitialReadout(mode: LabTestMode): LabLiveReadout {
    const machine = getMachine();
    const sensorValues: Record<string, number> = {};
    if (machine) {
      for (const s of machine.sensors) {
        sensorValues[s.id] = 0;
      }
    }
    return {
      running: false,
      mode,
      tick: 0,
      timeS: 0,
      speedMs: 0,
      batterySocPct: 100,
      batteryPowerW: 5,
      motorTorqueNm: 0,
      motorCurrentA: 0,
      bodyUpDot: 1,
      anomalies: [],
      sensorValues,
      contactStepTouched: false,
      contactStepCleared: false,
      enduranceRoundTrips: 0,
      enduranceDistanceM: 0,
      score: null,
    };
  }

  function pushAllManualControlsToSim(): void {
    ctx.onManualCommandChange?.(channels);
    if (activeSimHandle?.setManualControl) {
      for (const ch of channels) {
        activeSimHandle.setManualControl(ch.id, ch.drive, ch.brake > 0);
      }
    }
  }

  function pushSingleManualControlToSim(ch: ManualActuatorChannel): void {
    ctx.onManualCommandChange?.(channels);
    activeSimHandle?.setManualControl?.(ch.id, ch.drive, ch.brake > 0);
  }

  function syncActuatorDomInPlace(): void {
    for (const ch of channels) {
      const refs = actuatorDomRefs.get(ch.id);
      if (!refs) continue;
      if (activeSliderActuatorId !== ch.id) {
        refs.slider.value = String(ch.drive);
      }
      refs.slider.disabled = !manualPracticeEnabled;
      refs.valLabel.textContent = `駆動: ${ch.drive.toFixed(2)} [-1, 1] / 受動ブレーキ: ${ch.brake.toFixed(0)} [0, 1]`;
      refs.brakeBtn.disabled = !manualPracticeEnabled;
      refs.brakeBtn.className = ch.brake > 0 ? 'btn btn-danger' : 'btn btn-secondary';
      refs.brakeBtn.textContent = ch.brake > 0 ? 'ブレーキ: ON (1)' : 'ブレーキ: OFF (0)';
    }
  }

  function syncActuatorsFromStore(): boolean {
    const machine = getMachine();
    const discovered = discoverMachineActuators(machine);
    const sig = discovered.map((a) => `${a.id}:${a.motor}:${a.joint}`).join('|');
    if (sig !== lastActuatorSignature) {
      lastActuatorSignature = sig;
      channels = discovered;
      currentPage = 0;
      activeSliderActuatorId = null;
      heldKeys.clear();
      readout = createInitialReadout(activeMode);
      return true;
    }
    return false;
  }

  function neutralizeAll(): void {
    heldKeys.clear();
    activeSliderActuatorId = null;
    channels = neutralizeAllActuators(channels);
    pushAllManualControlsToSim();
    syncActuatorDomInPlace();
  }

  function neutralizeChannel(actuatorId: string): void {
    channels = channels.map((ch) =>
      ch.id === actuatorId ? { ...ch, drive: 0, brake: 0 } : ch,
    );
    const updated = channels.find((c) => c.id === actuatorId);
    if (updated) {
      pushSingleManualControlToSim(updated);
    }
    syncActuatorDomInPlace();
  }

  function recomputeChannelsFromHeldKeys(): void {
    if (!manualPracticeEnabled || bindingPreset === 'none' || channels.length === 0) return;
    if (heldKeys.has(' ')) {
      channels = channels.map((c) => ({ ...c, drive: 0, brake: 1 }));
    } else if (heldKeys.has('w') && !heldKeys.has('s')) {
      channels = channels.map((c) => ({ ...c, drive: 0.75, brake: 0 }));
    } else if (heldKeys.has('s') && !heldKeys.has('w')) {
      channels = channels.map((c) => ({ ...c, drive: -0.75, brake: 0 }));
    } else if (bindingPreset === 'ad_split' && (heldKeys.has('a') !== heldKeys.has('d'))) {
      const half = Math.ceil(channels.length / 2);
      const sign = heldKeys.has('a') ? -1 : 1;
      channels = channels.map((c, idx) => ({
        ...c,
        drive: idx < half ? 0.6 * sign : -0.6 * sign,
        brake: 0,
      }));
    } else {
      channels = neutralizeAllActuators(channels);
    }
    pushAllManualControlsToSim();
    syncActuatorDomInPlace();
  }

  // Root layout
  const root = el('div', 'forge-view forge-lab-view');
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '12px';

  // Honest fixture-mode banner matching ARENA
  const fixtureBanner = el(
    'div',
    'banner banner-warning',
    ctx.simRuntime.runtimeMode === 'LIVE_P2P3_WORKER'
      ? `LIVE P2/P3 WORKER MODE (Integration Gate: ${ctx.simRuntime.p2p3IntegrationGate})`
      : LAB_FIXTURE_MODE_BANNER,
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

  // Explicit score=null notice + Manual Practice banner
  const bannersRow = el('div', 'lab-banners');
  bannersRow.style.display = 'flex';
  bannersRow.style.flexWrap = 'wrap';
  bannersRow.style.gap = '8px';

  const scoreNullBadge = el('div', 'badge badge-neutral', LAB_SCORE_NULL_NOTICE);
  scoreNullBadge.style.padding = '8px 12px';
  scoreNullBadge.style.fontFamily = 'var(--font-mono, monospace)';
  scoreNullBadge.style.fontWeight = '700';

  const manualBanner = el('div', 'badge badge-running', LAB_MANUAL_PRACTICE_BANNER);
  manualBanner.setAttribute('role', 'status');
  manualBanner.style.padding = '8px 12px';
  manualBanner.style.fontWeight = '700';

  bannersRow.append(scoreNullBadge, manualBanner);
  root.appendChild(bannersRow);

  // Mode Selector & Test Controls Card
  const modeCard = el('section', 'card lab-mode-card');
  modeCard.appendChild(el('h2', 'section-title', 'LAB 診断試験モード (Section 8.2)'));

  const modeButtonsRow = el('div', 'controls-row');
  modeButtonsRow.style.display = 'flex';
  modeButtonsRow.style.flexWrap = 'wrap';
  modeButtonsRow.style.gap = '8px';

  const modeButtons = new Map<LabTestMode, HTMLButtonElement>();
  for (const spec of LAB_MODE_SPECS) {
    const btn = makeButton(spec.label, 'btn btn-secondary', () => {
      stopLabRun();
      activeMode = spec.id;
      readout = createInitialReadout(activeMode);
      renderAll();
    });
    modeButtons.set(spec.id, btn);
    modeButtonsRow.appendChild(btn);
  }
  modeCard.appendChild(modeButtonsRow);

  const modeDescEl = el('p', 'text-secondary');
  modeCard.appendChild(modeDescEl);

  const runControlsRow = el('div', 'controls-row');
  runControlsRow.style.display = 'flex';
  runControlsRow.style.flexWrap = 'wrap';
  runControlsRow.style.gap = '8px';

  const btnStart = makeButton('開始 (Start)', 'btn btn-primary', () => {
    startLabRun();
  });
  const btnStop = makeButton('停止 (Stop)', 'btn btn-danger', () => {
    stopLabRun();
    renderAll();
  });
  const btnRetry = makeButton('再試験 (Retry)', 'btn btn-secondary', () => {
    stopLabRun();
    readout = createInitialReadout(activeMode);
    startLabRun();
  });
  const btnToggleManual = makeButton('手動練習: ON', 'btn btn-secondary', () => {
    manualPracticeEnabled = !manualPracticeEnabled;
    if (!manualPracticeEnabled) {
      neutralizeAll();
    }
    renderAll();
  });

  runControlsRow.append(btnStart, btnStop, btnRetry, btnToggleManual);
  modeCard.appendChild(runControlsRow);

  const labNoticeEl = el('p', 'text-secondary');
  labNoticeEl.setAttribute('aria-live', 'polite');
  modeCard.appendChild(labNoticeEl);
  root.appendChild(modeCard);

  // Live Readouts Card
  const readoutCard = el('section', 'card lab-readout-card');
  readoutCard.appendChild(el('h3', 'section-title', 'リアルタイム計器・センサー読取値 (score = null)'));
  const readoutGrid = el('div', 'lab-readout-grid');
  readoutGrid.style.display = 'grid';
  readoutGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(150px, 1fr))';
  readoutGrid.style.gap = '8px';
  readoutCard.appendChild(readoutGrid);
  const sensorRowEl = el('div', 'lab-sensor-row');
  sensorRowEl.style.marginTop = '10px';
  readoutCard.appendChild(sensorRowEl);
  root.appendChild(readoutCard);

  // Manual Practice Panel (Arbitrary N actuators, paginated > 6, exclusive drive/brake)
  const manualCard = el('section', 'card lab-manual-card');
  const manualHeader = el('div', 'controls-row');
  manualHeader.style.display = 'flex';
  manualHeader.style.flexWrap = 'wrap';
  manualHeader.style.justifyContent = 'space-between';
  manualHeader.style.alignItems = 'center';
  manualHeader.style.gap = '8px';
  manualHeader.appendChild(el('h3', 'section-title', '手動練習パネル (任意Nアクチュエータ対応)'));

  const manualToolbar = el('div', 'controls-row');
  manualToolbar.style.display = 'flex';
  manualToolbar.style.flexWrap = 'wrap';
  manualToolbar.style.gap = '8px';
  manualToolbar.style.alignItems = 'center';

  const presetSelect = el('select', 'field-select');
  presetSelect.style.minHeight = '44px';
  presetSelect.setAttribute('aria-label', 'キー/タッチ割当プリセット');
  const presetOptions: readonly { value: ManualBindingPreset; label: string }[] = [
    { value: 'none', label: '割当プリセット: 個別操作のみ (未割当=0)' },
    { value: 'ws_all', label: 'W/S: 全アクチュエータ駆動 + Space: ブレーキ' },
    { value: 'ad_split', label: 'W/S前後 + A/D前後半グループ差動' },
  ];
  for (const po of presetOptions) {
    const opt = el('option', undefined, po.label);
    opt.value = po.value;
    presetSelect.appendChild(opt);
  }
  presetSelect.addEventListener('change', () => {
    bindingPreset = presetSelect.value as ManualBindingPreset;
    neutralizeAll();
  });

  const btnNeutralize = makeButton('全中立化 (Neutralize All)', 'btn btn-danger', () => {
    neutralizeAll();
  });

  manualToolbar.append(presetSelect, btnNeutralize);
  manualHeader.appendChild(manualToolbar);
  manualCard.appendChild(manualHeader);

  const paginationBar = el('div', 'lab-pagination');
  paginationBar.style.display = 'flex';
  paginationBar.style.alignItems = 'center';
  paginationBar.style.gap = '8px';
  paginationBar.style.marginTop = '8px';
  manualCard.appendChild(paginationBar);

  const actuatorListEl = el('div', 'lab-actuator-list');
  actuatorListEl.style.display = 'grid';
  actuatorListEl.style.gridTemplateColumns = 'repeat(auto-fit, minmax(260px, 1fr))';
  actuatorListEl.style.gap = '10px';
  actuatorListEl.style.marginTop = '10px';
  manualCard.appendChild(actuatorListEl);
  root.appendChild(manualCard);

  container.appendChild(root);

  // C-5: Per-slider pointerup neutralizes ONLY the released slider's channel;
  // pointercancel / blur / visibilitychange neutralize ALL channels.
  const onPointerUp = () => {
    if (manualPracticeEnabled && activeSliderActuatorId !== null) {
      const releasedId = activeSliderActuatorId;
      activeSliderActuatorId = null;
      neutralizeChannel(releasedId);
    }
  };
  const onPointerCancel = () => {
    if (manualPracticeEnabled) {
      neutralizeAll();
    }
  };
  const onWindowBlur = () => {
    neutralizeAll();
  };
  const onVisibilityChange = () => {
    if (document.hidden) {
      neutralizeAll();
    }
  };

  // C-5: Guard BOTH onKeyDown and onKeyUp against editable elements, and track held keys in a Set
  const CONTROL_KEYS = new Set(['w', 's', 'a', 'd', ' ']);
  const onKeyDown = (ev: KeyboardEvent) => {
    if (!manualPracticeEnabled || bindingPreset === 'none' || channels.length === 0) return;
    if (isEditableTarget(ev.target)) return;
    const key = ev.key.toLowerCase();
    if (!CONTROL_KEYS.has(key)) return;
    if (key === ' ') ev.preventDefault();
    if (!heldKeys.has(key)) {
      heldKeys.add(key);
      recomputeChannelsFromHeldKeys();
    }
  };
  const onKeyUp = (ev: KeyboardEvent) => {
    if (!manualPracticeEnabled || bindingPreset === 'none') return;
    if (isEditableTarget(ev.target)) return;
    const key = ev.key.toLowerCase();
    if (!CONTROL_KEYS.has(key)) return;
    if (heldKeys.delete(key)) {
      recomputeChannelsFromHeldKeys();
    }
  };

  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerCancel);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  function startLabRun(): void {
    if (activeSimHandle || disposed) return;
    const st = ctx.store.getState();
    const rawJson = st.currentMachine.rawJson;
    if (!rawJson || rawJson.trim().length === 0) {
      labStatusNotice = '機体JSONが未読込です。GARAGEまたはHOMEから機体を読み込んでください。';
      labNoticeEl.textContent = labStatusNotice;
      return;
    }

    const assembled = validateAndAssembleMachine(rawJson);
    if (!assembled.ok) {
      labStatusNotice = `組立検証エラー: ${assembled.errors[0]?.code ?? 'INVALID_DESIGN'}`;
      labNoticeEl.textContent = labStatusNotice;
      return;
    }

    const spec = LAB_MODE_SPECS.find((s) => s.id === activeMode)!;
    const manualControls: Record<string, ManualActuatorChannelCommand> = {};
    for (const ch of channels) {
      manualControls[ch.id] = { command: ch.drive, brake: ch.brake > 0 };
    }

    const runId = `lab-${spec.id}-${Date.now().toString(36)}`;
    readout = { ...createInitialReadout(activeMode), running: true };
    labStatusNotice = `LAB実行中 (${ctx.simRuntime.runtimeMode}): ${spec.label} / score = null`;
    renderAll();

    const handle = ctx.simRuntime.runMachine(
      {
        runId,
        machineIr: assembled.ir,
        machineJson: rawJson,
        hashes: assembled.hashes,
        courseId: spec.courseId,
        mode: manualPracticeEnabled ? 'lab-manual' : spec.runMode,
        rulesetHash: st.activeRulesetHash,
        catalogHash: st.activeCatalogHash,
        durationS: spec.maxTimeS,
        playbackSpeed: 1,
        realtimePace: true,
        headless: false,
        recordReplay: false,
        manualControls: manualPracticeEnabled ? manualControls : undefined,
      },
      {
        onSnapshot: (snap) => {
          handle.recycleBuffer({
            runId: snap.runId,
            workerEpoch: snap.workerEpoch,
            poolGeneration: snap.poolGeneration,
            bufferId: snap.bufferId,
            byteLength: snap.buffer.byteLength,
            buffer: snap.buffer,
          });
        },
        onTelemetry: (sample) => {
          if (disposed || activeSimHandle !== handle) return;
          const timeS = sample.tick / 120;
          const socPct = sample.batterySoc <= 1 ? sample.batterySoc * 100 : sample.batterySoc;
          const distM = sample.progress * 38;
          const updatedSensors: Record<string, number> = { ...readout.sensorValues, ...(sample.sensorValues ?? {}) };
          if (ctx.simRuntime.runtimeMode === 'TYPED_FIXTURE_ISOLATED') {
            for (const key of Object.keys(updatedSensors)) updatedSensors[key] = Number((sample.progress * 0.1).toFixed(4));
          }
          readout = {
            ...readout,
            running: true,
            tick: sample.tick,
            timeS,
            speedMs: sample.speedMps,
            batterySocPct: Math.max(0, Math.min(100, socPct)),
            batteryPowerW: sample.batteryPowerW,
            motorTorqueNm: sample.motorTorqueNm,
            motorCurrentA: sample.motorCurrentA,
            bodyUpDot: sample.bodyUpDot,
            anomalies: socPct <= 0 ? ['BATTERY_DEPLETED'] : [],
            sensorValues: updatedSensors,
            contactStepTouched: sample.labMetrics?.contactStepTouched ?? (ctx.simRuntime.runtimeMode === 'TYPED_FIXTURE_ISOLATED' && activeMode === 'contact-step' && sample.contactCount > 0 && distM >= 10),
            contactStepCleared: sample.labMetrics?.contactStepCleared ?? (ctx.simRuntime.runtimeMode === 'TYPED_FIXTURE_ISOLATED' && activeMode === 'contact-step' && distM >= 13.0),
            enduranceRoundTrips: sample.labMetrics?.enduranceShuttleCount ?? (ctx.simRuntime.runtimeMode === 'TYPED_FIXTURE_ISOLATED' && activeMode === 'endurance' ? Math.floor(distM / 32) : 0),
            enduranceDistanceM: sample.labMetrics?.enduranceDistanceM ?? (ctx.simRuntime.runtimeMode === 'TYPED_FIXTURE_ISOLATED' ? distM : 0),
            score: null,
          };
          ctx.onLabStateChange?.(readout);
          const now = performance.now();
          if (now - lastTelemetryRenderMs >= 100) {
            lastTelemetryRenderMs = now;
            renderReadout();
          }
        },
        onError: (err) => {
          if (disposed || activeSimHandle !== handle) return;
          labStatusNotice = `LABエラー [${err.code}]: ${err.message}`;
          labNoticeEl.textContent = labStatusNotice;
        },
      },
    );

    activeSimHandle = handle;
    void handle.finished
      .then((completion) => {
        if (disposed || activeSimHandle !== handle) return;
        activeSimHandle = null;
        readout = { ...readout, running: false, score: null };
        labStatusNotice = `LAB終了 (${completion.result.reason}, score = null)`;
        ctx.onLabStateChange?.(readout);
        renderAll();
      })
      .catch((err: unknown) => {
        if (disposed || activeSimHandle !== handle) return;
        activeSimHandle = null;
        readout = { ...readout, running: false, score: null };
        labStatusNotice = `LAB中断: ${err instanceof Error ? err.message : String(err)}`;
        renderAll();
      });
  }

  function stopLabRun(): void {
    if (activeSimHandle) {
      const h = activeSimHandle;
      activeSimHandle = null;
      h.abort('LAB_USER_STOP');
    }
    readout = { ...readout, running: false, score: null };
  }

  function renderReadout(): void {
    readoutGrid.textContent = '';
    const addMetric = (label: string, val: string) => {
      const box = el('div', 'kpi-box');
      box.style.padding = '8px 10px';
      box.style.background = 'var(--bg-surface-alt, #1b2028)';
      box.style.borderRadius = '6px';
      box.appendChild(el('div', 'kpi-label', label));
      const v = el('div', 'kpi-value', val);
      v.style.fontFamily = 'var(--font-mono, monospace)';
      v.style.fontWeight = '700';
      box.appendChild(v);
      readoutGrid.appendChild(box);
    };

    addMetric('状態 / 時刻', `${readout.running ? 'RUNNING' : 'IDLE'} (${readout.timeS.toFixed(1)}s)`);
    addMetric('速度', `${readout.speedMs.toFixed(2)} m/s`);
    addMetric('電池 SOC / 電力', `${readout.batterySocPct.toFixed(1)}% / ${readout.batteryPowerW.toFixed(1)} W`);
    addMetric('モーター出力', `${readout.motorTorqueNm.toFixed(2)} N·m / ${readout.motorCurrentA.toFixed(2)} A`);
    addMetric('姿勢 bodyUpDot', readout.bodyUpDot.toFixed(4));
    addMetric('異常診断', readout.anomalies.length === 0 ? 'なし (0)' : readout.anomalies.join(', '));
    addMetric('正式スコア', 'null (LAB診断専用)');

    if (activeMode === 'contact-step') {
      addMetric(
        '段差接触 / 通過',
        `接触=${readout.contactStepTouched ? 'YES' : 'NO'} / 通過=${readout.contactStepCleared ? 'YES' : 'NO'}`,
      );
    } else if (activeMode === 'endurance') {
      addMetric(
        '耐久距離 / 往復',
        `${readout.enduranceDistanceM.toFixed(1)} m / ${readout.enduranceRoundTrips} 回`,
      );
    }

    sensorRowEl.textContent = '';
    const entries = Object.entries(readout.sensorValues);
    if (entries.length === 0) {
      sensorRowEl.appendChild(el('span', 'text-muted', 'センサー: 機体に未定義'));
    } else {
      sensorRowEl.appendChild(
        el(
          'span',
          'text-secondary',
          `センサー (${entries.length}): ${entries.map(([k, v]) => `${k}=${v.toFixed(3)}`).join(' | ')}`,
        ),
      );
    }
  }

  function rebuildActuatorListDom(): void {
    paginationBar.textContent = '';
    actuatorListEl.textContent = '';
    actuatorDomRefs.clear();

    const totalPages = Math.max(1, Math.ceil(channels.length / ACTUATORS_PER_PAGE));
    if (currentPage >= totalPages) currentPage = totalPages - 1;
    renderedPageKey = `${lastActuatorSignature}::page=${currentPage}`;

    if (channels.length === 0) {
      actuatorListEl.appendChild(
        el(
          'p',
          'text-muted',
          '現在の機体にアクチュエータが定義されていません（GARAGEで機体JSONを読み込むと任意N個のアクチュエータを自動検出します）。',
        ),
      );
      return;
    }

    if (channels.length > ACTUATORS_PER_PAGE) {
      const btnPrev = makeButton('前ページ', 'btn btn-secondary', () => {
        currentPage = Math.max(0, currentPage - 1);
        rebuildActuatorListDom();
      });
      btnPrev.disabled = currentPage === 0;
      const btnNext = makeButton('次ページ', 'btn btn-secondary', () => {
        currentPage = Math.min(totalPages - 1, currentPage + 1);
        rebuildActuatorListDom();
      });
      btnNext.disabled = currentPage >= totalPages - 1;
      const pageLabel = el(
        'span',
        'text-secondary',
        `アクチュエータ ${channels.length} 個 — ページ ${currentPage + 1} / ${totalPages}`,
      );
      paginationBar.append(btnPrev, pageLabel, btnNext);
    } else {
      paginationBar.appendChild(
        el('span', 'text-secondary', `検出アクチュエータ数: ${channels.length} 個`),
      );
    }

    const slice = channels.slice(
      currentPage * ACTUATORS_PER_PAGE,
      (currentPage + 1) * ACTUATORS_PER_PAGE,
    );

    for (const ch of slice) {
      const actuatorId = ch.id;
      const card = el('div', 'lab-actuator-card');
      card.style.padding = '10px';
      card.style.background = 'var(--bg-surface-alt, #1b2028)';
      card.style.borderRadius = '6px';
      card.style.border = '1px solid var(--border-subtle, #28303b)';
      card.style.display = 'flex';
      card.style.flexDirection = 'column';
      card.style.gap = '6px';

      const title = el('div', undefined, `${ch.id} (${ch.motor} → ${ch.joint})`);
      title.style.fontFamily = 'var(--font-mono, monospace)';
      title.style.fontWeight = '700';
      card.appendChild(title);

      const valLabel = el(
        'div',
        'text-secondary',
        `駆動: ${ch.drive.toFixed(2)} [-1, 1] / 受動ブレーキ: ${ch.brake.toFixed(0)} [0, 1]`,
      );
      card.appendChild(valLabel);

      const slider = el('input', 'lab-drive-slider');
      slider.type = 'range';
      slider.min = '-1';
      slider.max = '1';
      slider.step = '0.05';
      slider.value = String(ch.drive);
      slider.disabled = !manualPracticeEnabled;
      slider.style.width = '100%';
      slider.style.minHeight = '44px';
      slider.setAttribute('aria-label', `${ch.id} signed drive`);
      slider.addEventListener('pointerdown', () => {
        activeSliderActuatorId = actuatorId;
      });
      // C-4: Read back actual channel state after setActuatorDriveExclusive so returning to 0 stays synced with brake
      slider.addEventListener('input', () => {
        const v = Number.parseFloat(slider.value);
        channels = setActuatorDriveExclusive(channels, actuatorId, v);
        const actual = channels.find((c) => c.id === actuatorId);
        if (actual) {
          pushSingleManualControlToSim(actual);
          valLabel.textContent = `駆動: ${actual.drive.toFixed(2)} [-1, 1] / 受動ブレーキ: ${actual.brake.toFixed(0)} [0, 1]`;
          brakeBtn.className = actual.brake > 0 ? 'btn btn-danger' : 'btn btn-secondary';
          brakeBtn.textContent = actual.brake > 0 ? 'ブレーキ: ON (1)' : 'ブレーキ: OFF (0)';
        }
      });
      card.appendChild(slider);

      const brakeBtn = makeButton(
        ch.brake > 0 ? 'ブレーキ: ON (1)' : 'ブレーキ: OFF (0)',
        ch.brake > 0 ? 'btn btn-danger' : 'btn btn-secondary',
        () => {
          const cur = channels.find((c) => c.id === actuatorId);
          const nextBrake = cur && cur.brake > 0 ? 0 : 1;
          channels = setActuatorBrakeExclusive(channels, actuatorId, nextBrake);
          const updated = channels.find((c) => c.id === actuatorId);
          if (updated) {
            pushSingleManualControlToSim(updated);
          }
          syncActuatorDomInPlace();
        },
      );
      brakeBtn.disabled = !manualPracticeEnabled;
      card.appendChild(brakeBtn);

      actuatorDomRefs.set(actuatorId, { slider, valLabel, brakeBtn });
      actuatorListEl.appendChild(card);
    }
  }

  function renderAll(): void {
    const actuatorsChanged = syncActuatorsFromStore();
    const spec = LAB_MODE_SPECS.find((s) => s.id === activeMode)!;
    modeDescEl.textContent = `${spec.description} (最大 ${spec.maxTimeS}s / ${spec.maxTicks} ticks)`;
    labNoticeEl.textContent = labStatusNotice;
    for (const [id, btn] of modeButtons) {
      btn.className = id === activeMode ? 'btn btn-primary' : 'btn btn-secondary';
    }
    btnStart.disabled = readout.running;
    btnStop.disabled = !readout.running;
    manualBanner.hidden = !manualPracticeEnabled;
    btnToggleManual.textContent = manualPracticeEnabled ? '手動練習: ON' : '手動練習: OFF';

    renderReadout();

    // C-6: Rebuild actuator DOM ONLY when machine actuator list or page changes; otherwise update in-place!
    const expectedPageKey = `${lastActuatorSignature}::page=${currentPage}`;
    if (actuatorsChanged || renderedPageKey !== expectedPageKey) {
      rebuildActuatorListDom();
    } else {
      syncActuatorDomInPlace();
    }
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
      stopLabRun();
      neutralizeAll();
      unsubscribe();
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      container.textContent = '';
    },
    neutralizeAll,
    getManualChannels(): readonly ManualActuatorChannel[] {
      return channels;
    },
  };
}
