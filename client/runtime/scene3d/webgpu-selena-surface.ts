// Selena surface-kind materials on WebGPU, the twin of the WebGL2 Selena
// surface module. The WGSL hook (`fn selenaSurface(selenaGeo) ->
// SelenaSurface`, bindings.SurfaceABI "selena.surface.v1", with Surface v2
// Wave B lobe outputs and optional `selenaDisplace` vertex displacement)
// replaces the material-resolution block of the standard PBR fragment, so the
// surface is shaded by the standard lights, shadows, image light, fog and tone
// mapping. Its textures ride the standard material group's slots; its params
// are one uniform buffer at @group(2) @binding(0).

const SCENE_WEBGPU_SELENA_SURFACE_ABI = "selena.surface.v1";
const SCENE_WEBGPU_SELENA_SURFACE_ABI_V2 = "selena.surface.v2";
const SCENE_WEBGPU_SELENA_SURFACE_V2_LOBES = [
  "clearcoatRoughness", "sheenColor", "sheenRoughness",
  "iridescence", "iridescenceIOR", "iridescenceThickness",
  "anisotropy", "anisotropyRotation", "dispersion",
];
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
  if (surface.abi === SCENE_WEBGPU_SELENA_SURFACE_ABI_V2 || surface.version === 2) {
    for (const name of SCENE_WEBGPU_SELENA_SURFACE_V2_LOBES) out.add(name);
  }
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

// sceneWebGPUSelenaSurfaceFragment splices a Selena surface hook into the
// standard PBR fragment: the hook's texture names become the material slot
// bindings, and the material block (albedo read to unlit branch, per-pixel
// normal to view vector) becomes the hook call.
function sceneWebGPUSelenaSurfaceFragment(source: string, material: any): string {
  let hook = sceneWebGPUSelenaSurfaceHook(material);
  const names = material.shaderLayout.surface.textureNames || [];
  for (let i = 0; i < names.length && i < SCENE_WEBGPU_SELENA_SURFACE_SLOTS.length; i++) {
    hook = hook.split(names[i] + "Sampler").join(SCENE_WEBGPU_SELENA_SURFACE_SLOTS[i][2]).replace(new RegExp("\\b" + names[i] + "\\b", "g"), SCENE_WEBGPU_SELENA_SURFACE_SLOTS[i][1]);
  }
  const v2 = sceneWebGPUSelenaSurfaceApplyV2Lobes(source, sceneWebGPUSelenaSurfaceOutputs(material));
  const lobeDecls = v2.decls ? v2.decls + "\n" : "";
  const out = v2.source.replace("fn gosxPBRColor(in: VertexOutput) -> vec4f {", function() { return hook + "\nfn gosxPBRColor(in: VertexOutput) -> vec4f {"; })
    .replace(/[ \t]*var albedo = material\.albedo;[\s\S]*?(?=[ \t]*if \(material\.unlit != 0u\) \{)/, `    let gosxS = selenaSurface(SelenaSurfaceGeo(in.worldPos, normalize(in.normal), in.uv, in.tangent, in.bitangent, normalize(frame.cameraPos - in.worldPos), in.instanceColor));
    var albedo = gosxS.baseColor${hook.indexOf("selenaGeo.color") < 0 ? " * in.instanceColor.rgb" : ""};
    let finalOpacity = material.opacity * clamp(in.instanceColor.a, 0.0, 1.0);
    let cutoff = material.alphaCutoff;
    let alphaEnabled = cutoff >= 0.0;
    let coverage = finalOpacity * gosxS.alpha;
    let blendOpacity = coverage;
    var roughness = clamp(gosxS.roughness, 0.04, 1.0);
    roughness = gsxSpecularRoughness(normalize(in.normal), roughness, vec2f(material.specularAAVariance, material.volume.w));
    let volumePathLength = volumeThickness(in.uv);
    var metalness = clamp(gosxS.metallic, 0.0, 1.0);
    var ambientOcclusion = clamp(gosxS.occlusion, 0.0, 1.0);
    let emissiveStrength = 1.0;
    var emissiveColor = gosxS.emissive;
`).replace(/[ \t]*var N = normalize\(in\.normal\);[\s\S]*?(?=[ \t]*let V = normalize\(frame\.cameraPos - in\.worldPos\);)/, `    var N = normalize(gosxS.normal);
    let surfaceClearcoat = gosxS.clearcoat; let surfaceClearcoatRoughness = gosxS.clearcoatRoughness; let surfaceSheen = gosxS.sheen; let surfaceTransmission = gosxS.transmission;
` + lobeDecls);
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
    const wgslT = sceneWebGPUWGSLType(String(field.type || "float"));
    const count = Math.floor(sceneNumber(field.count, 0));
    lines.push("  " + field.name + " : " + (count > 1 ? "array<" + wgslT + ", " + count + ">" : wgslT) + ",");
  }
  if (!hasTime) lines.push("  gosxDisplaceTime : vec4<f32>,");
  lines.push("};");
  lines.push("@group(2) @binding(0) var<uniform> selenaParams : SelenaSurfaceParams;");
  return {
    decl: lines.join("\n") + "\n",
    timeExpr: hasTime ? "selenaParams.time" : "selenaParams.gosxDisplaceTime.x",
  };
}

