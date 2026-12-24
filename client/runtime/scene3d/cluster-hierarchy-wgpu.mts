// Picks the clusters to draw from a GSD3 asset, on the GPU.
//
// The asset (assetpipe/meshlet.WriteHierarchy) holds one mesh at many levels of
// detail, cut into clusters, and a tree over them. Clusters that were simplified
// together share a leaf, whose error says when their parents will do instead.
// Each placement of the mesh walks the tree from the root. A node ends the walk
// when it is off screen, hidden, or its parents' error is too small to see, so
// the work follows what is on screen and not the size of the scene.
//
// A frame has two phases, as in gpu-scene-wgpu.ts. The first tests against the
// previous frame's depth from where the camera was then, and puts what looks
// hidden aside. The second starts from that and tests it against the depth of
// what the first drew, so nothing that has come into view is missed.
//
// view.control.y says which phase it is: 0 or 1, or 2 for a shadow map, which
// has no depth to test against and needs one phase.

export interface HierarchyBuffer { size: number; destroy?: () => void }

export interface HierarchyComputePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, group: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  dispatchWorkgroupsIndirect(buffer: HierarchyBuffer, offset: number): void;
}

export interface HierarchyDevice {
  limits?: HierarchyLimits;
  queue: { writeBuffer(buffer: HierarchyBuffer, offset: number, data: Uint8Array | Float32Array | Uint32Array): void };
  createBuffer(descriptor: { label: string; size: number; usage: number }): HierarchyBuffer;
  createShaderModule(descriptor: { label: string; code: string }): unknown;
  createBindGroupLayout(descriptor: { label: string; entries: unknown[] }): unknown;
  createPipelineLayout(descriptor: { bindGroupLayouts: unknown[] }): unknown;
  createComputePipeline(descriptor: { label: string; layout: unknown; compute: { module: unknown; entryPoint: string } }): unknown;
  createBindGroup(descriptor: { label: string; layout: unknown; entries: unknown[] }): unknown;
}

export interface HierarchyLimits {
  maxStorageBufferBindingSize?: number;
  maxBufferSize?: number;
  maxStorageBuffersPerShaderStage?: number;
}

export interface HierarchyLayout {
  vertices: number;
  indices: number;
  clusters: number;
  nodes: number;
  // Levels of the tree, the root's included.
  depth: number;
  indexStart: number;
  clusterStart: number;
  treeStart: number;
  size: number;
}

export interface HierarchyData {
  tree: Uint8Array;
  clusters: number;
  nodes: number;
  depth: number;
}

// What the scene owns and one frame of it binds.
export interface HierarchyScene {
  view: HierarchyBuffer;
  viewLate: HierarchyBuffer;
  meshlets: HierarchyBuffer;
  instances: HierarchyBuffer;
  drawArgs: HierarchyBuffer;
  hiz: unknown;
  instanceCount: number;
}

export const HIERARCHY_MAGIC = 0x33445347; // "GSD3"
export const HIERARCHY_HEADER_BYTES = 48;
// Clusters a draw can name: 14 bits of the visibility buffer's word.
export const HIERARCHY_SECTION = 0x3fff;
const MAX_ASSET_BYTES = 256 * 1024 * 1024;
const MAX_DEPTH = 24;
const LEAF = 0x80000000;
// The most entries in a work list and in the list of drawn clusters. A draw
// record, its second phase and the software list take 44 bytes a cluster.
const WORK_ITEMS = 262144;
const DRAW_BYTES = 44;

const STORAGE = 0x80, UNIFORM = 0x40, INDIRECT = 0x100, COPY_DST = 0x08, COPY_SRC = 0x04, COMPUTE = 0x4;

function largestBinding(limits?: HierarchyLimits): number {
  return Math.min(limits?.maxStorageBufferBindingSize || 134217728, limits?.maxBufferSize || 268435456);
}

// The most clusters that one phase draws when it looks at this many.
export function hierarchyDrawLimit(clusters: number, limits?: HierarchyLimits): number {
  return Math.max(64, Math.min(clusters, WORK_ITEMS, Math.floor(largestBinding(limits) / DRAW_BYTES / 2)));
}

