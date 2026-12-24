import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ROOT = path.join(__dirname, "../..");

function loadTypeScript() {
  const localPath = path.join(ROOT, "client/runtime/node_modules/typescript");
  if (fs.existsSync(localPath)) return require(localPath);
  return require("typescript");
}

const ts = loadTypeScript();

function transpile(relPath: string) {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

interface Recorded<D> { id: number; desc: D }
interface MockBuffer extends Recorded<GPUBufferDescriptor> { size: number; destroy(): void }
type LayoutDescriptor = GPUBindGroupLayoutDescriptor & { entries: GPUBindGroupLayoutEntry[] };
interface RecordedDraw { type: string; count?: number; bufId?: number; offset?: number }
interface RecordedRenderPass { label?: string; passDesc: GPURenderPassDescriptor; draws: RecordedDraw[]; ended: boolean }
interface RecordedComputePass { label?: string; passDesc: GPUComputePassDescriptor; dispatches: [x: number, y?: number, z?: number][]; ended: boolean }
interface MockCalls {
  shaderModules: Recorded<GPUShaderModuleDescriptor>[]; bindGroupLayouts: Recorded<LayoutDescriptor>[];
  pipelineLayouts: object[]; bindGroups: object[]; pipelines: object[];
  buffers: MockBuffer[]; textures: Recorded<GPUTextureDescriptor>[]; samplers: object[]; destroyed: object[];
  bufferWrites: { bufId: number; label?: string; offset: number; byteLength: number }[];
  bufferClears: { bufId: number; label?: string; offset: number; size?: number }[];
  textureWrites: { dst: GPUTexelCopyTextureInfo; byteLength: number; layout: GPUTexelCopyBufferLayout; size: GPUExtent3D }[];
  renderPasses: RecordedRenderPass[]; computePasses: RecordedComputePass[]; draws: RecordedDraw[];
}
interface MockDeviceOptions { features?: string[]; maxStorageBuffersPerShaderStage?: number; maxStorageBuffersInVertexStage?: number }

function makeMockWebGPUDevice(opts: MockDeviceOptions = {}) {
  const calls: MockCalls = {
    shaderModules: [],
    bindGroupLayouts: [],
    pipelineLayouts: [],
    bindGroups: [],
    pipelines: [],
    buffers: [],
    textures: [],
    samplers: [],
    destroyed: [],
    bufferWrites: [],
    bufferClears: [],
    textureWrites: [],
    renderPasses: [],
    computePasses: [],
    draws: [],
  };
  let nextId = 1;
  const featureSet = new Set(opts.features || ["timestamp-query", "indirect-first-instance", "primitive-index"]);
  const device = checkGPUBindings({
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureDimension3D: 2048,
      maxStorageBuffersPerShaderStage: opts.maxStorageBuffersPerShaderStage ?? 8,
      maxStorageBuffersInVertexStage: opts.maxStorageBuffersInVertexStage ?? 4,
    },
    features: featureSet,
    queue: {
      writeBuffer(buf: MockBuffer, offset: number, data: ArrayBufferView, dataOffset = 0, size?: number) {
        const bytes = size !== undefined ? size : data.byteLength;
        calls.bufferWrites.push({
          bufId: buf.id,
          label: buf.desc && buf.desc.label,
          offset,
          byteLength: bytes,
        });
      },
      writeTexture(dst: GPUTexelCopyTextureInfo, data: ArrayBufferView, layout: GPUTexelCopyBufferLayout, size: GPUExtent3D) {
        calls.textureWrites.push({ dst, byteLength: data.byteLength, layout, size });
      },
    },
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      const m = { id: nextId++, desc };
      calls.shaderModules.push(m);
      return m;
    },
    createBindGroupLayout(desc: LayoutDescriptor) {
      const l = { id: nextId++, desc };
      calls.bindGroupLayouts.push(l);
      return l;
    },
    createPipelineLayout(desc: GPUPipelineLayoutDescriptor) {
      const l = { id: nextId++, desc };
      calls.pipelineLayouts.push(l);
      return l;
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      const bg = { id: nextId++, desc };
      calls.bindGroups.push(bg);
      return bg;
    },
    createSampler(desc: GPUSamplerDescriptor) {
      const s = { id: nextId++, desc };
      calls.samplers.push(s);
      return s;
    },
    createBuffer(desc: GPUBufferDescriptor) {
      const b = {
        id: nextId++,
        size: desc.size,
        desc,
        destroy() {
          calls.destroyed.push(this);
        },
      };
      calls.buffers.push(b);
      return b;
    },
    createTexture(desc: GPUTextureDescriptor) {
      const t = {
        id: nextId++,
        desc,
        createView(v?: GPUTextureViewDescriptor) {
          return { id: nextId++, textureId: t.id, label: desc && desc.label, viewDesc: v || {} };
        },
        destroy() {
          calls.destroyed.push(this);
        },
      };
      calls.textures.push(t);
      return t;
    },
    createRenderPipeline(desc: GPURenderPipelineDescriptor) {
      const p = { id: nextId++, kind: "render", desc };
      calls.pipelines.push(p);
      return p;
    },
    createComputePipeline(desc: GPUComputePipelineDescriptor) {
      const p = { id: nextId++, kind: "compute", desc };
      calls.pipelines.push(p);
      return p;
    },
    createCommandEncoder(desc?: GPUCommandEncoderDescriptor) {
      return {
        desc,
        clearBuffer(buf: MockBuffer, offset = 0, size?: number) {
          calls.bufferClears.push({ bufId: buf.id, label: buf.desc && buf.desc.label, offset, size });
        },
        beginRenderPass(passDesc: GPURenderPassDescriptor) {
          const rec: RecordedRenderPass = { label: passDesc.label, passDesc, draws: [], ended: false };
          calls.renderPasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            setIndexBuffer() {},
            setVertexBuffer() {},
            setViewport() {},
            setScissorRect() {},
            draw(count: number) {
              const d = { type: "draw", count };
              rec.draws.push(d);
              calls.draws.push(d);
            },
            drawIndexedIndirect(buf: MockBuffer, offset: number) {
              const d = { type: "drawIndexedIndirect", bufId: buf.id, offset };
              rec.draws.push(d);
              calls.draws.push(d);
            },
            end() {
              rec.ended = true;
            },
          };
        },
        beginComputePass(passDesc: GPUComputePassDescriptor) {
          const rec: RecordedComputePass = {
            label: passDesc.label,
            passDesc,
            dispatches: [],
            ended: false,
          };
          calls.computePasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups(x: number, y?: number, z?: number) {
              rec.dispatches.push([x, y, z]);
            },
            end() {
              rec.ended = true;
            },
          };
        },
      };
    },
  });
  return { device, calls };
}

