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

interface MockTextureDescriptor extends GPUTextureDescriptor { size: number[] }
interface RenderPassTargets extends GPUObjectDescriptorBase {
  colorAttachments: { view: unknown; loadOp: string }[];
  depthStencilAttachment?: { view: unknown; depthLoadOp: string };
}
interface RecordedRenderPass { label?: string; passDesc: RenderPassTargets; draws: number; ended: boolean }
interface RecordedComputePass {
  label?: string; hasTimestampWrites: boolean; passDesc: GPUComputePassDescriptor; dispatches: number[][]; ended: boolean;
}
interface MockCalls {
  pipelines: object[]; renderPasses: RecordedRenderPass[]; computePasses: RecordedComputePass[];
  bufferWrites: { bufId: number; offset: number; byteLength: number }[];
  textures: { desc: MockTextureDescriptor }[]; buffers: object[]; destroyed: object[];
  copies: { src: GPUTexelCopyTextureInfo; dst: GPUTexelCopyTextureInfo; size: GPUExtent3D }[];
  draws: { type: string; count: number }[];
}

function makeMockWebGPUDevice() {
  const calls: MockCalls = {
    pipelines: [],
    renderPasses: [],
    computePasses: [],
    bufferWrites: [],
    textures: [],
    buffers: [],
    destroyed: [],
    copies: [],
    draws: [],
  };
  let nextId = 1;
  const device = checkGPUBindings({
    limits: { maxTextureDimension2D: 4096, maxTextureDimension3D: 2048 },
    queue: {
      writeBuffer(buf: { id: number }, offset: number, data: ArrayBufferView) {
        calls.bufferWrites.push({ bufId: buf.id, offset, byteLength: data.byteLength });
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
    createTexture(desc: MockTextureDescriptor) {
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
        beginRenderPass(passDesc: RenderPassTargets) {
          const rec = { label: passDesc.label, passDesc, draws: 0, ended: false };
          calls.renderPasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            draw(count: number) { rec.draws++; calls.draws.push({ type: "draw", count }); },
            end() { rec.ended = true; },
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
            dispatchWorkgroups(x: number, y: number, z: number) { rec.dispatches.push([x, y, z]); },
            end() { rec.ended = true; },
          };
        },
        copyTextureToTexture(src: GPUTexelCopyTextureInfo, dst: GPUTexelCopyTextureInfo, size: GPUExtent3D) {
          calls.copies.push({ src, dst, size });
        },
      };
    },
  });
  return { device, calls };
}

