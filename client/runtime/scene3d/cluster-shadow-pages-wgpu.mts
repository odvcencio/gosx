// Draws the copies of a GSD3 asset into the pages of virtual shadow maps.
//
// vsm-wgpu.ts keeps a page until something in it changes, so a frame has only a
// few new ones: a strip along the edge of a level that has moved, or none. The
// walk skips every copy and cluster that touches none of them.
//
// The new pages of a level lie anywhere in the pool. So the level is drawn once
// into a texture of its own, and its new pages are copied from there into the
// pool, where the nearer surface wins. A triangle is drawn once however many
// pages it touches. Large levels are drawn in several tiles.
import type { HierarchyBuffer } from "./cluster-hierarchy-wgpu.mts";
import type { ShadowDevice, ShadowEncoder, ShadowMap } from "./cluster-shadows-wgpu.mts";

// The pages that a frame has drawn the ordinary casters into.
export interface NewPages {
  pool: unknown;
  pageSize: number;
  // Pages on each side of a level.
  axis: number;
  // Whether these are all the pages that are in use, of the scene and of a level.
  whole: boolean;
  levels: Array<{ matrix: ArrayLike<number>; whole: boolean; pages: Array<{ vx: number; vy: number; physX: number; physY: number }> }>;
}

interface PageTexture { createView(): unknown; destroy(): void }
interface PagesDevice extends ShadowDevice { createTexture(descriptor: unknown): PageTexture }

// The most texels on each side of a tile. The walk's mask has this many cells
// on each side.
const TILE_TEXELS = 2048, CELLS = 16;
// The slots before this one are for ordinary shadow maps.
const FIRST_SLOT = 16;

const COPY_WGSL = `
@group(0) @binding(0) var drawn: texture_depth_2d;
struct Corner { @builtin(position) at: vec4f, @location(0) @interpolate(flat) shift: vec2i };
@vertex fn vertexMain(@builtin(vertex_index) i: u32, @location(0) shift: vec2i) -> Corner {
    return Corner(vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0), shift);
}
@fragment fn fragmentMain(corner: Corner) -> @builtin(frag_depth) f32 {
    return textureLoad(drawn, vec2i(corner.at.xy) + corner.shift, 0);
}`;

// The part of a level's matrix that covers size pages each way from page (x, y).
export function tileMatrix(level: ArrayLike<number>, axis: number, x: number, y: number, size: number): Float32Array {
  const out = Float32Array.from(level);
  for (let i = 0; i < 16; i += 4) {
    out[i] = (axis * level[i]! + (axis - 2 * x - size) * level[i + 3]!) / size;
    out[i + 1] = (axis * level[i + 1]! + (2 * y + size - axis) * level[i + 3]!) / size;
  }
  return out;
}

// Marks the cells that page (x, y) touches in a tile of size pages each way.
function markCells(cells: Uint32Array, x: number, y: number, size: number): void {
  const scale = CELLS / size;
  for (let row = Math.floor(y * scale); row < (y + 1) * scale; row++) {
    for (let cell = Math.floor(x * scale); cell < (x + 1) * scale; cell++) cells[row >> 1]! |= 1 << (row & 1) * CELLS + cell;
  }
}

export class ShadowPages {
  #device: PagesDevice;
  #layout: unknown = null;
  #pipeline: unknown = null;
  #tile: { texels: number; texture: PageTexture; view: unknown; group: unknown } | null = null;
  // Where each new page is in its tile, less where it goes in the pool.
  #shifts: HierarchyBuffer | null = null;

