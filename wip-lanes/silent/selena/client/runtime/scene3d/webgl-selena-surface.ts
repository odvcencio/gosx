// Selena surface-kind materials on WebGL2.
//
// A surface material carries a GLSL fragment hook, not a shader: Selena
// emits `SelenaSurface selenaSurface(SelenaSurfaceGeo selenaGeo)` plus its
// records and prefixed param uniforms (bindings.SurfaceABI
// "selena.surface.v1", Surface v2 Wave B lobe outputs + optional
// `selenaDisplace`, and Surface v3 structured composition markers/hooks).
// This module composes the hook into the standard PBR fragment/vertex shaders,
// so the surface is lit by the same lights, shadows, image light, fog, exposure
// and tone mapping as a StandardMaterial. The hook's textures ride the standard
// material slots.

const SCENE_WEBGL_SELENA_SURFACE_ABI = "selena.surface.v1";
const SCENE_WEBGL_SELENA_SURFACE_ABI_V2 = "selena.surface.v2";
const SCENE_WEBGL_SELENA_SURFACE_ABI_V3 = "selena.surface.v3";
const SCENE_WEBGL_SELENA_SURFACE_V2_LOBES = "clearcoatRoughness sheenColor sheenRoughness iridescence iridescenceIOR iridescenceThickness anisotropy anisotropyRotation dispersion".split(" ");
// Slot i: [descriptor name, sampler uniform]. Order matches the WebGPU twin.
const SCENE_WEBGL_SELENA_SURFACE_SLOTS = [["baseColor", "u_albedoMap"], ["normal", "u_normalMap"], ["roughness", "u_roughnessMap"],
  ["metalness", "u_metalnessMap"], ["emissive", "u_emissiveMap"], ["occlusion", "u_occlusionMap"]];

function sceneWebGLSelenaSurfaceMeta(material: any): any {
  const layout = material && material.shaderBackend === "selena" ? material.shaderLayout : null;
  if (!layout || layout.kind !== "surface" || !layout.surface) return null;
  const surface = layout.surface;
  if (surface.abi === SCENE_WEBGL_SELENA_SURFACE_ABI) return surface;
  if (surface.abi === SCENE_WEBGL_SELENA_SURFACE_ABI_V2 && (surface.version === 2 || Array.isArray(surface.outputs))) return surface;
  if (surface.abi === SCENE_WEBGL_SELENA_SURFACE_ABI_V3 && (
    surface.version === 3 || surface.version === 2 || Array.isArray(surface.outputs) ||
    Boolean(surface.overrides) || Boolean(surface.stageConstants) || Boolean(surface.hooks)
  )) return surface;
  return null;
}

// sceneWebGLSelenaSurfaceHook returns the material's GLSL surface hook, or "" when
// the material is not a usable surface-kind Selena material.
function sceneWebGLSelenaSurfaceHook(material: any): string {
  if (!sceneWebGLSelenaSurfaceMeta(material)) return "";
  return typeof material.customFragment === "string" ? material.customFragment.trim() : "";
}

function sceneWebGLSelenaSurfaceVertexHook(material: any): string {
  if (!sceneWebGLSelenaSurfaceHook(material)) return "";
  const vertex = typeof material.customVertex === "string" ? material.customVertex.trim() : "";
  return vertex && vertex.indexOf("selenaDisplace") >= 0 ? vertex : "";
}

function sceneWebGLSelenaSurfaceOutputs(material: any): Set<string> {
  const surface = sceneWebGLSelenaSurfaceMeta(material);
  const out: Set<string> = new Set();
  if (!surface) return out;
  if (Array.isArray(surface.outputs)) {
    for (const name of surface.outputs) {
      if (typeof name === "string" && name) out.add(name);
    }
    return out;
  }
  if (surface.abi === SCENE_WEBGL_SELENA_SURFACE_ABI_V2 || surface.abi === SCENE_WEBGL_SELENA_SURFACE_ABI_V3 || Number(surface.version) >= 2) {
    for (const name of SCENE_WEBGL_SELENA_SURFACE_V2_LOBES) out.add(name);
  }
  return out;
}

