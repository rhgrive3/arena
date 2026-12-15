/**
 * FORGE ARENA — @forge-arena/tracks Barrel Exports (P3)
 */

export * from './types';
export {
  COMPETITION_COURSE_IDS,
  COMPETITION_COURSE_SPECS,
  FixedCourseSeedError,
  JITTER_OBSTACLE_IDS,
  assertFixedCourseHasNoSeed,
  generateCompetitionCourseSet,
  sampleCompetitionCourseParams,
  scaleMmHalfAwayFromZero,
  type CompetitionCourseBuilder,
  type CompetitionCourseSpec,
  type IntRange,
  type JitterObstacleId,
  type WetSegmentRange,
} from './prng-generator';
export {
  COURSE_HALF_WIDTH_M,
  COURSE_RUNOUT_LENGTH_M,
  COURSE_SCORING_LENGTH_M,
  COURSE_TOTAL_LENGTH_M,
  COURSE_WIDTH_M,
  FORWARD_DIR,
  IDENTITY_QUAT,
  STANDARD_GATE_S_M,
  TERRAIN_SAMPLE_STEP_MM,
  buildBoxObstacle,
  buildConvexObstacle,
  buildConvexRockVerticesAndIndices,
  buildStandardGates,
  buildTerrainMesh,
  evaluatePiecewiseProfileHeightM,
  evaluatePiecewiseProfileHeightMm,
  getTerrainGroundHeightM,
  roundHalfAwayFromZero,
  roundRationalHalfAwayFromZero,
  validateCourseGeometry,
  type TerrainMaterialZone,
  type TerrainProfileMode,
} from './terrain';
export {
  PRACTICE_01_HILL_HEIGHT_MM,
  PRACTICE_01_MATERIAL_ZONES,
  PRACTICE_01_OBSTACLE_DEFS,
  STANDARD_COURSE_LIMITS,
  buildCompetitionCourseFromParams,
  bundleCourse,
  createPractice01Course,
  getCompetitionMaterialZones,
  type PracticeObstacleDef,
  type PracticeObstacleId,
} from './practice-01';
export {
  LAB_COURSE_IDS,
  LAB_ENDURANCE_MAX_RUN_TICKS,
  LAB_ENDURANCE_SHUTTLE_S_M,
  createLabCourse,
} from './lab-courses';
export {
  DESIGN_REQUIRED_ACTUATOR_IDS,
  DESIGN_REQUIRED_ROOT_ID,
  DESIGN_REQUIRED_SENSORS,
  extractControlMachineTemplate,
  extractDesignControllerAsset,
  validateControlCategorySubmission,
  validateDesignCategorySubmission,
  type ControlCategoryValidationResult,
  type ControlMachineTemplate,
  type ControlMachineTemplateAsset,
  type DesignActuatorId,
  type DesignCategoryValidationResult,
  type DesignControllerAsset,
} from './categories';
