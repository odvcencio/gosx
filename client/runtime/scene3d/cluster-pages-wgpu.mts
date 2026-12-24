// Reads a GSD3 asset (assetpipe/meshlet.WriteHierarchy) and moves it to the GPU
// a page at a time, while the rest of the file is still on its way.
//
// The start of the file has the tree and every cluster, without triangles. The
// geometry follows in pages, the coarsest first. A leaf of the tree is closed
// until its page is there, and the clusters that were simplified from that leaf
// have an error of zero, so that the walk in cluster-hierarchy-wgpu.mts draws
// them however close they are. The page opens the leaf and gives those clusters
// their real error. A mesh with a few pages is coarse, but has no holes.

interface PageBuffer { size: number; destroy?: () => void }

interface PageQueue { writeBuffer(buffer: PageBuffer, offset: number, data: Uint8Array | Uint32Array | Float32Array): void }

export interface HierarchyLimits {
  maxStorageBufferBindingSize?: number;
  maxBufferSize?: number;
  maxStorageBuffersPerShaderStage?: number;
}

export interface HierarchyLayout {
  clusters: number;
  indices: number;
  nodes: number;
  // Levels of the tree, the root's included.
  depth: number;
  pages: number;
  // What each page has room for on the GPU.
  roomVertices: number;
  roomIndices: number;
  // Where each block starts after the header, and where the pages do.
  treeStart: number;
  nodeStart: number;
  sourceStart: number;
  pageStart: number;
  size: number;
}

export interface HierarchyPage {
  vertices: number;
  indices: number;
  // The leaves that this page opens.
  leaves: number[];
  // The clusters that it gives their error back, and that error.
  raised: number[];
  errors: number[];
}

export interface HierarchyData {
  // The bounds of each cluster's error, then the nodes.
  tree: Uint8Array;
  clusters: number;
  nodes: number;
  depth: number;
  roomVertices: number;
  roomIndices: number;
  pages: HierarchyPage[];
  // The geometry that has arrived, in page order.
  loaded: Uint8Array[];
}

export interface PageBuffers { vertices: PageBuffer; indices: PageBuffer; meshlets: PageBuffer; tree: PageBuffer }

export const HIERARCHY_MAGIC = 0x33445347; // "GSD3"
export const HIERARCHY_HEADER_BYTES = 48;
const PAGED_MAX_BYTES = 256 * 1024 * 1024;
const PAGED_MAX_DEPTH = 24;
const PAGED_LEAF = 0x80000000, PAGED_CLOSED = 0x80000000;
const PAGED_VERTEX_BYTES = 32;
// Geometry sent to the GPU in one frame, so that a fast connection does not
// make the picture stutter.
const PAGED_FRAME_BYTES = 8 * 1024 * 1024;

export function largestBinding(limits?: HierarchyLimits): number {
  return Math.min(limits?.maxStorageBufferBindingSize || 134217728, limits?.maxBufferSize || 268435456);
}

export function hierarchyLayout(header: Uint8Array, limits?: HierarchyLimits): HierarchyLayout {
  if (header.byteLength < HIERARCHY_HEADER_BYTES) throw new Error("Truncated cluster hierarchy header");
  const d = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const word = (i: number) => d.getUint32(i * 4, true);
  if (word(0) !== HIERARCHY_MAGIC || word(1) !== 2) throw new Error("Expected a GSD3 version 2 cluster hierarchy");
  const clusters = word(2), indices = word(3), nodes = word(4), depth = word(5), pages = word(6), roomVertices = word(7), roomIndices = word(8);
  const treeStart = clusters * 48, nodeStart = treeStart + clusters * 16;
  const sourceStart = nodeStart + nodes * 32, pageStart = sourceStart + clusters * 4, size = pageStart + pages * 16;
  const largest = Math.max(treeStart, sourceStart - treeStart, pages * roomVertices * PAGED_VERTEX_BYTES, pages * roomIndices * 4);
  const empty = !clusters || !indices || !nodes || !pages || !roomVertices || !roomIndices;
  if (empty || indices % 3 || depth < 2 || depth > PAGED_MAX_DEPTH || pages > clusters || roomVertices > 65536 ||
      size > PAGED_MAX_BYTES || largest > largestBinding(limits)) {
    throw new Error("Unsupported cluster hierarchy dimensions");
  }
  return { clusters, indices, nodes, depth, pages, roomVertices, roomIndices, treeStart, nodeStart, sourceStart, pageStart, size };
}

