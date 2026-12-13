import { adaptWorkerValidationOutcome, initP4P5App } from './p4p5-bootstrap';
/**
 * FORGE ARENA — P0 Browser Verification Console (Main Thread)
 * Strictly WebGL-independent: orchestrates @dimforge/rapier3d-deterministic
 * inside a dedicated module Web Worker using the Section 10.4 protocol.
 */

import {
  PROTOCOL_VERSION,
  DEFAULT_CATALOG_HASH,
  P1EpochRunGuard,
  computeSnapshotByteLength,
  isValidProtocolVersion,
  validateAndProbeVm,
  type GateResult,
  type GateStatus,
  type MainToWorkerMessage,
  type P0BrowserBenchReport,
  type WorkerToMainMessage,
  type ValidateMessage,
  type ValidationMessage,
  type P3GenerateCourseMessage,
  type P3CourseGeneratedMessage,
  type P3RunMessage,
  type P3RunResultMessage,
  type P3VerifyReplayMessage,
  type P3ReplayVerifiedMessage,
} from '@forge-arena/web-worker';

interface ForgeP0WindowState {
  ready: boolean;
  running: boolean;
  status: string;
  workerEpoch: number;
  runId: string | null;
  rapierVersion: string | null;
  lastError: string | null;
  snapshotsReceived: number;
  snapshotsRecycled: number;
}

declare global {
  interface Window {
    __FORGE_P0_REPORT__?: P0BrowserBenchReport | null;
    __FORGE_P0_STATE__?: ForgeP0WindowState;
    __FORGE_RUN_P0__?: () => void;
    __FORGE_P1_API__?: {
      validate: (
        req: Omit<ValidateMessage, 'protocolVersion' | 'workerEpoch' | 'type'> & {
          workerEpoch?: number;
        },
        timeoutMs?: number,
      ) => Promise<
        | ValidationMessage
        | { timedOut: true; reason: string }
        | { discardedByMainGuard: true; reason: string }
        | { workerError: true; status: string; code: string; message: string; runId: string | null; workerEpoch: number }
      >;
      validateAndProbeVm: typeof validateAndProbeVm;
      getGuardStats: () => ReturnType<P1EpochRunGuard['getStats']>;
      checkGuardResponse: (msg: ValidationMessage) => boolean;
      getEpoch: () => number;
      restartWorker: () => void;
      catalogHash: string;
    };
    __FORGE_P3_API__?: {
      generateCourse: (
        req: Omit<P3GenerateCourseMessage, 'protocolVersion' | 'workerEpoch' | 'type'> & {
          workerEpoch?: number;
        },
        timeoutMs?: number,
      ) => Promise<P3CourseGeneratedMessage | { workerError: true; status?: string; code: string; message: string } | { timedOut: true }>;
      runHeadless: (
        req: Omit<P3RunMessage, 'protocolVersion' | 'workerEpoch' | 'type'> & {
          workerEpoch?: number;
        },
        timeoutMs?: number,
      ) => Promise<P3RunResultMessage | { workerError: true; status?: string; code: string; message: string } | { timedOut: true }>;
      verifyReplay: (
        req: Omit<P3VerifyReplayMessage, 'protocolVersion' | 'workerEpoch' | 'type'> & {
          workerEpoch?: number;
        },
        timeoutMs?: number,
      ) => Promise<P3ReplayVerifiedMessage | { workerError: true; status?: string; code: string; message: string } | { timedOut: true }>;
      getEpoch: () => number;
    };
  }
}

