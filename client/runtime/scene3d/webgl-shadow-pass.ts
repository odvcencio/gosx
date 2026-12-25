  // Shadow maps of the WebGL2 renderer: slots, cascades and the depth pass.
  // --- Matrix Helpers ---

  // Each light owns one depth array. A framebuffer selects one cascade layer.
  // Eight cascades therefore need two samplers, not eight.
  // withStatic adds one layer after the cascades for the static shadow layer
  // (see sceneShadowStaticKey in 16c-scene-shared-pbr.ts).
  function createSceneShadowSlot(gl: any, size: any, numCascades: any, withStatic?: boolean) {
    var n = Math.max(1, Math.min(4, numCascades | 0));
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH_COMPONENT24, size, size, n + (withStatic ? 1 : 0), 0,
      gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    var cascades = [];
    for (var i = 0; i < n; i++) {
      var framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, 0, i);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      cascades.push({ framebuffer: framebuffer, depthTexture: texture, size: size,
        cascadeIndex: i, splitNear: 0, splitFar: 0, lightMatrix: null as any, _lastPassHash: null as any });
    }
    var staticCascade: any = null;
    if (withStatic) {
      var staticFramebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, staticFramebuffer);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, 0, n);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      staticCascade = { framebuffer: staticFramebuffer, depthTexture: texture, size: size, cascadeIndex: n, staticLayer: true,
        splitNear: 0, splitFar: 0, lightMatrix: null as any, biasScale: 1, _lastPassHash: null as any };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { size: size, numCascades: n, depthTexture: texture, cascades: cascades, hasStatic: Boolean(withStatic), staticCascade: staticCascade, staticReady: false };
  }

  // A directional light with static casters gets one more layer, which counts against the pixel cap.
  function sceneShadowStaticLayerCount(candidate: any, effectiveCascades: number) {
    return candidate.staticBounds && effectiveCascades > 0 ? 1 : 0;
  }

  // A slot is stale when the budget, the cascade count or the static layer no longer matches it.
  function sceneShadowSlotStale(slot: any, size: number, effectiveCascades: number, staticLayers: number) {
    return effectiveCascades <= 0 || slot.size !== size || slot.numCascades !== effectiveCascades ||
      Boolean(slot.hasStatic) !== (staticLayers === 1);
  }

  function disposeShadowSlot(gl: any, slot: any) {
    if (!slot || slot.external) return; // The atlas helper owns its own texture.
    for (var i = 0; i < slot.cascades.length; i++) {
      gl.deleteFramebuffer(slot.cascades[i].framebuffer);
    }
    if (slot.staticCascade) gl.deleteFramebuffer(slot.staticCascade.framebuffer);
    gl.deleteTexture(slot.depthTexture);
  }

  // Inactive sampler arrays still need a distinct, complete texture target.
  // The renderer's texture cache owns and disposes this one-pixel placeholder.
  function scenePBRPlaceholderShadow(gl: any, textureCache: any) {
    var key = "\u0000gosx-shadow-placeholder-array";
    var record = textureCache.get(key);
    if (record) return record.texture;
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH_COMPONENT24, 1, 1, 1, 0,
      gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, new Uint32Array([0xffffffff]));
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    textureCache.set(key, { texture: texture, placeholder: true, loaded: true });
    return texture;
  }

  // Compute per-cascade light-space matrices and split-far view-space depths
  // for the given shadow slot. A one-map directional light keeps the legacy
  // full-scene orthographic fit; a one-map spot light receives the shared
  // perspective matrix selected by sceneShadowLightSpaceMatrix.
  function computeShadowSlotCascadeMatrices(light: any, slot: any, sceneBounds: any, viewMatrix: any, fovDeg: any, aspect: any, camNear: any, camFar: any) {
    var n = slot.numCascades;
    if (n <= 1) {
      var m = sceneShadowLightSpaceMatrix(light, sceneBounds);
      slot.cascades[0].lightMatrix = m;
      slot.cascades[0].splitNear = 0;
      slot.cascades[0].splitFar = camFar || 100; slot.cascades[0].biasScale = 1;
      return;
    }

    var lambda = sceneNumber(light.shadowCascadeLambda, 0.5), reach = sceneNumber(light.shadowDistance, 0);
    var splits = sceneShadowComputeCascadeSplits(camNear || 0.1, reach > 0 ? Math.min(reach, camFar || reach) : camFar || 100, n, lambda);

    // Light direction (normalized) — matches sceneShadowLightSpaceMatrix.
    var dx = sceneNumber(light.directionX, 0);
    var dy = sceneNumber(light.directionY, -1);
    var dz = sceneNumber(light.directionZ, 0);
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 0.0001) { dx = 0; dy = -1; dz = 0; len = 1; }
    dx /= len; dy /= len; dz /= len;

    // Scene radius for extending each cascade's far plane along the light
    // axis so casters outside the camera frustum still contribute.
    var ex = (sceneBounds.maxX - sceneBounds.minX) * 0.5;
    var ey = (sceneBounds.maxY - sceneBounds.minY) * 0.5;
    var ez = (sceneBounds.maxZ - sceneBounds.minZ) * 0.5;
    var sceneRadius = Math.sqrt(ex * ex + ey * ey + ez * ez);

    var prevSplit = camNear || 0.1, reference = sceneShadowLightSpaceMatrix(light, sceneBounds); // bias reference: the one-map fit
    for (var i = 0; i < n; i++) {
      var splitFar = splits[i];
      var corners = sceneShadowFrustumSubCorners(viewMatrix, fovDeg, aspect, prevSplit, splitFar);
      var matrix = sceneShadowFitLightSpaceOrtho([dx, dy, dz], corners, sceneRadius, slot.size);
      slot.cascades[i].lightMatrix = matrix; slot.cascades[i].biasScale = sceneShadowCascadeBiasScale(reference, matrix);
      slot.cascades[i].splitNear = prevSplit;
      slot.cascades[i].splitFar = splitFar;
      prevSplit = splitFar;
    }
  }

  // --- Cascaded Shadow Map helpers ---
  //
  // Pure (GL-independent) math for splitting the view frustum into cascades
  // and fitting each cascade's orthographic light-space box. Exposed via
  // __gosx_scene3d_resource_api for unit tests; renderer orchestration below
  // consumes the same helpers.

  // Compute cascade far distances (view-space positive z) using the Parallel
  // Split Shadow Maps practical scheme: lambda * log-distribution + (1 - lambda)
  // * uniform-distribution. Returns an array of length numCascades where the
  // last element equals far.
  //
  // lambda=0 → uniform splits (more coverage far away, less near-detail).
  // lambda=1 → logarithmic splits (more near-detail, less far coverage).
  // lambda=0.5 is the practical default that works well for most scenes.
  function sceneShadowComputeCascadeSplits(near: any, far: any, numCascades: any, lambda: any) {
    var n = Math.max(0.0001, near || 0.1);
    var f = Math.max(n + 0.0001, far || 100);
    var count = Math.max(1, Math.min(4, numCascades | 0));
    var lam = Math.max(0, Math.min(1, typeof lambda === "number" ? lambda : 0.5));
    var ratio = f / n;
    var splits = new Array(count);
    for (var i = 0; i < count; i++) {
      var p = (i + 1) / count;
      var logSplit = n * Math.pow(ratio, p);
      var uniSplit = n + (f - n) * p;
      splits[i] = lam * logSplit + (1 - lam) * uniSplit;
    }
    return splits;
  }

  // Compute the 8 corners of a sub-frustum (in world space) bounded by
  // splitNear and splitFar (positive view-space depths). The projection is a
  // standard perspective with fovY in degrees, aspect = width/height. The
  // view matrix is column-major (same convention as scenePBRViewMatrix).
  //
  // Returns a flat Float32Array of 24 floats (8 corners × 3 components).
  function sceneShadowFrustumSubCorners(viewMatrix: any, fovDeg: any, aspect: any, splitNear: any, splitFar: any) {
    var tanY = Math.tan(fovDeg * Math.PI / 360), tanX = tanY * (aspect || 1), invView = sceneInvertOrthonormalView(viewMatrix), corners = new Float32Array(24);
    for (var i = 0; i < 8; i++) {
      var d = i & 4 ? splitFar : splitNear, x = (i & 1 ? d : -d) * tanX, y = (i & 2 ? -d : d) * tanY, z = -d;
      for (var r = 0; r < 3; r++) corners[i * 3 + r] = invView[r] * x + invView[4 + r] * y + invView[8 + r] * z + invView[12 + r];
    }
    return corners;
  }

  // Invert an orthonormal view matrix (columns 0,1,2 are unit, orthogonal).
  // Handles the view matrices scenePBRViewMatrix produces.
  function sceneInvertOrthonormalView(view: any) {
    var out = new Float32Array(16);
    // R^T: transpose the 3x3 rotation block.
    out[0]  = view[0];  out[1]  = view[4];  out[2]  = view[8];   out[3]  = 0;
    out[4]  = view[1];  out[5]  = view[5];  out[6]  = view[9];   out[7]  = 0;
    out[8]  = view[2];  out[9]  = view[6];  out[10] = view[10];  out[11] = 0;
    // t' = -R^T * t
    var tx = view[12], ty = view[13], tz = view[14];
    out[12] = -(out[0]  * tx + out[4]  * ty + out[8]  * tz);
    out[13] = -(out[1]  * tx + out[5]  * ty + out[9]  * tz);
    out[14] = -(out[2]  * tx + out[6]  * ty + out[10] * tz);
    out[15] = 1;
    return out;
  }

  // Fit a tight orthographic light-space matrix that encloses the given
  // world-space corners (24 floats = 8 points × xyz). The light direction
  // must be normalized. Returns a column-major Float32Array(16) = proj * view
  // suitable for use as u_lightSpaceMatrix.
  //
  // sceneBoundsRadius extends the far plane so shadow casters outside the
  // frustum (but between the light and the frustum) still contribute.
  function sceneShadowFitLightSpaceOrtho(lightDir: any, worldCorners: any, sceneBoundsRadius: any, shadowMapSize: any) {
    var dx = lightDir[0], dy = lightDir[1], dz = lightDir[2];
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 0.0001) { dx = 0; dy = -1; dz = 0; len = 1; }
    dx /= len; dy /= len; dz /= len;

    // Centroid of the frustum corners — use as the light's lookAt target so
    // the bounding box stays centered.
    var cx = 0, cy = 0, cz = 0;
    for (var i = 0; i < 8; i++) {
      cx += worldCorners[i * 3];
      cy += worldCorners[i * 3 + 1];
      cz += worldCorners[i * 3 + 2];
    }
    cx /= 8; cy /= 8; cz /= 8;

    // Build a lookAt view from an "eye" offset back along -lightDir.
    // offset magnitude will be tightened by the ortho near plane; initial
    // guess is the distance to the farthest corner along the light axis.
    var fx = dx, fy = dy, fz = dz; // forward in view = lightDir

    var upX = 0, upY = 1, upZ = 0;
    if (Math.abs(fy) > 0.99) { upX = 0; upY = 0; upZ = 1; }

    // right = forward × up
    var rx = fy * upZ - fz * upY;
    var ry = fz * upX - fx * upZ;
    var rz = fx * upY - fy * upX;
    var rLen = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rLen < 0.0001) rLen = 1;
    rx /= rLen; ry /= rLen; rz /= rLen;
    // up = right × forward (re-orthonormalize)
    upX = ry * fz - rz * fy;
    upY = rz * fx - rx * fz;
    upZ = rx * fy - ry * fx;

    // Project each corner into light-space axes (right, up, forward) to find
    // min/max extents.
    var minR = Infinity, maxR = -Infinity;
    var minU = Infinity, maxU = -Infinity;
    var minF = Infinity, maxF = -Infinity;
    for (var j = 0; j < 8; j++) {
      var px = worldCorners[j * 3] - cx;
      var py = worldCorners[j * 3 + 1] - cy;
      var pz = worldCorners[j * 3 + 2] - cz;
      var pr = rx * px + ry * py + rz * pz;
      var pu = upX * px + upY * py + upZ * pz;
      var pf = fx * px + fy * py + fz * pz;
      if (pr < minR) minR = pr; if (pr > maxR) maxR = pr;
      if (pu < minU) minU = pu; if (pu > maxU) maxU = pu;
      if (pf < minF) minF = pf; if (pf > maxF) maxF = pf;
    }

    // Snap the orthographic bounds to the shadow-map texel grid. Without this,
    // tiny camera movements move the cascade projection by sub-texel amounts,
    // which produces visible CSM shimmer. Snap in world light-space rather
    // than local-to-centroid space so small camera translations cancel out in
    // the final proj*view matrix until they cross a texel boundary.
    var snapSize = Math.max(0, shadowMapSize | 0);
    if (snapSize > 0 && isFinite(minR) && isFinite(maxR) && isFinite(minU) && isFinite(maxU)) {
      var width = maxR - minR;
      var height = maxU - minU;
      if (width > 0.000001 && height > 0.000001) {
        var texelR = width / snapSize;
        var texelU = height / snapSize;
        var centerWorldR = rx * cx + ry * cy + rz * cz;
        var centerWorldU = upX * cx + upY * cy + upZ * cz;
        var centerR = (minR + maxR) * 0.5;
        var centerU = (minU + maxU) * 0.5;
        var snappedCenterR = Math.round((centerWorldR + centerR) / texelR) * texelR;
        var snappedCenterU = Math.round((centerWorldU + centerU) / texelU) * texelU;
        var halfR = width * 0.5 + texelR;
        var halfU = height * 0.5 + texelU;
        centerR = snappedCenterR - centerWorldR;
        centerU = snappedCenterU - centerWorldU;
        minR = centerR - halfR;
        maxR = centerR + halfR;
        minU = centerU - halfU;
        maxU = centerU + halfU;
      }
    }

    // Expand the far plane outward along the light direction so shadow
    // casters behind the frustum (relative to the light) still render into
    // the shadow map.
    var extend = Math.max(0.0, sceneBoundsRadius || 0.0);
    minF -= extend;

    // Eye = centroid shifted back along -forward by (maxF - minF) so that the
    // frustum box sits entirely in front of the eye along the light axis.
    // With the standard GL view convention (+forward becomes the *negative*
    // Z row in the view matrix), points inside the box have view_z in
    // [-(maxF-minF), 0], which matches what the ortho proj below expects.
    var eyeX = cx + fx * minF;
    var eyeY = cy + fy * minF;
    var eyeZ = cz + fz * minF;

    // View matrix rows: right, up, -forward. The negative-forward row is the
    // standard GL lookAt convention that makes view_z negative for points in
    // front of the eye — required for the ortho proj below to map them into
    // NDC [-1, 1] correctly.
    var tx = -(rx * eyeX + ry * eyeY + rz * eyeZ);
    var ty = -(upX * eyeX + upY * eyeY + upZ * eyeZ);
    var tz = -(-fx * eyeX + -fy * eyeY + -fz * eyeZ);

    var view = new Float32Array([
      rx,  upX, -fx, 0,
      ry,  upY, -fy, 0,
      rz,  upZ, -fz, 0,
      tx,  ty,   tz, 1,
    ]);

    // Ortho projection: right/left/top/bottom derived from min/max in light-
    // space right/up axes. Near/Far in standard GL convention: near is the
    // plane at view_z = -(0) = eye, far is view_z = -(maxF-minF).
    var l = minR, rr = maxR, b = minU, t = maxU;
    var near = 0.0;
    var far = (maxF - minF);
    if (far <= near) far = near + 1;

    var proj = new Float32Array([
      2 / (rr - l),            0,                       0,                            0,
      0,                       2 / (t - b),             0,                            0,
      0,                       0,                       -2 / (far - near),            0,
      -(rr + l) / (rr - l),   -(t + b) / (t - b),       -(far + near) / (far - near), 1,
    ]);

    return sceneMat4Multiply(proj, view);
  }

  // An instanced caster's instances move its shadow without touching a mesh object: its count and its matrices
  // (rewritten each frame by an instance stream) belong in the pass hash. Scenes with no instanced caster add 0.
  function sceneShadowInstancedHash(instanced: any, geometryGeneration?: any) {
    var h = 0;
    if (!instanced) return h;
    for (var im = 0; im < instanced.length; im++) {
      var ic = instanced[im];
      if (!ic || !ic.castShadow || (ic.shadowCulled !== undefined ? ic.shadowCulled : ic.viewCulled)) continue;
      var icount = sceneNumber(ic.instanceCount, sceneNumber(ic.count, 0));
      var itf = ic._cachedTransforms || ic.transforms;
      h += icount * 19.0 + im * 23.0 + (geometryGeneration ? geometryGeneration(ic) * 7919.0 * ((im % 7) + 1) : 0); // a custom mesh's silhouette also changes with its vertices or indices
      if (itf) for (var iq = 0, ilen = Math.min(itf.length, icount * 16); iq < ilen; iq++) h += (itf[iq] || 0) * ((iq % 61) + 1);
    }
    return h;
  }

  // Scene InstancedMesh casters (static or stream-driven) are not mesh objects: the renderer's callback draws them as
  // WebGPU does. It returns false while a caster could not draw yet (its depth program is still compiling): the pass
  // is then not remembered, so the next frame draws it instead of being skipped as unchanged.
  function sceneDrawInstancedShadowCasters(shadowResources: any, shadowState: any, bundle: any, lightMatrix: any) {
    if (shadowState.drawInstancedMeshCasters && shadowState.drawInstancedMeshCasters(bundle, lightMatrix) === false) shadowResources._lastPassHash = null;
  }

  // Computes a cheap change-detector hash for a shadow pass. When the
  // hash matches the last rendered pass for this light, the previously
  // drawn shadow map is still valid and the whole pass can be skipped.
  //
  // Inputs that move the hash:
  //   - lightMatrix (16 floats) — summed
  //   - For each shadow-casting mesh: vertexOffset + vertexCount +
  //     depthNear + depthFar. depthNear/Far is the transform-sensitive
  //     signal (recomputed by the cached sceneBoundsDepthMetrics), so
  //     moving a caster or camera invalidates the hash. vertexOffset/
  //     Count pick up topology changes (skinning, geometry swaps).
  //
  // Not hashed but acceptable:
  //   - Position values themselves (too expensive). We rely on depthNear/
  //     Far changing when vertices move, which is a reliable proxy for
  //     any transform but misses pure topology edits that keep the AABB
  //     constant (rare, and visually imperceptible because the shadow
  //     silhouette is unchanged).
  function sceneShadowPassHash(lightMatrix: any, meshObjects: any, options?: any) {
    var opts = options || {};
    // Hash quantized float values byte-by-byte with FNV-1a. Unlike the old
    // additive hash, this is sensitive to both values and caster ordering.
    var h = 0x811c9dc5;
    function mix(value: any) {
      var n = Number(value);
      if (!Number.isFinite(n)) n = 0;
      var word = Math.round(n * 10000) | 0;
      h = Math.imul(h ^ (word & 255), 0x01000193);
      h = Math.imul(h ^ ((word >>> 8) & 255), 0x01000193);
      h = Math.imul(h ^ ((word >>> 16) & 255), 0x01000193);
      h = Math.imul(h ^ ((word >>> 24) & 255), 0x01000193);
    }
    if (lightMatrix) {
      for (var i = 0; i < 16; i++) mix(lightMatrix[i]);
    }
    mix(opts.cascadeIndex); mix(opts.splitNear); mix(opts.splitFar); mix(opts.shadowSize);
    var casterCount = 0;
    for (var j = 0; j < meshObjects.length; j++) {
      var o = meshObjects[j];
      if (!o || !o.castShadow || (o.shadowCulled !== undefined ? o.shadowCulled : o.viewCulled)) continue;
      if (opts.skipStatic && sceneShadowIsStaticCaster(o)) continue;
      mix(o.vertexOffset); mix(o.vertexCount); mix(o.depthNear); mix(o.depthFar);
      if (o.retainedGeometry && o.modelMatrix) {
        // Retained casters draw from model-space vertices, so their
        // transform belongs in the pass hash: a spin that keeps the bounds and
        // depth metrics constant must still invalidate the shadow map.
        for (var k = 0; k < 16; k++) mix(o.modelMatrix[k]);
      }
      // A skinned caster's pose moves its shadow without moving its bounds.
      if (o.skin && o.skin.jointMatrices) mix(sceneShadowSkinHash(o.skin.jointMatrices));
      // A crowd batch record holds one matrix; its revision tracks every agent.
      if (o._crowdBatch === true) {
        mix(o.crowdRevision); mix(o.instanceCount);
        // The parent matrix moves every agent without changing the revision.
        if (o.crowdParentMatrix) for (var p = 0; p < 16; p++) mix((o.crowdParentMatrix[p] || 0) * (p + 3));
        if (o.crowdCut) for (var c = 0; c < 8; c++) mix((o.crowdCut[c] || 0) * (c + 5));
      }
      casterCount++;
    }
    mix(casterCount);
    mix(sceneShadowInstancedHash(opts.instancedMeshes, opts.geometryGeneration));
    return h >>> 0;
  }

  function sceneShadowSkinHash(m: any) {
    var h = 0;
    for (var i = 0; i < m.length; i++) h += (m[i] || 0) * ((i % 61) + 1);
    return h;
  }

  // Render a depth-only shadow pass into the shadow framebuffer.
  // shadowState holds a persistent GL buffer and scratch typed array
  // to avoid per-object per-light per-frame allocations.
  //
  // Skips the entire pass when the content hash matches the previous
  // frame — on a static scene with static lights this reclaims every
  // bit of the shadow pipeline (clear, N×bufferData, N×drawArrays)
  // and lets the existing depth texture be sampled as-is.
  // Identity model matrix for soup casters. This lives beside the shadow pass
  // because the pass is defined outside the PBR renderer closure that owns
  // identityModelMatrix; retained casters overwrite it per draw via the
  // caller-supplied bind hook.
  var SHADOW_IDENTITY_MODEL_MATRIX = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  function sceneShadowLayerKey(state: any, layer: any, matrix: any, objects: any[], instances: any) {
    // Every cascade uses the same scratch options. The hash mixes absent values as zero.
    const opts = state.hashOptions ||= {};
    opts.cascadeIndex = layer.cascadeIndex;
    opts.splitNear = layer.splitNear;
    opts.splitFar = layer.splitFar;
    opts.shadowSize = layer.size;
    opts.skipStatic = layer.skipStatic === true;
    opts.instancedMeshes = instances;
    opts.geometryGeneration = sceneShadowGeometryGeneration(state);
    const hash = sceneShadowPassHash(matrix, objects, opts);
    opts.instancedMeshes = null;
    return (hash ^ state.maskKey) >>> 0;
  }

  function renderSceneShadowPass(gl: any, shadowProgram: any, shadowResources: any, lightMatrix: any, bundle: any, shadowState: any, bindDirectCaster: any, drawInstancedCaster: any) {
    if (!scenePBRPassReady(gl, shadowProgram)) return;
    // A static map is camera-independent. The cascades skip its casters.
    const objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    const staticLayer = shadowResources.staticLayer === true, skipStatic = shadowResources.skipStatic === true;
    const passHash = staticLayer ? shadowResources.staticKey :
      sceneShadowLayerKey(shadowState, shadowResources, lightMatrix, objects, bundle.instancedMeshes);
    shadowState.pendingMask = false;
    const ground = staticLayer ? null : shadowState.authored?.ground(bundle.environment);
    if (shadowResources._ground !== ground?.key) { shadowResources._ground = ground?.key; shadowResources._lastPassHash = null; }
    if (shadowResources._lastPassHash === passHash) {
      return;
    }
    shadowResources._lastPassHash = staticLayer ? null : passHash;

    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowResources.framebuffer);
    gl.viewport(shadowResources.x || 0, shadowResources.y || 0, shadowResources.size, shadowResources.size);
    gl.depthMask(true); // Before the clear: it obeys the mask, and a frame that ends on a blended draw leaves writes off, so the map would keep every earlier caster.
    gl.clearDepth(1);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    gl.useProgram(shadowProgram.program);
    gl.uniformMatrix4fv(shadowProgram.uniforms.lightViewProjection, false, lightMatrix);
    // Soup casters bake world-space positions, so they project through identity;
    // retained casters overwrite this with their model matrix per draw.
    if (shadowProgram.uniforms.modelMatrix) {
      gl.uniformMatrix4fv(shadowProgram.uniforms.modelMatrix, false, SHADOW_IDENTITY_MODEL_MATRIX);
    }

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);

    // The depth-only pass records the back wall of outward CCW meshes.
    // The cutout shader below also handles single, two-sided sheets.
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT);

    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (staticLayer) { if (!sceneShadowIsStaticCaster(obj)) continue; }
      else {
        if (!obj || (obj.shadowCulled !== undefined ? obj.shadowCulled : obj.viewCulled)) continue;
        if (!obj.castShadow) continue;
        if (skipStatic && sceneShadowIsStaticCaster(obj)) continue;
      }
      // An authored shape may move every frame, so its map is never reused.
      if (shadowState.authored?.object(obj, bundle, lightMatrix)) { shadowState.pendingMask = true; gl.useProgram(shadowProgram.program); continue; }
      if (shadowState.maskKey && sceneDrawShadowCutout(gl, shadowState, obj, bundle, lightMatrix, shadowProgram, bindDirectCaster)) continue;
      if (objectIsSkinned(obj) && drawSceneSkinnedShadowCaster(gl, shadowState, obj, lightMatrix, shadowProgram)) continue;
      if (typeof drawInstancedCaster === "function" && drawInstancedCaster(obj, lightMatrix)) continue;

      if (obj.directVertices || (obj._worldBakedUpload && obj._worldBakedUpload.resident === true)) {
        // Both local retained meshes and baked snapshots reuse position buffers.
        // Local meshes preserve authored indices; baked snapshots already have
        // expanded triangles. The PBR renderer owns these shared buffers.
        if (typeof bindDirectCaster !== "function") continue;
        var casterDraw = bindDirectCaster(obj, shadowProgram);
        if (!casterDraw || !(casterDraw.count > 0)) continue;
        // Baked snapshots already contain world transforms and corrected winding.
        gl.frontFace(obj.directVertices && sceneAffineDeterminant(obj.modelMatrix, 0) < 0 ? gl.CW : gl.CCW);
        if (casterDraw.indexed) {
          gl.drawElements(gl.TRIANGLES, casterDraw.count, gl.UNSIGNED_INT, 0);
        } else {
          gl.drawArrays(gl.TRIANGLES, 0, casterDraw.count);
        }
        gl.frontFace(gl.CCW);
        continue;
      }

      if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0) continue;

      var offset = obj.vertexOffset;
      var count = obj.vertexCount;

      // Upload positions, reusing scratch typed array.
      var length = count * 3;
      var start = offset * 3;
      if (!shadowState.scratch || shadowState.scratch.length < length) {
        shadowState.scratch = new Float32Array(length);
      }
      var positions = shadowState.scratch;
      for (var vi = 0; vi < length; vi++) {
        positions[vi] = bundle.worldMeshPositions[start + vi] || 0;
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, shadowState.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, positions.subarray(0, length), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(shadowProgram.attributes.position);
      gl.vertexAttribPointer(shadowProgram.attributes.position, 3, gl.FLOAT, false, 0, 0);

      if (shadowProgram.uniforms.modelMatrix) {
        gl.uniformMatrix4fv(shadowProgram.uniforms.modelMatrix, false, SHADOW_IDENTITY_MODEL_MATRIX);
      }
      gl.drawArrays(gl.TRIANGLES, 0, count);
    }

    if (!staticLayer) sceneDrawInstancedShadowCasters(shadowResources, shadowState, bundle, lightMatrix);
    ground?.draw(lightMatrix);

    // Restore cull state.
    gl.cullFace(gl.BACK);
    gl.disable(gl.CULL_FACE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (staticLayer) shadowResources._lastPassHash = passHash;
    if (shadowState.pendingMask) shadowResources._lastPassHash = null;
  }

  // Skinned casters draw their animated pose: the depth program applies the colour pass's joint palette to the
  // caster's own streams, bound through the renderer's direct-mesh helpers that shadowState carries. False keeps the
  // ordinary caster path.
  function drawSceneSkinnedShadowCaster(gl: any, shadowState: any, obj: any, lightMatrix: any, shadowProgram: any) {
    if (shadowState.skinnedProgram === undefined) shadowState.skinnedProgram = createSceneSkinnedShadowProgram(gl) || null;
    var sp = shadowState.skinnedProgram, count = Math.max(0, Math.floor(sceneNumber(obj.vertexCount, 0)));
    if (!sp || !scenePBRPassReady(gl, sp) || count <= 0 || typeof shadowState.attribute !== "function") return false;
    gl.useProgram(sp.program);
    gl.uniformMatrix4fv(sp.uniforms.lightViewProjection, false, lightMatrix);
    gl.uniformMatrix4fv(sp.uniforms.modelMatrix, false, obj.modelMatrix || SHADOW_IDENTITY_MODEL_MATRIX);
    sceneUploadSkinJoints(gl, sp.uniforms, obj.skin);
    var streams: any[] = [["position", "positions", 3], ["joints", "joints", 4], ["weights", "weights", 4]];
    var bound = streams.every(function(stream: any) {
      return shadowState.attribute(obj, stream[1], sp.attributes[stream[0]], stream[2], shadowState.data(obj.vertices, stream[1], count, stream[2]));
    });
    if (bound) {
      var indexCount = shadowState.indices(obj);
      gl.frontFace(sceneWebGLObjectReflected(obj, true) ? gl.CW : gl.CCW);
      if (indexCount > 0) gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
      else gl.drawArrays(gl.TRIANGLES, 0, count);
      gl.frontFace(gl.CCW);
    }
    if (sp.attributes.joints >= 0) gl.disableVertexAttribArray(sp.attributes.joints);
    if (sp.attributes.weights >= 0) gl.disableVertexAttribArray(sp.attributes.weights);
    gl.useProgram(shadowProgram.program);
    return bound;
  }

  // The depth program of skinned casters: the shadow vertex shader with the joint palette.
  function sceneSkinnedShadowVertexSource() {
    var skin = "(a_weights.x * gosxJointMatrix(int(a_joints.x)) + a_weights.y * gosxJointMatrix(int(a_joints.y)) + a_weights.z * gosxJointMatrix(int(a_joints.z)) + a_weights.w * gosxJointMatrix(int(a_joints.w)))";
    return SCENE_SHADOW_VERTEX_SOURCE.replace("void main() {", "in vec4 a_joints;\nin vec4 a_weights;\n" + SCENE_GLSL_JOINT_PALETTE + "\nvoid main() {")
      .replace("(u_modelMatrix * vec4", "(u_modelMatrix * " + skin + " * vec4");
  }
  function createSceneSkinnedShadowProgram(gl: any) {
    const source = sceneSkinnedShadowVertexSource();
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Skinned shadow shader", function(program: any, vertexShader: any, fragmentShader: any) {
      var uniforms = scenePBRProgramLocations(gl, program, "lightViewProjection modelMatrix jointTexture jointTexCount");
      uniforms.jointMatrices = gl.getUniformLocation(program, "u_jointMatrices[0]");
      return { program, vertexShader, fragmentShader, attributes: scenePBRProgramLocations(gl, program, "position joints weights", true), uniforms };
    });
  }

  // Compile the shadow depth shader program.
  function createSceneShadowProgram(gl: any, instanced?: any, crowd?: any) {
    let source = instanced ? SCENE_SHADOW_VERTEX_SOURCE
      .replace("uniform mat4 u_modelMatrix;", "in mat4 a_instanceMatrix;")
      .replace("u_modelMatrix *", "a_instanceMatrix *") : SCENE_SHADOW_VERTEX_SOURCE;
    if (crowd) source = source.replace("void main() {", SCENE_CROWD_SKIN_GLSL + "\nvoid main() {\nmat4 crowdModel=u_crowdParent*a_instanceMatrix*gosxCrowdSkin();if(gosxCrowdCulled(crowdModel)){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}")
      .replace("a_instanceMatrix *", "crowdModel *");
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Shadow shader", (program: any, vertexShader: any, fragmentShader: any) => ({
      program, vertexShader, fragmentShader,
      attributes: scenePBRProgramLocations(gl, program, "position" + (instanced ? " instanceMatrix" : "") + (crowd ? " joints weights pose" : ""), true),
      uniforms: scenePBRProgramLocations(gl, program, "lightViewProjection modelMatrix" + (crowd ? " crowdAtlas crowdParent crowdCut" : "")),
    }));
  }

  // Compile the GPU-motion crowd shadow depth shader: color-pass parity, so
  // a moving/animated crowd's shadow tracks the SAME interpolated
  // motion+animation state the color pass draws, not a stale CPU pose. A
  // dedicated function rather than a third createSceneShadowProgram mode:
  // the attribute/uniform set has no overlap with that function's existing
  // instanced/crowd branches (no a_instanceMatrix, no a_pose), so sharing it
  // would add branches without sharing any code.
