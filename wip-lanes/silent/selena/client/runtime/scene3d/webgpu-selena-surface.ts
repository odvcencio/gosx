// Selena surface-kind materials on WebGPU, the twin of the WebGL2 Selena
// surface module. The WGSL hook (`fn selenaSurface(selenaGeo) ->
// SelenaSurface`, bindings.SurfaceABI "selena.surface.v1", Surface v2 Wave B
// lobe outputs + optional `selenaDisplace`, and Surface v3 structured
// composition hooks + WGSL `override` specialization constants) replaces the
// material-resolution block of the standard PBR fragment, so the surface is
// shaded by the standard lights, shadows, image light, fog and tone mapping.
// Its textures ride the standard material group's slots; its params are one
// uniform buffer at @group(2) @binding(0).

const SCENE_WEBGPU_SELENA_SURFACE_ABI = "selena.surface.v1";
const SCENE_WEBGPU_SELENA_SURFACE_ABI_V2 = "selena.surface.v2";
const SCENE_WEBGPU_SELENA_SURFACE_ABI_V3 = "selena.surface.v3";
const SCENE_WEBGPU_SELENA_SURFACE_V2_LOBES = [
  "clearcoatRoughness", "sheenColor", "sheenRoughness",
  "iridescence", "iridescenceIOR", "iridescenceThickness",
  "anisotropy", "anisotropyRotation", "dispersion",
];
const SCENE_WEBGPU_SELENA_V3_MARKERS = {
  fragOverrides: "/* @selena:frag:overrides */",
  fragDecls: "/* @selena:frag:decls */",
  fragDerivatives: "/* @selena:frag:derivatives */",
  fragMaterialBegin: "/* @selena:frag:material:begin */",
  fragMaterialEnd: "/* @selena:frag:material:end */",
  fragNormalBegin: "/* @selena:frag:normal:begin */",
  fragNormalEnd: "/* @selena:frag:normal:end */",
  fragSurfaceOverride: "/* @selena:frag:surface-override */",
  vertOverrides: "/* @selena:vert:overrides */",
  vertDecls: "/* @selena:vert:decls */",
  vertDisplace: "/* @selena:vert:displace */",
  vertDisplaceBegin: "/* @selena:vert:displace:begin */",
  vertDisplaceEnd: "/* @selena:vert:displace:end */",
};
// Slot i: [descriptor name, texture binding, sampler binding]. Same order as
// the WebGL twin and createMaterialBindGroup.
const SCENE_WEBGPU_SELENA_SURFACE_SLOTS = [["baseColor", "albedoTex", "albedoSamp"], ["normal", "normalTex", "normalSamp"],
  ["roughness", "roughnessTex", "roughnessSamp"], ["metalness", "metalnessTex", "metalnessSamp"],
  ["emissive", "emissiveTex", "emissiveSamp"], ["occlusion", "occlusionTex", "occlusionSamp"]];

function sceneWebGPUSelenaSurfaceMeta(material: any): any {
  const layout = material && material.shaderBackend === "selena" ? material.shaderLayout : null;
  if (!layout || layout.kind !== "surface" || !layout.surface) return null;
  const surface = layout.surface;
  if (surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI) return surface;
  if (surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V2 && (surface.version === 2 || Array.isArray(surface.outputs))) return surface;
  if (surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V3 && (
    surface.version === 3 || surface.version === 2 || Array.isArray(surface.outputs) ||
    Boolean(surface.overrides) || Boolean(surface.stageConstants) || Boolean(surface.hooks)
  )) return surface;
  return null;
}

// sceneWebGPUSelenaSurfaceHook returns the material's WGSL surface hook, or "" when
// the material is not a usable surface-kind Selena material.
function sceneWebGPUSelenaSurfaceHook(material: any): string {
  if (!sceneWebGPUSelenaSurfaceMeta(material)) return "";
  return typeof material.customFragmentWGSL === "string" ? material.customFragmentWGSL.trim() : "";
}

function sceneWebGPUSelenaSurfaceVertexHook(material: any): string {
  if (!sceneWebGPUSelenaSurfaceHook(material)) return "";
  const vertex = typeof material.customVertexWGSL === "string" ? material.customVertexWGSL.trim() : "";
  return vertex && vertex.indexOf("selenaDisplace") >= 0 ? vertex : "";
}

function sceneWebGPUSelenaSurfaceOutputs(material: any): Set<string> {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  const out: Set<string> = new Set();
  if (!surface) return out;
  if (Array.isArray(surface.outputs)) {
    for (const name of surface.outputs) {
      if (typeof name === "string" && name) out.add(name);
    }
    return out;
  }
  if (surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V2 || surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V3 || Number(surface.version) >= 2) {
    for (const name of SCENE_WEBGPU_SELENA_SURFACE_V2_LOBES) out.add(name);
  }
  return out;
}

function sceneWebGPUSelenaMarker(material: any, key: keyof typeof SCENE_WEBGPU_SELENA_V3_MARKERS): string {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  const custom = surface && surface.hooks && typeof surface.hooks[key] === "string" ? surface.hooks[key].trim() : "";
  return custom || SCENE_WEBGPU_SELENA_V3_MARKERS[key];
}

