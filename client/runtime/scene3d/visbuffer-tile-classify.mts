export const VISBUFFER_TILE_SIZE = 8;
export const VISBUFFER_TILE_PIXELS = VISBUFFER_TILE_SIZE * VISBUFFER_TILE_SIZE;
export const VISBUFFER_INDIRECT_DISPATCH_BYTES = 12;
export const VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE = 8;
/**
 * Tiles in one row of the dispatch of a material with more than 65,535 tiles,
 * which is as many workgroups as a device takes in one direction. A material
 * with fewer has all of them in one row.
 */
export const VISBUFFER_TILES_PER_ROW = 256;

export interface VisBufferTileClassifierResources {
  readonly viewUniforms: unknown;
  readonly visTexture: unknown;
  readonly meshlets: unknown;
  readonly instancesMaterials: unknown;
  readonly materialCounts: unknown;
  /** dispatchArgs also stores compact-list offsets after the indirect triples. */
  readonly materialOffsets?: unknown;
  readonly materialOffsetWordBase?: number;
  readonly materialTiles: unknown;
  /** Base u32 index of the compact output list within materialTiles. */
  readonly materialTileBase?: number;
  /** Staging pairs are stored after the atomic material-count header. */
  readonly tileMaterialEntries?: unknown;
  readonly tileMaterialScratchWordBase?: number;
  readonly dispatchArgs: unknown;
  readonly width: number;
  readonly height: number;
  readonly materialCount: number;
  readonly tilesPerMaterial: number;
}

export interface SelenaVisBufferMaterialShader {
  readonly materialId: number;
  readonly pipeline: unknown;
  readonly createBindGroup: (resources: VisBufferTileClassifierResources) => unknown;
  /** Group 1, for a shader that keeps its tile list apart. */
  readonly createTileBindGroup?: (resources: VisBufferTileClassifierResources) => unknown;
}

export interface SelenaVisBufferComputePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroupsIndirect(buffer: unknown, offset: number): void;
}

/** Build an 8x8 workgroup ballot and compact up to eight unique materials per tile. */
export function visBufferTileClassifyWGSL(sceneStructsWGSL: string, samples = 1): string {
  return `${sceneStructsWGSL}
struct TileClassifyParams { width: u32, height: u32, materialCount: u32, tilesPerMaterial: u32 };
@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;
@group(0) @binding(1) var visTex: ${samples > 1 ? "texture_multisampled_2d" : "texture_2d"}<u32>;
@group(0) @binding(2) var<storage, read> meshlets: array<GPUMeshletDesc>;
@group(0) @binding(3) var<storage, read> instancesMaterials: array<vec4u>;
@group(0) @binding(4) var<storage, read_write> materialCounts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> materialTiles: array<u32>;
@group(0) @binding(6) var<uniform> params: TileClassifyParams;
var<workgroup> materialBallot: array<u32, ${VISBUFFER_TILE_PIXELS}>;
var<workgroup> uniqueMaterialIds: array<u32, ${VISBUFFER_TILE_PIXELS}>;
var<workgroup> uniqueMaterialCount: atomic<u32>;
@compute @workgroup_size(${VISBUFFER_TILE_SIZE}, ${VISBUFFER_TILE_SIZE}, 1)
fn classifyVisBufferTiles(
  @builtin(local_invocation_id) local: vec3u,
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) tile: vec3u
) {
  let pixel = tile.xy * ${VISBUFFER_TILE_SIZE}u + local.xy;
  let tilesWide = (params.width + ${VISBUFFER_TILE_SIZE - 1}u) / ${VISBUFFER_TILE_SIZE}u;
  let tileIndex = tile.y * tilesWide + tile.x;
  let tileEntryBase = params.materialCount + tileIndex * ${VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE}u * 2u;
  if (lane == 0u) { atomicStore(&uniqueMaterialCount, 0u); }
  if (lane < ${VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE}u) {
    atomicStore(&materialCounts[tileEntryBase + lane * 2u], 0xffffffffu);
    atomicStore(&materialCounts[tileEntryBase + lane * 2u + 1u], 0u);
  }
  var materialId = 0xffffffffu;
  if (pixel.x < params.width && pixel.y < params.height) {
    // The material of the first covered sample.
    var cluster = 0xffffffffu;
    for (var s = 0; s < ${samples} && cluster == 0xffffffffu; s++) {
      let vis = textureLoad(visTex, vec2i(pixel), s);
      cluster = vis.x | (vis.y << 16u);
    }
    if (cluster != 0xffffffffu) {
      let instanceId = cluster >> 14u;
      let localMeshlet = cluster & 0x3fffu;
      let instanceBase = view.offsets.x + instanceId * 8u;
      let instanceMeta = instancesMaterials[instanceBase + 5u];
      materialId = meshlets[instanceMeta.x + localMeshlet].materialId;
      if (materialId == 0xffffffffu) { materialId = instanceMeta.z; }
      if (materialId >= params.materialCount) { materialId = 0xffffffffu; }
    }
  }
  materialBallot[lane] = materialId;
  workgroupBarrier();
  var firstOccurrence = materialId != 0xffffffffu;
  for (var otherLane = 0u; otherLane < lane; otherLane++) {
    if (materialBallot[otherLane] == materialId) { firstOccurrence = false; }
  }
  if (firstOccurrence) {
    let compactSlot = atomicAdd(&uniqueMaterialCount, 1u);
    uniqueMaterialIds[compactSlot] = materialId;
  }
  workgroupBarrier();
  let uniqueCount = min(atomicLoad(&uniqueMaterialCount), ${VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE}u);
  if (lane < uniqueCount) {
    let candidate = uniqueMaterialIds[lane];
    atomicAdd(&materialCounts[candidate], 1u);
    let candidateBase = tileEntryBase + lane * 2u;
    atomicStore(&materialCounts[candidateBase], candidate);
    atomicStore(&materialCounts[candidateBase + 1u], tileIndex);
  }
}
`;
}

