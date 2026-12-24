const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");

const { hostFragmentScope } = require("../../js/host-test-source.ts");
const generatedSource = stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, "../generated/runtime-abi.ts"), "utf8"), { mode: "strip" });
const abiSource = stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, "abi.ts"), "utf8"), { mode: "strip" });
const loaderSource = stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, "loader.ts"), "utf8"));

interface LoaderOptions {
  deferArrayBuffer?: boolean; noClone?: boolean; noStreaming?: boolean; streamingFailure?: boolean; skipReady?: boolean;
  runThrow?: Error; runFailure?: Error; moduleError?: Error;
  handshake?: { variant?: string; featureMask?: number; manifestHash?: string; abiVersion?: number };
  batchFunction?: BatchFunction; exports?: object;
}
interface BatchFunction { (): null; exports?: object }
// Tests overwrite single fields of the reference by name.
interface RuntimeReference { path: string; hash: string; variant: string; [field: string]: unknown }
interface LoadedModule { instance: object; module: object }
interface LoaderRuntime {
  loader: {
    load(reference: RuntimeReference): Promise<unknown>;
    loadAOTIsland(path: string, imports: object, hash: string): Promise<LoadedModule>;
  };
  support: { selectVariant(featureMask: number, variants: Record<string, { size: number }>): string };
}
// The window once runtime-abi.ts, abi.ts and loader.ts have run in it. The runtime sets the ABI and the batch function.
interface LoaderWindow {
  crypto: Crypto;
  __gosx: { reportIssue(): void; runtime: LoaderRuntime & { abi?: { handshake(): object } } };
  __gosx_runtime_ready_timeout_ms: number;
  __gosx_runtime_ready(): void;
  __gosx_runtime_contract: { abiVersion: number; mailboxVersion: number; manifestHash: string; compatibilityVariants: { islands: number } };
  __gosx_set_input_batch?: BatchFunction;
}
interface LoaderEnvironment {
  window: LoaderWindow; reference: RuntimeReference; runtime: LoaderRuntime;
  hydrationReady(): number; runCalls(): number; streamingCalls(): number;
  bytesInstantiateCalls(): number; moduleInstantiateCalls(): number; resolveArrayBuffer(): void;
}

function makeEnvironment(options?: LoaderOptions): LoaderEnvironment {
  options = options || {};
  const bytes = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  let hydrationReady = 0;
  let runCalls = 0;
  let streamingCalls = 0;
  let bytesInstantiateCalls = 0;
  let moduleInstantiateCalls = 0;
  let resolveDeferredBytes: ((bytes: ArrayBuffer) => void) | null = null;
  const deferredBytes = options.deferArrayBuffer
    ? new Promise(function(resolve) { resolveDeferredBytes = resolve; })
    : null;
  const readBytes = function() { return deferredBytes || Promise.resolve(bytes.buffer); };
  const window = {
    crypto: crypto.webcrypto,
    __gosx: { reportIssue: function() {} },
    __gosx_runtime_ready_timeout_ms: 10,
    __gosx_runtime_ready: function() { hydrationReady++; },
  } as LoaderWindow;
  const response = {
    ok: true,
    status: 200,
    clone: options.noClone ? undefined : function() { return { arrayBuffer: readBytes }; },
    arrayBuffer: readBytes,
  };
  function Go(this: { importObject: object }) { this.importObject = {}; }
  Go.prototype.run = function() {
    runCalls++;
    if (options.batchFunction) window.__gosx_set_input_batch = options.batchFunction;
    if (options.runThrow) throw options.runThrow;
    if (options.runFailure) return Promise.reject(options.runFailure);
    if (options.skipReady) return new Promise(function() {});
    const contract = window.__gosx_runtime_contract;
    const handshake = Object.assign({
      abiVersion: contract.abiVersion,
      featureMask: contract.compatibilityVariants.islands,
      variant: "islands",
      mailboxVersion: contract.mailboxVersion,
      manifestHash: contract.manifestHash,
    }, options.handshake || {});
    window.__gosx.runtime.abi = { handshake: function() { return handshake; } };
    window.__gosx_runtime_ready();
    return new Promise(function() {});
  };
  const context = {
    window: window,
    Go: Go,
    fetch: async function() { return response; },
    WebAssembly: {
      compileStreaming: options.noStreaming ? undefined : async function() {
        streamingCalls++;
        if (options.streamingFailure) throw new Error("streaming compilation failed");
        return { compiled: true };
      },
      instantiate: async function(source: ArrayBuffer | { compiled: true }) {
        const instance = { exports: options.exports };
        if ("compiled" in source) {
          moduleInstantiateCalls++;
          if (options.moduleError) throw options.moduleError;
          return instance;
        }
        bytesInstantiateCalls++;
        return { instance: instance, module: { compiled: true } };
      },
    },
    Uint8Array: Uint8Array,
    ArrayBuffer: ArrayBuffer,
    Object: Object,
    Number: Number,
    String: String,
    Promise: Promise,
    Error: Error,
    console: { error: function() {} },
    setTimeout: setTimeout,
  };
  vm.createContext(context);
  vm.runInContext(hostFragmentScope, context);
  vm.runInContext(generatedSource, context);
  vm.runInContext(abiSource, context);
  vm.runInContext(loaderSource, context);
  const contract = window.__gosx_runtime_contract;
  return {
    window: window,
    reference: {
      path: "/runtime.wasm",
      hash: hash,
      manifestHash: contract.manifestHash,
      variant: "islands",
      featureMask: contract.compatibilityVariants.islands,
    },
    runtime: window.__gosx.runtime,
    hydrationReady: function() { return hydrationReady; },
    runCalls: function() { return runCalls; },
    streamingCalls: function() { return streamingCalls; },
    bytesInstantiateCalls: function() { return bytesInstantiateCalls; },
    moduleInstantiateCalls: function() { return moduleInstantiateCalls; },
    resolveArrayBuffer: function() {
      if (resolveDeferredBytes) resolveDeferredBytes(bytes.buffer);
    },
  };
}

