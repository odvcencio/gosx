  // Publishes model loading status and runs progressive model loading.
  function sceneModelHydrationIsCurrent(meta: any) {
    const state = meta && meta.state;
    return !state || Number(state._modelHydrationGeneration) === Number(meta.generation) &&
      (!state._modelOwner || state._modelOwner());
  }

  function invalidateSceneModelHydration(state: any) {
    if (!state) return 0;
    const generation = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0))) + 1;
    state._modelHydrationGeneration = generation;
    sceneReleaseCrowdWaiters(state, false);
    return generation;
  }

  // The renderer keeps the pose palette of a crowd, and a cached or small file
  // can be ready before the renderer is. Such a model waits, because without a
  // palette its instances become separate figures without their own colours.
  // Later models need not wait once the renderer exists (done).
  function sceneReleaseCrowdWaiters(state: any, done: boolean) {
    const waiting = state._crowdWaiters;
    if (!waiting) return;
    state._crowdWaiters = done ? null : [];
    for (const go of waiting) go();
  }

  function publishSceneModelAssetStatus(mount: any, status: any, asset: any, cached: any, error: any, meta?: any) {
    if (!mount) return;
    const context = meta && typeof meta === "object" ? meta : {};
    const variantScope = context.variantScope;
    const variantContext = variantScope && variantScope.context
      ? normalizeSceneModelTextureVariantContext(variantScope.context, "")
      : normalizeSceneModelTextureVariantContext(null, "");
    const detail = {
      status: String(status || ""),
      asset: String(asset || ""),
      cached: Boolean(cached),
      error: error ? String(error) : "",
      generation: Math.max(0, Math.floor(sceneNumber(context.generation, 0))),
      modelID: String(context.modelID || ""),
      modelIndex: Math.max(0, Math.floor(sceneNumber(context.modelIndex, 0))),
      stage: String(context.stage || "load"),
      stale: Boolean(context.stale),
      committed: Boolean(context.committed),
      variantScope: variantScope && variantScope.key ? String(variantScope.key) : "",
      variantBackend: variantContext.backend,
      variantUploadReady: variantContext.uploadReady,
      variantTokenCount: variantContext.tokens.length,
    };
    setAttrValue(mount, "data-gosx-scene3d-model-status", detail.status);
    setAttrValue(mount, "data-gosx-scene3d-model-asset", detail.asset);
    setAttrValue(mount, "data-gosx-scene3d-model-cache", detail.cached ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-model-error", detail.error);
    setAttrValue(mount, "data-gosx-scene3d-model-generation", String(detail.generation));
    setAttrValue(mount, "data-gosx-scene3d-model-id", detail.modelID);
    setAttrValue(mount, "data-gosx-scene3d-model-stage", detail.stage);
    setAttrValue(mount, "data-gosx-scene3d-model-variant-scope", detail.variantScope);
    setAttrValue(mount, "data-gosx-scene3d-model-variant-backend", detail.variantBackend);
    setAttrValue(mount, "data-gosx-scene3d-model-variant-upload-ready", detail.variantUploadReady ? "true" : "false");
    if (typeof CustomEvent === "function" && typeof mount.dispatchEvent === "function") {
      mount.dispatchEvent(new CustomEvent("gosx:scene3d:model-status", { detail, bubbles: true }));
    }
  }

  function publishSceneModelHydrationStatus(mount: any, status: any, detail?: any) {
    if (!mount) return;
    const source = detail && typeof detail === "object" ? detail : {};
    const counts = source.counts && typeof source.counts === "object" ? source.counts : {};
    const eventDetail = {
      status: String(status || ""),
      generation: Math.max(0, Math.floor(sceneNumber(source.generation, 0))),
      currentGeneration: Math.max(0, Math.floor(sceneNumber(source.currentGeneration, source.generation))),
      stale: Boolean(source.stale),
      committed: Boolean(source.committed),
      stage: String(source.stage || ""),
      modelID: String(source.modelID || ""),
      modelIndex: Math.max(0, Math.floor(sceneNumber(source.modelIndex, 0))),
      asset: String(source.asset || ""),
      error: source.error ? String(source.error) : "",
      counts,
    };
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-status", eventDetail.status);
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-generation", String(eventDetail.generation));
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-current-generation", String(eventDetail.currentGeneration));
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-stale", eventDetail.stale ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-committed", eventDetail.committed ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-failure-stage", eventDetail.stage);
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-error", eventDetail.error);
    try {
      setAttrValue(mount, "data-gosx-scene3d-model-hydration-counts", JSON.stringify(counts));
    } catch (_error) {
      setAttrValue(mount, "data-gosx-scene3d-model-hydration-counts", "{}");
    }
    if (typeof CustomEvent === "function" && typeof mount.dispatchEvent === "function") {
      mount.dispatchEvent(new CustomEvent("gosx:scene3d:model-hydration-status", { detail: eventDetail, bubbles: true }));
    }
  }

  function publishSceneProgressiveModelStatus(mount: any, status: string, entry: any, error?: any) {
    if (!mount) return;
    const eventDetail = {
      status,
      modelID: String(entry?.model.id || ""),
      modelIndex: entry?.index || 0,
      previewSrc: String(entry?.model.previewSrc || ""),
      fullSrc: String(entry?.model.fullSrc || ""),
      error: error ? String(error) : "",
    };
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-status", eventDetail.status);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-id", eventDetail.modelID);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-preview-src", eventDetail.previewSrc);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-full-src", eventDetail.fullSrc);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-error", eventDetail.error);
    if (typeof CustomEvent === "function" && typeof mount.dispatchEvent === "function") {
      mount.dispatchEvent(new CustomEvent("gosx:scene3d:progressive-model", { detail: eventDetail, bubbles: true }));
    }
  }

  // A model that plays its exit transition keeps its preview.
  function sceneProgressiveModelEntries(models: any) {
    const entries = [];
    const source = Array.isArray(models) ? models : [];
    for (let index = 0; index < source.length; index += 1) {
      const model = source[index];
      if (!model || model._motionExit || model.progressive !== true || !model.previewSrc || !model.fullSrc) {
        continue;
      }
      entries.push({ model, index });
    }
    return entries;
  }

  function sceneModelAssetHasContent(asset: any) {
    if (!asset || typeof asset !== "object") return false;
    return (Array.isArray(asset.objects) && asset.objects.length > 0)
      || (Array.isArray(asset.points) && asset.points.length > 0)
      || (Array.isArray(asset.labels) && asset.labels.length > 0)
      || (Array.isArray(asset.sprites) && asset.sprites.length > 0)
      || (Array.isArray(asset.html) && asset.html.length > 0)
      || (Array.isArray(asset.lights) && asset.lights.length > 0)
      || (Array.isArray(asset.animations) && asset.animations.length > 0)
      || (Array.isArray(asset.skins) && asset.skins.length > 0)
      || (Array.isArray(asset.nodes) && asset.nodes.length > 0);
  }

  function sceneCreateProgressiveModelToken(state: any) {
    return state._modelProgressiveToken = {
      cancelled: false,
      resolveRender: null as any,
      renderTimeout: null as any,
    };
  }

  // The loads of full files belong to the scene and not to one run, so that
  // SetModels doesn't start a download again that the new models need as well.
  // They have a signal of their own, because commands which hydrate the models
  // again abort the loads of the hydration before. And they have a scope of
  // their own, because four loads that run in one scope hold up all others.
  function sceneProgressiveModelLoad(state: any, model: any) {
    const loads: Map<string, AbortController> = state._modelProgressiveLoads ||= new Map(), key = sceneProgressiveModelKey(model);
    if (!loads.has(key)) loads.set(key, new AbortController());
    return { signal: loads.get(key)!.signal, scope: loads };
  }

  // A model with morph weights of its own loads another copy of the file.
  function sceneProgressiveModelKey(model: any): string {
    return model.fullSrc + (model.morphWeights ? " morph" : "");
  }

  // Aborts the loads that none of these entries needs.
  function sceneKeepProgressiveModelLoads(state: any, entries: any[]) {
    for (const [key, load] of state._modelProgressiveLoads || []) {
      if (entries.some((entry) => sceneProgressiveModelKey(entry.model) === key)) continue;
      state._modelProgressiveLoads.delete(key);
      load.abort();
    }
  }

  function sceneProgressiveModelTokenCurrent(state: any, token: any) {
    return Boolean(state && token && state._modelProgressiveToken === token && token.cancelled !== true);
  }

  // The loads end as well, unless new models follow, which may need the same files.
  function cancelSceneProgressiveModelLifecycle(state: any, modelsFollow = false) {
    if (state && !modelsFollow) sceneKeepProgressiveModelLoads(state, []);
    if (!state || !state._modelProgressiveToken) return;
    state._modelProgressiveToken.cancelled = true;
    if (typeof state._modelProgressiveToken.resolveRender === "function") {
      state._modelProgressiveToken.resolveRender(false);
    }
    if (state._modelProgressiveToken.renderTimeout != null) {
      clearTimeout(state._modelProgressiveToken.renderTimeout);
      state._modelProgressiveToken.renderTimeout = null;
    }
    state._modelProgressiveToken = null;
  }

  function notifySceneProgressiveModelRenderCommitted(state: any) {
    const token = state && state._modelProgressiveToken;
    if (!token || typeof token.resolveRender !== "function") return;
    const resolve = token.resolveRender;
    token.resolveRender = null;
    if (token.renderTimeout != null) {
      clearTimeout(token.renderTimeout);
      token.renderTimeout = null;
    }
    resolve(sceneProgressiveModelTokenCurrent(state, token));
  }

  function sceneProgressiveModelWaitForRender(state: any, token: any, mount: any, entry: any, canRender: any, timeoutMS?: any) {
    return new Promise(function(resolve) {
      if (!sceneProgressiveModelTokenCurrent(state, token)) {
        resolve(false);
        return;
      }
      token.resolveRender = resolve;
      if (typeof canRender === "function" && !canRender()) {
        publishSceneProgressiveModelStatus(mount, "full-pending-render", entry, "render paused");
        return;
      }
      token.renderTimeout = setTimeout(function() {
        if (token.resolveRender !== resolve) return;
        token.renderTimeout = null;
        token.resolveRender = null;
        if (state && state._modelProgressiveToken === token) {
          state._modelProgressiveToken = null;
        }
        token.cancelled = true;
        publishSceneProgressiveModelStatus(mount, "full-render-timeout", entry, "render wait timed out");
      }, Math.max(1, Math.floor(sceneNumber(timeoutMS, 2000))));
    });
  }

  // Loads the full files of progressive models once their previews are in the
  // scene, and then puts them in. Live commands go on meanwhile. A move changes
  // the record in state.models and may hydrate the models again, an exit takes
  // a model off the list, and SetModels cancels the token. So each step waits
  // for the last hydration and reads the list anew.
  async function scheduleSceneProgressiveModelLifecycle(state: any, mount: any, initialHydration: any, applyModels: any, options: any) {
    // A command can bring models before the scene's first ones have loaded. Its own run counts then.
    if (state._modelProgressiveToken) return;
    const token = sceneCreateProgressiveModelToken(state);
    const current = () => sceneProgressiveModelTokenCurrent(state, token);
    const pending = () => state._motionWait || state._modelHydrationPromise;
    const progressiveEntries = () => {
      const entries = sceneProgressiveModelEntries(state.models);
      sceneKeepProgressiveModelLoads(state, entries);
      return entries;
    };
    let first: any = null;
    try {
      if (!state._motionWait) progressiveEntries();
      await initialHydration;
      while (pending()) await pending();
      if (!current() || state._modelHydrationUncommitted) return;
      const previews = progressiveEntries();
      for (const entry of previews) {
        publishSceneProgressiveModelStatus(mount, "preview-ready", entry);
        if (!current()) return;
      }
      const loads = await Promise.all(previews.map(async function(entry) {
        let error: any = "empty model asset";
        try {
          if (sceneModelAssetHasContent(await loadSceneModelAsset(entry.model.fullSrc, mount, {
            state,
            generation: state._modelHydrationGeneration,
            ...sceneProgressiveModelLoad(state, entry.model),
            modelID: entry.model.id || "",
            modelIndex: entry.index,
            morphWeights: entry.model.morphWeights || null,
            stage: "progressive-preload",
            variantScope: state._modelTextureVariantScope,
          }))) return entry;
        } catch (cause: any) {
          error = cause && cause.message ? cause.message : cause;
        }
        if (current()) publishSceneProgressiveModelStatus(mount, "full-preload-failed", entry, error);
        return null;
      }));
      while (state._motionWait) await state._motionWait;
      const loaded = loads.filter(Boolean);
      first = loaded[0];
      if (!first || !current()) return;
      publishSceneProgressiveModelStatus(mount, "swap-issued", first);
      if (!current()) return;
      const modelsWith = (progressive: boolean) => state.models.map(function(model: any) {
        return loaded.some((entry: any) => entry.model.id === model.id && entry.model.fullSrc === model.fullSrc)
          ? Object.assign({}, model, { src: progressive ? model.previewSrc : model.fullSrc, progressive }) : model;
      });
      let outcome = await applyModels(modelsWith(false), "progressive-models");
      while (pending()) outcome = await pending() || outcome;
      if (!current()) return;
      if (state._modelHydrationUncommitted) {
        applyModels(modelsWith(true), "progressive-models-restore-preview");
        publishSceneProgressiveModelStatus(mount, "full-preload-failed", first, outcome?.failureStage || "full hydration failed");
        return;
      }
      const rendered = await sceneProgressiveModelWaitForRender(state, token, mount, first, options.canRender, options.renderTimeoutMS);
      if (!rendered || !current()) return;
      state._modelProgressiveToken = null;
      publishSceneProgressiveModelStatus(mount, "full-settled", first);
    } catch (error: any) {
      if (first && current()) publishSceneProgressiveModelStatus(mount, "full-preload-failed", first, error && error.message ? error.message : error);
    }
  }

  // Public prewarm hook for progressive single-engine upgrades (e.g. a boot
  // script that swaps a preview mount from a small preview GLB to the full
  // model without tearing down/re-mounting the engine). Fetching + parsing a
  // model asset ahead of the actual swap lands the parsed result in the
  // module-level asset cache. JSON assets remain reusable by a later mount.
  // GLB/glTF preloads are intentionally neutral and do not populate a
  // renderer-scoped parsed cache: guessing a backend here would let one mount
  // choose texture URIs for another. Safe to call with no mounted engine;
  // resolves to the parsed asset ({objects, points, labels, sprites, html,
  // lights, ...}, all empty arrays on failure) so callers can verify the load
  // actually produced content before committing to a swap.
  window.__gosx_scene3d_preload_model = function(src: any, meta: any = null) {
    return loadSceneModelAsset(String(src || "").trim(), null, meta);
  };
  if (typeof window !== "undefined") {
    window.__gosx_runtime_payload_normalizers = window.__gosx_runtime_payload_normalizers || {};
    window.__gosx_runtime_payload_normalizers.GoSXScene3D = function(props: any, _entry: any, helpers: any) {
      if (props && props.scene) helpers.inflateSceneShaderLib(props.scene);
      return props || null;
    };
    window.__gosx = window.__gosx || {};
    window.__gosx.scene3d = window.__gosx.scene3d || {};
    window.__gosx.scene3d.preloadModel = function(src: any) {
      return window.__gosx_scene3d_preload_model(src);
    };
    window.__gosx.scene3d.setPerformanceTelemetry = function(enabled: any) {
      window.__gosx_scene3d_perf = enabled === true;
      return window.__gosx_scene3d_perf;
    };
    window.__gosx.scene3d.isPerformanceTelemetryEnabled = function() {
      return window.__gosx_scene3d_perf === true;
    };
  }
