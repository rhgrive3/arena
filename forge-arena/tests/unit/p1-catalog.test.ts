import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { boxInertia, cylinderXInertia, sha256Hex, sphereInertia } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';

import {
  BATTERIES,
  CATALOG_CANONICAL_JSON,
  CATALOG_DATA,
  CATALOG_HASH,
  CATALOG_VERSION,
  COMPUTERS,
  CONTACT_FRICTION_MU,
  DEFAULT_RESTITUTION,
  FIXED_JOINT_SPEC,
  GEAR_RATIOS,
  GEAR_UNITS,
  HINGE_JOINT_SPEC,
  MATERIALS,
  MAX_BOX_SIDE_M,
  MAX_TUBE_LENGTH_M,
  MAX_TUBE_RADIUS_M,
  MIN_BOX_SIDE_M,
  MIN_TUBE_LENGTH_M,
  MIN_TUBE_RADIUS_M,
  MIN_TUBE_WALL_M,
  MOTORS,
  SENSOR_ACCESSORY_SPEC,
  SLIDER_S1_SPEC,
  SPRING_DAMPER_SPEC,
  TERRAIN_OPEN_1_RULESET,
  TERRAIN_OPEN_1_RULESET_HASH,
  WHEELS,
  computeBallastGeometry,
  computeBatteryGeometry,
  computeBoxGeometry,
  computeCatalogHash,
  computeColliderFriction,
  computeComputerGeometry,
  computeFixedJointProperties,
  computeGearExtraLengthXM,
  computeHingeJointProperties,
  computeMachineMassAndCost,
  computeMotorGeometry,
  computeMotorHousingSizeM,
  computeMotorOutputPortLocalM,
  computePairFriction,
  computePartProperties,
  computeSliderS1Properties,
  computeSpringDamperCostCr,
  computeSpringDamperMassKg,
  computeSpringDamperProperties,
  computeTubeGeometry,
  computeWheelGeometry,
  type CatalogMachineBudgetInput,
  type GearRatio,
  type MotorSku,
} from '@forge-arena/catalog';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