function sceneWebGLSelenaMarker(material: any, key: string): string {
  const surface = sceneWebGLSelenaSurfaceMeta(material), custom = surface?.hooks?.[key];
  return typeof custom === "string" && custom.trim() ? custom.trim() : "/* @selena:" + key.replace(/[A-Z]/g, (c) => ":" + c.toLowerCase()) + " */";
}

function sceneWebGLSelenaReplaceMarkedRegion(source: string, beginMarker: string, endMarker: string, replacement: string): { source: string; replaced: boolean } {
  const beginIdx = source.indexOf(beginMarker);
  const endIdx = source.indexOf(endMarker);
  if (beginIdx < 0 && endIdx < 0) return { source: source, replaced: false };
  if (beginIdx < 0 || endIdx < 0 || endIdx < beginIdx) {
    throw new Error("[gosx] PBR shader has malformed Selena v3 region markers: " + beginMarker);
  }
  return {
    source: source.slice(0, beginIdx) + replacement + source.slice(endIdx + endMarker.length),
    replaced: true,
  };
}

function sceneWebGLSelenaReplaceAnchorBounds(source: string, startAnchors: string[], endAnchors: string[], replacement: string): { source: string; replaced: boolean } {
  let startIdx = -1;
  for (const a of startAnchors) {
    const idx = source.indexOf(a);
    if (idx >= 0) { startIdx = idx; break; }
  }
  if (startIdx < 0) return { source: source, replaced: false };
  const prevNl = source.lastIndexOf("\n", startIdx);
  const lineStart = prevNl < 0 ? 0 : prevNl + 1;
  let endRel = -1;
  for (const e of endAnchors) {
    const idx = source.indexOf(e, startIdx);
    if (idx >= 0) { endRel = idx; break; }
  }
  if (endRel < 0) return { source: source, replaced: false };
  const endPrevNl = source.lastIndexOf("\n", endRel);
  const endLineStart = endPrevNl < 0 ? endRel : endPrevNl + 1;
  const stop = endLineStart < lineStart ? endRel : endLineStart;
  return { source: source.slice(0, lineStart) + replacement + source.slice(stop), replaced: true };
}

function sceneWebGLSelenaInsertAtMarker(source: string, marker: string, snippet: string, fallbackAnchor: string): string {
  const idx = source.indexOf(marker);
  if (idx >= 0) {
    return source.slice(0, idx) + snippet + source.slice(idx + marker.length);
  }
  if (!fallbackAnchor) return source;
  const fallbackIdx = source.indexOf(fallbackAnchor);
  if (fallbackIdx < 0) return source;
  return source.slice(0, fallbackIdx) + snippet + source.slice(fallbackIdx);
}