function loadLiveContext(deviceOpts: MockDeviceOptions = {}) {
  const { device, calls } = makeMockWebGPUDevice(deviceOpts);
  const ctx: Context = {
    window: {},
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 1 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    Float32Array,
    Uint32Array,
    Uint16Array,
    Uint8Array,
    Int8Array,
    ArrayBuffer,
    DataView,
    Math,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    Number,
    String,
    Boolean,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const rel of [
    "client/runtime/scene3d/gpu-scene-wgpu.ts",
    "client/runtime/scene3d/visbuffer-wgpu.ts",
    "client/runtime/scene3d/vsm-wgpu.ts",
    "client/runtime/scene3d/wboit-wgpu.ts",
  ]) {
    vm.runInContext(transpile(rel), ctx, { filename: rel });
  }
  return { ctx, device, calls };
}

function makeIdentityMat4() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function makeTranslatedMat4(tx: number, ty: number, tz: number) {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1];
}

function makeTriangleBundle() {
  return {
    worldMeshPositions: new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      0, 0, 0, 1, 0, 0, 0, 1, 0,
    ]),
    worldMeshNormals: new Float32Array([
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1, 0, 0, 1,
    ]),
    worldMeshUVs: new Float32Array([
      0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1,
    ]),
    worldMeshIndices: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]),
    materials: [
      { baseColor: [0.85, 0.25, 0.15, 1.0], roughness: 0.35, metallic: 0.2 },
      { baseColor: [0.2, 0.6, 0.9, 0.5], transparent: true, blendMode: "alpha", opacity: 0.5 },
      { baseColor: [0.9, 0.9, 0.2, 1.0], selenaShader: "custom_glow" },
    ],
    meshObjects: [
      { id: "opaque_indexed", vertexStart: 0, vertexCount: 3, indexStart: 0, indexCount: 3, materialIndex: 0, modelMatrix: makeIdentityMat4() },
      { id: "alpha_mesh", vertexStart: 3, vertexCount: 3, indexStart: 3, indexCount: 3, materialIndex: 1, blendMode: "alpha", modelMatrix: makeIdentityMat4() },
      { id: "selena_mesh", vertexStart: 6, vertexCount: 3, indexStart: 6, indexCount: 3, materialIndex: 2, selena: true, modelMatrix: makeIdentityMat4() },
      { id: "non_indexed_mesh", vertexStart: 9, vertexCount: 3, indexStart: 0, indexCount: 0, nonIndexed: true, materialIndex: 0, modelMatrix: makeIdentityMat4() },
    ],
    surfaces: [{ id: "selena_surface_panel" }],
    lights: [{ kind: "directional", directionX: 0.4, directionY: -0.8, directionZ: 0.3, color: [1, 0.95, 0.9], intensity: 3.0 }],
    environment: { ambientColor: [0.2, 0.24, 0.3], sky: { zenithColor: [0.4, 0.6, 0.95], groundColor: [0.15, 0.13, 0.1] } },
  };
}

