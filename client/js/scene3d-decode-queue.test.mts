// Bounded glTF decoding: identical valid and malformed fixtures must behave
// the same through the worker and inline decoders, allocation sizes must be
// rejected before decoding, the worker queue must be bounded and cancellable,
// and a worker failure must never be masked by retrying a detached input.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname: string = path.dirname(fileURLToPath(import.meta.url));
const require: any = createRequire(import.meta.url);
type TranspileModule = (src: string, opts: { compilerOptions: { target: number } }) => { outputText: string };
const ts = require("../runtime/node_modules/typescript") as { transpileModule: TranspileModule; ScriptTarget: { ES2022: number } };
const transpile = (file: string): string =>
  ts.transpileModule(fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", file), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
const meshoptSource: string = transpile("asset-meshopt.ts");
const workerHostSource: string = transpile("gltf-decode-worker.ts");
const { sceneGLTFFiles } = require("./scene3d-test-source.ts");
const gltfSource: string = sceneGLTFFiles.map((file: string) => transpile(file)).join("\n");
const sceneMathSource: string = fs.readFileSync(path.join(__dirname, "bootstrap-src", "11-scene-math.ts"), "utf8");

type DecodeOptions = { retainMorphs?: boolean; inline?: boolean; keepInput?: boolean; decodeMeshopt?: boolean; signal?: AbortSignal; scope?: unknown; extractStatic?: boolean };
type StaticEntry = {
  mesh: number;
  primitive: number;
  positions: Float32Array | null;
  normals: Float32Array | null;
  uvs: Float32Array | null;
  uvs1: Float32Array | null;
  tangents: Float32Array | null;
  joints: Float32Array | null;
  weights: Float32Array | null;
  colors: Float32Array | null;
  indices: Uint32Array | null;
};
type DecodedGLB = {
  usedWorker: boolean;
  json: Record<string, unknown>;
  binaryBuffer: ArrayBuffer | null;
  meshoptDecoded: (Uint8Array | null)[];
  staticGeometry?: StaticEntry[];
};
type WorkerAPI = {
  isAvailable: () => boolean;
  decodeGLB: (arrayBuffer: ArrayBuffer, options?: DecodeOptions) => Promise<DecodedGLB>;
  decodeMeshoptBatch: (
    tasks: { count: number; byteStride: number; bytes: Uint8Array; mode: string; filter?: string }[],
    options?: DecodeOptions,
  ) => Promise<{ decoded: Uint8Array[]; usedWorker: boolean }>;
  dispose: () => void;
};
type FakeWorkerSelf = {
  postMessage: (msg: unknown, transfer?: ArrayBuffer[]) => void;
  onmessage?: (event: { data: unknown }) => void;
};
type FakeWorkerControl = {
  hold: boolean;
  throwOnPost: boolean;
  noWorker: boolean;
  order: string[];
  instances: FakeWorkerInstance[];
  received: number;
  maps?: Map<any, any>[];
  budget?: number;
  urls?: number;
  returnedGeometry?: number;
};
type FakeWorkerInstance = {
  self: FakeWorkerSelf;
  held: unknown[];
  terminated: boolean;
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (event: unknown) => void;
  postMessage: (msg: unknown, transfer?: ArrayBuffer[]) => void;
  triggerError: () => void;
  releaseNext: () => boolean;
  terminate: () => void;
};

function glbMarker(arrayBuffer: ArrayBuffer): string {
  const view: DataView = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) return "";
  const jsonLen: number = view.getUint32(12, true);
  const json: unknown = JSON.parse(new TextDecoder().decode(new Uint8Array(arrayBuffer, 20, jsonLen)));
  const extras: any = (json as { asset?: { extras?: { marker?: unknown } } }).asset?.extras;
  return typeof extras?.marker === "string" ? (extras.marker as string) : "";
}

function fakeWorkerAPI(control: FakeWorkerControl, hostSource: string = workerHostSource, meshopt: string = meshoptSource): WorkerAPI {
  const blobs: string[] = [];
  class TrackedBlob {
    parts: string[];
    type: string | undefined;
    constructor(parts: string[], opts?: { type?: string }) {
      this.parts = parts;
      this.type = opts?.type;
      blobs.push(parts[0]);
    }
  }
  class FakeWorker {
    self: FakeWorkerSelf;
    held: unknown[] = [];
    terminated = false;
    onmessage?: (event: { data: unknown }) => void;
    onerror?: (event: unknown) => void;
    constructor() {
      const worker: FakeWorkerInstance = this as unknown as FakeWorkerInstance;
      const self: FakeWorkerSelf = {
        postMessage(msg: unknown, transfer?: ArrayBuffer[]): void {
          const cloned: unknown = structuredClone(msg, { transfer: transfer || [] });
          control.returnedGeometry = (cloned as any).result?.staticGeometry?.length;
          if (worker.onmessage) worker.onmessage({ data: cloned });
        },
      };
      this.self = self;
      control.instances.push(worker);
      const ctx: Record<string, unknown> = {
        self, console, Uint8Array, Uint32Array, Int8Array, Int16Array, Int32Array, ArrayBuffer,
        DataView, Math, Error, JSON, TextDecoder, Number, Object, Array,
      };
      vm.runInContext(blobs[blobs.length - 1], vm.createContext(ctx));
    }
    triggerError(): void {
      this.onerror?.({ message: "worker crashed" });
    }
    postMessage(msg: unknown, transfer?: ArrayBuffer[]): void {
      control.received += 1;
      if (control.throwOnPost) throw new Error("transport boom");
      const payload: { arrayBuffer?: ArrayBuffer } = msg as { arrayBuffer?: ArrayBuffer };
      if (payload.arrayBuffer) control.order.push(glbMarker(payload.arrayBuffer));
      const cloned: unknown = structuredClone(msg, { transfer: transfer || [] });
      if (control.hold) {
        this.held.push(cloned);
        return;
      }
      this.self.onmessage?.({ data: cloned });
    }
    releaseNext(): boolean {
      const msg: unknown = this.held.shift();
      if (msg === undefined) return false;
      this.self.onmessage?.({ data: msg });
      return true;
    }
    terminate(): void {
      this.terminated = true;
    }
  }
  const windowObj: Record<string, unknown> = {
    Blob: TrackedBlob,
    URL: { createObjectURL: (): string => {
      control.urls = (control.urls || 0) + 1;
      return "blob:worker";
    }, revokeObjectURL: (): void => undefined },
  };
  if (!control.noWorker) windowObj.Worker = FakeWorker;
  // The shared meshopt codec registers its factory on the window before the
  // worker host module first creates a Worker, as in the shipped chunk.
  new Function("window", meshopt)(windowObj);
  class TrackedMap extends Map<any, any> {
    constructor() {
      super();
      control.maps?.push(this);
    }
  }
  const budget = control.budget ? "\nGLTF_MAX_AGGREGATE_DECODED_BYTES = " + control.budget : "";
  new Function("window", "Map", hostSource + (meshopt ? "\n" + gltfSource : "") + budget)(windowObj, control.maps ? TrackedMap : Map);
  return windowObj.__gosx_scene3d_gltf_worker as WorkerAPI;
}

function newControl(overrides: Partial<FakeWorkerControl> = {}): FakeWorkerControl {
  return { hold: false, throwOnPost: false, noWorker: false, order: [], instances: [], received: 0, ...overrides };
}

function buildGLB(json: Record<string, unknown>, bin: Uint8Array): ArrayBuffer {
  const jsonBytes: Uint8Array = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad: number = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunkLen: number = jsonBytes.length + jsonPad;
  const binPad: number = bin.length ? (4 - (bin.length % 4)) % 4 : 0;
  const binChunkLen: number = bin.length + binPad;
  const totalLen: number = 12 + 8 + jsonChunkLen + (bin.length ? 8 + binChunkLen : 0);
  const ab: ArrayBuffer = new ArrayBuffer(totalLen);
  const view: DataView = new DataView(ab);
  const u8: Uint8Array = new Uint8Array(ab);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  u8.set(jsonBytes, 20);
  u8.fill(0x20, 20 + jsonBytes.length, 20 + jsonChunkLen);
  if (bin.length) {
    const binOff: number = 20 + jsonChunkLen;
    view.setUint32(binOff, binChunkLen, true);
    view.setUint32(binOff + 4, 0x004e4942, true);
    u8.set(bin, binOff + 8);
  }
  return ab;
}

function plainGLB(): ArrayBuffer {
  return buildGLB(
    {
      asset: { version: "2.0" },
      buffers: [{ byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    },
    new Uint8Array(36),
  );
}

function markedGLB(marker: string): ArrayBuffer {
  return buildGLB(
    {
      asset: { version: "2.0", extras: { marker } },
      buffers: [{ byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    },
    new Uint8Array(36),
  );
}

function digest(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const b of bytes) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const tick = async (): Promise<void> => {
  await new Promise<void>((resolve: () => void) => setImmediate(resolve));
};

async function releaseAll(control: FakeWorkerControl): Promise<void> {
  for (let guard = 0; guard < 500; guard++) {
    await tick();
    let released = false;
    for (const instance of control.instances) released = instance.releaseNext() || released;
    if (!released) return;
  }
}

test("valid meshopt fixtures decode identically in the worker and inline, with matching digests", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const fixture: any = fs.readFileSync(path.join(__dirname, "testdata", "meshopt", "cmp.glb"));
  const viaWorker: DecodedGLB = await api.decodeGLB(
    fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength),
    { keepInput: true },
  );
  const viaInline: DecodedGLB = await api.decodeGLB(
    fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength),
    { inline: true, keepInput: true },
  );
  assert.equal(viaWorker.usedWorker, true);
  assert.equal(viaInline.usedWorker, false);
  assert.equal(viaWorker.meshoptDecoded.length, viaInline.meshoptDecoded.length);
  let checked = 0;
  for (let i = 0; i < viaWorker.meshoptDecoded.length; i++) {
    const a: Uint8Array | null = viaWorker.meshoptDecoded[i];
    const b: Uint8Array | null = viaInline.meshoptDecoded[i];
    if (!a && !b) continue;
    assert.ok(a && b, "bufferView " + i + " decoded on both paths");
    assert.equal(digest(a as Uint8Array), digest(b as Uint8Array), "bufferView " + i + " digest");
    checked++;
  }
  assert.ok(checked >= 3, "meshopt views decoded: " + checked);
  api.dispose();
});

function malformedMeshoptGLB(ext: Record<string, unknown>, binBytes: number): ArrayBuffer {
  return buildGLB(
    {
      asset: { version: "2.0" },
      buffers: [{ byteLength: binBytes }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: Number(ext.count) * Number(ext.byteStride), extensions: { EXT_meshopt_compression: ext } }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "VEC3" }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
    },
    new Uint8Array(binBytes),
  );
}

test("out-of-range meshopt views are rejected with the document path by both decoders", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const glb: ArrayBuffer = malformedMeshoptGLB(
    { buffer: 0, byteOffset: 0, byteLength: 4096, count: 1, byteStride: 12, mode: "ATTRIBUTES", filter: "NONE" },
    64,
  );
  await assert.rejects(api.decodeGLB(glb.slice(0), { keepInput: true }), /bufferViews\[0\].*byteRange exceeds declared buffer/, "worker");
  await assert.rejects(api.decodeGLB(glb.slice(0), { inline: true, keepInput: true }), /bufferViews\[0\].*byteRange exceeds declared buffer/, "inline");
  api.dispose();
});

test("filter and mode combinations are rejected with the document path by both decoders", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const glb: ArrayBuffer = malformedMeshoptGLB(
    { buffer: 0, byteOffset: 0, byteLength: 32, count: 3, byteStride: 2, mode: "TRIANGLES", filter: "OCTAHEDRAL" },
    32,
  );
  await assert.rejects(api.decodeGLB(glb.slice(0), { keepInput: true }), /bufferViews\[0\].*OCTAHEDRAL/, "worker");
  await assert.rejects(api.decodeGLB(glb.slice(0), { inline: true, keepInput: true }), /bufferViews\[0\].*OCTAHEDRAL/, "inline");
  api.dispose();
});

