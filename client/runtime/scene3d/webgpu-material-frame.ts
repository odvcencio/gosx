  // Per-frame material state and the normal prepass of the WebGPU renderer.
  // Exact material signatures also catch mutable callers without revisions.
  var materialCacheFields = "kind materialKind color roughness metalness emissive opacity clearcoat clearcoatRoughness clearcoatNormalScale sheen sheenColor sheenRoughness transmission diffuseTransmission diffuseTransmissionColor diffuseTransmissionMap diffuseTransmissionColorMap dispersion iridescence iridescenceIOR iridescenceThicknessMin iridescenceThicknessMax anisotropy anisotropyRotation unlit normalUVScale ior alphaCutoff specularIntensity specularColor normalScale occlusionStrength emissiveColor rimPower rimStrength rimColor specularAA thickness attenuationDistance attenuationColor texture normalMap roughnessMap metalnessMap emissiveMap occlusionMap ormMap heightMap parallaxScale neuralBRDF specularIntensityMap specularColorMap thicknessMap clearcoatRoughnessMap clearcoatNormalMap sheenColorMap sheenRoughnessMap iridescenceThicknessMap anisotropyMap transmissionMap textureDescriptors blendMode renderPass revision version".split(" ");
  // Reuse the serialized signature while the snapshot still matches every field.
  var webGPUSignatureReads = new WeakMap();
  function webGPUMaterialSignature(material: any): string {
    var counters = window.__gosx_scene3d_counters;
    var mat = material || {}, last = material && typeof material === "object" ? webGPUSignatureReads.get(material) : undefined;
    var values = last ? null : new Array(materialCacheFields.length), same = Boolean(last);
    for (var i = 0; i < materialCacheFields.length; i++) {
      var value = mat[materialCacheFields[i]];
      if (value && typeof value === "object") value = Array.isArray(value) && value.length <= 8 && !value.some((v: any) => v && typeof v === "object") ? value.join(",") : JSON.stringify(value);
      if (same && !Object.is(value, last.values[i])) { same = false; values = last.values.slice(0, i); }
      if (values) values[i] = value;
    }
    if (same) return last.signature;
    if (counters) counters.materialSignatures = (counters.materialSignatures || 0) + 1;
    var signature = JSON.stringify(materialCacheFields.map(key => mat[key]));
    if (material && typeof material === "object") webGPUSignatureReads.set(material, { values: values || [], signature: signature });
    return signature;
  }
  function webGPUPrepareMaterialFrame(materialFrame: any, device: any, bundle: any, epoch: number, createBuffer: any, buffers: Set<any>, staticMeshes?: any) {
    materialFrame.epoch = epoch;
    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    var alignment = Math.max(16, sceneNumber(device.limits && device.limits.minUniformBufferOffsetAlignment, 256));
    materialFrame.stride = Math.ceil(SCENE_WEBGPU_CUTAWAY_SLOT_BYTES / alignment) * alignment;
    var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
    // The revision owns transforms and slot order. Material properties and
    // asynchronously resolved textures remain independent inputs.
    if (staticMeshes && staticMeshes === materialFrame.staticMeshes && materialFrame.buffer &&
        materials.length === materialFrame.signatures.length && !materials.includes(undefined) && !materials.includes(null)) {
      webGPUMaterialFrameRefreshSignatures(materialFrame, materials, false);
      return;
    }
    materialFrame.staticMeshes = null;
    var scan = webGPUMaterialFrameObjectScan(objects, materials);
    var resized = webGPUMaterialFrameEnsureBuffer(materialFrame, device, createBuffer, buffers, scan.required);
    var slotIndex = 0;
    var cutState = materialFrame.cutState && materialFrame.cutState.length >= materialFrame.capacity
      ? materialFrame.cutState
      : (materialFrame.cutState = new Uint8Array(materialFrame.capacity));
    var dirtySlots = materialFrame.dirtySlots || (materialFrame.dirtySlots = []);
    var dirtyBytes = materialFrame.dirtyBytes || (materialFrame.dirtyBytes = []);
    var dirtyCount = 0;
    for (var i = 0; i < objects.length; i++) {
      var object = objects[i];
      if (!webGPUCutawayHasSlot(object)) continue;
      var matrix = object.retainedGeometry ? webGPUObjectModelMatrix(object) : null;
      var offset = ++slotIndex * materialFrame.stride;
      var slotKey = webGPUCutawayKey(object, matrix);
      if (slotKey) materialFrame.offsets.set(slotKey, offset);
      var changed = webGPUMaterialFrameWriteMatrix(materialFrame, matrix, offset, resized);
      var cutChanged = webGPUMaterialFrameWriteCutaway(materialFrame, object, offset, slotIndex, cutState);
      if (changed || cutChanged) { dirtySlots[dirtyCount] = slotIndex; dirtyBytes[dirtyCount++] = cutChanged || resized ? SCENE_WEBGPU_CUTAWAY_SLOT_BYTES : 64; }
    }
    wgpuWriteDirtyRuns(device, materialFrame.buffer, materialFrame.data, materialFrame.stride, dirtySlots, dirtyBytes, dirtyCount, true);
    webGPUMaterialFrameRefreshSignatures(materialFrame, materials, scan.missingMaterial);
    if (staticMeshes && !scan.missingMaterial) materialFrame.staticMeshes = staticMeshes;
  }
  function webGPUMaterialFrameObjectScan(objects: any, materials: any): any {
    var required = 1, missingMaterial = false;
    for (var oi = 0; oi < objects.length; oi++) {
      if (webGPUCutawayHasSlot(objects[oi])) required++;
      if (objects[oi] && !materials[objects[oi].materialIndex]) missingMaterial = true;
    }
    return { required: required, missingMaterial: missingMaterial };
  }
  function webGPUMaterialFrameEnsureBuffer(materialFrame: any, device: any, createBuffer: any, buffers: Set<any>, required: number): boolean {
    var resized = !materialFrame.buffer || required > materialFrame.capacity;
    if (!resized) return false;
    var capacity = Math.max(1, materialFrame.capacity);
    while (capacity < required) capacity *= 2;
    if (materialFrame.buffer) {
      buffers.delete(materialFrame.buffer);
      destroyRendererGPUResource(materialFrame.buffer);
    }
    materialFrame.capacity = capacity;
    materialFrame.buffer = createBuffer(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      capacity * materialFrame.stride);
    materialFrame.data = new Float32Array(capacity * materialFrame.stride / 4);
    materialFrame.words = new Uint32Array(materialFrame.data.buffer);
    materialFrame.cutState = new Uint8Array(capacity);
    for (var mi = 0; mi < 16; mi++) materialFrame.data[mi] = mi % 5 === 0 ? 1 : 0;
    device.queue.writeBuffer(materialFrame.buffer, 0, materialFrame.data.subarray(0, 16));
    return true;
  }
  function webGPUMaterialFrameWriteMatrix(materialFrame: any, matrix: any, offset: number, resized: boolean): boolean {
    var changed = resized;
    // Object.is distinguishes -0 from 0; re-reading catches in-place
    // edits to a retained Float32Array matrix.
    var column = 0;
    if (!resized && matrix instanceof Float32Array) {
      for (; column < 16; column++) {
        var value = matrix[column];
        if (!Number.isFinite(value) || !Object.is(value, materialFrame.data[offset / 4 + column])) break;
      }
    }
    for (; column < 16; column++) {
      var index = offset / 4 + column, before = materialFrame.words[index];
      materialFrame.data[index] = matrix
        ? webGPUFiniteOr(matrix[column], column % 5 === 0 ? 1 : 0) : (column % 5 === 0 ? 1 : 0);
      // Compare stored float32 bits, including the rounding of wire numbers.
      if (materialFrame.words[index] !== before) changed = true;
    }
    return changed;
  }
  function webGPUMaterialFrameWriteCutaway(materialFrame: any, object: any, offset: number, slotIndex: number, cutState: any): boolean {
    var cutChanged = false;
    // Physical slots are reused between objects, so a previously cut slot
    // must be cleared when its new object is uncut. An uncut slot with no
    // previous cut is already zero in the buffer and needs no cutaway write;
    // a changed matrix still uploads via `changed` below.
    if (object.cut || cutState[slotIndex]) {
      cutChanged = webGPUCutawayWrite(materialFrame, offset, object.cut);
      cutState[slotIndex] = object.cut ? 1 : 0;
    }
    return cutChanged;
  }
  function webGPUMaterialFrameRefreshSignatures(materialFrame: any, materials: any, missingMaterial: boolean) {
    var signatures = materialFrame.signatures;
    var count = materials.length + (missingMaterial ? 1 : 0);
    var changed = !materialFrame.activeKeys || signatures.length !== count;
    signatures.length = count;
    var groups = materialFrame.groups || (materialFrame.groups = []);
    var groupKeys = materialFrame.groupKeys || (materialFrame.groupKeys = []);
    groups.length = signatures.length; groupKeys.length = signatures.length;
    for (var index = 0; index < signatures.length; index++) {
      var previous = signatures[index];
      var signature = signatures[index] = webGPUMaterialSignature(materials[index]);
      var group = groups[index] || (groups[index] = []); group.length = 0;
      var keys = previous === signature ? groupKeys[index] : null;
      if (!keys) { changed = true; groupKeys[index] = [signature + ":0", signature + ":1", signature + ":2", signature + ":3"]; }
    }
    // Retain all four layout/shadow variants. Fallback bindings use their draw epoch.
    if (changed) {
      materialFrame.signatureRevision = (materialFrame.signatureRevision || 0) + 1;
      var active = materialFrame.activeKeys || (materialFrame.activeKeys = new Set());
      active.clear();
      for (var row of groupKeys) for (var key of row) active.add(key);
    }
  }
  function webGPUSweepMaterialFrame(materialFrame: any, buffers: Set<any>) {
    materialFrame.resources.forEach(function(record: any, key: string) {
      if (record.seenEpoch === materialFrame.epoch || materialFrame.activeKeys?.has(key)) return;
      for (var slot of ["_gosxWGPUMaterialUniform", "_gosxWGPUMaterialShadowUniform"]) { var b = record.owner[slot]; if (b) { buffers.delete(b); destroyRendererGPUResource(b); } }
      materialFrame.resources.delete(key);
    });
  }
  function webGPUFrameMaterialGroup(materialFrame: any, index: number, material: any, receiveShadow: boolean, lean: boolean, createGroup: any): any {
    var slot = (receiveShadow ? 1 : 0) + (lean ? 2 : 0), groups = materialFrame.groups[index] || (materialFrame.groups[index] = []);
    if (groups[slot]) return groups[slot];
    var cachedKeys = materialFrame.groupKeys && materialFrame.groupKeys[index];
    var key = cachedKeys ? cachedKeys[slot] : (materialFrame.signatures[index] || webGPUMaterialSignature(material)) + ":" + slot, record = materialFrame.resources.get(key);
    if (!record) { record = { owner: {}, bg: null, textureRevision: -1, modelBuffer: null, seenEpoch: materialFrame.epoch }; materialFrame.resources.set(key, record); }
    record.seenEpoch = materialFrame.epoch;
    if (!record.bg || record.textureRevision !== materialFrame.textureRevision || record.modelBuffer !== materialFrame.buffer) {
      wgpuPackPBRMaterialExtra(materialFrame.uniformState, material); record.bg = createGroup(material, receiveShadow, record.owner); wgpuPackPBRMaterialExtra(materialFrame.uniformState, null);
      record.textureRevision = materialFrame.textureRevision; record.modelBuffer = materialFrame.buffer;
    }
    return groups[slot] = record.bg;
  }
  function wgpuTrim(s: any) { return typeof s === "string" ? s.trim() : ""; }
  function sceneWebGPUIsSelenaMaterial(material: any) { return Boolean(material && material.shaderBackend === "selena" && sceneSelenaMaterialLayout(material) && !sceneWebGPUSelenaSurfaceHook(material) && (wgpuTrim(material.customVertexWGSL) || wgpuTrim(material.customFragmentWGSL))); }
  function webGPUCustomMaterialStats(materials: any) {
    var stats = { customMaterialFallbacks: 0, customWGSLFallbacks: 0, customUniformFallbacks: 0 }, source = Array.isArray(materials) ? materials : [];
    for (var i = 0; i < source.length; i++) {
      var material = source[i] || {};
      if (sceneWebGPUIsSelenaMaterial(material) || sceneWebGPUSelenaSurfaceHook(material)) continue;
      if (sceneWebGPUHasMaterialHooks(material)) continue; var hasWGSL = wgpuTrim(material.customVertexWGSL) || wgpuTrim(material.customFragmentWGSL);
      var hasCustomUniforms = material.customUniforms && typeof material.customUniforms === "object" && Object.keys(material.customUniforms).length > 0;
      if (!hasWGSL && !hasCustomUniforms) continue;
      stats.customMaterialFallbacks += 1; if (hasWGSL) stats.customWGSLFallbacks += 1; if (hasCustomUniforms) stats.customUniformFallbacks += 1;
    }
    return stats;
  }
  function wgpuSyncElioSceneGraphs(s: any, encoder: any, bundle: any, cam: any, time: number, frameMeta: any, selenaState: any, disposeOnly: boolean) {
    if (disposeOnly) { if (s.oceanResources) s.oceanResources._gosxElioLastTime = null; window.__gosx_elio_graph?.syncSceneGraphs?.(s.oceanResources, null, "webgpu", null, null, true); if (selenaState) selenaState.elioExports = null; return; }
    window.__gosx_scene3d_ocean_fft_api?.frame(s.oceanResources, { device: s.device, encoder: encoder, environment: bundle.environment, camera: cam, time: time, tier: frameMeta?.oceanTier, create: wgpuCreateValidatedPipeline, validation: wgpuPipelineValidation, guard: s.pipelineGuard });
    const prev = s.oceanResources && s.oceanResources._gosxElioLastTime, clock = typeof prev === "number" ? Math.max(0, time - prev) : 0, dt = Math.min(0.25, clock);
    if (s.oceanResources) s.oceanResources._gosxElioLastTime = time;
    const nodePose = (id: string) => (window as any).__gosx_scene3d_node_poses?.[id] || null;
    const custom = window.__gosx_elio_graph?.syncSceneGraphs?.(s.oceanResources, bundle.computeGraphs, "webgpu", { device: s.device, create: wgpuCreateValidatedPipeline, validation: wgpuPipelineValidation, guard: s.pipelineGuard, nodePose }, { encoder, time, dt, accumulateDt: clock, cameraX: cam ? Number(cam.x) || 0 : 0, cameraY: cam ? Number(cam.y) || 0 : 0, cameraZ: cam ? Number(cam.z) || 0 : 0, nodePose, computeBudgetScale: typeof bundle?.computeBudgetScale === "number" ? bundle.computeBudgetScale : 1 });
    selenaState.elioExports = Object.assign(Object.create(null), custom || {}, s.oceanResources?.fft?.exports?.() ? { ocean: s.oceanResources.fft.exports() } : {});
  }
  function wgpuCloneRenderPassDescriptor(d: any) { return { ...d, colorAttachments: d.colorAttachments.map((c: any) => ({ ...c })), depthStencilAttachment: { ...d.depthStencilAttachment } }; }
  function wgpuInstallLazyShaderModules(pipeState: any, s: any) {
    const mk = (fn: () => any) => { var v: any = null; return { configurable: true, enumerable: true, get: () => v || (v = fn()), set: (x: any) => { v = x; } }; };
    const sm = (l: string, c: string) => mk(() => s.device.createShaderModule({ label: l, code: c }));
    pipeState.pbrUnshadowedFragmentModule = pipeState._lpu = null;
    Object.defineProperties(pipeState, {
      _lpS: mk(() => wgpuLeanPBRFragmentWGSL(WGSL_PBR_FRAGMENT)), _lpM: mk(() => s.device.createShaderModule({ label: "pbr-frag-lean", code: pipeState._lpS })), _nrM: mk(() => pipeState._lpM),
      pbrVertexModule: sm("pbr-vert", WGSL_PBR_VERTEX), pbrInstancedVertexModule: sm("pbr-instanced-vert", WGSL_PBR_INSTANCED_VERTEX), pbrInstancedCullVertexModule: sm("pbr-instanced-cull-vert", WGSL_PBR_INSTANCED_CULL_VERTEX), pbrFragmentModule: sm("pbr-frag", WGSL_PBR_FRAGMENT),
      shadowVertexModule: sm("shadow-vert", WGSL_SHADOW_VERTEX), shadowInstancedVertexModule: sm("shadow-instanced-vert", WGSL_SHADOW_INSTANCED_VERTEX), shadowFragmentModule: sm("shadow-frag", WGSL_SHADOW_FRAGMENT),
      sceneWorldColorVertexModule: sm("scene-world-color-vert", WGSL_SCENE_WORLD_COLOR_VERTEX), sceneClipColorVertexModule: sm("scene-clip-color-vert", WGSL_SCENE_CLIP_COLOR_VERTEX), sceneColorFragmentModule: sm("scene-color-frag", WGSL_SCENE_COLOR_FRAGMENT),
      surfaceVertexModule: sm("surface-vert", WGSL_SURFACE_VERTEX), surfaceFragmentModule: sm("surface-frag", WGSL_SURFACE_FRAGMENT), thickLineVertexModule: sm("thick-line-vert", WGSL_THICK_LINE_VERTEX), thickLineFragmentModule: sm("thick-line-frag", WGSL_THICK_LINE_FRAGMENT),
      pointsVertexModule: sm("points-vert", WGSL_POINTS_VERTEX), pointsInstancedVertexModule: sm("points-instanced-vert", WGSL_POINTS_INSTANCED_VERTEX), pointsFragmentModule: sm("points-frag", WGSL_POINTS_FRAGMENT),
    });
  }
  function wgpuFinishWrappedFrame(s: any) { if (s.pipelineGuard.pending) s.warmPipelineKey = ""; endWebGPUErrorScope(s.telemetryState, s.device); }
  function wgpuTrackInFlight(telemetryState: any, device: any) { var q = device && device.queue, fp = telemetryState && telemetryState.webGPUFrameProof; if (!fp || !q || typeof q.onSubmittedWorkDone !== "function") return;
    fp.inFlight = (fp.inFlight || 0) + 1; fp.inFlightAt = Date.now(); var done = () => { fp.inFlight = Math.max(0, (fp.inFlight || 1) - 1); };
    try { Promise.resolve(q.onSubmittedWorkDone()).then(done, done); } catch (_e) { done(); } }
  function wgpuTrimTransientTargets(s: any) { if (!s || s.telemetryState?.rendererResourcesDisposed) return; var ps = s.pipeState; s.opaqueRuns = null;
    wgpuSafeDispose(() => s.postProcessor?.trimTargets?.()); wgpuSafeDispose(() => s.specularTarget?.dispose?.());
    for (const r of [ps.mainDepthTexture, ps.mainMSAATexture, ps.nrT, ps.nrD, ps.sssT, ps.albT]) destroyRendererGPUResource(r);
    ps.mainDepthTexture = ps.mainDepthView = ps.mainMSAATexture = ps.mainMSAAView = ps.nrT = ps.nrV = ps.nrD = ps.nrDV = ps.sssT = ps.sssV = ps.albT = ps.albV = null;
    ps.mainDepthWidth = ps.mainDepthHeight = ps.mainMSAAWidth = ps.mainMSAAHeight = ps.nrW = ps.nrH = 0; }
  function wgpuSetLifecycle(s: any, state: any) { if (state && state.trim) wgpuTrimTransientTargets(s); return sceneWebGPUWaterAPI()?.setLifecycle(s.waterState, state); }
  function wgpuEffectReadsNormals(effect: any): boolean { return /^(gtao|ssao|ssr)$/.test(effect?.kind); }
  // The extra images the normal prepass writes for this environment.
  function wgpuPrepassTargets(env: any): { sss: boolean; albedo: boolean } {
    return { sss: wgpuLazyFlag(env?.hairSSS) && env.hairSSS.subsurface !== false, albedo: wgpuLazyFlag(env?.gi) || Boolean(env?.areaLights?.length) };
  }
  // Ambient occlusion and reflections read a normal prepass. Its pipelines
  // belong to the effect, so the effect joins only once they have compiled.
  function prepareNormalPrepass(s: any, device: any, bundle: any, materials: any[], passes: any, effects: any[]) {
    var pipe = s.pipeState, targets = wgpuPrepassTargets(bundle.environment);
    for (var effect of effects) if (wgpuEffectReadsNormals(effect)) wgpuDeferPipelines(s.pipelineGuard, effect.kind, () => {
      pipe._nrP = true; pipe._sssP = targets.sss; pipe._albP = targets.albedo;
      try { prepareNormalPrepassDraws(s, device, bundle, materials, passes.opaque || []); }
      finally { pipe._nrP = pipe._sssP = pipe._albP = false; }
    });
  }
  function prepareNormalPrepassDraws(s: any, device: any, bundle: any, materials: any[], opaque: any[]) {
    for (var object of opaque) {
      var material = materials[object.materialIndex];
      getPBRPipeline(s.pipeState, device, "opaque", sceneOverlayDepthState(object, sceneTransmissionDepthWrite(object, material, true)),
        sceneWebGPUObjectReflected(object) ? "cw" : "ccw", pbrVariant(s.pipeState, s.gpuRes, device, material, true),
        window.__gosx_scene3d_asset_ext.uv1.gpuWanted(object, material), wgpuObjectIsDoubleSided(object, material));
    }
    for (var mesh of bundle.instancedMeshes || []) {
      if (scenePBRObjectRenderPass(mesh, instancedMeshMaterial(mesh, materials)) === "opaque") prepareBundleInstancedPipeline(s, device, mesh, materials, false);
    }
  }
  function wgpuFrameReady(s: any, drawState: any, pipelineGuard: any, bundle: any, postEffects: any[], hasLazy: boolean, hasPoints: boolean, startPipeCount: number): boolean {
    const env = bundle.environment;
    let sk = 0;
    for (const f of [hasLazy, webGPUCrowdHost(drawState, s.device).present(bundle), bundle.deformables?.length, env?.sky, env?.ocean, env?.clouds, env?.terrain, env && (env.autoExposure || wgpuEnvUsesHDR(env) || wgpuLazyFlag(env.vsm) || wgpuLazyFlag(env.visBuffer || env.swRaster)), postEffects.some((e: any) => e.kind === SCENE_POST_CUSTOM_POST || e.kind === "taa" || e.kind === "wboit" || wgpuIsVolumetricEffect(e))]) sk = sk * 2 + (f ? 1 : 0);
    pipelineGuard._lazyNext = sk;
    const warmed = Boolean(s.preparedPipelineKey && s.warmPipelineKey === s.preparedPipelineKey);
    return (!sk || (warmed && pipelineGuard._lazySettledCount === startPipeCount && pipelineGuard._lazySettledKey === sk && s.initialPipelinesReady === true)) && (!(hasPoints || (bundle.materials || []).some(sceneWebGPUIsSelenaMaterial)) || warmed);
  }
  function wgpuFrameSettled(g: any, n: number): void { g._lazySettledCount = (!g.pending && g.pipelinesCreated === n) ? n : -1; g._lazySettledKey = g._lazySettledCount >= 0 ? g._lazyNext : -1; }