const elStatusBadge = document.getElementById('worker-status-badge') as HTMLSpanElement;
const elOverallBadge = document.getElementById('overall-status-badge') as HTMLSpanElement;
const elRunIdLabel = document.getElementById('run-id-label') as HTMLSpanElement;
const elBtnRun = document.getElementById('btn-run-p0') as HTMLButtonElement;
const elBtnAbort = document.getElementById('btn-abort-p0') as HTMLButtonElement;
const elBtnDownload = document.getElementById('btn-download-json') as HTMLButtonElement;
const elBtnRestart = document.getElementById('btn-restart-worker') as HTMLButtonElement;
const elProgressLabel = document.getElementById('progress-label') as HTMLSpanElement;
const elProgressCounter = document.getElementById('progress-counter') as HTMLSpanElement;
const elProgressTrack = document.getElementById('progress-track') as HTMLDivElement;
const elProgressFill = document.getElementById('progress-fill') as HTMLDivElement;
const elErrorBanner = document.getElementById('error-banner') as HTMLDivElement;
const elEnvRapier = document.getElementById('env-rapier') as HTMLElement;
const elEnvWasmInit = document.getElementById('env-wasm-init') as HTMLElement;
const elEnvCores = document.getElementById('env-cores') as HTMLElement;
const elEnvEpoch = document.getElementById('env-epoch') as HTMLElement;
const elEnvUa = document.getElementById('env-ua') as HTMLElement;
const elKpiGates = document.getElementById('kpi-gates') as HTMLElement;
const elKpiSmallP95 = document.getElementById('kpi-small-p95') as HTMLElement;
const elKpiMaxP95 = document.getElementById('kpi-max-p95') as HTMLElement;
const elKpiSnapP95 = document.getElementById('kpi-snap-p95') as HTMLElement;
const elTotalDuration = document.getElementById('total-duration-label') as HTMLElement;
const elGatesTbody = document.getElementById('gates-tbody') as HTMLTableSectionElement;
const elJsonPreview = document.getElementById('json-preview') as HTMLPreElement;

let worker: Worker | null = null;
let workerEpoch = 0;
let activeRunId: string | null = null;
let latestReport: P0BrowserBenchReport | null = null;
const p1Guard = new P1EpochRunGuard(0);
type PendingValidationOutcome =
  | ValidationMessage
  | { timedOut: true; reason: string }
  | { discardedByMainGuard: true; reason: string }
  | { workerError: true; status: string; code: string; message: string; runId: string | null; workerEpoch: number };
const pendingValidations = new Map<string, (msg: PendingValidationOutcome) => void>();
const pendingP3Requests = new Map<string, { resolve: (msg: unknown) => void; timer: number }>();

const state: ForgeP0WindowState = {
  ready: false,
  running: false,
  status: 'INIT',
  workerEpoch: 0,
  runId: null,
  rapierVersion: null,
  lastError: null,
  snapshotsReceived: 0,
  snapshotsRecycled: 0,
};

window.__FORGE_P0_REPORT__ = null;
window.__FORGE_P0_STATE__ = state;

function setBadge(el: HTMLElement, text: string, kind: 'pass' | 'fail' | 'running' | 'neutral'): void {
  el.textContent = text;
  el.className = `badge badge-${kind}`;
}

function showError(msg: string | null): void {
  state.lastError = msg;
  if (msg) {
    elErrorBanner.textContent = msg;
    elErrorBanner.hidden = false;
  } else {
    elErrorBanner.textContent = '';
    elErrorBanner.hidden = true;
  }
}

function updateButtons(): void {
  elBtnRun.disabled = !state.ready || state.running;
  elBtnAbort.disabled = !state.running;
  elBtnDownload.disabled = latestReport === null;
}

function postToWorker(msg: MainToWorkerMessage, transfer?: Transferable[]): void {
  if (!worker) return;
  if (transfer && transfer.length > 0) {
    worker.postMessage(msg, transfer);
  } else {
    worker.postMessage(msg);
  }
}

function makeRunId(): string {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = Math.floor(Math.random() * 0xffff)
    .toString(16)
    .padStart(4, '0');
  return `p0-${ts}-${rand}`;
}

function gateBadgeKind(status: GateStatus | 'RUNNING'): 'pass' | 'fail' | 'running' | 'neutral' {
  if (status === 'PASS') return 'pass';
  if (status === 'FAIL') return 'fail';
  if (status === 'RUNNING') return 'running';
  return 'neutral';
}

function renderGateRows(gates: readonly GateResult[]): void {
  elGatesTbody.textContent = '';
  for (const g of gates) {
    const tr = document.createElement('tr');

    const tdId = document.createElement('td');
    tdId.className = 'gate-id';
    tdId.textContent = g.id;
    tr.appendChild(tdId);

    const tdName = document.createElement('td');
    tdName.textContent = g.name;
    tr.appendChild(tdName);

    const tdStatus = document.createElement('td');
    const badge = document.createElement('span');
    setBadge(badge, g.status, gateBadgeKind(g.status));
    tdStatus.appendChild(badge);
    tr.appendChild(tdStatus);

    const tdTime = document.createElement('td');
    tdTime.className = 'gate-time';
    tdTime.textContent = `${g.durationMs.toFixed(2)} ms`;
    tr.appendChild(tdTime);

    const tdSummary = document.createElement('td');
    tdSummary.className = 'gate-summary';
    tdSummary.textContent = g.summary;
    tr.appendChild(tdSummary);

    elGatesTbody.appendChild(tr);
  }
}

