// Bridge for the optional GPU-driven subgroup frame path.
//
// The host in indirect-instancing.ts owns drawing. This bridge runs after the
// host's beginFrame and before the frame's draws. It gives each controller
// stage a bind group built from that pipeline's own layout: level of detail and
// depth order for the batches that ask for them, and screen tiles for lights.
import {
  createGPUDrivenSubgroupController,
  generateDepthKeyWGSL,
  type GPUDrivenSubgroupController,
} from "./gpu-driven-subgroups.mts";
import {
  attachFromBuffer,
  attachSABTransformRing,
  createSABTransformRing,
  RING_SLOT_COUNT,
  TRANSFORM_RING_HEADER_BYTES,
  TRANSFORM_STRIDE_BYTES,
  TRANSFORM_STRIDE_FLOATS,
} from "./sab-transform-ring.mts";

export {
  attachFromBuffer,
  attachSABTransformRing,
  createSABTransformRing,
  RING_SLOT_COUNT,
  TRANSFORM_RING_HEADER_BYTES,
  TRANSFORM_STRIDE_BYTES,
  TRANSFORM_STRIDE_FLOATS,
};

const ringHelpers = {
  attachFromBuffer,
  attachSABTransformRing,
  createSABTransformRing,
  RING_SLOT_COUNT,
  TRANSFORM_RING_HEADER_BYTES,
  TRANSFORM_STRIDE_BYTES,
  TRANSFORM_STRIDE_FLOATS,
};

const USAGE_COPY_DST = 0x0008;
const USAGE_UNIFORM = 0x0040;
const USAGE_STORAGE = 0x0080;
const DEFAULT_MAX_INSTANCES = 100_000;
const CULL_PARAMS_BYTES = 240;
const RADIX_PARAMS_STRIDE = 256;
const TILES_X = 16;
const TILES_Y = 9;
const MAX_LIGHTS = 256;

// The renderers that run the controller now, for producers that look a ring up.
const liveStates = new Set<GPUDrivenState>();

interface BatchResources {
  capacity: number;
  controller: GPUDrivenSubgroupController;
  owned: any[];
  spheres: Float32Array<ArrayBuffer>;
  sphereBuffer: any;
  cullData: ArrayBuffer;
  cullParams: any;
  keyData: ArrayBuffer;
  keyParams: any;
  radixParams: any;
  cullGroup: any;
  keyGroup: any;
  sortGroups: any[];
  uploaded: string;
  sortedCount: number;
}

interface GPUDrivenState {
  device: any;
  templates: Map<boolean, GPUDrivenSubgroupController>;
  batches: Map<string, BatchResources>;
  depthKeys: any;
  clusters: any;
  warned: Set<string>;
  canvas: any;
  host: any;
  // Each batch's transform ring, and the publish it last woke the frame for.
  rings: Map<string, any>;
  seen: Map<string, number>;
  watching: boolean;
}

function warnOnce(state: GPUDrivenState, message: string): void {
  if (state.warned.has(message)) return;
  state.warned.add(message);
  console.warn("[gosx] gpu-driven: " + message);
}

// The controller whose pipelines every batch shares.
function template(state: GPUDrivenState, subgroups: boolean): GPUDrivenSubgroupController {
  let found = state.templates.get(subgroups);
  if (!found) {
    found = createGPUDrivenSubgroupController(state.device, { maxInstances: 1, maxLights: 1, lodCount: 4, subgroups });
    state.templates.set(subgroups, found);
  }
  return found;
}

function bindGroup(device: any, pipeline: any, entries: any[]): any {
  return device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: entries.map(([binding, buffer, offset, size]) => ({
      binding,
      resource: size ? { buffer, offset, size } : { buffer },
    })),
  });
}

