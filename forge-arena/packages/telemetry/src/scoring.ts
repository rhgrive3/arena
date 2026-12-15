/**
 * FORGE ARENA — Deterministic Competition Scoring & Reference Calibration
 * (Design Spec v1.3 Sections 8.3, 9.1, CF04)
 *
 * Pure deterministic logic: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import { normalizeZero, sha256Hex } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';
import {
  ANOMALOUS_REASONS,
  NORMAL_COMPETITION_REASONS,
  type ScoreBreakdown,
  type ScoringConfig,
  type TerminationReason,
} from './types';

/**
 * Progress ceiling for non-finished runs so that DNF progressPoints = 40 * P < 40,
 * strictly below any finished run with finite time and energy.
 */
export const NON_FINISHED_PROGRESS_CAP = 1 - 1e-9;

/**
 * Initial provisional scoring constants (Spec Section 8.3).
 * Fixed across all 5 competition courses; calibrated flag remains false until
 * P3 calibration fixtures lock final T_ref / E_ref.
 */
export const PROVISIONAL_SCORING_CONFIG_V1: ScoringConfig = {
  version: '1.3-provisional',
  tRefS: 6,
  eRefJ: 3500,
  cMaxCr: 1000,
  progressWeight: 40,
  speedWeight: 30,
  energyWeight: 20,
  costWeight: 10,
  calibrated: false,
} as const;

export interface CompetitionScoreInput {
  readonly reason: TerminationReason;
  readonly progress: number;
  readonly ticks: number;
  readonly dtNumerator?: 1;
  readonly dtDenominator?: 120;
  readonly energyJ: number;
  readonly costCr: number;
  readonly isLab?: boolean;
}

export interface CalibrationSample {
  readonly timeS: number;
  readonly energyJ: number;
  readonly costCr: number;
  readonly finished: boolean;
}

export interface CalibrationOptions {
  readonly cMaxCr?: number;
  readonly version?: string;
}

export interface ScoringCalibrationResult {
  readonly finishedSampleCount: number;
  readonly totalSampleCount: number;
  readonly medianTimeS: number | null;
  readonly medianEnergyJ: number | null;
  readonly tRefS: number;
  readonly eRefJ: number;
  readonly cMaxCr: number;
  readonly time20PctGainPoints: number;
  readonly energy20PctGainPoints: number;
  readonly minFinishedScore: number | null;
  readonly maxFinishedScore: number | null;
  readonly scoreSpreadPoints: number;
  readonly timeSensitivityPassed: boolean;
  readonly energySensitivityPassed: boolean;
  readonly scoreSpreadPassed: boolean;
  readonly meetsAllCriteria: boolean;
  readonly config: ScoringConfig;
  readonly configHash: string;
}

const ANOMALOUS_REASON_SET: ReadonlySet<TerminationReason> = new Set(ANOMALOUS_REASONS);
const NORMAL_REASON_SET: ReadonlySet<TerminationReason> = new Set(NORMAL_COMPETITION_REASONS);

/**
 * Returns true if the termination reason is anomalous and must yield score = null.
 */
export function isAnomalousReason(reason: TerminationReason): boolean {
  return ANOMALOUS_REASON_SET.has(reason);
}

/**
 * Returns true if the termination reason is a normal competition outcome.
 */
export function isNormalCompetitionReason(reason: TerminationReason): boolean {
  return NORMAL_REASON_SET.has(reason);
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}

function assertValidScoringConfig(config: ScoringConfig): void {
  if (typeof config.version !== 'string' || config.version.length === 0) {
    throw new RangeError('ScoringConfig.version must be a non-empty string');
  }
  if (!Number.isFinite(config.tRefS) || config.tRefS <= 0) {
    throw new RangeError(`ScoringConfig.tRefS must be a finite positive number, got ${String(config.tRefS)}`);
  }
  if (!Number.isFinite(config.eRefJ) || config.eRefJ <= 0) {
    throw new RangeError(`ScoringConfig.eRefJ must be a finite positive number, got ${String(config.eRefJ)}`);
  }
  if (!Number.isFinite(config.cMaxCr) || config.cMaxCr <= 0) {
    throw new RangeError(`ScoringConfig.cMaxCr must be a finite positive number, got ${String(config.cMaxCr)}`);
  }
  if (
    config.progressWeight !== 40 ||
    config.speedWeight !== 30 ||
    config.energyWeight !== 20 ||
    config.costWeight !== 10
  ) {
    throw new RangeError('ScoringConfig weights must be fixed at 40/30/20/10');
  }
  if (typeof config.calibrated !== 'boolean') {
    throw new RangeError('ScoringConfig.calibrated must be a boolean');
  }
}

