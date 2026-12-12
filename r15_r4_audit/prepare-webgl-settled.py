"""Test-only instrumentation for exact chunk-version and GPU readback checks."""
from pathlib import Path
import os,sys
d=Path(sys.argv[1]); dist=Path(sys.argv[2]); chrome=sys.argv[3]
p=d/'src/game/engine.ts';s=p.read_text()
marker='    this.input = new InputController(canvas, this.settings, a => this.action(a));'
assert s.count(marker)==1
# Expose only an observation function in the ephemeral test build.
probe=r'''
    (globalThis as any).__r15EditProbe = () => {
      const keys = ['0,-1','0,0'];
      const near = [];
      for (let z=-1; z<=1; z++) for (let x=-1; x<=1; x++) {
        const k=x+','+z, c=this.chunks.get(k);
        near.push({key:k, exists:!!c, version:this.versions.get(k)??0,
          mounted:c?.mountedVersion??-1, pending:this.pending.has(k),
          queued:this.queued.has(k), uploading:this.queuedUploads.has(k)});
      }
      let goldCells=0, airCells=0;
      for(let x=7;x<=8;x++) for(let y=64;y<=68;y++) for(let z=-1;z<=1;z++) {
        const id=this.getBlock(x,y,z);
        if(id===ID.gold_block) goldCells++;
        if(id===0) airCells++;
      }
      const goldTiles=new Set(this.tiles[ID.gold_block]??[]);
      let goldTriangles=0, checkedSlots=0;
      const arena=this.regionArena as any;
      const gl=this.renderer.getContext() as WebGL2RenderingContext;
      // Read the currently live GPU vertex/index allocations, not retired slots.
      if(arena?.isEnabled) {
        const old=gl.getParameter(gl.COPY_READ_BUFFER_BINDING);
        try {
          for(const bucket of arena.regions.values()) {
            if(bucket.pass!=='solid') continue;
            for(const slot of bucket.slots.values()) {
              if(!keys.includes(slot.cx+','+slot.cz)) continue;
              const vbo=new Uint8Array(slot.vtxCount*40), ibo=new Uint32Array(slot.idxCount);
              gl.bindBuffer(gl.COPY_READ_BUFFER,bucket.vbo);
              gl.getBufferSubData(gl.COPY_READ_BUFFER,slot.vtxOffset*40,vbo);
              gl.bindBuffer(gl.COPY_READ_BUFFER,bucket.ibo);
              gl.getBufferSubData(gl.COPY_READ_BUFFER,slot.idxOffset*4,ibo);
              const view=new DataView(vbo.buffer);
              for(let i=0;i<ibo.length;i+=3) {
                const a=ibo[i]-slot.vtxOffset, b=ibo[i+1]-slot.vtxOffset, c=ibo[i+2]-slot.vtxOffset;
                if(a>=slot.vtxCount||b>=slot.vtxCount||c>=slot.vtxCount||a<0||b<0||c<0) throw Error('GPU index out of live slot');
                if(goldTiles.has(view.getUint16(a*40+26,true))&&goldTiles.has(view.getUint16(b*40+26,true))&&goldTiles.has(view.getUint16(c*40+26,true))) goldTriangles++;
              }
              checkedSlots++;
            }
          }
        } finally { gl.bindBuffer(gl.COPY_READ_BUFFER,old); }
      }
      // Region fallback meshes still need to be checked, including ordinary Three.js paths.
      for(const key of keys) {
        const c=this.chunks.get(key);
        if(!c||c._inRegionArena) continue;
        const geo=c.solid.geometry, idx=geo.getIndex(), tile=geo.getAttribute('tile');
        if(!idx||!tile) continue;
        for(let i=0;i<idx.count;i+=3) if(goldTiles.has(tile.getX(idx.getX(i)))&&goldTiles.has(tile.getX(idx.getX(i+1)))&&goldTiles.has(tile.getX(idx.getX(i+2)))) goldTriangles++;
        checkedSlots++;
      }
      return {near, settled:near.every(c=>c.exists&&c.version===c.mounted&&!c.pending&&!c.queued&&!c.uploading),
        goldCells, airCells, goldTriangles, checkedSlots, goldTileCount:goldTiles.size,
        frozen:this.tickFrozen, glError:gl.getError(), partialCacheCount:this.sectionMeshCaches.size,
        experimentalSections:Boolean((this as any).experimentalSectionsEnabled),
        pos:[this.camera.position.x,this.camera.position.y,this.camera.position.z],
        rotation:[this.camera.rotation.x,this.camera.rotation.y,this.camera.rotation.z], time:this.time};
    };
'''
p.write_text(s.replace(marker,marker+'\n'+probe))
p=d/'verification/r15-v7/verify_gl_fixed_camera_ab.mjs';s=p.read_text()
s=s.replace('/working_dir/c_c4eb16e9563bcf0e/work_v7/source',str(d))
for v in ('/working_dir/c_c4eb16e9563bcf0e/tmp_base_dist','/working_dir/c_c4eb16e9563bcf0e/tmp_opt_dist'):s=s.replace(v,str(dist))
s=s.replace('/usr/bin/chromium',chrome)
s=s.replace("const SETUP_COMMANDS = [","const SETUP_COMMANDS = [\n  '/tick freeze',")
needle="    const postfxOn = await captureFrame('postfx_on', 8, 2, 4000);"
assert s.count(needle)==1
s=s.replace(needle,'''    const settleProbe = async(label) => {
      await waitUntil('!!window.__r15EditProbe && window.__r15EditProbe().settled', label+' mounted versions', 240000, 500);
      const v=await evalJs('window.__r15EditProbe()');
      if(!v.frozen || v.glError!==0 || v.goldTileCount===0 || v.checkedSlots!==2) throw Error(label+' invalid probe '+JSON.stringify(v));
      console.log('R15_SETTLED '+label+' '+JSON.stringify(v));
      return v;
    };
    const initialProbe = await settleProbe('setup');
    const postfxOn = await captureFrame('postfx_on', 4, 2, 1000);
    // Capture both shader modes before any world edits. Freeze game ticks only
    // inside this fixture; the product keeps its ordinary tick rate.
    await toggleShadersInPause(false);
    const postfxOff = await captureFrame('postfx_off', 3, 2, 1000);
    await toggleShadersInPause(true);''')