function flushAsyncWork() {
  return new Promise(function(resolve) { setTimeout(resolve, 0); });
}

test("verified loader forwards readiness only after exact handshake validation", async () => {
  const env = makeEnvironment();
  await env.runtime.loader.load(env.reference);
  assert.equal(env.runCalls(), 1);
  assert.equal(env.hydrationReady(), 1);
});

test("browser selector chooses the smallest published compatible artifact", () => {
  const env = makeEnvironment();
  const selected = env.runtime.support.selectVariant(17, {
    core: { size: 5 },
    full: { size: 40 },
  });
  assert.equal(selected, "core");
});

test("loader rejects an artifact hash mismatch before execution", async () => {
  const env = makeEnvironment();
  env.reference.hash = "0000000000000000";
  await assert.rejects(env.runtime.loader.load(env.reference), /asset hash mismatch/);
  assert.equal(env.runCalls(), 0);
  assert.equal(env.hydrationReady(), 0);
});

test("loader starts streaming compilation concurrently with hash verification", async () => {
  const env = makeEnvironment({ deferArrayBuffer: true });
  const loadPromise = env.runtime.loader.load(env.reference);
  // The deferred bytes have not resolved yet, so a sequential loader that
  // awaited arrayBuffer() before streaming would not have called
  // compileStreaming at this point. A concurrent loader has.
  await flushAsyncWork();
  assert.equal(env.streamingCalls(), 1, "compileStreaming must start before the hash read resolves");
  assert.equal(env.moduleInstantiateCalls(), 0, "instantiation must wait for hash verification");
  assert.equal(env.runCalls(), 0, "go.run must wait for hash verification");
  env.resolveArrayBuffer();
  await loadPromise;
  assert.equal(env.moduleInstantiateCalls(), 1);
  assert.equal(env.runCalls(), 1);
  assert.equal(env.hydrationReady(), 1);
});

test("loader discards a streamed module when concurrent hash verification fails", async () => {
  const env = makeEnvironment({ deferArrayBuffer: true });
  env.reference.hash = "0000000000000000";
  const loadPromise = env.runtime.loader.load(env.reference);
  await flushAsyncWork();
  assert.equal(env.streamingCalls(), 1, "streaming compilation began before verification completed");
  assert.equal(env.runCalls(), 0);
  env.resolveArrayBuffer();
  await assert.rejects(loadPromise, /asset hash mismatch/);
  assert.equal(env.moduleInstantiateCalls(), 0);
  assert.equal(env.bytesInstantiateCalls(), 0);
  assert.equal(env.runCalls(), 0, "go.run must never execute an unverified instance");
  assert.equal(env.hydrationReady(), 0);
});

test("loader falls back to verified bytes when streaming compilation fails", async () => {
  const env = makeEnvironment({ deferArrayBuffer: true, streamingFailure: true });
  const loadPromise = env.runtime.loader.load(env.reference);
  await flushAsyncWork();
  assert.equal(env.streamingCalls(), 1);
  assert.equal(env.bytesInstantiateCalls(), 0, "fallback must wait for hash verification");
  env.resolveArrayBuffer();
  await loadPromise;
  assert.equal(env.bytesInstantiateCalls(), 1);
  assert.equal(env.runCalls(), 1);
});