/**
 * Computes the SHA-256 hash of the RFC 8785 JCS canonical serialization of a ScoringConfig.
 */
export function computeScoringConfigHash(config: ScoringConfig): string {
  assertValidScoringConfig(config);
  return sha256Hex(serializeJcs(config));
}

/**
 * Computes the deterministic competition score breakdown from integer-tick simulation metrics.
 *
 * Returns `null` for LAB courses (`isLab === true`) or anomalous termination reasons
 * (`INVALID_DESIGN`, `SIM_NUMERICAL_FAILURE`, `VM_ERROR`, `HOST_ABORT`).
 */
export function computeCompetitionScore(
  input: CompetitionScoreInput,
  config: ScoringConfig = PROVISIONAL_SCORING_CONFIG_V1,
): ScoreBreakdown | null {
  assertValidScoringConfig(config);

  if (input.isLab === true) {
    return null;
  }

  if (isAnomalousReason(input.reason)) {
    return null;
  }

  if (!isNormalCompetitionReason(input.reason)) {
    throw new RangeError(`Unknown TerminationReason: ${String(input.reason)}`);
  }

  const dtNumerator = input.dtNumerator ?? 1;
  const dtDenominator = input.dtDenominator ?? 120;
  if (dtNumerator !== 1 || dtDenominator !== 120) {
    throw new RangeError(
      `Invalid fixed timestep ratio: ${String(dtNumerator)}/${String(dtDenominator)} (expected 1/120)`,
    );
  }

  if (!Number.isInteger(input.ticks) || input.ticks < 0) {
    throw new RangeError(`ticks must be a finite non-negative integer, got ${String(input.ticks)}`);
  }
  if (!Number.isFinite(input.energyJ) || input.energyJ < 0) {
    throw new RangeError(`energyJ must be a finite non-negative number, got ${String(input.energyJ)}`);
  }
  if (!Number.isFinite(input.costCr) || input.costCr < 0) {
    throw new RangeError(`costCr must be a finite non-negative number, got ${String(input.costCr)}`);
  }
  if (!Number.isFinite(input.progress) || input.progress < 0 || input.progress > 1) {
    throw new RangeError(`progress must be finite and within [0, 1], got ${String(input.progress)}`);
  }

  // Pure integer-tick elapsed time in seconds (zero wall-clock dependency).
  const timeS = (input.ticks * dtNumerator) / dtDenominator;
  const finishedFlag = input.reason === 'FINISHED' ? 1 : 0;
  const effectiveProgress =
    finishedFlag === 1 ? 1 : Math.min(Math.max(input.progress, 0), NON_FINISHED_PROGRESS_CAP);

  const progressPoints = normalizeZero(config.progressWeight * effectiveProgress);
  const speedPoints = normalizeZero(
    (finishedFlag * config.speedWeight * config.tRefS) / (config.tRefS + timeS),
  );
  const energyPoints = normalizeZero(
    (finishedFlag * config.energyWeight * config.eRefJ) / (config.eRefJ + input.energyJ),
  );
  const costPoints = normalizeZero(
    finishedFlag * config.costWeight * (1 - input.costCr / config.cMaxCr),
  );
  const rawTotal = progressPoints + speedPoints + energyPoints + costPoints;
  const score = normalizeZero(clamp(rawTotal, 0, 100));

  return {
    progressPoints,
    speedPoints,
    energyPoints,
    costPoints,
    score,
  };
}

