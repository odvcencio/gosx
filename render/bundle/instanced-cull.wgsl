struct CullUniforms {
planes : array<vec4<f32>, 6>,
vertexCount : u32,
radius : f32,
instanceCount : u32,
_pad1 : u32,
};

struct InstanceRecord {
model : mat4x4<f32>,
pickData : vec4<u32>,
};

@group(0) @binding(0) var<uniform> cull : CullUniforms;
@group(0) @binding(1) var<storage, read> input : array<InstanceRecord>;
@group(0) @binding(2) var<storage, read_write> output : array<InstanceRecord>;
@group(0) @binding(3) var<storage, read_write> drawArgs : array<atomic<u32>, 4>;
@group(0) @binding(4) var<storage, read> matrices : array<mat4x4<f32>>;
@group(0) @binding(5) var<storage, read_write> visibleMatrices : array<mat4x4<f32>>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) _d : vec3<u32>) {
let i = _d.x;
if ((i >= min(cull.instanceCount, arrayLength(&input)))) {
return;
}
let _a = input[i];
let m = _a.model;
let _e = m[3].xyz;
let _b = sqrt(((dot(m[0].xyz, m[0].xyz) + dot(m[1].xyz, m[1].xyz)) + dot(m[2].xyz, m[2].xyz)));
var radius = cull.radius;
if ((_b > 0.0)) {
radius = (radius * _b);
}
for (var p : i32 = 0; (p < 6); p = (p + 1)) {
let _c = cull.planes[p];
let d = (dot(_c.xyz, _e) + _c.w);
if ((d < -radius)) {
return;
}
}
let _f = atomicAdd(&drawArgs[1], 1u);
output[_f] = _a;
}

@compute @workgroup_size(64)
fn cullMatrices(@builtin(global_invocation_id) _c : vec3<u32>) {
let i = _c.x;
if ((i >= min(cull.instanceCount, arrayLength(&matrices)))) {
return;
}
let m = matrices[i];
let _d = m[3].xyz;
let _a = sqrt(((dot(m[0].xyz, m[0].xyz) + dot(m[1].xyz, m[1].xyz)) + dot(m[2].xyz, m[2].xyz)));
var radius = cull.radius;
if ((_a > 0.0)) {
radius = (radius * _a);
}
for (var p : i32 = 0; (p < 6); p = (p + 1)) {
let _b = cull.planes[p];
let d = (dot(_b.xyz, _d) + _b.w);
if ((d < -radius)) {
return;
}
}
let _e = atomicAdd(&drawArgs[1], 1u);
visibleMatrices[_e] = m;
}
