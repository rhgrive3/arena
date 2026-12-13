/**
 * FORGE ARENA — ANALYSIS Screen (Synchronized Telemetry Charts, Event Jump, Score Breakdown & JSONL Export)
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 8.3, 9.1, 10.1, 11.
 *
 * - Min/Max decimation for SVG chart rendering while keeping raw telemetry unaggregated for JSONL export.
 * - Zero `innerHTML` usage; SVG built safely via createElementNS.
 * - All interactive buttons >= 44x44 CSS px.
 */

import {
  computeSection83Score,
  type AppStore,
  type StoredRunRecord,
  type TelemetryEvent,
  type TelemetrySample,
} from '../state/app-store';

// ============================================================================
// Public Types & Pure Helpers (Min/Max Decimation + Unaggregated JSONL)
// ============================================================================

export interface DecimatedPoint {
  readonly tick: number;
  readonly timeS: number;
  readonly value: number;
}

export interface AnalysisViewContext {
  readonly store: AppStore;
  readonly onScrubTick?: (runId: string, tick: number) => void;
}

export interface AnalysisViewHandle {
  update(): void;
  dispose(): void;
  setCursorTick(tick: number): void;
}

/**
 * Min/Max decimation for chart display (Section 10.1).
 * Preserves sharp peaks and valleys within each time bucket without altering the underlying raw array.
 */
export function decimateMinMax<T extends { readonly tick: number; readonly timeS: number }>(
  samples: readonly T[],
  maxBuckets: number,
  selector: (sample: T) => number,
): DecimatedPoint[] {
  if (samples.length === 0) return [];
  const buckets = Math.max(2, Math.floor(maxBuckets));
  if (samples.length <= buckets * 2) {
    return samples.map((s) => ({
      tick: s.tick,
      timeS: s.timeS,
      value: selector(s),
    }));
  }

  const out: DecimatedPoint[] = [];
  const bucketSize = samples.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * bucketSize);
    const end = Math.min(samples.length, Math.floor((b + 1) * bucketSize));
    if (start >= end) continue;

    let minIdx = start;
    let maxIdx = start;
    let minVal = selector(samples[start]!);
    let maxVal = minVal;

    for (let i = start + 1; i < end; i++) {
      const v = selector(samples[i]!);
      if (v < minVal) {
        minVal = v;
        minIdx = i;
      }
      if (v > maxVal) {
        maxVal = v;
        maxIdx = i;
      }
    }

    if (minIdx === maxIdx) {
      const s = samples[minIdx]!;
      out.push({ tick: s.tick, timeS: s.timeS, value: minVal });
    } else if (minIdx < maxIdx) {
      const s1 = samples[minIdx]!;
      const s2 = samples[maxIdx]!;
      out.push({ tick: s1.tick, timeS: s1.timeS, value: minVal });
      out.push({ tick: s2.tick, timeS: s2.timeS, value: maxVal });
    } else {
      const s1 = samples[maxIdx]!;
      const s2 = samples[minIdx]!;
      out.push({ tick: s1.tick, timeS: s1.timeS, value: maxVal });
      out.push({ tick: s2.tick, timeS: s2.timeS, value: minVal });
    }
  }
  return out;
}

/**
 * Formats raw unaggregated telemetry samples as newline-delimited JSONL (Section 10.1 & 12).
 */
export function formatTelemetryJsonl(run: StoredRunRecord): string {
  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      type: 'header',
      resultVersion: run.resultVersion,
      runId: run.runId,
      courseId: run.courseId,
      physicsHash: run.physicsHash,
      rulesetHash: run.rulesetHash,
      dtNumerator: run.dtNumerator,
      dtDenominator: run.dtDenominator,
      sampleCount: run.telemetry.length,
    }),
  );
  for (const sample of run.telemetry) {
    lines.push(JSON.stringify({ type: 'sample', ...sample }));
  }
  for (const ev of run.events) {
    lines.push(JSON.stringify({ type: 'event', ...ev }));
  }
  return `${lines.join('\n')}\n`;
}

// ============================================================================
// DOM & SVG Helpers
// ============================================================================

const SVG_NS = 'http://www.w3.org/2000/svg';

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

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
  }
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

interface ChannelSeriesSpec {
  readonly label: string;
  readonly unit: string;
  readonly color: string;
  readonly dash?: string;
  readonly selector: (s: TelemetrySample) => number;
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 96) : 'run';
}

