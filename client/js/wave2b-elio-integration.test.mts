import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { FakeGPUDeviceLoss } from "./runtime-test-harness.ts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const { RecordingGL, runnerContext, floatCaps, testGraph } = require("./elio-graph-test-support.ts");
const { makeFakeGPUDevice } = require("./runtime-test-harness.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bootstrapDir = path.join(__dirname, "bootstrap-src");

const gpuConstants = {
  GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
};

function transpileTS(source: string) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

test("elio-graph pack() handles vectors, mat4x4, fixed arrays, param arrays, and zero-alloc scratch reuse", () => {
  const ctx = runnerContext();
  const G = ctx.window.__gosx_elio_graph;
  const layout = {
    size: 128,
    fields: [
      { name: "v2", offset: 0, type: "vec2<f32>" },
      { name: "v3", offset: 16, type: "vec3<f32>" },
      { name: "uv4", offset: 32, type: "vec4<u32>" },
      { name: "iv2", offset: 48, type: "vec2<i32>" },
      { name: "m", offset: 64, type: "mat4x4<f32>" },
    ],
  };
  const scratch: { buf?: ArrayBuffer } = {};
  const packed = G.pack(layout, {
    v2: [1.5, -2.25],
    v3: "param:dir",
    uv4: [1, 2, 3, 4],
    iv2: [-7, 9],
    m: [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 4, 5, 6, 1],
  }, { dir: [0.25, 0.5, 0.75] }, "unit-pack", scratch);

  assert.equal(packed, scratch.buf, "populates caller scratch backing buffer");
  const packed2 = G.pack(layout, {
    v2: [1.5, -2.25],
    v3: "param:dir",
    uv4: [1, 2, 3, 4],
    iv2: [-7, 9],
    m: [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 4, 5, 6, 1],
  }, { dir: [0.25, 0.5, 0.75] }, "unit-pack", scratch);
  assert.equal(packed2, packed, "reuses caller-provided scratch ArrayBuffer without allocating");
  const f32 = new Float32Array(packed);
  const u32 = new Uint32Array(packed);
  const i32 = new Int32Array(packed);
  assert.deepEqual([f32[0], f32[1]], [1.5, -2.25]);
  assert.deepEqual([f32[4], f32[5], f32[6]], [0.25, 0.5, 0.75]);
  assert.deepEqual([u32[8], u32[9], u32[10], u32[11]], [1, 2, 3, 4]);
  assert.deepEqual([i32[12], i32[13]], [-7, 9]);
  assert.equal(f32[16 + 5], 2);
  assert.equal(f32[16 + 12], 4);

  const arrLayout = {
    size: 32,
    fields: [{ name: "weights", offset: 0, type: "array<vec4<f32>, 2>", count: 2 }],
  };
  const arrBuf = G.pack(arrLayout, { weights: "param:rows" }, { rows: [[1, 2, 3, 4], [5, 6, 7, 8]] }, "arr-pack");
  assert.deepEqual(Array.from(new Float32Array(arrBuf)), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("elio-graph syncSceneGraphs & exports() drive custom graph lifecycle and isolate failures", () => {
  const ctx = runnerContext(gpuConstants);
  const G = ctx.window.__gosx_elio_graph;
  const fake = makeFakeGPUDevice();
  fake.device.lost = new Promise(() => {});
  const validation = new Map();
  const host = {
    device: fake.device,
    validation,
    create(device: object, kind: string, descriptor: { label: string }) {
      const h = { label: descriptor.label, kind };
      validation.set(h, { ready: true });
      return h;
    },
  };
  const mod = ctx.window.__gosx_scene3d_elio_ocean;
  const g1 = testGraph("webgpu");
  g1.name = "custom-sim";
  const owner: { _gosxCustomElio?: Record<string, object> } = {};
  const enc = () => fake.device.createCommandEncoder();
  const exports1 = G.syncSceneGraphs(owner, [{ id: "sim", module: mod, graphs: undefined, tier: "high", params: { windSpeed: 14 } }], "webgpu", host, { encoder: enc(), time: 1 });
  assert.ok(exports1 && exports1.sim && exports1.sim.disp0, "custom compute graph exposes disp0 export");
  const exportsDisabled = G.syncSceneGraphs(owner, [{ id: "sim", enabled: false, module: mod }], "webgpu", host, { encoder: enc(), time: 2 });
  assert.deepEqual(Object.keys(exportsDisabled), [], "disabling a graph removes its live exports and disposes its runner");
  assert.equal(Object.keys(owner._gosxCustomElio!).length, 0);
});

test("elio-graph-compute honors ELEMENT_BYTES, vertex/indirect usage, externalBuffers, and device.lost / rejected pipeline", async () => {
  const ctx = runnerContext(gpuConstants);
  const G = ctx.window.__gosx_elio_graph;
  const mod = ctx.window.__gosx_scene3d_elio_ocean;
  const fake = makeFakeGPUDevice();
  let resolveLost!: (loss: FakeGPUDeviceLoss) => void;
  fake.device.lost = new Promise((r) => { resolveLost = r; });

  const extBuf = fake.device.createBuffer({ label: "host-external", size: 64, usage: 128 });
  const graph = testGraph("webgpu");
  graph.resources = graph.resources.map((r) => {
    if (r.name === "h0") return { name: "h0", kind: "buffer", elementType: "mat4x4<f32>", count: 4, usage: "vertex" };
    if (r.name === "omega") return { name: "omega", kind: "buffer", stride: 12, count: 8, usage: "indirect" };
    return r;
  });
  const externalMap = { a0: extBuf };
  const validation = new Map();
  const failures: string[] = [];
  const host = {
    device: fake.device,
    validation,
    externalBuffers: externalMap,
    create(device: object, kind: string, descriptor: { label: string }) {
      const h = { label: descriptor.label, kind };
      validation.set(h, { ready: true });
      return h;
    },
  };
  const runner = G.create({ module: mod, backend: "webgpu", graph, host, onFail: (reason: string) => failures.push(reason) });
  const h0 = fake.state.buffers.find((b) => b.size === 4 * 64 && b !== extBuf);
  const omega = fake.state.buffers.find((b) => b.size === 8 * 12);
  assert.ok(h0, "mat4x4<f32> resource allocates 64 bytes per element");
  assert.ok((h0.usage & gpuConstants.GPUBufferUsage.VERTEX) !== 0, "vertex usage flag honored");
  assert.ok(omega, "explicit stride overrides elementType size");
  assert.ok((omega.usage & gpuConstants.GPUBufferUsage.INDIRECT) !== 0, "indirect usage flag honored");

  runner.dispose();
  assert.ok(!extBuf.destroyed, "externalBuffers borrowed from host are never destroyed on runner dispose");

  // device.lost triggers onFail cleanly on a fresh runner.
  const runner2 = G.create({ module: mod, backend: "webgpu", graph, host, onFail: (reason: string) => failures.push(reason) });
  resolveLost({ reason: "destroyed", message: "lost" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(runner2.failed, "device-lost");
  assert.ok(failures.includes("device-lost"));

  // Rejected async pipeline validation invokes onFail cleanly instead of spinning forever.
  const badFake = makeFakeGPUDevice();
  badFake.device.lost = new Promise(() => {});
  const badValidation = new Map();
  const badFailures: string[] = [];
  const badRunner = G.create({
    module: mod,
    backend: "webgpu",
    graph,
    host: {
      device: badFake.device,
      validation: badValidation,
      create(_d: object, _k: string, desc: { label: string }) {
        const h = { label: desc.label };
        badValidation.set(h, { ready: false, failed: true, error: "bad-shader" });
        return h;
      },
    },
    onFail: (reason: string) => badFailures.push(reason),
  });
  assert.equal(badRunner.run({ time: 1, dt: 1 / 60, encoder: badFake.device.createCommandEncoder() }), false);
  assert.equal(badRunner.failed, "pipeline-failed");
  assert.deepEqual(badFailures, ["pipeline-failed"]);
});

test("elio-graph-gather honors r.count len uniform, reuses feedScratch/bumps version, and deletes incomplete MRT FBOs", () => {
  const ctx = runnerContext();
  const G = ctx.window.__gosx_elio_graph;
  const gl = new RecordingGL({ incompleteMultiTarget: true });
  const glComplete = new RecordingGL({ incompleteMultiTarget: false });

  // Custom single-pass gather module with explicit buffer length uniform + fed buffer.
  const module = {
    kernels: {
      readLen: {
        name: "read_len",
        format: "glsl",
        glsl: "#version 300 es\nprecision highp float;\nuniform sampler2D srcTex;\nuniform uint srcLen;\nout vec4 outColor;\nvoid main(){outColor=vec4(float(srcLen),0.,0.,1.);}",
        uniforms: [],
        gatherLayout: {
          uniforms: [],
          inputs: [{ name: "src", sampler: "srcTex", length: "srcLen" }],
          outputs: [{ name: "dst", location: 0 }],
        },
      },
      mrtWrite: {
        name: "mrt_write",
        format: "glsl",
        glsl: "#version 300 es\nprecision highp float;\nout vec4 o0; out vec4 o1;\nvoid main(){o0=vec4(1.);o1=vec4(2.);}",
        uniforms: [],
        gatherLayout: {
          uniforms: [],
          inputs: [],
          outputs: [{ name: "a", location: 0 }, { name: "b", location: 1 }],
        },
      },
    },
  };
  const graphLen = {
    name: "cnt-test",
    backend: "webgl2",
    tier: "high",
    version: 1,
    params: [{ name: "srcData", type: "vec4<f32>[]", source: { kind: "value", value: [1, 2, 3, 4] } }],
    resources: [
      { name: "srcBuf", kind: "buffer", elementType: "vec4<f32>", count: 5, width: 4, feed: "srcData" },
      { name: "outTex", kind: "texture", format: "rgba16float", width: 4, height: 1 },
    ],
    passes: [{
      name: "run-len",
      type: "kernel",
      kernel: "read_len",
      entry: "read_len",
      when: "always",
      target: { width: 4, height: 1 },
      bindings: [{ name: "src", resource: "srcBuf" }, { name: "dst", resource: "outTex", level: 0 }],
      uniforms: [],
    }],
    exports: { outTex: "outTex" },
  };

  const runnerLen = G.create({ module, backend: "webgl2", graph: graphLen, host: { gl: glComplete, caps: floatCaps, textureCache: { _sceneTextureEpoch: 0 } } });
  assert.equal(runnerLen.run({ time: 1, dt: 1 / 60 }), true);
  assert.equal(glComplete.created.program[0].uniforms.get("srcLen"), 5, "uses exact r.count (5) rather than padded w*h (8)");
  const expFirst = runnerLen.export("outTex");
  assert.ok(expFirst);
  runnerLen.setValue("srcData", new Float32Array([5, 6, 7, 8]));
  runnerLen.run({ time: 2, dt: 1 / 60 });
  const allocsBefore = glComplete.created.buffer.length;
  runnerLen.setValue("srcData", new Float32Array([9, 10, 11, 12]));
  runnerLen.run({ time: 3, dt: 1 / 60 });
  assert.equal(glComplete.created.buffer.length, allocsBefore, "feed() reuses existing resources without extra GL buffer allocations");

  // Incomplete MRT FBO must be deleted immediately when falling back to split targets.
  const mrtGraph = {
    name: "mrt-fallback",
    backend: "webgl2",
    tier: "high",
    version: 1,
    params: [],
    resources: [
      { name: "o0", kind: "texture", format: "rgba16float", width: 4, height: 4 },
      { name: "o1", kind: "texture", format: "rgba16float", width: 4, height: 4 },
    ],
    passes: [{
      name: "mrt",
      type: "kernel",
      kernel: "mrt_write",
      entry: "mrt_write",
      when: "always",
      target: { width: 4, height: 4 },
      bindings: [{ name: "a", resource: "o0", level: 0 }, { name: "b", resource: "o1", level: 0 }],
      uniforms: [],
    }],
    exports: { o0: "o0" },
  };
  const mrtRunner = G.create({ module, backend: "webgl2", graph: mrtGraph, host: { gl, caps: floatCaps, textureCache: { _sceneTextureEpoch: 0 } } });
  assert.equal(mrtRunner.run({ time: 1, dt: 1 / 60 }), true);
  const failedMRT = gl.created.framebuffer.filter((f) => Object.keys(f.attachments).length > 1);
  assert.equal(failedMRT.length, 1);
  assert.equal(failedMRT[0].deleted, true, "incomplete multi-target FBO is immediately deleted");
});

function extractFn(src: string, sig: string) {
  const start = src.indexOf(sig);
  assert.ok(start >= 0, `missing ${sig}`);
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) break; }
  }
  return src.slice(start, i + 1);
}

test("pipeline-recovery scopes custom gosx-elio-custom-<id>-* failures to elioGraph:<id>", () => {
  const webgpuBundleSrc = readSceneRendererBackendSrc("webgpu");
  const snippet = [
    extractFn(webgpuBundleSrc, "function wgpuOptionalPipelinePass("),
    extractFn(webgpuBundleSrc, "function wgpuRecoverPipeline("),
  ].join("\n");
  const ctx = vm.createContext({ window: {}, Set, Array, Object, RegExp, console });
  vm.runInContext(transpileTS(snippet), ctx);
  assert.equal(ctx.wgpuOptionalPipelinePass("gosx-elio-custom-caustics-step"), "elioGraph:caustics");
  assert.equal(ctx.wgpuOptionalPipelinePass("gosx-elio-custom-wake-step"), "elioGraph:wake");
  assert.equal(ctx.wgpuOptionalPipelinePass("gosx-elio-test-ocean_evolve"), "elioGraph");
  const failures: { pass: string; label: string; msg: string }[] = [];
  const guard = { disposed: false, coreError: "", disabled: new Set(), failures: [], changed() {} };
  const truth = { pipelineFailure(pass: string, label: string, msg: string) { failures.push({ pass, label, msg }); } };
  const canvas = { parentNode: null };
  ctx.wgpuRecoverPipeline(guard, canvas, truth, "gosx-elio-custom-caustics-step", "wgsl compile error");
  assert.equal(guard.disabled.has("elioGraph:caustics"), true);
  assert.equal(guard.disabled.has("elioGraph"), false);
  assert.deepEqual(failures.map((f) => f.pass), ["elioGraph:caustics"]);
});

test("WebGPU PR #13 Selena surface instanced culling & gosx:elio resource refs wire end-to-end across WebGPU and WebGL2", () => {
  const webgpuBundleSrc = readSceneRendererBackendSrc("webgpu");
  const webglBundleSrc = readSceneRendererBackendSrc("webgl");
  const coreSrc = fs.readFileSync(path.join(bootstrapDir, "10-runtime-scene-core.ts"), "utf8");
  const schemaSrc = fs.readFileSync(path.join(bootstrapDir, "15-scene-ir-schema.ts"), "utf8");

  assert.match(webgpuBundleSrc, /function wgpuInstancedCullReady\([^)]*\)\s*\{\s*return Boolean\(cullSys && cullSys\.isReady\(\)\)/);
  assert.match(webgpuBundleSrc, /wgpuInstancedPipelineParts\(detail,\s*lean \? pipeState\._lpL : pipeState\.pbrPipelineLayout,\s*pipeState\.detailResources,[\s\S]*?isCull \? "pbr-instanced-cull" : undefined\)/);
  assert.match(webgpuBundleSrc, /const pipeline = cullSys\.matrixInput \? getPBRInstancedPipeline : getPBRInstancedCullPipeline;/);
  assert.match(webgpuBundleSrc, /pipeline\(drawState\.pipeState, device, blendMode, meshDepthState, variant, meshDS\)/);
  assert.match(webgpuBundleSrc, /function wgpuSyncElioSceneGraphs\(/);
  assert.match(webglBundleSrc, /function sceneWebGLSyncElioGraphs\(/);
  assert.match(webglBundleSrc, /function sceneWebGLBindElioUrl\(/);
  assert.match(webglBundleSrc, /_gosxElioExports\s*\|\|=\s*Object\.create\(null\)\)\.ocean/);
  assert.match(coreSrc, /rawSceneComputeGraphs/);
  assert.match(schemaSrc, /validateSceneIRArray\(bundle,\s*"computeGraphs",\s*errors\)/);

  // Execute the real parse/live-view/live-buffer/instanced-cull helpers from the canonical WebGPU source set.
  const sandbox = vm.createContext({
    window: {},
    Map, Set, WeakMap, Array, Object, String, Boolean, Number, Math, Float32Array,
    sceneNumber(v: unknown, d: number) { return Number.isFinite(Number(v)) ? Number(v) : d; },
    sceneSelenaMaterialValue(mat: { customUniforms?: Record<string, unknown> } | null, name: string) { return mat?.customUniforms?.[name]; },
    sceneWebGPUDiagnostics() { return {}; },
    GPUShaderStage: gpuConstants.GPUShaderStage,
  });
  const snippet = [
    extractFn(webgpuBundleSrc, "function sceneSelenaResourceRef("),
    extractFn(webgpuBundleSrc, "function sceneSelenaParseResourceRef("),
    extractFn(webgpuBundleSrc, "function sceneSelenaWaterSystem("),
    extractFn(webgpuBundleSrc, "function sceneSelenaLiveTextureView("),
    extractFn(webgpuBundleSrc, "function sceneSelenaLiveBuffer("),
    extractFn(webgpuBundleSrc, "function wgpuInstancedSurface("),
    extractFn(webgpuBundleSrc, "function wgpuInstancedPipelineParts("),
    extractFn(webgpuBundleSrc, "function wgpuInstancedCullReady("),
  ].join("\n");
  vm.runInContext(transpileTS(snippet), sandbox);

  const viewObj = { tag: "elio-view" }, bufObj = { tag: "elio-buf" };
  const selenaState = {
    waterSystems: new Map(),
    elioExports: { ocean: { disp0: { view: viewObj } }, sim: { particleBuf: { buffer: bufObj } } },
  };
  const mat = { customUniforms: { dispMap: "gosx:elio:ocean:disp0", simBuf: { resource: "elio:sim:particleBuf" } } };
  assert.equal(sandbox.sceneSelenaLiveTextureView(selenaState, mat, { name: "dispMap" }), viewObj);
  assert.equal(sandbox.sceneSelenaLiveBuffer(selenaState, mat, { name: "simBuf" }), bufObj);
  assert.equal(sandbox.wgpuInstancedCullReady({ isReady: () => true }, { key: "surface0" }), true);
  const parts = sandbox.wgpuInstancedPipelineParts({ key: "surface0", pipelineLayout: "SL", fragment: "SF" }, "PL", {}, () => "PF", "pbr-instanced-cull");
  assert.equal(parts.name, "surface0:pbr-instanced-cull");
  assert.equal(parts.layout, "SL");
  assert.equal(parts.fragment, "SF");
});