function createBatch(state: GPUDrivenState, capacity: number, subgroups: boolean): BatchResources {
  const device = state.device;
  const controller = createGPUDrivenSubgroupController(device, {
    maxInstances: capacity, maxLights: 1, lodCount: 4, shared: template(state, subgroups),
  });
  const owned: any[] = [];
  const buffer = (label: string, size: number, usage: number) => {
    const made = device.createBuffer({ label: "gosx.gpu-driven." + label, size, usage: usage | USAGE_COPY_DST });
    owned.push(made);
    return made;
  };
  const sphereBuffer = buffer("lod-spheres", capacity * 16, USAGE_STORAGE);
  const cullParams = buffer("lod-cull-params", CULL_PARAMS_BYTES, USAGE_UNIFORM);
  const keyParams = buffer("lod-key-params", 80, USAGE_UNIFORM);
  const radixParams = buffer("lod-radix-params", 8 * RADIX_PARAMS_STRIDE, USAGE_UNIFORM);
  if (!state.depthKeys) {
    const module = device.createShaderModule({ label: "gpu-driven-depth-keys", code: generateDepthKeyWGSL() });
    state.depthKeys = device.createComputePipeline({ label: "gpu-driven-depth-keys", layout: "auto", compute: { module, entryPoint: "depthKeys" } });
  }
  const data = controller.buffers;
  const pipelines: any = controller.pipelines;
  const cullGroup = bindGroup(device, pipelines.cull, [
    [0, cullParams], [1, sphereBuffer], [2, data.visibleIndices], [3, data.indirectArgs], [4, data.radixValues],
  ]);
  const keyGroup = bindGroup(device, state.depthKeys, [
    [0, keyParams], [1, sphereBuffer], [2, data.radixKeys], [3, data.radixValues],
  ]);
  // Eight digits of three stages each. Keys and values swap sides every digit,
  // so they end where they started.
  const sortGroups: any[] = [];
  for (let digit = 0; digit < 8; digit++) {
    const even = digit % 2 === 0;
    const keys = even ? data.radixKeys : data.radixKeysScratch;
    const values = even ? data.radixValues : data.radixValuesScratch;
    const nextKeys = even ? data.radixKeysScratch : data.radixKeys;
    const nextValues = even ? data.radixValuesScratch : data.radixValues;
    const params = [0, radixParams, digit * RADIX_PARAMS_STRIDE, 16];
    sortGroups.push(
      bindGroup(device, pipelines.radixHistogram, [params, [1, keys], [3, data.radixHistogram]]),
      bindGroup(device, pipelines.radixPrefix, [params, [3, data.radixHistogram], [4, data.radixPrefixes]]),
      bindGroup(device, pipelines.radixScatter, [params, [1, keys], [2, values], [4, data.radixPrefixes], [5, nextKeys], [6, nextValues]]),
    );
  }
  return {
    capacity, controller, owned,
    spheres: new Float32Array(capacity * 4), sphereBuffer,
    cullData: new ArrayBuffer(CULL_PARAMS_BYTES), cullParams,
    keyData: new ArrayBuffer(80), keyParams, radixParams,
    cullGroup, keyGroup, sortGroups, uploaded: "", sortedCount: 0,
  };
}

function disposeBatch(batch: BatchResources): void {
  batch.controller.dispose();
  for (const buffer of batch.owned) buffer.destroy?.();
}

// The vertex ranges of a batch's levels, most detailed first. Null when a level
// names a mesh the scene does not have.
function levelsFor(host: any, state: GPUDrivenState, config: any, source: any, meshes: any[]): any[] | null {
  if (config.lods?.length > 4) warnOnce(state, `batch "${config.name}" has ${config.lods.length} levels; only the first 4 are drawn`);
  const authored = Array.isArray(config.lods) && config.lods.length > 0 ? config.lods.slice(0, 4) : [{}];
  const levels: any[] = [];
  for (const lod of authored) {
    const own = !lod.meshId || lod.meshId === config.name;
    const mesh = own ? source.mesh : meshes.find((entry: any) => entry && entry.id === lod.meshId);
    const geometry = own ? source.geometry : mesh && host.geometry(mesh);
    if (!geometry || !(geometry.vertexCount > 0)) {
      warnOnce(state, `batch "${config.name}": level mesh "${lod.meshId}" is not in the scene`);
      return null;
    }
    const first = Math.min(Math.max(0, lod.firstIndex | 0), geometry.vertexCount);
    const available = geometry.vertexCount - first;
    levels.push({
      geometry,
      first,
      count: lod.indexCount > 0 ? Math.min(lod.indexCount, available) : available,
      radius: Number(lod.minScreenRadius) || 0,
    });
  }
  return levels;
}

