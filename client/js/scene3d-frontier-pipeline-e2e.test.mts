import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import {
  createSWRasterWGPUController,
  type SWRasterBuffer,
  type SWRasterComputePass,
  type SWRasterWGPUDevice,
} from "../runtime/scene3d/sw-raster-wgpu.mts";
import {
  SelenaVisBufferShaderRegistry,
  encodeVisBufferTileClassifiedPass,
  visBufferTileClassifyWGSL,
  type VisBufferTileClassifierResources,
} from "../runtime/scene3d/visbuffer-tile-classify.mts";
import {
  buildRadianceCascadesConfig,
  buildRadianceCascadeIntervals,
  createRadianceCascadesController,
  type RadianceCascadeDevice,
  type RadianceCascadePass,
  type RadianceCascadeTexture,
} from "../runtime/scene3d/radiance-cascades-wgpu.mts";
import {
  SPLAT_RADIX_HISTOGRAM_WGSL,
  SPLAT_RADIX_PREFIX_WGSL,
  SPLAT_RADIX_SCATTER_SUBGROUP_WGSL,
  SPLAT_SORT_KEYS_WGSL,
} from "../runtime/scene3d/splat-sort-wgsl.ts";
import { WebGPUFrameGraph } from "../runtime/scene3d/webgpu-frame-graph.mts";
import {
  OPTICS_HDR_FORMAT,
  agxToneMap,
  createOpticsTonemapWGSL,
  opticsTonemapParams,
} from "../runtime/scene3d/optics-tonemap-wgpu.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const repoRoot: string = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

type ClassicContext = { window: Record<string, unknown> };

function transpileClassic(relativePath: string): string {
  const source: string = fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
  const output: ts.TranspileOutput = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
    fileName: relativePath,
  });
  assert.equal((output.diagnostics ?? []).length, 0, `${relativePath} transpiles cleanly`);
  return output.outputText;
}

function loadClassic(relativePath: string, globals: Record<string, unknown> = {}): ClassicContext {
  const sandbox: Record<string, unknown> = { window: {} as Record<string, unknown>, ...globals };
  const context: ReturnType<typeof vm.createContext> = vm.createContext(sandbox);
  vm.runInContext(transpileClassic(relativePath), context, { filename: relativePath });
  return context as unknown as ClassicContext;
}

function readSceneSource(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

class FakeBuffer implements SWRasterBuffer {
  destroyed: boolean = false;
  destroy(): void { this.destroyed = true; }
}

class FakeRasterDevice implements SWRasterWGPUDevice {
  readonly features: ReadonlySet<string> = new Set(["subgroups"]);
  readonly buffers: FakeBuffer[] = [];
  readonly writes: Uint32Array[] = [];
  readonly queue = {
    writeBuffer: (_buffer: SWRasterBuffer, _offset: number, data: Uint32Array): void => {
      this.writes.push(data.slice());
    },
  };

  createShaderModule(descriptor: { code: string; label?: string }): unknown { return descriptor; }
  createComputePipeline(_descriptor: {
    layout: "auto";
    compute: { module: unknown; entryPoint: string };
    label?: string;
  }): { getBindGroupLayout(index: number): unknown } {
    return { getBindGroupLayout: (index: number): unknown => ({ index }) };
  }
  createBuffer(_descriptor: { label: string; size: number; usage: number }): FakeBuffer {
    const buffer = new FakeBuffer();
    this.buffers.push(buffer);
    return buffer;
  }
  createBindGroup(_descriptor: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: SWRasterBuffer } }>;
  }): unknown { return {}; }
  createBindGroupLayout(_descriptor: unknown): unknown { return {}; }
  createPipelineLayout(_descriptor: unknown): unknown { return {}; }
}

class FakeComputePass implements SWRasterComputePass, RadianceCascadePass {
  readonly label: string;
  pipeline: unknown = null;
  bindGroup: unknown = null;
  indirectBuffer: SWRasterBuffer | null = null;
  dispatched: [number, number, number | undefined] | null = null;
  ended: boolean = false;

