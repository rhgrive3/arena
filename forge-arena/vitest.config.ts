import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import wasm from 'vite-plugin-wasm';
import { forgeRapierGlue,readV14EnginePackage } from './scripts/forge-rapier-glue';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const mode=process.env.FORGE_V14_ENGINE_TEST;
if(mode!==undefined&&mode!=='scalar'&&mode!=='simd')throw Error('Unknown v1.4 test engine');
const testPackage=mode?readV14EnginePackage(__dirname,mode):undefined;
export default defineConfig({
  plugins: [forgeRapierGlue(testPackage?[testPackage]:[],mode), wasm()],
  resolve: {
    alias: [
      {
        find: /^@dimforge\/rapier3d-deterministic$/,
        replacement: path.resolve(
          __dirname,
          testPackage?path.join(testPackage.dir,'rapier.js'):'node_modules/@dimforge/rapier3d-deterministic/rapier.js',
        ),
      },
      {
        find: '@forge-arena/math',
        replacement: path.resolve(__dirname, 'packages/math/src/index.ts'),
      },
      {
        find: '@forge-arena/protocol',
        replacement: path.resolve(__dirname, 'packages/protocol/src/index.ts'),
      },
      {
        find: '@forge-arena/catalog',
        replacement: path.resolve(__dirname, 'packages/catalog/src/index.ts'),
      },
      {
        find: '@forge-arena/assembly',
        replacement: path.resolve(__dirname, 'packages/assembly/src/index.ts'),
      },
      {
        find: '@forge-arena/controller-vm',
        replacement: path.resolve(__dirname, 'packages/controller-vm/src/index.ts'),
      },
      {
        find: '@forge-arena/physics-rapier',
        replacement: path.resolve(__dirname, 'packages/physics-rapier/src/index.ts'),
      },
      {
        find: '@forge-arena/physics-probes',
        replacement: path.resolve(__dirname, 'packages/physics-probes/src/index.ts'),
      },
      {
        find: /^@forge-arena\/render\/interpolation$/,
        replacement: path.resolve(__dirname, 'packages/render/src/interpolation/index.ts'),
      },
      {
        find: /^@forge-arena\/render\/course-data$/,
        replacement: path.resolve(__dirname, 'packages/render/src/course/course-data.ts'),
      },
      {
        find: /^@forge-arena\/render$/,
        replacement: path.resolve(__dirname, 'packages/render/src/index.ts'),
      },
      {
        find: '@forge-arena/sim-core',
        replacement: path.resolve(__dirname, 'packages/sim-core/src/index.ts'),
      },
      {
        find: '@forge-arena/tracks',
        replacement: path.resolve(__dirname, 'packages/tracks/src/index.ts'),
      },
      {
        find: '@forge-arena/replay',
        replacement: path.resolve(__dirname, 'packages/replay/src/index.ts'),
      },
      {
        find: '@forge-arena/telemetry',
        replacement: path.resolve(__dirname, 'packages/telemetry/src/index.ts'),
      },
      {
        find: '@forge-arena/web-worker/open',
        replacement: path.resolve(__dirname, 'apps/web-worker/src/open.ts'),
      },
      {
        find: '@forge-arena/web-worker',
        replacement: path.resolve(__dirname, 'apps/web-worker/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 120000,
    hookTimeout: 30000,
    server: {
      deps: {
        inline: [/@dimforge\/rapier3d-deterministic/],
      },
    },
  },
});
