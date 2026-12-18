export const SPLAT_SORT_KEYS_WGSL = `
struct Params { count: u32, _pad0: u32, _pad1: u32, _pad2: u32, view: mat4x4f };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> splats: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> keys: array<u32>;
@group(0) @binding(3) var<storage, read_write> order: array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= arrayLength(&order)) { return; }
  if (i >= params.count) { keys[i] = 0xffffffffu; order[i] = i; return; }
  let p = splats[i * 4u].xyz;
  let viewZ = params.view[0].z * p.x + params.view[1].z * p.y + params.view[2].z * p.z + params.view[3].z;
  let depth = -viewZ;
  let bits = bitcast<u32>(depth);
  keys[i] = ~select(bits ^ 0x80000000u, ~bits, (bits & 0x80000000u) != 0u);
  order[i] = i;
}
`;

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
  var groupBase = 0u;
  for (var group = 0u; group < params.groups; group++) {
    let at = group * 256u + bucket;
    offsets[at] += bucketBase + groupBase;
    groupBase += histogram[at];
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
@compute @workgroup_size(256) fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  let index = wid.x * 256u + lid.x;
  if (index >= params.count) { return; }
  let key = sourceKeys[index];
  let digit = (key >> params.shift) & 255u;
  var rank = 0u;
  for (var prior = 0u; prior < lid.x; prior++) {
    let priorKey = sourceKeys[wid.x * 256u + prior];
    if (((priorKey >> params.shift) & 255u) == digit) { rank += 1u; }
  }
  let destination = offsets[wid.x * 256u + digit] + rank;
  destinationKeys[destination] = key;
  destinationOrder[destination] = sourceOrder[index];
}
`;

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