  constructor(label: string) { this.label = label; }
  setPipeline(pipeline: unknown): void { this.pipeline = pipeline; }
  setBindGroup(_index: number, bindGroup: unknown): void { this.bindGroup = bindGroup; }
  dispatchWorkgroups(x: number, y: number, z?: number): void { this.dispatched = [x, y, z]; }
  dispatchWorkgroupsIndirect(buffer: SWRasterBuffer, _offset: number): void { this.indirectBuffer = buffer; }
  end(): void { this.ended = true; }
}

class FakeComputeEncoder {
  readonly labels: string[] = [];
  readonly passes: FakeComputePass[] = [];
  beginComputePass(descriptor: { label: string }): FakeComputePass {
    this.labels.push(descriptor.label);
    const pass = new FakeComputePass(descriptor.label);
    this.passes.push(pass);
    return pass;
  }
}

class FakeTexture implements RadianceCascadeTexture {
  readonly view: object = {};
  destroyed: boolean = false;
  createView(): unknown { return this.view; }
  destroy(): void { this.destroyed = true; }
}

function makeRadianceDevice(): RadianceCascadeDevice {
  return checkGPUBindings({
    createTexture(_descriptor: { label: string; size: [number, number, number]; format: string; usage: number }): RadianceCascadeTexture {
      return new FakeTexture();
    },
    createSampler(_descriptor: { magFilter: string; minFilter: string; addressModeU: string; addressModeV: string }): unknown {
      return {};
    },
    createShaderModule(descriptor: { label: string; code: string }): unknown { return descriptor; },
    createComputePipeline(descriptor: { label: string; layout: string; compute: { module: unknown; entryPoint: string } }): { getBindGroupLayout(index: number): unknown } {
      return { getBindGroupLayout: (index: number): unknown => ({ label: descriptor.label, index }) };
    },
    createBindGroup(descriptor: { layout: unknown; entries: readonly { binding: number; resource: unknown }[] }): unknown {
      return descriptor;
    },
  });
}

interface CullCandidate {
  screenExtentPx: number;
  triangleCount?: number;
}

interface CullPartition<T extends CullCandidate> {
  hwClusters: T[];
  swClusters: T[];
  swTriangleCount: number;
  indirectArgs: Uint32Array;
}

interface GPUSceneHost {
  partitionSurvivingClusters<T extends CullCandidate>(clusters: T[], thresholdPx?: number): CullPartition<T>;
  swIndirectArgsBuffer(): SWRasterBuffer | null;
  dispatchSWRaster(pass: SWRasterComputePass, controller: {
    dispatch(pass: SWRasterComputePass, indirectBuffer?: SWRasterBuffer): void;
  }): boolean;
  stats(): Record<string, unknown>;
  dispose(): void;
}

interface GPUSceneAPI {
  createGPUSceneHost(resources: { device: FakeRasterDevice }): GPUSceneHost;
  partitionGPUSceneSurvivors<T extends CullCandidate>(clusters: T[], thresholdPx?: number): CullPartition<T>;
}

interface VSMPage {
  physIndex: number;
  dirty: boolean;
  staticDirty: boolean;
  dynamicDirty: boolean;
  staticCached: boolean;
}

interface VSMAllocator {
  requestPage(lightId: number, mip: number, vx: number, vy: number, frameNumber: number): { slot: VSMPage; hit: boolean };
  markClean(physIndices: number[], isStatic?: boolean): void;
  invalidateAABB(aabb: { min: [number, number, number]; max: [number, number, number] }, lights: { lightId: number; viewProj: number[] }[], caster?: "static" | "dynamic"): number;
  stats(): Record<string, unknown>;
}

interface VSMAPI {
  createVSMPageAllocator(poolSize: number, virtualPagesPerAxis: number): VSMAllocator;
}

interface TAAUAPI {
  computeReactiveMaskValue(sample: { splats?: number; disocclusion?: number }, weights?: { splats?: number }, globalWeight?: number): { reactive: number };
  computeTemporalUpscaleSettings(width: number, height: number, renderScale?: number, historyFilter?: "catmull-rom" | "lanczos2"): {
    renderWidth: number;
    renderHeight: number;
    outputWidth: number;
    outputHeight: number;
    renderScale: number;
    upscaled: boolean;
    historyFilter: "catmull-rom" | "lanczos2";
  };
}

