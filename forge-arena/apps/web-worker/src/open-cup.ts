import {computeCompetitionScore, computeScoringConfigHash, evaluateTournamentEntry,
  PROVISIONAL_SCORING_CONFIG_V1, type ScoringConfig} from '@forge-arena/telemetry';
import {COMPETITION_COURSE_IDS} from '@forge-arena/tracks';
import {OPEN_PHYSICS,sameV14Calibration} from './v14-physics-profile';
import {V14_SCALAR_ENGINE,V14_SIMD_ENGINE,V14_RESULT_IDENTITY,type V14Result} from './v14-contract';

export const OPEN_SEED=101;
export const OPEN_RULES='terrain-open-1-v14.1';
export const OPEN_SCORING:ScoringConfig=Object.freeze({
  ...PROVISIONAL_SCORING_CONFIG_V1,version:OPEN_RULES,tRefS:15,eRefJ:1800,calibrated:true,
});
const courseHashes={
  hill:'f6e67d22328333e644f54a36021e253b62bff587f092b389ee62235969207b99',
  step:'227a27671aed656766f5c622b40d4bb1241669f79467350f2204f4118e7858ce',
  grip:'a7621b72fa17e7d1a789419fed5574d1d1e8794e7981417648277bffaf959436',
  offset:'435cd88a08a0d45ef1931a192078424ec6bdc8fbec9e9a2ef94ce04b2a25ca41',
  mixed:'7116d292401f919affea7c7ad49d052f26eec9ef854d4c2870dd432ef5b3a646',
} as const;
export const OPEN_COURSES=Object.freeze(COMPETITION_COURSE_IDS.map(id=>Object.freeze({
  id,hash:courseHashes[id],
})));

/** Only call with fresh worker results. No client file or history score is authoritative. */
export function evaluateOpenCup(results:readonly V14Result[]){
  const first=results[0];
  if(!first||results.length!==OPEN_COURSES.length)throw Error('5 コースの走行が必要です');
  const hash=computeScoringConfigHash(OPEN_SCORING);
  const runs=results.map((r,i)=>{
    const course=OPEN_COURSES[i]!;
    if(r.machineHash!==first.machineHash||r.costCr!==first.costCr||r.massKg!==first.massKg||
       r.courseId!==course.id||r.courseHash!==course.hash||r.rulesetVersion!==OPEN_RULES||
       r.catalogVersion!==V14_RESULT_IDENTITY.catalogVersion||r.engineVersion!==V14_RESULT_IDENTITY.engineVersion||
       r.physicsProfile!==OPEN_PHYSICS.id||r.physicsVersion!==OPEN_PHYSICS.physicsVersion||
       !sameV14Calibration(r.physicsCalibration,OPEN_PHYSICS.calibration)||
       r.engineVariant!==first.engineVariant||r.engineWasmSha256!==first.engineWasmSha256||
       ![V14_SCALAR_ENGINE,V14_SIMD_ENGINE].some(e=>e.engineVariant===r.engineVariant&&e.engineWasmSha256===r.engineWasmSha256)||
       r.resultVersion!=='1.4-open'||!r.calibrated)throw Error('競技条件が一致しません');
    if(r.reason==='SIM_ENERGY_ANOMALY'||r.score===null)throw Error('順位保留 · '+r.reason);
    const score=computeCompetitionScore({...r,reason:r.reason},OPEN_SCORING)?.score;
    if(score!==r.score||r.timeS!==r.ticks/120||r.ticks<1||r.costCr>1000||
       (r.reason!=='FINISHED'&&r.progress>=1))throw Error('無効な競技記録');
    return {...r,reason:r.reason,rulesetHash:hash,dtNumerator:1 as const,dtDenominator:120 as const};
  });
  return evaluateTournamentEntry(first.machineHash,OPEN_COURSES.map(c=>c.hash),hash,runs);
}
