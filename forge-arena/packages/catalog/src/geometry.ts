/**
 * Pure deterministic part/joint geometry, volume, mass, cost, local inertia,
 * collider shape, and motor output port calculations per FORGE ARENA Design Spec v1.3
 * Sections 3.2, 4, and 5.
 *
 * Reuses `boxInertia`, `cylinderXInertia`, and `sphereInertia` from `@forge-arena/math`.
 * Zero dependency on DOM, Three.js, Node builtins, wall-clock time, or Math.random.
 */

import {
  assertFinite,
  boxInertia,
  cylinderXInertia,
  sphereInertia,
  type Mat3,
  type ReadonlyVec3,
  type Vec3,
} from '@forge-arena/math';

import {
  BATTERIES,
  COMPUTERS,
  FIXED_JOINT_SPEC,
  GEAR_UNITS,
  HINGE_JOINT_SPEC,
  MATERIALS,
  MOTORS,
  SENSOR_ACCESSORY_SPEC,
  SLIDER_S1_SPEC,
  SPRING_DAMPER_SPEC,
  WHEELS,
  ceilRationalToNumber,
  computeSpringDamperCostCr,
  computeSpringDamperMassKg,
  decimalToRational,
  type BatterySku,
  type ComputerSku,
  type ContactClass,
  type GearRatio,
  type MaterialId,
  type MotorSku,
  type WheelSku,
} from './catalog-data';

export type ColliderShapeSpec =
  | { readonly kind: 'box'; readonly halfExtents: Vec3 }
  | { readonly kind: 'cylinderX'; readonly length: number; readonly radius: number };

export interface BoxPartInput {
  readonly kind: 'box';
  readonly material: MaterialId;
  readonly size: ReadonlyVec3;
}

export interface TubePartInput {
  readonly kind: 'tube';
  readonly material: MaterialId;
  readonly length: number;
  readonly outerRadius: number;
  readonly wall: number;
}

export interface WheelPartInput {
  readonly kind: 'wheel';
  readonly sku: WheelSku;
}

export interface MotorPartInput {
  readonly kind: 'motor';
  readonly sku: MotorSku;
  readonly ratio: GearRatio;
}

export interface BatteryPartInput {
  readonly kind: 'battery';
  readonly sku: BatterySku;
}

export interface ComputerPartInput {
  readonly kind: 'computer';
  readonly sku: ComputerSku;
}

export interface BallastPartInput {
  readonly kind: 'ballast';
  readonly size: ReadonlyVec3;
}

export type CatalogPartInput =
  | BoxPartInput
  | TubePartInput
  | WheelPartInput
  | MotorPartInput
  | BatteryPartInput
  | ComputerPartInput
  | BallastPartInput;

export interface SpringDamperInput {
  readonly k: number;
  readonly c: number;
  readonly rest?: number;
}

export type CatalogJointInput =
  | { readonly kind: 'fixed' }
  | { readonly kind: 'hinge' }
  | { readonly kind: 'slider'; readonly spring?: SpringDamperInput | null };

export interface CatalogMachineBudgetInput {
  readonly parts: readonly CatalogPartInput[];
  readonly joints: readonly CatalogJointInput[];
  readonly sensors: readonly unknown[];
}

export interface PartPhysicalProperties {
  readonly kind: CatalogPartInput['kind'];
  /** Solid material volume (m^3). */
  readonly volumeM3: number;
  /** Collision shape volume (m^3); for tubes this is the outer solid cylinder. */
  readonly colliderVolumeM3: number;
  /** Part mass (kg). */
  readonly massKg: number;
  /** Part integer cost (cr). */
  readonly costCr: number;
  /** Local inertia tensor about the part COM (row-major 3x3, kg*m^2). */
  readonly inertia: Mat3;
  /** Local collision shape definition. */
  readonly collider: ColliderShapeSpec;
  /** Surface contact friction class. */
  readonly contactClass: ContactClass;
  /** Local axis-aligned bounding dimensions [sx, sy, sz] (m). */
  readonly sizeM: Vec3;
  /** Local output port position [sizeX/2, 0, 0] (m) for motor parts only. */
  readonly outputPortLocalM?: Vec3;
}