export function hierarchyLayout(bytes: Uint8Array, limits?: HierarchyLimits): HierarchyLayout {
  if (bytes.byteLength < HIERARCHY_HEADER_BYTES) throw new Error("Truncated cluster hierarchy header");
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (i: number) => d.getUint32(i * 4, true);
  if (word(0) !== HIERARCHY_MAGIC || word(1) !== 1) throw new Error("Expected a GSD3 version 1 cluster hierarchy");
  const vertices = word(2), indices = word(3), clusters = word(4), nodes = word(5), depth = word(6);
  const indexStart = HIERARCHY_HEADER_BYTES + vertices * 32;
  const clusterStart = indexStart + indices * 4;
  const treeStart = clusterStart + clusters * 48;
  const size = treeStart + clusters * 16 + nodes * 32;
  const largest = Math.max(vertices * 32, indices * 4, clusters * 48, size - treeStart);
  if (!vertices || !clusters || !nodes || !indices || indices % 3 || depth < 2 || depth > MAX_DEPTH ||
      size > MAX_ASSET_BYTES || largest > largestBinding(limits)) {
    throw new Error("Unsupported cluster hierarchy dimensions");
  }
  return { vertices, indices, clusters, nodes, depth, indexStart, clusterStart, treeStart, size };
}

// checkTree makes sure that a walk from the root visits each cluster and each
// other node once and ends within the stated depth.
export function checkHierarchyTree(d: DataView, layout: HierarchyLayout): void {
  const start = layout.treeStart + layout.clusters * 16;
  let clusters = 0, next = 1, levelEnd = 1, depth = 1;
  for (let i = 0; i < layout.nodes; i++) {
    if (i === levelEnd) {
      levelEnd = next;
      depth++;
    }
    const at = start + i * 32;
    const first = d.getUint32(at + 20, true), packed = d.getUint32(at + 24, true);
    const leaf = packed >= LEAF, count = leaf ? packed - LEAF : packed;
    const finite = Number.isFinite(d.getFloat32(at, true) + d.getFloat32(at + 4, true) + d.getFloat32(at + 8, true) + d.getFloat32(at + 12, true));
    if (!finite || !(d.getFloat32(at + 16, true) >= 0) || !count || (!leaf && (first !== next || count > 8)) || (leaf && first + count > layout.clusters)) {
      throw new Error("Invalid cluster hierarchy node " + i);
    }
    if (leaf) clusters += count;
    else next += count;
  }
  if (next !== layout.nodes || clusters !== layout.clusters || depth !== layout.depth) throw new Error("Cluster hierarchy tree mismatch");
}

export function hierarchyData(bytes: Uint8Array, layout: HierarchyLayout): HierarchyData {
  checkHierarchyTree(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), layout);
  return { tree: bytes.subarray(layout.treeStart), clusters: layout.clusters, nodes: layout.nodes, depth: layout.depth };
}

const BINDINGS = `
struct Walk {
    prevViewProj: mat4x4f,
    instances: u32,
    nodes: u32, // where the nodes start in the tree
    items: u32, // room in each work list
    pad: u32,
};
@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;
@group(0) @binding(1) var<uniform> walk: Walk;
@group(0) @binding(2) var<storage, read> meshlets: array<GPUMeshletDesc>;
@group(0) @binding(3) var<storage, read> instancesMaterials: array<vec4u>;
@group(0) @binding(4) var<storage, read> tree: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> work: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> counters: array<atomic<u32>, 16>;
@group(0) @binding(7) var<storage, read_write> drawArgsAndVis: array<atomic<u32>>;
@group(0) @binding(8) var hizTex: texture_2d<f32>;
`;

// Five lists of (instance, node or cluster) share the work buffer: two that
// take turns as the walk goes down a level, the nodes put aside for the second
// phase, and the clusters found in each phase. The second phase's cluster list
// starts with those the first put aside.
const COUNTERS = `
const READ_BASE = 0u;
const READ_COUNT = 1u;
const WRITE_BASE = 2u;
const WRITE_COUNT = 3u;
const LATE_NODES = 4u;
const FOUND_BASE = 5u;
const FOUND = 6u;
const LATE_FOUND = 7u;
const NODES_TESTED = 8u;
const CLUSTERS_TESTED = 9u;
const DROPPED = 10u;
const HIDDEN = 0x80000000u;
`;

