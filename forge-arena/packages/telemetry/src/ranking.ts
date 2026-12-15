/**
 * FORGE ARENA — Lexicographic Tournament Ranking & Hold-State Evaluation
 * (Design Spec v1.3 Section 8.3, CF04, CF09)
 *
 * Pure deterministic logic: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import { normalizeZero } from '@forge-arena/math';
import { compareUtf16CodeUnits } from '@forge-arena/protocol';
import { isAnomalousReason, isNormalCompetitionReason } from './scoring';
import type { RunResult } from './types';

type RankingInput = Pick<RunResult, 'rulesetHash'|'courseHash'|'reason'|'score'|'progress'|'energyJ'|'ticks'|'dtNumerator'|'dtDenominator'>;

export type HoldReason =
  | 'RULESET_MISMATCH'
  | 'MISSING_COURSE'
  | 'DUPLICATE_COURSE_RESULT'
  | 'UNEXPECTED_COURSE'
  | 'ANOMALOUS_RESULT'
  | 'NULL_SCORE'
  | 'INVALID_METRICS';

export interface EvaluatedRankedEntry {
  readonly status: 'RANKED';
  readonly entryId: string;
  readonly rulesetHash: string;
  readonly courseCount: number;
  readonly finishedCount: number;
  readonly allFinished: boolean;
  /** Exact unrounded f64 arithmetic mean of scores across all expected courses. */
  readonly meanScore: number;
  /** Exact unrounded f64 arithmetic mean of progress across all expected courses. */
  readonly meanProgress: number;
  /** Sum of integer-tick run times (ticks / 120) if allFinished, otherwise 0. */
  readonly totalTimeS: number;
  /** Sum of energy consumption (J) if allFinished, otherwise 0. */
  readonly totalEnergyJ: number;
}

export interface HeldEntry {
  readonly status: 'HELD';
  readonly entryId: string;
  readonly expectedRulesetHash: string;
  readonly holdReasons: readonly HoldReason[];
  readonly missingCourseHashes: readonly string[];
  readonly anomalousCourseHashes: readonly string[];
  readonly mismatchedRulesetCourseHashes: readonly string[];
  readonly unexpectedCourseHashes: readonly string[];
  readonly duplicateCourseHashes: readonly string[];
}

export type TournamentEntryEvaluation = EvaluatedRankedEntry | HeldEntry;

export interface RankedEntry extends EvaluatedRankedEntry {
  /** Standard competition rank (1, 1, 3, ...). */
  readonly rank: number;
}

export interface TournamentRankingResult {
  readonly ranked: readonly RankedEntry[];
  readonly held: readonly HeldEntry[];
}

export interface ComparableTournamentMetrics {
  readonly finishedCount: number;
  readonly allFinished: boolean;
  readonly meanScore: number;
  readonly meanProgress: number;
  readonly totalTimeS: number;
  readonly totalEnergyJ: number;
}

function addUniqueReason(reasons: HoldReason[], reason: HoldReason): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason);
  }
}

/**
 * Evaluates a single tournament submission across the expected course set and ruleset.
 *
 * Enforces Spec 8.3 & CF09:
 * - Never mixes results from different rulesetHashes.
 * - Any missing course, anomalous reason, or null score places the entry into `'HELD'`
 *   (excluded from ranking; never averaged as 0).
 * - Computes exact unrounded f64 ranking keys in canonical expectedCourseHashes order.
 */
