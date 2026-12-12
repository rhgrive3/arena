import {
  MainSnapshotReceiver,
  PROTOCOL_VERSION,
  type CoverageMatrixEntry,
  type EngineRuntimeInfo,
  type MainToWorkerMessage,
  type P0BenchReport,
  type WorkerToMainMessage,
  type GateOutcome,
  type PercentileStatsMs,
} from '@forge-arena/web-worker';

interface AppState {
  workerEpoch: number;
  workerState: 'BOOTING' | 'READY' | 'ERROR';
  benchStatus: 'IDLE' | 'RUNNING' | 'OK' | 'BENCH_FAILED' | 'NUMERICAL_FAILURE' | 'HOST_ABORT';
  activeRunId: string | null;
  engine: EngineRuntimeInfo | null;
  lastReport: P0BenchReport | null;
  lastReportJson: string | null;
}

const state: AppState = {
  workerEpoch: 0,
  workerState: 'BOOTING',
  benchStatus: 'IDLE',
  activeRunId: null,
  engine: null,
  lastReport: null,
  lastReportJson: null,
};

let worker: Worker | null = null;
let snapshotReceiver: MainSnapshotReceiver | null = null;
let runCounter = 0;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element #${id}`);
  return el as T;
}

const elWorkerBadge = requireEl<HTMLSpanElement>('worker-status-badge');
const elBenchBadge = requireEl<HTMLSpanElement>('bench-status-badge');
const elLiveAnnouncer = requireEl<HTMLDivElement>('live-announcer');
const btnRunBench = requireEl<HTMLButtonElement>('btn-run-bench');
const btnExportJson = requireEl<HTMLButtonElement>('btn-export-json');
const btnCopyJson = requireEl<HTMLButtonElement>('btn-copy-json');
const btnRestartWorker = requireEl<HTMLButtonElement>('btn-restart-worker');
const elProgressStrip = requireEl<HTMLElement>('progress-strip');
const elProgressLabel = requireEl<HTMLSpanElement>('progress-label');
const elProgressCount = requireEl<HTMLSpanElement>('progress-count');
const elProgressFill = requireEl<HTMLDivElement>('progress-fill');
const elProgressTrack = elProgressStrip.querySelector<HTMLDivElement>('.progress-track');

const valEnginePkg = requireEl<HTMLElement>('val-engine-pkg');
const valWorkerEpoch = requireEl<HTMLElement>('val-worker-epoch');
const valColdInit = requireEl<HTMLElement>('val-cold-init');
const valWasmSize = requireEl<HTMLElement>('val-wasm-size');
const valWasmSha = requireEl<HTMLElement>('val-wasm-sha');
const valStateDigest = requireEl<HTMLElement>('val-state-digest');
const valGateSummary = requireEl<HTMLElement>('val-gate-summary');
const valReleaseReady = requireEl<HTMLSpanElement>('val-release-ready');
const valWasmMem = requireEl<HTMLElement>('val-wasm-mem');
const valJsHeap = requireEl<HTMLElement>('val-js-heap');
const valRunId = requireEl<HTMLElement>('val-run-id');
const valJsonBytes = requireEl<HTMLElement>('val-json-bytes');

const gatesTbody = requireEl<HTMLTableSectionElement>('gates-tbody');
const coverageTbody = requireEl<HTMLTableSectionElement>('coverage-tbody');
const perfTbody = requireEl<HTMLTableSectionElement>('perf-tbody');
const jsonViewer = requireEl<HTMLPreElement>('bench-json-output');

function announce(text: string): void {
  elLiveAnnouncer.textContent = text;
}

function fmtMs(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return v < 1 ? `${v.toFixed(3)} ms` : `${v.toFixed(2)} ms`;
}

function fmtBytes(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 'Unavailable';
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MiB (${v.toLocaleString()} B)`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KiB (${v.toLocaleString()} B)`;
  return `${v} B`;
}

function statusBadgeClass(status: string): string {
  if (status === 'PASS' || status === 'OK' || status === 'READY') return 'badge badge-pass';
  if (
    status === 'FAIL' ||
    status === 'BENCH_FAILED' ||
    status === 'NUMERICAL_FAILURE' ||
    status === 'ERROR' ||
    status === 'HOST_ABORT'
  ) {
    return 'badge badge-fail';
  }
  if (status === 'NOT_RUN') return 'badge badge-notrun';
  return 'badge badge-idle';
}

