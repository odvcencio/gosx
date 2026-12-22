// @ts-nocheck -- these tests use compact WebGPU/worker fakes to exercise runtime contracts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtime = path.join(here, "../runtime/scene3d");

function source(name: string): string {
  const file = path.join(runtime, name);
  return stripTypeScriptTypes(fs.readFileSync(file, "utf8"));
}

function basisEnvironment() {
  let canvasCalls = 0;
  let pngCalls = 0;
  class FakeCanvas {
    width = 0;
    height = 0;
    constructor(width: number, height: number) { canvasCalls++; this.width = width; this.height = height; }
    getContext() {
      return {
        createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
        putImageData() {},
      };
    }
    async convertToBlob() { pngCalls++; return { arrayBuffer: async () => new ArrayBuffer(4) }; }
  }
  class FakeKTX2File {
    isValid() { return true; }
    getWidth() { return 4; }
    getHeight() { return 4; }
    getLayers() { return 1; }
    getFaces() { return 1; }
    getLevels() { return 1; }
    getImageLevelInfo() { return { width: 4, height: 4 }; }
    getImageTranscodedSizeInBytes(_level: number, _layer: number, _face: number, format: number) {
      return format === 13 ? 64 : 16;
    }
    startTranscoding() { return true; }
    transcodeImage(output: Uint8Array) { output.fill(91); return true; }
    close() {}
    delete() {}
  }
  const context: any = vm.createContext({
    console, Math, JSON, Number, Object, Array, String, Boolean, isFinite,
    Float32Array, Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array,
    Int8Array, Int16Array, ArrayBuffer, DataView, TextDecoder, Error, URL,
    document: { baseURI: "https://example.test/" }, OffscreenCanvas: FakeCanvas,
  });
  context.window = context;
  context.globalThis = context;
  context.gltfExtension = (owner: any, name: string) => owner?.extensions?.[name];
  context.gltfAwaitVariant = (promise: Promise<any>) => promise;
  context.gltfThrowIfAborted = (signal: any) => { if (signal?.aborted) throw new Error("aborted"); };
  context.gltfResolveBufferView = (doc: any, binary: ArrayBuffer, index: number) => {
    const view = doc.bufferViews[index];
    return { bytes: new Uint8Array(binary), offset: view.byteOffset || 0, byteLength: view.byteLength };
  };
  context.gltfFetchModelResource = async () => { throw new Error("unexpected fetch"); };
  context.gltfRejectCompressedPrimitive = () => { throw new Error("unexpected Draco primitive"); };
  vm.runInContext(source("gltf-basis.ts"), context);
  vm.runInContext(source("gltf-codecs.ts"), context);
  context.__basisModule = { KTX2File: FakeKTX2File };
  return { context, counts: () => ({ canvasCalls, pngCalls }) };
}

test("Basis compressed blocks stay direct and PNG fallback remains lazy", async () => {
  const { context, counts } = basisEnvironment();
  const doc: any = {
    asset: { version: "2.0" },
    images: [{ bufferView: 0, mimeType: "image/ktx2" }],
    textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
    bufferViews: [{ buffer: 0, byteLength: 8 }],
    buffers: [{ byteLength: 8 }],
  };
  const parsed = { json: doc, binaryBuffer: new Uint8Array(8).buffer };
  context.__parsed = parsed;
  await vm.runInContext("gltfPrepareCodecs(__parsed, 'https://example.test/model.gltf', { basis: () => __basisModule }, null)", context);

  const sourceHandle = doc.images[0][Symbol.for("gosx.scene3d.gltf.basis.v1")];
  assert.ok(sourceHandle);
  assert.equal(doc.textures[0].source, 0);
  assert.equal(doc.textures[0].extensions.KHR_texture_basisu, undefined);
  assert.deepEqual(counts(), { canvasCalls: 0, pngCalls: 0 });

  const blocks = sourceHandle.blocks("bc7");
  assert.equal(blocks.levels[0].bytes.byteLength, 16);
  assert.equal(blocks.levels[0].bytes[0], 91);
  assert.deepEqual(counts(), { canvasCalls: 0, pngCalls: 0 });

  const png = await sourceHandle.fallbackPNG();
  assert.equal(png.byteLength, 4);
  assert.deepEqual(counts(), { canvasCalls: 1, pngCalls: 1 });
});