test("explicit indexed visibility requires both extensions and the portable path keeps triangle IDs", () => {
  type VisBufferApi = {
    negotiateSupport(device: unknown, opts?: { requirePrimitiveIndex: boolean }): {
      supported: boolean; mode: string; reason: string;
      usePrimitiveIndex: boolean; indirectFirstInstance: boolean;
    };
    wgpuVisBufferRasterWGSL(usePrimitiveIndex: boolean): string;
  };
  type VisBufferCtx = { __gosx_scene3d_visbuffer_wgpu_api: VisBufferApi };
  const matrixRows: Array<[string[], boolean, boolean, string]> = [
    [["timestamp-query"], false, false, "missing-primitive-index-and-indirect-first-instance"],
    [["timestamp-query", "primitive-index"], true, false, "missing-indirect-first-instance"],
    [["timestamp-query", "indirect-first-instance"], false, true, "missing-primitive-index"],
    [["timestamp-query", "primitive-index", "indirect-first-instance"], true, true, "ok"],
  ];
  for (const [features, usePrimitiveIndex, indirectFirstInstance, reason] of matrixRows) {
    const { ctx, device } = loadLiveContext({ features });
    const vb = (ctx as unknown as VisBufferCtx).__gosx_scene3d_visbuffer_wgpu_api;
    assert.equal(vb.negotiateSupport(device).supported, true);
    const neg = vb.negotiateSupport(device, { requirePrimitiveIndex: true });
    assert.equal(neg.usePrimitiveIndex, usePrimitiveIndex, features.join(","));
    assert.equal(neg.indirectFirstInstance, indirectFirstInstance, features.join(","));
    assert.equal(neg.reason, reason, features.join(","));
    assert.equal(neg.supported, reason === "ok", features.join(","));
    assert.equal(neg.mode, reason === "ok" ? "visbuffer" : "forward-fallback", features.join(","));
  }
  // Shared indexed triangle: primitive_index is per-triangle, not per-vertex.
  const indices = [0, 1, 2, 0, 2, 3];
  assert.deepEqual(indices.map((_v: number, corner: number) => Math.floor(corner / 3)), [0, 0, 0, 1, 1, 1]);
  const { ctx } = loadLiveContext();
  const liveVisbuffer = (ctx as unknown as VisBufferCtx).__gosx_scene3d_visbuffer_wgpu_api;
  for (const arg of [true, false]) {
    const wgsl = liveVisbuffer.wgpuVisBufferRasterWGSL(arg);
    assert.match(wgsl, /@builtin\(primitive_index\) primId/);
    assert.doesNotMatch(wgsl, /triHint|= vid;|primId = in\./);
  }
});

