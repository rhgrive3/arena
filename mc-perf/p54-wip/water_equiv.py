#!/usr/bin/env python3
"""[P54] 水シェーダーの同一性テスト。同じページ・同じ停止フレームで、旧シェーダー（基準ビルドから取得）と新シェーダーを
差し替えて描画し、キャンバスの全画素をバイト単位で比較する。
usage: python3 -I water_equiv.py <新 dist/index.html> <旧 dist/index.html> [--negative] [--cpu]"""
import argparse, hashlib, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from playwright.sync_api import sync_playwright
from bench import GPU_ARGS, INIT
CPU_ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]

START = """async ([q, worldId]) => { const g = window.__game;
  g.setSettings({ ...g.settings, quality: q, distance: 3, simulationDistance: 4, adaptiveResolution: false, touch: true, muted: true, music: false });
  g.start({ id: worldId, name: worldId, seed: '849281', mode: 'creative', difficulty: 'normal', hardcore: false, structures: true, bonus: false, cheats: true, created: 0, updated: 0, playTime: 0 });
  while (!g.ready) await new Promise(r => setTimeout(r, 20)); }"""
GO = """async ([biome, dy, pitch, yaw, extra]) => { const g = window.__game;
  const nums = String(g.command('/locate biome ' + biome)).match(/-?\\d+/g).map(Number);
  const x = nums[0], z = nums[nums.length >= 3 ? 2 : 1];
  g.flying = true; g.position.set(x + 0.5, 63 + dy, z + 0.5); g.velocity.set(0, 0, 0); g.input.pitch = pitch; g.input.yaw = yaw;
  await new Promise(r => setTimeout(r, 400));
  for (const c of extra) g.command(c);
  const t0 = performance.now();
  while ((g.queue.length || g.pending.size || g.uploadQueue.length) && performance.now() - t0 < 120000) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 4000));
  return true; }"""
FREEZE_AND_COMPARE = """async ([oldFS, negative]) => { const g = window.__game, env = g.environment, mat = env.water, gl = g.renderer.getContext();
  cancelAnimationFrame(g.raf); const origRaf = window.requestAnimationFrame; window.requestAnimationFrame = () => 0;
  await new Promise(r => setTimeout(r, 300));
  const newFS = mat.fragmentShader;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, buf = new Uint8Array(w * h * 4);
  const fluid = g._visibleFluidCount > 0;
  const shot = (fs) => { if (mat.fragmentShader !== fs) { mat.fragmentShader = fs; mat.needsUpdate = true; }
    env.renderFrame(g.scene, g.camera, undefined, true); env.renderFrame(g.scene, g.camera, undefined, true);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); return buf.slice(); };
  const a1 = shot(newFS), b = shot(negative ? oldFS.replace('float e = 0.07,', 'float e = 0.0701,') : oldFS), a2 = shot(newFS);
  let diff = 0, maxd = 0, self = 0;
  for (let i = 0; i < a1.length; i++) { const d = Math.abs(a1[i] - b[i]); if (d) { diff++; if (d > maxd) maxd = d; } if (a1[i] !== a2[i]) self++; }
  const saved = []; for (const c of g.chunks.values()) if (c.water) { saved.push([c.water, c.water.layers.mask]); c.water.layers.mask = 0; }
  const nw = shot(newFS); for (const [m, k] of saved) m.layers.mask = k;
  let waterPx = 0; for (let i = 0; i < a1.length; i += 4) if (a1[i] !== nw[i] || a1[i+1] !== nw[i+1] || a1[i+2] !== nw[i+2]) waterPx++;
  window.requestAnimationFrame = origRaf; g.raf = requestAnimationFrame(g.frame);
  return { w, h, diffBytes: diff, maxDiff: maxd, selfDiffBytes: self, waterPixelShare: +(waterPx / (w * h)).toFixed(3), visibleFluid: fluid,
    uDay: env.waterUniforms.uDay.value, uRefract: env.waterUniforms.uRefract.value, uUnderwater: env.waterUniforms.uUnderwater.value }; }"""

