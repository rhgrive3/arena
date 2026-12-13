/**
 * FORGE ARENA — Reactive Application Store, Scoring, Ranking & Local Persistence
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 2, 7.1, 8.2, 8.3, 8.4, 9.1, 11.
 *
 * Zero heavy UI framework: pure TypeScript pub/sub store with IndexedDB persistence
 * and safe localStorage / in-memory fallback.
 */

import type {
  MachineHashes,
  MachineJson,
  MachineValidationSummary,
  NormalizedMachine,
  ValidationDiagnostic,
} from '@forge-arena/protocol';

// ============================================================================
// Core Domain Types
// ============================================================================

export type AppRoute =
  | 'home'
  | 'garage'
  | 'lab'
  | 'arena'
  | 'analysis'
  | 'ranking'
  | 'spec';

export type QualityPreset = 'low' | 'standard' | 'high';

export type CompetitionDivision = 'OPEN' | 'DESIGN' | 'CONTROL';

export type RunTerminationReason =
  | 'FINISHED'
  | 'TIME_LIMIT'
  | 'OUT_OF_BOUNDS'
  | 'ENVELOPE_LIMIT'
  | 'INVALID_DESIGN'
  | 'SIM_NUMERICAL_FAILURE'
  | 'VM_ERROR'
  | 'HOST_ABORT';

/** Reasons that represent valid competition outcomes (Section 9). */
export const NORMAL_COMPETITION_REASONS: ReadonlySet<RunTerminationReason> = new Set([
  'FINISHED',
  'TIME_LIMIT',
  'OUT_OF_BOUNDS',
  'ENVELOPE_LIMIT',
]);

/** Reasons excluded from mean score and marked pending/retained in ranking (Section 8.3 & 9). */
export const EXCLUDED_RANKING_REASONS: ReadonlySet<RunTerminationReason> = new Set([
  'INVALID_DESIGN',
  'SIM_NUMERICAL_FAILURE',
  'VM_ERROR',
  'HOST_ABORT',
]);

/**
 * Local UI verification record (Section 8.4 & CF14).
 * Imported `verified: true` flags are NEVER trusted.
 */
export type LocalVerificationStatus =
  | 'unrecalculated'
  | 'host_browser_recalculated';

export interface ScoreCalibrationConstants {
  readonly tRefS: number;
  readonly eRefJ: number;
  readonly cMaxCr: number;
}

/** Initial calibration candidate constants from Section 8.3. */
export const DEFAULT_SCORE_CALIBRATION: ScoreCalibrationConstants = Object.freeze({
  tRefS: 6,
  eRefJ: 3500,
  cMaxCr: 1000,
});

export interface ScoreBreakdown {
  readonly progressPoints: number;
  readonly speedPoints: number;
  readonly energyPoints: number;
  readonly costPoints: number;
  readonly totalScore: number;
  readonly finished: boolean;
  readonly progress: number;
  readonly timeS: number;
  readonly energyJ: number;
  readonly costCr: number;
  readonly calibration: ScoreCalibrationConstants;
}

export interface TelemetrySample {
  readonly tick: number;
  readonly timeS: number;
  readonly progress: number;
  readonly speedMs: number;
  readonly bodyUpDot: number;
  readonly pitchRad: number;
  readonly batterySocPct: number;
  readonly batteryRemainingJ: number;
  readonly batteryPowerW: number;
  readonly motorCurrentA: number;
  readonly motorTorqueNm: number;
  readonly motorAvgVoltageV: number;
  readonly contactAnomaly: boolean;
  readonly constraintAnomaly: boolean;
  readonly solverTrials: number;
  readonly airborneS: number;
  readonly landingRelVelMs: number | null;
  readonly landingImpulseNs: number | null;
  readonly gateIndex: number;
}

export type TelemetryEventKind =
  | 'stall'
  | 'rollover'
  | 'contact'
  | 'airborne'
  | 'landing'
  | 'gate'
  | 'anomaly'
  | 'finish';

export interface TelemetryEvent {
  readonly tick: number;
  readonly timeS: number;
  readonly kind: TelemetryEventKind;
  readonly label: string;
  readonly detail: string;
  readonly progress: number;
}

export interface TrialBudgetMeta {
  readonly modelName: string;
  readonly trialId: string;
  readonly practiceRunsUsed: number;
  readonly maxPracticeRuns: number;
  readonly humanIntervention: boolean;
  readonly notes?: string;
}

/**
 * Canonical Section 9.1 Result JSON fields (always `verified: false` on wire).
 */
export interface CanonicalRunResultJson {
  readonly resultVersion: '1.2';
  readonly runId: string;
  readonly rawMachineHash: string;
  readonly machineHash: string;
  readonly physicsHash: string;
  readonly simCoreHash: string;
  readonly replayHash: string | null;
  readonly rulesetHash: string;
  readonly catalogHash: string;
  readonly engineHash: string;
  readonly courseHash: string;
  readonly dtNumerator: number;
  readonly dtDenominator: number;
  readonly ticks: number;
  readonly reason: RunTerminationReason;
  readonly progress: number;
  readonly energyJ: number;
  readonly massKg: number;
  readonly costCr: number;
  readonly score: number | null;
  readonly stateDigest: string;
  /** Compatibility output field — ALWAYS false because V1 has no server signatures (Section 9.1 & 8.4). */
  readonly verified: false;
}

