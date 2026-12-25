import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");

const ROOT = path.join(__dirname, "../..");
const PIPELINES = "client/runtime/scene3d/webgpu-pipeline-cache.ts";
const SHADOW_PASS = "client/runtime/scene3d/webgpu-shadow-pass.ts";

function transpile(relPath: string) {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

interface MockObject { id: number; desc: object }
interface MockCalls {
  pipelines: MockObject[];
  renderPasses: { label?: string; passDesc: GPURenderPassDescriptor; draws: number }[];
  computePasses: { label?: string; dispatches: [x: number, y?: number, z?: number][] }[];
  bufferWrites: { buf: object; offset: number; byteLength: number }[];
  textures: MockObject[]; buffers: MockObject[]; destroyed: object[];
  draws: { type: "draw" | "drawIndexed"; count: number }[];
  viewports: number[][]; scissors: number[][];
}
type MockDevice = ReturnType<typeof makeMockWebGPUDevice>["device"];
function makeMockWebGPUDevice() {
  const calls: MockCalls = {
    pipelines: [],
    renderPasses: [],
    computePasses: [],
    bufferWrites: [],
    textures: [],
    buffers: [],
    destroyed: [],
    draws: [],
    viewports: [],
    scissors: [],
  };
  let nextId = 1;
  const device = checkGPUBindings({
    limits: { maxTextureDimension2D: 4096 },
    queue: {
      writeBuffer(buf: object, offset: number, data: ArrayBufferView) {
        calls.bufferWrites.push({ buf, offset, byteLength: data.byteLength });
      },
    },
    createShaderModule(desc: GPUShaderModuleDescriptor) { return { id: nextId++, desc }; },
    createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor) { return { id: nextId++, desc }; },
    createPipelineLayout(desc: GPUPipelineLayoutDescriptor) { return { id: nextId++, desc }; },
    createBindGroup(desc: GPUBindGroupDescriptor) { return { id: nextId++, desc }; },
    createSampler(desc: GPUSamplerDescriptor) { return { id: nextId++, desc }; },
    createBuffer(desc: GPUBufferDescriptor) {
      const b = { id: nextId++, size: desc.size, desc, destroy() { calls.destroyed.push(this); } };
      calls.buffers.push(b);
      return b;
    },
    createTexture(desc: GPUTextureDescriptor) {
      const t = {
        id: nextId++,
        desc,
        createView(v?: GPUTextureViewDescriptor) { return { textureId: t.id, viewDesc: v || {} }; },
        destroy() { calls.destroyed.push(this); },
      };
      calls.textures.push(t);
      return t;
    },
    createRenderPipeline(desc: GPURenderPipelineDescriptor) {
      const p = { id: nextId++, desc };
      calls.pipelines.push(p);
      return p;
    },
    createComputePipeline(desc: GPUComputePipelineDescriptor) {
      const p = { id: nextId++, desc };
      calls.pipelines.push(p);
      return p;
    },
    createCommandEncoder(desc?: GPUCommandEncoderDescriptor) {
      return {
        desc,
        beginRenderPass(passDesc: GPURenderPassDescriptor) {
          const rec: MockCalls["renderPasses"][number] = { label: passDesc.label, passDesc, draws: 0 };
          calls.renderPasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            setVertexBuffer() {},
            setIndexBuffer() {},
            setViewport(x: number, y: number, w: number, h: number) { calls.viewports.push([x, y, w, h]); },
            setScissorRect(x: number, y: number, w: number, h: number) { calls.scissors.push([x, y, w, h]); },
            draw(count: number) { rec.draws++; calls.draws.push({ type: "draw", count }); },
            drawIndexed(count: number) { rec.draws++; calls.draws.push({ type: "drawIndexed", count }); },
            end() {},
          };
        },
        beginComputePass(passDesc: GPUComputePassDescriptor) {
          const rec: MockCalls["computePasses"][number] = { label: passDesc.label, dispatches: [] };
          calls.computePasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups(x: number, y?: number, z?: number) { rec.dispatches.push([x, y, z]); },
            end() {},
          };
        },
        copyBufferToBuffer() {},
      };
    },
  });
  return { device, calls };
}

function loadWaveBContext(extraGlobals: Context = {}) {
  const { device, calls } = makeMockWebGPUDevice();
  const ctx: Context = {
    window: { __gosx_scene3d_postfx_webgpu_api: {}, __gosx_scene3d_postfx_webgl_api: {} },
    globalThis: null,
    console,
    Math,
    Float32Array,
    Int32Array,
    Uint32Array,
    Uint8Array,
    ArrayBuffer,
    Map,
    WeakMap,
    WeakRef,
    Set,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    GPUBufferUsage: { UNIFORM: 0x40, COPY_DST: 0x8, COPY_SRC: 0x4, VERTEX: 0x20, STORAGE: 0x80 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x4, STORAGE_BINDING: 0x8 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    sceneNumber(v: unknown, f: number) { const n = Number(v); return Number.isFinite(n) ? n : f; },
    sceneMat4MultiplyInto(out: Float32Array, a: ArrayLike<number>, b: ArrayLike<number>) {
      for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
          out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
        }
      }
      return out;
    },
    wgpuCreateValidatedPipeline(dev: MockDevice, kind: string, desc: GPUComputePipelineDescriptor & GPURenderPipelineDescriptor) {
      return kind === "compute" ? dev.createComputePipeline(desc) : dev.createRenderPipeline(desc);
    },
    wgpuRequirePipeline(p: object) { return p; },
    WGSL_FRAME_STRUCTS: "",
    WGSL_POINTS_SHADE: "",
    WGSL_POINTS_UNIFORM_FIELDS: "",
    ...extraGlobals,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return { ctx, device, calls };
}

test("1. Horizon-Based GTAO: Jimenez 2016 slice integration, bilateral denoise & indirect attenuation", () => {
  const { ctx, device, calls } = loadWaveBContext();
  vm.runInContext(transpile("client/runtime/scene3d/gtao-wgpu.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-postfx.ts"), ctx);

  assert.match(vm.runInContext("WGSL_POST_GTAO_FRAGMENT", ctx), /gtaoIntegrateArc/);
  assert.match(vm.runInContext("WGSL_POST_GTAO_FRAGMENT", ctx), /projNorm/);
  assert.match(vm.runInContext("WGSL_POST_GTAO_FRAGMENT", ctx), /acos/);
  assert.match(vm.runInContext("WGSL_POST_GTAO_DENOISE_FRAGMENT", ctx), /depthDiff/);
  assert.match(vm.runInContext("WGSL_POST_GTAO_DENOISE_FRAGMENT", ctx), /directProtection/);

  const gtao = ctx.wgpuCreateGTAO(() => ({ device }));
  const encoder = device.createCommandEncoder({ label: "test-gtao" });
  const ok = gtao.apply(
    encoder,
    { id: "in" },
    { id: "out" },
    { id: "depth" },
    { kind: "gtao", radius: 6, intensity: 0.9, bias: 0.015, slices: 4, steps: 6, indirectStrength: 0.8, bilateralBlur: 1.0 },
    { fov: 60, near: 0.1, far: 200 },
    { width: 640, height: 360 }
  );
  assert.equal(ok, true);
  assert.equal(calls.renderPasses.length, 3);
  assert.equal(calls.renderPasses[0].label, "gosx-gtao-integrate");
  assert.equal(calls.renderPasses[1].label, "gosx-gtao-temporal");
  assert.equal(calls.renderPasses[2].label, "gosx-gtao-denoise");
  assert.ok(gtao.aoView(), "exposes raw AO view");

  // Verify lazy postfx module wrapper delegates once __gosx_scene3d_postfx_webgpu_api.gtao is wired.
  ctx.window.__gosx_scene3d_postfx_webgpu_api.gtao = (res: () => object, helpers?: object) => ctx.wgpuCreateGTAO(res, helpers);
  const lazyGTAO = ctx.wgpuPostfxGTAO(() => ({ device }));
  assert.equal(lazyGTAO.apply(encoder, { id: "in" }, { id: "out" }, { id: "depth" }, { kind: "gtao" }, { fov: 60 }, { width: 320, height: 180 }), true);
  gtao.dispose();
  lazyGTAO.dispose();
});

test("2. Ray-Marched SSR: Hi-Z pyramid, linear+binary march, edge fade, roughness cone blur & IBL fallback", () => {
  const { ctx, device, calls } = loadWaveBContext();
  vm.runInContext(transpile("client/runtime/scene3d/gtao-wgpu.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/ssr-wgpu.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-postfx.ts"), ctx);

  assert.match(vm.runInContext("WGSL_SSR_HIZ_INIT_COMPUTE", ctx), /initHiZ/);
  assert.match(vm.runInContext("WGSL_SSR_HIZ_MIP_COMPUTE", ctx), /mipHiZ/);
  assert.match(vm.runInContext("WGSL_SSR_TRACE_FRAGMENT", ctx), /binarySteps/);
  assert.match(vm.runInContext("WGSL_SSR_TRACE_FRAGMENT", ctx), /ssrEdgeFade/);
  assert.match(vm.runInContext("WGSL_SSR_RESOLVE_FRAGMENT", ctx), /coneRadius/);
  assert.match(vm.runInContext("WGSL_SSR_RESOLVE_FRAGMENT", ctx), /IBL fallback/);

  const ssr = ctx.wgpuCreateSSR(() => ({ device }));
  const encoder = device.createCommandEncoder({ label: "test-ssr" });
  const ok = ssr.apply(
    encoder,
    { id: "in" },
    { id: "out" },
    { id: "depth" },
    { kind: "ssr", maxDistance: 28, thickness: 0.3, roughnessLimit: 0.65, intensity: 1.0, maxSteps: 24, binarySteps: 5, edgeFade: 0.15 },
    { fov: 60, near: 0.1, far: 200 },
    { width: 320, height: 180 }
  );
  assert.equal(ok, true);
  assert.ok(calls.computePasses.length >= 2, "Hi-Z compute init + mip passes dispatched");
  assert.equal(calls.computePasses[0].label, "gosx-ssr-hiz-init");
  assert.equal(calls.renderPasses.length, 2);
  assert.equal(calls.renderPasses[0].label, "gosx-ssr-trace");
  assert.equal(calls.renderPasses[1].label, "gosx-ssr-resolve");
  ssr.dispose();
});

