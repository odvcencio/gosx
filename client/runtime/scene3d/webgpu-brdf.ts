// WebGPU standard-lighting BRDF, the twin of the WebGL2 BRDF module: keep
// their math identical. The GGX lobe, Smith visibility, Schlick Fresnel and
// the rect-area light live here, plus multiple-scattering energy (Fdez-Aguera
// 2019), clear coat with roughness/normal perturbation, Charlie/Estevez-Kulla
// sheen with directional albedo conservation, Belcour-Barla thin-film
// iridescence, and Burley/Heitz tangent-frame anisotropic GGX.
//
// Rectangular emitters use the identity transform for diffuse and the
// fitted GGX transform for specular. While the optional table loads, the
// highlight uses a representative point.
//
// Samples use explicit LOD: a coat or an ambient branch can follow a
// per-pixel early return, which WGSL treats as non-uniform control flow.
const WGSL_BRDF = `
const gosxUseAnisotropy: bool = true;
const gosxUseRectArea: bool = true;
// Heights run white (top) to black (bottom). Trace in normalized layer
// depth, using the original pixel footprint even when adjacent rays exit
// on different layers. The source is uniform across each draw.
fn gosxDepthAt(uv: vec2f, dx: vec2f, dy: vec2f, source: u32) -> f32 {
    if (source == 1u) { return 1.0 - textureSampleGrad(roughnessTex, roughnessSamp, uv, dx, dy).a; }
    if (source == 2u) { return 1.0 - textureSampleGrad(roughnessTex, roughnessSamp, uv, dx, dy).r; }
    if (source == 3u) { return 1.0 - textureSampleGrad(metalnessTex, metalnessSamp, uv, dx, dy).r; }
    if (source == 4u) { return 1.0 - textureSampleGrad(emissiveTex, emissiveSamp, uv, dx, dy).r; }
    if (source == 6u) { return 1.0 - textureSampleGrad(normalTex, normalSamp, uv, dx, dy).r; }
    if (source == 7u) { return 1.0 - gosxLobeMap(7, uv).r; }
    return 1.0 - textureSampleGrad(occlusionTex, occlusionSamp, uv, dx, dy).r;
}
fn gosxToSurface(v: vec3f, t: vec3f, b: vec3f, n: vec3f, side: f32) -> vec3f {
    let lengths = max(vec3f(dot(t,t), dot(b,b), dot(n,n)), vec3f(1e-8));
    return vec3f(dot(v,t), side*dot(v,b), side*dot(v,n)) * inverseSqrt(lengths);
}
fn gosxParallax(uv: vec2f, dx: vec2f, dy: vec2f, view: vec3f, source: u32, scale: f32) -> vec3f {
    if (view.z <= 0.0) { return vec3f(uv, 0.0); }
    let layers = ceil(mix(28.0, 8.0, min(view.z, 1.0)));
    let step = vec3f(-view.xy * (scale / max(view.z, 0.15)), 1.0) / layers;
    var pos = vec3f(uv, 0.0);
    var gap = gosxDepthAt(uv, dx, dy, source);
    for (var i = 0; i < 28 && gap > 0.0; i++) {
        let last = gap;
        pos += step;
        gap = gosxDepthAt(pos.xy, dx, dy, source) - pos.z;
        if (gap <= 0.0) { return pos + step * (gap / max(last - gap, 1e-6)); }
    }
    return pos;
}
fn gosxReliefShadow(hit: vec3f, dx: vec2f, dy: vec2f, light: vec3f, source: u32, scale: f32) -> f32 {
    if (hit.z < 0.02 || light.z <= 0.0) { return 1.0; }
    let step = vec3f(light.xy * (scale / max(light.z, 0.15)), -1.0) * (hit.z / 6.0);
    var visible = 1.0;
    for (var i = 1; i < 6; i++) {
        let ray = hit + f32(i) * step;
        let above = ray.z - gosxDepthAt(ray.xy, dx, dy, source);
        visible = min(visible, 1.0 - smoothstep(0.025, 0.12, above));
        if (visible <= 0.0) { break; }
    }
    return visible;
}

var<private> gosxCoatNormal: vec3f = vec3f(0.0, 1.0, 0.0);
var<private> gosxAnisoT: vec3f = vec3f(1.0, 0.0, 0.0);
var<private> gosxAnisoB: vec3f = vec3f(0.0, 0.0, 1.0);
var<private> gosxAnisoStrength: f32 = 0.0;
// Model tables are 64 x 64 x 4 RGBA16F. Keep the 16 sampled textures
// available to the stock material and use explicit trilinear interpolation.
@group(1) @binding(22) var<storage, read> gosxBRDFTable: array<vec2u>;
var<private> gosxHasNeuralBRDF: bool;
fn gosxBRDFTexel(i: u32) -> vec3f {
    let texel = gosxBRDFTable[i];
    return vec3f(unpack2x16float(texel.x), unpack2x16float(texel.y).x);
}
fn gosxBRDFSlice(i: u32, xy: vec2f) -> vec3f {
    return mix(mix(gosxBRDFTexel(i), gosxBRDFTexel(i+1u), xy.x),
               mix(gosxBRDFTexel(i+64u), gosxBRDFTexel(i+65u), xy.x), xy.y);
}
fn gosxLearnedLobe(NoH: f32, NoV: f32, roughness: f32) -> vec3f {
    let point = vec3f(NoH, NoV, (roughness - 0.06) / 0.90);
    let grid = clamp(point * vec3f(64.0, 64.0, 4.0) - 0.5, vec3f(0.0), vec3f(63.0, 63.0, 3.0));
    let cell = min(vec3u(grid), vec3u(62u,62u,2u));
    let t = grid - vec3f(cell);
    let index = cell.x + cell.y*64u + cell.z*4096u;
    return mix(gosxBRDFSlice(index,t.xy), gosxBRDFSlice(index+4096u,t.xy),t.z);
}
var<private> gosxSheenColor: vec3f = vec3f(0.0);
var<private> gosxSheenRoughness: f32 = 0.5;
var<private> gosxSheenLambdaABCD: vec4f = vec4f(0.0);
var<private> gosxSheenLambdaELhalf: vec2f = vec2f(0.0);

fn distributionGGX(N: vec3f, H: vec3f, roughness: f32) -> f32 {
    let a = max(roughness * roughness, 0.0016);
    let a2 = a * a;
    let NdotH = clamp(dot(N, H), 0.0, 1.0);
    let denom = (1.0 - NdotH * NdotH) + NdotH * NdotH * a2;
    return a2 / (PI * denom * denom);
}
fn vSmithGGXCorrelated(NdotV: f32, NdotL: f32, roughness: f32) -> f32 {
    let a = roughness * roughness; let a2 = a * a;
    let lv = NdotL * sqrt(NdotV * NdotV * (1.0 - a2) + a2);
    let ll = NdotV * sqrt(NdotL * NdotL * (1.0 - a2) + a2);
    return 0.5 / max(lv + ll, 0.00001);
}
fn gosxPow5(x: f32) -> f32 {
    let xx = x * x;
    return xx * xx * x;
}
fn fresnelSchlick(cosTheta: f32, F0: vec3f, F90: f32) -> vec3f {
    return F0 + (vec3f(F90) - F0) * gosxPow5(clamp(1.0 - cosTheta, 0.0, 1.0));
}
fn fresnelSchlickRoughness(cosTheta: f32, F0: vec3f, F90: f32, roughness: f32) -> vec3f {
    return F0 + (max(vec3f(1.0 - roughness) * F90, F0) - F0) * gosxPow5(clamp(1.0 - cosTheta, 0.0, 1.0));
}
fn gosxHalfVector(N: vec3f, V: vec3f, L: vec3f) -> vec3f {
    let vl = V + L;
    let vlLen = length(vl);
    return select(N, vl / max(vlLen, 1e-5), vlLen > 1e-5);
}
fn gosxAnisotropicGGX(N: vec3f, V: vec3f, L: vec3f, T: vec3f, B: vec3f, roughness: f32, anisotropyStrength: f32, H: vec3f) -> f32 {
    let a = roughness * roughness;
    let s = clamp(anisotropyStrength, 0.0, 1.0);
    let at = max(mix(a, 1.0, s * s), 0.0016);
    let ab = max(a, 0.0016);
    let ToH = dot(T, H); let BoH = dot(B, H); let NoH = max(dot(N, H), 0.0);
    let q = vec3f(ToH / at, BoH / ab, NoH);
    let q2 = max(dot(q, q), 1e-6);
    let D = 1.0 / (PI * at * ab * q2 * q2);
    let NoV = max(dot(N, V), 0.0001);
    let NoL = max(dot(N, L), 0.0001);
    let lambdaV = NoL * length(vec3f(at * dot(T, V), ab * dot(B, V), NoV));
    let lambdaL = NoV * length(vec3f(at * dot(T, L), ab * dot(B, L), NoL));
    let Vis = 0.5 / max(lambdaV + lambdaL, 0.00001);
    return D * Vis;
}
fn gosxAnisoBentNormal(N: vec3f, V: vec3f, B: vec3f, roughness: f32, anisotropyStrength: f32) -> vec3f {
    let s = clamp(anisotropyStrength, 0.0, 1.0);
    if (s <= 0.0001 || !gosxUseAnisotropy) { return N; }
    let anisoDir = cross(B, V);
    if (dot(anisoDir, anisoDir) < 1e-6) { return N; }
    let bentT = cross(anisoDir, B);
    if (dot(bentT, bentT) < 1e-6) { return N; }
    let weight = s * clamp(1.0 - roughness, 0.0, 1.0);
    return normalize(mix(N, normalize(bentT), weight));
}
fn gosxSheenLambdaSetup(alphaG: f32) { // Cache fitted coefficients per fragment.
    let w = (1.0 - alphaG) * (1.0 - alphaG);
    gosxSheenLambdaABCD = vec4f(mix(21.5473, 25.3245, w), mix(3.82987, 3.32435, w), mix(0.19823, 0.16801, w), mix(-1.97760, -1.27393, w));
    let e = mix(-4.32054, -4.85967, w);
    let lhalf = gosxSheenLambdaABCD.x / (1.0 + gosxSheenLambdaABCD.y * pow(0.5, gosxSheenLambdaABCD.z)) + gosxSheenLambdaABCD.w * 0.5 + e;
    gosxSheenLambdaELhalf = vec2f(e, lhalf);
}
fn gosxSheenLambda(x: f32) -> f32 {
    let u = min(x, 1.0 - x);
    let lu = gosxSheenLambdaABCD.x / (1.0 + gosxSheenLambdaABCD.y * pow(max(u, 0.0001), gosxSheenLambdaABCD.z)) + gosxSheenLambdaABCD.w * u + gosxSheenLambdaELhalf.x;
    return exp(select(2.0 * gosxSheenLambdaELhalf.y - lu, lu, x < 0.5));
}
fn gosxSheenLobe(N: vec3f, V: vec3f, L: vec3f, H: vec3f, sheenColor: vec3f, sheenRoughness: f32, viewLambda: f32) -> vec3f {
    let r = clamp(sheenRoughness, 0.07, 1.0);
    let alphaG = r * r;
    let invR = 1.0 / alphaG;
    let NdotH = clamp(dot(N, H), 0.0, 1.0);
    let NdotV = max(dot(N, V), 0.0001);
    let NdotL = max(dot(N, L), 0.0001);
    let cos2h = NdotH * NdotH;
    let sin2h = max(1.0 - cos2h, 0.0078125);
    var distributionPower: f32;
    if (invR == 4.0) { distributionPower = sin2h * sin2h; }
    else { distributionPower = pow(sin2h, invR * 0.5); }
    let D = (2.0 + invR) * distributionPower / (2.0 * PI);
    let vis = 1.0 / ((1.0 + viewLambda + gosxSheenLambda(NdotL)) * max(4.0 * NdotV * NdotL, 0.0001));
    return sheenColor * (D * vis);
}
fn gosxSheenAlbedoFit(sheenRoughness: f32) -> vec3f {
    let r = clamp(sheenRoughness, 0.07, 1.0);
    let a = mix(0.008, 0.32, r * r);
    let b = mix(0.92, 0.56, sqrt(r));
    return vec3f(a, b - a, mix(5.0, 1.6, r));
}
fn gosxSheenAlbedoAt(NoV: f32, fit: vec3f) -> f32 {
    let c = 1.0 - clamp(NoV, 0.0, 1.0);
    return clamp(fit.x + fit.y * pow(c, fit.z), 0.0, 1.0);
}
fn gosxSheenAlbedo(NoV: f32, sheenRoughness: f32) -> f32 {
    return gosxSheenAlbedoAt(NoV, gosxSheenAlbedoFit(sheenRoughness));
}
fn gosxIorToF0(eta1: f32, eta2: f32) -> f32 {
    let r = (eta2 - eta1) / max(eta2 + eta1, 0.0001);
    return r * r;
}
fn gosxIorToF0Vec3(eta1: vec3f, eta2: f32) -> vec3f {
    let r = (eta1 - vec3f(eta2)) / max(eta1 + vec3f(eta2), vec3f(0.0001));
    return r * r;
}
fn gosxF0ToIor(f0: vec3f) -> vec3f {
    let s = sqrt(clamp(f0, vec3f(0.0), vec3f(0.9999)));
    return (vec3f(1.0) + s) / max(vec3f(1.0) - s, vec3f(0.0001));
}
fn gosxEvalSensitivity(opd: f32, shift: vec3f) -> vec3f {
    let phase = 2.0 * PI * opd * 1.0e-9;
    let val = vec3f(5.4856e-13, 4.4201e-13, 5.2481e-13);
    let pos = vec3f(1.6810e+06, 1.7953e+06, 2.2084e+06);
    let vr = vec3f(4.3278e+09, 9.3046e+09, 6.6121e+09);
    var xyz = val * sqrt(2.0 * PI * vr) * cos(pos * phase + shift) * exp(-vr * phase * phase);
    xyz.x += 9.7470e-14 * sqrt(2.0 * PI * 4.5282e+09) * cos(2.2399e+06 * phase + shift.x) * exp(-4.5282e+09 * phase * phase);
    xyz = (xyz / 1.0685e-7) * vec3f(0.95047, 1.0, 1.08883);
    let xyzToRgb = mat3x3f(
        vec3f(3.2404542, -0.9692660, 0.0556434),
        vec3f(-1.5371385, 1.8760108, -0.2040259),
        vec3f(-0.4985314, 0.0415560, 1.0572252)
    );
    return xyzToRgb * xyz;
}
fn gosxThinFilm(outsideIOR: f32, eta2: f32, thinFilmThickness: f32, baseF0: vec3f, cosTheta1: f32) -> vec3f {
    let filmIOR = max(eta2, 1.0);
    let sinTheta2Sq = (outsideIOR / filmIOR) * (outsideIOR / filmIOR) * max(1.0 - cosTheta1 * cosTheta1, 0.0);
    let cosTheta2Sq = 1.0 - sinTheta2Sq;
    if (cosTheta2Sq <= 0.0) { return vec3f(1.0); }
    let cosTheta2 = sqrt(cosTheta2Sq);
    let R0 = gosxIorToF0(outsideIOR, filmIOR);
    let R12 = R0 + (1.0 - R0) * pow(clamp(1.0 - cosTheta1, 0.0, 1.0), 5.0);
    let T121 = 1.0 - R12;
    let phi12 = select(0.0, PI, filmIOR < outsideIOR);
    let phi21 = PI - phi12;
    let baseIOR = gosxF0ToIor(baseF0);
    let R1 = gosxIorToF0Vec3(baseIOR, filmIOR);
    let R23 = fresnelSchlick(cosTheta2, R1, 1.0);
    let phi23 = vec3f(
        select(0.0, PI, baseIOR.x < filmIOR),
        select(0.0, PI, baseIOR.y < filmIOR),
        select(0.0, PI, baseIOR.z < filmIOR)
    );
    let opd = 2.0 * filmIOR * max(thinFilmThickness, 0.0) * cosTheta2;
    let phi = vec3f(phi21) + phi23;
    let R123 = clamp(vec3f(R12) * R23, vec3f(1e-5), vec3f(0.9999));
    let r123 = sqrt(R123);
    let Rs = (T121 * T121) * R23 / (vec3f(1.0) - R123);
    var I = vec3f(R12) + Rs;
    var Cm = Rs - vec3f(T121);
    for (var m = 1; m <= 2; m++) {
        Cm *= r123;
        let Sm = 2.0 * gosxEvalSensitivity(f32(m) * opd, f32(m) * phi);
        I += Cm * Sm;
    }
    return clamp(I, vec3f(0.0), vec3f(1.0));
}
fn ltcEdgeVectorFormFactor(v1: vec3f, v2: vec3f) -> vec3f {
    let x = dot(v1, v2);
    let y = abs(x);
    let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
    let b = 3.4175940 + (4.1616724 + y) * y;
    let v = a / b;
    var thetaSinTheta = 0.5 * inverseSqrt(max(1.0 - x * x, 0.0000001)) - v;
    if (x > 0.0) {
        thetaSinTheta = v;
    }
    // The rectangle winds toward the shaded point. Integrate its projected
    // solid angle in the receiver's frame, whose positive axis faces the light.
    return cross(v2, v1) * thetaSinTheta;
}
fn ltcClippedSphereFormFactor(f: vec3f) -> f32 {
    let l = length(f);
    return max((l * l + f.z) / (l + 1.0), 0.0);
}
fn rectAreaFormFactor(N: vec3f, P: vec3f, halfWidth: vec3f, halfHeight: vec3f, center: vec3f) -> f32 {
    let rect0 = center + halfWidth - halfHeight;
    let rect1 = center - halfWidth - halfHeight;
    let rect2 = center - halfWidth + halfHeight;
    let rect3 = center + halfWidth + halfHeight;
    let lightNormal = cross(rect1 - rect0, rect3 - rect0);
    if (dot(lightNormal, P - rect0) < 0.0) {
        return 0.0;
    }
    var helper = vec3f(0.0, 0.0, 1.0);
    if (abs(N.z) > 0.999) {
        helper = vec3f(1.0, 0.0, 0.0);
    }
    let T1 = normalize(cross(helper, N));
    let T2 = cross(N, T1);
    let basis = transpose(mat3x3f(T1, T2, N));
    let c0 = normalize(basis * (rect0 - P));
    let c1 = normalize(basis * (rect1 - P));
    let c2 = normalize(basis * (rect2 - P));
    let c3 = normalize(basis * (rect3 - P));
    var edges = ltcEdgeVectorFormFactor(c0, c1);
    edges = edges + ltcEdgeVectorFormFactor(c1, c2);
    edges = edges + ltcEdgeVectorFormFactor(c2, c3);
    edges = edges + ltcEdgeVectorFormFactor(c3, c0);
    return ltcClippedSphereFormFactor(edges);
}
// Each entry stores the four fitted inverse-matrix coefficients and
// the two amplitude terms as half floats. Four reads give bilinear
// interpolation without consuming a material sampler or texture slot.
@group(0) @binding(20) var<storage, read> rectLTCTable: array<vec4u>;
struct RectLTCFit { inverse: vec4f, amplitude: vec2f, };
fn rectLTCFetch(idx: u32) -> RectLTCFit {
    let entry = rectLTCTable[idx];
    return RectLTCFit(vec4f(unpack2x16float(entry.x), unpack2x16float(entry.y)), unpack2x16float(entry.z));
}
fn rectLTCMix(a: RectLTCFit, b: RectLTCFit, t: f32) -> RectLTCFit {
    return RectLTCFit(mix(a.inverse, b.inverse, t), mix(a.amplitude, b.amplitude, t));
}
fn rectLTCFit(NoV: f32, roughness: f32) -> RectLTCFit {
    let uv = vec2f(sqrt(1.0 - clamp(NoV, 0.001, 1.0)), clamp(roughness, 0.02, 1.0)) * 63.0;
    let p = min(vec2u(uv), vec2u(62u));
    let f = uv - vec2f(p);
    let idx = p.y * 64u + p.x;
    let lo = rectLTCMix(rectLTCFetch(idx), rectLTCFetch(idx + 1u), f.x);
    let hi = rectLTCMix(rectLTCFetch(idx + 64u), rectLTCFetch(idx + 65u), f.x);
    return rectLTCMix(lo, hi, f.y);
}
fn rectLTCSpecular(N: vec3f, V: vec3f, NoV: f32, roughness: f32, D: vec3f, W: vec3f, H: vec3f, F0: vec3f, F90: vec3f) -> vec3f {
    let fit = rectLTCFit(NoV, roughness);
    let k = fit.inverse;
    let mInv = mat3x3f(vec3f(k.x, 0, k.w), vec3f(0, k.z, 0), vec3f(k.y, 0, 1));
    var tangent = V - N * dot(N, V);
    if (dot(tangent, tangent) < 1e-8) {
        tangent = cross(select(vec3f(0,0,1), vec3f(1,0,0), abs(N.z) > 0.999), N);
    }
    let T = normalize(tangent);
    let basis = mInv * transpose(mat3x3f(T, cross(N, T), N));
    let v0 = normalize(basis * (D + W - H));
    let v1 = normalize(basis * (D - W - H));
    let v2 = normalize(basis * (D - W + H));
    let v3 = normalize(basis * (D + W + H));
    let edges = ltcEdgeVectorFormFactor(v0, v1) + ltcEdgeVectorFormFactor(v1, v2)
              + ltcEdgeVectorFormFactor(v2, v3) + ltcEdgeVectorFormFactor(v3, v0);
    let amplitude = F0 * fit.amplitude.x + (F90 - F0) * fit.amplitude.y;
    return amplitude * ltcClippedSphereFormFactor(edges);
}
fn rectAreaRepresentativePoint(P: vec3f, N: vec3f, V: vec3f, center: vec3f, halfWidth: vec3f, halfHeight: vec3f, planeNormal: vec3f) -> vec3f {
    let R = reflect(-V, N);
    var hit = center;
    let denom = dot(planeNormal, R);
    if (abs(denom) > 0.00001) {
        let t = dot(planeNormal, center - P) / denom;
        if (t > 0.0) {
            hit = P + R * t;
        }
    }
    let wLen = max(length(halfWidth), 0.00001);
    let hLen = max(length(halfHeight), 0.00001);
    let wDir = halfWidth / wLen;
    let hDir = halfHeight / hLen;
    let offset = hit - center;
    let u = clamp(dot(offset, wDir), -wLen, wLen);
    let v = clamp(dot(offset, hDir), -hLen, hLen);
    return center + wDir * u + hDir * v;
}
fn rectAreaLightRadiance(light: Light, P: vec3f, N: vec3f, V: vec3f, albedo: vec3f, roughness: f32, metalness: f32, F0: vec3f, F90: f32, NoV: f32) -> vec3f {
    let center = light.position.xyz;
    let halfWidth = light.areaHalfWidth.xyz;
    let halfHeight = light.areaHalfHeight.xyz;
    let formFactor = rectAreaFormFactor(N, P, halfWidth, halfHeight, center);
    if (formFactor <= 0.0) {
        return vec3f(0.0);
    }
    let radiance = light.color.rgb * light.direction.w;
    var out = albedo * (1.0 - metalness) * radiance * formFactor;
    if (arrayLength(&rectLTCTable) == 4096u && gosxAnisoStrength <= 0.0001) {
        let spec = radiance * rectLTCSpecular(N, V, NoV, roughness, center - P, halfWidth, halfHeight, F0, vec3f(F90));
        gosxSpecularRadiance += spec;
        return out + spec;
    }
    let repPoint = rectAreaRepresentativePoint(P, N, V, center, halfWidth, halfHeight, light.direction.xyz);
    let toRep = repPoint - P;
    let repDist = length(toRep);
    let L = toRep / max(repDist, 0.0001);
    let NdotL = max(dot(N, L), 0.0);
    if (NdotL > 0.0) {
        let H = gosxHalfVector(N, V, L);
        var specTerm: f32;
        if (gosxUseAnisotropy && gosxAnisoStrength > 0.0001) { specTerm = gosxAnisotropicGGX(N, V, L, gosxAnisoT, gosxAnisoB, roughness, gosxAnisoStrength, H); }
        else { specTerm = distributionGGX(N, H, roughness) * vSmithGGXCorrelated(NoV, NdotL, roughness); }
        let F = fresnelSchlick(clamp(dot(H, V), 0.0, 1.0), F0, F90);
        let brdf = specTerm * F;
        out = out + radiance * brdf * formFactor;
        gosxSpecularRadiance += radiance * brdf * formFactor;
    }
    return out;
}
struct GosxLayer { energy: vec3f, coat: f32, coatRoughness: f32, dfg: vec2f, sheenViewLambda: f32, sheenViewAlbedo: f32, smithA2: f32, smithViewSqrt: f32, sheenFit: vec3f };
struct GosxLit { color: vec3f, specular: vec3f };
fn gosxDFGApprox(NoV: f32, roughness: f32) -> vec2f {
    let r = roughness * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
    let a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
    return vec2f(-1.04, 1.04) * a004 + r.zw;
}
fn gosxDFG(NoV: f32, roughness: f32) -> vec2f {
    if (env.hasIBL == 1u) { return textureSampleLevel(iblBRDFLUT, iblSampler, vec2f(NoV, roughness), 0.0).rg; }
    return gosxDFGApprox(NoV, roughness);
}
fn gosxLayerSetup(NoV: f32, roughness: f32, F0: vec3f, coat: f32, coatRoughness: f32) -> GosxLayer {
    let dfg = gosxDFG(NoV, roughness);
    let a = roughness * roughness; let a2 = a * a;
    let smithViewSqrt = sqrt(NoV * NoV * (1.0 - a2) + a2);
    var sheenViewLambda: f32 = 0.0;
    var sheenViewAlbedo: f32 = 0.0;
    var sheenFit: vec3f = vec3f(0.0);
    if (max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z)) > 0.0001) {
        let r = clamp(gosxSheenRoughness, 0.07, 1.0);
        gosxSheenLambdaSetup(r * r);
        sheenViewLambda = gosxSheenLambda(max(NoV, 0.0001));
        sheenFit = gosxSheenAlbedoFit(gosxSheenRoughness);
        sheenViewAlbedo = gosxSheenAlbedoAt(NoV, sheenFit);
    }
    return GosxLayer(vec3f(1.0) + F0 * (1.0 / max(dfg.x + dfg.y, 0.05) - 1.0), clamp(coat, 0.0, 1.0), clamp(coatRoughness, 0.04, 1.0), dfg, sheenViewLambda, sheenViewAlbedo, a2, smithViewSqrt, sheenFit);
}
fn gosxSetupLobes(
    geoN: vec3f, N: vec3f, baseT: vec3f, baseB: vec3f, uv: vec2f,
    coatRoughness: f32, coatNormalScale: f32,
    sheenRoughness: f32, sheenColor: vec3f, surfaceSheen: f32,
    iriMin: f32, iriMax: f32,
    aniso: f32, anisoRot: f32,
    surfaceTransmission: f32, lobeMask: u32
) -> vec3f {
    var cr = coatRoughness;
    if ((lobeMask & 1u) != 0u) { cr = cr * gosxLobeMap(0, uv).g; }
    var clearcoatNormal = geoN;
    if ((lobeMask & 2u) != 0u) {
        var cm = gosxLobeMap(1, uv).rgb * 2.0 - 1.0;
        cm = vec3f(cm.xy * coatNormalScale, cm.z);
        clearcoatNormal = normalize(mat3x3f(baseT, baseB, geoN) * cm);
    }
    gosxCoatNormal = clearcoatNormal;
    var sc = sheenColor;
    if (surfaceSheen > 0.0001 && max(sc.x, max(sc.y, sc.z)) <= 0.0001) { sc = vec3f(surfaceSheen); }
    if ((lobeMask & 4u) != 0u) {
        let srgb = gosxLobeMap(2, uv).rgb;
        sc *= select(pow((srgb + vec3f(0.055)) / 1.055, vec3f(2.4)), srgb / 12.92, srgb <= vec3f(0.04045));
    }
    var sr = sheenRoughness;
    if ((lobeMask & 8u) != 0u) { sr = clamp(sr * gosxLobeMap(3, uv).a, 0.07, 1.0); }
    gosxSheenColor = sc;
    gosxSheenRoughness = sr;
    var iriThick = iriMax;
    if ((lobeMask & 16u) != 0u) { iriThick = mix(iriMin, iriMax, gosxLobeMap(4, uv).g); }
    gosxAnisoStrength = abs(aniso);
    if (gosxUseAnisotropy && (gosxAnisoStrength > 0.0 || (lobeMask & 32u) != 0u)) {
        let tOrtho = normalize(baseT - N * dot(N, baseT));
        let bOrtho = cross(N, tOrtho) * select(-1.0, 1.0, dot(cross(N, baseT), baseB) >= 0.0);
        let rot = anisoRot + select(0.0, PI * 0.5, aniso < 0.0);
        var dir = vec2f(cos(rot), sin(rot));
        if ((lobeMask & 32u) != 0u) {
            let am = gosxLobeMap(5, uv).rgb;
            let md = am.rg * 2.0 - 1.0;
            if (dot(md, md) > 1e-6) {
                let cR = cos(anisoRot); let sR = sin(anisoRot);
                dir = normalize(vec2f(cR * md.x - sR * md.y, sR * md.x + cR * md.y));
            }
            gosxAnisoStrength *= am.b;
        }
        gosxAnisoT = normalize(tOrtho * dir.x + bOrtho * dir.y);
        gosxAnisoB = cross(N, gosxAnisoT);
    }
    var trans = clamp(surfaceTransmission, 0.0, 1.0);
    if ((lobeMask & 64u) != 0u) { trans *= gosxLobeMap(6, uv).r; }
    return vec3f(clamp(cr, 0.04, 1.0), trans, iriThick);
}
fn gosxMultiscatter(FssEss: vec3f, F0: vec3f, dfg: vec2f) -> vec3f {
    let Ems = 1.0 - dfg.x - dfg.y;
    let Favg = F0 + (vec3f(1.0) - F0) / 21.0;
    return Ems * FssEss * Favg / (vec3f(1.0) - Ems * Favg);
}
fn gosxDiffuseTransmission(uv: vec2f, tint: vec3f, mask: u32) -> vec4f {
    var factor = f32((mask >> 12u) & 4095u) / 4095.0;
    var color = tint;
    if ((mask & 1024u) != 0u) { factor *= gosxLobeMap(10, uv).a; }
    if ((mask & 2048u) != 0u) {
        let srgb = gosxLobeMap(11, uv).rgb;
        color *= select(pow((srgb + vec3f(0.055)) / 1.055, vec3f(2.4)), srgb / 12.92, srgb <= vec3f(0.04045));
    }
    return vec4f(color, factor);
}

fn gosxDirectBRDF(N: vec3f, V: vec3f, L: vec3f, albedo: vec3f, metalness: f32, roughness: f32, F0: vec3f, F90: f32, specF0: vec3f, specF90: f32, transmission: f32, layer: GosxLayer, NdotV: f32, NdotL: f32) -> GosxLit {
    let H = gosxHalfVector(N, V, L);
    let VdotH = clamp(dot(H, V), 0.0, 1.0);
    let fresnelWeight = gosxPow5(clamp(1.0 - VdotH, 0.0, 1.0));
    var specular: vec3f;
    if (gosxHasNeuralBRDF) {
        specular = gosxLearnedLobe(dot(N, H), NdotV, roughness) * layer.energy;
    } else {
        var ndfVis: f32;
        if (gosxUseAnisotropy && gosxAnisoStrength > 0.0001) { ndfVis = gosxAnisotropicGGX(N, V, L, gosxAnisoT, gosxAnisoB, roughness, gosxAnisoStrength, H); }
        else {
        let lv = NdotL * layer.smithViewSqrt;
        let ll = NdotV * sqrt(NdotL * NdotL * (1.0 - layer.smithA2) + layer.smithA2);
        ndfVis = distributionGGX(N, H, roughness) * (0.5 / max(lv + ll, 0.00001));
        }
        specular = ndfVis * (F0 + (vec3f(F90) - F0) * fresnelWeight) * layer.energy;
    }
    let Fdiel = specF0 + (vec3f(specF90) - specF0) * fresnelWeight;
    let kD = (1.0 - max(Fdiel.x, max(Fdiel.y, Fdiel.z))) * (1.0 - metalness);
    var base = kD * albedo * (1.0 - transmission) / PI + specular;
    var specOut = specular;
    let sheenPeak = max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z));
    if (sheenPeak > 0.0001) {
        let sheenSpec = gosxSheenLobe(N, V, L, H, gosxSheenColor, gosxSheenRoughness, layer.sheenViewLambda);
        // a <= 0.32, b >= 0.56, and the exponent is positive, so albedo is monotone nonincreasing in NoV.
        var sheenBound = layer.sheenViewAlbedo;
        if (NdotL < NdotV) {
            sheenBound = gosxSheenAlbedoAt(NdotL, layer.sheenFit);
        }
        let sheenScale = 1.0 - sheenPeak * sheenBound;
        base = base * sheenScale + sheenSpec;
        specOut = specOut * sheenScale + sheenSpec;
    }
    if (layer.coat <= 0.0) { return GosxLit(base, specOut); }
    let Nc = gosxCoatNormal;
    let NcDotV = max(dot(Nc, V), 0.0);
    let NcDotL = max(dot(Nc, L), 0.0);
    let Fc = (0.04 + 0.96 * fresnelWeight) * layer.coat;
    let coatWeight = min(select(0.0, NcDotL / max(NdotL, 0.01), NdotL > 0.0001), 4.0);
    let coatR = max(layer.coatRoughness, 0.06);
    let coat = min(vec3f(distributionGGX(Nc, H, coatR) * vSmithGGXCorrelated(NcDotV, NcDotL, coatR) * Fc * coatWeight), vec3f(64.0));
    return GosxLit(base * (1.0 - Fc) + coat, specOut * (1.0 - Fc) + coat);
}
fn gosxCoatOver(base: GosxLit, coatRadiance: vec3f, NoV: f32, layer: GosxLayer) -> GosxLit {
    if (layer.coat <= 0.0) { return base; }
    return gosxCoatOverDFG(base, coatRadiance, gosxDFG(NoV, layer.coatRoughness), layer);
}
fn gosxCoatOverDFG(base: GosxLit, coatRadiance: vec3f, dfg: vec2f, layer: GosxLayer) -> GosxLit {
    let Ec = (0.04 * dfg.x + dfg.y) * layer.coat;
    return GosxLit(base.color * (1.0 - Ec) + coatRadiance * Ec, base.specular * (1.0 - Ec) + coatRadiance * Ec);
}
fn gosxImageLightFrom(irradiance: vec3f, radiance: vec3f, dfg: vec2f, albedo: vec3f, metalness: f32, F0: vec3f, F90: f32, specF0: vec3f, specF90: f32, transmission: f32) -> GosxLit {
    let FssEss = F0 * dfg.x + vec3f(F90) * dfg.y;
    var dielectric = specF0 * dfg.x + vec3f(specF90) * dfg.y;
    dielectric = dielectric + gosxMultiscatter(dielectric, specF0, dfg);
    let kD = (1.0 - max(dielectric.x, max(dielectric.y, dielectric.z))) * (1.0 - metalness);
    let specular = radiance * FssEss + irradiance * gosxMultiscatter(FssEss, F0, dfg);
    return GosxLit(irradiance * albedo * kD * (1.0 - transmission) + specular, specular);
}
fn gosxImageLight(N: vec3f, V: vec3f, NoV: f32, albedo: vec3f, metalness: f32, roughness: f32, F0: vec3f, F90: f32, specF0: vec3f, specF90: f32, transmission: f32, layer: GosxLayer) -> GosxLit {
    let Nr = rotateEnvY(N, env.envRotation);
    let Rbent = reflect(-V, gosxAnisoBentNormal(N, V, gosxAnisoB, roughness, gosxAnisoStrength));
    let Rr = rotateEnvY(Rbent, env.envRotation);
    let maxLod = f32(max(env.radianceMipLevels, 1u) - 1u);
    let dfg = layer.dfg;
    let irradiance = textureSampleLevel(iblIrradiance, iblSampler, Nr, 0, 0.0).rgb;
    let radiance = textureSampleLevel(iblRadiance, iblSampler, Rr, 0, roughness * maxLod).rgb;
    var lit = gosxImageLightFrom(irradiance, radiance, dfg, albedo, metalness, F0, F90, specF0, specF90, transmission);
    let sheenPeak = max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z));
    if (sheenPeak > 0.0001) {
        let sheenE = gosxSheenAlbedo(NoV, gosxSheenRoughness);
        let sheenScale = 1.0 - sheenPeak * sheenE;
        let sheenIBL = gosxSheenColor * sheenE * irradiance;
        lit = GosxLit(lit.color * sheenScale + sheenIBL, lit.specular * sheenScale + sheenIBL);
    }
    if (layer.coat <= 0.0) { return lit; }
    let Rc = rotateEnvY(reflect(-V, gosxCoatNormal), env.envRotation);
    let NcDotV = max(dot(gosxCoatNormal, V), 0.0);
    return gosxCoatOver(lit, textureSampleLevel(iblRadiance, iblSampler, Rc, 0, layer.coatRoughness * maxLod).rgb, NcDotV, layer);
}
`;
