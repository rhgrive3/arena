/**
 * FORGE ARENA — P4/P5 7-Screen Application Bootstrap (Spec v1.3 Sections 10, 11, 12)
 *
 * Orchestrates HOME / GARAGE / LAB / ARENA / ANALYSIS / RANKING / SPEC without
 * touching P0/P1 Worker verification behavior or loading Three.js on initial `/`.
 */

import { validateAndAssembleMachine, validateAndAssembleMachineV14, type MachineIR } from '@forge-arena/assembly';
import { TERRAIN_OPEN_1_RULESET_HASH } from '@forge-arena/catalog';
import type { MachineJson } from '@forge-arena/protocol';
import { DEFAULT_CATALOG_HASH, type ValidationMessage } from '@forge-arena/web-worker';
import { AriaAnnouncer } from './a11y/announcer';
import { BottomSheetController, type BottomSheetState } from './ui/bottom-sheet';
import { ALL_SAMPLE_MACHINES } from './data/sample-machines';
import { createTypedP2P3FixtureAdapter } from './sim-bridge/p2p3-fixture-adapter';
import { LiveP2P3Runtime } from './sim-bridge/p2p3-live-runtime';
import type { P2P3IntegrationGate, SimRuntimeMode } from './sim-bridge/sim-runtime-port';
import {
  createAppStore,
  type AppRoute,
  type AppStore,
  type CurrentMachineState,
} from './state/app-store';
import { mountAnalysisView } from './views/analysis-view';
import type { GarageValidationResult } from './views/garage-view';
import { mountLabView } from './views/lab-view';
import { mountRankingView } from './views/ranking-view';
import {
  getViewportLeakStats,
  mountArenaViewport,
  mountGarageViewport,
  type ArenaViewportController,
  type ViewportLeakStats,
} from './viewport-loader';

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

declare global {
  interface Window {
    __FORGE_P4P5_API__?: ForgeP4P5PublicApi;
  }
}

const ROUTES: readonly { id: AppRoute; label: string }[] = [
  { id: 'home', label: 'HOME' },
  { id: 'garage', label: 'GARAGE' },
  { id: 'lab', label: 'LAB' },
  { id: 'arena', label: 'ARENA' },
  { id: 'analysis', label: 'ANALYSIS' },
  { id: 'ranking', label: 'RANKING' },
  { id: 'spec', label: 'SPEC' },
] as const;

const DEFAULT_RULESET_HASH = TERRAIN_OPEN_1_RULESET_HASH;
const DEFAULT_ENGINE_HASH = '4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';
const DEFAULT_SIM_CORE_HASH = 'p4p5-typed-fixture-not-connected';

function parseRouteFromHash(): AppRoute {
  const raw = window.location.hash.replace(/^#\/?/, '').toLowerCase();
  const match = ROUTES.find((r) => r.id === raw);
  return match ? match.id : 'home';
}

function tryAssembleLocalIr(rawJson: string): MachineIR | null {
  try {
    const res = String(tryParseMachineJson(rawJson)?.schemaVersion) === '1.1'
      ? validateAndAssembleMachineV14(rawJson) : validateAndAssembleMachine(rawJson);
    return res.ok ? res.ir : null;
  } catch {
    return null;
  }
}

function tryParseMachineJson(rawJson: string): MachineJson | null {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as MachineJson;
    }
    return null;
  } catch {
    return null;
  }
}

