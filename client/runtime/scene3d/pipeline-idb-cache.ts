// pipeline-idb-cache.ts — IndexedDB cache for WGSL sources, GPUShaderModule,
// and GPURenderPipeline descriptor keys with SHA-256 content addressing,
// schema versioning, LRU quota pruning, and graceful in-memory fallback.
// Exposed via window.__gosx_scene3d_pipeline_idb_cache_api.
//
// The chunk loads before the renderer exists, so it can watch the device and
// context prototypes: it remembers what the renderer creates, stores that after
// the scene settles, and compiles the stored set in the background on the next
// visit.

type PipelineCacheEntryKind = "wgsl" | "shader-module" | "render-pipeline" | "compute-pipeline";

interface PipelineCacheKeyInput {
  kind: PipelineCacheEntryKind;
  wgsl?: string;
  descriptor?: unknown;
  adapterTag?: string;
  schemaVersion?: number;
}

interface PipelineCacheWriteInput {
  key?: string;
  kind: PipelineCacheEntryKind;
  label?: string;
  wgsl?: string;
  descriptor?: unknown;
  shaderHash?: string;
  adapterTag?: string;
}

interface PipelineCacheRecord {
  key: string;
  schemaVersion: number;
  kind: PipelineCacheEntryKind;
  label: string;
  wgsl: string;
  descriptorJson: string;
  shaderHash: string;
  adapterTag: string;
  byteSize: number;
  createdAt: number;
  lastUsedAt: number;
  hitCount: number;
}

interface PipelineLRUPruneResult {
  evicted: number;
  remaining: number;
  totalBytes: number;
}

interface PipelineCacheStats {
  schemaVersion: number;
  backend: "indexeddb" | "memory";
  entries: number;
  totalBytes: number;
  maxEntries: number;
  maxBytes: number;
  hits: number;
  misses: number;
  manifestHits: number;
  manifestMisses: number;
  writes: number;
  evictions: number;
}

interface PipelineIDBCacheOptions {
  dbName?: string;
  storeName?: string;
  schemaVersion?: number;
  maxEntries?: number;
  maxBytes?: number;
  indexedDBFactory?: IDBFactory | null;
  now?: () => number;
}

interface PipelineShaderModuleDesc {
  label?: string;
  code: string;
  sourceMap?: unknown;
  compilationHints?: unknown;
}

interface PipelineWarmShaderResult {
  key: string;
  cacheHit: boolean;
  module: unknown;
}

interface PipelineWarmRenderResult {
  key: string;
  cacheHit: boolean;
  pipeline: unknown;
}

interface PipelineWarmRenderOptions {
  async?: boolean;
  adapterTag?: string;
  owner?: object;
  wgslSources?: { vertex?: string; fragment?: string };
}

interface PipelineWarmupManifestEntry {
  kind: PipelineCacheEntryKind;
  label: string;
  wgsl: string;
  wgslSources?: { vertex?: string; fragment?: string; compute?: string };
  descriptor: unknown;
  adapterTag?: string;
}

interface PipelineManifestCallOptions {
  async?: boolean;
  adapterTag?: string;
  owner?: object;
  cache?: PipelineIDBCache;
  indexedDBFactory?: IDBFactory | null;
}

interface PipelineManifestPrewarmOptions extends PipelineManifestCallOptions {
  key?: string;
}

interface PipelineRecordManifestResult {
  key: string;
  manifestKey: string;
  recorded: number;
  persisted: boolean;
  backend: "indexeddb" | "memory" | "noop";
  entryKeys: string[];
}

interface PipelineWarmFromCacheResult {
  key: string;
  found: boolean;
  cacheHit: boolean;
  manifestHit: boolean;
  manifestMiss: boolean;
  warmed: number;
  pipelines: unknown[];
  modules: unknown[];
  backend: "indexeddb" | "memory" | "noop";
  errors: string[];
}

interface PipelineIDBCache {
  readonly schemaVersion: number;
  backend: () => Promise<"indexeddb" | "memory">;
  get: (key: string) => Promise<PipelineCacheRecord | null>;
  set: (input: PipelineCacheWriteInput) => Promise<PipelineCacheRecord>;
  delete: (key: string) => Promise<boolean>;
  clear: () => Promise<void>;
  entries: () => Promise<PipelineCacheRecord[]>;
  pruneLRU: (targetMaxEntries?: number, targetMaxBytes?: number) => Promise<PipelineLRUPruneResult>;
  stats: () => Promise<PipelineCacheStats>;
  warmShaderModule: (device: any, desc: PipelineShaderModuleDesc, adapterTag?: string, owner?: object) => Promise<PipelineWarmShaderResult>;
  warmRenderPipeline: (device: any, desc: any, opts?: PipelineWarmRenderOptions) => Promise<PipelineWarmRenderResult>;
  recordPipelines: (key: string, descriptors: any[], opts?: PipelineManifestCallOptions) => Promise<PipelineRecordManifestResult>;
  prewarmKey: (key: string | undefined, descriptors: readonly unknown[], adapterTag?: string) => Promise<string>;
  recordPrewarmManifest: (descriptors: readonly unknown[], opts?: PipelineManifestPrewarmOptions) => Promise<PipelineRecordManifestResult>;
  warmFromCache: (device: any, key: string, opts?: PipelineManifestCallOptions) => Promise<PipelineWarmFromCacheResult>;
  disposeOwner: (ownerOrDevice: object) => void;
  close: (ownerOrDevice?: object) => void;
}

