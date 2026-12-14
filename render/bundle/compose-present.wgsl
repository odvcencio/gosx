@group(0) @binding(0) var _sceneColorTex  : texture_2d<f32>;
@group(0) @binding(1) var _sceneColorSamp : sampler;

struct UserUniforms {
bloomParams : vec4<f32>,
presentParams : vec4<f32>,
displayParams : vec4<f32>,
};
@group(0) @binding(4) var<uniform> u : UserUniforms;
@group(0) @binding(5) var bloom : texture_2d<f32>;
@group(0) @binding(6) var bloomSampler : sampler;

struct PostOutput {
@builtin(position) pos : vec4<f32>,
@location(0) v_uv      : vec2<f32>,
};

const _postPositions = array<vec2<f32>, 3>(
vec2<f32>(-1.0, -1.0),
vec2<f32>( 3.0, -1.0),
vec2<f32>(-1.0,  3.0),
);
const _postUVs = array<vec2<f32>, 3>(
vec2<f32>(0.0, 1.0),
vec2<f32>(2.0, 1.0),
vec2<f32>(0.0, -1.0),
);

@vertex fn vertexMain(@builtin(vertex_index) vi : u32) -> PostOutput {
var _a : PostOutput;
_a.pos  = vec4<f32>(_postPositions[vi], 0.0, 1.0);
_a.v_uv = _postUVs[vi];
return _a;
}

struct PostInput {
@location(0) v_uv : vec2<f32>,
};