//
  function createSceneShadowMotionProgram(gl: any) {
    var source = [
      "#version 300 es",
      "precision highp float;",
      "precision highp int;",
      "in vec3 a_position;",
      SCENE_CROWD_MOTION_ATTRIBUTES_GLSL,
      "uniform mat4 u_lightViewProjection;",
      SCENE_CROWD_SKIN_MOTION_GLSL,
      "void main() {",
      "    mat4 crowdModel = u_crowdParent * gosxMotionModel() * gosxCrowdSkinFromPose(gosxCrowdMotionPoseRows());",
      "    if(gosxCrowdCulled(crowdModel)){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}",
      "    gl_Position = u_lightViewProjection * (crowdModel * vec4(a_position, 1.0));",
      "}",
    ].join("\n");
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Crowd motion shadow shader", function(program: any, vertexShader: any, fragmentShader: any) {

      return {
        program: program,
        vertexShader: vertexShader,
        fragmentShader: fragmentShader,
        attributes: scenePBRAttributeLocations(gl, program, "position joints weights motionPrevPos motionPrevRot motionPrevScale tPrev motionNextPos motionNextRot motionNextScale tNext animState"),
        uniforms: scenePBRUniformLocations(gl, program, "crowdAtlas crowdClipTable now motionExtrapolationSeconds crowdParent crowdCut lightViewProjection"),
      };
    });
  }
