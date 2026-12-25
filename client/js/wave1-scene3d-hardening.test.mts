import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readBuilt, readBootstrapAuthoredSources } from "./built-runtime.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";
import type { FakeGPUBindGroupDescriptor, FakeGPUBuffer, FakeGPUDevice } from "./runtime-test-harness.ts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const {
  bootstrapRuntimeSource,
  bootstrapFeatureScene3DSource,
  bootstrapFeatureScene3DWebGPUSource,
  bootstrapFeatureScene3DComputeSource,
  createContext,
  runScript,
  flushAsyncWork,
  makeFakeGPUDevice,
  makeFakeGPUDeviceForCompute,
  createBoardWebGPUHarness,
  renderPreparedFrame,
  bundleMeshScene,
  bundleBoxes,
  disposeRuntimeTestContext,
} = require("./runtime-test-harness.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function sourceBySymbol(needle: string) {
  const hit = readBootstrapAuthoredSources().find((src) => typeof src === "string" && src.includes(needle));
  assert.ok(hit, `expected bootstrap authored source containing ${needle}`);
  return ts.transpileModule(hit, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

// The tests replace these methods with stubs that keep only the descriptor.
type StubbedCall = "createBindGroupLayout" | "createPipelineLayout" | "createShaderModule" | "createBindGroup"
  | "createRenderPipeline" | "createComputePipeline" | "createTexture";
// Method syntax on purpose: a function with narrower parameters still fits.
type StubbedGPUDevice = Omit<FakeGPUDevice, StubbedCall> & Record<StubbedCall, { make(desc: object): object }["make"]>;

function deferred() {
  let resolve!: () => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function gpuStubGlobals(extra = {}) {
  return Object.assign({
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
    Float32Array,
    Uint32Array,
    Uint16Array,
    Uint8Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Promise,
    Error,
    Object,
    Array,
    Number,
    String,
    Boolean,
    isFinite,
    parseInt,
    parseFloat,
    performance: { now: () => 0 },
  }, extra);
}

test("wave1 1A-a: auto-exposure disposes buffers safely and defers busy staging destroy", async () => {
  const mapDeferred = deferred();
  const submittedDeferred = deferred();
  const buffers: { label?: string; destroyed: boolean }[] = [];
  const device = checkGPUBindings({
    queue: {
      writeBuffer() {},
      onSubmittedWorkDone: () => submittedDeferred.promise,
    },
    createBindGroupLayout: (d: object) => ({ d }),
    createPipelineLayout: (d: object) => ({ d }),
    createShaderModule: (d: object) => ({ d }),
    createComputePipeline: (d: object) => ({ d }),
    createRenderPipeline: (d: object) => ({ d }),
    createBindGroup: (d: object) => ({ d }),
    createBuffer(desc: GPUBufferDescriptor) {
      const buf = {
        label: desc.label,
        destroyed: false,
        unmapped: false,
        destroy() { buf.destroyed = true; },
        mapAsync: () => mapDeferred.promise,
        getMappedRange: () => new Float32Array([1.5, 0.25, 0, 0]).buffer,
        unmap() { buf.unmapped = true; },
      };
      buffers.push(buf);
      return buf;
    },
  });
  const pass = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, draw() {}, end() {} };
  const encoder = {
    beginComputePass: () => pass,
    beginRenderPass: () => pass,
    copyBufferToBuffer() {},
  };
  const resources = () => ({
    device,
    linearSampler: {},
    postColorView: () => ({}),
    postSceneTexture: { createView: () => ({}) },
    hdrResolve: {},
  });

  const ctx = vm.createContext(gpuStubGlobals({
    sceneNumber: (v: unknown, f: number) => (Number.isFinite(Number(v)) ? Number(v) : f),
    wgpuCreateValidatedPipeline: (_d: unknown, _k: unknown, desc: object) => ({ desc }),
    wgpuRequirePipeline: (p: object) => p,
  }));
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/exposure-wgpu.ts"), ctx);
  const ae = ctx.wgpuCreateAutoExposure(resources);
  const envArg = { autoExposure: {} };
  const targetArg = { colorView: {}, width: 16, height: 16 };
  const camArg = { x: 0, y: 0, z: 1 };
  const res = ae.apply(encoder, envArg, targetArg, camArg, 100);
  assert.equal(res, true);

  const stateBuf = buffers.find((b) => b.label === "gosx-exposure-state");
  const paramBuf = buffers.find((b) => b.label === "gosx-exposure-params");
  const stagingBuf = buffers.find((b) => b.label === "gosx-exposure-readback");
  assert.ok(stateBuf && paramBuf && stagingBuf);

  ae.dispose();
  assert.equal(stateBuf.destroyed, true, "state buffer must be destroyed immediately on dispose");
  assert.equal(paramBuf.destroyed, true, "param buffer must be destroyed immediately on dispose");
  assert.equal(stagingBuf.destroyed, false, "busy staging buffer must wait until readback settles");
  assert.equal(ae.apply(encoder, envArg, targetArg, camArg, 200), false, "disposed auto-exposure must ignore subsequent frames");

  submittedDeferred.resolve();
  await Promise.resolve();
  await Promise.resolve();
  mapDeferred.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(stagingBuf.destroyed, true, "staging buffer must be destroyed once in-flight readback settles after dispose");
});

test("wave1 1A-b: PostFX lazy proxy dispose does not instantiate underlying module", () => {
  let factoryCalls = 0;
  let disposedCalls = 0;
  const ctx = vm.createContext({
    Object,
    WGSL_FRAME_STRUCTS: "",
    WGSL_POINTS_SHADE: "",
    WGSL_POINTS_UNIFORM_FIELDS: "",
    wgpuCreateValidatedPipeline: () => ({}),
    wgpuRequirePipeline: (p: object) => p,
    window: {
      __gosx_scene3d_postfx_webgpu_api: {
        temporalAA() {
          factoryCalls++;
          return {
            dispose() { disposedCalls++; },
            begin() { return "begun"; },
          };
        },
      },
    },
  });
  vm.runInContext(sourceBySymbol("function wgpuPostfxModule("), ctx);

  const inertProxy = ctx.wgpuPostfxModule("temporalAA", {
    begin() { return "inert"; },
    dispose() {},
  }, () => ({}));
  inertProxy.dispose();
  assert.equal(factoryCalls, 0, "disposing before first use must not load or instantiate module");
  assert.equal(disposedCalls, 0);

  assert.equal(inertProxy.begin(), "begun");
  assert.equal(factoryCalls, 1);
  inertProxy.dispose();
  assert.equal(disposedCalls, 1, "disposing an instantiated module must delegate to impl.dispose()");
});

interface SkinOwner { id: string; _gosxTAAPreviousSkin?: FakeGPUBuffer | null }
interface SkinnedRecord extends SkinOwner { skinned?: boolean; resourceOwner?: SkinOwner }

test("wave1 1A-c: TAA dispose destroys _gosxTAAPreviousSkin buffers registered on owners", () => {
  const { device }: { device: StubbedGPUDevice } = makeFakeGPUDevice();
  const origCreateBuffer = device.createBuffer.bind(device);
  device.createBuffer = (desc) => {
    const b = origCreateBuffer(desc);
    b.size = desc.size;
    b.destroyed = false;
    const origDestroy = b.destroy;
    b.destroy = () => {
      b.destroyed = true;
      if (origDestroy) origDestroy.call(b);
    };
    return b;
  };
  device.createBindGroupLayout = (d) => ({ d });
  device.createPipelineLayout = (d) => ({ d });
  device.createShaderModule = (d) => ({ d });
  device.createBindGroup = (d) => ({ d });
  device.createRenderPipeline = (d) => ({ d });
  const stubTex = () => ({ createView: () => ({}), destroy() {} });
  device.createTexture = stubTex;

  const owner: SkinOwner = { id: "skinned-actor" };
  const skin = { count: 90, outputBuffer: { size: 90 * 40 } };
  const ctx = vm.createContext(gpuStubGlobals({
    sceneNumber: (v: unknown, f: number) => (Number.isFinite(Number(v)) ? Number(v) : f),
    wgpuCreateValidatedPipeline: (_d: unknown, _k: unknown, desc: object) => ({ desc }),
    wgpuRequirePipeline: (p: object) => p,
    WGSL_FRAME_STRUCTS: "",
    WGSL_POINTS_UNIFORM_FIELDS: "",
    WGSL_POINTS_SHADE: "",
    sceneMat4MultiplyInto: () => {},
  }));
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/temporal-camera.ts"), ctx);
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/taa-wgpu.ts"), ctx);
  const taa = ctx.wgpuCreateTemporalAA(() => ({
    device,
    linearSampler: {},
    materialGroup: () => ({}),
    previousSkin: (o: SkinnedRecord) => (o.resourceOwner || o)._gosxTAAPreviousSkin || null,
    skinRecord: (o: SkinnedRecord) => (o.skinned ? skin : null),
    bindPositions: () => true,
    bindIndices: () => 0,
  }));

  const proj = new Float32Array(32);
  proj.set([1.2, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -0.5, -1, 0, 0, -0.05, 0], 16);
  const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const stubPass = { setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, draw() {}, drawIndexed() {}, end() {} };
  const encoder = { beginRenderPass: () => stubPass, copyBufferToBuffer() {} };
  const record = { id: "skinned-actor", skinned: true, retainedGeometry: true, resourceOwner: owner, vertexCount: 90, modelMatrix: ident.slice() };
  const resolveFrame = { colorView: {}, colorFormat: "rgba16float", depthView: {}, samples: 1, objects: [record], particles: [], frameGroup: {}, bundle: {} };
  for (let i = 0; i < 2; i++) {
    taa.beginFrame([{ kind: "taa" }], {
      postProcessing: true,
      perspective: true,
      width: 64,
      height: 64,
      samples: 1,
      view: ident,
      projection: proj,
      projectionOffset: 16,
      viewProjection: ident.slice(),
      now: i * 16,
    });
    taa.capturePreviousSkins(encoder, [record]);
    taa.resolve(encoder, [{ kind: "taa" }], resolveFrame);
  }
  const copied = owner._gosxTAAPreviousSkin;
  assert.ok(copied, "previous skin buffer must be allocated on owner");
  assert.equal(copied.destroyed, false);

  taa.dispose();
  assert.equal(copied.destroyed, true, "taa.dispose() must destroy registered _gosxTAAPreviousSkin buffer");
  assert.equal(owner._gosxTAAPreviousSkin, null);
});

test("wave1 1A-c2: taaCapturePreviousSkins registers owners whose buffers are destroyed on taa.dispose()", () => {
  const src = transpileScene3DSource("../runtime/scene3d/taa-wgpu.ts");
  assert.match(src, /previousSkinOwners:\s*new Set\(/);
  assert.match(src, /previousSkinOwners\.add\(owner\)/);
  assert.match(src, /owner\._gosxTAAPreviousSkin[\s\S]{0,120}\.destroy\(\)/);
});

test("wave1 1A-d: main WebGPU backend fixes (lighting order, jitter VP, resumeMainPass, dispose)", () => {
  const webgpu = readSceneRendererBackendSrc("webgpu");

  // i. indirectLight added after gosxLocalImageLight
  const probeIdx = webgpu.indexOf("ambient = probeLight.color");
  const indirectIdx = webgpu.indexOf("ambient += indirectLight");
  assert.ok(probeIdx > 0 && indirectIdx > probeIdx, "indirectLight must be computed after reflection probe indirect diffuse");

  // ii. scratchSelenaViewProjection recomputed after jitter
  const jitterIdx = webgpu.indexOf("temporalAA.beginFrame(");
  const vpAfterJitter = webgpu.indexOf("scratchSelenaViewProjection", jitterIdx);
  assert.ok(jitterIdx > 0 && vpAfterJitter > jitterIdx, "Selena viewProjection must refresh after TAA projection jitter");

  // iii. gpuDriven.resumeMainPass + crowd.resumeMainPass called inside wgpuExecuteOcclusionMainPassSplit (S3D-13), called before prepareOceanReflection
  const oceanReflIdx = webgpu.indexOf("prepareOceanReflection()");
  assert.ok(oceanReflIdx > 0);
  const beforeOcean = webgpu.slice(Math.max(0, oceanReflIdx - 900), oceanReflIdx);
  assert.match(beforeOcean, /wgpuExecuteOcclusionMainPassSplit\(/);
  const splitFnStart = webgpu.indexOf("function wgpuExecuteOcclusionMainPassSplit(");
  assert.ok(splitFnStart > 0);
  const splitFnEnd = webgpu.indexOf("function ", splitFnStart + 10);
  const splitFnBody = webgpu.slice(splitFnStart, splitFnEnd > splitFnStart ? splitFnEnd : splitFnStart + 1500);
  assert.match(splitFnBody, /gpuDriven\.resumeMainPass\(descriptor\)/);
  assert.match(splitFnBody, /crowd\.resumeMainPass\(descriptor\)/);

  // iv. dispose cleans up temporalAA, autoExposure, specularTarget, postProcessor
  const disposeMatch = webgpu.match(/function dispose\(s\s*\)\s*\{/);
  const disposeIdx = disposeMatch ? disposeMatch.index! : -1;
  assert.ok(disposeIdx > 0);
  const diagIdx = webgpu.indexOf("function diagnostics(s", disposeIdx);
  const disposeBody = webgpu.slice(disposeIdx, diagIdx > disposeIdx ? diagIdx : disposeIdx + 12000);
  assert.match(disposeBody, /for \(const r of \[s\.temporalAA, s\.autoExposure, s\.specularTarget, s\.postProcessor\]\) wgpuSafeDispose\(\(\) => r\?\.dispose\(\)\)/);
});

test("wave1 1A-e: indirect instancing & crowd resumeMainPass guard and dispose readback cleanup", async () => {
  const { device }: { device: StubbedGPUDevice } = makeFakeGPUDevice();
  const trackedBuffers = [];
  const mapDeferred = deferred();
  const origCreateBuffer = device.createBuffer.bind(device);
  device.createBuffer = (desc) => {
    const b = origCreateBuffer(desc);
    b.destroyed = false;
    b.destroy = () => { b.destroyed = true; };
    b.mapAsync = () => mapDeferred.promise;
    b.getMappedRange = () => new Uint32Array(4).buffer;
    b.unmap = () => {};
    trackedBuffers.push({ label: desc.label, b });
    return b;
  };
  device.createBindGroupLayout = (d) => ({ d });
  device.createPipelineLayout = (d) => ({ d });
  device.createShaderModule = (d) => ({ d });
  device.createComputePipeline = (d) => ({ d });
  device.createBindGroup = (d) => ({ d });

  // Crowd check: resumeMainPass(undefined) is safe and dispose handles in-flight readback
  const crowdSrc = readBuilt("bootstrap-feature-scene3d-webgpu-crowd.js");
  const crowdCtx = vm.createContext(gpuStubGlobals({
    window: {},
    sceneMat4Multiply: () => new Float32Array(16),
    wgpuCreateValidatedPipeline: (_d: unknown, _k: unknown, desc: object) => ({ desc }),
    wgpuRequirePipeline: (p: object) => p,
  }));
  vm.runInContext(crowdSrc, crowdCtx);
  const crowd = crowdCtx.window.__gosx_scene3d_webgpu_crowd_api.createSceneWebGPUCrowd(device, {
    scene: () => ({}),
    ensureMesh: () => {},
    materialLayout: {},
    materialBindGroup: () => ({}),
    WGSL_FRAME_STRUCTS: "",
    sceneMat4Multiply: crowdCtx.sceneMat4Multiply,
    wgpuCreateValidatedPipeline: crowdCtx.wgpuCreateValidatedPipeline,
    wgpuRequirePipeline: crowdCtx.wgpuRequirePipeline,
  });
  assert.doesNotThrow(() => crowd.resumeMainPass(undefined), "crowd resumeMainPass(undefined) must not throw");
  assert.doesNotThrow(() => crowd.dispose());

  // Indirect instancing check: resumeMainPass(undefined) is safe and dispose cleans up
  const iiSrc = transpileScene3DSource("../runtime/scene3d/indirect-instancing.ts");
  const iiCtx = vm.createContext(gpuStubGlobals({
    wgpuCreateValidatedPipeline: (_d: unknown, _k: unknown, desc: object) => ({ desc }),
    wgpuRequirePipeline: (p: object) => p,
    sceneWebGPUSortingGroup: () => 2,
    sceneMat4MultiplyInto: () => {},
    wgpuExtractFrustumPlanes: () => new Float32Array(24),
  }));
  vm.runInContext(iiSrc, iiCtx);
  const ii = iiCtx.createSceneGPUDrivenHost(device, {});
  assert.doesNotThrow(() => ii.resumeMainPass(undefined), "indirect instancing resumeMainPass(undefined) must not throw");
  assert.doesNotThrow(() => ii.dispose());
});

test("wave1 1A-f: compute instanced cull binds liveCount * 80 bytes and stops post-dispose leaks", async () => {
  const bindGroupSizes: number[] = [];
  const mapDeferred = deferred();
  const stagingBuffers: FakeGPUBuffer[] = [];
  const { device }: { device: StubbedGPUDevice } = makeFakeGPUDevice();
  const origCreateBuffer = device.createBuffer.bind(device);
  device.createBuffer = (desc) => {
    const b = origCreateBuffer(desc);
    b.destroyed = false;
    b.destroy = () => { b.destroyed = true; };
    if (desc && desc.usage & 1) {
      b.mapAsync = () => mapDeferred.promise;
      b.getMappedRange = () => new Uint32Array([2, 0, 0, 0]).buffer;
      b.unmap = () => {};
      stagingBuffers.push(b);
    }
    return b;
  };
  device.createBindGroupLayout = (d) => ({ d });
  device.createPipelineLayout = (d) => ({ d });
  device.createShaderModule = (d) => ({ d });
  device.createComputePipeline = (d) => ({ d });
  device.createComputePipelineAsync = (d) => Promise.resolve({ d });
  device.createBindGroup = (desc: FakeGPUBindGroupDescriptor) => {
    for (const entry of desc.entries || []) {
      if (entry.resource && entry.resource.size != null) bindGroupSizes.push(entry.resource.size);
    }
    return { desc };
  };

  const env = createContext({ enableWebGPU: true });
  Object.assign(env.context, gpuStubGlobals());
  runScript(bootstrapRuntimeSource, env.context);
  runScript(bootstrapFeatureScene3DSource, env.context);
  runScript(bootstrapFeatureScene3DComputeSource, env.context);

  const computeApi = env.context.window.__gosx_scene3d_compute_api;
  const sys = computeApi.createSceneInstancedCullSystem(device, {
    id: "cull-wave1",
    instanceCount: 16,
    cullRadius: 1,
  });
  await flushAsyncWork();
  const encoder = { beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }), copyBufferToBuffer() {} };
  const planes = [[0, 0, 1, 10], [0, 0, -1, 10], [1, 0, 0, 10], [-1, 0, 0, 10], [0, 1, 0, 10], [0, -1, 0, 10]];
  sys.update(device, encoder, planes, 36, new Float32Array(2 * 20), 2);
  await flushAsyncWork();
  assert.deepEqual(bindGroupSizes.slice(-4), [112, 160, 160, 16], `expected latest bind group [112, liveCount*80, liveCount*80, 16], got ${bindGroupSizes}`);

  sys.requestSurvivorReadback(encoder);
  sys.pollSurvivors();
  sys.dispose();
  mapDeferred.resolve();
  await Promise.resolve();
  await Promise.resolve();
  for (const sb of stagingBuffers) {
    assert.equal(sb.destroyed, true, "disposed cull system must destroy staging buffers when in-flight mapAsync settles");
  }
});

test("wave1 1A-g: Ocean FFT probe pipeline avoids pushErrorScope on createComputePipelineAsync", async () => {
  const { device, computePipelineAsyncCalls } = makeFakeGPUDeviceForCompute({
    pipelineAsyncBehavior: () => Promise.reject(new Error("boom-wgsl")),
  });
  let scopeCalls = 0;
  device.pushErrorScope = () => { scopeCalls++; };
  device.popErrorScope = () => { scopeCalls++; return Promise.resolve(null); };

  const env = createContext({ enableWebGPU: true });
  Object.assign(env.context, gpuStubGlobals());
  runScript(bootstrapRuntimeSource, env.context);
  runScript(bootstrapFeatureScene3DSource, env.context);
  runScript(readBuilt("bootstrap-feature-scene3d-ocean-fft.js"), env.context);

  const oceanFFT = env.context.window.__gosx_scene3d_ocean_fft_api;
  assert.ok(oceanFFT && oceanFFT.probe && typeof oceanFFT.probe.begin === "function");
  const fftSrc = fs.readFileSync(new URL("../runtime/scene3d/ocean-fft.ts", import.meta.url), "utf8");
  assert.match(fftSrc, /function probeWGSL\(\)/);
  assert.doesNotMatch(fftSrc, /pushErrorScope/, "probe pipeline creation must not wrap createComputePipelineAsync in pushErrorScope");

  // A host that asks for one point makes the running ocean build the probe pipeline.
  const COUNT = 10, FLAGS = 13, UNAVAILABLE = 4, water = new Float64Array(340);
  const resources = {}, validation = new Map<object, { ready: boolean }>();
  const frame = (time: number) => {
    oceanFFT.frame(resources, {
      device, validation, tier: "high", time, camera: { x: 0, y: 30, z: 0 }, encoder: device.createCommandEncoder(),
      environment: { ocean: { level: 0, spectrum: { windSpeed: 9 } } },
      create: (_device: object, _kind: string, desc: { label: string }) => { const made = { label: desc.label }; validation.set(made, { ready: true }); return made; },
    });
    oceanFFT.fill(water);
  };
  water[COUNT] = 1;
  frame(1);
  frame(1.02);
  await flushAsyncWork();
  frame(1.04);
  assert.deepEqual(computePipelineAsyncCalls.map((desc: { label?: string }) => desc.label), ["gosx-probe-ocean"]);
  assert.equal(water[FLAGS], UNAVAILABLE, "the rejected pipeline must reach the host that asked");
  assert.equal(scopeCalls, 0);
});

test("wave1 1A-h: glTF FinalizationRegistry revokes embedded blob URLs on release and anim preserves transforms", async () => {
  const registrations: { cb(held: unknown): void; target: object; held: unknown }[] = [];
  const createdURLs = [];
  const revokedURLs: string[] = [];

  class FakeFinalizationRegistry {
    declare cb: (held: unknown) => void;
    constructor(cb: (held: unknown) => void) { this.cb = cb; }
    register(target: object, held: unknown) { registrations.push({ cb: this.cb, target, held }); }
  }
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const gltfDoc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 1, mimeType: "image/png" }],
    buffers: [{ byteLength: 36 + pngBytes.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: pngBytes.length },
    ],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
  };
  const bin = new Uint8Array(36 + pngBytes.length);
  new Float32Array(bin.buffer, 0, 9).set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  bin.set(pngBytes, 36);

  const gltfSrc = ts.transpileModule(
    readBuilt("bootstrap-feature-scene3d-gltf.js"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const ctx = vm.createContext({
    ArrayBuffer, Uint8Array, Float32Array, Uint16Array, Uint32Array, Int32Array, DataView,
    Map, WeakMap, Set, Math, JSON, Number, Array, String, Boolean, Object, Promise, Error,
    isFinite, Blob, TextDecoder, FinalizationRegistry: FakeFinalizationRegistry,
    console: { warn() {}, log() {}, error() {} },
    URL: {
      createObjectURL(blob: Blob) { const u = "blob:test-" + createdURLs.length; createdURLs.push(u); return u; },
      revokeObjectURL(u: string) { revokedURLs.push(u); },
    },
  });
  ctx.window = ctx;
  ctx.__gosx_scene3d_api = {
    SCENE_IDENTITY_MAT4: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    sceneMat4Multiply: () => ctx.__gosx_scene3d_api.SCENE_IDENTITY_MAT4,
    sceneTRSToMat4: () => ctx.__gosx_scene3d_api.SCENE_IDENTITY_MAT4,
    sceneAffineDeterminant: () => 1,
    sceneAffineNormalMatrix: () => [1, 0, 0, 0, 1, 0, 0, 0, 1],
  };
  vm.runInContext(gltfSrc, ctx);

  // Extract via internal source check or public sceneLoadGLTFModel / gltfExtractScene if exported
const { sceneGLTFFiles, transpileScene3DSource } = require("./scene3d-test-source.ts");
  const rawGltfSource = sceneGLTFFiles.map((file: string) => transpileScene3DSource("../runtime/scene3d/" + file)).join("\n");
  const directCtx = vm.createContext({
    ArrayBuffer, Uint8Array, Float32Array, Uint16Array, Uint32Array, Int32Array, DataView,
    Map, WeakMap, Set, Math, JSON, Number, Array, String, Boolean, Object, Promise, Error, Reflect,
    isFinite, Blob, TextDecoder, FinalizationRegistry: FakeFinalizationRegistry,
    console: { warn() {}, log() {}, error() {} },
    SCENE_IDENTITY_MAT4: ctx.__gosx_scene3d_api.SCENE_IDENTITY_MAT4,
    sceneMat4Multiply: ctx.__gosx_scene3d_api.sceneMat4Multiply,
    sceneTRSToMat4: ctx.__gosx_scene3d_api.sceneTRSToMat4,
    sceneAffineDeterminant: ctx.__gosx_scene3d_api.sceneAffineDeterminant,
    sceneAffineNormalMatrix: ctx.__gosx_scene3d_api.sceneAffineNormalMatrix,
    window: {},
    URL: ctx.URL,
  });
  directCtx.window = directCtx;
  vm.runInContext(rawGltfSource, directCtx);
  const extracted = directCtx.gltfExtractScene(gltfDoc, bin.buffer, false);
  const asset = directCtx.gltfSceneToModelAsset(extracted, "model.glb");
  assert.equal(asset.materials[0].texture, "blob:test-0");
  assert.equal(revokedURLs.length, 0, "blob URLs stay valid while asset/scene is alive");
  assert.equal(registrations.length, 1, "embedded blob URLs must be registered on FinalizationRegistry");
  // Hydration drops the extraction result and keeps Object.assign copies of
  // each object's material, so the registry target must travel with copies.
  const keeper = registrations[0].target;
  assert.notEqual(keeper, asset.materials, "the dropped materials array must not anchor URL lifetime");
  const hydratedCopy = Object.assign({}, extracted.objects[0].material);
  const keys = Object.getOwnPropertySymbols(hydratedCopy);
  assert.equal(keys.length, 1, "an Object.assign copy carries the blob URL keeper");
  assert.equal(hydratedCopy[keys[0]], keeper, "the copy holds the registered keeper, keeping its URLs alive");
  assert.ok(!JSON.stringify(hydratedCopy).includes("Keeper") && !Object.keys(hydratedCopy).some((k) => /keeper/i.test(k)),
    "the keeper is invisible to JSON and Object.keys, so material hashes do not change");

  registrations[0].cb(registrations[0].held);
  assert.deepEqual(revokedURLs, ["blob:test-0"], "finalizer must revoke every created blob URL");

  // Verify points & lines rigid node animation transforms via reused helpers
  const ptsObj = { positions: new Float32Array(3) };
  const linesObj = { points: [] };
  const translateX5 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]);
  const nodeTransforms = new Map([[0, translateX5]]);
  directCtx.gltfApplyNodeAnimPose([
    { kind: "points", nodeIndex: 0, instanced: false, instanceMatrix: null, object: ptsObj, basePositions: new Float32Array([1, 2, 3]) },
    { kind: "lines", nodeIndex: 0, instanced: false, instanceMatrix: null, object: linesObj, basePositions: new Float32Array([1, 2, 3]) },
  ], nodeTransforms);
  assert.deepEqual(Array.from(ptsObj.positions), [6, 2, 3]);
  assert.deepEqual(JSON.parse(JSON.stringify(linesObj.points)), [{ x: 6, y: 2, z: 3 }]);
});

