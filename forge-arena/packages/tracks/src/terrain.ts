/**
 * FORGE ARENA — Deterministic Terrain, Obstacles, Gates & Geometry Validation
 * (Design Spec v1.3 Section 8.2)
 *
 * Pure deterministic module: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, Math.random, or JS transcendentals.
 */

import { normalizeZero, type ReadonlyQuat, type ReadonlyVec3 } from '@forge-arena/math';

import type {
  BoxObstacleSpec,
  ConvexObstacleSpec,
  CourseGeometryValidationResult,
  CourseJson,
  CourseTerrain,
  GateSpec,
  ObstacleSpec,
  TerrainHeightSample,
  TerrainMaterial,
  TerrainSurfaceSegment,
} from './types';

export type TerrainProfileMode = 'standard' | 'flat' | 'hill-only';

export interface TerrainMaterialZone {
  readonly startSM: number;
  readonly endSM: number;
  readonly material: TerrainMaterial;
}

export const TERRAIN_SAMPLE_STEP_MM = 50 as const;
export const COURSE_SCORING_LENGTH_M = 40;
export const COURSE_RUNOUT_LENGTH_M = 4;
export const COURSE_TOTAL_LENGTH_M = COURSE_SCORING_LENGTH_M + COURSE_RUNOUT_LENGTH_M;
export const COURSE_WIDTH_M = 4;
export const COURSE_HALF_WIDTH_M = COURSE_WIDTH_M / 2;

export const IDENTITY_QUAT: ReadonlyQuat = [0, 0, 0, 1];
export const FORWARD_DIR: ReadonlyVec3 = [0, 0, -1];

export const STANDARD_GATE_S_M: readonly number[] = [4, 10, 14, 20, 28, 36, 40];

const TRANSITION_HALF_WIDTH_M = 0.5;
const TRANSITION_WIDTH_M = TRANSITION_HALF_WIDTH_M * 2;
const GEOMETRY_EPSILON_M = 1e-9;

/**
 * Deterministic half-away-from-zero integer rounding, normalizing `-0 -> 0`.
 * Avoids IEEE 754 `0.49999999999999994 + 0.5 === 1` drift by inspecting
 * the fractional part directly.
 */
export function roundHalfAwayFromZero(v: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new RangeError(`roundHalfAwayFromZero requires a finite number, got ${String(v)}`);
  }
  if (v === 0) {
    return 0;
  }
  const abs = Math.abs(v);
  const truncated = Math.trunc(abs);
  const frac = abs - truncated;
  const rounded = frac >= 0.5 ? truncated + 1 : truncated;
  const signed = v < 0 ? -rounded : rounded;
  return normalizeZero(signed);
}

/**
 * Exact BigInt rational half-away-from-zero rounding of `numerator / denominator`.
 * Guarantees zero IEEE-754 floating-point drift on exact half-integer ties.
 */
export function roundRationalHalfAwayFromZero(numerator: bigint, denominator: bigint): number {
  if (denominator === 0n) {
    throw new RangeError('roundRationalHalfAwayFromZero requires a non-zero denominator');
  }
  let num = numerator;
  let den = denominator;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const negative = num < 0n;
  const absNum = negative ? -num : num;
  const roundedAbs = (2n * absNum + den) / (2n * den);
  const signed = negative ? -roundedAbs : roundedAbs;
  const result = Number(signed);
  if (!Number.isSafeInteger(result)) {
    throw new RangeError(
      `roundRationalHalfAwayFromZero result exceeds safe integer range: ${signed.toString()}`,
    );
  }
  return normalizeZero(result);
}

/**
 * Evaluates the Design Spec Section 8.2 piecewise quadratic centerline elevation profile
 * in exact BigInt rational arithmetic (mm) and rounds half-away-from-zero to integer mm.
 *
 * Transition knots (mm): [3500..4500], [9500..10500], [13500..14500], [19500..20500].
 * Guarantees exact parity with arbitrary-precision rational arithmetic (zero float64 drift).
 */
