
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
  // Skinned UVs stay fixed. Share the two-component stream with retained draws,
  // using one zero-filled buffer per stream when the mesh has no UVs.
  function webGPUBindSkinnedUVBuffer(meshState: any, device: any, pass: any, slot: number, obj: any, count: number) {
    if (!(count > 0)) return false;
    var entry = webGPUDirectMeshEntry(meshState, obj);
    var data = webGPUDirectAttribute(obj, "uvs", count, 2);
    var key = data ? "uvs" : "uvs:default";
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
      record = { buffer: buffer, data: data, components: 2, byteLength: data.byteLength };
      entry.attributes[key] = record;
      meshState.retainedMeshBufferStats.misses += 1;
      meshState.retainedMeshBufferStats.allocations += 1;
      meshState.retainedMeshBufferStats.uploadCalls += 1;
      meshState.retainedMeshBufferStats.uploadBytes += data.byteLength;
      meshState.retainedMeshBufferStats.liveBytes += data.byteLength;
    } else {
      meshState.retainedMeshBufferStats.hits += 1;
    }
    pass.setVertexBuffer(slot, record.buffer, 0, Math.max(4, count * 2 * 4));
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
  function webGPUElioSkinImmutableSource(obj: any, source: any) {
    return !!source && source.immutable === true && source.dynamic !== true && obj.dynamic !== true && !obj.dirty && !obj.needsUpdate &&
      !source.dirty && !source.needsUpdate && !obj.computedMorph && !source.computedMorph;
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
      count, paddedCount, jointCount, obj.geometryRevision, vertices && vertices.revision];
    if (!vertices || !key[0] || !key[1] || !key[2] || !key[3] || !key[4] || count <= 0 || paddedCount <= 0) return null;
    // Sharing is limited to hydration's stable bind snapshots; mutable geometry stays private.
    var identity = vertices._gosxSkinBindSourceIdentity;
    var canShare = identity && typeof identity === "object" && vertices.immutable === true;
    var cache = vertices._gosxWGPUElioSkinVertexData;
    var buffer = cache && meshState.pointsEntryGPUBuffers.has(cache.buffer) ? cache.buffer : null;
    if (buffer && wgpuSameItems(cache.key, key) && (!cache.shared || canShare)) return buffer;

    // Reuse a healthy hydration-shared input before allocating packed scratch.
    // A changed live private allocation stays on its private update path.
    if (canShare && !buffer) {
      var sharedInputs = meshState._gosxElioSkinSharedInputs || (meshState._gosxElioSkinSharedInputs = new WeakMap());
      var shared = sharedInputs.get(identity);
      if (shared && webGPUSkinSharedInputKeyEqual(shared.key, key, count) && meshState.pointsEntryGPUBuffers.has(shared.buffer)) {
        vertices._gosxWGPUElioSkinVertexData = { key: key, buffer: shared.buffer, shared: true };
        return shared.buffer;
      }
    }
    var scratch = meshState._gosxPackedElioSkinScratch;
    var bytes = wgpuPackElioSkinVertices(key, count, paddedCount, jointCount, scratch);
    if (!scratch || scratch.byteLength < bytes.byteLength) meshState._gosxPackedElioSkinScratch = bytes;

    if (canShare && !buffer) {
      var sharedInputs = meshState._gosxElioSkinSharedInputs || (meshState._gosxElioSkinSharedInputs = new WeakMap());
      var shared = sharedInputs.get(identity);
      if (!shared) {
        buffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, bytes.byteLength);
        if (!buffer) return null;
        device.queue.writeBuffer(buffer, 0, bytes);
        sharedInputs.set(identity, { key: key, buffer: buffer });
        vertices._gosxWGPUElioSkinVertexData = { key: key, buffer: buffer, shared: true };
        return buffer;
      }
      if (webGPUSkinSharedInputKeyEqual(shared.key, key, count)) {
        if (meshState.pointsEntryGPUBuffers.has(shared.buffer)) buffer = shared.buffer;
        else {
          buffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, bytes.byteLength);
          if (!buffer) return null;
          device.queue.writeBuffer(buffer, 0, bytes);
          shared.buffer = buffer;
          shared.key = key;
        }
        vertices._gosxWGPUElioSkinVertexData = { key: key, buffer: buffer, shared: true };
        return buffer;
      }
    }

    // A shared buffer is immutable: changed attributes/revisions get a private
    // buffer and must never retire or rewrite the source's shared allocation.
    if (cache && cache.shared) buffer = null;
    if (buffer && wgpuTrackedBufferSize(buffer) !== bytes.byteLength) { meshState.pointsEntryGPUBuffers.delete(buffer); buffer.destroy(); buffer = null; } // exact size: the kernel counts vertices by arrayLength(&verts)
    if (!buffer) buffer = wgpuCreateTrackedBuffer(meshState, device, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, bytes.byteLength);
    device.queue.writeBuffer(buffer, 0, bytes);
    vertices._gosxWGPUElioSkinVertexData = { key: key, buffer: buffer, shared: false };
    return buffer;
  }
  function webGPUSkinSharedInputKeyEqual(a: any[], b: any[], count: number) {
    if (!a || !b || a[6] !== b[6] || a[7] !== b[7] || a[8] !== b[8] || !Object.is(a[9], b[9]) || !Object.is(a[10], b[10])) return false;
    var lengths = [count * 3, count * 4, count * 4, count * 3, count * 4, count * 2];
    for (var i = 0; i < lengths.length; i++) if (!webGPUSkinSharedAttributeEqual(a[i], b[i], lengths[i])) return false;
    return true;
  }
  function webGPUSkinSharedAttributeEqual(a: any, b: any, length: number) {
    if (!a || !b) return a === b;
    if (a.constructor !== b.constructor || a.length < length || b.length < length) return false;
    if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && !(a instanceof DataView) && !(b instanceof DataView)) {
      var bytesPerElement = "BYTES_PER_ELEMENT" in a && typeof a.BYTES_PER_ELEMENT === "number" ? a.BYTES_PER_ELEMENT : 0;
      if (bytesPerElement > 0) {
        var bytes = length * bytesPerElement;
        var av = new Uint8Array(a.buffer, a.byteOffset, bytes), bv = new Uint8Array(b.buffer, b.byteOffset, bytes);
        for (var i = 0; i < bytes; i++) if (av[i] !== bv[i]) return false;
        return true;
      }
    }
    for (var i = 0; i < length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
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
      record.device !== device ||
      record.layout !== meshState.elioSkinBindGroupLayout ||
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
    record.paletteSkin = skin;
    record.paletteVersion = skin._gosxWGPUElioBoneVersion || 0;
    record.device = device;
    record.layout = meshState.elioSkinBindGroupLayout;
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
    if (!waiting && spent === 0 && bundle?._hiddenSkinInputs?.length && budget == null) webGPUWarmHiddenSkinInput(meshState, device, bundle);
    return waiting;
  }
  function webGPUWarmHiddenSkinInput(meshState: any, device: any, bundle: any) {
    if (!bundle) return;
    var objects = bundle._hiddenSkinInputs, limit = 24 * 1024 * 1024;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i], vertices = obj?.vertices;
      if (!obj || !vertices || obj._modelHidden !== true || vertices.immutable !== true || obj.dirty || obj.needsUpdate || vertices.dirty || vertices.needsUpdate ||
          obj.dynamic || vertices.dynamic || obj.computedMorph || vertices.computedMorph) continue;
      if (!(typeof vertices.revision === "number" && Number.isFinite(vertices.revision) && vertices.revision > 0)) continue;
      var cache = vertices._gosxWGPUElioSkinVertexData;
      if (cache?.buffer && meshState.pointsEntryGPUBuffers.has(cache.buffer)) continue;
      if ((meshState.hiddenSkinWarmBytes || 0) + 4608 > limit) return;
      var count = webGPUObjectVertexCount(obj), jointCount = Math.floor((obj.skin?.jointMatrices?.length || 0) / 16);
      if (webGPUHiddenSkinInputStreamsInvalid(vertices, count, jointCount)) continue;
      var paddedCount = Math.max(64, Math.ceil(count / 64) * 64), bytes = paddedCount * 72;
      if (bytes > 1.5 * 1024 * 1024 || (meshState.hiddenSkinWarmBytes || 0) + bytes > limit) continue;
      if (webGPUElioSkinVertexBuffer(meshState, device, { vertices: vertices, geometryRevision: obj.geometryRevision ?? vertices.revision }, count, paddedCount, jointCount)) {
        meshState.hiddenSkinWarmBytes = (meshState.hiddenSkinWarmBytes || 0) + bytes;
        return;
      }
    }
  }
  // stamps, when given, returns the skinning pass's timestampWrites (or null);
  // it is asked only when the pass is really begun.
  function updateElioSkinnedMeshes(meshState: any, device: any, bundle: any, encoder: any, stamps?: () => any, submission?: any) {
    var stats = { elioSkinningDispatches: 0, elioSkinningVertices: 0, elioSkinningOutputBytes: 0, elioSkinningKernel: "m31labs.dev/elio/stdlib.Skin" };
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var pass = null;
    submission = submission || { submitted: false };
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!obj || obj.viewCulled || !webGPUObjectIsSkinned(obj)) continue;
      var record = webGPUElioSkinRecord(meshState, device, obj);
      if (!record) continue;
      var source = obj.vertices, inputCache = source && source._gosxWGPUElioSkinVertexData;
      var immutableSource = webGPUElioSkinImmutableSource(obj, source);
      var reusable = record.reuseSubmission;
      var canReuse = immutableSource && reusable && reusable.submitted === true &&
        record.reusePaletteSkin === record.paletteSkin && record.reusePaletteVersion === record.paletteVersion &&
        record.reusePaletteSkin._gosxWGPUElioBoneVersion === record.reusePaletteVersion &&
        record.reuseVertices === source && record.reuseInputCache === inputCache && inputCache &&
        record.reuseDevice === device && record.reuseLayout === meshState.elioSkinBindGroupLayout &&
        record.reuseOutputBuffer === record.outputBuffer && record.reuseBoneBuffer === record.boneBuffer && record.reuseVertexBuffer === record.vertexBuffer &&
        record.reuseBindGroup === record.bindGroup && record.reuseCount === record.count &&
        meshState.pointsEntryGPUBuffers.has(record.outputBuffer) && meshState.pointsEntryGPUBuffers.has(record.boneBuffer) && meshState.pointsEntryGPUBuffers.has(record.vertexBuffer);
      if (canReuse) continue;
      if (!pass) {
        var skinWrites = stamps ? stamps() : null;
        pass = encoder.beginComputePass(skinWrites ? { label: "gosx-elio-skin-lbs", timestampWrites: skinWrites } : { label: "gosx-elio-skin-lbs" });
        pass.setPipeline(wgpuRequirePipeline(meshState.elioSkinPipeline));
      }
      pass.setBindGroup(0, record.bindGroup);
      pass.dispatchWorkgroups(record.workgroups);
      if (immutableSource && inputCache) {
        record.reuseSubmission = submission;
        record.reusePaletteSkin = record.paletteSkin;
        record.reusePaletteVersion = record.paletteVersion;
        record.reuseVertices = source;
        record.reuseInputCache = inputCache;
        record.reuseCount = record.count;
        record.reuseBindGroup = record.bindGroup;
        record.reuseOutputBuffer = record.outputBuffer;
        record.reuseBoneBuffer = record.boneBuffer;
        record.reuseVertexBuffer = record.vertexBuffer;
        record.reuseLayout = meshState.elioSkinBindGroupLayout;
        record.reuseDevice = device;
      } else {
        record.reuseSubmission = null;
      }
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
  function uploadFrameUniforms(uniformState: any, gpuRes: any, device: any, camera: any, targetWidth: number, targetHeight: number, toneMapMode: any, output?: { viewport?: { width: number; height: number }; view?: any }) {
    var cam, camPosZ;
    const viewport = output?.viewport, view = output?.view; // one eye's rectangle and matrices
    // sceneRenderCamera drops the 2D mode and applies 3D defaults, so a 2D camera never goes through it.
    var ortho2d = !!camera && camera.mode === "ortho2d";
    if (view) {
      // One eye: its own matrices, already in WebGPU clip space. The eye
      // position is -transpose(rotation) * translation.
      var v = view.viewMatrix;
      uniformState.scratchViewMatrix.set(v);
      uniformState.scratchProjMatrix.set(view.projectionMatrix);
      cam = Object.assign({}, ortho2d ? camera : sceneRenderCamera(camera), { x: -(v[0] * v[12] + v[1] * v[13] + v[2] * v[14]), y: -(v[4] * v[12] + v[5] * v[13] + v[6] * v[14]), z: -(v[8] * v[12] + v[9] * v[13] + v[10] * v[14]), projection: view.projectionMatrix, viewMatrix: v });
      camPosZ = cam.z;
    } else if (ortho2d) {
      // Board zoom is measured in CSS pixels per world unit at any render scale.
      const width = viewport && viewport.width > 0 ? viewport.width : targetWidth;
      const height = viewport && viewport.height > 0 ? viewport.height : targetHeight;
      sceneMat4Ortho2DView(camera, uniformState.scratchViewMatrix);
      sceneMat4Ortho2DProj(camera, width, height, uniformState.scratchProjMatrix);
      // Keep zoom out of the camera position uniform.
      cam = {
        mode: "ortho2d",
        x: sceneNumber(camera.x, 0),
        y: sceneNumber(camera.y, 0),
        z: 0,
      };
      camPosZ = 0;
    } else {
      cam = sceneRenderCamera(camera);
      var aspect = Math.max(0.0001, targetWidth / Math.max(1, targetHeight));
      scenePBRViewMatrix(cam, uniformState.scratchViewMatrix);
      if (typeof scenePBRProjectionMatrixForCamera === "function") {
        scenePBRProjectionMatrixForCamera(cam, aspect, uniformState.scratchProjMatrix);
      } else {
        scenePBRProjectionMatrix(cam.fov, aspect, cam.near, cam.far, uniformState.scratchProjMatrix);
      }
      camPosZ = cam.z; // cameraPos.z is the world-space eye position.
    }
    // Convert clip Z from [-w, w] to [0, w] for every frame projection.
    // The 2D board plane at z=0 lands halfway through that depth range.
    if (!view) {
    uniformState.scratchProjMatrix[2]  = 0.5 * (uniformState.scratchProjMatrix[2]  + uniformState.scratchProjMatrix[3]);
    uniformState.scratchProjMatrix[6]  = 0.5 * (uniformState.scratchProjMatrix[6]  + uniformState.scratchProjMatrix[7]);
    uniformState.scratchProjMatrix[10] = 0.5 * (uniformState.scratchProjMatrix[10] + uniformState.scratchProjMatrix[11]);
    uniformState.scratchProjMatrix[14] = 0.5 * (uniformState.scratchProjMatrix[14] + uniformState.scratchProjMatrix[15]);
    }
    sceneMat4MultiplyInto(uniformState.scratchSelenaViewProjection, uniformState.scratchProjMatrix, uniformState.scratchViewMatrix);
    // FrameUniforms layout (std140):
    // mat4x4f viewMatrix:  0  (64 bytes)
    // mat4x4f projMatrix:  64 (64 bytes)
    // vec3f cameraPos:     128 (12 bytes)
    // u32 lightCount:      140 (4 bytes)
    // f32 viewportWidth:   144 (4 bytes)
    // f32 viewportHeight:  148 (4 bytes)
    // u32 toneMap:         152 (4 bytes)
    // u32 _pad:            156 (4 bytes)
    var f = uniformState._frameUniformF;
    var u = uniformState._frameUniformU;
    f.set(uniformState.scratchViewMatrix, 0);          // offset 0
    f.set(uniformState.scratchProjMatrix, 16);         // offset 64
    f[32] = cam.x;                         // cameraPos.x
    f[33] = cam.y;                         // cameraPos.y
    f[34] = camPosZ;                       // cameraPos.z (3D: world eye; ortho2d: 0 — z carries zoom)
    // lightCount set below in uploadLights
    f[36] = targetWidth;                   // viewportWidth
    f[37] = targetHeight;                  // viewportHeight
    u[38] = Math.max(0, Math.min(4, Math.floor(sceneNumber(toneMapMode, 1)))); // toneMap/output mode
    u[39] = 0;                              // per-view clustered-light flag
    device.queue.writeBuffer(gpuRes.frameUniformBuffer, 0, f);
    return cam;
  }
  // ensureLightCapacity grows the light storage buffer to hold capacity
  // lights. The frame bind group picks up the new buffer on this frame.
  function ensureLightCapacity(uniformState: any, gpuRes: any, device: any, capacity: any) {
    if (capacity <= uniformState._lightCapacity && gpuRes.lightStorageBuffer) {
      return;
    }
    if (gpuRes.lightStorageBuffer) {
      uniformState._retiredLightBuffers.push(gpuRes.lightStorageBuffer);
    }
    uniformState._lightCapacity = capacity;
    uniformState._lightDataF = new Float32Array(capacity * SCENE_WEBGPU_LIGHT_FLOATS);
    uniformState._lightUpload = null;
    gpuRes.lightStorageBuffer = device.createBuffer({
      label: "gosx-lights",
      size: capacity * SCENE_WEBGPU_LIGHT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
  // reportLightIssuesOnce forwards each new diagnostic exactly once.
  function reportLightIssuesOnce(uniformState: any, issues: any) {
    for (var i = 0; i < issues.length; i++) {
      var issue = issues[i];
      var key = issue.code + "|" + issue.message;
      if (uniformState._lightIssuesReported[key]) {
        continue;
      }
      uniformState._lightIssuesReported[key] = true;
      sceneWebGPUReportLightingIssue({
        scope: "scene3d",
        type: "lighting",
        source: "webgpu",
        code: issue.code,
        message: issue.message,
      });
    }
  }
  function uploadLights(uniformState: any, gpuRes: any, device: any, lights: any, physical = false) {
    var lightArray = Array.isArray(lights) ? lights : [];
    ensureLightCapacity(uniformState, gpuRes, device, sceneWebGPULightCapacityFor(lightArray.length));
    var count = Math.min(lightArray.length, uniformState._lightCapacity); uniformState._lights = lightArray;
    // Write lightCount into frame uniform buffer at byte offset 140.
    uniformState._lightCountBuf[0] = count;
    device.queue.writeBuffer(gpuRes.frameUniformBuffer, 140, uniformState._lightCountBuf);
    var census = sceneWebGPUPackLights(lightArray, count, uniformState._lightDataF, uniformState._lightColorCache, physical);
    if (census.lightProbeWithCoefficients || uniformState._probeSH?.data[27]) {
      var sh = uniformState._probeSH ||= wgpuRetainFloatUpload(new Float32Array(28));
      scenePackProbeSH(sh.data, lightArray, count, physical);
      wgpuWriteChangedFloats(device, gpuRes.envUniformBuffer, sh, 28, SCENE_WEBGPU_PROBE_SH_OFFSET);
    }
    if (census.rectArea && typeof wgpuEnsureRectLTC === "function") (census as any).rectLTCReady = wgpuEnsureRectLTC(uniformState, gpuRes, device);
    reportLightIssuesOnce(uniformState, sceneWebGPULightIssues(census, lightArray.length, uniformState._lightCapacity));
    if (count > 0) {
      // Cluster binning still reads the current packed records on the CPU.
      uniformState._lightUpload ||= wgpuRetainFloatUpload(uniformState._lightDataF);
      wgpuWriteChangedFloats(device, gpuRes.lightStorageBuffer, uniformState._lightUpload, count * SCENE_WEBGPU_LIGHT_FLOATS);
    }
    return census;
  }
  function uploadFogUniforms(uniformState: any, gpuRes: any, device: any, environment: any) {
    var env = environment || {};
    var fogDensity = sceneNumber(env.fogDensity, 0);
    var fogColorRGBA = sceneColorRGBA(env.fogColor, [0.5, 0.5, 0.5, 1]); var physical = wgpuPhysicalLights(env);
    // FogUniforms: vec3f fogColor(12) + f32 density(4) + u32 hasFog(4) + pad(12) = 32 bytes.
    var f = uniformState._fogUniformF;
    var u = uniformState._fogUniformU;
    f[0] = wgpuLightChannel(fogColorRGBA[0], physical);
    f[1] = wgpuLightChannel(fogColorRGBA[1], physical);
    f[2] = wgpuLightChannel(fogColorRGBA[2], physical);
    f[3] = fogDensity;
    u[4] = fogDensity > 0 ? 1 : 0;
    u[5] = 0;
    u[6] = 0;
    u[7] = 0;
    device.queue.writeBuffer(gpuRes.fogUniformBuffer, 0, f);
  }
  function syncEnvironmentIBL(uniformState: any, gpuRes: any, device: any, environment: any) {
    var env = environment || {};
    var ibl = env.ibl && typeof env.ibl === "object" ? env.ibl : null;
    if (!ibl) {
      uniformState.iblResources.active = false;
      uniformState.iblResources.diagnostics = { requested: false, active: false, state: "not-requested", reason: "", radianceMipLevels: 0 };
      return uniformState.iblResources;
    }
    var radiance = webGPUIBLProduct(ibl, "radiance", "environment-radiance", "cube", "rgba16f");
    var irradiance = webGPUIBLProduct(ibl, "irradiance", "environment-irradiance", "cube", "rgba16f");
    var brdf = webGPUIBLProduct(ibl, "brdfLUT", "brdf-lut", "2d", "rg16f");
    var model = typeof ibl.brdfModel === "string" ? ibl.brdfModel.trim() : "";
    var diag = { requested: true, active: false, state: "validating", reason: "", radianceMipLevels: 0 };
    if (!radiance || !irradiance || !brdf) {
      diag.state = "unsupported";
      diag.reason = "descriptor-role-color-view-format";
    } else if (model !== SCENE_WEBGPU_IBL_BRDF_MODEL) {
      diag.state = "unsupported";
      diag.reason = "brdf-model:" + (model || "missing");
    } else if (!webGPUIBLRoughnessMappingValid(ibl, radiance.mipLevels)) {
      diag.state = "unsupported";
      diag.reason = "roughness-mip-mapping";
    } else if (!wgpuKTX2API()) {
      diag.state = "unsupported";
      diag.reason = "ktx2-loader-unavailable";
    } else {
      var iblR = uniformState.iblResources, key = [radiance.uri, irradiance.uri, brdf.uri, model].join("\u0000");
      if (iblR.key !== key) {
        iblR.key = key;
        //
        for (const [k, d] of [["radiance", radiance], ["irradiance", irradiance], ["brdfLUT", brdf]] as [string, any][]) iblR[k] = (wgpuLoadTexture as any)(device, d.uri, gpuRes.textureCache, d);
      }
      var recs = [iblR.radiance, iblR.irradiance, iblR.brdfLUT], failed = recs.some((r) => r?.failed);
      var active = webGPUIBLRecordValid(recs[0], radiance, model) && webGPUIBLRecordValid(recs[1], irradiance, "lambert-sh9") && webGPUIBLRecordValid(recs[2], brdf, model);
      if (active) {
        diag.active = true; diag.state = "active";
        diag.radianceMipLevels = Math.max(1, recs[0].levels || radiance.mipLevels || 1);
      } else {
        var allLoaded = recs.every((r) => r?.loaded);
        diag.state = failed || allLoaded ? "failed" : "loading";
        diag.reason = failed ? "product-upload" : (allLoaded ? "product-container-metadata" : "product-pending");
      }
    }
    uniformState.iblResources.active = diag.active;
    uniformState.iblResources.diagnostics = diag;
    webGPUWarnIBL(uniformState.iblResources, diag);
    return uniformState.iblResources;
  }
  function webGPUWarnIBL(resources: any, diag: any) {
    if (diag.state !== "unsupported" && diag.state !== "failed") return;
    if (resources.lastWarning === diag.reason) return;
    resources.lastWarning = diag.reason;
    try { console.warn("[gosx] WebGPU IBL " + diag.state + ": " + diag.reason); } catch (_error) {}
    renderTruth().record("ibl-" + diag.state, diag.reason);
  }
  // syncEnvironmentMap loads the legacy equirectangular Environment.EnvironmentMap
  // image through the shared 2D texture cache/loader (wgpuLoadTexture), the
  // same path material albedo maps use. IBL wins: iblActive (ibl.active from
  // syncEnvironmentIBL, not merely "requested") suppresses this, matching
  // 16-scene-webgl.js's scenePBRUploadEnvironmentMap status machine, which
  // only zeroes hasEnvMap once iblStatus.active is true.
  function syncEnvironmentMap(uniformState: any, gpuRes: any, device: any, environment: any, iblActive: any) {
    var env = environment || {};
    var url = typeof env.envMap === "string" ? env.envMap.trim() : "";
    if (!url || iblActive) {
      uniformState.envMapResources.active = false;
      return uniformState.envMapResources;
    }
    if (uniformState.envMapResources.key !== url) {
      uniformState.envMapResources.key = url;
      // Legacy equirect PNG/JPEG is sRGB, as in WebGL2; uploading it as
      // linear skipped decoding and made samples about 2.2x too bright.
      uniformState.envMapResources.record = wgpuLoadTexture(device, url, gpuRes.textureCache, null, "environment-radiance", "srgb");
    }
    var record = uniformState.envMapResources.record;
    uniformState.envMapResources.active = Boolean(record && record.loaded && !record.failed);
    return uniformState.envMapResources;
  }
  function uploadEnvUniforms(uniformState: any, gpuRes: any, device: any, selenaFrame: any, environment: any, encoder?: any) {
    var env = environment || {};
    const neural = (env.sky?.neuralIBL || gpuRes.neuralSky) && wgpuSyncNeuralSky(uniformState.iblResources, gpuRes, device, env, encoder);
    var ibl = neural ? uniformState.iblResources : syncEnvironmentIBL(uniformState, gpuRes, device, env);
    var envMap = syncEnvironmentMap(uniformState, gpuRes, device, env, ibl.active);
    selenaFrame.environmentInfo = sceneWebGPUSelenaEnvironmentInfo(ibl, env);
    var ambientColorRGBA = sceneColorRGBA(env.ambientColor, [1, 1, 1, 1]);
    var skyColorRGBA = sceneColorRGBA(env.skyColor, [0.88, 0.94, 1, 1]);
    var groundColorRGBA = sceneColorRGBA(env.groundColor, [0.12, 0.16, 0.22, 1]); var physical = wgpuPhysicalLights(env);
    // 80-byte EnvUniforms, matching WGSL.
    var data = uniformState._envUniformF;
    var words = uniformState._envUniformU;
    data[0] = wgpuLightChannel(ambientColorRGBA[0], physical); data[1] = wgpuLightChannel(ambientColorRGBA[1], physical); data[2] = wgpuLightChannel(ambientColorRGBA[2], physical);
    data[3] = sceneNumber(env.ambientIntensity, 0);
    data[4] = wgpuLightChannel(skyColorRGBA[0], physical); data[5] = wgpuLightChannel(skyColorRGBA[1], physical); data[6] = wgpuLightChannel(skyColorRGBA[2], physical);
    data[7] = sceneNumber(env.skyIntensity, 0);
    data[8] = wgpuLightChannel(groundColorRGBA[0], physical); data[9] = wgpuLightChannel(groundColorRGBA[1], physical); data[10] = wgpuLightChannel(groundColorRGBA[2], physical);
    data[11] = sceneNumber(env.groundIntensity, 0);
    data[12] = Math.max(0, sceneNumber(env.envIntensity, 1));
    data[13] = sceneNumber(env.envRotation, 0);
    // A neural sky supplies two cubes and uses the analytic DFG fit.
    words[14] = !ibl.active ? 0 : ibl.brdfLUT ? 1 : 2;
    words[15] = ibl.active ? Math.max(1, ibl.diagnostics.radianceMipLevels | 0) : 0;
    words[16] = envMap.active ? 1 : 0;
    data[17] = wgpuEnvMapMaxLod(envMap);
    words[18] = physical ? 1 : 0; words[19] = wgpuSyncEnvironmentProbes(uniformState, gpuRes, device, env.probes, ibl, encoder); wgpuUploadEnvironmentSH(uniformState, gpuRes, device, env, !ibl.active && !envMap.active, physical);
    device.queue.writeBuffer(gpuRes.envUniformBuffer, 0, data);
  }
  // uploadShadowUniforms packs every slot's cascades (webgpu-shadows module).
  // shadowLightMatrices is kept for callers that read the one-map matrices.
  function uploadShadowUniforms(uniformState: any, gpuRes: any, device: any, shadowSlots: any, shadowLightMatrices: any, shadowLightIndices: any, lights: any) {
    var span = wgpuPackShadowUniforms(uniformState._shadowUniformF, uniformState._shadowUniformI, shadowSlots, shadowLightIndices, Array.isArray(lights) ? lights : []); if (span) device.queue.writeBuffer(gpuRes.shadowUniformBuffer, span[0] * 4, uniformState._shadowUniformF.subarray(span[0], span[1]));
  }
  function materialUniformData(uniformState: any, material: any, receiveShadow: any) {
    var mat = material || {};
    var albedoRGBA = sceneColorRGBA(mat.color, [0.8, 0.8, 0.8, 1]);
    // Stable material fields retain their ABI; model transforms use the frame arena.
    var f = uniformState._materialUniformF;
    var u = uniformState._materialUniformU;
    f[0] = sceneSRGBChannelToLinear(albedoRGBA[0]);
    f[1] = sceneSRGBChannelToLinear(albedoRGBA[1]);
    f[2] = sceneSRGBChannelToLinear(albedoRGBA[2]);
    f[3] = sceneNumber(mat.roughness, 0.5);
    f[4] = sceneNumber(mat.metalness, 0);
    f[5] = sceneNumber(mat.emissive, 0);
    f[6] = clamp01(sceneNumber(mat.opacity, 1));
    f[7] = clamp01(sceneNumber(mat.clearcoat, 0));
    f[8] = clamp01(sceneNumber(mat.sheen, 0));
    f[9] = clamp01(sceneNumber(mat.transmission, 0));
    f[10] = clamp01(sceneNumber(mat.iridescence, 0));
    f[11] = Math.max(-1, Math.min(1, sceneNumber(mat.anisotropy, 0)));
    u[12] = (mat.unlit || mat.kind === "flat" || mat.materialKind === "flat") ? 1 : 0;
    u[13] = 0; u[14] = 0; u[15] = 0; u[16] = 0; u[17] = 0;
    u[18] = receiveShadow ? 1 : 0;
    u[19] = 0; // hasOcclusionMap, set by createMaterialBindGroup
    for (var mi = 0; mi < 16; mi++) f[20 + mi] = mi % 5 === 0 ? 1 : 0; if (mat.wind && window.__gosx_scene3d_terrain_api) f.set(window.__gosx_scene3d_terrain_api.windFor(mat.wind), 20); // wind sway (scene/wind.go): material.modelMatrix is otherwise unused
    // XYZ were spare after model transforms moved to the frame arena. W is normal scale.
    const thin = mat.diffuseTransmissionColor;
    if (thin) for (let j = 0; j < 3; j++) f[36 + j] = clamp01(sceneNumber(thin[j], 1));
    else f[36] = f[37] = f[38] = 1;
    f[39] = mat.normalUVScale ? sceneNumber(mat.normalUVScale[0], 1) : 1; // modelScaleSigns.w: normal-map U scale
    f[40] = sceneDielectricF0(mat.ior);
    f[41] = 0; // hasSpecularIntensityMap, set by createMaterialBindGroup
    var alphaCutoff = sceneNormalizeMaterialAlphaCutoff(mat.alphaCutoff, null);
    f[42] = (typeof alphaCutoff === "number" && Number.isFinite(alphaCutoff) && alphaCutoff >= 0)
      ? (alphaCutoff <= 1 ? Math.fround(alphaCutoff) : 2)
      : (["alpha", "additive"].includes(mat.renderPass || mat.blendMode) ? -2 : -1); // -2 preserves texel alpha for BLEND; -1 keeps OPAQUE semantics.
    f[43] = mat.normalUVScale ? sceneNumber(mat.normalUVScale[1], 1) : 1; // normalUVScaleV
    var specular = sceneWebGPUSpecularFactors(mat);
    f[44] = specular.f0[0];
    f[45] = specular.f0[1];
    f[46] = specular.f0[2];
    f[47] = specular.f90;
    var colorLogs = sceneWebGPUSpecularColorLogs(mat);
    f[48] = colorLogs[0];
    f[49] = colorLogs[1];
    f[50] = colorLogs[2];
    u[51] = 0; // hasSpecularColorMap, set by createMaterialBindGroup
    f[52] = sceneNumber(mat.normalScale, 1);
    f[53] = clamp01(sceneNumber(mat.occlusionStrength, 1));
    u[54] = sceneWebGPUHasEmissiveColor(mat) ? 1 : 0;
    f[55] = Math.max(0.0001, sceneNumber(mat.rimPower, 2));
    var emissiveColor = sceneWebGPUEmissiveColor(mat);
    f[56] = emissiveColor[0];
    f[57] = emissiveColor[1];
    f[58] = emissiveColor[2];
    f[59] = Math.max(0, sceneNumber(mat.rimStrength, 0));
    var rimColor = sceneWebGPURimColor(mat);
    f[60] = rimColor[0];
    f[61] = rimColor[1];
    f[62] = rimColor[2];
    var aa = mat.specularAA || {};
    f[63] = clamp01(sceneNumber(aa.variance, 0));
    f.set(sceneTransmissionVolume(mat), 64);
    f[67] = clamp01(sceneNumber(aa.threshold, 0));
    u[71] = 0; // thickness texture ready flag; existing padding, no buffer growth
    u[83] = (u[83] & 4095) | (Math.round(clamp01(sceneNumber(mat.diffuseTransmission, 0)) * 4095) << 12);
    u[83] = (u[83] & 0x00ffffff) | ((Math.round(clamp01(sceneNumber(mat.subsurface, 0)) * 255) & 0xff) << 24); // Preserve the low lobe-map bits.
    return { data: f, u: u };
  }
  // Reuse bind groups while the device, layout and each resource match by identity.
  // Compare resource.buffer for buffer bindings. WebKit defers Metal releases to JS GC.
  function wgpuCachedBindGroup(device: any, owner: any, slot: any, layout: any, entries: any) {
    var cache = owner[slot];
    if (cache && cache.device === device && cache.layout === layout && cache.ids.length === entries.length) {
      var match = true;
      for (var ci = 0; ci < entries.length && match; ci++) {
        var res = entries[ci].resource;
        if (cache.ids[ci] !== (res && res.buffer ? res.buffer : res)) match = false;
      }
      if (match) return cache.bg;
    }
    var ids = [];
    for (var ii = 0; ii < entries.length; ii++) {
      var r = entries[ii].resource;
      ids.push(r && r.buffer ? r.buffer : r);
    }
    var bg = device.createBindGroup({ layout: layout, entries: entries });
    owner[slot] = { device: device, layout: layout, ids: ids, bg: bg };
    return bg;
  }
  function wgpuMaterialUniformChanged(meshState: any, owner: any, slot: string, u: Uint32Array): boolean {
    var existing = owner[slot];
    var snap = owner[slot + "Snap"];
    if (existing && (!meshState?.pointsEntryGPUBuffers || meshState.pointsEntryGPUBuffers.has(existing)) && snap && snap.length === u.length) {
      var same = true;
      for (var ui = 0; ui < u.length; ui++) {
        if (snap[ui] !== u[ui]) { same = false; break; }
      }
      if (same) return false;
    }
    if (!snap || snap.length !== u.length) snap = owner[slot + "Snap"] = new Uint32Array(u.length);
    snap.set(u);
    return true;
  }
  function wgpuBuildMaterialEntries(materialBuffer: any, modelBuffer: any, texViews: any[], texSamplers: any[], neuralTable: any = null, compact = false): any[] {
    var entries: any[] = [{ binding: 0, resource: { buffer: materialBuffer } }];
    for (var i = 0; i < texViews.length; i++) if (!compact || i !== 6) entries.push({ binding: i * 2 + 1, resource: texViews[i] }, { binding: i * 2 + 2, resource: texSamplers[i] });
    if (modelBuffer) entries.push({ binding: 19, resource: { buffer: modelBuffer, size: SCENE_WEBGPU_CUTAWAY_SLOT_BYTES } });
    entries.push({ binding: 22, resource: neuralTable ? { buffer: neuralTable } : { buffer: materialBuffer, size: 8 } });
    return entries;
  }

  var WGPU_MATERIAL_PREP_FIELDS = ["color","roughness","metalness","emissive","opacity","clearcoat","clearcoatRoughness","clearcoatNormalScale","sheen","sheenColor","sheenColorMap","sheenRoughness","sheenRoughnessMap","transmission","iridescence","iridescenceIOR","iridescenceThicknessMin","iridescenceThicknessMax","anisotropy","anisotropyRotation","dispersion","unlit","kind","materialKind","wind","subsurface","diffuseTransmissionColor","normalUVScale","ior","specularIntensity","specularColor","alphaCutoff","normalScale","occlusionStrength","emissiveColor","rimPower","rimStrength","rimColor","specularAA","diffuseTransmission","revision","materialRevision","version","alphaMap","aoMap","baseColorMap","colorMap","emissiveMap","metallicRoughnessMap","normalMap","ormMap","heightMap","occlusionMap","specularColorMap","specularIntensityMap","thicknessMap","clearcoatRoughnessMap","clearcoatNormalMap","iridescenceThicknessMap","anisotropyMap","transmissionMap","diffuseTransmissionMap","diffuseTransmissionColorMap","detail","neuralBRDF"];
  var WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS = ["uri","role","colorSpace","view","format","width","height","faces","mipLevels","previewURI","refinementURI","wrapS","wrapT","sampler","minFilter","magFilter"];
  var WGPU_MATERIAL_PREP_OMIT = {};
  var WGPU_MATERIAL_PREP_CACHE = new WeakMap(), WGPU_MATERIAL_PREP_STAMP = 0;
  function wgpuMaterialPrepJSONValue(value: any, inArray: boolean): any {
    if (value === undefined || typeof value === "function" || typeof value === "symbol") return inArray ? null : WGPU_MATERIAL_PREP_OMIT;
    if (typeof value === "number" && !Number.isFinite(value)) return null;
    return value === 0 ? 0 : value;
  }
  function wgpuMaterialPrepClone(value: any, inArray: boolean, state: any): any {
    value = wgpuMaterialPrepJSONValue(value, inArray);
    if (value === WGPU_MATERIAL_PREP_OMIT || value === null || typeof value !== "object") return value;
    var toJSON = value.toJSON; if (typeof toJSON === "function") { var json = toJSON.call(value); if (json !== value) return wgpuMaterialPrepClone(json, inArray, state); }
    for (var i = state.walkA.length - 1; i >= 0; i--) if (state.walkA[i] === value) return state.walkB[i];
    var copy: any = Array.isArray(value) ? new Array(value.length) : Object.create(null);
    state.walkA.push(value); state.walkB.push(copy);
    if (Array.isArray(value)) { for (var ai = 0; ai < value.length; ai++) copy[ai] = wgpuMaterialPrepClone(value[ai], true, state); }
    else for (var key in value) if (Object.prototype.hasOwnProperty.call(value, key)) {
      var child = wgpuMaterialPrepClone(value[key], false, state); if (child !== WGPU_MATERIAL_PREP_OMIT) copy[key] = child;
    }
    state.walkA.pop(); state.walkB.pop(); return copy;
  }
  function wgpuMaterialPrepEqual(a: any, b: any, inArray: boolean, state: any): boolean {
    a = wgpuMaterialPrepJSONValue(a, inArray);
    if (a === WGPU_MATERIAL_PREP_OMIT) return b === WGPU_MATERIAL_PREP_OMIT;
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    var toJSON = a.toJSON; if (typeof toJSON === "function") { var json = toJSON.call(a); if (json !== a) return wgpuMaterialPrepEqual(json, b, inArray, state); }
    var aa = Array.isArray(a), ba = Array.isArray(b);
    if (aa !== ba) return false;
    for (var wi = state.walkA.length - 1; wi >= 0; wi--) if (state.walkA[wi] === a && state.walkB[wi] === b) return true;
    state.walkA.push(a); state.walkB.push(b);
    var same = true;
    if (aa) {
      same = a.length === b.length;
      for (var ai = 0; same && ai < a.length; ai++) same = wgpuMaterialPrepEqual(a[ai], b[ai], true, state);
    } else {
      var count = 0;
      for (var key in a) if (Object.prototype.hasOwnProperty.call(a, key)) {
        var value = a[key], child = wgpuMaterialPrepJSONValue(value, false); if (child === WGPU_MATERIAL_PREP_OMIT) continue;
        count++; if (!Object.prototype.hasOwnProperty.call(b, key) || !wgpuMaterialPrepEqual(value, b[key], false, state)) { same = false; break; }
      }
      var savedCount = 0; for (var saved in b) if (Object.prototype.hasOwnProperty.call(b, saved)) savedCount++;
      same = same && count === savedCount;
    }
    state.walkA.pop(); state.walkB.pop(); return same;
  }
  function wgpuMaterialPrepSnapshot(mat: any, state: any): any {
    var values: any[] = new Array(WGPU_MATERIAL_PREP_FIELDS.length), descriptors: any = Object.create(null), descriptorCount = 0;
    for (var i = 0; i < WGPU_MATERIAL_PREP_FIELDS.length; i++) values[i] = wgpuMaterialPrepClone(mat[WGPU_MATERIAL_PREP_FIELDS[i]], true, state);
    var ds = mat.textureDescriptors || {};
    for (var key in ds) if (Object.prototype.hasOwnProperty.call(ds, key)) {
      var desc = ds[key] || {}, slots: any[] = new Array(WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS.length); descriptorCount++;
      for (var j = 0; j < WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS.length; j++) slots[j] = wgpuMaterialPrepClone(desc[WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS[j]], true, state);
      descriptors[key] = slots;
    }
    return { values, descriptors, descriptorCount };
  }
  function wgpuMaterialPrepMatches(mat: any, state: any): boolean {
    var snap = state.snapshot, ds = mat.textureDescriptors || {}, count = 0;
    for (var i = 0; i < WGPU_MATERIAL_PREP_FIELDS.length; i++) if (!wgpuMaterialPrepEqual(mat[WGPU_MATERIAL_PREP_FIELDS[i]], snap.values[i], true, state)) return false;
    for (var key in ds) if (Object.prototype.hasOwnProperty.call(ds, key)) {
      count++; if (!Object.prototype.hasOwnProperty.call(snap.descriptors, key)) return false;
      var desc = ds[key] || {}, slots = snap.descriptors[key];
      for (var j = 0; j < WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS.length; j++) if (!wgpuMaterialPrepEqual(desc[WGPU_MATERIAL_PREP_DESCRIPTOR_FIELDS[j]], slots[j], true, state)) return false;
    }
    return count === snap.descriptorCount;
  }
  function wgpuMaterialPrepSignature(mat: any): number {
    if (!mat || typeof mat !== "object") return 0;
    var state = WGPU_MATERIAL_PREP_CACHE.get(mat) || { snapshot: null, stamp: 0, walkA: [], walkB: [] };
    if (state.snapshot && wgpuMaterialPrepMatches(mat, state)) return state.stamp;
    state.snapshot = wgpuMaterialPrepSnapshot(mat, state); state.stamp = ++WGPU_MATERIAL_PREP_STAMP; WGPU_MATERIAL_PREP_CACHE.set(mat, state);
    return state.stamp;
  }
  function wgpuMaterialTextureGeneration(device: any, gpuRes: any, mat: any, maps: any[], count: number) {
    var cache = gpuRes.textureCache, parts: any[] = [cache && cache._gosxGeneration || null, gpuRes.placeholderView, gpuRes.linearSampler];
    for (var i = 0; i < count; i++) {
      var map = maps[i]; if (!map) { parts.push(null); continue; }
      var desc = mat.textureDescriptors && mat.textureDescriptors[map.descriptor];
      var url = desc && typeof desc.uri === "string" && desc.uri.trim() ? desc.uri.trim() : mat[map.prop];
      var rec = url && typeof url === "string" && url.indexOf("gosx:data:") !== 0 && cache && typeof cache.get === "function" ? cache.get(wgpuTextureCacheKey(wgpuTextureDescriptor(desc, url, map.role, map.colorSpace), device)) : null; if (url && typeof url === "string" && url.indexOf("gosx:data:") !== 0 && !rec) return null;
      parts.push(map.descriptor, url || "", rec || null, !!(rec && rec.loaded), !!(rec && rec.failed), rec && rec.view || null, rec && rec.levels || 0, desc && desc.sampler || null);
    }
    return parts;
  }

  function wgpuFillMaterialTextures(device: any, gpuRes: any, mat: any, u: Uint32Array, textureMaps: any[], mapCount: number, texViews: any[], texSamplers: any[]) {
    texViews.length = texSamplers.length = 0;
    for (var ti = 0; ti < mapCount; ti++) {
      if (!textureMaps[ti]) { texViews.push(gpuRes.placeholderView); texSamplers.push(gpuRes.linearSampler); continue; }
      var tm = textureMaps[ti], descriptor = mat.textureDescriptors && mat.textureDescriptors[tm.descriptor];
      var url = descriptor && typeof descriptor.uri === "string" && descriptor.uri.trim() ? descriptor.uri.trim() : mat[tm.prop];
      if (url && typeof url === "string" && url.indexOf("gosx:data:") === 0) {
        var dataView = typeof sceneDataTextureView === "function" ? sceneDataTextureView({ device: device }, mat, Object.assign({ name: tm.descriptor }, descriptor)) : null;
        u[tm.index] = dataView ? 1 : 0; texViews.push(dataView || gpuRes.placeholderView); texSamplers.push((typeof sceneDataTextureSampler === "function" && sceneDataTextureSampler({ device: device }, descriptor)) || gpuRes.linearSampler); continue;
      }
      var record = url ? wgpuLoadTexture(device, url, gpuRes.textureCache, descriptor, tm.role, tm.colorSpace) : null, loaded = Boolean(record && record.loaded);
      u[tm.index] = loaded ? 1 : 0; texViews.push(loaded ? record.view : gpuRes.placeholderView);
      texSamplers.push(wgpuMaterialSampler(device, gpuRes.linearSampler, descriptor, tm.role, gpuRes.owner));
    }
  }

  function wgpuPreparedMaterialUsable(p: any, r: any, k: any): boolean {
    if (!p || !r || !p.residency || p.residency.length !== r.length) return false;
    for (var i = 0; i < r.length; i++) if (p.residency[i] !== r[i]) return false;
    return p.device === k.device && p.owner === k.owner && p.material === k.material && p.layout === k.layout && p.receiveShadow === k.receiveShadow && p.modelBuffer === k.modelBuffer && p.textureRevision === k.textureRevision && p.uniformRevision === k.uniformRevision && p.mutation === k.mutation && p.count === k.count && p.cache === k.cache;
  }
  function createMaterialBindGroup(uniformState: any, gpuRes: any, meshState: any, device: any, material: any, receiveShadow: any, cacheOwner: any, layout = gpuRes.materialBindGroupLayout) {
    var mat = material || {}, owner = (cacheOwner && typeof cacheOwner === "object") ? cacheOwner : ((material && typeof material === "object") ? material : gpuRes.defaultMaterialOwner);
    var relief = (mat.ormMap || mat.heightMap || mat.textureDescriptors?.orm || mat.textureDescriptors?.height) ? sceneReliefBindings(mat, WGPU_SURFACE_SLOTS, true) : null;
    var textureMaps = relief ? relief.maps : WGPU_SURFACE_SLOTS, mapCount = layout === gpuRes._lmb ? 6 : textureMaps.length, compact = !!layout && layout === gpuRes.detailPackedLayout, modelBuffer = uniformState.materialFrame.buffer;
    var shadowSlot = receiveShadow ? "_gosxWGPUMaterialShadowUniform" : "_gosxWGPUMaterialUniform", residency = wgpuMaterialTextureGeneration(device, gpuRes, mat, textureMaps, mapCount);
    var prepKey = { device, owner, material, layout, receiveShadow: !!receiveShadow, modelBuffer, textureRevision: uniformState.materialFrame.textureRevision || 0, uniformRevision: mat.revision || mat.materialRevision || mat.version || 0, mutation: wgpuMaterialPrepSignature(mat), count: mapCount, cache: gpuRes.textureCache };
    var prepared = owner._gosxWGPUPreparedMaterial, preparedUsable = wgpuPreparedMaterialUsable(prepared, residency, prepKey);
    var uniform = preparedUsable ? prepared.uniform : materialUniformData(uniformState, mat, receiveShadow), u = uniform.u, texViews = gpuRes._materialViews ??= [], texSamplers = gpuRes._materialSamplers ??= [];
    if (preparedUsable) { texViews.length = texSamplers.length = 0; texViews.push.apply(texViews, prepared.texViews); texSamplers.push.apply(texSamplers, prepared.texSamplers); owner._gosxWGPUPreparedMaterialHits = (owner._gosxWGPUPreparedMaterialHits || 0) + 1; }
    else { owner._gosxWGPUPreparedMaterialMisses = (owner._gosxWGPUPreparedMaterialMisses || 0) + 1; wgpuFillMaterialTextures(device, gpuRes, mat, u, textureMaps, mapCount, texViews, texSamplers); const intensity = compact && !!u[41]; if (mapCount === 9 && (intensity || relief?.source === 7 || wgpuHasLobeMaps(mat))) wgpuResolvePBRLobeAtlas(device, gpuRes, mat, relief?.source === 7, u, texViews, texSamplers, intensity); if (relief) wgpuFinishRelief(u, relief); }
    var neuralTable = preparedUsable ? prepared.neuralTable : (mat.neuralBRDF ? wgpuNeuralBRDFBuffer(gpuRes, device, mat.neuralBRDF) : null); if (neuralTable) u[19] |= 32; if (!preparedUsable) { var ou = owner._gosxWGPUPreparedUniform; if (!ou || ou.data.length !== uniform.data.length) { var od = new Float32Array(uniform.data.length); ou = owner._gosxWGPUPreparedUniform = { data: od, u: new Uint32Array(od.buffer) }; } ou.u.set(uniform.u); uniform = ou; u = ou.u; }
    var materialBuffer = wgpuCachedTrackedBuffer(meshState, device, owner, shadowSlot, uniform.data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE, wgpuMaterialUniformChanged(meshState, owner, shadowSlot, u));
    var bgCacheSlot = receiveShadow ? "_gosxWGPUMatBGCacheS" : "_gosxWGPUMatBGCache", bgCache = owner[bgCacheSlot], record = Object.assign({ residency, uniform, texViews: texViews.slice(), texSamplers: texSamplers.slice(), neuralTable }, prepKey);
    if (bgCache && wgpuMaterialGroupMatches(bgCache, device, layout, materialBuffer, modelBuffer, neuralTable, texViews, texSamplers)) { if (!preparedUsable) owner._gosxWGPUPreparedMaterial = record; return bgCache.bg; }
    var matBG = device.createBindGroup({ layout, entries: wgpuBuildMaterialEntries(materialBuffer, modelBuffer, texViews, texSamplers, neuralTable, compact) });
    owner[bgCacheSlot] = { device, layout, materialBuffer, texViews: texViews.slice(), texSamplers: texSamplers.slice(), modelBuffer, neuralTable, bg: matBG }; owner._gosxWGPUPreparedMaterial = record; return matBG;
  }

  function wgpuMaterialGroupMatches(cache: any, device: any, layout: any, material: any, model: any, neural: any, views: any[], samplers: any[]): boolean {
    if (cache.device !== device || cache.layout !== layout || cache.materialBuffer !== material ||
        cache.modelBuffer !== model || cache.neuralTable !== neural || cache.texViews.length !== views.length) return false;
    for (let i = 0; i < views.length; i++) {
      if (cache.texViews[i] !== views[i] || cache.texSamplers[i] !== samplers[i]) return false;
    }
    return true;
  }

  function wgpuReducedFrameGroup(uniformState: any, gpuRes: any, device: any, layout: any, slot: string) {
    if (!layout) return null;
    var c = uniformState._frameBindGroupCache; if (!c) return null;
    var lc = uniformState[slot];
    if (lc && lc.device === device && lc.layout === layout && lc.fullBG === c.bindGroup) return lc.bindGroup;
    var bg = _createFrameBindGroupUncached(uniformState, gpuRes, device, [c.view0, c.view1], false, layout);
    uniformState[slot] = { device, layout, fullBG: c.bindGroup, bindGroup: bg };
    return bg;
  }

  function createFrameBindGroup(uniformState: any, gpuRes: any, device: any, shadowView0: any, shadowView1: any, shadowAtlas?: any) {
    var view0 = uniformState.vsmForward?.view || shadowView0 || gpuRes.dummyShadowArrayView;
    var ibl = uniformState.iblResources, probes = uniformState.localProbes;
    var iblIrradianceView = probes?.irradianceView || wgpuGlobalCubeArrayView(ibl.active && ibl.irradiance, gpuRes.placeholderCubeArrayView);
    var iblRadianceView = probes?.radianceView || wgpuGlobalCubeArrayView(ibl.active && ibl.radiance, gpuRes.placeholderCubeArrayView);
    var iblBRDFView = (ibl.active && ibl.brdfLUT?.view) || probes?.brdfView || gpuRes.placeholderView;
    var envMapView = uniformState.envMapResources.active && uniformState.envMapResources.record ? uniformState.envMapResources.record.view : gpuRes.placeholderView;
    var atlasView = (uniformState && uniformState.shadowAtlasView) || (shadowAtlas && typeof shadowAtlas.atlasView === "function" ? shadowAtlas.atlasView() : null);
    var view1 = atlasView || shadowView1 || gpuRes.dummyShadowArrayView;
    var atlasUniforms = (uniformState && uniformState.shadowAtlasUniformBuffer) || (shadowAtlas && typeof shadowAtlas.uniformBuffer === "function" ? shadowAtlas.uniformBuffer() : null) || gpuRes.dummyShadowAtlasUniformBuffer || gpuRes.shadowUniformBuffer;
    var cache = uniformState._frameBindGroupCache;
    if (cache && cache.device === device && cache.frame === gpuRes.frameUniformBuffer && cache.lights === gpuRes.lightStorageBuffer &&
        cache.fog === gpuRes.fogUniformBuffer && cache.env === gpuRes.envUniformBuffer && cache.view0 === view0 && cache.view1 === view1 && cache.vsm === uniformState.vsmForward?.buffer &&
        cache.sampler === gpuRes.comparisonSampler && cache.shadow === gpuRes.shadowUniformBuffer &&
        wgpuFrameBGMatchesBase(cache.deps, gpuRes, uniformState) && wgpuFrameBGMatchesIBL(cache.deps, iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms)) {
      return cache.bindGroup;
    }
    var views = [view0, view1, iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms];
    var deps = [gpuRes.frameBindGroupLayout, gpuRes.lightGridState?.buffer, gpuRes.linearSampler, gpuRes.envMapSampler, uniformState.transmissionView, iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms];
    var bindGroup = _createFrameBindGroupUncached(uniformState, gpuRes, device, views);
    uniformState._frameBindGroupCache = { device, frame: gpuRes.frameUniformBuffer, lights: gpuRes.lightStorageBuffer, fog: gpuRes.fogUniformBuffer,
      env: gpuRes.envUniformBuffer, view0, view1, vsm: uniformState.vsmForward?.buffer, sampler: gpuRes.comparisonSampler, shadow: gpuRes.shadowUniformBuffer, deps, bindGroup };
    return bindGroup;
  }


  function _createFrameBindGroupUncached(uniformState: any, gpuRes: any, device: any, views: any[], reflectionFrame: any = false, layout = gpuRes.frameBindGroupLayout) { var shadowView0 = views[0], shadowView1 = views[1], iblIrradianceView = views[2], iblRadianceView = views[3], iblBRDFView = views[4], envMapView = views[5], atlasView = views[6], atlasUniforms = views[7];
    if (views.length === 2) [iblIrradianceView, iblRadianceView, iblBRDFView, envMapView, atlasView, atlasUniforms] = uniformState._frameBindGroupCache.deps.slice(-6);
    var entries: any[] = [
      { binding: 0, resource: { buffer: reflectionFrame || gpuRes.frameUniformBuffer } },
      { binding: 1, resource: { buffer: gpuRes.lightStorageBuffer } },
      { binding: 2, resource: { buffer: gpuRes.fogUniformBuffer } },
      { binding: 3, resource: { buffer: gpuRes.envUniformBuffer } },
      // With VSM, slot 0 holds the page pool and the tables ride behind the LTC table.
      { binding: 4, resource: uniformState.vsmForward?.view || shadowView0 || gpuRes.dummyShadowArrayView },
      { binding: 5, resource: gpuRes.comparisonSampler },
      { binding: 6, resource: atlasView || shadowView1 || gpuRes.dummyShadowArrayView },
      { binding: 7, resource: gpuRes.comparisonSampler },
      { binding: 8, resource: { buffer: gpuRes.shadowUniformBuffer } },
      { binding: 9, resource: iblIrradianceView || gpuRes.placeholderCubeArrayView },
      { binding: 10, resource: iblRadianceView || gpuRes.placeholderCubeArrayView },
      { binding: 11, resource: iblBRDFView || gpuRes.placeholderView },
      { binding: 12, resource: gpuRes.linearSampler },
      { binding: 17, resource: { buffer: uniformState.transmissionResources.uniform } }, { binding: 18, resource: { buffer: gpuRes.lightGridState?.buffer || gpuRes.lightStorageBuffer } },
      { binding: 19, resource: { buffer: atlasUniforms || gpuRes.dummyShadowAtlasUniformBuffer || gpuRes.shadowUniformBuffer } },
      { binding: 20, resource: uniformState.vsmForward ? { buffer: uniformState.vsmForward.buffer } : gpuRes.rectLTCBuffer ? { buffer: gpuRes.rectLTCBuffer } : { buffer: gpuRes.lightStorageBuffer, size: 16 } },
    ];
    if (layout !== gpuRes._lfb) entries.push(
      { binding: 13, resource: envMapView || gpuRes.placeholderView },
      { binding: 14, resource: gpuRes.envMapSampler }
    );
    if (layout === gpuRes.frameBindGroupLayout) entries.push(
      { binding: 15, resource: uniformState.transmissionView || gpuRes.placeholderView },
      { binding: 16, resource: uniformState.transmissionResources.sampler }
    );
    return device.createBindGroup({ layout, entries });
  }

  // Ensure main depth texture matches canvas size.
  function ensureMainDepth(pipeState: any, device: any, width: any, height: any, sampleCount: any) {
    sampleCount = Math.max(1, Math.floor(sampleCount || 1));
    if (pipeState.mainDepthTexture && pipeState.mainDepthWidth === width && pipeState.mainDepthHeight === height && pipeState.mainDepthSampleCount === sampleCount) return;
    if (pipeState.mainDepthTexture) pipeState.mainDepthTexture.destroy();
    pipeState.mainDepthTexture = device.createTexture({
      size: [width, height, 1],
      format: "depth24plus",
      sampleCount: sampleCount,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    pipeState.mainDepthView = pipeState.mainDepthTexture.createView();
    pipeState.mainDepthWidth = width;
    pipeState.mainDepthHeight = height;
    pipeState.mainDepthSampleCount = sampleCount;
  }

  function ensureMSAAColor(pipeState: any, device: any, targetFormat: any, width: any, height: any, sampleCount: any) {
    sampleCount = Math.max(1, Math.floor(sampleCount || 1));
    if (sampleCount <= 1) return null;
    if (
      pipeState.mainMSAATexture &&
      pipeState.mainMSAAWidth === width &&
      pipeState.mainMSAAHeight === height &&
      pipeState.mainMSAASampleCount === sampleCount && pipeState.mainMSAAFormat === targetFormat
    ) {
      return pipeState.mainMSAAView;
    }
    if (pipeState.mainMSAATexture) pipeState.mainMSAATexture.destroy();
    pipeState.mainMSAATexture = device.createTexture({
      size: [width, height, 1],
      format: targetFormat,
      sampleCount: sampleCount,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    pipeState.mainMSAAView = pipeState.mainMSAATexture.createView();
    pipeState.mainMSAAWidth = width;
    pipeState.mainMSAAHeight = height;
    pipeState.mainMSAASampleCount = sampleCount;
    pipeState.mainMSAAFormat = targetFormat;
    return pipeState.mainMSAAView;
  }

  function ensureElioSkinPipeline(pipeState: any, meshState: any, device: any) {
    if (meshState.elioSkinPipeline) return;
    pipeState.elioSkinShaderModule = device.createShaderModule({ label: "elio-skin-lbs", code: SCENE_ELIO_SKIN_LBS_SOURCE });
    meshState.elioSkinPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-elio-skin-lbs",
      layout: pipeState.elioSkinPipelineLayout,
      compute: { module: pipeState.elioSkinShaderModule, entryPoint: "skin" },
    });
  }

  function ensureComputedMorphPipeline(pipeState: any, meshState: any, device: any) {
    if (meshState.computedMorphPipeline) return;
    pipeState.computedMorphShaderModule = device.createShaderModule({ label: "computed-morph", code: SCENE_COMPUTED_MORPH_SOURCE });
    meshState.computedMorphPipeline = wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-computed-morph",
      layout: pipeState.computedMorphPipelineLayout,
      compute: { module: pipeState.computedMorphShaderModule, entryPoint: "morphPose" },
    });
  }

  function getShadowPipeline(pipeState: any, device: any, reflected?: any) {
    if (reflected) {
      if (!pipeState.shadowReflectedPipeline) pipeState.shadowReflectedPipeline = wgpuCreateShadowPipeline(device, pipeState.shadowBindGroupLayout, pipeState.shadowVertexModule, "cw");
      return pipeState.shadowReflectedPipeline;
    }
    if (!pipeState.shadowPipeline) pipeState.shadowPipeline = wgpuCreateShadowPipeline(device, pipeState.shadowBindGroupLayout, pipeState.shadowVertexModule, "ccw");
    return pipeState.shadowPipeline;
  }

  function getShadowInstancedPipeline(pipeState: any, device: any) {
    if (pipeState.shadowInstancedPipeline) return pipeState.shadowInstancedPipeline;
    pipeState.shadowInstancedPipeline = wgpuCreateShadowInstancedPipeline(device, pipeState.shadowBindGroupLayout, pipeState.shadowInstancedVertexModule, pipeState.shadowFragmentModule);
    return pipeState.shadowInstancedPipeline;
  }

  function getShadowAlphaCutoutPipeline(pipeState: any, device: any, reflected?: any, instanced?: any) {
    var key = instanced ? "shadowAlphaCutoutInstanced" : reflected ? "shadowAlphaCutoutCW" : "shadowAlphaCutoutCCW";
    if (pipeState[key]) return pipeState[key];
    if (!pipeState.shadowAlphaCutoutLayout) {
      pipeState.shadowAlphaCutoutLayout = device.createBindGroupLayout({
        label: "gosx-shadow-alpha-cutout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        ],
      });
    }
    if (!pipeState.shadowAlphaCutoutVertMod) {
      pipeState.shadowAlphaCutoutVertMod = device.createShaderModule({ label: "shadow-alpha-vert", code: WGSL_SHADOW_ALPHA_CUTOUT_VERTEX });
      pipeState.shadowAlphaCutoutFragMod = device.createShaderModule({ label: "shadow-alpha-frag", code: WGSL_SHADOW_ALPHA_CUTOUT_FRAGMENT });
    }
    pipeState[key] = wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-shadow-alpha-cutout-" + (reflected ? "cw" : "ccw"),
      layout: device.createPipelineLayout({ bindGroupLayouts: [pipeState.shadowBindGroupLayout, pipeState.shadowAlphaCutoutLayout] }),
      vertex: {
        module: pipeState.shadowAlphaCutoutVertMod,
        entryPoint: instanced ? "vertexInstanced" : "vertexMain",
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
          { arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: "float32x2" }] },
        ].concat(instanced ? [{ arrayStride: 64, stepMode: "instance", attributes: [0, 1, 2, 3].map(function(c) { return { shaderLocation: 4 + c, offset: c * 16, format: "float32x4" }; }) } as any] : []),
      },
      fragment: { module: pipeState.shadowAlphaCutoutFragMod, entryPoint: "fragmentMain", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none", frontFace: reflected ? "cw" : "ccw" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
    });
    return pipeState[key];
  }

  function wgpuDisposeShadowAlphaCutoutCache(gpuRes: any) {
    if (!gpuRes || !gpuRes.shadowAlphaCutoutEntries) return;
    for (const e of gpuRes.shadowAlphaCutoutEntries) destroyRendererGPUResource(e.buf);
    gpuRes.shadowAlphaCutoutEntries.clear();
    gpuRes.shadowAlphaCutoutPruneIter = null;
    gpuRes.shadowAlphaCutoutCache = new WeakMap();
    gpuRes.shadowAlphaCutoutData = null;
  }

  function wgpuShadowAlphaCutoutBindGroup(drawState: any, device: any, mat: any, cutoff: number) {
    var gpuRes = drawState.gpuRes;
    if (!gpuRes || !drawState.pipeState.shadowAlphaCutoutLayout) return null;
    var descriptor = mat && mat.textureDescriptors && mat.textureDescriptors.baseColor;
    var url = descriptor && typeof descriptor.uri === "string" && descriptor.uri.trim() ? descriptor.uri.trim() : (mat && mat.texture);
    var record = url ? wgpuLoadTexture(device, url, gpuRes.textureCache, descriptor, "base-color", "srgb") : null;
    var texView = record && record.loaded && record.view ? record.view : gpuRes.placeholderView;
    var samp = wgpuMaterialSampler(device, gpuRes.linearSampler, descriptor, "base-color", gpuRes.owner);
    var rawOpacity = sceneNumber(mat && mat.opacity, 1);
    var opacity = Math.max(0, Math.min(1, rawOpacity));
    var doubleSided = Boolean(mat && mat.doubleSided);
    var owner = mat && (typeof mat === "object" || typeof mat === "function") ? mat : gpuRes.defaultMaterialOwner;
    if (!gpuRes.shadowAlphaCutoutCache) gpuRes.shadowAlphaCutoutCache = new WeakMap();
    if (!gpuRes.shadowAlphaCutoutEntries) gpuRes.shadowAlphaCutoutEntries = new Set();
    if (!gpuRes.shadowAlphaCutoutData) gpuRes.shadowAlphaCutoutData = new Float32Array(4);
    var byDevice = gpuRes.shadowAlphaCutoutCache.get(owner);
    if (!byDevice) { byDevice = new Map(); gpuRes.shadowAlphaCutoutCache.set(owner, byDevice); }
    var entry = byDevice.get(device);
    if (!entry) {
      if (!gpuRes.shadowAlphaCutoutPruneIter) gpuRes.shadowAlphaCutoutPruneIter = gpuRes.shadowAlphaCutoutEntries.values();
      for (var pruned = 0; pruned < 4; pruned++) {
        var next = gpuRes.shadowAlphaCutoutPruneIter.next();
        if (next.done) { gpuRes.shadowAlphaCutoutPruneIter = null; break; }
        if (!next.value.matRef.deref()) { destroyRendererGPUResource(next.value.buf); gpuRes.shadowAlphaCutoutEntries.delete(next.value); }
      }
      entry = { buf: device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), device, matRef: new WeakRef(owner), cutoff: undefined, opacity: undefined, doubleSided: undefined, layout: null, texView: null, samp: null, bg: null };
      byDevice.set(device, entry); gpuRes.shadowAlphaCutoutEntries.add(entry);
    }
    if (entry.cutoff !== cutoff || entry.opacity !== rawOpacity || entry.doubleSided !== doubleSided) {
      var data = gpuRes.shadowAlphaCutoutData; data[0] = cutoff; data[1] = opacity; data[2] = doubleSided ? 1 : 0; data[3] = 0;
      device.queue.writeBuffer(entry.buf, 0, data);
      entry.cutoff = cutoff; entry.opacity = rawOpacity; entry.doubleSided = doubleSided;
    }
    var layout = drawState.pipeState.shadowAlphaCutoutLayout;
    if (entry.bg && entry.layout === layout && entry.texView === texView && entry.samp === samp) return entry.bg;
    var bg = device.createBindGroup({ layout, entries: [{ binding: 0, resource: texView }, { binding: 1, resource: samp }, { binding: 2, resource: { buffer: entry.buf } }] });
    entry.layout = layout; entry.texView = texView; entry.samp = samp; entry.bg = bg;
    return bg;
  }
  function pbrFragment(pipeState: any, device: any, detail: boolean, lean: boolean = false) {
    if (detail) return pipeState.detailResources.fragment;
    if (pipeState._nrP) return pipeState._nrM;
    const unsh = (key: string, label: string, src: string) => pipeState[key] || (pipeState[key] = device.createShaderModule({ label, code: wgpuUnshadowedPBRFragment(src) }));
    if (lean) return pipeState.pbrShadowsActive ? pipeState._lpM : unsh("_lpu", "pbr-frag-lean-unshadowed", pipeState._lpS || WGSL_PBR_FRAGMENT);
    return pipeState.pbrShadowsActive ? pipeState.pbrFragmentModule : unsh("pbrUnshadowedFragmentModule", "pbr-frag-unshadowed", WGSL_PBR_FRAGMENT);
  }

  function pbrKeyPrefix(pipeState: any, detail: boolean, lean: boolean = false) {
    if (pipeState._nrP) return (pipeState._sssP ? "nr-sss|" : "nr|") + (pipeState._albP ? "alb|" : "") + (lean && !detail ? "lean|" : "");
    return (lean && !detail ? "lean|" : "") + (pipeState.wboitActive ? "wboit|" + (pipeState.wboitWeightPower ?? 3) + ":" + (pipeState.wboitDepthScale ?? 1) + "|" : "") + (pipeState.selectiveBloom ? "specular|" : "") + (detail || pipeState.pbrShadowsActive ? "" : "unshadowed|");
  }

  function wgpuActivePBRTarget(pipeState: any, doubleSided: boolean): any {
    if (pipeState._nrP) return { format: "rgba16float", normalRoughness: true, sssMask: pipeState._sssP, diffuseAlbedo: pipeState._albP, doubleSided: doubleSided, pbrShader: true };
    if (pipeState.wboitActive && Array.isArray(pipeState.wboitTargets) && pipeState.wboitTargets.length === 2) return { wboit: true, targets: pipeState.wboitTargets, doubleSided: doubleSided, wboitParams: { weightPower: pipeState.wboitWeightPower ?? 3, depthScale: pipeState.wboitDepthScale ?? 1 } };
    return wgpuPBRTarget(sceneWebGPUColorTarget(pipeState.targetFormat, pipeState.selectiveBloom), doubleSided);
  }

  function pbrVariant(pipeState: any, gpuRes: any, device: any, material: any, instanced = false) { return sceneWebGPUMaterialVariant(pipeState, gpuRes, device, material, instanced); }
  function wgpuObjectIsDoubleSided(obj: any, mat: any): boolean { return Boolean((obj && (obj.doubleSided || obj.kind === "sprite")) || (mat && (mat.doubleSided || mat.kind === "sprite"))); }

  function wgpuPBRUsesLean(pipeState: any, variant: any): boolean {
    return !variant && Boolean(pipeState._lp && pipeState._lpL);
  }

  function getPBRPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any, frontFace: any, detail: any = false, uv1: any = "", doubleSided: boolean = false) {
    var reflected = frontFace === "cw", variant = detail === true ? pipeState.detailResources : detail || null, kind = sceneWebGPUPipelineKind(reflected, "pbr");
    var lean = wgpuPBRUsesLean(pipeState, variant), layout = variant ? variant.pipelineLayout : (lean ? pipeState._lpL : pipeState.pbrPipelineLayout);
    var baseKey = wgpuPipelineKey((detail === true ? sceneDetailVariantKey(kind, true) : variant ? variant.key + ":" + kind : kind) + (uv1 ? ":uv1" + uv1 : "") + (doubleSided ? ":ds" : ""), blendMode, depthWrite, pipeState.targetFormat, "depth24plus", pipeState.activeSampleCount);
    var samples = pipeState.wboitActive || pipeState._nrP ? 1 : pipeState.activeSampleCount;
    var key = pbrKeyPrefix(pipeState, !!variant, lean) + baseKey;
    if (pipeState.pipelineCache[key]) return pipeState.pipelineCache[key];
    var uv1Modules = uv1 ? window.__gosx_scene3d_asset_ext.uv1.gpuModules(device, WGSL_PBR_VERTEX, lean ? (pipeState._lpS || WGSL_PBR_FRAGMENT) : WGSL_PBR_FRAGMENT, uv1, pipeState._owner) : null;
    var target = wgpuActivePBRTarget(pipeState, doubleSided); target.variant = variant;
    var pipeline = wgpuCreatePBRPipeline(device, layout, (variant && variant.vertex) || (uv1Modules ? uv1Modules.vertex : pipeState.pbrVertexModule), variant ? variant.fragment : uv1Modules ? uv1Modules.fragment : pbrFragment(pipeState, device, false, lean), blendMode, pipeState.wboitActive ? false : depthWrite, target, reflected ? -samples : samples);
    pipeState.pipelineCache[key] = pipeline;
    return pipeline;
  }

  // Solid unlit draws keep the material layout and only fetch positions and transforms.
  function wgpuSolidInstance(p: any, mesh: any, m: any, variant: any, blend: string, depth: any, ds: boolean) {
    return !variant && !ds && blend === "opaque" && depth === true && !p._nrP && !p.wboitActive && !p.selectiveBloom &&
      (m?.unlit === true || m?.kind === "flat" || m?.materialKind === "flat") && !m.wind && !mesh.wind &&
      !m.texture && !m.albedoMap && !m.emissiveMap && !m.emissive && !mesh.colors?.length &&
      !mesh._instanceStreamColorStorage && (m.opacity == null || m.opacity === 1) && (m.alphaCutoff == null || m.alphaCutoff < 0);
  }
  function wgpuSolidInstancePipeline(p: any, device: any, lean: boolean, compacted = false) {
    const name = (lean ? "unlit-instanced-lean" : "unlit-instanced") + (compacted ? "-cull" : "");
    return wgpuCachedPipe(p, name, "opaque", true, () => {
      const code = [WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT, WGSL_ENCODE_SRGB, `
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@vertex fn vertexMain(@location(0) pos: vec3f, @location(4) a: vec4f, @location(5) b: vec4f,
  @location(6) c: vec4f, @location(7) d: vec4f) -> @builtin(position) vec4f {
  return frame.projMatrix * frame.viewMatrix * (mat4x4f(a,b,c,d) * vec4f(pos,1.0));
}
@fragment fn fragmentMain() -> @location(0) vec4f {
  var color = material.albedo;
  if (frame.toneMap != 4u && frame.toneMap != 3u) { color = gosxEncodeSRGB(color); }
  return vec4f(color,1.0);
}`].join("\n");
      const mod = wgpuAuthoredShaderModules(device, "gosx-unlit-instanced-", code, code).v;
      return wgpuRenderPipe(device, "gosx-" + name, lean ? p._lpL : p.pbrPipelineLayout,
        wgpuVertexStage(mod, compacted ? [WGPU_SHADOW_VERTEX_LAYOUT[0], { arrayStride: 80, stepMode: "instance", attributes: _wgpuMat4Attrs }] : WGPU_SHADOW_INSTANCED_VERTEX_LAYOUT),
        wgpuSimpleFragment(mod, p.targetFormat, "opaque"),
        { topology: "triangle-list", cullMode: "back", frontFace: "ccw" }, true, p.activeSampleCount);
    });
  }
  function getInstancedPBRShared(pipeState: any, device: any, blendMode: any, depthWrite: any, detail: any, doubleSided: boolean, isCull: boolean) {
    var lean = wgpuPBRUsesLean(pipeState, detail);
    var parts = wgpuInstancedPipelineParts(detail, lean ? pipeState._lpL : pipeState.pbrPipelineLayout, pipeState.detailResources, (d: any) => pbrFragment(pipeState, device, d, lean), isCull ? "pbr-instanced-cull" : undefined);
    var effectiveSamples = pipeState.wboitActive || pipeState._nrP ? 1 : pipeState.activeSampleCount;
    var effectiveDepthWrite = pipeState.wboitActive ? false : depthWrite;
    var key = pbrKeyPrefix(pipeState, !!detail, lean) + wgpuPipelineKey(parts.name + (doubleSided ? ":ds" : ""), blendMode, effectiveDepthWrite, pipeState._nrP ? "rgba16float" : pipeState.targetFormat, "depth24plus", effectiveSamples);
    if (pipeState.pipelineCache[key]) return pipeState.pipelineCache[key];
    var target = wgpuActivePBRTarget(pipeState, doubleSided);
    target.instance = isCull ? "instanced-cull" : "instanced"; target.variant = detail;
    return (pipeState.pipelineCache[key] = wgpuCreatePBRPipeline(device, parts.layout, parts.vertex || (isCull ? pipeState.pbrInstancedCullVertexModule : pipeState.pbrInstancedVertexModule), parts.fragment, blendMode, effectiveDepthWrite, target, effectiveSamples));
  }
  function getPBRInstancedPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any, detail: any = false, doubleSided: boolean = false) {
    return getInstancedPBRShared(pipeState, device, blendMode, depthWrite, detail, doubleSided, false);
  }
  function getPBRInstancedCullPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any, detail: any = false, doubleSided: boolean = false) {
    return getInstancedPBRShared(pipeState, device, blendMode, depthWrite, detail, doubleSided, true);
  }

  function wgpuCachedPipe(pipeState: any, name: string, blend: any, dw: any, build: () => any) {
    var key = wgpuPipelineKey(name, blend, dw, pipeState.targetFormat, "depth24plus", pipeState.activeSampleCount);
    return pipeState.pipelineCache[key] || (pipeState.pipelineCache[key] = build());
  }
  function getSceneColorPipeline(pipeState: any, gpuRes: any, device: any, space: any, topology: any, blendMode: any, depthWrite: any) {
    var ns = space === "clip" ? "clip" : "world", nt = topology === "triangle-list" ? "triangle-list" : "line-list";
    return wgpuCachedPipe(pipeState, "scene-color-" + ns + "-" + nt, blendMode, depthWrite, () => wgpuCreateSceneColorPipeline(device, device.createPipelineLayout({ bindGroupLayouts: [gpuRes.frameBindGroupLayout] }), ns === "clip" ? pipeState.sceneClipColorVertexModule : pipeState.sceneWorldColorVertexModule, pipeState.sceneColorFragmentModule, nt, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }
  function getSurfacePipeline(pipeState: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, "surface", blendMode, depthWrite, () => wgpuCreateSurfacePipeline(device, pipeState.pbrPipelineLayout, pipeState.surfaceVertexModule, pipeState.surfaceFragmentModule, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }
  function getThickLinePipeline(pipeState: any, gpuRes: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, "thick-line", blendMode, depthWrite, () => wgpuCreateThickLinePipeline(device, device.createPipelineLayout({ bindGroupLayouts: [gpuRes.frameBindGroupLayout] }), pipeState.thickLineVertexModule, pipeState.thickLineFragmentModule, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }
  // Get or create a points pipeline for the given blend mode.
  function getPointsPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, pipeState.selectiveBloom ? "points-specular" : "points", blendMode, depthWrite, () => wgpuCreatePointsPipeline(device, pipeState.pointsPipelineLayout, pipeState.pointsVertexModule, pipeState.pointsFragmentModule, blendMode, depthWrite, wgpuParticleTargets(pipeState, blendMode), pipeState.activeSampleCount));
  }
  function getPointsVertexPipeline(pipeState: any, device: any, blendMode: any, depthWrite: any) {
    return wgpuCachedPipe(pipeState, "points-vertex", blendMode, depthWrite, () => wgpuCreatePointsVertexPipeline(device, pipeState.pointsVertexPipelineLayout, pipeState.pointsInstancedVertexModule, pipeState.pointsFragmentModule, blendMode, depthWrite, pipeState.targetFormat, pipeState.activeSampleCount));
  }

  function getObjectSelenaPipeline(getSelenaPipeline: any, object: any, material: any, blend: string, depth: boolean) {
    if (!sceneWebGPUIsSelenaMaterial(material)) return null;
    var options = sceneWebGPUSelenaPipelineOptions(object, sceneWebGPUObjectReflected(object));
    return getSelenaPipeline(material, blend, depth, options);
  }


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
    var skinnedBuffer = null, morphRecord = null;
    if (webGPUObjectIsSkinned(obj)) {
      skinnedBuffer = obj._gosxWGPUElioSkinOutputBuffer;
      if (!skinnedBuffer) return 0;
    } else {
      morphRecord = webGPUObjectComputedMorphDrawRecord(obj);
      if (!morphRecord) return -1;
    }
    var casterMat = shadowState.materials?.[sceneNumber(obj.materialIndex, 0)];
    var cutoff = drawState.gpuRes ? wgpuShadowMaterialAlphaCutoff(casterMat) : 0;
    var alphaPipe = cutoff > 0 && webGPUBindPBRObjectAttribute(drawState.meshState, device, pass, shadowState.pbrBuffers, { slot: 1, source: "uvs", components: 2 }, obj, obj.vertexOffset, obj.vertexCount)
      ? getShadowAlphaCutoutPipeline(drawState.pipeState, device, false) : null;
    var alphaBG = alphaPipe ? wgpuShadowAlphaCutoutBindGroup(drawState, device, casterMat, cutoff) : null;
    bindShadowCasterPipeline(drawState, device, pass, shadowState, alphaBG ? "shadow-alpha" : "static", alphaBG ? alphaPipe : sp, alphaBG);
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

  function renderShadowPass(drawState: any, device: any, encoder: any, lightMatrix: any, bundle: any, shadowResource: any, pbrBuffers: any) {
    // GOSX-01 cadence gate: skipped frames return before encoding; the first-ever shadow draw always runs (typeof guards keep this pass safe when extracted standalone).
    var cadence = typeof wgpuActiveExpensivePassCadence === "function" ? wgpuActiveExpensivePassCadence(drawState, bundle) : 1, frameSeq = drawState && drawState.timingState ? drawState.timingState.gpuTimingFrameSeq : 0;
    if (!(typeof wgpuExpensivePassDue === "function" ? wgpuExpensivePassDue(frameSeq, cadence, !(drawState && drawState._expensiveShadowDrawn)) : true)) return 0;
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
      wgpuDrawOpaqueRun(shadowResource.bundleOwner, pass, "gosx-shadow-" + shadowResource.arenaSlot, size, "depth24plus", (target: any) => { count = draw(target); });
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
          else webGPUDrawMaybeIndirect(drawState, device, pass, obj, webGPUSelenaIndexCount(drawState.meshState, device, pass, obj), isSkinned && objectDepthWrite, blendMode, stats);
          recDraw(); continue;
        }
      }
      if (mat && mat.detail) pass.setBindGroup(2, sceneWebGPUUploadDetail(device, drawState.pipeState.detailResources, mat, drawState.pipeState.detailEnabled));
      const getMatBG = (m: any, r: any, o: any) => createMaterialBindGroup(drawState.uniformState, drawState.gpuRes, drawState.meshState, device, m, r, o, lean ? drawState.gpuRes._lmb : (m?.detail && drawState.gpuRes.detailPackedLayout || drawState.gpuRes.materialBindGroupLayout));
      const uv1 = window.__gosx_scene3d_asset_ext.uv1;
      if (isSkinned || defRec) {
        bindPBRPipeline(reflectedDirect, mat);
        var dynBG = webGPUFrameMaterialGroup(drawState.uniformState.materialFrame, matIndex, mat, receiveShadow, lean, getMatBG), dynOwner = defRec ? dynBG : (mat || obj);
        if (matIndex !== lastMaterialIndex || receiveShadow !== lastReceiveShadow || dynOwner !== lastMaterialOwner || lastModelOffset !== 0) {
          pass.setBindGroup(1, dynBG, [0]); lastModelOffset = 0; lastMaterialIndex = matIndex; lastReceiveShadow = receiveShadow; lastMaterialOwner = dynOwner;
        }
        if (defRec) { defRec.draw(pass); recDraw(); }
        else if (webGPUBindElioSkinnedBuffers(drawState.meshState, device, pass, obj, count)) {
          var sIdx = webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj);
          webGPUDrawMaybeIndirect(drawState, device, pass, obj, sIdx, objectDepthWrite, blendMode, stats);
          recDraw();
        }
        continue;
      }
      var uv1Key = uv1.gpuWanted(obj, mat);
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
            !webGPUBindComputedMorphBuffer(pass, 3, computedMorphRecord.tangentBuffer, count, 4)) continue;
        pass.draw(count); recDraw(); continue;
      }
      if (obj.retainedGeometry) {
        if (!webGPUBindRetainedPBR(drawState.meshState, device, pass, obj) || (uv1Key && !uv1.gpuBind(device, pass, obj, 4, drawState.pipeState._owner))) continue;
        var pbrIndexCount = webGPUBindRetainedMeshIndexBuffer(drawState.meshState, device, pass, obj);
        if (pbrIndexCount > 0) pass.drawIndexed(pbrIndexCount); else pass.draw(count);
        recDraw(); continue;
      }
      if (!worldBuffersBound) worldBuffersBound = wgpuBindWorldMeshBuffers(pass, pbrBuffers);
      if (!worldBuffersBound) continue;
      uv1Key ? (worldBuffersBound = false, uv1.gpuDraw(device, pass, obj, offset, count, webGPUBindSceneMeshVertexBuffer, pbrBuffers, drawState.pipeState._owner)) : pass.draw(count, 1, offset);
      recDraw();
    }
  }

  function webGPUDrawMaybeIndirect(drawState: any, device: any, pass: any, obj: any, indexCount: any, objectDepthWrite: any, blendMode: any, stats: any) {
    if (objectDepthWrite && webGPUDrawElioSkinIndirect(drawState, device, pass, obj, indexCount, objectDepthWrite, blendMode, stats)) return;
    if (indexCount > 0) pass.drawIndexed(indexCount); else pass.draw(obj.vertexCount);
  }

  function webGPUDrawElioSkinIndirect(drawState: any, device: any, pass: any, obj: any, indexCount: number, objectDepthWrite: any, blendMode: any, stats: any) {
    var meshState = drawState.meshState, indexed = indexCount > 0, drawCount = indexed ? indexCount : obj.vertexCount;
    if (!objectDepthWrite || blendMode !== "opaque" || drawState.pipeState._nrP || !(drawCount > 0)) return false;
    var entry = meshState.skinIndirectCurrent?.get(obj);
    if (!entry || entry.output !== obj._gosxWGPUElioSkinOutputBuffer || entry.device !== device || entry.indexed !== indexed || entry.count !== drawCount || !entry.args || !meshState.pointsEntryGPUBuffers?.has(entry.args)) return false;
    if (indexed) {
      if (typeof pass.drawIndexedIndirect !== "function") return false;
      pass.drawIndexedIndirect(entry.args, 0);
    } else {
      if (typeof pass.drawIndirect !== "function") return false;
      pass.drawIndirect(entry.args, 0);
    }
    if (stats) stats.elioSkinningIndirectDraws = (stats.elioSkinningIndirectDraws || 0) + 1;
    return true;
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
      doubleSided: function(record: any, materials: any) { return wgpuObjectIsDoubleSided(record, materials[sceneNumber(record.materialIndex, 0)]); },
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

  function webGPUShadowComputeBounds(drawState: any, device: any, bundle: any, fallback: any = { minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 }) {
    var bounds = typeof sceneShadowComputeBounds === "function" ? sceneShadowComputeBounds(bundle) : null;
    var meshes = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    for (var i = 0; i < meshes.length; i++) {
      var mesh = meshes[i];
      if (!mesh || (mesh.shadowCulled !== undefined ? mesh.shadowCulled : mesh.viewCulled)) continue;
      var count = instancedMeshCount(mesh);
      if (mesh._quantizedTRS && !mesh.parentNode && mesh._quantizedTRS.bounds) {
        // Cell AABB padded by the local bounds at the largest scale: no CPU expansion.
        var qb = mesh._quantizedTRS, lb = instancedLocalBounds(mesh), reach = Math.max(Math.abs(lb.minX), Math.abs(lb.maxX), Math.abs(lb.minY), Math.abs(lb.maxY), Math.abs(lb.minZ), Math.abs(lb.maxZ)) * 1.7320508075688772 * qb.maxScale;
        bounds = expandBoundsPoint(bounds, qb.bounds.minX - reach, qb.bounds.minY - reach, qb.bounds.minZ - reach);
        bounds = expandBoundsPoint(bounds, qb.bounds.maxX + reach, qb.bounds.maxY + reach, qb.bounds.maxZ + reach);
        continue;
      }
      var transforms = instancedMeshTransformData(drawState, device, mesh, count);
      if (!transforms) continue;
      bounds = expandInstancedBounds(bounds, mesh, transforms, count);
    }
    return bounds || fallback;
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

  var WEBGPU_DIAGNOSTIC_ATTRIBUTE_INTERVAL_MS = 250;
  function sceneWebGPUCanvasConfiguration(telemetryState: any) {
    var config: any = {
      device: telemetryState.rawDevice,
      format: telemetryState.presentationFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      alphaMode: telemetryState.activePresentation.alphaMode,
      colorSpace: telemetryState.activePresentation.colorSpace,
    };
    if (telemetryState.activePresentation.toneMappingMode) {
      config.toneMapping = { mode: telemetryState.activePresentation.toneMappingMode };
    }
    return config;
  }

  function sceneWebGPUSurfaceKey(telemetryState: any, device: any, canvas: any) {
    var p = telemetryState.activePresentation || {};
    return [
      canvas ? canvas.width : 0,
      canvas ? canvas.height : 0,
      telemetryState.presentationFormat,
      p.alphaMode,
      p.colorSpace,
      p.toneMappingMode || "",
      device ? "d" : "",
    ].join("|");
  }

  // configure() reallocates the swapchain and can synchronize the driver
  // on Metal. Key all surface parameters, including device and tone mapping.
  function configureWebGPUCanvas(telemetryState: any, device: any, canvas?: any) {
    var target = canvas || (telemetryState.gpuCtx && telemetryState.gpuCtx.canvas) || null;
    var key = sceneWebGPUSurfaceKey(telemetryState, device, target);
    if (key === telemetryState.configuredSurfaceKey) return false;
    telemetryState.gpuCtx.configure(sceneWebGPUCanvasConfiguration(telemetryState));
    telemetryState.configuredSurfaceKey = key;
    return true;
  }

  function queueWebGPUAttribute(telemetryState: any, name: any, value: any) {
    if (telemetryState.webGPUPendingAttributes[name] === value) return;
    telemetryState.webGPUPendingAttributes[name] = value;
    if (!telemetryState.webGPUAttributeFormatting) scheduleWebGPUAttributeMirror(telemetryState);
  }

  function wgpuNowMS() { return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now(); }
  function scheduleWebGPUAttributeMirror(telemetryState: any) {
    if (telemetryState.rendererResourcesDisposed || telemetryState.webGPUAttributeTimer !== null || typeof setTimeout !== "function") return;
    var now = wgpuNowMS();
    var delay = webGPUVerboseTelemetry() || telemetryState.lastWebGPUDiagnosticAttributeAt == null ? 0 :
      Math.max(0, WEBGPU_DIAGNOSTIC_ATTRIBUTE_INTERVAL_MS - (now - telemetryState.lastWebGPUDiagnosticAttributeAt));
    telemetryState.webGPUAttributeTimer = setTimeout(function() {
      telemetryState.webGPUAttributeTimer = null;
      if (!telemetryState.rendererResourcesDisposed) mirrorWebGPUFrameAttributes(telemetryState);
    }, delay);
    // Node harness timers should not retain disposed or static test contexts.
    telemetryState.webGPUAttributeTimer?.unref?.();
  }

  function mirrorWebGPUAttributes(telemetryState: any, mount: any) {
    if (telemetryState.webGPUAttributeTimer !== null) clearTimeout(telemetryState.webGPUAttributeTimer);
    telemetryState.webGPUAttributeTimer = null;
    if (telemetryState.webGPUAttributeMount !== mount) {
      telemetryState.webGPUAttributeMount = mount;
      telemetryState.webGPUEssentialAttributeCache = Object.create(null);
    }
    for (var name in telemetryState.webGPUPendingAttributes) {
      var value = telemetryState.webGPUPendingAttributes[name];
      if (telemetryState.webGPUEssentialAttributeCache[name] === value) continue;
      telemetryState.webGPUEssentialAttributeCache[name] = value;
      if (value === null) mount.removeAttribute(name);
      else mount.setAttribute(name, value);
    }
  }

  // takeStaticShadowStats copies the static shadow layer's pass total and this frame's layer count into the published stats.
  function takeStaticShadowStats(telemetryState: any, published: any) {
    published.staticShadowPasses = telemetryState.staticShadowPassesTotal || 0;
    published.staticShadowLayers = telemetryState.staticShadowLayers || 0;
    telemetryState.staticShadowLayers = 0;
  }

  function publishWebGPUFrameStats(telemetryState: any, stats: any) {
    var mount = telemetryState.canvas && telemetryState.canvas.parentNode;
    if (!mount) return;
    telemetryState.timing.webGPUFrameSeq += 1;
    var published = stats;
    wgpuPopulatePublishedPassStats(published, telemetryState);
    takeStaticShadowStats(telemetryState, published);
    // Render only into the unpublished buffer, including frames that abort.
    telemetryState.frameStats = telemetryState.lastWebGPUFrameStats || telemetryState.spareFrameStats;
    published.lastError = telemetryState.webGPULastError || undefined; published.frameErrorStreak = telemetryState.webGPUConsecutiveFrameErrors || undefined;
    published.frameSeq = telemetryState.timing.webGPUFrameSeq; published.frameAt = wgpuNowMS();
    webGPUApplyFrameProofStats(published, telemetryState.webGPUFrameProof || {});
    telemetryState.lastWebGPUFrameStats = published; mount.__gosxScene3DWebGPUStats = published;
    wgpuUpdateFrameProof(published, telemetryState.webGPUFrameProof); mount.__gosxScene3DWebGPUProof = telemetryState.webGPUFrameProof;
    mirrorWebGPUFrameAttributes(telemetryState);
  }
  function webGPUApplyFrameProofStats(published: any, frameProof: any) {
    for (const key of ["inFlight", "queueCompletionMS", "queueCompletions", "queueTotalMS", "slowCompletions", "busyTicks", "submissionGaps"]) {
      if (frameProof[key] !== undefined) published[key] = frameProof[key];
      else if (key !== "queueCompletionMS" && key !== "queueTotalMS") published[key] = 0;
    }
  }
  function webGPUHiddenSkinInputStreamsInvalid(vertices: any, count: any, jointCount: any) {
    var positions = vertices.positions, normals = vertices.normals, weights = vertices.weights, tangents = vertices.tangents, joints = vertices.joints;
    return !(positions instanceof Float32Array) || !(normals instanceof Float32Array) || !(weights instanceof Float32Array) ||
      !(tangents instanceof Float32Array) || !(joints instanceof Float32Array) || !Number.isSafeInteger(count) || count <= 0 || jointCount <= 0 ||
      positions.length < count * 3 || normals.length < count * 3 || weights.length < count * 4 ||
      tangents.length < count * 4 || joints.length < count * 4;
  }
  function wgpuPopulatePublishedPassStats(published: any, telemetryState: any) {
    var guard = telemetryState.pipelineGuard;
    published.shadowCasterDraws = telemetryState.shadowCasterDraws || 0; telemetryState.shadowCasterDraws = 0;
    published.shadowCasterCount = telemetryState.shadowCasterCount || 0; telemetryState.shadowCasterCount = 0;
    published.clusteredLightCount = telemetryState.clusteredLightCount || 0;
    published.shadersCreated = guard ? (guard.shadersCreated || 0) : 0; published.pipelinesCreated = guard ? (guard.pipelinesCreated || 0) : 0;
    published.frameShadersCreated = guard ? Math.max(0, (guard.shadersCreated || 0) - (guard.frameShadersStart || 0)) : 0; published.framePipelinesCreated = guard ? Math.max(0, (guard.pipelinesCreated || 0) - (guard.framePipelinesStart || 0)) : 0;
    published.executedPasses = Array.isArray(telemetryState.executedPasses) ? telemetryState.executedPasses.slice() : []; published.volumetricGridDims = Array.isArray(published.volumetricGridDims) ? published.volumetricGridDims.slice() : [0, 0, 0];
  }
  function mirrorWebGPUSkinAttributes(telemetryState: any, published: any) {
    if (published.sampleCount) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-sample-count", String(published.sampleCount));
    if (published.targetFormat) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-target-format", String(published.targetFormat));
    for (const [a, p, d] of [
      ["data-gosx-scene3d-webgpu-skinned-mesh-objects", "skinnedMeshObjects", 0], ["data-gosx-scene3d-webgpu-shadow-caster-draws", "shadowCasterDraws", 0], ["data-gosx-scene3d-webgpu-static-shadow-passes", "staticShadowPasses", 0], ["data-gosx-scene3d-webgpu-static-shadow-layers", "staticShadowLayers", 0],
      ["data-gosx-scene3d-webgpu-shadow-casters", "shadowCasterCount", 0], ["data-gosx-scene3d-webgpu-clustered-lights", "clusteredLightCount", 0],
      ["data-gosx-scene3d-webgpu-shaders-created", "shadersCreated", 0], ["data-gosx-scene3d-webgpu-pipelines-created", "pipelinesCreated", 0],
      ["data-gosx-scene3d-webgpu-frame-shaders-created", "frameShadersCreated", 0], ["data-gosx-scene3d-webgpu-frame-pipelines-created", "framePipelinesCreated", 0],
      ["data-gosx-scene3d-webgpu-computed-morph-dispatches", "computedMorphDispatches", 0], ["data-gosx-scene3d-webgpu-computed-morph-vertices", "computedMorphVertices", 0],
      ["data-gosx-scene3d-webgpu-computed-morph-kernel", "computedMorphKernel", ""], ["data-gosx-scene3d-webgpu-elio-skinning-dispatches", "elioSkinningDispatches", 0],
      ["data-gosx-scene3d-webgpu-elio-skinning-vertices", "elioSkinningVertices", 0], ["data-gosx-scene3d-webgpu-elio-skinning-indirect-draws", "elioSkinningIndirectDraws", 0], ["data-gosx-scene3d-webgpu-elio-skinning-output-bytes", "elioSkinningOutputBytes", 0],
      ["data-gosx-scene3d-webgpu-elio-skinning-kernel", "elioSkinningKernel", ""],
    ] as [string, string, any][]) {
      queueWebGPUAttribute(telemetryState, a, String(published[p] || d));
    }
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-executed-passes", Array.isArray(published.executedPasses) ? published.executedPasses.join(",") : "");
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-volumetric-grid", Array.isArray(published.volumetricGridDims) ? published.volumetricGridDims.join("x") : "0x0x0");
  }

  function mirrorWebGPUFrameAttributes(telemetryState: any) {
    var mount = telemetryState.canvas && telemetryState.canvas.parentNode;
    if (!mount || typeof mount.setAttribute !== "function") return;
    var published = telemetryState.lastWebGPUFrameStats;
    var now = wgpuNowMS();
    var verboseTelemetry = webGPUVerboseTelemetry();
    var diagnosticElapsed = (published && !telemetryState.webGPUFrameAttributesSeeded) || telemetryState.lastWebGPUDiagnosticAttributeAt == null
      ? Infinity : now - telemetryState.lastWebGPUDiagnosticAttributeAt;
    var mirrorDiagnostics = verboseTelemetry || telemetryState.webGPUAttributeMount !== mount || diagnosticElapsed < 0 || diagnosticElapsed >= WEBGPU_DIAGNOSTIC_ATTRIBUTE_INTERVAL_MS;
    if (!mirrorDiagnostics) { scheduleWebGPUAttributeMirror(telemetryState); return; }
    telemetryState.lastWebGPUDiagnosticAttributeAt = now;
    if (!published) { mirrorWebGPUAttributes(telemetryState, mount); return; }
    telemetryState.webGPUFrameAttributesSeeded = true;
    telemetryState.webGPUAttributeFormatting = true;
    try {
    // Exact progress and simulation proof live in JS. Mirror existing
    // attributes at the diagnostic cadence for probes and E2E checks.
    const emit = (attrs: string, def: any = 0) => {
      for (const pair of attrs.split(",")) {
        const [attr, p] = pair.split(":");
        queueWebGPUAttribute(telemetryState, attr, String(published[p || attr.replace(/^data-gosx-scene3d-(?:webgpu-)?/, "").replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase())] || def));
      }
    };
    emit("data-gosx-scene3d-webgpu-in-flight,data-gosx-scene3d-webgpu-queue-completion-ms:queueCompletionMS,data-gosx-scene3d-webgpu-queue-completions,data-gosx-scene3d-webgpu-queue-total-ms:queueTotalMS,data-gosx-scene3d-webgpu-slow-completions,data-gosx-scene3d-webgpu-busy-ticks,data-gosx-scene3d-webgpu-submission-gaps");
    if (published.queueCompletionMS === undefined) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-queue-completion-ms", null);
    if (published.queueTotalMS === undefined) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-queue-total-ms", null);
    emit("data-gosx-scene3d-webgpu-frame-seq,data-gosx-scene3d-webgpu-frame-at,data-gosx-scene3d-webgpu-water-systems,data-gosx-scene3d-webgpu-water-compute-dispatches,data-gosx-scene3d-webgpu-water-draw-calls,data-gosx-scene3d-webgpu-water-tick-seq:waterSimulationTickSeq,data-gosx-scene3d-webgpu-water-substep-seq:waterSolverSubstepSeq,data-gosx-scene3d-webgpu-water-dropped-ticks,data-gosx-scene3d-webgpu-water-normal-seq:waterNormalDispatchSeq,data-gosx-scene3d-webgpu-water-state-sync-seq:waterSampledStateSyncSeq,data-gosx-scene3d-webgpu-water-at-rest-systems");
    emit("data-gosx-scene3d-webgpu-bundle-state", "direct"); emit("data-gosx-scene3d-webgpu-bundle-reason", "");
    emit("data-gosx-scene3d-webgpu-bundle-encodes,data-gosx-scene3d-webgpu-bundle-replays,data-gosx-scene3d-webgpu-bundle-draws,data-gosx-scene3d-retained-mesh-objects,data-gosx-scene3d-retained-mesh-vertices,data-gosx-scene3d-world-baked-mesh-objects,data-gosx-scene3d-world-baked-mesh-vertices,data-gosx-scene3d-retained-cache-entries,data-gosx-scene3d-retained-cache-hits,data-gosx-scene3d-retained-cache-misses,data-gosx-scene3d-retained-upload-bytes,data-gosx-scene3d-retained-allocations,data-gosx-scene3d-retained-rebuilds,data-gosx-scene3d-retained-retirements,data-gosx-scene3d-retained-live-bytes,data-gosx-scene3d-bundle-build-cpu-ms:bundleBuildCPUms,data-gosx-scene3d-planner-cpu-ms:plannerCPUms,data-gosx-scene3d-planner-full-vertex-hash-scans,data-gosx-scene3d-webgpu-cull-dispatches,data-gosx-scene3d-webgpu-cull-skipped-dispatches,data-gosx-scene3d-webgpu-cull-builtin-systems");
    emit("data-gosx-scene3d-webgpu-post-precision", "none");
    emit("data-gosx-scene3d-webgpu-post-dom-region-bounded-passes:postDOMRegionBoundedPasses,data-gosx-scene3d-webgpu-post-dom-region-bounded-skips:postDOMRegionBoundedSkips,data-gosx-scene3d-webgpu-post-dom-region-bounded-pixels:postDOMRegionBoundedPixels");
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-last-error", telemetryState.webGPULastError || null);
    emit("data-gosx-scene3d-webgpu-point-entries,data-gosx-scene3d-webgpu-point-instances,data-gosx-scene3d-webgpu-point-draw-entries,data-gosx-scene3d-webgpu-point-draw-instances,data-gosx-scene3d-webgpu-point-draw-calls,data-gosx-scene3d-webgpu-point-authored-draw-entries,data-gosx-scene3d-webgpu-point-authored-draw-instances,data-gosx-scene3d-webgpu-point-authored-draw-calls,data-gosx-scene3d-webgpu-point-skipped-empty,data-gosx-scene3d-webgpu-point-skipped-no-positions,data-gosx-scene3d-webgpu-compute-particle-entries,data-gosx-scene3d-webgpu-compute-particle-instances,data-gosx-scene3d-webgpu-compute-particle-draw-entries,data-gosx-scene3d-webgpu-compute-particle-draw-instances,data-gosx-scene3d-webgpu-compute-particle-draw-calls,data-gosx-scene3d-webgpu-compute-particle-authored-draw-entries,data-gosx-scene3d-webgpu-compute-particle-authored-draw-instances,data-gosx-scene3d-webgpu-compute-particle-authored-draw-calls,data-gosx-scene3d-webgpu-compute-particle-authored-candidate-entries,data-gosx-scene3d-webgpu-compute-particle-authored-pending-entries,data-gosx-scene3d-webgpu-compute-particle-authored-failed-entries,data-gosx-scene3d-webgpu-compute-particle-skipped-empty,data-gosx-scene3d-webgpu-compute-particle-skipped-not-ready,data-gosx-scene3d-webgpu-water-cells,data-gosx-scene3d-webgpu-water-vertices,data-gosx-scene3d-webgpu-water-authored-compute-systems,data-gosx-scene3d-webgpu-water-authored-compute-dispatches,data-gosx-scene3d-webgpu-water-authored-compute-fallbacks,data-gosx-scene3d-webgpu-water-selena-compute-systems,data-gosx-scene3d-webgpu-water-selena-compute-dispatches,data-gosx-scene3d-webgpu-water-selena-compute-fallbacks,data-gosx-scene3d-webgpu-water-drop-dispatches,data-gosx-scene3d-webgpu-water-drop-dispatch-total,data-gosx-scene3d-webgpu-water-drop-event:waterLastDropEventID,data-gosx-scene3d-webgpu-water-object-systems,data-gosx-scene3d-webgpu-water-object-dispatches,data-gosx-scene3d-webgpu-water-object-event-dispatches,data-gosx-scene3d-webgpu-water-object-event:waterLastObjectDisplacementEventID,data-gosx-scene3d-webgpu-water-object-spheres,data-gosx-scene3d-webgpu-water-rounded-systems,data-gosx-scene3d-webgpu-water-corner-radius,data-gosx-scene3d-webgpu-water-light-dir-x,data-gosx-scene3d-webgpu-water-light-dir-y,data-gosx-scene3d-webgpu-water-light-dir-z,data-gosx-scene3d-webgpu-water-rest-substeps-skipped,data-gosx-scene3d-webgpu-water-uniform-uploads,data-gosx-scene3d-webgpu-water-uniform-uploads-skipped,data-gosx-scene3d-webgpu-water-caustic-systems,data-gosx-scene3d-webgpu-water-caustic-passes,data-gosx-scene3d-webgpu-water-caustic-texture-pixels,data-gosx-scene3d-webgpu-water-authored-caustic-systems,data-gosx-scene3d-webgpu-water-authored-caustic-passes,data-gosx-scene3d-webgpu-water-authored-caustic-fallbacks");
    emit("data-gosx-scene3d-webgpu-water-authored-caustic-fallback-reason", "");
    emit("data-gosx-scene3d-webgpu-water-authored-caustic-source-bytes,data-gosx-scene3d-webgpu-water-entry-caustic-source-bytes,data-gosx-scene3d-webgpu-water-resolved-caustic-source-bytes,data-gosx-scene3d-webgpu-water-authored-surface-source-bytes,data-gosx-scene3d-webgpu-water-entry-surface-source-bytes,data-gosx-scene3d-webgpu-water-resolved-surface-source-bytes,data-gosx-scene3d-webgpu-water-manifest-shader-systems,data-gosx-scene3d-webgpu-water-manifest-shader-fields,data-gosx-scene3d-webgpu-water-manifest-caustic-source-bytes,data-gosx-scene3d-webgpu-water-manifest-surface-source-bytes,data-gosx-scene3d-webgpu-water-bundle-shader-systems,data-gosx-scene3d-webgpu-water-bundle-caustic-source-bytes,data-gosx-scene3d-webgpu-water-bundle-surface-source-bytes,data-gosx-scene3d-webgpu-water-object-texture-passes,data-gosx-scene3d-webgpu-water-object-texture-targets,data-gosx-scene3d-webgpu-water-object-texture-pixels,data-gosx-scene3d-webgpu-water-object-texture-width,data-gosx-scene3d-webgpu-water-object-texture-height,data-gosx-scene3d-webgpu-water-object-texture-pixel-budget");
    emit("data-gosx-scene3d-webgpu-water-expensive-pass-cadence", 1);
    emit("data-gosx-scene3d-webgpu-water-quality-allocation-pending,data-gosx-scene3d-webgpu-water-quality-allocation-failures,data-gosx-scene3d-webgpu-water-quality-allocation-retry-frame,data-gosx-scene3d-webgpu-water-object-texture-mesh-passes,data-gosx-scene3d-webgpu-water-object-texture-mesh-draw-calls,data-gosx-scene3d-webgpu-water-object-texture-selena-draw-calls,data-gosx-scene3d-webgpu-water-object-texture-fallback-passes,data-gosx-scene3d-webgpu-water-object-texture-candidate-objects,data-gosx-scene3d-webgpu-water-object-texture-selected-objects,data-gosx-scene3d-webgpu-water-object-texture-fallback-missing-objects,data-gosx-scene3d-webgpu-water-object-texture-fallback-missing-resources");
    emit("data-gosx-scene3d-webgpu-water-object-texture-candidate-profile", "");
    emit("data-gosx-scene3d-webgpu-water-object-shadow-passes,data-gosx-scene3d-webgpu-water-object-shadow-texture-pixels,data-gosx-scene3d-webgpu-water-object-shadow-mesh-passes,data-gosx-scene3d-webgpu-water-object-shadow-mesh-draw-calls,data-gosx-scene3d-webgpu-water-authored-object-shadow-passes,data-gosx-scene3d-webgpu-water-authored-object-shadow-fallbacks,data-gosx-scene3d-webgpu-water-authored-object-mesh-shadow-passes,data-gosx-scene3d-webgpu-water-authored-object-mesh-shadow-fallbacks,data-gosx-scene3d-webgpu-water-object-shadow-fallback-passes,data-gosx-scene3d-webgpu-water-object-shadow-fallback-missing-objects,data-gosx-scene3d-webgpu-water-object-shadow-fallback-missing-resources,data-gosx-scene3d-webgpu-water-reflection-systems,data-gosx-scene3d-webgpu-water-refraction-systems,data-gosx-scene3d-webgpu-water-object-optics-systems,data-gosx-scene3d-webgpu-water-pool-passes,data-gosx-scene3d-webgpu-water-pool-draw-calls,data-gosx-scene3d-webgpu-water-pool-draw-vertices,data-gosx-scene3d-webgpu-water-pool-tile-texture-loaded,data-gosx-scene3d-webgpu-water-pool-tile-texture-fallbacks,data-gosx-scene3d-webgpu-water-pool-tile-texture-pending,data-gosx-scene3d-webgpu-water-pool-tile-texture-failed,data-gosx-scene3d-webgpu-water-authored-pool-passes,data-gosx-scene3d-webgpu-water-authored-pool-vertex-passes,data-gosx-scene3d-webgpu-water-authored-pool-fragment-passes,data-gosx-scene3d-webgpu-water-authored-pool-fallbacks,data-gosx-scene3d-webgpu-water-selena-pool-passes,data-gosx-scene3d-webgpu-water-selena-pool-fallbacks,data-gosx-scene3d-webgpu-water-selena-surface-passes,data-gosx-scene3d-webgpu-water-selena-surface-fallbacks,data-gosx-scene3d-webgpu-water-selena-caustic-passes,data-gosx-scene3d-webgpu-water-selena-caustic-fallbacks,data-gosx-scene3d-webgpu-water-selena-object-shadow-passes,data-gosx-scene3d-webgpu-water-selena-object-shadow-fallbacks,data-gosx-scene3d-webgpu-water-selena-object-mesh-shadow-passes,data-gosx-scene3d-webgpu-water-selena-object-mesh-shadow-fallbacks,data-gosx-scene3d-webgpu-water-draw-entries,data-gosx-scene3d-webgpu-water-draw-vertices,data-gosx-scene3d-webgpu-water-surface-mesh-resolution,data-gosx-scene3d-webgpu-water-surface-above-draw-calls,data-gosx-scene3d-webgpu-water-surface-above-draw-vertices,data-gosx-scene3d-webgpu-water-surface-below-draw-calls,data-gosx-scene3d-webgpu-water-surface-below-draw-vertices,data-gosx-scene3d-webgpu-water-authored-surface-systems,data-gosx-scene3d-webgpu-water-authored-surface-draw-calls,data-gosx-scene3d-webgpu-water-authored-surface-vertex-draw-calls,data-gosx-scene3d-webgpu-water-authored-surface-pending-draw-calls,data-gosx-scene3d-webgpu-water-authored-surface-fallbacks");
    emit("data-gosx-scene3d-webgpu-water-authored-surface-fallback-reason", "");
    emit("data-gosx-scene3d-webgpu-water-sky-cube-texture-loaded,data-gosx-scene3d-webgpu-water-sky-cube-texture-fallbacks,data-gosx-scene3d-webgpu-water-sky-cube-texture-pending,data-gosx-scene3d-webgpu-water-sky-cube-texture-failed,data-gosx-scene3d-webgpu-mesh-objects,data-gosx-scene3d-webgpu-mesh-draw-calls,data-gosx-scene3d-webgpu-mesh-view-culled");
    mirrorWebGPUSkinAttributes(telemetryState, published);
    emit("data-gosx-scene3d-webgpu-instanced-meshes,data-gosx-scene3d-webgpu-instanced-instances,data-gosx-scene3d-webgpu-line-entries,data-gosx-scene3d-webgpu-surface-entries,data-gosx-scene3d-webgpu-post-effects,data-gosx-scene3d-webgpu-post-ssao-passes:postSSAOPasses,data-gosx-scene3d-webgpu-post-dof-passes:postDOFPasses,data-gosx-scene3d-webgpu-custom-material-fallbacks,data-gosx-scene3d-webgpu-custom-wgsl-fallbacks:customWGSLFallbacks,data-gosx-scene3d-webgpu-custom-uniform-fallbacks");
    if (published.customMaterialFallbacks > 0) {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-custom-material-fallback-reason", "custom-wgsl-hooks-unsupported");
    } else {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-custom-material-fallback-reason", null);
    }
    // Render-truth surface: backend-neutral attribute names both renderers
    // write, so probes and deploy gates never branch on which backend won.
    // Gated on the diagnostics tier -- when it is off nothing here runs and
    // production pays a single boolean read per diagnostic interval.
    var truthApi = renderTruth();
    if (truthApi.enabled()) {
      truthApi.publish(telemetryState.sink, {
        backend: "webgpu",
        postChain: published.postChain,
        meshSubmitted: published.meshObjects || 0,
        meshDrawn: published.meshDrawCalls || 0,
        meshViewCulled: published.meshViewCulled || 0,
        meshUndrawable: published.meshUndrawable || 0,
        pointsSubmitted: published.pointEntries || 0,
        pointsDrawn: published.pointDrawEntries || 0,
        pointInstancesSubmitted: published.pointInstances || 0,
        pointInstancesDrawn: published.pointDrawInstances || 0,
        uniformTime: telemetryState.draw.selenaState.frame.time,
        adapterInfo: webGPUAdapterInfoSnapshot(),
      });
    }
    // Cull survivor telemetry: written when __gosx_scene3d_cull_telemetry is
    // enabled; removed otherwise so the attribute is absent in production.
    if (telemetryState.draw.lastCullSurvivors !== null) {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-cull-survivors", telemetryState.draw.lastCullSurvivors);
    } else {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-cull-survivors", null);
    }
    mirrorWebGPUAttributes(telemetryState, mount);      } finally { telemetryState.webGPUAttributeFormatting = false; }
  }

  function reportWebGPUFrameError(telemetryState: any, message: any) {
    var text = String(message || "").slice(0, 500);
    if (!text) return;
    // Unlike webGPUErrorReportCount below (capped at 3 lifetime emits so a
    // persistently-erroring session doesn't spam window.__gosx_emit
    // forever), webGPUConsecutiveFrameErrors is UNCAPPED and reset to 0 on
    // the next clean frame (see endWebGPUErrorScope) — it's what the
    // mount-level resilience watchdog polls via diagnostics().frameErrorStreak
    // to decide when to demote (tear down post-FX) and, if that doesn't
    // help, fall back to WebGL.
    telemetryState.webGPUConsecutiveFrameErrors += 1;
    // Any error frame breaks a clean streak, however long — the mount
    // must not restore post-FX on a scene that is still failing.
    telemetryState.webGPUConsecutiveCleanFrames = 0;
    telemetryState.webGPULastError = text;
    var stats = telemetryState.lastWebGPUFrameStats || telemetryState.spareFrameStats;
    stats.lastError = text;
    stats.frameErrorStreak = telemetryState.webGPUConsecutiveFrameErrors;
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-last-error", text);
    mirrorWebGPUFrameAttributes(telemetryState);
    if (telemetryState.webGPUErrorReportCount >= 3) return;
    telemetryState.webGPUErrorReportCount += 1;
    try {
      if (typeof window !== "undefined" && typeof window.__gosx_emit === "function") {
        window.__gosx_emit("error", "scene3d-webgpu", "render-error", {
          error: text,
          pointEntries: stats.pointEntries || 0,
          pointInstances: stats.pointInstances || 0,
          pointDrawEntries: stats.pointDrawEntries || 0,
          pointDrawInstances: stats.pointDrawInstances || 0,
          computeParticleDrawInstances: stats.computeParticleDrawInstances || 0,
        });
      }
    } catch (_err) {}
  }

  function beginWebGPUErrorScope(telemetryState: any, device: any) {
    if (!device || telemetryState.pendingWebGPUErrorScope || typeof device.pushErrorScope !== "function") return false;
    try {
      device.pushErrorScope("validation");
      telemetryState.pendingWebGPUErrorScope = true;
      return true;
    } catch (_err) {
      telemetryState.pendingWebGPUErrorScope = false;
      return false;
    }
  }

  function endWebGPUErrorScope(telemetryState: any, device: any, submitted: boolean = false) {
    if (!device || !telemetryState.pendingWebGPUErrorScope || typeof device.popErrorScope !== "function") return;
    telemetryState.pendingWebGPUErrorScope = false;
    try {
      device.popErrorScope().then(function(error: any) {
        if (error) {
          telemetryState.pipelineGuard.uncaptured({ error: error });
        } else if (submitted) {
          telemetryState.webGPUConsecutiveFrameErrors = 0;
          telemetryState.webGPUConsecutiveCleanFrames += 1;
          telemetryState.webGPULastError = "";
          if (telemetryState.lastWebGPUFrameStats && telemetryState.lastWebGPUFrameStats.lastError) {
            telemetryState.lastWebGPUFrameStats.lastError = undefined;
            telemetryState.lastWebGPUFrameStats.frameErrorStreak = undefined;
            mirrorWebGPUFrameAttributes(telemetryState);
          }
        }
      }).catch(function(error: any) {
        var message = error && error.message ? error.message : String(error);
        if (isWebGPUErrorScopeLifecycleMessage(message)) return;
        reportWebGPUFrameError(telemetryState, message);
      });
    } catch (error) {
      var message = error && error.message ? error.message : String(error);
      if (isWebGPUErrorScopeLifecycleMessage(message)) return;
      reportWebGPUFrameError(telemetryState, message);
    }
  }
  function sceneWebGPUFactoryFailure(canvas: any, reason: any): any {
    var text = String(reason || "unknown");
    try {
      if (typeof window !== "undefined") {
        var rect = canvas?.getBoundingClientRect?.() ?? null;
        window.__gosx_scene3d_webgpu_factory_error = text;
        window.__gosx_scene3d_webgpu_factory_context = {
          reason: text,
          canvasChildren: canvas && canvas.childNodes ? canvas.childNodes.length : -1,
          canvasParent: canvas && canvas.parentNode && canvas.parentNode.tagName ? canvas.parentNode.tagName : "",
          canvasWidth: canvas && Number(canvas.width) || 0,
          canvasHeight: canvas && Number(canvas.height) || 0,
          canvasConnected: !!(canvas && canvas.isConnected),
          canvasRectWidth: rect ? Number(rect.width) || 0 : 0,
          canvasRectHeight: rect ? Number(rect.height) || 0 : 0,
        };
      }
    } catch (_err) {}
    console.warn("[gosx] WebGPU factory unavailable:", text);
    return null;
  }
  function rendererDeviceStillActive(device: any, scopedDevice: any) {
    return !!device && device === scopedDevice;
  }
  function sceneWebGPUWaterDebugMode(canvas: any) {
    var raw = "";
    try {
      if (typeof window !== "undefined" && window.location && window.location.search && typeof URLSearchParams === "function") {
        raw = new URLSearchParams(window.location.search).get("gosx-water-debug") || "";
      }
    } catch (_err) {}
    if (!raw) raw = canvas?.getAttribute?.("data-gosx-scene3d-water-debug") || "";
    return String(raw || "").trim().toLowerCase();
  }
  function startInit() { /* no-op: device already initialized */ }
  // The draws one warm-up batch can change: its own, and the scene's present
  // ones when a listed material moves every draw to the full layouts or a listed
  // effect moves them to the post chain's target.
  function wgpuWarmupSets(s: any, live: any, warmup: any, retargeted: boolean): any[] {
    wgpuWarmTextureMips(s, warmup.listedMaterials || []);
    if ((warmup.instancedMeshes || []).some(webGPUBuiltinCullEligible)) window.__gosx_scene3d_api?.sceneWarmupInstancedCull?.(s.device);
    var listed = warmup.listedMaterials || [], withListed = function(bundle: any) { return Object.assign({}, bundle, { materials: (bundle.materials || []).concat(listed) }); };
    var full = wgpuBundleNeedsFullLayouts({ materials: listed }, s.pipeState);
    var moved = (full && s.pipeState._lp) || retargeted;
    if (!full) return moved ? [Object.assign({}, live, { prepared: null }), warmup] : [warmup];
    var batch = Object.assign(withListed(warmup), { prepared: warmup.prepared });
    return moved ? [Object.assign(withListed(live), { prepared: null }), batch] : [batch];
  }
  // A listed material's textures build their mips with these pipelines.
  function wgpuWarmTextureMips(s: any, materials: any[]) {
    if (!materials.some(function(m: any) { return Object.keys(m).some(function(key) { return /texture|Map$/.test(key) && m[key]; }); })) return;
    for (var format of ["rgba8unorm", "rgba8unorm-srgb"]) wgpuTextureMipResources(s.device, format, s);
  }
  function wgpuPrewarmParticles(s: any, device: any, particles: any[], effects: any[]) {
    if (!Array.isArray(particles) || particles.length === 0) return;
    var api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_api : null;
    var softBlends: string[] = [], maskNeeded = false;
    for (var i = 0; i < particles.length; i++) {
      var p = particles[i] || {}, blend = typeof p.blend === "string" && p.blend ? p.blend.toLowerCase() : "alpha";
      getPointsPipeline(s.pipeState, device, blend, false);
      if (p.soft && softBlends.indexOf(blend) < 0) softBlends.push(blend);
      if (p.compute) api?.sceneWarmupComputeParticleBuiltin?.(device);
      if (p.particleMask) maskNeeded = true;
    }
    if (softBlends.length) s.softParticles?.prepare?.(softBlends);
    if (maskNeeded) s.temporalAA?.prepare?.(effects, true, s.pipeState.activeSampleCount, false, true);
  }
  // Demote post-FX after sustained frame errors, clearing resources until restore.
  function disablePostProcessing(s: any) {
    if (s.postFXForceDisabled) return false;
    s.postFXForceDisabled = true;
    if (s.postProcessor) { try { s.postProcessor.dispose(); s.specularTarget.dispose(); } catch (_err) {} s.postProcessor = null; }
    s.telemetryState.webGPUConsecutiveFrameErrors = 0;
    return true;
  }
  // Restore post-FX once enough consecutive clean frames have completed.
  function enablePostProcessing(s: any) {
    if (!s.postFXForceDisabled || s.pipelineGuard.disabled.has("post")) return false;
    s.postFXForceDisabled = false;
    return true;
  }
  function wgpuInstancedVertsMatch(a: any, b: any): boolean {
    return a.count === b.count && sceneInstancedTypedArrayEqual(a.positions, b.positions) && sceneInstancedTypedArrayEqual(a.normals, b.normals) && sceneInstancedTypedArrayEqual(a.uvs, b.uvs) && sceneInstancedTypedArrayEqual(a.tangents, b.tangents) && sceneInstancedTypedArrayEqual(a.indices, b.indices);
  }
  var WGPU_INSTANCED_BUFFER_SLOTS = ["_gosxWGPUInstancedPositionBuffer", "_gosxWGPUInstancedNormalBuffer", "_gosxWGPUInstancedUVBuffer", "_gosxWGPUInstancedTangentBuffer", "_gosxWGPUInstancedShadowPositionBuffer", "_gosxWGPUInstancedIndexBuffer", "_gosxWGPUInstancedSolidIndexBuffer"];
  function wgpuCollectRetiredInstancedBuffers(target: any, tracked: any, retired: any[]): void {
    if (!target) return;
    for (var i = 0; i < WGPU_INSTANCED_BUFFER_SLOTS.length; i++) {
      var slot = WGPU_INSTANCED_BUFFER_SLOTS[i], buf = target[slot]; if (!buf) continue;
      target[slot] = null; tracked?.delete?.(buf); retired.push(buf);
    }
  }
  function wgpuRetireInstancedBufferGeometry(drawState: any, device: any, prevGeom: any): void {
    if (!prevGeom) return;
    var tracked = drawState && drawState.meshState && drawState.meshState.pointsEntryGPUBuffers;
    var retired: any[] = [];
    wgpuCollectRetiredInstancedBuffers(prevGeom, tracked, retired);
    if (prevGeom._unindexed) wgpuCollectRetiredInstancedBuffers(prevGeom._unindexed, tracked, retired);
    if (retired.length === 0) return;
    var destroyRetired = function() {
      for (var i = 0; i < retired.length; i++) {
        retired[i]?.destroy?.();
      }
    };
    var queue = device && device.queue;
    if (queue && typeof queue.onSubmittedWorkDone === "function") {
      try {
        Promise.resolve(queue.onSubmittedWorkDone()).then(destroyRetired, destroyRetired);
        return;
      } catch (_e) {}
    }
    destroyRetired();
  }
  // Immutable streams key by revision; mutable streams compare private snapshots.
  function wgpuInstancedRetainsContent(v: any): boolean { return v.immutable === true && v.dynamic !== true && Number.isSafeInteger(v.revision) && v.revision >= 0; }
  function wgpuInstancedStreamCopy(a: any): any { return a && typeof a.slice === "function" ? a.slice() : a; }
  function wgpuInstancedSnapshot(v: any): any { return { count: v.count, positions: wgpuInstancedStreamCopy(v.positions), normals: wgpuInstancedStreamCopy(v.normals), uvs: wgpuInstancedStreamCopy(v.uvs), tangents: wgpuInstancedStreamCopy(v.tangents), indices: wgpuInstancedStreamCopy(v.indices) }; }
  function wgpuInstancedRecordMatches(rec: any, v: any, retained: boolean, sameObject: boolean): boolean {
    if (!rec || rec.retired) return false;
    if (!retained) return !!rec.snap && wgpuInstancedVertsMatch(rec.snap, v);
    if (rec.snap) return false;
    if (sameObject) return rec.revision === v.revision && rec.count === v.count && rec.positions === v.positions && rec.normals === v.normals && rec.uvs === v.uvs && rec.tangents === v.tangents && rec.indices === v.indices;
    return wgpuInstancedVertsMatch(rec, v);
  }
  function wgpuResolveInstancedBufferGeometry(drawState: any, device: any, mesh: any, gen: any): any {
    if (!mesh || !mesh.vertices || !mesh.vertices.positions || !(mesh.vertices.count > 0)) return null;
    var v = mesh.vertices, retained = wgpuInstancedRetainsContent(v), epoch = drawState.meshState.instancedCacheOwnerEpoch;
    var cache = drawState.instancedGeometryCache, bufCache = cache._buffers || (cache._buffers = new WeakMap()), cached = bufCache.get(v);
    if (wgpuInstancedRecordMatches(cached, v, retained, true)) { cached.seenEpoch = epoch; return cached.geom; }
    var byId = mesh.id ? (cache._byId || (cache._byId = new Map())) : null, prev = byId ? byId.get(mesh.id) : null;
    if (wgpuInstancedRecordMatches(prev, v, retained, false)) { prev.seenEpoch = epoch; bufCache.set(v, prev); return prev.geom; }
    wgpuRetireInstancedGeometryRecord(drawState, device, cached);
    if (prev !== cached) wgpuRetireInstancedGeometryRecord(drawState, device, prev);
    var snap = retained ? null : wgpuInstancedSnapshot(v);
    var bufGeom = gen("gltf-mesh", { vertices: snap ? Object.assign({}, v, { positions: snap.positions, normals: snap.normals, uvs: snap.uvs, tangents: snap.tangents, indices: snap.indices }) : v });
    if (bufGeom) bufGeom._wgpuGeomRev = retained ? (v.revision || 0) : 0;
    var rec: any = { count: v.count, positions: v.positions, normals: v.normals, uvs: v.uvs, tangents: v.tangents, indices: v.indices, revision: retained ? v.revision : null, snap: snap, seenEpoch: epoch, retired: false, geom: bufGeom };
    bufCache.set(v, rec);
    if (byId) byId.set(mesh.id, rec);
    return bufGeom;
  }
  // A replaced or unseen custom geometry retires its GPU buffers after the submits that
  // recorded it finish (wgpuRetireInstancedBufferGeometry).
  function wgpuRetireInstancedGeometryRecord(drawState: any, device: any, rec: any): void {
    if (!rec || rec.retired === true) return;
    rec.retired = true;
    wgpuRetireInstancedBufferGeometry(drawState, device, rec.geom);
  }
  function wgpuSweepInstancedGeometry(drawState: any, device: any): void {
    var epoch = drawState.meshState.instancedCacheOwnerEpoch, cache = drawState.instancedGeometryCache;
    if (!cache || !cache._byId) return;
    cache._byId.forEach(function(rec: any, id: any) {
      if (rec.retired === true) { cache._byId.delete(id); return; }
      if (epoch - rec.seenEpoch <= 120) return;
      wgpuRetireInstancedGeometryRecord(drawState, device, rec);
      cache._byId.delete(id);
    });
  }
  function wgpuReadOrDefault(arr: any, idx: number, def: number): number {
    if (!arr || idx < 0 || idx >= arr.length) return def;
    var n = Number(arr[idx]); return Number.isFinite(n) ? n : def;
  }
  function unindexInstancedGeometry(geom: any): any {
    if (!geom || !geom.indices || !(geom.indexCount > 0)) return geom;
    if (geom._unindexed) return geom._unindexed;
    var maxVert = geom.positions ? Math.floor(geom.positions.length / 3) : 0;
    if (!(maxVert > 0)) {
      return (geom._unindexed = { positions: new Float32Array(0), normals: new Float32Array(0), uvs: new Float32Array(0), tangents: new Float32Array(0), indices: null, vertexCount: 0, indexCount: 0, bounds: null });
    }
    var indices = geom.indices, count = Math.min(geom.indexCount, indices.length);
    var pos = new Float32Array(count * 3), norm = new Float32Array(count * 3), uv = new Float32Array(count * 2), tan = new Float32Array(count * 4);
    for (var i = 0; i < count; i++) {
      var rawIdx = Number(indices[i]);
      var idx = (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < maxVert) ? rawIdx : 0;
      var p3 = idx * 3, d3 = i * 3, u2 = idx * 2, d2 = i * 2, t4 = idx * 4, d4 = i * 4;
      pos[d3] = wgpuReadOrDefault(geom.positions, p3, 0); pos[d3 + 1] = wgpuReadOrDefault(geom.positions, p3 + 1, 0); pos[d3 + 2] = wgpuReadOrDefault(geom.positions, p3 + 2, 0);
      norm[d3] = wgpuReadOrDefault(geom.normals, p3, 0); norm[d3 + 1] = wgpuReadOrDefault(geom.normals, p3 + 1, i === 0 ? 1 : 0); norm[d3 + 2] = wgpuReadOrDefault(geom.normals, p3 + 2, 0);
      uv[d2] = wgpuReadOrDefault(geom.uvs, u2, 0); uv[d2 + 1] = wgpuReadOrDefault(geom.uvs, u2 + 1, 0);
      tan[d4] = wgpuReadOrDefault(geom.tangents, t4, 1); tan[d4 + 1] = wgpuReadOrDefault(geom.tangents, t4 + 1, 0); tan[d4 + 2] = wgpuReadOrDefault(geom.tangents, t4 + 2, 0); tan[d4 + 3] = wgpuReadOrDefault(geom.tangents, t4 + 3, 1);
    }
    return (geom._unindexed = { positions: pos, normals: norm, uvs: uv, tangents: tan, indices: null, vertexCount: count, indexCount: 0, bounds: geom.bounds || null });
  }
  function wgpuInstancedCullVertexCount(geom: any): number {
    var cg = geom && geom.indices ? unindexInstancedGeometry(geom) : geom;
    return (cg && cg.vertexCount > 0) ? cg.vertexCount : 1;
  }
  function wgpuInstancedOwnedRevision(mesh: any, slot: string, data: any): string | null {
    if (!mesh || !data) return null;
    if (slot === "transforms") return (mesh._instanceStreamRevision > 0 && mesh._instanceStreamBuffer === data) ? ("is:" + mesh._instanceStreamRevision + ":" + data.length) : (Number.isFinite(mesh.transformRevision) && mesh.transformRevision > 0 && mesh.transforms === data) ? ("tr:" + mesh.transformRevision + ":" + data.length) : null;
    if (slot === "colors") return (mesh._instanceStreamRevision > 0 && mesh._instanceStreamColorStorage && mesh._instanceStreamColorStorage.colorView === data) ? ("isc:" + mesh._instanceStreamRevision + ":" + data.length) : (Number.isFinite(mesh.colorRevision) && mesh.colorRevision > 0 && mesh.colors === data) ? ("cr:" + mesh.colorRevision + ":" + data.length) : null;
    return null;
  }
  function wgpuInstancedIndicesValid(indices: any, count: number, vertexCount: number): boolean {
    if (!indices || !(count > 0) || !(vertexCount > 0) || indices.length < count) return false;
    for (var i = 0; i < count; i++) { var idx = indices[i]; if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) return false; }
    return true;
  }
  function wgpuInstancedIndicesValidCached(geom: any): boolean {
    if (!geom || !geom.indices || !(geom.indexCount > 0) || !(geom.vertexCount > 0)) return false;
    var rev = geom._wgpuGeomRev || 0, c = geom._wgpuValidIdx;
    if (c && c.indices === geom.indices && c.count === geom.indexCount && c.vertexCount === geom.vertexCount && c.rev === rev) return c.ok;
    var ok = wgpuInstancedIndicesValid(geom.indices, geom.indexCount, geom.vertexCount);
    geom._wgpuValidIdx = { indices: geom.indices, count: geom.indexCount, vertexCount: geom.vertexCount, rev: rev, ok: ok };
    return ok;
  }
  function wgpuDrawSolidInstances(s: any, device: any, pass: any, mesh: any, geom: any, sys: any, lean: boolean, data: any) {
    const indirect = !!sys, indexed = indirect && sys.indexed && wgpuInstancedIndicesValidCached(geom);
    const vertices = indirect && !indexed && geom.indices ? unindexInstancedGeometry(geom) : geom;
    pass.setPipeline(wgpuRequirePipeline(wgpuSolidInstancePipeline(s.pipeState, device, lean, indirect && !sys.matrixInput)));
    pass.setVertexBuffer(0, ensureInstancedGeometryGPUBuffer(s, device, vertices, "_gosxWGPUInstancedPositionBuffer", vertices.positions));
    pass.setVertexBuffer(1, indirect ? sys.outputBuf : ensureInstancedTransformGPUBuffer(s, device, mesh, data));
    if (!indirect) wgpuDrawInstancedGeometry(s, device, pass, geom, instancedMeshCount(mesh), true);
    else if (!indexed) pass.drawIndirect(sys.drawArgsBuf, 0);
    else { wgpuBindInstanceIndices(s, device, pass, geom, true); pass.drawIndexedIndirect(sys.drawArgsBuf, 0); }
  }
  function wgpuBindCullOutput(s: any, device: any, pass: any, mesh: any, sys: any, count: number) {
    pass.setVertexBuffer(4, sys.outputBuf);
    // Only compact matrices use the direct PBR layout with a separate color buffer.
    if (sys.matrixInput) pass.setVertexBuffer(5, ensureInstancedColorGPUBuffer(s, device, mesh, instancedMeshColorData(s, device, mesh, count)));
  }
  function wgpuBindInstanceIndices(drawState: any, device: any, pass: any, geom: any, solid: boolean) {
    const shared = solid && geom._box;
    const data = shared ? (geom._corners ||= new Uint32Array([0,1,2,0,2,5, 6,7,8,6,8,11, 1,6,11,1,11,2, 7,0,5,7,5,8, 5,2,11,5,11,8, 7,6,1,7,1,0])) : geom.indices;
    const slot = shared ? "_gosxWGPUInstancedSolidIndexBuffer" : "_gosxWGPUInstancedIndexBuffer";
    pass.setIndexBuffer(wgpuCachedTrackedBuffer(drawState.meshState, device, geom, slot, data, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, false), "uint32");
  }
  function wgpuDrawInstancedGeometry(drawState: any, device: any, pass: any, geom: any, instanceCount: number, positionsOnly = false): void {
    if (!geom || !(geom.vertexCount > 0) || !(instanceCount > 0)) return;
    if (geom.indices && geom.indexCount > 0) {
      if (!wgpuInstancedIndicesValidCached(geom)) return;
      wgpuBindInstanceIndices(drawState, device, pass, geom, positionsOnly);
      pass.drawIndexed(geom.indexCount, instanceCount);
      return;
    }
    pass.draw(geom.vertexCount, instanceCount);
  }