test("renderVisBufferFrame: incremental SSBO dirty tracking (zero re-upload on static frames), 2-pass Hi-Z indirect, fallback classification, resize & dispose", () => {
  const { ctx, device, calls } = loadLiveContext();
  type FrameResult = {
    ok: boolean; rendered: boolean; mode: string;
    colorView: unknown; depthView: unknown; visView: unknown; normalRoughnessView: unknown;
    syncStats: { geometryUploaded: boolean; instancesUploaded: boolean; materialsUploaded: boolean; bytesUploaded: number };
    fallbackDraws: { opaqueVisCount: number; hasFallback: boolean; alpha: Array<{ id: string }>; selena: unknown[]; nonIndexed: Array<{ id: string }> };
    controller: {
      gpuScene(): { buffers(): { viewUniforms: { id: number }; viewUniformsLate: { id: number } } };
      isDisposed(): boolean;
    };
    stats: { width: number; height: number; gpuScene: { lastFrameUploadSkipped: boolean; geometryCacheHits: number } };
  };
  type LiveVisBufferCtx = { __gosx_scene3d_visbuffer_wgpu_api: { renderVisBufferFrame(args: unknown): FrameResult; dispose(device: object): void } };
  const vb = (ctx as unknown as LiveVisBufferCtx).__gosx_scene3d_visbuffer_wgpu_api;
  assert.equal(typeof vb.renderVisBufferFrame, "function");

  const bundle = makeTriangleBundle();

  // Frame 1: initial upload + 2-pass Hi-Z + Deferred Compute PBR Resolve
  const enc1 = device.createCommandEncoder({ label: "vb-frame-1" });
  const res1 = vb.renderVisBufferFrame({
    device,
    encoder: enc1,
    bundle,
    width: 640,
    height: 360,
    viewProj: makeIdentityMat4(),
    eye: [0, 0, 5],
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.rendered, true);
  assert.equal(res1.mode, "visbuffer");
  assert.ok(res1.colorView);
  assert.ok(res1.depthView);
  assert.ok(res1.visView);
  assert.ok(res1.normalRoughnessView);
  assert.equal(res1.syncStats.geometryUploaded, true);
  assert.equal(res1.syncStats.instancesUploaded, true);
  assert.equal(res1.syncStats.materialsUploaded, true);
  assert.ok(res1.syncStats.bytesUploaded > 0);

  // Verify explicit fallback draw classification for alpha / selena / non-indexed
  assert.equal(res1.fallbackDraws.opaqueVisCount, 1);
  assert.equal(res1.fallbackDraws.hasFallback, true);
  assert.equal(res1.fallbackDraws.alpha.length, 1);
  assert.equal(res1.fallbackDraws.alpha[0].id, "alpha_mesh");
  assert.equal(res1.fallbackDraws.selena.length, 2); // selena_surface_panel + selena_mesh
  assert.equal(res1.fallbackDraws.nonIndexed.length, 1);
  assert.equal(res1.fallbackDraws.nonIndexed[0].id, "non_indexed_mesh");

  // Verify 2-pass Hi-Z + drawIndexedIndirect + Deferred Compute PBR sequence
  assert.deepEqual(
    calls.renderPasses.map((p) => p.label),
    ["gosx-visbuffer-raster-early", "gosx-visbuffer-raster-late"]
  );
  const indirect1 = calls.draws.filter((d) => d.type === "drawIndexedIndirect");
  assert.equal(indirect1.length, 2); // 1 visible cluster * 2 passes
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-gpusecene-cull-early"));
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-gpusecene-hiz-seed"));
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-gpusecene-cull-late"));
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-visbuffer-deferred-pbr"));
  // Live raster shader actually submitted: primitive_index only, no vid->triangle hint.
  const rasterMod = calls.shaderModules.find((m) => m.desc.label === "gosx-visbuffer-raster-wgsl");
  if (!rasterMod) throw new Error("missing live raster shader module");
  assert.match(rasterMod.desc.code, /enable primitive_index;/);
  assert.match(rasterMod.desc.code, /@builtin\(primitive_index\) primId/);
  assert.doesNotMatch(rasterMod.desc.code, /triHint|= vid;|primId = in\./);

  // Every bind group layout uses <= 4 storage buffers!
  for (const bgl of calls.bindGroupLayouts) {
    const ssboCount = bgl.desc.entries.filter(
      (e) => e.buffer && (e.buffer.type === "storage" || e.buffer.type === "read-only-storage")
    ).length;
    assert.ok(ssboCount <= 4, `${bgl.desc.label} exceeded 4 SSBOs: ${ssboCount}`);
  }

  // Verify dual uniform buffers so Early & Late cull don't clobber each other
  const bufs = res1.controller.gpuScene().buffers();
  assert.ok(bufs.viewUniforms);
  assert.ok(bufs.viewUniformsLate);
  assert.notEqual(bufs.viewUniforms.id, bufs.viewUniformsLate.id);

  // Frame 2: static geometry & transforms unchanged -> ZERO SSBO writeBuffer calls!
  const writesBeforeF2 = calls.bufferWrites.length;
  const enc2 = device.createCommandEncoder({ label: "vb-frame-2" });
  const res2 = vb.renderVisBufferFrame({
    device,
    encoder: enc2,
    bundle,
    width: 640,
    height: 360,
    viewProj: makeIdentityMat4(),
    eye: [0, 0, 5],
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.rendered, true);
  assert.equal(res2.syncStats.geometryUploaded, false);
  assert.equal(res2.syncStats.instancesUploaded, false);
  assert.equal(res2.syncStats.materialsUploaded, false);
  assert.equal(res2.syncStats.bytesUploaded, 0);

  const ssboWritesF2 = calls.bufferWrites.slice(writesBeforeF2).filter(
    (w) =>
      w.label === "gosx-gpusecene-vertex-pool" ||
      w.label === "gosx-gpusecene-index-pool" ||
      w.label === "gosx-gpusecene-meshlets" ||
      w.label === "gosx-gpusecene-instances-materials"
  );
  assert.equal(ssboWritesF2.length, 0, "Static frame must perform zero scene SSBO writeBuffer uploads");
  assert.equal(res2.stats.gpuScene.lastFrameUploadSkipped, true);
  assert.equal(res2.stats.gpuScene.geometryCacheHits, 1);

  // Frame 3: transform change ONLY -> updates instances slice ONLY, zero vertex/index/meshlet re-upload!
  const movedBundle = makeTriangleBundle();
  movedBundle.meshObjects[0].modelMatrix = makeTranslatedMat4(1.5, 0, 0);
  const writesBeforeF3 = calls.bufferWrites.length;
  const enc3 = device.createCommandEncoder({ label: "vb-frame-3" });
  const res3 = vb.renderVisBufferFrame({
    device,
    encoder: enc3,
    bundle: movedBundle,
    width: 640,
    height: 360,
    viewProj: makeIdentityMat4(),
    eye: [0, 0, 5],
  });
  assert.equal(res3.syncStats.geometryUploaded, false);
  assert.equal(res3.syncStats.instancesUploaded, true);
  assert.equal(res3.syncStats.materialsUploaded, false);
  const geomWritesF3 = calls.bufferWrites.slice(writesBeforeF3).filter(
    (w) =>
      w.label === "gosx-gpusecene-vertex-pool" ||
      w.label === "gosx-gpusecene-index-pool" ||
      w.label === "gosx-gpusecene-meshlets"
  );
  assert.equal(geomWritesF3.length, 0);

  // Frame 4: viewport resize destroys old targets cleanly and allocates new dimensions
  const destroyedBeforeResize = calls.destroyed.length;
  const enc4 = device.createCommandEncoder({ label: "vb-frame-4-resize" });
  const res4 = vb.renderVisBufferFrame({
    device,
    encoder: enc4,
    bundle: movedBundle,
    width: 1280,
    height: 720,
    viewProj: makeIdentityMat4(),
    eye: [0, 0, 5],
  });
  assert.equal(res4.ok, true);
  assert.equal(res4.stats.width, 1280);
  assert.equal(res4.stats.height, 720);
  assert.ok(calls.destroyed.length > destroyedBeforeResize, "Resize must destroy stale render targets");

  // Disposal cleans up all buffers and textures
  const destroyedBeforeDispose = calls.destroyed.length;
  vb.dispose(device);
  assert.equal(res4.controller.isDisposed(), true);
  assert.ok(calls.destroyed.length > destroyedBeforeDispose);
});

test("renderVSMFrame + VisBuffer integration: depth markPages, static-page cache skip, invalidation on change, bindings & dispose", () => {
  const { ctx, device, calls } = loadLiveContext();
  const vsm = ctx.__gosx_scene3d_vsm_wgpu_api;
  const vb = ctx.__gosx_scene3d_visbuffer_wgpu_api;
  assert.equal(typeof vsm.renderVSMFrame, "function");
  assert.equal(typeof vsm.getBindings, "function");
  assert.ok(typeof vsm.WGSL_VSM_SAMPLE_SNIPPET === "string" && vsm.WGSL_VSM_SAMPLE_SNIPPET.includes("vsmSampleShadow"));

  const depthTex = device.createTexture({
    label: "scene-depth",
    size: { width: 320, height: 180, depthOrArrayLayers: 1 },
    format: "depth32float",
    usage: 4,
  });
  const depthView = depthTex.createView();
  const lights = [{ lightId: 0, kind: "directional", viewProj: makeIdentityMat4(), bias: 0.001, softness: 1.0 }];

  // Frame 1: renders dirty shadow tiles and populates static cache
  let casterDraws = 0;
  const enc1 = device.createCommandEncoder({ label: "vsm-1" });
  const r1 = vsm.renderVSMFrame({
    device,
    encoder: enc1,
    depthView,
    viewProj: makeIdentityMat4(),
    lights,
    staticGeometryHash: "geo-v1",
    width: 320,
    height: 180,
    drawTileCasters: (pass: GPURenderPassEncoder) => {
      pass.draw(3);
      casterDraws++;
    },
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.markPagesDispatched, true);
  assert.ok(r1.dirtyPagesRendered > 0);
  assert.equal(r1.skippedCachedRender, false);
  assert.equal(casterDraws, r1.dirtyPagesRendered);
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-vsm-mark-pages"));
  assert.ok(calls.renderPasses.some((p) => p.label === "gosx-vsm-dirty-pages-raster"));

  // Bindings check
  const bindings = vsm.getBindings(device);
  assert.ok(bindings);
  assert.ok(bindings.vsmPageTableView);
  assert.ok(bindings.vsmPhysicalPoolView);
  assert.ok(bindings.vsmUniformBuffer);
  assert.match(bindings.wgslSnippet, /vsmSampleShadow/);

  // Frame 2: neither light nor staticGeometryHash changed -> skips re-rendering cached static tiles!
  const renderPassesBeforeF2 = calls.renderPasses.length;
  const casterDrawsBeforeF2 = casterDraws;
  const enc2 = device.createCommandEncoder({ label: "vsm-2-cached" });
  const r2 = vsm.renderVSMFrame({
    device,
    encoder: enc2,
    depthView,
    viewProj: makeIdentityMat4(),
    lights,
    staticGeometryHash: "geo-v1",
    width: 320,
    height: 180,
    drawTileCasters: (pass: GPURenderPassEncoder) => {
      pass.draw(3);
      casterDraws++;
    },
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.dirtyPagesRendered, 0);
  assert.equal(r2.skippedCachedRender, true);
  assert.ok(r2.cacheHits > 0);
  assert.equal(casterDraws, casterDrawsBeforeF2, "Cached static frame must not re-draw shadow casters");
  assert.equal(calls.renderPasses.length, renderPassesBeforeF2, "Cached static frame must not open VSM raster pass");

  // Frame 3: staticGeometryHash changes -> invalidates static pages and re-renders dirty tiles
  const enc3 = device.createCommandEncoder({ label: "vsm-3-inv" });
  const r3 = vsm.renderVSMFrame({
    device,
    encoder: enc3,
    depthView,
    viewProj: makeIdentityMat4(),
    lights,
    staticGeometryHash: "geo-v2",
    width: 320,
    height: 180,
    drawTileCasters: (pass: GPURenderPassEncoder) => {
      pass.draw(3);
      casterDraws++;
    },
  });
  assert.equal(r3.ok, true);
  assert.ok(r3.invalidatedCount > 0);
  assert.ok(r3.dirtyPagesRendered > 0);
  assert.equal(r3.skippedCachedRender, false);

  // Integrated VisBuffer frame consuming active VSM bindings while keeping <= 4 SSBOs per stage
  const enc4 = device.createCommandEncoder({ label: "vb-with-vsm" });
  const vbRes = vb.renderVisBufferFrame({
    device,
    encoder: enc4,
    bundle: makeTriangleBundle(),
    width: 320,
    height: 180,
    viewProj: makeIdentityMat4(),
    eye: [0, 0, 5],
    vsm: bindings,
  });
  assert.equal(vbRes.ok, true);
  assert.ok(vbRes.shadowMaskView);
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-visbuffer-vsm-shadow"));
  for (const bgl of calls.bindGroupLayouts) {
    const ssboCount = bgl.desc.entries.filter(
      (e) => e.buffer && (e.buffer.type === "storage" || e.buffer.type === "read-only-storage")
    ).length;
    assert.ok(ssboCount <= 4, `${bgl.desc.label} exceeded 4 SSBOs: ${ssboCount}`);
  }

  vb.dispose(device);
  vsm.dispose(device);
  assert.equal(r1.controller.isDisposed(), true);
  assert.equal(vsm.getBindings(device), null);
});

interface WBOITTargets {
  wboit: boolean; fragmentEntryPoint: string;
  accumFormat: GPUTextureFormat; revealFormat: GPUTextureFormat; targets: GPUColorTargetState[];
}

test("renderTransparentPass (WBOIT): accum+reveal MRT allocation, drawTransparent callback, resolve composite, resize & dispose", () => {
  const { ctx, device, calls } = loadLiveContext();
  const wboitApi = ctx.__gosx_scene3d_wboit_wgpu_api;
  assert.ok(wboitApi);
  assert.equal(typeof wboitApi.renderTransparentPass, "function");

  const opaqueTex = device.createTexture({ label: "opaque-hdr", size: { width: 640, height: 360 }, format: "rgba16float", usage: 20 });
  const depthTex = device.createTexture({ label: "scene-depth", size: { width: 640, height: 360 }, format: "depth32float", usage: 16 });
  const outTex = device.createTexture({ label: "final-hdr", size: { width: 640, height: 360 }, format: "rgba16float", usage: 20 });

  let callbackInvoked = 0;
  let capturedTargets = null;
  const enc1 = device.createCommandEncoder({ label: "wboit-1" });
  const res1 = wboitApi.renderTransparentPass({
    device,
    encoder: enc1,
    opaqueView: opaqueTex.createView(),
    depthView: depthTex.createView(),
    outputView: outTex.createView(),
    width: 640,
    height: 360,
    revealFormat: "r16float",
    effect: { opacity: 0.95, weightPower: 3.0, depthScale: 1.0 },
    drawTransparent: (passEncoder: GPURenderPassEncoder, targets: WBOITTargets) => {
      callbackInvoked++;
      capturedTargets = targets;
      assert.equal(targets.wboit, true);
      assert.equal(targets.fragmentEntryPoint, "fragmentMainWBOIT");
      assert.equal(targets.accumFormat, "rgba16float");
      assert.equal(targets.revealFormat, "r16float");
      assert.equal(targets.targets.length, 2);
      passEncoder.draw(6);
    },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.rendered, true);
  assert.equal(res1.resolved, true);
  assert.equal(callbackInvoked, 1);
  assert.ok(capturedTargets);
  assert.ok(res1.accumView);
  assert.ok(res1.revealView);
  assert.deepEqual(
    calls.renderPasses.map((p) => p.label),
    ["gosx-wboit-accum", "gosx-wboit-resolve"]
  );

  // Resize destroys old accum & reveal textures and creates new ones
  const destroyedBeforeResize = calls.destroyed.length;
  const enc2 = device.createCommandEncoder({ label: "wboit-2-resize" });
  const res2 = wboitApi.renderTransparentPass({
    device,
    encoder: enc2,
    opaqueView: opaqueTex.createView(),
    depthView: depthTex.createView(),
    width: 800,
    height: 600,
    revealFormat: "rgba8unorm",
    drawTransparent: (passEncoder: GPURenderPassEncoder, targets: WBOITTargets) => {
      assert.equal(targets.revealFormat, "rgba8unorm");
      passEncoder.draw(3);
    },
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.width, 800);
  assert.equal(res2.height, 600);
  assert.ok(res2.outputView);
  assert.ok(calls.destroyed.length > destroyedBeforeResize, "WBOIT resize must destroy old MRT targets");

  const destroyedBeforeDispose = calls.destroyed.length;
  wboitApi.dispose(device);
  assert.equal(res2.controller.isDisposed(), true);
  assert.ok(calls.destroyed.length > destroyedBeforeDispose);
});

test("WGSL shaders validate with naga if installed (and always pass structural WGSL checks)", () => {
  const { ctx } = loadLiveContext();
  const gs = ctx.__gosx_scene3d_gpu_scene_wgpu_api;
  const vb = ctx.__gosx_scene3d_visbuffer_wgpu_api;
  const vsm = ctx.__gosx_scene3d_vsm_wgpu_api;
  const wboit = ctx.__gosx_scene3d_wboit_wgpu_api;

  const shaders = [
    ["gpu_scene_cull.wgsl", gs.WGSL_GPU_SCENE_CULL_CS],
    ["gpu_scene_hiz_seed.wgsl", gs.WGSL_GPU_SCENE_HIZ_SEED_CS],
    ["gpu_scene_hiz_downsample.wgsl", gs.WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS],
    ["visbuffer_raster_core.wgsl", vb.wgpuVisBufferRasterWGSL(false)],
    ["visbuffer_raster_prim.wgsl", vb.wgpuVisBufferRasterWGSL(true)],
    ["visbuffer_shade.wgsl", vb.wgpuVisBufferShadeCS()],
    ["visbuffer_vsm_eval.wgsl", vb.wgpuVisBufferVSMEvalCS(vsm.WGSL_VSM_TRANSLATE_WGSL)],
    ["vsm_mark_pages.wgsl", vsm.WGSL_VSM_MARK_PAGES_CS],
    ["vsm_raster.wgsl", vsm.WGSL_VSM_RASTER_WGSL],
    ["wboit_resolve.wgsl", wboit.WGSL_WBOIT_FULLSCREEN_VERTEX + "\n" + wboit.WGSL_WBOIT_RESOLVE_FRAGMENT],
  ];

  // Structural validation
  for (const [name, code] of shaders) {
    assert.equal(typeof code, "string", name);
    assert.ok(code.length > 50, name);
    let depth = 0;
    for (let i = 0; i < code.length; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}") depth--;
      assert.ok(depth >= 0, `${name} negative brace depth`);
    }
    assert.equal(depth, 0, `${name} unbalanced braces`);
    assert.match(code, /@(compute|vertex|fragment)/, `${name} missing entry point`);
  }

  // Optional naga CLI validation when installed
  const probe = spawnSync("naga", ["--version"], { encoding: "utf8" });
  if (probe.status === 0) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-wgsl-naga-"));
    try {
      for (const [name, code] of shaders) {
        const filePath = path.join(tmpDir, name);
        fs.writeFileSync(filePath, code, "utf8");
        const res = spawnSync("naga", [filePath], { encoding: "utf8" });
        assert.equal(res.status, 0, `naga failed on ${name}:\n${res.stderr || res.stdout}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("GSD1 imports Go pools by reference and rejects invalid ranges before allocation", () => {
  const { ctx, calls } = loadLiveContext();
  const gpu = ctx.__gosx_scene3d_gpu_scene_wgpu_api;
  const fixture = fs.readFileSync(path.join(ROOT, "assetpipe/meshlet/testdata/quad.gsd"));
  const prefix = new Uint8Array(fixture.length + 3);
  prefix.set(fixture, 3);
  const bytes = prefix.subarray(3);
  const parsed = gpu.decodeDAG(bytes);
  assert.equal(parsed.vertexPool.buffer, bytes.buffer);
  assert.equal(parsed.meshlets.buffer, bytes.buffer);
  assert.equal(parsed.indexPool.buffer, bytes.buffer);
  assert.deepEqual([parsed.vertexPool.length, parsed.indexPool.length, parsed.meshlets.length], [128, 24, 48]);
  assert.equal(parsed.instances[0].meshletCount, 1);
  assert.throws(() => gpu.decodeDAG(bytes.subarray(1)), /GSD1/);
  assert.throws(() => gpu.decodeDAG(bytes.subarray(0, 15)), /header/);
  assert.throws(() => gpu.decodeDAG(bytes.subarray(0, -1)), /length/);
  assert.throws(() => gpu.decodeDAG(bytes, [{}], { maxStorageBufferBindingSize: 64 }), /dimensions/);
  for (const offset of [4, 8, 12, 16, 144, 168 + 24, 168 + 28, 168 + 32, 168 + 36, 168 + 40]) {
    const bad = new Uint8Array(bytes);
    new DataView(bad.buffer).setUint32(offset, 0xffffffff, true);
    assert.throws(() => gpu.decodeDAG(bad), /meshlet/, "corrupt byte " + offset);
  }
  assert.equal(calls.buffers.length, 0);
  const count = 16385;
  const large = new Uint8Array(144 + 72 * count);
  const d = new DataView(large.buffer);
  large.set(bytes.subarray(0, 144));
  d.setUint32(8, count * 6, true); d.setUint32(12, count, true);
  for (let i = 0; i < count; ++i) {
    const at = 144 + 24 * count + 48 * i;
    large.set(bytes.subarray(144, 168), 144 + 24 * i);
    large.set(bytes.subarray(168), at);
    d.setUint32(at + 24, i * 6, true);
  }
  const split = gpu.decodeDAG(large);
  assert.deepEqual(Array.from(split.instances, (s: { firstMeshlet: number; meshletCount: number }) => [s.firstMeshlet, s.meshletCount]), [[0, 16383], [16383, 2]]);
  assert.deepEqual(split.instances[0].boundsCenter, split.instances[1].boundsCenter);
  assert.equal(split.instances[0].boundsRadius, split.instances[1].boundsRadius);
});

test("the DAG loader streams fragmented headers once and cancels a superseded owner", async () => {
  const { ctx, device } = loadLiveContext();
  const w = ctx;
  const api = w.__gosx_scene3d_visbuffer_wgpu_api;
  w.AbortController = AbortController; w.URL = URL; w.location = new URL("https://scene.test/");
  const fixture = fs.readFileSync(path.join(ROOT, "assetpipe/meshlet/testdata/quad.gsd"));
  let requests = 0, ready = 0, cancelled = 0;
  w.fetch = (url: URL, opts: { signal: AbortSignal }) => {
    ++requests;
    if (url.pathname === "/pending") return new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => { ++cancelled; reject(new Error("released")); });
    });
    const body = new ReadableStream({ start(controller) {
      for (const chunk of [fixture.subarray(0, 3), fixture.subarray(3, 11), fixture.subarray(11, 90), fixture.subarray(90)]) controller.enqueue(chunk);
      controller.close();
    } });
    return Promise.resolve({ ok: true, body });
  };
  const owner = {};
  const frame = (dagURL: string, done?: () => void) => api.renderVisBufferFrame({
    device, owner, encoder: device.createCommandEncoder({}), options: { dagURL },
    width: 65, height: 65, viewProj: makeIdentityMat4(), eye: [0, 0, 3],
    onDAGReady() { ++ready; done?.(); },
  });
  assert.equal(frame("/pending").reason, "loading-dag");
  assert.equal(frame("/pending").reason, "loading-dag");
  assert.equal(requests, 1);
  await new Promise<void>(resolve => assert.equal(frame("/quad", resolve).reason, "loading-dag"));
  assert.equal(cancelled, 1);
  assert.equal(ready, 1);
  assert.equal(frame("/quad").rendered, true);
  assert.equal(frame("/quad").syncStats.bytesUploaded, 0);
  assert.equal(requests, 2);
  assert.equal(frame("/pending").reason, "loading-dag");
  api.dispose(owner);
  await Promise.resolve();
  assert.equal(cancelled, 2);
  assert.equal(ready, 1);
  await assert.rejects(w.__gosx_scene3d_gpu_scene_wgpu_api.fetchDAG("https://else.test/asset", [], {}, new AbortController().signal), /same-origin/);
  assert.equal(requests, 3);
});
