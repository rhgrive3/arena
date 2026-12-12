import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import wasm from 'vite-plugin-wasm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

export default defineConfig({
  root: __dirname,
  base: './',
  plugins: [wasm()],
  resolve: {
    alias: {
      '@forge-arena/math': path.resolve(repoRoot, 'packages/math/src/index.ts'),
      '@forge-arena/physics-rapier': path.resolve(
        repoRoot,
        'packages/physics-rapier/src/index.ts',
      ),
      '@forge-arena/physics-probes': path.resolve(
        repoRoot,
        'packages/physics-probes/src/index.ts',
      ),
      '@forge-arena/web-worker': path.resolve(repoRoot, 'apps/web-worker/src/index.ts'),
    },
  },
  worker: {
    format: 'es',
    plugins: () => [wasm()],
  },
  optimizeDeps: {
    exclude: ['@dimforge/rapier3d-deterministic'],
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: true,
  },
  server: {
    host: '127.0.0.1',
    fs: {
      allow: [repoRoot],
    },
  },
  preview: {
    host: '127.0.0.1',
  },
});
