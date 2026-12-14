declare module '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js' {
  export const forgeEngineWasmSha256:string;
  export const forgeScratchAbi:'heap-index'|'externref';
  export function forgeWithScratch<T>(buffer: Float32Array, fn:(scratch:number|Float32Array)=>T):T;
}
