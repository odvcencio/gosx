  // Applies glTF node and morph animation to the objects of a loaded model.
  // ---------------------------------------------------------------------------
  // Mesh primitive extraction
  // ---------------------------------------------------------------------------

  // Renormalize a VEC3 stream in place. KHR_mesh_quantization stores a normal
  // as a normalized BYTE or SHORT, so the decoded vector is up to half a
  // lattice step short of unit length. The world-transform path renormalizes
  // already, but the skinned path keeps the model-space vector, so do it here.
  // Matrix snapshot helpers: transform-only changes (live model move or
  // animated node TRS) must re-apply even when the sampled weights did not
  // change, so the apply tracks the last node/model matrices per entry.
  function gltfMatrixChanged(last: any, current: any) {
    if (!last && !current) {
      return false;
    }
    if (!last || !current) {
      return true;
    }
    for (var i = 0; i < 16; i++) {
      if (last[i] !== current[i]) {
        return true;
      }
    }
    return false;
  }

  function gltfCopyMat4(m: any) {
    var out = new Float32Array(16);
    if (m) {
      for (var i = 0; i < 16 && i < m.length; i++) {
        out[i] = m[i];
      }
    }
    return out;
  }
  // ---------------------------------------------------------------------------
  // Animated morph weights — per-frame fold driven by the motion mixers
  // ---------------------------------------------------------------------------

  // Morph target names for one primitive: extras.targetNames on the mesh, or
  // on the primitive, the usual glTF convention; null when neither has them.
  function gltfMorphTargetNames(mesh: any, primitive: any) {
    var names = mesh?.extras?.targetNames;
    if (!Array.isArray(names)) names = primitive?.extras?.targetNames;
    return Array.isArray(names) ? names.slice() : null;
  }

  // A model's own weights ({name: weight}, Model.MorphWeights) as one value
  // per target of meta, NaN where the model names no weight. A key matches a
  // target name; without names a whole-number key picks a target by index.
  // Returns null when the model names no target of this primitive.
  function gltfMorphOverrideWeights(meta: any, weights: any) {
    if (!weights || typeof weights !== "object") return null;
    var names = meta.targetNames, out = null;
    for (var t = 0; t < meta.defaults.length; t++) {
      var key = names ? names[t] : String(t);
      if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(weights, key)) continue;
      var value = weights[key];
      if (!Number.isFinite(value)) continue;
      if (!out) out = new Array(meta.defaults.length).fill(NaN);
      out[t] = value;
    }
    return out;
  }

  // Resolve the effective weight vector for one morph meta against the
  // decoded mixer pose. Finite numbers only (no coercion). An animated weight
  // wins, then the model's own weight (override, from
  // gltfMorphOverrideWeights), then the authored one. Returns null when the
  // effective vector already matches lastWeights.
  function gltfMorphEffectiveWeights(meta: any, animatedWeights: any, lastWeights: any, override?: number[] | null) {
    var defaults = meta.defaults;
    var count = defaults.length;
    if (!count) {
      return null;
    }
    var pose = animatedWeights && typeof animatedWeights.get === "function"
      ? animatedWeights.get(meta.nodeIndex)
      : null;
    var values = pose && pose.weights != null && typeof pose.weights.length === "number"
      ? pose.weights
      : null;
    var effective = new Array(count);
    var changed = !lastWeights || lastWeights.length !== count;
    for (var t = 0; t < count; t++) {
      var raw = values && t < values.length ? values[t] : NaN;
      if ((!Number.isFinite(raw)) && override) {
        raw = override[t];
      }
      if (!Number.isFinite(raw)) {
        raw = defaults[t];
      }
      effective[t] = raw;
      if (!changed && raw !== lastWeights[t]) {
        changed = true;
      }
    }
    return changed ? effective : null;
  }

  // Fold the weighted target deltas into FRESH primitive-local streams from
  // the immutable base — repeated applications can never accumulate.
  function gltfFoldAnimatedMorphStreams(meta: any, weights: any) {
    var positions = new Float32Array(meta.basePositions);
    var normals = meta.baseNormals ? new Float32Array(meta.baseNormals) : null;
    var tangents = meta.baseTangents ? new Float32Array(meta.baseTangents) : null;
    for (var t = 0; t < weights.length; t++) {
      var weight = weights[t];
      if (!isFinite(weight) || weight === 0) {
        continue;
      }
      var target = meta.targetPositions[t];
      if (target) {
        for (var i = 0; i < positions.length; i++) {
          positions[i] += weight * target[i];
        }
      }
      if (normals) {
        target = meta.targetNormals[t];
        if (target) {
          for (var n = 0; n < normals.length; n++) {
            normals[n] += weight * target[n];
          }
        }
      }
      if (tangents) {
        target = meta.targetTangents[t];
        if (target) {
          for (var v = 0; v < meta.vertexCount; v++) {
            tangents[v * 4] += weight * target[v * 3];
            tangents[v * 4 + 1] += weight * target[v * 3 + 1];
            tangents[v * 4 + 2] += weight * target[v * 3 + 2];
          }
        }
      }
    }
    if (!normals) {
      normals = gltfGenerateFlatNormals(positions);
    }
    if (!tangents) {
      tangents = gltfComputeTangents(positions, normals, meta.baseUVs || gltfGenerateDefaultUVs(meta.vertexCount), meta.indices);
    }
    return { positions: positions, normals: normals, tangents: tangents, indices: meta.indices || null };
  }

  // Transform folded primitive-local streams by one matrix, mirroring the
  // load-time/static model-transform path (sceneApplyStaticModel
  // ObjectTransform): positions through the full transform, normals through
  // the inverse-transpose 3x3 (correct under non-uniform scale), tangent
  // xyz as directions through the linear 3x3 with Gram-Schmidt correction.
  // Reflections reverse every expanded triangle and tangent handedness. Uses
  // only this chunk's glTF matrix helpers — no
  // sceneModelTransform*/sceneNormalizeDirection cross-chunk calls.
  function gltfTransformMorphedStreams(streams: any, worldTransform: any) {
    var outPositions = new Float32Array(streams.positions.length);
    var orientation = sceneAffineDeterminant(worldTransform, 0) < 0 ? -1 : 1;
    var indexed = !!(streams.indices && streams.indices.length);
    var flipCorners = !indexed && orientation < 0;
    var vertexCount = Math.floor(streams.positions.length / 3);
    var normalMatrix = sceneAffineNormalMatrix(worldTransform);
    var outNormals = new Float32Array(streams.normals.length);
    const outUVs = streams.uvs ? new Float32Array(streams.uvs) : null;
    const outUVs1 = streams.uvs1 ? new Float32Array(streams.uvs1) : null;
    const outColors = streams.colors ? new Float32Array(streams.colors) : null;
    if (flipCorners) {
      for (const [source, target, width] of [[streams.uvs, outUVs, 2], [streams.uvs1, outUVs1, 2], [streams.colors, outColors, 4]] as any) {
        if (!source || !target) continue;
        for (let i = width; i + 2 * width <= target.length; i += 3 * width) {
          for (let c = i; c < i + width; c++) {
            target[c] = source[c + width];
            target[c + width] = source[c];
          }
        }
      }
    }
    var outTangents = new Float32Array(streams.tangents.length);
    // A reflection permutes all three vertex streams identically.
    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      const p = sourceVertex * 3, dst = vertex * 3;
      const point = gltfTransformPoint(worldTransform, streams.positions[p], streams.positions[p + 1], streams.positions[p + 2]);
      outPositions[dst] = point.x;
      outPositions[dst + 1] = point.y;
      outPositions[dst + 2] = point.z;
      const normal = gltfTransformNormal(normalMatrix, streams.normals[p], streams.normals[p + 1], streams.normals[p + 2]);
      outNormals[dst] = normal.x;
      outNormals[dst + 1] = normal.y;
      outNormals[dst + 2] = normal.z;
      var t = sourceVertex * 4;
      var outT = vertex * 4;
      var tangent = gltfTransformDirection(worldTransform, streams.tangents[t], streams.tangents[t + 1], streams.tangents[t + 2]);
      var dot = tangent.x * outNormals[dst] + tangent.y * outNormals[dst + 1] + tangent.z * outNormals[dst + 2];
      tangent.x -= outNormals[dst] * dot;
      tangent.y -= outNormals[dst + 1] * dot;
      tangent.z -= outNormals[dst + 2] * dot;
      var tangentLen = Math.sqrt(tangent.x * tangent.x + tangent.y * tangent.y + tangent.z * tangent.z);
      if (tangentLen > 1e-8) {
        tangent.x /= tangentLen;
        tangent.y /= tangentLen;
        tangent.z /= tangentLen;
      }
      outTangents[outT] = tangent.x;
      outTangents[outT + 1] = tangent.y;
      outTangents[outT + 2] = tangent.z;
      var w = streams.tangents[t + 3];
      outTangents[outT + 3] = (Number.isFinite(w) ? w : 1) * orientation;
    }
    var outIndices: Uint32Array | null = null;
    if (indexed) {
      outIndices = new Uint32Array(streams.indices);
      if (orientation < 0) {
        for (var tri = 0; tri + 2 < outIndices.length; tri += 3) {
          var tmpIdx = outIndices[tri + 1];
          outIndices[tri + 1] = outIndices[tri + 2];
          outIndices[tri + 2] = tmpIdx;
        }
      }
    }
    return { positions: outPositions, normals: outNormals, uvs: outUVs, uvs1: outUVs1, colors: outColors, tangents: outTangents, indices: outIndices };
  }

  // Cache keys the bounds/snapshot layers attach to vertices objects.
  // Gear that wears a model's own material joins the body's vertex streams, so
  // a player is one skinned mesh and one draw. entry is a skinned morph entry;
  // pieces are normalized vertex sets bound to their joints. The body's streams
  // are kept in entry.body (the morph fold keeps writing the body part there)
  // and the live vertices hold the body followed by the pieces. An empty list
  // restores the body alone.
  const GLTF_MERGE_STREAMS = [["positions", 3], ["normals", 3], ["uvs", 2], ["tangents", 4], ["joints", 4], ["weights", 4], ["uvs1", 2], ["colors", 4]] as const;
  function gltfMergeGear(entry: any, pieces: any) {
    var v = entry.vertices;
    if (!entry.body) {
      entry.body = { count: v.count, positions: v.positions, normals: v.normals, uvs: v.uvs, uvs1: v.uvs1, colors: v.colors, tangents: v.tangents, joints: v.joints, weights: v.weights, indices: v.indices };
    }
    entry.tail = pieces || [];
    gltfRebuildMerged(entry);
  }

  function gltfRebuildMerged(entry: any) {
    var v = entry.vertices, body = entry.body, parts: any[] = [body].concat(entry.tail || []);
    let total = 0, length = 0;
    for (const part of parts) {
      total += part.count;
      length += part.indices?.length || part.count;
    }
    for (const [name, stride] of GLTF_MERGE_STREAMS) {
      if (name === "uvs1" && !body.uvs1 || name === "colors" && !parts.some(part => part.colors)) continue;
      if (parts.length === 1) { v[name] = body[name]; continue; }
      const out = new Float32Array(total * stride);
      let at = 0;
      for (const part of parts) {
        const src = part[name], n = part.count * stride;
        if (src && src.length >= n) out.set(n === src.length ? src : src.subarray(0, n), at);
        else if (name === "colors") out.fill(1, at, at + n);
        else if (name === "tangents") for (let i = at; i < at + n; i += 4) out[i] = out[i + 3] = 1;
        else if (name === "normals") for (let i = at + 1; i < at + n; i += 3) out[i] = 1;
        at += n;
      }
      v[name] = out;
    }
    if (parts.length === 1 || !parts.some(part => part.indices?.length)) v.indices = body.indices;
    else {
      const idx = new Uint32Array(length);
      let at = 0, base = 0;
      for (const part of parts) {
        const indices = part.indices;
        for (let i = 0; i < (indices?.length || part.count); i++) idx[at++] = base + (indices?.length ? indices[i] : i);
        base += part.count;
      }
      v.indices = idx;
    }
    v.count = total;
    v.immutable && v.revision++;
    gltfDropVertexCaches(v);
  }

  var GLTF_MORPH_CACHE_KEYS = ["_skinnedLocalBounds", "_localBounds", "_bounds"];
  var GLTF_ANIM_STREAM_KEYS = ["positions", "normals", "tangents", "uvs", "indices", "colors"] as const;

  function gltfDropVertexCaches(vertices: any) {
    for (var i = 0; i < GLTF_MORPH_CACHE_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(vertices, GLTF_MORPH_CACHE_KEYS[i])) {
        delete vertices[GLTF_MORPH_CACHE_KEYS[i]];
      }
    }
  }

  // Number coercion with fallback for live model fields riding node-anim
  // entries.
  function gltfAnimNumber(value: any, fallback: any) {
    var n = typeof value === "number" ? value : Number(value);
    return isFinite(n) ? n : fallback;
  }

  // Per-frame rigid node TRS playback, published as
  // window.__gosx_scene3d_gltf_api.applyNodeAnimPose. Entries are the
  // per-instance live records the mount layer builds (_nodeAnimLive): each
  // carries immutable pristine primitive-local inputs (retained at load,
  // never the baked world-transform outputs), the target node index, the
  // authored instance-local matrix for instanced copies, and the live
  // vertices/points/lines object it owns. nodeTransforms is the model-local
  // node map from sceneAnimBuildNodeTransforms(nodes, pose, null,
  // rootNodes); it always contains every node, so a stopped or reset mixer
  // yields the authored pose. The model/root transform is applied exactly
  // once (mesh entries via entry.modelMatrix refreshed from the record's
  // live root transform each tick; points/lines keep that same exact affine
  // as parentMatrix outside their node-local rebuilt positions). No cached asset
  // input is ever mutated: every changed frame writes fresh output arrays,
  // so point/line render caches receive genuinely new positions and
  // re-upload. Nothing is ever reconstructed by inverting a baked transform
  // — the compose is always animated node-world * authored instance-local *
  // primitive-local, plus the model transform once — so singular or
  // zero-scale authored transforms can never block a later valid pose.
  function gltfApplyNodeAnimPose(entries: any, nodeTransforms: any) {
    if (!Array.isArray(entries)) {
      return;
    }
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry) {
        continue;
      }
      var anim = nodeTransforms && typeof nodeTransforms.get === "function"
        ? nodeTransforms.get(entry.nodeIndex)
        : null;
      var instanceMatrix = entry.instanceMatrix || null;
      // Animated node world * authored instance-local. The entry.nodeMatrix
      // fallback is the authored world transform (already containing the
      // instance offset for instanced copies), so it is never multiplied a
      // second time.
      var nodeMatrix;
      if (anim) {
        nodeMatrix = instanceMatrix ? sceneMat4Multiply(anim, instanceMatrix) : anim;
      } else {
        nodeMatrix = entry.nodeMatrix || null;
      }
      if (entry.kind === "mesh" && entry.meta && entry.vertices) {
        var model = entry.modelMatrix || null;
        var nodeChanged = gltfMatrixChanged(entry.lastNodeMatrix, nodeMatrix);
        var modelChanged = gltfMatrixChanged(entry.lastModelMatrix, model);
        if (!nodeChanged && !modelChanged) {
          continue;
        }
        var meta = entry.meta;
        var base = {
          positions: meta.basePositions,
          normals: meta.baseNormals,
          uvs: meta.baseUVs,
          tangents: meta.baseTangents,
          indices: meta.baseIndices || null,
          colors: meta.baseColors || null,
        };
        var needLocal = Boolean(entry.modelLocalVertices?.positions);
        var local = (nodeMatrix && (!model || needLocal)) ? gltfTransformMorphedStreams(base, nodeMatrix) : base;
        var finalStreams = (model && nodeMatrix && !needLocal)
          ? gltfTransformMorphedStreams(base, sceneMat4Multiply(model, nodeMatrix))
          : (model ? gltfTransformMorphedStreams(local, model) : local);
        for (const key of GLTF_ANIM_STREAM_KEYS) {
          if (finalStreams[key]) entry.vertices[key] = finalStreams[key];
          if (local[key] && needLocal) entry.modelLocalVertices[key] = local[key];
        }
        if (needLocal) entry.modelLocalVertices.count = meta.vertexCount;
        gltfDropVertexCaches(entry.vertices);
        entry.lastNodeMatrix = nodeMatrix ? gltfCopyMat4(nodeMatrix) : null;
        entry.lastModelMatrix = model ? gltfCopyMat4(model) : null;
      } else if ((entry.kind === "points" || entry.kind === "lines") && entry.object &&
          (gltfMatrixChanged(entry.lastNodeMatrix, nodeMatrix) || gltfMatrixChanged(entry.lastModelMatrix, entry.modelMatrix || null))) {
        var source = entry.basePositions || null;
        var target = entry.object;
        if (source && source.length >= 3 && nodeMatrix) {
          var outPositions = gltfTransformPositions(source, nodeMatrix);
          if (entry.kind === "points") {
            // Fresh array identity every rebuilt frame: the static point VBO
            // cache keys on the typed array, so this forces a real upload.
            target.positions = outPositions;
            target._cachedPos = outPositions;
          } else {
            target.points = gltfPositionsToLinePoints(outPositions);
          }
        }
        // Keep the exact model affine outside the animated node-local stream.
        for (const key of ["x", "y", "z", "rotationX", "rotationY", "rotationZ"])
          target[key] = gltfAnimNumber(entry.modelBase?.[key], 0);
        target.parentMatrix = entry.modelMatrix ? Array.from(entry.modelMatrix) : null;
      }
    }
  }

  // Skinned morph folds are about 2.5 ms of script each, so a frame folds at
  // most GLTF_FOLDS_PER_FRAME of them; the rest wait for the next pose.
  var GLTF_FOLDS_PER_FRAME = 4;
  var gltfFoldBudget = { frame: -1, used: 0 };
  function gltfFoldBudgetTake() {
    if (typeof performance === "undefined") return true;
    var frame = Math.floor(performance.now() / 12);
    if (frame !== gltfFoldBudget.frame) {
      gltfFoldBudget.frame = frame;
      gltfFoldBudget.used = 0;
    }
    return gltfFoldBudget.used++ < GLTF_FOLDS_PER_FRAME;
  }

  // Published per-frame entry point (window.__gosx_scene3d_gltf_api.
  // applyMorphPose). nodeTransforms (optional) is the model-local node map
  // from sceneAnimBuildNodeTransforms(nodes, pose, null, rootNodes): animated
  // node TRS WITHOUT the model/root transform, so the model transform below
  // is applied exactly once and skinning/instancing are unaffected.
  // modelWeights (optional) is the model's own {name: weight} record
  // (Model.MorphWeights). A new record object re-folds; the same object with
  // no animated weights costs one comparison per entry.
  function gltfApplyAnimatedMorphPose(entries: any, animatedWeights: any, nodeTransforms: any, modelWeights?: any) {
    if (!Array.isArray(entries)) {
      return;
    }
    var weightsOwner = modelWeights || null;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || !entry.meta || !entry.vertices) {
        continue;
      }
      var meta = entry.meta;
      if (entry.overrideFrom !== weightsOwner || entry.override === undefined) {
        entry.override = gltfMorphOverrideWeights(meta, weightsOwner);
        entry.overrideFrom = weightsOwner;
      } else if (entry.skinned && !animatedWeights) {
        continue;
      }
      var effective = gltfMorphEffectiveWeights(meta, animatedWeights, entry.lastWeights, entry.override);
      if (entry.skinned) {
        // Skinned instances stay primitive-local: node and model transforms
        // fold in at skin time through the joint matrices.
        if (!effective) {
          continue;
        }
        if (!gltfFoldBudgetTake()) {
          // Too many models fold in this frame (the first pose of 22 players is one
          // task of about 80 ms): this one folds on the next pose.
          entry.overrideFrom = undefined;
          continue;
        }
        var skinnedFold = gltfFoldAnimatedMorphStreams(meta, effective);
        if (entry.body) {
          // Gear is merged into the vertices: the fold is the body part.
          entry.body.positions = skinnedFold.positions;
          entry.body.normals = skinnedFold.normals;
          entry.body.tangents = skinnedFold.tangents;
          gltfRebuildMerged(entry);
        } else {
          entry.vertices.positions = skinnedFold.positions;
          entry.vertices.normals = skinnedFold.normals;
          entry.vertices.tangents = skinnedFold.tangents;
          // A skinned morph stream is a revisioned snapshot (revision starts
          // at 0): the planner and the upload re-read it only after a fold.
          entry.vertices.immutable && entry.vertices.revision++;
          gltfDropVertexCaches(entry.vertices);
        }
        entry.lastWeights = effective;
        entry.lastFolded = skinnedFold;
        continue;
      }
      // Node matrix: the animated model-local matrix when available, else
      // the authored asset matrix. Instanced primitives compose the animated
      // node world with their authored instance-local matrix; the baked
      // entry.nodeMatrix already contains that offset, never applied twice.
      var nodeMatrix = entry.nodeMatrix || null;
      var instanceMatrix = meta.instanceMatrix || null;
      var anim = null;
      if (nodeTransforms && typeof nodeTransforms.get === "function") {
        anim = nodeTransforms.get(meta.nodeIndex);
      } else if (!nodeTransforms && animatedWeights && typeof animatedWeights.get === "function") {
        // Bare-VM fallback (no mount): rebuild node-local TRS from the pose
        // with the same per-component fallbacks buildNodeTransforms uses.
        var pose = animatedWeights.get(meta.nodeIndex);
        if (pose && (pose.translation != null || pose.position != null || pose.rotation != null || pose.scale != null)) {
          anim = sceneTRSToMat4(
            (pose.translation || pose.position || meta.nodeTranslation || [0, 0, 0]),
            (pose.rotation || meta.nodeRotation || [0, 0, 0, 1]),
            (pose.scale || meta.nodeScale || [1, 1, 1])
          );
        }
      }
      if (anim && (!meta.instanced || instanceMatrix)) {
        nodeMatrix = instanceMatrix
          ? sceneMat4Multiply(anim, instanceMatrix)
          : anim;
      }
      var modelMatrix = entry.modelMatrix || null;
      var nodeChanged = gltfMatrixChanged(entry.lastNodeMatrix, nodeMatrix);
      var modelChanged = gltfMatrixChanged(entry.lastModelMatrix, modelMatrix);
      if (!effective && !nodeChanged && !modelChanged) {
        continue;
      }
      // Re-fold only when weights changed; transform-only changes reuse the
      // cached primitive-local fold.
      var folded = effective
        ? gltfFoldAnimatedMorphStreams(meta, effective)
        : (entry.lastFolded || gltfFoldAnimatedMorphStreams(meta, entry.lastWeights || meta.defaults));
      entry.lastFolded = folded;
      if (effective) {
        entry.lastWeights = effective;
      }
      // Node stage → model-local asset-space geometry (the _modelLocalVertices
      // contract: node transform INCLUDED). Model stage → world, once.
      var foldedStreams = { positions: folded.positions, normals: folded.normals, tangents: folded.tangents, indices: entry.vertices.indices, uvs: meta.baseUVs, uvs1: meta.baseUVs1, colors: meta.baseColors };
      var local = nodeMatrix ? gltfTransformMorphedStreams(foldedStreams, nodeMatrix) : foldedStreams;
      var finalStreams = modelMatrix ? gltfTransformMorphedStreams(local, modelMatrix) : local;
      for (const key of ["positions", "normals", "tangents", "indices", "uvs", "uvs1", "colors"] as const) {
        entry.vertices[key] = finalStreams[key];
        if (entry.modelLocalVertices?.positions) entry.modelLocalVertices[key] = local[key];
      }
      if (entry.modelLocalVertices?.positions) entry.modelLocalVertices.count = meta.vertexCount;
      gltfDropVertexCaches(entry.vertices);
      entry.lastNodeMatrix = nodeMatrix ? gltfCopyMat4(nodeMatrix) : null;
      entry.lastModelMatrix = modelMatrix ? gltfCopyMat4(modelMatrix) : null;
    }
  }

  // ---------------------------------------------------------------------------
  // 4x4 matrix helpers — delegates to shared functions in 11-scene-math.ts
  // (SCENE_IDENTITY_MAT4, sceneMat4Multiply, sceneTRSToMat4)
  // ---------------------------------------------------------------------------

  // Build a 4x4 matrix from glTF node TRS or raw matrix.
  function gltfNodeTransform(node: any) {
    if (node.matrix) {
      return new Float32Array(node.matrix);
    }

    var t = node.translation || [0, 0, 0];
    var r = node.rotation    || [0, 0, 0, 1];
    var s = node.scale       || [1, 1, 1];

    return sceneTRSToMat4(t, r, s);
  }

  // Transform a vec3 position by a 4x4 matrix (w=1 homogeneous).
  function gltfTransformPoint(m: any, x: any, y: any, z: any) {
    return {
      x: m[0] * x + m[4] * y + m[8]  * z + m[12],
      y: m[1] * x + m[5] * y + m[9]  * z + m[13],
      z: m[2] * x + m[6] * y + m[10] * z + m[14],
    };
  }

  // Transform a vec3 direction by upper-left 3x3 of a 4x4 matrix.
  function gltfTransformDirection(m: any, x: any, y: any, z: any) {
    return {
      x: m[0] * x + m[4] * y + m[8]  * z,
      y: m[1] * x + m[5] * y + m[9]  * z,
      z: m[2] * x + m[6] * y + m[10] * z,
    };
  }

  function gltfTransformNormal(nm: any, x: any, y: any, z: any) {
    var rx = nm[0] * x + nm[3] * y + nm[6] * z;
    var ry = nm[1] * x + nm[4] * y + nm[7] * z;
    var rz = nm[2] * x + nm[5] * y + nm[8] * z;
    var len = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (len > 1e-8) { rx /= len; ry /= len; rz /= len; }
    return { x: rx, y: ry, z: rz };
  }
