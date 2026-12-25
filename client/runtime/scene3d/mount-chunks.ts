  // Loads the on-demand Scene3D chunks: renderers, glTF, animation, compute and the rest.
  // Cached promise for the WebGPU sub-feature chunk. Scene3D now treats
  // WebGPU as the default accelerated backend when the browser exposes it,
  // so the first mount awaits this before choosing its renderer. Failed or
  // unsupported probes still fall through to WebGL/canvas.

  function sceneHasNavigatorWebGPU() {
    return typeof navigator !== "undefined"
      && navigator.gpu
      && typeof navigator.gpu.requestAdapter === "function";
  }

  // Startup marks (performance.mark) read by the startup benchmark. The chunk
  // marks are recorded once per page and backend, at the first request.
  const sceneStartupChunkMarks: Record<string, boolean> = Object.create(null);
  function sceneMarkStartup(name: string, detail?: any) {
    try { performance.mark("scene3d-" + name, detail ? { detail } : undefined); } catch (_e) {}
  }
  function sceneMarkRendererChunk(phase: "requested" | "ready", backend: string) {
    if (sceneStartupChunkMarks[phase + backend]) return;
    sceneStartupChunkMarks[phase + backend] = true;
    sceneMarkStartup("renderer-chunk-" + phase, { backend });
  }

  function ensureWebGPUFeatureLoaded() {
    if (!sceneHasNavigatorWebGPU()) {
      return Promise.resolve(null);
    }
    sceneMarkRendererChunk("requested", "webgpu");
    return sceneWithRendererParts(ensureSceneGatedFeatureLoaded("webgpu", "gosxScene3dWebgpuUrl", "/gosx/bootstrap-feature-scene3d-webgpu.js"), "webgpu")
      .then(function(api: any) { sceneMarkRendererChunk("ready", "webgpu"); return api; });
  }

  // preloadSceneWebGPUBackend starts the WebGPU chunk downloads while the
  // adapter probe runs, so the two overlap. It only fetches: a preload link
  // runs nothing, so a failed probe leaves WebGL free to load and execute
  // without waiting for this download.
  function preloadSceneWebGPUBackend(props: any, capability: any) {
    if (!sceneHasNavigatorWebGPU() || window.__gosx_scene3d_webgpu_api ||
        sceneCapabilityWebGPUPreference(props, capability) !== "prefer" ||
        sceneNeedsWebGLForWebGPUCoverage(props)) return;
    const probe = typeof window.__gosx_scene3d_webgpu_probe === "function" ? window.__gosx_scene3d_webgpu_probe() : null;
    if (probe && (probe.adapter === false || probe.device === false)) return;
    for (const [key, fallback] of [
      ["gosxScene3dWebgpu", "/gosx/bootstrap-feature-scene3d-webgpu.js"],
      ["gosxScene3dPostfxWebgpu", ""],
      ...(sceneNeedsWebGPUPost(props) ? [["gosxScene3dWebgpuPost", ""]] : []),
    ]) {
      const url = resolveSceneSubFeatureURL(key + "Url", fallback);
      if (!url || !document.head) continue;
      sceneMarkRendererChunk("requested", "webgpu");
      // The server's preload hint, or an earlier mount, may have asked already.
      const links: any = typeof document.querySelectorAll === "function" ? document.querySelectorAll('link[rel="preload"]') : [];
      if (Array.from(links as any[]).some((link: any) => link.getAttribute("href") === url)) continue;
      const link: any = document.createElement("link");
      link.setAttribute("rel", "preload");
      link.setAttribute("as", "script");
      // Match the script element's request mode, or the browser fetches twice.
      link.setAttribute("crossorigin", "anonymous");
      link.setAttribute("referrerpolicy", "no-referrer");
      const integrity = resolveSceneSubFeatureURL(key + "Integrity", "");
      if (integrity) link.setAttribute("integrity", integrity);
      if (typeof gosxApplyCurrentScriptNonce === "function") gosxApplyCurrentScriptNonce(link);
      link.setAttribute("href", url);
      document.head.appendChild(link);
    }
  }

  // TAA, depth of field and auto exposure ship per backend in a chunk the page
  // advertises only for scenes that declare them, and so does the open ocean.
  // Both load with the renderer chunk; with no URL they settle at once.
  function sceneWithRendererParts(renderer: Promise<any>, backend: "webgl" | "webgpu") {
    const name = backend === "webgl" ? "Webgl" : "Webgpu";
    const listed = (kind: string, key: string) => ensureSceneGatedFeatureLoaded(kind, key, "", false, true).catch((): any => null);
    return Promise.all([renderer, listed("postfx-" + backend, "gosxScene3dPostfx" + name + "Url"), listed(backend + "-ocean", "gosxScene3d" + name + "OceanUrl"),
      listed("smaa", "gosxScene3dSmaaUrl"), backend === "webgl" ? listed("screen-fx", "gosxScene3dScreenFxUrl") : null]).then((loaded: any[]) => loaded[0]); // SMAA and screen-fx: advertised only when a scene uses one
  }

  // sceneNeedsWebGPUPost mirrors sceneprobe's NeedsWebGPUPost for the mount.
  function sceneNeedsWebGPUPost(props: any): boolean {
    const scene = props.scene || props, env = scene.environment || {};
    return [props, scene].some((s) => s.postEffects?.length > 0 || s.postFX?.length > 0 || s.shaderWarmup?.postEffects?.length > 0)
      || Boolean(env.autoExposure || env.volumetricFog)
      || sceneDetectLazyChunks(props).some((key) => ["taau", "gi", "pathtracer", "hair-sss", "elio-vfx", "wboit", "visbuffer", "sw-raster", "radiance-cascades", "selena-effect", "optics"].includes(key));
  }

  async function ensurePreferredWebGPUBackend(props: any, capability: any) {
    if (sceneCapabilityWebGPUPreference(props, capability) !== "prefer") {
      return false;
    }
    if (sceneNeedsWebGLForWebGPUCoverage(props)) {
      return false;
    }
    try {
      // The mount has already started the download beside the probe
      // (preloadSceneWebGPUBackend). The chunk executes only after the probe
      // passes, so a failed adapter, device or context check falls back
      // without waiting for it.
      if (typeof window.__gosx_scene3d_webgpu_probe_ready === "function"
        && !(await window.__gosx_scene3d_webgpu_probe_ready())) {
        return false;
      }
      // The post chain is fetched beside the renderer so that the first frame
      // does not wait for it in turn; the renderer asks again if this fails.
      // bootstrap.js carries the chain inside the renderer.
      const post = typeof wgpuCreatePostProcessor !== "function" && sceneNeedsWebGPUPost(props) ? sceneEnsureLazyChunkLoaded("webgpu-post").catch((): any => null) : null;
      await ensureWebGPUFeatureLoaded();
      await post;
      if (capability && (props.scene || props).waterSystems?.length) await sceneEnsureLazyChunkLoaded("webgpu-water");
      return sceneWebGPUAvailable();
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D WebGPU backend:", error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }

  // --------------------------------------------------------------------------
  // WebGL sub-feature chunk
  // --------------------------------------------------------------------------
  //
  // Cached promise for the WebGL sub-feature chunk. A WebGPU-capable browser
  // never fetches it, which is the whole point of the split: it used to ride
  // in the base scene3d chunk and cost a Chromium page 160_835 minified bytes
  // it never executed. See 26j-feature-scene3d-webgl-prefix.js.

  function ensureWebGLFeatureLoaded() {
    // The monolith keeps 16-scene-webgl.js inline, and a loaded chunk stays
    // loaded; then only the post-effect chunk can be left to fetch.
    const ready = typeof createScenePBRRendererOrFallback === "function" ? sceneWebGLChunkAPI() || { inline: true } : window.__gosx_scene3d_webgl_api;
    if (!ready && window.__gosx_scene3d_webgl_feature_promise) {
      return window.__gosx_scene3d_webgl_feature_promise;
    }
    const promise = sceneWithRendererParts(ready ? Promise.resolve(ready) : ensureSceneGatedFeatureLoaded("webgl", "gosxScene3dWebglUrl", "/gosx/bootstrap-feature-scene3d-webgl.js"), "webgl");
    if (ready) return promise;
    sceneMarkRendererChunk("requested", "webgl");
    return window.__gosx_scene3d_webgl_feature_promise = promise.then(function(api: any) { sceneMarkRendererChunk("ready", "webgl"); return api; });
  }

  // sceneWebGLBackendRequest builds the same registry request
  // createSceneRendererFromRegistry builds, with one difference: it drops a
  // WebGPU backend the probe could not deliver. That lets backendSelectionOrder
  // rank only the backends this page can really use.
  //
  // There is exactly ONE backend selection policy — backendSelectionOrder in
  // 15c-scene-backend-registry.ts. This function only feeds it. Do not add a
  // second ordering rule here.
  function sceneWebGLBackendRequest(props: any, capability: any) {
    const webglPreference = sceneCapabilityWebGLPreference(props, capability);
    const webgpuPreference = sceneCapabilityWebGPUPreference(props, capability);
    const requireWebGL = sceneRequiresWebGL(props);
    const backendCaps = sceneBackendCapsOf(props);
    const webgpuAvail = sceneMountWebGPUAvailable(capability);
    const verdict = chooseSceneBackend(backendCaps, {
      requireWebGL,
      forceWebGL: sceneForcesWebGL(props),
      preferCanvas: sceneBool(props && props.preferCanvas, false),
      preferWebGPU: webgpuPreference === "prefer",
    }, { webgpu: webgpuAvail, webgl: true });
    const wantsWebGPU = verdict
      ? verdict.backend === "webgpu"
      : (webgpuPreference === "prefer" && !sceneNeedsWebGLForWebGPUCoverage(props));
    const preferWebGPU = wantsWebGPU && webgpuAvail && sceneBackendCapsAllowsKind(backendCaps, "webgpu");
    // Trust the verdict the same way wantsWebGPU does above. Without this, a
    // scene whose backendCaps exclude canvas2d (skinning, water) and whose
    // capability tier marks WebGL "avoid" (low-power/reduced-data) computed
    // allowWebGL=false even when verdict.backend was "webgl" — the ONLY real
    // backend chooseSceneBackend could pick once WebGPU was unavailable. That
    // starved settlePreferredWebGLBackend of a reason to fetch the WebGL
    // chunk, so createSceneRenderer ran with no factory loaded and reported
    // "could not acquire a renderer" even though WebGL was the correct and
    // only viable backend.
    const wantsWebGL = verdict
      ? verdict.backend === "webgl"
      : (webglPreference === "prefer" || webglPreference === "force");
    const allowWebGL = wantsWebGL && sceneBackendCapsAllowsKind(backendCaps, "webgl");
    return {
      props,
      capability,
      webgpu: preferWebGPU,
      webgl: allowWebGL,
      webgl2: allowWebGL,
      canvas2d: !requireWebGL && sceneBackendCapsAllowsKind(backendCaps, "canvas2d"),
      preferWebGPU: preferWebGPU,
      forceWebGL: webglPreference === "force" && sceneBackendCapsAllowsKind(backendCaps, "webgl"),
    };
  }

  // sceneMountWantsWebGLFirst reports whether WebGL is the backend this mount
  // will actually draw with. It reads the head of the shared selection order,
  // so forceWebGL, requireWebGL, preferWebGL and preferCanvas keep exactly the
  // meaning 15c gives them.
  function sceneMountWantsWebGLFirst(props: any, capability: any) {
    const order = backendSelectionOrder(sceneWebGLBackendRequest(props, capability));
    return order.length > 0 && order[0] === "webgl";
  }

  // settlePreferredWebGLBackend is the WebGL sibling of
  // ensurePreferredWebGPUBackend. Await it before createSceneRenderer so a
  // page that draws with WebGL has the chunk, the registry entry and the water
  // runtime in place on the very first render.
  //
  // A WebGPU page does NOT wait here. It reaches WebGL only through a device
  // loss, and deferSceneWebGLFallback below fetches the chunk at that point.
  // A WebGL mount waits here even when the renderer is in place (the monolith,
  // or an earlier mount), for the post-effect chunk its page advertises.
  async function settlePreferredWebGLBackend(props: any, capability: any) {
    if (!sceneMountWantsWebGLFirst(props, capability)) {
      return !!sceneWebGLRendererFactory();
    }
    try {
      return !!(await ensureWebGLFeatureLoaded());
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D WebGL backend:", error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }

  // Warm start for the WebGL chunk. A browser with no navigator.gpu can draw a
  // Scene3D only with WebGL, so the fetch may begin while the base chunk still
  // evaluates instead of waiting for the first mount. First paint then costs
  // the same one round trip it cost before the split. The same holds when the
  // page asked for WebGL through window.__gosx_scene3d_force_webgl.
  //
  // This is a warm start, not a policy decision. settlePreferredWebGLBackend
  // still asks backendSelectionOrder which backend the mount uses, and
  // ensureWebGLFeatureLoaded caches its promise, so the fetch happens once.
  //
  // bootstrap.js keeps 16-scene-webgl.js inline, so the guard below sees the
  // lexical factory and fetches nothing.
  if (typeof createScenePBRRendererOrFallback !== "function"
    && typeof document !== "undefined"
    && document.head
    && (!sceneHasNavigatorWebGPU() || sceneForcesWebGL(null))) {
    try {
      ensureWebGLFeatureLoaded().catch(function() {});
    } catch (_error) {}
  }

  // Cached promise for the GLTF sub-feature chunk. First call starts the
  // fetch; subsequent calls await the same promise. See 26f-feature-
  // scene3d-gltf-prefix.js for the split rationale.

  function ensureGLTFFeatureLoaded() {
    return ensureSceneGatedFeatureLoaded("gltf", "gosxScene3dGltfUrl", "/gosx/bootstrap-feature-scene3d-gltf.js");
  }

  function scenePropsHasKTX2Textures(props: any) {
    const scene = props && props.scene && typeof props.scene === "object" ? props.scene : props;
    if (!scene) return false;
    const isKTX2 = (src: any) => typeof src === "string" && /\.ktx2(?:[?#]|$)/i.test(src.trim());
    if (isKTX2(scene.environment && scene.environment.envMap)) return true;
    for (const list of [scene.objects, scene.models, scene.instancedMeshes, scene.points, scene.sprites, scene.environment?.visBuffer?.materials]) {
      for (const node of Array.isArray(list) ? list : []) {
        if (!node) continue;
        for (const key of ["texture", "normalMap", "roughnessMap", "metalnessMap", "occlusionMap", "ormMap", "heightMap", "emissiveMap", "specularIntensityMap", "specularColorMap", "thicknessMap"]) {
          if (isKTX2(node[key])) return true;
        }
        const descriptors: any[] = Object.values(node.textureDescriptors || {});
        if (descriptors.some(descriptor => descriptor && isKTX2(descriptor.uri))) return true;
        const surfaceTextures = node.shaderLayout?.surfaceTextures;
        if (Array.isArray(surfaceTextures) && surfaceTextures.some(texture => isKTX2(texture?.uri))) return true;
      }
    }
    return false;
  }

  function scenePropsHasIBLProducts(props: any) {
    var scene = props && props.scene && typeof props.scene === "object" ? props.scene : props;
    var environment = scene && scene.environment && typeof scene.environment === "object"
      ? scene.environment
      : null;
    var ibl = environment && environment.ibl && typeof environment.ibl === "object"
      ? environment.ibl
      : null;
    return Boolean(
      ibl &&
      ibl.radiance && typeof ibl.radiance.uri === "string" && ibl.radiance.uri.trim() &&
      ibl.irradiance && typeof ibl.irradiance.uri === "string" && ibl.irradiance.uri.trim() &&
      ibl.brdfLUT && typeof ibl.brdfLUT.uri === "string" && ibl.brdfLUT.uri.trim()
    );
  }

  // IBL products and authored KTX2 textures use the reader that ships with the
  // glTF parser in the glTF sub-feature. Settle it before renderer creation so
  // WebGPU cannot silently construct a frame layout that ignores an authored
  // Environment.IBL descriptor. The parser chunk is cached page-wide.
  async function settleSceneIBLFeature(props: any) {
    if (!scenePropsHasIBLProducts(props) && !scenePropsHasKTX2Textures(props)) return true;
    try {
      await ensureGLTFFeatureLoaded();
      var ready = Boolean(window.__gosx_scene3d_ktx2);
      if (!ready) {
        gosxSceneEmit("warn", "ibl-loader-unavailable", {
          reason: "ktx2-api-not-published",
        });
      }
      return ready;
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D IBL products:", error && (error as Error).message ? (error as Error).message : error);
      gosxSceneEmit("warn", "ibl-loader-unavailable", {
        reason: "ktx2-feature-load-failed",
        error: error && (error as Error).message ? String((error as Error).message) : String(error),
      });
      return false;
    }
  }

  // Cached promise for the animation sub-feature chunk. Consumers that
  // want to drive keyframe or skeletal animations can await this helper
  // and then use window.__gosx_scene3d_animation_api.

  function ensureAnimationFeatureLoaded() {
    return ensureSceneGatedFeatureLoaded("animation", "gosxScene3dAnimationUrl", "/gosx/bootstrap-feature-scene3d-animation.js");
  }

  // Expose the animation lazy-loader for consumers that need to drive
  // keyframe or skeletal clips from outside the main scene mount.
  window.__gosx_ensure_scene3d_animation_loaded = ensureAnimationFeatureLoaded;

  // Cached promise for the compute sub-feature chunk. It carries the GPU
  // particle simulation, the CPU particle fallback, the particle force
  // registry and the GPU instanced-cull system. A scene with one cube and one
  // directional light runs none of them, and used to pay 8_772 gzip bytes for
  // all of them. See 26k-feature-scene3d-compute-prefix.js.

  function ensureComputeFeatureLoaded() {
    const api = sceneComputeAPI();
    return api ? Promise.resolve(api) : ensureSceneGatedFeatureLoaded("compute", "gosxScene3dComputeUrl", "");
  }

  // bootstrap.js keeps 16b-scene-compute.js inline, so there the API object
  // already carries the factory and no fetch is needed.
  function sceneComputeAPI(): any {
    const inline = window.__gosx_scene3d_api;
    return window.__gosx_scene3d_compute_api || (typeof inline?.createSceneParticleSystem === "function" ? inline : null);
  }

  // Expose the compute lazy-loader so a runtime program that adds particles
  // after mount can await the chunk instead of dropping the first frames.
  window.__gosx_ensure_scene3d_compute_loaded = ensureComputeFeatureLoaded;

  // sceneNeedsComputeFeature reports whether a scene state reaches the compute
  // chunk. Two paths do:
  //
  //   1. A compute particle system. Both renderers call
  //      createSceneParticleSystem for each entry.
  //   2. An instanced mesh. The WebGPU renderer runs the GPU frustum cull for
  //      instanced meshes, and that lives in the same file.
  //
  // Be permissive on purpose. A chunk that is needed and not fetched is a
  // dropped particle system; a chunk fetched and unused costs one request the
  // page would otherwise not make.
  function sceneNeedsComputeFeature(state: any) {
    if (!state) return false;
    if (Array.isArray(state.computeParticles) && state.computeParticles.length > 0) {
      return true;
    }
    return Array.isArray(state.instancedMeshes) && state.instancedMeshes.length > 0;
  }

  // A scene command can add a wave spectrum after mount. Ask for the FFT chunk once; until it lands the renderer keeps
  // drawing Gerstner waves, and a failed fetch is not retried on every schedule.
  var sceneOceanFFTLoad: any = null, sceneTerrainLoad: any = null, sceneTerrainTilesLoad: any = null; function sceneTerrainFeature(state: any) { /* terrain, wind and scatter bands (terrain.ts); one load per page, so a failed fetch is reported once and not retried on every schedule */ return (state?.environment?.terrain || state?.environment?.wind || ["instancedMeshes", "points", "computeParticles", "labels", "sprites", "html", "lights"].some((field: any): any => Array.from<any>(state?.[field]?.values?.() || []).some((record: any): any => record?.lodGroup))) && !window.__gosx_scene3d_terrain_api ? (sceneTerrainLoad = sceneTerrainLoad || ensureSceneGatedFeatureLoaded("terrain", "gosxScene3dTerrainUrl", "", true).catch((): any => null)) : null; } function sceneTerrainTilesFeature(state: any) { return Array.isArray(state?.environment?.terrain?.tiles) && state.environment.terrain.tiles.length > 0 && !window.__gosx_scene3d_terrain_tiles_api ? (sceneTerrainTilesLoad = sceneTerrainTilesLoad || ensureSceneGatedFeatureLoaded("terrain-tiles", "gosxScene3dTerrainTilesUrl", "", true).catch((): any => null)) : null; }
  // Shadows beyond the renderers' own maps, and fog shafts. A sun or a spot over
  // plain meshes needs none of it; a point light, a shadow atlas, terrain and
  // materials that move their vertices do. One load per page, as for terrain.
  var sceneShadowsLoad: any = null;
  function sceneShadowsFeature(state: any, materials?: any[]) {
    if (window.__gosx_scene3d_shadows_api || !state) return null;
    const effects = state._adaptiveSourcePostEffects || state.postEffects, list = (table: any): any[] => Array.from(table?.values?.() || []);
    if (!state.shadowAtlas && !state.environment?.volumetricFog && !effects?.some((effect: any) => /volumetric/i.test(effect?.kind))) {
      const casting = list(state.lights).filter((light: any) => light?.castShadow);
      if (!casting.length || !(state.environment?.terrain || casting.some((light: any) => light.kind === "point") ||
        (materials || [state.objects, state.instancedMeshes, state.models, state.materials].flatMap(list)).some(sceneMovesVertices))) return null;
    }
    return sceneShadowsLoad = sceneShadowsLoad || ensureSceneGatedFeatureLoaded("shadows", "gosxScene3dShadowsUrl", "/gosx/bootstrap-feature-scene3d-shadows.js", true).catch((): any => null);
  }

  // A Selena shader or a custom vertex hook can move vertices.
  function sceneMovesVertices(record: any): boolean {
    return Boolean(record && (record.shaderLayout || String(record.customVertex || "").trim() || sceneMovesVertices(record.materialOverride)));
  }

  function requestSceneOceanFFTIfNeeded(state: any) {
    if (window.__gosx_scene3d_ocean_fft_api || (!state?.environment?.ocean?.spectrum && !state?.computeGraphs?.length)) return null;
    return sceneOceanFFTLoad = sceneOceanFFTLoad || ensureSceneGatedFeatureLoaded("ocean-fft", "gosxScene3dOceanFftUrl", "").catch((): any => null);
  }

  // The GPU-driven host draws for both settings. One load per page: a failure is
  // reported once, and the renderer keeps drawing the ordinary way.
  var sceneGPUDrivenHostLoad: any = null;
  function sceneGPUDrivenHostFeature(state: any) {
    if (!(state?.gpuDriven || state?.environment?.gpuDriven?.enabled) || window.__gosx_scene3d_api?.createSceneGPUDrivenHost) return null;
    return sceneGPUDrivenHostLoad = sceneGPUDrivenHostLoad || ensureSceneGatedFeatureLoaded("gpu-driven-host", "gosxScene3dGpuDrivenHostUrl", "/gosx/bootstrap-feature-scene3d-gpu-driven-host.js", true).catch((): any => null);
  }

  // An authored shader on an instanced mesh is rewritten to read the instances
  // (instanced-shaders.ts). One load per page: a failure is reported once, and
  // the renderers then draw the standard shader.
  var sceneInstancedShadersLoad: any = null;
  function sceneInstancedShadersFeature(state: any, materials?: any[], props?: any) {
    if (window.__gosx_scene3d_instanced_shaders_api) return null;
    const authored = (m: any): boolean => Boolean(m && (m.shaderLayout || m.customVertex || m.customFragment || Object.keys(m.customUniforms || {}).length || authored(m.materialOverride)));
    // A warm-up compiles the shader before a mesh that uses it arrives.
    const warm = props && sceneShaderWarmupSpec(props)?.materials?.filter?.((m: any) => m?.instances > 0).map((m: any) => m.material);
    if (![warm].concat(state?.instancedMeshes?.length ? [state.instancedMeshes, state.materials, materials] : []).some((list: any) => Array.from<any>(list?.values?.() || []).some(authored))) return null;
    return sceneInstancedShadersLoad = sceneInstancedShadersLoad || ensureSceneGatedFeatureLoaded("instanced-shaders", "gosxScene3dInstancedShadersUrl", "/gosx/bootstrap-feature-scene3d-instanced-shaders.js", true)
      .catch((): any => window.__gosx_scene3d_instanced_shaders_api = { failed: true });
  }

  // requestSceneComputeFeatureIfNeeded starts the fetch without awaiting it.
  // A runtime program or a scene command can add a particle system after the
  // mount settled, and the renderer bridges return null until the chunk lands.
  // The scene then draws its particles one or two frames later instead of
  // throwing. The same goes for terrain, a wave spectrum, a light's shadow and
  // GPU-driven batches. A still scene draws no such later frame by itself, so
  // it is asked for one when a file lands; asked remembers which were.
  function requestSceneComputeFeatureIfNeeded(state: any, redraw?: (reason: string) => void, materials?: any[], asked: any = state) {
    const redrawAfter = (load: any, reason: string) => {
      const waits = load && redraw && (asked._gosxFileWaits ||= {});
      if (!waits || waits[reason]) return;
      waits[reason] = true;
      load.then(() => redraw!(reason));
    };
    redrawAfter(sceneTerrainFeature(state), "terrain-ready"); redrawAfter(sceneTerrainTilesFeature(state), "terrain-tiles-ready");
    redrawAfter(requestSceneOceanFFTIfNeeded(state), "ocean-fft-ready");
    redrawAfter(sceneShadowsFeature(state, materials), "shadows-ready");
    redrawAfter(sceneGPUDrivenHostFeature(state), "gpu-driven-host-ready");
    redrawAfter(sceneInstancedShadersFeature(state, materials), "instanced-shaders-ready");
    if (!sceneNeedsComputeFeature(state) || sceneComputeAPI()) return;
    redrawAfter(ensureComputeFeatureLoaded().catch((): any => null), "compute-ready");
  }

  // Props.shaderWarmup can list a compute particle variant the live scene does not draw yet; the
  // renderer builds it from this chunk at boot (wgpuPrewarmParticles), so it counts as a need.
  function warmupNeedsComputeFeature(props: Parameters<typeof sceneShaderWarmupSpec>[0]) {
    const spec = sceneShaderWarmupSpec(props);
    const particles = spec?.particles;
    // 256: SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES, from where the cull kernel runs.
    return (Array.isArray(particles) && particles.some((p) => Boolean(p && p.compute))) || Boolean(spec?.materials?.some?.((m: any) => m && m.instances >= 256));
  }

  // settleSceneComputeFeature awaits the compute chunk before the first
  // render when the scene needs it. Await it next to settlePreferredWebGLBackend
  // so the first frame draws the particles instead of skipping them.
  async function settleSceneComputeFeature(state: any, props: Parameters<typeof warmupNeedsComputeFeature>[0]) { const host = sceneGPUDrivenHostFeature(state), shaders = sceneInstancedShadersFeature(state, undefined, props); await sceneTerrainFeature(state); await sceneShadowsFeature(state); await host; await shaders;
    if (!sceneNeedsComputeFeature(state) && !warmupNeedsComputeFeature(props)) {
      return false;
    }
    try {
      return !!(await ensureComputeFeatureLoaded());
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D compute systems:",
        error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }

  // Cached promise for the decompress sub-feature chunk. It carries the
  // quantized-array decoder, the progressive and level-of-detail ladders, and
  // the procedural point generators. See
  // 26l-feature-scene3d-decompress-prefix.js.

  // sceneDecompressAPIFunction resolves one decompress entry point. The
  // monolith keeps 11a and 11b inline, so the lookup finds the function on the
  // API object either way: 10-runtime-scene-core.js publishes the inline copy
  // there, and the chunk suffix publishes the fetched copy to the same place.
  function sceneDecompressAPIFunction(name: any) {
    var api = typeof window !== "undefined" ? window.__gosx_scene3d_api : null;
    return api && typeof api[name] === "function" ? api[name] : null;
  }

  function ensureDecompressFeatureLoaded() {
    return ensureSceneGatedFeatureLoaded("decompress", "gosxScene3dDecompressUrl", "");
  }

  window.__gosx_ensure_scene3d_decompress_loaded = ensureDecompressFeatureLoaded;

  // Share the URL, CSP, caching and retry path for content-gated authorities.
  // No fallback URL: pages that do not advertise a feature cannot fetch it.



  // sceneEntryNeedsDecompress reports whether one points, instanced-mesh or
  // animation-channel record carries something only the decompress chunk can
  // read. The field names match the writers in 11a-scene-decompress.ts.
  function sceneEntryNeedsDecompress(entry: any) {
    if (!entry || typeof entry !== "object") return false;
    return Boolean(entry.generator
      || entry.compressedPositions
      || entry.compressedSizes
      || entry.compressedTransforms
      || entry.compressedTimes
      || entry.compressedValues
      || entry.previewPositions
      || entry.previewSizes
      || entry.previewTransforms
      || entry.previewTimes
      || entry.previewValues);
  }

  function sceneListNeedsDecompress(list: any) {
    if (!Array.isArray(list)) return false;
    for (var i = 0; i < list.length; i += 1) {
      if (sceneEntryNeedsDecompress(list[i])) return true;
    }
    return false;
  }

  // sceneNeedsDecompressFeature inspects the RAW props, not the scene state,
  // because createSceneState calls sceneDecompressProps before it builds the
  // state. A compression policy alone is enough: progressive and
  // level-of-detail mode both drive the chunk on every frame.
  function sceneNeedsDecompressFeature(props: any) {
    if (!props || typeof props !== "object") return false;
    if (props.compression) return true;
    var scene = props.scene && typeof props.scene === "object" ? props.scene : null;
    var points = (scene && scene.points) || props.points;
    if (sceneListNeedsDecompress(points)) return true;
    var meshes = (scene && scene.instancedMeshes) || props.instancedMeshes;
    if (sceneListNeedsDecompress(meshes)) return true;
    var animations = (scene && scene.animations) || props.animations;
    if (!Array.isArray(animations)) return false;
    for (var i = 0; i < animations.length; i += 1) {
      var clip = animations[i];
      if (clip && sceneListNeedsDecompress(clip.channels)) return true;
    }
    return false;
  }

  // settleSceneDecompressFeature awaits the decompress chunk BEFORE
  // createSceneState runs. createSceneState calls sceneDecompressProps as its
  // first statement, so a late chunk would leave every compressed array
  // undecoded and the scene would draw nothing.
  async function settleSceneDecompressFeature(props: any) {
    if (!sceneNeedsDecompressFeature(props)) {
      return false;
    }
    try {
      return !!(await ensureDecompressFeatureLoaded());
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D compressed data:",
        error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }
