// Reads a GSD3 asset (assetpipe/meshlet.WriteHierarchy) while it loads.
//
// The start of the file has the tree and every cluster, without triangles. The
// geometry follows in pages, the coarsest first. A leaf of the tree is closed
// until its page is there, and the clusters that were simplified from that leaf
// have an error of zero, so that the walk in cluster-hierarchy-wgpu.mts draws
// them however close they are. The page opens the leaf and gives those clusters
// their real error. A mesh with a few pages is coarse, but has no holes. The first
// pages have the coarsest clusters, which nothing else can stand for.
//
// A small file is read to the end. Of a big one, the reader takes the first
// pages and leaves the others to cluster-residency-wgpu.mts, which loads what
// the picture needs, if the server lets it read parts of the file.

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
  // Where each block starts after the header, and the list of pages.
  treeStart: number;
  nodeStart: number;
  sourceStart: number;
  pageStart: number;
  size: number;
}

export interface HierarchyPage {
  // Its clusters.
  first: number;
  count: number;
  vertices: number;
  indices: number;
  // Where its geometry starts in the file.
  at: number;
  // The leaves that this page opens.
  leaves: number[];
  // The clusters that it gives their error back, and that error.
  raised: number[];
  errors: number[];
  // The other pages that those clusters are in, and the pages that need this one.
  needs: number[];
  usedBy: number[];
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
  // How many of them, from the first, have the coarsest clusters.
  base: number;
  // The clusters as the file has them, with indices counted from their page's first.
  meshlets: Uint8Array;
  // The pages that fit on the GPU at once.
  slots: number;
  // Whether the GPU has to say which pages it needs.
  feedback: boolean;
  // Whether most pages stay on the server until they are needed.
  ranged: boolean;
  // The geometry that came with the start of the file, in page order.
  loaded: Uint8Array[];
  // Whether the file is still being read from its start.
  arriving: boolean;
  fetchPage: ((page: number, signal: AbortSignal) => Promise<Uint8Array>) | null;
  // Called when a new frame would look different.
  changed?: () => void;
}

// Reads a part of the asset's file.
export type RangeReader = (start: number, length: number, signal: AbortSignal) => Promise<Uint8Array>;

export interface ReaderOptions {
  limits?: HierarchyLimits;
  ranges?: RangeReader | null;
  // Graphics memory for geometry.
  cacheBytes?: number;
}

export const HIERARCHY_MAGIC = 0x33445347; // "GSD3"
export const HIERARCHY_HEADER_BYTES = 48;
// What a file may need that this reader can do, one bit each: the shader lights
// triangles without normals on their own (1), and the coarsest clusters may take
// several pages (2). See hierarchyNeeds in assetpipe/meshlet/hierarchy.go. What a
// page can do without is in the last two words of the header or after the last
// page of geometry, and is ignored.
const HIERARCHY_CAN = 1 | 2;
// The error of what has no coarser version is above this.
const PAGED_NEVER = 3.4e38;
const PAGED_MAX_BYTES = 256 * 1024 * 1024;
const PAGED_MAX_DEPTH = 24;
const PAGED_LEAF = 0x80000000, PAGED_CLOSED = 0x80000000;
export const PAGED_VERTEX_BYTES = 32;
const PAGED_CACHE_BYTES = 256 * 1024 * 1024;
// The pages that the GPU has room for at the least.
const PAGED_MIN_SLOTS = 8;
// The geometry that is read along with the start of a big file, and how much
// more there must be to leave it on the server.
const PAGED_START_BYTES = 1024 * 1024, PAGED_REST_BYTES = 4 * 1024 * 1024;

export function largestBinding(limits?: HierarchyLimits): number {
  return Math.min(limits?.maxStorageBufferBindingSize || 134217728, limits?.maxBufferSize || 268435456);
}

