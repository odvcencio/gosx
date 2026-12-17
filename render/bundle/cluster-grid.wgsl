struct GridParams {
projection : vec4<f32>,
viewport : vec4<u32>,
control : vec4<u32>,
edges : array<vec4<f32>, 7>,
};

struct ClusterFrame {
view : mat4x4<f32>,
projection : mat4x4<f32>,
camera : vec3<f32>,
lightCount : u32,
};

struct PackedLight {
position : vec4<f32>,
direction : vec4<f32>,
color : vec4<f32>,
params : vec4<f32>,
other : array<vec4<f32>, 3>,
};

struct CullLight {
sphere : vec4<f32>,
cone : vec4<f32>,
depth : vec4<f32>,
screen : vec4<f32>,
};

@group(0) @binding(0) var<uniform> grid : GridParams;
@group(0) @binding(1) var<storage, read> lights : array<PackedLight>;
@group(0) @binding(2) var<storage, read_write> prepared : array<CullLight>;
@group(0) @binding(3) var<storage, read_write> lists : array<u32>;
@group(0) @binding(4) var<uniform> frame : ClusterFrame;

@compute @workgroup_size(64)
fn prepareLights(@builtin(global_invocation_id) _x : vec3<u32>) {
let id = _x.x;
if ((id >= frame.lightCount)) {
return;
}
if (((id % 2u) == 0u)) {
if (((id / 2u) < 128u)) {
var _s = 0u;
if (((id + 1u) < frame.lightCount)) {
_s = (id + 1u);
}
lists[((8u + grid.control.z) + (id / 2u))] = (id + (_s * 65536u));
}
}
let _j = lights[id];
let _d = _j.color.w;
let position = _j.position.xyz;
let _m = _j.position.w;
prepared[id].sphere = vec4<f32>(0.0);
if ((_m != 2.0)) {
if ((_m != 3.0)) {
return;
}
}
if (!(_d > 0.0)) {
return;
}
if (!(_d < 1000000000000000000.0)) {
return;
}
if (!(dot(position, position) < 1000000000000000000000000000000000000.0)) {
return;
}
let p = (frame.view * vec4<f32>(position, 1.0));
if (!(dot(p.xyz, p.xyz) < 1000000000000000000000000000000000000.0)) {
return;
}
let _l = (0.00002 * ((1.0 + _d) + dot((abs(position) + abs(p.xyz)), vec3<f32>(1.0))));
let _e = (_d + _l);
prepared[id].sphere = vec4<f32>(p.x, p.y, -p.z, (_e * _e));
var _f = vec3<f32>(_e);
var _g = vec3<f32>(_e);
var cone = vec4<f32>(0.0);
var _n = 0.0;
let _o = _j.direction.xyz;
let _t = dot(_o, _o);
let _p = _j.params.w;
var _k = (_m == 3.0);
if (!(_p > 0.0)) {
_k = false;
}
if (!(_p < 1.5707963)) {
_k = false;
}
if (!(_t > 0.00000001)) {
_k = false;
}
if (!(_t < 100000000.0)) {
_k = false;
}
if (_k) {
let _a = (cos(_p) - 0.0012);
if ((_a > 0.0)) {
let a = (frame.view * vec4<f32>(_o, 0.0));
let _b = normalize(vec3<f32>(a.x, a.y, -a.z));
_n = sqrt(max(0.0, (1.0 - (_a * _a))));
cone = vec4<f32>(_b, (_a * _a));
let _u = (_n * sqrt(max(vec3<f32>(0.0), (vec3<f32>(1.0) - (_b * _b)))));
_g = max(vec3<f32>(0.0), ((_b * _a) + _u));
_f = max(vec3<f32>(0.0), ((-_b * _a) + _u));
for (var _c : u32 = 0u; (_c < 3u); _c = (_c + 1u)) {
if ((_b[_c] >= _a)) {
_g[_c] = 1.0;
}
if ((-_b[_c] >= _a)) {
_f[_c] = 1.0;
}
}
_g = min(vec3<f32>(_e), ((_g * _d) + vec3<f32>(_l)));
_f = min(vec3<f32>(_e), ((_f * _d) + vec3<f32>(_l)));
}
}
let _v = (-p.z - _f.z);
let _w = (-p.z + _g.z);
prepared[id].cone = cone;
prepared[id].depth = vec4<f32>(_v, _w, _n, _l);
let lo = ((p.xy - _f.xy) * grid.projection.xy);
let hi = ((p.xy + _g.xy) * grid.projection.xy);
var _h = vec2<f32>(-2.0);
var _i = vec2<f32>(2.0);
if ((grid.control.y != 0u)) {
_h = (lo - grid.projection.zw);
_i = (hi - grid.projection.zw);
} else {
let _q = max(grid.edges[0][0], _v);
let _r = min(grid.edges[6][0], _w);
if ((_r >= _q)) {
_h = (min((lo / _q), (lo / _r)) - grid.projection.zw);
_i = (max((hi / _q), (hi / _r)) - grid.projection.zw);
}
}
_h = (_h - (0.00002 * (vec2<f32>(1.0) + abs(_h))));
_i = (_i + (0.00002 * (vec2<f32>(1.0) + abs(_i))));
prepared[id].screen = vec4<f32>(_h, _i);
}

