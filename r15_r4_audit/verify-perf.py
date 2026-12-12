#!/usr/bin/env python3
"""Independent process ABBA on the exact assembled candidate; keep all samples."""
import os,sys,pathlib,subprocess,json,statistics as st,math
work=pathlib.Path(sys.argv[1]);out=pathlib.Path(sys.argv[2]);mode=sys.argv[3]
out.mkdir(parents=True,exist_ok=True)
base=work/'baseline';target=work/'source'
roots={'A':base,'B':target}
rounds=6
if mode=='mobs':
    # P64 harness computes state checksum and GC/memory profiles. Separate caches
    # ensure that a common cached world cannot conceal a generation difference.
    for d in roots.values():
        p=d/'verification/p64/bench-both-phases.ts'
        s=p.read_text().replace("const CACHE_PATH = `/tmp/p62_chunks_13x13_vanilla_seed${CACHE_SEED}_v2.bin`;", "const CACHE_PATH = path.join(rootDir, '.r15-mob-chunk-cache.bin');")
        assert '.r15-mob-chunk-cache.bin' in s
        p.write_text(s)
    scenarios=['few_mobs','many_mobs']
else:scenarios=['chunk_pipeline']
def run(tag,scenario,i):
    d=roots[tag]
    if mode=='mobs':
        cmd=['node','--expose-gc','--import','tsx','verification/p64/bench-both-phases.ts',str(d),scenario]
    else:
        cmd=['node','--import','tsx','scripts/bench-chunk-pipeline.ts','-6','0','2']
    # CPU time includes child runtime, wall-clock from harness covers measured work.
    import resource,time
    before=resource.getrusage(resource.RUSAGE_CHILDREN);t=time.monotonic()
    p=subprocess.run(cmd,cwd=d,text=True,capture_output=True,timeout=240)
    after=resource.getrusage(resource.RUSAGE_CHILDREN)
    (out/f'{scenario}-{i}-{tag}.log').write_text(p.stdout+'\n'+p.stderr)
    if p.returncode:raise RuntimeError(f'{scenario} {tag} {i} failed: {p.stderr[-2000:]}')
    val=json.loads(p.stdout.strip().splitlines()[-1]);val['processCpuMs']=1000*((after.ru_utime-before.ru_utime)+(after.ru_stime-before.ru_stime));val['processWallMs']=1000*(time.monotonic()-t)
    return val
def paired(a,b):
    diffs=[100*(y/x-1) for x,y in zip(a,b)] if all(x>0 for x in a) else None
    if diffs is None:return {'a':a,'b':b}
    mean=st.mean(diffs);hw=2.570582*st.stdev(diffs)/math.sqrt(len(diffs))
    return {'baselineMean':st.mean(a),'candidateMean':st.mean(b),'pairedPercent':mean,'ci95':[mean-hw,mean+hw],'regression':mean-hw>0,'samplesA':a,'samplesB':b}
all_results={}
for scenario in scenarios:
    rows=[]
    for i in range(rounds):
        pair={}
        for tag in ('AB' if i%2==0 else 'BA'):
            pair[tag]=run(tag,scenario,i+1)
            print(scenario,i+1,tag,'complete',flush=True)
        rows.append(pair)
        (out/f'{scenario}-raw.json').write_text(json.dumps(rows,indent=2))
    r={}
    if mode=='mobs':
        for phase in ('cold','warm'):
            a=[x['A'][phase] for x in rows];b=[x['B'][phase] for x in rows]
            assert all(x['ticks']>=120 and x['syncChunkGens']==0 and x['vanilla'] for x in a+b)
            r[phase]={'checksumMatch':[x['checksum']==y['checksum'] for x,y in zip(a,b)],'metrics':{m:paired([x[m] for x in a],[x[m] for x in b]) for m in ['mean','p50','p95','p99','cpuUserMs','cpuSystemMs','rssMB','heapUsedMB']}}
    else:
        a=[x['A'] for x in rows];b=[x['B'] for x in rows]
        r={'geometryCountsMatch':[all(x[k]==y[k] for k in ['solidVerts','waterVerts','uploadMB']) for x,y in zip(a,b)],'metrics':{k:paired([x[k] for x in a],[x[k] for x in b]) for k in ['processCpuMs','processWallMs']}}
        for stage in ['gen','fill','mesh','pack','total']:
            r['metrics'][stage+'SumMs']=paired([x['sumMs'][stage] for x in a],[x['sumMs'][stage] for x in b])
            r['metrics'][stage+'MedianMs']=paired([x['medianMs'][stage] for x in a],[x['medianMs'][stage] for x in b])
    all_results[scenario]=r
    (out/'summary.json').write_text(json.dumps(all_results,indent=2))
print(json.dumps(all_results,indent=2))
# Intentional game parity changes may alter state: do not misrepresent mismatched
# checksums as identical workload performance. Record all results for review.
if any(not all(p['checksumMatch']) for s in all_results.values() for p in s.values() if isinstance(p,dict) and 'checksumMatch' in p):sys.exit(2)
if mode=='chunk' and not all(all_results['chunk_pipeline']['geometryCountsMatch']):sys.exit(2)
