  // The model asset cache and the texture variant profile of a mounted scene.
  const sceneModelAssetCache = new Map();
  const sceneModelAssetReady = new Set();
  let sceneModelTextureVariantScopeSequence = 0;

  function normalizeSceneModelTextureVariantContext(value: any, fallbackBackend: any) {
    const source = value && typeof value === "object" ? value : {};
    const backend = String(source.backend || fallbackBackend || "").trim().toLowerCase();
    const seen: Record<string, any> = {};
    const tokens = [];
    const input = Array.isArray(source.tokens) ? source.tokens : [];
    for (let index = 0; index < input.length; index += 1) {
      const token = String(input[index] || "").trim().toLowerCase();
      if (!token || seen[token]) continue;
      seen[token] = true;
      tokens.push(token);
    }
    tokens.sort();
    return {
      backend: backend === "canvas" ? "canvas2d" : backend,
      uploadReady: source.uploadReady === true,
      tokens,
      profile: String(source.profile || "").trim().toLowerCase(),
    };
  }

  function sceneModelTextureVariantFingerprint(context: any) {
    const normalized = normalizeSceneModelTextureVariantContext(context, "");
    return [
      normalized.backend,
      normalized.uploadReady ? "ready" : "authored",
      normalized.tokens.join(","),
      normalized.profile,
    ].join("|");
  }

  function sceneModelTextureVariantContextForRenderer(renderer: any, profile: any = "") {
    const kind = renderer && renderer.kind ? renderer.kind : "";
    const context = normalizeSceneModelTextureVariantContext(
      renderer && renderer.textureVariantContext,
      kind === "canvas" ? "canvas2d" : kind
    );
    context.profile = String(profile || "").trim().toLowerCase();
    return context;
  }

  function createSceneModelTextureVariantScope(context?: any) {
    const scope = {
      key: "scene-model-variant-" + String(++sceneModelTextureVariantScopeSequence),
      manifest: typeof loadManifest === "function" ? loadManifest() : null,
      modelCacheKeys: new Set(),
      retired: false,
      context: null as any,
      fingerprint: "",
      settled: false,
      ready: null as any,
      _resolve: null as any,
    };
    scope.ready = new Promise(function(resolve) {
      scope._resolve = resolve;
    });
    if (arguments.length > 0) {
      settleSceneModelTextureVariantScope(scope, context);
    }
    return scope;
  }

  function settleSceneModelTextureVariantScope(scope: any, context: any) {
    if (!scope || scope.settled) {
      return scope && scope.context;
    }
    const normalized = normalizeSceneModelTextureVariantContext(context, "");
    scope.context = normalized;
    scope.fingerprint = sceneModelTextureVariantFingerprint(normalized);
    scope.settled = true;
    const resolve = scope._resolve;
    scope._resolve = null;
    if (typeof resolve === "function") {
      resolve(normalized);
    }
    return normalized;
  }

  function retireSceneModelTextureVariantScope(scope: any) {
    if (!scope || scope.retired) return;
    if (!scope.settled) settleSceneModelTextureVariantScope(scope, null);
    scope.retired = true;
    const state = scope.ownerState;
    state?._modelTextureOwnedScopes?.delete(scope);
    const registry = state?._modelTextureScopeRegistry;
    if (registry?.scopes.get(scope.fingerprint) === scope) registry.scopes.delete(scope.fingerprint);
    scope.ownerState = null;
    for (const key of scope.modelCacheKeys) {
      sceneModelAssetCache.delete(key);
      sceneModelAssetReady.delete(key);
    }
    scope.modelCacheKeys.clear();
  }

  function retireSceneModelTextureVariantScopes(state: any) {
    if (!state) return;
    for (const scope of state._modelTextureOwnedScopes || []) retireSceneModelTextureVariantScope(scope);
    state._modelTextureOwnedScopes?.clear();
    state._modelTextureScopeRegistry = null;
  }

  function sceneModelTextureVariantRegistry(state: any) {
    const manifest = typeof loadManifest === "function" ? loadManifest() : null;
    let registry = state._modelTextureScopeRegistry;
    if (!registry || registry.manifest !== manifest) {
      if (registry) {
        for (const scope of state._modelTextureOwnedScopes || []) {
          if (scope !== state._modelTextureVariantScope && scope !== state._modelTextureProfileStage?.previousScope)
            retireSceneModelTextureVariantScope(scope);
        }
      }
      registry = { manifest, scopes: new Map() };
      state._modelTextureScopeRegistry = registry;
    }
    return registry;
  }

  function rememberSceneModelTextureVariantScope(state: any, scope: any) {
    if (!state || !scope) return scope;
    if (!state._modelTextureOwnedScopes) state._modelTextureOwnedScopes = new Set();
    scope.ownerState = state;
    state._modelTextureOwnedScopes.add(scope);
    const registry = sceneModelTextureVariantRegistry(state);
    if (scope.settled && scope.manifest === registry.manifest && !scope.retired)
      registry.scopes.set(scope.fingerprint, scope);
    return scope;
  }

  function sceneModelTextureVariantScopeForState(state: any, context: any) {
    const registry = sceneModelTextureVariantRegistry(state);
    const fingerprint = sceneModelTextureVariantFingerprint(context);
    const cached = registry.scopes.get(fingerprint);
    if (cached && !cached.retired) return cached;
    return rememberSceneModelTextureVariantScope(state, createSceneModelTextureVariantScope(context));
  }

  function replaceSceneModelTextureVariantScope(state: any, renderer: any) {
    if (!state) {
      return { changed: false, scope: null };
    }
    const context = sceneModelTextureVariantContextForRenderer(renderer, state._textureDeliveryProfile);
    const fingerprint = sceneModelTextureVariantFingerprint(context);
    const current = state._modelTextureVariantScope;
    const registry = sceneModelTextureVariantRegistry(state);
    if (current && current.settled && !current.retired && current.manifest === registry.manifest &&
        current.fingerprint === fingerprint) {
      return { changed: false, scope: current };
    }
    const scope = sceneModelTextureVariantScopeForState(state, context);
    state._modelTextureVariantScope = scope;
    // Renderer swaps do not roll back this scope. Release the obsolete manifest
    // cache while the drawn model records retain any assets still in use.
    if (current && current.manifest !== scope.manifest && current !== state._modelTextureProfileStage?.previousScope)
      retireSceneModelTextureVariantScope(current);
    return { changed: true, scope };
  }

  function publishSceneModelTextureVariantContext(mount: any, scope: any) {
    if (!mount) return;
    const context = scope && scope.context
      ? normalizeSceneModelTextureVariantContext(scope.context, "")
      : normalizeSceneModelTextureVariantContext(null, "");
    const snapshot = {
      scope: scope && scope.key ? String(scope.key) : "",
      fingerprint: scope && scope.fingerprint ? String(scope.fingerprint) : "",
      backend: context.backend,
      uploadReady: context.uploadReady,
      tokens: context.tokens.slice(),
    };
    mount.__gosxScene3DTextureVariantContext = snapshot;
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-backend", snapshot.backend);
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-upload-ready", snapshot.uploadReady ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-token-count", String(snapshot.tokens.length));
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-scope", snapshot.scope);
  }

  async function sceneApplyMountedTextureProfile(state: any, mount: any, requests: any[], profile: string,
      signal: AbortSignal, module: any, hooks: any) {
    const nextProfile = String(profile || "").trim().toLowerCase();
    if (!["auto", "low", "standard", "high"].includes(nextProfile)) throw new TypeError("invalid Scene3D texture delivery profile");
    if (!Array.isArray(requests) || requests.length < 1 || requests.length > 256) throw new TypeError("Scene3D texture profile requires 1–256 models");
    if (hooks.disposed() || !module || typeof module.prepare !== "function") throw new Error("Scene3D preparation unavailable");
    if (state._modelTextureProfileStage) throw new Error("Scene3D texture profile commit already staged");
    const requested = new Set(requests.map(request => String(request.src || "").trim()));
    const activeModels = sceneHydrationModels(state, null).map((model: any) => ({ id: String(model?.id || ""), src: String(model?.src || "") }));
    for (const model of activeModels) {
      if (model && model.src && !requested.has(String(model.src).trim())) {
        throw new Error("Scene3D texture profile requires every active model: " + model.src);
      }
    }
    const generation = hooks.nextGeneration();
    const activeRenderer = hooks.renderer();
    const previousScope = state._modelTextureVariantScope;
    const context = sceneModelTextureVariantContextForRenderer(activeRenderer, nextProfile);
    const candidate = sceneModelTextureVariantScopeForState(state, context);
    const nativeRecords = new Set();
    let preparedTextures = 0;
    for (let offset = 0; offset < requests.length; offset += 32) {
      const batch = await module.prepare(mount, requests.slice(offset, offset + 32), signal, candidate);
      if (Array.isArray(batch?.records)) for (const record of batch.records) nativeRecords.add(record);
      else preparedTextures += Number(batch?.textures) || 0;
    }
    if (signal?.aborted) throw new DOMException("Scene3D texture profile canceled", "AbortError");
    if (candidate.retired || candidate.manifest !== (typeof loadManifest === "function" ? loadManifest() : null) ||
        hooks.disposed() || hooks.renderer() !== activeRenderer || !hooks.current(generation) ||
        state._modelTextureVariantScope !== previousScope) throw new Error("Scene3D texture profile preparation became stale");
    const currentModels = sceneHydrationModels(state, null);
    if (currentModels.length !== activeModels.length || currentModels.some((model: any, index: any) =>
        String(model.id || "") !== String(activeModels[index].id || "") || String(model.src || "") !== String(activeModels[index].src || "")))
      throw new Error("Scene3D texture profile active models changed during preparation");
    state._modelTextureProfileStage = { candidate, previousScope };
    state._modelTextureVariantScope = candidate;
    try {
      const abortHydration = () => {
        if (state._modelTextureVariantScope === candidate && state._modelHydrationUncommitted) hooks.invalidate();
      };
      signal?.addEventListener("abort", abortHydration, { once: true });
      let hydration;
      try {
        hydration = sceneHydrationModels(state, null).length ? await hooks.rehydrate() : { committed: true };
      } finally {
        signal?.removeEventListener("abort", abortHydration);
      }
      if (!hydration || !hydration.committed || hydration.stale || hooks.renderer() !== activeRenderer ||
          state._modelTextureVariantScope !== candidate) throw new Error("Scene3D texture profile hydration did not commit");
      // Once the staged hydration committed, a late abort cannot restore the
      // old scope: those old material records are no longer the drawn scene.
      // The next profile request may supersede this one after this commit.
      state._textureDeliveryProfile = nextProfile;
      hooks.commit(nextProfile, candidate);
      if (previousScope && previousScope.manifest !== candidate.manifest)
        retireSceneModelTextureVariantScope(previousScope);
      return { models: requests.length, textures: nativeRecords.size + preparedTextures, profile: nextProfile };
    } catch (error) {
      if (state._modelTextureVariantScope === candidate) state._modelTextureVariantScope = previousScope;
      throw error;
    } finally {
      if (state._modelTextureProfileStage?.candidate === candidate) state._modelTextureProfileStage = null;
    }
  }