function sceneWebGLSelenaSurfaceApplyV2Lobes(source: string, outputs: Set<string>): { source: string; decls: string } {
  if (outputs.size === 0) return { source: source, decls: "" };
  let out = source;
  const decls: string[] = [];
  if (outputs.has("dispersion") && out.indexOf("u_dispersion") >= 0) {
    out = out
      .replace("uniform float u_dispersion;", "uniform float u_dispersion;\nfloat gosxSurfaceDispersion = 0.0;")
      .replace(/max\(\s*u_dispersion\s*,\s*0(?:\.0*)?\s*\)/, "max(gosxSurfaceDispersion, 0.0)");
    decls.push("    gosxSurfaceDispersion = gosxS.dispersion;");
  }
  const mainAt = out.indexOf("void main() {");
  if (mainAt < 0) return { source: out, decls: decls.join("\n") };
  let head = out.slice(0, mainAt);
  let tail = out.slice(mainAt);
  if (outputs.has("sheenColor")) {
    decls.push("    vec3 surfaceSheenColor = gosxS.sheenColor;");
    tail = tail.replace(/\bu_sheenColor\b/g, "surfaceSheenColor");
  }
  if (outputs.has("sheenRoughness")) {
    decls.push("    float surfaceSheenRoughness = clamp(gosxS.sheenRoughness, 0.07, 1.0);");
    tail = tail.replace(/\bu_sheenRoughness\b/g, "surfaceSheenRoughness");
  }
  if (outputs.has("iridescenceThickness")) {
    decls.push("    float surfaceIridescenceThickness = max(gosxS.iridescenceThickness, 0.0);");
    tail = tail.replace(/\bu_iridescenceThicknessMax\b/g, "surfaceIridescenceThickness");
  }
  if (outputs.has("anisotropy")) {
    decls.push("    float surfaceAnisotropy = clamp(gosxS.anisotropy, -1.0, 1.0);");
    tail = tail.replace(/\bu_anisotropy\b/g, "surfaceAnisotropy");
  }
  if (outputs.has("anisotropyRotation")) {
    decls.push("    float surfaceAnisotropyRotation = gosxS.anisotropyRotation;");
    tail = tail.replace(/\bu_anisotropyRotation\b/g, "surfaceAnisotropyRotation");
  }
  if (outputs.has("iridescence")) tail = tail.replace(/\bu_iridescence\b/g, "gosxS.iridescence");
  if (outputs.has("iridescenceIOR")) tail = tail.replace(/\bu_iridescenceIOR\b/g, "max(gosxS.iridescenceIOR, 1.0)");
  return { source: head + tail, decls: decls.join("\n") };
}

