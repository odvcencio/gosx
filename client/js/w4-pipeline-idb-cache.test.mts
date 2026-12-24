import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ROOT = path.join(__dirname, "../..");

function loadTypeScript() {
  const localPath = path.join(ROOT, "client/runtime/node_modules/typescript");
  if (fs.existsSync(localPath)) return require(localPath);
  return require("typescript");
}

const ts = loadTypeScript();

function transpilePipelineCache() {
  const src = fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/pipeline-idb-cache.ts"), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function loadPipelineIDBCacheContext(opts: { noWebCrypto?: boolean; indexedDB?: object } = {}) {
  const js = transpilePipelineCache();
  const sandbox: Context = {
    console,
    Math,
    JSON,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Date,
    Promise,
    Error,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Uint8Array,
    Uint32Array,
    DataView,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    crypto: opts.noWebCrypto ? undefined : globalThis.crypto,
    indexedDB: opts.indexedDB,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(js, ctx, { filename: "pipeline-idb-cache.ts" });
  return sandbox;
}

type MockHandler = ((event: { target: object; oldVersion?: number; newVersion?: number }) => void) | null;
interface MockRequest {
  result: unknown; error: Error | null;
  onsuccess: MockHandler; onerror: MockHandler; onupgradeneeded: MockHandler; onblocked: MockHandler;
}
interface MockTransaction {
  error: Error | null; oncomplete: MockHandler; onerror: MockHandler; onabort: MockHandler;
  objectStore(name: string): object;
}

function makeMockIndexedDB(opts: { failOpen?: boolean; quotaTriggers?: number } = {}) {
  const databases = new Map();
  let failOpen = Boolean(opts.failOpen);
  let quotaTriggersRemaining = opts.quotaTriggers || 0;

  function makeRequest(): MockRequest {
    return {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
  }

  function scheduleSuccess(req: MockRequest, result: unknown) {
    queueMicrotask(() => {
      req.result = result;
      if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
    });
  }

  function scheduleError(req: MockRequest, err: Error) {
    queueMicrotask(() => {
      req.error = err;
      if (typeof req.onerror === "function") req.onerror({ target: req });
    });
  }

  const factory = {
    _databases: databases,
    setFailOpen(v: boolean) {
      failOpen = Boolean(v);
    },
    setQuotaTriggers(n: number) {
      quotaTriggersRemaining = n;
    },
    open(name: string, version = 1) {
      const req = makeRequest();
      queueMicrotask(() => {
        if (failOpen) {
          req.error = new Error("Mock IDB open blocked");
          if (typeof req.onerror === "function") req.onerror({ target: req });
          return;
        }
        let dbState = databases.get(name);
        const oldVersion = dbState ? dbState.version : 0;
        if (!dbState) {
          dbState = { version, stores: new Map() };
          databases.set(name, dbState);
        }

        const dbHandle = {
          name,
          version,
          onversionchange: null,
          objectStoreNames: {
            contains(storeName: string) {
              return dbState.stores.has(storeName);
            },
          },
          createObjectStore(storeName: string, storeOpts: IDBObjectStoreParameters = {}) {
            const storeState = {
              keyPath: storeOpts.keyPath || "key",
              rows: new Map(),
              indexes: new Map(),
            };
            dbState.stores.set(storeName, storeState);
            return {
              createIndex(indexName: string, keyPath: string, indexOpts?: IDBIndexParameters) {
                storeState.indexes.set(indexName, { keyPath, indexOpts });
              },
            };
          },
          deleteObjectStore(storeName: string) {
            dbState.stores.delete(storeName);
          },
          transaction(storeName: string, _mode?: IDBTransactionMode) {
            const tx: MockTransaction = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(requestedName: string) {
                const storeState = dbState.stores.get(requestedName || storeName);
                if (!storeState) throw new Error(`Missing object store ${requestedName}`);
                return {
                  get(key: IDBValidKey) {
                    const r = makeRequest();
                    const row = storeState.rows.get(key);
                    scheduleSuccess(r, row ? structuredClone(row) : undefined);
                    return r;
                  },
                  getAll() {
                    const r = makeRequest();
                    scheduleSuccess(r, Array.from(storeState.rows.values()).map((row) => structuredClone(row)));
                    return r;
                  },
                  put(val: Record<string, IDBValidKey>) {
                    const r = makeRequest();
                    if (quotaTriggersRemaining > 0) {
                      quotaTriggersRemaining -= 1;
                      const err = new Error("Quota exceeded");
                      err.name = "QuotaExceededError";
                      tx.error = err;
                      scheduleError(r, err);
                      queueMicrotask(() => {
                        if (typeof tx.onerror === "function") tx.onerror({ target: tx });
                      });
                      return r;
                    }
                    const cloned = structuredClone(val);
                    storeState.rows.set(cloned[storeState.keyPath], cloned);
                    scheduleSuccess(r, cloned[storeState.keyPath]);
                    return r;
                  },
                  delete(key: IDBValidKey) {
                    const r = makeRequest();
                    storeState.rows.delete(key);
                    scheduleSuccess(r, undefined);
                    return r;
                  },
                  clear() {
                    const r = makeRequest();
                    storeState.rows.clear();
                    scheduleSuccess(r, undefined);
                    return r;
                  },
                };
              },
            };
            setTimeout(() => {
              if (!tx.error && typeof tx.oncomplete === "function") tx.oncomplete({ target: tx });
            }, 0);
            return tx;
          },
          close() {},
        };

        if (version > oldVersion) {
          dbState.version = version;
          req.result = dbHandle;
          if (typeof req.onupgradeneeded === "function") {
            req.onupgradeneeded({ target: req, oldVersion, newVersion: version });
          }
        }
        req.result = dbHandle;
        if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
      });
      return req;
    },
  };
  return factory;
}

test("SHA-256 pipeline keys match Node crypto with and without WebCrypto", async () => {
  const withCrypto = loadPipelineIDBCacheContext({ noWebCrypto: false });
  const withoutCrypto = loadPipelineIDBCacheContext({ noWebCrypto: true });

  const apiA = withCrypto.__gosx_scene3d_pipeline_idb_cache_api;
  const apiB = withoutCrypto.__gosx_scene3d_pipeline_idb_cache_api;
  assert.equal(apiA.schemaVersion, 2);
  assert.equal(apiB.schemaVersion, 2);

  const sample = "fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }";
  const want = crypto.createHash("sha256").update(sample, "utf8").digest("hex");
  assert.equal(await apiA.sha256Hex(sample), want);
  assert.equal(await apiB.sha256Hex(sample), want);

  // Canonicalization is invariant to object key insertion order.
  const k1 = await apiA.computePipelineKey({
    kind: "render-pipeline",
    wgsl: sample,
    adapterTag: "vulkan-linux",
    descriptor: { label: "pbr", primitive: { cullMode: "back", topology: "triangle-list" } },
  });
  const k2 = await apiB.computePipelineKey({
    kind: "render-pipeline",
    wgsl: sample,
    adapterTag: "vulkan-linux",
    descriptor: { primitive: { topology: "triangle-list", cullMode: "back" }, label: "pbr" },
  });
  assert.equal(k1, k2);
  assert.match(k1, /^[0-9a-f]{64}$/);

  // Different schemaVersion or descriptor produces a distinct key.
  const k3 = await apiA.computePipelineKey({
    kind: "render-pipeline",
    wgsl: sample,
    adapterTag: "vulkan-linux",
    schemaVersion: 3,
    descriptor: { label: "pbr", primitive: { cullMode: "back", topology: "triangle-list" } },
  });
  assert.notEqual(k1, k3);
});

test("Graceful in-memory fallback when IndexedDB is absent or blocked", async () => {
  const absentCtx = loadPipelineIDBCacheContext({ indexedDB: undefined });
  const apiAbsent = absentCtx.__gosx_scene3d_pipeline_idb_cache_api;
  const cache = apiAbsent.createCache({ maxEntries: 4 });
  assert.equal(await cache.backend(), "memory");

  const rec = await cache.set({
    kind: "wgsl",
    label: "tri-shader",
    wgsl: "@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }",
  });
  const got = await cache.get(rec.key);
  assert.ok(got);
  assert.equal(got.label, "tri-shader");
  assert.equal(got.hitCount, 1);

  const st = await cache.stats();
  assert.equal(st.backend, "memory");
  assert.equal(st.entries, 1);
  assert.equal(st.hits, 1);
  assert.equal(st.writes, 1);

  // Also handles IndexedDB.open errors gracefully without throwing.
  const failingIDB = makeMockIndexedDB({ failOpen: true });
  const blockedCtx = loadPipelineIDBCacheContext({ indexedDB: failingIDB });
  const blockedCache = blockedCtx.__gosx_scene3d_pipeline_idb_cache_api.createCache();
  assert.equal(await blockedCache.backend(), "memory");
  await blockedCache.set({ kind: "wgsl", wgsl: "fn a() {}" });
  assert.equal((await blockedCache.entries()).length, 1);
});

test("IndexedDB persistence, schemaVersion upgrade clearing, and LRU quota pruning", async () => {
  const mockIDB = makeMockIndexedDB();
  const ctx = loadPipelineIDBCacheContext({ indexedDB: mockIDB });
  const api = ctx.__gosx_scene3d_pipeline_idb_cache_api;

  let tick = 1000;
  const cache = api.createCache({
    dbName: "test-pipelines",
    schemaVersion: 1,
    maxEntries: 3,
    maxBytes: 1024 * 1024,
    indexedDBFactory: mockIDB,
    now: () => (tick += 10),
  });
  assert.equal(await cache.backend(), "indexeddb");

  const r1 = await cache.set({ kind: "wgsl", label: "p1", wgsl: "fn p1() {}" });
  const r2 = await cache.set({ kind: "wgsl", label: "p2", wgsl: "fn p2() {}" });
  const r3 = await cache.set({ kind: "wgsl", label: "p3", wgsl: "fn p3() {}" });

  // Touch r1 so r2 becomes the least-recently-used entry.
  const touched = await cache.get(r1.key);
  assert.ok(touched);

  // Inserting r4 triggers LRU eviction of r2 (keeping r1, r3, r4).
  const r4 = await cache.set({ kind: "wgsl", label: "p4", wgsl: "fn p4() {}" });
  assert.equal(await cache.get(r2.key), null);
  assert.ok(await cache.get(r1.key));
  assert.ok(await cache.get(r3.key));
  assert.ok(await cache.get(r4.key));

  const st = await cache.stats();
  assert.equal(st.entries, 3);
  assert.equal(st.evictions, 1);
  cache.close();

  // Reopening with schemaVersion 2 clears v1 records cleanly.
  const v2Cache = api.createCache({
    dbName: "test-pipelines",
    schemaVersion: 2,
    indexedDBFactory: mockIDB,
  });
  assert.equal(v2Cache.schemaVersion, 2);
  assert.equal((await v2Cache.entries()).length, 0);
  v2Cache.close();
});

test("Byte-budget LRU pruning and QuotaExceededError recovery", async () => {
  const mockIDB = makeMockIndexedDB();
  const ctx = loadPipelineIDBCacheContext({ indexedDB: mockIDB });
  const api = ctx.__gosx_scene3d_pipeline_idb_cache_api;

  const cache = api.createCache({
    dbName: "test-quota",
    maxEntries: 100,
    maxBytes: 500,
    indexedDBFactory: mockIDB,
  });

  const payload = "x".repeat(120);
  await cache.set({ kind: "wgsl", label: "a", wgsl: payload + "1" });
  await cache.set({ kind: "wgsl", label: "b", wgsl: payload + "2" });
  await cache.set({ kind: "wgsl", label: "c", wgsl: payload + "3" });

  const st = await cache.stats();
  assert.ok(st.totalBytes <= 500, `expected totalBytes <= 500, got ${st.totalBytes}`);
  assert.ok(st.evictions >= 1);

  // Simulate transient QuotaExceededError on write -> prunes and retries once cleanly.
  mockIDB.setQuotaTriggers(1);
  const saved = await cache.set({ kind: "wgsl", label: "after-quota", wgsl: "fn ok() {}" });
  assert.equal(saved.label, "after-quota");
  cache.close();
});

test("warmShaderModule and warmRenderPipeline track SHA-256 keys across calls", async () => {
  const mockIDB = makeMockIndexedDB();
  const ctx = loadPipelineIDBCacheContext({ indexedDB: mockIDB });
  const api = ctx.__gosx_scene3d_pipeline_idb_cache_api;

  const cache = api.createCache({ indexedDBFactory: mockIDB });
  let shaderCalls = 0;
  let pipelineAsyncCalls = 0;
  const mockDevice = {
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      shaderCalls += 1;
      return { id: shaderCalls, label: desc.label };
    },
    async createRenderPipelineAsync(desc: GPURenderPipelineDescriptor) {
      pipelineAsyncCalls += 1;
      return { id: pipelineAsyncCalls, label: desc.label };
    },
  };

  const vsRes = await cache.warmShaderModule(mockDevice, {
    label: "pbr-vs",
    code: "@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }",
  }, "metal-darwin");
  const vsResRepeat = await cache.warmShaderModule(mockDevice, {
    label: "pbr-vs",
    code: "@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }",
  }, "metal-darwin");
  assert.equal(vsRes.key, vsResRepeat.key);
  assert.equal(vsRes.cacheHit, false);
  assert.equal(vsResRepeat.cacheHit, true);
  assert.equal(shaderCalls, 1);

  const fsRes = await cache.warmShaderModule(mockDevice, {
    label: "pbr-fs",
    code: "@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
  }, "metal-darwin");

  const pipeDesc = {
    label: "pbr-opaque",
    vertex: { module: vsRes.module, entryPoint: "vs" },
    fragment: { module: fsRes.module, entryPoint: "fs", targets: [{ format: "bgra8unorm" }] },
    primitive: { topology: "triangle-list", cullMode: "back" },
  };
  const p1 = await cache.warmRenderPipeline(mockDevice, pipeDesc, { adapterTag: "metal-darwin" });
  const p2 = await cache.warmRenderPipeline(mockDevice, pipeDesc, { adapterTag: "metal-darwin" });
  assert.equal(p1.key, p2.key);
  assert.equal(p1.cacheHit, false);
  assert.equal(p2.cacheHit, true);
  assert.equal(pipelineAsyncCalls, 1);
  cache.close();
});
