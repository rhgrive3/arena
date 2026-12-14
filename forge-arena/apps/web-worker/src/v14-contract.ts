import type { V14EnergyAudit,V14ControllerDiagnostics } from '@forge-arena/sim-core';
import type { LabRunMetrics } from '@forge-arena/telemetry';

export type V14EngineVariant='scalar'|'deterministic-simd128';
export interface V14EngineIdentity {readonly engineVariant:V14EngineVariant;readonly engineWasmSha256:string}
export const V14_SCALAR_ENGINE:V14EngineIdentity={engineVariant:'scalar',engineWasmSha256:'4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551'};
export const V14_SIMD_ENGINE:V14EngineIdentity={engineVariant:'deterministic-simd128',engineWasmSha256:'b547d15ce13c5ee027557361f2850b58027d127075e86ae6643f3949b970eb94'};

export type V14ResultReason = 'FINISHED'|'TIME_LIMIT'|'OUT_OF_BOUNDS'|'ENVELOPE_LIMIT'|'INVALID_DESIGN'|'SIM_ENERGY_ANOMALY'|'SIM_NUMERICAL_FAILURE'|'HOST_ABORT';
export interface V14Result extends V14EngineIdentity {
  readonly resultVersion:'1.4-candidate';
  readonly provenance:'local';
  readonly calibrated:false;
  readonly rulesetVersion:'terrain-open-1-v14-candidate';
  readonly catalogVersion:'ground-1.2';
  readonly engineVersion:'0.21.0';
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
  | {readonly type:'start';readonly runId:string;readonly machineJson:string;readonly courseId:string;readonly seed?:number;readonly realtime:boolean}
  | {readonly type:'pause'|'resume'|'abort';readonly runId:string}
  | {readonly type:'recycle';readonly runId:string;readonly buffer:ArrayBuffer};
export type V14WorkerResponse =
  | {readonly type:'snapshot';readonly runId:string;readonly tick:number;readonly progress:number;readonly bodyCount:number;readonly buffer:ArrayBuffer}
  | {readonly type:'telemetry';readonly runId:string;readonly telemetry:V14Telemetry}
  | {readonly type:'result';readonly runId:string;readonly result:V14Result;readonly timing:V14Timing}
  | {readonly type:'error';readonly runId:string;readonly message:string};