function loadWaveCContext() {
  const { device, calls } = makeMockWebGPUDevice();
  const ctx: Context = {
    window: {},
    globalThis: null,
    console,
    Math,
    Float32Array,
    Int32Array,
    Int8Array,
    Uint32Array,
    Uint8Array,
    ArrayBuffer,
    Map,
    Set,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    Error,
    GPUBufferUsage: { UNIFORM: 0x40, COPY_DST: 0x8, COPY_SRC: 0x4, VERTEX: 0x20, STORAGE: 0x80 },
    GPUTextureUsage: { COPY_SRC: 0x1, COPY_DST: 0x2, TEXTURE_BINDING: 0x4, STORAGE_BINDING: 0x8, RENDER_ATTACHMENT: 0x10 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(transpile("client/runtime/scene3d/rendergraph-wgpu.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/volumetrics-wgpu.ts"), ctx);
  return { ctx, device, calls };
}

test("1. RenderGraph DAG compiles topological order, prunes dead passes, detects cycles & pools AliasedSlots", () => {
  const { ctx, device, calls } = loadWaveCContext();
  const api = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;
  assert.ok(api, "missing __gosx_scene3d_rendergraph_wgpu_api");

  const plan = api.compile({
    targets: [
      { name: "depth", kind: "depth", format: "depth32float", scale: 1.0 },
      { name: "hdr-a", format: "rgba16float", scale: 0.5 },
      { name: "hdr-b", format: "rgba16float", scale: 0.5 },
      { name: "hdr-c", format: "rgba16float", scale: 0.5 },
      { name: "dead-tex", format: "rgba16float", scale: 0.5, usage: ["storage-binding", "texture-binding"] },
      { name: "backbuffer", format: "bgra8unorm", lifetime: "external", scale: 1.0 },
    ],
    passes: [
      { name: "composite", kind: "render", edges: [{ target: "hdr-c", access: "read" }, { target: "backbuffer", access: "write" }] },
      { name: "blur-v", kind: "render", edges: [{ target: "hdr-b", access: "read" }, { target: "hdr-c", access: "write" }] },
      { name: "dead-pass", kind: "compute", edges: [{ target: "depth", access: "read" }, { target: "dead-tex", access: "write" }] },
      { name: "blur-h", kind: "render", edges: [{ target: "hdr-a", access: "read" }, { target: "hdr-b", access: "write" }] },
      { name: "gbuffer", kind: "render", edges: [{ target: "depth", access: "write" }, { target: "hdr-a", access: "write" }] },
    ],
    outputs: ["backbuffer"],
  }, 1280, 720);

  assert.deepEqual(Array.from(plan.orderedPasses, (p: {pass: {name: string}}) => p.pass.name), ["gbuffer", "blur-h", "blur-v", "composite"]);
  assert.deepEqual(Array.from(plan.prunedPasses), ["dead-pass"]);
  assert.equal(api.validateAcyclicOrder(plan), true);

  const lifetimeByName = Object.fromEntries(plan.lifetimes.map((l: { name: string; aliasedSlot: number }) => [l.name, l]));
  assert.equal(lifetimeByName["hdr-a"].aliasedSlot, lifetimeByName["hdr-c"].aliasedSlot, "hdr-c should reuse hdr-a AliasedSlot");
  assert.notEqual(lifetimeByName["hdr-a"].aliasedSlot, lifetimeByName["hdr-b"].aliasedSlot, "overlapping hdr-b cannot share slot");
  assert.ok(plan.memorySavedBytes > 0, "aliased pooling should save GPU memory");

  assert.throws(() => {
    api.compile({
      targets: [
        { name: "x", format: "rgba16float", width: 64, height: 64, usage: ["storage-binding", "texture-binding"] },
        { name: "y", format: "rgba16float", width: 64, height: 64, usage: ["storage-binding", "texture-binding"] },
      ],
      passes: [
        { name: "p1", kind: "compute", edges: [{ target: "y", access: "read" }, { target: "x", access: "write" }] },
        { name: "p2", kind: "compute", edges: [{ target: "x", access: "read" }, { target: "y", access: "write" }] },
      ],
      outputs: ["y"],
    }, 64, 64);
  }, /cycle/);

  const exec = api.createExecutor(device, plan);
  const stats = exec.getSlotStats();
  // depth (1) + 2 aliased hdr slots = 3 GPU textures instead of 4 unaliased transient textures.
  assert.equal(stats.slotCount, 3);
  assert.equal(calls.textures.length, 3);
  assert.equal(exec.getTexture("hdr-a").id, exec.getTexture("hdr-c").id);

  exec.resize(1920, 1080);
  assert.equal(calls.destroyed.length, 3, "resize must destroy prior textures");
  assert.equal(calls.textures.length, 6, "resize allocates updated dimensions");

  exec.dispose();
  assert.equal(exec.isDisposed(), true);
  assert.equal(calls.destroyed.length, 6, "dispose destroys all owned textures");
});

test("RenderGraph orders ready ties, prunes dead branches, and tracks shared-resource lifetimes", () => {
  const { ctx, device } = loadWaveCContext();
  const api = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;
  const spec = {
    targets: [
      { name: "shared", kind: "storage", format: "rgba16float", width: 64, height: 64 },
      { name: "branch-a", kind: "storage", format: "rgba16float", width: 64, height: 64 },
      { name: "branch-b", kind: "storage", format: "rgba16float", width: 64, height: 64 },
      { name: "result", format: "rgba16float", lifetime: "external", width: 64, height: 64 },
      { name: "dead", kind: "storage", format: "rgba16float", width: 64, height: 64 },
      { name: "reuse-a", kind: "storage", format: "rgba32float", width: 32, height: 32 },
      { name: "reuse-b", kind: "storage", format: "rgba32float", width: 32, height: 32 },
    ],
    passes: [
      { name: "branch-b", kind: "compute", edges: [{ target: "shared", access: "read" }, { target: "branch-b", access: "write" }] },
      { name: "reuse-second", kind: "compute", sideEffect: true, dependsOn: ["reuse-first"], edges: [{ target: "reuse-b", access: "write" }] },
      { name: "dead-branch", kind: "compute", edges: [{ target: "dead", access: "write" }] },
      { name: "shared-source", kind: "compute", edges: [{ target: "shared", access: "write" }] },
      { name: "branch-a", kind: "compute", edges: [{ target: "shared", access: "read" }, { target: "branch-a", access: "write" }] },
      { name: "join", kind: "compute", edges: [{ target: "branch-a", access: "read" }, { target: "branch-b", access: "read" }, { target: "result", access: "write" }] },
      { name: "reuse-first", kind: "compute", sideEffect: true, edges: [{ target: "reuse-a", access: "write" }] },
    ],
    outputs: ["result"],
  };
  const plan = api.compile(spec, 64, 64);
  const order = Array.from(plan.orderedPasses, (p: {pass: {name: string}}) => p.pass.name);
  const position = Object.fromEntries(order.map((name, index) => [name, index]));

  assert.deepEqual(Array.from(plan.prunedPasses), ["dead-branch"]);
  assert.ok(position["shared-source"] < position["branch-b"]);
  assert.ok(position["shared-source"] < position["branch-a"]);
  assert.ok(position["branch-b"] < position["join"]);
  assert.ok(position["branch-a"] < position["join"]);
  assert.ok(position["branch-b"] < position["branch-a"], "equally-ready fanout readers retain their declared tie order");

  const lifetimeByName = Object.fromEntries(plan.lifetimes.map((l: {name: string}) => [l.name, l]));
  assert.deepEqual([lifetimeByName.shared.firstPass, lifetimeByName.shared.lastPass], [
    position["shared-source"], Math.max(position["branch-a"], position["branch-b"]),
  ]);
  assert.deepEqual([lifetimeByName["branch-a"].firstPass, lifetimeByName["branch-a"].lastPass], [position["branch-a"], position.join]);
  assert.deepEqual([lifetimeByName["branch-b"].firstPass, lifetimeByName["branch-b"].lastPass], [position["branch-b"], position.join]);
  assert.notEqual(lifetimeByName.shared.aliasedSlot, lifetimeByName["branch-a"].aliasedSlot);
  assert.notEqual(lifetimeByName["branch-a"].aliasedSlot, lifetimeByName["branch-b"].aliasedSlot);
  assert.equal(lifetimeByName["reuse-a"].aliasedSlot, lifetimeByName["reuse-b"].aliasedSlot);
  assert.ok(lifetimeByName["reuse-a"].lastPass < lifetimeByName["reuse-b"].firstPass);
  const exec = api.createExecutor(device, plan);
  assert.equal(exec.getTexture("reuse-a").id, exec.getTexture("reuse-b").id);
  exec.dispose();

  const cycleTargets = [
    { name: "cycle-x", kind: "storage", format: "rgba16float", width: 64, height: 64 },
    { name: "cycle-y", kind: "storage", format: "rgba16float", width: 64, height: 64 },
  ];
  const cyclePasses = [
    { name: "dead-cycle-a", kind: "compute", edges: [{ target: "cycle-y", access: "read" }, { target: "cycle-x", access: "write" }] },
    { name: "dead-cycle-b", kind: "compute", edges: [{ target: "cycle-x", access: "read" }, { target: "cycle-y", access: "write" }] },
  ];
  assert.throws(() => api.compile({ ...spec, targets: [...spec.targets, ...cycleTargets], passes: [...spec.passes, ...cyclePasses] }, 64, 64), /cycle/,
    "a disconnected cycle must fail even when all of its passes would be pruned");
});

function renderDescriptor(record: RecordedRenderPass) {
  return record.passDesc;
}

test("2. RenderGraph executor runs render & compute passes and strips compute timestampWrites under host.inlineTiming", () => {
  const { ctx, device, calls } = loadWaveCContext();
  const api = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;

  const plan = api.compile({
    targets: [
      { name: "work", kind: "storage", format: "rgba16float", width: 128, height: 128 },
      { name: "out", format: "rgba16float", lifetime: "external", width: 128, height: 128 },
    ],
    passes: [
      {
        name: "compute-prep",
        kind: "compute",
        timestampWrites: { querySet: "qs", beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
        edges: [{ target: "work", access: "write" }],
      },
      {
        name: "draw-out",
        kind: "render",
        edges: [{ target: "work", access: "read" }, { target: "out", access: "write" }],
      },
    ],
    outputs: ["out"],
  }, 128, 128);

  const exec = api.createExecutor(device, plan);
  const outView = { external: true };
  exec.setExternal("out", { view: outView });

  const enc1 = device.createCommandEncoder({ label: "inline-timing-on" });
  const rep1 = exec.execute(enc1, {
    host: { inlineTiming: true },
    handlers: {
      "compute-prep": ({ passEncoder }: { passEncoder: GPUComputePassEncoder }) => { passEncoder.dispatchWorkgroups(16, 16, 1); },
      "draw-out": ({ passEncoder }: { passEncoder: GPURenderPassEncoder }) => { passEncoder.draw(3); },
    },
  });
  assert.deepEqual(Array.from(rep1.executedPasses), ["compute-prep", "draw-out"]);
  assert.equal(calls.computePasses.length, 1);
  assert.equal(calls.computePasses[0].hasTimestampWrites, false, "compute pass MUST NEVER attach timestampWrites when host.inlineTiming is active");
  assert.equal(calls.computePasses[0].ended, true);
  assert.equal(calls.renderPasses.length, 1);
  assert.equal(calls.renderPasses[0].ended, true);

  const enc2 = device.createCommandEncoder({ label: "inline-timing-off" });
  assert.equal(renderDescriptor(calls.renderPasses[0]).colorAttachments[0].view, outView);
  const frameView = {};
  exec.execute(enc2, { host: { inlineTiming: false }, external: { out: { view: frameView } } });
  assert.equal(renderDescriptor(calls.renderPasses[1]).colorAttachments[0].view, frameView);
  assert.equal(exec.getView("out"), outView);
  assert.equal(calls.computePasses[1].hasTimestampWrites, true, "compute pass preserves timestampWrites when inlineTiming is inactive");
  exec.dispose();
});

for (const kind of ["color", "depth"]) {
  for (const route of ["explicit render", "precompiled", "direct executor"]) {
    test("RenderGraph loads a render-attachment-only " + kind + " target via " + route, () => {
      const { ctx, device, calls } = loadWaveCContext();
      const api = Reflect.get(ctx.window, "__gosx_scene3d_rendergraph_wgpu_api");
      const target = { name: "out", kind, format: kind === "depth" ? "depth24plus" : "rgba16float",
        lifetime: "external", usage: ["render-attachment"] };
      const edge = { target: "out", access: "readwrite", loadOp: "load" };
      const spec = { targets: [target], passes: [{ name: "overlay", kind: "render", edges: [edge] }], outputs: ["out"] };
      const plan = api.compile(spec, 64, 64);
      if (route !== "explicit render") delete plan.orderedPasses[0].pass.kind;
      const exec = api.createExecutor(device, route === "precompiled" ? api.compile(plan) : plan);
      assert.equal(api.validateAcyclicOrder(plan), true);
      const view = {};
      exec.setExternal("out", { view, texture: { usage: ctx.GPUTextureUsage.RENDER_ATTACHMENT } });
      exec.execute(device.createCommandEncoder({}));
      const desc = renderDescriptor(calls.renderPasses[0]);
      const attachment = kind === "depth" ? desc.depthStencilAttachment! : desc.colorAttachments[0];
      assert.equal(attachment.view, view);
      assert.equal("depthLoadOp" in attachment ? attachment.depthLoadOp : attachment.loadOp, "load");
      exec.dispose();
      edge.access = "read";
      assert.throws(() => api.compile(spec, 64, 64), /texture-binding/);
    });
  }
}

test("3. 3D Froxel Volumetrics WGSL shaders, 3D volume pipeline, temporal ping-pong & inlineTiming guard", () => {
  const { ctx, device, calls } = loadWaveCContext();
  const volApi = ctx.window.__gosx_scene3d_volumetrics_wgpu_api;
  assert.ok(volApi, "missing __gosx_scene3d_volumetrics_wgpu_api");

  assert.match(volApi.WGSL_FROXEL_INJECT_COMPUTE, /froxelHeightDensity/);
  assert.match(volApi.WGSL_FROXEL_INJECT_COMPUTE, /froxelHenyeyGreenstein/);
  assert.match(volApi.WGSL_FROXEL_TEMPORAL_COMPUTE, /prevViewProj/);
  assert.match(volApi.WGSL_FROXEL_RAYMARCH_COMPUTE, /exp\(-sigma \* dz\)/);
  assert.match(volApi.WGSL_FROXEL_COMPOSITE_FRAGMENT, /froxelSliceFromViewZ/);

  const vol = volApi.createVolumetrics(() => ({ device }), {
    host: { inlineTiming: true },
    config: {
      gridWidth: 64,
      gridHeight: 36,
      gridDepth: 32,
      baseDensity: 0.02,
      heightFalloff: 0.1,
      anisotropy: 0.65,
      lights: [{ kind: "point", position: [0, 4, 0], color: [1, 0.8, 0.5], intensity: 4.0, range: 18 }],
    },
  });

  vol.prepare("rgba16float");
  assert.deepEqual(Array.from(vol.gridSize()), [64, 36, 32]);
  // Expect 4 3D textures: raw, integrated, history-0, history-1 (ping-pong direct write).
  const vol3dTextures = calls.textures.filter((t) => t.desc.dimension === "3d" && t.desc.format === "rgba16float");
  assert.equal(vol3dTextures.length, 4);
  assert.deepEqual(Array.from(vol3dTextures[0].desc.size), [64, 36, 32]);

  const enc = device.createCommandEncoder({ label: "vol-frame" });
  const histBefore = vol.historyView();
  const ok = vol.update(enc, {
    cameraPos: [0, 2, 10],
    timestampWrites: {
      inject: { querySet: "q", beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      temporal: { querySet: "q", beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
      raymarch: { querySet: "q", beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 },
    },
  });
  assert.equal(ok, true);
  assert.equal(calls.computePasses.length, 4);
  for (const cp of calls.computePasses) {
    assert.equal(cp.hasTimestampWrites, false, `compute pass ${cp.label} must not attach timestampWrites when host.inlineTiming is active`);
    assert.equal(cp.ended, true);
  }
  assert.deepEqual(Array.from(calls.computePasses[1].dispatches[0]), [16, 9, 8]);
  assert.deepEqual(Array.from(calls.computePasses[2].dispatches[0]), [16, 9, 8]);
  assert.deepEqual(Array.from(calls.computePasses[3].dispatches[0]), [8, 5, 1]);
  assert.equal(calls.copies.length, 0, "temporal pass writes history ping-pong directly without 3D copy");
  assert.notEqual(vol.historyView(), histBefore, "history ping-pong index advances each frame");

  const compOk = vol.composite(enc, { id: "color" }, { id: "depth" }, { id: "out" }, { outputFormat: "rgba16float" });
  assert.equal(compOk, true);
  assert.equal(calls.renderPasses.length, 1);
  assert.equal(calls.draws[0].count, 3);

  vol.dispose();
  assert.equal(vol.isDisposed(), true);
  assert.equal(calls.destroyed.length, 11, "4 3D textures + 2 fallback textures + 2 cloud-shadow textures + 3 GPU buffers destroyed on dispose");
});

test("4. Volumetric froxel RenderGraph aliases froxel-raw and froxel-integrated across non-overlapping lifetimes", () => {
  const { ctx } = loadWaveCContext();
  const rgApi = ctx.window.__gosx_scene3d_rendergraph_wgpu_api;

  const plan = rgApi.compile({
    targets: [
      { name: "froxel-raw", kind: "volume3d", format: "rgba16float", dimension: "3d", width: 160, height: 90, depthOrArrayLayers: 64 },
      { name: "froxel-history", kind: "volume3d", format: "rgba16float", dimension: "3d", lifetime: "persistent", width: 160, height: 90, depthOrArrayLayers: 64 },
      { name: "froxel-accum", kind: "volume3d", format: "rgba16float", dimension: "3d", width: 160, height: 90, depthOrArrayLayers: 64 },
      { name: "froxel-integrated", kind: "volume3d", format: "rgba16float", dimension: "3d", width: 160, height: 90, depthOrArrayLayers: 64 },
      { name: "scene-lit", format: "rgba16float", lifetime: "external", scale: 1.0 },
    ],
    passes: [
      { name: "volumetrics-inject", kind: "compute", edges: [{ target: "froxel-raw", access: "write" }] },
      { name: "volumetrics-temporal", kind: "compute", edges: [{ target: "froxel-raw", access: "read" }, { target: "froxel-history", access: "readwrite" }, { target: "froxel-accum", access: "write" }] },
      { name: "volumetrics-raymarch", kind: "compute", edges: [{ target: "froxel-accum", access: "read" }, { target: "froxel-integrated", access: "write" }] },
      { name: "volumetrics-composite", kind: "render", edges: [{ target: "froxel-integrated", access: "read" }, { target: "scene-lit", access: "write" }] },
    ],
    outputs: ["scene-lit"],
  }, 1280, 720);

  const lt = Object.fromEntries(plan.lifetimes.map((l: { name: string; aliasedSlot: number }) => [l.name, l]));
  assert.equal(lt["froxel-raw"].aliasedSlot, lt["froxel-integrated"].aliasedSlot);
  assert.notEqual(lt["froxel-accum"].aliasedSlot, lt["froxel-raw"].aliasedSlot);
  assert.equal(lt["froxel-history"].aliasedSlot, -1);
  assert.equal(plan.aliasedSlots.length, 2);
  assert.ok(plan.memorySavedBytes > 0);
});

test("5. Volumetric cascade splits use practical shadow data, explicit overrides, and linear fallback", () => {
  const { ctx, device } = loadWaveCContext();
  const volApi = ctx.window.__gosx_scene3d_volumetrics_wgpu_api;
  const vol = volApi.createVolumetrics(() => ({ device }), {
    config: { gridWidth: 8, gridHeight: 8, gridDepth: 8, near: 10, far: 100 },
  });
  const extraWrites: number[][] = [];
  const originalWrite = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (buffer, offset, data) => {
    if (offset === 64 * 48) extraWrites.push(Array.from(new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4)));
    originalWrite(buffer, offset, data);
  };
  const slot = new Float32Array(100);
  slot.set([20, 60, 100], 64);
  slot[68] = 3;

  vol.update(device.createCommandEncoder({}), { shadowView: {}, shadowSlotData: slot, cascadeSplits: [12, 35, 90] });
  vol.update(device.createCommandEncoder({}), { shadowView: {}, shadowSlotData: slot });
  vol.update(device.createCommandEncoder({}), { shadowView: {}, shadowSlotData: slot, cascadeSplits: [12, Number.NaN, 90] });

  const readSplits = (write: number[]) => write.slice(88, 92);
  assert.deepEqual(readSplits(extraWrites[0]), [12, 35, 90, 0], "explicit practical cascade splits override packed splits");
  assert.deepEqual(readSplits(extraWrites[1]), [20, 60, 100, 0], "omitted override preserves practical splits packed by the renderer");
  assert.deepEqual(readSplits(extraWrites[2]), [40, 70, 100, 0], "invalid splits fall back to linear view-depth intervals");
  vol.dispose();
});
test("6. Volumetrics clamps NaN/Inf/zero-vector/w=0 inputs on CPU and WGSL shaders", () => {
  const { ctx, device } = loadWaveCContext();
  const volApi = ctx.window.__gosx_scene3d_volumetrics_wgpu_api;
  assert.ok(!/sign\((farClip|nearClip|wp)\.w\)/.test(volApi.WGSL_FROXEL_INJECT_COMPUTE));
  assert.ok(!/sign\((farClip|nearClip|wp)\.w\)/.test(volApi.WGSL_FROXEL_COMPOSITE_FRAGMENT));
  assert.match(volApi.WGSL_FROXEL_INJECT_COMPUTE, /inScatter == inScatter/);
  assert.match(volApi.WGSL_FROXEL_TEMPORAL_COMPUTE, /currRaw == currRaw/);
  assert.match(volApi.WGSL_FROXEL_RAYMARCH_COMPUTE, /sampleVal\.rgb == sampleVal\.rgb/);
  assert.match(volApi.WGSL_FROXEL_COMPOSITE_FRAGMENT, /fog\.rgb == fog\.rgb/);

  const writes: number[][] = [];
  const origWrite = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (buf, off, data) => {
    writes.push(Array.from(new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4)));
    return origWrite(buf, off, data);
  };

  const vol = volApi.createVolumetrics(() => ({ device }), {
    config: {
      gridWidth: 32,
      gridHeight: 16,
      gridDepth: 16,
      baseDensity: Number.NaN,
      heightFalloff: Number.POSITIVE_INFINITY,
      anisotropy: Number.NEGATIVE_INFINITY,
      albedo: [Number.NaN, -1, Number.POSITIVE_INFINITY],
      ambientColor: [-5, Number.NaN, 200],
      ambientIntensity: Number.NaN,
      sunColor: [Number.POSITIVE_INFINITY, -0.5, Number.NaN],
      sunDirection: [0, 0, 0],
      sunIntensity: Number.POSITIVE_INFINITY,
      lights: [{
        kind: "spot",
        position: [Number.NaN, Number.POSITIVE_INFINITY, -20],
        direction: [Number.NaN, 0, 0],
        color: [-2, Number.NaN, Number.POSITIVE_INFINITY],
        intensity: Number.NaN,
        range: Number.NEGATIVE_INFINITY,
        spotAngle: Number.NaN,
      }],
    },
  });
  const enc = device.createCommandEncoder({ label: "clamp-frame" });
  const badMat = new Float32Array(16).fill(Number.NaN);
  badMat[15] = Number.POSITIVE_INFINITY;
  const ok = vol.update(enc, {
    invViewProj: badMat,
    prevViewProj: badMat,
    cameraPos: [Number.NaN, Number.NEGATIVE_INFINITY, 5],
  });
  assert.equal(ok, true);
  assert.equal(writes.length, 2);
  for (const arr of writes) {
    assert.ok(arr.every(Number.isFinite), "all volumetric uniform & light floats must be finite");
  }
  const params = writes[0];
  assert.ok(Math.hypot(params[36], params[37], params[38]) > 0.99, "sun direction falls back to unit vector");
  assert.ok(params[40] >= 0 && params[41] >= 0 && params[42] >= 0, "sunColor non-negative");
  assert.ok(params[60] >= 0 && params[61] >= 0 && params[62] >= 0, "albedo non-negative");
  const lights = writes[1];
  assert.ok(lights[4] >= 0 && lights[5] >= 0 && lights[6] >= 0 && lights[7] >= 0, "light color & intensity non-negative");
  assert.ok(Math.hypot(lights[8], lights[9], lights[10]) > 0.99, "light direction falls back to unit vector");
  vol.dispose();
});
