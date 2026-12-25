// Draws a GSD3 asset with the texture maps of its materials.
//
// The renderer loads and samples the maps as it does for an ordinary mesh, at any
// size and format. A map shows from the frame after it has loaded. If one
// material of the asset has maps, one pass shades the whole picture. If several
// do, each has a pass of its own over the tiles that show it, as
// cluster-material-tiles-wgpu.mts finds them.

import { MAX_MAPPED_MATERIALS, MaterialTiles, tileLayoutEntries, tileShadeWGSL } from "./cluster-material-tiles-wgpu.mts";
import type { TileFrame } from "./cluster-material-tiles-wgpu.mts";

// A row of the renderer's list of maps. index is the word that says whether the
// map has loaded.
interface MapSlot { prop: string; descriptor: string; role: string; colorSpace: string; index: number }

// What the renderer hands over: its first maps are color, normal, roughness,
// metalness, glow and occlusion.
export interface MapSource {
  slots: MapSlot[];
  // fill loads the maps of a material and lists their views and samplers.
  fill(material: any, loaded: Uint32Array, slots: Array<MapSlot | null>, count: number, views: any[], samplers: any[]): void;
}

export interface MaterialMaps { views: any[]; samplers: any[]; values: Uint32Array }

// The maps of an asset: list has the materials that have loaded a map, in the
// order of their numbers, and named is how many of its materials name one.
export interface AssetMaps { list: MaterialMaps[]; named: number }

interface MapDevice {
  queue: { writeBuffer(buffer: any, offset: number, data: Uint32Array): void };
  createBuffer(descriptor: { label: string; size: number; usage: number }): any;
  createBindGroupLayout(descriptor: object): any;
  createPipelineLayout(descriptor: object): any;
  createShaderModule(descriptor: { label: string; code: string }): any;
  createComputePipeline(descriptor: object): any;
  createBindGroup(descriptor: object): any;
}

const CLUSTER_BYTES = 48, CLUSTER_MATERIAL = 40; // a cluster's record, and where it names its material
const MAP_COUNT = 6, MAP_BYTES = 32;
const MAP_NAMES = ["color", "normal", "roughness", "metalness", "glow", "occlusion"];
// Flags beside the bit for each map: one texture holds occlusion, roughness and
// metalness; the glow has a color of its own.
const MAPS_PACKED = 64, MAPS_GLOW_COLOR = 128;
const TILE_BINDING = 1 + 2 * MAP_COUNT; // the first of the lists' bindings
const MAP_UNIFORM_USAGE = 0x40 | 0x08; // GPUBufferUsage: uniform and copies to it

const assetMaterials = new WeakMap<Uint8Array, number[]>();

// clusterMaterials lists the materials that an asset's clusters name.
function clusterMaterials(clusters: Uint8Array): number[] {
  let found = assetMaterials.get(clusters);
  if (!found) {
    const view = new DataView(clusters.buffer, clusters.byteOffset, clusters.byteLength), seen = new Set<number>();
    for (let at = CLUSTER_MATERIAL; at < clusters.byteLength; at += CLUSTER_BYTES) seen.add(view.getUint32(at, true));
    found = [...seen].sort((a, b) => a - b);
    assetMaterials.set(clusters, found);
  }
  return found;
}

let warned = false;

// assetMaps returns the maps of the materials in a table of clusters, or null if
// there is none to show yet.
export function assetMaps(source: MapSource | undefined, materials: any[] | undefined, clusters: Uint8Array): AssetMaps | null {
  if (!source || !materials) return null;
  const all = clusterMaterials(clusters).filter((index) => namedMaps(source, materials[index]));
  if (all.length > MAX_MAPPED_MATERIALS && !warned) {
    warned = true;
    console.warn(`Scene3D meshlet asset: ${all.length} of its materials have textures, and only the first ${MAX_MAPPED_MATERIALS} show them`);
  }
  const shown = all.slice(0, MAX_MAPPED_MATERIALS);
  const list = shown.map((index) => materialMaps(source, materials[index], index)!).filter((maps) => maps.values[0]);
  return list.length ? { list, named: shown.length } : null;
}