function workerEnvironment(withWorker = true) {
  const blobs = new Map<string, string>();
  let nextURL = 0;
  class FakeBlob {
    parts: any[];
    constructor(parts: any[]) { this.parts = parts; }
  }
  class FakeURL extends URL {
    static createObjectURL(blob: FakeBlob) {
      const id = "blob:worker-" + ++nextURL;
      blobs.set(id, blob.parts.join(""));
      return id;
    }
    static revokeObjectURL(id: string) { blobs.delete(id); }
  }
  class FakeWorker {
    onmessage: any = null;
    onerror: any = null;
    onmessageerror: any = null;
    terminated = false;
    private scope: any;
    constructor(id: string) {
      const main = this;
      const port: any = {
        location: { href: "https://example.test/worker.js", origin: "https://example.test" },
        postMessage(data: any) { queueMicrotask(() => main.onmessage?.({ data })); },
      };
      port.self = port;
      this.scope = vm.createContext({
        self: port, globalThis: null, URL: FakeURL, ArrayBuffer, Uint8Array, Uint16Array, Uint32Array,
        Object, Array, Number, String, Math, JSON, Error, Promise, Set, Map, importScripts() {},
      });
      this.scope.globalThis = this.scope;
      vm.runInContext(blobs.get(id) || "", this.scope);
      this.scope.port = port;
    }
    postMessage(data: any, _transfer?: any[]) {
      if (this.terminated) throw new Error("worker terminated");
      queueMicrotask(() => this.scope.self.onmessage?.({ data }));
    }
    terminate() { this.terminated = true; }
  }
  const context: any = vm.createContext({
    console, Math, JSON, Number, Object, Array, String, Boolean, isFinite,
    Float32Array, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array,
    ArrayBuffer, DataView, Error, Promise, Map, Set, URL: FakeURL, Blob: FakeBlob,
    Worker: withWorker ? FakeWorker : undefined,
    gltfAbortError: () => Object.assign(new Error("aborted"), { name: "AbortError" }),
    gltfDecodeLimits: () => ({}),
    gltfDecoder: () => ({ decode() { return {}; } }),
    gltfDecodeJob: () => ({}),
    GLTF_MAX_AGGREGATE_DECODED_BYTES: 256 * 1024 * 1024,
  });
  context.window = context;
  context.globalThis = context;
  context.__gosx_scene3d_asset_ext = { meshopt: { factory: "() => ({ decode() {} })" } };
  vm.runInContext(source("gltf-decode-worker.ts"), context);
  return context;
}

test("worker dispatch routes Draco and Basis tasks and falls back inline when unavailable", async () => {
  const context = workerEnvironment(true);
  context.__handler = "return { kind: task.kind, value: new Uint8Array(task.bytes)[0] };";
  context.__factory = "() => ({ initializeBasis() {} })";
  for (const kind of ["draco", "basis"]) {
    context.__kind = kind;
    const result = await vm.runInContext(
      "__gosx_scene3d_gltf_worker.decodeCodecTask(__kind, { bytes: new Uint8Array([37]) }, { factory: __factory, handlerSource: __handler, decode: () => { throw new Error('unexpected inline decode'); } })",
      context,
    );
    assert.equal(result.kind, kind);
    assert.equal(result.value, 37);
    assert.equal(result.usedWorker, true);
  }

  const inlineContext = workerEnvironment(false);
  inlineContext.__inlineCalls = 0;
  const fallback = await vm.runInContext(
    "__gosx_scene3d_gltf_worker.decodeCodecTask('draco', { bytes: new Uint8Array([8]) }, { decode: () => { __inlineCalls++; return { decoded: 8 }; } })",
    inlineContext,
  );
  assert.equal(fallback.decoded, 8);
  assert.equal(fallback.usedWorker, false);
  assert.equal(inlineContext.__inlineCalls, 1);

  const { context: codecs } = basisEnvironment();
  codecs.gltfDecodeDracoPrimitive = function gltfDecodeDracoPrimitive() {};
  assert.match(vm.runInContext("gltfCodecWorkerHandler('draco')", codecs), /gltfDecodeDracoPrimitive/);
  assert.match(vm.runInContext("gltfCodecWorkerHandler('basis', 'rgba')", codecs), /gltfBasisDecodeRGBA/);
});

