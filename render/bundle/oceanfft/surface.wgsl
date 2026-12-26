struct Ocean { viewProj: mat4x4f, p: array<vec4f, 35> };
@group(0) @binding(0) var<uniform> ocean: Ocean;
@group(0) @binding(1) var oceanSampler: sampler;
@group(0) @binding(2) var bathymetry: texture_2d<f32>;
fn oceanFloor(xz: vec2f) -> f32 {
if(ocean.p[6].z<0.5){return -1e4;}
let uv=(xz-ocean.p[5].xy)/(ocean.p[5].zw-ocean.p[5].xy); if(any(uv<vec2f(0))||any(uv>vec2f(1))){return -1e4;}
let r=textureSampleLevel(bathymetry,oceanSampler,uv,0.0).r;
  if (ocean.p[6].z > 1.5) { let s = 2.0 * r - 1.0; return sign(s) * s * s * ocean.p[6].y + ocean.p[6].x; }
  return mix(ocean.p[6].x, ocean.p[6].y, r);
}
fn oceanShore(xz: vec2f) -> f32 { let uv=(xz-ocean.p[5].xy)/(ocean.p[5].zw-ocean.p[5].xy); if(ocean.p[23].x<=0.0||ocean.p[6].z<0.5||any(uv<vec2f(0))||any(uv>vec2f(1))){return 1e4;} return (0.5-textureSampleLevel(bathymetry,oceanSampler,uv,0.0).g)*2.0*ocean.p[23].x; }
struct OceanVertex { @builtin(position) position: vec4f, @location(0) world: vec3f, @location(1) normal: vec3f,
  @location(2) jacobian: f32, @location(3) crest: f32, @location(4) depth0: f32, @location(5) rest: vec2f };
