import {describe,it,expect} from 'vitest';
import {needsCcd} from '@forge-arena/sim-core';
describe('v1.4 selective CCD candidate policy',()=>{
  const profile={bodyId:'body',minThicknessM:0.4,radiusM:0.35,alwaysOn:false};
  it('does not enable CCD indiscriminately for slow thick isolated bodies',()=>{
    expect(needsCcd(profile,{linvel:[0,0,0],angvel:[0,0,0]},1/120)).toBe(false);
  });
  it('enables CCD for high linear or rotational travel, unknown states and forced risk',()=>{
    expect(needsCcd(profile,{linvel:[30,0,0],angvel:[0,0,0]},1/120)).toBe(true);
    expect(needsCcd(profile,{linvel:[0,0,0],angvel:[0,60,0]},1/120)).toBe(true);
    expect(needsCcd(profile,{linvel:[NaN,0,0],angvel:[0,0,0]},1/120)).toBe(true);
    expect(needsCcd({...profile,alwaysOn:true},{linvel:[0,0,0],angvel:[0,0,0]},1/120)).toBe(true);
  });
});