test("loader does not fall back to unverified bytes when streaming fails and the hash mismatches", async () => {
  const env = makeEnvironment({ streamingFailure: true });
  env.reference.hash = "0000000000000000";
  await assert.rejects(env.runtime.loader.load(env.reference), /asset hash mismatch/);
  assert.equal(env.bytesInstantiateCalls(), 0);
  assert.equal(env.runCalls(), 0);
});

test("loader instantiates verified bytes when compileStreaming is unavailable", async () => {
  const env = makeEnvironment({ noStreaming: true });
  await env.runtime.loader.load(env.reference);
  assert.equal(env.streamingCalls(), 0);
  assert.equal(env.bytesInstantiateCalls(), 1);
  assert.equal(env.runCalls(), 1);
});

test("loader propagates errors from an already compiled module", async () => {
  const error = new Error("test instantiation error");
  const env = makeEnvironment({ moduleError: error });
  await assert.rejects(env.runtime.loader.load(env.reference), error);
  assert.equal(env.moduleInstantiateCalls(), 1);
  assert.equal(env.bytesInstantiateCalls(), 0);
});

test("loadAOTIsland verifies responses without clone support", async () => {
  const env = makeEnvironment({ noClone: true });
  const result = await env.runtime.loader.loadAOTIsland("/island.wasm", {}, env.reference.hash);
  assert.ok(result.instance);
  assert.equal(env.streamingCalls(), 0);
  assert.equal(env.bytesInstantiateCalls(), 1);
});

test("loadAOTIsland starts streaming concurrently with hash verification and caches only the verified module", async () => {
  const env = makeEnvironment({ deferArrayBuffer: true });
  const loadPromise = env.runtime.loader.loadAOTIsland("/island.wasm", {}, env.reference.hash);
  await flushAsyncWork();
  assert.equal(env.streamingCalls(), 1, "compileStreaming must start before the hash read resolves");
  assert.equal(env.moduleInstantiateCalls(), 0, "instantiation must wait for hash verification");
  env.resolveArrayBuffer();
  const result = await loadPromise;
  assert.ok(result && result.instance, "expected the verified instance to be returned");
  assert.ok(result.module, "expected the verified module to be returned");
  const cached = await env.runtime.loader.loadAOTIsland("/island.wasm", {}, env.reference.hash);
  assert.ok(cached && cached.instance, "expected the cached verified module to be reused");
  assert.equal(cached.module, result.module);
  assert.equal(env.moduleInstantiateCalls(), 2);
  assert.equal(env.streamingCalls(), 1, "a cached verified module must not stream again");
});

test("loadAOTIsland rejects a bad hash before returning or caching the module", async () => {
  const env = makeEnvironment({});
  await assert.rejects(env.runtime.loader.loadAOTIsland("/bad-island.wasm", {}, "0000000000000000"), /asset hash mismatch/);
  assert.equal(env.streamingCalls(), 1);
  const streamingBeforeRetry = env.streamingCalls();
  // If the unverified module had been cached, this retry would be served
  // from the cache and succeed without streaming or verifying again.
  await assert.rejects(env.runtime.loader.loadAOTIsland("/bad-island.wasm", {}, "0000000000000000"), /asset hash mismatch/);
  assert.equal(env.streamingCalls(), streamingBeforeRetry + 1, "a rejected island must not be cached");
  assert.equal(env.moduleInstantiateCalls(), 0);
  const result = await env.runtime.loader.loadAOTIsland("/bad-island.wasm", {}, env.reference.hash);
  assert.ok(result && result.instance, "a correct hash must still load the island");
});

test("loadAOTIsland falls back to verified bytes when streaming compilation fails", async () => {
  const env = makeEnvironment({ streamingFailure: true });
  const result = await env.runtime.loader.loadAOTIsland("/fallback-island.wasm", {}, env.reference.hash);
  assert.ok(result && result.instance);
  assert.equal(env.bytesInstantiateCalls(), 1);
});

test("loadAOTIsland does not fall back to unverified bytes when streaming fails and the hash mismatches", async () => {
  const env = makeEnvironment({ streamingFailure: true });
  await assert.rejects(env.runtime.loader.loadAOTIsland("/bad-fallback-island.wasm", {}, "0000000000000000"), /asset hash mismatch/);
  assert.equal(env.bytesInstantiateCalls(), 0);
});

test("loader rejects variant drift without releasing hydration", async () => {
  const env = makeEnvironment({ handshake: { variant: "core", featureMask: 17 } });
  await assert.rejects(env.runtime.loader.load(env.reference), /variant does not match/);
  assert.equal(env.hydrationReady(), 0);
});

test("loader rejects a feature mask that contradicts its variant", async () => {
  const env = makeEnvironment({ handshake: { featureMask: 1 } });
  await assert.rejects(env.runtime.loader.load(env.reference), /feature mask does not match/);
  assert.equal(env.hydrationReady(), 0);
});

