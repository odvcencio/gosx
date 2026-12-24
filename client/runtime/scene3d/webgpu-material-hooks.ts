// Returns the variant object that draws a material, true for the plain detail
// pipeline, or false for standard PBR. instanced asks for the stages of a batch.
function sceneWebGPUMaterialVariant(pipeState: any, gpuRes: any, device: any, material: any, instanced: boolean): any {
  if (!material) return false;
  const surface = sceneWebGPUSelenaSurfaceVariant(device, pipeState.selenaSurfaces, material, gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, WGSL_PBR_FRAGMENT);
  if (surface) return material.detail ? sceneWebGPUDetailSurfaceVariant(pipeState, gpuRes, device, material, surface) || true : surface;
  const hooked = sceneWebGPUHookVariant(pipeState, gpuRes, device, material); return (instanced ? wgpuInstancedHookVariant(pipeState, device, hooked) : hooked) || Boolean(material.detail);
}

// The detail atlas owns @group(2), so the surface params move to @group(3).
function sceneWebGPUDetailSurfaceVariant(pipeState: any, gpuRes: any, device: any, material: any, surface: any): any {
  const detail = pipeState.detailResources;
  if (!detail) return null;
  if (surface.detail && surface.detail.resources === detail) return surface.detail;
  const compact = (device.limits?.maxSampledTexturesPerShaderStage ?? 17) < 17;
  const move = (code: string) => code.replace(/@group\(2\)(?= @binding\(0\) var<uniform> selena)/g, "@group(3)");
  const module = (stage: string, code: string) => device.createShaderModule({ label: "selena-surface-detail-" + stage, code });
  const fragment = sceneWebGPUDetailFragment(move(sceneWebGPUSelenaSurfaceFragment(WGSL_PBR_FRAGMENT, material)), true, compact);
  const displaced = (source: string) => surface.vertex ? move(sceneWebGPUSelenaSurfaceVertex(source, material)) : "";
  const groups = [gpuRes.frameBindGroupLayout, gpuRes.detailPackedLayout || gpuRes.materialBindGroupLayout, detail.layout, surface.groupLayout].filter(Boolean);
  const variant: any = Object.assign({}, surface, {
    key: surface.key + "-detail", resources: detail, detail: null, paramsSlot: 3, instancedVertexSource: null,
    pipelineLayout: device.createPipelineLayout({ bindGroupLayouts: groups }),
    fragment: module("frag", fragment),
    vertex: surface.vertex ? module("vert", displaced(WGSL_PBR_VERTEX)) : null,
    instancedVertex: surface.instancedVertex ? module("instanced-vert", displaced(WGSL_PBR_INSTANCED_VERTEX)) : null,
    instancedCullVertex: surface.instancedCullVertex ? module("instanced-cull-vert", displaced(WGSL_PBR_INSTANCED_CULL_VERTEX)) : null,
  });
  surface.detail = variant;
  return variant;
}

// The WGSL contract of CustomMaterial.VertexWGSL and FragmentWGSL, the twin of
// the GLSL hooks: a body, or the whole function under this name.
const SCENE_WEBGPU_VERTEX_HOOK = "fn gosxApplyCustomVertex(position: ptr<function, vec3f>, normal: ptr<function, vec3f>, uv: ptr<function, vec2f>)";
const SCENE_WEBGPU_FRAGMENT_HOOK = "fn gosxApplyCustomFragment(color: ptr<function, vec3f>, opacity: ptr<function, f32>, normal: vec3f, worldPosition: vec3f, uv: vec2f)";

function sceneWebGPUHookSource(source: any, name: string, signature: string, pointers: string[]): string {
  const body = typeof source === "string" ? source.trim() : "";
  if (!body || body.includes("fn " + name)) return body;
  const open = pointers.map((p) => "var " + p + " = *gosx_" + p + ";").join(" ");
  const close = pointers.map((p) => "*gosx_" + p + " = " + p + ";").join(" ");
  const head = pointers.reduce((out, p) => out.replace(new RegExp("\\b" + p + ": ptr"), "gosx_" + p + ": ptr"), signature);
  return head + " {\n" + open + "\n" + body + "\n" + close + "\n}";
}

