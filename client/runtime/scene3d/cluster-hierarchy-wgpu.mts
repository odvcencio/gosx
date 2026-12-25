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
// The lists between the steps have a fixed size. When a view is about to need more
// than they hold, it accepts a larger error in the next frame, everywhere alike,
// until everything fits. Only a sudden change, such as a cut to another camera,
// can leave pieces out for a few frames before that.
//
// view.control.y says which phase it is: 0 or 1, or 2 for a shadow map, which
// has no depth to test against and needs one phase. The first two of its hzbSizes
// have a bit for each cell of 16 by 16 of the map, and only what touches a cell
// whose bit is set is drawn. The third says whether the map is only being added to.
//
// The geometry comes in pages, which cluster-pages-wgpu.mts explains. A leaf
// whose page is not there is closed, and its parents are drawn instead. The walk
// notes the pages of the leaves that it reaches, open or closed, and
// cluster-residency-wgpu.mts loads them. Shadow maps have a second set of notes,
// because they are not drawn in every frame.
import { largestBinding } from "./cluster-pages-wgpu.mts";
import type { HierarchyData, HierarchyLimits } from "./cluster-pages-wgpu.mts";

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

// What the scene owns and one frame of it binds.
export interface HierarchyScene {
  view: HierarchyBuffer;
  viewLate: HierarchyBuffer;
  meshlets: HierarchyBuffer;
  instances: HierarchyBuffer;
  drawArgs: HierarchyBuffer;
  // One word for each page of the asset.
  notes: HierarchyBuffer;
  hiz: unknown;
  instanceCount: number;
}

// What the bits of the walk's note for the first page say, which is always there:
// that the next frame would look different, that pieces are missing for good, and
// that a shadow map would look different if it was drawn again.
export const NOTE_AGAIN = 1, NOTE_LOST = 2, NOTE_REDRAW = 4;

// Clusters a draw can name: 14 bits of the visibility buffer's word.
export const HIERARCHY_SECTION = 0x3fff;
// The most entries in a list of nodes, in a list of clusters to test, and in the
// list of drawn clusters. A draw record, its second phase and the software list
// take 44 bytes a cluster. At the most, the lists take 63 MB, and the records of
// shadow maps another 11 MB.
const NODE_ITEMS = 262144, CLUSTER_ITEMS = 2097152, DRAW_ITEMS = 524288;
const DRAW_BYTES = 44;

const STORAGE = 0x80, UNIFORM = 0x40, INDIRECT = 0x100, COPY_DST = 0x08, COPY_SRC = 0x04, COMPUTE = 0x4;

// The most clusters that one phase draws when it looks at this many.
export function hierarchyDrawLimit(clusters: number, limits?: HierarchyLimits): number {
  return Math.max(64, Math.min(clusters, DRAW_ITEMS, Math.floor(largestBinding(limits) / DRAW_BYTES / 2)));
}

const BINDINGS = `
struct Walk {
    prevViewProj: mat4x4f,
    instances: u32,
    nodes: u32, // where the nodes start in the tree
    items: u32, // room in each list of nodes
    feedback: u32, // whether to note the pages that are needed
    clusters: u32, // room in each list of clusters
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
@group(0) @binding(9) var<storage, read_write> notes: array<atomic<u32>>;
`;

// Five lists of (instance, node or cluster) share the work buffer: two that
// take turns as the walk goes down a level, the nodes put aside for the second
// phase, and the clusters found in each phase. The second phase's cluster list
// starts with those the first put aside.
//
// FULLEST is how full the fullest list got, in 1024ths of its room, and more
// than that if it was too small. The words from COARSER on stay from frame to
// frame, for settle. COARSER is how many times the error that was asked for the
// view accepts, as the bits of an f32.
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
const FULLEST = 11u;
const COARSER = 12u;
const TREND = 13u;
const FIT = 14u;
const FIT_FULL = 15u;
const HIDDEN = 0x80000000u;
const CLOSED = 0x80000000u;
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
    return worldError(error, scale) <= allowedError(sphere) * slack;
}

fn worldError(error: f32, scale: f32) -> f32 {
    return error * select(1.0, scale, view.viewportAndLod.z < 0.0);
}

fn coarser() -> f32 { return max(1.0, bitcast<f32>(atomicLoad(&counters[COARSER]))); }

