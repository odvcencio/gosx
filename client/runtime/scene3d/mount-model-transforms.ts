  // Applies a model's transform and hidden state to its meshes, tangents and animations.
  function sceneModelTransform(point: any, model: any, mode?: any) {
    const local = point && typeof point === "object" ? point : { x: 0, y: 0, z: 0 };
    const matrix = sceneModelTransformMatrix(model);
    const out = sceneMatrixTransformInto({}, matrix, local.x, local.y, local.z, 4, false);
    if (!mode) {
      out.x += matrix[12]; out.y += matrix[13]; out.z += matrix[14];
    }
    return out;
  }

  function sceneModelMaxScale(model: any) {
    const sx = Math.abs(sceneNumber(model && model.scaleX, 1)), sy = Math.abs(sceneNumber(model && model.scaleY, 1)), sz = Math.abs(sceneNumber(model && model.scaleZ, 1));
    return Math.max(sx, sy, sz);
  }

  function sceneModelZeroOpacityHidesObject(model: any, object: any) {
    const opacity = object && Object.prototype.hasOwnProperty.call(object, "opacity")
      ? sceneNumber(object.opacity, sceneNumber(model && model.opacity, 1))
      : sceneNumber(model && model.opacity, 1);
    if (opacity > 0.0001) {
      return false;
    }
    const material = sceneObjectMaterialProfile(object);
    // Zero authored opacity only hides the draw when the material cannot
    // mask its own fill: authored mesh shaders and materials carrying an
    // enabled numeric alpha cutoff (0 included) keep rendering the masked
    // fill, so the hide gate spares them alongside the shader exemption.
    return !sceneMaterialUsesAuthoredMeshShader(material) &&
      !sceneMaterialHasEnabledNumericAlphaCutoff(material);
  }

  function sceneModelEffectivelyHidden(model: any, object: any) {
    return Boolean(model && model.visible === false)
      || Boolean(model && model.attachments && sceneModelAttachmentHidden(model, object))
      || sceneModelMaxScale(model) <= 0.0015
      || sceneModelZeroOpacityHidesObject(model, object);
  }

  function sceneApplyModelObjectHiddenState(object: any, model: any) {
    if (!object) {
      return;
    }
    object._modelHidden = sceneModelEffectivelyHidden(model, object);
  }

  function sceneModelTransformMatrix(model: any) {
    return sceneObjectModelMatrix(model, 0);
  }

  function sceneCloneModelAnimations(animations: any) {
    if (!Array.isArray(animations)) {
      return [];
    }
    return animations.map(function(clip, index) {
      const source = clip && typeof clip === "object" ? clip : {};
      const channels = Array.isArray(source.channels) ? source.channels.map(function(channel: any) {
        const ch = channel && typeof channel === "object" ? channel : {};
        return {
          targetID: ch.targetID != null ? ch.targetID : ch.targetNode,
          targetNode: ch.targetNode != null ? ch.targetNode : ch.targetID,
          property: typeof ch.property === "string" ? ch.property : "translation",
          componentCount: sceneNumber(ch.componentCount, 0),
          interpolation: typeof ch.interpolation === "string" && ch.interpolation ? ch.interpolation : "LINEAR",
          times: ch.times instanceof Float32Array ? new Float32Array(ch.times) : sceneTypedFloatArray(ch.times),
          values: ch.values instanceof Float32Array ? new Float32Array(ch.values) : sceneTypedFloatArray(ch.values),
        };
      }) : [];
      return {
        name: typeof source.name === "string" && source.name ? source.name : ("clip-" + index),
        duration: sceneNumber(source.duration, 0),
        channels,
      };
    });
  }

  function sceneModelTransformMeshFloats(values: any, tupleSize: any, mapper: any) {
    const source = values instanceof Float32Array ? values : sceneTypedFloatArray(values);
    const typed = new Float32Array(source.length);
    const safeTupleSize = Math.max(1, Math.floor(sceneNumber(tupleSize, 1)));
    for (let index = 0; index + safeTupleSize - 1 < source.length; index += safeTupleSize) {
      const mapped = mapper(
        sceneNumber(source[index], 0),
        sceneNumber(source[index + 1], 0),
        sceneNumber(source[index + 2], 0),
        safeTupleSize > 3 ? sceneNumber(source[index + 3], 1) : undefined
      );
      typed[index] = sceneNumber(mapped && mapped.x, 0);
      typed[index + 1] = sceneNumber(mapped && mapped.y, 0);
      typed[index + 2] = sceneNumber(mapped && mapped.z, 0);
      if (safeTupleSize > 3) {
        typed[index + 3] = sceneNumber(mapped && mapped.w, 1);
      }
    }
    return typed;
  }

  function sceneCloneModelMeshIndices(indices: any, reverseTriangles?: any, count?: any) {
    let out = indices instanceof Uint32Array ? new Uint32Array(indices) : null;
    if (!out && reverseTriangles) {
      out = new Uint32Array(count);
      for (let i = 0; i < out.length; i += 1) out[i] = i;
    }
    if (out && reverseTriangles) for (let i = 0; i + 2 < out.length; i += 3) {
      const swap = out[i + 1]; out[i + 1] = out[i + 2]; out[i + 2] = swap;
    }
    return out;
  }

  function sceneModelTransformTangents(values: any, normals: any, model: any, orientation?: any) {
    const modelMatrix = sceneModelTransformMatrix(model);
    const out = sceneModelTransformMeshFloats(values, 4, function(x: any, y: any, z: any, w: any) {
      const tangent = sceneMatrixTransformInto({}, modelMatrix, x, y, z, 4, false);
      return { x: tangent.x, y: tangent.y, z: tangent.z, w: sceneNumber(w, 1) * orientation };
    });
    for (let i = 0; i + 3 < out.length; i += 4) {
      const n = i / 4 * 3;
      const dot = out[i] * normals[n] + out[i + 1] * normals[n + 1] + out[i + 2] * normals[n + 2];
      const tangent = sceneNormalizeDirection({ x: out[i] - normals[n] * dot, y: out[i + 1] - normals[n + 1] * dot, z: out[i + 2] - normals[n + 2] * dot });
      out[i] = tangent.x; out[i + 1] = tangent.y; out[i + 2] = tangent.z;
    }
    return out;
  }
