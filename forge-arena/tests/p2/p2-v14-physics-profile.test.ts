/**
 * v1.4 physics activation guards (regression id: V14-PHYSICS-ACTIVATION-1).
 *
 * Goldens were captured on the exact pre-activation baseline 9dfe54b9 (PR #14 merge):
 * - rollback (v14-single-step) must equal the previous default path, i.e.
 *   `new V14CourseRun(raw,course,seed,undefined)` at 9dfe54b9.
 * - the new default (v14-refined) must equal the PR #14 research profile run
 *   with the explicit calibration at 9dfe54b9.
 * Digests are identical on the legacy, corrected scalar and deterministic SIMD
 * engines, so this test runs unchanged under every FORGE_V14_ENGINE_TEST mode.
 * The result digest excludes engine identity and the physics identity fields
 * added by this change, so it compares every pre-existing result field.
 */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {V14CourseRun,verifyV14Replay} from '../../apps/web-worker/src/v14-course-runner';
import {buildDefaultV14PhysicsProfile,selectWorkerV14PhysicsProfile} from '../../apps/web-worker/src/v14-worker-runtime';
import {selectV14PhysicsProfile} from '../../apps/web/src/views/v14-run-panel';
import {V14_DEFAULT_PHYSICS_PROFILE,V14_PHYSICS_PROFILES,V14_PHYSICS_REFINED,V14_PHYSICS_SINGLE_STEP,
  V14_PHYSICS_BUILD_FLAG,V14_PHYSICS_QUERY_FLAG,resolveRecordedV14PhysicsProfile,resolveV14PhysicsProfile,sameV14Calibration} from '../../apps/web-worker/src/v14-physics-profile';
import type {V14ReplayRecord} from '../../apps/web-worker/src/v14-contract';
import type {V14Calibration} from '../../apps/web-worker/src/v14-physics-profile';

const raw=fs.readFileSync('fixtures/machines/reference-rover-v14.json','utf8');
const PR14_RESEARCH_PROFILE:V14Calibration={physicsStepsPerTick:2,adaptiveRefine:true,contactSpeedUncertaintyRadS:120,solverIterations:16,internalPgsIterations:4,maxCcdSubsteps:2};

function digest(run:V14CourseRun,legacyRejectedTick?:number){
  // 9dfe54b9 exposed a rejected evaluation in the last sample and result.
  // Assert committed diagnostics first, then reconstruct ONLY that historical
  // field for the existing byte-for-byte fixture (including all poses).
  function historical<T extends {controllerDiagnostics:{lastEvaluationTick:number|null}}>(record:T){
    if(legacyRejectedTick===undefined||!run.done)return record;
    expect(record.controllerDiagnostics.lastEvaluationTick).toBe(legacyRejectedTick-4);
    return {...record,controllerDiagnostics:{...record.controllerDiagnostics,lastEvaluationTick:legacyRejectedTick}};
  }
  try{
    const h=createHash('sha256'),poses=new ArrayBuffer(run.bodyCount*28);
    for(let i=0;i<14760&&!run.done;i++){run.step();run.writePoses(poses);h.update(new Uint8Array(poses));h.update(JSON.stringify(historical(run.telemetry())));}
    if(!run.done)run.abort();
    const full=run.result();
    const {engineVariant:_v,engineWasmSha256:_h,physicsProfile,physicsVersion,physicsCalibration,...legacyFields}=full;
    return {trace:h.digest('hex'),result:createHash('sha256').update(JSON.stringify(historical(legacyFields))).digest('hex'),
      reason:full.reason,ticks:full.ticks,physicsProfile,physicsVersion,physicsCalibration,replay:run.replayRecord(),full};
  }finally{run.dispose();}
}

