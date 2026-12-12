from pathlib import Path
import sys
root=Path(sys.argv[1])
def once(s,a,b):
    assert s.count(a)==1,a[:100]
    return s.replace(a,b,1)
p=root/'src/render/regionArena.ts';s=p.read_text()
s=s.replace('  private belowRestoreFrames = 0;\n','').replace('    this.belowRestoreFrames = 0;\n','')
a=s.index('    // 3. VRAM budget');b=s.index('    void camY;',a)
s=s[:a]+'''    // Only reclaim empty buckets. Never discard live geometry or reduce view distance.
    this.enforceVramBudget();
    this.effectiveMaxDistance = this.requestedMaxDistance;
    this.evictionCooldownActive = false;
    void camX; void camZ;
'''+s[b:]
a=s.index('  /**\n   * Enforces VRAM soft/hard limits');b=s.index('  private evictBucket',a)
s=s[:a]+'''  private enforceVramBudget(): void {
    for (const [key, bucket] of this.regions) {
      if (bucket.slots.size === 0 && bucket.retired.length === 0) this.evictBucket(key, bucket);
    }
  }

  private canAllocateBucket(verts: number, indices: number): boolean {
    const bytes = Math.max(DEFAULT_VBO_VERTS, nextPow2(verts)) * REGION_VERTEX_STRIDE
      + Math.max(DEFAULT_IBO_INDICES, nextPow2(indices)) * 4;
    return this.totalVramBytes + bytes <= this.budget.hardLimitBytes;
  }

'''+s[b:]
s=once(s,'    if (!this.isEnabled) return null;\n\n    const rx', '''    if (!this.isEnabled) return null;
    // The arena interleaved format cannot losslessly encode float attributes.
    // Let the ordinary renderer retain HDR colors and noncanonical formats.
    if (!isQuad20(input) && (!(input.color instanceof Uint16Array)
      || !(input.normal instanceof Int8Array) || !(input.tile instanceof Uint16Array)
      || !(input.wind instanceof Uint16Array) || !(input.light instanceof Uint16Array))) return null;

    const rx''')
s=once(s,'      bucket = this.createBucket(rx, rz, pass, vtxCount * 2, idxCount * 2);','      if (!this.canAllocateBucket(vtxCount * 2, idxCount * 2)) return null;\n      bucket = this.createBucket(rx, rz, pass, vtxCount * 2, idxCount * 2);')
s=once(s,'      bucket = this.remigrateBucket(key, bucket, vtxCount, idxCount);','      const migrated = this.remigrateBucket(key, bucket, vtxCount, idxCount);\n      if (!migrated) return null;\n      bucket = migrated;')
s=once(s,'extraIndices: number): RegionBucket {\n    oldBucket.remigrating = true;', 'extraIndices: number): RegionBucket | null {')
s=once(s,'      s.migrating = true;\n      liveVerts', '      liveVerts')
s=once(s,'    const newBucket = this.createBucket(oldBucket.rx, oldBucket.rz, oldBucket.pass, newVboVerts, newIboIndices);','''    if (!this.canAllocateBucket(newVboVerts, newIboIndices)) return null;
    oldBucket.remigrating = true;
    for (const s of oldBucket.slots.values()) s.migrating = true;
    const newBucket = this.createBucket(oldBucket.rx, oldBucket.rz, oldBucket.pass, newVboVerts, newIboIndices);''')