function renderReport(report: P0BrowserBenchReport): void {
  latestReport = report;
  window.__FORGE_P0_REPORT__ = report;

  const overallKind = report.status === 'OK' ? 'pass' : report.status === 'HOST_ABORT' ? 'neutral' : 'fail';
  setBadge(elOverallBadge, report.status, overallKind);

  elKpiGates.textContent = `${report.summary.requiredPassed} / ${report.summary.requiredGates}`;
  elKpiSmallP95.textContent = `${report.performance.smallFixtureStepMs.p95Ms.toFixed(3)} ms`;
  elKpiMaxP95.textContent = `${report.performance.maxFixtureStepMs.p95Ms.toFixed(3)} ms`;
  elKpiSnapP95.textContent = `${report.performance.snapshotSmallMs.p95Ms.toFixed(3)} / ${report.performance.restoreSmallMs.p95Ms.toFixed(3)} ms`;
  elTotalDuration.textContent = `所要時間: ${report.summary.totalDurationMs.toFixed(1)} ms`;

  renderGateRows(report.gates);
  elJsonPreview.textContent = JSON.stringify(report, null, 2);
}

function clearRenderedReport(): void {
  elKpiGates.textContent = '—';
  elKpiSmallP95.textContent = '—';
  elKpiMaxP95.textContent = '—';
  elKpiSnapP95.textContent = '—';
  elTotalDuration.textContent = '';
  elGatesTbody.textContent = '';
  elJsonPreview.textContent = '';
}