function computeMedian(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const count = sorted.length;
  const mid = count >>> 1;
  if (count % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function computeFinishedSampleScore(
  timeS: number,
  energyJ: number,
  costCr: number,
  config: ScoringConfig,
): number {
  const progressPoints = config.progressWeight;
  const speedPoints = (config.speedWeight * config.tRefS) / (config.tRefS + timeS);
  const energyPoints = (config.energyWeight * config.eRefJ) / (config.eRefJ + energyJ);
  const costPoints = config.costWeight * (1 - costCr / config.cMaxCr);
  return normalizeZero(clamp(progressPoints + speedPoints + energyPoints + costPoints, 0, 100));
}

/**
 * Spec Section 8.3 scoring reference calibration helper.
 *
 * Computes median finished T rounded to 1s (min 1s) and median finished E rounded
 * to 100J (min 100J), then evaluates sensitivity criteria:
 * - 20% time improvement near median >= 1pt
 * - 20% energy improvement near median >= 1pt
 * - score spread across finished samples >= 5pt
 */
export function calibrateScoringReferences(
  samples: readonly CalibrationSample[],
  options?: CalibrationOptions,
): ScoringCalibrationResult {
  const cMaxCr = options?.cMaxCr ?? PROVISIONAL_SCORING_CONFIG_V1.cMaxCr;
  if (!Number.isFinite(cMaxCr) || cMaxCr <= 0) {
    throw new RangeError(`cMaxCr must be a finite positive number, got ${String(cMaxCr)}`);
  }

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (!Number.isFinite(sample.timeS) || sample.timeS < 0) {
      throw new RangeError(`samples[${i}].timeS must be finite and non-negative`);
    }
    if (!Number.isFinite(sample.energyJ) || sample.energyJ < 0) {
      throw new RangeError(`samples[${i}].energyJ must be finite and non-negative`);
    }
    if (!Number.isFinite(sample.costCr) || sample.costCr < 0) {
      throw new RangeError(`samples[${i}].costCr must be finite and non-negative`);
    }
  }

  const finishedSamples = samples.filter((s) => s.finished);
  if (finishedSamples.length === 0) {
    const fallbackConfig: ScoringConfig = {
      version: options?.version ?? PROVISIONAL_SCORING_CONFIG_V1.version,
      tRefS: PROVISIONAL_SCORING_CONFIG_V1.tRefS,
      eRefJ: PROVISIONAL_SCORING_CONFIG_V1.eRefJ,
      cMaxCr,
      progressWeight: 40,
      speedWeight: 30,
      energyWeight: 20,
      costWeight: 10,
      calibrated: false,
    };
    return {
      finishedSampleCount: 0,
      totalSampleCount: samples.length,
      medianTimeS: null,
      medianEnergyJ: null,
      tRefS: fallbackConfig.tRefS,
      eRefJ: fallbackConfig.eRefJ,
      cMaxCr,
      time20PctGainPoints: 0,
      energy20PctGainPoints: 0,
      minFinishedScore: null,
      maxFinishedScore: null,
      scoreSpreadPoints: 0,
      timeSensitivityPassed: false,
      energySensitivityPassed: false,
      scoreSpreadPassed: false,
      meetsAllCriteria: false,
      config: fallbackConfig,
      configHash: computeScoringConfigHash(fallbackConfig),
    };
  }

  const medianTimeS = normalizeZero(computeMedian(finishedSamples.map((s) => s.timeS)));
  const medianEnergyJ = normalizeZero(computeMedian(finishedSamples.map((s) => s.energyJ)));

  const tRefS = Math.max(1, Math.round(medianTimeS));
  const eRefJ = Math.max(100, Math.round(medianEnergyJ / 100) * 100);

  const time20PctGainPoints = normalizeZero(
    (30 * tRefS) / (tRefS + 0.8 * medianTimeS) - (30 * tRefS) / (tRefS + medianTimeS),
  );
  const energy20PctGainPoints = normalizeZero(
    (20 * eRefJ) / (eRefJ + 0.8 * medianEnergyJ) - (20 * eRefJ) / (eRefJ + medianEnergyJ),
  );

  const provisionalCandidate: ScoringConfig = {
    version: options?.version ?? '1.3-calibrated',
    tRefS,
    eRefJ,
    cMaxCr,
    progressWeight: 40,
    speedWeight: 30,
    energyWeight: 20,
    costWeight: 10,
    calibrated: false,
  };

  let minFinishedScore = Number.POSITIVE_INFINITY;
  let maxFinishedScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < finishedSamples.length; i++) {
    const s = finishedSamples[i]!;
    const score = computeFinishedSampleScore(s.timeS, s.energyJ, s.costCr, provisionalCandidate);
    if (score < minFinishedScore) {
      minFinishedScore = score;
    }
    if (score > maxFinishedScore) {
      maxFinishedScore = score;
    }
  }

  const scoreSpreadPoints = normalizeZero(maxFinishedScore - minFinishedScore);
  const timeSensitivityPassed = time20PctGainPoints >= 1;
  const energySensitivityPassed = energy20PctGainPoints >= 1;
  const scoreSpreadPassed = finishedSamples.length >= 2 && scoreSpreadPoints >= 5;
  const meetsAllCriteria = timeSensitivityPassed && energySensitivityPassed && scoreSpreadPassed;

  const config: ScoringConfig = {
    ...provisionalCandidate,
    calibrated: meetsAllCriteria,
  };

  return {
    finishedSampleCount: finishedSamples.length,
    totalSampleCount: samples.length,
    medianTimeS,
    medianEnergyJ,
    tRefS,
    eRefJ,
    cMaxCr,
    time20PctGainPoints,
    energy20PctGainPoints,
    minFinishedScore,
    maxFinishedScore,
    scoreSpreadPoints,
    timeSensitivityPassed,
    energySensitivityPassed,
    scoreSpreadPassed,
    meetsAllCriteria,
    config,
    configHash: computeScoringConfigHash(config),
  };
}
