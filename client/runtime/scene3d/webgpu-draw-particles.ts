  // Authored particles and points for WebGPU.
  // Authored points and particle pipelines cache both success and failure.
  // Points supply position, size and color at stride 32. Compute particles
  // read storage by instance index. Both bind PointsUniforms in group 2.

  function wgpuAuthoredSource(entry: any, key: string) {
    var source = entry[key];
    return typeof source === "string" ? source : "";
  }
  // Selective bloom adds a specular attachment, which particles leave empty.
  function wgpuParticleTargets(pipeState: any, blendMode: any): any[] {
    const color = { format: pipeState.targetFormat, blend: wgpuBlendState(blendMode) };
    return pipeState.selectiveBloom ? [color, { format: "rgba16float", writeMask: 0 }] : [color];
  }
  function wgpuParticleFragment(pipeState: any, module: any, blendMode: any, specular: boolean): any {
    return specular ? sceneWebGPUColorFragment(module, sceneWebGPUColorTarget(pipeState.targetFormat, true), wgpuBlendState(blendMode))
      : { module, entryPoint: "fragmentMain", targets: wgpuParticleTargets(pipeState, blendMode) };
  }
  function buildAuthoredParticleOrPointsPipelineAsync(drawState: any, device: any, entry: any, blendMode: any, depthWrite: any, systemID: any, isParticle: boolean) {
    var rawVert = wgpuAuthoredSource(entry, isParticle ? "renderVertexWGSL" : "customVertexWGSL");
    var frag = wgpuAuthoredFragment(entry, isParticle, drawState.pipeState.selectiveBloom), rawFrag = frag.wgsl;
    var memoKey = isParticle ? "_gosxWGPUCPRenderPipelineKeyMemo" : "_gosxWGPUPointsPipelineKeyMemo";
    var memo = entry[memoKey];
    if (!memo || memo.rawVert !== rawVert || memo.rawFrag !== rawFrag || memo.blendMode !== blendMode || memo.depthWrite !== depthWrite ||
        memo.targetFormat !== drawState.pipeState.targetFormat || memo.sampleCount !== drawState.pipeState.activeSampleCount || memo.specular !== !!drawState.pipeState.selectiveBloom) {
      var trimmedVert = rawVert.trim(), trimmedFrag = rawFrag.trim();
      memo = { rawVert, rawFrag, blendMode, depthWrite, targetFormat: drawState.pipeState.targetFormat, sampleCount: drawState.pipeState.activeSampleCount, specular: !!drawState.pipeState.selectiveBloom, vertWGSL: trimmedVert, fragWGSL: trimmedFrag,
        key: (trimmedVert && trimmedFrag) ? [(isParticle ? "cr|" : "") + trimmedVert, trimmedFrag, blendMode, depthWrite ? "1" : "0", drawState.pipeState.targetFormat, drawState.pipeState.activeSampleCount, !!drawState.pipeState.selectiveBloom].join("|") : "" };
      entry[memoKey] = memo;
    }
    var vertWGSL = memo.vertWGSL, fragWGSL = memo.fragWGSL;
    if (!vertWGSL || !fragWGSL) return null;
    var cacheKey = memo.key, cached = drawState.pointsAuthoredPipelineCache.get(cacheKey);
    if (cached) return cached.failed ? null : cached;
    var vertEntry = "vertexMain";
    if (isParticle) {
      var rl = entry.renderShaderLayout && typeof entry.renderShaderLayout === "object" ? entry.renderShaderLayout : entry.shaderLayout;
      if (vertWGSL.indexOf("vertexStorageMain") !== -1) vertEntry = "vertexStorageMain";
      else if (rl && rl.entryPoints && rl.entryPoints.vertexStorage) vertEntry = rl.entryPoints.vertexStorage;
    }
    drawState.pointsAuthoredPipelineCache.set(cacheKey, { pending: true });
    if (!device) { drawState.pointsAuthoredPipelineCache.delete(cacheKey); return null; }
    var tag = isParticle ? "particle-render-authored-" : "points-authored-";
    var mods = wgpuAuthoredShaderModules(device, tag, vertWGSL, fragWGSL);
    var vertMod = mods.v, fragMod = mods.f, checkMods = mods.c;
    function markFailed(reason: any) {
      sceneReportPipelineFailure(isParticle ? "particle-render" : "points", systemID, reason); if (frag.specular) return wgpuDropSpecular(frag.wgsl, systemID, reason);
      if (!drawState.pointsAuthoredLayerFailed.get(systemID)) {
        drawState.pointsAuthoredLayerFailed.set(systemID, true);
        console.warn("[gosx] " + (isParticle ? "ComputeParticle authored render" : "Points authored") + " pipeline failed for " + (isParticle ? "system" : "layer") + " '" + systemID + "'; falling back to builtin.", reason);
      }
      drawState.pointsAuthoredPipelineCache.set(cacheKey, { failed: true });
    }
    device.createRenderPipelineAsync({
      label: "gosx-" + tag + blendMode,
      layout: isParticle ? drawState.pointsAuthoredStoragePipelineLayout : drawState.pointsAuthoredVertexPipelineLayout,
      vertex: { module: vertMod, entryPoint: vertEntry, buffers: isParticle ? [] : WGPU_POINTS_INSTANCE_VERTEX_LAYOUT },
      fragment: wgpuParticleFragment(drawState.pipeState, fragMod, blendMode, frag.specular),
      primitive: { topology: "triangle-list" },
      multisample: { count: Math.max(1, Math.floor(drawState.pipeState.activeSampleCount || 1)) },
      depthStencil: { format: "depth24plus", depthWriteEnabled: depthWrite, depthCompare: "less-equal" },
    }).then((pipeline: any) => sceneShaderModuleError(checkMods).then((compileErr: any) => {
      if (!drawState.deviceStillActive(device)) return;
      if (compileErr) markFailed(compileErr); else drawState.pointsAuthoredPipelineCache.set(cacheKey, { pipeline });
    })).catch((err: any) => sceneShaderModuleError(checkMods).then((compileErr: any) => {
      if (drawState.deviceStillActive(device)) markFailed(compileErr || err);
    }));
    return null;
  }
  function buildAuthoredPointsVertexPipelineAsync(drawState: any, device: any, entry: any, blendMode: any, depthWrite: any, systemID: any) {
    return buildAuthoredParticleOrPointsPipelineAsync(drawState, device, entry, blendMode, depthWrite, systemID, false);
  }
  function buildAuthoredParticleRenderPipelineAsync(drawState: any, device: any, entry: any, blendMode: any, depthWrite: any, systemID: any) {
    return buildAuthoredParticleOrPointsPipelineAsync(drawState, device, entry, blendMode, depthWrite, systemID, true);
  }

  // Pack each layer's custom uniforms according to its shader layout.
  function ensurePointsAuthoredUserUniformBuffer(drawState: any, device: any, entry: any, ownerKey: any, uniforms: any, layout: any) {
    var uniformData = sceneSelenaUniformData({ customUniforms: uniforms, shaderLayout: layout }, null, null, drawState.selenaState.frame);
    if (!uniformData || uniformData.byteLength === 0) {
      // No user uniforms — create a minimal 16-byte placeholder so group(1) is always bound.
      uniformData = (drawState.pointsAuthoredUniformScratch ||= new Float32Array(4));
    }
    var cacheOwner = entry;
    var buffer = wgpuCachedTrackedBuffer(drawState.meshState, device,
      cacheOwner,
      ownerKey,
      uniformData,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      true
    );
    return buffer;
  }

  function disposeComputeParticleSystems(drawState: any) {
    for (const record of drawState.computeParticleSystems.values()) {
      if (record && record.system && typeof record.system.dispose === "function") {
        try { record.system.dispose(); } catch (_err) {}
      }
    }
    drawState.computeParticleSystems.clear();
    drawState.lastComputeParticleTimeSeconds = null;
  }

  function syncComputeParticleSystems(drawState: any, device: any, entries: any) {
    var activeIds = new Set();
    var records = [];
    var sourceEntries = Array.isArray(entries) ? entries : [];
    for (var i = 0; i < sourceEntries.length; i++) {
      var entry = sourceEntries[i];
      if (!entry || typeof entry !== "object") continue;
      var id = typeof entry.id === "string" && entry.id ? entry.id : ("scene-particles-" + i);
      var signature = sceneComputeSystemSignature(entry);
      activeIds.add(id);
      var record = drawState.computeParticleSystems.get(id);
      if (!record || record.signature !== signature) {
        if (record && record.system && typeof record.system.dispose === "function") {
          record.system.dispose();
        }
        record = {
          signature: signature,
          system: createSceneParticleSystem(device, entry),
        };
        drawState.computeParticleSystems.set(id, record);
      } else if (record.system) {
        record.system.entry = entry;
      }
      if (record && record.system) {
        records.push(record);
      }
    }
    for (const [id, record] of drawState.computeParticleSystems.entries()) {
      if (!activeIds.has(id)) {
        if (record && record.system && typeof record.system.dispose === "function") {
          record.system.dispose();
        }
        drawState.computeParticleSystems.delete(id);
      }
    }
    return records;
  }

  function updateComputeParticleSystems(drawState: any, device: any, entries: any, encoder: any, timeSeconds: any) {
    var currentTime = Number.isFinite(timeSeconds) ? timeSeconds : 0;
    var deltaTime = drawState.lastComputeParticleTimeSeconds == null
      ? 0
      : Math.max(0, Math.min(0.1, currentTime - drawState.lastComputeParticleTimeSeconds));
    drawState.lastComputeParticleTimeSeconds = currentTime;
    var records = syncComputeParticleSystems(drawState, device, entries);
    for (var i = 0; i < records.length; i++) {
      if (records[i].system && typeof records[i].system.update === "function") {
        records[i].system.update(device, encoder, deltaTime, currentTime);
      }
    }
    return records;
  }
