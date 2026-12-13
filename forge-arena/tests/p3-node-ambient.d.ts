// Minimal P3-scoped ambient Node.js declarations for tests/ only (included via tsconfig.tests.json).
// Kept separate from tests/node-ambient.d.ts so P0/P1 files remain untouched.

declare module 'node:fs' {
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export interface FsP3Augment {
    mkdtempSync: typeof mkdtempSync;
    rmSync: typeof rmSync;
  }
}

declare module 'node:os' {
  export function tmpdir(): string;
  const osDefault: {
    tmpdir: typeof tmpdir;
  };
  export default osDefault;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
}

declare module 'node:child_process' {
  export interface SpawnSyncOptions {
    cwd?: string;
    encoding?: 'utf8' | 'utf-8';
  }
  export interface SpawnSyncReturns {
    status: number | null;
    stdout: string;
    stderr: string;
  }
  export function spawnSync(
    command: string,
    args?: readonly string[],
    options?: SpawnSyncOptions,
  ): SpawnSyncReturns;
}
