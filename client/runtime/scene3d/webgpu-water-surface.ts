  // Draws the pool, the water surface and the caustics.
  // getWaterPoolPipeline: builtin-only now. The hand-written
  // data-prop-authored pool pipeline tier (entry.poolVertexWGSL/
  // poolFragmentWGSL) has been retired -- the pool pass resolves
  // Selena-primary (see sceneWaterPoolUsesSelena/getWaterPoolSelenaDraw in
  // drawWaterPoolEntries below) falling through to this builtin
  // waterPoolVertexModule/waterPoolFragmentModule
  // (SCENE_WATER_POOL_*_SOURCE) pipeline as the last-resort safety net.
  // system/forceBuiltin are accepted (unused) to keep existing call sites
  // stable.
  function getWaterPoolPipeline(system: any, forceBuiltin: any, waterState: any, device: any) {
    var sampleCount = Math.max(1, Math.floor(waterState.pipeState.activeSampleCount || 1));
    var cacheKey = ["pool", waterState.pipeState.targetFormat, sampleCount].join("\x00");
    var cached = waterState.waterPoolPipelineCache[cacheKey];
    if (cached) return cached;
    var record = {
      pipeline: wgpuCreateValidatedPipeline(device, "render", {
        label: "gosx-water-pool-pass",
        layout: waterState.waterPoolPipelineLayout,
        vertex: { module: waterState.waterPoolVertexModule, entryPoint: "vertexMain", buffers: [] },
        fragment: {
          module: waterState.waterPoolFragmentModule,
          entryPoint: "fragmentMain",
          targets: [{ format: waterState.pipeState.targetFormat }],
        },
        primitive: { topology: "triangle-list", cullMode: "back" },
        multisample: { count: sampleCount },
        depthStencil: {
          format: "depth24plus",
          depthWriteEnabled: true,
          depthCompare: "less-equal",
        },
      }),
      authored: false,
      authoredVertex: false,
      authoredFragment: false,
      failed: false,
    };
    waterState.waterPoolPipelineCache[cacheKey] = record;
    return record;
  }

  function drawWaterPoolEntries(renderPass: any, records: any, frameBindGroup: any, waterState: any, device: any) {
    var roundedPoolVertexCount = 44 * 9;
    var stats = {
      waterPoolPasses: 0,
      waterPoolDrawCalls: 0,
      waterPoolDrawVertices: 0,
      waterPoolTileTextureLoaded: 0,
      waterPoolTileTextureFallbacks: 0,
      waterPoolTileTexturePending: 0,
      waterPoolTileTextureFailed: 0,
      waterAuthoredPoolPasses: 0,
      waterAuthoredPoolVertexPasses: 0,
      waterAuthoredPoolFragmentPasses: 0,
      waterAuthoredPoolFallbacks: 0,
      // Proof-of-concept: pool pass routed through the generic
      // descriptor-driven Selena WebGPU render path instead of the
      // hand-written waterPool*WGSL pipeline. See sceneWaterPoolUsesSelena /
      // getWaterPoolSelenaDraw above. Every other pass is unaffected.
      waterSelenaPoolPasses: 0,
      waterSelenaPoolFallbacks: 0,
    };
    if (!renderPass || !Array.isArray(records) || records.length === 0 || !frameBindGroup) return stats;
    renderPass.setBindGroup(0, frameBindGroup);
    var frameGroupBound = true;
    var activePipeline = null;
    for (var i = 0; i < records.length; i++) {
      var system = records[i] && records[i].system;
      if (!system) continue;
      var entry = system.entry || {};
      if (entry.renderPool === false || entry.poolPass === false) continue;
      var rounded = wgpuSceneWaterPoolShapeRounded(entry) && sceneNumber(entry.cornerRadius, 0) > 0.0001;

      if (sceneWaterPoolUsesSelena(entry, rounded)) {
        var selenaDraw = getWaterPoolSelenaDraw(system, entry, waterState, device);
        if (selenaDraw) {
          if (selenaDraw.pipeline !== activePipeline) {
            renderPass.setPipeline(wgpuRequirePipeline(selenaDraw.pipeline));
            activePipeline = selenaDraw.pipeline;
          }
          // The generic Selena pipeline layout has exactly ONE bind group
          // (group 0 carries mvp/params/textures/state together -- see
          // sceneSelenaBindGroupLayout), unlike the hand-written pool
          // pipeline's two groups (0=frame, 1=material). Overwriting group
          // 0 here is why frameGroupBound is tracked and restored below
          // before any subsequent hand-written-path draw in this loop.
          renderPass.setBindGroup(0, selenaDraw.bindGroup);
          frameGroupBound = false;
          // pool.sel now ports the rounded-corner geometry too, exactly
          // like the hand-written path's `vertexCount` below: the box
          // shape only ever needs 30 vertices, but the rounded vertex()
          // branch indexes up to roundedPoolVertexCount (44*9 = 396), so a
          // rounded pass must draw that many for every index the shader
          // branches on to actually be issued.
          var selenaVertexCount = rounded ? roundedPoolVertexCount : 30;
          renderPass.draw(selenaVertexCount);
          stats.waterPoolPasses += 1;
          stats.waterPoolDrawCalls += 1;
          stats.waterPoolDrawVertices += selenaVertexCount;
          stats.waterSelenaPoolPasses += 1;
          if (system.waterPoolTileLoaded) {
            stats.waterPoolTileTextureLoaded += 1;
          } else if (system.waterPoolTileRequested) {
            stats.waterPoolTileTextureFallbacks += 1;
            if (system.waterPoolTilePending) stats.waterPoolTileTexturePending += 1;
            if (system.waterPoolTileFailed) stats.waterPoolTileTextureFailed += 1;
          }
          continue;
        }
        stats.waterSelenaPoolFallbacks += 1;
        // Fall through to the hand-written path below (e.g. Selena pipeline
        // validation failed, or a live resource wasn't ready yet).
      }

      if (!frameGroupBound) {
        renderPass.setBindGroup(0, frameBindGroup);
        frameGroupBound = true;
        activePipeline = null;
      }
      var pipelineRecord = getWaterPoolPipeline(system, undefined, waterState, device);
      if (!pipelineRecord || !pipelineRecord.pipeline) continue;
      if (pipelineRecord.pipeline !== activePipeline) {
        renderPass.setPipeline(wgpuRequirePipeline(pipelineRecord.pipeline));
        activePipeline = pipelineRecord.pipeline;
      }
      var vertexCount = rounded ? roundedPoolVertexCount : 30;
      var bindGroup = getWaterPoolBindGroupCached(system, waterState, device);
      if (!bindGroup) continue;
      renderPass.setBindGroup(1, bindGroup);
      renderPass.draw(vertexCount);
      stats.waterPoolPasses += 1;
      stats.waterPoolDrawCalls += 1;
      stats.waterPoolDrawVertices += vertexCount;
      if (pipelineRecord.authored) stats.waterAuthoredPoolPasses += 1;
      if (pipelineRecord.authoredVertex) stats.waterAuthoredPoolVertexPasses += 1;
      if (pipelineRecord.authoredFragment) stats.waterAuthoredPoolFragmentPasses += 1;
      if (pipelineRecord.failed) stats.waterAuthoredPoolFallbacks += 1;
      if (system.waterPoolTileLoaded) {
        stats.waterPoolTileTextureLoaded += 1;
      } else if (system.waterPoolTileRequested) {
        stats.waterPoolTileTextureFallbacks += 1;
        if (system.waterPoolTilePending) stats.waterPoolTileTexturePending += 1;
        if (system.waterPoolTileFailed) stats.waterPoolTileTextureFailed += 1;
      }
    }
    return stats;
  }

  // getWaterRenderPipeline: builtin-only now. The hand-written
  // data-prop-authored surface pipeline tier (entry.surfaceVertexWGSL/
  // surfaceFragmentWGSL/surfaceBelowFragmentWGSL) has been retired -- each
  // surface side resolves Selena-primary (see sceneWaterSurfaceUsesSelena/
  // sceneWaterSurfaceBelowUsesSelena/getWaterSurfaceSelenaDraw/
  // getWaterSurfaceBelowSelenaDraw in drawWaterSurfaceSide below) falling
  // through to this builtin waterRenderVertexModule/waterRenderFragmentModule/
  // waterRenderBelowFragmentModule (SCENE_WATER_RENDER_*_SOURCE) pipeline as
  // the last-resort safety net. system/forceBuiltin are accepted (unused) to
  // keep existing call sites stable.
  function getWaterRenderPipeline(system: any, surfaceSide: any, forceBuiltin: any, waterState: any, device: any) {
    var sampleCount = Math.max(1, Math.floor(waterState.pipeState.activeSampleCount || 1));
    var side = surfaceSide === "below" ? "below" : "above";
    var cacheKey = [side, "alpha", sampleCount, waterState.pipeState.targetFormat].join("\x00");
    var cached = waterState.waterRenderPipelineCache.get(cacheKey);
    if (cached && cached.pipeline) return cached;
    var vertexModule = waterState.waterRenderVertexModule;
    var fragmentModule = side === "below" ? waterState.waterRenderBelowFragmentModule : waterState.waterRenderFragmentModule;
    var descriptor = {
      label: side === "below" ? "gosx-water-render-below" : "gosx-water-render-above",
      layout: waterState.waterRenderPipelineLayout,
      vertex: { module: vertexModule, entryPoint: "vertexMain", buffers: [] as any },
      fragment: {
        module: fragmentModule,
        entryPoint: "fragmentMain",
        targets: [{ format: waterState.pipeState.targetFormat, blend: wgpuBlendState("alpha") }],
      },
      primitive: { topology: "triangle-list", cullMode: side === "below" ? "back" : "front" },
      multisample: { count: sampleCount },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: "less-equal",
      },
    };
    var pipeline = wgpuCreateValidatedPipeline(device, "render", descriptor);
    var record = { pipeline: pipeline, authored: false, authoredVertex: false, failed: false, pending: false };
    waterState.waterRenderPipelineCache.set(cacheKey, record);
    return record;
  }

  function drawWaterSurfaceSide(renderPass: any, records: any, frameBindGroup: any, side: any, stats: any, camera: any, waterState: any, device: any) {
    renderPass.setBindGroup(0, frameBindGroup);
    // frameGroupBound tracks whether group 0 currently holds frameBindGroup
    // or a Selena material bind group (the generic Selena pipeline layout
    // has exactly ONE bind group, unlike the hand-written surface pipeline's
    // two groups: 0=frame, 1=material -- see drawWaterPoolEntries' identical
    // pattern/comment).
    var frameGroupBound = true;
    var activePipeline = null;
    for (var i = 0; i < records.length; i++) {
      var system = records[i] && records[i].system;
      if (!system || system.vertexCount <= 0) continue;
      var entry = system.entry || {};

      var usesSelena = side === "below" ? sceneWaterSurfaceBelowUsesSelena(entry) : sceneWaterSurfaceUsesSelena(entry);
      if (usesSelena) {
        var selenaDraw = side === "below"
          ? getWaterSurfaceBelowSelenaDraw(system, entry, camera, waterState, device)
          : getWaterSurfaceSelenaDraw(system, entry, camera, waterState, device);
        if (selenaDraw) {
          writeWaterObjectTextureMatrices(system, waterState, waterState.uniformState, device);
          if (selenaDraw.pipeline !== activePipeline) {
            renderPass.setPipeline(wgpuRequirePipeline(selenaDraw.pipeline));
            activePipeline = selenaDraw.pipeline;
          }
          renderPass.setBindGroup(0, selenaDraw.bindGroup);
          frameGroupBound = false;
          renderPass.draw(system.vertexCount);
          stats.waterDrawCalls += 1;
          stats.waterDrawVertices += system.vertexCount;
          stats.waterSurfaceMeshResolution = system.surfaceMeshResolution;
          stats.waterSelenaSurfacePasses += 1;
          if (system.waterSkyCubeLoaded) {
            stats.waterSkyCubeTextureLoaded += 1;
          } else if (system.waterSkyCubeRequested) {
            stats.waterSkyCubeTextureFallbacks += 1;
            if (system.waterSkyCubePending) stats.waterSkyCubeTexturePending += 1;
            if (system.waterSkyCubeFailed) stats.waterSkyCubeTextureFailed += 1;
          }
          if (side === "below") {
            stats.waterSurfaceBelowDrawCalls += 1;
            stats.waterSurfaceBelowDrawVertices += system.vertexCount;
          } else {
            stats.waterSurfaceAboveDrawCalls += 1;
            stats.waterSurfaceAboveDrawVertices += system.vertexCount;
          }
          continue;
        }
        stats.waterSelenaSurfaceFallbacks += 1;
        // Fall through to the hand-written path below.
      }

      if (!frameGroupBound) {
        renderPass.setBindGroup(0, frameBindGroup);
        frameGroupBound = true;
        activePipeline = null;
      }
      var pipelineRecord = getWaterRenderPipeline(system, side, undefined, waterState, device);
      if (!pipelineRecord || !pipelineRecord.pipeline) {
        if (pipelineRecord && pipelineRecord.pending) {
          stats.waterAuthoredSurfacePendingDrawCalls += 1;
        }
        if (pipelineRecord && pipelineRecord.failed) {
          stats.waterAuthoredSurfaceFallbacks += 1;
          stats.waterAuthoredSurfaceFallbackReason = waterState.waterAuthoredSurfacePipelineLastError;
        }
        pipelineRecord = getWaterRenderPipeline(null, side, true, waterState, device);
      }
      if (!pipelineRecord || !pipelineRecord.pipeline) continue;
      writeWaterObjectTextureMatrices(system, waterState, waterState.uniformState, device);
      if (pipelineRecord.pipeline !== activePipeline) {
        renderPass.setPipeline(wgpuRequirePipeline(pipelineRecord.pipeline));
        activePipeline = pipelineRecord.pipeline;
      }
      if (pipelineRecord.authored) {
        stats.waterAuthoredSurfaceSystems += 1;
        stats.waterAuthoredSurfaceDrawCalls += 1;
      }
      if (pipelineRecord.authoredVertex) {
        stats.waterAuthoredSurfaceVertexDrawCalls += 1;
      }
      if (pipelineRecord.failed) {
        stats.waterAuthoredSurfaceFallbacks += 1;
        stats.waterAuthoredSurfaceFallbackReason = waterState.waterAuthoredSurfacePipelineLastError;
      }
      var bindGroup = getWaterRenderBindGroupCached(system, waterState, device);
      renderPass.setBindGroup(1, bindGroup);
      renderPass.draw(system.vertexCount);
      stats.waterDrawCalls += 1;
      stats.waterDrawVertices += system.vertexCount;
      if (system.waterSkyCubeLoaded) {
        stats.waterSkyCubeTextureLoaded += 1;
      } else if (system.waterSkyCubeRequested) {
        stats.waterSkyCubeTextureFallbacks += 1;
        if (system.waterSkyCubePending) stats.waterSkyCubeTexturePending += 1;
        if (system.waterSkyCubeFailed) stats.waterSkyCubeTextureFailed += 1;
      }
      if (side === "below") {
        stats.waterSurfaceBelowDrawCalls += 1;
        stats.waterSurfaceBelowDrawVertices += system.vertexCount;
      } else {
        stats.waterSurfaceAboveDrawCalls += 1;
        stats.waterSurfaceAboveDrawVertices += system.vertexCount;
      }
    }
  }
  function renderPoolCaustics(encoder: any, system: any, waterState: any, device: any): any { var result: any = renderWaterCausticsPass(encoder, system, waterState, device); system.wake?.focus(encoder, result && result.passes || 0); return result; }
  function drawWaterSystemEntries(renderPass: any, records: any, frameBindGroup: any, camera: any, waterState: any, device: any) {
    var stats = {
      waterDrawCalls: 0,
      waterDrawEntries: 0,
      waterDrawVertices: 0,
      waterSurfaceMeshResolution: 0,
      waterSurfaceAboveDrawCalls: 0,
      waterSurfaceAboveDrawVertices: 0,
      waterSurfaceBelowDrawCalls: 0,
      waterSurfaceBelowDrawVertices: 0,
      waterAuthoredSurfaceSystems: 0,
      waterAuthoredSurfaceDrawCalls: 0,
      waterAuthoredSurfaceVertexDrawCalls: 0,
      waterAuthoredSurfacePendingDrawCalls: 0,
      waterAuthoredSurfaceFallbacks: 0,
      waterAuthoredSurfaceFallbackReason: "",
      waterSkyCubeTextureLoaded: 0,
      waterSkyCubeTextureFallbacks: 0,
      waterSkyCubeTexturePending: 0,
      waterSkyCubeTextureFailed: 0,
      // Surface pass routed through the generic descriptor-driven Selena
      // WebGPU render path. See sceneWaterSurfaceUsesSelena/
      // getWaterSurfaceSelenaDraw above.
      waterSelenaSurfacePasses: 0,
      waterSelenaSurfaceFallbacks: 0,
    };
    if (!Array.isArray(records) || records.length === 0) return stats;
    for (var i = 0; i < records.length; i++) {
      var system = records[i] && records[i].system;
      if (system && system.vertexCount > 0) stats.waterDrawEntries += 1;
    }
    // A heightfield has no overhangs: from a camera clearly above or below
    // its zero plane only one face can contribute. Previously both sides
    // submitted the full tessellated grid and relied on face culling after
    // vertex processing. That doubled the water vertex load precisely when
    // compound objects (for example a glTF duck) also needed optical work.
    // Keep both sides only in the narrow surface crossing band.
    var waterCamera = sceneRenderCamera(camera);
    var cameraY = sceneNumber(waterCamera && waterCamera.y, 0);
    if (cameraY >= -0.025) drawWaterSurfaceSide(renderPass, records, frameBindGroup, "above", stats, camera, waterState, device);
    if (cameraY <= 0.025) drawWaterSurfaceSide(renderPass, records, frameBindGroup, "below", stats, camera, waterState, device); for (var wakeRecord of records) stats.waterDrawCalls += wakeRecord.system?.wake?.drawFoam(renderPass, frameBindGroup) || 0; return stats;
  }
  function renderWaterCausticsPass(encoder: any, system: any, waterState: any, device: any) {
    if (!encoder || !system || !system.causticsView) {
      return { passes: 0, authored: false, failed: false, sourceBytes: 0, selena: 0, selenaFallback: 0 };
    }
    var entry = system.entry || {};
    // Caustics pass routed through the generic descriptor-driven Selena
    // WebGPU render path. See sceneWaterCausticsUsesSelena/
    // getWaterCausticsSelenaDraw above. Falls through to the hand-written
    // waterCausticsPipeline path below when Selena isn't usable (e.g. WGSL
    // validation rejection, memoized as a failure by getSelenaPipeline).
    var selenaFallback = 0;
    if (sceneWaterCausticsUsesSelena(entry)) {
      var selenaDraw = getWaterCausticsSelenaDraw(system, entry, waterState, device);
      if (selenaDraw) {
        var selenaPass = encoder.beginRenderPass({
          label: "gosx-water-caustics-pass",
          colorAttachments: [{
            view: system.causticsView,
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          }],
        });
        selenaPass.setPipeline(wgpuRequirePipeline(selenaDraw.pipeline));
        selenaPass.setBindGroup(0, selenaDraw.bindGroup);
        // Selena caustics projects the same authored water topology as the
        // visible surface, matching the reference's tessellated light grid.
        selenaPass.draw(system.vertexCount);
        selenaPass.end();
        return { passes: 1, authored: false, failed: false, sourceBytes: 0, selena: 1, selenaFallback: 0 };
      }
      selenaFallback = 1;
    }
    if (!waterState.waterCausticsPipeline) {
      return { passes: 0, authored: false, failed: false, sourceBytes: 0, selena: 0, selenaFallback: selenaFallback };
    }
    // Falls through here only when Selena isn't usable: builtin
    // waterCausticsPipeline (SCENE_WATER_CAUSTICS_FRAGMENT_SOURCE) is the
    // last-resort safety-net fallback now that the hand-written
    // data-prop-authored caustics pipeline tier has been retired.
    var pipeline = waterState.waterCausticsPipeline;
    var pass = encoder.beginRenderPass({
      label: "gosx-water-caustics-pass",
      colorAttachments: [{
        view: system.causticsView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      }],
    });
    pass.setPipeline(wgpuRequirePipeline(pipeline));
    pass.setBindGroup(0, system.wake ? system.wake.group("caustics", function() { return createWaterCausticsBindGroup(system, system.wake.buffer, waterState, device); }) : system.causticsBindGroups[system.activeIndex]);
    pass.draw(3);
    pass.end();
    return { passes: 1, authored: false, failed: false, sourceBytes: 0, selena: 0, selenaFallback: selenaFallback };
  }