// Uniforms are declared by the shape of their value, as for GLSL. The hook
// reads each by its own name, which the PBR module may use too ("material",
// "frame"), so it is prefixed in the hook's code.
function sceneWebGPUHookUniforms(values: any, group: number): { decl: string; load: string; fields: any[]; size: number } {
  const fields: any[] = [];
  let size = 0;
  for (const name of Object.keys(values || {}).sort()) {
    const value = values[name];
    const length = typeof value === "number" || typeof value === "boolean" ? 1 : Math.min(4, Math.floor(value?.length || 0));
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || length < 1 || typeof value === "string") continue;
    const align = length === 1 ? 4 : length === 2 ? 8 : 16;
    size = Math.ceil(size / align) * align;
    fields.push({ name, offset: size, length, type: ["f32", "vec2f", "vec3f", "vec4f"][length - 1] });
    size += length * 4;
  }
  if (!fields.length) return { decl: "", load: "", fields, size: 0 };
  const decl = "struct GosxCustomUniforms {\n" + fields.map((f) => "  gosxU_" + f.name + ": " + f.type + ",\n").join("") +
    "};\n@group(" + group + ") @binding(0) var<uniform> gosxCustom: GosxCustomUniforms;\n" +
    fields.map((f) => "var<private> gosxU_" + f.name + ": " + f.type + ";\n").join("");
  return { decl, load: fields.map((f) => "gosxU_" + f.name + " = gosxCustom.gosxU_" + f.name + "; ").join(""), fields, size: Math.ceil(size / 16) * 16 };
}

function sceneWebGPUHookFragment(source: string, hook: string, uniforms: { decl: string; load: string }): string {
  // The end of both returns of the PBR colour function: unlit first, then lit.
  const end = "blendOpacity, 1.0, alphaEnabled)); }";
  const call = (normal: string) => uniforms.load + "var gosxOpacity = blendOpacity; gosxApplyCustomFragment(&color, &gosxOpacity, " +
    normal + ", in.worldPos, in.uv); ";
  const applied = end.replace("blendOpacity", "gosxOpacity");
  const unlit = "gosxLastDiffuseAlbedo = vec4f(albedo, 1.0); ";
  const at = source.indexOf("fn gosxPBRColor(");
  let body = source.slice(at).replace(unlit, unlit + call("normalize(in.normal)")).replace(end, applied);
  const lit = body.lastIndexOf("return", body.indexOf(end));
  if (at < 0 || lit < 0 || !source.includes(unlit) || !body.includes(end)) throw new Error("[gosx] PBR fragment lost a custom hook anchor");
  body = body.slice(0, lit) + call("N") + body.slice(lit).replace(end, applied);
  return source.slice(0, at) + uniforms.decl + hook + "\n" + body;
}

function sceneWebGPUHookVertex(source: string, hook: string, uniforms: { decl: string; load: string }): string {
  const entry = source.indexOf("@vertex fn vertexMain(");
  const out = /var out: ?VertexOutput;/.exec(source)?.[0] || "", at = source.indexOf(out, entry);
  if (entry < 0 || !out || at < 0) throw new Error("[gosx] PBR vertex lost a custom hook anchor");
  const call = "\n" + uniforms.load + "var gosxPos = in.position; var gosxNorm = in.normal; var gosxUV = in.uv; gosxApplyCustomVertex(&gosxPos, &gosxNorm, &gosxUV);";
  const tail = source.slice(at + out.length)
    .replace(/\bin\.position\b/g, "gosxPos").replace(/\bin\.normal\b/g, "gosxNorm").replace(/\bin\.uv\b/g, "gosxUV");
  return source.slice(0, entry) + uniforms.decl + hook + "\n" + source.slice(entry, at + out.length) + call + tail;
}

