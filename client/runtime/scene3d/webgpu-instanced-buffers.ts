  // Buffers and draws of instanced geometry for WebGPU.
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
