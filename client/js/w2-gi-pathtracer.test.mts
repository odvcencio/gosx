import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scene3dDir = path.join(__dirname, "..", "runtime", "scene3d");

interface MockTextureDescriptor extends GPUTextureDescriptor { size: number[] | GPUExtent3DDict }
interface MockPipelineDescriptor extends GPUObjectDescriptorBase {
  compute: GPUProgrammableStage;
  layout?: { bindGroupLayouts?: object[] };
}
type UploadData = (ArrayBuffer & { buffer?: undefined }) | Uint8Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | Float32Array<ArrayBuffer>;
interface MockBuffer { label: string; size: number; usage: number; destroyed: boolean }
// The resource is a sampler, a texture view with the id of its texture, or a range of a buffer.
interface MockBindGroup { entries: { binding: number; resource: { buffer?: MockBuffer; offset?: number; _texId?: number } }[] }
interface RecordedWrite {
  buffer: MockBuffer; offset: number; byteLength: number;
  dataOffset?: number; size?: number; data: UploadData;
}
interface RecordedComputePass {
  label: string; hasTimestampWrites: boolean; ended: boolean;
  pipeline: { label: string } | null; bindGroups: MockBindGroup[];
  dispatches: number[][]; indirectDispatches: { buf: object; off: number }[];
}

function readScene3dFile(name: string) {
  return fs.readFileSync(path.join(scene3dDir, name), "utf8");
}

