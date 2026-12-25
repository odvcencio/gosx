  // Draws lines, surfaces, points and board labels with WebGPU.
  function colorPrimitiveOwner(drawState: any, name: any) {
    if (!drawState.screenLineOwner[name]) drawState.screenLineOwner[name] = {};
    return drawState.screenLineOwner[name];
  }

  function drawColorPrimitive(drawState: any, device: any, renderPass: any, entry: any, frameBindGroup: any) {
    if (!entry || !entry.vertexCount) return false;
    var owner = entry.owner || colorPrimitiveOwner(drawState, entry.name || "primitive");
    var positions = toSceneFloat32Array(entry.positions);
    var colors = toSceneFloat32Array(entry.colors);
    var materials = entry.materials ? toSceneFloat32Array(entry.materials) : fallbackMaterialData(owner, entry.vertexCount);
    var vertexCount = primitiveVertexCount(positions, colors, materials, entry.vertexCount);
    if (vertexCount <= 0) return false;

    var blend = entry.blend === "alpha" || entry.blend === "additive" ? entry.blend : "opaque";
    var topology = entry.topology === "triangle-list" ? "triangle-list" : "line-list";
    var depthWrite = typeof entry.depthWrite === "boolean" ? entry.depthWrite : linePassDepthWrite(blend);
    renderPass.setPipeline(wgpuRequirePipeline(getSceneColorPipeline(drawState.pipeState, drawState.gpuRes, device, entry.space === "clip" ? "clip" : "world", topology, blend, depthWrite)));
    renderPass.setBindGroup(0, frameBindGroup);
    renderPass.setVertexBuffer(0, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUPrimitivePositions", positions, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(1, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUPrimitiveColors", colors, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(2, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUPrimitiveMaterials", materials, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.draw(vertexCount);
    return true;
  }

  function webGPUWorldLinePasses(drawState: any, bundle: any) {
    if (!hasWorldLineData(bundle)) return [];
    if (typeof buildSceneWorldDrawPlan === "function") {
      if (!drawState.worldDrawScratch && typeof createSceneWorldDrawScratch === "function") {
        drawState.worldDrawScratch = createSceneWorldDrawScratch();
      }
      var drawPlan = buildSceneWorldDrawPlan(bundle, drawState.worldDrawScratch);
      if (drawPlan) {
        return [
          { name: "world-static-opaque", owner: drawPlan, positions: drawPlan.staticOpaquePositions, colors: drawPlan.staticOpaqueColors, materials: drawPlan.staticOpaqueMaterials, vertexCount: drawPlan.staticOpaqueVertexCount, blend: "opaque", space: "world", topology: "line-list" },
          { name: "world-dynamic-opaque", owner: drawPlan, positions: drawPlan.dynamicOpaquePositions, colors: drawPlan.dynamicOpaqueColors, materials: drawPlan.dynamicOpaqueMaterials, vertexCount: drawPlan.dynamicOpaqueVertexCount, blend: "opaque", space: "world", topology: "line-list" },
          { name: "world-alpha", owner: drawPlan.alphaPositions ? drawPlan : null, positions: drawPlan.alphaPositions, colors: drawPlan.alphaColors, materials: drawPlan.alphaMaterials, vertexCount: drawPlan.alphaVertexCount, blend: "alpha", space: "world", topology: "line-list", depthWrite: false },
          { name: "world-additive", owner: drawPlan.additivePositions ? drawPlan : null, positions: drawPlan.additivePositions, colors: drawPlan.additiveColors, materials: drawPlan.additiveMaterials, vertexCount: drawPlan.additiveVertexCount, blend: "additive", space: "world", topology: "line-list", depthWrite: false },
        ];
      }
    }
    var vertexCount = Math.max(0, Math.floor(sceneNumber(bundle.worldVertexCount, 0)));
    return [{
      name: "world-fallback",
      owner: bundle,
      positions: bundle.worldPositions,
      colors: bundle.worldColors,
      materials: fallbackMaterialData(bundle, vertexCount),
      vertexCount: vertexCount,
      blend: "alpha",
      space: "world",
      topology: "line-list",
      depthWrite: false,
    }];
  }

  function drawWorldLineEntries(drawState: any, device: any, renderPass: any, entries: any, passName: any, frameBindGroup: any) {
    var drew = false;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || entry.blend !== passName) continue;
      drew = drawColorPrimitive(drawState, device, renderPass, entry, frameBindGroup) || drew;
    }
    return drew;
  }

  function webGPUThickLineRecord(drawState: any, bundle: any, canvas: any) {
    if (!webGPUHasThickWorldLines(bundle) || !webGPUCanUseThickWorldLines(bundle)) return null;
    if (!bundle.worldPositions || !bundle.worldColors) return null;
    if (!drawState.thickLineScratch && typeof createSceneThickLineScratch === "function") {
      drawState.thickLineScratch = createSceneThickLineScratch();
    }
    if (!drawState.thickLineScratch || typeof expandSceneThickLineIntoScratch !== "function") return null;
    var segmentCount = webGPUWorldLineSegmentCount(bundle);
    if (segmentCount <= 0) return null;
    var usedSegments = expandSceneThickLineIntoScratch(
      drawState.thickLineScratch,
      bundle.worldPositions,
      bundle.worldColors,
      bundle.worldLineWidths,
      bundle.worldLinePasses,
      segmentCount, bundle, canvas.width / (canvas.clientWidth || canvas.width || 1)
    );
    if (usedSegments <= 0) return null;
    return {
      scratch: drawState.thickLineScratch,
      usedVerts: usedSegments * 4,
      owner: drawState.thickLineOwner,
    };
  }

  function drawThickWorldLineEntries(drawState: any, device: any, renderPass: any, record: any, passName: any, frameBindGroup: any) {
    var scratch = record && record.scratch;
    var usedVerts = record && record.usedVerts || 0;
    if (!scratch || usedVerts <= 0) return false;
    var indexData = thickLinePassIndexData(record, passName);
    if (!indexData || indexData.count <= 0) return false;
    var owner = record.owner || drawState.thickLineOwner;
    var blend = passName === "alpha" || passName === "additive" ? passName : "opaque";
    renderPass.setPipeline(wgpuRequirePipeline(getThickLinePipeline(drawState.pipeState, drawState.gpuRes, device, blend, linePassDepthWrite(blend))));
    renderPass.setBindGroup(0, frameBindGroup);
    renderPass.setVertexBuffer(0, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUThickLinePositionA", scratch.positionsA.subarray(0, usedVerts * 3), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(1, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUThickLinePositionB", scratch.positionsB.subarray(0, usedVerts * 3), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(2, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUThickLineColorA", scratch.colorsA.subarray(0, usedVerts * 4), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(3, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUThickLineColorB", scratch.colorsB.subarray(0, usedVerts * 4), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(4, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUThickLineSide", scratch.sides.subarray(0, usedVerts), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(5, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUThickLineEndpoint", scratch.endpoints.subarray(0, usedVerts), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(6, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, "_gosxWGPUThickLineWidth", scratch.widths.subarray(0, usedVerts), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
    renderPass.setVertexBuffer(7, wgpuCachedTrackedBuffer(drawState.meshState, device, owner, scratch.dashed ? "_gosxWGPUThickLineDash" : "_gosxWGPUThickLineSolid", scratch.dashed ? scratch.dashes.subarray(0, usedVerts * 2) : scratch.solid, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, scratch.dashed));
    var indexBuffer = wgpuCachedTrackedBuffer(drawState.meshState, device, owner, indexData.slot, indexData.data, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, true);
    renderPass.setIndexBuffer(indexBuffer, indexData.data.BYTES_PER_ELEMENT === 4 ? "uint32" : "uint16");
    renderPass.drawIndexed(indexData.count);
    return true;
  }

  function drawScreenLines(drawState: any, device: any, renderPass: any, bundle: any, frameBindGroup: any) {
    if (!hasScreenLineData(bundle)) return false;
    var vertexCount = Math.max(0, Math.floor(sceneNumber(bundle.vertexCount, 0)));
    return drawColorPrimitive(drawState, device, renderPass, {
      name: "screen-lines",
      owner: bundle,
      positions: screenLinePositionData(bundle),
      colors: bundle.colors,
      materials: fallbackMaterialData(bundle, vertexCount),
      vertexCount: vertexCount,
      blend: "alpha",
      space: "clip",
      topology: "line-list",
      depthWrite: false,
    }, frameBindGroup);
  }

  function drawSurfaceEntries(drawState: any, device: any, renderPass: any, bundle: any, materials: any, passName: any, frameBindGroup: any) {
    var entries = surfaceEntries(bundle, passName);
    if (!entries.length) return false;
    var blend = passName === "alpha" || passName === "additive" ? passName : "opaque";
    renderPass.setPipeline(wgpuRequirePipeline(getSurfacePipeline(drawState.pipeState, device, blend, blend === "opaque")));
    renderPass.setBindGroup(0, frameBindGroup);
    var drew = false;
    for (var i = 0; i < entries.length; i++) {
      var surface = entries[i];
      var mat = materials[sceneNumber(surface.materialIndex, 0)] || null;
      var positions = toSceneFloat32Array(surface.positions);
      var uvs = toSceneFloat32Array(surface.uv);
      var vertexCount = Math.min(Math.floor(positions.length / 3), Math.floor(uvs.length / 2), Math.max(0, Math.floor(sceneNumber(surface.vertexCount, 0))));
      if (vertexCount <= 0) continue;
      renderPass.setBindGroup(1, createMaterialBindGroup(drawState.uniformState, drawState.gpuRes, drawState.meshState, device, mat, false, surface), [0]);
      renderPass.setVertexBuffer(0, wgpuCachedTrackedBuffer(drawState.meshState, device, surface, "_gosxWGPUSurfacePositions", positions, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
      renderPass.setVertexBuffer(1, wgpuCachedTrackedBuffer(drawState.meshState, device, surface, "_gosxWGPUSurfaceUVs", uvs, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true));
      renderPass.draw(vertexCount);
      drew = true;
    }
    return drew;
  }

  function resolveWebGPUSampleCount(drawState: any, bundle: any) {
    var requested = sceneNumber(bundle && (bundle.msaaSamples != null ? bundle.msaaSamples : bundle.sampleCount), sceneNumber(drawState.rendererOptions.msaaSamples, 0));
    if (requested <= 1 && (drawState.rendererOptions.antialias === true || sceneBool(bundle && bundle.antialias, false) || sceneBool(bundle && bundle.msaa, false))) {
      requested = 4;
    }
    if (requested >= 4) return 4;
    return 1;
  }

  // Points drawing (instanced billboard quads)

  function drawPointsEntries(drawState: any, device: any, pass: any, bundle: any, cam: any, timeSeconds: any) {
    var stats = webGPUEmptyPointDrawStats();
    var pointsArray = Array.isArray(bundle.points) ? bundle.points : [];
    if (pointsArray.length === 0) return stats;

    var env = bundle.environment || {};
    var fogDensity = sceneNumber(env.fogDensity, 0);
    var fogColorRGBA = sceneColorRGBA(env.fogColor, [0.5, 0.5, 0.5, 1]);

    var _pm = drawState._pMats || (drawState._pMats = [new Float32Array(16), new Float32Array(16), new Float32Array(16)]);
    var _pointsModelMat = _pm[0], _pointsTilt = _pm[1];
    var _pointsSpin = _pm[2];

    for (var i = 0; i < pointsArray.length; i++) {
      var entry = pointsArray[i];
      var count = sceneNumber(entry.count, 0);
      if (count <= 0) {
        stats.pointSkippedEmpty += 1;
        continue;
      }

      // Compute model matrix (same logic as WebGL2 backend).
      var px = sceneNumber(entry.x, 0);
      var py = sceneNumber(entry.y, 0);
      var pz = sceneNumber(entry.z, 0);
      var rx = sceneNumber(entry.rotationX, 0);
      var ry = sceneNumber(entry.rotationY, 0);
      var rz = sceneNumber(entry.rotationZ, 0);
      var hasSpin = sceneNumber(entry.spinX, 0) !== 0 || sceneNumber(entry.spinY, 0) !== 0 || sceneNumber(entry.spinZ, 0) !== 0;

      if (hasSpin) {
        var spx = sceneNumber(entry.spinX, 0) * timeSeconds;
        var spy = sceneNumber(entry.spinY, 0) * timeSeconds;
        var spz = sceneNumber(entry.spinZ, 0) * timeSeconds;
        sceneEulerMatrixInto(_pointsSpin, spx, spy, spz, 0, 0, 0);
        sceneEulerMatrixInto(_pointsTilt, rx, ry, rz, px, py, pz);
        sceneMat4MultiplyInto(_pointsModelMat, _pointsTilt, _pointsSpin);
      } else {
        sceneEulerMatrixInto(_pointsModelMat, rx, ry, rz, px, py, pz);
      }

      var pointsModelMat = sceneWebGPUPointModelMatrix(entry, _pointsTilt, _pointsModelMat);

      // Build PointsUniforms buffer.
      // Layout: mat4x4f(64) + vec4 defaultColorAndSize(16) +
      // vec4u flags(16) + vec4 params(16) + vec4 fogColor(16) = 128.
      drawState.pointsUniformScratchF.fill(0);
      var puF = drawState.pointsUniformScratchF, puU = drawState.pointsUniformScratchU;
      puF.set(pointsModelMat, 0);
      var defaultColorRGBA = sceneColorRGBA(entry.color, [1, 1, 1, 1]), fogOn = fogDensity > 0 ? 1 : 0;
      puF[16] = defaultColorRGBA[0]; puF[17] = defaultColorRGBA[1]; puF[18] = defaultColorRGBA[2];
      puF[19] = sceneNumber(entry.size, 1);
      puU[22] = entry.attenuation ? 1 : 0; puU[23] = scenePointStyleCode(entry.style);
      puF[24] = clamp01(sceneNumber(entry.opacity, 1)); puF[25] = fogOn; puF[26] = fogDensity; puF[27] = sceneNumber(entry.maxPixelSize, 0);
      puF[28] = fogColorRGBA[0]; puF[29] = fogColorRGBA[1]; puF[30] = fogColorRGBA[2]; puF[31] = sceneNumber(entry.minPixelSize, 0);
      const toF32 = (raw: any, minLen: number) => raw && (Array.isArray(raw) || sceneIsNumericTypedArray(raw)) && raw.length >= minLen ? (raw instanceof Float32Array ? raw : new Float32Array(raw)) : null;
      if (!entry._cachedPos) entry._cachedPos = toF32(entry.positions, count * 3);
      if (!entry._cachedSizes) entry._cachedSizes = toF32(entry.sizes, count);
      var rawColors = entry.colors;
      if (!entry._cachedColors && rawColors && (Array.isArray(rawColors) || sceneIsNumericTypedArray(rawColors)) && rawColors.length >= count) {
        if (Array.isArray(rawColors) && typeof rawColors[0] === "string") {
          entry._cachedColors = new Float32Array(count * 4);
          for (var ci = 0; ci < count; ci++) entry._cachedColors.set(sceneColorRGBA(rawColors[ci], [1, 1, 1, 1]), ci * 4);
        } else if (rawColors.length >= count * 4) {
          entry._cachedColors = new Float32Array(rawColors);
        } else if (rawColors.length >= count * 3) {
          entry._cachedColors = new Float32Array(count * 4);
          for (var ci2 = 0; ci2 < count; ci2++) entry._cachedColors.set([rawColors[ci2 * 3], rawColors[ci2 * 3 + 1], rawColors[ci2 * 3 + 2], 1], ci2 * 4);
        }
      }

      if (!entry._cachedPos) {
        stats.pointSkippedNoPositions += 1;
        continue;
      }

      var hasSizes = !!entry._cachedSizes;
      var hasColors = !!entry._cachedColors;
      puU[20] = hasColors ? 1 : 0;
      puU[21] = hasSizes ? 1 : 0;

      var pointsUniformBuffer = ensurePointsUniformGPUBuffer(drawState.meshState, device, entry, puF);

      // Build particle instance vertex buffer.
      // Each particle: vec3f position(12) + f32 size(4) + vec4f color(16) = 32 bytes.
      var particleData = ensurePointsParticleData(entry, count, hasSizes, hasColors, defaultColorRGBA);
      var pointsParticleBuffer = ensurePointsParticleVertexGPUBuffer(drawState.meshState, device, entry, particleData);

      // Select pipeline: authored (async-validated) when shader fields present,
      // else builtin instanced-vertex pipeline.
      var blendMode = typeof entry.blendMode === "string" ? entry.blendMode.toLowerCase() : "";
      var depthWrite = entry.depthWrite !== false;
      var validBlend = blendMode === "additive" || blendMode === "alpha" ? blendMode : "opaque";

      // Truthiness only — the pipeline builder trims and validates once,
      // memoized on the entry. Trimming ~6 KB WGSL strings here allocated
      // per layer per frame.
      var hasAuthoredWGSL = (typeof entry.customVertexWGSL === "string" && entry.customVertexWGSL) &&
                            (typeof entry.customFragmentWGSL === "string" && entry.customFragmentWGSL);
      var layerID = entry.id || ("points-" + i);
      var authoredResource = hasAuthoredWGSL && !drawState.pointsAuthoredLayerFailed.get(layerID)
        ? buildAuthoredPointsVertexPipelineAsync(drawState, device, entry, validBlend, depthWrite, layerID)
        : null;
      var useAuthored = authoredResource && !authoredResource.failed && !authoredResource.pending && authoredResource.pipeline;

      var pointsBG = wgpuCachedBindGroup(device, entry, "_gosxWGPUPointsUniformBG", drawState.pointsUniformBindGroupLayout, [{ binding: 0, resource: { buffer: pointsUniformBuffer } }]);
      if (useAuthored) {
        var userUnifBG = wgpuCachedBindGroup(device, entry, "_gosxWGPUPointsUserUniformBG", drawState.pointsAuthoredUserUniformBGL, [{ binding: 0, resource: { buffer: ensurePointsAuthoredUserUniformBuffer(drawState, device, entry, "_gosxWGPUPointsUserUniform", entry.customUniforms, entry.shaderLayout) } }]);
        pass.setPipeline(wgpuRequirePipeline(authoredResource.pipeline));
        pass.setVertexBuffer(0, pointsParticleBuffer);
        pass.setBindGroup(1, userUnifBG); pass.setBindGroup(2, pointsBG);
      } else {
        pass.setPipeline(wgpuRequirePipeline(getPointsVertexPipeline(drawState.pipeState, device, validBlend, depthWrite)));
        pass.setVertexBuffer(0, pointsParticleBuffer);
        pass.setBindGroup(1, createMaterialBindGroup(drawState.uniformState, drawState.gpuRes, drawState.meshState, device, null, false, drawState.gpuRes.defaultMaterialOwner), [0]);
        pass.setBindGroup(2, pointsBG);
      }
      pass.draw(6, count);
      stats.pointDrawEntries += 1; stats.pointDrawInstances += count; stats.pointDrawCalls += 1;
      if (useAuthored) { stats.pointAuthoredDrawEntries += 1; stats.pointAuthoredDrawInstances += count; stats.pointAuthoredDrawCalls += 1; }
    }
    return stats;
  }

  function drawComputeParticleEntries(drawState: any, device: any, pass: any, records: any[], environment: any, timeSeconds: number) {
    var stats = {
      computeParticleDrawEntries: 0,
      computeParticleDrawInstances: 0,
      computeParticleDrawCalls: 0,
      computeParticleAuthoredDrawEntries: 0,
      computeParticleAuthoredDrawInstances: 0,
      computeParticleAuthoredDrawCalls: 0,
      computeParticleAuthoredCandidateEntries: 0,
      computeParticleAuthoredPendingEntries: 0,
      computeParticleAuthoredFailedEntries: 0,
      computeParticleSkippedNotReady: 0,
      computeParticleSkippedEmpty: 0,
    };
    if (!Array.isArray(records) || records.length === 0) return stats;

    var env = environment || {};
    var fogDensity = sceneNumber(env.fogDensity, 0);
    var fogColorRGBA = sceneColorRGBA(env.fogColor, [0.5, 0.5, 0.5, 1]);
    var _computeModelMat = new Float32Array(16);
    var _computeTilt = new Float32Array(16);
    var _computeSpin = new Float32Array(16);

    for (var i = 0; i < records.length; i++) {
      var record = records[i];
      var system = record && record.system;
      if (!system || !system.renderBuffer || system.count <= 0) {
        stats.computeParticleSkippedEmpty += 1;
        continue;
      }
      if (typeof system.isReady === "function" && !system.isReady()) {
        stats.computeParticleSkippedNotReady += 1;
        continue;
      }

      var entry = system.entry && typeof system.entry === "object" ? system.entry : {};
      var material = entry.material && typeof entry.material === "object" ? entry.material : {};
      var emitter = entry.emitter && typeof entry.emitter === "object" ? entry.emitter : {};

      wgpuComputeParticleModelMatrix(emitter, timeSeconds, _computeModelMat, _computeTilt, _computeSpin);

      var puF = wgpuComputeParticlePointsUniforms(drawState.pointsUniformScratchF, drawState.pointsUniformScratchU, entry, material, _computeTilt, _computeModelMat, fogDensity, fogColorRGBA);

      var blendMode = typeof material.blendMode === "string" ? material.blendMode.toLowerCase() : "";
      var validBlend = blendMode === "additive" || blendMode === "alpha" ? blendMode : "opaque";
      var depthWrite = entry.depthWrite === true || (validBlend === "opaque" && entry.depthWrite !== false);

      // Authored render path: check for renderVertexWGSL/renderFragmentWGSL
      // on the entry. Truthiness only — the pipeline builder trims and
      // validates once, memoized on the entry.
      var hasAuthoredRender = (typeof entry.renderVertexWGSL === "string" && entry.renderVertexWGSL) &&
                              (typeof entry.renderFragmentWGSL === "string" && entry.renderFragmentWGSL);
      var pointsUniformBuffer = ensurePointsUniformGPUBuffer(drawState.meshState, device, system, puF);
      var cpSystemID = (entry && typeof entry.id === "string") ? entry.id : ("cp-" + i);
      if (hasAuthoredRender) {
        stats.computeParticleAuthoredCandidateEntries += 1;
      }
      if (hasAuthoredRender && drawState.pointsAuthoredLayerFailed.get(cpSystemID)) {
        stats.computeParticleAuthoredFailedEntries += 1;
      }
      var cpAuthoredResource = hasAuthoredRender && !drawState.pointsAuthoredLayerFailed.get(cpSystemID)
        ? buildAuthoredParticleRenderPipelineAsync(drawState, device, entry, validBlend, depthWrite, cpSystemID)
        : null;
      if (cpAuthoredResource && cpAuthoredResource.pending) {
        stats.computeParticleAuthoredPendingEntries += 1;
      }
      var useCPAuthored = cpAuthoredResource && !cpAuthoredResource.failed && !cpAuthoredResource.pending && cpAuthoredResource.pipeline;
      if (!useCPAuthored && drawState.pipeState.selectiveBloom) continue; // the builtin sprite has one target
      var pointsBG = wgpuCachedBindGroup(device, system, "_gosxWGPUCPPointsBG", drawState.pointsBindGroupLayout, [
        { binding: 0, resource: { buffer: pointsUniformBuffer } }, { binding: 1, resource: { buffer: system.renderBuffer } },
      ]);
      if (useCPAuthored) {
        pass.setPipeline(wgpuRequirePipeline(cpAuthoredResource.pipeline));
        var userKey = "_gosxWGPUCPRenderUserUniform";
        var userBuffer = ensurePointsAuthoredUserUniformBuffer(drawState, device, system, userKey, entry.renderUniforms, entry.renderShaderLayout);
        pass.setBindGroup(1, wgpuCachedBindGroup(device, system, userKey + "BG", drawState.pointsAuthoredUserUniformBGL, [{ binding: 0, resource: { buffer: userBuffer } }]));
        stats.computeParticleAuthoredDrawEntries += 1; stats.computeParticleAuthoredDrawInstances += system.count; stats.computeParticleAuthoredDrawCalls += 1;
      } else {
        pass.setPipeline(wgpuRequirePipeline(getPointsPipeline(drawState.pipeState, device, validBlend, depthWrite)));
        pass.setBindGroup(1, createMaterialBindGroup(drawState.uniformState, drawState.gpuRes, drawState.meshState, device, null, false, drawState.gpuRes.defaultMaterialOwner), [0]);
      }
      pass.setBindGroup(2, pointsBG); pass.draw(6, system.count);
      stats.computeParticleDrawEntries += 1; stats.computeParticleDrawInstances += system.count; stats.computeParticleDrawCalls += 1;
    }
    return stats;
  }

  // Board labels use the BoardText Selena material. Keep the WGSL and layout in sync
  // with boardTextWGSL and boardTextShaderLayout in render/boardgpu/board_text.go.
  var BOARD_TEXT_WGSL = "struct Uniforms {\n  mvp : mat4x4<f32>,\n  normalMatrix : mat3x3<f32>,\n  textColor : vec3<f32>,\n};\n@group(0) @binding(0) var<uniform> u : Uniforms;\n\n@group(0) @binding(1) var atlas : texture_2d<f32>;\n@group(0) @binding(2) var atlasSampler : sampler;\n\nstruct VertexInput {\n  @location(0) position : vec3<f32>,\n  @location(1) uv : vec2<f32>,\n};\n\nstruct VertexOutput {\n  @builtin(position) position : vec4<f32>,\n  @location(0) vUv : vec2<f32>,\n};\n\n@vertex\nfn vertexMain(in : VertexInput) -> VertexOutput {\n  var out : VertexOutput;\n  out.vUv = in.uv;\n  out.position = (u.mvp * vec4<f32>(in.position, 1.0));\n  return out;\n}\n\n@fragment\nfn fragmentMain(in : VertexOutput) -> @location(0) vec4<f32> {\n  let coverage = textureSample(atlas, atlasSampler, in.vUv).a;\n  return vec4<f32>(u.textColor.r, u.textColor.g, u.textColor.b, coverage);\n}\n";

  // Retain only the WebGPU vertex attributes, uniform block, textures and material.
  var BOARD_TEXT_LAYOUT = {
    material: "BoardText",
    attributes: [
      { name: "position", type: "vec3", location: 0 },
      { name: "uv", type: "vec2", location: 1 },
    ],
    uniformBlock: {
      size: 128,
      fields: [
        { name: "mvp", type: "mat4", offset: 0, size: 64 },
        { name: "normalMatrix", type: "mat3", offset: 64, size: 48 },
        { name: "textColor", type: "vec3", offset: 112, size: 12 },
      ],
      defaults: [{ name: "textColor", type: "vec3", values: [0.902, 0.929, 0.953] }],
    },
    textures: [{ name: "atlas", wgsl: { group: 0, textureBinding: 1, samplerBinding: 2 } }],
    wgsl: { group: 0, binding: 0 },
  };

  // A synthetic Selena "material" object so the BoardText draw reuses the exact
  // pipeline path (getSelenaPipeline) that BoardFill rects use. textColor is
  // overwritten per-label before the bind group is built.
  var boardTextMaterial = {
    shaderBackend: "selena",
    customVertexWGSL: BOARD_TEXT_WGSL,
    customFragmentWGSL: BOARD_TEXT_WGSL,
    shaderLayout: BOARD_TEXT_LAYOUT,
    customUniforms: { textColor: [0.902, 0.929, 0.953] },
  };

  // Per-font glyph atlas cache. Key = CSS font string. Each entry holds the
  // uploaded GPUTexture/view, atlas pixel dims, font ascent/descent (CSS px),
  // and a glyph map char → { u0,v0,u1,v1, w (cell width CSS px), advance CSS px }.

  // Key GPU buffers by label id. A pan or zoom replaces every JS label record.

  // Cache a white atlas with coverage in alpha. Return null without canvas rasterization.
  function ensureBoardGlyphAtlas(drawState: any, device: any, font: any, chars: any) {
    var entry = drawState.boardGlyphAtlases.get(font);
    var needed = "";
    for (var ci = 0; ci < chars.length; ci++) {
      var ch = chars[ci];
      if (entry && entry.glyphs[ch]) continue;
      if (needed.indexOf(ch) === -1) needed += ch;
    }
    if (entry && needed === "") return entry;
    if (typeof OffscreenCanvas === "undefined" && typeof document === "undefined") return null;

    // Union of previously-cached chars + newly needed ones (rebuild whole atlas).
    var allChars = needed;
    if (entry) {
      for (var k in entry.glyphs) {
        if (entry.glyphs.hasOwnProperty(k) && allChars.indexOf(k) === -1) allChars += k;
      }
    }
    if (allChars === "") return entry || null;

    var sizePx = parseBoardFontSizePx(font);
    var pad = 2;
    var measureCanvas = boardCreateCanvas(8, 8);
    if (!measureCanvas) return null;
    var mctx: any = measureCanvas.getContext("2d");
    // Need a real text-capable 2D context. The node test harness's fake
    // context lacks fillText/measureText, so glyph rasterization degrades to
    // null there (no GPU text) — the documented node-harness behavior; the
    // DOM-overlay label path still runs unaffected.
    if (!mctx || typeof mctx.fillText !== "function" || typeof mctx.measureText !== "function") return null;
    mctx.font = font;
    mctx.textBaseline = "alphabetic";
    var mm = mctx.measureText("Mg");
    var ascent = (mm && mm.actualBoundingBoxAscent > 0) ? mm.actualBoundingBoxAscent : sizePx * 0.8;
    var descent = (mm && mm.actualBoundingBoxDescent > 0) ? mm.actualBoundingBoxDescent : sizePx * 0.2;
    var cellH = Math.ceil(ascent + descent) + pad * 2;

    // Lay glyphs left-to-right in a single row.
    var metrics = [];
    var totalW = 0;
    for (var gi = 0; gi < allChars.length; gi++) {
      var g = allChars[gi];
      var adv = mctx.measureText(g).width;
      var cellW = Math.ceil(adv) + pad * 2;
      metrics.push({ ch: g, advance: adv, x: totalW, w: cellW });
      totalW += cellW;
    }
    var atlasW = Math.max(1, totalW);
    var atlasH = Math.max(1, cellH);

    var atlasCanvas = boardCreateCanvas(atlasW, atlasH);
    if (!atlasCanvas) return null;
    var actx: any = atlasCanvas.getContext("2d");
    if (!actx) return null;
    actx.clearRect(0, 0, atlasW, atlasH);
    actx.font = font;
    actx.textBaseline = "alphabetic";
    actx.fillStyle = "#ffffff";
    var glyphs: any = {};
    for (var mi = 0; mi < metrics.length; mi++) {
      var me = metrics[mi];
      actx.fillText(me.ch, me.x + pad, pad + ascent);
      glyphs[me.ch] = {
        u0: me.x / atlasW,
        v0: 0,
        u1: (me.x + me.w) / atlasW,
        v1: 1,
        w: me.w,
        advance: me.advance,
      };
    }

    var texture = device.createTexture({
      size: [atlasW, atlasH, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture(
      { source: atlasCanvas },
      { texture: texture },
      [atlasW, atlasH]
    );
    if (entry && entry.texture && typeof entry.texture.destroy === "function") {
      entry.texture.destroy();
    }
    var built = {
      texture: texture,
      view: texture.createView(),
      width: atlasW,
      height: atlasH,
      ascent: ascent,
      descent: descent,
      pad: pad,
      glyphs: glyphs,
    };
    drawState.boardGlyphAtlases.set(font, built);
    return built;
  }

  // drawBoardLabels lays out one position+uv quad per glyph per label and draws
  // them through the BoardText Selena pipeline. Glyph world size = pixelSize /
  // zoom (camera.z) so on-screen text stays a constant pixel size regardless of
  // zoom — mirroring the line-width /zoom trick in render/boardgpu/boardgpu.go.
  // The frame MVP (scratchSelenaViewProjection, the same ortho2D MVP BoardFill
  // rects use) is consumed via sceneSelenaUniformData("mvp").
  function drawBoardLabels(drawState: any, device: any, pass: any, bundle: any, blendMode: any, depthWrite: any) {
    var labels = Array.isArray(bundle.labels) ? bundle.labels : [];
    if (!labels.length) return;
    var resource = (getSelenaPipeline as any)(drawState.pipeState, drawState.selenaState, device, boardTextMaterial, blendMode, depthWrite);
    if (!resource) return;

    var cam = bundle.camera || {};
    var zoom = (typeof cam.z === "number" && cam.z > 0) ? cam.z : 1;

    // Group labels by font so each distinct font hits one atlas.
    var byFont: Record<string, any[]> = Object.create(null);
    var fontOrder = [];
    for (var i = 0; i < labels.length; i++) {
      var lb = labels[i] || {};
      var fnt = (typeof lb.font === "string" && lb.font !== "") ? lb.font : "14px system-ui, sans-serif";
      if (!byFont[fnt]) { byFont[fnt] = []; fontOrder.push(fnt); }
      byFont[fnt].push(lb);
    }

    var pipelineSet = false, drawSlot = 0;
    for (var fi = 0; fi < fontOrder.length; fi++) {
      var font = fontOrder[fi];
      var group = byFont[font];
      var chars = "";
      for (var gi = 0; gi < group.length; gi++) {
        var t = String(group[gi].text == null ? "" : group[gi].text);
        for (var ti = 0; ti < t.length; ti++) {
          if (chars.indexOf(t[ti]) === -1) chars += t[ti];
        }
      }
      if (chars === "") continue;
      var atlas = ensureBoardGlyphAtlas(drawState, device, font, chars);
      if (!atlas) continue;

      // World units per CSS px (constant on-screen text → divide by zoom).
      var wpp = 1 / zoom;
      var ascentW = atlas.ascent * wpp;
      var descentW = atlas.descent * wpp;
      // The glyph ink sits `pad` px inside its atlas cell; shift the cell left
      // by that so the ink lands at the true pen advance (26b1 fillText parity).
      var padW = (atlas.pad || 0) * wpp;

      for (var li = 0; li < group.length; li++) {
        var label = group[li];
        var text = String(label.text == null ? "" : label.text);
        if (text === "") continue;
        var pos = label.position || {};
        var baseX = (typeof pos.x === "number" ? pos.x : 0);
        var baseY = (typeof pos.y === "number" ? pos.y : 0);

        var positions = [];
        var uvs = [];
        var penX = baseX;
        for (var c = 0; c < text.length; c++) {
          var glyph = atlas.glyphs[text[c]];
          if (!glyph) continue;
          var cellW = glyph.w * wpp;
          // Quad spans the glyph cell: vertically [baseline-descent, baseline+ascent].
          var x0 = penX - padW;
          var x1 = x0 + cellW;
          // The cell extends `pad` px beyond the ink ascent/descent (top & bottom),
          // so the quad must too — otherwise the coverage texels stretch.
          // Quad spans the glyph cell: vertically [baseline-descent, baseline
          // +ascent] in the board's +Y-up world. The atlas row 0 (v=0) is the
          // glyph top, so v=0 maps to yTop and v=1 to yBot — glyphs upright.
          var yTop = baseY + ascentW + padW;
          var yBot = baseY - descentW - padW;
          positions.push(
            x0, yBot, 0, x1, yBot, 0, x1, yTop, 0,
            x0, yBot, 0, x1, yTop, 0, x0, yTop, 0
          );
          uvs.push(
            glyph.u0, glyph.v1, glyph.u1, glyph.v1, glyph.u1, glyph.v0,
            glyph.u0, glyph.v1, glyph.u1, glyph.v0, glyph.u0, glyph.v0
          );
          penX += glyph.advance * wpp;
        }
        var vertexCount = positions.length / 3;
        if (vertexCount === 0) continue;

        // textColor uniform (default #e6edf3 → BoardText default), parsed to RGB.
        var rgba = sceneColorRGBA(
          (typeof label.color === "string" && label.color !== "") ? label.color : "#e6edf3",
          [0.902, 0.929, 0.953]
        );
        boardTextMaterial.customUniforms.textColor = [rgba[0], rgba[1], rgba[2]];

        // All three buffers are rewritten for each draw. A slot must be
        // unique across font groups within one pass, even for duplicate IDs.
        var ownerKey = drawSlot++;
        var owner = drawState.boardTextOwners.get(ownerKey);
        if (!owner) { owner = {}; drawState.boardTextOwners.set(ownerKey, owner); }
        var ms = drawState.meshState, vU = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST;
        var uniformData = sceneSelenaUniformData(boardTextMaterial, null, null, drawState.selenaState.frame);
        var uniformBuffer = wgpuCachedTrackedBuffer(ms, device, owner, "_gosxBoardTextUniform", uniformData, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, true);
        var posBuffer = wgpuCachedTrackedBuffer(ms, device, owner, "_gosxBoardTextPos", new Float32Array(positions), vU, true);
        var uvBuffer = wgpuCachedTrackedBuffer(ms, device, owner, "_gosxBoardTextUV", new Float32Array(uvs), vU, true);
        if (!uniformBuffer || !posBuffer || !uvBuffer) continue;
        var bindGroup = device.createBindGroup({ layout: resource.bindGroupLayout, entries: [
          { binding: 0, resource: { buffer: uniformBuffer } }, { binding: 1, resource: atlas.view }, { binding: 2, resource: drawState.gpuRes.linearSampler },
        ] });
        if (!pipelineSet) { pass.setPipeline(wgpuRequirePipeline(resource.pipeline)); pipelineSet = true; }
        pass.setBindGroup(0, bindGroup);
        pass.setVertexBuffer(0, posBuffer);
        pass.setVertexBuffer(1, uvBuffer);
        pass.draw(vertexCount);
      }
    }
  }

  // GPU picking wiring

  // The world-space mesh attribute record for the frame in flight. render()
  // sets it; the pick adapter reads it so the pick pass binds the very same
  // vertex buffer the main pass drew from.

  function ensureScenePicker(drawState: any, device: any) {
    if (drawState.scenePicker || !device) return drawState.scenePicker;
    drawState.scenePicker = createSceneWebGPUPicker(device, {
      viewProjection: function() { return drawState.uniformState.scratchSelenaViewProjection; },
      meshPositions: function() { return drawState.activePickMeshPositions && drawState.activePickMeshPositions.positions || null; },
      bindMeshPositions: function(pass: any, slot: any, record: any, vertexOffset: any, vertexCount: any, obj: any) {
        if (obj && obj.retainedGeometry) {
          return webGPUBindRetainedMeshAttribute(drawState.meshState, device, pass, slot, obj, "positions", 3);
        }
        return webGPUBindSceneMeshVertexBuffer(pass, slot, record, vertexOffset, vertexCount);
      },
      instancedGeometry: function(mesh: any) { return getInstancedGeometry(drawState, device, mesh); },
      instancedGeometryBuffer: function(geom: any, slot: any, data: any) { return ensureInstancedGeometryGPUBuffer(drawState, device, geom, slot, data); },
      instancedTransformBuffer: function(mesh: any, data: any) { return ensureInstancedTransformGPUBuffer(drawState, device, mesh, data); },
      instancedCount: instancedMeshCount,
      instancedTransforms: function(mesh: any, count: any) { return instancedMeshTransformData(drawState, device, mesh, count); },
      // Do NOT route pick failures through reportWebGPUFrameError. That
      // counter drives the mount watchdog that falls the whole scene back to
      // WebGL. A pick that cannot allocate must degrade picking alone.
      onError: function(message: any) { console.warn("[gosx] WebGPU pick unavailable:", message); },
    });
    return drawState.scenePicker;
  }

  // queuePick schedules one GPU pick. x, y, width, and height are pointer-
  // space values — pass the same numbers you pass sceneScreenToRay. The
  // callback receives a hit record shaped exactly like sceneRaycastPick's, or
  // null for background. It runs one to two frames later; nothing blocks.
  function queuePick(drawState: any, device: any, x: any, y: any, width: any, height: any, callback: any) {
    var picker = ensureScenePicker(drawState, device);
    if (!picker) {
      if (typeof callback === "function") callback(null);
      return false;
    }
    return picker.queuePick(x, y, width, height, callback);
  }