// sceneWebGLSelenaEmitOverrides emits `#ifndef`/`#define` GLSL overrides for v3 override constants.
function sceneWebGLSelenaOverrideVal(sp: any, raw: any): any {
  const t = (sp.type || "float").toLowerCase(), iv = Math.trunc(+raw || 0);
  if (t === "bool") return !!raw;
  if (t === "uint" || t === "u32") return Math.max(0, iv) + "u";
  if (t === "int" || t === "i32") return iv;
  const s = String(Number.isFinite(+raw) ? +raw : 0);
  return /[eE.]/.test(s) ? s : s + ".0";
}
function sceneWebGLSelenaEmitOverrides(mat: any, stage: string, existing: string): string {
  const s = sceneWebGLSelenaSurfaceMeta(mat), specs = s?.overrides;
  if (!Array.isArray(specs) || !specs.length) return "";
  const sc = s.stageConstants?.[stage], mc = mat?.shaderOverrides || mat?.overrideConstants;
  let out = "";
  for (const sp of specs) {
    const n = sp?.name?.trim?.(), stg = (sp?.stage || "fragment").toLowerCase();
    if (!n || (stg !== "both" && stg !== stage) || new RegExp("#\\s*define\\s+" + n + "\\b").test(existing)) continue;
    const raw = [mc, sc].flatMap((bag) => bag && n in bag ? [bag[n]] : bag && sp.id != null && sp.id in bag ? [bag[sp.id]] : [])[0] ?? sp.default;
    out += "#ifndef " + n + "\n#define " + n + " " + sceneWebGLSelenaOverrideVal(sp, raw) + "\n#endif\n";
  }
  return out;
}
// sceneWebGLSelenaSurfaceFragment composes a Selena surface hook into the
// standard PBR fragment via ABI v3 structured markers or bounded legacy anchors.
function sceneWebGLSelenaSurfaceFragment(source: string, material: any): string {
  const names = (material.shaderLayout.surface.textureNames || []).slice(0, SCENE_WEBGL_SELENA_SURFACE_SLOTS.length);
  const hook = names.map((name: string, i: number) => "#define " + name + " " + SCENE_WEBGL_SELENA_SURFACE_SLOTS[i][1] + "\n").join("") + sceneWebGLSelenaSurfaceHook(material) + "\n";
  const ovr = sceneWebGLSelenaEmitOverrides(material, "fragment", hook);
  const v2 = sceneWebGLSelenaSurfaceApplyV2Lobes(source, sceneWebGLSelenaSurfaceOutputs(material)), lobeDecls = v2.decls ? v2.decls + "\n" : "";
  const materialBlock = `SelenaSurface gosxS = selenaSurface(SelenaSurfaceGeo(v_worldPosition, normalize(v_normal), v_uv, v_tangent, v_bitangent, normalize(u_cameraPosition - v_worldPosition), v_instanceColor));
vec3 albedo = gosxS.baseColor${hook.indexOf("selenaGeo.color") < 0 ? " * v_instanceColor.rgb" : ""};
float roughness = clamp(gosxS.roughness, 0.04, 1.0);
roughness = gsxSpecularRoughness(normalize(gosxS.normal), roughness, u_specularAA);
float volumePathLength = volumeThickness(v_uv) * volumeThicknessScale(u_modelMatrix);
float metalness = clamp(gosxS.metallic, 0.0, 1.0);
float coverage = u_opacity * clamp(v_instanceColor.a, 0.0, 1.0) * gosxS.alpha;
bool masked = u_alphaCutoff >= 0.0;
float blendTexAlpha = gosxS.alpha;
if (masked && coverage < u_alphaCutoff) discard;
float ambientOcclusion = clamp(gosxS.occlusion, 0.0, 1.0);
float emissiveStrength = 1.0;
vec3 emissiveColor = gosxS.emissive;
`;
  const normalBlock = `vec3 N = normalize(gosxS.normal);
if (!gl_FrontFacing) N = -N;
float surfaceClearcoat = gosxS.clearcoat, surfaceClearcoatRoughness = gosxS.clearcoatRoughness, surfaceSheen = gosxS.sheen, surfaceTransmission = gosxS.transmission;
` + lobeDecls;
  let out = sceneWebGLSelenaInsertAtMarker(sceneWebGLSelenaInsertAtMarker(v2.source, sceneWebGLSelenaMarker(material, "fragDecls"), ovr + hook, "void main() {"), sceneWebGLSelenaMarker(material, "fragOverrides"), "", "");
  const matMarked = sceneWebGLSelenaReplaceMarkedRegion(out, sceneWebGLSelenaMarker(material, "fragMaterialBegin"), sceneWebGLSelenaMarker(material, "fragMaterialEnd"), materialBlock);
  out = matMarked.replaced ? matMarked.source : sceneWebGLSelenaReplaceAnchorBounds(out, [["vec3 albedo", "u_albedo;"].join(" = "), ["vec3 albedo", "u_albedo;"].join("=")], ["if (u_unlit) {"], materialBlock).source;
  const normMarked = sceneWebGLSelenaReplaceMarkedRegion(out, sceneWebGLSelenaMarker(material, "fragNormalBegin"), sceneWebGLSelenaMarker(material, "fragNormalEnd"), normalBlock);
  out = normMarked.replaced ? normMarked.source : sceneWebGLSelenaReplaceAnchorBounds(out, ["vec3 N = normalize(v_normal);", "vec3 N=normalize(v_normal);"], ["vec3 V = normalize(u_cameraPosition - v_worldPosition);", "vec3 V=normalize(u_cameraPosition - v_worldPosition);"], normalBlock).source;
  if (out.indexOf("SelenaSurface gosxS") < 0 || out.indexOf("vec3 N = normalize(gosxS.normal);") < 0) throw new Error("[gosx] PBR fragment lost a Selena surface anchor");
  return out;
}

function sceneWebGLSelenaType(typeName: string): string {
  if (typeName === "vec2" || typeName === "vec3" || typeName === "vec4" || typeName === "mat3" || typeName === "mat4" || typeName === "int" || typeName === "uint" || typeName === "bool") return typeName;
  return "float";
}

