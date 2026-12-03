@group(0) @binding(0) var _sceneColorTex  : texture_2d<f32>;
@group(0) @binding(1) var _sceneColorSamp : sampler;
@group(0) @binding(2) var _sceneDepthTex  : texture_depth_2d;
@group(0) @binding(3) var _sceneDepthSamp : sampler;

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
let _ap = textureSample(_sceneColorTex, _sceneColorSamp, in.v_uv);
let _h = 0.0;
let _ax = vec3<f32>(_h, _h, _h);
let _ay = select(_ax, textureSample(bloom, bloomSampler, in.v_uv).rgb, (u.bloomParams.y != 0.0));
let _aq = ((_ap.rgb + (_ay * u.bloomParams.y)) * u.presentParams.y);
let _i = 0.0;
let _az = vec3<f32>(_i, _i, _i);
let _ba = select(_aq, max(_aq, _az), (u.displayParams.y > 0.0));
let _j = i32(u.presentParams.x);
let _a = _ba;
let _e = _j;
let _bb = u.presentParams.z;
let _bc = u.displayParams.x;
let _k = 0.0;
let _bd = vec3<f32>(_k, _k, _k);
let _l = 0.004;
let _be = vec3<f32>(_l, _l, _l);
let _f = max(_bd, (_a - _be));
let _m = 0.5;
let _bf = vec3<f32>(_m, _m, _m);
let _n = 1.7;
let _bg = vec3<f32>(_n, _n, _n);
let _o = 0.06;
let _bh = vec3<f32>(_o, _o, _o);
let _p = 0.0;
let _bi = vec3<f32>(_p, _p, _p);
let _q = 1.0;
let _bj = vec3<f32>(_q, _q, _q);
let _bk = clamp(((_f * ((6.2 * _f) + _bf)) / ((_f * ((6.2 * _f) + _bg)) + _bh)), _bi, _bj);
let _r = 0.0;
let _bl = vec3<f32>(_r, _r, _r);
let _s = 1.0;
let _bm = vec3<f32>(_s, _s, _s);
let _bn = clamp(((_a * ((2.51 * _a) + 0.03)) / ((_a * ((2.43 * _a) + 0.59)) + 0.14)), _bl, _bm);
let _b = _a;
let _g = max(_bb, 0.01);
let _bo = vec3<f32>(select(0.0, _b.r, (_b.r == _b.r)), select(0.0, _b.g, (_b.g == _b.g)), select(0.0, _b.b, (_b.b == _b.b)));
let _t = 0.0;
let _bp = vec3<f32>(_t, _t, _t);
let _u = 1024.0;
let _bq = vec3<f32>(_u, _u, _u);
let _c = clamp(_bo, _bp, _bq);
let _ar = ((0.78 * 0.4) / _g);
let _as = (0.22 + _ar);
let _at = (0.22 + (_g * _ar));
let _v = 1.0;
let _br = vec3<f32>(_v, _v, _v);
let _w = 0.0;
let _bs = vec3<f32>(_w, _w, _w);
let _x = 0.22;
let _bt = vec3<f32>(_x, _x, _x);
let _au = (_br - smoothstep(_bs, _bt, _c));
let _y = _as;
let _bu = vec3<f32>(_y, _y, _y);
let _av = step(_bu, _c);
let _z = 1.0;
let _bv = vec3<f32>(_z, _z, _z);
let _bw = ((_bv - _au) - _av);
let _aa = 1.33;
let _bx = vec3<f32>(_aa, _aa, _aa);
let _by = (0.22 * pow((_c / 0.22), _bx));
let _ab = 1.0;
let _bz = vec3<f32>(_ab, _ab, _ab);
let _ac = _as;
let _ca = vec3<f32>(_ac, _ac, _ac);
let _cb = (_bz - ((1.0 - _at) * exp((((-_g) / (1.0 - _at)) * (_c - _ca)))));
let _ad = 0.22;
let _cc = vec3<f32>(_ad, _ad, _ad);
let _ae = 0.22;
let _cd = vec3<f32>(_ae, _ae, _ae);
let _af = 0.0;
let _ce = vec3<f32>(_af, _af, _af);
let _ag = 1.0;
let _cf = vec3<f32>(_ag, _ag, _ag);
let _cg = clamp((((_by * _au) + ((_cc + (_g * (_c - _cd))) * _bw)) + (_cb * _av)), _ce, _cf);
let _ch = _cg;
let _ci = 0i;
let _ah = 0.0;
let _cj = vec3<f32>(_ah, _ah, _ah);
let _ai = 1.0;
let _ck = vec3<f32>(_ai, _ai, _ai);
let _cl = 2i;
let _aj = 1.0;
let _cm = vec3<f32>(_aj, _aj, _aj);
let _cn = 3i;
let _co = 5i;
let _cp = select(select(select(select(_bn, _ch, ((_e == _co) && (_bc > 0.0))), _bk, (_e == _cn)), (_a / (_a + _cm)), (_e == _cl)), clamp(_a, _cj, _ck), (_e == _ci));
let _aw = _cp;
let _cq = 3i;
let _cr = _aw;
let _ak = 0.0;
let _cs = vec3<f32>(_ak, _ak, _ak);
let _d = max(_cr, _cs);
let _al = (1.0 / 2.4);
let _ct = vec3<f32>(_al, _al, _al);
let _am = ((1.055 * pow(_d, _ct)) - 0.055);
let _an = (_d * 12.92);
let _cu = vec3<f32>(select(_am.r, _an.r, (_d.r <= 0.0031308)), select(_am.g, _an.g, (_d.g <= 0.0031308)), select(_am.b, _an.b, (_d.b <= 0.0031308)));
let _cv = select(_aw, _cu, ((u.displayParams.x > 0.0) && (_j != _cq)));
let px = floor((in.v_uv * vec2<f32>(textureDimensions(_sceneColorTex, 0))));
let _cw = ((fract((52.9829189 * fract(dot(px, vec2<f32>(0.06711056, 0.00583715))))) - 0.5) / 255.0);
let _cx = 5i;
let _cy = select(0.0, _cw, ((u.displayParams.x > 0.0) && (_j == _cx)));
let _cz = select(_ap.a, 1.0, (u.displayParams.z > 0.0));
let _ao = _cy;
let _da = vec3<f32>(_ao, _ao, _ao);
return vec4<f32>((_cv + _da), _cz);
}