export function evaluatePiecewiseProfileHeightMm(
  sMm: number,
  hillHeightMm: number,
  mode: TerrainProfileMode = 'standard',
): number {
  if (!Number.isSafeInteger(sMm) || !Number.isSafeInteger(hillHeightMm)) {
    throw new RangeError(
      `evaluatePiecewiseProfileHeightMm requires safe integer inputs, got sMm=${String(sMm)}, hillHeightMm=${String(hillHeightMm)}`,
    );
  }
  if (mode === 'flat' || hillHeightMm === 0) {
    return 0;
  }

  const S = BigInt(sMm);
  const H = BigInt(hillHeightMm);

  if (S <= 3500n) {
    return 0;
  }
  if (S < 4500n) {
    // (3.5, 4.5): h_mm = H * (S - 3500)^2 / 12_000_000
    const u = S - 3500n;
    return roundRationalHalfAwayFromZero(H * u * u, 12_000_000n);
  }
  if (S <= 9500n) {
    // [4.5, 9.5]: h_mm = H * (S - 4000) / 6000
    return roundRationalHalfAwayFromZero(H * (S - 4000n), 6_000n);
  }
  if (S < 10500n) {
    // (9.5, 10.5): h_mm = H * (11_000_000 + 2000*u - u^2) / 12_000_000, u = S - 9500
    const u = S - 9500n;
    return roundRationalHalfAwayFromZero(H * (11_000_000n + 2_000n * u - u * u), 12_000_000n);
  }
  if (S <= 13500n) {
    // [10.5, 13.5]: plateau H
    return normalizeZero(hillHeightMm);
  }
  if (S < 14500n) {
    // (13.5, 14.5): h_mm = H * (12_000_000 - u^2) / 12_000_000, u = S - 13500
    const u = S - 13500n;
    return roundRationalHalfAwayFromZero(H * (12_000_000n - u * u), 12_000_000n);
  }
  if (S <= 19500n) {
    // [14.5, 19.5]: h_mm = H * (20000 - S) / 6000
    return roundRationalHalfAwayFromZero(H * (20_000n - S), 6_000n);
  }
  if (S < 20500n) {
    // (19.5, 20.5): h_mm = H * (1000 - u)^2 / 12_000_000, u = S - 19500
    const rem = 20_500n - S;
    return roundRationalHalfAwayFromZero(H * rem * rem, 12_000_000n);
  }
  return 0;
}

/**
 * Evaluates a tangent-continuous (C1) quadratic transition over `[L, R]`:
 * `h(s) = hL + mL * (s - L) + (mR - mL) * (s - L)^2 / (2 * (R - L))`
 */
function evalQuadraticTransition(
  s: number,
  leftS: number,
  rightS: number,
  hLeft: number,
  slopeLeft: number,
  slopeRight: number,
): number {
  const u = s - leftS;
  const span = rightS - leftS;
  return hLeft + slopeLeft * u + ((slopeRight - slopeLeft) * u * u) / (2 * span);
}

/**
 * Evaluates the Design Spec Section 8.2 piecewise centerline elevation profile h(s) in meters.
 *
 * - `'flat'`: 0m everywhere across 0..44m.
 * - `'standard'`: 0-4m flat 0; 4-10m linear 0->H (m = H/6); 10-14m flat H;
 *   14-20m linear H->0 (m = -H/6); 20-44m flat 0; with C1 quadratic transitions
 *   over `[c - 0.50, c + 0.50]` at `c = 4, 10, 14, 20m`.
 * - `'hill-only'`: 0-20m identical to standard, 20-44m flat 0.
 */