@vertex fn vertexMain(@builtin(vertex_index) id: u32) -> OceanVertex {
  let segs = u32(ocean.p[8].y);
  let quad = id / 6u; let corner = id - quad * 6u;
  var ring = quad / segs; var seg = quad - ring * segs;
  if (corner == 1u || corner == 3u || corner == 4u) { ring += 1u; }
  if (corner == 2u || corner == 4u || corner == 5u) { seg += 1u; }
  let r = ocean.p[8].z * (exp(ocean.p[8].w * f32(ring)) - 1.0);
  let a = f32(seg) / f32(segs) * 6.28318530718;
  let xz = floor(ocean.p[7].xz * 0.5) * 2.0 + r * vec2f(cos(a), sin(a));
  let level = ocean.p[0].x; let t = ocean.p[0].z;
  let depth0 = level - oceanFloor(xz);
  var p = vec3f(xz.x, level, xz.y); var dx = vec3f(1.0, 0.0, 0.0); var dz = vec3f(0.0, 0.0, 1.0);
  var amp = sp.m.x;
  let spacing = max(ocean.p[8].z * ocean.p[8].w * exp(ocean.p[8].w * f32(ring)), r * 6.2831853 / f32(segs));
  if (sp.c[0].w > 0.5) {
    let uv = (xz - sp.w[0].xy) / sp.c[0].x; let lod = spLod(sp.c[0], spacing); let k = smoothstep(0.0, 1.2, depth0 * sp.c[0].y);
    let a = textureSampleLevel(spDisp0, spSampler, uv, lod); let b = textureSampleLevel(spSlope0, spSampler, uv, lod);
    p += a.xyz * k; dx += vec3f(b.z, b.x, a.w) * k; dz += vec3f(a.w, b.y, b.w) * k;
  }
  if (sp.c[1].w > 0.5) {
    let uv = (xz - sp.w[1].xy) / sp.c[1].x; let lod = spLod(sp.c[1], spacing); let k = smoothstep(0.0, 1.2, depth0 * sp.c[1].y);
    let a = textureSampleLevel(spDisp1, spSampler, uv, lod); let b = textureSampleLevel(spSlope1, spSampler, uv, lod);
    p += a.xyz * k; dx += vec3f(b.z, b.x, a.w) * k; dz += vec3f(a.w, b.y, b.w) * k;
  }
  if (sp.c[2].w > 0.5) {
    let uv = (xz - sp.w[2].xy) / sp.c[2].x; let lod = spLod(sp.c[2], spacing); let k = smoothstep(0.0, 1.2, depth0 * sp.c[2].y);
    let a = textureSampleLevel(spDisp2, spSampler, uv, lod); let b = textureSampleLevel(spSlope2, spSampler, uv, lod);
    p += a.xyz * k; dx += vec3f(b.z, b.x, a.w) * k; dz += vec3f(a.w, b.y, b.w) * k;
  }
  if (sp.c[3].w > 0.5) {
    let uv = (xz - sp.w[3].xy) / sp.c[3].x; let lod = spLod(sp.c[3], spacing); let k = smoothstep(0.0, 1.2, depth0 * sp.c[3].y);
    let a = textureSampleLevel(spDisp3, spSampler, uv, lod); let b = textureSampleLevel(spSlope3, spSampler, uv, lod);
    p += a.xyz * k; dx += vec3f(b.z, b.x, a.w) * k; dz += vec3f(a.w, b.y, b.w) * k;
  }
  let swv = spWake(xz, ocean.p[7].xz);
  if (sp.k[1].w > 0.0) { p = vec3f(xz.x, level, xz.y); dx = vec3f(1.0, 0.0, 0.0); dz = vec3f(0.0, 0.0, 1.0); }
  if (swv.z > 0.0 && sp.k[1].w <= 0.0) {
    let swk = textureSampleLevel(spWakeTex, spSampler, swv.xy, max(log2(max(spacing, 1e-3) / max(sp.k[1].x, 1e-3)), 0.0));
    let sws = swv.z * smoothstep(0.0, 1.2, depth0 * 0.20);
    p.y += swk.x * sws; dx.y += swk.y * sws; dz.y += swk.z * sws;
  }
  let sbv = spBody(xz);
  if (sbv.z > 0.0 && sp.k[1].w <= 0.0) {
    let sbk = textureSampleLevel(spBodyTex, spSampler, sbv.xy, 0.0);
    let sbs = sbv.z * smoothstep(0.0, 1.2, depth0 * 0.20);
    p.y += sbk.x * sbs; dx.y += sbk.y * sbs; dz.y += sbk.z * sbs;
  }
  let ph = fract(t * ocean.p[0].w / 9.0 + 0.15 * sin(xz.x * 0.07 + 1.3) + 0.08 * sin(xz.x * 0.19));
  let surge = smoothstep(0.0, 0.28, ph) * (1.0 - smoothstep(0.28, 1.0, ph));
  p.y += ocean.p[4].w * 0.45 * surge * (1.0 - smoothstep(0.3, 4.0, depth0));
  var out: OceanVertex;
  out.world = p; out.normal = normalize(cross(dz, dx)); out.depth0 = depth0; out.rest = xz;
  out.jacobian = dx.x * dz.z - dx.z * dz.x;
  out.crest = select(0.5, clamp((p.y - level) / (amp * 1.2) * 0.5 + 0.5, 0.0, 1.0), amp > 0.0);
  var clip = ocean.viewProj * vec4f(p, 1.0);
  clip.z = min(clip.z, clip.w * 0.99999);
  out.position = clip;
  return out;
}
//GOSX_REFLECTION
//GOSX_CLOUD_SOURCE
fn oceanSky(d: vec3f) -> vec3f {
  if (ocean.p[26].w == 4.0) { var base = gosxPhysicalSky(d, ocean.p[28], ocean.p[29], vec4f(ocean.p[30].xyz, 2.0), ocean.p[31].x, ocean.p[31].yzw) * ocean.p[24].w; //GOSX_CLOUD_REFLECT
 return base; }
  return mix(ocean.p[25].xyz, select(ocean.p[26].xyz, ocean.p[24].xyz, d.y >= 0.0), abs(d.y)) * ocean.p[24].w;
}
fn oh(q: vec2f) -> f32 { var p = fract(q * vec2f(0.1031, 0.1030)); p += dot(p, p.yx + 33.33); return fract((p.x + p.y) * p.x); }
fn on(p: vec2f) -> f32 {
  let i = floor(p); let f = fract(p); let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(oh(i), oh(i + vec2f(1.0, 0.0)), u.x), mix(oh(i + vec2f(0.0, 1.0)), oh(i + vec2f(1.0, 1.0)), u.x), u.y);
}
fn ob(q: vec2f) -> f32 { var p = q; var v = 0.0; var a = 0.5; for (var i = 0; i < 4; i++) { v += a * on(p); p = p * 2.03 + 17.1; a *= 0.5; } return v; }
fn od(n: vec3f, xz: vec2f, t: f32, wind: vec2f) -> vec3f {
  let detail = 1.0 - smoothstep(40.0, 500.0, length(xz - ocean.p[7].xz));
  let ripple = xz + vec2f(1.5, -1.1) * (on(xz * 0.22 - wind * t * 0.12) - 0.5);
  let pixel = fwidth(ripple); if (detail <= 0.0) { return n; }
  var g = vec2f(0.0); var lambda = 1.7;
  for (var i = 0; i < 6; i++) {
    let ang = f32(i) * 2.39996;
    let D = normalize(wind * 0.65 + vec2f(cos(ang), sin(ang)));
    let k = 6.2831853 / lambda;
    let ph = k * dot(D, ripple) - sqrt(9.81 * k) * t + f32(i) * 1.7;
    let fade = 1.0 - smoothstep(0.6, 2.0, k * dot(abs(D), pixel));
    g += D * (0.035 * pow(0.83, f32(i)) * cos(ph) * fade);
    lambda *= 0.74;
  }
  return normalize(n + vec3f(-g.x, 0.0, -g.y) * detail);
}
@fragment fn fragmentMain(in: OceanVertex) -> @location(0) vec4f {
  let toCam = ocean.p[7].xyz - in.world; let dist = length(toCam); let V = toCam / dist;
  let t = ocean.p[0].z * ocean.p[0].w;
  var sGx = 0.0; var sGz = 0.0; var sXX = 0.0; var sZZ = 0.0; var sXZ = 0.0;
  let wxz = in.rest - sp.m.yz;
  let sFw = fwidth(wxz);
  var sOp = 0.0; var sAlb = 1.0;
  let swv = spWake(in.rest, ocean.p[7].xz);
  var swf = vec4f(0.0); if (sp.k[1].y > 0.5) { swf = textureSample(spWakeTex, spSampler, swv.xy); }
  let sSlick = swv.z * smoothstep(0.04, 0.40, swf.w);
  if (sp.c[0].w > 0.5) {
    let uv = (in.rest - sp.w[0].xy) / sp.c[0].x; let k = smoothstep(0.0, 1.2, in.depth0 * sp.c[0].y);
    let a = textureSample(spDisp0, spSampler, uv); let b = textureSample(spSlope0, spSampler, uv);
    let tier = k * (1.0 - smoothstep(0.5 * sp.c[0].x, 1.5 * sp.c[0].x, dist));
    sGx += b.x * tier; sGz += b.y * tier; sXX += b.z * tier; sZZ += b.w * tier; sXZ += a.w * tier;
  }
  if (sp.c[1].w > 0.5) {
    let uv = (in.rest - sp.w[1].xy) / sp.c[1].x; let k = smoothstep(0.0, 1.2, in.depth0 * sp.c[1].y) * (1.0 - 0.40 * sSlick);
    let a = textureSample(spDisp1, spSampler, uv); let b = textureSample(spSlope1, spSampler, uv);
    let tier = k * (1.0 - smoothstep(0.5 * sp.c[1].x, 1.5 * sp.c[1].x, dist));
    sGx += b.x * tier; sGz += b.y * tier; sXX += b.z * tier; sZZ += b.w * tier; sXZ += a.w * tier;
  }
  if (sp.c[2].w > 0.5) {
    let uv = (in.rest - sp.w[2].xy) / sp.c[2].x; let k = smoothstep(0.0, 1.2, in.depth0 * sp.c[2].y) * (1.0 - 0.85 * sSlick);
    let a = textureSample(spDisp2, spSampler, uv); let b = textureSample(spSlope2, spSampler, uv);
    let tier = k * (1.0 - smoothstep(0.5 * sp.c[2].x, 1.5 * sp.c[2].x, dist));
    sGx += b.x * tier; sGz += b.y * tier; sXX += b.z * tier; sZZ += b.w * tier; sXZ += a.w * tier;
  }
  if (sp.c[3].w > 0.5) {
    let uv = (in.rest - sp.w[3].xy) / sp.c[3].x; let k = smoothstep(0.0, 1.2, in.depth0 * sp.c[3].y) * (1.0 - 0.85 * sSlick);
    let a = textureSample(spDisp3, spSampler, uv); let b = textureSample(spSlope3, spSampler, uv);
    let tier = k;
    sGx += b.x * tier; sGz += b.y * tier; sXX += b.z * tier; sZZ += b.w * tier; sXZ += a.w * tier;
  }
  let swm = swv.z * smoothstep(0.0, 1.2, in.depth0 * 0.20);
  sGx += swf.y * swm * 3.00; sGz += swf.z * swm * 3.00;
  let sbv = spBody(in.rest);
  let sbf = textureSampleLevel(spBodyTex, spSampler, sbv.xy, 0.0);
  let sbm = sbv.z * smoothstep(0.0, 1.2, in.depth0 * 0.20);
  sGx += sbf.y * sbm; sGz += sbf.z * sbm;
  let sJ = (1.0 + sXX) * (1.0 + sZZ) - sXZ * sXZ;
  let sFoamTex = textureSample(spFoam, spSampler, wxz * sp.f.x);
  let sPersist = sFoamTex.r;
  let N = normalize(vec3f(sGz * sXZ - (1.0 + sZZ) * sGx, max(sJ, 0.1), sXZ * sGx - sGz * (1.0 + sXX)));
  let rough = clamp(ocean.p[2].w + 0.6 * length(fwidth(N)) + dist * 0.0003, ocean.p[2].w, 0.5);
  let depth = max(in.world.y - oceanFloor(in.world.xz), 0.0); let sd = oceanShore(in.world.xz);
  let NdV = max(dot(N, V), 1e-3);
  let L = normalize(ocean.p[34].xyz); let sunCol = ocean.p[33].xyz; let ambient = ocean.p[32].xyz;
  let F = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
  var R = reflect(-V, N); R.y = abs(R.y);
  var refl = oceanSky(normalize(R));
  //GOSX_REFLECTION_LOOKUP
  let H = normalize(L + V);
  let NdL = max(dot(N, L), 0.0); let NdH = max(dot(N, H), 0.0);
  let al = rough * rough; let al2 = al * al; let dd = NdH * NdH * (al2 - 1.0) + 1.0;
  let k = al * 0.5; let G = (NdL / (NdL * (1.0 - k) + k)) * (NdV / (NdV * (1.0 - k) + k));
  let Fh = 0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  var spec = min(sunCol * (al2 / (3.14159265 * dd * dd)) * G * Fh / max(4.0 * NdV, 1e-3), vec3f(select(64.0, ocean.p[33].w, ocean.p[33].w > 0.0))); let mR = max(rough * 0.42, 0.02); let mA = mR * mR; let mA2 = mA * mA; let mD = NdH * NdH * (mA2 - 1.0) + 1.0; spec = min(spec + sunCol * (mA2 / (3.14159265 * mD * mD)) * G * Fh / max(4.0 * NdV, 1e-3) * 0.35, vec3f(select(64.0, ocean.p[33].w, ocean.p[33].w > 0.0)));
  //GOSX_SUN_PATH
  let crest = in.crest * in.crest;
  let scatter = ocean.p[3].xyz * (sunCol * (0.18 * pow(clamp(dot(V, -L) * 0.5 + 0.5, 0.0, 1.0), 4.0) + 0.12 * max(dot(N, -L), 0.0)) + ambient * 0.12) * crest;
  let cl = ocean.p[1].w * select(1.0, mix(ocean.p[23].z, 1.0, smoothstep(0.0, ocean.p[23].y * 3.0, sd)), ocean.p[23].x > 0.0);
  let T = exp(-3.0 * depth * 0.5 * (1.0 + 1.0 / max(V.y, 0.08)) / cl);
  let water = mix(ocean.p[2].xyz * exp(-min(depth, cl * 2.5) * vec3f(0.44, 0.15, 0.06) * 0.5 / max(cl, 0.01)) * ambient, ocean.p[1].xyz * ambient + scatter, clamp(1.0 - exp(-depth / (cl * 0.6)), 0.0, 1.0));
  var foam = 0.0;
  if (dist < 6000.0) {
    let fp = in.world.xz + vec2f(t * 0.07, t * 0.035);
    let cells = ob(fp * vec2f(0.65, 1.1)); let lace = smoothstep(0.94, 0.995, 1.0 - abs(2.0 * cells - 1.0));
    let bu = smoothstep(0.32, 0.67, ob(fp * 0.19 + vec2f(3.1)));
    let sNear = 1.0 - smoothstep(0.7 * sp.m.w, sp.m.w, length(in.world.xz - ocean.p[7].xz));
    let sJf = (1.0 + sp.f.y * sXX) * (1.0 + sp.f.y * sZZ) - sp.f.y * sp.f.y * sXZ * sXZ;
    let sStateless = clamp((sp.f.z - sJf) * sp.f.w, 0.0, 1.0) * lace * bu;
    let sKept = smoothstep(0.04, 0.6, sPersist) * (0.55 + 0.45 * lace);
    foam = mix(sStateless, sKept, sNear) * mix(0.72, 1.0, smoothstep(0.15, 0.75, sJf)) * mix(0.82, 1.0, lace);
    let sDen = mix(smoothstep(0.1, 0.9, swf.w) * swv.z, sFoamTex.b, sNear);
    let sFade = 1.0 - smoothstep(120.0, 700.0, dist);
    var sStr=.4;if(sDen>.02&&sFade>.001){sStr=mix(.4,spLace(wxz, t, sFw),sFade);}
    sStr *= mix(0.55, 1.0, smoothstep(0.1, 0.6, sDen));
    let sThin = smoothstep(0.02, 0.5, sDen); let sBody = smoothstep(0.5, 1.0, sDen);
    sOp = sThin * mix(0.12 + 0.30 * sStr, 0.32 + 0.30 * sStr, sBody);
    sOp *= (1.0 - smoothstep(1500.0, 6000.0, dist)) * min(ocean.p[3].w, 1.0);
    sAlb = mix(0.8, 1.0, sStr);
    if (ocean.p[6].z > 0.5) {
      let ph = fract(t / 9.0 + 0.15 * sin(in.world.x * 0.07 + 1.3) + 0.08 * sin(in.world.x * 0.19));
      let bd = mix(1.6, 0.25, smoothstep(0.0, 0.28, ph));
      let breaker = exp(-pow((in.depth0 - bd) / 0.16, 2.0)) * (1.0 - smoothstep(0.28, 0.6, ph));
      let edge = (1.0 - smoothstep(0.0, 0.1, depth)) * smoothstep(0.002, 0.03, depth);
      let wash = (1.0 - smoothstep(0.2, 1.2, in.depth0)) * (1.0 - smoothstep(0.25, 0.95, ph)) * 0.18;
      foam = max(foam, (breaker * (0.3 + 0.7 * lace) + edge * lace + wash * lace) * bu * 1.6); if (ocean.p[23].x > 0.0) { foam = max(foam, (1.0 - smoothstep(0.0, ocean.p[23].y, sd)) * smoothstep(-0.5, 0.25, sd) * (0.45 + 0.55 * lace) * bu * 1.4); }
    }
    foam = clamp(foam * ocean.p[3].w, 0.0, 1.0) * (1.0 - smoothstep(1500.0, 6000.0, dist));
  }
  let fl = ocean.p[4].xyz * (ambient * 1.4 + sunCol * 0.2 * max(dot(N, L), 0.0) + vec3f(0.05));
  var color = water * (1.0 - T) * (1.0 - F) + refl * F + spec;
  var alpha = 1.0 - T * (1.0 - F);
  let sAer = swv.z * smoothstep(0.45, 1.0, swf.w);
  let sTurq = vec3f(0.05, 0.42, 0.44) * (ambient * 0.9 + sunCol * 0.05);
  color = mix(color, sTurq, sAer * 0.30 * (1.0 - foam)); alpha = mix(alpha, 1.0, sAer * 0.5);
  color = mix(color, fl, foam); alpha = mix(alpha, 1.0, foam);
  let sBf = smoothstep(0.02, 0.9, sbf.w) * sbm;
  if (sBf > 0.0) { sOp = max(sOp, sBf * (0.45 + 0.55 * smoothstep(0.1, 0.8, spLace(wxz, t, sFw))) * 0.75); }
  let sSun = smoothstep(0.0, 0.55, dot(N, L));
  let sWfl = fl * mix(vec3f(0.66, 0.76, 0.9), vec3f(1.0), sSun) * sAlb + ocean.p[4].xyz * sunCol * 0.2 * max(dot(N, L), 0.0) * sAlb;
  color = mix(color, sWfl, sOp) + spec * sOp * 0.25; alpha = mix(alpha, 1.0, sOp);
  let sf = select(1.0, smoothstep(0.0, 0.04, depth), ocean.p[6].z > 0.5);
  let hz = normalize(vec3f(-V.x, 0.001, -V.z));
  let fog = max(1.0 - exp(-dist / (ocean.p[0].y * 0.25)), smoothstep(0.7, 0.98, dist / ocean.p[0].y));
  color = mix(color, oceanSky(hz), fog); alpha = mix(alpha, 1.0, fog);
  if (sf <= 0.0) { discard; } color *= sf; alpha *= sf;
  if (ocean.p[7].w == 0.0) {
    color = gosxEncodeSRGB(color / max(alpha, 1e-4)) * alpha;
  }
  color = min(color, vec3f(65000.0));
  if (sp.k[1].w > 0.0) { let hh = clamp(swf.x / sp.k[1].w, -1.0, 1.0); color = select(vec3f(0.25), select(mix(vec3f(1.0), vec3f(1.0, 0.15, 0.1), hh), mix(vec3f(1.0), vec3f(0.1, 0.3, 1.0), -hh), hh < 0.0), swv.z > 0.0); alpha = 1.0; }
  return vec4f(color, alpha);
}
const WAKE_EDGE_CELLS: f32 = 8.0;
struct OceanSpec { c: array<vec4f, 4>, f: vec4f, m: vec4f, w: array<vec4f, 4>, k: array<vec4f, 2>, b: vec4f };
@group(1) @binding(0) var<uniform> sp: OceanSpec;
@group(1) @binding(1) var spSampler: sampler;
@group(1) @binding(2) var spDisp0: texture_2d<f32>;
@group(1) @binding(3) var spDisp1: texture_2d<f32>;
@group(1) @binding(4) var spDisp2: texture_2d<f32>;
@group(1) @binding(5) var spDisp3: texture_2d<f32>;
@group(1) @binding(6) var spSlope0: texture_2d<f32>;
@group(1) @binding(7) var spSlope1: texture_2d<f32>;
@group(1) @binding(8) var spSlope2: texture_2d<f32>;
@group(1) @binding(9) var spSlope3: texture_2d<f32>;
@group(1) @binding(10) var spFoam: texture_2d<f32>;
@group(1) @binding(11) var spWakeTex: texture_2d<f32>;
@group(1) @binding(12) var spBodyTex: texture_2d<f32>;
fn spBody(rest: vec2f) -> vec3f {
  let uv = (rest - sp.b.xy) / max(sp.b.z, 1e-3);
  let edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  return vec3f(uv, smoothstep(0.0, 0.05, edge) * sp.b.w);
}
fn spWake(rest: vec2f, cam: vec2f) -> vec3f {
  let r = (rest - cam - sp.k[0].xy) / max(sp.k[1].x, 1e-3);
  let edge = min(min(r.x, sp.k[1].z - r.x), min(r.y, sp.k[1].z - r.y));
  return vec3f((r + sp.k[0].zw) / sp.k[1].z, smoothstep(0.0, WAKE_EDGE_CELLS, edge) * sp.k[1].y);
}
fn spLod(c: vec4f, spacing: f32) -> f32 { return max(log2(max(spacing, 1e-3) * c.z / c.x), 0.0); }