const WALK_KERNELS = `
struct Placement { model: mat4x4f, scale: f32, first: u32, root: u32 };

fn placement(instance: u32) -> Placement {
    let at = view.offsets.x + instance * 8u;
    let model = mat4x4f(
        bitcast<vec4<f32>>(instancesMaterials[at]), bitcast<vec4<f32>>(instancesMaterials[at + 1u]),
        bitcast<vec4<f32>>(instancesMaterials[at + 2u]), bitcast<vec4<f32>>(instancesMaterials[at + 3u]));
    let scale = max(length(model[0].xyz), max(length(model[1].xyz), length(model[2].xyz)));
    return Placement(model, scale, instancesMaterials[at + 5u].x, instancesMaterials[at + 6u].x);
}

fn worldSphere(p: Placement, sphere: vec4f) -> vec4f {
    return vec4f((p.model * vec4f(sphere.xyz, 1.0)).xyz, sphere.w * p.scale);
}

// Whether an error is too small to see from the nearest point of its bounds.
// Everything that shares an edge asks this of the same bounds and error, so
// both sides of the edge get the same answer and no crack opens.
fn goodEnough(error: f32, sphere: vec4f, scale: f32, slack: f32) -> bool {
    if (error > 1e30) { return false; }
    let limit = view.viewportAndLod.z;
    if (limit >= 0.0) { return error <= limit * slack; }
    let vp = view.viewProj;
    let row = vec3f(vp[0].w, vp[1].w, vp[2].w);
    let front = max(0.0, dot(row, sphere.xyz) + vp[3].w - length(row) * sphere.w);
    return error * scale <= -limit * front * slack;
}

fn onScreen(sphere: vec4f) -> bool {
    for (var i = 0u; i < 6u; i = i + 1u) {
        if (dot(view.planes[i].xyz, sphere.xyz) + view.planes[i].w < -sphere.w) { return false; }
    }
    return true;
}

// The least and greatest value of (row . p) / (w . p) over a sphere.
fn edges(row: vec4f, w: vec4f, sphere: vec4f) -> vec2f {
    let c = vec4f(sphere.xyz, 1.0);
    let r = sphere.w;
    let p = dot(row, c);
    let q = dot(w, c);
    let side = row.xyz * q - w.xyz * p;
    let twist = cross(row.xyz, w.xyz);
    let root = r * sqrt(max(0.0, dot(side, side) - r * r * dot(twist, twist)));
    let mid = p * q - r * r * dot(row.xyz, w.xyz);
    return vec2f(mid - root, mid + root) / (q * q - r * r * dot(w.xyz, w.xyz));
}

// Whether any of a sphere may show through the depth in hizTex, drawn with vp.
fn inSight(vp: mat4x4f, sphere: vec4f) -> bool {
    let rows = transpose(vp);
    let front = dot(rows[3], vec4f(sphere.xyz, 1.0));
    let reach = sphere.w * length(rows[3].xyz);
    if (front <= -reach) { return false; }
    if (front - reach <= 0.0001) { return true; }
    let x = edges(rows[0], rows[3], sphere);
    let y = edges(rows[1], rows[3], sphere);
    let z = edges(rows[2], rows[3], sphere);
    if (x.y < -1.0 || x.x > 1.0 || y.y < -1.0 || y.x > 1.0 || z.y < 0.0 || z.x > 1.0) { return false; }
    let size = view.viewportAndLod.xy;
    let lo = clamp(vec2f(x.x, -y.y) * 0.5 + 0.5, vec2f(0.0), vec2f(1.0)) * size;
    let hi = clamp(vec2f(x.y, -y.x) * 0.5 + 0.5, vec2f(0.0), vec2f(1.0)) * size;
    let extent = max(hi.x - lo.x, hi.y - lo.y);
    let mips = view.control.z;
    if (mips == 0u) { return true; }
    // Texels a third of the box wide: it touches four of them at most each way.
    let mip = min(u32(max(ceil(log2(max(extent / 3.0, 1.0))) - 1.0, 0.0)), mips - 1u);
    // Each level folds an odd edge into its last texel.
    let last = max(view.hzbSizes[min(mip, 11u)].xy, vec2u(1u)) - 1u;
    let first = min(vec2u(lo) >> vec2u(mip + 1u), last);
    let end = min(vec2u(max(hi - 0.001, lo)) >> vec2u(mip + 1u), last);
    if (any(end - first > vec2u(3u))) { return true; }
    var farthest = 0.0;
    for (var ty = first.y; ty <= end.y; ty = ty + 1u) {
        for (var tx = first.x; tx <= end.x; tx = tx + 1u) {
            farthest = max(farthest, textureLoad(hizTex, vec2u(tx, ty), mip).r);
        }
    }
    // The margin is a few steps of a depth near 1, so that rounding can't hide a
    // surface behind itself.
    return z.x - 5e-7 <= farthest;
}

fn facesAway(p: Placement, packed: u32, sphere: vec4f) -> bool {
    let cone = decodeCone(packed);
    if (cone.w >= 0.99) { return false; }
    // A shadow map draws the far side of a surface, so there the near side is what faces away.
    let toSphere = (sphere.xyz - view.eyeAndMaxDist.xyz) * select(1.0, -1.0, view.control.y == 2u);
    let axis = normalize((p.model * vec4f(cone.xyz, 0.0)).xyz);
    return dot(toSphere, axis) >= cone.w * length(toSphere) + sphere.w;
}

fn early() -> bool { return view.control.y == 0u; }

fn putNode(list: u32, counter: u32, item: vec2u) {
    let at = atomicAdd(&counters[counter], 1u);
    if (at < walk.items) { work[list + at] = item; } else { atomicAdd(&counters[DROPPED], 1u); }
}

fn putClusters(instance: u32, first: u32, count: u32) {
    let base = atomicLoad(&counters[FOUND_BASE]);
    let at = atomicAdd(&counters[FOUND], count);
    for (var i = 0u; i < count; i = i + 1u) {
        if (at + i < walk.items) { work[base + at + i] = vec2u(instance, first + i); } else { atomicAdd(&counters[DROPPED], 1u); }
    }
}

fn open(instance: u32, node: u32, info: vec4u) {
    if (info.z >= HIDDEN) { putClusters(instance, info.y, info.z - HIDDEN); return; }
    putNode(atomicLoad(&counters[WRITE_BASE]), WRITE_COUNT, vec2u(instance, node));
}

fn visit(instance: u32, node: u32, p: Placement) {
    let at = walk.nodes + node * 2u;
    let info = tree[at + 1u];
    let sphere = worldSphere(p, bitcast<vec4<f32>>(tree[at]));
    // Rounding must not end the walk above a leaf that would go on.
    let slack = select(0.9999, 1.0, info.z >= HIDDEN);
    if (goodEnough(bitcast<f32>(info.x), sphere, p.scale, slack) || !onScreen(sphere)) { return; }
    if (early()) {
        if (!inSight(walk.prevViewProj, sphere)) {
            putNode(walk.items * 2u, LATE_NODES, vec2u(instance, node | HIDDEN));
            return;
        }
    } else if (!inSight(view.viewProj, sphere)) { return; }
    open(instance, node, info);
}

// Only a whole copy may be too small to draw. Without a small cluster, the
// surface around it would have a hole.
fn tooSmall(sphere: vec4f) -> bool {
    let vp = view.viewProj;
    let front = dot(vec4f(vp[0].w, vp[1].w, vp[2].w, vp[3].w), vec4f(sphere.xyz, 1.0));
    let height = sphere.w * length(vec3f(vp[0].y, vp[1].y, vp[2].y)) * view.viewportAndLod.y;
    return height < view.viewportAndLod.w * front;
}

@compute @workgroup_size(64, 1, 1)
fn cullInstances(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= walk.instances) { return; }
    let p = placement(gid.x);
    if (p.root == 0u) { return; }
    let node = p.root - 1u;
    if (!tooSmall(worldSphere(p, bitcast<vec4<f32>>(tree[walk.nodes + node * 2u])))) { visit(gid.x, node, p); }
}

@compute @workgroup_size(64, 1, 1)
fn expandNodes(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= atomicLoad(&counters[READ_COUNT])) { return; }
    let item = work[atomicLoad(&counters[READ_BASE]) + gid.x];
    let node = item.y & 0x7fffffffu;
    let p = placement(item.x);
    let at = walk.nodes + node * 2u;
    let info = tree[at + 1u];
    if (item.y >= HIDDEN) {
        let sphere = worldSphere(p, bitcast<vec4<f32>>(tree[at]));
        if (!inSight(view.viewProj, sphere)) { return; }
    }
    if (info.z >= HIDDEN) { putClusters(item.x, info.y, info.z - HIDDEN); return; }
    for (var i = 0u; i < info.z; i = i + 1u) { visit(item.x, info.y + i, p); }
}

@compute @workgroup_size(64, 1, 1)
fn cullFound(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= atomicLoad(&counters[READ_COUNT])) { return; }
    let item = work[atomicLoad(&counters[FOUND_BASE]) + gid.x];
    let p = placement(item.x);
    let m = meshlets[item.y];
    // Its leaf already said that the parents won't do.
    if (!goodEnough(m.lodError, worldSphere(p, bitcast<vec4<f32>>(tree[item.y])), p.scale, 1.0)) { return; }
    let sphere = worldSphere(p, m.boundSphere);
    if (!onScreen(sphere) || facesAway(p, m.conePacked, sphere)) { return; }
    let phase = view.control.y & 1u;
    if (early()) {
        if (!inSight(walk.prevViewProj, sphere)) {
            putNode(walk.items * 4u, LATE_FOUND, item);
            return;
        }
    } else if (!inSight(view.viewProj, sphere)) { return; }
    let cluster = item.y - p.first;
    let id = ((item.x + cluster / ${HIERARCHY_SECTION}u) << 14u) | (cluster % ${HIERARCHY_SECTION}u);
    if (!emitCluster(id, m, sphere.xyz, sphere.w, phase)) { atomicAdd(&counters[DROPPED], 1u); }
}
`;

