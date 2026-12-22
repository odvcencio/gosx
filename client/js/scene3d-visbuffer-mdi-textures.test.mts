import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ROOT = path.join(__dirname, "../..");

function loadTypeScript() {
  const localPath = path.join(ROOT, "client/runtime/node_modules/typescript");
  if (fs.existsSync(localPath)) return require(localPath);
  const fallback = "/home/draco/work/gosx/client/runtime/node_modules/typescript";
  if (fs.existsSync(fallback)) return require(fallback);
  return require("typescript");
}

const ts = loadTypeScript();

function transpile(relPath: string): string {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function makeIdentityMat4(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function assertBalancedBraces(src: string, label: string): void {
  let depth = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    assert.ok(depth >= 0, `${label}: unbalanced closing brace at ${i}`);
  }
  assert.equal(depth, 0, `${label}: unclosed brace count=${depth}`);
}

function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

function findNaga(): string | null {
  const candidates = [
    path.join(os.homedir(), ".cargo/bin/naga"),
    "/usr/local/bin/naga",
    "/usr/bin/naga",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function makeMockDevice(opts: {
  features?: string[];
  hasMultiDrawMethod?: boolean;
  maxStorageBuffersPerShaderStage?: number;
  maxStorageBuffersInVertexStage?: number;
} = {}) {
  const calls = {
    shaderModules: [] as Array<{ id: number; desc: any }>,
    bindGroupLayouts: [] as Array<{ id: number; desc: any }>,
    bindGroups: [] as Array<{ id: number; desc: any }>,
    samplers: [] as Array<{ id: number; desc: any }>,
    buffers: [] as Array<{ id: number; size: number; desc: any; destroy: () => void }>,
    textures: [] as Array<{ id: number; desc: any; createView: (v?: any) => any; destroy: () => void }>,
    pipelines: [] as Array<{ id: number; kind: string; desc: any }>,
    renderPasses: [] as Array<{ label: string; draws: any[]; ended: boolean }>,
    computePasses: [] as Array<{ label: string; ended: boolean }>,
    draws: [] as any[],
    destroyed: [] as any[],
  };
  let nextId = 1;
  const featureSet = new Set(
    opts.features ?? ["timestamp-query", "indirect-first-instance", "primitive-index"]
  );
  const exposeMDI = opts.hasMultiDrawMethod ?? featureSet.has("multi-draw-indirect");
  const device: any = checkGPUBindings({
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureDimension3D: 2048,
      maxStorageBuffersPerShaderStage: opts.maxStorageBuffersPerShaderStage ?? 8,
      maxStorageBuffersInVertexStage: opts.maxStorageBuffersInVertexStage ?? 4,
    },
    features: featureSet,
    queue: {
      writeBuffer() {},
      writeTexture() {},
    },
    createShaderModule(desc: any) {
      const m = { id: nextId++, desc };
      calls.shaderModules.push(m);
      return m;
    },
    createBindGroupLayout(desc: any) {
      const l = { id: nextId++, desc };
      calls.bindGroupLayouts.push(l);
      return l;
    },
    createPipelineLayout(desc: any) {
      return { id: nextId++, desc };
    },
    createBindGroup(desc: any) {
      const bg = { id: nextId++, desc };
      calls.bindGroups.push(bg);
      return bg;
    },
    createSampler(desc: any) {
      const s = { id: nextId++, desc };
      calls.samplers.push(s);
      return s;
    },
    createBuffer(desc: any) {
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
    createTexture(desc: any) {
      const t = {
        id: nextId++,
        desc,
        createView(v?: any) {
          return { id: nextId++, textureId: t.id, label: desc?.label, viewDesc: v || {} };
        },
        destroy() {
          calls.destroyed.push(this);
        },
      };
      calls.textures.push(t);
      return t;
    },
    createRenderPipeline(desc: any) {
      const p = { id: nextId++, kind: "render", desc };
      calls.pipelines.push(p);
      return p;
    },
    createComputePipeline(desc: any) {
      const p = { id: nextId++, kind: "compute", desc };
      calls.pipelines.push(p);
      return p;
    },
    createCommandEncoder() {
      return {
        beginRenderPass(passDesc: any) {
          const rec = { label: passDesc.label, draws: [] as any[], ended: false };
          calls.renderPasses.push(rec);
          const pass: any = {
            setPipeline() {},
            setBindGroup() {},
            setIndexBuffer() {},
            setVertexBuffer() {},
            draw(count: number) {
              const d = { type: "draw", count };
              rec.draws.push(d);
              calls.draws.push(d);
            },
            drawIndirect(buf: any, offset: number) {
              const d = { type: "drawIndirect", bufId: buf.id, offset };
              rec.draws.push(d);
              calls.draws.push(d);
            },
            drawIndexedIndirect(buf: any, offset: number) {
              const d = { type: "drawIndexedIndirect", bufId: buf.id, offset };
              rec.draws.push(d);
              calls.draws.push(d);
            },
            end() {
              rec.ended = true;
            },
          };
          if (exposeMDI) {
            pass.multiDrawIndexedIndirect = (
              buf: any,
              offset: number,
              maxDrawCount: number,
              countBuf?: any,
              countOffset?: number
            ) => {
              const d = {
                type: "multiDrawIndexedIndirect",
                bufId: buf.id,
                offset,
                maxDrawCount,
                countBufId: countBuf?.id,
                countOffset,
              };
              rec.draws.push(d);
              calls.draws.push(d);
            };
          }
          return pass;
        },
        beginComputePass(passDesc: any) {
          const rec = { label: passDesc.label, ended: false };
          calls.computePasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            dispatchWorkgroupsIndirect() {},
            end() {
              rec.ended = true;
            },
          };
        },
        finish() {
          return { kind: "cmd" };
        },
      };
    },
  });
  return { device, calls };
}

function loadContext(deviceOpts: Parameters<typeof makeMockDevice>[0] = {}) {
  const { device, calls } = makeMockDevice(deviceOpts);
  const sandbox: any = {
    console,
    Math,
    Float32Array,
    Uint32Array,
    Uint8Array,
    ArrayBuffer,
    DataView,
    WeakMap,
    Map,
    Set,
    AbortController,
    performance: { now: () => 1 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUBufferUsage: {
      MAP_READ: 1,
      MAP_WRITE: 2,
      COPY_SRC: 4,
      COPY_DST: 8,
      INDEX: 16,
      VERTEX: 32,
      UNIFORM: 64,
      STORAGE: 128,
      INDIRECT: 256,
    },
    GPUTextureUsage: {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
      RENDER_ATTACHMENT: 16,
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(transpile("client/runtime/scene3d/gpu-scene-wgpu.ts"), sandbox);
  vm.runInContext(transpile("client/runtime/scene3d/visbuffer-wgpu.ts"), sandbox);
  return {
    gs: sandbox.__gosx_scene3d_gpu_scene_wgpu_api,
    vb: sandbox.__gosx_scene3d_visbuffer_wgpu_api,
    device,
    calls,
  };
}

function uploadClusters(ctrl: any, gs: any, instanceCount: number) {
  const vBytes = gs.packGPUVertexPool(
    [0, 0, 0, 1, 0, 0, 0, 1, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 0, 1],
    [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1],
    0
  );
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
  const instances = [];
  for (let i = 0; i < instanceCount; i++) {
    instances.push({
      model: makeIdentityMat4(),
      boundsCenter: [i * 2, 0, 0],
      boundsRadius: 0.75,
      firstMeshlet: 0,
      meshletCount: 1,
      materialId: 0,
    });
  }
  const ok = ctrl.uploadScene({
    vertexPool: vBytes,
    indexPool: new Uint32Array([0, 1, 2]),
    meshlets: mBytes,
    meshletCount: 1,
    instances,
    materials: [
      {
        baseColor: [0.8, 0.4, 0.2, 1],
        emissive: [0.1, 0.05, 0.0],
        roughness: 0.4,
        metallic: 0.25,
        albedoTex: 1,
        normalTex: 2,
        mrTex: 3,
        flags: (4 << 16) | 0,
      },
    ],
  });
  assert.equal(ok, true);
}

test("default VisBuffer negotiation, WGSL, and render path preserve legacy behavior", () => {
  const { gs, vb, device, calls } = loadContext();
  const neg = vb.negotiateSupport(device);
  assert.equal(neg.supported, true);
  assert.equal(neg.bindlessTextures, false);
  assert.equal(neg.textureTableMode, "none");
  assert.equal(neg.multiDrawIndirect, false);
  assert.equal(neg.storageBufferSlotsUsed, 4);

  const defaultWGSL = vb.wgpuVisBufferShadeCS();
  assertBalancedBraces(defaultWGSL, "shade-default");
  assert.doesNotMatch(defaultWGSL, /materialTexTable/);
  assert.doesNotMatch(defaultWGSL, /@binding\(10\)/);
  assert.doesNotMatch(defaultWGSL, /@binding\(11\)/);
  assert.match(defaultWGSL, /let baseColor = mat0\.rgb; let emissive = mat1\.rgb;/);

  const ctrl = vb.createVisBufferController({ device });
  uploadClusters(ctrl, gs, 2);
  const ok = ctrl.render(device.createCommandEncoder(), {
    width: 320,
    height: 180,
    viewProj: makeIdentityMat4(),
    eye: [0, 0, 5],
  });
  assert.equal(ok, true);

  const shadeBGL = calls.bindGroupLayouts.find((l) => l.desc.label === "gosx-visbuffer-shade-bgl");
  assert.ok(shadeBGL);
  assert.equal(shadeBGL!.desc.entries.length, 10);
  const indexedDraws = calls.draws.filter((d) => d.type === "drawIndexedIndirect");
  assert.equal(indexedDraws.length, 4);
  const st = ctrl.stats();
  assert.equal(st.indirectCalls, 4);
  assert.equal(st.mdiMode, "indexed-indirect-loop");
  assert.equal(st.mdiDrawCalls, 0);
  assert.equal(st.mdiFallbackCalls, 4);
  assert.equal(st.textureTableActive, false);
  assert.equal(st.textureTableMode, "none");
  assert.equal(st.textureTableFallbackFrames, 0);
  ctrl.dispose();
});

test("texture table WGSL gates array vs bindless modes and handles sentinel/out-of-bounds fallback", () => {
  const { vb, device } = loadContext();

  // Without bindless feature, requesting bindless falls back to array mode.
  const negFallback = vb.negotiateSupport(device, {
    enableTextureTable: true,
    textureTableMode: "bindless",
  });
  assert.equal(negFallback.bindlessTextures, false);
  assert.equal(negFallback.textureTableMode, "array");

  // With bindless feature, requesting bindless succeeds.
  const bindlessCtx = loadContext({
    features: ["indirect-first-instance", "primitive-index", "binding-array"],
  });
  const negBindless = bindlessCtx.vb.negotiateSupport(bindlessCtx.device, {
    enableTextureTable: true,
    textureTableMode: "bindless",
  });
  assert.equal(negBindless.bindlessTextures, true);
  assert.equal(negBindless.textureTableMode, "bindless");

  // Array texture table WGSL checks
  const arrayWGSL = vb.wgpuVisBufferShadeCS({ textureTable: true });
  assertBalancedBraces(arrayWGSL, "shade-array");
  assert.match(arrayWGSL, /@group\(0\) @binding\(10\) var materialTexTable: texture_2d_array<f32>;/);
  assert.match(arrayWGSL, /@group\(0\) @binding\(11\) var materialTexSampler: sampler;/);
  assert.match(arrayWGSL, /const VB_TEX_INVALID : u32 = 0xffffffffu;/);
  assert.match(arrayWGSL, /texId != 0u && texId != VB_TEX_INVALID && \(texId - 1u\) < layerCount/);
  assert.match(arrayWGSL, /vbDecodeEmissiveTexId\(matTex\.w\)/);
  assert.match(arrayWGSL, /instancesMaterials\[matBase \+ 3u\]/);
  assert.match(arrayWGSL, /textureNumLayers\(materialTexTable\)/);
  assert.match(arrayWGSL, /textureSampleGrad\(materialTexTable, materialTexSampler, uv, i32\(matTex\.x - 1u\), duvdx, duvdy\)/);
  assert.match(arrayWGSL, /textureSampleGrad\(materialTexTable, materialTexSampler, uv, i32\(matTex\.y - 1u\), duvdx, duvdy\)/);
  assert.match(arrayWGSL, /textureSampleGrad\(materialTexTable, materialTexSampler, uv, i32\(matTex\.z - 1u\), duvdx, duvdy\)/);
  assert.match(arrayWGSL, /textureSampleGrad\(materialTexTable, materialTexSampler, uv, i32\(emissiveTexId - 1u\), duvdx, duvdy\)/);
  assert.match(arrayWGSL, /rawRoughness \* mrSample\.g/);
  assert.match(arrayWGSL, /metallic \* mrSample\.b/);
  assert.match(arrayWGSL, /T \* mapN\.x \+ B \* mapN\.y \+ geomN \* mapN\.z/);
  assert.match(arrayWGSL, /var baseColor = mat0\.rgb;/);
  assert.match(arrayWGSL, /var emissive = mat1\.rgb;/);

  // Bindless WGSL checks
  const bindlessWGSL = bindlessCtx.vb.wgpuVisBufferShadeCS({
    textureTableMode: "bindless",
    textureTableSize: 32,
  });
  assertBalancedBraces(bindlessWGSL, "shade-bindless");
  assert.match(
    bindlessWGSL,
    /@group\(0\) @binding\(10\) var materialTexTable: binding_array<texture_2d<f32>, 32>;/
  );
  assert.match(bindlessWGSL, /const VB_TEX_TABLE_SIZE : u32 = 32u;/);
  assert.match(bindlessWGSL, /materialTexTable\[matTex\.x - 1u\]/);

  // Optional naga parse verification for standard WebGPU WGSL shaders
  const naga = findNaga();
  if (naga) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vb-wgsl-"));
    try {
      for (const [name, code] of [
        ["shade_default.wgsl", vb.wgpuVisBufferShadeCS()],
        ["shade_array.wgsl", arrayWGSL],
      ] as const) {
        const file = path.join(tmpDir, name);
        fs.writeFileSync(file, code, "utf8");
        execFileSync(naga, [file], { stdio: "pipe" });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("controller falls back to scalar when texture table absent and binds 12-entry <=4 storage BGL when present", () => {
  const { gs, vb, device, calls } = loadContext();
  const ctrl = vb.createVisBufferController({ device }, { enableTextureTable: true });
  uploadClusters(ctrl, gs, 2);

  // Frame 1: textureTableView absent -> safe scalar fallback
  assert.equal(
    ctrl.render(device.createCommandEncoder(), {
      width: 160,
      height: 90,
      viewProj: makeIdentityMat4(),
      eye: [0, 0, 5],
    }),
    true
  );
  let st = ctrl.stats();
  assert.equal(st.textureTableActive, false);
  assert.equal(st.textureTableMode, "none");
  assert.equal(st.textureTableFallbackFrames, 1);

  // Frame 2: supply a 2d-array view -> activates texture-table resolve pipeline
  const texTable = device.createTexture({
    label: "mat-array",
    size: { width: 4, height: 4, depthOrArrayLayers: 4 },
    format: "rgba8unorm",
    usage: 4,
  });
  const texTableView = texTable.createView({ dimension: "2d-array" });
  assert.equal(
    ctrl.render(device.createCommandEncoder(), {
      width: 160,
      height: 90,
      viewProj: makeIdentityMat4(),
      eye: [0, 0, 5],
      textureTableView: texTableView,
    }),
    true
  );
  st = ctrl.stats();
  assert.equal(st.textureTableActive, true);
  assert.equal(st.textureTableMode, "array");
  assert.equal(st.textureTableFallbackFrames, 1);

  const shadeTexBGL = calls.bindGroupLayouts.find((l) => l.desc.label === "gosx-visbuffer-shade-tex-bgl");
  assert.ok(shadeTexBGL);
  assert.equal(shadeTexBGL!.desc.entries.length, 12);
  const storageEntries = shadeTexBGL!.desc.entries.filter(
    (e: any) => e.buffer && (e.buffer.type === "storage" || e.buffer.type === "read-only-storage")
  );
  assert.equal(storageEntries.length, 4);
  assert.equal(shadeTexBGL!.desc.entries[10].texture.viewDimension, "2d-array");
  assert.equal(shadeTexBGL!.desc.entries[11].sampler.type, "filtering");

  const shadeTexBG = calls.bindGroups.find((bg) => bg.desc.label === "gosx-visbuffer-shade-tex-bg");
  assert.ok(shadeTexBG);
  assert.equal(shadeTexBG!.desc.entries[10].resource, texTableView);
  assert.ok(shadeTexBG!.desc.entries[11].resource);

  ctrl.dispose();
});

test("MDI batch planner and submission handle chunking, count buffer, compact mode, and runtime fallback", () => {
  const { vb } = loadContext();

  // Empty plan
  const empty = vb.planMDIBatches({ baseByteOffset: 64, drawCount: 0, multiDrawIndirect: true });
  assert.equal(empty.totalDraws, 0);
  assert.equal(empty.batchCount, 0);
  assert.equal(empty.batches.length, 0);

  // Multi-batch MDI plan
  const plan = vb.planMDIBatches({
    baseByteOffset: 100,
    drawCount: 5,
    maxDrawsPerBatch: 2,
    multiDrawIndirect: true,
  });
  assert.equal(plan.mode, "multi-draw-indirect");
  assert.equal(plan.batchCount, 3);
  assert.equal(plan.expectedDrawCalls, 3);
  assert.deepEqual(plain(plan.batches), [
    { byteOffset: 100, drawCount: 2, stride: 20, firstDraw: 0 },
    { byteOffset: 140, drawCount: 2, stride: 20, firstDraw: 2 },
    { byteOffset: 180, drawCount: 1, stride: 20, firstDraw: 4 },
  ]);

  const recorded: any[] = [];
  const fakePassMDI = {
    multiDrawIndexedIndirect(...args: any[]) {
      recorded.push({ kind: "mdi", args });
    },
    drawIndexedIndirect(buf: any, off: number) {
      recorded.push({ kind: "indexed", buf, off });
    },
    drawIndirect(buf: any, off: number) {
      recorded.push({ kind: "compact", buf, off });
    },
  };
  const buf = { id: 7 };
  const countBuf = { id: 9 };

  const resMulti = vb.submitMDIBatches(fakePassMDI, buf, plan);
  assert.deepEqual(plain(resMulti), {
    mode: "multi-draw-indirect",
    batchesSubmitted: 3,
    drawCallsSubmitted: 3,
    indirectDrawsCovered: 5,
  });
  assert.equal(recorded.length, 3);
  assert.deepEqual(recorded[0].args, [buf, 100, 2]);
  assert.deepEqual(recorded[2].args, [buf, 180, 1]);

  // Single-batch MDI forwards count buffer when provided
  recorded.length = 0;
  const singlePlan = vb.planMDIBatches({
    baseByteOffset: 200,
    drawCount: 4,
    maxDrawsPerBatch: 8,
    multiDrawIndirect: true,
  });
  vb.submitMDIBatches(fakePassMDI, buf, singlePlan, { countBuffer: countBuf, countByteOffset: 16 });
  assert.deepEqual(recorded[0].args, [buf, 200, 4, countBuf, 16]);

  // Runtime fallback when pass lacks multiDrawIndexedIndirect
  recorded.length = 0;
  const fakePassLegacy = {
    drawIndexedIndirect(b: any, off: number) {
      recorded.push({ kind: "indexed", b, off });
    },
  };
  const resFallback = vb.submitMDIBatches(fakePassLegacy, buf, plan);
  assert.deepEqual(plain(resFallback), {
    mode: "indexed-indirect-loop",
    batchesSubmitted: 3,
    drawCallsSubmitted: 5,
    indirectDrawsCovered: 5,
  });
  assert.deepEqual(
    recorded.map((r) => r.off),
    [100, 120, 140, 160, 180]
  );

  // Compact indirect mode
  recorded.length = 0;
  const compactPlan = vb.planMDIBatches({
    baseByteOffset: 0,
    drawCount: 12,
    compactRaster: true,
  });
  const resCompact = vb.submitMDIBatches(fakePassMDI, buf, compactPlan, { compactCountByteOffset: 32 });
  assert.deepEqual(plain(resCompact), {
    mode: "compact-indirect",
    batchesSubmitted: 1,
    drawCallsSubmitted: 1,
    indirectDrawsCovered: 12,
  });
  assert.equal(recorded[0].kind, "compact");
  assert.equal(recorded[0].off, 32);
});

test("controller uses MDI when supported, respects forceDisableMDI, and falls back when pass lacks method", () => {
  // 1. MDI enabled + method available
  {
    const { gs, vb, device, calls } = loadContext({
      features: ["indirect-first-instance", "primitive-index", "multi-draw-indirect"],
      hasMultiDrawMethod: true,
    });
    assert.equal(vb.negotiateSupport(device).multiDrawIndirect, true);
    const ctrl = vb.createVisBufferController({ device }, { maxDrawsPerMDIBatch: 2 });
    uploadClusters(ctrl, gs, 5);
    assert.equal(
      ctrl.render(device.createCommandEncoder(), {
        width: 320,
        height: 180,
        viewProj: makeIdentityMat4(),
        eye: [0, 0, 5],
      }),
      true
    );
    const mdiDraws = calls.draws.filter((d) => d.type === "multiDrawIndexedIndirect");
    assert.equal(mdiDraws.length, 6); // 3 batches * 2 raster passes
    assert.deepEqual(
      mdiDraws.map((d) => d.maxDrawCount),
      [2, 2, 1, 2, 2, 1]
    );
    const st = ctrl.stats();
    assert.equal(st.mdiMode, "multi-draw-indirect");
    assert.equal(st.indirectCalls, 6);
    assert.equal(st.mdiDrawCalls, 6);
    assert.equal(st.mdiBatches, 6);
    assert.equal(st.mdiCoveredDraws, 10);
    assert.equal(st.mdiFallbackCalls, 0);
    assert.equal(st.mdiFallbackPasses, 0);
    ctrl.dispose();
  }

  // 2. forceDisableMDI disables MDI even when device advertises feature
  {
    const { gs, vb, device, calls } = loadContext({
      features: ["indirect-first-instance", "primitive-index", "multi-draw-indirect"],
      hasMultiDrawMethod: true,
    });
    assert.equal(vb.negotiateSupport(device, { forceDisableMDI: true }).multiDrawIndirect, false);
    const ctrl = vb.createVisBufferController({ device }, { forceDisableMDI: true });
    uploadClusters(ctrl, gs, 5);
    assert.equal(
      ctrl.render(device.createCommandEncoder(), {
        width: 320,
        height: 180,
        viewProj: makeIdentityMat4(),
        eye: [0, 0, 5],
      }),
      true
    );
    assert.equal(calls.draws.filter((d) => d.type === "multiDrawIndexedIndirect").length, 0);
    assert.equal(calls.draws.filter((d) => d.type === "drawIndexedIndirect").length, 10);
    const st = ctrl.stats();
    assert.equal(st.mdiMode, "indexed-indirect-loop");
    assert.equal(st.mdiFallbackCalls, 10);
    assert.equal(st.mdiFallbackPasses, 0);
    ctrl.dispose();
  }

  // 3. Runtime fallback when feature advertised but pass omits multiDrawIndexedIndirect
  {
    const { gs, vb, device, calls } = loadContext({
      features: ["indirect-first-instance", "primitive-index", "multi-draw-indirect"],
      hasMultiDrawMethod: false,
    });
    const ctrl = vb.createVisBufferController({ device }, { maxDrawsPerMDIBatch: 2 });
    uploadClusters(ctrl, gs, 5);
    assert.equal(
      ctrl.render(device.createCommandEncoder(), {
        width: 320,
        height: 180,
        viewProj: makeIdentityMat4(),
        eye: [0, 0, 5],
      }),
      true
    );
    assert.equal(calls.draws.filter((d) => d.type === "drawIndexedIndirect").length, 10);
    const st = ctrl.stats();
    assert.equal(st.mdiMode, "indexed-indirect-loop");
    assert.equal(st.mdiDrawCalls, 0);
    assert.equal(st.mdiFallbackCalls, 10);
    assert.equal(st.mdiFallbackPasses, 2);
    assert.equal(st.mdiCoveredDraws, 10);
    ctrl.dispose();
  }

  // 4. Compact raster mode preserved
  {
    const { gs, vb, device, calls } = loadContext({
      features: ["indirect-first-instance", "primitive-index", "multi-draw-indirect"],
      hasMultiDrawMethod: true,
    });
    const ctrl = vb.createVisBufferController({ device }, { compactRaster: true });
    uploadClusters(ctrl, gs, 4);
    assert.equal(
      ctrl.render(device.createCommandEncoder(), {
        width: 320,
        height: 180,
        viewProj: makeIdentityMat4(),
        eye: [0, 0, 5],
      }),
      true
    );
    assert.equal(calls.draws.filter((d) => d.type === "drawIndirect").length, 2);
    const st = ctrl.stats();
    assert.equal(st.mdiMode, "compact-indirect");
    assert.equal(st.indirectCalls, 2);
    assert.equal(st.mdiBatches, 2);
    assert.equal(st.mdiCoveredDraws, 8);
    ctrl.dispose();
  }
});
