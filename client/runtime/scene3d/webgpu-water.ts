  // Advances the water systems of a frame, and builds the shared layouts and pipelines.
  function updatePoolWake(device: any, encoder: any, system: any, bundle: any, waterState: any): boolean { var had = system.wake; system.wake = (window as any).__gosx_scene3d_water_wakes_api?.composePool(wakeHost, device, encoder, system, bundle, waterState) || null; return !!system.wake || !!had; } // moving-body wakes over a pool; true while the drawn state changes
  function updateWaterSystems(entries: any, encoder: any, nowMS: any, lifecycleActive: any, qualityProfile: any, qualityRevision: any, bundle: any, pbrBuffers: any, width: any, height: any, waterState: any, device: any) {
    ensureWaterLayouts(waterState, device);
    waterState.activeWaterShaderSourcesByID = null;
    var canvasWaterShaderSources = waterState.canvas && (waterState.canvas.__gosxScene3DWaterShaderSources || (waterState.canvas.parentNode && waterState.canvas.parentNode.__gosxScene3DWaterShaderSources));
    var bundleWaterShaderSources = bundle && bundle.waterShaderSourcesByID && typeof bundle.waterShaderSourcesByID === "object"
      ? bundle.waterShaderSourcesByID
      : canvasWaterShaderSources;
    if (bundleWaterShaderSources && typeof bundleWaterShaderSources === "object") {
      waterState.activeWaterShaderSourcesByID = new Map();
      Object.keys(bundleWaterShaderSources).forEach(function(id) {
        var record = bundleWaterShaderSources[id];
        if (record && typeof record === "object") waterState.activeWaterShaderSourcesByID.set(id, record);
      });
    }
    var currentNowMS = Number.isFinite(nowMS) ? nowMS : 0;
    var currentTime = currentNowMS / 1000;
    var waterLifecycleActive = lifecycleActive !== false;
    var records = syncWaterSystems(entries, width, height, waterState, waterState.meshState, waterState.timingState, device);
    var stats = sceneEmptyUpdateWaterSystemsStats(records, waterState);
    var manifestShaderStats = sceneWaterManifestShaderSourceStats(waterState, waterState.canvas);
    stats.waterManifestShaderSystems = manifestShaderStats.systems;
    stats.waterManifestShaderFields = manifestShaderStats.fields;
    stats.waterManifestCausticSourceBytes = manifestShaderStats.causticSourceBytes;
    stats.waterManifestSurfaceSourceBytes = manifestShaderStats.surfaceSourceBytes;
    if (waterState.activeWaterShaderSourcesByID) {
      waterState.activeWaterShaderSourcesByID.forEach(function(record: any) {
        stats.waterBundleCausticSourceBytes = Math.max(
          stats.waterBundleCausticSourceBytes,
          typeof record.causticsWGSL === "string" ? record.causticsWGSL.trim().length : 0
        );
        stats.waterBundleSurfaceSourceBytes = Math.max(
          stats.waterBundleSurfaceSourceBytes,
          sceneWaterSurfaceSourceBytes(record)
        );
      });
    }
    for (var i = 0; i < records.length; i++) {
      var system = records[i].system;
      if (!system) continue;
      system._waterEventSlot = 0;
      destroyRetiredWaterEventArenas(system);
      if (qualityProfile && typeof qualityProfile === "object") {
        applySceneWaterQualityProfile(system, qualityProfile, qualityRevision, width, height, waterState, waterState.timingState, device);
      }
      var entry = system.entry || {};
      stats.waterEntryCausticSourceBytes = Math.max(
        stats.waterEntryCausticSourceBytes,
        typeof entry.causticsWGSL === "string" ? entry.causticsWGSL.trim().length : 0
      );
      // waterResolvedCausticSourceBytes/waterResolvedSurfaceSourceBytes/
      // waterAuthoredSurfaceSourceBytes stay 0 -- there is no more authored
      // (data-prop) WGSL resolution tier to measure; see
      // sceneWaterSystemSignature's comment above.
      stats.waterEntrySurfaceSourceBytes = Math.max(
        stats.waterEntrySurfaceSourceBytes,
        sceneWaterSurfaceSourceBytes(entry)
      );
      // Builtin pipelines only: the hand-written data-prop-authored compute
      // pipeline tier (sceneWaterAuthoredComputePipeline) has been removed
      // now that Selena is the sole primary compute WGSL source ahead of
      // these SCENE_WATER_COMPUTE_SOURCE-derived builtins (see
      // dispatchWaterComputeStage's Selena-first resolution below).
      var seedCompute = { pipeline: waterState.waterSeedPipeline, authored: false, failed: false };
      var dropCompute = { pipeline: waterState.waterDropPipeline, authored: false, failed: false };
      var displacementCompute = { pipeline: waterState.waterDisplacementPipeline, authored: false, failed: false };
      var simulationCompute = { pipeline: waterState.waterStepPipeline, authored: false, failed: false };
      var normalCompute = { pipeline: waterState.waterNormalPipeline, authored: false, failed: false };
      if (seedCompute.authored || dropCompute.authored || displacementCompute.authored || simulationCompute.authored || normalCompute.authored) {
        stats.waterAuthoredComputeSystems += 1;
      }
      if (seedCompute.failed) stats.waterAuthoredComputeFallbacks += 1;
      if (dropCompute.failed) stats.waterAuthoredComputeFallbacks += 1;
      if (displacementCompute.failed) stats.waterAuthoredComputeFallbacks += 1;
      if (simulationCompute.failed) stats.waterAuthoredComputeFallbacks += 1;
      if (normalCompute.failed) stats.waterAuthoredComputeFallbacks += 1;
      if (
        sceneWaterComputeStageUsesSelena(entry, "seed") ||
        sceneWaterComputeStageUsesSelena(entry, "drop") ||
        sceneWaterComputeStageUsesSelena(entry, "displacement") ||
        sceneWaterComputeStageUsesSelena(entry, "simulation") ||
        sceneWaterComputeStageUsesSelena(entry, "normal")
      ) {
        stats.waterSelenaComputeSystems += 1;
      }
      if (wgpuSceneWaterPoolShapeRounded(entry)) {
        stats.waterRoundedSystems += 1;
        stats.waterCornerRadius = Math.max(stats.waterCornerRadius, Math.max(0, sceneNumber(entry.cornerRadius, 0)));
      }
      var optics = sceneWaterOpticsFlags(entry, {
        kind: sceneWaterObjectKind(entry),
        displacementScale: Math.max(0, sceneNumber(entry.objectDisplacementScale, 1)),
      });
      if (optics.caustics) stats.waterCausticSystems += 1;
      if (optics.reflection) stats.waterReflectionSystems += 1;
      if (optics.refraction) stats.waterRefractionSystems += 1;
      if (optics.object) stats.waterObjectOpticsSystems += 1;
      // Resolve every authored compute stage before advancing the clock or
      // consuming events. A pending compilation must leave this tick intact.
      prepareWaterComputePipelines(system, entry, waterState, device);
      var waterPaused = sceneBool(entry && entry.paused, false);
      var waterClock = waterState.waterClockAPI.sceneWaterAdvanceClock(system.waterClock, currentNowMS, waterLifecycleActive, waterPaused, {
        simulationHz: 60,
        // Bound each present to the reference model's two solver passes.
        // Any elapsed excess remains visible as dropped-tick telemetry.
        maxCatchUpTicks: 1,
        solverSubsteps: 2,
      });
      var canConsumeWaterState = waterLifecycleActive && !waterPaused;
      var hasSimulationTick = canConsumeWaterState && waterClock.ticks > 0;
      var fixedDeltaSeconds = waterClock.tickSeconds || (1 / 60);
      stats.waterSimulationTicks += Math.max(0, waterClock.ticks || 0);
      stats.waterSolverSubsteps += Math.max(0, waterClock.substeps || 0);
      stats.waterDroppedTicks += Math.max(0, waterClock.droppedTicks || 0);
      stats.waterDroppedTicksThisFrame += Math.max(0, waterClock.dropped || 0);
      stats.waterSimulationTickSeq += Math.max(0, waterClock.tickSeq || 0);
      stats.waterSolverSubstepSeq += Math.max(0, waterClock.solverSubstepSeq || 0);
      device.queue.writeBuffer(system.uniformBuffer, 0, sceneWaterUniformData(
        system, entry, fixedDeltaSeconds, currentTime,
        { transientObject: true }, waterState, device
      ));
      if (system.waterLightDir) {
        stats.waterLightDirX = sceneNumber(system.waterLightDir.x, 0);
        stats.waterLightDirY = sceneNumber(system.waterLightDir.y, 0);
        stats.waterLightDirZ = sceneNumber(system.waterLightDir.z, 0);
      }
      stats.waterCells += system.cellCount;
      stats.waterVertices += system.vertexCount;
      stats.waterQualityTier = system.qualityTier || "full";
      stats.waterQualityRevision = Math.max(stats.waterQualityRevision, system.qualityRevision || 0);
      stats.waterSurfaceResolution = Math.max(stats.waterSurfaceResolution, system.surfaceResolution || 0);
      stats.waterActiveCausticsResolution = Math.max(stats.waterActiveCausticsResolution, system.causticsResolution || 0);
      stats.waterActiveObjectShadowResolution = Math.max(stats.waterActiveObjectShadowResolution, system.objectShadowResolution || 0);
      stats.waterActiveObjectTextureWidth = Math.max(stats.waterActiveObjectTextureWidth, system.objectTextureWidth || 0);
      stats.waterActiveObjectTextureHeight = Math.max(stats.waterActiveObjectTextureHeight, system.objectTextureHeight || 0);
      stats.waterActiveObjectTexturePixelBudget = Math.max(stats.waterActiveObjectTexturePixelBudget, system.objectTexturePixelBudget || 0);
      if (system.qualityAllocationPending) stats.waterQualityAllocationPending += 1;
      stats.waterQualityAllocationFailures += Math.max(0, system.qualityAllocationFailures || 0);
      stats.waterQualityAllocationRetryFrame = Math.max(stats.waterQualityAllocationRetryFrame, system.qualityAllocationNextFrame || 0);
      stats.waterQualityDPRCap = Math.min(stats.waterQualityDPRCap, system.qualityDPRCap || 1);
      stats.waterExpensivePassCadence = Math.max(stats.waterExpensivePassCadence, system.expensivePassCadence || 1);
      var waterStateDirty = false;
      if (hasSimulationTick && !system.seeded) {
        if (Math.max(0, Math.floor(sceneNumber(entry.seedDrops, 7))) > 0) {
          var seedResult = dispatchWaterComputeStage(encoder, system, entry, "seed", seedCompute.pipeline, undefined, waterState, device);
          stats.waterComputeDispatches += seedResult.dispatches;
          stats.waterSelenaComputeDispatches += seedResult.selena;
          stats.waterSelenaComputeFallbacks += seedResult.selenaFallback;
          waterStateDirty = waterStateDirty || seedResult.dispatches > 0;
          if (seedCompute.authored && seedResult.selena === 0) stats.waterAuthoredComputeDispatches += seedResult.dispatches;
        }
        system.seeded = true;
      }
      // Queued multi-drop trail (see dispatchWaterDropEvents above): drains
      // every drop queued since the last consumed id, one uniform write +
      // compute dispatch each, so a fast stroke's whole burst lands in this
      // one frame instead of thinning to the single latest drop. Runs
      // BEFORE the legacy scalar block below so its system.lastDropEventID
      // update makes that block's `!== dropEventID` check a no-op on the
      // same frame (entry.dropEventID mirrors the newest queued event id),
      // avoiding a double dispatch of the same drop.
      var dropEventsResult = hasSimulationTick
        ? dispatchWaterDropEvents(system, entry, encoder, dropCompute.pipeline, currentTime, waterState, device)
        : { dispatches: 0, selena: 0, selenaFallback: 0 };
      stats.waterSelenaComputeDispatches += dropEventsResult.selena;
      stats.waterSelenaComputeFallbacks += dropEventsResult.selenaFallback;
      if (dropEventsResult.dispatches > 0) {
        system.dropDispatchCount = Math.max(0, Math.floor(sceneNumber(system.dropDispatchCount, 0))) + dropEventsResult.dispatches;
        stats.waterLastDropEventID = Math.max(stats.waterLastDropEventID, (dropEventsResult as any).lastID || 0);
        stats.waterDropDispatches += dropEventsResult.dispatches;
        stats.waterComputeDispatches += dropEventsResult.dispatches;
        waterStateDirty = true;
        if (dropCompute.authored && dropEventsResult.selena === 0) stats.waterAuthoredComputeDispatches += dropEventsResult.dispatches;
      }
      var dropEventID = Math.max(0, Math.floor(sceneNumber(entry.dropEventID, 0)));
      if (hasSimulationTick && dropEventID > 0 && system.lastDropEventID !== dropEventID) {
        var dropResult = dispatchWaterComputeStage(encoder, system, entry, "drop", dropCompute.pipeline, undefined, waterState, device);
        var dropDispatches = dropResult.dispatches;
        stats.waterSelenaComputeDispatches += dropResult.selena;
        stats.waterSelenaComputeFallbacks += dropResult.selenaFallback;
        if (dropDispatches > 0) {
          system.lastDropEventID = dropEventID;
          system.dropDispatchCount = Math.max(0, Math.floor(sceneNumber(system.dropDispatchCount, 0))) + dropDispatches;
          stats.waterLastDropEventID = Math.max(stats.waterLastDropEventID, dropEventID);
          stats.waterDropDispatches += dropDispatches;
          stats.waterComputeDispatches += dropDispatches;
          waterStateDirty = true;
          if (dropCompute.authored && dropResult.selena === 0) stats.waterAuthoredComputeDispatches += dropDispatches;
        }
      }
      stats.waterLastDropEventID = Math.max(stats.waterLastDropEventID, Math.max(0, Math.floor(sceneNumber(system.lastDropEventID, 0))));
      stats.waterDropDispatchTotal += Math.max(0, Math.floor(sceneNumber(system.dropDispatchCount, 0)));
      var objectEventStats = hasSimulationTick
        ? dispatchWaterObjectDisplacementEvents(system, entry, encoder, displacementCompute.pipeline, currentTime, waterState, device)
        : { dispatches: 0, selena: 0, selenaFallback: 0 };
      stats.waterSelenaComputeDispatches += objectEventStats.selena;
      stats.waterSelenaComputeFallbacks += objectEventStats.selenaFallback;
      if (objectEventStats.dispatches > 0) {
        stats.waterObjectEventDispatches += objectEventStats.dispatches;
        stats.waterObjectDispatches += objectEventStats.dispatches;
        stats.waterComputeDispatches += objectEventStats.dispatches;
        waterStateDirty = true;
        if (displacementCompute.authored && objectEventStats.selena === 0) stats.waterAuthoredComputeDispatches += objectEventStats.dispatches;
      }
      stats.waterLastObjectDisplacementEventID = Math.max(stats.waterLastObjectDisplacementEventID, Math.max(0, Math.floor(sceneNumber(system.lastObjectDisplacementEventID, 0))));
      if (hasSimulationTick) {
        // Commit current/previous object state exactly once per simulation
        // tick frame, after transient one-shot event uniforms are consumed.
        // Zero-tick display frames leave the previous center untouched.
        // M6: pack once, then skip the actual GPU upload when nothing but
        // the volatile time/frameIndex header changed -- see
        // waterUniformSnapshotChanged's comment (near sceneWaterUniformData).
        var commitUniformData = sceneWaterUniformData(system, entry, fixedDeltaSeconds, currentTime, undefined, waterState, device);
        if (waterUniformSnapshotChanged(system, waterState)) {
          device.queue.writeBuffer(system.uniformBuffer, 0, commitUniformData);
          stats.waterUniformUploads += 1;
        } else {
          stats.waterUniformUploadsSkipped += 1;
        }
        if ((system.waterObjectActive || (system.waterObjectKind || 0) > 0) && system.waterObjectMoved) {
          stats.waterObjectSystems += 1;
          stats.waterObjectSpheres += Math.max(0, system.waterObjectSphereCount || 0);
          var objectResult = dispatchWaterComputeStage(encoder, system, entry, "displacement", displacementCompute.pipeline, undefined, waterState, device);
          var objectDispatches = objectResult.dispatches;
          stats.waterObjectDispatches += objectDispatches;
          stats.waterComputeDispatches += objectDispatches;
          stats.waterSelenaComputeDispatches += objectResult.selena;
          stats.waterSelenaComputeFallbacks += objectResult.selenaFallback;
          waterStateDirty = waterStateDirty || objectDispatches > 0;
          if (displacementCompute.authored && objectResult.selena === 0) stats.waterAuthoredComputeDispatches += objectDispatches;
        }
        // M5 at-rest gating (water-parity-campaign): decide whether to
        // actually run this tick's substeps/normal/state-copy/caustics, or
        // to retain the last-rendered textures. waterStateDirty is fully
        // finalized as of this line (seed/drop/queued object event/
        // continuous drag all landed above), so a disturbance dispatched
        // EARLIER in this same frame wakes the system immediately -- no
        // one-frame lag. See WATER_REST_ENERGY_EPSILON's comment for the
        // energy-proxy mechanism and WATER_REST_MIN_QUIET_MS for the floor.
        if (waterStateDirty) {
          system.waterRestEnergy = 1.0;
          system.waterLastDisturbanceMS = currentNowMS;
          system.waterAtRest = false;
        }
        var runWaterSim = !system.waterAtRest;
        if (runWaterSim) {
          // P3 fusion (water-parity-campaign): batch the tick's simulation
          // substeps AND the trailing normal reconstruction into ONE
          // compute pass instead of 3 separate beginComputePass/end()
          // sequences (2 substeps + 1 normal). This only cuts command-
          // encoding overhead, not GPU work or visibility: WebGPU
          // auto-synchronizes storage-buffer read-after-write hazards
          // between dispatchWorkgroups() calls in submission order
          // regardless of pass boundaries, so the normal dispatch -- issued
          // after every substep dispatch in program order, sharing this
          // same pass -- still observes exactly the post-final-substep
          // height field it did as a separate pass. copyBufferToTexture
          // (syncWaterSampledState) cannot be recorded while a pass is
          // open, so it stays its own encoder step after this pass ends.
          var waterSimPass = encoder.beginComputePass({ label: "gosx-water-sim-normal-pass" });
          for (var waterTick = 0; waterTick < waterClock.ticks; waterTick++) {
            for (var solverStep = 0; solverStep < 2; solverStep++) {
              var stepResult = dispatchWaterComputeStage(encoder, system, entry, "simulation", simulationCompute.pipeline, waterSimPass, waterState, device);
              stats.waterComputeDispatches += stepResult.dispatches;
              stats.waterSelenaComputeDispatches += stepResult.selena;
              stats.waterSelenaComputeFallbacks += stepResult.selenaFallback;
              if (simulationCompute.authored && stepResult.selena === 0) {
                stats.waterAuthoredComputeDispatches += stepResult.dispatches;
              }
            }
          }
          // Decay the cheap energy proxy by exactly the damping the
          // simulation kernel itself just applied, once per substep
          // actually dispatched this frame.
          var restDamping = Math.max(0, Math.min(1, sceneNumber(entry && entry.damping, 0.995)));
          var substepsRun = Math.max(0, waterClock.ticks) * 2;
          system.waterRestEnergy = Math.max(0, sceneNumber(system.waterRestEnergy, 1)) * Math.pow(restDamping, substepsRun);
          var quietMS = currentNowMS - Math.max(0, sceneNumber(system.waterLastDisturbanceMS, 0));
          if (!waterStateDirty && system.waterRestEnergy <= WATER_REST_ENERGY_EPSILON && quietMS >= WATER_REST_MIN_QUIET_MS) {
            system.waterAtRest = true;
          }
          // hasSimulationTick is guaranteed true here (runWaterSim is only
          // ever assigned inside the hasSimulationTick branch above), so
          // this folds the normal dispatch into the SAME pass unconditionally
          // -- equivalent to the former separate `if (hasSimulationTick &&
          // runWaterSim)` gate, now with a shared pass instead of its own.
          var normalResult = dispatchWaterComputeStage(encoder, system, entry, "normal", normalCompute.pipeline, waterSimPass, waterState, device);
          waterSimPass.end();
          var normalDispatches = normalResult.dispatches;
          stats.waterComputeDispatches += normalDispatches;
          stats.waterSelenaComputeDispatches += normalResult.selena;
          stats.waterSelenaComputeFallbacks += normalResult.selenaFallback;
          stats.waterNormalDispatches += normalDispatches;
          system.waterNormalDispatchSeq += normalDispatches;
          if (normalCompute.authored && normalResult.selena === 0) stats.waterAuthoredComputeDispatches += normalDispatches;
        } else {
          stats.waterRestSubstepsSkipped += Math.max(0, waterClock.ticks) * 2;
        }
      } else {
        var runWaterSim = false;
      }
      if (system.waterAtRest) stats.waterAtRestSystems += 1; var wakeChanged = updatePoolWake(device, encoder, system, bundle, waterState);
      if ((hasSimulationTick && runWaterSim) || sampledStateStale(system, wakeChanged)) {
        stats.waterSampledStateCopies += syncWaterSampledState(encoder, system);
      }
      stats.waterSampledStateSyncSeq += Math.max(0, Math.floor(sceneNumber(system.stateTextureSyncSeq, 0)));
      stats.waterNormalDispatchSeq += Math.max(0, system.waterNormalDispatchSeq || 0);
      var expensivePassCadence = Math.max(1, system.expensivePassCadence || 1);
      var expensiveCadenceBucket = Math.floor(Math.max(0, waterClock.tickSeq || 0) / expensivePassCadence);
      // M5: while at rest and not freshly disturbed this frame, do not let
      // the cadence bucket's natural drift (it advances off the wall clock
      // regardless of whether we chose to consume ticks) force a caustics
      // refresh -- system.waterExpensiveCadenceBucket is deliberately left
      // stale below so the very next refresh (on wake) is unconditional.
      var refreshExpensivePasses = waterStateDirty || wakeChanged || (!system.waterAtRest && system.waterExpensiveCadenceBucket !== expensiveCadenceBucket);
      if (refreshExpensivePasses) system.waterExpensiveCadenceBucket = expensiveCadenceBucket;
      if (optics.object || optics.caustics || system.waterObjectShadowSignature != null) {
        var objectShadowPasses = 0;
        var meshShadow: any = { passes: 0, drawCalls: 0 };
        var hasShadowSubject = waterSystemHasObjectTextureSubject(system);
        var objectList = hasShadowSubject ? sceneWaterObjectMeshList(bundle, entry) : [];
        // M4: includeCamera=false -- the object-shadow RTT is a light-space
        // projection (see sceneWaterObjectRenderSignature's comment above),
        // so orbiting the camera must NOT invalidate this cache.
        var shadowSignature = hasShadowSubject ? sceneWaterObjectRenderSignature(system, entry, bundle, objectList, false) : "";
        var refreshObjectShadow = system.waterObjectShadowSignature !== shadowSignature;
        if (refreshObjectShadow && hasShadowSubject && objectList.length > 0 && pbrBuffers) {
          meshShadow = renderWaterObjectMeshShadowPass(encoder, system, objectList, pbrBuffers, waterState, device);
        }
        if (meshShadow.passes > 0) {
          objectShadowPasses = meshShadow.passes;
          stats.waterObjectShadowMeshPasses += meshShadow.passes;
          stats.waterObjectShadowMeshDrawCalls += meshShadow.drawCalls;
          if (meshShadow.authored) stats.waterAuthoredObjectMeshShadowPasses += meshShadow.passes;
          if (meshShadow.failed) stats.waterAuthoredObjectMeshShadowFallbacks += 1;
          stats.waterSelenaObjectMeshShadowPasses += meshShadow.selena || 0;
          stats.waterSelenaObjectMeshShadowFallbacks += meshShadow.selenaFallback || 0;
        } else if (refreshObjectShadow) {
          if (hasShadowSubject && objectList.length === 0) stats.waterObjectShadowFallbackMissingObjects += 1;
          if (hasShadowSubject && !pbrBuffers) stats.waterObjectShadowFallbackMissingResources += 1;
          var shadowResult = renderWaterObjectShadowPass(encoder, system, waterState, device);
          objectShadowPasses = shadowResult && shadowResult.passes || 0;
          if (shadowResult && shadowResult.authored) stats.waterAuthoredObjectShadowPasses += objectShadowPasses;
          if (shadowResult && shadowResult.failed) stats.waterAuthoredObjectShadowFallbacks += 1;
          stats.waterObjectShadowFallbackPasses += objectShadowPasses;
          stats.waterSelenaObjectShadowPasses += (shadowResult && shadowResult.selena) || 0;
          stats.waterSelenaObjectShadowFallbacks += (shadowResult && shadowResult.selenaFallback) || 0;
        }
        stats.waterObjectShadowPasses += objectShadowPasses;
        if (objectShadowPasses > 0) {
          system.waterObjectShadowSignature = shadowSignature;
          stats.waterObjectShadowTexturePixels += Math.max(0, system.objectShadowResolution || 0) * Math.max(0, system.objectShadowResolution || 0);
        }
      }
      if (optics.caustics && refreshExpensivePasses) {
        var causticResult = renderPoolCaustics(encoder, system, waterState, device);
        var causticPasses = causticResult && causticResult.passes || 0;
        stats.waterAuthoredCausticSourceBytes = Math.max(stats.waterAuthoredCausticSourceBytes, causticResult && causticResult.sourceBytes || 0);
        stats.waterCausticPasses += causticPasses;
        if (causticResult && causticResult.authored) {
          stats.waterAuthoredCausticSystems += 1;
          stats.waterAuthoredCausticPasses += causticPasses;
        }
        if (causticResult && causticResult.failed) {
          stats.waterAuthoredCausticFallbacks += 1;
          stats.waterAuthoredCausticFallbackReason = waterState.waterAuthoredCausticsPipelineLastError;
        }
        if (causticPasses > 0) {
          stats.waterCausticTexturePixels += Math.max(0, system.causticsResolution || 0) * Math.max(0, system.causticsResolution || 0);
        }
        stats.waterSelenaCausticPasses += (causticResult && causticResult.selena) || 0;
        stats.waterSelenaCausticFallbacks += (causticResult && causticResult.selenaFallback) || 0;
      }
      system.frameIndex += 1;
    }
    if (!Number.isFinite(stats.waterQualityDPRCap)) stats.waterQualityDPRCap = 1;
    return stats;
  }
  function ensureWaterLayouts(waterState: any, device: any) {
    if (!device || waterState._waterLayoutsDevice === device) return;
    var preset = waterState.waterComputeBindGroupLayout && waterState.waterComputePipelineLayout && waterState.waterRenderPipelineLayout && waterState.waterPoolPipelineLayout && waterState.waterCausticsPipelineLayout && waterState.waterObjectTexturePipelineLayout && waterState.waterObjectMeshShadowPipelineLayout;
    if (!preset) {
      if (typeof wgpuBGL !== "function" || !waterState._frameBindGroupLayout) return;
      const u = { buffer: { type: "uniform" } }, ros = { buffer: { type: "read-only-storage" } }, st = { buffer: { type: "storage" } }, t2 = { texture: { sampleType: "float", viewDimension: "2d" } }, flt = { sampler: { type: "filtering" } };
      const pl = (...ls: any[]) => device.createPipelineLayout({ bindGroupLayouts: ls });
      waterState.waterComputeBindGroupLayout = wgpuBGL(device, "gosx-water-compute", [[u, 4], [ros, 4], [st, 4], [ros, 4]]);
      waterState.waterRenderBindGroupLayout = wgpuBGL(device, "gosx-water-render", [[u, 3], [ros, 3], [flt], [t2], [t2], [t2], [t2], [{ texture: { sampleType: "float", viewDimension: "cube" } }], [u], [t2], [ros]]);
      waterState.waterPoolBindGroupLayout = wgpuBGL(device, "gosx-water-pool", [[u, 3], [ros, 3], [flt], [t2], [t2], [t2]]);
      waterState.waterCausticsBindGroupLayout = wgpuBGL(device, "gosx-water-caustics", [[u], [ros], [ros], [flt], [t2]]);
      waterState.waterObjectTextureBindGroupLayout = wgpuBGL(device, "gosx-water-object-textures", [[u], [ros]]);
      waterState.waterObjectMeshShadowBindGroupLayout = wgpuBGL(device, "gosx-water-object-mesh-shadow", [[u, 1]]);
      waterState.waterComputePipelineLayout = pl(waterState.waterComputeBindGroupLayout);
      waterState.waterRenderPipelineLayout = pl(waterState._frameBindGroupLayout, waterState.waterRenderBindGroupLayout);
      waterState.waterPoolPipelineLayout = pl(waterState._frameBindGroupLayout, waterState.waterPoolBindGroupLayout);
      waterState.waterCausticsPipelineLayout = pl(waterState.waterCausticsBindGroupLayout);
      waterState.waterObjectTexturePipelineLayout = pl(waterState.waterObjectTextureBindGroupLayout);
      waterState.waterObjectMeshShadowPipelineLayout = pl(waterState.waterObjectMeshShadowBindGroupLayout);
    }
    if (!waterState.waterTileSampler && typeof device.createSampler === "function") waterState.waterTileSampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
    waterState._waterLayoutsDevice = device;
  }
  function ensureWaterPipelines(waterState: any, pipeState: any, device: any) {
    ensureWaterLayouts(waterState, device);
    if (waterState.waterComputeShaderModule) return;
    waterState.waterComputeShaderModule = device.createShaderModule({ label: "gosx-water-compute", code: SCENE_WATER_COMPUTE_SOURCE });
    waterState.waterSeedPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-water-seed-drops",
      layout: waterState.waterComputePipelineLayout,
      compute: { module: waterState.waterComputeShaderModule, entryPoint: "seedDrops" },
    });
    waterState.waterDropPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-water-add-drop",
      layout: waterState.waterComputePipelineLayout,
      compute: { module: waterState.waterComputeShaderModule, entryPoint: "addDrop" },
    });
    waterState.waterDisplacementPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-water-displace-object",
      layout: waterState.waterComputePipelineLayout,
      compute: { module: waterState.waterComputeShaderModule, entryPoint: "displaceObject" },
    });
    waterState.waterStepPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-water-step",
      layout: waterState.waterComputePipelineLayout,
      compute: { module: waterState.waterComputeShaderModule, entryPoint: "stepSimulation" },
    });
    waterState.waterNormalPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-water-normals",
      layout: waterState.waterComputePipelineLayout,
      compute: { module: waterState.waterComputeShaderModule, entryPoint: "updateNormals" },
    });
    waterState.waterRenderVertexModule = device.createShaderModule({ label: "gosx-water-render-vert", code: SCENE_WATER_RENDER_VERTEX_SOURCE });
    waterState.waterRenderFragmentModule = device.createShaderModule({ label: "gosx-water-render-frag", code: SCENE_WATER_RENDER_FRAGMENT_SOURCE });
    waterState.waterRenderBelowFragmentModule = device.createShaderModule({ label: "gosx-water-render-below-frag", code: SCENE_WATER_RENDER_BELOW_FRAGMENT_SOURCE });
    waterState.waterPoolVertexModule = device.createShaderModule({ label: "gosx-water-pool-vert", code: SCENE_WATER_POOL_VERTEX_SOURCE });
    waterState.waterPoolFragmentModule = device.createShaderModule({ label: "gosx-water-pool-frag", code: SCENE_WATER_POOL_FRAGMENT_SOURCE });
    waterState.waterCausticsVertexModule = device.createShaderModule({ label: "gosx-water-caustics-vert", code: SCENE_WATER_CAUSTICS_VERTEX_SOURCE });
    waterState.waterCausticsFragmentModule = device.createShaderModule({ label: "gosx-water-caustics-frag", code: SCENE_WATER_CAUSTICS_FRAGMENT_SOURCE });
    waterState.waterCausticsPipeline = wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-water-caustics-pass",
      layout: waterState.waterCausticsPipelineLayout,
      vertex: { module: waterState.waterCausticsVertexModule, entryPoint: "vertexMain", buffers: [] },
      fragment: {
        module: waterState.waterCausticsFragmentModule,
        entryPoint: "fragmentMain",
        targets: [{ format: WATER_CAUSTICS_TEXTURE_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });
    waterState.waterObjectTextureVertexModule = device.createShaderModule({ label: "gosx-water-object-texture-vert", code: SCENE_WATER_OBJECT_TEXTURE_VERTEX_SOURCE });
    waterState.waterObjectTextureFragmentModule = device.createShaderModule({ label: "gosx-water-object-texture-frag", code: SCENE_WATER_OBJECT_TEXTURE_FRAGMENT_SOURCE });
    waterState.waterObjectShadowFragmentModule = device.createShaderModule({ label: "gosx-water-object-shadow-frag", code: SCENE_WATER_OBJECT_SHADOW_FRAGMENT_SOURCE });
    waterState.waterObjectMeshShadowVertexModule = device.createShaderModule({ label: "gosx-water-object-mesh-shadow-vert", code: SCENE_WATER_OBJECT_MESH_SHADOW_VERTEX_SOURCE });
    waterState.waterObjectMeshShadowFragmentModule = device.createShaderModule({ label: "gosx-water-object-mesh-shadow-frag", code: SCENE_WATER_OBJECT_MESH_SHADOW_FRAGMENT_SOURCE });
    pipeState.waterObjectMeshRefractionFragmentModule = device.createShaderModule({ label: "gosx-water-object-mesh-texture-frag", code: sceneWaterObjectMeshFragmentSource(1) });
    pipeState.waterObjectMeshClippedFragmentModule = device.createShaderModule({ label: "gosx-water-object-mesh-clipped-frag", code: sceneWaterObjectMeshFragmentSource(2) });
    waterState.waterObjectTexturePipeline = wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-water-object-texture-pass",
      layout: waterState.waterObjectTexturePipelineLayout,
      vertex: { module: waterState.waterObjectTextureVertexModule, entryPoint: "vertexMain", buffers: [] },
      fragment: {
        module: waterState.waterObjectTextureFragmentModule,
        entryPoint: "fragmentMain",
        targets: [
          { format: WATER_OBJECT_TEXTURE_FORMAT },
          { format: WATER_OBJECT_TEXTURE_FORMAT },
          { format: WATER_OBJECT_TEXTURE_FORMAT },
        ],
      },
      primitive: { topology: "triangle-list" },
    });
    waterState.waterObjectShadowPipeline = wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-water-object-shadow-pass",
      layout: waterState.waterObjectTexturePipelineLayout,
      vertex: { module: waterState.waterObjectTextureVertexModule, entryPoint: "vertexMain", buffers: [] },
      fragment: {
        module: waterState.waterObjectShadowFragmentModule,
        entryPoint: "shadowMain",
        targets: [{ format: WATER_OBJECT_TEXTURE_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });
    waterState.waterObjectMeshShadowPipeline = wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-water-object-mesh-shadow-pass",
      layout: waterState.waterObjectMeshShadowPipelineLayout,
      vertex: { module: waterState.waterObjectMeshShadowVertexModule, entryPoint: "vertexMain", buffers: WGPU_PBR_VERTEX_LAYOUT },
      fragment: {
        module: waterState.waterObjectMeshShadowFragmentModule,
        entryPoint: "fragmentMain",
        targets: [{ format: WATER_OBJECT_TEXTURE_FORMAT }],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
    });
  }
  function setLifecycle(waterState: any, state: any) {
    var lifecycle = state && typeof state === "object" ? state : {};
    var nowMS = Number.isFinite(lifecycle.nowMS)
      ? lifecycle.nowMS
      : ((typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now());
    var active = lifecycle.active !== false && lifecycle.disposed !== true;
    var paused = lifecycle.paused === true || lifecycle.disposed === true;
    for (var record of waterState.waterSystems.values()) {
      var system = record && record.system;
      if (!system || !system.waterClock) continue;
      waterState.waterClockAPI.sceneWaterResetClock(system.waterClock, nowMS, active, paused || sceneBool(system.entry && system.entry.paused, false));
    }
  }

  // sceneStartWebGPUWater builds the shader sources and returns the calls that the renderer makes.
  function sceneStartWebGPUWater() {
    // sceneWebGPUWaterShaders needs only these five values.
    const shaderHost = { WGSL_COMMON_CONSTANTS, WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT, WGSL_PBR_VOUT, sceneNumber };
    wakeHost = { wgpuBGL, wgpuBlendState, wgpuCreateValidatedPipeline, wgpuLoadCubeTexture, wgpuLoadTexture, wgpuRequirePipeline };
    ({
      SCENE_WATER_COMPUTE_SOURCE, SCENE_WATER_RENDER_VERTEX_SOURCE, SCENE_WATER_RENDER_FRAGMENT_SOURCE,
      SCENE_WATER_RENDER_BELOW_FRAGMENT_SOURCE, SCENE_WATER_POOL_VERTEX_SOURCE,
      SCENE_WATER_POOL_FRAGMENT_SOURCE, SCENE_WATER_CAUSTICS_VERTEX_SOURCE,
      SCENE_WATER_CAUSTICS_FRAGMENT_SOURCE, SCENE_WATER_OBJECT_TEXTURE_VERTEX_SOURCE,
      SCENE_WATER_OBJECT_TEXTURE_FRAGMENT_SOURCE, SCENE_WATER_OBJECT_SHADOW_FRAGMENT_SOURCE,
      SCENE_WATER_OBJECT_MESH_SHADOW_VERTEX_SOURCE, SCENE_WATER_OBJECT_MESH_SHADOW_FRAGMENT_SOURCE,
      sceneWaterObjectMeshFragmentSource,
    } = sceneWebGPUWaterShaders(shaderHost));
    return { sceneWaterObjectTextureSelenaContext, updateWaterSystems, renderWaterObjectSceneTexturePasses, drawWaterPoolEntries, drawWaterSystemEntries, setLifecycle, disposeWaterSystems, ensureWaterPipelines, ensureWaterLayouts, sceneWaterShaderSourcesFromEntries, sceneHydrateWaterEntriesFromSources };
  }

  // The lazy chunk takes the renderer's helpers first (26y-feature-scene3d-webgpu-water-prefix.ts). bootstrap.js has them in scope.
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_webgpu_water_api = { create: typeof createSceneWebGPUWater === "function" ? createSceneWebGPUWater : sceneStartWebGPUWater };
