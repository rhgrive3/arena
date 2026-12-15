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
const scalarHash='7d1fcf99fc8d3196b8009382c7129357b14b371e8e9528e8c8cf933c87622b59';
const simdHash='b6d421ecddb31ab002d3295208a3133037e195e2db0a10a8b5f2245d9ca5ed66';
const reports=[];
// Physics activation (docs/v14-physics-activation.md): the worker default must be the build's
// FORGE_V14_PHYSICS_PROFILE (v14-refined when unset), and an explicit request must select the rollback path.
const expectedDefault=process.env.FORGE_V14_PHYSICS_PROFILE??'v14-refined';
const versions={'v14-refined':'1.4.0-refine.1','v14-single-step':'1.4.0-single.1'};
assert(expectedDefault in versions,'unknown FORGE_V14_PHYSICS_PROFILE '+expectedDefault);
const browsers=Object.entries({chromium,firefox,webkit}).filter(([name])=>!process.env.FORGE_V14_BROWSERS||process.env.FORGE_V14_BROWSERS.split(',').includes(name));
assert(browsers.length>0,'no browsers selected');
const assertPhysics=(name,probe,id)=>{
  assert.equal(probe.poseTick,probe.result.ticks,name+' terminal snapshot tick');
  assert.equal(probe.result.physicsProfile,id,name+' physics profile');
  assert.equal(probe.result.physicsVersion,versions[id],name+' physics version');
  assert.equal(probe.replay?.replayFormat,'forge-v14-replay-1',name+' replay missing');
  assert.equal(probe.replay.physicsProfile,id,name+' replay physics profile');
  assert.equal(probe.replay.physicsVersion,versions[id],name+' replay physics version');
  assert.equal(probe.replay.machineJson,machine,name+' replay machine');
  assert.equal(probe.replay.expected.ticks,probe.result.ticks,name+' replay ticks');
};
try{
  for(const [name,type] of browsers){
    const b=await type.launch({headless:true});
    try{
      const page=await b.newPage();
      page.on('pageerror',e=>console.error(name,e));
      await page.goto(url);
      await page.waitForFunction(()=>Boolean(globalThis.forgeV14EngineProbe));
      assert.equal(await page.evaluate(()=>globalThis.forgeV14EngineProbe.supportsV14Simd()),true);
      const run=(preference,physics)=>page.evaluate(({preference,machine,physics})=>globalThis.forgeV14EngineProbe.run(preference,machine,physics),{preference,machine,physics});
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
      assertPhysics(name+' default scalar',a,expectedDefault);assertPhysics(name+' default SIMD',s,expectedDefault);
      // Per-run rollback flag through the real worker request, on both engines.
      const other=expectedDefault==='v14-refined'?'v14-single-step':'v14-refined';
      const ra=await run('scalar',other),rs=await run('auto',other);
      assertPhysics(name+' explicit scalar',ra,other);assertPhysics(name+' explicit SIMD',rs,other);
      assert.deepEqual(comparable(rs),comparable(ra),name+' explicit-profile scalar/SIMD mismatch');
      assert.notEqual(JSON.stringify(comparable(ra).poses),JSON.stringify(comparable(a).poses),name+' profiles did not change the physics');
      const byProfile={[expectedDefault]:a.result,[other]:ra.result};
      // Goldens from the pre-activation baseline 9dfe54b9 (tests/p2/p2-v14-physics-profile.test.ts).
      assert.deepEqual([byProfile['v14-refined'].reason,byProfile['v14-refined'].ticks],['OUT_OF_BOUNDS',626],name+' refined outcome');
      assert.deepEqual([byProfile['v14-single-step'].reason,byProfile['v14-single-step'].ticks],['SIM_ENERGY_ANOMALY',132],name+' single-step outcome');
      // A browser lacking standard SIMD must select the untouched scalar worker.
      await page.evaluate(()=>{const validate=WebAssembly.validate.bind(WebAssembly);WebAssembly.validate=bytes=>bytes instanceof Uint8Array&&bytes.length===43?false:validate(bytes);});
      const fallback=await run('auto');
      assert.equal(fallback.result.engineVariant,'scalar');assert.deepEqual(comparable(fallback),comparable(a));
      // A single practice run cannot detect detached-buffer failures at the course boundary.
      // The official runner replays all five courses and compares every result field and input.
      if(name==='webkit'&&expectedDefault==='v14-refined'){
        await page.goto(new URL('official.html',url).href);
        await page.waitForFunction(()=>typeof globalThis.adjudicate==='function');
        const atlas=await fs.readFile('fixtures/open/Atlas.json','utf8');
        const cup=await page.evaluate(machine=>globalThis.adjudicate([machine]),atlas);
        assert.equal(cup.ranked[0].finishedCount,4);
        assert.deepEqual(cup.results[0].results.map(r=>r.ticks),[1903,1976,1849,1230,1947]);
        console.log('OPEN WebKit five-course replay matched');
      }
      reports.push({name,defaultPhysics:s.result.physicsVersion,scalar:a.timing,simd:s.timing,reason:s.result.reason,ticks:s.result.ticks,
        rollbackPhysics:rs.result.physicsVersion,rollbackReason:rs.result.reason,rollbackTicks:rs.result.ticks,parity:true});
      console.log('V14_BROWSER '+JSON.stringify(reports.at(-1)));
    }finally{await b.close();}
  }
  await fs.writeFile(process.env.FORGE_V14_BROWSER_OUTPUT??'/tmp/v14-browser.json',JSON.stringify(reports,null,2));
}finally{await new Promise(r=>server.close(r));}
