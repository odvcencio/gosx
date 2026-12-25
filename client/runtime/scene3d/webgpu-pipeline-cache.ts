  // Finds or creates the WebGPU pipeline that a draw needs.
  function ensureElioSkinPipeline(pipeState: any, meshState: any, device: any) {
    if (meshState.elioSkinPipeline) return;
    pipeState.elioSkinShaderModule = device.createShaderModule({ label: "elio-skin-lbs", code: SCENE_ELIO_SKIN_LBS_SOURCE });
    meshState.elioSkinPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-elio-skin-lbs",
      layout: pipeState.elioSkinPipelineLayout,
      compute: { module: pipeState.elioSkinShaderModule, entryPoint: "skin" },
    });
  }

  function ensureComputedMorphPipeline(pipeState: any, meshState: any, device: any) {
    if (meshState.computedMorphPipeline) return;
    pipeState.computedMorphShaderModule = device.createShaderModule({ label: "computed-morph", code: SCENE_COMPUTED_MORPH_SOURCE });
    meshState.computedMorphPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-computed-morph",
      layout: pipeState.computedMorphPipelineLayout,
      compute: { module: pipeState.computedMorphShaderModule, entryPoint: "morphPose" },
    });
  }

  function getShadowPipeline(pipeState: any, device: any, reflected?: any) {
    if (reflected) {
      if (!pipeState.shadowReflectedPipeline) pipeState.shadowReflectedPipeline = wgpuCreateShadowPipeline(device, pipeState.shadowBindGroupLayout, pipeState.shadowVertexModule, "cw");
      return pipeState.shadowReflectedPipeline;
    }
    if (!pipeState.shadowPipeline) pipeState.shadowPipeline = wgpuCreateShadowPipeline(device, pipeState.shadowBindGroupLayout, pipeState.shadowVertexModule, "ccw");
    return pipeState.shadowPipeline;
  }

  function getShadowInstancedPipeline(pipeState: any, device: any) {
    if (pipeState.shadowInstancedPipeline) return pipeState.shadowInstancedPipeline;
    pipeState.shadowInstancedPipeline = wgpuCreateShadowInstancedPipeline(device, pipeState.shadowBindGroupLayout, pipeState.shadowInstancedVertexModule, pipeState.shadowFragmentModule);
    return pipeState.shadowInstancedPipeline;
  }

  function getShadowAlphaCutoutPipeline(pipeState: any, device: any, reflected?: any, instanced?: any) {
    var key = instanced ? "shadowAlphaCutoutInstanced" : reflected ? "shadowAlphaCutoutCW" : "shadowAlphaCutoutCCW";
    if (pipeState[key]) return pipeState[key];
    if (!pipeState.shadowAlphaCutoutLayout) {
      pipeState.shadowAlphaCutoutLayout = device.createBindGroupLayout({
        label: "gosx-shadow-alpha-cutout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        ],
      });
    }
    if (!pipeState.shadowAlphaCutoutVertMod) {
      pipeState.shadowAlphaCutoutVertMod = device.createShaderModule({ label: "shadow-alpha-vert", code: WGSL_SHADOW_ALPHA_CUTOUT_VERTEX });
      pipeState.shadowAlphaCutoutFragMod = device.createShaderModule({ label: "shadow-alpha-frag", code: WGSL_SHADOW_ALPHA_CUTOUT_FRAGMENT });
    }
    pipeState[key] = wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-shadow-alpha-cutout-" + (reflected ? "cw" : "ccw"),
      layout: device.createPipelineLayout({ bindGroupLayouts: [pipeState.shadowBindGroupLayout, pipeState.shadowAlphaCutoutLayout] }),
      vertex: {
        module: pipeState.shadowAlphaCutoutVertMod,
        entryPoint: instanced ? "vertexInstanced" : "vertexMain",
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
          { arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: "float32x2" }] },
        ].concat(instanced ? [{ arrayStride: 64, stepMode: "instance", attributes: [0, 1, 2, 3].map(function(c) { return { shaderLocation: 4 + c, offset: c * 16, format: "float32x4" }; }) } as any] : []),
      },
      fragment: { module: pipeState.shadowAlphaCutoutFragMod, entryPoint: "fragmentMain", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none", frontFace: reflected ? "cw" : "ccw" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
    });
    return pipeState[key];
  }

  function wgpuDisposeShadowAlphaCutoutCache(gpuRes: any) {
    if (!gpuRes || !gpuRes.shadowAlphaCutoutEntries) return;
    for (const e of gpuRes.shadowAlphaCutoutEntries) destroyRendererGPUResource(e.buf);
    gpuRes.shadowAlphaCutoutEntries.clear();
    gpuRes.shadowAlphaCutoutPruneIter = null;
    gpuRes.shadowAlphaCutoutCache = new WeakMap();
    gpuRes.shadowAlphaCutoutData = null;
  }

  function wgpuShadowAlphaCutoutBindGroup(drawState: any, device: any, mat: any, cutoff: number) {
    var gpuRes = drawState.gpuRes;
    if (!gpuRes || !drawState.pipeState.shadowAlphaCutoutLayout) return null;
    var descriptor = mat && mat.textureDescriptors && mat.textureDescriptors.baseColor;
    var url = descriptor && typeof descriptor.uri === "string" && descriptor.uri.trim() ? descriptor.uri.trim() : (mat && mat.texture);
    var record = url ? wgpuLoadTexture(device, url, gpuRes.textureCache, descriptor, "base-color", "srgb") : null;
    var texView = record && record.loaded && record.view ? record.view : gpuRes.placeholderView;
    var samp = wgpuMaterialSampler(device, gpuRes.linearSampler, descriptor, "base-color", gpuRes.owner);
    var rawOpacity = sceneNumber(mat && mat.opacity, 1);
    var opacity = Math.max(0, Math.min(1, rawOpacity));
    var doubleSided = Boolean(mat && mat.doubleSided);
    var owner = mat && (typeof mat === "object" || typeof mat === "function") ? mat : gpuRes.defaultMaterialOwner;
    if (!gpuRes.shadowAlphaCutoutCache) gpuRes.shadowAlphaCutoutCache = new WeakMap();
    if (!gpuRes.shadowAlphaCutoutEntries) gpuRes.shadowAlphaCutoutEntries = new Set();
    if (!gpuRes.shadowAlphaCutoutData) gpuRes.shadowAlphaCutoutData = new Float32Array(4);
    var byDevice = gpuRes.shadowAlphaCutoutCache.get(owner);
    if (!byDevice) { byDevice = new Map(); gpuRes.shadowAlphaCutoutCache.set(owner, byDevice); }
    var entry = byDevice.get(device);
    if (!entry) {
      if (!gpuRes.shadowAlphaCutoutPruneIter) gpuRes.shadowAlphaCutoutPruneIter = gpuRes.shadowAlphaCutoutEntries.values();
      for (var pruned = 0; pruned < 4; pruned++) {
        var next = gpuRes.shadowAlphaCutoutPruneIter.next();
        if (next.done) { gpuRes.shadowAlphaCutoutPruneIter = null; break; }
        if (!next.value.matRef.deref()) { destroyRendererGPUResource(next.value.buf); gpuRes.shadowAlphaCutoutEntries.delete(next.value); }
      }
      entry = { buf: device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), device, matRef: new WeakRef(owner), cutoff: undefined, opacity: undefined, doubleSided: undefined, layout: null, texView: null, samp: null, bg: null };
      byDevice.set(device, entry); gpuRes.shadowAlphaCutoutEntries.add(entry);
    }
    if (entry.cutoff !== cutoff || entry.opacity !== rawOpacity || entry.doubleSided !== doubleSided) {
      var data = gpuRes.shadowAlphaCutoutData; data[0] = cutoff; data[1] = opacity; data[2] = doubleSided ? 1 : 0; data[3] = 0;
      device.queue.writeBuffer(entry.buf, 0, data);
      entry.cutoff = cutoff; entry.opacity = rawOpacity; entry.doubleSided = doubleSided;
    }
    var layout = drawState.pipeState.shadowAlphaCutoutLayout;
    if (entry.bg && entry.layout === layout && entry.texView === texView && entry.samp === samp) return entry.bg;
    var bg = device.createBindGroup({ layout, entries: [{ binding: 0, resource: texView }, { binding: 1, resource: samp }, { binding: 2, resource: { buffer: entry.buf } }] });
    entry.layout = layout; entry.texView = texView; entry.samp = samp; entry.bg = bg;
    return bg;
  }
  function pbrFragment(pipeState: any, device: any, detail: boolean, lean: boolean = false) {
    if (detail) return pipeState.detailResources.fragment;
    if (pipeState._nrP) return pipeState._nrM;
    const unsh = (key: string, label: string, src: string) => pipeState[key] || (pipeState[key] = device.createShaderModule({ label, code: wgpuUnshadowedPBRFragment(src) }));
    if (lean) return pipeState.pbrShadowsActive ? pipeState._lpM : unsh("_lpu", "pbr-frag-lean-unshadowed", pipeState._lpS || WGSL_PBR_FRAGMENT);
    return pipeState.pbrShadowsActive ? pipeState.pbrFragmentModule : unsh("pbrUnshadowedFragmentModule", "pbr-frag-unshadowed", WGSL_PBR_FRAGMENT);
  }

  function pbrKeyPrefix(pipeState: any, detail: boolean, lean: boolean = false) {
    if (pipeState._nrP) return (pipeState._sssP ? "nr-sss|" : "nr|") + (pipeState._albP ? "alb|" : "") + (lean && !detail ? "lean|" : "");
    return (lean && !detail ? "lean|" : "") + (pipeState.wboitActive ? "wboit|" + (pipeState.wboitWeightPower ?? 3) + ":" + (pipeState.wboitDepthScale ?? 1) + "|" : "") + (pipeState.selectiveBloom ? "specular|" : "") + (detail || pipeState.pbrShadowsActive ? "" : "unshadowed|");
  }

  function wgpuActivePBRTarget(pipeState: any, doubleSided: boolean): any {
    if (pipeState._nrP) return { format: "rgba16float", normalRoughness: true, sssMask: pipeState._sssP, diffuseAlbedo: pipeState._albP, doubleSided: doubleSided, pbrShader: true };
    if (pipeState.wboitActive && Array.isArray(pipeState.wboitTargets) && pipeState.wboitTargets.length === 2) return { wboit: true, targets: pipeState.wboitTargets, doubleSided: doubleSided, wboitParams: { weightPower: pipeState.wboitWeightPower ?? 3, depthScale: pipeState.wboitDepthScale ?? 1 } };
    return wgpuPBRTarget(sceneWebGPUColorTarget(pipeState.targetFormat, pipeState.selectiveBloom), doubleSided);
  }

  function pbrVariant(pipeState: any, gpuRes: any, device: any, material: any, instanced = false) { return sceneWebGPUMaterialVariant(pipeState, gpuRes, device, material, instanced); }
  function wgpuObjectIsDoubleSided(obj: any, mat: any): boolean { return Boolean((obj && (obj.doubleSided || obj.kind === "sprite")) || (mat && (mat.doubleSided || mat.kind === "sprite"))); }

  function wgpuPBRUsesLean(pipeState: any, variant: any): boolean {
    return !variant && Boolean(pipeState._lp && pipeState._lpL);
  }

  function getPBRPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any, frontFace: any, detail: any = false, uv1: any = "", doubleSided: boolean = false) {
    var reflected = frontFace === "cw", variant = detail === true ? pipeState.detailResources : detail || null, kind = sceneWebGPUPipelineKind(reflected, "pbr");
    var lean = wgpuPBRUsesLean(pipeState, variant), layout = variant ? variant.pipelineLayout : (lean ? pipeState._lpL : pipeState.pbrPipelineLayout);
    var baseKey = wgpuPipelineKey((detail === true ? sceneDetailVariantKey(kind, true) : variant ? variant.key + ":" + kind : kind) + (uv1 ? ":uv1" + uv1 : "") + (doubleSided ? ":ds" : ""), blendMode, depthWrite, pipeState.targetFormat, "depth24plus", pipeState.activeSampleCount);
    var samples = pipeState.wboitActive || pipeState._nrP ? 1 : pipeState.activeSampleCount;
    var key = pbrKeyPrefix(pipeState, !!variant, lean) + baseKey;
    if (pipeState.pipelineCache[key]) return pipeState.pipelineCache[key];
    var uv1Modules = uv1 ? window.__gosx_scene3d_asset_ext.uv1.gpuModules(device, WGSL_PBR_VERTEX, lean ? (pipeState._lpS || WGSL_PBR_FRAGMENT) : WGSL_PBR_FRAGMENT, uv1, pipeState._owner) : null;
    var target = wgpuActivePBRTarget(pipeState, doubleSided); target.variant = variant;
    var pipeline = wgpuCreatePBRPipeline(device, layout, (variant && variant.vertex) || (uv1Modules ? uv1Modules.vertex : pipeState.pbrVertexModule), variant ? variant.fragment : uv1Modules ? uv1Modules.fragment : pbrFragment(pipeState, device, false, lean), blendMode, pipeState.wboitActive ? false : depthWrite, target, reflected ? -samples : samples);
    pipeState.pipelineCache[key] = pipeline;
    return pipeline;
  }

  // Solid unlit draws keep the material layout and only fetch positions and transforms.
  function wgpuSolidInstance(p: any, mesh: any, m: any, variant: any, blend: string, depth: any, ds: boolean) {
    return !variant && !ds && blend === "opaque" && depth === true && !p._nrP && !p.wboitActive && !p.selectiveBloom &&
      (m?.unlit === true || m?.kind === "flat" || m?.materialKind === "flat") && !m.wind && !mesh.wind &&
      !m.texture && !m.albedoMap && !m.emissiveMap && !m.emissive && !mesh.colors?.length &&
      !mesh._instanceStreamColorStorage && (m.opacity == null || m.opacity === 1) && (m.alphaCutoff == null || m.alphaCutoff < 0);
  }
  function wgpuSolidInstancePipeline(p: any, device: any, lean: boolean, compacted = false) {
    const name = (lean ? "unlit-instanced-lean" : "unlit-instanced") + (compacted ? "-cull" : "");
    return wgpuCachedPipe(p, name, "opaque", true, () => {
      const code = [WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT, WGSL_ENCODE_SRGB, `
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@vertex fn vertexMain(@location(0) pos: vec3f, @location(4) a: vec4f, @location(5) b: vec4f,
  @location(6) c: vec4f, @location(7) d: vec4f) -> @builtin(position) vec4f {
  return frame.projMatrix * frame.viewMatrix * (mat4x4f(a,b,c,d) * vec4f(pos,1.0));
}
@fragment fn fragmentMain() -> @location(0) vec4f {
  var color = material.albedo;
  if (frame.toneMap != 4u && frame.toneMap != 3u) { color = gosxEncodeSRGB(color); }
  return vec4f(color,1.0);
}`].join("\n");
      const mod = wgpuAuthoredShaderModules(device, "gosx-unlit-instanced-", code, code).v;
      return wgpuRenderPipe(device, "gosx-" + name, lean ? p._lpL : p.pbrPipelineLayout,
        wgpuVertexStage(mod, compacted ? [WGPU_SHADOW_VERTEX_LAYOUT[0], { arrayStride: 80, stepMode: "instance", attributes: _wgpuMat4Attrs }] : WGPU_SHADOW_INSTANCED_VERTEX_LAYOUT),
        wgpuSimpleFragment(mod, p.targetFormat, "opaque"),
        { topology: "triangle-list", cullMode: "back", frontFace: "ccw" }, true, p.activeSampleCount);
    });
  }
  function getInstancedPBRShared(pipeState: any, device: any, blendMode: any, depthWrite: any, detail: any, doubleSided: boolean, isCull: boolean) {
    var lean = wgpuPBRUsesLean(pipeState, detail);
    var parts = wgpuInstancedPipelineParts(detail, lean ? pipeState._lpL : pipeState.pbrPipelineLayout, pipeState.detailResources, (d: any) => pbrFragment(pipeState, device, d, lean), isCull ? "pbr-instanced-cull" : undefined);
    var effectiveSamples = pipeState.wboitActive || pipeState._nrP ? 1 : pipeState.activeSampleCount;
    var effectiveDepthWrite = pipeState.wboitActive ? false : depthWrite;
    var key = pbrKeyPrefix(pipeState, !!detail, lean) + wgpuPipelineKey(parts.name + (doubleSided ? ":ds" : ""), blendMode, effectiveDepthWrite, pipeState._nrP ? "rgba16float" : pipeState.targetFormat, "depth24plus", effectiveSamples);
    if (pipeState.pipelineCache[key]) return pipeState.pipelineCache[key];
    var target = wgpuActivePBRTarget(pipeState, doubleSided);
    target.instance = isCull ? "instanced-cull" : "instanced"; target.variant = detail;
    return (pipeState.pipelineCache[key] = wgpuCreatePBRPipeline(device, parts.layout, parts.vertex || (isCull ? pipeState.pbrInstancedCullVertexModule : pipeState.pbrInstancedVertexModule), parts.fragment, blendMode, effectiveDepthWrite, target, effectiveSamples));
  }
  function getPBRInstancedPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any, detail: any = false, doubleSided: boolean = false) {
    return getInstancedPBRShared(pipeState, device, blendMode, depthWrite, detail, doubleSided, false);
  }
  function getPBRInstancedCullPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any, detail: any = false, doubleSided: boolean = false) {
    return getInstancedPBRShared(pipeState, device, blendMode, depthWrite, detail, doubleSided, true);
  }

  function wgpuCachedPipe(pipeState: any, name: string, blend: any, dw: any, build: () => any) {
    var key = wgpuPipelineKey(name, blend, dw, pipeState.targetFormat, "depth24plus", pipeState.activeSampleCount);
    return pipeState.pipelineCache[key] || (pipeState.pipelineCache[key] = build());
  }
  function getSceneColorPipeline(pipeState: any, gpuRes: any, device: any, space: any, topology: any, blendMode: any, depthWrite: any) {
    var ns = space === "clip" ? "clip" : "world", nt = topology === "triangle-list" ? "triangle-list" : "line-list";
    return wgpuCachedPipe(pipeState, "scene-color-" + ns + "-" + nt, blendMode, depthWrite, () => wgpuCreateSceneColorPipeline(device, device.createPipelineLayout({ bindGroupLayouts: [gpuRes.frameBindGroupLayout] }), ns === "clip" ? pipeState.sceneClipColorVertexModule : pipeState.sceneWorldColorVertexModule, pipeState.sceneColorFragmentModule, nt, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }
  function getSurfacePipeline(pipeState: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, "surface", blendMode, depthWrite, () => wgpuCreateSurfacePipeline(device, pipeState.pbrPipelineLayout, pipeState.surfaceVertexModule, pipeState.surfaceFragmentModule, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }
  function getThickLinePipeline(pipeState: any, gpuRes: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, "thick-line", blendMode, depthWrite, () => wgpuCreateThickLinePipeline(device, device.createPipelineLayout({ bindGroupLayouts: [gpuRes.frameBindGroupLayout] }), pipeState.thickLineVertexModule, pipeState.thickLineFragmentModule, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }
  // Get or create a points pipeline for the given blend mode.
  function getPointsPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, pipeState.selectiveBloom ? "points-specular" : "points", blendMode, depthWrite, () => wgpuCreatePointsPipeline(device, pipeState.pointsPipelineLayout, pipeState.pointsVertexModule, pipeState.pointsFragmentModule, blendMode, depthWrite, wgpuParticleTargets(pipeState, blendMode), pipeState.activeSampleCount));
  }
  function getPointsVertexPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, "points-vertex", blendMode, depthWrite, () => wgpuCreatePointsVertexPipeline(device, pipeState.pointsVertexPipelineLayout, pipeState.pointsInstancedVertexModule, pipeState.pointsFragmentModule, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }

  function getObjectSelenaPipeline(getSelenaPipeline: any, object: any, material: any, blend: string, depth: boolean) {
    if (!sceneWebGPUIsSelenaMaterial(material)) return null;
    var options = sceneWebGPUSelenaPipelineOptions(object, sceneWebGPUObjectReflected(object));
    return getSelenaPipeline(material, blend, depth, options);
  }
