from pathlib import Path
import sys
base,cur=map(Path,sys.argv[1:])
def between(src,start,end):
    i=src.index(start);return src[i:src.index(end,i)]
def once(src,old,new):
    assert src.count(old)==1,old[:150]
    return src.replace(old,new,1)
p=cur/'src/world/mesher.ts';s=p.read_text();b=(base/'src/world/mesher.ts').read_text()
# Restore the exact baseline scalar greedy mask kernels, retaining all
# independent lighting, subblock and packed-buffer improvements.
start=s.index('function buildMaskD1(');end=s.index('\n}',s.index('function buildMaskD0('))+3
bs=b.index('function buildMaskD1(');be=b.index('\n}',b.index('function buildMaskD0('))+3
s=s[:start]+b[bs:be]+s[end:]
for line in ('const layerInnerNonAir = new Uint8Array(HEIGHT);\n','const layerInnerAllOpq = new Uint8Array(HEIGHT);\n','const opqBitsBuf = new Uint32Array(HEIGHT * 18);\n','const layerHasTrFull = new Uint8Array(HEIGHT);\n'):
    s=once(s,line,'')
old=between(s,'function meshGreedy(', '\nconst CN =')
new=between(b,'function meshGreedy(', '\nconst CN =')
new=once(new,'(layerNonEmpty[ly] === 0 || layerAllOpaque[ly] === 1) ? 1 : 0','(layerNonEmpty[ly] === 0 || layerAllOpaque[ly] === 1 || (activeSectionMask !== ALL_SECTIONS_MASK && (activeSectionMask & (1 << (ly >> 4))) === 0)) ? 1 : 0')
needle='      const baseSliceIdx = 19 + slice * dStride;'
new=once(new,needle,'      if (d === 1 && activeSectionMask !== ALL_SECTIONS_MASK && (activeSectionMask & ((1 << (slice >> 4)) | (1 << ((slice + 1) >> 4)))) === 0) continue;\n'+needle)
s=once(s,old,new)
for ident in ('opqBitsBuf','layerHasTrFull','layerInnerNonAir','layerInnerAllOpq'): assert ident not in s
p.write_text(s)
# The independent fixed-view captures showed material differences, and section
# replacement has unproven full-chunk lighting/bounds/skirt equivalence.
# Keep the experimental path available without enabling it by default.
p=cur/'src/game/engine.ts';s=p.read_text()
needle='  private readonly sectionMeshCaches = new Map<string, ChunkSectionMeshCache>();'
s=once(s,needle,needle+"\n  private readonly experimentalSectionsEnabled = typeof location !== 'undefined' && new URLSearchParams(location.search).get('experimentalSections') === '1';")
s=once(s,'const canSectionRemesh = this.chunks.has(key) && pendingDirtyMask !== 0','const canSectionRemesh = this.experimentalSectionsEnabled && !this.packedQuadEnabled && this.chunks.has(key) && pendingDirtyMask !== 0')
s=once(s,'if (!side && Math.abs(m.cx - pcx8) <= 2 && Math.abs(m.cz - pcz8) <= 2) {','if (this.experimentalSectionsEnabled && !this.packedQuadEnabled && !side && Math.abs(m.cx - pcx8) <= 2 && Math.abs(m.cz - pcz8) <= 2) {')
old='    const dataRev = (this.chunkDataRevs.get(cKey) ?? 0) + 1;\n    this.chunkDataRevs.set(cKey, dataRev);\n    this.chunkDeltaLog.append(cKey, dataRev, index, cell);'
s=once(s,old,'    if (this.experimentalSectionsEnabled && !this.packedQuadEnabled) {\n'+'\n'.join('  '+line for line in old.splitlines())+'\n    }')
s=once(s,'        this.bumpDirtySections(target.key, target.dirtySectionMask, target.lightDirty, target.skirtDirty);','        if (this.experimentalSectionsEnabled && !this.packedQuadEnabled) this.bumpDirtySections(target.key, target.dirtySectionMask, target.lightDirty, target.skirtDirty);')
needle='    const chunk: Chunk = { // [536-17][552-06][OPT15]'
s=once(s,needle,'    if (!this.experimentalSectionsEnabled || this.packedQuadEnabled || side || Math.abs(m.cx - pcx8) > 2 || Math.abs(m.cz - pcz8) > 2) this.sectionMeshCaches.delete(m.key);\n'+needle)
p.write_text(s)
print('Safe candidate: scalar masks, experimental partial remesh default off')