describe('v1.4 physics profile registry and rollback flag',()=>{
  it('defaults to the verified refined profile and keeps the single-step rollback available',()=>{
    expect(V14_DEFAULT_PHYSICS_PROFILE).toBe(V14_PHYSICS_REFINED);
    expect(resolveV14PhysicsProfile()).toBe(V14_PHYSICS_REFINED);
    expect(resolveV14PhysicsProfile('v14-single-step')).toBe(V14_PHYSICS_SINGLE_STEP);
    expect(V14_PHYSICS_REFINED.calibration).toEqual(PR14_RESEARCH_PROFILE);
    expect(V14_PHYSICS_SINGLE_STEP.calibration).toBeUndefined();
    expect(new Set(V14_PHYSICS_PROFILES.map(p=>p.physicsVersion)).size).toBe(V14_PHYSICS_PROFILES.length);
    expect(Object.isFrozen(V14_PHYSICS_REFINED)&&Object.isFrozen(V14_PHYSICS_REFINED.calibration)).toBe(true);
    expect(V14_PHYSICS_BUILD_FLAG).toBe('FORGE_V14_PHYSICS_PROFILE');
    expect(V14_PHYSICS_QUERY_FLAG).toBe('forgeV14Physics');
  });
  it('rejects unknown profiles and version mismatches instead of silently defaulting',()=>{
    for(const bad of ['','v14','legacy','V14-REFINED','v14-refined ','custom'])expect(()=>resolveV14PhysicsProfile(bad)).toThrow(RangeError);
    for(const bad of [undefined,null,'',42])expect(()=>resolveRecordedV14PhysicsProfile(bad,'1.4.0-refine.1')).toThrow(/Unknown recorded/);
    expect(resolveRecordedV14PhysicsProfile('v14-refined','1.4.0-refine.1')).toBe(V14_PHYSICS_REFINED);
    expect(()=>resolveRecordedV14PhysicsProfile('v14-refined','1.4.0-single.1')).toThrow(/version mismatch/);
  });
  it('selects the profile from the URL flag, else the build default (worker and page agree)',()=>{
    expect(buildDefaultV14PhysicsProfile()).toBe(V14_PHYSICS_REFINED);
    expect(selectV14PhysicsProfile('')).toBe('v14-refined');
    expect(selectV14PhysicsProfile('?forgeV14Physics=v14-single-step')).toBe('v14-single-step');
    expect(selectV14PhysicsProfile('?x=1&forgeV14Physics=v14-refined')).toBe('v14-refined');
    // Review finding (PR #15): an empty value must not override the build default/rollback.
    const g=globalThis as {__FORGE_V14_PHYSICS_DEFAULT__?:string};
    g.__FORGE_V14_PHYSICS_DEFAULT__='v14-single-step';
    try{
      expect(selectV14PhysicsProfile('?forgeV14Physics=')).toBe('v14-single-step');
      expect(selectV14PhysicsProfile('')).toBe('v14-single-step');
      expect(buildDefaultV14PhysicsProfile()).toBe(V14_PHYSICS_SINGLE_STEP);
      // Review finding (PR #15): a null/absent worker request field must also keep the build rollback.
      expect(selectWorkerV14PhysicsProfile(undefined)).toBe(V14_PHYSICS_SINGLE_STEP);
      expect(selectWorkerV14PhysicsProfile(null)).toBe(V14_PHYSICS_SINGLE_STEP);
      expect(selectWorkerV14PhysicsProfile('v14-refined')).toBe(V14_PHYSICS_REFINED);
      for(const bad of ['',0,{},'bogus'])expect(()=>selectWorkerV14PhysicsProfile(bad)).toThrow(RangeError);
      expect(selectV14PhysicsProfile('?forgeV14Physics=v14-refined')).toBe('v14-refined');
    }finally{delete g.__FORGE_V14_PHYSICS_DEFAULT__;}
    expect(()=>selectV14PhysicsProfile('?forgeV14Physics=bogus')).toThrow(RangeError);
  });
});

