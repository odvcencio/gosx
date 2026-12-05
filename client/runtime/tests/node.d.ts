// Only the Node surfaces used by the test and tooling sources. Keep these
// explicit so unrelated installed @types packages cannot change the ratchet.
// The existing JavaScript-shaped APIs remain permissive during migration;
// strict diagnostics in authored sources are tracked by tests-strict.
declare function require(id: string): any;
declare const module: { exports: any };
declare const exports: any;
declare const __dirname: string;
declare const __filename: string;
declare const process: any;
declare const Buffer: any;
declare function setImmediate(callback: (...args: any[]) => void, ...args: any[]): any;

declare module "node:test" { const test: any; export { test }; export const before: any; export default test; }
declare module "node:assert/strict" { const assert: any; export default assert; }
declare module "node:fs" {
  const fs: any; export default fs;
  export const existsSync: any, readFileSync: any, writeFileSync: any,
    mkdtempSync: any, mkdirSync: any, rmSync: any;
}
declare module "node:fs/promises" { export const mkdir: any, readFile: any, writeFile: any; }
declare module "node:path" { const path: any; export default path; export const join: any; }
declare module "node:os" { const os: any; export default os; export const tmpdir: any; }
declare module "node:url" { export const fileURLToPath: any, pathToFileURL: any; }
declare module "node:module" { export const createRequire: any, stripTypeScriptTypes: any; }
declare module "node:vm" { const vm: any; export default vm; }
declare module "node:crypto" {
  const crypto: any; export default crypto; export const webcrypto: any, createHash: any;
}
declare module "node:child_process" { export const execFile: any, execFileSync: any, spawn: any, spawnSync: any; }
declare module "node:util" { export const promisify: any; }
declare module "node:events" { export const once: any; }
declare module "node:http" { export const createServer: any; }
declare module "node:inspector" { const inspector: any; export default inspector; }
declare module "node:perf_hooks" { export const performance: Performance; }
declare module "node:zlib" {
  const zlib: any; export default zlib;
  export const gzipSync: any, brotliCompressSync: any, constants: any;
}