// A dispatch can't both write its own arguments and read them, so a small step
// before each one writes them for it.
const STEP_KERNELS = `
@group(0) @binding(0) var<uniform> walk: Walk;
@group(0) @binding(1) var<storage, read_write> counters: array<atomic<u32>, 16>;
@group(0) @binding(2) var<storage, read_write> dispatch: array<u32, 4>;

fn hand(count: u32) {
    atomicStore(&counters[READ_COUNT], count);
    dispatch[0] = (count + 63u) / 64u;
    dispatch[1] = 1u;
    dispatch[2] = 1u;
}

@compute @workgroup_size(1) fn startEarly() {
    for (var i = 0u; i < 16u; i = i + 1u) { atomicStore(&counters[i], 0u); }
    atomicStore(&counters[FOUND_BASE], walk.items * 3u);
}

@compute @workgroup_size(1) fn startLate() {
    atomicStore(&counters[WRITE_BASE], walk.items * 2u);
    atomicStore(&counters[WRITE_COUNT], atomicLoad(&counters[LATE_NODES]));
    atomicStore(&counters[FOUND_BASE], walk.items * 4u);
    atomicStore(&counters[FOUND], min(atomicLoad(&counters[LATE_FOUND]), walk.items));
}

@compute @workgroup_size(1) fn nextLevel() {
    let base = atomicLoad(&counters[WRITE_BASE]);
    let count = min(atomicLoad(&counters[WRITE_COUNT]), walk.items);
    atomicStore(&counters[READ_BASE], base);
    atomicStore(&counters[WRITE_BASE], select(0u, walk.items, base == 0u));
    atomicStore(&counters[WRITE_COUNT], 0u);
    atomicAdd(&counters[NODES_TESTED], count);
    hand(count);
}

@compute @workgroup_size(1) fn nextClusters() {
    let count = min(atomicLoad(&counters[FOUND]), walk.items);
    atomicAdd(&counters[CLUSTERS_TESTED], count);
    hand(count);
}
`;