/**
 * Stored run record combining canonical Section 9.1 result with local UI metadata.
 */
export interface StoredRunRecord extends CanonicalRunResultJson {
  readonly machineName: string;
  /** Local-only replay reconstruction; never included in exported canonical result JSON. */
  readonly machineJson?: string;
  readonly courseSeed?: number;
  readonly courseId: string;
  readonly competitionId: string;
  readonly division: CompetitionDivision;
  readonly isLab: boolean;
  readonly isManualPractice: boolean;
  readonly fixtureMode: boolean;
  readonly verificationStatus: LocalVerificationStatus;
  readonly recalculatedAtIso: string | null;
  readonly createdAtIso: string;
  readonly trialBudget: TrialBudgetMeta;
  readonly scoreBreakdown: ScoreBreakdown | null;
  readonly telemetry: readonly TelemetrySample[];
  readonly events: readonly TelemetryEvent[];
}

export interface StoredReplayRecord {
  readonly replayHash: string;
  readonly runId: string;
  readonly formatVersion: 2;
  readonly courseId: string;
  readonly machineName: string;
  readonly physicsHash: string;
  readonly rulesetHash: string;
  readonly dtNumerator: number;
  readonly dtDenominator: number;
  readonly totalTicks: number;
  readonly truncated: boolean;
  readonly lastTick: number;
  readonly byteLength: number;
  readonly savedAtIso: string;
  /** Encoded binary payload (Replay v2 container) stored as base64 for safe JSON/IDB portability. */
  readonly payloadBase64: string;
}

export interface CurrentMachineState {
  readonly rawJson: string;
  readonly parsedMachine: MachineJson | null;
  readonly normalizedMachine: NormalizedMachine | null;
  readonly hashes: MachineHashes | null;
  readonly validationOk: boolean;
  readonly validationSummary: MachineValidationSummary | null;
  readonly diagnostics: readonly ValidationDiagnostic[];
  readonly sourceLabel: string;
}

export interface AppState {
  readonly activeRoute: AppRoute;
  readonly qualityPreset: QualityPreset;
  readonly currentMachine: CurrentMachineState;
  readonly runs: readonly StoredRunRecord[];
  readonly replays: Readonly<Record<string, StoredReplayRecord>>;
  readonly selectedRunId: string | null;
  readonly activeRulesetHash: string;
  readonly activeCatalogHash: string;
  readonly activeEngineHash: string;
  readonly activeSimCoreHash: string;
  readonly persistenceBackend: 'indexeddb' | 'localstorage' | 'memory';
  readonly lastPersistenceError: string | null;
}

export interface RankingEntry {
  readonly rank: number | null;
  readonly pending: boolean;
  readonly pendingReason: string | null;
  readonly machineName: string;
  readonly physicsHash: string;
  readonly machineHash: string;
  readonly rulesetHash: string;
  readonly competitionId: string;
  readonly division: CompetitionDivision;
  readonly finishCount: number;
  readonly expectedCourses: number;
  readonly validCourseCount: number;
  readonly excludedCourseCount: number;
  readonly allFinished: boolean;
  /** Exact unrounded arithmetic mean over valid courses (or null if pending / 0 valid). */
  readonly meanScore: number | null;
  /** Exact unrounded arithmetic mean progress over valid courses. */
  readonly meanProgress: number;
  /** Total finish time in seconds ONLY if all courses finished, else 0 (Section 8.3). */
  readonly totalTimeS: number;
  /** Total energy in joules ONLY if all courses finished, else 0 (Section 8.3). */
  readonly totalEnergyJ: number;
  readonly verificationStatus: LocalVerificationStatus;
  readonly trialBudget: TrialBudgetMeta;
  readonly runIds: readonly string[];
  readonly runs: readonly StoredRunRecord[];
}

export interface RankingFilter {
  readonly rulesetHash: string;
  readonly division: CompetitionDivision;
  readonly competitionId?: string;
  readonly expectedCourses?: number;
}

export interface RankingEvaluationResult {
  readonly rulesetHash: string;
  readonly division: CompetitionDivision;
  readonly competitionId: string | null;
  readonly ranked: readonly RankingEntry[];
  readonly pending: readonly RankingEntry[];
  readonly excludedMixedRulesetCount: number;
  readonly excludedLabOrManualCount: number;
}

// ============================================================================
// Section 8.3 Exact Scoring Formula
// ============================================================================

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Exact Section 8.3 scoring formula:
 *   progressPoints = 40 * P
 *   speedPoints    = F * 30 * T_ref / (T_ref + T)
 *   energyPoints   = F * 20 * E_ref / (E_ref + E)
 *   costPoints     = F * 10 * (1 - C / C_max)
 *   score          = clamp(progressPoints + speedPoints + energyPoints + costPoints, 0, 100)
 */
