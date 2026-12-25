  // The object in the water: its meshes, its texture targets and the mirrored camera.
  function sceneWaterActiveObjectID(entry: any) {
    var raw = "";
    if (entry && typeof entry.objectID === "string" && entry.objectID) raw = entry.objectID;
    else if (entry && typeof entry.objectId === "string" && entry.objectId) raw = entry.objectId;
    if (raw) return raw;
    var active = String(entry && entry.activeObject || entry && entry.objectKind || "").trim().toLowerCase();
    if (active.indexOf("sphere") >= 0) return "float-sphere";
    if (active.indexOf("cube") >= 0 || active.indexOf("box") >= 0) return "float-cube";
    if (active.indexOf("torus") >= 0) return "float-torus";
    if (active.indexOf("duck") >= 0 || active.indexOf("mesh") >= 0) return "float-duck";
    return "";
  }

  function sceneWaterMeshObjectID(obj: any) {
    if (!obj || typeof obj !== "object") return "";
    return String(
      obj.id ||
      obj.nodeId ||
      obj.sourceId ||
      obj.ownerId ||
      obj.modelId ||
      obj.name ||
      ""
    );
  }

  function sceneWaterObjectMeshMatches(obj: any, targetID: any) {
    if (!targetID) return false;
    var id = sceneWaterMeshObjectID(obj);
    if (!id) return false;
    if (id === targetID) return true;
    return id.indexOf(targetID + ":") === 0 || id.indexOf(targetID + "/") === 0 || id.indexOf(targetID + "#") === 0;
  }

  function sceneWaterObjectMeshKindMatches(obj: any, entry: any) {
    if (!obj || !obj.castShadow) return false;
    var kind = String(obj.kind || "").trim().toLowerCase();
    var active = String(entry && entry.activeObject || entry && entry.objectKind || "").trim().toLowerCase();
    var waterKind = sceneWaterObjectKind(entry);
    if (waterKind === 1) return kind.indexOf("sphere") >= 0;
    if (waterKind === 2) return kind.indexOf("box") >= 0 || kind.indexOf("cube") >= 0;
    if (active.indexOf("torus") >= 0) return kind.indexOf("torus") >= 0;
    if (active.indexOf("duck") >= 0 || active.indexOf("mesh") >= 0) {
      var id = sceneWaterMeshObjectID(obj).toLowerCase();
      return id.indexOf("duck") >= 0 || kind.indexOf("model") >= 0 || kind.indexOf("mesh") >= 0;
    }
    return false;
  }

  function sceneWaterObjectMeshCandidateProfile(bundle: any, entry: any, materials: any) {
    var targetID = sceneWaterActiveObjectID(entry);
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var materialList = Array.isArray(materials) ? materials : (Array.isArray(bundle && bundle.materials) ? bundle.materials : []);
    var parts = [];
    for (var i = 0; i < objects.length && parts.length < 8; i++) {
      var obj = objects[i] || {};
      var materialIndex = Math.max(0, Math.floor(sceneNumber(obj.materialIndex, 0)));
      var material = materialList[materialIndex] || {};
      var materialName = String(material.name || material.id || obj.material || material.kind || material.materialKind || "?");
      var materialBackend = sceneWebGPUIsSelenaMaterial(material) ? "selena" : String(material.shaderBackend || material.kind || material.materialKind || "pbr");
      parts.push([
        sceneWaterMeshObjectID(obj) || "?",
        String(obj.kind || "?"),
        obj.castShadow ? "shadow" : "no-shadow",
        obj.viewCulled ? "culled" : "visible",
        "mat=" + materialName,
        "backend=" + materialBackend,
        String(Math.max(0, Math.floor(sceneNumber(obj.vertexCount, 0)))),
      ].join(":"));
    }
    return (targetID || "?") + "|" + parts.join(",");
  }

  function sceneWaterObjectMeshList(bundle: any, entry: any) {
    var targetID = sceneWaterActiveObjectID(entry);
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var selected = [];
    if (targetID) {
      for (var i = 0; i < objects.length; i++) {
        var obj = objects[i];
        if (!obj) continue;
        if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0) continue;
        if (sceneWaterObjectMeshMatches(obj, targetID)) selected.push(obj);
      }
    }
    if (selected.length > 0) return selected;
    for (var j = 0; j < objects.length; j++) {
      var fallback = objects[j];
      if (!fallback) continue;
      if (!Number.isFinite(fallback.vertexOffset) || !Number.isFinite(fallback.vertexCount) || fallback.vertexCount <= 0) continue;
      if (sceneWaterObjectMeshKindMatches(fallback, entry)) selected.push(fallback);
    }
    return selected;
  }

  // includeCamera (M4 audit): the two callers below deliberately disagree.
  // The object-shadow pass (renderWaterObjectShadowPass /
  // renderWaterObjectMeshShadowPass) calls this with includeCamera=false --
  // the shadow it caches is a LIGHT-space projection (light direction +
  // object transform + pool extents only, see
  // sceneWaterObjectMeshShadowUniformData below: light/poolWidth/poolLength,
  // no eye/view/projection field at all), so it is camera-independent by
  // construction and re-rendering a 1024x1024-class RTT every frame while
  // only the camera orbits would be pure waste. The object-texture
  // (reflection/refraction) pass at its OTHER call site legitimately passes
  // includeCamera=true: those RTTs render the mesh's reflection FROM the
  // camera's own eye position (getWaterObjectTextureRenderContext feeds
  // cameraPos/viewProjection), so they must re-render whenever the camera
  // moves. Do not "simplify" this to one shared value -- see
  // TestWaterObjectShadowSignatureExcludesCamera (program_test.go) for the
  // regression lock.
  function sceneWaterObjectRenderSignature(system: any, entry: any, bundle: any, objectList: any, includeCamera: any) {
    var center = (system && system.waterObjectCenter) || {};
    var half = (system && system.waterObjectHalfSize) || {};
    var light = (system && system.waterLightDir) || {};
    var parts = [
      sceneWaterActiveObjectID(entry), sceneWaterObjectKind(entry),
      sceneNumber(center.x, 0), sceneNumber(center.y, 0), sceneNumber(center.z, 0),
      sceneNumber(half.x, 0), sceneNumber(half.y, 0), sceneNumber(half.z, 0),
      sceneNumber(system && system.waterObjectRadius, 0),
      sceneNumber(light.x, 0), sceneNumber(light.y, 0), sceneNumber(light.z, 0),
    ];
    if (includeCamera) {
      var camera = (bundle && bundle.camera) || {};
      parts.push(camera.mode || "", sceneNumber(camera.x, 0), sceneNumber(camera.y, 0), sceneNumber(camera.z, 0),
        sceneNumber(camera.targetX, 0), sceneNumber(camera.targetY, 0), sceneNumber(camera.targetZ, 0),
        sceneNumber(camera.fov, 0), sceneNumber(camera.near, 0), sceneNumber(camera.far, 0));
    }
    for (var i = 0; i < objectList.length; i++) {
      var obj = objectList[i] || {};
      parts.push(sceneWaterMeshObjectID(obj), sceneNumber(obj.vertexOffset, 0), sceneNumber(obj.vertexCount, 0));
    }
    return parts.join("|");
  }

  function sceneWaterObjectTextureSelenaUniforms(system: any, texturePassMode: any) {
    var mode = texturePassMode === 0 ? 0 : texturePassMode === 2 ? 2 : 1;
    var entry = system && system.entry || {};
    var resolution = Math.max(1, sceneNumber(system && system.waterResolution, system && system.resolution ? system.resolution : sceneWaterResolution(entry && entry.resolution)));
    var poolWidth = Math.max(0.01, sceneNumber(system && system.waterPoolWidth, sceneNumber(entry && entry.poolWidth, 1.0)));
    var poolHeight = Math.max(0.01, sceneNumber(system && system.waterPoolHeight, sceneNumber(entry && entry.poolHeight, 1.0)));
    var poolLength = Math.max(0.01, sceneNumber(system && system.waterPoolLength, sceneNumber(entry && entry.poolLength, 1.0)));
    var rounded = wgpuSceneWaterPoolShapeRounded(entry);
    var maxCornerRadius = Math.max(0, Math.min(poolWidth, poolLength) - 0.001);
    var cornerRadius = Math.max(0, sceneNumber(system && system.waterCornerRadius, rounded ? Math.max(0, Math.min(maxCornerRadius, sceneNumber(entry && entry.cornerRadius, 0))) : 0));
    var light = system && system.waterLightDir ? system.waterLightDir : sceneWaterLightVector(entry, { x: 0.3, y: 0.9, z: 0.45 });
    var lightLen = Math.sqrt(light.x * light.x + light.y * light.y + light.z * light.z) || 1;
    var kind = Math.max(0, Math.floor(sceneNumber(system && system.waterObjectKind, sceneWaterObjectKind(entry))));
    var subtype = Math.max(0, Math.floor(sceneNumber(system && system.waterObjectSubtype, sceneWaterObjectSubtype(entry, kind))));
    var radius = Math.max(0.0001, sceneNumber(system && system.waterObjectRadius, sceneNumber(entry && entry.objectRadius, kind === 1 ? 0.25 : 0.31)));
    var center = system && system.waterObjectCenter || {};
    return {
      isTexturePass: mode ? [1, 0, 0, 0] : undefined,
      texturePassMode: mode ? [mode, 0, 0, 0] : undefined,
      waterObjectTexturePassMode: mode ? [mode, 0, 0, 0] : undefined,
      lightDir: [light.x / lightLen, light.y / lightLen, light.z / lightLen, 0],
      poolWidth, poolHeight, poolLength,
      objectKind: kind,
      objectRadius: radius,
      objectCenter: [sceneNumber(center.x, sceneNumber(entry.objectX, 0)), sceneNumber(center.y, sceneNumber(entry.objectY, 0)), sceneNumber(center.z, sceneNumber(entry.objectZ, 0))],
      poolSize: [poolWidth, poolHeight, poolLength, cornerRadius],
      params: [resolution, radius, kind, subtype],
    };
  }

  function sceneWaterObjectTextureSelenaContext(system: any, texturePassMode: any, targetName: any) {
    var mode = texturePassMode === 0 ? 0 : texturePassMode === 2 ? 2 : 1;
    var target = String(targetName || "target").trim() || "target";
    var waterID = String(system && (system.id || system.entry && system.entry.id) || "water-system");
    return {
      kind: "water-object-texture",
      uniformSlotSuffix: ["water-object-texture", waterID, target, mode].join("-"),
      uniforms: sceneWaterObjectTextureSelenaUniforms(system, mode),
    };
  }

  function waterSystemUsesProjectedObjectTextures(system: any) {
    if (!system || !system.waterObjectActive) return false;
    var entry = system.entry || {};
    var kind = Math.max(0, Math.floor(sceneNumber(system.waterObjectKind, sceneWaterObjectKind(entry))));
    return kind === 3;
  }

  function waterSystemHasObjectTextureSubject(system: any) {
    return waterSystemUsesProjectedObjectTextures(system);
  }

  function sceneWaterObjectTextureTargetSlots(system: any) {
    var subtype = Math.max(0, Math.floor(sceneNumber(system && system.waterObjectSubtype, 0)));
    // Match the upstream optical contract: torus uses refraction + reflected
    // camera, glTF/mesh (duck) uses refraction + clipped reflection. Unknown
    // compound subjects retain all three targets as the conservative path.
    if (subtype === 1) return [0, 1];
    if (subtype === 2) return [0, 2];
    return [0, 1, 2];
  }

  function sceneWaterNormalizeReflectionDirection(point: any) {
    var x = sceneNumber(point && point.x, 0);
    var y = sceneNumber(point && point.y, 0);
    var z = sceneNumber(point && point.z, 0);
    var length = Math.sqrt(x * x + y * y + z * z);
    if (length <= 0.000001) return { x: 0, y: 0, z: 1 };
    return { x: x / length, y: y / length, z: z / length };
  }

  function sceneWaterReflectionCameraForward(cam: any) {
    var x = 0;
    var y = 0;
    var z = 1;

    var sinX = Math.sin(cam.rotationX);
    var cosX = Math.cos(cam.rotationX);
    var nextY = y * cosX - z * sinX;
    var nextZ = y * sinX + z * cosX;
    y = nextY;
    z = nextZ;

    var sinY = Math.sin(cam.rotationY);
    var cosY = Math.cos(cam.rotationY);
    var nextX = x * cosY + z * sinY;
    nextZ = -x * sinY + z * cosY;
    x = nextX;
    z = nextZ;

    var sinZ = Math.sin(cam.rotationZ);
    var cosZ = Math.cos(cam.rotationZ);
    nextX = x * cosZ - y * sinZ;
    nextY = x * sinZ + y * cosZ;

    return sceneWaterNormalizeReflectionDirection({ x: nextX, y: nextY, z: z });
  }

  function sceneWaterCameraWorldPosition(camera: any) {
    var cam = sceneRenderCamera(camera);
    return { x: cam.x, y: cam.y, z: cam.z };
  }

  function sceneWaterCameraWorldDirection(camera: any) {
    var cam = sceneRenderCamera(camera);
    var forward = sceneWaterReflectionCameraForward(cam);
    return sceneWaterNormalizeReflectionDirection({ x: -forward.x, y: -forward.y, z: -forward.z });
  }

  function sceneWaterMirrorWaterPoint(point: any) {
    return {
      x: sceneNumber(point && point.x, 0),
      y: -sceneNumber(point && point.y, 0),
      z: sceneNumber(point && point.z, 0),
    };
  }

  function sceneWaterReflectionCameraUp(camera: any) {
    var up = sceneWaterNormalizeReflectionDirection({
      x: sceneNumber(camera && camera.upX, 0),
      y: sceneNumber(camera && camera.upY, 1),
      z: sceneNumber(camera && camera.upZ, 0),
    });
    return { x: up.x, y: -up.y, z: up.z };
  }

  function sceneWaterLookAtViewMatrix(eye: any, target: any, up: any, out: any) {
    var zx = sceneNumber(eye && eye.x, 0) - sceneNumber(target && target.x, 0);
    var zy = sceneNumber(eye && eye.y, 0) - sceneNumber(target && target.y, 0);
    var zz = sceneNumber(eye && eye.z, 0) - sceneNumber(target && target.z, 0);
    var length = Math.sqrt(zx * zx + zy * zy + zz * zz);
    if (length <= 0.000001) {
      zx = 0;
      zy = 0;
      zz = 1;
    } else {
      zx /= length;
      zy /= length;
      zz /= length;
    }

    var upv = sceneWaterNormalizeReflectionDirection(up);
    var xx = upv.y * zz - upv.z * zy;
    var xy = upv.z * zx - upv.x * zz;
    var xz = upv.x * zy - upv.y * zx;
    length = Math.sqrt(xx * xx + xy * xy + xz * xz);
    if (length <= 0.000001) {
      upv = Math.abs(zy) < 0.999 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
      xx = upv.y * zz - upv.z * zy;
      xy = upv.z * zx - upv.x * zz;
      xz = upv.x * zy - upv.y * zx;
      length = Math.sqrt(xx * xx + xy * xy + xz * xz);
    }
    if (length <= 0.000001) {
      xx = 1;
      xy = 0;
      xz = 0;
    } else {
      xx /= length;
      xy /= length;
      xz /= length;
    }

    var yx = zy * xz - zz * xy;
    var yy = zz * xx - zx * xz;
    var yz = zx * xy - zy * xx;

    out[0] = xx;
    out[1] = yx;
    out[2] = zx;
    out[3] = 0;
    out[4] = xy;
    out[5] = yy;
    out[6] = zy;
    out[7] = 0;
    out[8] = xz;
    out[9] = yz;
    out[10] = zz;
    out[11] = 0;
    out[12] = -(xx * eye.x + xy * eye.y + xz * eye.z);
    out[13] = -(yx * eye.x + yy * eye.y + yz * eye.z);
    out[14] = -(zx * eye.x + zy * eye.y + zz * eye.z);
    out[15] = 1;
    return out;
  }