export interface FastenerJointPhysicalProperties {
  readonly kind: 'fixed' | 'hinge';
  readonly totalMassKg: number;
  readonly perAnchorMassKg: number;
  readonly costCr: number;
  readonly equivalentSphereRadiusM: number;
  readonly perAnchorInertia: Mat3;
}

export interface SliderSubBodyProperties {
  readonly massKg: number;
  readonly lengthM: number;
  readonly outerRadiusM: number;
  readonly innerRadiusM: number;
  readonly volumeM3: number;
  readonly colliderVolumeM3: number;
  readonly inertia: Mat3;
  readonly collider: { readonly kind: 'cylinderX'; readonly length: number; readonly radius: number };
  readonly contactClass: ContactClass;
}

export interface SpringDamperPhysicalProperties {
  readonly totalMassKg: number;
  readonly perAnchorMassKg: number;
  readonly costCr: number;
  readonly equivalentSphereRadiusM: number;
  readonly perAnchorInertia: Mat3;
}

export interface SliderS1PhysicalProperties {
  readonly kind: 'slider';
  readonly sku: 'S1';
  readonly totalMassKg: number;
  readonly costCr: number;
  readonly initialSpanM: number;
  readonly strokeLimitM: readonly [number, number];
  readonly outer: SliderSubBodyProperties;
  readonly rod: SliderSubBodyProperties;
  readonly springDamper: SpringDamperPhysicalProperties | null;
}

export type JointPhysicalProperties =
  | FastenerJointPhysicalProperties
  | SliderS1PhysicalProperties;

export interface MachineBudgetSummary {
  readonly totalMassKg: number;
  readonly partsMassKg: number;
  readonly jointsMassKg: number;
  readonly totalCostCr: number;
  readonly partsCostCr: number;
  readonly jointsCostCr: number;
  readonly sensorsCostCr: number;
  readonly totalMotorRatedPowerW: number;
  readonly batteryEnergyJ: number;
  readonly batteryMaxPowerW: number;
}

function assertPositive(value: number, label: string): number {
  const v = assertFinite(value, label);
  if (!(v > 0)) {
    throw new RangeError(`${label} must be > 0, got ${v}`);
  }
  return v;
}

/**
 * Material part cost rule (Section 4): ceil(mass * pricePerKg).
 * Uses exact BigInt decimal rational multiplication to avoid IEEE-754 overshoot.
 */
export function computeMaterialPartCostCr(massKg: number, pricePerKgCr: number): number {
  const m = assertPositive(massKg, 'massKg');
  const p = assertPositive(pricePerKgCr, 'pricePerKgCr');
  const rm = decimalToRational(m);
  const rp = decimalToRational(p);
  return ceilRationalToNumber(rm.num * rp.num, rm.den * rp.den);
}

/**
 * Exact box/ballast material cost: ceil(sx * sy * sz * densityKgM3 * pricePerKgCr).
 * Multiplies all 5 factors as exact BigInt decimal rationals so e.g.
 * AL6061 [0.1, 0.1, 0.5] -> 0.1 * 0.1 * 0.5 * 2700 * 8 === 108 cr (not 109).
 */
export function computeBoxMaterialCostCr(
  sx: number,
  sy: number,
  sz: number,
  densityKgM3: number,
  pricePerKgCr: number,
): number {
  const rx = decimalToRational(assertPositive(sx, 'size[0]'));
  const ry = decimalToRational(assertPositive(sy, 'size[1]'));
  const rz = decimalToRational(assertPositive(sz, 'size[2]'));
  const rd = decimalToRational(assertPositive(densityKgM3, 'densityKgM3'));
  const rp = decimalToRational(assertPositive(pricePerKgCr, 'pricePerKgCr'));
  const num = rx.num * ry.num * rz.num * rd.num * rp.num;
  const den = rx.den * ry.den * rz.den * rd.den * rp.den;
  return ceilRationalToNumber(num, den);
}