export function computeSection83Score(params: {
  progress: number;
  finished: boolean;
  timeS: number;
  energyJ: number;
  costCr: number;
  calibration?: ScoreCalibrationConstants;
}): ScoreBreakdown {
  const cal = params.calibration ?? DEFAULT_SCORE_CALIBRATION;
  const P = clamp(params.progress, 0, 1);
  const F = params.finished ? 1 : 0;
  const T = Math.max(0, Number.isFinite(params.timeS) ? params.timeS : 0);
  const E = Math.max(0, Number.isFinite(params.energyJ) ? params.energyJ : 0);
  const C = Math.max(0, Number.isFinite(params.costCr) ? params.costCr : 0);

  const progressPoints = 40 * P;
  const speedPoints = F * (30 * cal.tRefS) / (cal.tRefS + T);
  const energyPoints = F * (20 * cal.eRefJ) / (cal.eRefJ + E);
  const costPoints = F * 10 * (1 - C / cal.cMaxCr);
  const totalScore = clamp(
    progressPoints + speedPoints + energyPoints + costPoints,
    0,
    100,
  );

  return {
    progressPoints,
    speedPoints,
    energyPoints,
    costPoints,
    totalScore,
    finished: params.finished,
    progress: P,
    timeS: T,
    energyJ: E,
    costCr: C,
    calibration: cal,
  };
}

// ============================================================================
// Section 8.3 Lexicographic Ranking Comparator & CF09 Ruleset Isolation
// ============================================================================

export interface RankingKey {
  readonly finishCount: number;
  readonly meanScore: number;
  readonly meanProgress: number;
  readonly allFinished: boolean;
  readonly totalTimeS: number;
  readonly totalEnergyJ: number;
}

/**
 * Exact Section 8.3 lexicographic comparator (unrounded values, strict total preorder):
 *   1. finishCount (desc)
 *   2. meanScore (desc)
 *   3. meanProgress (desc)
 *   4. totalTimeS (asc, only if all finished else 0)
 *   5. totalEnergyJ (asc, only if all finished else 0)
 * Returns < 0 if `a` ranks ahead of `b`, > 0 if `b` ranks ahead of `a`, 0 if tied.
 */
export function compareRankingKeys(a: RankingKey, b: RankingKey): number {
  if (a.finishCount !== b.finishCount) {
    return b.finishCount - a.finishCount;
  }
  if (a.meanScore !== b.meanScore) {
    return b.meanScore - a.meanScore;
  }
  if (a.meanProgress !== b.meanProgress) {
    return b.meanProgress - a.meanProgress;
  }
  const timeA = a.allFinished ? a.totalTimeS : 0;
  const timeB = b.allFinished ? b.totalTimeS : 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  const energyA = a.allFinished ? a.totalEnergyJ : 0;
  const energyB = b.allFinished ? b.totalEnergyJ : 0;
  if (energyA !== energyB) {
    return energyA - energyB;
  }
  return 0;
}

/**
 * Computes competition rankings for a SINGLE rulesetHash and SINGLE division (CF09 & Section 7.1/8.3).
 * - Never mixes different `rulesetHash` results.
 * - Never includes LAB or Manual Practice runs.
 * - Excludes `SIM_NUMERICAL_FAILURE` / `VM_ERROR` / `HOST_ABORT` / `INVALID_DESIGN` from mean score
 *   and marks entries containing any such abnormal/untested course as pending/retained.
 */
