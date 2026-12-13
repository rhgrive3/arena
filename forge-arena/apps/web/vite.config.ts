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
      '@forge-arena/protocol': path.resolve(repoRoot, 'packages/protocol/src/index.ts'),
      '@forge-arena/catalog': path.resolve(repoRoot, 'packages/catalog/src/index.ts'),
      '@forge-arena/assembly': path.resolve(repoRoot, 'packages/assembly/src/index.ts'),
      '@forge-arena/controller-vm': path.resolve(repoRoot, 'packages/controller-vm/src/index.ts'),
      '@forge-arena/physics-rapier': path.resolve(repoRoot, 'packages/physics-rapier/src/index.ts'),
      '@forge-arena/tracks': path.resolve(repoRoot, 'packages/tracks/src/index.ts'),
      '@forge-arena/replay': path.resolve(repoRoot, 'packages/replay/src/index.ts'),
      '@forge-arena/telemetry': path.resolve(repoRoot, 'packages/telemetry/src/index.ts'),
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
    target: 'es2022',
    sourcemap: false,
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
});