fn allowedError(sphere: vec4f) -> f32 {
    let limit = view.viewportAndLod.z * coarser();
    if (limit >= 0.0) { return limit; }
    let vp = view.viewProj;
    let row = vec3f(vp[0].w, vp[1].w, vp[2].w);
    let front = max(0.0, dot(row, sphere.xyz) + vp[3].w - length(row) * sphere.w);
    return -limit * front;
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

fn inCells(first: vec2u, last: vec2u) -> bool {
    let wide = ((2u << (last.x - first.x)) - 1u) << first.x;
    for (var row = first.y; row <= last.y; row = row + 1u) {
        if (((view.hzbSizes[row / 8u][row / 2u % 4u] >> (row % 2u * 16u)) & wide) != 0u) { return true; }
    }
    return false;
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
    if (mips == 0u) { return view.control.y != 2u || inCells(vec2u(min(lo / size, vec2f(0.99)) * 16.0), vec2u(min(hi / size, vec2f(0.99)) * 16.0)); }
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

fn put(list: u32, room: u32, counter: u32, item: vec2u) {
    let at = atomicAdd(&counters[counter], 1u);
    if (at < room) { work[list + at] = item; } else { atomicAdd(&counters[DROPPED], 1u); }
}

fn putClusters(instance: u32, first: u32, count: u32) {
    let base = atomicLoad(&counters[FOUND_BASE]);
    let at = atomicAdd(&counters[FOUND], count);
    for (var i = 0u; i < count; i = i + 1u) {
        if (at + i < walk.clusters) { work[base + at + i] = vec2u(instance, first + i); } else { atomicAdd(&counters[DROPPED], 1u); }
    }
}

fn open(instance: u32, node: u32, info: vec4u, sphere: vec4f, scale: f32) {
    if (info.z < HIDDEN) {
        put(atomicLoad(&counters[WRITE_BASE]), walk.items, WRITE_COUNT, vec2u(instance, node));
        return;
    }
    let page = info.w & ~CLOSED;
    // The first page is always there, and settle uses its note.
    if (walk.feedback != 0u && page != 0u) {
        // How many times too coarse the surface is without this leaf.
        let error = worldError(min(bitcast<f32>(info.x), 1e30), scale);
        let mine = page + select(0u, arrayLength(&notes) / 2u, view.control.y == 2u);
        atomicMax(&notes[mine], u32(16.0 * error / max(allowedError(sphere), error * 1e-8)));
    }
    if (info.w < CLOSED) { putClusters(instance, info.y, info.z - HIDDEN); }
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
            put(walk.items * 2u, walk.items, LATE_NODES, vec2u(instance, node | HIDDEN));
            return;
        }
    } else if (!inSight(view.viewProj, sphere)) { return; }
    open(instance, node, info, sphere, p.scale);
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
        // Other leaves were opened when they were found.
        if (info.z >= HIDDEN) { open(item.x, node, info, sphere, p.scale); return; }
    }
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
            put(walk.items * 3u + walk.clusters, walk.clusters, LATE_FOUND, item);
            return;
        }
    } else if (!inSight(view.viewProj, sphere)) { return; }
    let cluster = item.y - p.first;
    let id = ((item.x + cluster / ${HIERARCHY_SECTION}u) << 14u) | (cluster % ${HIERARCHY_SECTION}u);
    if (!emitCluster(id, m, sphere.xyz, sphere.w, phase)) { atomicAdd(&counters[DROPPED], 1u); }
}

const STEADY = 0u;
const FELL = 1u;
const HOLDS = 2u;

fn persistent(word: u32) -> f32 { return bitcast<f32>(atomicLoad(&counters[word])); }