test("oversized decoded views are rejected before decoding by both decoders", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const glb: ArrayBuffer = malformedMeshoptGLB(
    { buffer: 0, byteOffset: 0, byteLength: 32, count: 30000000, byteStride: 12, mode: "ATTRIBUTES", filter: "NONE" },
    32,
  );
  await assert.rejects(api.decodeGLB(glb.slice(0), { keepInput: true }), /bufferViews\[0\].*decoded size|budget/, "worker");
  await assert.rejects(api.decodeGLB(glb.slice(0), { inline: true, keepInput: true }), /bufferViews\[0\].*decoded size|budget/, "inline");
  api.dispose();
});

test("per-mount scheduling queues 32 models without rejecting valid work", async () => {
  const control: FakeWorkerControl = newControl({ hold: true });
  const api: WorkerAPI = fakeWorkerAPI(control);
  const runs: Promise<DecodedGLB>[] = [];
  for (let i = 0; i < 32; i++) {
    runs.push(api.decodeGLB(markedGLB("A"), { keepInput: true, scope: "mount-a" }));
  }
  await tick();
  await tick();
  assert.equal(control.received, 1, "one decode per mount runs at a time; the other 31 queue");
  await releaseAll(control);
  const results: DecodedGLB[] = await Promise.all(runs);
  assert.equal(results.length, 32);
  assert.ok(results.every((r: DecodedGLB) => r.usedWorker));
  assert.equal(control.received, 32);
  api.dispose();
});

test("competing mounts share the worker fairly instead of one mount exhausting it", async () => {
  const control: FakeWorkerControl = newControl({ hold: true });
  const api: WorkerAPI = fakeWorkerAPI(control);
  const runs: Promise<DecodedGLB>[] = [];
  for (let i = 0; i < 4; i++) runs.push(api.decodeGLB(markedGLB("A"), { keepInput: true, scope: "mount-a" }));
  for (let i = 0; i < 4; i++) runs.push(api.decodeGLB(markedGLB("B"), { keepInput: true, scope: "mount-b" }));
  await tick();
  await tick();
  assert.equal(control.received, 2, "both mounts get a running slot");
  assert.deepEqual(new Set(control.order.slice(0, 2)), new Set(["A", "B"]), "first two dispatches belong to different mounts: " + control.order.join(","));
  await releaseAll(control);
  await Promise.all(runs);
  api.dispose();
});

test("worker-unavailable execution still honours the per-mount queue and signals", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl({ noWorker: true }));
  const runs: Promise<DecodedGLB>[] = [];
  for (let i = 0; i < 32; i++) runs.push(api.decodeGLB(markedGLB("A"), { scope: "mount-a" }));
  const results: DecodedGLB[] = await Promise.all(runs);
  assert.ok(results.every((r: DecodedGLB) => !r.usedWorker));
  const aborted: AbortController = new AbortController();
  aborted.abort();
  await assert.rejects(api.decodeGLB(plainGLB(), { scope: "mount-a", signal: aborted.signal }), (error: unknown) => {
    assert.equal((error as Error).name, "AbortError");
    return true;
  });
  api.dispose();
});

test("cancellation removes queued decodes without sending them and rejects in-flight decodes", async () => {
  const control: FakeWorkerControl = newControl({ hold: true });
  const api: WorkerAPI = fakeWorkerAPI(control);
  const first: Promise<DecodedGLB> = api.decodeGLB(plainGLB(), { keepInput: true, scope: "mount-a" });
  const queuedController: AbortController = new AbortController();
  const queued: Promise<DecodedGLB> = api.decodeGLB(plainGLB(), { keepInput: true, scope: "mount-a", signal: queuedController.signal });
  const otherMount: Promise<DecodedGLB> = api.decodeGLB(plainGLB(), { keepInput: true, scope: "mount-b" });
  const queuedRejection: Promise<unknown> = assert.rejects(queued, (error: unknown) => {
    assert.equal((error as Error).name, "AbortError");
    return true;
  });
  await tick();
  await tick();
  assert.equal(control.received, 2, "one running decode per mount, the queued mount decode is not sent");
  queuedController.abort();
  await queuedRejection;
  assert.equal(control.received, 2, "the cancelled decode was never sent to the worker");
  await releaseAll(control);
  assert.equal((await first).usedWorker, true);
  assert.equal((await otherMount).usedWorker, true, "cancelling one mount does not disturb another mount");

  const inflightController: AbortController = new AbortController();
  const inflight: Promise<DecodedGLB> = api.decodeGLB(plainGLB(), { keepInput: true, signal: inflightController.signal });
  const inflightRejection: Promise<unknown> = assert.rejects(inflight, (error: unknown) => {
    assert.equal((error as Error).name, "AbortError");
    return true;
  });
  await tick();
  inflightController.abort();
  await inflightRejection;
  await releaseAll(control);
  api.dispose();
});

test("transport failure retries inline only from a retained source; a detached input is named clearly", async () => {
  const retainedControl: FakeWorkerControl = newControl({ throwOnPost: true });
  const retainedAPI: WorkerAPI = fakeWorkerAPI(retainedControl);
  const retried: DecodedGLB = await retainedAPI.decodeGLB(plainGLB(), { keepInput: true });
  assert.equal(retried.usedWorker, false, "retained input falls back inline after transport failure");
  retainedAPI.dispose();

  const detachedAPI: WorkerAPI = fakeWorkerAPI(newControl());
  const channel: MessageChannel = new MessageChannel();
  const glb: ArrayBuffer = plainGLB();
  channel.port1.postMessage(glb, [glb]);
  assert.equal(glb.byteLength, 0, "the fixture buffer really is detached");
  await assert.rejects(detachedAPI.decodeGLB(glb, {}), /detached|transferred/, "detached input");
  channel.port1.close();
  channel.port2.close();
  detachedAPI.dispose();
});

test("successful transfer followed by worker failure detaches the input; retained copies recover inline", async () => {
  const crashControl: FakeWorkerControl = newControl({ hold: true });
  const crashAPI: WorkerAPI = fakeWorkerAPI(crashControl);
  const transferred: ArrayBuffer = plainGLB();
  const lost: Promise<DecodedGLB> = crashAPI.decodeGLB(transferred, {});
  const lostRejection: Promise<unknown> = assert.rejects(lost, /detached|transferred|worker failed/, "no retained source, no silent retry");
  await tick();
  await tick();
  assert.equal(crashControl.received, 1);
  assert.equal(transferred.byteLength, 0, "transfer really detached the caller buffer");
  crashControl.instances[0].triggerError();
  await lostRejection;
  crashAPI.dispose();

  const retainedControl: FakeWorkerControl = newControl({ hold: true });
  const retainedAPI: WorkerAPI = fakeWorkerAPI(retainedControl);
  const retained: ArrayBuffer = plainGLB();
  const recovered: Promise<DecodedGLB> = retainedAPI.decodeGLB(retained, { keepInput: true });
  await tick();
  await tick();
  assert.equal(retained.byteLength, retained.byteLength, "retained original stays usable");
  assert.ok(retained.byteLength > 0, "retained original was not the transferred copy");
  retainedControl.instances[0].triggerError();
  const result: DecodedGLB = await recovered;
  assert.equal(result.usedWorker, false, "worker crash after transfer recovers inline from the retained copy");
  retainedAPI.dispose();
});

test("a worker validation failure is reported, not hidden by an inline retry of a transferred input", async () => {
  const control: FakeWorkerControl = newControl();
  const api: WorkerAPI = fakeWorkerAPI(control);
  const glb: ArrayBuffer = malformedMeshoptGLB(
    { buffer: 0, byteOffset: 0, byteLength: 4096, count: 1, byteStride: 12, mode: "ATTRIBUTES", filter: "NONE" },
    64,
  );
  await assert.rejects(api.decodeGLB(glb, {}), /bufferViews\[0\]/);
  api.dispose();
});

// Loader-side document validation (gltf.ts), exercised through extraction.

type ExtractContext = {
  gltfExtractScene: (doc: Record<string, unknown>, bin: ArrayBuffer) => { objects: any[] };
  gltfCollectPointOverlay?: (doc: Record<string, unknown>, bin: ArrayBuffer) => unknown;
  seedMeshoptCache: (view: Record<string, unknown>, bytes: Uint8Array) => void;
  seedStaticGeometry: (parsed: DecodedGLB) => void;
  setAggregateLimit: (bytes: number) => void;
  setInstanceLimit: (count: number) => void;
};

function extractContext(float32 = Float32Array): ExtractContext {
  const windowObj: Record<string, unknown> = { location: { href: "https://example.test/" } };
  const ctx: Record<string, unknown> = {
    window: windowObj,
    self: windowObj,
    globalThis: windowObj,
    console,
    URL: globalThis.URL,
    Blob: globalThis.Blob,
    fetch: (): Promise<never> => Promise.reject(new Error("no network in test")),
    Math, Error, Object, Array, Map, WeakMap, Set, Promise, JSON, Number, isFinite,
    Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array: float32,
    ArrayBuffer, DataView, TextDecoder, TextEncoder, Reflect,
  };
  vm.createContext(ctx);
  vm.runInContext(sceneMathSource, ctx);
  vm.runInContext(meshoptSource, ctx);
  vm.runInContext(gltfSource, ctx);
  const extract = ctx.gltfExtractScene as ExtractContext["gltfExtractScene"];
  assert.equal(typeof extract, "function", "gltfExtractScene is exported by the loader script");
  const meshoptViews: WeakMap<object, Uint8Array> = ctx.gltfMeshoptViews as WeakMap<object, Uint8Array>;
  const seedStatic: ((parsed: unknown) => void) | undefined = ctx.gltfSeedStaticGeometry as ((parsed: unknown) => void) | undefined;
  return {
    gltfExtractScene: extract,
    gltfCollectPointOverlay: ctx.gltfCollectPointOverlay as ExtractContext["gltfCollectPointOverlay"],
    seedMeshoptCache: (view: Record<string, unknown>, bytes: Uint8Array): void => {
      assert.ok(meshoptViews, "loader exposes its meshopt cache for the test");
      meshoptViews.set(view, bytes);
    },
    seedStaticGeometry: (parsed: DecodedGLB): void => {
      assert.equal(typeof seedStatic, "function", "loader exposes static-geometry seeding for the test");
      (seedStatic as (value: DecodedGLB) => void)(parsed);
    },
    setAggregateLimit: (bytes: number): void => {
      ctx.GLTF_MAX_AGGREGATE_DECODED_BYTES = bytes;
    },
    setInstanceLimit: (count: number): void => {
      ctx.GLTF_MAX_INSTANCES = count;
    },
  };
}

test("extraction rejects a node cycle with the offending document path", () => {
  const { gltfExtractScene } = extractContext();
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    nodes: [{ children: [1] }, { children: [0] }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => gltfExtractScene(doc, new ArrayBuffer(0)), /nodes\[1\]\.children\[0\].*cycle|cycle.*nodes\[1\]/);
});

test("extraction rejects aggregate decoded sizes over budget before reading accessors", () => {
  const ctx: ExtractContext = extractContext();
  ctx.setAggregateLimit(1000);
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    accessors: [
      { componentType: 5126, count: 100, type: "VEC3" },
      { componentType: 5126, count: 100, type: "VEC3" },
    ],
    nodes: [{}],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(0)), /aggregate.*1000|1000.*aggregate/);
});

test("extraction rejects mismatched EXT_mesh_gpu_instancing counts", () => {
  const { gltfExtractScene } = extractContext();
  const bin: ArrayBuffer = new ArrayBuffer(3 * 4 * 3 * 4);
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 24 },
      { buffer: 0, byteOffset: 24, byteLength: 36 },
      { buffer: 0, byteOffset: 60, byteLength: 36 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 2, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 3, type: "VEC3" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 2 } }] }],
    nodes: [
      {
        mesh: 0,
        extensions: {
          EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0, SCALE: 1 } },
        },
      },
    ],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => gltfExtractScene(doc, bin), /EXT_mesh_gpu_instancing.*count|instance counts/);
});

test("extraction rejects an invalid meshopt mode and filter combination with its document path", () => {
  const { gltfExtractScene } = extractContext();
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 32 }],
    bufferViews: [
      {
        buffer: 0,
        byteOffset: 0,
        byteLength: 32,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0, byteOffset: 0, byteLength: 32, count: 3, byteStride: 2, mode: "TRIANGLES", filter: "OCTAHEDRAL",
          },
        },
      },
    ],
    accessors: [{ bufferView: 0, componentType: 5123, count: 3, type: "SCALAR" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => gltfExtractScene(doc, new ArrayBuffer(32)), /bufferViews\[0\].*OCTAHEDRAL/);
});