function validateV14Garage(rawJson: string): GarageValidationResult {
  const start = performance.now();
  const result = validateAndAssembleMachineV14(rawJson);
  if (!result.ok) return { status: 'INVALID_INPUT', valid: false, hashes: null, summary: null,
    diagnostics: result.errors.map(e => ({code: 'SCHEMA_INVALID' as const, path: e.path, message: `${e.code}: ${e.message}`})), elapsedMs: performance.now() - start };
  const ir = result.ir, m = ir.metrics;
  const parsed = JSON.parse(rawJson) as {joints: unknown[]};
  const jointCount = parsed.joints.length;
  return {status: 'OK', valid: true, hashes: null, v14MachineHash: result.machineHash, diagnostics: [], elapsedMs: performance.now()-start,
    summary: {name: ir.name, schemaVersion: ir.schemaVersion, catalogVersion: ir.catalogVersion,
      rulesetId: 'v1.4-candidate', byteLength: new TextEncoder().encode(rawJson).length,
      partCount:m.partCount, rigidBodyCount:m.bodyCount, colliderCount:m.colliderCount, jointCount,
      fixedJointCount:jointCount-m.movableJointCount, movableJointCount:m.movableJointCount,
      continuousJointCount:ir.movableJoints.filter(j=>j.kind==='hinge'&&j.limit===null).length,
      actuatorCount:m.actuatorCount, sensorCount:m.sensorCount, totalMassKg:m.totalMassKg,
      totalCostCr:m.totalCostCr, totalMotorRatedPowerW:m.totalMotorRatedPowerW, batteryCapacityWh:m.batteryEnergyJ/3600,
      batteryMaxDischargeW:m.batteryPowerW, boundingBoxM:[...m.envelopeM], initialCenterOfMassM:[...m.centerOfMass],
      maxDynamicRadiusM:m.dynamicRadiusM, controllerRegisters:0, controllerInstructions:0}};
}

function buildMachineState(
  rawJson: string,
  prev: CurrentMachineState,
  validation?: GarageValidationResult,
): CurrentMachineState {
  const parsed = tryParseMachineJson(rawJson);
  const assembled = tryAssembleLocalIr(rawJson);
  return {
    rawJson,
    parsedMachine: parsed,
    normalizedMachine: rawJson === prev.rawJson ? prev.normalizedMachine : null,
    hashes: validation ? validation.hashes : rawJson === prev.rawJson ? prev.hashes : null,
    validationOk: validation ? validation.valid : Boolean(assembled),
    validationSummary: rawJson === prev.rawJson ? prev.validationSummary : null,
    diagnostics: rawJson === prev.rawJson ? prev.diagnostics : [],
    sourceLabel: parsed?.name ?? prev.sourceLabel ?? 'Loaded Machine',
  };
}