// checkHierarchyTree makes sure that a walk from the root visits each cluster
// and each other node once and ends within the stated depth.
export function checkHierarchyTree(d: DataView, layout: HierarchyLayout): void {
  let clusters = 0, next = 1, levelEnd = 1, depth = 1;
  for (let i = 0; i < layout.nodes; i++) {
    if (i === levelEnd) {
      levelEnd = next;
      depth++;
    }
    const at = layout.nodeStart + i * 32;
    const first = d.getUint32(at + 20, true), packed = d.getUint32(at + 24, true);
    const leaf = packed >= PAGED_LEAF, count = leaf ? packed - PAGED_LEAF : packed;
    const finite = Number.isFinite(d.getFloat32(at, true) + d.getFloat32(at + 4, true) + d.getFloat32(at + 8, true) + d.getFloat32(at + 12, true));
    if (!finite || !(d.getFloat32(at + 16, true) >= 0) || !count || (!leaf && (first !== next || count > 8)) || (leaf && first + count > layout.clusters)) {
      throw new Error("Invalid cluster hierarchy node " + i);
    }
    if (leaf) clusters += count;
    else next += count;
  }
  if (next !== layout.nodes || clusters !== layout.clusters || depth !== layout.depth) throw new Error("Cluster hierarchy tree mismatch");
}

// readPages reads the list of pages and gives every cluster its place on the GPU,
// where each page has the same room.
function readPages(d: DataView, layout: HierarchyLayout): { pages: HierarchyPage[]; pageOf: Uint32Array } {
  const pages: HierarchyPage[] = [], pageOf = new Uint32Array(layout.clusters);
  let cluster = 0, index = 0;
  for (let i = 0; i < layout.pages; i++) {
    const [first, count, vertices, indices] = [0, 4, 8, 12].map((k) => d.getUint32(layout.pageStart + i * 16 + k, true)) as [number, number, number, number];
    if (first !== cluster || !count || first + count > layout.clusters || !vertices || vertices > layout.roomVertices || indices > layout.roomIndices) {
      throw new Error("Invalid cluster hierarchy page " + i);
    }
    const start = index;
    for (; cluster < first + count; cluster++) {
      d.setUint32(cluster * 48 + 24, i * layout.roomIndices + index - start, true);
      index += 3 * d.getUint16(cluster * 48 + 28, true);
      pageOf[cluster] = i;
    }
    if (index - start !== indices) throw new Error("Cluster hierarchy page " + i + " index range mismatch");
    pages.push({ vertices, indices, leaves: [], raised: [], errors: [] });
  }
  if (cluster !== layout.clusters) throw new Error("Cluster hierarchy pages miss clusters");
  return { pages, pageOf };
}

// linkPages finds what each page changes in the tree and in the clusters.
function linkPages(d: DataView, layout: HierarchyLayout): HierarchyPage[] {
  const { pages, pageOf } = readPages(d, layout);
  const leafPage = new Int32Array(layout.nodes).fill(-1);
  for (let node = 0; node < layout.nodes; node++) {
    const at = layout.nodeStart + node * 32;
    const first = d.getUint32(at + 20, true), count = d.getUint32(at + 24, true) - PAGED_LEAF, closed = d.getUint32(at + 28, true);
    const page = count > 0 ? closed - PAGED_CLOSED : -1;
    if (count > 0 ? pageOf[first] !== page || pageOf[first + count - 1] !== page : closed !== 0) {
      throw new Error("Cluster hierarchy node " + node + " is in the wrong page");
    }
    if (page >= 0) pages[page]!.leaves.push(node);
    leafPage[node] = page;
  }
  for (let cluster = 0; cluster < layout.clusters; cluster++) {
    const source = d.getUint32(layout.sourceStart + cluster * 4, true);
    if (!source) continue;
    const page = leafPage[source] ?? -1;
    // A page that came first would show its part of the mesh twice.
    if (page < pageOf[cluster]!) throw new Error("Cluster " + cluster + " comes after its finer version");
    pages[page]!.raised.push(cluster);
    pages[page]!.errors.push(d.getFloat32(layout.nodeStart + source * 32 + 16, true));
  }
  return pages;
}

function checkPage(bytes: Uint8Array, page: HierarchyPage): void {
  const positions = new Float32Array(bytes.buffer, bytes.byteOffset, page.vertices * PAGED_VERTEX_BYTES / 4);
  for (let i = 0; i < positions.length; i += PAGED_VERTEX_BYTES / 4) {
    if (!Number.isFinite(positions[i]! + positions[i + 1]! + positions[i + 2]!)) throw new Error("Non-finite meshlet position");
  }
  for (const index of pageIndices(bytes, page)) {
    if (index >= page.vertices) throw new Error("Invalid meshlet vertex index");
  }
}

function pageIndices(bytes: Uint8Array, page: HierarchyPage): Uint16Array {
  return new Uint16Array(bytes.buffer, bytes.byteOffset + page.vertices * PAGED_VERTEX_BYTES, page.indices);
}

function pageBytes(page: HierarchyPage): number {
  return page.vertices * PAGED_VERTEX_BYTES + Math.ceil(page.indices / 2) * 4;
}

