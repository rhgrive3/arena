// Minimal ambient Node.js declarations scoped strictly to tests/ via tsconfig.tests.json.
// Never included in packages/ or apps/ compilation units.

declare namespace NodeJS {
  interface Process {
    cwd(): string;
    env: Record<string, string | undefined>;
    memoryUsage?: () => {
      rss: number;
      heapTotal: number;
      heapUsed: number;
      external: number;
      arrayBuffers: number;
    };
  }
}

declare const process: NodeJS.Process;

declare module 'node:fs' {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }
  export function readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: string | Uint8Array, encoding?: 'utf8' | 'utf-8'): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
  export function readdirSync(path: string): string[];
  export function statSync(path: string): { size: number; isDirectory(): boolean; isFile(): boolean };
  const fsDefault: {
    readFileSync: typeof readFileSync;
    writeFileSync: typeof writeFileSync;
    existsSync: typeof existsSync;
    mkdirSync: typeof mkdirSync;
    readdirSync: typeof readdirSync;
    statSync: typeof statSync;
  };
  export default fsDefault;
}

declare module 'node:path' {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function dirname(p: string): string;
  export function basename(p: string, ext?: string): string;
  export function extname(p: string): string;
  const pathDefault: {
    resolve: typeof resolve;
    join: typeof join;
    relative: typeof relative;
    dirname: typeof dirname;
    basename: typeof basename;
    extname: typeof extname;
  };
  export default pathDefault;
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: 'hex' | 'base64'): string;
    digest(): Uint8Array;
  }
  export function createHash(algorithm: string): Hash;
  const cryptoDefault: {
    createHash: typeof createHash;
  };
  export default cryptoDefault;
}
