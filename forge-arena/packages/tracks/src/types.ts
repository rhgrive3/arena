/**
 * FORGE ARENA — Course Data Contract Types (Design Spec v1.3 Sections 7.1, 8.2, 9)
 *
 * Pure deterministic types: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import type { ReadonlyQuat, ReadonlyVec3 } from '@forge-arena/math';

export type TerrainMaterial = 'asphalt' | 'gravel' | 'wet' | 'rock';

export type CourseKind = 'practice' | 'competition' | 'lab';

export type CompetitionCourseId = 'hill' | 'step' | 'grip' | 'offset' | 'mixed';

export type LabCourseId = 'lab-flat' | 'lab-hill' | 'lab-contact-step' | 'lab-endurance';

export type CompetitionCategory = 'OPEN' | 'DESIGN' | 'CONTROL';

export interface CourseStartPose {
  /** Spawn horizontal projection s = -Z in meters (default 2.0m). */
  readonly spawnSM: number;
  /** Spawn lateral X in meters (default 0.0m). */
  readonly spawnXM: number;
  /** Ground height at spawn (s = spawnSM) in meters. */
  readonly groundYM: number;
  /** Forward direction unit vector ([0, 0, -1]). */
  readonly forwardDir: ReadonlyVec3;
}

export interface TerrainSurfaceSegment {
  readonly id: string;
  readonly material: TerrainMaterial;
  readonly startSM: number;
  readonly endSM: number;
  /** Flat xyz vertex positions in meters (exact mm grid values). */
  readonly vertices: readonly number[];
  /** Triangle indices with +Y upward winding (diagonal: left-start -> right-end). */
  readonly indices: readonly number[];
}

export interface TerrainHeightSample {
  /** Longitudinal distance s in integer mm (step 50mm, 0..44000). */
  readonly sMm: number;
  /** Height y in integer mm (half-away-from-zero rounded). */
  readonly heightMm: number;
  /** Terrain material for the band starting at sMm. */
  readonly material: TerrainMaterial;
}

export interface CourseTerrain {
  readonly sampleStepMm: 50;
  readonly totalLengthM: number;
  readonly scoringLengthM: number;
  readonly runoutLengthM: number;
  readonly widthM: number;
  readonly halfWidthM: number;
  readonly samples: readonly TerrainHeightSample[];
  /** Material-partitioned triangle meshes sharing exact boundary vertices. */
  readonly segments: readonly TerrainSurfaceSegment[];
  /** Combined single-mesh triangles across 0..44m for unified rendering/comparison. */
  readonly combinedVertices: readonly number[];
  readonly combinedIndices: readonly number[];
}

export interface BoxObstacleSpec {
  readonly id: string;
  readonly type: 'box';
  /** Center X in meters. */
  readonly xM: number;
  /** Center longitudinal s = -Z in meters. */
  readonly sM: number;
  /** Center Y in meters (= groundYM + heightM / 2). */
  readonly yM: number;
  /** Ground Y beneath obstacle center in meters. */
  readonly groundYM: number;
  /** Full width along X in meters. */
  readonly widthM: number;
  /** Full depth along s (-Z) in meters. */
  readonly depthM: number;
  /** Full height along Y in meters. */
  readonly heightM: number;
  /** Identity rotation [0, 0, 0, 1]. */
  readonly rotation: ReadonlyQuat;
  readonly material: TerrainMaterial;
}

export interface ConvexObstacleSpec {
  readonly id: string;
  readonly type: 'convex';
  /** Center X in meters. */
  readonly xM: number;
  /** Center longitudinal s = -Z in meters. */
  readonly sM: number;
  /** Ground Y beneath obstacle center in meters. */
  readonly groundYM: number;
  /** Base width along X in meters. */
  readonly widthM: number;
  /** Base depth along s (-Z) in meters. */
  readonly depthM: number;
  /** Full height along Y in meters. */
  readonly heightM: number;
  /** Identity rotation [0, 0, 0, 1]. */
  readonly rotation: ReadonlyQuat;
  readonly material: TerrainMaterial;
  /**
   * 8 vertices in world coordinates [x, y, z] (z = -s):
   * Bottom 4: (x +/- w/2, ground, -(s +/- d/2))
   * Top 4:    (x +/- w/4, ground + h, -(s +/- d/4))
   */
  readonly vertices: readonly ReadonlyVec3[];
  /** Fixed deterministic outward-winding triangulation (12 triangles = 36 indices). */
  readonly indices: readonly number[];
}

export type ObstacleSpec = BoxObstacleSpec | ConvexObstacleSpec;

export interface GateSpec {
  readonly index: number;
  readonly id: string;
  /** Centerline distance s = -Z in meters. */
  readonly sM: number;
  /** Gate center in world coords [0, groundY, -sM]. */
  readonly center: ReadonlyVec3;
  /** Forward unit normal ([0, 0, -1]). */
  readonly normal: ReadonlyVec3;
  /** Allowed passage width in meters (4.0m). */
  readonly widthM: number;
  /** Minimum COM height Y in meters (= groundHeight(sM) - 0.2m). */
  readonly minHeightM: number;
  /** Maximum COM height Y in meters (null in OPEN = unbounded upward). */
  readonly maxHeightM: number | null;
  readonly isGoal: boolean;
}

export interface CourseLimits {
  readonly halfWidthM: number;
  readonly boundaryToleranceM: number;
  readonly maxOutOfBoundsTicks: number;
  readonly fallPlaneYM: number;
  readonly maxDynamicRadiusM: number;
  readonly dynamicRadiusToleranceM: number;
  readonly maxRunTicks: number;
  readonly settlingTicks: number;
  readonly maxSettlingDriftM: number;
  readonly sweepBisectionDepth: number;
  /** Longitudinal bounds [minSM, maxSM] for LAB endurance; null for standard courses. */
  readonly longitudinalBoundsM: readonly [number, number] | null;
}

export interface CourseJson {
  readonly version: '1.0';
  readonly id: string;
  readonly kind: CourseKind;
  readonly rulesetId: string;
  readonly lengthM: number;
  readonly widthM: number;
  readonly startPose: CourseStartPose;
  readonly terrain: CourseTerrain;
  readonly obstacles: readonly ObstacleSpec[];
  readonly gates: readonly GateSpec[];
  readonly limits: CourseLimits;
  /** Optional metadata for LAB mode behavior (never alters OPEN scoring). */
  readonly labMode?: 'flat' | 'hill' | 'contact-step' | 'endurance';
}

export interface CourseBundle {
  readonly course: CourseJson;
  readonly canonicalJson: string;
  readonly courseHash: string;
}

export interface GeneratedCourseParams {
  readonly courseId: CompetitionCourseId;
  readonly hillHeightMm: number;
  readonly stepHeightMm: number;
  readonly boxScalePct: number;
  readonly rockScalePct: number;
  readonly xJitterMm: Readonly<Record<'b1' | 'b2' | 'b3' | 'b4' | 'r1' | 'r2' | 'r3', number>>;
}

export interface GeneratedCompetitionSet {
  readonly seed: number;
  readonly courses: readonly CourseBundle[];
  readonly params: readonly GeneratedCourseParams[];
  readonly setHash: string;
}

export interface CourseGeometryValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly minRockPassableGapM: number | null;
}
