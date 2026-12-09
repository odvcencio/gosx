// WebGPU temporal anti-aliasing with motion vectors.
//
// The resolve runs on the linear HDR scene color before the post chain, then copies its result back into the scene target, so tone mapping,
// bloom and the rest of the chain see the anti-aliased image. While no history exists (the first frame, or after a reset) the "taa" effect
// stays in the chain and the post processor draws its FXAA fallback.
//
// Motion: static geometry reprojects through the scene depth and the previous unjittered view-projection. Moving retained meshes and skinned
// meshes render a velocity pass (rgba16float: rg = unjittered UV offset, b = current clip w, a = negative previous clip w);
// the resolve uses a mover's offset only where that mover is the visible surface. Blended compute particles write a = 2 into the same target
// (a reactive mask), and pixels near an ocean or pool surface count as water; both keep less history, because their surfaces move without depth.
// A spare scene depth target keeps last frame's depth paired with its history color. The resolve rejects history whose projected surface
// disagrees with that depth, including the background a mover just uncovered.
// At moving edges it can borrow a same-surface neighbor's velocity to recover a depth-matched history sample at reduced weight.
// Each color history slot has a confidence attachment. Verified history builds trust, dilated history loses trust, and a rejected
// sample starts with zero confidence. Upscaling also stores the position and depth of an observed thin foreground sample. This lets
// slow camera motion carry its coverage through a missed raster sample while keeping the background's separate reprojection.
// Temporal upsampling keeps scene color, depth and velocity at render resolution. History and confidence live on the unjittered output grid.
//
// Motion blur ("motionBlur" in the chain) shares the velocity pass: with no "taa" effect only that pass runs, with no jitter, history or
// resolve, and velocityView() hands the mover velocities to the blur.
//
// History resets on resize, sample-count or post-chain change, a projection change, a camera cut (more than 2 units or 60 degrees in one
// frame), a gap over 250 ms, and renderer replacement (a new renderer owns new history).

const WGSL_TAA_VELOCITY = `struct MoverUniforms { current: mat4x4f, previous: mat4x4f, jitter: vec4f };
@group(0) @binding(0) var<uniform> mover: MoverUniforms;
struct VelocityOut { @builtin(position) clip: vec4f, @location(0) current: vec4f, @location(1) previous: vec4f };
@vertex fn vertexMain(@location(0) position: vec3f, @location(1) previousPosition: vec3f) -> VelocityOut {
var out: VelocityOut; out.current = mover.current * vec4f(position, 1.0);
out.clip = out.current + vec4f(mover.jitter.xy * out.current.w, 0.0, 0.0); out.previous = mover.previous * vec4f(previousPosition, 1.0); return out; }
fn uvOf(clip: vec4f) -> vec2f { let n = clip.xy / clip.w; return vec2f(n.x * 0.5 + 0.5, 0.5 - n.y * 0.5); }
@fragment fn fragmentMain(in: VelocityOut) -> @location(0) vec4f {
if (in.previous.w <= 0.0) { return vec4f(0.0, 0.0, in.current.w, -0.0001); }
return vec4f(uvOf(in.previous) - uvOf(in.current), in.current.w, -min(in.previous.w, 65504.0)); }`;

// An instanced mesh's velocity: the camera's current and previous view-projection with each instance's current and previous matrix, four
// vec4 attributes each. Instance steps are per instance; slots 1 to 4 are this frame's matrices, 5 to 8 last frame's.
const WGSL_TAA_VELOCITY_INSTANCED = `
struct MoverUniforms { current: mat4x4f, previous: mat4x4f, jitter: vec4f };
@group(0) @binding(0) var<uniform> mover: MoverUniforms;
struct VelocityOut { @builtin(position) clip: vec4f, @location(0) current: vec4f, @location(1) previous: vec4f };
@vertex fn vertexMain(@location(0) position: vec3f,
    @location(1) c0: vec4f, @location(2) c1: vec4f, @location(3) c2: vec4f, @location(4) c3: vec4f,
    @location(5) p0: vec4f, @location(6) p1: vec4f, @location(7) p2: vec4f, @location(8) p3: vec4f) -> VelocityOut {
    var out: VelocityOut;
    out.clip = mover.current * (mat4x4f(c0, c1, c2, c3) * vec4f(position, 1.0));
    out.current = out.clip;
    out.clip += vec4f(mover.jitter.xy * out.current.w, 0.0, 0.0);
    out.previous = mover.previous * (mat4x4f(p0, p1, p2, p3) * vec4f(position, 1.0));
    return out;
}
fn uvOf(clip: vec4f) -> vec2f { let n = clip.xy / clip.w; return vec2f(n.x * 0.5 + 0.5, 0.5 - n.y * 0.5); }
@fragment fn fragmentMain(in: VelocityOut) -> @location(0) vec4f {
    if (in.previous.w <= 0.0) { return vec4f(0.0, 0.0, in.current.w, -0.0001); }
    return vec4f(uvOf(in.previous) - uvOf(in.current), in.current.w, -min(in.previous.w, 65504.0));
}`;
// A blended instanced mover marks its pixels reactive (a = 2), where the scene depth shows it: an occluded mover discards, as a particle does.
const WGSL_TAA_INSTANCED_MASK = `
struct MoverUniforms { current: mat4x4f, previous: mat4x4f, jitter: vec4f };
@group(0) @binding(0) var<uniform> mover: MoverUniforms;
@group(1) @binding(0) var sceneDepth: DEPTH_TYPE;
@vertex fn vertexMain(@location(0) position: vec3f, @location(1) c0: vec4f, @location(2) c1: vec4f, @location(3) c2: vec4f, @location(4) c3: vec4f) -> @builtin(position) vec4f {
    return mover.current * (mat4x4f(c0, c1, c2, c3) * vec4f(position, 1.0));
}
@fragment fn fragmentMain(@builtin(position) fragCoord: vec4f) -> @location(0) vec4f {
    if (fragCoord.z > textureLoad(sceneDepth, vec2i(fragCoord.xy), 0)) { discard; }
    return vec4f(0.0, 0.0, 0.0, 2.0);
}`;

