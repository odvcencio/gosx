import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import type { Context } from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const { rendererBackendSources, readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..");
const scene3dDir = path.join(repoRoot, "client", "runtime", "scene3d");

function readScene3dFile(name: string) {
  return fs.readFileSync(path.join(scene3dDir, name), "utf8");
}

function readWebGPUPostFXSource() {
  const sources = rendererBackendSources("webgpu");
  const entry = sources.find((s) => s.includes("webgpu") && s.endsWith("-postfx.ts"));
  assert.ok(entry, "postfx chunk source found via canonical rendererBackendSources");
  return fs.readFileSync(path.join(__dirname, entry), "utf8");
}

function validateWGSL(naga: string, name: string, source: string) {
  // Use a regular file. Some hosts keep an inherited stdin pipe open after
  // the parent has written the source, leaving the validator waiting for EOF.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-wgsl-"));
  try {
    const file = path.join(dir, name + ".wgsl");
    fs.writeFileSync(file, source);
    execFileSync(naga, [file], { stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function findNagaBinary() {
  const candidates = [
    "naga",
    path.join(process.env.HOME || "", ".cargo", "bin", "naga"),
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
      return bin;
    } catch (_) {
      // keep probing
    }
  }
  return null;
}

interface RecordedPass {
  kind: "compute" | "render"; label: string; hasTimestampWrites: boolean;
  pipeline: object | null; bindGroups: object[]; ended: boolean;
}
interface RecordedComputePass extends RecordedPass {
  kind: "compute"; dispatches: number[][]; indirectDispatches: { buf: object; off: number }[]; indexedDraws?: undefined;
}
interface RecordedRenderPass extends RecordedPass {
  kind: "render"; vertexBuffers: object[]; indexBuffer: { buf: object; fmt: GPUIndexFormat } | null; draws: number[][]; indexedDraws: number[][];
}
interface RecordedWrite {
  buffer?: object; offset?: number; dataOffset?: number;
  texture?: GPUTexture | null; layout?: GPUTexelCopyBufferLayout;
  byteLength: number; size: GPUExtent3D | number;
}
interface MockTextureDescriptor extends GPUTextureDescriptor { size: number[] | GPUExtent3DDict }

function createMockWebGPUDevice(opts: { limits?: Record<string, number> } = {}) {
  const createdBuffers: { label: string; size: number; usage: number; destroyed: boolean }[] = [];
  const createdTextures: { label: string; format: GPUTextureFormat; destroyed: boolean }[] = [];
  const createdSamplers: object[] = [];
  const createdShaderModules: { label: string; code: string }[] = [];
  const createdComputePipelines: object[] = [];
  const createdRenderPipelines: object[] = [];
  const recordedPasses: (RecordedComputePass | RecordedRenderPass)[] = [];
  const writes: RecordedWrite[] = [];
  let idSeq = 1;

  const device = checkGPUBindings({
    limits: {
      maxStorageBuffersPerShaderStage: 16,
      maxComputeInvocationsPerWorkgroup: 256,
      ...(opts.limits || {}),
    },
    queue: {
      writeBuffer(buffer: object, offset: number, data: ArrayBufferView, dataOffset?: number, size?: number) {
        writes.push({
          buffer,
          offset: offset || 0,
          byteLength: data?.byteLength ?? 0,
          dataOffset: dataOffset || 0,
          size: size ?? (data?.byteLength ?? 0),
        });
      },
      writeTexture(dest: GPUTexelCopyTextureInfo, data: ArrayBufferView, layout: GPUTexelCopyBufferLayout, size: GPUExtent3D) {
        writes.push({
          texture: dest?.texture || null,
          byteLength: data?.byteLength ?? 0,
          layout,
          size,
        });
      },
      submit() {},
    },
    createBuffer(desc: GPUBufferDescriptor) {
      const buf = {
        _id: idSeq++,
        label: desc.label || "",
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(desc: MockTextureDescriptor) {
      const sizeArr = Array.isArray(desc.size)
        ? desc.size
        : [desc.size.width, desc.size.height, desc.size.depthOrArrayLayers || 1];
      const tex = {
        _id: idSeq++,
        label: desc.label || "",
        width: sizeArr[0],
        height: sizeArr[1],
        depthOrArrayLayers: sizeArr[2] || 1,
        mipLevelCount: desc.mipLevelCount || 1,
        format: desc.format,
        usage: desc.usage,
        destroyed: false,
        createView(viewDesc?: GPUTextureViewDescriptor) {
          return { _texId: tex._id, label: tex.label, viewDesc: viewDesc || null };
        },
        destroy() { this.destroyed = true; },
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler(desc?: GPUSamplerDescriptor) {
      const s = { _id: idSeq++, label: desc?.label || "" };
      createdSamplers.push(s);
      return s;
    },
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      const m = { _id: idSeq++, label: desc.label || "", code: desc.code || "" };
      createdShaderModules.push(m);
      return m;
    },
    createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor) {
      return { _id: idSeq++, label: desc.label || "", entries: desc.entries || [] };
    },
    createPipelineLayout(desc: GPUPipelineLayoutDescriptor) {
      return { _id: idSeq++, bindGroupLayouts: desc?.bindGroupLayouts || [] };
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      return { _id: idSeq++, label: desc.label || "", layout: desc.layout, entries: desc.entries || [] };
    },
    createComputePipeline(desc: GPUComputePipelineDescriptor) {
      const pipe = {
        _id: idSeq++,
        label: desc.label || "",
        compute: desc.compute,
        getBindGroupLayout(groupIdx: number) {
          return { _pipeId: pipe._id, groupIdx };
        },
      };
      createdComputePipelines.push(pipe);
      return pipe;
    },
    createRenderPipeline(desc: GPURenderPipelineDescriptor) {
      const pipe = {
        _id: idSeq++,
        label: desc.label || "",
        vertex: desc.vertex,
        fragment: desc.fragment,
        getBindGroupLayout(groupIdx: number) {
          return { _pipeId: pipe._id, groupIdx };
        },
      };
      createdRenderPipelines.push(pipe);
      return pipe;
    },
    createCommandEncoder(desc?: GPUCommandEncoderDescriptor) {
      return {
        label: desc?.label || "",
        beginComputePass(passDesc?: GPUComputePassDescriptor) {
          const rec: RecordedComputePass = {
            kind: "compute",
            label: passDesc?.label || "",
            hasTimestampWrites: Boolean(passDesc && "timestampWrites" in passDesc && passDesc.timestampWrites != null),
            pipeline: null,
            bindGroups: [],
            dispatches: [],
            indirectDispatches: [],
            ended: false,
          };
          recordedPasses.push(rec);
          return {
            setPipeline(p: object) { rec.pipeline = p; },
            setBindGroup(idx: number, bg: object) { rec.bindGroups[idx] = bg; },
            dispatchWorkgroups(x: number, y = 1, z = 1) { rec.dispatches.push([x, y, z]); },
            dispatchWorkgroupsIndirect(buf: object, off: number) { rec.indirectDispatches.push({ buf, off }); },
            end() { rec.ended = true; },
          };
        },
        beginRenderPass(passDesc: GPURenderPassDescriptor) {
          const rec: RecordedRenderPass = {
            kind: "render",
            label: passDesc?.label || "",
            hasTimestampWrites: Boolean(passDesc && "timestampWrites" in passDesc && passDesc.timestampWrites != null),
            pipeline: null,
            bindGroups: [],
            vertexBuffers: [],
            indexBuffer: null,
            draws: [],
            indexedDraws: [],
            ended: false,
          };
          recordedPasses.push(rec);
          return {
            setPipeline(p: object) { rec.pipeline = p; },
            setBindGroup(idx: number, bg: object) { rec.bindGroups[idx] = bg; },
            setVertexBuffer(slot: number, buf: object) { rec.vertexBuffers[slot] = buf; },
            setIndexBuffer(buf: object, fmt: GPUIndexFormat) { rec.indexBuffer = { buf, fmt }; },
            draw(vCount: number, instCount = 1) { rec.draws.push([vCount, instCount]); },
            drawIndexed(idxCount: number, instCount = 1) { rec.indexedDraws.push([idxCount, instCount]); },
            end() { rec.ended = true; },
          };
        },
        finish() { return { _encoder: true }; },
      };
    },
  });

  return {
    device,
    createdBuffers,
    createdTextures,
    createdSamplers,
    createdShaderModules,
    createdComputePipelines,
    createdRenderPipelines,
    recordedPasses,
    writes,
  };
}

function loadWave2AndPostfxSandbox(extraGlobals: Context = {}) {
  const sandbox: Context = {
    console,
    Math,
    JSON,
    Number,
    Object,
    Array,
    String,
    Boolean,
    BigInt,
    Float32Array,
    Float64Array,
    Uint32Array,
    Int32Array,
    Uint16Array,
    Uint8Array,
    Int8Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    WeakMap,
    Promise,
    Error,
    TypeError,
    RangeError,
    RegExp,
    performance: { now: () => 0 },
    navigator: { gpu: {} },
    GPUBufferUsage: {
      MAP_READ: 0x0001,
      MAP_WRITE: 0x0002,
      COPY_SRC: 0x0004,
      COPY_DST: 0x0008,
      INDEX: 0x0010,
      VERTEX: 0x0020,
      UNIFORM: 0x0040,
      STORAGE: 0x0080,
      INDIRECT: 0x0100,
    },
    GPUTextureUsage: {
      COPY_SRC: 0x01,
      COPY_DST: 0x02,
      TEXTURE_BINDING: 0x04,
      STORAGE_BINDING: 0x08,
      RENDER_ATTACHMENT: 0x10,
    },
    GPUShaderStage: {
      VERTEX: 0x01,
      FRAGMENT: 0x02,
      COMPUTE: 0x04,
    },
    ...extraGlobals,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);

  const files = [
    "gpu-bvh-wgpu.ts",
    "gi-wgpu.ts",
    "pathtracer-wgpu.ts",
    "temporal-camera.ts",
    "taau-wgpu.ts",
    "hair-sss-wgpu.ts",
  ];
  for (const name of files) {
    const src = readScene3dFile(name);
    const out = ts.transpileModule(src, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.None,
      },
      reportDiagnostics: true,
    });
    assert.equal(out.diagnostics?.length || 0, 0, `${name} transpile errors`);
    vm.runInContext(out.outputText, ctx, { filename: name });
  }
  const postfxSrc = readWebGPUPostFXSource();
  const postfxOut = ts.transpileModule(postfxSrc, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
    reportDiagnostics: true,
  });
  assert.equal(postfxOut.diagnostics?.length || 0, 0, "postfx transpile errors");
  vm.runInContext(postfxOut.outputText, ctx, { filename: "postfx-webgpu-chunk.ts" });
  return ctx;
}

function makeSampleScene() {
  // Unit box / two-triangle quad mesh with two instances
  const positions = new Float32Array([
    -1, 0, -1,  1, 0, -1,  1, 0, 1,
    -1, 0, -1,  1, 0,  1, -1, 0, 1,
  ]);
  const normals = new Float32Array([
    0, 1, 0, 0, 1, 0, 0, 1, 0,
    0, 1, 0, 0, 1, 0, 0, 1, 0,
  ]);
  const indices = new Uint32Array([0, 1, 2, 3, 4, 5]);
  return {
    meshes: [
      { id: "floor-quad", positions, normals, indices, materialIndex: 0 },
    ],
    instances: [
      {
        id: "inst-floor-a",
        meshId: "floor-quad",
        materialIndex: 0,
        modelMatrix: [
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          0, 0, 0, 1,
        ],
      },
      {
        id: "inst-floor-b",
        meshId: "floor-quad",
        materialIndex: 1,
        modelMatrix: [
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          3, 1, 0, 1,
        ],
      },
    ],
    materials: [
      { baseColor: [0.8, 0.78, 0.75], roughness: 0.75, metallic: 0.0 },
      { baseColor: [0.9, 0.35, 0.2], roughness: 0.15, metallic: 0.85 },
    ],
  };
}

test("Strict + noImplicitAny TypeScript compilation & naga WGSL validation across all upgraded shaders", () => {
  const compilerOptions = {
    noEmit: true,
    strict: true,
    noImplicitAny: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.None,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    skipLibCheck: true,
  };
  const files = [
    path.join(scene3dDir, "bootstrap-bridge.d.ts"),
    path.join(scene3dDir, "gpu-bvh-wgpu.ts"),
    path.join(scene3dDir, "gi-wgpu.ts"),
    path.join(scene3dDir, "pathtracer-wgpu.ts"),
    path.join(scene3dDir, "temporal-camera.ts"),
    path.join(scene3dDir, "taau-wgpu.ts"),
    path.join(scene3dDir, "hair-sss-wgpu.ts"),
  ];
  const host = ts.createCompilerHost(compilerOptions);
  const program = ts.createProgram(files, compilerOptions, host);
  const diags = ts.getPreEmitDiagnostics(program).filter((d) => !d.file || files.includes(d.file.fileName));
  if (diags.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(diags, host);
    assert.fail(`Strict/noImplicitAny TS errors:\n${formatted}`);
  }

  const ctx = loadWave2AndPostfxSandbox();
  const bvh = ctx.__gosx_scene3d_bvh_wgpu_api;
  const gi = ctx.__gosx_scene3d_gi_wgpu_api;
  const pt = ctx.__gosx_scene3d_pathtracer_wgpu_api;
  const taau = ctx.__gosx_scene3d_taau_wgpu_api;
  const hair = ctx.__gosx_scene3d_hair_sss_wgpu_api;

  const shaders = [
    ["bvh_indexed", bvh.buildTraversalWGSL({ traversalMode: "indexed" }) + "\n@compute @workgroup_size(1) fn main() {}"],
    ["bvh_stackless", bvh.buildTraversalWGSL({ traversalMode: "stackless" }) + "\n@compute @workgroup_size(1) fn main() {}"],
    ["bvh_tlas", bvh.buildTraversalWGSL({ traversalMode: "indexed" }) + "\n" + bvh.WGSL_BVH_TLAS_TRAVERSAL + "\n@compute @workgroup_size(1) fn main() { _ = bvhTransformRay(mat4x4f(), vec3f(0.0), vec3f(0.0, 0.0, 1.0)); }"],
    ["gi_ddgi_trace", gi.buildDDGITraceWGSL()],
    ["gi_ddgi_classify", gi.WGSL_DDGI_CLASSIFY],
    ["gi_ddgi_irr", gi.buildDDGIUpdateIrradianceWGSL()],
    ["gi_ddgi_dist", gi.buildDDGIUpdateDistanceWGSL()],
    ["gi_rc_trace", gi.buildRCTraceWGSL()],
    ["gi_rc_merge", gi.WGSL_RC_MERGE],
    ["gi_rc_resolve", gi.WGSL_RC_RESOLVE],
    ["gi_combine", gi.WGSL_GI_COMBINE],
    ["gi_hiz_init", gi.WGSL_GI_HIZ_INIT],
    ["gi_hiz_mip", gi.WGSL_GI_HIZ_MIP],
    ["gi_ssr_trace", gi.WGSL_GI_SSR_TRACE],
    ["gi_composite_hdr", gi.WGSL_GI_COMPOSITE_HDR],
    ["pt_raygen", pt.WGSL_PT_RAYGEN_PRIMARY],
    ["pt_restir_di_init", pt.WGSL_PT_RESTIR_DI_INITIAL],
    ["pt_restir_di_temp", pt.WGSL_PT_RESTIR_DI_TEMPORAL],
    ["pt_restir_di_spat", pt.WGSL_PT_RESTIR_DI_SPATIAL],
    ["pt_prepare_ind", pt.WGSL_PT_PREPARE_INDIRECT],
    ["pt_extend", pt.WGSL_PT_WAVEFRONT_EXTEND],
    ["pt_restir_gi_temp", pt.WGSL_PT_RESTIR_GI_TEMPORAL],
    ["pt_restir_gi_spat", pt.WGSL_PT_RESTIR_GI_SPATIAL],
    ["pt_svgf_temp", pt.WGSL_PT_SVGF_TEMPORAL],
    ["pt_svgf_atrous", pt.WGSL_PT_SVGF_ATROUS],
    ["pt_accumulate", pt.WGSL_PT_ACCUMULATE],
    ["pt_blit_hdr", pt.WGSL_PT_BLIT_HDR],
    ["taau_reactive", taau.WGSL_TAAU_REACTIVE_MASK_CS],
    ["taau_dilate", taau.WGSL_TAAU_DILATE_VELOCITY_CS],
    ["taau_accumulate", taau.WGSL_TAAU_ACCUMULATE_CS],
    ["taau_rcas", taau.WGSL_TAAU_RCAS_CS],
    ["hair_ltc_pass", hair.WGSL_LTC_AREA_LIGHT_PASS_CS],
    ["hair_sss_cs", hair.WGSL_SSS_SEPARABLE_CS],
    ["hair_marschner", hair.WGSL_MARSCHNER_HAIR_WGSL],
  ];

  const nagaBin = findNagaBinary();
  if (nagaBin) {
    for (const [name, code] of shaders) {
      validateWGSL(nagaBin, name, code);
    }
  } else {
    for (const [name, code] of shaders) {
      assert.ok(code.length > 50, `${name} WGSL non-empty`);
    }
  }
});

test("gpu-bvh-wgpu LBVH BLAS/TLAS builds and createSceneSync skips static frames & incrementally updates dirty instances", () => {
  const ctx = loadWave2AndPostfxSandbox();
  const bvh = ctx.__gosx_scene3d_bvh_wgpu_api;
  const mock = createMockWebGPUDevice();

  // Verify 30-bit Morton encoding & LBVH builder directly
  assert.equal(bvh.morton3D(0, 0, 0), 0);
  assert.ok(bvh.morton3D(1, 1, 1) > bvh.morton3D(0, 0, 0));

  const scene = makeSampleScene();
  const blas = bvh.buildBLAS(scene.meshes[0], undefined, { fastLBVH: true });
  assert.equal(blas.triangles.length, 2, "BLAS has 2 triangles");
  assert.equal(blas.pack.triCount, 2, "BLAS pack has 2 triangles");
  assert.ok(blas.pack.nodes.length > 0, "BLAS nodes non-empty");
  assert.equal(blas.pack.nodes.byteLength % 4, 0);

  const tlas = bvh.buildTLAS(
    scene.instances.map((inst, i) => ({
      id: inst.id,
      objectIndex: i,
      materialIndex: inst.materialIndex,
      blas,
      modelMatrix: inst.modelMatrix,
    }))
  );
  assert.equal(tlas.instanceCount, 2);
  assert.ok(tlas.nodes.length > 0);
  assert.equal(tlas.instancesData.length, 2 * 36);

  const syncer = bvh.createSceneSync(mock.device, { labelPrefix: "live-bvh-" });
  const r0 = syncer.sync(scene);
  assert.equal(r0.updated, true);
  assert.equal(r0.dirty, true);
  assert.equal(r0.blasRebuilt, 1);
  assert.equal(r0.tlasRebuilt, 1);
  assert.equal(r0.instanceCount, 2);
  assert.equal(r0.triCount, 4);
  assert.ok(r0.handle && r0.handle.getBuffers().nodes);
  const writesAfter0 = mock.writes.length;

  // Frame 1: exact same scene -> 0 rebuilds, 0 GPU writes
  const r1 = syncer.sync(scene);
  assert.equal(r1.updated, false);
  assert.equal(r1.dirty, false);
  assert.equal(r1.blasRebuilt, 0);
  assert.equal(r1.tlasRebuilt, 0);
  assert.equal(r1.incrementalSkips, 1);
  assert.equal(mock.writes.length, writesAfter0, "no buffer writes on static frame");

  // Frame 2: translate instance B -> TLAS rebuilds cleanly while BLAS stays cached
  const movedScene = makeSampleScene();
  movedScene.instances[1].modelMatrix[12] = 7.5;
  const r2 = syncer.sync(movedScene);
  assert.equal(r2.updated, true);
  assert.equal(r2.dirty, true);
  assert.equal(r2.dirtyInstances, 1);
  assert.equal(r2.blasRebuilt, 0, "BLAS reused from cache");
  assert.equal(r2.tlasRebuilt, 1);

  syncer.dispose();
  assert.equal(syncer.isDisposed(), true);
  assert.ok(mock.createdBuffers.some((b) => b.destroyed), "dispose destroys GPU buffers");
});

test("gi-wgpu.renderGIFrame syncs BVH, runs DDGI + RC + Hi-Z SSR fallback + HDR composite, and disposes cleanly", () => {
  const ctx = loadWave2AndPostfxSandbox();
  const gi = ctx.__gosx_scene3d_gi_wgpu_api;
  const mock = createMockWebGPUDevice();

  // Verify shader-level roughness-gated fallback to DDGI/IBL
  assert.match(gi.WGSL_GI_SSR_TRACE, /roughLimit/);
  assert.match(gi.WGSL_GI_SSR_TRACE, /roughFade/);
  assert.match(gi.WGSL_GI_SSR_TRACE, /ddgiSampleVolume\(/);
  assert.match(gi.WGSL_GI_SSR_TRACE, /irrAtlas/);
  assert.match(gi.WGSL_GI_SSR_TRACE, /iblFallback/);

  const encoder = mock.device.createCommandEncoder({ label: "gi-frame" });
  const dummyTex = mock.device.createTexture({ label: "ext-hdr", size: [128, 64, 1], format: "rgba16float", usage: 0x1c });
  const depthTex = mock.device.createTexture({ label: "ext-depth", size: [128, 64, 1], format: "depth32float", usage: 0x04 });
  const normalTex = mock.device.createTexture({ label: "ext-norm", size: [128, 64, 1], format: "rgba16float", usage: 0x04 });

  const frameCtx = {
    device: mock.device,
    encoder,
    width: 128,
    height: 64,
    scene: makeSampleScene(),
    depthView: depthTex.createView(),
    normalView: normalTex.createView(),
    hdrColorView: dummyTex.createView(),
    hdrOutputView: dummyTex.createView(),
    cameraPos: [0, 2, 5],
    config: {
      cascadeCount: 3,
      probeSpacing: 1.75,
      raysPerProbe: 32,
      indirectStrength: 1.35,
      ssrRoughnessLimit: 0.45,
      ssrEnabled: true,
      compositeHDR: true,
    },
    host: { inlineTiming: true },
  };

  const res0 = gi.renderGIFrame(frameCtx);
  assert.equal(res0.rendered, true);
  assert.equal(res0.bvhStats.updated, true);
  assert.equal(res0.bvhStats.blasRebuilt, 1);
  assert.equal(res0.giStats.cascadeCount, 3);
  assert.equal(res0.giStats.raysPerProbe, 32);

  const labels = mock.recordedPasses.map((p) => p.label);
  assert.ok(labels.some((l) => l.includes("ddgi-trace")), "DDGI raytrace ran");
  assert.ok(labels.some((l) => l.includes("rc-trace-0")), "Radiance Cascades ran");
  assert.ok(labels.some((l) => l.includes("gi-hiz-init")), "Hi-Z init ran");
  assert.ok(labels.some((l) => l.includes("gi-hiz-mip-1")), "Hi-Z mips ran");
  assert.ok(labels.some((l) => l.includes("gi-ssr-trace")), "Hi-Z SSR trace ran");
  assert.ok(labels.some((l) => l.includes("gi-composite-hdr")), "HDR composite ran");
  assert.ok(mock.recordedPasses.every((p) => !p.hasTimestampWrites), "inlineTiming strips timestamps");

  // Second static frame skips BVH rebuild/upload
  const res1 = gi.renderGIFrame({ ...frameCtx, encoder: mock.device.createCommandEncoder({ label: "gi-frame-2" }) });
  assert.equal(res1.bvhStats.updated, false);
  assert.equal(res1.bvhStats.incrementalSkips, 1);

  gi.disposeGIResources(mock.device);
  assert.ok(mock.createdTextures.some((t) => t.destroyed), "GI textures disposed");
  assert.ok(mock.createdBuffers.some((b) => b.destroyed), "GI buffers disposed");
});

test("pathtracer-wgpu.renderPathTracerFrame runs wavefront + ReSTIR + SVGF, auto-resets on camera/light/geometry change, and halts at maxFrames", () => {
  const ctx = loadWave2AndPostfxSandbox();
  const pt = ctx.__gosx_scene3d_pathtracer_wgpu_api;
  const mock = createMockWebGPUDevice();

  const outTex = mock.device.createTexture({ label: "pt-hdr", size: [64, 64, 1], format: "rgba16float", usage: 0x1c });
  const baseViewProj = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ];
  const baseLights = [{ position: [2, 6, 3], color: [1, 0.95, 0.9], intensity: 12, radius: 0.4 }];

  const baseCtx = {
    device: mock.device,
    encoder: mock.device.createCommandEncoder({ label: "pt-0" }),
    width: 64,
    height: 64,
    scene: makeSampleScene(),
    lights: baseLights,
    viewProj: [...baseViewProj],
    invViewProj: [...baseViewProj],
    cameraPos: [0, 2, 5],
    hdrOutputView: outTex.createView(),
    config: { enabled: true, maxFrames: 3, maxBounces: 2 },
    host: { inlineTiming: true },
  };

  const r0 = pt.renderPathTracerFrame(baseCtx);
  assert.equal(r0.rendered, true);
  assert.equal(r0.sampleCount, 1);
  assert.equal(r0.converged, false);
  assert.ok(mock.recordedPasses.some((p) => p.label.includes("pt-blit-hdr")), "blits HDR when hdrOutputView given");
  assert.ok(mock.recordedPasses.some((p) => p.label.includes("pt-svgf-atrous")), "SVGF atrous ran");

  // Frame 1 (static) increments sampleCount -> 2
  const r1 = pt.renderPathTracerFrame({
    ...baseCtx,
    encoder: mock.device.createCommandEncoder({ label: "pt-1" }),
    viewProj: [...baseViewProj],
    invViewProj: [...baseViewProj],
  });
  assert.equal(r1.sampleCount, 2);
  assert.equal(r1.resetTriggered, false);
  assert.equal(r1.converged, false);

  // Camera move triggers automatic reset back to 1
  const rCam = pt.renderPathTracerFrame({
    ...baseCtx,
    encoder: mock.device.createCommandEncoder({ label: "pt-cam" }),
    cameraPos: [1.5, 2.0, 5.0],
  });
  assert.equal(rCam.resetTriggered, true);
  assert.equal(rCam.resetReason, "camera");
  assert.equal(rCam.sampleCount, 1);

  // Static frame reaches 2 (from moved cam)
  const movedCam = [1.5, 2.0, 5.0];
  const rAfterCam = pt.renderPathTracerFrame({
    ...baseCtx,
    encoder: mock.device.createCommandEncoder({ label: "pt-cam-2" }),
    cameraPos: movedCam,
  });
  assert.equal(rAfterCam.sampleCount, 2);

  // Light change resets accumulation back to 1
  const changedLights = [{ position: [2, 8, 3], color: [0.4, 0.8, 1], intensity: 25, radius: 0.4 }];
  const rLight = pt.renderPathTracerFrame({
    ...baseCtx,
    encoder: mock.device.createCommandEncoder({ label: "pt-light" }),
    cameraPos: movedCam,
    lights: changedLights,
  });
  assert.equal(rLight.resetTriggered, true);
  assert.equal(rLight.resetReason, "lights");
  assert.equal(rLight.sampleCount, 1);

  // Geometry change resets accumulation back to 1
  const rGeom = pt.renderPathTracerFrame({
    ...baseCtx,
    encoder: mock.device.createCommandEncoder({ label: "pt-geom" }),
    cameraPos: movedCam,
    lights: changedLights,
    geometryHash: 0xdeadbeef,
  });
  assert.equal(rGeom.resetTriggered, true);
  assert.equal(rGeom.resetReason, "geometry");
  assert.equal(rGeom.sampleCount, 1);

  // Advance to maxFrames = 3 and verify convergence skips trace passes on frame 4
  const rStep2 = pt.renderPathTracerFrame({ ...baseCtx, encoder: mock.device.createCommandEncoder({}), cameraPos: movedCam, lights: changedLights, geometryHash: 0xdeadbeef });
  assert.equal(rStep2.sampleCount, 2);
  const rStep3 = pt.renderPathTracerFrame({ ...baseCtx, encoder: mock.device.createCommandEncoder({}), cameraPos: movedCam, lights: changedLights, geometryHash: 0xdeadbeef });
  assert.equal(rStep3.sampleCount, 3);
  assert.equal(rStep3.converged, true);
  assert.equal(rStep3.convergence, 1);

  const passesBeforeConv = mock.recordedPasses.length;
  const rConv = pt.renderPathTracerFrame({ ...baseCtx, encoder: mock.device.createCommandEncoder({}), cameraPos: movedCam, lights: changedLights, geometryHash: 0xdeadbeef });
  assert.equal(rConv.converged, true);
  assert.equal(rConv.sampleCount, 3);
  // Only blit pass (no raygen/BVH/SVGF) when converged
  const newPasses = mock.recordedPasses.slice(passesBeforeConv).map((p) => p.label);
  assert.ok(!newPasses.some((l) => l.includes("pt-raygen")), "converged frame skips path trace passes");

  pt.disposePathTracerResources(mock.device);
  assert.ok(mock.createdBuffers.some((b) => b.destroyed));
  assert.ok(mock.createdTextures.some((t) => t.destroyed));
});

interface PostEffect { kind: string }
interface GraphPass { execute(encoder: object): void }

test("taau-wgpu + postfx wire renderScale, deterministic Halton jitter match, 4-pass compute TAAU + RCAS upscale, and RenderGraph ordering", () => {
  let volumetricsCalls = 0;
  let temporalAACalled = 0;
  const mock = createMockWebGPUDevice();

  // Provide minimal global helpers expected by the WebGPU postfx module
  const ctx = loadWave2AndPostfxSandbox({
    WGSL_FRAME_STRUCTS: "struct FrameUniforms { invViewProj: mat4x4f, viewProj: mat4x4f, screen: vec4f };",
    WGSL_POINTS_SHADE: "",
    WGSL_POINTS_UNIFORM_FIELDS: "",
    wgpuLightChannel: (n: number) => n,
    wgpuPostCanPresent: () => false,
    wgpuCreateValidatedPipeline: (device: GPUDevice, desc: GPUComputePipelineDescriptor) => device.createComputePipeline(desc),
    wgpuRequirePipeline: () => ({}),
    wgpuPostfxGetEffect: (effects: PostEffect[] | null, kind: string) => (effects || []).find((e: PostEffect) => e && e.kind === kind),
    wgpuCreatePostFXPipelines: () => ({}),
    wgpuPostfxPresentBlit: () => {},
    wgpuPostfxDepthPrepass: () => {},
    wgpuPostfxMotionVectors: () => {},
    wgpuPostfxSsao: () => {},
    wgpuPostfxBloom: () => {},
    wgpuPostfxColor: () => {},
    wgpuPostfxVolumetrics: () => { volumetricsCalls++; },
    wgpuPostfxCreateRenderGraph: (desc: object) => {
      const passes: GraphPass[] = [];
      return {
        addPass(p: GraphPass) { passes.push(p); },
        execute(encoder: object) {
          for (const p of passes) p.execute(encoder);
        },
        getPasses() { return passes; },
      };
    },
    wgpuGetRenderGraph: () => ({}),
    wgpuEnsureTexturePool: () => {},
    wgpuGetResourceManager: () => ({}),
    wgpuReleaseUnusedResources: () => {},
    wgpuPostfxAA: () => { temporalAACalled++; },
  });

  const taau = ctx.__gosx_scene3d_taau_wgpu_api;
  assert.ok(taau && typeof taau.renderTAAUFrame === "function");

  // Scaled dimensions check (clone from VM realm before strict deepEqual)
  assert.deepEqual({ ...taau.computeScaledDimensions(1920, 1080, 0.5) }, {
    renderWidth: 960,
    renderHeight: 540,
    outputWidth: 1920,
    outputHeight: 1080,
    renderScale: 0.5,
    upscaled: true,
  });
  assert.deepEqual({ ...ctx.wgpuPostfxTAAUScaledSize(1920, 1080, { TAAU: { Enabled: true, RenderScale: 0.75 } }) }, {
    renderWidth: 1440,
    renderHeight: 810,
    outputWidth: 1920,
    outputHeight: 1080,
    renderScale: 0.75,
    upscaled: true,
  });

  // Projection jitter on perspective projection (col 2 w = -1 -> proj[8]=-jx, proj[9]=-jy)
  // matches shader unjitter sign (renderUV = uv + params.jitter.xy * vec2f(0.5, -0.5))
  const j0 = taau.haltonJitter(0, 8, 960, 540);
  const proj = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, -1, -1,
    0, 0, -0.2, 0,
  ]);
  const jRes = taau.applyProjectionJitter(proj, 0, 0, 8, 960, 540);
  assert.ok(Math.abs(proj[8] + j0[0]) < 1e-6 && Math.abs(proj[9] + j0[1]) < 1e-6);
  assert.ok(Math.abs(jRes.uvOffset[0] - j0[0] * 0.5) < 1e-6 && Math.abs(jRes.uvOffset[1] - (-j0[1] * 0.5)) < 1e-6);
  assert.match(taau.WGSL_TAAU_ACCUMULATE_CS, /clamp\(uv \+ params\.jitter\.xy \* vec2f\(0\.5, -0\.5\)/);

  // Wire via postfx wgpuPostfxTemporalAA factory + RenderGraph ping-pong + Volumetrics ordering check
  const renderTex = mock.device.createTexture({ label: "render-color", size: [960, 540, 1], format: "rgba16float", usage: 0x1c });
  const depthTex = mock.device.createTexture({ label: "render-depth", size: [960, 540, 1], format: "depth32float", usage: 0x04 });

  const envEffects = [
    { kind: "volumetrics" },
    { kind: "taau", enabled: true, renderScale: 0.5, sharpness: 0.35 },
  ];
  const taaCtrl = ctx.wgpuPostfxTemporalAA(() => ({ device: mock.device }));
  taaCtrl.prepare(envEffects, true, 1, true);
  const frameObj = {
    postProcessing: true,
    perspective: true,
    outputWidth: 1920,
    outputHeight: 1080,
    width: 960,
    height: 540,
    colorView: renderTex.createView(),
    depthView: depthTex.createView(),
    viewProjection: Array.from(proj),
    projection: Float32Array.from(proj),
    taau: { enabled: true, renderScale: 0.5, sharpness: 0.35 },
    inlineTiming: true,
  };
  assert.equal(taaCtrl.beginFrame(envEffects, frameObj), true, "TAAU beginFrame activates");
  const encoder = mock.device.createCommandEncoder({ label: "postfx-taau" });
  const remainingEffects = taaCtrl.resolve(encoder, envEffects, frameObj);
  assert.equal(temporalAACalled, 0, "TAAU intercepts instead of legacy fallback when TAAU is enabled");
  assert.deepEqual(
    remainingEffects.map((e: PostEffect) => e.kind),
    ["volumetrics"],
    "Volumetrics effect preserved in RenderGraph post chain after TAAU resolves"
  );
  const taaStats = taaCtrl.stats();
  assert.equal(taaStats.taauActive, 1);
  assert.equal(taaStats.taaUpscaled, 1);

  const passLabels = mock.recordedPasses.map((p) => p.label);
  assert.ok(passLabels.some((l) => l.includes("taau-reactive")), "taau reactive mask pass");
  assert.ok(passLabels.some((l) => l.includes("taau-dilate")), "taau velocity dilation pass");
  assert.ok(passLabels.some((l) => l.includes("taau-accumulate")), "taau YCoCg accumulation pass");
  assert.ok(passLabels.some((l) => l.includes("taau-rcas")), "taau RCAS sharpen upscale pass");

  // Confirm Volumetrics & RenderGraph ping-pong manager exports in postfx remain intact
  assert.equal(typeof ctx.wgpuPostfxVolumetrics, "function");
  assert.equal(typeof ctx.wgpuCreatePostRenderGraphManager, "function");

  taaCtrl.dispose();
  taau.disposeTAAUResources(mock.device);
  assert.ok(mock.createdTextures.some((t) => t.destroyed));
  assert.ok(mock.createdBuffers.some((b) => b.destroyed));
});

test("hair-sss-wgpu.renderHairSSSFrame evaluates LTC rect/disk/tube lights, Separable SSS bilateral pass, Marschner hair, and disposes cleanly", () => {
  const ctx = loadWave2AndPostfxSandbox();
  const hair = ctx.__gosx_scene3d_hair_sss_wgpu_api;
  const mock = createMockWebGPUDevice();

  // Verify bilateral SSS energy conservation in shader
  assert.match(hair.WGSL_SSS_SEPARABLE_CS, /wNorm \+= max\(k\.rgb, vec3f\(1e-5\)\);/);

  const areaLights = [
    { kind: "rect", position: [0, 3, 2], direction: [0, -0.5, -1], right: [1, 0, 0], up: [0, 1, 0], width: 2, height: 1, color: [1, 0.9, 0.8], intensity: 6 },
    { kind: "disk", position: [2, 2.5, 1], direction: [-1, -0.3, 0], radius: 0.75, color: [0.6, 0.85, 1], intensity: 4 },
    { kind: "tube", position: [-2, 2, 0], direction: [0, 1, 0], radius: 0.25, length: 3.0, color: [1, 0.4, 0.3], intensity: 5 },
  ];
  const packed = hair.packAreaLights(areaLights);
  assert.equal(packed.count, 3);
  const packedU32 = new Uint32Array(packed.buffer.buffer, packed.buffer.byteOffset, packed.buffer.length);
  assert.equal(packedU32[16 + 11], 1, "disk kind=1");
  assert.equal(packedU32[32 + 11], 2, "tube kind=2");

  const hdrTex = mock.device.createTexture({ label: "hdr-in", size: [128, 64, 1], format: "rgba16float", usage: 0x1c });
  const albedoTex = mock.device.createTexture({ label: "albedo", size: [128, 64, 1], format: "rgba8unorm", usage: 0x04 });
  const normTex = mock.device.createTexture({ label: "normal", size: [128, 64, 1], format: "rgba16float", usage: 0x04 });
  const depthTex = mock.device.createTexture({ label: "depth", size: [128, 64, 1], format: "depth32float", usage: 0x04 });
  const outTex = mock.device.createTexture({ label: "hair-color-rt", size: [128, 64, 1], format: "rgba16float", usage: 0x1c });

  const hairStrands = Array.from({ length: 24 }, (_, idx) => {
    const x = (idx - 12) * 0.02;
    return {
      points: [
        [x, 1.7, 0.0],
        [x, 1.5, 0.04],
        [x, 1.3, 0.09],
        [x, 1.1, 0.14],
      ],
      radius: 0.008,
    };
  });
  const encoder = mock.device.createCommandEncoder({ label: "hair-sss" });
  const res = hair.renderHairSSSFrame({
    device: mock.device,
    encoder,
    width: 128,
    height: 64,
    hdrColorView: hdrTex.createView(),
    albedoView: albedoTex.createView(),
    normalView: normTex.createView(),
    sssMaskView: albedoTex.createView(),
    depthView: depthTex.createView(),
    renderTargetView: outTex.createView(),
    depthTargetView: depthTex.createView(),
    areaLights,
    hairStrands,
    sssConfig: { enabled: true, profileWidth: 0.85 },
    host: { inlineTiming: true },
  });

  assert.equal(res.rendered, true);
  assert.equal(res.ltcLightsEvaluated, 3);
  assert.equal(res.sssExecuted, true);
  assert.equal(res.hairStrandsRendered, 24);
  assert.ok(res.hairVertices > 0 && res.hairIndices > 0);

  const labels = mock.recordedPasses.map((p) => p.label);
  assert.ok(labels.some((l) => l.includes("ltc-area")), "LTC area light pass executed");
  assert.ok(labels.some((l) => l.includes("sss-horiz")), "Separable SSS horizontal pass executed");
  assert.ok(labels.some((l) => l.includes("sss-vert")), "Separable SSS vertical pass executed");
  assert.ok(labels.some((l) => l.includes("marschner-hair") && mock.recordedPasses.find((p) => p.label === l)!.indexedDraws!.length > 0), "Marschner hair strand render pass drew indexed ribbons");
  assert.ok(mock.recordedPasses.every((p) => !p.hasTimestampWrites), "inlineTiming suppresses timestamps");

  hair.disposeHairSSSResources(mock.device);
  assert.ok(mock.createdTextures.some((t) => t.destroyed));
  assert.ok(mock.createdBuffers.some((b) => b.destroyed));
});

test("S3D-50 PBR diffuse-albedo entrypoints compile under Naga and stage selects them", () => {
  const src = readSceneRendererBackendSrc("webgpu");
  assert.match(src, /gosxLastDiffuseAlbedo: vec4f = vec4f\(0\.0, 0\.0, 0\.0, 1\.0\)/);
  assert.match(src, /gosxLastDiffuseAlbedo = vec4f\(albedo, 1\.0\)/);
  assert.match(src, /let frontAlbedo = albedo \* \(1\.0 - thin\.a\); let tint = thin\.rgb \* thin\.a;/);
  assert.match(src, /let envAlbedo = frontAlbedo \+ tint;/);
  assert.match(src, /gosxLastDiffuseAlbedo = vec4f\(frontAlbedo \* \(1\.0 - transmission\) \* max\(1\.0 - metalness, 0\.0039\), metalness \* 0\.5 \+ select\(2\.0, 0\.0, material\.receiveShadow != 0u\)\)/);
  for (const name of ["GosxNormalAlbedo", "fragmentMainNormalAlbedo", "fragmentMainNormalAlbedoDoubleSided", "GosxNormalSSSAlbedo", "fragmentMainNormalSSSAlbedo", "fragmentMainNormalSSSAlbedoDoubleSided", "fragmentMainNormalSSSDoubleSided"]) {
    assert.ok(src.includes(name), `${name} present in WGSL_PBR_FRAGMENT / stage dispatch`);
  }
  assert.match(src, /targetFormat\.diffuseAlbedo === true/);
  assert.match(src, /fragmentMainNormalSSSAlbedoDoubleSided/);
  const extracted = [];
  for (const rawLine of src.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const end = line.indexOf('",', 1);
    if (end < 0) continue;
    const wgsl = line.slice(1, end);
    if (wgsl.includes("GosxNormal") || wgsl.includes("fragmentMainNormal")) extracted.push(wgsl);
  }
  assert.ok(extracted.some((l) => l.includes("fn fragmentMainNormalAlbedo(")), "fragmentMainNormalAlbedo extracted from webgpu WGSL");
  assert.ok(extracted.some((l) => l.includes("fn fragmentMainNormalSSSAlbedo(")), "fragmentMainNormalSSSAlbedo extracted from webgpu WGSL");
  const snippet = [
    "struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) tangent: vec3f, @location(4) bitangent: vec3f, @location(5) @interpolate(flat) instanceColor: vec4f, };",
    "struct MaterialUniforms { pbrLobeMapMask: u32, unlit: u32, };",
    "@group(0) @binding(0) var<uniform> material: MaterialUniforms;",
    "var<private> gosxFrontFacing: bool = true;",
    "var<private> gosxLastNR: vec4f = vec4f(0.5, 0.5, 1.0, 0.5);",
    "var<private> gosxLastDiffuseAlbedo: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);",
    "fn gosxPBRColor(in: VertexOutput) -> vec4f { return vec4f(1.0); }",
    ...extracted,
  ].join("\n");
  const nagaBin = findNagaBinary();
  if (nagaBin) {
    validateWGSL(nagaBin, "s3d50-pbr-albedo", snippet);
  } else {
    assert.ok(snippet.length > 200, "WGSL snippet non-empty when naga is unavailable");
    assert.match(snippet, /fragmentMainNormalAlbedo/);
    assert.match(snippet, /fragmentMainNormalSSSAlbedo/);
  }
});

test("S3D-50 wgpuLazyCtx passes diffuseAlbedoView through as albedoView", () => {
  const ctx = loadWave2AndPostfxSandbox();
  const lazySrc = readWebGPULazyDispatchSource();
  const out = ts.transpileModule(lazySrc, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
    reportDiagnostics: true,
  });
  assert.equal(out.diagnostics?.length || 0, 0, "lazy dispatch transpile errors");
  vm.runInContext(out.outputText, ctx, { filename: "webgpu-lazy-feature-dispatch" });
  assert.equal(typeof ctx.wgpuLazyCtx, "function");
  const albedoView = { label: "diffuse-albedo-view" };
  const baseFrame = {
    bundle: { lights: [] },
    cam: { x: 0 },
    scaledW: 32, scaledH: 16, width: 32, height: 16,
    resolvedDepthView: {}, depthView: {}, normalRoughnessView: {}, sssMaskView: {},
    viewProj: [], invViewProj: [], cameraPos: [0, 0, 0],
  };
  const withAlb = ctx.wgpuLazyCtx({ device: {} }, {}, {}, { ...baseFrame, diffuseAlbedoView: albedoView }, null);
  assert.equal(withAlb.albedoView, albedoView);
  const withoutAlb = ctx.wgpuLazyCtx({ device: {} }, {}, {}, baseFrame, null);
  assert.equal(withoutAlb.albedoView, null);
});

test("S3D-50 gi-wgpu albedoSource diagnostics report gbuffer, fallback, and missing-disabled", () => {
  const ctx = loadWave2AndPostfxSandbox();
  const gi = ctx.__gosx_scene3d_gi_wgpu_api;
  assert.ok(gi && typeof gi.createController === "function");
  function controllerWith(extra: Record<string, unknown>) {
    const mock = createMockWebGPUDevice();
    const controller = gi.createController(mock.device, { config: { width: 16, height: 16, ...extra } });
    return { mock, controller };
  }
  {
    const { mock, controller } = controllerWith({});
    const encoder = mock.device.createCommandEncoder({ label: "gi-fallback" });
    assert.equal(controller.compositeHDR(encoder, {}), true, "fallback composite still runs for backward compatibility");
    assert.equal(controller.getStats().albedoSource, "fallback");
    assert.ok(mock.recordedPasses.some((p) => p.label.includes("gi-composite-hdr")));
    controller.dispose();
  }
  {
    const { mock, controller } = controllerWith({});
    const albTex = mock.device.createTexture({ label: "alb", size: [16, 16, 1], format: "rgba16float", usage: 0x14 });
    const encoder = mock.device.createCommandEncoder({ label: "gi-gbuffer" });
    assert.equal(controller.compositeHDR(encoder, { albedoView: albTex.createView({}) }), true);
    assert.equal(controller.getStats().albedoSource, "gbuffer");
    controller.dispose();
  }
  {
    const { mock, controller } = controllerWith({ requireAlbedo: true });
    const encoder = mock.device.createCommandEncoder({ label: "gi-missing" });
    assert.equal(controller.compositeHDR(encoder, {}), false, "composite is skipped when a required albedo is missing");
    assert.equal(controller.getStats().albedoSource, "missing-disabled");
    assert.ok(!mock.recordedPasses.some((p) => p.label.includes("gi-composite-hdr")), "no indirect diffuse composite dispatch when disabled");
    controller.dispose();
  }
  {
    const mock = createMockWebGPUDevice();
    const dummyTex = mock.device.createTexture({ label: "ext-hdr", size: [128, 64, 1], format: "rgba16float", usage: 0x1c });
    const depthTex = mock.device.createTexture({ label: "ext-depth", size: [128, 64, 1], format: "depth32float", usage: 0x04 });
    const normalTex = mock.device.createTexture({ label: "ext-norm", size: [128, 64, 1], format: "rgba16float", usage: 0x04 });
    const albTex = mock.device.createTexture({ label: "ext-alb", size: [128, 64, 1], format: "rgba16float", usage: 0x04 });
    const encoder = mock.device.createCommandEncoder({ label: "gi-frame-alb" });
    const res = gi.renderGIFrame({
      device: mock.device, encoder, width: 128, height: 64, scene: makeSampleScene(),
      depthView: depthTex.createView({}), normalView: normalTex.createView({}), albedoView: albTex.createView({}),
      hdrColorView: dummyTex.createView({}), hdrOutputView: dummyTex.createView({}), cameraPos: [0, 2, 5],
      config: { cascadeCount: 2, indirectStrength: 1 }, host: { inlineTiming: true },
    });
    assert.equal(res.rendered, true);
    assert.equal(res.albedoSource, "gbuffer", "renderGIFrame exposes albedoSource");
    assert.equal(res.giStats.albedoSource, "gbuffer");
    gi.disposeGIResources(mock.device);
  }
});

test("a shadow-casting area light that loses its shadow map is reported", () => {
  const ctx = loadWave2AndPostfxSandbox();
  const hair = ctx.__gosx_scene3d_hair_sss_wgpu_api;
  const warned: string[] = [];
  ctx.console = { ...console, warn: (message: string) => warned.push(message) };
  const lights = hair.areaShadowLights([{ kind: "directional" }, { kind: "directional" }], [{ id: "softbox", castShadow: true }]);
  hair.warnAreaShadows(lights, [-1, -1]); // no shadow pass yet
  hair.warnAreaShadows(lights, [0, 2]);
  assert.deepEqual(warned, []);
  hair.warnAreaShadows(lights, [0, 1]);
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /CastShadow of softbox is dropped/);
});