fn spLine(p: vec2f, sc: f32, w: f32, pw: f32, mean: f32, fw: vec2f) -> f32 {
  var q = p * sc; q += 0.8 * (vec2f(on(q * 0.8 + vec2f(3.1)), on(q * 0.8 + vec2f(9.7))) - vec2f(0.5));
  let i = floor(q); let f = fract(q); var d1 = 8.0; var d2 = 8.0;
  for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) {
    let g = vec2f(f32(x), f32(y)); let c = i + g; let r = g + vec2f(oh(c), oh(c + vec2f(37.7, 11.3))) - f;
    let d = dot(r, r); if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
  } }
  let line = pow(1.0 - smoothstep(0.0, w, sqrt(d2) - sqrt(d1)), pw);
  return mix(mean, line, 1.0 - smoothstep(0.35, 0.9, length(fw) * sc));
}
fn spStrand(q: vec2f, o: vec2f, fw: vec2f) -> f32 {
  let a = spLine(q + o, 3.3, 0.65, 2.2, 0.22, fw); let b = spLine(q + o * 1.7, 1.1, 0.12, 1.0, 0.15, fw); let c = spLine(q + o * 0.6, 0.4, 0.09, 1.0, 0.11, fw);
  return 1.0 - (1.0 - 0.5 * a) * (1.0 - 0.6 * b) * (1.0 - 0.4 * c);
}
fn spLace(p: vec2f, t: f32, fw: vec2f) -> f32 {
  let q = p + 0.7 * (vec2f(on(p * 0.55 + vec2f(t * 0.13, 3.1)), on(p * 0.55 + vec2f(8.7, -t * 0.11))) - vec2f(0.5));
  let k = floor(t / 4.0);
  return mix(spStrand(q, vec2f(17.3, 5.1) * k, fw), spStrand(q, vec2f(17.3, 5.1) * (k + 1.0), fw), smoothstep(0.0, 1.0, fract(t / 4.0)));
}