function wgpuTAAResolveWGSL(multisampled: boolean, upscale: boolean): string {
  return `
const TAA_UPSCALE = ${upscale ? "true" : "false"};
struct TAAParams { inverseViewProjection: mat4x4f, viewProjection: mat4x4f, previousViewProjection: mat4x4f, settings: vec4f, jitter: vec4f, ocean: vec4f, pools: array<vec4f, 4>, depthProjection: vec4f, previousToCurrentClip: mat4x4f, };
@group(0) @binding(0) var currentTex: texture_2d<f32>;
@group(0) @binding(1) var historyTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: ${multisampled ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
@group(0) @binding(3) var velocityTex: texture_2d<f32>;
@group(0) @binding(4) var linearSamp: sampler;
@group(0) @binding(5) var<uniform> taa: TAAParams;
@group(0) @binding(6) var previousDepthTex: ${multisampled ? "texture_depth_multisampled_2d" : "texture_depth_2d"};
@group(0) @binding(7) var previousConfidenceTex: texture_2d<f32>;
struct FullscreenOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };
struct ResolveOut { @location(0) color: vec4f, @location(1) confidence: vec4f };
struct CF { c: vec4f, m: bool, n: f32, f: f32, p: vec2i };
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> FullscreenOut {
let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
var out: FullscreenOut; out.position = vec4f(p[i], 0.0, 1.0); out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5); return out;
}
fn toYCoCg(c: vec3f) -> vec3f { return vec3f(dot(c, vec3f(0.25, 0.5, 0.25)), c.r * 0.5 - c.b * 0.5, -c.r * 0.25 + c.g * 0.5 - c.b * 0.25); }
fn fromYCoCg(c: vec3f) -> vec3f { return vec3f(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }
fn taaHist(p: vec2f) -> vec4f { return textureSampleLevel(historyTex, linearSamp, p, 0.0); }
fn curDepth(p: vec2i) -> f32 { return textureLoad(depthTex, p, 0); }
fn prevDepth(p: vec2i) -> f32 { return textureLoad(previousDepthTex, p, 0); }
fn clampPx(p: vec2i, s: vec2i) -> vec2i { return clamp(p, vec2i(0), s - vec2i(1)); }
fn reject(c: vec4f) -> ResolveOut { return ResolveOut(c, vec4f(0.0)); }
fn sHist(uv: vec2f, sz: vec2f) -> vec4f {
let px = uv * sz - 0.5; let bs = floor(px); let f = px - bs; let f2 = f * f;
let w0 = 0.5 * f * (-1.0 + f * (2.0 - f)); let w1 = 1.0 + f2 * (-2.5 + 1.5 * f); let w2 = f * (0.5 + f * (2.0 - 1.5 * f)); let w3 = 0.5 * f2 * (f - 1.0);
let md = w1 + w2; let lo = (bs - 0.5) / sz; let hi = (bs + 2.5) / sz; let ct = (bs + 0.5 + w2 / md) / sz;
let cw = md.x * md.y; let sd = vec4f(w0.x * md.y, w3.x * md.y, md.x * w0.y, md.x * w3.y);
let sm = taaHist(ct) * cw + taaHist(vec2f(lo.x, ct.y)) * sd.x + taaHist(vec2f(hi.x, ct.y)) * sd.y + taaHist(vec2f(ct.x, lo.y)) * sd.z + taaHist(vec2f(ct.x, hi.y)) * sd.w;
return sm / (cw + dot(sd, vec4f(1.0)));
}
fn waterAt(w: vec3f) -> bool {
if (taa.ocean.z > 0.5 && abs(w.y - taa.ocean.x) <= taa.ocean.y) { return true; }
for (var k = 0u; k < 4u; k = k + 1u) { let pl = taa.pools[k]; if (pl.w > 0.5 && abs(w.x) <= pl.x && abs(w.z) <= pl.y && abs(w.y) <= pl.z) { return true; } }
return false;
}
fn depthMatches(d: f32, ew: f32, tl: f32) -> bool {
let sc = ew * (d + taa.depthProjection.x);
return d < 1.0 && abs(taa.depthProjection.y - sc) <= tl * abs(sc);
}
fn inHist(uv: vec2f) -> bool { return all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0)); }
fn hPx(uv: vec2f, s: vec2i) -> vec2i { return min(vec2i(uv * vec2f(s)), s - vec2i(1)); }
fn sameDL(a: f32, b: f32, tl: f32) -> bool {
return select(b < 1.0 && abs(b - a) <= tl * abs(b + taa.depthProjection.x), b == 1.0, a == 1.0);
}
fn recCur(ps: vec2f, sz: vec2i, px: vec2i, dp: f32) -> CF {
let bs = vec2i(floor(ps)); let fr = fract(ps);
let fw = fr * fr; let nw = (1.0 - fr) * (1.0 - fr);
let rt = fw / (nw + fw); let lf = 1.0 - rt;
let tl = min(0.03, 2.0 * taa.depthProjection.z);
var cl = vec4f(0.0); var sm = 0.0; var mx = false; var nd = dp; var fd = dp; var np = px;
for (var y = 0; y < 2; y++) { for (var x = 0; x < 2; x++) {
let p = clampPx(bs + vec2i(x, y), sz);
let nb = curDepth(p);
if (nb < nd) { nd = nb; np = p; }
fd = max(fd, nb);
let cp = sameDL(dp, nb, tl);
mx = mx || !cp;
if (cp) { let w = select(lf.x, rt.x, x == 1) * select(lf.y, rt.y, y == 1); cl += textureLoad(currentTex, p, 0) * w; sm += w; }
} }
return CF(cl / max(sm, 1e-6), mx, nd, fd, np);
}
fn statFP(position: vec2f, size: vec2i, hasVelocity: bool) -> bool {
if (!hasVelocity) { return true; }
let base = vec2i(floor(position));
for (var y = 0; y < 2; y++) { for (var x = 0; x < 2; x++) { if (textureLoad(velocityTex, clampPx(base + vec2i(x, y), size), 0).a != 0.0) { return false; } } }
return true;
}
fn shrDL(p: vec2f, pp: vec2f, size: vec2i, depth: f32, pd: f32) -> bool {
let cb = vec2i(floor(p)); let pb = vec2i(floor(pp)); let tl = taa.depthProjection.z;
for (var y = 0; y < 2; y++) { for (var x = 0; x < 2; x++) {
let offset = vec2i(x, y);
if (sameDL(depth, prevDepth(clampPx(pb + offset, size)), tl)) { return true; }
if (sameDL(pd, curDepth(clampPx(cb + offset, size)), tl)) { return true; }
} }
return false;
}
fn pkC(cf: f32, cAg: u32) -> vec4f {
return vec4f(select(cf, (round(cf * 63.0) + f32(cAg << 6u)) / 255.0, TAA_UPSCALE), 0.0, 0.0, 0.0);
}
fn ukC(value: f32) -> f32 { return select(value, f32(u32(round(value * 255.0)) & 63u) / 63.0, TAA_UPSCALE); }
fn pCD(ndc: vec2f, depth: f32) -> vec3f {
let pv = taa.previousViewProjection * (taa.inverseViewProjection * vec4f(ndc, depth, 1.0));
if (pv.w <= 0.0) { return vec3f(-1.0); }
let clip = pv.xyz / pv.w;
return vec3f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5, select(clip.z, 1.0, depth == 1.0));
}
fn pFC(uv: vec2f, size: vec2i, depth: f32) -> bool {
if (!inHist(uv)) { return false; }
let base = vec2i(floor(uv * vec2f(size) - vec2f(0.5)));
for (var y = 0; y < 2; y++) { for (var x = 0; x < 2; x++) { if (sameDL(depth, prevDepth(clampPx(base + vec2i(x, y), size)), taa.depthProjection.z)) { return true; } } }
return false;
}
fn cMW(uv: vec2f, nearUV: vec2f, farUV: vec2f, oS: vec2f) -> f32 {
return (1.0 - smoothstep(0.9, 1.25, max(length((nearUV - uv) * oS), length((farUV - uv) * oS)))) * (1.0 - smoothstep(0.5, 0.75, length((nearUV - farUV) * oS)));
}
fn pCv(cf: f32, age: u32, depth: f32, offset: vec2f) -> vec4f {
let eye = taa.depthProjection.y / (depth + taa.depthProjection.x);
let code = 1u + u32(round((clamp(log2(eye), -16.0, 16.0) + 16.0) * (4094.0 / 32.0)));
let xy = vec2u(round((clamp(offset, vec2f(-1.0), vec2f(1.0)) * 0.5 + 0.5) * 63.0));
return unpack4x8unorm((u32(round(cf * 63.0)) | (age << 6u)) | (code << 8u) | (xy.x << 20u) | (xy.y << 26u));
}
fn oCv(fp: CF, sz: vec2i, uv: vec2f, oS: vec2f, cf: f32) -> vec4f {
let p = fp.p; let off = ((vec2f(p) + 0.5) / vec2f(sz) - taa.jitter.xy - uv) * oS;
if (dot(off, off) < 0.81) {
let tl = taa.depthProjection.z; let far = fp.f;
for (var ax = 0; ax < 2; ax++) {
let d = select(vec2i(1, 0), vec2i(0, 1), ax == 1);
if (all(p - d >= vec2i(0)) && all(p + d < sz) && sameDL(far, curDepth(p - d), tl) && sameDL(far, curDepth(p + d), tl)) { return pCv(cf, 2u, fp.n, off); }
}
}
return pkC(cf, 3u);
}
fn mCv(md: vec4f, hp: vec2i, uv: vec2f, hU: vec2f, dp: f32, eW: f32, mt: bool, sz: vec2i, oS: vec2f, cur: vec4f, hV: bool) -> ResolveOut {
let bt = pack4x8unorm(md); let cd = (bt >> 8u) & 4095u; let ag = (bt >> 6u) & 3u;
if (cd == 0u || ag == 0u) { return reject(cur); }
let oUV = (vec2f(hp) + 0.5 + vec2f(f32((bt >> 20u) & 63u), f32(bt >> 26u)) * (2.0 / 63.0) - 1.0) / oS;
let oDp = taa.depthProjection.y / exp2(f32(cd - 1u) * (32.0 / 4094.0) - 16.0) - taa.depthProjection.x;
let cl = taa.previousToCurrentClip * vec4f(oUV.x * 2.0 - 1.0, 1.0 - oUV.y * 2.0, oDp, 1.0);
if (cl.w <= 0.0) { return reject(cur); }
let ndc = cl.xyz / cl.w; let pUV = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
let off = (pUV - uv) * oS; let dst = length(off);
if (dst >= 0.9 || ndc.z < 0.0 || ndc.z >= dp || sameDL(dp, ndc.z, taa.depthProjection.z)) { return reject(cur); }
let st = cMW(uv, uv + (oUV - pUV), hU, oS);
if (st <= 0.0) { return reject(cur); }
let pSm = (pUV + taa.jitter.xy) * vec2f(sz); let sOff = fract(pSm) - 0.5;
let bD = select(taa.depthProjection.y / eW - taa.depthProjection.x, 1.0, dp == 1.0);
if (dot(sOff, sOff) <= 0.0225 || (!mt && !pFC(hU + taa.jitter.zw, sz, bD)) || !statFP(pSm - 0.5, sz, hV)) { return reject(cur); }
let wt = min(taa.settings.x, 0.55) * st * (1.0 - smoothstep(0.25, 0.9, dst));
return ResolveOut(mix(cur, textureLoad(historyTex, hp, 0), wt), pCv(ukC(md.r), ag - 1u, ndc.z, off));
}
fn sMC(p: vec2f, sz: vec2i) -> vec4f {
let f = fract(p); let l = max(vec2f(0.0), 0.75 - f); let r = max(vec2f(0.0), f - 0.25);
return textureSampleLevel(currentTex, linearSamp, (floor(p) + 0.5 + r * r / (l * l + r * r)) / vec2f(sz), 0.0);
}
fn dH(px: vec2i, sz: vec2i, bUV: vec2f, sW: f32, cM: vec2f, vM: bool) -> vec2f {
let offs = array<vec2i, 8>(vec2i(-1,0), vec2i(1,0), vec2i(0,-1), vec2i(0,1), vec2i(-1,-1), vec2i(1,-1), vec2i(-1,1), vec2i(1,1));
let tl = min(0.01, taa.depthProjection.z);
for (var i = 0u; i < 8u; i++) {
let off = offs[i]; let nb = px + off;
if (any(nb < vec2i(0)) || any(nb >= sz)) { continue; }
let v = textureLoad(velocityTex, nb, 0);
if (v.a >= 0.0 || abs(v.b - sW) > tl * sW || !depthMatches(curDepth(nb), v.b, tl)) { continue; }
let dl = (v.xy - cM) * vec2f(sz);
if (vM && dot(dl, dl) > 1.0) { continue; }
let uv = bUV + v.xy;
if (inHist(uv) && depthMatches(prevDepth(hPx(uv, sz)), -v.a, taa.depthProjection.z)) { return uv; }
let dUV = uv + vec2f(off) / vec2f(sz);
if (inHist(dUV) && depthMatches(prevDepth(hPx(dUV, sz)), -v.a, taa.depthProjection.z)) { return dUV; }
}
return vec2f(-1.0);
}
@fragment fn fragmentMain(in: FullscreenOut) -> ResolveOut {
let sz = vec2i(textureDimensions(currentTex));
let oSz = select(sz, vec2i(textureDimensions(historyTex)), TAA_UPSCALE);
let oPx = clampPx(vec2i(in.position.xy), oSz);
let uv = (vec2f(oPx) + vec2f(0.5)) / vec2f(oSz);
let rUV = uv + select(vec2f(0.0), taa.jitter.xy, TAA_UPSCALE);
let rPos = rUV * vec2f(sz) - vec2f(0.5);
let px = select(oPx, clampPx(vec2i(floor(rPos + vec2f(0.5))), sz), TAA_UPSCALE);
let dp = curDepth(px);
var fp: CF;
if (TAA_UPSCALE) { fp = recCur(rPos, sz, px, dp); }
else { fp = CF(textureLoad(currentTex, px, 0), false, dp, dp, px); }
let cur = fp.c;
if (taa.settings.z < 0.5) { return reject(cur); }
let wUV = uv - select(taa.jitter.xy, vec2f(0.0), TAA_UPSCALE);
let ndc = vec4f(wUV.x * 2.0 - 1.0, 1.0 - wUV.y * 2.0, dp, 1.0);
var wd = taa.inverseViewProjection * ndc; wd = wd / wd.w;
let pv = taa.previousViewProjection * vec4f(wd.xyz, 1.0);
if (pv.w <= 0.0) { return reject(cur); }
var hU = vec2f(pv.x / pv.w * 0.5 + 0.5, 0.5 - pv.y / pv.w * 0.5);
var eW = pv.w; var reactive = 0.0; var sW = 0.0; var cM = vec2f(0.0); var vM = false;
let fF = u32(taa.settings.w); let hV = (fF & 1u) != 0u;
if (hV) {
let v = textureLoad(velocityTex, px, 0); sW = (taa.viewProjection * vec4f(wd.xyz, 1.0)).w;
if (v.a < 0.0 && abs(v.b - sW) <= 0.02 * abs(sW) + 0.02) { hU = wUV + v.xy; eW = -v.a; cM = v.xy; vM = true; }
if (v.a > 1.5) { reactive = 1.0; }
}
if (dp < 0.99999 && waterAt(wd.xyz)) { reactive = max(reactive, 0.75); }
let pdUV = hU + taa.jitter.zw;
hU = select(pdUV, hU, TAA_UPSCALE);
if (!inHist(hU) || !inHist(pdUV)) { return reject(cur); }
var dil = false; var pTr = 0.0;
if (reactive == 0.0) {
let oDp = prevDepth(hPx(pdUV, sz));
let mtc = select(depthMatches(oDp, eW, taa.depthProjection.z), oDp == 1.0, dp == 1.0);
let hPx2 = hPx(hU, oSz);
let md = textureLoad(previousConfidenceTex, hPx2, 0);
pTr = md.r;
if (TAA_UPSCALE && (fF & 2u) != 0u && !vM) {
let tr = textureLoad(previousConfidenceTex, oPx, 0).r;
let ag = u32(round(tr * 255.0)) >> 6u;
if ((fp.m || ag > 0u) && statFP(rPos, sz, hV)) {
let pPos = pdUV * vec2f(sz) - vec2f(0.5);
let ret = ag > 0u && (mtc || shrDL(rPos, pPos, sz, dp, oDp));
if (fp.m || ret) {
let rm = select(ag - min(ag, 1u), 3u, fp.m);
let cv = textureSampleLevel(currentTex, linearSamp, rUV, 0.0);
let old = textureLoad(historyTex, oPx, 0);
let wt = select(0.0, taa.settings.x, ret);
let cf = min(select(0.0, ukC(tr), ret) + 0.25, 1.0);
return ResolveOut(mix(cv, old, wt), pkC(cf, rm));
}
}
}
if (TAA_UPSCALE && (fF & 2u) == 0u && !vM) {
let oS = vec2f(oSz); let cMo = (hU - uv) * oS;
let slw = dot(cMo, cMo) < 1.5625;
if (slw && fp.m && statFP(rPos, sz, hV)) {
let fr = pCD(ndc.xy, fp.n); let bk = pCD(ndc.xy, fp.f);
let st = cMW(uv, fr.xy, bk.xy, oS);
if (st > 0.0 && inHist(fr.xy)) {
let tr = textureLoad(previousConfidenceTex, hPx(fr.xy, oSz), 0).r;
let ag = u32(round(tr * 255.0)) >> 6u;
let bgR = sameDL(fp.f, dp, taa.depthProjection.z);
let ret = ag > 0u && (!bgR || mtc) && pFC(bk.xy + taa.jitter.zw, sz, bk.z);
let cv = sMC(rPos, sz);
if (!ret) { return ResolveOut(cv, oCv(fp, sz, uv, oS, 0.25)); }
let old = sHist(fr.xy, oS);
let wt = min(taa.settings.x, 0.65) * st;
let cf = min(ukC(tr) + 0.25, 1.0);
let cl = vec4f(max(old.rgb, vec3f(0.0)), clamp(old.a, 0.0, 1.0));
return ResolveOut(mix(cv, cl, wt), oCv(fp, sz, uv, oS, cf));
}
}
if (slw && !fp.m && md.r >= 0.25) {
let lk = mCv(md, hPx2, uv, hU, dp, eW, mtc, sz, oS, cur, hV);
if (lk.confidence.r > 0.0) { return lk; }
}
}
if (!mtc) {
if (taa.depthProjection.w < 0.5 || dp == 1.0) { return reject(cur); }
let dUV = dH(px, sz, wUV + taa.jitter.zw, sW, cM, vM);
if (dUV.x < 0.0) { return reject(cur); }
hU = select((vec2f(hPx(dUV, sz)) + vec2f(0.5)) / vec2f(sz), dUV - taa.jitter.zw, TAA_UPSCALE);
if (!inHist(hU)) { return reject(cur); }
pTr = textureLoad(previousConfidenceTex, hPx(hU, oSz), 0).r;
dil = true;
}
}
var low = vec4f(1e20); var high = vec4f(-1e20); var mean = vec4f(0.0); var square = vec4f(0.0);
for (var y = -1; y <= 1; y = y + 1) {
for (var x = -1; x <= 1; x = x + 1) {
let s = textureLoad(currentTex, clampPx(px + vec2i(x, y), sz), 0);
let c = vec4f(toYCoCg(s.rgb), s.a);
low = min(low, c); high = max(high, c); mean = mean + c / 9.0; square = square + c * c / 9.0;
}
}
let sigma = sqrt(max(vec4f(0.0), square - mean * mean));
low = max(low, mean - sigma * taa.settings.y); high = min(high, mean + sigma * taa.settings.y);
let hTx = hPx(hU, oSz);
var hSm: vec4f;
if (dil) { hSm = textureLoad(historyTex, hTx, 0); }
else if (reactive > 0.0) { hSm = taaHist(hU); }
else { hSm = sHist(hU, vec2f(oSz)); }
let hSig = vec4f(toYCoCg(hSm.rgb), hSm.a);
let bounded = clamp(hSig, low, high);
var cf = 0.0; var hTr = 1.0; var cSc = 8.0;
if (reactive == 0.0) {
let pCf = ukC(pTr);
let clipped = abs(hSig - bounded);
let lum = max(0.25, max(abs(hSig.x), abs(bounded.x)));
let cCh = max(clipped.x, max(clipped.y, clipped.z)) / lum;
let agr = 1.0 - smoothstep(0.08, 0.32, max(cCh, clipped.a));
let trust = pCf * agr;
cf = agr * select(min(pCf + 0.25, 1.0), pCf * 0.75, dil);
hTr = mix(0.35, 1.0, pCf) * agr;
cSc = mix(8.0, 4.0, select(0.0, trust, vM || dil));
}
let motion = length((hU - uv) * vec2f(oSz));
let change = abs(bounded.x - toYCoCg(cur.rgb).x);
var weight = taa.settings.x * hTr * exp(-motion * 0.05) / (1.0 + change * cSc) * (1.0 - reactive * 0.85) * select(1.0, 0.5, dil);
if (TAA_UPSCALE && reactive == 0.0 && !dil) {
let offset = rPos - vec2f(px);
let support = max(0.25, 1.0 - 1.5 * dot(offset, offset));
let supH = weight / (weight + (1.0 - weight) * support);
weight = mix(weight, min(taa.settings.x, supH), cf);
}
let color = vec4f(mix(cur.rgb, fromYCoCg(bounded.rgb), weight), mix(cur.a, bounded.a, weight));
return ResolveOut(color, pkC(cf, 0u));
}`;
}

