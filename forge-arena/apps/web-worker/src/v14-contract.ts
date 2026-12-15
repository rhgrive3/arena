import type { V14EnergyAudit,V14ControllerDiagnostics } from '@forge-arena/sim-core';
import type { LabRunMetrics } from '@forge-arena/telemetry';
import type { V14Calibration,V14PhysicsProfileId } from './v14-physics-profile';

export type V14EngineVariant='scalar'|'deterministic-simd128';
export interface V14EngineIdentity {readonly engineVariant:V14EngineVariant;readonly engineWasmSha256:string}
// Vite's legacy dev/legacy test graph remains pinned to the original engine.
export const V14_LEGACY_SCALAR_ENGINE:V14EngineIdentity={engineVariant:'scalar',engineWasmSha256:'4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551'};
export const V14_SCALAR_ENGINE:V14EngineIdentity={engineVariant:'scalar',engineWasmSha256:'7d1fcf99fc8d3196b8009382c7129357b14b371e8e9528e8c8cf933c87622b59'};
export const V14_SIMD_ENGINE:V14EngineIdentity={engineVariant:'deterministic-simd128',engineWasmSha256:'b6d421ecddb31ab002d3295208a3133037e195e2db0a10a8b5f2245d9ca5ed66'};

/** Ruleset/catalog/engine identity written into results and replays, and the only versions replays accept. */
export const V14_RESULT_IDENTITY={rulesetVersion:'terrain-open-1-v14-candidate',catalogVersion:'ground-1.2',engineVersion:'0.21.0'} as const;
export type V14ResultReason = 'FINISHED'|'TIME_LIMIT'|'OUT_OF_BOUNDS'|'ENVELOPE_LIMIT'|'INVALID_DESIGN'|'SIM_ENERGY_ANOMALY'|'SIM_NUMERICAL_FAILURE'|'HOST_ABORT';
export interface V14Result extends V14EngineIdentity {
  readonly resultVersion:'1.4-candidate'|'1.4-open';
  readonly provenance:'local';
  readonly calibrated:boolean;
  readonly rulesetVersion:typeof V14_RESULT_IDENTITY.rulesetVersion|'terrain-open-1-v14.1';
  readonly catalogVersion:'ground-1.2';
  readonly engineVersion:'0.21.0';
  /** Physics profile that produced this result (see v14-physics-profile.ts); 'custom' is never official. */
  readonly physicsProfile:V14PhysicsProfileId|'custom';
  readonly physicsVersion:string;
  /** Exact calibration passed to the simulation; null means the built-in single-step defaults. */
  readonly physicsCalibration:V14Calibration|null;
  readonly courseId:string;
  readonly machineHash:string;
  readonly courseHash:string;
  readonly ticks:number;
  readonly timeS:number;
  readonly progress:number;
  readonly energyJ:number;
  readonly energyAudit:V14EnergyAudit;
  readonly controllerDiagnostics:V14ControllerDiagnostics;
  readonly massKg:number;
  readonly costCr:number;
  readonly score:number|null;
  readonly reason:V14ResultReason;
  readonly detail:string|null;
  readonly labMetrics?:LabRunMetrics;
}
/**
 * Deterministic v1.4 input replay: the complete inputs plus the physics and
 * engine identity. Re-simulation under the recorded physics profile (never the
 * current default) must reproduce `expected` exactly.
 */
export interface V14ReplayRecord {
  readonly replayFormat:'forge-v14-replay-1';
  readonly physicsProfile:V14PhysicsProfileId;
  readonly physicsVersion:string;
  readonly physicsCalibration:V14Calibration|null;
  readonly engineVariant:V14EngineVariant;
  readonly engineWasmSha256:string;
  readonly engineVersion:'0.21.0';
  readonly rulesetVersion:typeof V14_RESULT_IDENTITY.rulesetVersion|'terrain-open-1-v14.1';
  readonly catalogVersion:'ground-1.2';
  readonly machineJson:string;
  readonly machineHash:string;
  readonly courseId:string;
  readonly seed:number|null;
  readonly courseHash:string;
  /** Outer ticks executed (settling + competition); HOST_ABORT replays abort after exactly this many. */
  readonly outerTicks:number;
  readonly expected:{readonly reason:V14ResultReason;readonly ticks:number;readonly progress:number;readonly energyJ:number;readonly score:number|null};
}
export interface V14Telemetry {
  readonly phase:'SETTLING'|'COMPETITION';
  readonly tick:number;
  readonly progress:number;
  readonly speedMps:number;
  readonly batterySoc:number;
  readonly batteryPowerW:number;
  readonly energyJ:number;
  readonly controllerDiagnostics:V14ControllerDiagnostics;
}
export interface V14Timing {
  readonly ticksMeasured:number;
  readonly meanTickMs:number|null;
  readonly p95TickMs:number|null;
  readonly realTimeFactor:number|null;
}
export type V14WorkerRequest =
  | {readonly type:'start';readonly runId:string;readonly machineJson:string;readonly courseId:string;readonly seed?:number;readonly realtime:boolean;
     /** Rollback flag: omitted → the build default (FORGE_V14_PHYSICS_PROFILE, else v14-refined). */
     readonly physicsProfile?:V14PhysicsProfileId}
  | {readonly type:'pause'|'resume'|'abort';readonly runId:string}
  | {readonly type:'recycle';readonly runId:string;readonly buffer:ArrayBuffer};
export type V14WorkerResponse =
  | {readonly type:'snapshot';readonly runId:string;readonly tick:number;readonly progress:number;readonly bodyCount:number;readonly buffer:ArrayBuffer}
  | {readonly type:'telemetry';readonly runId:string;readonly telemetry:V14Telemetry}
  | {readonly type:'result';readonly runId:string;readonly result:V14Result;readonly timing:V14Timing;readonly replay:V14ReplayRecord|null}
  | {readonly type:'error';readonly runId:string;readonly message:string};
