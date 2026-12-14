declare const __FORGE_V14_SIMD_AVAILABLE__:boolean;
// A strict standard SIMD v128.const probe; no relaxed SIMD or shared memory.
export function supportsV14Simd():boolean {
  return typeof WebAssembly!=='undefined'&&WebAssembly.validate(Uint8Array.from([
    0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,22,1,20,0,253,12,
    ...Array<number>(16).fill(0),11
  ]));
}
export function createV14RunWorker(preference:'auto'|'scalar'='auto'):Worker {
  if(preference==='auto'&&typeof __FORGE_V14_SIMD_AVAILABLE__!=='undefined'&&__FORGE_V14_SIMD_AVAILABLE__&&supportsV14Simd())
    return new Worker(new URL('../../../web-worker/src/v14-simd-worker.ts',import.meta.url),{type:'module'});
  return new Worker(new URL('../../../web-worker/src/v14-worker.ts',import.meta.url),{type:'module'});
}
