// WebGL2 standard-lighting BRDF. The GGX lobe, Smith visibility and Schlick
// Fresnel moved here from the WebGL2 PBR fragment, with two energy terms:
//
//   - Multiple scattering (Fdez-Aguera 2019, "A Multiple-Scattering
//     Microfacet Model for Real-Time Image Based Lighting"). Image light adds
//     Fms*Ems, lit by irradiance; direct lights scale the lobe by
//     1 + F0 * (1 / Ess - 1). Ess = A + B from the split-sum DFG table, or
//     from Karis' analytic fit when no table is bound.
//   - A clear coat layered over the base: its own GGX lobe with F0 0.04
//     (IOR 1.5), and the base attenuated by (1 - coat Fresnel) so the two
//     layers never reflect more than arrives.
//
// gosxDirectBRDF returns the per-light BRDF (times NdotL by the caller) and
// writes the specular part for selective bloom; gosxImageLight returns the
// split-sum image light. Both read the per-pixel GosxLayer set up once in
// main. The WebGPU BRDF module is its twin; keep their math identical.
const GLSL_BRDF = `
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
vec3 gosxMultiscatter(vec3 FssEss, vec3 F0, vec2 dfg) {
    float Ems = 1.0 - dfg.x - dfg.y;
    vec3 Favg = F0 + (1.0 - F0) / 21.0;
    return Ems * FssEss * Favg / (1.0 - Ems * Favg);
}
vec3 gosxDirectBRDF(vec3 N, vec3 V, vec3 L, vec3 albedo, float metalness, float roughness, vec3 F0, float F90, vec3 specF0, float specF90, float transmission, GosxLayer layer, out vec3 specular) {
    vec3 H = normalize(V + L);
    float NdotL = max(dot(N, L), 0.0);
    float VdotH = max(dot(H, V), 0.0);
    float denominator = 4.0 * max(dot(N, V), 0.0) * NdotL + 0.0001;
    specular = distributionGGX(N, H, roughness) * geometrySmith(N, V, L, roughness) * fresnelSchlick(VdotH, F0, F90) / denominator * layer.energy;
    vec3 Fdiel = fresnelSchlick(VdotH, specF0, specF90);
    float kD = (1.0 - max(Fdiel.x, max(Fdiel.y, Fdiel.z))) * (1.0 - metalness);
    vec3 base = kD * albedo * (1.0 - transmission) / PI + specular;
    if (layer.coat <= 0.0) return base;
    float Fc = (0.04 + 0.96 * pow(1.0 - VdotH, 5.0)) * layer.coat;
    vec3 coat = vec3(distributionGGX(N, H, layer.coatRoughness) * geometrySmith(N, V, L, layer.coatRoughness) * Fc / denominator);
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
    vec3 Rr = rotateEnvY(reflect(-V, N), u_envRotation);
    vec2 dfg = texture(u_iblBRDFLUT, vec2(NoV, roughness)).rg;
    vec3 irradiance = texture(u_iblIrradiance, Nr).rgb;
    vec3 FssEss = F0 * dfg.x + vec3(F90) * dfg.y;
    vec3 dielectric = specF0 * dfg.x + vec3(specF90) * dfg.y;
    dielectric += gosxMultiscatter(dielectric, specF0, dfg);
    float kD = (1.0 - max(dielectric.x, max(dielectric.y, dielectric.z))) * (1.0 - metalness);
    specular = textureLod(u_iblRadiance, Rr, roughness * u_iblRadianceMaxLod).rgb * FssEss + irradiance * gosxMultiscatter(FssEss, F0, dfg);
    vec3 color = irradiance * albedo * kD * (1.0 - transmission) + specular;
    if (layer.coat <= 0.0) return color;
    return gosxCoatOver(color, textureLod(u_iblRadiance, Rr, layer.coatRoughness * u_iblRadianceMaxLod).rgb, NoV, layer, specular);
}
#endif
`;