test("loader validates the manifest reference before running the runtime", async () => {
  for (const [field, value, error] of [
    ["featureMask", 1, /runtime reference feature mask/],
    ["manifestHash", "stale", /runtime manifest identity/],
  ] as const) {
    const env = makeEnvironment();
    env.reference[field] = value;
    await assert.rejects(env.runtime.loader.load(env.reference), error);
    assert.equal(env.runCalls(), 0);
    assert.equal(env.hydrationReady(), 0);
  }
});

test("loader rejects stale manifest identity", async () => {
  const env = makeEnvironment({ handshake: { manifestHash: "stale" } });
  await assert.rejects(env.runtime.loader.load(env.reference), /manifest identity mismatch/);
  assert.equal(env.hydrationReady(), 0);
});

test("loader rejects a runtime predating typed map indexes", async () => {
  const env = makeEnvironment({ handshake: { abiVersion: 4 } });
  await assert.rejects(env.runtime.loader.load(env.reference), /runtime ABI version mismatch/);
  assert.equal(env.hydrationReady(), 0);
});

test("loader rejects runtime exit and missing readiness", async () => {
  const thrown = makeEnvironment({ runThrow: new Error("synchronous runtime trap") });
  const previousReady = thrown.window.__gosx_runtime_ready;
  await assert.rejects(thrown.runtime.loader.load(thrown.reference), /synchronous runtime trap/);
  assert.equal(thrown.window.__gosx_runtime_ready, previousReady);
  assert.equal(thrown.hydrationReady(), 0);

  const exited = makeEnvironment({ runFailure: new Error("runtime trap") });
  await assert.rejects(exited.runtime.loader.load(exited.reference), /runtime trap/);
  assert.equal(exited.hydrationReady(), 0);

  const stalled = makeEnvironment({ skipReady: true });
  await assert.rejects(stalled.runtime.loader.load(stalled.reference), /did not signal readiness/);
  assert.equal(stalled.hydrationReady(), 0);
});

test("loader hangs the runtime's exports on the batch function once the handshake holds", async () => {
  const exports = { gosx_batch_apply: function() { return 0; } };
  const batch: BatchFunction = function() { return null; };
  const env = makeEnvironment({ exports: exports, batchFunction: batch });
  assert.equal(batch.exports, undefined);
  await env.runtime.loader.load(env.reference);
  assert.equal(env.window.__gosx_set_input_batch, batch);
  assert.equal(batch.exports, exports, "the engine context sends signal batches through these");

  // A runtime that fails the handshake is not used, so its exports are not published.
  const refused: BatchFunction = function() { return null; };
  const bad = makeEnvironment({ exports: exports, batchFunction: refused, handshake: { manifestHash: "stale" } });
  await assert.rejects(bad.runtime.loader.load(bad.reference), /manifest identity mismatch/);
  assert.equal(refused.exports, undefined);
});

test("loader runs a runtime that has no batch function or no exports", async () => {
  const noFunction = makeEnvironment({ exports: {} });
  await noFunction.runtime.loader.load(noFunction.reference);
  assert.equal(noFunction.window.__gosx_set_input_batch, undefined);

  const batch: BatchFunction = function() { return null; };
  const noExports = makeEnvironment({ batchFunction: batch });
  await noExports.runtime.loader.load(noExports.reference);
  assert.equal(batch.exports, undefined);
});

test("concurrent islands share verification and compilation but receive distinct instances", async () => {
  const env = makeEnvironment({ deferArrayBuffer: true });
  const loader = env.runtime.loader;
  const one = loader.loadAOTIsland("/shared.wasm", {}, env.reference.hash);
  const two = loader.loadAOTIsland("/shared.wasm", {}, env.reference.hash.toUpperCase());
  await flushAsyncWork();
  assert.equal(env.streamingCalls(), 1);
  assert.equal(env.moduleInstantiateCalls(), 0);
  env.resolveArrayBuffer();
  const [a, b] = await Promise.all([one, two]);
  assert.equal(a.module, b.module);
  assert.notEqual(a.instance, b.instance);
  assert.equal(env.moduleInstantiateCalls(), 2);
});

test("the verified module cache evicts the least recently used artifact", async () => {
  const env = makeEnvironment({});
  const load = (i: number) => env.runtime.loader.loadAOTIsland("/v" + i + ".wasm", {}, env.reference.hash);
  const first = await load(0);
  for (let i = 1; i < 32; i++) await load(i);
  await load(0);
  await load(32);
  assert.equal((await load(0)).module, first.module);
  assert.equal(env.streamingCalls(), 33);
  await load(1);
  assert.equal(env.streamingCalls(), 34);
});