// sphereStretch bounds how far a transform can stretch a radius, as the host's
// cull shader does: the longest column when the columns are at right angles,
// else the root of their summed squares.
function sphereStretch(m: ArrayLike<number>, t: number): number {
  const dot = (a: number, b: number) => m[t + a] * m[t + b] + m[t + a + 1] * m[t + b + 1] + m[t + a + 2] * m[t + b + 2];
  const x = dot(0, 0), y = dot(4, 4), z = dot(8, 8), skew = (d: number, a: number, b: number) => d * d > 1e-8 * a * b;
  return Math.sqrt(skew(dot(0, 4), x, y) || skew(dot(0, 8), x, z) || skew(dot(4, 8), y, z) ? x + y + z : Math.max(x, y, z));
}

const meshSpheres = new WeakMap<object, number[]>();

// meshSphere is [centre x, y, z, radius] of a mesh in its own space: the middle
// of its box, and its farthest vertex from there. Null without positions.
function meshSphere(geometry: any): number[] | null {
  const positions = geometry?.positions;
  if (!positions || positions.length < 3) return null;
  let sphere = meshSpheres.get(positions);
  if (sphere) return sphere;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < positions.length; i += 3) for (let axis = 0; axis < 3; axis++) {
    min[axis] = Math.min(min[axis], positions[i + axis]);
    max[axis] = Math.max(max[axis], positions[i + axis]);
  }
  const [x, y, z] = min.map((value, axis) => (value + max[axis]) / 2);
  let radius = 0;
  for (let i = 0; i + 2 < positions.length; i += 3) radius = Math.max(radius, Math.hypot(positions[i] - x, positions[i + 1] - y, positions[i + 2] - z));
  meshSpheres.set(positions, sphere = [x, y, z, radius]);
  return sphere;
}

// writeSpheres uploads each instance's sphere for culling and returns the part
// of its radius that the mesh really fills, which chooses the level. The host's
// radius is padded and measured from the mesh's origin: safe to cull with, but
// 1.8 times a sphere's size on screen.
function writeSpheres(device: any, batch: BatchResources, source: any): number {
  const mesh = meshSphere(source.geometry);
  const [x, y, z] = mesh || [0, 0, 0];
  // Moved to the mesh's centre, and grown so it still holds the host's sphere.
  const cull = source.radius + Math.hypot(x, y, z);
  const filled = mesh && cull > 0 ? mesh[3] / cull : 1;
  const stamp = source.first + ":" + source.count + ":" + source.content + ":" + cull + ":" + x + ":" + y + ":" + z;
  if (stamp === batch.uploaded) return filled;
  batch.uploaded = stamp;
  const transforms = source.mesh.transforms;
  const spheres = batch.spheres;
  for (let i = 0; i < source.count; i++) {
    const t = i * 16;
    const scale = sphereStretch(transforms, t);
    for (let axis = 0; axis < 3; axis++) {
      spheres[i * 4 + axis] = transforms[t + axis] * x + transforms[t + 4 + axis] * y + transforms[t + 8 + axis] * z + transforms[t + 12 + axis];
    }
    spheres[i * 4 + 3] = cull * (scale > 0 ? scale : 1);
  }
  device.queue.writeBuffer(batch.sphereBuffer, 0, spheres, 0, source.count * 4);
  return filled;
}

