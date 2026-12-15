import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';
import {startVitePreview} from '../tests/e2e/p4p5-e2e-helpers.mjs';
const files=process.argv.slice(2);
if(!files.length)throw Error('npm run adjudicate -- machine-1.json [machine-2.json ...]');
if(process.platform!=='linux'||process.arch!=='x64')throw Error('Reference platform: linux x64');
const submissions=[];
for(const file of files){
  const bytes=await readFile(file);
  if(bytes.length>512*1024)throw RangeError('Machine exceeds 512 KiB');
  submissions.push(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
}
const host=await startVitePreview({repoRoot:process.cwd(),childEnv:process.env,browserHost:'127.0.0.1'});
try{
  const browser=await chromium.launch();
  try{
    if(browser.version()!=='131.0.6778.33')throw Error('Unpinned browser '+browser.version());
    const p=await browser.newPage();
    await p.goto(host.browserUrl+'official.html');
    await p.waitForFunction(()=>typeof globalThis.adjudicate==='function');
    const result=await p.evaluate(machines=>globalThis.adjudicate(machines),submissions);
    console.log(JSON.stringify({browser:browser.version(),platform:'linux-x64',...result}));
  }finally{await browser.close();}
}finally{await host.stop();}
