// @ts-check
  // Work on hydrated model records: live patches, computed poses, animation and
  // rigid instances. Ships in bootstrap-feature-scene3d-model-hydration.js,
  // which hydration loads before it creates a record.

  function sceneModelRootNodes(nodes: any) {
    if (!Array.isArray(nodes) || !nodes.length) {
      return [];
    }
    const childSet = new Set();
    for (let index = 0; index < nodes.length; index += 1) {
      const children = nodes[index] && nodes[index].children;
      if (!Array.isArray(children)) {
        continue;
      }
      for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
        childSet.add(children[childIndex]);
      }
    }
    const roots = [];
    for (let index = 0; index < nodes.length; index += 1) {
      if (!childSet.has(index)) {
        roots.push(index);
      }
    }
    return roots;
  }

  // True when the WASM motion mixer is active for this record (P4-M3, opt-in).
  function sceneModelWasmMixerActive(record: any) {
    return Boolean(
      record && record.wasmMixer &&
      typeof window !== "undefined" && window.__gosx_motion_wasm &&
      typeof window.__gosx_motion_mixer_update === "function"
    );
  }

  // Drive one WASM-mixer frame: tick the mixer into a reused out buffer
  // (grow-and-retick when the write count exceeds capacity) and decode the
  // packed writes into animatedTransforms via the published animation API.
  function sceneAdvanceWasmModelMixer(record: any, deltaTime: any, reduced: any, animatedTransforms: any) {
    const api = record.animationApi;
    if (!api || typeof api.wasmDecodePose !== "function") {
      return;
    }
    if (!record._wasmMixerF64 || !record._wasmMixerU8) {
      record._wasmMixerF64 = new Float64Array(2048);
      record._wasmMixerU8 = new Uint8Array(record._wasmMixerF64.buffer);
    }
    const reducedFlag = reduced === true;
    let count = window.__gosx_motion_mixer_update(record.wasmMixer, deltaTime, reducedFlag, record._wasmMixerU8);
    if (count > record._wasmMixerF64.length) {
      record._wasmMixerF64 = new Float64Array(count);
      record._wasmMixerU8 = new Uint8Array(record._wasmMixerF64.buffer);
      // Pass dt=0: the clip clock already advanced on the first call above.
      // Re-emitting at the current time with dt=0 avoids a double clock step.
      count = window.__gosx_motion_mixer_update(record.wasmMixer, 0, reducedFlag, record._wasmMixerU8);
      if (count > record._wasmMixerF64.length) {
        count = record._wasmMixerF64.length;
      }
    }
    api.wasmDecodePose(record._wasmMixerF64, count, animatedTransforms);
  }

  function sceneApplyModelSkinPose(record: any, deltaTime: any, reduced: any) {
    if (!record || !record.animationApi || !record.nodes || !record.skins) {
      return;
    }
    if (record.clipSampler && record.clipSampler.pose(record)) return; // sampled: allocation-free path
    const animatedTransforms = record.animatedTransforms;
    if (animatedTransforms && typeof animatedTransforms.clear === "function") {
      animatedTransforms.clear();
    }
    if (record.explicitClips) {
      record.animationApi.sampleExplicitAnimation(record.explicitClips, record.model._crowdPose, animatedTransforms);
    } else if (record.clipSampler) { // sampled: a pure function of the last layers; deltaTime is ignored
      record.clipSampler.sample(record.sampledLayers, record.sampledLayerCount, animatedTransforms);
    } else if (sceneModelWasmMixerActive(record)) {
      sceneAdvanceWasmModelMixer(record, deltaTime, reduced, animatedTransforms);
    } else if (record.mixer) {
      record.mixer.update(deltaTime, function(targetNode: any, property: any, value: any) {
        let entry = animatedTransforms.get(targetNode);
        if (!entry) {
          entry = {};
          animatedTransforms.set(targetNode, entry);
        }
        entry[property] = Array.isArray(value) ? value.slice() : Array.from(value || []);
      });
    }
    // Animated morph weights. entry.modelMatrix is refreshed from the
    // record's live root transform every tick so a model-only move is never
    // folded with a stale matrix, and transform-only changes still re-apply
    // even when the sampled weights are unchanged (applyMorphPose detects
    // the matrix delta itself).
    if (record.morphTargets && record.morphTargets.length > 0) {
      for (let morphIndex = 0; morphIndex < record.morphTargets.length; morphIndex += 1) {
        const morphEntry = record.morphTargets[morphIndex];
        if (morphEntry && !morphEntry.skinned && record.rootTransform) {
          morphEntry.modelMatrix = record.rootTransform;
        }
      }
    }
    // Model-local node transforms (no root/model transform), shared by the
    // morph fold and rigid node TRS playback: animated TRS — including
    // per-frame sampled values with authored per-component fallbacks and
    // ancestor composition — without double-applying the model transform.
    // The world map for skinning is built separately below with
    // record.rootTransform, exactly as before.
    const hasMorphTargets = record.morphTargets && record.morphTargets.length > 0;
    const hasNodeAnimTargets = record.nodeAnimTargets && record.nodeAnimTargets.length > 0;
    const localNodeTransforms = hasMorphTargets || hasNodeAnimTargets
      ? record.animationApi.buildNodeTransforms(record.nodes, animatedTransforms, null, record.rootNodes, record.jointScales)
      : null;
    if (hasMorphTargets) {
      const morphApi = (typeof window !== "undefined" && window.__gosx_scene3d_gltf_api) || record.morphApi;
      if (morphApi && typeof morphApi.applyMorphPose === "function") {
        morphApi.applyMorphPose(record.morphTargets, animatedTransforms, localNodeTransforms, record.model && record.model.morphWeights);
      }
    }
    // Rigid node TRS playback for every emitted geometry kind. Mesh entries
    // compose animated node-world * authored instance-local * primitive-local
    // and apply the model/root transform once; points/lines entries get
    // genuinely new position arrays each rebuilt frame so the render caches
    // re-upload. A stopped/reset mixer hands back the authored full node map,
    // restoring the authored pose.
    if (hasNodeAnimTargets) {
      const nodeAnimApi = (typeof window !== "undefined" && window.__gosx_scene3d_gltf_api) || record.morphApi;
      if (nodeAnimApi && typeof nodeAnimApi.applyNodeAnimPose === "function") {
        for (let nodeAnimIndex = 0; nodeAnimIndex < record.nodeAnimTargets.length; nodeAnimIndex += 1) {
          const animEntry = record.nodeAnimTargets[nodeAnimIndex];
          if (animEntry) {
            animEntry.modelMatrix = record.rootTransform;
            animEntry.model = record.model;
          }
        }
        nodeAnimApi.applyNodeAnimPose(record.nodeAnimTargets, localNodeTransforms);
      }
    }
    const nodeTransforms = record.animationApi.buildNodeTransforms(record.nodes, animatedTransforms, record.rootTransform, record.rootNodes, record.jointScales);
    for (let index = 0; index < record.skins.length; index += 1) {
      const skin = record.skins[index];
      if (!skin) {
        continue;
      }
      skin.jointMatrices = record.animationApi.computeJointMatrices(skin, nodeTransforms);
      skin.rootTransform = record.rootTransform; // where the model is, for a node that follows it
    }
  }

  function sceneRegisterModelAnimationRecord(state: any, record: any) {
    if (!state || !record || (!record.mixer && !record.wasmMixerActive && !record.clipSampler)) {
      return;
    }
    if (!Array.isArray(state._modelAnimations)) {
      state._modelAnimations = [];
    }
    if (state._modelAnimations.indexOf(record) < 0) {
      state._modelAnimations.push(record);
    }
  }

  function sceneRegisterStaticModelLiveRecord(state: any, instanceModel: any, objectIDs: any) {
    if (!state || !instanceModel || !Array.isArray(instanceModel._live) || instanceModel._live.length === 0 || !Array.isArray(objectIDs) || objectIDs.length === 0) {
      return;
    }
    const modelCopy = Object.assign({}, instanceModel || {});
    const record = {
      id: typeof modelCopy.id === "string" ? modelCopy.id : "",
      model: modelCopy,
      live: modelCopy._live.slice(),
      objectIDs: objectIDs.slice(),
      rootTransform: sceneModelTransformMatrix(modelCopy),
      animation: "",
      animationSeq: "",
      poseDirty: false,
      staticModel: true,
    };
    if (!Array.isArray(state._modelSkins)) {
      state._modelSkins = [];
    }
    state._modelSkins.push(record);
  }

  async function scenePrepareModelSkinPlayback(state: any, asset: any, instanceModel: any, skinInstances: any, objectIDs: any, stagedObjects?: any, stagedPoints?: any) {
    if ((!sceneModelHasSkins(skinInstances) && !sceneModelHasWeightAnimations(asset) && !sceneModelHasNodeAnimations(asset) && !sceneModelHasOwnMorphs(asset, instanceModel))
      || !Array.isArray(asset.nodes) || !asset.nodes.length) {
      return;
    }

    let animationApi = null;
    try {
      animationApi = await ensureAnimationFeatureLoaded();
    } catch (error) {
      console.warn("[gosx] failed to load Scene3D animation support:", error && (error as Error).message ? (error as Error).message : error);
      return;
    }
    if (!animationApi || typeof animationApi.buildNodeTransforms !== "function" || typeof animationApi.computeJointMatrices !== "function"
      || typeof animationApi.initializeModelPlayback !== "function" || typeof animationApi.isModelPlaying !== "function" || typeof animationApi.applyModelAnimation !== "function") {
      return;
    }
    const record = {
      id: typeof instanceModel.id === "string" ? instanceModel.id : "",
      model: Object.assign({}, instanceModel || {}),
      live: Array.isArray(instanceModel && instanceModel._live) ? instanceModel._live.slice() : [],
      objectIDs: Array.isArray(objectIDs) ? objectIDs.slice() : [],
      nodes: asset.nodes,
      rootNodes: sceneModelRootNodes(asset.nodes),
      jointScales: sceneModelJointScales(asset.nodes, instanceModel.jointScales),
      skins: skinInstances,
      animatedTransforms: new Map(),
      rootTransform: sceneModelTransformMatrix(instanceModel),
      animationApi,
      mixer: null as any,
      animation: "",
      animationSeq: "",
      poseDirty: false, morphTargets: null as any, morphApi: null as any, nodeAnimTargets: null as any, explicitClips: null as any, wasmMixer: null as any, wasmMixerActive: null as any,
    };
    if (!Array.isArray(state._modelSkins)) {
      state._modelSkins = [];
    }
    state._modelSkins.push(record);

    // Per-instance morph fold entries: shared immutable source metadata, one
    // live vertices owner per instance. Registered only when the parsed asset
    // actually carries animated morphs. stagedObjects is optional; older call
    // sites that omit it simply register no morph entries.
    const morphTargets = [];
    if (Array.isArray(stagedObjects)) {
      for (let index = 0; index < stagedObjects.length; index += 1) {
        const entry = stagedObjects[index] && stagedObjects[index]._morphAnim;
        if (entry) {
          morphTargets.push(entry);
        }
      }
    }
    if (morphTargets.length > 0) {
      record.morphTargets = morphTargets;
      record.morphApi = typeof window !== "undefined" ? (window.__gosx_scene3d_gltf_api || null) : null;
    }
    // Rigid node TRS playback entries: one live record per emitted geometry
    // kind (mesh/points/lines), sharing the immutable loader metadata and
    // owning the per-instance live streams. Registered alongside morphs so
    // there is still exactly one animation/live record per model.
    const nodeAnimTargets = [];
    if (Array.isArray(stagedObjects)) {
      for (let index = 0; index < stagedObjects.length; index += 1) {
        const meshLive = stagedObjects[index] && stagedObjects[index]._nodeAnimLive;
        if (meshLive) {
          nodeAnimTargets.push(meshLive);
        }
      }
    }
    if (Array.isArray(stagedPoints)) {
      for (let index = 0; index < stagedPoints.length; index += 1) {
        const pointLive = stagedPoints[index] && stagedPoints[index]._nodeAnimLive;
        if (pointLive) {
          nodeAnimTargets.push(pointLive);
        }
      }
    }
    if (nodeAnimTargets.length > 0) {
      record.nodeAnimTargets = nodeAnimTargets;
      if (!record.morphApi && typeof window !== "undefined") {
        record.morphApi = window.__gosx_scene3d_gltf_api || null;
      }
    }

    const clips = sceneCloneModelAnimations(asset.animations);
    if (instanceModel._instancedGLB && instanceModel._crowdPose && animationApi.sampleExplicitAnimation) {
      record.explicitClips = clips;
      sceneApplyModelSkinPose(record, 0, false);
      return;
    }
    if (instanceModel.clipSampled === true && animationApi.configureSampledRecord) {
      animationApi.configureSampledRecord(state, record, clips, instanceModel);
      sceneRegisterModelAnimationRecord(state, record); sceneApplyModelSkinPose(record, 0, false);
      return;
    }
    const wantWasmMixer = clips.length > 0
      && typeof window !== "undefined"
      && window.__gosx_motion_wasm
      && typeof window.__gosx_motion_mixer_create === "function"
      && typeof animationApi.wasmClipJSON === "function";
    if (wantWasmMixer) {
      // P4-M3: route glTF clip playback through the Go WASM motion mixer.
      const handle = window.__gosx_motion_mixer_create();
      if (handle >= 1) {
        record.wasmMixer = handle;
        record.wasmMixerActive = true;
        for (let index = 0; index < clips.length; index += 1) {
          const clip = clips[index];
          window.__gosx_motion_mixer_add_clip(handle, clip.name, animationApi.wasmClipJSON(clip));
        }
        sceneRegisterModelAnimationRecord(state, record);
      }
    } else if (typeof animationApi.createMixer === "function") {
      if (clips.length) {
        const mixer = animationApi.createMixer();
        // Own the mixer before clip registration: addClip is extensible and may
        // throw, so failed transactional staging must still be able to dispose
        // the resource through the already-registered model record.
        record.mixer = mixer;
        for (let index = 0; index < clips.length; index += 1) {
          const clip = clips[index];
          mixer.addClip(clip.name, clip);
        }
        sceneRegisterModelAnimationRecord(state, record);
      }
    }

    animationApi.initializeModelPlayback(record, instanceModel);
    sceneApplyModelSkinPose(record, 0, false);
  }

  function sceneHasActiveModelAnimations(state: any) {
    const records = state && Array.isArray(state._modelAnimations) ? state._modelAnimations : [];
    return records.some(function(record: any) {
      return record.animationApi.isModelPlaying(record);
    });
  }

  function sceneAdvanceModelAnimations(state: any, deltaTime: any, reduced?: any) {
    const records = state && Array.isArray(state._modelAnimations) ? state._modelAnimations : [];
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record) {
        continue;
      }
      const playing = record.animationApi.isModelPlaying(record);
      if (!playing && !record.poseDirty) {
        continue;
      }
      record.poseDirty = false;
      sceneApplyModelSkinPose(record, deltaTime, reduced);
    }
  }

  function sceneModelRecordListensToEvent(record: any, eventName: any) {
    return Boolean(record && Array.isArray(record.live) && record.live.indexOf(eventName) >= 0);
  }

  function sceneModelLivePatchForRecord(record: any, payload: any) {
    if (!sceneIsPlainObject(payload)) {
      return null;
    }
    if (record && record.id && sceneIsPlainObject(payload[record.id])) {
      return payload[record.id];
    }
    return payload;
  }

  // An imported part shows a share of its own opacity, as its model fades. An
  // opaque one blends below the opacity that it had at rest.
  function sceneSetModelPartLook(object: any, change: any): boolean {
    const { blendMode, renderPass, depthWrite } = object, rest = sceneNumber(object.opacity, 1);
    const own = object._ownLook = Object.assign({ opacity: rest, rest, share: 1, look: { blendMode, renderPass, depthWrite } }, object._ownLook, change);
    const opacity = Math.max(0, Math.min(1, Math.min(1, sceneNumber(own.opacity, own.rest)) * own.share));
    if (object.opacity === opacity) return false;
    const blends = opacity < own.rest && own.look.renderPass === "opaque" && !(object.alphaCutoff > 0);
    Object.assign(object, blends ? { blendMode: "alpha", renderPass: "alpha", depthWrite: undefined } : own.look, { opacity, _rigidMaterialProfileStable: false });
    if (object._matRev >= 0) object._matRev += 1; // a cached material is renewed
    return true;
  }

  // A model rests at the opacity of its material, or 1. At rest 0, only the live one counts.
  function sceneApplyModelLiveOpacity(state: any, record: any, patch: any) {
    if (!state || !record || !sceneIsPlainObject(patch) || !sceneOwns(patch, "opacity")) return false;
    const model = record.model, rest = Math.min(1, sceneNumber(model?.materialOverride?.opacity, 1));
    const live = Math.max(0, Math.min(1, sceneNumber(patch.opacity, sceneNumber(model?.opacity, rest))));
    if (model) model.opacity = live;
    const share = rest > 0 ? { share: live / rest } : { share: live, opacity: 1 };
    return (record.objectIDs || []).map((id: string) => state.objects?.get?.(id)).filter((object: any) => object && sceneSetModelPartLook(object, share)).length > 0;
  }

  function sceneApplyStaticModelObjectTransform(state: any, record: any) {
    if (!state || !record || !record.staticModel || !Array.isArray(record.objectIDs)) {
      return false;
    }
    let changed = false;
    const modelMatrix = sceneModelTransformMatrix(record.model);
    const normalMatrix = sceneAffineNormalMatrix(modelMatrix);
    const orientation = sceneAffineDeterminant(modelMatrix, 0) < 0 ? -1 : 1;
    for (let index = 0; index < record.objectIDs.length; index += 1) {
      const object = state.objects && state.objects.get ? state.objects.get(record.objectIDs[index]) : null;
      sceneApplyModelObjectHiddenState(object, record.model);
      const local = object && object._modelLocalVertices;
      if (!object || !object.vertices || !local || !local.positions) {
        continue;
      }
      if (local === object.vertices && (changed = sceneApplyRigidModelPose(object, record.model, modelMatrix))) continue; // shared geometry
      object.vertices.positions = sceneModelTransformMeshFloats(local.positions, 3, function(x: any, y: any, z: any) {
        return sceneMatrixTransformInto({}, modelMatrix, x, y, z, 4, true);
      });
      if (local.normals && local.normals.length) {
        object.vertices.normals = sceneModelTransformMeshFloats(local.normals, 3, function(x: any, y: any, z: any) {
          return sceneNormalizeDirection(sceneMatrixTransformInto({}, normalMatrix, x, y, z, 3, false));
        });
      }
      if (local.tangents && local.tangents.length) {
        object.vertices.tangents = sceneModelTransformTangents(local.tangents, object.vertices.normals, record.model, orientation);
      }
      object.vertices.uvs = local.uvs;
      object.vertices.indices = sceneCloneModelMeshIndices(local.indices, orientation < 0, local.count);
      object.vertices.count = local.count;
      if (object.vertices.immutable === true) {
        object.vertices.revision = Math.max(0, sceneNumber(object.vertices.revision, 0)) + 1;
      }
      Object.assign(object, { static: false, _lodAt: modelMatrix.slice(12, 15) });
      changed = true;
    }
    return changed;
  }

  function sceneComputedPoseName(value: any) {
    const pose = String(value == null ? "" : value).trim();
    switch (pose) {
      case "guard":
      case "strike":
      case "kick":
      case "hit":
      case "down":
      case "surge":
      case "start":
        return pose;
      case "idle":
      default:
        return "idle";
    }
  }

  function sceneComputedPoseBaseID(id: any) {
    let base = String(id || "").trim();
    const suffixes = ["-guard", "-strike", "-kick", "-hit", "-down", "-surge", "-start"];
    for (let index = 0; index < suffixes.length; index += 1) {
      const suffix = suffixes[index];
      if (base.length > suffix.length && base.slice(base.length - suffix.length) === suffix) {
        base = base.slice(0, base.length - suffix.length);
        break;
      }
    }
    return base;
  }

  function sceneComputedPoseTargetID(recordID: any, pose: any) {
    const base = sceneComputedPoseBaseID(recordID);
    const normalized = sceneComputedPoseName(pose);
    if (!base || normalized === "idle") {
      return base;
    }
    return base + "-" + normalized;
  }

  function sceneComputedPoseRecordByID(state: any, id: any) {
    const want = String(id || "").trim();
    if (!want) {
      return null;
    }
    const records = Array.isArray(state && state._modelSkins) ? state._modelSkins : [];
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (record && String(record.id || "") === want) {
        return record;
      }
    }
    return null;
  }

  function sceneComputedPoseObject(state: any, id: any) {
    return state && state.objects && typeof state.objects.get === "function"
      ? state.objects.get(id)
      : null;
  }

  function sceneComputedPoseLocalVertices(object: any) {
    const local = object && object._modelLocalVertices;
    if (!local || !local.positions || typeof local.positions.length !== "number") {
      return null;
    }
    const count = Math.max(0, Math.floor(sceneNumber(local.count, 0)));
    if (count <= 0 || local.positions.length < count * 3) {
      return null;
    }
    return local;
  }

  function sceneComputedPoseFloat32Array(value: any) {
    if (!value || typeof value.length !== "number") {
      return null;
    }
    return value instanceof Float32Array ? value : new Float32Array(value);
  }

  function sceneComputedPoseBlendArray(object: any, cacheKey: any, source: any, target: any, tupleSize: any, alpha: any, normalizeVec3: any) {
    const sourceArray = sceneComputedPoseFloat32Array(source);
    const targetArray = sceneComputedPoseFloat32Array(target || source);
    const width = Math.max(1, Math.floor(sceneNumber(tupleSize, 1)));
    if (!sourceArray || !targetArray || sourceArray.length < width || targetArray.length < width) {
      return null;
    }
    const limit = Math.min(sourceArray.length, targetArray.length);
    let current = object && object[cacheKey];
    if (!current || current.length !== sourceArray.length) {
      current = new Float32Array(sourceArray);
      if (object) {
        object[cacheKey] = current;
      }
    }
    const t = Math.max(0, Math.min(1, sceneNumber(alpha, 0.45)));
    for (let index = 0; index + width - 1 < limit; index += width) {
      for (let component = 0; component < width; component += 1) {
        current[index + component] += (targetArray[index + component] - current[index + component]) * t;
      }
      if (normalizeVec3 && width >= 3) {
        const x = current[index];
        const y = current[index + 1];
        const z = current[index + 2];
        const length = Math.hypot(x, y, z);
        if (length > 0.000001) {
          current[index] = x / length;
          current[index + 1] = y / length;
          current[index + 2] = z / length;
        }
      }
    }
    return current;
  }

  function sceneComputedPosePriorArray(object: any, cacheKey: any, sourceArray: any) {
    const cached = object ? object[cacheKey] : null;
    if (cached && typeof cached.length === "number" && cached.length === sourceArray.length) {
      return new Float32Array(cached);
    }
    return new Float32Array(sourceArray);
  }

  function sceneComputedPoseApplyObjectMorph(object: any, sourceLocal: any, targetLocal: any, model: any, alpha: any) {
    if (!object || !object.vertices || !sourceLocal || !targetLocal) {
      return 0;
    }
    const sourceCount = Math.max(0, Math.floor(sceneNumber(sourceLocal.count, 0)));
    const targetCount = Math.max(0, Math.floor(sceneNumber(targetLocal.count, 0)));
    const count = Math.min(sourceCount, targetCount);
    if (count <= 0 || sourceLocal.positions.length < count * 3 || targetLocal.positions.length < count * 3) {
      return 0;
    }
    const sourcePositions = sourceLocal.positions.length === count * 3
      ? sourceLocal.positions
      : sourceLocal.positions.subarray(0, count * 3);
    const targetPositions = targetLocal.positions.length === count * 3
      ? targetLocal.positions
      : targetLocal.positions.subarray(0, count * 3);
    const priorPositions = sceneComputedPosePriorArray(object, "_computedPoseLocalPositions", sourcePositions);
    const morphedPositions = sceneComputedPoseBlendArray(object, "_computedPoseLocalPositions", sourcePositions, targetPositions, 3, alpha, false);
    if (!morphedPositions) {
      return 0;
    }

    // Reuse the existing plain object instead of replacing it on every event,
    // so renderer-owned caches hanging off computedMorph (packed GPU data
    // buffers, output buffers, bind groups) remain reusable across events.
    // Every public morph data field is reassigned each event so no stale
    // source/target/count/alpha/model data leaks through the reused object.
    let morphData = object.computedMorph;
    if (!morphData || typeof morphData !== "object") {
      morphData = {};
      object.computedMorph = morphData;
    }
    morphData.sourcePositions = priorPositions;
    morphData.targetPositions = targetPositions;
    morphData.uvs = sourceLocal.uvs;
    morphData.count = count;
    morphData.alpha = Math.max(0, Math.min(1, sceneNumber(alpha, 0.45)));
    morphData.modelMatrix = sceneModelTransformMatrix(model);

    const orientation = sceneAffineDeterminant(sceneModelTransformMatrix(model), 0) < 0 ? -1 : 1;
    object.vertices.positions = sceneModelTransformMeshFloats(morphedPositions, 3, function(x: any, y: any, z: any) {
      return sceneModelTransform({ x: x, y: y, z: z }, model, 0);
    });

    const sourceNormals = sourceLocal.normals && sourceLocal.normals.length >= count * 3
      ? sourceLocal.normals.subarray ? sourceLocal.normals.subarray(0, count * 3) : sourceLocal.normals
      : null;
    const targetNormals = targetLocal.normals && targetLocal.normals.length >= count * 3
      ? targetLocal.normals.subarray ? targetLocal.normals.subarray(0, count * 3) : targetLocal.normals
      : null;
    const priorNormals = sourceNormals
      ? sceneComputedPosePriorArray(object, "_computedPoseLocalNormals", sourceNormals)
      : null;
    const morphedNormals = sourceNormals
      ? sceneComputedPoseBlendArray(object, "_computedPoseLocalNormals", sourceNormals, targetNormals || sourceNormals, 3, alpha, true)
      : null;
    if (object.computedMorph) {
      object.computedMorph.sourceNormals = priorNormals;
      object.computedMorph.targetNormals = sourceNormals ? (targetNormals || sourceNormals) : null;
    }
    if (morphedNormals) {
      object.vertices.normals = sceneModelTransformMeshFloats(morphedNormals, 3, function(x: any, y: any, z: any) {
        return sceneNormalizeDirection(sceneObjectTransformNormal(model, { x: x, y: y, z: z }, 0));
      });
    }

    const sourceTangents = sourceLocal.tangents && sourceLocal.tangents.length >= count * 4
      ? sourceLocal.tangents.subarray ? sourceLocal.tangents.subarray(0, count * 4) : sourceLocal.tangents
      : null;
    const targetTangents = targetLocal.tangents && targetLocal.tangents.length >= count * 4
      ? targetLocal.tangents.subarray ? targetLocal.tangents.subarray(0, count * 4) : targetLocal.tangents
      : null;
    const priorTangents = sourceTangents
      ? sceneComputedPosePriorArray(object, "_computedPoseLocalTangents", sourceTangents)
      : null;
    const morphedTangents = sourceTangents
      ? sceneComputedPoseBlendArray(object, "_computedPoseLocalTangents", sourceTangents, targetTangents || sourceTangents, 4, alpha, true)
      : null;
    if (object.computedMorph) {
      object.computedMorph.sourceTangents = priorTangents;
      object.computedMorph.targetTangents = sourceTangents ? (targetTangents || sourceTangents) : null;
    }
    if (morphedTangents) {
      object.vertices.tangents = sceneModelTransformTangents(morphedTangents, object.vertices.normals, model, orientation);
    }

    object.vertices.uvs = sourceLocal.uvs;
    object.vertices.indices = sceneCloneModelMeshIndices(sourceLocal.indices, orientation < 0, count);
    object.vertices.count = count;
    object.static = false;
    sceneApplyModelObjectHiddenState(object, model);
    return count;
  }

  function sceneApplyModelComputedPose(state: any, record: any, patch: any) {
    if (!state || !record || !record.staticModel || !sceneOwns(patch, "computedPose")) {
      return false;
    }
    const pose = sceneComputedPoseName(patch.computedPose);
    const alpha = Math.max(0, Math.min(1, sceneNumber(patch.computedPoseAlpha, pose === "idle" ? 0.32 : 0.52)));
    const targetID = sceneComputedPoseTargetID(record.id, pose);
    const targetRecord = targetID === record.id ? record : sceneComputedPoseRecordByID(state, targetID);
    record.computedPose = pose;
    record.computedPoseAlpha = alpha;
    record.computedPoseTargetID = targetID;
    record.computedMorphObjects = 0;
    record.computedMorphVertices = 0;
    if (!targetRecord || !Array.isArray(record.objectIDs) || !Array.isArray(targetRecord.objectIDs)) {
      return false;
    }

    const count = Math.min(record.objectIDs.length, targetRecord.objectIDs.length);
    let changed = false;
    let morphObjects = 0;
    let morphVertices = 0;
    for (let index = 0; index < count; index += 1) {
      const object = sceneComputedPoseObject(state, record.objectIDs[index]);
      const targetObject = sceneComputedPoseObject(state, targetRecord.objectIDs[index]);
      const sourceLocal = sceneComputedPoseLocalVertices(object);
      const targetLocal = sceneComputedPoseLocalVertices(targetObject) || sourceLocal;
      const vertices = sceneComputedPoseApplyObjectMorph(object, sourceLocal, targetLocal, record.model, alpha);
      if (vertices <= 0) {
        continue;
      }
      changed = true;
      morphObjects += 1;
      morphVertices += vertices;
    }
    record.computedMorphObjects = morphObjects;
    record.computedMorphVertices = morphVertices;
    return changed;
  }

  function sceneApplyModelLivePatch(state: any, record: any, patch: any) {
    if (!record || !record.model || !sceneIsPlainObject(patch)) {
      return false;
    }
    const keys = ["x", "y", "z", "rotationX", "rotationY", "rotationZ", "scaleX", "scaleY", "scaleZ"];
    const hasComputedPose = sceneOwns(patch, "computedPose");
    let changed = sceneApplyModelLiveOpacity(state, record, patch);
    let shown = false;
    if (sceneOwns(patch, "visible")) {
      const nextVisible = sceneBool(patch.visible, true);
      if (record.model.visible !== nextVisible) {
        record.model.visible = nextVisible;
        changed = shown = true;
      }
    }
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (!Object.prototype.hasOwnProperty.call(patch, key)) {
        continue;
      }
      const next = sceneNumber(patch[key], sceneNumber(record.model[key], key.indexOf("scale") === 0 ? 1 : 0));
      if (record.model[key] === next) {
        continue;
      }
      record.model[key] = next;
      changed = true;
      shown = shown || key.indexOf("scale") === 0;
    }
    if (shown) sceneApplyModelRecordHiddenState(state, record);
    if (!changed && !hasComputedPose) {
      return false;
    }
    record.rootTransform = sceneModelTransformMatrix(record.model);
    let computedPoseChanged = false;
    if (hasComputedPose) {
      computedPoseChanged = sceneApplyModelComputedPose(state, record, patch);
    }
    if (record.staticModel && !computedPoseChanged) {
      sceneApplyStaticModelObjectTransform(state, record);
    }
    changed = changed || computedPoseChanged;
    if (!changed) {
      return false;
    }
    record.poseDirty = true;
    return true;
  }

  // sceneApplyModelRecordHiddenState shows or hides every object of a mounted
  // model after its visibility or scale changed. A static model re-reads it
  // with its transform; an animated or skinned one keeps its objects, so
  // without this a hidden player still skinned, drew and cast a shadow.
  function sceneApplyModelRecordHiddenState(state: any, record: any) {
    const ids = Array.isArray(record.objectIDs) ? record.objectIDs : [];
    for (let i = 0; i < ids.length; i += 1) {
      const object = state.objects && state.objects.get ? state.objects.get(ids[i]) : null;
      if (object) sceneApplyModelObjectHiddenState(object, record.model);
    }
  }

  function sceneApplyModelLiveEvent(state: any, eventName: any, payload: any) {
    const event = typeof eventName === "string" ? eventName.trim() : "";
    if (!event) {
      return false;
    }
    const records = state && Array.isArray(state._modelSkins) ? state._modelSkins : [];
    let changed = false;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!sceneModelRecordListensToEvent(record, event)) {
        continue;
      }
      const patch = sceneModelLivePatchForRecord(record, payload);
      changed = (window as any).__gosx_scene3d_motion_api?.modelUpdate(state, record, patch) || sceneApplyModelLivePatch(state, record, patch) || changed; // eased, with update timing
      changed = Boolean(record.animationApi && record.animationApi.applyModelAnimation(record, patch)) || changed;
    }
    return changed;
  }

  function sceneStaticModelHydrationKey(state: any, model: any, modelIndex: any) {
    if (!model || model.static !== true || model.animation || model.animationSeq ||
        model._inState || model._outState ||
        Array.isArray(model._live) && model._live.length > 0) {
      return "";
    }
    if (model._transition && ["in", "out", "update"].some(function(kind) {
      return model._transition[kind] && model._transition[kind].duration > 0;
    })) return "";
    // Normalized declarations include the asset, transform, fit and material
    // overrides. Texture variants are a separate asset-cache identity.
    const scope = state && state._modelTextureVariantScope;
    return JSON.stringify([modelIndex, model, scope && scope.key || ""]);
  }

  function sceneReusableStaticModelHydration(staged: any, state: any) {
    // Reuse only rigid mesh stages with no playback or auxiliary lifecycle
    // owners. Animated, live-bound and non-mesh models keep full staging.
    if (!staged || !staged.objects.length || staged.modelSkins.length ||
        staged.modelAnimations.length || staged.points.length || staged.labels.length ||
        staged.sprites.length || staged.html.length || staged.lights.length) return false;
    for (const object of staged.objects) {
      const vertices = object && object.vertices;
      if (!vertices || vertices.immutable !== true || vertices.revision !== 0 ||
          (state && state.objects.get(object.id) !== object)) return false;
    }
    return true;
  }

  function sceneRigidInstanceHydrationEligible(model: any, matrix: any) {
    if (!model || model.static === true && model._instancedGLB !== true || model.animation || model.animationSeq ||
        model._inState || model._outState || Array.isArray(model._live) && model._live.length) return false;
    if (model._transition && ["in", "out", "update"].some(function(kind) {
      return model._transition[kind] && model._transition[kind].duration > 0;
    })) return false;
    const determinant = sceneAffineDeterminant(matrix || sceneModelTransformMatrix(model), 0);
    // Nonnegative instanced scales may collapse during fades without changing
    // geometry identity. Mirrored declarations retain the winding/bake path.
    if (model._instancedGLB === true && model.scaleX >= 0 && model.scaleY >= 0 && model.scaleZ >= 0) {
      return Number.isFinite(determinant) && determinant >= 0;
    }
    return determinant > 0.000001;
  }

  function sceneRigidInstanceHydrationKey(state: any, model: any, matrix?: any) {
    if (!sceneRigidInstanceHydrationEligible(model, matrix)) return "";
    const template = sceneInstancedGLBHydrationTemplates.get(model);
    if (template) return '["instanced-glb",' + template + ',' + JSON.stringify([model.id,
      state && state._modelTextureVariantScope && state._modelTextureVariantScope.key || ""]) + ']';
    const declaration = Object.assign({}, model);
    for (const key of ["x", "y", "z", "rotationX", "rotationY", "rotationZ", "scaleX", "scaleY", "scaleZ", "parentMatrix"]) delete declaration[key];
    return JSON.stringify([declaration, state && state._modelTextureVariantScope && state._modelTextureVariantScope.key || ""]);
  }

  function sceneReusableRigidInstance(staged: any, state: any) {
    if (!staged || !staged.rigidInstanceModel) return false;
    if (sceneReusableStaticModelHydration(staged, state)) return true;
    if (state) for (const object of staged.objects) {
      if (state.objects.get(object.id) !== object) return false;
    }
    return Boolean(staged.model && staged.model._instancedGLB === true &&
      staged.modelSkins.length === 1 && staged.modelSkins[0].explicitClips &&
      !staged.modelSkins[0].mixer && !staged.modelSkins[0].wasmMixer &&
      !staged.modelAnimations.length && !staged.points.length && !staged.labels.length &&
      !staged.sprites.length && !staged.html.length && !staged.lights.length &&
      staged.objects.length);
  }

  function scenePrepareRigidInstancePatch(state: any, staged: any, model: any, matrix: any, scratch?: any) {
    if (!sceneReusableRigidInstance(staged, state)) return null;
    // Retained poses use the same asset fit as first hydration.
    if (model.fit && !model._fitBounds) {
      const fitBounds = staged.rigidInstanceModel._fitBounds;
      if (!fitBounds) return null;
      model = sceneModelHydrationAPI().withAssetFit(model, { bounds: fitBounds });
      matrix = sceneModelTransformMatrix(model);
    }
    // The packed path owns one workspace per actor. Its samples never
    // alias the committed rows, including when a later actor rejects.
    const patch = scratch || {}, tint = sceneInstancedGLBTints.get(model) || null;
    // Outside a crowd the color is part of the objects, so a new one needs new objects.
    if (staged.tint !== undefined && staged.tint !== tint && String(staged.tint) !== String(tint)) return null;
    let rows = patch.crowdRows, count = 0, groups = 0, sample = null, previous = null;
    for (const object of staged.objects) {
      const skin = object._crowdSkin;
      if (!skin) continue;
      if (!previous || previous.atlas !== skin.atlas || previous.poseRows !== skin.poseRows) {
        const buffers = patch.samples || (patch.samples = []);
        const out = buffers[groups] || (buffers[groups] = new Float32Array(3));
        sample = skin.poseRows(skin.atlas, model._crowdPose, out);
        previous = skin;
        groups++;
      }
      if (!sample || sample.length !== skin.rows.length) return null;
      if (!rows) rows = [];
      const row = rows[count] || (rows[count] = {});
      row.object = object;
      row.rows = sample;
      row.tint = tint;
      count++;
    }
    if (rows) rows.length = count;
    patch.crowdRows = count ? rows : null;
    // Only the packed path reuses a workspace. An all-crowd actor updates
    // every primitive's revision on commit, so its installed transform can
    // stay in the same slot as the pose changes. Other draws rely on a
    // changed matrix reference to signal movement.
    if (scratch && count && count === staged.objects.length && !staged.modelSkins?.length) {
      patch.liveMatrix ||= new Float32Array(16);
    } else {
      patch.liveMatrix = null;
    }
    patch.staged = staged;
    patch.model = model;
    // Ordinary Model entries reuse mutable matrices across commands.
    patch.matrix = sceneInstancedGLBHydrationTemplates.has(model) ? matrix : new Float32Array(matrix);
    patch.poseRevision = staged._poseRevision || 0;
    return patch;
  }

  function sceneCommitRigidInstancePatch(patch: any) {
    // Wait until all identities and samples validate before updating the
    // live matrix. Neither alternating model wrapper owns this buffer.
    if (patch.liveMatrix) {
      patch.liveMatrix.set(patch.matrix);
      patch.matrix = patch.liveMatrix;
    }
    // sceneCommitCrowdPoseUpdates touches every skinned primitive it writes.
    sceneCommitImportedModelPose(patch, sceneApplyModelSkinPose);
  }

  function sceneUpdateRigidInstancePoses(state: any, hydrationModels: any) {
    // The binary bridge supplies an optional third argument with its exact
    // batches. Ordinary declaration commands omit it and retain atomic staging.
    const poseBatches = arguments[2];
    const binary = Array.isArray(poseBatches);
    const records = state && state._hydratedModelRecords;
    const cache = records && records.rigidInstances;
    const pending = Boolean(state && (state._modelHydrationPromise || state._modelHydrationUncommitted));
    if (!cache || pending && (!binary || !poseBatches.length) || state._modelOwner && !state._modelOwner()) return false;
    if (binary && !pending && !Array.isArray(hydrationModels)) {
      const retained = window.__gosx_scene3d_command_bridge?.tryRetainedBinaryInstancePoses?.(state, poseBatches, records, sceneGetRetainedBinaryPoseBindings()) ?? null;
      if (retained !== null) return retained;
    }
    let models;
    if (binary && !Array.isArray(hydrationModels)) {
      // The bridge has applied these poses to their declared instances. Expand
      // only those batches: props and effects outside the frame must keep
      // their committed transforms, playback owners and pose revisions.
      models = [];
      const mounted = Array.isArray(state.instancedGLBMeshes) ? state.instancedGLBMeshes : [];
      const seenBatches = new Set();
      for (const batch of poseBatches) {
        if (!batch || typeof batch.id !== "string" || seenBatches.has(batch.id) || !Array.isArray(batch.instances)) return false;
        seenBatches.add(batch.id);
        const currentIndex = mounted.findIndex(function(candidate: any) { return candidate.id === batch.id; });
        if (currentIndex < 0) { if (pending) continue; return false; }
        const current = mounted[currentIndex];
        if (!Array.isArray(current.instances)) return false;
        let selected = current;
        if (pending) {
          const currentByID = new Map(current.instances.map(function(instance: any) { return [instance.id, instance]; }));
          const instances = [];
          const seenInstances = new Set();
          for (const pose of batch.instances) {
            if (!pose || seenInstances.has(pose.id)) return false;
            seenInstances.add(pose.id);
            const instance = currentByID.get(pose.id);
            if (instance) instances.push(instance);
          }
          selected = Object.assign({}, current, { instances });
        } else {
          if (current.instances.length !== batch.instances.length) return false;
          for (let index = 0; index < batch.instances.length; index++) {
            if (!batch.instances[index] || current.instances[index].id !== batch.instances[index].id) return false;
          }
        }
        const expanded = sceneInstancedGLBMeshToModels(selected, currentIndex);
        for (const model of expanded) models.push(model);
      }
    } else {
      models = Array.isArray(hydrationModels) ? hydrationModels : sceneHydrationModels(state, null);
    }
    if (!pending && !binary && models.length !== records.modelCount) return false;
    // Only the explicit binary frame can advance committed poses during a
    // declaration transaction. JSON membership/material replacement remains
    // atomic and does not move unrelated actors before its assets are ready.
    const requested = binary ? new Set() : null;
    if (requested) {
      for (const batch of poseBatches) {
        for (const instance of batch.instances) requested.add(batch.id + "/" + instance.id);
      }
    }
    const memberships = records.rigidInstancesByID instanceof Map ? records.rigidInstancesByID : null;
    const scope = sceneRigidMembershipScopeKey(state);
    const patches = [];
    const keys = new Set();
    for (let index = 0; index < models.length; index++) {
      const model = models[index];
      const id = sceneRigidMembershipModelID(model);
      if (requested && !requested.has(id)) continue;
      const matrix = sceneModelTransformMatrix(model);
      const template = id && sceneInstancedGLBHydrationTemplates.get(model);
      const membership = id && memberships && memberships.get(id);
      let key = "";
      if (membership) {
        if (!sceneRigidInstanceHydrationEligible(model, matrix) || !template ||
            membership.template !== template || membership.scope !== scope ||
            membership.staged !== cache.get(membership.key)) {
          if (pending) continue; // A different asset/template has no committed authority yet.
          return false;
        }
        key = membership.key;
      } else if (id) {
        if (pending) continue; // New identities stay staged until commit.
        return false;
      } else {
        key = sceneRigidInstanceHydrationKey(state, model, matrix);
      }
      if (!key) {
        const staticKey = sceneStaticModelHydrationKey(state, model, index);
        if (!staticKey || !sceneReusableStaticModelHydration(records.staticModels.get(staticKey), state)) return false;
        continue;
      }
      if (keys.has(key)) return false;
      const patch = scenePrepareRigidInstancePatch(state, cache.get(key), model, matrix);
      if (!patch) return false;
      keys.add(key);
      patches.push(patch);
    }
    // No compatible committed identities is a deferred pose, not a failure.
    // The ordered queue retains the latest frame for replay after hydration.
    if (pending && !patches.length) return true;
    // Validate every selected committed wrapper before changing any pose.
    for (const patch of patches) {
      sceneCommitRigidInstancePatch(patch);
      for (const object of patch.staged.objects) delete object._crowdMotion;
      patch.staged._poseRevision = patch.poseRevision + 1;
    }
    return true;
  }

  // sceneUpdateRigidInstanceMotion applies a decoded GSP3 MotionFrame (see
  // command-runtime.ts's decodeMotionFrame/applyMountedMotionFrame) to the
  // retained crowd render objects a MotionBatch's instances name. Unlike
  // sceneUpdateRigidInstancePoses, it never rebuilds a CPU-side transform
  // matrix or atlas pose row: it writes the instance's motion key and
  // animation state straight into object._crowdMotion.record, and the GPU
  // vertex shader (SCENE_CROWD_SKIN_MOTION_GLSL) derives the transform and
  // pose from that record and the per-frame u_now uniform. Because of that,
  // this function needs no positional re-derivation from state.models the
  // way sceneUpdateRigidInstancePoses does: an instance ID resolves straight
  // to its hydrated render objects through
  // state._hydratedModelRecords.rigidInstancesByID.
  //
  // A qualifying object must already carry _crowdSkin -- the SAME crowd
  // hydration PoseFrame/legacy playback uses (see sceneStageModelHydration's
  // "crowd" branch) -- so a MotionFrame targets an actor that was declared
  // with an initial animation, exactly like PoseFrame requires. _crowdMotion
  // is created lazily, on an object's FIRST motion frame, reusing that same
  // atlas: hydration does not need to know in advance which driving channel
  // (PoseFrame or MotionFrame) an actor will use.
  //
  // Fails closed (returns false, no partial writes) when: the hydration
  // cache is not ready, an instance ID has no crowd-skinned hydration, or
  // the WebGL crowd renderer has no prepareCrowdMotionShaders (any other
  // backend, or WebGL before its first crowd draw ever ran) -- see
  // scene/motion_frame.go's DispatchMotionFrame doc comment for how a caller
  // routes around that with options.fallbackPoseFrame or
  // options.fallbackCommands.
  //
  function sceneUpdateRigidInstanceMotion(state: any, batches: any) {
    const records = state && state._hydratedModelRecords;
    const cache = records && records.rigidInstances;
    const memberships = records && records.rigidInstancesByID instanceof Map ? records.rigidInstancesByID : null;
    const api = typeof window !== "undefined" ? window.__gosx_scene3d_animation_api : null;
    if (!cache || !memberships || !api || state._modelHydrationPromise || state._modelOwner && !state._modelOwner()) return false;
    if (!state._crowdRenderer || typeof state._crowdRenderer.prepareCrowdMotionShaders !== "function") return false;
    const resolved = [];
    for (const batch of batches) {
      for (const instance of batch.instances) {
        // InstancedGLB expansion stores hydrated models under batch/id.
        const membership = memberships.get(batch.id + "/" + instance.id);
        const staged = membership && membership.staged === cache.get(membership.key) ? membership.staged : null;
        //
        const skinned = staged ? staged.objects.filter(function(object: any) { return Boolean(object._crowdSkin); }) : null;
        if (!skinned || !skinned.length) return false;
        for (const object of skinned) {
          if (api.crowdMotionClipTable(object._crowdSkin.atlas).count > api.crowdMotionMaxClips) return false;
        }
        resolved.push({ skinned, instance });
      }
    }
    try {
      state._crowdRenderer.prepareCrowdMotionShaders();
    } catch (_error) {
      return false;
    }
    for (const entry of resolved) {
      for (const object of entry.skinned) {
        if (!object._crowdMotion) {
          object._crowdMotion = {
            atlas: object._crowdSkin.atlas,
            clipTable: api.crowdMotionClipTable(object._crowdSkin.atlas),
            record: new Float32Array(api.crowdMotionRecordFloats),
            localRadius: api.crowdMotionLocalRadius(object._crowdSkin.bounds),
            bounds: { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity },
            dirty: true,
          };
        }
        const motion = object._crowdMotion;
        const clipRow = api.crowdMotionClipIndex(motion.atlas, entry.instance.animation);
        api.crowdMotionWriteRecord(motion.record, entry.instance, clipRow);
        const bounds = motion.bounds;
        bounds.minX = bounds.minY = bounds.minZ = Infinity;
        bounds.maxX = bounds.maxY = bounds.maxZ = -Infinity;
        api.crowdMotionSweptBoundsInto(bounds, motion.record, motion.localRadius);
        motion.dirty = true; sceneCrowdBatchTouch(object);
      }
    }
    return true;
  }

  function sceneRigidMembershipModelID(model: any) {
    return model && model._instancedGLB === true ? String(model.id || "") : "";
  }

  function sceneRigidMembershipScopeKey(state: any) {
    return state && state._modelTextureVariantScope && state._modelTextureVariantScope.key || "";
  }

  function sceneRigidMembershipDescriptor(state: any, key: any, staged: any) {
    const model = staged && staged.model;
    const id = sceneRigidMembershipModelID(model);
    const template = model && sceneInstancedGLBHydrationTemplates.get(model);
    return id && template ? { id, key, staged, template, scope: sceneRigidMembershipScopeKey(state) } : null;
  }

  function sceneRigidMembershipSnapshotModel(model: any) {
    // InstancedGLB models are freshly expanded from a command-owned normalized
    // batch. normalizeSceneInstancedGLBMeshEntry already deep-snapshots every
    // nested authored shader/material field once per batch, and expansion
    // creates a new pose record per instance. Later commands replace the
    // batch array, so this record is already an immutable async snapshot.
    // Ordinary Model declarations retain the established deep clone because
    // their broader mutable/lifecycle contract is unchanged.
    return sceneInstancedGLBHydrationTemplates.has(model)
      ? model
      : sceneCloneHydrationModel(model);
  }

  function scenePlanRigidInstanceMembership(state: any, hydrationModels: any) {
    const records = state && state._hydratedModelRecords;
    const cache = records && records.rigidInstances;
    const statics = records && records.staticModels;
    if (!cache || !statics || state._modelHydrationPromise || state._modelOwner && !state._modelOwner()) return null;
    // Only reusable rigid/static collections enter this path. Animated,
    // auxiliary, lifecycle-bound and specialized records keep full hydration.
    if (records.modelCount !== cache.size + statics.size) return null;
    let models;
    try {
      const expanded = Array.isArray(hydrationModels) ? hydrationModels : sceneHydrationModels(state, null);
      models = expanded.map(sceneRigidMembershipSnapshotModel);
    } catch (_error) {
      return null;
    }
    const previousByID = records.rigidInstancesByID;
    if (!(previousByID instanceof Map)) return null;
    const scope = sceneRigidMembershipScopeKey(state);
    const keys = new Set();
    const staticKeys = new Set();
    const nextIDs = new Set();
    const entries = [];
    let changed = models.length !== records.modelCount;
    for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
      const model = models[modelIndex];
      const matrix = sceneModelTransformMatrix(model);
      const id = sceneRigidMembershipModelID(model);
      const template = id && sceneInstancedGLBHydrationTemplates.get(model);
      const previous = id && previousByID.get(id);
      let key = "";
      if (previous) {
        if (!sceneRigidInstanceHydrationEligible(model, matrix) || !template ||
            previous.template !== template || previous.scope !== scope ||
            previous.staged !== cache.get(previous.key)) return null;
        key = previous.key;
      } else {
        key = sceneRigidInstanceHydrationKey(state, model, matrix);
      }
      if (!key) {
        const staticKey = sceneStaticModelHydrationKey(state, model, modelIndex);
        const staged = staticKey && statics.get(staticKey);
        if (!staticKey || staticKeys.has(staticKey) || !sceneReusableStaticModelHydration(staged, state)) return null;
        staticKeys.add(staticKey);
        entries.push({ kind: "static", key: staticKey, staged, model, modelIndex });
        continue;
      }
      if (keys.has(key)) return null;
      keys.add(key);
      const staged = cache.get(key);
      if (staged) {
        if (previous && previous.staged !== staged) return null;
        const patch = scenePrepareRigidInstancePatch(state, staged, model, matrix);
        if (!patch) return null;
        entries.push({ kind: "rigid", key, staged, model, modelIndex, patch, membership: previous || null });
        continue;
      }
      // A changed key for the same actor means its template, appearance or
      // texture scope changed and retains full-hydration semantics.
      if (!id || nextIDs.has(id) || previous) return null;
      nextIDs.add(id);
      changed = true;
      entries.push({ kind: "add", key, staged: null as any, model, modelIndex, patch: null as any });
    }
    for (const [key, staged] of cache) {
      if (keys.has(key)) continue;
      if (!sceneRigidMembershipModelID(staged && staged.model)) return null;
      changed = true;
    }
    // Static membership/order changes take full hydration to prevent orphaned derived objects.
    if (staticKeys.size !== statics.size) return null;
    for (const key of statics.keys()) if (!staticKeys.has(key)) return null;
    return changed ? { state, records, models, entries, keys, scope } : null;
  }

  async function sceneCommitRigidInstanceMembership(plan: any) {
    const state = plan.state;
    state._modelHydrationUncommitted = true;
    const generation = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0)));
    const additions = plan.entries.filter(function(entry: any) { return entry.kind === "add"; });
    const results = await Promise.all(additions.map(function(entry: any) {
      return sceneModelHydrationAPI().stage(state, entry.model, entry.modelIndex, generation);
    }));
    if (!sceneModelHydrationIsCurrent({ state, generation }) || state._hydratedModelRecords !== plan.records ||
        sceneRigidMembershipScopeKey(state) !== plan.scope) {
      sceneDestroyStagedModelHydrations(results);
      return sceneModelHydrationOutcome(sceneModelHydrationCounts(plan.models.length), generation, "stale", false, true, "");
    }
    const failure = results.find(function(result) { return !result || result.ok !== true; });
    if (failure) {
      sceneDestroyStagedModelHydrations(results);
      return sceneModelHydrationOutcome(sceneModelHydrationCounts(plan.models.length), generation, "failed", false, false,
        failure && failure.stage || "unknown");
    }
    for (let index = 0; index < additions.length; index += 1) {
      const entry = additions[index];
      const staged = results[index].staged;
      const key = sceneRigidInstanceHydrationKey(state, entry.model);
      if (key !== entry.key || !sceneReusableRigidInstance(staged, null)) {
        sceneDestroyStagedModelHydrations(results);
        return hydrateSceneStateModels(state, null);
      }
      const patch = scenePrepareRigidInstancePatch(null, staged, entry.model, sceneModelTransformMatrix(entry.model));
      if (!patch) {
        sceneDestroyStagedModelHydrations(results);
        return hydrateSceneStateModels(state, null);
      }
      entry.staged = staged;
      entry.patch = patch;
    }
    // Revalidate every retained wrapper and all object IDs after asynchronous
    // staging. No committed matrix or membership changes before this point.
    const nextObjectIDs = new Set();
    const oldObjectIDs = new Set(Array.isArray(plan.records.objects) ? plan.records.objects : []);
    for (const entry of plan.entries) {
      if (entry.kind === "static") {
        if (!sceneReusableStaticModelHydration(entry.staged, state)) {
          sceneDestroyStagedModelHydrations(results); return hydrateSceneStateModels(state, null);
        }
      } else if (entry.kind === "rigid") {
        if (!sceneReusableRigidInstance(entry.staged, state)) {
          sceneDestroyStagedModelHydrations(results); return hydrateSceneStateModels(state, null);
        }
        // Independent binary poses may have advanced this committed identity
        // while an addition loaded. Keep that newer pose, not the plan snapshot.
        if (entry.patch.poseRevision !== (entry.staged._poseRevision || 0)) {
          const model = entry.staged.rigidInstanceModel;
          entry.patch = scenePrepareRigidInstancePatch(state, entry.staged, model, sceneModelTransformMatrix(model));
          if (!entry.patch) { sceneDestroyStagedModelHydrations(results); return hydrateSceneStateModels(state, null); }
        }
      }
      for (const object of entry.staged.objects) {
        if (nextObjectIDs.has(object.id)) {
          sceneDestroyStagedModelHydrations(results); return hydrateSceneStateModels(state, null);
        }
        if (entry.kind === "add" && state.objects.has(object.id) && !oldObjectIDs.has(object.id)) {
          sceneDestroyStagedModelHydrations(results); return hydrateSceneStateModels(state, null);
        }
        nextObjectIDs.add(object.id);
      }
    }
    if (!sceneModelHydrationIsCurrent({ state, generation }) || state._hydratedModelRecords !== plan.records ||
        sceneRigidMembershipScopeKey(state) !== plan.scope) {
      sceneDestroyStagedModelHydrations(results);
      return sceneModelHydrationOutcome(sceneModelHydrationCounts(plan.models.length), generation, "stale", false, true, "");
    }

    const hydrated: any = { modelCount: plan.entries.length, objects: [], points: [], labels: [], sprites: [], html: [], lights: [], staticModels: new Map(), rigidInstances: new Map(), rigidInstancesByID: new Map() };
    for (const entry of plan.entries) {
      if (entry.kind === "static") hydrated.staticModels.set(entry.key, entry.staged);
      else {
        for (const object of entry.staged.objects) {
          if (object._rigidMaterialProfileStable !== false) object._rigidMaterialProfileStable = true;
        }
        hydrated.rigidInstances.set(entry.key, entry.staged);
        const membership = entry.membership || sceneRigidMembershipDescriptor(state, entry.key, entry.staged);
        if (membership) hydrated.rigidInstancesByID.set(membership.id, membership);
      }
      for (const object of entry.staged.objects) hydrated.objects.push(object.id);
    }
    // Commit in one synchronous turn after complete validation. Removed model
    // wrappers are dropped only when they are still the committed object.
    for (const [key, staged] of plan.records.rigidInstances) {
      if (hydrated.rigidInstances.has(key)) continue;
      for (const object of staged.objects) {
        if (state.objects.get(object.id) === object) state.objects.delete(object.id);
      }
    }
    for (const entry of plan.entries) {
      if (entry.patch) sceneCommitRigidInstancePatch(entry.patch);
      if (entry.kind === "add") {
        for (const object of entry.staged.objects) state.objects.set(object.id, object);
      }
    }
    // Retain the playback owners for surviving identities and drop only
    // retired owners; CPU deformation storage must not grow across waves.
    state._modelSkins = [];
    for (const staged of hydrated.rigidInstances.values()) {
      Array.prototype.push.apply(state._modelSkins, staged.modelSkins);
    }
    state._hydratedModelRecords = hydrated;
    state._modelHydrationUncommitted = false;
    const counts = sceneModelHydrationCounts(plan.entries.length);
    counts.objects = hydrated.objects.length;
    publishSceneModelHydrationStatus(state._modelStatusMount, "committed", {
      generation,
      currentGeneration: generation,
      committed: true,
      counts,
    });
    gosxSceneEmit("info", "model-membership-committed", Object.assign({ generation, committed: true, stale: false }, counts));
    return sceneModelHydrationOutcome(counts, generation, "committed", true, false, "");
  }

  function sceneReconcileRigidInstanceMembership(state: any, hydrationModels: any) {
    const plan = scenePlanRigidInstanceMembership(state, hydrationModels);
    return plan ? sceneCommitRigidInstanceMembership(plan) : null;
  }
