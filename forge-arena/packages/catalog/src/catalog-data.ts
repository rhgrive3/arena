/**
 * FORGE ARENA Catalog Data (ground-1.1) per Design Spec v1.3 Sections 3.2, 4, 6.3.
 *
 * Pure deterministic data module: zero dependency on DOM, Three.js, Node builtins,
 * wall-clock time, or Math.random.
 */

import { sha256Hex, type ReadonlyVec3 } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';

export const CATALOG_VERSION = 'ground-1.1' as const;

export type MaterialId = 'AL6061' | 'STEEL' | 'HDPE';
export type ContactClass =
  | 'rubber'
  | 'metal'
  | 'polymer'
  | 'asphalt'
  | 'gravel'
  | 'wet'
  | 'rock';

export type WheelSku = 'W140' | 'W090' | 'W210';
export type BatterySku = 'B200' | 'B100' | 'B30' | 'B50';
export type ComputerSku = 'C1';
export type MotorSku = 'M200' | 'M400';
export type GearRatio = 1 | 3 | 5 | 10 | 15 | 20;
export const V14_CATALOG_VERSION = 'ground-1.2' as const;
export const V14_GEAR_RATIOS = [10, 15, 20] as const;

// Common minimum/maximum manufacturing dimensions (Sections 3.2 & 4)
export const MIN_BOX_SIDE_M = 0.015;
export const MAX_BOX_SIDE_M = 1.5;
export const MIN_TUBE_LENGTH_M = 0.03;
export const MAX_TUBE_LENGTH_M = 1.5;
export const MIN_TUBE_RADIUS_M = 0.01;
export const MAX_TUBE_RADIUS_M = 0.12;
export const MIN_TUBE_WALL_M = 0.003;

// Gear unit housing extension formula constants (Section 4): 0.02 + 0.001 * ratio
export const GEAR_HOUSING_BASE_EXTRA_X_M = 0.02;
export const GEAR_HOUSING_RATIO_SLOPE_X_M = 0.001;

// Default contact restitution cap (Section 6.3)
export const DEFAULT_RESTITUTION = 0.05;

export interface MaterialSpec {
  readonly id: MaterialId;
  readonly densityKgM3: number;
  readonly pricePerKgCr: number;
  readonly volumePriceCrM3: number;
  readonly refStrengthMpa: number;
  readonly contactClass: ContactClass;
}

export interface WheelSpec {
  readonly sku: WheelSku;
  readonly radiusM: number;
  readonly widthM: number;
  readonly massKg: number;
  readonly costCr: number;
  readonly contactClass: 'rubber';
}

export interface BatterySpec {
  readonly sku: BatterySku;
  readonly sizeM: ReadonlyVec3;
  readonly massKg: number;
  readonly costCr: number;
  readonly energyJ: number;
  readonly energyWh: number;
  readonly voltageV: number;
  readonly maxPowerW: number;
  readonly contactClass: ContactClass;
}

export interface ComputerSpec {
  readonly sku: ComputerSku;
  readonly sizeM: ReadonlyVec3;
  readonly massKg: number;
  readonly costCr: number;
  readonly powerW: number;
  readonly contactClass: ContactClass;
}

export interface MotorSpec {
  readonly sku: MotorSku;
  readonly baseSizeM: ReadonlyVec3;
  readonly massKg: number;
  readonly costCr: number;
  readonly ratedPowerW: number;
  readonly voltageV: number;
  readonly noLoadRpmApprox: number;
  readonly maxTorqueNm: number;
  readonly resistanceOhm: number;
  readonly kt: number;
  readonly ke: number;
  readonly contactClass: ContactClass;
}

export interface GearUnitSpec {
  readonly ratio: GearRatio;
  readonly extraMassKg: number;
  readonly extraCostCr: number;
  readonly efficiency: number;
  readonly extraLengthXM: number;
}

export interface FastenerJointSpec {
  readonly kind: 'fixed' | 'hinge';
  readonly costCr: number;
  readonly totalMassKg: number;
  readonly perAnchorMassKg: number;
  readonly equivalentSphereRadiusM: number;
  readonly bearingResistanceMaxNm?: number;
}

export interface SliderComponentSpec {
  readonly massKg: number;
  readonly lengthM: number;
  readonly outerRadiusM: number;
  readonly innerRadiusM: number;
  readonly contactClass: ContactClass;
}

