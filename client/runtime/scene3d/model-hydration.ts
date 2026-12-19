function createSceneModelHydration(host: any, ...values: any[]) {
  const [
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
  ] = values.length
    ? values
    : [host.sceneBool, host.normalizeSceneMaterialKind, host.sceneObjectMaterialKindValue, host.sceneObjectMaterialValue, host.ensureAnimationFeatureLoaded, host.ensureGLTFFeatureLoaded, host.gosxSceneEmit,
      host.normalizeSceneHTML, host.normalizeSceneLabel, host.normalizeSceneLight, host.normalizeSceneObject,
      host.normalizeScenePointsEntry, host.normalizeSceneSprite, host.publishSceneModelAssetStatus,
      host.publishSceneModelHydrationStatus, host.sceneAffineDeterminant, host.sceneAffineNormalMatrix,
      host.sceneApplyModelObjectHiddenState, host.sceneApplyModelSkinPose,
      host.sceneClearHydratedModelRecords, host.sceneCloneModelMeshIndices,
      host.sceneCrowdBatchTouch, host.sceneDestroyModelWasmMixers,
      host.sceneDestroyStagedModelHydrations, host.sceneInstancedGLBBatchIDs,
      host.sceneInstancedGLBBatchParents, host.sceneInstancedGLBTints, host.sceneMergeModelGear,
      host.sceneMatrixTransformInto, host.sceneModelAssetCache, host.sceneModelAssetReady,
      host.sceneModelHasNodeAnimations,
      host.sceneModelHasOwnMorphs, host.sceneModelHasSkins, host.sceneModelHasWeightAnimations,
      host.sceneModelHydrationIsCurrent, host.sceneModelHydrationOutcome, host.sceneModelMaxScale,
      host.sceneModelTransform, host.sceneModelTransformMatrix,
      host.sceneModelTransformMeshFloats, host.sceneModelTransformTangents,
      host.sceneNormalizeDirection, host.sceneNumber, host.scenePrepareModelSkinPlayback,
      host.sceneRegisterStaticModelLiveRecord, host.sceneReusableRigidInstance,
      host.sceneReusableStaticModelHydration, host.sceneRigidInstanceHydrationKey,
      host.sceneRigidMembershipDescriptor, host.sceneRigidPrimitiveGeometry, host.sceneRotatePoint,
      host.sceneStaticModelHydrationKey, host.sceneTypedFloatArray];
  const namedSceneInstantiateModelAttachments = !values.length && host && typeof host.sceneInstantiateModelAttachments === "function" ? host.sceneInstantiateModelAttachments : null;
  const SCENE_MATERIAL_OVERRIDE_SOURCE_KEYS = ["material", "materialKind", "detail", "color", "texture", "opacity", "emissive", "emissiveColor", "normalScale", "occlusionStrength", "blendMode", "renderPass", "wireframe", "roughness", "metalness", "ior", "specularIntensity", "specularColor", "diffuseTransmission", "diffuseTransmissionColor", "diffuseTransmissionMap", "diffuseTransmissionColorMap", "alphaCutoff", "unlit", "clearcoat", "sheen", "thickness", "thicknessMap", "specularAA", "attenuationDistance", "attenuationColor", "transmission", "iridescence", "anisotropy", "rimColor", "rimPower", "rimStrength", "normalMap", "roughnessMap", "metalnessMap", "occlusionMap", "emissiveMap", "specularIntensityMap", "specularColorMap", "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "textureDescriptors", "clearcoatRoughness", "clearcoatRoughnessMap", "clearcoatNormalMap", "clearcoatNormalScale", "sheenColor", "sheenRoughness", "sheenColorMap", "sheenRoughnessMap", "transmissionMap", "dispersion", "iridescenceIOR", "iridescenceThicknessMin", "iridescenceThicknessMax", "iridescenceThicknessMap", "anisotropyRotation", "anisotropyMap", "subsurface", "customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL", "customUniforms", "shaderBackend", "shaderLayout", "shaderSource", "shaderSourceFiles"];
  const SCENE_MATERIAL_OVERRIDE_BEFORE_CUTOFF_KEYS = ["detail", "color", "texture", "opacity", "emissive", "emissiveColor", "normalScale", "occlusionStrength", "blendMode", "renderPass", "wireframe", "roughness", "metalness", "ior", "specularIntensity", "specularColor"];
  const SCENE_MATERIAL_OVERRIDE_AFTER_UNLIT_KEYS = ["clearcoat", "sheen", "transmission", "thickness", "thicknessMap", "specularAA", "attenuationDistance", "attenuationColor", "iridescence", "anisotropy", "rimColor", "rimPower", "rimStrength", "normalMap", "roughnessMap", "metalnessMap", "occlusionMap", "emissiveMap", "specularIntensityMap", "specularColorMap", "diffuseTransmissionMap", "diffuseTransmissionColorMap", "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "textureDescriptors", "clearcoatRoughness", "clearcoatRoughnessMap", "clearcoatNormalMap", "clearcoatNormalScale", "sheenColor", "sheenRoughness", "sheenColorMap", "sheenRoughnessMap", "diffuseTransmission", "diffuseTransmissionColor", "transmissionMap", "dispersion", "iridescenceIOR", "iridescenceThicknessMin", "iridescenceThicknessMax", "iridescenceThicknessMap", "anisotropyRotation", "anisotropyMap", "subsurface", "customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL", "customUniforms", "shaderBackend", "shaderLayout", "shaderSource", "shaderSourceFiles"];
  function sceneModelMaterialOverrideSource(model: any) {
    if (!model || typeof model !== "object") return null;
    if (model.materialOverride && typeof model.materialOverride === "object") return model.materialOverride;
    const keys = SCENE_MATERIAL_OVERRIDE_SOURCE_KEYS;
    for (let index = 0; index < keys.length; index += 1) if (Object.prototype.hasOwnProperty.call(model, keys[index])) return model;
    return null;
  }
  function sceneSnapshotSpecularOverrideColor(value: any) {
    if (Array.isArray(value)) return value.slice();
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return new (value.constructor as any)(value);
    return value;
  }
  const SCENE_MATERIAL_OVERRIDE_COLOR3_KEYS = new Set(["specularColor", "emissiveColor", "rimColor", "diffuseTransmissionColor"]);
  function sceneAssignMaterialOverride(next: any, material: any, sourceKey: any, targetKey: any, override: any) {
    if (!override || !Object.prototype.hasOwnProperty.call(override, sourceKey)) return;
    const key = targetKey || sourceKey;
    if (SCENE_MATERIAL_OVERRIDE_COLOR3_KEYS.has(sourceKey)) {
      next[key] = sceneSnapshotSpecularOverrideColor(override[sourceKey]);
      if (material) material[key] = sceneSnapshotSpecularOverrideColor(override[sourceKey]);
      return;
    }
    next[key] = override[sourceKey];
    if (material) material[key] = override[sourceKey];
  }
  function sceneApplyMaterialOverride(raw: any, model: any) {
    const override = sceneModelMaterialOverrideSource(model);
    if (!override) return raw && typeof raw === "object" ? Object.assign({}, raw) : {};
    const next = raw && typeof raw === "object" ? Object.assign({}, raw) : {};
    const material = next.material && typeof next.material === "object" ? Object.assign({}, next.material) : null;
    const namedMaterialOverride = typeof override.material === "string" && override.material.trim();
    if (typeof override.materialKind === "string" && override.materialKind) {
      next.materialKind = override.materialKind;
      if (typeof next.material === "string") next.material = override.materialKind;
      if (material) material.kind = override.materialKind;
    }
    if (namedMaterialOverride) next.material = override.material.trim();
    for (let index = 0; index < SCENE_MATERIAL_OVERRIDE_BEFORE_CUTOFF_KEYS.length; index += 1) { const key = SCENE_MATERIAL_OVERRIDE_BEFORE_CUTOFF_KEYS[index]; sceneAssignMaterialOverride(next, material, key, key, override); }
    if (override.alphaCutoff !== undefined) sceneAssignMaterialOverride(next, material, "alphaCutoff", "alphaCutoff", override);
    const unlitOverride = sceneBool(override.unlit, undefined);
    if (unlitOverride !== undefined) { next.unlit = unlitOverride; if (material) material.unlit = unlitOverride; }
    for (let index = 0; index < SCENE_MATERIAL_OVERRIDE_AFTER_UNLIT_KEYS.length; index += 1) { const key = SCENE_MATERIAL_OVERRIDE_AFTER_UNLIT_KEYS[index]; sceneAssignMaterialOverride(next, material, key, key, override); }
    // Imported glTF descriptors take precedence over URL fields. Retire
    // only the replaced slots and keep the original asset immutable.
    const inherited = material?.textureDescriptors || raw?.textureDescriptors;
    if (inherited || override.textureDescriptors) {
      let updated = override.textureDescriptors ? { ...inherited, ...override.textureDescriptors } : null;
      for (const key of Object.keys(override)) {
        if (key !== "texture" && !key.endsWith("Map")) continue;
        const slot = key === "texture" ? "baseColor" : key.slice(0, -3);
        if (!inherited?.[slot] || override.textureDescriptors?.[slot]) continue;
        updated ??= { ...inherited };
        delete updated[slot];
      }
      if (updated) {
        next.textureDescriptors = updated;
        if (material) material.textureDescriptors = updated;
      }
    }
    if (material && !namedMaterialOverride) next.material = material;
    return next;
  }
  function sceneCrowdPrimitiveMaterialEligible(raw: any, model: any) {
    const source = sceneApplyMaterialOverride(raw, model);
    if (normalizeSceneMaterialKind(sceneObjectMaterialKindValue(source)) !== "standard") return false;
    for (const key of ["customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL", "shaderBackend", "shaderSource"]) { const value = sceneObjectMaterialValue(source, key); if (typeof value === "string" && value.trim()) return false; }
    const uniforms = sceneObjectMaterialValue(source, "customUniforms");
    if (uniforms && typeof uniforms === "object" && Object.keys(uniforms).length) return false;
    const opacity = sceneObjectMaterialValue(source, "opacity");
    if (opacity != null && (!Number.isFinite(Number(opacity)) || Number(opacity) < 1)) return false;
    const blend = sceneObjectMaterialValue(source, "blendMode");
    if (blend && blend !== "opaque" && blend !== "normal") return false;
    const pass = sceneObjectMaterialValue(source, "renderPass");
    return (!pass || pass === "opaque") && source.wireframe !== true;
  }
  function sceneModelLocalTransformVector(point: any, model: any) {
    const local = point && typeof point === "object" ? point : { x: 0, y: 0, z: 0 };
    return sceneRotatePoint(
      {
        x: local.x * sceneNumber(model && model.scaleX, 1),
        y: local.y * sceneNumber(model && model.scaleY, 1),
        z: local.z * sceneNumber(model && model.scaleZ, 1),
      },
      sceneNumber(model && model.rotationX, 0),
      sceneNumber(model && model.rotationY, 0),
      sceneNumber(model && model.rotationZ, 0),
    );
  }

  function sceneModelFitMode(value: any) {
    switch (String(value || "").trim().toLowerCase()) {
      case "bounds":
      case "bound":
      case "contain":
      case "fit":
      case "max-dimension":
        return "contain";
      default:
        return "";
    }
  }

  function sceneModelFitAlign(value: any) {
    switch (String(value || "").trim().toLowerCase()) {
      case "none":
        return "none";
      case "bottom":
      case "center-bottom":
        return "center-bottom";
      case "center-min-y":
      case "center-min":
      case "water-center-min-y":
        return "center-min-y";
      case "center":
      default:
        return "center";
    }
  }

  function sceneModelBoundsNumber(value: any) {
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function sceneModelFinalizeBounds(bounds: any) {
    if (!bounds) {
      return null;
    }
    const minX = sceneModelBoundsNumber(bounds.minX);
    const minY = sceneModelBoundsNumber(bounds.minY);
    const minZ = sceneModelBoundsNumber(bounds.minZ);
    const maxX = sceneModelBoundsNumber(bounds.maxX);
    const maxY = sceneModelBoundsNumber(bounds.maxY);
    const maxZ = sceneModelBoundsNumber(bounds.maxZ);
    if (minX == null || minY == null || minZ == null || maxX == null || maxY == null || maxZ == null) {
      return null;
    }
    if (maxX < minX || maxY < minY || maxZ < minZ) {
      return null;
    }
    const width = maxX - minX;
    const height = maxY - minY;
    const depth = maxZ - minZ;
    return {
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      width,
      height,
      depth,
      centerX: (minX + maxX) * 0.5,
      centerY: (minY + maxY) * 0.5,
      centerZ: (minZ + maxZ) * 0.5,
      maxDimension: Math.max(width, height, depth),
    };
  }

  function sceneModelNormalizeAssetBounds(value: any) {
    return value && typeof value === "object" ? sceneModelFinalizeBounds(value) : null;
  }

  function sceneModelWithAssetFit(model: any, asset: any) {
    const mode = sceneModelFitMode(model && model.fit);
    const target = Math.max(0, sceneNumber(model && model.bounds, 0));
    const bounds = sceneModelNormalizeAssetBounds(asset && asset.bounds);
    if (!mode || target <= 0 || !bounds || !(bounds.maxDimension > 0)) {
      return model;
    }
    const fitScale = target / bounds.maxDimension;
    if (!Number.isFinite(fitScale) || fitScale <= 0) {
      return model;
    }
    const align = sceneModelFitAlign(model && model.fitAlign);
    const offset = { x: 0, y: 0, z: 0 };
    if (align !== "none") {
      offset.x = -bounds.centerX * fitScale;
      offset.z = -bounds.centerZ * fitScale;
      if (align === "center-bottom") {
        offset.y = -bounds.minY * fitScale;
      } else {
        offset.y = -bounds.centerY * fitScale;
        if (align === "center-min-y") {
          offset.y -= bounds.minY * fitScale;
        }
      }
    }
    const translated = sceneModelLocalTransformVector(offset, model);
    const fitted = Object.assign({}, model, {
      x: sceneNumber(model && model.x, 0) + translated.x,
      y: sceneNumber(model && model.y, 0) + translated.y,
      z: sceneNumber(model && model.z, 0) + translated.z,
      scaleX: sceneNumber(model && model.scaleX, 1) * fitScale,
      scaleY: sceneNumber(model && model.scaleY, 1) * fitScale,
      scaleZ: sceneNumber(model && model.scaleZ, 1) * fitScale,
    });
    fitted._fitScale = fitScale;
    fitted._fitBounds = bounds;
    fitted._fitAlign = align;
    return fitted;
  }

  function resolveSceneModelAssetURL(baseSrc: any, value: any) {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) {
      return "";
    }
    try {
      const baseURL = new URL(baseSrc || "", window.location.href).toString();
      return new URL(raw, baseURL).toString();
    } catch (_error) {
      return raw;
    }
  }

  function resolveSceneModelObjectURLs(baseSrc: any, rawObject: any) {
    if (!rawObject || typeof rawObject !== "object") {
      return rawObject;
    }
    const resolved = Object.assign({}, rawObject);
    if (typeof resolved.texture === "string" && resolved.texture.trim()) {
      resolved.texture = resolveSceneModelAssetURL(baseSrc, resolved.texture);
    }
    if (resolved.material && typeof resolved.material === "object") {
      const material = Object.assign({}, resolved.material);
      if (typeof material.texture === "string" && material.texture.trim()) {
        material.texture = resolveSceneModelAssetURL(baseSrc, material.texture);
      }
      resolved.material = material;
    }
    return resolved;
  }

  function sceneModelRotateDirection(point: any, model: any) {
    const rotated = sceneRotatePoint(
      point && typeof point === "object" ? point : { x: 0, y: 0, z: 0 },
      sceneNumber(model && model.rotationX, 0),
      sceneNumber(model && model.rotationY, 0),
      sceneNumber(model && model.rotationZ, 0),
    );
    const parent = model && model.parentMatrix;
    return !parent ? rotated : sceneNormalizeDirection(
      sceneMatrixTransformInto({}, parent, rotated.x, rotated.y, rotated.z, 4, false),
    );
  }

  function sceneModelIdentityBindMatrices(jointCount: any) {
    const matrices = new Float32Array(Math.max(0, jointCount) * 16);
    for (let index = 0; index < jointCount; index += 1) {
      matrices[index * 16] = 1;
      matrices[index * 16 + 5] = 1;
      matrices[index * 16 + 10] = 1;
      matrices[index * 16 + 15] = 1;
    }
    return matrices;
  }

  function sceneCloneModelSkin(skin: any) {
    if (!skin || typeof skin !== "object") {
      return null;
    }
    const joints = Array.isArray(skin.joints) ? skin.joints.slice() : [];
    if (!joints.length || joints.length > 256) {
      return null;
    }
    let inverseBindMatrices = skin.inverseBindMatrices instanceof Float32Array
      ? new Float32Array(skin.inverseBindMatrices)
      : sceneTypedFloatArray(skin.inverseBindMatrices);
    if (inverseBindMatrices.length < joints.length * 16) {
      inverseBindMatrices = sceneModelIdentityBindMatrices(joints.length);
    } else if (inverseBindMatrices.length !== joints.length * 16) {
      inverseBindMatrices = inverseBindMatrices.slice(0, joints.length * 16);
    }
    return {
      index: typeof skin.index === "number" ? skin.index : null,
      name: typeof skin.name === "string" ? skin.name : "",
      joints,
      inverseBindMatrices,
      skeleton: skin.skeleton != null ? skin.skeleton : null,
    };
  }

  function sceneCloneModelSkins(skins: any) {
    return Array.isArray(skins) ? skins.map(sceneCloneModelSkin) : [];
  }

  function sceneApplyModelLOD(instanced: any, model: any) {
    if (!instanced || !model || !model.lodGroup) {
      return;
    }
    instanced.lodGroup = model.lodGroup;
    instanced.lodLevel = model.lodLevel;
    instanced.lodMinDistance = model.lodMinDistance;
    instanced.lodMaxDistance = model.lodMaxDistance;
  }

  function sceneApplyModelRenderFlags(instanced: any, model: any) {
    if (!instanced || !model) return;
    if (model.parentNode) instanced.parentNode = model.parentNode;
    if (typeof model.castShadow === "boolean") instanced.castShadow = model.castShadow;
    if (typeof model.receiveShadow === "boolean") instanced.receiveShadow = model.receiveShadow;
    if (typeof model.planarReflection === "boolean") instanced.planarReflection = model.planarReflection;
    if (typeof model.staticShadow === "boolean") instanced.staticShadow = model.staticShadow;
  }

  function sceneApplyModelMaterialName(instanced: any, model: any) {
    if (!instanced || !model || typeof model.material !== "string" || !model.material.trim()) {
      return;
    }
    instanced.material = model.material.trim();
  }

  function sceneModelPrimitiveObject(object: any, model: any, prefix: string) {
    const instanced = Object.assign({}, object, {
      id: prefix + "/" + (object.id || "object"),
      x: 0,
      y: 0,
      z: 0,
      rotationX: sceneNumber(object.rotationX, 0) + sceneNumber(model && model.rotationX, 0),
      rotationY: sceneNumber(object.rotationY, 0) + sceneNumber(model && model.rotationY, 0),
      rotationZ: sceneNumber(object.rotationZ, 0) + sceneNumber(model && model.rotationZ, 0),
    });
    const positioned = sceneModelTransform({ x: object.x, y: object.y, z: object.z }, model, 0);
    instanced.x = positioned.x;
    instanced.y = positioned.y;
    instanced.z = positioned.z;
    const scaleX = Math.abs(sceneNumber(model && model.scaleX, 1));
    const scaleY = Math.abs(sceneNumber(model && model.scaleY, 1));
    const scaleZ = Math.abs(sceneNumber(model && model.scaleZ, 1));
    switch (object.kind) {
      case "cube":
        if (Math.abs(scaleX - scaleY) > 0.0001 || Math.abs(scaleX - scaleZ) > 0.0001) {
          instanced.kind = "box";
          instanced.width = sceneNumber(object.size, 1.2) * scaleX;
          instanced.height = sceneNumber(object.size, 1.2) * scaleY;
          instanced.depth = sceneNumber(object.size, 1.2) * scaleZ;
        } else {
          instanced.size = sceneNumber(object.size, 1.2) * scaleX;
        }
        break;
      case "sphere":
        instanced.radius = sceneNumber(object.radius, sceneNumber(object.size, 1.2) / 2) * Math.max(scaleX, scaleY, scaleZ);
        break;
      default:
        instanced.width = sceneNumber(object.width, sceneNumber(object.size, 1.2)) * scaleX;
        instanced.height = sceneNumber(object.height, sceneNumber(object.size, 1.2)) * scaleY;
        instanced.depth = sceneNumber(object.depth, sceneNumber(object.size, 1.2)) * scaleZ;
        break;
    }
    if (model && model.static !== null) {
      instanced.static = Boolean(model.static);
    }
    if (model && typeof model.pickable === "boolean") {
      instanced.pickable = model.pickable;
    }
    sceneApplyModelObjectHiddenState(instanced, model);
    sceneApplyModelMaterialName(instanced, model);
    sceneApplyModelRenderFlags(instanced, model);
    sceneApplyModelLOD(instanced, model);
    return normalizeSceneObject(instanced, prefix);
  }

  function sceneModelLineObject(object: any, model: any, prefix: string, nodeAnimSource: any) {
    const instanced = Object.assign({}, object, {
      id: prefix + "/" + (object.id || "object"),
      points: object.points,
      lineSegments: sceneCloneModelLineSegments(object.lineSegments),
      parentMatrix: sceneModelTransformMatrix(model),
    });
    if (model && model.static !== null) {
      instanced.static = Boolean(model.static);
    }
    if (nodeAnimSource) {
      // Rigid node TRS playback changes geometry every pose tick; a static
      // bake would freeze the first frame even when model.static was true.
      instanced.static = false;
    }
    if (model && typeof model.pickable === "boolean") {
      instanced.pickable = model.pickable;
    }
    sceneApplyModelObjectHiddenState(instanced, model);
    sceneApplyModelMaterialName(instanced, model);
    sceneApplyModelRenderFlags(instanced, model);
    sceneApplyModelLOD(instanced, model);
    const normalized = normalizeSceneObject(instanced, prefix);
    if (nodeAnimSource && nodeAnimSource.basePositions) {
      normalized._nodeAnimLive = {
        kind: "lines",
        nodeIndex: nodeAnimSource.nodeIndex,
        instanceMatrix: nodeAnimSource.instanceMatrix || null,
        nodeMatrix: nodeAnimSource.nodeMatrix || null,
        basePositions: nodeAnimSource.basePositions,
        object: normalized,
        modelBase: {
          x: object.x,
          y: object.y,
          z: object.z,
          rotationX: object.rotationX,
          rotationY: object.rotationY,
          rotationZ: object.rotationZ,
        },
        modelMatrix: null,
        model: null,
        lastNodeMatrix: null,
        lastModelMatrix: null,
      };
    }
    return normalized;
  }

  function sceneCloneModelLineSegments(segments: any) {
    return Array.isArray(segments) ? segments.map(function(pair) {
      return Array.isArray(pair) ? pair.slice(0, 2) : pair;
    }) : [];
  }

  function sceneApplyModelPointOverride(point: any, model: any) {
    const override = Object.assign({}, point);
    if (!model || typeof model !== "object") {
      return override;
    }
    if (typeof model.material === "string" && model.material.trim()) {
      override.material = model.material.trim();
    }
    if (typeof model.color === "string" && model.color) {
      override.color = model.color;
    }
    if (typeof model.style === "string" && model.style) {
      override.style = model.style;
    }
    if (model.size != null) {
      override.size = model.size;
    }
    if (model.opacity != null) {
      override.opacity = model.opacity;
    }
    if (typeof model.blendMode === "string" && model.blendMode) {
      override.blendMode = model.blendMode;
    }
    if (model.depthWrite != null) {
      override.depthWrite = model.depthWrite;
    }
    if (model.attenuation != null) {
      override.attenuation = model.attenuation;
    }
    return override;
  }

  function sceneInstantiateModelPointsEntry(rawPoint: any, model: any, prefix: string, index: number) {
    const source = sceneApplyModelPointOverride(rawPoint, model);
    const nodeAnimSource = rawPoint && rawPoint._nodeAnim ? rawPoint._nodeAnim : null;
    const normalized = normalizeScenePointsEntry(source, index, null);
    const positions = normalized._cachedPos || normalized.positions;
    const instanced = Object.assign({}, normalized, {
      id: prefix + "/" + normalized.id,
      positions,
      parentMatrix: sceneModelTransformMatrix(model),
    });
    if (positions instanceof Float32Array) {
      instanced._cachedPos = positions;
    }
    if (normalized._cachedSizes) {
      instanced._cachedSizes = normalized._cachedSizes;
    }
    if (normalized._cachedColors) {
      instanced._cachedColors = normalized._cachedColors;
    }
    const result = normalizeScenePointsEntry(instanced, instanced.id, normalized);
    if (nodeAnimSource && nodeAnimSource.basePositions) {
      result._nodeAnimLive = {
        kind: "points",
        nodeIndex: nodeAnimSource.nodeIndex,
        instanceMatrix: nodeAnimSource.instanceMatrix || null,
        nodeMatrix: nodeAnimSource.nodeMatrix || null,
        basePositions: nodeAnimSource.basePositions,
        object: result,
        modelBase: {
          x: normalized.x,
          y: normalized.y,
          z: normalized.z,
          rotationX: normalized.rotationX,
          rotationY: normalized.rotationY,
          rotationZ: normalized.rotationZ,
        },
        modelMatrix: null,
        model: null,
        lastNodeMatrix: null,
        lastModelMatrix: null,
      };
    }
    return result;
  }

  function sceneInstantiateModelObject(rawObject: any, model: any, prefix: string, index: number, skinInstances: any) {
    // Read morph metadata off the pristine asset object BEFORE any override
    // copy or normalization: the normalizer whitelist drops unknown fields.
    const morphSource = rawObject && rawObject._morphAnim ? rawObject._morphAnim : null;
    const morphNodeMatrix = morphSource && rawObject.transform && rawObject.transform.length === 16
      ? rawObject.transform
      : null;
    const nodeAnimSource = rawObject && rawObject._nodeAnim ? rawObject._nodeAnim : null;
    let source = sceneApplyMaterialOverride(rawObject, model);
    if (skinInstances && source && source.skinIndex != null && skinInstances[source.skinIndex]) {
      source.skin = skinInstances[source.skinIndex];
    }
    const canShare = model && model._shareRigidGeometry && !morphSource && !nodeAnimSource &&
      !(source && source.skin) && rawObject && rawObject.vertices;
    const sharedGeometry = canShare ? sceneRigidPrimitiveGeometry.get(rawObject.vertices) : null;
    // The shared primitive was already normalized and validated on first
    // hydration. Normalize only instance metadata; cloning its normal/UV/
    // tangent arrays again is proportional to the whole incoming swarm.
    const normalized = sharedGeometry
      ? normalizeSceneObject(Object.assign({}, source, {vertices: null}), index, {vertices: sharedGeometry})
      : normalizeSceneObject(source, index);
    if (normalized.vertices && normalized.vertices.positions && normalized.vertices.count > 0) {
      // Normalization creates a new vertices wrapper. The cache belongs to
      // the decoded asset's original primitive, not that temporary wrapper.
      // Looking up the latter rebakes every new actor before throwing its
      // geometry away in favor of the shared stream during staging.
      const object = sceneModelMeshObject(normalized, model, prefix, morphSource, morphNodeMatrix, nodeAnimSource, sharedGeometry);
      if (canShare && !sharedGeometry) {
        object.vertices._rigidPool = true;
        sceneRigidPrimitiveGeometry.set(rawObject.vertices, object.vertices);
      }
      return object;
    }
    if (normalized.kind === "lines") {
      return sceneModelLineObject(normalized, model, prefix, nodeAnimSource);
    }
    return sceneModelPrimitiveObject(normalized, model, prefix);
  }

  function sceneModelMeshObject(object: any, model: any, prefix: string, morphSource: any, morphNodeMatrix: any, nodeAnimSource: any, sharedGeometry: any) {
    const vertices = object && object.vertices && typeof object.vertices === "object" ? object.vertices : null;
    if (!vertices || !vertices.positions || !vertices.count) {
      return null;
    }
    const morphMeta = morphSource || null;
    const instanced = Object.assign({}, object, {
      id: prefix + "/" + (object.id || "object"),
      x: 0,
      y: 0,
      z: 0,
      rotationX: 0,
      rotationY: 0,
      rotationZ: 0,
      spinX: 0,
      spinY: 0,
      spinZ: 0,
      shiftX: 0,
      shiftY: 0,
      shiftZ: 0,
      driftSpeed: 0,
      driftPhase: 0,
    });
    const hasSkin = instanced.skin && typeof instanced.skin === "object";
    const vertexCount = Math.max(0, Math.floor(sceneNumber(vertices.count, 0)));
    // Model TRS and its inverse-transpose are constant across this snapshot.
    // Rebuilding them inside the attribute mapper paid trigonometry and a
    // matrix inversion for every corner of every imported triangle.
    const modelMatrix = sceneModelTransformMatrix(model);
    const normalMatrix = sceneAffineNormalMatrix(modelMatrix);
    const modelOrientation = sceneAffineDeterminant(modelMatrix, 0) < 0 ? -1 : 1;
    // The caller resolves sharing against the pristine decoded primitive.
    if (sharedGeometry) {
      instanced.vertices = sharedGeometry;
    } else if (hasSkin) {
      instanced.vertices = {
        count: vertexCount,
        positions: vertices.positions instanceof Float32Array ? new Float32Array(vertices.positions) : sceneTypedFloatArray(vertices.positions),
        normals: vertices.normals instanceof Float32Array ? new Float32Array(vertices.normals) : sceneTypedFloatArray(vertices.normals),
        uvs: vertices.uvs instanceof Float32Array ? new Float32Array(vertices.uvs) : sceneTypedFloatArray(vertices.uvs), uvs1: vertices.uvs1 instanceof Float32Array ? new Float32Array(vertices.uvs1) : null,
        tangents: vertices.tangents instanceof Float32Array ? new Float32Array(vertices.tangents) : sceneTypedFloatArray(vertices.tangents),
        joints: vertices.joints instanceof Float32Array ? new Float32Array(vertices.joints) : sceneTypedFloatArray(vertices.joints),
        weights: vertices.weights instanceof Float32Array ? new Float32Array(vertices.weights) : sceneTypedFloatArray(vertices.weights),
        indices: sceneCloneModelMeshIndices(vertices.indices),
      };
    } else {
      const transformedNormals = sceneModelTransformMeshFloats(vertices.normals, 3, function(x: number, y: number, z: number) {
        return sceneNormalizeDirection(sceneMatrixTransformInto({}, normalMatrix, x, y, z, 3, false));
      });
      instanced.vertices = {
        count: vertexCount,
        positions: sceneModelTransformMeshFloats(vertices.positions, 3, function(x: number, y: number, z: number) {
          return sceneMatrixTransformInto({}, modelMatrix, x, y, z, 4, true);
        }),
        normals: transformedNormals,
        uvs: vertices.uvs instanceof Float32Array ? new Float32Array(vertices.uvs) : sceneTypedFloatArray(vertices.uvs), uvs1: vertices.uvs1 instanceof Float32Array ? new Float32Array(vertices.uvs1) : null,
        tangents: sceneModelTransformTangents(vertices.tangents, transformedNormals, model, modelOrientation),
        joints: vertices.joints instanceof Float32Array ? new Float32Array(vertices.joints) : sceneTypedFloatArray(vertices.joints),
        weights: vertices.weights instanceof Float32Array ? new Float32Array(vertices.weights) : sceneTypedFloatArray(vertices.weights),
        indices: sceneCloneModelMeshIndices(vertices.indices, modelOrientation < 0, vertexCount),
      };
    }
    if (model && model.static !== null) {
      instanced.static = Boolean(model.static);
    }
    if (model && Array.isArray(model._live) && model._live.length > 0) {
      instanced.static = false;
    }
    if (hasSkin && model && model.animation) {
      instanced.static = false;
    }
    if (morphMeta) {
      // Animated morph geometry changes on every pose tick; a static bake
      // would freeze the first folded frame into the render bundle.
      instanced.static = false;
    }
    if (nodeAnimSource) {
      // Rigid node TRS playback: same reasoning — never bake a static frame,
      // even when model.static was authored true.
      instanced.static = false;
    }
    if (model && typeof model.pickable === "boolean") {
      instanced.pickable = model.pickable;
    }
    sceneApplyModelObjectHiddenState(instanced, model);
    sceneApplyModelMaterialName(instanced, model);
    sceneApplyModelRenderFlags(instanced, model);
    sceneApplyModelLOD(instanced, model);
    if (sharedGeometry) instanced.vertices = null;
    const normalized = normalizeSceneObject(instanced, prefix, sharedGeometry ? {vertices: sharedGeometry} : null);
    sceneApplyModelMaterialName(normalized, model);
    if (!nodeAnimSource && normalized && normalized.vertices && (!morphMeta || hasSkin)) {
      // Imported rigid and skeletal bind streams own immutable snapshots.
      // Joint playback changes matrices; rigid morph and node streams stay
      // mutable. Retain attributes rather than rebuilding and hashing every
      // triangle. Live rigid transforms advance the revision when geometry is
      // rebaked. A skinned morph stream changes only when the morph fold
      // writes new weights (gltfApplyAnimatedMorphPose), and that fold
      // advances the revision, so the planner hashes it once per fold and not
      // once per frame.
      normalized.vertices.immutable = true;
      normalized.vertices.revision = 0;
    }
    if (sharedGeometry && normalized) {
      normalized._modelLocalVertices = sharedGeometry;
    } else if (!hasSkin && normalized && normalized.vertices) {
      normalized._modelLocalVertices = {
        positions: vertices.positions instanceof Float32Array ? new Float32Array(vertices.positions) : sceneTypedFloatArray(vertices.positions),
        normals: vertices.normals instanceof Float32Array ? new Float32Array(vertices.normals) : sceneTypedFloatArray(vertices.normals),
        uvs: vertices.uvs instanceof Float32Array ? new Float32Array(vertices.uvs) : sceneTypedFloatArray(vertices.uvs),
        tangents: vertices.tangents instanceof Float32Array ? new Float32Array(vertices.tangents) : sceneTypedFloatArray(vertices.tangents),
        indices: sceneCloneModelMeshIndices(vertices.indices),
        count: Math.max(0, Math.floor(sceneNumber(vertices.count, 0))),
      };
    }
    if (morphMeta && normalized && normalized.vertices) {
      // Re-attached AFTER normalization (the whitelist drops it otherwise).
      // meta is the shared immutable source; matrices, lastWeights, the
      // cached fold and the snapshot fields are per-instance output state.
      normalized._morphAnim = {
        meta: morphMeta,
        vertices: normalized.vertices,
        skinned: hasSkin === true,
        nodeMatrix: morphNodeMatrix || null,
        modelMatrix: hasSkin ? null : sceneModelTransformMatrix(model),
        modelLocalVertices: normalized._modelLocalVertices || null,
        lastWeights: morphMeta.defaults.slice(),
        lastFolded: null,
        lastNodeMatrix: null,
        lastModelMatrix: null,
      };
    }
    if (nodeAnimSource && normalized && normalized.vertices) {
      // Re-attached AFTER normalization (the whitelist drops it otherwise).
      // meta is the shared immutable pristine-local source; matrices and the
      // last-applied snapshots are per-instance output state.
      normalized._nodeAnimLive = {
        kind: "mesh",
        meta: nodeAnimSource,
        nodeIndex: nodeAnimSource.nodeIndex,
        instanceMatrix: nodeAnimSource.instanceMatrix || null,
        nodeMatrix: nodeAnimSource.nodeMatrix || null,
        vertices: normalized.vertices,
        modelLocalVertices: normalized._modelLocalVertices || null,
        modelMatrix: null,
        model: null,
        lastNodeMatrix: null,
        lastModelMatrix: null,
      };
    }
    // Material inputs change only through scenePatchModelUniforms, which advances this.
    if (normalized && hasSkin) normalized._matRev = 0;
    return normalized;
  }

  function sceneInstantiateModelLabel(rawLabel: any, model: any, prefix: string, index: number) {
    const normalized = normalizeSceneLabel(rawLabel, index);
    const position = sceneModelTransform({ x: normalized.x, y: normalized.y, z: normalized.z }, model, 0);
    return Object.assign({}, normalized, {
      id: prefix + "/" + normalized.id,
      x: position.x,
      y: position.y,
      z: position.z,
    });
  }

  function sceneInstantiateModelLight(rawLight: any, model: any, prefix: string, index: number) {
    const normalized = normalizeSceneLight(rawLight, index, null);
    if (!normalized) {
      return null;
    }
    const next = Object.assign({}, normalized, {
      id: prefix + "/" + normalized.id,
    });
    if (next.kind === "directional") {
      const rotated = sceneModelRotateDirection({
        x: next.directionX,
        y: next.directionY,
        z: next.directionZ,
      }, model);
      next.directionX = rotated.x;
      next.directionY = rotated.y;
      next.directionZ = rotated.z;
      // Re-stamp the light sub-hash since directionX/Y/Z were just mutated
      // in place after normalizeSceneLight's original stamp. Without this
      // scenePBRLightsHash would read a stale _lightHash and miss content
      // changes for model-rotated directional lights.
      if (typeof host.hashLightContent === "function") {
        next._lightHash = host.hashLightContent(next);
      }
      return next;
    }
    const position = sceneModelTransform({ x: next.x, y: next.y, z: next.z }, model, 0);
    next.x = position.x;
    next.y = position.y;
    next.z = position.z;
    if (next.kind === "point") {
      next.range = sceneNumber(next.range, 0) * Math.max(
        Math.abs(sceneNumber(model && model.scaleX, 1)),
        Math.abs(sceneNumber(model && model.scaleY, 1)),
        Math.abs(sceneNumber(model && model.scaleZ, 1)),
      );
    }
    // Re-stamp after the above in-place x/y/z (and range for points)
    // writes — see the directional branch comment above.
    if (typeof host.hashLightContent === "function") {
      next._lightHash = host.hashLightContent(next);
    }
    return next;
  }

  function sceneInstantiateModelSprite(rawSprite: any, model: any, prefix: string, index: number) {
    const normalized = normalizeSceneSprite(rawSprite, index);
    if (!normalized || !normalized.src) {
      return null;
    }
    const position = sceneModelTransform({ x: normalized.x, y: normalized.y, z: normalized.z }, model, 0);
    const shift = sceneModelTransform({ x: normalized.shiftX, y: normalized.shiftY, z: normalized.shiftZ }, model, 1);
    const modelScale = sceneModelMaxScale(model);
    return Object.assign({}, normalized, {
      id: prefix + "/" + normalized.id,
      x: position.x,
      y: position.y,
      z: position.z,
      shiftX: shift.x,
      shiftY: shift.y,
      shiftZ: shift.z,
      width: normalized.width * modelScale,
      height: normalized.height * modelScale,
    });
  }

  function sceneInstantiateModelHTML(rawHTML: any, model: any, prefix: string, index: number) {
    const normalized = normalizeSceneHTML(rawHTML, index);
    if (!normalized || !normalized.html.trim()) {
      return null;
    }
    const position = sceneModelTransform({ x: normalized.x, y: normalized.y, z: normalized.z }, model, 0);
    const shift = sceneModelTransform({ x: normalized.shiftX, y: normalized.shiftY, z: normalized.shiftZ }, model, 1);
    const modelScale = sceneModelMaxScale(model);
    return Object.assign({}, normalized, {
      id: prefix + "/" + normalized.id,
      x: position.x,
      y: position.y,
      z: position.z,
      shiftX: shift.x,
      shiftY: shift.y,
      shiftZ: shift.z,
      width: normalized.width * modelScale,
      height: normalized.height * modelScale,
    });
  }

  function sceneModelExpandBounds(bounds: any, x: number, y: number, z: number) {
    const px = sceneModelBoundsNumber(x);
    const py = sceneModelBoundsNumber(y);
    const pz = sceneModelBoundsNumber(z);
    if (px == null || py == null || pz == null) {
      return bounds;
    }
    const next = bounds || {
      minX: Infinity,
      minY: Infinity,
      minZ: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
      maxZ: -Infinity,
    };
    if (px < next.minX) next.minX = px;
    if (py < next.minY) next.minY = py;
    if (pz < next.minZ) next.minZ = pz;
    if (px > next.maxX) next.maxX = px;
    if (py > next.maxY) next.maxY = py;
    if (pz > next.maxZ) next.maxZ = pz;
    return next;
  }

  function sceneModelExpandPositionArray(bounds: any, positions: any, offset: {x?: number; y?: number; z?: number}) {
    if (!positions || typeof positions.length !== "number") {
      return bounds;
    }
    const source = positions instanceof Float32Array ? positions : sceneTypedFloatArray(positions);
    const ox = sceneNumber(offset && offset.x, 0);
    const oy = sceneNumber(offset && offset.y, 0);
    const oz = sceneNumber(offset && offset.z, 0);
    for (let index = 0; index + 2 < source.length; index += 3) {
      bounds = sceneModelExpandBounds(bounds, source[index] + ox, source[index + 1] + oy, source[index + 2] + oz);
    }
    return bounds;
  }

  function sceneModelExpandPointList(bounds: any, points: any, offset: {x?: number; y?: number; z?: number}) {
    if (!Array.isArray(points)) {
      return bounds;
    }
    const ox = sceneNumber(offset && offset.x, 0);
    const oy = sceneNumber(offset && offset.y, 0);
    const oz = sceneNumber(offset && offset.z, 0);
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index] || {};
      bounds = sceneModelExpandBounds(bounds, sceneNumber(point.x, 0) + ox, sceneNumber(point.y, 0) + oy, sceneNumber(point.z, 0) + oz);
    }
    return bounds;
  }

  function sceneModelExpandPrimitiveBounds(bounds: any, object: any) {
    const kind = String(object && object.kind || "").trim().toLowerCase();
    const x = sceneNumber(object && object.x, 0);
    const y = sceneNumber(object && object.y, 0);
    const z = sceneNumber(object && object.z, 0);
    if (kind === "sphere") {
      const radius = Math.max(0, sceneNumber(object.radius, sceneNumber(object.size, 1.2) * 0.5));
      bounds = sceneModelExpandBounds(bounds, x - radius, y - radius, z - radius);
      return sceneModelExpandBounds(bounds, x + radius, y + radius, z + radius);
    }
    if (kind === "box" || kind === "cube") {
      const size = sceneNumber(object.size, 1.2);
      const halfX = Math.max(0, sceneNumber(object.width, size)) * 0.5;
      const halfY = Math.max(0, sceneNumber(object.height, size)) * 0.5;
      const halfZ = Math.max(0, sceneNumber(object.depth, size)) * 0.5;
      bounds = sceneModelExpandBounds(bounds, x - halfX, y - halfY, z - halfZ);
      return sceneModelExpandBounds(bounds, x + halfX, y + halfY, z + halfZ);
    }
    return bounds;
  }

  function sceneModelAssetBounds(record: any, objects: any, points: any) {
    const authored = sceneModelNormalizeAssetBounds(record && record.bounds);
    if (authored && authored.maxDimension > 0) {
      return authored;
    }
    let bounds = null;
    const objectEntries = Array.isArray(objects) ? objects : [];
    for (let index = 0; index < objectEntries.length; index += 1) {
      const object = objectEntries[index] || {};
      if (object.vertices && object.vertices.positions) {
        bounds = sceneModelExpandPositionArray(bounds, object.vertices.positions, object);
      } else if (Array.isArray(object.points)) {
        bounds = sceneModelExpandPointList(bounds, object.points, object);
      } else {
        bounds = sceneModelExpandPrimitiveBounds(bounds, object);
      }
    }
    const pointEntries = Array.isArray(points) ? points : [];
    for (let index = 0; index < pointEntries.length; index += 1) {
      const pointEntry = pointEntries[index] || {};
      bounds = sceneModelExpandPositionArray(bounds, pointEntry._cachedPos || pointEntry.positions, pointEntry);
    }
    return sceneModelFinalizeBounds(bounds);
  }

  function parseSceneModelAsset(raw: any, src: string) {
    let payload = raw;
    if (payload && typeof payload === "object" && payload.scene && typeof payload.scene === "object") {
      payload = payload.scene;
    }
    if (Array.isArray(payload)) {
      payload = { objects: payload };
    }
    const record = payload && typeof payload === "object" ? payload : {};
    const objects = Array.isArray(record.objects) ? record.objects.map(function(object: any) {
      return resolveSceneModelObjectURLs(src, object);
    }) : [];
    const points = Array.isArray(record.points) ? record.points : [];
    const sprites = Array.isArray(record.sprites) ? record.sprites.map(function(sprite: any) {
      if (!sprite || typeof sprite !== "object") {
        return sprite;
      }
      const resolved = Object.assign({}, sprite);
      resolved.src = resolveSceneModelAssetURL(src, sprite.src);
      return resolved;
    }) : [];
    return {
      src,
      bounds: sceneModelAssetBounds(record, objects, points),
      objects,
      points,
      labels: Array.isArray(record.labels) ? record.labels : [],
      sprites,
      html: Array.isArray(record.html) ? record.html : (Array.isArray(record.htmlOverlays) ? record.htmlOverlays : []),
      lights: Array.isArray(record.lights) ? record.lights : [],
      animations: Array.isArray(record.animations) ? record.animations : [],
      skins: Array.isArray(record.skins) ? record.skins : [],
      nodes: Array.isArray(record.nodes) ? record.nodes : [],
    };
  }

  function sceneModelAssetFormat(src: string) {
    const raw = typeof src === "string" ? src.trim() : "";
    if (!raw) {
      return "";
    }
    let pathname = raw;
    try {
      pathname = new URL(raw, window.location.href).pathname;
    } catch (_error) {
      pathname = raw.split(/[?#]/, 1)[0];
    }
    const normalized = pathname.toLowerCase();
    if (normalized.endsWith(".glb")) {
      return "glb";
    }
    if (normalized.endsWith(".gltf")) {
      return "gltf";
    }
    return "json";
  }

  async function loadSceneModelAsset(src: string, mount: any, hydrationMeta: any) {
    const signal = hydrationMeta?.signal || modelGenerationSignal(hydrationMeta?.state, hydrationMeta?.generation);
    const key = String(src || "").trim();
    if (!key) {
      return parseSceneModelAsset({}, key);
    }
    const format = sceneModelAssetFormat(key);
    const variantScope = hydrationMeta && hydrationMeta.variantScope
      ? hydrationMeta.variantScope
      : (hydrationMeta && hydrationMeta.state ? hydrationMeta.state._modelTextureVariantScope : null);
    // A model with its own morph weights needs the morph targets kept after
    // load (each instance folds its weights at run time), so it loads a copy
    // of its own, shared by every such model of the same Src.
    const retainMorphs = (format === "glb" || format === "gltf") && Boolean(hydrationMeta && hydrationMeta.morphWeights);
    const assetKey = retainMorphs ? key + "\u0000morph" : key;
    const cacheKey = (format === "glb" || format === "gltf") && variantScope && variantScope.key
      ? String(variantScope.key) + "\u0000" + assetKey
      : assetKey;
    if (variantScope && variantScope.retired) throw new Error("Scene3D model texture scope retired");
    if ((format === "glb" || format === "gltf") && variantScope && variantScope.modelCacheKeys)
      variantScope.modelCacheKeys.add(cacheKey);
    const statusMeta = hydrationMeta
      ? Object.assign({}, hydrationMeta, { variantScope })
      : { variantScope };
    const cached = sceneModelAssetCache.has(cacheKey);
    if (sceneModelAssetReady.has(cacheKey)) {
      const readyResult = await sceneModelAssetCache.get(cacheKey);
      if (sceneModelHydrationIsCurrent(hydrationMeta)) {
        publishSceneModelAssetStatus(mount, "cached", key, true, "", statusMeta);
      }
      return readyResult.asset;
    }
    if (sceneModelHydrationIsCurrent(hydrationMeta)) {
      publishSceneModelAssetStatus(mount, "loading", key, cached, "", statusMeta);
    }
    if (!cached) {
      const controller = typeof AbortController === "undefined" ? null : new AbortController();
      const sharedLoadOptions = {
        signal: controller?.signal,
        scope: hydrationMeta?.scope ?? mount ?? hydrationMeta?.state?._modelStatusMount ?? hydrationMeta?.state,
      };
      const loadPromise = (async function() {
        let release;
        try {
          release = await acquireModelLoad(sharedLoadOptions.scope, controller?.signal);
          if (controller?.signal.aborted) throw controller.signal.reason;
          if (format === "glb" || format === "gltf") {
            // GLTF parsing lives in a sub-feature chunk that's fetched
            // on demand — the first .glb/.gltf request on a page pays
            // the download + parse cost, subsequent ones reuse the
            // cached module. Pages that never load models never fetch
            // the chunk at all.
            var gltfApi = await ensureGLTFFeatureLoaded();
            const variantContext = variantScope ? variantScope.ready : null;
            const asset = parseSceneModelAsset(gltfApi.gltfSceneToModelAsset(
              await gltfApi.sceneLoadGLTFModel(key, variantContext, retainMorphs, sharedLoadOptions),
              key
            ), key);
            // Explicit WebGL scene prewarms include palette/bounds work before
            // the decoded asset is marked ready; all actor waiters share this promise.
            if (hydrationMeta && hydrationMeta.crowd && hydrationMeta.state && hydrationMeta.state._crowdWebGLRequested &&
                asset.objects.length && asset.objects.every((o: any) => o.skin && !o._morphAnim && !o._nodeAnim)) {
              try {
                const animationAPI = await ensureAnimationFeatureLoaded();
                const skins = new Set(asset.objects.map((o: any) => o.skinIndex));
                for (const skin of skins) animationAPI.buildCrowdAtlas(asset, skin);
              } catch (error) {
                // Unsupported ordinary Model assets retain their existing playback.
                (asset as any)._crowdUnsupported = String(error && (error as any).message || error);
              }
            }
            if (!controller?.signal.aborted && !variantScope?.retired) sceneModelAssetReady.add(cacheKey);
            return { asset, error: null };
          }
          const response = await fetch(key, { credentials: "same-origin", signal: controller?.signal });
          if (!response || !response.ok) {
            throw new Error("HTTP " + String(response && response.status || 0));
          }
          const asset = parseSceneModelAsset(await response.json(), key);
          if (!controller?.signal.aborted && !variantScope?.retired) sceneModelAssetReady.add(cacheKey);
          return { asset, error: null };
        } catch (error) {
          if (!controller?.signal.aborted) {
            console.warn("[gosx] failed to load Scene3D model asset:", key, error && error.message ? error.message : error);
            gosxSceneEmit("warn", "model-asset-load-failed", {
              asset: String(key || ""),
              error: error && error.message ? String(error.message) : String(error),
            });
          }
          return { asset: parseSceneModelAsset({}, key), error };
        } finally {
          release?.();
        }
      })();
      // Consumer ownership belongs to this exact promise. A retry gets its
      // own controller even while an aborted request is still unwinding.
      Object.assign(loadPromise, { controller, consumers: 0 });
      sceneModelAssetCache.set(cacheKey, loadPromise);
      // Failed entries must not poison the page for its lifetime. Keep the
      // in-flight Promise long enough to deduplicate current waiters, then
      // evict it before a subsequent request so a transient failure can retry.
      loadPromise.then(function(result) {
        if ((result && result.error || variantScope && variantScope.retired) && sceneModelAssetCache.get(cacheKey) === loadPromise) {
          sceneModelAssetCache.delete(cacheKey);
          sceneModelAssetReady.delete(cacheKey);
        }
      });
    }
    const pending = sceneModelAssetCache.get(cacheKey);
    pending.consumers++;
    const cancel = () => {
      if (!--pending.consumers && pending.controller) {
        if (sceneModelAssetCache.get(cacheKey) === pending) {
          sceneModelAssetCache.delete(cacheKey);
          sceneModelAssetReady.delete(cacheKey);
        }
        pending.controller.abort();
      }
    };
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    let result;
    try {
      result = await pending;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    if (sceneModelHydrationIsCurrent(hydrationMeta)) {
      if (result.error) {
        publishSceneModelAssetStatus(mount, "error", key, cached,
          result.error && result.error.message ? result.error.message : "model asset failed to load", statusMeta);
      } else {
        publishSceneModelAssetStatus(mount, cached ? "cached" : "loaded", key, cached, "", statusMeta);
      }
    }
    return result.asset;
  }

  // Limit cache misses, not subscriptions. Every stage must be able to join
  // its pending promise before the old generation releases its subscriptions.
  const modelLoads = new Map<any, { running: number; waiting: Set<() => void> }>();
  async function acquireModelLoad(scope: any, signal?: AbortSignal) {
    const pool = modelLoads.get(scope) || { running: 0, waiting: new Set<() => void>() };
    modelLoads.set(scope, pool);
    if (pool.running < 4) pool.running++;
    else await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        pool.waiting.delete(start);
        resolve();
      };
      const cancel = () => {
        pool.waiting.delete(start);
        reject(signal?.reason);
      };
      pool.waiting.add(start);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    return () => {
      const next = pool.waiting.values().next().value;
      if (next) next();
      else if (!--pool.running) modelLoads.delete(scope);
    };
  }

  // All model stages subscribe synchronously before their first await.
  // Retire the previous generation after that fan-out, including when all
  // replacements were ready or reused and no new fetch was necessary.
  const modelGenerations = new WeakMap<object, any>();
  function modelGenerationSignal(state: any, generation: number) {
    if (!state || generation == null || typeof AbortController === "undefined") return;
    const prior = modelGenerations.get(state);
    if (prior?.generation === generation) return prior.controller.signal;
    const controller = new AbortController();
    if (generation < prior?.generation) {
      controller.abort();
      return controller.signal;
    }
    modelGenerations.set(state, { generation, controller });
    if (prior) Promise.resolve().then(() => prior.controller.abort());

    // The mount commits an empty selection without entering hydrateGeneration.
    const mount = state._modelStatusMount;
    const event = "gosx:scene3d:model-hydration-status";
    const committed = (e: any) => {
      if (e.target === mount && e.detail?.committed && e.detail.generation > generation) controller.abort();
    };
    mount?.addEventListener?.(event, committed);
    controller.signal.addEventListener("abort", () => mount?.removeEventListener?.(event, committed), { once: true });
    return controller.signal;
  }

  // Attachments (scene.Attachment): meshes of another glTF fixed to one joint
  // of a model's skin. By default each is authored where it sits on the model
  // in its bind pose and is bound wholly to the joint. A named mesh may instead
  // carry skin weights remapped onto the host skin's bind pose. Either way the
  // joint matrices that pose the body pose it, on the same frame, with no
  // per-frame work.
  async function sceneInstantiateModelAttachments(state: any, generation: any, model: any, asset: any, skinInstances: any, prefix: any, staged: any, objectIDs: any, mergedGear?: WeakMap<object, Map<number, any>>) {
    const list = Array.isArray(model.attachments) ? model.attachments : [];
    const hostObject = staged.objects.find(function(o: any) { return o && o._morphAnim && o.skin && o.vertices; });
    const gltfApi = window.__gosx_scene3d_gltf_api;
    const merging = Boolean(hostObject && gltfApi && typeof gltfApi.mergeGear === "function");
    // A deformable simulation targets the attachment mesh by its original object ID, so that mesh must stay a separate indexed object rather than merge into the body.
    const deformableTargetIds = Array.isArray(state?.deformables)
      ? new Set(state.deformables.filter(function(d: any) { return d && d.enabled !== false && typeof d.targetObjectId === "string"; }).map(function(d: any) { return d.targetObjectId; }))
      : new Set<string>();
    const loaded = await Promise.all(list.map(async function(attach: any) {
      const bind = attach ? sceneAttachmentJoint(asset, skinInstances, attach.joint) : null;
      if (!bind) {
        if (attach) console.warn("[gosx] attachment " + attach.name + " names no joint of " + (model.id || "a model") + "'s skin:", attach.joint);
        return { attach, bind: null, gear: null };
      }
      const gear = await loadSceneModelAsset(attach.src, state && state._modelStatusMount, {
        state, generation, modelID: model.id || "", stage: "attachment", variantScope: state && state._modelTextureVariantScope,
      });
      return { attach, bind, gear };
    }));
    for (const result of loaded) {
      const attach = result.attach;
      const bind = result.bind;
      const gear = result.gear;
      if (!bind) continue;
      const owner = Object.assign({}, model, { _attachment: attach.name, castShadow: false }, attach.material ? { materialOverride: attach.material } : null);
      const objects = gear && Array.isArray(gear.objects) ? gear.objects : [];
      for (let i = 0; i < objects.length; i += 1) {
        const raw = objects[i];
        if (!raw || !raw.vertices || (raw.skin && !attach.mesh) || (attach.mesh && String(raw.id || "").indexOf(attach.mesh + "-prim-") !== 0)) continue;
        // Rigid gear vertex streams are immutable, so reuse the cached stream for the same joint slot.
        let cachedGearVertices: any = undefined;
        let cachedGearBySlot: Map<number, any> | undefined;
        let gearCacheEligible = false;
        if (mergedGear && merging && !attach.material && !raw.skin && !raw._nodeAnim && !raw._morphAnim && !raw.dynamicMesh && typeof raw.id === "string" && raw.id !== "") {
          const gearPrefix = prefix + "/" + attach.name + "/";
          let hasDeformablePiece = false;
          deformableTargetIds.forEach(function(targetId: string) { if (targetId.indexOf(gearPrefix) === 0) hasDeformablePiece = true; });
          if (!hasDeformablePiece) {
            gearCacheEligible = true;
            cachedGearBySlot = mergedGear.get(raw);
            cachedGearVertices = cachedGearBySlot ? cachedGearBySlot.get(bind.slot) : undefined;
            if (cachedGearVertices !== undefined) {
              const pieces = hostObject._gearPieces || (hostObject._gearPieces = Object.create(null));
              (pieces[attach.name] || (pieces[attach.name] = [])).push(cachedGearVertices);
              continue;
            }
          }
        }
        const bound = raw.skin ? sceneAttachmentSkin(raw, gear, asset, skinInstances[bind.skin], bind, attach.name) : sceneAttachmentBound(raw, bind);
        if (!bound) continue;
        const object = sceneInstantiateModelObject(bound, owner, prefix + "/" + attach.name, i, skinInstances);
        if (!object) continue;
        if (merging && !attach.material && !deformableTargetIds.has(object.id)) {
          const pieces = hostObject._gearPieces || (hostObject._gearPieces = Object.create(null));
          if (gearCacheEligible && mergedGear) {
            if (!cachedGearBySlot) {
              cachedGearBySlot = new Map<number, any>();
              mergedGear.set(raw, cachedGearBySlot);
            }
            cachedGearBySlot.set(bind.slot, object.vertices);
          }
          (pieces[attach.name] || (pieces[attach.name] = [])).push(object.vertices);
          continue;
        }
        object._attachment = attach.name;
        object._attachmentJoint = bind.slot;
        if (attach.material) object._attachmentMaterial = true;
        staged.objects.push(object);
        objectIDs.push(object.id);
      }
    }
    if (merging && hostObject._gearPieces) sceneMergeModelGear(hostObject, list);
  }

  // The skin and joint slot of the node named joint, or null.
  function sceneAttachmentJoint(asset: any, skinInstances: any, joint: any) {
    const nodes = asset && Array.isArray(asset.nodes) ? asset.nodes : [];
    for (let s = 0; s < skinInstances.length; s += 1) {
      const joints = skinInstances[s] && skinInstances[s].joints;
      for (let j = 0; joints && j < joints.length; j += 1) {
        if (nodes[joints[j]] && nodes[joints[j]].name === joint) return { skin: s, slot: j };
      }
    }
    return null;
  }

  // A copy of a skinned attachment with influences remapped by joint name onto
  // the host skin (shared bind pose), or null if malformed or incompatible.
  function sceneAttachmentSkin(raw: any, gear: any, asset: any, host: any, bind: any, name: any) {
    function fail(reason: string): null { console.warn("[gosx] incompatible attachment skin", name, reason); return null; }
    const v = raw && raw.vertices;
    const source = raw && raw.skin;
    if (!v || !source || !host) return fail("invalid skin");
    if (!bind || !Number.isInteger(bind.slot) || bind.slot < 0 || !Number.isInteger(bind.skin)) return fail("invalid slot");
    const count = v.count;
    if (!Number.isInteger(count) || count <= 0 || !v.joints || !v.weights || v.joints.length !== count * 4 || v.weights.length !== count * 4) return fail("invalid skin");
    const sJoints = source.joints, hJoints = host.joints, sIBM = source.inverseBindMatrices, hIBM = host.inverseBindMatrices;
    if (!Array.isArray(sJoints) || !Array.isArray(hJoints) || !sIBM || !hIBM || sIBM.length !== 16 * sJoints.length || hIBM.length !== 16 * hJoints.length) return fail("invalid skin");
    for (let j = 0; j < sJoints.length; j += 1) if (!Number.isInteger(sJoints[j]) || sJoints[j] < 0) return fail("invalid skin");
    for (let j = 0; j < hJoints.length; j += 1) if (!Number.isInteger(hJoints[j]) || hJoints[j] < 0) return fail("invalid skin");
    if (!gear || !Array.isArray(gear.nodes) || !asset || !Array.isArray(asset.nodes)) return fail("invalid skin");
    const hostByName = new Map<string, number>();
    for (let j = 0; j < hJoints.length; j += 1) {
      const node = asset.nodes[hJoints[j]];
      if (node && typeof node.name === "string") hostByName.set(node.name, hostByName.has(node.name) ? -1 : j);
    }
    const remap = new Map<number, number>();
    const joints = new Float32Array(count * 4);
    let boundUsed = false;
    for (let vert = 0; vert < count; vert += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        const idx = vert * 4 + k;
        const weight = v.weights[idx];
        if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) return fail("nonfinite or negative weight");
        sum += weight;
        if (weight === 0) continue;
        const slot = v.joints[idx];
        if (!Number.isInteger(slot) || slot < 0 || slot >= sJoints.length) return fail("invalid slot");
        let hostSlot = remap.get(slot);
        if (hostSlot === undefined) {
          const node = gear.nodes[sJoints[slot]];
          const found = node && typeof node.name === "string" ? hostByName.get(node.name) : undefined;
          if (found === undefined) return fail("unknown joint");
          if (found < 0) return fail("ambiguous joint");
          for (let e = 0; e < 16; e += 1) {
            const a = sIBM[slot * 16 + e], b = hIBM[found * 16 + e];
            if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 1e-5) return fail("inverse-bind mismatch");
          }
          hostSlot = found;
          remap.set(slot, hostSlot);
        }
        joints[idx] = hostSlot;
        if (hostSlot === bind.slot) boundUsed = true;
      }
      if (Math.abs(sum - 1) > 1e-4) return fail("bad total weight");
    }
    if (!boundUsed) return fail("unused declared joint");
    return Object.assign({}, raw, { skinIndex: bind.skin, skin: host, vertices: Object.assign({}, v, { joints }) });
  }

  // A copy of an attachment's primitive bound wholly to one joint.
  function sceneAttachmentBound(raw: any, bind: any) {
    const count = Math.max(0, Math.floor(sceneNumber(raw.vertices.count, 0)));
    const joints = new Float32Array(count * 4);
    const weights = new Float32Array(count * 4);
    for (let v = 0; v < count; v += 1) {
      joints[v * 4] = bind.slot;
      weights[v * 4] = 1;
    }
    return Object.assign({}, raw, { skinIndex: bind.skin, vertices: Object.assign({}, raw.vertices, { joints, weights }) });
  }

  async function sceneStageModelHydration(state: any, model: any, modelIndex: any, generation: any, _sampledClipSnapshots?: WeakMap<object, any[]>, mergedGear?: WeakMap<object, Map<number, any>>) {
    const staged = {
      model,
      modelIndex,
      objects: [] as any[],
      points: [] as any[],
      labels: [] as any[],
      sprites: [] as any[],
      html: [] as any[],
      lights: [] as any[],
      modelAnimations: [] as any[],
      modelSkins: [] as any[],
      rigidInstanceModel: null as any,
    };
    const stageState = {
      _modelAnimations: staged.modelAnimations,
      _modelSkins: staged.modelSkins,
      _sampledClipSnapshots,
      _clipFrameLayers: state && (state._clipFrameLayers || (state._clipFrameLayers = new Map())),
    };
    let stage = "load";
    try {
      const asset = await loadSceneModelAsset(model.src, state && state._modelStatusMount, {
        state,
        generation,
        crowd: model._instancedGLB === true,
        modelID: model.id || "",
        modelIndex,
        morphWeights: model.morphWeights || null,
        stage: "load",
        variantScope: state && state._modelTextureVariantScope,
      });
      // A newer command or factory owner already owns the scene. Avoid
      // needless instantiation and mixer creation; the terminal currency
      // check still fences the whole batch if supersession happens later.
      if (!sceneModelHydrationIsCurrent({ state, generation })) {
        return { ok: true, staged };
      }
      stage = "fit";
      const instanceModel = sceneModelWithAssetFit(model, asset);
      const prefix = model.id || ("scene-model-" + modelIndex);
      let crowdCandidate = !asset._crowdUnsupported && model._instancedGLB === true && model._crowdPose && model._crowdPose.animation &&
        state._crowdWebGLRequested && state._crowdRenderer && state._crowdRenderer.prepareCrowdAtlas &&
        Boolean(sceneRigidInstanceHydrationKey(state, model)) && !sceneModelHasWeightAnimations(asset) &&
        !asset.points.length && !asset.labels.length && !asset.sprites.length && !asset.html.length && !asset.lights.length &&
        (!model.materialKind || model.materialKind === "standard") &&
        asset.objects.length > 0 && asset.objects.every(function(object: any) {
          return object.skin && object.vertices && object.vertices.joints && object.vertices.weights &&
            !object._morphAnim && !object._nodeAnim && object.renderPass !== "alpha" &&
            sceneCrowdPrimitiveMaterialEligible(object, model);
        });
      let crowdAPI = null;
      if (crowdCandidate) {
        try {
          const renderer = state._crowdRenderer;
          const ownsRenderer = () => state._crowdRenderer === renderer && sceneModelHydrationIsCurrent({ state, generation });
          crowdAPI = await ensureAnimationFeatureLoaded();
          for (const skin of new Set(asset.objects.map((o: any) => o.skinIndex))) {
            if (!ownsRenderer()) throw new Error("crowd renderer changed during hydration");
            await renderer.prepareCrowdAtlas(crowdAPI.buildCrowdAtlas(asset, skin), ownsRenderer);
          }
        } catch (error) {
          // Preserve the explicit clock through ordinary skin/morph playback.
          // Never silently submit bind geometry to a missing palette shader.
          crowdCandidate = false;
          if (!state._crowdFallbackReason) console.warn("[gosx] crowd skin fallback:", error && error.message || error);
          state._crowdFallbackReason = String(error && error.message || error);
        }
      }
      if (crowdCandidate) {
        stage = "crowd-palette";
        const api = crowdAPI;
        const geometryModel = Object.assign({}, instanceModel, { x: 0, y: 0, z: 0,
          rotationX: 0, rotationY: 0, rotationZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1,
          parentMatrix: null, _shareRigidGeometry: true });
        for (let i = 0; i < asset.objects.length; i++) {
          const raw = asset.objects[i];
          const atlas = api.buildCrowdAtlas(asset, raw.skinIndex);
          const primitive = atlas.primitives.get(raw.vertices);
          sceneRigidPrimitiveGeometry.set(primitive.vertices, primitive.vertices);
          const source = Object.assign({}, raw, { skin: null, skinIndex: null, vertices: primitive.vertices });
          const object = sceneInstantiateModelObject(source, geometryModel, prefix, i, null);
          object.vertices = primitive.vertices;
          object._modelLocalVertices = primitive.vertices;
          object.parentMatrix = new Float32Array(sceneModelTransformMatrix(instanceModel));
          object._crowdSkin = { atlas, bounds: primitive.bounds, rows: api.crowdPoseRows(atlas, model._crowdPose), poseRows: api.crowdPoseRows, batchID: sceneInstancedGLBBatchIDs.get(model) || "", parent: sceneInstancedGLBBatchParents.get(model) || "", tint: sceneInstancedGLBTints.get(model) || null, rev: 0, group: null };
          object.static = false;
          staged.objects.push(object);
        }
        staged.rigidInstanceModel = instanceModel;
        return { ok: true, staged };
      }
      const rigidInstance = (model.static !== true || model._instancedGLB === true) &&
        !sceneModelHasSkins(asset.skins) && !sceneModelHasWeightAnimations(asset) && !sceneModelHasNodeAnimations(asset) &&
        !asset.points.length && !asset.labels.length && !asset.sprites.length && !asset.html.length && !asset.lights.length &&
        asset.objects.length > 0 && asset.objects.every(function(object: any) {
          return object.vertices && object.vertices.count > 0 && !object._morphAnim && !object._nodeAnim;
        }) && Boolean(sceneRigidInstanceHydrationKey(state, model));
      // glTF node transforms are already folded into the asset vertices. Keep
      // those vertices in model-local space and apply the instance TRS once
      // in the GPU (or through the existing canvas fallback transform).
      const geometryModel = rigidInstance ? Object.assign({}, instanceModel, {
        x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
        scaleX: 1, scaleY: 1, scaleZ: 1, parentMatrix: null,
        _shareRigidGeometry: true,
      }) : instanceModel;
      if (rigidInstance) staged.rigidInstanceModel = instanceModel;
      stage = "skin-clone";
      const skinInstances = sceneCloneModelSkins(asset.skins);
      const objectIDs = [];
      stage = "object";
      for (let i = 0; i < asset.objects.length; i += 1) {
        const object = sceneInstantiateModelObject(asset.objects[i], geometryModel, prefix, i, skinInstances);
        if (!object) {
          continue;
        }
        if (rigidInstance) {
          const shared = sceneRigidPrimitiveGeometry.get(asset.objects[i].vertices);
          object.vertices = shared;
          object._modelLocalVertices = shared;
          object._rigidSharedAppearance = model._instancedGLBSharedAppearance === true;
          object.parentMatrix = new Float32Array(sceneModelTransformMatrix(instanceModel));
          object.static = false;
        }
        staged.objects.push(object);
        objectIDs.push(object.id);
      }
      stage = "attachments";
      if (Array.isArray(instanceModel.attachments)) {
        if (namedSceneInstantiateModelAttachments) await namedSceneInstantiateModelAttachments(state, generation, instanceModel, asset, skinInstances, prefix, staged, objectIDs);
        else await sceneInstantiateModelAttachments(state, generation, instanceModel, asset, skinInstances, prefix, staged, objectIDs, mergedGear);
      }
      stage = "points";
      for (let i = 0; i < asset.points.length; i += 1) {
        const point = sceneInstantiateModelPointsEntry(asset.points[i], instanceModel, prefix, i);
        if (point && point.count > 0) {
          staged.points.push(point);
        }
      }
      stage = "label";
      for (let i = 0; i < asset.labels.length; i += 1) {
        const label = sceneInstantiateModelLabel(asset.labels[i], instanceModel, prefix, i);
        if (label && label.text.trim()) {
          staged.labels.push(label);
        }
      }
      stage = "sprite";
      for (let i = 0; i < asset.sprites.length; i += 1) {
        const sprite = sceneInstantiateModelSprite(asset.sprites[i], instanceModel, prefix, i);
        if (sprite) {
          staged.sprites.push(sprite);
        }
      }
      stage = "html";
      for (let i = 0; i < asset.html.length; i += 1) {
        const entry = sceneInstantiateModelHTML(asset.html[i], instanceModel, prefix, i);
        if (entry) {
          staged.html.push(entry);
        }
      }
      stage = "light";
      for (let i = 0; i < asset.lights.length; i += 1) {
        const light = sceneInstantiateModelLight(asset.lights[i], instanceModel, prefix, i);
        if (light) {
          staged.lights.push(light);
        }
      }
      stage = "skin";
      if (sceneModelHasSkins(skinInstances) || sceneModelHasWeightAnimations(asset) || sceneModelHasNodeAnimations(asset) || sceneModelHasOwnMorphs(asset, instanceModel)) {
        // ONE record per model: the playback record is the live record, the
        // same way skinned models already receive live patches. Registering
        // an additional static/live record under the same model ID would let
        // two records diverge in pose state.
        await scenePrepareModelSkinPlayback(stageState, asset, instanceModel, skinInstances, objectIDs, staged.objects, staged.points);
        // Explicit instanced playback owns bounded per-instance deformation
        // streams. Cache that owner by the same template/identity as GPU skins.
        if (model._instancedGLB === true && sceneRigidInstanceHydrationKey(state, model, null) &&
            staged.modelSkins.length === 1 && staged.modelSkins[0].explicitClips) {
          staged.rigidInstanceModel = instanceModel;
        }
      } else {
        sceneRegisterStaticModelLiveRecord(stageState, instanceModel, objectIDs);
      }
      return { ok: true, staged };
    } catch (error) {
      return { ok: false, staged, stage, error };
    }
  }

  // A skinned or animated model whose declaration did not change keeps its staged objects and playback
  // record through the next generation. Restaging it copies its streams again, makes new objects the
  // renderers upload again, and restarts its clip, all for a model nothing touched: a venue or crowd
  // change would pay for every character in the scene. The key is the whole declaration, its place
  // included, so a model that moved or changed in any way takes the full path alone.
  function sceneAnimatedModelHydrationKey(state: any, model: any, modelIndex: number) {
    if (!model || model._instancedGLB === true || model.static === true) return "";
    const scope = state && state._modelTextureVariantScope;
    return JSON.stringify([model.id ? "" : modelIndex, model, scope && scope.key || ""]);
  }

  function sceneReusableAnimatedModelHydration(staged: any, state: any) {
    if (!staged || !staged.model || staged.rigidInstanceModel || !staged.objects.length || !staged.modelSkins.length ||
        staged.points.length || staged.labels.length || staged.sprites.length || staged.html.length || staged.lights.length) return false;
    if (state) for (const object of staged.objects) if (state.objects.get(object.id) !== object) return false;
    return true;
  }

  async function hydrateGeneration(state: any, generation: number, models: any[], counts: any) {
    const sampledClipSnapshots = new WeakMap<object, any[]>();
    const mergedGear = new WeakMap<object, Map<number, any>>();
    if (typeof AbortController !== "undefined") modelGenerationSignal(state, generation);
    const previousStaticModels = state._hydratedModelRecords && state._hydratedModelRecords.staticModels;
    const previousRigidInstances = state._hydratedModelRecords && state._hydratedModelRecords.rigidInstances;
    const previousAnimated = state._hydratedModelRecords && state._hydratedModelRecords.animatedModels;
    const rigidKeys = models.map(function(model: any) { return sceneRigidInstanceHydrationKey(state, model); });
    const staticKeys = models.map(function(model: any, modelIndex: any) {
      return sceneStaticModelHydrationKey(state, model, modelIndex);
    });
    const animatedKeys = models.map(function(model: any, modelIndex: any) {
      return rigidKeys[modelIndex] || staticKeys[modelIndex] ? "" : sceneAnimatedModelHydrationKey(state, model, modelIndex);
    });
    const results = await Promise.all(models.map(function(model: any, modelIndex: any) {
      const animated = animatedKeys[modelIndex] && previousAnimated && previousAnimated.get(animatedKeys[modelIndex]);
      if (animated && sceneReusableAnimatedModelHydration(animated, state)) return { ok: true, staged: animated, reused: true };
      const key = staticKeys[modelIndex];
      const cached = key && previousStaticModels && previousStaticModels.get(key);
      if (cached && sceneReusableStaticModelHydration(cached, state)) {
        return { ok: true, staged: cached };
      }
      const rigid = rigidKeys[modelIndex] && previousRigidInstances && previousRigidInstances.get(rigidKeys[modelIndex]);
      if (sceneReusableRigidInstance(rigid, state)) {
        const matrix = new Float32Array(sceneModelTransformMatrix(model));
        // Keep the live wrappers and their material/cache identities when
        // another actor spawns or dies. Defer pose mutation until the entire
        // generation is ready and current, preserving transaction isolation.
        return { ok: true, staged: Object.assign({}, rigid, { model, modelIndex,
          rigidInstanceModel: model,
          _pendingRigidMatrix: matrix,
          _pendingRigidSource: rigid,
          _pendingRigidPoseRevision: rigid._poseRevision || 0,
        }) };
      }
      return sceneStageModelHydration(state, model, modelIndex, generation, sampledClipSnapshots, mergedGear);
    }));

    if (!sceneModelHydrationIsCurrent({ state, generation })) {
      sceneDestroyStagedModelHydrations(results.filter(function(result: any) { return !result.reused; }));
      gosxSceneEmit("info", "model-hydration-stale", {
        generation,
        currentGeneration: state._modelHydrationGeneration,
        committed: false,
        stale: true,
      });
      return sceneModelHydrationOutcome(counts, generation, "stale", false, true, "");
    }

    const failure: any = results.find(function(result) { return !result || result.ok !== true; });
    if (failure) {
      sceneDestroyStagedModelHydrations(results.filter(function(result: any) { return !result || !result.reused; })); state._modelHydrationFailed = true;
      const failedStage = failure && failure.stage ? failure.stage : "unknown";
      const failedError = failure && failure.error;
      const failedStaged = failure && failure.staged;
      publishSceneModelHydrationStatus(state._modelStatusMount, "failed", {
        generation,
        currentGeneration: generation,
        committed: false,
        stage: failedStage,
        modelID: failedStaged && failedStaged.model ? failedStaged.model.id : "",
        modelIndex: failedStaged ? failedStaged.modelIndex : 0,
        asset: failedStaged && failedStaged.model ? failedStaged.model.src : "",
        error: failedError && failedError.message ? failedError.message : failedError,
        counts,
      });
      console.warn("[gosx] Scene3D model hydration failed during " + failedStage + ":",
        failedError && failedError.message ? failedError.message : failedError);
      gosxSceneEmit("warn", "model-hydration-failed", {
        generation,
        committed: false,
        stale: false,
        stage: failedStage,
        modelID: failedStaged && failedStaged.model ? String(failedStaged.model.id || "") : "",
        asset: failedStaged && failedStaged.model ? String(failedStaged.model.src || "") : "",
        error: failedError && failedError.message ? String(failedError.message) : String(failedError || ""),
      });
      return sceneModelHydrationOutcome(counts, generation, "failed", false, false, failedStage);
    }

    // Reused wrappers may have received independent binary poses while this
    // generation loaded. Refresh only those exact cached identities; new or
    // replaced templates retain this generation's transaction snapshot.
    for (const result of results) {
      const staged = result.staged;
      const source = staged._pendingRigidSource;
      if (source && staged._pendingRigidPoseRevision !== (source._poseRevision || 0)) {
        staged.model = source.rigidInstanceModel;
        staged.rigidInstanceModel = source.rigidInstanceModel;
        staged._pendingRigidMatrix = new Float32Array(sceneModelTransformMatrix(source.rigidInstanceModel));
        staged._poseRevision = source._poseRevision;
      }
      delete staged._pendingRigidSource;
      delete staged._pendingRigidPoseRevision;
    }

    // The entire generation is ready and still current. Replace the previous
    // model-derived records in one synchronous turn, preserving declaration
    // order regardless of network completion order.
    // A kept model keeps its playback record, with its mixer.
    const keptRecords = new Set();
    for (const result of results as any[]) if (result.reused) for (const record of result.staged.modelSkins) keptRecords.add(record);
    sceneDestroyModelWasmMixers(Array.isArray(state._modelSkins) ? state._modelSkins.filter(function(record: any) { return !keptRecords.has(record); }) : state._modelSkins);
    sceneClearHydratedModelRecords(state);
    state._modelAnimations = [];
    state._modelSkins = [];
    // Keep only this committed generation. Moving transforms and removed
    // models cannot accumulate a history of cached geometry.
    const hydrated = { modelCount: results.length, objects: [] as any[], points: [] as any[], labels: [] as any[], sprites: [] as any[], html: [] as any[], lights: [] as any[], staticModels: new Map(), rigidInstances: new Map(), rigidInstancesByID: new Map(), animatedModels: new Map() };
    for (let modelIndex = 0; modelIndex < results.length; modelIndex += 1) {
      const staged = results[modelIndex].staged;
      if (staged._pendingRigidMatrix) {
        if (staged.modelSkins.length) {
          const record = staged.modelSkins[0];
          record.model = staged.model;
          record.rootTransform = staged._pendingRigidMatrix;
          sceneApplyModelSkinPose(record, 0, false);
        }
        for (const object of staged.objects) {
          if (!staged.modelSkins.length) object.parentMatrix = staged._pendingRigidMatrix;
          if (object._crowdSkin) {
            object._crowdSkin.poseRows(object._crowdSkin.atlas, staged.model._crowdPose, object._crowdSkin.rows); object._crowdSkin.rev += 1;
            // A reused wrapper keeps its batch slot, so a changed model tint must reach it here.
            const tint = sceneInstancedGLBTints.get(staged.model) || null, held = object._crowdSkin.tint;
            if (tint !== held && !(tint && held && tint[0] === held[0] && tint[1] === held[1] && tint[2] === held[2] && tint[3] === held[3])) object._crowdSkin.tint = tint;
            sceneCrowdBatchTouch(object);
          }
        }
        delete staged._pendingRigidMatrix;
      }
      if (staticKeys[modelIndex] && sceneReusableStaticModelHydration(staged, null)) {
        hydrated.staticModels.set(staticKeys[modelIndex], staged);
      }
      if (animatedKeys[modelIndex] && sceneReusableAnimatedModelHydration(staged, null)) {
        hydrated.animatedModels.set(animatedKeys[modelIndex], staged);
      }
      if (rigidKeys[modelIndex] && sceneReusableRigidInstance(staged, null)) {
        for (const object of staged.objects) {
          if (object._rigidMaterialProfileStable !== false) object._rigidMaterialProfileStable = true;
        }
        hydrated.rigidInstances.set(rigidKeys[modelIndex], staged);
        const membership = sceneRigidMembershipDescriptor(state, rigidKeys[modelIndex], staged);
        if (membership) hydrated.rigidInstancesByID.set(membership.id, membership);
      }
      for (let index = 0; index < staged.objects.length; index += 1) {
        const object = staged.objects[index];
        state.objects.set(object.id, object);
        hydrated.objects.push(object.id);
      }
      for (let index = 0; index < staged.points.length; index += 1) {
        const point = staged.points[index];
        state.points.push(point);
        hydrated.points.push(point.id);
      }
      for (let index = 0; index < staged.labels.length; index += 1) {
        const label = staged.labels[index];
        state.labels.set(label.id, label);
        hydrated.labels.push(label.id);
      }
      for (let index = 0; index < staged.sprites.length; index += 1) {
        const sprite = staged.sprites[index];
        state.sprites.set(sprite.id, sprite);
        hydrated.sprites.push(sprite.id);
      }
      for (let index = 0; index < staged.html.length; index += 1) {
        const entry = staged.html[index];
        state.html.set(entry.id, entry);
        hydrated.html.push(entry.id);
      }
      for (let index = 0; index < staged.lights.length; index += 1) {
        const light = staged.lights[index];
        state.lights.set(light.id, light);
        hydrated.lights.push(light.id);
      }
      Array.prototype.push.apply(state._modelAnimations, staged.modelAnimations);
      Array.prototype.push.apply(state._modelSkins, staged.modelSkins);
    }
    state._hydratedModelRecords = hydrated;
    state._modelHydrationUncommitted = false;
    counts.objects = hydrated.objects.length;
    counts.points = hydrated.points.length;
    counts.labels = hydrated.labels.length;
    counts.sprites = hydrated.sprites.length;
    counts.html = hydrated.html.length;
    counts.lights = hydrated.lights.length;
    publishSceneModelHydrationStatus(state._modelStatusMount, "committed", {
      generation,
      currentGeneration: generation,
      committed: true,
      counts,
    });
    gosxSceneEmit("info", "model-hydration-committed", Object.assign({
      generation,
      committed: true,
      stale: false,
    }, counts));
    return sceneModelHydrationOutcome(counts, generation, "committed", true, false, "");
  }
  // Load the full models only after this mount's preview generation committed.
  function refinePreview(state: any, mount: any, models: any[], entries: any[], token: any, applyModels: any, canRender: any, renderTimeoutMS: number, restorePreview: any, variantScope: any, setAttrValue: any, sceneModelHydrationOutcomeDetail: any, sceneProgressiveModelTokenCurrent: any) {
    const previewGeneration = token.previewGeneration;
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
    })).then(function(results: any[]) {
      if (!sceneProgressiveModelTokenCurrent(state, token) || !Array.isArray(results) || !results.some(function(result: any) { return result && result.ok; })) {
        return null;
      }
      const nextModels = models.map(function(model: any, index: any) {
        const matched = results.find(function(result: any) {
          return result && result.ok && result.entry && result.entry.index === index;
        });
        return matched ? sceneFullModelFromProgressive(model) : model;
      });
      const firstOK = results.find(function(result: any) { return result && result.ok; });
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
      return Promise.resolve(swapResult).then(function(outcome: any) {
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
  }
  return { loadSceneModelAsset, instantiateObject: sceneInstantiateModelObject, stage: sceneStageModelHydration, hydrateGeneration, withAssetFit: sceneModelWithAssetFit, refinePreview };
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_model_hydration_api = { create: createSceneModelHydration };
}
