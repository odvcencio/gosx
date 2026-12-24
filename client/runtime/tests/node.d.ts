// Node also has resizable buffers: new ArrayBuffer(64, { maxByteLength: 256 }).
/// <reference lib="es2024.arraybuffer" />

// Only the Node surfaces used by the test and tooling sources. Keep these
// explicit so unrelated installed @types packages cannot change the ratchet.
// Each signature follows Node 22's documentation. `any` appears only where the
// value has no static type at all: the result of code run in a vm context, of
// JSON.parse, and of require() for a module that RequiredModules does not name.

type NodeEncoding = "utf8" | "utf-8" | "latin1" | "base64" | "base64url" | "hex" | "ascii" | "binary";

interface NodeBuffer extends Uint8Array<ArrayBuffer> {
  toString(encoding?: NodeEncoding, start?: number, end?: number): string;
  equals(other: Uint8Array): boolean;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  slice(start?: number, end?: number): NodeBuffer;
  subarray(start?: number, end?: number): NodeBuffer;
  write(text: string, offset?: number, length?: number, encoding?: NodeEncoding): number;
  readUInt8(offset?: number): number;
  readUInt16LE(offset?: number): number;
  readUInt16BE(offset?: number): number;
  readUInt32LE(offset?: number): number;
  readUInt32BE(offset?: number): number;
  readInt32LE(offset?: number): number;
  readFloatLE(offset?: number): number;
  readDoubleLE(offset?: number): number;
  readBigUInt64LE(offset?: number): bigint;
  writeUInt8(value: number, offset?: number): number;
  writeUInt16LE(value: number, offset?: number): number;
  writeUInt32LE(value: number, offset?: number): number;
  writeUInt32BE(value: number, offset?: number): number;
  writeInt32LE(value: number, offset?: number): number;
  writeFloatLE(value: number, offset?: number): number;
  writeDoubleLE(value: number, offset?: number): number;
  writeBigUInt64LE(value: bigint, offset?: number): number;
}
declare const Buffer: {
  from(text: string, encoding?: NodeEncoding): NodeBuffer;
  from(data: ArrayBufferLike, byteOffset?: number, length?: number): NodeBuffer;
  from(data: ArrayLike<number> | Iterable<number>): NodeBuffer;
  alloc(size: number, fill?: string | number | Uint8Array): NodeBuffer;
  allocUnsafe(size: number): NodeBuffer;
  concat(parts: readonly Uint8Array[], length?: number): NodeBuffer;
  isBuffer(value: unknown): value is NodeBuffer;
  byteLength(text: string | ArrayBufferLike | ArrayBufferView, encoding?: NodeEncoding): number;
};
type Buffer = NodeBuffer;
// JSON.parse turns its argument into a string first, which decodes a buffer as UTF-8.
interface JSON { parse(text: NodeBuffer): any; }

interface NodeWritable {
  write(chunk: string | Uint8Array, callback?: () => void): boolean;
  end(chunk?: string | Uint8Array): void;
  isTTY?: boolean;
}
interface NodeReadable extends AsyncIterable<NodeBuffer> {
  on(event: "data", listener: (chunk: NodeBuffer) => void): this;
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  resume(): this;
  setEncoding(encoding: NodeEncoding): this;
  pipe<T extends NodeWritable>(target: T): T;
}
interface NodeMemoryUsage { rss: number; heapTotal: number; heapUsed: number; external: number; arrayBuffers: number; }
type NodeProcessListener = (...args: unknown[]) => void;
declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  argv0: string;
  execArgv: string[];
  execPath: string;
  pid: number;
  platform: "aix" | "android" | "darwin" | "freebsd" | "linux" | "openbsd" | "sunos" | "win32";
  arch: string;
  version: string;
  versions: Record<string, string>;
  exitCode: number | undefined;
  stdout: NodeWritable;
  stderr: NodeWritable;
  stdin: NodeReadable;
  cwd(): string;
  exit(code?: number): never;
  hrtime: { (previous?: [number, number]): [number, number]; bigint(): bigint };
  memoryUsage: { (): NodeMemoryUsage; rss(): number };
  cpuUsage(previous?: { user: number; system: number }): { user: number; system: number };
  getActiveResourcesInfo(): string[];
  kill(pid: number, signal?: string | number): boolean;
  on(event: string, listener: NodeProcessListener): void;
  once(event: string, listener: NodeProcessListener): void;
  removeListener(event: string, listener: NodeProcessListener): void;
  removeAllListeners(event?: string): void;
  listeners(event: string): NodeProcessListener[];
};
interface ImportMeta { readonly dirname: string; readonly filename: string; }
declare const __dirname: string;
declare const __filename: string;
declare const global: typeof globalThis;
declare const module: { exports: unknown };
declare const exports: Record<string, unknown>;
interface NodeImmediate { hasRef(): boolean; ref(): this; unref(): this; }
declare function setImmediate(callback: (value: void) => void): NodeImmediate;
declare function setImmediate<A extends unknown[]>(callback: (...args: A) => void, ...args: A): NodeImmediate;
declare function clearImmediate(immediate: NodeImmediate | undefined): void;
declare var gc: (() => void) | undefined; // set by node --expose-gc

