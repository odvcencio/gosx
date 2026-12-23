// Shadows of materials that author their vertices: a Selena surface that
// displaces or cuts out, and a full Selena vertex shader. Each casts through its
// own vertex code with the light as the camera and no colour output.

// A caster keeps its unlit faces. One instanced draw holds mirrored and plain
// instances, so it picks them in the fragment stage instead of by cull mode.
function wgpuShadowAuthoredVertexSource(instanced: boolean): string {
  return [
    WGSL_AFFINE_NORMAL,
    "struct ShadowFrameUniforms { lightViewProjection: mat4x4f, };",
    "@group(0) @binding(0) var<uniform> shadowFrame: ShadowFrameUniforms;",
    "struct VertexInput { @location(0) position: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f," +
      (instanced ? " @location(4) m0: vec4f, @location(5) m1: vec4f, @location(6) m2: vec4f, @location(7) m3: vec4f," : "") + " };",
    "struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) @interpolate(flat) orientation: f32, };",
    "@vertex fn vertexMain(in: VertexInput) -> VertexOutput {",
    "var out: VertexOutput;",
    instanced ? "let model = mat4x4f(in.m0, in.m1, in.m2, in.m3);" : "let model = mat4x4f(1.0,0.0,0.0,0.0, 0.0,1.0,0.0,0.0, 0.0,0.0,1.0,0.0, 0.0,0.0,0.0,1.0);",
    "let world = model * vec4f(in.position, 1.0);",
    "out.worldPos = world.xyz; out.normal = (model * vec4f(in.normal, 0.0)).xyz; out.uv = in.uv;",
    "out.orientation = gosxAffineNormal(model, vec3f(0.0, 0.0, 1.0)).w;",
    "out.clipPos = shadowFrame.lightViewProjection * world;",
    // As wgpuShadowPancake, for the vertex stage written here.
    "if (out.clipPos.w == 1.0) { out.clipPos.z = max(out.clipPos.z, 0.0); }",
    "return out;",
    "}",
  ].join("\n");
}

// The fragment stage drops the lit faces of instances and, for a cutout, what
// the alpha of the surface hook leaves out.
function wgpuShadowAuthoredFragmentSource(material: any, instanced: boolean, cutout: boolean): string {
  let hook = "", test = "";
  if (cutout) {
    hook = sceneWebGPUSelenaSurfaceHook(material); const names = material.shaderLayout.surface.textureNames || [];
    let slots = "@group(1) @binding(0) var<uniform> gosxCut: vec4f;\n";
    for (let i = 0; i < names.length && i < SCENE_WEBGPU_SELENA_SURFACE_SLOTS.length; i++) {
      const slot = SCENE_WEBGPU_SELENA_SURFACE_SLOTS[i]; hook = hook.split(names[i] + "Sampler").join(slot[2]).replace(new RegExp("\\b" + names[i] + "\\b", "g"), slot[1]);
      slots += "@group(1) @binding(" + (1 + i * 2) + ") var " + slot[1] + ": texture_2d<f32>;\n@group(1) @binding(" + (2 + i * 2) + ") var " + slot[2] + ": sampler;\n";
    }
    hook = sceneWebGPUSelenaEmitOverrides(material, "fragment", hook) + slots + hook + "\n";
    test = "let s = selenaSurface(SelenaSurfaceGeo(in.worldPos, normalize(in.normal), in.uv, vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), normalize(in.normal), vec4f(1.0)));\n" +
      "if (gosxCut.x * s.alpha < gosxCut.y) { discard; }\n";
  }
  return "struct VertexOutput { @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) @interpolate(flat) orientation: f32, };\n" + hook +
    "@fragment fn fragmentMain(in: VertexOutput, @builtin(front_facing) frontFacing: bool) {\n" +
    (instanced && !cutout ? "if (frontFacing == (in.orientation > 0.0)) { discard; }\n" : "") + test + "}";
}

const WGPU_SHADOW_AUTHORED_BUFFERS = [["positions", 3], ["normals", 3], ["uvs", 2]] as Array<[string, number]>;

