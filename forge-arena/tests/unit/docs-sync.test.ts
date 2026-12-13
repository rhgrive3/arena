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

function containsNumber(text: string, value: number, decimals: number): boolean {
  const plain = value.toFixed(decimals);
  const comma = formatWithCommas(value, decimals);
  const trimmed = Number(plain).toString();
  return text.includes(plain) || text.includes(comma) || text.includes(trimmed);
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
    snapshotRestore: {
      snapshotBytes: number;
      takeSnapshotStats: { p95Ms: number };
      restoreSnapshotStats: { p95Ms: number };
    };
  };
  maxScalePH14: {
    snapshotRestore: {
      snapshotBytes: number;
      takeSnapshotStats: { p95Ms: number };
      restoreSnapshotStats: { p95Ms: number };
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

describe('Docs-to-JSON Synchronization Checks (Req #7)', () => {
  const browserReport = readJson<BrowserP0Report>('docs/p0/browser-p0-report.json');
  const perfBaseline = readJson<PerfBaseline>('docs/p0/perf-baseline.json');
  const pythonRef = readJson<PythonRefValues>('docs/p0/python-reference-values.json');

  const adrDoc = readText('docs/adr/0001-physics-engine-p0.md');
  const handoffDoc = readText('docs/p0/p1-p2-handoff.md');
  const scopeDoc = readText('docs/p0/p0-scope-matrix.md');
  const ledgerDoc = readText('docs/p0/review-ledger.md');
  const historyDoc = readText('docs/p0/review-history.md');

  const expectedTotalDurMs = browserReport.summary.totalDurationMs; // e.g. 1321.4
  const expectedWasmInitMs = browserReport.environment.wasmInitMs; // e.g. 59.4
  const expectedRepTickP95 = perfBaseline.budgetsSection10_3.representativeTickP95Ms; // ~0.665
  const expectedMaxTickP95 = perfBaseline.budgetsSection10_3.maxScaleTickP95Ms; // ~1.236
  const expectedRepRestoreP95 = perfBaseline.representativeRover.snapshotRestore.restoreSnapshotStats.p95Ms; // ~0.450
  const expectedMaxRestoreP95 = perfBaseline.maxScalePH14.snapshotRestore.restoreSnapshotStats.p95Ms; // ~0.640

  it('docs/adr/0001-physics-engine-p0.md matches browser-p0-report.json and perf-baseline.json', () => {
    expect(containsNumber(adrDoc, expectedWasmInitMs, 1)).toBe(true);
    expect(containsNumber(adrDoc, browserReport.performance.smallFixtureStepMs.p95Ms, 1)).toBe(true);
    expect(containsNumber(adrDoc, browserReport.performance.restoreSmallMs.p95Ms, 1)).toBe(true);
    expect(containsNumber(adrDoc, expectedRepTickP95, 3)).toBe(true);
    expect(containsNumber(adrDoc, expectedMaxTickP95, 3)).toBe(true);
    expect(containsNumber(adrDoc, expectedRepRestoreP95, 3)).toBe(true);
    expect(containsNumber(adrDoc, expectedMaxRestoreP95, 3)).toBe(true);

    // Must not cite known stale browser numbers (1371.2 / 58.6)
    expect(adrDoc).not.toMatch(/1,?371\.2/);
    expect(adrDoc).not.toMatch(/\b58\.6\s*ms\b/);
  });

  it('docs/p0/p1-p2-handoff.md matches perf-baseline.json and browser-p0-report.json restore p95', () => {
    expect(containsNumber(handoffDoc, expectedRepRestoreP95, 3)).toBe(true);
    expect(containsNumber(handoffDoc, expectedMaxRestoreP95, 3)).toBe(true);
    expect(containsNumber(handoffDoc, browserReport.performance.restoreSmallMs.p95Ms, 1)).toBe(true);
    expect(containsNumber(handoffDoc, browserReport.performance.restoreMaxMs.p95Ms, 1)).toBe(true);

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

  it('docs/p0/review-ledger.md FIXED_VERIFIED entries match current browser-p0-report.json and perf-baseline.json (catches stale 1371.2 / 58.6)', () => {
    // Check that FIXED_VERIFIED resolution/evidence claims do not assert stale 1,371.2 ms / 58.6 ms as current
    // (ignoring historical issue-description rows that explicitly say "cited stale ... instead of ...")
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

    // Ensure current perf-baseline p95 numbers are present in ledger
    expect(containsNumber(ledgerDoc, expectedRepTickP95, 3)).toBe(true);
    expect(containsNumber(ledgerDoc, expectedMaxTickP95, 3)).toBe(true);
    expect(containsNumber(ledgerDoc, expectedRepRestoreP95, 3)).toBe(true);
    expect(containsNumber(ledgerDoc, expectedMaxRestoreP95, 3)).toBe(true);
  });

  it('docs/p0/p0-scope-matrix.md PH01 labels and python-reference-values.json 120Hz/240Hz ordering are consistent', () => {
    const lag120 = pythonRef.PH01.semi_implicit_euler['120Hz'].pos_err_vs_continuous_cm;
    const lag240 = pythonRef.PH01.semi_implicit_euler['240Hz'].pos_err_vs_continuous_cm;
    // Fundamental 1st-order convergence check: 120Hz lag must be ~2x 240Hz lag (never swapped)
    expect(lag120 / lag240).toBeGreaterThan(1.99);
    expect(lag120 / lag240).toBeLessThan(2.01);

    // Scope matrix PH01 row must explicitly reference 60/120/240Hz and 240Hz K=1 / K=8 g=9.5 negative control
    expect(scopeDoc).toContain('60/120/240Hz');
    expect(scopeDoc).toMatch(/240Hz\s*`?K=1`?/);
    expect(scopeDoc).toMatch(/240Hz\s*`?K=8`?/);
    // Catch inverted/swapped 120Hz vs 240Hz error claims (e.g. claiming 240Hz error is 1.226 cm or 120Hz error is 0.613 cm)
    expect(scopeDoc).not.toMatch(/240Hz[^.\n]*1\.22[56]\s*cm/i);
    expect(scopeDoc).not.toMatch(/120Hz[^.\n]*0\.61[23]\s*cm/i);
  });
});
