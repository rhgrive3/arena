import fs from 'node:fs';
import path from 'node:path';
import {describe,it,expect} from 'vitest';
import {V14CourseRun} from '../../apps/web-worker/src/v14-course-runner';
const raw=fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname),'../../fixtures/machines/reference-rover-v14.json'),'utf8');
describe('v1.4 candidate course runner',()=>{
  it('uses real single-step poses and returns a simple non-official abort result',()=>{
    const run=new V14CourseRun(raw,'practice-01');
    try{
      const buffer=new ArrayBuffer(run.bodyCount*28);
      run.writePoses(buffer);
      expect(new Float32Array(buffer).every(Number.isFinite)).toBe(true);
      run.step();
      expect(run.done).toBe(false);
      run.abort();
      const result=run.result();
      expect(result.reason).toBe('HOST_ABORT');
      expect(result.score).toBeNull();
      expect(result.calibrated).toBe(false);
      expect(result.provenance).toBe('local');
      expect(result.energyJ).toBe(0);
      expect(result.machineHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.courseHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result).not.toHaveProperty('stateDigest');
      expect(result).not.toHaveProperty('replayHash');
    }finally{run.dispose();}
  });
  it('runs the actual practice course through settling and 120 powered ticks',()=>{
    const run=new V14CourseRun(raw,'practice-01');
    try{
      for(let i=0;i<480;i++){
        run.step();
        if(run.done)throw new Error('Unexpected termination: '+JSON.stringify(run.result()));
      }
      expect(run.competitionTick).toBe(120);
      expect(run.telemetry().energyJ).toBeGreaterThan(1);
      run.abort();
      expect(run.result().reason).toBe('HOST_ABORT');
    }finally{run.dispose();}
  });
  it('measures fixed solver iteration candidates on the actual practice course without relaxing energy limits',()=>{
    const report=[];
    for(const solverIterations of [8,12,16,24]){
      const run=new V14CourseRun(raw,'practice-01',undefined,{solverIterations});
      const start=performance.now();
      try{
        for(let i=0;i<480&&!run.done;i++)run.step();
        const elapsedMs=performance.now()-start;
        const acceptedTicks=run.competitionTick;
        if(!run.done)run.abort();
        const result=run.result();
        report.push({solverIterations,acceptedTicks,elapsedMs,reason:result.reason,audit:result.energyAudit});
      }finally{run.dispose();}
    }
    console.info('V14_FIXED_SOLVER_CALIBRATION '+JSON.stringify(report));
    expect(report.some(x=>x.acceptedTicks>=120&&x.reason==='HOST_ABORT')).toBe(true);
  });
  it('keeps the unpowered practice rover energy audit valid after settling',()=>{
    const neutral=JSON.parse(raw);
    neutral.controller={version:'expr-1.0',state:{},statements:[],outputs:{}};
    const run=new V14CourseRun(JSON.stringify(neutral),'practice-01');
    try{
      for(let i=0;i<480;i++){
        run.step();
        if(run.done)throw new Error('Unpowered reference termination: '+JSON.stringify(run.result()));
      }
      run.abort();
      const result=run.result();
      expect(result.ticks).toBe(120);
      expect(result.energyJ).toBeCloseTo(2,8);
      expect(result.energyAudit.maxPositiveTickResidualJ).toBeLessThanOrEqual(0.25);
      expect(result.energyAudit.maxPositiveRunResidualJ).toBeLessThanOrEqual(1);
    }finally{run.dispose();}
  });
  it('repeats the same powered candidate state and score accounting ten times in one environment',()=>{
    let reference:string|undefined;
    for(let n=0;n<10;n++){
      const run=new V14CourseRun(raw,'practice-01');
      try{
        for(let i=0;i<480;i++){run.step();if(run.done)throw new Error(JSON.stringify(run.result()));}
        const buffer=new ArrayBuffer(run.bodyCount*28);run.writePoses(buffer);
        run.abort();
        const actual=JSON.stringify({poses:Array.from(new Float32Array(buffer)),result:run.result()});
        if(reference===undefined)reference=actual;else expect(actual).toBe(reference);
      }finally{run.dispose();}
    }
  });
  it('records the candidate reference rover full-course outcome for calibration, never certifies it',()=>{
    const run=new V14CourseRun(raw,'practice-01');
    try{
      const start=performance.now();
      for(let i=0;i<14760&&!run.done;i++)run.step();
      if(!run.done)throw new Error('Course did not terminate at its fixed tick limit');
      const result=run.result();
      console.info('V14_REFERENCE_FULL_COURSE '+JSON.stringify({result,elapsedMs:performance.now()-start}));
      expect(result.calibrated).toBe(false);
      if(result.reason==='SIM_ENERGY_ANOMALY'||result.reason==='SIM_NUMERICAL_FAILURE'||result.reason==='INVALID_DESIGN')expect(result.score).toBeNull();
      expect(result.ticks).toBeGreaterThanOrEqual(120);
    }finally{run.dispose();}
  },30000);
});