describe('v1.4 physics paths match the pre-activation baseline 9dfe54b9 exactly',()=>{
  it.each([
    {course:'practice-01',seed:undefined,trace:'87840f5ada493982bf6e1cabe3c05f0c2801f1cd54b3684385a114f03cb61493',result:'3afad9ac2094da1ec33c03d3bf2e8a5f85cfef49b9de547c8351b51a69c2e49c',reason:'SIM_ENERGY_ANOMALY',ticks:132},
    {course:'offset',seed:4294967295,trace:'19cb473527be99ca9922dc08ef33166bd287e276283e9493d70951129f388552',result:'d96c79ed67f697c0f559159a3f5896085ae617da74078b700d18ef1594f4c93d',reason:'SIM_ENERGY_ANOMALY',ticks:144},
  ])('rollback preserves physical trajectory and excludes rejected diagnostics on $course',({course,seed,...golden})=>{
    const d=digest(new V14CourseRun(raw,course,seed,V14_PHYSICS_SINGLE_STEP),golden.ticks);
    expect({trace:d.trace,result:d.result,reason:d.reason,ticks:d.ticks}).toEqual(golden);
    expect([d.physicsProfile,d.physicsVersion,d.physicsCalibration]).toEqual(['v14-single-step','1.4.0-single.1',null]);
  },180000);
  it('the default path is the PR #14 refined profile (trace and every result field)',()=>{
    const d=digest(new V14CourseRun(raw,'practice-01'));
    expect({trace:d.trace,result:d.result,reason:d.reason,ticks:d.ticks}).toEqual({
      trace:'c08a767f79abb5e9e8b7c751f7a69ab25a6dbc8cef3b4e1686d91f96153a08c1',
      result:'a9c70f55bf9ecccfb4d97661c956f94ff79cc6de378ff6e309345dccd4b38428',reason:'OUT_OF_BOUNDS',ticks:626});
    expect([d.physicsProfile,d.physicsVersion,d.physicsCalibration]).toEqual(['v14-refined','1.4.0-refine.1',PR14_RESEARCH_PROFILE]);
    expect(d.full.energyAudit.maxPositiveTickResidualJ).toBeLessThanOrEqual(.25);
  },180000);
  it('refuses profile objects that are not registered field for field',()=>{
    const forged={...V14_PHYSICS_REFINED,calibration:{...PR14_RESEARCH_PROFILE,internalPgsIterations:1}};
    expect(()=>new V14CourseRun(raw,'practice-01',undefined,forged)).toThrow(/Unregistered calibration/);
    expect(()=>new V14CourseRun(raw,'practice-01',undefined,{...V14_PHYSICS_REFINED,physicsVersion:'1.4.0-refine.2'})).toThrow(/version mismatch/);
    expect(()=>new V14CourseRun(raw,'practice-01',undefined,{...V14_PHYSICS_SINGLE_STEP,id:'v14-refined'})).toThrow(/version mismatch/);
    // Key order is irrelevant: same key set and identical values are the same registered profile.
    const reordered={...V14_PHYSICS_REFINED,calibration:Object.fromEntries(Object.entries(V14_PHYSICS_REFINED.calibration!).reverse()) as unknown as V14Calibration};
    const r2=new V14CourseRun(raw,'practice-01',undefined,reordered);try{r2.abort();expect(r2.result().physicsVersion).toBe('1.4.0-refine.1');}finally{r2.dispose();}
    const cloned=new V14CourseRun(raw,'practice-01',undefined,JSON.parse(JSON.stringify(V14_PHYSICS_REFINED)));
    try{cloned.abort();expect(cloned.result().physicsVersion).toBe('1.4.0-refine.1');}finally{cloned.dispose();}
  });
  it('records ad-hoc calibrations as custom and never emits an official replay for them',()=>{
    const run=new V14CourseRun(raw,'practice-01',undefined,{...PR14_RESEARCH_PROFILE});
    try{
      run.abort();const r=run.result();
      expect([r.physicsProfile,r.physicsVersion]).toEqual(['custom','1.4.0-custom']);
      expect(run.replayRecord()).toBeNull();
    }finally{run.dispose();}
  });
});

