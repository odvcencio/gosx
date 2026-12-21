export const DRAW_INDEXED_INDIRECT_ARGS_BYTES = 20;
export const DRAW_INDEXED_INDIRECT_ARGS_LAYOUT = Object.freeze({
  byteSize: 20,
  indexCount: 0,
  instanceCount: 4,
  firstIndex: 8,
  baseVertex: 12,
  firstInstance: 16,
});

export interface DrawIndexedIndirectArgs {
  indexCount: number;
  instanceCount: number;
  firstIndex?: number;
  baseVertex?: number;
  firstInstance?: number;
}

export interface SelectInstanceLODOptions {
  projectedRadiusPx: number;
  lodThresholds?: readonly number[];
  thresholds?: readonly number[];
  lodCount?: number;
}

const DEFAULT_LOD_THRESHOLDS = [48, 16, 4] as const;

function normalizeLODCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 4;
  return Math.max(1, Math.min(4, Math.trunc(value)));
}

/** Select the first LOD whose screen-space threshold is met, or the coarsest LOD. */
export function selectInstanceLOD(
  projectedRadiusPx: number,
  thresholds?: readonly number[],
  lodCount?: number,
): number;
export function selectInstanceLOD(options: SelectInstanceLODOptions): number;
export function selectInstanceLOD(
  radiusOrOptions: number | SelectInstanceLODOptions,
  thresholdsArg: readonly number[] = DEFAULT_LOD_THRESHOLDS,
  lodCountArg = 4,
): number {
  const options = typeof radiusOrOptions === "number" ? null : radiusOrOptions;
  const radius = options ? options.projectedRadiusPx : radiusOrOptions as number;
  const thresholds = options?.lodThresholds ?? options?.thresholds ?? thresholdsArg;
  const count = normalizeLODCount(options?.lodCount ?? lodCountArg);
  const safeRadius = Number.isFinite(radius) ? Math.max(0, radius) : 0;
  for (let lod = 0; lod < count - 1; lod += 1) {
    const threshold = thresholds[lod] ?? 0;
    if (safeRadius >= threshold) return lod;
  }
  return count - 1;
}

function uint32(value: number | undefined): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(0xffff_ffff, Math.trunc(value as number))) >>> 0;
}

function int32(value: number | undefined): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-0x8000_0000, Math.min(0x7fff_ffff, Math.trunc(value as number))) | 0;
}

/** Pack WebGPU's five-word, 20-byte DrawIndexedIndirectArgs structure. */
export function packDrawIndexedIndirectArgs(args: DrawIndexedIndirectArgs): Uint8Array;
export function packDrawIndexedIndirectArgs(
  indexCount: number,
  instanceCount: number,
  firstIndex?: number,
  baseVertex?: number,
  firstInstance?: number,
): Uint8Array;
export function packDrawIndexedIndirectArgs(
  argsOrIndexCount: DrawIndexedIndirectArgs | number,
  instanceCountArg = 0,
  firstIndexArg = 0,
  baseVertexArg = 0,
  firstInstanceArg = 0,
): Uint8Array {
  const args: DrawIndexedIndirectArgs = typeof argsOrIndexCount === "number"
    ? {
      indexCount: argsOrIndexCount,
      instanceCount: instanceCountArg,
      firstIndex: firstIndexArg,
      baseVertex: baseVertexArg,
      firstInstance: firstInstanceArg,
    }
    : argsOrIndexCount;
  const bytes = new Uint8Array(DRAW_INDEXED_INDIRECT_ARGS_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, uint32(args.indexCount), true);
  view.setUint32(4, uint32(args.instanceCount), true);
  view.setUint32(8, uint32(args.firstIndex), true);
  view.setInt32(12, int32(args.baseVertex), true);
  view.setUint32(16, uint32(args.firstInstance), true);
  return bytes;
}

export interface CullLODIndirectWGSLOptions {
  subgroups: boolean;
  lodCount: number;
  useHiZ: boolean;
  /** When supplied, the extension is only enabled if this set advertises it. */
  features?: ReadonlySet<string>;
}

function subgroupEnabled(requested: boolean, features?: ReadonlySet<string>): boolean {
  return requested && (features === undefined || features.has("subgroups"));
}

