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
  if (surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V3 && (surface.version === 3 || surface.version === 2 || Array.isArray(surface.outputs) || Boolean(surface.overrides) || Boolean(surface.stageConstants) || Boolean(surface.hooks))) return surface;
  return null;
}

// sceneWebGPUSelenaSurfaceHook returns the material's WGSL surface hook, or "" when
// the material is not a usable surface-kind Selena material.
function sceneWebGPUSelenaSurfaceHook(material: any): string {
  return sceneWebGPUSelenaSurfaceMeta(material) && typeof material.customFragmentWGSL === "string" ? material.customFragmentWGSL.trim() : "";
}

function sceneWebGPUSelenaSurfaceVertexHook(material: any): string {
  return !sceneWebGPUSelenaSurfaceHook(material) ? "" : typeof material.customVertexWGSL === "string" && material.customVertexWGSL.trim().indexOf("selenaDisplace") >= 0 ? material.customVertexWGSL.trim() : "";
}

function sceneWebGPUSelenaSurfaceOutputs(material: any): Set<string> {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  const out = new Set<string>();
  if (!surface) return out;
  if (Array.isArray(surface.outputs)) return new Set(surface.outputs.filter((name: any) => typeof name === "string" && name));
  if (surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V2 || surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V3 || Number(surface.version) >= 2) {
    for (const name of SCENE_WEBGPU_SELENA_SURFACE_V2_LOBES) out.add(name);
  }
  return out;
}

function sceneWebGPUSelenaMarker(material: any, key: keyof typeof SCENE_WEBGPU_SELENA_V3_MARKERS): string {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  const custom = surface?.hooks && typeof surface.hooks[key] === "string" ? surface.hooks[key].trim() : "";
  return custom || SCENE_WEBGPU_SELENA_V3_MARKERS[key];
}

function sceneWebGPUSelenaReplaceMarkedRegion(source: string, beginMarker: string, endMarker: string, replacement: string): { source: string; replaced: boolean } {
  const beginIdx = source.indexOf(beginMarker);
  const endIdx = source.indexOf(endMarker);
  if (beginIdx < 0 && endIdx < 0) return { source, replaced: false };
  if (beginIdx < 0 || endIdx < 0 || endIdx < beginIdx) {
    throw new Error("[gosx] PBR shader has malformed Selena v3 region markers: " + beginMarker);
  }
  return { source: source.slice(0, beginIdx) + replacement + source.slice(endIdx + endMarker.length), replaced: true };
}

function sceneWebGPUSelenaReplaceAnchorBounds(source: string, startAnchor: string, endAnchor: string, replacement: string): { source: string; replaced: boolean } {
  const startIdx = source.indexOf(startAnchor);
  if (startIdx < 0) return { source, replaced: false };
  const prevNl = source.lastIndexOf("\n", startIdx);
  const lineStart = prevNl < 0 ? 0 : prevNl + 1;
  const endRel = source.indexOf(endAnchor, startIdx);
  if (endRel < 0) return { source, replaced: false };
  const endPrevNl = source.lastIndexOf("\n", endRel);
  const endLineStart = endPrevNl < 0 ? endRel : endPrevNl + 1;
  const stop = endLineStart < lineStart ? endRel : endLineStart;
  return { source: source.slice(0, lineStart) + replacement + source.slice(stop), replaced: true };
}

function sceneWebGPUSelenaInsertAtMarker(source: string, marker: string, snippet: string, fallbackAnchor: string): string {
  const idx = source.indexOf(marker);
  if (idx >= 0) return source.slice(0, idx) + snippet + source.slice(idx + marker.length);
  if (!fallbackAnchor) return source;
  const fallbackIdx = source.indexOf(fallbackAnchor);
  return fallbackIdx < 0 ? source : source.slice(0, fallbackIdx) + snippet + source.slice(fallbackIdx);
}

function sceneWebGPUSelenaNormalizeConstantValue(typeName: string, raw: any): number | null {
  if (typeof raw === "boolean") return raw ? 1 : 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return typeName === "bool" ? (n !== 0 ? 1 : 0) : typeName === "u32" ? Math.max(0, Math.trunc(n)) : typeName === "i32" ? Math.trunc(n) : n;
}

function sceneWebGPUSelenaFormatOverrideDefault(typeName: string, n: number): string {
  if (typeName === "bool") return n !== 0 ? "true" : "false";
  if (typeName === "u32") return String(Math.max(0, Math.trunc(n))) + "u";
  if (typeName === "i32") return String(Math.trunc(n));
  const s = String(n);
  return /[.eE]/.test(s) ? s : s + ".0";
}

function sceneWebGPUSelenaOverrideSpecs(material: any): any[] {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  return surface && Array.isArray(surface.overrides)
    ? surface.overrides.filter(function(spec: any) { return spec && typeof spec.name === "string" && spec.name.trim() !== ""; })
    : [];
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
let surfaceClearcoat = gosxS.clearcoat; var surfaceClearcoatRoughness = gosxS.clearcoatRoughness; let surfaceSheen = gosxS.sheen; var surfaceTransmission = gosxS.transmission;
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
    if (!uri) { delete descriptors[slot]; continue; }
    descriptors[slot] = { uri, role: srgb ? "base-color" : "data", colorSpace: srgb ? "srgb" : "linear", view: "2d", wrapS: 10497, wrapT: 10497 };
    if (uri.indexOf("gosx:data:") === 0 && texture && texture.name) descriptors[slot].name = texture.name;
    if (texture.previewURI && texture.refinementURI) {
      descriptors[slot].previewURI = texture.previewURI;
      descriptors[slot].refinementURI = texture.refinementURI;
    }
  }
  material.textureDescriptors = descriptors; material._gosxSurfaceTextures = list;
}

function sceneWebGPUSelenaSurfaceResources(): { variants: Map<string, any>; modules: Map<string, any>; states: Set<any>; frame: number; stats: { hits: number; misses: number; warmups: number }; hookIds?: Map<string, number> } {
  return { variants: new Map(), modules: new Map(), states: new Set(), frame: 0, stats: { hits: 0, misses: 0, warmups: 0 } };
}
function sceneWebGPUSelenaSurfaceStats(resources: any): { hits: number; misses: number; warmups: number; variants: number; states: number } {
  const stats = resources?.stats || { hits: 0, misses: 0, warmups: 0 };
  return { hits: stats.hits, misses: stats.misses, warmups: stats.warmups, variants: resources?.variants?.size || 0, states: resources?.states?.size || 0 };
}
function sceneWebGPUSelenaSurfaceFields(material: any): any[] {
  const block = material.shaderLayout.uniformBlock; return Array.isArray(block?.fields) ? block.fields : [];
}
function sceneWebGPUSelenaModule(device: any, resources: any, label: string, code: string): any {
  const modules = resources.modules || (resources.modules = new Map());
  const cacheKey = label + "\n" + code;
  let mod = modules.get(cacheKey);
  if (mod) return mod;
  mod = device.createShaderModule({ label, code });
  modules.set(cacheKey, mod);
  return mod;
}

function sceneWebGPUSelenaSurfaceHost(base: string, noCutout: boolean, zeroSlot: boolean, simpleLobes: boolean = false, noRectLights: boolean = false, hardCascadePair: boolean = false): string {
  let host = base;
  if (simpleLobes) {
    host = host
      .replace("const gosxUseAnisotropy: bool = true;", "const gosxUseAnisotropy: bool = false;")
      .replace(/\bmaterial\.iridescence\b/g, "0.0");
  }
  // Census proves type 5 is absent; preserve full lighting if it was unknown or ever present.
  if (noRectLights) host = host.replace("const gosxUseRectArea: bool = true;", "const gosxUseRectArea: bool = false;");
  if (hardCascadePair) host = host.replace("const gosxHardCascadePair: bool = false;", "const gosxHardCascadePair: bool = true;");
  host = noCutout ? host.split("if (alphaEnabled && coverage < cutoff) { discard; }").join("") : host;
  return zeroSlot ? host.replace(SCENE_WEBGPU_CUTAWAY_DISCARD_WGSL, "") : host;
}

