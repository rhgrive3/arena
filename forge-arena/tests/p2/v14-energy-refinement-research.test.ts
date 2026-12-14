import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {V14CourseRun} from '../../apps/web-worker/src/v14-course-runner';
import {COMPETITION_COURSE_IDS,LAB_COURSE_IDS} from '@forge-arena/tracks';

const raw=fs.readFileSync('fixtures/machines/reference-rover-v14.json','utf8');
const profile={physicsStepsPerTick:2 as const,adaptiveRefine:true,contactSpeedUncertaintyRadS:120,solverIterations:16,internalPgsIterations:4,maxCcdSubsteps:2};
const rows:unknown[]=[];
const cases:{course:string;seed?:number;raw:string;label:string}[]=[];
for(const course of ['practice-01',...COMPETITION_COURSE_IDS,...LAB_COURSE_IDS])cases.push({course,raw,label:'reference'});
for(const seed of [1,20261214,4294967295])for(const course of COMPETITION_COURSE_IDS)cases.push({course,seed,raw,label:'rover'});
for(const factor of [.5,1]){
  const m=JSON.parse(raw);
  m.controller={version:'expr-1.0',state:{},statements:[],outputs:Object.fromEntries(m.actuators.map((a:{id:string})=>[a.id,{mode:'drive',expr:String(a.id.endsWith('R')?-factor:factor)}]))};
  for(const course of ['practice-01','lab-flat','step','mixed'])cases.push({course,raw:JSON.stringify(m),label:'constant-'+factor});
}
describe.skipIf(process.env.FORGE_ENERGY_REFINEMENT_RESEARCH!=='1')('experimental energy refinement (not official calibration)',()=>{
  it.each(cases)('$label $course $seed',c=>{
    const r=new V14CourseRun(c.raw,c.course,c.seed,profile);
    try{
      const trace=createHash('sha256');
      const poses=new ArrayBuffer(r.bodyCount*28);
      for(let i=0;i<14760&&!r.done;i++){
        r.step();
        r.writePoses(poses);
        trace.update(new Uint8Array(poses));
        trace.update(JSON.stringify(r.telemetry()));
      }
      if(!r.done)r.abort();
      const x=r.result(),a=x.energyAudit;
      expect(['SIM_ENERGY_ANOMALY','SIM_NUMERICAL_FAILURE','INVALID_DESIGN','HOST_ABORT']).not.toContain(x.reason);
      expect(a.maxPositiveTickResidualJ).toBeLessThanOrEqual(.25);
      expect(a.maxPositiveRunResidualJ).toBeLessThanOrEqual(1);
      expect(a.maxBatteryExcessJ).toBeLessThanOrEqual(.001);
      expect(a.maxGearExcessJ).toBeLessThanOrEqual(.001);
      expect(a.cumulativeBatteryExcessJ).toBeLessThanOrEqual(.01);
      expect(a.cumulativeGearExcessJ).toBeLessThanOrEqual(.01);
      const {engineVariant,engineWasmSha256,...result}=x;
      const row={label:c.label,course:c.course,seed:c.seed,result,refinement:r.refinementStats(),trace:trace.digest('hex')};
      rows.push(row);
      const output=process.env.FORGE_ENERGY_REFINEMENT_OUTPUT;
      if(output)fs.writeFileSync(output,JSON.stringify({engineVariant,engineWasmSha256,rows},null,2));
      console.log('ENERGY_REFINEMENT',JSON.stringify(row));
    }finally{r.dispose();}
  },180000);
});
