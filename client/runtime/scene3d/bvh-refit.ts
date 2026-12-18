/** Incremental refit for the packed GPU BVH node/triangle layout (32/48 byte strides). */
interface BVHRefitPack {
  nodes: Float32Array;
  triIndices: Uint32Array;
  triangles: Float32Array;
  nodeCount: number;
  triCount: number;
}
interface BVHUploadRange { offsetBytes: number; sizeBytes: number }

const NODE_WORDS = 8;
const TRI_WORDS = 12;

// Build the inverse index once. Reject malformed packets before the refitter
// can write any node bounds, even when a caller starts with a partial update.
function indexBVHRefitPack(pack: BVHRefitPack) {
  if (!(pack.nodes instanceof Float32Array) || !(pack.triIndices instanceof Uint32Array) || !(pack.triangles instanceof Float32Array) ||
      !Number.isInteger(pack.nodeCount) || pack.nodeCount < 0 || pack.nodes.length < pack.nodeCount * NODE_WORDS ||
      !Number.isInteger(pack.triCount) || pack.triCount < 0 || pack.triangles.length < pack.triCount * TRI_WORDS) throw new TypeError("Invalid packed BVH");
  const tags = new Uint32Array(pack.nodes.buffer, pack.nodes.byteOffset, pack.nodes.length);
  const parents = new Int32Array(pack.nodeCount); parents.fill(-1);
  const leafForTriangle = new Int32Array(pack.triCount); leafForTriangle.fill(-1);
  // Children follow their parent in preorder. Check both escape links as we
  // record parents, without recursion or per-node child arrays.
  const endOf = (i: number) => tags[i * NODE_WORDS + 7] ? i + 1 : tags[i * NODE_WORDS + 3]!;
  if (pack.nodeCount && endOf(0) !== pack.nodeCount) throw new Error("Invalid BVH root layout");
  for (let i = 0; i < pack.nodeCount; i++) {
    if (i && parents[i] === -1) throw new Error("Unreachable BVH node");
    const o = i * NODE_WORDS, count = tags[o + 7]!;
    if (count) {
      const first = tags[o + 3]!;
      if (first + count > pack.triIndices.length) throw new Error("Invalid BVH leaf range");
      for (let j = first; j < first + count; j++) {
        const id = pack.triIndices[j]!;
        if (id >= pack.triCount || leafForTriangle[id] !== -1) throw new Error("Invalid BVH triangle index");
        leafForTriangle[id] = i;
      }
    } else {
      const left = i + 1, end = endOf(i);
      if (end <= left || end > pack.nodeCount) throw new Error("Invalid BVH subtree end");
      const right = endOf(left);
      if (right <= left || right >= end || endOf(right) !== end ||
          parents[left] !== -1 || parents[right] !== -1) throw new Error("Invalid BVH subtree layout");
      parents[left] = parents[right] = i;
    }
  }
  return { tags, parents, leafForTriangle, endOf };
}

function createBVHRefitter(pack: BVHRefitPack): {
  refit(dirtyTriangles: readonly number[] | Uint32Array): { nodes: BVHUploadRange[]; triangles: BVHUploadRange[] };
} {
  const { tags, parents, leafForTriangle, endOf } = indexBVHRefitPack(pack);

  const merge = (indices: number[], stride: number): BVHUploadRange[] => {
    indices.sort((a, b) => a - b);
    const ranges: BVHUploadRange[] = [];
    for (const i of indices) {
      const start = i * stride, last = ranges[ranges.length - 1];
      if (last && last.offsetBytes + last.sizeBytes === start) last.sizeBytes += stride;
      else ranges.push({ offsetBytes: start, sizeBytes: stride });
    }
    return ranges;
  };
  return { refit(dirtyTriangles) {
    const ids = new Set<number>();
    for (const id of dirtyTriangles) {
      if (!Number.isInteger(id) || id < 0 || id >= pack.triCount) throw new RangeError("Invalid dirty triangle");
      ids.add(id);
    }
    const dirtyNodes = new Set<number>();
    for (const id of ids) {
      const leaf = leafForTriangle[id]!;
      if (leaf < 0) throw new RangeError("Triangle is not in BVH");
      const t = id * TRI_WORDS;
      for (let a = 0; a < 3; a++) {
        const base = pack.triangles[t+a]!;
        if (!Number.isFinite(base) || !Number.isFinite(Math.fround(base + pack.triangles[t+4+a]!)) ||
            !Number.isFinite(Math.fround(base + pack.triangles[t+8+a]!))) throw new RangeError("Non-finite BVH triangle");
      }
      for (let n = leaf; n >= 0 && !dirtyNodes.has(n); n = parents[n]!) dirtyNodes.add(n);
    }
    const changedNodes: number[] = [];
    const ordered = [...dirtyNodes].sort((a, b) => b - a);
    for (const i of ordered) {
      const o = i * NODE_WORDS;
      const first = tags[o + 3]!, count = tags[o + 7]!;
      const l = (i + 1) * NODE_WORDS, r = count ? 0 : endOf(i + 1) * NODE_WORDS;
      let changed = false;
      for (let a = 0; a < 3; a++) {
        let lo = Infinity, hi = -Infinity;
        if (count) {
          for (let j = first; j < first + count; j++) {
            const t = pack.triIndices[j]! * TRI_WORDS + a, v = pack.triangles[t]!;
            const x = v + pack.triangles[t+4]!, y = v + pack.triangles[t+8]!;
            lo = Math.min(lo, v, x, y);
            hi = Math.max(hi, v, x, y);
          }
        } else {
          lo = Math.min(pack.nodes[l+a]!, pack.nodes[r+a]!);
          hi = Math.max(pack.nodes[l+4+a]!, pack.nodes[r+4+a]!);
        }
        lo = Math.fround(lo); hi = Math.fround(hi);
        if (pack.nodes[o+a] !== lo || pack.nodes[o+4+a] !== hi) changed = true;
        pack.nodes[o+a] = lo;
        pack.nodes[o+4+a] = hi;
      }
      if (changed) changedNodes.push(i);
    }
    return { nodes: merge(changedNodes, 32), triangles: merge([...ids], 48) };
  } };
}