export function evaluatePiecewiseProfileHeightM(
  sM: number,
  hillHeightM: number,
  mode: TerrainProfileMode = 'standard',
): number {
  if (!Number.isFinite(sM) || !Number.isFinite(hillHeightM)) {
    throw new RangeError(
      `evaluatePiecewiseProfileHeightM requires finite inputs, got sM=${String(sM)}, hillHeightM=${String(hillHeightM)}`,
    );
  }
  if (mode === 'flat' || hillHeightM === 0) {
    return 0;
  }

  const slope = hillHeightM / 6;
  let h: number;

  if (sM <= 4 - TRANSITION_HALF_WIDTH_M) {
    h = 0;
  } else if (sM < 4 + TRANSITION_HALF_WIDTH_M) {
    h = evalQuadraticTransition(
      sM,
      4 - TRANSITION_HALF_WIDTH_M,
      4 + TRANSITION_HALF_WIDTH_M,
      0,
      0,
      slope,
    );
  } else if (sM <= 10 - TRANSITION_HALF_WIDTH_M) {
    h = slope * (sM - 4);
  } else if (sM < 10 + TRANSITION_HALF_WIDTH_M) {
    const leftS = 10 - TRANSITION_HALF_WIDTH_M;
    const hLeft = slope * (leftS - 4);
    h = evalQuadraticTransition(
      sM,
      leftS,
      10 + TRANSITION_HALF_WIDTH_M,
      hLeft,
      slope,
      0,
    );
  } else if (sM <= 14 - TRANSITION_HALF_WIDTH_M) {
    h = hillHeightM;
  } else if (sM < 14 + TRANSITION_HALF_WIDTH_M) {
    const leftS = 14 - TRANSITION_HALF_WIDTH_M;
    h = evalQuadraticTransition(
      sM,
      leftS,
      14 + TRANSITION_HALF_WIDTH_M,
      hillHeightM,
      0,
      -slope,
    );
  } else if (sM <= 20 - TRANSITION_HALF_WIDTH_M) {
    h = hillHeightM - slope * (sM - 14);
  } else if (sM < 20 + TRANSITION_HALF_WIDTH_M) {
    const leftS = 20 - TRANSITION_HALF_WIDTH_M;
    const hLeft = hillHeightM - slope * (leftS - 14);
    h = evalQuadraticTransition(
      sM,
      leftS,
      20 + TRANSITION_HALF_WIDTH_M,
      hLeft,
      -slope,
      0,
    );
  } else {
    h = 0;
  }

  // Guard against floating-point -0
  void TRANSITION_WIDTH_M;
  return normalizeZero(h);
}

function validateMaterialZones(zones: readonly TerrainMaterialZone[]): void {
  if (zones.length === 0) {
    throw new RangeError('materialZones must contain at least one zone');
  }
  const first = zones[0]!;
  if (first.startSM !== 0) {
    throw new RangeError(`First material zone must start at 0m, got ${String(first.startSM)}`);
  }
  for (let i = 0; i < zones.length; i++) {
    const zone = zones[i]!;
    if (!(zone.endSM > zone.startSM)) {
      throw new RangeError(
        `Material zone ${i} must satisfy endSM > startSM, got [${zone.startSM}, ${zone.endSM}]`,
      );
    }
    const startMm = roundHalfAwayFromZero(zone.startSM * 1000);
    const endMm = roundHalfAwayFromZero(zone.endSM * 1000);
    if (startMm % TERRAIN_SAMPLE_STEP_MM !== 0 || endMm % TERRAIN_SAMPLE_STEP_MM !== 0) {
      throw new RangeError(
        `Material zone ${i} boundaries must align to ${TERRAIN_SAMPLE_STEP_MM}mm grid, got [${zone.startSM}, ${zone.endSM}]`,
      );
    }
    if (i > 0) {
      const prev = zones[i - 1]!;
      if (zone.startSM !== prev.endSM) {
        throw new RangeError(
          `Material zones must be contiguous: zone ${i - 1} ends at ${prev.endSM}m, zone ${i} starts at ${zone.startSM}m`,
        );
      }
    }
  }
  const last = zones[zones.length - 1]!;
  if (last.endSM !== COURSE_TOTAL_LENGTH_M) {
    throw new RangeError(
      `Last material zone must end at ${COURSE_TOTAL_LENGTH_M}m, got ${String(last.endSM)}`,
    );
  }
}

function resolveMaterialAtSMm(
  sMm: number,
  zones: readonly TerrainMaterialZone[],
): TerrainMaterial {
  for (let i = 0; i < zones.length; i++) {
    const zone = zones[i]!;
    const startMm = roundHalfAwayFromZero(zone.startSM * 1000);
    const endMm = roundHalfAwayFromZero(zone.endSM * 1000);
    if (sMm >= startMm && sMm < endMm) {
      return zone.material;
    }
  }
  return zones[zones.length - 1]!.material;
}

/**
 * Builds the deterministic 0..44m terrain mesh sampled at 50mm intervals (881 samples, 880 strips).
 *
 * Each strip `[s0, s1]` emits left (-2m) and right (+2m) vertices at `z = -s`,
 * triangulated into 2 triangles with +Y upward winding and diagonal from
 * left-start `(-2, y0, -s0)` to right-end `(+2, y1, -s1)`.
 * Material segments share exact boundary vertices with zero seam gaps.
 */
