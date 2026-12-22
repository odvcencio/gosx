const WGSL_RELIEF_INPUT = `
let reliefFlags = material.hasOcclusionMap;
gosxHasNeuralBRDF = (reliefFlags & 32u) != 0u;
let packedORM = (reliefFlags & 2u) != 0u;
let reliefSource = (reliefFlags >> 2u) & 7u;
let reliefScale = f32(reliefFlags >> 8u) / 65535.0;
let uvDx = dpdx(in.uv); let uvDy = dpdy(in.uv);
let side = select(-1.0, 1.0, gosxFrontFacing);
var reliefHit = vec3f(in.uv, 0.0);
if (reliefSource != 0u) {
    let eye = gosxToSurface(normalize(frame.cameraPos - in.worldPos), in.tangent, in.bitangent, in.normal, side);
    reliefHit = gosxParallax(in.uv, uvDx, uvDy, eye, reliefSource, reliefScale);
}
let materialUV = reliefHit.xy;
var reliefPending = reliefHit.z > 0.0;
`;
const WGSL_RELIEF_SHADOW = `
if (reliefPending && lightType == 1u) {
    let sun = gosxToSurface(L, in.tangent, in.bitangent, in.normal, side);
    attenuation *= gosxReliefShadow(reliefHit, uvDx, uvDy, sun, reliefSource, reliefScale);
    reliefPending = false;
}
`;

// Bits 0..11 select maps, 12..23 store UNORM12 diffuse transmission and
// 24..31 store subsurface strength. Reuse the existing 336-byte material.
// Layers: 0 clearcoatRoughnessMap, 1 clearcoatNormalMap, 2 sheenColorMap,
// 3 sheenRoughnessMap, 4 iridescenceThicknessMap, 5 anisotropyMap, 6 transmissionMap,
// 7 height, 8 thickness, 9 specular intensity on the detail pipeline,
// 10 diffuse transmission and 11 its tint.
const SCENE_WEBGPU_PBR_LOBE_SLOTS = [
  { prop: "clearcoatRoughnessMap", descriptor: "clearcoatRoughness", role: "data", strength: ["clearcoatMap", "clearcoat"] },
  { prop: "clearcoatNormalMap", descriptor: "clearcoatNormal", role: "normal" },
  { prop: "sheenColorMap", descriptor: "sheenColor", role: "sheen-color" },
  { prop: "sheenRoughnessMap", descriptor: "sheenRoughness", role: "data" },
  { prop: "iridescenceThicknessMap", descriptor: "iridescenceThickness", role: "data", strength: ["iridescenceMap", "iridescence"] },
  { prop: "anisotropyMap", descriptor: "anisotropy", role: "data" },
  { prop: "transmissionMap", descriptor: "transmission", role: "data" },
  { prop: "heightMap", descriptor: "height", role: "data" },
  { prop: "diffuseTransmissionMap", descriptor: "diffuseTransmission", role: "data" },
  { prop: "diffuseTransmissionColorMap", descriptor: "diffuseTransmissionColor", role: "sheen-color" },
];

function wgpuPackPBRMaterialExtra(uniformState: any, material: any): number {
  if (!uniformState || !uniformState._materialUniformF || uniformState._materialUniformF.length < 84) return 0;
  const f: Float32Array = uniformState._materialUniformF;
  const u: Uint32Array = uniformState._materialUniformU;
  const mat = material || {};
  f[72] = clamp01(sceneNumber(mat.clearcoatRoughness, 0));
  f[73] = sceneNumber(mat.clearcoatNormalScale, 1);
  f[74] = mat.sheenRoughness != null ? clamp01(sceneNumber(mat.sheenRoughness, 0.5)) : (mat.sheenRoughnessMap ? 1 : 0.5);
  f[75] = mat.iridescenceIOR != null ? Math.max(1, sceneNumber(mat.iridescenceIOR, 1.3)) : 1.3;
  const sheenScalar = clamp01(sceneNumber(mat.sheen, 0));
  const hasSheenColor = Array.isArray(mat.sheenColor) && mat.sheenColor.length >= 3;
  const sheenScale = hasSheenColor ? (sheenScalar > 0 ? sheenScalar : 1) : (sheenScalar > 0 ? sheenScalar : (mat.sheenColorMap ? 1 : 0));
  f[76] = (hasSheenColor ? Math.max(0, sceneNumber(mat.sheenColor[0], 1)) : 1) * sheenScale;
  f[77] = (hasSheenColor ? Math.max(0, sceneNumber(mat.sheenColor[1], 1)) : 1) * sheenScale;
  f[78] = (hasSheenColor ? Math.max(0, sceneNumber(mat.sheenColor[2], 1)) : 1) * sheenScale;
  f[79] = mat.iridescenceThicknessMin != null ? Math.max(0, sceneNumber(mat.iridescenceThicknessMin, 100)) : 100;
  f[80] = mat.iridescenceThicknessMax != null ? Math.max(0, sceneNumber(mat.iridescenceThicknessMax, 400)) : 400;
  f[81] = sceneNumber(mat.anisotropyRotation, 0);
  f[82] = Math.max(0, sceneNumber(mat.dispersion, 0));
  u[83] = u[83] & 0xfffff000;
  return 84;
}