function renderSynchronizedSvgChart(params: {
  title: string;
  samples: readonly TelemetrySample[];
  series: readonly ChannelSeriesSpec[];
  maxTick: number;
  dtNumerator: number;
  dtDenominator: number;
  cursorTick: number;
  events: readonly TelemetryEvent[];
  onScrub: (tick: number) => void;
}): HTMLElement {
  const card = el('div', 'analysis-chart-card');
  card.style.padding = '10px 12px';
  card.style.background = 'var(--bg-surface-alt, #1b2028)';
  card.style.border = '1px solid var(--border-subtle, #28303b)';
  card.style.borderRadius = '6px';

  const header = el('div', 'analysis-chart-header');
  header.style.display = 'flex';
  header.style.flexWrap = 'wrap';
  header.style.justifyContent = 'space-between';
  header.style.gap = '8px';
  header.style.marginBottom = '6px';
  header.appendChild(el('strong', undefined, params.title));

  const legend = el('div', 'analysis-chart-legend');
  legend.style.display = 'flex';
  legend.style.gap = '10px';
  legend.style.fontSize = '12px';
  for (const s of params.series) {
    const item = el('span', undefined, `■ ${s.label} (${s.unit})`);
    item.style.color = s.color;
    legend.appendChild(item);
  }
  header.appendChild(legend);
  card.appendChild(header);

  const width = 640;
  const height = 136;
  const padL = 48;
  const padR = params.series.length > 1 ? 54 : 16;
  const padT = 12;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': params.title,
  });
  svg.style.width = '100%';
  svg.style.height = 'auto';
  svg.style.display = 'block';
  svg.style.cursor = 'crosshair';

  // Background grid
  svg.appendChild(
    svgEl('rect', {
      x: String(padL),
      y: String(padT),
      width: String(plotW),
      height: String(plotH),
      fill: '#0e1117',
      stroke: '#28303b',
      'stroke-width': '1',
    }),
  );

  const denomTick = Math.max(1, params.maxTick);
  const toX = (tick: number) => padL + (Math.max(0, Math.min(denomTick, tick)) / denomTick) * plotW;

  // Render each series with min/max decimation (max 160 display buckets)
  for (const s of params.series) {
    const decimated = decimateMinMax(params.samples, 160, s.selector);
    if (decimated.length === 0) continue;

    let minV = Number.POSITIVE_INFINITY;
    let maxV = Number.NEGATIVE_INFINITY;
    for (const p of decimated) {
      if (p.value < minV) minV = p.value;
      if (p.value > maxV) maxV = p.value;
    }
    if (!Number.isFinite(minV) || !Number.isFinite(maxV)) continue;
    if (Math.abs(maxV - minV) < 1e-6) {
      minV -= 1;
      maxV += 1;
    }

    const pts = decimated
      .map((p) => {
        const x = toX(p.tick);
        const norm = (p.value - minV) / (maxV - minV);
        const y = padT + (1 - norm) * plotH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    const polyAttrs: Record<string, string> = {
      fill: 'none',
      stroke: s.color,
      'stroke-width': '1.8',
      points: pts,
    };
    if (s.dash) {
      polyAttrs['stroke-dasharray'] = s.dash;
    }
    svg.appendChild(svgEl('polyline', polyAttrs));

    // Min/max axis labels: left Y-axis for series[0], right Y-axis for series[1]
    if (s === params.series[0]) {
      const lblTop = svgEl('text', {
        x: String(padL - 4),
        y: String(padT + 10),
        'text-anchor': 'end',
        fill: s.color,
        'font-size': '10',
      });
      lblTop.textContent = maxV.toFixed(1);
      svg.appendChild(lblTop);

      const lblBot = svgEl('text', {
        x: String(padL - 4),
        y: String(padT + plotH),
        'text-anchor': 'end',
        fill: s.color,
        'font-size': '10',
      });
      lblBot.textContent = minV.toFixed(1);
      svg.appendChild(lblBot);
    } else if (s === params.series[1]) {
      const lblRightTop = svgEl('text', {
        x: String(padL + plotW + 4),
        y: String(padT + 10),
        'text-anchor': 'start',
        fill: s.color,
        'font-size': '10',
      });
      lblRightTop.textContent = `${maxV.toFixed(1)}${s.unit}`;
      svg.appendChild(lblRightTop);

      const lblRightBot = svgEl('text', {
        x: String(padL + plotW + 4),
        y: String(padT + plotH),
        'text-anchor': 'start',
        fill: s.color,
        'font-size': '10',
      });
      lblRightBot.textContent = `${minV.toFixed(1)}${s.unit}`;
      svg.appendChild(lblRightBot);
    }
  }

  // Event markers
  for (const ev of params.events) {
    const ex = toX(ev.tick);
    svg.appendChild(
      svgEl('line', {
        x1: ex.toFixed(1),
        y1: String(padT),
        x2: ex.toFixed(1),
        y2: String(padT + plotH),
        stroke: '#58b4e6',
        'stroke-opacity': '0.35',
        'stroke-width': '1',
      }),
    );
  }

  // Active synchronized cursor line
  const cx = toX(params.cursorTick);
  svg.appendChild(
    svgEl('line', {
      x1: cx.toFixed(1),
      y1: String(padT),
      x2: cx.toFixed(1),
      y2: String(padT + plotH),
      stroke: '#f3cd7a',
      'stroke-width': '2',
    }),
  );

  // Time axis footer
  const tStart = svgEl('text', {
    x: String(padL),
    y: String(height - 5),
    fill: '#9aa6b8',
    'font-size': '10',
  });
  tStart.textContent = '0.0s';
  svg.appendChild(tStart);

  const tEnd = svgEl('text', {
    x: String(padL + plotW),
    y: String(height - 5),
    'text-anchor': 'end',
    fill: '#9aa6b8',
    'font-size': '10',
  });
  const dtFactor = params.dtDenominator > 0 ? params.dtNumerator / params.dtDenominator : 1 / 120;
  tEnd.textContent = `${(denomTick * dtFactor).toFixed(1)}s`;
  svg.appendChild(tEnd);

  svg.addEventListener('click', (ev: MouseEvent) => {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((ev.clientX - rect.left) / rect.width) * width;
    const norm = Math.max(0, Math.min(1, (svgX - padL) / plotW));
    params.onScrub(Math.round(norm * denomTick));
  });

  card.appendChild(svg);
  return card;
}

// ============================================================================
// ANALYSIS View Implementation
// ============================================================================

export function mountAnalysisView(
  container: HTMLElement,
  ctx: AnalysisViewContext,
): AnalysisViewHandle {
  container.textContent = '';

  let cursorTick = 0;

  const root = el('div', 'forge-view forge-analysis-view');
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '12px';

  // Header & Run selector + JSONL export
  const topCard = el('section', 'card analysis-header-card');
  topCard.appendChild(el('h2', 'section-title', 'ANALYSIS テレメトリ分析・イベントジャンプ'));

  const toolbar = el('div', 'controls-row');
  toolbar.style.display = 'flex';
  toolbar.style.flexWrap = 'wrap';
  toolbar.style.gap = '10px';
  toolbar.style.alignItems = 'center';

  const runSelect = el('select', 'field-select');
  runSelect.style.minHeight = '44px';
  runSelect.setAttribute('aria-label', '分析対象の走行記録');
  runSelect.addEventListener('change', () => {
    ctx.store.selectRun(runSelect.value || null);
    cursorTick = 0;
    renderAll();
  });

  const btnExportJsonl = makeButton('生テレメトリ JSONL 出力 (非集約)', 'btn btn-primary', () => {
    const run = getActiveRun();
    if (!run) return;
    const jsonl = formatTelemetryJsonl(run);
    const blob = new Blob([jsonl], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `forge-telemetry-${sanitizeFilenameSegment(run.runId)}.jsonl`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  toolbar.append(runSelect, btnExportJsonl);
  topCard.appendChild(toolbar);

  const cursorSummaryEl = el('p', 'text-secondary');
  cursorSummaryEl.style.fontFamily = 'var(--font-mono, monospace)';
  topCard.appendChild(cursorSummaryEl);
  root.appendChild(topCard);

  // Charts Container
  const chartsGrid = el('div', 'analysis-charts-grid');
  chartsGrid.style.display = 'grid';
  chartsGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))';
  chartsGrid.style.gap = '12px';
  root.appendChild(chartsGrid);

  // Events Jump List Card
  const eventsCard = el('section', 'card analysis-events-card');
  eventsCard.appendChild(el('h3', 'section-title', 'イベントジャンプ一覧 (失速 / 転倒 / 接触 / 滞空・着地 / ゲート)'));
  const eventsListEl = el('div', 'analysis-events-list');
  eventsListEl.style.display = 'flex';
  eventsListEl.style.flexWrap = 'wrap';
  eventsListEl.style.gap = '8px';
  eventsCard.appendChild(eventsListEl);
  root.appendChild(eventsCard);

  // Score Breakdown Table Card (Section 8.3)
  const scoreCard = el('section', 'card analysis-score-card');
  scoreCard.appendChild(el('h3', 'section-title', 'スコア内訳 (Section 8.3 厳密計算式)'));
  const scoreTableWrap = el('div', 'table-wrap');
  scoreCard.appendChild(scoreTableWrap);
  root.appendChild(scoreCard);

  container.appendChild(root);

  function getActiveRun(): StoredRunRecord | null {
    const st = ctx.store.getState();
    if (st.selectedRunId) {
      const found = st.runs.find((r) => r.runId === st.selectedRunId);
      if (found) return found;
    }
    return st.runs[0] ?? null;
  }

  function scrubTo(tick: number): void {
    const run = getActiveRun();
    if (!run) return;
    cursorTick = Math.max(0, Math.min(run.ticks, tick));
    ctx.onScrubTick?.(run.runId, cursorTick);
    renderChartsAndCursor(run);
  }

  function renderRunSelector(): void {
    const st = ctx.store.getState();
    const active = getActiveRun();
    runSelect.textContent = '';
    if (st.runs.length === 0) {
      const opt = el('option', undefined, '走行記録なし (ARENAで実行してください)');
      opt.value = '';
      runSelect.appendChild(opt);
      btnExportJsonl.disabled = true;
      return;
    }
    btnExportJsonl.disabled = false;
    for (const r of st.runs) {
      const opt = el(
        'option',
        undefined,
        `${r.machineName} — ${r.courseId} (${r.reason}, score=${r.score !== null ? r.score.toFixed(2) : 'null'})`,
      );
      opt.value = r.runId;
      if (active?.runId === r.runId) opt.selected = true;
      runSelect.appendChild(opt);
    }
  }

  function renderChartsAndCursor(run: StoredRunRecord): void {
    chartsGrid.textContent = '';
    const sample =
      run.telemetry.reduce<TelemetrySample | null>(
        (best, s) => (s.tick <= cursorTick ? s : best),
        run.telemetry[0] ?? null,
      ) ?? null;

    if (sample) {
      cursorSummaryEl.textContent =
        `Cursor tick=${cursorTick} (${(run.dtDenominator > 0 ? (cursorTick * run.dtNumerator) / run.dtDenominator : 0).toFixed(2)}s) | ` +
        `speed=${sample.speedMs.toFixed(2)} m/s | SOC=${sample.batterySocPct.toFixed(1)}% | ` +
        `P=${sample.batteryPowerW.toFixed(1)}W | I=${sample.motorCurrentA.toFixed(2)}A | ` +
        `bodyUpDot=${sample.bodyUpDot.toFixed(3)} | rawSamples=${run.telemetry.length}`;
    } else {
      cursorSummaryEl.textContent = `テレメトリ標本なし (runId=${run.runId})`;
    }

    const chartSpecs: readonly { title: string; series: readonly ChannelSeriesSpec[] }[] = [
      {
        title: '1. 速度 (Speed m/s)',
        series: [{ label: 'Speed', unit: 'm/s', color: '#d9a036', selector: (s) => s.speedMs }],
      },
      {
        title: '2. 電池残量 SOC (%) & 消費電力 (W)',
        series: [
          { label: 'SOC', unit: '%', color: '#7ce2b0', selector: (s) => s.batterySocPct },
          { label: 'Power', unit: 'W', color: '#ff99a4', dash: '5 3', selector: (s) => s.batteryPowerW },
        ],
      },
      {
        title: '3. モーター電流 (A) & トルク (N·m)',
        series: [
          { label: 'Current', unit: 'A', color: '#58b4e6', selector: (s) => s.motorCurrentA },
          { label: 'Torque', unit: 'N·m', color: '#e8b3ff', dash: '4 3', selector: (s) => s.motorTorqueNm },
        ],
      },
      {
        title: '4. 姿勢 bodyUpDot & Pitch (rad)',
        series: [
          { label: 'bodyUpDot', unit: 'dot', color: '#7ce2b0', selector: (s) => s.bodyUpDot },
          { label: 'Pitch', unit: 'rad', color: '#f3cd7a', dash: '4 2', selector: (s) => s.pitchRad },
        ],
      },
    ];

    for (const cs of chartSpecs) {
      chartsGrid.appendChild(
        renderSynchronizedSvgChart({
          title: cs.title,
          samples: run.telemetry,
          series: cs.series,
          maxTick: Math.max(1, run.ticks),
          dtNumerator: run.dtNumerator,
          dtDenominator: run.dtDenominator,
          cursorTick,
          events: run.events,
          onScrub: scrubTo,
        }),
      );
    }
  }

  function renderEventsAndScore(run: StoredRunRecord): void {
    eventsListEl.textContent = '';
    if (run.events.length === 0) {
      eventsListEl.appendChild(el('p', 'text-muted', '記録された診断イベントはありません。'));
    } else {
      for (const ev of run.events) {
        const btn = makeButton(
          `[${ev.timeS.toFixed(2)}s / t=${ev.tick}] ${ev.label}`,
          'btn btn-secondary',
          () => scrubTo(ev.tick),
        );
        btn.title = ev.detail;
        eventsListEl.appendChild(btn);
      }
    }

    scoreTableWrap.textContent = '';
    const timeS = run.dtDenominator > 0 ? (run.ticks * run.dtNumerator) / run.dtDenominator : 0;
    const bd =
      run.scoreBreakdown ??
      computeSection83Score({
        progress: run.progress,
        finished: run.reason === 'FINISHED',
        timeS,
        energyJ: run.energyJ,
        costCr: run.costCr,
      });

    const table = el('table', 'data-table');
    table.style.width = '100%';
    table.style.borderCollapse = 'collapse';
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['項目', 'Section 8.3 計算式', '入力値', '獲得点']) {
      const th = el('th', undefined, h);
      th.style.textAlign = 'left';
      th.style.padding = '6px 8px';
      th.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = el('tbody');
    const rows: readonly [string, string, string, string][] = [
      ['Progress (進捗)', '40 * P', `P = ${bd.progress.toFixed(6)}`, bd.progressPoints.toFixed(4)],
      [
        'Speed (速度)',
        `F * 30 * ${bd.calibration.tRefS} / (${bd.calibration.tRefS} + T)`,
        `F=${bd.finished ? 1 : 0}, T=${bd.timeS.toFixed(3)} s`,
        bd.speedPoints.toFixed(4),
      ],
      [
        'Energy (電力)',
        `F * 20 * ${bd.calibration.eRefJ} / (${bd.calibration.eRefJ} + E)`,
        `F=${bd.finished ? 1 : 0}, E=${bd.energyJ.toFixed(1)} J`,
        bd.energyPoints.toFixed(4),
      ],
      [
        'Cost (価格)',
        `F * 10 * (1 - C / ${bd.calibration.cMaxCr})`,
        `F=${bd.finished ? 1 : 0}, C=${bd.costCr.toFixed(1)} cr`,
        bd.costPoints.toFixed(4),
      ],
      [
        'Total Score',
        'clamp(Progress + Speed + Energy + Cost, 0, 100)',
        `reason=${run.reason}`,
        run.isLab || run.isManualPractice ? 'null (LAB/手動練習)' : bd.totalScore.toFixed(6),
      ],
    ];
    for (const r of rows) {
      const tr = el('tr');
      for (const cell of r) {
        const td = el('td', undefined, cell);
        td.style.padding = '6px 8px';
        td.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
        td.style.fontFamily = 'var(--font-mono, monospace)';
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scoreTableWrap.appendChild(table);
  }

  function renderAll(): void {
    renderRunSelector();
    const run = getActiveRun();
    if (!run) {
      chartsGrid.textContent = '';
      chartsGrid.appendChild(el('p', 'text-muted', 'ARENAで走行を実行すると同軸グラフが表示されます。'));
      eventsListEl.textContent = '';
      scoreTableWrap.textContent = '';
      cursorSummaryEl.textContent = '';
      return;
    }
    if (cursorTick > run.ticks) cursorTick = run.ticks;
    renderChartsAndCursor(run);
    renderEventsAndScore(run);
  }

  const unsubscribe = ctx.store.subscribe(() => renderAll());
  renderAll();

  return {
    update(): void {
      renderAll();
    },
    dispose(): void {
      unsubscribe();
      container.textContent = '';
    },
    setCursorTick(tick: number): void {
      scrubTo(tick);
    },
  };
}
