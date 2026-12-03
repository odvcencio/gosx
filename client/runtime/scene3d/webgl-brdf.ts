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
vec3 gosxCoatNormal = vec3(0.0, 1.0, 0.0);
vec3 gosxAnisoT = vec3(1.0, 0.0, 0.0);
vec3 gosxAnisoB = vec3(0.0, 0.0, 1.0);
float gosxAnisoStrength = 0.0;
vec3 gosxSheenColor = vec3(0.0);
float gosxSheenRoughness = 0.5;

float distributionGGX(vec3 N, vec3 H, float roughness) {
    float a = roughness * roughness;
    float a2 = a * a;
    float NdotH = max(dot(N, H), 0.0);
    float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
    return a2 / max(PI * denom * denom, 0.0000001);
}
float geometrySchlickGGX(float NdotV, float roughness) {
    float r = roughness + 1.0;
    float k = (r * r) / 8.0;
    return NdotV / (NdotV * (1.0 - k) + k);
}
float geometrySmith(vec3 N, vec3 V, vec3 L, float roughness) {
    return geometrySchlickGGX(max(dot(N, V), 0.0), roughness) * geometrySchlickGGX(max(dot(N, L), 0.0), roughness);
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
    float at = max(mix(a, 1.0, s * s), 0.001);
    float ab = max(a, 0.001);
    float ToH = dot(T, H);
    float BoH = dot(B, H);
    float NoH = max(dot(N, H), 0.0);
    float a2 = at * ab;
    vec3 v = vec3(ab * ToH, at * BoH, a2 * NoH);
    float v2 = dot(v, v);
    float w2 = a2 / max(v2, 0.0000001);
    float D = a2 * w2 * w2 / PI;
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
#if GOSX_HDR_IBL
    if (u_hasIBL) return textureLod(u_iblBRDFLUT, vec2(NoV, roughness), 0.0).rg;
#endif
    return gosxDFGApprox(NoV, roughness);
}
GosxLayer gosxLayerSetup(float NoV, float roughness, vec3 F0, float coat, float coatRoughness) {
    vec2 dfg = gosxDFG(NoV, roughness);
    return GosxLayer(1.0 + F0 * (1.0 / max(dfg.x + dfg.y, 0.05) - 1.0), clamp(coat, 0.0, 1.0), clamp(coatRoughness, 0.04, 1.0));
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
    if ((lobeMask & 1) != 0) cr *= gosxLobeMap(0, uv).g;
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
    if ((lobeMask & 16) != 0) iriThick = mix(iriMin, iriMax, gosxLobeMap(4, uv).g);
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
vec3 gosxDirectBRDF(vec3 N, vec3 V, vec3 L, vec3 albedo, float metalness, float roughness, vec3 F0, float F90, vec3 specF0, float specF90, float transmission, GosxLayer layer, out vec3 specular) {
    vec3 H = gosxHalfVector(N, V, L);
    float NdotV = max(dot(N, V), 0.0);
    float NdotL = max(dot(N, L), 0.0);
    float VdotH = clamp(dot(H, V), 0.0, 1.0);
    float denominator = 4.0 * NdotV * NdotL + 0.0001;
    float ndfVis = gosxAnisoStrength > 0.0001
        ? gosxAnisotropicGGX(N, V, L, gosxAnisoT, gosxAnisoB, roughness, gosxAnisoStrength)
        : distributionGGX(N, H, roughness) * geometrySmith(N, V, L, roughness) / denominator;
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
    float coatDenom = 4.0 * NcDotV * NcDotL + 0.0001;
    float Fc = (0.04 + 0.96 * pow(1.0 - VdotH, 5.0)) * layer.coat;
    float coatWeight = NdotL > 0.0001 ? min(NcDotL / max(NdotL, 0.01), 4.0) : 0.0;
    float coatR = max(layer.coatRoughness, 0.06);
    vec3 coat = min(vec3(distributionGGX(Nc, H, coatR) * geometrySmith(Nc, V, L, coatR) * Fc / coatDenom * coatWeight), vec3(64.0));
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
#if GOSX_HDR_IBL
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

const SCENE_WEBGL_PBR_LOBE_SLOTS = [
  { prop: "clearcoatRoughnessMap", descriptor: "clearcoatRoughness", role: "data" },
  { prop: "clearcoatNormalMap", descriptor: "clearcoatNormal", role: "normal" },
  { prop: "sheenColorMap", descriptor: "sheenColor", role: "sheen-color" },
  { prop: "sheenRoughnessMap", descriptor: "sheenRoughness", role: "data" },
  { prop: "iridescenceThicknessMap", descriptor: "iridescenceThickness", role: "data" },
  { prop: "anisotropyMap", descriptor: "anisotropy", role: "data" },
  { prop: "transmissionMap", descriptor: "transmission", role: "data" },
];

function sceneWebGLMaterialHasPBRLobeMaps(mat: any): boolean {
  if (!mat || typeof mat !== "object") return false;
  for (let i = 0; i < SCENE_WEBGL_PBR_LOBE_SLOTS.length; i++) {
    const s = SCENE_WEBGL_PBR_LOBE_SLOTS[i];
    const desc = mat.textureDescriptors && mat.textureDescriptors[s.descriptor];
    const url = desc && typeof desc.uri === "string" && desc.uri.trim() ? desc.uri.trim() : mat[s.prop];
    if (typeof url === "string" && url.trim() !== "") return true;
  }
  return false;
}

function sceneWebGLPBRLobeBakeResources(gl: any, res: any): any {
  if (res.bake) return res.bake;
  const vsSrc = "#version 300 es\nprecision highp float;\nout vec2 uv;\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));uv=p;gl_Position=vec4(p*2.0-1.0,0,1);}";
  const fsSrc = "#version 300 es\nprecision highp float;\nin vec2 uv;\nout vec4 color;\nuniform sampler2D src;\nvoid main(){color=texture(src,uv);}";
  const vs = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const program = scenePBRLinkProgram(gl, vs, fs, "pbr lobe atlas");
  res.bake = { program, vs, fs, vao: gl.createVertexArray(), fbo: gl.createFramebuffer(), srcLoc: gl.getUniformLocation(program, "src") };
  return res.bake;
}

function sceneWebGLCreatePBRLobeResources(): any {
  return { atlases: new Map(), bake: null, placeholder: null, programs: new Map() };
}

function sceneWebGLPBRLobePlaceholder(gl: any, res: any): any {
  if (res.placeholder) return res.placeholder;
  const tex = gl.createTexture();
  scenePBRBindTexture(gl, 15, tex, gl.TEXTURE_2D_ARRAY);
  if (typeof gl.texStorage3D === "function") gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 7);
  if (typeof gl.texSubImage3D === "function") {
    const pixel = new Uint8Array([255, 255, 255, 255]);
    for (let layer = 0; layer < 7; layer++) {
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }
  }
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  res.placeholder = tex;
  return tex;
}

function sceneWebGLPBRLobeFragment(source: string = "", lobeMaps: boolean = false): string {
  if (!lobeMaps) return source;
  return String(source || "").replace("#define GOSX_PBR_LOBE_MAPS 0", "#define GOSX_PBR_LOBE_MAPS 1\nuniform highp sampler2DArray u_pbrLobeMaps;");
}

function sceneWebGLPBRLobeProgram(gl: any, resources: any, kind: string, builder: () => any): any {
  if (resources.programs.has(kind)) return resources.programs.get(kind);
  const program = builder();
  resources.programs.set(kind, program);
  return program;
}

function sceneWebGLDisposePBRLobeResources(gl: any, resources: any): void {
  if (!resources) return;
  if (resources.placeholder) { gl.deleteTexture(resources.placeholder); resources.placeholder = null; }
  if (resources.atlases) {
    for (const atlas of resources.atlases.values()) {
      if (atlas && atlas.texture) gl.deleteTexture(atlas.texture);
    }
    resources.atlases.clear();
  }
  if (resources.programs) {
    for (const p of resources.programs.values()) {
      if (p) {
        if (p.program) gl.deleteProgram(p.program);
        if (p.vertexShader) gl.deleteShader(p.vertexShader);
        if (p.fragmentShader) gl.deleteShader(p.fragmentShader);
      }
    }
    resources.programs.clear();
  }
  const bake = resources.bake;
  resources.bake = null;
  if (bake) {
    if (bake.program) gl.deleteProgram(bake.program);
    if (bake.vs) gl.deleteShader(bake.vs);
    if (bake.fs) gl.deleteShader(bake.fs);
    if (bake.vao) gl.deleteVertexArray(bake.vao);
    if (bake.fbo) gl.deleteFramebuffer(bake.fbo);
  }
}

function sceneWebGLPreparePBRLobeAtlas(gl: any, res: any, mat: any, textureCache: any, readyOut: { ready: boolean }): { texture: any; mask: number } {
  if (!res) res = sceneWebGLCreatePBRLobeResources();
  let mask = 0;
  const urls: string[] = [];
  const records: any[] = [];
  for (let i = 0; i < SCENE_WEBGL_PBR_LOBE_SLOTS.length; i++) {
    const s = SCENE_WEBGL_PBR_LOBE_SLOTS[i];
    const desc = mat.textureDescriptors && mat.textureDescriptors[s.descriptor];
    const url = desc && typeof desc.uri === "string" && desc.uri.trim() ? desc.uri.trim() : (typeof mat[s.prop] === "string" ? mat[s.prop].trim() : "");
    urls.push(url);
    const rec = url ? scenePBRLoadTexture(gl, url, textureCache, desc, s.role, "linear") : null;
    records.push(rec);
    if (rec && !rec.loaded && !rec.failed) readyOut.ready = false;
    if (rec && rec.texture && rec.loaded && !rec.failed) mask |= (1 << i);
  }
  if (mask === 0) return { texture: sceneWebGLPBRLobePlaceholder(gl, res), mask: 0 };
  const key = urls.join("|");
  let atlas = res.atlases.get(key);
  if (!atlas) {
    atlas = { texture: gl.createTexture(), mask: -1, textures: [] };
    scenePBRBindTexture(gl, 15, atlas.texture, gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 512, 512, 7);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    res.atlases.set(key, atlas);
  }
  const textures = records.map(function(r: any) { return r && r.loaded && !r.failed && r.texture ? r.texture : null; });
  if (atlas.mask !== mask || textures.some(function(t: any, idx: number) { return atlas.textures[idx] !== t; })) {
    const bake = sceneWebGLPBRLobeBakeResources(gl, res);
    const prev = {
      program: gl.getParameter(gl.CURRENT_PROGRAM), vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
      draw: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), viewport: gl.getParameter(gl.VIEWPORT),
      active: gl.getParameter(gl.ACTIVE_TEXTURE), depth: gl.isEnabled(gl.DEPTH_TEST), blend: gl.isEnabled(gl.BLEND),
    };
    gl.useProgram(bake.program); gl.bindVertexArray(bake.vao); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bake.fbo);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.viewport(0, 0, 512, 512);
    for (let layer = 0; layer < 7; layer++) {
      if (!textures[layer]) continue;
      gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, atlas.texture, 0, layer);
      scenePBRBindTexture(gl, 15, textures[layer], gl.TEXTURE_2D);
      gl.uniform1i(bake.srcLoc, 15);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prev.draw); gl.bindVertexArray(prev.vao); gl.useProgram(prev.program);
    gl.viewport(prev.viewport[0], prev.viewport[1], prev.viewport[2], prev.viewport[3]);
    if (prev.depth) gl.enable(gl.DEPTH_TEST); if (prev.blend) gl.enable(gl.BLEND);
    gl.activeTexture(prev.active);
    atlas.mask = mask;
    atlas.textures = textures;
  }
  return { texture: atlas.texture, mask };
}

