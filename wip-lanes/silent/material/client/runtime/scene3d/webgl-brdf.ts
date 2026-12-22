// WebGL2 standard-lighting BRDF, the twin of the WebGPU BRDF module: keep
// their math identical. Implements Cook-Torrance GGX, multiple scattering
// (Fdez-Aguera 2019), clear coat with roughness/normal perturbation,
// Charlie/Estevez-Kulla sheen with directional albedo energy conservation,
// Belcour-Barla thin-film iridescence, and Burley/Heitz tangent-frame
// anisotropic GGX.
//
// gosxDirectBRDF returns the per-light BRDF (times NdotL by the caller) and
// writes the specular part for selective bloom; gosxImageLight returns the
// split-sum image light. Both read the per-pixel GosxLayer and gosx* globals
// set up once in main.
const GLSL_BRDF = `
// x is the bound height source, y the UV depth, z selects packed ORM.
uniform vec3 u_relief;
float gosxDepthAt(vec2 uv, vec2 dx, vec2 dy, int source) {
    if (source == 1) return 1.0 - textureGrad(u_roughnessMap, uv, dx, dy).a;
    if (source == 2) return 1.0 - textureGrad(u_roughnessMap, uv, dx, dy).r;
    if (source == 3) return 1.0 - textureGrad(u_metalnessMap, uv, dx, dy).r;
    if (source == 4) return 1.0 - textureGrad(u_emissiveMap, uv, dx, dy).r;
    if (source == 6) return 1.0 - textureGrad(u_normalMap, uv, dx, dy).r;
    if (source == 7) return 1.0 - gosxLobeMap(7, uv).r;
#if GOSX_HDR_IBL
    return 1.0 - textureGrad(u_occlusionMap, uv, dx, dy).r;
#else
    return 0.0;
#endif
}
vec3 gosxToSurface(vec3 v) {
    float side = gl_FrontFacing ? 1.0 : -1.0;
    vec3 lengths = max(vec3(dot(v_tangent,v_tangent), dot(v_bitangent,v_bitangent), dot(v_normal,v_normal)), vec3(1e-8));
    return vec3(dot(v,v_tangent), side*dot(v,v_bitangent), side*dot(v,v_normal)) * inversesqrt(lengths);
}
vec3 gosxParallax(vec2 uv, vec2 dx, vec2 dy, vec3 view, int source, float scale) {
    if (view.z <= 0.0) return vec3(uv, 0.0);
    float layers = ceil(mix(28.0, 8.0, min(view.z, 1.0)));
    vec3 delta = vec3(-view.xy * (scale / max(view.z, 0.15)), 1.0) / layers;
    vec3 pos = vec3(uv, 0.0);
    float gap = gosxDepthAt(uv, dx, dy, source);
    for (int i = 0; i < 28 && gap > 0.0; i++) {
        float last = gap;
        pos += delta;
        gap = gosxDepthAt(pos.xy, dx, dy, source) - pos.z;
        if (gap <= 0.0) return pos + delta * (gap / max(last - gap, 1e-6));
    }
    return pos;
}
float gosxReliefShadow(vec3 hit, vec2 dx, vec2 dy, vec3 light, int source, float scale) {
    if (hit.z < 0.02 || light.z <= 0.0) return 1.0;
    vec3 delta = vec3(light.xy * (scale / max(light.z, 0.15)), -1.0) * (hit.z / 6.0);
    float visible = 1.0;
    for (int i = 1; i < 6; i++) {
        vec3 ray = hit + float(i) * delta;
        float above = ray.z - gosxDepthAt(ray.xy, dx, dy, source);
        visible = min(visible, 1.0 - smoothstep(0.025, 0.12, above));
        if (visible <= 0.0) break;
    }
    return visible;
}

vec3 gosxCoatNormal = vec3(0.0, 1.0, 0.0);
vec3 gosxAnisoT = vec3(1.0, 0.0, 0.0);
vec3 gosxAnisoB = vec3(0.0, 0.0, 1.0);
float gosxAnisoStrength = 0.0;
vec3 gosxSheenColor = vec3(0.0);
float gosxSheenRoughness = 0.5;

float distributionGGX(vec3 N, vec3 H, float roughness) {
    float a = max(roughness * roughness, 0.0016);
    float a2 = a * a;
    float NdotH = clamp(dot(N, H), 0.0, 1.0);
    float denom = (1.0 - NdotH * NdotH) + NdotH * NdotH * a2;
    return a2 / (PI * denom * denom);
}
float vSmithGGXCorrelated(float NdotV, float NdotL, float roughness) {
    float a = roughness * roughness; float a2 = a * a;
    float lv = NdotL * sqrt(NdotV * NdotV * (1.0 - a2) + a2);
    float ll = NdotV * sqrt(NdotL * NdotL * (1.0 - a2) + a2);
    return 0.5 / max(lv + ll, 0.00001);
}
vec3 fresnelSchlick(float cosTheta, vec3 F0, float F90) {
    return F0 + (vec3(F90) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}
vec3 fresnelSchlickRoughness(float cosTheta, vec3 F0, float F90, float roughness) {
    return F0 + (max(vec3(1.0 - roughness) * F90, F0) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}
vec3 gosxHalfVector(vec3 N, vec3 V, vec3 L) {
    vec3 vl = V + L;
    float vlLen = length(vl);
    return vlLen > 1e-5 ? vl / vlLen : N;
}
float gosxAnisotropicGGX(vec3 N, vec3 V, vec3 L, vec3 T, vec3 B, float roughness, float anisotropyStrength) {
    vec3 H = gosxHalfVector(N, V, L);
    float a = roughness * roughness;
    float s = clamp(anisotropyStrength, 0.0, 1.0);
    float at = max(mix(a, 1.0, s * s), 0.0016), ab = max(a, 0.0016);
    float ToH = dot(T, H), BoH = dot(B, H), NoH = max(dot(N, H), 0.0);
    vec3 q = vec3(ToH / at, BoH / ab, NoH);
    float q2 = max(dot(q, q), 1e-6);
    float D = 1.0 / (PI * at * ab * q2 * q2);
    float NoV = max(dot(N, V), 0.0001);
    float NoL = max(dot(N, L), 0.0001);
    float lambdaV = NoL * length(vec3(at * dot(T, V), ab * dot(B, V), NoV));
    float lambdaL = NoV * length(vec3(at * dot(T, L), ab * dot(B, L), NoL));
    float Vis = 0.5 / max(lambdaV + lambdaL, 0.00001);
    return D * Vis;
}
vec3 gosxAnisoBentNormal(vec3 N, vec3 V, vec3 B, float roughness, float anisotropyStrength) {
    float s = clamp(anisotropyStrength, 0.0, 1.0);
    if (s <= 0.0001) return N;
    vec3 anisoDir = cross(B, V);
    if (dot(anisoDir, anisoDir) < 1e-6) return N;
    vec3 bentT = cross(anisoDir, B);
    if (dot(bentT, bentT) < 1e-6) return N;
    float weight = s * clamp(1.0 - roughness, 0.0, 1.0);
    return normalize(mix(N, normalize(bentT), weight));
}
float gosxSheenLambda(float x, float alphaG) {
    float w = (1.0 - alphaG) * (1.0 - alphaG);
    float a = mix(21.5473, 25.3245, w);
    float b = mix(3.82987, 3.32435, w);
    float c = mix(0.19823, 0.16801, w);
    float d = mix(-1.97760, -1.27393, w);
    float e = mix(-4.32054, -4.85967, w);
    float lx = a / (1.0 + b * pow(max(x, 0.0001), c)) + d * x + e;
    float lhalf = a / (1.0 + b * pow(0.5, c)) + d * 0.5 + e;
    float l1mx = a / (1.0 + b * pow(max(1.0 - x, 0.0001), c)) + d * (1.0 - x) + e;
    return x < 0.5 ? exp(lx) : exp(2.0 * lhalf - l1mx);
}
vec3 gosxSheenLobe(vec3 N, vec3 V, vec3 L, vec3 sheenColor, float sheenRoughness) {
    float r = clamp(sheenRoughness, 0.07, 1.0);
    float alphaG = r * r;
    float invR = 1.0 / alphaG;
    vec3 H = gosxHalfVector(N, V, L);
    float NdotH = clamp(dot(N, H), 0.0, 1.0);
    float NdotV = max(dot(N, V), 0.0001);
    float NdotL = max(dot(N, L), 0.0001);
    float cos2h = NdotH * NdotH;
    float sin2h = max(1.0 - cos2h, 0.0078125);
    float D = (2.0 + invR) * pow(sin2h, invR * 0.5) / (2.0 * PI);
    float vis = 1.0 / ((1.0 + gosxSheenLambda(NdotV, alphaG) + gosxSheenLambda(NdotL, alphaG)) * max(4.0 * NdotV * NdotL, 0.0001));
    return sheenColor * (D * vis);
}
float gosxSheenAlbedo(float NoV, float sheenRoughness) {
    float r = clamp(sheenRoughness, 0.07, 1.0);
    float c = 1.0 - clamp(NoV, 0.0, 1.0);
    float a = mix(0.008, 0.32, r * r);
    float b = mix(0.92, 0.56, sqrt(r));
    return clamp(a + (b - a) * pow(c, mix(5.0, 1.6, r)), 0.0, 1.0);
}
float gosxIorToF0(float eta1, float eta2) {
    float r = (eta2 - eta1) / max(eta2 + eta1, 0.0001);
    return r * r;
}
vec3 gosxIorToF0Vec3(vec3 eta1, float eta2) {
    vec3 r = (eta1 - vec3(eta2)) / max(eta1 + vec3(eta2), vec3(0.0001));
    return r * r;
}
vec3 gosxF0ToIor(vec3 f0) {
    vec3 s = sqrt(clamp(f0, vec3(0.0), vec3(0.9999)));
    return (vec3(1.0) + s) / max(vec3(1.0) - s, vec3(0.0001));
}
vec3 gosxEvalSensitivity(float opd, vec3 shift) {
    float phase = 2.0 * PI * opd * 1.0e-9;
    vec3 val = vec3(5.4856e-13, 4.4201e-13, 5.2481e-13);
    vec3 pos = vec3(1.6810e+06, 1.7953e+06, 2.2084e+06);
    vec3 vr = vec3(4.3278e+09, 9.3046e+09, 6.6121e+09);
    vec3 xyz = val * sqrt(2.0 * PI * vr) * cos(pos * phase + shift) * exp(-vr * phase * phase);
    xyz.x += 9.7470e-14 * sqrt(2.0 * PI * 4.5282e+09) * cos(2.2399e+06 * phase + shift.x) * exp(-4.5282e+09 * phase * phase);
    xyz = (xyz / 1.0685e-7) * vec3(0.95047, 1.0, 1.08883);
    mat3 xyzToRgb = mat3(
        vec3(3.2404542, -0.9692660, 0.0556434),
        vec3(-1.5371385, 1.8760108, -0.2040259),
        vec3(-0.4985314, 0.0415560, 1.0572252)
    );
    return xyzToRgb * xyz;
}
vec3 gosxThinFilm(float outsideIOR, float eta2, float thinFilmThickness, vec3 baseF0, float cosTheta1) {
    float filmIOR = max(eta2, 1.0);
    float sinTheta2Sq = (outsideIOR / filmIOR) * (outsideIOR / filmIOR) * max(1.0 - cosTheta1 * cosTheta1, 0.0);
    float cosTheta2Sq = 1.0 - sinTheta2Sq;
    if (cosTheta2Sq <= 0.0) return vec3(1.0);
    float cosTheta2 = sqrt(cosTheta2Sq);
    float R0 = gosxIorToF0(outsideIOR, filmIOR);
    float R12 = R0 + (1.0 - R0) * pow(clamp(1.0 - cosTheta1, 0.0, 1.0), 5.0);
    float T121 = 1.0 - R12;
    float phi12 = filmIOR < outsideIOR ? PI : 0.0;
    float phi21 = PI - phi12;
    vec3 baseIOR = gosxF0ToIor(baseF0);
    vec3 R1 = gosxIorToF0Vec3(baseIOR, filmIOR);
    vec3 R23 = fresnelSchlick(cosTheta2, R1, 1.0);
    vec3 phi23 = vec3(
        baseIOR.x < filmIOR ? PI : 0.0,
        baseIOR.y < filmIOR ? PI : 0.0,
        baseIOR.z < filmIOR ? PI : 0.0
    );
    float opd = 2.0 * filmIOR * max(thinFilmThickness, 0.0) * cosTheta2;
    vec3 phi = vec3(phi21) + phi23;
    vec3 R123 = clamp(vec3(R12) * R23, vec3(1e-5), vec3(0.9999));
    vec3 r123 = sqrt(R123);
    vec3 Rs = (T121 * T121) * R23 / (vec3(1.0) - R123);
    vec3 I = vec3(R12) + Rs;
    vec3 Cm = Rs - vec3(T121);
    for (int m = 1; m <= 2; m++) {
        Cm *= r123;
        vec3 Sm = 2.0 * gosxEvalSensitivity(float(m) * opd, float(m) * phi);
        I += Cm * Sm;
    }
    return clamp(I, vec3(0.0), vec3(1.0));
}
struct GosxLayer { vec3 energy; float coat; float coatRoughness; };
vec2 gosxDFGApprox(float NoV, float roughness) {
    vec4 r = roughness * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
    float a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
    return vec2(-1.04, 1.04) * a004 + r.zw;
}
vec2 gosxDFG(float NoV, float roughness) {
#if GOSX_HDR_IBL == 1
    if (u_hasIBL) return textureLod(u_iblBRDFLUT, vec2(NoV, roughness), 0.0).rg;
#endif
    return gosxDFGApprox(NoV, roughness);
}
float gosxCoatStrength = 1.0, gosxIriStrength = 1.0; GosxLayer gosxLayerSetup(float NoV, float roughness, vec3 F0, float coat, float coatRoughness) {
    vec2 dfg = gosxDFG(NoV, roughness);
    return GosxLayer(1.0 + F0 * (1.0 / max(dfg.x + dfg.y, 0.05) - 1.0), clamp(coat, 0.0, 1.0) * gosxCoatStrength, clamp(coatRoughness, 0.04, 1.0));
}
vec3 gosxSetupLobes(
    vec3 geoN, vec3 N, vec3 baseT, vec3 baseB, vec2 uv,
    float coatRoughness, float coatNormalScale,
    float sheenRoughness, vec3 sheenColor, float surfaceSheen,
    float iriMin, float iriMax,
    float aniso, float anisoRot,
    float surfaceTransmission, int lobeMask
) {
    float cr = coatRoughness;
    if ((lobeMask & 1) != 0) { vec4 coat = gosxLobeMap(0, uv); gosxCoatStrength = coat.r; cr *= coat.g; }
    vec3 clearcoatNormal = geoN;
    if ((lobeMask & 2) != 0) {
        vec3 cm = gosxLobeMap(1, uv).rgb * 2.0 - 1.0;
        cm.xy *= coatNormalScale;
        clearcoatNormal = normalize(mat3(baseT, baseB, geoN) * cm);
    }
    gosxCoatNormal = clearcoatNormal;
    vec3 sc = sheenColor;
    if (surfaceSheen > 0.0001 && max(sc.x, max(sc.y, sc.z)) <= 0.0001) sc = vec3(surfaceSheen);
    if ((lobeMask & 4) != 0) {
        vec3 srgb = gosxLobeMap(2, uv).rgb;
        sc *= mix(srgb / 12.92, pow((srgb + vec3(0.055)) / 1.055, vec3(2.4)), step(vec3(0.04045), srgb));
    }
    float sr = sheenRoughness;
    if ((lobeMask & 8) != 0) sr = clamp(sr * gosxLobeMap(3, uv).a, 0.07, 1.0);
    gosxSheenColor = sc;
    gosxSheenRoughness = sr;
    float iriThick = iriMax;
    if ((lobeMask & 16) != 0) { vec4 film = gosxLobeMap(4, uv); gosxIriStrength = film.r; iriThick = mix(iriMin, iriMax, film.g); }
    vec3 tOrtho = normalize(baseT - N * dot(N, baseT));
    vec3 bOrtho = cross(N, tOrtho) * (dot(cross(N, baseT), baseB) >= 0.0 ? 1.0 : -1.0);
    float rot = anisoRot + (aniso < 0.0 ? PI * 0.5 : 0.0);
    vec2 dir = vec2(cos(rot), sin(rot));
    gosxAnisoStrength = abs(aniso);
    if ((lobeMask & 32) != 0) {
        vec3 am = gosxLobeMap(5, uv).rgb;
        vec2 md = am.rg * 2.0 - 1.0;
        if (dot(md, md) > 1e-6) {
            float cR = cos(anisoRot); float sR = sin(anisoRot);
            dir = normalize(vec2(cR * md.x - sR * md.y, sR * md.x + cR * md.y));
        }
        gosxAnisoStrength *= am.b;
    }
    gosxAnisoT = normalize(tOrtho * dir.x + bOrtho * dir.y);
    gosxAnisoB = cross(N, gosxAnisoT);
    float trans = clamp(surfaceTransmission, 0.0, 1.0);
    if ((lobeMask & 64) != 0) trans *= gosxLobeMap(6, uv).r;
    return vec3(clamp(cr, 0.04, 1.0), trans, iriThick);
}
vec3 gosxMultiscatter(vec3 FssEss, vec3 F0, vec2 dfg) {
    float Ems = 1.0 - dfg.x - dfg.y;
    vec3 Favg = F0 + (1.0 - F0) / 21.0;
    return Ems * FssEss * Favg / (1.0 - Ems * Favg);
}
vec4 gosxDiffuseTransmission(vec2 uv, vec4 thin, int mask) {
    if ((mask & 256) != 0) thin.a *= gosxLobeMap(8, uv).a;
    if ((mask & 512) != 0) {
        vec3 srgb = gosxLobeMap(9, uv).rgb;
        thin.rgb *= mix(srgb / 12.92, pow((srgb + vec3(0.055)) / 1.055, vec3(2.4)), step(vec3(0.04045), srgb));
    }
    return thin;
}

// Integrate the four spherical edges of a one-sided rectangle. The vector
// stays in world space for diffuse light and in the fitted basis for GGX.
vec3 gosxRectEdge(vec3 a, vec3 b) {
    float x = dot(a, b), y = abs(x);
    float t = (0.8543985 + (0.4965155 + 0.0145206 * y) * y) / (3.417594 + (4.1616724 + y) * y);
    return cross(b, a) * (x > 0.0 ? t : 0.5 * inversesqrt(max(1.0 - x*x, 1e-7)) - t);
}
vec3 gosxRectEdges(vec3 d, vec3 w, vec3 h) {
    vec3 a = normalize(d + w - h), b = normalize(d - w - h);
    vec3 c = normalize(d - w + h), e = normalize(d + w + h);
    return gosxRectEdge(a,b) + gosxRectEdge(b,c) + gosxRectEdge(c,e) + gosxRectEdge(e,a);
}
float gosxRectForm(vec3 edges, vec3 n) {
    float l = length(edges);
    return max((l*l + dot(edges,n)) / (l + 1.0), 0.0);
}
#ifdef GOSX_RECT_LTC
// Columns hold the inverse matrix coefficients and the two Fresnel weights.
mat3x2 gosxRectFit(int index) {
    highp uvec4 fit = gosxRectLTC[index];
    return mat3x2(unpackHalf2x16(fit.x), unpackHalf2x16(fit.y), unpackHalf2x16(fit.z));
}
vec3 gosxRectLTCSpecular(vec3 n, vec3 v, vec3 d, vec3 w, vec3 h, float rough, vec3 f0rgb, float f90) {
    vec2 uv = vec2(sqrt(1.0 - clamp(dot(n,v), 0.001, 1.0)), clamp(rough, 0.02, 1.0)) * 30.0;
    ivec2 cell = min(ivec2(uv), ivec2(29));
    vec2 f = uv - vec2(cell);
    int i = cell.y * 31 + cell.x;
    mat3x2 a = gosxRectFit(i) * (1.0-f.x) + gosxRectFit(i+1) * f.x;
    mat3x2 b = gosxRectFit(i+31) * (1.0-f.x) + gosxRectFit(i+32) * f.x;
    mat3x2 fit = a * (1.0-f.y) + b * f.y;
    vec4 k = vec4(fit[0], fit[1]);
    mat3 inv = mat3(k.x,0.0,k.w, 0.0,k.z,0.0, k.y,0.0,1.0);
    vec3 t = v - n * dot(n,v);
    if (dot(t,t) < 1e-8) t = cross(abs(n.z) > 0.999 ? vec3(1,0,0) : vec3(0,0,1), n);
    t = normalize(t);
    mat3 basis = inv * transpose(mat3(t, cross(n,t), n));
    vec3 edges = gosxRectEdges(basis*d, basis*w, basis*h);
    return (f0rgb * fit[2].x + (vec3(f90) - f0rgb) * fit[2].y) * gosxRectForm(edges, vec3(0,0,1));
}
#endif
vec3 gosxRectLight(vec3 d, vec3 dir, vec2 size, vec3 n, vec3 v, vec3 base, vec3 through,
                   float rough, vec3 f0rgb, float f90, out vec3 spec) {
    spec = vec3(0);
    dir = dot(dir,dir) > 1e-12 ? normalize(dir) : vec3(0,-1,0);
    float plane = dot(dir,d);
    if (plane >= 0.0 || min(size.x,size.y) <= 0.0) return spec;
    vec3 right = normalize(cross(abs(dir.z) > 0.9 ? vec3(1,0,0) : vec3(0,0,1), dir));
    vec3 up = cross(right, dir);
    vec3 w = right * (0.5 * size.x), h = up * (0.5 * size.y);
    vec3 edges = gosxRectEdges(d,w,h);
    float ff = gosxRectForm(edges,n);
    vec3 diffuse = base * ff + through * gosxRectForm(edges,-n);
    if (ff <= 0.0) return diffuse;
#ifdef GOSX_RECT_LTC
    if (lm.z != 0u && gosxAnisoStrength <= 0.0001) {
        spec = gosxRectLTCSpecular(n,v,d,w,h,rough,f0rgb,f90);
        return diffuse + spec;
    }
#endif
    vec3 r = reflect(-v,n);
    float denom = dot(dir,r);
    vec3 offset = denom < -1e-5 ? r * (plane / denom) - d : vec3(0);
    vec2 halfSize = 0.5 * size;
    vec2 p = clamp(vec2(dot(offset,right),dot(offset,up)), -halfSize, halfSize);
    vec3 l = normalize(d + right*p.x + up*p.y);
    float nl = dot(n,l);
    if (nl > 0.0) {
        vec3 hv = gosxHalfVector(n,v,l);
        float brdf = gosxAnisoStrength > 0.0001
            ? gosxAnisotropicGGX(n,v,l,gosxAnisoT,gosxAnisoB,rough,gosxAnisoStrength)
            : distributionGGX(n,hv,rough) * vSmithGGXCorrelated(max(dot(n,v),0.0001),nl,rough);
        spec = brdf * fresnelSchlick(clamp(dot(hv,v),0.0,1.0),f0rgb,f90) * ff;
    }
    return diffuse + spec;
}

vec3 gosxDirectBRDF(vec3 N, vec3 V, vec3 L, vec3 albedo, float metalness, float roughness, vec3 F0, float F90, vec3 specF0, float specF90, float transmission, GosxLayer layer, out vec3 specular) {
    vec3 H = gosxHalfVector(N, V, L);
    float NdotV = max(dot(N, V), 0.0);
    float NdotL = max(dot(N, L), 0.0);
    float VdotH = clamp(dot(H, V), 0.0, 1.0);
    float ndfVis = gosxAnisoStrength > 0.0001
        ? gosxAnisotropicGGX(N, V, L, gosxAnisoT, gosxAnisoB, roughness, gosxAnisoStrength)
        : distributionGGX(N, H, roughness) * vSmithGGXCorrelated(NdotV, NdotL, roughness);
    specular = ndfVis * fresnelSchlick(VdotH, F0, F90) * layer.energy;
    vec3 Fdiel = fresnelSchlick(VdotH, specF0, specF90);
    float kD = (1.0 - max(Fdiel.x, max(Fdiel.y, Fdiel.z))) * (1.0 - metalness);
    vec3 base = kD * albedo * (1.0 - transmission) / PI + specular;
    float sheenPeak = max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z));
    if (sheenPeak > 0.0001) {
        vec3 sheenSpec = gosxSheenLobe(N, V, L, gosxSheenColor, gosxSheenRoughness);
        float sheenScale = 1.0 - sheenPeak * max(gosxSheenAlbedo(NdotV, gosxSheenRoughness), gosxSheenAlbedo(NdotL, gosxSheenRoughness));
        base = base * sheenScale + sheenSpec;
        specular = specular * sheenScale + sheenSpec;
    }
    if (layer.coat <= 0.0) return base;
    vec3 Nc = gosxCoatNormal;
    float NcDotV = max(dot(Nc, V), 0.0);
    float NcDotL = max(dot(Nc, L), 0.0);
    float Fc = (0.04 + 0.96 * pow(1.0 - VdotH, 5.0)) * layer.coat;
    float coatWeight = NdotL > 0.0001 ? min(NcDotL / max(NdotL, 0.01), 4.0) : 0.0;
    float coatR = max(layer.coatRoughness, 0.06);
    vec3 coat = min(vec3(distributionGGX(Nc, H, coatR) * vSmithGGXCorrelated(NcDotV, NcDotL, coatR) * Fc * coatWeight), vec3(64.0));
    specular = specular * (1.0 - Fc) + coat;
    return base * (1.0 - Fc) + coat;
}
vec3 gosxCoatOver(vec3 base, vec3 coatRadiance, float NoV, GosxLayer layer, inout vec3 specular) {
    if (layer.coat <= 0.0) return base;
    vec2 dfg = gosxDFG(NoV, layer.coatRoughness);
    float Ec = (0.04 * dfg.x + dfg.y) * layer.coat;
    specular = specular * (1.0 - Ec) + coatRadiance * Ec;
    return base * (1.0 - Ec) + coatRadiance * Ec;
}
#if GOSX_HDR_IBL == 1
vec3 gosxImageLight(vec3 N, vec3 V, float NoV, vec3 albedo, float metalness, float roughness, vec3 F0, float F90, vec3 specF0, float specF90, float transmission, GosxLayer layer, out vec3 specular) {
    vec3 Nr = rotateEnvY(N, u_envRotation);
    vec3 Rbent = reflect(-V, gosxAnisoBentNormal(N, V, gosxAnisoB, roughness, gosxAnisoStrength));
    vec3 Rr = rotateEnvY(Rbent, u_envRotation);
    vec2 dfg = texture(u_iblBRDFLUT, vec2(NoV, roughness)).rg;
    vec3 irradiance = texture(u_iblIrradiance, Nr).rgb;
    vec3 FssEss = F0 * dfg.x + vec3(F90) * dfg.y;
    vec3 dielectric = specF0 * dfg.x + vec3(specF90) * dfg.y;
    dielectric += gosxMultiscatter(dielectric, specF0, dfg);
    float kD = (1.0 - max(dielectric.x, max(dielectric.y, dielectric.z))) * (1.0 - metalness);
    specular = textureLod(u_iblRadiance, Rr, roughness * u_iblRadianceMaxLod).rgb * FssEss + irradiance * gosxMultiscatter(FssEss, F0, dfg);
    vec3 color = irradiance * albedo * kD * (1.0 - transmission) + specular;
    float sheenPeak = max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z));
    if (sheenPeak > 0.0001) {
        float sheenE = gosxSheenAlbedo(NoV, gosxSheenRoughness);
        float sheenScale = 1.0 - sheenPeak * sheenE;
        vec3 sheenIBL = gosxSheenColor * sheenE * irradiance;
        color = color * sheenScale + sheenIBL;
        specular = specular * sheenScale + sheenIBL;
    }
    if (layer.coat <= 0.0) return color;
    vec3 Rc = rotateEnvY(reflect(-V, gosxCoatNormal), u_envRotation);
    float NcDotV = max(dot(gosxCoatNormal, V), 0.0);
    return gosxCoatOver(color, textureLod(u_iblRadiance, Rc, layer.coatRoughness * u_iblRadianceMaxLod).rgb, NcDotV, layer, specular);
}
#endif
`;
