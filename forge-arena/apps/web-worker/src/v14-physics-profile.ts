/**
 * v1.4 physics profile registry: the single place that decides which physics a
 * v1.4 run uses, and the identity recorded in its result and replay.
 *
 * - `v14-refined` (default): energy-conserving adaptive substep refinement
 *   (240 Hz base, retries at 480/960/1920 Hz from the same checkpoint),
 *   16 solver / 4 internal PGS iterations, CCD substeps 2, 120 rad/s contact
 *   speed uncertainty. Verified by the 33-case energy audit, scalar/SIMD and
 *   x64/ARM64 parity, and the competition-tick performance gate (PR #14).
 * - `v14-single-step` (rollback): the previous default path, byte-for-byte:
 *   120 Hz single step with V14PhysicsSimulation's built-in defaults
 *   (no calibration object). Guarded by tests/p2/p2-v14-physics-profile.test.ts.
 *
 * Rollback flag (see docs/v14-physics-activation.md):
 * - build-wide default: FORGE_V14_PHYSICS_PROFILE=v14-single-step npm run build
 * - per page load, no rebuild: ?forgeV14Physics=v14-single-step
 */
import type {V14AccelerationMode} from '@forge-arena/sim-core';

export interface V14Calibration {
  readonly solverIterations:number;
  readonly physicsStepsPerTick?:1|2|4|8|16;
  readonly adaptiveRefine?:boolean;
  readonly extendedRefine?:boolean;
  readonly acceleration?:V14AccelerationMode;
  readonly internalPgsIterations?:number;
  readonly contactNaturalFrequency?:number;
  readonly contactSpeedUncertaintyRadS?:number;
  readonly compactTerrain?:boolean;
  readonly maxCcdSubsteps?:number;
  readonly externalContactsOnly?:boolean;
}

export type V14PhysicsProfileId='v14-open'|'v14-refined'|'v14-single-step';
export interface V14PhysicsProfile {
  readonly id:V14PhysicsProfileId;
  /** Immutable identity. Any change to the physics a profile selects requires a new version string. */
  readonly physicsVersion:string;
  /** undefined: the simulation's built-in v1.4 candidate defaults (the pre-activation path). */
  readonly calibration:V14Calibration|undefined;
}
/** Identity recorded for ad-hoc calibrations (research/tests); never an official profile. */
export const V14_CUSTOM_PHYSICS_ID='custom';
export const V14_CUSTOM_PHYSICS_VERSION='1.4.0-custom';

export const V14_PHYSICS_REFINED:V14PhysicsProfile=Object.freeze({
  id:'v14-refined',
  physicsVersion:'1.4.0-refine.1',
  calibration:Object.freeze({physicsStepsPerTick:2,adaptiveRefine:true,contactSpeedUncertaintyRadS:120,solverIterations:16,internalPgsIterations:4,maxCcdSubsteps:2}),
});
export const V14_PHYSICS_SINGLE_STEP:V14PhysicsProfile=Object.freeze({
  id:'v14-single-step',
  physicsVersion:'1.4.0-single.1',
  calibration:undefined,
});
export const OPEN_PHYSICS:V14PhysicsProfile=Object.freeze({
  id:'v14-open',physicsVersion:'1.4.0-open.1',
  calibration:Object.freeze({...V14_PHYSICS_REFINED.calibration!,extendedRefine:true}),
});
export const V14_PHYSICS_PROFILES:readonly V14PhysicsProfile[]=Object.freeze([V14_PHYSICS_REFINED,V14_PHYSICS_SINGLE_STEP,OPEN_PHYSICS]);
export const V14_DEFAULT_PHYSICS_PROFILE:V14PhysicsProfile=V14_PHYSICS_REFINED;

/** Build-time environment variable and URL query parameter names of the rollback flag. */
export const V14_PHYSICS_BUILD_FLAG='FORGE_V14_PHYSICS_PROFILE';
export const V14_PHYSICS_QUERY_FLAG='forgeV14Physics';

export function isV14PhysicsProfileId(id:unknown):id is V14PhysicsProfileId {
  return V14_PHYSICS_PROFILES.some(p=>p.id===id);
}
/**
 * Resolve a profile id. Only undefined/null (absent) selects the default; every other value,
 * including the empty string, must name a registered profile (never silently defaulted).
 */
export function resolveV14PhysicsProfile(id?:string|null):V14PhysicsProfile {
  if(id===undefined||id===null)return V14_DEFAULT_PHYSICS_PROFILE;
  const profile=V14_PHYSICS_PROFILES.find(p=>p.id===id);
  if(!profile)throw new RangeError('Unknown v1.4 physics profile: '+JSON.stringify(id));
  return profile;
}
/** Resolve the profile a recorded run used: a registered id is required and the version must match exactly. */
export function resolveRecordedV14PhysicsProfile(id:unknown,physicsVersion:unknown):V14PhysicsProfile {
  if(!isV14PhysicsProfileId(id))throw new RangeError('Unknown recorded v1.4 physics profile: '+JSON.stringify(id));
  const profile=resolveV14PhysicsProfile(id);
  if(profile.physicsVersion!==physicsVersion)throw new RangeError('v1.4 physics version mismatch: recorded '+String(physicsVersion)+', available '+profile.physicsVersion);
  return profile;
}
/** Order-insensitive exact equality of calibrations (same key set, identical values). */
export function sameV14Calibration(a:V14Calibration|null|undefined,b:V14Calibration|null|undefined):boolean {
  if(a==null||b==null)return a==null&&b==null;
  const ka=Object.keys(a).sort(),kb=Object.keys(b).sort();
  if(ka.length!==kb.length||ka.some((k,i)=>k!==kb[i]))return false;
  return ka.every(k=>Object.is((a as unknown as Record<string,unknown>)[k],(b as unknown as Record<string,unknown>)[k]));
}