function statusSymbol(status: string): string {
  if (status === 'PASS' || status === 'OK' || status === 'READY') return '✓';
  if (
    status === 'FAIL' ||
    status === 'BENCH_FAILED' ||
    status === 'NUMERICAL_FAILURE' ||
    status === 'ERROR' ||
    status === 'HOST_ABORT'
  ) {
    return '✕';
  }
  if (status === 'NOT_RUN') return '—';
  return '•';
}

function createStatusBadgeEl(status: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = statusBadgeClass(status);
  span.textContent = `${statusSymbol(status)} ${status}`;
  return span;
}

function updateHeaderAndControls(): void {
  elWorkerBadge.className = statusBadgeClass(state.workerState);
  elWorkerBadge.dataset.workerState = state.workerState;
  elWorkerBadge.dataset.workerEpoch = String(state.workerEpoch);
  elWorkerBadge.textContent = `${statusSymbol(state.workerState)} WORKER: ${state.workerState} (E${state.workerEpoch})`;

  elBenchBadge.className = statusBadgeClass(state.benchStatus);
  elBenchBadge.dataset.benchStatus = state.benchStatus;
  elBenchBadge.textContent = `${statusSymbol(state.benchStatus)} BENCH: ${state.benchStatus}`;

  valWorkerEpoch.textContent = String(state.workerEpoch);
  btnRunBench.disabled = state.workerState !== 'READY' || state.benchStatus === 'RUNNING';
  btnExportJson.disabled = state.lastReportJson === null;
  btnCopyJson.disabled = state.lastReportJson === null;
}

function updateEngineView(engine: EngineRuntimeInfo): void {
  valEnginePkg.textContent = `${engine.packageName}@${engine.packageVersion} (native ${engine.rapierVersion})`;
  valColdInit.textContent = fmtMs(engine.coldWasmInitMs);
  valWasmSize.textContent = fmtBytes(engine.wasmByteLength);
  valWasmSha.textContent = engine.wasmSha256;
}

function summarizeGateMetrics(gate: GateOutcome): string {
  const entries = Object.entries(gate.metrics).slice(0, 4);
  if (entries.length === 0) return gate.notes ?? '—';
  return entries
    .map(([k, v]) => {
      if (typeof v === 'number') return `${k}=${Number.isInteger(v) ? v : v.toPrecision(4)}`;
      if (typeof v === 'string' && v.length > 20) return `${k}=${v.slice(0, 16)}…`;
      return `${k}=${String(v)}`;
    })
    .join(', ');
}

function renderGatesTable(gates: readonly GateOutcome[]): void {
  gatesTbody.replaceChildren();
  for (const gate of gates) {
    const tr = document.createElement('tr');

    const tdId = document.createElement('td');
    tdId.className = 'mono-wrap';
    tdId.textContent = gate.id;
    tdId.title = gate.name;

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(createStatusBadgeEl(gate.status));

    const tdTime = document.createElement('td');
    tdTime.className = 'mono-wrap';
    tdTime.textContent = fmtMs(gate.durationMs);

    const tdMetrics = document.createElement('td');
    tdMetrics.className = 'mono-wrap';
    tdMetrics.textContent = summarizeGateMetrics(gate);

    tr.append(tdId, tdStatus, tdTime, tdMetrics);
    gatesTbody.appendChild(tr);
  }
}

function renderCoverageTable(
  matrix: readonly CoverageMatrixEntry[],
  releaseMatrixComplete: boolean,
): void {
  coverageTbody.replaceChildren();
  valReleaseReady.className = statusBadgeClass(releaseMatrixComplete ? 'PASS' : 'NOT_RUN');
  valReleaseReady.textContent = releaseMatrixComplete
    ? '✓ RELEASE MATRIX: COMPLETE'
    : '— RELEASE MATRIX: INCOMPLETE (NOT_RUN PRESENT)';

  for (const row of matrix) {
    const tr = document.createElement('tr');

    const tdTarget = document.createElement('td');
    tdTarget.className = 'mono-wrap';
    tdTarget.textContent = row.target;

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(createStatusBadgeEl(row.status));

    const tdReason = document.createElement('td');
    tdReason.textContent = row.reason;

    tr.append(tdTarget, tdStatus, tdReason);
    coverageTbody.appendChild(tr);
  }
}

