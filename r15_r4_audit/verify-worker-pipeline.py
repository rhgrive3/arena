#!/usr/bin/env python3
import pathlib,sys,subprocess,json,statistics as st,math,re
work=pathlib.Path(sys.argv[1]);out=pathlib.Path(sys.argv[2]);out.mkdir(parents=True,exist_ok=True)
for d in (work/'baseline',work/'source'):
    s=(d/'scripts/bench-chunk-pipeline.ts').read_text()
    assert "import { meshChunk, type MeshExtras }" in s
    s=s.replace("import { meshChunk, type MeshExtras }","import { meshChunkPacked, type MeshExtras }")
    s=s.replace("import { packMesh } from '../src/world/meshPack';","")
    s=s.replace("const m = meshChunk(","const m = meshChunkPacked(")
    assert "const ps = packMesh(m.solid), pw = packMesh(m.water);" in s
    s=s.replace("const ps = packMesh(m.solid), pw = packMesh(m.water);","const ps = m.solid, pw = m.water;")
    s=s.replace("for (const p of [ps, pw])","for (const p of [ps, pw, m.cutout, m.translucent, m.shadowSolid, m.shadowCutout])")
    # Same complete packed output, no obsolete Float32->pack path.
    s=s.replace("let solidV = 0, waterV = 0, bytes = 0;","let solidV = 0, waterV = 0, bytes = 0; const cpu0=process.cpuUsage();")
    s=s.replace("solidVerts: solidV, waterVerts: waterV, uploadMB:","cpuMs: (()=>{const c=process.cpuUsage(cpu0);return (c.user+c.system)/1000})(), solidVerts: solidV, waterVerts: waterV, uploadMB:")
    (d/'scripts/r15-worker-packed-bench.ts').write_text(s)
roots={'A':work/'baseline','B':work/'source'}
rows=[]
for i in range(6):
    row={}
    for k in ('AB' if i%2==0 else 'BA'):
        p=subprocess.run(['node','--import','tsx','scripts/r15-worker-packed-bench.ts','-6','0','2'],cwd=roots[k],capture_output=True,text=True,timeout=240)
        (out/f'{i+1}-{k}.log').write_text(p.stdout+'\n'+p.stderr)
        if p.returncode:raise RuntimeError(p.stderr[-2000:])
        row[k]=json.loads(p.stdout.splitlines()[-1])
        print('worker-packed',i+1,k,row[k]['cpuMs'],flush=True)
    rows.append(row)
    (out/'raw.json').write_text(json.dumps(rows,indent=2))
a=[r['A'] for r in rows];b=[r['B'] for r in rows]
def stats(x,y):
    ds=[100*(v/u-1) for u,v in zip(x,y)];m=st.mean(ds);h=2.570582*st.stdev(ds)/math.sqrt(6)
    return {'base':st.mean(x),'candidate':st.mean(y),'change':m,'ci95':[m-h,m+h]}
result={'countsMatch':[all(x[k]==y[k] for k in ('solidVerts','waterVerts','uploadMB')) for x,y in zip(a,b)],'cpuMs':stats([x['cpuMs'] for x in a],[x['cpuMs'] for x in b])}
for stage in ('gen','fill','mesh','total'):
    for metric in ('medianMs','sumMs'):
        result[stage+'_'+metric]=stats([x[metric][stage] for x in a],[x[metric][stage] for x in b])
(out/'summary.json').write_text(json.dumps(result,indent=2))
print(json.dumps(result,indent=2))
if not all(result['countsMatch']):sys.exit(2)