function wgpuTAABlitWGSL(): string {
  return `@group(0) @binding(0) var source: texture_2d<f32>;
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); return vec4f(p[i], 0.0, 1.0); }
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f { return textureLoad(source, vec2i(position.xy), 0); }`;
}

// AMD FidelityFX RCAS pass for sharpening TAA's resolved output.
function wgpuTAARCASWGSL(): string {
  return `struct TAARCASParams { strength: f32, clampLimit: f32, _p0: f32, _p1: f32 };
@group(0) @binding(0) var source: texture_2d<f32>; @group(0) @binding(1) var<uniform> rcas: TAARCASParams;
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); return vec4f(p[i], 0.0, 1.0); }
fn rcT(p: vec2i, dm: vec2i) -> vec3f { return clamp(textureLoad(source, clamp(p, vec2i(0), dm), 0).rgb, vec3f(0.0), vec3f(1.0)); }
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
let dm = vec2i(textureDimensions(source)) - vec2i(1); let px = clamp(vec2i(position.xy), vec2i(0), dm);
let cRaw = textureLoad(source, px, 0); let c = clamp(cRaw.rgb, vec3f(0.0), vec3f(1.0));
let n = rcT(px + vec2i(0, -1), dm); let s = rcT(px + vec2i(0, 1), dm); let w = rcT(px + vec2i(-1, 0), dm); let e = rcT(px + vec2i(1, 0), dm);
let min4 = min(min(n, s), min(w, e)); let max4 = max(max(n, s), max(w, e));
let lobe3 = min(min(min4, c) / max(4.0 * max4, vec3f(1e-4)), (vec3f(1.0) - max(max4, c)) / max(4.0 * (vec3f(1.0) - min4), vec3f(1e-4)));
let limit = clamp(0.25 - 0.18 * clamp(rcas.clampLimit, 0.0, 1.0), 0.04, 0.25);
let lobe = max(-limit, -min(lobe3.r, min(lobe3.g, lobe3.b)));
let weight = clamp(lobe * clamp(rcas.strength, 0.0, 1.0), -0.24, 0.0);
let outRGB = (c + weight * (n + s + w + e)) / (1.0 + 4.0 * weight);
return vec4f(max(outRGB, vec3f(0.0)), cRaw.a);
}`;
}

