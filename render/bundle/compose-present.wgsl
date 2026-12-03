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
let _ao = textureSample(_sceneColorTex, _sceneColorSamp, in.v_uv);
let _aw = textureSample(bloom, bloomSampler, in.v_uv).rgb;
let _ap = ((_ao.rgb + (_aw * u.bloomParams.y)) * u.presentParams.y);
let _h = 0.0;
let _ax = vec3<f32>(_h, _h, _h);
let _ay = select(_ap, max(_ap, _ax), (u.displayParams.y > 0.0));
let _i = i32(u.presentParams.x);
let _a = _ay;
let _e = _i;
let _az = u.presentParams.z;
let _ba = u.displayParams.x;
let _j = 0.0;
let _bb = vec3<f32>(_j, _j, _j);
let _k = 0.004;
let _bc = vec3<f32>(_k, _k, _k);
let _f = max(_bb, (_a - _bc));
let _l = 0.5;
let _bd = vec3<f32>(_l, _l, _l);
let _m = 1.7;
let _be = vec3<f32>(_m, _m, _m);
let _n = 0.06;
let _bf = vec3<f32>(_n, _n, _n);
let _o = 0.0;
let _bg = vec3<f32>(_o, _o, _o);
let _p = 1.0;
let _bh = vec3<f32>(_p, _p, _p);
let _bi = clamp(((_f * ((6.2 * _f) + _bd)) / ((_f * ((6.2 * _f) + _be)) + _bf)), _bg, _bh);
let _q = 0.0;
let _bj = vec3<f32>(_q, _q, _q);
let _r = 1.0;
let _bk = vec3<f32>(_r, _r, _r);
let _bl = clamp(((_a * ((2.51 * _a) + 0.03)) / ((_a * ((2.43 * _a) + 0.59)) + 0.14)), _bj, _bk);
let _b = _a;
let _g = max(_az, 0.01);
let _bm = vec3<f32>(select(0.0, _b.r, (_b.r == _b.r)), select(0.0, _b.g, (_b.g == _b.g)), select(0.0, _b.b, (_b.b == _b.b)));
let _s = 0.0;
let _bn = vec3<f32>(_s, _s, _s);
let _t = 1024.0;
let _bo = vec3<f32>(_t, _t, _t);
let _c = clamp(_bm, _bn, _bo);
let _aq = ((0.78 * 0.4) / _g);
let _ar = (0.22 + _aq);
let _as = (0.22 + (_g * _aq));
let _u = 1.0;
let _bp = vec3<f32>(_u, _u, _u);
let _v = 0.0;
let _bq = vec3<f32>(_v, _v, _v);
let _w = 0.22;
let _br = vec3<f32>(_w, _w, _w);
let _at = (_bp - smoothstep(_bq, _br, _c));
let _x = _ar;
let _bs = vec3<f32>(_x, _x, _x);
let _au = step(_bs, _c);
let _y = 1.0;
let _bt = vec3<f32>(_y, _y, _y);
let _bu = ((_bt - _at) - _au);
let _z = 1.33;
let _bv = vec3<f32>(_z, _z, _z);
let _bw = (0.22 * pow((_c / 0.22), _bv));
let _aa = 1.0;
let _bx = vec3<f32>(_aa, _aa, _aa);
let _ab = _ar;
let _by = vec3<f32>(_ab, _ab, _ab);
let _bz = (_bx - ((1.0 - _as) * exp((((-_g) / (1.0 - _as)) * (_c - _by)))));
let _ac = 0.22;
let _ca = vec3<f32>(_ac, _ac, _ac);
let _ad = 0.22;
let _cb = vec3<f32>(_ad, _ad, _ad);
let _ae = 0.0;
let _cc = vec3<f32>(_ae, _ae, _ae);
let _af = 1.0;
let _cd = vec3<f32>(_af, _af, _af);
let _ce = clamp((((_bw * _at) + ((_ca + (_g * (_c - _cb))) * _bu)) + (_bz * _au)), _cc, _cd);
let _cf = _ce;
let _cg = 0i;
let _ag = 0.0;
let _ch = vec3<f32>(_ag, _ag, _ag);
let _ah = 1.0;
let _ci = vec3<f32>(_ah, _ah, _ah);
let _cj = 2i;
let _ai = 1.0;
let _ck = vec3<f32>(_ai, _ai, _ai);
let _cl = 3i;
let _cm = 5i;
let _cn = select(select(select(select(_bl, _cf, ((_e == _cm) && (_ba > 0.0))), _bi, (_e == _cl)), (_a / (_a + _ck)), (_e == _cj)), clamp(_a, _ch, _ci), (_e == _cg));
let _av = _cn;
let _co = 3i;
let _cp = _av;
let _aj = 0.0;
let _cq = vec3<f32>(_aj, _aj, _aj);
let _d = max(_cp, _cq);
let _ak = (1.0 / 2.4);
let _cr = vec3<f32>(_ak, _ak, _ak);
let _al = ((1.055 * pow(_d, _cr)) - 0.055);
let _am = (_d * 12.92);
let _cs = vec3<f32>(select(_al.r, _am.r, (_d.r <= 0.0031308)), select(_al.g, _am.g, (_d.g <= 0.0031308)), select(_al.b, _am.b, (_d.b <= 0.0031308)));
let _ct = select(_av, _cs, ((u.displayParams.x > 0.0) && (_i != _co)));
let px = floor((in.v_uv * vec2<f32>(textureDimensions(_sceneColorTex, 0))));
let _cu = ((fract((52.9829189 * fract(dot(px, vec2<f32>(0.06711056, 0.00583715))))) - 0.5) / 255.0);
let _cv = 5i;
let _cw = select(0.0, _cu, ((u.displayParams.x > 0.0) && (_i == _cv)));
let _cx = select(_ao.a, 1.0, (u.displayParams.z > 0.0));
let _an = _cw;
let _cy = vec3<f32>(_an, _an, _an);
return vec4<f32>((_ct + _cy), _cx);
}