/** Exact box volume (m^3). */
export function computeBoxVolumeM3(size: ReadonlyVec3): number {
  const sx = assertPositive(size[0], 'size[0]');
  const sy = assertPositive(size[1], 'size[1]');
  const sz = assertPositive(size[2], 'size[2]');
  return sx * sy * sz;
}

/** Exact hollow tube solid volume (m^3): pi * (ro^2 - ri^2) * length. */
export function computeTubeVolumeM3(
  length: number,
  outerRadius: number,
  wall: number,
): number {
  const len = assertPositive(length, 'length');
  const ro = assertPositive(outerRadius, 'outerRadius');
  const w = assertPositive(wall, 'wall');
  if (!(w < ro)) {
    throw new RangeError(`Tube wall must be < outerRadius, got wall=${w}, outerRadius=${ro}`);
  }
  const ri = ro - w;
  return Math.PI * (ro * ro - ri * ri) * len;
}

/** Exact solid cylinder volume (m^3): pi * r^2 * length. */
export function computeCylinderVolumeM3(length: number, radius: number): number {
  const len = assertPositive(length, 'length');
  const r = assertPositive(radius, 'radius');
  return Math.PI * r * r * len;
}

/**
 * Exact motor + gear housing size [sx, sy, sz] (m) per Section 4:
 * X dimension = baseSizeM[0] + (0.02 + 0.001 * ratio).
 * Computed in integer millimeters to match the decimal spec without IEEE-754 drift.
 */
export function computeMotorHousingSizeM(sku: MotorSku, ratio: GearRatio): Vec3 {
  const motor = MOTORS[sku];
  const baseXMm = Math.round(motor.baseSizeM[0] * 1000);
  const totalXM = (baseXMm + 20 + ratio) / 1000;
  return [totalXM, motor.baseSizeM[1], motor.baseSizeM[2]];
}

/** Motor output port in motor local coordinates: [sizeX / 2, 0, 0] (Section 3.2 & 4). */
export function computeMotorOutputPortLocalM(sku: MotorSku, ratio: GearRatio): Vec3 {
  const [sx] = computeMotorHousingSizeM(sku, ratio);
  return [sx / 2, 0, 0];
}

export function computeBoxGeometry(
  material: MaterialId,
  size: ReadonlyVec3,
): PartPhysicalProperties {
  const mat = MATERIALS[material];
  const sx = assertPositive(size[0], 'size[0]');
  const sy = assertPositive(size[1], 'size[1]');
  const sz = assertPositive(size[2], 'size[2]');
  const volumeM3 = sx * sy * sz;
  const massKg = volumeM3 * mat.densityKgM3;
  const costCr = computeBoxMaterialCostCr(sx, sy, sz, mat.densityKgM3, mat.pricePerKgCr);
  return {
    kind: 'box',
    volumeM3,
    colliderVolumeM3: volumeM3,
    massKg,
    costCr,
    inertia: boxInertia(massKg, sx, sy, sz),
    collider: { kind: 'box', halfExtents: [sx / 2, sy / 2, sz / 2] },
    contactClass: mat.contactClass,
    sizeM: [sx, sy, sz],
  };
}

/** Ballast has identical volume, density, cost, and contact class to STEEL (Section 3.2). */
export function computeBallastGeometry(size: ReadonlyVec3): PartPhysicalProperties {
  const steel = MATERIALS.STEEL;
  const sx = assertPositive(size[0], 'size[0]');
  const sy = assertPositive(size[1], 'size[1]');
  const sz = assertPositive(size[2], 'size[2]');
  const volumeM3 = sx * sy * sz;
  const massKg = volumeM3 * steel.densityKgM3;
  const costCr = computeBoxMaterialCostCr(sx, sy, sz, steel.densityKgM3, steel.pricePerKgCr);
  return {
    kind: 'ballast',
    volumeM3,
    colliderVolumeM3: volumeM3,
    massKg,
    costCr,
    inertia: boxInertia(massKg, sx, sy, sz),
    collider: { kind: 'box', halfExtents: [sx / 2, sy / 2, sz / 2] },
    contactClass: steel.contactClass,
    sizeM: [sx, sy, sz],
  };
}