export function hierarchyWalkWGSL(structsWGSL: string, emitWGSL: string): string {
  return structsWGSL + BINDINGS + COUNTERS + emitWGSL + WALK_KERNELS;
}

export function hierarchyStepWGSL(): string {
  return BINDINGS.slice(0, BINDINGS.indexOf("@group")) + COUNTERS + STEP_KERNELS;
}

type Step = "startEarly" | "startLate" | "nextLevel" | "nextClusters";
type Kernel = "cullInstances" | "expandNodes" | "cullFound";

export class ClusterHierarchy {
  // Clusters that a phase can draw.
  draws = 0;
  // Entries in each work list.
  #items = 0;
  #device: HierarchyDevice;
  #layout: unknown;
  #stepLayout: unknown;
  #kernels = {} as Record<Kernel, unknown>;
  #steps = {} as Record<Step, unknown>;
  #tree: HierarchyBuffer | null = null;
  #data: HierarchyData | null = null;
  #walk: HierarchyBuffer;
  #work: HierarchyBuffer | null = null;
  // One set for the camera and one for shadow maps, so that counters() is about the camera.
  #counters: HierarchyBuffer[];
  #dispatch: HierarchyBuffer;
  #stepGroups: unknown[];
  #groups: Array<{ bound: unknown[]; group: unknown }> = [];
  #uniform = new ArrayBuffer(80);
  // The camera whose depth the Hi-Z texture holds.
  #seen = new Float32Array(16);
  #hiz: unknown = null;