// namedMaps returns the slots of the maps that a material names, or null if it
// names none. An empty slot is one that the packed map fills.
function namedMaps(source: MapSource, material: any): Array<MapSlot | null> | null {
  if (!material) return null;
  const slots: Array<MapSlot | null> = source.slots.slice(0, MAP_COUNT);
  if (material.ormMap || material.textureDescriptors?.orm?.uri) {
    slots[2] = { ...source.slots[2]!, prop: "ormMap", descriptor: "orm", role: "data", colorSpace: "linear" };
    slots[3] = slots[5] = null;
  }
  const named = (slot: MapSlot | null) => slot && (material[slot.prop] || material.textureDescriptors?.[slot.descriptor]?.uri);
  return slots.some(named) ? slots : null;
}

// materialMaps returns the maps of a material, or null if it names none. The
// flags are zero as long as none has loaded.
export function materialMaps(source: MapSource, material: any, index: number): MaterialMaps | null {
  const slots = namedMaps(source, material);
  if (!slots) return null;
  const packed = !slots[3];
  const loaded = new Uint32Array(128), views: any[] = [], samplers: any[] = [];
  source.fill(material, loaded, slots, MAP_COUNT, views, samplers);
  let flags = 0;
  slots.forEach((slot, i) => { if (slot && loaded[slot.index]) flags |= 1 << i; });
  if (flags && packed) flags |= MAPS_PACKED;
  if (flags && (Array.isArray(material.emissive) || material.emissiveColor)) flags |= MAPS_GLOW_COLOR;
  const number = (value: unknown, otherwise: number) => typeof value === "number" && Number.isFinite(value) ? value : otherwise;
  const values = new Uint32Array(MAP_BYTES / 4), floats = new Float32Array(values.buffer);
  values[0] = flags;
  values[1] = index;
  floats[2] = number(material.normalScale, 1);
  floats[3] = Math.min(1, Math.max(0, number(material.occlusionStrength, 1)));
  floats[4] = number(material.normalUVScale?.[0], 1);
  floats[5] = number(material.normalUVScale?.[1], 1);
  floats[6] = number(material.emissive, 0);
  return { views, samplers, values };
}

const sampleMap = (name: string, uv = "uv", dx = "duvdx", dy = "duvdy") => `textureSampleGrad(${name}Map, ${name}Sampler, ${uv}, ${dx}, ${dy})`;

interface MapSnippets {
  texBindings: string[]; texHelpers: string[]; normalLine: string; tbnLines: string[]; materialLines: string[];
  own?: string; background?: string; entry?: string;
}

