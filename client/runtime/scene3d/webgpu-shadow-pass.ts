  // Instance culling and the WebGPU shadow pass.
  // Cull before drawing. WebGPU depth [0,1] puts the near plane in row 2.
  function wgpuHasExplicitGeometryBounds(m: any): boolean {
    var p = m.vertices && m.vertices.positions, k = m.kind;
    if (p && typeof p.length === "number" && p.length >= 3) return true;
    if (k === "box") return Number.isFinite(m.width) && m.width > 0 && Number.isFinite(m.height) && m.height > 0 && Number.isFinite(m.depth) && m.depth > 0;
    if (k === "plane") return Number.isFinite(m.width) && m.width > 0 && Number.isFinite(m.depth) && m.depth > 0;
    if (k === "sphere") return Number.isFinite(m.radius) && m.radius > 0;
    if (k === "cylinder" || k === "cone") return Number.isFinite(m.height) && m.height > 0 && (Number.isFinite(m.radius) && m.radius > 0 || Number.isFinite(m.radiusTop) && m.radiusTop >= 0 || Number.isFinite(m.radiusBottom) && m.radiusBottom > 0);
    return (k === "torus" || k === "torusknot") && Number.isFinite(m.radius) && m.radius > 0 && Number.isFinite(m.tube) && m.tube > 0;
  }

  function updateInstancedCullSystems(drawState: any, device: any, instancedMeshes: any, encoder: any, vp: any) {
    const systems = drawState.instancedCullSystems;
    if (!instancedMeshes?.length) {
      if (systems.size) { systems.forEach((rec: any) => rec?.system?.dispose?.()); systems.clear(); }
      drawState.lastCullSurvivors = null;
      return systems;
    }
    const cullApi = typeof window !== "undefined" ? window.__gosx_scene3d_api : null;
    const createCullFn = cullApi?.createSceneInstancedCullSystem, sigFn = cullApi?.cullSystemSignature;
    var planes = extractFrustumPlanesJS(vp);
    var activeIds = new Set();
    const fingerprintFn = cullApi?.sceneInstanceTransformFingerprint, maxScaleFn = cullApi?.sceneInstancedMaxTransformScale;

    for (var i = 0; i < instancedMeshes.length; i++) {
      var mesh = instancedMeshes[i];
      if (!mesh || mesh.cullBackend === "cpu" || mesh.cullBackend === "none" || webGPUGPUDrivenHost(drawState, device).owns(mesh)) continue;
      var wgsl = (typeof mesh.cullKernelWGSL === "string" && mesh.cullKernelWGSL.trim()) ? mesh.cullKernelWGSL.trim() : null;
      if (!createCullFn || (!wgsl && !webGPUBuiltinCullEligible(mesh))) continue;

      var meshId = (typeof mesh.id === "string" && mesh.id) ? mesh.id : ("mesh-" + i);
      activeIds.add(meshId);
      var instanceCount = instancedMeshCount(mesh);
      var transforms = mesh.transforms;
      var transformData = instancedMeshTransformData(drawState, device, mesh, instanceCount);
      if (!transformData) continue;
      var geom = getInstancedGeometry(drawState, device, mesh);
      var useIndexed = !wgsl && wgpuInstancedIndicesValidCached(geom);

      // Matrix-input culling reads the exact buffer the direct, shadow, and
      // render paths bind. Route changes therefore never create another upload.
      var meta = wgpuCullTransformMeta(mesh, transforms, systems.get(meshId), wgsl, instanceCount, fingerprintFn);
      var transformBuffer = !wgsl ? ensureInstancedTransformGPUBuffer(drawState, device, mesh, transformData, "gosx.cull.input", meta.forceUpload) : null;
      var sig = (sigFn ? sigFn(mesh) : "") + (useIndexed ? "|idx" : "") + (!wgsl && transformBuffer ? "|matrix:" + transformBuffer.size : "");
      var existing = drawState.instancedCullSystems.get(meshId);
      if (!existing || existing.signature !== sig) {
        existing?.system?.dispose?.();
        var system = createCullFn(device, mesh, { fallbackRadius: webGPUInstancedCullRadius(mesh), indexed: useIndexed, matrixInput: !wgsl,
          matrixBuffer: !wgsl ? transformBuffer : null });
        existing = { system: system, signature: sig, denseDirect: false };
        systems.set(meshId, existing);
      }

      var sys = existing?.system;
      if (!sys?.matrixInput && !sys?.isReady()) continue;
      var ownedRev = meta.ownedTransformRev;
      var fingerprint = meta.fingerprint;
      if (ownedRev !== null && existing.uploadedTransforms !== transforms) existing.generation = (existing.generation || 0) + 1;
      if (ownedRev !== null && existing === meta.prev) existing.generation = meta.gen;
      var records: any = existing.recordScratch || transformData, recoloured = !sys.matrixInput && existing.uploadedColors !== mesh.colors;
      var contentsChanged = fingerprint !== null
        ? existing.uploadedFingerprint !== fingerprint
        : existing.uploadedTransforms !== transforms;
      // Unowned arrays mutated in place keep their identity, so meta.forceUpload re-sends them.
      if (transforms && instanceCount > 0 && (contentsChanged || recoloured)) {
        var tf = (transforms instanceof Float32Array) ? transforms : new Float32Array(transforms);
        var live = instanceCount * 16;
        if (sys.matrixInput && tf.length >= live) records = tf.length === live ? tf : tf.subarray(0, live);
        else records = wgpuCullRecords(existing, tf, instanceCount, instancedMeshColorData(drawState, device, mesh, instanceCount));
        existing.uploadedTransforms = transforms;
        existing.uploadedFingerprint = fingerprint;
        // New colours under the same transforms: the system must not skip the upload.
        if (recoloured && existing.uploadedColors) fingerprint = null;
        existing.uploadedColors = mesh.colors;
        existing.maxInstanceScale = !sys.usesBuiltinKernel && maxScaleFn && transforms ? maxScaleFn(transforms, instanceCount) : 1;
      }

      var vertexCount = useIndexed ? geom.indexCount : wgpuInstancedCullVertexCount(geom);
      var radius = webGPUInstancedCullRadius(mesh);
      // The CPU all-visible check is a useful shortcut only for extremely large
      // draws with bounds derived from explicit geometry or dimensions. Smaller
      // cull-eligible meshes still take the GPU path, even when visible.
      var denseDirect = !wgsl && instanceCount >= 4096 && wgpuHasExplicitGeometryBounds(mesh) &&
        wgpuDenseDirectEligible(mesh, webGPUGPUDrivenHost(drawState, device), instancedMeshMaterial(mesh, drawState.cullMaterials || []), drawState) &&
        sys.allInsideFrustum?.(planes, transformData, instanceCount, radius, fingerprint);
      existing.denseDirect = !!denseDirect;
      if (!denseDirect) {
        sys.update(device, encoder, planes, vertexCount, records, instanceCount, { transformFingerprint: fingerprint, maxInstanceScale: existing.maxInstanceScale, inputAlreadyUploaded: !!sys.matrixInput });
      }
    }

    drawState.instancedCullSystems.forEach((rec: any, id: any) => {
      if (!activeIds.has(id)) { rec?.system?.dispose?.(); drawState.instancedCullSystems.delete(id); }
    });
    if (typeof window !== "undefined" && window.__gosx_scene3d_cull_telemetry === true) {
      drawState.cullTelemetryFrameCount += 1;
      var survivorSnapshot: any = {}, wantReadback = drawState.cullTelemetryFrameCount >= 30;
      if (wantReadback) drawState.cullTelemetryFrameCount = 0;
      drawState.instancedCullSystems.forEach((rec: any, id: any) => {
        if (!rec?.system?.isReady()) return;
        rec.system.pollSurvivors?.();
        survivorSnapshot[id] = { instanceCount: rec.system.instanceCount || 0, survivors: rec.system.lastSurvivors };
        if (wantReadback) rec.system.requestSurvivorReadback?.(encoder);
      });
      drawState.lastCullSurvivors = JSON.stringify(survivorSnapshot);
    } else drawState.lastCullSurvivors = null;
    return drawState.instancedCullSystems;
  }

  // The shadow arena keeps a CPU mirror of its GPU buffer (zeros for a new buffer, as on the GPU): a caster whose
  // light * model matrix is unchanged writes nothing, and changed ones go up in runs (wgpuWriteDirtyRuns).
  function wgpuShadowArenaStage(drawState: any) {
    var stage = drawState._shadowArenaStage;
    if (!stage || stage.buffer !== drawState.shadowFrameBuffer) {
      var floats = new Float32Array(drawState.shadowFrameBufferCapacity * drawState.shadowFrameBufferStride / 4);
      stage = drawState._shadowArenaStage = { buffer: drawState.shadowFrameBuffer, floats: floats, words: new Uint32Array(floats.buffer), slots: [], bytes: [], count: 0 };
    }
    return stage;
  }
  function wgpuShadowArenaSet(drawState: any, byteOffset: number, matrix: any) {
    var stage = wgpuShadowArenaStage(drawState), at = byteOffset / 4, changed = false;
    for (var i = 0; i < 16; i++) {
      var before = stage.words[at + i];
      stage.floats[at + i] = matrix[i];
      if (stage.words[at + i] !== before) changed = true;
    }
    if (changed) { stage.slots[stage.count] = byteOffset / drawState.shadowFrameBufferStride; stage.bytes[stage.count++] = 64; }
  }
  function wgpuShadowArenaFlush(drawState: any, device: any) {
    var stage = drawState._shadowArenaStage;
    if (!stage || !stage.count) return;
    // Slots are claimed in ascending order: the light's base matrix, then its casters.
    wgpuWriteDirtyRuns(device, stage.buffer, stage.floats, drawState.shadowFrameBufferStride, stage.slots, stage.bytes, stage.count, true);
    stage.count = 0;
  }

  function ensureShadowFrameBufferCapacity(drawState: any, device: any, matrixCount: any) {
    var required = Math.max(1, Math.floor(sceneNumber(matrixCount, 1)));
    if (drawState.shadowFrameBuffer && drawState.shadowFrameBufferCapacity >= required) {
      return true;
    }
    var capacity = Math.max(1, drawState.shadowFrameBufferCapacity);
    while (capacity < required) capacity *= 2;
    destroyRendererGPUResource(drawState.shadowFrameBuffer);
    drawState.shadowFrameBuffer = device.createBuffer({
      size: capacity * drawState.shadowFrameBufferStride,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    drawState.shadowFrameBufferCapacity = capacity;
    return Boolean(drawState.shadowFrameBuffer);
  }

  // Return the number of skin or morph shadow draws, or -1 for other objects.
  function drawSharedBufferShadowCaster(drawState: any, device: any, pass: any, shadowBG: any, baseMatrixOffset: any, sp: any, shadowState: any, obj: any) {
    var skinnedBuffer = null, morphRecord = null, reflected = false;
    if (webGPUObjectIsSkinned(obj)) {
      skinnedBuffer = obj._gosxWGPUElioSkinOutputBuffer; reflected = sceneWebGPUObjectReflected(obj);
      if (!skinnedBuffer) return 0;
    } else {
      morphRecord = webGPUObjectComputedMorphDrawRecord(obj);
      if (!morphRecord) return -1;
    }
    var casterMat = shadowState.materials?.[sceneNumber(obj.materialIndex, 0)];
    var cutoff = drawState.gpuRes ? wgpuShadowMaterialAlphaCutoff(casterMat) : 0;
    var alphaPipe = cutoff > 0 && webGPUBindPBRObjectAttribute(drawState.meshState, device, pass, shadowState.pbrBuffers, { slot: 1, source: "uvs", components: 2 }, obj, obj.vertexOffset, obj.vertexCount)
      ? getShadowAlphaCutoutPipeline(drawState.pipeState, device, reflected) : null;
    var alphaBG = alphaPipe ? wgpuShadowAlphaCutoutBindGroup(drawState, device, casterMat, cutoff) : null;
    bindShadowCasterPipeline(drawState, device, pass, shadowState, sceneWebGPUPipelineKind(reflected, alphaBG ? "shadow-alpha" : "static"), alphaBG ? alphaPipe : reflected ? getShadowPipeline(drawState.pipeState, device, true) : sp, alphaBG);
    pass.setBindGroup(0, shadowBG, [baseMatrixOffset]);
    if (skinnedBuffer) pass.setVertexBuffer(0, skinnedBuffer);
    else if (!webGPUBindComputedMorphBuffer(pass, 0, morphRecord.positionBuffer, obj.vertexCount, 3)) return 0;
    var indexCount = webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj);
    if (indexCount > 0) pass.drawIndexed(indexCount);
    else pass.draw(obj.vertexCount);
    return 1;
  }

  function applyShadowPassViewport(pass: any, shadowResource: any) {
    if (!shadowResource || !shadowResource.viewport) return;
    var vp = shadowResource.viewport;
    if (typeof pass.setViewport === "function") pass.setViewport(vp.x, vp.y, vp.width, vp.height, 0, 1);
    if (typeof pass.setScissorRect === "function") pass.setScissorRect(vp.x, vp.y, vp.width, vp.height);
  }

  function bindShadowCasterPipeline(drawState: any, device: any, pass: any, shadowState: any, pipelineKey: string, pipeline: any, alphaBG: any) {
    if (shadowState.pipeline !== pipelineKey) {
      pass.setPipeline(wgpuRequirePipeline(pipeline));
      shadowState.pipeline = pipelineKey;
    }
    if (alphaBG) pass.setBindGroup(1, alphaBG);
  }

  function drawRetainedShadowCaster(drawState: any, device: any, pass: any, shadowState: any, lightMatrix: any, obj: any, opts: any) {
    var reflected = sceneWebGPUObjectReflected(obj);
    var alphaCutoff = drawState.gpuRes ? wgpuShadowMaterialAlphaCutoff(opts.casterMat) : 0;
    var alphaPipe = alphaCutoff > 0 && webGPUBindRetainedMeshAttribute(drawState.meshState, device, pass, 1, obj, "uvs", 2)
      ? getShadowAlphaCutoutPipeline(drawState.pipeState, device, reflected) : null;
    var alphaBG = alphaPipe ? wgpuShadowAlphaCutoutBindGroup(drawState, device, opts.casterMat, alphaCutoff) : null;
    if (alphaPipe && alphaBG) {
      bindShadowCasterPipeline(drawState, device, pass, shadowState, sceneWebGPUPipelineKind(reflected, "shadow-alpha"), alphaPipe, alphaBG);
    } else {
      bindShadowCasterPipeline(drawState, device, pass, shadowState, sceneWebGPUPipelineKind(reflected, "static"), getShadowPipeline(drawState.pipeState, device, reflected), null);
    }
    if (!webGPUBindRetainedMeshAttribute(drawState.meshState, device, pass, 0, obj, "positions", 3)) return false;
    var casterIndexCount = webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj);
    var casterMatrix = lightMatrix;
    if (obj.modelMatrix && obj.modelMatrix.length >= 16) {
      if (!drawState._shadowCombinedMatrixScratch) drawState._shadowCombinedMatrixScratch = new Float32Array(16);
      sceneMat4MultiplyInto(drawState._shadowCombinedMatrixScratch, lightMatrix, obj.modelMatrix);
      casterMatrix = drawState._shadowCombinedMatrixScratch;
    }
    var casterMatrixOffset = opts.matrixSlot * drawState.shadowFrameBufferStride;
    wgpuShadowArenaSet(drawState, casterMatrixOffset, casterMatrix);
    pass.setBindGroup(0, opts.shadowBG, [casterMatrixOffset]);
    if (casterIndexCount > 0) pass.drawIndexed(casterIndexCount); else pass.draw(obj.vertexCount);
    return true;
  }

  function drawStaticShadowCaster(drawState: any, device: any, pass: any, sp: any, shadowState: any, obj: any, pbrBuffers: any, opts: any) {
    var alphaCutoff = drawState.gpuRes ? wgpuShadowMaterialAlphaCutoff(opts.casterMat) : 0;
    var alphaPipe = alphaCutoff > 0 && pbrBuffers && pbrBuffers.uvs && webGPUBindSceneMeshVertexBuffer(pass, 1, pbrBuffers.uvs, obj.vertexOffset, obj.vertexCount)
      ? getShadowAlphaCutoutPipeline(drawState.pipeState, device, false) : null;
    var alphaBG = alphaPipe ? wgpuShadowAlphaCutoutBindGroup(drawState, device, opts.casterMat, alphaCutoff) : null;
    if (alphaPipe && alphaBG) {
      bindShadowCasterPipeline(drawState, device, pass, shadowState, "shadow-alpha", alphaPipe, alphaBG);
    } else {
      bindShadowCasterPipeline(drawState, device, pass, shadowState, "static", sp, null);
    }
    pass.setBindGroup(0, opts.shadowBG, [opts.baseMatrixOffset]);
    if (!webGPUBindSceneMeshVertexBuffer(pass, 0, pbrBuffers && pbrBuffers.positions, obj.vertexOffset, obj.vertexCount)) return 0;
    pass.draw(obj.vertexCount);
    return 1;
  }

  // renderShadowPass draws the casters into one map, or into one tile of the
  // atlas, and returns the draws. Whether the map is due in this frame is the
  // caller's decision (wgpuHoldShadowSlot).
  function renderShadowPass(drawState: any, device: any, encoder: any, lightMatrix: any, bundle: any, shadowResource: any, pbrBuffers: any) {
    var shadowPassDescriptor: any = {
      colorAttachments: [],
      depthStencilAttachment: {
        view: shadowResource.view,
        depthLoadOp: shadowResource.viewport?.loadOp || "clear",
        depthClearValue: 1.0,
        depthStoreOp: "store",
      },
    };
    var shadowStamps = gpuPassTimestampWrites(drawState.timingState, "shadow");
    if (shadowStamps) shadowPassDescriptor.timestampWrites = shadowStamps;
    var pass = encoder.beginRenderPass(shadowPassDescriptor);
    applyShadowPassViewport(pass, shadowResource);
    try {
      const draw = (target: any) => wgpuDrawShadowCasters(drawState, device, target, lightMatrix, bundle, shadowResource, pbrBuffers);
      if (!shadowResource.bundleOwner || shadowResource.viewport) return draw(pass);
      let count = 0;
      const size = (bundle.meshObjects?.length || 0) + (bundle.instancedMeshes?.length || 0);
      wgpuDrawOpaqueRun(shadowResource.bundleOwner, pass, "gosx-shadow-" + shadowResource.arenaSlot, size, "depth24plus", (target: any) => { count = draw(target)!; });
      return count;
    } finally {
      // A pending pipeline can submit the commands already recorded in this pass.
      wgpuShadowArenaFlush(drawState, device);
      pass.end();
    }
  }

  function wgpuDrawShadowCasters(drawState: any, device: any, pass: any, lightMatrix: any, bundle: any, shadowResource: any, pbrBuffers: any) {
    var sp = getShadowPipeline(drawState.pipeState, device);
    if (!sp) return;
    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    // Each light owns a base matrix followed by its retained caster matrices.
    // Reserve both regions before encoding so the second light cannot grow
    // or destroy the shared arena before this frame's single submission.
    var baseSlot = Math.max(0, Math.floor(sceneNumber(shadowResource.arenaSlot, sceneNumber(shadowResource.lightSlot, 0)))) * (objects.length + 1);
    var baseMatrixOffset = baseSlot * drawState.shadowFrameBufferStride;
    if (!ensureShadowFrameBufferCapacity(drawState, device, Math.max(sceneNumber(shadowResource.arenaSlots, 2) * (objects.length + 1), baseSlot + objects.length + 1))) return;
    wgpuShadowArenaSet(drawState, baseMatrixOffset, lightMatrix);
    var shadowBG = wgpuShadowFrameBindGroup(device, drawState.shadowFrameBindGroups, drawState.pipeState.shadowBindGroupLayout, drawState.shadowFrameBuffer);
    pass.setBindGroup(0, shadowBG, [baseMatrixOffset]);
    var shadowState = { pipeline: "", pbrBuffers, materials: bundle.materials }, retainedShadowMatrixSlot = baseSlot + 1, casterDraws = 0;
    var materials = Array.isArray(bundle && bundle.materials) ? bundle.materials : [];
    // The static layer pass draws only the static casters, and the cascade passes
    // leave them out while that layer holds a map (shadowResource.skipStatic).
    var staticLayer = shadowResource.staticLayer === true, skipStatic = shadowResource.skipStatic === true;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (obj && drawState?.deformableSkipIds?.has(obj.id)) continue;
      if (staticLayer ? !sceneShadowIsStaticCaster(obj) : (!obj || (obj.shadowCulled !== undefined ? obj.shadowCulled : obj.viewCulled) || !obj.castShadow || (skipStatic && sceneShadowIsStaticCaster(obj)))) continue;
      if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0 || obj._crowdBatch === true || obj._crowdSkin) continue;
      var casterMat = materials[sceneNumber(obj.materialIndex, 0)] || null;
      var authoredDraws = wgpuDrawAuthoredShadowCaster(drawState, device, pass, casterMat, obj, { lightMatrix, pbrBuffers, shadowBG, matrixSlot: retainedShadowMatrixSlot, slot: baseSlot });
      if (authoredDraws >= 0) {
        // It binds its own pipeline, and it may bind its own group 0.
        retainedShadowMatrixSlot++; casterDraws += authoredDraws; shadowState.pipeline = "";
        pass.setBindGroup(0, shadowBG, [baseMatrixOffset]);
        continue;
      }
      var sharedBufferDraws = drawSharedBufferShadowCaster(drawState, device, pass, shadowBG, baseMatrixOffset, sp, shadowState, obj);
      if (sharedBufferDraws >= 0) { casterDraws += sharedBufferDraws; continue; }
      if (obj.retainedGeometry && obj.directVertices) {
        if (drawRetainedShadowCaster(drawState, device, pass, shadowState, lightMatrix, obj, { casterMat, matrixSlot: retainedShadowMatrixSlot++, shadowBG })) casterDraws++;
        continue;
      }
      casterDraws += drawStaticShadowCaster(drawState, device, pass, sp, shadowState, obj, pbrBuffers, { shadowBG, baseMatrixOffset, casterMat });
    }

    if (staticLayer) return casterDraws;
    pass.setBindGroup(0, shadowBG, [baseMatrixOffset]);
    var lightSlot = Math.floor(sceneNumber(shadowResource.lightSlot, 0));
    webGPUCrowdHost(drawState, device).drawShadow(pass, lightSlot);
    drawInstancedShadowMeshes(drawState, device, pass, bundle, lightSlot); if (drawState?.deformableHost?.hasActive()) { pass.setBindGroup(0, shadowBG, [baseMatrixOffset]); casterDraws += drawState.deformableHost.drawShadows(pass, lightMatrix, drawState, device); }
    casterDraws += drawState.proceduralGeometry?.drawShadow?.(pass, lightMatrix, baseSlot) ?? 0;
    casterDraws += wgpuDrawShadowGround(drawState, device, pass, bundle, shadowBG, baseMatrixOffset);
    return casterDraws;
  }
