  // gltf.ts — Scene3D glTF/GLB loader — parses glTF 2.0 binary and JSON formats into
  // the scene model asset structure consumed by 20-scene-mount.js.
  // The gltf-*.ts files before it in the bundle hold its parts.
  // ---------------------------------------------------------------------------
  // Main entry point
  // ---------------------------------------------------------------------------

  function sceneGLTFAssetFormat(url: any) {
    var raw = typeof url === "string" ? url.trim() : "";
    if (!raw) {
      return "";
    }
    var pathname = raw;
    try {
      pathname = new URL(raw, window.location.href).pathname;
    } catch (_error) {
      pathname = raw.split(/[?#]/, 1)[0];
    }
    var normalized = pathname.toLowerCase();
    if (normalized.endsWith(".glb")) {
      return "glb";
    }
    if (normalized.endsWith(".gltf")) {
      return "gltf";
    }
    return "";
  }

  async function gltfAwaitVariant(ready: Promise<any>, signal: any) {
    if (!signal) return ready;
    gltfThrowIfAborted(signal);
    let cancel: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(gltfAbortError());
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([ready, aborted]);
    } finally {
      signal.removeEventListener("abort", cancel!);
    }
  }

  async function sceneLoadGLTFModel(url: any, variantContext: any, retainMorphs?: boolean, options?: any) {
    const loadSignal = options?.signal, loadScope = options?.scope;
    var isGLB = sceneGLTFAssetFormat(url) === "glb";
    var assetURL = gltfAbsoluteURL(url);
    // Start backend settlement alongside network I/O. A mounted caller passes
    // its deferred renderer scope; direct/preload callers pass nothing and stay
    // deliberately neutral.
    var variantContextPromise = variantContext == null
      ? Promise.resolve(null)
      : Promise.resolve(variantContext).then(gltfTextureVariantContext, function(): any { return null; });

    const workerAPI = typeof window !== "undefined" && (window as any).__gosx_scene3d_gltf_worker;
    async function loadDocument(src: string, base: string, kind: string, inline = false): Promise<any> {
      const response = await gltfFetchModelResource(src, kind, loadSignal);
      const opts = { retainMorphs, overlay: kind === "GLB", extractStatic: true, signal: loadSignal, scope: loadScope, inline };
      let parsed;
      try {
        if (kind === "glTF") {
          parsed = { json: await response.json(), binaryBuffer: null };
        } else {
          const buffer = await response.arrayBuffer();
          gltfThrowIfAborted(loadSignal);
          parsed = workerAPI?.decodeGLB
            ? await workerAPI.decodeGLB(buffer, { ...opts, deferExternal: !!workerAPI.decodeDocument })
            : sceneParseGLB(buffer);
        }
        // Defer early buffer errors until settlement without delaying successful decodes.
        const buffers = await gltfFetchExternalBuffers(parsed.json, base, parsed.binaryBuffer, loadSignal)
          .catch(async error => {
            await gltfAwaitVariant(variantContextPromise, loadSignal);
            throw error;
          });
        gltfThrowIfAborted(loadSignal);
        if (workerAPI?.decodeDocument && (kind === "glTF" || parsed.json.buffers?.some((b: any) => b.uri))) {
          parsed = await workerAPI.decodeDocument(parsed.json, buffers, opts);
        } else parsed.binaryBuffer = buffers;
      } catch (error: any) {
        gltfThrowIfAborted(loadSignal);
        // Recover all transferred sources, including the BIN of a mixed GLB.
        if (!inline && error?.transport && error.transferred && error.detached) return loadDocument(src, base, kind, true);
        throw error;
      }
      gltfThrowIfAborted(loadSignal);
      gltfSeedStaticGeometry(parsed);
      if (typeof gltfPrepareCodecs === "function") {
        const codecs = options?.codecs ?? (globalThis as any).__gosx_scene3d_gltf_codecs;
        await gltfPrepareCodecs(parsed, base, codecs, loadSignal);
      }
      return parsed;
    }

    const parsed = await loadDocument(url, assetURL, isGLB ? "GLB" : "glTF");
    const baseSrc = isGLB && gltfPointOverlayBaseSrc(parsed.json);
    const baseURL = baseSrc ? new URL(baseSrc, assetURL).toString() : assetURL;
    const baseParsed = baseSrc ? await loadDocument(baseURL, baseURL, "GLB base") : parsed;
    const variant = await gltfAwaitVariant(variantContextPromise, loadSignal);
    gltfThrowIfAborted(loadSignal);
    gltfResolveExternalImageURIs(baseParsed.json, baseURL, variant);
    const baseBuffers = baseParsed.binaryBuffer, parsedBuffers = parsed.binaryBuffer;
    if (baseSrc) {
      var baseScene = gltfExtractScene(baseParsed.json, baseBuffers, retainMorphs);
      gltfApplyPointOverlay(baseScene, gltfCollectPointOverlay(parsed.json, parsedBuffers, retainMorphs));
      // A layer that exists only in this rotation — a phenomenon absent from
      // the reference geometry — ships as a full mesh in the overlay. Those
      // extract standalone here; append the ones the base does not already
      // carry so presence drift adds content instead of dropping it.
      // Attribute-only overlay meshes have no POSITION and never extract.
      var overlayScene = gltfExtractScene(parsed.json, parsedBuffers, retainMorphs);
      const ids = new Set(baseScene.points.map((point: any) => point.id));
      for (const point of overlayScene.points) if (!ids.has(point.id)) baseScene.points.push(point);
      return baseScene;
    }
    return gltfExtractScene(parsed.json, parsedBuffers, retainMorphs);
  }

  // ---------------------------------------------------------------------------
  // Convert extracted glTF scene to the model asset format expected by
  // parseSceneModelAsset / hydrateSceneStateModels in 20-scene-mount.js
  // ---------------------------------------------------------------------------

  function gltfSceneToModelAsset(scene: any, src: any) {
    // Collection names share their model-asset spellings, so one sweep copies
    // every present list and substitutes an empty one where absent.
    var collections = [
      "objects", "instancedMeshes", "points", "labels", "sprites", "lights",
      "materials", "animations", "skins", "nodes",
    ];
    var asset = { src: src || "" };
    for (var i = 0; i < collections.length; i++) {
      (asset as any)[collections[i]] = scene[collections[i]] || [];
    }
    return asset;
  }

  // Publish the GLTF API onto window so ensureGLTFFeatureLoaded() in
  // 20-scene-mount.js finds it without trying to lazy-load the split
  // sub-feature chunk. Required for the legacy monolithic bootstrap.js
  // bundle that inlines 19-scene-gltf.js — without this publish, the
  // lazy-loader races to fetch bootstrap-feature-scene3d-gltf.js (which
  // in test environments and in pages that serve only bootstrap.js
  // doesn't exist), and every declarative model load times out. The
  // split bootstrap-feature-scene3d-gltf.js bundle also has its own
  // publish in 26f-feature-scene3d-gltf-suffix.js; both writing the
  // same value to the same global is a harmless double-set.
  if (typeof window !== "undefined") {
    window.__gosx_scene3d_gltf_api = {
      sceneLoadGLTFModel: sceneLoadGLTFModel,
      gltfSceneToModelAsset: gltfSceneToModelAsset,
      applyMorphPose: gltfApplyAnimatedMorphPose,
      mergeGear: gltfMergeGear,
      applyNodeAnimPose: gltfApplyNodeAnimPose,
    };
    window.__gosx_scene3d_gltf_loaded = true;
  }