test("3. N-Light Shadow Atlas & Alpha-Cutout Depth-Discard Shadow Pass", () => {
  const { ctx, device, calls } = loadWaveBContext({
    sceneWebGPUShadowDepthMatrix(m: ArrayLike<number>) { return new Float32Array(m); },
    sceneShadowLightSpaceMatrix() {
      return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    },
    sceneShadowCascadeBiasScale() { return 0.5; },
    sceneNormalizeMaterialAlphaCutoff(v: number | { cutoff?: number } | null | undefined) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
      if (v && typeof v === "object" && typeof v.cutoff === "number") return v.cutoff;
      return null;
    },
  });
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-shadows.ts"), ctx);
  vm.runInContext(transpile("client/js/bootstrap-src/15a2-scene-shadow-atlas-plan.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-shadow-atlas.ts"), ctx);

  // Plan 1 directional (4 cascades) + 4 spot lights + 1 cube6 point light + 1 paraboloid point light = 20 tiles.
  // A requested paraboloid has no caster shader yet, so it falls back to the six-face cube path.
  const lights = [
    { kind: "directional", castShadow: true, shadowCascades: 4, shadowSize: 1024, directionX: 0, directionY: -1, directionZ: 0 },
    { kind: "spot", castShadow: true, shadowSize: 512, x: 2, y: 5, z: 0, range: 20, intensity: 4 },
    { kind: "spot", castShadow: true, shadowSize: 512, x: -3, y: 5, z: 1, range: 20, intensity: 3 },
    { kind: "spot", castShadow: true, shadowSize: 512, x: 4, y: 5, z: -2, range: 20, intensity: 2 },
    { kind: "spot", castShadow: true, shadowSize: 512, x: -6, y: 5, z: 4, range: 20, intensity: 1 },
    { kind: "point", castShadow: true, shadowSize: 256, x: 0, y: 3, z: 0, range: 15, intensity: 5, shadowPointMode: "cube6" },
    { kind: "point", castShadow: true, shadowSize: 256, x: 3, y: 3, z: 3, range: 12, intensity: 3, shadowPointMode: "paraboloid" },
  ];
  // A point caster needs the atlas; one directional light does not.
  const atlasLights = ctx.sceneShadowAtlasLights;
  assert.ok(atlasLights({ lights, shadowAtlas: true }));
  assert.equal(atlasLights({ lights: [{ kind: "directional", castShadow: true }], shadowAtlas: true }), null);
  // Without Atlas the first directional or spot caster keeps its own map.
  const auto = atlasLights({ lights });
  assert.equal(auto[0], null);
  assert.equal(auto.length, lights.length);

  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const bounds = { minX: -20, minY: -5, minZ: -20, maxX: 20, maxY: 15, maxZ: 20 };
  const plan = ctx.wgpuPlanShadowAtlas(lights, { fov: 60, near: 0.1, far: 100, x: 0, y: 0, z: 0 }, view, bounds, 16 / 9, 2048, 0);
  assert.equal(plan.lights.length, 7);
  assert.equal(plan.tiles.length, 20);

  // Verify zero tile overlaps.
  for (let i = 0; i < plan.tiles.length; i++) {
    const a = plan.tiles[i];
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.size <= plan.atlasSize && a.y + a.size <= plan.atlasSize);
    for (let j = i + 1; j < plan.tiles.length; j++) {
      const b = plan.tiles[j];
      const ox = a.x < b.x + b.size && a.x + a.size > b.x;
      const oy = a.y < b.y + b.size && a.y + a.size > b.y;
      assert.equal(ox && oy, false, `tiles ${i} and ${j} must not overlap`);
    }
  }

  const packed = ctx.sceneShadowAtlasPack(plan);
  assert.equal(packed.byteLength, 6672);
  const u32 = new Uint32Array(packed);
  assert.equal(u32[0], 7);
  assert.equal(u32[1], 20);

  const atlasRenderer = ctx.wgpuCreateShadowAtlasRenderer(device, 2048);
  const encoder = device.createCommandEncoder({ label: "atlas" });
  const renderedCount = atlasRenderer.renderTiles(encoder, plan, () => {}, { staticHash: "s1", dynamicHash: "d0", hasDynamicCasters: false });
  assert.equal(renderedCount, 20);
  assert.equal(calls.renderPasses[0].label, "gosx-shadow-atlas-clear");
  // Static cache hit on identical signature -> 0 tiles rendered.
  assert.equal(atlasRenderer.renderTiles(encoder, plan, () => {}, { staticHash: "s1", dynamicHash: "d0", hasDynamicCasters: false }), 0);
  assert.equal(atlasRenderer.stats().cachedTiles, 20);
  // Dirty/dynamic tile -> viewport+scissor tile clear & draw only dirty tile.
  plan.tiles[3].dynamic = true;
  const drew: number[] = [];
  assert.equal(atlasRenderer.renderTiles(encoder, plan, (_t: object, _v: unknown, idx: number) => drew.push(idx), { staticHash: "s1", dynamicHash: "d2", hasDynamicCasters: false }), 1);
  assert.deepEqual(drew, [3]);
  assert.ok(calls.renderPasses.some((p) => p.label === "gosx-shadow-atlas-tile-clear"));
  // Two signs that change at once, as when a light crosses the middle, are news too.
  const writeBuffer = device.queue.writeBuffer;
  let uploads = 0;
  device.queue.writeBuffer = (...args: Parameters<typeof writeBuffer>) => { uploads++; return writeBuffer.apply(device.queue, args); };
  for (const [x, y, want] of [[3, 4, 1], [3, 4, 1], [-3, -4, 2], [3, -4, 3]]) {
    Object.assign(plan.lights[0], { x, y });
    atlasRenderer.uploadPlan(plan);
    assert.equal(uploads, want, `uploads with the light at ${x}, ${y}`);
  }
  device.queue.writeBuffer = writeBuffer;
  atlasRenderer.dispose();

  // Alpha-cutout WGSL & helpers.
  assert.match(vm.runInContext("WGSL_SHADOW_ALPHA_CUTOUT_FRAGMENT", ctx), /discard;/);
  assert.equal(ctx.wgpuShadowMaterialAlphaCutoff({ alphaCutoff: 0.5 }), 0.5);
  assert.equal(ctx.wgpuShadowMaterialAlphaCutoff({ alphaCutoff: 0 }), 0);

  // Verify renderShadowPass in webgpu-shadow-pass.ts dispatches alpha-cutout pipeline & viewport/scissor.
  const passesSrc = transpile(PIPELINES) + transpile(SHADOW_PASS);
  assert.match(passesSrc, /getShadowAlphaCutoutPipeline/);
  assert.match(passesSrc, /wgpuShadowAlphaCutoutBindGroup/);
  assert.match(passesSrc, /setViewport/);
  assert.match(passesSrc, /setScissorRect/);
});