function handleWorkerMessage(msg: WorkerToMainMessage): void {
  // Validate protocolVersion and discard stale messages from previous worker epochs (Section 10.4)
  if (!msg || !isValidProtocolVersion(msg.protocolVersion)) {
    return;
  }
  if (msg.workerEpoch !== workerEpoch) {
    if (msg.type === 'validation') {
      p1Guard.shouldAcceptResponse(msg);
    }
    return;
  }

  switch (msg.type) {
    case 'ready': {
      state.ready = true;
      state.running = false;
      state.status = 'READY';
      state.rapierVersion = msg.rapierVersion;
      setBadge(elStatusBadge, 'READY', 'pass');
      elEnvRapier.textContent = `rapier3d-deterministic ${msg.rapierVersion}`;
      elEnvWasmInit.textContent = `${msg.wasmInitMs.toFixed(2)} ms`;
      elEnvCores.textContent = String(msg.hardwareConcurrency);
      elEnvEpoch.textContent = String(msg.workerEpoch);
      elEnvUa.textContent = msg.userAgent;
      elProgressLabel.textContent = '待機中 — P0 独立検証を実行できます';
      showError(null);
      updateButtons();

      if (new URLSearchParams(window.location.search).get('autorun') === '1') {
        startBenchRun();
      }
      break;
    }

    case 'progress': {
      if (msg.runId !== activeRunId) return;
      const pct = msg.totalCount > 0 ? Math.round((msg.completedCount / msg.totalCount) * 100) : 0;
      elProgressLabel.textContent = `[${msg.gateId}] ${msg.gateName} (${msg.status})`;
      elProgressCounter.textContent = `${msg.completedCount} / ${msg.totalCount}`;
      elProgressTrack.setAttribute('aria-valuemax', String(msg.totalCount));
      elProgressTrack.setAttribute('aria-valuenow', String(msg.completedCount));
      elProgressFill.style.width = `${pct}%`;
      break;
    }

    case 'validation': {
      if (!p1Guard.shouldAcceptResponse(msg)) {
        const stale = pendingValidations.get(msg.runId);
        if (stale) {
          pendingValidations.delete(msg.runId);
          stale({ discardedByMainGuard: true, reason: 'STALE_RUN_RESPONSE' });
        }
        return;
      }
      const resolver = pendingValidations.get(msg.runId);
      if (resolver) {
        pendingValidations.delete(msg.runId);
        resolver(msg);
      }
      break;
    }

    case 'p3_course_generated':
    case 'p3_run_result':
    case 'p3_replay_verified': {
      const key = msg.requestId ?? msg.runId ?? '';
      const entry = pendingP3Requests.get(key);
      if (entry) {
        pendingP3Requests.delete(key);
        window.clearTimeout(entry.timer);
        entry.resolve(msg);
      }
      break;
    }

    case 'benchResult': {
      if (msg.runId !== activeRunId) return;
      state.running = false;
      state.status = msg.report.status;
      setBadge(
        elStatusBadge,
        msg.report.status,
        msg.report.status === 'OK' ? 'pass' : msg.report.status === 'HOST_ABORT' ? 'neutral' : 'fail',
      );
      elProgressLabel.textContent =
        msg.report.status === 'OK'
          ? `全必須ゲート合格 (${msg.report.summary.requiredPassed}/${msg.report.summary.requiredGates})`
          : `完了 (${msg.report.status})`;
      elProgressCounter.textContent = `${msg.report.summary.totalGates} / ${msg.report.summary.totalGates}`;
      elProgressFill.style.width = '100%';
      renderReport(msg.report);
      updateButtons();
      break;
    }

    case 'error': {
      const p3Key = msg.requestId ?? msg.runId ?? '';
      if (p3Key && pendingP3Requests.has(p3Key)) {
        const entry = pendingP3Requests.get(p3Key)!;
        pendingP3Requests.delete(p3Key);
        window.clearTimeout(entry.timer);
        entry.resolve({ workerError: true, status: msg.status, code: msg.code, message: msg.message });
        return;
      }
      if (msg.runId !== null && pendingValidations.has(msg.runId)) {
        const resolver = pendingValidations.get(msg.runId)!;
        pendingValidations.delete(msg.runId);
        resolver({
          workerError: true,
          status: msg.status,
          code: msg.code,
          message: msg.message,
          runId: msg.runId,
          workerEpoch: msg.workerEpoch,
        });
        return;
      }
      if (msg.runId !== null && msg.runId !== activeRunId) return;
      state.running = false;
      state.status = msg.status;
      const badgeKind = msg.status === 'HOST_ABORT' ? 'neutral' : 'fail';
      setBadge(elStatusBadge, msg.status, badgeKind);
      setBadge(elOverallBadge, msg.status, badgeKind);
      showError(`[${msg.code}] ${msg.message}`);
      updateButtons();
      break;
    }

    case 'disposed': {
      state.ready = false;
      state.running = false;
      state.status = 'DISPOSED';
      setBadge(elStatusBadge, 'DISPOSED', 'neutral');
      updateButtons();
      break;
    }

    case 'snapshot': {
      // Section 10.4 & R1-07: Validate snapshot bodyCount/byteLength and recycle back to worker with zero-copy transfer
      if (msg.runId !== activeRunId) {
        break;
      }
      const buf = msg.buffer;
      if (
        !(buf instanceof ArrayBuffer) ||
        buf.byteLength === 0 ||
        !Number.isInteger(msg.bodyCount) ||
        msg.bodyCount < 0 ||
        !Number.isInteger(msg.continuousJointCount) ||
        msg.continuousJointCount < 0
      ) {
        break;
      }
      const expectedByteLength = computeSnapshotByteLength(msg.bodyCount, msg.continuousJointCount);
      if (buf.byteLength !== expectedByteLength) {
        break;
      }
      state.snapshotsReceived += 1;
      const byteLength = buf.byteLength;
      postToWorker(
        {
          type: 'recycleBuffer',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: msg.workerEpoch,
          runId: msg.runId,
          poolGeneration: msg.poolGeneration,
          bufferId: msg.bufferId,
          byteLength,
          buffer: buf,
        },
        [buf],
      );
      if (buf.byteLength === 0) {
        state.snapshotsRecycled += 1;
      }
      break;
    }
  }
}

