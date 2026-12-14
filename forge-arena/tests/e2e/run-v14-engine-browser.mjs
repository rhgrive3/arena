import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
const servedWasm=new Set();
import {chromium,firefox,webkit} from 'playwright-core';
const root=path.resolve('apps/web/dist');
const mime={'.html':'text/html','.js':'text/javascript','.wasm':'application/wasm','.css':'text/css','.json':'application/json'};
const server=http.createServer(async(req,res)=>{
  try{const pathname=new URL(req.url,'http://localhost').pathname;
    const target=path.resolve(root,'.'+pathname);
    if(!target.startsWith(root+path.sep))throw Error('invalid path');
    const data=await fs.readFile(target);
    if(path.extname(target)==='.wasm')servedWasm.add(createHash('sha256').update(data).digest('hex'));
    res.setHeader('Content-Type',mime[path.extname(target)]??'application/octet-stream');res.end(data);
  }catch{res.statusCode=404;res.end('not found');}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+server.address().port+'/v14-engine-probe.html';
const machine=await fs.readFile('fixtures/machines/reference-rover-v14.json','utf8');
const scalarHash='4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551';
const simdHash='b547d15ce13c5ee027557361f2850b58027d127075e86ae6643f3949b970eb94';
const reports=[];
try{
  for(const [name,type] of Object.entries({chromium,firefox,webkit})){
    const b=await type.launch({headless:true});
    try{
      const page=await b.newPage();
      page.on('pageerror',e=>console.error(name,e));
      await page.goto(url);
      await page.waitForFunction(()=>Boolean(globalThis.forgeV14EngineProbe));
      assert.equal(await page.evaluate(()=>globalThis.forgeV14EngineProbe.supportsV14Simd()),true);
      const run=preference=>page.evaluate(({preference,machine})=>globalThis.forgeV14EngineProbe.run(preference,machine),{preference,machine});
      servedWasm.clear();const a=await run('scalar');
      assert(servedWasm.has(scalarHash),name+' scalar binary was not served');
      assert(!servedWasm.has(simdHash),name+' scalar worker loaded SIMD');
      servedWasm.clear();const s=await run('auto');
      assert(servedWasm.has(simdHash),name+' SIMD binary was not served');
      assert(!servedWasm.has(scalarHash),name+' SIMD worker loaded scalar');
      assert.equal(a.result.engineVariant,'scalar');assert.equal(a.result.engineWasmSha256,scalarHash);
      assert.equal(s.result.engineVariant,'deterministic-simd128');assert.equal(s.result.engineWasmSha256,simdHash);
      const comparable=r=>{const {engineVariant,engineWasmSha256,...result}=r.result;return {result,poses:r.poses,telemetry:r.telemetry};};
      assert.deepEqual(comparable(s),comparable(a),name+' scalar/SIMD result, telemetry, or final pose mismatch');
      // A browser lacking standard SIMD must select the untouched scalar worker.
      await page.evaluate(()=>{const validate=WebAssembly.validate.bind(WebAssembly);WebAssembly.validate=bytes=>bytes instanceof Uint8Array&&bytes.length===43?false:validate(bytes);});
      const fallback=await run('auto');
      assert.equal(fallback.result.engineVariant,'scalar');assert.deepEqual(comparable(fallback),comparable(a));
      reports.push({name,scalar:a.timing,simd:s.timing,reason:s.result.reason,ticks:s.result.ticks,parity:true});
      console.log('V14_BROWSER '+JSON.stringify(reports.at(-1)));
    }finally{await b.close();}
  }
  await fs.writeFile(process.env.FORGE_V14_BROWSER_OUTPUT??'/tmp/v14-browser.json',JSON.stringify(reports,null,2));
}finally{await new Promise(r=>server.close(r));}