export interface SliderS1Spec {
  readonly sku: 'S1';
  readonly costCr: number;
  readonly totalMassKg: number;
  readonly initialSpanM: number;
  readonly strokeLimitM: readonly [number, number];
  readonly outer: SliderComponentSpec;
  readonly rod: SliderComponentSpec;
}

export interface SensorAccessorySpec {
  readonly costCr: number;
  readonly massKg: number;
}

export interface SpringDamperFormulaSpec {
  readonly baseMassKg: number;
  readonly kMassCoeff: number;
  readonly cMassCoeff: number;
  readonly baseCostCr: number;
  readonly kCostCoeff: number;
  readonly cCostCoeff: number;
  readonly minK: number;
  readonly maxK: number;
  readonly minC: number;
  readonly maxC: number;
  readonly restM: number;
  readonly equivalentSphereRadiusM: number;
}

export const MATERIAL_IDS: readonly MaterialId[] = ['AL6061', 'STEEL', 'HDPE'];

export const MATERIALS: Readonly<Record<MaterialId, MaterialSpec>> = {
  AL6061: {
    id: 'AL6061',
    densityKgM3: 2700,
    pricePerKgCr: 8,
    volumePriceCrM3: 21600,
    refStrengthMpa: 240,
    contactClass: 'metal',
  },
  STEEL: {
    id: 'STEEL',
    densityKgM3: 7850,
    pricePerKgCr: 2,
    volumePriceCrM3: 15700,
    refStrengthMpa: 250,
    contactClass: 'metal',
  },
  HDPE: {
    id: 'HDPE',
    densityKgM3: 950,
    pricePerKgCr: 30,
    volumePriceCrM3: 28500,
    refStrengthMpa: 25,
    contactClass: 'polymer',
  },
};

export const WHEEL_SKUS: readonly WheelSku[] = ['W090', 'W140', 'W210'];

export const WHEELS: Readonly<Record<WheelSku, WheelSpec>> = {
  W140: {
    sku: 'W140',
    radiusM: 0.14,
    widthM: 0.08,
    massKg: 0.85,
    costCr: 32,
    contactClass: 'rubber',
  },
  W090: {
    sku: 'W090',
    radiusM: 0.09,
    widthM: 0.055,
    massKg: 0.4,
    costCr: 19,
    contactClass: 'rubber',
  },
  W210: {
    sku: 'W210',
    radiusM: 0.21,
    widthM: 0.11,
    massKg: 1.8,
    costCr: 60,
    contactClass: 'rubber',
  },
};

export const BATTERY_SKUS: readonly BatterySku[] = ['B30', 'B50', 'B100', 'B200'];

export const BATTERIES: Readonly<Record<BatterySku, BatterySpec>> = {
  B200: {
    sku: 'B200',
    sizeM: [0.16, 0.1, 0.2],
    massKg: 1.6,
    costCr: 95,
    energyJ: 720000,
    energyWh: 200,
    voltageV: 24,
    maxPowerW: 2000,
    contactClass: 'polymer',
  },
  B100: {
    sku: 'B100',
    sizeM: [0.12, 0.08, 0.16],
    massKg: 0.85,
    costCr: 60,
    energyJ: 360000,
    energyWh: 100,
    voltageV: 24,
    maxPowerW: 1000,
    contactClass: 'polymer',
  },
  B30: {
    sku: 'B30',
    sizeM: [0.1, 0.06, 0.12],
    massKg: 0.45,
    costCr: 40,
    energyJ: 108000,
    energyWh: 30,
    voltageV: 24,
    maxPowerW: 1000,
    contactClass: 'polymer',
  },
  B50: {
    sku: 'B50',
    sizeM: [0.12, 0.08, 0.16],
    massKg: 0.85,
    costCr: 72,
    energyJ: 180000,
    energyWh: 50,
    voltageV: 24,
    maxPowerW: 2000,
    contactClass: 'polymer',
  },
};

export const COMPUTER_SKUS: readonly ComputerSku[] = ['C1'];

export const COMPUTERS: Readonly<Record<ComputerSku, ComputerSpec>> = {
  C1: {
    sku: 'C1',
    sizeM: [0.08, 0.03, 0.06],
    massKg: 0.12,
    costCr: 15,
    powerW: 2,
    contactClass: 'polymer',
  },
};

export const MOTOR_SKUS: readonly MotorSku[] = ['M200', 'M400'];

