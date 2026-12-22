import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

function transpile(rel: string): string {
  const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const out = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
    fileName: rel,
  });
  assert.equal((out.diagnostics ?? []).length, 0, `${rel} transpile errors`);
  return out.outputText;
}

interface MockWrite {
  buf: any;
  offset: number;
  data: Float32Array;
  u32: Uint32Array;
}

interface MockBindGroup {
  layout: any;
  entries: Array<{ binding: number; resource: any }>;
}

function makeMockGpu() {
  const writes: MockWrite[] = [];
  const bindGroups: MockBindGroup[] = [];
  const computePasses: Array<{ label: string; bindGroups: MockBindGroup[]; dispatches: Array<[number, number, number]> }> = [];
  let seq = 1;

  const device = checkGPUBindings({
    limits: {
      maxTextureDimension2D: 8192,
      maxBufferSize: 256 * 1024 * 1024,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
    },
    queue: {
      writeBuffer(buf: any, offset: number, data: ArrayBuffer | ArrayBufferView): void {
        const bytes = data instanceof ArrayBuffer
          ? data.slice(0)
          : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        writes.push({
          buf,
          offset,
          data: new Float32Array(bytes),
          u32: new Uint32Array(bytes),
        });
      },
      writeTexture(): void {},
      submit(): void {},
    },
    createBuffer(desc: any) {
      return { id: seq++, label: desc.label ?? "", size: desc.size ?? 0, destroy() {} };
    },
    createTexture(desc: any) {
      const w = Array.isArray(desc.size) ? desc.size[0] : desc.size.width;
      const h = Array.isArray(desc.size) ? desc.size[1] : desc.size.height;
      const tex = {
        id: seq++,
        label: desc.label ?? "",
        width: w,
        height: h,
        format: desc.format,
        usage: desc.usage,
        createView() {
          return { id: seq++, textureId: tex.id, label: tex.label };
        },
        destroy() {},
      };
      return tex;
    },
    createSampler(desc: any) {
      return { id: seq++, label: desc?.label ?? "" };
    },
    createBindGroupLayout(desc: any) {
      return { id: seq++, label: desc?.label ?? "", entries: desc?.entries ?? [] };
    },
    createPipelineLayout(desc: any) {
      return { id: seq++, desc };
    },
    createShaderModule(desc: any) {
      return { id: seq++, label: desc?.label ?? "", code: desc?.code ?? "" };
    },
    createRenderPipeline(desc: any) {
      return { id: seq++, kind: "render", label: desc?.label ?? "" };
    },
    createComputePipeline(desc: any) {
      return { id: seq++, kind: "compute", label: desc?.label ?? "" };
    },
    createBindGroup(desc: any) {
      const bg: MockBindGroup = { layout: desc.layout, entries: desc.entries };
      bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder() {
      return {
        clearBuffer() {},
        beginComputePass(passDesc: any) {
          const rec = { label: passDesc?.label ?? "", bindGroups: [] as MockBindGroup[], dispatches: [] as Array<[number, number, number]> };
          computePasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup(_slot: number, bg: MockBindGroup) { rec.bindGroups.push(bg); },
            dispatchWorkgroups(x: number, y = 1, z = 1) { rec.dispatches.push([x, y, z]); },
            end() {},
          };
        },
        beginRenderPass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            setViewport() {},
            setScissorRect() {},
            draw() {},
            end() {},
          };
        },
        finish() { return {}; },
      };
    },
  });

  return { device, writes, bindGroups, computePasses };
}

