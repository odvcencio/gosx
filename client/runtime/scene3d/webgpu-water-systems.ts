  // Creates, resizes and retires water systems.
  function createSceneWaterSystem(scopedDevice: any, entry: any, width: any, height: any, waterState: any, meshState: any, device: any) {
    var resolution = sceneWaterResolution(entry && entry.resolution);
    var authoredSurfaceResolution = sceneWaterSurfaceResolution(entry, resolution);
    var causticsResolution = sceneWaterCausticsResolution(entry);
    var objectTextureSize = sceneWaterObjectTextureTargetSize(entry, width, height);
    var objectTextureWidth = objectTextureSize.width;
    var objectTextureHeight = objectTextureSize.height;
    var objectTextureResolution = objectTextureSize.resolution;
    var objectShadowResolution = sceneWaterObjectShadowResolution(entry);
    var cellCount = resolution * resolution;
    var stateBytes = cellCount * 16;
    var stateBufferUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    var bufferA = wgpuCreateTrackedBuffer(meshState, device, stateBufferUsage, stateBytes);
    var bufferB = wgpuCreateTrackedBuffer(meshState, device, stateBufferUsage, stateBytes);
    var stateTextureUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    var stateTextureA = scopedDevice.createTexture({
      label: "gosx-water-state-sampled-a",
      size: [resolution, resolution, 1],
      format: "rgba32float",
      usage: stateTextureUsage,
    });
    var stateTextureB = scopedDevice.createTexture({
      label: "gosx-water-state-sampled-b",
      size: [resolution, resolution, 1],
      format: "rgba32float",
      usage: stateTextureUsage,
    });
    var uniformBuffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, 256);
    var objectSphereBuffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, WATER_MAX_DISPLACEMENT_SPHERES * 16);
    var objectTextureMatrixBuffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, 128);
    var objectMeshShadowUniformBuffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, 32);
    var causticsTexture = scopedDevice.createTexture({
      label: "gosx-water-caustics-target",
      size: [causticsResolution, causticsResolution, 1],
      format: WATER_CAUSTICS_TEXTURE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    var causticsView = causticsTexture.createView();
    var objectReflectionTexture = scopedDevice.createTexture({
      label: "gosx-water-object-reflection-target",
      size: [objectTextureWidth, objectTextureHeight, 1],
      format: WATER_OBJECT_TEXTURE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    var objectClippedReflectionTexture = scopedDevice.createTexture({
      label: "gosx-water-object-clipped-reflection-target",
      size: [objectTextureWidth, objectTextureHeight, 1],
      format: WATER_OBJECT_TEXTURE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    var objectRefractionTexture = scopedDevice.createTexture({
      label: "gosx-water-object-refraction-target",
      size: [objectTextureWidth, objectTextureHeight, 1],
      format: WATER_OBJECT_TEXTURE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    var objectTextureDepthTexture = scopedDevice.createTexture({
      label: "gosx-water-object-texture-depth",
      size: [objectTextureWidth, objectTextureHeight, 1],
      format: "depth24plus",
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    var objectShadowTexture = scopedDevice.createTexture({
      label: "gosx-water-object-shadow-target",
      size: [objectShadowResolution, objectShadowResolution, 1],
      format: WATER_OBJECT_TEXTURE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    var system = {
      entry: entry,
      resolution: resolution,
      qualityTier: "full",
      qualityRevision: 0,
      qualityDPRCap: 1,
      qualityAllocationPending: false,
      qualityAllocationFailures: 0,
      qualityAllocationConsecutiveFailures: 0,
      qualityAllocationNextFrame: 0,
      qualityAllocationDesiredKey: "",
      authoredSurfaceResolution: authoredSurfaceResolution,
      surfaceResolution: authoredSurfaceResolution,
      expensivePassCadence: 1,
      causticsResolution: causticsResolution,
      objectTextureResolution: objectTextureResolution,
      objectTextureWidth: objectTextureWidth,
      objectTextureHeight: objectTextureHeight,
      objectTextureResolutionMode: objectTextureSize.mode,
      objectTexturePixelBudget: objectTextureSize.pixelBudget,
      objectShadowResolution: objectShadowResolution,
      cellCount: cellCount,
      vertexCount: Math.max(0, (authoredSurfaceResolution - 1) * (authoredSurfaceResolution - 1) * 6),
      bufferA: bufferA,
      bufferB: bufferB,
      stateTextureA: stateTextureA,
      stateTextureB: stateTextureB,
      stateTextureViewA: stateTextureA.createView(),
      stateTextureViewB: stateTextureB.createView(),
      stateTextureSyncSeq: 0,
      uniformBuffer: uniformBuffer,
      objectSphereBuffer: objectSphereBuffer,
      objectTextureMatrixBuffer: objectTextureMatrixBuffer,
      objectViewProjectionMatrix: new Float32Array(16),
      objectViewProjectionReady: false,
      objectReflectionViewProjectionMatrix: new Float32Array(16),
      objectReflectionViewProjectionReady: false,
      objectMeshShadowUniformBuffer: objectMeshShadowUniformBuffer,
      causticsTexture: causticsTexture,
      causticsView: causticsView,
      objectReflectionTexture: objectReflectionTexture,
      objectReflectionView: objectReflectionTexture.createView(),
      objectClippedReflectionTexture: objectClippedReflectionTexture,
      objectClippedReflectionView: objectClippedReflectionTexture.createView(),
      objectRefractionTexture: objectRefractionTexture,
      objectRefractionView: objectRefractionTexture.createView(),
      objectTextureDepthTexture: objectTextureDepthTexture,
      objectTextureDepthView: objectTextureDepthTexture.createView(),
      objectShadowTexture: objectShadowTexture,
      objectShadowView: objectShadowTexture.createView(),
      activeIndex: 0,
      frameIndex: 0,
      waterClock: {},
      waterNormalDispatchSeq: 0,
      waterExpensiveCadenceBucket: null as any,
      waterObjectTextureFrameSeq: 0,
      seeded: false,
      seedSalt: Number.isFinite(Number(entry && entry.seedSalt)) ? Number(entry.seedSalt) : Math.random() * 4096,
      lastDropEventID: 0,
      dropDispatchCount: 0,
      // M5 at-rest gating -- see WATER_REST_ENERGY_EPSILON's comment above.
      // A freshly created system starts AWAKE (energy 1.0, no quiet time
      // banked yet): seedDrops (default 20) fires on the first tick below,
      // so it should decay/settle like any other disturbance rather than
      // being born already "at rest".
      waterRestEnergy: 1.0,
      waterLastDisturbanceMS: 0,
      waterAtRest: false,
      _waterEventUniformBuffer: null as WaterEventBufferLike | null,
      _waterEventSphereBuffer: null as WaterEventBufferLike | null,
      dispose: function() {
        if ((system as any)._gosxDisposed) return;
        (system as any)._gosxDisposed = true; (system as any).wakePool?.dispose();
        if (bufferA && typeof bufferA.destroy === "function") {
          meshState.pointsEntryGPUBuffers.delete(bufferA);
          bufferA.destroy();
        }
        if (bufferB && typeof bufferB.destroy === "function") {
          meshState.pointsEntryGPUBuffers.delete(bufferB);
          bufferB.destroy();
        }
        if (stateTextureA && typeof stateTextureA.destroy === "function") stateTextureA.destroy();
        if (stateTextureB && typeof stateTextureB.destroy === "function") stateTextureB.destroy();
        if (uniformBuffer && typeof uniformBuffer.destroy === "function") {
          meshState.pointsEntryGPUBuffers.delete(uniformBuffer);
          uniformBuffer.destroy();
        }
        if (objectSphereBuffer && typeof objectSphereBuffer.destroy === "function") {
          meshState.pointsEntryGPUBuffers.delete(objectSphereBuffer);
          objectSphereBuffer.destroy();
        }
        if (system._waterEventUniformBuffer && typeof system._waterEventUniformBuffer.destroy === "function") system._waterEventUniformBuffer.destroy();
        if (system._waterEventSphereBuffer && typeof system._waterEventSphereBuffer.destroy === "function") system._waterEventSphereBuffer.destroy();
        destroyRetiredWaterEventArenas(system);
        if (objectTextureMatrixBuffer && typeof objectTextureMatrixBuffer.destroy === "function") {
          meshState.pointsEntryGPUBuffers.delete(objectTextureMatrixBuffer);
          objectTextureMatrixBuffer.destroy();
        }
        if (objectMeshShadowUniformBuffer && typeof objectMeshShadowUniformBuffer.destroy === "function") {
          meshState.pointsEntryGPUBuffers.delete(objectMeshShadowUniformBuffer);
          objectMeshShadowUniformBuffer.destroy();
        }
        if (system.causticsTexture && typeof system.causticsTexture.destroy === "function") {
          system.causticsTexture.destroy();
        }
        if (system.objectReflectionTexture && typeof system.objectReflectionTexture.destroy === "function") {
          system.objectReflectionTexture.destroy();
        }
        if (system.objectClippedReflectionTexture && typeof system.objectClippedReflectionTexture.destroy === "function") {
          system.objectClippedReflectionTexture.destroy();
        }
        if (system.objectRefractionTexture && typeof system.objectRefractionTexture.destroy === "function") {
          system.objectRefractionTexture.destroy();
        }
        if (system.objectTextureDepthTexture && typeof system.objectTextureDepthTexture.destroy === "function") {
          system.objectTextureDepthTexture.destroy();
        }
        if (system.objectShadowTexture && typeof system.objectShadowTexture.destroy === "function") {
          system.objectShadowTexture.destroy();
        }
      },
    };
    (system as any).computeBindGroups = [
      createWaterComputeBindGroup(system, bufferA, bufferB, waterState, device),
      createWaterComputeBindGroup(system, bufferB, bufferA, waterState, device),
    ];
    (system as any).renderBindGroups = [
      createWaterRenderBindGroup(system, bufferA, waterState, device),
      createWaterRenderBindGroup(system, bufferB, waterState, device),
    ];
    (system as any).causticsBindGroups = [
      createWaterCausticsBindGroup(system, bufferA, waterState, device),
      createWaterCausticsBindGroup(system, bufferB, waterState, device),
    ];
    (system as any).objectTextureBindGroup = createWaterObjectTextureBindGroup(system, waterState, device);
    (system as any).objectMeshShadowBindGroup = createWaterObjectMeshShadowBindGroup(system, waterState, device);
    (system as any)._qualityResourceKey = [causticsResolution, objectShadowResolution, objectTextureWidth, objectTextureHeight, objectTextureSize.pixelBudget].join("|");
    return system;
  }

  function retireWaterRenderTextures(textures: any, timingState: any, device: any) {
    var list = (textures || []).filter(Boolean);
    if (!list.length) return;
    function destroyAll() {
      for (var i = 0; i < list.length; i++) {
        if (list[i] && typeof list[i].destroy === "function") list[i].destroy();
      }
    }
    if (device && device.queue && typeof device.queue.onSubmittedWorkDone === "function") {
      device.queue.onSubmittedWorkDone().then(destroyAll).catch(destroyAll);
    } else {
      timingState.deferredWaterTextureRetirements.push({
        textures: list,
        retireAfterFrame: timingState.gpuTimingFrameSeq + 3,
      });
    }
  }

  function applySceneWaterQualityProfile(system: any, profile: any, revision: any, width: any, height: any, waterState: any, timingState: any, device: any) {
    if (!system) return;
    var source = profile && typeof profile === "object" ? profile : {};
    var tier = source.tier === "survival" || source.tier === "balanced" ? source.tier : "full";
    var authoredSurfaceResolution = Math.max(2, Math.floor(sceneNumber(system.authoredSurfaceResolution, system.resolution)));
    var surfaceResolution = Math.max(2, Math.min(authoredSurfaceResolution, Math.floor(sceneNumber(source.surfaceResolution, tier === "survival" ? 96 : tier === "balanced" ? 128 : authoredSurfaceResolution))));
    var authoredCausticsResolution = sceneWaterCausticsResolution(system.entry);
    var authoredObjectShadowResolution = sceneWaterObjectShadowResolution(system.entry);
    var causticsResolution = Math.max(64, Math.min(authoredCausticsResolution, Math.floor(sceneNumber(source.causticsResolution, authoredCausticsResolution))));
    var objectShadowResolution = Math.max(64, Math.min(authoredObjectShadowResolution, Math.floor(sceneNumber(source.objectShadowResolution, authoredObjectShadowResolution))));
    var baseObjectSize = sceneWaterObjectTextureTargetSize(system.entry, width, height);
    var objectMaxSide = Math.max(64, Math.floor(sceneNumber(source.objectTextureMaxSide, Math.max(baseObjectSize.width, baseObjectSize.height))));
    var objectScale = Math.min(1, objectMaxSide / Math.max(1, baseObjectSize.width, baseObjectSize.height));
    var objectTextureSize = sceneWaterObjectTextureClampToPixelBudget({
      mode: baseObjectSize.mode,
      width: Math.max(1, Math.floor(baseObjectSize.width * objectScale)),
      height: Math.max(1, Math.floor(baseObjectSize.height * objectScale)),
    }, Math.max(0, Math.floor(sceneNumber(source.objectTexturePixelBudget, baseObjectSize.pixelBudget))));
    var profileRevision = Math.max(0, Math.floor(sceneNumber(revision, 0)));
    var key = [causticsResolution, objectShadowResolution, objectTextureSize.width, objectTextureSize.height, objectTextureSize.pixelBudget].join("|");
    system.qualityTier = tier;
    system.qualityRevision = profileRevision;
    system.qualityDPRCap = Math.max(0.25, sceneNumber(source.dprCap, 1));
    system.surfaceResolution = surfaceResolution;
    system.vertexCount = Math.max(0, (surfaceResolution - 1) * (surfaceResolution - 1) * 6);
    system.expensivePassCadence = Math.max(1, Math.floor(sceneNumber(source.expensivePassCadence, tier === "survival" ? 3 : tier === "balanced" ? 2 : 1)));
    if (system._qualityResourceKey === key) {
      system.qualityAllocationPending = false;
      system.qualityAllocationConsecutiveFailures = 0;
      system.qualityAllocationNextFrame = 0;
      system.qualityAllocationDesiredKey = key;
      return;
    }
    if (system.qualityAllocationDesiredKey !== key) {
      system.qualityAllocationDesiredKey = key;
      system.qualityAllocationConsecutiveFailures = 0;
      system.qualityAllocationNextFrame = 0;
    }
    if (system.qualityAllocationPending && timingState.webGPUFrameSeq < system.qualityAllocationNextFrame) return;

    var oldState = {
      causticsTexture: system.causticsTexture, causticsView: system.causticsView,
      objectReflectionTexture: system.objectReflectionTexture, objectReflectionView: system.objectReflectionView,
      objectClippedReflectionTexture: system.objectClippedReflectionTexture, objectClippedReflectionView: system.objectClippedReflectionView,
      objectRefractionTexture: system.objectRefractionTexture, objectRefractionView: system.objectRefractionView,
      objectTextureDepthTexture: system.objectTextureDepthTexture, objectTextureDepthView: system.objectTextureDepthView,
      objectShadowTexture: system.objectShadowTexture, objectShadowView: system.objectShadowView,
      causticsResolution: system.causticsResolution, objectShadowResolution: system.objectShadowResolution,
      objectTextureWidth: system.objectTextureWidth, objectTextureHeight: system.objectTextureHeight,
      objectTextureResolution: system.objectTextureResolution, objectTexturePixelBudget: system.objectTexturePixelBudget,
      renderBindGroups: system.renderBindGroups, causticsBindGroups: system.causticsBindGroups,
    };
    var candidates: any[] = [];
    function createCandidateTexture(desc: any) {
      var texture = device.createTexture(desc);
      candidates.push(texture);
      return texture;
    }
    function objectColorTarget(label: any) {
      return createCandidateTexture({ label: label, size: [objectTextureSize.width, objectTextureSize.height, 1], format: WATER_OBJECT_TEXTURE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    }
    try {
      system.causticsTexture = createCandidateTexture({ label: "gosx-water-caustics-target", size: [causticsResolution, causticsResolution, 1], format: WATER_CAUSTICS_TEXTURE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      system.causticsView = system.causticsTexture.createView();
      system.objectReflectionTexture = objectColorTarget("gosx-water-object-reflection-target");
      system.objectReflectionView = system.objectReflectionTexture.createView();
      system.objectClippedReflectionTexture = objectColorTarget("gosx-water-object-clipped-reflection-target");
      system.objectClippedReflectionView = system.objectClippedReflectionTexture.createView();
      system.objectRefractionTexture = objectColorTarget("gosx-water-object-refraction-target");
      system.objectRefractionView = system.objectRefractionTexture.createView();
      system.objectTextureDepthTexture = createCandidateTexture({ label: "gosx-water-object-texture-depth", size: [objectTextureSize.width, objectTextureSize.height, 1], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT });
      system.objectTextureDepthView = system.objectTextureDepthTexture.createView();
      system.objectShadowTexture = createCandidateTexture({ label: "gosx-water-object-shadow-target", size: [objectShadowResolution, objectShadowResolution, 1], format: WATER_OBJECT_TEXTURE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      system.objectShadowView = system.objectShadowTexture.createView();
      system.causticsResolution = causticsResolution;
      system.objectShadowResolution = objectShadowResolution;
      system.objectTextureWidth = objectTextureSize.width;
      system.objectTextureHeight = objectTextureSize.height;
      system.objectTextureResolution = objectTextureSize.resolution;
      system.objectTexturePixelBudget = objectTextureSize.pixelBudget;
      system.renderBindGroups = [createWaterRenderBindGroup(system, system.bufferA, waterState, device), createWaterRenderBindGroup(system, system.bufferB, waterState, device)];
      system.causticsBindGroups = [createWaterCausticsBindGroup(system, system.bufferA, waterState, device), createWaterCausticsBindGroup(system, system.bufferB, waterState, device)];
    } catch (qualityResourceError) {
      Object.keys(oldState).forEach(function(name) { system[name] = (oldState as any)[name]; });
      candidates.forEach(function(texture) { if (texture && typeof texture.destroy === "function") texture.destroy(); });
      system.qualityAllocationFailures += 1;
      system.qualityAllocationConsecutiveFailures += 1;
      system.qualityAllocationPending = true;
      system.qualityAllocationNextFrame = timingState.webGPUFrameSeq + Math.min(60,
        Math.pow(2, Math.min(6, system.qualityAllocationConsecutiveFailures - 1)));
      return;
    }
    system._cubemapRenderBindGroups = null;
    system._poolBindGroups = null;
    system.waterObjectTextureSubject = null;
    system.waterObjectShadowSignature = null;
    system.waterExpensiveCadenceBucket = null;
    system._qualityResourceKey = key;
    system.qualityAllocationPending = false;
    system.qualityAllocationConsecutiveFailures = 0;
    system.qualityAllocationNextFrame = 0;
    system.qualityAllocationDesiredKey = key;
    retireWaterRenderTextures([
      oldState.causticsTexture, oldState.objectReflectionTexture, oldState.objectClippedReflectionTexture,
      oldState.objectRefractionTexture, oldState.objectTextureDepthTexture, oldState.objectShadowTexture,
    ], timingState, device);
  }

  function retireWaterSystem(system: any, waterState: any, timingState: any, device: any) {
    if (!system || typeof system.dispose !== "function" || system._gosxDisposed) return;
    system._gosxRetireSerial = ++waterState.waterSystemRetireSerial;
    if (device && device.queue && typeof device.queue.onSubmittedWorkDone === "function") {
      device.queue.onSubmittedWorkDone().then(function() {
        system.dispose();
      }).catch(function() {
        system.dispose();
      });
      return;
    }
    timingState.deferredWaterSystemRetirements.push({ system: system, retireAfterFrame: timingState.gpuTimingFrameSeq + 3 });
  }

  function disposeWaterSystems(waterState: any) {
    for (const record of waterState.waterSystems.values()) {
      if (record && record.system && typeof record.system.dispose === "function") {
        try { record.system.dispose(); } catch (_err) {}
      }
    }
    waterState.waterSystems.clear();
    waterState.lastWaterTimeSeconds = null;
  }

  function syncWaterSystems(entries: any, width: any, height: any, waterState: any, meshState: any, timingState: any, device: any) {
    var activeIds = new Set();
    var records = [];
    var sourceEntries = Array.isArray(entries) ? entries : [];
    for (var i = 0; i < sourceEntries.length; i++) {
      var entry = sourceEntries[i];
      if (!entry || typeof entry !== "object") continue;
      var id = typeof entry.id === "string" && entry.id ? entry.id : ("scene-water-" + i);
      var record = waterState.waterSystems.get(id);
      var signature = sceneWaterSystemSignature(entry, width, height);
      activeIds.add(id);
      if (!record || record.signature !== signature) {
        if (record && record.system && typeof record.system.dispose === "function") {
          retireWaterSystem(record.system, waterState, timingState, device);
        }
        record = {
          signature: signature,
          system: createSceneWaterSystem(device, entry, width, height, waterState, meshState, device),
        };
        if (record.system) record.system.id = id;
        waterState.waterSystems.set(id, record);
      } else if (record.system) {
        record.system.entry = entry;
        record.system.id = id;
      }
      if (record && record.system) {
        records.push(record);
      }
    }
    for (const [id, record] of waterState.waterSystems.entries()) {
      if (!activeIds.has(id)) {
        if (record && record.system && typeof record.system.dispose === "function") {
          retireWaterSystem(record.system, waterState, timingState, device);
        }
        waterState.waterSystems.delete(id);
      }
    }
    return records;
  }
