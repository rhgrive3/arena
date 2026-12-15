import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();

function readJson<T = Record<string, unknown>>(relPath: string): T {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')) as T;
}

function readText(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function formatWithCommas(n: number, decimals: number): string {
  const fixed = n.toFixed(decimals);
  const [intPart, decPart] = fixed.split('.');
  const withCommas = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return decPart !== undefined ? `${withCommas}.${decPart}` : withCommas;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strict numeric token-boundary matcher (Kilo U14):
 * Uses `(?<![\d.])` and `(?![\d.])` so `0.4` NEVER matches `10.45` or `0.431`.
 */
function containsNumber(text: string, value: number, decimals: number): boolean {
  const candidates = Array.from(
    new Set([
      value.toFixed(decimals),
      formatWithCommas(value, decimals),
      Number(value.toFixed(decimals)).toString(),
    ]),
  );
  return candidates.some((tok) => {
    const re = new RegExp(`(?<![\\d.])${escapeRegex(tok)}(?![\\d.])`);
    return re.test(text);
  });
}

interface BrowserP0Report {
  environment: { wasmInitMs: number };
  summary: {
    requiredPassed: number;
    requiredGates: number;
    allRequiredPassed: boolean;
    totalDurationMs: number;
  };
  performance: {
    smallFixtureStepMs: { p95Ms: number };
    maxFixtureStepMs: { p95Ms: number };
    snapshotSmallMs: { p95Ms: number };
    snapshotMaxMs: { p95Ms: number };
    restoreSmallMs: { p95Ms: number };
    restoreMaxMs: { p95Ms: number };
    wasmMemoryBytes: number;
  };
}

interface PerfBaseline {
  budgetsSection10_3: {
    representativeTickP95Ms: number;
    maxScaleTickP95Ms: number;
  };
  representativeRover: {
    tickBenchmark: {
      tickStats: { meanMs: number; p50Ms: number; p95Ms: number; p99Ms: number };
    };
    snapshotRestore: {
      snapshotBytes: number;
      takeSnapshotStats: { p95Ms: number };
      restoreSnapshotStats: { p50Ms: number; p95Ms: number; p99Ms: number };
      legacyRestoreSnapshotStats: { p95Ms: number };
      restoreComparison: { p95ImprovementPct: number };
    };
  };
  maxScalePH14: {
    longRun14400Ticks: {
      tickStats: { meanMs: number; p50Ms: number; p95Ms: number; p99Ms: number };
      stability: { stepTimeRatioLateOverEarly: number };
    };
    snapshotRestore: {
      snapshotBytes: number;
      takeSnapshotStats: { p95Ms: number };
      restoreSnapshotStats: { p50Ms: number; p95Ms: number; p99Ms: number };
    };
    abComparison: {
      baselineMedianP95Ms: number;
      optimizedMedianP95Ms: number;
      p95ImprovementPct: number;
    };
  };
}

interface PythonRefValues {
  PH01: {
    semi_implicit_euler: {
      '60Hz': { pos_err_vs_continuous_cm: number };
      '120Hz': { pos_err_vs_continuous_cm: number };
      '240Hz': { pos_err_vs_continuous_cm: number };
    };
  };
}

describe('Docs-to-JSON Synchronization Checks (Req #7, Kilo U14 & U15)', () => {
  const browserReport = readJson<BrowserP0Report>('docs/p0/browser-p0-report.json');
  const perfBaseline = readJson<PerfBaseline>('docs/p0/perf-baseline.json');
  const pythonRef = readJson<PythonRefValues>('docs/p0/python-reference-values.json');

  const adrDoc = readText('docs/adr/0001-physics-engine-p0.md');
  const handoffDoc = readText('docs/p0/p1-p2-handoff.md');
  const scopeDoc = readText('docs/p0/p0-scope-matrix.md');
  const ledgerDoc = readText('docs/p0/review-ledger.md');
  const historyDoc = readText('docs/p0/review-history.md');
  const featureMatrixDoc = readText('docs/p0/pr6-pr7-feature-matrix.md');

  const expectedTotalDurMs = browserReport.summary.totalDurationMs;
  const expectedWasmInitMs = browserReport.environment.wasmInitMs;
  const expectedRepTickP95 = perfBaseline.budgetsSection10_3.representativeTickP95Ms;
  const expectedMaxTickP95 = perfBaseline.budgetsSection10_3.maxScaleTickP95Ms;
  const expectedRepRestoreP95 = perfBaseline.representativeRover.snapshotRestore.restoreSnapshotStats.p95Ms;
  const expectedMaxRestoreP95 = perfBaseline.maxScalePH14.snapshotRestore.restoreSnapshotStats.p95Ms;

  it('Kilo U14: containsNumber enforces strict numeric token boundaries (0.4 never matches 10.45 or 0.431)', () => {
    expect(containsNumber('value is 10.45 ms and 0.431 ms', 0.4, 1)).toBe(false);
    expect(containsNumber('value is 0.4 ms', 0.4, 1)).toBe(true);
    expect(containsNumber('duration 1,321.4 ms', 1321.4, 1)).toBe(true);
    expect(containsNumber('duration 11,321.45 ms', 1321.4, 1)).toBe(false);
  });

  it('docs/adr/0001-physics-engine-p0.md matches browser-p0-report.json and full perf-baseline.json stats', () => {
    expect(containsNumber(adrDoc, expectedWasmInitMs, 1)).toBe(true);
    expect(containsNumber(adrDoc, browserReport.performance.smallFixtureStepMs.p95Ms, 1)).toBe(true);
    expect(containsNumber(adrDoc, browserReport.performance.restoreSmallMs.p95Ms, 1)).toBe(true);
    expect(containsNumber(adrDoc, expectedRepTickP95, 3)).toBe(true);
    expect(containsNumber(adrDoc, expectedMaxTickP95, 3)).toBe(true);
    expect(containsNumber(adrDoc, expectedRepRestoreP95, 3)).toBe(true);
    expect(containsNumber(adrDoc, expectedMaxRestoreP95, 3)).toBe(true);

    // Kilo U15: meanMs, late/early ratio, restore p50/p99, legacy p95, and improvement %
    expect(containsNumber(adrDoc, perfBaseline.representativeRover.tickBenchmark.tickStats.meanMs, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.maxScalePH14.longRun14400Ticks.tickStats.meanMs, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.maxScalePH14.longRun14400Ticks.stability.stepTimeRatioLateOverEarly, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.representativeRover.snapshotRestore.restoreSnapshotStats.p50Ms, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.representativeRover.snapshotRestore.restoreSnapshotStats.p99Ms, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.representativeRover.snapshotRestore.legacyRestoreSnapshotStats.p95Ms, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.representativeRover.snapshotRestore.restoreComparison.p95ImprovementPct, 1)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.maxScalePH14.snapshotRestore.restoreSnapshotStats.p50Ms, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.maxScalePH14.snapshotRestore.restoreSnapshotStats.p99Ms, 3)).toBe(true);
    // P2-02: A/B comparison p95 figures in ADR 0001
    expect(containsNumber(adrDoc, perfBaseline.maxScalePH14.abComparison.baselineMedianP95Ms, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.maxScalePH14.abComparison.optimizedMedianP95Ms, 3)).toBe(true);
    expect(containsNumber(adrDoc, perfBaseline.maxScalePH14.abComparison.p95ImprovementPct, 2)).toBe(true);

    // Must not cite known stale browser numbers (1371.2 / 58.6)
    expect(adrDoc).not.toMatch(/1,?371\.2/);
    expect(adrDoc).not.toMatch(/\b58\.6\s*ms\b/);
  });

  it('docs/p0/p1-p2-handoff.md matches perf-baseline.json and browser-p0-report.json restore p95', () => {
    expect(containsNumber(handoffDoc, expectedRepRestoreP95, 3)).toBe(true);
    expect(containsNumber(handoffDoc, expectedMaxRestoreP95, 3)).toBe(true);
    // P2-01: Verify EVERY line in p1-p2-handoff.md citing browser snapshot/restore p95 matches browser-p0-report.json
    const browserRestoreLines = handoffDoc
      .split('\n')
      .filter((line) => /Chromium Web Worker.*take\/restore p95|Browser restore p95/.test(line));
    expect(browserRestoreLines.length).toBeGreaterThanOrEqual(2);
    for (const line of browserRestoreLines) {
      expect(containsNumber(line, browserReport.performance.restoreSmallMs.p95Ms, 1)).toBe(true);
      expect(containsNumber(line, browserReport.performance.restoreMaxMs.p95Ms, 1)).toBe(true);
      if (line.includes('take/restore p95')) {
        expect(containsNumber(line, browserReport.performance.snapshotSmallMs.p95Ms, 1)).toBe(true);
        expect(containsNumber(line, browserReport.performance.snapshotMaxMs.p95Ms, 1)).toBe(true);
      }
    }

    // Must not contain stale restore p95 values from earlier runs
    expect(handoffDoc).not.toMatch(/0\.444\s*ms|0\.643\s*ms|0\.5284\s*ms|0\.6460\s*ms/);
  });

  it('docs/p0/review-history.md matches browser-p0-report.json and perf-baseline.json', () => {
    expect(containsNumber(historyDoc, expectedTotalDurMs, 1)).toBe(true);
    expect(containsNumber(historyDoc, expectedWasmInitMs, 1)).toBe(true);
    expect(containsNumber(historyDoc, expectedRepTickP95, 3)).toBe(true);
    expect(containsNumber(historyDoc, expectedMaxTickP95, 3)).toBe(true);
    expect(containsNumber(historyDoc, expectedRepRestoreP95, 3)).toBe(true);
    expect(containsNumber(historyDoc, expectedMaxRestoreP95, 3)).toBe(true);

    expect(historyDoc).not.toMatch(/1,?371\.2/);
    expect(historyDoc).not.toMatch(/\b58\.6\s*ms\b/);
  });

  it('docs/p0/review-ledger.md FIXED_VERIFIED entries match current browser-p0-report.json and perf-baseline.json', () => {
    const staleBrowserLines = ledgerDoc
      .split('\n')
      .filter(
        (line) =>
          line.includes('FIXED_VERIFIED') &&
          !line.includes('cited stale') &&
          (/1,?371\.2/.test(line) || /\b58\.6\s*ms\b/.test(line)),
      );
    expect(staleBrowserLines).toEqual([]);
    expect(containsNumber(ledgerDoc, expectedTotalDurMs, 1)).toBe(true);
    expect(containsNumber(ledgerDoc, expectedWasmInitMs, 1)).toBe(true);

    expect(containsNumber(ledgerDoc, expectedRepTickP95, 3)).toBe(true);
    expect(containsNumber(ledgerDoc, expectedMaxTickP95, 3)).toBe(true);
    expect(containsNumber(ledgerDoc, expectedRepRestoreP95, 3)).toBe(true);
    expect(containsNumber(ledgerDoc, expectedMaxRestoreP95, 3)).toBe(true);
  });

  it('docs/p0/p0-scope-matrix.md PH01 labels and python-reference-values.json 120Hz/240Hz & K=1/K=8 ordering are consistent', () => {
    const lag120 = pythonRef.PH01.semi_implicit_euler['120Hz'].pos_err_vs_continuous_cm;
    const lag240 = pythonRef.PH01.semi_implicit_euler['240Hz'].pos_err_vs_continuous_cm;
    expect(lag120 / lag240).toBeGreaterThan(1.99);
    expect(lag120 / lag240).toBeLessThan(2.01);

    expect(scopeDoc).toContain('60/120/240Hz');
    expect(scopeDoc).toMatch(/240Hz\s*`?K=1`?/);
    expect(scopeDoc).toMatch(/240Hz\s*`?K=8`?/);

    // Kilo U14: Catch swapped 120Hz/240Hz (cm) AND swapped 120Hz/240Hz K=1/K=8 g=9.5 negative-control values (14.183 mm vs 13.991 mm)
    expect(scopeDoc).not.toMatch(/240Hz[^.\n]*1\.22[56]\s*cm/i);
    expect(scopeDoc).not.toMatch(/120Hz[^.\n]*0\.61[23]\s*cm/i);
    expect(scopeDoc).not.toMatch(/240Hz\s*`?K=1`?[^,(\n]*14\.183\s*mm/i);
    expect(scopeDoc).not.toMatch(/120Hz\s*`?K=1`?[^,(\n]*13\.991?\s*mm/i);
    expect(scopeDoc).not.toMatch(/240Hz\s*`?K=8`?[^,(\n]*(?:14\.183|13\.991?)\s*mm/i);
  });

  it('Kilo U15: docs/p0/pr6-pr7-feature-matrix.md matches browser totalDurationMs, 20 Vitest suites, and ph06-joints-stability.ts ported status', () => {
    expect(containsNumber(featureMatrixDoc, expectedTotalDurMs, 1)).toBe(true);
    expect(featureMatrixDoc).toMatch(/\b20\s+Vitest\s+suites\b/i);
    expect(featureMatrixDoc).not.toMatch(/\b17\s+Vitest\s+suites\b/i);

    expect(featureMatrixDoc).toContain('ph06-joints-stability.ts');
    const ph06Lines = featureMatrixDoc
      .split('\n')
      .filter((line) => line.includes('ph06-joints-stability.ts'));
    expect(ph06Lines.length).toBeGreaterThan(0);
    for (const line of ph06Lines) {
      expect(line).not.toContain('Not-Ported');
    }
  });
});