// Ends a view's last phase, and says how coarse its next frame is.
//
// Copies of one size can all change their level at the same error, so that the
// lists are too full at one value and nearly empty at the next. A still picture
// comes to rest because the last value that fitted is kept: if a finer picture
// was too much, that value comes back and holds until the lists get emptier.
//
// A strip of new pages along the edge of a shadow map can say that the map needs
// a coarser picture, but not that all of it could do with a finer one.
@compute @workgroup_size(1)
fn settle() {
    let drawn = max(atomicLoad(&drawArgsAndVis[5]), atomicLoad(&drawArgsAndVis[9]));
    let lost = atomicLoad(&counters[DROPPED]) != 0u;
    let full = max(max(f32(atomicLoad(&counters[FULLEST])) / 1024.0, f32(drawn) / f32(view.offsets.w)), select(0.0, 1.2, lost));
    let now = coarser();
    let trend = atomicLoad(&counters[TREND]);
    let shadow = view.control.y == 2u;
    let strip = shadow && view.hzbSizes[2].x != 0u;
    var next = now;
    var after = STEADY;
    if (full > 0.95) {
        if (trend == FELL) {
            next = persistent(FIT);
            after = HOLDS;
        } else { next = now * max(1.05, sqrt(full) * 1.1); }
    } else if (strip || (trend == HOLDS && full > persistent(FIT_FULL) * 0.85)) {
        after = trend;
    } else if (now > 1.0 && full < 0.8) {
        atomicStore(&counters[FIT], bitcast<u32>(now));
        atomicStore(&counters[FIT_FULL], bitcast<u32>(full));
        next = now * max(0.5, sqrt(full / 0.9));
        after = FELL;
    }
    // An error of 512 pixels leaves nothing to save.
    let vp = view.viewProj;
    let pixels = abs(view.viewportAndLod.z) * length(vec3f(vp[0].y, vp[1].y, vp[2].y)) * view.viewportAndLod.y * 0.5;
    next = clamp(next, 1.0, max(1.0, 512.0 / max(pixels, 1e-9)));
    atomicStore(&counters[COARSER], bitcast<u32>(next));
    atomicStore(&counters[TREND], after);
    // Asks for another frame, which a scene that draws only on a change needs, or
    // says that pieces are missing and that a coarser picture is no way out.
    if (next != now) { atomicOr(&notes[0], select(NOTE_AGAIN, NOTE_AGAIN | NOTE_REDRAW, shadow)); }
    else if (lost) { atomicOr(&notes[0], NOTE_LOST); }
}
`;

// A dispatch can't both write its own arguments and read them, so a small step
// before each one writes them for it.
const STEP_KERNELS = `
@group(0) @binding(0) var<uniform> walk: Walk;
@group(0) @binding(1) var<storage, read_write> counters: array<atomic<u32>, 16>;
@group(0) @binding(2) var<storage, read_write> dispatch: array<u32, 4>;

// Passes the first room of the wanted entries on.
fn hand(wanted: u32, room: u32, tested: u32) {
    let count = min(wanted, room);
    atomicMax(&counters[FULLEST], u32(ceil(1024.0 * f32(wanted) / f32(room))));
    atomicAdd(&counters[tested], count);
    atomicStore(&counters[READ_COUNT], count);
    dispatch[0] = (count + 63u) / 64u;
    dispatch[1] = 1u;
    dispatch[2] = 1u;
}

@compute @workgroup_size(1) fn startEarly() {
    for (var i = 0u; i < COARSER; i = i + 1u) { atomicStore(&counters[i], 0u); }
    atomicStore(&counters[FOUND_BASE], walk.items * 3u);
}

@compute @workgroup_size(1) fn startLate() {
    atomicStore(&counters[WRITE_BASE], walk.items * 2u);
    atomicStore(&counters[WRITE_COUNT], atomicLoad(&counters[LATE_NODES]));
    atomicStore(&counters[FOUND_BASE], walk.items * 3u + walk.clusters);
    atomicStore(&counters[FOUND], atomicLoad(&counters[LATE_FOUND]));
}

@compute @workgroup_size(1) fn nextLevel() {
    let base = atomicLoad(&counters[WRITE_BASE]);
    let wanted = atomicLoad(&counters[WRITE_COUNT]);
    atomicStore(&counters[READ_BASE], base);
    atomicStore(&counters[WRITE_BASE], select(0u, walk.items, base == 0u));
    atomicStore(&counters[WRITE_COUNT], 0u);
    hand(wanted, walk.items, NODES_TESTED);
}