// ---------------------------------------------------------------------------
// Round-2 review findings: preflight before decoding, declared bounds,
// planned allocation widths, bounded iterative node validation, instance
// validation, worker static extraction, and the shipped minified worker.

test("aggregate meshopt preflight rejects before the first codec call in both decoders", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const glb = buildGLB({ buffers: [{ byteLength: 32 }], bufferViews: Array(3).fill(compressedView()) }, new Uint8Array(32));
  for (const inline of [true, false]) {
    await assert.rejects(api.decodeGLB(glb.slice(0), { inline }), /aggregate.*bufferViews\[2\]|bufferViews\[2\].*aggregate/);
  }
  api.dispose();
});

test("decodeMeshoptBatch preflights aggregate size before any codec call", async () => {
  const control: FakeWorkerControl = newControl();
  const api: WorkerAPI = fakeWorkerAPI(control);
  const tasks = Array(3).fill({ count: 1 << 24, byteStride: 12, bytes: new Uint8Array(32), mode: "ATTRIBUTES" });
  for (const inline of [true, false]) await assert.rejects(api.decodeMeshoptBatch(tasks, { inline }), /tasks\[2\].*aggregate/);
  assert.equal(control.received, 0, "nothing was sent to the worker");
  api.dispose();
});

for (const inline of [false, true]) {
  test("queued batch snapshots tasks and metadata at admission, inline=" + inline, async () => {
    const control = newControl({ hold: true, budget: 8 });
    const api = fakeWorkerAPI(control);
    const blocker = api.decodeGLB(buildGLB({}, new Uint8Array()));
    const task = { count: 3, byteStride: 2, mode: "INDICES", bytes: Uint8Array.of(209, 0, 4, 4, 0, 0, 0, 0) };
    const tasks = [task];
    const pending = api.decodeMeshoptBatch(tasks, { inline });
    tasks.push({ ...task });
    task.byteStride = 4;
    await releaseAll(control);
    await blocker;
    const result = await pending;
    assert.equal(result.usedWorker, !inline);
    assert.deepEqual(result.decoded.map(b => b.byteLength), [6]);
    api.dispose();
  });
}

test("disposal settles active and queued work before a later caller recreates the worker", async () => {
  const control = newControl({ hold: true });
  const api = fakeWorkerAPI(control);
  const jobs = [1, 2, 3].map(() => api.decodeGLB(plainGLB(), { keepInput: true }));
  api.dispose();
  assert.equal(control.instances[0].terminated, true);
  assert.equal(control.instances.length, 1);
  assert.equal(control.urls, 1);
  assert.ok((await Promise.all(jobs)).every(result => !result.usedWorker));
  control.hold = false;
  assert.ok((await api.decodeGLB(plainGLB())).usedWorker);
  assert.equal(control.instances.length, 2);
  api.dispose();
});

test("decodeMeshoptBatch decodes identical valid tasks in worker and inline", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const fixture: any = fs.readFileSync(path.join(__dirname, "testdata", "meshopt", "cmp.glb"));
  const jsonLength: number = fixture.readUInt32LE(12);
  const json: any = JSON.parse(fixture.subarray(20, 20 + jsonLength).toString());
  const binOffset: number = 20 + jsonLength + 8;
  const tasks: { count: number; byteStride: number; bytes: Uint8Array; mode: string; filter?: string }[] = [];
  json.bufferViews.forEach((view: any) => {
    const ext: any = view.extensions?.EXT_meshopt_compression;
    if (!ext) return;
    const start: number = fixture.byteOffset + binOffset + (ext.byteOffset || 0);
    tasks.push({
      count: ext.count,
      byteStride: ext.byteStride,
      bytes: new Uint8Array(fixture.buffer.slice(start, start + ext.byteLength)),
      mode: ext.mode,
      filter: ext.filter || "NONE",
    });
  });
  assert.ok(tasks.length >= 3);
  const viaWorker = await api.decodeMeshoptBatch(tasks.map((t) => ({ ...t, bytes: t.bytes.slice() })));
  const viaInline = await api.decodeMeshoptBatch(tasks.map((t) => ({ ...t, bytes: t.bytes.slice() })), { inline: true });
  assert.equal(viaWorker.usedWorker, true);
  assert.equal(viaInline.usedWorker, false);
  assert.equal(viaWorker.decoded.length, viaInline.decoded.length);
  viaWorker.decoded.forEach((bytes: Uint8Array, i: number) => {
    assert.equal(digest(bytes), digest(viaInline.decoded[i]), "task " + i);
  });
  api.dispose();
});

test("meshopt ranges are checked against the declared buffer length, not BIN padding", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  // 26 physical bytes (BIN chunk padded to 28), declared buffer 25, view
  // compressed range 26: inside the chunk, outside the declaration.
  const glb: ArrayBuffer = buildGLB(
    {
      asset: { version: "2.0" },
      buffers: [{ byteLength: 25 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 12, extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: 0, byteLength: 26, count: 1, byteStride: 12, mode: "ATTRIBUTES", filter: "NONE" } } }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "VEC3" }],
    },
    new Uint8Array(26),
  );
  await assert.rejects(api.decodeGLB(glb.slice(0), { keepInput: true }), /bufferViews\[0\].*byteRange exceeds declared buffer/, "worker declared bounds");
  await assert.rejects(api.decodeGLB(glb.slice(0), { inline: true, keepInput: true }), /bufferViews\[0\].*byteRange exceeds declared buffer/, "inline declared bounds");
  api.dispose();
});

test("meshopt decoded size must match the parent bufferView declaration in both decoders", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const fixture: any = fs.readFileSync(path.join(__dirname, "testdata", "meshopt", "cmp.glb"));
  const jsonLength: number = fixture.readUInt32LE(12);
  const json: any = JSON.parse(fixture.subarray(20, 20 + jsonLength).toString());
  const binOffset: number = 20 + jsonLength;
  assert.ok(binOffset + 8 <= fixture.byteLength, "BIN chunk header within fixture");
  const binLength: number = fixture.readUInt32LE(binOffset);
  assert.equal(fixture.readUInt32LE(binOffset + 4), 0x004e4942, "BIN chunk type");
  assert.ok(binOffset + 8 + binLength <= fixture.byteLength, "BIN chunk payload within fixture");
  const bin: Uint8Array = new Uint8Array(fixture.buffer.slice(fixture.byteOffset + binOffset + 8, fixture.byteOffset + binOffset + 8 + binLength));
  const viewIndex: number = json.bufferViews.findIndex((view: any) => view.extensions?.EXT_meshopt_compression);
  assert.ok(viewIndex >= 0);
  json.bufferViews[viewIndex].byteLength = 4;
  const glb: ArrayBuffer = buildGLB(json, bin);
  await assert.rejects(api.decodeGLB(glb.slice(0), { keepInput: true }), new RegExp("bufferViews\\[" + viewIndex + "\\].*byteLength|decoded"), "worker parent consistency");
  await assert.rejects(api.decodeGLB(glb.slice(0), { inline: true, keepInput: true }), new RegExp("bufferViews\\[" + viewIndex + "\\].*byteLength|decoded"), "inline parent consistency");
  api.dispose();
});

test("conflicting meshopt parent stride fails in worker, inline and cached views", async () => {
  const api = fakeWorkerAPI(newControl());
  const file = fs.readFileSync(path.join(__dirname, "testdata", "meshopt", "out_cc.glb"));
  const parsed = await api.decodeGLB(Uint8Array.from(file).buffer);
  const view = (parsed.json.bufferViews as any[])[2];
  view.byteStride = 6;
  const error = /bufferViews\[2\].*byteStride/;
  for (const inline of [true, false]) {
    await assert.rejects(api.decodeGLB(buildGLB(parsed.json, new Uint8Array(parsed.binaryBuffer!)), { inline, extractStatic: true }), error);
  }
  const ctx = extractContext();
  ctx.seedMeshoptCache(view, parsed.meshoptDecoded[2]!);
  assert.throws(() => ctx.gltfExtractScene(parsed.json, parsed.binaryBuffer!), error);
  assert.throws(() => ctx.seedStaticGeometry(parsed), error);
  api.dispose();
});

test("extraction rejects a cached meshopt view whose size disagrees with its declaration", () => {
  const ctx: ExtractContext = extractContext();
  const view: Record<string, unknown> = {
    buffer: 0,
    byteOffset: 0,
    byteLength: 4,
    extensions: {
      EXT_meshopt_compression: { buffer: 0, byteOffset: 0, byteLength: 16, count: 1, byteStride: 12, mode: "ATTRIBUTES", filter: "NONE" },
    },
  };
  ctx.seedMeshoptCache(view, new Uint8Array(12));
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 16 }],
    bufferViews: [view],
    accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "VEC3" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(16)), /bufferViews\[0\]/);
});

test("animation channels pay for repeated reads of one sampler", () => {
  const ctx = extractContext();
  const channels = [{ sampler: 0, target: { node: 0, path: "translation" } }];
  const doc = { nodes: [{}], scenes: [{ nodes: [0] }],
    accessors: ["SCALAR", "VEC3"].map(type => ({ type, componentType: 5126, count: 8 })),
    animations: [{ samplers: [{ input: 0, output: 1 }], channels }] };
  ctx.setAggregateLimit(128);
  const read = () => ctx.gltfExtractScene(doc, new ArrayBuffer(0));
  assert.doesNotThrow(read);
  channels.push({ sampler: 0, target: { node: 0, path: "scale" } });
  assert.throws(read, /animations\[0\].*aggregate/);
  ctx.setAggregateLimit(256);
  assert.doesNotThrow(read);
  const packed = { ...doc, bufferViews: [{ byteLength: 128 }],
    accessors: doc.accessors.map((a, i) => ({ ...a, bufferView: 0, byteOffset: i * 32 })) };
  ctx.setAggregateLimit(128);
  assert.doesNotThrow(() => ctx.gltfExtractScene(packed, new ArrayBuffer(128)), "packed floats alias their source");
  const converted = { ...packed, accessors: packed.accessors.map(a => ({ ...a, componentType: 5121 })) };
  // 32 source bytes plus 128 bytes of Float32 conversions per channel.
  ctx.setAggregateLimit(160);
  assert.throws(() => ctx.gltfExtractScene(converted, new ArrayBuffer(128)), /animations\[0\].*aggregate/);
});

test("skin copies and synthesized inverse bind matrices count toward the budget", () => {
  const ctx = extractContext();
  const skin = { joints: [0, 1], inverseBindMatrices: 0 };
  const doc = { nodes: [{}, {}], scenes: [{ nodes: [0, 1] }], skins: [skin],
    bufferViews: [{ byteLength: 128 }],
    accessors: [{ bufferView: 0, type: "MAT4", componentType: 5126, count: 2 }] };
  const read = () => ctx.gltfExtractScene(doc, new ArrayBuffer(128));
  ctx.setAggregateLimit(256);
  assert.doesNotThrow(read);
  doc.skins.push(skin);
  assert.throws(read, /skins\[1\].*aggregate/);
  ctx.setAggregateLimit(128);
  assert.throws(read, /skins\[0\].*aggregate/);
  assert.throws(() => ctx.gltfExtractScene({ ...doc, accessors: [], bufferViews: [], skins: [{ joints: [0, 1] }, { joints: [0] }] },
    new ArrayBuffer(0)), /skins\[1\].*aggregate/);
});

for (const name of ["COLOR_0", "_POINT_SIZE"]) {
  test("point overlay charges per-node expansion without POSITION for " + name, () => {
    const ctx = extractContext();
    const width = name === "COLOR_0" ? 4 : 1;
    const doc = { nodes: [{ mesh: 0 }, { mesh: 0 }], scenes: [{ nodes: [0] }],
      meshes: [{ primitives: [{ mode: 0, attributes: { [name]: 0 } }] }],
      bufferViews: [{ byteLength: width * 8 }],
      accessors: [{ bufferView: 0, type: width === 4 ? "VEC4" : "SCALAR", componentType: 5121, count: 8 }] };
    ctx.setAggregateLimit(width * (8 + 32));
    const collect = () => ctx.gltfCollectPointOverlay!(doc, new ArrayBuffer(width * 8));
    assert.doesNotThrow(collect);
    doc.scenes[0].nodes.push(1);
    assert.throws(collect, /meshes\[0\].*aggregate/);
  });
}

