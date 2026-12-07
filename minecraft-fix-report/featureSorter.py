# Usage: python3 featureSorter.py <dir>   (<dir>/order.txt = overworld biome names in MultiNoise parameter order,
#        <dir>/biome/<name>.json = vanilla 1.21.1 biome JSONs, e.g. from github.com/misode/mcmeta branch 1.21.1-data)
# Re-implementation of net.minecraft.world.level.biome.FeatureSorter.buildFeaturesPerStep (1.18+)
import json, sys, random
sys.setrecursionlimit(10000)
meta = sys.argv[1]
order = open(f'{meta}/order.txt').read().split()
def feats(b): return json.load(open(f'{meta}/biome/{b}.json'))['features']
def build(biomes):
    fidx = {}
    edges = {}  # key (step, featureIndex) -> set
    info = {}
    maxsteps = 0
    for b in biomes:
        steps = feats(b); maxsteps = max(maxsteps, len(steps))
        lst = []
        for j, s in enumerate(steps):
            for f in s:
                if f not in fidx: fidx[f] = len(fidx)
                k = (j, fidx[f]); info[k] = f; lst.append(k)
        for j, k in enumerate(lst):
            edges.setdefault(k, set())
            if j < len(lst) - 1: edges[k].add(lst[j + 1])
    visited, out = set(), []
    def dfs(n, stack):
        if n in visited: return
        if n in stack: raise Exception('cycle')
        stack.add(n)
        for c in sorted(edges.get(n, ())): dfs(c, stack)
        stack.discard(n); visited.add(n); out.append(n)
    for n in sorted(edges): dfs(n, set())
    out.reverse()
    per = [[info[k] for k in out if k[0] == s] for s in range(maxsteps)]
    return per
base = build(order)
step6 = base[6]
print('step6 global order (', len(step6), '):')
for i, f in enumerate(step6): print(f'  {i:2d} {f}')
# robustness: shuffle biome order
diff = 0
for t in range(200):
    o = order[:]; random.Random(t).shuffle(o)
    p = build(o)[6]
    ores = [f for f in step6 if 'ore_' in f]
    if any(p.index(f) != step6.index(f) for f in ores): diff += 1
print('shuffles where ore indices differ:', diff, '/ 200')
json.dump(base, open(f'{meta}/features_per_step.json', 'w'))