function recordBatch(state: GPUDrivenState, encoder: any, batch: BatchResources, source: any, view: any, levels: any[], sort: boolean): void {
  const device = state.device;
  const count = source.count;
  const filled = writeSpheres(device, batch, source);
  const f32 = new Float32Array(batch.cullData);
  const u32 = new Uint32Array(batch.cullData);
  f32.set(view.viewProjection, 0);
  f32.set(view.planes, 16);
  u32.set([view.width, view.height, count, levels.length, 0, source.first, sort ? 1 : 0, 0], 40);
  f32[47] = filled;
  f32.set([0, 1, 2, 3].map((i) => levels[i]?.radius ?? 0), 48);
  u32.set([0, 1, 2, 3].map((i) => levels[i]?.count ?? 0), 52);
  u32.set([0, 1, 2, 3].map((i) => levels[i]?.first ?? 0), 56);
  device.queue.writeBuffer(batch.cullParams, 0, batch.cullData);

  if (sort) {
    new Float32Array(batch.keyData).set(view.viewProjection, 0);
    new Uint32Array(batch.keyData)[16] = count;
    device.queue.writeBuffer(batch.keyParams, 0, batch.keyData);
    if (batch.sortedCount !== count) {
      batch.sortedCount = count;
      const radix = new Uint32Array(8 * RADIX_PARAMS_STRIDE / 4);
      for (let digit = 0; digit < 8; digit++) radix.set([count, digit * 4, Math.ceil(count / 256), 0], digit * RADIX_PARAMS_STRIDE / 4);
      device.queue.writeBuffer(batch.radixParams, 0, radix);
    }
    const pass = encoder.beginComputePass({ label: "gpu-driven-depth-keys" });
    pass.setPipeline(state.depthKeys);
    pass.setBindGroup(0, batch.keyGroup);
    pass.dispatchWorkgroups(Math.ceil(count / 64));
    pass.end();
  }
  batch.controller.recordFrame(encoder, {
    instanceCount: count,
    lightCount: 0,
    cullBindGroup: batch.cullGroup,
    radixPassBindGroups: batch.sortGroups,
    skipRadixSort: !sort,
  });
}

// Writes one light's tile rectangle (min x, min y, max x, max y).
function lightTiles(out: Uint32Array, at: number, light: any, view: any): void {
  const m = view.viewProjection;
  const x = Number(light.x) || 0, y = Number(light.y) || 0, z = Number(light.z) || 0;
  const range = Number(light.range) || 0;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  // An unbounded light, or one that reaches the eye, covers every tile.
  if (!(range > 0) || w <= range) {
    out.set([0, 0, TILES_X - 1, TILES_Y - 1], at);
    return;
  }
  const cx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
  const cy = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
  const rx = range * Math.hypot(m[0], m[4], m[8]) / (w - range);
  const ry = range * Math.hypot(m[1], m[5], m[9]) / (w - range);
  if (cx + rx < -1 || cx - rx > 1 || cy + ry < -1 || cy - ry > 1) {
    out.set([1, 1, 0, 0], at);
    return;
  }
  const tile = (value: number, tiles: number) => Math.max(0, Math.min(tiles - 1, Math.floor(value * tiles)));
  out.set([
    tile((cx - rx) * 0.5 + 0.5, TILES_X), tile(0.5 - (cy + ry) * 0.5, TILES_Y),
    tile((cx + rx) * 0.5 + 0.5, TILES_X), tile(0.5 - (cy - ry) * 0.5, TILES_Y),
  ], at);
}