export function buildTerrainMesh(
  hillHeightMm: number,
  materialZones: readonly TerrainMaterialZone[],
  mode: TerrainProfileMode = 'standard',
): CourseTerrain {
  if (!Number.isInteger(hillHeightMm) || hillHeightMm < 0) {
    throw new RangeError(
      `hillHeightMm must be a non-negative integer, got ${String(hillHeightMm)}`,
    );
  }
  validateMaterialZones(materialZones);

  const totalLengthMm = COURSE_TOTAL_LENGTH_M * 1000;
  const numStrips = totalLengthMm / TERRAIN_SAMPLE_STEP_MM; // 880
  const numSamples = numStrips + 1; // 881
  const samples: TerrainHeightSample[] = new Array<TerrainHeightSample>(numSamples);
  const combinedVertices: number[] = new Array<number>(numSamples * 2 * 3);

  for (let i = 0; i < numSamples; i++) {
    const sMm = i * TERRAIN_SAMPLE_STEP_MM;
    const sM = sMm / 1000;
    const heightMm = evaluatePiecewiseProfileHeightMm(sMm, hillHeightMm, mode);
    const material = resolveMaterialAtSMm(sMm, materialZones);

    samples[i] = { sMm, heightMm, material };

    const yM = normalizeZero(heightMm / 1000);
    const zM = normalizeZero(-sM);
    const base = i * 6;
    // Left vertex (-halfWidth)
    combinedVertices[base] = -COURSE_HALF_WIDTH_M;
    combinedVertices[base + 1] = yM;
    combinedVertices[base + 2] = zM;
    // Right vertex (+halfWidth)
    combinedVertices[base + 3] = COURSE_HALF_WIDTH_M;
    combinedVertices[base + 4] = yM;
    combinedVertices[base + 5] = zM;
  }

  const combinedIndices: number[] = new Array<number>(numStrips * 2 * 3);
  for (let i = 0; i < numStrips; i++) {
    const v00 = i * 2; // (-2, y0, -s0)
    const v10 = i * 2 + 1; // (+2, y0, -s0)
    const v01 = (i + 1) * 2; // (-2, y1, -s1)
    const v11 = (i + 1) * 2 + 1; // (+2, y1, -s1)
    const base = i * 6;
    // Triangle 1: (v00, v10, v11) -> cross = (0, +4*ds, +4*dy), +Y > 0, diagonal v00 -> v11
    combinedIndices[base] = v00;
    combinedIndices[base + 1] = v10;
    combinedIndices[base + 2] = v11;
    // Triangle 2: (v00, v11, v01) -> cross = (0, +4*ds, +4*dy), +Y > 0, diagonal v00 -> v11
    combinedIndices[base + 3] = v00;
    combinedIndices[base + 4] = v11;
    combinedIndices[base + 5] = v01;
  }

  const segments: TerrainSurfaceSegment[] = materialZones.map((zone, zoneIdx) => {
    const startIdx = roundHalfAwayFromZero(zone.startSM * 1000) / TERRAIN_SAMPLE_STEP_MM;
    const endIdx = roundHalfAwayFromZero(zone.endSM * 1000) / TERRAIN_SAMPLE_STEP_MM;
    const segSamples = endIdx - startIdx + 1;
    const segStrips = endIdx - startIdx;

    const vertices: number[] = new Array<number>(segSamples * 2 * 3);
    for (let local = 0; local < segSamples; local++) {
      const sample = samples[startIdx + local]!;
      const yM = normalizeZero(sample.heightMm / 1000);
      const zM = normalizeZero(-(sample.sMm / 1000));
      const base = local * 6;
      vertices[base] = -COURSE_HALF_WIDTH_M;
      vertices[base + 1] = yM;
      vertices[base + 2] = zM;
      vertices[base + 3] = COURSE_HALF_WIDTH_M;
      vertices[base + 4] = yM;
      vertices[base + 5] = zM;
    }

    const indices: number[] = new Array<number>(segStrips * 2 * 3);
    for (let local = 0; local < segStrips; local++) {
      const v00 = local * 2;
      const v10 = local * 2 + 1;
      const v01 = (local + 1) * 2;
      const v11 = (local + 1) * 2 + 1;
      const base = local * 6;
      indices[base] = v00;
      indices[base + 1] = v10;
      indices[base + 2] = v11;
      indices[base + 3] = v00;
      indices[base + 4] = v11;
      indices[base + 5] = v01;
    }

    return {
      id: `seg-${zoneIdx}-${zone.material}`,
      material: zone.material,
      startSM: normalizeZero(zone.startSM),
      endSM: normalizeZero(zone.endSM),
      vertices,
      indices,
    };
  });

  return {
    sampleStepMm: TERRAIN_SAMPLE_STEP_MM,
    totalLengthM: COURSE_TOTAL_LENGTH_M,
    scoringLengthM: COURSE_SCORING_LENGTH_M,
    runoutLengthM: COURSE_RUNOUT_LENGTH_M,
    widthM: COURSE_WIDTH_M,
    halfWidthM: COURSE_HALF_WIDTH_M,
    samples,
    segments,
    combinedVertices,
    combinedIndices,
  };
}

