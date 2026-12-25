// Finds out which parts of the picture show which material of a GSD3 asset.
//
// A shader can bind the textures of a few materials at most, so an asset with
// several textured materials is shaded in one pass for each. The picture is cut
// into tiles of 8 by 8 pixels. A compute pass lists the tiles that show each
// material, and the pass of a material shades the tiles on its list alone.
//
// Materials with textures take the slots from 1 on. Slot 0 is all the rest: the
// background and the materials that have none.

import { largestBinding } from "./cluster-pages-wgpu.mts";

// The shader looks for 64 slots, one for each of its 64 threads.
const SLOTS = 64;
export const MAX_MAPPED_MATERIALS = SLOTS - 1;

// Tiles in a row of a dispatch. A list can hold more than the 65,535 workgroups
// that a device takes in one direction.
const ROW = 128;
const TILE = 8;

const LIST_DRAW_BYTES = 16; // the three sizes of a dispatch, and the length of the list
// GPUBufferUsage: 0x80 storage, 0x100 indirect, 0x08 copies to it.
const LIST_USAGE = 0x80, DRAW_USAGE = 0x80 | 0x100 | 0x08, SLOT_USAGE = 0x80 | 0x08;

interface TileDevice {
  limits?: { maxStorageBufferBindingSize?: number; maxBufferSize?: number };
  queue: { writeBuffer(buffer: any, offset: number, data: Uint32Array): void };
  createBuffer(descriptor: { label: string; size: number; usage: number }): any;
  createBindGroupLayout(descriptor: object): any;
  createPipelineLayout(descriptor: object): any;
  createShaderModule(descriptor: { label: string; code: string }): any;
  createComputePipeline(descriptor: object): any;
  createBindGroup(descriptor: object): any;
}

// The scene's buffers and the visibility buffer of this frame.
export interface TileFrame { viewUniforms: any; meshlets: any; instancesMaterials: any; visView: any; width: number; height: number }

// slotWGSL reads the slot of the surface at a sample. The shader declares view,
// meshlets, instancesMaterials and slotOf.
const slotWGSL = `
fn vbSlot(vis: vec4u) -> u32 {
  let cluster = vis.x | (vis.y << 16u);
  if (cluster == 0xffffffffu) { return 0u; }
  let info = instancesMaterials[view.offsets.x + (cluster >> 14u) * 8u + 5u];
  let own = meshlets[info.x + (cluster & 0x3fffu)].materialId;
  let material = select(own, info.z, own == 0xffffffffu);
  if (material >= arrayLength(&slotOf)) { return 0u; }
  return slotOf[material];
}`;

const visTexture = (samples: number) => samples > 1 ? "texture_multisampled_2d<u32>" : "texture_2d<u32>";

// tileListWGSL lists the tiles of each slot, and counts them into the arguments
// of its dispatch.
export function tileListWGSL(structs: string, samples: number): string {
  return `${structs}
@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;
@group(0) @binding(1) var visTex: ${visTexture(samples)};
@group(0) @binding(2) var<storage, read> meshlets: array<GPUMeshletDesc>;
@group(0) @binding(3) var<storage, read> instancesMaterials: array<vec4u>;
@group(0) @binding(4) var<storage, read> slotOf: array<u32>;
@group(0) @binding(5) var<storage, read_write> tiles: array<u32>;
@group(0) @binding(6) var<storage, read_write> draws: array<array<atomic<u32>, 4>>;
var<workgroup> found: array<atomic<u32>, 2>;
${slotWGSL}
@compute @workgroup_size(${TILE}, ${TILE}, 1)
fn listTiles(@builtin(global_invocation_id) pixel: vec3u, @builtin(workgroup_id) tile: vec3u, @builtin(local_invocation_index) slot: u32) {
  if (all(pixel.xy < textureDimensions(visTex))) {
    var last = vec4u(0u);
    for (var s = 0; s < ${samples}; s++) {
      let vis = textureLoad(visTex, vec2i(pixel.xy), s);
      if (s == 0 || any(vis != last)) {
        let shown = vbSlot(vis);
        atomicOr(&found[shown >> 5u], 1u << (shown & 31u));
      }
      last = vis;
    }
  }
  workgroupBarrier();
  if (slot >= arrayLength(&draws) || ((atomicLoad(&found[slot >> 5u]) >> (slot & 31u)) & 1u) == 0u) { return; }
  let at = atomicAdd(&draws[slot][3], 1u);
  tiles[slot * (arrayLength(&tiles) / arrayLength(&draws)) + at] = tile.x | (tile.y << 16u);
  atomicMax(&draws[slot][0], min(at + 1u, ${ROW}u));
  atomicMax(&draws[slot][1], at / ${ROW}u + 1u);
  atomicStore(&draws[slot][2], 1u);
}
`;
}

// tileShadeWGSL is the entry point of a shading pass over a list, which calls
// shadePixel. first is the number of its first binding in group 1, and slot the
// expression that gives the pass's slot.
export function tileShadeWGSL(first: number, slot: string): string {
  return `
@group(1) @binding(${first}) var<storage, read> slotOf: array<u32>;
@group(1) @binding(${first + 1}) var<storage, read> tiles: array<u32>;
@group(1) @binding(${first + 2}) var<storage, read> draws: array<vec4u>;
${slotWGSL}
@compute @workgroup_size(${TILE}, ${TILE}, 1)
fn shadeVisBuffer(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u) {
  let at = group.y * ${ROW}u + group.x;
  if (at >= draws[${slot}].w) { return; }
  let tile = tiles[${slot} * (arrayLength(&tiles) / arrayLength(&draws)) + at];
  let pixel = vec2u(tile & 0xffffu, tile >> 16u) * ${TILE}u + local.xy;
  if (all(pixel < textureDimensions(visTex))) { shadePixel(vec3u(pixel, 0u)); }
}
`;
}

