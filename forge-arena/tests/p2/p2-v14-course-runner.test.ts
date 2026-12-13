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
  it('runs the actual practice course through settling and 60 powered ticks',()=>{
    const run=new V14CourseRun(raw,'practice-01');
    try{
      for(let i=0;i<420;i++){
        run.step();
        if(run.done)throw new Error('Unexpected termination: '+JSON.stringify(run.result()));
      }
      expect(run.competitionTick).toBe(60);
      expect(run.telemetry().energyJ).toBeGreaterThan(1);
      run.abort();
      expect(run.result().reason).toBe('HOST_ABORT');
    }finally{run.dispose();}
  });
});
