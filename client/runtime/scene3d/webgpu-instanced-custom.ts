// Authored shaders on instances: the hooks of a CustomMaterial in the instanced
// PBR stages, and full Selena shaders, whose model matrix is an instance stream.
// instanced-shaders.ts rewrites the Selena shaders and loads on demand.

// wgpuInstancedHookVariant gives a CustomMaterial's variant its instanced stages
// the first time a batch asks. null draws the standard material: the stages
// still compile, or do not. A material without a vertex hook keeps the
// standard ones.
function wgpuInstancedHookVariant(pipeState: any, device: any, variant: any): any {
  if (!variant || !variant.hook) return variant;
  if (variant.instancedReady === undefined) {
    const code = [WGSL_PBR_INSTANCED_VERTEX, WGSL_PBR_INSTANCED_CULL_VERTEX].map((source) => sceneWebGPUHookVertex(source, variant.hook, variant.uniforms));
    const modules = code.map((source) => device.createShaderModule({ label: "gosx-custom-hooks-instanced-vert", code: source }));
    Object.assign(variant, { instancedReady: false, instancedVertexSource: code[0], instancedVertex: modules[0], instancedCullVertex: modules[1] });
    sceneWebGPUWhenCompiled(modules, () => { variant.instancedReady = true; pipeState.hooksReady = (pipeState.hooksReady || 0) + 1; device.__gosxPipelineGuard?.changed(); });
  }
  return variant.instancedReady ? variant : null;
}

const wgpuInstancedAuthoredWarned = new Set<string>();
const wgpuInstancedAuthoredStreams = new WeakMap<object, Float32Array>();

function wgpuInstancedAuthoredWarn(message: string): void { if (!wgpuInstancedAuthoredWarned.has(message)) console.warn("[gosx] Scene3D instanced mesh: " + message); wgpuInstancedAuthoredWarned.add(message); }

// wgpuInstancedAuthoredPipeline is null when the standard shader draws the
// batch, and undefined while instanced-shaders.ts loads.
function wgpuInstancedAuthoredPipeline(pipeState: any, selenaState: any, device: any, material: any, blend: string, depth: any, doubleSided: boolean): any {
  const shaders = window.__gosx_scene3d_instanced_shaders_api;
  if (!sceneWebGPUIsSelenaMaterial(material) || pipeState._nrP || shaders?.failed) return null;
  if (!shaders) return undefined;
  const layout = sceneSelenaMaterialLayout(material), selective = pipeState.selectiveBloom, cull = doubleSided ? "none" : "back";
  const source = selective ? material.specularFragmentWGSL : sceneSelenaWGSLSource(material);
  const key = ["instanced", source, JSON.stringify(layout), blend, String(depth), pipeState.targetFormat, pipeState.activeSampleCount, cull].join("|");
  let held = selenaState.pipelineCache.get(key);
  if (held) return held.failed ? null : held;
  const streams = shaders.selenaStreams(layout);
  const matrixLocation = streams.reduce((next: number, stream: any) => Math.max(next, stream.location + 1), 0);
  const shader = shaders.selenaWGSL(source, matrixLocation);
  if (!shader || streams.length + 1 > 8 || matrixLocation + 4 > 16) {
    wgpuInstancedAuthoredWarn("the Selena shader " + (shader ? "declares more attributes than WebGPU binds" : "has no vertexMain to instance"));
    selenaState.pipelineCache.set(key, { failed: true });
    return null;
  }
  const buffers = streams.map((stream: any) => ({ arrayStride: stream.size * 4, stepMode: stream.step, attributes: [{ format: stream.size === 1 ? "float32" : "float32x" + stream.size, offset: 0, shaderLocation: stream.location }] }));
  buffers.push({ arrayStride: 64, stepMode: "instance", attributes: [0, 1, 2, 3].map(function(i) { return { format: "float32x4", offset: i * 16, shaderLocation: matrixLocation + i }; }) });
  const bindGroupLayout = sceneSelenaBindGroupLayout(device, layout);
  const module = device.createShaderModule({ label: "selena-material-instanced", code: shader });
  renderTruth().captureShaderInfo(module, "selena-material-instanced");
  const pipeline = wgpuCreateValidatedPipeline(device, "render", {
    label: "gosx-selena-instanced-" + (layout.material || "material") + "-" + blend,
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }), vertex: { module, entryPoint: "vertexMain", buffers },
    fragment: sceneWebGPUColorFragment(module, sceneWebGPUColorTarget(pipeState.targetFormat, selective), wgpuBlendState(blend)), primitive: { topology: "triangle-list", cullMode: cull, frontFace: "ccw" }, depthStencil: wgpuDepthStencil(depth),
    multisample: { count: Math.max(1, Math.floor(sceneNumber(pipeState.activeSampleCount, 1))) },
  });
  selenaState.pipelineCache.set(key, held = { pipeline, bindGroupLayout, layout, streams });
  return held;
}