test("aggregate budget charges normalized Float32 output, not source bytes", () => {
  const ctx: ExtractContext = extractContext();
  ctx.setAggregateLimit(39);
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 12 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 12 }],
    accessors: [{ bufferView: 0, componentType: 5121, count: 4, type: "VEC3", normalized: true }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(12)), /aggregate/);
});

test("aggregate budget charges interleaved Float32 copies and sparse results", () => {
  const interleaved: ExtractContext = extractContext();
  interleaved.setAggregateLimit(31);
  const interleavedDoc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 28 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 28, byteStride: 8 }],
    accessors: [{ bufferView: 0, componentType: 5123, count: 4, type: "VEC2" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => interleaved.gltfExtractScene(interleavedDoc, new ArrayBuffer(28)), /aggregate/, "interleaved 4xVEC2 reads as 32 Float32 bytes");

  const sparse: ExtractContext = extractContext();
  sparse.setAggregateLimit(100);
  const sparseDoc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 96 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 16 },
      { buffer: 0, byteOffset: 64, byteLength: 32 },
    ],
    accessors: [{
      bufferView: 0, componentType: 5126, count: 4, type: "VEC3",
      sparse: { count: 2, indices: { bufferView: 1, componentType: 5125 }, values: { bufferView: 2 } },
    }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => sparse.gltfExtractScene(sparseDoc, new ArrayBuffer(96)), /aggregate/, "base + sparse result copy + sparse data");
});

test("aggregate budget charges indexed expansion and instance matrices", () => {
  const expanded: ExtractContext = extractContext();
  expanded.setAggregateLimit(120);
  const expandDoc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 42 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => expanded.gltfExtractScene(expandDoc, new ArrayBuffer(42)), /aggregate/, "expansion copies positions, normals and uvs per corner");

  const instanced: ExtractContext = extractContext();
  instanced.setAggregateLimit(100);
  const instanceDoc: Record<string, unknown> = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 36 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 12 },
      { buffer: 0, byteOffset: 12, byteLength: 24 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 1, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 2, type: "VEC3" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } } }],
    scenes: [{ nodes: [0] }],
  };
  assert.throws(() => instanced.gltfExtractScene(instanceDoc, new ArrayBuffer(36)), /aggregate/, "instance matrices are charged");
});

test("node transform arrays require exact lengths and finite numbers in every decoder", async () => {
  const api = fakeWorkerAPI(newControl({ budget: 128 }));
  const ctx = extractContext();
  ctx.setAggregateLimit(128);
  const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const doc = { asset: { version: "2.0" }, nodes: [{}], scenes: [{ nodes: [0] }] };
  for (const node of [{ matrix }, { translation: [1, 2, 3], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }]) {
    doc.nodes[0] = node;
    ctx.gltfExtractScene(doc, new ArrayBuffer(0));
  }
  for (const node of [
    { matrix: 1024 }, { matrix: { length: 1024 } }, { matrix: matrix.slice(1) },
    { matrix: [...matrix.slice(1), "1"] }, { translation: [0, 0] },
    { rotation: [0, 0, 1] }, { scale: [1, null, 1] },
  ]) {
    doc.nodes[0] = node;
    const path = new RegExp("nodes\\[0\\]\\." + Object.keys(node)[0]);
    for (const inline of [false, true]) {
      await assert.rejects(api.decodeGLB(buildGLB(doc, new Uint8Array()), { inline }), path);
    }
    assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(0)), path);
  }
  doc.nodes[0] = { matrix: [...matrix.slice(1), Infinity] };
  assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(0)), /nodes\[0\]\.matrix/);
  api.dispose();
});

function interleavedPoints(): any {
  const doc = triangle();
  doc.buffers[0].byteLength = doc.bufferViews[0].byteLength = 160;
  doc.bufferViews[0].byteStride = 16;
  doc.accessors[0].count = 10;
  doc.meshes[0].primitives[0].mode = 0;
  return doc;
}

for (const mode of [0, 1]) {
  test("animated " + (mode ? "lines" : "points") + " reuse interleaved positions under an animated parent", () => {
    const doc = interleavedPoints();
    doc.meshes[0].primitives[0].mode = mode;
    doc.nodes.unshift({ children: [1], translation: [5, 0, 0] });
    doc.accessors.push(...["SCALAR", "VEC3"].map(type => ({ type, componentType: 5126, count: 1 })));
    doc.animations = [{ samplers: [{ input: 1, output: 2 }], channels: [{ sampler: 0, target: { node: 0, path: "translation" } }] }];
    const bin = new ArrayBuffer(160);
    new Float32Array(bin)[0] = 7;
    let streams = 0;
    const ctx = extractContext(new Proxy(Float32Array, {
      construct(target, args) {
        const array = Reflect.construct(target, args);
        if (array.length === 30) streams++;
        return array;
      },
    }));
    // Materialized, transformed and retained positions plus animation and world matrix,
    // and (for lines) ten point records and five segments.
    const budget = 3 * 120 + 16 + 64 + (mode ? 400 : 0);
    ctx.setAggregateLimit(budget - 1);
    assert.throws(() => ctx.gltfExtractScene(doc, bin), /aggregate/);
    ctx.setAggregateLimit(budget);
    const scene: any = ctx.gltfExtractScene(doc, bin);
    const entry = mode ? scene.objects[0] : scene.points[0];
    assert.equal(entry._nodeAnim.basePositions[0], 7);
    assert.equal(streams, 3, "only three position arrays fit the planned budget");
  });
}

test("node validation rejects malformed references, duplicates and deep chains without recursion", () => {
  const { gltfExtractScene } = extractContext();
  const base = (nodes: unknown, scenes: unknown): Record<string, unknown> => ({
    asset: { version: "2.0" },
    nodes,
    scenes,
  });
  assert.throws(
    () => gltfExtractScene(base([{ children: ["0"] }], [{ nodes: [0] }]), new ArrayBuffer(0)),
    /nodes\[0\]\.children\[0\]/,
    "string child reference",
  );
  assert.throws(
    () => gltfExtractScene(base([{ children: [99] }], [{ nodes: [0] }]), new ArrayBuffer(0)),
    /nodes\[0\]\.children\[0\].*99|99/,
    "out-of-range child",
  );
  assert.throws(
    () => gltfExtractScene(base([{}], [{ nodes: [99] }]), new ArrayBuffer(0)),
    /scenes\[0\]\.nodes\[0\]/,
    "out-of-range root",
  );
  assert.throws(
    () => gltfExtractScene(base([{ children: [1, 1] }, {}], [{ nodes: [0] }]), new ArrayBuffer(0)),
    /duplicate|nodes\[0\]\.children\[1\]/,
    "duplicate child reference",
  );
  const deep: Record<string, unknown>[] = [];
  for (let i = 0; i < 5000; i++) deep.push(i + 1 < 5000 ? { children: [i + 1] } : {});
  assert.throws(
    () => gltfExtractScene(base(deep, [{ nodes: [0] }]), new ArrayBuffer(0)),
    /depth|nodes\[1024\]|exceeds/,
    "deep chain hits the explicit depth limit, not the call stack",
  );
  const doubling: Record<string, unknown>[] = [{ children: [1, 1] }];
  for (let i = 1; i < 14; i++) doubling.push({ children: [i + 1, i + 1] });
  doubling.push({});
  assert.throws(
    () => gltfExtractScene(base(doubling, [{ nodes: [0] }]), new ArrayBuffer(0)),
    /duplicate|nodes\[0\]\.children\[1\]/,
    "repeated edges cannot multiply extraction work",
  );
});

test("point overlay collection applies the same bounded node validation", () => {
  const ctx: ExtractContext = extractContext();
  assert.equal(typeof ctx.gltfCollectPointOverlay, "function", "overlay collector is exposed");
  const deep: Record<string, unknown>[] = [];
  for (let i = 0; i < 5000; i++) deep.push(i + 1 < 5000 ? { children: [i + 1] } : {});
  const doc: Record<string, unknown> = { asset: { version: "2.0" }, nodes: deep, scenes: [{ nodes: [0] }] };
  assert.throws(() => (ctx.gltfCollectPointOverlay as (d: Record<string, unknown>, b: ArrayBuffer) => unknown)(doc, new ArrayBuffer(0)), /depth|exceeds/);
});

test("instance validation covers color streams, accessor shapes and the maximum count", () => {
  const makeDoc = (attributes: Record<string, number>, accessors: Record<string, unknown>[]): Record<string, unknown> => {
    const views: Record<string, unknown>[] = accessors.map((accessor: Record<string, unknown>, i: number) => ({
      buffer: 0,
      byteOffset: i * 48,
      byteLength: 48,
    }));
    return {
      asset: { version: "2.0" },
      buffers: [{ byteLength: 48 * accessors.length }],
      bufferViews: views,
      accessors,
      meshes: [{ primitives: [{ attributes: { POSITION: accessors.length - 1 } }] }],
      nodes: [{ mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes } } }],
      scenes: [{ nodes: [0] }],
    };
  };
  const vec3 = { bufferView: 0, componentType: 5126, count: 2, type: "VEC3" };
  const color1 = { bufferView: 1, componentType: 5126, count: 1, type: "VEC3" };
  const position = { bufferView: 2, componentType: 5126, count: 1, type: "VEC3" };

  const colorDoc: Record<string, unknown> = makeDoc({ TRANSLATION: 0, _COLOR_0: 1 }, [vec3, color1, position]);
  assert.throws(
    () => extractContext().gltfExtractScene(colorDoc, new ArrayBuffer(144)),
    /nodes\[0\]\.extensions\.EXT_mesh_gpu_instancing\.attributes\._COLOR_0.*count|_COLOR_0.*instance/,
    "color count mismatch names the attribute path",
  );

  const vec4Doc: Record<string, unknown> = makeDoc({ TRANSLATION: 0 }, [{ ...vec3, type: "VEC4" }, position]);
  assert.throws(
    () => extractContext().gltfExtractScene(vec4Doc, new ArrayBuffer(96)),
    /nodes\[0\]\.extensions\.EXT_mesh_gpu_instancing\.attributes\.TRANSLATION.*VEC3|TRANSLATION.*type/,
    "VEC4 translation is rejected by shape",
  );

  const ctx: ExtractContext = extractContext();
  ctx.setInstanceLimit(2);
  const overDoc: Record<string, unknown> = makeDoc({ TRANSLATION: 0 }, [{ ...vec3, count: 3 }, position]);
  assert.throws(
    () => ctx.gltfExtractScene(overDoc, new ArrayBuffer(96)),
    /nodes\[0\]\.extensions\.EXT_mesh_gpu_instancing\.attributes\.TRANSLATION.*maximum|exceed/,
    "maximum instance count names the path",
  );
});

test("static geometry extracted in the worker matches inline extraction digests and feeds the loader", async () => {
  const api: WorkerAPI = fakeWorkerAPI(newControl());
  const fixture: any = fs.readFileSync(path.join(__dirname, "testdata", "meshopt", "cmp.glb"));
  const fresh = (): ArrayBuffer => fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength) as ArrayBuffer;
  const viaWorker: DecodedGLB = await api.decodeGLB(fresh(), { keepInput: true, extractStatic: true });
  const viaInline: DecodedGLB = await api.decodeGLB(fresh(), { inline: true, keepInput: true, extractStatic: true });
  assert.equal(viaWorker.usedWorker, true);
  assert.ok(viaWorker.staticGeometry && viaWorker.staticGeometry.length >= 1, "worker returned static geometry");
  assert.ok(viaInline.staticGeometry && viaInline.staticGeometry.length >= 1, "inline returned static geometry");
  const workerEntry: StaticEntry = (viaWorker.staticGeometry as StaticEntry[])[0];
  const inlineEntry: StaticEntry = (viaInline.staticGeometry as StaticEntry[])[0];
  assert.equal(workerEntry.mesh, inlineEntry.mesh);
  assert.equal(workerEntry.primitive, inlineEntry.primitive);
  for (const field of ["positions", "normals", "uvs", "uvs1", "colors", "indices", "tangents", "joints", "weights"] as const) {
    const a: Float32Array | Uint32Array | null = workerEntry[field];
    const b: Float32Array | Uint32Array | null = inlineEntry[field];
    if (!a && !b) continue;
    assert.ok(a && b, field + " present on both paths");
    assert.equal((a as Float32Array).length, (b as Float32Array).length, field + " length");
    assert.equal(digest(new Uint8Array((a as Float32Array).buffer, (a as Float32Array).byteOffset, (a as Float32Array).byteLength)), digest(new Uint8Array((b as Float32Array).buffer, (b as Float32Array).byteOffset, (b as Float32Array).byteLength)), field + " digest");
  }

  const seededCtx: ExtractContext = extractContext();
  seededCtx.seedStaticGeometry(viaWorker);
  const seededScene: { objects: any[] } = seededCtx.gltfExtractScene(viaWorker.json, viaWorker.binaryBuffer as ArrayBuffer);
  const plainCtx: ExtractContext = extractContext();
  const plainScene: { objects: any[] } = plainCtx.gltfExtractScene(viaInline.json, viaInline.binaryBuffer as ArrayBuffer);
  assert.ok(seededScene.objects.length >= 1 && plainScene.objects.length >= 1);
  assert.deepEqual(geometryDigests(seededScene), geometryDigests(plainScene));
  api.dispose();
});

