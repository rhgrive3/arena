/**
 * FORGE ARENA — Deterministic Course Data Contract & Generators
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 6.3, 8.2, and 9.
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node builtins,
 * Math.random(), or wall-clock time. Both authoritative physics and Three.js
 * rendering consume the exact same CourseData source.
 */

import { sha256Hex, type ReadonlyQuat, type ReadonlyVec3 } from '@forge-arena/math';
import { createCoursePrng, serializeJcs } from '@forge-arena/protocol';

// ============================================================================
// Constants & Material Friction Table (Spec Sections 6.3 & 8.2)
// ============================================================================

export const COURSE_DATA_VERSION = '1.0' as const;
export type CourseDataVersion = typeof COURSE_DATA_VERSION;

export type CourseKind = 'practice' | 'competition' | 'lab';
export type CompetitionCourseKind = 'hill' | 'step' | 'grip' | 'offset' | 'mixed';
export type LabCourseId = 'lab-flat' | 'lab-hill' | 'lab-contact-step' | 'lab-endurance';
export type TerrainMaterialId = 'asphalt' | 'rock' | 'gravel' | 'wet';

/** Spec Section 6.3 terrain friction coefficients (μ). */
export const TERRAIN_MATERIAL_FRICTION: Readonly<Record<TerrainMaterialId, number>> = Object.freeze({
  asphalt: 0.85,
  rock: 0.75,
  gravel: 0.55,
  wet: 0.35,
});

/** Spec Section 6.3 fixed competition restitution upper bound / initial value. */
export const COURSE_RESTITUTION = 0.05 as const;

/** Standard course geometry constants (Spec Section 8.2). */
export const STANDARD_COURSE_LENGTH_M = 40 as const;
export const STANDARD_COURSE_RUNOUT_M = 44 as const;
export const STANDARD_COURSE_WIDTH_M = 4 as const;
export const STANDARD_COURSE_WIDTH_HALF_M = 2 as const;
export const STANDARD_COURSE_START_S_M = 2 as const;
export const STANDARD_TERRAIN_SAMPLE_STEP_MM = 50 as const;
export const STANDARD_TERRAIN_SAMPLE_COUNT = 881 as const; // 0..44m @ 50mm
export const STANDARD_TRANSITION_HALF_WIDTH_M = 0.5 as const;
export const STANDARD_OOB_TOL_M = 0.01 as const;
export const STANDARD_FALL_Y_M = -2 as const;
export const STANDARD_OOB_MAX_TICKS = 120 as const;
export const STANDARD_GATE_DISTANCES_M: readonly number[] = Object.freeze([
  4, 10, 14, 20, 28, 36, 40,
]);

const IDENTITY_QUAT: ReadonlyQuat = Object.freeze([0, 0, 0, 1] as const);

// ============================================================================
// CourseData Interfaces (Spec Section 8.2)
// ============================================================================

export interface CourseStartPose {
  readonly sM: number;
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
}

export interface TerrainMaterialZone {
  readonly startM: number;
  readonly endM: number;
  readonly startSampleIndex: number;
  readonly endSampleIndex: number;
  readonly material: TerrainMaterialId;
  readonly friction: number;
}

export interface TerrainTriangle {
  /** Vertex indices into `CourseTerrain.vertices`, ordered with +Y upward winding. */
  readonly indices: readonly [number, number, number];
  readonly material: TerrainMaterialId;
}

export interface CourseTerrain {
  /** Longitudinal sampling step in millimeters (50mm per Section 8.2). */
  readonly sampleStepMm: number;
  /** Number of longitudinal sample stations (881 for 0..44m @ 50mm). */
  readonly sampleCount: number;
  /** Integer millimeter heights at each longitudinal sample station. */
  readonly heightsMm: readonly number[];
  /** Material zones partitioning [0, runoutM] along s. */
  readonly materialZones: readonly TerrainMaterialZone[];
  /** Shared world vertices: [L_0, R_0, L_1, R_1, ...], X = ±widthHalfM, Z = -s. */
  readonly vertices: readonly ReadonlyVec3[];
  /** Strip triangles with +Y upward winding and diagonal L_i -> R_{i+1}. */
  readonly triangles: readonly TerrainTriangle[];
}

export interface CourseBoxObstacle {
  readonly id: string;
  readonly type: 'box';
  readonly xM: number;
  readonly sM: number;
  readonly widthM: number;
  readonly depthM: number;
  readonly heightM: number;
  readonly groundYM: number;
  /** World center [x, ground + h/2, -s]. */
  readonly center: ReadonlyVec3;
  /** Full extents [w, h, d] along world [X, Y, Z]. */
  readonly size: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
  readonly material: TerrainMaterialId;
  readonly friction: number;
}