function createMockWebGPUDevice(limitsOverride: Record<string, number> = {}) {
  const createdBuffers: MockBuffer[] = [];
  const createdTextures: { label: string; width?: number; height?: number; destroyed: boolean }[] = [];
  const createdSamplers: object[] = [];
  const createdShaderModules: { label: string; code: string }[] = [];
  const createdComputePipelines: { label: string; compute: GPUProgrammableStage }[] = [];
  const recordedPasses: RecordedComputePass[] = [];
  const writes: RecordedWrite[] = [];
  let idSeq = 1;

  const device = checkGPUBindings({
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxComputeInvocationsPerWorkgroup: 256,
      ...limitsOverride,
    },
    queue: {
      writeBuffer(buffer: MockBuffer, offset: number, data: UploadData, dataOffset?: number, size?: number) {
        writes.push({ buffer, offset, byteLength: data?.byteLength ?? 0, dataOffset, size, data: data?.slice?.(0) });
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
      const sizeArr = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height, desc.size.depthOrArrayLayers || 1];
      const tex = {
        _id: idSeq++,
        label: desc.label || "",
        width: sizeArr[0],
        height: sizeArr[1],
        depthOrArrayLayers: sizeArr[2] || 1,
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
    createPipelineLayout(desc: { label?: string; bindGroupLayouts?: { entries: GPUBindGroupLayoutEntry[] }[] }) {
      let buffers = 0;
      for (const group of desc.bindGroupLayouts!) {
        for (const e of group.entries) if (e.buffer?.type?.endsWith("storage")) buffers++;
      }
      assert.ok(buffers <= device.limits.maxStorageBuffersPerShaderStage, `${desc.label} requires ${buffers} storage buffers`);
      return { _id: idSeq++, label: desc.label || "", bindGroupLayouts: desc.bindGroupLayouts || [] };
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      return { _id: idSeq++, label: desc.label || "", layout: desc.layout, entries: desc.entries || [] };
    },
    createComputePipeline(desc: MockPipelineDescriptor) {
      const pipe = {
        _id: idSeq++,
        label: desc.label || "",
        compute: desc.compute,
        getBindGroupLayout(groupIdx: number) {
          if (desc.layout && desc.layout.bindGroupLayouts) return desc.layout.bindGroupLayouts[groupIdx];
          return { _pipeId: pipe._id, groupIdx };
        },
      };
      createdComputePipelines.push(pipe);
      return pipe;
    },
    createCommandEncoder(desc?: GPUCommandEncoderDescriptor) {
      return {
        label: desc?.label || "",
        beginComputePass(passDesc?: GPUComputePassDescriptor) {
          const rec: RecordedComputePass = {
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
            setPipeline(p: { label: string }) { rec.pipeline = p; },
            setBindGroup(idx: number, bg: MockBindGroup) { rec.bindGroups[idx] = bg; },
            dispatchWorkgroups(x: number, y = 1, z = 1) { rec.dispatches.push([x, y, z]); },
            dispatchWorkgroupsIndirect(buf: object, off: number) { rec.indirectDispatches.push({ buf, off }); },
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
    recordedPasses,
    writes,
  };
}

function loadWave2Context(ml = false) {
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
    Uint8Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    Promise,
    Error,
    Map,
    Set,
    TextDecoder, AbortController,
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, MAP_READ: 4, VERTEX: 8, STORAGE: 16, COPY_SRC: 32, INDIRECT: 64 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, COPY_SRC: 0x1, TEXTURE_BINDING: 0x4, COPY_DST: 0x2, STORAGE_BINDING: 0x8 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const neural = ml ? ["neural-mll-wgpu.ts", "ml-shader-wgpu.ts", "neural-denoise-wgpu.ts"] : [];
  for (const file of [...neural, "bvh-refit.ts", "gpu-bvh-wgpu.ts", "gi-wgpu.ts", "pathtracer-wgpu.ts"]) {
    const src = readScene3dFile(file);
    const js = ts.transpileModule(src, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    vm.runInContext(js, ctx, { filename: file });
  }
  return sandbox;
}

test("new TypeScript modules compile with strict + noImplicitAny and zero diagnostics", () => {
  const files = [
    path.join(scene3dDir, "bootstrap-bridge.d.ts"),
    path.join(scene3dDir, "gpu-bvh-wgpu.ts"),
    path.join(scene3dDir, "gi-wgpu.ts"),
    path.join(scene3dDir, "pathtracer-wgpu.ts"),
  ];
  const program = ts.createProgram(files, {
    allowJs: false,
    lib: ["lib.dom.d.ts", "lib.es2022.d.ts"],
    module: ts.ModuleKind.None,
    noEmit: true,
    noImplicitAny: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(
    diagnostics.length,
    0,
    diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n")
  );
});

test("gpu-bvh-wgpu builds SAH BVH, round-trips binary pack, uploads storage buffers, and emits WGSL", () => {
  const win = loadWave2Context();
  const bvhApi = win.__gosx_scene3d_bvh_wgpu_api;
  assert.ok(bvhApi, "expected window.__gosx_scene3d_bvh_wgpu_api");
  assert.equal(bvhApi.MAGIC, 0x48564247);
  assert.equal(bvhApi.HEADER_BYTES, 64);
  assert.equal(bvhApi.NODE_STRIDE_BYTES, 32);
  assert.equal(bvhApi.TRI_STRIDE_BYTES, 48);
  assert.equal(bvhApi.SHADING_STRIDE_BYTES, 64);
  assert.equal(bvhApi.MATERIAL_STRIDE_BYTES, 96);

  const tris = [];
  for (let i = 0; i < 16; i++) {
    const x = (i - 8) * 1.5;
    tris.push({
      v0: [x, 0, 0],
      v1: [x + 1, 0, 0],
      v2: [x, 1, 0],
      materialIndex: i % 2,
      objectIndex: i,
    });
  }
  const mats = [
    { baseColor: [0.8, 0.2, 0.2], roughness: 0.3, metalness: 0.1 },
    { baseColor: [0.2, 0.8, 0.9], roughness: 0.1, transmission: 0.8, ior: 1.5, clearcoat: 0.6 },
  ];

  const packA = bvhApi.buildFromTriangles(tris, mats);
  const packB = bvhApi.buildFromTriangles(tris, mats);
  assert.equal(packA.triCount, 16);
  assert.equal(packA.materialCount, 2);
  assert.ok(packA.nodeCount >= 3);
  assert.equal(packA.digestHex, packB.digestHex);

  const encoded = bvhApi.encodePack(packA);
  assert.equal(encoded.byteLength % 16, 0);
  const decoded = bvhApi.decodePack(encoded);
  assert.equal(decoded.digestHex, packA.digestHex);
  assert.equal(decoded.nodeCount, packA.nodeCount);
  assert.equal(decoded.triCount, packA.triCount);

  const corrupt = new Uint8Array(encoded);
  corrupt[corrupt.length - 1] ^= 0xff;
  assert.throws(() => bvhApi.decodePack(corrupt), /digest mismatch/i);

  const wgsl = bvhApi.buildTraversalWGSL({ group: 0, baseBinding: 0, mode: "both" });
  assert.match(wgsl, /fn bvhTraceIndexedClosest\(/);
  assert.match(wgsl, /fn bvhTraceStacklessClosest\(/);
  assert.match(wgsl, /fn bvhTraceAnyHit\(/);
  assert.match(wgsl, /fn bvhSampleSurface\(/);

  const mock = createMockWebGPUDevice();
  const handle = bvhApi.upload(mock.device, encoded, { labelPrefix: "test-bvh-" });
  const stats = handle.stats();
  assert.equal(stats.triCount, 16);
  assert.ok(stats.totalBytes >= 64);

  const bg = handle.createBindGroup();
  assert.equal(bg.entries.length, 6);

  const mutable = handle.getPack();
  const maxX = Math.max(...tris.flatMap(t => [t.v0[0], t.v1[0], t.v2[0]]));
  mutable.triangles[0] = maxX + 99;
  const recomputed = bvhApi.refitFromTriangles(mutable, mutable.triangles);
  assert.equal(recomputed.worldMax[0], maxX + 100);
  assert.equal(recomputed.worldMax[1], 1);
  const oldDigest = mutable.digestHex;
  const bytes = handle.refitDirty(new Uint32Array([0, 0]));
  assert.ok(bytes >= 48 + 48 + 32 && bytes < mutable.nodes.byteLength + mutable.triangles.byteLength);
  assert.equal(handle.createBindGroup(), bg);
  assert.equal(handle.getPack().worldMax[0], maxX + 100);
  assert.notEqual(mutable.digestHex, oldDigest);
  assert.equal(mutable.digestHex, recomputed.digestHex);
  assert.deepEqual(Array.from(mutable.nodes), Array.from(recomputed.nodes));
  assert.equal(handle.refitDirty([]), 0);
  assert.equal(handle.refitDirty([0]), 48);

  // Small update reuses existing buffers; large update reallocates
  handle.update(packB);
  const countAfterReuse = mock.createdBuffers.length;
  assert.equal(countAfterReuse, 6);

  const bigger = bvhApi.buildFromTriangles([...tris, ...tris, ...tris], mats);
  handle.update(bigger);
  assert.ok(mock.createdBuffers.length > countAfterReuse);

  handle.dispose();
  assert.equal(handle.isDisposed(), true);
});

test("gi-wgpu executes DDGI + Radiance Cascades with octahedral round-trip and inlineTiming guard", () => {
  const win = loadWave2Context();
  const giApi = win.__gosx_scene3d_gi_wgpu_api;
  const bvhApi = win.__gosx_scene3d_bvh_wgpu_api;
  assert.ok(giApi, "expected window.__gosx_scene3d_gi_wgpu_api");

  // Octahedral encode/decode accuracy across all octants
  const dirs = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
    [0.57735, 0.57735, 0.57735], [-0.57735, -0.57735, 0.57735],
    [0.3, -0.8, 0.5196], [-0.4, 0.7, -0.5916],
  ];
  for (const [x, y, z] of dirs) {
    const len = Math.hypot(x, y, z);
    const nx = x / len, ny = y / len, nz = z / len;
    const [u, v] = giApi.octahedralEncode(nx, ny, nz);
    const [dx, dy, dz] = giApi.octahedralDecode(u, v);
    const dot = nx * dx + ny * dy + nz * dz;
    assert.ok(dot > 0.9999, `octahedral round-trip dot=${dot}`);
  }

  const mock = createMockWebGPUDevice();
  const bvh = bvhApi.upload(mock.device, bvhApi.buildFromTriangles([
    { v0: [-5, 0, -5], v1: [5, 0, -5], v2: [0, 0, 5] },
  ]));

  const gi = giApi.createController(mock.device, {
    bvh,
    host: { inlineTiming: true },
    config: {
      width: 320,
      height: 180,
      cascades: { cascadeCount: 4, baseProbeSpacing: 2, baseRaysPerProbe: 4 },
      ddgi: { gridDims: [4, 2, 4], raysPerProbe: 64 },
    },
  });

  const enc = mock.device.createCommandEncoder({ label: "gi-frame" });
  const tsWrites = {
    "ddgi-trace": { querySet: {}, beginningOfPassWriteIndex: 0 },
    "rc-trace-0": { querySet: {}, beginningOfPassWriteIndex: 2 },
    "gi-combine": { querySet: {}, beginningOfPassWriteIndex: 4 },
  };
  assert.equal(gi.update(enc, { timestampWrites: tsWrites }), true);
  assert.equal(gi.resolve(enc, { timestampWrites: tsWrites }), true);

  // Verify DDGI (3) + RC trace (4) + RC merge (3) + RC resolve (1) + GI combine (1) = 12 passes
  assert.equal(mock.recordedPasses.length, 12);
  for (const pass of mock.recordedPasses) {
    assert.equal(pass.ended, true);
    assert.equal(pass.hasTimestampWrites, false, `inlineTiming must suppress timestampWrites on ${pass.label}`);
    assert.ok(pass.dispatches.length > 0);
  }
  assert.ok(gi.outputView());
  assert.ok(gi.irradianceAtlasView());
  assert.ok(gi.distanceAtlasView());

  const beforeTexCount = mock.createdTextures.length;
  gi.resize(640, 360);
  assert.ok(mock.createdTextures.length > beforeTexCount);
  assert.equal(gi.getStats().width, 640);

  gi.dispose();
  bvh.dispose();
  assert.equal(gi.isDisposed(), true);
});

test("pathtracer-wgpu is opt-in desktop, runs wavefront + ReSTIR DI/GI + SVGF + progressive accumulation", () => {
  const win = loadWave2Context();
  const ptApi = win.__gosx_scene3d_pathtracer_wgpu_api;
  const bvhApi = win.__gosx_scene3d_bvh_wgpu_api;
  assert.ok(ptApi, "expected window.__gosx_scene3d_pathtracer_wgpu_api");

  const lowSpecMock = createMockWebGPUDevice({ maxStorageBuffersPerShaderStage: 4 });
  assert.equal(ptApi.isSupported(lowSpecMock.device), false);

  const mock = createMockWebGPUDevice();
  assert.equal(ptApi.isSupported(mock.device), true);
  assert.equal(ptApi.defaultConfig().enabled, false);

  const bvh = bvhApi.upload(mock.device, bvhApi.buildFromTriangles([
    { v0: [-4, 0, -4], v1: [4, 0, -4], v2: [0, 0, 4], materialIndex: 0 },
    { v0: [-1, 1, -1], v1: [1, 1, -1], v2: [0, 3, -1], materialIndex: 1 },
  ], [
    { baseColor: [0.8, 0.8, 0.8], roughness: 0.4 },
    { baseColor: [0.95, 0.98, 1.0], roughness: 0.05, transmission: 0.9, ior: 1.5, clearcoat: 0.8, sheen: 0.3 },
  ]));

  // Opt-out by default
  const disabledPT = ptApi.createController(mock.device, { bvh });
  assert.equal(disabledPT.render(mock.device.createCommandEncoder()), false);
  disabledPT.dispose();

  // Opt-in desktop path tracer
  const pt = ptApi.createController(mock.device, {
    bvh,
    host: { inlineTiming: true },
    lights: [
      { kind: "directional", direction: [0.3, -0.9, 0.2], color: [1, 0.95, 0.9], intensity: 4.0 },
      { kind: "point", position: [0, 3, 2], color: [0.5, 0.7, 1.0], intensity: 12.0, range: 20.0 },
    ],
    config: {
      enabled: true,
      width: 320,
      height: 180,
      maxBounces: 3,
      svgfIterations: 3,
      progressive: true,
    },
  });

  const enc = mock.device.createCommandEncoder({ label: "pt-frame-0" });
  const ok = pt.render(enc, {
    timestampWrites: {
      "pt-raygen": { querySet: {}, beginningOfPassWriteIndex: 0 },
      "pt-di-init": { querySet: {}, beginningOfPassWriteIndex: 2 },
    },
  });
  assert.equal(ok, true);
  assert.equal(pt.getStats().sampleCount, 1);
  assert.equal(pt.getStats().lightCount, 2);

  // Expected passes:
  // 1 raygen + 3 ReSTIR DI + 3*(prepIndirect + extend) + 2 ReSTIR GI + (1 svgfTemporal + 3 svgfAtrous) + 1 accumulate = 17
  assert.equal(mock.recordedPasses.length, 17);
  const indirectDispatches = mock.recordedPasses.filter((p) => p.indirectDispatches.length > 0);
  assert.equal(indirectDispatches.length, 3);
  for (const pass of mock.recordedPasses) {
    assert.equal(pass.ended, true);
    assert.equal(pass.hasTimestampWrites, false);
  }

  // Progressive accumulation advances on static frame and resets when cameraDirty=true
  pt.render(mock.device.createCommandEncoder());
  assert.equal(pt.getStats().sampleCount, 2);
  pt.render(mock.device.createCommandEncoder(), { cameraDirty: true });
  assert.equal(pt.getStats().sampleCount, 1);

  assert.match(ptApi.WGSL_PT_BSDF, /ptSheenLobe/);
  assert.match(ptApi.WGSL_PT_BSDF, /refract\(/);
  assert.match(ptApi.WGSL_PT_BSDF, /coatRough/);

  assert.ok(pt.outputView());
  assert.ok(pt.directView());
  assert.ok(pt.indirectView());

  pt.dispose();
  bvh.dispose();
  assert.equal(pt.isDisposed(), true);
});

test("the trained PT denoiser reads G-buffer data, shares history and skips SVGF", () => {
  const win = loadWave2Context(true);
  const mock = createMockWebGPUDevice();
  const pt = win.__gosx_scene3d_pathtracer_wgpu_api.createController(mock.device, {
    config: { enabled: true, width: 64, height: 48, samplesPerPixel: 2, svgf: true, neuralDenoise: true },
  });
  const render = () => pt.render(mock.device.createCommandEncoder({}));
  assert.equal(render(), true);
  assert.equal(pt.getStats().neuralDenoise, "waiting");
  assert.ok(mock.recordedPasses.some(p => p.label.endsWith("pt-svgf-temporal")));
  assert.ok(!mock.createdBuffers.some(b => b.label === "neural-denoise-weights"));
  const model = new URL("../../examples/gosx-docs/public/models/scene3d-ml/scene3d-neural-denoise-q8.mll", import.meta.url);
  assert.throws(() => pt.loadDenoiseWeights(new Uint8Array(4)), /container too small/);
  pt.loadDenoiseWeights(fs.readFileSync(model));
  const count = mock.createdTextures.length;
  mock.recordedPasses.length = 0;
  render();
  assert.equal(pt.getStats().neuralDenoise, "ready");
  assert.equal(pt.getStats().sampleCount, 2);
  assert.equal(mock.createdTextures.length, count);
  const denoise = () => mock.recordedPasses.filter(p => p.label === "neural-denoise-pass");
  assert.equal(denoise().length, 2);
  assert.ok(!mock.recordedPasses.some(p => p.label.includes("svgf")));
  const bound = (i: number, k: number) => denoise()[i]!.bindGroups[0].entries.find((e) => e.binding === k)!.resource;
  assert.match(bound(0, 3).buffer!.label, /gbuffer$/);
  assert.equal(bound(0, 0).offset, 256);
  assert.equal(bound(1, 0).offset, 0);
  assert.notEqual(bound(0, 1)._texId, bound(0, 7)._texId);
  assert.notEqual(bound(0, 2)._texId, bound(1, 2)._texId);
  assert.ok(bound(0, 6).buffer!.size < 1140 * 2);
  render(); render();
  assert.equal(denoise()[3]!.bindGroups[0], denoise()[5]!.bindGroups[0]);
  pt.resize(128, 96);
  render();
  assert.notEqual(bound(0, 3).buffer, bound(6, 3).buffer);
  pt.dispose(); pt.dispose();
  assert.ok(mock.createdBuffers.filter(b => b.label.startsWith("neural-denoise")).every(b => b.destroyed));
});

test("PT model fetch resets a converged tracer and aborts on disposal", async () => {
  const win = loadWave2Context(true);
  const mock = createMockWebGPUDevice();
  const model = fs.readFileSync(new URL("../../examples/gosx-docs/public/models/scene3d-ml/scene3d-neural-denoise-q8.mll", import.meta.url));
  let ready = 0, requests = 0, signal: AbortSignal | undefined;
  win.fetch = async (url: string, opts: { signal: AbortSignal }) => {
    assert.equal(url, "/m.mll");
    signal = opts.signal;
    requests++;
    return new Response(model);
  };
  const create = () => win.__gosx_scene3d_pathtracer_wgpu_api.createController(mock.device, {
    onResourceReady() { ready++; },
    config: { enabled: true, width: 8, height: 8, maxFrames: 1, neuralDenoise: true, denoiseModel: "/m.mll" },
  });
  const pt = create();
  pt.render(mock.device.createCommandEncoder({}));
  pt.render(mock.device.createCommandEncoder({}));
  assert.equal(requests, 1);
  assert.equal(pt.getStats().neuralDenoise, "loading");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pt.getStats().neuralDenoise, "ready", pt.getStats().neuralError);
  assert.equal(pt.getStats().sampleCount, 0);
  assert.equal(ready, 1);
  pt.dispose();
  const next = create();
  next.render(mock.device.createCommandEncoder({}));
  next.dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signal?.aborted, true);
  assert.equal(ready, 1);
});

test("path tracing batches sample uniforms, respects the sample limit and skips disabled histories", () => {
  const api = loadWave2Context().__gosx_scene3d_pathtracer_wgpu_api;
  const run = (enabled: boolean) => {
    const mock = createMockWebGPUDevice();
    const pt = api.createController(mock.device, { config: {
      width: 80, height: 64, enabled: true, samplesPerPixel: 2, maxFrames: 3, svgfIterations: 3,
      restirDI: enabled, restirGI: enabled, svgf: enabled, progressive: true,
    } });
    const render = () => pt.render(mock.device.createCommandEncoder({}));
    const uploads = () => mock.writes.filter(w => w.buffer.label.endsWith("params-full"));
    render();
    assert.equal(uploads().length, 1);
    assert.equal(pt.getStats().sampleCount, 2);
    const passes = mock.recordedPasses.filter(p => p.label.includes("pt-svgf-atrous-"));
    const offsets = passes.map(p => p.bindGroups[0].entries[0].resource.offset);
    assert.deepEqual(offsets, enabled ? [0, 1024, 2048, 512, 1536, 2560] : []);
    render();
    assert.equal(uploads().length, 2);
    assert.equal(pt.getStats().sampleCount, 3);
    render();
    assert.equal(uploads().length, 2);
    const labels = [...mock.createdBuffers, ...mock.createdTextures].map(r => r.label);
    for (const suffix of ["di-res-prev", "gi-res-prev", "gi-res-temp", "svgf-hist-a", "svgf-mom-b"]) {
      assert.equal(labels.some(name => name.endsWith(suffix)), enabled, suffix);
    }
    const bytes = mock.createdBuffers.reduce((n, b) => n + b.size, 0);
    pt.dispose();
    return bytes;
  };
  assert.ok(run(false) < run(true));
});

test("DDGI bounds the largest probe atlases, classifies from the trace and batches each frame upload", () => {
  const win = loadWave2Context();
  const mock = createMockWebGPUDevice();
  const bvhAPI = win.__gosx_scene3d_bvh_wgpu_api;
  const bvh = bvhAPI.upload(mock.device, bvhAPI.buildFromTriangles([
    { v0: [-2, 0, -2], v1: [2, 0, -2], v2: [0, 0, 2] },
  ]));
  const api = win.__gosx_scene3d_gi_wgpu_api;
  const gi = api.createController(mock.device, { bvh, config: {
    enabled: true, mode: "ddgi", width: 64, height: 64, ssrEnabled: true,
    ddgi: { gridDims: [32, 16, 32], raysPerProbe: 64, distanceProbeSize: 32 },
  } });
  const groups = new Set<MockBindGroup>();
  const render = () => {
    mock.recordedPasses.length = mock.writes.length = 0;
    assert.ok(gi.renderFrame(mock.device.createCommandEncoder({})));
    const trace = mock.recordedPasses.find((p) => p.label.endsWith("ddgi-trace"));
    assert.ok(trace);
    assert.equal(trace.dispatches.length, 2);
    assert.match(trace.pipeline!.label, /ddgi-classify$/);
    for (const pass of mock.recordedPasses) for (const group of pass.bindGroups) if (group) groups.add(group);
    for (const w of mock.writes) {
      assert.ok(w.offset + w.byteLength <= w.buffer.size, w.buffer.label);
    }
    assert.equal(mock.writes.filter((w) => w.byteLength === 224).length, 1);
    assert.equal(mock.writes.filter((w) => w.byteLength === 288).length, 1);
  };
  render(); render();
  const warmGroups = groups.size;
  render(); render();
  assert.equal(groups.size, warmGroups, "layouts, BVH and resource bind groups are reusable after both parities");
  assert.ok(mock.createdTextures.every((tex) => tex.width! <= 8192 && tex.height! <= 8192));
  const atlas = mock.createdTextures.find((t) => t.label.endsWith("ddgi-dist-a"));
  assert.deepEqual([atlas?.width, atlas?.height], [4352, 4352]);
  const metadata = mock.createdBuffers.find((b) => b.label.endsWith("ddgi-probes"));
  assert.equal(metadata?.size, 32 * 16 * 32 * 32);
  assert.ok(!mock.createdTextures.some((t) => t.label.includes("rc-a-")));
  gi.dispose();
  assert.equal(metadata?.destroyed, true);
  bvh.dispose();
});

// The traced passes must see what the rasterizer draws.
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1];
const corner = [0, 0, 0, 1, 0, 0, 0, 1, 0];
const facing = [0, 0, 1, 0, 0, 1, 0, 0, 1];
const near = (got: ArrayLike<number>, want: number[], name: string) =>
  want.forEach((w, i) => assert.ok(Math.abs(got[i]! - w) < 1e-5, `${name}: got ${Array.from(got)}, want ${want}`));

interface TracedCase { name: string; bundle: object; tris: number; v0: number[]; n0?: number[]; options?: { maxTriangles: number }; dropped?: number }
test("the traced tree holds each mesh where and how the rasterizer draws it", () => {
  const win = loadWave2Context();
  const api = win.__gosx_scene3d_bvh_wgpu_api;
  const tri = { id: "a", positions: corner, normals: facing };
  for (const c of [
    { name: "a normal with no y component keeps it", bundle: { meshObjects: [tri] }, v0: [0, 0, 0], n0: [0, 0, 1], tris: 1 },
    { name: "a model matrix places the mesh", bundle: { meshObjects: [{ ...tri, modelMatrix: moved }] }, v0: [5, 0, 0], tris: 1 },
    { name: "a world-baked mesh is read from the world streams", tris: 1, v0: [5, 0, 0], bundle: {
      worldMeshPositions: new Float32Array([5, 0, 0, 6, 0, 0, 5, 1, 0]),
      meshObjects: [{ id: "a", vertexOffset: 0, vertexCount: 3, _worldBakedMatrix: moved }] } },
    { name: "a skinned mesh is posed", tris: 1, v0: [5, 0, 0], bundle: { meshObjects: [{
      id: "a", vertices: { positions: corner, normals: facing, joints: new Array(12).fill(0), weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] },
      skin: { jointMatrices: new Float32Array(moved) } }] } },
    { name: "every instance is in the tree", tris: 2, v0: [0, 0, 0], bundle: {
      instancedMeshes: [{ id: "i", positions: corner, normals: facing, count: 2, transforms: [...identity, ...moved] }] } },
    { name: "MaxTriangles leaves whole meshes out", tris: 1, v0: [0, 0, 0], options: { maxTriangles: 1 }, dropped: 1,
      bundle: { meshObjects: [tri, { ...tri, id: "b", modelMatrix: moved }] } },
  ] satisfies TracedCase[]) {
    const sync = api.createSceneSync(createMockWebGPUDevice().device, c.options || {});
    const result = sync.sync(c.bundle);
    const pack = result.handle.getPack();
    assert.equal(pack.triCount, c.tris, c.name);
    assert.equal(result.droppedInstances || 0, c.dropped || 0, c.name);
    near(pack.triangles.slice(0, 3), c.v0, c.name);
    if (c.n0) near(pack.shading.slice(0, 3), c.n0, c.name);
    sync.dispose();
  }
});

test("RefitDynamic moves the bounds of the tree instead of building it again", () => {
  const api = loadWave2Context().__gosx_scene3d_bvh_wgpu_api;
  const scene = (matrix: number[]) => ({ meshObjects: [{ id: "a", positions: corner, modelMatrix: matrix }] });
  for (const refitDynamic of [false, true]) {
    const sync = api.createSceneSync(createMockWebGPUDevice().device, { refitDynamic });
    sync.sync(scene(identity));
    const result = sync.sync(scene(moved));
    assert.equal(result.tlasRebuilt, refitDynamic ? 0 : 1);
    near(result.handle.getPack().triangles.slice(0, 3), [5, 0, 0], `refit ${refitDynamic}`);
    near(result.handle.getPack().worldMin, [5, 0, 0], `refit ${refitDynamic}`);
  }
});

// What the test below reads of the shared tree that every traced feature uses. The API gives null when no feature traces.
interface TracedTree { geometryHash: string; handle: { getPack(): { triangles: Float32Array; digestHex: string } } }

// The digest reads every byte of the tree: 0.8 s for 200,000 triangles in Node.
// A digest that was already worked out does not see an edit made after it, so
// an edited tree whose digest is right was not hashed before the edit.
test("a frame with a moved mesh never hashes the whole tree", () => {
  const win = loadWave2Context();
  const api = win.__gosx_scene3d_bvh_wgpu_api;
  const meshObjects = (matrix: number[]) => [{ id: "a", positions: corner, normals: facing, modelMatrix: matrix }, { id: "b", positions: corner, normals: facing }];
  for (const refitDynamic of [false, true]) {
    for (const traced of ["gi", "pathTracer"]) {
      const mock = createMockWebGPUDevice(), owner = { device: mock.device }, name = `${traced}, refitDynamic ${refitDynamic}`;
      const hashes = new Set<string>();
      let tree!: TracedTree;
      for (const matrix of [identity, moved, moved]) {
        const bundle = { environment: { gpuBVH: { enabled: true, refitDynamic }, [traced]: { enabled: true } }, meshObjects: meshObjects(matrix) };
        tree = api.frame(owner, bundle);
        hashes.add(tree.geometryHash);
        const ctx = { owner, device: mock.device, bvh: tree.handle, bundle, width: 8, height: 8, viewProj: identity, invViewProj: identity, cameraPos: [0, 0, 4] };
        if (traced === "gi") win.__gosx_scene3d_gi_wgpu_api.renderGIFrame({ ...ctx, gi: { enabled: true } });
        else win.__gosx_scene3d_pathtracer_wgpu_api.renderPathTracerFrame({ ...ctx, pathTracer: { enabled: true } });
      }
      assert.equal(hashes.size, 2, `${name}: the hash changes with the move and only then`);
      const pack = tree.handle.getPack();
      pack.triangles[0] += 0.25;
      assert.equal(pack.digestHex, api.decodePack(api.encodePack(pack)).digestHex, name);
    }
  }
});

test("the traced lights carry the authored colours, cones and sizes", () => {
  const api = loadWave2Context().__gosx_scene3d_bvh_wgpu_api;
  // Float offsets of the uniform: count 0, ambient sky 4, light records from 48.
  const { data, count } = api.scene({ environment: { areaLights: [{ color: "#0000ff", intensity: 2, width: 2, height: 4, position: { x: 1 } }] } }, [
    { kind: "ambient", color: "#ff0000", intensity: 0.5 },
    { kind: "spot", color: "#00ff00", intensity: 3, x: 1, y: 2, z: 3, angle: 0.5, penumbra: 0.2, decay: 1.35 },
  ]);
  assert.equal(count, 2);
  near(data.slice(4, 7), [0.5, 0, 0], "ambient");
  near(data.slice(48, 52), [1, 2, 3, 3], "spot position and kind");
  near(data.slice(56, 60), [0, 3, 0, 1.35], "spot colour and decay");
  near(data.slice(60, 62), [Math.cos(0.5), Math.cos(0.4)], "spot cone");
  near(data.slice(72, 76), [1, 0, 0, 4], "area light");
  near(data.slice(80, 83), [0, 0, 2], "area colour");
});

test("lights past the 64th are reported once, and any change of the lights changes their hash", (t) => {
  const warned: string[] = [];
  t.mock.method(console, "warn", (text: string) => warned.push(text));
  const api = loadWave2Context().__gosx_scene3d_bvh_wgpu_api;
  const lights = Array.from({ length: 70 }, (_, i) => ({ kind: "point", x: i, intensity: 1 }));
  assert.equal(api.scene({}, lights).count, 64);
  assert.equal(api.scene({}, lights).count, 64);
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /first 64 lights; 6 are left out/);
  const few = lights.slice(0, 3), hash = api.scene({}, few).hash;
  assert.equal(api.scene({}, few).hash, hash);
  for (const change of [{ x: 0.001 }, { intensity: 1.0001 }, { color: "#fffffe" }]) {
    assert.notEqual(api.scene({}, [{ ...few[0], ...change }, few[1], few[2]]).hash, hash, JSON.stringify(change));
  }
});

test("the traced lights have the shapes, fades and probe light of the forward pass", () => {
  const api = loadWave2Context().__gosx_scene3d_bvh_wgpu_api;
  const areaLights = [
    { kind: "disk", radius: 0.5, width: 8, height: 8 }, // a radius wins over the sizes
    { kind: "tube", width: 3, radius: 0.1, height: 9, normal: { x: 1 } },
    { kind: "tube", width: 3, height: 0.2 }, // the height of a tube is its radius
    { kind: "rect", color: "#808080" },
  ];
  const probe = Float32Array.from({ length: 28 }, (_, i) => i);
  const { data, count } = api.scene({ environment: { areaLights } }, [], probe);
  assert.equal(count, 4);
  const record = (i: number, at: number) => Array.from(data.slice(48 + i * 24 + at, 51 + i * 24 + at)) as number[];
  near([Math.hypot(...record(0, 16)), Math.hypot(...record(0, 20))], [0.5, 0.5], "disk radius");
  near([...record(1, 16).map(Math.abs), Math.hypot(...record(1, 20))], [0, 0, 1.5, 0.1], "a tube that faces along X lies along Z");
  near([...record(2, 16), Math.hypot(...record(2, 20))], [1.5, 0, 0, 0.2], "tube without a radius");
  near(record(3, 8), Array(3).fill(Math.pow(128 / 255, 2.2)), "an area light's CSS colour is sRGB in every light model");
  near(Array.from(data.slice(20, 48)) as number[], Array.from(probe), "probe light");
  // A range shortens the authored decay, it does not replace it.
  assert.match(api.SCENE_WGSL, /atten \*= ratio \* ratio;/);
  assert.match(api.SCENE_WGSL, /pow\(max\(centre, 1\.0\), 2\.0 - l\.colorDecay\.w\)/);
});

test("GI knows its mode names, warns once about others and follows a live Hysteresis", () => {
  const win = loadWave2Context();
  const warned: string[] = [];
  win.console = { ...console, warn: (m: string) => warned.push(m) };
  const api = win.__gosx_scene3d_gi_wgpu_api;
  const mock = createMockWebGPUDevice();
  for (const [mode, want] of [["", "hybrid"], ["ddgi", "ddgi"], ["radiance-cascades", "rc"], ["radiance-cascades+ddgi", "hybrid"], ["probes", "hybrid"], ["probes", "hybrid"]]) {
    const gi = api.createController(mock.device, { config: { enabled: true, mode } });
    assert.equal(gi.getConfig().mode, want, mode);
    gi.dispose();
  }
  assert.equal(warned.length, 1, warned.join("\n"));

  const frame = (hysteresis: number) => {
    mock.writes.length = 0;
    api.renderGIFrame({ device: mock.device, width: 32, height: 24, gi: { enabled: true, hysteresis } });
    const params = mock.writes.find(w => w.data?.byteLength >= 224 && /gi/.test(w.buffer.label) && /params|uniform/.test(w.buffer.label));
    assert.ok(params, mock.writes.map(w => w.buffer.label).join());
    return new Float32Array(params.data.buffer || params.data)[39];
  };
  near([frame(0.5)!], [0.5], "first frame");
  near([frame(0.9)!], [0.9], "after a live change");
});

test("NeuralDenoise without a model says so once", () => {
  const win = loadWave2Context();
  const warned: string[] = [];
  win.console = { ...console, warn: (m: string) => warned.push(m) };
  const mock = createMockWebGPUDevice();
  const pt = win.__gosx_scene3d_pathtracer_wgpu_api.createController(mock.device, { config: { enabled: true, width: 8, height: 8, neuralDenoise: true } });
  pt.render(mock.device.createCommandEncoder({}));
  pt.render(mock.device.createCommandEncoder({}));
  assert.equal(warned.length, 1, warned.join("\n"));
  assert.match(warned[0]!, /DenoiseModel/);
  assert.match(pt.getStats().neuralError, /DenoiseModel/);
});

test("the traced sheen has the strength the rasterizer gives it", () => {
  const api = loadWave2Context().__gosx_scene3d_bvh_wgpu_api;
  for (const c of [
    { material: { sheen: 0.25, sheenColor: [1, 0.5, 0] }, want: [0.25, 0.125, 0] },
    { material: { sheenColor: [1, 0.5, 0] }, want: [1, 0.5, 0] },
    { material: { sheen: 0.25 }, want: [0.25, 0.25, 0.25] },
    { material: { sheen: 0.8, sheenColor: [0, 0, 0] }, want: [0, 0, 0] },
    { material: {}, want: [0, 0, 0] },
  ]) {
    const sync = api.createSceneSync(createMockWebGPUDevice().device, {});
    const pack = sync.sync({ materials: [c.material], meshObjects: [{ id: "a", positions: corner }] }).handle.getPack();
    near(pack.materials.slice(16, 19), c.want, JSON.stringify(c.material));
    sync.dispose();
  }
});

test("a disposed path tracer leaves no texture behind", () => {
  const win = loadWave2Context();
  const mock = createMockWebGPUDevice();
  const pt = win.__gosx_scene3d_pathtracer_wgpu_api.createController(mock.device, { config: { enabled: true, width: 8, height: 8 } });
  pt.render(mock.device.createCommandEncoder({}));
  pt.dispose();
  assert.deepEqual(mock.createdTextures.filter((t) => !t.destroyed).map((t) => t.label), []);
});

test("the shared tree is kept only while a traced feature reads it", () => {
  const api = loadWave2Context().__gosx_scene3d_bvh_wgpu_api;
  const owner = { device: createMockWebGPUDevice().device };
  const bundle = (environment: object) => ({ environment, meshObjects: [{ id: "a", positions: corner }] });
  const tree = { enabled: true };
  assert.equal(api.frame(owner, bundle({ gpuBVH: tree })), null, "nothing traces");
  assert.equal(api.frame(owner, bundle({ gpuBVH: tree, gi: { enabled: true } })).triCount, 1, "gi");
  assert.equal(api.frame(owner, bundle({ gpuBVH: tree, pathTracer: { enabled: true } })).triCount, 1, "path tracer");
  assert.equal(api.frame(owner, bundle({ gpuBVH: tree, gi: { enabled: false } })), null, "gi off again");
});