export function evaluateTournamentEntry(
  entryId: string,
  expectedCourseHashes: readonly string[],
  expectedRulesetHash: string,
  results: readonly RankingInput[],
): TournamentEntryEvaluation {
  if (typeof entryId !== 'string' || entryId.length === 0) {
    throw new RangeError('entryId must be a non-empty string');
  }
  if (typeof expectedRulesetHash !== 'string' || expectedRulesetHash.length === 0) {
    throw new RangeError('expectedRulesetHash must be a non-empty string');
  }
  if (expectedCourseHashes.length === 0) {
    throw new RangeError('expectedCourseHashes must be non-empty');
  }

  const expectedSet = new Set<string>();
  for (let i = 0; i < expectedCourseHashes.length; i++) {
    const hash = expectedCourseHashes[i]!;
    if (typeof hash !== 'string' || hash.length === 0) {
      throw new RangeError(`expectedCourseHashes[${i}] must be a non-empty string`);
    }
    if (expectedSet.has(hash)) {
      throw new RangeError(`Duplicate courseHash in expectedCourseHashes: ${hash}`);
    }
    expectedSet.add(hash);
  }

  const holdReasons: HoldReason[] = [];
  const anomalousCourseHashes: string[] = [];
  const mismatchedRulesetCourseHashes: string[] = [];
  const unexpectedCourseHashes: string[] = [];
  const duplicateCourseHashes: string[] = [];
  const byCourse = new Map<string, RankingInput>();

  for (let i = 0; i < results.length; i++) {
    const res = results[i]!;

    if (res.rulesetHash !== expectedRulesetHash) {
      addUniqueReason(holdReasons, 'RULESET_MISMATCH');
      mismatchedRulesetCourseHashes.push(res.courseHash);
    }

    if (!expectedSet.has(res.courseHash)) {
      addUniqueReason(holdReasons, 'UNEXPECTED_COURSE');
      unexpectedCourseHashes.push(res.courseHash);
      continue;
    }

    if (byCourse.has(res.courseHash)) {
      addUniqueReason(holdReasons, 'DUPLICATE_COURSE_RESULT');
      duplicateCourseHashes.push(res.courseHash);
      continue;
    }

    byCourse.set(res.courseHash, res);

    if (isAnomalousReason(res.reason) || !isNormalCompetitionReason(res.reason)) {
      addUniqueReason(holdReasons, 'ANOMALOUS_RESULT');
      anomalousCourseHashes.push(res.courseHash);
    }

    if (res.score === null) {
      addUniqueReason(holdReasons, 'NULL_SCORE');
    } else if (
      !Number.isFinite(res.score) ||
      !Number.isFinite(res.progress) ||
      !Number.isFinite(res.energyJ) ||
      !Number.isInteger(res.ticks) ||
      res.ticks < 0 ||
      res.dtNumerator !== 1 ||
      res.dtDenominator !== 120 ||
      res.score < 0 ||
      res.score > 100 ||
      res.progress < 0 ||
      res.progress > 1 ||
      res.energyJ < 0 ||
      (res.reason === 'FINISHED' && (res.progress !== 1 || res.score < 40)) ||
      (res.reason !== 'FINISHED' && res.score >= 40)
    ) {
      addUniqueReason(holdReasons, 'INVALID_METRICS');
    }
  }

  const missingCourseHashes: string[] = [];
  for (let i = 0; i < expectedCourseHashes.length; i++) {
    const hash = expectedCourseHashes[i]!;
    if (!byCourse.has(hash)) {
      missingCourseHashes.push(hash);
    }
  }
  if (missingCourseHashes.length > 0) {
    addUniqueReason(holdReasons, 'MISSING_COURSE');
  }

  if (holdReasons.length > 0) {
    return {
      status: 'HELD',
      entryId,
      expectedRulesetHash,
      holdReasons,
      missingCourseHashes,
      anomalousCourseHashes,
      mismatchedRulesetCourseHashes,
      unexpectedCourseHashes,
      duplicateCourseHashes,
    };
  }

  const courseCount = expectedCourseHashes.length;
  let finishedCount = 0;
  let scoreSum = 0;
  let progressSum = 0;
  let totalTicks = 0;
  let energySum = 0;

  // Iterate in canonical expectedCourseHashes order for deterministic f64 summation.
  for (let i = 0; i < courseCount; i++) {
    const res = byCourse.get(expectedCourseHashes[i]!)!;
    if (res.reason === 'FINISHED') {
      finishedCount++;
    }
    scoreSum += res.score!;
    progressSum += res.progress;
    totalTicks += res.ticks;
    energySum += res.energyJ;
  }

  const allFinished = finishedCount === courseCount;
  const meanScore = normalizeZero(scoreSum / courseCount);
  const meanProgress = normalizeZero(progressSum / courseCount);
  const totalTimeS = allFinished ? normalizeZero(totalTicks / 120) : 0;
  const totalEnergyJ = allFinished ? normalizeZero(energySum) : 0;

  return {
    status: 'RANKED',
    entryId,
    rulesetHash: expectedRulesetHash,
    courseCount,
    finishedCount,
    allFinished,
    meanScore,
    meanProgress,
    totalTimeS,
    totalEnergyJ,
  };
}

