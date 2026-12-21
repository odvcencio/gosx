function splatKeyShader(stream: boolean, packedF16 = false) {
  const lookup = stream ? `
@group(0) @binding(4) var<storage, read> pages: array<vec2u>;

// Full pages have a constant stride. Partial pages can also appear in
// the middle of a visible list, so use exclusive ends for that case.
fn recordIndex(i: u32) -> u32 {
  if (params.stride > 0u) {
    return pages[i / params.stride].y + i % params.stride;
  }
  var lo = 0u;
  var hi = params.pageCount;
  while (lo < hi) {
    let mid = (lo + hi) >> 1u;
    if (i < pages[mid].x) { hi = mid; } else { lo = mid + 1u; }
  }
  var first = 0u;
  if (lo > 0u) { first = pages[lo-1u].x; }
  return pages[lo].y + i - first;
}
` : 'fn recordIndex(i: u32) -> u32 { return i; }';
  const recordRead = packedF16 ? `
@group(0) @binding(1) var<storage, read> splats: array<u32>;
fn splatCenter(record: u32) -> vec3f {
  let base = record * 8u;
  let xy = unpack2x16float(splats[base]);
  let zw = unpack2x16float(splats[base + 1u]);
  return vec3f(xy, zw.x);
}
` : `
@group(0) @binding(1) var<storage, read> splats: array<vec4f>;
fn splatCenter(record: u32) -> vec3f { return splats[record * 4u].xyz; }
`;
  return `
struct Params { count: u32, pageCount: u32, stride: u32, _pad: u32, view: mat4x4f };
${lookup}
@group(0) @binding(0) var<uniform> params: Params;
${recordRead}
@group(0) @binding(2) var<storage, read_write> keys: array<u32>;
@group(0) @binding(3) var<storage, read_write> order: array<u32>;
@group(0) @binding(5) var<storage, read_write> visibleCount: atomic<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= arrayLength(&order)) { return; }
  if (i >= params.count) { keys[i] = 0xffffffffu; order[i] = i; return; }
  let record = recordIndex(i);
  let p = splatCenter(record);
  let viewZ = params.view[0].z * p.x + params.view[1].z * p.y + params.view[2].z * p.z + params.view[3].z;
  let depth = -viewZ;
  let bits = bitcast<u32>(depth);
  keys[i] = ~select(bits ^ 0x80000000u, ~bits, (bits & 0x80000000u) != 0u);
  order[i] = record;
}
`;
}
export const SPLAT_SORT_KEYS_WGSL = splatKeyShader(false);
export const SPLAT_STREAM_KEYS_WGSL = splatKeyShader(true);
export const SPLAT_SORT_KEYS_F16_WGSL = splatKeyShader(false, true);
export const SPLAT_STREAM_KEYS_F16_WGSL = splatKeyShader(true, true);

export const SPLAT_RADIX_HISTOGRAM_WGSL = `
struct Params { count: u32, groups: u32, shift: u32, _pad: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> keys: array<u32>;
@group(0) @binding(2) var<storage, read_write> histogram: array<u32>;
var<workgroup> localCounts: array<atomic<u32>, 256>;
@compute @workgroup_size(256) fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  atomicStore(&localCounts[lid.x], 0u);
  workgroupBarrier();
  let index = wid.x * 256u + lid.x;
  if (index < params.count) {
    let digit = (keys[index] >> params.shift) & 255u;
    atomicAdd(&localCounts[digit], 1u);
  }
  workgroupBarrier();
  histogram[wid.x * 256u + lid.x] = atomicLoad(&localCounts[lid.x]);
}
`;