export function computeCompetitionRanking(
  runs: readonly StoredRunRecord[],
  filter: RankingFilter,
): RankingEvaluationResult {
  const expectedCourses = Math.max(1, Math.floor(filter.expectedCourses ?? 5));
  let excludedMixedRulesetCount = 0;
  let excludedLabOrManualCount = 0;

  const eligibleRuns: StoredRunRecord[] = [];
  for (const run of runs) {
    if (run.isLab || run.isManualPractice) {
      excludedLabOrManualCount += 1;
      continue;
    }
    if (run.rulesetHash !== filter.rulesetHash) {
      excludedMixedRulesetCount += 1;
      continue;
    }
    if (run.division !== filter.division) {
      continue;
    }
    if (filter.competitionId && run.competitionId !== filter.competitionId) {
      continue;
    }
    eligibleRuns.push(run);
  }

  // Group by submission identity (physicsHash + machineHash + competitionId)
  const groups = new Map<string, StoredRunRecord[]>();
  for (const run of eligibleRuns) {
    const key = `${run.competitionId}::${run.physicsHash}::${run.machineHash}`;
    const list = groups.get(key);
    if (list) {
      list.push(run);
    } else {
      groups.set(key, [run]);
    }
  }

  const rankedCandidates: RankingEntry[] = [];
  const pendingEntries: RankingEntry[] = [];

  for (const groupRuns of groups.values()) {
    // Keep latest run per courseId so re-runs don't double-count the same course
    const byCourse = new Map<string, StoredRunRecord>();
    for (const r of groupRuns) {
      const prev = byCourse.get(r.courseId);
      if (!prev || r.createdAtIso >= prev.createdAtIso) {
        byCourse.set(r.courseId, r);
      }
    }
    const courseRuns = Array.from(byCourse.values());
    const latest = courseRuns[courseRuns.length - 1]!;

    const validRuns: StoredRunRecord[] = [];
    const abnormalRuns: StoredRunRecord[] = [];

    for (const r of courseRuns) {
      if (EXCLUDED_RANKING_REASONS.has(r.reason) || r.score === null || !Number.isFinite(r.score)) {
        abnormalRuns.push(r);
      } else {
        validRuns.push(r);
      }
    }

    const finishCount = validRuns.filter((r) => r.reason === 'FINISHED').length;
    const validCourseCount = validRuns.length;
    const excludedCourseCount = abnormalRuns.length;
    const hasPending = excludedCourseCount > 0 || validCourseCount === 0;
    const allFinished = !hasPending && finishCount === expectedCourses && validCourseCount === expectedCourses;

    const meanScore =
      validCourseCount > 0
        ? validRuns.reduce((sum, r) => sum + (r.score ?? 0), 0) / validCourseCount
        : null;
    const meanProgress =
      validCourseCount > 0
        ? validRuns.reduce((sum, r) => sum + r.progress, 0) / validCourseCount
        : 0;

    const totalTimeS = allFinished
      ? validRuns.reduce(
          (sum, r) => sum + (r.dtDenominator > 0 ? (r.ticks * r.dtNumerator) / r.dtDenominator : 0),
          0,
        )
      : 0;
    const totalEnergyJ = allFinished
      ? validRuns.reduce((sum, r) => sum + r.energyJ, 0)
      : 0;

    const allRecalculated =
      courseRuns.length > 0 &&
      courseRuns.every((r) => r.verificationStatus === 'host_browser_recalculated');

    const pendingReason =
      excludedCourseCount > 0
        ? `異常/失格コースあり (${abnormalRuns.map((r) => `${r.courseId}:${r.reason}`).join(', ')}) — 平均から除外・保留`
        : validCourseCount === 0
          ? '有効な走行記録なし'
          : null;

    const entry: RankingEntry = {
      rank: null,
      pending: hasPending,
      pendingReason,
      machineName: latest.machineName,
      physicsHash: latest.physicsHash,
      machineHash: latest.machineHash,
      rulesetHash: latest.rulesetHash,
      competitionId: latest.competitionId,
      division: latest.division,
      finishCount,
      expectedCourses,
      validCourseCount,
      excludedCourseCount,
      allFinished,
      meanScore,
      meanProgress,
      totalTimeS,
      totalEnergyJ,
      verificationStatus: allRecalculated ? 'host_browser_recalculated' : 'unrecalculated',
      trialBudget: latest.trialBudget,
      runIds: courseRuns.map((r) => r.runId),
      runs: courseRuns,
    };

    if (hasPending) {
      pendingEntries.push(entry);
    } else {
      rankedCandidates.push(entry);
    }
  }

  // Sort ranked candidates with exact Section 8.3 comparator
  rankedCandidates.sort((a, b) =>
    compareRankingKeys(
      {
        finishCount: a.finishCount,
        meanScore: a.meanScore ?? 0,
        meanProgress: a.meanProgress,
        allFinished: a.allFinished,
        totalTimeS: a.totalTimeS,
        totalEnergyJ: a.totalEnergyJ,
      },
      {
        finishCount: b.finishCount,
        meanScore: b.meanScore ?? 0,
        meanProgress: b.meanProgress,
        allFinished: b.allFinished,
        totalTimeS: b.totalTimeS,
        totalEnergyJ: b.totalEnergyJ,
      },
    ),
  );

  // Assign dense competition ranks (1, 1, 3...) — identical keys get identical rank
  const ranked: RankingEntry[] = [];
  for (let i = 0; i < rankedCandidates.length; i++) {
    const cur = rankedCandidates[i]!;
    let rank = i + 1;
    if (i > 0) {
      const prev = ranked[i - 1]!;
      const cmp = compareRankingKeys(
        {
          finishCount: prev.finishCount,
          meanScore: prev.meanScore ?? 0,
          meanProgress: prev.meanProgress,
          allFinished: prev.allFinished,
          totalTimeS: prev.totalTimeS,
          totalEnergyJ: prev.totalEnergyJ,
        },
        {
          finishCount: cur.finishCount,
          meanScore: cur.meanScore ?? 0,
          meanProgress: cur.meanProgress,
          allFinished: cur.allFinished,
          totalTimeS: cur.totalTimeS,
          totalEnergyJ: cur.totalEnergyJ,
        },
      );
      if (cmp === 0 && prev.rank !== null) {
        rank = prev.rank;
      }
    }
    ranked.push({ ...cur, rank });
  }

  return {
    rulesetHash: filter.rulesetHash,
    division: filter.division,
    competitionId: filter.competitionId ?? null,
    ranked,
    pending: pendingEntries,
    excludedMixedRulesetCount,
    excludedLabOrManualCount,
  };
}

// ============================================================================
// Import Sanitization (Section 8.4 & CF14 — NEVER trust imported verified: true)
// ============================================================================

const VALID_REASONS: ReadonlySet<string> = new Set([
  'FINISHED',
  'TIME_LIMIT',
  'OUT_OF_BOUNDS',
  'ENVELOPE_LIMIT',
  'INVALID_DESIGN',
  'SIM_NUMERICAL_FAILURE',
  'VM_ERROR',
  'HOST_ABORT',
]);