@fragment fn fragmentMain(in : PostInput) -> @location(0) vec4<f32> {
let _aq = textureSample(_sceneColorTex, _sceneColorSamp, in.v_uv);
let _j = 0.0;
let _az = vec3<f32>(_j, _j, _j);
let _ba = select(_az, textureSample(bloom, bloomSampler, in.v_uv).rgb, (u.bloomParams.y != 0.0));
let _ar = ((_aq.rgb + (_ba * u.bloomParams.y)) * u.presentParams.y);
let _k = 0.0;
let _bb = vec3<f32>(_k, _k, _k);
let _b = select(_ar, max(_ar, _bb), (u.displayParams.y > 0.0));
let _d = i32(u.presentParams.x);
var _c : vec3<f32> = _b;
let _bc = 0i;
if ((_d == _bc)) {
let _l = 0.0;
let _bd = vec3<f32>(_l, _l, _l);
let _m = 1.0;
let _be = vec3<f32>(_m, _m, _m);
_c = clamp(_b, _bd, _be);
} else {
let _bf = 2i;
if ((_d == _bf)) {
let _n = 1.0;
let _bg = vec3<f32>(_n, _n, _n);
_c = (_b / (_b + _bg));
} else {
let _bh = 3i;
if ((_d == _bh)) {
let _bi = _b;
let _o = 0.0;
let _bj = vec3<f32>(_o, _o, _o);
let _p = 0.004;
let _bk = vec3<f32>(_p, _p, _p);
let _g = max(_bj, (_bi - _bk));
let _q = 0.5;
let _bl = vec3<f32>(_q, _q, _q);
let _r = 1.7;
let _bm = vec3<f32>(_r, _r, _r);
let _s = 0.06;
let _bn = vec3<f32>(_s, _s, _s);
let _t = 0.0;
let _bo = vec3<f32>(_t, _t, _t);
let _u = 1.0;
let _bp = vec3<f32>(_u, _u, _u);
let _bq = clamp(((_g * ((6.2 * _g) + _bl)) / ((_g * ((6.2 * _g) + _bm)) + _bn)), _bo, _bp);
_c = _bq;
} else {
let _br = 5i;
if (((_d == _br) && (u.displayParams.x > 0.0))) {
let _a = _b;
let _h = max(u.presentParams.z, 0.01);
let _bs = vec3<f32>(select(0.0, _a.r, (_a.r == _a.r)), select(0.0, _a.g, (_a.g == _a.g)), select(0.0, _a.b, (_a.b == _a.b)));
let _v = 0.0;
let _bt = vec3<f32>(_v, _v, _v);
let _w = 1024.0;
let _bu = vec3<f32>(_w, _w, _w);
let _e = clamp(_bs, _bt, _bu);
let _as = ((0.78 * 0.4) / _h);
let _at = (0.22 + _as);
let _au = (0.22 + (_h * _as));
let _x = 1.0;
let _bv = vec3<f32>(_x, _x, _x);
let _y = 0.0;
let _bw = vec3<f32>(_y, _y, _y);
let _z = 0.22;
let _bx = vec3<f32>(_z, _z, _z);
let _av = (_bv - smoothstep(_bw, _bx, _e));
let _aa = _at;
let _by = vec3<f32>(_aa, _aa, _aa);
let _aw = step(_by, _e);
let _ab = 1.0;
let _bz = vec3<f32>(_ab, _ab, _ab);
let _ca = ((_bz - _av) - _aw);
let _ac = 1.33;
let _cb = vec3<f32>(_ac, _ac, _ac);
let _cc = (0.22 * pow((_e / 0.22), _cb));
let _ad = 1.0;
let _cd = vec3<f32>(_ad, _ad, _ad);
let _ae = _at;
let _ce = vec3<f32>(_ae, _ae, _ae);
let _cf = (_cd - ((1.0 - _au) * exp((((-_h) / (1.0 - _au)) * (_e - _ce)))));
let _af = 0.22;
let _cg = vec3<f32>(_af, _af, _af);
let _ag = 0.22;
let _ch = vec3<f32>(_ag, _ag, _ag);
let _ah = 0.0;
let _ci = vec3<f32>(_ah, _ah, _ah);
let _ai = 1.0;
let _cj = vec3<f32>(_ai, _ai, _ai);
let _ck = clamp((((_cc * _av) + ((_cg + (_h * (_e - _ch))) * _ca)) + (_cf * _aw)), _ci, _cj);
_c = _ck;
} else {
let _i = _b;
let _aj = 0.0;
let _cl = vec3<f32>(_aj, _aj, _aj);
let _ak = 1.0;
let _cm = vec3<f32>(_ak, _ak, _ak);
let _cn = clamp(((_i * ((2.51 * _i) + 0.03)) / ((_i * ((2.43 * _i) + 0.59)) + 0.14)), _cl, _cm);
_c = _cn;
}
}
}
}
var _ax : vec3<f32> = _c;
let _co = 3i;
if (((u.displayParams.x > 0.0) && (_d != _co))) {
let _cp = _c;
let _al = 0.0;
let _cq = vec3<f32>(_al, _al, _al);
let _f = max(_cp, _cq);
let _am = (1.0 / 2.4);
let _cr = vec3<f32>(_am, _am, _am);
let _an = ((1.055 * pow(_f, _cr)) - 0.055);
let _ao = (_f * 12.92);
let _cs = vec3<f32>(select(_an.r, _ao.r, (_f.r <= 0.0031308)), select(_an.g, _ao.g, (_f.g <= 0.0031308)), select(_an.b, _ao.b, (_f.b <= 0.0031308)));
_ax = _cs;
}
var _ay : f32 = 0.0;
let _ct = 5i;
if (((u.displayParams.x > 0.0) && (_d == _ct))) {
let px = floor((in.v_uv * vec2<f32>(textureDimensions(_sceneColorTex, 0))));
_ay = ((fract((52.9829189 * fract(dot(px, vec2<f32>(0.06711056, 0.00583715))))) - 0.5) / 255.0);
}
let _cu = select(_aq.a, 1.0, (u.displayParams.z > 0.0));
let _ap = _ay;
let _cv = vec3<f32>(_ap, _ap, _ap);
return vec4<f32>((_ax + _cv), _cu);
}
