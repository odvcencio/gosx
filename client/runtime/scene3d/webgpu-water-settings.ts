  // Settings of a WebGPU water system, read from its scene entry: resolutions, events and shader sources.
  // sceneStartWebGPUWater fills these in when a renderer first asks for water.
  let SCENE_WATER_COMPUTE_SOURCE: string, SCENE_WATER_RENDER_VERTEX_SOURCE: string,
    SCENE_WATER_RENDER_FRAGMENT_SOURCE: string, SCENE_WATER_RENDER_BELOW_FRAGMENT_SOURCE: string,
    SCENE_WATER_POOL_VERTEX_SOURCE: string, SCENE_WATER_POOL_FRAGMENT_SOURCE: string,
    SCENE_WATER_CAUSTICS_VERTEX_SOURCE: string, SCENE_WATER_CAUSTICS_FRAGMENT_SOURCE: string,
    SCENE_WATER_OBJECT_TEXTURE_VERTEX_SOURCE: string, SCENE_WATER_OBJECT_TEXTURE_FRAGMENT_SOURCE: string,
    SCENE_WATER_OBJECT_SHADOW_FRAGMENT_SOURCE: string, SCENE_WATER_OBJECT_MESH_SHADOW_VERTEX_SOURCE: string,
    SCENE_WATER_OBJECT_MESH_SHADOW_FRAGMENT_SOURCE: string;
  let sceneWaterObjectMeshFragmentSource: (mode: number) => string;
  let wakeHost: any;

  function uploadWaterReflectionFrameUniforms(uniformState: any, gpuRes: any, device: any, camera: any, width: any, height: any, toneMap: any) {
    if (camera && camera.mode === "ortho2d") {
      return uploadFrameUniforms(uniformState, gpuRes, device, camera, width, height, toneMap);
    }
    var cam = sceneRenderCamera(camera);
    var aspect = Math.max(0.0001, width / Math.max(1, height));
    var position = sceneWaterCameraWorldPosition(cam);
    var direction = sceneWaterCameraWorldDirection(cam);
    var target = {
      x: position.x + direction.x,
      y: position.y + direction.y,
      z: position.z + direction.z,
    };
    var eye = sceneWaterMirrorWaterPoint(position);
    var reflectedTarget = sceneWaterMirrorWaterPoint(target);
    var reflectedUp = sceneWaterReflectionCameraUp(camera);
    sceneWaterLookAtViewMatrix(eye, reflectedTarget, reflectedUp, uniformState.scratchViewMatrix);
    if (typeof scenePBRProjectionMatrixForCamera === "function") {
      scenePBRProjectionMatrixForCamera(cam, aspect, uniformState.scratchProjMatrix);
    } else {
      scenePBRProjectionMatrix(cam.fov, aspect, cam.near, cam.far, uniformState.scratchProjMatrix);
    }

    uniformState.scratchProjMatrix[2]  = 0.5 * (uniformState.scratchProjMatrix[2]  + uniformState.scratchProjMatrix[3]);
    uniformState.scratchProjMatrix[6]  = 0.5 * (uniformState.scratchProjMatrix[6]  + uniformState.scratchProjMatrix[7]);
    uniformState.scratchProjMatrix[10] = 0.5 * (uniformState.scratchProjMatrix[10] + uniformState.scratchProjMatrix[11]);
    uniformState.scratchProjMatrix[14] = 0.5 * (uniformState.scratchProjMatrix[14] + uniformState.scratchProjMatrix[15]);
    sceneMat4MultiplyInto(uniformState.scratchSelenaViewProjection, uniformState.scratchProjMatrix, uniformState.scratchViewMatrix);

    var f = uniformState._frameUniformF;
    var u = uniformState._frameUniformU;
    f.set(uniformState.scratchViewMatrix, 0);
    f.set(uniformState.scratchProjMatrix, 16);
    f[32] = eye.x;
    f[33] = eye.y;
    f[34] = eye.z;
    f[36] = width;
    f[37] = height;
    u[38] = toneMap ? 1 : 0;
    u[39] = 0;
    device.queue.writeBuffer(gpuRes.frameUniformBuffer, 0, f);
    return {
      kind: cam.kind,
      x: eye.x,
      y: eye.y,
      z: eye.z,
      fov: cam.fov,
      near: cam.near,
      far: cam.far,
    };
  }
  function getWaterObjectMeshPipeline(pipeState: any, device: any, texturePassMode: any, blendMode: any, depthWrite: any) {
    var normalizedMode = texturePassMode === 2 ? 2 : 1;
    var normalizedBlend = blendMode === "alpha" || blendMode === "additive" ? blendMode : "alpha";
    var normalizedDepthWrite = depthWrite !== false;
    var key = wgpuPipelineKey("water-object-mesh-" + normalizedMode, normalizedBlend, normalizedDepthWrite, WATER_OBJECT_TEXTURE_FORMAT, "depth24plus", 1);
    if (pipeState.waterObjectMeshPipelineCache[key]) return pipeState.waterObjectMeshPipelineCache[key];
    var fragmentModule = normalizedMode === 2 ? pipeState.waterObjectMeshClippedFragmentModule : pipeState.waterObjectMeshRefractionFragmentModule;
    if (!fragmentModule) return null;
    var pipeline = wgpuCreatePBRPipeline(device, pipeState.pbrPipelineLayout, pipeState.pbrVertexModule, fragmentModule, normalizedBlend, normalizedDepthWrite, WATER_OBJECT_TEXTURE_FORMAT, 1);
    pipeState.waterObjectMeshPipelineCache[key] = pipeline;
    return pipeline;
  }

  var WATER_MAX_DISPLACEMENT_SPHERES = 32;
  var WATER_EVENT_UNIFORM_BYTES = 256;
  var WATER_EVENT_SPHERE_BYTES = WATER_MAX_DISPLACEMENT_SPHERES * 16;
  var WATER_EVENT_UNIFORM_SLOTS = 64;
  var WATER_CAUSTICS_TEXTURE_FORMAT = "rgba8unorm";
  var WATER_CAUSTICS_TEXTURE_SIZE = 1024;
  var WATER_OBJECT_TEXTURE_FORMAT = "rgba8unorm";
  var WATER_OBJECT_TEXTURE_SIZE = 256;
  var WATER_OBJECT_TEXTURE_MAX_SIZE = 2048;
  var WATER_OBJECT_TEXTURE_TARGET_COUNT = 3;
  var WATER_OBJECT_SHADOW_TEXTURE_SIZE = 256;
  // M5 at-rest gating (water-parity-campaign). waterRestEnergy is a CHEAP
  // (CPU-only, no GPU readback) proxy for the simulation's kinetic energy:
  // it starts at 1.0 on any disturbance and is multiplied by the SAME
  // `damping` coefficient the simulation kernel itself applies to velocity
  // every substep it actually runs (see WGSL_COMMON... "info.y = (info.y +
  // ...) * params.damping" and sceneWaterUniformData's damping field), so it
  // tracks the real physical decay rate rather than an arbitrary timer.
  // WATER_REST_ENERGY_EPSILON is the threshold below which the residual
  // ripple is visually and physically negligible (with the demo's default
  // damping=0.995 this is ~1300 substeps, ~11s of undisturbed real time --
  // deliberately calm, not twitchy, since resting is a background
  // GPU-cost win, not a latency-sensitive UI state). If an author's
  // `damping` is tuned close to 1.0 (near-lossless), energy decays too
  // slowly to ever cross this threshold and the system correctly never
  // rests (a genuinely undamped simulation should not visually freeze).
  // WATER_REST_MIN_QUIET_MS is a defense-in-depth floor alongside the
  // energy check: even if a future damping/authoring change made the
  // energy estimate decay unexpectedly fast, a system cannot rest sooner
  // than this many real milliseconds after its last disturbance.
  var WATER_REST_ENERGY_EPSILON = 0.001;
  var WATER_REST_MIN_QUIET_MS = 1200;
  // M6 per-frame churn audit -- see waterUniformSnapshotChanged's comment
  // below (near sceneWaterUniformData). Word indices [0, this) in
  // waterUniformScratch are resolution/cellCount/seedDrops/frameIndex/
  // deltaTime/timeSeconds and are excluded from the "did anything
  // meaningful change" comparison.
  var WATER_UNIFORM_VOLATILE_WORDS = 6;
  function sceneWaterResolution(value: any) {
    var raw = Math.floor(sceneNumber(value, 256));
    if (!Number.isFinite(raw) || raw <= 0) raw = 256;
    // A sampled render-state texture is refreshed with copyBufferToTexture.
    // rgba32float rows are 16 bytes/texel and WebGPU requires bytesPerRow to
    // be 256-byte aligned, so GPU water grids use 16-texel increments.
    return Math.max(16, Math.min(512, Math.ceil(raw / 16) * 16));
  }

  function sceneWaterSurfaceResolution(entry: any, simulationResolution: any) {
    var raw = Math.floor(sceneNumber(entry && entry.surfaceResolution, simulationResolution));
    if (!Number.isFinite(raw) || raw < 2) raw = simulationResolution;
    return Math.max(2, Math.min(512, raw));
  }

  function sceneWaterCausticsResolution(entry: any) {
    var raw = Math.floor(sceneNumber(entry && entry.causticsResolution, WATER_CAUSTICS_TEXTURE_SIZE));
    if (!Number.isFinite(raw) || raw <= 0) raw = WATER_CAUSTICS_TEXTURE_SIZE;
    return Math.max(64, Math.min(2048, raw));
  }

  function sceneWaterObjectTextureResolution(entry: any) {
    var raw = Math.floor(sceneNumber(entry && entry.objectTextureResolution, WATER_OBJECT_TEXTURE_SIZE));
    if (!Number.isFinite(raw) || raw <= 0) raw = WATER_OBJECT_TEXTURE_SIZE;
    return Math.max(64, Math.min(2048, raw));
  }

  function sceneWaterObjectTextureResolutionMode(entry: any) {
    var mode = typeof (entry && entry.objectTextureResolutionMode) === "string"
      ? entry.objectTextureResolutionMode.trim().toLowerCase()
      : "";
    if (mode === "auto" || mode === "upstream") return "viewport";
    if (mode === "viewport") return "viewport";
    return "fixed";
  }

  function sceneWaterObjectTexturePixelBudget(entry: any) {
    var raw = Math.floor(sceneNumber(entry && entry.objectTexturePixelBudget, 0));
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.max(WATER_OBJECT_TEXTURE_TARGET_COUNT, raw);
  }

  function sceneWaterObjectTextureClampToPixelBudget(size: any, pixelBudget: any) {
    var width = Math.max(1, Math.floor(sceneNumber(size && size.width, WATER_OBJECT_TEXTURE_SIZE)));
    var height = Math.max(1, Math.floor(sceneNumber(size && size.height, WATER_OBJECT_TEXTURE_SIZE)));
    var budget = Math.max(0, Math.floor(sceneNumber(pixelBudget, 0)));
    var totalPixels = width * height * WATER_OBJECT_TEXTURE_TARGET_COUNT;
    if (budget > 0 && totalPixels > budget) {
      var scale = Math.sqrt(budget / totalPixels);
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
    }
    return {
      mode: size && size.mode || "fixed",
      width: width,
      height: height,
      resolution: Math.max(width, height),
      pixelBudget: budget,
    };
  }

  function sceneWaterObjectTextureTargetSize(entry: any, width: any, height: any) {
    var mode = sceneWaterObjectTextureResolutionMode(entry);
    var pixelBudget = sceneWaterObjectTexturePixelBudget(entry);
    if (mode === "viewport") {
      var targetWidth = Math.max(1, Math.floor(sceneNumber(width, WATER_OBJECT_TEXTURE_SIZE)));
      var targetHeight = Math.max(1, Math.floor(sceneNumber(height, WATER_OBJECT_TEXTURE_SIZE)));
      var maxSide = Math.max(targetWidth, targetHeight, 1);
      var scale = Math.min(1, WATER_OBJECT_TEXTURE_MAX_SIZE / maxSide);
      targetWidth = Math.max(1, Math.floor(targetWidth * scale));
      targetHeight = Math.max(1, Math.floor(targetHeight * scale));
      return sceneWaterObjectTextureClampToPixelBudget({
        mode: mode,
        width: targetWidth,
        height: targetHeight,
        resolution: Math.max(targetWidth, targetHeight),
      }, pixelBudget);
    }
    var fixed = sceneWaterObjectTextureResolution(entry);
    return sceneWaterObjectTextureClampToPixelBudget({ mode: mode, width: fixed, height: fixed, resolution: fixed }, pixelBudget);
  }

  function sceneWaterObjectShadowResolution(entry: any) {
    var raw = Math.floor(sceneNumber(entry && entry.objectShadowResolution, WATER_OBJECT_SHADOW_TEXTURE_SIZE));
    if (!Number.isFinite(raw) || raw <= 0) raw = WATER_OBJECT_SHADOW_TEXTURE_SIZE;
    return Math.max(64, Math.min(2048, raw));
  }

  function sceneWaterVector3(value: any, fallback: any) {
    var fb = fallback || { x: 0, y: 1, z: 0 };
    if (Array.isArray(value)) {
      return {
        x: sceneNumber(value[0], fb.x),
        y: sceneNumber(value[1], fb.y),
        z: sceneNumber(value[2], fb.z),
      };
    }
    if (value && typeof value === "object") {
      return {
        x: sceneNumber(value.x, fb.x),
        y: sceneNumber(value.y, fb.y),
        z: sceneNumber(value.z, fb.z),
      };
    }
    return { x: fb.x, y: fb.y, z: fb.z };
  }

  function sceneWaterLightVector(entry: any, fallback: any) {
    var fb = fallback || { x: 0.3, y: 0.9, z: 0.45 };
    if (entry && typeof entry === "object") {
      if (entry.lightDirection != null) {
        return sceneWaterVector3(entry.lightDirection, fb);
      }
      if (
        Object.prototype.hasOwnProperty.call(entry, "lightDirectionX") ||
        Object.prototype.hasOwnProperty.call(entry, "lightDirectionY") ||
        Object.prototype.hasOwnProperty.call(entry, "lightDirectionZ")
      ) {
        return {
          x: sceneNumber(entry.lightDirectionX, fb.x),
          y: sceneNumber(entry.lightDirectionY, fb.y),
          z: sceneNumber(entry.lightDirectionZ, fb.z),
        };
      }
    }
    return sceneWaterVector3(null, fb);
  }

  function sceneWaterObjectKind(entry: any) {
    var raw = "";
    if (entry && typeof entry.objectKind === "string" && entry.objectKind) {
      raw = entry.objectKind;
    } else if (entry && typeof entry.activeObject === "string" && entry.activeObject) {
      raw = entry.activeObject;
    }
    var value = String(raw || "").trim().toLowerCase();
    if (!value || value === "none" || value === "no_object") return 0;
    if (value.indexOf("sphere") >= 0 || value.indexOf("ball") >= 0) return 1;
    if (value.indexOf("cube") >= 0 || value.indexOf("box") >= 0) return 2;
    if (value.indexOf("compound") >= 0 || value.indexOf("mesh") >= 0 || value.indexOf("torus") >= 0 || value.indexOf("duck") >= 0) return 3;
    return 0;
  }

  function sceneWaterObjectSubtype(entry: any, kind: any) {
    if (!entry || kind !== 3) return 0;
    var raw = [
      entry.objectSubtype,
      entry.activeObject,
      entry.label,
      entry.id,
      entry.src,
      entry.objectKind,
    ].filter(Boolean).join(" ").toLowerCase();
    if (raw.indexOf("torus") >= 0 || raw.indexOf("knot") >= 0) return 1;
    if (raw.indexOf("duck") >= 0 || raw.indexOf("mesh") >= 0 || raw.indexOf("gltf") >= 0 || raw.indexOf("glb") >= 0) return 2;
    return 0;
  }

  function sceneWaterDisplacementSphereSignature(spheres: any) {
    if (!Array.isArray(spheres) || spheres.length === 0) return "";
    return spheres.slice(0, WATER_MAX_DISPLACEMENT_SPHERES).map(function(sphere) {
      if (Array.isArray(sphere)) {
        return [
          sceneNumber(sphere[0], 0).toFixed(5),
          sceneNumber(sphere[1], 0).toFixed(5),
          sceneNumber(sphere[2], 0).toFixed(5),
          sceneNumber(sphere[3], 0).toFixed(5),
        ].join(",");
      }
      var offset = sphere && sphere.offset && typeof sphere.offset === "object" ? sphere.offset : {};
      return [
        sceneNumber(sphere && Object.prototype.hasOwnProperty.call(sphere, "offsetX") ? sphere.offsetX : offset.x, 0).toFixed(5),
        sceneNumber(sphere && Object.prototype.hasOwnProperty.call(sphere, "offsetY") ? sphere.offsetY : offset.y, 0).toFixed(5),
        sceneNumber(sphere && Object.prototype.hasOwnProperty.call(sphere, "offsetZ") ? sphere.offsetZ : offset.z, 0).toFixed(5),
        sceneNumber(sphere && sphere.radius, 0).toFixed(5),
      ].join(",");
    }).join(";");
  }

  function sceneWaterObjectMotionSignature(entry: any, kind: any) {
    if (!entry || !kind) return "";
    return [
      kind,
      sceneNumber(entry.objectX, 0).toFixed(5),
      sceneNumber(entry.objectY, 0).toFixed(5),
      sceneNumber(entry.objectZ, 0).toFixed(5),
      sceneBool(entry.objectPreviousSet, false) ? "1" : "0",
      sceneNumber(entry.objectPreviousX, 0).toFixed(5),
      sceneNumber(entry.objectPreviousY, 0).toFixed(5),
      sceneNumber(entry.objectPreviousZ, 0).toFixed(5),
      sceneNumber(entry.poolWidth, 1).toFixed(5),
      sceneNumber(entry.poolLength, 1).toFixed(5),
      sceneNumber(entry.objectRadius, 0).toFixed(5),
      sceneNumber(entry.objectHalfSizeX, 0).toFixed(5),
      sceneNumber(entry.objectHalfSizeY, 0).toFixed(5),
      sceneNumber(entry.objectHalfSizeZ, 0).toFixed(5),
      sceneNumber(entry.objectDriftX, 0).toFixed(5),
      sceneNumber(entry.objectDriftY, 0).toFixed(5),
      sceneNumber(entry.objectDriftZ, 0).toFixed(5),
      sceneNumber(entry.objectBobAmplitude, 0).toFixed(5),
      sceneNumber(entry.objectBobSpeed, 0).toFixed(5),
      sceneNumber(entry.objectDisplacementScale, 1).toFixed(5),
      sceneWaterObjectSubtype(entry, kind),
      sceneWaterDisplacementSphereSignature(entry.objectDisplacementSpheres),
    ].join("|");
  }

  function sceneWaterObjectExplicitPreviousSignature(entry: any, kind: any) {
    if (!entry || !kind || !sceneBool(entry.objectPreviousSet, false)) return "";
    return [
      kind,
      sceneNumber(entry.objectPreviousX, 0).toFixed(5),
      sceneNumber(entry.objectPreviousY, 0).toFixed(5),
      sceneNumber(entry.objectPreviousZ, 0).toFixed(5),
      sceneNumber(entry.objectX, 0).toFixed(5),
      sceneNumber(entry.objectY, 0).toFixed(5),
      sceneNumber(entry.objectZ, 0).toFixed(5),
    ].join("|");
  }

  function sceneWaterObjectCenter(entry: any, timeSeconds: any) {
    var time = sceneNumber(timeSeconds, 0);
    var bobSpeed = sceneNumber(entry && entry.objectBobSpeed, 0);
    var bob = Math.sin(time * (bobSpeed > 0 ? bobSpeed : 1)) * sceneNumber(entry && entry.objectBobAmplitude, 0);
    return {
      x: sceneNumber(entry && entry.objectX, 0) + Math.sin(time * 0.73) * sceneNumber(entry && entry.objectDriftX, 0),
      y: sceneNumber(entry && entry.objectY, 0) + bob + Math.sin(time * 0.41) * sceneNumber(entry && entry.objectDriftY, 0),
      z: sceneNumber(entry && entry.objectZ, 0) + Math.cos(time * 0.67) * sceneNumber(entry && entry.objectDriftZ, 0),
    };
  }

  function sceneWaterNormalizeObjectCenter(center: any, poolWidth: any, poolLength: any) {
    var halfWidth = Math.max(0.0001, poolWidth);
    var halfLength = Math.max(0.0001, poolLength);
    return {
      x: sceneNumber(center && center.x, 0) / halfWidth,
      y: sceneNumber(center && center.y, 0),
      z: sceneNumber(center && center.z, 0) / halfLength,
    };
  }

  function sceneWaterDisplacementSpheres(entry: any, poolWidth: any, poolLength: any) {
    var source = entry && Array.isArray(entry.objectDisplacementSpheres) ? entry.objectDisplacementSpheres : [];
    if (source.length === 0) return [];
    var halfWidth = Math.max(0.0001, poolWidth);
    var halfLength = Math.max(0.0001, poolLength);
    var out = [];
    for (var i = 0; i < source.length && out.length < WATER_MAX_DISPLACEMENT_SPHERES; i++) {
      var raw = source[i];
      var offset = raw && raw.offset && typeof raw.offset === "object" ? raw.offset : {};
      var x = 0;
      var y = 0;
      var z = 0;
      var radius = 0;
      if (Array.isArray(raw)) {
        x = sceneNumber(raw[0], 0);
        y = sceneNumber(raw[1], 0);
        z = sceneNumber(raw[2], 0);
        radius = sceneNumber(raw[3], 0);
      } else {
        x = sceneNumber(raw && Object.prototype.hasOwnProperty.call(raw, "offsetX") ? raw.offsetX : offset.x, 0);
        y = sceneNumber(raw && Object.prototype.hasOwnProperty.call(raw, "offsetY") ? raw.offsetY : offset.y, 0);
        z = sceneNumber(raw && Object.prototype.hasOwnProperty.call(raw, "offsetZ") ? raw.offsetZ : offset.z, 0);
        radius = sceneNumber(raw && raw.radius, 0);
      }
      if (radius <= 0) continue;
      out.push({
        x: x / halfWidth,
        y: y,
        z: z / halfLength,
        radius: Math.max(0.0001, radius) / halfLength,
      });
    }
    return out;
  }

  function sceneWaterObjectDisplacementEvents(entry: any) {
    var source = entry && Array.isArray(entry.objectDisplacementEvents) ? entry.objectDisplacementEvents : [];
    return source.filter(function(event: any) { return event && typeof event === "object"; });
  }

  function sceneWaterObjectDisplacementEventID(event: any) {
    return Math.max(0, Math.floor(sceneNumber(event && event.id, 0)));
  }

  function sceneWaterObjectDisplacementEventEntry(entry: any, event: any) {
    var next = Object.assign({}, entry || {}, event || {});
    next.objectPreviousSet = true;
    return next;
  }

  function sceneWaterDropEvents(entry: any) {
    var source = entry && Array.isArray(entry.dropEvents) ? entry.dropEvents : [];
    return source.filter(function(event: any) { return event && typeof event === "object"; });
  }

  function sceneWaterDropEventID(event: any) {
    return Math.max(0, Math.floor(sceneNumber(event && event.id, 0)));
  }

  // sceneWaterDropEventEntry: unlike sceneWaterObjectDisplacementEventEntry,
  // a queued drop's field names ({id,x,z,radius,strength}) don't line up
  // 1:1 with the entry's drop fields (dropX/dropZ/dropEventRadius/
  // dropEventStrength), so this maps them explicitly instead of a blind
  // Object.assign merge.
  function sceneWaterDropEventEntry(entry: any, event: any) {
    var next = Object.assign({}, entry || {});
    next.dropX = Math.max(-1, Math.min(1, sceneNumber(event && event.x, sceneNumber(entry && entry.dropX, 0))));
    next.dropZ = Math.max(-1, Math.min(1, sceneNumber(event && event.z, sceneNumber(entry && entry.dropZ, 0))));
    next.dropEventRadius = Math.max(0.0001, sceneNumber(event && event.radius, sceneNumber(entry && entry.dropEventRadius, sceneNumber(entry && entry.dropRadius, 0.03))));
    next.dropEventStrength = sceneNumber(event && event.strength, sceneNumber(entry && entry.dropEventStrength, sceneNumber(entry && entry.dropStrength, 0.01)));
    return next;
  }

  // sceneWaterSystemSignature decides whether a WaterSystem's GPU resources
  // need to be rebuilt (resolution/texture-size/seed/drop params changed).
  // It no longer folds in any hand-written per-entry WGSL text -- Selena is
  // the sole primary shader source (see the *SelenaWGSL data slots /
  // getWaterPoolSelenaDraw & co. below) ahead of the builtin
  // SCENE_WATER_*_SOURCE fallback, neither of which is entry-authored.
  function sceneWaterSystemSignature(entry: any, width: any, height: any) {
    var resolution = sceneWaterResolution(entry && entry.resolution);
    var authoredSurfaceResolution = sceneWaterSurfaceResolution(entry, resolution);
    return [
      resolution,
      authoredSurfaceResolution,
      Math.max(0, Math.floor(sceneNumber(entry && entry.seedDrops, 7))),
      sceneNumber(entry && entry.dropRadius, 0.03).toFixed(5),
      sceneNumber(entry && entry.dropStrength, 0.01).toFixed(5),
    ].join("|");
  }

  function sceneWaterShaderSourcesFromEntries(entries: any) {
    var sourceMap: Record<string, any> = {};
    var source = Array.isArray(entries) ? entries : [];
    var fields = [
      "seedWGSL", "dropWGSL", "displacementWGSL", "simulationWGSL", "normalWGSL", "causticsWGSL",
      "poolVertexWGSL", "poolFragmentWGSL", "surfaceVertexWGSL", "surfaceFragmentWGSL", "surfaceBelowFragmentWGSL",
      "objectShadowWGSL", "objectMeshShadowVertexWGSL", "objectMeshShadowFragmentWGSL",
    ];
    for (var i = 0; i < source.length; i += 1) {
      var entry = source[i];
      if (!entry || typeof entry !== "object") continue;
      var id = typeof entry.id === "string" && entry.id ? entry.id : ("scene-water-" + i);
      var record = sourceMap[id] || { id: id };
      var changed = false;
      for (var f = 0; f < fields.length; f += 1) {
        var name = fields[f];
        if (typeof entry[name] === "string" && entry[name].trim()) {
          record[name] = entry[name];
          changed = true;
        }
      }
      if (changed) sourceMap[id] = record;
    }
    return sourceMap;
  }

  function sceneHydrateWaterEntriesFromSources(entries: any, sources: any) {
    if (!Array.isArray(entries) || !sources || typeof sources !== "object") return entries;
    var keys = Object.keys(sources);
    if (!keys.length) return entries;
    var fields = [
      "seedWGSL", "dropWGSL", "displacementWGSL", "simulationWGSL", "normalWGSL", "causticsWGSL",
      "poolVertexWGSL", "poolFragmentWGSL", "surfaceVertexWGSL", "surfaceFragmentWGSL", "surfaceBelowFragmentWGSL",
      "objectShadowWGSL", "objectMeshShadowVertexWGSL", "objectMeshShadowFragmentWGSL",
    ];
    return entries.map(function(entry, index) {
      if (!entry || typeof entry !== "object") return entry;
      var id = typeof entry.id === "string" && entry.id ? entry.id : ("scene-water-" + index);
      var source = sources[id] || (keys.length === 1 ? sources[keys[0]] : null);
      if (!source || typeof source !== "object") return entry;
      var hydrated = null;
      for (var f = 0; f < fields.length; f += 1) {
        var name = fields[f];
        if (typeof entry[name] === "string" && entry[name].trim()) continue;
        if (typeof source[name] !== "string" || !source[name].trim()) continue;
        if (!hydrated) hydrated = Object.assign({}, entry);
        hydrated[name] = source[name];
      }
      return hydrated || entry;
    });
  }

  // sceneWaterSurfaceSourceBytes is a generic length-summer over whichever
  // legacy hand-written WGSL fields (if any) happen to be present on a
  // bundle/manifest water-source record; retained only for
  // sceneWaterManifestShaderSourceStats' diagnostic byte counters above.
  function sceneWaterSurfaceSourceBytes(record: any) {
    if (!record || typeof record !== "object") return 0;
    var total = 0;
    [
      "surfaceVertexWGSL",
      "surfaceFragmentWGSL",
      "surfaceBelowFragmentWGSL",
    ].forEach(function(name) {
      if (typeof record[name] === "string" && record[name].trim()) {
        total += record[name].trim().length;
      }
    });
    return total;
  }

  function wgpuSceneWaterPoolShapeRounded(entry: any) {
    if (!entry || typeof entry.poolShape !== "string") return false;
    var value = entry.poolShape.trim().toLowerCase();
    return value === "rounded box" || value === "rounded" || value === "roundbox";
  }

  function sceneWaterOpticsFlags(entry: any, objectState: any) {
    return {
      caustics: sceneBool(entry && entry.caustics, true),
      reflection: sceneBool(entry && entry.reflection, true),
      refraction: sceneBool(entry && entry.refraction, true),
      object: !!(objectState && objectState.kind > 0 && objectState.displacementScale > 0),
    };
  }

  // sharedPass (optional): when provided, the dispatch is recorded into an
  // ALREADY-OPEN GPUComputePassEncoder instead of opening/closing its own --
  // used to fuse the per-tick simulation substeps and the trailing normal
  // reconstruction into one compute pass (see the water-sim/normal fusion
  // block below). WebGPU auto-synchronizes storage-buffer read-after-write
  // hazards between successive dispatchWorkgroups() calls in program order,
  // whether they're in the same pass or different passes, so batching
  // dispatches into a shared pass changes nothing about visibility -- only
  // the number of beginComputePass/end() calls encoded.
  function dispatchWaterPass(encoder: any, system: any, pipeline: any, sharedPass?: any, bindGroupOverride?: any) {
    if (!system || !pipeline) return 0;
    var pass = sharedPass || (encoder && encoder.beginComputePass({ label: "gosx-water-pass" }));
    if (!pass) return 0;
    pass.setPipeline(wgpuRequirePipeline(pipeline));
    pass.setBindGroup(0, bindGroupOverride || system.computeBindGroups[system.activeIndex]);
    pass.dispatchWorkgroups(Math.ceil(system.cellCount / 64));
    if (!sharedPass) pass.end();
    system.activeIndex = system.activeIndex === 0 ? 1 : 0;
    return 1;
  }