export function computeTubeGeometry(
  material: MaterialId,
  length: number,
  outerRadius: number,
  wall: number,
): PartPhysicalProperties {
  const mat = MATERIALS[material];
  const len = assertPositive(length, 'length');
  const ro = assertPositive(outerRadius, 'outerRadius');
  const w = assertPositive(wall, 'wall');
  if (!(w < ro)) {
    throw new RangeError(`Tube wall must be < outerRadius, got wall=${w}, outerRadius=${ro}`);
  }
  const ri = ro - w;
  const volumeM3 = Math.PI * (ro * ro - ri * ri) * len;
  const colliderVolumeM3 = Math.PI * ro * ro * len;
  const massKg = volumeM3 * mat.densityKgM3;
  const costCr = computeMaterialPartCostCr(massKg, mat.pricePerKgCr);
  const diameter = 2 * ro;
  return {
    kind: 'tube',
    volumeM3,
    colliderVolumeM3,
    massKg,
    costCr,
    inertia: cylinderXInertia(massKg, len, ro, ri),
    collider: { kind: 'cylinderX', length: len, radius: ro },
    contactClass: mat.contactClass,
    sizeM: [len, diameter, diameter],
  };
}

export function computeWheelGeometry(sku: WheelSku): PartPhysicalProperties {
  const wheel = WHEELS[sku];
  const volumeM3 = Math.PI * wheel.radiusM * wheel.radiusM * wheel.widthM;
  const diameter = 2 * wheel.radiusM;
  return {
    kind: 'wheel',
    volumeM3,
    colliderVolumeM3: volumeM3,
    massKg: wheel.massKg,
    costCr: wheel.costCr,
    inertia: cylinderXInertia(wheel.massKg, wheel.widthM, wheel.radiusM, 0),
    collider: { kind: 'cylinderX', length: wheel.widthM, radius: wheel.radiusM },
    contactClass: wheel.contactClass,
    sizeM: [wheel.widthM, diameter, diameter],
  };
}

export function computeMotorGeometry(
  sku: MotorSku,
  ratio: GearRatio,
): PartPhysicalProperties {
  const motor = MOTORS[sku];
  const gear = GEAR_UNITS[ratio];
  const [sx, sy, sz] = computeMotorHousingSizeM(sku, ratio);
  const volumeM3 = sx * sy * sz;
  // Exact 1e-6 kg rounding eliminates binary float noise like 0.55 + 0.08 = 0.6300000000000001
  const massKg = Math.round((motor.massKg + gear.extraMassKg) * 1_000_000) / 1_000_000;
  const costCr = motor.costCr + gear.extraCostCr;
  return {
    kind: 'motor',
    volumeM3,
    colliderVolumeM3: volumeM3,
    massKg,
    costCr,
    inertia: boxInertia(massKg, sx, sy, sz),
    collider: { kind: 'box', halfExtents: [sx / 2, sy / 2, sz / 2] },
    contactClass: motor.contactClass,
    sizeM: [sx, sy, sz],
    outputPortLocalM: [sx / 2, 0, 0],
  };
}

export function computeBatteryGeometry(sku: BatterySku): PartPhysicalProperties {
  const bat = BATTERIES[sku];
  const [sx, sy, sz] = bat.sizeM;
  const volumeM3 = sx * sy * sz;
  return {
    kind: 'battery',
    volumeM3,
    colliderVolumeM3: volumeM3,
    massKg: bat.massKg,
    costCr: bat.costCr,
    inertia: boxInertia(bat.massKg, sx, sy, sz),
    collider: { kind: 'box', halfExtents: [sx / 2, sy / 2, sz / 2] },
    contactClass: bat.contactClass,
    sizeM: [sx, sy, sz],
  };
}