  constructor(device: HierarchyDevice, structsWGSL: string, emitWGSL: string) {
    this.#device = device;
    const buffer = (label: string, size: number, usage: number) => device.createBuffer({ label: "gosx-hierarchy-" + label, size, usage });
    this.#walk = buffer("walk", 80, UNIFORM | COPY_DST);
    this.#counters = ["counters", "view-counters"].map((label) => buffer(label, 64, STORAGE | COPY_SRC));
    this.#dispatch = buffer("dispatch", 16, STORAGE | INDIRECT);
    const bind = (label: string, types: string[]) => device.createBindGroupLayout({ label: "gosx-hierarchy-" + label, entries: types.map((type, binding) => (
      type === "texture"
        ? { binding, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } }
        : { binding, visibility: COMPUTE, buffer: { type } })) });
    this.#layout = bind("walk", ["uniform", "uniform", "read-only-storage", "read-only-storage", "read-only-storage", "storage", "storage", "storage", "texture"]);
    this.#stepLayout = bind("step", ["uniform", "storage", "storage"]);
    const compile = (label: string, layout: unknown, code: string, names: string[], into: Record<string, unknown>) => {
      const module = device.createShaderModule({ label: "gosx-hierarchy-" + label, code });
      for (const entryPoint of names) {
        into[entryPoint] = device.createComputePipeline({ label: "gosx-hierarchy-" + entryPoint,
          layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint } });
      }
    };
    compile("walk", this.#layout, hierarchyWalkWGSL(structsWGSL, emitWGSL), ["cullInstances", "expandNodes", "cullFound"], this.#kernels);
    compile("step", this.#stepLayout, hierarchyStepWGSL(), ["startEarly", "startLate", "nextLevel", "nextClusters"], this.#steps);
    this.#stepGroups = this.#counters.map((counters) => device.createBindGroup({ label: "gosx-hierarchy-step", layout: this.#stepLayout,
      entries: [this.#walk, counters, this.#dispatch].map((b, binding) => ({ binding, resource: { buffer: b } })) }));
  }

  // upload takes the asset and how many copies of it the scene has.
  upload(data: HierarchyData, copies: number): void {
    const clusters = data.clusters * copies;
    this.draws = hierarchyDrawLimit(clusters, this.#device.limits);
    const items = Math.max(64, Math.min(clusters, WORK_ITEMS, Math.floor(largestBinding(this.#device.limits) / 40)));
    if (items > this.#items) {
      this.#work?.destroy?.();
      this.#work = this.#device.createBuffer({ label: "gosx-hierarchy-work", size: items * 5 * 8, usage: STORAGE });
      this.#items = items;
    }
    if (this.#data === data) return;
    this.#tree?.destroy?.();
    this.#tree = this.#device.createBuffer({ label: "gosx-hierarchy-tree", size: data.tree.byteLength, usage: STORAGE | COPY_DST });
    this.#device.queue.writeBuffer(this.#tree, 0, data.tree);
    this.#data = data;
  }

  counters(): HierarchyBuffer { return this.#counters[0]!; }

  // encode records one phase into pass. Draw records go where the scene's own
  // cull shader puts them.
  encode(pass: HierarchyComputePass, scene: HierarchyScene, viewProj: ArrayLike<number>, phase: number): boolean {
    const data = this.#data;
    if (!data || !this.#tree) return false;
    if (phase === 0) this.#writeWalk(data, scene, viewProj);
    this.#record(pass, data, scene, phase, 0);
    return true;
  }

  // encodeView records a walk for a shadow map, whose uniforms are scene.view.
  // It goes with the camera's phases of the same frame. slot tells the maps of
  // a frame apart.
  encodeView(pass: HierarchyComputePass, scene: HierarchyScene, slot: number): void {
    if (this.#data && this.#tree) this.#record(pass, this.#data, scene, 2 + slot, 1);
  }

  #record(pass: HierarchyComputePass, data: HierarchyData, scene: HierarchyScene, phase: number, counters: number): void {
    const group = this.#group(scene, phase, this.#counters[counters]!);
    const step = (name: Step) => {
      pass.setPipeline(this.#steps[name]);
      pass.setBindGroup(0, this.#stepGroups[counters]);
      pass.dispatchWorkgroups(1);
    };
    const run = (name: Kernel) => {
      pass.setPipeline(this.#kernels[name]);
      pass.setBindGroup(0, group);
    };
    step(phase === 1 ? "startLate" : "startEarly");
    if (phase !== 1) {
      run("cullInstances");
      pass.dispatchWorkgroups(Math.ceil(scene.instanceCount / 64));
    }
    for (let level = 1; level < data.depth; level++) {
      step("nextLevel");
      run("expandNodes");
      pass.dispatchWorkgroupsIndirect(this.#dispatch, 0);
    }
    step("nextClusters");
    run("cullFound");
    pass.dispatchWorkgroupsIndirect(this.#dispatch, 0);
  }

  destroy(): void {
    for (const buffer of [this.#walk, this.#work, ...this.#counters, this.#dispatch, this.#tree]) buffer?.destroy?.();
    this.#tree = this.#data = null;
    this.#groups = [];
  }

  #writeWalk(data: HierarchyData, scene: HierarchyScene, viewProj: ArrayLike<number>): void {
    // A new Hi-Z texture is all zeros, which hides everything: the first phase
    // then puts the whole view aside for the second.
    if (this.#hiz !== scene.hiz) this.#seen.set(viewProj);
    this.#hiz = scene.hiz;
    new Float32Array(this.#uniform).set(this.#seen);
    new Uint32Array(this.#uniform).set([scene.instanceCount, data.clusters, this.#items, 0], 16);
    this.#device.queue.writeBuffer(this.#walk, 0, new Uint8Array(this.#uniform));
    this.#seen.set(viewProj);
  }

  #group(scene: HierarchyScene, phase: number, counters: HierarchyBuffer): unknown {
    const bound = [phase === 1 ? scene.viewLate : scene.view, this.#walk, scene.meshlets, scene.instances, this.#tree,
      this.#work, counters, scene.drawArgs, scene.hiz];
    const cached = this.#groups[phase];
    if (cached && bound.every((value, i) => value === cached.bound[i])) return cached.group;
    const group = this.#device.createBindGroup({ label: "gosx-hierarchy-walk", layout: this.#layout,
      entries: bound.map((resource, binding) => ({ binding, resource: binding === 8 ? resource : { buffer: resource } })) });
    this.#groups[phase] = { bound, group };
    return group;
  }
}
