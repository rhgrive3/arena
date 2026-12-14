declare module '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js' {
  export function forgeWithScratch<T>(buffer: Float32Array, fn:(index:number)=>T):T;
}