test("the shipped minified glTF chunk runs its worker against valid and malformed fixtures", async (t: any) => {
  const { readBuilt, builtFile } = require("./built-runtime.mts") as {
    readBuilt: (name: string, encoding?: string | null) => string;
    builtFile: (name: string) => string;
  };
  const chunk: string = readBuilt("bootstrap-feature-scene3d-gltf.js");
  assert.ok(chunk.includes("__gosx_scene3d_gltf_worker"), "shipped chunk contains the worker host");
  const control: FakeWorkerControl = newControl();
  const api: WorkerAPI = fakeWorkerAPI(control, chunk, "");
  const fixture: any = fs.readFileSync(path.join(__dirname, "testdata", "meshopt", "cmp.glb"));
  const input: ArrayBuffer = fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength);
  const valid = await api.decodeGLB(input.slice(0), { extractStatic: true });
  assert.equal(valid.usedWorker, true);
  assert.ok(valid.meshoptDecoded.some(Boolean));
  assert.ok(valid.staticGeometry?.length, "minified worker returned static streams");
  const seeded = extractContext();
  seeded.seedStaticGeometry(valid);
  const actual = seeded.gltfExtractScene(valid.json, valid.binaryBuffer!);
  const reference = await loadFixture(input).result;
  assert.deepEqual(geometryDigests(actual), geometryDigests(reference));
  // The compressed sphere has no colors, skin or second UV set. Exercise
  // those streams, the BIN offsets and reuse of one backing store as well.
  const rich = skinnedTriangle();
  const decoded = await api.decodeGLB(rich.slice(0), { extractStatic: true });
  assert.ok(decoded.usedWorker);
  const entry = decoded.staticGeometry![0];
  assert.equal(entry.positions?.buffer, decoded.binaryBuffer);
  assert.equal(entry.normals?.buffer, decoded.binaryBuffer);
  seeded.seedStaticGeometry(decoded);
  const streams = geometryDigests(seeded.gltfExtractScene(decoded.json, decoded.binaryBuffer!));
  assert.deepEqual(Object.keys(streams[0]).sort(), [
    "colors", "indices", "joints", "normals", "positions", "tangents", "uvs", "uvs1", "weights",
  ]);
  assert.deepEqual(streams, geometryDigests(await loadFixture(rich).result));
  for (const [suffix, target] of [["", 99154], [".gz", 34300], [".br", 31445]] as const) {
    const size = fs.statSync(builtFile("bootstrap-feature-scene3d-gltf.js" + suffix)).size;
    t.diagnostic("glTF " + (suffix || "raw") + " bytes " + size);
    assert.ok(size <= target + Math.ceil(target * 0.05));
  }
  const malformed: ArrayBuffer = malformedMeshoptGLB(
    { buffer: 0, byteOffset: 0, byteLength: 4096, count: 1, byteStride: 12, mode: "ATTRIBUTES", filter: "NONE" },
    64,
  );
  await assert.rejects(api.decodeGLB(malformed, { keepInput: true }), /bufferViews\[0\]/, "shipped worker rejects malformed fixture");
  api.dispose();
});

// Hydration wiring: loadSceneModelAsset passes a refcounted signal and the
// mount scope to the glTF loader, preserving shared loads for live consumers.

type HydrationLoaderCall = {
  src: string;
  signal: AbortSignal | null;
  scope: unknown;
  release: () => void;
};

function hydrationContext(loadGLTF?: (src: string, variant: unknown, retain: unknown, options: DecodeOptions) => Promise<any>): {
  load: (src: string, meta: Record<string, unknown>) => Promise<any>;
  calls: HydrationLoaderCall[];
  warnings: string[];
  hydrate: (state: any, models: any[]) => Promise<any>;
} {
  const warnings: string[] = [];
  const calls: HydrationLoaderCall[] = [];
  const loader = (src: string, _variant: unknown, _retain: unknown, options?: { signal?: AbortSignal; scope?: unknown }): Promise<unknown> => {
    let release: () => void = (): void => undefined;
    const held: Promise<unknown> = new Promise<unknown>((resolve: (v: unknown) => void) => {
      release = (): void => resolve({ objects: [{ id: "o1" }], points: [], labels: [], sprites: [], html: [], lights: [], animations: [], skins: [], nodes: [] });
    });
    const signal: AbortSignal | null = options?.signal || null;
    calls.push({ src, signal, scope: options?.scope ?? null, release });
    if (signal) {
      return Promise.race([
        held,
        new Promise<never>((_resolve: (v: never) => void, reject: (e: unknown) => void) => {
          if (signal.aborted) reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          else signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        }),
      ]);
    }
    return held;
  };
  const cache: Map<string, Promise<any>> = new Map<string, Promise<any>>();
  const noop: () => undefined = (): undefined => undefined;
  const hostObj: Record<string, unknown> = {
    ensureGLTFFeatureLoaded: async (): Promise<unknown> => ({ sceneLoadGLTFModel: loadGLTF || loader, gltfSceneToModelAsset: (scene: unknown) => scene }),
    sceneModelWithAssetFit: (model: unknown) => model,
    normalizeScenePointsEntry: (point: unknown) => point,
    sceneModelHydrationOutcome: (_counts: unknown, _gen: number, status: string) => status,
    ensureAnimationFeatureLoaded: async (): Promise<never> => { throw new Error("unused"); },
    sceneModelAssetCache: cache,
    sceneModelAssetReady: new Set<string>(),
    sceneModelHydrationIsCurrent: (meta: any): boolean => !meta?.state || meta.state._modelHydrationGeneration === meta.generation,
    publishSceneModelAssetStatus: noop,
    publishSceneModelHydrationStatus: noop,
    gosxSceneEmit: (level: string, event: string) => { if (level === "warn") warnings.push(event); },
    sceneModelFinalizeBounds: (): null => null,
    sceneInstancedGLBTints: new WeakMap(),
  };
  const host: any = new Proxy(hostObj, {
    get: (target: Record<string, unknown>, prop: string): unknown => (prop in target ? target[prop] : noop),
  });
  const windowObj: Record<string, unknown> = { location: { href: "https://example.test/" } };
  const ctx: Record<string, unknown> = {
    window: windowObj,
    console: { ...console, warn: (message: string) => { warnings.push(message); } },
    AbortController,
    Map, Set, WeakMap, Promise, Math, JSON, Number, Object, Array, Error, String, Boolean, isFinite,
    Uint8Array, Float32Array, ArrayBuffer, DataView, TextDecoder,
  };
  vm.createContext(ctx);
  vm.runInContext(transpile("model-hydration.ts"), ctx);
  const api: any = (windowObj.__gosx_scene3d_model_hydration_api as any).create(host);
  return {
    load: (src: string, meta: Record<string, unknown>): Promise<any> => api.loadSceneModelAsset(src, (meta.state as any)?._modelStatusMount, meta) as Promise<any>,
    hydrate: (state: any, models: any[]) => api.hydrateGeneration(state, state._modelHydrationGeneration, models, {}) as Promise<any>,
    calls,
    warnings,
  };
}

test("hydration cancellation reaches the loader only when the last live consumer cancels", async () => {
  const sole = hydrationContext();
  const soleController: AbortController = new AbortController();
  const state: Record<string, unknown> = { _modelHydrationGeneration: 1 };
  const soleLoad: Promise<any> = sole.load("/sole.glb", { signal: soleController.signal, state, scope: state });
  await tick();
  assert.equal(sole.calls.length, 1);
  assert.ok(sole.calls[0].signal, "loader received a signal");
  assert.equal(sole.calls[0].scope, state, "loader received the mount scope");
  soleController.abort();
  const soleAsset: any = await soleLoad;
  assert.equal(sole.calls[0].signal?.aborted, true, "shared loader aborted with its sole consumer");
  assert.equal(soleAsset.objects.length, 0, "aborted load reports the empty error asset, not a hang");

  const shared = hydrationContext();
  const first: AbortController = new AbortController();
  const second: AbortController = new AbortController();
  const loadA: Promise<any> = shared.load("/shared.glb", { signal: first.signal });
  const loadB: Promise<any> = shared.load("/shared.glb", { signal: second.signal });
  await tick();
  assert.equal(shared.calls.length, 1, "one shared underlying load");
  first.abort();
  await tick();
  assert.equal(shared.calls[0].signal?.aborted, false, "second live consumer keeps the shared load alive");
  shared.calls[0].release();
  const [assetA, assetB]: any[] = await Promise.all([loadA, loadB]);
  assert.equal(assetA.objects.length, 1);
  assert.equal(assetB.objects.length, 1);
});

test("hydration generation replacement cancels superseded generation loads", async () => {
  const h = hydrationContext();
  const state: Record<string, unknown> = { _modelHydrationGeneration: 1 };
  const gen1: Promise<any> = h.load("/gen.glb", { state, generation: 1 });
  await tick();
  assert.equal(h.calls.length, 1);
  state._modelHydrationGeneration = 2;
  const gen2: Promise<any> = h.load("/gen.glb", { state, generation: 2 });
  await tick();
  assert.equal(h.calls.length, 1, "generation 2 joins the shared load");
  assert.equal(h.calls[0].signal?.aborted, false, "live generation 2 keeps the shared load");
  state._modelHydrationGeneration = 3;
  const gen3: Promise<any> = h.load("/other.glb", { state, generation: 3 });
  await tick();
  assert.equal(h.calls[0].signal?.aborted, true, "superseding generation 3 cancels generation 2's sole-consumer load");
  h.calls[0].release();
  h.calls[1].release();
  await Promise.all([gen1, gen2, gen3]);
  assert.deepEqual(h.warnings, []);
});

test("genuine load failures warn and allow a retry", async () => {
  const h = hydrationContext(async () => { throw new Error("decode failed"); });
  for (let attempt = 0; attempt < 2; attempt++) {
    await h.load("/broken.glb", {});
    assert.match(h.warnings.shift() || "", /failed to load/);
    assert.equal(h.warnings.shift(), "model-asset-load-failed");
  }
});

function compressedView(count: any = 1 << 24, byteStride = 12, mode = "ATTRIBUTES"): any {
  return { byteLength: count * byteStride, extensions: {
    EXT_meshopt_compression: { buffer: 0, byteLength: 32, count, byteStride, mode },
  } };
}

function triangle(): any {
  return {
    asset: { version: "2.0" }, buffers: [{ byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }],
  };
}

