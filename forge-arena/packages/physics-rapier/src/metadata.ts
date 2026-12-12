import RAPIER from '@dimforge/rapier3d-deterministic';
import * as rapierWasm from '@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm';
import {
  DEFAULT_P0_WORLD_CONFIG,
  type EngineMetadata,
  type PhysicsWorldConfig,
} from './types.js';

export const RAPIER_PACKAGE_VERSION = '0.21.0';
export const RAPIER_WASM_EXPECTED_SHA256 =
  '4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';
export const RAPIER_WASM_EXPECTED_BYTES = 3105893;

/**
 * Reads the current WebAssembly linear memory size in bytes from Rapier's WASM exports.
 * Returns null if the runtime environment does not expose the memory export.
 */
export function readWasmLinearMemoryBytes(): number | null {
  try {
    const wasmExports = rapierWasm as unknown as { memory?: WebAssembly.Memory };
    const byteLength = wasmExports?.memory?.buffer?.byteLength;
    return typeof byteLength === 'number' && Number.isFinite(byteLength) ? byteLength : null;
  } catch {
    return null;
  }
}

export function getEngineMetadata(config: PhysicsWorldConfig = DEFAULT_P0_WORLD_CONFIG): EngineMetadata {
  return {
    engineName: 'rapier3d-deterministic',
    packageVersion: RAPIER_PACKAGE_VERSION,
    rapierNativeVersion: RAPIER.version(),
    wasmSha256: RAPIER_WASM_EXPECTED_SHA256,
    wasmByteLength: RAPIER_WASM_EXPECTED_BYTES,
    deterministicBuild: true,
    relaxedSimdPresent: false,
    activeConfig: {
      ...config,
      gravity: [config.gravity[0], config.gravity[1], config.gravity[2]],
    },
  };
}
