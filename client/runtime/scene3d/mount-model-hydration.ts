  // Loads the models of a scene and commits them to the mounted state.
  let modelHydration: any;
  function sceneModelHydrationAPI() {
    return modelHydration ||= window.__gosx_scene3d_model_hydration_api.create(
      { get hashLightContent() { return typeof hashLightContent !== "undefined" ? hashLightContent : undefined; } },
      sceneBool, normalizeSceneMaterialKind, sceneObjectMaterialKindValue, sceneObjectMaterialValue, ensureAnimationFeatureLoaded, ensureGLTFFeatureLoaded, gosxSceneEmit,
      normalizeSceneHTML, normalizeSceneLabel, normalizeSceneLight, normalizeSceneObject,
      normalizeScenePointsEntry, normalizeSceneSprite, publishSceneModelAssetStatus,
      publishSceneModelHydrationStatus, sceneAffineDeterminant, sceneAffineNormalMatrix,
      sceneApplyModelObjectHiddenState, sceneApplyModelSkinPose,
      sceneClearHydratedModelRecords, sceneCloneModelMeshIndices,
      sceneCrowdBatchTouch, sceneDestroyModelWasmMixers,
      sceneDestroyStagedModelHydrations, sceneInstancedGLBBatchIDs,
      sceneInstancedGLBBatchParents, sceneInstancedGLBTints, sceneMergeModelGear,
      sceneMatrixTransformInto, sceneModelAssetCache, sceneModelAssetReady,
      sceneModelHasNodeAnimations,
      sceneModelHasOwnMorphs, sceneModelHasSkins, sceneModelHasWeightAnimations,
      sceneModelHydrationIsCurrent, sceneModelHydrationOutcome, sceneModelMaxScale,
      sceneModelTransform, sceneModelTransformMatrix,
      sceneModelTransformMeshFloats, sceneModelTransformTangents,
      sceneNormalizeDirection, sceneNumber, scenePrepareModelSkinPlayback,
      sceneRegisterStaticModelLiveRecord, sceneReusableRigidInstance,
      sceneReusableStaticModelHydration, sceneRigidInstanceHydrationKey,
      sceneRigidMembershipDescriptor, sceneRigidPrimitiveGeometry, sceneRotatePoint,
      sceneStaticModelHydrationKey, sceneTypedFloatArray,
    );
  }
  async function sceneLoadModelHydration() {
    if (!window.__gosx_scene3d_model_hydration_api) await sceneEnsureLazyChunkLoaded("model-hydration");
    return sceneModelHydrationAPI();
  }
  async function loadSceneModelAsset(src: string, mount: any, meta: any) {
    return (await sceneLoadModelHydration()).loadSceneModelAsset(src, mount, meta);
  }
  function sceneModelHasSkins(skins: any) {
    return Array.isArray(skins) && skins.some(function(skin) {
      return Boolean(skin && Array.isArray(skin.joints) && skin.joints.length > 0 && skin.inverseBindMatrices);
    });
  }

  // True when any parsed animation channel drives morph weights, so a model
  // without skins still needs a mixer record and per-frame pose ticks.
  // Parsed channels carry `property` — no tolerant aliases.
  function sceneModelHasWeightAnimations(asset: any) {
    const animations = asset && Array.isArray(asset.animations) ? asset.animations : [];
    for (let index = 0; index < animations.length; index += 1) {
      const channels = animations[index] && Array.isArray(animations[index].channels)
        ? animations[index].channels
        : [];
      for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
        const channel = channels[channelIndex];
        if (channel && channel.property === "weights") {
          return true;
        }
      }
    }
    return false;
  }

  // True when any parsed animation channel drives rigid node TRS, so a
  // non-skinned, weights-free model still needs a mixer record and per-frame
  // pose ticks (one record per model, shared with skins/morphs).
  // True when the model sets its own morph weights and the asset kept morph
  // targets for them: the model needs a record that folds its weights.
  function sceneModelHasOwnMorphs(asset: any, model: any) {
    return Boolean(model && model.morphWeights && asset && Array.isArray(asset.objects) && asset.objects.some((o: any) => o && o._morphAnim));
  }

  function sceneModelHasNodeAnimations(asset: any) {
    const animations = asset && Array.isArray(asset.animations) ? asset.animations : [];
    for (let index = 0; index < animations.length; index += 1) {
      const channels = animations[index] && Array.isArray(animations[index].channels)
        ? animations[index].channels
        : [];
      for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
        const channel = channels[channelIndex];
        if (channel && (channel.property === "translation"
          || channel.property === "rotation"
          || channel.property === "scale")) {
          return true;
        }
      }
    }
    return false;
  }

  function sceneOwns(source: any, key: any) {
    return Boolean(source && Object.prototype.hasOwnProperty.call(source, key));
  }


  function sceneApplyCameraLiveEvent(state: any, payload: any) {
    if (!state || !sceneIsPlainObject(payload) || !sceneIsPlainObject(payload.camera)) {
      return false;
    }
    const nextCamera = normalizeSceneCamera(payload.camera, state.camera);
    if (sceneCameraEquivalent(state.camera, nextCamera)) {
      return false;
    }
    state.camera = nextCamera;
    return true;
  }

  function sceneHydrationModels(state: any, props: any) {
    const models = Array.isArray(state && state.models) ? state.models : sceneModels(props);
    const instancedGLBMeshes = Array.isArray(state && state.instancedGLBMeshes)
      ? state.instancedGLBMeshes
      : sceneInstancedGLBMeshes(props);
    // _worldModels are the models of the resident world cells (world-host.ts).
    return models.concat(sceneInstancedGLBModelsFromBatches(instancedGLBMeshes), state?._worldModels || []);
  }

  function sceneClearHydratedModelRecords(state: any) {
    if (!state || !state._hydratedModelRecords) {
      return;
    }
    const records = state._hydratedModelRecords;
    for (const id of (Array.isArray(records.objects) ? records.objects : [])) {
      state.objects.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.labels) ? records.labels : [])) {
      state.labels.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.sprites) ? records.sprites : [])) {
      state.sprites.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.html) ? records.html : [])) {
      state.html.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.lights) ? records.lights : [])) {
      state.lights.delete(sceneObjectKey(id));
    }
    if (Array.isArray(records.points) && records.points.length > 0 && Array.isArray(state.points)) {
      const pointIDs = new Set(records.points.map(function(id: any) { return sceneObjectKey(id); }));
      state.points = state.points.filter(function(point: any) {
        return !pointIDs.has(sceneObjectKey(point && point.id));
      });
    }
    state._hydratedModelRecords = null;
  }

  // Free motion mixers attached to model records before they are dropped
  // (re-hydration, failed staging, supersession or teardown). The name is kept
  // for compatibility with source-level consumers from the original WASM-only
  // cleanup, but JS mixers are resources too and must follow the same lifetime.
  function sceneDestroyModelWasmMixers(records: any) {
    if (!Array.isArray(records)) {
      return;
    }
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record) {
        continue;
      }
      if (record.wasmMixer && typeof window !== "undefined" && typeof window.__gosx_motion_mixer_destroy === "function") {
        window.__gosx_motion_mixer_destroy(record.wasmMixer);
        record.wasmMixer = 0;
        record.wasmMixerActive = false;
      }
      if (record.mixer && typeof record.mixer.dispose === "function") {
        record.mixer.dispose();
        record.mixer = null;
      }
    }
  }

  function sceneModelHydrationCounts(modelCount: any) {
    return {
      models: Math.max(0, Math.floor(sceneNumber(modelCount, 0))),
      objects: 0,
      points: 0,
      labels: 0,
      sprites: 0,
      html: 0,
      lights: 0,
    };
  }

  function sceneModelHydrationOutcome(counts: any, generation: any, outcome: any, committed: any, stale: any, failureStage: any) {
    return Object.assign({}, counts, {
      generation,
      outcome: String(outcome || ""),
      committed: Boolean(committed),
      stale: Boolean(stale),
      failureStage: String(failureStage || ""),
    });
  }

  // Identity-root rigid stages share immutable primitive streams from the same
  // decoded asset. The asset's vertex identity also scopes texture variants and
  // node transforms; animated/morph/live stages never enter this cache.
  const sceneRigidPrimitiveGeometry = new WeakMap();

  const sceneRigidPreparationModel = { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
    scaleX: 1, scaleY: 1, scaleZ: 1, _shareRigidGeometry: true };
  window.__gosx_scene3d_api.modelGeometry = { skin: sceneModelHasSkins, weights: sceneModelHasWeightAnimations, nodes: sceneModelHasNodeAnimations, prepare: function(raw: any) {
    return sceneRigidPrimitiveGeometry.get(raw.vertices) || sceneModelHydrationAPI().instantiateObject(raw, sceneRigidPreparationModel, "", 0, null)?.vertices;
  } };

  function sceneDestroyStagedModelHydrations(results: any) {
    for (let index = 0; index < results.length; index += 1) {
      const staged = results[index] && results[index].staged;
      if (staged) {
        sceneDestroyModelWasmMixers(staged.modelSkins);
      }
    }
  }


  async function hydrateSceneStateModels(state: any, props: any) {
    if (!state) {
      return sceneModelHydrationOutcome(sceneModelHydrationCounts(0), 0, "failed", false, false, "state");
    }
    const generation = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0))) + 1;
    state._modelHydrationGeneration = generation;
    // A failed replacement leaves these declarations uncommitted. Compatible binary poses may still
    // advance the last committed generation afterward. _modelHydrationFailed ends a motion frame's wait for it.
    state._modelHydrationUncommitted = true; state._modelHydrationFailed = false;
    // An exception that escapes before the commit will not commit the generation either, so it ends that wait too, unless a newer generation has begun.
    try { return await sceneHydrateModelGeneration(state, props, generation); } catch (error) { if (state._modelHydrationUncommitted && sceneModelHydrationIsCurrent({ state, generation })) state._modelHydrationFailed = true; throw error; }
  }

  async function sceneHydrateModelGeneration(state: any, props: any, generation: number) {
    let models;
    try {
      // Commands can replace the declaration arrays while their assets are in
      // flight. Clone the fully-expanded list once so this generation has an
      // immutable, deterministic declaration order.
      models = sceneHydrationModels(state, props).map(sceneCloneHydrationModel);
    } catch (error) {
      const counts = sceneModelHydrationCounts(0); state._modelHydrationFailed = true;
      publishSceneModelHydrationStatus(state._modelStatusMount, "failed", {
        generation,
        currentGeneration: state._modelHydrationGeneration,
        committed: false,
        stage: "declarations",
        error: error && (error as Error).message ? (error as Error).message : error,
        counts,
      });
      return sceneModelHydrationOutcome(counts, generation, "failed", false, false, "declarations");
    }

    const counts = sceneModelHydrationCounts(models.length);
    publishSceneModelHydrationStatus(state._modelStatusMount, "loading", {
      generation,
      currentGeneration: generation,
      committed: false,
      counts,
    });
    if (!models.length) {
      sceneDestroyModelWasmMixers(state._modelSkins);
      sceneClearHydratedModelRecords(state);
      state._modelAnimations = [];
      state._modelSkins = [];
      state._modelHydrationUncommitted = false;
      publishSceneModelHydrationStatus(state._modelStatusMount, "committed", {
        generation,
        currentGeneration: generation,
        committed: true,
        counts,
      });
      gosxSceneEmit("info", "model-hydration-committed", {
        generation,
        committed: true,
        stale: false,
        models: 0,
      });
      return sceneModelHydrationOutcome(counts, generation, "committed", true, false, "");
    }

    const api = window.__gosx_scene3d_model_hydration_api ? sceneModelHydrationAPI() : await sceneLoadModelHydration();
    if (!sceneModelHydrationIsCurrent({state, generation})) {
      return sceneModelHydrationOutcome(counts, generation, "stale", false, true, "");
    }
    return api.hydrateGeneration(state, generation, models, counts);
  }