export function hierarchyLayout(header: Uint8Array, limits?: HierarchyLimits): HierarchyLayout {
  if (header.byteLength < HIERARCHY_HEADER_BYTES) throw new Error("Truncated cluster hierarchy header");
  const d = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const word = (i: number) => d.getUint32(i * 4, true);
  if (word(0) !== HIERARCHY_MAGIC || word(1) < 3) throw new Error("Expected a GSD3 version 3 cluster hierarchy");
  const unknown = word(9) & ~HIERARCHY_CAN;
  if (word(1) > 3 || unknown) {
    throw new Error("This meshlet asset needs a newer GoSX than the page has (" + (unknown ? "feature 0x" + (unknown >>> 0).toString(16) : "version " + word(1)) + "). Update GoSX, or build the asset with the page's version");
  }
  const clusters = word(2), indices = word(3), nodes = word(4), depth = word(5), pages = word(6), roomVertices = word(7), roomIndices = word(8);
  const treeStart = clusters * 48, nodeStart = treeStart + clusters * 16;
  const sourceStart = nodeStart + nodes * 32, pageStart = sourceStart + clusters * 4, size = pageStart + pages * 16;
  const slots = Math.min(pages, PAGED_MIN_SLOTS);
  const largest = Math.max(treeStart, sourceStart - treeStart, slots * roomVertices * PAGED_VERTEX_BYTES, slots * roomIndices * 4);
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
  const finite = (at: number) => Number.isFinite(d.getFloat32(at, true) + d.getFloat32(at + 4, true) + d.getFloat32(at + 8, true) + d.getFloat32(at + 12, true));
  const errorOf = (node: number) => d.getFloat32(layout.nodeStart + node * 32 + 16, true);
  for (let i = 0; i < layout.clusters; i++) {
    if (!finite(layout.treeStart + i * 16)) throw new Error("Invalid bounds of cluster " + i);
  }
  for (let i = 0; i < layout.nodes; i++) {
    if (i === levelEnd) {
      levelEnd = next;
      depth++;
    }
    const at = layout.nodeStart + i * 32;
    const first = d.getUint32(at + 20, true), packed = d.getUint32(at + 24, true);
    const leaf = packed >= PAGED_LEAF, count = leaf ? packed - PAGED_LEAF : packed;
    if (!finite(at) || !(errorOf(i) >= 0) || !count || (!leaf && (first !== next || count > 8)) || (leaf && first + count > layout.clusters)) {
      throw new Error("Invalid cluster hierarchy node " + i);
    }
    if (leaf) clusters += count;
    else next += count;
  }
  if (next !== layout.nodes || clusters !== layout.clusters || depth !== layout.depth) throw new Error("Cluster hierarchy tree mismatch");
  // A walk that stops at a node takes its error for all that is below.
  for (let i = 0; i < layout.nodes; i++) {
    const first = d.getUint32(layout.nodeStart + i * 32 + 20, true), count = d.getUint32(layout.nodeStart + i * 32 + 24, true);
    for (let child = first; count < PAGED_LEAF && child < first + count; child++) {
      if (errorOf(child) > errorOf(i)) throw new Error("Cluster hierarchy node " + i + " has a smaller error than node " + child);
    }
  }
}

// readPages reads the list of pages. It makes each cluster count its indices from
// the start of its page.
function readPages(d: DataView, layout: HierarchyLayout): { pages: HierarchyPage[]; pageOf: Uint32Array } {
  const pages: HierarchyPage[] = [], pageOf = new Uint32Array(layout.clusters);
  let cluster = 0, index = 0, start = HIERARCHY_HEADER_BYTES + layout.size;
  for (let i = 0; i < layout.pages; i++) {
    const [first, count, vertices, indices] = [0, 4, 8, 12].map((k) => d.getUint32(layout.pageStart + i * 16 + k, true)) as [number, number, number, number];
    if (first !== cluster || !count || first + count > layout.clusters || !vertices || vertices > layout.roomVertices || indices > layout.roomIndices) {
      throw new Error("Invalid cluster hierarchy page " + i);
    }
    const before = index;
    for (; cluster < first + count; cluster++) {
      d.setUint32(cluster * 48 + 24, index - before, true);
      index += 3 * d.getUint16(cluster * 48 + 28, true);
      pageOf[cluster] = i;
    }
    if (index - before !== indices) throw new Error("Cluster hierarchy page " + i + " index range mismatch");
    pages.push({ first, count, vertices, indices, at: start, leaves: [], raised: [], errors: [], needs: [], usedBy: [] });
    start += pageBytes(pages[i]!);
  }
  if (cluster !== layout.clusters) throw new Error("Cluster hierarchy pages miss clusters");
  return { pages, pageOf };
}

