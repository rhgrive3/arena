import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import type { Plugin } from 'vite';

// Extend only the verified wasm-bindgen glue. The Rapier WASM binary, solver and
// raw object ownership are unchanged. A single synchronous borrowed scratch
// buffer is reused by the native batch kernels; it never escapes the scope.
export function forgeRapierGlue(): Plugin {
  return {
    name: 'forge-rapier-batch-scratch', enforce: 'pre',
    transform(code, id) {
      const file=id.split('?')[0]!;
      if (!file.replaceAll('\\','/').endsWith('/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js')) return;
      const digest=createHash('sha256').update(code).digest('hex');
      if(digest!=='62bd436077d116fe65dcf4710d3d993b64d19d0879b3ae23b58930347d1b1fff') {
        this.error('Unexpected Rapier 0.21.0 glue; review the pinned batch ABI before building.');
      }
      const wasmDigest=createHash('sha256').update(readFileSync(join(dirname(file),'rapier_wasm3d_bg.wasm'))).digest('hex');
      if(wasmDigest!=='4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551')this.error('Unexpected Rapier WASM binary');
      return {code:code+`\nexport function forgeWithScratch(buffer, fn) {\n  const index = addBorrowedObject(buffer);\n  try { return fn(index); } finally { heap[stack_pointer++] = undefined; }\n}\n`,map:null};
    },
  };
}