function sceneWebGLSelenaVertexUniforms(source: string, vHook: string, material: any): string {
  const lines: string[] = [];
  if (source.indexOf("u_time") < 0 && vHook.indexOf("u_time") < 0) lines.push("uniform float u_time;");
  const fields = material.shaderLayout.uniformBlock && Array.isArray(material.shaderLayout.uniformBlock.fields) ? material.shaderLayout.uniformBlock.fields : [];
  const prefix = String(material.shaderLayout.surface && material.shaderLayout.surface.glUniformPrefix || "");
  for (const field of fields) {
    if (!field || typeof field.name !== "string") continue;
    const uname = prefix + field.name;
    if (vHook.indexOf(uname) >= 0 && !new RegExp("uniform\\s+\\S+\\s+" + uname + "\\b").test(vHook)) {
      const count = Math.floor(sceneNumber(field.count, 0));
      lines.push("uniform " + sceneWebGLSelenaType(String(field.type || "float")) + " " + uname + (count > 1 ? "[" + count + "]" : "") + ";");
    }
  }
  if (vHook.indexOf("SelenaDisplaceOut") >= 0 && vHook.indexOf("struct SelenaDisplaceOut") < 0) {
    lines.push("struct SelenaDisplaceOut {\n  vec3 position;\n  vec3 normal;\n};");
  }
  return lines.length > 0 ? lines.join("\n") + "\n" : "";
}