function spawnWorker(): void {
  if (worker) {
    postToWorker({
      type: 'dispose',
      protocolVersion: PROTOCOL_VERSION,
      workerEpoch,
      runId: null,
    });
    worker.terminate();
    worker = null;
  }

  workerEpoch += 1;
  p1Guard.advanceEpoch(workerEpoch);
  for (const [runId, resolve] of pendingValidations) {
    resolve({ workerError: true, status: 'HOST_ABORT', code: 'WORKER_RESTARTED',
      message: 'Worker restarted before validation completed.', runId, workerEpoch });
  }
  pendingValidations.clear();
  for (const [, entry] of pendingP3Requests) {
    window.clearTimeout(entry.timer);
    entry.resolve({
      workerError: true,
      status: 'HOST_ABORT',
      code: 'WORKER_RESTARTED',
      message: 'Worker restarted before P3 request completed.',
    });
  }
  pendingP3Requests.clear();
  activeRunId = null;
  state.ready = false;
  state.running = false;
  state.status = 'INIT';
  state.workerEpoch = workerEpoch;
  state.runId = null;
  state.snapshotsReceived = 0;
  state.snapshotsRecycled = 0;
  setBadge(elStatusBadge, 'INIT', 'running');
  if (latestReport === null) {
    setBadge(elOverallBadge, 'NOT_RUN', 'neutral');
  }
  elProgressLabel.textContent = 'Web Worker / Rapier WASM 起動中…';
  elProgressFill.style.width = '0%';
  elEnvEpoch.textContent = String(workerEpoch);
  showError(null);
  updateButtons();

  const nextWorker = new Worker(new URL('../../web-worker/src/worker.ts', import.meta.url), {
    type: 'module',
  });
  worker = nextWorker;

  nextWorker.addEventListener('message', (ev: MessageEvent<WorkerToMainMessage>) => {
    if (nextWorker !== worker) return;
    handleWorkerMessage(ev.data);
  });

  nextWorker.addEventListener('error', (ev: ErrorEvent) => {
    if (nextWorker !== worker) return;
    state.ready = false;
    state.running = false;
    state.status = 'NUMERICAL_FAILURE';
    setBadge(elStatusBadge, 'ERROR', 'fail');
    setBadge(elOverallBadge, 'NUMERICAL_FAILURE', 'fail');
    showError(`Worker runtime error: ${ev.message}`);
    updateButtons();
  });

  postToWorker({
    type: 'init',
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch,
    runId: null,
  });
}

function startBenchRun(): void {
  if (!state.ready || state.running) return;
  const runId = makeRunId();
  activeRunId = runId;
  latestReport = null;
  window.__FORGE_P0_REPORT__ = null;
  clearRenderedReport();

  state.running = true;
  state.status = 'RUNNING';
  state.runId = runId;
  state.snapshotsReceived = 0;
  state.snapshotsRecycled = 0;
  elRunIdLabel.textContent = `runId: ${runId}`;
  setBadge(elStatusBadge, 'RUNNING', 'running');
  setBadge(elOverallBadge, 'RUNNING', 'running');
  elProgressLabel.textContent = 'P0 試験スイート実行中…';
  elProgressCounter.textContent = '0 / 15';
  elProgressFill.style.width = '0%';
  showError(null);
  updateButtons();

  postToWorker({
    type: 'bench',
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch,
    runId,
  });
}

function abortBenchRun(): void {
  if (!state.running || !activeRunId) return;
  postToWorker({
    type: 'abort',
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch,
    runId: activeRunId,
    reason: 'USER_REQUESTED',
  });
}

