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

/** Splats that one workgroup of the radix sort ranks: 16 rows of 256 lanes. */
export const SPLAT_RADIX_TILE = 4096;
/** The dispatches of one 8-bit digit, in order. `prefixTiles` always runs one workgroup. */
export const SPLAT_RADIX_STAGES = ['countDigits', 'sumTiles', 'prefixTiles', 'prefixCounts', 'scatter'] as const;

// A stable least-significant-digit radix sort. counts holds tiles entries for
// each digit in turn, so one running sum over all of it gives every tile the
// first destination of each digit. That sum is split over blocks of 256 counts
// (there are as many blocks as tiles), because one workgroup that walks through
// every tile leaves the rest of the GPU idle.
export const SPLAT_RADIX_SORT_WGSL = `
struct Params { count: u32, tiles: u32, shift: u32, _pad: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> sourceKeys: array<u32>;
@group(0) @binding(2) var<storage, read> sourceOrder: array<u32>;
@group(0) @binding(3) var<storage, read_write> destinationKeys: array<u32>;
@group(0) @binding(4) var<storage, read_write> destinationOrder: array<u32>;
@group(0) @binding(5) var<storage, read_write> counts: array<u32>;
@group(0) @binding(6) var<storage, read_write> sums: array<u32>;
const ROWS = ${SPLAT_RADIX_TILE / 256}u;

// WebGPU sets workgroup variables to zero at the start of each dispatch.
var<workgroup> digitCounts: array<atomic<u32>, 256>;
@compute @workgroup_size(256) fn countDigits(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) wid: vec3u) {
  for (var row = 0u; row < ROWS; row++) {
    let index = (wid.x * ROWS + row) * 256u + lane;
    if (index < params.count) { atomicAdd(&digitCounts[(sourceKeys[index] >> params.shift) & 255u], 1u); }
  }
  workgroupBarrier();
  counts[lane * params.tiles + wid.x] = atomicLoad(&digitCounts[lane]);
}

var<workgroup> total: atomic<u32>;
@compute @workgroup_size(256) fn sumTiles(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) wid: vec3u) {
  atomicAdd(&total, counts[wid.x * 256u + lane]);
  workgroupBarrier();
  if (lane == 0u) { sums[wid.x] = atomicLoad(&total); }
}

var<workgroup> lanes: array<u32, 256>;
fn sumBefore(lane: u32, value: u32) -> u32 {
  lanes[lane] = value;
  workgroupBarrier();
  for (var step = 1u; step < 256u; step = step * 2u) {
    var add = 0u;
    if (lane >= step) { add = lanes[lane - step]; }
    workgroupBarrier();
    lanes[lane] += add;
    workgroupBarrier();
  }
  return lanes[lane] - value;
}

@compute @workgroup_size(256) fn prefixTiles(@builtin(local_invocation_index) lane: u32) {
  let run = (params.tiles + 255u) / 256u;
  let first = min(lane * run, params.tiles);
  let end = min(first + run, params.tiles);
  var sum = 0u;
  for (var i = first; i < end; i++) { sum += sums[i]; }
  var next = sumBefore(lane, sum);
  for (var i = first; i < end; i++) {
    let value = sums[i];
    sums[i] = next;
    next += value;
  }
}

@compute @workgroup_size(256) fn prefixCounts(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) wid: vec3u) {
  let index = wid.x * 256u + lane;
  counts[index] = sums[wid.x] + sumBefore(lane, counts[index]);
}

// Each digit owns a 256-bit ballot, one bit for each lane. The rank of a splat
// is the number of matching lanes before its own.
var<workgroup> ballots: array<atomic<u32>, 2048>;
var<workgroup> next: array<u32, 256>;
@compute @workgroup_size(256) fn scatter(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) wid: vec3u) {
  next[lane] = counts[lane * params.tiles + wid.x];
  let word = lane >> 5u;
  let laneBit = 1u << (lane & 31u);
  for (var row = 0u; row < ROWS; row++) {
    let index = (wid.x * ROWS + row) * 256u + lane;
    let used = index < params.count;
    var key = 0u;
    if (used) { key = sourceKeys[index]; }
    let digit = (key >> params.shift) & 255u;
    if (used) { atomicOr(&ballots[digit * 8u + word], laneBit); }
    workgroupBarrier();
    if (used) {
      var rank = countOneBits(atomicLoad(&ballots[digit * 8u + word]) & (laneBit - 1u));
      for (var prior = 0u; prior < word; prior++) {
        rank += countOneBits(atomicLoad(&ballots[digit * 8u + prior]));
      }
      let destination = next[digit] + rank;
      destinationKeys[destination] = key;
      destinationOrder[destination] = sourceOrder[index];
    }
    workgroupBarrier();
    // Each lane now prepares the digit of its own number for the next row.
    var matches = 0u;
    for (var i = 0u; i < 8u; i++) {
      matches += countOneBits(atomicLoad(&ballots[lane * 8u + i]));
      atomicStore(&ballots[lane * 8u + i], 0u);
    }
    next[lane] += matches;
    workgroupBarrier();
  }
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
