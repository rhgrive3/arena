/**
 * FORGE ARENA V1 Competition Rulesets per Design Spec v1.3 Section 8.1.
 *
 * Pure deterministic configuration module: zero dependency on DOM, Three.js,
 * Node builtins, wall-clock time, or Math.random.
 */

import { sha256Hex, type ReadonlyVec3 } from '@forge-arena/math';
import { serializeJcs } from '@forge-arena/protocol';

import {
  CATALOG_HASH,
  CATALOG_VERSION,
  DEFAULT_RESTITUTION,
} from './catalog-data';

export interface CompetitionRuleset {
  readonly id: string;
  readonly version: string;
  readonly catalogVersion: string;
  readonly catalogHash: string;
  readonly maxMassKg: number;
  readonly maxEnvelopeM: ReadonlyVec3;
  readonly maxDynamicRadiusM: number;
  readonly maxParts: number;
  readonly maxDynamicBodies: number;
  readonly maxColliders: number;
  readonly maxMovableJoints: number;
  readonly maxActuators: number;
  readonly maxSensors: number;
  readonly minDynamicBodyMassKg: number;
  readonly maxJointMassRatio: number;
  readonly maxBatteryEnergyJ: number;
  readonly maxBatteryPowerW: number;
  readonly maxTotalMotorRatedPowerW: number;
  readonly maxCostCr: number;
  readonly maxJsonBytes: number;
  readonly substepDt: number;
  readonly outerHz: number;
  readonly outerDt: number;
  readonly internalSubsteps: number;
  readonly maxRunTimeS: number;
  readonly maxRunTicks: number;
  readonly settlingTicks: number;
  readonly controlEveryOuterTicks: number;
  readonly gravity: ReadonlyVec3;
  readonly restitution: number;
}

/**
 * V1 Off-road competition ruleset `terrain-open-1` (Design Spec v1.3 Section 8.1).
 */
export const TERRAIN_OPEN_1_RULESET: CompetitionRuleset = {
  id: 'terrain-open-1',
  version: '1.0',
  catalogVersion: CATALOG_VERSION,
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
  outerHz: 120,
  outerDt: 1 / 120,
  internalSubsteps: 2,
  maxRunTimeS: 120,
  maxRunTicks: 14400,
  settlingTicks: 360,
  controlEveryOuterTicks: 4,
  gravity: [0, -9.80665, 0],
  restitution: DEFAULT_RESTITUTION,
};

/** Deterministic JCS SHA-256 hash of TERRAIN_OPEN_1_RULESET. */
export const TERRAIN_OPEN_1_RULESET_HASH: string = sha256Hex(
  serializeJcs(TERRAIN_OPEN_1_RULESET),
);