function skinnedTriangle(): ArrayBuffer {
  const doc = triangle();
  const bytes = new Uint8Array(256);
  new Float32Array(bytes.buffer, 0, 9).set([0,0,0, 1,0,0, 0,1,0]);
  doc.buffers[0].byteLength = bytes.length;
  const prim = doc.meshes[0].primitives[0];
  let offset = 36;
  function stream(type: string, values: Float32Array | Uint8Array): number {
    const id = doc.accessors.length;
    doc.bufferViews.push({ buffer: 0, byteLength: values.byteLength, byteOffset: offset });
    doc.accessors.push({ bufferView: id, type, componentType: values instanceof Float32Array ? 5126 : 5121, count: 3 });
    bytes.set(new Uint8Array(values.buffer), offset);
    offset += values.byteLength;
    return id;
  }
  Object.assign(prim.attributes, {
    NORMAL: stream("VEC3", new Float32Array([0,0,1, 0,0,1, 0,0,1])),
    TANGENT: stream("VEC4", new Float32Array([1,0,0,1, 1,0,0,1, 1,0,0,1])),
    TEXCOORD_0: stream("VEC2", new Float32Array([0,0, 1,0, 0,1])),
    TEXCOORD_1: stream("VEC2", new Float32Array([1,1, 0,1, 1,0])),
    COLOR_0: stream("VEC3", new Float32Array([1,0,0, 0,1,0, 0,0,1])),
    JOINTS_0: stream("VEC4", new Uint8Array(12)),
    WEIGHTS_0: stream("VEC4", new Uint8Array([255,0,0,0, 255,0,0,0, 255,0,0,0])),
  });
  doc.accessors[prim.attributes.WEIGHTS_0].normalized = true;
  prim.indices = stream("SCALAR", new Uint8Array([0,1,2]));
  prim.material = 0;
  doc.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, occlusionTexture: { index: 1, texCoord: 1 } }];
  doc.textures = [{ source: 0 }, { source: 1 }];
  doc.images = [{ uri: "base.png" }, { uri: "ao.png" }];
  doc.nodes[0].skin = 0;
  doc.nodes.push({});
  doc.scenes[0].nodes.push(1);
  doc.skins = [{ joints: [1] }];
  return buildGLB(doc, bytes);
}

function geometryDigests(scene: any): any[] {
  return Array.from(scene.objects, (o: any) => {
    const streams: Record<string, string> = {};
    for (const [name, value] of Object.entries(o.vertices)) {
      if (ArrayBuffer.isView(value)) streams[name] = digest(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
    return streams;
  });
}

function loadFixture(input: ArrayBuffer, worker?: WorkerAPI, external?: ArrayBuffer): { fetches: string[]; result: Promise<any> } {
  const fetches: string[] = [];
  const window = { location: { href: "https://example.test/" }, __gosx_scene3d_gltf_worker: worker };
  const fetch = async (url: string): Promise<any> => {
    fetches.push(url);
    return { ok: true, arrayBuffer: async () => (url.endsWith(".bin") ? external! : input).slice(0) };
  };
  const load = new Function("window", "fetch", "loadManifest",
    [sceneMathSource, meshoptSource, gltfSource, "return sceneLoadGLTFModel;"].join("\n"))(window, fetch, () => null);
  return { fetches, result: load("https://example.test/m.glb") as Promise<any> };
}

for (const inline of [true, false]) {
  const route = inline ? "inline" : "worker";
  test(route + " defers mixed-buffer geometry and rejects BIN padding and invalid offsets", async () => {
    const api = fakeWorkerAPI(newControl({ noWorker: inline }));
    const doc = triangle();
    doc.buffers.push({ uri: "external.bin", byteLength: 36 });
    doc.bufferViews[0].buffer = 1;
    doc.bufferViews.push({ buffer: 0, byteLength: 36 });
    doc.accessors.push({ ...doc.accessors[0], bufferView: 1 });
    doc.meshes[0].primitives[0].attributes.NORMAL = 1;
    const external = new Float32Array([0,0,0, 1,0,0, 0,1,0]).buffer;
    const input = buildGLB(doc, new Uint8Array(36));
    const ref = await loadFixture(input, undefined, external).result;
    const loaded = await loadFixture(input, api, external).result;
    assert.deepEqual(geometryDigests(loaded), geometryDigests(ref));
    const padded = triangle();
    padded.buffers[0].byteLength = 35;
    await assert.rejects(api.decodeGLB(buildGLB(padded, new Uint8Array(35)), { extractStatic: true }), /bufferView.*0/);
    const bad = triangle();
    bad.accessors[0].byteOffset = -4;
    await assert.rejects(api.decodeGLB(buildGLB(bad, new Uint8Array(36)), { extractStatic: true }), /accessor.*0.*byteOffset/);
    api.dispose();
  });

  test(route + " checks ordinary views, accessors and sparse ranges before bad codec headers", async () => {
    const api = fakeWorkerAPI(newControl());
    const doc = triangle();
    doc.meshes[0].primitives[0].mode = 0; // Range probes use one or two vertices.
    doc.bufferViews.push(compressedView(1));
    const reject = async (error: RegExp): Promise<void> => {
      await assert.rejects(api.decodeGLB(buildGLB(doc, new Uint8Array(36)), { inline }), error);
    };
    const view = doc.bufferViews[0], a = doc.accessors[0];
    view.byteLength++;
    await reject(/bufferView.*0.*bounds/);
    view.byteLength--;
    a.byteOffset = 4;
    await reject(/accessor.*0.*bounds/);
    a.count = 2;
    a.byteOffset = 1;
    await reject(/accessor.*0.*unaligned/);
    a.byteOffset = 0;
    view.byteStride = 10;
    await reject(/bufferView.*0.*byteStride/);
    view.byteStride = 256;
    a.count = 1;
    await reject(/bufferView.*0.*byteStride/);
    a.bufferView = 1;
    await reject(/bufferView.*0.*byteStride/);
    a.bufferView = 0;
    a.count = 2;
    delete view.byteStride;
    a.sparse = { count: 1, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 0, byteOffset: 28 } };
    await reject(/accessor.*0.*sparse values.*bounds/);
    delete a.sparse;
    a.bufferView = 1;
    await reject(/accessor.*0.*bounds/);
    api.dispose();
  });

  test(route + " preflights combined costs, graphs and later meshopt metadata before bad codec headers", async () => {
    const api = fakeWorkerAPI(newControl());
    const reject = async (doc: any, error: RegExp): Promise<void> => {
      const json = { buffers: [{ byteLength: 32 }], bufferViews: [compressedView()], ...doc };
      await assert.rejects(api.decodeGLB(buildGLB(json, new Uint8Array(32)), { inline, extractStatic: true }), error);
    };
    const accessor = { count: (1 << 24) - 1, type: "VEC3", componentType: 5126 };
    await reject({ accessors: [accessor, accessor] }, /aggregate/);
    await reject({ accessors: [{ ...accessor, count: 1 << 25 }] }, /accessors\[0\].*budget/);
    await reject({ nodes: [{ children: [0] }] }, /nodes\[0\].*cycle/);
    await reject({ nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], accessors: [accessor],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] }, /primitives\[0\].*aggregate/);
    await reject({ nodes: [{ extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0 } } } }],
      accessors: [accessor] }, /nodes\[0\].*TRANSLATION.*maximum/);
    for (const invalid of [compressedView("3"), compressedView(3, 7), compressedView(4, 2, "TRIANGLES")]) {
      await reject({ bufferViews: [compressedView(1), invalid] }, /bufferViews\[1\].*(count|stride|byteStride)/i);
    }
    api.dispose();
  });

  test(route + " and ordinary extraction reject bad indices and inconsistent attributes with both paths", async () => {
    const api = fakeWorkerAPI(newControl());
    const bin = new Uint8Array(40);
    bin.set([0, 1, 3], 36);
    const doc = triangle();
    doc.buffers[0].byteLength = 40;
    doc.bufferViews.push({ buffer: 0, byteOffset: 36, byteLength: 3 });
    doc.accessors.push({ bufferView: 1, type: "SCALAR", componentType: 5121, count: 3 });
    const prim = doc.meshes[0].primitives[0];
    prim.indices = 1;
    const check = async (error: RegExp): Promise<void> => {
      assert.throws(() => extractContext().gltfExtractScene(doc, bin.buffer), error);
      await assert.rejects(api.decodeGLB(buildGLB(doc, bin), { inline, extractStatic: true }), error);
    };
    const path = /meshes\[0\].primitives\[0\].indices.*accessors\[1\]/;
    await check(path);
    prim.attributes.NORMAL = 0;
    await check(path);
    doc.accessors[1].componentType = 5126;
    await check(path);
    doc.accessors[1].componentType = 5121;
    doc.accessors[1].type = "VEC2";
    await check(path);
    delete prim.indices;
    doc.accessors[1].count = 2;
    prim.attributes.TEXCOORD_0 = 1;
    await check(/primitives\[0\].*TEXCOORD_0.*accessors\[1\]/);
    api.dispose();
  });

  test(route + " loader never retries asset errors containing transport words or empty inputs", async () => {
    const api = fakeWorkerAPI(newControl({ noWorker: inline }));
    const malformed = malformedMeshoptGLB({ buffer: 0, byteLength: 32, count: 1, byteStride: 12, mode: "detached" }, 32);
    for (const bytes of [malformed, new ArrayBuffer(0)]) {
      const attempt = loadFixture(bytes, api);
      await assert.rejects(attempt.result, /detached|empty/);
      assert.equal(attempt.fetches.length, 1);
    }
    api.dispose();
  });
}

function pointLoader(api: WorkerAPI, fetch: (url: string, options: any) => Promise<any>): any {
  const window = { location: { href: "https://example.test/" }, __gosx_scene3d_gltf_worker: api };
  return new Function("window", "fetch", "loadManifest",
    [sceneMathSource, meshoptSource, gltfSource, "return sceneLoadGLTFModel;"].join("\n"))(window, fetch, () => null);
}

for (const noWorker of [false, true]) {
  const route = noWorker ? "inline" : "worker";
  test(route + " charges retained matrices for every animated fallback primitive", async () => {
    const doc = triangle();
    doc.accessors[0].count = 1;
    doc.accessors.push({ type: "VEC3", componentType: 5126, count: 10 },
      { type: "SCALAR", componentType: 5126, count: 1 });
    doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } };
    doc.animations = [{ samplers: [{ input: 2, output: 0 }], channels: [{ sampler: 0, target: { node: 0, path: "translation" } }] }];
    doc.meshes[0].primitives = Array(4).fill({ mode: 0, attributes: { POSITION: 0 } });
    const api = fakeWorkerAPI(newControl({ noWorker, budget: 2500 }));
    const decode = () => api.decodeGLB(buildGLB(doc, new Uint8Array(36)), { extractStatic: true });
    try {
      await assert.rejects(decode(), /primitives\[0\].*aggregate/);
      doc.accessors[1].count = 1;
      await decode();
    } finally {
      api.dispose();
    }
  });

  for (const order of [[2, 0, 1], [2, 0, 2, 1]]) {
    test(route + " indexed point overlay gathers all streams " + order, async () => {
      const doc = triangle();
      doc.buffers[0].byteLength = 88;
      doc.bufferViews.push({ buffer: 0, byteOffset: 36, byteLength: 36 },
        { buffer: 0, byteOffset: 72, byteLength: 12 }, { buffer: 0, byteOffset: 84, byteLength: order.length });
      doc.accessors.push({ ...doc.accessors[0], bufferView: 1 },
        { bufferView: 2, componentType: 5126, count: 3, type: "SCALAR" },
        { bufferView: 3, componentType: 5121, count: order.length, type: "SCALAR" });
      doc.meshes[0].primitives = [{ mode: 0, attributes: { POSITION: 0, COLOR_0: 1, _POINT_SIZE: 2 }, indices: 3 }];
      const bytes = new Uint8Array(88);
      bytes.set(order, 84);
      const base = buildGLB(doc, bytes);
      doc.extras = { gosx: { baseSrc: "base.glb" } };
      const colors = [[1,0,0], [0,1,0], [0,0,1]];
      new Float32Array(bytes.buffer).set([1,0,0, 2,0,0, 3,0,0, ...colors.flat(), 4,5,6]);
      async function load(budget: number): Promise<any> {
        const api = fakeWorkerAPI(newControl({ noWorker, budget }));
        const loader = pointLoader(api, async url => ({ ok: true,
          arrayBuffer: async () => url.endsWith("base.glb") ? base.slice(0) : buildGLB(doc, bytes) }));
        try {
          return await loader("https://example.test/overlay.glb");
        } finally {
          api.dispose();
        }
      }
      // Packed input plus transformed and gathered streams for both passes.
      const limit = 84 + order.length + 2 * (3 + order.length) * 32;
      const [point] = (await load(limit)).points;
      assert.equal(point.count, order.length);
      assert.deepEqual([...point.positions], order.flatMap(i => [i + 1, 0, 0]));
      assert.deepEqual([...point.colors], order.flatMap(i => [...colors[i], 1]));
      assert.deepEqual([...point.sizes], order.map(i => i + 4));
      await assert.rejects(load(limit - 1), /primitives\[0\].*aggregate/);
      delete doc.meshes[0].primitives[0].attributes.POSITION;
      const [partial] = (await load(limit)).points;
      assert.deepEqual([...partial.colors], [...point.colors]);
      assert.deepEqual([...partial.sizes], [...point.sizes]);
      assert.ok(partial.positions.every((value: number) => value === 0));
      bytes[84] = 3;
      await assert.rejects(load(limit), /indices.*out of range/);
    });
  }

  test("full point overlays share a single budget across both passes " + (noWorker ? "inline" : "in worker"), async () => {
    const overlay = interleavedPoints();
    overlay.extras = { gosx: { baseSrc: "base.glb" } };
    const base = triangle();
    base.meshes[0].name = "base";
    base.meshes[0].primitives[0].mode = 0;
    async function load(budget: number): Promise<any> {
      const api = fakeWorkerAPI(newControl({ noWorker, budget }));
      const loader = pointLoader(api, async url => {
        const doc = url.endsWith("base.glb") ? base : overlay;
        return { ok: true, arrayBuffer: async () => buildGLB(doc, new Uint8Array(doc.buffers[0].byteLength)) };
      });
      try {
        return await loader("https://example.test/overlay.glb");
      } finally {
        api.dispose();
      }
    }
    // Each pass materializes and transforms ten VEC3 positions.
    await assert.rejects(load(240), /meshes\[0\].*aggregate/);
    await assert.rejects(load(479), /meshes\[0\].*aggregate/);
    assert.equal((await load(480)).points.length, 2);
  });
}

