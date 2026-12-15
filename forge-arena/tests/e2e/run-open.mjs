import {checkGrid} from './grid-race.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {startVitePreview,REQUIRED_VIEWPORTS} from './p4p5-e2e-helpers.mjs';

const host=process.env.OPEN_URL?null:await startVitePreview({repoRoot:process.cwd(),childEnv:process.env,browserHost:'127.0.0.1'});
const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
try{
  const p=await browser.newPage();
  const errors=[],earlyWasm=[];
  p.on('request',r=>{if(new URL(r.url()).pathname.endsWith('.wasm'))earlyWasm.push(r.url());});
  p.on('pageerror',e=>{errors.push(e.message);console.log(e.message);});
  const page=await p.goto(process.env.OPEN_URL||host.browserUrl);
  assert(page.ok());
  // Inspect the original HTML. Vite adds preload tags at runtime for import().
  assert.doesNotMatch(await page.text(),/<link[^>]*three-vendor[^>]*>/i);
  await p.waitForSelector('#viewport canvas');
  assert.deepEqual(await p.evaluate(async()=>{
    await document.fonts.ready;
    return Array.from(document.fonts).filter(f=>f.status==='loaded').map(f=>f.family).sort();
  }),['Arena Display','Arena Timing']);
  for(const {width,height} of [{width:320,height:568},...REQUIRED_VIEWPORTS]){
    await p.setViewportSize({width,height});
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
      [...document.querySelectorAll('nav button,#cup,#practice,#customize')].every(b=>{
        const r=b.getBoundingClientRect();
        return r.left>=0&&r.right<=innerWidth&&r.height>=44&&b.scrollWidth<=b.clientWidth;
      })),'overflow or clipped touch control at '+width);
    if(width===390||width===1280)await p.screenshot({path:'/tmp/forge-'+width+'.png',fullPage:true});
  }
  // Exercise all controls and both dialogs at the compact layout.
  await p.setViewportSize({width:390,height:844});
  assert.deepEqual(earlyWasm,[],'Initial UI must not load a physics engine before racing');
  await p.click('#customize');
  for(const [id,step] of [['speed','2.9'],['steer','1.9']]){
    const initial=await p.inputValue('#'+id);
    await p.click('[data-minus='+id+']');
    assert.equal(await p.inputValue('#'+id),step);
    await p.click('[data-plus='+id+']');
    assert.equal(await p.inputValue('#'+id),initial);
  }
  await p.uncheck('#skin');
  await p.check('#skin');
  await p.click('[data-model=Swift]');
  await p.selectOption('#gear','15');
  await p.click('#edit');
  const raw=await p.inputValue('#source');
  const m=JSON.parse(raw);
  assert.equal(m.parts.find(a=>a.kind==='motor').ratio,15);
  await p.fill('#source','{}');await p.click('#apply');
  assert(await p.textContent('#errors'));
  m.controller.statements[0]='targetSpeed = 3.1';
  await p.fill('#source',JSON.stringify(m));await p.click('#apply');
  assert(await p.isDisabled('[data-plus=speed]'));
  assert(await p.isDisabled('[data-minus=steer]'));
  await p.click('#back');
  await p.click('#fast');
  await p.selectOption('#course','lab-flat');
  await p.click('#practice');
  await p.click('#pause');
  assert.equal(await p.textContent('#phase'),'PAUSED');
  await p.click('#pause');
  const wait=async()=>{
    await p.waitForSelector('#practice:visible',{timeout:240000});
    console.log(await p.textContent('#feedback'));
  };
  await wait();
  console.log((await p.textContent('#stats')).slice(0,680));
  assert.match(await p.textContent('#splits'),/FINISHED/);
  assert(await p.locator('body.victory').count());
  await p.click('[data-panel=analysis]');
  const download=p.waitForEvent('download');
  await p.click('#download');
  const replay=JSON.parse(await fs.readFile(await (await download).path(),'utf8'));
  assert.equal(replay.runs[0].machineJson,JSON.stringify(m));
  const verify=async()=>{
    await p.setInputFiles('#replayFile',{name:'race.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(replay))});
    await p.waitForSelector('#pause:visible');await wait();
  };
  await verify();
  assert.match(await p.textContent('#feedback'),/リプレイ一致/);
  replay.runs[0].expected.energyJ++;
  await verify();
  assert.match(await p.textContent('#feedback'),/一致しません/);
  assert.equal(await p.locator('body.victory').count(),0);
  await p.click('#customize');
  await p.click('[data-model=Atlas]');
  await p.selectOption('#gear','10');
  await p.click('#back');
  await p.click('#cup');await wait();
  assert.match(await p.textContent('#board'),/4\/5 完走/);
  assert.equal(await p.locator('#splits .row').count(),5);
  const splits=await p.textContent('#splits');
  await checkGrid(p);
  assert.equal(await p.textContent('#splits'),splits);
  await p.click('[data-panel=analysis]');
  const cupFile=p.waitForEvent('download');
  await p.click('#download');
  assert.equal(JSON.parse(await fs.readFile(await (await cupFile).path(),'utf8')).runs.length,5);
  await p.click('#back');
  assert.deepEqual(errors,[]);
  await p.click('[data-panel=records]');
  await p.screenshot({path:'/tmp/forge-ranking.png',fullPage:true});
  await p.click('#back');await p.click('#customize');
  await p.selectOption('#gear','15');
  await p.click('[data-model=Swift]');
  await p.click('#back');await p.click('[data-panel=records]');
  await p.click('#board button');
  assert.equal(await p.inputValue('#gear'),'10');
  assert.equal(await p.getAttribute('[data-model=Atlas]','aria-pressed'),'true');
  for(const id of ['speed','steer','gear'])assert(await p.isEnabled('#'+id));
  console.log('OPEN E2E PASS',await p.textContent('#board'));
}finally{await browser.close();await host?.stop();}