/** Convert the compacted tile counts to WebGPU dispatchWorkgroupsIndirect triples. */
export function visBufferTileDispatchArgsWGSL(): string {
  return `struct TileClassifyParams { width: u32, height: u32, materialCount: u32, tilesPerMaterial: u32 };
@group(0) @binding(0) var<storage, read_write> materialCounts: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> dispatchArgs: array<u32>;
@group(0) @binding(2) var<uniform> params: TileClassifyParams;
@group(0) @binding(3) var<storage, read_write> materialTiles: array<u32>;
@compute @workgroup_size(64, 1, 1)
fn writeMaterialDispatchArgs(@builtin(global_invocation_id) invocation: vec3u) {
  let materialId = invocation.x;
  if (materialId >= params.materialCount) { return; }
  let count = min(atomicLoad(&materialCounts[materialId]), params.tilesPerMaterial);
  var materialOffset = 0u;
  for (var previousMaterial = 0u; previousMaterial < materialId; previousMaterial++) {
    materialOffset += min(atomicLoad(&materialCounts[previousMaterial]), params.tilesPerMaterial);
  }
  let materialOffsetBase = params.materialCount * 3u;
  dispatchArgs[materialOffsetBase + materialId] = materialOffset;
  var copiedTiles = 0u;
  let compactedEntryCount = params.tilesPerMaterial * ${VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE}u;
  for (var entryIndex = 0u; entryIndex < compactedEntryCount; entryIndex++) {
    let candidateBase = params.materialCount + entryIndex * 2u;
    let candidate = atomicLoad(&materialCounts[candidateBase]);
    if (candidate == materialId && copiedTiles < count) {
      materialTiles[materialOffset + copiedTiles] = atomicLoad(&materialCounts[candidateBase + 1u]);
      copiedTiles++;
    }
  }
  // Dense buckets used candidate * params.tilesPerMaterial + slot; the compact list uses materialOffset + slot.
  let base = materialId * 3u;
  let rows = select(1u, (count + ${VISBUFFER_TILES_PER_ROW - 1}u) / ${VISBUFFER_TILES_PER_ROW}u, count > 65535u);
  dispatchArgs[base] = select(count, ${VISBUFFER_TILES_PER_ROW}u, rows > 1u);
  dispatchArgs[base + 1u] = rows;
  dispatchArgs[base + 2u] = 1u;
}
`;
}

/** A material-indexed registry for Selena-authored VisBuffer compute pipelines. */
export class SelenaVisBufferShaderRegistry {
  private readonly shaders = new Map<number, SelenaVisBufferMaterialShader>();