export function generateCullLODIndirectWGSL(options: CullLODIndirectWGSLOptions): string {
  const useSubgroups = subgroupEnabled(options.subgroups, options.features);
  const lodCount = normalizeLODCount(options.lodCount);
  const enable = useSubgroups ? "enable subgroups;\n" : "";
  const hizBinding = options.useHiZ
    ? "@group(0) @binding(5) var hizDepth: texture_2d<f32>;\n"
    : "";
  const hiZTest = options.useHiZ ? `
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
  if (all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0))) {
    let mip = i32(min(params.hizMipCount - 1u, u32(max(0.0, floor(log2(max(1.0, projectedRadius)))))));
    let dimensions = textureDimensions(hizDepth, mip);
    let pixel = clamp(vec2i(uv * vec2f(dimensions)), vec2i(0), vec2i(dimensions) - vec2i(1));
    let occluderDepth = textureLoad(hizDepth, pixel, mip).x;
    let nearestDepth = clip.z / clip.w - projectedRadius / f32(max(params.viewport.y, 1u));
    if (nearestDepth > occluderDepth + 0.0001) { keep = false; }
  }
` : "";
  const compact = useSubgroups ? `
  for (var lod = 0u; lod < min(params.lodCount, ${lodCount}u); lod = lod + 1u) {
    let ballot = subgroupBallot(keep && selectedLOD == lod);
    let waveCount = subgroupBallotBitCount(ballot);
    var waveBase = 0u;
    if (subgroupLane == 0u && waveCount > 0u) {
      waveBase = atomicAdd(&drawArgs[lod * 5u + 1u], waveCount);
    }
    waveBase = subgroupBroadcastFirst(waveBase);
    let laneRank = subgroupBallotExclusiveBitCount(ballot);
    if (keep && selectedLOD == lod) {
      let argsBase = lod * 5u;
      visibleIndices[lod * params.instanceCount + waveBase + laneRank] = instanceIndex;
      atomicStore(&drawArgs[argsBase], params.indexCounts[lod]);
      atomicStore(&drawArgs[argsBase + 2u], 0u);
      atomicStore(&drawArgs[argsBase + 3u], 0u);
      atomicStore(&drawArgs[argsBase + 4u], lod * params.instanceCount);
    }
  }
` : `
  if (keep) {
    let argsBase = selectedLOD * 5u;
    let outputIndex = atomicAdd(&drawArgs[argsBase + 1u], 1u);
    visibleIndices[selectedLOD * params.instanceCount + outputIndex] = instanceIndex;
    atomicStore(&drawArgs[argsBase], params.indexCounts[selectedLOD]);
    atomicStore(&drawArgs[argsBase + 2u], 0u);
    atomicStore(&drawArgs[argsBase + 3u], 0u);
    atomicStore(&drawArgs[argsBase + 4u], selectedLOD * params.instanceCount);
  }
`;
  const subgroupParam = useSubgroups ? ", @builtin(subgroup_invocation_id) subgroupLane: u32" : "";

  return `${enable}struct CullParams {
  viewProj: mat4x4f,
  planes: array<vec4f, 6>,
  viewport: vec2u,
  instanceCount: u32,
  lodCount: u32,
  hizMipCount: u32,
  lodThresholds: vec4f,
  indexCounts: vec4u,
};
struct CullInstance { sphere: vec4f, };
@group(0) @binding(0) var<uniform> params: CullParams;
@group(0) @binding(1) var<storage, read> instances: array<CullInstance>;
@group(0) @binding(2) var<storage, read_write> visibleIndices: array<u32>;
@group(0) @binding(3) var<storage, read_write> drawArgs: array<atomic<u32>>;
${hizBinding}
fn chooseLOD(projectedRadius: f32) -> u32 {
  var lod = min(params.lodCount, ${lodCount}u) - 1u;
  if (projectedRadius >= params.lodThresholds.x) { lod = 0u; }
  if (lod > 0u && projectedRadius >= params.lodThresholds.y) { lod = 1u; }
  if (lod > 1u && projectedRadius >= params.lodThresholds.z) { lod = 2u; }
  return lod;
}
@compute @workgroup_size(64)
fn cullInstances(@builtin(global_invocation_id) gid: vec3u${subgroupParam}) {
  let instanceIndex = gid.x;
  if (instanceIndex >= params.instanceCount) { return; }
  let sphere = instances[instanceIndex].sphere;
  var keep = true;
  for (var planeIndex = 0u; planeIndex < 6u; planeIndex = planeIndex + 1u) {
    let plane = params.planes[planeIndex];
    if (dot(plane.xyz, sphere.xyz) + plane.w < -sphere.w) { keep = false; }
  }
  let clip = params.viewProj * vec4f(sphere.xyz, 1.0);
  let projectedRadius = abs(sphere.w * params.viewProj[1][1] / max(abs(clip.w), 0.00001)) * f32(params.viewport.y) * 0.5;
  let selectedLOD = chooseLOD(projectedRadius);
  ${hiZTest}
  ${compact}
}
`;
}