// What require() returns, by the exact id a source passes. Node modules come
// from the declarations below. A shared CommonJS helper exports a type named
// Exports next to its module.exports. A "./" id is relative to client/js, a
// "../../js/" id to client/runtime/host and client/runtime/wasm, and a
// "../client/js/" id to scripts.
interface RequiredModules {
  "node:assert/strict": import("node:assert/strict").PlainAssert;
  "node:child_process": typeof import("node:child_process");
  "node:crypto": typeof import("node:crypto");
  "node:fs": typeof import("node:fs");
  "node:http": typeof import("node:http");
  "node:module": typeof import("node:module");
  "node:os": typeof import("node:os");
  "node:path": typeof import("node:path");
  "node:perf_hooks": typeof import("node:perf_hooks");
  "node:test": typeof import("node:test").default;
  "node:util": typeof import("node:util");
  "node:vm": typeof import("node:vm");
  "node:zlib": typeof import("node:zlib");
  "assert": import("node:assert/strict").PlainAssert;
  "fs": typeof import("node:fs");
  "path": typeof import("node:path");
  "vm": typeof import("node:vm");
  "typescript": typeof import("typescript");
  "../runtime/node_modules/typescript": typeof import("typescript");
  "../runtime/node_modules/typescript/lib/typescript.js": typeof import("typescript");
}
interface NodeRequire {
  <K extends keyof RequiredModules>(id: K): RequiredModules[K];
  (id: string): any;
  resolve(id: string): string;
}
declare const require: NodeRequire;

declare module "node:test" {
  interface TestContext {
    readonly name: string;
    readonly signal: AbortSignal;
    after(hook: () => unknown): void;
    before(hook: () => unknown): void;
    afterEach(hook: () => unknown): void;
    beforeEach(hook: () => unknown): void;
    diagnostic(message: string): void;
    skip(message?: string): void;
    todo(message?: string): void;
    readonly mock: MockTracker;
    readonly test: TestFunction;
  }
  interface MockCall<F extends (...args: never[]) => unknown> { arguments: Parameters<F>; result: ReturnType<F> | undefined; error: unknown; }
  type MockFunction<F extends (...args: never[]) => unknown> = F & {
    mock: { calls: MockCall<F>[]; callCount(): number; resetCalls(): void; restore(): void };
  };
  interface MockTracker {
    fn<F extends (...args: never[]) => unknown>(original?: F, implementation?: F): MockFunction<F>;
    method<T extends object, K extends keyof T>(target: T, name: K, implementation?: T[K]): MockFunction<Extract<T[K], (...args: never[]) => unknown>>;
    restoreAll(): void;
    reset(): void;
  }
  interface TestOptions { concurrency?: boolean | number; only?: boolean; signal?: AbortSignal; skip?: boolean | string; timeout?: number; todo?: boolean | string; }
  type TestBody = (context: TestContext) => unknown;
  type Hook = (body: () => unknown, options?: { signal?: AbortSignal; timeout?: number }) => void;
  interface TestFunction {
    (name: string, body?: TestBody): Promise<void>;
    (name: string, options: TestOptions, body?: TestBody): Promise<void>;
    (body: TestBody): Promise<void>;
  }
  interface TestModule extends TestFunction {
    test: TestModule;
    it: TestModule;
    describe: (name: string, body: () => unknown) => Promise<void>;
    skip: TestFunction;
    todo: TestFunction;
    only: TestFunction;
    before: Hook;
    after: Hook;
    beforeEach: Hook;
    afterEach: Hook;
    mock: MockTracker;
  }
  const test: TestModule;
  export { test };
  export type { TestContext, TestOptions };
  export const before: Hook, after: Hook, beforeEach: Hook, afterEach: Hook;
  export default test;
}