function sceneWebGPUSelenaSurfaceVariantOptions(material: any, surface: any, zeroSlot: boolean, noRectLights?: boolean, hardCascadePair?: boolean): any {
  let fragConsts: Record<string, number> | undefined, vertConsts: Record<string, number> | undefined;
  if (surface.overrides || surface.stageConstants || material.overrideConstants || material.shaderOverrides) { fragConsts = sceneWebGPUSelenaStageConstants(material, "fragment"); vertConsts = sceneWebGPUSelenaStageConstants(material, "vertex"); }
  const outputs = surface.outputs;
  const hasLobes = Array.isArray(outputs)
    ? outputs.indexOf("anisotropy") >= 0 || outputs.indexOf("iridescence") >= 0
    : surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V2 || surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V3 || Number(surface.version) >= 2;
  const simpleLobes = (material.anisotropy == null || material.anisotropy === 0) && (material.iridescence == null || material.iridescence === 0) && material.anisotropyMap == null && material.iridescenceThicknessMap == null && !hasLobes;
  const noCutout = material.alphaCutoff == null, memo = material._gosxWGPUSurfaceVariant;
  const constsKey = ((fragConsts || vertConsts) ? "\n#C\n" + JSON.stringify({ fragment: fragConsts || null, vertex: vertConsts || null }) : "") + (noCutout ? "" : "\n#A") + (zeroSlot ? "\n#Z" : "") + (simpleLobes ? "\n#SL" : "") + (noRectLights ? "\n#NR" : "") + (hardCascadePair ? "\n#HP" : ""); // Keep explicit cutoffs distinct from the Apple early-depth no-cutout variant.
  return { fragConsts, vertConsts, constants: (fragConsts || vertConsts) ? { fragment: fragConsts, vertex: vertConsts } : null, constsKey, noCutout, simpleLobes, memo };
}
function sceneWebGPUSelenaSurfaceVariantLookup(device: any, resources: any, material: any, layouts: any[], sources: { fragment: string; vertex: string; instanced: string }, warmup: boolean, zeroSlot: boolean = false): any {
  const surface = sceneWebGPUSelenaSurfaceMeta(material);
  if (!surface) return null;
  const stats = resources.stats || (resources.stats = { hits: 0, misses: 0, warmups: 0 });
  const { fragConsts, vertConsts, constants, constsKey, noCutout, simpleLobes, memo } = sceneWebGPUSelenaSurfaceVariantOptions(material, surface, zeroSlot, resources.noRectLights === true, resources.hardCascadePair === true);
  if (memo && memo.hook === material.customFragmentWGSL && memo.vertexHook === material.customVertexWGSL && memo.surface === surface && memo.constsKey === constsKey && memo.resources === resources) {
    sceneWebGPUSelenaSurfaceTextures(material); stats.hits++; return memo.variant;
  }
  const frameLayout = layouts[0], materialLayout = layouts[1], base = sources.fragment, vertexBase = sources.vertex, instancedVertexBase = sources.instanced;
  const hook = sceneWebGPUSelenaSurfaceHook(material); if (!hook) return null;
  const vHook = sceneWebGPUSelenaSurfaceVertexHook(material);
  sceneWebGPUSelenaSurfaceTextures(material);
  const hookIds = resources.hookIds || (resources.hookIds = new Map<string, number>()); if (!hookIds.has(hook)) hookIds.set(hook, hookIds.size + 1); if (vHook && !hookIds.has(vHook)) hookIds.set(vHook, hookIds.size + 1);
  const key = JSON.stringify(surface) + "\n" + hookIds.get(hook) + ":" + (vHook ? hookIds.get(vHook) : 0) + constsKey;
  let variant = resources.variants.get(key);
  if (variant) {
    stats.hits++;
  } else {
    if (warmup) stats.warmups++;
    else stats.misses++;
    const fields = sceneWebGPUSelenaSurfaceFields(material);
    const hasDisplace = vHook !== "";
    const hasTime = fields.some(function(f: any) { return f && f.name === "time"; }), params = fields.length > 0 || hasDisplace;
    const visibility = hasDisplace ? (GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT) : GPUShaderStage.FRAGMENT;
    const group = params ? device.createBindGroupLayout({ label: "gosx-selena-surface", entries: [
      { binding: 0, visibility: visibility, buffer: { type: "uniform" } }] }) : null;
    const staticVertexSrc = hasDisplace ? (vertexBase || (typeof WGSL_PBR_VERTEX === "string" ? WGSL_PBR_VERTEX : "")) : "", instVertexSrc = hasDisplace ? (instancedVertexBase || (typeof WGSL_PBR_INSTANCED_VERTEX === "string" ? WGSL_PBR_INSTANCED_VERTEX : "")) : "";
    const cullVertexSrc = hasDisplace && typeof WGSL_PBR_INSTANCED_CULL_VERTEX === "string" ? WGSL_PBR_INSTANCED_CULL_VERTEX : "";
    variant = {
      key: "surface" + resources.variants.size, groupLayout: group,
      displaceExtraTime: hasDisplace && !hasTime,
      pipelineLayout: device.createPipelineLayout({ bindGroupLayouts: group ? [frameLayout, materialLayout, group] : [frameLayout, materialLayout] }),
      fragment: sceneWebGPUSelenaModule(device, resources, "selena-surface-frag", sceneWebGPUSelenaSurfaceFragment(sceneWebGPUSelenaSurfaceHost(base, noCutout, zeroSlot, simpleLobes, resources.noRectLights === true, resources.hardCascadePair === true), material)),
      vertex: staticVertexSrc ? sceneWebGPUSelenaModule(device, resources, "selena-surface-vert", sceneWebGPUSelenaSurfaceVertex(staticVertexSrc, material)) : null,
      instancedVertex: instVertexSrc ? sceneWebGPUSelenaModule(device, resources, "selena-surface-instanced-vert", sceneWebGPUSelenaSurfaceVertex(instVertexSrc, material)) : null,
      instancedCullVertex: cullVertexSrc ? sceneWebGPUSelenaModule(device, resources, "selena-surface-instanced-cull-vert", sceneWebGPUSelenaSurfaceVertex(cullVertexSrc, material)) : null,
      constants: constants,
      overrideSpecs: sceneWebGPUSelenaOverrideSpecs(material),
      stageOptions: function(stage: "fragment" | "vertex" | "instancedVertex" | "instancedCullVertex", entryPoint: string, extra?: Record<string, any>) {
        return sceneWebGPUSelenaStageOptions(variant, stage, entryPoint, extra);
      },
    };
    resources.variants.set(key, variant);
  }
  material._gosxWGPUSurfaceVariant = { hook: material.customFragmentWGSL, vertexHook: material.customVertexWGSL, surface, constsKey, resources, variant };
  return variant;
}