export interface RadixSortWGSLOptions {
  subgroups: boolean;
  features?: ReadonlySet<string>;
}

export function generateRadixSortWGSL(options: RadixSortWGSLOptions): string {
  const useSubgroups = subgroupEnabled(options.subgroups, options.features);
  const enable = useSubgroups ? "enable subgroups;\n" : "";
  const subgroupHistogram = useSubgroups ? `
  for (var bin = 0u; bin < 16u; bin = bin + 1u) {
    let ballot = subgroupBallot(valid && ((key >> params.shift) & 15u) == bin);
    let binCount = subgroupBallotBitCount(ballot);
    if (subgroupLane == 0u && binCount > 0u) {
      atomicAdd(&histogram[workgroup.x * 16u + bin], binCount);
    }
  }
` : `
  if (valid) { atomicAdd(&histogram[workgroup.x * 16u + ((key >> params.shift) & 15u)], 1u); }
`;
  const subgroupParameters = useSubgroups
    ? "@builtin(workgroup_id) workgroup: vec3u, @builtin(subgroup_invocation_id) subgroupLane: u32"
    : "@builtin(workgroup_id) workgroup: vec3u";
  const subgroupRank = useSubgroups ? `
  let ballot = subgroupBallot(bucket == ((keys[index] >> params.shift) & 15u));
  var localRank = subgroupBallotExclusiveBitCount(ballot);
  let subgroupBase = index - subgroupLane;
  for (var prior = groupBase; prior < subgroupBase; prior = prior + 1u) {
    if (((keys[prior] >> params.shift) & 15u) == bucket) { localRank = localRank + 1u; }
  }
` : `
  var localRank = 0u;
  for (var prior = groupBase; prior < index; prior = prior + 1u) {
    if (((keys[prior] >> params.shift) & 15u) == bucket) { localRank = localRank + 1u; }
  }
`;

  return `${enable}struct RadixParams { count: u32, shift: u32, groupCount: u32, _padding: u32, };
@group(0) @binding(0) var<uniform> params: RadixParams;
@group(0) @binding(1) var<storage, read> keys: array<u32>;
@group(0) @binding(2) var<storage, read> values: array<u32>;
@group(0) @binding(3) var<storage, read_write> histogram: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> prefixes: array<u32>;
@group(0) @binding(5) var<storage, read_write> sortedKeys: array<u32>;
@group(0) @binding(6) var<storage, read_write> sortedValues: array<u32>;
@compute @workgroup_size(256)
fn radixHistogram(@builtin(global_invocation_id) gid: vec3u, ${subgroupParameters}) {
  let index = gid.x;
  let valid = index < params.count;
  var key = 0u;
  if (valid) { key = keys[index]; }
  ${subgroupHistogram}
}
@compute @workgroup_size(16)
fn radixPrefix(@builtin(local_invocation_index) bin: u32) {
  if (bin >= 16u) { return; }
  var binBase = 0u;
  for (var earlierBin = 0u; earlierBin < bin; earlierBin = earlierBin + 1u) {
    for (var group = 0u; group < params.groupCount; group = group + 1u) {
      binBase = binBase + atomicLoad(&histogram[group * 16u + earlierBin]);
    }
  }
  var running = 0u;
  for (var group = 0u; group < params.groupCount; group = group + 1u) {
    let slot = group * 16u + bin;
    prefixes[slot] = binBase + running;
    running = running + atomicLoad(&histogram[slot]);
  }
}
@compute @workgroup_size(256)
fn radixScatter(@builtin(global_invocation_id) gid: vec3u${useSubgroups ? ", @builtin(subgroup_invocation_id) subgroupLane: u32" : ""}) {
  let index = gid.x;
  if (index >= params.count) { return; }
  let bucket = (keys[index] >> params.shift) & 15u;
  let groupBase = (index / 256u) * 256u;
  ${subgroupRank}
  let destination = prefixes[(index / 256u) * 16u + bucket] + localRank;
  sortedKeys[destination] = keys[index];
  sortedValues[destination] = values[index];
}
`;
}