function loadTAAU() {
  const temporalCamera = stripTypeScriptTypes(fs.readFileSync(path.join(runtime, "temporal-camera.ts"), "utf8"));
  const context: any = vm.createContext({
    Math, Number, Object, Array, Float32Array, Uint32Array, isFinite,
    GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8 },
    GPUTextureUsage: { STORAGE_BINDING: 8, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { COMPUTE: 4, FRAGMENT: 2 },
    performance: { now: () => 1000 },
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(temporalCamera, context);
  vm.runInContext(source("taau-wgpu.ts"), context);
  return context.__gosx_scene3d_taau_wgpu_api;
}

function fakeDevice() {
  const bindGroups: any[] = [];
  const device: any = checkGPUBindings({
    queue: { writeBuffer() {} },
    createSampler: () => ({}),
    createBuffer: () => ({ destroy() {} }),
    createBindGroupLayout: (descriptor: any) => ({ descriptor }),
    createPipelineLayout: (descriptor: any) => ({ descriptor }),
    createShaderModule: (descriptor: any) => ({ descriptor }),
    createComputePipeline: (descriptor: any) => ({ descriptor }),
    createBindGroup: (descriptor: any) => { bindGroups.push(descriptor); return {}; },
    createTexture: () => ({ createView() { return {}; }, destroy() {} }),
  });
  return { device, bindGroups };
}

function resolveFrame(controller: any, frame: any) {
  const encoder = {
    beginComputePass() {
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
  };
  assert.equal(controller.resolve(encoder, frame), true);
}

test("TAAU accepts object motion validity and invalidates history across cuts and topology changes", () => {
  const taau = loadTAAU();
  const { device, bindGroups } = fakeDevice();
  const controller = taau.createTAAUController({ device });
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const validity = { label: "object-motion-validity" };
  const frame: any = {
    width: 4, height: 4, renderWidth: 4, renderHeight: 4, outputWidth: 4, outputHeight: 4,
    colorView: { label: "color" }, depthView: { label: "depth" }, velocityView: { label: "object-velocity" },
    motionValidityView: validity, view: identity, projection: identity, viewProjection: identity,
    applyJitter: false, topologyGeneration: 1, nowMs: 1000,
    config: { sharpness: 0, enableRCAS: false },
  };

  assert.equal(controller.beginFrame(frame).historyValid, false);
  resolveFrame(controller, frame);
  assert.ok(bindGroups.some((group: any) => group.entries.some((entry: any) => entry.resource === validity)));

  const cameraCutFrame = { ...frame, nowMs: 1016, cameraCut: true };
  const cut = controller.beginFrame(cameraCutFrame);
  assert.equal(cut.historyValid, false);
  assert.equal(cut.resetReason, "camera-cut");
  resolveFrame(controller, cameraCutFrame);

  const topologyFrame = { ...frame, nowMs: 1032, topologyGeneration: 2 };
  const topology = controller.beginFrame(topologyFrame);
  assert.equal(topology.historyValid, false);
  assert.equal(topology.resetReason, "topology-generation");

  controller.resetHistory("test-cut");
  const explicit = controller.beginFrame({ ...frame, nowMs: 1048, topologyGeneration: 2 });
  assert.equal(explicit.historyValid, false);
  assert.equal(explicit.resetReason, "test-cut");

  assert.match(taau.WGSL_TAAU_DILATE_VELOCITY_CS, /mv0\.z/);
  assert.match(taau.WGSL_TAAU_DILATE_VELOCITY_CS, /validityTex/);
  assert.match(taau.WGSL_TAAU_ACCUMULATE_CS, /sHistCR/);
  assert.match(taau.WGSL_TAAU_ACCUMULATE_CS, /sHistLanczos2/);
});

assert.ok(source("gltf-codecs.ts").length > 0);
assert.ok(source("gltf-decode-worker.ts").length > 0);
assert.ok(source("taau-wgpu.ts").length > 0);