export function initP4P5App(bridge: P4P5WorkerValidateBridge): void {
  const navEl = document.getElementById('fa-primary-nav');
  const homePanelEl = document.getElementById('home-panel');
  const outletEl = document.getElementById('route-outlet');
  if (!navEl || !homePanelEl || !outletEl) {
    return;
  }

  const defaultSample = ALL_SAMPLE_MACHINES[0];
  const initialJson = defaultSample ? defaultSample.json : '{}';

  const announcer = new AriaAnnouncer({ container: document.body });
  const fixtureMode = new URLSearchParams(window.location.search).get('fixture') === '1';
  const runtime = fixtureMode ? createTypedP2P3FixtureAdapter() : new LiveP2P3Runtime();
  const store = createAppStore({
    initialRoute: parseRouteFromHash(),
    activeRulesetHash: DEFAULT_RULESET_HASH,
    activeCatalogHash: DEFAULT_CATALOG_HASH,
    activeEngineHash: DEFAULT_ENGINE_HASH,
    activeSimCoreHash: DEFAULT_SIM_CORE_HASH,
  });

  store.setCurrentMachine(buildMachineState(initialJson, store.getState().currentMachine));
  void store.hydrate();

  let routeMountSeq = 0;
  let activeCleanup: (() => void) | null = null;
  let activeSheetCleanup: (() => void) | null = null;
  let arenaViewportCtrl: ArenaViewportController | null = null;
  let arenaViewportMountSeq = 0;
  let pendingArenaCourse: { courseId: string; seed?: number } | null = null;

  const webglMetaPill =
    Array.from(document.querySelectorAll<HTMLElement>('.meta-pill')).find((el) =>
      (el.textContent ?? '').includes('WebGL'),
    ) ?? null;

  function syncWebglHeaderPill(route: AppRoute): void {
    if (!webglMetaPill) return;
    webglMetaPill.textContent =
      route === 'garage' || route === 'arena' ? 'WebGL2 有効 (遅延ロード)' : 'WebGL 非使用';
  }

  function mountMobileBottomSheet(route: 'garage' | 'arena'): () => void {
    const sheetEl = document.createElement('section');
    sheetEl.className = 'fa-bottom-sheet fa-mobile-dock-sheet';
    sheetEl.setAttribute(
      'aria-label',
      route === 'arena' ? 'ARENA 操作サマリーシート' : 'GARAGE 操作サマリーシート',
    );

    const barEl = document.createElement('div');
    barEl.className = 'fa-sheet-bar';

    const handleEl = document.createElement('div');
    handleEl.className = 'fa-sheet-handle';
    const gripEl = document.createElement('span');
    gripEl.className = 'fa-sheet-grip';
    gripEl.setAttribute('aria-hidden', 'true');
    const titleEl = document.createElement('span');
    titleEl.textContent = route === 'arena' ? 'ARENA クイック操作' : 'GARAGE クイック操作';
    handleEl.append(gripEl, titleEl);

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'fa-sheet-toggle';
    toggleBtn.textContent = 'PEEK';

    barEl.append(handleEl, toggleBtn);

    const contentEl = document.createElement('div');
    contentEl.className = 'fa-sheet-content';
    contentEl.id = `fa-mobile-sheet-content-${route}`;

    const summaryEl = document.createElement('p');
    summaryEl.className = 'fa-mono';
    summaryEl.style.margin = '0';
    summaryEl.style.fontSize = '12px';

    const refreshSummary = (): void => {
      const st = store.getState();
      const machineLabel =
        st.currentMachine.normalizedMachine?.name ??
        st.currentMachine.parsedMachine?.name ??
        st.currentMachine.sourceLabel;
      const validLabel = st.currentMachine.validationOk ? 'VALID' : 'CHECK';
      summaryEl.textContent = `${route.toUpperCase()} | ${machineLabel} [${validLabel}] | 走行履歴: ${st.runs.length}件`;
    };
    refreshSummary();

    const actionsEl = document.createElement('div');
    actionsEl.className = 'fa-sheet-actions';

    const mkAction = (label: string, target: AppRoute): HTMLButtonElement => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fa-btn';
      b.textContent = label;
      b.addEventListener('click', () => navigateTo(target));
      return b;
    };

    if (route === 'garage') {
      actionsEl.append(
        mkAction('ARENAへ', 'arena'),
        mkAction('LAB試験', 'lab'),
        mkAction('SPEC出力', 'spec'),
      );
    } else {
      actionsEl.append(
        mkAction('GARAGEへ', 'garage'),
        mkAction('ANALYSIS', 'analysis'),
        mkAction('RANKING', 'ranking'),
      );
    }

    contentEl.append(summaryEl, actionsEl);
    sheetEl.append(barEl, contentEl);
    document.body.appendChild(sheetEl);

    const updateToggleLabel = (state: BottomSheetState): void => {
      toggleBtn.textContent =
        state === 'closed' ? 'PEEK' : state === 'half' ? 'HALF' : 'FULL';
    };

    const sheetCtrl = new BottomSheetController({
      sheetEl,
      handleEl,
      toggleButtonEl: toggleBtn,
      contentEl,
      initialState: 'closed',
      onStateChange: (next) => {
        updateToggleLabel(next);
        refreshSummary();
      },
    });
    updateToggleLabel(sheetCtrl.getState());

    const unsubscribeStore = store.subscribe(() => {
      refreshSummary();
    });

    const syncViewportVisibility = (): void => {
      const isMobile = window.innerWidth < 768;
      sheetEl.hidden = !isMobile;
      outletEl!.classList.toggle('fa-has-mobile-sheet', isMobile);
      if (!isMobile && sheetCtrl.getState() !== 'closed') {
        sheetCtrl.collapse();
      }
    };
    syncViewportVisibility();
    window.addEventListener('resize', syncViewportVisibility);

    return () => {
      window.removeEventListener('resize', syncViewportVisibility);
      unsubscribeStore();
      sheetCtrl.dispose();
      sheetEl.remove();
      outletEl!.classList.remove('fa-has-mobile-sheet');
    };
  }

  // Build single shared navigation bar (zero hidden buttons -> preserves P0 44px layout gate)
  navEl.textContent = '';
  const navButtons = new Map<AppRoute, HTMLButtonElement>();
  for (const r of ROUTES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = `nav-tab-${r.id}`;
    btn.className = 'fa-nav-btn';
    btn.textContent = r.label;
    btn.setAttribute('data-route', r.id);
    btn.addEventListener('click', () => {
      navigateTo(r.id);
    });
    navEl.appendChild(btn);
    navButtons.set(r.id, btn);
  }

  const quickButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-fa-nav]'));
  for (const qb of quickButtons) {
    qb.addEventListener('click', () => {
      const target = qb.getAttribute('data-fa-nav') as AppRoute | null;
      if (target && ROUTES.some((r) => r.id === target)) {
        navigateTo(target);
      }
    });
  }

  function unmountActiveRoute(): void {
    arenaViewportMountSeq += 1;
    pendingArenaCourse = null;
    if (arenaViewportCtrl) {
      arenaViewportCtrl.dispose();
      arenaViewportCtrl = null;
    }
    if (activeSheetCleanup) {
      try {
        activeSheetCleanup();
      } finally {
        activeSheetCleanup = null;
      }
    }
    if (activeCleanup) {
      try {
        activeCleanup();
      } finally {
        activeCleanup = null;
      }
    }
    outletEl!.textContent = '';
  }

  function syncNavHighlight(route: AppRoute): void {
    for (const [id, btn] of navButtons.entries()) {
      const active = id === route;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-current', active ? 'page' : 'false');
    }
  }

  function mountRoute(route: AppRoute): void {
    const seq = ++routeMountSeq;
    unmountActiveRoute();
    syncNavHighlight(route);
    syncWebglHeaderPill(route);

    if (route === 'home') {
      homePanelEl!.hidden = false;
      outletEl!.hidden = true;
      return;
    }

    homePanelEl!.hidden = true;
    outletEl!.hidden = false;
    if (route === 'garage' || route === 'arena' || route === 'spec') {
      outletEl!.textContent = '読み込み中…';
    }
    void mountRouteContent(route, seq).catch((err: unknown) => {
      if (seq !== routeMountSeq) return;
      unmountActiveRoute();
      const message = `画面の読み込みに失敗しました: ${err instanceof Error ? err.message : String(err)}`;
      outletEl!.textContent = message;
      announcer.announceNow(message, 'assertive');
    });
  }

  async function mountRouteContent(route: AppRoute, seq: number): Promise<void> {
    if (route === 'garage') {
      const { renderGarageView } = await import('./views/garage-view');
      if (seq !== routeMountSeq) return;
      activeCleanup = renderGarageView(outletEl!, {
        getCurrentMachineJson: () => store.getState().currentMachine.rawJson,
        setCurrentMachineJson: (rawJson: string) => {
          store.setCurrentMachine(buildMachineState(rawJson, store.getState().currentMachine));
        },
        validateMachine: async (rawJson: string): Promise<GarageValidationResult> => {
          const res = String(tryParseMachineJson(rawJson)?.schemaVersion) === '1.1'
            ? validateV14Garage(rawJson) : await bridge.validateViaWorker(rawJson);
          if (store.getState().currentMachine.rawJson === rawJson) store.setCurrentMachine(
            buildMachineState(rawJson, store.getState().currentMachine, res),
          );
          return res;
        },
        onStartArenaRun: () => navigateTo('arena'),
        onAnnounce: (text, priority) => {
          announcer.announceNow(text, priority ?? 'polite');
        },
        mountViewport: (hostEl, options) =>
          mountGarageViewport(hostEl, options, (text, prio) =>
            announcer.announceNow(text, prio ?? 'polite'),
          ),
      });
      activeSheetCleanup = mountMobileBottomSheet('garage');
      return;
    }

    if (route === 'arena') {
      const { mountArenaView } = await import('./views/arena-view');
      if (seq !== routeMountSeq) return;
      const handle = mountArenaView(outletEl!, {
        store,
        simRuntime: runtime,
        onMountViewport: (viewportEl) => {
          const seq = ++arenaViewportMountSeq;
          const ir = tryAssembleLocalIr(store.getState().currentMachine.rawJson);
          void mountArenaViewport(
            viewportEl,
            store.getState().qualityPreset,
            ir,
            (text, prio) => announcer.announceNow(text, prio ?? 'polite'),
          )
            .then((ctrl) => {
              if (seq !== arenaViewportMountSeq) {
                ctrl.dispose();
                return;
              }
              arenaViewportCtrl = ctrl;
              if (pendingArenaCourse) {
                ctrl.setCourse(pendingArenaCourse.courseId, pendingArenaCourse.seed);
              }
            })
            .catch((err) => {
              if (seq !== arenaViewportMountSeq) return;
              viewportEl.textContent = `3D ARENA ビューポート読込失敗: ${err instanceof Error ? err.message : String(err)}`;
              announcer.announceNow('ARENA 3Dビューポートの読込に失敗しました。', 'assertive');
            });
        },
        onUnmountViewport: () => {
          arenaViewportMountSeq += 1;
          if (arenaViewportCtrl) {
            arenaViewportCtrl.dispose();
            arenaViewportCtrl = null;
          }
        },
        onCameraModeChange: (mode) => {
          arenaViewportCtrl?.setCameraMode(mode);
        },
        onCourseChange: (courseId, seed) => {
          pendingArenaCourse = { courseId, seed };
          arenaViewportCtrl?.setCourse(courseId, seed);
        },
        onPlaybackFrame: (info) => {
          arenaViewportCtrl?.updatePlaybackFrame(info.tick, info.timeS, info.ghosts, {
            progress: info.progress,
            bodyPos: info.bodyPos,
            bodyQuat: info.bodyQuat,
            bodyPoses: info.bodyPoses,
            machineIr: info.machineIr,
            physicalPlayback: info.physicalPlayback,
            courseId: info.courseId,
            courseSeed: info.courseSeed,
            ghostStates: info.ghostStates,
          });
        },
        onNavigate: (target) => navigateTo(target),
      });
      activeCleanup = () => handle.dispose();
      activeSheetCleanup = mountMobileBottomSheet('arena');
      return;
    }

    if (route === 'lab') {
      const handle = mountLabView(outletEl!, {
        store,
        simRuntime: runtime,
        onLabStateChange: (readout) => {
          if (readout.anomalies.length > 0) {
            announcer.announceSummary(
              `LAB診断: ${readout.anomalies.join(', ')}`,
              performance.now(),
            );
          }
        },
      });
      activeCleanup = () => handle.dispose();
      return;
    }

    if (route === 'analysis') {
      const handle = mountAnalysisView(outletEl!, {
        store,
      });
      activeCleanup = () => handle.dispose();
      return;
    }

    if (route === 'ranking') {
      const handle = mountRankingView(outletEl!, {
        store,
        onInspectRun: (runId) => {
          store.selectRun(runId);
          navigateTo('analysis');
        },
        onRecalculateRun: () => {
          navigateTo('arena');
        },
      });
      activeCleanup = () => handle.dispose();
      return;
    }

    if (route === 'spec') {
      const { mountSpecView } = await import('./views/spec-view');
      if (seq !== routeMountSeq) return;
      const handle = mountSpecView(outletEl!, {
        store,
        onKitGenerated: (kit) => {
          announcer.announceNow(
            `AI提出キットZIPを生成しました。SHA-256: ${kit.zipSha256.slice(0, 12)}`,
            'polite',
          );
        },
      });
      activeCleanup = () => handle.dispose();
    }
  }

  function navigateTo(route: AppRoute): void {
    if (store.getState().activeRoute !== route) {
      store.setRoute(route);
    }
    const targetHash = route === 'home' ? '' : `#${route}`;
    if (window.location.hash !== targetHash) {
      try {
        window.history.replaceState(
          null,
          '',
          targetHash || window.location.pathname + window.location.search,
        );
      } catch {
        // ignore history error in restricted contexts
      }
    }
    mountRoute(route);
  }

  window.addEventListener('hashchange', () => {
    const r = parseRouteFromHash();
    if (r !== store.getState().activeRoute) {
      store.setRoute(r);
      mountRoute(r);
    }
  });

  window.__FORGE_P4P5_API__ = {
    getRoute: () => store.getState().activeRoute,
    navigate: (route: AppRoute) => navigateTo(route),
    getViewportLeakStats,
    getRuntimeStatus: () => ({
      runtimeMode: runtime.runtimeMode,
      p2p3IntegrationGate: runtime.p2p3IntegrationGate,
      realDeviceIosGate: 'NOT_RUN',
      realDeviceAndroidGate: 'NOT_RUN',
    }),
    getStoreState: () => store.getState(),
  };

  // Mount initial route (defaults to 'home' on `/` with zero `<canvas>`)
  mountRoute(store.getState().activeRoute);
}