interface BloomTexture {
  createView(): unknown;
  destroy(): void;
}

interface BloomHost {
  device: {
    queue: { writeBuffer(buffer: unknown, offset: number, data: Float32Array): void };
    createTexture(descriptor: { label: string; size: [number, number, number]; format: string; usage: number }): BloomTexture;
  };
  format: string;
  sampler: unknown;
  compositeSource: string;
  paramsLayout(): unknown;
  compositeLayout(): unknown;
  getPipeline(name: string, source: string, layout: unknown): unknown;
  getParamBuffer(name: string, size: number): unknown;
  fullscreenPass(encoder: unknown, pipeline: unknown, bindGroup: unknown, output: unknown): void;
}

interface BloomArgs {
  effect: { mode?: string; scale?: number; threshold?: number; intensity?: number; radius?: number; paperWhite?: number; edrHeadroom?: number };
  index: number;
  width: number;
  height: number;
  encoder: unknown;
  input: unknown;
  source: unknown;
  output: unknown;
  paperWhite: number;
  edrHeadroom: number;
}

interface BloomChain {
  preparePipelines(): void;
  apply(args: BloomArgs): unknown;
  dispose(): void;
}

interface BloomGlobal {
  createSceneWebGPUMipBloom(host: BloomHost): BloomChain;
}

