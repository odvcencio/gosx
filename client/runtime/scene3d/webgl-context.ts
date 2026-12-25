  // Creates the WebGL2 context and registers the renderer with the page.
  function sceneWebGLCommandSequence(bundle: any, viewport: any, previousPrepared: any) {
    const prepared = prepareScene(
      bundle || {},
      bundle && bundle.camera || {},
      viewport || {},
      previousPrepared || null
    );
    return scenePreparedCommandSequence(prepared);
  }

  // --- Integration ---

  var scenePBRPostCanvasAntialiasFallback = new WeakSet();
  var scenePBRMultisampleCanvas = new WeakSet();
  // The samples per pixel of the post chain's scene target, where the scene is antialiased.
  var scenePBRPostSamples = new WeakMap<object, number>();
  const scenePBRCanvasFXAAEffects = [{ kind: "fxaa" }];
  // One sample where FXAA stands in for the canvas, or the governor has kept only its cheaper FXAA pass.
  function sceneWebGLPostSamples(gl: any, views: any, fxaaFallback: any, meta: any) {
    return views || fxaaFallback || meta?.postFXSuppressed || meta?.compositeOverWater ? 1 : scenePBRPostSamples.get(gl) || 1;
  }
  function sceneWebGLSpecularUnsupported(gl: any, meta: any) {
    return !gl.getExtension("EXT_color_buffer_float") || meta?.qualityOptions?.selectiveSpecular === false;
  }
  function sceneWebGLShadowSlot(gl: any, slot: any, size: number, cascades: number, staticLayers: number) {
    return slot || createSceneShadowSlot(gl, size, cascades, staticLayers === 1);
  }
  // A quality rung may redraw shadow maps every Nth frame only. A kept map keeps the matrices it was drawn with,
  // so it serves only its own light and floating origin (owner). The mount draws the last frame of a still scene in full.
  function sceneWebGLShadowHeld(slot: any, cadence: number, owner: string) {
    if (slot.owner === owner && ++slot.frames < Math.min(8, Math.floor(cadence || 1))) return true;
    slot.owner = owner;
    slot.frames = 0;
    return false;
  }
  function scenePBRCanvasAntialias(props: any, capability: any, ignorePost = false) {
    const caps = capability || {};
    const requestedSamples = Math.max(0, Math.floor(sceneNumber(props && props.msaaSamples, 0)));
    if (requestedSamples > 1) return true;
    if (requestedSamples === 1) return false;
    const tierDefault = caps.tier === "full" && !caps.lowPower && !caps.reducedData;
    const scene = props && props.scene || {};
    const effects = scene.postEffects || scene.postFX || props && (props.postEffects || props.postFX);
    if (!ignorePost && Array.isArray(effects) && effects.length && !sceneBool(props && props.deferPostFX, sceneBool(props && props.progressivePostFX, false))) return false;
    return sceneBool(props && props.antialias, tierDefault);
  }

  // Adaptive suppression can leave a chain of tone mapping, which draws into the single-sample post target.
  // A canvas that would be antialiased without post effects (its own MSAA, or the private FXAA fallback) then gets FXAA appended.
  // The fallback also draws FXAA alone for an empty chain; a canvas with its own MSAA draws an empty chain directly.
  // `kept` says the chain suppression leaves is not empty. The mount asks through suppressedPostFXAddsFXAA before it
  // suppresses, so it never trades an effect for an FXAA pass that costs more.
  function scenePBRSuppressedFXAA(gl: WebGL2RenderingContext, kept: boolean): boolean {
    return scenePBRPostCanvasAntialiasFallback.has(gl) || (kept && scenePBRMultisampleCanvas.has(gl));
  }

  function scenePBRSuppressedEdgeEffects(gl: WebGL2RenderingContext, frameMeta: any, effects: any[]): any[] {
    if (!effects.length || !frameMeta?.postFXSuppressed || !scenePBRSuppressedFXAA(gl, true)) return effects;
    return effects.some(function(effect) { return effect.kind === "fxaa"; }) ? effects : effects.concat(scenePBRCanvasFXAAEffects);
  }

  function createScenePBRContext(canvas: any, props: any, capability: any, canvasAlpha: any = null, ignorePost = false) {
    if (!canvas || typeof canvas.getContext !== "function") return null;
    const caps = capability || {};
    try {
      const useCanvasAlpha = canvasAlpha == null ? sceneCanvasAlpha(props) : canvasAlpha;
      const antialias = scenePBRCanvasAntialias(props, caps, ignorePost);
      const gl = canvas.getContext("webgl2", {
        alpha: useCanvasAlpha,
        premultipliedAlpha: useCanvasAlpha,
        antialias,
        depth: true,
        powerPreference: caps.lowPower || caps.tier === "constrained" ? "low-power" : "high-performance",
        // Made for the headset's GPU from the start, so entering XR never has to lose the context.
        ...(props?.xr ? { xrCompatible: true } : null),
      });
      if (gl && scenePBRCanvasAntialias(props, caps, true)) {
        (antialias ? scenePBRMultisampleCanvas : scenePBRPostCanvasAntialiasFallback).add(gl);
        scenePBRPostSamples.set(gl, Math.floor(sceneNumber(props && props.msaaSamples, 0)) || 4);
      }
      return gl;
    } catch (_error) {
      return null;
    }
  }

  function scenePBRInitialRequestsCrowd(props: any, state: any) {
    const rawScene = props && props.scene && typeof props.scene === "object" ? props.scene : null;
    const batches = state && Array.isArray(state.instancedGLBMeshes)
      ? state.instancedGLBMeshes
      : (rawScene && Array.isArray(rawScene.instancedGLBMeshes) ? rawScene.instancedGLBMeshes : []);
    return batches.some(function(batch: any) {
      return batch && typeof batch.src === "string" && batch.src.trim() &&
        Array.isArray(batch.instances) && batch.instances.some(function(instance: any) {
          return instance && typeof instance.animation === "string" && instance.animation.trim();
        });
    });
  }

  async function prepareScenePBRInitialRenderer(canvas: any, props: any, capability: any, options: any) {
    const gl = createScenePBRContext(canvas, props, capability);
    if (!gl) return { gl: null as any, prepared: false };
    const opts = options || {};
    const owner = await prepareScenePBRInitialPrograms(gl, Object.assign({}, opts, {
      crowd: scenePBRInitialRequestsCrowd(props, opts.state),
    }));
    return { gl, prepared: Boolean(owner), owner };
  }

  // Try to create a PBR renderer. If PBR shader compilation fails,
  // returns null so the caller can use the legacy renderer.
  function createScenePBRRendererOrFallback(gl: any, canvas: any, options: any) {
    if (!gl || !canvas) {
      return null;
    }
    // Require WebGL2 context for GLSL ES 3.0 features.
    if (typeof WebGL2RenderingContext === "undefined" || !(gl instanceof WebGL2RenderingContext)) {
      return null;
    }
    var renderer = null;
    const initialProgramOwner = scenePBRInitialProgramOwner(gl);
    try {
      renderer = createScenePBRRenderer(gl, canvas);
    } catch (e) {
      scenePBRDisposeInitialOwner(gl, initialProgramOwner);
      console.warn("[gosx] PBR renderer creation failed:", e);
      return null;
    }
    if (!renderer) scenePBRDisposeInitialOwner(gl, initialProgramOwner);
    return renderer;
  }

  if (typeof window !== "undefined") {
    window.__gosx_scene3d_resource_api = Object.assign(window.__gosx_scene3d_resource_api || {}, {
      shadowPassHash: sceneShadowPassHash,
      computeCascadeSplits: sceneShadowComputeCascadeSplits,
      frustumSubCorners: sceneShadowFrustumSubCorners,
      fitLightSpaceOrtho: sceneShadowFitLightSpaceOrtho,
    });
  }

  if (typeof sceneBackendRegistry !== "undefined" && sceneBackendRegistry) {
    sceneBackendRegistry.register("webgl", {
      capabilities: ["webgl", "webgl2", "shaders", "instancing", "shadows"],
      create: function(canvas: any, props: any, capability: any) {
        const caps = capability || {};
        if (typeof createScenePBRRendererOrFallback === "function") {
          const gl = createScenePBRContext(canvas, props, caps);
          if (gl) {
            const pbrRenderer = createScenePBRRendererOrFallback(gl, canvas, {});
            if (pbrRenderer) {
              return pbrRenderer;
            }
          }
        }
        return createSceneWebGLRenderer(canvas, {
          antialias: caps.tier === "full" && !caps.lowPower && !caps.reducedData,
          powerPreference: caps.lowPower || caps.tier === "constrained" ? "low-power" : "high-performance",
        });
      },
    });
  }

  // Open the KTX2 variant-swap gate for a WebGL2 page.
  //
  // Same contract as the WebGPU renderer: 19-scene-gltf.js reads
  // sceneKTX2UploadPathReady(), which tests this global, before it swaps an
  // image URI for a block variant. Assign only when this chunk really runs, so
  // a page with no WebGL2 renderer never claims an upload path it lacks.
  //
  // A WebGPU page loads its own renderer chunk and assigns its own uploader.
  // Whichever chunk lands last wins the global, and both uploaders are correct
  // for the renderer that owns them, because scenePBRTextureRecord and
  // wgpuLoadTexture each call their own function directly. The global is the
  // gate flag, not the dispatch table.
  if (typeof window !== "undefined" && window.__gosx_scene3d_ktx2_texture_loader == null) {
    window.__gosx_scene3d_ktx2_texture_loader = scenePBRUploadKTX2Texture;
  }

  function sceneSelenaAutoUniformValue(name: any, time: any, proximity: any) {
    if (name === "time") return time;
    if (name === "cameraProximity") return proximity;
    return undefined;
  }
  function sceneWebGLSyncFrameMeta(tc: any, t: any, b: any) { tc.time = t; tc.exposure = sceneNumber(b && b.environment && b.environment.exposure, 1); }
  function sceneWebGLInitEngineTextures(tc: any) { if (tc) tc._gosxSelenaEngineTextures = { planarReflection: null, opaqueColor: null, opaqueDepth: null }; }
  function sceneWebGLSyncEngineTextures(tc: any, ref: any, tr: any) { var e = tc && tc._gosxSelenaEngineTextures; if (!e) return; if (ref) Object.assign(e, { planarReflection: ref.planar || null, opaqueColor: ref.color || null, opaqueDepth: ref.depth || null }); var tt = tr && tr.texture && tr.texture(); if (tt) e.opaqueColor = tt; }
  function sceneWebGLDirectAttrKey(n: any) { return n === "position" ? "positions" : n === "normal" ? "normals" : n === "uv" ? "uvs" : n === "tangent" ? "tangents" : ""; }
  function sceneWebGLBindTangents(n: any, b: any, dv: any, run: any) { if (n !== "tangent" || !b.worldMeshTangents || dv) return false; run(); return true; }
  function sceneWebGLSetDefaultSelenaAttr(gl: any, loc: any, n: any) { if (n === "uv") gl.vertexAttrib2f(loc, 0, 0); else if (n === "tangent") gl.vertexAttrib4f(loc, 1, 0, 0, 1); else gl.vertexAttrib3f(loc, 0, 0, n === "normal" ? 1 : 0); }
  function sceneWebGLDrawSelenaTriangles(gl: any, obj: any, mat: any, ref: any, idx: any, cnt: any) { sceneWebGLWithDoubleSided(gl, obj, mat, () => { sceneWebGLBeginReflectedFrontFace(gl, ref); if (idx > 0) gl.drawElements(gl.TRIANGLES, idx, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.TRIANGLES, 0, cnt); sceneWebGLEndReflectedFrontFace(gl, ref); }); }
  // Back faces are culled for each mesh draw unless the mesh, its material or a
  // sprite asks for both. The mirrored reflection pass flips every winding, so it
  // culls nothing.
  var sceneWebGLCullOff = false;
  function sceneWebGLWithDoubleSided(gl: WebGL2RenderingContext, mesh: any, mat: any, run: () => void) { var cull = !(sceneWebGLCullOff || mesh?.doubleSided || mat?.doubleSided || mesh?.kind === "sprite" || mat?.kind === "sprite"); var restore = cull && !gl.isEnabled?.(gl.CULL_FACE); if (cull) gl.enable(gl.CULL_FACE); try { run(); } finally { if (restore) gl.disable(gl.CULL_FACE); } }
  function sceneWebGLDrawPBRMesh(gl: WebGL2RenderingContext, obj: any, mat: any, draw: any) { var ref = draw[0], idx = draw[1], cnt = draw[2]; sceneWebGLWithDoubleSided(gl, obj, mat, () => { sceneWebGLBeginReflectedFrontFace(gl, ref); if (idx > 0) gl.drawElements(gl.TRIANGLES, idx, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.TRIANGLES, 0, cnt); sceneWebGLEndReflectedFrontFace(gl, ref); }); }
  function sceneWebGLInitPostProcessor(gl: WebGL2RenderingContext, hooks: any, create: any) { hooks.resolveUniform._bindPostTextures = (p: any, layout: any, mat: any) => sceneWebGLBindSelenaTextures(gl, { program: p, layout }, mat, hooks.textureCache, hooks.placeholder); return create(gl, hooks.resolveUniform); }
  function sceneWebGLSelenaDecodeHexColor(value: any): number[] | null { var fn: any = sceneWebGLSelenaDecodeHexColor; var cache: Map<string, number[]> = fn._cache || (fn._cache = new Map<string, number[]>());
    if (typeof value !== "string") return null; var key: string = value.trim(); var cached: number[] | undefined = cache.get(key); if (cached) return cached.slice();
    var m: any = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(key);
    if (!m) return null;
    var h: string = m[1], out: number[] = [];
    if (h.length <= 4) { for (var i: number = 0; i < h.length; i++) out.push(parseInt(h.charAt(i) + h.charAt(i), 16) / 255); }
    else { for (var j: number = 0; j < h.length; j += 2) out.push(parseInt(h.substring(j, j + 2), 16) / 255); }
    if (cache.size >= 256) { var oldest: string | undefined = cache.keys().next().value; if (oldest !== undefined) cache.delete(oldest); else cache.clear(); } cache.set(key, out.slice()); return out;
  }
  function sceneWebGLSelenaColorComponents(value: any, size: number): number[] {
    var c: number[] | null = sceneWebGLSelenaDecodeHexColor(value);
    if (!c) return Array(size).fill(0);
    while (c.length < size) c.push(size === 4 ? 1 : 0);
    return c.slice(0, size);
  }
  function sceneWebGLSelenaElementComponents(value: any, size: number): number[] {
    if (typeof value === "string") return sceneWebGLSelenaColorComponents(value, size);
    var nested = Boolean(value && typeof value !== "string" && typeof value.length === "number"), out: number[] = [];
    for (var i: number = 0; i < size; i++) out.push(sceneNumber(nested ? value[i] : (i === 0 ? value : 0), 0));
    return out;
  }
  function sceneWebGLSelenaIntValue(value: any, type: any): number {
    var raw: any = value && typeof value !== "string" && typeof value.length === "number" ? value[0] : value;
    if (String(type || "") === "bool") return raw === true || raw === "true" || (typeof raw === "number" && raw !== 0) ? 1 : 0;
    return Math.trunc(sceneNumber(raw, 0)) | 0;
  }
  function sceneWebGLSelenaUploadIntScalar(gl: any, loc: any, type: any, value: any): void { gl.uniform1i(loc, sceneWebGLSelenaIntValue(value, type)); }
  function sceneWebGLSelenaUploadUintScalar(gl: any, loc: any, value: any): void { gl.uniform1ui(loc, Math.trunc(sceneNumber(value && typeof value !== "string" && typeof value.length === "number" ? value[0] : value, 0)) >>> 0); }
  function sceneWebGLSelenaUploadHexColor(gl: any, loc: any, type: any, value: any): void {
    var size: number = String(type || "") === "vec4" ? 4 : 3, c = sceneWebGLSelenaColorComponents(value, size);
    if (size === 4) gl.uniform4f(loc, c[0], c[1], c[2], c[3]); else gl.uniform3f(loc, c[0], c[1], c[2]);
  }
  function sceneWebGLSelenaUploadUniformArrayImpl(gl: any, loc: any, type: any, value: any, count: number): void {
    var isSeq = (v: any) => Boolean(v && typeof v !== "string" && typeof v.length === "number");
    var t: string = String(type || ""), size: number = sceneSelenaFloatCount(type), seq = isSeq(value);
    if (t === "int" || t === "bool") { var ints = new Int32Array(count); for (var ii = 0; ii < count; ii++) ints[ii] = sceneWebGLSelenaIntValue(seq ? value[ii] : (ii === 0 ? value : 0), t); gl.uniform1iv(loc, ints); return; }
    if (t === "uint") { var uints = new Uint32Array(count); for (var ui = 0; ui < count; ui++) uints[ui] = Math.trunc(sceneNumber(seq ? value[ui] : (ui === 0 ? value : 0), 0)) >>> 0; gl.uniform1uiv(loc, uints); return; }
    var nested: boolean = (t === "vec3" || t === "vec4") && (typeof value === "string" || (seq && count > 0 && (typeof value[0] === "string" || isSeq(value[0]))));
    if (nested) { var packed = new Float32Array(size * count); for (var ni = 0; ni < count; ni++) { var comps = sceneWebGLSelenaElementComponents(typeof value === "string" ? value : value[ni], size); for (var nc = 0; nc < size; nc++) packed[ni * size + nc] = comps[nc]; } if (size === 4) gl.uniform4fv(loc, packed); else gl.uniform3fv(loc, packed); return; }
    var flat: any = seq ? value : [], data: Float32Array;
    if (flat instanceof Float32Array && flat.length >= size * count) data = flat.subarray(0, size * count);
    else { data = new Float32Array(size * count); for (var fi: number = 0; fi < data.length; fi++) data[fi] = sceneNumber(flat[fi], 0); }
    if (size === 4) gl.uniform4fv(loc, data); else if (size === 3) gl.uniform3fv(loc, data); else if (size === 2) gl.uniform2fv(loc, data); else gl.uniform1fv(loc, data);
  }
  function sceneWebGLCachedUniformLocation(gl: any, p: any, n: any) { var l = p._customUniformLocs || (p._customUniformLocs = Object.create(null)); return n in l ? l[n] : (l[n] = gl.getUniformLocation(p.program, n)); }
  function sceneWebGLSyncElioGraphs(gl: any, owner: any, bundle: any, cam: any, tc: any, time: any, disposeOnly: any) { var bag = tc ? (tc._gosxElioExports = Object.create(null)) : null, api = window.__gosx_elio_graph; if (disposeOnly || !api?.syncSceneGraphs) { if (owner) owner._gosxElioLastTime = null; api?.syncSceneGraphs?.(owner, null, "webgl2", null, null, true); return; } var prev = owner && owner._gosxElioLastTime, clock = typeof prev === "number" ? Math.max(0, time - prev) : 0, dt = Math.min(0.25, clock); if (owner) owner._gosxElioLastTime = time; var nodePose = function(id: any) { var reg = window.__gosx_scene3d_node_poses; return reg && reg[id] ? reg[id] : null; }; if (bag) Object.assign(bag, api.syncSceneGraphs(owner, bundle?.computeGraphs, "webgl2", { gl: gl, caps: typeof sceneWaterGLFloatCaps !== "undefined" ? sceneWaterGLFloatCaps : null, textureCache: tc, nodePose: nodePose }, { computeBudgetScale: bundle?.computeBudgetScale, time: time, dt: dt, accumulateDt: clock, cameraX: cam ? Number(cam.x) || 0 : 0, cameraY: cam ? Number(cam.y) || 0 : 0, cameraZ: cam ? Number(cam.z) || 0 : 0, nodePose: nodePose }) || {}, owner?.fft?.exports?.() ? { ocean: owner.fft.exports() } : {}); }
  function sceneWebGLBindElioUrl(gl: any, unit: any, samplerLoc: any, hasLoc: any, url: any, tc: any, ph: any, status = false) { var trimmed = typeof url === "string" ? url.trim() : "", parts = trimmed.startsWith("gosx:elio:") ? trimmed.slice(10).split(":") : trimmed.startsWith("elio:") ? trimmed.slice(5).split(":") : null; if (!parts || parts.length < 2) return false; var exp = tc?._gosxElioExports?.[parts[0]]?.[parts.slice(1).join(":")]; if (hasLoc != null) gl.uniform1i(hasLoc, exp && exp.tex ? 1 : 0); scenePBRBindTexture(gl, unit, (exp && exp.tex) || ph, gl.TEXTURE_2D); if (samplerLoc != null) gl.uniform1i(samplerLoc, unit); return status ? (exp && exp.tex ? 1 : -1) : true; }
  function sceneWebGLBindElioTexture(gl: any, unit: any, loc: any, mat: any, tex: any, tc: any, ph: any) { var n = tex && tex.name, val = typeof sceneSelenaMaterialValue === "function" ? sceneSelenaMaterialValue(mat, n) : (mat?.customUniforms?.[n] ?? mat?.[n]), raw = typeof val === "string" ? val : val && (val.resource || val.ref || val.sceneResource); return sceneWebGLBindElioUrl(gl, unit, loc, null, raw, tc, ph); }
  function sceneWebGLSafeInvalidateVAOBuffer(gl: WebGL2RenderingContext, buffer: WebGLBuffer | null, byteLength?: number): void {
    //
    if (typeof sceneWebGLInvalidateContextVAOBuffer === "function") sceneWebGLInvalidateContextVAOBuffer(gl, buffer, byteLength);
  }
  function sceneWebGLSafeSyncFrameUBO(gl: WebGL2RenderingContext, program: WebGLProgram, view: Float32Array, proj: Float32Array, cam: any, bundle: any, linear: boolean): void {
    //
    if (typeof sceneWebGLSyncFrameUBO === "function") sceneWebGLSyncFrameUBO(gl, program, view, proj, cam, bundle, linear);
  }
  function sceneWebGLSafeSyncLightsUBO(gl: WebGL2RenderingContext, program: WebGLProgram, lights: any, environment: any): void {
    //
    if (typeof sceneWebGLSyncLightsUBO === "function") sceneWebGLSyncLightsUBO(gl, program, lights, environment);
  }
  function sceneWebGLSafeSyncMaterialUBO(gl: WebGL2RenderingContext, program: WebGLProgram, mat: any, matIndex: number, textureCache: any, lobeMapMask: number): void {
    //
    if (typeof sceneWebGLSyncMaterialUBO === "function") sceneWebGLSyncMaterialUBO(gl, program, mat, matIndex, textureCache, lobeMapMask);
  }
  function sceneWebGLSafeBindProgramUBOs(gl: WebGL2RenderingContext, program: WebGLProgram): void {
    //
    if (typeof sceneWebGLBindProgramUBOs === "function") sceneWebGLBindProgramUBOs(gl, program);
  }
  function sceneWebGLSafeBindDirectVAO(gl: WebGL2RenderingContext, program: WebGLProgram, obj: any, attribs: any, directMeshCache: WeakMap<object, any>): boolean {
    //
    return typeof sceneWebGLBindDirectVAO === "function" ? Boolean(sceneWebGLBindDirectVAO(gl, program, obj, attribs, directMeshCache)) : false;
  }
  function sceneWebGLSafeResetVAO(gl: WebGL2RenderingContext): void {
    //
    if (typeof sceneWebGLResetVAO === "function") sceneWebGLResetVAO(gl);
  }
  function sceneWebGLSafeDrawInstancedBatch(gl: WebGL2RenderingContext, indexCount: number, vertexCount: number, instanceCount: number, batch?: any): void {
    //
    if (typeof sceneWebGLDrawInstancedBatch === "function") { sceneWebGLDrawInstancedBatch(gl, indexCount, vertexCount, instanceCount, batch); return; }
    if (indexCount > 0) gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0, instanceCount);
    else gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
  }
  function sceneWebGLSafeDisposeTurbo(gl: WebGL2RenderingContext): void {
    //
    if (typeof sceneWebGLDisposeTurboState === "function") sceneWebGLDisposeTurboState(gl);
  }
  function sceneWebGLInstancedVertsMatch(a: any, b: any): boolean {
    return a.count === b.count && sceneInstancedTypedArrayEqual(a.positions, b.positions) &&
      sceneInstancedTypedArrayEqual(a.normals, b.normals) && sceneInstancedTypedArrayEqual(a.uvs, b.uvs) &&
      sceneInstancedTypedArrayEqual(a.tangents, b.tangents) && sceneInstancedTypedArrayEqual(a.indices, b.indices);
  }
  // Streams are retained by reference only for immutable geometry at one revision (the
  // snapshot contract). Mutable or dynamic streams can change in place, so a record keeps a
  // private copy ("snap") and compares against it before it reuses the derived geometry.
  function sceneWebGLInstancedRetainsContent(v: any): boolean {
    return v.immutable === true && v.dynamic !== true && Number.isSafeInteger(v.revision) && v.revision >= 0;
  }
  function sceneWebGLInstancedStreamCopy(a: any): any {
    return a && typeof a.slice === "function" ? a.slice() : a;
  }
  function sceneWebGLInstancedSnapshot(v: any): any {
    return { count: v.count, positions: sceneWebGLInstancedStreamCopy(v.positions), normals: sceneWebGLInstancedStreamCopy(v.normals), uvs: sceneWebGLInstancedStreamCopy(v.uvs), tangents: sceneWebGLInstancedStreamCopy(v.tangents), indices: sceneWebGLInstancedStreamCopy(v.indices) };
  }
  // sameObject: the record was found by this exact vertices object, so unchanged streams and
  // revision prove unchanged content; otherwise (lookup by mesh id) equal content is enough.
  function sceneWebGLInstancedRecordMatches(rec: any, v: any, retained: boolean, sameObject: boolean): boolean {
    if (!rec || rec.retired) return false;
    if (!retained) return !!rec.snap && sceneWebGLInstancedVertsMatch(rec.snap, v);
    if (rec.snap) return false;
    if (sameObject) return rec.revision === v.revision && rec.count === v.count && rec.positions === v.positions && rec.normals === v.normals && rec.uvs === v.uvs && rec.tangents === v.tangents && rec.indices === v.indices;
    return sceneWebGLInstancedVertsMatch(rec, v);
  }
  // A replaced record's vertex and index buffers are dropped from the GPU with it.
  function sceneWebGLRetireInstancedRecord(rec: any, gl?: WebGL2RenderingContext, cacheOwner?: any, ownedBuffers?: Set<any>): void {
    if (!rec || rec.retired === true) return;
    rec.retired = true;
    const drop = (m: any, k: any) => { const b = k && m?.get?.(k); if (b) { m.delete?.(k); ownedBuffers?.delete?.(b); gl?.deleteBuffer?.(b); } };
    for (const owner of [rec.geom, rec.geom?._unindexed]) {
      if (!owner) continue;
      for (const array of [owner.positions, owner.normals, owner.uvs, owner.tangents]) drop(cacheOwner, array);
      drop(cacheOwner?._elem, owner.indices);
    }
  }
  // sceneShadowGeometryGeneration reads the generation of a custom caster's resolved geometry; it rises each
  // time the mesh's vertices or indices are rebuilt, so the shadow pass hash sees an edit that moves no matrix.
  function sceneShadowGeometryGeneration(shadowState: any): any {
    const resolve = shadowState?.instancedGeometry;
    return resolve ? function(mesh: any) { const geom = mesh?.vertices ? resolve(mesh) : null; return geom?.generation ? geom.generation : 0; } : undefined;
  }
  function sceneWebGLResolveInstancedBufferGeometry(cache: any, mesh: any, gen: any, gl?: WebGL2RenderingContext, cacheOwner?: any, ownedBuffers?: Set<any>): any {
    const v = mesh?.vertices;
    if (!v?.positions || !(v.count > 0)) return null;
    const retained = sceneWebGLInstancedRetainsContent(v), bufCache = cache._buffers || (cache._buffers = new WeakMap()), cached = bufCache.get(v);
    if (sceneWebGLInstancedRecordMatches(cached, v, retained, true)) return cached.geom;
    const byId = mesh.id ? (cache._byId || (cache._byId = new Map())) : null, prev = byId ? byId.get(mesh.id) : null;
    if (sceneWebGLInstancedRecordMatches(prev, v, retained, false)) { bufCache.set(v, prev); return prev.geom; }
    // The geometry changed: retire what it replaces, then build from the current streams.
    sceneWebGLRetireInstancedRecord(cached, gl, cacheOwner, ownedBuffers);
    if (prev !== cached) sceneWebGLRetireInstancedRecord(prev, gl, cacheOwner, ownedBuffers);
    // Mutable streams are built from the private copy: the generated geometry can alias its
    // input arrays, and GPU buffers are cached by array identity, so aliasing the caller's
    // array would keep serving the old upload after the next in-place edit.
    const snap = retained ? null : sceneWebGLInstancedSnapshot(v);
    const geom = gen("gltf-mesh", { vertices: snap ? Object.assign({}, v, snap) : v });
    if (geom && typeof geom === "object") geom._webglGeomRev = retained ? (v.revision || 0) : 0;
    const rec: any = { count: v.count, positions: v.positions, normals: v.normals, uvs: v.uvs, tangents: v.tangents, indices: v.indices, revision: retained ? v.revision : null, snap, retired: false, geom };
    if (geom && typeof geom === "object") geom.generation = cache._generation = (cache._generation | 0) + 1;
    bufCache.set(v, rec);
    if (byId) byId.set(mesh.id, rec);
    return geom;
  }
  function sceneWebGLInstancedIndicesValid(indices: any, count: number, vertexCount: number, geom?: any): boolean {
    if (!indices || !(count > 0) || !(vertexCount > 0) || indices.length < count) return false;
    const rev = geom ? (geom._webglGeomRev || 0) : -1, c = geom && geom._webglValidIdx;
    if (c && c.indices === indices && c.count === count && c.vertexCount === vertexCount && c.rev === rev) return c.ok;
    let ok = true;
    for (let i = 0; i < count; i++) if (!Number.isInteger(indices[i]) || indices[i] < 0 || indices[i] >= vertexCount) { ok = false; break; }
    if (geom) geom._webglValidIdx = { indices, count, vertexCount, rev, ok };
    return ok;
  }
  function sceneWebGLStreamSubData(gl: any, byteOffset: number, data: any, sourceOffset: number, length: number) { if (length <= 0) return; if (gl.bufferSubData.length >= 5) gl.bufferSubData(gl.ARRAY_BUFFER, byteOffset, data, sourceOffset, length); else gl.bufferSubData(gl.ARRAY_BUFFER, byteOffset, sourceOffset === 0 && length === data.length ? data : data.subarray(sourceOffset, sourceOffset + length)); }
  function sceneWebGLUploadStreamImpl(gl: any, stream: any, data: any, activeLength: any, dirtyRanges: any, ownedRev: any, uploadChangedFn: any, sourceOpt?: any): any {
    const sc = sourceOpt?.sourceChange ?? null, sid = sourceOpt?.sourceIdentity ?? data, n = data.length, clamp = (v: number) => Math.max(0, Math.min(n, v)), len = Number.isFinite(activeLength) ? clamp(Math.floor(activeLength)) : n, resized = stream.bytes !== data.byteLength;
    const rev = sc && Number.isFinite(sc.baseRevision) && Number.isFinite(sc.revision) && Array.isArray(sc.ranges), match = rev && !resized && stream.changeSource === sid && stream.changeCapacity === data.byteLength && stream.changeLength === len;
    if (match && !sc.full && stream.changeRevision === sc.revision) return stream.buffer;
    if (match && !sc.full && stream.changeRevision === sc.baseRevision) {
      gl.bindBuffer(gl.ARRAY_BUFFER, stream.buffer);
      for (let i = 0, w = sourceOpt?.stride || 16; i + 1 < sc.ranges.length; i += 2) { const s = clamp(Math.floor(sc.ranges[i]) * w), e = Math.max(s, Math.min(len, Math.floor(sc.ranges[i + 1]) * w)); if (e > s) sceneWebGLStreamSubData(gl, s * data.BYTES_PER_ELEMENT, data, s, e - s); }
      stream.changeRevision = sc.revision; stream.ownedRev = null; stream.snapshot = null; return stream.buffer;
    }
    if (ownedRev && !dirtyRanges && !resized && stream.ownedRev === ownedRev && stream.ownedData === data && stream.ownedLen === len) return stream.buffer;
    gl.bindBuffer(gl.ARRAY_BUFFER, stream.buffer);
    if (resized) { gl.bufferData(gl.ARRAY_BUFFER, dirtyRanges ? data.byteLength : data, gl.DYNAMIC_DRAW); stream.bytes = data.byteLength; stream.snapshot = null; }
    if (dirtyRanges) { stream.ownedRev = stream.snapshot = stream.words = null; for (let i = 0; i < dirtyRanges.length; i += 2) { const s = clamp(dirtyRanges[i]), e = Math.max(s, clamp(dirtyRanges[i + 1])); if (e > s) sceneWebGLStreamSubData(gl, s * data.BYTES_PER_ELEMENT, data, s, e - s); } return stream.buffer; }
    if (rev) { if (!resized) sceneWebGLStreamSubData(gl, 0, data, 0, len); Object.assign(stream, { changeSource: sid, changeCapacity: data.byteLength, changeLength: len, changeRevision: sc.revision, ownedRev: null, ownedData: data, ownedLen: len, snapshot: null }); return stream.buffer; }
    if (ownedRev) { if (!resized) sceneWebGLStreamSubData(gl, 0, data, 0, len); stream.ownedRev = ownedRev; stream.ownedData = data; stream.ownedLen = len; stream.snapshot = null; return stream.buffer; }
    stream.changeSource = null; stream.ownedRev = null;
    if (data.BYTES_PER_ELEMENT === 4) { uploadChangedFn(stream, data, len, resized); return stream.buffer; }
    stream.snapshot = stream.words = null; if (!resized) sceneWebGLStreamSubData(gl, 0, data, 0, len); return stream.buffer;
  }
  function sceneWebGLDrawInstancedMeshGeometry(gl: WebGL2RenderingContext, cacheOwner: WeakMap<object, any>, ownedBuffers: Set<any>, geom: any, vertexCount: number, instanceCount: number, cachedBufferFn: any): void {
    if (!(vertexCount > 0) || !(instanceCount > 0)) return;
    if (Array.isArray(geom?.multiDrawItems) && geom.multiDrawItems.length && typeof sceneWebGLTurboDrawInstancedMesh === "function" && sceneWebGLTurboDrawInstancedMesh(gl, cacheOwner, ownedBuffers, geom, vertexCount, instanceCount, cachedBufferFn)) return;
    const st = typeof sceneWebGLGetTurboState === "function" ? sceneWebGLGetTurboState(gl) : null;
    const resolvedDrawInfo = st?.instancedDrawInfo || null;
    const indexBuffer = geom?.indices && geom.indexCount > 0
      ? cachedBufferFn((cacheOwner as any)._elem || ((cacheOwner as any)._elem = new WeakMap()), geom.indices, () => { const b = gl.createBuffer(); ownedBuffers.add(b); return b; }, (b: any, d: Uint32Array) => { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, d, gl.STATIC_DRAW); })
      : null;
    if (indexBuffer && (vertexCount < geom.vertexCount || (typeof sceneWebGLInstancedIndicesValid === "function" && !sceneWebGLInstancedIndicesValid(geom.indices, geom.indexCount, vertexCount, geom)))) return;
    const attributes = resolvedDrawInfo?.bindings || [];
    const acq = attributes.length && st ? sceneWebGLAcquireVAO(gl, st.vaoCache, attributes, indexBuffer, indexBuffer ? geom.indices.byteLength : undefined, false, resolvedDrawInfo?.program || st.activeProgram) : null;
    if (!acq && indexBuffer) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    if (indexBuffer) gl.drawElementsInstanced(gl.TRIANGLES, geom.indexCount, gl.UNSIGNED_INT, 0, instanceCount);
    else gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
    if (!acq && indexBuffer) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  }
  function sceneWebGLSetCached1i(gl: WebGL2RenderingContext, prog: any, cache: any, name: string, val: number): void { const l = name in cache ? cache[name] : (cache[name] = gl.getUniformLocation(prog, name)); if (l) gl.uniform1i(l, val); }
  function scenePBRDepthMatSort(a: any, b: any): number {
    const da = sceneNumber(a && a.depthCenter, 0), db = sceneNumber(b && b.depthCenter, 0);
    const ba = Math.floor(da * 0.25), bb = Math.floor(db * 0.25);
    if (ba !== bb) return bb - ba;
    const ma = ((a && a.materialIndex) | 0) - ((b && b.materialIndex) | 0);
    return ma !== 0 ? ma : db - da;
  }
  function sceneWebGLRequestedPostAA(postEffects: any, frameMeta: any): any {
    var temporalRequested = false, spatialRequested = false, motionRequested = false;
    for (var postIndex = 0; postIndex < postEffects.length; postIndex++) {
      temporalRequested = temporalRequested || postEffects[postIndex].kind === "taa";
      spatialRequested = spatialRequested || postEffects[postIndex].kind === "fxaa";
      const effect = postEffects[postIndex];
      if (effect.kind === "motionBlur") {
        const fx = window.__gosx_scene3d_depthfx_api;
        motionRequested = !!fx?.motionBlurPlan && !fx.motionBlurPlan(effect, { meta: frameMeta }, 1080).skip;
      }
    }
    return { temporalRequested, spatialRequested, motionRequested };
  }
  // Environment.IBL.SphericalHarmonics lights the scene while neither image
  // lighting nor an environment map does. It shares the light probes' uniform.
  function scenePBRUploadEnvironmentSH(gl: any, uniforms: any, lights: any, environment: any) {
    const want = !uniforms._uboEnv?.hasIBL && !uniforms._uboEnv?.hasEnvMap && environment?.ibl?.sphericalHarmonics?.length >= 9;
    if (uniforms.probeSH == null || (!want && !uniforms._envSH)) return;
    uniforms._envSH = want;
    const physical = String(environment?.lightModel || "").trim().toLowerCase() === "physical";
    const count = Array.isArray(lights) ? Math.min(lights.length, 8) : 0;
    gl.uniform4fv(uniforms.probeSH, sceneEnvironmentSH(lights, count, physical, want ? environment : null));
  }