export interface ClusterLightTileWGSLOptions {
  subgroups: boolean;
  features?: ReadonlySet<string>;
}

export function generateClusterLightTileWGSL(options: ClusterLightTileWGSLOptions): string {
  const useSubgroups = subgroupEnabled(options.subgroups, options.features);
  const enable = useSubgroups ? "enable subgroups;\n" : "";
  const subgroupParam = useSubgroups ? ", @builtin(subgroup_invocation_id) subgroupLane: u32" : "";
  const reduction = useSubgroups ? `
    let tileMask = subgroupOr(bitMask);
    if (subgroupLane == 0u && word < params.maskWords) {
      atomicOr(&tileMasks[tileIndex * params.maskWords + word], tileMask);
    }
` : `
    if (intersects && word < params.maskWords) {
      atomicOr(&tileMasks[tileIndex * params.maskWords + word], bitMask);
    }
`;
  return `${enable}struct ClusterParams { tiles: vec2u, lightCount: u32, maskWords: u32, };
struct ClusterLight { tileBounds: vec4u, };
@group(0) @binding(0) var<uniform> params: ClusterParams;
@group(0) @binding(1) var<storage, read> lights: array<ClusterLight>;
@group(0) @binding(2) var<storage, read_write> tileMasks: array<atomic<u32>>;
@compute @workgroup_size(32)
fn cullClusterLights(@builtin(workgroup_id) workgroup: vec3u, @builtin(local_invocation_index) localIndex: u32${subgroupParam}) {
  let tileIndex = workgroup.x;
  let word = workgroup.y;
  if (params.tiles.x == 0u || tileIndex >= params.tiles.x * params.tiles.y || word >= params.maskWords) { return; }
  let tile = vec2u(tileIndex % params.tiles.x, tileIndex / params.tiles.x);
  let lightIndex = word * 32u + localIndex;
  var intersects = false;
  var bitMask = 0u;
  if (lightIndex < params.lightCount) {
    let bounds = lights[lightIndex].tileBounds;
    intersects = tile.x >= bounds.x && tile.y >= bounds.y && tile.x <= bounds.z && tile.y <= bounds.w;
    bitMask = select(0u, 1u << localIndex, intersects);
  }
  ${reduction}
}
`;
}

export interface GPUDrivenSubgroupDevice {
  features?: ReadonlySet<string>;
  createShaderModule(descriptor: { label?: string; code: string }): unknown;
  createComputePipeline(descriptor: {
    label?: string;
    layout: "auto";
    compute: { module: unknown; entryPoint: string };
  }): unknown;
  createBuffer(descriptor: { label: string; size: number; usage: number }): GPUDrivenOwnedBuffer;
}

export interface GPUDrivenOwnedBuffer {
  destroy?: () => void;
}

export interface GPUDrivenSubgroupOptions {
  maxInstances?: number;
  maxLights?: number;
  tileCount?: number;
  lodCount?: number;
  useHiZ?: boolean;
}

export interface GPUDrivenFrameInputs {
  instanceCount?: number;
  lightCount?: number;
  tileCount?: number;
  /** Bind groups are supplied by the caller with the matching generated shader layouts. */
  cullBindGroup?: unknown;
  radixBindGroup?: unknown;
  radixPassBindGroups?: readonly unknown[];
  clusterBindGroup?: unknown;
  skipRadixSort?: boolean;
  skipClusterLights?: boolean;
}

export interface GPUDrivenComputePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup?(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}

export interface GPUDrivenCommandEncoder {
  beginComputePass?(descriptor?: { label?: string }): GPUDrivenComputePass;
  clearBuffer?(buffer: GPUDrivenOwnedBuffer, offset?: number, size?: number): void;
}

