import { defineConfig } from 'vitest/config';
import wasm from 'vite-plugin-wasm';
import path from 'node:path';

export default defineConfig({
  plugins: [wasm()],
  resolve: {
    alias: {
      '@dimforge/rapier3d-deterministic': path.resolve(
        __dirname,
        'node_modules/@dimforge/rapier3d-deterministic/rapier.js',
      ),
      '@forge-arena/math': path.resolve(__dirname, 'packages/math/src/index.ts'),
      '@forge-arena/physics-rapier': path.resolve(__dirname, 'packages/physics-rapier/src/index.ts'),
      '@forge-arena/physics-probes': path.resolve(__dirname, 'packages/physics-probes/src/index.ts'),
      '@forge-arena/web-worker': path.resolve(__dirname, 'apps/web-worker/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 60000,
    hookTimeout: 30000,
    server: {
      deps: {
        inline: ['@dimforge/rapier3d-deterministic'],
      },
    },
  },
});