export const SPLAT_RADIX_PREFIX_WGSL = `
struct Params { count: u32, groups: u32, shift: u32, _pad: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> histogram: array<u32>;
@group(0) @binding(2) var<storage, read_write> offsets: array<u32>;
var<workgroup> bucketTotals: array<u32, 256>;
@compute @workgroup_size(256) fn main(@builtin(local_invocation_id) lid: vec3u) {
  let bucket = lid.x;
  var sum = 0u;
  for (var group = 0u; group < params.groups; group++) {
    let value = histogram[group * 256u + bucket];
    offsets[group * 256u + bucket] = sum;
    sum += value;
  }
  bucketTotals[bucket] = sum;
  workgroupBarrier();
  for (var step = 1u; step < 256u; step = step * 2u) {
    var add = 0u;
    if (bucket >= step) { add = bucketTotals[bucket - step]; }
    workgroupBarrier();
    bucketTotals[bucket] += add;
    workgroupBarrier();
  }
  let bucketBase = bucketTotals[bucket] - sum;
  // offsets already holds this group's exclusive count within the bucket.
  for (var group = 0u; group < params.groups; group++) {
    offsets[group * 256u + bucket] += bucketBase;
  }
}
`;

export const SPLAT_RADIX_SCATTER_WGSL = `
struct Params { count: u32, groups: u32, shift: u32, _pad: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> sourceKeys: array<u32>;
@group(0) @binding(2) var<storage, read> sourceOrder: array<u32>;
@group(0) @binding(3) var<storage, read_write> destinationKeys: array<u32>;
@group(0) @binding(4) var<storage, read_write> destinationOrder: array<u32>;
@group(0) @binding(5) var<storage, read> offsets: array<u32>;
// Each digit owns a 256-bit ballot in workgroup memory. Rank is the
// population of matching lanes before this one, including partial groups.
var<workgroup> ballots: array<atomic<u32>, 2048>;
@compute @workgroup_size(256) fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  let index = wid.x * 256u + lid.x;
  let word = lid.x >> 5u;
  let laneBit = 1u << (lid.x & 31u);
  var key = 0u;
  if (index < params.count) { key = sourceKeys[index]; }
  let digit = (key >> params.shift) & 255u;
  let first = digit * 8u;
  // WebGPU initializes workgroup variables to zero on each dispatch.
  if (index < params.count) { atomicOr(&ballots[first + word], laneBit); }
  workgroupBarrier();
  if (index >= params.count) { return; }
  var rank = countOneBits(atomicLoad(&ballots[first + word]) & (laneBit - 1u));
  for (var prior = 0u; prior < word; prior++) {
    rank += countOneBits(atomicLoad(&ballots[first + prior]));
  }
  let destination = offsets[wid.x * 256u + digit] + rank;
  destinationKeys[destination] = key;
  destinationOrder[destination] = sourceOrder[index];
}
`;

export const SPLAT_RADIX_SCATTER_SUBGROUP_WGSL = `enable subgroups;\n${SPLAT_RADIX_SCATTER_WGSL.replace(
  `  var rank = countOneBits(atomicLoad(&ballots[first + word]) & (laneBit - 1u));
  for (var prior = 0u; prior < word; prior++) {
    rank += countOneBits(atomicLoad(&ballots[first + prior]));
  }`,
  `  let matches = subgroupBallot(index < params.count && ((key >> params.shift) & 255u) == digit);
  let subgroupStart = lid.x - subgroup_invocation_id;
  let startWord = subgroupStart >> 5u;
  let startBit = subgroupStart & 31u;
  var priorRank = 0u;
  for (var prior = 0u; prior < startWord; prior++) {
    priorRank += countOneBits(atomicLoad(&ballots[first + prior]));
  }
  if (startBit > 0u) {
    priorRank += countOneBits(atomicLoad(&ballots[first + startWord]) & ((1u << startBit) - 1u));
  }
  let rank = priorRank + subgroupBallotExclusiveBitCount(matches);`,
)}`;

export const SPLAT_BITONIC_SORT_WGSL = `
struct Params { count: u32, j: u32, k: u32, _pad: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> keys: array<u32>;
@group(0) @binding(2) var<storage, read_write> order: array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.count) { return; }
  let partner = i ^ params.j;
  if (partner <= i || partner >= params.count) { return; }
  let ki = keys[i]; let kp = keys[partner];
  let ascending = (i & params.k) == 0u;
  let swap = (ascending && (ki > kp)) || (!ascending && (ki < kp));
  if (swap) { keys[i] = kp; keys[partner] = ki; let oi = order[i]; order[i] = order[partner]; order[partner] = oi; }
}
`;