p.write_text(s)
p=root/'src/game/engine.ts';s=p.read_text()
s=once(s,'    const useArena = Boolean(this.regionArena?.isEnabled && !this.environment.failed && !side && !hasSolidPQ && !hasCutoutPQ);','    let useArena = Boolean(this.regionArena?.isEnabled && !this.environment.failed && !side && !hasSolidPQ && !hasCutoutPQ);')
s=once(s,'    const waterInArena = Boolean(useArena && this.environment.waterPass?.enabled);','    let waterInArena = Boolean(useArena && this.environment.waterPass?.enabled);')
a=s.index('    if (useArena) {\n      if (hasSolid) this.regionArena!.upsertSlot');b=s.index('    const solid = hasSolidPQ',a)
s=s[:a]+'''    if (useArena) {
      const arena = this.regionArena!;
      const ok = (!hasSolid || !!arena.upsertSlot(m.cx, m.cz, 'solid', solidSrc, solidRanges))
        && (!hasCutout || !!arena.upsertSlot(m.cx, m.cz, 'cutout', cutoutSrc, cutoutRanges))
        && (!waterInArena || !hasWater || !!arena.upsertSlot(m.cx, m.cz, 'water', m.water, waterRanges));
      if (!ok) {
        arena.removeChunk(m.cx, m.cz);
        useArena = false;
        waterInArena = false;
      } else {
        if (!hasSolid) arena.removeSlot(m.cx, m.cz, 'solid');
        if (!hasCutout) arena.removeSlot(m.cx, m.cz, 'cutout');
        if (!waterInArena || !hasWater) arena.removeSlot(m.cx, m.cz, 'water');
      }
    }
'''+s[b:]
a=s.index('    if (ring.hasSolid) {',s.index('  private promoteChunkToArena'));b=s.index('    if (ring.shadowSolid)',a)
old=s[a:b]
s=s[:a]+'''    const solid = ring.hasSolid ? toPacked(ring.solid.geometry) : null;
    const cutout = ring.hasCutout && ring.cutout ? toPacked(ring.cutout.geometry) : null;
    const water = waterInArena && ring.hasWater ? toPacked(ring.water.geometry) : null;
    const arena = this.regionArena;
    const ok = (!ring.hasSolid || !!(solid && arena.upsertSlot(ring.cx, ring.cz, 'solid', solid, ring.solidRanges)))
      && (!ring.hasCutout || !!(cutout && arena.upsertSlot(ring.cx, ring.cz, 'cutout', cutout, ring.cutoutRanges)))
      && (!waterInArena || !ring.hasWater || !!(water && arena.upsertSlot(ring.cx, ring.cz, 'water', water, ring.waterRanges)));
    if (!ok) {
      arena.removeChunk(ring.cx, ring.cz);
      if (ring.hasSolid && !ring.solid.parent) this.terrainOpaqueGroup.add(ring.solid);
      if (ring.cutout && !ring.cutout.parent) this.terrainOpaqueGroup.add(ring.cutout);
      if (ring.hasWater && !ring.water.parent) this.terrainFluidGroup.add(ring.water);
      return; // Retain legacy meshes and shadows.
    }
'''+old.replace("      const p = toPacked(ring.solid.geometry);\n      if (p) this.regionArena.upsertSlot(ring.cx, ring.cz, 'solid', p, ring.solidRanges);\n","").replace("      const p = toPacked(ring.cutout.geometry);\n      if (p) this.regionArena.upsertSlot(ring.cx, ring.cz, 'cutout', p, ring.cutoutRanges);\n","").replace("      const p = toPacked(ring.water.geometry);\n      if (p) this.regionArena.upsertSlot(ring.cx, ring.cz, 'water', p, ring.waterRanges);\n","")+s[b:]
s=once(s,'const canSectionRemesh = this.experimentalSectionsEnabled && !this.packedQuadEnabled','const canSectionRemesh = this.experimentalSectionsEnabled && !this.regionArena?.isEnabled && !this.packedQuadEnabled')
p.write_text(s)
p=root/'scripts/test-region-arena.ts';s=p.read_text()
a=s.index("test('VRAM budget enforcement");b=s.index("test('Input contract",a)
s=s[:a]+'''test('Budget admission preserves live slots and requested distance; empty buckets retire safely', () => {
  const arena = new RegionArenaManager(null, 12, true, 'multi-draw');
  arena.budget.softLimitBytes = 12 * 1024 * 1024;
  arena.budget.hardLimitBytes = 16 * 1024 * 1024;
  const med = makeSyntheticMesh(1000);
  arena.beginFrame(0, 64, 0, 12);
  assert.ok(arena.upsertSlot(0, 0, 'solid', med.mesh, med.ranges));
  assert.ok(arena.upsertSlot(40, 0, 'solid', med.mesh, med.ranges));
  assert.equal(arena.upsertSlot(80, 0, 'solid', med.mesh, med.ranges), null);
  assert.equal(arena.upsertSlot(120, 0, 'solid', med.mesh, med.ranges), null);
  arena.beginFrame(0, 64, 0, 12);
  assert.equal(arena.getStats().regionCount, 2);
  assert.equal(arena.getStats().slotCount, 2);
  assert.equal(arena.getStats().evictions, 0);
  assert.equal(arena.getStats().effectiveMaxDistance, 12);
  arena.removeChunk(40, 0);
  for (let f=0; f<8; f++) arena.beginFrame(0, 64, 0, 12);
  assert.ok(arena.upsertSlot(80, 0, 'solid', med.mesh, med.ranges));
  assert.equal(arena.getStats().slotCount, 2);
  assert.equal(arena.getStats().effectiveMaxDistance, 12);
  const hdr = {...med.mesh, color: new Float32Array(med.mesh.color.length).fill(2)};
  assert.equal(arena.upsertSlot(1, 0, 'solid', hdr, med.ranges), null);
  assert.equal(arena.getStats().slotCount, 2);
  arena.dispose();
});

'''+s[b:]
p.write_text(s)
print('Arena safety: strict admission, non-destructive retirement, transactional legacy fallback')