@compute @workgroup_size(1) fn nextClusters() { hand(atomicLoad(&counters[FOUND]), walk.clusters, CLUSTERS_TESTED); }
`;

export function hierarchyWalkWGSL(structsWGSL: string, emitWGSL: string): string {
  const notes = `const NOTE_AGAIN = ${NOTE_AGAIN}u;\nconst NOTE_LOST = ${NOTE_LOST}u;\nconst NOTE_REDRAW = ${NOTE_REDRAW}u;\n`;
  return structsWGSL + BINDINGS + COUNTERS + notes + emitWGSL + WALK_KERNELS;
}

export function hierarchyStepWGSL(): string {
  return BINDINGS.slice(0, BINDINGS.indexOf("@group")) + COUNTERS + STEP_KERNELS;
}

type Step = "startEarly" | "startLate" | "nextLevel" | "nextClusters";
type Kernel = "cullInstances" | "expandNodes" | "cullFound" | "settle";

export class ClusterHierarchy {
  // Clusters that a phase can draw.
  draws = 0;
  // Whether the scene has more clusters than the lists hold.
  tight = false;
  // Entries in each list of nodes and of clusters.
  #items = 0;
  #clusters = 0;
  #device: HierarchyDevice;
  #layout: unknown;
  #stepLayout: unknown;
  #kernels = {} as Record<Kernel, unknown>;
  #steps = {} as Record<Step, unknown>;
  #tree: HierarchyBuffer | null = null;
  #data: HierarchyData | null = null;
  #walk: HierarchyBuffer;
  #work: HierarchyBuffer | null = null;
  #dispatch: HierarchyBuffer;
  // The camera, and the shadow maps from 1 on. Each is as coarse as its own lists need.
  #views = new Map<number, { counters: HierarchyBuffer; steps: unknown }>();
  // The shadow maps of the last frame, or of this one so far.
  #maps: number[] = [];
  #fresh = false;
  #groups = new Map<number, { bound: unknown[]; group: unknown }>();
  #uniform = new ArrayBuffer(96);
  // The camera whose depth the Hi-Z texture holds.
  #seen = new Float32Array(16);
  #hiz: unknown = null;

  constructor(device: HierarchyDevice, structsWGSL: string, emitWGSL: string) {
    this.#device = device;
    this.#walk = device.createBuffer({ label: "gosx-hierarchy-walk", size: 96, usage: UNIFORM | COPY_DST });
    this.#dispatch = device.createBuffer({ label: "gosx-hierarchy-dispatch", size: 16, usage: STORAGE | INDIRECT });
    const bind = (label: string, types: string[]) => device.createBindGroupLayout({ label: "gosx-hierarchy-" + label, entries: types.map((type, binding) => (
      type === "texture"
        ? { binding, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } }
        : { binding, visibility: COMPUTE, buffer: { type } })) });
    this.#layout = bind("walk", ["uniform", "uniform", "read-only-storage", "read-only-storage", "read-only-storage", "storage", "storage", "storage", "texture", "storage"]);
    this.#stepLayout = bind("step", ["uniform", "storage", "storage"]);
    const compile = (label: string, layout: unknown, code: string, names: string[], into: Record<string, unknown>) => {
      const module = device.createShaderModule({ label: "gosx-hierarchy-" + label, code });
      for (const entryPoint of names) {
        into[entryPoint] = device.createComputePipeline({ label: "gosx-hierarchy-" + entryPoint,
          layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint } });
      }
    };
    compile("walk", this.#layout, hierarchyWalkWGSL(structsWGSL, emitWGSL), ["cullInstances", "expandNodes", "cullFound", "settle"], this.#kernels);
    compile("step", this.#stepLayout, hierarchyStepWGSL(), ["startEarly", "startLate", "nextLevel", "nextClusters"], this.#steps);
  }

  // upload takes the asset and how many copies of it the scene has.
  upload(data: HierarchyData, copies: number): void {
    const limits = this.#device.limits, room = Math.floor(largestBinding(limits) / 8);
    // With a little to spare, so that a list that holds the whole scene never
    // looks too full to settle.
    const all = Math.ceil(data.clusters * copies * 1.06);
    this.draws = hierarchyDrawLimit(all, limits);
    const items = Math.max(this.#items, 64, Math.min(all, NODE_ITEMS, Math.floor(room / 8)));
    const clusters = Math.max(this.#clusters, 64, Math.min(all, CLUSTER_ITEMS, Math.floor(room / 4)));
    if (items > this.#items || clusters > this.#clusters) {
      this.#work?.destroy?.();
      this.#work = this.#device.createBuffer({ label: "gosx-hierarchy-work", size: (items * 3 + clusters * 2) * 8, usage: STORAGE });
      this.#items = items;
      this.#clusters = clusters;
    }
    const tight = all > Math.min(this.#items, this.#clusters, this.draws);
    // Nobody reads the notes of a scene that always fits, so it starts at full detail.
    if (this.tight && !tight) for (const { counters } of this.#views.values()) this.#device.queue.writeBuffer(counters, 0, new Uint8Array(64));
    this.tight = tight;
    if (this.#data === data) return;
    this.#tree?.destroy?.();
    this.#tree = this.#device.createBuffer({ label: "gosx-hierarchy-tree", size: data.tree.byteLength, usage: STORAGE | COPY_DST });
    this.#data = data;
  }

  // ClusterPages fills the tree's buffer.
  tree(): HierarchyBuffer | null { return this.#tree; }

  // What the last frame counted, for the camera and then for each shadow map.
  counters(): HierarchyBuffer[] { return [0, ...this.#maps].flatMap((view) => this.#views.get(view)?.counters ?? []); }

  // counts explains a copy of five words from byte 32 on of each of counters().
  counts(words: Uint32Array): Record<string, number> {
    const at = (view: number) => ({ dropped: words[view * 5 + 2]!, coarser: Math.max(1, new Float32Array(words.slice(view * 5 + 4, view * 5 + 5).buffer)[0]!) });
    const maps = Array.from({ length: Math.max(0, words.length / 5 - 1) }, (_, i) => at(i + 1));
    return { nodesTested: words[0]!, clustersTested: words[1]!, clustersDropped: at(0).dropped, coarser: at(0).coarser,
      shadowClustersDropped: maps.reduce((sum, map) => sum + map.dropped, 0), shadowCoarser: Math.max(1, ...maps.map((map) => map.coarser)) };
  }

  // encode records one phase into pass. Draw records go where the scene's own
  // cull shader puts them.
  encode(pass: HierarchyComputePass, scene: HierarchyScene, viewProj: ArrayLike<number>, phase: number): boolean {
    const data = this.#data;
    if (!data || !this.#tree) return false;
    if (phase === 0) {
      this.#writeWalk(data, scene, viewProj);
      if (!this.#fresh) this.#maps = [];
      this.#fresh = false;
    }
    this.#record(pass, data, scene, phase, 0);
    return true;
  }

  // encodeView records a walk for a shadow map, whose uniforms are scene.view.
  // It goes with the camera's phases of the same frame. slot tells the maps of
  // a frame apart, and is the same in every frame for the same part of a map.
  encodeView(pass: HierarchyComputePass, scene: HierarchyScene, slot: number): void {
    if (!this.#data || !this.#tree) return;
    if (!this.#fresh) this.#maps = [];
    this.#fresh = true;
    this.#maps.push(1 + slot);
    this.#record(pass, this.#data, scene, 2 + slot, 1 + slot);
  }

  #record(pass: HierarchyComputePass, data: HierarchyData, scene: HierarchyScene, phase: number, view: number): void {
    let known = this.#views.get(view);
    if (!known) this.#views.set(view, known = this.#newView());
    const { counters, steps } = known;
    const group = this.#group(scene, phase, counters);
    const step = (name: Step) => {
      pass.setPipeline(this.#steps[name]);
      pass.setBindGroup(0, steps);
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
    if (phase === 0) return;
    run("settle");
    pass.dispatchWorkgroups(1);
  }

  #newView(): { counters: HierarchyBuffer; steps: unknown } {
    const counters = this.#device.createBuffer({ label: "gosx-hierarchy-counters", size: 64, usage: STORAGE | COPY_SRC | COPY_DST });
    const steps = this.#device.createBindGroup({ label: "gosx-hierarchy-step", layout: this.#stepLayout,
      entries: [this.#walk, counters, this.#dispatch].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    return { counters, steps };
  }

  destroy(): void {
    for (const buffer of [this.#walk, this.#work, this.#dispatch, this.#tree, ...[...this.#views.values()].map((view) => view.counters)]) buffer?.destroy?.();
    this.#tree = this.#data = null;
    this.#groups.clear();
    this.#views.clear();
  }

  #writeWalk(data: HierarchyData, scene: HierarchyScene, viewProj: ArrayLike<number>): void {
    // A new Hi-Z texture is all zeros, which hides everything: the first phase
    // then puts the whole view aside for the second.
    if (this.#hiz !== scene.hiz) this.#seen.set(viewProj);
    this.#hiz = scene.hiz;
    new Float32Array(this.#uniform).set(this.#seen);
    new Uint32Array(this.#uniform).set([scene.instanceCount, data.clusters, this.#items, data.feedback ? 1 : 0, this.#clusters], 16);
    this.#device.queue.writeBuffer(this.#walk, 0, new Uint8Array(this.#uniform));
    this.#seen.set(viewProj);
  }

  #group(scene: HierarchyScene, phase: number, counters: HierarchyBuffer): unknown {
    const bound = [phase === 1 ? scene.viewLate : scene.view, this.#walk, scene.meshlets, scene.instances, this.#tree,
      this.#work, counters, scene.drawArgs, scene.hiz, scene.notes];
    const cached = this.#groups.get(phase);
    if (cached && bound.every((value, i) => value === cached.bound[i])) return cached.group;
    const group = this.#device.createBindGroup({ label: "gosx-hierarchy-walk", layout: this.#layout,
      entries: bound.map((resource, binding) => ({ binding, resource: binding === 8 ? resource : { buffer: resource } })) });
    this.#groups.set(phase, { bound, group });
    return group;
  }
}
