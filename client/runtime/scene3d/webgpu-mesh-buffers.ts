  // Vertex, skin and morph buffers that the WebGPU renderer keeps between frames.
  function ensureScratch(meshState: any, name: any, length: any) {
    if (name === "positions") { if (!meshState.scratchPositions || meshState.scratchPositions.length < length) meshState.scratchPositions = new Float32Array(length); return meshState.scratchPositions; }
    if (name === "normals") { if (!meshState.scratchNormals || meshState.scratchNormals.length < length) meshState.scratchNormals = new Float32Array(length); return meshState.scratchNormals; }
    if (name === "uvs") { if (!meshState.scratchUVs || meshState.scratchUVs.length < length) meshState.scratchUVs = new Float32Array(length); return meshState.scratchUVs; }
    if (name === "tangents") { if (!meshState.scratchTangents || meshState.scratchTangents.length < length) meshState.scratchTangents = new Float32Array(length); return meshState.scratchTangents; }
    return new Float32Array(length);
  }
  function wgpuCreateTrackedBuffer(meshState: any, device: any, usage: any, dataOrSize: any) {
    var size = typeof dataOrSize === "number"
      ? wgpuAlignUp(Math.max(dataOrSize, 4), 4)
      : wgpuAlignUp(Math.max(dataOrSize.byteLength, 4), 4);
    var buffer = wgpuCreateBuffer(device, usage, dataOrSize);
    try { buffer._gosxByteLength = size; } catch (_err) {}
    meshState.pointsEntryGPUBuffers.add(buffer);
    return buffer;
  }
  function wgpuUploadTrackedBuffer(meshState: any, device: any, usage: any, buffer: any, data: any, state: any) {
    var needed = wgpuAlignUp(Math.max(data && data.byteLength || 0, 4), 4);
    if (state && state.bytesChanged && wgpuTrackedBufferSize(buffer) < needed) {
      if (buffer && typeof buffer.destroy === "function") {
        meshState.pointsEntryGPUBuffers.delete(buffer);
        buffer.destroy();
      }
      buffer = wgpuCreateTrackedBuffer(meshState, device, usage, needed);
    }
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }
  // Owned revisions skip scanning; snapshots guard unowned arrays.
  function wgpuStablePBRAttributeBuffer(meshState: any, device: any, slot: any, typedArray: any, owner = meshState.pbrSceneAttributeCache, bufferSlot = slot + "B", ownedRev: any = null) {
    var frame = owner[slot + "Frame"] || (owner[slot + "Frame"] = { epoch: -1, data: null, rev: null });
    if (ownedRev !== null) {
      if (frame.rev === ownedRev && frame.data === typedArray && meshState.pointsEntryGPUBuffers.has(owner[bufferSlot])) return owner[bufferSlot];
      var ownedBuf = wgpuCachedTrackedBuffer(meshState, device, owner, bufferSlot, typedArray, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true);
      owner[slot] = null; frame.epoch = meshState.instancedCacheOwnerEpoch; frame.data = typedArray; frame.rev = ownedRev;
      return ownedBuf;
    }
    if (frame.epoch === meshState.instancedCacheOwnerEpoch && frame.data === typedArray && meshState.pointsEntryGPUBuffers.has(owner[bufferSlot])) return owner[bufferSlot];
    var snap = owner[slot], changed = !wgpuArrayContentsMatch(snap, typedArray);
    if (changed) { if (snap && snap.length === typedArray.length) snap.set(typedArray); else owner[slot] = snap = typedArray.slice(); }
    var buffer = wgpuCachedTrackedBuffer(meshState, device, owner, bufferSlot, snap, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, changed);
    frame.epoch = meshState.instancedCacheOwnerEpoch; frame.data = typedArray; frame.rev = null; return buffer;
  }
  function wgpuCachedTrackedBuffer(meshState: any, device: any, owner: any, slot: any, typedArray: any, usage: any, dynamic: any) {
    if (!owner || !typedArray) return null;
    // Renderer disposal destroys tracked buffers, but their JS objects
    // still report a size. Reallocate when the current device lacks ownership.
    var staleCandidate = owner[slot];
    if (staleCandidate && !meshState.pointsEntryGPUBuffers.has(staleCandidate)) {
      owner[slot] = null;
      // Drop bind-group pools referencing this foreign buffer.
      var staleBGPool = "_gosxWGPUSBGC" + slot;
      if (Array.isArray(owner[staleBGPool])) owner[staleBGPool] = [];
      // Clear the material bind-group single-entry caches that key on the
      // materialBuffer identity (both shadow and non-shadow variants).
      owner["_gosxWGPUMatBGCache"] = null;
      owner["_gosxWGPUMatBGCacheS"] = null;
    }
    if (typeof sceneCachedBuffer === "function") {
      return sceneCachedBuffer(owner, typedArray, function(data: any) {
        return wgpuCreateTrackedBuffer(meshState, device, usage, data && data.byteLength || 4);
      }, function(buffer: any, data: any, state: any) {
        return wgpuUploadTrackedBuffer(meshState, device, usage, buffer, data, state);
      }, { slot: slot, dynamic: !!dynamic });
    }
    var existing = owner[slot];
    if (!existing || wgpuTrackedBufferSize(existing) < typedArray.byteLength) {
      if (existing && typeof existing.destroy === "function") {
        meshState.pointsEntryGPUBuffers.delete(existing);
        existing.destroy();
      }
      existing = wgpuCreateTrackedBuffer(meshState, device, usage, typedArray && typedArray.byteLength || 4);
      owner[slot] = existing;
      device.queue.writeBuffer(existing, 0, typedArray);
      owner[slot + "Source"] = typedArray;
      return existing;
    }
    if (dynamic || owner[slot + "Source"] !== typedArray) {
      device.queue.writeBuffer(existing, 0, typedArray);
      owner[slot + "Source"] = typedArray;
    }
    return existing;
  }
  function ensurePointsUniformGPUBuffer(meshState: any, device: any, owner: any, uniformData: any) {
    return wgpuCachedTrackedBuffer(meshState, device,
      owner,
      "_gosxWGPUPointsUniformBuffer",
      uniformData,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      true
    );
  }
  function ensurePointsParticleVertexGPUBuffer(meshState: any, device: any, entry: any, particleData: any) {
    return wgpuCachedTrackedBuffer(meshState, device,
      entry,
      "_gosxWGPUPointsParticleVertexBuffer",
      particleData,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      false
    );
  }
  function webGPURetireRetainedMeshAttribute(meshState: any, entry: any, key: any) {
    var record = entry && entry.attributes && entry.attributes[key];
    if (!record) return;
    if (record.buffer) {
      meshState.pointsEntryGPUBuffers.delete(record.buffer);
      try { record.buffer.destroy(); } catch (_err) {}
    }
    meshState.retainedMeshBufferStats.liveBytes = Math.max(0, meshState.retainedMeshBufferStats.liveBytes - record.byteLength);
    meshState.retainedMeshBufferStats.retirements += 1;
    delete entry.attributes[key];
  }
  function webGPURetireRetainedMeshEntry(meshState: any, vertices: any, entry: any) {
    if (!entry) return;
    var keys = Object.keys(entry.attributes || {});
    for (var i = 0; i < keys.length; i++) {
      webGPURetireRetainedMeshAttribute(meshState, entry, keys[i]);
    }
    meshState.retainedMeshAttributeCache.delete(vertices);
  }
  function webGPUBeginRetainedMeshFrame(meshState: any, bundle: any, stamp?: any) {
    meshState.retainedMeshAttributeEpoch += 1;
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    if (stamp && stamp.rows === objects && stamp.count === objects.length) {
      if (meshState.staticBatch?.stamp !== stamp) {
        const members = new WeakSet();
        for (const row of objects) members.add(row.vertices);
        meshState.staticBatch = { stamp, members, live: -1 };
      }
      return;
    }
    meshState.staticBatch = null;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      // Keep retained and indexed direct-vertex resources alive for this frame.
      if (!obj || !obj.vertices) continue;
      if (!obj.retainedGeometry && !obj.directVertices) continue;
      var entry = meshState.retainedMeshAttributeCache.get(obj.vertices);
      if (entry) entry.lastSeenEpoch = meshState.retainedMeshAttributeEpoch;
    }
  }
  function webGPUSweepRetainedMeshBuffers(meshState: any) {
    const batch = meshState.staticBatch, cache = meshState.retainedMeshAttributeCache, stats = meshState.retainedMeshBufferStats;
    // Skip only a fully accounted cache. A replacement at constant size retires its old entry.
    if (batch && batch.live === cache.size && batch.retired === stats.retirements) return;
    let live = 0;
    cache.forEach((entry: any, vertices: any) => {
      if (batch?.members.has(vertices)) live++;
      else if (entry.lastSeenEpoch !== meshState.retainedMeshAttributeEpoch) webGPURetireRetainedMeshEntry(meshState, vertices, entry);
    });
    if (batch) { batch.live = live; batch.retired = stats.retirements; }
  }
  function webGPURetainedMeshBufferStats(meshState: any) {
    return Object.assign({}, meshState.retainedMeshBufferStats, {
      cacheEntries: meshState.retainedMeshAttributeCache.size,
      epoch: meshState.retainedMeshAttributeEpoch,
    });
  }
  function webGPURetainedMeshFrameStats(meshState: any) {
    var stats = webGPURetainedMeshBufferStats(meshState);
    return {
      retainedCacheEntries: stats.cacheEntries,
      retainedCacheHits: stats.hits,
      retainedCacheMisses: stats.misses,
      retainedUploadCalls: stats.uploadCalls,
      retainedUploadBytes: stats.uploadBytes,
      retainedAllocations: stats.allocations,
      retainedRebuilds: stats.rebuilds,
      retainedRevisionInvalidations: stats.revisionInvalidations,
      retainedRetirements: stats.retirements,
      retainedLiveBytes: stats.liveBytes,
    };
  }
  function webGPUBindRetainedMeshAttribute(meshState: any, device: any, pass: any, slot: any, obj: any, key: any, components: any) {
    if (!obj || !obj.retainedGeometry || !obj.directVertices) return false;
    var count = webGPUObjectVertexCount(obj);
    var data = webGPUDirectAttribute(obj, key, count, components);
    if (!data) return false;
    var entry = webGPUDirectMeshEntry(meshState, obj);
    var record = entry.attributes[key];
    if (!record || record.data !== data || record.components !== components) {
      if (record) {
        meshState.retainedMeshBufferStats.rebuilds += 1;
        webGPURetireRetainedMeshAttribute(meshState, entry, key);
      }
      var buffer = wgpuCreateTrackedBuffer(meshState, device,
        GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        data.byteLength || 4
      );
      if (!buffer) return false;
      device.queue.writeBuffer(buffer, 0, data);
      record = {
        buffer: buffer,
        data: data,
        components: components,
        byteLength: data.byteLength,
      };
      entry.attributes[key] = record;
      meshState.retainedMeshBufferStats.misses += 1;
      meshState.retainedMeshBufferStats.allocations += 1;
      meshState.retainedMeshBufferStats.uploadCalls += 1;
      meshState.retainedMeshBufferStats.uploadBytes += data.byteLength;
      meshState.retainedMeshBufferStats.liveBytes += data.byteLength;
    } else {
      meshState.retainedMeshBufferStats.hits += 1;
    }
    if (pass) pass.setVertexBuffer(slot, record.buffer, 0, Math.max(4, count * components * 4));
    return true;
  }
  // The four fixed PBR streams always start at zero. One lookup validates
  // the revision and each typed array before replay or direct binding.
  function webGPUBindRetainedPBR(state: any, device: any, pass: any, obj: any) {
    var v = obj.vertices;
    if (!obj.directVertices || !v) return false;
    var entry = state.retainedMeshAttributeCache.get(v), a = entry?.attributes, n = webGPUObjectVertexCount(obj);
    if (a && entry.revision === obj.geometryRevision && n > 0 &&
        a.positions?.components === 3 && a.positions.data === v.positions && v.positions?.length === n * 3 &&
        a.normals?.components === 3 && a.normals.data === v.normals && v.normals?.length === n * 3 &&
        a.uvs?.components === 2 && a.uvs.data === v.uvs && v.uvs?.length === n * 2 &&
        a.tangents?.components === 4 && a.tangents.data === v.tangents && v.tangents?.length === n * 4) {
      entry.lastSeenEpoch = state.retainedMeshAttributeEpoch;
      state.retainedMeshBufferStats.hits += 4;
    } else {
      if (!webGPUBindRetainedMeshAttribute(state, device, null, 0, obj, "positions", 3) ||
          !webGPUBindRetainedMeshAttribute(state, device, null, 1, obj, "normals", 3) ||
          !webGPUBindRetainedMeshAttribute(state, device, null, 2, obj, "uvs", 2) ||
          !webGPUBindRetainedMeshAttribute(state, device, null, 3, obj, "tangents", 4)) return false;
      a = state.retainedMeshAttributeCache.get(v).attributes;
    }
    if (pass.recordPBR) pass.recordPBR(a, n);
    else {
      pass.setVertexBuffer(0, a.positions.buffer, 0, n * 12);
      pass.setVertexBuffer(1, a.normals.buffer, 0, n * 12);
      pass.setVertexBuffer(2, a.uvs.buffer, 0, n * 8);
      pass.setVertexBuffer(3, a.tangents.buffer, 0, n * 16);
    }
    return true;
  }
  // Retained geometry follows its revision. Skinned draws follow typed array identity.
  function webGPUDirectMeshEntry(meshState: any, obj: any) {
    var vertices = obj.vertices;
    var retained = obj.retainedGeometry === true;
    var entry = meshState.retainedMeshAttributeCache.get(vertices);
    if (entry && retained && entry.revision !== obj.geometryRevision) {
      meshState.retainedMeshBufferStats.rebuilds += 1;
      meshState.retainedMeshBufferStats.revisionInvalidations += 1;
      webGPURetireRetainedMeshEntry(meshState, vertices, entry);
      entry = null;
    }
    if (!entry) {
      entry = {
        revision: retained ? obj.geometryRevision : undefined,
        lastSeenEpoch: meshState.retainedMeshAttributeEpoch,
        attributes: Object.create(null),
      };
      meshState.retainedMeshAttributeCache.set(vertices, entry);
    }
    entry.lastSeenEpoch = meshState.retainedMeshAttributeEpoch;
    return entry;
  }
  // Skinned UVs, second UVs and colors stay fixed. Share the stream with retained
  // draws, using one zero-filled buffer when the mesh has no UVs.
  function webGPUBindSkinnedUVBuffer(meshState: any, device: any, pass: any, slot: number, obj: any, count: number, stream = "uvs", size = 2) {
    if (!(count > 0)) return false;
    var entry = webGPUDirectMeshEntry(meshState, obj);
    var data = webGPUDirectAttribute(obj, stream, count, size);
    var key = data ? stream : "uvs:default";
    var record = entry.attributes[key];
    if (!data) data = record && record.data.length === count * 2 ? record.data : new Float32Array(count * 2);
    if (!record || record.data !== data) {
      if (record) {
        meshState.retainedMeshBufferStats.rebuilds += 1;
        webGPURetireRetainedMeshAttribute(meshState, entry, key);
      }
      var buffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, data.byteLength || 4);
      if (!buffer) return false;
      device.queue.writeBuffer(buffer, 0, data);
      record = { buffer: buffer, data: data, components: size, byteLength: data.byteLength };
      entry.attributes[key] = record;
      meshState.retainedMeshBufferStats.misses += 1;
      meshState.retainedMeshBufferStats.allocations += 1;
      meshState.retainedMeshBufferStats.uploadCalls += 1;
      meshState.retainedMeshBufferStats.uploadBytes += data.byteLength;
      meshState.retainedMeshBufferStats.liveBytes += data.byteLength;
    } else {
      meshState.retainedMeshBufferStats.hits += 1;
    }
    pass.setVertexBuffer(slot, record.buffer, 0, Math.max(4, count * size * 4));
    return true;
  }
  // Direct meshes share uint32 indices by revision or skinned array identity.
  // Return zero for missing or invalid indices so callers use draw().
  function webGPUBindRetainedMeshIndexBuffer(meshState: any, device: any, pass: any, obj: any) {
    if (!pass) return 0;
    var vertices = obj && obj.vertices;
    if (!vertices) return 0;
    var data = vertices.indices;
    if (!(data instanceof Uint32Array) || data.length < 3 || data.length % 3 !== 0) {
      return 0;
    }
    var entry = webGPUDirectMeshEntry(meshState, obj);
    var record = entry.attributes.indices;
    if (!record || record.data !== data) {
      if (record) {
        meshState.retainedMeshBufferStats.rebuilds += 1;
        webGPURetireRetainedMeshAttribute(meshState, entry, "indices");
      }
      var buffer = wgpuCreateTrackedBuffer(meshState, device,
        GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        data.byteLength || 4
      );
      if (!buffer) return 0;
      device.queue.writeBuffer(buffer, 0, data);
      record = { buffer: buffer, data: data, components: 1, byteLength: data.byteLength };
      entry.attributes.indices = record;
      meshState.retainedMeshBufferStats.misses += 1;
      meshState.retainedMeshBufferStats.allocations += 1;
      meshState.retainedMeshBufferStats.uploadCalls += 1;
      meshState.retainedMeshBufferStats.uploadBytes += data.byteLength;
      meshState.retainedMeshBufferStats.liveBytes += data.byteLength;
    } else {
      meshState.retainedMeshBufferStats.hits += 1;
    }
    pass.setIndexBuffer(record.buffer, "uint32");
    return data.length;
  } function webGPUSelenaIndexCount(meshState: any, device: any, pass: any, obj: any): number { return obj.directVertices || webGPUObjectIsSkinned(obj) ? webGPUBindRetainedMeshIndexBuffer(meshState, device, pass, obj) : 0; } // World-baked streams are already index-expanded
  function webGPUDefaultAttributeData(meshState: any, obj: any, key: any, count: any, tupleSize: any, defaults: any) {
    var direct = webGPUDirectAttribute(obj, key, count, tupleSize);
    if (direct) return direct;
    var stride = Math.max(1, tupleSize);
    var data = ensureScratch(meshState, key, Math.max(0, count * stride));
    for (var i = 0; i < count; i++) {
      for (var c = 0; c < stride; c++) {
        data[i * stride + c] = sceneNumber(defaults && defaults[c], 0);
      }
    }
    return data.subarray(0, count * stride);
  }
  // webGPUElioSkinVertexBuffer returns the GPU copy of a mesh's packed skin input. The bytes are packed from the source
  // attributes into renderer-owned scratch, uploaded once and dropped from geometry: no CPU copy stays on the geometry.
  function webGPUElioSkinVertexBuffer(meshState: any, device: any, obj: any, count: number, paddedCount: number, jointCount: number) {
    var vertices = obj && obj.vertices;
    // Same source defaults the CPU draw path used before skinning moved to
    // the compute pass: normals fall back to +Z, tangents to (1,0,0,w=1).
    var key = [webGPUDirectAttribute(obj, "positions", count, 3), webGPUDirectAttribute(obj, "joints", count, 4),
      webGPUDirectAttribute(obj, "weights", count, 4), webGPUDefaultAttributeData(meshState, obj, "normals", count, 3, [0, 0, 1]),
      webGPUDefaultAttributeData(meshState, obj, "tangents", count, 4, [1, 0, 0, 1]), webGPUDirectAttribute(obj, "uvs", count, 2),
      count, paddedCount, jointCount, obj.geometryRevision];
    if (!vertices || !key[0] || !key[1] || !key[2] || !key[3] || !key[4] || count <= 0 || paddedCount <= 0) return null;
    var cache = vertices._gosxWGPUElioSkinVertexData;
    var buffer = cache && meshState.pointsEntryGPUBuffers.has(cache.buffer) ? cache.buffer : null;
    if (buffer && wgpuSameItems(cache.key, key)) return buffer;
    var scratch = meshState._gosxPackedElioSkinScratch;
    var bytes = wgpuPackElioSkinVertices(key, count, paddedCount, jointCount, scratch);
    if (!scratch || scratch.byteLength < bytes.byteLength) meshState._gosxPackedElioSkinScratch = bytes;
    if (buffer && wgpuTrackedBufferSize(buffer) !== bytes.byteLength) { meshState.pointsEntryGPUBuffers.delete(buffer); buffer.destroy(); buffer = null; } // exact size: the kernel counts vertices by arrayLength(&verts)
    if (!buffer) buffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, bytes.byteLength);
    device.queue.writeBuffer(buffer, 0, bytes);
    vertices._gosxWGPUElioSkinVertexData = { key: key, buffer: buffer };
    return buffer;
  }
  function webGPUElioEnsureOutputBuffer(meshState: any, device: any, record: any, paddedCount: any) {
    var bytes = Math.max(4, paddedCount * 10 * 4);
    // A retained skin can outlive its device. Drop both the destroyed buffer
    // and its bind group before the capacity check.
    if (record.outputBuffer && !meshState.pointsEntryGPUBuffers.has(record.outputBuffer)) {
      record.outputBuffer = null;
      record.bindGroup = null;
    }
    if (record.outputBuffer && wgpuTrackedBufferSize(record.outputBuffer) >= bytes) return record.outputBuffer;
    const retired = record.outputBuffer;
    if (retired) {
      meshState.pointsEntryGPUBuffers.delete(retired);
      // The current render calls submit synchronously; its velocity copy can still read the old output until it returns.
      queueMicrotask(() => retired.destroy());
    }
    record.outputBuffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, bytes);
    return record.outputBuffer;
  }
  // webGPUObjectSkinOutputRecord returns the owner's packed output and its logical vertex count, before or after this frame's dispatch.
  function webGPUObjectSkinOutputRecord(meshState: any, obj: any) {
    var owner = webGPUObjectResourceOwner(obj);
    var record = owner && owner._gosxWGPUElioSkinRecord;
    return record && record.outputBuffer && meshState.pointsEntryGPUBuffers.has(record.outputBuffer) ? record : null;
  }
  function webGPUElioSkinRecord(meshState: any, device: any, obj: any) {
    if (!webGPUObjectIsSkinned(obj)) return null;
    meshState.ensureElioSkinPipeline();
    var count = webGPUObjectVertexCount(obj);
    var skin = obj.skin;
    var jointCount = Math.floor(sceneNumber(skin && skin.jointMatrices && skin.jointMatrices.length, 0) / 16);
    if (count <= 0 || jointCount <= 0) return null;
    var paddedCount = Math.max(64, Math.ceil(count / 64) * 64);
    var vertexBuffer = webGPUElioSkinVertexBuffer(meshState, device, obj, count, paddedCount, jointCount);
    var boneData = webGPUElioBoneData(obj, jointCount);
    if (!vertexBuffer || !boneData) return null;
    // The output buffer and bind group belong to the scene object, not to
    // this frame's draw record: one of each per skinned object.
    var owner = webGPUObjectResourceOwner(obj);
    var record = owner._gosxWGPUElioSkinRecord || (owner._gosxWGPUElioSkinRecord = {});
    // dynamic only when the bone matrices changed; a new buffer uploads regardless
    var boneBuffer = wgpuCachedTrackedBuffer(meshState, device, skin, "_gosxWGPUElioSkinBoneBuffer", boneData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, skin._gosxWGPUElioBoneChanged !== false);
    var outputBuffer = webGPUElioEnsureOutputBuffer(meshState, device, record, paddedCount);
    // paddedCount places the normal/tangent regions inside the single
    // output buffer; the kernel derives it from arrayLength(&verts).
    if (!boneBuffer || !vertexBuffer || !outputBuffer) return null;
    if (
      !record.bindGroup ||
      record.boneBuffer !== boneBuffer ||
      record.vertexBuffer !== vertexBuffer ||
      record.paddedCount !== paddedCount ||
      record.outputBuffer !== outputBuffer
    ) {
      record.bindGroup = device.createBindGroup({ layout: meshState.elioSkinBindGroupLayout, entries: [
        { binding: 0, resource: { buffer: boneBuffer } }, { binding: 1, resource: { buffer: vertexBuffer } }, { binding: 2, resource: { buffer: outputBuffer } },
      ] });
      record.boneBuffer = boneBuffer;
      record.vertexBuffer = vertexBuffer;
      record.outputBuffer = outputBuffer;
    }
    record.count = count;
    record.paddedCount = paddedCount;
    record.workgroups = Math.ceil(paddedCount / 64);
    obj._gosxWGPUElioSkinOutputBuffer = outputBuffer;
    obj._gosxWGPUElioSkinOutputPaddedCount = paddedCount;
    return record;
  }
  // First use of a skinned rig packs and uploads its skin input (72 bytes a vertex): 127 MB for 44 characters of 40,000
  // vertices, a 150 to 350 ms stall in one frame. webGPUStageSkinFirstUse builds new rigs' records within a byte budget per
  // frame and returns true while some wait; the frame then reports "pending" (nothing drawn) and the next builds more, so the
  // frame that draws shows every rig. A frame that adds a few rigs fits the budget. At least one rig builds per frame.
  var SCENE_WEBGPU_SKIN_FIRST_USE_BYTES = 8 * 1024 * 1024;
  function webGPUElioSkinFirstUseBytes(meshState: any, obj: any) {
    var cache = obj && obj.vertices && obj.vertices._gosxWGPUElioSkinVertexData;
    return cache && cache.buffer && meshState.pointsEntryGPUBuffers.has(cache.buffer) ? 0 : Math.max(64, Math.ceil(webGPUObjectVertexCount(obj) / 64) * 64) * 72;
  }
  function webGPUStageSkinFirstUse(meshState: any, device: any, bundle: any, budget?: number) {
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [], limit = budget == null ? SCENE_WEBGPU_SKIN_FIRST_USE_BYTES : budget, spent = 0, waiting = false;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i], cost = obj && !obj.viewCulled && webGPUObjectIsSkinned(obj) ? webGPUElioSkinFirstUseBytes(meshState, obj) : 0;
      if (cost <= 0) continue;
      if (spent > 0 && spent + cost > limit) waiting = true;
      else if (webGPUElioSkinRecord(meshState, device, obj)) spent += cost;
    }
    return waiting;
  }
  // stamps, when given, returns the skinning pass's timestampWrites (or null);
  // it is asked only when the pass is really begun.
  function updateElioSkinnedMeshes(meshState: any, device: any, bundle: any, encoder: any, stamps?: () => any) {
    var stats = { elioSkinningDispatches: 0, elioSkinningVertices: 0, elioSkinningOutputBytes: 0, elioSkinningKernel: "m31labs.dev/elio/stdlib.Skin" };
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var pass = null;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!obj || obj.viewCulled || !webGPUObjectIsSkinned(obj)) continue;
      var record = webGPUElioSkinRecord(meshState, device, obj);
      if (!record) continue;
      if (!pass) {
        var skinWrites = stamps ? stamps() : null;
        pass = encoder.beginComputePass(skinWrites ? { label: "gosx-elio-skin-lbs", timestampWrites: skinWrites } : { label: "gosx-elio-skin-lbs" });
        pass.setPipeline(wgpuRequirePipeline(meshState.elioSkinPipeline));
      }
      pass.setBindGroup(0, record.bindGroup);
      pass.dispatchWorkgroups(record.workgroups);
      stats.elioSkinningDispatches += 1;
      stats.elioSkinningVertices += record.count;
      // Position, normal and tangent: 40 bytes a vertex, padded to the workgroup.
      stats.elioSkinningOutputBytes += record.paddedCount * 40;
    }
    if (pass) pass.end();
    return stats;
  }
  function webGPUComputedMorphData(meshState: any, obj: any) {
    var morph = obj && obj.computedMorph;
    if (!morph || !meshState.computedMorphBindGroupLayout) return null;
    var requested = Math.max(0, Math.floor(sceneNumber(morph.count, sceneNumber(obj && obj.vertexCount, 0))));
    var objCount = Math.max(0, Math.floor(sceneNumber(obj && obj.vertexCount, requested)));
    var count = Math.min(requested, objCount);
    var sourcePositions = webGPUComputedMorphArray(morph, "sourcePositions", count, 3);
    var targetPositions = webGPUComputedMorphArray(morph, "targetPositions", count, 3);
    if (!sourcePositions || !targetPositions || count <= 0) return null;
    var sourceNormals = webGPUComputedMorphArray(morph, "sourceNormals", count, 3) ||
      webGPUComputedMorphDefaultArray(morph, "_defaultSourceNormals", count, 3, [0, 0, 1]);
    var targetNormals = webGPUComputedMorphArray(morph, "targetNormals", count, 3) || sourceNormals;
    var sourceTangents = webGPUComputedMorphArray(morph, "sourceTangents", count, 4) ||
      webGPUComputedMorphDefaultArray(morph, "_defaultSourceTangents", count, 4, [1, 0, 0, 1]);
    var targetTangents = webGPUComputedMorphArray(morph, "targetTangents", count, 4) || sourceTangents;
    if (!sourceNormals || !targetNormals || !sourceTangents || !targetTangents) return null;
    return {
      morph: morph,
      count: count,
      sourcePositions: sourcePositions,
      targetPositions: targetPositions,
      sourceNormals: sourceNormals,
      targetNormals: targetNormals,
      sourceTangents: sourceTangents,
      targetTangents: targetTangents,
    };
  }
  function webGPUComputedMorphEnsureOutputBuffer(meshState: any, device: any, record: any, slot: any, count: any, components: any) {
    var bytes = Math.max(4, Math.max(0, Math.floor(sceneNumber(count, 0))) * Math.max(1, components) * 4);
    var buffer = record && record[slot];
    // Morph records survive renderer replacement. Invalidate the old
    // device's buffer and bind group together, as for skinning.
    if (buffer && !meshState.pointsEntryGPUBuffers.has(buffer)) {
      record[slot] = null;
      record.bindGroup = null;
      buffer = null;
    }
    if (buffer && wgpuTrackedBufferSize(buffer) >= bytes) return buffer;
    if (buffer && typeof buffer.destroy === "function") {
      meshState.pointsEntryGPUBuffers.delete(buffer);
      // The live-but-undersized buffer is about to be destroyed and
      // replaced. Invalidate the cached bind group BEFORE destruction so it
      // cannot retain a reference to this soon-to-be-destroyed output
      // buffer; a stale bindGroup around a destroyed buffer must never be
      // returned by the cache path.
      record.bindGroup = null;
      buffer.destroy();
    }
    buffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, bytes);
    record[slot] = buffer;
    return buffer;
  }
  function webGPUComputedMorphRecord(meshState: any, device: any, obj: any) {
    var data = webGPUComputedMorphData(meshState, obj);
    if (!data) return null;
    meshState.ensureComputedMorphPipeline();
    var morph = data.morph;
    var record = morph._gosxWGPUComputedMorphRecord || (morph._gosxWGPUComputedMorphRecord = {});
    var count = data.count;
    var sourcePacked = webGPUComputedMorphPackedData(morph, "_gosxWGPUComputedMorphSourcePackedData", count, data.sourcePositions, data.sourceNormals, data.sourceTangents);
    var targetPacked = webGPUComputedMorphPackedData(morph, "_gosxWGPUComputedMorphTargetPackedData", count, data.targetPositions, data.targetNormals, data.targetTangents);
    var sourcePackedBuffer = wgpuCachedTrackedBuffer(meshState, device, morph, "_gosxWGPUComputedMorphSourcePacked", sourcePacked, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, false);
    var targetPackedBuffer = wgpuCachedTrackedBuffer(meshState, device, morph, "_gosxWGPUComputedMorphTargetPacked", targetPacked, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, false);
    var uniformData = webGPUComputedMorphUniformData(obj, morph, count);
    var uniformBuffer = wgpuCachedTrackedBuffer(meshState, device, morph, "_gosxWGPUComputedMorphUniform", uniformData, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, true);
    var positionBuffer = webGPUComputedMorphEnsureOutputBuffer(meshState, device, record, "positionBuffer", count, 3);
    var normalBuffer = webGPUComputedMorphEnsureOutputBuffer(meshState, device, record, "normalBuffer", count, 3);
    var tangentBuffer = webGPUComputedMorphEnsureOutputBuffer(meshState, device, record, "tangentBuffer", count, 4);
    if (
      !sourcePackedBuffer || !targetPackedBuffer ||
      !uniformBuffer || !positionBuffer || !normalBuffer || !tangentBuffer
    ) {
      return null;
    }
    if (
      !record.bindGroup ||
      record.sourcePackedBuffer !== sourcePackedBuffer ||
      record.targetPackedBuffer !== targetPackedBuffer ||
      record.positionBuffer !== positionBuffer ||
      record.normalBuffer !== normalBuffer ||
      record.tangentBuffer !== tangentBuffer ||
      record.uniformBuffer !== uniformBuffer
    ) {
      record.bindGroup = device.createBindGroup({ layout: meshState.computedMorphBindGroupLayout, entries: [
        { binding: 0, resource: { buffer: sourcePackedBuffer } }, { binding: 1, resource: { buffer: targetPackedBuffer } },
        { binding: 2, resource: { buffer: positionBuffer } }, { binding: 3, resource: { buffer: normalBuffer } },
        { binding: 4, resource: { buffer: tangentBuffer } }, { binding: 5, resource: { buffer: uniformBuffer } },
      ] });
      record.sourcePackedBuffer = sourcePackedBuffer;
      record.targetPackedBuffer = targetPackedBuffer;
      record.positionBuffer = positionBuffer;
      record.normalBuffer = normalBuffer;
      record.tangentBuffer = tangentBuffer;
      record.uniformBuffer = uniformBuffer;
    }
    record.count = count;
    record.workgroups = Math.ceil(Math.max(64, count) / 64);
    obj._gosxWGPUComputedMorphRecord = record;
    return record;
  }
  function updateComputedMorphMeshes(meshState: any, device: any, bundle: any, encoder: any) {
    var stats = { computedMorphDispatches: 0, computedMorphVertices: 0, computedMorphKernel: "m31labs.dev/gosx/scene3d.ComputedMorph" };
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var pass = null;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!obj || obj.viewCulled || webGPUObjectIsSkinned(obj)) continue;
      var record = webGPUComputedMorphRecord(meshState, device, obj);
      if (!record) continue;
      if (!pass) {
        pass = encoder.beginComputePass({ label: "gosx-computed-morph" });
        pass.setPipeline(wgpuRequirePipeline(meshState.computedMorphPipeline));
      }
      pass.setBindGroup(0, record.bindGroup);
      pass.dispatchWorkgroups(record.workgroups);
      stats.computedMorphDispatches += 1;
      stats.computedMorphVertices += record.count;
    }
    if (pass) pass.end();
    return stats;
  }
  // Selena chooses the vertex slots. Elio packs three deformed streams into
  // one buffer, while UVs and user attributes stay on the original geometry.
  function webGPUBindElioSelenaAttribute(meshState: any, device: any, pass: any, obj: any, attr: any, count: any) {
    const buffer = obj._gosxWGPUElioSkinOutputBuffer;
    const padded = obj._gosxWGPUElioSkinOutputPaddedCount;
    if (!buffer || !(padded >= count)) return false;
    if (attr.source === "custom") return webGPUBindRetainedMeshAttribute(meshState, device, pass, attr.slot, obj, "custom:" + attr.name, attr.components);
    if (attr.source === "uvs" && attr.components === 2) return webGPUBindSkinnedUVBuffer(meshState, device, pass, attr.slot, obj, count);
    let offset;
    if (attr.source === "positions" && attr.components === 3) offset = 0;
    else if (attr.source === "normals" && attr.components === 3) offset = padded * 12;
    else if (attr.source === "tangents" && attr.components === 4) offset = padded * 24;
    else return false;
    pass.setVertexBuffer(attr.slot, buffer, offset, count * attr.components * 4);
    return true;
  }
  function webGPUBindElioSkinnedBuffers(meshState: any, device: any, pass: any, obj: any, count: any) {
    var outputBuffer = obj && obj._gosxWGPUElioSkinOutputBuffer;
    if (!outputBuffer) return false;
    // One tracked buffer holds three contiguous paddedCount-sized regions:
    // positions at byte 0, normals at paddedCount*12, tangents at
    // paddedCount*24. Bind each region at its exact offset and the logical
    // (unpadded) draw size; slot 2 stays on its own UV buffer.
    var paddedCount = sceneNumber(obj && obj._gosxWGPUElioSkinOutputPaddedCount, 0);
    if (!(paddedCount > 0)) return false;
    var vec3Bytes = Math.max(4, count * 3 * 4);
    pass.setVertexBuffer(0, outputBuffer, 0, vec3Bytes);
    pass.setVertexBuffer(1, outputBuffer, paddedCount * 12, vec3Bytes);
    if (!webGPUBindSkinnedUVBuffer(meshState, device, pass, 2, obj, count)) return false;
    pass.setVertexBuffer(3, outputBuffer, paddedCount * 24, Math.max(4, count * 4 * 4));
    return true;
  }
  function ensurePBRSceneAttributeBuffers(meshState: any, device: any, bundle: any) {
    if (!bundle) return null;
    var vertexCount = webGPUSceneMeshVertexCount(bundle);
    if (vertexCount <= 0) return null;
    var positions = webGPUSceneMeshAttributeData(bundle, "worldMeshPositions", 3, [0, 0, 0], vertexCount);
    var normals = webGPUSceneMeshAttributeData(bundle, "worldMeshNormals", 3, [0, 0, 1], vertexCount);
    var uvs = webGPUSceneMeshAttributeData(bundle, "worldMeshUVs", 2, [0, 0], vertexCount);
    var tangents = webGPUSceneMeshAttributeData(bundle, "worldMeshTangents", 4, [1, 0, 0, 1], vertexCount);
    // wgpuStablePBRAttributeBuffer (not wgpuCachedTrackedBuffer(bundle, ...))
    // -- `bundle` is a brand-new object every render() call (see
    // pbrSceneAttributeCache's declaration above), so caching on it can
    // never skip a re-upload; content-compare against the renderer-scoped
    // cache instead, so a scene whose mesh geometry hasn't actually changed
    // (the common case -- see the water demo's static float-* objects)
    // skips the createBuffer + queue.writeBuffer pair entirely.
    return {
      positions: { buffer: wgpuStablePBRAttributeBuffer(meshState, device, "positions", positions), components: 3 },
      normals: { buffer: wgpuStablePBRAttributeBuffer(meshState, device, "normals", normals), components: 3 },
      uvs: { buffer: wgpuStablePBRAttributeBuffer(meshState, device, "uvs", uvs), components: 2 },
      tangents: { buffer: wgpuStablePBRAttributeBuffer(meshState, device, "tangents", tangents), components: 4 },
      vertexCount: vertexCount,
    };
  }