// linkPages finds what each page changes in the tree and in the clusters, and the
// pages with a leaf that has no coarser version.
function linkPages(d: DataView, layout: HierarchyLayout): { pages: HierarchyPage[]; base: number } {
  const { pages, pageOf } = readPages(d, layout);
  let base = 1;
  const leafPage = new Int32Array(layout.nodes).fill(-1), replaced = new Uint8Array(layout.nodes);
  const errorOf = (node: number) => d.getFloat32(layout.nodeStart + node * 32 + 16, true);
  for (let node = 0; node < layout.nodes; node++) {
    const at = layout.nodeStart + node * 32;
    const first = d.getUint32(at + 20, true), count = d.getUint32(at + 24, true) - PAGED_LEAF, closed = d.getUint32(at + 28, true);
    const page = count > 0 ? closed - PAGED_CLOSED : -1;
    if (count > 0 ? pageOf[first] !== page || pageOf[first + count - 1] !== page : closed !== 0) {
      throw new Error("Cluster hierarchy node " + node + " is in the wrong page");
    }
    if (page >= 0) pages[page]!.leaves.push(node);
    if (page >= base && errorOf(node) > PAGED_NEVER) base = page + 1;
    leafPage[node] = page;
  }
  for (let cluster = 0; cluster < layout.clusters; cluster++) {
    const source = d.getUint32(layout.sourceStart + cluster * 4, true);
    if (!source) continue;
    const page = leafPage[source] ?? -1;
    // A page that came first would show its part of the mesh twice.
    if (page < pageOf[cluster]!) throw new Error("Cluster " + cluster + " comes after its finer version");
    replaced[source] = 1;
    pages[page]!.raised.push(cluster);
    pages[page]!.errors.push(errorOf(source));
    const coarser = pageOf[cluster]!;
    if (coarser !== page && !pages[page]!.needs.includes(coarser)) {
      pages[page]!.needs.push(coarser);
      pages[coarser]!.usedBy.push(page);
    }
  }
  // Without a coarser version in its place, a leaf must never be left out.
  for (let node = 0; node < layout.nodes; node++) {
    if (leafPage[node]! >= 0 && (errorOf(node) > PAGED_NEVER) === Boolean(replaced[node])) throw new Error("Cluster hierarchy node " + node + " has the wrong error");
  }
  return { pages, base };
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

export function pageIndices(bytes: Uint8Array, page: HierarchyPage): Uint16Array {
  return new Uint16Array(bytes.buffer, bytes.byteOffset + page.vertices * PAGED_VERTEX_BYTES, page.indices);
}

function pageBytes(page: HierarchyPage): number {
  return page.vertices * PAGED_VERTEX_BYTES + Math.ceil(page.indices / 2) * 4;
}

// HierarchyReader takes the file in pieces of any size. input is what make
// returned for the clusters, from the moment that the coarsest pages are there.
export class HierarchyReader<Input extends object> {
  input: (Input & { hierarchy: HierarchyData }) | null = null;
  // Whether the rest of the file stays on the server.
  stopped = false;
  #options: ReaderOptions;
  #make: (meshlets: Uint8Array, clusters: number, indices: number) => Input;
  #layout: HierarchyLayout | null = null;
  #opened: (Input & { hierarchy: HierarchyData }) | null = null;
  // The part of the file that is being read: the header, the clusters and the
  // tree, or a page. It is null at the end.
  #part: Uint8Array | null = new Uint8Array(HIERARCHY_HEADER_BYTES);
  #filled = 0;

  constructor(options: ReaderOptions, make: (meshlets: Uint8Array, clusters: number, indices: number) => Input) {
    this.#options = options;
    this.#make = make;
  }

  // push returns whether there is more to draw.
  push(bytes: Uint8Array): boolean {
    let arrived = false;
    for (let at = 0; at < bytes.length && !this.stopped;) {
      if (!this.#part) break; // what follows the last page is for a later GoSX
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
      this.#layout = hierarchyLayout(part, this.#options.limits);
      this.#part = new Uint8Array(this.#layout.size);
      return false;
    }
    const first = !this.#opened;
    this.#opened ??= this.#open(part, this.#layout);
    const data = this.#opened.hierarchy, { pages, loaded } = data;
    if (!first) {
      checkPage(part, pages[loaded.length]!);
      loaded.push(part);
      if (loaded.length >= data.base) this.input = this.#opened;
    }
    const next = pages[loaded.length];
    this.stopped = data.ranged && next !== undefined && loaded.length >= data.base && next.at - pages[0]!.at >= PAGED_START_BYTES;
    this.#part = next && !this.stopped ? new Uint8Array(pageBytes(next)) : null;
    if (this.stopped) {
      const { ranges } = this.#options;
      data.fetchPage = async (i, signal) => {
        const bytes = await ranges!(pages[i]!.at, pageBytes(pages[i]!), signal);
        checkPage(bytes, pages[i]!);
        return bytes;
      };
    }
    return !first && this.input !== null;
  }

  #open(part: Uint8Array, layout: HierarchyLayout): Input & { hierarchy: HierarchyData } {
    const d = new DataView(part.buffer);
    checkHierarchyTree(d, layout);
    const meshlets = part.subarray(0, layout.treeStart);
    const input = this.#make(meshlets, layout.clusters, layout.indices);
    // It changes the clusters, which make has to see first. The minifier would move
    // a destructuring call before the line above.
    const links = linkPages(d, layout), { pages, base } = links;
    const last = pages[pages.length - 1]!, rest = last.at + pageBytes(last) - pages[0]!.at - PAGED_START_BYTES;
    const ranged = Boolean(this.#options.ranges) && rest > PAGED_REST_BYTES;
    if (!ranged && last.at + pageBytes(last) > PAGED_MAX_BYTES) throw new Error("A cluster hierarchy this big needs a server that answers range requests");
    const { clusters, nodes, depth, roomVertices, roomIndices } = layout, largest = largestBinding(this.#options.limits);
    const fits = Math.min(largest / (roomVertices * PAGED_VERTEX_BYTES), largest / (roomIndices * 4),
      (this.#options.cacheBytes || PAGED_CACHE_BYTES) / (roomVertices * PAGED_VERTEX_BYTES + roomIndices * 4));
    const least = Math.min(pages.length, base - 1 + PAGED_MIN_SLOTS);
    if (least * Math.max(roomVertices * PAGED_VERTEX_BYTES, roomIndices * 4) > largest) throw new Error("Unsupported cluster hierarchy dimensions");
    const slots = Math.min(pages.length, Math.max(least, Math.floor(fits)));
    return { ...input, hierarchy: { tree: part.subarray(layout.treeStart, layout.sourceStart), clusters, nodes, depth, roomVertices, roomIndices,
      pages, base, meshlets, slots, ranged, feedback: ranged || slots < pages.length, loaded: [], arriving: true, fetchPage: null } };
  }
}

// rangeReader reads parts of the file that response has. It is null if the
// server does not say that it can send parts, or sends the file compressed.
export function rangeReader(url: URL, response: Response): RangeReader | null {
  const { headers } = response;
  if (headers.get("accept-ranges") !== "bytes" || headers.get("content-encoding")) return null;
  const tag = headers.get("etag") || "", version = (tag.startsWith("W/") ? "" : tag) || headers.get("last-modified") || "";
  return async (start, length, signal) => {
    const range: Record<string, string> = { Range: "bytes=" + start + "-" + (start + length - 1) };
    if (version) range["If-Range"] = version;
    const part = await fetch(url, { signal, headers: range, mode: "same-origin", redirect: "error" });
    if (part.status !== 206 || !(part.headers.get("content-range") || "").startsWith("bytes " + start + "-")) {
      void part.body?.cancel();
      throw new Error(part.status === 200 ? "The meshlet asset changed on the server" : "Meshlet page request failed " + part.status);
    }
    const bytes = new Uint8Array(await part.arrayBuffer());
    if (bytes.length !== length) throw new Error("Truncated meshlet page");
    return bytes;
  };
}