// Binding 17 carries thickness or a compact stack of optical maps. The
// full pipeline already uses all 16 sampled textures. Single maps use
// their original view. A stack gets a one-texel wrap gutter at each end.
const WGSL_PBR_LOBE_MAP = `
fn gosxLobeMap(layer: i32, uv: vec2f) -> vec4f {
    let mask = material.pbrLobeMapMask & 4095u;
    let count = countOneBits(mask);
    var coord = uv;
    if (count > 1u || (mask & 17u) != 0u) {
        let slot = countOneBits(mask & ((1u << u32(layer)) - 1u));
        let extent = f32(textureDimensions(thicknessTex).y);
        let stepY = extent / f32(count);
        coord.y = (f32(slot) * stepY + 1.0 + fract(uv.y) * (stepY - 2.0)) / extent;
    }
    return textureSampleLevel(thicknessTex, thicknessSamp, coord, 0.0);
}`;
const WGSL_PBR_NO_LOBE_MAP = "fn gosxLobeMap(layer: i32, uv: vec2f) -> vec4f { return vec4f(0.0); }";
const WGSL_PBR_LOBE_BAKE = `
  @group(0) @binding(0) var src: texture_2d<f32>;
  @group(0) @binding(1) var samp: sampler;
  struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
  @vertex fn vertexMain(@builtin(vertex_index) i: u32, @builtin(instance_index) height: u32) -> Out {
    let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    let v = (1.0 - p.y) * (f32(height) + 2.0) - 1.0;
    return Out(vec4f(p * 2.0 - 1.0, 0, 1), vec2f(p.x, v / f32(height)));
  }
  @fragment fn fragmentMain(in: Out) -> @location(0) vec4f { return textureSample(src, samp, in.uv); }`;

function wgpuHasLobeMaps(m: any): boolean {
  if (m.clearcoatMap || m.iridescenceMap || m.clearcoatRoughnessMap || m.clearcoatNormalMap || m.sheenColorMap || m.sheenRoughnessMap ||
    m.iridescenceThicknessMap || m.anisotropyMap || m.transmissionMap || m.diffuseTransmissionMap || m.diffuseTransmissionColorMap) return true;
  const d = m.textureDescriptors;
  return !!(d && (d.clearcoat || d.iridescence || d.clearcoatRoughness || d.clearcoatNormal || d.sheenColor || d.sheenRoughness ||
    d.iridescenceThickness || d.anisotropy || d.transmission || d.diffuseTransmission || d.diffuseTransmissionColor));
}

