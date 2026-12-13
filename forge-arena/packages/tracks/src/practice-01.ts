/**
 * FORGE ARENA — Public Practice Course (`practice-01`) & Competition Course Builder
 * (Design Spec v1.3 Section 8.2)
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import { TERRAIN_OPEN_1_RULESET } from '@forge-arena/catalog';
import { normalizeZero, sha256Hex } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';

import { scaleMmHalfAwayFromZero } from './prng-generator';
import {
  buildBoxObstacle,
  buildConvexObstacle,
  buildStandardGates,
  buildTerrainMesh,
  COURSE_HALF_WIDTH_M,
  COURSE_SCORING_LENGTH_M,
  COURSE_WIDTH_M,
  FORWARD_DIR,
  getTerrainGroundHeightM,
  roundHalfAwayFromZero,
  validateCourseGeometry,
  type TerrainMaterialZone,
} from './terrain';
import type {
  CompetitionCourseId,
  CourseBundle,
  CourseJson,
  CourseLimits,
  CourseStartPose,
  GeneratedCourseParams,
  ObstacleSpec,
  TerrainMaterial,
} from './types';

export type PracticeObstacleId = 'step' | 'b1' | 'b2' | 'b3' | 'b4' | 'r1' | 'r2' | 'r3';

export interface PracticeObstacleDef {
  readonly id: PracticeObstacleId;
  readonly type: 'box' | 'convex';
  readonly xM: number;
  readonly sM: number;
  readonly widthM: number;
  readonly depthM: number;
  readonly heightM: number;
  readonly material: TerrainMaterial;
}

/**
 * Exact Design Spec Section 8.2 obstacle table for `practice-01`.
 * Reused as the base template by the competition 5-course generator.
 */
export const PRACTICE_01_OBSTACLE_DEFS: readonly PracticeObstacleDef[] = [
  { id: 'step', type: 'box', xM: 0, sM: 12.5, widthM: 4, depthM: 0.6, heightM: 0.08, material: 'rock' },
  { id: 'b1', type: 'box', xM: -0.85, sM: 21.5, widthM: 1.0, depthM: 0.45, heightM: 0.08, material: 'rock' },
  { id: 'b2', type: 'box', xM: 0.85, sM: 23.5, widthM: 1.0, depthM: 0.45, heightM: 0.1, material: 'rock' },
  { id: 'b3', type: 'box', xM: -0.85, sM: 25.5, widthM: 0.9, depthM: 0.45, heightM: 0.12, material: 'rock' },
  { id: 'b4', type: 'box', xM: 0.85, sM: 27.0, widthM: 0.9, depthM: 0.45, heightM: 0.06, material: 'rock' },
  { id: 'r1', type: 'convex', xM: -0.85, sM: 29.5, widthM: 0.85, depthM: 0.75, heightM: 0.12, material: 'rock' },
  { id: 'r2', type: 'convex', xM: 0.85, sM: 31.5, widthM: 0.85, depthM: 0.75, heightM: 0.15, material: 'rock' },
  { id: 'r3', type: 'convex', xM: 0, sM: 34.0, widthM: 0.7, depthM: 0.8, heightM: 0.12, material: 'rock' },
];

export const PRACTICE_01_HILL_HEIGHT_MM = 2000;

export const PRACTICE_01_MATERIAL_ZONES: readonly TerrainMaterialZone[] = [
  { startSM: 0, endSM: 10, material: 'asphalt' },
  { startSM: 10, endSM: 14, material: 'rock' },
  { startSM: 14, endSM: 28, material: 'gravel' },
  { startSM: 28, endSM: 36, material: 'rock' },
  { startSM: 36, endSM: 44, material: 'asphalt' },
];

export const STANDARD_COURSE_LIMITS: CourseLimits = {
  halfWidthM: COURSE_HALF_WIDTH_M,
  boundaryToleranceM: 0.01,
  maxOutOfBoundsTicks: 120,
  fallPlaneYM: -2.0,
  maxDynamicRadiusM: TERRAIN_OPEN_1_RULESET.maxDynamicRadiusM,
  dynamicRadiusToleranceM: 0.001,
  maxRunTicks: TERRAIN_OPEN_1_RULESET.maxRunTicks,
  settlingTicks: TERRAIN_OPEN_1_RULESET.settlingTicks,
  maxSettlingDriftM: 0.05,
  sweepBisectionDepth: 6,
  longitudinalBoundsM: null,
};

export function getCompetitionMaterialZones(
  courseId: CompetitionCourseId,
): readonly TerrainMaterialZone[] {
  if (courseId === 'grip') {
    // Low-friction course: s=4..20m is wet, rest matches practice-01
    return [
      { startSM: 0, endSM: 4, material: 'asphalt' },
      { startSM: 4, endSM: 20, material: 'wet' },
      { startSM: 20, endSM: 28, material: 'gravel' },
      { startSM: 28, endSM: 36, material: 'rock' },
      { startSM: 36, endSM: 44, material: 'asphalt' },
    ];
  }
  if (courseId === 'mixed') {
    // Mixed course: s=14..20m is wet, rest matches practice-01
    return [
      { startSM: 0, endSM: 10, material: 'asphalt' },
      { startSM: 10, endSM: 14, material: 'rock' },
      { startSM: 14, endSM: 20, material: 'wet' },
      { startSM: 20, endSM: 28, material: 'gravel' },
      { startSM: 28, endSM: 36, material: 'rock' },
      { startSM: 36, endSM: 44, material: 'asphalt' },
    ];
  }
  return PRACTICE_01_MATERIAL_ZONES;
}

