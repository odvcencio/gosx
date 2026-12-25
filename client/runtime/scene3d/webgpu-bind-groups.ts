  // Material and frame bind groups, and the main render targets.
  // Reuse bind groups while the device, layout and each resource match by identity.
  // Compare resource.buffer for buffer bindings. WebKit defers Metal releases to JS GC.
  function wgpuCachedBindGroup(device: any, owner: any, slot: any, layout: any, entries: any) {
    var cache = owner[slot];
    if (cache && cache.device === device && cache.layout === layout && cache.ids.length === entries.length) {
      var match = true;
      for (var ci = 0; ci < entries.length && match; ci++) {
        var res = entries[ci].resource;
        if (cache.ids[ci] !== (res && res.buffer ? res.buffer : res)) match = false;
      }
      if (match) return cache.bg;
    }
    var ids = [];
    for (var ii = 0; ii < entries.length; ii++) {
      var r = entries[ii].resource;
      ids.push(r && r.buffer ? r.buffer : r);
    }
    var bg = device.createBindGroup({ layout: layout, entries: entries });
    owner[slot] = { device: device, layout: layout, ids: ids, bg: bg };
    return bg;
  }
  function wgpuMaterialUniformChanged(meshState: any, owner: any, slot: string, u: Uint32Array): boolean {
    var existing = owner[slot];
    var snap = owner[slot + "Snap"];
    if (existing && (!meshState?.pointsEntryGPUBuffers || meshState.pointsEntryGPUBuffers.has(existing)) && snap && snap.length === u.length) {
      var same = true;
      for (var ui = 0; ui < u.length; ui++) {
        if (snap[ui] !== u[ui]) { same = false; break; }
      }
      if (same) return false;
    }
    if (!snap || snap.length !== u.length) snap = owner[slot + "Snap"] = new Uint32Array(u.length);
    snap.set(u);
    return true;
  }
  function wgpuBuildMaterialEntries(materialBuffer: any, modelBuffer: any, texViews: any[], texSamplers: any[], neuralTable: any = null, compact = false): any[] {
    var entries: any[] = [{ binding: 0, resource: { buffer: materialBuffer } }];
    for (var i = 0; i < texViews.length; i++) if (!compact || i !== 6) entries.push({ binding: i * 2 + 1, resource: texViews[i] }, { binding: i * 2 + 2, resource: texSamplers[i] });
    if (modelBuffer) entries.push({ binding: 19, resource: { buffer: modelBuffer, size: SCENE_WEBGPU_CUTAWAY_SLOT_BYTES } });
    entries.push({ binding: 22, resource: neuralTable ? { buffer: neuralTable } : { buffer: materialBuffer, size: 8 } });
    return entries;
  }

  var WGPU_MATERIAL_PREP_FIELDS = ["color","roughness","metalness","emissive","opacity","clearcoat","clearcoatRoughness","clearcoatNormalScale","sheen","sheenColor","sheenColorMap","sheenRoughness","sheenRoughnessMap","transmission","iridescence","iridescenceIOR","iridescenceThicknessMin","iridescenceThicknessMax","anisotropy","anisotropyRotation","dispersion","unlit","kind","materialKind","wind","subsurface","diffuseTransmissionColor","normalUVScale","ior","specularIntensity","specularColor","alphaCutoff","normalScale","occlusionStrength","emissiveColor","rimPower","rimStrength","rimColor","specularAA","diffuseTransmission","revision","materialRevision","version","alphaMap","aoMap","baseColorMap","colorMap","emissiveMap","metallicRoughnessMap","normalMap","ormMap","heightMap","occlusionMap","specularColorMap","specularIntensityMap","thicknessMap","clearcoatRoughnessMap","clearcoatNormalMap","iridescenceThicknessMap","anisotropyMap","transmissionMap","diffuseTransmissionMap","diffuseTransmissionColorMap","detail","neuralBRDF"];
  var WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS = ["uri","role","colorSpace","view","format","width","height","faces","mipLevels","previewURI","refinementURI","wrapS","wrapT","sampler","minFilter","magFilter"];
  var WGPU_MATERIAL_PREP_OMIT = {};
  var WGPU_MATERIAL_PREP_CACHE = new WeakMap(), WGPU_MATERIAL_PREP_STAMP = 0;
  function wgpuMaterialPrepJSONValue(value: any, inArray: boolean): any {
    if (value === undefined || typeof value === "function" || typeof value === "symbol") return inArray ? null : WGPU_MATERIAL_PREP_OMIT;
    if (typeof value === "number" && !Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  function wgpuMaterialPrepClone(value: any, inArray: boolean, state: any): any {
    value = wgpuMaterialPrepJSONValue(value, inArray);
    if (value === WGPU_MATERIAL_PREP_OMIT || value === null || typeof value !== "object") return value;
    var toJSON = value.toJSON; if (typeof toJSON === "function") { var json = toJSON.call(value); if (json !== value) return wgpuMaterialPrepClone(json, inArray, state); }
    for (var i = state.walkA.length - 1; i >= 0; i--) if (state.walkA[i] === value) return state.walkB[i];
    var copy: any = Array.isArray(value) ? new Array(value.length) : Object.create(null);
    state.walkA.push(value); state.walkB.push(copy);
    if (Array.isArray(value)) { for (var ai = 0; ai < value.length; ai++) copy[ai] = wgpuMaterialPrepClone(value[ai], true, state); }
    else for (var key in value) if (Object.prototype.hasOwnProperty.call(value, key)) {
      var child = wgpuMaterialPrepClone(value[key], false, state); if (child !== WGPU_MATERIAL_PREP_OMIT) copy[key] = child;
    }
    state.walkA.pop(); state.walkB.pop(); return copy;
  }
  function wgpuMaterialPrepEqual(a: any, b: any, inArray: boolean, state: any): boolean {
    a = wgpuMaterialPrepJSONValue(a, inArray);
    if (a === WGPU_MATERIAL_PREP_OMIT) return b === WGPU_MATERIAL_PREP_OMIT;
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    var toJSON = a.toJSON; if (typeof toJSON === "function") { var json = toJSON.call(a); if (json !== a) return wgpuMaterialPrepEqual(json, b, inArray, state); }
    var aa = Array.isArray(a), ba = Array.isArray(b);
    if (aa !== ba) return false;
    for (var wi = state.walkA.length - 1; wi >= 0; wi--) if (state.walkA[wi] === a && state.walkB[wi] === b) return true;
    state.walkA.push(a); state.walkB.push(b);
    var same = true;
    if (aa) {
      same = a.length === b.length;
      for (var ai = 0; same && ai < a.length; ai++) same = wgpuMaterialPrepEqual(a[ai], b[ai], true, state);
    } else {
      var count = 0;
      for (var key in a) if (Object.prototype.hasOwnProperty.call(a, key)) {
        var value = a[key], child = wgpuMaterialPrepJSONValue(value, false); if (child === WGPU_MATERIAL_PREP_OMIT) continue;
        count++; if (!Object.prototype.hasOwnProperty.call(b, key) || !wgpuMaterialPrepEqual(value, b[key], false, state)) { same = false; break; }
      }
      var savedCount = 0; for (var saved in b) if (Object.prototype.hasOwnProperty.call(b, saved)) savedCount++;
      same = same && count === savedCount;
    }
    state.walkA.pop(); state.walkB.pop(); return same;
  }
  function wgpuMaterialPrepSnapshot(mat: any, state: any): any {
    var values: any[] = new Array(WGPU_MATERIAL_PREP_FIELDS.length), descriptors: any = Object.create(null), descriptorCount = 0;
    for (var i = 0; i < WGPU_MATERIAL_PREP_FIELDS.length; i++) values[i] = wgpuMaterialPrepClone(mat[WGPU_MATERIAL_PREP_FIELDS[i]], true, state);
    var ds = mat.textureDescriptors || {};
    for (var key in ds) if (Object.prototype.hasOwnProperty.call(ds, key)) {
      var desc = ds[key] || {}, slots: any[] = new Array(WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS.length); descriptorCount++;
      for (var j = 0; j < WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS.length; j++) slots[j] = wgpuMaterialPrepClone(desc[WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS[j]], true, state);
      descriptors[key] = slots;
    }
    return { values, descriptors, descriptorCount };
  }
  function wgpuMaterialPrepMatches(mat: any, state: any): boolean {
    var snap = state.snapshot, ds = mat.textureDescriptors || {}, count = 0;
    for (var i = 0; i < WGPU_MATERIAL_PREP_FIELDS.length; i++) if (!wgpuMaterialPrepEqual(mat[WGPU_MATERIAL_PREP_FIELDS[i]], snap.values[i], true, state)) return false;
    for (var key in ds) if (Object.prototype.hasOwnProperty.call(ds, key)) {
      count++; if (!Object.prototype.hasOwnProperty.call(snap.descriptors, key)) return false;
      var desc = ds[key] || {}, slots = snap.descriptors[key];
      for (var j = 0; j < WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS.length; j++) if (!wgpuMaterialPrepEqual(desc[WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS[j]], slots[j], true, state)) return false;
    }
    return count === snap.descriptorCount;
  }
  function wgpuMaterialPrepSignature(mat: any): number {
    if (!mat || typeof mat !== "object") return 0;
    var state = WGPU_MATERIAL_PREP_CACHE.get(mat) || { snapshot: null, stamp: 0, walkA: [], walkB: [] };
    if (state.snapshot && wgpuMaterialPrepMatches(mat, state)) return state.stamp;
    state.snapshot = wgpuMaterialPrepSnapshot(mat, state); state.stamp = ++WGPU_MATERIAL_PREP_STAMP; WGPU_MATERIAL_PREP_CACHE.set(mat, state);
    return state.stamp;
  }
  function wgpuMaterialTextureGeneration(device: any, gpuRes: any, mat: any, maps: any[], count: number) {
    var cache = gpuRes.textureCache, parts: any[] = [cache && cache._gosxGeneration || null, gpuRes.placeholderView, gpuRes.linearSampler];
    for (var i = 0; i < count; i++) {
      var map = maps[i]; if (!map) { parts.push(null); continue; }
      var desc = mat.textureDescriptors && mat.textureDescriptors[map.descriptor];
      var url = desc && typeof desc.uri === "string" && desc.uri.trim() ? desc.uri.trim() : mat[map.prop];
      var rec = url && typeof url === "string" && url.indexOf("gosx:data:") !== 0 && cache && typeof cache.get === "function" ? cache.get(wgpuTextureCacheKey(wgpuTextureDescriptor(desc, url, map.role, map.colorSpace), device)) : null; if (url && typeof url === "string" && url.indexOf("gosx:data:") !== 0 && !rec) return null;
      parts.push(map.descriptor, url || "", rec || null, !!(rec && rec.loaded), !!(rec && rec.failed), rec && rec.view || null, rec && rec.levels || 0, desc && desc.sampler || null);
    }
    return parts;
  }

  function wgpuFillMaterialTextures(device: any, gpuRes: any, mat: any, u: Uint32Array, textureMaps: any[], mapCount: number, texViews: any[], texSamplers: any[]) {
    texViews.length = texSamplers.length = 0;
    for (var ti = 0; ti < mapCount; ti++) {
      if (!textureMaps[ti]) { texViews.push(gpuRes.placeholderView); texSamplers.push(gpuRes.linearSampler); continue; }
      var tm = textureMaps[ti], descriptor = mat.textureDescriptors && mat.textureDescriptors[tm.descriptor];
      var url = descriptor && typeof descriptor.uri === "string" && descriptor.uri.trim() ? descriptor.uri.trim() : mat[tm.prop];
      if (url && typeof url === "string" && url.indexOf("gosx:data:") === 0) {
        var dataView = typeof sceneDataTextureView === "function" ? sceneDataTextureView({ device: device }, mat, Object.assign({ name: tm.descriptor }, descriptor)) : null;
        u[tm.index] = dataView ? 1 : 0; texViews.push(dataView || gpuRes.placeholderView); texSamplers.push((typeof sceneDataTextureSampler === "function" && sceneDataTextureSampler({ device: device }, descriptor)) || gpuRes.linearSampler); continue;
      }
      var record = url ? wgpuLoadTexture(device, url, gpuRes.textureCache, descriptor, tm.role, tm.colorSpace) : null, loaded = Boolean(record && record.loaded);
      u[tm.index] = loaded ? 1 : 0; texViews.push(loaded ? record.view : gpuRes.placeholderView);
      texSamplers.push(wgpuMaterialSampler(device, gpuRes.linearSampler, descriptor, tm.role, gpuRes.owner));
    }
  }

  function wgpuPreparedMaterialUsable(p: any, r: any, k: any): boolean {
    if (!p || !r || !p.residency || p.residency.length !== r.length) return false;
    for (var i = 0; i < r.length; i++) if (p.residency[i] !== r[i]) return false;
    return p.device === k.device && p.owner === k.owner && p.material === k.material && p.layout === k.layout && p.receiveShadow === k.receiveShadow && p.modelBuffer === k.modelBuffer && p.textureRevision === k.textureRevision && p.uniformRevision === k.uniformRevision && p.mutation === k.mutation && p.count === k.count && p.cache === k.cache;
  }
  function createMaterialBindGroup(uniformState: any, gpuRes: any, meshState: any, device: any, material: any, receiveShadow: any, cacheOwner: any, layout = gpuRes.materialBindGroupLayout) {
    var mat = material || {}, owner = (cacheOwner && typeof cacheOwner === "object") ? cacheOwner : ((material && typeof material === "object") ? material : gpuRes.defaultMaterialOwner);
    var relief = (mat.ormMap || mat.heightMap || mat.textureDescriptors?.orm || mat.textureDescriptors?.height) ? sceneReliefBindings(mat, WGPU_SURFACE_SLOTS, true) : null;
    var textureMaps = relief ? relief.maps : WGPU_SURFACE_SLOTS, mapCount = layout === gpuRes._lmb ? 6 : textureMaps.length, compact = !!layout && layout === gpuRes.detailPackedLayout, modelBuffer = uniformState.materialFrame.buffer;
    var shadowSlot = receiveShadow ? "_gosxWGPUMaterialShadowUniform" : "_gosxWGPUMaterialUniform", residency = wgpuMaterialTextureGeneration(device, gpuRes, mat, textureMaps, mapCount);
    var prepKey = { device, owner, material, layout, receiveShadow: !!receiveShadow, modelBuffer, textureRevision: uniformState.materialFrame.textureRevision || 0, uniformRevision: mat.revision || mat.materialRevision || mat.version || 0, mutation: wgpuMaterialPrepSignature(mat), count: mapCount, cache: gpuRes.textureCache };
    var prepared = owner._gosxWGPUPreparedMaterial, preparedUsable = wgpuPreparedMaterialUsable(prepared, residency, prepKey);
    var uniform = preparedUsable ? prepared.uniform : materialUniformData(uniformState, mat, receiveShadow), u = uniform.u, texViews = gpuRes._materialViews ??= [], texSamplers = gpuRes._materialSamplers ??= [];
    if (preparedUsable) { texViews.length = texSamplers.length = 0; texViews.push.apply(texViews, prepared.texViews); texSamplers.push.apply(texSamplers, prepared.texSamplers); owner._gosxWGPUPreparedMaterialHits = (owner._gosxWGPUPreparedMaterialHits || 0) + 1; }
    else { owner._gosxWGPUPreparedMaterialMisses = (owner._gosxWGPUPreparedMaterialMisses || 0) + 1; wgpuFillMaterialTextures(device, gpuRes, mat, u, textureMaps, mapCount, texViews, texSamplers); const intensity = compact && !!u[41]; if (mapCount === 9 && (intensity || relief?.source === 7 || wgpuHasLobeMaps(mat))) wgpuResolvePBRLobeAtlas(device, gpuRes, mat, relief?.source === 7, u, texViews, texSamplers, intensity); if (relief) wgpuFinishRelief(u, relief); }
    var neuralTable = preparedUsable ? prepared.neuralTable : (mat.neuralBRDF ? wgpuNeuralBRDFBuffer(gpuRes, device, mat.neuralBRDF) : null); if (neuralTable) u[19] |= 32; if (!preparedUsable) { var ou = owner._gosxWGPUPreparedUniform; if (!ou || ou.data.length !== uniform.data.length) { var od = new Float32Array(uniform.data.length); ou = owner._gosxWGPUPreparedUniform = { data: od, u: new Uint32Array(od.buffer) }; } ou.u.set(uniform.u); uniform = ou; u = ou.u; }
    var materialBuffer = wgpuCachedTrackedBuffer(meshState, device, owner, shadowSlot, uniform.data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE, wgpuMaterialUniformChanged(meshState, owner, shadowSlot, u));
    var bgCacheSlot = receiveShadow ? "_gosxWGPUMatBGCacheS" : "_gosxWGPUMatBGCache", bgCache = owner[bgCacheSlot], record = Object.assign({ residency, uniform, texViews: texViews.slice(), texSamplers: texSamplers.slice(), neuralTable }, prepKey);
    if (bgCache && wgpuMaterialGroupMatches(bgCache, device, layout, materialBuffer, modelBuffer, neuralTable, texViews, texSamplers)) { if (!preparedUsable) owner._gosxWGPUPreparedMaterial = record; return bgCache.bg; }
    var matBG = device.createBindGroup({ layout, entries: wgpuBuildMaterialEntries(materialBuffer, modelBuffer, texViews, texSamplers, neuralTable, compact) });
    owner[bgCacheSlot] = { device, layout, materialBuffer, texViews: texViews.slice(), texSamplers: texSamplers.slice(), modelBuffer, neuralTable, bg: matBG }; owner._gosxWGPUPreparedMaterial = record; return matBG;
  }

  function wgpuMaterialGroupMatches(cache: any, device: any, layout: any, material: any, model: any, neural: any, views: any[], samplers: any[]): boolean {
    if (cache.device !== device || cache.layout !== layout || cache.materialBuffer !== material ||
        cache.modelBuffer !== model || cache.neuralTable !== neural || cache.texViews.length !== views.length) return false;
    for (let i = 0; i < views.length; i++) {
      if (cache.texViews[i] !== views[i] || cache.texSamplers[i] !== samplers[i]) return false;
    }
    return true;
  }

  function wgpuReducedFrameGroup(uniformState: any, gpuRes: any, device: any, layout: any, slot: string) {
    if (!layout) return null;
    var c = uniformState._frameBindGroupCache; if (!c) return null;
    var lc = uniformState[slot];
    if (lc && lc.device === device && lc.layout === layout && lc.fullBG === c.bindGroup) return lc.bindGroup;
    var bg = _createFrameBindGroupUncached(uniformState, gpuRes, device, [c.view0, c.view1], false, layout);
    uniformState[slot] = { device, layout, fullBG: c.bindGroup, bindGroup: bg };
    return bg;
  }

  function createFrameBindGroup(uniformState: any, gpuRes: any, device: any, shadowView0: any, shadowView1: any, shadowAtlas?: any) {
    var view0 = uniformState.vsmForward?.view || shadowView0 || gpuRes.dummyShadowArrayView;
    var ibl = uniformState.iblResources, probes = uniformState.localProbes;
    var iblIrradianceView = probes?.irradianceView || wgpuGlobalCubeArrayView(ibl.active && ibl.irradiance, gpuRes.placeholderCubeArrayView);
    var iblRadianceView = probes?.radianceView || wgpuGlobalCubeArrayView(ibl.active && ibl.radiance, gpuRes.placeholderCubeArrayView);
    var iblBRDFView = (ibl.active && ibl.brdfLUT?.view) || probes?.brdfView || gpuRes.placeholderView;
    var envMapView = uniformState.envMapResources.active && uniformState.envMapResources.record ? uniformState.envMapResources.record.view : gpuRes.placeholderView;
    var atlasView = (uniformState && uniformState.shadowAtlasView) || (shadowAtlas && typeof shadowAtlas.atlasView === "function" ? shadowAtlas.atlasView() : null);
    var view1 = atlasView || shadowView1 || gpuRes.dummyShadowArrayView;
    var atlasUniforms = (uniformState && uniformState.shadowAtlasUniformBuffer) || (shadowAtlas && typeof shadowAtlas.uniformBuffer === "function" ? shadowAtlas.uniformBuffer() : null) || gpuRes.dummyShadowAtlasUniformBuffer || gpuRes.shadowUniformBuffer;
    var cache = uniformState._frameBindGroupCache;
    if (cache && cache.device === device && cache.frame === gpuRes.frameUniformBuffer && cache.lights === gpuRes.lightStorageBuffer &&
        cache.fog === gpuRes.fogUniformBuffer && cache.env === gpuRes.envUniformBuffer && cache.view0 === view0 && cache.view1 === view1 && cache.vsm === uniformState.vsmForward?.buffer &&
        cache.sampler === gpuRes.comparisonSampler && cache.shadow === gpuRes.shadowUniformBuffer &&
        wgpuFrameBGMatchesBase(cache.deps, gpuRes, uniformState) && wgpuFrameBGMatchesIBL(cache.deps, iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms)) {
      return cache.bindGroup;
    }
    var views = [view0, view1, iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms];
    var deps = [gpuRes.frameBindGroupLayout, gpuRes.lightGridState?.buffer, gpuRes.linearSampler, gpuRes.envMapSampler, uniformState.transmissionView, iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms];
    var bindGroup = _createFrameBindGroupUncached(uniformState, gpuRes, device, views);
    uniformState._frameBindGroupCache = { device, frame: gpuRes.frameUniformBuffer, lights: gpuRes.lightStorageBuffer, fog: gpuRes.fogUniformBuffer,
      env: gpuRes.envUniformBuffer, view0, view1, vsm: uniformState.vsmForward?.buffer, sampler: gpuRes.comparisonSampler, shadow: gpuRes.shadowUniformBuffer, deps, bindGroup };
    return bindGroup;
  }


  function _createFrameBindGroupUncached(uniformState: any, gpuRes: any, device: any, views: any[], reflectionFrame: any = false, layout = gpuRes.frameBindGroupLayout) { var shadowView0 = views[0], shadowView1 = views[1], iblIrradianceView = views[2], iblRadianceView = views[3], iblBRDFView = views[4], envMapView = views[5], atlasView = views[6], atlasUniforms = views[7];
    if (views.length === 2) [iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms] = uniformState._frameBindGroupCache.deps.slice(-6);
    var entries: any[] = [
      { binding: 0, resource: { buffer: reflectionFrame || gpuRes.frameUniformBuffer } },
      { binding: 1, resource: { buffer: gpuRes.lightStorageBuffer } },
      { binding: 2, resource: { buffer: gpuRes.fogUniformBuffer } },
      { binding: 3, resource: { buffer: gpuRes.envUniformBuffer } },
      // With VSM, slot 0 holds the page pool and the tables ride behind the LTC table.
      { binding: 4, resource: uniformState.vsmForward?.view || shadowView0 || gpuRes.dummyShadowArrayView },
      { binding: 5, resource: gpuRes.comparisonSampler },
      { binding: 6, resource: atlasView || shadowView1 || gpuRes.dummyShadowArrayView },
      { binding: 7, resource: gpuRes.comparisonSampler },
      { binding: 8, resource: { buffer: gpuRes.shadowUniformBuffer } },
      { binding: 9, resource: iblIrradianceView || gpuRes.placeholderCubeArrayView },
      { binding: 10, resource: iblRadianceView || gpuRes.placeholderCubeArrayView },
      { binding: 11, resource: iblBRDFView || gpuRes.placeholderView },
      { binding: 12, resource: gpuRes.linearSampler },
      { binding: 17, resource: { buffer: uniformState.transmissionResources.uniform } }, { binding: 18, resource: { buffer: gpuRes.lightGridState?.buffer || gpuRes.lightStorageBuffer } },
      { binding: 19, resource: { buffer: atlasUniforms || gpuRes.dummyShadowAtlasUniformBuffer || gpuRes.shadowUniformBuffer } },
      { binding: 20, resource: uniformState.vsmForward ? { buffer: uniformState.vsmForward.buffer } : gpuRes.rectLTCBuffer ? { buffer: gpuRes.rectLTCBuffer } : { buffer: gpuRes.lightStorageBuffer, size: 16 } },
    ];
    if (layout !== gpuRes._lfb) entries.push(
      { binding: 13, resource: envMapView || gpuRes.placeholderView },
      { binding: 14, resource: gpuRes.envMapSampler }
    );
    if (layout === gpuRes.frameBindGroupLayout) entries.push(
      { binding: 15, resource: uniformState.transmissionView || gpuRes.placeholderView },
      { binding: 16, resource: uniformState.transmissionResources.sampler }
    );
    return device.createBindGroup({ layout, entries });
  }

  // Ensure main depth texture matches canvas size.
  function ensureMainDepth(pipeState: any, device: any, width: any, height: any, sampleCount: any) {
    sampleCount = Math.max(1, Math.floor(sampleCount || 1));
    if (pipeState.mainDepthTexture && pipeState.mainDepthWidth === width && pipeState.mainDepthHeight === height && pipeState.mainDepthSampleCount === sampleCount) return;
    if (pipeState.mainDepthTexture) pipeState.mainDepthTexture.destroy();
    pipeState.mainDepthTexture = device.createTexture({
      size: [width, height, 1],
      format: "depth24plus",
      sampleCount: sampleCount,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    pipeState.mainDepthView = pipeState.mainDepthTexture.createView();
    pipeState.mainDepthWidth = width;
    pipeState.mainDepthHeight = height;
    pipeState.mainDepthSampleCount = sampleCount;
  }

  function ensureMSAAColor(pipeState: any, device: any, targetFormat: any, width: any, height: any, sampleCount: any) {
    sampleCount = Math.max(1, Math.floor(sampleCount || 1));
    if (sampleCount <= 1) return null;
    if (
      pipeState.mainMSAATexture &&
      pipeState.mainMSAAWidth === width &&
      pipeState.mainMSAAHeight === height &&
      pipeState.mainMSAASampleCount === sampleCount && pipeState.mainMSAAFormat === targetFormat
    ) {
      return pipeState.mainMSAAView;
    }
    if (pipeState.mainMSAATexture) pipeState.mainMSAATexture.destroy();
    pipeState.mainMSAATexture = device.createTexture({
      size: [width, height, 1],
      format: targetFormat,
      sampleCount: sampleCount,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    pipeState.mainMSAAView = pipeState.mainMSAATexture.createView();
    pipeState.mainMSAAWidth = width;
    pipeState.mainMSAAHeight = height;
    pipeState.mainMSAASampleCount = sampleCount;
    pipeState.mainMSAAFormat = targetFormat;
    return pipeState.mainMSAAView;
  }