function sceneWebGPUSelenaReplaceMarkedRegion(source: string, beginMarker: string, endMarker: string, replacement: string): { source: string; replaced: boolean } {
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

function sceneWebGPUSelenaReplaceAnchorBounds(source: string, startAnchor: string, endAnchor: string, replacement: string): { source: string; replaced: boolean } {
  const startIdx = source.indexOf(startAnchor);
  if (startIdx < 0) return { source: source, replaced: false };
  const prevNl = source.lastIndexOf("\n", startIdx);
  const lineStart = prevNl < 0 ? 0 : prevNl + 1;
  const endRel = source.indexOf(endAnchor, startIdx);
  if (endRel < 0) return { source: source, replaced: false };
  const endPrevNl = source.lastIndexOf("\n", endRel);
  const endLineStart = endPrevNl < 0 ? endRel : endPrevNl + 1;
  const stop = endLineStart < lineStart ? endRel : endLineStart;
  return { source: source.slice(0, lineStart) + replacement + source.slice(stop), replaced: true };
}

function sceneWebGPUSelenaInsertAtMarker(source: string, marker: string, snippet: string, fallbackAnchor: string): string {
  const idx = source.indexOf(marker);
  if (idx >= 0) {
    return source.slice(0, idx) + snippet + source.slice(idx + marker.length);
  }
  if (!fallbackAnchor) return source;
  const fallbackIdx = source.indexOf(fallbackAnchor);
  if (fallbackIdx < 0) return source;
  return source.slice(0, fallbackIdx) + snippet + source.slice(fallbackIdx);
}

function sceneWebGPUSelenaNormalizeConstantValue(typeName: string, raw: any): number | null {
  if (typeof raw === "boolean") return raw ? 1 : 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (typeName === "bool") return n !== 0 ? 1 : 0;
  if (typeName === "u32") return Math.max(0, Math.trunc(n));
  if (typeName === "i32") return Math.trunc(n);
  return n;
}

function sceneWebGPUSelenaFormatOverrideDefault(typeName: string, n: number): string {
  if (typeName === "bool") return n !== 0 ? "true" : "false";
  if (typeName === "u32") return String(Math.max(0, Math.trunc(n))) + "u";
  if (typeName === "i32") return String(Math.trunc(n));
  const s = String(n);
  return s.indexOf(".") >= 0 || s.indexOf("e") >= 0 || s.indexOf("E") >= 0 ? s : s + ".0";
}

function sceneWebGPUSelenaOverrideSpecs(material: any): any[] {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  if (!surface || !Array.isArray(surface.overrides)) return [];
  return surface.overrides.filter(function(spec: any) { return spec && typeof spec.name === "string" && spec.name.trim() !== ""; });
}

function sceneWebGPUSelenaStageMatches(specStage: any, targetStage: "fragment" | "vertex"): boolean {
  const s = typeof specStage === "string" && specStage ? specStage.trim().toLowerCase() : "fragment";
  return s === "both" || s === targetStage;
}

function sceneWebGPUSelenaEmitOverrides(material: any, stage: "fragment" | "vertex", existingSource: string): string {
  const specs = sceneWebGPUSelenaOverrideSpecs(material);
  if (!specs.length) return "";
  const lines: string[] = [];
  for (const spec of specs) {
    if (!sceneWebGPUSelenaStageMatches(spec.stage, stage)) continue;
    const name = String(spec.name).trim();
    if (new RegExp("\\boverride\\s+" + name + "\\b").test(existingSource)) continue;
    const typeName = typeof spec.type === "string" && spec.type ? spec.type.trim() : "f32";
    const defVal = sceneWebGPUSelenaNormalizeConstantValue(typeName, spec.default !== undefined ? spec.default : 0);
    const idPrefix = spec.id !== undefined && spec.id !== null && Number.isFinite(Number(spec.id)) ? "@id(" + Math.trunc(Number(spec.id)) + ") " : "";
    lines.push(idPrefix + "override " + name + ": " + typeName + " = " + sceneWebGPUSelenaFormatOverrideDefault(typeName, defVal || 0) + ";");
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

// sceneWebGPUSelenaStageConstants resolves GPUProgrammableStage.constants
// metadata for a surface material and stage ("fragment" or "vertex").
function sceneWebGPUSelenaStageConstants(material: any, stage: "fragment" | "vertex", extraConstants?: Record<string, any>): Record<string, number> | undefined {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  if (!surface) return undefined;
  const out: Record<string, number> = {};
  const specByName: Record<string, [string, string, boolean]> = {};
  for (const spec of sceneWebGPUSelenaOverrideSpecs(material)) {
    const name = String(spec.name).trim();
    const t = typeof spec.type === "string" && spec.type ? spec.type.trim() : "f32";
    const k = spec.id != null && Number.isFinite(Number(spec.id)) ? String(Math.trunc(Number(spec.id))) : name;
    const ok = sceneWebGPUSelenaStageMatches(spec.stage, stage);
    specByName[name] = [k, t, ok];
    if (!ok) continue;
    const n = sceneWebGPUSelenaNormalizeConstantValue(t, spec.value ?? spec.default ?? 0);
    if (n !== null) out[k] = n;
  }
  const precomputed = surface.stageConstants?.[stage];
  if (precomputed && typeof precomputed === "object") {
    for (const k of Object.keys(precomputed)) {
      const info = specByName[k], n = sceneWebGPUSelenaNormalizeConstantValue(info ? info[1] : "f32", precomputed[k]);
      if (n !== null) out[info ? info[0] : k] = n;
    }
  }
  const overridesBag = (material && (material.overrideConstants || material.shaderOverrides)) || null;
  for (const bag of [overridesBag, extraConstants || null]) {
    if (!bag || typeof bag !== "object") continue;
    for (const k of Object.keys(bag)) {
      const info = specByName[k];
      if (info && !info[2]) continue;
      const n = sceneWebGPUSelenaNormalizeConstantValue(info ? info[1] : (typeof bag[k] === "boolean" ? "bool" : "f32"), bag[k]);
      if (n !== null) out[info ? info[0] : k] = n;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// sceneWebGPUSelenaStageOptions builds a WebGPU GPUProgrammableStage
// descriptor ({ module, entryPoint, constants? }) from a surface variant.
function sceneWebGPUSelenaStageOptions(variant: any, stage: "fragment" | "vertex" | "instancedVertex" | "instancedCullVertex", entryPoint: string, extraConstants?: Record<string, any>): { module: any; entryPoint: string; constants?: Record<string, number> } | null {
  if (!variant) return null;
  const mod = variant[stage];
  if (!mod) return null;
  const constStage: "fragment" | "vertex" = stage === "fragment" ? "fragment" : "vertex";
  const baseConsts = variant.constants && variant.constants[constStage] ? variant.constants[constStage] : null;
  let merged: Record<string, number> | undefined;
  if (baseConsts || extraConstants) {
    merged = Object.assign({}, baseConsts || {});
    if (extraConstants) {
      for (const k of Object.keys(extraConstants)) {
        const v = sceneWebGPUSelenaNormalizeConstantValue(typeof extraConstants[k] === "boolean" ? "bool" : "f32", extraConstants[k]);
        if (v !== null) merged[k] = v;
      }
    }
    if (Object.keys(merged).length === 0) merged = undefined;
  }
  const out: { module: any; entryPoint: string; constants?: Record<string, number> } = { module: mod, entryPoint: entryPoint };
  if (merged) out.constants = merged;
  return out;
}

function sceneWebGPUSelenaSurfaceApplyV2Lobes(source: string, outputs: Set<string>): { source: string; decls: string } {
  if (outputs.size === 0) return { source: source, decls: "" };
  let out = source;
  const decls: string[] = [];
  if (outputs.has("dispersion") && out.indexOf("material.dispersion") >= 0) {
    out = out
      .replace("var<private> gosxSpecularRadiance: vec3f;", "var<private> gosxSpecularRadiance: vec3f;\nvar<private> gosxSurfaceDispersion: f32 = 0.0;")
      .replace(/max\(\s*material\.dispersion\s*,\s*0(?:\.0*)?\s*\)/, "max(gosxSurfaceDispersion, 0.0)");
    decls.push("    gosxSurfaceDispersion = gosxS.dispersion;");
  }
  const colorAt = out.indexOf("fn gosxPBRColor(in: VertexOutput) -> vec4f {");
  if (colorAt < 0) return { source: out, decls: decls.join("\n") };
  let head = out.slice(0, colorAt);
  let tail = out.slice(colorAt);
  if (outputs.has("sheenColor")) {
    decls.push("    let surfaceSheenColor = gosxS.sheenColor;");
    tail = tail.replace(/\bmaterial\.sheenColor\b/g, "surfaceSheenColor");
  }
  if (outputs.has("sheenRoughness")) {
    decls.push("    let surfaceSheenRoughness = clamp(gosxS.sheenRoughness, 0.07, 1.0);");
    tail = tail.replace(/\bmaterial\.sheenRoughness\b/g, "surfaceSheenRoughness");
  }
  if (outputs.has("iridescenceThickness")) {
    decls.push("    let surfaceIridescenceThickness = max(gosxS.iridescenceThickness, 0.0);");
    tail = tail.replace(/\bmaterial\.iridescenceThicknessMax\b/g, "surfaceIridescenceThickness");
  }
  if (outputs.has("anisotropy")) {
    decls.push("    let surfaceAnisotropy = clamp(gosxS.anisotropy, -1.0, 1.0);");
    tail = tail.replace(/\bmaterial\.anisotropy\b/g, "surfaceAnisotropy");
  }
  if (outputs.has("anisotropyRotation")) {
    decls.push("    let surfaceAnisotropyRotation = gosxS.anisotropyRotation;");
    tail = tail.replace(/\bmaterial\.anisotropyRotation\b/g, "surfaceAnisotropyRotation");
  }
  if (outputs.has("iridescence")) tail = tail.replace(/\bmaterial\.iridescence\b/g, "gosxS.iridescence");
  if (outputs.has("iridescenceIOR")) tail = tail.replace(/\bmaterial\.iridescenceIOR\b/g, "max(gosxS.iridescenceIOR, 1.0)");
  return { source: head + tail, decls: decls.join("\n") };
}

// sceneWebGPUSelenaSurfaceFragment composes a Selena surface hook into the
// standard PBR fragment via ABI v3 structured markers or bounded legacy anchors.
function sceneWebGPUSelenaSurfaceFragment(source: string, material: any): string {
  let hook = sceneWebGPUSelenaSurfaceHook(material);
  const names = material.shaderLayout.surface.textureNames || [];
  for (let i = 0; i < names.length && i < SCENE_WEBGPU_SELENA_SURFACE_SLOTS.length; i++) {
    hook = hook.split(names[i] + "Sampler").join(SCENE_WEBGPU_SELENA_SURFACE_SLOTS[i][2]).replace(new RegExp("\\b" + names[i] + "\\b", "g"), SCENE_WEBGPU_SELENA_SURFACE_SLOTS[i][1]);
  }
  const v2 = sceneWebGPUSelenaSurfaceApplyV2Lobes(source, sceneWebGPUSelenaSurfaceOutputs(material));
  const lobeDecls = v2.decls ? v2.decls + "\n" : "";
  const overrideDecls = sceneWebGPUSelenaEmitOverrides(material, "fragment", v2.source + "\n" + hook);
  const materialBlock = `let gosxS = selenaSurface(SelenaSurfaceGeo(in.worldPos, normalize(in.normal), in.uv, in.tangent, in.bitangent, normalize(frame.cameraPos - in.worldPos), in.instanceColor));
var albedo = gosxS.baseColor${hook.indexOf("selenaGeo.color") < 0 ? " * in.instanceColor.rgb" : ""};
let finalOpacity = material.opacity * clamp(in.instanceColor.a, 0.0, 1.0);
let cutoff = material.alphaCutoff;
let alphaEnabled = cutoff >= 0.0;
let coverage = finalOpacity * gosxS.alpha;
let blendOpacity = coverage;
var roughness = clamp(gosxS.roughness, 0.04, 1.0);
roughness = gsxSpecularRoughness(normalize(gosxS.normal), roughness, vec2f(material.specularAAVariance, material.volume.w));
let volumePathLength = volumeThickness(in.uv) * volumeThicknessScale(gosxObject.model);
var metalness = clamp(gosxS.metallic, 0.0, 1.0);
var ambientOcclusion = clamp(gosxS.occlusion, 0.0, 1.0);
let emissiveStrength = 1.0;
var emissiveColor = gosxS.emissive;
`;
  const normalBlock = `var N = normalize(gosxS.normal); if (!gosxFrontFacing) { N = -N; }
let surfaceClearcoat = gosxS.clearcoat; var surfaceClearcoatRoughness = gosxS.clearcoatRoughness; let surfaceSheen = gosxS.sheen; var surfaceTransmission = gosxS.transmission; gosxLastNR = vec4f(N * 0.5 + 0.5, roughness);
` + lobeDecls;

  const pbrColorAnchor = "fn gosxPBRColor(in: VertexOutput) -> vec4f {";
  let out = v2.source;
  if (overrideDecls) {
    out = sceneWebGPUSelenaInsertAtMarker(out, sceneWebGPUSelenaMarker(material, "fragOverrides"), overrideDecls, pbrColorAnchor);
  }
  out = sceneWebGPUSelenaInsertAtMarker(out, sceneWebGPUSelenaMarker(material, "fragDecls"), hook + "\n", pbrColorAnchor);
  const matMarked = sceneWebGPUSelenaReplaceMarkedRegion(
    out,
    sceneWebGPUSelenaMarker(material, "fragMaterialBegin"),
    sceneWebGPUSelenaMarker(material, "fragMaterialEnd"),
    materialBlock,
  );
  out = matMarked.replaced
    ? matMarked.source
    : sceneWebGPUSelenaReplaceAnchorBounds(out, ["var albedo", "material.albedo;"].join(" = "), "if (material.unlit != 0u) {", materialBlock).source;

  const normMarked = sceneWebGPUSelenaReplaceMarkedRegion(
    out,
    sceneWebGPUSelenaMarker(material, "fragNormalBegin"),
    sceneWebGPUSelenaMarker(material, "fragNormalEnd"),
    normalBlock,
  );
  out = normMarked.replaced
    ? normMarked.source
    : sceneWebGPUSelenaReplaceAnchorBounds(out, "var N = normalize(in.normal);", "let V = normalize(frame.cameraPos - in.worldPos);", normalBlock).source;

  if (out.indexOf("let gosxS = selenaSurface(") < 0 || out.indexOf("var N = normalize(gosxS.normal);") < 0) throw new Error("[gosx] PBR fragment lost a Selena surface anchor");
  return out;
}

function sceneWebGPUWGSLType(typeName: string): string {
  switch (typeName) {
  case "vec2": return "vec2<f32>";
  case "vec3": return "vec3<f32>";
  case "vec4": return "vec4<f32>";
  case "mat3": return "mat3x3<f32>";
  case "mat4": return "mat4x4<f32>";
  case "int": return "i32";
  case "uint":
  case "bool": return "u32";
  default: return "f32";
  }
}

function sceneWebGPUSelenaArrayElemType(t: string): string { switch (t) { case "int": return "vec4<i32>"; case "uint": case "bool": return "vec4<u32>"; case "mat3": return "mat3x3<f32>"; case "mat4": return "mat4x4<f32>"; default: return "vec4<f32>"; } }
function sceneWebGPUSelenaVertexParamsBlock(material: any, vHook: string): { decl: string; timeExpr: string } {
  const fields = sceneWebGPUSelenaSurfaceFields(material);
  const hasTime = fields.some(function(f: any) { return f && f.name === "time"; });
  if (vHook.indexOf("var<uniform> selenaParams") >= 0 || vHook.indexOf("var<uniform> selenaDisplaceFrame") >= 0) {
    return { decl: "", timeExpr: hasTime ? "selenaParams.time" : "selenaParams.gosxDisplaceTime.x" };
  }
  if (fields.length === 0) {
    return {
      decl: "struct SelenaDisplaceFrame {\n  gosxDisplaceTime : vec4<f32>,\n};\n@group(2) @binding(0) var<uniform> selenaDisplaceFrame : SelenaDisplaceFrame;\n",
      timeExpr: "selenaDisplaceFrame.gosxDisplaceTime.x",
    };
  }
  const lines: string[] = ["struct SelenaSurfaceParams {"];
  for (const field of fields) {
    if (!field || typeof field.name !== "string") continue;
    const fieldType = String(field.type || "float"); const wgslT = sceneWebGPUWGSLType(fieldType);
    const count = Math.floor(sceneNumber(field.count, 0));
    const arrT = sceneWebGPUSelenaArrayElemType(fieldType);
    lines.push("  " + field.name + " : " + (count > 1 ? "array<" + arrT + ", " + count + ">" : wgslT) + ",");
  }
  if (!hasTime) lines.push("  gosxDisplaceTime : vec4<f32>,");
  lines.push("};");
  lines.push("@group(2) @binding(0) var<uniform> selenaParams : SelenaSurfaceParams;");
  return {
    decl: lines.join("\n") + "\n",
    timeExpr: hasTime ? "selenaParams.time" : "selenaParams.gosxDisplaceTime.x",
  };
}

// sceneWebGPUSelenaSurfaceVertex composes an optional `selenaDisplace` hook into static/instanced WGSL PBR vertex shaders before transforms.
function sceneWebGPUSelenaSurfaceVertex(source: string, material: any): string {
  const vHook = sceneWebGPUSelenaSurfaceVertexHook(material);
  if (!vHook) return source;
  const params = sceneWebGPUSelenaVertexParamsBlock(material, vHook);
  const structOut = vHook.indexOf("SelenaDisplaceOut") >= 0 && vHook.indexOf("struct SelenaDisplaceOut") < 0
    ? "struct SelenaDisplaceOut {\n  position : vec3<f32>,\n  normal : vec3<f32>,\n};\n" : "";
  const overrideDecls = sceneWebGPUSelenaEmitOverrides(material, "vertex", source + "\n" + vHook);
  const declsSnippet = overrideDecls + structOut + params.decl + vHook + "\n";
  const call = /->\s*SelenaDisplaceOut\b/.test(vHook)
    ? "let gosxD = selenaDisplace(gosxPos, gosxNorm, gosxUV, " + params.timeExpr + "); gosxPos = gosxD.position; gosxNorm = normalize(gosxD.normal);"
    : "gosxPos = selenaDisplace(gosxPos, gosxNorm, gosxUV, " + params.timeExpr + ");";
  const displaceInit = "var gosxPos = in.position;\nvar gosxNorm = in.normal;\nvar gosxUV = in.uv;\n" + call + "\n";

  const entryMarker = "@vertex fn vertexMain(";
  const displaceMarker = sceneWebGPUSelenaMarker(material, "vertDisplace");
  const displaceBegin = sceneWebGPUSelenaMarker(material, "vertDisplaceBegin");
  const displaceEnd = sceneWebGPUSelenaMarker(material, "vertDisplaceEnd");
  const hasStructuredDisplace = source.indexOf(displaceMarker) >= 0 || source.indexOf(displaceBegin) >= 0;

  if (hasStructuredDisplace) {
    let out = source;
    if (overrideDecls) {
      out = sceneWebGPUSelenaInsertAtMarker(out, sceneWebGPUSelenaMarker(material, "vertOverrides"), overrideDecls, entryMarker);
    }
    out = sceneWebGPUSelenaInsertAtMarker(out, sceneWebGPUSelenaMarker(material, "vertDecls"), structOut + params.decl + vHook + "\n", entryMarker);
    const region = sceneWebGPUSelenaReplaceMarkedRegion(out, displaceBegin, displaceEnd, displaceInit);
    out = region.replaced
      ? region.source
      : sceneWebGPUSelenaInsertAtMarker(out, displaceMarker, displaceInit, "");
    const displaceAt = out.indexOf(displaceInit);
    if (displaceAt >= 0) {
      const before = out.slice(0, displaceAt + displaceInit.length);
      const after = out.slice(displaceAt + displaceInit.length)
        .replace(/\bin\.position\b/g, "gosxPos")
        .replace(/\bin\.normal\b/g, "gosxNorm")
        .replace(/\bin\.uv\b/g, "gosxUV");
      return before + after;
    }
  }

  const entryAt = source.indexOf(entryMarker);
  const outDecl = "var out: VertexOutput;";
  const outAt = source.indexOf(outDecl, entryAt);
  if (entryAt < 0 || outAt < 0) throw new Error("[gosx] PBR vertex lost a Selena displace anchor");
  const head = source.slice(0, entryAt);
  const mid = source.slice(entryAt, outAt + outDecl.length);
  const tail = source.slice(outAt + outDecl.length)
    .replace(/\bin\.position\b/g, "gosxPos")
    .replace(/\bin\.normal\b/g, "gosxNorm")
    .replace(/\bin\.uv\b/g, "gosxUV");
  return head + declsSnippet + mid + "\n" + displaceInit.trimEnd() + tail;
}

// sceneWebGPUSelenaSurfaceTextures binds the hook's textures through the standard
// slot descriptors once per material record.
function sceneWebGPUSelenaSurfaceTextures(material: any): void {
  const list = material.shaderLayout.surfaceTextures;
  if (material._gosxSurfaceTextures === list) return;
  const descriptors: Record<string, any> = Object.assign({}, material.textureDescriptors || null);
  for (let i = 0; i < SCENE_WEBGPU_SELENA_SURFACE_SLOTS.length; i++) {
    const texture = Array.isArray(list) ? list[i] : null;
    const uri = texture && typeof texture.uri === "string" ? texture.uri.trim() : "";
    const srgb = Boolean(texture && texture.colorSpace === "srgb");
    const slot = SCENE_WEBGPU_SELENA_SURFACE_SLOTS[i][0];
    if (uri) {
      descriptors[slot] = { uri: uri, role: srgb ? "base-color" : "data", colorSpace: srgb ? "srgb" : "linear", view: "2d", wrapS: 10497, wrapT: 10497 };
      if (uri.indexOf("gosx:data:") === 0 && texture && texture.name) descriptors[slot].name = texture.name;
      if (texture.previewURI && texture.refinementURI) {
        descriptors[slot].previewURI = texture.previewURI;
        descriptors[slot].refinementURI = texture.refinementURI;
      }
    } else delete descriptors[slot];
  }
  material.textureDescriptors = descriptors;
  material._gosxSurfaceTextures = list;
}

function sceneWebGPUSelenaSurfaceResources(): { variants: Map<string, any>; modules: Map<string, any>; states: Set<any>; frame: number; stats: { hits: number; misses: number; warmups: number; capabilityNegotiation: { checks: number; fallbacks: number; lastRequired: string[]; lastMissing: string[]; selected: string } } } {
  return { variants: new Map(), modules: new Map(), states: new Set(), frame: 0, stats: { hits: 0, misses: 0, warmups: 0, capabilityNegotiation: { checks: 0, fallbacks: 0, lastRequired: [], lastMissing: [], selected: "none" } } };
}

function sceneWebGPUSelenaSurfaceStats(resources: any): { hits: number; misses: number; warmups: number; variants: number; states: number; capabilityNegotiation: { checks: number; fallbacks: number; lastRequired: string[]; lastMissing: string[]; selected: string } } {
  const stats = resources && resources.stats ? resources.stats : { hits: 0, misses: 0, warmups: 0 };
  return {
    hits: stats.hits,
    misses: stats.misses,
    warmups: stats.warmups,
    variants: resources && resources.variants ? resources.variants.size : 0,
    states: resources && resources.states ? resources.states.size : 0,
    capabilityNegotiation: stats.capabilityNegotiation || { checks: 0, fallbacks: 0, lastRequired: [], lastMissing: [], selected: "none" },
  };
}

function sceneWebGPUSelenaSurfaceFields(material: any): any[] {
  const block = material.shaderLayout.uniformBlock;
  return block && Array.isArray(block.fields) ? block.fields : [];
}

function sceneWebGPUSelenaWGSLRequirements(sources: any): string[] {
  const sourceList = Array.isArray(sources) ? sources : [sources];
  const code = sourceList.filter(function(source: any) { return typeof source === "string"; }).join("\n");
  const required = new Set<string>();
  if (/^[ \t]*enable[ \t]+f16[ \t]*;/m.test(code)) required.add("shader-f16");
  if (/^[ \t]*enable[ \t]+subgroups[ \t]*;/m.test(code)) required.add("subgroups");
  const bindingArrays = /\bvar\s*(?:<([^>]+)>)?\s+[A-Za-z_]\w*\s*:\s*binding_array\s*<([^>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = bindingArrays.exec(code))) {
    const addressSpace = match[1] || "";
    const elementType = match[2] || "";
    required.add(/storage/i.test(addressSpace) || /storage/i.test(elementType) ? "storage-resource-binding-array" : "texture-binding-array");
  }
  return Array.from(required);
}

function sceneWebGPUSelenaMissingFeatures(device: any, resources: any, required: string[]): string[] {
  const deviceFeatures = device && device.features;
  const adapter = resources && (resources.adapter || resources.gpuAdapter || (resources.capabilities && resources.capabilities.adapter)) || device && device.adapter;
  const features = deviceFeatures && typeof deviceFeatures.has === "function" ? deviceFeatures : adapter && adapter.features;
  return required.filter(function(feature: string) { return !features || typeof features.has !== "function" || !features.has(feature); });
}

function sceneWebGPUSelenaCapabilityDecision(device: any, resources: any, sources: any): { required: string[]; missing: string[]; supported: boolean } {
  const required = sceneWebGPUSelenaWGSLRequirements(sources);
  const missing = sceneWebGPUSelenaMissingFeatures(device, resources, required);
  const stats = resources.stats || (resources.stats = { hits: 0, misses: 0, warmups: 0 });
  const telemetry = stats.capabilityNegotiation || (stats.capabilityNegotiation = { checks: 0, fallbacks: 0, lastRequired: [], lastMissing: [], selected: "none" });
  telemetry.checks++;
  telemetry.lastRequired = required.slice();
  telemetry.lastMissing = missing.slice();
  telemetry.selected = missing.length ? "standard-pbr-fallback" : "selena-surface";
  if (missing.length) telemetry.fallbacks++;
  return { required: required, missing: missing, supported: missing.length === 0 };
}

function sceneWebGPUSelenaFallbackVariant(material: any, surface: any, constsKey: string, resources: any, missing: string[]): null {
  material._gosxWGPUSurfaceVariant = {
    hook: material.customFragmentWGSL,
    vertexHook: material.customVertexWGSL,
    surface: surface,
    constsKey: constsKey,
    resources: resources,
    variant: null,
    fallbackVariant: "standard-pbr",
    missingFeatures: missing.slice(),
  };
  return null;
}

function sceneWebGPUSelenaModule(device: any, resources: any, label: string, code: string): any {
  const missing = sceneWebGPUSelenaMissingFeatures(device, resources, sceneWebGPUSelenaWGSLRequirements(code));
  if (missing.length) throw new Error("[gosx] refusing Selena WGSL requiring unavailable WebGPU features: " + missing.join(", "));
  const modules = resources.modules || (resources.modules = new Map());
  const cacheKey = label + "\n" + code;
  let mod = modules.get(cacheKey);
  if (!mod) {
    mod = device.createShaderModule({ label: label, code: code });
    modules.set(cacheKey, mod);
  }
  return mod;
}

function sceneWebGPUSelenaBuildVariant(opts: {
  device: any;
  resources: any;
  material: any;
  surface: any;
  constsKey: string;
  layouts: any[];
  sources: { fragment: string; vertex: string; instanced: string };
  vHook: string;
  consts: { fragment: Record<string, number> | undefined; vertex: Record<string, number> | undefined };
}): any {
  const { device, resources, material, surface, constsKey, layouts, sources, vHook, consts } = opts;
  const fields = sceneWebGPUSelenaSurfaceFields(material);
  const hasDisplace = vHook !== "";
  const hasTime = fields.some(function(f: any) { return f && f.name === "time"; });
  const params = fields.length > 0 || hasDisplace;
  const visibility = hasDisplace ? (GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT) : GPUShaderStage.FRAGMENT;
  const staticVertexSrc = hasDisplace ? (sources.vertex || (typeof WGSL_PBR_VERTEX === "string" ? WGSL_PBR_VERTEX : "")) : "";
  const instVertexSrc = hasDisplace ? (sources.instanced || (typeof WGSL_PBR_INSTANCED_VERTEX === "string" ? WGSL_PBR_INSTANCED_VERTEX : "")) : "";
  const cullVertexSrc = hasDisplace && typeof WGSL_PBR_INSTANCED_CULL_VERTEX === "string" ? WGSL_PBR_INSTANCED_CULL_VERTEX : "";
  const fragmentCode = sceneWebGPUSelenaSurfaceFragment(sources.fragment, material);
  const vertexCode = staticVertexSrc ? sceneWebGPUSelenaSurfaceVertex(staticVertexSrc, material) : "";
  const instancedVertexCode = instVertexSrc ? sceneWebGPUSelenaSurfaceVertex(instVertexSrc, material) : "";
  const cullVertexCode = cullVertexSrc ? sceneWebGPUSelenaSurfaceVertex(cullVertexSrc, material) : "";
  const capabilities = sceneWebGPUSelenaCapabilityDecision(device, resources, [fragmentCode, vertexCode, instancedVertexCode, cullVertexCode]);
  if (!capabilities.supported) return sceneWebGPUSelenaFallbackVariant(material, surface, constsKey, resources, capabilities.missing);
  const group = params ? device.createBindGroupLayout({ label: "gosx-selena-surface", entries: [
    { binding: 0, visibility: visibility, buffer: { type: "uniform" } }] }) : null;
  const variant: any = {
    key: "surface" + resources.variants.size,
    groupLayout: group,
    displaceExtraTime: hasDisplace && !hasTime,
    pipelineLayout: device.createPipelineLayout({ bindGroupLayouts: group ? [layouts[0], layouts[1], group] : [layouts[0], layouts[1]] }),
    fragment: sceneWebGPUSelenaModule(device, resources, "selena-surface-frag", fragmentCode),
    vertex: vertexCode ? sceneWebGPUSelenaModule(device, resources, "selena-surface-vert", vertexCode) : null,
    instancedVertex: instancedVertexCode ? sceneWebGPUSelenaModule(device, resources, "selena-surface-instanced-vert", instancedVertexCode) : null, instancedVertexSource: instancedVertexCode,
    instancedCullVertex: cullVertexCode ? sceneWebGPUSelenaModule(device, resources, "selena-surface-instanced-cull-vert", cullVertexCode) : null,
    constants: constsKey ? consts : null,
    overrideSpecs: sceneWebGPUSelenaOverrideSpecs(material),
    stageOptions: function(stage: "fragment" | "vertex" | "instancedVertex" | "instancedCullVertex", entryPoint: string, extra?: Record<string, any>) {
      return sceneWebGPUSelenaStageOptions(variant, stage, entryPoint, extra);
    },
  };
  return variant;
}

function sceneWebGPUSelenaSurfaceVariantLookup(device: any, resources: any, material: any, layouts: any[], sources: { fragment: string; vertex: string; instanced: string }, warmup: boolean): any {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  if (!surface) return null;
  const stats = resources.stats || (resources.stats = { hits: 0, misses: 0, warmups: 0 });
  let fragConsts: Record<string, number> | undefined, vertConsts: Record<string, number> | undefined;
  if (surface.overrides || surface.stageConstants || material.overrideConstants || material.shaderOverrides) {
    fragConsts = sceneWebGPUSelenaStageConstants(material, "fragment");
    vertConsts = sceneWebGPUSelenaStageConstants(material, "vertex");
  }
  const constsKey = (fragConsts || vertConsts) ? "\n#C\n" + JSON.stringify({ fragment: fragConsts || null, vertex: vertConsts || null }) : "";
  const memo = material._gosxWGPUSurfaceVariant;
  if (memo && memo.hook === material.customFragmentWGSL && memo.vertexHook === material.customVertexWGSL && memo.surface === surface && memo.constsKey === constsKey && memo.resources === resources) {
    sceneWebGPUSelenaSurfaceTextures(material); stats.hits++; return memo.variant;
  }
  const hook = sceneWebGPUSelenaSurfaceHook(material); if (!hook) return null;
  const vHook = sceneWebGPUSelenaSurfaceVertexHook(material);
  sceneWebGPUSelenaSurfaceTextures(material);
  const key = JSON.stringify(surface) + "\n" + hook + (vHook ? "\n#V\n" + vHook : "") + constsKey;
  let variant = resources.variants.get(key);
  if (variant) {
    stats.hits++;
  } else {
    if (warmup) stats.warmups++;
    else stats.misses++;
    variant = sceneWebGPUSelenaBuildVariant({ device, resources, material, surface, constsKey, layouts, sources, vHook, consts: { fragment: fragConsts, vertex: vertConsts } });
    if (!variant) return null;
    resources.variants.set(key, variant);
  }
  material._gosxWGPUSurfaceVariant = { hook: material.customFragmentWGSL, vertexHook: material.customVertexWGSL, surface, constsKey, resources, variant };
  return variant;
}

// sceneWebGPUSelenaSurfaceVariant returns the pipeline variant for a surface
// material: its fragment module, optional displaced vertex modules, and pipeline
// layout, shared by every material with the same hook. It returns null for any other material.
function sceneWebGPUSelenaSurfaceVariant(device: any, resources: any, material: any, frameLayout: any, materialLayout: any, base: string, vertexBase: string = "", instancedVertexBase: string = ""): any {
  return sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, [frameLayout, materialLayout], { fragment: base, vertex: vertexBase, instanced: instancedVertexBase }, false);
}

function sceneWebGPUWarmupSelenaSurfaces(device: any, resources: any, materials: any[], frameLayout: any, materialLayout: any, base: string, vertexBase: string = "", instancedVertexBase: string = ""): { hits: number; misses: number; warmups: number; variants: number; states: number } {
  for (const material of Array.isArray(materials) ? materials : []) {
    if (!sceneWebGPUSelenaSurfaceHook(material)) continue;
    sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, [frameLayout, materialLayout], { fragment: base, vertex: vertexBase, instanced: instancedVertexBase }, true);
  }
  return sceneWebGPUSelenaSurfaceStats(resources);
}

// sceneWebGPUSelenaSurfaceGroup returns the material's @group(2) param bind group,
// resolved once per frame and uploaded only where the packed words change.
function sceneWebGPUSelenaSurfaceGroup(device: any, resources: any, material: any, variant: any, frame: any): any {
  if (!variant.groupLayout) return null;
  const layout = material.shaderLayout;
  const fields = sceneWebGPUSelenaSurfaceFields(material);
  const baseBytes = fields.length > 0 ? Math.max(16, Math.ceil(sceneNumber(layout.uniformBlock && layout.uniformBlock.size, 16) / 16) * 16) : 0;
  let state = material._gosxWGPUSurface;
  if (!state || state.device !== device || state.variant !== variant) {
    const size = Math.max(16, baseBytes + (variant.displaceExtraTime ? 16 : 0));
    const buffer = device.createBuffer({ label: "gosx-selena-surface-params", size: size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    state = { device: device, variant: variant, buffer: buffer, upload: wgpuRetainFloatUpload(new Float32Array(size / 4)), frame: -1,
      group: device.createBindGroup({ layout: variant.groupLayout, entries: [{ binding: 0, resource: { buffer: buffer } }] }) };
    material._gosxWGPUSurface = state;
    resources.states.add(state);
  }
  if (state.frame !== resources.frame) {
    for (const field of fields) {
      if (!field || typeof field.name !== "string") continue;
      sceneSelenaWriteUniformField(state.upload.data, Math.floor(sceneNumber(field.offset, 0) / 4), String(field.type || "float"), sceneSelenaUniformValue(material, layout, field, material, null, frame), field);
    }
    if (variant.displaceExtraTime) {
      state.upload.data[baseBytes / 4] = sceneNumber(frame && frame.time, 0);
    }
    wgpuWriteChangedFloats(device, state.buffer, state.upload);
    state.frame = resources.frame;
  }
  return state.group;
}

function sceneWebGPUSelenaSurfaceFrame(resources: any): void { resources.frame++; }

function sceneWebGPUDisposeSelenaSurfaces(resources: any): void {
  for (const state of resources.states) state.buffer.destroy();
  resources.states.clear();
  resources.variants.clear();
  if (resources.modules) resources.modules.clear();
}