// wgpuDrawInstancedAuthored reports whether it took the batch, which it leaves
// out of the picture while the shader rewriting loads. A batch whose
// streams do not match the shader is left to the standard shader.
function wgpuDrawInstancedAuthored(drawState: any, device: any, pass: any, mesh: any, geom: any, material: any, options: any): boolean {
  const resource = wgpuInstancedAuthoredPipeline(drawState.pipeState, drawState.selenaState, device, material, options.blend, options.depth, options.doubleSided);
  if (!resource) return resource === undefined;
  const count = options.count, colors = mesh.colors && mesh.colors.length > 0;
  const builtin: Record<string, any> = { position: geom.positions, normal: geom.normals, uv: geom.uvs, tangent: geom.tangents };
  const owner = webGPUInstancedCacheOwner(drawState, device, mesh.id, mesh) || mesh, buffers: any[] = [];
  let coloured = false;
  for (const stream of resource.streams) {
    let buffer: any = null;
    if (stream.step === "vertex") {
      const custom = geom.attributes && geom.attributes[stream.name];
      const data = builtin[stream.name] || (custom && custom.itemSize === stream.size ? custom.data : null);
      if (data) buffer = wgpuCachedTrackedBuffer(drawState.meshState, device, geom, "_gosxWGPUInstancedAuthored_" + stream.name, data, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, false);
    } else if (stream.name === "instanceColor" && stream.size === 4 && colors) {
      coloured = true;
      buffer = ensureInstancedColorGPUBuffer(drawState, device, mesh, instancedMeshColorData(drawState, device, mesh, count));
    } else {
      const values = mesh.attributes && mesh.attributes[stream.name];
      let data = values && Math.floor(values.length / count) === stream.size ? wgpuInstancedAuthoredStreams.get(values) : null;
      if (data === undefined) wgpuInstancedAuthoredStreams.set(values, data = new Float32Array(values));
      if (data) buffer = wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUInstancedAttribute_" + stream.name, data, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, false);
    }
    if (!buffer) return wgpuInstancedAuthoredWarn("no " + stream.step + " stream of " + stream.size + " components for shader attribute " + stream.name), false;
    buffers.push(buffer);
  }
  const bindGroup = createSelenaBindGroup(drawState.meshState, drawState.selenaState, device, material, resource, mesh);
  if (!bindGroup) return false;
  if (colors && !coloured) wgpuInstancedAuthoredWarn("Colors are set but the shader declares no instanceColor instance attribute");
  pass.setPipeline(wgpuRequirePipeline(resource.pipeline));
  pass.setBindGroup(0, bindGroup);
  buffers.forEach((buffer, slot) => pass.setVertexBuffer(slot, buffer));
  pass.setVertexBuffer(buffers.length, ensureInstancedTransformGPUBuffer(drawState, device, mesh, options.transforms));
  wgpuDrawInstancedGeometry(drawState, device, pass, geom, count);
  return true;
}

// wgpuCpuCulledMesh is the batch drawn for cullBackend "cpu": the instances in
// view, under an id of their own so the shadow pass keeps every instance. A
// batch with per-instance Attributes is drawn whole, because they would not
// follow the packing. null means nothing is in view.
function wgpuCpuCulledMesh(mesh: any, transforms: any, colors: any, viewProjection: any, radius: number): any {
  if (mesh.attributes) return mesh;
  const count = Math.floor(sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0)));
  const planes = extractFrustumPlanesJS(viewProjection), kept: number[] = [];
  for (let i = 0; i < count; i++) if (instancePassesCullTest(transforms, i, planes, radius)) kept.push(i);
  if (kept.length === count) return mesh;
  if (!kept.length) return null;
  const pack = (source: any, stride: number): Float32Array => kept.reduce((out: Float32Array, from, to) => { out.set(source.subarray(from * stride, (from + 1) * stride), to * stride); return out; }, new Float32Array(kept.length * stride));
  const packed = pack(transforms, 16), tints = colors ? pack(colors, 4) : null;
  return Object.assign({}, mesh, {
    id: mesh.id + ":cpu", count: kept.length, instanceCount: kept.length,
    transforms: packed, _cachedTransforms: packed, colors: tints, _cachedInstanceColors: tints, transformRevision: 0, colorRevision: 0, _instanceStreamRevision: 0, _gosxTransformChange: null, _gosxColorChange: null,
  });
}

// The 80-byte records of an authored cull kernel: instance matrix, then colour in the pickData lane.
function wgpuCullRecords(existing: any, tf: any, count: number, rgba: any): Float32Array {
  var stride = 20, live = count * 16;
  var recF = existing.recordScratch?.length === count * stride ? existing.recordScratch : (existing.recordScratch = new Float32Array(count * stride));
  if (tf.length < live) recF.fill(0, Math.floor(tf.length / 16) * stride);
  for (var src = 0, dst = 0; src < Math.min(live, tf.length); src += 16, dst += stride) {
    for (var k = 0; k < 16 && src + k < tf.length; k++) recF[dst + k] = tf[src + k];
    recF.set(rgba.subarray(src / 4, src / 4 + 4), dst + 16);
  }
  return recF;
}