// sceneWebGPUSelenaWBOITSource gives a Selena mesh module a second entry point
// that writes the accumulation targets, or "" when the module has another shape.
function sceneWebGPUSelenaWBOITSource(source: string): string {
  const entry = /@fragment\s+fn fragmentMain\(in ?: ?VertexOutput\) ?-> ?@location\(0\) ?vec4<f32>/;
  if (!entry.test(source) || !source.includes("@builtin(position) position")) return "";
  // The PBR module owns the accumulation outputs and their weighting.
  const weighting = WGSL_PBR_FRAGMENT.slice(WGSL_PBR_FRAGMENT.indexOf("struct GosxWBOITOutput"), WGSL_PBR_FRAGMENT.indexOf("@fragment fn fragmentMainWBOIT("));
  return source.replace(entry, "fn gosxSelenaColor(in : VertexOutput) -> vec4<f32>") + "\n" + weighting +
    "@fragment fn fragmentMainWBOIT(in : VertexOutput) -> GosxWBOITOutput { return gosxWBOITAccumOut(gosxSelenaColor(in), 1.0 / in.position.w); }\n";
}

function sceneWebGPUHookCode(device: any, material: any, uniforms: any, detail: boolean): { fragment: string; vertex: string; hook: string } {
  const fragment = sceneWebGPUHookSource(material.customFragmentWGSL, "gosxApplyCustomFragment", SCENE_WEBGPU_FRAGMENT_HOOK, ["color", "opacity"]);
  const authored = sceneWebGPUHookSource(material.customVertexWGSL, "gosxApplyCustomVertex", SCENE_WEBGPU_VERTEX_HOOK, ["position", "normal", "uv"]);
  const rename = (code: string) => uniforms.fields.reduce((out: string, f: any) => out.replace(new RegExp("(?<![.\\w])" + f.name + "\\b", "g"), "gosxU_" + f.name), code);
  const compact = (device.limits?.maxSampledTexturesPerShaderStage ?? 17) < 17, hook = rename(authored);
  return { hook,
    fragment: sceneWebGPUDetailFragment(sceneWebGPUHookFragment(WGSL_PBR_FRAGMENT, rename(fragment) || SCENE_WEBGPU_FRAGMENT_HOOK + " {}", uniforms), detail, compact),
    vertex: hook ? sceneWebGPUHookVertex(WGSL_PBR_VERTEX, hook, uniforms) : "",
  };
}

// A module that does not compile is reported once and never becomes ready.
function sceneWebGPUWhenCompiled(modules: any[], ready: () => void): void {
  const checked = modules.filter((m) => m && typeof m.getCompilationInfo === "function");
  if (!checked.length) return ready();
  Promise.all(checked.map((m) => m.getCompilationInfo())).then((infos) => {
    const error = infos.flatMap((info: any) => info.messages).find((m: any) => m.type === "error");
    if (error) console.warn("[gosx] CustomMaterial WGSL hooks do not compile; drawing the standard material: " + error.message);
    else ready();
  });
}

function sceneWebGPUHasMaterialHooks(material: any): boolean {
  if (!material || material.shaderBackend === "selena" || String(material.kind).toLowerCase() !== "custom") return false;
  const hooks = [material.customVertexWGSL, material.customFragmentWGSL].map((s) => typeof s === "string" ? s.trim() : "");
  // A hook is a body or the named function; other modules stay unsupported.
  return hooks.some(Boolean) && hooks.every((s) => !/\bfn\s/.test(s) || s.includes("fn gosxApplyCustom"));
}

function sceneWebGPUHookVariant(pipeState: any, gpuRes: any, device: any, material: any): any {
  // The detail atlas owns @group(2) when the material has layers.
  const detail = material.detail ? pipeState.detailResources : null;
  if (!sceneWebGPUHasMaterialHooks(material) || (material.detail && !detail)) return null;
  const resources = pipeState.selenaSurfaces;
  const uniforms = sceneWebGPUHookUniforms(material.customUniforms, detail ? 3 : 2);
  const key = "hooks\n" + Boolean(detail) + uniforms.decl + material.customVertexWGSL + "\n" + material.customFragmentWGSL;
  let variant = resources.variants.get(key);
  if (!variant) {
    variant = sceneWebGPUBuildHookVariant(gpuRes, device, material, uniforms, "hooks" + resources.variants.size, pipeState, detail);
    resources.variants.set(key, variant);
  }
  return variant.ready ? variant : null;
}