  register(shader: SelenaVisBufferMaterialShader): this {
    if (!Number.isSafeInteger(shader.materialId) || shader.materialId < 0) {
      throw new RangeError("VisBuffer Selena materialId must be a non-negative safe integer");
    }
    if (!shader.pipeline || typeof shader.createBindGroup !== "function") {
      throw new TypeError("VisBuffer Selena shader requires a pipeline and bind-group factory");
    }
    if (this.shaders.has(shader.materialId)) {
      throw new Error(`VisBuffer Selena shader already registered for material ${shader.materialId}`);
    }
    this.shaders.set(shader.materialId, shader);
    return this;
  }

  unregister(materialId: number): boolean {
    return this.shaders.delete(materialId);
  }

  hasEveryMaterial(materialCount: number): boolean {
    if (!Number.isSafeInteger(materialCount) || materialCount < 1 || this.shaders.size < materialCount) return false;
    for (let materialId = 0; materialId < materialCount; materialId++) {
      if (!this.shaders.has(materialId)) return false;
    }
    return true;
  }

  entries(): readonly SelenaVisBufferMaterialShader[] {
    return [...this.shaders.values()].sort((left, right) => left.materialId - right.materialId);
  }

  dispatch(pass: SelenaVisBufferComputePass, resources: VisBufferTileClassifierResources): number {
    let dispatched = 0;
    for (const shader of this.entries()) {
      if (shader.materialId >= resources.materialCount) continue;
      pass.setPipeline(shader.pipeline);
      pass.setBindGroup(0, shader.createBindGroup(resources));
      if (shader.createTileBindGroup) pass.setBindGroup(1, shader.createTileBindGroup(resources));
      pass.dispatchWorkgroupsIndirect(resources.dispatchArgs, shader.materialId * VISBUFFER_INDIRECT_DISPATCH_BYTES);
      dispatched++;
    }
    return dispatched;
  }
}

interface TilePipelineCache {
  readonly classifierLayout: unknown;
  readonly classifierPipeline: unknown;
  readonly argsLayout: unknown;
  readonly argsPipeline: unknown;
}

interface TileBufferCache {
  readonly materialCount: number;
  readonly tilesPerMaterial: number;
  readonly materialCounts: unknown;
  readonly materialTiles: unknown;
  readonly dispatchArgs: unknown;
  readonly params: unknown;
}

const tileBufferCaches = new WeakMap<object, TileBufferCache>();

function ensureTileBuffers(device: any, owner: object, materialCount: number, tilesPerMaterial: number, label: string): TileBufferCache {
  const entryCapacity = tilesPerMaterial * VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE;
  const cached = tileBufferCaches.get(owner);
  if (cached && cached.materialCount === materialCount && cached.tilesPerMaterial === tilesPerMaterial) return cached;
  if (cached) {
    for (const buffer of [cached.materialCounts, cached.materialTiles, cached.dispatchArgs, cached.params]) {
      const destroy = (buffer as { destroy?: () => void }).destroy;
      if (typeof destroy === "function") destroy.call(buffer);
    }
  }
  const next: TileBufferCache = {
    materialCount,
    tilesPerMaterial,
    materialCounts: device.createBuffer({ size: (materialCount + entryCapacity * 2) * 4, usage: 128 | 8, label: `${label}-material-counts` }),
    // One bounded compact tile-ID slot for each of up to eight unique materials per tile.
    materialTiles: device.createBuffer({ size: entryCapacity * 4, usage: 128, label: `${label}-material-tiles` }),
    dispatchArgs: device.createBuffer({ size: materialCount * 16, usage: 128 | 256 | 8, label: `${label}-material-dispatch-args` }),
    params: device.createBuffer({ size: 16, usage: 64 | 8, label: `${label}-tile-params` }),
  };
  tileBufferCaches.set(owner, next);
  return next;
}

export function releaseVisBufferTileBuffers(owner: object): boolean {
  const cached = tileBufferCaches.get(owner);
  if (!cached) return false;
  tileBufferCaches.delete(owner);
  for (const buffer of [cached.materialCounts, cached.materialTiles, cached.dispatchArgs, cached.params]) {
    const destroy = (buffer as { destroy?: () => void }).destroy;
    if (typeof destroy === "function") destroy.call(buffer);
  }
  return true;
}