export function computeComputerGeometry(sku: ComputerSku): PartPhysicalProperties {
  const comp = COMPUTERS[sku];
  const [sx, sy, sz] = comp.sizeM;
  const volumeM3 = sx * sy * sz;
  return {
    kind: 'computer',
    volumeM3,
    colliderVolumeM3: volumeM3,
    massKg: comp.massKg,
    costCr: comp.costCr,
    inertia: boxInertia(comp.massKg, sx, sy, sz),
    collider: { kind: 'box', halfExtents: [sx / 2, sy / 2, sz / 2] },
    contactClass: comp.contactClass,
    sizeM: [sx, sy, sz],
  };
}

/** Dispatches geometry, mass, cost, inertia, and collider calculation for any part kind. */
export function computePartProperties(part: CatalogPartInput): PartPhysicalProperties {
  switch (part.kind) {
    case 'box':
      return computeBoxGeometry(part.material, part.size);
    case 'tube':
      return computeTubeGeometry(part.material, part.length, part.outerRadius, part.wall);
    case 'wheel':
      return computeWheelGeometry(part.sku);
    case 'motor':
      return computeMotorGeometry(part.sku, part.ratio);
    case 'battery':
      return computeBatteryGeometry(part.sku);
    case 'computer':
      return computeComputerGeometry(part.sku);
    case 'ballast':
      return computeBallastGeometry(part.size);
  }
}

export function computeFixedJointProperties(): FastenerJointPhysicalProperties {
  return {
    kind: 'fixed',
    totalMassKg: FIXED_JOINT_SPEC.totalMassKg,
    perAnchorMassKg: FIXED_JOINT_SPEC.perAnchorMassKg,
    costCr: FIXED_JOINT_SPEC.costCr,
    equivalentSphereRadiusM: FIXED_JOINT_SPEC.equivalentSphereRadiusM,
    perAnchorInertia: sphereInertia(
      FIXED_JOINT_SPEC.perAnchorMassKg,
      FIXED_JOINT_SPEC.equivalentSphereRadiusM,
    ),
  };
}

export function computeHingeJointProperties(): FastenerJointPhysicalProperties {
  return {
    kind: 'hinge',
    totalMassKg: HINGE_JOINT_SPEC.totalMassKg,
    perAnchorMassKg: HINGE_JOINT_SPEC.perAnchorMassKg,
    costCr: HINGE_JOINT_SPEC.costCr,
    equivalentSphereRadiusM: HINGE_JOINT_SPEC.equivalentSphereRadiusM,
    perAnchorInertia: sphereInertia(
      HINGE_JOINT_SPEC.perAnchorMassKg,
      HINGE_JOINT_SPEC.equivalentSphereRadiusM,
    ),
  };
}

export function computeSpringDamperProperties(
  spring: SpringDamperInput,
): SpringDamperPhysicalProperties {
  const totalMassKg = computeSpringDamperMassKg(spring.k, spring.c);
  const perAnchorMassKg = totalMassKg / 2;
  const costCr = computeSpringDamperCostCr(spring.k, spring.c);
  const r = SPRING_DAMPER_SPEC.equivalentSphereRadiusM;
  return {
    totalMassKg,
    perAnchorMassKg,
    costCr,
    equivalentSphereRadiusM: r,
    perAnchorInertia: sphereInertia(perAnchorMassKg, r),
  };
}

