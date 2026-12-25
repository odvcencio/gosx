  // Draws meshes and instanced meshes with WebGPU.
  function webGPUBindPBRObjectAttribute(meshState: any, device: any, pass: any, pbrBuffers: any, attr: any, obj: any, offset: any, count: any) {
    if (webGPUObjectIsSkinned(obj)) return webGPUBindElioSelenaAttribute(meshState, device, pass, obj, attr, count);
    if (obj.retainedGeometry && obj.directVertices) return webGPUBindRetainedMeshAttribute(meshState, device, pass, attr.slot, obj, attr.source === "custom" ? "custom:" + attr.name : attr.source, attr.components);
    var computedRecord = webGPUObjectComputedMorphDrawRecord(obj);
    if (attr.source === "positions") {
      if (computedRecord && webGPUBindComputedMorphBuffer(pass, attr.slot, computedRecord.positionBuffer, count, 3)) return true;
      return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.positions, offset, count);
    }
    if (attr.source === "normals") {
      if (computedRecord && webGPUBindComputedMorphBuffer(pass, attr.slot, computedRecord.normalBuffer, count, 3)) return true;
      return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.normals, offset, count);
    }
    if (attr.source === "uvs") return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.uvs, offset, count);
    if (attr.source === "tangents") {
      if (computedRecord && webGPUBindComputedMorphBuffer(pass, attr.slot, computedRecord.tangentBuffer, count, 4)) return true;
      return webGPUBindSceneMeshVertexBuffer(pass, attr.slot, pbrBuffers && pbrBuffers.tangents, offset, count);
    }
    if (attr.source === "custom") return webGPUBindRetainedMeshAttribute(meshState, device, pass, attr.slot, obj, "custom:" + attr.name, attr.components);
    return false;
  }

  function drawPBRObjects(drawState: any, device: any, pass: any, objectList: any, bundle: any, materials: any, frameBindGroup: any, blendMode: any, depthWrite: any, pbrBuffers: any, stats: any, frameRequest: any = null) {
    var lastMaterialIndex = -1;
    var lastReceiveShadow = null;
    var lastMaterialOwner = null;
    var lastModelOffset = -1;
    var currentPipelineKind = "";
    var objectDepthWrite = depthWrite, worldBuffersBound = false, lean = false;
    function bindMeshAttribute(attr: any, obj: any, offset: any, count: any) {
      if (defRec) { if (defRec.bind(pass, attr)) return true; if (attr.source !== "custom") return false; }
      return webGPUBindPBRObjectAttribute(drawState.meshState, device, pass, pbrBuffers, attr, obj, offset, count);
    }
    function bindPBRPipeline(reflected: any, material = Object.create(null), uv1 = "") {
      var hasDetail = Boolean(material && material.detail), variant = pbrVariant(drawState.pipeState, drawState.gpuRes, device, material), surface = variant === true ? null : variant, ds = wgpuObjectIsDoubleSided(selenaObj, material);
      var kind = hasDetail && !surface ? sceneDetailVariantKey(sceneWebGPUPipelineKind(reflected, "pbr"), true) : (surface ? surface.key + ":" : "") + sceneWebGPUPipelineKind(reflected, "pbr");
      kind += ":" + objectDepthWrite + uv1 + (ds ? ":ds" : "");
      if (surface && surface.groupLayout) pass.setBindGroup(surface.paramsSlot || 2, sceneWebGPUMaterialParams(device, drawState.pipeState.selenaSurfaces, material, surface, drawState.selenaState.frame));
      if (currentPipelineKind === kind) return;
      pass.setPipeline(wgpuRequirePipeline(ds ? getPBRPipeline(drawState.pipeState, device, blendMode, objectDepthWrite, reflected ? "cw" : "ccw", variant, uv1, true) : getPBRPipeline(drawState.pipeState, device, blendMode, objectDepthWrite, reflected ? "cw" : "ccw", variant, uv1)));
      lean = wgpuPBRUsesLean(drawState.pipeState, variant);
      pass.setBindGroup(0, lean ? drawState.uniformState._lfg : frameBindGroup);
      currentPipelineKind = kind;
      lastMaterialIndex = -1;
      lastReceiveShadow = null;
      lastMaterialOwner = null;
    }
    const recDraw = () => { if (frameRequest) frameRequest.record(obj.id); if (stats) stats.meshDrawCalls = (stats.meshDrawCalls || 0) + 1; };
    for (var i = 0; i < objectList.length; i++) {
      var obj = objectList[i];
      if (obj._crowdBatch === true || obj._crowdSkin) continue;
      var defRec = drawState?.deformableHost?.getDrawRecord?.(obj.id);
      if (!defRec && drawState?.deformableSkipIds?.has(obj.id)) continue;
      var matIndex = sceneNumber(obj.materialIndex, 0);
      var mat = materials[matIndex] || null;
      objectDepthWrite = sceneOverlayDepthState(obj, drawState.pipeState.wboitActive ? false : sceneTransmissionDepthWrite(obj, mat, depthWrite));
      var receiveShadow = !!obj.receiveShadow;
      var offset = Math.max(0, Math.floor(obj.vertexOffset));
      var count = obj.vertexCount;
      var isSkinned = !defRec && webGPUObjectIsSkinned(obj);
      var computedMorphRecord = !isSkinned ? webGPUObjectComputedMorphDrawRecord(obj) : null;
      if (isSkinned || computedMorphRecord || obj.retainedGeometry || defRec) worldBuffersBound = false;
      // Mesh, instanced and imported geometry use CCW winding. Cull back
      // faces unless the author requests doubleSided. Shadow depth uses
      // front-face culling, as checked by render/bundle/shadow_drift_test.go
      // and the scene geometry winding tests.
      var reflectedDirect = !defRec && sceneWebGPUObjectReflected(obj), selenaObj = defRec?.owner || obj;
      var selenaResource = drawState.pipeState._nrP ? null : getObjectSelenaPipeline(function(m: any, b: any, d: any, o: any) { return drawState.pipeState.wboitActive ? sceneWebGPUSelenaWBOITPipeline(drawState.pipeState, drawState.selenaState, device, m, o) : getSelenaPipeline(drawState.pipeState, drawState.selenaState, device, m, b, d, o); }, selenaObj, mat, blendMode, sceneOverlayDepthState(obj, depthWrite));
      if (selenaResource) {
        worldBuffersBound = false;
        var selenaKey = "selena:" + (isSkinned ? "skin:" : "") + (mat && mat.key || matIndex) + sceneWebGPUSelenaPipelineSuffix(selenaObj, reflectedDirect);
        if (currentPipelineKind !== selenaKey) {
          pass.setPipeline(wgpuRequirePipeline(selenaResource.pipeline));
          currentPipelineKind = selenaKey;
        }
        var selenaBG = createSelenaBindGroup(drawState.meshState, drawState.selenaState, device, mat, selenaResource, selenaObj);
        if (selenaBG) {
          pass.setBindGroup(0, selenaBG);
          var allBound = true;
          for (var ai = 0; ai < selenaResource.attrs.length; ai++) {
            if (!bindMeshAttribute(selenaResource.attrs[ai], obj, offset, count)) {
              allBound = false;
              break;
            }
          }
          // Fail closed: skip the whole object (and its draw-call stat)
          // when any declared attribute could not be bound.
          if (!allBound) continue;
          if (defRec) defRec.draw(pass, true);
          else { var selenaIndexCount = webGPUSelenaIndexCount(drawState.meshState, device, pass, obj); if (selenaIndexCount > 0) pass.drawIndexed(selenaIndexCount); else pass.draw(count); }
          recDraw(); continue;
        }
      }
      if (mat && mat.detail) pass.setBindGroup(2, sceneWebGPUUploadDetail(device, drawState.pipeState.detailResources, mat, drawState.pipeState.detailEnabled));
      const getMatBG = (m: any, r: any, o: any) => createMaterialBindGroup(drawState.uniformState, drawState.gpuRes, drawState.meshState, device, m, r, o, lean ? drawState.gpuRes._lmb : (m?.detail && drawState.gpuRes.detailPackedLayout || drawState.gpuRes.materialBindGroupLayout));
      // Which of the second UV set and the vertex colors this draw reads.
      const uv1 = window.__gosx_scene3d_asset_ext.uv1, uv1Key = defRec ? "" : uv1.gpuWanted(obj, mat);
      if (isSkinned || defRec) {
        bindPBRPipeline(reflectedDirect, mat, uv1Key);
        var dynBG = webGPUFrameMaterialGroup(drawState.uniformState.materialFrame, matIndex, mat, receiveShadow, lean, getMatBG), dynOwner = defRec ? dynBG : (mat || obj);
        if (matIndex !== lastMaterialIndex || receiveShadow !== lastReceiveShadow || dynOwner !== lastMaterialOwner || lastModelOffset !== 0) {
          pass.setBindGroup(1, dynBG, [0]); lastModelOffset = 0; lastMaterialIndex = matIndex; lastReceiveShadow = receiveShadow; lastMaterialOwner = dynOwner;
        }
        if (defRec) { defRec.draw(pass); recDraw(); }
        else if (webGPUBindElioSkinnedBuffers(drawState.meshState, device, pass, obj, count) && webGPUBindExtraStreams(drawState, device, pass, obj, count, uv1Key)) {
          var sIdx = webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj);
          if (sIdx > 0) pass.drawIndexed(sIdx); else pass.draw(count);
          recDraw();
        }
        continue;
      }
      bindPBRPipeline(reflectedDirect, mat, uv1Key);
      var matBG = webGPUFrameMaterialGroup(drawState.uniformState.materialFrame, matIndex, mat, receiveShadow, lean, getMatBG);
      var modelOffset = webGPUCutawayOffset(drawState.uniformState.materialFrame, obj);
      if (matIndex !== lastMaterialIndex || receiveShadow !== lastReceiveShadow || matBG !== lastMaterialOwner || modelOffset !== lastModelOffset) {
        drawState.modelDynamicOffsets[0] = modelOffset;
        pass.setBindGroup(1, matBG, drawState.modelDynamicOffsets);
        lastMaterialIndex = matIndex; lastReceiveShadow = receiveShadow; lastMaterialOwner = matBG; lastModelOffset = modelOffset;
      }
      if (computedMorphRecord) {
        if (!webGPUBindComputedMorphBuffer(pass, 0, computedMorphRecord.positionBuffer, count, 3) ||
            !webGPUBindComputedMorphBuffer(pass, 1, computedMorphRecord.normalBuffer, count, 3) ||
            !webGPUBindSceneMeshVertexBuffer(pass, 2, pbrBuffers && pbrBuffers.uvs, offset, count) ||
            !webGPUBindComputedMorphBuffer(pass, 3, computedMorphRecord.tangentBuffer, count, 4) || !webGPUBindExtraStreams(drawState, device, pass, obj, count, uv1Key)) continue;
        pass.draw(count); recDraw(); continue;
      }
      if (obj.retainedGeometry) {
        if (!webGPUBindRetainedPBR(drawState.meshState, device, pass, obj) || !webGPUBindExtraStreams(drawState, device, pass, obj, count, uv1Key)) continue;
        var pbrIndexCount = webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj);
        if (pbrIndexCount > 0) pass.drawIndexed(pbrIndexCount); else pass.draw(count);
        recDraw(); continue;
      }
      if (!worldBuffersBound) worldBuffersBound = wgpuBindWorldMeshBuffers(pass, pbrBuffers);
      if (!worldBuffersBound) continue;
      uv1Key ? (worldBuffersBound = false, uv1.gpuDraw(device, pass, obj, offset, count, webGPUBindSceneMeshVertexBuffer, pbrBuffers, drawState.pipeState._owner, uv1Key)) : pass.draw(count, 1, offset);
      recDraw();
    }
  }

  function instancedMeshTransformData(drawState: any, device: any, mesh: any, count: any) {
    if (!mesh || count <= 0 || !mesh.transforms) return null;
    if (!mesh._cachedTransforms) mesh._cachedTransforms = scenePrepareInstancedTransforms(webGPUInstancedCacheOwner(drawState, device, mesh.id, mesh), mesh.transforms);
    var data = mesh._cachedTransforms;
    return data && data.length >= count * 16 ? data : null;
  }

  function instancedMeshColorData(drawState: any, device: any, mesh: any, count: any) {
    if (!mesh || count <= 0) return null;
    return mesh._cachedInstanceColors = scenePrepareInstancedColors(webGPUInstancedCacheOwner(drawState, device, mesh.id, mesh), mesh.colors, count, true);
  }

  function getInstancedGeometry(drawState: any, device: any, mesh: any) {
    if (typeof generateInstancedGeometry !== "function") return null; var custom = wgpuResolveInstancedBufferGeometry(drawState, device, mesh, generateInstancedGeometry); if (custom) return custom;
    var kind = typeof normalizeInstancedGeometryKind === "function"
      ? normalizeInstancedGeometryKind(mesh && mesh.kind)
      : (typeof mesh.kind === "string" ? mesh.kind.toLowerCase() : "box");
    var size = sceneNumber(mesh && mesh.size, 0);
    var w = sceneNumber(mesh.width, 1);
    var h = sceneNumber(mesh.height, 1);
    var d = sceneNumber(mesh.depth, 1);
    var r = sceneNumber(mesh.radius, 0.5);
    var rt = sceneNumber(mesh.radiusTop, r);
    var rb = sceneNumber(mesh.radiusBottom, r);
    var tube = sceneNumber(mesh.tube, 0.3);
    var s = sceneNumber(mesh.segments, 32);
    var radial = sceneNumber(mesh.radialSegments, 32);
    var tubular = sceneNumber(mesh.tubularSegments, 16);
    const plainBox = mesh.unlit === true && (kind === "cube" || kind === "box");
    var key = kind + (plainBox ? ":unlit:" : ":") + size + ":" + w + ":" + h + ":" + d + ":" + r + ":" + rt + ":" + rb + ":" + tube + ":" + s + ":" + radial + ":" + tubular;
    if (drawState.instancedGeometryCache[key]) return drawState.instancedGeometryCache[key];
    var geom = generateInstancedGeometry(kind, {
      size: size, width: w, height: h, depth: d, radius: r, radiusTop: rt, radiusBottom: rb,
      tube: tube, segments: s, radialSegments: radial, tubularSegments: tubular,
    });
    if (plainBox && geom?.vertexCount === 36) {
      // Reuse corners within each face. Solid instances can share them across faces as well.
      geom._box = true; geom.indexCount = 36;
      geom.indices = Uint32Array.from({ length: 36 }, (_, i) => i % 6 === 3 ? i - 3 : i % 6 === 4 ? i - 2 : i);
    }
    drawState.instancedGeometryCache[key] = geom;
    return geom;
  }

  function ensureInstancedGeometryGPUBuffer(drawState: any, device: any, geom: any, slot: any, data: any) {
    return wgpuCachedTrackedBuffer(drawState.meshState, device, geom, slot, data, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, false);
  }

  // Persistent mesh IDs own buffers and groups across transient draw records.
  function webGPUInstancedCacheOwner(drawState: any, device: any, meshId = "", fallback?: any, namespace = "instanced") {
    if (!meshId) return fallback;
    var key = namespace + ":" + meshId;
    var owner = drawState.instancedCacheOwners.get(key);
    if (!owner) {
      owner = { meshId: meshId, seenEpoch: 0, touchedEpoch: drawState.meshState.instancedCacheOwnerEpoch };
      drawState.instancedCacheOwners.set(key, owner);
    }
    owner.seenEpoch = drawState.meshState.instancedCacheOwnerEpoch;
    owner.touchedEpoch = drawState.meshState.instancedCacheOwnerEpoch;
    return owner;
  }

  // Retire buffer owners after 120 frames without a draw.
  function webGPUSweepInstancedCacheOwners(drawState: any, device: any) { wgpuSweepInstancedGeometry(drawState, device);
    drawState.instancedCacheOwners.forEach(function(owner: any, meshId: any) {
      if (drawState.meshState.instancedCacheOwnerEpoch - owner.seenEpoch <= 120) return;
      var slots = Object.keys(owner).filter(function(slot) { return drawState.meshState.pointsEntryGPUBuffers.has(owner[slot]); });
      for (var i = 0; i < slots.length; i++) {
        var buffer = owner[slots[i]];
        if (!buffer) continue;
        drawState.meshState.pointsEntryGPUBuffers.delete(buffer);
        destroyRendererGPUResource(buffer);
      }
      drawState.instancedCacheOwners.delete(meshId);
    });
  }

  // Use an inert host until the compute chunk registers GPU-driven instancing.
  // Pass the renderer's shader factories to keep pipeline layouts compatible.
  function webGPUGPUDrivenHost(drawState: any, device: any) {
    var host = drawState.gpuDrivenHosts.get("host");
    if (host) return host;
    var api = typeof window !== "undefined" ? window.__gosx_scene3d_api : null;
    if (!device || !api || typeof api.createSceneGPUDrivenHost !== "function") return SCENE_GPU_DRIVEN_INERT_HOST;
    host = api.createSceneGPUDrivenHost(device, {
      onResourceReady: drawState.pipelineGuard.changed,
      createFrameBindGroupLayout: wgpuCreateFrameBindGroupLayout,
      createMaterialBindGroupLayout: wgpuCreateMaterialBindGroupLayout,
      createShadowBindGroupLayout: wgpuCreateShadowBindGroupLayout,
      pbrInstancedVertexWGSL: WGSL_PBR_INSTANCED_VERTEX,
      pbrFragmentWGSL: WGSL_PBR_FRAGMENT,
      shadowInstancedVertexWGSL: WGSL_SHADOW_INSTANCED_VERTEX,
      shadowFragmentWGSL: WGSL_SHADOW_FRAGMENT,
      pbrVertexLayout: WGPU_PBR_VERTEX_LAYOUT,
      shadowVertexLayout: WGPU_SHADOW_VERTEX_LAYOUT,
      blendState: wgpuBlendState,
      instancedMeshCount: instancedMeshCount,
      instancedMeshMaterial: instancedMeshMaterial,
      surfaceVariant: function(material: any) {
        return wgpuInstancedSurface(pbrVariant(drawState.pipeState, drawState.gpuRes, device, material, true));
      },
      instancedMeshColorData: function(mesh: any, count: any) { return instancedMeshColorData(drawState, device, mesh, count); },
      getInstancedGeometry: function(mesh: any) { return getInstancedGeometry(drawState, device, mesh); }, unindexInstancedGeometry: function(geom: any) { return unindexInstancedGeometry(geom); },
      ensureInstancedGeometryGPUBuffer: function(geom: any, slot: any, data: any) { return ensureInstancedGeometryGPUBuffer(drawState, device, geom, slot, data); },
      instancedCullRadius: webGPUInstancedCullRadius,
      normalPassStage: function(module: any, cullMode: any) { const p = drawState.pipeState; return p._nrP ? wgpuPBRFragmentStage(module, wgpuActivePBRTarget(p, cullMode === "none"), "opaque", cullMode) : null; },
      drawInstancedMeshes: function(pass: any, meshList: any, materials: any, blendMode: any, depthWrite: any) { return drawInstancedMeshes(drawState, device, pass, meshList, materials, blendMode, depthWrite); },
    });
    drawState.gpuDrivenHosts.set("host", host);
    return host;
  }

  const sceneIdleWebGPUCrowd = {
    present: () => false, beginFrame() {}, lightView() {}, drawShadow() {}, prepareMainPass() {}, splitsMainPass: () => false, encodeLateCull: () => false, drawLatePass() {},
    drawColor: () => 0, splitMainPass: (_encoder: any, pass: any) => pass, resumeMainPass() {},
    finishEncoding() {}, endFrame: () => SCENE_WEBGPU_CROWD_IDLE_STATS, dispose() {},
  };
  const SCENE_WEBGPU_CROWD_IDLE_STATS = Object.freeze({});
  // webGPUCrowdHost returns this renderer's crowd host. The
  // hooks bind a batch record's retained geometry and its material group.
  function webGPUCrowdHost(drawState: any, device: any) {
    var host = drawState.gpuDrivenHosts.get("crowd");
    if (host) return host;
    const api = (window as any).__gosx_scene3d_webgpu_crowd_api;
    if (!api) return sceneIdleWebGPUCrowd;
    host = api.createSceneWebGPUCrowd(device, {
    SCENE_WEBGPU_CUTAWAY_CROWD_WGSL, WGPU_PBR_VERTEX_LAYOUT, WGPU_SHADOW_VERTEX_LAYOUT,
    WGSL_AFFINE_NORMAL, WGSL_FRAME_STRUCTS, WGSL_PBR_FRAGMENT, WGSL_SHADOW_FRAGMENT,
    sceneWebGPUColorFragment, sceneWebGPUColorTarget, webGPUCutawayCrowdParams, wgpuBlendState,
    wgpuCreateFrameBindGroupLayout, wgpuCreateMaterialBindGroupLayout,
    wgpuCreateShadowBindGroupLayout, wgpuCreateValidatedPipeline, wgpuPipelineValidation,
    wgpuRequirePipeline,
      bindAttribute: function(pass: any, slot: number, obj: any, key: string, components: number) { return webGPUBindRetainedMeshAttribute(drawState.meshState, device, pass, slot, obj, key, components); },
      bindIndex: function(pass: any, obj: any) { return webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj); },
      materialGroup: function(record: any, materials: any) {
        var index = sceneNumber(record.materialIndex, 0);
        return webGPUFrameMaterialGroup(drawState.uniformState.materialFrame, index, materials[index] || null, !!record.receiveShadow, false, function(m: any, r: any, o: any) { return createMaterialBindGroup(drawState.uniformState, drawState.gpuRes, drawState.meshState, device, m, r, o); });
      },
    });
    drawState.gpuDrivenHosts.set("crowd", host);
    return host;
  }
  function ensureInstancedTransformGPUBuffer(drawState: any, device: any, mesh: any, data: any, label?: string, forceUpload?: boolean) {
    var owner = webGPUInstancedCacheOwner(drawState, device, mesh?.id, mesh), state = drawState.meshState; if (!owner || !data) return null;
    var count = instancedMeshCount(mesh), size = Math.max(64, count * 64), buffer = owner._gosxWGPUInstanceTransformBuffer;
    if (!state.pointsEntryGPUBuffers.has(buffer) || wgpuTrackedBufferSize(buffer) < size) {
      if (state.pointsEntryGPUBuffers.delete(buffer)) try { buffer.destroy(); } catch (_err) {}
      buffer = owner._gosxWGPUInstanceTransformBuffer = device.createBuffer({ label, size, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      try { buffer._gosxByteLength = size; } catch (_err) {} state.pointsEntryGPUBuffers.add(buffer);
      owner._gosxWGPUInstanceTransformUpload = { source: null, capacity: size / 64, count: 0, revision: null, ownedTransformRev: null };
    }
    var upload = owner._gosxWGPUInstanceTransformUpload, ownedRev = wgpuInstancedOwnedRevision(mesh, "transforms", data), revChange = Number.isFinite(mesh._gosxTransformChange?.revision) ? mesh._gosxTransformChange : null;
    if (!revChange && ownedRev === null && forceUpload === undefined) {
      if (upload.cullEpoch === state.instancedCacheOwnerEpoch && upload.source === mesh.transforms && upload.count === count) return buffer;
      upload.source = null; return wgpuStablePBRAttributeBuffer(state, device, "snapshot", data.length === count * 16 ? data : data.subarray(0, count * 16), upload.mutable ||= { buffer }, "buffer");
    }
    if (revChange && typeof window !== "undefined" && window.__gosx_scene3d_api?.sceneUploadInstancedStream) { window.__gosx_scene3d_api.sceneUploadInstancedStream(device, buffer, data, mesh.transforms, count, revChange, upload, 16); upload.revision = revChange.revision; }
    else if (forceUpload || upload.source !== mesh.transforms || upload.count !== count || upload.ownedTransformRev !== ownedRev) { device.queue.writeBuffer(buffer, 0, data, 0, count * 16); upload.revision = null; }
    upload.mutable = null; upload.cullEpoch = forceUpload === undefined ? -1 : state.instancedCacheOwnerEpoch; upload.source = mesh.transforms; upload.count = count; upload.ownedTransformRev = ownedRev; return buffer;
  }
  function ensureInstancedColorGPUBuffer(drawState: any, device: any, mesh: any, data: any) {
    return wgpuStablePBRAttributeBuffer(drawState.meshState, device, "_gosxWGPUInstanceColorSnapshot", data, webGPUInstancedCacheOwner(drawState, device, mesh && mesh.id) || mesh, "_gosxWGPUInstanceColorBuffer", wgpuInstancedOwnedRevision(mesh, "colors", data));
  }
  // Overlay phase: runs after the alpha and additive passes (see sceneOverlaySteps).
  function wgpuDrawOverlayPass(ctx: any, pass: any, drawList: any, instancedDrawList: any, bundle: any, materials: any) {
    for (var step of sceneOverlaySteps(drawList && drawList.overlay, instancedDrawList && instancedDrawList.overlay, materials)) {
      if (step.mesh) { pass.setBindGroup(0, ctx.frameBindGroup); drawInstancedMeshes(ctx.drawState, ctx.device, pass, [step.mesh], materials, step.blend, false); }
      else drawPBRObjects(ctx.drawState, ctx.device, pass, step.objects, bundle, materials, ctx.frameBindGroup, step.blend, false, ctx.buffers, ctx.stats, ctx.frameRequest);
    }
  }

  function buildInstancedDrawList(drawState: any, device: any, bundle: any, materials: any) {
    var meshes = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    var opaque = [];
    var alpha = [];
    var additive = [], overlay = [];
    for (var i = 0; i < meshes.length; i++) {
      var mesh = meshes[i];
      if (!mesh || mesh.viewCulled) continue;
      if (instancedMeshCount(mesh) <= 0) continue;
      // The GPU-driven host reads packed records directly; other paths expand them on first read.
      if (!(mesh._quantizedTRS && !mesh.parentNode && mesh.cullBackend !== "cpu") && !instancedMeshTransformData(drawState, device, mesh, instancedMeshCount(mesh))) continue;
      if (mesh.cullBackend === "cpu" && !(mesh = wgpuCpuCulledMesh(mesh, instancedMeshTransformData(drawState, device, mesh, instancedMeshCount(mesh)), instancedMeshColorData(drawState, device, mesh, instancedMeshCount(mesh)), drawState.uniformState.scratchSelenaViewProjection, webGPUInstancedCullRadius(mesh)))) continue;
      var mat = instancedMeshMaterial(mesh, materials);
      var pass = scenePBRObjectRenderPass(mesh, mat);
      if (pass === "alpha") alpha.push(mesh);
      else if (pass === "additive") additive.push(mesh);
      else if (pass === "overlay") overlay.push(mesh);
      else opaque.push(mesh);
    }
    alpha.sort(scenePBRDepthSort);
    additive.sort(scenePBRDepthSort);
    return { opaque: opaque, alpha: alpha, additive: additive, overlay: overlay };
  }
  function wgpuCachePassBindings(pass: any) {
    if (!pass) return pass;
    const c: any = { pipeline: null, groups: new Map(), vertices: new Map(), index: null }, f = Object.create(null);
    if (typeof pass.executeBundles === "function") f.executeBundles = (bundles: any) => { pass.executeBundles(bundles); c.pipeline = c.index = null; c.groups.clear(); c.vertices.clear(); };
    var wrap = (name: string, key: (a: any[]) => any, same: (x: any, y: any) => boolean) => {
      var fn = pass[name]; if (typeof fn !== "function") return;
      f[name] = (...a: any[]) => {
        var id = key(a), old = name === "setPipeline" ? c.pipeline : name === "setBindGroup" ? c.groups.get(id.slot) : name === "setVertexBuffer" ? c.vertices.get(id.slot) : c.index;
        if (same(old, id)) return; fn.apply(pass, a);
        if (name === "setPipeline") c.pipeline = id.value; else if (name === "setBindGroup") c.groups.set(id.slot, id); else if (name === "setVertexBuffer") c.vertices.set(id.slot, id); else c.index = id;
      };
    };
    wrap("setPipeline", a => ({ value: a[0] }), (x, y) => !!x && x === y.value);
    wrap("setBindGroup", a => ({ slot: a[0], value: a[1], offsets: Array.from(a[2] || []) }), (x, y) => !!x && x.value === y.value && x.offsets.length === y.offsets.length && x.offsets.every((v: any, i: number) => v === y.offsets[i]));
    wrap("setVertexBuffer", a => ({ slot: a[0], value: a[1], offset: a[2] || 0, size: a[3] }), (x, y) => !!x && x.value === y.value && x.offset === y.offset && x.size === y.size);
    wrap("setIndexBuffer", a => ({ value: a[0], format: a[1], offset: a[2] || 0, size: a[3] }), (x, y) => !!x && x.value === y.value && x.format === y.format && x.offset === y.offset && x.size === y.size);
    // Native commands and getters require the original GPURenderPassEncoder receiver.
    return new Proxy(f, { get(methods, key) {
      if (key in methods) return methods[key];
      const value = pass[key]; return typeof value === "function" ? methods[key] = value.bind(pass) : value;
    } });
  }
  // Whether a batch may skip GPU culling and draw every instance. The cull update
  // and the draw both ask, so a batch never skips one and then fails the other.
  function wgpuDenseDirectEligible(mesh: any, gpuDriven: any, mat: any, drawState: any): boolean { return !gpuDriven.owns(mesh) && webGPUBuiltinCullEligible(mesh) && !mat?.detail && !mesh.castShadow && !drawState.taaEnabled; }
  function wgpuDrawDirectInstanced(drawState: any, device: any, pass: any, mesh: any, geom: any, opts: any) {
    pass.setPipeline(wgpuRequirePipeline(opts.meshDS ? getPBRInstancedPipeline(drawState.pipeState, device, opts.blendMode, opts.meshDepthState, opts.variant, true) : getPBRInstancedPipeline(drawState.pipeState, device, opts.blendMode, opts.meshDepthState, opts.variant)));
    pass.setVertexBuffer(0, ensureInstancedGeometryGPUBuffer(drawState, device, geom, "_gosxWGPUInstancedPositionBuffer", geom.positions)); pass.setVertexBuffer(1, ensureInstancedGeometryGPUBuffer(drawState, device, geom, "_gosxWGPUInstancedNormalBuffer", geom.normals)); pass.setVertexBuffer(2, ensureInstancedGeometryGPUBuffer(drawState, device, geom, "_gosxWGPUInstancedUVBuffer", geom.uvs)); pass.setVertexBuffer(3, ensureInstancedGeometryGPUBuffer(drawState, device, geom, "_gosxWGPUInstancedTangentBuffer", geom.tangents));
    pass.setVertexBuffer(4, ensureInstancedTransformGPUBuffer(drawState, device, mesh, opts.transformData)); pass.setVertexBuffer(5, ensureInstancedColorGPUBuffer(drawState, device, mesh, instancedMeshColorData(drawState, device, mesh, opts.instanceCount))); wgpuDrawInstancedGeometry(drawState, device, pass, geom, opts.instanceCount);
  }
  function drawInstancedMeshes(drawState: any, device: any, pass: any, meshList: any, materials: any, blendMode: any, depthWrite: any) {
    const materialFor = wgpuInstancedGroups(drawState, device, materials);
    const bindings = { pipeline: null as object | null, instanceSlot: -1 };
    let boundFrame: any, boundMaterial: any;
    const gpuDriven = webGPUGPUDrivenHost(drawState, device);
    pass = wgpuCachePassBindings(pass);
    for (var i = 0; i < meshList.length; i++) {
      var mesh = meshList[i], instanceCount = instancedMeshCount(mesh);
      var packed = mesh._quantizedTRS && !mesh.parentNode && gpuDriven.owns(mesh);
      var transformData: any = packed || instancedMeshTransformData(drawState, device, mesh, instanceCount), matrices = () => packed ? instancedMeshTransformData(drawState, device, mesh, instanceCount) : transformData;
      if (!transformData) continue;
      var geom = getInstancedGeometry(drawState, device, mesh);
      if (!geom || geom.vertexCount <= 0) continue;
      var mat = instancedMeshMaterial(mesh, materials), variant = pbrVariant(drawState.pipeState, drawState.gpuRes, device, mat, true), surface = wgpuInstancedSurface(variant);
      var meshDepthWrite = sceneTransmissionDepthWrite(mesh, mat, depthWrite), meshDepthState = sceneOverlayDepthState(mesh, meshDepthWrite);
      if (wgpuDrawInstancedAuthored(drawState, device, pass, mesh, geom, mat, { blend: blendMode, depth: meshDepthState, doubleSided: wgpuObjectIsDoubleSided(mesh, mat), count: instanceCount, get transforms() { return matrices(); } })) {
        boundFrame = boundMaterial = null; bindings.pipeline = null; bindings.instanceSlot = -1; continue;
      }
      var lean = !(meshDepthWrite && gpuDriven.owns(mesh)) && wgpuPBRUsesLean(drawState.pipeState, variant);
      const frameGroup = lean ? drawState.uniformState._lfg : drawState.uniformState._ffg;
      const materialGroup = materialFor(mesh, mat, lean);
      if (frameGroup !== boundFrame) pass.setBindGroup(0, boundFrame = frameGroup);
      if (materialGroup !== boundMaterial) pass.setBindGroup(1, boundMaterial = materialGroup, [0]);
      if (bindings.instanceSlot === 2 && (mat?.detail || surface?.groupLayout)) bindings.instanceSlot = -1;
      if (mat && mat.detail) pass.setBindGroup(2, sceneWebGPUUploadDetail(device, drawState.pipeState.detailResources, mat, drawState.pipeState.detailEnabled));
      wgpuBindInstancedSurfaceGroup(pass, device, drawState.pipeState.selenaSurfaces, mat, surface, drawState.selenaState.frame);
      if (gpuDriven.drawMesh(pass, mesh, meshDepthWrite, bindings)) continue;
      bindings.pipeline = null; bindings.instanceSlot = -1;
      if (!(transformData = matrices())) continue;
      var meshId = (typeof mesh.id === "string" && mesh.id) ? mesh.id : ("mesh-" + i);
      var cullRecord = instancedMeshUsesCull(mesh) ? drawState.instancedCullSystems.get(meshId) : null;
      var cullSys = cullRecord && cullRecord.system;
      var meshDS = wgpuObjectIsDoubleSided(mesh, mat);
      var denseDirect = !!cullRecord?.denseDirect && wgpuDenseDirectEligible(mesh, gpuDriven, mat, drawState);
      if (wgpuSolidInstance(drawState.pipeState, mesh, mat, variant, blendMode, meshDepthState, meshDS)) { wgpuDrawSolidInstances(drawState, device, pass, mesh, geom, wgpuInstancedCullReady(cullSys, surface) && !denseDirect ? cullSys : null, lean, transformData); continue; }
      if (denseDirect || !wgpuInstancedCullReady(cullSys, surface)) {
        wgpuDrawDirectInstanced(drawState, device, pass, mesh, geom, { blendMode, meshDepthState, variant, meshDS, transformData, instanceCount });
        continue;
      }
      var useIdx = !!(cullSys.indexed && wgpuInstancedIndicesValidCached(geom) && typeof pass.drawIndexedIndirect === "function");
      var cullGeom = useIdx ? geom : (geom.indices ? unindexInstancedGeometry(geom) : geom);
      const pipeline = cullSys.matrixInput ? getPBRInstancedPipeline : getPBRInstancedCullPipeline;
      pass.setPipeline(wgpuRequirePipeline(pipeline(drawState.pipeState, device, blendMode, meshDepthState, variant, meshDS)));
      pass.setVertexBuffer(0, ensureInstancedGeometryGPUBuffer(drawState, device, cullGeom, "_gosxWGPUInstancedPositionBuffer", cullGeom.positions));
      pass.setVertexBuffer(1, ensureInstancedGeometryGPUBuffer(drawState, device, cullGeom, "_gosxWGPUInstancedNormalBuffer", cullGeom.normals));
      pass.setVertexBuffer(2, ensureInstancedGeometryGPUBuffer(drawState, device, cullGeom, "_gosxWGPUInstancedUVBuffer", cullGeom.uvs));
      pass.setVertexBuffer(3, ensureInstancedGeometryGPUBuffer(drawState, device, cullGeom, "_gosxWGPUInstancedTangentBuffer", cullGeom.tangents));
      wgpuBindCullOutput(drawState, device, pass, mesh, cullSys, instanceCount);
      if (useIdx) { pass.setIndexBuffer(wgpuCachedTrackedBuffer(drawState.meshState, device, geom, "_gosxWGPUInstancedIndexBuffer", geom.indices, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, false), "uint32"); pass.drawIndexedIndirect(cullSys.drawArgsBuf, 0); }
      else pass.drawIndirect(cullSys.drawArgsBuf, 0);
    }
  }

  // webGPUShadowComputeBounds is the box that the shadow maps of a frame must
  // cover: ordinary meshes, terrain and each instance of an instanced mesh.
  // fallback stands in for it when the scene has none of them.
  function webGPUShadowComputeBounds(drawState: any, device: any, bundle: any, fallback: any = { minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 }) {
    return sceneShadowComputeBounds(bundle, false, (mesh: any) => {
      if (mesh.shadowCulled !== undefined ? mesh.shadowCulled : mesh.viewCulled) return null;
      var count = instancedMeshCount(mesh);
      if (mesh._quantizedTRS && !mesh.parentNode && mesh._quantizedTRS.bounds) {
        // Cell AABB padded by the local bounds at the largest scale: no CPU expansion.
        var qb = mesh._quantizedTRS, lb = instancedLocalBounds(mesh), reach = Math.max(Math.abs(lb.minX), Math.abs(lb.maxX), Math.abs(lb.minY), Math.abs(lb.maxY), Math.abs(lb.minZ), Math.abs(lb.maxZ)) * 1.7320508075688772 * qb.maxScale;
        return {
          minX: qb.bounds.minX - reach, minY: qb.bounds.minY - reach, minZ: qb.bounds.minZ - reach,
          maxX: qb.bounds.maxX + reach, maxY: qb.bounds.maxY + reach, maxZ: qb.bounds.maxZ + reach,
        };
      }

      var transforms = instancedMeshTransformData(drawState, device, mesh, count);
      return transforms ? expandInstancedBounds(null, mesh, transforms, count) : null;
    }) || fallback;
  }

  function drawInstancedShadowMeshes(drawState: any, device: any, pass: any, bundle: any, lightSlot = 0) {
    var meshes = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    var materials = Array.isArray(bundle && bundle.materials) ? bundle.materials : [];
    var drew = false, indirectBound = false;
    for (var i = 0; i < meshes.length; i++) {
      var mesh = meshes[i];
      if (!mesh || (mesh.shadowCulled !== undefined ? mesh.shadowCulled : mesh.viewCulled) || !mesh.castShadow) continue;
      var casterMat = instancedMeshMaterial(mesh, materials);
      var cutoff = drawState.gpuRes ? wgpuShadowMaterialAlphaCutoff(casterMat) : 0;
      // A cut-out or reshaped batch draws here: the GPU-driven shadow draws have
      // neither an alpha test nor the material's vertex code.
      var authored = wgpuShadowAuthoredKind(casterMat) === "surface";
      if (!cutoff && !authored && lightSlot >= 0 && webGPUGPUDrivenHost(drawState, device).drawShadowMesh(pass, mesh, lightSlot, indirectBound)) {
        indirectBound = true;
        drew = false;
        continue;
      }
      var instanceCount = instancedMeshCount(mesh);
      var transformData = instancedMeshTransformData(drawState, device, mesh, instanceCount);
      if (!transformData) continue;
      var geom = getInstancedGeometry(drawState, device, mesh);
      if (!geom || geom.vertexCount <= 0) continue;
      if (authored && wgpuDrawAuthoredShadowInstances(drawState, device, pass, casterMat, mesh, geom, transformData, instanceCount)) {
        indirectBound = drew = false;
        continue;
      }
      // The pipeline comes first: it creates the layout the bind group uses.
      var alphaPipe = cutoff && geom.uvs ? getShadowAlphaCutoutPipeline(drawState.pipeState, device, false, true) : null;
      var alphaBG = alphaPipe ? wgpuShadowAlphaCutoutBindGroup(drawState, device, casterMat, cutoff) : null;
      if (alphaBG) {
        indirectBound = drew = false;
        pass.setPipeline(wgpuRequirePipeline(alphaPipe));
        pass.setBindGroup(1, alphaBG);
        pass.setVertexBuffer(2, ensureInstancedTransformGPUBuffer(drawState, device, mesh, transformData));
        pass.setVertexBuffer(1, ensureInstancedGeometryGPUBuffer(drawState, device, geom, "_gosxWGPUInstancedUVBuffer", geom.uvs));
      } else {
        if (!drew) {
          indirectBound = false;
          pass.setPipeline(wgpuRequirePipeline(getShadowInstancedPipeline(drawState.pipeState, device)));
          drew = true;
        }
        pass.setVertexBuffer(1, ensureInstancedTransformGPUBuffer(drawState, device, mesh, transformData));
      }
      pass.setVertexBuffer(0, ensureInstancedGeometryGPUBuffer(drawState, device, geom, "_gosxWGPUInstancedShadowPositionBuffer", geom.positions));
      wgpuDrawInstancedGeometry(drawState, device, pass, geom, instanceCount);
    }
  }

  // Publish cull counters across all live systems.
  function webGPUSummarizeCullSystems(drawState: any, device: any) {
    var dispatches = 0;
    var skipped = 0;
    var builtin = 0;
    drawState.instancedCullSystems.forEach(function(record: any) {
      var system = record && record.system;
      if (!system) return;
      dispatches += sceneNumber(system.dispatchCount, 0);
      skipped += sceneNumber(system.skippedDispatchCount, 0);
      if (system.usesBuiltinKernel) builtin += 1;
    });
    return { dispatches: dispatches, skipped: skipped, builtin: builtin };
  }

  // The dry-run recorder and the real bundle encoder must see the same draws.
  function encodeBundleableSceneDraws(drawState: any, device: any, target: any, ctx: any) {
    var passes = [
      { name: "opaque", blend: "opaque", depthWrite: true },
      { name: "alpha", blend: "alpha", depthWrite: false },
      { name: "additive", blend: "additive", depthWrite: false },
    ];
    for (var p = 0; p < passes.length; p++) {
      var spec = passes[p];
      var meshList = ctx.drawList[spec.name];
      if (meshList && meshList.length > 0) {
        drawPBRObjects(drawState, device, target, meshList, ctx.bundle, ctx.materials, ctx.frameBindGroup, spec.blend, spec.depthWrite, ctx.pbrBuffers, null);
      }
      var instancedList = ctx.instancedDrawList[spec.name];
      if (instancedList && instancedList.length > 0) {
        target.setBindGroup(0, ctx.frameBindGroup);
        drawInstancedMeshes(drawState, device, target, instancedList, ctx.materials, spec.blend, spec.depthWrite);
      }
    }
  }