// sceneWebGPUSelenaSurfaceVariant returns the pipeline variant for a surface
// material: its fragment module, optional displaced vertex modules, and pipeline
// layout, shared by every material with the same hook. It returns null for any other material.
function sceneWebGPUSelenaSurfaceVariant(device: any, resources: any, material: any, frameLayout: any, materialLayout: any, base: string, vertexBase: string = "", instancedVertexBase: string = ""): any {
  return sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, [frameLayout, materialLayout], { fragment: base, vertex: vertexBase, instanced: instancedVertexBase }, false, false);
}
function sceneWebGPUWarmupSelenaSurfaces(device: any, resources: any, materials: any[], frameLayout: any, materialLayout: any, base: string, vertexBase: string = "", instancedVertexBase: string = ""): { hits: number; misses: number; warmups: number; variants: number; states: number } {
  for (const material of Array.isArray(materials) ? materials : []) if (sceneWebGPUSelenaSurfaceHook(material)) sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, [frameLayout, materialLayout], { fragment: base, vertex: vertexBase, instanced: instancedVertexBase }, true);
  return sceneWebGPUSelenaSurfaceStats(resources);
}

function sceneWebGPUSelenaWriteCustomNumeric(data: Float32Array, offset: number, fieldType: string, raw: any, fieldCount: number): boolean {
  if (fieldCount <= 1 && fieldType === "float" && typeof raw === "number") {
    data[offset] = sceneNumber(raw, 0);
    return true;
  }
  const numericVector = (Array.isArray(raw) || raw instanceof Float32Array) && typeof raw[0] === "number";
  if (fieldCount <= 1 && numericVector && (fieldType === "vec2" || fieldType === "vec3" || fieldType === "vec4")) {
    const componentCount = fieldType === "vec2" ? 2 : fieldType === "vec3" ? 3 : 4;
    for (let component = 0; component < componentCount; component++) {
      data[offset + component] = sceneNumber(raw[component], 0);
    }
    return true;
  }
  return false;
}

