// Pipeline variants of authored materials that the plain surface path cannot
// build: detail layers over a surface hook, CustomMaterial WGSL hooks, and
// Selena mesh shaders in the order-independent transparency pass.

// sceneWebGPUMaterialVariant returns the variant object that draws a material,
// true for the plain detail pipeline, or false for standard PBR. Hooks apply to
// mesh objects only.
function sceneWebGPUMaterialVariant(pipeState: any, gpuRes: any, device: any, material: any, object: boolean): any {
  if (!material) return false;
  const surface = sceneWebGPUSelenaSurfaceVariant(device, pipeState.selenaSurfaces, material, gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, WGSL_PBR_FRAGMENT);
  if (material.detail) return surface && sceneWebGPUDetailSurfaceVariant(pipeState, gpuRes, device, material, surface) || true;
  return surface || object && sceneWebGPUHookVariant(pipeState, gpuRes, device, material) || false;
}

// The detail atlas owns @group(2), so the surface params move to @group(3).
function sceneWebGPUDetailSurfaceVariant(pipeState: any, gpuRes: any, device: any, material: any, surface: any): any {
  const detail = pipeState.detailResources;
  if (!detail) return null;
  if (surface.detail && surface.detail.resources === detail) return surface.detail;
  const compact = (device.limits?.maxSampledTexturesPerShaderStage ?? 17) < 17;
  const materialLayout = gpuRes.detailPackedLayout || gpuRes.materialBindGroupLayout;
  const move = (code: string) => code.replace(/@group\(2\)(?= @binding\(0\) var<uniform> selena)/g, "@group(3)");
  const module = (stage: string, code: string) => device.createShaderModule({ label: "selena-surface-detail-" + stage, code });
  const fragment = sceneWebGPUDetailFragment(move(sceneWebGPUSelenaSurfaceFragment(WGSL_PBR_FRAGMENT, material)), true, compact);
  const displaced = (source: string) => surface.vertex ? move(sceneWebGPUSelenaSurfaceVertex(source, material)) : "";
  const groups = [gpuRes.frameBindGroupLayout, materialLayout, detail.layout];
  if (surface.groupLayout) groups.push(surface.groupLayout);
  const variant: any = Object.assign({}, surface, {
    key: surface.key + "-detail", resources: detail, detail: null, paramsSlot: 3,
    pipelineLayout: device.createPipelineLayout({ bindGroupLayouts: groups }),
    fragment: module("frag", fragment),
    vertex: surface.vertex ? module("vert", displaced(WGSL_PBR_VERTEX)) : null,
    instancedVertex: surface.instancedVertex ? module("instanced-vert", displaced(WGSL_PBR_INSTANCED_VERTEX)) : null,
    instancedCullVertex: surface.instancedCullVertex ? module("instanced-cull-vert", displaced(WGSL_PBR_INSTANCED_CULL_VERTEX)) : null,
    instancedVertexSource: null,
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
// reads each by its own name.
function sceneWebGPUHookUniforms(values: any): { decl: string; load: string; fields: any[]; size: number } {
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
  const decl = "struct GosxCustomUniforms {\n" + fields.map((f) => "  " + f.name + ": " + f.type + ",\n").join("") +
    "};\n@group(2) @binding(0) var<uniform> gosxCustom: GosxCustomUniforms;\n" +
    fields.map((f) => "var<private> " + f.name + ": " + f.type + ";\n").join("");
  return { decl, load: fields.map((f) => f.name + " = gosxCustom." + f.name + "; ").join(""), fields, size: Math.ceil(size / 16) * 16 };
}

function sceneWebGPUHookFragment(source: string, hook: string, uniforms: { decl: string; load: string }): string {
  const end = "return vec4f(color, select(blendOpacity, 1.0, alphaEnabled)); }";
  const call = (normal: string) => uniforms.load + "var gosxOpacity = blendOpacity; gosxApplyCustomFragment(&color, &gosxOpacity, " +
    normal + ", in.worldPos, in.uv); ";
  const applied = end.replace("blendOpacity", "gosxOpacity");
  const unlit = "gosxLastDiffuseAlbedo = vec4f(albedo, 1.0); ";
  const at = source.indexOf("fn gosxPBRColor(");
  if (at < 0 || !source.includes(unlit) || !source.includes(end)) throw new Error("[gosx] PBR fragment lost a custom hook anchor");
  let body = source.slice(at)
    .replace(unlit, unlit + call("normalize(in.normal)"))
    .replace(end, applied);
  // The lit return is the last one: the hook sees the tone mapped colour.
  const last = body.indexOf("\n" + end);
  if (last < 0) throw new Error("[gosx] PBR fragment lost a custom hook anchor");
  body = body.slice(0, last) + "\n" + call("N") + applied + body.slice(last + 1 + end.length);
  return source.slice(0, at) + uniforms.decl + hook + "\n" + body;
}

function sceneWebGPUHookVertex(source: string, hook: string, uniforms: { decl: string; load: string }): string {
  const entry = source.indexOf("@vertex fn vertexMain(");
  const out = "var out: VertexOutput;";
  const at = source.indexOf(out, entry);
  if (entry < 0 || at < 0) throw new Error("[gosx] PBR vertex lost a custom hook anchor");
  const call = "\n" + uniforms.load + "var gosxPos = in.position; var gosxNorm = in.normal; var gosxUV = in.uv; gosxApplyCustomVertex(&gosxPos, &gosxNorm, &gosxUV);";
  const tail = source.slice(at + out.length)
    .replace(/\bin\.position\b/g, "gosxPos").replace(/\bin\.normal\b/g, "gosxNorm").replace(/\bin\.uv\b/g, "gosxUV");
  return source.slice(0, entry) + uniforms.decl + hook + "\n" + source.slice(entry, at + out.length) + call + tail;
}

function sceneWebGPUHasMaterialHooks(material: any): boolean {
  if (!material || material.shaderBackend === "selena" || normalizeSceneMaterialKind(material.kind) !== "custom") return false;
  const hooks = [material.customVertexWGSL, material.customFragmentWGSL].map((s) => typeof s === "string" ? s.trim() : "");
  // A full module is not a hook.
  return hooks.some(Boolean) && !hooks.some((s) => /@(vertex|fragment)\b/.test(s));
}

function sceneWebGPUHookVariant(pipeState: any, gpuRes: any, device: any, material: any): any {
  if (!sceneWebGPUHasMaterialHooks(material)) return null;
  const resources = pipeState.selenaSurfaces;
  const uniforms = sceneWebGPUHookUniforms(material.customUniforms);
  const key = "hooks\n" + uniforms.decl + material.customVertexWGSL + "\n" + material.customFragmentWGSL;
  let variant = resources.variants.get(key);
  if (!variant) {
    variant = sceneWebGPUBuildHookVariant(gpuRes, device, material, uniforms, "hooks" + resources.variants.size, pipeState.pipelineGuard);
    resources.variants.set(key, variant);
  }
  return variant.ready ? variant : null;
}

// A hook that does not compile leaves the standard material on screen, so the
// variant is used only once the compiler has accepted it.
function sceneWebGPUBuildHookVariant(gpuRes: any, device: any, material: any, uniforms: any, key: string, guard: any): any {
  const fragmentHook = sceneWebGPUHookSource(material.customFragmentWGSL, "gosxApplyCustomFragment", SCENE_WEBGPU_FRAGMENT_HOOK, ["color", "opacity"]);
  const vertexHook = sceneWebGPUHookSource(material.customVertexWGSL, "gosxApplyCustomVertex", SCENE_WEBGPU_VERTEX_HOOK, ["position", "normal", "uv"]);
  const fragmentCode = fragmentHook ? sceneWebGPUHookFragment(WGSL_PBR_FRAGMENT, fragmentHook, uniforms)
    : sceneWebGPUHookFragment(WGSL_PBR_FRAGMENT, SCENE_WEBGPU_FRAGMENT_HOOK + " {}", uniforms);
  const vertexCode = vertexHook ? sceneWebGPUHookVertex(WGSL_PBR_VERTEX, vertexHook, uniforms) : "";
  const group = uniforms.fields.length ? device.createBindGroupLayout({ label: "gosx-custom-hooks", entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }] }) : null;
  const groups = [gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout];
  if (group) groups.push(group);
  const variant: any = {
    key, ready: false, groupLayout: group, uniforms,
    pipelineLayout: device.createPipelineLayout({ bindGroupLayouts: groups }),
    fragment: device.createShaderModule({ label: "gosx-custom-hooks-frag", code: fragmentCode }),
    vertex: vertexCode ? device.createShaderModule({ label: "gosx-custom-hooks-vert", code: vertexCode }) : null,
  };
  const modules = [variant.fragment, variant.vertex].filter((m) => m && typeof m.getCompilationInfo === "function");
  if (!modules.length) variant.ready = true;
  else Promise.all(modules.map((m) => m.getCompilationInfo())).then((infos) => {
    const errors = infos.flatMap((info: any) => info.messages.filter((m: any) => m.type === "error"));
    if (errors.length) {
      console.warn("[gosx] CustomMaterial WGSL hooks do not compile; drawing the standard material: " + errors[0].message);
      return;
    }
    variant.ready = true;
    guard?.changed();
  });
  return variant;
}

// sceneWebGPUMaterialParams returns the bind group of a variant's uniforms.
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

// sceneWebGPUSelenaWBOITSource gives a Selena mesh module a second entry point
// that writes the accumulation targets, or "" when the module has another shape.
function sceneWebGPUSelenaWBOITSource(source: string): string {
  const entry = /@fragment\s+fn fragmentMain\(in : VertexOutput\) -> @location\(0\) vec4<f32>/;
  if (!entry.test(source) || !source.includes("@builtin(position) position")) return "";
  return source.replace(entry, "fn gosxSelenaColor(in : VertexOutput) -> vec4<f32>") + `
struct GosxWBOITOutput { @location(0) accum : vec4<f32>, @location(1) reveal : vec4<f32> };
override GOSX_WBOIT_WEIGHT_POWER : f32 = 3.0;
override GOSX_WBOIT_DEPTH_SCALE : f32 = 1.0;
@fragment fn fragmentMainWBOIT(in : VertexOutput) -> GosxWBOITOutput {
  let color = gosxSelenaColor(in);
  let a = clamp(color.a, 0.0, 1.0);
  let z = clamp(GOSX_WBOIT_DEPTH_SCALE * 0.01 / in.position.w, 0.0, 1.0);
  let w = clamp(a * pow(min(1.0, a * 10.0) + 0.01, 3.0) * 1e4 * pow(max(0.05, 1.0 - z * 0.9), clamp(GOSX_WBOIT_WEIGHT_POWER, 0.5, 8.0)), 0.01, 3000.0);
  return GosxWBOITOutput(vec4<f32>(color.rgb * a * w, a * w), vec4<f32>(a, 0.0, 0.0, 1.0));
}
`;
}

function sceneWebGPUSelenaWBOITPipeline(pipeState: any, selenaState: any, device: any, material: any, options: any): any {
  if (!sceneWebGPUIsSelenaMaterial(material) || !Array.isArray(pipeState.wboitTargets)) return null;
  const source = sceneSelenaWGSLSource(material);
  const layout = sceneSelenaMaterialLayout(material);
  const cull = options?.cullMode || "back", front = selenaPipelineFrontFace(options);
  const key = ["selena-wboit", source, JSON.stringify(layout), cull, front, pipeState.wboitWeightPower, pipeState.wboitDepthScale].join("|");
  let cached = selenaState.pipelineCache.get(key);
  if (cached) return cached.failed ? null : cached;
  const code = sceneWebGPUSelenaWBOITSource(source);
  if (!code) {
    selenaState.pipelineCache.set(key, { failed: true });
    return null;
  }
  const bindGroupLayout = sceneSelenaBindGroupLayout(device, layout);
  const module = device.createShaderModule({ label: "selena-material-wboit", code });
  const attrs = sceneSelenaPipelineAttributes(layout);
  const pipeline = wgpuCreateValidatedPipeline(device, "render", {
    label: "gosx-selena-wboit-" + (layout.material || "material"),
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    vertex: { module, entryPoint: "vertexMain", buffers: attrs.map((attr: any) => ({ arrayStride: attr.components * 4, stepMode: "vertex", attributes: [{ format: attr.format, offset: 0, shaderLocation: attr.shaderLocation }] })) },
    fragment: { module, entryPoint: "fragmentMainWBOIT", targets: pipeState.wboitTargets,
      constants: { GOSX_WBOIT_WEIGHT_POWER: pipeState.wboitWeightPower ?? 3, GOSX_WBOIT_DEPTH_SCALE: pipeState.wboitDepthScale ?? 1 } },
    primitive: { topology: "triangle-list", cullMode: cull, frontFace: front },
    depthStencil: wgpuDepthStencil(false),
  });
  cached = { pipeline, bindGroupLayout, layout, attrs };
  selenaState.pipelineCache.set(key, cached);
  return cached;
}
