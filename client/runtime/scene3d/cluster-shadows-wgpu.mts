// Draws the copies of a GSD3 asset into the renderer's shadow maps.
//
// Each map is one more view for the walk in cluster-hierarchy-wgpu.mts, so its
// detail suits the texels of that map: a distant cascade gets a few triangles
// for each copy. A map has no depth from an earlier frame, so one phase finds
// everything that the light sees.
//
// The renderer has already drawn its own casters when this runs. The copies are
// added to the same maps, so they shade each other and every other surface.
import type { ClusterHierarchy, HierarchyBuffer, HierarchyComputePass, HierarchyDevice, HierarchyScene } from "./cluster-hierarchy-wgpu.mts";

export interface ShadowMap {
  view: unknown;
  // World space to the map's clip space, with depth from 0 to 1.
  matrix: ArrayLike<number>;
  size: number;
  // For a map that is cleared first: a bit for each cell of 16 by 16 that is of
  // interest, two rows to a word, then whether the light has more pages than the
  // new ones, and what to do when the map is drawn.
  cells?: Uint32Array;
  // Which map of the scene this is, if that is not its place in the list.
  slot?: number;
  copy?: (encoder: ShadowEncoder) => void;
}

interface ShadowPass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, group: unknown): void;
  setVertexBuffer(slot: number, buffer: HierarchyBuffer, offset: number, size: number): void;
  setViewport(x: number, y: number, width: number, height: number, near: number, far: number): void;
  draw(vertices: number, instances: number, firstVertex: number, firstInstance: number): void;
  drawIndirect(buffer: HierarchyBuffer, offset: number): void;
  end(): void;
}

export interface ShadowEncoder {
  clearBuffer(buffer: HierarchyBuffer, offset: number, size: number): void;
  beginComputePass(descriptor: { label: string }): HierarchyComputePass & { end(): void };
  beginRenderPass(descriptor: unknown): ShadowPass;
}

export interface ShadowDevice extends HierarchyDevice {
  createRenderPipeline(descriptor: unknown): unknown;
}

export interface ShadowScene extends Omit<HierarchyScene, "view" | "viewLate" | "drawArgs"> {
  vertices: HierarchyBuffer;
  indices: HierarchyBuffer;
  // Where the draw records start in their buffer, in bytes.
  recordStart: number;
  viewBytes: number;
  // Fills a uniform buffer for one map.
  writeView(map: ShadowMap, eye: [number, number, number], buffer: HierarchyBuffer): void;
}

export interface Bounds { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }

interface Copy { model: ArrayLike<number>; boundsCenter: ArrayLike<number>; boundsRadius: number }

// GPUBufferUsage: storage, vertex, indirect and copies both ways, then uniform and copies to it.
const SHADOW_RECORD_USAGE = 0x80 | 0x20 | 0x100 | 0x08 | 0x04, SHADOW_VIEW_USAGE = 0x40 | 0x08;
const SHADOW_RECORD_BYTES = 20;
// Where the draw buffer's header has the drawIndirect record, and the count of
// triangles drawn into all of the frame's maps.
const SHADOW_DRAW_AT = 16, SHADOW_TRIANGLES_AT = 48;

const shadowBoxes = new WeakMap<object, Bounds>();

// The world-space box around every copy.
export function copyBounds(input: { instances: Copy[] }): Bounds {
  let box = shadowBoxes.get(input);
  if (box) return box;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const { model: m, boundsCenter: c, boundsRadius } of input.instances) {
    const axis = (i: number) => Math.hypot(m[i]!, m[i + 1]!, m[i + 2]!);
    const r = boundsRadius * Math.max(axis(0), axis(4), axis(8));
    for (let i = 0; i < 3; i++) {
      const at = m[i]! * c[0]! + m[4 + i]! * c[1]! + m[8 + i]! * c[2]! + m[12 + i]!;
      lo[i] = Math.min(lo[i]!, at - r);
      hi[i] = Math.max(hi[i]!, at + r);
    }
  }
  box = { minX: lo[0]!, minY: lo[1]!, minZ: lo[2]!, maxX: hi[0]!, maxY: hi[1]!, maxZ: hi[2]! };
  shadowBoxes.set(input, box);
  return box;
}

// Where a map's rays start: the light itself for a spot light, and a point far
// up the light for a directional one, whose rays are parallel.
export function lightEye(m: ArrayLike<number>): [number, number, number] {
  const row = (i: number) => [m[i]!, m[4 + i]!, m[8 + i]!, m[12 + i]!] as const;
  const a = row(0), b = row(1), w = row(3);
  const cross = (p: readonly number[], q: readonly number[]) =>
    [p[1]! * q[2]! - p[2]! * q[1]!, p[2]! * q[0]! - p[0]! * q[2]!, p[0]! * q[1]! - p[1]! * q[0]!] as const;
  if (Math.hypot(w[0], w[1], w[2]) < 1e-9) {
    const z = row(2), far = -1e12 / (Math.hypot(z[0], z[1], z[2]) || 1);
    return [z[0] * far, z[1] * far, z[2] * far];
  }
  // The point that the map's left-right, up-down and distance rows all call 0.
  const bw = cross(b, w), wa = cross(w, a), ab = cross(a, b);
  const det = a[0] * bw[0] + a[1] * bw[1] + a[2] * bw[2];
  const at = (i: 0 | 1 | 2) => -(a[3] * bw[i] + b[3] * wa[i] + w[3] * ab[i]) / det;
  return [at(0), at(1), at(2)];
}