export const MOTORS: Readonly<Record<MotorSku, MotorSpec>> = {
  M200: {
    sku: 'M200',
    baseSizeM: [0.05, 0.05, 0.06],
    massKg: 0.3,
    costCr: 40,
    ratedPowerW: 200,
    voltageV: 24,
    noLoadRpmApprox: 6000,
    maxTorqueNm: 0.8,
    resistanceOhm: 0.7,
    kt: 0.0382,
    ke: 0.0382,
    contactClass: 'metal',
  },
  M400: {
    sku: 'M400',
    baseSizeM: [0.07, 0.06, 0.08],
    massKg: 0.55,
    costCr: 75,
    ratedPowerW: 400,
    voltageV: 24,
    noLoadRpmApprox: 6000,
    maxTorqueNm: 1.6,
    resistanceOhm: 0.35,
    kt: 0.0382,
    ke: 0.0382,
    contactClass: 'metal',
  },
};

export const GEAR_RATIOS: readonly GearRatio[] = [1, 3, 5, 10, 20];

/** Exact decimal housing X extension: 0.02 + 0.001 * ratio (m). */
export function computeGearExtraLengthXM(ratio: GearRatio): number {
  return (20 + ratio) / 1000;
}

export const GEAR_UNITS: Readonly<Record<GearRatio, GearUnitSpec>> = {
  1: {
    ratio: 1,
    extraMassKg: 0.05,
    extraCostCr: 5,
    efficiency: 0.95,
    extraLengthXM: 0.021,
  },
  3: {
    ratio: 3,
    extraMassKg: 0.08,
    extraCostCr: 8,
    efficiency: 0.92,
    extraLengthXM: 0.023,
  },
  5: {
    ratio: 5,
    extraMassKg: 0.12,
    extraCostCr: 12,
    efficiency: 0.9,
    extraLengthXM: 0.025,
  },
  10: {
    ratio: 10,
    extraMassKg: 0.18,
    extraCostCr: 18,
    efficiency: 0.87,
    extraLengthXM: 0.03,
  },
  15: {
    ratio: 15,
    extraMassKg: 0.24,
    extraCostCr: 24,
    efficiency: 0.85,
    extraLengthXM: 0.035,
  },
  20: {
    ratio: 20,
    extraMassKg: 0.3,
    extraCostCr: 30,
    efficiency: 0.82,
    extraLengthXM: 0.04,
  },
};

export const FIXED_JOINT_SPEC: FastenerJointSpec = {
  kind: 'fixed',
  costCr: 2,
  totalMassKg: 0.02,
  perAnchorMassKg: 0.01,
  equivalentSphereRadiusM: 0.01,
};

export const HINGE_JOINT_SPEC: FastenerJointSpec = {
  kind: 'hinge',
  costCr: 5,
  totalMassKg: 0.06,
  perAnchorMassKg: 0.03,
  equivalentSphereRadiusM: 0.01,
  bearingResistanceMaxNm: 0.01,
};

export const SLIDER_S1_SPEC: SliderS1Spec = {
  sku: 'S1',
  costCr: 20,
  totalMassKg: 0.48,
  initialSpanM: 0.3,
  strokeLimitM: [-0.06, 0.06],
  outer: {
    massKg: 0.24,
    lengthM: 0.2,
    outerRadiusM: 0.025,
    innerRadiusM: 0.014,
    contactClass: 'metal',
  },
  rod: {
    massKg: 0.24,
    lengthM: 0.19,
    outerRadiusM: 0.012,
    innerRadiusM: 0,
    contactClass: 'metal',
  },
};

export const SENSOR_ACCESSORY_SPEC: SensorAccessorySpec = {
  costCr: 2,
  massKg: 0,
};

export const SPRING_DAMPER_SPEC: SpringDamperFormulaSpec = {
  baseMassKg: 0.05,
  kMassCoeff: 0.00002,
  cMassCoeff: 0.0001,
  baseCostCr: 5,
  kCostCoeff: 0.002,
  cCostCoeff: 0.02,
  minK: 0,
  maxK: 5000,
  minC: 0,
  maxC: 300,
  restM: 0,
  equivalentSphereRadiusM: 0.01,
};

export const CONTACT_CLASSES: readonly ContactClass[] = [
  'rubber',
  'metal',
  'polymer',
  'asphalt',
  'gravel',
  'wet',
  'rock',
];

