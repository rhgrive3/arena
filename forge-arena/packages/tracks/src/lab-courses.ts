/**
 * FORGE ARENA — LAB Test Courses (Design Spec v1.3 Section 8.2)
 *
 * Implements the 4 diagnostic LAB courses (separate from OPEN official scoring):
 * - `lab-flat`: 40m flat asphalt (+4m runout), no obstacles
 * - `lab-hill`: practice 0-20m hill profile (H=2.0m), 20-44m flat asphalt, no obstacles
 * - `lab-contact-step`: flat asphalt with single s=12.2..12.8m transverse step
 * - `lab-endurance`: 600s (72000 ticks) flat asphalt shuttle between s=4m and s=36m,
 *   longitudinal bounds [0, 44], no standard goal scoring
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import { normalizeZero } from '@forge-arena/math';

import {
  bundleCourse,
  PRACTICE_01_HILL_HEIGHT_MM,
  PRACTICE_01_OBSTACLE_DEFS,
  STANDARD_COURSE_LIMITS,
} from './practice-01';
import {
  buildBoxObstacle,
  buildStandardGates,
  buildTerrainMesh,
  COURSE_SCORING_LENGTH_M,
  COURSE_TOTAL_LENGTH_M,
  COURSE_WIDTH_M,
  FORWARD_DIR,
  getTerrainGroundHeightM,
  roundHalfAwayFromZero,
  validateCourseGeometry,
  type TerrainMaterialZone,
} from './terrain';
import type {
  CourseBundle,
  CourseJson,
  CourseLimits,
  CourseStartPose,
  GateSpec,
  LabCourseId,
  ObstacleSpec,
} from './types';

export const LAB_COURSE_IDS: readonly LabCourseId[] = [
  'lab-flat',
  'lab-hill',
  'lab-contact-step',
  'lab-endurance',
];

export const LAB_ENDURANCE_MAX_RUN_TICKS = 72000; // 600s @ 120Hz
export const LAB_ENDURANCE_SHUTTLE_S_M: readonly [number, number] = [4, 36];

const FLAT_ASPHALT_ZONES: readonly TerrainMaterialZone[] = [
  { startSM: 0, endSM: COURSE_TOTAL_LENGTH_M, material: 'asphalt' },
];

const LAB_HILL_ZONES: readonly TerrainMaterialZone[] = [
  { startSM: 0, endSM: 10, material: 'asphalt' },
  { startSM: 10, endSM: 14, material: 'rock' },
  { startSM: 14, endSM: 20, material: 'gravel' },
  { startSM: 20, endSM: COURSE_TOTAL_LENGTH_M, material: 'asphalt' },
];

const LAB_ENDURANCE_LIMITS: CourseLimits = {
  ...STANDARD_COURSE_LIMITS,
  maxRunTicks: LAB_ENDURANCE_MAX_RUN_TICKS,
  longitudinalBoundsM: [0, COURSE_TOTAL_LENGTH_M],
};

function buildEnduranceShuttleGates(groundYAtNear: number, groundYAtFar: number): readonly GateSpec[] {
  const [nearS, farS] = LAB_ENDURANCE_SHUTTLE_S_M;
  const nearMinH = normalizeZero((roundHalfAwayFromZero(groundYAtNear * 1000) - 200) / 1000);
  const farMinH = normalizeZero((roundHalfAwayFromZero(groundYAtFar * 1000) - 200) / 1000);
  return [
    {
      index: 0,
      id: 'shuttle-near',
      sM: nearS,
      center: [0, normalizeZero(groundYAtNear), normalizeZero(-nearS)],
      normal: FORWARD_DIR,
      widthM: COURSE_WIDTH_M,
      minHeightM: nearMinH,
      maxHeightM: null,
      isGoal: false,
    },
    {
      index: 1,
      id: 'shuttle-far',
      sM: farS,
      center: [0, normalizeZero(groundYAtFar), normalizeZero(-farS)],
      normal: FORWARD_DIR,
      widthM: COURSE_WIDTH_M,
      minHeightM: farMinH,
      maxHeightM: null,
      isGoal: false,
    },
  ];
}

/**
 * Creates a deterministic LAB test course bundle for the given `LabCourseId`.
 */