describe('P1 Catalog Data, Geometry, Rulesets & Reference Rover Verification', () => {
  describe('Catalog version, manufacturing limits, and 3 materials', () => {
    it('exports CATALOG_VERSION = ground-1.1 and common manufacturing bounds', () => {
      expect(CATALOG_VERSION).toBe('ground-1.1');
      expect(MIN_BOX_SIDE_M).toBe(0.015);
      expect(MAX_BOX_SIDE_M).toBe(1.5);
      expect(MIN_TUBE_LENGTH_M).toBe(0.03);
      expect(MAX_TUBE_LENGTH_M).toBe(1.5);
      expect(MIN_TUBE_RADIUS_M).toBe(0.01);
      expect(MAX_TUBE_RADIUS_M).toBe(0.12);
      expect(MIN_TUBE_WALL_M).toBe(0.003);
      expect(DEFAULT_RESTITUTION).toBe(0.05);
    });

    it('defines AL6061, STEEL, and HDPE with exact spec Section 4 properties', () => {
      expect(MATERIALS.AL6061).toEqual({
        id: 'AL6061',
        densityKgM3: 2700,
        pricePerKgCr: 8,
        volumePriceCrM3: 21600,
        refStrengthMpa: 240,
        contactClass: 'metal',
      });
      expect(MATERIALS.STEEL).toEqual({
        id: 'STEEL',
        densityKgM3: 7850,
        pricePerKgCr: 2,
        volumePriceCrM3: 15700,
        refStrengthMpa: 250,
        contactClass: 'metal',
      });
      expect(MATERIALS.HDPE).toEqual({
        id: 'HDPE',
        densityKgM3: 950,
        pricePerKgCr: 30,
        volumePriceCrM3: 28500,
        refStrengthMpa: 25,
        contactClass: 'polymer',
      });
    });

    it('matches Section 4 1m x 15mm x 15mm square bar mass and rounded-up cost for all 3 materials', () => {
      const barSize = [1.0, 0.015, 0.015] as const;

      const hdpe = computeBoxGeometry('HDPE', barSize);
      expect(hdpe.massKg).toBeCloseTo(0.21375, 12);
      expect(hdpe.costCr).toBe(7);
      expect(hdpe.contactClass).toBe('polymer');
      expect(hdpe.inertia).toEqual(boxInertia(hdpe.massKg, 1.0, 0.015, 0.015));

      const al = computeBoxGeometry('AL6061', barSize);
      expect(al.massKg).toBeCloseTo(0.6075, 12);
      expect(al.costCr).toBe(5);
      expect(al.contactClass).toBe('metal');
      expect(al.inertia).toEqual(boxInertia(al.massKg, 1.0, 0.015, 0.015));

      const steel = computeBoxGeometry('STEEL', barSize);
      expect(steel.massKg).toBeCloseTo(1.76625, 12);
      expect(steel.costCr).toBe(4);
      expect(steel.contactClass).toBe('metal');
      expect(steel.inertia).toEqual(boxInertia(steel.massKg, 1.0, 0.015, 0.015));

      // Ballast is equivalent to STEEL in volume, mass, cost, inertia, and contact class
      const ballast = computeBallastGeometry(barSize);
      expect(ballast.massKg).toBeCloseTo(steel.massKg, 12);
      expect(ballast.costCr).toBe(steel.costCr);
      expect(ballast.inertia).toEqual(steel.inertia);
      expect(ballast.collider).toEqual(steel.collider);
      expect(ballast.contactClass).toBe('metal');
    });

    it('computes hollow tube solid mass/inertia and outer-cylinder collider volume accurately', () => {
      const length = 0.5;
      const ro = 0.025;
      const wall = 0.005;
      const ri = ro - wall;
      const tube = computeTubeGeometry('AL6061', length, ro, wall);

      const expectedVol = Math.PI * (ro * ro - ri * ri) * length;
      const expectedColliderVol = Math.PI * ro * ro * length;
      const expectedMass = expectedVol * 2700;

      expect(tube.volumeM3).toBeCloseTo(expectedVol, 12);
      expect(tube.colliderVolumeM3).toBeCloseTo(expectedColliderVol, 12);
      expect(tube.massKg).toBeCloseTo(expectedMass, 12);
      expect(tube.costCr).toBe(Math.ceil(expectedMass * 8));
      expect(tube.collider).toEqual({ kind: 'cylinderX', length, radius: ro });
      expect(tube.inertia).toEqual(cylinderXInertia(expectedMass, length, ro, ri));
    });
  });

  describe('All catalog SKUs (Wheels, Batteries, Computer, Motors)', () => {
    it('verifies all Wheel SKUs (W140, W090, W210)', () => {
      const expectedWheels = [
        { sku: 'W140' as const, radiusM: 0.14, widthM: 0.08, massKg: 0.85, costCr: 32 },
        { sku: 'W090' as const, radiusM: 0.09, widthM: 0.055, massKg: 0.4, costCr: 19 },
        { sku: 'W210' as const, radiusM: 0.21, widthM: 0.11, massKg: 1.8, costCr: 60 },
      ];

      for (const w of expectedWheels) {
        expect(WHEELS[w.sku]).toEqual({ ...w, contactClass: 'rubber' });
        const geom = computeWheelGeometry(w.sku);
        expect(geom.massKg).toBe(w.massKg);
        expect(geom.costCr).toBe(w.costCr);
        expect(geom.contactClass).toBe('rubber');
        expect(geom.collider).toEqual({
          kind: 'cylinderX',
          length: w.widthM,
          radius: w.radiusM,
        });
        expect(geom.inertia).toEqual(cylinderXInertia(w.massKg, w.widthM, w.radiusM, 0));
      }
    });

    it('verifies all Battery SKUs (B200, B100, B30, B50)', () => {
      const expectedBatteries = [
        {
          sku: 'B200' as const,
          sizeM: [0.16, 0.1, 0.2] as const,
          massKg: 1.6,
          costCr: 95,
          energyJ: 720000,
          voltageV: 24,
          maxPowerW: 2000,
        },
        {
          sku: 'B100' as const,
          sizeM: [0.12, 0.08, 0.16] as const,
          massKg: 0.85,
          costCr: 60,
          energyJ: 360000,
          voltageV: 24,
          maxPowerW: 1000,
        },
        {
          sku: 'B30' as const,
          sizeM: [0.1, 0.06, 0.12] as const,
          massKg: 0.45,
          costCr: 40,
          energyJ: 108000,
          voltageV: 24,
          maxPowerW: 1000,
        },
        {
          sku: 'B50' as const,
          sizeM: [0.12, 0.08, 0.16] as const,
          massKg: 0.85,
          costCr: 72,
          energyJ: 180000,
          voltageV: 24,
          maxPowerW: 2000,
        },
      ];

      for (const b of expectedBatteries) {
        const spec = BATTERIES[b.sku];
        expect(spec.sizeM).toEqual(b.sizeM);
        expect(spec.massKg).toBe(b.massKg);
        expect(spec.costCr).toBe(b.costCr);
        expect(spec.energyJ).toBe(b.energyJ);
        expect(spec.voltageV).toBe(b.voltageV);
        expect(spec.maxPowerW).toBe(b.maxPowerW);

        const geom = computeBatteryGeometry(b.sku);
        expect(geom.massKg).toBe(b.massKg);
        expect(geom.costCr).toBe(b.costCr);
        expect(geom.collider).toEqual({
          kind: 'box',
          halfExtents: [b.sizeM[0] / 2, b.sizeM[1] / 2, b.sizeM[2] / 2],
        });
        expect(geom.inertia).toEqual(boxInertia(b.massKg, b.sizeM[0], b.sizeM[1], b.sizeM[2]));
      }
    });

    it('verifies Computer SKU C1', () => {
      expect(COMPUTERS.C1.sizeM).toEqual([0.08, 0.03, 0.06]);
      expect(COMPUTERS.C1.massKg).toBe(0.12);
      expect(COMPUTERS.C1.costCr).toBe(15);
      expect(COMPUTERS.C1.powerW).toBe(2);

      const geom = computeComputerGeometry('C1');
      expect(geom.massKg).toBe(0.12);
      expect(geom.costCr).toBe(15);
      expect(geom.collider).toEqual({ kind: 'box', halfExtents: [0.04, 0.015, 0.03] });
      expect(geom.inertia).toEqual(boxInertia(0.12, 0.08, 0.03, 0.06));
    });

    it('verifies Motor SKUs (M200, M400) and all 5 gear ratios (1, 3, 5, 10, 20)', () => {
      expect(MOTORS.M200).toMatchObject({
        sku: 'M200',
        baseSizeM: [0.05, 0.05, 0.06],
        massKg: 0.3,
        costCr: 40,
        ratedPowerW: 200,
        voltageV: 24,
        maxTorqueNm: 0.8,
        resistanceOhm: 0.7,
        kt: 0.0382,
        ke: 0.0382,
      });
      expect(MOTORS.M400).toMatchObject({
        sku: 'M400',
        baseSizeM: [0.07, 0.06, 0.08],
        massKg: 0.55,
        costCr: 75,
        ratedPowerW: 400,
        voltageV: 24,
        maxTorqueNm: 1.6,
        resistanceOhm: 0.35,
        kt: 0.0382,
        ke: 0.0382,
      });

      const expectedGears: ReadonlyArray<{
        ratio: GearRatio;
        extraMassKg: number;
        extraCostCr: number;
        efficiency: number;
        extraLengthXM: number;
      }> = [
        { ratio: 1, extraMassKg: 0.05, extraCostCr: 5, efficiency: 0.95, extraLengthXM: 0.021 },
        { ratio: 3, extraMassKg: 0.08, extraCostCr: 8, efficiency: 0.92, extraLengthXM: 0.023 },
        { ratio: 5, extraMassKg: 0.12, extraCostCr: 12, efficiency: 0.9, extraLengthXM: 0.025 },
        { ratio: 10, extraMassKg: 0.18, extraCostCr: 18, efficiency: 0.87, extraLengthXM: 0.03 },
        { ratio: 20, extraMassKg: 0.3, extraCostCr: 30, efficiency: 0.82, extraLengthXM: 0.04 },
      ];

      expect(GEAR_RATIOS).toEqual([1, 3, 5, 10, 20]);

      for (const g of expectedGears) {
        expect(GEAR_UNITS[g.ratio]).toEqual(g);
        expect(computeGearExtraLengthXM(g.ratio)).toBeCloseTo(0.02 + 0.001 * g.ratio, 12);

        for (const sku of ['M200', 'M400'] as readonly MotorSku[]) {
          const motor = MOTORS[sku];
          const size = computeMotorHousingSizeM(sku, g.ratio);
          const expectedX = motor.baseSizeM[0] + (0.02 + 0.001 * g.ratio);
          expect(size[0]).toBeCloseTo(expectedX, 12);
          expect(size[1]).toBe(motor.baseSizeM[1]);
          expect(size[2]).toBe(motor.baseSizeM[2]);

          const port = computeMotorOutputPortLocalM(sku, g.ratio);
          expect(port).toEqual([size[0] / 2, 0, 0]);

          const geom = computeMotorGeometry(sku, g.ratio);
          expect(geom.massKg).toBeCloseTo(motor.massKg + g.extraMassKg, 12);
          expect(geom.costCr).toBe(motor.costCr + g.extraCostCr);
          expect(geom.outputPortLocalM).toEqual([size[0] / 2, 0, 0]);
          expect(geom.collider).toEqual({
            kind: 'box',
            halfExtents: [size[0] / 2, size[1] / 2, size[2] / 2],
          });
          expect(geom.inertia).toEqual(boxInertia(geom.massKg, size[0], size[1], size[2]));
        }
      }
    });
  });

  describe('Joints, Slider S1, Sensors, Spring-Damper, and Contact Friction', () => {
    it('verifies fixed, hinge, and sensor specs and equivalent sphere inertias', () => {
      expect(FIXED_JOINT_SPEC.costCr).toBe(2);
      expect(FIXED_JOINT_SPEC.totalMassKg).toBe(0.02);
      const fixed = computeFixedJointProperties();
      expect(fixed.perAnchorMassKg).toBe(0.01);
      expect(fixed.perAnchorInertia).toEqual(sphereInertia(0.01, 0.01));

      expect(HINGE_JOINT_SPEC.costCr).toBe(5);
      expect(HINGE_JOINT_SPEC.totalMassKg).toBe(0.06);
      const hinge = computeHingeJointProperties();
      expect(hinge.perAnchorMassKg).toBe(0.03);
      expect(hinge.perAnchorInertia).toEqual(sphereInertia(0.03, 0.01));

      expect(SENSOR_ACCESSORY_SPEC).toEqual({ costCr: 2, massKg: 0 });
    });

    it('verifies Slider S1 geometry, mass, inertia, colliders, and stroke limits', () => {
      expect(SLIDER_S1_SPEC.costCr).toBe(20);
      expect(SLIDER_S1_SPEC.initialSpanM).toBe(0.3);
      expect(SLIDER_S1_SPEC.strokeLimitM).toEqual([-0.06, 0.06]);

      const s1 = computeSliderS1Properties(null);
      expect(s1.costCr).toBe(20);
      expect(s1.totalMassKg).toBeCloseTo(0.48, 12);
      expect(s1.springDamper).toBeNull();

      expect(s1.outer.massKg).toBe(0.24);
      expect(s1.outer.lengthM).toBe(0.2);
      expect(s1.outer.outerRadiusM).toBe(0.025);
      expect(s1.outer.innerRadiusM).toBe(0.014);
      expect(s1.outer.collider).toEqual({ kind: 'cylinderX', length: 0.2, radius: 0.025 });
      expect(s1.outer.inertia).toEqual(cylinderXInertia(0.24, 0.2, 0.025, 0.014));

      expect(s1.rod.massKg).toBe(0.24);
      expect(s1.rod.lengthM).toBe(0.19);
      expect(s1.rod.outerRadiusM).toBe(0.012);
      expect(s1.rod.innerRadiusM).toBe(0);
      expect(s1.rod.collider).toEqual({ kind: 'cylinderX', length: 0.19, radius: 0.012 });
      expect(s1.rod.inertia).toEqual(cylinderXInertia(0.24, 0.19, 0.012, 0));
    });

    it('verifies Spring-Damper mass/cost formulas, 50/50 split, and range checks', () => {
      // k = 0, c = 0 -> mass = 0.05, cost = 5 + ceil(0) = 5
      expect(computeSpringDamperMassKg(0, 0)).toBeCloseTo(0.05, 12);
      expect(computeSpringDamperCostCr(0, 0)).toBe(5);

      // k = 1200, c = 45 -> mass = 0.05 + 0.024 + 0.0045 = 0.0785
      // cost = 5 + ceil(2.4 + 0.9) = 5 + ceil(3.3) = 9
      expect(computeSpringDamperMassKg(1200, 45)).toBeCloseTo(0.0785, 12);
      expect(computeSpringDamperCostCr(1200, 45)).toBe(9);

      // Max k = 5000, c = 300 -> mass = 0.05 + 0.10 + 0.03 = 0.18
      // cost = 5 + ceil(10 + 6) = 21
      expect(computeSpringDamperMassKg(5000, 300)).toBeCloseTo(0.18, 12);
      expect(computeSpringDamperCostCr(5000, 300)).toBe(21);

      const sp = computeSpringDamperProperties({ k: 1200, c: 45, rest: 0 });
      expect(sp.perAnchorMassKg).toBeCloseTo(0.0785 / 2, 12);
      expect(sp.perAnchorInertia).toEqual(sphereInertia(0.0785 / 2, 0.01));

      const s1WithSpring = computeSliderS1Properties({ k: 1200, c: 45, rest: 0 });
      expect(s1WithSpring.totalMassKg).toBeCloseTo(0.48 + 0.0785, 12);
      expect(s1WithSpring.costCr).toBe(20 + 9);

      expect(() => computeSpringDamperMassKg(-1, 0)).toThrow(RangeError);
      expect(() => computeSpringDamperMassKg(5001, 0)).toThrow(RangeError);
      expect(() => computeSpringDamperCostCr(0, 301)).toThrow(RangeError);
    });

    it('verifies Section 6.3 contact friction table and geometric mean pairing', () => {
      expect(CONTACT_FRICTION_MU).toEqual({
        rubber: 0.95,
        metal: 0.35,
        polymer: 0.3,
        asphalt: 0.85,
        gravel: 0.55,
        wet: 0.35,
        rock: 0.75,
      });
      expect(computeColliderFriction('rubber')).toBeCloseTo(Math.sqrt(0.95), 15);
      expect(computePairFriction('rubber', 'asphalt')).toBeCloseTo(Math.sqrt(0.95 * 0.85), 15);
      expect(
        computeColliderFriction('rubber') * computeColliderFriction('asphalt'),
      ).toBeCloseTo(computePairFriction('rubber', 'asphalt'), 15);
    });
  });

  describe('Section 13 Reference Rover exact mass (19.226 kg) and cost (800 cr)', () => {
    it('matches Section 13 Reference Rover fixture mass = 19.226 kg and cost = 800 cr exactly', () => {
      const roverPath = path.join(REPO_ROOT, 'fixtures/machines/reference-rover.json');
      const rover = JSON.parse(fs.readFileSync(roverPath, 'utf-8')) as CatalogMachineBudgetInput;

      // Verify individual chassis part
      const chassis = computePartProperties(rover.parts[0]!);
      expect(chassis.volumeM3).toBeCloseTo(0.00288, 12);
      expect(chassis.massKg).toBeCloseTo(7.776, 12);
      expect(chassis.costCr).toBe(63);

      // Verify full machine budget summary
      const summary = computeMachineMassAndCost(rover);
      expect(summary.partsMassKg).toBeCloseTo(18.866, 12);
      expect(summary.jointsMassKg).toBeCloseTo(0.36, 12);
      expect(summary.totalMassKg).toBeCloseTo(19.226, 12);

      expect(summary.partsCostCr).toBe(762);
      expect(summary.jointsCostCr).toBe(32);
      expect(summary.sensorsCostCr).toBe(6);
      expect(summary.totalCostCr).toBe(800);

      expect(summary.totalMotorRatedPowerW).toBe(1600);
      expect(summary.batteryEnergyJ).toBe(180000);
      expect(summary.batteryMaxPowerW).toBe(2000);

      // Verify Reference Rover complies with TERRAIN_OPEN_1_RULESET limits
      expect(summary.totalMassKg).toBeLessThanOrEqual(TERRAIN_OPEN_1_RULESET.maxMassKg);
      expect(summary.totalCostCr).toBeLessThanOrEqual(TERRAIN_OPEN_1_RULESET.maxCostCr);
      expect(summary.totalMotorRatedPowerW).toBeLessThanOrEqual(
        TERRAIN_OPEN_1_RULESET.maxTotalMotorRatedPowerW,
      );
      expect(summary.batteryEnergyJ).toBeLessThanOrEqual(TERRAIN_OPEN_1_RULESET.maxBatteryEnergyJ);
      expect(summary.batteryMaxPowerW).toBeLessThanOrEqual(TERRAIN_OPEN_1_RULESET.maxBatteryPowerW);
    });
  });

  describe('Section 8.1 TERRAIN_OPEN_1_RULESET', () => {
    it('defines all terrain-open-1 limits per Section 8.1', () => {
      expect(TERRAIN_OPEN_1_RULESET).toMatchObject({
        id: 'terrain-open-1',
        catalogVersion: 'ground-1.1',
        catalogHash: CATALOG_HASH,
        maxMassKg: 50,
        maxEnvelopeM: [1.5, 1.2, 1.8],
        maxDynamicRadiusM: 1.75,
        maxParts: 128,
        maxDynamicBodies: 48,
        maxColliders: 160,
        maxMovableJoints: 47,
        maxActuators: 16,
        maxSensors: 32,
        minDynamicBodyMassKg: 0.05,
        maxJointMassRatio: 100,
        maxBatteryEnergyJ: 720000,
        maxBatteryPowerW: 2000,
        maxTotalMotorRatedPowerW: 2000,
        maxCostCr: 1000,
        maxJsonBytes: 524288,
        substepDt: 1 / 240,
      });
      expect(TERRAIN_OPEN_1_RULESET_HASH).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('R1-05 exact decimal rational ceiling regression tests', () => {
    it('computes AL6061 box [0.1, 0.1, 0.5] cost as exact 108 cr without float64 +1 overshoot', () => {
      // Float64 naive: 0.1 * 0.1 * 0.5 * 2700 * 8 === 108.00000000000001 -> Math.ceil === 109
      const exactBox = computeBoxGeometry('AL6061', [0.1, 0.1, 0.5]);
      expect(exactBox.costCr).toBe(108);

      // Strictly above 108 cr must still round up to 109 cr
      const slightlyLarger = computeBoxGeometry('AL6061', [0.1, 0.1, 0.500001]);
      expect(slightlyLarger.costCr).toBe(109);
    });

    it('computes spring-damper cost with exact rational ceil (k=100, c=140 -> 5+3=8 cr; c=140.001 -> 5+4=9 cr)', () => {
      // Float64 naive: 0.002 * 100 + 0.02 * 140 === 3.0000000000000004 -> Math.ceil === 4
      const exactSpring = computeSpringDamperCostCr(100, 140);
      expect(exactSpring - SPRING_DAMPER_SPEC.baseCostCr).toBe(3);
      expect(exactSpring).toBe(8);

      // Strictly above 3 cr variable cost -> 4 cr variable cost (total 9 cr)
      const overSpring = computeSpringDamperCostCr(100, 140.001);
      expect(overSpring - SPRING_DAMPER_SPEC.baseCostCr).toBe(4);
      expect(overSpring).toBe(9);
    });

    it('preserves exact total costs across all 6 valid machine fixtures', () => {
      const expectedFixtureCosts: ReadonlyArray<readonly [string, number]> = [
        ['reference-rover.json', 800],
        ['walker-4leg.json', 477],
        ['transformer-s1.json', 495],
        ['gait-12joint-vm.json', 842],
        ['max-scale-128.json', 724],
        ['boundary-valid.json', 99],
      ];

      for (const [filename, expectedCost] of expectedFixtureCosts) {
        const machinePath = path.join(REPO_ROOT, 'fixtures/machines', filename);
        const machine = JSON.parse(fs.readFileSync(machinePath, 'utf-8')) as CatalogMachineBudgetInput;
        const summary = computeMachineMassAndCost(machine);
        expect(summary.totalCostCr, `${filename} totalCostCr`).toBe(expectedCost);
      }
    });
  });

  describe('CATALOG_HASH determinism & RFC 8785 JCS stability', () => {
    it('produces a deterministic, unchanged 64-hex SHA-256 hash invariant to object key order', () => {
      expect(CATALOG_HASH).toMatch(/^[0-9a-f]{64}$/);
      expect(CATALOG_HASH).toBe('e0a1f7e1af113836fec0d0d99c63668f64988a6c9ad8337a8a3f7b0cb3d57500');
      expect(CATALOG_HASH).toBe(sha256Hex(CATALOG_CANONICAL_JSON));
      expect(computeCatalogHash(CATALOG_DATA)).toBe(CATALOG_HASH);

      // Key-order invariance via canonical @forge-arena/protocol serializeJcs
      const a = { z: 1, a: { d: -0, b: [3, 2, 1] } };
      const b = { a: { b: [3, 2, 1], d: 0 }, z: 1 };
      expect(serializeJcs(a)).toBe(serializeJcs(b));
      expect(computeCatalogHash(a)).toBe(computeCatalogHash(b));

      // Sensitivity to any catalog change
      const mutated = { ...CATALOG_DATA, version: 'ground-1.2' };
      expect(computeCatalogHash(mutated)).not.toBe(CATALOG_HASH);
    });
  });

  describe('packages/catalog/src purity constraints', () => {
    it('contains zero forbidden browser, Three.js, Node, wall-clock, or Math.random APIs', () => {
      const catalogSrcDir = path.join(REPO_ROOT, 'packages/catalog/src');
      const files = fs
        .readdirSync(catalogSrcDir)
        .filter((f) => f.endsWith('.ts'))
        .sort();
      expect(files).toEqual(['catalog-data.ts', 'geometry.ts', 'index.ts', 'rulesets.ts']);

      const forbidden: ReadonlyArray<{ name: string; re: RegExp }> = [
        { name: 'window', re: /\bwindow\b/ },
        { name: 'document', re: /\bdocument\b/ },
        { name: 'three', re: /['"]three(?:\/[^'"]*)?['"]/ },
        { name: 'node:*', re: /['"]node:[^'"]+['"]/ },
        { name: 'Date.now', re: /\bDate\s*\.\s*now\b/ },
        { name: 'performance.now', re: /\bperformance\s*\.\s*now\b/ },
        { name: 'Math.random', re: /\bMath\s*\.\s*random\b/ },
      ];

      for (const file of files) {
        const raw = fs.readFileSync(path.join(catalogSrcDir, file), 'utf-8');
        const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
        for (const rule of forbidden) {
          expect(stripped, `Forbidden ${rule.name} found in ${file}`).not.toMatch(rule.re);
        }
      }
    });
  });
});