function wgpuShadowAuthoredLayouts(instanced: boolean): any[] {
  const layouts: any[] = WGPU_SHADOW_AUTHORED_BUFFERS.map(function([, size], location) {
    return { arrayStride: size * 4, attributes: [{ shaderLocation: location, offset: 0, format: "float32x" + size }] };
  });
  if (instanced) layouts.push({ arrayStride: 64, stepMode: "instance", attributes: [0, 1, 2, 3].map(function(row) { return { shaderLocation: 4 + row, offset: row * 16, format: "float32x4" }; }) });
  return layouts;
}

// The shape of a material's shadow: "surface", "selena" or "" for the plain
// depth programs.
function wgpuShadowAuthoredKind(material: any): string {
  if (!material) return "";
  if (sceneWebGPUSelenaSurfaceHook(material)) return sceneWebGPUSelenaSurfaceVertexHook(material) || material.alphaCutoff > 0 ? "surface" : "";
  return sceneWebGPUIsSelenaMaterial(material) ? "selena" : "";
}

// The pipeline and bind groups of a surface caster.
function wgpuShadowAuthoredSurface(drawState: any, device: any, pass: any, material: any, instanced: boolean, reflected: boolean): boolean {
  const pipeState = drawState.pipeState, gpuRes = drawState.gpuRes;
  const variant = sceneWebGPUSelenaSurfaceVariant(device, pipeState.selenaSurfaces, material, gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, WGSL_PBR_FRAGMENT);
  if (!variant) return false;
  const cutout = material.alphaCutoff > 0;
  const cache: Map<string, any> = pipeState.shadowAuthored ||= new Map();
  const key = variant.key + (instanced ? "i" : "") + (cutout ? "c" : "") + (reflected ? "r" : "");
  let record = cache.get(key);
  if (!record) {
    const stage = GPUShaderStage.FRAGMENT; const entries: any[] = [{ binding: 0, visibility: stage, buffer: { type: "uniform" } }];
    for (let i = 0; cutout && i < (material.shaderLayout.surface.textureNames || []).length && i < SCENE_WEBGPU_SELENA_SURFACE_SLOTS.length; i++) {
      entries.push({ binding: 1 + i * 2, visibility: stage, texture: { sampleType: "float" } }, { binding: 2 + i * 2, visibility: stage, sampler: {} });
    }
    const values = device.createBindGroupLayout({ label: "gosx-shadow-surface", entries: cutout ? entries : [] }); const layouts = [pipeState.shadowBindGroupLayout, values];
    if (variant.groupLayout) layouts.push(variant.groupLayout); const source = sceneWebGPUSelenaSurfaceVertex(wgpuShadowAuthoredVertexSource(instanced), material);
    const fragment = instanced || cutout ? { module: device.createShaderModule({ label: "gosx-shadow-surface-frag", code: wgpuShadowAuthoredFragmentSource(material, instanced, cutout) }), entryPoint: "fragmentMain", targets: [] as any[], constants: variant.constants?.fragment } : null;
    record = { values, entries, pipeline: wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-shadow-surface",
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
      vertex: { module: device.createShaderModule({ label: "gosx-shadow-surface-vert", code: source }), entryPoint: "vertexMain", buffers: wgpuShadowAuthoredLayouts(instanced), constants: sceneWebGPUSelenaSurfaceVertexHook(material) ? variant.constants?.vertex : undefined },
      fragment: fragment || undefined,
      // A cutout may be a single sheet, and instances are sorted by the fragment stage.
      primitive: { topology: "triangle-list", cullMode: instanced || cutout ? "none" : "front", frontFace: reflected ? "cw" : "ccw" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
    }) }; cache.set(key, record);
  }
  pass.setPipeline(wgpuRequirePipeline(record.pipeline));
  pass.setBindGroup(1, wgpuShadowAuthoredValues(drawState, device, material, record, cutout));
  if (variant.groupLayout) pass.setBindGroup(2, sceneWebGPUSelenaSurfaceGroup(device, pipeState.selenaSurfaces, material, variant, drawState.selenaState.frame));
  return true;
}