(function () {
  const PIPELINE_IDB_SCHEMA_VERSION = 2;
  const PIPELINE_MANIFEST_VERSION = 1;
  const DEFAULT_DB_NAME = "gosx-scene3d-pipeline-cache";
  const DEFAULT_STORE_NAME = "pipelines";
  const DEFAULT_MAX_ENTRIES = 256;
  const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

  const moduleSourceMeta = new WeakMap<object, { key: string; code: string; label: string }>();

  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  const sharedTextEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

  function utf8Encode(text: string): Uint8Array {
    if (sharedTextEncoder) {
      return sharedTextEncoder.encode(text);
    }
    const out: number[] = [];
    for (let i = 0; i < text.length; i++) {
      let c = text.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(++i);
        c = 0x10000 + (((c & 0x3ff) << 10) | (next & 0x3ff));
        out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function rotr32(v: number, bits: number): number {
    return (v >>> bits) | (v << (32 - bits));
  }

  function sha256FallbackHex(bytes: Uint8Array): string {
    const h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    const w = new Uint32Array(64);
    for (let offset = 0; offset < paddedLen; offset += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = view.getUint32(offset + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const s0 = rotr32(w[i - 15]!, 7) ^ rotr32(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
        const s1 = rotr32(w[i - 2]!, 17) ^ rotr32(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
        w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
      }
      let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!;
      let e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
      for (let i = 0; i < 64; i++) {
        const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (hh + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
        const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (s0 + maj) >>> 0;
        hh = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }
      h[0] = (h[0]! + a) >>> 0;
      h[1] = (h[1]! + b) >>> 0;
      h[2] = (h[2]! + c) >>> 0;
      h[3] = (h[3]! + d) >>> 0;
      h[4] = (h[4]! + e) >>> 0;
      h[5] = (h[5]! + f) >>> 0;
      h[6] = (h[6]! + g) >>> 0;
      h[7] = (h[7]! + hh) >>> 0;
    }

    let hex = "";
    for (let i = 0; i < 8; i++) {
      hex += h[i]!.toString(16).padStart(8, "0");
    }
    return hex;
  }

  async function sha256Hex(text: string): Promise<string> {
    const bytes = utf8Encode(text);
    const subtle = typeof globalThis !== "undefined" && globalThis.crypto ? globalThis.crypto.subtle : undefined;
    if (subtle && typeof subtle.digest === "function") {
      try {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const digest = await subtle.digest("SHA-256", copy.buffer);
        const arr = new Uint8Array(digest);
        let hex = "";
        for (let i = 0; i < arr.length; i++) {
          hex += arr[i]!.toString(16).padStart(2, "0");
        }
        return hex;
      } catch (_err) {
        // Fall back to deterministic JS SHA-256 when WebCrypto rejects in restricted contexts.
      }
    }
    return sha256FallbackHex(bytes);
  }

  const bindGroupLayoutDescriptors = new WeakMap<object, GPUBindGroupLayoutDescriptor>();
  const pipelineLayoutDescriptors = new WeakMap<object, { bindGroupLayouts: (GPUBindGroupLayoutDescriptor | null)[] }>();

  function rememberBindGroupLayout(layout: GPUBindGroupLayout, descriptor: GPUBindGroupLayoutDescriptor): void {
    bindGroupLayoutDescriptors.set(layout, JSON.parse(canonicalizeDescriptor(descriptor)));
  }

  function rememberPipelineLayout(layout: GPUPipelineLayout, groups: (GPUBindGroupLayout | null)[]): void {
    const entries = groups.map(group => group === null ? null : bindGroupLayoutDescriptors.get(group));
    if (entries.every(entry => entry !== undefined)) {
      pipelineLayoutDescriptors.set(layout, { bindGroupLayouts: entries as (GPUBindGroupLayoutDescriptor | null)[] });
    }
  }

  function createCachedBindGroupLayout(device: GPUDevice, descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout {
    const snapshot = { ...descriptor, entries: Array.from(descriptor.entries) };
    const layout = device.createBindGroupLayout(snapshot);
    rememberBindGroupLayout(layout, snapshot);
    return layout;
  }

  function createCachedPipelineLayout(device: GPUDevice, descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout {
    const layouts = Array.from(descriptor.bindGroupLayouts);
    const layout = device.createPipelineLayout({ ...descriptor, bindGroupLayouts: layouts });
    rememberPipelineLayout(layout, layouts);
    return layout;
  }

  function serializablePipelineDescriptor(desc: any): any {
    if (desc?.layout === undefined || desc.layout === "auto") return desc;
    const stored = pipelineLayoutDescriptors.get(desc.layout) || desc.layout?.__gosxPipelineLayout;
    return stored?.bindGroupLayouts ? { ...desc, layout: { __gosxPipelineLayout: stored } } : null;
  }

  function replayPipelineLayout(device: GPUDevice, layout: any): GPUPipelineLayout | "auto" {
    if (layout === undefined || layout === "auto") return "auto";
    const groups = layout?.__gosxPipelineLayout?.bindGroupLayouts;
    if (!Array.isArray(groups)) throw new Error("Missing pipeline layout descriptor");
    return createCachedPipelineLayout(device, {
      bindGroupLayouts: groups.map(group => group === null ? null : createCachedBindGroupLayout(device, group)),
    });
  }

  function normalizeForKey(value: unknown, seen: WeakSet<object>): unknown {
    if (value === null || value === undefined) return null;
    const t = typeof value;
    if (t === "boolean" || t === "string") return value;
    if (t === "number") {
      if (!Number.isFinite(value)) return String(value);
      return Object.is(value, -0) ? 0 : value;
    }
    if (t === "bigint") return String(value);
    if (t === "function") return undefined;
    if (t !== "object") return String(value);

    const obj = value as object;
    const trackedModule = moduleSourceMeta.get(obj);
    if (trackedModule) {
      return {
        __gosxShaderModuleKey: trackedModule.key,
        label: trackedModule.label,
      };
    }

    if (ArrayBuffer.isView(obj)) {
      const view = obj as ArrayBufferView;
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      const arr: number[] = [];
      for (let i = 0; i < bytes.length; i++) arr.push(bytes[i]!);
      return arr;
    }

    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (let i = 0; i < obj.length; i++) {
        out.push(normalizeForKey(obj[i], seen));
      }
      return out;
    }

    if (seen.has(obj)) return "[circular]";
    seen.add(obj);

    const rec = obj as Record<string, unknown>;

    const keys = Object.keys(rec).sort();
    const sorted: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const val = rec[k];
      if (val === undefined || typeof val === "function") continue;
      sorted[k] = normalizeForKey(val, seen);
    }
    seen.delete(obj);
    return sorted;
  }

  function canonicalizeDescriptor(input: unknown): string {
    return JSON.stringify(normalizeForKey(input, new WeakSet<object>()));
  }

  async function computePipelineKey(input: PipelineCacheKeyInput): Promise<string> {
    const schemaVersion = typeof input.schemaVersion === "number" && input.schemaVersion > 0
      ? Math.floor(input.schemaVersion)
      : PIPELINE_IDB_SCHEMA_VERSION;
    const descriptor = input.kind === "render-pipeline" || input.kind === "compute-pipeline"
      ? serializablePipelineDescriptor(input.descriptor) : input.descriptor;
    if (descriptor === null && input.descriptor != null) throw new Error("Missing pipeline layout descriptor");
    const payload = canonicalizeDescriptor({
      schemaVersion,
      kind: input.kind,
      adapterTag: input.adapterTag || "",
      wgsl: input.wgsl || "",
      descriptor: descriptor ?? null,
    });
    return sha256Hex(payload);
  }

  async function pipelineManifestPrewarmKey(
    key: string | undefined,
    descriptors: readonly unknown[],
    adapterTag?: string
  ): Promise<string> {
    const explicitKey = typeof key === "string" ? key.trim() : "";
    if (explicitKey) return explicitKey;
    const signature = canonicalizeDescriptor({
      schemaVersion: PIPELINE_IDB_SCHEMA_VERSION,
      manifestVersion: PIPELINE_MANIFEST_VERSION,
      adapterTag: adapterTag || "",
      descriptors,
    });
    return "gosx-scene3d-" + await sha256Hex(signature);
  }

  function computeRecordByteSize(record: {
    key: string;
    kind: string;
    label: string;
    wgsl: string;
    descriptorJson: string;
    shaderHash: string;
    adapterTag: string;
  }): number {
    const total =
      utf8Encode(record.key).byteLength +
      utf8Encode(record.kind).byteLength +
      utf8Encode(record.label).byteLength +
      utf8Encode(record.wgsl).byteLength +
      utf8Encode(record.descriptorJson).byteLength +
      utf8Encode(record.shaderHash).byteLength +
      utf8Encode(record.adapterTag).byteLength +
      64;
    return total;
  }

  function idbReqToPromise<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB request failed"));
    });
  }

  function idbTxDone(tx: IDBTransaction): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    });
  }

  function isQuotaError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const name = String((err as { name?: unknown }).name || "");
    const msg = String((err as { message?: unknown }).message || "");
    return name === "QuotaExceededError" || /quota/i.test(msg);
  }

  function createCache(options?: PipelineIDBCacheOptions): PipelineIDBCache {
    const opts = options || {};
    const dbName = opts.dbName && opts.dbName.trim() ? opts.dbName.trim() : DEFAULT_DB_NAME;
    const storeName = opts.storeName && opts.storeName.trim() ? opts.storeName.trim() : DEFAULT_STORE_NAME;
    const schemaVersion = typeof opts.schemaVersion === "number" && opts.schemaVersion > 0
      ? Math.floor(opts.schemaVersion)
      : PIPELINE_IDB_SCHEMA_VERSION;
    const maxEntries = typeof opts.maxEntries === "number" && opts.maxEntries > 0
      ? Math.floor(opts.maxEntries)
      : DEFAULT_MAX_ENTRIES;
    const maxBytes = typeof opts.maxBytes === "number" && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_BYTES;
    const nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
    const idbFactory: IDBFactory | null = opts.indexedDBFactory !== undefined
      ? opts.indexedDBFactory
      : (typeof indexedDB !== "undefined" ? indexedDB : null);

    const memoryStore = new Map<string, PipelineCacheRecord>();
    const liveModulesByOwner = new WeakMap<object, Map<string, unknown>>();
    const livePipelinesByOwner = new WeakMap<object, Map<string, unknown>>();
    const trackedLiveOwners = new Set<WeakRef<object>>();
    const ownerGenerations = new WeakMap<object, object>();

    function ownerIsCurrent(owner: object): () => boolean {
      let generation = ownerGenerations.get(owner);
      if (!generation) ownerGenerations.set(owner, generation = {});
      return () => !closed && ownerGenerations.get(owner) === generation;
    }

    function resolveOwnerKey(ownerOrCtx: any, deviceHint?: any): object {
      if (ownerOrCtx && typeof ownerOrCtx === "object") {
        if (ownerOrCtx.owner && typeof ownerOrCtx.owner === "object") return ownerOrCtx.owner;
        if (ownerOrCtx.resources && typeof ownerOrCtx.resources === "object") {
          return ownerOrCtx.resources.owner || ownerOrCtx.resources.device || ownerOrCtx.resources;
        }
        return ownerOrCtx;
      }
      if (deviceHint && typeof deviceHint === "object") return deviceHint;
      return memoryStore;
    }

    function ownerMap(wm: WeakMap<object, Map<string, unknown>>, owner: object): Map<string, unknown> {
      let m = wm.get(owner);
      if (!m) {
        m = new Map<string, unknown>();
        wm.set(owner, m);
        trackedLiveOwners.add(new WeakRef(owner));
      }
      return m;
    }

    function deleteFromAllOwners(key: string): void {
      for (const ownerRef of trackedLiveOwners) {
        const o = ownerRef.deref();
        if (!o) {
          trackedLiveOwners.delete(ownerRef);
          continue;
        }
        liveModulesByOwner.get(o)?.delete(key);
        livePipelinesByOwner.get(o)?.delete(key);
      }
    }

    function clearAllOwners(): void {
      for (const ownerRef of trackedLiveOwners) {
        const o = ownerRef.deref();
        if (!o) continue;
        liveModulesByOwner.delete(o);
        livePipelinesByOwner.delete(o);
      }
      trackedLiveOwners.clear();
    }

    let db: IDBDatabase | null = null;
    let openPromise: Promise<IDBDatabase | null> | null = null;
    let useMemoryFallback = !idbFactory || typeof idbFactory.open !== "function";
    let closed = false;
    let seqClock = 0;

    let hits = 0;
    let misses = 0;
    let manifestHits = 0;
    let manifestMisses = 0;
    let writes = 0;
    let evictions = 0;

    function nextTick(): number {
      seqClock += 1;
      return nowFn() * 1000 + (seqClock % 1000);
    }

    async function ensureDB(): Promise<IDBDatabase | null> {
      if (closed || useMemoryFallback || !idbFactory) return null;
      if (db) return db;
      if (openPromise) return openPromise;

      openPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = idbFactory.open(dbName, schemaVersion);
          req.onupgradeneeded = () => {
            try {
              const upgradeDB = req.result;
              if (upgradeDB.objectStoreNames.contains(storeName)) {
                upgradeDB.deleteObjectStore(storeName);
              }
              const store = upgradeDB.createObjectStore(storeName, { keyPath: "key" });
              store.createIndex("byLastUsedAt", "lastUsedAt", { unique: false });
              store.createIndex("byKind", "kind", { unique: false });
            } catch (_err) {
              useMemoryFallback = true;
            }
          };
          req.onsuccess = () => {
            db = req.result;
            db.onversionchange = () => {
              if (db) {
                db.close();
                db = null;
              }
            };
            resolve(db);
          };
          req.onerror = () => {
            useMemoryFallback = true;
            resolve(null);
          };
          req.onblocked = () => {
            useMemoryFallback = true;
            resolve(null);
          };
        } catch (_err) {
          useMemoryFallback = true;
          resolve(null);
        }
      });
      const resolved = await openPromise;
      openPromise = null;
      return resolved;
    }

    function fallbackToMemory(records?: PipelineCacheRecord[]) {
      useMemoryFallback = true;
      if (db) {
        try {
          db.close();
        } catch (_err) {}
        db = null;
      }
      if (records) {
        for (let i = 0; i < records.length; i++) {
          const r = records[i]!;
          if (r.schemaVersion === schemaVersion) {
            memoryStore.set(r.key, r);
          }
        }
      }
    }

    async function readAllRecords(): Promise<PipelineCacheRecord[]> {
      const database = await ensureDB();
      if (!database) {
        return Array.from(memoryStore.values());
      }
      try {
        const tx = database.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const all = (await idbReqToPromise(store.getAll())) as PipelineCacheRecord[];
        await idbTxDone(tx);
        return Array.isArray(all) ? all : [];
      } catch (_err) {
        fallbackToMemory();
        return Array.from(memoryStore.values());
      }
    }

    async function pruneInternal(
      targetMaxEntries: number,
      targetMaxBytes: number,
      protectedKey?: string
    ): Promise<PipelineLRUPruneResult> {
      const all = await readAllRecords();
      let totalBytes = 0;
      const valid: PipelineCacheRecord[] = [];
      const staleKeys: string[] = [];

      for (let i = 0; i < all.length; i++) {
        const r = all[i]!;
        if (!r || r.schemaVersion !== schemaVersion) {
          if (r && r.key) staleKeys.push(r.key);
          continue;
        }
        valid.push(r);
        totalBytes += r.byteSize;
      }

      // Evict oldest lastUsedAt first (tie-break by key for determinism).
      valid.sort((a, b) => {
        if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });

      const toDelete: string[] = [...staleKeys];
      let remainingCount = valid.length;
      for (let i = 0; i < valid.length; i++) {
        if (remainingCount <= targetMaxEntries && totalBytes <= targetMaxBytes) break;
        const candidate = valid[i]!;
        if (protectedKey && candidate.key === protectedKey) continue;
        toDelete.push(candidate.key);
        totalBytes -= candidate.byteSize;
        remainingCount -= 1;
      }

      if (toDelete.length > 0) {
        const database = await ensureDB();
        if (!database) {
          for (let i = 0; i < toDelete.length; i++) {
            memoryStore.delete(toDelete[i]!);
          }
        } else {
          try {
            const tx = database.transaction(storeName, "readwrite");
            const store = tx.objectStore(storeName);
            for (let i = 0; i < toDelete.length; i++) {
              store.delete(toDelete[i]!);
            }
            await idbTxDone(tx);
          } catch (_err) {
            for (let i = 0; i < toDelete.length; i++) {
              memoryStore.delete(toDelete[i]!);
            }
            fallbackToMemory(valid.filter((r) => !toDelete.includes(r.key)));
          }
        }
        evictions += toDelete.length;
      }

      return {
        evicted: toDelete.length,
        remaining: remainingCount,
        totalBytes: Math.max(0, totalBytes),
      };
    }

    async function get(key: string): Promise<PipelineCacheRecord | null> {
      const database = await ensureDB();
      if (!database) {
        const found = memoryStore.get(key) || null;
        if (!found || found.schemaVersion !== schemaVersion) {
          if (found) memoryStore.delete(key);
          misses += 1;
          return null;
        }
        found.lastUsedAt = nextTick();
        found.hitCount += 1;
        hits += 1;
        return Object.assign({}, found);
      }

      try {
        const tx = database.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const found = (await idbReqToPromise(store.get(key))) as PipelineCacheRecord | undefined;
        if (!found || found.schemaVersion !== schemaVersion) {
          if (found) store.delete(key);
          await idbTxDone(tx);
          misses += 1;
          return null;
        }
        found.lastUsedAt = nextTick();
        found.hitCount += 1;
        store.put(found);
        await idbTxDone(tx);
        hits += 1;
        return Object.assign({}, found);
      } catch (_err) {
        fallbackToMemory();
        const mem = memoryStore.get(key) || null;
        if (!mem) {
          misses += 1;
          return null;
        }
        mem.lastUsedAt = nextTick();
        mem.hitCount += 1;
        hits += 1;
        return Object.assign({}, mem);
      }
    }

    async function set(input: PipelineCacheWriteInput): Promise<PipelineCacheRecord> {
      const wgsl = input.wgsl || "";
      const descriptor = input.kind === "render-pipeline" || input.kind === "compute-pipeline"
        ? serializablePipelineDescriptor(input.descriptor) : input.descriptor;
      if (descriptor === null && input.descriptor != null) throw new Error("Missing pipeline layout descriptor");
      const descriptorJson = descriptor !== undefined ? canonicalizeDescriptor(descriptor) : "null";
      const adapterTag = input.adapterTag || "";
      const key = input.key && input.key.trim()
        ? input.key.trim()
        : await computePipelineKey({
            kind: input.kind,
            wgsl,
            descriptor,
            adapterTag,
            schemaVersion,
          });
      const shaderHash = input.shaderHash || (wgsl ? await sha256Hex(wgsl) : key);
      const tick = nextTick();
      const label = input.label || "";
      const record: PipelineCacheRecord = {
        key,
        schemaVersion,
        kind: input.kind,
        label,
        wgsl,
        descriptorJson,
        shaderHash,
        adapterTag,
        byteSize: computeRecordByteSize({
          key,
          kind: input.kind,
          label,
          wgsl,
          descriptorJson,
          shaderHash,
          adapterTag,
        }),
        createdAt: tick,
        lastUsedAt: tick,
        hitCount: 0,
      };

      const database = await ensureDB();
      if (!database) {
        memoryStore.set(record.key, record);
        writes += 1;
        await pruneInternal(maxEntries, maxBytes, record.key);
        return Object.assign({}, record);
      }

      const writeToIDB = async (): Promise<void> => {
        const activeDB = await ensureDB();
        if (!activeDB) throw new Error("IDB unavailable");
        const tx = activeDB.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        store.put(record);
        await idbTxDone(tx);
      };

      try {
        await writeToIDB();
        writes += 1;
        await pruneInternal(maxEntries, maxBytes, record.key);
        return Object.assign({}, record);
      } catch (err) {
        if (isQuotaError(err)) {
          await pruneInternal(Math.max(1, Math.floor(maxEntries * 0.5)), Math.max(record.byteSize, Math.floor(maxBytes * 0.5)));
          try {
            await writeToIDB();
            writes += 1;
            return Object.assign({}, record);
          } catch (_retryErr) {
            // Fall through to in-memory fallback.
          }
        }
        const existing = await readAllRecords();
        fallbackToMemory(existing);
        memoryStore.set(record.key, record);
        writes += 1;
        await pruneInternal(maxEntries, maxBytes, record.key);
        return Object.assign({}, record);
      }
    }

    async function remove(key: string): Promise<boolean> {
      deleteFromAllOwners(key);
      const database = await ensureDB();
      if (!database) {
        return memoryStore.delete(key);
      }
      try {
        const tx = database.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const existing = await idbReqToPromise(store.get(key));
        if (!existing) {
          await idbTxDone(tx);
          return false;
        }
        store.delete(key);
        await idbTxDone(tx);
        return true;
      } catch (_err) {
        fallbackToMemory();
        return memoryStore.delete(key);
      }
    }

    async function clear(): Promise<void> {
      clearAllOwners();
      memoryStore.clear();
      const database = await ensureDB();
      if (!database) return;
      try {
        const tx = database.transaction(storeName, "readwrite");
        tx.objectStore(storeName).clear();
        await idbTxDone(tx);
      } catch (_err) {
        fallbackToMemory();
      }
    }

    async function entries(): Promise<PipelineCacheRecord[]> {
      const all = await readAllRecords();
      const valid = all.filter((r) => r && r.schemaVersion === schemaVersion);
      valid.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      return valid.map((r) => Object.assign({}, r));
    }

    async function pruneLRU(targetMaxEntries?: number, targetMaxBytes?: number): Promise<PipelineLRUPruneResult> {
      const eCap = typeof targetMaxEntries === "number" && targetMaxEntries >= 0
        ? Math.floor(targetMaxEntries)
        : maxEntries;
      const bCap = typeof targetMaxBytes === "number" && targetMaxBytes >= 0
        ? Math.floor(targetMaxBytes)
        : maxBytes;
      return pruneInternal(eCap, bCap);
    }

    async function stats(): Promise<PipelineCacheStats> {
      const database = await ensureDB();
      const all = await readAllRecords();
      let totalBytes = 0;
      let count = 0;
      for (let i = 0; i < all.length; i++) {
        const r = all[i]!;
        if (r && r.schemaVersion === schemaVersion) {
          count += 1;
          totalBytes += r.byteSize;
        }
      }
      return {
        schemaVersion,
        backend: database ? "indexeddb" : "memory",
        entries: count,
        totalBytes,
        maxEntries,
        maxBytes,
        hits,
        misses,
        manifestHits,
        manifestMisses,
        writes,
        evictions,
      };
    }

    async function warmShaderModule(
      device: any,
      desc: PipelineShaderModuleDesc,
      adapterTag?: string,
      owner?: object,
      stillCurrent?: () => boolean,
    ): Promise<PipelineWarmShaderResult> {
      const ownerKey = resolveOwnerKey(owner, device);
      const isCurrent = stillCurrent || ownerIsCurrent(ownerKey);
      const key = await computePipelineKey({
        kind: "shader-module",
        wgsl: desc.code,
        descriptor: {
          label: desc.label || "",
          compilationHints: desc.compilationHints || null,
        },
        adapterTag,
        schemaVersion,
      });

      const cachedMeta = await get(key);
      if (!isCurrent()) return { key, cacheHit: false, module: null };
      const liveMods = ownerMap(liveModulesByOwner, ownerKey);
      const existingLive = liveMods.get(key);
      if (existingLive) {
        return { key, cacheHit: true, module: existingLive };
      }

      const mod = device.createShaderModule(desc);
      if (mod && typeof mod === "object") {
        moduleSourceMeta.set(mod, {
          key,
          code: desc.code,
          label: desc.label || "",
        });
        liveMods.set(key, mod);
      }
      if (!cachedMeta) {
        await set({
          key,
          kind: "shader-module",
          label: desc.label || "",
          wgsl: desc.code,
          descriptor: { label: desc.label || "" },
          adapterTag,
        });
      }
      return { key, cacheHit: Boolean(cachedMeta), module: mod };
    }

    async function warmRenderPipeline(
      device: any,
      desc: any,
      warmOpts?: PipelineWarmRenderOptions,
      stillCurrent?: () => boolean,
    ): Promise<PipelineWarmRenderResult> {
      const optsObj = warmOpts || {};
      const ownerKey = resolveOwnerKey(optsObj.owner, device);
      const isCurrent = stillCurrent || ownerIsCurrent(ownerKey);
      const useAsync = optsObj.async !== false && typeof device.createRenderPipelineAsync === "function";
      const create = () => (warming.add(desc), useAsync ? device.createRenderPipelineAsync(desc) : device.createRenderPipeline(desc));
      const cacheDesc = serializablePipelineDescriptor(desc);
      if (!cacheDesc) {
        const pipeline = isCurrent() ? await create() : null;
        return { key: "", cacheHit: false, pipeline: isCurrent() ? pipeline : null };
      }
      const wgslJoined = [
        optsObj.wgslSources && optsObj.wgslSources.vertex ? optsObj.wgslSources.vertex : "",
        optsObj.wgslSources && optsObj.wgslSources.fragment ? optsObj.wgslSources.fragment : "",
      ]
        .filter(Boolean)
        .join("\n// --- fragment ---\n");

      const key = await computePipelineKey({
        kind: "render-pipeline",
        wgsl: wgslJoined,
        descriptor: cacheDesc,
        adapterTag: optsObj.adapterTag,
        schemaVersion,
      });

      const cachedMeta = await get(key);
      if (!isCurrent()) return { key, cacheHit: false, pipeline: null };
      const livePipes = ownerMap(livePipelinesByOwner, ownerKey);
      const existingLive = livePipes.get(key);
      if (existingLive) {
        return { key, cacheHit: true, pipeline: existingLive };
      }

      const pipeline = await create();
      if (!isCurrent()) return { key, cacheHit: false, pipeline: null };

      if (pipeline && typeof pipeline === "object") {
        livePipes.set(key, pipeline);
      }
      if (!cachedMeta) {
        await set({
          key,
          kind: "render-pipeline",
          label: typeof desc?.label === "string" ? desc.label : "",
          wgsl: wgslJoined,
          descriptor: cacheDesc,
          adapterTag: optsObj.adapterTag,
        });
      }
      return { key, cacheHit: Boolean(cachedMeta), pipeline };
    }

    function extractWGSLForStage(stage: any, explicit?: string): string {
      if (typeof explicit === "string" && explicit) return explicit;
      if (!stage || typeof stage !== "object") return "";
      if (typeof stage.code === "string" && stage.code) return stage.code;
      if (stage.module && typeof stage.module === "object") {
        const meta = moduleSourceMeta.get(stage.module);
        if (meta && meta.code) return meta.code;
        if (typeof stage.module.code === "string") return stage.module.code;
      }
      return "";
    }

    function normalizeManifestEntry(raw: any, defaultAdapterTag?: string): PipelineWarmupManifestEntry | null {
      const item = raw && typeof raw === "object" ? raw : {};
      const inner = item.descriptor && typeof item.descriptor === "object" ? item.descriptor : item;
      const isCompute = item.kind === "compute-pipeline" || Boolean(inner.compute && !inner.vertex);
      const isShader = item.kind === "shader-module" || item.kind === "wgsl" || (!inner.vertex && !inner.compute && typeof inner.code === "string");
      const kind: PipelineCacheEntryKind = item.kind || (isCompute ? "compute-pipeline" : isShader ? "shader-module" : "render-pipeline");
      const vCode = extractWGSLForStage(inner.vertex, item.wgslSources?.vertex);
      const fCode = extractWGSLForStage(inner.fragment, item.wgslSources?.fragment);
      const cCode = extractWGSLForStage(inner.compute, item.wgslSources?.compute);
      const directCode = typeof item.wgsl === "string" ? item.wgsl : (typeof inner.code === "string" ? inner.code : "");
      const wgslSources = (vCode || fCode || cCode) ? { vertex: vCode || undefined, fragment: fCode || undefined, compute: cCode || undefined } : undefined;
      const wgsl = directCode || [vCode, fCode, cCode].filter(Boolean).join("\n// --- stage ---\n");
      const label = typeof item.label === "string" ? item.label : (typeof inner.label === "string" ? inner.label : "");
      const pipelineDesc = isShader ? inner : serializablePipelineDescriptor(inner);
      if (!pipelineDesc) return null;
      const cleanDesc = JSON.parse(canonicalizeDescriptor(pipelineDesc));
      return {
        kind,
        label,
        wgsl,
        wgslSources,
        descriptor: cleanDesc,
        adapterTag: typeof item.adapterTag === "string" ? item.adapterTag : defaultAdapterTag,
      };
    }

    async function recordPipelines(
      key: string,
      descriptors: any[],
      manifestOpts?: PipelineManifestCallOptions
    ): Promise<PipelineRecordManifestResult> {
      const normalizedKey = typeof key === "string" ? key.trim() : "";
      const manifestKey = "manifest:" + normalizedKey;
      const backendName = (await ensureDB()) ? "indexeddb" : "memory";
      if (!normalizedKey || !Array.isArray(descriptors) || descriptors.length === 0) {
        return { key: normalizedKey, manifestKey, recorded: 0, persisted: false, backend: backendName, entryKeys: [] };
      }
      const entriesList: PipelineWarmupManifestEntry[] = [];
      const entryKeys: string[] = [];
      for (let i = 0; i < descriptors.length; i++) {
        if (!descriptors[i]) continue;
        const entry = normalizeManifestEntry(descriptors[i], manifestOpts?.adapterTag);
        if (!entry) continue;
        entriesList.push(entry);
        const saved = await set({
          kind: entry.kind,
          label: entry.label,
          wgsl: entry.wgsl,
          descriptor: entry.descriptor,
          adapterTag: entry.adapterTag,
        });
        entryKeys.push(saved.key);
      }
      if (!entriesList.length) return { key: normalizedKey, manifestKey, recorded: 0, persisted: false, backend: backendName, entryKeys };
      await set({
        key: manifestKey,
        kind: "wgsl",
        label: normalizedKey,
        wgsl: "",
        descriptor: { kind: "warmup-manifest", key: normalizedKey, manifestVersion: PIPELINE_MANIFEST_VERSION, entries: entriesList },
        adapterTag: manifestOpts?.adapterTag || "",
      });
      return {
        key: normalizedKey,
        manifestKey,
        recorded: entriesList.length,
        persisted: true,
        backend: backendName,
        entryKeys,
      };
    }

    async function recordPrewarmManifest(
      descriptors: readonly unknown[],
      manifestOpts?: PipelineManifestPrewarmOptions
    ): Promise<PipelineRecordManifestResult> {
      const key = await pipelineManifestPrewarmKey(manifestOpts?.key, descriptors, manifestOpts?.adapterTag);
      return recordPipelines(key, descriptors as any[], manifestOpts);
    }

    async function warmFromCache(
      device: any,
      key: string,
      manifestOpts?: PipelineManifestCallOptions
    ): Promise<PipelineWarmFromCacheResult> {
      const normalizedKey = typeof key === "string" ? key.trim() : "";
      const ownerObj = resolveOwnerKey(manifestOpts?.owner, device);
      const isCurrent = ownerIsCurrent(ownerObj);
      const backendName = (await ensureDB()) ? "indexeddb" : "memory";
      if (!device || !normalizedKey || !isCurrent()) {
        return { key: normalizedKey, found: false, cacheHit: false, manifestHit: false, manifestMiss: false, warmed: 0, pipelines: [], modules: [], backend: backendName, errors: [] };
      }
      const manifestRec = await get("manifest:" + normalizedKey);
      if (!manifestRec || !isCurrent()) {
        manifestMisses += 1;
        return { key: normalizedKey, found: false, cacheHit: false, manifestHit: false, manifestMiss: true, warmed: 0, pipelines: [], modules: [], backend: backendName, errors: [] };
      }
      let parsed: { manifestVersion?: number; entries?: PipelineWarmupManifestEntry[] } | null = null;
      try {
        parsed = JSON.parse(manifestRec.descriptorJson);
      } catch (_err) {
        parsed = null;
      }
      if (!parsed || parsed.manifestVersion !== PIPELINE_MANIFEST_VERSION) {
        manifestMisses += 1;
        return { key: normalizedKey, found: false, cacheHit: false, manifestHit: false, manifestMiss: true, warmed: 0, pipelines: [], modules: [], backend: backendName, errors: [] };
      }
      manifestHits += 1;
      const entriesList = Array.isArray(parsed.entries) ? parsed.entries : [];
      const pipelines: unknown[] = [];
      const modules: unknown[] = [];
      const errors: string[] = [];
      const useAsync = manifestOpts?.async !== false;
      for (let i = 0; i < entriesList.length && isCurrent(); i++) {
        const entry = entriesList[i]!;
        try {
          if (entry.kind === "shader-module" || entry.kind === "wgsl") {
            const res = await warmShaderModule(device, { label: entry.label, code: entry.wgsl }, entry.adapterTag, ownerObj, isCurrent);
            if (res.module) modules.push(res.module);
            continue;
          }
          const descClone: any = entry.descriptor && typeof entry.descriptor === "object"
            ? Object.assign({}, entry.descriptor)
            : {};
          descClone.layout = replayPipelineLayout(device, descClone.layout);
          if (entry.kind === "compute-pipeline") {
            const cCode = entry.wgslSources?.compute || entry.wgsl;
            if (cCode) {
              const modRes = await warmShaderModule(device, { label: (entry.label || "compute") + "-mod", code: cCode }, entry.adapterTag, ownerObj, isCurrent);
              if (!isCurrent()) break;
              modules.push(modRes.module);
              descClone.compute = Object.assign({}, descClone.compute || { entryPoint: "main" }, { module: modRes.module });
            }
            const pipeKey = await computePipelineKey({ kind: "compute-pipeline", wgsl: cCode, descriptor: entry.descriptor, adapterTag: entry.adapterTag, schemaVersion });
            if (!isCurrent()) break;
            const livePipes = ownerMap(livePipelinesByOwner, ownerObj);
            let pipe = livePipes.get(pipeKey);
            if (!pipe) {
              warming.add(descClone);
              pipe = useAsync && typeof device.createComputePipelineAsync === "function"
                ? await device.createComputePipelineAsync(descClone)
                : device.createComputePipeline(descClone);
              if (!isCurrent()) break;
              if (pipe && typeof pipe === "object") livePipes.set(pipeKey, pipe);
            }
            pipelines.push(pipe);
          } else {
            const vCode = entry.wgslSources?.vertex || "";
            const fCode = entry.wgslSources?.fragment || "";
            if (vCode) {
              const vMod = await warmShaderModule(device, { label: (entry.label || "vs") + "-vs", code: vCode }, entry.adapterTag, ownerObj, isCurrent);
              if (!isCurrent()) break;
              modules.push(vMod.module);
              descClone.vertex = Object.assign({}, descClone.vertex || { entryPoint: "vs_main" }, { module: vMod.module });
            }
            if (fCode) {
              const fMod = await warmShaderModule(device, { label: (entry.label || "fs") + "-fs", code: fCode }, entry.adapterTag, ownerObj, isCurrent);
              if (!isCurrent()) break;
              modules.push(fMod.module);
              descClone.fragment = Object.assign({}, descClone.fragment || { entryPoint: "fs_main" }, { module: fMod.module });
            }
            const res = await warmRenderPipeline(device, descClone, {
              async: useAsync,
              adapterTag: entry.adapterTag,
              owner: ownerObj,
              wgslSources: { vertex: vCode || undefined, fragment: fCode || undefined },
            }, isCurrent);
            if (res.pipeline) pipelines.push(res.pipeline);
          }
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }

      return {
        key: normalizedKey,
        found: true,
        cacheHit: true,
        manifestHit: true,
        manifestMiss: false,
        warmed: pipelines.length + modules.length,
        pipelines,
        modules,
        backend: backendName,
        errors,
      };
    }

    function disposeOwner(ownerOrDevice: object): void {
      if (!ownerOrDevice || typeof ownerOrDevice !== "object") return;
      const key = resolveOwnerKey(ownerOrDevice);
      ownerGenerations.delete(key);
      liveModulesByOwner.delete(key);
      livePipelinesByOwner.delete(key);
      for (const ref of trackedLiveOwners) { const d = ref.deref(); if (!d || d === key) trackedLiveOwners.delete(ref); }
    }

    function close(ownerOrDevice?: object): void {
      if (ownerOrDevice && typeof ownerOrDevice === "object") {
        disposeOwner(ownerOrDevice);
        return;
      }
      closed = true;
      clearAllOwners();
      if (db) {
        try {
          db.close();
        } catch (_err) {}
        db = null;
      }
    }

    return {
      schemaVersion,
      backend: async () => ((await ensureDB()) ? "indexeddb" : "memory"),
      get,
      set,
      delete: remove,
      clear,
      entries,
      pruneLRU,
      stats,
      warmShaderModule,
      warmRenderPipeline,
      recordPipelines,
      prewarmKey: pipelineManifestPrewarmKey,
      recordPrewarmManifest,
      warmFromCache,
      disposeOwner,
      close,
    };
  }

  // --- Watching the renderer ---

  // One table per device or context. made shares one pipeline between equal
  // requests, whether the warm-up or the renderer asks first; used is what the
  // renderer asked for, which is what gets stored.
  interface PipelineWatch { made: Map<string, any>; used: Map<string, any>; shared: Map<string, any> | null; save: (() => unknown) | null; timer: any; }
  const watches = new WeakMap<object, PipelineWatch>();
  const warming = new WeakSet<object>();
  const sourceIDs = new Map<string, number>();
  // One list per stored set: scenes on one page add to it instead of replacing
  // each other's.
  const sharedLists = new Map<string, Map<string, any>>();

  function watchOf(target: object): PipelineWatch {
    let watched = watches.get(target);
    if (!watched) watches.set(target, watched = { made: new Map(), used: new Map(), shared: null, save: null, timer: 0 });
    return watched;
  }

  // Stored a second after the last new pipeline, when the scene has settled.
  function scheduleSave(watched: PipelineWatch): void {
    if (!watched.save) return;
    clearTimeout(watched.timer);
    watched.timer = setTimeout(() => watched.save!(), 1000);
  }

  function use(watched: PipelineWatch, key: string, value: unknown): void {
    if (watched.used.has(key)) return;
    watched.used.set(key, value);
    watched.shared?.set(key, value);
    scheduleSave(watched);
  }

  // share joins watched to the set stored as name and returns how to read it.
  function share(watched: PipelineWatch, name: string, maxEntries: number): () => any[] {
    let list = sharedLists.get(name);
    if (!list) sharedLists.set(name, list = new Map());
    for (const [key, value] of watched.used) list.set(key, value);
    watched.shared = list;
    const limit = maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;
    return () => Array.from(list!.values()).slice(0, limit);
  }

  // Equal pipelines have equal shapes: the same WGSL, layout entries and state.
  function pipelineShape(desc: any): string | null {
    const shape = serializablePipelineDescriptor(desc);
    if (!shape) return null;
    const out = Object.assign({}, shape, { label: undefined });
    for (const name of ["vertex", "fragment", "compute"]) {
      if (!out[name]) continue;
      const source = out[name].module && moduleSourceMeta.get(out[name].module);
      if (!source) return null;
      let id = sourceIDs.get(source.code);
      if (id === undefined) sourceIDs.set(source.code, id = sourceIDs.size);
      out[name] = Object.assign({}, out[name], { module: id });
    }
    return canonicalizeDescriptor(out);
  }

  function wrap(proto: any, name: string, make: (original: any) => any): void {
    const original = proto[name];
    if (typeof original === "function") proto[name] = make(original);
  }

  const GPUDeviceClass = (globalThis as any).GPUDevice, WebGL2Class = (globalThis as any).WebGL2RenderingContext;
  if (typeof GPUDeviceClass === "function") {
    const proto = GPUDeviceClass.prototype;
    wrap(proto, "createShaderModule", (original) => function (this: any, desc: any) {
      const module = original.call(this, desc);
      moduleSourceMeta.set(module, { key: "watched", code: desc.code, label: desc.label || "" });
      return module;
    });
    wrap(proto, "createBindGroupLayout", (original) => function (this: any, desc: any) {
      const layout = original.call(this, desc);
      rememberBindGroupLayout(layout, desc);
      return layout;
    });
    wrap(proto, "createPipelineLayout", (original) => function (this: any, desc: any) {
      const layout = original.call(this, desc);
      rememberPipelineLayout(layout, Array.from(desc.bindGroupLayouts));
      return layout;
    });
    for (const name of ["createRenderPipeline", "createRenderPipelineAsync", "createComputePipeline", "createComputePipelineAsync"]) {
      wrap(proto, name, (original) => function (this: any, desc: any) {
        const shape = pipelineShape(desc);
        if (shape === null) return original.call(this, desc);
        const watched = watchOf(this), key = (name.indexOf("Compute") > 0 ? "c" : "r") + shape;
        if (!warming.has(desc)) use(watched, key, desc);
        let made = watched.made.get(key);
        if (!made) watched.made.set(key, made = {});
        if (!name.endsWith("Async")) return made.pipeline || (made.pipeline = original.call(this, desc));
        return made.promise || (made.promise = made.pipeline ? Promise.resolve(made.pipeline) : original.call(this, desc).then(
          (pipeline: unknown) => (made.pipeline = pipeline),
          (error: unknown) => { watched.made.delete(key); throw error; },
        ));
      });
    }
  }

  // WebGL2 has no pipeline descriptor: the GLSL pair of each program is stored.
  let linkingStored = false;
  if (typeof WebGL2Class === "function") {
    wrap(WebGL2Class.prototype, "linkProgram", (original) => function (this: any, program: any) {
      original.call(this, program);
      if (linkingStored) return;
      const pair = ["", ""];
      for (const shader of this.getAttachedShaders(program) || []) {
        pair[this.getShaderParameter(shader, this.SHADER_TYPE) === this.VERTEX_SHADER ? 0 : 1] = this.getShaderSource(shader);
      }
      if (pair[0] && pair[1]) use(watchOf(this), pair.join("\u0000"), pair);
    });
  }

  function watchedCache(setting: any): PipelineIDBCache {
    return createCache({ dbName: setting.dbName, maxEntries: setting.maxEntries });
  }

  // watch stores what device creates under key, at most maxEntries pipelines,
  // and returns the cache that holds them.
  function watch(device: object, setting: any, key: string): PipelineIDBCache {
    const cache = watchedCache(setting), watched = watchOf(device);
    const list = share(watched, (setting.dbName || "") + " " + key, setting.maxEntries);
    watched.save = () => cache.recordPipelines(key, list());
    scheduleSave(watched);
    return cache;
  }

  const watchedContexts = new WeakSet<object>();

  // watchGL is watch for a WebGL2 context, and links the stored programs. The
  // browser then finds them compiled when the renderer links the same source.
  function watchGL(gl: any, setting: any): PipelineIDBCache | undefined {
    if (!setting || !(setting === true || setting.enabled) || watchedContexts.has(gl)) return;
    watchedContexts.add(gl);
    const cache = watchedCache(setting), watched = watchOf(gl);
    const path = typeof location === "object" && location.pathname || "";
    const key = "gosx-scene3d-glsl" + path;
    const list = share(watched, (setting.dbName || "") + " " + key, setting.maxEntries);
    watched.save = () => cache.set({ key, kind: "wgsl", label: key, descriptor: list() });
    scheduleSave(watched);
    void cache.get(key).then((record) => {
      for (const pair of record ? JSON.parse(record.descriptorJson) : []) {
        if (watched.used.has(pair.join("\u0000")) || gl.isContextLost()) continue;
        const program = gl.createProgram();
        [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER].forEach((type: number, i: number) => {
          const shader = gl.createShader(type);
          gl.shaderSource(shader, pair[i]);
          gl.compileShader(shader);
          gl.attachShader(program, shader);
        });
        linkingStored = true;
        gl.linkProgram(program);
        linkingStored = false;
        watched.made.set(pair.join("\u0000"), program);
      }
    });
    return cache;
  }

  let defaultCache: PipelineIDBCache | null = null;
  function getDefaultCache(): PipelineIDBCache {
    if (!defaultCache) {
      defaultCache = createCache();
    }
    return defaultCache;
  }

  async function recordPipelines(
    key: string,
    descriptors: any[],
    opts?: PipelineManifestCallOptions
  ): Promise<PipelineRecordManifestResult> {
    const normalizedKey = typeof key === "string" ? key.trim() : "";
    if (!normalizedKey) {
      return {
        key: normalizedKey,
        manifestKey: "manifest:" + normalizedKey,
        recorded: 0,
        persisted: false,
        backend: "memory",
        entryKeys: [],
      };
    }
    const cache = opts?.cache || (opts?.indexedDBFactory ? createCache({ indexedDBFactory: opts.indexedDBFactory }) : getDefaultCache());
    return cache.recordPipelines(normalizedKey, descriptors, opts);
  }

  async function recordPrewarmManifest(
    descriptors: readonly unknown[],
    opts?: PipelineManifestPrewarmOptions
  ): Promise<PipelineRecordManifestResult> {
    const cache = opts?.cache || (opts?.indexedDBFactory ? createCache({ indexedDBFactory: opts.indexedDBFactory }) : getDefaultCache());
    return cache.recordPrewarmManifest(descriptors, opts);
  }

  async function warmFromCache(
    device: any,
    key: string,
    opts?: PipelineManifestCallOptions
  ): Promise<PipelineWarmFromCacheResult> {
    const normalizedKey = typeof key === "string" ? key.trim() : "";
    if (!device) {
      return {
        key: normalizedKey,
        found: false,
        cacheHit: false,
        manifestHit: false,
        manifestMiss: false,
        warmed: 0,
        pipelines: [],
        modules: [],
        backend: "noop",
        errors: [],
      };
    }
    const cache = opts?.cache || (opts?.indexedDBFactory ? createCache({ indexedDBFactory: opts.indexedDBFactory }) : getDefaultCache());
    return cache.warmFromCache(device, normalizedKey, opts);
  }

  function dispose(ownerOrDevice?: object): void {
    if (defaultCache && ownerOrDevice && typeof ownerOrDevice === "object") {
      defaultCache.disposeOwner(ownerOrDevice);
    }
  }

  // warmScene fills a renderer's pipeline cache from what an earlier visit to
  // this page stored, and tells the page how that went. The cache goes on
  // watching device, the browser's own device. It runs once for each renderer.
  function warmScene(renderer: any, device: any, setting: any): void {
    const configured = setting && typeof setting === "object" ? setting : {};
    // Each page stores its own set, so one does not replace another's.
    const path = typeof location === "object" && location.pathname.length > 1 ? location.pathname : "";
    const cacheKey = String(configured.cacheKey || "").trim() || "gosx-scene3d-default" + path;
    const publish = (result: any) => {
      const telemetry = {
        key: result?.key || cacheKey,
        hit: result?.manifestHit === true || result?.cacheHit === true,
        miss: result?.manifestMiss === true || result?.found === false,
        warmed: Number(result?.warmed) || 0, backend: result?.backend || "noop",
      };
      renderer._gosxPipelineIDBCacheTelemetry = telemetry;
      if (typeof CustomEvent === "function") window.dispatchEvent(new CustomEvent("gosx:scene3d:pipeline-cache", { detail: telemetry }));
    };
    const fail = () => {
      renderer._gosxPipelineIDBCacheTelemetry = { key: cacheKey, hit: false, miss: true, warmed: 0, backend: "error" };
    };
    try {
      const cache = api.watch(device, configured, cacheKey);
      api.warmFromCache(renderer.device, cacheKey, { owner: renderer, cache }).then(publish).catch(fail);
    } catch (_error) {
      fail();
    }
  }

  const api: any = {
    schemaVersion: PIPELINE_IDB_SCHEMA_VERSION,
    manifestVersion: PIPELINE_MANIFEST_VERSION,
    DEFAULT_DB_NAME,
    DEFAULT_STORE_NAME,
    canonicalizeDescriptor,
    createBindGroupLayout: createCachedBindGroupLayout,
    createPipelineLayout: createCachedPipelineLayout,
    sha256Hex,
    computePipelineKey,
    createCache,
    getDefaultCache,
    recordPipelines,
    pipelineManifestPrewarmKey,
    prewarmKey: pipelineManifestPrewarmKey,
    recordPrewarmManifest,
    warmFromCache,
    warmScene,
    watch,
    watchGL,
    dispose,
  };
  (window as any).__gosx_scene3d_pipeline_idb_cache_api = api;
})();
