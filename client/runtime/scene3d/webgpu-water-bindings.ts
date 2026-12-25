  // Uniform data and bind groups of the water passes.
  // sceneWaterManifestShaderSources/sceneWaterManifestShaderSourceStats/
  // sceneWaterShaderSourcesFromEntries/sceneHydrateWaterEntriesFromSources
  // remain as a generic bundle/manifest water-source diagnostic layer (they
  // still report on any of the 14 legacy hand-written WGSL field names that
  // happen to show up on a bundle/manifest entry). They are no longer
  // consulted to build/select a render or compute pipeline -- that "authored
  // data-prop WGSL" resolution tier (sceneWaterAuthoredShaderSource and the
  // per-pass sceneWaterAuthored*Pipeline builders) has been removed now that
  // every WebGPU water pass resolves Selena-primary -> builtin-fallback (see
  // getWaterPoolPipeline / getWaterRenderPipeline / renderWaterCausticsPass /
  // renderWaterObjectShadowPass / renderWaterObjectMeshShadowPass /
  // dispatchWaterComputeStage below).
  function sceneWaterManifestShaderSources(waterState: any, canvas: any) {
    if (waterState.waterManifestShaderSourcesByID && waterState.waterManifestShaderSourcesByID.size > 0) return waterState.waterManifestShaderSourcesByID;
    var mountSources = canvas && (canvas.__gosxScene3DWaterShaderSources || (canvas.parentNode && canvas.parentNode.__gosxScene3DWaterShaderSources));
    var published = mountSources || (typeof window !== "undefined" ? window.__gosx_scene3d_water_shader_sources_by_id : null);
    var doc = canvas && canvas.ownerDocument
      ? canvas.ownerDocument
      : (typeof window !== "undefined" && window.document
        ? window.document
        : (typeof document !== "undefined" ? document : null));
    var scan = doc && doc.querySelectorAll;
    var manifestScript = scan && doc.getElementById ? doc.getElementById("gosx-manifest") : null;
    // The bootstrap runtime publishes its manifest parse; reusing it skips a
    // re-parse, and on a page that opted into data-gosx-release the DOM text
    // is empty and the published parse is the only remaining copy.
    var manifestMemo = typeof window !== "undefined" ? window.__gosx_manifest : null;
    var scripts = scan ? (doc.scripts || doc.querySelectorAll("script")) : null;
    // The scan reads the manifest text (megabytes with a large crowd), so an empty result is kept too, until the
    // published map or its size, the manifest element or its parse, or the page's script count changes.
    var key = waterState.waterManifestScanKey, size = published && typeof published === "object" ? Object.keys(published).length : 0;
    var memoValue = manifestMemo && manifestMemo.value, scriptCount = scripts ? scripts.length : -1;
    if (waterState.waterManifestShaderSourcesByID && key[0] === published && key[1] === size && key[2] === manifestScript && key[3] === memoValue && key[4] === scriptCount) return waterState.waterManifestShaderSourcesByID;
    key[0] = published; key[1] = size; key[2] = manifestScript; key[3] = memoValue; key[4] = scriptCount;
    waterState.waterManifestShaderSourcesByID = new Map();
    if (published && typeof published === "object") {
      var ids = Object.keys(published);
      for (var pi = 0; pi < ids.length; pi += 1) {
        var publishedRecord = published[ids[pi]];
        if (publishedRecord && typeof publishedRecord === "object") {
          waterState.waterManifestShaderSourcesByID.set(ids[pi], publishedRecord);
        }
      }
      if (waterState.waterManifestShaderSourcesByID.size > 0) return waterState.waterManifestShaderSourcesByID;
    }
    if (!scan) return waterState.waterManifestShaderSourcesByID;
    var fields = [
      "seedWGSL", "dropWGSL", "displacementWGSL", "simulationWGSL", "normalWGSL", "causticsWGSL",
      "poolVertexWGSL", "poolFragmentWGSL", "surfaceVertexWGSL", "surfaceFragmentWGSL", "surfaceBelowFragmentWGSL",
      "objectShadowWGSL", "objectMeshShadowVertexWGSL", "objectMeshShadowFragmentWGSL",
    ];
    function ingestManifestValue(manifest: any) {
      try {
        var engines = manifest && Array.isArray(manifest.engines) ? manifest.engines : [];
        for (var ei = 0; ei < engines.length; ei += 1) {
          var scene = engines[ei] && engines[ei].props && engines[ei].props.scene;
          var systems = scene && Array.isArray(scene.waterSystems) ? scene.waterSystems : [];
          for (var wi = 0; wi < systems.length; wi += 1) {
            var water = systems[wi];
            if (!water || typeof water !== "object") continue;
            var id = typeof water.id === "string" && water.id ? water.id : ("scene-water-" + wi);
            var record = waterState.waterManifestShaderSourcesByID.get(id) || {};
            for (var fi = 0; fi < fields.length; fi += 1) {
              var name = fields[fi];
              if (typeof water[name] === "string" && water[name].trim()) record[name] = water[name];
            }
            waterState.waterManifestShaderSourcesByID.set(id, record);
          }
        }
      } catch (_err) {}
    }
    function ingestManifestText(text: any) {
      if (!text || text.indexOf("waterSystems") < 0 || text.indexOf("WGSL") < 0) return;
      try { ingestManifestValue(JSON.parse(text)); } catch (_err) {}
    }
    if (manifestScript && manifestMemo && manifestMemo.element === manifestScript && manifestMemo.value) {
      ingestManifestValue(manifestMemo.value);
      if (waterState.waterManifestShaderSourcesByID.size > 0) return waterState.waterManifestShaderSourcesByID;
    }
    ingestManifestText(manifestScript && manifestScript.textContent || "");
    if (waterState.waterManifestShaderSourcesByID.size > 0) return waterState.waterManifestShaderSourcesByID;
    for (var si = 0; si < scripts.length; si += 1) {
      ingestManifestText(scripts[si] && scripts[si].textContent || "");
    }
    return waterState.waterManifestShaderSourcesByID;
  }

  function sceneWaterManifestShaderSourceStats(waterState: any, canvas: any) {
    var sourceMap = sceneWaterManifestShaderSources(waterState, canvas);
    var stats = { systems: 0, fields: 0, causticSourceBytes: 0, surfaceSourceBytes: 0 };
    sourceMap.forEach(function(record: any) {
      stats.systems += 1;
      for (var name in record) {
        if (!Object.prototype.hasOwnProperty.call(record, name)) continue;
        if (typeof record[name] !== "string" || !record[name].trim()) continue;
        stats.fields += 1;
        if (name === "causticsWGSL") {
          stats.causticSourceBytes = Math.max(stats.causticSourceBytes, record[name].trim().length);
        }
      }
      stats.surfaceSourceBytes = Math.max(stats.surfaceSourceBytes, sceneWaterSurfaceSourceBytes(record));
    });
    return stats;
  }

  function sceneWaterUniformData(system: any, entry: any, deltaTime: any, timeSeconds: any, options: any, waterState: any, device: any) {
    var transientObject = !!(options && options.transientObject);
    var resolution = system && system.resolution ? system.resolution : sceneWaterResolution(entry && entry.resolution);
    var cellCount = resolution * resolution;
    var light = sceneWaterLightVector(entry, { x: 0.3, y: 0.9, z: 0.45 });
    var lightLen = Math.sqrt(light.x * light.x + light.y * light.y + light.z * light.z) || 1;
    var shallow = sceneColorRGBA(entry && entry.shallowColor, [0.48, 0.82, 0.92, 1]);
    var deep = sceneColorRGBA(entry && entry.deepColor, [0.03, 0.18, 0.34, 1]);
    var poolWidth = Math.max(0.01, sceneNumber(entry && entry.poolWidth, 1.0));
    var poolHeight = Math.max(0.01, sceneNumber(entry && entry.poolHeight, 1.0));
    var poolLength = Math.max(0.01, sceneNumber(entry && entry.poolLength, 1.0));
    var rounded = wgpuSceneWaterPoolShapeRounded(entry);
    var maxCornerRadius = Math.max(0, Math.min(poolWidth, poolLength) - 0.001);
    var cornerRadius = rounded ? Math.max(0, Math.min(maxCornerRadius, sceneNumber(entry && entry.cornerRadius, 0))) : 0;
    var objectState = sceneWaterObjectState(transientObject ? null : system, entry, timeSeconds, poolWidth, poolLength);
    var optics = sceneWaterOpticsFlags(entry, objectState);
    if (system) {
      system.waterResolution = resolution;
      system.waterPoolWidth = poolWidth;
      system.waterPoolHeight = poolHeight;
      system.waterPoolLength = poolLength;
      system.waterCornerRadius = cornerRadius;
      system.waterLightDir = { x: light.x / lightLen, y: light.y / lightLen, z: light.z / lightLen };
      // Selena general-pass render-context support (surface/surfaceBelow/
      // caustics context fields: opticsEnable): cache the SAME optics flags
      // object computed for the hand-written WaterUniforms pack, the same
      // way waterLightDir already is, so per-pass Selena render-context
      // builders read it instead of recomputing sceneWaterOpticsFlags.
      system.waterOpticsFlags = optics;
      // Selena feedback-compute render-context support (displacement
      // kernel's objectKind/displacementScale/objectCenter/objectPrevCenter/
      // objectRadius/objectHalfSize/sphereCount/spheres context fields):
      // stash the JUST-COMPUTED objectState verbatim rather than re-deriving
      // it from the waterObject* fields above, which are NOT updated during
      // a one-shot displacement event (sceneWaterObjectState skips all
      // system-field mutation when called with transientObject:true, i.e.
      // system param null). This stash is always fresh at the point a
      // displacement dispatch is issued because every call site invokes
      // sceneWaterUniformData immediately before it (see
      // dispatchWaterObjectDisplacementEvents and the per-frame continuous
      // displacement dispatch in updateWaterSystems).
      system._waterComputeObjectState = objectState;
    }
    waterState.waterUniformScratchU[0] = resolution;
    waterState.waterUniformScratchU[1] = cellCount;
    waterState.waterUniformScratchU[2] = Math.max(0, Math.floor(sceneNumber(entry && entry.seedDrops, 7)));
    waterState.waterUniformScratchU[3] = Math.max(0, Math.floor(system && system.frameIndex || 0));
    waterState.waterUniformScratchF[4] = Math.max(0, Math.min(0.1, sceneNumber(deltaTime, 0)));
    waterState.waterUniformScratchF[5] = sceneNumber(timeSeconds, 0);
    waterState.waterUniformScratchF[6] = Math.max(0, Math.min(2, sceneNumber(entry && entry.waveSpeed, 1.0)));
    waterState.waterUniformScratchF[7] = Math.max(0, Math.min(1, sceneNumber(entry && entry.damping, 0.995)));
    waterState.waterUniformScratchF[8] = Math.max(0.0001, Math.min(0.5, sceneNumber(entry && entry.dropRadius, 0.03)));
    waterState.waterUniformScratchF[9] = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropStrength, 0.01)));
    waterState.waterUniformScratchF[10] = Math.max(0.01, Math.min(16, sceneNumber(entry && entry.normalScale, 1.0)));
    waterState.waterUniformScratchF[11] = poolWidth;
    waterState.waterUniformScratchF[12] = poolHeight;
    waterState.waterUniformScratchF[13] = poolLength;
    waterState.waterUniformScratchF[14] = cornerRadius;
    waterState.waterUniformScratchF[15] = rounded ? 1 : 0;
    waterState.waterUniformScratchF[16] = light.x / lightLen;
    waterState.waterUniformScratchF[17] = light.y / lightLen;
    waterState.waterUniformScratchF[18] = light.z / lightLen;
    waterState.waterUniformScratchF[19] = 1;
    waterState.waterUniformScratchF[20] = shallow[0];
    waterState.waterUniformScratchF[21] = shallow[1];
    waterState.waterUniformScratchF[22] = shallow[2];
    waterState.waterUniformScratchF[23] = shallow[3];
    waterState.waterUniformScratchF[24] = deep[0];
    waterState.waterUniformScratchF[25] = deep[1];
    waterState.waterUniformScratchF[26] = deep[2];
    waterState.waterUniformScratchF[27] = deep[3];
    waterState.waterUniformScratchF[28] = objectState.center.x;
    waterState.waterUniformScratchF[29] = objectState.center.y;
    waterState.waterUniformScratchF[30] = objectState.center.z;
    waterState.waterUniformScratchF[31] = 1;
    waterState.waterUniformScratchF[32] = objectState.previous.x;
    waterState.waterUniformScratchF[33] = objectState.previous.y;
    waterState.waterUniformScratchF[34] = objectState.previous.z;
    waterState.waterUniformScratchF[35] = 1;
    waterState.waterUniformScratchF[36] = objectState.halfSize.x;
    waterState.waterUniformScratchF[37] = objectState.halfSize.y;
    waterState.waterUniformScratchF[38] = objectState.halfSize.z;
    waterState.waterUniformScratchF[39] = objectState.radius;
    waterState.waterUniformScratchF[40] = objectState.kind;
    waterState.waterUniformScratchF[41] = objectState.displacementScale;
    waterState.waterUniformScratchF[42] = Math.min(WATER_MAX_DISPLACEMENT_SPHERES, objectState.spheres ? objectState.spheres.length : 0);
    waterState.waterUniformScratchF[43] = objectState.subtype || 0;
    waterState.waterUniformScratchF[44] = optics.caustics ? 1 : 0;
    waterState.waterUniformScratchF[45] = optics.reflection ? 1 : 0;
    waterState.waterUniformScratchF[46] = optics.refraction ? 1 : 0;
    waterState.waterUniformScratchF[47] = optics.object ? 1 : 0;
    waterState.waterUniformScratchF[48] = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropX, 0)));
    waterState.waterUniformScratchF[49] = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropZ, 0)));
    waterState.waterUniformScratchF[50] = Math.max(0.0001, Math.min(0.5, sceneNumber(entry && entry.dropEventRadius, sceneNumber(entry && entry.dropRadius, 0.03))));
    waterState.waterUniformScratchF[51] = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropEventStrength, sceneNumber(entry && entry.dropStrength, 0.01))));
    waterState.waterUniformScratchF[52] = Math.max(0, sceneNumber(system && system.seedSalt, 0));
    sceneWaterWriteObjectSphereBuffer(system, objectState.spheres, waterState, device);
    return waterState.waterUniformScratch;
  }

  // M6 per-frame churn audit (water-parity-campaign). The "commit" write in
  // updateWaterSystems (device.queue.writeBuffer(system.uniformBuffer, 0,
  // sceneWaterUniformData(...)), inside its `if (hasSimulationTick)` block)
  // re-packs and re-uploads this 256-byte WaterUniforms block every
  // simulation tick, even when the only thing that changed is the header:
  // word indices [0,6) are resolution/cellCount/seedDrops/frameIndex/
  // deltaTime/timeSeconds (WATER_UNIFORM_VOLATILE_WORDS), which are either
  // near-static or -- frameIndex/deltaTime/timeSeconds -- LITERALLY always
  // different every tick by construction. waterUniformSnapshotChanged
  // compares everything FROM word index 6 onward (waveSpeed, damping, drop
  // params, pool/light/shallow/deep-color/object/optics/drop-event fields,
  // seedSalt, plus any future field appended to the struct) against the
  // system's last-written snapshot using raw Uint32 bit comparison (NaN-safe,
  // no float-equality edge cases), and the caller skips the GPU writeBuffer
  // call entirely when nothing in that range moved -- which, per M5's
  // at-rest gating, is the common case once a system settles (config/object
  // state stays put for many consecutive ticks even though the clock keeps
  // advancing).
  //
  // Deliberately NOT applied to the OTHER writeBuffer call at this same call
  // site's sibling (the `{transientObject: true}` pack immediately above the
  // hasSimulationTick block): that write primes uniforms a one-shot drop/
  // displacement compute dispatch reads in the SAME frame it's issued, so
  // it's write-then-immediately-consumed, not a steady-state re-upload.
  //
  // Tradeoff, documented rather than silently accepted: system.uniformBuffer
  // is read ONLY by the hand-written fallback compute/render pipelines
  // (createWaterComputeBindGroup/createWaterRenderBindGroup/
  // createWaterCausticsBindGroup bind binding 0 to it) -- every Selena
  // render pass gets its own uniform buffer via sceneSelenaUniformData with
  // its own live `time` context field (selenaFrame.time), unaffected by
  // this skip. Selena is the sole primary path (the demo's own tests assert
  // zero authored/fallback occurrences in the golden path), so skipping this
  // upload is a no-op almost always; IF a backend ever falls all the way
  // through to the hand-written pipelines, a skipped tick leaves that
  // fallback's params.time-driven effects (e.g. the caustics fallback
  // fragment's shimmer term) one tick stale until the next real change --
  // a minor cosmetic staleness in an already-degraded emergency tier, not a
  // functional break.
  function waterUniformSnapshotChanged(system: any, waterState: any) {
    if (!system) return true;
    var last = system.waterUniformLastWords;
    if (!last || last.length !== waterState.waterUniformScratchU.length) {
      system.waterUniformLastWords = new Uint32Array(waterState.waterUniformScratchU.length);
      system.waterUniformLastWords.set(waterState.waterUniformScratchU);
      return true;
    }
    var changed = false;
    for (var i = WATER_UNIFORM_VOLATILE_WORDS; i < waterState.waterUniformScratchU.length; i++) {
      if (last[i] !== waterState.waterUniformScratchU[i]) { changed = true; break; }
    }
    if (changed) last.set(waterState.waterUniformScratchU);
    return changed;
  }

  function createWaterComputeBindGroup(system: any, readBuffer: any, writeBuffer: any, waterState: any, device: any) {
    return device.createBindGroup({
      label: "gosx-water-compute-bg",
      layout: waterState.waterComputeBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: system.uniformBuffer } },
        { binding: 1, resource: { buffer: readBuffer } },
        { binding: 2, resource: { buffer: writeBuffer } },
        { binding: 3, resource: { buffer: system.objectSphereBuffer } },
      ],
    });
  }

  function createWaterRenderBindGroup(system: any, buffer: any, waterState: any, device: any) {
    var entry = system && system.entry || {};
    var cubeRecord = entry.cubeMap ? wgpuLoadCubeTexture(device, entry.cubeMap, waterState.gpuRes.textureCache) : null;
    var cubeLoaded = Boolean(cubeRecord && cubeRecord.loaded && cubeRecord.view);
    var cubePending = Boolean(cubeRecord && cubeRecord.pending && !cubeRecord.loaded && !cubeRecord.failed);
    var cubeFailed = Boolean(cubeRecord && cubeRecord.failed);
    var tileURL = typeof entry.tileTexture === "string" ? entry.tileTexture.trim() : "";
    var tileRecord = tileURL ? wgpuLoadTexture(device, tileURL, waterState.gpuRes.textureCache) : null;
    var tileLoaded = Boolean(tileRecord && tileRecord.loaded && tileRecord.view);
    var tilePending = Boolean(tileRecord && tileRecord.pending && !tileRecord.loaded && !tileRecord.failed);
    var tileFailed = Boolean(tileRecord && tileRecord.failed);
    if (system) {
      system.waterSkyCubeRequested = !!(entry && entry.cubeMap);
      system.waterSkyCubeLoaded = cubeLoaded;
      system.waterSkyCubePending = cubePending;
      system.waterSkyCubeFailed = cubeFailed;
      system.waterSurfaceTileRequested = !!tileURL;
      system.waterSurfaceTileLoaded = tileLoaded;
      system.waterSurfaceTilePending = tilePending;
      system.waterSurfaceTileFailed = tileFailed;
    }
    return device.createBindGroup({
      label: "gosx-water-render-bg",
      layout: waterState.waterRenderBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: system.uniformBuffer } },
        { binding: 1, resource: { buffer: buffer } },
        { binding: 2, resource: waterState.gpuRes.linearSampler },
        { binding: 3, resource: system.causticsView || waterState.gpuRes.placeholderView },
        { binding: 4, resource: system.objectReflectionView || waterState.gpuRes.placeholderView },
        { binding: 5, resource: system.objectClippedReflectionView || waterState.gpuRes.placeholderView },
        { binding: 6, resource: system.objectRefractionView || waterState.gpuRes.placeholderView },
        { binding: 7, resource: cubeRecord && cubeRecord.view ? cubeRecord.view : waterState.gpuRes.placeholderCubeView },
        { binding: 8, resource: { buffer: system.objectTextureMatrixBuffer } },
        { binding: 9, resource: tileLoaded ? tileRecord.view : waterState.gpuRes.placeholderView },
        { binding: 10, resource: { buffer: system.objectSphereBuffer } },
      ],
    });
  }

  // Per-frame leak guard: the surface (cubemap path) and pool bind groups were
  // rebuilt EVERY frame, and WebGPU bind groups have no destroy() (GC-only), so
  // at 60fps they accumulated until the device OOM'd ("not enough memory left").
  // Their resources are stable per-system except the ping-pong buffer (2 variants)
  // and the async sky-cube / tile views — so cache 2 variants and rebuild only
  // when those async views change (a handful of times, not per frame).
  function getWaterRenderBindGroupCached(system: any, waterState: any, device: any) {
    var entry = system && system.entry || {}; if (system.wake) return system.wake.group("render", function() { return createWaterRenderBindGroup(system, system.wake.buffer, waterState, device); });
    if (!entry.cubeMap) return system.renderBindGroups[system.activeIndex];
    var cubeRecord = wgpuLoadCubeTexture(device, entry.cubeMap, waterState.gpuRes.textureCache);
    var tileURL = typeof entry.tileTexture === "string" ? entry.tileTexture.trim() : "";
    var tileRecord = tileURL ? wgpuLoadTexture(device, tileURL, waterState.gpuRes.textureCache) : null;
    var cubeView = (cubeRecord && cubeRecord.view) || null;
    var tileView = (tileRecord && tileRecord.view) || null;
    var cache = system._cubemapRenderBindGroups;
    if (!cache || cache.cubeView !== cubeView || cache.tileView !== tileView) {
      cache = system._cubemapRenderBindGroups = {
        cubeView: cubeView,
        tileView: tileView,
        groups: [
          createWaterRenderBindGroup(system, system.bufferA, waterState, device),
          createWaterRenderBindGroup(system, system.bufferB, waterState, device),
        ],
      };
    }
    return cache.groups[system.activeIndex];
  }

  function getWaterPoolBindGroupCached(system: any, waterState: any, device: any) {
    if (!system) return null;
    var entry = system.entry || {};
    var tileURL = typeof entry.tileTexture === "string" ? entry.tileTexture.trim() : "";
    var tileRecord = tileURL ? wgpuLoadTexture(device, tileURL, waterState.gpuRes.textureCache) : null;
    var tileView = (tileRecord && tileRecord.view) || null; if (system.wake) return system.wake.group("pool", function() { return createWaterPoolBindGroup(system, system.wake.buffer, waterState, device); });
    var cache = system._poolBindGroups;
    if (!cache || cache.tileView !== tileView) {
      cache = system._poolBindGroups = {
        tileView: tileView,
        groups: [
          createWaterPoolBindGroup(system, system.bufferA, waterState, device),
          createWaterPoolBindGroup(system, system.bufferB, waterState, device),
        ],
      };
    }
    return cache.groups[system.activeIndex];
  }

  function writeWaterObjectTextureMatrices(system: any, waterState: any, uniformState: any, device: any) {
    if (!system || !system.objectTextureMatrixBuffer) return;
    var viewMatrix = system.objectViewProjectionReady ? system.objectViewProjectionMatrix : null;
    waterState.waterObjectTextureMatrixScratch.set(viewMatrix || uniformState.scratchSelenaViewProjection, 0);
    var reflectionMatrix = system.objectReflectionViewProjectionReady ? system.objectReflectionViewProjectionMatrix : null;
    waterState.waterObjectTextureMatrixScratch.set(reflectionMatrix || uniformState.scratchSelenaViewProjection, 16);
    device.queue.writeBuffer(system.objectTextureMatrixBuffer, 0, waterState.waterObjectTextureMatrixScratch);
  }

  function createWaterPoolBindGroup(system: any, buffer: any, waterState: any, device: any) {
    if (!system) return null;
    var activeBuffer = buffer || (system.activeIndex === 0 ? system.bufferA : system.bufferB);
    var entry = system.entry || {};
    var tileURL = typeof entry.tileTexture === "string" ? entry.tileTexture.trim() : "";
    var tileRecord = tileURL ? wgpuLoadTexture(device, tileURL, waterState.gpuRes.textureCache) : null;
    var tileLoaded = Boolean(tileRecord && tileRecord.loaded && tileRecord.view);
    var tilePending = Boolean(tileRecord && tileRecord.pending && !tileRecord.loaded && !tileRecord.failed);
    var tileFailed = Boolean(tileRecord && tileRecord.failed);
    system.waterPoolTileRequested = !!tileURL;
    system.waterPoolTileLoaded = tileLoaded;
    system.waterPoolTilePending = tilePending;
    system.waterPoolTileFailed = tileFailed;
    return device.createBindGroup({
      label: "gosx-water-pool-bg",
      layout: waterState.waterPoolBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: system.uniformBuffer } },
        { binding: 1, resource: { buffer: activeBuffer } },
        { binding: 2, resource: waterState.waterTileSampler || waterState.gpuRes.linearSampler },
        { binding: 3, resource: system.causticsView || waterState.gpuRes.placeholderView },
        { binding: 4, resource: system.objectShadowView || waterState.gpuRes.placeholderView },
        { binding: 5, resource: tileLoaded ? tileRecord.view : waterState.gpuRes.placeholderView },
      ],
    });
  }

  function createWaterCausticsBindGroup(system: any, buffer: any, waterState: any, device: any) {
    return device.createBindGroup({
      label: "gosx-water-caustics-bg",
      layout: waterState.waterCausticsBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: system.uniformBuffer } },
        { binding: 1, resource: { buffer: buffer } },
        { binding: 2, resource: { buffer: system.objectSphereBuffer } },
        { binding: 3, resource: waterState.gpuRes.linearSampler },
        { binding: 4, resource: system.objectShadowView || waterState.gpuRes.placeholderView },
      ],
    });
  }

  function createWaterObjectTextureBindGroup(system: any, waterState: any, device: any) {
    return device.createBindGroup({
      label: "gosx-water-object-textures-bg",
      layout: waterState.waterObjectTextureBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: system.uniformBuffer } },
        { binding: 1, resource: { buffer: system.objectSphereBuffer } },
      ],
    });
  }

  function createWaterObjectMeshShadowBindGroup(system: any, waterState: any, device: any) {
    if (!system || !system.objectMeshShadowUniformBuffer || !waterState.waterObjectMeshShadowBindGroupLayout) return null;
    return device.createBindGroup({
      label: "gosx-water-object-mesh-shadow-bg",
      layout: waterState.waterObjectMeshShadowBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: system.objectMeshShadowUniformBuffer } },
      ],
    });
  }

  function sceneWaterObjectMeshShadowUniformData(system: any, waterState: any) {
    var entry = system && system.entry || {};
    var light = sceneWaterLightVector(entry, { x: 0.3, y: 0.9, z: 0.45 });
    var lightLen = Math.sqrt(light.x * light.x + light.y * light.y + light.z * light.z) || 1;
    var poolWidth = Math.max(0.001, sceneNumber(entry && entry.poolWidth, 1.0));
    var poolLength = Math.max(0.001, sceneNumber(entry && entry.poolLength, 1.0));
    waterState.waterObjectMeshShadowUniformScratch[0] = light.x / lightLen;
    waterState.waterObjectMeshShadowUniformScratch[1] = light.y / lightLen;
    waterState.waterObjectMeshShadowUniformScratch[2] = light.z / lightLen;
    waterState.waterObjectMeshShadowUniformScratch[3] = 1;
    waterState.waterObjectMeshShadowUniformScratch[4] = Math.max(0.0001, poolWidth);
    waterState.waterObjectMeshShadowUniformScratch[5] = Math.max(0.0001, poolLength);
    waterState.waterObjectMeshShadowUniformScratch[6] = 0;
    waterState.waterObjectMeshShadowUniformScratch[7] = 0;
    return waterState.waterObjectMeshShadowUniformScratch;
  }