/**
 * Returns the exact terrain ground height in meters at longitudinal distance `sM`
 * from the generated quantized terrain sample grid.
 */
export function getTerrainGroundHeightM(terrain: CourseTerrain, sM: number): number {
  if (!Number.isFinite(sM)) {
    throw new RangeError(`sM must be finite, got ${String(sM)}`);
  }
  const sMm = sM * 1000;
  const maxSMm = (terrain.samples.length - 1) * terrain.sampleStepMm;
  if (sMm <= 0) {
    return normalizeZero(terrain.samples[0]!.heightMm / 1000);
  }
  if (sMm >= maxSMm) {
    return normalizeZero(terrain.samples[terrain.samples.length - 1]!.heightMm / 1000);
  }
  const exactIdx = sMm / terrain.sampleStepMm;
  const i0 = Math.floor(exactIdx);
  const t = exactIdx - i0;
  const h0 = terrain.samples[i0]!.heightMm / 1000;
  if (t === 0) {
    return normalizeZero(h0);
  }
  const h1 = terrain.samples[i0 + 1]!.heightMm / 1000;
  return normalizeZero(h0 + (h1 - h0) * t);
}

/**
 * Builds the deterministic 8-vertex, 12-triangle (36-index) truncated-pyramid
 * convex rock obstacle in world coordinates (`z = -s`) with verified outward normals.
 *
 * Vertex layout:
 * - Bottom 4 (`y = groundYM`):
 *   - 0: `(x - w/2, ground, -(s - d/2))`  (left, near/+Z)
 *   - 1: `(x + w/2, ground, -(s - d/2))`  (right, near/+Z)
 *   - 2: `(x + w/2, ground, -(s + d/2))`  (right, far/-Z)
 *   - 3: `(x - w/2, ground, -(s + d/2))`  (left, far/-Z)
 * - Top 4 (`y = groundYM + heightM`):
 *   - 4: `(x - w/4, ground + h, -(s - d/4))`  (left, near/+Z)
 *   - 5: `(x + w/4, ground + h, -(s - d/4))`  (right, near/+Z)
 *   - 6: `(x + w/4, ground + h, -(s + d/4))`  (right, far/-Z)
 *   - 7: `(x - w/4, ground + h, -(s + d/4))`  (left, far/-Z)
 */