function sceneWebGLUploadPBRLobeUniforms(gl: any, uniforms: any, mat: any, textureCache: any, readyOut: { ready: boolean }): number {
  if (!uniforms) return 0;
  if (uniforms.clearcoatRoughness) gl.uniform1f(uniforms.clearcoatRoughness, clamp01(sceneNumber(mat.clearcoatRoughness, 0)));
  if (uniforms.clearcoatNormalScale) gl.uniform1f(uniforms.clearcoatNormalScale, sceneNumber(mat.clearcoatNormalScale, 1));
  const sheenScalar = clamp01(sceneNumber(mat.sheen, 0));
  const hasSheenColor = Array.isArray(mat.sheenColor) && mat.sheenColor.length >= 3;
  const sheenScale = hasSheenColor ? (sheenScalar > 0 ? sheenScalar : 1) : (sheenScalar > 0 ? sheenScalar : (mat.sheenColorMap ? 1 : 0));
  if (uniforms.sheenColor) {
    gl.uniform3f(
      uniforms.sheenColor,
      (hasSheenColor ? Math.max(0, sceneNumber(mat.sheenColor[0], 1)) : 1) * sheenScale,
      (hasSheenColor ? Math.max(0, sceneNumber(mat.sheenColor[1], 1)) : 1) * sheenScale,
      (hasSheenColor ? Math.max(0, sceneNumber(mat.sheenColor[2], 1)) : 1) * sheenScale,
    );
  }
  if (uniforms.sheenRoughness) {
    gl.uniform1f(uniforms.sheenRoughness, mat.sheenRoughness != null ? clamp01(sceneNumber(mat.sheenRoughness, 0.5)) : (mat.sheenRoughnessMap ? 1 : 0.5));
  }
  if (uniforms.iridescenceIOR) gl.uniform1f(uniforms.iridescenceIOR, mat.iridescenceIOR != null ? Math.max(1, sceneNumber(mat.iridescenceIOR, 1.3)) : 1.3);
  if (uniforms.iridescenceThicknessMin) gl.uniform1f(uniforms.iridescenceThicknessMin, mat.iridescenceThicknessMin != null ? Math.max(0, sceneNumber(mat.iridescenceThicknessMin, 100)) : 100);
  if (uniforms.iridescenceThicknessMax) gl.uniform1f(uniforms.iridescenceThicknessMax, mat.iridescenceThicknessMax != null ? Math.max(0, sceneNumber(mat.iridescenceThicknessMax, 400)) : 400);
  if (uniforms.anisotropyRotation) gl.uniform1f(uniforms.anisotropyRotation, sceneNumber(mat.anisotropyRotation, 0));
  if (uniforms.dispersion) gl.uniform1f(uniforms.dispersion, Math.max(0, sceneNumber(mat.dispersion, 0)));
  if (uniforms.pbrLobeMaps) {
    const res = textureCache ? (textureCache._gosxPBRLobeAtlasRes || (textureCache._gosxPBRLobeAtlasRes = { atlases: new Map(), bake: null })) : null;
    const baked = res ? sceneWebGLPreparePBRLobeAtlas(gl, res, mat, textureCache, readyOut) : { texture: null, mask: 0 };
    if (uniforms.pbrLobeMapMask) gl.uniform1i(uniforms.pbrLobeMapMask, baked.mask);
    if (baked.texture) {
      const unit = uniforms.detail ? (scenePBRMaxTextureUnits(gl) >= 17 ? 16 : 11) : 15;
      scenePBRBindTexture(gl, unit, baked.texture, gl.TEXTURE_2D_ARRAY);
      gl.uniform1i(uniforms.pbrLobeMaps, unit);
    }
    return baked.mask;
  } else if (uniforms.pbrLobeMapMask) gl.uniform1i(uniforms.pbrLobeMapMask, 0);
  return 0;
}