function wgpuFrameBGMatchesBase(d: any, gpuRes: any, u: any) { return !!(d && d[0] === gpuRes.frameBindGroupLayout && d[1] === gpuRes.lightGridState?.buffer && d[2] === gpuRes.linearSampler && d[3] === gpuRes.envMapSampler && d[4] === u.transmissionView); }
function wgpuFrameBGMatchesIBL(d: any, i0: any, i1: any, i2: any, e: any, a0: any, a1: any) { return d[5] === i0 && d[6] === i1 && d[7] === i2 && d[8] === e && d[9] === a0 && d[10] === a1; }
function wgpuCullTransformMeta(mesh: any, transforms: any, prev: any, wgsl: any, count: number, fpFn: any) { var ownedTransformRev = wgpuInstancedOwnedRevision(mesh, "transforms", transforms), gen = (prev && prev.generation) || 0; if (ownedTransformRev !== null && prev && prev.uploadedTransforms !== transforms) gen += 1; var fingerprint = ownedTransformRev !== null ? ("rev:" + gen + ":" + ownedTransformRev) : (fpFn && transforms && count > 0 ? fpFn(transforms, count) : null); var changed = fingerprint !== null ? (!prev || prev.uploadedFingerprint !== fingerprint) : (!prev || prev.uploadedTransforms !== transforms); return { prev, ownedTransformRev, gen, fingerprint, forceUpload: !wgsl && ownedTransformRev === null && !!prev && prev.uploadedTransforms === transforms && changed }; }
// With selective bloom on, a layer draws with the fragment that also writes the bloom target.
function wgpuAuthoredFragment(entry: any, isParticle: boolean, selectiveBloom: any): { wgsl: any; specular: boolean } {
  var specular = selectiveBloom ? wgpuAuthoredSource(entry, isParticle ? "renderSpecularFragmentWGSL" : "specularFragmentWGSL") : "";
  if (sceneSpecularBloomEffects.failed.has(specular)) specular = "";
  return { wgsl: specular || wgpuAuthoredSource(entry, isParticle ? "renderFragmentWGSL" : "customFragmentWGSL"), specular: Boolean(specular) };
}
// A specular particle fragment that fails to compile steps aside, so the particles still draw.
function wgpuDropSpecular(source: string, systemID: any, reason: any): void {
  if (sceneSpecularBloomEffects.failed.has(source)) return;
  sceneSpecularBloomEffects.failed.add(source);
  console.warn("[gosx] ComputeParticle specular fragment failed for system '" + systemID + "'; drawing without specular bloom.", reason);
}

// Environment.IBL.SphericalHarmonics lights the scene while neither image
// lighting nor an environment map does. It shares the light probes' words.
function wgpuUploadEnvironmentSH(uniformState: any, gpuRes: any, device: any, env: any, bare: boolean, physical: boolean) {
  const want = bare && env.ibl?.sphericalHarmonics?.length >= 9;
  if (!want && !uniformState._envSH) return;
  uniformState._envSH = want;
  const sh = uniformState._probeSH ||= wgpuRetainFloatUpload(new Float32Array(28));
  const lights = uniformState._lights || [];
  sh.data.set(sceneEnvironmentSH(lights, Math.min(lights.length, uniformState._lightCapacity), physical, want ? env : null));
  wgpuWriteChangedFloats(device, gpuRes.envUniformBuffer, sh, 28, SCENE_WEBGPU_PROBE_SH_OFFSET);
}