export interface GPUDrivenSubgroupController {
  readonly subgroups: boolean;
  readonly lodCount: number;
  readonly shaders: { cull: string; radix: string; cluster: string };
  readonly pipelines: { cull: unknown; radixHistogram: unknown; radixPrefix: unknown; radixScatter: unknown; cluster: unknown };
  readonly buffers: { indirectArgs: GPUDrivenOwnedBuffer; visibleIndices: GPUDrivenOwnedBuffer; radixKeys: GPUDrivenOwnedBuffer; radixValues: GPUDrivenOwnedBuffer; radixKeysScratch: GPUDrivenOwnedBuffer; radixValuesScratch: GPUDrivenOwnedBuffer; radixHistogram: GPUDrivenOwnedBuffer; radixPrefixes: GPUDrivenOwnedBuffer; clusterMasks: GPUDrivenOwnedBuffer };
  readonly indirectArgsLayout: typeof DRAW_INDEXED_INDIRECT_ARGS_LAYOUT;
  recordFrame(encoder: GPUDrivenCommandEncoder, inputs?: GPUDrivenFrameInputs): void;
  dispose(): void;
}

const BUFFER_STORAGE = 0x0080;
const BUFFER_INDIRECT = 0x0100;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_COPY_SRC = 0x0004;
const RADIX_WORKGROUP_SIZE = 256;

function safeCapacity(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value as number));
}

function frameCount(value: number | undefined, fallback: number, capacity: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(capacity, Math.max(0, Math.trunc(value)));
}