SCENES = [
  ("海・昼・見下ろし（屈折+SSR）", "high", "ocean", 28, -0.45, 0.3, ["/time set day"]),
  ("海・水平に近い視線", "high", "ocean", 6, -0.08, 1.2, ["/time set day"]),
  ("滝と流れる水（流れ・筋）", "high", "plains", 0, -0.35, 0.0, ["/time set day", "/fill ~3 ~4 ~6 ~5 ~4 ~8 water", "/fill ~-4 ~2 ~6 ~-3 ~2 ~7 water"]),
  ("川・岸の泡", "high", "river", 5, -0.5, 0.7, ["/time set day"]),
  ("夜の海（雲の重み0）", "high", "ocean", 20, -0.3, 0.3, ["/time set midnight"]),
  ("水中", "high", "ocean", -4, 0.2, 0.3, ["/time set day"]),
  ("中画質（特別パス無し・岸の泡）", "medium", "river", 5, -0.5, 0.7, ["/time set day"]),
  ("中画質・流れる水", "medium", "plains", 0, -0.35, 0.0, ["/time set day", "/fill ~3 ~4 ~6 ~5 ~4 ~8 water"]),
]

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("new"); ap.add_argument("old"); ap.add_argument("--negative", action="store_true")
    ap.add_argument("--cpu", action="store_true"); ap.add_argument("--width", type=int, default=1133); ap.add_argument("--height", type=int, default=691); ap.add_argument("--dpr", type=float, default=1.125)
    ap.add_argument("--only", type=int, default=-1)
    a = ap.parse_args()
    with sync_playwright() as p:
        b = p.chromium.launch(args=CPU_ARGS if a.cpu else GPU_ARGS)
        ctx = b.new_context(viewport={"width": a.width, "height": a.height}, device_scale_factor=a.dpr)
        pg = ctx.new_page(); pg.add_init_script(INIT)
        pg.goto("file://" + os.path.abspath(a.old)); pg.wait_for_function("() => window.__game", timeout=300000)
        pg.evaluate(START, ["high", "wo"]); old_fs = pg.evaluate("() => window.__game.environment.water.fragmentShader"); pg.close()
        page = ctx.new_page(); page.add_init_script(INIT); errs = []; page.on("pageerror", lambda e: errs.append(str(e)[:300]))
        cons = []; page.on("console", lambda m: cons.append(m.text[:300]) if m.type in ("error", "warning") else None)
        page.goto("file://" + os.path.abspath(a.new)); page.wait_for_function("() => window.__game", timeout=300000)
        print("renderer", page.evaluate("() => { const gl = document.createElement('canvas').getContext('webgl2'); const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : '?'; }"))
        ok = True; started = None
        for k, (name, q, biome, dy, pitch, yaw, cmds) in enumerate(SCENES):
            if a.only >= 0 and k != a.only: continue
            if started != q:
                if started is None: page.evaluate(START, [q, "we"])
                else: page.evaluate("(q) => { const g = window.__game; g.setSettings({ ...g.settings, quality: q }); }", q)
                started = q
            if k == 0 or started is not None:
                new_fs = page.evaluate("() => window.__game.environment.water.fragmentShader")
                if new_fs == old_fs: print("WARN: shader identical to old build"); ok = False
            page.evaluate(GO, [biome, dy, pitch, yaw, cmds])
            r = page.evaluate(FREEZE_AND_COMPARE, [old_fs, a.negative])
            good = r["selfDiffBytes"] == 0 and (r["diffBytes"] > 0 if a.negative else r["diffBytes"] == 0)
            ok &= good
            print(("PASS " if good else "FAIL ") + name, json.dumps(r, ensure_ascii=False), flush=True)
        print(json.dumps({"PASS": ok, "negative": a.negative, "pageErrors": errs[:5], "glErrors": [c for c in cons if "GL" in c or "shader" in c.lower()][:5]}, ensure_ascii=False))
        b.close()

if __name__ == "__main__":
    main()