describe('v1.4 replay records keep and enforce the physics version',()=>{
  it.each([V14_PHYSICS_REFINED,V14_PHYSICS_SINGLE_STEP])('replays a complete $id run under its recorded profile',profile=>{
    const d=digest(new V14CourseRun(raw,'practice-01',undefined,profile));
    const replay=d.replay!;
    expect(replay.replayFormat).toBe('forge-v14-replay-1');
    expect([replay.physicsProfile,replay.physicsVersion]).toEqual([profile.id,profile.physicsVersion]);
    expect(replay.physicsCalibration).toEqual(profile.calibration??null);
    expect(replay.machineJson).toBe(raw);
    expect(replay.expected).toEqual({reason:d.full.reason,ticks:d.full.ticks,progress:d.full.progress,energyJ:d.full.energyJ,score:d.full.score});
    const v=verifyV14Replay(JSON.parse(JSON.stringify(replay)) as V14ReplayRecord);
    expect(v.mismatches).toEqual([]);expect(v.ok).toBe(true);
    expect(v.result.physicsVersion).toBe(profile.physicsVersion);
  },180000);
  it('replays a host-aborted run at exactly the recorded outer tick',()=>{
    const run=new V14CourseRun(raw,'practice-01');
    let replay:V14ReplayRecord;
    try{for(let i=0;i<400;i++)run.step();run.abort();replay=run.replayRecord()!;}finally{run.dispose();}
    expect([replay.outerTicks,replay.expected.reason,replay.expected.ticks]).toEqual([400,'HOST_ABORT',40]);
    expect(verifyV14Replay(replay).ok).toBe(true);
    const shifted=verifyV14Replay({...replay,outerTicks:401});
    expect(shifted.ok).toBe(false);expect(shifted.mismatches).toContain('ticks');
  },180000);
  it('refuses to replay under a different physics version or calibration, and detects tampered outcomes',()=>{
    const run=new V14CourseRun(raw,'practice-01',undefined,V14_PHYSICS_SINGLE_STEP);
    let replay:V14ReplayRecord;
    try{for(let i=0;i<14760&&!run.done;i++)run.step();replay=run.replayRecord()!;}finally{run.dispose();}
    expect(()=>verifyV14Replay({...replay,physicsVersion:'1.4.0-refine.1'})).toThrow(/version mismatch/);
    expect(()=>verifyV14Replay({...replay,physicsProfile:'v14-refined'})).toThrow(/version mismatch/);
    expect(()=>verifyV14Replay({...replay,physicsCalibration:{solverIterations:16}})).toThrow(/calibration/);
    // The single-step registry uses null, but omission is not a valid replay record.
    const missingCalibration={...replay} as Record<string,unknown>;
    delete missingCalibration.physicsCalibration;
    expect(()=>verifyV14Replay(missingCalibration as unknown as V14ReplayRecord)).toThrow(/Missing.*physicsCalibration/);
    // Review findings (PR #15): identity fields are validated; a missing profile id is never defaulted.
    expect(()=>verifyV14Replay({...replay,physicsProfile:undefined as never})).toThrow(/Unknown recorded/);
    expect(()=>verifyV14Replay({...replay,physicsProfile:'' as never})).toThrow(/Unknown recorded/);
    expect(()=>verifyV14Replay({...replay,rulesetVersion:'terrain-open-2' as never})).toThrow(/ruleset/);
    expect(()=>verifyV14Replay({...replay,catalogVersion:'ground-9' as never})).toThrow(/ruleset/);
    expect(()=>verifyV14Replay({...replay,engineVersion:'0.22.0' as never})).toThrow(/ruleset/);
    expect(()=>verifyV14Replay({...replay,engineVariant:replay.engineVariant==='scalar'?'deterministic-simd128':'scalar'})).toThrow(/engine identity/);
    expect(()=>verifyV14Replay({...replay,engineWasmSha256:'0'.repeat(64)})).toThrow(/engine identity/);
    // A naturally terminated run must have ended at exactly the recorded outer tick count.
    const extra=verifyV14Replay({...replay,outerTicks:replay.outerTicks+1});
    expect(extra.ok).toBe(false);expect(extra.mismatches).toEqual(['outerTicks']);
    // Same calibration in another key order is accepted.
    const reordered=Object.fromEntries(Object.entries(V14_PHYSICS_REFINED.calibration!).reverse()) as unknown as V14Calibration;
    expect(sameV14Calibration(reordered,V14_PHYSICS_REFINED.calibration)).toBe(true);
    expect(sameV14Calibration({...reordered,maxCcdSubsteps:3},V14_PHYSICS_REFINED.calibration)).toBe(false);
    expect(sameV14Calibration(null,undefined)).toBe(true);expect(sameV14Calibration(null,{solverIterations:16})).toBe(false);
    const tampered=verifyV14Replay({...replay,expected:{...replay.expected,ticks:replay.expected.ticks+1}});
    expect(tampered.ok).toBe(false);expect(tampered.mismatches).toEqual(['ticks']);
  },180000);
});