@compute @workgroup_size(32)
fn buildGrid(@builtin(global_invocation_id) _ab : vec3<u32>) {
let _d = _ab.x;
if ((_d >= grid.control.z)) {
return;
}
let _s = grid.control.w;
let _g = (2u * _s);
let _t = (8u + grid.control.z);
let _h = ((_t + 128u) + (_d * _s));
let _i = grid.viewport.w;
let _ac = (_i * grid.control.x);
let _j = (_d / _ac);
let _u = ((_d / _i) % grid.control.x);
let _v = (_d % _i);
let _e = grid.viewport.z;
let _w = (_j + 1u);
let _x = grid.edges[(_j / 4u)][(_j % 4u)];
let _y = grid.edges[(_w / 4u)][(_w % 4u)];
let z0 = max(0.0, (_x - (0.0001 * (1.0 + _x))));
let z1 = (_y + (0.0001 * (1.0 + _y)));
let _ad = (f32((_v * _e)) - 2.0);
let _ae = (f32(min(((_v + 1u) * _e), grid.viewport.x)) + 2.0);
let _af = (f32((_u * _e)) - 2.0);
let _ag = (f32(min(((_u + 1u) * _e), grid.viewport.y)) + 2.0);
let _k = vec2<f32>((((2.0 * _ad) / f32(grid.viewport.x)) - 1.0), (1.0 - ((2.0 * _ag) / f32(grid.viewport.y))));
let _l = vec2<f32>((((2.0 * _ae) / f32(grid.viewport.x)) - 1.0), (1.0 - ((2.0 * _af) / f32(grid.viewport.y))));
let _m = ((_k + grid.projection.zw) / grid.projection.xy);
let _n = ((_l + grid.projection.zw) / grid.projection.xy);
var lo = _m;
var hi = _n;
if ((grid.control.y == 0u)) {
lo = min((_m * z0), (_m * z1));
hi = max((_n * z0), (_n * z1));
}
let _o = ((vec3<f32>(hi, z1) - vec3<f32>(lo, z0)) * 0.5);
let _ah = (vec3<f32>(lo, z0) + _o);
let _ai = length(_o);
var _c = 0u;
var _p = 0u;
for (var id : u32 = 0u; (id < frame.lightCount); id = (id + 1u)) {
let _a = prepared[id];
var _b = true;
if ((_a.sphere.w > 0.0)) {
if ((z1 < _a.depth.x)) {
_b = false;
}
if ((z0 > _a.depth.y)) {
_b = false;
}
if ((_l.x < _a.screen.x)) {
_b = false;
}
if ((_l.y < _a.screen.y)) {
_b = false;
}
if ((_k.x > _a.screen.z)) {
_b = false;
}
if ((_k.y > _a.screen.w)) {
_b = false;
}
if (_b) {
let _f = (_ah - _a.sphere.xyz);
let _z = max((abs(_f) - _o), vec3<f32>(0.0));
if ((dot(_z, _z) > _a.sphere.w)) {
_b = false;
}
if (_b) {
if ((_a.cone.w > 0.0)) {
let _q = dot(_f, _a.cone.xyz);
let _r = ((_ai + _a.depth.w) + (_a.depth.z * _q));
let _aj = max(0.0, (dot(_f, _f) - (_q * _q)));
if ((_r < 0.0)) {
_b = false;
}
if (((_a.cone.w * _aj) > (_r * _r))) {
_b = false;
}
}
}
}
}
if (_b) {
if ((_c < _g)) {
if (((_c % 2u) == 0u)) {
_p = id;
} else {
lists[(_h + (_c / 2u))] = (_p + (id * 65536u));
}
}
_c = (_c + 1u);
}
}
if ((_c < _g)) {
if (((_c % 2u) == 1u)) {
lists[(_h + (_c / 2u))] = _p;
}
}
var _aa = _h;
if ((_c > _g)) {
_aa = _t;
_c = frame.lightCount;
}
lists[(8u + _d)] = ((2u * _aa) + (_c * 1048576u));
}
