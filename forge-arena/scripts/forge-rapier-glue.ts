import { createHash } from 'node:crypto';
import { readFileSync,readdirSync } from 'node:fs';
import { dirname,join,resolve,relative,sep } from 'node:path';
import type { Plugin } from 'vite';

const LEGACY_WASM='4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';
const LEGACY_GLUE='62bd436077d116fe65dcf4710d3d993b64d19d0879b3ae23b58930347d1b1fff';
const CORRECTED_GLUE='649e714e295ad975803a7b3a08dd2c95abfdd414b06fd92901d7503c389dfe28';
const SOURCE_COMMIT='b716d375efc0201003f0cd9ef7168eee0b62c177';
const PINS={
  scalar:{wasm:'7d1fcf99fc8d3196b8009382c7129357b14b371e8e9528e8c8cf933c87622b59',manifest:'7d9af964f83d7072c32da58e2fe39ff175835f4c55070d979e2482440d6d8779'},
  simd:{wasm:'b6d421ecddb31ab002d3295208a3133037e195e2db0a10a8b5f2245d9ca5ed66',manifest:'5e2577ec02e9783379573f06d433e64a85e7c8db2134835d0add9ae06c11a198'},
} as const;
const sha=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
export type EngineMode=keyof typeof PINS;
export interface V14EnginePackage {readonly dir:string;readonly mode:EngineMode}
export function readV14EnginePackage(repoRoot:string,mode:EngineMode):V14EnginePackage{
  const dir=resolve(repoRoot,'vendor/rapier-v14-pid-'+mode),manifestPath=join(dir,'manifest.json'),pin=PINS[mode];
  const bytes=readFileSync(manifestPath);
  if(sha(bytes)!==pin.manifest)throw Error('Unapproved v1.4 '+mode+' manifest');
  const manifest=JSON.parse(bytes.toString('utf8')) as {sourceCommit:string;wasmSha256:string;mode:string;nativePidAxisFix:boolean;files:Record<string,string>};
  if(manifest.sourceCommit!==SOURCE_COMMIT||manifest.wasmSha256!==pin.wasm||manifest.mode!==mode||manifest.nativePidAxisFix!==true)throw Error('Unapproved v1.4 engine identity');
  const actual:string[]=[];
  const walk=(folder:string)=>{for(const item of readdirSync(folder,{withFileTypes:true})){
    const p=join(folder,item.name);if(item.isSymbolicLink())throw Error('Unexpected engine package symlink');
    if(item.isDirectory())walk(p);else if(item.isFile()&&p!==manifestPath)actual.push(relative(dir,p).split(sep).join('/'));
  }};
  walk(dir);
  if(JSON.stringify(actual.sort())!==JSON.stringify(Object.keys(manifest.files).sort()))throw Error('Engine package file set differs');
  for(const p of actual)if(sha(readFileSync(join(dir,p)))!==manifest.files[p])throw Error('Engine package digest differs: '+p);
  if(manifest.files['pkg/rapier_wasm3d_bg.wasm']!==pin.wasm||manifest.files['pkg/rapier_wasm3d_bg.js']!==CORRECTED_GLUE||!manifest.files['pkg/rapier.js'])throw Error('Engine package missing verified runtime');
  return {dir:join(dir,'pkg'),mode};
}
export function forgeRapierGlue(packages:readonly V14EnginePackage[]=[],force?:EngineMode):Plugin {
  let selected:V14EnginePackage|undefined;
  const pkg='@dimforge/rapier3d-deterministic';
  return {
    name:'forge-rapier-batch-scratch',enforce:'pre',
    configResolved(config){
      const entry=config.bundleChain?.at(-1)?.replaceAll('\\','/');
      const mode=force??(config.isWorker&&entry?.endsWith('/v14-simd-worker.ts')?'simd':config.isWorker&&entry?.endsWith('/v14-worker.ts')?'scalar':undefined);
      selected=packages.find(p=>p.mode===mode);
      if(mode&&!selected)throw Error('v1.4 worker requested without verified '+mode+' engine');
    },
    resolveId(id){
      if(!selected)return null;
      if(id===pkg)return join(selected.dir,'rapier.js');
      if(id===pkg+'/rapier_wasm3d_bg.wasm'||id===pkg+'/rapier_wasm3d_bg.js')return join(selected.dir,id.slice(pkg.length+1));
      return null;
    },
    transform(code,id){
      const file=id.split('?')[0]!,normalized=file.replaceAll('\\','/');
      const legacy=normalized.endsWith('/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js');
      const corrected=packages.find(p=>resolve(file)===resolve(p.dir,'rapier_wasm3d_bg.js'));
      if(!legacy&&!corrected)return;
      if(selected!==corrected) this.error('Wrong Rapier engine resolved for this bundle');
      const wasmHash=corrected?PINS[corrected.mode].wasm:LEGACY_WASM;
      if(sha(code)!==(corrected?CORRECTED_GLUE:LEGACY_GLUE))this.error('Unexpected Rapier glue');
      if(sha(readFileSync(join(dirname(file),'rapier_wasm3d_bg.wasm')))!==wasmHash)this.error('Unexpected Rapier WASM binary');
      const identity='\nexport const forgeEngineWasmSha256='+JSON.stringify(wasmHash)+';\n';
      if(corrected){
        if(!/wasm\.rawrigidbodyset_rbTranslation\(this\.__wbg_ptr,\s*handle,\s*scratch_buffer\)/.test(code)||!/wasm\.rawcontactmanifold_normal\(this\.__wbg_ptr,\s*scratch_buffer\)/.test(code))this.error('Unexpected externref scratch ABI');
        return {code:code+identity+"\nexport const forgeScratchAbi='externref';\nexport function forgeWithScratch(buffer,fn){return fn(buffer);}\n",map:null};
      }
      if(!code.includes('function addBorrowedObject(')||!code.includes('heap[stack_pointer++] = undefined'))this.error('Rapier scratch ABI changed');
      return {code:code+identity+"\nexport const forgeScratchAbi='heap-index';\nexport function forgeWithScratch(buffer, fn) {\n  const index = addBorrowedObject(buffer);\n  try { return fn(index); } finally { heap[stack_pointer++] = undefined; }\n}\n",map:null};
    }
  };
}