// The post chain ships in bootstrap-feature-scene3d-webgpu-post.js
// for split pages and beside the renderer in bootstrap.js.
function wgpuPostChainReady(): boolean {
  return Boolean((window as any).__gosx_scene3d_webgpu_post_api) || typeof wgpuCreatePostProcessor === "function";
}
function wgpuCreatePostChain(device: any, format: any, onAllocationError: any, packSelenaUniforms: any): any {
  const api = (window as any).__gosx_scene3d_webgpu_post_api;
  return api ? api.create(wgpuPostChainHelpers(), device, format, onAllocationError, packSelenaUniforms)
    : typeof wgpuCreatePostProcessor === "function" ? wgpuCreatePostProcessor(device, format, onAllocationError, packSelenaUniforms) : null;
}
function wgpuPostChainHelpers() {
  return {
    SCENE_POST_BLOOM, SCENE_POST_COLOR_GRADE, SCENE_POST_CUSTOM_POST, SCENE_POST_DOF, SCENE_POST_FXAA,
    SCENE_POST_SSAO, SCENE_POST_TONE_MAPPING, SCENE_POST_VIGNETTE, WGSL_POST_BLIT_FRAGMENT,
    WGSL_POST_BLOOM_BRIGHT_FRAGMENT, WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, WGSL_POST_BLUR_FRAGMENT,
    WGSL_POST_BLUR_FRAGMENT_F16, WGSL_POST_COLORGRADE_FRAGMENT, WGSL_POST_CONTACT_SHADOWS_FRAGMENT,
    WGSL_POST_FXAA_FRAGMENT, WGSL_POST_FXAA_FRAGMENT_F16, WGSL_POST_SSAO_FRAGMENT,
    WGSL_POST_TONEMAPPING_FRAGMENT, WGSL_POST_VERTEX, WGSL_POST_VIGNETTE_FRAGMENT, _fT, _s, _uB,
    createSceneAtmospherePostWebGPU, createSceneWebGPUMipBloom, renderTruth, sceneBloomBlur, sceneNumber,
    scenePostDOMRegionPixelBounds, sceneReportPipelineFailure, sceneShaderModuleError,
    sceneWebGPUContactUniforms, sceneWebGPUPostFrameContext, sceneWebGPUPostPrecisionMode,
    sceneWebGPUSSAOUniforms, sceneWebGPUToneMapMode, wgpuPostfxPresent, wgpuAlignUp, wgpuBGL, wgpuBuildSelenaPostEntries,
    wgpuCanvasPostShader, wgpuCreateBloomCompositeBindGroupLayout, wgpuCreateBuiltinSelenaPost,
    wgpuCreatePostBindGroupLayout, wgpuCreatePostColors, wgpuCreatePostPipeline,
    wgpuCreatePostRenderGraphManager, wgpuCreatePostWithParamsBindGroupLayout, wgpuCreateSSAOBindGroupLayout,
    wgpuCreateValidatedPipeline, wgpuDeferPipelines, wgpuDepthFxDispose, wgpuDepthFxPass,
    wgpuIsBuiltinSelenaPost, wgpuIsVolumetricEffect, wgpuMakePostStats, wgpuPopScopedErrorScope,
    wgpuPostBlitBindGroup, wgpuPostBloomScale, wgpuPostCachedBindGroup, wgpuPostCanPresent, wgpuPostKeyOwner,
    wgpuPostOutput, wgpuPostParamScratch, wgpuPostPipelineName, wgpuPostfxDOFFragment, wgpuPostfxDOFParams,
    wgpuPostfxGTAO, wgpuPostfxRCASFragment, wgpuPostfxRCASParams, wgpuPostfxSSR, wgpuPostfxVolumetrics,
    wgpuPostfxWBOIT, wgpuRequirePipeline, wgpuResolveSelenaPostBGL, wgpuTrackPostPassEffect,
    wgpuTrackVolumetricDims, wgpuTrim, wgpuWarmPostOutputs,
  };
}
// The lights that fill shadow maps: the scene's own, then one for each
// shadow-casting area light.
function wgpuShadowLights(bundle: any): any[] {
  var lights = Array.isArray(bundle.lights) ? bundle.lights : [];
  return window.__gosx_scene3d_hair_sss_wgpu_api?.areaShadowLights?.(lights, bundle.environment?.areaLights) || lights;
}
function wgpuAreaShadows(slots: any[], lightIndices: number[], lights: any[]): any[] {
  window.__gosx_scene3d_hair_sss_wgpu_api?.warnAreaShadows?.(lights, [0, 1].map((i) => slots[i] ? lightIndices[i]! : -1));
  return slots.slice(0, 2).map((slot, i) => ({ areaLight: lights[lightIndices[i]!]?.areaLight, view: slot?.view, matrix: slot?.cascades?.[0]?.lightMatrix }))
    .filter((shadow) => shadow.areaLight >= 0 && shadow.view);
}
// Terrain and crowds draw outside the draw lists. The albedo consumers (area
// lights and bounce light) need them in the prepass too.
function wgpuPrepassDraws(s: any, bundle: any, wantAlb: boolean): boolean {
  var env = bundle.environment;
  return wantAlb && Boolean(env?.terrain || env?.crowds?.length || webGPUCrowdHost(s.drawState, s.device).present(bundle));
}
function wgpuPrepassEnvironment(s: any, pass: any, f: any, wantSSS: boolean): void {
  var stage = wgpuPBRFragmentStage(null, { diffuseAlbedo: true, sssMask: wantSSS }, "opaque", "back");
  delete stage.module; // each draw keeps its own fragment module
  wgpuDrawActiveEnv(s, pass, f.bundle, f.cam, f.scaledH, 1, f.frameGroup, stage);
  webGPUCrowdHost(s.drawState, s.device).drawColor(pass, f.frameGroup, f.materials, stage);
}