// Resolve the material group once per frame and upload only changed words.
function sceneWebGPUSelenaSurfaceGroup(device: any, resources: any, material: any, variant: any, frame: any): any {
  if (!variant.groupLayout) return null;
  let state = material._gosxWGPUSurface;
  const reusable = state && state.device === device && state.variant === variant && resources.states.has(state);
  if (reusable && state.frame === resources.frame) return state.group;
  const layout = material.shaderLayout;
  const fields = sceneWebGPUSelenaSurfaceFields(material);
  const baseBytes = fields.length > 0 ? Math.max(16, Math.ceil(sceneNumber(layout.uniformBlock && layout.uniformBlock.size, 16) / 16) * 16) : 0;
  if (!reusable) {
    const size = Math.max(16, baseBytes + (variant.displaceExtraTime ? 16 : 0));
    const buffer = device.createBuffer({ label: "gosx-selena-surface-params", size: size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    state = { device: device, variant: variant, buffer: buffer, upload: wgpuRetainFloatUpload(new Float32Array(size / 4)), frame: -1,
      group: device.createBindGroup({ layout: variant.groupLayout, entries: [{ binding: 0, resource: { buffer: buffer } }] }) };
    material._gosxWGPUSurface = state;
    resources.states.add(state);
  }
  const customUniforms = material && material.customUniforms;
  const hasCustomUniforms = !!customUniforms && typeof customUniforms === "object";
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field || typeof field.name !== "string") continue;
    const name = field.name;
    const rendererOwned = name === "mvp" || name === "viewProjectionMatrix" || name === "normalMatrix" ||
      name === "modelMatrix" || name === "time" || name === "cameraProximity";
    const customValue = !rendererOwned && field.class !== "context" && name !== "" && hasCustomUniforms &&
      Object.prototype.hasOwnProperty.call(customUniforms, name) ? customUniforms[name] : undefined;
    const hasCustomValue = customValue !== undefined;
    const raw = hasCustomValue ? customValue : sceneSelenaUniformValue(material, layout, field, material, null, frame);
    const offset = Math.floor(sceneNumber(field.offset, 0) / 4);
    const fieldType = String(field.type || "float");
    const fieldCount = sceneNumber(field.count, 1);
    if (!hasCustomValue || !sceneWebGPUSelenaWriteCustomNumeric(state.upload.data, offset, fieldType, raw, fieldCount)) {
      sceneSelenaWriteUniformField(state.upload.data, offset, fieldType, raw, field);
    }
  }
  if (variant.displaceExtraTime) {
    state.upload.data[baseBytes / 4] = sceneNumber(frame && frame.time, 0);
  }
  wgpuWriteChangedFloats(device, state.buffer, state.upload);
  state.frame = resources.frame;
  return state.group;
}
function sceneWebGPUSelenaSurfaceFrame(resources: any, census?: any, bundles?: any): void {
  resources.frame++;
  if (resources.frame % 64 === 0) {
    const retired: any[] = []; for (const state of resources.states) if (resources.frame - state.frame > 120) retired.push(state);
    if (retired.length) { bundles?.invalidate(); // Retire stale bundle references before destroying their buffers.
      for (const state of retired) { resources.states.delete(state); state.buffer.destroy(); }
    }
  }
  // Stick after a complete census: unknown or present rect lights permanently require the full branch.
  resources.noRectLights = census?.rectArea === 0 && resources.noRectLights !== false;
}

function sceneWebGPUDisposeSelenaSurfaces(resources: any): void {
  for (const state of resources.states) state.buffer.destroy();
  resources.states.clear(); resources.variants.clear(); resources.modules?.clear(); resources.hookIds?.clear();
}