function recordLightClusters(state: GPUDrivenState, encoder: any, lights: any[], view: any): number {
  const local = (Array.isArray(lights) ? lights : [])
    .filter((light: any) => light && /^(point|spot)$/i.test(String(light.kind)))
    .slice(0, MAX_LIGHTS);
  if (local.length === 0) return 0;
  const device = state.device;
  let clusters = state.clusters;
  if (!clusters) {
    const controller = createGPUDrivenSubgroupController(device, {
      maxInstances: 1, maxLights: MAX_LIGHTS, tileCount: TILES_X * TILES_Y, lodCount: 4, shared: template(state, device.features?.has("subgroups") === true),
    });
    const params = device.createBuffer({ label: "gosx.gpu-driven.light-params", size: 16, usage: USAGE_UNIFORM | USAGE_COPY_DST });
    const bounds = device.createBuffer({ label: "gosx.gpu-driven.light-bounds", size: MAX_LIGHTS * 16, usage: USAGE_STORAGE | USAGE_COPY_DST });
    const group = bindGroup(device, (controller.pipelines as any).cluster, [[0, params], [1, bounds], [2, controller.buffers.clusterMasks]]);
    clusters = state.clusters = { controller, params, bounds, group, data: new Uint32Array(MAX_LIGHTS * 4) };
  }
  local.forEach((light: any, i: number) => lightTiles(clusters.data, i * 4, light, view));
  device.queue.writeBuffer(clusters.bounds, 0, clusters.data, 0, local.length * 4);
  device.queue.writeBuffer(clusters.params, 0, new Uint32Array([TILES_X, TILES_Y, local.length, Math.ceil(MAX_LIGHTS / 32)]));
  clusters.controller.recordFrame(encoder, { instanceCount: 0, lightCount: local.length, clusterBindGroup: clusters.group });
  return local.length;
}

function nextFrame(run: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else (setTimeout(run, 16) as any)?.unref?.();
}

// A still scene draws no frames, and a producer may publish from a worker, so
// look at the rings once per display frame and ask for a frame when one changed.
function watchRings(state: GPUDrivenState): void {
  if (state.watching) return;
  state.watching = true;
  const look = () => {
    if (!liveStates.has(state) || state.rings.size === 0) {
      state.watching = false;
      return;
    }
    let fresh = false;
    state.rings.forEach((ring, name) => {
      const at = ring.published();
      if (state.seen.get(name) === at) return;
      state.seen.set(name, at);
      fresh = true;
    });
    if (fresh) {
      const type = "gosx:scene3d:resource-ready";
      state.canvas?.dispatchEvent?.(typeof CustomEvent === "function" ? new CustomEvent(type) : { type });
    }
    nextFrame(look);
  };
  nextFrame(look);
}

// Sizes a batch's ring for its maximum, so growth does not replace it under the
// producer, and hands it to the host.
function attachRing(state: GPUDrivenState, host: any, name: string, capacity: number): void {
  let ring = state.rings.get(name);
  if (!ring || ring.capacity < capacity) {
    ring = createSABTransformRing(capacity);
    state.rings.set(name, ring);
    state.seen.set(name, ring.published());
  }
  host.setTransformRing(name, ring);
  watchRings(state);
}

function detachRing(state: GPUDrivenState, name: string): void {
  state.rings.delete(name);
  state.seen.delete(name);
  state.host?.setTransformRing(name, null);
}

function dropBatch(state: GPUDrivenState, name: string): void {
  const batch = state.batches.get(name);
  if (!batch) return;
  disposeBatch(batch);
  state.batches.delete(name);
}

// Releases what the settings no longer ask for.
function pruneBatches(state: GPUDrivenState, configs: any[]): void {
  const named = new Map(configs.filter(Boolean).map((config: any) => [config.name, config]));
  for (const name of [...state.batches.keys()]) if (!named.has(name)) dropBatch(state, name);
  for (const name of [...state.rings.keys()]) if (named.get(name)?.sabTransformRing !== true) detachRing(state, name);
}

// One level of the batch's own mesh in any order is what the host already culls
// and draws, with occlusion.
function needsController(config: any): boolean {
  const lods = Array.isArray(config.lods) ? config.lods : [];
  return config.sortByDepth === true || lods.length > 1 || Boolean(lods[0]?.meshId && lods[0].meshId !== config.name);
}

