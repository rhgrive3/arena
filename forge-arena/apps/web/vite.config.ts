import { defineConfig } from 'vite';
import wasm from 'vite-plugin-wasm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

export default defineConfig({
  plugins: [wasm()],
  resolve: {
    alias: {
      '@forge-arena/web-worker': path.resolve(repoRoot, 'apps/web-worker/src/index.ts'),
      '@forge-arena/math': path.resolve(repoRoot, 'packages/math/src/index.ts'),
      '@forge-arena/physics-rapier': path.resolve(repoRoot, 'packages/physics-rapier/src/index.ts'),
      '@forge-arena/physics-probes': path.resolve(repoRoot, 'packages/physics-probes/src/index.ts'),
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
    target: 'esnext',
    sourcemap: false,
  },
  server: {
    allowedHosts: true,
    fs: {
      allow: [repoRoot],
    },
  },
  preview: {
    port: 4173,
    strictPort: true,
    allowedHosts: true,
  },
});
