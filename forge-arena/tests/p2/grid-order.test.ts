import {describe,it,expect} from 'vitest';
import {gridOrder,type Standing} from '../../apps/web/src/grid-session';

const finish=(tick:number):Standing=>({reason:'FINISHED',tick,progress:1});
describe('parallel sprint standings',()=>{
  it('ties on the actual finish tick and ignores time spent in an unfinished lane',()=>{
    expect(gridOrder([{tick:60,reason:'OUT_OF_BOUNDS',progress:.99},finish(1401),finish(1400),finish(1400)])).toEqual([
      {lane:2,rank:1},{lane:3,rank:1},{lane:1,rank:3},{lane:0,rank:4},
    ]);
  });
  it('uses legal progress before the finish, including shared positions',()=>{
    const lanes=[.5,.6,.6,.25].map(progress=>({reason:null,tick:130,progress}));
    expect(gridOrder(lanes)).toEqual([{lane:1,rank:1},{lane:2,rank:1},{lane:0,rank:3},{lane:3,rank:4}]);
  });
});
