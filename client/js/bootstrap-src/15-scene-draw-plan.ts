  // Scene draw plan — construction of per-pass draw plans for the WebGL renderer.

  function buildSceneWorldDrawPlan(bundle, scratch) {
    // Ortho-2D board bundles (ADR 0004; camera.mode "ortho2d") reuse the
    // NATIVE renderer vocabulary: `objects` are mesh records (rect quads
    // sliced into worldPositions, aliased to meshObjects by the 16a board
    // adapter) and carry no scene-core world-line data — worldColors is
    // absent, so slicing their quads as line-lists would index it and throw
    // (or, with bounds not view-culled at zoom < 1, emit garbage line
    // geometry). There is no world-line plan to build for them.
    // TODO(M1 slice 2): line/label/sprite primitive parity revisits this
    // gate when board lines get a real draw path.
    if (bundle && bundle.camera && bundle.camera.mode === "ortho2d") {
      return null;
    }
    const objects = Array.isArray(bundle.objects) ? bundle.objects : [];
    const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
    if (!objects.length || !materials.length) {
      return null;
    }
    const drawScratch = resetSceneWorldDrawScratch(scratch || createSceneWorldDrawScratch());
    for (let index = 0; index < objects.length; index += 1) {
      collectSceneWorldDrawObject(drawScratch, bundle, materials, objects[index], index);
    }
    return finalizeSceneWorldDrawPlan(bundle, drawScratch);
  }

  function collectSceneWorldDrawObject(drawScratch, bundle, materials, object, order) {
    if (!sceneWorldObjectRenderable(object, bundle && bundle.camera)) {
      return;
    }
    const material = materials[object.materialIndex] || null;
    if (!sceneWorldObjectUsesLinePass(object, material)) {
      return;
    }
    const renderPass = sceneWorldObjectRenderPass(object, material);
    if (renderPass === "additive" || renderPass === "alpha") {
      collectSceneWorldTranslucentObject(drawScratch, bundle, object, material, renderPass, order);
      return;
    }
    collectSceneWorldOpaqueObject(drawScratch, bundle, object, material);
  }

  function sceneWorldObjectRenderable(object, camera) {
    return Boolean(
      object &&
      Number.isFinite(object.vertexOffset) &&
      Number.isFinite(object.vertexCount) &&
      object.vertexCount > 0 &&
      !sceneWorldObjectCulled(object, camera)
    );
  }

  function sceneWorldObjectUsesLinePass(object, material) {
    return !(object && object.kind === "plane" && material && typeof material.texture === "string" && material.texture.trim() !== "" && !sceneBool(material.wireframe, true));
  }

  function collectSceneWorldOpaqueObject(drawScratch, bundle, object, material) {
    const target = object.static ? drawScratch.staticOpaque : drawScratch.dynamicOpaque;
    if (object.static) {
      drawScratch.staticOpaqueObjects.push(object);
      drawScratch.staticOpaqueMaterialProfiles.push(material);
    }
    appendSceneWorldObjectSlice(target, bundle.worldPositions, bundle.worldColors, object, material);
  }

  function collectSceneWorldTranslucentObject(drawScratch, bundle, object, material, renderPass, order) {
    const targetEntries = renderPass === "additive" ? drawScratch.additiveEntries : drawScratch.alphaEntries;
    targetEntries.push(createSceneWorldPassEntry(object, material, bundle.worldPositions, bundle.camera, order));
  }

  function finalizeSceneWorldDrawPlan(bundle, drawScratch) {
    const typedStaticOpaque = createSceneWorldOpaqueBuffers(drawScratch.staticOpaque);
    const typedDynamicOpaque = createSceneWorldOpaqueBuffers(drawScratch.dynamicOpaque);
    const typedAlphaPlan = createSceneWorldPassPlan(bundle.worldPositions, bundle.worldColors, drawScratch.alphaEntries, drawScratch.alphaPlan);
    const typedAdditivePlan = createSceneWorldPassPlan(bundle.worldPositions, bundle.worldColors, drawScratch.additiveEntries, drawScratch.additivePlan);
    const plan = drawScratch.plan;
    plan.staticOpaqueKey = sceneStaticDrawKey(bundle, drawScratch.staticOpaqueObjects, drawScratch.staticOpaqueMaterialProfiles, bundle.camera);
    plan.staticOpaquePositions = typedStaticOpaque.positions;
    plan.staticOpaqueColors = typedStaticOpaque.colors;
    plan.staticOpaqueMaterials = typedStaticOpaque.materials;
    plan.staticOpaqueVertexCount = typedStaticOpaque.vertexCount;
    plan.dynamicOpaquePositions = typedDynamicOpaque.positions;
    plan.dynamicOpaqueColors = typedDynamicOpaque.colors;
    plan.dynamicOpaqueMaterials = typedDynamicOpaque.materials;
    plan.dynamicOpaqueVertexCount = typedDynamicOpaque.vertexCount;
    plan.alphaPositions = typedAlphaPlan.typedPositions;
    plan.alphaColors = typedAlphaPlan.typedColors;
    plan.alphaMaterials = typedAlphaPlan.typedMaterials;
    plan.alphaVertexCount = typedAlphaPlan.vertexCount;
    plan.additivePositions = typedAdditivePlan.typedPositions;
    plan.additiveColors = typedAdditivePlan.typedColors;
    plan.additiveMaterials = typedAdditivePlan.typedMaterials;
    plan.additiveVertexCount = typedAdditivePlan.vertexCount;
    plan.hasAlphaPass = typedAlphaPlan.vertexCount > 0;
    plan.hasAdditivePass = typedAdditivePlan.vertexCount > 0;
    return plan;
  }

  function createSceneWorldOpaqueBuffers(target) {
    const positions = target.positions.subarray(0, target.positionLength);
    const colors = target.colors.subarray(0, target.colorLength);
    const materials = target.materials.subarray(0, target.materialLength);
    return { positions, colors, materials, vertexCount: positions.length / 3 };
  }

  function createSceneWorldPassEntry(object, material, sourcePositions, camera, order) {
    return {
      object,
      material,
      order,
      depth: sceneWorldObjectDepth(sourcePositions, object, camera),
    };
  }

  function createSceneWorldPassPlan(sourcePositions, sourceColors, entries, scratch) {
    const passScratch = resetSceneWorldPassScratch(scratch || createSceneWorldPassScratch());
    if (!entries.length) {
      passScratch.typedPositions = passScratch.positions.subarray(0, 0);
      passScratch.typedColors = passScratch.colors.subarray(0, 0);
      passScratch.typedMaterials = passScratch.materials.subarray(0, 0);
      passScratch.vertexCount = 0;
      return passScratch;
    }
    const positions = passScratch.positions;
    const colors = passScratch.colors;
    const materials = passScratch.materials;
    entries.sort(compareSceneWorldPassEntries);
    for (const entry of entries) {
      appendSceneWorldObjectSlice(passScratch, sourcePositions, sourceColors, entry.object, entry.material);
    }
    passScratch.typedPositions = passScratch.positions.subarray(0, passScratch.positionLength);
    passScratch.typedColors = passScratch.colors.subarray(0, passScratch.colorLength);
    passScratch.typedMaterials = passScratch.materials.subarray(0, passScratch.materialLength);
    passScratch.vertexCount = passScratch.positionLength / 3;
    return passScratch;
  }

  function compareSceneWorldPassEntries(a, b) {
    if (a.depth !== b.depth) {
      return b.depth - a.depth;
    }
    return a.order - b.order;
  }

  // Camera scratch owned by sceneWorldObjectDepth so the per-vertex depth
  // loop can normalize the camera once and inline the inverse-rotate math
  // without allocating a fresh object per vertex.
  const _sceneWorldObjectDepthCameraScratch = {
    x: 0, y: 0, z: 0,
    rotationX: 0, rotationY: 0, rotationZ: 0,
    fov: 0, near: 0, far: 0,
  };

  function sceneWorldObjectDepth(sourcePositions, object, camera) {
    if (object && object.bounds) {
      return sceneBoundsDepthMetrics(object.bounds, camera).center;
    }
    if (object && Number.isFinite(object.depthCenter)) {
      return sceneNumber(object.depthCenter, sceneWorldPointDepth(0, camera));
    }
    const cache = object && object._gosxLocalCenterCache;
    const geometryRevision = object && object.geometryRevision;
    const hasLocalPositions = Boolean(object && object.positions);
    const positionsRef = hasLocalPositions ? object.positions : sourcePositions;
    const sourceLength = positionsRef && positionsRef.length || 0;
    const vertexOffset = hasLocalPositions ? 0 : Math.max(0, Math.floor(sceneNumber(object && object.vertexOffset, 0)));
    const vertexCount = Math.max(0, Math.floor(sceneNumber(object && object.vertexCount, 0)));
    if (!vertexCount) {
      return sceneWorldPointDepth(0, camera);
    }

    let center = cache && cache.positions === positionsRef && cache.length === sourceLength &&
      cache.geometryRevision === geometryRevision && cache.vertexOffset === vertexOffset && cache.vertexCount === vertexCount
      ? cache.center
      : null;
    if (!center) {
      const start = vertexOffset * 3;
      const end = Math.min(sourceLength, start + vertexCount * 3);
      let x = 0;
      let y = 0;
      let z = 0;
      let count = 0;
      for (let i = start; i < end; i += 3) {
        x += sceneNumber(positionsRef[i], 0);
        y += sceneNumber(positionsRef[i + 1], 0);
        z += sceneNumber(positionsRef[i + 2], 0);
        count += 1;
      }
      center = count ? { x: x / count, y: y / count, z: z / count } : { x: 0, y: 0, z: 0 };
      if (object) {
        object._gosxLocalCenter = center;
        object._gosxLocalCenterCache = { positions: positionsRef, length: sourceLength, geometryRevision, vertexOffset, vertexCount, center };
      }
    }

    // Depth is affine in position, so the depth of the vertex average is the
    // same as the average depth. Cache that average instead of rescanning each
    // vertex on every planner rebuild.
    const cam = sceneRenderCamera(camera, _sceneWorldObjectDepthCameraScratch);
    const sinX = Math.sin(-cam.rotationX);
    const cosX = Math.cos(-cam.rotationX);
    const sinY = Math.sin(-cam.rotationY);
    const cosY = Math.cos(-cam.rotationY);
    const sinZ = Math.sin(-cam.rotationZ);
    const cosZ = Math.cos(-cam.rotationZ);
    let lx = center.x - cam.x;
    let ly = center.y - cam.y;
    let lz = center.z - cam.z;
    const nX = lx * cosZ - ly * sinZ;
    const nY = lx * sinZ + ly * cosZ;
    lx = nX;
    ly = nY;
    const rotatedZ = -lx * sinY + lz * cosY;
    return -(ly * sinX + rotatedZ * cosX);
  }

  function sceneWorldObjectCulled(object, camera) {
    if (object && object.bounds) {
      return sceneBoundsViewCulled(object.bounds, camera);
    }
    return Boolean(object && object.viewCulled);
  }

  function appendSceneWorldObjectSlice(target, sourcePositions, sourceColors, object, material) {
    const vertexOffset = Math.max(0, Math.floor(sceneNumber(object.vertexOffset, 0)));
    const vertexCount = Math.max(0, Math.floor(sceneNumber(object.vertexCount, 0)));
    const opacity = sceneMaterialOpacity(material);
    const materialData = sceneMaterialShaderData(material);
    const positionCount = vertexCount * 3;
    const colorCount = vertexCount * 4;
    const materialCount = vertexCount * 3;
    sceneEnsureSceneFloatCapacity(target, "positions", target.positionLength + positionCount);
    sceneEnsureSceneFloatCapacity(target, "colors", target.colorLength + colorCount);
    sceneEnsureSceneFloatCapacity(target, "materials", target.materialLength + materialCount);
    let positionWrite = target.positionLength;
    for (let i = vertexOffset * 3, end = i + positionCount; i < end; i += 1) {
      target.positions[positionWrite++] = sceneNumber(sourcePositions[i], 0);
    }
    let colorWrite = target.colorLength;
    let materialWrite = target.materialLength;
    for (let i = vertexOffset * 4, end = i + colorCount; i < end; i += 4) {
      target.colors[colorWrite++] = sceneNumber(sourceColors[i], 0);
      target.colors[colorWrite++] = sceneNumber(sourceColors[i + 1], 0);
      target.colors[colorWrite++] = sceneNumber(sourceColors[i + 2], 0);
      target.colors[colorWrite++] = sceneNumber(sourceColors[i + 3], 1) * opacity;
      target.materials[materialWrite++] = materialData[0];
      target.materials[materialWrite++] = materialData[1];
      target.materials[materialWrite++] = materialData[2];
    }
    target.positionLength += positionCount;
    target.colorLength += colorCount;
    target.materialLength += materialCount;
  }

  function sceneEnsureSceneFloatCapacity(target, key, required) {
    const current = target[key];
    if (current.length >= required) return;
    let capacity = Math.max(16, current.length || 0);
    while (capacity < required) capacity *= 2;
    const next = new Float32Array(capacity);
    next.set(current);
    target[key] = next;
  }

  function createSceneWorldDrawScratch() {
    return {
      staticOpaque: createSceneWorldArrayScratch(),
      dynamicOpaque: createSceneWorldArrayScratch(),
      staticOpaqueObjects: [],
      staticOpaqueMaterialProfiles: [],
      alphaEntries: [],
      additiveEntries: [],
      typedStaticOpaquePositions: new Float32Array(0),
      typedStaticOpaqueColors: new Float32Array(0),
      typedStaticOpaqueMaterials: new Float32Array(0),
      typedDynamicOpaquePositions: new Float32Array(0),
      typedDynamicOpaqueColors: new Float32Array(0),
      typedDynamicOpaqueMaterials: new Float32Array(0),
      alphaPlan: createSceneWorldPassScratch(),
      additivePlan: createSceneWorldPassScratch(),
      plan: {},
    };
  }

  function resetSceneWorldDrawScratch(scratch) {
    scratch.staticOpaque.positionLength = 0;
    scratch.staticOpaque.colorLength = 0;
    scratch.staticOpaque.materialLength = 0;
    scratch.dynamicOpaque.positionLength = 0;
    scratch.dynamicOpaque.colorLength = 0;
    scratch.dynamicOpaque.materialLength = 0;
    scratch.staticOpaqueObjects.length = 0;
    scratch.staticOpaqueMaterialProfiles.length = 0;
    scratch.alphaEntries.length = 0;
    scratch.additiveEntries.length = 0;
    resetSceneWorldPassScratch(scratch.alphaPlan);
    resetSceneWorldPassScratch(scratch.additivePlan);
    return scratch;
  }

  function createSceneWorldArrayScratch() {
    return { positions: new Float32Array(0), colors: new Float32Array(0), materials: new Float32Array(0), positionLength: 0, colorLength: 0, materialLength: 0 };
  }

  function createSceneWorldPassScratch() {
    return Object.assign(createSceneWorldArrayScratch(), {
      typedPositions: new Float32Array(0),
      typedColors: new Float32Array(0),
      typedMaterials: new Float32Array(0),
      vertexCount: 0,
    });
  }

  function resetSceneWorldPassScratch(scratch) {
    scratch.positionLength = 0;
    scratch.colorLength = 0;
    scratch.materialLength = 0;
    scratch.vertexCount = 0;
    return scratch;
  }

  function sceneWorldPointDepth(pointOrZ, camera) {
    if (pointOrZ && typeof pointOrZ === "object") {
      return -sceneCameraLocalPoint(pointOrZ, camera).z;
    }
    return -sceneCameraLocalPoint({ x: 0, y: 0, z: sceneNumber(pointOrZ, 0) }, camera).z;
  }

  function sceneWorldObjectRenderPass(object, material) {
    // A derived object pass is a cached computed default; freshly evaluated
    // material routing (e.g. after real CSS substitution) must win. Raw
    // (unmarked) and explicit (marker === false) object passes keep
    // precedence.
    const renderPass = object && object._renderPassDerived === true
      ? ""
      : String(object && object.renderPass || "").toLowerCase();
    if (renderPass === "opaque" || renderPass === "alpha" || renderPass === "additive") {
      return renderPass;
    }
    return sceneMaterialRenderPass(material);
  }

  function sceneStaticDrawKey(bundle, objects, materials, camera) {
    let hash = 2166136261 >>> 0;
    hash = sceneHashCamera(hash, camera);
    for (const object of objects) {
      const material = object && object.materialIndex >= 0 && object.materialIndex < materials.length ? materials[object.materialIndex] : null;
      if (!sceneWorldObjectUsesLinePass(object, material)) {
        continue;
      }
      hash = sceneHashStaticObject(hash, object);
      const start = Math.max(0, Math.floor(sceneNumber(object && object.vertexOffset, 0))) * 4;
      const end = start + Math.max(0, Math.floor(sceneNumber(object && object.vertexCount, 0))) * 4;
      const colors = bundle && bundle.worldColors;
      for (let index = start; index < end; index += 1) {
        hash = sceneHashNumber(hash, sceneNumber(colors && colors[index], 0));
      }
    }
    for (const material of materials) {
      hash = sceneHashMaterialProfile(hash, material);
    }
    return String(hash) + ":" + objects.length + ":" + materials.length;
  }

  function sceneHashCamera(hash, camera) {
    hash = sceneHashString(hash, camera && camera.kind || "perspective");
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.x, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.y, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.z, 6));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.rotationX, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.rotationY, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.rotationZ, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.fov, 75));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.left, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.right, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.top, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.bottom, 0));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.zoom, 1));
    hash = sceneHashNumber(hash, sceneNumber(camera && camera.near, 0.05));
    return sceneHashNumber(hash, sceneNumber(camera && camera.far, 128));
  }

  const sceneStaticObjectStringFields = ["id", "kind"];
  const sceneStaticObjectNumberFields = [
    ["materialIndex", 0],
    ["vertexOffset", 0],
    ["vertexCount", 0],
    ["depthNear", 0],
    ["depthFar", 0],
    ["depthCenter", 0],
  ];
  const sceneStaticObjectFlagFields = ["static", "viewCulled"];
  const sceneBoundsNumberFields = [
    ["minX", 0],
    ["minY", 0],
    ["minZ", 0],
    ["maxX", 0],
    ["maxY", 0],
    ["maxZ", 0],
  ];
  const sceneMaterialStringFields = ["kind", "color", "texture", "blendMode", "renderPass"];
  const sceneMaterialNumberFields = [
    ["opacity", 1],
    ["emissive", 0],
  ];
  const sceneMaterialFlagFields = ["wireframe"];

  function sceneHashStaticObject(hash, object) {
    hash = sceneHashFieldStrings(hash, object, sceneStaticObjectStringFields);
    hash = sceneHashFieldNumbers(hash, object, sceneStaticObjectNumberFields);
    hash = sceneHashFieldFlags(hash, object, sceneStaticObjectFlagFields);
    return sceneHashBounds(hash, object && object.bounds);
  }

  function sceneHashBounds(hash, bounds) {
    return sceneHashFieldNumbers(hash, bounds, sceneBoundsNumberFields);
  }

  function sceneHashMaterialProfile(hash, material) {
    const key = material && material.key;
    if (key) {
      return sceneHashString(hash, key);
    }
    hash = sceneHashFieldStrings(hash, material, sceneMaterialStringFields);
    hash = sceneHashFieldNumbers(hash, material, sceneMaterialNumberFields);
    return sceneHashFieldFlags(hash, material, sceneMaterialFlagFields);
  }

  function sceneHashFieldStrings(hash, source, fields) {
    for (const field of fields) {
      hash = sceneHashString(hash, source && source[field] || "");
    }
    return hash;
  }

  function sceneHashFieldNumbers(hash, source, fields) {
    for (const field of fields) {
      hash = sceneHashNumber(hash, sceneNumber(source && source[field[0]], field[1]));
    }
    return hash;
  }

  function sceneHashFieldFlags(hash, source, fields) {
    for (const field of fields) {
      hash = sceneHashNumber(hash, source && source[field] ? 1 : 0);
    }
    return hash;
  }

  function sceneHashNumber(hash, value) {
    const scaled = Math.round(sceneNumber(value, 0) * 1000);
    hash ^= scaled;
    return Math.imul(hash, 16777619) >>> 0;
  }

  function sceneHashString(hash, value) {
    return sceneContentHashString(hash, value);
  }
