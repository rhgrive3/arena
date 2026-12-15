import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

export async function checkGrid(p){
  await p.click('#duel');
  assert.equal(await p.locator('.slot').count(),3);
  await p.click('#addLane');
  assert.equal(await p.locator('.slot').count(),4);
  await p.setInputFiles('#gridFiles',{name:'one.json',mimeType:'application/json',buffer:Buffer.from('{}')});
  await p.waitForFunction(()=>document.querySelector('#gridError').textContent.includes('2〜4'));
  const atlas=await fs.readFile('fixtures/open/Atlas.json');
  await p.setInputFiles('#gridFiles',[
    {name:'valid.json',mimeType:'application/json',buffer:atlas},
    {name:'bom.json',mimeType:'application/json',buffer:Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),atlas])},
  ]);
  await p.waitForFunction(()=>document.querySelector('#gridError').textContent.includes('BOM'));
  assert.equal(await p.locator('.slot').count(),4);
  await p.setInputFiles('#gridFiles',['fixtures/open/Atlas.json','fixtures/open/Kestrel.json']);
  await p.waitForFunction(()=>document.querySelectorAll('.slot').length===2);
  await p.locator('.slot input:not([hidden])').first().fill('Team A');
  await p.selectOption('#gridCourse','hill');
  await p.click('#startGrid');
  await p.waitForSelector('.lane-tag');
  assert.equal(await p.locator('.lane-tag').count(),2);
  await p.click('#pause');
  const time=await p.textContent('#gridTime');
  await p.click('#positions button:nth-child(2)');
  assert.equal(await p.getAttribute('#positions button:nth-child(2)','aria-pressed'),'true');
  await p.click('#wide');
  assert.equal(await p.textContent('#gridTime'),time);
  await p.click('#pause');
  await p.waitForSelector('#classification .row',{timeout:180000});
  const rows=p.locator('#classification .row');
  assert.equal(await rows.count(),2);
  // Compare against the independent, single-machine OPEN hill fixtures.
  for(const [i,ticks,energy] of [[0,1863,1769.5714749457102],[1,1903,2008.602276654227]]){
    const download=p.waitForEvent('download');
    await rows.nth(i).locator('button').click();
    const file=JSON.parse(await fs.readFile(await (await download).path(),'utf8'));
    assert.equal(file.results[0].ticks,ticks);
    assert.equal(file.results[0].energyJ,energy);
    assert.equal(file.runs[0].expected.ticks,ticks);
    assert.equal(file.results[0].reason,'FINISHED');
  }
  assert.match(await rows.nth(1).textContent(),/Team A/);
  await p.click('#startGrid');
  await p.click('#abort');
  await p.waitForSelector('#practice:visible');
  assert.equal(await p.locator('.lane-tag').count(),0);
  assert.match(await p.textContent('#feedback'),/中断/);
  console.log('GRID PASS · independent OPEN parity, pause, focus, abort');
}
