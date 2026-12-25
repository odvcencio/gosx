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

  function publishSceneProgressiveModelStatus(mount: any, status: any, detail?: any) {
    if (!mount) return;
    const source = detail && typeof detail === "object" ? detail : {};
    const eventDetail = {
      status: String(status || ""),
      modelID: String(source.modelID || ""),
      modelIndex: Math.max(0, Math.floor(sceneNumber(source.modelIndex, 0))),
      previewSrc: String(source.previewSrc || ""),
      fullSrc: String(source.fullSrc || ""),
      error: source.error ? String(source.error) : "",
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

  function sceneProgressiveModelEntries(models: any) {
    const entries = [];
    const source = Array.isArray(models) ? models : [];
    for (let index = 0; index < source.length; index += 1) {
      const model = source[index];
      if (!model || model.progressive !== true || !model.previewSrc || !model.fullSrc) {
        continue;
      }
      entries.push({ model, index });
    }
    return entries;
  }

  function sceneFullModelFromProgressive(model: any) {
    const next = Object.assign({}, model);
    next.src = String(model.fullSrc || "").trim();
    next.progressive = false;
    return next;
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

  function sceneModelHydrationOutcomeDetail(outcome: any, expectedGeneration?: any) {
    if (Array.isArray(outcome)) {
      const entries = outcome.filter(function(entry) { return entry && typeof entry === "object"; });
      const expected = Math.max(0, Math.floor(sceneNumber(expectedGeneration, 0)));
      const committed = entries.filter(function(entry) {
        return entry.committed === true && entry.stale !== true && (expected <= 0 || Number(entry.generation) === expected);
      });
      const source = committed.length ? committed : entries;
      return source.sort(function(a, b) {
        return Math.max(0, Math.floor(sceneNumber(b.generation, 0))) - Math.max(0, Math.floor(sceneNumber(a.generation, 0)));
      })[0] || null;
    }
    return outcome && typeof outcome === "object" ? outcome : null;
  }

  function sceneCreateProgressiveModelToken(state: any, models: any, previewGeneration?: any) {
    if (!state) return null;
    const token = {
      id: Math.max(0, Math.floor(sceneNumber(state._modelProgressiveTokenID, 0))) + 1,
      models,
      previewGeneration: Math.max(0, Math.floor(sceneNumber(previewGeneration, state._modelHydrationGeneration))),
      fullGeneration: 0,
      cancelled: false,
      resolveRender: null as any,
      renderTimeout: null as any,
    };
    state._modelProgressiveTokenID = token.id;
    state._modelProgressiveToken = token;
    return token;
  }

  function sceneProgressiveModelTokenCurrent(state: any, token: any) {
    return Boolean(state && token && state._modelProgressiveToken === token && token.cancelled !== true);
  }

  function cancelSceneProgressiveModelLifecycle(state: any) {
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
        publishSceneProgressiveModelStatus(mount, "full-pending-render", {
          modelID: entry && entry.model ? entry.model.id : "",
          modelIndex: entry ? entry.index : 0,
          previewSrc: entry && entry.model ? entry.model.previewSrc : "",
          fullSrc: entry && entry.model ? entry.model.fullSrc : "",
          error: "render paused",
        });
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
        publishSceneProgressiveModelStatus(mount, "full-render-timeout", {
          modelID: entry && entry.model ? entry.model.id : "",
          modelIndex: entry ? entry.index : 0,
          previewSrc: entry && entry.model ? entry.model.previewSrc : "",
          fullSrc: entry && entry.model ? entry.model.fullSrc : "",
          error: "render wait timed out",
        });
      }, Math.max(1, Math.floor(sceneNumber(timeoutMS, 2000))));
    });
  }

  function scheduleSceneProgressiveModelLifecycle(state: any, mount: any, initialHydration: any, applyModels: any, options?: any) {
    if (!state || typeof applyModels !== "function") return null;
    const opts = options && typeof options === "object" ? options : {};
    const canRender = typeof opts.canRender === "function" ? opts.canRender : null;
    const renderTimeoutMS = Math.max(1, Math.floor(sceneNumber(opts.renderTimeoutMS, 2000)));
    const restorePreview = typeof opts.restorePreview === "function" ? opts.restorePreview : null;
    const models = Array.isArray(opts.models) ? opts.models : (Array.isArray(state.models) ? state.models : []);
    const entries = sceneProgressiveModelEntries(models);
    if (!entries.length) return null;
    const previewGeneration = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0)));
    const variantScope = state._modelTextureVariantScope;
    let token: any = null;
    const lifecycle = Promise.resolve(initialHydration).then(function(outcome) {
      const hydration = sceneModelHydrationOutcomeDetail(outcome, previewGeneration);
      if (!hydration || hydration.committed !== true || hydration.stale === true || Number(hydration.generation) !== previewGeneration || state.models !== models) {
        return null;
      }
      token = sceneCreateProgressiveModelToken(state, models, previewGeneration);
      if (!sceneProgressiveModelTokenCurrent(state, token)) {
        return null;
      }
      entries.forEach(function(entry) {
        publishSceneProgressiveModelStatus(mount, "preview-ready", {
          modelID: entry.model.id,
          modelIndex: entry.index,
          previewSrc: entry.model.previewSrc,
          fullSrc: entry.model.fullSrc,
        });
      });
      return Promise.all(entries.map(function(entry) {
        return loadSceneModelAsset(entry.model.fullSrc, mount, {
          state,
          generation: previewGeneration,
          modelID: entry.model.id || "",
          modelIndex: entry.index,
          morphWeights: entry.model.morphWeights || null,
          stage: "progressive-preload",
          variantScope,
        }).then(function(asset) {
          if (!sceneModelAssetHasContent(asset)) {
            publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
              modelID: entry.model.id,
              modelIndex: entry.index,
              previewSrc: entry.model.previewSrc,
              fullSrc: entry.model.fullSrc,
              error: "empty model asset",
            });
            return { ok: false, entry, error: "empty model asset" };
          }
          return { ok: true, entry, asset };
        }, function(error) {
          publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
            modelID: entry.model.id,
            modelIndex: entry.index,
            previewSrc: entry.model.previewSrc,
            fullSrc: entry.model.fullSrc,
            error: error && error.message ? error.message : error,
          });
          return { ok: false, entry, error };
        });
      }));
    }).then(function(results) {
      if (!sceneProgressiveModelTokenCurrent(state, token) || !Array.isArray(results) || !results.some(function(result) { return result && result.ok; })) {
        return null;
      }
      const nextModels = models.map(function(model: any, index: any) {
        const matched = results.find(function(result) {
          return result && result.ok && result.entry && result.entry.index === index;
        });
        return matched ? sceneFullModelFromProgressive(model) : model;
      });
      const firstOK = results.find(function(result) { return result && result.ok; })!;
      publishSceneProgressiveModelStatus(mount, "swap-issued", {
        modelID: firstOK.entry.model.id,
        modelIndex: firstOK.entry.index,
        previewSrc: firstOK.entry.model.previewSrc,
        fullSrc: firstOK.entry.model.fullSrc,
      });
      if (!sceneProgressiveModelTokenCurrent(state, token) || state.models !== models) {
        return null;
      }
      const swapResult = applyModels(nextModels);
      token.fullGeneration = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0)));
      return Promise.resolve(swapResult).then(function(outcome) {
        const hydration = sceneModelHydrationOutcomeDetail(outcome, token.fullGeneration);
        if (!sceneProgressiveModelTokenCurrent(state, token) || !hydration || hydration.committed !== true || hydration.stale === true || Number(hydration.generation) !== Number(token.fullGeneration)) {
          if (restorePreview) {
            restorePreview(models);
          }
          publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
            modelID: firstOK.entry.model.id,
            modelIndex: firstOK.entry.index,
            previewSrc: firstOK.entry.model.previewSrc,
            fullSrc: firstOK.entry.model.fullSrc,
            error: hydration && hydration.failureStage ? hydration.failureStage : "full hydration failed",
          });
          return null;
        }
        return sceneProgressiveModelWaitForRender(state, token, mount, firstOK.entry, canRender, renderTimeoutMS).then(function(rendered) {
          if (!rendered || !sceneProgressiveModelTokenCurrent(state, token)) {
            return null;
          }
          const settled = firstOK;
          state._modelProgressiveToken = null;
          state._modelProgressiveLastSettledGeneration = token.fullGeneration;
          token.cancelled = true;
          token.resolveRender = null;
          return settled;
        });
      }).then((settled: any): any => {
        if (!settled) return null;
        publishSceneProgressiveModelStatus(mount, "full-settled", {
          modelID: settled.entry.model.id,
          modelIndex: settled.entry.index,
          previewSrc: settled.entry.model.previewSrc,
          fullSrc: settled.entry.model.fullSrc,
        });
        return null;
      });
    }).catch(function(error) {
      if (sceneProgressiveModelTokenCurrent(state, token)) {
        publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
          error: error && error.message ? error.message : error,
        });
      }
    });
    return lifecycle;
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