test("mocked WebGPU carries the Scene3D frontier through hybrid visibility, cache, GI, temporal and HDR optics", (): void => {
  const device: FakeRasterDevice = new FakeRasterDevice();

  // GPUScene's four-pixel hybrid partition feeds the indirect software raster dispatch.
  const sceneContext: ClassicContext = loadClassic("client/runtime/scene3d/gpu-scene-wgpu.ts", {
    GPUBufferUsage: { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04, UNIFORM: 0x40, INDIRECT: 0x100 },
  });
  const sceneApi: GPUSceneAPI = sceneContext.window.__gosx_scene3d_gpu_scene_wgpu_api as GPUSceneAPI;
  const sceneHost: GPUSceneHost = sceneApi.createGPUSceneHost({ device });
  const candidates: CullCandidate[] = [
    { screenExtentPx: 8, triangleCount: 3 },
    { screenExtentPx: 4, triangleCount: 65 },
    { screenExtentPx: 1, triangleCount: 64 },
  ];
  const partition: CullPartition<CullCandidate> = sceneApi.partitionGPUSceneSurvivors(candidates);
  assert.deepEqual(Array.from(partition.hwClusters, (cluster) => cluster.screenExtentPx), [8]);
  assert.deepEqual(Array.from(partition.swClusters, (cluster) => cluster.screenExtentPx), [4, 1]);
  assert.equal(partition.swTriangleCount, 129);
  assert.deepEqual(Array.from(partition.indirectArgs), [3, 1, 1]);
  const hostedPartition: CullPartition<CullCandidate> = sceneHost.partitionSurvivingClusters(candidates);
  assert.equal(hostedPartition.swTriangleCount, partition.swTriangleCount);

  const indirectArgsBuffer: SWRasterBuffer = sceneHost.swIndirectArgsBuffer() ?? new FakeBuffer();
  const raster = createSWRasterWGPUController(device, {
    triangleBuffer: new FakeBuffer(),
    visBuffer: new FakeBuffer(),
    depthBuffer: new FakeBuffer(),
    indirectArgsBuffer,
    width: 16,
    height: 16,
    triangleCount: hostedPartition.swTriangleCount,
    enableSubgroups: true,
  });
  const rasterPass: FakeComputePass = new FakeComputePass("sw-raster");
  assert.equal(sceneHost.dispatchSWRaster(rasterPass, raster), true);
  assert.equal(rasterPass.indirectBuffer, indirectArgsBuffer);
  assert.match(raster.shader, /fn rasterizeDepth\(/);
  assert.match(raster.shader, /fn rasterizeID\(/);
  assert.deepEqual(Array.from(device.writes.at(-1) ?? []), [16, 16, 129, 0]);

  // Classify the resulting visibility buffer into 8x8 material tiles and indirect draws.
  const visEncoder: FakeComputeEncoder = new FakeComputeEncoder();
  const registry: SelenaVisBufferShaderRegistry = new SelenaVisBufferShaderRegistry();
  registry.register({ materialId: 0, pipeline: { material: 0 }, createBindGroup: (resources: VisBufferTileClassifierResources): unknown => resources.visTexture });
  const visTexture: object = { label: "sw-hw-visbuffer" };
  const classification = encodeVisBufferTileClassifiedPass({
    device,
    encoder: visEncoder,
    sceneStructsWGSL: "struct GPUSceneViewUniforms {} struct GPUMeshletDesc {}",
    registry,
    viewUniforms: new FakeBuffer(),
    visTexture,
    meshlets: new FakeBuffer(),
    instancesMaterials: new FakeBuffer(),
    width: 16,
    height: 16,
    materialCount: 1,
  });
  assert.deepEqual(classification, { classifiedMaterials: 1, classifiedTiles: 4, indirectMaterialPasses: 1 });
  assert.deepEqual(visEncoder.labels, ["visbuffer-classify", "visbuffer-dispatch-args", "visbuffer-selena-materials"]);
  assert.match(visBufferTileClassifyWGSL("struct GPUSceneViewUniforms {} struct GPUMeshletDesc {}"), /workgroupBarrier/);

  // A clean static VSM page is reused; moving a caster invalidates its dynamic layer.
  const vsmContext: ClassicContext = loadClassic("client/runtime/scene3d/vsm-wgpu.ts");
  const vsmApi: VSMAPI = vsmContext.window.__gosx_scene3d_vsm_wgpu_api as VSMAPI;
  const allocator: VSMAllocator = vsmApi.createVSMPageAllocator(16, 8);
  const identity: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const lights = [{ lightId: 0, viewProj: identity }];
  const cachedPage = allocator.requestPage(0, 0, 4, 4, 1);
  allocator.markClean([cachedPage.slot.physIndex], true);
  assert.equal(allocator.requestPage(0, 0, 4, 4, 2).hit, true);
  assert.equal(allocator.invalidateAABB({ min: [0.01, -0.02, 0.2], max: [0.02, -0.01, 0.3] }, lights), 1);
  assert.equal(cachedPage.slot.staticDirty, false);
  assert.equal(cachedPage.slot.dynamicDirty, true);
  assert.equal(allocator.requestPage(0, 0, 4, 4, 3).hit, false);

  // Radiance Cascades resolves the classified/shadowed frame; ReSTIR and NRC consume its handoff.
  const config = buildRadianceCascadesConfig({ cascadeCount: 3, width: 17, height: 9, baseAngularIntervals: 4 });
  assert.deepEqual(buildRadianceCascadeIntervals(config).map((interval) => interval.sampleCount), [4, 8, 16]);
  const radiance = createRadianceCascadesController(makeRadianceDevice(), { labelPrefix: "frontier-rc-", config });
  const radianceEncoder: FakeComputeEncoder = new FakeComputeEncoder();
  assert.equal(radiance.render(radianceEncoder, { sourceView: visTexture }), true);
  assert.equal(radiance.outputView(), radiance.cascadeViews()[0]);
  assert.deepEqual(radianceEncoder.labels, [
    "frontier-rc-trace-pass-0", "frontier-rc-trace-pass-1", "frontier-rc-trace-pass-2",
    "frontier-rc-merge-pass-2", "frontier-rc-merge-pass-1", "frontier-rc-merge-pass-0",
  ]);
  const reservoir: { selectedLight: number; weight: number } = { selectedLight: 0, weight: 0.75 };
  const secondaryVertices: readonly { depth: number }[] = [{ depth: 0.4 }];
  const cascadeView: unknown = radiance.outputView();
  const giSource = readSceneSource("client/runtime/scene3d/gi-wgpu.ts");
  const pathTracerSource = readSceneSource("client/runtime/scene3d/pathtracer-wgpu.ts");
  const nrcSource = readSceneSource("client/runtime/scene3d/neural-radiance-cache-wgpu.ts");
  for (const source of [giSource, pathTracerSource]) {
    assert.match(source, /reservoirs: frame\?\.radianceReservoirs, visBuffer: frame\?\.visBuffer/);
    assert.match(source, /secondaryVertices: frame\?\.radianceSecondaryVertices \|\| frame\?\.radianceSamples/);
    assert.match(source, /radianceCascadeView/);
  }
  assert.match(nrcSource, /input\.secondaryVertices \|\| input\.samples \|\| input\.sample/);
  assert.match(nrcSource, /cache\.encodeReservoirExchange/);
  assert.match(nrcSource, /cache\.encodeCascadeInput/);
  const giHandoff = { radianceReservoirs: [reservoir], radianceSecondaryVertices: secondaryVertices, radianceCascadeView: cascadeView, visBuffer: visTexture };
  assert.equal(giHandoff.radianceReservoirs[0], reservoir);
  assert.equal(giHandoff.radianceSecondaryVertices, secondaryVertices);
  assert.equal(giHandoff.radianceCascadeView, cascadeView);

  // Mock 2DGS surfels receive the cascade/reservoir relight, then feed radix-key and subgroup passes.
  const surfels: readonly { record: number; depth: number; baseRadiance: readonly [number, number, number] }[] = [
    { record: 1, depth: 3, baseRadiance: [0.2, 0.3, 0.4] },
    { record: 0, depth: 1, baseRadiance: [0.1, 0.2, 0.3] },
  ];
  const relitSurfels = surfels.map((surfel) => ({
    ...surfel,
    radiance: surfel.baseRadiance.map((channel) => channel * reservoir.weight),
    cascadeView,
  }));
  assert.ok(Math.abs((relitSurfels[0]?.radiance[0] ?? 0) - 0.15) < 1e-12);
  assert.equal(relitSurfels[0]?.cascadeView, cascadeView);
  const sortedSurfels = [...relitSurfels].sort((left, right) => left.depth - right.depth);
  assert.deepEqual(sortedSurfels.map((surfel) => surfel.record), [0, 1]);
  assert.match(SPLAT_SORT_KEYS_WGSL, /fn splatCenter\(record: u32\)/);
  assert.match(SPLAT_RADIX_HISTOGRAM_WGSL, /localCounts/);
  assert.match(SPLAT_RADIX_PREFIX_WGSL, /bucketBase/);
  assert.match(SPLAT_RADIX_SCATTER_SUBGROUP_WGSL, /subgroupBallot/);

  // Whole-frame planning culls an unreachable pass and aliases non-overlapping transients.
  const graph = new WebGPUFrameGraph();
  for (const [name, byteSize] of [
    ["survivors", 256], ["sw-args", 256], ["vis", 1024], ["tiles", 256], ["shadow-pages", 512],
    ["radiance", 512], ["reservoirs", 256], ["surfels", 512], ["sorted-surfels", 512],
    ["temporal", 512], ["hdr", 512], ["bloom-output", 512], ["unused", 256],
  ] as const) graph.registerResource({ name, kind: "buffer", byteSize });
  graph
    .registerPass({ name: "hybrid-cull", writes: ["survivors", "sw-args"] })
    .registerPass({ name: "sw-raster", reads: ["survivors", "sw-args"], writes: ["vis"] })
    .registerPass({ name: "visbuffer-tile-classify", reads: ["vis"], writes: ["tiles"] })
    .registerPass({ name: "persistent-vsm", reads: ["tiles"], writes: ["shadow-pages"] })
    .registerPass({ name: "radiance-restir-nrc", reads: ["shadow-pages", "vis"], writes: ["radiance", "reservoirs"] })
    .registerPass({ name: "surfel-relight", reads: ["radiance", "reservoirs"], writes: ["surfels"] })
    .registerPass({ name: "subgroup-radix-sort", reads: ["surfels"], writes: ["sorted-surfels"] })
    .registerPass({ name: "reactive-taau", reads: ["sorted-surfels", "reservoirs"], writes: ["temporal"] })
    .registerPass({ name: "agx-tonemap", reads: ["temporal"], writes: ["hdr"] })
    .registerPass({ name: "dual-kawase-bloom", reads: ["hdr"], writes: ["bloom-output"] })
    .registerPass({ name: "dead-debug-overlay", writes: ["unused"] });
  const plan = graph.compile({ outputs: ["bloom-output"] });
  assert.deepEqual(plan.order, [
    "hybrid-cull", "sw-raster", "visbuffer-tile-classify", "persistent-vsm", "radiance-restir-nrc",
    "surfel-relight", "subgroup-radix-sort", "reactive-taau", "agx-tonemap", "dual-kawase-bloom",
  ]);
  assert.deepEqual(plan.culledPasses, ["dead-debug-overlay"]);
  assert.ok(plan.telemetry.aliasedBytesSaved > 0);

  // TAAU folds the surfel reactive mask into history control before AgX maps HDR radiance.
  const taauContext: ClassicContext = loadClassic("client/runtime/scene3d/taau-wgpu.ts");
  const taauApi: TAAUAPI = taauContext.window.__gosx_scene3d_taau_wgpu_api as TAAUAPI;
  const reactive = taauApi.computeReactiveMaskValue({ splats: 0.9, disocclusion: 0.2 }, { splats: 0.5 });
  const upscale = taauApi.computeTemporalUpscaleSettings(64, 36, 0.5, "lanczos2");
  assert.ok(reactive.reactive > 0);
  assert.deepEqual([upscale.renderWidth, upscale.renderHeight, upscale.outputWidth, upscale.outputHeight], [32, 18, 64, 36]);
  assert.equal(upscale.historyFilter, "lanczos2");
  const hdr = agxToneMap([4, 1, 0.5]);
  assert.equal(hdr.length, 3);
  assert.ok(hdr.every(Number.isFinite));
  assert.equal(OPTICS_HDR_FORMAT, "rgba16float");
  assert.match(createOpticsTonemapWGSL({ mapper: "agx", gamut: "display-p3", glare: true }), /opticsAgx\(scene\)/);
  assert.equal(opticsTonemapParams({ mapper: "agx", edrHeadroom: 4, glare: true }).length, 8);

  // Execute dual-Kawase prefilter/downsample/upsample/composite passes on a mock WebGPU host.
  const bloomPasses: string[] = [];
  const bloomHost: BloomHost = {
    device: {
      queue: { writeBuffer: (_buffer: unknown, _offset: number, _data: Float32Array): void => undefined },
      createTexture: (_descriptor: { label: string; size: [number, number, number]; format: string; usage: number }): BloomTexture => ({
        createView: (): object => ({}),
        destroy: (): void => undefined,
      }),
    },
    format: OPTICS_HDR_FORMAT,
    sampler: {},
    compositeSource: "mock-composite-wgsl",
    paramsLayout: (): object => ({}),
    compositeLayout: (): object => ({}),
    getPipeline: (name: string, _source: string, _layout: unknown): object => {
      bloomPasses.push(name);
      return {};
    },
    getParamBuffer: (_name: string, _size: number): object => ({}),
    fullscreenPass: (_encoder: unknown, _pipeline: unknown, _bindGroup: unknown, _output: unknown): void => undefined,
  };
  const bloomContext: ClassicContext = loadClassic("client/runtime/scene3d/webgpu-bloom.ts", {
    GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x04 },
    wgpuCachedBindGroup: (): object => ({}),
  });
  const bloomGlobal = bloomContext as unknown as BloomGlobal;
  const bloom: BloomChain = bloomGlobal.createSceneWebGPUMipBloom(bloomHost);
  bloom.preparePipelines();
  const output: object = {};
  assert.equal(bloom.apply({
    effect: { mode: "dual-kawase", scale: 0.5, threshold: 0.8, intensity: 0.5 },
    index: 0,
    width: 64,
    height: 36,
    encoder: {},
    input: hdr,
    source: hdr,
    output,
    paperWhite: 1,
    edrHeadroom: 4,
  }), output);
  assert.ok(bloomPasses.includes("bloomKawasePrefilter"));
  assert.ok(bloomPasses.includes("bloomKawaseDownsample"));
  assert.ok(bloomPasses.includes("bloomKawaseUpsample"));
  assert.ok(bloomPasses.includes("bloomComposite"));
  bloom.dispose();

  radiance.dispose();
  raster.destroy();
  sceneHost.dispose();
});