function assertComparableMetrics(entry: ComparableTournamentMetrics, label: string): void {
  if (
    !Number.isInteger(entry.finishedCount) ||
    entry.finishedCount < 0 ||
    !Number.isFinite(entry.meanScore) ||
    !Number.isFinite(entry.meanProgress) ||
    !Number.isFinite(entry.totalTimeS) ||
    !Number.isFinite(entry.totalEnergyJ)
  ) {
    throw new RangeError(`Non-finite or invalid ranking metrics on ${label}`);
  }
}

/**
 * Exact lexicographic comparator over unrounded f64 tournament keys (Spec Section 8.3):
 * 1. `finishedCount` DESC
 * 2. `meanScore` DESC
 * 3. `meanProgress` DESC
 * 4. `totalTimeS` ASC (0 if not all finished)
 * 5. `totalEnergyJ` ASC (0 if not all finished)
 *
 * Returns -1 if `a` ranks ahead of `b`, 1 if `b` ranks ahead of `a`, and 0 if tied.
 */
export function compareTournamentEntries(
  a: ComparableTournamentMetrics,
  b: ComparableTournamentMetrics,
): -1 | 0 | 1 {
  assertComparableMetrics(a, 'a');
  assertComparableMetrics(b, 'b');

  if (a.finishedCount !== b.finishedCount) {
    return a.finishedCount > b.finishedCount ? -1 : 1;
  }
  if (a.meanScore !== b.meanScore) {
    return a.meanScore > b.meanScore ? -1 : 1;
  }
  if (a.meanProgress !== b.meanProgress) {
    return a.meanProgress > b.meanProgress ? -1 : 1;
  }

  const aTime = a.allFinished ? a.totalTimeS : 0;
  const bTime = b.allFinished ? b.totalTimeS : 0;
  if (aTime !== bTime) {
    return aTime < bTime ? -1 : 1;
  }

  const aEnergy = a.allFinished ? a.totalEnergyJ : 0;
  const bEnergy = b.allFinished ? b.totalEnergyJ : 0;
  if (aEnergy !== bEnergy) {
    return aEnergy < bEnergy ? -1 : 1;
  }

  return 0;
}

/**
 * Ranks evaluated tournament entries using standard competition tie ranking (1, 1, 3, ...)
 * while separating held entries into `held`.
 *
 * Rejects mixing ranked entries from different rulesetHashes (CF09).
 */
export function rankTournamentEntries(
  entries: readonly TournamentEntryEvaluation[],
): TournamentRankingResult {
  const rankedCandidates: EvaluatedRankedEntry[] = [];
  const held: HeldEntry[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.status === 'HELD') {
      held.push(entry);
    } else {
      rankedCandidates.push(entry);
    }
  }

  if (rankedCandidates.length > 1) {
    const baselineRulesetHash = rankedCandidates[0]!.rulesetHash;
    for (let i = 1; i < rankedCandidates.length; i++) {
      if (rankedCandidates[i]!.rulesetHash !== baselineRulesetHash) {
        throw new RangeError(
          `CF09 violation: cannot mix different rulesetHashes in ranking (${baselineRulesetHash} vs ${rankedCandidates[i]!.rulesetHash})`,
        );
      }
    }
  }

  rankedCandidates.sort((a, b) => {
    const cmp = compareTournamentEntries(a, b);
    if (cmp !== 0) {
      return cmp;
    }
    return compareUtf16CodeUnits(a.entryId, b.entryId);
  });

  const ranked: RankedEntry[] = [];
  for (let i = 0; i < rankedCandidates.length; i++) {
    const current = rankedCandidates[i]!;
    let rank: number;
    if (i === 0) {
      rank = 1;
    } else {
      const prev = ranked[i - 1]!;
      rank = compareTournamentEntries(prev, current) === 0 ? prev.rank : i + 1;
    }
    ranked.push({
      ...current,
      rank,
    });
  }

  return { ranked, held };
}