test("3b. Shadow alpha-cutout cache: per-device buffers, dirty-only writes, placeholder refresh, cleanup", () => {
  type ShadowBufferMock = { size: number; destroy(): void };
  type ShadowWriteMock = { buf: ShadowBufferMock; off: number; data: number[] };
  type ShadowBindGroupMock = { desc: unknown };
  type ShadowDeviceMock = {
    writes: ShadowWriteMock[];
    buffers: ShadowBufferMock[];
    destroyed: ShadowBufferMock[];
    bgs: ShadowBindGroupMock[];
    createBuffer(desc: { size: number }): ShadowBufferMock;
    createBindGroup(desc: unknown): ShadowBindGroupMock;
    queue: { writeBuffer(buf: ShadowBufferMock, off: number, data: ArrayLike<number>): void };
  };
  type ShadowMaterialMock = { texture: string; opacity: number; doubleSided: boolean; _gosxShadowAlphaBuf?: unknown };
  type DestroyableMock = { destroy?: () => void };
  const record = { loaded: false, view: { id: "loaded-view" } };
  const samp = { id: "samp" };
  const { ctx } = loadWaveBContext({
    wgpuLoadTexture() { return record; },
    wgpuMaterialSampler() { return samp; },
    destroyRendererGPUResource(r: DestroyableMock | null | undefined) { r?.destroy?.(); },
  });
  vm.runInContext(transpile(PIPELINES), ctx);
  type ShadowRuntimeCtx = typeof ctx & {
    wgpuShadowAlphaCutoutBindGroup(drawState: unknown, device: ShadowDeviceMock, mat: ShadowMaterialMock, opacity: number): unknown;
    wgpuDisposeShadowAlphaCutoutCache(gpuRes: unknown): void;
  };
  const shadowCtx = ctx as ShadowRuntimeCtx;
  const fakeDevice = (): ShadowDeviceMock => {
    const writes: ShadowWriteMock[] = [], buffers: ShadowBufferMock[] = [], destroyed: ShadowBufferMock[] = [], bgs: ShadowBindGroupMock[] = [];
    return checkGPUBindings({ writes, buffers, destroyed, bgs, createBuffer(d: { size: number }): ShadowBufferMock { const b: ShadowBufferMock = { size: d.size, destroy() { destroyed.push(this); } }; buffers.push(b); return b; }, createBindGroup(d: unknown): ShadowBindGroupMock { const b: ShadowBindGroupMock = { desc: d }; bgs.push(b); return b; }, queue: { writeBuffer(buf: ShadowBufferMock, off: number, data: ArrayLike<number>) { writes.push({ buf, off, data: Array.from(data) }); } } });
  };
  const d1 = fakeDevice(), d2 = fakeDevice();
  const gpuRes = { textureCache: new Map(), placeholderView: { id: "placeholder" }, linearSampler: {}, owner: {}, defaultMaterialOwner: {} };
  const drawState = { gpuRes, pipeState: { shadowAlphaCutoutLayout: { id: "layout" } } };
  const mat: ShadowMaterialMock = { texture: "tex", opacity: 0.5, doubleSided: false };
  const bg1 = shadowCtx.wgpuShadowAlphaCutoutBindGroup(drawState, d1, mat, 0.4);
  shadowCtx.wgpuShadowAlphaCutoutBindGroup(drawState, d1, mat, 0.4); // cascade 2
  shadowCtx.wgpuShadowAlphaCutoutBindGroup(drawState, d1, mat, 0.4); // cascade 3
  assert.equal(d1.writes.length, 1, "single write across cascades");
  const bg2 = shadowCtx.wgpuShadowAlphaCutoutBindGroup(drawState, d2, mat, 0.4);
  assert.notEqual(d2.buffers[0], d1.buffers[0], "no cross-device buffer");
  assert.equal(d2.writes[0].buf, d2.buffers[0]);
  assert.notEqual(bg1, bg2);
  mat.opacity = 0.500000001; // below Float32-visible change, raw dirty check must still write
  shadowCtx.wgpuShadowAlphaCutoutBindGroup(drawState, d1, mat, 0.4);
  assert.equal(d1.writes.length, 2);
  record.loaded = true;
  const bgLoaded = shadowCtx.wgpuShadowAlphaCutoutBindGroup(drawState, d1, mat, 0.4);
  assert.notEqual(bgLoaded, bg1, "placeholder->loaded refreshes bind group");
  assert.equal(d1.writes.length, 2, "texture change alone does not rewrite uniform");
  shadowCtx.wgpuDisposeShadowAlphaCutoutCache(gpuRes);
  assert.deepEqual(d1.destroyed, d1.buffers); assert.deepEqual(d2.destroyed, d2.buffers);
  assert.equal("_gosxShadowAlphaBuf" in mat, false);
});

