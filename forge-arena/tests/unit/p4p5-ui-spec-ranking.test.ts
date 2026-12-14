/**
 * FORGE ARENA v1.3 — P4/P5 Unit Tests:
 *   1. SPEC ZIP Builder & Section 12 AI Submission Kit (PK headers, CRC32, manifest SHA-256)
 *   2. Section 8.3 Scoring, Monotonicity, Lexicographic Ranking, CF09 Ruleset Isolation & CF14 Import Sanitization
 *   3. LAB Arbitrary-N Actuator Discovery & Drive/Brake Exclusivity
 *   4. ANALYSIS Min/Max Decimation & Unaggregated JSONL Export
 *   5. Section 11 AriaAnnouncer Critical Events & <= 1Hz Summary Throttling
 */

import { describe, expect, it } from 'vitest';

import { validateAndAssembleMachine } from '@forge-arena/assembly';
import { sha256Hex } from '@forge-arena/math';
import type { MachineJson } from '@forge-arena/protocol';

import {
  AriaAnnouncer,
  DEFAULT_SUMMARY_MIN_INTERVAL_MS,
} from '../../apps/web/src/a11y/announcer';
import { createTypedP2P3FixtureAdapter } from '../../apps/web/src/sim-bridge/p2p3-fixture-adapter';
import {
  BottomSheetController,
  type BottomSheetState,
} from '../../apps/web/src/ui/bottom-sheet';
import { resolveRunVerificationStatus } from '../../apps/web/src/views/arena-view';
import {
  compareRankingKeys,
  computeCompetitionRanking,
  computeSection83Score,
  createAppStore,
  sanitizeImportedRunRecord,
  type CompetitionDivision,
  type RunTerminationReason,
  type StoredRunRecord,
  type TelemetrySample,
} from '../../apps/web/src/state/app-store';
import {
  decimateMinMax,
  formatTelemetryJsonl,
} from '../../apps/web/src/views/analysis-view';
import {
  discoverMachineActuators,
  neutralizeAllActuators,
  setActuatorBrakeExclusive,
  setActuatorDriveExclusive,
} from '../../apps/web/src/views/lab-view';
import {
  SPEC_KIT_REQUIRED_FILES,
  buildAiSubmissionKitZip,
  buildStoreZip,
  crc32,
  type KitManifest,
} from '../../apps/web/src/views/spec-zip';

const UTF8_DEC = new TextDecoder();
const UTF8_ENC = new TextEncoder();

// ============================================================================
// Minimal Independent Store-ZIP Parser for Verification
// ============================================================================

interface ParsedZipEntry {
  readonly path: string;
  readonly method: number;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly data: Uint8Array;
}

function parseStoreZip(zip: Uint8Array): {
  entries: Map<string, ParsedZipEntry>;
  eocdEntries: number;
  centralDirOffset: number;
  centralDirSize: number;
} {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);

  // Locate EOCD at the end (no archive comment)
  const eocdOff = zip.byteLength - 22;
  expect(eocdOff).toBeGreaterThanOrEqual(0);
  // PK\x05\x06
  expect(view.getUint32(eocdOff, true)).toBe(0x06054b50);
  const diskEntries = view.getUint16(eocdOff + 8, true);
  const totalEntries = view.getUint16(eocdOff + 10, true);
  expect(diskEntries).toBe(totalEntries);
  const centralDirSize = view.getUint32(eocdOff + 12, true);
  const centralDirOffset = view.getUint32(eocdOff + 16, true);
  expect(centralDirOffset + centralDirSize).toBe(eocdOff);

  const entries = new Map<string, ParsedZipEntry>();
  let cdPos = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    // PK\x01\x02 Central Directory File Header
    expect(view.getUint32(cdPos, true)).toBe(0x02014b50);
    const cdFlags = view.getUint16(cdPos + 8, true);
    const cdMethod = view.getUint16(cdPos + 10, true);
    const cdCrc = view.getUint32(cdPos + 16, true);
    const cdCompSize = view.getUint32(cdPos + 20, true);
    const cdUncompSize = view.getUint32(cdPos + 24, true);
    const cdNameLen = view.getUint16(cdPos + 28, true);
    const cdExtraLen = view.getUint16(cdPos + 30, true);
    const cdCommentLen = view.getUint16(cdPos + 32, true);
    const localHeaderOff = view.getUint32(cdPos + 42, true);
    const cdName = UTF8_DEC.decode(zip.subarray(cdPos + 46, cdPos + 46 + cdNameLen));

    // PK\x03\x04 Local File Header
    expect(view.getUint32(localHeaderOff, true)).toBe(0x04034b50);
    const lhFlags = view.getUint16(localHeaderOff + 6, true);
    const lhMethod = view.getUint16(localHeaderOff + 8, true);
    const lhCrc = view.getUint32(localHeaderOff + 14, true);
    const lhCompSize = view.getUint32(localHeaderOff + 18, true);
    const lhUncompSize = view.getUint32(localHeaderOff + 22, true);
    const lhNameLen = view.getUint16(localHeaderOff + 26, true);
    const lhExtraLen = view.getUint16(localHeaderOff + 28, true);
    const lhName = UTF8_DEC.decode(
      zip.subarray(localHeaderOff + 30, localHeaderOff + 30 + lhNameLen),
    );

    expect(lhName).toBe(cdName);
    expect(lhFlags).toBe(cdFlags);
    expect(lhMethod).toBe(cdMethod);
    expect(lhCrc).toBe(cdCrc);
    expect(lhCompSize).toBe(cdCompSize);
    expect(lhUncompSize).toBe(cdUncompSize);

    const dataStart = localHeaderOff + 30 + lhNameLen + lhExtraLen;
    const data = zip.subarray(dataStart, dataStart + lhCompSize);
    expect(data.byteLength).toBe(lhUncompSize);
    expect(crc32(data)).toBe(lhCrc);

    entries.set(cdName, {
      path: cdName,
      method: lhMethod,
      flags: lhFlags,
      crc32: lhCrc,
      compressedSize: lhCompSize,
      uncompressedSize: lhUncompSize,
      data,
    });

    cdPos += 46 + cdNameLen + cdExtraLen + cdCommentLen;
  }

  expect(cdPos).toBe(eocdOff);
  return { entries, eocdEntries: totalEntries, centralDirOffset, centralDirSize };
}

