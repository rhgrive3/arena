import { createHash } from 'node:crypto';
import { existsSync,readFileSync,readdirSync } from 'node:fs';
import { dirname,join,resolve,relative,sep } from 'node:path';
import type { Plugin } from 'vite';

const SCALAR_WASM='4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';
const SCALAR_GLUE='62bd436077d116fe65dcf4710d3d993b64d19d0879b3ae23b58930347d1b1fff';
export const V14_SIMD_WASM='b547d15ce13c5ee027557361f2850b58027d127075e86ae6643f3949b970eb94';
const V14_SIMD_GLUE='649e714e295ad975803a7b3a08dd2c95abfdd414b06fd92901d7503c389dfe28';
const SOURCE_COMMIT='b716d375efc0201003f0cd9ef7168eee0b62c177';
const sha=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
export interface V14SimdPackage {readonly dir:string;readonly glueSha256:string}
export function readV14SimdPackage(repoRoot:string):V14SimdPackage|null {
  const dir=resolve(repoRoot,'vendor/rapier-v14-simd'),manifestPath=join(dir,'manifest.json');
  if(!existsSync(dir))return null;
  if(!existsSync(manifestPath))throw Error('Incomplete v1.4 SIMD engine');
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8')) as {sourceCommit:string;wasmSha256:string;files:Record<string,string>};
  if(manifest.sourceCommit!==SOURCE_COMMIT||manifest.wasmSha256!==V14_SIMD_WASM)throw Error('Unapproved v1.4 SIMD engine identity');
  const actual:string[]=[];
  const walk=(folder:string)=>{for(const item of readdirSync(folder,{withFileTypes:true})){
    const p=join(folder,item.name);if(item.isSymbolicLink())throw Error('Unexpected SIMD package symlink');
    if(item.isDirectory())walk(p);else if(item.isFile()&&p!==manifestPath)actual.push(relative(dir,p).split(sep).join('/'));
  }};
  walk(dir);
  if(JSON.stringify(actual.sort())!==JSON.stringify(Object.keys(manifest.files).sort()))throw Error('SIMD package file set differs');
  for(const p of actual)if(sha(readFileSync(join(dir,p)))!==manifest.files[p])throw Error('SIMD package digest differs: '+p);
  if(manifest.files['pkg/rapier_wasm3d_bg.wasm']!==V14_SIMD_WASM||manifest.files['pkg/rapier_wasm3d_bg.js']!==V14_SIMD_GLUE||!manifest.files['pkg/rapier.js'])throw Error('SIMD package missing verified runtime');
  return {dir:join(dir,'pkg'),glueSha256:V14_SIMD_GLUE};
}

/** Keep the v1.3 pinned package and its engine identity untouched. Only the
 * dedicated SIMD candidate worker (or explicitly selected differential tests)
 * resolves Rapier from the independently validated vendor package. */
export function forgeRapierGlue(simd:V14SimdPackage|null=null,forceSimd=false):Plugin {
  let useSimd=forceSimd;
  const pkg='@dimforge/rapier3d-deterministic';
  return {
    name:'forge-rapier-batch-scratch',enforce:'pre',
    configResolved(config){
      const entry=config.bundleChain?.at(-1)?.replaceAll('\\','/');
      useSimd=forceSimd||Boolean(simd&&config.isWorker&&entry?.endsWith('/v14-simd-worker.ts'));
      if(useSimd&&!simd)throw Error('SIMD worker requested without verified engine');
    },
    resolveId(id){
      if(!useSimd||!simd)return null;
      if(id===pkg)return join(simd.dir,'rapier.js');
      if(id===pkg+'/rapier_wasm3d_bg.wasm'||id===pkg+'/rapier_wasm3d_bg.js')return join(simd.dir,id.slice(pkg.length+1));
      return null;
    },
    transform(code,id){
      const file=id.split('?')[0]!,normalized=file.replaceAll('\\','/');
      const isScalar=normalized.endsWith('/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js');
      const isSimd=simd!==null&&resolve(file)===resolve(simd.dir,'rapier_wasm3d_bg.js');
      if(!isScalar&&!isSimd)return;
      if(sha(code)!==(isSimd?V14_SIMD_GLUE:SCALAR_GLUE))this.error('Unexpected Rapier glue');
      if(sha(readFileSync(join(dirname(file),'rapier_wasm3d_bg.wasm')))!==(isSimd?V14_SIMD_WASM:SCALAR_WASM))this.error('Unexpected Rapier WASM binary');
      if(isSimd){
        // wasm-bindgen 0.2.130 uses direct externref instead of the legacy borrowed heap.
        // Both raw vector operations must forward the typed array directly; the native
        // sidecar then validates every import's exact Wasm function type when linking.
        if(!/wasm\.rawrigidbodyset_rbTranslation\(this\.__wbg_ptr,\s*handle,\s*scratch_buffer\)/.test(code)||!/wasm\.rawcontactmanifold_normal\(this\.__wbg_ptr,\s*scratch_buffer\)/.test(code))this.error('Unexpected SIMD externref scratch ABI');
        return {code:code+`\nexport const forgeScratchAbi='externref';\nexport function forgeWithScratch(buffer,fn){return fn(buffer);}\n`,map:null};
      }
      if(!code.includes('function addBorrowedObject(')||!code.includes('heap[stack_pointer++] = undefined'))this.error('Rapier scratch ABI changed');
      return {code:code+`\nexport const forgeScratchAbi='heap-index';\nexport function forgeWithScratch(buffer, fn) {\n  const index = addBorrowedObject(buffer);\n  try { return fn(index); } finally { heap[stack_pointer++] = undefined; }\n}\n`,map:null};
    }
  };
}