// Cloth sheen, the "charlie" SheenModel: the lobe is Estevez and Kulla's
// Charlie distribution (2017) with a visibility term that falls as
// 1 / (4 (NoL + NoV - NoL NoV)), capped at 1. gosxSheenAlbedo is that lobe's
// directional albedo E(NoV, roughness), integrated over the hemisphere and
// fitted as exp of a polynomial (4 by 4); it stays at or under 0.94 for
// roughness 0.35 to 1, the range the caller clamps to, and agrees with the
// integral within 2 percent where E is 0.05 or more (scene3d-sheen-variant.test.js
// integrates it again and compares). The base layer gives up max(sheenColor) * E.
// The WGSL module is its twin; keep their maths identical.
const GLSL_SHEEN_CHARLIE = `
float gosxSheenLobe(float NoH, float NoV, float NoL, float roughness) {
    float alpha = roughness * roughness;
    float d = (2.0 + 1.0 / alpha) * pow(max(1.0 - NoH * NoH, 0.0078125), 0.5 / alpha) / (2.0 * PI);
    return d * clamp(0.25 / max(NoL + NoV - NoL * NoV, 0.0001), 0.0, 1.0);
}
float gosxSheenAlbedo(float NoV, float roughness) {
    float r = clamp(roughness, 0.35, 1.0);
    float n = clamp(NoV, 0.0, 1.0);
    float c0 = ((((0.9691172 * r - 3.659495) * r + 5.689771) * r - 4.607713) * r + 1.005121);
    float c1 = ((((-9.734173 * r + 30.49848) * r - 36.6336) * r + 21.08823) * r - 6.474511);
    float c2 = ((((-7.939273 * r + 40.25434) * r - 71.97118) * r + 56.3489) * r - 17.11583);
    float c3 = ((((5.093631 * r - 46.71303) * r + 103.5751) * r - 89.78237) * r + 28.89109);
    float c4 = ((((-10.63355 * r + 55.52074) * r - 100.2445) * r + 78.18918) * r - 23.57432);
    return exp((((c4 * n + c3) * n + c2) * n + c1) * n + c0);
}
`;

// sceneWebGLSheenFragment turns the shared PBR fragment into the cloth-sheen
// variant. The physical light model lights the lobe from its lights and sky;
// the legacy light model keeps the rim glow, because its ambient is not
// radiance. With sheen false the source comes back unchanged.
function sceneWebGLSheenFragment(source = "", sheen = false) {
  if (!sheen) return source;
  const lit = "max(sheenColor.x, max(sheenColor.y, sheenColor.z))";
  // The build's shader packer leaves the literal arguments of a call named
  // .replace as they are, because they are anchors into shader text it would
  // otherwise re-indent and rename; each edit is written as such a call.
  const edit = { replace: function(anchor: string, text: string) { return [anchor, text]; } };
  return sceneShaderSplice(source, [
    edit.replace("void main() {", GLSL_SHEEN_CHARLIE + "void main() {"),
    edit.replace("    GosxLayer gosxLayer = gosxLayerSetup(NoV, roughness, F0, surfaceClearcoat, surfaceClearcoatRoughness);",
      "    GosxLayer gosxLayer = gosxLayerSetup(NoV, roughness, F0, surfaceClearcoat, surfaceClearcoatRoughness);\n" +
      "    vec3 sheenColor = u_lightModel == 1 ? albedo * clamp(surfaceSheen, 0.0, 1.0) : vec3(0.0); float sheenRough = clamp(roughness, 0.35, 1.0); vec3 sheenLo = vec3(0.0);"),
    edit.replace("        Lo += brdf * radiance * NdotL * shadow;",
      "        Lo += brdf * radiance * NdotL * shadow;\n" +
      "        if (" + lit + " > 0.0) sheenLo += sheenColor * gosxSheenLobe(max(dot(N, normalize(V + L)), 0.0), NoV, NdotL, sheenRough) * radiance * NdotL * shadow;"),
    // The rim glow's own lines stay as the else branch.
    edit.replace("    if (sheen > 0.0001) {",
      "    if (u_lightModel == 1 && sheen > 0.0001) {\n" +
      "        vec3 sheenSky = indirectLight;\n" +
      "#if GOSX_HDR_IBL\n" +
      "        if (u_hasIBL) sheenSky += texture(u_iblIrradiance, rotateEnvY(N, u_envRotation)).rgb * u_envIntensity;\n" +
      "#endif\n" +
      "        float sheenE = gosxSheenAlbedo(NoV, sheenRough);\n" +
      "        color = (color - emission) * (1.0 - " + lit + " * sheenE) + emission + sheenLo + sheenSky * sheenColor * sheenE * ambientOcclusion;\n" +
      "    } else if (sheen > 0.0001) {"),
  ], "sheen-charlie");
}