export class ClusterShadows {
  #device: ShadowDevice;
  #layout: unknown;
  #pipeline: unknown;
  #records: HierarchyBuffer | null = null;
  #views = new Map<number, { uniforms: HierarchyBuffer; bound: unknown[]; group: unknown }>();

  // rasterWGSL is the visibility buffer's own vertex shader for the same records.
  constructor(device: ShadowDevice, rasterWGSL: string) {
    this.#device = device;
    this.#layout = device.createBindGroupLayout({ label: "gosx-cluster-shadow", entries: ["uniform", "read-only-storage", "read-only-storage", "read-only-storage"]
      .map((type, binding) => ({ binding, visibility: 0x1, buffer: { type } })) });
    this.#pipeline = device.createRenderPipeline({
      label: "gosx-cluster-shadow",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.#layout] }),
      vertex: { module: device.createShaderModule({ label: "gosx-cluster-shadow", code: rasterWGSL }), entryPoint: "vertexMain", buffers: [
        { arrayStride: SHADOW_RECORD_BYTES, stepMode: "instance", attributes: [0, 8, 16].map((offset, shaderLocation) => ({ shaderLocation, offset, format: "uint32" })) },
      ] },
      // The far side of each surface, like the renderer's own casters.
      primitive: { topology: "triangle-list", cullMode: "front", frontFace: "ccw" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
    });
  }

  encode(encoder: ShadowEncoder, walk: ClusterHierarchy, scene: ShadowScene, maps: ShadowMap[]): void {
    const bytes = scene.recordStart + walk.draws * SHADOW_RECORD_BYTES;
    if (!this.#records || this.#records.size < bytes) {
      this.#records?.destroy?.();
      this.#records = this.#device.createBuffer({ label: "gosx-cluster-shadow-records", size: bytes, usage: SHADOW_RECORD_USAGE });
    }
    const records = this.#records;
    encoder.clearBuffer(records, 0, 64);
    maps.forEach((map, i) => {
      const slot = map.slot ?? i, { uniforms, group } = this.#view(slot, scene);
      scene.writeView(map, lightEye(map.matrix), uniforms);
      if (i > 0) encoder.clearBuffer(records, SHADOW_DRAW_AT, 16);
      const find = encoder.beginComputePass({ label: "gosx-cluster-shadow-cull" });
      walk.encodeView(find, { view: uniforms, viewLate: uniforms, meshlets: scene.meshlets, instances: scene.instances, drawArgs: records,
        notes: scene.notes, hiz: scene.hiz, instanceCount: scene.instanceCount }, slot);
      find.end();
      const draw = encoder.beginRenderPass({ label: "gosx-cluster-shadow", colorAttachments: [],
        depthStencilAttachment: { view: map.view, depthLoadOp: map.copy ? "clear" : "load", depthClearValue: 1, depthStoreOp: "store" } });
      draw.setPipeline(this.#pipeline);
      draw.setBindGroup(0, group);
      draw.setVertexBuffer(0, records, scene.recordStart, walk.draws * SHADOW_RECORD_BYTES);
      draw.drawIndirect(records, SHADOW_DRAW_AT);
      draw.end();
      map.copy?.(encoder);
    });
  }

  // The buffer and the byte that hold how many triangles the last frame drew.
  triangles(): { buffer: HierarchyBuffer; offset: number } | null {
    return this.#records && { buffer: this.#records, offset: SHADOW_TRIANGLES_AT };
  }

  destroy(): void {
    this.#records?.destroy?.();
    for (const { uniforms } of this.#views.values()) uniforms.destroy?.();
    this.#records = null;
    this.#views.clear();
  }

  // Every map has uniforms of its own: they are all written before any map is drawn.
  #view(slot: number, scene: ShadowScene) {
    const bound = [scene.vertices, scene.indices, scene.instances];
    const known = this.#views.get(slot);
    if (known && bound.every((buffer, k) => buffer === known.bound[k])) return known;
    const uniforms = known?.uniforms || this.#device.createBuffer({ label: "gosx-cluster-shadow-view", size: scene.viewBytes, usage: SHADOW_VIEW_USAGE });
    const group = this.#device.createBindGroup({ label: "gosx-cluster-shadow", layout: this.#layout,
      entries: [uniforms, ...bound].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const view = { uniforms, bound, group };
    this.#views.set(slot, view);
    return view;
  }
}