needle="      const afterPlace = await captureFrame('live_edit_placed', 4, 1, 2500);"
assert s.count(needle)==1
s=s.replace(needle,'''      const placedProbe=await settleProbe('placed');
      if(placedProbe.goldCells!==30 || placedProbe.goldTriangles<=initialProbe.goldTriangles) throw Error('Gold placement not present in live GPU geometry');
      const afterPlace = await captureFrame('live_edit_placed', 3, 1, 1000);''')
needle="      const afterBreak = await captureFrame('live_edit_broken', 4, 1, 2500);"
assert s.count(needle)==1
s=s.replace(needle,'''      const brokenProbe=await settleProbe('broken');
      if(brokenProbe.goldCells!==0 || brokenProbe.airCells!==30 || brokenProbe.goldTriangles!==initialProbe.goldTriangles) throw Error('Gold removal left live GPU geometry');
      const afterBreak = await captureFrame('live_edit_broken', 3, 1, 1000);''')
s=s.replace('        placedFrame: afterPlace,','        initialProbe, placedProbe, brokenProbe,\n        placedFrame: afterPlace,')
needle="    // Switch PostFX OFF and capture identical viewpoint\n    await toggleShadersInPause(false);\n    const postfxOff = await captureFrame('postfx_off', 3, 2, 1500);"
assert s.count(needle)==1
s=s.replace(needle,'    // Shader-off capture already taken before the edit.')
p.write_text(s)
print('Prepared frozen, version-settled GPU readback fixture for',d)