  constructor(device: PagesDevice) { this.#device = device; }

  // maps lists the views that fill the new pages, for ClusterShadows.encode.
  maps({ pool, pageSize, axis, levels }: NewPages): ShadowMap[] {
    const size = Math.min(axis, Math.max(1, Math.floor(TILE_TEXELS / pageSize))), across = Math.ceil(axis / size);
    const count = levels.reduce((sum, level) => sum + level.pages.length, 0);
    if (!count) return [];
    const tile = this.#ready(size * pageSize);
    const shifts = new Int32Array(count * 2), maps: ShadowMap[] = [];
    let at = 0;
    levels.forEach(({ matrix, pages, whole }, level) => {
      const tiles = new Map<number, typeof pages>();
      for (const page of pages) {
        const key = Math.floor(page.vy / size) * across + Math.floor(page.vx / size), mine = tiles.get(key);
        if (mine) mine.push(page); else tiles.set(key, [page]);
      }
      for (const [key, mine] of tiles) {
        const x = key % across * size, y = Math.floor(key / across) * size, first = at, cells = new Uint32Array(CELLS / 2 + 1);
        cells[CELLS / 2] = whole ? 0 : 1;
        for (const { vx, vy, physX, physY } of mine) {
          shifts.set([(vx - x - physX) * pageSize, (vy - y - physY) * pageSize], 2 * at++);
          markCells(cells, vx - x, vy - y, size);
        }
        maps.push({ view: tile.view, matrix: tileMatrix(matrix, axis, x, y, size), size: tile.texels, cells, slot: FIRST_SLOT + level * across * across + key,
          copy: (encoder) => this.#copy(encoder, tile.group, pool, pageSize, mine, first) });
      }
    });
    if (!this.#shifts || this.#shifts.size < shifts.byteLength) {
      this.#shifts?.destroy?.();
      this.#shifts = this.#device.createBuffer({ label: "gosx-cluster-shadow-shifts", size: Math.max(2048, shifts.byteLength), usage: 0x20 | 0x08 });
    }
    this.#device.queue.writeBuffer(this.#shifts, 0, new Uint8Array(shifts.buffer));
    return maps;
  }

  destroy(): void {
    this.#tile?.texture.destroy();
    this.#shifts?.destroy?.();
    this.#tile = this.#shifts = null;
  }

  #copy(encoder: ShadowEncoder, group: unknown, pool: unknown, pageSize: number, pages: Array<{ physX: number; physY: number }>, first: number): void {
    const pass = encoder.beginRenderPass({ label: "gosx-cluster-shadow-pages", colorAttachments: [],
      depthStencilAttachment: { view: pool, depthLoadOp: "load", depthStoreOp: "store" } });
    pass.setPipeline(this.#pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, this.#shifts!, 0, this.#shifts!.size);
    pages.forEach(({ physX, physY }, i) => {
      pass.setViewport(physX * pageSize, physY * pageSize, pageSize, pageSize, 0, 1);
      pass.draw(3, 1, 0, first + i);
    });
    pass.end();
  }

  #ready(texels: number) {
    const device = this.#device;
    if (!this.#pipeline) {
      const module = device.createShaderModule({ label: "gosx-cluster-shadow-pages", code: COPY_WGSL });
      this.#layout = device.createBindGroupLayout({ label: "gosx-cluster-shadow-pages", entries: [{ binding: 0, visibility: 0x2, texture: { sampleType: "depth" } }] });
      this.#pipeline = device.createRenderPipeline({
        label: "gosx-cluster-shadow-pages",
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.#layout] }),
        vertex: { module, entryPoint: "vertexMain", buffers: [{ arrayStride: 8, stepMode: "instance", attributes: [{ shaderLocation: 0, offset: 0, format: "sint32x2" }] }] },
        fragment: { module, entryPoint: "fragmentMain", targets: [] },
        primitive: { topology: "triangle-list" },
        depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" },
      });
    }
    if (this.#tile?.texels !== texels) {
      this.#tile?.texture.destroy();
      const texture = device.createTexture({ label: "gosx-cluster-shadow-tile", size: [texels, texels], format: "depth24plus", usage: 0x10 | 0x04 });
      const view = texture.createView();
      this.#tile = { texels, texture, view, group: device.createBindGroup({ label: "gosx-cluster-shadow-pages", layout: this.#layout, entries: [{ binding: 0, resource: view }] }) };
    }
    return this.#tile!;
  }
}
