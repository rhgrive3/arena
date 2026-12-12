
// Appended only to the integrated candidate's existing combat fixture.
{
  const w = new World(); w.floor();
  for (const hand of ['main','off']) {
    const e = engine(w, manager(w, [])); e.blocking = true;
    const shield = {name:'shield', count:1};
    if (hand === 'main') e.hotbar[0] = shield; else e.offhand = shield;
    const front = new THREE.Vector3(0.5,64,-2);
    const result = SV.hurt(e,1,'wind_charge',false,{from:front,species:'breeze'});
    ok('A276 front wind charge blocked ('+hand+')',result==='blocked' && e.health===20,result);
  }
  const e = engine(w, manager(w, [])); e.blocking = true; e.offhand = {name:'shield',count:1};
  const behind = SV.hurt(e,1,'wind_charge',false,{from:new THREE.Vector3(0.5,64,3),species:'breeze'});
  ok('A276 wind charge from rear still hurts',behind==='hit' && e.health<20,behind);
  const p = engine(w, manager(w, [])); p.meta.difficulty='peaceful';
  ok('A276 hostile wind charge in peaceful is ignored', SV.hurt(p,1,'wind_charge',false,{from:new THREE.Vector3(0.5,64,-2),species:'breeze'})==='none' && p.health===20);
}
console.log('Extended combat checks: '+pass+'/'+(pass+fail));
if(fail) process.exit(1);