function makeRunRecord(overrides: Partial<StoredRunRecord> = {}): StoredRunRecord {
  const progress = overrides.progress ?? 1;
  const reason: RunTerminationReason = overrides.reason ?? 'FINISHED';
  const ticks = overrides.ticks ?? 1200; // 10s @ 120Hz
  const energyJ = overrides.energyJ ?? 3500;
  const costCr = overrides.costCr ?? 400;
  const isLab = overrides.isLab ?? false;
  const isManualPractice = overrides.isManualPractice ?? false;
  const abnormal =
    reason === 'INVALID_DESIGN' ||
    reason === 'SIM_NUMERICAL_FAILURE' ||
    reason === 'VM_ERROR' ||
    reason === 'HOST_ABORT';

  const breakdown =
    !isLab && !isManualPractice && !abnormal
      ? computeSection83Score({
          progress,
          finished: reason === 'FINISHED',
          timeS: ticks / 120,
          energyJ,
          costCr,
        })
      : null;

  return {
    resultVersion: '1.2',
    runId: overrides.runId ?? `run-${Math.random().toString(36).slice(2, 8)}`,
    rawMachineHash: overrides.rawMachineHash ?? 'raw-hash-1',
    machineHash: overrides.machineHash ?? 'mach-hash-1',
    physicsHash: overrides.physicsHash ?? 'phys-hash-1',
    simCoreHash: overrides.simCoreHash ?? 'sim-core-hash',
    replayHash: overrides.replayHash ?? null,
    rulesetHash: overrides.rulesetHash ?? 'ruleset-hash-A',
    catalogHash: overrides.catalogHash ?? 'catalog-hash-1',
    engineHash: overrides.engineHash ?? 'engine-hash-1',
    courseHash: overrides.courseHash ?? 'course-hash-1',
    dtNumerator: 1,
    dtDenominator: 120,
    ticks,
    reason,
    progress,
    energyJ,
    massKg: overrides.massKg ?? 18,
    costCr,
    score: overrides.score !== undefined ? overrides.score : (breakdown?.totalScore ?? null),
    stateDigest: overrides.stateDigest ?? 'state-digest-1',
    verified: false,
    machineName: overrides.machineName ?? 'Test Rover',
    courseId: overrides.courseId ?? 'hill',
    competitionId: overrides.competitionId ?? 'cup-1',
    division: (overrides.division ?? 'OPEN') as CompetitionDivision,
    isLab,
    isManualPractice,
    fixtureMode: true,
    verificationStatus: overrides.verificationStatus ?? 'unrecalculated',
    recalculatedAtIso: overrides.recalculatedAtIso ?? null,
    createdAtIso: overrides.createdAtIso ?? '2026-12-13T00:00:00.000Z',
    trialBudget: overrides.trialBudget ?? {
      modelName: 'Model-A',
      trialId: 'trial-1',
      practiceRunsUsed: 3,
      maxPracticeRuns: 30,
      humanIntervention: false,
    },
    scoreBreakdown: breakdown,
    telemetry: overrides.telemetry ?? [],
    events: overrides.events ?? [],
  };
}

// ============================================================================
// 1. SPEC ZIP Builder & Section 12 AI Submission Kit Tests
// ============================================================================