// mapSnippets are the parts of the shading shader that differ with maps. With
// tiles, a pass shades the samples of one slot, own tells which those are, and
// maps.material is the slot.
export function mapSnippets(tiles?: boolean): MapSnippets {
  return {
    ...(tiles ? { own: "vbSlot(vis) == maps.material", background: "maps.material == 0u", entry: tileShadeWGSL(TILE_BINDING, "maps.material") } : {}),
    texBindings: [
      "struct VBMaps { flags: u32, material: u32, normalScale: f32, occlusion: f32, normalUV: vec2f, glow: f32, pad: f32 };",
      "@group(1) @binding(0) var<uniform> maps: VBMaps;",
      ...MAP_NAMES.flatMap((name, i) => [
        `@group(1) @binding(${1 + i}) var ${name}Map: texture_2d<f32>;`,
        `@group(1) @binding(${1 + MAP_COUNT + i}) var ${name}Sampler: sampler;`,
      ]),
    ],
    texHelpers: [
      // e1, e2, d1 and d2 are the triangle's edges in the world and in the map.
      "fn vbMapNormal(texel: vec3f, N: vec3f, vertexT: vec3f, side: f32, e1: vec3f, e2: vec3f, d1: vec2f, d2: vec2f) -> vec3f {",
      "    var T = vertexT; var across = side;",
      "    if (side == 0.0) {", // the mesh has no tangents
      "        let turn = select(-1.0, 1.0, d1.x * d2.y >= d1.y * d2.x);",
      "        T = (e1 * d2.y - e2 * d1.y) * turn;",
      "        across = dot(cross(N, T), (e2 * d1.x - e1 * d2.x) * turn);",
      "    }",
      "    T = T - N * dot(N, T);",
      "    if (dot(T, T) < 1e-24) { return N; }",
      "    T = normalize(T);",
      "    let B = cross(N, T) * select(-1.0, 1.0, across >= 0.0);",
      "    return normalize(T * texel.x + B * texel.y + N * texel.z);",
      "}",
    ],
    normalLine: "    let geomN = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);",
    tbnLines: [],
    materialLines: [
      tiles ? "    let shown = maps.flags;" : "    let shown = select(0u, maps.flags, matId == maps.material);",
      "    var baseColor = mat0.rgb;",
      `    if ((shown & 1u) != 0u) { baseColor *= ${sampleMap("color")}.rgb; }`,
      "    var N = geomN;",
      "    if ((shown & 2u) != 0u) {",
      `        let texel = ${sampleMap("normal", "uv * maps.normalUV", "duvdx * maps.normalUV", "duvdy * maps.normalUV")}.rgb * 2.0 - 1.0;`,
      "        N = vbMapNormal(vec3f(texel.xy * maps.normalScale, texel.z), geomN, tRaw, t0.w, wp1 - wp0, wp2 - wp0, uv1 - uv0, uv2 - uv0);",
      "    }",
      "    var orm = vec3f(1.0);",
      `    if ((shown & 4u) != 0u) { orm = ${sampleMap("roughness")}.rgb; }`,
      `    let packedORM = (shown & ${MAPS_PACKED}u) != 0u;`,
      "    if (!packedORM) {",
      "        orm.r = 1.0; orm.b = 1.0;",
      `        if ((shown & 8u) != 0u) { orm.b = ${sampleMap("metalness")}.b; }`,
      `        if ((shown & 32u) != 0u) { orm.r = ${sampleMap("occlusion")}.r; }`,
      "    }",
      "    vbOcclusion = mix(1.0, clamp(orm.r, 0.0, 1.0), maps.occlusion);",
      "    let metallic = clamp(mat2.x * orm.b, 0.0, 1.0); let ior = max(mat2.y, 1.0);",
      "    let rough = clamp(mat1.w * orm.g, 0.04, 1.0);",
      "    let roughness = clamp(sqrt(rough * rough + normalVariance * 0.5), 0.04, 1.0);",
      "    var emissive = mat1.rgb;",
      `    if (shown != 0u && (shown & ${MAPS_GLOW_COLOR}u) == 0u) { emissive = vec3f(maps.glow); if ((shown & 16u) == 0u) { emissive *= baseColor; } }`,
      `    if ((shown & 16u) != 0u) { emissive *= ${sampleMap("glow")}.rgb; }`,
    ],
  };
}

// The uniform and the bind group of one pass.
class MapPass {
  #device: MapDevice;
  #uniform: any;
  #sent: Uint32Array | null = null;
  #bound: { resources: any[]; group: any } | null = null;

  constructor(device: MapDevice, label: string) {
    this.#device = device;
    this.#uniform = device.createBuffer({ label: label + "maps", size: MAP_BYTES, usage: MAP_UNIFORM_USAGE });
  }

  // group binds the maps with these values. revision changes with the lists.
  group(layout: any, maps: MaterialMaps, values: Uint32Array, revision: number, lists: object[]): any {
    if (!this.#sent || values.some((value, i) => value !== this.#sent![i])) {
      this.#device.queue.writeBuffer(this.#uniform, 0, values);
      this.#sent = values;
    }
    const resources = [revision, ...maps.views, ...maps.samplers];
    if (!this.#bound || resources.some((resource, i) => resource !== this.#bound!.resources[i])) {
      this.#bound = { resources, group: this.#device.createBindGroup({ layout, entries: [
        { binding: 0, resource: { buffer: this.#uniform } },
        ...maps.views.flatMap((view, i) => [
          { binding: 1 + i, resource: view },
          { binding: 1 + MAP_COUNT + i, resource: maps.samplers[i] },
        ]),
        ...lists,
      ] }) };
    }
    return this.#bound.group;
  }

  destroy(): void { this.#uniform.destroy?.(); }
}

// MapShading shades an asset that has maps. frameLayout is the layout of the
// bindings that every shading pipeline shares, and code the shader made with
// mapSnippets. scene is there if several materials have maps: the scene's shader
// structs, and the samples in a pixel.
export class MapShading {
  readonly tiled: boolean;
  #device: MapDevice;
  #label: string;
  #layout: any;
  #pipeline: any;
  #tiles: MaterialTiles | null;
  #passes: MapPass[] = [];

  constructor(device: MapDevice, label: string, frameLayout: any, code: string, scene?: { structs: string; samples: number }) {
    const visibility = 4; // GPUShaderStage.COMPUTE
    this.#device = device;
    this.#label = label;
    this.tiled = Boolean(scene);
    this.#tiles = scene ? new MaterialTiles(device, label, scene.structs, scene.samples) : null;
    this.#layout = device.createBindGroupLayout({ label: label + "maps-bgl", entries: [
      { binding: 0, visibility, buffer: { type: "uniform" } },
      ...MAP_NAMES.flatMap((_, i) => [
        { binding: 1 + i, visibility, texture: { sampleType: "float" } },
        { binding: 1 + MAP_COUNT + i, visibility, sampler: { type: "filtering" } },
      ]),
      ...(scene ? tileLayoutEntries(TILE_BINDING) : []),
    ] });
    this.#pipeline = device.createComputePipeline({ label: label + "shade-maps-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [frameLayout, this.#layout] }),
      compute: { module: device.createShaderModule({ label: label + "shade-maps-wgsl", code }), entryPoint: "shadeVisBuffer" } });
  }

  // prepare runs before the pass begins.
  prepare(encoder: any, maps: AssetMaps, frame: TileFrame): void {
    this.#tiles?.prepare(encoder, maps.list.map(({ values }) => values[1]!), maps.named, frame.width, frame.height);
  }

  // shade draws the picture. frameGroup holds the bindings of frameLayout. It
  // returns how many lists of tiles it drew.
  shade(pass: any, frameGroup: any, maps: AssetMaps, frame: TileFrame): number {
    const tiles = this.#tiles;
    tiles?.list(pass, frame);
    pass.setPipeline(this.#pipeline);
    pass.setBindGroup(0, frameGroup);
    if (!tiles) {
      pass.setBindGroup(1, this.#pass(0).group(this.#layout, maps.list[0]!, maps.list[0]!.values, 0, []));
      pass.dispatchWorkgroups(Math.ceil(frame.width / 8), Math.ceil(frame.height / 8), 1);
      return 0;
    }
    const slots = Math.min(maps.list.length + 1, tiles.slots);
    for (let slot = 0; slot < slots; slot++) {
      // Slot 0 has no maps, but the shader still wants some.
      const shown = maps.list[slot ? slot - 1 : 0]!, values = slot ? shown.values.slice() : new Uint32Array(MAP_BYTES / 4);
      values[1] = slot;
      pass.setBindGroup(1, this.#pass(slot).group(this.#layout, shown, values, tiles.revision, tiles.bindings(TILE_BINDING)));
      tiles.shade(pass, slot);
    }
    return slots;
  }

  #pass(slot: number): MapPass { return this.#passes[slot] ||= new MapPass(this.#device, this.#label); }

  destroy(): void {
    this.#tiles?.destroy();
    for (const pass of this.#passes) pass.destroy();
  }
}
