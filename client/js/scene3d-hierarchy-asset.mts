// Makes small GSD3 files for the tests of the cluster hierarchy.
const LEAF = 0x80000000, CLOSED = 0x80000000;
// The error of what has no coarser version, as Go writes it.
const NEVER = 3.4028234663852886e38;

// How many nodes each level of a tree has, down to the leaves. No node has more
// than eight children.
export function treeLevels(leaves: number): number[] {
  const levels = [leaves];
  do levels.unshift(Math.ceil(levels[0]! / 8)); while (levels[0]! > 1);
  return levels;
}

export const add = (list: number[]) => list.reduce((sum, n) => sum + n, 0);

// hierarchyAsset packs one triangle for each cluster in a tree with one leaf for
// each entry of leaves, which says how many clusters it holds. Each leaf has a
// page of its own. The clusters of a leaf were simplified from the next leaf,
// or from the leaf that finer gives for the cluster, or none if that is 0. The
// error is 1 / the number of the leaf. The first base leaves have no coarser
// version.
export function hierarchyAsset(leaves: number[], { finer, vertices = 3, base = 1 }: { finer?: number[]; vertices?: number; base?: number } = {}): Uint8Array {
  const levels = treeLevels(leaves.length), inner = add(levels.slice(0, -1));
  const clusters = add(leaves), nodes = inner + leaves.length;
  const parts = layoutOf(clusters, nodes, leaves.length);
  const geometry = (count: number) => vertices * 32 + Math.ceil(count * 3 / 2) * 4;
  const bytes = new Uint8Array(parts.geometry + add(leaves.map(geometry))), d = new DataView(bytes.buffer);
  [0x33445347, 3, clusters, clusters * 3, nodes, levels.length, leaves.length, Math.max(8, vertices), 3 * Math.max(...leaves)].forEach((word, i) => d.setUint32(i * 4, word, true));
  const sphere = (at: number) => d.setFloat32(at + 12, 2, true);
  const node = (i: number, first: number, count: number, error: number, page: number) => {
    const at = parts.nodes + i * 32;
    sphere(at);
    d.setFloat32(at + 16, error, true);
    [first, count, page].forEach((word, k) => d.setUint32(at + 20 + k * 4, word >>> 0, true));
  };
  for (let i = 0, child = 1, level = 0; level < levels.length - 1; level++) {
    for (let left = levels[level + 1]!; left > 0; left -= 8, child += 8) node(i++, child, Math.min(8, left), NEVER, 0);
    child = i + levels[level + 1]!;
  }
  let first = 0, page = parts.geometry;
  leaves.forEach((count, i) => {
    const error = i < base ? NEVER : 1 / i;
    node(inner + i, first, LEAF | count, error, CLOSED | i);
    [first, count, vertices, count * 3].forEach((word, k) => d.setUint32(parts.pages + i * 16 + k * 4, word, true));
    for (let c = first; c < first + count; c++) {
      const at = parts.clusters + c * 48;
      sphere(at);
      d.setUint32(at + 24, c * 3, true);
      d.setUint32(at + 28, (3 << 16) | 1, true);
      d.setFloat32(at + 36, error, true);
      sphere(parts.bounds + c * 16);
      const next = finer ? finer[c]! : (i + 1) % leaves.length;
      d.setUint32(parts.sources + c * 4, next && inner + next, true);
      [0, 1, 2].forEach((v, k) => d.setUint16(page + vertices * 32 + ((c - first) * 3 + k) * 2, v, true));
    }
    d.setFloat32(page + 32, 1, true);
    d.setFloat32(page + 64 + 4, 1, true);
    page += geometry(count);
    first += count;
  });
  return bytes;
}

// Where each part of the file starts.
export function layoutOf(clusters: number, nodes: number, pages: number) {
  const bounds = 48 + clusters * 48, tree = bounds + clusters * 16, sources = tree + nodes * 32, table = sources + clusters * 4;
  return { clusters: 48, bounds, nodes: tree, sources, pages: table, geometry: table + pages * 16 };
}