function makeSandbox(): any {
  const ctx: any = {
    console, Math, JSON, Number, Object, Array, String, Boolean,
    Float32Array, Float64Array, Uint32Array, Uint16Array, Uint8Array, Int32Array, ArrayBuffer, DataView,
    Map, Set, WeakMap, Promise, Error,
    performance: { now: () => 0 },
    GPUBufferUsage: { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  return ctx;
}

function loadVSM() {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/vsm-wgpu.ts"), ctx, { filename: "vsm-wgpu.ts" });
  return ctx.__gosx_scene3d_vsm_wgpu_api as any;
}

function loadTAAU() {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/temporal-camera.ts"), ctx, { filename: "temporal-camera.ts" });
  vm.runInContext(transpile("client/runtime/scene3d/taau-wgpu.ts"), ctx, { filename: "taau-wgpu.ts" });
  return ctx.__gosx_scene3d_taau_wgpu_api as any;
}

const IDENTITY = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

test("VSM priority eviction favors high screen coverage and close directional clipmap pages", () => {
  const vsm = loadVSM();
  // poolSize=512 => 4x4 = 16 physical pages
  const alloc = vsm.createVSMPageAllocator(512, 8);

  // Fill slot 0 with a high-importance directional clipmap-0 page at frame 1.
  const hero = alloc.requestPage(0, 0, 0, 0, 1, {
    screenCoverage: 0.95,
    distance: 0.1,
    clipmapLevel: 0,
    isDirectional: true,
  });
  alloc.markClean([hero.slot.physIndex], true);

  // Fill slot 1 with a low-importance coarse spot-light page at a MORE RECENT frame (frame 2).
  const background = alloc.requestPage(1, 3, 7, 7, 2, {
    screenCoverage: 0.05,
    distance: 15,
    clipmapLevel: 3,
    isDirectional: false,
  });
  alloc.markClean([background.slot.physIndex], true);

  // Fill remaining 14 slots with moderate pages at frame 2.
  for (let i = 0; i < 14; i++) {
    const res = alloc.requestPage(0, 1, i % 8, Math.floor(i / 8) + 1, 2, {
      screenCoverage: 0.4,
      distance: 2,
      clipmapLevel: 1,
      isDirectional: true,
    });
    alloc.markClean([res.slot.physIndex], true);
  }

  assert.equal(alloc.stats().allocatedPages, 16);

  // Request one new page at frame 3: must evict the low-importance background page, NOT the hero page.
  const incoming = alloc.requestPage(0, 0, 4, 4, 3, {
    screenCoverage: 0.7,
    distance: 0.5,
    clipmapLevel: 0,
    isDirectional: true,
  });
  assert.equal(incoming.evicted, true);
  assert.equal(alloc.translate(0, 0.05, 0.05, 0).valid, true, "high-priority hero page stays resident");
  assert.equal(alloc.translate(1, 7.5 / 8, 7.5 / 8, 3).valid, false, "low-priority coarse page is evicted");
  assert.equal(incoming.slot.physIndex, background.slot.physIndex, "evicted slot is reused cleanly");

  // Physical pool contract check: packed page table reflects valid/dirty/static bits and physical coords.
  const table: Uint32Array = alloc.packPageTable(2);
  const heroEntry = table[0];
  assert.equal((heroEntry! & vsm.PAGE_VALID_BIT) >>> 0, vsm.PAGE_VALID_BIT >>> 0);
  assert.equal((heroEntry! & vsm.PAGE_STATIC_CACHED_BIT) >>> 0, vsm.PAGE_STATIC_CACHED_BIT >>> 0);
  assert.equal((heroEntry! & vsm.PAGE_DIRTY_BIT) >>> 0, 0);
  assert.equal(heroEntry! & 0xfff, hero.slot.physX);
  assert.equal((heroEntry! >> 12) & 0xfff, hero.slot.physY);
  const bgEntry = table[64 + 7 * 8 + 7];
  assert.equal(bgEntry, 0, "evicted virtual page clears its page-table entry");
});

test("VSM priority scoring decays with recency and respects directional clipmap hierarchy", () => {
  const vsm = loadVSM();
  const nearDir = vsm.computeVSMPagePriority({
    screenCoverage: 0.5,
    distance: 2,
    clipmapLevel: 0,
    isDirectional: true,
    lastUsedFrame: 10,
    currentFrame: 10,
  });
  const farClip = vsm.computeVSMPagePriority({
    screenCoverage: 0.5,
    distance: 2,
    clipmapLevel: 3,
    isDirectional: true,
    lastUsedFrame: 10,
    currentFrame: 10,
  });
  const spotSame = vsm.computeVSMPagePriority({
    screenCoverage: 0.5,
    distance: 2,
    clipmapLevel: 0,
    isDirectional: false,
    lastUsedFrame: 10,
    currentFrame: 10,
  });
  const staleDir = vsm.computeVSMPagePriority({
    screenCoverage: 0.5,
    distance: 2,
    clipmapLevel: 0,
    isDirectional: true,
    lastUsedFrame: 0,
    currentFrame: 100,
  });
  assert.ok(nearDir > farClip, "clipmap 0 outranks clipmap 3");
  assert.ok(nearDir > spotSame, "directional light gets bonus over spot");
  assert.ok(nearDir > staleDir, "recency decay lowers stale page score");

  // Visible page request ordering prioritizes directional clipmap 0 ahead of coarse clipmap 2.
  const bounds = { min: [-2, -2, -2], max: [2, 2, 2] };
  const reqs = vsm.visiblePageRequests(
    IDENTITY,
    bounds,
    [
      { lightId: 1, kind: "spot", mipLevel: 2, viewProj: IDENTITY },
      { lightId: 0, kind: "directional", mipLevel: 0, viewProj: IDENTITY },
    ],
    { virtualPagesPerAxis: 8, totalPhysicalPages: 16 },
  );
  assert.ok(reqs.length > 0);
  assert.equal(reqs[0].lightId, 0);
  assert.equal(reqs[0].isDirectional, true);
  assert.equal(reqs[0].clipmapLevel, 0);
  assert.ok(reqs[0].priority > 0 && reqs[0].screenCoverage > 0);
});

test("VSM eviction preserves pure LRU order without metadata and tracks churn/reallocation telemetry", () => {
  const vsm = loadVSM();
  // Pure LRU fallback (no metadata)
  const lru = vsm.createVSMPageAllocator(512, 8);
  for (let i = 0; i < 16; i++) lru.requestPage(0, 0, i % 8, Math.floor(i / 8), i);
  // Touch oldest (0, 0) so (1, 0) becomes the LRU head.
  lru.requestPage(0, 0, 0, 0, 16);
  const evictedRes = lru.requestPage(0, 0, 7, 7, 17);
  assert.equal(evictedRes.evicted, true);
  assert.equal(lru.translate(0, 0.05, 0.05, 0).valid, true, "touched page kept");
  assert.equal(lru.translate(0, 1.5 / 8, 0.05, 0).valid, false, "LRU head evicted");
  assert.equal(lru.stats().priorityEvictions, 0, "pure LRU path stays O(1)");
  assert.equal(lru.stats().totalEvictions, 1);

  // Churn + reallocation telemetry with controller allocateAndInvalidate
  const gpu = makeMockGpu();
  const ctrl = vsm.createVSMController({ device: gpu.device }, {
    physicalPoolSize: 512,
    virtualPagesPerAxis: 8,
    maxLights: 2,
    residencyPolicy: { churnWindowFrames: 4, minResidencyFrames: 1 },
  });
  const lights = [
    { lightId: 0, kind: "directional", mipLevel: 0, viewProj: IDENTITY },
    { lightId: 1, kind: "spot", mipLevel: 2, viewProj: IDENTITY },
  ];
  const fillReqs = [];
  for (let i = 0; i < 16; i++) {
    fillReqs.push({ lightId: 1, mip: 2, vx: i % 8, vy: Math.floor(i / 8), screenCoverage: 0.1, distance: 10 });
  }
  ctrl.allocateAndInvalidate(fillReqs, [], lights, 1);

  // Evict one coarse clipmap-2 page at frame 2 (age 1 <= churnWindowFrames 4 => churn eviction).
  const step1 = ctrl.allocateAndInvalidate(
    [{ lightId: 0, mip: 0, vx: 0, vy: 0, screenCoverage: 0.9, distance: 0.2 }],
    [],
    lights,
    2,
  );
  assert.equal(step1.evictions, 1);
  assert.equal(step1.priorityEvictions, 1);
  assert.equal(step1.churnEvictions, 1);
  assert.equal(step1.reallocations, 0);

  // Re-request the evicted key (lightId=1, mip=2, vx=0, vy=0) at frame 3 => triggers reallocation telemetry.
  const step2 = ctrl.allocateAndInvalidate(
    [{ lightId: 1, mip: 2, vx: 0, vy: 0, screenCoverage: 0.2, distance: 8 }],
    [],
    lights,
    3,
  );
  assert.equal(step2.evictions, 1);
  assert.equal(step2.reallocations, 1);

  const st = ctrl.stats();
  assert.equal(st.totalEvictions, 2);
  assert.equal(st.priorityEvictions, 2);
  assert.equal(st.churnEvictions, 2);
  assert.equal(st.reallocations, 1);
  assert.equal(st.lastFrameEvictions, 1);
  assert.equal(st.evictionsByClipmap[2], 2);
  assert.ok(st.churnRate > 0 && st.churnRate <= 1);
  assert.equal(st.reallocationRate, 0.5);
  assert.ok(st.avgEvictedAgeFrames > 0);
  assert.ok(st.avgEvictedPriority > 0);
  ctrl.dispose();
});

test("TAAU reactive weights and explicit mask inputs pack accurately and preserve uniform layout", () => {
  const taau = loadTAAU();

  assert.deepEqual({ ...taau.resolveReactiveWeights() }, {
    transparent: 1.0,
    emissive: 0.75,
    foliage: 0.85,
    disocclusion: 1.0,
  });

  const resolved = taau.resolveReactiveWeights(
    { transparentReactiveWeight: 1.2, emissiveReactiveWeight: -3, foliageReactiveWeight: 0.6 },
    { disocclusion: 5.0 },
  );
  assert.deepEqual({ ...resolved }, {
    transparent: 1.2,
    emissive: 0,
    foliage: 0.6,
    disocclusion: 2.0,
  });

  const staticSample = taau.computeReactiveMaskValue({
    transparent: 0,
    emissive: 0,
    foliage: 0,
    disocclusion: 0,
    lumaInstability: 0,
    coverage: 0,
  });
  assert.equal(staticSample.reactive, 0);
  assert.equal(staticSample.authored, 0);

  const foliageSample = taau.computeReactiveMaskValue(
    { foliage: 0.8, emissive: 0.2 },
    { foliage: 0.5, emissive: 1.0 },
    1.0,
  );
  assert.ok(Math.abs(foliageSample.authored - 0.4) < 1e-6);
  assert.ok(Math.abs(foliageSample.reactive - 0.4) < 1e-6);

  const gpu = makeMockGpu();
  const ctrl = taau.createTAAUController({ device: gpu.device });
  const colorView = { id: 100 };
  const depthView = { id: 101 };
  const authView = { id: 102 };
  const transparentView = { id: 103 };
  const emissiveView = { id: 104 };
  const foliageView = { id: 105 };
  const disocclusionView = { id: 106 };

  const frame = {
    renderWidth: 640,
    renderHeight: 360,
    outputWidth: 1280,
    outputHeight: 720,
    colorView,
    depthView,
    reactiveView: authView,
    packedReactiveMask: true,
    transparentMaskView: transparentView,
    emissiveMaskView: emissiveView,
    foliageMaskView: foliageView,
    disocclusionMaskView: disocclusionView,
    projection: IDENTITY,
    viewProjection: IDENTITY,
    view: IDENTITY,
    nowMs: 16,
    config: {
      reactiveWeights: { transparent: 0.9, emissive: 0.6, foliage: 0.8, disocclusion: 1.1 },
      depthThreshold: 0.012,
      depthRejectScaleFactor: 1.0,
      depthRejectDisocclusionBoost: 0.7,
      staticHistoryBoost: 1.02,
    },
  };

  assert.ok(ctrl.beginFrame(frame));
  assert.equal(ctrl.resolve(gpu.device.createCommandEncoder(), frame), true);

  assert.ok(gpu.writes.length >= 1);
  const upload = gpu.writes[gpu.writes.length - 1]!;
  assert.equal(upload.data.byteLength, 256, "TAAUParams stays 256 bytes");

  // flags.z bitmask: 1 | 2 | 4 | 8 | 16 | 32 = 63
  assert.equal(upload.u32[50], 63);
  // reactiveWeights at f32[56..59]
  assert.ok(Math.abs(upload.data[56]! - 0.9) < 1e-6);
  assert.ok(Math.abs(upload.data[57]! - 0.6) < 1e-6);
  assert.ok(Math.abs(upload.data[58]! - 0.8) < 1e-6);
  assert.ok(Math.abs(upload.data[59]! - 1.1) < 1e-6);

  // Reactive compute pass binds all four explicit mask textures at bindings 7..10.
  const reactivePass = gpu.computePasses.find((p) => p.label.includes("reactive"));
  assert.ok(reactivePass, "reactive compute pass recorded");
  const entries = reactivePass!.bindGroups[0]!.entries;
  assert.equal(entries.length, 11);
  assert.equal(entries[3]!.resource, authView);
  assert.equal(entries[7]!.resource, transparentView);
  assert.equal(entries[8]!.resource, emissiveView);
  assert.equal(entries[9]!.resource, foliageView);
  assert.equal(entries[10]!.resource, disocclusionView);

  assert.match(taau.WGSL_TAAU_REACTIVE_MASK_CS, /transparentTex/);
  assert.match(taau.WGSL_TAAU_REACTIVE_MASK_CS, /emissiveTex/);
  assert.match(taau.WGSL_TAAU_REACTIVE_MASK_CS, /foliageTex/);
  assert.match(taau.WGSL_TAAU_REACTIVE_MASK_CS, /disocclusionTex/);
  ctrl.dispose();
});

test("TAAU scale-aware depth rejection tightens on upscale while preserving static accumulation", () => {
  const taau = loadTAAU();

  const native = taau.computeScaleAwareDepthRejection(1920, 1080, 1920, 1080, { depthThreshold: 0.01 });
  const quality = taau.computeScaleAwareDepthRejection(1280, 720, 1920, 1080, { depthThreshold: 0.01 });
  const perf = taau.computeScaleAwareDepthRejection(960, 540, 1920, 1080, { depthThreshold: 0.01 });

  assert.ok(Math.abs(native.effectiveThreshold - 0.01) < 1e-6);
  assert.ok(quality.effectiveThreshold < native.effectiveThreshold, "upscaling tightens depth threshold");
  assert.ok(perf.effectiveThreshold < quality.effectiveThreshold, "lower render scale tightens further");

  // Clamping honors min/max bounds.
  const clampedLow = taau.computeScaleAwareDepthRejection(960, 540, 1920, 1080, {
    depthThreshold: 0.0001,
    depthRejectMinThreshold: 0.002,
  });
  assert.equal(clampedLow.effectiveThreshold, 0.002);

  // Static near-identical depth stays accepted, disocclusion tightens threshold to reject ghosting.
  const staticCheck = taau.evaluateDepthRejection(0.5, 0.5002, perf, 0);
  assert.equal(staticCheck.rejected, false);

  const borderNormal = taau.evaluateDepthRejection(0.5, 0.505, perf, 0);
  const borderDisocc = taau.evaluateDepthRejection(0.5, 0.505, perf, 1.0);
  assert.equal(borderNormal.rejected, false, "within base threshold without disocclusion");
  assert.equal(borderDisocc.rejected, true, "disocclusion tightens threshold and rejects ghosting");
  assert.ok(borderDisocc.threshold < borderNormal.threshold);

  // Verify uniform packing & stats output on resolve.
  const gpu = makeMockGpu();
  const ctrl = taau.createTAAUController({ device: gpu.device });
  const frame = {
    renderWidth: 960,
    renderHeight: 540,
    outputWidth: 1920,
    outputHeight: 1080,
    colorView: { id: 1 },
    depthView: { id: 2 },
    projection: IDENTITY,
    viewProjection: IDENTITY,
    view: IDENTITY,
    nowMs: 16,
    config: {
      depthThreshold: 0.01,
      depthRejectScaleFactor: 1.5,
      depthRejectDisocclusionBoost: 0.6,
      staticHistoryBoost: 1.03,
    },
  };
  assert.ok(ctrl.beginFrame(frame));
  assert.equal(ctrl.resolve(gpu.device.createCommandEncoder(), frame), true);

  const expected = taau.computeScaleAwareDepthRejection(960, 540, 1920, 1080, frame.config);
  const upload = gpu.writes[gpu.writes.length - 1]!;
  assert.ok(Math.abs(upload.data[60]! - expected.effectiveThreshold) < 1e-6);
  assert.ok(Math.abs(upload.data[61]! - 1.5) < 1e-6);
  assert.ok(Math.abs(upload.data[62]! - 0.6) < 1e-6);
  assert.ok(Math.abs(upload.data[63]! - 1.03) < 1e-6);
  // Existing settings offset unchanged.
  assert.ok(Math.abs(upload.data[47]! - 0.01) < 1e-6);
  // Legacy flag bit 0 when no reactive views supplied.
  assert.equal(upload.u32[50], 0);

  const stats = ctrl.stats();
  assert.ok(Math.abs(stats.depthRejection.effectiveThreshold - expected.effectiveThreshold) < 1e-6);
  assert.equal(stats.reactiveMaskFlags, 0);
  ctrl.dispose();
});