test("overlay and resolved base use the same scheduled decoder and recover the base URL", async () => {
  const control = newControl({ hold: true });
  const api = fakeWorkerAPI(control);
  const overlay = triangle(), base = triangle();
  overlay.extras = { gosx: { baseSrc: "../base.glb" } };
  overlay.meshes[0].primitives[0] = { mode: 0, attributes: { COLOR_0: 0 } };
  base.meshes[0].primitives[0].mode = 0;
  const urls: string[] = [];
  const controller = new AbortController(), scope = {};
  const load = pointLoader(api, async (url, options) => {
    assert.equal(options.signal, controller.signal);
    urls.push(url);
    const data = url.endsWith("base.glb") ? base : overlay;
    return { ok: true, arrayBuffer: async () => buildGLB(data, new Uint8Array(36)) };
  });
  const result = load("https://example.test/dir/colors.glb", null, false, { scope, signal: controller.signal });
  await tick();
  control.instances[0].releaseNext();
  await tick();
  assert.equal(control.received, 2);
  const behindBase = api.decodeGLB(plainGLB(), { scope });
  assert.equal(control.received, 2);
  control.instances[0].triggerError();
  await behindBase;
  assert.equal((await result).points[0].colors.length, 12);
  assert.deepEqual(urls, ["https://example.test/dir/colors.glb", "https://example.test/base.glb", "https://example.test/base.glb"]);
  api.dispose();
});

test("waiting hydration loads can cancel without fetching or blocking a different mount", async () => {
  const h = hydrationContext(), scope = {};
  const held = Array.from({ length: 4 }, (_, i) => h.load("/held-" + i + ".glb", { scope }));
  const controller = new AbortController();
  const canceled = h.load("/waiting.glb", { scope, signal: controller.signal });
  const other = h.load("/other.glb", { scope: {} });
  await tick();
  controller.abort();
  await canceled;
  assert.deepEqual(h.calls.map(c => c.src), ["/held-0.glb", "/held-1.glb", "/held-2.glb", "/held-3.glb", "/other.glb"]);
  const retry = h.load("/waiting.glb", { scope });
  h.calls[0].release();
  await tick();
  assert.equal(h.calls[5].src, "/waiting.glb");
  for (const c of h.calls) c.release();
  await Promise.all([...held, other, retry]);
});

test("hydration commits all 70 models with a held worker and a reordered generation", async () => {
  const control = newControl({ hold: true });
  const api = fakeWorkerAPI(control);
  const doc = triangle();
  doc.meshes[0].primitives[0].mode = 0;
  const fetched: string[] = [];
  const load = pointLoader(api, async url => {
    fetched.push(url);
    return { ok: true, arrayBuffer: async () => buildGLB(doc, new Uint8Array(36)) };
  });
  const h = hydrationContext(load);
  const state: any = { _modelStatusMount: {}, _modelHydrationGeneration: 1, points: [] };
  const models = Array.from({ length: 70 }, (_, i) => ({ src: "/" + i + ".glb", id: "m" + i }));
  const first = h.hydrate(state, models);
  await tick();
  const started = fetched.length;
  state._modelHydrationGeneration++;
  const next = h.hydrate(state, models.reverse());
  await releaseAll(control);
  assert.equal(await first, "stale");
  assert.equal(await next, "committed");
  assert.deepEqual(Array.from(state.points, (p: any) => p.id.split("/")[0]), models.map(m => m.id));
  assert.ok(started > 0 && started <= 4, "only four uncached loads may start per mount");
  assert.equal(fetched.length, 70, "the next generation subscribed to pending loads synchronously");
  assert.equal(control.received, 70);
  api.dispose();
});

test("loader refetches once after a worker crash consumes the GLB", async () => {
  const control = newControl({ hold: true });
  const api = fakeWorkerAPI(control);
  const attempt = loadFixture(buildGLB(triangle(), new Uint8Array(36)), api);
  await tick();
  control.instances[0].triggerError();
  assert.equal((await attempt.result).objects.length, 1);
  assert.equal(attempt.fetches.length, 2);
  api.dispose();
});

test("repeated nodes and fallback instances charge each extraction, batched triangles share geometry", () => {
  const ctx = extractContext();
  ctx.setAggregateLimit(1000);
  const doc = triangle();
  doc.nodes = Array.from({ length: 10 }, () => ({ mesh: 0 }));
  doc.scenes[0].nodes = Object.keys(doc.nodes).map(Number);
  assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(36)), /aggregate/);
  const inst = triangle();
  inst.accessors.push({ type: "VEC3", componentType: 5126, count: 10 });
  inst.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } };
  ctx.setAggregateLimit(2500);
  assert.doesNotThrow(() => ctx.gltfExtractScene(inst, new ArrayBuffer(36)));
  inst.nodes[0].skin = 0;
  assert.throws(() => ctx.gltfExtractScene(inst, new ArrayBuffer(36)), /aggregate/);
});

test("point allocations omit triangle normals, UVs and tangents", () => {
  const ctx = extractContext();
  const doc = triangle();
  doc.meshes[0].primitives[0].mode = 0;
  doc.accessors[0].count = 100000;
  doc.buffers[0].byteLength = doc.bufferViews[0].byteLength = 1200000;
  ctx.setAggregateLimit(2400000);
  assert.doesNotThrow(() => ctx.gltfExtractScene(doc, new ArrayBuffer(1200000)));
});

test("lines charge transformed points and segments without triangle streams", () => {
  const ctx = extractContext();
  const doc = triangle();
  doc.meshes[0].primitives[0].mode = 1;
  doc.accessors[0].count = 2;
  ctx.setAggregateLimit(128);
  assert.equal(ctx.gltfExtractScene(doc, new ArrayBuffer(36)).objects.length, 1);
});

test("scene roots can be shared across scenes and disconnected children may precede parents", () => {
  const ctx = extractContext();
  const doc = triangle();
  doc.scenes.push({ nodes: [0] });
  doc.nodes.push({}, { children: [1] });
  assert.equal(ctx.gltfExtractScene(doc, new ArrayBuffer(36)).objects.length, 1);
  doc.scenes[1].nodes = [1];
  assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(36)), /scenes\[1\]/);
  doc.scenes[1].nodes = [0, 0];
  assert.throws(() => ctx.gltfExtractScene(doc, new ArrayBuffer(36)), /duplicate/);
});

test("custom instance attributes participate in counts and transforms enforce glTF encodings", () => {
  const ctx = extractContext();
  const doc = triangle();
  const attrs: any = { TRANSLATION: 1, _ID: 2, ROTATION: 3 };
  doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: attrs } };
  doc.accessors.push({ componentType: 5126, count: 2, type: "VEC3" }, { componentType: 5125, count: 2, type: "SCALAR" },
    { componentType: 5122, count: 2, type: "VEC4", normalized: true });
  const extract = (): any => ctx.gltfExtractScene(doc, new ArrayBuffer(36));
  assert.doesNotThrow(extract);
  doc.accessors[2].count = 1;
  assert.throws(extract, /_ID.*count/);
  doc.accessors[2].count = 2;
  doc.accessors[3].normalized = false;
  assert.throws(extract, /ROTATION.*componentType/);
  doc.accessors[3].normalized = true;
  doc.accessors[1].componentType = 5123;
  assert.throws(extract, /TRANSLATION.*componentType/);
});

test("generation handoff keeps both pending models and releases pending work on an empty generation", async () => {
  const h = hydrationContext();
  const state: any = { _modelHydrationGeneration: 1 };
  const pair = (): Promise<any>[] => ["a", "b"].map(name => h.load("/" + name + ".glb", { state, generation: state._modelHydrationGeneration }));
  const first = pair();
  await tick();
  state._modelHydrationGeneration++;
  const next = pair();
  await tick();
  assert.deepEqual(h.calls.map(c => c.signal?.aborted), [false, false]);
  h.calls.forEach(c => c.release());
  assert.deepEqual((await Promise.all(next)).map(a => a.objects.length), [1, 1]);
  await Promise.all(first);
  const pending = h.load("/old.glb", { state, generation: 2 });
  await tick();
  state._modelHydrationGeneration++;
  const empty = h.hydrate(state, []);
  await tick();
  assert.equal(h.calls[2].signal?.aborted, true);
  await Promise.all([pending, empty]);
});

test("ready replacements and a mount committing an empty selection release obsolete loads", async () => {
  const h = hydrationContext();
  const mount = new EventTarget();
  const state = { _modelStatusMount: mount, _modelHydrationGeneration: 1 };
  const ready = h.load("/ready.glb", { state, generation: 1 });
  const old = h.load("/old.glb", { state, generation: 1 });
  await tick();
  h.calls[0].release();
  await ready;
  state._modelHydrationGeneration++;
  await h.load("/ready.glb", { state, generation: 2 });
  assert.equal(h.calls[1].signal?.aborted, true);
  await old;
  const pending = h.load("/new.glb", { state, generation: 2 });
  await tick();
  state._modelHydrationGeneration++;
  mount.dispatchEvent(new CustomEvent("gosx:scene3d:model-hydration-status", {
    detail: { generation: 3, committed: true },
  }));
  assert.equal(h.calls[2].signal?.aborted, true);
  await pending;
});

test("a synchronous retry cannot join an aborted cache promise", async () => {
  const h = hydrationContext();
  const controller = new AbortController();
  const aborted = h.load("/a.glb", { signal: controller.signal });
  await tick();
  controller.abort();
  const retried = h.load("/a.glb", {});
  await tick();
  assert.equal(h.calls.length, 2);
  h.calls[1].release();
  assert.equal((await retried).objects.length, 1);
  await aborted;
});

test("preparation and hydration of one mount share a slot and release it after cancellation", async () => {
  const h = hydrationContext();
  const mount = {};
  const state = { _modelStatusMount: mount, _modelHydrationGeneration: 1 };
  const a = h.load("/prepare.glb", { scope: mount });
  const b = h.load("/hydrate.glb", { state, generation: 1 });
  await tick();
  const maps: Map<any, any>[] = [];
  const control = newControl({ hold: true, maps });
  const api = fakeWorkerAPI(control);
  const controller = new AbortController();
  const first = api.decodeGLB(plainGLB(), { scope: h.calls[0].scope, signal: controller.signal });
  const second = api.decodeGLB(plainGLB(), { scope: h.calls[1].scope });
  assert.equal(control.received, 1);
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  await releaseAll(control);
  await second;
  assert.ok(maps.length);
  for (const map of maps) {
    assert.equal(map.has(mount), false, "idle scheduler must release mount keys");
    assert.ok(!Array.from(map.values()).some(v => v?.scope === mount), "idle scheduler must release active entries");
  }
  h.calls.forEach(c => c.release());
  await Promise.all([a, b]);
  api.dispose();
});