// sceneWebGPUSelenaSurfaceVertex splices an optional `selenaDisplace` hook into
// static or instanced WGSL PBR vertex shaders before model/wind/affine transforms.
function sceneWebGPUSelenaSurfaceVertex(source: string, material: any): string {
  const vHook = sceneWebGPUSelenaSurfaceVertexHook(material);
  if (!vHook) return source;
  const params = sceneWebGPUSelenaVertexParamsBlock(material, vHook);
  const structOut = vHook.indexOf("SelenaDisplaceOut") >= 0 && vHook.indexOf("struct SelenaDisplaceOut") < 0
    ? "struct SelenaDisplaceOut {\n  position : vec3<f32>,\n  normal : vec3<f32>,\n};\n" : "";
  const entryMarker = "@vertex fn vertexMain(";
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
  const call = /->\s*SelenaDisplaceOut\b/.test(vHook)
    ? "    let gosxD = selenaDisplace(gosxPos, gosxNorm, gosxUV, " + params.timeExpr + "); gosxPos = gosxD.position; gosxNorm = normalize(gosxD.normal);"
    : "    gosxPos = selenaDisplace(gosxPos, gosxNorm, gosxUV, " + params.timeExpr + ");";
  return head + structOut + params.decl + vHook + "\n" + mid + "\n    var gosxPos = in.position;\n    var gosxNorm = in.normal;\n    var gosxUV = in.uv;\n" + call + tail;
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

function sceneWebGPUSelenaSurfaceResources(): { variants: Map<string, any>; states: Set<any>; frame: number; stats: { hits: number; misses: number; warmups: number } } {
  return { variants: new Map(), states: new Set(), frame: 0, stats: { hits: 0, misses: 0, warmups: 0 } };
}

function sceneWebGPUSelenaSurfaceStats(resources: any): { hits: number; misses: number; warmups: number; variants: number; states: number } {
  const stats = resources && resources.stats ? resources.stats : { hits: 0, misses: 0, warmups: 0 };
  return {
    hits: stats.hits,
    misses: stats.misses,
    warmups: stats.warmups,
    variants: resources && resources.variants ? resources.variants.size : 0,
    states: resources && resources.states ? resources.states.size : 0,
  };
}

function sceneWebGPUSelenaSurfaceFields(material: any): any[] {
  const block = material.shaderLayout.uniformBlock;
  return block && Array.isArray(block.fields) ? block.fields : [];
}

function sceneWebGPUSelenaSurfaceVariantLookup(device: any, resources: any, material: any, layouts: any[], sources: { fragment: string; vertex: string; instanced: string }, warmup: boolean): any {
  const frameLayout = layouts[0], materialLayout = layouts[1];
  const base = sources.fragment, vertexBase = sources.vertex, instancedVertexBase = sources.instanced;
  const hook = sceneWebGPUSelenaSurfaceHook(material);
  if (!hook) return null;
  const vHook = sceneWebGPUSelenaSurfaceVertexHook(material);
  sceneWebGPUSelenaSurfaceTextures(material);
  const stats = resources.stats || (resources.stats = { hits: 0, misses: 0, warmups: 0 });
  // Per-draw lookups reuse the material's last answer instead of rebuilding
  // the cache key, which would copy the hook source every frame.
  const memo = material._gosxWGPUSurfaceVariant;
  if (memo && memo.hook === material.customFragmentWGSL && memo.vertexHook === material.customVertexWGSL && memo.surface === material.shaderLayout.surface && memo.resources === resources) {
    stats.hits++;
    return memo.variant;
  }
  const key = JSON.stringify(material.shaderLayout.surface) + "\n" + hook + (vHook ? "\n#V\n" + vHook : "");
  let variant = resources.variants.get(key);
  if (variant) {
    stats.hits++;
  } else {
    if (warmup) stats.warmups++;
    else stats.misses++;
    const fields = sceneWebGPUSelenaSurfaceFields(material);
    const hasDisplace = vHook !== "";
    const hasTime = fields.some(function(f: any) { return f && f.name === "time"; });
    const params = fields.length > 0 || hasDisplace;
    const visibility = hasDisplace ? (GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT) : GPUShaderStage.FRAGMENT;
    const group = params ? device.createBindGroupLayout({ label: "gosx-selena-surface", entries: [
      { binding: 0, visibility: visibility, buffer: { type: "uniform" } }] }) : null;
    const staticVertexSrc = hasDisplace ? (vertexBase || (typeof WGSL_PBR_VERTEX === "string" ? WGSL_PBR_VERTEX : "")) : "";
    const instVertexSrc = hasDisplace ? (instancedVertexBase || (typeof WGSL_PBR_INSTANCED_VERTEX === "string" ? WGSL_PBR_INSTANCED_VERTEX : "")) : "";
    const cullVertexSrc = hasDisplace && typeof WGSL_PBR_INSTANCED_CULL_VERTEX === "string" ? WGSL_PBR_INSTANCED_CULL_VERTEX : "";
    variant = {
      key: "surface" + resources.variants.size,
      groupLayout: group,
      displaceExtraTime: hasDisplace && !hasTime,
      pipelineLayout: device.createPipelineLayout({ bindGroupLayouts: group ? [frameLayout, materialLayout, group] : [frameLayout, materialLayout] }),
      fragment: device.createShaderModule({ label: "selena-surface-frag", code: sceneWebGPUSelenaSurfaceFragment(base, material) }),
      vertex: staticVertexSrc ? device.createShaderModule({ label: "selena-surface-vert", code: sceneWebGPUSelenaSurfaceVertex(staticVertexSrc, material) }) : null,
      instancedVertex: instVertexSrc ? device.createShaderModule({ label: "selena-surface-instanced-vert", code: sceneWebGPUSelenaSurfaceVertex(instVertexSrc, material) }) : null,
      instancedCullVertex: cullVertexSrc ? device.createShaderModule({ label: "selena-surface-instanced-cull-vert", code: sceneWebGPUSelenaSurfaceVertex(cullVertexSrc, material) }) : null,
    };
    resources.variants.set(key, variant);
  }
  material._gosxWGPUSurfaceVariant = { hook: material.customFragmentWGSL, vertexHook: material.customVertexWGSL, surface: material.shaderLayout.surface, resources: resources, variant: variant };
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
}
