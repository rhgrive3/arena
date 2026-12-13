/**
 * FORGE ARENA — Deterministic Competition Course Seed/PRNG Generator
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 8.2, 9, PH28, and CF12.
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import { normalizeZero, sha256Hex } from '@forge-arena/math';
import { createCoursePrng, serializeJcs } from '@forge-arena/protocol';
import type {
  CompetitionCourseId,
  CourseBundle,
  GeneratedCompetitionSet,
  GeneratedCourseParams,
} from './types';

/** Inclusive integer sampling range `[min, max]`. */
export type IntRange = readonly [min: number, max: number];

/** Longitudinal wet-surface override range in meters (`[startSM, endSM]`). */
export interface WetSegmentRange {
  readonly startSM: number;
  readonly endSM: number;
}

/** Per-course parameter generation bounds from Design Spec v1.3 Section 8.2. */
export interface CompetitionCourseSpec {
  readonly courseId: CompetitionCourseId;
  /** Plateau height H at s=10..14m in integer mm. */
  readonly hillHeightMm: IntRange;
  /** Crossbar step height h at s=12.5m in integer mm. */
  readonly stepHeightMm: IntRange;
  /** Box obstacle height scale B in integer percent. */
  readonly boxScalePct: IntRange;
  /** Convex rock obstacle height scale R in integer percent. */
  readonly rockScalePct: IntRange;
  /** Lateral x jitter range in integer mm applied to b1..b4, r1..r3. */
  readonly xJitterMm: IntRange;
  /** Wet terrain material override intervals (grip: s=4..20m, mixed: s=14..20m). */
  readonly wetSegments: readonly WetSegmentRange[];
}

export type JitterObstacleId = 'b1' | 'b2' | 'b3' | 'b4' | 'r1' | 'r2' | 'r3';

/** Canonical table row order for competition course generation (Spec 8.2). */
export const COMPETITION_COURSE_IDS: readonly CompetitionCourseId[] = Object.freeze([
  'hill',
  'step',
  'grip',
  'offset',
  'mixed',
] as const);

/** Canonical obstacle x-jitter sampling order within each course (Spec 8.2). */
export const JITTER_OBSTACLE_IDS: readonly JitterObstacleId[] = Object.freeze([
  'b1',
  'b2',
  'b3',
  'b4',
  'r1',
  'r2',
  'r3',
] as const);

/**
 * Normative 5-course competition generator specification table (Design Spec v1.3 Section 8.2).
 * Row order is normative and defines the exact PRNG draw sequence.
 */
export const COMPETITION_COURSE_SPECS: readonly CompetitionCourseSpec[] = Object.freeze([
  Object.freeze({
    courseId: 'hill',
    hillHeightMm: Object.freeze([2000, 2600] as const),
    stepHeightMm: Object.freeze([50, 80] as const),
    boxScalePct: Object.freeze([70, 100] as const),
    rockScalePct: Object.freeze([70, 100] as const),
    xJitterMm: Object.freeze([-100, 100] as const),
    wetSegments: Object.freeze([]),
  }),
  Object.freeze({
    courseId: 'step',
    hillHeightMm: Object.freeze([1000, 1600] as const),
    stepHeightMm: Object.freeze([100, 160] as const),
    boxScalePct: Object.freeze([100, 130] as const),
    rockScalePct: Object.freeze([100, 130] as const),
    xJitterMm: Object.freeze([-100, 100] as const),
    wetSegments: Object.freeze([]),
  }),
  Object.freeze({
    courseId: 'grip',
    hillHeightMm: Object.freeze([1000, 1600] as const),
    stepHeightMm: Object.freeze([50, 80] as const),
    boxScalePct: Object.freeze([70, 100] as const),
    rockScalePct: Object.freeze([70, 100] as const),
    xJitterMm: Object.freeze([-100, 100] as const),
    wetSegments: Object.freeze([Object.freeze({ startSM: 4, endSM: 20 })]),
  }),
  Object.freeze({
    courseId: 'offset',
    hillHeightMm: Object.freeze([1400, 2000] as const),
    stepHeightMm: Object.freeze([70, 100] as const),
    boxScalePct: Object.freeze([100, 150] as const),
    rockScalePct: Object.freeze([90, 120] as const),
    xJitterMm: Object.freeze([-200, 200] as const),
    wetSegments: Object.freeze([]),
  }),
  Object.freeze({
    courseId: 'mixed',
    hillHeightMm: Object.freeze([1600, 2400] as const),
    stepHeightMm: Object.freeze([80, 130] as const),
    boxScalePct: Object.freeze([100, 140] as const),
    rockScalePct: Object.freeze([100, 140] as const),
    xJitterMm: Object.freeze([-150, 150] as const),
    wetSegments: Object.freeze([Object.freeze({ startSM: 14, endSM: 20 })]),
  }),
]);

/**
 * Typed error raised when a fixed course execution receives a `seed` argument (Spec Section 9 & CF12).
 */
export class FixedCourseSeedError extends Error {
  readonly code = 'FIXED_COURSE_SEED_FORBIDDEN' as const;
  readonly courseId: string | undefined;

  constructor(message: string, courseId?: string) {
    super(message);
    this.name = 'FixedCourseSeedError';
    this.courseId = courseId;
  }
}

/**
 * Exact integer percentage scaling `(baseMm * pct) / 100` rounded half-away-from-zero to integer mm.
 * Uses BigInt arithmetic so there is zero floating-point rounding drift.
 */
