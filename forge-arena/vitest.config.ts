import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import wasm from 'vite-plugin-wasm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [wasm()],
  resolve: {
    alias: [
      {
        find: /^@dimforge\/rapier3d-deterministic$/,
        replacement: path.resolve(
          __dirname,
          'node_modules/@dimforge/rapier3d-deterministic/rapier.js',
        ),
      },
      {
        find: '@forge-arena/math',
        replacement: path.resolve(__dirname, 'packages/math/src/index.ts'),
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
        find: '@forge-arena/web-worker',
        replacement: path.resolve(__dirname, 'apps/web-worker/src/index.ts'),
      },
    ],
  },
  test: {
    globals: false,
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