function renderGPUDrivenFrame(ctx: any): any {
  if (!ctx || typeof ctx !== "object") return undefined;
  const owner = ctx.owner;
  const setting = ctx.environment?.gpuDriven;
  if (!owner || !ctx.device || !ctx.encoder || !setting || setting.enabled !== true) return undefined;

  let state = owner._gosxGPUDrivenState as GPUDrivenState | undefined;
  if (!state || state.device !== ctx.device) {
    disposeGPUDriven(owner);
    state = owner._gosxGPUDrivenState = {
      device: ctx.device, templates: new Map(), batches: new Map(), depthKeys: null, clusters: null, warned: new Set(),
      canvas: owner.canvas, host: null, rings: new Map(), seen: new Map(), watching: false,
    } as GPUDrivenState;
    liveStates.add(state);
  }
  const configs: any[] = Array.isArray(setting.batches) ? setting.batches : [];
  pruneBatches(state, configs);
  // Without the host's frame there is nothing to add to: record nothing.
  const host = ctx.bundle?._gosxGPUDrivenHost;
  if (host) state.host = host;
  const view = host?.view?.();
  if (!view || typeof ctx.encoder.beginComputePass !== "function") return { rendered: false, batches: 0, lights: 0 };

  let drawn = 0;
  const meshes = Array.isArray(ctx.bundle?.instancedMeshes) ? ctx.bundle.instancedMeshes : [];
  for (const config of configs) {
    const source = config && host.batch(config.name);
    if (!source) continue;
    const limit = config.maxInstances > 0 ? config.maxInstances : DEFAULT_MAX_INSTANCES;
    if (source.count > limit) {
      warnOnce(state, `batch "${config.name}" has ${source.count} instances, above its maximum of ${limit}`);
      continue;
    }
    if (config.sabTransformRing === true) attachRing(state, host, config.name, Math.max(source.count, limit));
    if (!needsController(config)) {
      dropBatch(state, config.name);
      continue;
    }
    const levels = levelsFor(host, state, config, source, meshes);
    if (!levels) continue;
    let batch = state.batches.get(config.name);
    if (!batch || batch.capacity < source.count) {
      if (batch) disposeBatch(batch);
      batch = createBatch(state, Math.ceil(source.count * 1.25), config.subgroupCulling === true && ctx.device.features?.has("subgroups") === true);
      state.batches.set(config.name, batch);
    }
    recordBatch(state, ctx.encoder, batch, source, view, levels, config.sortByDepth === true);
    host.setLOD(config.name, {
      args: batch.controller.buffers.indirectArgs,
      visible: batch.controller.buffers.visibleIndices,
      geometry: levels.map((level) => level.geometry),
    });
    drawn += 1;
  }
  const lights = recordLightClusters(state, ctx.encoder, ctx.lights, view);
  return { rendered: true, batches: drawn, lights };
}

function disposeGPUDriven(owner: any): void {
  const state = owner?._gosxGPUDrivenState as GPUDrivenState | undefined;
  if (!state) return;
  state.batches.forEach(disposeBatch);
  state.templates.forEach((controller) => controller.dispose());
  state.clusters?.controller.dispose();
  state.clusters?.params.destroy?.();
  state.clusters?.bounds.destroy?.();
  for (const name of [...state.rings.keys()]) detachRing(state, name);
  liveStates.delete(state);
  delete owner._gosxGPUDrivenState;
}

function inScene(canvas: any, scene: any): boolean {
  if (scene === undefined || scene === null) return true;
  for (let node = canvas; node; node = node.parentNode) {
    if (node === scene || (typeof scene === "string" && node.id === scene)) return true;
  }
  return false;
}

/**
 * The ring that feeds one batch's transforms in one scene, once the batch has
 * drawn. scene is the scene's mount element or its id; it may be left out on a
 * page where only one scene has a ring of that name.
 */
function transformRing(batchName: string, scene?: any): any {
  const found: any[] = [];
  liveStates.forEach((state) => {
    const ring = state.rings.get(batchName);
    if (ring && inScene(state.canvas, scene)) found.push(ring);
  });
  if (found.length > 1) console.warn(`[gosx] gpu-driven: several scenes have a batch "${batchName}"; pass transformRing the scene`);
  return found.length === 1 ? found[0] : null;
}

export { renderGPUDrivenFrame, disposeGPUDriven, transformRing };

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_gpu_driven_api = {
    renderGPUDrivenFrame,
    disposeGPUDriven,
    transformRing,
    ...ringHelpers,
  };
}