declare module "node:assert/strict" {
  type ErrorCheck = RegExp | Error | object | (new (...args: never[]) => unknown) | ((error: never) => unknown);
  type Message = unknown; // an Error is thrown as it is, and any other value is printed
  // TypeScript lets a call narrow its argument only when the callee was declared
  // with a type. So `const assert = require("node:assert/strict")` gets these
  // plain signatures. Write `const assert: typeof import("node:assert/strict")`
  // in a CommonJS file to make assert.ok(value) narrow value, as an import does.
  interface PlainAssert {
    (value: unknown, message?: Message): void;
    ok(value: unknown, message?: Message): void;
    equal(actual: unknown, expected: unknown, message?: Message): void;
    strictEqual(actual: unknown, expected: unknown, message?: Message): void;
    notEqual(actual: unknown, expected: unknown, message?: Message): void;
    notStrictEqual(actual: unknown, expected: unknown, message?: Message): void;
    deepEqual(actual: unknown, expected: unknown, message?: Message): void;
    deepStrictEqual(actual: unknown, expected: unknown, message?: Message): void;
    notDeepEqual(actual: unknown, expected: unknown, message?: Message): void;
    match(value: string, pattern: RegExp, message?: Message): void;
    doesNotMatch(value: string, pattern: RegExp, message?: Message): void;
    throws(body: () => unknown, message?: string): void;
    throws(body: () => unknown, expected: ErrorCheck, message?: Message): void;
    doesNotThrow(body: () => unknown, message?: string): void;
    rejects(body: Promise<unknown> | (() => Promise<unknown>), message?: string): Promise<void>;
    rejects(body: Promise<unknown> | (() => Promise<unknown>), expected: ErrorCheck, message?: Message): Promise<void>;
    doesNotReject(body: Promise<unknown> | (() => Promise<unknown>), message?: string): Promise<void>;
    fail(message?: Message): never;
    AssertionError: new (options: { message?: string; actual?: unknown; expected?: unknown; operator?: string }) => Error & { actual: unknown; expected: unknown };
  }
  interface Assert extends PlainAssert {
    (value: unknown, message?: Message): asserts value;
    ok(value: unknown, message?: Message): asserts value;
  }
  const assert: Assert;
  namespace assert { export type { PlainAssert }; }
  export = assert;
}

