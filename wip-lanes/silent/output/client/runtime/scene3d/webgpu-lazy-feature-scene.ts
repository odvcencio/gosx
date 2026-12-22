// Lazy features that draw: the studio light host, the mirrored scene and optics.
function wgpuLazyView(s: any, f: any): any { // Contract C3: camera and clock fields.
  const data = s?.uniformState?._frameUniformF, viewProjection = f.viewProj || s?.uniformState?.scratchSelenaViewProjection || null, planes: any = viewProjection && typeof extractFrustumPlanesJS === "function" ? extractFrustumPlanesJS(viewProjection, false) : null; return { time: f.time, deltaSeconds: f.deltaSeconds ?? f.dt ?? 0, viewProjection, cameraPosition: f.cameraPos || (data ? [data[32], data[33], data[34]] : null), frustumPlanes: planes ? Float32Array.from(planes.flat()) : null }; }
// The environment-map slots of the forward renderer, for the studio chunk. It
// lives here because this chunk's build shortens the renderer's property names;
// the methods and the view names that cross chunks are never shortened.
function wgpuLazyStudioHost(s: any): any {
  return s._gosxStudioHost ||= {
    bindStudioMaps(maps: any): boolean {
      const uniforms = s.uniformState, resources = uniforms?.iblResources, buffer = s.gpuRes?.envUniformBuffer;
      if (!resources || !buffer) return false;
      let records = s._gosxStudioRecords;
      if (records?.maps !== maps) {
        records = s._gosxStudioRecords = { maps,
          radiance: { view: maps.radianceView, cubeArrayView: maps.radianceArrayView, texture: maps.radianceTexture, width: maps.size, height: maps.size, levels: maps.mipLevels, layers: 1 },
          irradiance: { view: maps.irradianceView, cubeArrayView: maps.irradianceArrayView, texture: maps.irradianceTexture, width: maps.irradianceSize, height: maps.irradianceSize, levels: 1, layers: 1 } };
        s.webGPUBundleCache?.invalidate?.();
        // Environment probes read these as the global maps on the next frame,
        // so ask a still scene for that frame.
        uniforms.studioGlobal = records;
        s.gpuRes.textureCache?._gosxGeneration?.onResourceReady?.();
      }
      resources.key = "gosx-studio-ibl";
      resources.radiance = records.radiance;
      resources.irradiance = records.irradiance;
      resources.brdfLUT = null;
      resources.active = true;
      resources.diagnostics = { requested: true, source: "studio-ibl", active: true, state: "active", reason: "", radianceMipLevels: maps.mipLevels };
      // EnvUniforms.hasIBL = 2 selects the analytic BRDF fit; radianceMipLevels
      // follows it. The renderer uploaded these words before this pass.
      const words = uniforms._envUniformU;
      if (words) {
        words[14] = 2;
        words[15] = maps.mipLevels;
        s.device.queue.writeBuffer(buffer, 56, words.buffer, words.byteOffset + 56, 8);
      }
      return true;
    },
    clearStudioMaps(): void {
      const resources = s.uniformState?.iblResources;
      if (resources && resources.key === "gosx-studio-ibl") {
        resources.key = "";
        resources.radiance = resources.irradiance = resources.brdfLUT = null;
        resources.active = false;
        resources.diagnostics = { requested: false, active: false, state: "not-requested", reason: "", radianceMipLevels: 0 };
      }
      s._gosxStudioRecords = null;
      if (s.uniformState) s.uniformState.studioGlobal = null;
      s.webGPUBundleCache?.invalidate?.();
    },
  };
}
// What the planar reflector needs to draw the scene again from a mirrored
// camera, with the pipelines, lights and shadows of the main pass. It draws
// opaque meshes and instances; no simulation or compute pass runs again.
function wgpuLazyFeatureCtx(s: any, key: string, f: any, context: any): any {
  if (key === "studioIBL") context.environmentHost = wgpuLazyStudioHost(s);
  if (key === "planarReflector" && s.pipeState) context.mirrorScene = wgpuLazyMirrorScene(s, f);
  return context;
}
function wgpuLazyMirrorScene(s: any, f: any): any {
  const uniforms = s.uniformState, pipe = s.pipeState, bundle = f.bundle;
  if (!uniforms?._frameUniformF || !s.gpuRes || !s.drawState) return null;
  const draw = (pass: any, frameBuffer: any, mirrorID: string): void => {
    const slots = s.drawState.shadowSlots || [], view0 = slots[0]?.view || null, view1 = slots[1]?.view || null;
    const main = createFrameBindGroup(uniforms, s.gpuRes, s.device, view0, view1, s.shadowAtlasBinding);
    let cached = s._gosxMirrorGroups;
    if (!cached || cached.main !== main || cached.buffer !== frameBuffer || cached.leanWanted !== Boolean(pipe._lp)) {
      const cache = uniforms._frameBindGroupCache, views = [cache.view0, cache.view1];
      cached = s._gosxMirrorGroups = { main, buffer: frameBuffer, leanWanted: Boolean(pipe._lp),
        full: _createFrameBindGroupUncached(uniforms, s.gpuRes, s.device, views, frameBuffer),
        lean: pipe._lp && s.gpuRes._lfb ? _createFrameBindGroupUncached(uniforms, s.gpuRes, s.device, views, frameBuffer, s.gpuRes._lfb) : null };
    }
    const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
    const shown = (item: any) => item && String(item.id) !== mirrorID && scenePBRObjectRenderPass(item, materials[item.materialIndex] || null) === "opaque";
    const objects = sceneReflectOpaqueList((bundle.meshObjects || []).filter((o: any) => shown(o) && o.vertexCount > 0), materials);
    const instanced = sceneReflectOpaqueList((bundle.instancedMeshes || []).filter(shown), materials);
    const saved = [uniforms._ffg, uniforms._lfg, s.drawState.instancedCullSystems, s.drawState.gpuDrivenHosts];
    uniforms._ffg = cached.full;
    uniforms._lfg = cached.lean;
    // The cull results belong to the main camera, so the mirror draws every instance.
    s.drawState.instancedCullSystems = new Map();
    s.drawState.gpuDrivenHosts = new Map([["host", SCENE_GPU_DRIVEN_INERT_HOST]]);
    try {
      if (objects.length) drawPBRObjects(s.drawState, s.device, pass, objects, bundle, materials, cached.full, "opaque", true, f.pbrBuffers, null);
      if (instanced.length) {
        pass.setBindGroup(0, cached.full);
        drawInstancedMeshes(s.drawState, s.device, pass, instanced, materials, "opaque", true);
      }
    } finally {
      [uniforms._ffg, uniforms._lfg, s.drawState.instancedCullSystems, s.drawState.gpuDrivenHosts] = saved;
    }
  };
  return { frameData: uniforms._frameUniformF, format: pipe.targetFormat, samples: pipe.activeSampleCount || 1, specular: Boolean(pipe.selectiveBloom), draw };
}
function wgpuLazyOpticsPipeline(s: any, api: any, config: any, format: string): any {
  const mapper = config.mapper === "pbr-neutral" ? "pbr-neutral" : "agx";
  const gamut = config.gamut === "srgb" ? "srgb" : "display-p3";
  const key = mapper + ":" + gamut + ":" + format;
  if (s._gosxOpticsTonemapPipeline?.key === key) return s._gosxOpticsTonemapPipeline;
  try { s._gosxOpticsTonemapPipeline?.uniforms?.destroy?.(); } catch (_error) {}
  const device = s.device;
  const fragment = device.createShaderModule({ label: "gosx-optics-tonemap", code: api.createOpticsTonemapWGSL({ mapper, gamut }) });
  const vertex = device.createShaderModule({ label: "gosx-optics-fullscreen", code: "struct VertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f }; @vertex fn vertexMain(@builtin(vertex_index) i: u32) -> VertexOut { var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); var uv = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0)); var out: VertexOut; out.position = vec4f(p[i], 0.0, 1.0); out.uv = uv[i]; return out; }" });
  const pipeline = device.createRenderPipeline({ layout: "auto", vertex: { module: vertex, entryPoint: "vertexMain" },
    fragment: { module: fragment, entryPoint: "fragmentMain", targets: [{ format }] }, primitive: { topology: "triangle-list" } });
  const result = { key, pipeline, sampler: device.createSampler({ magFilter: "linear", minFilter: "linear" }),
    uniforms: device.createBuffer({ size: 48, usage: 64 | 8 }) };
  s._gosxOpticsTonemapPipeline = result;
  return result;
}
function wgpuLazyOpticsTonemap(s: any, encoder: any, f: any, sourceView: any, outputView: any): any {
  const env = f?.bundle?.environment;
  const setting = env?.optics;
  const toneMapping = env?.toneMapping;
  if (!wgpuLazyFlag(setting) && toneMapping !== "agx" && toneMapping !== "pbr-neutral") return null;
  const api = wgpuLazyGlobal("optics_tonemap_api");
  const config = Object.assign({}, setting && typeof setting === "object" ? setting : {}, {
    mapper: toneMapping === "pbr-neutral" ? "pbr-neutral" : toneMapping === "agx" ? "agx" : setting?.mapper,
  });
  const context = wgpuLazyCtx(s, encoder, env, f, sourceView, { config, sourceView, outputView });
  if (typeof api?.renderOpticsTonemapFrame === "function") {
    try { const result = api.renderOpticsTonemapFrame(context); return result?.outputView || result?.colorView || result || null; } catch (_error) { return null; }
  }
  if (!api?.createOpticsTonemapWGSL || !api?.opticsTonemapParams || !sourceView || !outputView || sourceView === outputView || !encoder?.beginRenderPass) return null;
  try {
    const format = f.opticsTargetFormat || f.canvasFormat || f.targetFormat;
    const cached = wgpuLazyOpticsPipeline(s, api, config, format);
    const params = api.opticsTonemapParams(config);
    s.device.queue.writeBuffer(cached.uniforms, 0, params);
    let group = cached.sourceView === sourceView ? cached.bindGroup : null;
    if (!group) {
      group = s.device.createBindGroup({ layout: cached.pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: sourceView }, { binding: 1, resource: cached.sampler }, { binding: 2, resource: { buffer: cached.uniforms } },
      ] });
      cached.sourceView = sourceView; cached.bindGroup = group;
    }
    const pass = encoder.beginRenderPass({ label: "gosx-optics-tonemap", colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(cached.pipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end();
    return outputView;
  } catch (_error) { return null; }
}
function wgpuLazyCurveName(value: any): string {
  return String(value || "").toLowerCase().replace("_", "-");
}
// Optics takes over a tone-mapping step when it is enabled, or when the step
// asks for one of its curves. An authored ACES or Filmic step keeps its own.
function wgpuLazyOpticsTakes(env: any, effect: any): boolean {
  const mode = effect?.agx ? "agx" : wgpuLazyCurveName(effect?.mode);
  return wgpuLazyFlag(env?.optics) || mode === "agx" || mode === "pbr-neutral";
}
function wgpuLazyOpticsWanted(env: any): boolean {
  const name = wgpuLazyCurveName(env?.toneMapping);
  return wgpuLazyFlag(env?.optics) || name === "agx" || name === "pbr-neutral";
}
// The main pass's clear colour while Optics tone maps the frame: the flat
// background in linear light with alpha 0, so that Optics can show it as
// authored and keep a transparent canvas transparent. Null leaves the clear
// colour to the renderer.
function wgpuLazyOpticsClear(s: any, bundle: any, effects: any[]): number[] | null {
  s._gosxOpticsBackground = null;
  const env = bundle?.environment, effect = effects.find((e: any) => e?.kind === "toneMapping" || (e?.kind === "atmosphere" && e.agx));
  if (!effect || !wgpuLazyOpticsWanted(env) || !wgpuLazyOpticsTakes(env, effect) || !wgpuLazyGlobal("optics_tonemap_api")?.renderOpticsTonemapFrame) return null;
  const linear = sceneRenderBackground(bundle.background, null).map((v: number, i: number) =>
    i === 3 ? v : v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  s._gosxOpticsBackground = linear;
  return [linear[0]!, linear[1]!, linear[2]!, 0];
}
// The tone-mapping step of the post chain when Optics is on, so the scene is
// tone mapped exactly once. Null keeps the renderer's own tone mapping.
function wgpuLazyOpticsStep(s: any, env: any): any {
  const setting = env?.optics, toneMapping = wgpuLazyCurveName(env?.toneMapping);
  const api = wgpuLazyGlobal("optics_tonemap_api");
  if (!wgpuLazyOpticsWanted(env)) {
    if (s?._gosxOpticsBridgeState) api?.disposeOpticsTonemap?.(s);
    return null;
  }
  if (!api?.renderOpticsTonemapFrame) return null;
  const options = setting && typeof setting === "object" ? setting : {};
  return (encoder: any, sourceView: any, outputView: any, format: string, effect: any): boolean => wgpuLazyOpticsTakes(env, effect) && Boolean(api.renderOpticsTonemapFrame({
    owner: s, device: s.device, encoder, sourceView, outputView, format,
    config: Object.assign({ gamut: s.activePresentation?.colorSpace === "display-p3" ? "display-p3" : "srgb", exposure: effect?.exposure }, options, {
      mapper: wgpuLazyCurveName(options.mapper || options.toneMapping || (effect?.agx ? "agx" : wgpuLazyFlag(setting) ? toneMapping : effect?.mode) || "agx"),
      encode: true, background: s._gosxOpticsBackground,
      edrHeadroom: s.activePresentation?.toneMappingMode === "extended" ? options.edrHeadroom || 4 : 1,
    }),
  }));
}