const tilePipelineCaches = new WeakMap<object, Map<string, TilePipelineCache>>();

function cachedTilePipelines(device: any, sceneStructsWGSL: string, label: string, samples: number): TilePipelineCache {
  let cache = tilePipelineCaches.get(device as object);
  if (!cache) {
    cache = new Map<string, TilePipelineCache>();
    tilePipelineCaches.set(device as object, cache);
  }
  const key = samples + sceneStructsWGSL;
  const cached = cache.get(key);
  if (cached) return cached;
  const computeVisibility = 4;
  const classifierLayout = device.createBindGroupLayout({ label: `${label}-classify-layout`, entries: [
    { binding: 0, visibility: computeVisibility, buffer: { type: "uniform" } },
    { binding: 1, visibility: computeVisibility, texture: { sampleType: "uint", multisampled: samples > 1 } },
    { binding: 2, visibility: computeVisibility, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: computeVisibility, buffer: { type: "read-only-storage" } },
    { binding: 4, visibility: computeVisibility, buffer: { type: "storage" } },
    { binding: 5, visibility: computeVisibility, buffer: { type: "storage" } },
    { binding: 6, visibility: computeVisibility, buffer: { type: "uniform" } },
  ] });
  const argsLayout = device.createBindGroupLayout({ label: `${label}-args-layout`, entries: [
    { binding: 0, visibility: computeVisibility, buffer: { type: "storage" } },
    { binding: 1, visibility: computeVisibility, buffer: { type: "storage" } },
    { binding: 2, visibility: computeVisibility, buffer: { type: "uniform" } },
    { binding: 3, visibility: computeVisibility, buffer: { type: "storage" } },
  ] });
  const classifierModule = device.createShaderModule({ code: visBufferTileClassifyWGSL(sceneStructsWGSL, samples) });
  const argsModule = device.createShaderModule({ code: visBufferTileDispatchArgsWGSL() });
  const result: TilePipelineCache = {
    classifierLayout,
    classifierPipeline: device.createComputePipeline({
      label: `${label}-classify-pipeline`,
      layout: device.createPipelineLayout({ bindGroupLayouts: [classifierLayout] }),
      compute: { module: classifierModule, entryPoint: "classifyVisBufferTiles" },
    }),
    argsLayout,
    argsPipeline: device.createComputePipeline({
      label: `${label}-args-pipeline`,
      layout: device.createPipelineLayout({ bindGroupLayouts: [argsLayout] }),
      compute: { module: argsModule, entryPoint: "writeMaterialDispatchArgs" },
    }),
  };
  cache.set(key, result);
  return result;
}

export interface VisBufferTileDispatchResult {
  readonly classifiedMaterials: number;
  /** Number of 8x8 workgroups classified, including empty/background-only tiles. */
  readonly classifiedTiles: number;
  readonly indirectMaterialPasses: number;
}

export interface VisBufferTileDispatchOptions {
  readonly device: any;
  readonly encoder: any;
  readonly sceneStructsWGSL: string;
  readonly label?: string;
  readonly cacheOwner?: object;
  readonly registry: SelenaVisBufferShaderRegistry;
  readonly viewUniforms: unknown;
  readonly visTexture: unknown;
  readonly meshlets: unknown;
  readonly instancesMaterials: unknown;
  readonly width: number;
  readonly height: number;
  readonly materialCount: number;
  /** Samples per pixel of visTexture: 1 or 4. */
  readonly samples?: number;
}