const VALID_DIVISIONS: ReadonlySet<string> = new Set(['OPEN', 'DESIGN', 'CONTROL']);

function asFiniteNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asString(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}

/**
 * Sanitizes an untrusted imported run result JSON into a StoredRunRecord.
 * CRITICAL (Section 8.4 & CF14):
 * - Always strips/forces `verified: false`.
 * - Always forces `verificationStatus: 'unrecalculated'` and `recalculatedAtIso: null`,
 *   regardless of what the imported JSON claimed!
 */
export function sanitizeImportedRunRecord(raw: unknown): StoredRunRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const runId = asString(obj.runId, '').trim();
  const rulesetHash = asString(obj.rulesetHash, '').trim();
  const physicsHash = asString(obj.physicsHash, '').trim();
  const machineHash = asString(obj.machineHash, '').trim();
  const reasonStr = asString(obj.reason, '');
  if (!runId || !rulesetHash || !physicsHash || !VALID_REASONS.has(reasonStr)) {
    return null;
  }
  const reason = reasonStr as RunTerminationReason;
  const divisionRaw = asString(obj.division, 'OPEN');
  const division: CompetitionDivision = VALID_DIVISIONS.has(divisionRaw)
    ? (divisionRaw as CompetitionDivision)
    : 'OPEN';

  const dtNumerator = Math.max(1, Math.floor(asFiniteNumber(obj.dtNumerator, 1)));
  const dtDenominator = Math.max(1, Math.floor(asFiniteNumber(obj.dtDenominator, 120)));
  const ticks = Math.max(0, Math.floor(asFiniteNumber(obj.ticks, 0)));
  const progress = clamp(asFiniteNumber(obj.progress, 0), 0, 1);
  const energyJ = Math.max(0, asFiniteNumber(obj.energyJ, 0));
  const massKg = Math.max(0, asFiniteNumber(obj.massKg, 0));
  const costCr = Math.max(0, asFiniteNumber(obj.costCr, 0));
  const isLab = obj.isLab === true;
  const isManualPractice = obj.isManualPractice === true;

  let score: number | null = null;
  let scoreBreakdown: ScoreBreakdown | null = null;
  if (!isLab && !isManualPractice && !EXCLUDED_RANKING_REASONS.has(reason)) {
    const timeS = (ticks * dtNumerator) / dtDenominator;
    scoreBreakdown = computeSection83Score({
      progress,
      finished: reason === 'FINISHED',
      timeS,
      energyJ,
      costCr,
    });
    // A-H05: NEVER trust imported obj.score — always recompute deterministically from Section 8.3 inputs
    score = scoreBreakdown.totalScore;
  }

  const rawBudget =
    obj.trialBudget && typeof obj.trialBudget === 'object'
      ? (obj.trialBudget as Record<string, unknown>)
      : {};
  const trialBudget: TrialBudgetMeta = {
    modelName: asString(rawBudget.modelName, 'Unknown Model'),
    trialId: asString(rawBudget.trialId, 'imported-trial'),
    practiceRunsUsed: Math.max(0, Math.floor(asFiniteNumber(rawBudget.practiceRunsUsed, 0))),
    maxPracticeRuns: Math.max(1, Math.floor(asFiniteNumber(rawBudget.maxPracticeRuns, 30))),
    humanIntervention: rawBudget.humanIntervention === true,
    notes: typeof rawBudget.notes === 'string' ? rawBudget.notes : undefined,
  };

  const telemetry = Array.isArray(obj.telemetry)
    ? (obj.telemetry as TelemetrySample[]).filter(
        (s) => s && typeof s === 'object' && typeof s.tick === 'number',
      )
    : [];
  const events = Array.isArray(obj.events)
    ? (obj.events as TelemetryEvent[]).filter(
        (e) => e && typeof e === 'object' && typeof e.tick === 'number',
      )
    : [];

  return {
    resultVersion: '1.2',
    runId,
    rawMachineHash: asString(obj.rawMachineHash, machineHash || physicsHash),
    machineHash: machineHash || physicsHash,
    physicsHash,
    simCoreHash: asString(obj.simCoreHash, 'unknown'),
    replayHash: typeof obj.replayHash === 'string' ? obj.replayHash : null,
    rulesetHash,
    catalogHash: asString(obj.catalogHash, 'unknown'),
    engineHash: asString(obj.engineHash, 'unknown'),
    courseHash: asString(obj.courseHash, 'unknown'),
    dtNumerator,
    dtDenominator,
    ticks,
    reason,
    progress,
    energyJ,
    massKg,
    costCr,
    score,
    stateDigest: asString(obj.stateDigest, 'unknown'),
    // Section 8.4 & CF14: NEVER trust imported `verified: true`!
    verified: false,
    machineName: asString(obj.machineName, 'Imported Machine'),
    courseId: asString(obj.courseId, 'practice-01'),
    competitionId: asString(obj.competitionId, 'local-competition'),
    division,
    isLab,
    isManualPractice,
    fixtureMode: obj.fixtureMode !== false,
    verificationStatus: 'unrecalculated',
    recalculatedAtIso: null,
    createdAtIso: asString(obj.createdAtIso, new Date().toISOString()),
    trialBudget,
    scoreBreakdown,
    telemetry,
    events,
  };
}