const SCENE_WEBGPU_TAA_IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function sceneWebGPUTAAHalton(index: number, base: number): number {
  var value = 0, fraction = 1;
  while (index > 0) { fraction /= base; value += fraction * (index % base); index = Math.floor(index / base); }
  return value;
}

// sceneWebGPUTAAJitter offsets a WebGPU projection by a sub-pixel Halton
// sample and returns the uv-space offset that sample moves the image.
function sceneWebGPUTAAJitter(projection: Float32Array, offset: number, width: number, height: number, index: number, phases = 8) {
  var x = (sceneWebGPUTAAHalton(index % phases + 1, 2) - 0.5) * 2 / Math.max(1, width);
  var y = (sceneWebGPUTAAHalton(index % phases + 1, 3) - 0.5) * 2 / Math.max(1, height);
  for (var column = 0; column < 4; column++) {
    projection[offset + column * 4] += x * projection[offset + column * 4 + 3];
    projection[offset + column * 4 + 1] += y * projection[offset + column * 4 + 3];
  }
  // Clip x moves uv x by x / 2; clip y moves uv y by -y / 2.
  return [x * 0.5, -y * 0.5];
}

function sceneWebGPUInvertMat4(m: Float32Array, out: Float32Array): boolean {
  const a = new Float32Array(m); out.fill(0); for (let i = 0; i < 4; i++) out[i * 5] = 1;
  for (let i = 0; i < 4; i++) {
    let p = i; for (let r = i + 1; r < 4; r++) if (Math.abs(a[r * 4 + i]!) > Math.abs(a[p * 4 + i]!)) p = r;
    const d = a[p * 4 + i]!; if (!d || !isFinite(d)) return false;
    for (let c = 0; c < 4; c++) {
      let t = a[i * 4 + c]!; a[i * 4 + c] = a[p * 4 + c]! / d; if (p !== i) a[p * 4 + c] = t;
      t = out[i * 4 + c]!; out[i * 4 + c] = out[p * 4 + c]! / d; if (p !== i) out[p * 4 + c] = t;
    }
    for (let r = 0; r < 4; r++) if (r !== i) {
      const f = a[r * 4 + i]!;
      for (let c = 0; c < 4; c++) { a[r * 4 + c] -= f * a[i * 4 + c]!; out[r * 4 + c] -= f * out[i * 4 + c]!; }
    }
  }
  return true;
}

// sceneWebGPUTAAWaterRegions packs the ocean band and up to four pools.
function sceneWebGPUTAAWaterRegions(bundle: any, out: Float32Array, offset: number) {
  var ocean = bundle && bundle.environment && bundle.environment.ocean;
  out[offset] = ocean ? sceneNumber(ocean.level, 0) : 0;
  out[offset + 1] = ocean ? Math.max(0.05, sceneNumber(ocean.waveHeight, 0.8) * 0.75) : 0;
  out[offset + 2] = ocean ? 1 : 0;
  out[offset + 3] = 0;
  var pools = Array.isArray(bundle && bundle.waterSystems) ? bundle.waterSystems : [];
  for (var k = 0; k < 4; k++) {
    var pool = pools[k], base = offset + 4 + k * 4;
    out[base] = pool ? Math.max(0.001, sceneNumber(pool.poolWidth, 1)) : 0;
    out[base + 1] = pool ? Math.max(0.001, sceneNumber(pool.poolLength, 1)) : 0;
    out[base + 2] = pool ? 0.2 * Math.max(0.001, sceneNumber(pool.poolHeight, 1)) + 0.02 : 0;
    out[base + 3] = pool ? 1 : 0;
  }
}