// HierarchyReader takes the file in pieces of any size. input is what make
// returned for the clusters, from the moment that the first page is there.
export class HierarchyReader<Input extends object> {
  input: (Input & { hierarchy: HierarchyData }) | null = null;
  #limits: HierarchyLimits | undefined;
  #make: (meshlets: Uint8Array, clusters: number, indices: number) => Input;
  #layout: HierarchyLayout | null = null;
  #opened: (Input & { hierarchy: HierarchyData }) | null = null;
  // The part of the file that is being read: the header, the clusters and the
  // tree, or a page. It is null at the end.
  #part: Uint8Array | null = new Uint8Array(HIERARCHY_HEADER_BYTES);
  #filled = 0;

  constructor(limits: HierarchyLimits | undefined, make: (meshlets: Uint8Array, clusters: number, indices: number) => Input) {
    this.#limits = limits;
    this.#make = make;
  }

  // push returns whether a page is complete.
  push(bytes: Uint8Array): boolean {
    let arrived = false;
    for (let at = 0; at < bytes.length;) {
      if (!this.#part) throw new Error("Excess meshlet data");
      const taken = bytes.subarray(at, at + this.#part.length - this.#filled);
      this.#part.set(taken, this.#filled);
      this.#filled += taken.length;
      at += taken.length;
      if (this.#filled === this.#part.length) arrived = this.#next(this.#part) || arrived;
    }
    return arrived;
  }

  end(): void {
    if (this.#part) throw new Error("Truncated meshlet asset");
  }

  #next(part: Uint8Array): boolean {
    this.#filled = 0;
    if (!this.#layout) {
      this.#layout = hierarchyLayout(part, this.#limits);
      this.#part = new Uint8Array(this.#layout.size);
      return false;
    }
    const first = !this.#opened;
    this.#opened ??= this.#open(part, this.#layout);
    const { pages, loaded } = this.#opened.hierarchy;
    if (!first) {
      checkPage(part, pages[loaded.length]!);
      loaded.push(part);
      this.input = this.#opened;
    }
    const next = pages[loaded.length];
    this.#part = next ? new Uint8Array(pageBytes(next)) : null;
    return !first;
  }

  #open(part: Uint8Array, layout: HierarchyLayout): Input & { hierarchy: HierarchyData } {
    const d = new DataView(part.buffer);
    checkHierarchyTree(d, layout);
    const meshlets = part.subarray(0, layout.treeStart);
    const input = this.#make(meshlets, layout.clusters, layout.indices);
    const pages = linkPages(d, layout);
    if (pages.reduce((sum, page) => sum + pageBytes(page), layout.size) > PAGED_MAX_BYTES) throw new Error("Unsupported cluster hierarchy dimensions");
    const { clusters, nodes, depth, roomVertices, roomIndices } = layout;
    return { ...input, hierarchy: { tree: part.subarray(layout.treeStart, layout.sourceStart), clusters, nodes, depth, roomVertices, roomIndices, pages, loaded: [] } };
  }
}

// ClusterPages remembers which pages one GPU scene has.
export class ClusterPages {
  #data: HierarchyData | null = null;
  #sent = 0;

  // send moves pages that have arrived to the GPU. restart says that the
  // scene's clusters were just uploaded as the file has them. It returns the
  // bytes sent and whether there is more for the next frame.
  send(queue: PageQueue, data: HierarchyData, to: PageBuffers, restart: boolean): { bytes: number; more: boolean } {
    if (restart || data !== this.#data) {
      this.#data = data;
      this.#sent = 0;
      queue.writeBuffer(to.tree, 0, data.tree);
    }
    let bytes = 0;
    for (; this.#sent < data.loaded.length && bytes < PAGED_FRAME_BYTES; this.#sent++) bytes += this.#sendPage(queue, data, to, this.#sent);
    return { bytes, more: this.#sent < data.loaded.length };
  }

  #sendPage(queue: PageQueue, data: HierarchyData, to: PageBuffers, i: number): number {
    const page = data.pages[i]!, geometry = data.loaded[i]!, base = i * data.roomVertices;
    const vertices = geometry.subarray(0, page.vertices * PAGED_VERTEX_BYTES);
    const local = pageIndices(geometry, page), indices = new Uint32Array(local.length);
    for (let k = 0; k < local.length; k++) indices[k] = base + local[k]!;
    queue.writeBuffer(to.vertices, base * PAGED_VERTEX_BYTES, vertices);
    queue.writeBuffer(to.indices, i * data.roomIndices * 4, indices);
    for (const leaf of page.leaves) queue.writeBuffer(to.tree, data.clusters * 16 + leaf * 32 + 28, new Uint32Array([i]));
    page.raised.forEach((cluster, k) => queue.writeBuffer(to.meshlets, cluster * 48 + 32, new Float32Array([page.errors[k]!])));
    return vertices.byteLength + indices.byteLength;
  }
}
