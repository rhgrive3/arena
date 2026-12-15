import {OpenSession} from './open-session';
import {V14_SIMD_ENGINE} from '../../web-worker/src/v14-contract';
import {OPEN_RULES,OPEN_COURSES,OPEN_SCORING} from '../../web-worker/src/open-cup';
import {rankTournamentEntries,type TournamentEntryEvaluation} from '@forge-arena/telemetry';

// No uploaded scores or serialized ranking keys enter the reference environment.
async function adjudicate(submissions:string[]){
  const entries:TournamentEntryEvaluation[]=[];
  const results=[];
  for(const [index,machine] of submissions.entries()){
    const {runs,entry}=await new OpenSession().race({machine,course:'cup',realtime:false});
    if(!entry||entry.status!=='RANKED'||runs.some(f=>f.result.engineWasmSha256!==V14_SIMD_ENGINE.engineWasmSha256))
      throw Error('順位保留 · '+index);
    if(entries.some(e=>e.entryId===entry.entryId))throw Error('重複提出 · '+index);
    // A second independent worker must reproduce all identities and scores.
    const replay=runs.map(f=>f.replay!);
    await new OpenSession().race({machine,course:'cup',realtime:false,replay,results:runs.map(f=>f.result)});
    entries.push(entry);
    results.push({index,entryId:entry.entryId,replay,results:runs.map(f=>({...f.result,provenance:'official-recomputed'}))});
  }
  return {ruleset:OPEN_RULES,courses:OPEN_COURSES,scoring:OPEN_SCORING,results,...rankTournamentEntries(entries)};
}
Object.assign(globalThis,{adjudicate});