function wgpuLobeResources(device: any, gpu: any) {
  return gpu.lobes ??= { atlases: new Map(), users: new WeakMap(), ids: new WeakMap(), seq: 0, age: 0,
    sampler: device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" }) };
}

// Compile before opening the frame encoder. Textures may resolve together
// after a frame that needed only a single view.
function wgpuWarmLobeStack(device: any, gpu: any, materials: any[]) {
  if (gpu.lobes?.bake || !materials) return;
  for (const m of materials) {
    if (!m) continue;
    const intensity = gpu.detailPackedLayout && m.detail && (m.specularIntensityMap || m.textureDescriptors?.specularIntensity);
    if (!(intensity || wgpuHasLobeMaps(m) || m.heightMap || m.textureDescriptors?.height)) continue;
    let count = m.thicknessMap || m.textureDescriptors?.thickness ? 1 : 0;
    if (intensity) count++;
    for (const slot of SCENE_WEBGPU_PBR_LOBE_SLOTS) {
      const also = (slot as any).strength; // a layer of two maps needs the bake even alone
      if (m[slot.prop] || m.textureDescriptors?.[slot.descriptor] || also && (m[also[0]] || m.textureDescriptors?.[also[1]])) count += also ? 2 : 1;
    }
    if (count < 2) continue;
    const label = "gosx-lobe-bake";
    const module = device.createShaderModule({ label, code: WGSL_PBR_LOBE_BAKE });
    wgpuLobeResources(device, gpu).bake = [0xf /* all */, 0x1 /* red */, 0x2 /* green */].map((writeMask) => wgpuCreateValidatedPipeline(device, "render", { label, layout: "auto",
      vertex: { module, entryPoint: "vertexMain" },
      fragment: { module, entryPoint: "fragmentMain", targets: [{ format: "rgba8unorm", writeMask }] } }));
    return;
  }
}

function wgpuBakeLobeStack(device: any, res: any, maps: any[], key: string, height: boolean) {
  const cached = res.atlases.get(key);
  if (cached) return cached;
  const label = "gosx-lobe-bake";
  const pipes = res.bake.map(wgpuRequirePipeline);
  const edge = Math.min(height ? 1024 : 512, Math.floor((device.limits?.maxTextureDimension2D || 8192) / maps.length) - 2);
  const extent = edge + 2;
  const texture = device.createTexture({ label: "gosx-pbr-lobe-atlas", size: [edge, extent * maps.length], format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
  try {
    const view = texture.createView(), encoder = device.createCommandEncoder({ label });
    const pass = encoder.beginRenderPass({ label, colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: { r: 1, g: 1, b: 1, a: 1 } }] });
    for (let i = 0; i < maps.length; ++i) {
      pass.setViewport(0, i * extent, edge, extent, 0, 1);
      for (const [source, kind] of maps[i]) {
        pass.setPipeline(pipes[kind]); pass.setBindGroup(0, device.createBindGroup({ layout: pipes[kind].getBindGroupLayout(0), entries: [{ binding: 0, resource: source }, { binding: 1, resource: res.sampler }] })); pass.draw(3, 1, 0, edge);
      }
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
    const entry = { texture, view };
    res.atlases.set(key, entry);
    return entry;
  } catch (error) {
    texture.destroy();
    throw error;
  }
}

function wgpuResolvePBRLobeAtlas(device: any, gpu: any, m: any, overflow: boolean, u: Uint32Array, views: any[], samplers: any[], packIntensity = false) {
  const res = wgpuLobeResources(device, gpu);
  const maps: any[] = [];
  let mask = 0;
  for (let i = 0; i < 12; i++) {
    if (i === 7 && !overflow) continue;
    if (i === 8) { if (u[71]) { maps.push([[views[8], 0]]); mask |= 256; } continue; }
    if (i === 9) { if (packIntensity) { maps.push([[views[6], 0]]); mask |= 512; } continue; }
    const slot: any = SCENE_WEBGPU_PBR_LOBE_SLOTS[i < 8 ? i : i - 2], row: any[] = [];
    const load = (prop: string, name: string, role: string, kind: number) => {
      const desc = m.textureDescriptors?.[name], url = desc?.uri || m[prop], record = url ? wgpuLoadTexture(device, url, gpu.textureCache, desc, role, "linear") : null;
      if (record?.loaded && !record.failed && record.view) row.push([record.view, kind]); };
    load(slot.prop, slot.descriptor, slot.role, slot.strength ? 2 : 0); if (slot.strength) load(slot.strength[0], slot.strength[1], "data", 1);
    if (row.length) { maps.push(row); mask |= 1 << i; }
  }
  if (!(mask & ~256)) { res.users.delete(m); return; }
  if (u[71]) u[71] = 2;
  u[83] |= mask;
  samplers[8] = res.sampler;
  if (maps.length === 1 && !(mask & 17)) { res.users.delete(m); views[8] = maps[0][0][0]; return; }
  // Texture views distinguish live replacements and alternate mip chains
  // even when their URLs match. Do not hold retired source views alive.
  let key = String(mask);
  for (const row of maps) for (const [view, kind] of row) {
    if (!res.ids.has(view)) res.ids.set(view, ++res.seq);
    key += ":" + kind + "." + res.ids.get(view);
  }
  const atlas = wgpuBakeLobeStack(device, res, maps, key, overflow);
  res.users.set(m, atlas);
  views[8] = atlas.view;
}

function wgpuReleaseLobeStacks(gpu: any, materials?: any[]) {
  const res = gpu.lobes;
  if (!res || (materials && ++res.age < 120)) return;
  res.age = 0;
  const live = new Set();
  if (materials) for (const mat of materials) {
    const atlas = res.users.get(mat);
    if (atlas && (wgpuHasLobeMaps(mat) || mat.heightMap || mat.textureDescriptors?.height || (gpu.detailPackedLayout && mat.detail && (mat.specularIntensityMap || mat.textureDescriptors?.specularIntensity)))) live.add(atlas);
  }
  let removed = false;
  for (const [key, atlas] of res.atlases) {
    if (live.has(atlas)) continue;
    res.atlases.delete(key);
    atlas.texture.destroy();
    removed = true;
  }
  if (!materials) gpu.lobes = null;
  else if (removed) {
    gpu.owner.webGPUBundleCache?.invalidate();
    gpu.owner.uniformState.materialFrame.textureRevision++;
  }
}

// Cache the slot metadata outside the per-material submission loop.
const WGPU_SURFACE_SLOTS = [
  { prop: "texture", descriptor: "baseColor", role: "base-color", colorSpace: "srgb", index: 13 },
  { prop: "normalMap", descriptor: "normal", role: "normal", colorSpace: "linear", index: 14 },
  { prop: "roughnessMap", descriptor: "roughness", role: "roughness", colorSpace: "linear", index: 15 },
  { prop: "metalnessMap", descriptor: "metalness", role: "metalness", colorSpace: "linear", index: 16 },
  { prop: "emissiveMap", descriptor: "emissive", role: "emissive", colorSpace: "srgb", index: 17 },
  { prop: "occlusionMap", descriptor: "occlusion", role: "ambient-occlusion", colorSpace: "linear", index: 19 },
  { prop: "specularIntensityMap", descriptor: "specularIntensity", role: "specular-intensity", colorSpace: "linear", index: 41 },
  { prop: "specularColorMap", descriptor: "specularColor", role: "specular-color", colorSpace: "srgb", index: 51 },
  { prop: "thicknessMap", descriptor: "thickness", role: "data", colorSpace: "linear", index: 71 },
];

// Bit zero of word 19 still denotes an independent AO texture. Bit one
// selects packed ORM, 2..4 choose the height source and 8..23 hold depth.
function wgpuFinishRelief(u: Uint32Array, plan: any) {
  const packed = plan.packed && u[15] !== 0;
  const slot = plan.source === 6 ? 1 : plan.source;
  const index = plan.source > 1 && plan.source < 7 ? plan.maps[slot].index : 0;
  const ready = plan.source === 7 ? (u[83] & 128) !== 0 : index ? u[index] !== 0 : packed;
  if (index) u[index] = 0;
  if (packed) u[19] |= 2;
  if (plan.source && ready) u[19] |= (plan.source << 2) | (Math.round(plan.scale * 65535) << 8);
}

// Keep the fitted GGX table in the optional lighting chunk. Only devices
// drawing a rectangle allocate this buffer. Binding a 16-byte light slice
// until then selects the analytic fallback in the same pipeline.
function wgpuEnsureRectLTC(state: any, gpuRes: any, device: any): boolean {
  if (gpuRes.rectLTCBuffer) return true;
  const api = typeof window !== "undefined" && (window as any).__gosx_scene3d_hair_sss_wgpu_api;
  if (!api?.generateLTCLUTData) return false;
  const data = api.generateLTCLUTData(64);
  const texels = 64 * 64;
  if (data?.ltc1Half?.length !== texels * 4 || data?.ltc2Half?.length !== texels * 4) return false;
  const packed = new Uint16Array(texels * 8);
  for (let i = 0; i < texels; ++i) {
    for (let j = 0; j < 4; ++j) packed[i * 8 + j] = data.ltc1Half[i * 4 + j];
    packed[i * 8 + 4] = data.ltc2Half[i * 4];
    packed[i * 8 + 5] = data.ltc2Half[i * 4 + 1];
  }
  const buffer = device.createBuffer({ label: "gosx-rect-ltc", size: packed.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  try { device.queue.writeBuffer(buffer, 0, packed); }
  catch (err) { buffer.destroy(); throw err; }
  gpuRes.rectLTCBuffer = buffer;
  state._frameBindGroupCache = null;
  return true;
}

// Model requests belong to the renderer, including cancellation and the
// wake-up of a static scene on either success or failure.
async function wgpuLoadShaderModel(res: any, entry: any, url: string, role: string, install: any) {
  const host = globalThis as any, signal = entry.abort.signal;
  if (res.textureCache) res.textureCache._completeSize = -1;
  try {
    if (!host.__gosx_scene3d_neural_mll_api) await host.__gosx_scene3d_api?.ensureLazyChunkLoaded?.("neural-ml");
    if (signal.aborted) return;
    const bytes = await host.__gosx_scene3d_neural_mll_api.loadMLShaderBytes(url, signal);
    if (signal.aborted) return;
    install(host, bytes);
    res.owner?.webGPUBundleCache?.invalidate();
  } catch (err) {
    if (signal.aborted) return;
    entry.failed = true;
    if (typeof console !== "undefined") console.warn("Scene3D neural " + role + " unavailable", err);
  }
  if (!signal.aborted) res.textureCache?._gosxGeneration?.onResourceReady?.();
}

function wgpuReleaseNeuralSky(res: any) {
  const entry = res.neuralSky;
  if (!entry) return;
  res.neuralSky = null;
  entry.abort.abort();
  entry.lighting?.dispose();
  res.textureCache._completeSize = -1;
  res.owner?.webGPUBundleCache?.invalidate();
}

function wgpuSyncNeuralSky(state: any, res: any, device: any, env: any, encoder: any) {
  const sky = env.sky, url = !env.ibl && sky?.mode === "physical" && sky.neuralIBL;
  if (res.neuralSky && res.neuralSky.url !== url) {
    wgpuReleaseNeuralSky(res);
    state.radiance = state.irradiance = null;
  }
  if (!url) return false;
  let entry = res.neuralSky;
  if (!entry) {
    entry = res.neuralSky = { url, abort: new AbortController() };
    state.key = "";
    state.radiance = state.irradiance = state.brdfLUT = null;
    state.active = false;
    state.diagnostics = { requested: true, source: "neural-sky", active: false, state: "pending", reason: "", radianceMipLevels: 0 };
    entry.ready = wgpuLoadShaderModel(res, entry, url, "sky", (host: any, bytes: Uint8Array) => {
      entry.lighting = host.__gosx_scene3d_neural_ibl_api.createSkyLighting(device, bytes);
    });
  }
  if (entry.failed) {
    state.diagnostics.state = "failed";
    state.diagnostics.reason = "neural-sky-unavailable";
  } else if (entry.lighting) {
    const ground = env.groundColor ? sceneColorRGBA(env.groundColor, [0.22, 0.24, 0.2, 1]) : null;
    const lighting = entry.lighting.update(encoder, sky, ground);
    if (state.radiance !== lighting.radiance) Object.assign(state, lighting);
  }
  return true;
}

// Retire stale tables only after submitting the frame.
function wgpuNeuralBRDFBuffer(res: any, device: any, url: string): any {
  const tables: Map<string, any> = res.neuralTables ??= new Map();
  const cached = tables.get(url);
  if (cached) { cached.idle = 0; return cached.buffer; }
  const entry: any = { idle: 0, buffer: null, abort: new AbortController() };
  tables.set(url, entry);
  entry.ready = wgpuLoadShaderModel(res, entry, url, "BRDF", (host: any, bytes: Uint8Array) => {
    entry.buffer = host.__gosx_scene3d_neural_brdf_api.bakeMaterialTable(device, bytes);
  });
  return null;
}

function wgpuRetainBRDFTables(tables: Map<string, any>, materials: any[]) {
  for (const material of materials) {
    const active = material?.neuralBRDF && tables.get(material.neuralBRDF);
    if (active) active.idle = 0;
  }
}

function wgpuReleaseBRDFTables(res: any, dispose = false, materials?: any[]) {
  const tables = res.neuralTables;
  if (!tables?.size) return;
  let removed = false, checked = false;
  for (const [url, entry] of tables) {
    if (!dispose) {
      if (++entry.idle < 120) continue;
      // A cached group or a replayed render bundle can stay live for hours
      // without another call to createMaterialBindGroup. Check all scene
      // materials once when the first table would expire, never per draw.
      if (!checked && materials) {
        checked = true;
        wgpuRetainBRDFTables(tables, materials);
      }
      if (entry.idle === 0) continue;
    }
    entry.abort.abort();
    entry.buffer?.destroy();
    res.neuralTables.delete(url);
    removed = true;
  }
  if (!dispose && removed) {
    res.owner?.webGPUBundleCache?.invalidate();
    const frame = res.owner?.uniformState?.materialFrame;
    if (frame) frame.textureRevision++;
  }
  if (!res.neuralTables.size) res.neuralTables = null;
}