/** Create compute pipelines and the buffers owned by the optional subgroup path. */
export function createGPUDrivenSubgroupController(
  device: GPUDrivenSubgroupDevice,
  opts: GPUDrivenSubgroupOptions = {},
): GPUDrivenSubgroupController {
  const subgroups = device.features?.has("subgroups") === true;
  const maxInstances = safeCapacity(opts.maxInstances, 100_000);
  const maxLights = safeCapacity(opts.maxLights, 1024);
  const tileCount = safeCapacity(opts.tileCount, 1);
  const lodCount = normalizeLODCount(opts.lodCount);
  const useHiZ = opts.useHiZ === true;
  const radixGroups = Math.ceil(maxInstances / RADIX_WORKGROUP_SIZE);
  const maskWords = Math.ceil(maxLights / 32);
  const storageAndCopy = BUFFER_STORAGE | BUFFER_COPY_DST | BUFFER_COPY_SRC;
  const owned: GPUDrivenOwnedBuffer[] = [];
  let disposed = false;
  const createBuffer = (label: string, size: number, usage: number): GPUDrivenOwnedBuffer => {
    const buffer = device.createBuffer({ label, size: Math.max(4, Math.ceil(size / 4) * 4), usage });
    owned.push(buffer);
    return buffer;
  };

  const shaders = {
    cull: generateCullLODIndirectWGSL({ subgroups, lodCount, useHiZ }),
    radix: generateRadixSortWGSL({ subgroups }),
    cluster: generateClusterLightTileWGSL({ subgroups }),
  };
  const modules = {
    cull: device.createShaderModule({ label: "gpu-driven-cull-lod", code: shaders.cull }),
    radix: device.createShaderModule({ label: "gpu-driven-radix-sort", code: shaders.radix }),
    cluster: device.createShaderModule({ label: "gpu-driven-cluster-lights", code: shaders.cluster }),
  };
  const pipelines = {
    cull: device.createComputePipeline({ label: "gpu-driven-cull-lod", layout: "auto", compute: { module: modules.cull, entryPoint: "cullInstances" } }),
    radixHistogram: device.createComputePipeline({ label: "gpu-driven-radix-histogram", layout: "auto", compute: { module: modules.radix, entryPoint: "radixHistogram" } }),
    radixPrefix: device.createComputePipeline({ label: "gpu-driven-radix-prefix", layout: "auto", compute: { module: modules.radix, entryPoint: "radixPrefix" } }),
    radixScatter: device.createComputePipeline({ label: "gpu-driven-radix-scatter", layout: "auto", compute: { module: modules.radix, entryPoint: "radixScatter" } }),
    cluster: device.createComputePipeline({ label: "gpu-driven-cluster-lights", layout: "auto", compute: { module: modules.cluster, entryPoint: "cullClusterLights" } }),
  };
  const buffers = {
    indirectArgs: createBuffer("gpu-driven-draw-indexed-indirect-args", lodCount * DRAW_INDEXED_INDIRECT_ARGS_BYTES, storageAndCopy | BUFFER_INDIRECT),
    visibleIndices: createBuffer("gpu-driven-visible-indices", maxInstances * lodCount * 4, storageAndCopy),
    radixKeys: createBuffer("gpu-driven-radix-keys-a", maxInstances * 4, storageAndCopy),
    radixValues: createBuffer("gpu-driven-radix-values-a", maxInstances * 4, storageAndCopy),
    radixKeysScratch: createBuffer("gpu-driven-radix-keys-b", maxInstances * 4, storageAndCopy),
    radixValuesScratch: createBuffer("gpu-driven-radix-values-b", maxInstances * 4, storageAndCopy),
    radixHistogram: createBuffer("gpu-driven-radix-histogram", radixGroups * 16 * 4, storageAndCopy),
    radixPrefixes: createBuffer("gpu-driven-radix-prefixes", radixGroups * 16 * 4, storageAndCopy),
    clusterMasks: createBuffer("gpu-driven-cluster-light-masks", tileCount * maskWords * 4, storageAndCopy),
  };

  const beginPass = (encoder: GPUDrivenCommandEncoder, label: string, pipeline: unknown, bindGroup: unknown, x: number, y = 1): void => {
    if (disposed || !encoder.beginComputePass) return;
    const pass = encoder.beginComputePass({ label });
    pass.setPipeline(pipeline);
    if (bindGroup !== undefined) pass.setBindGroup?.(0, bindGroup);
    pass.dispatchWorkgroups(Math.max(1, x), Math.max(1, y), 1);
    pass.end();
  };
  const clear = (encoder: GPUDrivenCommandEncoder, buffer: GPUDrivenOwnedBuffer, bytes: number): void => {
    encoder.clearBuffer?.(buffer, 0, Math.max(4, Math.ceil(bytes / 4) * 4));
  };

  return {
    subgroups,
    lodCount,
    shaders,
    pipelines,
    buffers,
    indirectArgsLayout: DRAW_INDEXED_INDIRECT_ARGS_LAYOUT,
    recordFrame(encoder: GPUDrivenCommandEncoder, inputs: GPUDrivenFrameInputs = {}): void {
      if (disposed) return;
      const instanceCount = frameCount(inputs.instanceCount, maxInstances, maxInstances);
      const lightCount = frameCount(inputs.lightCount, maxLights, maxLights);
      const tiles = frameCount(inputs.tileCount, tileCount, tileCount);
      clear(encoder, buffers.indirectArgs, lodCount * DRAW_INDEXED_INDIRECT_ARGS_BYTES);
      beginPass(encoder, "gpu-driven-cull-lod", pipelines.cull, inputs.cullBindGroup, Math.ceil(instanceCount / 64));
      if (inputs.skipRadixSort !== true) {
        const radixPasses = inputs.radixPassBindGroups;
        for (let digit = 0; digit < 8; digit += 1) {
          clear(encoder, buffers.radixHistogram, radixGroups * 16 * 4);
          beginPass(encoder, `gpu-driven-radix-histogram-${digit}`, pipelines.radixHistogram, radixPasses?.[digit * 3] ?? inputs.radixBindGroup, Math.ceil(instanceCount / RADIX_WORKGROUP_SIZE));
          beginPass(encoder, `gpu-driven-radix-prefix-${digit}`, pipelines.radixPrefix, radixPasses?.[digit * 3 + 1] ?? inputs.radixBindGroup, 1);
          beginPass(encoder, `gpu-driven-radix-scatter-${digit}`, pipelines.radixScatter, radixPasses?.[digit * 3 + 2] ?? inputs.radixBindGroup, Math.ceil(instanceCount / RADIX_WORKGROUP_SIZE));
        }
      }
      if (inputs.skipClusterLights !== true) {
        clear(encoder, buffers.clusterMasks, tileCount * Math.ceil(maxLights / 32) * 4);
        beginPass(encoder, "gpu-driven-cluster-light-tiles", pipelines.cluster, inputs.clusterBindGroup, tiles, Math.max(1, Math.ceil(lightCount / 32)));
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const buffer of owned) {
        try { buffer.destroy?.(); } catch { /* Continue disposing the rest of the owned buffers. */ }
      }
    },
  };
}