export function scaleMmHalfAwayFromZero(baseMm: number, pct: number): number {
  if (!Number.isSafeInteger(baseMm)) {
    throw new RangeError(`scaleMmHalfAwayFromZero requires safe integer baseMm, got: ${String(baseMm)}`);
  }
  if (!Number.isSafeInteger(pct)) {
    throw new RangeError(`scaleMmHalfAwayFromZero requires safe integer pct, got: ${String(pct)}`);
  }
  const product = BigInt(baseMm) * BigInt(pct);
  const negative = product < 0n;
  const absProduct = negative ? -product : product;
  const roundedAbs = (absProduct + 50n) / 100n;
  const signed = negative ? -roundedAbs : roundedAbs;
  const result = Number(signed);
  if (!Number.isSafeInteger(result)) {
    throw new RangeError(`scaleMmHalfAwayFromZero result exceeds safe integer range: ${signed.toString()}`);
  }
  return normalizeZero(result);
}

/**
 * CF12 / Section 9 guard: fixed courses MUST NOT accept a `seed` argument.
 * Throws `FixedCourseSeedError` whenever `input.seed !== undefined && input.seed !== null`.
 */
export function assertFixedCourseHasNoSeed(input: { courseId?: string; seed?: unknown }): void {
  if (input.seed !== undefined && input.seed !== null) {
    const label = input.courseId !== undefined ? `Fixed course "${input.courseId}"` : 'Fixed course';
    throw new FixedCourseSeedError(
      `${label} must not receive a seed argument (received: ${String(input.seed)})`,
      input.courseId,
    );
  }
}

/**
 * Sample all 5 competition course parameter sets deterministically from a non-zero u32 `seed`.
 *
 * Strictly follows Design Spec v1.3 Section 8.2 draw order:
 * - Table row order: `hill`, `step`, `grip`, `offset`, `mixed`
 * - Per row: `nextInt` once for `H`, `step h`, `B`, `R`, then once each for
 *   `b1`, `b2`, `b3`, `b4`, `r1`, `r2`, `r3` x jitter (11 draws/course, 55 total).
 */
export function sampleCompetitionCourseParams(seed: number): readonly GeneratedCourseParams[] {
  const prng = createCoursePrng(seed);
  const result: GeneratedCourseParams[] = [];

  for (let i = 0; i < COMPETITION_COURSE_SPECS.length; i++) {
    const spec = COMPETITION_COURSE_SPECS[i]!;
    const hillHeightMm = normalizeZero(prng.nextInt(spec.hillHeightMm[0], spec.hillHeightMm[1]));
    const stepHeightMm = normalizeZero(prng.nextInt(spec.stepHeightMm[0], spec.stepHeightMm[1]));
    const boxScalePct = normalizeZero(prng.nextInt(spec.boxScalePct[0], spec.boxScalePct[1]));
    const rockScalePct = normalizeZero(prng.nextInt(spec.rockScalePct[0], spec.rockScalePct[1]));

    const b1 = normalizeZero(prng.nextInt(spec.xJitterMm[0], spec.xJitterMm[1]));
    const b2 = normalizeZero(prng.nextInt(spec.xJitterMm[0], spec.xJitterMm[1]));
    const b3 = normalizeZero(prng.nextInt(spec.xJitterMm[0], spec.xJitterMm[1]));
    const b4 = normalizeZero(prng.nextInt(spec.xJitterMm[0], spec.xJitterMm[1]));
    const r1 = normalizeZero(prng.nextInt(spec.xJitterMm[0], spec.xJitterMm[1]));
    const r2 = normalizeZero(prng.nextInt(spec.xJitterMm[0], spec.xJitterMm[1]));
    const r3 = normalizeZero(prng.nextInt(spec.xJitterMm[0], spec.xJitterMm[1]));

    result.push(
      Object.freeze({
        courseId: spec.courseId,
        hillHeightMm,
        stepHeightMm,
        boxScalePct,
        rockScalePct,
        xJitterMm: Object.freeze({ b1, b2, b3, b4, r1, r2, r3 }),
      }),
    );
  }

  return Object.freeze(result);
}

/** Builder callback used by `generateCompetitionCourseSet` to avoid circular imports with terrain builders. */
export type CompetitionCourseBuilder = (
  params: GeneratedCourseParams,
  spec: CompetitionCourseSpec,
) => CourseBundle;

/**
 * Generate the full 5-course competition set from `seed` using an injected course builder,
 * returning the ordered course bundles, sampled parameters, and deterministic JCS SHA-256 `setHash`.
 */
export function generateCompetitionCourseSet(
  seed: number,
  buildCourseFn: CompetitionCourseBuilder,
): GeneratedCompetitionSet {
  const params = sampleCompetitionCourseParams(seed);
  const courses: CourseBundle[] = [];

  for (let i = 0; i < params.length; i++) {
    const courseParams = params[i]!;
    const spec = COMPETITION_COURSE_SPECS[i]!;
    courses.push(buildCourseFn(courseParams, spec));
  }

  const frozenCourses = Object.freeze(courses);
  const setHash = sha256Hex(
    serializeJcs({
      seed,
      courseHashes: frozenCourses.map((bundle) => bundle.courseHash),
      params,
    }),
  );

  return Object.freeze({
    seed,
    courses: frozenCourses,
    params,
    setHash,
  });
}