export function bundleCourse(course: CourseJson): CourseBundle {
  const canonicalJson = serializeJcs(course);
  const courseHash = sha256Hex(canonicalJson);
  return {
    course,
    canonicalJson,
    courseHash,
  };
}

/**
 * Builds the official public practice course `practice-01` per Design Spec Section 8.2,
 * including canonical JCS serialization and SHA-256 `courseHash`.
 */
export function createPractice01Course(): CourseBundle {
  const terrain = buildTerrainMesh(
    PRACTICE_01_HILL_HEIGHT_MM,
    PRACTICE_01_MATERIAL_ZONES,
    'standard',
  );

  const obstacles: ObstacleSpec[] = PRACTICE_01_OBSTACLE_DEFS.map((def) => {
    const groundYM = getTerrainGroundHeightM(terrain, def.sM);
    if (def.type === 'box') {
      return buildBoxObstacle(
        def.id,
        def.xM,
        def.sM,
        groundYM,
        def.widthM,
        def.depthM,
        def.heightM,
        def.material,
      );
    }
    return buildConvexObstacle(
      def.id,
      def.xM,
      def.sM,
      groundYM,
      def.widthM,
      def.depthM,
      def.heightM,
      def.material,
    );
  });

  const startPose: CourseStartPose = {
    spawnSM: 2.0,
    spawnXM: 0,
    groundYM: getTerrainGroundHeightM(terrain, 2.0),
    forwardDir: FORWARD_DIR,
  };

  const gates = buildStandardGates(terrain);

  const course: CourseJson = {
    version: '1.0',
    id: 'practice-01',
    kind: 'practice',
    rulesetId: TERRAIN_OPEN_1_RULESET.id,
    lengthM: COURSE_SCORING_LENGTH_M,
    widthM: COURSE_WIDTH_M,
    startPose,
    terrain,
    obstacles,
    gates,
    limits: STANDARD_COURSE_LIMITS,
  };

  const validation = validateCourseGeometry(course);
  if (!validation.ok) {
    throw new Error(`practice-01 failed geometry validation: ${validation.errors.join('; ')}`);
  }

  return bundleCourse(course);
}

/**
 * Builds a deterministic competition course from `GeneratedCourseParams`
 * per Design Spec Section 8.2:
 * - Applies hill height `H`, step height `stepHeightMm`, `B%` box height scaling,
 *   `R%` rock height scaling (half-away-from-zero rounded to integer mm),
 *   and lateral `xJitterMm` offsets for `b1..b4` and `r1..r3`.
 * - Applies wet zones for `grip` (`[4..20]`) and `mixed` (`[14..20]`).
 * - Validates geometry before returning the canonicalized `CourseBundle`.
 */
export function buildCompetitionCourseFromParams(
  params: GeneratedCourseParams,
): CourseBundle {
  const materialZones = getCompetitionMaterialZones(params.courseId);
  const terrain = buildTerrainMesh(params.hillHeightMm, materialZones, 'standard');

  const obstacles: ObstacleSpec[] = PRACTICE_01_OBSTACLE_DEFS.map((def) => {
    const groundYM = getTerrainGroundHeightM(terrain, def.sM);

    if (def.id === 'step') {
      const heightM = normalizeZero(params.stepHeightMm / 1000);
      return buildBoxObstacle(
        def.id,
        def.xM,
        def.sM,
        groundYM,
        def.widthM,
        def.depthM,
        heightM,
        def.material,
      );
    }

    const baseHeightMm = roundHalfAwayFromZero(def.heightM * 1000);
    const scalePct = def.type === 'box' ? params.boxScalePct : params.rockScalePct;
    const scaledHeightMm = scaleMmHalfAwayFromZero(baseHeightMm, scalePct);
    const heightM = normalizeZero(scaledHeightMm / 1000);

    const baseXMm = roundHalfAwayFromZero(def.xM * 1000);
    const jitterMm = params.xJitterMm[def.id];
    const xM = normalizeZero((baseXMm + jitterMm) / 1000);

    if (def.type === 'box') {
      return buildBoxObstacle(
        def.id,
        xM,
        def.sM,
        groundYM,
        def.widthM,
        def.depthM,
        heightM,
        def.material,
      );
    }
    return buildConvexObstacle(
      def.id,
      xM,
      def.sM,
      groundYM,
      def.widthM,
      def.depthM,
      heightM,
      def.material,
    );
  });

  const startPose: CourseStartPose = {
    spawnSM: 2.0,
    spawnXM: 0,
    groundYM: getTerrainGroundHeightM(terrain, 2.0),
    forwardDir: FORWARD_DIR,
  };

  const gates = buildStandardGates(terrain);

  const course: CourseJson = {
    version: '1.0',
    id: params.courseId,
    kind: 'competition',
    rulesetId: TERRAIN_OPEN_1_RULESET.id,
    lengthM: COURSE_SCORING_LENGTH_M,
    widthM: COURSE_WIDTH_M,
    startPose,
    terrain,
    obstacles,
    gates,
    limits: STANDARD_COURSE_LIMITS,
  };

  const validation = validateCourseGeometry(course);
  if (!validation.ok) {
    throw new Error(
      `Competition course "${params.courseId}" failed geometry validation: ${validation.errors.join('; ')}`,
    );
  }

  return bundleCourse(course);
}