function renderPerfTable(report: P0BenchReport): void {
  perfTbody.replaceChildren();
  const rows: Array<{ label: string; stats: PercentileStatsMs | null }> = [
    { label: 'Small Fixture Step', stats: report.performance.smallFixtureStepMs },
    { label: 'Max Fixture (48 Bodies) Step', stats: report.performance.maxFixture48BodiesStepMs },
    { label: 'Checkpoint Serialize', stats: report.performance.checkpointSerializeMs },
    { label: 'Checkpoint Restore', stats: report.performance.checkpointRestoreMs },
  ];

  // Also include any gate with explicit percentile timings not already shown
  for (const g of report.gates) {
    if (g.timings) {
      const exists = rows.some((r) => r.stats === g.timings);
      if (!exists) {
        rows.push({ label: `${g.id} Timings`, stats: g.timings });
      }
    }
  }

  for (const row of rows) {
    const tr = document.createElement('tr');
    const tdLabel = document.createElement('td');
    tdLabel.textContent = row.label;

    const tdP50 = document.createElement('td');
    tdP50.className = 'mono-wrap';
    tdP50.textContent = fmtMs(row.stats?.p50Ms);

    const tdP95 = document.createElement('td');
    tdP95.className = 'mono-wrap';
    tdP95.textContent = fmtMs(row.stats?.p95Ms);

    const tdP99 = document.createElement('td');
    tdP99.className = 'mono-wrap';
    tdP99.textContent = fmtMs(row.stats?.p99Ms);

    tr.append(tdLabel, tdP50, tdP95, tdP99);
    perfTbody.appendChild(tr);
  }

  valWasmMem.textContent = fmtBytes(report.performance.wasmMemoryBytes);
  valJsHeap.textContent = fmtBytes(report.performance.jsHeapUsedBytes);
  valRunId.textContent = report.runId;
  valStateDigest.textContent = report.determinism.stateDigest ?? '—';
}

function renderReport(report: P0BenchReport): void {
  const pretty = JSON.stringify(report, null, 2);
  state.lastReport = report;
  state.lastReportJson = pretty;
  state.benchStatus = report.status === 'INVALID_INPUT' ? 'BENCH_FAILED' : report.status;

  updateEngineView(report.engine);
  valGateSummary.textContent = `${report.summary.passed} PASS · ${report.summary.failed} FAIL · ${report.summary.notRun} NOT_RUN (Total ${report.summary.total})`;
  renderGatesTable(report.gates);
  renderCoverageTable(report.coverageMatrix, report.releaseMatrixComplete);
  renderPerfTable(report);

  jsonViewer.textContent = pretty;
  const byteLen = new TextEncoder().encode(pretty).byteLength;
  valJsonBytes.textContent = fmtBytes(byteLen);
  elProgressStrip.hidden = true;

  updateHeaderAndControls();
  announce(`P0 bench finished with status ${report.status}: ${report.summary.passed} of ${report.summary.total} passed.`);
}

function postToWorker(msg: MainToWorkerMessage, transfer?: Transferable[]): void {
  if (!worker) return;
  if (transfer && transfer.length > 0) {
    worker.postMessage(msg, transfer);
  } else {
    worker.postMessage(msg);
  }
}

function handleWorkerMessage(msg: WorkerToMainMessage): void {
  if (!msg || msg.protocolVersion !== PROTOCOL_VERSION) return;
  if (msg.workerEpoch !== state.workerEpoch) {
    // Discard stale-epoch messages (including snapshots) for GC; old worker is already terminated
    return;
  }

  switch (msg.type) {
    case 'ready':
      state.workerState = 'READY';
      state.engine = msg.engine;
      updateEngineView(msg.engine);
      updateHeaderAndControls();
      break;
    case 'benchProgress': {
      if (msg.runId !== state.activeRunId) return;
      elProgressStrip.hidden = false;
      elProgressLabel.textContent = `Running: ${msg.currentGateId}`;
      elProgressCount.textContent = `${msg.completedCount} / ${msg.totalCount}`;
      const pct = msg.totalCount > 0 ? Math.min(100, Math.round((msg.completedCount / msg.totalCount) * 100)) : 0;
      elProgressFill.style.width = `${pct}%`;
      elProgressTrack?.setAttribute('aria-valuenow', String(pct));
      break;
    }
    case 'benchResult':
      if (msg.runId !== state.activeRunId) return;
      renderReport(msg.report);
      break;
    case 'snapshot':
      snapshotReceiver?.onSnapshot(msg);
      break;
    case 'error':
      if (msg.fatal) {
        state.workerState = 'ERROR';
      }
      if (state.benchStatus === 'RUNNING') {
        state.benchStatus = 'HOST_ABORT';
      }
      elProgressStrip.hidden = true;
      jsonViewer.textContent = JSON.stringify(
        { error: msg.code, message: msg.message, details: msg.details ?? null },
        null,
        2,
      );
      updateHeaderAndControls();
      announce(`Worker error: ${msg.code}`);
      break;
    case 'validation':
    case 'telemetry':
    case 'result':
    case 'disposed':
      break;
    default: {
      const _exhaustive: never = msg;
      void _exhaustive;
    }
  }
}