/** Contact friction coefficients per Section 6.3. */
export const CONTACT_FRICTION_MU: Readonly<Record<ContactClass, number>> = {
  rubber: 0.95,
  metal: 0.35,
  polymer: 0.3,
  asphalt: 0.85,
  gravel: 0.55,
  wet: 0.35,
  rock: 0.75,
};

/** Per-collider friction value sqrt(mu) for CoefficientCombineRule.Multiply (Section 6.3). */
export function computeColliderFriction(contactClass: ContactClass): number {
  return Math.sqrt(CONTACT_FRICTION_MU[contactClass]);
}

/** Effective pair contact friction sqrt(mu_a * mu_b) (Section 6.3). */
export function computePairFriction(a: ContactClass, b: ContactClass): number {
  return Math.sqrt(CONTACT_FRICTION_MU[a] * CONTACT_FRICTION_MU[b]);
}

/** Spring-damper additional mass: 0.05 + 0.00002*k + 0.0001*c (kg). */
export function computeSpringDamperMassKg(k: number, c: number): number {
  if (!Number.isFinite(k) || !Number.isFinite(c)) {
    throw new RangeError(`Spring-damper parameters must be finite: k=${k}, c=${c}`);
  }
  if (k < SPRING_DAMPER_SPEC.minK || k > SPRING_DAMPER_SPEC.maxK) {
    throw new RangeError(
      `Spring stiffness k must be in [${SPRING_DAMPER_SPEC.minK}, ${SPRING_DAMPER_SPEC.maxK}], got ${k}`,
    );
  }
  if (c < SPRING_DAMPER_SPEC.minC || c > SPRING_DAMPER_SPEC.maxC) {
    throw new RangeError(
      `Damper coefficient c must be in [${SPRING_DAMPER_SPEC.minC}, ${SPRING_DAMPER_SPEC.maxC}], got ${c}`,
    );
  }
  return (
    SPRING_DAMPER_SPEC.baseMassKg +
    SPRING_DAMPER_SPEC.kMassCoeff * k +
    SPRING_DAMPER_SPEC.cMassCoeff * c
  );
}

export interface ExactRational {
  readonly num: bigint;
  readonly den: bigint;
}

/**
 * Converts a finite JS number (via its ECMAScript shortest decimal string) to
 * an exact decimal rational num / den with den = 10^scale >= 1n.
 */