function sceneWebGLSelenaDisplaceCall(vHook: string): string {
  if (/\bSelenaDisplaceOut\s+selenaDisplace\s*\(/.test(vHook)) {
    return "  SelenaDisplaceOut gosxD = selenaDisplace(position, normal, uv, u_time);\n  position = gosxD.position;\n  normal = normalize(gosxD.normal);";
  }
  if (/\bvec3\s+selenaDisplace\s*\(/.test(vHook)) {
    return "  position = selenaDisplace(position, normal, uv, u_time);";
  }
  return "  selenaDisplace(position, normal, uv, u_time);";
}

function sceneWebGLSelenaSurfaceVertex(source: string, material: any): string {
  const vHook = sceneWebGLSelenaSurfaceVertexHook(material), ovr = sceneWebGLSelenaEmitOverrides(material, "vertex", vHook);
  if (!vHook) return ovr ? sceneWebGLSelenaInsertAtMarker(source, sceneWebGLSelenaMarker(material, "vertOverrides"), ovr, "void main() {") : source;
  const header = ovr + sceneWebGLSelenaVertexUniforms(source, vHook, material) + vHook + "\n";
  const applyFn = "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {\n" + sceneWebGLSelenaDisplaceCall(vHook) + "\n}";
  const displaceBegin = sceneWebGLSelenaMarker(material, "vertDisplaceBegin");
  const displaceEnd = sceneWebGLSelenaMarker(material, "vertDisplaceEnd");
  const displaceMarker = sceneWebGLSelenaMarker(material, "vertDisplace");
  const region = sceneWebGLSelenaReplaceMarkedRegion(source, displaceBegin, displaceEnd, header + applyFn);
  if (region.replaced) {
    return sceneWebGLSelenaInsertAtMarker(sceneWebGLSelenaInsertAtMarker(region.source, sceneWebGLSelenaMarker(material, "vertOverrides"), "", ""), sceneWebGLSelenaMarker(material, "vertDecls"), "", "void main() {");
  }
  if (source.indexOf(displaceMarker) >= 0) {
    return sceneWebGLSelenaInsertAtMarker(
      sceneWebGLSelenaInsertAtMarker(source, sceneWebGLSelenaMarker(material, "vertDecls"), header, "void main() {"),
      displaceMarker,
      applyFn,
      "",
    );
  }
  const placeholder = "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}";
  if (source.indexOf(placeholder) >= 0) {
    return source.replace(placeholder, header + applyFn);
  }
  const mainAt = source.indexOf("void main() {");
  if (mainAt < 0) throw new Error("[gosx] PBR vertex lost main() anchor");
  const head = source.slice(0, mainAt);
  const body = source.slice(mainAt + "void main() {".length)
    .replace(/\ba_position\b/g, "gosxPosition")
    .replace(/\ba_normal\b/g, "gosxNormal")
    .replace(/\ba_uv\b/g, "gosxUV");
  return head + header + applyFn + "\nvoid main() {\nvec3 gosxPosition = a_position;\nvec3 gosxNormal = a_normal;\nvec2 gosxUV = a_uv;\ngosxApplyCustomVertex(gosxPosition, gosxNormal, gosxUV);" + body;
}

// sceneWebGLSelenaSurfaceTextures binds the hook's textures through the standard
// slot descriptors once per material record.
function sceneWebGLSelenaSurfaceTextures(material: any): void {
  const list = material.shaderLayout.surfaceTextures;
  if (material._gosxSurfaceTextures === list) return;
  const descriptors: Record<string, any> = Object.assign({}, material.textureDescriptors || null);
  for (let i = 0; i < SCENE_WEBGL_SELENA_SURFACE_SLOTS.length; i++) {
    const texture = Array.isArray(list) ? list[i] : null;
    const uri = texture && typeof texture.uri === "string" ? texture.uri.trim() : "";
    const srgb = Boolean(texture && texture.colorSpace === "srgb");
    if (uri) descriptors[SCENE_WEBGL_SELENA_SURFACE_SLOTS[i][0]] = Object.assign({ uri: uri, role: srgb ? "base-color" : "data", colorSpace: srgb ? "srgb" : "linear", view: "2d", wrapS: 10497, wrapT: 10497 }, uri.indexOf("gosx:data:") === 0 && texture && texture.name ? { name: texture.name } : null);
    else delete descriptors[SCENE_WEBGL_SELENA_SURFACE_SLOTS[i][0]];
  }
  material.textureDescriptors = descriptors;
  material._gosxSurfaceTextures = list;
}

function sceneWebGLSelenaSurfaceCacheStatsRecord(cache: any): { hits: number; misses: number; warmups: number; failed: number } {
  if (!cache._gosxStats) cache._gosxStats = { hits: 0, misses: 0, warmups: 0, failed: 0 };
  return cache._gosxStats;
}

function sceneWebGLSelenaSurfaceStats(cache: Map<string, any>): { hits: number; misses: number; warmups: number; entries: number; failed: number } {
  const stats = cache ? sceneWebGLSelenaSurfaceCacheStatsRecord(cache) : { hits: 0, misses: 0, warmups: 0, failed: 0 };
  return { hits: stats.hits, misses: stats.misses, warmups: stats.warmups, entries: cache ? cache.size : 0, failed: stats.failed };
}

function sceneWebGLCreateSelenaSurfaceProgram(gl: WebGL2RenderingContext, material: any, skinned: boolean | "instanced"): any {
  // Detail layers and lobe maps go on top of what the hook returns.
  const detail = Boolean(material.detail), composed = sceneWebGLSelenaSurfaceFragment(SCENE_PBR_FRAGMENT_SOURCE, material);
  const fragment = scenePBRFragmentSourceForContext(gl, sceneWebGLSelenaSurfaceExtras(composed, detail, material));
  const inst = skinned === "instanced";
  const baseVertex = inst ? SCENE_PBR_INSTANCED_VERTEX_SOURCE : skinned ? SCENE_PBR_SKINNED_VERTEX_SOURCE : SCENE_PBR_VERTEX_SOURCE;
  const vertex = sceneWebGLSelenaSurfaceVertex(baseVertex, material);
  const fields = material.shaderLayout.uniformBlock && Array.isArray(material.shaderLayout.uniformBlock.fields) ? material.shaderLayout.uniformBlock.fields : [];
  const prefix = String(material.shaderLayout.surface.glUniformPrefix || "");
  const hasDisplace = Boolean(sceneWebGLSelenaSurfaceVertexHook(material));
  return scenePBRCreateProgramInfo(gl, vertex, fragment, skinned ? "Selena surface shader (skinned)" : "Selena surface shader", function(program: any) {
    const base = inst ? scenePBRFinalizeInstancedProgram(gl, { program: program }, false) : null, uniforms = base ? base.uniforms : scenePBRCacheBaseUniforms(gl, program);
    if (skinned && !inst) {
      uniforms.modelMatrix = gl.getUniformLocation(program, "u_modelMatrix");
      uniforms.hasSkin = gl.getUniformLocation(program, "u_hasSkin");
      uniforms.jointMatrices = gl.getUniformLocation(program, "u_jointMatrices[0]");
      uniforms.jointTexture = gl.getUniformLocation(program, "u_jointTexture"); uniforms.jointTexCount = gl.getUniformLocation(program, "u_jointTexCount");
    }
    const params: Array<{ field: any; location: any }> = [];
    for (const field of fields) {
      const location = field && typeof field.name === "string" ? gl.getUniformLocation(program, prefix + field.name) : null;
      if (location) params.push({ field: field, location: location });
    }
    if (detail) Object.assign(uniforms, { detail: gl.getUniformLocation(program, "u_detail[0]"), detailAtlas: gl.getUniformLocation(program, "u_detailAtlas") });
    const surfaceTime = hasDisplace ? gl.getUniformLocation(program, "u_time") : null;
    return { attributes: base ? base.attributes : scenePBRAttributeLocations(gl, program, skinned ? "position normal uv tangent joints weights" : "position normal uv tangent"), uniforms: uniforms, surface: params, surfaceTime: surfaceTime };
  });
}

function sceneWebGLSelenaSurfaceExtras(source: string, detail: boolean, material: any): string {
  return sceneWebGLPBRLobeFragment(sceneWebGLDetailFragment(source, detail), sceneWebGLMaterialHasPBRLobeMaps(material));
}

function sceneWebGLSelenaSurfaceProgramKey(material: any, skinned: boolean | "instanced", hook: string, vHook: string): string {
  const mode = skinned === "instanced" ? "instanced\n" : skinned ? "skinned\n" : "static\n";
  const mc = material && (material.shaderOverrides || material.overrideConstants) ? JSON.stringify([material.shaderOverrides, material.overrideConstants]) : "";
  return mode + Boolean(material.detail) + sceneWebGLMaterialHasPBRLobeMaps(material) + "\n" + JSON.stringify(material.shaderLayout.surface) + "\n" + mc + "\n" + hook + (vHook ? "\n#V\n" + vHook : "");
}

function sceneWebGLSelenaSurfaceProgramLookup(gl: WebGL2RenderingContext, cache: Map<string, any>, material: any, skinned: boolean | "instanced", warmup: boolean): any {
  const hook = sceneWebGLSelenaSurfaceHook(material);
  if (!hook) return null;
  const vHook = sceneWebGLSelenaSurfaceVertexHook(material);
  sceneWebGLSelenaSurfaceTextures(material);
  const stats = sceneWebGLSelenaSurfaceCacheStatsRecord(cache);
  const slot = skinned === "instanced" ? "_gosxGLSurfaceInstanced" : skinned ? "_gosxGLSurfaceSkinned" : "_gosxGLSurfaceStatic";
  const memo = material[slot], surface = material.shaderLayout.surface;
  const constants = String(Boolean(material.detail)) + sceneWebGLMaterialHasPBRLobeMaps(material) + ((surface.overrides || surface.stageConstants || material.shaderOverrides || material.overrideConstants) ? JSON.stringify([surface.overrides, surface.stageConstants, material.shaderOverrides, material.overrideConstants]) : "");
  let record = memo && memo.hook === material.customFragment && memo.vertexHook === material.customVertex && memo.surface === surface && memo.constants === constants && memo.cache === cache ? memo.record : null;
  if (record) {
    stats.hits++;
  } else {
    const key = sceneWebGLSelenaSurfaceProgramKey(material, skinned, hook, vHook);
    record = cache.get(key);
    if (record) {
      stats.hits++;
    } else {
      if (warmup) stats.warmups++;
      else stats.misses++;
      const info = sceneWebGLCreateSelenaSurfaceProgram(gl, material, skinned);
      if (!info) stats.failed++;
      record = info ? { program: info } : { failed: true };
      cache.set(key, record);
    }
    material[slot] = { hook: material.customFragment, vertexHook: material.customVertex, surface, constants, cache, record };
  }
  if (record.failed || scenePBRProgramFailed(record.program.program)) return null;
  return scenePBRProgramReady(gl, record.program.program) ? record.program : false;
}

function sceneWebGLSelenaSurfaceProgram(gl: WebGL2RenderingContext, cache: Map<string, any>, material: any, skinned: boolean | "instanced"): any {
  return sceneWebGLSelenaSurfaceProgramLookup(gl, cache, material, skinned, false);
}

function sceneWebGLWarmupSelenaSurfaces(gl: WebGL2RenderingContext, cache: Map<string, any>, materials: any[], variants: Array<boolean | "instanced"> = [false]): { hits: number; misses: number; warmups: number; entries: number; failed: number } {
  for (const material of Array.isArray(materials) ? materials : []) {
    if (!sceneWebGLSelenaSurfaceHook(material)) continue;
    for (const skinned of variants) {
      sceneWebGLSelenaSurfaceProgramLookup(gl, cache, material, skinned, true);
    }
  }
  return sceneWebGLSelenaSurfaceStats(cache);
}

function sceneWebGLAuthoredProgram(gl: WebGL2RenderingContext, cache: Map<string, any>, material: any, skinned: boolean, ensureCustom: (material: any) => any, obj: any = null, creators: any = null): any {
  const surface = sceneWebGLSelenaSurfaceProgram(gl, cache, material, skinned);
  if (surface !== null) return surface;
  return (creators && window.__gosx_scene3d_asset_ext.uv1.use?.(gl, obj, material, skinned, creators)) || (skinned ? null : ensureCustom(material));
}

function sceneSelenaUniformValueEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a === "number" || typeof b === "number" || !a || !b || typeof a.length !== "number" || b.length !== a.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function sceneSelenaSnapshotUniformValue(v: any): any {
  return (typeof v === "number" || typeof v === "boolean") ? v : (v && typeof v.length === "number" && v.length <= 64 ? Array.from(v as any) : undefined);
}

function sceneWebGLUploadSelenaSurface(gl: WebGL2RenderingContext, info: any, material: any, resolve: any): void {
  if (!info || !info.surface) return;
  const layout = material.shaderLayout;
  const cache: any[] = info._lastUniforms || (info._lastUniforms = []);
  for (let i = 0; i < info.surface.length; i++) {
    const param = info.surface[i], val = resolve(material, layout, param.field, material);
    if (i in cache && cache[i] !== undefined && sceneSelenaUniformValueEqual(cache[i], val)) continue;
    sceneSelenaUploadUniform(gl, param.location, param.field.type, val, Math.floor(sceneNumber(param.field.count, 0)));
    cache[i] = sceneSelenaSnapshotUniformValue(val);
  }
  if (info.surfaceTime) {
    const t = sceneNumber(resolve(material, layout, { name: "time", type: "float", class: "context" }, material), 0);
    if (info._lastTime !== t) { gl.uniform1f(info.surfaceTime, t); info._lastTime = t; }
  }
}

function sceneWebGLDisposeSelenaSurfaces(cache: Map<string, any>, disposeProgram: (info: any) => void): void {
  for (const record of cache.values()) disposeProgram(record && record.program);
  cache.clear();
}