/**
 * Strips local-only UI fields to produce the strict Section 9.1 Canonical Result JSON.
 */
export function toCanonicalResultJson(run: StoredRunRecord): CanonicalRunResultJson {
  return {
    resultVersion: '1.2',
    runId: run.runId,
    rawMachineHash: run.rawMachineHash,
    machineHash: run.machineHash,
    physicsHash: run.physicsHash,
    simCoreHash: run.simCoreHash,
    replayHash: run.replayHash,
    rulesetHash: run.rulesetHash,
    catalogHash: run.catalogHash,
    engineHash: run.engineHash,
    courseHash: run.courseHash,
    dtNumerator: run.dtNumerator,
    dtDenominator: run.dtDenominator,
    ticks: run.ticks,
    reason: run.reason,
    progress: run.progress,
    energyJ: run.energyJ,
    massKg: run.massKg,
    costCr: run.costCr,
    score: run.score,
    stateDigest: run.stateDigest,
    verified: false,
  };
}

// ============================================================================
// Persistence Layer (IndexedDB with safe localStorage / in-memory fallback)
// ============================================================================

const IDB_NAME = 'forge_arena_v13_store';
const IDB_VERSION = 1;
const STORE_RUNS = 'runs';
const STORE_REPLAYS = 'replays';
const STORE_PREFS = 'prefs';
const LS_FALLBACK_KEY = 'forge_arena_v13_fallback_state';

interface PersistedSnapshot {
  readonly qualityPreset?: QualityPreset;
  readonly runs: readonly StoredRunRecord[];
  readonly replays: Readonly<Record<string, StoredReplayRecord>>;
}

class LocalPersistenceAdapter {
  private db: IDBDatabase | null = null;
  private backend: 'indexeddb' | 'localstorage' | 'memory' = 'memory';
  private memorySnapshot: PersistedSnapshot = { runs: [], replays: {} };

  getBackend(): 'indexeddb' | 'localstorage' | 'memory' {
    return this.backend;
  }

  async init(): Promise<{ backend: 'indexeddb' | 'localstorage' | 'memory'; error: string | null }> {
    if (typeof indexedDB !== 'undefined') {
      try {
        this.db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open(IDB_NAME, IDB_VERSION);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_RUNS)) {
              db.createObjectStore(STORE_RUNS, { keyPath: 'runId' });
            }
            if (!db.objectStoreNames.contains(STORE_REPLAYS)) {
              db.createObjectStore(STORE_REPLAYS, { keyPath: 'replayHash' });
            }
            if (!db.objectStoreNames.contains(STORE_PREFS)) {
              db.createObjectStore(STORE_PREFS, { keyPath: 'key' });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
        });
        this.backend = 'indexeddb';
        return { backend: 'indexeddb', error: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.fallbackToLocalStorage(`IndexedDB unavailable (${msg}); using fallback`);
      }
    }
    return this.fallbackToLocalStorage(null);
  }

  private fallbackToLocalStorage(note: string | null): {
    backend: 'localstorage' | 'memory';
    error: string | null;
  } {
    if (typeof localStorage !== 'undefined') {
      try {
        const probeKey = '__forge_arena_probe__';
        localStorage.setItem(probeKey, '1');
        localStorage.removeItem(probeKey);
        this.backend = 'localstorage';
        return { backend: 'localstorage', error: note };
      } catch {
        this.backend = 'memory';
        return { backend: 'memory', error: note ?? 'localStorage unavailable; using in-memory store' };
      }
    }
    this.backend = 'memory';
    return { backend: 'memory', error: note };
  }

  async load(): Promise<PersistedSnapshot> {
    if (this.backend === 'indexeddb' && this.db) {
      const [runs, replayList, qualityRec] = await Promise.all([
        this.idbGetAll<StoredRunRecord>(STORE_RUNS),
        this.idbGetAll<StoredReplayRecord>(STORE_REPLAYS),
        this.idbGet<{ key: string; value: QualityPreset }>(STORE_PREFS, 'qualityPreset'),
      ]);
      const replays: Record<string, StoredReplayRecord> = {};
      for (const rep of replayList) {
        replays[rep.replayHash] = rep;
      }
      return {
        qualityPreset: qualityRec?.value,
        runs,
        replays,
      };
    }

    if (this.backend === 'localstorage' && typeof localStorage !== 'undefined') {
      try {
        const raw = localStorage.getItem(LS_FALLBACK_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PersistedSnapshot>;
          return {
            qualityPreset: parsed.qualityPreset,
            runs: Array.isArray(parsed.runs) ? parsed.runs : [],
            replays: parsed.replays && typeof parsed.replays === 'object' ? parsed.replays : {},
          };
        }
      } catch {
        // Ignore corrupted fallback JSON
      }
    }

    return this.memorySnapshot;
  }

  async saveRun(run: StoredRunRecord): Promise<void> {
    if (this.backend === 'indexeddb' && this.db) {
      await this.idbPut(STORE_RUNS, run);
      return;
    }
    const existing = this.memorySnapshot.runs.filter((r) => r.runId !== run.runId);
    this.memorySnapshot = {
      ...this.memorySnapshot,
      runs: [...existing, run],
    };
    this.flushFallback();
  }

  async deleteRun(runId: string): Promise<void> {
    if (this.backend === 'indexeddb' && this.db) {
      await this.idbDelete(STORE_RUNS, runId);
      return;
    }
    this.memorySnapshot = {
      ...this.memorySnapshot,
      runs: this.memorySnapshot.runs.filter((r) => r.runId !== runId),
    };
    this.flushFallback();
  }

  async saveReplay(replay: StoredReplayRecord): Promise<void> {
    if (this.backend === 'indexeddb' && this.db) {
      await this.idbPut(STORE_REPLAYS, replay);
      return;
    }
    this.memorySnapshot = {
      ...this.memorySnapshot,
      replays: {
        ...this.memorySnapshot.replays,
        [replay.replayHash]: replay,
      },
    };
    this.flushFallback();
  }

  async saveQualityPreset(preset: QualityPreset): Promise<void> {
    if (this.backend === 'indexeddb' && this.db) {
      await this.idbPut(STORE_PREFS, { key: 'qualityPreset', value: preset });
      return;
    }
    this.memorySnapshot = {
      ...this.memorySnapshot,
      qualityPreset: preset,
    };
    this.flushFallback();
  }

  private flushFallback(): void {
    if (this.backend === 'localstorage' && typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(this.memorySnapshot));
      } catch {
        // Quota exceeded: stay in-memory safely
      }
    }
  }

  private idbGetAll<T>(storeName: string): Promise<T[]> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        resolve([]);
        return;
      }
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve((req.result as T[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error(`IDB getAll failed on ${storeName}`));
    });
  }

  private idbGet<T>(storeName: string, key: string): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        resolve(undefined);
        return;
      }
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error ?? new Error(`IDB get failed on ${storeName}`));
    });
  }

  private idbPut(storeName: string, value: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        resolve();
        return;
      }
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB put failed on ${storeName}`));
    });
  }

  private idbDelete(storeName: string, key: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.db) {
        resolve();
        return;
      }
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB delete failed on ${storeName}`));
    });
  }
}