test("4. AMD RCAS Sharpen & Opt-In WBOIT (McGuire-Bavoil)", () => {
  const { ctx, device, calls } = loadWaveBContext({
    sceneMat4Multiply() { return new Float32Array(16); },
  });
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-postfx.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/temporal-camera.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/taa-wgpu.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/wboit-wgpu.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgl-postfx.ts"), ctx);

  // Verify RCAS WGSL & GLSL implementations.
  assert.match(ctx.WGSL_POST_RCAS_FRAGMENT, /hitMin/);
  assert.match(ctx.WGSL_POST_RCAS_FRAGMENT, /hitMax/);
  assert.match(ctx.WGSL_POST_RCAS_FRAGMENT, /sharpened/);
  assert.match(ctx.SCENE_POST_RCAS_SOURCE, /texelFetch/);
  assert.match(ctx.SCENE_POST_RCAS_SOURCE, /hitMin/);

  const rcasParams = ctx.wgpuPostfxRCASParams({ strength: 0.8, clamp: 0.2 }, 1920, 1080);
  assert.ok(Math.abs(rcasParams[0] - 0.8) < 1e-6);
  assert.ok(Math.abs(rcasParams[1] - 0.2) < 1e-6);

  // Verify TAA RCAS pass.
  const taa = ctx.wgpuCreateTemporalAA(() => ({ device, linearSampler: {}, skinRecord: () => null }));
  const encoder = device.createCommandEncoder({ label: "taa-rcas" });
  assert.equal(taa.applyRCAS(encoder, { id: "in" }, { id: "out" }, 0.6, 0.25, "rgba16float"), true);
  assert.equal(calls.renderPasses[0].label, "gosx-taa-rcas");
  taa.dispose();

  // Verify WBOIT accumulation + resolve.
  const targets = ctx.wgpuWBOITBlendTargets();
  assert.equal(targets.length, 2);
  assert.equal(targets[0].format, "rgba16float");
  assert.equal(targets[0].blend.color.srcFactor, "one");
  assert.equal(targets[0].blend.color.dstFactor, "one");
  assert.equal(targets[1].format, "r8unorm");
  assert.equal(targets[1].blend.color.dstFactor, "one-minus-src");

  const wboit = ctx.wgpuCreateWBOIT(() => ({ device }));
  const accumPass = wboit.beginAccumulationPass(encoder, { id: "depth" }, 640, 360);
  assert.ok(accumPass);
  accumPass.end();
  assert.equal(wboit.resolve(encoder, { id: "opaque" }, { id: "out" }, { opacity: 0.9, weightPower: 3, depthScale: 1 }, 640, 360), true);
  assert.ok(calls.renderPasses.some((p) => p.label === "gosx-wboit-accum"));
  assert.ok(calls.renderPasses.some((p) => p.label === "gosx-wboit-resolve"));
  wboit.dispose();
});