describe('SPEC ZIP builder & Section 12 AI submission kit', () => {
  it('computes standard IEEE 802.3 CRC-32 check value for "123456789"', () => {
    expect(crc32(UTF8_ENC.encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
  });

  it('builds a valid Store ZIP with PK\\x03\\x04, PK\\x01\\x02, PK\\x05\\x06 and matching CRC32', () => {
    const zip = buildStoreZip([
      { path: 'hello.txt', data: UTF8_ENC.encode('Hello FORGE ARENA') },
      { path: 'nested/data.json', data: UTF8_ENC.encode('{"ok":true}') },
    ]);
    const parsed = parseStoreZip(zip);
    expect(parsed.eocdEntries).toBe(2);
    expect(parsed.entries.get('hello.txt')?.method).toBe(0);
    expect(parsed.entries.get('hello.txt')?.flags).toBe(0x0800);
    expect(UTF8_DEC.decode(parsed.entries.get('hello.txt')!.data)).toBe('Hello FORGE ARENA');
    expect(UTF8_DEC.decode(parsed.entries.get('nested/data.json')!.data)).toBe('{"ok":true}');
  });

  it('generates complete deterministic Section 12 AI kit ZIP with verified manifest SHA-256s', () => {
    const kit1 = buildAiSubmissionKitZip();
    const kit2 = buildAiSubmissionKitZip();

    // Deterministic binary output and overall ZIP SHA-256
    expect(kit1.zipSha256).toBe(sha256Hex(kit1.zipBytes));
    expect(kit1.zipSha256).toBe(kit2.zipSha256);
    expect(kit1.zipBytes).toEqual(kit2.zipBytes);

    const parsed = parseStoreZip(kit1.zipBytes);
    expect(parsed.eocdEntries).toBe(SPEC_KIT_REQUIRED_FILES.length);

    // All required Section 12 files must be present
    const requiredCore = [
      'machine.schema.json',
      'catalog.json',
      'ruleset.json',
      'controller-vm.md',
      'coordinate-system.md',
      'sample-machine.json',
      'invalid-cases.json',
      'practice-01.json',
      'design-controller.json',
      'control-machine.json',
      'state-layout.json',
      'README-submission.md',
      'LICENSE-NOTICES.md',
      'manifest.json',
    ] as const;
    for (const file of requiredCore) {
      expect(parsed.entries.has(file)).toBe(true);
    }

    expect(sha256Hex(parsed.entries.get('practice-01.json')!.data)).toBe('08a1019eab5b37773e9f0f4f99a69954a2219ea05900152b01b882137e12bb38');

    // Parse manifest.json from actual ZIP bytes
    const manifestBytes = parsed.entries.get('manifest.json')!.data;
    const parsedManifest = JSON.parse(UTF8_DEC.decode(manifestBytes)) as KitManifest;

    // manifest.json MUST exclude itself
    expect(parsedManifest.files.some((f) => f.path === 'manifest.json')).toBe(false);
    expect(parsedManifest.files.length).toBe(parsed.eocdEntries - 1);

    // Every manifest entry's byteLength and sha256 must match actual bytes inside ZIP
    for (const entry of parsedManifest.files) {
      const zipEntry = parsed.entries.get(entry.path);
      expect(zipEntry).toBeDefined();
      expect(entry.byteLength).toBe(zipEntry!.data.byteLength);
      expect(entry.sha256).toBe(sha256Hex(zipEntry!.data));
    }
  });

  it('A-H01: authentic ZIP sample-machine.json & control-machine.json pass P1 validate+assemble with 0 errors, schema has $defs, state-layout has header & encodingRules', () => {
    const kit = buildAiSubmissionKitZip();
    const parsed = parseStoreZip(kit.zipBytes);

    const sampleJson = UTF8_DEC.decode(parsed.entries.get('sample-machine.json')!.data);
    const sampleRes = validateAndAssembleMachine(sampleJson);
    expect(sampleRes.ok).toBe(true);
    expect(sampleRes.errors).toEqual([]);

    const controlJson = UTF8_DEC.decode(parsed.entries.get('control-machine.json')!.data);
    const controlRes = validateAndAssembleMachine(controlJson);
    expect(controlRes.ok).toBe(true);
    expect(controlRes.errors).toEqual([]);

    const schemaObj = JSON.parse(
      UTF8_DEC.decode(parsed.entries.get('machine.schema.json')!.data),
    ) as Record<string, unknown>;
    expect(schemaObj.$defs).toBeDefined();
    expect(typeof schemaObj.$defs).toBe('object');

    const layoutObj = JSON.parse(
      UTF8_DEC.decode(parsed.entries.get('state-layout.json')!.data),
    ) as Record<string, unknown>;
    expect(Array.isArray(layoutObj.header)).toBe(true);
    expect(layoutObj.encodingRules).toBeDefined();
  });
});

// ============================================================================
// 2. Section 8.3 Scoring, Ranking, CF04, CF09 & CF14 Tests
// ============================================================================

describe('Section 8.3 scoring, lexicographic ranking, CF09 & CF14', () => {
  it('matches the exact Section 9.1 / 8.3 worked example (P=1, F=1, T=60, E=12000, C=430)', () => {
    const bd = computeSection83Score({
      progress: 1,
      finished: true,
      timeS: 60,
      energyJ: 12000,
      costCr: 430,
    });
    // 40 + 30*6/(6+60) + 20*3500/(3500+12000) + 10*(1 - 430/1000) = 52.94340175953079
    expect(bd.progressPoints).toBeCloseTo(40, 12);
    expect(bd.speedPoints).toBeCloseTo(30 * (6 / 66), 12);
    expect(bd.energyPoints).toBeCloseTo(20 * (3500 / 15500), 12);
    expect(bd.costPoints).toBeCloseTo(5.7, 12);
    expect(bd.totalScore).toBeCloseTo(52.943401759531, 9);
  });

  it('enforces monotonicity and zero bonus on unfinished (DNF) runs (CF04)', () => {
    const base = computeSection83Score({
      progress: 1,
      finished: true,
      timeS: 20,
      energyJ: 4000,
      costCr: 500,
    });
    const faster = computeSection83Score({
      progress: 1,
      finished: true,
      timeS: 16,
      energyJ: 4000,
      costCr: 500,
    });
    const lowerEnergy = computeSection83Score({
      progress: 1,
      finished: true,
      timeS: 20,
      energyJ: 3200,
      costCr: 500,
    });
    const lowerCost = computeSection83Score({
      progress: 1,
      finished: true,
      timeS: 20,
      energyJ: 4000,
      costCr: 350,
    });

    expect(faster.totalScore).toBeGreaterThan(base.totalScore);
    expect(lowerEnergy.totalScore).toBeGreaterThan(base.totalScore);
    expect(lowerCost.totalScore).toBeGreaterThan(base.totalScore);

    // Unfinished run (even with 0 energy & 0 cost) must score < 40 and get zero bonus points
    const dnf = computeSection83Score({
      progress: 1 - 1e-9,
      finished: false,
      timeS: 1,
      energyJ: 0,
      costCr: 0,
    });
    expect(dnf.speedPoints).toBe(0);
    expect(dnf.energyPoints).toBe(0);
    expect(dnf.costPoints).toBe(0);
    expect(dnf.totalScore).toBeLessThan(40);
  });

  it('applies exact Section 8.3 lexicographic tie-breaking (finishCount -> meanScore -> meanProgress -> totalTime -> totalEnergy)', () => {
    // 1. Higher finishCount always beats higher meanScore
    expect(
      compareRankingKeys(
        { finishCount: 2, meanScore: 50, meanProgress: 0.5, allFinished: false, totalTimeS: 0, totalEnergyJ: 0 },
        { finishCount: 1, meanScore: 95, meanProgress: 0.99, allFinished: false, totalTimeS: 0, totalEnergyJ: 0 },
      ),
    ).toBeLessThan(0);

    // 2. Equal finishCount -> higher meanScore wins
    expect(
      compareRankingKeys(
        { finishCount: 5, meanScore: 72.1, meanProgress: 1, allFinished: true, totalTimeS: 80, totalEnergyJ: 20000 },
        { finishCount: 5, meanScore: 72.0, meanProgress: 1, allFinished: true, totalTimeS: 60, totalEnergyJ: 15000 },
      ),
    ).toBeLessThan(0);

    // 3. Equal finishCount & meanScore -> higher meanProgress wins
    expect(
      compareRankingKeys(
        { finishCount: 3, meanScore: 60, meanProgress: 0.85, allFinished: false, totalTimeS: 0, totalEnergyJ: 0 },
        { finishCount: 3, meanScore: 60, meanProgress: 0.80, allFinished: false, totalTimeS: 0, totalEnergyJ: 0 },
      ),
    ).toBeLessThan(0);

    // 4. All finished + equal score/progress -> lower totalTimeS wins
    expect(
      compareRankingKeys(
        { finishCount: 5, meanScore: 70, meanProgress: 1, allFinished: true, totalTimeS: 58.5, totalEnergyJ: 19000 },
        { finishCount: 5, meanScore: 70, meanProgress: 1, allFinished: true, totalTimeS: 59.0, totalEnergyJ: 15000 },
      ),
    ).toBeLessThan(0);

    // 5. All finished + equal score/progress/time -> lower totalEnergyJ wins
    expect(
      compareRankingKeys(
        { finishCount: 5, meanScore: 70, meanProgress: 1, allFinished: true, totalTimeS: 58.5, totalEnergyJ: 14000 },
        { finishCount: 5, meanScore: 70, meanProgress: 1, allFinished: true, totalTimeS: 58.5, totalEnergyJ: 15000 },
      ),
    ).toBeLessThan(0);

    // 6. Not all finished -> totalTimeS and totalEnergyJ are forced to 0 (tied)
    expect(
      compareRankingKeys(
        { finishCount: 4, meanScore: 65, meanProgress: 0.9, allFinished: false, totalTimeS: 100, totalEnergyJ: 50000 },
        { finishCount: 4, meanScore: 65, meanProgress: 0.9, allFinished: false, totalTimeS: 10, totalEnergyJ: 500 },
      ),
    ).toBe(0);
  });

  it('excludes abnormal reasons into pending (never 0 in mean) and isolates rulesetHash (CF09)', () => {
    const runs: StoredRunRecord[] = [
      // Valid submission in ruleset-A
      makeRunRecord({
        runId: 'a-1',
        machineName: 'Alpha',
        physicsHash: 'phys-alpha',
        machineHash: 'mach-alpha',
        rulesetHash: 'ruleset-A',
        courseId: 'hill',
        reason: 'FINISHED',
        ticks: 1200,
      }),
      // Submission with SIM_NUMERICAL_FAILURE in ruleset-A -> MUST be pending, not averaged as 0
      makeRunRecord({
        runId: 'b-1',
        machineName: 'Beta',
        physicsHash: 'phys-beta',
        machineHash: 'mach-beta',
        rulesetHash: 'ruleset-A',
        courseId: 'hill',
        reason: 'FINISHED',
        ticks: 1000,
      }),
      makeRunRecord({
        runId: 'b-2',
        machineName: 'Beta',
        physicsHash: 'phys-beta',
        machineHash: 'mach-beta',
        rulesetHash: 'ruleset-A',
        courseId: 'step',
        reason: 'SIM_NUMERICAL_FAILURE',
        score: null,
      }),
      // Different rulesetHash (CF09) -> MUST NEVER be mixed into ruleset-A table
      makeRunRecord({
        runId: 'c-1',
        machineName: 'Gamma-OtherRuleset',
        physicsHash: 'phys-gamma',
        machineHash: 'mach-gamma',
        rulesetHash: 'ruleset-B',
        courseId: 'hill',
        reason: 'FINISHED',
        ticks: 600,
      }),
      // LAB run -> MUST NEVER enter competition ranking
      makeRunRecord({
        runId: 'lab-1',
        machineName: 'LabOnly',
        physicsHash: 'phys-lab',
        machineHash: 'mach-lab',
        rulesetHash: 'ruleset-A',
        courseId: 'flat',
        isLab: true,
      }),
    ];

    const evalA = computeCompetitionRanking(runs, {
      rulesetHash: 'ruleset-A',
      division: 'OPEN',
      expectedCourses: 1,
    });

    expect(evalA.excludedMixedRulesetCount).toBe(1);
    expect(evalA.excludedLabOrManualCount).toBe(1);
    expect(evalA.ranked.length).toBe(1);
    expect(evalA.ranked[0]!.machineName).toBe('Alpha');
    expect(evalA.ranked[0]!.rank).toBe(1);

    expect(evalA.pending.length).toBe(1);
    expect(evalA.pending[0]!.machineName).toBe('Beta');
    expect(evalA.pending[0]!.pending).toBe(true);
    expect(evalA.pending[0]!.rank).toBeNull();
    expect(evalA.pending[0]!.excludedCourseCount).toBe(1);
    // Beta's meanScore is computed ONLY over its valid course (not divided by 2 with 0!)
    expect(evalA.pending[0]!.meanScore).toBeGreaterThan(40);
  });

  it('CF14: sanitizeImportedRunRecord & importRunsFromJson NEVER trust imported verified: true', () => {
    const forged = {
      resultVersion: '1.2',
      runId: 'forged-run-1',
      rawMachineHash: 'raw-1',
      machineHash: 'mach-1',
      physicsHash: 'phys-1',
      simCoreHash: 'sim-1',
      replayHash: null,
      rulesetHash: 'ruleset-A',
      catalogHash: 'cat-1',
      engineHash: 'eng-1',
      courseHash: 'course-1',
      dtNumerator: 1,
      dtDenominator: 120,
      ticks: 1200,
      reason: 'FINISHED',
      progress: 1,
      energyJ: 3500,
      massKg: 18,
      costCr: 400,
      score: 99.9,
      stateDigest: 'digest-1',
      verified: true,
      verificationStatus: 'host_browser_recalculated',
      recalculatedAtIso: '2026-12-13T00:00:00.000Z',
    };

    const sanitized = sanitizeImportedRunRecord(forged);
    expect(sanitized).not.toBeNull();
    expect(sanitized!.verified).toBe(false);
    expect(sanitized!.verificationStatus).toBe('unrecalculated');
    expect(sanitized!.recalculatedAtIso).toBeNull();

    const store = createAppStore({
      activeRulesetHash: 'ruleset-A',
      activeCatalogHash: 'cat-1',
      activeEngineHash: 'eng-1',
      activeSimCoreHash: 'sim-1',
    });
    const importRes = store.importRunsFromJson(JSON.stringify(forged));
    expect(importRes.error).toBeNull();
    expect(importRes.importedCount).toBe(1);
    expect(importRes.untrustedVerifiedStripped).toBe(1);

    const stored = store.getState().runs[0]!;
    expect(stored.verified).toBe(false);
    expect(stored.verificationStatus).toBe('unrecalculated');
    expect(stored.recalculatedAtIso).toBeNull();
  });

  it('A-H05: sanitizeImportedRunRecord recomputes tampered DNF score (99.9 -> < 40) from Section 8.3 inputs', () => {
    const tampered = {
      resultVersion: '1.2',
      runId: 'tampered-dnf-1',
      rawMachineHash: 'raw-t',
      machineHash: 'mach-t',
      physicsHash: 'phys-t',
      simCoreHash: 'sim-t',
      replayHash: null,
      rulesetHash: 'ruleset-A',
      catalogHash: 'cat-1',
      engineHash: 'eng-1',
      courseHash: 'course-1',
      dtNumerator: 1,
      dtDenominator: 120,
      ticks: 14400,
      reason: 'TIME_LIMIT',
      progress: 0.1,
      energyJ: 100,
      massKg: 18,
      costCr: 100,
      score: 99.9,
      stateDigest: 'digest-t',
      verified: true,
    };

    const sanitized = sanitizeImportedRunRecord(tampered);
    expect(sanitized).not.toBeNull();
    expect(sanitized!.verified).toBe(false);
    expect(sanitized!.verificationStatus).toBe('unrecalculated');
    // P=0.1, F=0 -> 40 * 0.1 = 4.0 (strictly < 40, never trusts imported 99.9)
    expect(sanitized!.score).toBeCloseTo(4.0, 9);
    expect(sanitized!.score!).toBeLessThan(40);
  });
});

// ============================================================================
// 3. LAB Arbitrary-N Actuator Discovery & Drive/Brake Exclusivity Tests
// ============================================================================

describe('LAB manual practice actuator discovery & drive/brake exclusivity', () => {
  function makeDummyMachine(actuatorCount: number): MachineJson {
    return {
      schemaVersion: '1.0',
      catalogVersion: 'ground-1.1',
      name: `Machine-${actuatorCount}`,
      root: 'chassis',
      parts: [],
      joints: [],
      actuators: Array.from({ length: actuatorCount }, (_, i) => ({
        id: `act_${i}`,
        motor: `motor_${i}`,
        joint: `joint_${i}`,
      })),
      sensors: [],
      controller: { registers: 1, program: [{ op: 'const', d: 0, value: 0 }] },
    };
  }

  it('discovers arbitrary N actuators (12-joint walker, 4-wheel rover, 0-actuator) without forcing 4-wheel defaults', () => {
    const walker12 = discoverMachineActuators(makeDummyMachine(12));
    expect(walker12.length).toBe(12);
    expect(walker12[11]!.id).toBe('act_11');

    const rover4 = discoverMachineActuators(makeDummyMachine(4));
    expect(rover4.length).toBe(4);

    const passive0 = discoverMachineActuators(makeDummyMachine(0));
    expect(passive0.length).toBe(0);
    expect(discoverMachineActuators(null).length).toBe(0);
  });

  it('enforces strict mutual exclusivity between signed drive [-1, 1] and passive brake [0, 1], plus full neutralize', () => {
    let ch = discoverMachineActuators(makeDummyMachine(3));

    // Set drive (clamped to 1) -> brake stays 0
    ch = setActuatorDriveExclusive(ch, 'act_0', 1.5);
    expect(ch[0]!.drive).toBe(1);
    expect(ch[0]!.brake).toBe(0);

    // Activate brake -> MUST zero drive immediately
    ch = setActuatorBrakeExclusive(ch, 'act_0', 1);
    expect(ch[0]!.brake).toBe(1);
    expect(ch[0]!.drive).toBe(0);

    // Set negative drive -> MUST zero brake immediately
    ch = setActuatorDriveExclusive(ch, 'act_0', -0.6);
    expect(ch[0]!.drive).toBe(-0.6);
    expect(ch[0]!.brake).toBe(0);

    // Set another actuator to brake
    ch = setActuatorBrakeExclusive(ch, 'act_2', 1);
    expect(ch[2]!.brake).toBe(1);

    // Neutralize all -> every drive and brake must be 0
    ch = neutralizeAllActuators(ch);
    for (const item of ch) {
      expect(item.drive).toBe(0);
      expect(item.brake).toBe(0);
    }
  });
});

// ============================================================================
// 4. ANALYSIS Min/Max Decimation & Unaggregated JSONL Export Tests
// ============================================================================

describe('ANALYSIS decimateMinMax & unaggregated formatTelemetryJsonl', () => {
  it('preserves bucket min/max spikes while keeping JSONL export 100% unaggregated', () => {
    const samples: TelemetrySample[] = [];
    for (let i = 0; i < 400; i++) {
      // Inject sharp spike at i=123 and deep trough at i=257
      const speedMs = i === 123 ? 9.99 : i === 257 ? -2.5 : 2.0 + Math.sin(i * 0.1) * 0.5;
      samples.push({
        tick: i * 4,
        timeS: (i * 4) / 120,
        progress: i / 400,
        speedMs,
        bodyUpDot: 0.99,
        pitchRad: 0,
        batterySocPct: 100 - i * 0.1,
        batteryRemainingJ: 180000 - i * 100,
        batteryPowerW: 200,
        motorCurrentA: 8,
        motorTorqueNm: 3,
        motorAvgVoltageV: 24,
        contactAnomaly: false,
        constraintAnomaly: false,
        solverTrials: 1,
        airborneS: 0,
        landingRelVelMs: null,
        landingImpulseNs: null,
        gateIndex: 0,
      });
    }

    const decimated = decimateMinMax(samples, 20, (s) => s.speedMs);
    expect(decimated.length).toBeLessThanOrEqual(40);
    expect(decimated.some((p) => p.value === 9.99)).toBe(true);
    expect(decimated.some((p) => p.value === -2.5)).toBe(true);

    const run = makeRunRecord({
      runId: 'analysis-run-1',
      telemetry: samples,
      events: [
        {
          tick: 492,
          timeS: 4.1,
          kind: 'gate',
          label: 'ゲート #1',
          detail: 's=4m',
          progress: 0.1,
        },
      ],
    });
    const jsonl = formatTelemetryJsonl(run);
    const lines = jsonl.trim().split('\n').map((l) => JSON.parse(l) as { type: string });
    const sampleLines = lines.filter((l) => l.type === 'sample');
    expect(lines[0]!.type).toBe('header');
    expect(sampleLines.length).toBe(400); // Raw, unaggregated 1:1 count
    expect(lines.filter((l) => l.type === 'event').length).toBe(1);
  });
});

// ============================================================================
// 5. AriaAnnouncer Critical Events & <= 1Hz Summary Throttling Tests
// ============================================================================

describe('AriaAnnouncer screen-reader discipline (Section 11)', () => {
  it('announces critical events immediately with canonical polite/assertive priorities', () => {
    const announcer = new AriaAnnouncer();

    expect(announcer.announceEvent('FINISHED', '完走しました')).toBe(true);
    expect(announcer.getLastAnnouncement()).toEqual({
      text: '完走しました',
      priority: 'polite',
    });

    expect(announcer.announceEvent('OUT_OF_BOUNDS', 'コース境界外で停止')).toBe(true);
    expect(announcer.getLastAnnouncement()).toEqual({
      text: 'コース境界外で停止',
      priority: 'assertive',
    });

    expect(announcer.announceEvent('SIM_NUMERICAL_FAILURE', '物理数値異常')).toBe(true);
    expect(announcer.getLastAnnouncement()?.priority).toBe('assertive');

    announcer.dispose();
    expect(announcer.isDisposed()).toBe(true);
    expect(announcer.announceEvent('FINISHED', 'ignored after dispose')).toBe(false);
  });

  it('strictly throttles announceSummary to <= 1Hz (>= 1000ms) even if caller requests faster interval', () => {
    const announcer = new AriaAnnouncer({ summaryMinIntervalMs: 250 });
    expect(announcer.getSummaryMinIntervalMs()).toBe(DEFAULT_SUMMARY_MIN_INTERVAL_MS);

    expect(announcer.announceSummary('進捗 10%', 1000)).toBe(true);
    expect(announcer.announceSummary('進捗 15%', 1500)).toBe(false); // 500ms < 1000ms -> throttled
    expect(announcer.announceSummary('進捗 19%', 1999)).toBe(false); // 999ms < 1000ms -> throttled
    expect(announcer.announceSummary('進捗 20%', 2000)).toBe(true);  // 1000ms >= 1000ms -> allowed
    expect(announcer.getLastAnnouncement()).toEqual({
      text: '進捗 20%',
      priority: 'polite',
    });

    announcer.dispose();
  });
});

// ============================================================================
// 6. BottomSheetController 3-State Transitions & Dispose (E-2)
// ============================================================================

describe('BottomSheetController 3-state transitions & dispose (E-2)', () => {
  interface MockElement {
    id: string;
    dataset: Record<string, string>;
    attrs: Map<string, string>;
    classes: Set<string>;
    styleProps: Map<string, string>;
    listeners: Map<string, Set<EventListener>>;
    inert: boolean;
    focused: boolean;
    ownerDocument: {
      activeElement: MockElement | null;
      addEventListener: (type: string, fn: EventListener) => void;
      removeEventListener: (type: string, fn: EventListener) => void;
      listeners: Map<string, Set<EventListener>>;
    };
    classList: {
      toggle: (cls: string, force?: boolean) => boolean;
      add: (cls: string) => void;
      remove: (cls: string) => void;
      contains: (cls: string) => boolean;
    };
    style: {
      setProperty: (k: string, v: string) => void;
      removeProperty: (k: string) => void;
    };
    hasAttribute: (k: string) => boolean;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (type: string, fn: EventListener) => void;
    removeEventListener: (type: string, fn: EventListener) => void;
    contains: (other: unknown) => boolean;
    focus: () => void;
  }

  function createMockDoc() {
    const listeners = new Map<string, Set<EventListener>>();
    return {
      activeElement: null as MockElement | null,
      listeners,
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
    };
  }

  function createMockElement(
    id: string,
    ownerDocument: ReturnType<typeof createMockDoc>,
  ): MockElement {
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    const styleProps = new Map<string, string>();
    const listeners = new Map<string, Set<EventListener>>();
    const el: MockElement = {
      id,
      dataset: {},
      attrs,
      classes,
      styleProps,
      listeners,
      inert: false,
      focused: false,
      ownerDocument,
      classList: {
        toggle(cls: string, force?: boolean) {
          const next = force !== undefined ? force : !classes.has(cls);
          if (next) classes.add(cls);
          else classes.delete(cls);
          return next;
        },
        add(cls: string) {
          classes.add(cls);
        },
        remove(cls: string) {
          classes.delete(cls);
        },
        contains(cls: string) {
          return classes.has(cls);
        },
      },
      style: {
        setProperty(k: string, v: string) {
          styleProps.set(k, v);
        },
        removeProperty(k: string) {
          styleProps.delete(k);
        },
      },
      hasAttribute(k: string) {
        return attrs.has(k);
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, v);
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
      contains(other: unknown) {
        return other === el;
      },
      focus() {
        el.focused = true;
        ownerDocument.activeElement = el;
      },
    };
    return el;
  }

  it('cycles through all 3 states (closed/peek -> half -> expanded/full) and cleans up on dispose()', () => {
    const doc = createMockDoc();
    const sheetEl = createMockElement('sheet', doc);
    const handleEl = createMockElement('handle', doc);
    const toggleEl = createMockElement('toggle', doc);
    const contentEl = createMockElement('content', doc);

    const transitions: Array<[BottomSheetState, BottomSheetState]> = [];
    const ctrl = new BottomSheetController({
      sheetEl: sheetEl as unknown as HTMLElement,
      handleEl: handleEl as unknown as HTMLElement,
      toggleButtonEl: toggleEl as unknown as HTMLButtonElement,
      contentEl: contentEl as unknown as HTMLElement,
      initialState: 'closed',
      onStateChange: (next, prev) => transitions.push([prev, next]),
    });

    // Initial state: closed (peek)
    expect(ctrl.getState()).toBe('closed');
    expect(sheetEl.dataset.sheetState).toBe('closed');
    expect(toggleEl.getAttribute('aria-expanded')).toBe('false');
    expect(contentEl.getAttribute('aria-hidden')).toBe('true');
    expect(contentEl.inert).toBe(true);

    // Cycle: closed -> half -> expanded -> closed
    expect(ctrl.cycleState()).toBe('half');
    expect(sheetEl.dataset.sheetState).toBe('half');
    expect(toggleEl.getAttribute('aria-expanded')).toBe('true');
    expect(contentEl.getAttribute('aria-hidden')).toBe('false');
    expect(contentEl.inert).toBe(false);

    expect(ctrl.cycleState()).toBe('expanded');
    expect(sheetEl.dataset.sheetState).toBe('expanded');
    expect(sheetEl.classList.contains('is-expanded')).toBe(true);

    // Move focus inside content before collapsing (C-14 regression check)
    doc.activeElement = contentEl;
    expect(ctrl.cycleState()).toBe('closed');
    expect(toggleEl.focused).toBe(true);
    expect(contentEl.inert).toBe(true);

    // stepUp / stepDown
    expect(ctrl.stepUp()).toBe('half');
    expect(ctrl.stepUp()).toBe('expanded');
    expect(ctrl.stepDown()).toBe('half');
    expect(ctrl.stepDown()).toBe('closed');

    expect(transitions.length).toBe(7);

    // dispose() unbinds listeners and blocks further state mutations
    ctrl.dispose();
    expect(ctrl.isDisposed()).toBe(true);
    expect(toggleEl.listeners.get('click')?.size ?? 0).toBe(0);
    expect(doc.listeners.get('keydown')?.size ?? 0).toBe(0);
    ctrl.setState('expanded');
    expect(ctrl.getState()).toBe('closed');
  });
});

// ============================================================================
// 7. TYPED_FIXTURE_ISOLATED Verification Honesty (E-4)
// ============================================================================

describe('TYPED_FIXTURE_ISOLATED verification honesty (E-4)', () => {
  it('marks TYPED_FIXTURE_ISOLATED runs as unrecalculated and only LIVE_P2P3_WORKER as host_browser_recalculated', () => {
    const adapter = createTypedP2P3FixtureAdapter();
    expect(adapter.runtimeMode).toBe('TYPED_FIXTURE_ISOLATED');
    expect(adapter.p2p3IntegrationGate).toBe('NOT_RUN');

    expect(resolveRunVerificationStatus(adapter.runtimeMode)).toBe('unrecalculated');
    expect(resolveRunVerificationStatus('TYPED_FIXTURE_ISOLATED')).toBe('unrecalculated');
    expect(resolveRunVerificationStatus('LIVE_P2P3_WORKER')).toBe('host_browser_recalculated');
  });
});