export interface CourseConvexObstacle {
  readonly id: string;
  readonly type: 'convex';
  readonly xM: number;
  readonly sM: number;
  readonly widthM: number;
  readonly depthM: number;
  readonly heightM: number;
  readonly groundYM: number;
  /** World reference point [x, ground, -s]. */
  readonly position: ReadonlyVec3;
  readonly rotation: ReadonlyQuat;
  /** Exact 8 frustum vertices in world coordinates (Z = -s). */
  readonly vertices: readonly ReadonlyVec3[];
  /** Fixed outward-wound triangulation (12 triangles) indexing `vertices`. */
  readonly triangles: readonly (readonly [number, number, number])[];
  readonly material: TerrainMaterialId;
  readonly friction: number;
}

export type CourseObstacle = CourseBoxObstacle | CourseConvexObstacle;

export interface CourseGate {
  readonly index: number;
  readonly id: string;
  readonly sM: number;
  readonly center: ReadonlyVec3;
  readonly normal: ReadonlyVec3;
  readonly widthM: number;
  readonly minHeightM: number;
  /** `null` in OPEN category (no upper height cap; Spec Section 8.2). */
  readonly maxHeightM: number | null;
  readonly isGoal: boolean;
}

export interface CourseLimits {
  readonly widthHalfM: number;
  readonly oobTolM: number;
  readonly fallY: number;
  readonly oobMaxAccumulatedTicks: number;
}

export interface CourseData {
  readonly version: CourseDataVersion;
  readonly id: string;
  readonly name: string;
  readonly kind: CourseKind;
  readonly lengthM: number;
  readonly runoutM: number;
  readonly widthM: number;
  readonly seed: number | null;
  readonly startPose: CourseStartPose;
  readonly terrain: CourseTerrain;
  readonly obstacles: readonly CourseObstacle[];
  readonly gates: readonly CourseGate[];
  readonly limits: CourseLimits;
}

// ============================================================================
// Exact Deterministic Rounding Helpers
// ============================================================================

/**
 * Deterministic half-away-from-zero rounding to nearest integer.
 * Normalizes -0 to 0.
 */