function spawnWorker(): void {
  if (worker) {
    snapshotReceiver?.flushAndRecycleAll();
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
    worker = null;
  }

  state.workerEpoch += 1;
  state.workerState = 'BOOTING';
  if (state.benchStatus === 'RUNNING') {
    state.benchStatus = 'IDLE';
  }
  state.activeRunId = null;
  elProgressStrip.hidden = true;
  updateHeaderAndControls();

  const epoch = state.workerEpoch;
  const instance = new Worker(
    new URL('../../web-worker/src/p0.worker.ts', import.meta.url),
    { type: 'module', name: 'forge-arena-p0' },
  );
  worker = instance;

  snapshotReceiver = new MainSnapshotReceiver(epoch, (recycleMsg, transfer) => {
    instance.postMessage(recycleMsg, transfer);
  });

  instance.onmessage = (ev: MessageEvent<WorkerToMainMessage>) => {
    handleWorkerMessage(ev.data);
  };

  instance.onerror = (ev: ErrorEvent) => {
    if (epoch !== state.workerEpoch) return;
    state.workerState = 'ERROR';
    if (state.benchStatus === 'RUNNING') state.benchStatus = 'HOST_ABORT';
    jsonViewer.textContent = JSON.stringify(
      { error: 'WORKER_RUNTIME_ERROR', message: ev.message || 'Unhandled worker error' },
      null,
      2,
    );
    updateHeaderAndControls();
    announce('Worker encountered an unhandled error.');
  };

  postToWorker({
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch: epoch,
    runId: null,
    requestId: `init-e${epoch}`,
    type: 'init',
  });
}

function startBench(): void {
  if (state.workerState !== 'READY' || !worker) return;
  runCounter += 1;
  const runId = `p0-e${state.workerEpoch}-r${runCounter}-${Date.now()}`;
  state.activeRunId = runId;
  state.benchStatus = 'RUNNING';
  snapshotReceiver?.setRun(state.workerEpoch, runId);

  elProgressStrip.hidden = false;
  elProgressLabel.textContent = 'Starting P0 suite…';
  elProgressCount.textContent = '0 / 11';
  elProgressFill.style.width = '0%';
  updateHeaderAndControls();
  announce('P0 physics bench started.');

  postToWorker({
    protocolVersion: PROTOCOL_VERSION,
    workerEpoch: state.workerEpoch,
    runId,
    requestId: `bench-${runId}`,
    type: 'bench',
    suite: 'p0-all',
    repeatDeterminism: 10,
    clientEnv: {
      devicePixelRatio: typeof window.devicePixelRatio === 'number' ? window.devicePixelRatio : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      online: typeof navigator.onLine === 'boolean' ? navigator.onLine : null,
    },
  });
}

function exportJson(): void {
  if (!state.lastReport || !state.lastReportJson) return;
  const safeRunId = state.lastReport.runId.replace(/[^A-Za-z0-9_-]/g, '_');
  const filename = `forge-arena-p0-bench-${safeRunId}.json`;
  const blob = new Blob([state.lastReportJson], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function copyJson(): Promise<void> {
  if (!state.lastReportJson) return;
  try {
    await navigator.clipboard.writeText(state.lastReportJson);
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer);
    }
    btnCopyJson.textContent = 'Copied ✓';
    copyResetTimer = setTimeout(() => {
      btnCopyJson.textContent = 'Copy JSON';
      copyResetTimer = null;
    }, 1500);
  } catch {
    jsonViewer.focus();
  }
}

btnRunBench.addEventListener('click', () => startBench());
btnExportJson.addEventListener('click', () => exportJson());
btnCopyJson.addEventListener('click', () => {
  void copyJson();
});
btnRestartWorker.addEventListener('click', () => spawnWorker());

document.addEventListener('visibilitychange', () => {
  snapshotReceiver?.setViewState({ hidden: document.visibilityState === 'hidden' });
});

window.addEventListener('beforeunload', () => {
  snapshotReceiver?.flushAndRecycleAll();
  worker?.terminate();
});

spawnWorker();
