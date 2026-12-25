  // Draws the object into its texture and shadow targets.
  function bindWaterObjectMeshVertexBuffers(pass: any, obj: any, pbrBuffers: any, waterState: any, device: any) {
    if (!pass || !obj || !pbrBuffers) return false;
    var offset = obj.vertexOffset;
    var count = obj.vertexCount;
    var isSkinned = webGPUObjectIsSkinned(obj);
    var computedMorphRecord = !isSkinned ? webGPUObjectComputedMorphDrawRecord(obj) : null;
    if (isSkinned) {
      return webGPUBindElioSkinnedBuffers(waterState.meshState, device, pass, obj, count);
    }
    if (computedMorphRecord) {
      if (!webGPUBindComputedMorphBuffer(pass, 0, computedMorphRecord.positionBuffer, count, 3)) return false;
      if (!webGPUBindComputedMorphBuffer(pass, 1, computedMorphRecord.normalBuffer, count, 3)) return false;
      if (!webGPUBindSceneMeshVertexBuffer(pass, 2, pbrBuffers && pbrBuffers.uvs, offset, count)) return false;
      if (!webGPUBindComputedMorphBuffer(pass, 3, computedMorphRecord.tangentBuffer, count, 4)) return false;
      return true;
    }
    if (!webGPUBindSceneMeshVertexBuffer(pass, 0, pbrBuffers && pbrBuffers.positions, offset, count)) return false;
    if (!webGPUBindSceneMeshVertexBuffer(pass, 1, pbrBuffers && pbrBuffers.normals, offset, count)) return false;
    if (!webGPUBindSceneMeshVertexBuffer(pass, 2, pbrBuffers && pbrBuffers.uvs, offset, count)) return false;
    if (!webGPUBindSceneMeshVertexBuffer(pass, 3, pbrBuffers && pbrBuffers.tangents, offset, count)) return false;
    return true;
  }

  function bindWaterObjectSelenaAttribute(pass: any, attr: any, obj: any, pbrBuffers: any, waterState: any, device: any) {
    if (!pass || !attr || !obj || !pbrBuffers) return false;
    var count = obj.vertexCount;
    var offset = obj.vertexOffset;
    if (webGPUObjectIsSkinned(obj)) return webGPUBindElioSelenaAttribute(waterState.meshState, device, pass, obj, attr, obj.vertexCount);
    var computedRecord = webGPUObjectComputedMorphDrawRecord(obj);
    if (attr.source === "positions") {
      if (computedRecord && webGPUBindComputedMorphBuffer(pass, attr.slot, computedRecord.positionBuffer, count, 3)) return true;
      return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.positions, offset, count);
    }
    if (attr.source === "normals") {
      if (computedRecord && webGPUBindComputedMorphBuffer(pass, attr.slot, computedRecord.normalBuffer, count, 3)) return true;
      return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.normals, offset, count);
    }
    if (attr.source === "uvs") {
      return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.uvs, offset, count);
    }
    if (attr.source === "tangents") {
      if (computedRecord && webGPUBindComputedMorphBuffer(pass, attr.slot, computedRecord.tangentBuffer, count, 4)) return true;
      return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.tangents, offset, count);
    }
    if (attr.source === "custom") {
      return webGPUBindRetainedMeshAttribute(waterState.meshState, device, pass, attr.slot, obj, "custom:" + attr.name, attr.components);
    }
    return false;
  }

  function bindWaterObjectSelenaAttributes(pass: any, resource: any, obj: any, pbrBuffers: any, waterState: any, device: any) {
    var attrs = resource && Array.isArray(resource.attrs) ? resource.attrs : [];
    for (var ai = 0; ai < attrs.length; ai++) {
      if (!bindWaterObjectSelenaAttribute(pass, attrs[ai], obj, pbrBuffers, waterState, device)) return false;
    }
    return attrs.length > 0;
  }

  // Never retain a white upload placeholder in a cached projected view.
  function sceneWaterObjectSelenaTexturesPending(material: any, layout: any, waterState: any, device: any) {
    var textures = wgpuSceneSelenaTextureDescriptors(layout);
    for (var i = 0; i < textures.length; i++) {
      var texture = textures[i];
      if (sceneSelenaResourceRef(material, texture)) continue;
      var url = wgpuSceneSelenaTextureURL(material, texture, i);
      var record = url && (texture.dimension === "cube" ? wgpuLoadCubeTexture(device, url, waterState.gpuRes.textureCache) : wgpuLoadTexture(device, url, waterState.gpuRes.textureCache, null, undefined, undefined));
      if (record && record.pending && !record.loaded && !record.failed) return true;
    }
    return false;
  }

  function drawWaterObjectMeshObjects(pass: any, objectList: any, bundle: any, materials: any, frameBindGroup: any, pbrBuffers: any, texturePassMode: any, renderContext: any, waterState: any, device: any) {
    if (!pass || !Array.isArray(objectList) || objectList.length === 0 || !pbrBuffers) return { drawCalls: 0, selenaDrawCalls: 0 };
    var drawCalls = 0;
    var selenaDrawCalls = 0;
    var currentPipelineKey = "";
    var lastMaterialIndex = -1;
    var lastReceiveShadow = null;

    for (var i = 0; i < objectList.length; i++) {
      var obj = objectList[i];
      var matIndex = sceneNumber(obj && obj.materialIndex, 0);
      var mat = materials[matIndex] || null;
      var renderPassKind = scenePBRObjectRenderPass(obj, mat);
      var blendMode = renderPassKind === "additive" ? "additive" : "alpha";
      var depthWrite = renderPassKind !== "alpha" && renderPassKind !== "additive";
      var selenaResource = getSelenaPipeline(waterState.pipeState, waterState.selenaState, device, mat, blendMode, depthWrite, {
        targetFormat: WATER_OBJECT_TEXTURE_FORMAT,
        sampleCount: 1,
        labelSuffix: "water-object-texture",
      });
      if (selenaResource) {
        if (sceneWaterObjectSelenaTexturesPending(mat, selenaResource.layout, waterState, device)) return { drawCalls: 0, selenaDrawCalls: 0 };
        var selenaKey = "selena:" + texturePassMode + ":" + (mat && mat.key || matIndex) + ":" + blendMode + ":" + (depthWrite ? "1" : "0");
        if (currentPipelineKey !== selenaKey) {
          pass.setPipeline(wgpuRequirePipeline(selenaResource.pipeline));
          currentPipelineKey = selenaKey;
          lastMaterialIndex = -1;
          lastReceiveShadow = null;
        }
        var selenaBG = createSelenaBindGroup(waterState.meshState, waterState.selenaState, device, mat, selenaResource, obj, renderContext);
        if (selenaBG && bindWaterObjectSelenaAttributes(pass, selenaResource, obj, pbrBuffers, waterState, device)) {
          pass.setBindGroup(0, selenaBG);
          pass.draw(obj.vertexCount);
          drawCalls += 1;
          selenaDrawCalls += 1;
          continue;
        }
      }
      var pipelineKey = texturePassMode + ":" + blendMode + ":" + (depthWrite ? "1" : "0");
      if (currentPipelineKey !== pipelineKey) {
        var pipeline = getWaterObjectMeshPipeline(waterState.pipeState, device, texturePassMode, blendMode, depthWrite);
        if (!pipeline) continue;
        pass.setPipeline(wgpuRequirePipeline(pipeline));
        pass.setBindGroup(0, frameBindGroup);
        currentPipelineKey = pipelineKey;
        lastMaterialIndex = -1;
        lastReceiveShadow = null;
      }

      var receiveShadow = false;
      if (matIndex !== lastMaterialIndex || receiveShadow !== lastReceiveShadow) {
        pass.setBindGroup(1, createMaterialBindGroup(waterState.uniformState, waterState.gpuRes, waterState.meshState, device, mat, receiveShadow, mat || obj), [0]);
        lastMaterialIndex = matIndex;
        lastReceiveShadow = receiveShadow;
      }

      var count = obj.vertexCount;
      if (bindWaterObjectMeshVertexBuffers(pass, obj, pbrBuffers, waterState, device)) {
        pass.draw(count);
        drawCalls += 1;
      }
    }
    return { drawCalls: drawCalls, selenaDrawCalls: selenaDrawCalls };
  }

  function drawWaterObjectProjectedShadowObjects(pass: any, objectList: any, pbrBuffers: any, waterState: any, device: any) {
    if (!pass || !Array.isArray(objectList) || objectList.length === 0 || !pbrBuffers) return 0;
    var drawCalls = 0;
    for (var i = 0; i < objectList.length; i++) {
      var obj = objectList[i];
      if (!obj) continue;
      var count = obj.vertexCount;
      if (!Number.isFinite(count) || count <= 0) continue;
      if (bindWaterObjectMeshVertexBuffers(pass, obj, pbrBuffers, waterState, device)) {
        pass.draw(count);
        drawCalls += 1;
      }
    }
    return drawCalls;
  }

  // drawWaterObjectProjectedShadowObjectsSelena mirrors
  // drawWaterObjectProjectedShadowObjects for the generic Selena
  // object-mesh-shadow path: the same object list/culling/vertex-count
  // checks, but binding vertex attributes via bindWaterObjectSelenaAttributes
  // (object-mesh-shadow.sel declares ONLY a "position" attribute, unlike the
  // hand-written pipeline's full 4-slot PBR vertex layout) against the ONE
  // {pipeline,bindGroup,attrs} resource resolved once per system per frame
  // by getWaterObjectMeshShadowSelenaDraw (see its comment: lightDir/
  // poolHalfW/poolHalfL don't vary per object, so every object shares one
  // bind group).
  function drawWaterObjectProjectedShadowObjectsSelena(pass: any, objectList: any, pbrBuffers: any, selenaDraw: any, waterState: any, device: any) {
    if (!pass || !Array.isArray(objectList) || objectList.length === 0 || !pbrBuffers || !selenaDraw) return 0;
    var drawCalls = 0;
    for (var i = 0; i < objectList.length; i++) {
      var obj = objectList[i];
      if (!obj) continue;
      var count = obj.vertexCount;
      if (!Number.isFinite(count) || count <= 0) continue;
      if (bindWaterObjectSelenaAttributes(pass, selenaDraw, obj, pbrBuffers, waterState, device)) {
        pass.draw(count);
        drawCalls += 1;
      }
    }
    return drawCalls;
  }

  function renderWaterObjectMeshTargetPass(encoder: any, system: any, view: any, objectList: any, bundle: any, materials: any, frameBindGroup: any, pbrBuffers: any, texturePassMode: any, label: any, targetName: any, waterState: any, device: any): any {
    if (!encoder || !system || !view || !system.objectTextureDepthView || !Array.isArray(objectList) || objectList.length === 0) return { passes: 0, drawCalls: 0, selenaDrawCalls: 0 };
    var pass = encoder.beginRenderPass({
      label: label || "gosx-water-object-mesh-pass",
      colorAttachments: [{
        view: view,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
      depthStencilAttachment: {
        view: system.objectTextureDepthView,
        depthLoadOp: "clear",
        depthClearValue: 1.0,
        depthStoreOp: "store",
      },
    });
    var renderContext = sceneWaterObjectTextureSelenaContext(system, texturePassMode, targetName || label);
    var drawResult = drawWaterObjectMeshObjects(pass, objectList, bundle, materials, frameBindGroup, pbrBuffers, texturePassMode, renderContext, waterState, device);
    var drawCalls = drawResult && drawResult.drawCalls || 0;
    pass.end();
    return {
      passes: drawCalls > 0 ? 1 : 0,
      drawCalls: drawCalls,
      selenaDrawCalls: drawResult && drawResult.selenaDrawCalls || 0,
    };
  }

  function renderWaterObjectTexturePass(encoder: any, system: any, waterState: any) {
    if (!encoder || !system || !waterState.waterObjectTexturePipeline || !system.objectTextureBindGroup) return 0;
    if (!system.objectReflectionView || !system.objectClippedReflectionView || !system.objectRefractionView) return 0;
    var hasSubject = waterSystemHasObjectTextureSubject(system);
    var pass = encoder.beginRenderPass({
      label: "gosx-water-object-texture-pass",
      colorAttachments: [
        {
          view: system.objectReflectionView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
        {
          view: system.objectClippedReflectionView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
        {
          view: system.objectRefractionView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
      ],
    });
    if (hasSubject) {
      pass.setPipeline(wgpuRequirePipeline(waterState.waterObjectTexturePipeline));
      pass.setBindGroup(0, system.objectTextureBindGroup);
      pass.draw(3);
    }
    pass.end();
    return hasSubject ? 1 : 0;
  }

  function renderWaterObjectShadowPass(encoder: any, system: any, waterState: any, device: any) {
    if (!encoder || !system || !system.objectShadowView) {
      return { passes: 0, authored: false, failed: false, selena: 0, selenaFallback: 0 };
    }
    var entry = system.entry || {};
    var hasSubject = waterSystemHasObjectTextureSubject(system);
    var pass = encoder.beginRenderPass({
      label: "gosx-water-object-shadow-pass",
      colorAttachments: [{
        view: system.objectShadowView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    // Object-shadow/compound-shadow pass routed through the generic
    // descriptor-driven Selena WebGPU post-kind render path. See
    // getWaterObjectShadowSelenaDraw above (it selects WaterObjectShadow vs
    // WaterCompoundShadow by the system's active object kind, mirroring the
    // raw hand-written shader's own objectParams.x branch). Falls through to
    // the hand-written waterObjectShadowPipeline path below when Selena
    // isn't usable.
    var selena = 0;
    var selenaFallback = 0;
    var drewSelena = false;
    var pipelineRecord: any = null;
    if (hasSubject) {
      var selenaDraw = getWaterObjectShadowSelenaDraw(system, entry, waterState, device);
      if (selenaDraw) {
        pass.setPipeline(wgpuRequirePipeline(selenaDraw.pipeline));
        pass.setBindGroup(0, selenaDraw.bindGroup);
        pass.draw(3);
        selena = 1;
        drewSelena = true;
      } else {
        selenaFallback = 1;
      }
    }
    if (hasSubject && !drewSelena && waterState.waterObjectShadowPipeline && system.objectTextureBindGroup) {
      // Builtin waterObjectShadowPipeline (SCENE_WATER_OBJECT_SHADOW_FRAGMENT_SOURCE)
      // is the last-resort safety-net fallback now that the hand-written
      // data-prop-authored object-shadow pipeline tier has been retired.
      pass.setPipeline(wgpuRequirePipeline(waterState.waterObjectShadowPipeline));
      pass.setBindGroup(0, system.objectTextureBindGroup);
      pass.draw(3);
    }
    pass.end();
    return {
      passes: 1,
      authored: !!(pipelineRecord && pipelineRecord.authored && hasSubject && !drewSelena),
      failed: !!(pipelineRecord && pipelineRecord.failed),
      selena: selena,
      selenaFallback: selenaFallback,
    };
  }

  function renderWaterObjectMeshShadowPass(encoder: any, system: any, objectList: any, pbrBuffers: any, waterState: any, device: any) {
    if (!encoder || !system || !system.objectShadowView) {
      return { passes: 0, drawCalls: 0, authored: false, failed: false, selena: 0, selenaFallback: 0 };
    }
    if (!waterSystemHasObjectTextureSubject(system) || !Array.isArray(objectList) || objectList.length === 0 || !pbrBuffers) {
      return { passes: 0, drawCalls: 0, authored: false, failed: false, selena: 0, selenaFallback: 0 };
    }
    var entry = system.entry || {};
    var pass = encoder.beginRenderPass({
      label: "gosx-water-object-mesh-shadow-pass",
      colorAttachments: [{
        view: system.objectShadowView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    // Object-mesh-shadow pass routed through the generic descriptor-driven
    // Selena WebGPU render path. See getWaterObjectMeshShadowSelenaDraw /
    // drawWaterObjectProjectedShadowObjectsSelena above. Falls through to
    // the hand-written waterObjectMeshShadowPipeline path below when Selena
    // isn't usable.
    var selena = 0;
    var selenaFallback = 0;
    var drawCalls = 0;
    var pipelineRecord: any = null;
    if (sceneWaterObjectMeshShadowUsesSelena(entry)) {
      var selenaDraw = getWaterObjectMeshShadowSelenaDraw(system, entry, waterState, device);
      if (selenaDraw) {
        pass.setPipeline(wgpuRequirePipeline(selenaDraw.pipeline));
        pass.setBindGroup(0, selenaDraw.bindGroup);
        drawCalls = drawWaterObjectProjectedShadowObjectsSelena(pass, objectList, pbrBuffers, selenaDraw, waterState, device);
        selena = 1;
      } else {
        selenaFallback = 1;
      }
    }
    if (!selena && waterState.waterObjectMeshShadowPipeline && system.objectMeshShadowBindGroup && system.objectMeshShadowUniformBuffer) {
      // Builtin waterObjectMeshShadowPipeline (SCENE_WATER_OBJECT_MESH_SHADOW_*_SOURCE)
      // is the last-resort safety-net fallback now that the hand-written
      // data-prop-authored object-mesh-shadow pipeline tier has been retired.
      device.queue.writeBuffer(system.objectMeshShadowUniformBuffer, 0, sceneWaterObjectMeshShadowUniformData(system, waterState));
      pass.setPipeline(wgpuRequirePipeline(waterState.waterObjectMeshShadowPipeline));
      pass.setBindGroup(0, system.objectMeshShadowBindGroup);
      drawCalls = drawWaterObjectProjectedShadowObjects(pass, objectList, pbrBuffers, waterState, device);
    }
    pass.end();
    return {
      passes: drawCalls > 0 ? 1 : 0,
      drawCalls: drawCalls,
      authored: !!(pipelineRecord && pipelineRecord.authored && drawCalls > 0),
      failed: !!(pipelineRecord && pipelineRecord.failed),
      selena: selena,
      selenaFallback: selenaFallback,
    };
  }
  function sampledStateStale(system: any, wakeChanged: boolean): boolean { return system.stateTextureSyncSeq === 0 || wakeChanged; } // the textures the pool draws from are out of date
  function renderWaterObjectSceneTexturePasses(records: any, encoder: any, bundle: any, materials: any, frameBindGroup: any, pbrBuffers: any, width: any, height: any, toneMap: any, waterState: any, device: any) {
    var stats = sceneEmptyRenderWaterObjectSceneTexturePassesStats();
    if (!encoder || !Array.isArray(records) || records.length === 0) return stats;
    var restoredFrame = false;
    for (var i = 0; i < records.length; i++) {
      var system = records[i] && records[i].system;
      if (!system) continue;
      var entry = system.entry || {};
      var textureSubject = waterSystemHasObjectTextureSubject(system) ? sceneWaterActiveObjectID(entry) || "mesh" : "";
      if (system.waterObjectTextureSubject !== textureSubject) {
        system.waterObjectTextureSubject = textureSubject;
        system.waterObjectTextureReadySlots = 0;
        system.waterObjectTextureSignature = null;
      }
      if (!textureSubject) continue;
      var optics = sceneWaterOpticsFlags(entry, {
        kind: sceneWaterObjectKind(entry),
        displacementScale: Math.max(0, sceneNumber(entry.objectDisplacementScale, 1)),
      });
      if (!optics.object && !optics.reflection && !optics.refraction) continue;
      var objectList = sceneWaterObjectMeshList(bundle, entry);
      stats.waterObjectTextureCandidateObjects += Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects.length : 0;
      stats.waterObjectTextureSelectedObjects += objectList.length;
      if (!stats.waterObjectTextureCandidateProfile) {
        stats.waterObjectTextureCandidateProfile = sceneWaterObjectMeshCandidateProfile(bundle, entry, materials);
      }
      if (!objectList.length || !pbrBuffers || !frameBindGroup) {
        if (!objectList.length) stats.waterObjectTextureFallbackMissingObjects += 1;
        if (!pbrBuffers || !frameBindGroup) stats.waterObjectTextureFallbackMissingResources += 1;
        var fallbackPasses = renderWaterObjectTexturePass(encoder, system, waterState);
        if (fallbackPasses > 0) addWaterObjectTextureStats(stats, system, fallbackPasses, fallbackPasses * 3, 0, fallbackPasses, 0);
        continue;
      }

      var textureSignature = sceneWaterObjectRenderSignature(system, entry, bundle, objectList, true);
      var targetSlots = sceneWaterObjectTextureTargetSlots(system);
      if (system.waterObjectTextureSignature !== textureSignature) {
        system.waterObjectTextureSignature = textureSignature;
        system.waterObjectTextureRefreshRemaining = targetSlots.length;
      }
      var refreshRemaining = Math.max(0, Math.floor(sceneNumber(system.waterObjectTextureRefreshRemaining, 0)));
      if (refreshRemaining <= 0) continue;

      // The adaptive profile already cadences caustics/shadow work; apply
      // that same contract to projected mesh targets. A stressed GPU at
      // balanced/survival quality must not keep paying a viewport-sized duck
      // RTT on every display frame. This sequence is independent from the
      // changing render signature, otherwise motion would bypass cadence by
      // marking the target dirty every frame.
      var objectTextureFrameSeq = Math.max(0, Math.floor(sceneNumber(system.waterObjectTextureFrameSeq, 0)));
      system.waterObjectTextureFrameSeq = objectTextureFrameSeq + 1;
      var objectTextureCadence = Math.max(1, Math.floor(sceneNumber(system.expensivePassCadence, 1)));
      if (objectTextureFrameSeq % objectTextureCadence !== 0) continue;

      var targetWidth = Math.max(1, system.objectTextureWidth || system.objectTextureResolution || WATER_OBJECT_TEXTURE_SIZE);
      var targetHeight = Math.max(1, system.objectTextureHeight || system.objectTextureResolution || WATER_OBJECT_TEXTURE_SIZE);
      // Round-robin independently from refreshRemaining. Continuous object
      // or camera movement changes the signature every frame; deriving the
      // slot from refreshRemaining used to reset moving ducks to refraction
      // forever. The persistent cursor keeps all subtype-required targets
      // fresh while still rendering at most one RTT per frame.
      var refreshCursor = Math.max(0, Math.floor(sceneNumber(system.waterObjectTextureRefreshCursor, 0)));
      var passSlot = targetSlots[refreshCursor % targetSlots.length];
      var emptyPass = { passes: 0, drawCalls: 0, selenaDrawCalls: 0 };
      // A retained texture must stay paired with the projection matrix used
      // to render it. Update only the matrix for the target issued this
      // frame; skipped/alternating targets keep both their pixels and their
      // matching matrix instead of falling through to the current scratch
      // camera and visibly swimming across the water.
      var refraction = emptyPass;
      var reflection = emptyPass;
      var clipped = emptyPass;
      if (passSlot === 0) {
        uploadFrameUniforms(waterState.uniformState, waterState.gpuRes, device, bundle && bundle.camera, targetWidth, targetHeight, false);
        if (system.objectViewProjectionMatrix) {
          system.objectViewProjectionMatrix.set(waterState.uniformState.scratchSelenaViewProjection);
          system.objectViewProjectionReady = true;
        }
        refraction = renderWaterObjectMeshTargetPass(
          encoder,
          system,
          system.objectRefractionView,
          objectList,
          bundle,
          materials,
          frameBindGroup,
          pbrBuffers,
          1,
          "gosx-water-object-mesh-refraction-pass",
          "refraction", waterState, device
        );
      } else {
        uploadWaterReflectionFrameUniforms(waterState.uniformState, waterState.gpuRes, device, bundle && bundle.camera, targetWidth, targetHeight, false);
        if (system.objectReflectionViewProjectionMatrix) {
          system.objectReflectionViewProjectionMatrix.set(waterState.uniformState.scratchSelenaViewProjection);
          system.objectReflectionViewProjectionReady = true;
        }
        if (passSlot === 1) {
          reflection = renderWaterObjectMeshTargetPass(
            encoder,
            system,
            system.objectReflectionView,
            objectList,
            bundle,
            materials,
            frameBindGroup,
            pbrBuffers,
            1,
            "gosx-water-object-mesh-reflection-pass",
            "reflection", waterState, device
          );
        } else {
          clipped = renderWaterObjectMeshTargetPass(
            encoder,
            system,
            system.objectClippedReflectionView,
            objectList,
            bundle,
            materials,
            frameBindGroup,
            pbrBuffers,
            2,
            "gosx-water-object-mesh-clipped-reflection-pass",
            "clipped-reflection", waterState, device
          );
        }
      }
      restoredFrame = true;
      var passCount = refraction.passes + reflection.passes + clipped.passes;
      if (passCount > 0) system.waterObjectTextureReadySlots |= 1 << passSlot;
      var drawCalls = refraction.drawCalls + reflection.drawCalls + clipped.drawCalls;
      var selenaDrawCalls = refraction.selenaDrawCalls + reflection.selenaDrawCalls + clipped.selenaDrawCalls;
      if (passCount > 0) addWaterObjectTextureStats(stats, system, passCount, passCount, drawCalls, 0, selenaDrawCalls);
      system.waterObjectTextureRefreshCursor = (refreshCursor + 1) % targetSlots.length;
      system.waterObjectTextureRefreshRemaining = Math.max(0, refreshRemaining - (passCount > 0 ? 1 : 0));
    }
    if (restoredFrame) {
      // waterState.view is the eye being drawn: the main pass binds this buffer next.
      uploadFrameUniforms(waterState.uniformState, waterState.gpuRes, device, bundle && bundle.camera, width, height, toneMap, { view: waterState.view });
      uploadLights(waterState.uniformState, waterState.gpuRes, device, bundle && bundle.lights, wgpuBundlePhysicalLights(bundle));
    }
    return stats;
  }