declare module "node:fs" {
  type FilePath = string | URL;
  interface Stats { size: number; mode: number; mtimeMs: number; dev: number; ino: number; nlink: number; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; }
  interface Dirent { name: string; parentPath: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; }
  type WriteOptions = NodeEncoding | { encoding?: NodeEncoding; mode?: number; flag?: string };
  export function existsSync(path: FilePath): boolean;
  export function readFileSync(path: FilePath | number, options?: { encoding?: null; flag?: string } | null): NodeBuffer;
  export function readFileSync(path: FilePath | number, options: NodeEncoding | { encoding: NodeEncoding; flag?: string }): string;
  export function readFileSync(path: FilePath | number, options?: NodeEncoding | { encoding?: NodeEncoding | null; flag?: string } | null): string | NodeBuffer;
  export function writeFileSync(path: FilePath | number, data: string | ArrayBufferView, options?: WriteOptions): void;
  export function appendFileSync(path: FilePath | number, data: string | ArrayBufferView, options?: WriteOptions): void;
  export function copyFileSync(from: FilePath, to: FilePath): void;
  export function mkdtempSync(prefix: string): string;
  export function mkdirSync(path: FilePath, options?: { recursive?: boolean; mode?: number }): string | undefined;
  export function rmSync(path: FilePath, options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }): void;
  export function rmdirSync(path: FilePath): void;
  export function unlinkSync(path: FilePath): void;
  export function linkSync(existing: FilePath, created: FilePath): void;
  export function symlinkSync(target: FilePath, path: FilePath, type?: "file" | "dir" | "junction"): void;
  export function realpathSync(path: FilePath): string;
  export function statSync(path: FilePath): Stats;
  export function lstatSync(path: FilePath): Stats;
  export function readdirSync(path: FilePath, options?: { withFileTypes?: false; recursive?: boolean }): string[];
  export function readdirSync(path: FilePath, options: { withFileTypes: true; recursive?: boolean }): Dirent[];
  export type { Stats, Dirent };
  const fs: typeof import("node:fs");
  export default fs;
}
declare module "node:fs/promises" {
  type FilePath = string | URL;
  export function mkdir(path: FilePath, options?: { recursive?: boolean }): Promise<string | undefined>;
  export function readFile(path: FilePath): Promise<NodeBuffer>;
  export function readFile(path: FilePath, encoding: NodeEncoding): Promise<string>;
  export function writeFile(path: FilePath, data: string | ArrayBufferView, encoding?: NodeEncoding): Promise<void>;
}
declare module "node:path" {
  interface Path {
    readonly sep: string;
    readonly delimiter: string;
    readonly posix: Path;
    readonly win32: Path;
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    normalize(path: string): string;
    relative(from: string, to: string): string;
    dirname(path: string): string;
    basename(path: string, suffix?: string): string;
    extname(path: string): string;
    isAbsolute(path: string): boolean;
  }
  const path: Path;
  export = path;
}
declare module "node:os" {
  export function tmpdir(): string;
  export function homedir(): string;
  export function hostname(): string;
  export function type(): string;
  export function release(): string;
  export function arch(): string;
  export function platform(): string;
  export function totalmem(): number;
  export function cpus(): Array<{ model: string; speed: number; times: { user: number; nice: number; sys: number; idle: number; irq: number } }>;
  const os: typeof import("node:os");
  export default os;
}
declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}
declare module "node:module" {
  export function createRequire(from: string | URL): NodeRequire;
  export function stripTypeScriptTypes(code: string, options?: { mode?: "strip" | "transform"; sourceMap?: boolean; sourceUrl?: string }): string;
}
declare module "node:vm" {
  // Code run in a context adds globals to it, so a context has open members.
  interface Context { [name: string]: any; }
  interface RunOptions { filename?: string; lineOffset?: number; columnOffset?: number; timeout?: number; displayErrors?: boolean; }
  class Script {
    constructor(code: string, options?: string | RunOptions);
    runInContext(context: object, options?: RunOptions): any;
    runInNewContext(context?: object, options?: RunOptions): any;
    runInThisContext(options?: RunOptions): any;
  }
  export { Script };
  export type { Context };
  interface ContextOptions {
    name?: string;
    origin?: string;
    codeGeneration?: { strings?: boolean; wasm?: boolean };
    microtaskMode?: "afterEvaluate";
  }
  export function createContext<T extends object>(sandbox: T, options?: ContextOptions): T & Context;
  export function createContext(): Context;
  export function isContext(value: object): boolean;
  export function runInContext(code: string, context: object, options?: string | RunOptions): any;
  export function runInNewContext(code: string, context?: object, options?: string | RunOptions): any;
  export function runInThisContext(code: string, options?: string | RunOptions): any;
  const vm: typeof import("node:vm");
  export default vm;
}
declare module "node:crypto" {
  interface Hash { update(data: string | ArrayBufferView, encoding?: NodeEncoding): Hash; digest(): NodeBuffer; digest(encoding: "hex" | "base64" | "base64url"): string; }
  export function createHash(algorithm: string): Hash;
  export function randomBytes(size: number): NodeBuffer;
  export function randomUUID(): string;
  export const webcrypto: Crypto;
  const crypto: typeof import("node:crypto");
  export default crypto;
}
declare module "node:child_process" {
  type Stdio = "pipe" | "ignore" | "inherit" | number;
  interface SpawnOptions {
    cwd?: string | URL;
    env?: Record<string, string | undefined>;
    stdio?: Stdio | Stdio[];
    timeout?: number;
    maxBuffer?: number;
    input?: string | ArrayBufferView;
    killSignal?: string;
    shell?: boolean;
    detached?: boolean;
    windowsHide?: boolean;
  }
  type TextOptions = SpawnOptions & { encoding: NodeEncoding };
  interface SpawnResult<T> { pid: number; status: number | null; signal: string | null; stdout: T; stderr: T; output: (T | null)[]; error?: Error & { code?: string }; }
  interface ChildProcess {
    readonly pid?: number;
    readonly exitCode: number | null;
    readonly signalCode: string | null;
    readonly killed: boolean;
    readonly stdin: NodeWritable;
    readonly stdout: NodeReadable;
    readonly stderr: NodeReadable;
    kill(signal?: string | number): boolean;
    on(event: "exit" | "close", listener: (code: number | null, signal: string | null) => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    once(event: "exit" | "close", listener: (code: number | null, signal: string | null) => void): this;
    once(event: "error", listener: (error: Error) => void): this;
    unref(): void;
  }
  export type { ChildProcess, SpawnOptions, SpawnResult };
  export function execFileSync(file: string, args: readonly string[], options: TextOptions): string;
  export function execFileSync(file: string, args?: readonly string[], options?: SpawnOptions): NodeBuffer;
  export function spawnSync(file: string, args: readonly string[], options: TextOptions): SpawnResult<string>;
  export function spawnSync(file: string, args?: readonly string[], options?: SpawnOptions): SpawnResult<NodeBuffer>;
  export function spawn(file: string, args?: readonly string[], options?: SpawnOptions): ChildProcess;
  export function execFile(file: string, args: readonly string[], options: SpawnOptions, callback?: (error: Error | null, stdout: string, stderr: string) => void): ChildProcess;
  export function execFile(file: string, args: readonly string[], callback?: (error: Error | null, stdout: string, stderr: string) => void): ChildProcess;
  export namespace execFile {
    // util.promisify reads this overload.
    function __promisify__(file: string, args: readonly string[], options?: SpawnOptions & { encoding?: NodeEncoding }): Promise<{ stdout: string; stderr: string }>;
  }
  const childProcess: typeof import("node:child_process");
  export default childProcess;
}
declare module "node:util" {
  export function promisify<F extends { __promisify__: (...args: never[]) => Promise<unknown> }>(fn: F): F["__promisify__"];
  export function promisify<A extends unknown[], R>(fn: (...args: [...A, (error: unknown, value: R) => void]) => void): (...args: A) => Promise<R>;
}
declare module "node:events" {
  interface Emitter { once(event: never, listener: never): unknown; }
  export function once(emitter: NodeReadable, event: "data", options?: { signal?: AbortSignal }): Promise<[chunk: NodeBuffer]>;
  export function once(emitter: Emitter, event: string, options?: { signal?: AbortSignal }): Promise<unknown[]>;
}
declare module "node:http" {
  interface IncomingHttpHeaders { [name: string]: string | string[] | undefined; "user-agent"?: string; }
  interface IncomingMessage extends NodeReadable { readonly url?: string; readonly method?: string; readonly headers: IncomingHttpHeaders; }
  interface ServerResponse extends NodeWritable {
    statusCode: number;
    setHeader(name: string, value: string | number | readonly string[]): this;
    writeHead(status: number, headers?: Record<string, string | number>): this;
  }
  interface Server {
    listen(port: number, host?: string, listening?: () => void): this;
    listen(port: number, listening?: () => void): this;
    address(): { address: string; family: string; port: number };
    close(done?: (error?: Error) => void): this;
    closeAllConnections(): void;
    on(event: string, listener: (...args: never[]) => void): this;
    once(event: string, listener: (...args: never[]) => void): this;
  }
  export type { IncomingMessage, ServerResponse, Server };
  export function createServer(handler?: (request: IncomingMessage, response: ServerResponse) => void): Server;
  const http: typeof import("node:http");
  export default http;
}
declare module "node:inspector" {
  interface CallFrame { functionName: string; scriptId: string; url: string; lineNumber: number; columnNumber: number; }
  interface SamplingHeapNode { callFrame: CallFrame; selfSize: number; id: number; children: SamplingHeapNode[]; }
  interface SessionResults {
    "HeapProfiler.stopSampling": { profile: { head: SamplingHeapNode; samples: Array<{ size: number; nodeId: number; ordinal: number }> } };
    "HeapProfiler.getSamplingProfile": SessionResults["HeapProfiler.stopSampling"];
    "Profiler.takePreciseCoverage": { result: ScriptCoverage[]; timestamp: number };
  }
  interface CoverageRange { startOffset: number; endOffset: number; count: number; }
  interface ScriptCoverage { scriptId: string; url: string; functions: Array<{ functionName: string; isBlockCoverage: boolean; ranges: CoverageRange[] }>; }
  type SessionResult<M extends string> = M extends keyof SessionResults ? SessionResults[M] : unknown;
  class Session {
    connect(): void;
    disconnect(): void;
    post<M extends string>(method: M, params: object, done: (error: Error | null, result: SessionResult<M>) => void): void;
    post<M extends string>(method: M, done?: (error: Error | null, result: SessionResult<M>) => void): void;
  }
  export { Session };
  export type { SessionResult };
  const inspector: typeof import("node:inspector");
  export default inspector;
}
declare module "node:perf_hooks" { export const performance: Performance; }
declare module "node:zlib" {
  type Input = string | ArrayBufferView | ArrayBuffer;
  export function gzipSync(data: Input, options?: { level?: number }): NodeBuffer;
  export function deflateSync(data: Input, options?: { level?: number }): NodeBuffer;
  export function inflateSync(data: Input): NodeBuffer;
  export function brotliCompressSync(data: Input, options?: { params?: Record<number, number> }): NodeBuffer;
  export const constants: { readonly BROTLI_PARAM_QUALITY: number; readonly BROTLI_PARAM_LGWIN: number; readonly BROTLI_PARAM_SIZE_HINT: number };
  const zlib: typeof import("node:zlib");
  export default zlib;
}