// The cutout values and textures of a surface caster, or the empty group.
function wgpuShadowAuthoredValues(drawState: any, device: any, material: any, record: any, cutout: boolean): any {
  if (!cutout) return record.empty ||= device.createBindGroup({ layout: record.values, entries: [] });
  const gpuRes = drawState.gpuRes;
  const state = material._gosxWGPUShadowValues ||= { buffer: device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), upload: wgpuRetainFloatUpload(new Float32Array(4)) };
  state.upload.data.set([clamp01(sceneNumber(material.opacity, 1)), material.alphaCutoff]);
  wgpuWriteChangedFloats(device, state.buffer, state.upload);
  sceneWebGPUSelenaSurfaceTextures(material);
  const entries: any[] = [{ binding: 0, resource: { buffer: state.buffer } }];
  for (let i = 0; 1 + i * 2 < record.entries.length; i++) {
    const slot = SCENE_WEBGPU_SELENA_SURFACE_SLOTS[i][0], desc = material.textureDescriptors?.[slot];
    const loaded = desc && wgpuLoadTexture(device, desc.uri, gpuRes.textureCache, desc, desc.role, desc.colorSpace);
    entries.push({ binding: 1 + i * 2, resource: loaded?.loaded && loaded.view ? loaded.view : gpuRes.placeholderView },
      { binding: 2 + i * 2, resource: wgpuMaterialSampler(device, gpuRes.linearSampler, desc, desc?.role, gpuRes.owner) });
  }
  return device.createBindGroup({ layout: record.values, entries });
}

// A vertex stage may move a caster toward a sun, past the depth that was fitted
// to the meshes where they stand. An orthographic map (clip w is 1) keeps it at
// the near plane. WGSL cannot call an entry point, so the shader's own becomes a
// plain function.
function wgpuShadowPancake(source: string): string {
  const entry = /@vertex\s+fn\s+vertexMain\s*\(([^{]*)\)\s*->\s*(\w+)\s*\{/.exec(source), position = /@builtin\(position\)\s+(\w+)/.exec(source);
  if (!entry || !position) return source;
  const [head, params, out] = entry, plain = params.replace(/@\w+(\([^)]*\))?\s*/g, ""), at = "shaped." + position[1];
  const names = Array.from(plain.matchAll(/(\w+)\s*:/g), (match) => match[1]).join(", ");
  return source.replace(head, "fn gosxShapedVertex(" + plain + ") -> " + out + " {") + "\n@vertex fn vertexMain(" + params + ") -> " + out + " {\n" +
    "var shaped = gosxShapedVertex(" + names + ");\nif (" + at + ".w == 1.0) { " + at + ".z = max(" + at + ".z, 0.0); }\nreturn shaped;\n}\n";
}

// A full Selena shader draws with its own bind group, with the light as camera.
function wgpuShadowAuthoredSelena(drawState: any, device: any, pass: any, material: any, obj: any, lightMatrix: any, slot: number): any {
  const resource = getSelenaPipeline(drawState.pipeState, drawState.selenaState, device, material, "opaque", true);
  if (!resource) return null;
  const reflected = sceneWebGPUObjectReflected(obj);
  const depth: any = reflected ? "shadowPipelineCW" : "shadowPipeline";
  resource[depth] ||= wgpuCreateValidatedPipeline(device, "render", {
    label: "gosx-shadow-selena",
    layout: device.createPipelineLayout({ bindGroupLayouts: [resource.bindGroupLayout] }),
    vertex: { module: device.createShaderModule({ label: "gosx-shadow-selena", code: wgpuShadowPancake(sceneSelenaWGSLSource(material)) }), entryPoint: "vertexMain",
      buffers: resource.attrs.map(function(attr: any) { return { arrayStride: attr.components * 4, stepMode: "vertex", attributes: [{ format: attr.format, offset: 0, shaderLocation: attr.shaderLocation }] }; }) },
    primitive: { topology: "triangle-list", cullMode: "front", frontFace: reflected ? "cw" : "ccw" },
    depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
  });
  // Each shadow map has its own camera, so each needs its own uniform buffer:
  // all writes of a frame land before any of its passes runs.
  const owners = obj._gosxShadowOwners ||= [];
  const owner = owners[slot] ||= {};
  Object.assign(owner, { directVertices: obj.directVertices, modelMatrix: obj.modelMatrix });
  const state = drawState.selenaState;
  const group = createSelenaBindGroup(drawState.meshState, Object.assign({}, state, { frame: Object.assign({}, state.frame, { viewProjection: lightMatrix }) }), device, material, resource, owner);
  if (!group) return null;
  pass.setPipeline(wgpuRequirePipeline(resource[depth])); pass.setBindGroup(0, group);
  return resource;
}

// Draws one mesh object. It returns the number of draws, or -1 to leave the
// object to the plain depth programs.
function wgpuDrawAuthoredShadowCaster(drawState: any, device: any, pass: any, material: any, obj: any, opts: any): number {
  const kind = drawState.gpuRes ? wgpuShadowAuthoredKind(material) : "";
  if (!kind) return -1;
  const skinned = webGPUObjectIsSkinned(obj);
  const retained = obj.retainedGeometry && obj.directVertices;
  if (kind === "selena") {
    const resource = wgpuShadowAuthoredSelena(drawState, device, pass, material, obj, opts.lightMatrix, opts.slot); if (!resource) return -1;
    for (const attr of resource.attrs) {
      if (!webGPUBindPBRObjectAttribute(drawState.meshState, device, pass, opts.pbrBuffers, attr, obj, obj.vertexOffset, obj.vertexCount)) return 0;
    }
  } else {
    if (!wgpuShadowAuthoredSurface(drawState, device, pass, material, false, !skinned && sceneWebGPUObjectReflected(obj))) return -1;
    let matrix = opts.lightMatrix;
    // Skinned positions are already in the world.
    if (retained && !skinned && obj.modelMatrix) {
      matrix = drawState._shadowCombinedMatrixScratch ||= new Float32Array(16); sceneMat4MultiplyInto(matrix, opts.lightMatrix, obj.modelMatrix);
    }
    const offset = opts.matrixSlot * drawState.shadowFrameBufferStride; wgpuShadowArenaSet(drawState, offset, matrix); pass.setBindGroup(0, opts.shadowBG, [offset]);
    for (let i = 0; i < WGPU_SHADOW_AUTHORED_BUFFERS.length; i++) {
      const [source, components] = WGPU_SHADOW_AUTHORED_BUFFERS[i];
      if (!webGPUBindPBRObjectAttribute(drawState.meshState, device, pass, opts.pbrBuffers, { slot: i, source, components }, obj, obj.vertexOffset, obj.vertexCount)) return 0;
    }
  }
  const indexCount = retained || skinned ? webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj) : 0;
  if (indexCount > 0) pass.drawIndexed(indexCount); else pass.draw(obj.vertexCount);
  return 1;
}