test("5. WebGL2 Parity Helpers: Shadow Atlas, MSAA resolve & 16-sampler Detail+IBL+Shadows arbitration", () => {
  const { ctx } = loadWaveBContext({
    SCENE_POST_SSAO: "ssao",
    SCENE_POST_DOF: "dof",
    SCENE_POST_CUSTOM_POST: "customPost",
    createSceneFullscreenQuad() { return { vao: {} }; },
    createScenePostFBO() { return {}; },
    createScenePostProgram() { return {}; },
    disposeScenePostFBO() {},
    drawSceneFullscreenQuad() {},
    objectIsSkinned() { return false; },
    sceneInvertOrthonormalView() {},
    scenePBRCreateProgramInfo() {},
    scenePBRProgramReady() { return true; },
    scenePBRRenderTruth() { return {}; },
    sceneWaterUniformLocation(_gl: object, _prog: object, name: string) { return name; },
    sceneDetailVariantKey(k: string, d: boolean) { return d ? k + "-detail" : k; },
    sceneDetailUniformData() { return new Float32Array(24); },
    sceneDetailTextureRecords() { return { masks: [], records: [] }; },
    sceneDetailShaderSource() { return ""; },
    scenePBRBindTexture() {},
  });
  vm.runInContext(transpile("client/runtime/scene3d/webgl-depth-post.ts"), ctx);
  vm.runInContext(transpile("client/js/bootstrap-src/15a2-scene-shadow-atlas-plan.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgl-shadow-atlas.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/shadow-atlas-gl.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgl-postfx.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgl-detail.ts"), ctx);

  // 5a. WebGL2 depth-reading check includes gtao & ssr.
  assert.equal(ctx.sceneWebGLPostReadsDepth("gtao"), true);
  assert.equal(ctx.sceneWebGLPostReadsDepth("ssr"), true);

  // 5b. WebGL2 shadow atlas planning & FBO helper.
  const glCalls: {
    rbs: { t: GLenum; s: GLsizei; fmt: GLenum; w: GLsizei; h: GLsizei }[]; blits: Record<string, number>[];
    viewports: number[][]; scissors: number[][]; uniforms: [location: unknown, value: GLfloat][];
  } = { rbs: [], blits: [], viewports: [], scissors: [], uniforms: [] };
  let read: unknown = null, draw: unknown = null;
  const offscreenDraws: unknown[] = [];
  const gl = {
    FRAMEBUFFER: 0x8D40, READ_FRAMEBUFFER: 0x8CA8, DRAW_FRAMEBUFFER: 0x8CA9,
    READ_FRAMEBUFFER_BINDING: 0x8CAA, DRAW_FRAMEBUFFER_BINDING: 0x8CA6,
    RENDERBUFFER: 0x8D41, MAX_SAMPLES: 0x8D57, RGBA16F: 0x881A, RGBA8: 0x8058,
    DEPTH_COMPONENT24: 0x81A6, DEPTH_COMPONENT: 0x1902, UNSIGNED_INT: 0x1405,
    TEXTURE_2D: 0x0DE1, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, NEAREST: 0x2600, CLAMP_TO_EDGE: 0x812F,
    COLOR_ATTACHMENT0: 0x8CE0, COLOR_ATTACHMENT1: 0x8CE1, DEPTH_ATTACHMENT: 0x8D00,
    COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x0100, SCISSOR_TEST: 0x0C11, NONE: 0,
    getParameter(p: GLenum) {
      if (p === this.READ_FRAMEBUFFER_BINDING) return read;
      if (p === this.DRAW_FRAMEBUFFER_BINDING) return draw;
      return p === this.MAX_SAMPLES ? 4 : 16;
    },
    createFramebuffer() { return { id: "fbo" }; },
    deleteFramebuffer() {},
    createRenderbuffer() { return { id: "rb" }; },
    deleteRenderbuffer() {},
    createTexture() { return { id: "tex" }; },
    deleteTexture() {},
    bindFramebuffer(target: number, framebuffer: unknown) {
      if (target !== this.DRAW_FRAMEBUFFER) read = framebuffer;
      if (target !== this.READ_FRAMEBUFFER) draw = framebuffer;
    },
    drawArrays() { offscreenDraws.push(draw); },
    bindRenderbuffer() {},
    bindTexture() {},
    texImage2D() {},
    texParameteri() {},
    framebufferTexture2D() {},
    framebufferRenderbuffer() {},
    drawBuffers() {},
    readBuffer() {},
    enable() {},
    disable() {},
    clearDepth() {},
    clear() {},
    renderbufferStorageMultisample(t: GLenum, s: GLsizei, fmt: GLenum, w: GLsizei, h: GLsizei) { glCalls.rbs.push({ t, s, fmt, w, h }); },
    blitFramebuffer(sx0: GLint, sy0: GLint, sx1: GLint, sy1: GLint, dx0: GLint, dy0: GLint, dx1: GLint, dy1: GLint, mask: GLbitfield, filter: GLenum) {
      glCalls.blits.push({ sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter });
    },
    viewport(x: GLint, y: GLint, w: GLsizei, h: GLsizei) { glCalls.viewports.push([x, y, w, h]); },
    scissor(x: GLint, y: GLint, w: GLsizei, h: GLsizei) { glCalls.scissors.push([x, y, w, h]); },
    createBuffer() { return {}; },
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    texImage3D() {},
    framebufferTextureLayer() {},
    uniform1f(loc: unknown, v: GLfloat) { glCalls.uniforms.push([loc, v]); },
  };

  const glPlan = ctx.sceneWebGLPlanShadowAtlas([
    { kind: "directional", castShadow: true, shadowCascades: 3, shadowSize: 512 },
    { kind: "spot", castShadow: true, shadowSize: 512 },
    { kind: "point", castShadow: true, shadowSize: 256 },
  ], 2048, 0);
  assert.equal(glPlan.tiles.length, 10);
  const glAtlas = ctx.createSceneWebGLShadowAtlasHelper(gl, () => ({}), 2048);
  const drawn: unknown[] = [];
  const slot = glAtlas.render(glPlan, (record: unknown, matrix: unknown) => drawn.push(record));
  assert.ok(slot.depthTexture, "the slot binds the atlas");
  assert.equal(slot.numCascades, 0, "the atlas has no cascades of its own");
  assert.equal(glCalls.scissors.length, drawn.length, "each drawn tile is scissored to itself");
  glAtlas.release();

  // 5c. MSAA renderbufferStorageMultisample + blitFramebuffer resolve.
  const msaa = ctx.createSceneWebGLMSAAResolveHelper(gl);
  const fboInfo = msaa.ensure(800, 600, 4, true, true);
  assert.equal(fboInfo.samples, 4);
  assert.equal(glCalls.rbs.length, 3); // color + specular + depth
  assert.equal(glCalls.rbs[0].fmt, gl.RGBA16F);
  assert.equal(glCalls.rbs[2].fmt, gl.DEPTH_COMPONENT24);
  const source = { id: "read" }, offscreen = { id: "offscreen" };
  const target = { fbo: { id: "target" }, specularTex: { id: "spec" }, depthTex: { id: "depth" }, width: 800, height: 600 };
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, offscreen);
  assert.equal(msaa.resolve(target, true), true);
  assert.equal(glCalls.blits.length, 3); // color0 + specular1 + depth
  gl.drawArrays();
  assert.equal(offscreenDraws[0], offscreen);
  assert.equal(read, source);
  gl.blitFramebuffer = () => {
    assert.equal(read, fboInfo.framebuffer);
    assert.equal(draw, target.fbo);
    throw new Error("interrupted blit");
  };
  assert.throws(() => msaa.resolve(target), /interrupted blit/);
  assert.equal(draw, offscreen);
  assert.equal(read, source);
  msaa.dispose();

  // 5d. 16-sampler budget arbitration when Detail + IBL + Shadows coexist.
  const budget16 = JSON.parse(JSON.stringify(ctx.sceneWebGLArbitrateSamplerBudget({ maxUnits: 16, detail: true, ibl: true, shadowCount: 2 })));
  assert.equal(budget16.fitsIn16, true);
  assert.deepEqual(budget16.shadows, [9, 10]);
  assert.deepEqual(budget16.ibl, { irradiance: 11, radiance: 12, brdfLUT: 13 });
  assert.equal(budget16.detailAtlas, 14);
  assert.equal(budget16.usedUnits, 15);
  assert.equal(budget16.degraded.length, 0);

  // With Detail + IBL + 2 Shadows + Transmission in 16 units, all 16 units fit!
  const budgetTrans = JSON.parse(JSON.stringify(ctx.sceneWebGLArbitrateSamplerBudget({ maxUnits: 16, detail: true, ibl: true, shadowCount: 2, transmission: true })));
  assert.equal(budgetTrans.fitsIn16, true);
  assert.equal(budgetTrans.transmission, 15);
  assert.equal(budgetTrans.usedUnits, 16);

  // Tight 14-unit context gracefully collapses 2 shadows to 1 so Detail + IBL still coexist.
  const budget14 = JSON.parse(JSON.stringify(ctx.sceneWebGLArbitrateSamplerBudget({ maxUnits: 14, detail: true, ibl: true, shadowCount: 2 })));
  assert.deepEqual(budget14.shadows, [9]);
  assert.ok(budget14.ibl);
  assert.equal(budget14.detailAtlas, 13);
});