export function buildConvexRockVerticesAndIndices(
  xM: number,
  sM: number,
  groundYM: number,
  widthM: number,
  depthM: number,
  heightM: number,
): {
  readonly vertices: readonly ReadonlyVec3[];
  readonly indices: readonly number[];
} {
  if (
    !Number.isFinite(xM) ||
    !Number.isFinite(sM) ||
    !Number.isFinite(groundYM) ||
    !(widthM > 0) ||
    !(depthM > 0) ||
    !(heightM > 0)
  ) {
    throw new RangeError('buildConvexRockVerticesAndIndices requires finite coordinates and positive dimensions');
  }

  const hw = widthM / 2;
  const hd = depthM / 2;
  const tw = widthM / 4;
  const td = depthM / 4;

  const y0 = normalizeZero(groundYM);
  const y1 = normalizeZero(groundYM + heightM);

  const zBottomNear = normalizeZero(-(sM - hd));
  const zBottomFar = normalizeZero(-(sM + hd));
  const zTopNear = normalizeZero(-(sM - td));
  const zTopFar = normalizeZero(-(sM + td));

  const vertices: readonly ReadonlyVec3[] = [
    // Bottom face (y = y0)
    [normalizeZero(xM - hw), y0, zBottomNear], // 0: left, near
    [normalizeZero(xM + hw), y0, zBottomNear], // 1: right, near
    [normalizeZero(xM + hw), y0, zBottomFar], // 2: right, far
    [normalizeZero(xM - hw), y0, zBottomFar], // 3: left, far
    // Top face (y = y1)
    [normalizeZero(xM - tw), y1, zTopNear], // 4: left, near
    [normalizeZero(xM + tw), y1, zTopNear], // 5: right, near
    [normalizeZero(xM + tw), y1, zTopFar], // 6: right, far
    [normalizeZero(xM - tw), y1, zTopFar], // 7: left, far
  ];

  // 12 outward-winding triangles (right-hand rule CCW from outside -> (p1-p0)x(p2-p0) points outward)
  const indices: readonly number[] = [
    // Bottom face (-Y)
    0, 3, 2,
    0, 2, 1,
    // Top face (+Y)
    4, 5, 6,
    4, 6, 7,
    // Near face (+Z, +Y)
    0, 1, 5,
    0, 5, 4,
    // Right face (+X, +Y)
    1, 2, 6,
    1, 6, 5,
    // Far face (-Z, +Y)
    2, 3, 7,
    2, 7, 6,
    // Left face (-X, +Y)
    3, 0, 4,
    3, 4, 7,
  ];

  return { vertices, indices };
}

/**
 * Helper to construct a static box obstacle resting on `groundYM`.
 */
export function buildBoxObstacle(
  id: string,
  xM: number,
  sM: number,
  groundYM: number,
  widthM: number,
  depthM: number,
  heightM: number,
  material: TerrainMaterial,
): BoxObstacleSpec {
  const groundMm = roundHalfAwayFromZero(groundYM * 1000);
  const heightMm = roundHalfAwayFromZero(heightM * 1000);
  const yM = normalizeZero((groundMm * 2 + heightMm) / 2000);
  return {
    id,
    type: 'box',
    xM: normalizeZero(xM),
    sM: normalizeZero(sM),
    yM,
    groundYM: normalizeZero(groundYM),
    widthM: normalizeZero(widthM),
    depthM: normalizeZero(depthM),
    heightM: normalizeZero(heightM),
    rotation: IDENTITY_QUAT,
    material,
  };
}

/**
 * Helper to construct a static convex rock obstacle resting on `groundYM`.
 */
export function buildConvexObstacle(
  id: string,
  xM: number,
  sM: number,
  groundYM: number,
  widthM: number,
  depthM: number,
  heightM: number,
  material: TerrainMaterial,
): ConvexObstacleSpec {
  const { vertices, indices } = buildConvexRockVerticesAndIndices(
    xM,
    sM,
    groundYM,
    widthM,
    depthM,
    heightM,
  );
  return {
    id,
    type: 'convex',
    xM: normalizeZero(xM),
    sM: normalizeZero(sM),
    groundYM: normalizeZero(groundYM),
    widthM: normalizeZero(widthM),
    depthM: normalizeZero(depthM),
    heightM: normalizeZero(heightM),
    rotation: IDENTITY_QUAT,
    material,
    vertices,
    indices,
  };
}

/**
 * Builds the 7 standard Design Spec Section 8.2 gates at
 * `s = 4, 10, 14, 20, 28, 36, 40m` (`isGoal: s === 40`),
 * `widthM: 4.0`, `minHeightM: groundHeight(s) - 0.2`, `maxHeightM: null`.
 */
export function buildStandardGates(terrain: CourseTerrain): readonly GateSpec[] {
  return STANDARD_GATE_S_M.map((sM, index) => {
    const groundY = getTerrainGroundHeightM(terrain, sM);
    const groundMm = roundHalfAwayFromZero(groundY * 1000);
    const minHeightM = normalizeZero((groundMm - 200) / 1000);
    const isGoal = sM === COURSE_SCORING_LENGTH_M;
    return {
      index,
      id: isGoal ? 'goal' : `gate-${index + 1}`,
      sM: normalizeZero(sM),
      center: [0, groundY, normalizeZero(-sM)],
      normal: FORWARD_DIR,
      widthM: COURSE_WIDTH_M,
      minHeightM,
      maxHeightM: null,
      isGoal,
    };
  });
}