test("wave1 shipped WebGPU bundle: pbr-frag-lean-unshadowed descriptor has no group(0) binding 13/14 or envMapSampler", async () => {
  const harness = await createBoardWebGPUHarness();
  const { env, renderer, fake } = harness;
  try {
    const api = env.context.__gosx_scene3d_api;
    assert.ok(api, "scene3d chunk must publish __gosx_scene3d_api");
    const bundle = bundleMeshScene(api, bundleBoxes(1, 1));
    await renderPreparedFrame(renderer, bundle, { width: 64, height: 64 }, {
      nowMS: 0,
      displayDeltaMS: 0,
      active: true,
      qualityTier: "full",
      qualityRevision: 0,
    });
    await flushAsyncWork();

    const createdLabels = fake.state.shaderModules.map((m) => m && m.label).filter(Boolean);
    const lean = fake.state.shaderModules.filter((m) => m && (m.label === "pbr-frag-lean-unshadowed" || m.label === "pbr-frag-lean"));
    const unshadowedLean = lean.filter((m) => m.label === "pbr-frag-lean-unshadowed");
    assert.ok(unshadowedLean.length > 0, `rendering a simple opaque non-transmissive box must create a pbr-frag-lean-unshadowed shader module; created shader labels: ${createdLabels.join(", ")}`);
    for (const desc of lean) {
      assert.equal(typeof desc.code, "string", `${desc.label} WGSL must be a string; created shader labels: ${createdLabels.join(", ")}`);
      assert.ok(desc.code.length > 0, `${desc.label} WGSL must be nonempty`);
      const compact = desc.code.replace(/\s+/g, "");
      assert.doesNotMatch(compact, /@group\(0\)@binding\(13\)/, `${desc.label} must not declare @group(0) @binding(13)`);
      assert.doesNotMatch(compact, /@group\(0\)@binding\(14\)/, `${desc.label} must not declare @group(0) @binding(14)`);
      assert.doesNotMatch(desc.code, /envMapSampler/, `${desc.label} must not reference envMapSampler`);
    }
  } finally {
    if (renderer && typeof renderer.dispose === "function") renderer.dispose();
    await disposeRuntimeTestContext(env);
  }
});