for (const inline of [false, true]) {
  const route = inline ? "inline" : "worker";
  test(route + " preserves integer instance colors with either normalization setting", async () => {
    const api = fakeWorkerAPI(newControl());
    for (const Type of [Uint8Array, Uint16Array]) {
      const max = Type === Uint8Array ? 255 : 65535;
      const bin = new Uint8Array(36 + 4 * Type.BYTES_PER_ELEMENT);
      new Type(bin.buffer, 36).set([max, 128, 0, max]);
      const doc = triangle();
      doc.buffers[0].byteLength = bin.length;
      doc.bufferViews.push({ buffer: 0, byteOffset: 36, byteLength: bin.length - 36 });
      doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { _COLOR_0: 1 } } };
      for (const normalized of [false, true]) {
        doc.accessors[1] = { bufferView: 1, componentType: Type === Uint8Array ? 5121 : 5123, type: "VEC4", count: 1, normalized };
        const result = await api.decodeGLB(buildGLB(doc, bin), { inline, extractStatic: true });
        const scene = extractContext().gltfExtractScene(result.json, result.binaryBuffer!);
        assert.deepEqual(Array.from(scene.objects[0].instanceColors), [1, Math.fround(128 / max), 0, 1]);
      }
    }
    api.dispose();
  });

  test(route + " charges retained morph instance matrices before the first codec call", async () => {
    const doc = triangle();
    doc.accessors.push({ type: "VEC3", componentType: 5126, count: 1 });
    doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } };
    doc.meshes[0].primitives = Array.from({ length: 8 }, () => ({ attributes: { POSITION: 0 }, targets: [{ POSITION: 0 }] }));
    // A bad codec header distinguishes reaching the decoder from preflight rejection.
    doc.bufferViews.push(compressedView(1));
    const api = fakeWorkerAPI(newControl({ budget: 6000 }));
    const decode = (retainMorphs: boolean) => api.decodeGLB(buildGLB(doc, new Uint8Array(36)), { inline, retainMorphs });
    await assert.rejects(decode(false), /header/);
    await assert.rejects(decode(true), /primitives\[7\].*aggregate/);
    api.dispose();
  });

  test(route + " budgets shared instance reads only when materialized", async () => {
    const doc = triangle();
    doc.buffers[0].byteLength = 156;
    doc.accessors.push({ count: 10, componentType: 5126, type: "VEC3" });
    const node = { mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } } };
    doc.nodes = [node, node];
    doc.scenes[0].nodes = [0, 1];
    // Two batched triangles and instance matrices fit with one 120-byte read.
    const api = fakeWorkerAPI(newControl({ budget: 3364 }));
    const decode = () => api.decodeGLB(buildGLB(doc, new Uint8Array(156)), { inline, extractStatic: true });
    await assert.rejects(decode(), /aggregate/);
    doc.bufferViews.push({ buffer: 0, byteOffset: 36, byteLength: 120 });
    doc.accessors[1].bufferView = 1;
    await decode();
    api.dispose();
  });

  test(route + " rejects malformed mesh declarations before decoding", async () => {
    const api = fakeWorkerAPI(newControl());
    const doc = triangle();
    doc.bufferViews.push(compressedView(1));
    const reject = async (path: RegExp): Promise<void> => {
      await assert.rejects(api.decodeGLB(buildGLB(doc, new Uint8Array(36)), { inline, extractStatic: true }), path);
    };
    doc.nodes[0].mesh = 1;
    await reject(/nodes\[0\]\.mesh/);
    doc.nodes[0].mesh = 0;
    for (const mode of [4, 5, 6]) {
      doc.meshes[0].primitives[0] = { mode, attributes: {} };
      await reject(/meshes\[0\]\.primitives\[0\]\.attributes\.POSITION/);
    }
    doc.meshes[0].primitives[0] = { attributes: { POSITION: 0 } };
    const extension: any = { attributes: {} };
    doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: extension };
    await reject(/nodes\[0\].*EXT_mesh_gpu_instancing\.attributes/);
    extension.attributes.TRANSLATION = 1;
    doc.accessors.push({ type: "VEC3", componentType: 5126, count: 0 });
    await reject(/nodes\[0\].*attributes\.TRANSLATION.*count/);
    api.dispose();
  });

  test(route + " rejects invalid primitive counts before extraction", async () => {
    const api = fakeWorkerAPI(newControl());
    for (const [mode, count] of [[4, 0], [0, 0], [1, 3], [2, 1], [3, 1], [4, 2], [4, 4]]) {
      const doc = triangle();
      const prim = doc.meshes[0].primitives[0];
      prim.mode = mode;
      if (count === 4) {
        doc.accessors.push({ type: "SCALAR", componentType: 5123, count });
        prim.indices = 1;
      } else doc.accessors[0].count = count;
      await assert.rejects(api.decodeGLB(buildGLB(doc, new Uint8Array(36)), { inline, extractStatic: true }),
        /primitives\[0\].*count/);
    }
    api.dispose();
  });

  test(route + " bounds aggregate primitive expansion before extraction", async () => {
    const api = fakeWorkerAPI(newControl());
    const doc = triangle();
    doc.accessors[0].count = 1;
    doc.accessors.push({ type: "VEC3", componentType: 5126, count: 524289 });
    doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } };
    doc.meshes[0].primitives = Array.from({ length: 2 }, () => ({ mode: 0, attributes: { POSITION: 0 } }));
    const decode = (): Promise<any> => api.decodeGLB(buildGLB(doc, new Uint8Array(36)), { inline, retainMorphs: true, extractStatic: true });
    await assert.rejects(decode(), /primitives\[1\].*object limit/);
    doc.accessors[1].count--;
    await decode();
    api.dispose();
  });

  test(route + " rejects malformed morph collections", async () => {
    const api = fakeWorkerAPI(newControl({ budget: 100 }));
    for (const targets of [{ length: -16 }, [null], [[]], [{ POSITION: -1 }]]) {
      const doc = triangle();
      doc.meshes[0].primitives[0].targets = targets;
      await assert.rejects(api.decodeGLB(buildGLB(doc, new Uint8Array(36)), { inline }), /primitives\[0\].targets/);
    }
  });

  test(route + " budgets repeated interleaved morph reads", async () => {
    const doc = triangle();
    doc.buffers[0].byteLength = 28680;
    doc.bufferViews = [{ byteLength: 12288 }, { byteOffset: 12288, byteStride: 16, byteLength: 16384 },
      { byteOffset: 28672, byteLength: 6 }];
    doc.accessors[0].count = 1024;
    doc.accessors.push({ ...doc.accessors[0], bufferView: 1 }, { type: "SCALAR", componentType: 5123, count: 3, bufferView: 2 });
    doc.meshes[0].weights = [1];
    Object.assign(doc.meshes[0].primitives[0], { indices: 2, targets: [{ POSITION: 1 }] });
    const api = fakeWorkerAPI(newControl({ budget: 32000 }));
    const decode = (retainMorphs: boolean): Promise<any> =>
      api.decodeGLB(buildGLB(doc, new Uint8Array(28680)), { inline, retainMorphs });
    await decode(false);
    await assert.rejects(decode(true), /aggregate/);
    doc.nodes = Array.from({ length: 8 }, () => ({ mesh: 0 }));
    doc.scenes[0].nodes = doc.nodes.map((_: any, i: number) => i);
    await assert.rejects(decode(false), /aggregate/);
    doc.scenes[0].nodes = [0];
    doc.accessors.push({ type: "VEC3", componentType: 5126, count: 4 });
    doc.nodes[0].skin = 0;
    doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 3 } } };
    await assert.rejects(decode(false), /aggregate/);
  });

  test(route + " checks GLB length, alignment and chunk types", async () => {
    const api = fakeWorkerAPI(newControl());
    const input = buildGLB(triangle(), new Uint8Array(36));
    const bin = input.byteLength - 44;
    for (const [offset, value] of [[8, 0], [16, 1], [12, bin - 21], [bin, 35], [bin + 4, 1]]) {
      const bad = input.slice(0);
      new DataView(bad).setUint32(offset, value, true);
      await assert.rejects(api.decodeGLB(bad, { inline }), /GLB|buffer/);
    }
    const extra = new ArrayBuffer(input.byteLength + 12);
    new Uint8Array(extra).set(new Uint8Array(input));
    new DataView(extra).setUint32(8, extra.byteLength, true);
    new DataView(extra).setUint32(input.byteLength, 4, true);
    assert.equal((await api.decodeGLB(extra, { inline })).binaryBuffer?.byteLength, 36);
  });

  test(route + " keeps triangle payload reads out of the auxiliary table", async () => {
    const api = fakeWorkerAPI(newControl());
    for (const payload of [[0xfe], [0xff, 0, 128], [0xfe, 0, 0]]) {
      const bytes = new Uint8Array([0xe1, ...payload, ...new Uint8Array(16)]);
      await assert.rejects(api.decodeMeshoptBatch([{ count: 3, byteStride: 2, mode: "TRIANGLES", bytes }], { inline }), /tasks\[0\].*index/);
    }
  });
}

test("aborting four unresolved renderer waits frees hydration capacity", async () => {
  const api = fakeWorkerAPI(newControl()), scope = {}, controller = new AbortController();
  const fetched: string[] = [];
  const load = pointLoader(api, async url => {
    fetched.push(url);
    return { ok: true, arrayBuffer: async () => buildGLB(triangle(), new Uint8Array(36)) };
  });
  const pending = new Promise<never>(() => {});
  const h = hydrationContext((src, _, retain, options) => load(src, src.includes("held") ? pending : null, retain, options));
  const held = Array.from({ length: 4 }, (_, i) => h.load("/held" + i + ".glb", { scope, signal: controller.signal }));
  await tick();
  assert.equal(fetched.length, 4);
  controller.abort();
  const next = h.load("/next.glb", { scope });
  await tick();
  assert.equal(fetched[4], "/next.glb");
  await Promise.all([...held, next]);
});

test("external glTF queues behind a same-mount GLB and transfers geometry", async () => {
  const control = newControl({ hold: true }), api = fakeWorkerAPI(control), scope = {};
  const doc = triangle();
  doc.buffers[0].uri = "positions.bin";
  const positions = new Float32Array([0,0,0, 1,0,0, 0,1,0]);
  const bytes = positions.buffer.slice(0);
  const load = pointLoader(api, async () => ({ ok: true, json: async () => doc, arrayBuffer: async () => bytes }));
  const first = api.decodeGLB(plainGLB(), { scope });
  let done = false;
  const result = load("https://example.test/model.gltf", null, false, { scope }).then((scene: any) => { done = true; return scene; });
  await tick();
  assert.equal(done, false);
  assert.equal(control.received, 1);
  control.instances[0].releaseNext();
  await first;
  await tick();
  assert.equal(control.received, 2);
  assert.equal(bytes.byteLength, 0);
  control.instances[0].releaseNext();
  const reference = await loadFixture(buildGLB(triangle(), new Uint8Array(positions.buffer))).result;
  assert.deepEqual(geometryDigests(await result), geometryDigests(reference));
  assert.equal(control.returnedGeometry, 1);
});

test("external meshopt returns worker streams and refetches detached sources once on crash", async () => {
  const file: any = fs.readFileSync(path.join(__dirname, "testdata", "meshopt", "cmp.glb"));
  const input: ArrayBuffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
  const jsonEnd = 20 + new DataView(input).getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(input.slice(20, jsonEnd)));
  doc.buffers[0].uri = "compressed.bin";
  const ref = geometryDigests(await loadFixture(input).result);
  for (const crash of [false, true]) {
    const control = newControl({ hold: true });
    const api = fakeWorkerAPI(control);
    const sources: ArrayBuffer[] = [];
    const load = pointLoader(api, async () => ({
      ok: true, json: async () => structuredClone(doc),
      arrayBuffer: async () => {
        const bytes = input.slice(jsonEnd + 8);
        sources.push(bytes);
        return bytes;
      },
    }));
    const result = load("https://example.test/m.gltf");
    await tick();
    assert.equal(sources[0].byteLength, 0);
    if (crash) control.instances[0].triggerError();
    else control.instances[0].releaseNext();
    assert.deepEqual(geometryDigests(await result), ref);
    if (!crash) assert.ok(control.returnedGeometry);
    assert.equal(sources.length, crash ? 2 : 1);
    api.dispose();
  }
});
