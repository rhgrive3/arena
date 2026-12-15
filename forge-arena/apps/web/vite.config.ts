import { defineConfig } from 'vite';
import wasm from 'vite-plugin-wasm';
import { forgeRapierGlue,readV14EnginePackage } from '../../scripts/forge-rapier-glue';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const packages=[readV14EnginePackage(repoRoot,'scalar'),readV14EnginePackage(repoRoot,'simd')];
// v1.4 physics rollback flag (docs/v14-physics-activation.md). Unset → v14-refined.
const physicsDefault=process.env.FORGE_V14_PHYSICS_PROFILE??'v14-refined';
if(physicsDefault!=='v14-refined'&&physicsDefault!=='v14-single-step')throw new Error('Unknown FORGE_V14_PHYSICS_PROFILE: '+physicsDefault);
export default defineConfig(({command})=>({
  define:{__FORGE_V14_SIMD_AVAILABLE__:JSON.stringify(command==='build'),__FORGE_V14_SCALAR_CORRECTED__:true,
    __FORGE_V14_PHYSICS_DEFAULT__:JSON.stringify(physicsDefault)},
  // Vite serve shares a module graph, so use the verified scalar package.
  // Production splits worker graphs and selects each pinned engine independently.
  plugins: [command==='serve'?forgeRapierGlue(packages,'scalar'):forgeRapierGlue(), wasm()],
  resolve: {
    alias: [
      {
        find: '@forge-arena/sim-core',
        replacement: path.resolve(repoRoot, 'packages/sim-core/src/index.ts'),
      },
      {
        find: '@forge-arena/tracks',
        replacement: path.resolve(repoRoot, 'packages/tracks/src/index.ts'),
      },
      {
        find: '@forge-arena/replay',
        replacement: path.resolve(repoRoot, 'packages/replay/src/index.ts'),
      },
      {
        find: '@forge-arena/telemetry',
        replacement: path.resolve(repoRoot, 'packages/telemetry/src/index.ts'),
      },
      {
        find: '@forge-arena/web-worker/open',
        replacement: path.resolve(repoRoot, 'apps/web-worker/src/open.ts'),
      },
      {
        find: '@forge-arena/web-worker',
        replacement: path.resolve(repoRoot, 'apps/web-worker/src/index.ts'),
      },
      {
        find: '@forge-arena/math',
        replacement: path.resolve(repoRoot, 'packages/math/src/index.ts'),
      },
      {
        find: '@forge-arena/protocol',
        replacement: path.resolve(repoRoot, 'packages/protocol/src/index.ts'),
      },
      {
        find: '@forge-arena/catalog',
        replacement: path.resolve(repoRoot, 'packages/catalog/src/index.ts'),
      },
      {
        find: '@forge-arena/assembly',
        replacement: path.resolve(repoRoot, 'packages/assembly/src/index.ts'),
      },
      {
        find: '@forge-arena/controller-vm',
        replacement: path.resolve(repoRoot, 'packages/controller-vm/src/index.ts'),
      },
      {
        find: '@forge-arena/physics-rapier',
        replacement: path.resolve(repoRoot, 'packages/physics-rapier/src/index.ts'),
      },
      {
        find: '@forge-arena/physics-probes',
        replacement: path.resolve(repoRoot, 'packages/physics-probes/src/index.ts'),
      },
      {
        find: /^@forge-arena\/render\/interpolation$/,
        replacement: path.resolve(repoRoot, 'packages/render/src/interpolation/index.ts'),
      },
      {
        find: /^@forge-arena\/render\/course-data$/,
        replacement: path.resolve(repoRoot, 'packages/render/src/course/course-data.ts'),
      },
      {
        find: /^@forge-arena\/render$/,
        replacement: path.resolve(repoRoot, 'packages/render/src/index.ts'),
      },
    ],
  },
  worker: {
    format: 'es',
    // The lazy runner must never import its side-effectful worker entry back.
    // WebKit can evaluate that entry twice and attach two transfer handlers.
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/\/web-worker\/src\/v14-(contract|physics-profile)\.ts$/.test(id)) return 'v14-shared';
          if (/\/web-worker\/src\/(protocol|p1-validate-handler|p3-headless-handler)\.ts$/.test(id)) return 'legacy-shared';
          return undefined;
        },
      },
    },
    plugins: () => [forgeRapierGlue(packages), wasm(), {
      name: 'forge-worker-entry-isolation',
      generateBundle(_options, bundle) {
        // Check emitted chunks: even an acyclic source graph can produce a
        // lazy chunk that evaluates its own worker bootstrap twice on WebKit.
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue;
          for (const name of [...chunk.imports, ...chunk.dynamicImports]) {
            const target = bundle[name];
            if (target?.type === 'chunk' && target.isEntry) {
              this.error('Worker chunk ' + chunk.fileName + ' imports its entry ' + name);
            }
          }
        }
      },
    }],
  },
  optimizeDeps: {
    exclude: ['@dimforge/rapier3d-deterministic'],
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      input:{
        main:path.resolve(__dirname,'index.html'),
        diagnostics:path.resolve(__dirname,'diagnostics.html'),
        official:path.resolve(__dirname,'official.html'),
        ...(process.env.FORGE_V14_BROWSER_TEST==='1'?{probe:path.resolve(__dirname,'v14-engine-probe.html')}:{}),
      },
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/three')) {
            return 'three-vendor';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    allowedHosts: ['127.0.0.1', 'localhost'],
    fs: {
      allow: [repoRoot],
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
    allowedHosts: ['127.0.0.1', 'localhost', 'forge-arena.local'],
  },
}));