// Draws an instanced mesh with a surface material. False leaves it to the plain
// instanced depth program.
function wgpuDrawAuthoredShadowInstances(drawState: any, device: any, pass: any, material: any, mesh: any, geom: any, transforms: any, count: number): boolean {
  if (wgpuShadowAuthoredKind(material) !== "surface" || !geom.normals || !geom.uvs) return false;
  if (!wgpuShadowAuthoredSurface(drawState, device, pass, material, true, false)) return false;
  WGPU_SHADOW_AUTHORED_BUFFERS.forEach(function([name], slot) {
    pass.setVertexBuffer(slot, ensureInstancedGeometryGPUBuffer(drawState, device, geom, "_gosxWGPUShadow_" + name, geom[name]));
  });
  pass.setVertexBuffer(3, ensureInstancedTransformGPUBuffer(drawState, device, mesh, transforms));
  wgpuDrawInstancedGeometry(drawState, device, pass, geom, count);
  return true;
}

// Environment.Terrain casts too.
function wgpuShadowGround(drawState: any, device: any, bundle: any): any {
  const environment = bundle.environment;
  if (!environment?.terrain || !drawState.terrainResources) return null;
  return window.__gosx_scene3d_terrain_api?.shadowGPU(drawState.terrainResources, Object.assign({ device, environment,
    shadowLayout: drawState.pipeState.shadowBindGroupLayout, create: wgpuCreateValidatedPipeline, require: wgpuRequirePipeline }, drawState.terrainView)) || null;
}

function wgpuDrawShadowGround(drawState: any, device: any, pass: any, bundle: any, shadowBG: any, offset: number): number {
  const ground = wgpuShadowGround(drawState, device, bundle);
  if (!ground) return 0;
  ground.draw(pass, shadowBG, offset);
  return 1;
}

// An authored shape may move every frame: a cached map that holds one is stale
// the next frame.
let wgpuShadowAuthoredFrame = 0;
function wgpuShadowAuthoredStamp(material: any): number {
  return wgpuShadowAuthoredKind(material) ? ++wgpuShadowAuthoredFrame : 0;
}