function taaDestroyTargets(st: any) {
  for (var i = 0; i < st.history.length; i++) {
    st.history[i].texture.destroy();
    st.history[i].confidenceTexture.destroy();
  }
  if (st.velocity) st.velocity.destroy();
  if (st.velocityDepth) st.velocityDepth.destroy();
  st.history = []; st.reconstructed = st.velocity = st.velocityDepth = st.velocityView = null; st.valid = false;
  taaReleaseDepthHistory(st);
}
function taaReleaseDepthHistory(st: any) {
  st.spareDepth?.destroy();
  st.spareDepth = st.spareDepthView = st.previousDepthView = null;
}
function taaMainDepthView(st: any, main: any) {
  if (!st.active || !st.taa || !st.valid || main !== st.previousDepthView) return main;
  if (!st.spareDepth) {
    st.spareDepth = st.resources().device.createTexture({ label: "gosx-taa-depth-history",
      size: [st.width, st.height, 1], sampleCount: st.samples, format: "depth24plus",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    st.spareDepthView = st.spareDepth.createView();
  }
  return st.spareDepthView;
}
function taaEnsureTargets(st: any, r: any, w: number, h: number, outputWidth: number, outputHeight: number) {
  if (st.velocity && st.taa === (st.history.length > 0) && w === st.width && h === st.height &&
      outputWidth === st.outputWidth && outputHeight === st.outputHeight) return;
  taaDestroyTargets(st);
  for (var i = 0; st.taa && i < 2; i++) {
    var texture = r.device.createTexture({ label: "gosx-taa-history", size: [outputWidth, outputHeight, 1], format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    var confidence = r.device.createTexture({ label: "gosx-taa-confidence", size: [outputWidth, outputHeight, 1], format: st.upscale ? "rgba8unorm" : "r8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    st.history.push({ texture: texture, view: texture.createView(), confidenceTexture: confidence, confidenceView: confidence.createView() });
  }
  st.velocity = r.device.createTexture({ label: "gosx-taa-velocity", size: [w, h, 1], format: "rgba16float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
  st.velocityDepth = r.device.createTexture({ label: "gosx-taa-velocity-depth", size: [w, h, 1], format: "depth24plus",
    usage: GPUTextureUsage.RENDER_ATTACHMENT });
  st.velocityView = st.velocity.createView();
  st.width = w; st.height = h; st.outputWidth = outputWidth; st.outputHeight = outputHeight;
}
function taaPipeline(st: any, r: any, key: string, build: () => any) { return st.pipelines[key] || (st.pipelines[key] = build()); }
function taaBuildPass(r: any, label: string, wgslLabel: string, code: string, entries: any[], targets: any[], bglLabel?: string, geometry?: { buffers: any[]; depthStencil: any }) {
  const layout = r.device.createBindGroupLayout({ label: bglLabel || label, entries });
  const mod = r.device.createShaderModule({ label: wgslLabel, code });
  const desc: any = { label, layout: r.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module: mod, entryPoint: "vertexMain" }, fragment: { module: mod, entryPoint: "fragmentMain", targets }, primitive: { topology: "triangle-list" } };
  if (geometry) {
    desc.vertex.buffers = geometry.buffers;
    desc.depthStencil = geometry.depthStencil;
  }
  return { layout, pipeline: wgpuCreateValidatedPipeline(r.device, "render", desc) };
}
function taaResolvePipeline(st: any, r: any, ms: boolean, upscale: boolean) {
  return taaPipeline(st, r, (upscale ? "upscale" : "resolve") + (ms ? "ms" : ""), function() {
    const F = GPUShaderStage.FRAGMENT, dm = { sampleType: "depth", multisampled: ms }, fl = { sampleType: "float" }, uf = { sampleType: "unfilterable-float" };
    return taaBuildPass(r, "gosx-taa-resolve", upscale ? "taa-upscale-resolve" : "taa-resolve", wgpuTAAResolveWGSL(ms, upscale),
      [{ binding: 0, visibility: F, texture: fl }, { binding: 1, visibility: F, texture: fl }, { binding: 2, visibility: F, texture: dm },
       { binding: 3, visibility: F, texture: uf }, { binding: 4, visibility: F, sampler: { type: "filtering" } }, { binding: 5, visibility: F, buffer: { type: "uniform" } },
       { binding: 6, visibility: F, texture: dm }, { binding: 7, visibility: F, texture: uf }],
      [{ format: "rgba16float" }, { format: upscale ? "rgba8unorm" : "r8unorm" }]);
  });
}
function taaBlitPipeline(st: any, r: any, format: string) {
  return taaPipeline(st, r, "blit|" + format, () => taaBuildPass(r, "gosx-taa-blit", "taa-blit", wgpuTAABlitWGSL(),
    [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } }], [{ format }]));
}
function taaVelocityPipeline(st: any, r: any) {
  return taaPipeline(st, r, "velocity", function() {
    const pos = (loc: number) => ({ arrayStride: 12, attributes: [{ shaderLocation: loc, offset: 0, format: "float32x3" }] });
    return taaBuildPass(r, "gosx-taa-velocity", "taa-velocity", WGSL_TAA_VELOCITY,
      [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 144 } }],
      [{ format: "rgba16float" }], "gosx-taa-mover",
      { buffers: [pos(0), pos(1)], depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" } });
  });
}
function taaMaskPipeline(st: any, r: any, ms: boolean) {
  return taaPipeline(st, r, "mask" + (ms ? "ms" : ""), function() {
    var code = [WGSL_FRAME_STRUCTS, "@group(0) @binding(0) var<uniform> frame: FrameUniforms;", "struct PointsUniforms {", WGSL_POINTS_UNIFORM_FIELDS, "};",
      "@group(3) @binding(0) var sceneDepth: " + (ms ? "texture_depth_multisampled_2d" : "texture_depth_2d") + ";", WGSL_POINTS_SHADE,
      "@fragment fn fragmentMain(in: PointsInput, @builtin(position) fragCoord: vec4f) -> @location(0) vec4f {",
      "    if (pointsShade(in).a < 0.05 || fragCoord.z > textureLoad(sceneDepth, vec2i(fragCoord.xy), 0)) { discard; }",
      "    return vec4f(0.0, 0.0, 0.0, 2.0);",
      "}"].join("\n");
    var depthLayout = r.device.createBindGroupLayout({ label: "gosx-taa-mask-depth", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: ms } },
    ] });
    var emptyLayout = r.device.createBindGroupLayout({ label: "gosx-taa-mask-empty", entries: [] });
    var emptyGroup = r.device.createBindGroup({ label: "gosx-taa-mask-empty", layout: emptyLayout, entries: [] });
    var module = r.device.createShaderModule({ label: "taa-particle-mask", code: code });
    return { depthLayout: depthLayout, emptyGroup: emptyGroup, pipeline: wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-taa-particle-mask",
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [r.frameLayout, emptyLayout, r.pointsLayout, depthLayout] }),
      vertex: { module: r.pointsVertex, entryPoint: "vertexMain", buffers: [] },
      fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: "rgba16float",
        blend: { color: { operation: "add", srcFactor: "zero", dstFactor: "one" }, alpha: { operation: "max", srcFactor: "one", dstFactor: "one" } } }] },
      primitive: { topology: "triangle-list" }, depthStencil: { format: "depth24plus", depthWriteEnabled: false, depthCompare: "always" } }) };
  });
}
// The attributes of an instance-step matrix buffer: four vec4s from first.
function taaMatrixAttributes(first: number) {
  return [0, 1, 2, 3].map(function(k: number) { return { shaderLocation: first + k, offset: k * 16, format: "float32x4" }; });
}
function taaInstancedVelocityPipeline(st: any, r: any) {
  return taaPipeline(st, r, "velocity-instanced", function() {
    var module = r.device.createShaderModule({ label: "taa-velocity-instanced", code: WGSL_TAA_VELOCITY_INSTANCED });
    var layout = taaVelocityPipeline(st, r).layout;
    var matrices = function(first: number) { return { arrayStride: 64, stepMode: "instance", attributes: taaMatrixAttributes(first) }; };
    return { layout: layout, pipeline: wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-taa-velocity-instanced", layout: r.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module: module, entryPoint: "vertexMain", buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }, matrices(1), matrices(5)] },
      fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list" }, depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" } }) };
  });
}
function taaInstancedMaskPipeline(st: any, r: any, ms: boolean) {
  return taaPipeline(st, r, "instanced-mask" + (ms ? "ms" : ""), function() {
    var module = r.device.createShaderModule({ label: "taa-instanced-mask", code: WGSL_TAA_INSTANCED_MASK.replace("DEPTH_TYPE", ms ? "texture_depth_multisampled_2d" : "texture_depth_2d") });
    var layout = taaVelocityPipeline(st, r).layout;
    var depthLayout = r.device.createBindGroupLayout({ label: "gosx-taa-instanced-mask-depth", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: ms } },
    ] });
    return { layout: layout, depthLayout: depthLayout, pipeline: wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-taa-instanced-mask",
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [layout, depthLayout] }),
      vertex: { module: module, entryPoint: "vertexMain", buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }, { arrayStride: 64, stepMode: "instance", attributes: taaMatrixAttributes(1) }] },
      fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: "rgba16float",
        blend: { color: { operation: "add", srcFactor: "zero", dstFactor: "one" }, alpha: { operation: "max", srcFactor: "one", dstFactor: "one" } } }] },
      primitive: { topology: "triangle-list" }, depthStencil: { format: "depth24plus", depthWriteEnabled: false, depthCompare: "always" } }) };
  });
}
function taaEnsureMoverBuffer(st: any, r: any, count: number) {
  if (st.moverBuffer && st.moverCapacity >= count) return;
  if (st.moverBuffer) st.moverBuffer.destroy();
  st.moverCapacity = Math.max(16, count * 2);
  st.moverBuffer = r.device.createBuffer({ label: "gosx-taa-movers", size: st.moverCapacity * 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
}
// drawMovers renders every retained or skinned mesh that moved since the
// previous frame and returns how many it drew.
function taaDrawMovers(st: any, r: any, pass: any, objects: any[], skipIds?: Set<string> | null) {
  var list: any[] = [], scratch = new Float32Array(16), seen = new Set();
  for (var i = 0; i < objects.length; i++) {
    var obj = objects[i];
    if (!obj || obj.viewCulled || !obj.id || skipIds?.has(obj.id)) continue;
    // Skinned output is already in world space; retained meshes carry a model matrix.
    var skin = r.skinRecord(obj);
    var model = skin ? SCENE_WEBGPU_TAA_IDENTITY : obj.modelMatrix && obj.modelMatrix.length >= 16 ? obj.modelMatrix : null;
    if (!model || (!obj.retainedGeometry && !skin)) continue;
    seen.add(obj.id);
    var record = st.movers.get(obj.id);
    var moved = !record || skin || record.model.some(function(v: number, k: number) { return v !== model[k]; });
    if (st.valid && record && moved) list.push({ obj: obj, skin: skin, model: model, previous: record.model.slice() });
    if (!record) st.movers.set(obj.id, record = { model: new Float32Array(16), previousSkin: null });
    record.model.set(model);
  }
  st.movers.forEach(function(_value: any, id: any) { if (!seen.has(id)) st.movers.delete(id); });
  if (!list.length) return 0;
  taaEnsureMoverBuffer(st, r, list.length);
  var vp = taaVelocityPipeline(st, r), data = new Float32Array(64);
  data[32] = 2 * st.jitter[0]; data[33] = -2 * st.jitter[1];
  var group = r.device.createBindGroup({ layout: vp.layout, entries: [{ binding: 0, resource: { buffer: st.moverBuffer, size: 144 } }] });
  pass.setPipeline(wgpuRequirePipeline(vp.pipeline));
  var drawn = 0;
  for (var m = 0; m < list.length; m++) {
    var item = list[m];
    sceneMat4MultiplyInto(scratch, st.viewProjection, item.model); data.set(scratch, 0);
    sceneMat4MultiplyInto(scratch, st.previousViewProjection, item.previous); data.set(scratch, 16);
    r.device.queue.writeBuffer(st.moverBuffer, m * 256, data, 0, 36);
    pass.setBindGroup(0, group, [m * 256]);
    if (item.skin) {
      const size = item.skin.count * 12, current = item.skin.outputBuffer, previous = r.previousSkin(item.obj);
      pass.setVertexBuffer(0, current, 0, size); pass.setVertexBuffer(1, previous?.size === size ? previous : current, 0, size);
    } else if (!r.bindPositions(pass, 0, item.obj) || !r.bindPositions(pass, 1, item.obj)) continue;
    var indexCount = r.bindIndices(pass, item.obj);
    if (indexCount > 0) pass.drawIndexed(indexCount); else pass.draw(item.obj.vertexCount);
    drawn += 1;
  }
  return drawn;
}
// taaInstancedLists is every instanced mesh the frame draws, with the blend of the list it came from.
function taaInstancedLists(frame: any): any[] {
  var lists = frame.instancedDrawList || {}, out: any[] = [];
  ["opaque", "alpha", "additive"].forEach(function(blend: string) { (lists[blend] || []).forEach(function(mesh: any) { out.push({ mesh: mesh, blend: blend }); }); });
  return out;
}
// taaGrowInstanceBuffer returns a vertex buffer of at least bytes, keeping the one it has when it is big enough.
function taaGrowInstanceBuffer(r: any, owner: any, key: string, label: string, bytes: number) {
  var buffer = owner[key];
  if (buffer && buffer.size >= bytes) return buffer;
  if (buffer) buffer.destroy();
  return owner[key] = r.device.createBuffer({ label: label, size: Math.max(256, bytes * 2), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
}
// taaPreviousInstanceMatrices is last frame's matrices for count instances: the ones kept for the slots that existed, and for slots a count
// change added their own current matrix, so a new instance moves with the camera alone.
function taaPreviousInstanceMatrices(record: any, current: Float32Array, count: number): Float32Array {
  var previous = new Float32Array(count * 16);
  previous.set(current.subarray(0, count * 16));
  previous.set(record.data.subarray(0, Math.min(record.count, count) * 16));
  return previous;
}
// taaInstancedMover is one instanced mesh's current matrices and position buffer, for its motion vectors, from the renderer's instancing
// helpers (r.instanced); null while its geometry cannot draw.
function taaInstancedMover(r: any, mesh: any) {
  var h = r.instanced;
  if (!h) return null;
  var count = h.count(mesh), matrices = h.data(mesh, count), geom = matrices && h.geometry(mesh);
  if (!geom || geom.vertexCount <= 0) return null;
  return { count: count, matrices: matrices, vertexCount: geom.vertexCount, geometry: geom };
}
// taaDrawInstancedMovers draws a motion vector for every instanced mesh whose instance matrices changed since the previous frame, from last
// frame's matrices kept here, and marks the reactive mask for a blended one. With trackInstances off it draws nothing and only counts the
// movers it left untracked. It returns the draws made.
function taaDrawInstancedMovers(st: any, r: any, pass: any, frame: any, ms: boolean, drawNow: boolean): number {
  var entries = taaInstancedLists(frame), seen = new Set(), draws: any[] = [];
  st.untrackedMovers = 0;
  for (var i = 0; i < entries.length; i++) {
    var mesh = entries[i].mesh, info = mesh && mesh.id && !mesh.viewCulled ? taaInstancedMover(r, mesh) : null;
    if (!info || info.count <= 0 || !info.matrices || info.matrices.length < info.count * 16) continue;
    seen.add(mesh.id);
    var record = st.instanced.get(mesh.id), count = info.count, current = info.matrices;
    if (!record) { st.instanced.set(mesh.id, { data: new Float32Array(current.subarray(0, count * 16)), count: count, previous: null, currentBuffer: null }); continue; }
    var changed = record.count !== count;
    for (var k = 0, n = Math.min(record.count, count) * 16; !changed && k < n; k++) changed = record.data[k] !== current[k];
    if (!changed) continue;
    if (!st.trackInstances || !drawNow) { if (!st.trackInstances) st.untrackedMovers += 1; record.data = new Float32Array(current.subarray(0, count * 16)); record.count = count; continue; }
    draws.push({ info: info, record: record, blend: entries[i].blend, previous: taaPreviousInstanceMatrices(record, current, count) });
    record.data = new Float32Array(current.subarray(0, count * 16)); record.count = count;
  }
  st.instanced.forEach(function(value: any, id: any) { if (!seen.has(id)) { if (value.previousBuffer) value.previousBuffer.destroy(); if (value.currentBuffer) value.currentBuffer.destroy(); st.instanced.delete(id); } });
  st.instancedVelocityDraws = 0; st.instancedMaskDraws = 0;
  if (!draws.length) return 0;
  var vp = taaInstancedVelocityPipeline(st, r), mask = null, data = new Float32Array(36);
  if (!st.instUniform || st.instUniformCapacity < draws.length) {
    if (st.instUniform) st.instUniform.destroy();
    st.instUniformCapacity = Math.max(8, draws.length * 2);
    st.instUniform = r.device.createBuffer({ label: "gosx-taa-instanced-movers", size: st.instUniformCapacity * 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }
  var group = r.device.createBindGroup({ layout: vp.layout, entries: [{ binding: 0, resource: { buffer: st.instUniform, size: 144 } }] });
  for (var d = 0; d < draws.length; d++) {
    var item = draws[d], bytes = item.info.count * 64, blended = item.blend !== "opaque";
    data.set(blended ? st.jitteredViewProjection : st.viewProjection, 0); data.set(st.previousViewProjection, 16);
    data[32] = 2 * st.jitter[0]; data[33] = -2 * st.jitter[1];
    r.device.queue.writeBuffer(st.instUniform, d * 256, data, 0, 36);
    var currentBuffer = taaGrowInstanceBuffer(r, item.record, "currentBuffer", "gosx-taa-current-instances", bytes);
    r.device.queue.writeBuffer(currentBuffer, 0, item.info.matrices, 0, item.info.count * 16);
    if (blended) {
      if (!mask) { mask = taaInstancedMaskPipeline(st, r, ms); pass.setPipeline(wgpuRequirePipeline(mask.pipeline)); pass.setBindGroup(1, r.device.createBindGroup({ layout: mask.depthLayout, entries: [{ binding: 0, resource: frame.depthView }] })); }
      pass.setBindGroup(0, group, [d * 256]);
      pass.setVertexBuffer(0, r.instanced.positions(item.info.geometry)); pass.setVertexBuffer(1, currentBuffer);
      pass.draw(item.info.vertexCount, item.info.count);
      st.instancedMaskDraws += 1;
      continue;
    }
    var previousBuffer = taaGrowInstanceBuffer(r, item.record, "previousBuffer", "gosx-taa-previous-instances", bytes);
    r.device.queue.writeBuffer(previousBuffer, 0, item.previous, 0, item.info.count * 16);
    pass.setPipeline(wgpuRequirePipeline(vp.pipeline));
    mask = null;
    pass.setBindGroup(0, group, [d * 256]);
    pass.setVertexBuffer(0, r.instanced.positions(item.info.geometry)); pass.setVertexBuffer(1, currentBuffer); pass.setVertexBuffer(2, previousBuffer);
    pass.draw(item.info.vertexCount, item.info.count);
    st.instancedVelocityDraws += 1;
  }
  return st.instancedVelocityDraws + st.instancedMaskDraws;
}
function taaDrawParticleMask(st: any, r: any, pass: any, records: any[], depthView: any, ms: boolean, frameGroup: any) {
  var mp = null, drawn = 0;
  for (var i = 0; i < (records || []).length; i++) {
    var system = records[i] && records[i].system;
    var cached = system && (system._gosxWGPUCPPointsBG || system._gosxWGPUCPSoftPointsBG);
    var blend = system && system.entry && system.entry.material && String(system.entry.material.blendMode || "").toLowerCase();
    if (!cached || !cached.bg || system.count <= 0 || (blend !== "alpha" && blend !== "additive")) continue;
    if (!mp) {
      mp = taaMaskPipeline(st, r, ms);
      pass.setPipeline(wgpuRequirePipeline(mp.pipeline));
      pass.setBindGroup(0, frameGroup);
      pass.setBindGroup(1, mp.emptyGroup);
      pass.setBindGroup(3, r.device.createBindGroup({ layout: mp.depthLayout, entries: [{ binding: 0, resource: depthView }] }));
    }
    pass.setBindGroup(2, cached.bg);
    pass.draw(6, system.count);
    drawn += 1;
  }
  return drawn;
}

// taaBeginFrame decides whether this frame accumulates history and, if so,
// jitters the projection already written to the frame uniforms.
function taaBeginFrame(st: any, effects: any[], frame: any): boolean {
  var effect = Array.isArray(effects) ? effects.find(function(e: any) { return e && e.kind === "taa"; }) : null;
  var blur = Array.isArray(effects) && effects.some(function(e: any) { return e && e.kind === "motionBlur"; });
  st.taa = !!effect; st.active = (!!effect || blur) && frame.postProcessing && frame.perspective;
  st.reconstructed = null; st.upscale = false;
  if (!st.active) { if (st.history.length || st.velocity) taaDestroyTargets(st); return false; }
  var r = st.resources();
  var outputWidth = effect?.upscale === true ? Math.max(frame.width, frame.outputWidth || frame.width) : frame.width;
  var outputHeight = effect?.upscale === true ? Math.max(frame.height, frame.outputHeight || frame.height) : frame.height;
  st.upscale = outputWidth > frame.width || outputHeight > frame.height;
  st.jitterPhases = Math.min(32, Math.ceil(8 * outputWidth * outputHeight / (frame.width * frame.height)));
  var nextStamp = JSON.stringify([effects, frame.width, frame.height, outputWidth, outputHeight, frame.samples]);
  var view = frame.view, eye = [-(view[0] * view[12] + view[1] * view[13] + view[2] * view[14]), -(view[4] * view[12] + view[5] * view[13] + view[6] * view[14]), -(view[8] * view[12] + view[9] * view[13] + view[10] * view[14])];
  var forward = [-view[2], -view[6], -view[10]];
  var cut = Math.hypot(eye[0] - st.previousEye[0], eye[1] - st.previousEye[1], eye[2] - st.previousEye[2]) > 2 ||
    forward[0] * st.previousForward[0] + forward[1] * st.previousForward[1] + forward[2] * st.previousForward[2] < 0.5;
  var projectionChanged = [0, 5, 10, 11, 14].some(function(k) { return Math.abs(frame.projection[frame.projectionOffset + k] - st.previousProjection[k]) > 1e-5; });
  if (st.stamp !== nextStamp || frame.now - st.lastAt > 250 || cut || projectionChanged || st.samples !== frame.samples) { if (st.valid) st.resets += 1; st.valid = false; }
  if (st.samples !== frame.samples || !st.taa) taaReleaseDepthHistory(st);
  st.stamp = nextStamp; st.lastAt = frame.now; st.samples = frame.samples;
  st.previousEye = eye; st.previousForward = forward;
  st.params[76] = st.valid ? st.previousProjection[10] : frame.projection[frame.projectionOffset + 10];
  st.params[77] = st.valid ? st.previousProjection[14] : frame.projection[frame.projectionOffset + 14];
  st.previousProjection.set(frame.projection.subarray(frame.projectionOffset, frame.projectionOffset + 16));
  taaEnsureTargets(st, r, frame.width, frame.height, outputWidth, outputHeight);
  st.stationary = st.upscale && st.valid && st.viewProjection.every((value: number, index: number) => value === frame.viewProjection[index]);
  st.previousViewProjection.set(st.viewProjection);
  st.viewProjection.set(frame.viewProjection);
  st.previousJitter = st.jitter;
  st.jitter = st.valid && st.taa ? sceneWebGPUTAAJitter(frame.projection, frame.projectionOffset, frame.width, frame.height, st.frameIndex, st.jitterPhases) : [0, 0];
  sceneMat4MultiplyInto(st.jitteredViewProjection, frame.projection.subarray(frame.projectionOffset, frame.projectionOffset + 16), frame.view);
  return st.valid && st.taa;
}

// taaResolve writes native history back into the scene target. Temporal
// upsampling hands its read-only, output-sized history view to post effects.
function taaResolve(st: any, encoder: any, effects: any[], frame: any) {
  if (!st.active || !st.velocity || (st.taa && !st.history.length)) return effects;
  var r = st.resources(), ms = frame.samples > 1;
  // Create every pipeline this frame may need at once, so they validate together and cost at most one pending frame.
  if (st.taa) { taaResolvePipeline(st, r, ms, st.upscale); if (!st.upscale) taaBlitPipeline(st, r, frame.colorFormat); }
  taaVelocityPipeline(st, r);
  if (Array.isArray(frame.particles) && frame.particles.length) taaMaskPipeline(st, r, ms);
  var effect = effects.find(function(e: any) { return e && e.kind === "taa"; }) || {};
  const clr = (view: any) => ({ view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } });
  var vpass = encoder.beginRenderPass({ label: "gosx-taa-velocity", colorAttachments: [clr(st.velocity.createView())],
    depthStencilAttachment: { view: st.velocityDepth.createView(), depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "discard" } });
  var defHost = frame.deformableHost;
  st.moverCount = taaDrawMovers(st, r, vpass, frame.objects || [], defHost?.activeTargetIds?.());
  if (defHost?.hasActive?.()) st.moverCount += defHost.drawVelocity(vpass, st.viewProjection, st.previousViewProjection, st.jitter, st.previousJitter);
  st.trackInstances = effect.trackInstances === true;
  var instanced = taaDrawInstancedMovers(st, r, vpass, frame, ms, st.valid);
  var masked = st.valid ? taaDrawParticleMask(st, r, vpass, frame.particles, frame.depthView, ms, frame.frameGroup) : 0;
  vpass.end();
  taaReadback(st, r, encoder);
  if (!st.taa) { st.valid = true; return effects; } // velocity only, for motion blur
  if (!sceneWebGPUInvertMat4(st.viewProjection, st.inverse)) st.valid = false;
  if (st.valid && st.upscale && !st.stationary) {
    if (sceneWebGPUInvertMat4(st.previousViewProjection, st.previousInverse)) {
      sceneMat4MultiplyInto(st.previousToCurrent, st.viewProjection, st.previousInverse);
      st.params.set(st.previousToCurrent, 80);
    } else st.valid = false;
  }
  st.params.set(st.inverse, 0); st.params.set(st.viewProjection, 16); st.params.set(st.previousViewProjection, 32);
  st.params[48] = Math.max(0, Math.min(0.95, sceneNumber(effect.historyWeight, 0.9)));
  st.params[49] = Math.max(0.5, Math.min(3, sceneNumber(effect.clampGamma, 1)));
  st.params[50] = st.valid ? 1 : 0;
  st.params[51] = (st.moverCount + masked + instanced > 0 ? 1 : 0) | (st.stationary ? 2 : 0);
  var tolerance = sceneNumber(effect.depthThreshold, 0.01);
  st.params[78] = tolerance > 0 ? tolerance : 0.01; st.params[79] = st.moverCount + st.instancedVelocityDraws > 0 ? 1 : 0;
  st.params[52] = st.jitter[0]; st.params[53] = st.jitter[1]; st.params[54] = st.previousJitter[0]; st.params[55] = st.previousJitter[1];
  sceneWebGPUTAAWaterRegions(frame.bundle, st.params, 56);
  if (!st.paramBuffer) st.paramBuffer = r.device.createBuffer({ label: "gosx-taa-params", size: st.params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  r.device.queue.writeBuffer(st.paramBuffer, 0, st.params);
  var target = st.history[st.historyIndex % 2], previous = st.history[(st.historyIndex + 1) % 2];
  var rp = taaResolvePipeline(st, r, ms, st.upscale);
  var group = r.device.createBindGroup({ layout: rp.layout, entries: [
    { binding: 0, resource: frame.colorView }, { binding: 1, resource: previous.view }, { binding: 2, resource: frame.depthView },
    { binding: 3, resource: st.velocity.createView() }, { binding: 4, resource: r.linearSampler }, { binding: 5, resource: { buffer: st.paramBuffer } },
    { binding: 6, resource: st.valid && st.previousDepthView ? st.previousDepthView : frame.depthView },
    { binding: 7, resource: previous.confidenceView },
  ] });
  var pass = encoder.beginRenderPass({ label: "gosx-taa-resolve", colorAttachments: [clr(target.view), clr(target.confidenceView)] });
  pass.setPipeline(wgpuRequirePipeline(rp.pipeline)); pass.setBindGroup(0, group); pass.draw(3); pass.end();
  if (st.upscale) {
    st.reconstructed = target.view;
  } else {
    var bp = taaBlitPipeline(st, r, frame.colorFormat);
    var blit = encoder.beginRenderPass({ label: "gosx-taa-copy", colorAttachments: [{ view: frame.colorView, loadOp: "load", storeOp: "store" }] });
    blit.setPipeline(wgpuRequirePipeline(bp.pipeline));
    blit.setBindGroup(0, r.device.createBindGroup({ layout: bp.layout, entries: [{ binding: 0, resource: target.view }] }));
    blit.draw(3); blit.end();
  }
  var resolved = st.valid;
  st.previousDepthView = frame.depthView;
  st.valid = true; st.historyIndex += 1; st.frameIndex += 1;
  return resolved || st.upscale ? effects.filter(function(e: any) { return !e || e.kind !== "taa"; }) : effects;
}

// taaReadback is a test-only switch: a page that sets window.__gosx_scene3d_webgpu_taa_readback = true gets the next frame's velocity target
// (the motion vectors and the reactive mask) as mount.__gosxScene3DWebGPUTAAReadback. With the switch off nothing is encoded. The target's
// format and what each channel means come with the data.
function taaReadback(st: any, r: any, encoder: any) {
  var page: any = typeof window !== "undefined" ? window : null;
  if (!page || page.__gosx_scene3d_webgpu_taa_readback !== true || !st.velocity) return;
  page.__gosx_scene3d_webgpu_taa_readback = false;
  var width = st.width, height = st.height, row = Math.ceil(width * 8 / 256) * 256, frame = st.frameIndex;
  var buffer = r.device.createBuffer({ label: "gosx-taa-readback", size: row * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  encoder.copyTextureToBuffer({ texture: st.velocity }, { buffer: buffer, bytesPerRow: row }, { width: width, height: height });
  // The copy runs when the frame submits; map a little after.
  setTimeout(function() { buffer.mapAsync(GPUMapMode.READ).then(function() {
    var half = new Uint16Array(buffer.getMappedRange()), data = new Float32Array(width * height * 4), unhalf = function(v: number) {
      var e = (v >> 10) & 31, m = v & 1023, sign = v & 32768 ? -1 : 1;
      return e === 0 ? sign * m * 5.960464477539063e-8 : e === 31 ? (m ? NaN : sign * Infinity) : sign * Math.pow(2, e - 15) * (1 + m / 1024);
    };
    for (var y = 0; y < height; y++) for (var x = 0; x < width * 4; x++) data[y * width * 4 + x] = unhalf(half[y * row / 2 + x]);
    buffer.unmap(); buffer.destroy();
    var mount = r.canvas && r.canvas() && r.canvas().parentNode;
    if (mount) mount.__gosxScene3DWebGPUTAAReadback = { frame: frame, width: width, height: height, format: "rgba16float", rowsTopFirst: true, read: "texture copy", data: data,
      channels: { r: "uv x offset, previous frame minus this frame (x grows rightward)", g: "uv y offset, previous frame minus this frame (y grows downward)", b: "clip w of the moving surface", a: "negative previous clip w for a mover, 2 the reactive mask, 0 nothing drawn" } };
  }).catch(function() { buffer.destroy(); }); }, 50);
}

// taaCapturePreviousSkins copies each skinned mesh's positions before this frame's skinning dispatch overwrites them. The copy belongs to the scene object (resourceOwner) on this device, not to the draw record rebuilt every frame.
function taaCapturePreviousSkins(st: any, encoder: any, objects: any[]) {
  if (!st.active || !st.valid) return;
  var r = st.resources();
  for (var i = 0; i < (objects || []).length; i++) {
    const obj = objects[i], skin = obj && !obj.viewCulled && r.skinRecord(obj); if (!skin) continue;
    const size = skin.count * 12, owner = obj.resourceOwner || obj; // The first stream is packed float32x3 positions.
    let previous = owner._gosxTAAPreviousSkin;
    if (!previous || previous.size !== size || owner._gosxTAAPreviousSkinDevice !== r.device) {
      previous?.destroy(); previous = owner._gosxTAAPreviousSkin = r.device.createBuffer({ label: "gosx-taa-previous-skin", size, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }); owner._gosxTAAPreviousSkinDevice = r.device;
    }
    if (st.previousSkinOwners) st.previousSkinOwners.add(owner);
    encoder.copyBufferToBuffer(skin.outputBuffer, 0, previous, 0, size);
  }
}

// wgpuCreateTemporalAA owns one renderer's history, jitter and velocity
// state. resources() returns the device, layouts and closure helpers the
// passes need; nothing is allocated until a frame asks for "taa".
function wgpuCreateTemporalAA(resources: () => any) {
  var st: any = {
    resources: resources, history: [], historyIndex: 0, width: 0, height: 0, samples: 0, valid: false,
    taa: false, upscale: false, reconstructed: null, outputWidth: 0, outputHeight: 0, jitterPhases: 8,
    velocityView: null, stamp: "", lastAt: -Infinity, frameIndex: 0, active: false, resets: 0, jitter: [0, 0], previousJitter: [0, 0],
    viewProjection: new Float32Array(16), jitteredViewProjection: new Float32Array(16), previousViewProjection: new Float32Array(16), inverse: new Float32Array(16),
    previousInverse: new Float32Array(16), previousToCurrent: new Float32Array(16),
    previousEye: [0, 0, 0], previousForward: [0, 0, -1], previousProjection: new Float32Array(16),
    params: new Float32Array(96), paramBuffer: null, moverBuffer: null, moverCapacity: 0,
    spareDepth: null, spareDepthView: null, previousDepthView: null,
    velocity: null, velocityDepth: null, movers: new Map(), moverCount: 0, previousSkinOwners: new Set(), pipelines: {},
    instanced: new Map(), trackInstances: false, instancedVelocityDraws: 0, instancedMaskDraws: 0, untrackedMovers: 0, instUniform: null, instUniformCapacity: 0,
  };
  return {
    // prepare creates the TAA pipelines with the frame's other pipelines, so
    // a scene that asks for TAA costs no extra pending frame.
    prepare: function(effects: any[], postProcessing: boolean, samples: number, upscale = false, particleMask = false) {
      if (!postProcessing || !Array.isArray(effects) || !effects.some(function(e: any) { return e && (e.kind === "taa" || e.kind === "motionBlur"); })) return;
      var r = st.resources(); taaVelocityPipeline(st, r);
      if (effects.some((e: any) => e?.kind === "taa" && e.trackInstances === true)) { taaInstancedVelocityPipeline(st, r); taaInstancedMaskPipeline(st, r, samples > 1); }
      if (effects.some(function(e: any) { return e && e.kind === "taa"; })) {
        taaResolvePipeline(st, r, samples > 1, upscale);
        if (!upscale) taaBlitPipeline(st, r, "rgba16float");
        if (particleMask) taaMaskPipeline(st, r, samples > 1);
      }
    },
    beginFrame: function(effects: any[], frame: any): boolean { return taaBeginFrame(st, effects, frame); },
    selectDepthView: function(main: any) { return taaMainDepthView(st, main); },
    resolve: function(encoder: any, effects: any[], frame: any) { return taaResolve(st, encoder, effects, frame); },
    reconstructedView: function() { return st.reconstructed; },
    applyRCAS: function(encoder: any, inputView: any, outputView: any, strength = 0.5, clampLimit = 0.25, format = "rgba16float") {
      if (!encoder || !inputView || !outputView) return false;
      var r = st.resources();
      var rp = taaPipeline(st, r, "rcas:" + format, () => taaBuildPass(r, "gosx-taa-rcas-" + format, "taa-rcas", wgpuTAARCASWGSL(), [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ], [{ format }], "gosx-taa-rcas"));
      if (!st.rcasBuffer) st.rcasBuffer = r.device.createBuffer({ label: "gosx-taa-rcas-params", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      r.device.queue.writeBuffer(st.rcasBuffer, 0, new Float32Array([Math.max(0, Math.min(1, sceneNumber(strength, 0.5))), Math.max(0, Math.min(1, sceneNumber(clampLimit, 0.25))), 0, 0]));
      var pass = encoder.beginRenderPass({ label: "gosx-taa-rcas", colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
      pass.setPipeline(wgpuRequirePipeline(rp.pipeline));
      pass.setBindGroup(0, r.device.createBindGroup({ layout: rp.layout, entries: [{ binding: 0, resource: inputView }, { binding: 1, resource: { buffer: st.rcasBuffer } }] }));
      pass.draw(3); pass.end();
      return true;
    },
    capturePreviousSkins: function(encoder: any, objects: any[]) { taaCapturePreviousSkins(st, encoder, objects); },
    velocityView: function() { return st.active && st.valid ? st.velocityView : null; },
    stats: function() { return {
      taaActive: st.active ? 1 : 0, taaHistoryValid: st.valid ? 1 : 0, taaMovers: st.moverCount, taaInstancedVelocityDraws: st.instancedVelocityDraws, taaInstancedMaskDraws: st.instancedMaskDraws, taaUntrackedMovers: st.untrackedMovers, taaResets: st.resets,
      taaUpscaled: st.upscale ? 1 : 0, taaRenderWidth: st.width, taaRenderHeight: st.height,
      taaOutputWidth: st.outputWidth, taaOutputHeight: st.outputHeight, taaJitterPhases: st.jitterPhases,
    }; },
    dispose: function() { taaDestroyTargets(st); for (const b of [st.paramBuffer, st.moverBuffer, st.rcasBuffer, st.instUniform]) b?.destroy(); st.paramBuffer = st.moverBuffer = st.rcasBuffer = null; st.movers.clear(); st.instanced.forEach((record: any) => { record.previousBuffer?.destroy(); record.currentBuffer?.destroy(); }); st.instanced.clear(); st.instUniform = null; st.instUniformCapacity = 0; st.previousSkinOwners?.forEach((owner: any) => { try { owner?._gosxTAAPreviousSkin?.destroy(); } catch (_e) {} if (owner) owner._gosxTAAPreviousSkin = owner._gosxTAAPreviousSkinDevice = null; }); st.previousSkinOwners?.clear(); },
  };
}