export function decimalToRational(value: number): ExactRational {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Expected finite number, got ${value}`);
  }
  if (value === 0) {
    return { num: 0n, den: 1n };
  }
  const str = value.toString();
  const negative = str.startsWith('-');
  const unsigned = negative ? str.slice(1) : str;
  const parts = unsigned.split(/[eE]/);
  const mantissa = parts[0]!;
  const exp = parts.length > 1 ? Number.parseInt(parts[1]!, 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  let digits: string;
  let fracDigits: number;
  if (dotIdx === -1) {
    digits = mantissa;
    fracDigits = 0;
  } else {
    digits = mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
    fracDigits = mantissa.length - dotIdx - 1;
  }
  let num = BigInt(digits);
  if (negative) {
    num = -num;
  }
  const netExp = exp - fracDigits;
  if (netExp >= 0) {
    return { num: num * 10n ** BigInt(netExp), den: 1n };
  }
  return { num, den: 10n ** BigInt(-netExp) };
}

/** Exact ceiling of a BigInt rational num / den (den > 0n) as a JS integer. */
export function ceilRationalToNumber(num: bigint, den: bigint): number {
  if (den <= 0n) {
    throw new RangeError('Rational denominator must be > 0');
  }
  if (num >= 0n) {
    return Number((num + den - 1n) / den);
  }
  return Number(num / den);
}

/**
 * Spring-damper cost: 5 + ceil(0.002*k + 0.02*c) (cr).
 * Evaluated with exact BigInt decimal rationals: ceil((2*k + 20*c) / 1000)
 * to eliminate IEEE-754 rounding overshoot (e.g. k=100, c=140 -> 5 + 3 = 8 cr).
 */
export function computeSpringDamperCostCr(k: number, c: number): number {
  if (!Number.isFinite(k) || !Number.isFinite(c)) {
    throw new RangeError(`Spring-damper parameters must be finite: k=${k}, c=${c}`);
  }
  if (k < SPRING_DAMPER_SPEC.minK || k > SPRING_DAMPER_SPEC.maxK) {
    throw new RangeError(
      `Spring stiffness k must be in [${SPRING_DAMPER_SPEC.minK}, ${SPRING_DAMPER_SPEC.maxK}], got ${k}`,
    );
  }
  if (c < SPRING_DAMPER_SPEC.minC || c > SPRING_DAMPER_SPEC.maxC) {
    throw new RangeError(
      `Damper coefficient c must be in [${SPRING_DAMPER_SPEC.minC}, ${SPRING_DAMPER_SPEC.maxC}], got ${c}`,
    );
  }
  const rk = decimalToRational(k);
  const rc = decimalToRational(c);
  const num = 2n * rk.num * rc.den + 20n * rc.num * rk.den;
  const den = 1000n * rk.den * rc.den;
  return SPRING_DAMPER_SPEC.baseCostCr + ceilRationalToNumber(num, den);
}

// Lookup & type-guard helpers
export function isMaterialId(value: string): value is MaterialId {
  return Object.prototype.hasOwnProperty.call(MATERIALS, value);
}

export function isWheelSku(value: string): value is WheelSku {
  return Object.prototype.hasOwnProperty.call(WHEELS, value);
}

export function isBatterySku(value: string): value is BatterySku {
  return Object.prototype.hasOwnProperty.call(BATTERIES, value);
}

export function isComputerSku(value: string): value is ComputerSku {
  return Object.prototype.hasOwnProperty.call(COMPUTERS, value);
}

export function isMotorSku(value: string): value is MotorSku {
  return Object.prototype.hasOwnProperty.call(MOTORS, value);
}

export function isGearRatio(value: number): value is GearRatio {
  return value === 1 || value === 3 || value === 5 || value === 10 || value === 15 || value === 20;
}

export function isContactClass(value: string): value is ContactClass {
  return Object.prototype.hasOwnProperty.call(CONTACT_FRICTION_MU, value);
}

/**
 * Full canonical catalog document hashed for CATALOG_HASH (Section 4 & 9).
 */
export const CATALOG_DATA = {
  version: CATALOG_VERSION,
  manufacturingLimits: {
    minBoxSideM: MIN_BOX_SIDE_M,
    maxBoxSideM: MAX_BOX_SIDE_M,
    minTubeLengthM: MIN_TUBE_LENGTH_M,
    maxTubeLengthM: MAX_TUBE_LENGTH_M,
    minTubeRadiusM: MIN_TUBE_RADIUS_M,
    maxTubeRadiusM: MAX_TUBE_RADIUS_M,
    minTubeWallM: MIN_TUBE_WALL_M,
  },
  materials: MATERIALS,
  wheels: WHEELS,
  batteries: BATTERIES,
  computers: COMPUTERS,
  motors: MOTORS,
  gearUnits: { 1: GEAR_UNITS[1], 3: GEAR_UNITS[3], 5: GEAR_UNITS[5], 10: GEAR_UNITS[10], 20: GEAR_UNITS[20] },
  gearHousingFormula: {
    baseExtraXM: GEAR_HOUSING_BASE_EXTRA_X_M,
    ratioSlopeXM: GEAR_HOUSING_RATIO_SLOPE_X_M,
  },
  joints: {
    fixed: FIXED_JOINT_SPEC,
    hinge: HINGE_JOINT_SPEC,
    sliderS1: SLIDER_S1_SPEC,
    springDamper: SPRING_DAMPER_SPEC,
  },
  sensor: SENSOR_ACCESSORY_SPEC,
  contactFrictionMu: CONTACT_FRICTION_MU,
  defaultRestitution: DEFAULT_RESTITUTION,
} as const;

/** Computes the deterministic JCS SHA-256 hash of a catalog object. */
export function computeCatalogHash(catalog: unknown = CATALOG_DATA): string {
  return sha256Hex(serializeJcs(catalog));
}

/** Canonical JCS string of CATALOG_DATA. */
export const CATALOG_CANONICAL_JSON: string = serializeJcs(CATALOG_DATA);

/** Deterministic SHA-256 hex digest of CATALOG_DATA in RFC 8785 JCS form. */
export const CATALOG_HASH: string = sha256Hex(CATALOG_CANONICAL_JSON);

/** Versioned candidate catalog; the legacy catalog digest above is unchanged. */
export const V14_CATALOG_DATA = {
  ...CATALOG_DATA, version: V14_CATALOG_VERSION,
  gearUnits: { 10: GEAR_UNITS[10], 15: GEAR_UNITS[15], 20: GEAR_UNITS[20] },
} as const;