export function adaptWorkerValidationOutcome(
  outcome:
    | ValidationMessage
    | { timedOut: true; reason: string }
    | { discardedByMainGuard: true; reason: string }
    | {
        workerError: true;
        status: string;
        code: string;
        message: string;
        runId: string | null;
        workerEpoch: number;
      },
): GarageValidationResult {
  if ('timedOut' in outcome) {
    return {
      status: 'HOST_ABORT',
      valid: false,
      catalogHash: DEFAULT_CATALOG_HASH,
      hashes: null,
      summary: null,
      diagnostics: [
        {
          code: 'PROTOCOL_VERSION_MISMATCH',
          path: '',
          message: `Worker 検証がタイムアウトしました (${outcome.reason})`,
        },
      ],
    };
  }
  if ('discardedByMainGuard' in outcome) {
    return {
      status: 'HOST_ABORT',
      valid: false,
      catalogHash: DEFAULT_CATALOG_HASH,
      hashes: null,
      summary: null,
      diagnostics: [
        {
          code: 'PROTOCOL_VERSION_MISMATCH',
          path: '',
          message: `古い応答を破棄しました (${outcome.reason})`,
        },
      ],
    };
  }
  if ('workerError' in outcome) {
    return {
      status: 'INVALID_INPUT',
      valid: false,
      catalogHash: DEFAULT_CATALOG_HASH,
      hashes: null,
      summary: null,
      diagnostics: [
        {
          code: 'SCHEMA_INVALID',
          path: '',
          message: `${outcome.code}: ${outcome.message}`,
        },
      ],
    };
  }
  return {
    status: outcome.status === 'OK' ? 'OK' : 'INVALID_INPUT',
    valid: outcome.valid,
    catalogHash: outcome.catalogHash,
    hashes: outcome.hashes,
    summary: outcome.summary,
    diagnostics: outcome.diagnostics,
    elapsedMs: outcome.elapsedMs,
  };
}
