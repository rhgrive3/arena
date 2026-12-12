// Execute the existing combat test in Node with Vite's browser-only worker
// import adapter replaced by a fail-closed stub. Production source is untouched.
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { unlinkSync } from 'node:fs';
import path from 'node:path';
const entry = path.resolve(process.argv[2] ?? 'scripts/test-combat.ts');
const outfile = path.resolve('.r15-combat-bundled.mjs');
await build({
  entryPoints: [entry], bundle: true, platform: 'node', format: 'esm',
  outfile, external: ['three', 'node:*'],
  plugins: [{
    name: 'vite-worker-test-adapter',
    setup(b) {
      b.onResolve({filter:/\?worker(?:&inline)?$/}, a => ({path:a.path,namespace:'test-worker'}));
      b.onLoad({filter:/.*/,namespace:'test-worker'}, () => ({
        contents:"export default class TestWorker { constructor(){throw new Error('Unexpected browser Worker construction in Node combat test')} }",
        loader:'js'
      }));
    }
  }]
});
try { await import(pathToFileURL(outfile).href); }
finally { unlinkSync(outfile); }