// ============================================================================
// Reactive AppStore
// ============================================================================

export type AppStoreListener = (state: AppState) => void;

export interface AppStoreInitOptions {
  readonly initialRoute?: AppRoute;
  readonly activeRulesetHash: string;
  readonly activeCatalogHash: string;
  readonly activeEngineHash: string;
  readonly activeSimCoreHash: string;
}

const EMPTY_MACHINE_STATE: CurrentMachineState = {
  rawJson: '',
  parsedMachine: null,
  normalizedMachine: null,
  hashes: null,
  validationOk: false,
  validationSummary: null,
  diagnostics: [],
  sourceLabel: '未読込',
};

export class AppStore {
  private state: AppState;
  private readonly listeners = new Set<AppStoreListener>();
  private readonly persistence = new LocalPersistenceAdapter();

  constructor(options: AppStoreInitOptions) {
    this.state = {
      activeRoute: options.initialRoute ?? 'home',
      qualityPreset: 'standard',
      currentMachine: EMPTY_MACHINE_STATE,
      runs: [],
      replays: {},
      selectedRunId: null,
      activeRulesetHash: options.activeRulesetHash,
      activeCatalogHash: options.activeCatalogHash,
      activeEngineHash: options.activeEngineHash,
      activeSimCoreHash: options.activeSimCoreHash,
      persistenceBackend: 'memory',
      lastPersistenceError: null,
    };
  }

  getState(): AppState {
    return this.state;
  }

