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
interface RecordedRect { label?: string; x: number; y: number; w: number; h: number }
interface RecordedRenderPass { label?: string; passDesc: GPURenderPassDescriptor; draws: RecordedDraw[]; ended: boolean }
interface RecordedComputePass {
  label?: string; hasTimestampWrites: boolean; passDesc: GPUComputePassDescriptor;
  dispatches: [x: number, y?: number, z?: number][]; ended: boolean;
}
interface MockCalls {
  shaderModules: Recorded<GPUShaderModuleDescriptor>[]; bindGroupLayouts: Recorded<LayoutDescriptor>[];
  pipelineLayouts: object[]; bindGroups: Recorded<GPUBindGroupDescriptor>[]; pipelines: object[];
  buffers: MockBuffer[]; textures: Recorded<GPUTextureDescriptor>[]; samplers: object[]; destroyed: object[];
  bufferWrites: { bufId: number; label?: string; offset: number; byteLength: number }[];
  textureWrites: { dst: GPUTexelCopyTextureInfo; byteLength: number; layout: GPUTexelCopyBufferLayout; size: GPUExtent3D }[];
  renderPasses: RecordedRenderPass[]; computePasses: RecordedComputePass[];
  draws: RecordedDraw[]; viewports: RecordedRect[]; scissors: RecordedRect[];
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
    textureWrites: [],
    renderPasses: [],
    computePasses: [],
    draws: [],
    viewports: [],
    scissors: [],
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
      writeBuffer(buf: MockBuffer, offset: number, data: ArrayBufferView) {
        calls.bufferWrites.push({
          bufId: buf.id,
          label: buf.desc && buf.desc.label,
          offset,
          byteLength: data.byteLength,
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
        beginRenderPass(passDesc: GPURenderPassDescriptor) {
          const rec: RecordedRenderPass = { label: passDesc.label, passDesc, draws: [], ended: false };
          calls.renderPasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            setIndexBuffer() {},
            setVertexBuffer() {},
            setViewport(x: number, y: number, w: number, h: number) {
              calls.viewports.push({ label: passDesc.label, x, y, w, h });
            },
            setScissorRect(x: number, y: number, w: number, h: number) {
              calls.scissors.push({ label: passDesc.label, x, y, w, h });
            },
            draw(count: number) {
              const d = { type: "draw", count };
              rec.draws.push(d);
              calls.draws.push(d);
            },
            drawIndirect(buf: { id: number }, offset: number) {
              const d = { type: "drawIndirect", bufId: buf.id, offset };
              rec.draws.push(d);
              calls.draws.push(d);
            },
            drawIndexedIndirect(buf: { id: number }, offset: number) {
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
            hasTimestampWrites: Object.prototype.hasOwnProperty.call(passDesc, "timestampWrites") && passDesc.timestampWrites != null,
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

function loadWave2Context(deviceOpts: MockDeviceOptions = {}) {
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
    "client/runtime/scene3d/temporal-camera.ts",
    "client/runtime/scene3d/taau-wgpu.ts",
    "client/runtime/scene3d/hair-sss-wgpu.ts",
  ]) {
    vm.runInContext(transpile(rel), ctx, { filename: rel });
  }
  return { ctx, device, calls };
}

function assertBalancedBraces(wgsl: string, name: string) {
  let depth = 0;
  for (let i = 0; i < wgsl.length; i++) {
    if (wgsl[i] === "{") depth++;
    else if (wgsl[i] === "}") depth--;
    assert.ok(depth >= 0, `${name}: negative brace depth at ${i}`);
  }
  assert.equal(depth, 0, `${name}: unbalanced braces`);
}

function makeIdentityMat4() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

test("Wave 2 global APIs register cleanly and WGSL shaders are structurally valid", () => {
  const { ctx } = loadWave2Context();
  assert.ok(ctx.__gosx_scene3d_gpu_scene_wgpu_api);
  assert.ok(ctx.__gosx_scene3d_visbuffer_wgpu_api);
  assert.ok(ctx.__gosx_scene3d_vsm_wgpu_api);
  assert.ok(ctx.__gosx_scene3d_taau_wgpu_api);
  assert.ok(ctx.__gosx_scene3d_hair_sss_wgpu_api);

  const gs = ctx.__gosx_scene3d_gpu_scene_wgpu_api;
  const vb = ctx.__gosx_scene3d_visbuffer_wgpu_api;
  const vsm = ctx.__gosx_scene3d_vsm_wgpu_api;
  const taau = ctx.__gosx_scene3d_taau_wgpu_api;
  const hs = ctx.__gosx_scene3d_hair_sss_wgpu_api;

  for (const [name, src] of [
    ["WGSL_GPU_SCENE_CULL_CS", gs.WGSL_GPU_SCENE_CULL_CS],
    ["WGSL_GPU_SCENE_HIZ_SEED_CS", gs.WGSL_GPU_SCENE_HIZ_SEED_CS],
    ["WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS", gs.WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS],
    ["visRasterCore", vb.wgpuVisBufferRasterWGSL(false, true)],
    ["visRasterPrimId", vb.wgpuVisBufferRasterWGSL(true)],
    ["visShadeCS", vb.wgpuVisBufferShadeCS()],
    ["WGSL_VSM_MARK_PAGES_CS", vsm.WGSL_VSM_MARK_PAGES_CS],
    ["WGSL_VSM_RASTER_WGSL", vsm.WGSL_VSM_RASTER_WGSL],
    ["WGSL_TAAU_REACTIVE_MASK_CS", taau.WGSL_TAAU_REACTIVE_MASK_CS],
    ["WGSL_TAAU_DILATE_VELOCITY_CS", taau.WGSL_TAAU_DILATE_VELOCITY_CS],
    ["WGSL_TAAU_ACCUMULATE_CS", taau.WGSL_TAAU_ACCUMULATE_CS],
    ["WGSL_TAAU_RCAS_CS", taau.WGSL_TAAU_RCAS_CS],
    ["WGSL_LTC_AREA_LIGHT_WGSL", hs.WGSL_LTC_AREA_LIGHT_WGSL],
    ["WGSL_DIFFUSE_TRANSMISSION_WGSL", hs.WGSL_DIFFUSE_TRANSMISSION_WGSL],
    ["WGSL_SSS_SEPARABLE_CS", hs.WGSL_SSS_SEPARABLE_CS],
    ["WGSL_MARSCHNER_HAIR_WGSL", hs.WGSL_MARSCHNER_HAIR_WGSL],
  ]) {
    assert.equal(typeof src, "string", name);
    assert.ok(src.length > 50, name);
    assertBalancedBraces(src, name);
  }

  assert.match(vb.wgpuVisBufferRasterWGSL(true), /enable primitive_index;/);
  assert.match(vb.wgpuVisBufferRasterWGSL(false), /enable primitive_index;/);
  assert.doesNotMatch(vb.wgpuVisBufferRasterWGSL(false), /triHint/);
  assert.doesNotMatch(vb.wgpuVisBufferRasterWGSL(false), /= vid;/);
  assert.match(vb.wgpuVisBufferShadeCS(), /computeBarycentrics/);
  assert.match(taau.WGSL_TAAU_ACCUMULATE_CS, /var<workgroup> tileYCoCg: array<vec4f, 100>/);
});

test("GPUScene + VisBuffer enforces <= 4 storage buffers per stage, executes 2-pass Hi-Z + drawIndexedIndirect", () => {
  const { ctx, device, calls } = loadWave2Context();
  const gs = ctx.__gosx_scene3d_gpu_scene_wgpu_api;
  const vb = ctx.__gosx_scene3d_visbuffer_wgpu_api;

  const neg = vb.negotiateSupport(device);
  assert.equal(neg.supported, true);
  assert.equal(neg.mode, "visbuffer");
  assert.equal(neg.storageBufferSlotsUsed, 4);

  const ctrl = vb.createVisBufferController({ device });
  const vBytes = gs.packGPUVertexPool(
    [0, 0, 0, 1, 0, 0, 0, 1, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 0, 1],
    [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1],
    0
  );
  assert.equal(vBytes.byteLength, 3 * 32);

  const mBytes = gs.packGPUMeshletDescs([
    {
      boundsCenter: [0.33, 0.33, 0],
      boundsRadius: 0.75,
      coneAxisI8: [0, 0, 127, 20],
      vertexOffset: 0,
      indexOffset: 0,
      vertexCount: 3,
      triangleCount: 1,
      lodError: 0,
      parentError: 1000,
      materialId: 0,
      level: 0,
    },
  ]);
  assert.equal(mBytes.byteLength, 48);

  const uploaded = ctrl.uploadScene({
    vertexPool: vBytes,
    indexPool: new Uint32Array([0, 1, 2]),
    meshlets: mBytes,
    meshletCount: 1,
    instances: [
      {
        model: makeIdentityMat4(),
        boundsCenter: [0.33, 0.33, 0],
        boundsRadius: 0.75,
        firstMeshlet: 0,
        meshletCount: 1,
        materialId: 0,
      },
      {
        model: makeIdentityMat4(),
        boundsCenter: [2, 0, 0],
        boundsRadius: 0.75,
        firstMeshlet: 0,
        meshletCount: 1,
        materialId: 0,
      },
    ],
    materials: [{ baseColor: [0.8, 0.2, 0.1, 1], roughness: 0.35, metallic: 0.1 }],
  });
  assert.equal(uploaded, true);

  const enc = device.createCommandEncoder({ label: "vis-frame" });
  const ok = ctrl.render(enc, {
    width: 640,
    height: 360,
    viewProj: makeIdentityMat4(),
    eye: [0, 0, 5],
    inlineTiming: true,
    timestampWrites: { querySet: {}, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
  });
  assert.equal(ok, true);

  // Check every bind group layout uses <= 4 storage buffers!
  for (const bgl of calls.bindGroupLayouts) {
    const storageEntries = bgl.desc.entries.filter(
      (e) => e.buffer && (e.buffer.type === "storage" || e.buffer.type === "read-only-storage")
    );
    assert.ok(
      storageEntries.length <= 4,
      `BGL ${bgl.desc.label} exceeded 4 storage buffers: ${storageEntries.length}`
    );
  }

  // Verify 2-pass Hi-Z render + compute sequence and inlineTiming protection on compute passes.
  assert.equal(calls.renderPasses.length, 2);
  assert.equal(calls.renderPasses[0].label, "gosx-visbuffer-raster-early");
  assert.equal(calls.renderPasses[1].label, "gosx-visbuffer-raster-late");
  assert.equal(calls.renderPasses[1].passDesc.depthStencilAttachment!.depthLoadOp, "load");

  const indirectDraws = calls.draws.filter((d) => d.type === "drawIndexedIndirect");
  assert.equal(indirectDraws.length, 4); // 2 clusters * 2 passes
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-gpusecene-cull-early"));
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-gpusecene-hiz-seed"));
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-gpusecene-cull-late"));
  assert.ok(calls.computePasses.some((p) => p.label === "gosx-visbuffer-deferred-pbr"));
  for (const cp of calls.computePasses) {
    assert.equal(cp.hasTimestampWrites, false, `compute pass ${cp.label} leaked timestampWrites under inlineTiming`);
  }

  assert.ok(ctrl.colorView());
  assert.ok(ctrl.depthView());
  assert.ok(ctrl.visView());
  assert.ok(ctrl.normalRoughnessView());

  const st = ctrl.stats();
  assert.equal(st.renderedFrames, 1);
  assert.equal(st.indirectCalls, 4);

  ctrl.dispose();
  assert.equal(ctrl.isDisposed(), true);
  assert.ok(calls.destroyed.length > 0);
});

test("VisBuffer WebGPU feature negotiation triggers clean zero-allocation forward-fallback", () => {
  // Case 1: maxStorageBuffersPerShaderStage < 4
  {
    const { ctx, device, calls } = loadWave2Context({ maxStorageBuffersPerShaderStage: 3 });
    const vb = ctx.__gosx_scene3d_visbuffer_wgpu_api;
    const neg = vb.negotiateSupport(device);
    assert.equal(neg.supported, false);
    assert.equal(neg.mode, "forward-fallback");
    assert.equal(neg.reason, "maxStorageBuffersPerShaderStage<4");

    let fallbackCalled = 0;
    const ctrl = vb.createVisBufferController({ device }, { onForwardFallback: () => { fallbackCalled++; return true; } });
    const enc = device.createCommandEncoder({ label: "fb" });
    assert.equal(ctrl.render(enc, { width: 320, height: 240, viewProj: makeIdentityMat4(), eye: [0, 0, 5] }), true);
    assert.equal(fallbackCalled, 1);
    assert.equal(calls.textures.length, 0, "fallback should allocate zero visbuffer textures");
    assert.equal(ctrl.stats().fallbackFrames, 1);
  }

  // Case 2: maxStorageBuffersInVertexStage < 3
  {
    const { ctx, device } = loadWave2Context({ maxStorageBuffersInVertexStage: 2 });
    const vb = ctx.__gosx_scene3d_visbuffer_wgpu_api;
    const neg = vb.negotiateSupport(device);
    assert.equal(neg.supported, false);
    assert.equal(neg.mode, "forward-fallback");
    assert.equal(neg.reason, "maxStorageBuffersInVertexStage<3");
  }

  // An explicit native primitive-index requirement still falls back when
  // either extension is missing. The normal path also supports vertex pulling.
  const matrix: Array<[string[], boolean, boolean, string]> = [
    [["timestamp-query"], false, false, "missing-primitive-index-and-indirect-first-instance"],
    [["timestamp-query", "primitive-index"], true, false, "missing-indirect-first-instance"],
    [["timestamp-query", "indirect-first-instance"], false, true, "missing-primitive-index"],
    [["timestamp-query", "primitive-index", "indirect-first-instance"], true, true, "ok"],
  ];
  for (const [features, usePrimitiveIndex, indirectFirstInstance, reason] of matrix) {
    const { ctx, device } = loadWave2Context({ features });
    type VisBufferApi = {
      negotiateSupport(device: unknown, opts?: { requirePrimitiveIndex?: boolean }): {
        supported: boolean; mode: string; reason: string;
        usePrimitiveIndex: boolean; indirectFirstInstance: boolean;
      };
      wgpuVisBufferRasterWGSL(usePrimitiveIndex: boolean): string;
    };
    const vb = (ctx as unknown as { __gosx_scene3d_visbuffer_wgpu_api: VisBufferApi }).__gosx_scene3d_visbuffer_wgpu_api;
    for (const opts of [undefined, { requirePrimitiveIndex: true }, { requirePrimitiveIndex: false }]) {
      const neg = vb.negotiateSupport(device, opts);
      const expected = opts?.requirePrimitiveIndex ? reason : "ok";
      assert.equal(neg.usePrimitiveIndex, usePrimitiveIndex, features.join(","));
      assert.equal(neg.indirectFirstInstance, indirectFirstInstance, features.join(","));
      assert.equal(neg.reason, expected, features.join(","));
      assert.equal(neg.supported, expected === "ok", features.join(","));
      assert.equal(neg.mode, expected === "ok" ? "visbuffer" : "forward-fallback", features.join(","));
    }
  }

  // Shared indexed triangle: vertices 0 and 2 are reused across two indexed
  // triangles, so a vertex_index substitute would split each triangle's ID
  // per-corner. primitive_index is per-triangle: [0,0,0, 1,1,1].
  {
    const { ctx } = loadWave2Context();
    type VisBufferApi = { wgpuVisBufferRasterWGSL(usePrimitiveIndex: boolean): string };
    const vb = (ctx as unknown as { __gosx_scene3d_visbuffer_wgpu_api: VisBufferApi }).__gosx_scene3d_visbuffer_wgpu_api;
    const indices = [0, 1, 2, 0, 2, 3];
    const expectedPrimIds = indices.map((_v: number, corner: number) => Math.floor(corner / 3));
    assert.deepEqual(expectedPrimIds, [0, 0, 0, 1, 1, 1]);
    assert.notDeepEqual(indices, expectedPrimIds, "vertex ids must not be used as triangle ids");
    for (const arg of [true, false]) {
      const wgsl = vb.wgpuVisBufferRasterWGSL(arg);
      assert.match(wgsl, /@builtin\(primitive_index\) primId/);
      assert.match(wgsl, /vec4u\(in\.clusterSlot & 0xffffu, in\.clusterSlot >> 16u, primId, 1u\)/);
      assert.match(wgsl, /vertexPool\[vid\]/, "vid only indexes the vertex pool");
      assert.doesNotMatch(wgsl, /triHint|= vid;|primId = in\./);
    }
  }
});

test("VSM physical page table allocator, LRU eviction, address translation, and static-page invalidation", () => {
  const { ctx, device, calls } = loadWave2Context();
  const vsm = ctx.__gosx_scene3d_vsm_wgpu_api;

  // 512px pool / 128px page = 4x4 = 16 physical pages
  const alloc = vsm.createVSMPageAllocator(512, 16);
  const lights = [{ lightId: 0, mipLevel: 0, viewProj: makeIdentityMat4() }];

  // Allocate 16 pages in a 4x4 grid (world XY in [-1, 1]) -> mark clean static cache.
  const physIds: number[] = [];
  for (let vy = 0; vy < 16; vy++) {
    for (let vx = 0; vx < 4; vx++) {
      if (physIds.length >= 16) break;
      const r = alloc.requestPage(0, 0, vx, vy, physIds.length + 1);
      assert.equal(r.slot.dirty, true);
      physIds.push(r.slot.physIndex);
    }
  }
  alloc.markClean(physIds, true);
  assert.equal(alloc.stats().cachedStaticPages, 16);

  // Requesting an existing cached static page hits cache without dirtying.
  const hit = alloc.requestPage(0, 0, 1, 0, 20);
  assert.equal(hit.hit, true);
  assert.equal(hit.slot.dirty, false);

  // Requesting a 17th unmapped page triggers LRU eviction of the oldest slot (0,0 at frame 1).
  const evict = alloc.requestPage(0, 0, 15, 15, 21);
  assert.equal(evict.evicted, true);
  assert.equal(evict.slot.dirty, true);
  assert.equal(alloc.stats().totalEvictions, 1);

  // Static-page cache invalidation: move AABB in top-left corner of virtual space (u in [0.1, 0.15], v in [0.0, 0.05]).
  // Under identity viewProj, world x in [-0.8, -0.7] -> u in [0.1, 0.15] -> vx=1..2; world y in [0.9, 1.0] -> v in [0.0, 0.05] -> vy=0.
  const invCount = alloc.invalidateAABB(
    { min: [-0.8, 0.9, 0.1], max: [-0.7, 1.0, 0.2] },
    lights
  );
  assert.ok(invCount >= 1, "expected overlapping static pages to be invalidated");
  // Verify page (1, 0) became dirty, while untouched page (3, 1) stayed staticCached=true, dirty=false!
  const trDirty = alloc.translate(0, 1.5 / 16, 0.5 / 16, 0);
  assert.equal(trDirty.valid, true);
  assert.equal(trDirty.dirty, true);
  assert.equal(trDirty.staticCached, false);

  const trClean = alloc.translate(0, 3.5 / 16, 1.5 / 16, 0);
  assert.equal(trClean.valid, true);
  assert.equal(trClean.dirty, false);
  assert.equal(trClean.staticCached, true);

  // Verify controller end-to-end markPages + allocateAndInvalidate + renderDirtyPages.
  const ctrl = vsm.createVSMController({ device }, { physicalPoolSize: 512, virtualPagesPerAxis: 16, maxLights: 2 });
  const enc = device.createCommandEncoder({ label: "vsm" });
  const depthTex = device.createTexture({ label: "scene-depth", size: { width: 128, height: 128 }, format: "depth32float", usage: 4 });
  assert.equal(ctrl.markPages(enc, depthTex.createView(), makeIdentityMat4(), lights, 128, 128), true);

  const allocRes = ctrl.allocateAndInvalidate(
    [{ lightId: 0, vx: 2, vy: 3 }, { lightId: 0, vx: 3, vy: 3 }],
    [],
    lights,
    1
  );
  assert.equal(allocRes.dirtyPages.length, 2);
  let drawn = 0;
  const renderedCount = ctrl.renderDirtyPages(enc, allocRes.dirtyPages, lights, (pass: GPURenderPassEncoder) => {
    pass.draw(3);
    drawn++;
  });
  assert.equal(renderedCount, 2);
  assert.equal(drawn, 2);
  assert.equal(calls.viewports.length, 2);
  assert.equal(calls.scissors.length, 2);

  // Subsequent frame with same requests & no moved AABBs hits static cache (0 dirty pages).
  const allocRes2 = ctrl.allocateAndInvalidate(
    [{ lightId: 0, vx: 2, vy: 3 }, { lightId: 0, vx: 3, vy: 3 }],
    [],
    lights,
    2
  );
  assert.equal(allocRes2.cacheHits, 2);
  assert.equal(allocRes2.dirtyPages.length, 0);

  const pt = ctrl.translateVirtualToPhysical(0, 2.5 / 16, 3.5 / 16);
  assert.equal(pt.valid, true);
  assert.equal(pt.dirty, false);
  assert.equal(pt.staticCached, true);
  assert.ok(pt.poolU >= 0 && pt.poolU <= 1 && pt.poolV >= 0 && pt.poolV <= 1);

  ctrl.dispose();
  assert.equal(ctrl.isDisposed(), true);
});

test("Compute FSR2-class TAAU reactive masks, jitter/mipBias, camera-cut reset, and 4-pass compute resolve", () => {
  const { ctx, device, calls } = loadWave2Context();
  const taau = ctx.__gosx_scene3d_taau_wgpu_api;

  assert.equal(taau.computeMipBias(960, 1920), -1);
  assert.equal(taau.computeJitterPhases(960, 540, 1920, 1080), 32);
  const j0 = taau.haltonJitter(0, 16, 960, 540);
  assert.ok(Math.abs(j0[0]) <= 1 / 960 && Math.abs(j0[1]) <= 1 / 540);

  const ctrl = taau.createTAAUController({ device });
  const f1 = ctrl.beginFrame({
    renderWidth: 640,
    renderHeight: 360,
    outputWidth: 1280,
    outputHeight: 720,
    viewProjection: makeIdentityMat4(),
    projection: makeIdentityMat4(),
    view: makeIdentityMat4(),
    nowMs: 100,
  });
  assert.equal(f1.upscaled, true);
  assert.equal(f1.mipBias, -1);
  assert.equal(f1.historyValid, false);

  const colorView = device.createTexture({ label: "c", size: { width: 640, height: 360 }, format: "rgba16float", usage: 4 }).createView();
  const depthView = device.createTexture({ label: "d", size: { width: 640, height: 360 }, format: "depth32float", usage: 4 }).createView();
  const velView = device.createTexture({ label: "v", size: { width: 640, height: 360 }, format: "rgba16float", usage: 4 }).createView();
  const reactView = device.createTexture({ label: "r", size: { width: 640, height: 360 }, format: "rgba8unorm", usage: 4 }).createView();

  const enc = device.createCommandEncoder({ label: "taau" });
  assert.equal(
    ctrl.resolve(enc, {
      renderWidth: 640,
      renderHeight: 360,
      outputWidth: 1280,
      outputHeight: 720,
      colorView,
      depthView,
      velocityView: velView,
      reactiveView: reactView,
      viewProjection: makeIdentityMat4(),
      projection: makeIdentityMat4(),
      view: makeIdentityMat4(),
      config: { enableRCAS: true, sharpness: 0.7 },
    }),
    true
  );

  assert.equal(calls.computePasses.length, 4);
  assert.deepEqual(
    calls.computePasses.map((p) => p.label),
    ["gosx-taau-dilate", "gosx-taau-reactive", "gosx-taau-accumulate", "gosx-taau-rcas"]
  );
  assert.ok(ctrl.outputView());
  assert.ok(ctrl.reactiveView());
  assert.ok(ctrl.dilatedVelocityView());
  assert.equal(ctrl.stats().historyValid, true);

  // Camera cut (> 2 units) resets history cleanly.
  const cutView = makeIdentityMat4();
  cutView[12] = 10;
  const f2 = ctrl.beginFrame({
    renderWidth: 640,
    renderHeight: 360,
    outputWidth: 1280,
    outputHeight: 720,
    viewProjection: makeIdentityMat4(),
    projection: makeIdentityMat4(),
    view: cutView,
    nowMs: 116,
  });
  assert.equal(f2.historyValid, false);
  assert.equal(ctrl.stats().resets, 1);

  ctrl.dispose();
  assert.equal(ctrl.isDisposed(), true);
});

test("LTC area light LUTs, Jimenez Separable SSS kernel/passes, and Marschner hair BSDF/ribbons", () => {
  const { ctx, device, calls } = loadWave2Context();
  const hs = ctx.__gosx_scene3d_hair_sss_wgpu_api;

  // 1. LTC 64x64x2 LUT validation
  const luts = hs.generateLTCLUTData(64);
  assert.equal(luts.size, 64);
  assert.equal(luts.ltc1Float.length, 64 * 64 * 4);
  assert.equal(luts.combinedHalf.length, 64 * 64 * 4 * 2);
  for (let i = 0; i < luts.ltc1Float.length; i += 4) {
    assert.ok(Number.isFinite(luts.ltc1Float[i]) && luts.ltc1Float[i] >= 1.0);
    assert.ok(Number.isFinite(luts.ltc1Float[i + 2]) && luts.ltc1Float[i + 2] >= 1.0);
    assert.ok(luts.ltc2Float[i] > 0 && luts.ltc2Float[i] <= 1.0);
    assert.ok(luts.ltc2Float[i + 1] >= 0 && luts.ltc2Float[i + 1] <= 1.0);
  }

  // 2. Separable SSS kernel conservation
  const kernel = hs.computeSeparableSSSKernel(11, [0.48, 0.41, 0.28], [1.0, 0.37, 0.3]);
  let sumR = 0, sumG = 0, sumB = 0;
  for (let i = 0; i < 11; i++) {
    sumR += kernel[i * 4 + 0];
    sumG += kernel[i * 4 + 1];
    sumB += kernel[i * 4 + 2];
  }
  assert.ok(Math.abs(sumR - 1.0) < 1e-4, `SSS R sum=${sumR}`);
  assert.ok(Math.abs(sumG - 1.0) < 1e-4, `SSS G sum=${sumG}`);
  assert.ok(Math.abs(sumB - 1.0) < 1e-4, `SSS B sum=${sumB}`);

  // 3. Melanin absorption & ribbon geometry
  const blonde = hs.hairMelaninToAbsorption(0.15, 0.2);
  const dark = hs.hairMelaninToAbsorption(0.85, 0.2);
  assert.ok(dark[0] > blonde[0] && dark[1] > blonde[1] && dark[2] > blonde[2]);
  const ribbon = hs.buildHairRibbonMesh([
    { points: [[0, 0, 0], [0, -0.5, 0.05], [0, -1.0, 0.1]] },
    { points: [[0.1, 0, 0], [0.1, -0.4, 0.02]] },
  ]);
  assert.equal(ribbon.vertexCount, 10);
  assert.equal(ribbon.indexCount, 18);

  // 4. Controller lifecycle (LTC texture upload + 2-pass SSS + hair pipeline)
  const ctrl = hs.createHairSSSController({ device });
  assert.equal(ctrl.prepare(320, 240, "rgba16float"), true);
  assert.ok(ctrl.ltcTextureView());
  assert.ok(ctrl.ltcSampler());
  assert.ok(ctrl.hairPipeline());
  assert.equal(calls.textureWrites.length, 1);

  const inCol = device.createTexture({ label: "in", size: { width: 320, height: 240 }, format: "rgba16float", usage: 4 }).createView();
  const depth = device.createTexture({ label: "dep", size: { width: 320, height: 240 }, format: "depth32float", usage: 4 }).createView();
  const norm = device.createTexture({ label: "norm", size: { width: 320, height: 240 }, format: "rgba16float", usage: 4 }).createView();
  const outCol = device.createTexture({ label: "out", size: { width: 320, height: 240 }, format: "rgba16float", usage: 8 }).createView();
  const enc = device.createCommandEncoder({ label: "sss" });
  assert.equal(ctrl.runSSS(enc, inCol, depth, norm, outCol, 320, 240), true);
  assert.equal(calls.computePasses.length, 2);
  assert.deepEqual(
    calls.computePasses.map((p) => p.label),
    ["gosx-hair-sss-sss-horiz", "gosx-hair-sss-sss-vert"]
  );
  assert.equal(ctrl.stats().sssPassesRun, 1);

  ctrl.dispose();
  assert.equal(ctrl.isDisposed(), true);
});

test("S3D-44 constant-time O(1) meshlet instance lookup, dispatch packing, partial upload, and bounds rejection", () => {
  type InstanceInput = {
    model: number[];
    boundsCenter: [number, number, number];
    boundsRadius: number;
    firstMeshlet: number;
    meshletCount: number;
    materialId: number;
    flags?: number;
  };
  type MaterialInput = {
    baseColor?: [number, number, number, number];
    roughness?: number;
    metallic?: number;
  };
  type MeshletInput = {
    boundsCenter: [number, number, number];
    boundsRadius: number;
    coneAxisI8: [number, number, number, number];
    vertexOffset: number;
    indexOffset: number;
    vertexCount: number;
    triangleCount: number;
    lodError: number;
    parentError: number;
    materialId: number;
    level: number;
  };
  type PackedInstancesMaterials = {
    data: Uint8Array;
    instanceVec4Offset: number;
    materialVec4Offset: number;
    dispatchVec4Offset: number;
    totalClusterDraws: number;
  };
  type SyncResult = {
    ok: boolean;
    reason?: string;
    geometryUploaded: boolean;
    instancesUploaded: boolean;
    materialsUploaded: boolean;
    bytesUploaded: number;
  };
  type UploadInput = {
    vertexPool: Uint8Array;
    indexPool: Uint32Array;
    meshlets: Uint8Array;
    meshletCount?: number;
    instances: InstanceInput[];
    materials: MaterialInput[];
  };
  type Host = {
    syncScene: (input: UploadInput) => SyncResult;
    counts: () => { instanceCount: number; totalClusterDraws: number; dispatchVec4Offset?: number };
    stats: () => Record<string, unknown>;
    dispose: () => void;
  };
  type GpuSceneApi = {
    WGSL_GPU_SCENE_CULL_CS: string;
    INST_MAT_HEADER_VEC4S?: number;
    packGPUMeshletDescs: (meshlets: MeshletInput[]) => Uint8Array;
    packInstancesMaterialsBuffer: (instances: InstanceInput[], materials: MaterialInput[]) => PackedInstancesMaterials;
    createGPUSceneHost: (resources: { device: unknown }) => Host;
  };

  const makeInstance = (meshletCount: number, translateX: number, firstMeshlet: number): InstanceInput => {
    const model: number[] = makeIdentityMat4();
    model[12] = translateX;
    return {
      model,
      boundsCenter: [translateX, 0, 0],
      boundsRadius: 1,
      firstMeshlet,
      meshletCount,
      materialId: 0,
      flags: 0,
    };
  };
  const asGpuSceneApi = (ctx: unknown): GpuSceneApi =>
    (ctx as { __gosx_scene3d_gpu_scene_wgpu_api: GpuSceneApi }).__gosx_scene3d_gpu_scene_wgpu_api;

  const { ctx, device, calls } = loadWave2Context();
  const gs: GpuSceneApi = asGpuSceneApi(ctx);

  // WGSL: cullClusters must use the O(1) dispatch table, with no instance-scanning loop before frustum culling.
  const wgsl: string = gs.WGSL_GPU_SCENE_CULL_CS;
  const cullStart: number = wgsl.indexOf("fn cullClusters");
  assert.ok(cullStart >= 0, "cullClusters entry point missing");
  const frustumStart: number = wgsl.indexOf("// Frustum cull", cullStart);
  assert.ok(frustumStart > cullStart, "frustum cull marker missing after cullClusters");
  const cullHead: string = wgsl.slice(cullStart, frustumStart);
  assert.doesNotMatch(cullHead, /for \(/, "cullClusters must not scan instances with a loop");
  assert.doesNotMatch(wgsl, /for \(var i = 0u; i < instCount/, "legacy linear instance scan must be gone");
  assert.match(cullHead, /let hdr1 = instancesMaterials\[1\];/);
  assert.match(cullHead, /let dispatchVec4Off = hdr1\.x;/);
  assert.match(cullHead, /let dispatchCount = hdr1\.y;/);
  assert.match(cullHead, /if \(clusterSlot >= dispatchCount\) \{ return; \}/);
  assert.match(cullHead, /instancesMaterials\[dispatchVec4Off \+ \(clusterSlot >> 2u\)\]\[clusterSlot & 3u\]/);
  assert.match(cullHead, /let instId = dispatchWord >> 14u;/);
  assert.match(cullHead, /let localMeshlet = dispatchWord & 0x3fffu;/);

  // Packing: 100 instances with varying meshlet counts (including zero) produce exact dispatch words.
  const packedInstances: InstanceInput[] = [];
  const meshletCounts: number[] = [];
  let firstMeshletCursor = 0;
  let expectedTotal = 0;
  for (let i = 0; i < 100; i++) {
    const meshletCount: number = i % 7;
    meshletCounts.push(meshletCount);
    packedInstances.push(makeInstance(meshletCount, i, firstMeshletCursor));
    firstMeshletCursor += meshletCount;
    expectedTotal += meshletCount;
  }
  const packedMaterials: MaterialInput[] = [
    { baseColor: [1, 0, 0, 1], roughness: 0.5, metallic: 0 },
    { baseColor: [0, 1, 0, 1], roughness: 0.25, metallic: 0.1 },
  ];
  const packed: PackedInstancesMaterials = gs.packInstancesMaterialsBuffer(packedInstances, packedMaterials);
  assert.equal(gs.INST_MAT_HEADER_VEC4S, 2);
  assert.equal(packed.instanceVec4Offset, 2);
  const expectedMaterialOffset: number = packed.instanceVec4Offset + packedInstances.length * 8;
  assert.equal(packed.materialVec4Offset, expectedMaterialOffset);
  assert.equal(packed.totalClusterDraws, expectedTotal);
  const expectedDispatchOffset: number = expectedMaterialOffset + packedMaterials.length * 4;
  assert.equal(packed.dispatchVec4Offset, expectedDispatchOffset);
  const expectedVec4s: number = expectedDispatchOffset + Math.ceil(expectedTotal / 4);
  assert.equal(packed.data.byteLength, Math.max(64, expectedVec4s * 16));
  const words: Uint32Array = new Uint32Array(packed.data.buffer, packed.data.byteOffset, packed.data.byteLength / 4);
  assert.equal(words[0], packedInstances.length);
  assert.equal(words[1], packedMaterials.length);
  assert.equal(words[2], packed.instanceVec4Offset);
  assert.equal(words[3], packed.materialVec4Offset);
  assert.equal(words[4], expectedDispatchOffset);
  assert.equal(words[5], expectedTotal);
  assert.equal(words[6], 0);
  assert.equal(words[7], 0);
  let expectedSlot = 0;
  for (let instId = 0; instId < packedInstances.length; instId++) {
    const meshletCountForInst: number = meshletCounts[instId]!;
    for (let localMeshlet = 0; localMeshlet < meshletCountForInst; localMeshlet++) {
      const expectedWord: number = ((instId << 14) | (localMeshlet & 0x3fff)) >>> 0;
      assert.equal(words[expectedDispatchOffset * 4 + expectedSlot], expectedWord, `dispatch slot ${expectedSlot} inst ${instId} local ${localMeshlet}`);
      expectedSlot++;
    }
  }
  assert.equal(expectedSlot, expectedTotal);
  assert.throws(
    (): PackedInstancesMaterials => gs.packInstancesMaterialsBuffer([makeInstance(0x4000, 0, 0)], packedMaterials),
    /GPU_MAX_MESHLETS_PER_INSTANCE \(0x3fff\)/
  );

  // Sync: initial upload, then transform-only (partial instances range, no geometry), then index-only (geometry re-upload).
  const baseMeshlet: MeshletInput = {
    boundsCenter: [0, 0, 0],
    boundsRadius: 1,
    coneAxisI8: [0, 0, 127, 20],
    vertexOffset: 0,
    indexOffset: 0,
    vertexCount: 3,
    triangleCount: 1,
    lodError: 0,
    parentError: 1000,
    materialId: 0,
    level: 0,
  };
  const meshletBytes: Uint8Array = gs.packGPUMeshletDescs([
    baseMeshlet,
    { ...baseMeshlet, indexOffset: 3 },
    { ...baseMeshlet, indexOffset: 6 },
  ]);
  const vertexPool: Uint8Array = new Uint8Array(3 * 32);
  const syncMaterials: MaterialInput[] = [{ baseColor: [0.8, 0.2, 0.1, 1], roughness: 0.35, metallic: 0.1 }];
  const initialInstances: InstanceInput[] = [makeInstance(2, 0, 0), makeInstance(1, 2, 2)];
  const ctrl: Host = gs.createGPUSceneHost({ device });
  const first: SyncResult = ctrl.syncScene({
    vertexPool,
    indexPool: new Uint32Array([0, 1, 2]),
    meshlets: meshletBytes,
    meshletCount: 3,
    instances: initialInstances,
    materials: syncMaterials,
  });
  assert.equal(first.ok, true);
  assert.equal(first.geometryUploaded, true);
  assert.equal(first.instancesUploaded, true);
  assert.equal(first.materialsUploaded, true);
  assert.equal(ctrl.counts().totalClusterDraws, 3);
  assert.equal(ctrl.counts().dispatchVec4Offset, 2 + 2 * 8 + 1 * 4);
  assert.equal(ctrl.stats().dispatchVec4Offset, 2 + 2 * 8 + 1 * 4);

  const writesBeforeTransform: number = calls.bufferWrites.length;
  const transformedInstances: InstanceInput[] = [makeInstance(2, 5, 0), makeInstance(1, 7, 2)];
  const transformOnly: SyncResult = ctrl.syncScene({
    vertexPool,
    indexPool: new Uint32Array([0, 1, 2]),
    meshlets: meshletBytes,
    meshletCount: 3,
    instances: transformedInstances,
    materials: syncMaterials,
  });
  assert.equal(transformOnly.ok, true);
  assert.equal(transformOnly.geometryUploaded, false);
  assert.equal(transformOnly.instancesUploaded, true);
  assert.equal(transformOnly.materialsUploaded, false);
  const transformLabels: string[] = calls.bufferWrites.slice(writesBeforeTransform).map((write): string => String(write.label));
  assert.deepEqual(transformLabels, ["gosx-gpusecene-instances-materials"], "transform-only update writes only the instances range");
  const transformWrite = calls.bufferWrites[writesBeforeTransform];
  assert.equal(transformWrite.offset, 2 * 16);
  assert.equal(transformWrite.byteLength, initialInstances.length * 8 * 16);

  const indexOnly: SyncResult = ctrl.syncScene({
    vertexPool,
    indexPool: new Uint32Array([0, 2, 1]),
    meshlets: meshletBytes,
    meshletCount: 3,
    instances: transformedInstances,
    materials: syncMaterials,
  });
  assert.equal(indexOnly.ok, true);
  assert.equal(indexOnly.geometryUploaded, true, "changed indexPool content must re-upload geometry");
  assert.equal(indexOnly.instancesUploaded, false);
  assert.equal(indexOnly.materialsUploaded, false);
  ctrl.dispose();

  // Bounds: oversized meshletCount and instance count fail cleanly before any GPU buffer allocation.
  const oversized = loadWave2Context();
  const oversizedGs: GpuSceneApi = asGpuSceneApi(oversized.ctx);
  const oversizedCtrl: Host = oversizedGs.createGPUSceneHost({ device: oversized.device });
  const buffersBefore: number = oversized.calls.buffers.length;
  const writesBefore: number = oversized.calls.bufferWrites.length;
  const rejectedMeshlets: SyncResult = oversizedCtrl.syncScene({
    vertexPool,
    indexPool: new Uint32Array([0, 1, 2]),
    meshlets: meshletBytes,
    meshletCount: 3,
    instances: [makeInstance(0x4000, 0, 0)],
    materials: syncMaterials,
  });
  assert.equal(rejectedMeshlets.ok, false);
  assert.match(rejectedMeshlets.reason ?? "", /GPU_MAX_MESHLETS_PER_INSTANCE|0x3fff/);
  assert.equal(rejectedMeshlets.geometryUploaded, false);
  assert.equal(rejectedMeshlets.instancesUploaded, false);
  assert.equal(rejectedMeshlets.materialsUploaded, false);
  const manyInstances: InstanceInput[] = [];
  manyInstances.length = 0x40000;
  manyInstances.fill(makeInstance(1, 0, 0));
  const rejectedCount: SyncResult = oversizedCtrl.syncScene({
    vertexPool,
    indexPool: new Uint32Array([0, 1, 2]),
    meshlets: meshletBytes,
    meshletCount: 3,
    instances: manyInstances,
    materials: syncMaterials,
  });
  assert.equal(rejectedCount.ok, false);
  assert.match(rejectedCount.reason ?? "", /GPU_MAX_INSTANCES|0x3ffff/);
  assert.equal(oversized.calls.buffers.length, buffersBefore, "oversized input must fail before GPU allocation");
  assert.equal(oversized.calls.bufferWrites.length, writesBefore, "oversized input must fail before any buffer writes");
  assert.equal(oversizedCtrl.counts().instanceCount, 0);
  oversizedCtrl.dispose();
});

test('VSM page-table packing scales with light count and includes requested pages', () => {
  const alloc = loadWave2Context().ctx.__gosx_scene3d_vsm_wgpu_api.createVSMPageAllocator(512, 8);

  for (const k of [1, 4, 16, 1]) {
    const packed = alloc.packPageTable(k);
    assert.equal(packed.byteLength, k * 8 * 8 * 4 * 4);
    assert.equal(alloc.packPageTable(k), packed);
  }

  alloc.requestPage(3, 0, 1, 1, 1);
  assert.notEqual(alloc.packPageTable(4)[3 * 4 * 64 + 9], 0);
  for (const [request, count] of [[-1, 0], [NaN, 0], [3.75, 3], [17, 16], [Infinity, 16]] as const) {
    assert.equal(alloc.packPageTable(request).length, count * 8 * 8 * 4);
  }
});

test('VSM AABB invalidation conservatively handles a w crossing', () => {
  const alloc = loadWave2Context().ctx.__gosx_scene3d_vsm_wgpu_api.createVSMPageAllocator(512, 8);
  alloc.markClean([alloc.requestPage(0, 0, 7, 7, 1).slot.physIndex], true);

  const m = makeIdentityMat4();
  m[11] = 1;
  m[15] = 0;
  const lights = [{ lightId: 0, mipLevel: 0, viewProj: m }];

  assert.equal(
    alloc.invalidateAABB({ min: [-0.1, -0.1, -2], max: [0.1, 0.1, -1] }, lights),
    0,
  );
  assert.equal(
    alloc.invalidateAABB({ min: [-0.1, -0.1, -1], max: [0.1, 0.1, 1] }, lights),
    1,
  );
});

test("compact visibility pulls shared indices and issues one draw per phase on baseline WebGPU", () => {
  for (const features of [[], ["primitive-index", "indirect-first-instance"]]) {
    const { ctx, device, calls } = loadWave2Context({ features });
    const vb = ctx.__gosx_scene3d_visbuffer_wgpu_api;
    const gs = ctx.__gosx_scene3d_gpu_scene_wgpu_api;
    const shader = vb.wgpuVisBufferRasterWGSL(false, true);
    assert.match(shader, /vid = indexPool\[first \+ corner\]/);
    assert.match(shader, /out\.triangle = corner \/ 3u/);
    assert.doesNotMatch(shader, /primitive_index|@builtin\(instance_index\)/);
    const ctrl = vb.createVisBufferController({ device });
    const cluster = {
      boundsCenter: [0, 0, 0], boundsRadius: 1, coneAxisI8: [0, 0, 0, 127],
      vertexOffset: 0, indexOffset: 0, vertexCount: 4, triangleCount: 2,
      lodError: 0, parentError: 1000, materialId: 0, level: 0,
    };
    const meshletCount = features.length ? 1024 : 1;
    assert.equal(ctrl.uploadScene({
      vertexPool: gs.packGPUVertexPool([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]),
      indexPool: new Uint32Array([0, 1, 2, 0, 2, 3]),
      meshlets: Array(meshletCount).fill(cluster),
      instances: [{ model: makeIdentityMat4(), boundsCenter: [0, 0, 0], boundsRadius: 1,
        firstMeshlet: 0, meshletCount, materialId: 0 }],
      materials: [{}],
    }), true);
    const encoder = device.createCommandEncoder({});
    assert.ok(ctrl.render(encoder, { width: 64, height: 64, viewProj: makeIdentityMat4(),
      eye: [0, 0, 2], lodErrorPixels: 1.5 }));
    assert.equal(ctrl.stats().compactRaster, true);
    assert.deepEqual(calls.draws.map((d) => [d.type, d.offset]), [["drawIndirect", 16], ["drawIndirect", 32]]);
    ctrl.dispose();
  }
});