export const tileLayoutEntries = (first: number) => [0, 1, 2].map((i) =>
  ({ binding: first + i, visibility: 4, buffer: { type: "read-only-storage" } }));

// MaterialTiles holds the lists.
export class MaterialTiles {
  // revision goes up when the buffers of bindings() are new ones.
  revision = 0;
  // slots is how many have a list. A picture of 8,192 by 4,320 pixels has room
  // for 60 on a device with the lowest limits. The materials after them count as
  // ones without textures.
  slots = 0;
  #device: TileDevice;
  #label: string;
  #layout: any;
  #pipeline: any;
  #slotOf: any = null;
  #tiles: any = null;
  #draws: any = null;
  #tileCount = 0;
  #sent: Uint32Array | null = null;
  #bound: { resources: any[]; group: any } | null = null;

  constructor(device: TileDevice, label: string, structs: string, samples: number) {
    this.#device = device;
    this.#label = label;
    const visibility = 4; // GPUShaderStage.COMPUTE
    const buffer = (binding: number, type: string) => ({ binding, visibility, buffer: { type } });
    this.#layout = device.createBindGroupLayout({ label: label + "material-tiles-bgl", entries: [
      buffer(0, "uniform"),
      { binding: 1, visibility, texture: { sampleType: "uint", multisampled: samples > 1 } },
      buffer(2, "read-only-storage"), buffer(3, "read-only-storage"), buffer(4, "read-only-storage"),
      buffer(5, "storage"), buffer(6, "storage"),
    ] });
    this.#pipeline = device.createComputePipeline({ label: label + "material-tiles-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.#layout] }),
      compute: { module: device.createShaderModule({ label: label + "material-tiles-wgsl", code: tileListWGSL(structs, samples) }), entryPoint: "listTiles" } });
  }

  // prepare makes room for a picture, and gives materials[i] the slot i + 1. count
  // is how many slots the asset can come to need. It runs before the pass begins.
  prepare(encoder: any, materials: number[], count: number, width: number, height: number): void {
    const tileCount = Math.ceil(width / TILE) * Math.ceil(height / TILE);
    const slots = Math.min(SLOTS, Math.max(count, materials.length) + 1, Math.floor(largestBinding(this.#device.limits) / (tileCount * 4)));
    if (slots !== this.slots || tileCount !== this.#tileCount) {
      this.slots = slots;
      this.#tileCount = tileCount;
      this.#tiles?.destroy?.();
      this.#draws?.destroy?.();
      this.#tiles = this.#buffer("material-tiles", slots * tileCount * 4, LIST_USAGE);
      this.#draws = this.#buffer("material-tile-draws", slots * LIST_DRAW_BYTES, DRAW_USAGE);
    }
    const table = new Uint32Array(Math.max(1, ...materials.map((material) => material + 1)));
    materials.slice(0, slots - 1).forEach((material, i) => { table[material] = i + 1; });
    if (!this.#sent || table.length !== this.#sent.length) {
      this.#slotOf?.destroy?.();
      this.#slotOf = this.#buffer("material-slots", table.byteLength, SLOT_USAGE);
      this.#sent = null;
    }
    if (!this.#sent || table.some((slot, i) => slot !== this.#sent![i])) {
      this.#device.queue.writeBuffer(this.#slotOf, 0, table);
      this.#sent = table;
    }
    encoder.clearBuffer(this.#draws);
  }

  #buffer(name: string, size: number, usage: number): any {
    this.revision++;
    return this.#device.createBuffer({ label: this.#label + name, size, usage });
  }

  // list fills the lists from what this frame has drawn.
  list(pass: any, frame: TileFrame): void {
    const resources = [frame.viewUniforms, frame.visView, frame.meshlets, frame.instancesMaterials, this.#slotOf, this.#tiles, this.#draws];
    if (!this.#bound || resources.some((resource, i) => resource !== this.#bound!.resources[i])) {
      this.#bound = { resources, group: this.#device.createBindGroup({ label: this.#label + "material-tiles", layout: this.#layout,
        entries: resources.map((resource, binding) => ({ binding, resource: binding === 1 ? resource : { buffer: resource } })) }) };
    }
    pass.setPipeline(this.#pipeline);
    pass.setBindGroup(0, this.#bound.group);
    pass.dispatchWorkgroups(Math.ceil(frame.width / TILE), Math.ceil(frame.height / TILE), 1);
  }

  // bindings are what tileShadeWGSL reads.
  bindings(first: number): object[] {
    return [this.#slotOf, this.#tiles, this.#draws].map((buffer, i) => ({ binding: first + i, resource: { buffer } }));
  }

  // shade draws the tiles of a slot with the pipeline and bind groups of the pass.
  shade(pass: any, slot: number): void {
    pass.dispatchWorkgroupsIndirect(this.#draws, slot * LIST_DRAW_BYTES);
  }

  destroy(): void {
    for (const buffer of [this.#slotOf, this.#tiles, this.#draws]) buffer?.destroy?.();
  }
}
