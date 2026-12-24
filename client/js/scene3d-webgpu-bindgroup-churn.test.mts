import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findRoot(): string {
  const candidates = [
    path.join(__dirname, "../.."),
    path.join(__dirname, "../../.."),
    path.join(__dirname, "../../../.."),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "client/runtime/scene3d/rendergraph-wgpu.ts"))) return c;
  }
  return candidates[0] as string;
}
const ROOT = findRoot();

let readSceneRendererBackendSrc: any = null;
{
  const urls: string[] = [
    new URL("./scene3d-renderer-source-set.ts", import.meta.url).href,
    pathToFileURL(path.join(ROOT, "client/js/scene3d-renderer-source-set.ts")).href,
  ];
  let lastErr: unknown = null;
  for (const u of urls) {
    try {
      const mod: any = await import(u);
      readSceneRendererBackendSrc =
        mod.readSceneRendererBackendSrc ?? mod.default?.readSceneRendererBackendSrc ?? mod.default;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (typeof readSceneRendererBackendSrc !== "function") throw lastErr;
}

function loadTS(): any {
  const candidates = [
    path.join(ROOT, "client/runtime/node_modules/typescript"),
    path.join(__dirname, "../runtime/node_modules/typescript"),
    path.join(ROOT, "runtime/node_modules/typescript"),
  ];
  for (const c of candidates) {
    try {
      return require(c);
    } catch {
      // try next
    }
  }
  return require("typescript");
}
const ts: any = loadTS();

function transpileTS(source: string): string {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

const SRC_SCENE3D = path.join(ROOT, "client/runtime/scene3d");
const COMPILED_RENDERGRAPH = transpileTS(fs.readFileSync(path.join(SRC_SCENE3D, "rendergraph-wgpu.ts"), "utf8"));
const COMPILED_VOLUMETRICS = transpileTS(fs.readFileSync(path.join(SRC_SCENE3D, "volumetrics-wgpu.ts"), "utf8"));
const COMPILED_WBOIT = transpileTS(fs.readFileSync(path.join(SRC_SCENE3D, "wboit-wgpu.ts"), "utf8"));
const COMPILED_WEBGPU = transpileTS(readSceneRendererBackendSrc("webgpu"));

async function flushAsyncWork(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  await Promise.resolve();
}

function makeWireupMockGPUDevice(): any {
  const calls: any = {
    shaderModules: [],
    bindGroupLayouts: [],
    pipelineLayouts: [],
    bindGroups: [],
    pipelines: [],
    textures: [],
    destroyedTextures: [],
    buffers: [],
    destroyedBuffers: [],
    bufferWrites: [],
    renderPasses: [],
    computePasses: [],
    draws: [],
  };
  let nextId = 1;
  const device: any = checkGPUBindings({
    limits: { maxTextureDimension2D: 4096, maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
    features: new Set(["timestamp-query"]),
    __gosxPipelineGuard: { canvasView: null as any, disabled: new Set(), failures: [], disposed: false, coreError: "", changed(): void {} },
    queue: {
      writeBuffer(buf: any, offset: any, data: any): void {
        calls.bufferWrites.push({ buf, offset, byteLength: data ? data.byteLength : 0 });
      },
      submit(): void {},
    },
    pushErrorScope(): void {},
    popErrorScope(): Promise<null> { return Promise.resolve(null); },
    createShaderModule(desc: any): any {
      const m = { id: nextId++, desc };
      calls.shaderModules.push(m);
      return m;
    },
    createBindGroupLayout(desc: any): any {
      const l = { id: nextId++, desc };
      calls.bindGroupLayouts.push(l);
      return l;
    },
    createPipelineLayout(desc: any): any {
      const l = { id: nextId++, desc };
      calls.pipelineLayouts.push(l);
      return l;
    },
    createBindGroup(desc: any): any {
      const bg = { id: nextId++, desc };
      calls.bindGroups.push(bg);
      return bg;
    },
    createSampler(desc: any): any { return { id: nextId++, desc }; },
    createBuffer(desc: any): any {
      const b: any = { id: nextId++, size: desc.size, desc, destroy(): void { calls.destroyedBuffers.push(b); } };
      calls.buffers.push(b);
      return b;
    },
    createTexture(desc: any): any {
      const t: any = {
        id: nextId++,
        desc,
        label: desc && desc.label, usage: desc.usage,
        width: desc && desc.width, height: desc && desc.height,
        createView(v?: any): any { return { id: nextId++, textureId: t.id, label: desc && desc.label, viewDesc: v || {} }; },
        destroy(): void { calls.destroyedTextures.push(t); },
      };
      calls.textures.push(t);
      return t;
    },
    createRenderPipeline(desc: any): any {
      const p = { id: nextId++, desc };
      calls.pipelines.push(p);
      return p;
    },
    createRenderPipelineAsync(desc: any): Promise<any> {
      const p = { id: nextId++, desc };
      calls.pipelines.push(p);
      return Promise.resolve(p);
    },
    createComputePipeline(desc: any): any {
      const p = { id: nextId++, desc };
      calls.pipelines.push(p);
      return p;
    },
    createQuerySet(desc: any): any { return { id: nextId++, desc, destroy(): void {} }; },
    createCommandEncoder(desc?: any): any {
      return {
        desc,
        beginRenderPass(passDesc: any): any {
          const rec: any = { label: passDesc && passDesc.label, passDesc, draws: 0, ended: false };
          calls.renderPasses.push(rec);
          return {
            setPipeline(): void {}, setBindGroup(): void {}, setVertexBuffer(): void {},
            setIndexBuffer(): void {}, setViewport(): void {}, setScissorRect(): void {},
            draw(count: any): void { rec.draws++; calls.draws.push({ type: "draw", count }); },
            drawIndexed(count: any, inst: any): void { rec.draws++; calls.draws.push({ type: "drawIndexed", count, inst }); },
            end(): void { rec.ended = true; },
          };
        },
        beginComputePass(passDesc?: any): any {
          const rec: any = {
            label: passDesc && passDesc.label,
            timestampWrites: passDesc ? passDesc.timestampWrites : undefined,
            dispatches: 0, ended: false,
          };
          calls.computePasses.push(rec);
          return {
            setPipeline(): void {}, setBindGroup(): void {},
            dispatchWorkgroups(): void { rec.dispatches++; },
            end(): void { rec.ended = true; },
          };
        },
        resolveQuerySet(): void {}, copyBufferToBuffer(): void {},
        copyTextureToTexture(): void {}, copyBufferToTexture(): void {}, copyTextureToBuffer(): void {},
        finish(): any { return { id: nextId++ }; },
      };
    },
  });
  return { device, calls };
}

function createWebGPURendererVM(opts: any = {}): any {
  const sandbox: any = {
    console: { warn(): void {}, log(): void {}, error(): void {} },
    Math, JSON, Number, Object, Array, String, Boolean, Set, Map, WeakMap,
    Float32Array, Uint32Array, Uint16Array, Uint8Array, Int32Array, ArrayBuffer, DataView, Promise,
    performance: { now: (): number => 16.6 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x4, STORAGE_BINDING: 0x8, COPY_SRC: 0x1, COPY_DST: 0x2 },
    GPUBufferUsage: { UNIFORM: 64, STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, VERTEX: 32, INDEX: 16, INDIRECT: 256 },
    GPUColorWrite: { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 },
    GPUMapMode: { READ: 1 },
    sceneNumber(v: any, fb: any): any { const n = Number(v); return Number.isFinite(n) ? n : fb; },
    sceneBool(v: any, fb: any): any { return v == null ? fb : !!v; },
    sceneClamp(v: any, lo: any, hi: any): any { return Math.max(lo, Math.min(hi, v)); },
    sceneMat4Identity(): any { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; },
    sceneMat4Invert(out: any, a: any): any { out.set(a); return true; },
    sceneMat4MultiplyInto(out: any, a: any): any { out.set(a); return out; },
    sceneNormalizeMaterialAlphaCutoff(v: any): any { const n = Number(v); return Number.isFinite(n) ? n : 0; },
    sceneWebGPULightTypeCode(k: any): any { return k === "directional" ? 0 : k === "point" ? 1 : k === "spot" ? 2 : 3; },
    sceneWebGPUColorTarget(format: any, selective: any): any { return selective ? { format, selective: true } : format; },
    sceneWebGPUColorFragment(module: any, targetFormat: any, blend: any): any {
      return { module, entryPoint: "fragmentMain", targets: [{ format: typeof targetFormat === "string" ? targetFormat : targetFormat.format || "rgba16float", blend }] };
    },
    sceneWebGPUPipelineKind(reflected: any, base: any): any { return reflected ? base + "-cw" : base; },
    sceneWebGPUIsSelenaMaterial(): boolean { return false; },
    sceneWebGPUPostFrameContext(ctx: any): any {
      return Object.assign({ lights: (ctx && ctx.lights) || [], environment: (ctx && ctx.environment) || null, depthView: ctx && ctx.depthView, samples: (ctx && ctx.samples) || 1, inlineTiming: Boolean(ctx && ctx.inlineTiming) }, ctx || {});
    },
    sceneAtmosphereInverse(vp: any): any { return vp ? new Float32Array(vp as any) : new Float32Array(16); },
    createSceneAtmospherePostWebGPU(): any {
      return { begin(): void {}, apply(a: any): any { return a.output; }, dispose(): void {} };
    },
    createSceneWebGPUMipBloom(): any {
      return { preparePipelines(): void {}, apply(a: any): any { return a.output; }, dispose(): void {} };
    },
    renderTruth(): any { return { enabled: (): boolean => false, chain: (): any[] => [] }; },
    __gosx_scene3d_api: {},
    __gosx_scene3d_postfx_webgpu_api: {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx: any = vm.createContext(sandbox);
  if (opts.includeRenderGraph) vm.runInContext(COMPILED_RENDERGRAPH, ctx);
  if (opts.includeVolumetrics) vm.runInContext(COMPILED_VOLUMETRICS, ctx);
  if (opts.includeWBOIT !== false) {
    vm.runInContext(COMPILED_WBOIT, ctx);
    vm.runInContext(`
      if (typeof wgpuCreateWBOIT === "function") {
        window.__gosx_scene3d_postfx_webgpu_api.wboit = function(resources, helpers) {
          return wgpuCreateWBOIT(resources, helpers);
        };
      }
    `, ctx);
  }

  const preamble = `
    var SCENE_POST_TONE_MAPPING = "toneMapping";
    var SCENE_POST_BLOOM = "bloom";
    var SCENE_POST_SSAO = "ssao";
    var SCENE_POST_DOF = "dof";
    var SCENE_POST_FXAA = "fxaa";
    var SCENE_POST_VIGNETTE = "vignette";
    var SCENE_POST_COLOR_GRADE = "colorGrade";
    var SCENE_POST_CUSTOM_POST = "customPost";
    var WGSL_POINTS_SHADE = "";
    var WGSL_POINTS_UNIFORM_FIELDS = "";
    function sceneAtmospherePostUniforms() { return new Float32Array(32); }
    function sceneWebGPUToneMapMode() { return 0; }
    function sceneAtmosphereEffects(e) { return e; }
    function sceneDetailVariantKey(k) { return "detail:" + k; }
    function sceneWebGPUSelenaSurfaceVariant() { return null; }
    function sceneShadowLightSpaceMatrix() { return new Float32Array(16); }
    function renderShadowPass() {}
    function wgpuInstancedPipelineParts(d, layout, detail, fragFn, kind) { return { name: kind || "pbr-instanced", layout, vertex: null, fragment: fragFn(d) }; }
  `;
  vm.runInContext(preamble, ctx);
  vm.runInContext(COMPILED_WEBGPU, ctx);
  vm.runInContext(`
    createSceneAtmospherePostWebGPU = function() {
      return { begin() {}, apply({ output }) { return output; }, dispose() {} };
    };
    globalThis.__createFrameBindGroup = (typeof createFrameBindGroup === "function") ? createFrameBindGroup : null;
  `, ctx);
  return { sandbox, ctx };
}

function makePost(): any {
  const { ctx } = createWebGPURendererVM({ includeRenderGraph: false, includeVolumetrics: false });
  const { device, calls } = makeWireupMockGPUDevice();
  const post = ctx.wgpuCreatePostProcessor(device, "bgra8unorm");
  return { ctx, device, calls, post };
}

function distinctView(device: any, label: string): any {
  return device.createTexture({ label, width: 4, height: 4, format: "bgra8unorm", usage: 0x14 }).createView();
}

test("1. wgpuCreatePostProcessor has zero steady-state bindGroup churn across frames and invalidates cleanly on resize", async () => {
  const { device, calls, post } = makePost();
  const effects: any[] = [
    { kind: "bloom", threshold: 0.8, radius: 4, intensity: 0.6, scale: 0.5 },
    { kind: "ssao", radius: 2, intensity: 0.5, bias: 0.01 },
    { kind: "fxaa" },
    { kind: "vignette", intensity: 0.25 },
    { kind: "colorGrade", exposure: 1.0, contrast: 1.1, saturation: 1.0 },
    { kind: "toneMapping", exposure: 1.0, mode: "aces", contrast: 1.0 },
  ];
  post.getSceneTarget(320, 180);
  post.preparePipelines(effects, 4);
  await flushAsyncWork();

  const msaaDepthView = distinctView(device, "msaa-depth-320");
  const finalView: any = (device.__gosxPipelineGuard.canvasView = { id: 9999, label: "swapchain-view" });
  const frameCtx: any = { lights: [], depthView: msaaDepthView, samples: 4 };
  post.apply(device.createCommandEncoder({}), effects, 320, 180, 320, 180, finalView, { x: 0, y: 1, z: 5 }, frameCtx);
  const afterF1 = calls.bindGroups.length;
  assert.ok(afterF1 > 0, `expected frame 1 to create bind groups, got ${afterF1}`);

  for (let f = 2; f <= 5; f++) {
    post.apply(device.createCommandEncoder({}), effects, 320, 180, 320, 180, finalView, { x: 0, y: 1, z: 5 }, frameCtx);
    assert.equal(calls.bindGroups.length, afterF1, `frame ${f} must create 0 new bind groups`);
  }

  // Resize to 640x360: new final view + new MSAA depth view.
  const msaaDepthView2 = distinctView(device, "msaa-depth-640");
  const finalView2: any = (device.__gosxPipelineGuard.canvasView = { id: 10000, label: "swapchain-view-640" });
  const frameCtx2: any = { lights: [], depthView: msaaDepthView2, samples: 4 };
  post.apply(device.createCommandEncoder({}), effects, 640, 360, 640, 360, finalView2, { x: 0, y: 1, z: 5 }, frameCtx2);
  assert.ok(calls.bindGroups.length > afterF1, "resize frame must recreate bind groups");
  const afterResize = calls.bindGroups.length;
  for (let f = 0; f < 3; f++) {
    post.apply(device.createCommandEncoder({}), effects, 640, 360, 640, 360, finalView2, { x: 0, y: 1, z: 5 }, frameCtx2);
    assert.equal(calls.bindGroups.length, afterResize, "post-resize steady-state frames must create 0 new bind groups");
  }

  // copySceneColor: 1 bind group on first call, 0 on repeats (same src/dst views).
  const srcView = distinctView(device, "copy-src");
  const dstView = distinctView(device, "copy-dst");
  const beforeCopy = calls.bindGroups.length;
  post.copySceneColor(device.createCommandEncoder({}), srcView, dstView);
  assert.equal(calls.bindGroups.length, beforeCopy + 1, "first copySceneColor must create exactly 1 bind group");
  post.copySceneColor(device.createCommandEncoder({}), srcView, dstView);
  post.copySceneColor(device.createCommandEncoder({}), srcView, dstView);
  assert.equal(calls.bindGroups.length, beforeCopy + 1, "repeated copySceneColor must create 0 new bind groups");
  post.dispose();
});

test("2. anonymous post effects at distinct chain indices do not collide or thrash bind groups", async () => {
  const { device, calls, post } = makePost();
  const effects: any[] = [
    { kind: "vignette", intensity: 0.2 },
    { kind: "vignette", intensity: 0.5 },
    { kind: "ssao", radius: 2, intensity: 0.4, bias: 0.01 },
  ];
  post.getSceneTarget(320, 180);
  post.preparePipelines(effects, 4);
  await flushAsyncWork();

  const msaaDepthView = distinctView(device, "msaa-depth-320");
  const finalView: any = { id: 9999, label: "swapchain-view" };
  const frameCtx: any = { lights: [], depthView: msaaDepthView, samples: 4 };
  post.apply(device.createCommandEncoder({}), effects, 320, 180, 320, 180, finalView, { x: 0, y: 1, z: 5 }, frameCtx);
  const afterF1 = calls.bindGroups.length;
  assert.ok(afterF1 > 0, `expected frame 1 to create bind groups, got ${afterF1}`);

  for (let f = 2; f <= 4; f++) {
    post.apply(device.createCommandEncoder({}), effects, 320, 180, 320, 180, finalView, { x: 0, y: 1, z: 5 }, frameCtx);
    assert.equal(calls.bindGroups.length, afterF1, `frame ${f} must create 0 new bind groups (no collision/thrash between anonymous vignettes)`);
  }
  post.dispose();
});

test("3. wgpuCreateWBOIT resolve has zero steady-state bindGroup churn and recreates on view/resize changes", async () => {
  const { ctx } = createWebGPURendererVM({ includeRenderGraph: false, includeVolumetrics: false });
  const { device, calls } = makeWireupMockGPUDevice();
  const createWBOIT: any =
    ctx.__gosx_scene3d_postfx_webgpu_api?.wboit ?? ctx.wgpuCreateWBOIT;
  assert.equal(typeof createWBOIT, "function", "wgpuCreateWBOIT must be exposed in the VM");
  const wboit: any = createWBOIT(() => ({ device }));
  wboit.prepare(64, 64, "rgba16float");
  await flushAsyncWork();

  const opaqueA = distinctView(device, "opaque-a");
  const outA = distinctView(device, "wboit-out-a");
  const params: any = { opacity: 1, weightPower: 3, depthScale: 1 };

  const beforeResolve = calls.bindGroups.length;
  wboit.resolve(device.createCommandEncoder({}), opaqueA, outA, params, 64, 64, "rgba16float");
  const afterF1 = calls.bindGroups.length;
  assert.equal(afterF1, beforeResolve + 1, `first WBOIT resolve must create exactly 1 bind group, got ${afterF1 - beforeResolve}`);
  for (let f = 2; f <= 4; f++) {
    wboit.resolve(device.createCommandEncoder({}), opaqueA, outA, params, 64, 64, "rgba16float");
    assert.equal(calls.bindGroups.length, afterF1, `resolve frame ${f} must create 0 new bind groups`);
  }

  // New opaque view: exactly 1 new bind group, then steady state again.
  const opaqueB = distinctView(device, "opaque-b");
  wboit.resolve(device.createCommandEncoder({}), opaqueB, outA, params, 64, 64, "rgba16float");
  assert.equal(calls.bindGroups.length, afterF1 + 1, "resolve with a new opaque view must create exactly 1 new bind group");
  const afterOpaqueB = calls.bindGroups.length;
  wboit.resolve(device.createCommandEncoder({}), opaqueB, outA, params, 64, 64, "rgba16float");
  assert.equal(calls.bindGroups.length, afterOpaqueB, "repeat resolve with same opaque view must create 0 new bind groups");

  // Resize: prepare recreates targets; next resolve creates 1 bind group, then 0.
  wboit.prepare(128, 128, "rgba16float");
  await flushAsyncWork();
  wboit.resolve(device.createCommandEncoder({}), opaqueB, outA, params, 128, 128, "rgba16float");
  assert.equal(calls.bindGroups.length, afterOpaqueB + 1, "resolve after resize must create exactly 1 new bind group");
  const afterResize = calls.bindGroups.length;
  wboit.resolve(device.createCommandEncoder({}), opaqueB, outA, params, 128, 128, "rgba16float");
  assert.equal(calls.bindGroups.length, afterResize, "repeat resolve after resize must create 0 new bind groups");
});

test("4. createFrameBindGroup reuses cached bind group on unchanged deps and invalidates on view change", () => {
  const { ctx } = createWebGPURendererVM({ includeRenderGraph: false, includeVolumetrics: false });
  const { device, calls } = makeWireupMockGPUDevice();
  const createFrameBindGroup: any = ctx.__createFrameBindGroup ?? ctx.createFrameBindGroup;
  assert.equal(typeof createFrameBindGroup, "function", "createFrameBindGroup must be exposed in the VM");

  const buf = (): any => device.createBuffer({ size: 256, usage: 64 | 8 });
  const samp = (): any => device.createSampler({});
  const txViewA: any = { id: 9101, label: "transmission-a" };
  const txViewB: any = { id: 9102, label: "transmission-b" };

  const uniformState: any = {
    iblResources: { active: false, brdfLUT: null, irradiance: null, radiance: null },
    localProbes: undefined,
    envMapResources: { active: false, record: null },
    transmissionResources: { uniform: buf(), sampler: samp() },
    transmissionView: txViewA,
    shadowAtlasView: null,
  };
  const gpuRes: any = {
    frameBindGroupLayout: { id: 9201, label: "frame-layout" },
    frameUniformBuffer: buf(),
    lightStorageBuffer: buf(),
    fogUniformBuffer: buf(),
    envUniformBuffer: buf(),
    dummyShadowArrayView: { id: 9202 },
    placeholderCubeArrayView: { id: 9203 },
    placeholderView: { id: 9204 },
    comparisonSampler: samp(),
    shadowUniformBuffer: buf(),
    linearSampler: samp(),
    envMapSampler: samp(),
    dummyShadowAtlasUniformBuffer: buf(),
    lightGridState: undefined,
  };
  const shadowV0: any = { id: 9301, label: "shadow-v0" };
  const shadowV1: any = { id: 9302, label: "shadow-v1" };

  const base = calls.bindGroups.length;
  const bg1 = createFrameBindGroup(uniformState, gpuRes, device, shadowV0, shadowV1);
  assert.equal(calls.bindGroups.length, base + 1, "first createFrameBindGroup must create exactly 1 bind group");
  const bg2 = createFrameBindGroup(uniformState, gpuRes, device, shadowV0, shadowV1);
  const bg3 = createFrameBindGroup(uniformState, gpuRes, device, shadowV0, shadowV1);
  const bg4 = createFrameBindGroup(uniformState, gpuRes, device, shadowV0, shadowV1);
  assert.ok(bg1 === bg2 && bg2 === bg3 && bg3 === bg4, "unchanged deps must return the cached bind group identity");
  assert.equal(calls.bindGroups.length, base + 1, "calls 2..4 must create 0 new bind groups");

  uniformState.transmissionView = txViewB;
  const bg5 = createFrameBindGroup(uniformState, gpuRes, device, shadowV0, shadowV1);
  assert.ok(bg5 !== bg1, "changed transmissionView must return a new bind group");
  assert.equal(calls.bindGroups.length, base + 2, "changed transmissionView must create exactly 1 new bind group");
  const bg6 = createFrameBindGroup(uniformState, gpuRes, device, shadowV0, shadowV1);
  assert.ok(bg6 === bg5, "repeat call with new transmissionView must return the cached bind group");
  assert.equal(calls.bindGroups.length, base + 2, "repeat call must create 0 new bind groups");
});