test("skinned and morphed casters cut their shadows by the material's alpha cutoff", () => {
  const source = fs.readFileSync(path.join(ROOT, SHADOW_PASS), "utf8");
  const start = source.indexOf("  function drawSharedBufferShadowCaster(");
  const body = ts.transpileModule(source.slice(start, source.indexOf("\n  }\n", start) + 4), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const cases = [
    { name: "skinned cutout", skinned: true, cutoff: 0.5, want: "cutout" },
    { name: "morphed cutout", skinned: false, cutoff: 0.5, want: "cutout" },
    { name: "skinned solid", skinned: true, cutoff: 0, want: "static" },
    { name: "morphed solid", skinned: false, cutoff: 0, want: "static" },
    { name: "mirrored skinned cutout", skinned: true, mirrored: true, cutoff: 0.5, want: "cutout-cw" },
    { name: "mirrored skinned solid", skinned: true, mirrored: true, cutoff: 0, want: "static-cw" },
  ];
  for (const want of cases) {
    let drawn = "";
    const context = vm.createContext({
      webGPUObjectIsSkinned: () => want.skinned,
      webGPUObjectComputedMorphDrawRecord: () => ({ positionBuffer: {} }),
      sceneNumber: (value: unknown, fallback: number) => typeof value === "number" ? value : fallback,
      wgpuShadowMaterialAlphaCutoff: (material: { alphaCutoff: number }) => material.alphaCutoff,
      webGPUBindPBRObjectAttribute: () => true,
      sceneWebGPUObjectReflected: () => want.mirrored === true,
      sceneWebGPUPipelineKind: (reflected: boolean, base: string) => reflected ? base + "-cw" : base,
      getShadowPipeline: (_state: unknown, _device: unknown, reflected: boolean) => reflected ? "static-cw" : "static",
      getShadowAlphaCutoutPipeline: (_state: unknown, _device: unknown, reflected: boolean) => reflected ? "cutout-cw" : "cutout",
      wgpuShadowAlphaCutoutBindGroup: () => ({}),
      bindShadowCasterPipeline: (...args: unknown[]) => { drawn = args[5] as string; },
      webGPUBindComputedMorphBuffer: () => true,
      webGPUBindRetainedMeshIndexBuffer: () => 0,
      wgpuRequirePipeline: (pipeline: unknown) => pipeline,
    });
    const draw = vm.runInContext(body + "\ndrawSharedBufferShadowCaster", context);
    const pass = { setPipeline: (pipeline: string) => { drawn = pipeline; }, setBindGroup() {}, setVertexBuffer() {}, draw() {} };
    const object = { materialIndex: 0, vertexCount: 3, _gosxWGPUElioSkinOutputBuffer: {} };
    const state = { pbrBuffers: {}, materials: [{ alphaCutoff: want.cutoff }] };
    assert.equal(draw({ gpuRes: {} }, {}, pass, {}, 0, "static", state, object), 1, want.name);
    assert.equal(drawn, want.want, want.name);
  }
});

test("an instanced cutout finds its vertex streams when the driver links its program in the background", () => {
  const locations: Record<string, number> = { a_position: 0, a_uv: 2, a_instanceMatrix: 5, a_instanceColor: 9 };
  const gl = { getAttribLocation: (_program: unknown, name: string) => locations[name] ?? -1 };
  const ctx: Context = vm.createContext({ WeakMap, Float32Array, Array, JSON, window: { __gosx_scene3d_shadows_api: {} } });
  vm.runInContext(transpile("client/runtime/scene3d/shadow-authored-gl.ts"), ctx);
  const nothing = () => null;
  let linked = false, waits = 0;
  // scenePBRDeferredProgramInfo returns this record while the driver links.
  const info = { program: "authored", attributes: {}, uniforms: {} };
  const kit = [[], () => "hook", () => "", () => "", () => "", nothing, "", "", "", "", () => info, () => linked, () => false, nothing, nothing, nothing, nothing, () => false, () => 1, (v: number) => v];
  const authored = ctx.window.__gosx_scene3d_shadows_api.createSceneWebGLAuthoredShadows(gl, { pending: () => { waits++; } }, kit);
  const material = { alphaCutoff: 0.5, shaderLayout: { surface: {} } };
  assert.equal(authored.instanced(material), null);
  assert.equal(waits, 1, "the map is drawn again once the program is ready");
  linked = true;
  const ready = authored.instanced(material);
  assert.deepEqual([ready.attributes.position, ready.attributes.uv, ready.attributes.instanceMatrix], [0, 2, 5]);
});

test("a disposed WebGL2 renderer frees its shadow programs, stream buffers and atlas block", () => {
  const deleted: unknown[] = [], freed: unknown[] = [];
  const gl = new Proxy({
    createBuffer: () => ({ made: "buffer" }), deleteBuffer: (buffer: unknown) => deleted.push(buffer), getAttribLocation: () => 0,
  } as Record<string, unknown>, { get: (target, key: string) => key in target ? target[key] : () => null });
  const ctx: Context = vm.createContext({ WeakMap, Float32Array, Array, JSON, window: { __gosx_scene3d_shadows_api: {} } });
  for (const file of ["webgl-shadow-atlas", "shadow-authored-gl"]) vm.runInContext(transpile("client/runtime/scene3d/" + file + ".ts"), ctx);
  const nothing = () => null, info = { program: "authored" };
  const kit = [[], () => "", nothing, nothing, nothing, nothing, "", "", "", "", () => info, () => true, () => false, nothing, nothing, nothing, nothing, () => false, () => 1, (v: number) => v];
  const authored = ctx.window.__gosx_scene3d_shadows_api.createSceneWebGLAuthoredShadows(gl, {
    hasHooks: () => true, isSelena: () => false, customVertex: () => "void main() {}", customUniforms: nothing, indices: () => 0, dispose: (program: unknown) => freed.push(program),
  }, kit);
  const material = { customVertex: "p.y += 1.0;" }, bundle = { materials: [material], worldMeshPositions: new Float32Array(9) };
  assert.equal(authored.object({ materialIndex: 0, vertexOffset: 0, vertexCount: 3 }, bundle, new Float32Array(16)), true);
  authored.dispose();
  assert.deepEqual(freed, [info]);
  assert.ok(deleted.length > 0, "the baked stream buffers are deleted");
  const atlas = ctx.createSceneWebGLShadowAtlas(gl), before = deleted.length;
  ctx.sceneWebGLShadowAtlasBuffer(gl);
  atlas.dispose();
  assert.equal(deleted.length, before + 1, "the atlas block's buffer is deleted");
});

test("fog lights take the exact sRGB curve", () => {
  const ctx = vm.createContext({ sceneNumber: (value: unknown, fallback: number) => Number.isFinite(value) ? value : fallback, sceneColorRGBA: () => [0.5, 0.02, 1, 1] });
  vm.runInContext(transpile("client/js/bootstrap-src/15a2-scene-shadow-atlas-plan.ts"), ctx);
  const [light] = ctx.sceneFogLights({}, [{ kind: "point", color: "#80050a" }]);
  assert.deepEqual(Array.from(light.color as number[], (value) => value.toFixed(5)), ["0.21404", "0.00155", "1.00000"]);
});