export function createLabCourse(id: LabCourseId): CourseBundle {
  let course: CourseJson;

  switch (id) {
    case 'lab-flat': {
      const terrain = buildTerrainMesh(0, FLAT_ASPHALT_ZONES, 'flat');
      const startPose: CourseStartPose = {
        spawnSM: 2.0,
        spawnXM: 0,
        groundYM: getTerrainGroundHeightM(terrain, 2.0),
        forwardDir: FORWARD_DIR,
      };
      course = {
        version: '1.0',
        id: 'lab-flat',
        kind: 'lab',
        rulesetId: 'terrain-open-1-lab',
        lengthM: COURSE_SCORING_LENGTH_M,
        widthM: COURSE_WIDTH_M,
        startPose,
        terrain,
        obstacles: [],
        gates: buildStandardGates(terrain),
        limits: STANDARD_COURSE_LIMITS,
        labMode: 'flat',
      };
      break;
    }

    case 'lab-hill': {
      const terrain = buildTerrainMesh(
        PRACTICE_01_HILL_HEIGHT_MM,
        LAB_HILL_ZONES,
        'hill-only',
      );
      const startPose: CourseStartPose = {
        spawnSM: 2.0,
        spawnXM: 0,
        groundYM: getTerrainGroundHeightM(terrain, 2.0),
        forwardDir: FORWARD_DIR,
      };
      course = {
        version: '1.0',
        id: 'lab-hill',
        kind: 'lab',
        rulesetId: 'terrain-open-1-lab',
        lengthM: COURSE_SCORING_LENGTH_M,
        widthM: COURSE_WIDTH_M,
        startPose,
        terrain,
        obstacles: [],
        gates: buildStandardGates(terrain),
        limits: STANDARD_COURSE_LIMITS,
        labMode: 'hill',
      };
      break;
    }

    case 'lab-contact-step': {
      const terrain = buildTerrainMesh(0, FLAT_ASPHALT_ZONES, 'flat');
      const stepDef = PRACTICE_01_OBSTACLE_DEFS[0]!;
      const stepGroundY = getTerrainGroundHeightM(terrain, stepDef.sM);
      const obstacles: readonly ObstacleSpec[] = [
        buildBoxObstacle(
          stepDef.id,
          stepDef.xM,
          stepDef.sM,
          stepGroundY,
          stepDef.widthM,
          stepDef.depthM,
          stepDef.heightM,
          stepDef.material,
        ),
      ];
      const startPose: CourseStartPose = {
        spawnSM: 2.0,
        spawnXM: 0,
        groundYM: getTerrainGroundHeightM(terrain, 2.0),
        forwardDir: FORWARD_DIR,
      };
      course = {
        version: '1.0',
        id: 'lab-contact-step',
        kind: 'lab',
        rulesetId: 'terrain-open-1-lab',
        lengthM: COURSE_SCORING_LENGTH_M,
        widthM: COURSE_WIDTH_M,
        startPose,
        terrain,
        obstacles,
        gates: buildStandardGates(terrain),
        limits: STANDARD_COURSE_LIMITS,
        labMode: 'contact-step',
      };
      break;
    }

    case 'lab-endurance': {
      const terrain = buildTerrainMesh(0, FLAT_ASPHALT_ZONES, 'flat');
      const startPose: CourseStartPose = {
        spawnSM: 2.0,
        spawnXM: 0,
        groundYM: getTerrainGroundHeightM(terrain, 2.0),
        forwardDir: FORWARD_DIR,
      };
      const [nearS, farS] = LAB_ENDURANCE_SHUTTLE_S_M;
      const gates = buildEnduranceShuttleGates(
        getTerrainGroundHeightM(terrain, nearS),
        getTerrainGroundHeightM(terrain, farS),
      );
      course = {
        version: '1.0',
        id: 'lab-endurance',
        kind: 'lab',
        rulesetId: 'terrain-open-1-lab-endurance',
        lengthM: COURSE_SCORING_LENGTH_M,
        widthM: COURSE_WIDTH_M,
        startPose,
        terrain,
        obstacles: [],
        gates,
        limits: LAB_ENDURANCE_LIMITS,
        labMode: 'endurance',
      };
      break;
    }
  }

  const validation = validateCourseGeometry(course);
  if (!validation.ok) {
    throw new Error(`LAB course "${id}" failed geometry validation: ${validation.errors.join('; ')}`);
  }

  return bundleCourse(course);
}