  subscribe(listener: AppStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(updater: (prev: AppState) => AppState): void {
    this.state = updater(this.state);
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  async hydrate(): Promise<void> {
    const initRes = await this.persistence.init();
    try {
      const loaded = await this.persistence.load();
      const sortedRuns = [...loaded.runs].sort((a, b) =>
        b.createdAtIso.localeCompare(a.createdAtIso),
      );
      this.setState((prev) => ({
        ...prev,
        qualityPreset: loaded.qualityPreset ?? prev.qualityPreset,
        runs: sortedRuns,
        replays: loaded.replays,
        selectedRunId: prev.selectedRunId ?? sortedRuns[0]?.runId ?? null,
        persistenceBackend: initRes.backend,
        lastPersistenceError: initRes.error,
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState((prev) => ({
        ...prev,
        persistenceBackend: initRes.backend,
        lastPersistenceError: msg,
      }));
    }
  }

  setRoute(route: AppRoute): void {
    if (this.state.activeRoute === route) return;
    this.setState((prev) => ({ ...prev, activeRoute: route }));
  }

  setQualityPreset(preset: QualityPreset): void {
    if (this.state.qualityPreset === preset) return;
    this.setState((prev) => ({ ...prev, qualityPreset: preset }));
    void this.persistence.saveQualityPreset(preset).catch((err) => {
      this.recordPersistenceError(err);
    });
  }

  setCurrentMachine(machine: CurrentMachineState): void {
    this.setState((prev) => ({ ...prev, currentMachine: machine }));
  }

  selectRun(runId: string | null): void {
    this.setState((prev) => ({ ...prev, selectedRunId: runId }));
  }

  addRun(run: StoredRunRecord): void {
    // Enforce verified: false invariant on wire record (Section 9.1)
    const safeRun: StoredRunRecord = { ...run, verified: false };
    this.setState((prev) => {
      const filtered = prev.runs.filter((r) => r.runId !== safeRun.runId);
      return {
        ...prev,
        runs: [safeRun, ...filtered],
        selectedRunId: safeRun.runId,
      };
    });
    void this.persistence.saveRun(safeRun).catch((err) => {
      this.recordPersistenceError(err);
    });
  }

  removeRun(runId: string): void {
    this.setState((prev) => {
      const nextRuns = prev.runs.filter((r) => r.runId !== runId);
      const nextSelected =
        prev.selectedRunId === runId ? (nextRuns[0]?.runId ?? null) : prev.selectedRunId;
      return {
        ...prev,
        runs: nextRuns,
        selectedRunId: nextSelected,
      };
    });
    void this.persistence.deleteRun(runId).catch((err) => {
      this.recordPersistenceError(err);
    });
  }

  saveReplay(replay: StoredReplayRecord): void {
    this.setState((prev) => ({
      ...prev,
      replays: {
        ...prev.replays,
        [replay.replayHash]: replay,
      },
    }));
    void this.persistence.saveReplay(replay).catch((err) => {
      this.recordPersistenceError(err);
    });
  }

  /**
   * Marks a run as locally recalculated in the host browser (Section 8.4).
   * This is the ONLY way `verificationStatus` transitions to `'host_browser_recalculated'`.
   */
  markRunRecalculated(runId: string): void {
    const nowIso = new Date().toISOString();
    let updatedRun: StoredRunRecord | null = null;
    this.setState((prev) => ({
      ...prev,
      runs: prev.runs.map((r) => {
        if (r.runId !== runId) return r;
        updatedRun = {
          ...r,
          verified: false,
          verificationStatus: 'host_browser_recalculated',
          recalculatedAtIso: nowIso,
        };
        return updatedRun;
      }),
    }));
    if (updatedRun) {
      void this.persistence.saveRun(updatedRun).catch((err) => {
        this.recordPersistenceError(err);
      });
    }
  }

  /**
   * Imports one or more result records from external JSON.
   * NEVER trusts incoming `verified: true` or `verificationStatus: 'host_browser_recalculated'` (Section 8.4 & CF14).
   */
  importRunsFromJson(jsonText: string): {
    importedCount: number;
    rejectedCount: number;
    untrustedVerifiedStripped: number;
    error: string | null;
  } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      return {
        importedCount: 0,
        rejectedCount: 0,
        untrustedVerifiedStripped: 0,
        error: `JSON構文エラー: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let items: unknown[];
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as Record<string, unknown>).runs)
    ) {
      items = (parsed as Record<string, unknown>).runs as unknown[];
    } else if (parsed && typeof parsed === 'object') {
      items = [parsed];
    } else {
      return {
        importedCount: 0,
        rejectedCount: 1,
        untrustedVerifiedStripped: 0,
        error: '結果JSONまたはランキング配列の形式が不正です。',
      };
    }

    let importedCount = 0;
    let rejectedCount = 0;
    let untrustedVerifiedStripped = 0;

    for (const item of items) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (
          rec.verified === true ||
          rec.verificationStatus === 'host_browser_recalculated'
        ) {
          untrustedVerifiedStripped += 1;
        }
      }
      const sanitized = sanitizeImportedRunRecord(item);
      if (sanitized) {
        this.addRun(sanitized);
        importedCount += 1;
      } else {
        rejectedCount += 1;
      }
    }

    return {
      importedCount,
      rejectedCount,
      untrustedVerifiedStripped,
      error: null,
    };
  }

  /**
   * Exports local runs (optionally filtered) as portable JSON.
   * Always writes `verified: false` and `verificationStatus: 'unrecalculated'` in export
   * so third-party browsers never treat exported files as authenticated (Section 8.4).
   */
  exportRankingBundleJson(runsToExport?: readonly StoredRunRecord[]): string {
    const list = runsToExport ?? this.state.runs;
    return JSON.stringify(
      {
        exportVersion: '1.2',
        exportedAtIso: new Date().toISOString(),
        notice:
          'ローカルブラウザ出力（署名なし）。他ブラウザへimport時は常に「未再計算」として扱われます。',
        runs: list.map((r) => ({
          ...r,
          verified: false,
          verificationStatus: 'unrecalculated' as const,
          recalculatedAtIso: null,
        })),
      },
      null,
      2,
    );
  }

  private recordPersistenceError(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.setState((prev) => ({ ...prev, lastPersistenceError: msg }));
  }
}

export function createAppStore(options: AppStoreInitOptions): AppStore {
  return new AppStore(options);
}