export function computeSliderS1Properties(
  spring?: SpringDamperInput | null,
): SliderS1PhysicalProperties {
  const outerSpec = SLIDER_S1_SPEC.outer;
  const rodSpec = SLIDER_S1_SPEC.rod;

  const outerVolumeM3 =
    Math.PI *
    (outerSpec.outerRadiusM * outerSpec.outerRadiusM -
      outerSpec.innerRadiusM * outerSpec.innerRadiusM) *
    outerSpec.lengthM;
  const outerColliderVolumeM3 =
    Math.PI * outerSpec.outerRadiusM * outerSpec.outerRadiusM * outerSpec.lengthM;

  const rodVolumeM3 = Math.PI * rodSpec.outerRadiusM * rodSpec.outerRadiusM * rodSpec.lengthM;

  const springDamper = spring != null ? computeSpringDamperProperties(spring) : null;

  return {
    kind: 'slider',
    sku: 'S1',
    totalMassKg: SLIDER_S1_SPEC.totalMassKg + (springDamper ? springDamper.totalMassKg : 0),
    costCr: SLIDER_S1_SPEC.costCr + (springDamper ? springDamper.costCr : 0),
    initialSpanM: SLIDER_S1_SPEC.initialSpanM,
    strokeLimitM: SLIDER_S1_SPEC.strokeLimitM,
    outer: {
      massKg: outerSpec.massKg,
      lengthM: outerSpec.lengthM,
      outerRadiusM: outerSpec.outerRadiusM,
      innerRadiusM: outerSpec.innerRadiusM,
      volumeM3: outerVolumeM3,
      colliderVolumeM3: outerColliderVolumeM3,
      inertia: cylinderXInertia(
        outerSpec.massKg,
        outerSpec.lengthM,
        outerSpec.outerRadiusM,
        outerSpec.innerRadiusM,
      ),
      collider: {
        kind: 'cylinderX',
        length: outerSpec.lengthM,
        radius: outerSpec.outerRadiusM,
      },
      contactClass: outerSpec.contactClass,
    },
    rod: {
      massKg: rodSpec.massKg,
      lengthM: rodSpec.lengthM,
      outerRadiusM: rodSpec.outerRadiusM,
      innerRadiusM: rodSpec.innerRadiusM,
      volumeM3: rodVolumeM3,
      colliderVolumeM3: rodVolumeM3,
      inertia: cylinderXInertia(rodSpec.massKg, rodSpec.lengthM, rodSpec.outerRadiusM, 0),
      collider: {
        kind: 'cylinderX',
        length: rodSpec.lengthM,
        radius: rodSpec.outerRadiusM,
      },
      contactClass: rodSpec.contactClass,
    },
    springDamper,
  };
}

export function computeJointProperties(joint: CatalogJointInput): JointPhysicalProperties {
  switch (joint.kind) {
    case 'fixed':
      return computeFixedJointProperties();
    case 'hinge':
      return computeHingeJointProperties();
    case 'slider':
      return computeSliderS1Properties(joint.spring);
  }
}

/**
 * Computes total machine mass, cost, motor rated power, and battery limits
 * across all parts, joints, spring-dampers, and sensors (Sections 4, 8.1, 13).
 */
export function computeMachineMassAndCost(
  machine: CatalogMachineBudgetInput,
): MachineBudgetSummary {
  let partsMassKg = 0;
  let partsCostCr = 0;
  let totalMotorRatedPowerW = 0;
  let batteryEnergyJ = 0;
  let batteryMaxPowerW = 0;

  for (let i = 0; i < machine.parts.length; i++) {
    const part = machine.parts[i]!;
    const props = computePartProperties(part);
    partsMassKg += props.massKg;
    partsCostCr += props.costCr;

    if (part.kind === 'motor') {
      totalMotorRatedPowerW += MOTORS[part.sku].ratedPowerW;
    } else if (part.kind === 'battery') {
      const bat = BATTERIES[part.sku];
      batteryEnergyJ += bat.energyJ;
      batteryMaxPowerW += bat.maxPowerW;
    }
  }

  let jointsMassKg = 0;
  let jointsCostCr = 0;
  for (let i = 0; i < machine.joints.length; i++) {
    const joint = machine.joints[i]!;
    const jProps = computeJointProperties(joint);
    jointsMassKg += jProps.totalMassKg;
    jointsCostCr += jProps.costCr;
  }

  const sensorsCostCr = machine.sensors.length * SENSOR_ACCESSORY_SPEC.costCr;

  return {
    totalMassKg: partsMassKg + jointsMassKg,
    partsMassKg,
    jointsMassKg,
    totalCostCr: partsCostCr + jointsCostCr + sensorsCostCr,
    partsCostCr,
    jointsCostCr,
    sensorsCostCr,
    totalMotorRatedPowerW,
    batteryEnergyJ,
    batteryMaxPowerW,
  };
}