// A hook that does not compile leaves the standard material on screen. hooksReady is in the pipeline key: a ready hook gets its pipeline before the next frame draws.
function sceneWebGPUBuildHookVariant(gpuRes: any, device: any, material: any, uniforms: any, key: string, pipeState: any, detail: any): any {
  const code = sceneWebGPUHookCode(device, material, uniforms, Boolean(detail));
  const group = uniforms.fields.length ? device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }] }) : null;
  const groups = [gpuRes.frameBindGroupLayout, (detail && gpuRes.detailPackedLayout) || gpuRes.materialBindGroupLayout, detail && detail.layout, group].filter(Boolean);
  const variant: any = {
    key, ready: false, hook: code.hook, groupLayout: group, uniforms, paramsSlot: detail ? 3 : 2,
    pipelineLayout: device.createPipelineLayout({ bindGroupLayouts: groups }),
    fragment: device.createShaderModule({ label: "gosx-custom-hooks-frag", code: code.fragment }),
    vertex: code.vertex ? device.createShaderModule({ label: "gosx-custom-hooks-vert", code: code.vertex }) : null,
  };
  sceneWebGPUWhenCompiled([variant.fragment, variant.vertex], () => { variant.ready = true; pipeState.hooksReady = (pipeState.hooksReady || 0) + 1; device.__gosxPipelineGuard?.changed(); });
  return variant;
}

function sceneWebGPUMaterialParams(device: any, resources: any, material: any, variant: any, frame: any): any {
  if (!variant.uniforms) return sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame);
  let state = material._gosxWGPUHooks;
  if (!state || state.device !== device || state.variant !== variant) {
    const buffer = device.createBuffer({ label: "gosx-custom-hook-params", size: variant.uniforms.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    state = { device, variant, buffer, upload: wgpuRetainFloatUpload(new Float32Array(variant.uniforms.size / 4)),
      group: device.createBindGroup({ layout: variant.groupLayout, entries: [{ binding: 0, resource: { buffer } }] }) };
    material._gosxWGPUHooks = state;
    resources.states.add(state);
  }
  for (const field of variant.uniforms.fields) {
    const value = material.customUniforms?.[field.name];
    for (let i = 0; i < field.length; i++) state.upload.data[field.offset / 4 + i] = Number(field.length === 1 ? value : value?.[i]) || 0;
  }
  wgpuWriteChangedFloats(device, state.buffer, state.upload);
  return state.group;
}

function sceneWebGPUSelenaWBOITPipeline(pipeState: any, selenaState: any, device: any, material: any, options: any): any {
  if (!sceneWebGPUIsSelenaMaterial(material) || !Array.isArray(pipeState.wboitTargets)) return null;
  const source = sceneSelenaWGSLSource(material), layout = sceneSelenaMaterialLayout(material);
  const cull = options?.cullMode || "back", front = selenaPipelineFrontFace(options);
  const key = ["selena-wboit", source, JSON.stringify(layout), cull, front, pipeState.wboitWeightPower, pipeState.wboitDepthScale].join("|");
  let cached = selenaState.pipelineCache.get(key);
  if (cached) return cached.failed ? null : cached;
  const code = sceneWebGPUSelenaWBOITSource(source);
  if (!code) return selenaState.pipelineCache.set(key, { failed: true }) && null;
  const bindGroupLayout = sceneSelenaBindGroupLayout(device, layout), module = device.createShaderModule({ label: "selena-material-wboit", code });
  const attrs = sceneSelenaPipelineAttributes(layout);
  const pipeline = wgpuRenderPipe(device, "gosx-selena-wboit-" + (layout.material || "material"), device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    wgpuVertexStage(module, attrs.map((attr: any) => ({ arrayStride: attr.components * 4, stepMode: "vertex", attributes: [{ format: attr.format, offset: 0, shaderLocation: attr.shaderLocation }] }))),
    { module, entryPoint: "fragmentMainWBOIT", targets: pipeState.wboitTargets, constants: { GOSX_WBOIT_WEIGHT_POWER: pipeState.wboitWeightPower ?? 3, GOSX_WBOIT_DEPTH_SCALE: pipeState.wboitDepthScale ?? 1 } },
    { topology: "triangle-list", cullMode: cull, frontFace: front }, false, 1);
  cached = { pipeline, bindGroupLayout, layout, attrs };
  selenaState.pipelineCache.set(key, cached);
  return cached;
}