function downloadLatestReport(): void {
  if (!latestReport) return;
  const jsonText = JSON.stringify(latestReport, null, 2);
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `forge-arena-p0-report-${latestReport.runId}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

window.__FORGE_RUN_P0__ = startBenchRun;
window.__FORGE_P1_API__ = {
  validate(req, timeoutMs = 10000) {
    if (pendingValidations.has(req.runId)) {
      return Promise.resolve({ workerError: true, status: 'INVALID_INPUT', code: 'DUPLICATE_PENDING_RUN_ID',
        message: 'Validation runId is already pending.', runId: req.runId, workerEpoch });
    }
    const targetEpoch = req.workerEpoch ?? workerEpoch;
    const isStaleEpoch = targetEpoch !== workerEpoch;
    if (!isStaleEpoch) {
      p1Guard.registerRun(req.runId);
    }
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingValidations.delete(req.runId);
        resolve({
          timedOut: true,
          reason: isStaleEpoch ? 'STALE_EPOCH_NO_RESPONSE' : 'TIMEOUT',
        });
      }, isStaleEpoch ? Math.min(timeoutMs, 350) : timeoutMs);
      pendingValidations.set(req.runId, (res) => {
        window.clearTimeout(timer);
        resolve(res);
      });
      postToWorker({
        type: 'validate',
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: targetEpoch,
        runId: req.runId,
        requestId: req.requestId,
        machineJson: req.machineJson,
        rulesetId: req.rulesetId,
        expectedCatalogHash: req.expectedCatalogHash,
        probeVmTicks: req.probeVmTicks,
      });
    });
  },
  validateAndProbeVm,
  getGuardStats: () => p1Guard.getStats(),
  checkGuardResponse: (msg) => p1Guard.shouldAcceptResponse(msg),
  getEpoch: () => workerEpoch,
  restartWorker: spawnWorker,
  catalogHash: DEFAULT_CATALOG_HASH,
};


let p3ReqSeq = 0;

window.__FORGE_P3_API__ = {
  generateCourse(req, timeoutMs = 15000) {
    const reqId = req.requestId ?? `p3-gen-${req.runId ?? 'none'}-${++p3ReqSeq}`;
    if (pendingP3Requests.has(reqId)) {
      return Promise.resolve({
        workerError: true,
        status: 'INVALID_INPUT',
        code: 'DUPLICATE_REQUEST_ID',
        message: `Duplicate in-flight P3 requestId: ${reqId}`,
      });
    }
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingP3Requests.delete(reqId);
        resolve({ timedOut: true });
      }, timeoutMs);
      pendingP3Requests.set(reqId, {
        timer,
        resolve: (res) => {
          resolve(
            res as
              | P3CourseGeneratedMessage
              | { workerError: true; status?: string; code: string; message: string },
          );
        },
      });
      postToWorker({
        ...req,
        type: 'p3_generate_course',
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: req.workerEpoch ?? workerEpoch,
        requestId: reqId,
      });
    });
  },
  runHeadless(req, timeoutMs = 30000) {
    const reqId = req.requestId ?? `p3-run-${req.runId}-${++p3ReqSeq}`;
    if (pendingP3Requests.has(reqId)) {
      return Promise.resolve({
        workerError: true,
        status: 'INVALID_INPUT',
        code: 'DUPLICATE_REQUEST_ID',
        message: `Duplicate in-flight P3 requestId: ${reqId}`,
      });
    }
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingP3Requests.delete(reqId);
        resolve({ timedOut: true });
      }, timeoutMs);
      pendingP3Requests.set(reqId, {
        timer,
        resolve: (res) => {
          resolve(
            res as
              | P3RunResultMessage
              | { workerError: true; status?: string; code: string; message: string },
          );
        },
      });
      postToWorker({
        ...req,
        type: 'p3_run',
        protocolVersion: PROTOCOL_VERSION,
        workerEpoch: req.workerEpoch ?? workerEpoch,
        requestId: reqId,
      });
    });
  },
  verifyReplay(req, timeoutMs = 15000) {
    const reqId = req.requestId ?? `p3-rpl-${req.runId ?? 'none'}-${++p3ReqSeq}`;
    if (pendingP3Requests.has(reqId)) {
      return Promise.resolve({
        workerError: true,
        status: 'INVALID_INPUT',
        code: 'DUPLICATE_REQUEST_ID',
        message: `Duplicate in-flight P3 requestId: ${reqId}`,
      });
    }
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingP3Requests.delete(reqId);
        resolve({ timedOut: true });
      }, timeoutMs);
      pendingP3Requests.set(reqId, {
        timer,
        resolve: (res) => {
          resolve(
            res as
              | P3ReplayVerifiedMessage
              | { workerError: true; status?: string; code: string; message: string },
          );
        },
      });
      const copy = new Uint8Array(req.replayBytes.byteLength);
      copy.set(req.replayBytes);
      postToWorker(
        {
          ...req,
          replayBytes: copy,
          type: 'p3_verify_replay',
          protocolVersion: PROTOCOL_VERSION,
          workerEpoch: req.workerEpoch ?? workerEpoch,
          requestId: reqId,
        },
        [copy.buffer],
      );
    });
  },
  getEpoch: () => workerEpoch,
};

elBtnRun.addEventListener('click', startBenchRun);
elBtnAbort.addEventListener('click', abortBenchRun);
elBtnDownload.addEventListener('click', downloadLatestReport);
elBtnRestart.addEventListener('click', spawnWorker);

spawnWorker();

let p4p5ValidateSeq = 0;
initP4P5App({
  async validateViaWorker(rawJson: string) {
    const api = window.__FORGE_P1_API__;
    if (!api) {
      return {
        status: 'HOST_ABORT',
        valid: false,
        catalogHash: DEFAULT_CATALOG_HASH,
        hashes: null,
        summary: null,
        diagnostics: [{ code: 'PROTOCOL_VERSION_MISMATCH', path: '', message: 'Worker API is not initialized.' }],
      };
    }
    p4p5ValidateSeq += 1;
    const outcome = await api.validate({
      runId: `garage-validate-${p4p5ValidateSeq}`,
      machineJson: rawJson,
      rulesetId: 'terrain-open-1',
      expectedCatalogHash: DEFAULT_CATALOG_HASH,
      probeVmTicks: 4,
    });
    return adaptWorkerValidationOutcome(outcome);
  },
});
