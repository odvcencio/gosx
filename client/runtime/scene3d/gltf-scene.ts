  // Walks the glTF nodes and extracts meshes, instances, lights, animations and skins.
  // ---------------------------------------------------------------------------
  // Mesh node extraction — produces objects for the scene asset
  // ---------------------------------------------------------------------------

  // Synthesized primitive id: an authored mesh name wins over the positional
  // "mesh-<index>" form, and idSuffix marks instanced copies.
  function gltfPrimitiveID(mesh: any, meshIndex: any, channel: any, p: any, suffix: any) {
    return (mesh.name || ("mesh-" + meshIndex)) + "-" + channel + "-" + p + suffix;
  }

  // Shared alpha-pass gate: BLEND or sub-unit opacity renders in the alpha
  // pass, except MASK. MASK belongs to opaque/depth-writing routing and
  // carries the authored alphaCutoff into the color renderers' coverage
  // discard. Cutout-shadow rendering remains a separate capability. One
  // predicate backs the points/lines blendMode strings and the mesh
  // renderPass so the three sites cannot drift apart.
  function gltfIsAlphaMaterial(material: any) {
    if (material.alphaMode === "MASK") {
      return false;
    }
    return material.alphaMode === "BLEND" || material.opacity < 0.999;
  }

  // Node-identity suffix appended only when the node's mesh is reused by
  // multiple reachable nodes; empty otherwise.
  function gltfNodeSuffix(sharedMeshes: any, nodeIndex: any) {
    return sharedMeshes ? "-n" + nodeIndex : "";
  }

  function gltfAnimationMatrices(nodeIndex: number, instance: any, world: any) {
    return {
      nodeIndex,
      instanceMatrix: instance ? gltfCopyMat4(instance) : null,
      nodeMatrix: gltfCopyMat4(world),
    };
  }

  function gltfExtractMeshNode(gltf: any, meshIndex: any, binaryBuffer: any, worldTransform: any, result: any, skinIndex: any, node: any, idSuffix: any, nodeIndex: any, instanceMatrix: any, animateTRSFlag: any, instanceBatch?: any) {
    var mesh = gltf.meshes[meshIndex];
    if (!mesh) return;
    var suffix = idSuffix || "";
    var animateMorph = gltfRetainMorphs || (nodeIndex != null && gltfNodeHasWeightAnimation(gltf, nodeIndex));
    var animateTRS = animateTRSFlag === true;

    var skin = skinIndex != null && result.skins ? result.skins[skinIndex] : null;
    var isSkinned = !!skin;

    for (var p = 0; p < mesh.primitives.length; p++) {
      var primitive = mesh.primitives[p];
      gltfRejectCompressedPrimitive(primitive);
      var mode = primitive.mode != null ? primitive.mode : 4;
      var material = gltfExtractMaterial(gltf, primitive.material, binaryBuffer);
      var blobKeeper = gltfBlobURLKeepers.get(gltf);
      if (blobKeeper && material && typeof material === "object") Reflect.set(material, GLTF_BLOB_URL_KEEPER, blobKeeper);
      var extras = gltfCollectScene3DExtras(node, mesh, primitive);

      if (mode === 0 || mode === 1 || mode === 2 || mode === 3) {
        const points = mode === 0;
        const id = primitive.attributes?.POSITION;
        if (id == null) continue; // Attribute-only overlay.
        const local = gltfReadAccessor(gltf, id, binaryBuffer);
        const count = local.length / 3;
        if (count < (points ? 1 : 2)) continue;
        const positions = gltfTransformPositions(local, worldTransform);
        const order = gltfReadIndices(gltf, primitive, binaryBuffer, count);
        const entry: any = {
          id: gltfPrimitiveID(mesh, meshIndex, points ? "points" : "lines", p, suffix),
          color: material.color || (points ? "#ffffff" : "#cccccc"),
          opacity: material.opacity ?? 1,
          blendMode: gltfIsAlphaMaterial(material) ? "alpha" : "",
        };
        // The transform leaves the local stream pristine. Retain it in draw
        // order for points. Line segments still address the original order.
        if (animateTRS) entry._nodeAnim = {
          ...gltfAnimationMatrices(nodeIndex, instanceMatrix, worldTransform),
          basePositions: points && order ? gltfGatherStream(local, order, 3) : new Float32Array(local),
        };
        if (points) {
          entry.size = 1;
          entry.depthWrite = material.alphaMode !== "BLEND";
          entry.attenuation = false;
          entry.sizes = [];
          entry.colors = [];
          gltfReadPointStreams(entry, gltf, primitive, binaryBuffer, count, positions, order);
          result.points.push(gltfApplyScene3DExtras(entry, extras, GLTF_POINT_EXTRA_KEYS));
        } else {
          entry.kind = "lines";
          entry.points = gltfPositionsToLinePoints(positions);
          entry.lineSegments = gltfLineSegments(mode, count, order);
          entry.material = material;
          result.objects.push(gltfApplyScene3DExtras(entry, extras, GLTF_OBJECT_EXTRA_KEYS));
          result.materials.push(material);
        }
        continue;
      }

      // Handle TRIANGLES (4), TRIANGLE_STRIP (5), and TRIANGLE_FAN (6) for
      // mesh objects; strip/fan are flattened to triangles during extraction.
      if (mode !== 4 && mode !== 5 && mode !== 6) {
        continue;
      }

      // Resolve authored morph weights BEFORE primitive extraction: a node
      // instantiating this mesh overrides the mesh's own defaults wholesale
      // (glTF 2.0); entries beyond the authored list stay at zero and missing
      // entries read as zero. The fold itself happens inside extraction, on
      // primitive-local streams, before any transform or skinning. The weight
      // list is consumed there immediately — no morph metadata ever rides on
      // the extracted object.
      var authoredWeights = node && Array.isArray(node.weights)
        ? node.weights
        : mesh.weights;
      var geometry = gltfExtractMeshPrimitive(gltf, primitive, binaryBuffer, material.uvTransform, authoredWeights, animateMorph, nodeIndex, node, material.uvSet, material.uvSet1);
      if (!geometry.uvs1) {
        // The material names a second UV set but this primitive carries none.
        delete (material as any).occlusionTexCoord;
        delete (material as any).emissiveTexCoord;
      }
      var vertCount = geometry.count;
      var primitiveSkinned = isSkinned && geometry.joints && geometry.weights;

      var objectPositions;
      var objectNormals;
      var objectTangents;
      // Pristine primitive-local streams for rigid playback. The transform
      // below replaces geometry.uvs/colors/indices with reflection-corrected
      // copies; retaining the originals here keeps playback from applying
      // that correction a second time.
      var animBaseUVs = geometry.uvs;
      var animBaseColors = geometry.colors;
      var animBaseIndices = geometry.indices;

      if (primitiveSkinned) {
        objectPositions = new Float32Array(geometry.positions);
        objectNormals = new Float32Array(geometry.normals);
        objectTangents = new Float32Array(geometry.tangents);
      } else {
        var transformed = gltfTransformMorphedStreams(geometry, worldTransform);
        objectPositions = transformed.positions;
        objectNormals = transformed.normals;
        objectTangents = transformed.tangents;
        geometry.uvs = transformed.uvs;
        geometry.uvs1 = transformed.uvs1;
        geometry.colors = transformed.colors;
        if (transformed.indices) geometry.indices = transformed.indices;
      }

      // Determine render pass from material alpha mode.
      var renderPass = gltfIsAlphaMaterial(material) ? "alpha" : "opaque";

      var objectID = gltfPrimitiveID(mesh, meshIndex, "prim", p, suffix);

      var vertices: any = {
        positions: objectPositions,
        normals: objectNormals,
        uvs: geometry.uvs,
        tangents: objectTangents,
        count: vertCount,
      };
      if (geometry.uvs1) {
        vertices.uvs1 = geometry.uvs1;
      }
      if (geometry.colors) {
        vertices.colors = geometry.colors;
      }
      if (geometry.indices) {
        vertices.indices = geometry.indices;
      }

      var object: any = {
        id: objectID,
        kind: "gltf-mesh",
        // glTF triangle primitives are solid even without a base-color map.
        // The generic Scene3D object fallback is historically wireframe;
        // letting it decide here changes untextured PBR assets into cages.
        // Authored GoSX extras below can still explicitly opt into wireframe.
        wireframe: false,
        vertices: vertices,
        material: material,
        transform: worldTransform,
        renderPass: renderPass, blendMode: renderPass, depthWrite: renderPass === "opaque",
        doubleSided: material.doubleSided,
      };
      if (instanceBatch) {
        object.instanced = true;
        object.isInstanced = true;
        object.instanceCount = instanceBatch.count;
        object.transforms = instanceBatch.matrices;
        object.instanceMatrices = instanceBatch.matrices;
        if (instanceBatch.colors) object.instanceColors = instanceBatch.colors;
        if (Array.isArray(result.instancedMeshes)) {
          result.instancedMeshes.push({
            id: objectID,
            meshIndex: meshIndex,
            primitiveIndex: p,
            nodeIndex: nodeIndex,
            nodeName: node && node.name ? node.name : "",
            instanceCount: instanceBatch.count,
            transforms: instanceBatch.matrices,
            instanceMatrices: instanceBatch.matrices,
            instanceColors: instanceBatch.colors || null,
            vertices: vertices,
            material: material,
            renderPass: renderPass,
            doubleSided: material.doubleSided,
          });
        }
      }

      if (primitiveSkinned) {
        vertices.joints = geometry.joints;
        vertices.weights = geometry.weights;
        object.skinIndex = skinIndex;
        object.skin = skin;
      }

      if (geometry.morphMeta) {
        geometry.morphMeta.targetNames = gltfMorphTargetNames(mesh, primitive);
        geometry.morphMeta.instanced = suffix.indexOf("-inst-") === 0;
        if (geometry.morphMeta.instanced && instanceMatrix) {
          (geometry.morphMeta as any).instanceMatrix = gltfCopyMat4(instanceMatrix);
        }
        object._morphAnim = geometry.morphMeta;
      } else if (!primitiveSkinned && animateTRS) {
        object._nodeAnim = {
          instanced: suffix.indexOf("-inst-") === 0,
          ...gltfAnimationMatrices(nodeIndex, instanceMatrix, worldTransform),
          vertexCount: vertCount,
          basePositions: new Float32Array(geometry.positions),
          baseNormals: new Float32Array(geometry.normals),
          baseTangents: new Float32Array(geometry.tangents),
          baseUVs: new Float32Array(animBaseUVs),
          baseIndices: animBaseIndices ? new Uint32Array(animBaseIndices) : null,
          baseColors: animBaseColors ? new Float32Array(animBaseColors) : null,
        };
      }

      gltfApplyScene3DExtras(object, extras, GLTF_OBJECT_EXTRA_KEYS);
      result.objects.push(object);

      result.materials.push(material);
    }
  }

  // ---------------------------------------------------------------------------
  // Node hierarchy traversal
  // ---------------------------------------------------------------------------

  // EXT_mesh_gpu_instancing lists per-instance transforms in accessors on the
  // node. Return one 4x4 matrix per instance, in the node's own space. A loader
  // that ignores the extension draws one instance instead of every instance, so
  // reading it is a correctness fix, not an optimization.
  function gltfInstanceData(gltf: any, node: any, binaryBuffer: any) {
    const instancing = node.extensions?.EXT_mesh_gpu_instancing;
    if (!instancing) return null;
    // Preflight established a common positive count, even for custom-only attributes.
    const attrs = instancing.attributes;
    const count = gltf.accessors[attrs[Object.keys(attrs)[0]]].count;
    const stream = (...names: string[]) => gltfReadPrimitiveAttribute(gltf, instancing, names, binaryBuffer);
    const t = stream("TRANSLATION")?.values, r = stream("ROTATION")?.values, s = stream("SCALE")?.values;
    const matrices = [];
    for (let i = 0; i < count; i++) {
      matrices.push(gltfNodeTransform({
        translation: t?.subarray(i * 3, i * 3 + 3),
        rotation: r?.subarray(i * 4, i * 4 + 4),
        scale: s?.subarray(i * 3, i * 3 + 3),
      }));
    }
    return { matrices, colors: gltfNormalizeColorAttribute(stream("_COLOR_0", "COLOR_0")), count };
  }

  // KHR_lights_punctual: the document declares lights under
  // extensions.KHR_lights_punctual.lights; a node references one through
  // extensions.KHR_lights_punctual.light. A glTF light shines down its node's
  // -Z axis. The scene light takes world position and direction from the node
  // world matrix. Intensity converts from lux or candela (see below).
  function gltfLightHex(color: any) {
    var rgb = Array.isArray(color) && color.length >= 3 ? color : [1, 1, 1];
    var out = "#";
    for (var i = 0; i < 3; i++) {
      var v = Number(rgb[i]);
      var byte = Math.round(Math.max(0, Math.min(1, isFinite(v) ? v : 1)) * 255);
      out += byte.toString(16).padStart(2, "0");
    }
    return out;
  }

  function gltfExtractNodeLight(gltf: any, node: any, nodeIndex: any, worldTransform: any, result: any) {
    var ref = gltfExtension(node, "KHR_lights_punctual");
    var doc = gltfExtension(gltf, "KHR_lights_punctual");
    if (!ref || !doc || !Array.isArray(doc.lights) || ref.light == null) {
      return;
    }
    var def = doc.lights[ref.light];
    if (!def || typeof def !== "object") {
      return;
    }
    var type = def.type;
    if (type !== "directional" && type !== "point" && type !== "spot") {
      return;
    }
    var dir = gltfTransformDirection(worldTransform, 0, 0, -1);
    var len = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z) || 1;
    var pos = gltfTransformPoint(worldTransform, 0, 0, 0);
    // glTF intensity is photometric: lux (lm/m2) for directional, candela
    // (lm/sr) for point and spot. Dividing by 683 lm/W gives W/m2 and W/sr, and
    // a point light of I W/sr lights a surface 1 m away like a sun of I W/m2.
    // The scene intensity scale is that W/m2 value. The default intensity is 1
    // in glTF, so an unset intensity stays at 1/683 of a unit, as authored.
    // extras.gosxIntensityScale multiplies the result for lights that read dark.
    var rawIntensity = def.intensity != null && isFinite(Number(def.intensity)) ? Number(def.intensity) : 1;
    var scale = Number(def.extras && def.extras.gosxIntensityScale);
    if (!(scale > 0) || !isFinite(scale)) scale = 1;
    var intensity = rawIntensity / 683 * scale;
    var light: any = {
      id: "gltf-light-" + (def.name || ref.light) + "-n" + nodeIndex,
      kind: type,
      color: gltfLightHex(def.color),
      intensity: intensity,
    };
    if (type === "directional" || type === "spot") {
      light.directionX = dir.x / len;
      light.directionY = dir.y / len;
      light.directionZ = dir.z / len;
    }
    if (type !== "directional") {
      light.x = pos.x;
      light.y = pos.y;
      light.z = pos.z;
      // glTF range 0/absent means unbounded; the scene reads 0 the same way.
      light.range = def.range != null && isFinite(Number(def.range)) && Number(def.range) > 0 ? Number(def.range) : 0;
      light.decay = 2;
    }
    if (type === "spot") {
      var spot = def.spot || {};
      var outer = spot.outerConeAngle != null && isFinite(Number(spot.outerConeAngle)) ? Number(spot.outerConeAngle) : Math.PI / 4;
      var inner = spot.innerConeAngle != null && isFinite(Number(spot.innerConeAngle)) ? Number(spot.innerConeAngle) : 0;
      outer = Math.max(0.001, Math.min(Math.PI / 2, outer));
      inner = Math.max(0, Math.min(outer, inner));
      light.angle = outer;
      // The scene cone fades from cos(angle * (1 - penumbra)) to cos(angle).
      light.penumbra = 1 - inner / outer;
    }
    result.lights.push(light);
  }

  function gltfWalkNode(gltf: any, nodeIndex: any, binaryBuffer: any, parentTransform: any, result: any, animatedTRS: any, inheritedAnimated: any, sharedMeshes: any) {
    var node = gltf.nodes[nodeIndex];
    if (!node) {
      return;
    }

    // A node is rigid-animated when it carries a direct TRS channel or any
    // ancestor does; the flag rides the walk so a static child under an
    // animated parent retains pristine inputs without a per-primitive scan.
    var animated = inheritedAnimated === true
      || Boolean(animatedTRS && animatedTRS.has(nodeIndex));
    var localTransform = gltfNodeTransform(node);
    var worldTransform = sceneMat4Multiply(parentTransform, localTransform);

    if (node.mesh != null) {
      var skin = node.skin != null ? node.skin : null;
      var nodeSuffix = gltfNodeSuffix(sharedMeshes.get(node.mesh)?.nodes > 1, nodeIndex);
      var instData = gltfInstanceData(gltf, node, binaryBuffer);
      if (instData) {
        var animateMorphNode = gltfRetainMorphs || gltfNodeHasWeightAnimation(gltf, nodeIndex);
        if (gltfCanBatch(gltf, node, animated, animateMorphNode)) {
          var packed = new Float32Array(instData.count * 16);
          for (var n = 0; n < instData.count; n++) {
            packed.set(sceneMat4Multiply(worldTransform, instData.matrices[n]), n * 16);
          }
          gltfExtractMeshNode(
            gltf,
            node.mesh,
            binaryBuffer,
            new Float32Array(SCENE_IDENTITY_MAT4),
            result,
            null,
            node,
            nodeSuffix,
            nodeIndex,
            null,
            false,
            { matrices: packed, colors: instData.colors, count: instData.count }
          );
        } else {
          for (var n = 0; n < instData.matrices.length; n++) {
            gltfExtractMeshNode(
              gltf,
              node.mesh,
              binaryBuffer,
              sceneMat4Multiply(worldTransform, instData.matrices[n]),
              result,
              skin,
              node,
              "-inst-" + n + nodeSuffix,
              nodeIndex,
              instData.matrices[n],
              animated
            );
          }
        }
      } else {
        gltfExtractMeshNode(gltf, node.mesh, binaryBuffer, worldTransform, result, skin, node, nodeSuffix, nodeIndex, null, animated);
      }
    }

    gltfExtractNodeLight(gltf, node, nodeIndex, worldTransform, result);

    var children = node.children || [];
    for (var i = 0; i < children.length; i++) {
      gltfWalkNode(gltf, children[i], binaryBuffer, worldTransform, result, animatedTRS, animated, sharedMeshes);
    }
  }

  // ---------------------------------------------------------------------------
  // Animation extraction
  // ---------------------------------------------------------------------------

  function gltfExtractAnimations(gltf: any, binaryBuffer: any) {
    if (!gltf.animations || !gltf.animations.length) {
      return [];
    }
    var animations = [];
    for (var a = 0; a < gltf.animations.length; a++) {
      var anim = gltf.animations[a];
      var channels = [];
      var maxTime = 0;

      for (var c = 0; c < anim.channels.length; c++) {
        var ch = anim.channels[c];
        var sampler = anim.samplers[ch.sampler];
        var times = gltfReadAccessor(gltf, sampler.input, binaryBuffer);
        var values = gltfReadAccessor(gltf, sampler.output, binaryBuffer);

        if (times.length > 0) {
          var lastTime = times[times.length - 1];
          if (lastTime > maxTime) {
            maxTime = lastTime;
          }
        }

        // Component count per keyframe. Translation and scale carry 3, rotation
        // carries 4, and a morph "weights" channel carries one value per morph
        // target. The mixer reads this instead of guessing from the property
        // name, so a weights channel interpolates at its true width.
        var componentCount = times.length > 0 ? Math.max(1, Math.floor(values.length / (times.length * (sampler.interpolation === "CUBICSPLINE" ? 3 : 1)))) : 3;

        channels.push({
          targetID: ch.target.node,
          targetNode: ch.target.node,
          property: ch.target.path,
          componentCount: componentCount,
          interpolation: sampler.interpolation || "LINEAR",
          times: times instanceof Float32Array ? times : new Float32Array(times),
          values: values instanceof Float32Array ? values : new Float32Array(values),
        });
      }

      animations.push({
        name: anim.name || "",
        channels: channels,
        duration: maxTime,
      });
    }
    return animations;
  }

  // ---------------------------------------------------------------------------
  // Skin extraction (stored for downstream skeletal animation)
  // ---------------------------------------------------------------------------

  var GLTF_MAX_SKIN_JOINTS = 256;

  function gltfExtractSkin(gltf: any, skinIndex: any, binaryBuffer: any) {
    if (skinIndex == null || !gltf.skins || skinIndex >= gltf.skins.length) {
      return null;
    }
    var skin = gltf.skins[skinIndex];
    var joints = Array.isArray(skin.joints) ? skin.joints.slice() : [];
    if (joints.length > GLTF_MAX_SKIN_JOINTS) {
      throw new Error("[gosx] glTF skin " + JSON.stringify(skin.name || String(skinIndex)) + " has " + joints.length + " joints; the maximum supported is " + GLTF_MAX_SKIN_JOINTS + ".");
    }
    var ibm = skin.inverseBindMatrices != null
      ? new Float32Array(gltfReadAccessor(gltf, skin.inverseBindMatrices, binaryBuffer))
      : null;
    if (!ibm || ibm.length < joints.length * 16) {
      ibm = new Float32Array(joints.length * 16);
      for (var i = 0; i < joints.length; i++) {
        ibm[i * 16] = 1;
        ibm[i * 16 + 5] = 1;
        ibm[i * 16 + 10] = 1;
        ibm[i * 16 + 15] = 1;
      }
    }
    return {
      index: skinIndex,
      name: skin.name || "",
      joints: joints,
      inverseBindMatrices: ibm,
      skeleton: skin.skeleton != null ? skin.skeleton : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Full scene extraction
  // ---------------------------------------------------------------------------

  // Extensions this loader reads. KHR_materials_* map onto StandardMaterial
  // fields the PBR shaders already consume. KHR_texture_transform bakes into
  // the UV buffer. Everything absent from this list is ignored, and the
  // compression extensions raise a named error at the point of use. A file
  // that requires an extension absent from this list fails to load.
  var GLTF_SUPPORTED_EXTENSIONS = [
    // A quantized accessor is an ordinary accessor with a narrow component
    // type. gltfReadAccessor already reads every legal type and honours the
    // normalized flag, and the node transform carries the dequantization, so
    // the loader needs no decoder for this one.
    "KHR_mesh_quantization",
    "KHR_draco_mesh_compression",
    "KHR_texture_basisu",
    "EXT_mesh_gpu_instancing",
    "KHR_materials_emissive_strength",
    "KHR_materials_ior",
    "KHR_materials_volume",
    "KHR_materials_clearcoat",
    "KHR_materials_sheen",
    "KHR_materials_transmission",
    "KHR_materials_diffuse_transmission",
    "KHR_materials_iridescence",
    "KHR_materials_anisotropy",
    "KHR_materials_dispersion",
    "KHR_materials_unlit",
    "KHR_materials_specular",
    "KHR_texture_transform",
    "KHR_lights_punctual",
    "GOSX_texture_variants",
    "EXT_meshopt_compression",
  ];

  function gltfExtensionIsUnsupported(name: any) {
    return GLTF_SUPPORTED_EXTENSIONS.indexOf(name) === -1;
  }

  // A required extension the loader lacks fails the load, naming its JSON path
  // and the extension: the asset would otherwise show wrong. An extension that
  // is only used (the asset has a fallback) loads, with one warning.
  function gltfCheckExtensions(gltf: any) {
    var required = gltf && Array.isArray(gltf.extensionsRequired) ? gltf.extensionsRequired : [];
    var failures = [];
    for (var i = 0; i < required.length; i++) {
      if (gltfExtensionIsUnsupported(required[i])) {
        failures.push("extensionsRequired[" + i + "] " + JSON.stringify(required[i]));
      }
    }
    if (failures.length) {
      throw new Error(
        "glTF requires an extension this loader does not support: " + failures.join(", ")
      );
    }
    var used = gltf && Array.isArray(gltf.extensionsUsed) ? gltf.extensionsUsed : [];
    var ignored = used.filter(function (name: any) {
      return required.indexOf(name) === -1 && gltfExtensionIsUnsupported(name);
    });
    if (ignored.length) {
      console.warn("[gosx] glTF uses extensions this loader ignores: " + ignored.join(", "));
    }
  }

  // True while an extraction keeps every morph target for per-model weights
  // (see gltfExtractScene). Extraction is synchronous, so a module flag set
  // for one call stands in for a parameter threaded through every helper.
  var gltfRetainMorphs = false;

  // retainMorphs keeps each primitive's morph targets after load, as animated
  // morphs do, so a model can fold its own weights per instance at run time
  // (Model.MorphWeights). Without it static targets fold once and are dropped.
  function gltfExtractScene(gltf: any, binaryBuffer: any, retainMorphs?: boolean) {
    var previous = gltfRetainMorphs;
    gltfRetainMorphs = retainMorphs === true;
    try {
      return gltfExtractSceneOnce(gltf, binaryBuffer);
    } finally {
      gltfRetainMorphs = previous;
    }
  }

  function gltfExtractSceneOnce(gltf: any, binaryBuffer: any) {
    var embedded = new Map();
    var blobKeeper = {};
    gltfEmbeddedImageURLs.set(gltf, embedded);
    gltfBlobURLKeepers.set(gltf, blobKeeper);
    try {
      gltfCheckExtensions(gltf);
      var sharedMeshes = gltfValidateDocument(gltf, gltfRetainMorphs, binaryBuffer);
      var result = {
        objects: [] as any,
        instancedMeshes: [] as any,
        points: [] as any,
        materials: [] as any,
        lights: [] as any,
        labels: [] as any,
        sprites: [] as any,
        animations: [] as any,
        skins: [] as any,
        nodes: Array.isArray(gltf.nodes) ? gltf.nodes : [],
      };

      var sceneIndex = gltf.scene != null ? gltf.scene : 0;
      var scene = gltf.scenes && gltf.scenes[sceneIndex];
      if (!scene || !scene.nodes) {
        return result;
      }

      // Extract skins.
      if (gltf.skins) {
        for (var s = 0; s < gltf.skins.length; s++) {
          var skin = gltfExtractSkin(gltf, s, binaryBuffer);
          result.skins[s] = skin;
        }
      }

      var identity = new Float32Array(SCENE_IDENTITY_MAT4);
      var animatedTRS = gltfDirectTRSNodes(gltf);
      for (var i = 0; i < scene.nodes.length; i++) {
        gltfWalkNode(gltf, scene.nodes[i], binaryBuffer, identity, result, animatedTRS, false, sharedMeshes);
      }

      // Extract animations.
      result.animations = gltfExtractAnimations(gltf, binaryBuffer);
      if (embedded.size && gltfEmbeddedBlobRegistry) gltfEmbeddedBlobRegistry.register(blobKeeper, embedded);
    } catch (error) {
      embedded.forEach(function(url: any) {
        try { URL.revokeObjectURL(url); } catch (_e) {}
      });
      embedded.clear();
      gltfEmbeddedImageURLs.delete(gltf);
      gltfBlobURLKeepers.delete(gltf);
      throw error;
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Point overlay: split scene loading
  // ---------------------------------------------------------------------------
  //
  // A scene whose point colors change on a schedule but whose geometry does not
  // would otherwise re-ship the full GLB on every rotation. The split serves
  // the stable attributes (POSITION, _POINT_SIZE) once from an immutable,
  // content-addressed base file, and rotates only a small overlay GLB carrying
  // the attributes that actually change.
  //
  // The overlay names its base in the glTF root extras:
  //
  //   { "extras": { "gosx": { "baseSrc": "/galaxy/geo-<hash>.glb" } } }
  //
  // The model src points at the overlay. The loader fetches it, follows
  // baseSrc (resolved against the overlay URL), extracts the base scene, and
  // patches each point entry whose mesh name and primitive index match an
  // overlay mesh. The base URL changes whenever the geometry content changes,
  // so a base/overlay mismatch cannot arise from caching; the count guard
  // below defends against a server that writes the two files from different
  // layer sets.
  //
  // The page can hide the serial overlay-then-base fetch by preloading the
  // base URL, which it knows at render time.

  // Collect patchable point attributes from an overlay document, keyed by the
  // entry id the base extraction will produce for the same mesh name and
  // primitive index. Only mode-0 (points) primitives participate; an overlay
  // mesh may carry COLOR_0, POSITION, or both, and needs no other attributes.
  function gltfCollectPointOverlay(gltf: any, binaryBuffer: any, retain = gltfRetainMorphs) {
    const uses = gltfValidateDocument(gltf, retain, binaryBuffer, true);
    const out: Record<string, any> = {};
    function visit(index: number, parent: any) {
      const node = gltf.nodes[index];
      const world = sceneMat4Multiply(parent, gltfNodeTransform(node));
      const mesh = gltf.meshes?.[node.mesh];
      for (const [p, primitive] of (mesh?.primitives || []).entries()) {
        const attrs = primitive.attributes;
        if (primitive.mode !== 0 || !attrs) continue;
        const count = gltf.accessors?.[attrs.POSITION ?? attrs.COLOR_0 ?? attrs._POINT_SIZE]?.count;
        if (!count) continue;
        const positions = attrs.POSITION == null ? null :
          gltfTransformPositions(gltfReadAccessor(gltf, attrs.POSITION, binaryBuffer), world);
        // Match the authored override or the same synthesized ID as the base.
        const { id } = gltfCollectScene3DExtras(node, mesh, primitive);
        const suffix = gltfNodeSuffix(uses.get(node.mesh)!.nodes > 1, index);
        const key = typeof id === "string" && id || gltfPrimitiveID(mesh, node.mesh, "points", p, suffix);
        const order = gltfReadIndices(gltf, primitive, binaryBuffer, count);
        out[key] = gltfReadPointStreams({}, gltf, primitive, binaryBuffer, count, positions, order);
      }
      for (const child of node.children || []) visit(child, world);
    }
    for (const root of gltf.scenes?.[gltf.scene ?? 0]?.nodes || []) visit(root, SCENE_IDENTITY_MAT4);
    return out;
  }

  function gltfReadPointStreams(entry: any, gltf: any, primitive: any, binaryBuffer: any, count: number, positions: any, order: any) {
    const colors = gltfNormalizeColorAttribute(gltfReadPrimitiveAttribute(gltf, primitive, ["COLOR_0"], binaryBuffer), true);
    const sizes = gltfPointSizeBuffer(gltf, primitive, binaryBuffer, count);
    entry.count = order?.length ?? count;
    gltfSetPointStreams(entry, { positions, colors, sizes }, order);
    return entry;
  }

  // Point extraction and overlay updates must keep the cache aliases in sync.
  const GLTF_POINT_PATCH_FIELDS = [
    ["colors", "_cachedColors", 4], ["positions", "_cachedPos", 3], ["sizes", "_cachedSizes", 1],
  ] as const;

  function gltfSetPointStreams(entry: any, streams: any, order?: any) {
    for (const [field, cache, width] of GLTF_POINT_PATCH_FIELDS) {
      const values = streams[field];
      if (values) entry[field] = entry[cache] = order ? gltfGatherStream(values, order, width) : values;
    }
  }

  // Patch base point entries in place. A count mismatch means the base and
  // overlay were built from different layer sets; the entry keeps its base
  // attributes so the scene stays renderable, and the skew is reported once
  // per entry rather than corrupting the buffers.
  function gltfApplyPointOverlay(scene: any, overlay: any) {
    for (const entry of scene?.points || []) {
      const patch = overlay[entry.id];
      if (!patch) continue;
      if (patch.count !== entry.count) {
        console.warn("[gosx] glb overlay skipped " + entry.id + ": overlay has " + patch.count + " points, base has " + entry.count);
        continue;
      }
      gltfSetPointStreams(entry, patch);
    }
    return scene;
  }
