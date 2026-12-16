export const SPLAT_SORT_KEYS_WGSL = `
struct Params { count: u32, _pad0: u32, _pad1: u32, _pad2: u32, view: mat4x4f };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> positions: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> keys: array<u32>;
@group(0) @binding(3) var<storage, read_write> order: array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= arrayLength(&order)) { return; }
  if (i >= params.count) { keys[i] = 0xffffffffu; order[i] = i; return; }
  let p = positions[i].xyz;
  let viewZ = params.view[0].z * p.x + params.view[1].z * p.y + params.view[2].z * p.z + params.view[3].z;
  let depth = -viewZ;
  let bits = bitcast<u32>(depth);
  keys[i] = ~select(bits ^ 0x80000000u, ~bits, (bits & 0x80000000u) != 0u);
  order[i] = i;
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