/** Encode classify, indirect-argument generation, then each registered material pass. */
export function encodeVisBufferTileClassifiedPass(options: VisBufferTileDispatchOptions): VisBufferTileDispatchResult | null {
  const { device, encoder, registry, width, height, materialCount } = options;
  if (!device || !encoder || !(registry instanceof SelenaVisBufferShaderRegistry) ||
      !registry.hasEveryMaterial(materialCount) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 1 || height < 1 || width > 0xffffffff || height > 0xffffffff ||
      !options.sceneStructsWGSL.includes("struct GPUSceneViewUniforms") ||
      !options.sceneStructsWGSL.includes("struct GPUMeshletDesc")) return null;
  const tilesPerMaterial = Math.ceil(width / VISBUFFER_TILE_SIZE) * Math.ceil(height / VISBUFFER_TILE_SIZE);
  if (!Number.isSafeInteger(tilesPerMaterial) || tilesPerMaterial > Math.floor(0xffffffff / VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE)) return null;
  const label = options.label ?? "visbuffer";
  const owner = options.cacheOwner ?? (device as object);
  const buffers = ensureTileBuffers(device, owner, materialCount, tilesPerMaterial, label);
  const materialCounts = buffers.materialCounts;
  const materialTiles = buffers.materialTiles;
  const dispatchArgs = buffers.dispatchArgs;
  const params = buffers.params;
  const paramsWords = new Uint32Array([width, height, materialCount, tilesPerMaterial]);
  device.queue.writeBuffer(params, 0, paramsWords);
  device.queue.writeBuffer(materialCounts, 0, new Uint32Array(materialCount));
  device.queue.writeBuffer(dispatchArgs, 0, new Uint32Array(materialCount * 3));
  const pipelines = cachedTilePipelines(device, options.sceneStructsWGSL, label, options.samples ?? 1);
  const resources: VisBufferTileClassifierResources = {
    viewUniforms: options.viewUniforms,
    visTexture: options.visTexture,
    meshlets: options.meshlets,
    instancesMaterials: options.instancesMaterials,
    materialCounts,
    materialOffsets: dispatchArgs,
    materialOffsetWordBase: materialCount * 3,
    materialTiles,
    materialTileBase: 0,
    tileMaterialEntries: materialCounts,
    tileMaterialScratchWordBase: materialCount,
    dispatchArgs,
    width,
    height,
    materialCount,
    tilesPerMaterial,
  };
  const classifyGroup = device.createBindGroup({ layout: pipelines.classifierLayout, entries: [
    { binding: 0, resource: { buffer: options.viewUniforms } },
    { binding: 1, resource: options.visTexture },
    { binding: 2, resource: { buffer: options.meshlets } },
    { binding: 3, resource: { buffer: options.instancesMaterials } },
    { binding: 4, resource: { buffer: materialCounts } },
    { binding: 5, resource: { buffer: materialTiles } },
    { binding: 6, resource: { buffer: params } },
  ] });
  const argsGroup = device.createBindGroup({ layout: pipelines.argsLayout, entries: [
    { binding: 0, resource: { buffer: materialCounts } },
    { binding: 1, resource: { buffer: dispatchArgs } },
    { binding: 2, resource: { buffer: params } },
    { binding: 3, resource: { buffer: materialTiles } },
  ] });
  const classifyPass = encoder.beginComputePass({ label: `${options.label ?? "visbuffer"}-classify` });
  classifyPass.setPipeline(pipelines.classifierPipeline);
  classifyPass.setBindGroup(0, classifyGroup);
  classifyPass.dispatchWorkgroups(Math.ceil(width / VISBUFFER_TILE_SIZE), Math.ceil(height / VISBUFFER_TILE_SIZE), 1);
  classifyPass.end();
  const argsPass = encoder.beginComputePass({ label: `${options.label ?? "visbuffer"}-dispatch-args` });
  argsPass.setPipeline(pipelines.argsPipeline);
  argsPass.setBindGroup(0, argsGroup);
  argsPass.dispatchWorkgroups(Math.ceil(materialCount / 64), 1, 1);
  argsPass.end();
  const materialPass = encoder.beginComputePass({ label: `${options.label ?? "visbuffer"}-selena-materials` });
  const indirectMaterialPasses = registry.dispatch(materialPass, resources);
  materialPass.end();
  return {
    classifiedMaterials: materialCount,
    classifiedTiles: tilesPerMaterial,
    indirectMaterialPasses,
  };
}

const tileClassifyGlobal = globalThis as typeof globalThis & {
  __gosx_scene3d_visbuffer_tile_classify_api?: Record<string, unknown>;
};
tileClassifyGlobal.__gosx_scene3d_visbuffer_tile_classify_api = {
  VISBUFFER_TILE_SIZE,
  VISBUFFER_TILE_PIXELS,
  VISBUFFER_TILES_PER_ROW,
  VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE,
  visBufferTileClassifyWGSL,
  visBufferTileDispatchArgsWGSL,
  SelenaVisBufferShaderRegistry,
  encodeVisBufferTileClassifiedPass,
  releaseVisBufferTileBuffers,
};