function getObstacleBounds(obs: ObstacleSpec): {
  minX: number;
  maxX: number;
  minS: number;
  maxS: number;
} {
  return {
    minX: obs.xM - obs.widthM / 2,
    maxX: obs.xM + obs.widthM / 2,
    minS: obs.sM - obs.depthM / 2,
    maxS: obs.sM + obs.depthM / 2,
  };
}

/**
 * Validates course obstacle geometry per Design Spec Section 8.2:
 * 1. All obstacle X edges lie within `[-halfWidth, +halfWidth]` (`[-2, +2]`).
 * 2. No longitudinal s-interval overlap between any pair of obstacles.
 * 3. Rock zone obstacles (`type === 'convex'` or s-interval intersecting `[28, 36]`)
 *    leave a strictly positive passable corridor on at least one side (`> 0`).
 */
export function validateCourseGeometry(course: CourseJson): CourseGeometryValidationResult {
  const errors: string[] = [];
  const halfWidth = course.widthM / 2;
  const obstacles = course.obstacles;

  const boundsList = obstacles.map((obs) => ({
    obs,
    bounds: getObstacleBounds(obs),
  }));

  // 1. Check all obstacle X edges within [-halfWidth, +halfWidth]
  for (let i = 0; i < boundsList.length; i++) {
    const { obs, bounds } = boundsList[i]!;
    if (bounds.minX < -halfWidth - GEOMETRY_EPSILON_M || bounds.maxX > halfWidth + GEOMETRY_EPSILON_M) {
      errors.push(
        `Obstacle "${obs.id}" X range [${bounds.minX}, ${bounds.maxX}] exceeds course bounds [${-halfWidth}, ${halfWidth}]`,
      );
    }
    if (obs.type === 'convex') {
      for (let v = 0; v < obs.vertices.length; v++) {
        const vx = obs.vertices[v]![0];
        if (vx < -halfWidth - GEOMETRY_EPSILON_M || vx > halfWidth + GEOMETRY_EPSILON_M) {
          errors.push(
            `Convex obstacle "${obs.id}" vertex ${v} X=${vx} exceeds course bounds [${-halfWidth}, ${halfWidth}]`,
          );
        }
      }
    }
  }

  // 2. Check no s-interval overlap between any two obstacles
  for (let i = 0; i < boundsList.length; i++) {
    const a = boundsList[i]!;
    for (let j = i + 1; j < boundsList.length; j++) {
      const b = boundsList[j]!;
      const overlaps =
        a.bounds.minS < b.bounds.maxS - GEOMETRY_EPSILON_M &&
        b.bounds.minS < a.bounds.maxS - GEOMETRY_EPSILON_M;
      if (overlaps) {
        errors.push(
          `Obstacles "${a.obs.id}" [${a.bounds.minS}, ${a.bounds.maxS}] and "${b.obs.id}" [${b.bounds.minS}, ${b.bounds.maxS}] overlap in s`,
        );
      }
    }
  }

  // 3. Check rock zone passable corridor width > 0
  let minRockPassableGapM: number | null = null;
  for (let i = 0; i < boundsList.length; i++) {
    const { obs, bounds } = boundsList[i]!;
    const inRockZone =
      obs.type === 'convex' ||
      (bounds.maxS > 28 + GEOMETRY_EPSILON_M && bounds.minS < 36 - GEOMETRY_EPSILON_M);
    if (!inRockZone) {
      continue;
    }
    const leftGap = bounds.minX - -halfWidth;
    const rightGap = halfWidth - bounds.maxX;
    const passableGap = normalizeZero(Math.max(leftGap, rightGap));
    if (minRockPassableGapM === null || passableGap < minRockPassableGapM) {
      minRockPassableGapM = passableGap;
    }
    if (!(passableGap > GEOMETRY_EPSILON_M)) {
      errors.push(
        `Rock-zone obstacle "${obs.id}" has no passable corridor (leftGap=${leftGap}, rightGap=${rightGap})`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    minRockPassableGapM,
  };
}