export function roundHalfAwayFromZero(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot round non-finite value: ${String(value)}`);
  }
  const rounded = value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
  return rounded === 0 ? 0 : rounded;
}

/**
 * Exact integer half-away-from-zero division `round(numerator / denominator)`.
 */
export function roundDivHalfAwayFromZero(numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0) {
    throw new RangeError(
      `roundDivHalfAwayFromZero requires safe integers with denominator > 0, got ${numerator}/${denominator}`,
    );
  }
  if (numerator >= 0) {
    return Math.floor((2 * numerator + denominator) / (2 * denominator));
  }
  const mag = Math.floor((2 * Math.abs(numerator) + denominator) / (2 * denominator));
  return mag === 0 ? 0 : -mag;
}

function mmToM(mm: number): number {
  return mm === 0 ? 0 : mm / 1000;
}

function normalizeZero(v: number): number {
  return v === 0 ? 0 : v;
}

// ============================================================================
// Piecewise Terrain Height Profile with Quadratic Transitions (Spec 8.2)
// ============================================================================

/**
 * Evaluates the exact continuous height (in meters) for the standard
 * 40m + 4m runout hill profile with plateau height `plateauHeightM`:
 *   - 0..4m: flat 0m
 *   - 4..10m: linear ramp 0 -> H
 *   - 10..14m: flat plateau H
 *   - 14..20m: linear ramp H -> 0
 *   - 20..44m: flat 0m
 *
 * At s = 4, 10, 14, 20m, applies exact ±0.50m C¹ quadratic transitions:
 *   h(s) = hL + mL*(s - L) + (mR - mL)*(s - L)^2 / (2*(R - L))
 */
export function evaluateHillProfileM(sM: number, plateauHeightM: number): number {
  if (plateauHeightM === 0) {
    return 0;
  }

  const mUp = plateauHeightM / 6;
  const mDown = -plateauHeightM / 6;
  const halfW = STANDARD_TRANSITION_HALF_WIDTH_M; // 0.5m
  const span = 2 * halfW; // 1.0m

  // Transition 1: around s = 4m ([3.5, 4.5]), mL = 0 -> mR = mUp
  if (sM >= 4 - halfW && sM <= 4 + halfW) {
    const d = sM - (4 - halfW);
    return (mUp * d * d) / (2 * span);
  }

  // Transition 2: around s = 10m ([9.5, 10.5]), mL = mUp -> mR = 0
  if (sM >= 10 - halfW && sM <= 10 + halfW) {
    const L = 10 - halfW;
    const hL = mUp * (L - 4);
    const d = sM - L;
    return hL + mUp * d + ((0 - mUp) * d * d) / (2 * span);
  }

  // Transition 3: around s = 14m ([13.5, 14.5]), mL = 0 -> mR = mDown
  if (sM >= 14 - halfW && sM <= 14 + halfW) {
    const L = 14 - halfW;
    const d = sM - L;
    return plateauHeightM + (mDown * d * d) / (2 * span);
  }

  // Transition 4: around s = 20m ([19.5, 20.5]), mL = mDown -> mR = 0
  if (sM >= 20 - halfW && sM <= 20 + halfW) {
    const L = 20 - halfW;
    const hL = plateauHeightM + mDown * (L - 14);
    const d = sM - L;
    return hL + mDown * d + ((0 - mDown) * d * d) / (2 * span);
  }

  // Linear segments outside transitions
  if (sM < 4) {
    return 0;
  }
  if (sM < 10) {
    return mUp * (sM - 4);
  }
  if (sM <= 14) {
    return plateauHeightM;
  }
  if (sM < 20) {
    return plateauHeightM + mDown * (sM - 14);
  }
  return 0;
}

interface RawMaterialZoneSpec {
  readonly startM: number;
  readonly endM: number;
  readonly material: TerrainMaterialId;
}

function buildCourseTerrain(
  heightsMm: readonly number[],
  zoneSpecs: readonly RawMaterialZoneSpec[],
  widthHalfM: number = STANDARD_COURSE_WIDTH_HALF_M,
): CourseTerrain {
  const sampleStepMm = STANDARD_TERRAIN_SAMPLE_STEP_MM;
  const sampleCount = heightsMm.length;
  const stepM = sampleStepMm / 1000;

  // Build material zones with exact sample indices
  const materialZones: TerrainMaterialZone[] = zoneSpecs.map((z) => {
    const startSampleIndex = roundHalfAwayFromZero((z.startM * 1000) / sampleStepMm);
    const endSampleIndex = roundHalfAwayFromZero((z.endM * 1000) / sampleStepMm);
    return {
      startM: z.startM,
      endM: z.endM,
      startSampleIndex,
      endSampleIndex,
      material: z.material,
      friction: TERRAIN_MATERIAL_FRICTION[z.material],
    };
  });

  // Build vertices: [L_0, R_0, L_1, R_1, ...] with X = ±widthHalfM, Z = -s
  const vertices: ReadonlyVec3[] = [];
  for (let i = 0; i < sampleCount; i++) {
    const sM = i * stepM;
    const yM = mmToM(heightsMm[i]!);
    const zM = normalizeZero(-sM);
    vertices.push([-widthHalfM, yM, zM], [widthHalfM, yM, zM]);
  }

  // Build strip triangles with +Y upward winding, diagonal L_i -> R_{i+1}
  const triangles: TerrainTriangle[] = [];
  let zoneCursor = 0;
  for (let i = 0; i < sampleCount - 1; i++) {
    while (
      zoneCursor < materialZones.length - 1 &&
      i >= materialZones[zoneCursor]!.endSampleIndex
    ) {
      zoneCursor++;
    }
    const material = materialZones[zoneCursor]!.material;
    const l0 = 2 * i;
    const r0 = 2 * i + 1;
    const l1 = 2 * (i + 1);
    const r1 = 2 * (i + 1) + 1;

    // Triangle 1: (L0, R0, R1) -> (R0-L0) x (R1-L0) has +Y component
    // Triangle 2: (L0, R1, L1) -> (R1-L0) x (L1-L0) has +Y component
    triangles.push(
      { indices: [l0, r0, r1], material },
      { indices: [l0, r1, l1], material },
    );
  }

  return {
    sampleStepMm,
    sampleCount,
    heightsMm,
    materialZones,
    vertices,
    triangles,
  };
}

function sampleHeightsMmFromProfile(plateauHeightMm: number): number[] {
  const plateauHeightM = mmToM(plateauHeightMm);
  const heightsMm: number[] = new Array<number>(STANDARD_TERRAIN_SAMPLE_COUNT);
  const stepM = STANDARD_TERRAIN_SAMPLE_STEP_MM / 1000;
  for (let i = 0; i < STANDARD_TERRAIN_SAMPLE_COUNT; i++) {
    const sM = i * stepM;
    const hM = evaluateHillProfileM(sM, plateauHeightM);
    heightsMm[i] = roundHalfAwayFromZero(hM * 1000);
  }
  return heightsMm;
}

// ============================================================================
// Exact Obstacle Builders (Spec Section 8.2)
// ============================================================================

/**
 * Fixed outward-wound triangulation (12 triangles) for the 8-vertex convex frustum:
 *   Bottom (y = ground):     0=(-x,-z_near), 1=(+x,-z_near), 2=(+x,-z_far), 3=(-x,-z_far)
 *   Top    (y = ground + h): 4=(-x',-z_near'), 5=(+x',-z_near'), 6=(+x',-z_far'), 7=(-x',-z_far')
 * where z_near = s - d/2 (larger world Z), z_far = s + d/2 (smaller world Z).
 */
export const CONVEX_FRUSTUM_TRIANGLES: readonly (readonly [number, number, number])[] =
  Object.freeze([
    // Top (+Y)
    [4, 5, 6],
    [4, 6, 7],
    // Bottom (-Y)
    [0, 2, 1],
    [0, 3, 2],
    // Near / Start-facing (+Z)
    [0, 1, 5],
    [0, 5, 4],
    // Far / Goal-facing (-Z)
    [2, 3, 7],
    [2, 7, 6],
    // Right (+X)
    [1, 2, 6],
    [1, 6, 5],
    // Left (-X)
    [3, 0, 4],
    [3, 4, 7],
  ] as const);

function createBoxObstacle(params: {
  readonly id: string;
  readonly xMm: number;
  readonly sMm: number;
  readonly wMm: number;
  readonly dMm: number;
  readonly hMm: number;
  readonly groundYMm: number;
  readonly material: TerrainMaterialId;
}): CourseBoxObstacle {
  const xM = mmToM(params.xMm);
  const sM = mmToM(params.sMm);
  const widthM = mmToM(params.wMm);
  const depthM = mmToM(params.dMm);
  const heightM = mmToM(params.hMm);
  const groundYM = mmToM(params.groundYMm);

  return {
    id: params.id,
    type: 'box',
    xM,
    sM,
    widthM,
    depthM,
    heightM,
    groundYM,
    center: [xM, normalizeZero(groundYM + heightM / 2), normalizeZero(-sM)],
    size: [widthM, heightM, depthM],
    rotation: IDENTITY_QUAT,
    material: params.material,
    friction: TERRAIN_MATERIAL_FRICTION[params.material],
  };
}

function createConvexFrustumObstacle(params: {
  readonly id: string;
  readonly xMm: number;
  readonly sMm: number;
  readonly wMm: number;
  readonly dMm: number;
  readonly hMm: number;
  readonly groundYMm: number;
  readonly material: TerrainMaterialId;
}): CourseConvexObstacle {
  const xM = mmToM(params.xMm);
  const sM = mmToM(params.sMm);
  const widthM = mmToM(params.wMm);
  const depthM = mmToM(params.dMm);
  const heightM = mmToM(params.hMm);
  const groundYM = mmToM(params.groundYMm);

  const hw = widthM / 2;
  const hd = depthM / 2;
  const qw = widthM / 4;
  const qd = depthM / 4;
  const topY = normalizeZero(groundYM + heightM);

  // World Z = -s; near edge is s - d/2 (larger Z), far edge is s + d/2 (smaller Z)
  const zNear = normalizeZero(-(sM - hd));
  const zFar = normalizeZero(-(sM + hd));
  const zNearTop = normalizeZero(-(sM - qd));
  const zFarTop = normalizeZero(-(sM + qd));

  const vertices: readonly ReadonlyVec3[] = [
    // Bottom 4: (x ± w/2, ground, -(s ± d/2))
    [normalizeZero(xM - hw), groundYM, zNear],
    [normalizeZero(xM + hw), groundYM, zNear],
    [normalizeZero(xM + hw), groundYM, zFar],
    [normalizeZero(xM - hw), groundYM, zFar],
    // Top 4: (x ± w/4, ground + h, -(s ± d/4))
    [normalizeZero(xM - qw), topY, zNearTop],
    [normalizeZero(xM + qw), topY, zNearTop],
    [normalizeZero(xM + qw), topY, zFarTop],
    [normalizeZero(xM - qw), topY, zFarTop],
  ];

  return {
    id: params.id,
    type: 'convex',
    xM,
    sM,
    widthM,
    depthM,
    heightM,
    groundYM,
    position: [xM, groundYM, normalizeZero(-sM)],
    rotation: IDENTITY_QUAT,
    vertices,
    triangles: CONVEX_FRUSTUM_TRIANGLES,
    material: params.material,
    friction: TERRAIN_MATERIAL_FRICTION[params.material],
  };
}

/** Fixed practice-01 obstacle templates in millimeter integers (Spec Section 8.2 table). */
interface BaseObstacleSpecMm {
  readonly id: string;
  readonly type: 'box' | 'convex';
  readonly xMm: number;
  readonly sMm: number;
  readonly wMm: number;
  readonly dMm: number;
  readonly hMm: number;
  readonly material: TerrainMaterialId;
}

const PRACTICE_STEP_SPEC: BaseObstacleSpecMm = Object.freeze({
  id: 'step',
  type: 'box',
  xMm: 0,
  sMm: 12_500,
  wMm: 4_000,
  dMm: 600,
  hMm: 80,
  material: 'rock',
});

const PRACTICE_BOX_SPECS: readonly BaseObstacleSpecMm[] = Object.freeze([
  { id: 'b1', type: 'box', xMm: -850, sMm: 21_500, wMm: 1_000, dMm: 450, hMm: 80, material: 'rock' },
  { id: 'b2', type: 'box', xMm: 850, sMm: 23_500, wMm: 1_000, dMm: 450, hMm: 100, material: 'rock' },
  { id: 'b3', type: 'box', xMm: -850, sMm: 25_500, wMm: 900, dMm: 450, hMm: 120, material: 'rock' },
  { id: 'b4', type: 'box', xMm: 850, sMm: 27_000, wMm: 900, dMm: 450, hMm: 60, material: 'rock' },
]);

const PRACTICE_CONVEX_SPECS: readonly BaseObstacleSpecMm[] = Object.freeze([
  { id: 'r1', type: 'convex', xMm: -850, sMm: 29_500, wMm: 850, dMm: 750, hMm: 120, material: 'rock' },
  { id: 'r2', type: 'convex', xMm: 850, sMm: 31_500, wMm: 850, dMm: 750, hMm: 150, material: 'rock' },
  { id: 'r3', type: 'convex', xMm: 0, sMm: 34_000, wMm: 700, dMm: 800, hMm: 120, material: 'rock' },
]);

function validateObstacleGeometry(obstacles: readonly CourseObstacle[], widthHalfM: number): void {
  const eps = 1e-9;
  for (let i = 0; i < obstacles.length; i++) {
    const obs = obstacles[i]!;
    const minX = obs.xM - obs.widthM / 2;
    const maxX = obs.xM + obs.widthM / 2;
    if (minX < -widthHalfM - eps || maxX > widthHalfM + eps) {
      throw new RangeError(
        `Obstacle "${obs.id}" X extent [${minX}, ${maxX}] exceeds course bounds ±${widthHalfM}m`,
      );
    }
    if (i > 0) {
      const prev = obstacles[i - 1]!;
      const prevMaxS = prev.sM + prev.depthM / 2;
      const curMinS = obs.sM - obs.depthM / 2;
      if (curMinS < prevMaxS - eps) {
        throw new RangeError(
          `Obstacle "${obs.id}" s-interval overlaps previous obstacle "${prev.id}"`,
        );
      }
    }
  }
}

// ============================================================================
// Gate & Start Pose Builders
// ============================================================================

function sampleTerrainHeightFromArray(
  heightsMm: readonly number[],
  sampleStepMm: number,
  sM: number,
): number {
  const stepM = sampleStepMm / 1000;
  const maxIndex = heightsMm.length - 1;
  if (sM <= 0) {
    return mmToM(heightsMm[0]!);
  }
  const maxS = maxIndex * stepM;
  if (sM >= maxS) {
    return mmToM(heightsMm[maxIndex]!);
  }
  const u = sM / stepM;
  const i0 = Math.floor(u);
  const i1 = Math.min(i0 + 1, maxIndex);
  const t = u - i0;
  const h0 = mmToM(heightsMm[i0]!);
  const h1 = mmToM(heightsMm[i1]!);
  return normalizeZero(h0 + (h1 - h0) * t);
}

function buildGates(
  terrain: CourseTerrain,
  gateDistancesM: readonly number[],
  markLastAsGoal: boolean,
): CourseGate[] {
  return gateDistancesM.map((sM, index) => {
    const isGoal = markLastAsGoal && index === gateDistancesM.length - 1;
    const groundY = sampleTerrainHeightFromArray(terrain.heightsMm, terrain.sampleStepMm, sM);
    return {
      index,
      id: isGoal ? 'goal' : `gate-${index + 1}`,
      sM,
      center: [0, groundY, normalizeZero(-sM)],
      normal: [0, 0, -1],
      widthM: STANDARD_COURSE_WIDTH_M,
      minHeightM: normalizeZero(groundY - 0.2),
      maxHeightM: null,
      isGoal,
    };
  });
}

function buildStandardLimits(): CourseLimits {
  return {
    widthHalfM: STANDARD_COURSE_WIDTH_HALF_M,
    oobTolM: STANDARD_OOB_TOL_M,
    fallY: STANDARD_FALL_Y_M,
    oobMaxAccumulatedTicks: STANDARD_OOB_MAX_TICKS,
  };
}

function buildStandardStartPose(terrain: CourseTerrain): CourseStartPose {
  const groundY = sampleTerrainHeightFromArray(
    terrain.heightsMm,
    terrain.sampleStepMm,
    STANDARD_COURSE_START_S_M,
  );
  return {
    sM: STANDARD_COURSE_START_S_M,
    position: [0, groundY, -STANDARD_COURSE_START_S_M],
    rotation: IDENTITY_QUAT,
  };
}

// ============================================================================
// Standard Material Zone Layouts (Spec Section 8.2)
// ============================================================================

const PRACTICE_MATERIAL_ZONES: readonly RawMaterialZoneSpec[] = Object.freeze([
  { startM: 0, endM: 10, material: 'asphalt' },
  { startM: 10, endM: 14, material: 'rock' },
  { startM: 14, endM: 28, material: 'gravel' },
  { startM: 28, endM: 36, material: 'rock' },
  { startM: 36, endM: 44, material: 'asphalt' },
]);

const GRIP_MATERIAL_ZONES: readonly RawMaterialZoneSpec[] = Object.freeze([
  { startM: 0, endM: 4, material: 'asphalt' },
  { startM: 4, endM: 20, material: 'wet' },
  { startM: 20, endM: 28, material: 'gravel' },
  { startM: 28, endM: 36, material: 'rock' },
  { startM: 36, endM: 44, material: 'asphalt' },
]);

const MIXED_MATERIAL_ZONES: readonly RawMaterialZoneSpec[] = Object.freeze([
  { startM: 0, endM: 10, material: 'asphalt' },
  { startM: 10, endM: 14, material: 'rock' },
  { startM: 14, endM: 20, material: 'wet' },
  { startM: 20, endM: 28, material: 'gravel' },
  { startM: 28, endM: 36, material: 'rock' },
  { startM: 36, endM: 44, material: 'asphalt' },
]);

const FLAT_ASPHALT_ZONES: readonly RawMaterialZoneSpec[] = Object.freeze([
  { startM: 0, endM: 44, material: 'asphalt' },
]);

const LAB_HILL_ZONES: readonly RawMaterialZoneSpec[] = Object.freeze([
  { startM: 0, endM: 10, material: 'asphalt' },
  { startM: 10, endM: 14, material: 'rock' },
  { startM: 14, endM: 20, material: 'gravel' },
  { startM: 20, endM: 44, material: 'asphalt' },
]);

// ============================================================================
// Public Course Generators (Practice, LAB, Competition)
// ============================================================================

/**
 * Generates the official public practice course `practice-01` (Spec Section 8.2).
 */
export function generatePracticeCourse(): CourseData {
  const plateauHeightMm = 2_000;
  const heightsMm = sampleHeightsMmFromProfile(plateauHeightMm);
  const terrain = buildCourseTerrain(heightsMm, PRACTICE_MATERIAL_ZONES);

  const obstacles: CourseObstacle[] = [
    createBoxObstacle({ ...PRACTICE_STEP_SPEC, groundYMm: plateauHeightMm }),
    ...PRACTICE_BOX_SPECS.map((spec) => createBoxObstacle({ ...spec, groundYMm: 0 })),
    ...PRACTICE_CONVEX_SPECS.map((spec) => createConvexFrustumObstacle({ ...spec, groundYMm: 0 })),
  ];
  validateObstacleGeometry(obstacles, STANDARD_COURSE_WIDTH_HALF_M);

  return {
    version: COURSE_DATA_VERSION,
    id: 'practice-01',
    name: 'Practice 01 — Mixed Terrain',
    kind: 'practice',
    lengthM: STANDARD_COURSE_LENGTH_M,
    runoutM: STANDARD_COURSE_RUNOUT_M,
    widthM: STANDARD_COURSE_WIDTH_M,
    seed: null,
    startPose: buildStandardStartPose(terrain),
    terrain,
    obstacles,
    gates: buildGates(terrain, STANDARD_GATE_DISTANCES_M, true),
    limits: buildStandardLimits(),
  };
}

/**
 * Generates one of the 4 LAB test courses per Spec Section 8.2:
 * - `lab-flat`: 40m flat asphalt, no obstacles.
 * - `lab-hill`: practice 0–20m hill profile (H = 2m), no obstacles, remaining flat.
 * - `lab-contact-step`: 40m flat asphalt with the single 0.08m transverse step at s = 12.2–12.8m.
 * - `lab-endurance`: 40m flat asphalt with turnaround checkpoints at s = 4m and s = 36m.
 */
export function generateLabCourse(labId: LabCourseId): CourseData {
  switch (labId) {
    case 'lab-flat': {
      const heightsMm = sampleHeightsMmFromProfile(0);
      const terrain = buildCourseTerrain(heightsMm, FLAT_ASPHALT_ZONES);
      return {
        version: COURSE_DATA_VERSION,
        id: 'lab-flat',
        name: 'LAB — Flat Asphalt',
        kind: 'lab',
        lengthM: STANDARD_COURSE_LENGTH_M,
        runoutM: STANDARD_COURSE_RUNOUT_M,
        widthM: STANDARD_COURSE_WIDTH_M,
        seed: null,
        startPose: buildStandardStartPose(terrain),
        terrain,
        obstacles: [],
        gates: buildGates(terrain, STANDARD_GATE_DISTANCES_M, true),
        limits: buildStandardLimits(),
      };
    }

    case 'lab-hill': {
      const heightsMm = sampleHeightsMmFromProfile(2_000);
      const terrain = buildCourseTerrain(heightsMm, LAB_HILL_ZONES);
      return {
        version: COURSE_DATA_VERSION,
        id: 'lab-hill',
        name: 'LAB — Hill Climb',
        kind: 'lab',
        lengthM: STANDARD_COURSE_LENGTH_M,
        runoutM: STANDARD_COURSE_RUNOUT_M,
        widthM: STANDARD_COURSE_WIDTH_M,
        seed: null,
        startPose: buildStandardStartPose(terrain),
        terrain,
        obstacles: [],
        gates: buildGates(terrain, STANDARD_GATE_DISTANCES_M, true),
        limits: buildStandardLimits(),
      };
    }

    case 'lab-contact-step': {
      const heightsMm = sampleHeightsMmFromProfile(0);
      const terrain = buildCourseTerrain(heightsMm, FLAT_ASPHALT_ZONES);
      const obstacles: CourseObstacle[] = [
        createBoxObstacle({ ...PRACTICE_STEP_SPEC, groundYMm: 0 }),
      ];
      validateObstacleGeometry(obstacles, STANDARD_COURSE_WIDTH_HALF_M);
      return {
        version: COURSE_DATA_VERSION,
        id: 'lab-contact-step',
        name: 'LAB — Contact Step',
        kind: 'lab',
        lengthM: STANDARD_COURSE_LENGTH_M,
        runoutM: STANDARD_COURSE_RUNOUT_M,
        widthM: STANDARD_COURSE_WIDTH_M,
        seed: null,
        startPose: buildStandardStartPose(terrain),
        terrain,
        obstacles,
        gates: buildGates(terrain, STANDARD_GATE_DISTANCES_M, true),
        limits: buildStandardLimits(),
      };
    }

    case 'lab-endurance': {
      const heightsMm = sampleHeightsMmFromProfile(0);
      const terrain = buildCourseTerrain(heightsMm, FLAT_ASPHALT_ZONES);
      return {
        version: COURSE_DATA_VERSION,
        id: 'lab-endurance',
        name: 'LAB — Endurance Shuttle',
        kind: 'lab',
        lengthM: STANDARD_COURSE_LENGTH_M,
        runoutM: STANDARD_COURSE_RUNOUT_M,
        widthM: STANDARD_COURSE_WIDTH_M,
        seed: null,
        startPose: buildStandardStartPose(terrain),
        terrain,
        obstacles: [],
        gates: buildGates(terrain, [4, 36], false),
        limits: buildStandardLimits(),
      };
    }
  }
}

interface CompetitionCourseParamRanges {
  readonly label: string;
  readonly hMinMm: number;
  readonly hMaxMm: number;
  readonly stepHMinMm: number;
  readonly stepHMaxMm: number;
  readonly bMinPct: number;
  readonly bMaxPct: number;
  readonly rMinPct: number;
  readonly rMaxPct: number;
  readonly xJitterMinMm: number;
  readonly xJitterMaxMm: number;
  readonly materialZones: readonly RawMaterialZoneSpec[];
}

/** Exact Spec Section 8.2 competition course parameter table. */
export const COMPETITION_COURSE_RANGES: Readonly<
  Record<CompetitionCourseKind, CompetitionCourseParamRanges>
> = Object.freeze({
  hill: {
    label: 'Hill Climb',
    hMinMm: 2000,
    hMaxMm: 2600,
    stepHMinMm: 50,
    stepHMaxMm: 80,
    bMinPct: 70,
    bMaxPct: 100,
    rMinPct: 70,
    rMaxPct: 100,
    xJitterMinMm: -100,
    xJitterMaxMm: 100,
    materialZones: PRACTICE_MATERIAL_ZONES,
  },
  step: {
    label: 'Step Assault',
    hMinMm: 1000,
    hMaxMm: 1600,
    stepHMinMm: 100,
    stepHMaxMm: 160,
    bMinPct: 100,
    bMaxPct: 130,
    rMinPct: 100,
    rMaxPct: 130,
    xJitterMinMm: -100,
    xJitterMaxMm: 100,
    materialZones: PRACTICE_MATERIAL_ZONES,
  },
  grip: {
    label: 'Low Grip Wet',
    hMinMm: 1000,
    hMaxMm: 1600,
    stepHMinMm: 50,
    stepHMaxMm: 80,
    bMinPct: 70,
    bMaxPct: 100,
    rMinPct: 70,
    rMaxPct: 100,
    xJitterMinMm: -100,
    xJitterMaxMm: 100,
    materialZones: GRIP_MATERIAL_ZONES,
  },
  offset: {
    label: 'Asymmetric Offset',
    hMinMm: 1400,
    hMaxMm: 2000,
    stepHMinMm: 70,
    stepHMaxMm: 100,
    bMinPct: 100,
    bMaxPct: 150,
    rMinPct: 90,
    rMaxPct: 120,
    xJitterMinMm: -200,
    xJitterMaxMm: 200,
    materialZones: PRACTICE_MATERIAL_ZONES,
  },
  mixed: {
    label: 'Mixed Challenge',
    hMinMm: 1600,
    hMaxMm: 2400,
    stepHMinMm: 80,
    stepHMaxMm: 130,
    bMinPct: 100,
    bMaxPct: 140,
    rMinPct: 100,
    rMaxPct: 140,
    xJitterMinMm: -150,
    xJitterMaxMm: 150,
    materialZones: MIXED_MATERIAL_ZONES,
  },
});

/**
 * Generates one of the 5 competition courses using `@forge-arena/protocol`'s
 * deterministic xorshift32 PRNG and exact Spec Section 8.2 sampling order:
 *   1. H (mm)
 *   2. step h (mm)
 *   3. B (%)
 *   4. R (%)
 *   5..11. x jitter (mm) for b1, b2, b3, b4, r1, r2, r3 in exact order.
 */
export function generateCompetitionCourse(
  courseKind: CompetitionCourseKind,
  seed: number,
): CourseData {
  const spec = COMPETITION_COURSE_RANGES[courseKind];
  const prng = createCoursePrng(seed);

  // Exact sampling order from Spec Section 8.2
  const plateauHeightMm = prng.nextInt(spec.hMinMm, spec.hMaxMm);
  const stepHeightMm = prng.nextInt(spec.stepHMinMm, spec.stepHMaxMm);
  const boxHeightScalePct = prng.nextInt(spec.bMinPct, spec.bMaxPct);
  const rockHeightScalePct = prng.nextInt(spec.rMinPct, spec.rMaxPct);

  const heightsMm = sampleHeightsMmFromProfile(plateauHeightMm);
  const terrain = buildCourseTerrain(heightsMm, spec.materialZones);

  const obstacles: CourseObstacle[] = [
    createBoxObstacle({
      ...PRACTICE_STEP_SPEC,
      hMm: stepHeightMm,
      groundYMm: plateauHeightMm,
    }),
  ];

  // b1, b2, b3, b4 in order
  for (const base of PRACTICE_BOX_SPECS) {
    const xJitterMm = prng.nextInt(spec.xJitterMinMm, spec.xJitterMaxMm);
    const scaledHMm = roundDivHalfAwayFromZero(base.hMm * boxHeightScalePct, 100);
    obstacles.push(
      createBoxObstacle({
        ...base,
        xMm: base.xMm + xJitterMm,
        hMm: scaledHMm,
        groundYMm: 0,
      }),
    );
  }

  // r1, r2, r3 in order
  for (const base of PRACTICE_CONVEX_SPECS) {
    const xJitterMm = prng.nextInt(spec.xJitterMinMm, spec.xJitterMaxMm);
    const scaledHMm = roundDivHalfAwayFromZero(base.hMm * rockHeightScalePct, 100);
    obstacles.push(
      createConvexFrustumObstacle({
        ...base,
        xMm: base.xMm + xJitterMm,
        hMm: scaledHMm,
        groundYMm: 0,
      }),
    );
  }

  validateObstacleGeometry(obstacles, STANDARD_COURSE_WIDTH_HALF_M);

  return {
    version: COURSE_DATA_VERSION,
    id: `${courseKind}-${seed}`,
    name: `Competition — ${spec.label} (#${seed})`,
    kind: 'competition',
    lengthM: STANDARD_COURSE_LENGTH_M,
    runoutM: STANDARD_COURSE_RUNOUT_M,
    widthM: STANDARD_COURSE_WIDTH_M,
    seed,
    startPose: buildStandardStartPose(terrain),
    terrain,
    obstacles,
    gates: buildGates(terrain, STANDARD_GATE_DISTANCES_M, true),
    limits: buildStandardLimits(),
  };
}

// ============================================================================
// Query & Cryptographic Hash Helpers
// ============================================================================

/**
 * Samples the exact piecewise-linear terrain surface height (meters) at longitudinal distance `s`.
 * Clamps `s` to `[0, course.runoutM]`.
 */
export function sampleCourseTerrainHeight(course: CourseData, s: number): number {
  return sampleTerrainHeightFromArray(
    course.terrain.heightsMm,
    course.terrain.sampleStepMm,
    s,
  );
}

/**
 * Computes the deterministic SHA-256 hex digest of a CourseData object
 * serialized via RFC 8785 canonical JSON (Spec Section 9).
 */
export function computeCourseHash(course: CourseData): string {
  return sha256Hex(serializeJcs(course));
}
