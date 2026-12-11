  // Legacy vertex-colour WebGL renderer.
  //
  // This slice used to sit in 10-runtime-scene-core.js, which every Scene3D
  // page downloads. Only a WebGL page ever runs it: createSceneWebGLResult in
  // 20b-scene-mount-webgl-chunk.js calls createSceneWebGLRenderer as the last
  // resort after the PBR factory declines, and the PBR factory itself lives in
  // the WebGL chunk. A WebGPU page therefore paid for a renderer it can never
  // reach.
  //
  // The slice now ships in bootstrap-feature-scene3d-webgl.js, next to the PBR
  // renderer it backs up, and in the monolithic bootstrap.js. The tail of this
  // file republishes the entry points on window.__gosx_scene3d_api, because
  // 20b calls them through that object once the chunk lands.
  //
  // Everything here draws with the plain gl.LINES / gl.TRIANGLES pipeline:
  // the world bundle, the mesh passes, the textured surfaces, the shader
  // programs and the thick-line draw path.

  function createSceneWebGLRenderer(canvas, options) {
    if (!canvas || typeof canvas.getContext !== "function") {
      return null;
    }
    const contextOptions = {
      alpha: false,
      antialias: !(options && options.antialias === false),
      powerPreference: options && options.powerPreference ? options.powerPreference : "high-performance",
      preserveDrawingBuffer: false,
    };
    const gl =
      canvas.getContext("webgl", contextOptions) ||
      canvas.getContext("experimental-webgl", contextOptions) ||
      canvas.getContext("webgl2", contextOptions);
    if (!gl) {
      return null;
    }

    const program = createSceneWebGLProgram(gl);
    const surfaceProgram = createSceneWebGLSurfaceProgram(gl);
    if (!program) {
      return null;
    }

    const resources = createSceneWebGLResources(gl, program, surfaceProgram);
    return {
      kind: "webgl",
      supportsRetainedGeometry: false,
      render(bundle, viewport, frameMeta) {
        resources.frameRequest = frameMeta && frameMeta.frameRequest;
        if (typeof scenePBRProgramsPending === "function" && scenePBRProgramsPending(gl)) return "pending";
        if (typeof scenePBRProgramReady === "function" && !scenePBRProgramReady(gl, program)) return "pending";
        const geometry = sceneWebGLBundleGeometry(bundle);
        prepareSceneWebGLFrame(gl, canvas, bundle, geometry.usePerspective, resources);
        if (!bundle) {
          return "empty";
        }
        const worldRendered = geometry.usePerspective && renderSceneWebGLWorldBundle(gl, bundle, canvas, resources);
        if (worldRendered) {
          applySceneWebGLBlend(gl, "opaque", resources.stateCache);
          applySceneWebGLDepth(gl, "opaque", resources.stateCache);
          return "submitted";
        }
        if (geometry.vertexCount === 0 || !geometry.positions || !geometry.colors) {
          return "empty";
        }
        gl.useProgram(program);
        applySceneWebGLUniforms(gl, bundle, canvas, geometry.usePerspective, resources);
        renderSceneWebGLFallbackBundle(gl, geometry, resources);
        return "submitted";
      },
      dispose() {
        if (typeof scenePBRDisposeProgramQueue === "function") scenePBRDisposeProgramQueue(gl);
        disposeSceneWebGLRenderer(gl, program, resources);
      },
    };
  }

  function createSceneWebGLResources(gl, program, surfaceProgram) {
    // Thick-line program is compiled lazily (and silently tolerates failure)
    // so a driver that refuses the program just falls back to the legacy
    // gl.LINES path. Buffers exist up-front so the draw path doesn't allocate
    // per frame.
    const glc = (k: string, d: number) => typeof gl[k] === "number" ? gl[k] : d;
    const thickLineProgram = createSceneThickLineProgram(gl);
    const result = {
      program,
      surfaceProgram,
      fallbackBuffers: createSceneWebGLBufferSet(gl),
      passBuffers: {
        staticOpaque: createSceneWebGLBufferSet(gl),
        alpha: createSceneWebGLBufferSet(gl),
        additive: createSceneWebGLBufferSet(gl),
        dynamicOpaque: createSceneWebGLBufferSet(gl),
      },
      drawScratch: createSceneWorldDrawScratch(),
      thickLineProgram,
      thickLineBuffers: createSceneThickLineBufferSet(gl),
      thickLineScratch: createSceneThickLineScratch(),
      positionLocation: -1,
      colorLocation: -1,
      materialLocation: -1,
      cameraLocation: null,
      cameraRotationLocation: null,
      depthRangeLocation: null,
      aspectLocation: null,
      perspectiveLocation: null,
      cameraModeLocation: null,
      orthoLocation: null,
      surfaceBuffers: createSceneWebGLSurfaceBufferSet(gl),
      surfacePositionLocation: -1,
      surfaceUVLocation: -1,
      surfaceCameraLocation: null,
      surfaceCameraRotationLocation: null,
      surfaceDepthRangeLocation: null,
      surfaceAspectLocation: null,
      surfaceCameraModeLocation: null,
      surfaceOrthoLocation: null,
      surfaceTintLocation: null,
      surfaceEmissiveLocation: null,
      surfaceTextureLocation: null,
      surfaceOutputLinearLocation: null,
      floatType: glc("FLOAT", 0x1406),
      arrayBuffer: glc("ARRAY_BUFFER", 0x8892),
      staticDraw: glc("STATIC_DRAW", 0x88E4),
      dynamicDraw: glc("DYNAMIC_DRAW", 0x88E8),
      trianglesMode: glc("TRIANGLES", 0x0004),
      colorBufferBit: glc("COLOR_BUFFER_BIT", 0x4000),
      depthBufferBit: glc("DEPTH_BUFFER_BIT", 0x0100),
      linesMode: glc("LINES", 0x0001),
      texture2D: glc("TEXTURE_2D", 0x0DE1),
      texture0: glc("TEXTURE0", 0x84C0),
      rgbaFormat: glc("RGBA", 0x1908),
      unsignedByte: glc("UNSIGNED_BYTE", 0x1401),
      linearFilter: glc("LINEAR", 0x2601),
      clampToEdge: glc("CLAMP_TO_EDGE", 0x812F),
      textureMinFilter: glc("TEXTURE_MIN_FILTER", 0x2801),
      textureMagFilter: glc("TEXTURE_MAG_FILTER", 0x2800),
      textureWrapS: glc("TEXTURE_WRAP_S", 0x2802),
      textureWrapT: glc("TEXTURE_WRAP_T", 0x2803),
      passCache: {
        staticOpaque: {
          key: null,
          vertexCount: 0,
        },
      },
      textureCache: new Map(),
      stateCache: {
        blendMode: "",
        depthMode: "",
      },
    };
    function initializeprogram() {
      result.positionLocation = gl.getAttribLocation(program, "a_position");
      result.colorLocation = gl.getAttribLocation(program, "a_color");
      result.materialLocation = gl.getAttribLocation(program, "a_material");
      result.cameraLocation = gl.getUniformLocation(program, "u_camera");
      result.cameraRotationLocation = gl.getUniformLocation(program, "u_camera_rotation");
      result.depthRangeLocation = gl.getUniformLocation(program, "u_depth_range");
      result.aspectLocation = gl.getUniformLocation(program, "u_aspect");
      result.perspectiveLocation = gl.getUniformLocation(program, "u_use_perspective");
      result.cameraModeLocation = gl.getUniformLocation(program, "u_camera_mode");
      result.orthoLocation = gl.getUniformLocation(program, "u_ortho");
    }
    if (typeof scenePBRWhenProgramReady === "function") scenePBRWhenProgramReady(gl, program, initializeprogram);
    else initializeprogram();
    function initializeSurface() {
      result.surfaceDepthRangeLocation = surfaceProgram ? gl.getUniformLocation(surfaceProgram, "u_depth_range") : null;
      if (!surfaceProgram) return;
      result.surfacePositionLocation = gl.getAttribLocation(surfaceProgram, "a_position");
      result.surfaceUVLocation = gl.getAttribLocation(surfaceProgram, "a_uv");
      result.surfaceCameraLocation = gl.getUniformLocation(surfaceProgram, "u_camera");
      result.surfaceCameraRotationLocation = gl.getUniformLocation(surfaceProgram, "u_camera_rotation");
      result.surfaceAspectLocation = gl.getUniformLocation(surfaceProgram, "u_aspect");
      result.surfaceCameraModeLocation = gl.getUniformLocation(surfaceProgram, "u_camera_mode");
      result.surfaceOrthoLocation = gl.getUniformLocation(surfaceProgram, "u_ortho");
      result.surfaceTintLocation = gl.getUniformLocation(surfaceProgram, "u_tint");
      result.surfaceEmissiveLocation = gl.getUniformLocation(surfaceProgram, "u_emissive");
      result.surfaceTextureLocation = gl.getUniformLocation(surfaceProgram, "u_texture");
      result.surfaceOutputLinearLocation = gl.getUniformLocation(surfaceProgram, "u_outputLinear");
    }
    if (surfaceProgram && typeof scenePBRWhenProgramReady === "function") scenePBRWhenProgramReady(gl, surfaceProgram, initializeSurface);
    else initializeSurface();
    return result;
  }

  function sceneWebGLBundleGeometry(bundle) {
    const hasWorldLines = Boolean(bundle && bundle.worldVertexCount > 0 && bundle.worldPositions && bundle.worldColors);
    const hasWorldMeshes = Boolean(bundle && bundle.worldMeshVertexCount > 0 && bundle.worldMeshPositions && bundle.worldMeshColors);
    const hasSurfaces = Boolean(bundle && Array.isArray(bundle.surfaces) && bundle.surfaces.length > 0);
    const camera = sceneRenderCamera(bundle && bundle.camera);
    const usePerspective = hasWorldMeshes || hasSurfaces || (hasWorldLines && camera.kind !== "orthographic");
    return {
      usePerspective,
      positions: usePerspective ? bundle.worldPositions : bundle && bundle.positions,
      colors: usePerspective ? bundle.worldColors : bundle && bundle.colors,
      vertexCount: usePerspective ? bundle && bundle.worldVertexCount : bundle && bundle.vertexCount,
    };
  }

  function prepareSceneWebGLFrame(gl, canvas, bundle, usePerspective, resources) {
    const background = sceneColorRGBA(bundle && bundle.background, [0.03, 0.08, 0.12, 1]);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(background[0], background[1], background[2], background[3]);
    if (usePerspective && typeof gl.clearDepth === "function") {
      gl.clearDepth(1);
    }
    gl.clear(usePerspective ? resources.colorBufferBit | resources.depthBufferBit : resources.colorBufferBit);
  }

  function applySceneLegacyCamera(gl, canvas, camera, camLoc, rotLoc, aspLoc, modeLoc, orthoLoc) {
    const aspect = Math.max(0.0001, canvas.width / Math.max(1, canvas.height));
    if (typeof gl.uniform4f === "function" && camLoc) gl.uniform4f(camLoc, camera.x, camera.y, camera.z, camera.fov);
    if (typeof gl.uniform3f === "function" && rotLoc) gl.uniform3f(rotLoc, camera.rotationX, camera.rotationY, camera.rotationZ);
    if (typeof gl.uniform1f === "function" && aspLoc) gl.uniform1f(aspLoc, aspect);
    if (typeof gl.uniform1f === "function" && modeLoc) gl.uniform1f(modeLoc, camera.kind === "orthographic" ? 1 : 0);
    if (typeof gl.uniform4f === "function" && orthoLoc) {
      const b = sceneOrthographicBounds(camera, canvas.width, canvas.height);
      gl.uniform4f(orthoLoc, b.left, b.right, b.top, b.bottom);
    }
  }

  function applySceneWebGLUniforms(gl, bundle, canvas, usePerspective, resources) {
    const camera = sceneRenderCamera(bundle && bundle.camera);
    applySceneLegacyCamera(gl, canvas, camera, resources.cameraLocation, resources.cameraRotationLocation, resources.aspectLocation, resources.cameraModeLocation, resources.orthoLocation);
    if (typeof gl.uniform2f === "function" && resources.depthRangeLocation) {
      gl.uniform2f(resources.depthRangeLocation, camera.near, camera.far);
    }
    if (typeof gl.uniform1f === "function" && resources.perspectiveLocation) {
      gl.uniform1f(resources.perspectiveLocation, usePerspective ? 1 : 0);
    }
  }

  // renderSceneWebGLWorldBundle draws the world-space half of a bundle: HTML
  // surfaces, mesh objects, and line segments.
  //
  // options.meshObjects === false suppresses the mesh half. The WebGL2 PBR
  // renderer sets it, because it has ALREADY drawn every mesh object with the
  // object's own authored program (PBR, CustomMaterial, or Selena) and calls
  // this function only for the line and surface work it has no path for.
  //
  // Leaving the mesh half on for that caller re-drew every untextured mesh a
  // SECOND time, with the legacy flat world program and the baked
  // worldMeshColors base color, on top of the correct draw. The over-draw was
  // invisible in isolation because it only runs when the frame also carries
  // world line segments (bundle.worldVertexCount > 0, the gate at the WebGL2
  // call site). One LinesGeometry mesh in the scene was therefore enough to
  // repaint every Selena plane as a flat quad of its companion StandardMaterial
  // color -- with no warning, because nothing had failed.
  //
  // The legacy WebGL1 fallback renderer keeps the default: the mesh half is its
  // ONLY mesh path.
  function renderSceneWebGLWorldBundle(gl, bundle, canvas, resources, options) {
    const drawMeshObjects = !(options && options.meshObjects === false);
    let drew = renderSceneWebGLSurfaces(gl, bundle, canvas, resources, "opaque");
    if (drawMeshObjects) {
      drew = renderSceneWebGLMeshWorldBundle(gl, bundle, canvas, resources) || drew;
    }

    // Dispatch to the thick-line program when any world line has an explicit
    // width > 1 (scene.LinesGeometry.Width on the Go side). This preserves
    // legacy behavior for existing scenes (hairline via gl.LINES) and only
    // activates the new draw path for scenes that opt in. The thick-line
    // path currently draws all world lines as one call with alpha blending
    // and does not respect the draw plan's per-pass (opaque/alpha/additive)
    // blend separation — follow-up work can thread per-pass state through
    // if a production scene needs mixed-blend thick lines.
    if (sceneBundleNeedsThickLines(bundle) && resources.thickLineProgram) {
      const thickDrew = drawSceneThickLines(gl, bundle, canvas, resources);
      if (thickDrew) {
        gl.useProgram(resources.program);
        applySceneWebGLUniforms(gl, bundle, canvas, true, resources);
        drew = true;
      }
    }
    if (!drew) {
      gl.useProgram(resources.program);
      applySceneWebGLUniforms(gl, bundle, canvas, true, resources);
      const usages = { staticDraw: resources.staticDraw, dynamicDraw: resources.dynamicDraw };
      const bundledPasses = sceneBundleCanUseBundledPasses(bundle) ? createSceneWorldWebGLPassesFromBundle(bundle, resources.passBuffers, usages) : [];
      const passes = bundledPasses.length > 0 ? bundledPasses : (() => {
        const dp = buildSceneWorldDrawPlan(bundle, resources.drawScratch);
        return dp ? createSceneWorldWebGLPasses(dp, resources.passBuffers, usages) : null;
      })();
      if (passes) {
        drawSceneWebGLPasses(gl, resources.arrayBuffer, resources.floatType, resources.linesMode, resources.positionLocation, resources.colorLocation, resources.materialLocation, passes, resources.passCache, resources.stateCache);
        drew = true;
      }
    }
    drew = renderSceneWebGLSurfaces(gl, bundle, canvas, resources, "alpha") || drew;
    drew = renderSceneWebGLSurfaces(gl, bundle, canvas, resources, "additive") || drew;
    return drew;
  }

  function renderSceneWebGLMeshWorldBundle(gl, bundle, canvas, resources) {
    const meshObjects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    if (!meshObjects.length || !bundle || !bundle.worldMeshPositions || !bundle.worldMeshColors) {
      return false;
    }
    const opaque = [];
    const alpha = [];
    const additive = [];
    for (let index = 0; index < meshObjects.length; index += 1) {
      const object = meshObjects[index];
      if (!sceneWorldObjectRenderable(object, bundle.camera)) {
        continue;
      }
      const material = Array.isArray(bundle.materials) ? bundle.materials[object.materialIndex] || null : null;
      const renderPass = sceneWorldObjectRenderPass(object, material);
      const entry = {
        object,
        material,
        order: index,
        depth: sceneNumber(object && object.depthCenter, 0),
      };
      if (renderPass === "alpha") {
        alpha.push(entry);
        continue;
      }
      if (renderPass === "additive") {
        additive.push(entry);
        continue;
      }
      opaque.push(entry);
    }
    if (!opaque.length && !alpha.length && !additive.length) {
      return false;
    }
    gl.useProgram(resources.program);
    applySceneWebGLUniforms(gl, bundle, canvas, true, resources);
    let drew = false;
    drew = renderSceneWebGLMeshWorldPass(gl, bundle, canvas, resources, opaque, "opaque", "opaque") || drew;
    drew = renderSceneWebGLMeshWorldPass(gl, bundle, canvas, resources, alpha, "alpha", "translucent") || drew;
    drew = renderSceneWebGLMeshWorldPass(gl, bundle, canvas, resources, additive, "additive", "translucent") || drew;
    return drew;
  }

  function renderSceneWebGLMeshWorldPass(gl, bundle, canvas, resources, entries, blendMode, depthMode) {
    if (!Array.isArray(entries) || !entries.length) {
      return false;
    }
    if (blendMode !== "opaque") {
      entries.sort(compareSceneWorldPassEntries);
    }
    applySceneWebGLDepth(gl, depthMode, resources.stateCache);
    applySceneWebGLBlend(gl, blendMode, resources.stateCache);
    let drew = false;
    for (const entry of entries) {
      const submitted = renderSceneWebGLMeshObject(gl, bundle, canvas, resources, entry.object, entry.material);
      if (submitted && resources.frameRequest) resources.frameRequest.record(entry.object.id);
      drew = submitted || drew;
    }
    return drew;
  }

  function renderSceneWebGLMeshObject(gl, bundle, canvas, resources, object, material) {
    const vertexOffset = Math.max(0, Math.floor(sceneNumber(object && object.vertexOffset, 0)));
    const vertexCount = Math.max(0, Math.floor(sceneNumber(object && object.vertexCount, 0)));
    if (!vertexCount) {
      return false;
    }
    if (renderSceneWebGLTexturedMeshObject(gl, bundle, canvas, resources, object, material, vertexOffset, vertexCount)) {
      return true;
    }
    gl.useProgram(resources.program);
    applySceneWebGLUniforms(gl, bundle, canvas, true, resources);
    const positions = sceneSliceFloatArray(bundle.worldMeshPositions, vertexOffset * 3, vertexCount * 3);
    const colors = sceneSliceFloatArray(bundle.worldMeshColors, vertexOffset * 4, vertexCount * 4);
    const materials = sceneMeshMaterialArray(vertexCount, material);
    drawSceneWebGLFallback(gl, resources, object && object.static ? resources.staticDraw : resources.dynamicDraw, resources.trianglesMode, positions, colors, materials, vertexCount, 3);
    return true;
  }

  function renderSceneWebGLTexturedMeshObject(gl, bundle, canvas, resources, object, material, vertexOffset, vertexCount) {
    if (typeof scenePBRProgramReady === "function" && !scenePBRProgramReady(gl, resources.surfaceProgram)) return false;
    const materialTexture = material && typeof material.texture === "string" ? material.texture.trim() : "";
    const objectTexture = object && typeof object.texture === "string" ? object.texture.trim() : "";
    const texture = materialTexture || objectTexture;
    if (!texture || !resources.surfaceProgram || !bundle || !bundle.worldMeshPositions || !bundle.worldMeshUVs) {
      return false;
    }
    const textureRecord = sceneWebGLTextureRecord(gl, resources, texture);
    if (!textureRecord || !textureRecord.texture) {
      return false;
    }
    const positions = sceneSliceFloatArray(bundle.worldMeshPositions, vertexOffset * 3, vertexCount * 3);
    const uv = sceneSliceFloatArray(bundle.worldMeshUVs, vertexOffset * 2, vertexCount * 2);
    gl.useProgram(resources.surfaceProgram);
    applySceneWebGLSurfaceUniforms(gl, bundle, canvas, resources);
    uploadSceneWebGLSurfaceBuffers(gl, resources, {
      positions,
      uv,
    });
    bindSceneWebGLSurfaceTexture(gl, resources, textureRecord);
    applySceneWebGLSurfaceMaterial(gl, resources, material);
    drawSceneWebGLSurface(gl, resources, vertexCount);
    gl.useProgram(resources.program);
    applySceneWebGLUniforms(gl, bundle, canvas, true, resources);
    return true;
  }

  function sceneSliceFloatArray(values, start, count) {
    const safeStart = Math.max(0, Math.floor(sceneNumber(start, 0)));
    const safeCount = Math.max(0, Math.floor(sceneNumber(count, 0)));
    const typed = new Float32Array(safeCount);
    for (let index = 0; index < safeCount; index += 1) {
      typed[index] = sceneNumber(values && values[safeStart + index], 0);
    }
    return typed;
  }

  function sceneMeshMaterialArray(vertexCount, material) {
    const data = sceneMaterialShaderData(material);
    const typed = new Float32Array(Math.max(0, vertexCount) * 3);
    for (let index = 0; index < vertexCount; index += 1) {
      const offset = index * 3;
      typed[offset] = data[0];
      typed[offset + 1] = data[1];
      typed[offset + 2] = data[2];
    }
    return typed;
  }

  function sceneBundleCanUseBundledPasses(bundle) {
    if (!bundle || !Array.isArray(bundle.passes) || bundle.passes.length === 0) {
      return false;
    }
    if (!bundle.sourceCamera) {
      return true;
    }
    return sceneCameraEquivalent(bundle.sourceCamera, bundle.camera);
  }

  function renderSceneWebGLSurfaces(gl, bundle, canvas, resources, renderPass) {
    if (typeof scenePBRProgramReady === "function" && !scenePBRProgramReady(gl, resources.surfaceProgram)) return false;
    const surfaces = sceneBundleSurfaceEntries(bundle, renderPass);
    if (!surfaces.length || !resources.surfaceProgram) {
      return false;
    }
    gl.useProgram(resources.surfaceProgram);
    applySceneWebGLSurfaceUniforms(gl, bundle, canvas, resources);
    applySceneWebGLBlend(gl, renderPass === "additive" ? "additive" : (renderPass === "alpha" ? "alpha" : "opaque"), resources.stateCache);
    applySceneWebGLDepth(gl, renderPass === "opaque" ? "opaque" : "translucent", resources.stateCache);
    for (const entry of surfaces) {
      const material = bundle.materials[entry.materialIndex] || null;
      const textureRecord = sceneWebGLTextureRecord(gl, resources, material && material.texture);
      if (!textureRecord || !textureRecord.texture) {
        continue;
      }
      // Raster availability precedes image decode and the GPU upload. HTML
      // surfaces must not flash the opaque white placeholder in that gap.
      if (entry.sourceKind === "html" && !textureRecord.loaded) {
        continue;
      }
      uploadSceneWebGLSurfaceBuffers(gl, resources, entry);
      bindSceneWebGLSurfaceTexture(gl, resources, textureRecord);
      applySceneWebGLSurfaceMaterial(gl, resources, material);
      drawSceneWebGLSurface(gl, resources, entry.vertexCount);
    }
    return true;
  }

  function sceneBundleSurfaceEntries(bundle, renderPass) {
    const surfaces = Array.isArray(bundle && bundle.surfaces) ? bundle.surfaces.slice() : [];
    const filtered = surfaces.filter(function(surface) {
      return surface &&
        !surface.viewCulled &&
        !(surface.sourceKind === "html" && !surface.textureReady) &&
        Math.max(0, Math.floor(sceneNumber(surface.vertexCount, 0))) > 0 &&
        String(surface.renderPass || "opaque") === renderPass;
    });
    if (renderPass !== "opaque") {
      filtered.sort(function(left, right) {
        if (sceneNumber(left.depthCenter, 0) !== sceneNumber(right.depthCenter, 0)) {
          return sceneNumber(right.depthCenter, 0) - sceneNumber(left.depthCenter, 0);
        }
        return String(left.id || "").localeCompare(String(right.id || ""));
      });
    }
    return filtered;
  }

  function applySceneWebGLSurfaceUniforms(gl, bundle, canvas, resources) {
    const camera = sceneRenderCamera(bundle && bundle.camera);
    gl.uniform1i(resources.surfaceOutputLinearLocation, bundle && bundle.outputLinear ? 1 : 0);
    applySceneLegacyCamera(gl, canvas, camera, resources.surfaceCameraLocation, resources.surfaceCameraRotationLocation, resources.surfaceAspectLocation, resources.surfaceCameraModeLocation, resources.surfaceOrthoLocation);
    if (typeof gl.uniform2f === "function" && resources.surfaceDepthRangeLocation) {
      gl.uniform2f(resources.surfaceDepthRangeLocation, camera.near, camera.far);
    }
  }

  function uploadSceneWebGLSurfaceBuffers(gl, resources, surface) {
    gl.bindBuffer(resources.arrayBuffer, resources.surfaceBuffers.position);
    gl.bufferData(resources.arrayBuffer, sceneTypedFloatArray(surface && surface.positions), resources.dynamicDraw);
    gl.bindBuffer(resources.arrayBuffer, resources.surfaceBuffers.uv);
    gl.bufferData(resources.arrayBuffer, sceneTypedFloatArray(surface && surface.uv), resources.dynamicDraw);
  }

  function bindSceneWebGLSurfaceTexture(gl, resources, record) {
    if (typeof gl.activeTexture === "function") {
      gl.activeTexture(resources.texture0);
    }
    if (typeof gl.bindTexture === "function") {
      gl.bindTexture(resources.texture2D, record.texture);
    }
    if (typeof gl.uniform1i === "function" && resources.surfaceTextureLocation) {
      gl.uniform1i(resources.surfaceTextureLocation, 0);
    }
  }

  function applySceneWebGLSurfaceMaterial(gl, resources, material) {
    const tint = sceneColorRGBA(material && material.color, [1, 1, 1, 1]);
    tint[3] = clamp01(tint[3] * sceneMaterialOpacity(material));
    if (typeof gl.uniform4f === "function" && resources.surfaceTintLocation) {
      gl.uniform4f(resources.surfaceTintLocation, tint[0], tint[1], tint[2], tint[3]);
    }
    if (typeof gl.uniform1f === "function" && resources.surfaceEmissiveLocation) {
      gl.uniform1f(resources.surfaceEmissiveLocation, sceneMaterialEmissive(material));
    }
  }

  function drawSceneWebGLSurface(gl, resources, vertexCount) {
    if (!vertexCount) {
      return;
    }
    gl.bindBuffer(resources.arrayBuffer, resources.surfaceBuffers.position);
    gl.enableVertexAttribArray(resources.surfacePositionLocation);
    gl.vertexAttribPointer(resources.surfacePositionLocation, 3, resources.floatType, false, 0, 0);
    gl.bindBuffer(resources.arrayBuffer, resources.surfaceBuffers.uv);
    gl.enableVertexAttribArray(resources.surfaceUVLocation);
    gl.vertexAttribPointer(resources.surfaceUVLocation, 2, resources.floatType, false, 0, 0);
    gl.drawArrays(resources.trianglesMode, 0, vertexCount);
  }

  function sceneWebGLTextureRecord(gl, resources, src) {
    const key = typeof src === "string" ? src.trim() : "";
    if (!key || !resources || !resources.textureCache) {
      return null;
    }
    if (resources.textureCache.has(key)) {
      return resources.textureCache.get(key);
    }
    const texture = typeof gl.createTexture === "function" ? gl.createTexture() : null;
    const record = { texture, src: key, loaded: false };
    resources.textureCache.set(key, record);
    if (!texture) {
      record.failed = true;
      if (typeof notifySceneTextureLoaded === "function") {
        notifySceneTextureLoaded(key, false);
      }
      return record;
    }
    initializeSceneWebGLTexture(gl, resources, texture);
    const image = createSceneWebGLImage();
    if (!image) {
      record.failed = true;
      if (typeof notifySceneTextureLoaded === "function") {
        notifySceneTextureLoaded(key, false);
      }
      return record;
    }
    image.onload = function() {
      if (record.disposed) return;
      try {
        uploadSceneWebGLTextureImage(gl, resources, texture, image);
        record.loaded = true;
        if (typeof notifySceneTextureLoaded === "function") {
          notifySceneTextureLoaded(key, true);
        }
      } catch (error) {
        record.failed = true;
        record.error = error && error.message ? error.message : String(error);
        if (typeof notifySceneTextureLoaded === "function") {
          notifySceneTextureLoaded(key, false);
        }
      }
    };
    image.onerror = function() {
      if (record.disposed) return;
      record.failed = true;
      record.error = "image decode failed";
      if (typeof notifySceneTextureLoaded === "function") {
        notifySceneTextureLoaded(key, false);
      }
    };
    image.src = key;
    return record;
  }

  function createSceneWebGLImage() {
    if (typeof Image === "function") {
      const image = new Image();
      image.crossOrigin = "anonymous";
      return image;
    }
    return null;
  }

  function bindSceneWebGLTexture2D(gl, resources, texture) {
    if (typeof gl.bindTexture !== "function" || typeof gl.texImage2D !== "function") return false;
    gl.bindTexture(resources.texture2D, texture);
    if (typeof gl.texParameteri === "function") {
      gl.texParameteri(resources.texture2D, resources.textureMinFilter, resources.linearFilter);
      gl.texParameteri(resources.texture2D, resources.textureMagFilter, resources.linearFilter);
      gl.texParameteri(resources.texture2D, resources.textureWrapS, resources.clampToEdge);
      gl.texParameteri(resources.texture2D, resources.textureWrapT, resources.clampToEdge);
    }
    return true;
  }

  function initializeSceneWebGLTexture(gl, resources, texture) {
    if (bindSceneWebGLTexture2D(gl, resources, texture)) {
      gl.texImage2D(resources.texture2D, 0, resources.rgbaFormat, 1, 1, 0, resources.rgbaFormat, resources.unsignedByte, new Uint8Array([255, 255, 255, 255]));
    }
  }

  function uploadSceneWebGLTextureImage(gl, resources, texture, image) {
    if (bindSceneWebGLTexture2D(gl, resources, texture)) {
      gl.texImage2D(resources.texture2D, 0, resources.rgbaFormat, resources.rgbaFormat, resources.unsignedByte, image);
    }
  }

  function drawSceneWebGLFallback(gl, r, usage, mode, pos, col, mat, count, comps) {
    uploadSceneWebGLBuffers(gl, r.arrayBuffer, usage, r.fallbackBuffers.position, r.fallbackBuffers.color, r.fallbackBuffers.material, pos, col, mat);
    drawSceneWebGLPrimitives(gl, r.arrayBuffer, r.floatType, mode, r.positionLocation, r.colorLocation, r.materialLocation, r.fallbackBuffers.position, r.fallbackBuffers.color, r.fallbackBuffers.material, count, comps);
  }

  function renderSceneWebGLFallbackBundle(gl, geometry, resources) {
    applySceneWebGLDepth(gl, "disabled", resources.stateCache);
    applySceneWebGLBlend(gl, "opaque", resources.stateCache);
    drawSceneWebGLFallback(gl, resources, resources.dynamicDraw, resources.linesMode, geometry.positions, geometry.colors, sceneFallbackMaterialData(geometry.vertexCount), geometry.vertexCount, geometry.usePerspective ? 3 : 2);
  }

  function disposeSceneWebGLRenderer(gl, program, resources) {
    if (typeof gl.deleteBuffer === "function") {
      for (const b of [resources.fallbackBuffers, resources.passBuffers.staticOpaque, resources.passBuffers.alpha, resources.passBuffers.additive, resources.passBuffers.dynamicOpaque, resources.surfaceBuffers, resources.thickLineBuffers]) {
        deleteSceneWebGLBufferSet(gl, b);
      }
    }
    if (resources && resources.textureCache) {
      for (const record of resources.textureCache.values()) {
        if (record) {
          // Mark before deleting: a pending image callback holding this
          // record must not upload through the deleted texture afterwards.
          record.disposed = true;
        }
        if (record && record.texture && typeof gl.deleteTexture === "function") {
          gl.deleteTexture(record.texture);
        }
      }
    }
    if (typeof gl.deleteProgram === "function") {
      gl.deleteProgram(program);
      if (resources && resources.surfaceProgram) {
        gl.deleteProgram(resources.surfaceProgram);
      }
      if (resources && resources.thickLineProgram) {
        gl.deleteProgram(resources.thickLineProgram.program || resources.thickLineProgram);
        resources.thickLineProgram = null;
      }
    }
  }

  function createSceneWebGLBufferMap(gl, keys) {
    const map: any = {};
    for (const k of keys) map[k] = gl.createBuffer();
    return map;
  }

  function createSceneWebGLBufferSet(gl) {
    return createSceneWebGLBufferMap(gl, ["position", "color", "material"]);
  }

  function createSceneWebGLSurfaceBufferSet(gl) {
    return createSceneWebGLBufferMap(gl, ["position", "uv"]);
  }

  function deleteSceneWebGLBufferSet(gl, buffers) {
    if (!buffers) return;
    for (const k in buffers) if (buffers[k]) gl.deleteBuffer(buffers[k]);
  }

  function createSceneWorldWebGLPasses(drawPlan, buffers, usages) {
    const mk = (name, blend, depth, usage, cacheSlot, prefix) => ({
      name, blend, depth, usage, cacheSlot,
      cacheKey: cacheSlot ? drawPlan[prefix + "Key"] : undefined,
      buffers: buffers[name],
      positions: drawPlan[prefix + "Positions"],
      colors: drawPlan[prefix + "Colors"],
      materials: drawPlan[prefix + "Materials"],
      vertexCount: drawPlan[prefix + "VertexCount"],
    });
    const passes = [
      mk("staticOpaque", "opaque", "opaque", usages.staticDraw, "staticOpaque", "staticOpaque"),
      mk("dynamicOpaque", "opaque", "opaque", usages.dynamicDraw, "", "dynamicOpaque"),
    ];
    if (drawPlan.hasAlphaPass) passes.push(mk("alpha", "alpha", "translucent", usages.dynamicDraw, "", "alpha"));
    if (drawPlan.hasAdditivePass) passes.push(mk("additive", "additive", "translucent", usages.dynamicDraw, "", "additive"));
    return passes;
  }

  function createSceneWorldWebGLPassesFromBundle(bundle, buffers, usages) {
    const sourcePasses = Array.isArray(bundle && bundle.passes) ? bundle.passes : [];
    const passes = [];
    for (const source of sourcePasses) {
      const pass = sceneWorldWebGLPassFromSource(source, buffers, usages);
      if (pass) passes.push(pass);
    }
    return passes;
  }

  function sceneWorldWebGLPassFromSource(source, buffers, usages) {
    const name = String(source && source.name || "");
    const targetBuffers = name ? buffers[name] : null;
    if (!targetBuffers) return null;
    const isStatic = Boolean(source && source.static);
    const positions = sceneTypedFloatArray(source && source.positions);
    const colors = sceneTypedFloatArray(source && source.colors);
    const materials = sceneTypedFloatArray(source && source.materials);
    return {
      name,
      blend: String(source && source.blend || "") || "opaque",
      depth: String(source && source.depth || "") || "opaque",
      usage: isStatic ? usages.staticDraw : usages.dynamicDraw,
      cacheSlot: isStatic ? name : "",
      cacheKey: String(source && source.cacheKey || ""),
      buffers: targetBuffers,
      positions,
      colors,
      materials,
      vertexCount: sceneWorldWebGLPassVertexCount(source, positions, colors, materials),
    };
  }

  function sceneWorldWebGLPassVertexCount(source, positions, colors, materials) {
    const requested = Math.max(0, Math.floor(sceneNumber(source && source.vertexCount, NaN)));
    const positionCount = Math.floor((positions && positions.length || 0) / 3);
    const colorCount = Math.floor((colors && colors.length || 0) / 4);
    const materialCount = Math.floor((materials && materials.length || 0) / 3);
    const maxCount = Math.max(0, Math.min(positionCount, colorCount, materialCount));
    if (Number.isFinite(requested)) {
      return Math.min(requested, maxCount);
    }
    return maxCount;
  }

  function sceneWebGLPassBufferByteLength(values) {
    if (Array.isArray(values)) return values.length * Float32Array.BYTES_PER_ELEMENT;
    return values && Number.isFinite(values.byteLength) ? values.byteLength : 0;
  }

  function sceneWebGLBufferByteLength(gl, arrayBuffer, buffer) {
    if (!buffer || typeof gl.getBufferParameter !== "function") {
      return -1;
    }
    const bufferSize = typeof gl.BUFFER_SIZE === "number" ? gl.BUFFER_SIZE : 0x8764;
    try {
      gl.bindBuffer(arrayBuffer, buffer);
      const value = Number(gl.getBufferParameter(arrayBuffer, bufferSize));
      return Number.isFinite(value) ? value : -1;
    } catch (_) {
      return -1;
    }
  }

  function sceneWebGLPassBufferTooSmall(gl, arrayBuffer, buffer, byteLength) {
    const expected = Math.max(0, Math.floor(sceneNumber(byteLength, 0)));
    if (!expected) {
      return false;
    }
    const actual = sceneWebGLBufferByteLength(gl, arrayBuffer, buffer);
    return actual >= 0 && actual < expected;
  }

  function drawSceneWebGLPasses(gl, arrayBuffer, floatType, linesMode, positionLocation, colorLocation, materialLocation, passes, cache, stateCache) {
    for (const pass of passes) {
      const vertexCount = uploadSceneWebGLPass(gl, arrayBuffer, pass, cache);
      if (!vertexCount) {
        continue;
      }
      applySceneWebGLDepth(gl, pass.depth, stateCache);
      applySceneWebGLBlend(gl, pass.blend, stateCache);
      drawSceneWebGLLines(gl, arrayBuffer, floatType, linesMode, positionLocation, colorLocation, materialLocation, pass.buffers.position, pass.buffers.color, pass.buffers.material, vertexCount, 3);
    }
  }

  function uploadSceneWebGLPass(gl, arrayBuffer, pass, cache) {
    if (!pass || !pass.buffers) {
      return 0;
    }
    const vertexCount = sceneWorldWebGLPassVertexCount(pass, pass.positions, pass.colors, pass.materials);
    if (!vertexCount) {
      return 0;
    }
    if (pass.cacheSlot) {
      const record = cache[pass.cacheSlot] || (cache[pass.cacheSlot] = { key: null, vertexCount: 0 });
      const positionByteLength = sceneWebGLPassBufferByteLength(pass.positions);
      const colorByteLength = sceneWebGLPassBufferByteLength(pass.colors);
      const materialByteLength = sceneWebGLPassBufferByteLength(pass.materials);
      if (
        record.key !== pass.cacheKey ||
        record.vertexCount !== vertexCount ||
        record.positionBuffer !== pass.buffers.position ||
        record.colorBuffer !== pass.buffers.color ||
        record.materialBuffer !== pass.buffers.material ||
        record.positionByteLength !== positionByteLength ||
        record.colorByteLength !== colorByteLength ||
        record.materialByteLength !== materialByteLength ||
        sceneWebGLPassBufferTooSmall(gl, arrayBuffer, pass.buffers.position, positionByteLength) ||
        sceneWebGLPassBufferTooSmall(gl, arrayBuffer, pass.buffers.color, colorByteLength) ||
        sceneWebGLPassBufferTooSmall(gl, arrayBuffer, pass.buffers.material, materialByteLength)
      ) {
        uploadSceneWebGLBuffers(gl, arrayBuffer, pass.usage, pass.buffers.position, pass.buffers.color, pass.buffers.material, pass.positions, pass.colors, pass.materials);
        record.key = pass.cacheKey;
        record.vertexCount = vertexCount;
        record.positionBuffer = pass.buffers.position;
        record.colorBuffer = pass.buffers.color;
        record.materialBuffer = pass.buffers.material;
        record.positionByteLength = positionByteLength;
        record.colorByteLength = colorByteLength;
        record.materialByteLength = materialByteLength;
      }
      return record.vertexCount;
    }
    uploadSceneWebGLBuffers(gl, arrayBuffer, pass.usage, pass.buffers.position, pass.buffers.color, pass.buffers.material, pass.positions, pass.colors, pass.materials);
    return vertexCount;
  }

  function uploadSceneWebGLBuffers(gl, arrayBuffer, usage, positionBuffer, colorBuffer, materialBuffer, positions, colors, materials) {
    gl.bindBuffer(arrayBuffer, positionBuffer);
    gl.bufferData(arrayBuffer, sceneTypedFloatArray(positions), usage);
    gl.bindBuffer(arrayBuffer, colorBuffer);
    gl.bufferData(arrayBuffer, sceneTypedFloatArray(colors), usage);
    gl.bindBuffer(arrayBuffer, materialBuffer);
    gl.bufferData(arrayBuffer, sceneTypedFloatArray(materials), usage);
  }

  function drawSceneWebGLLines(gl, arrayBuffer, floatType, linesMode, positionLocation, colorLocation, materialLocation, positionBuffer, colorBuffer, materialBuffer, vertexCount, positionSize) {
    drawSceneWebGLPrimitives(gl, arrayBuffer, floatType, linesMode, positionLocation, colorLocation, materialLocation, positionBuffer, colorBuffer, materialBuffer, vertexCount, positionSize);
  }

  function drawSceneWebGLPrimitives(gl, arrayBuffer, floatType, drawMode, positionLocation, colorLocation, materialLocation, positionBuffer, colorBuffer, materialBuffer, vertexCount, positionSize) {
    if (!vertexCount) return;
    gl.bindBuffer(arrayBuffer, positionBuffer);
    gl.enableVertexAttribArray(positionLocation);
    gl.vertexAttribPointer(positionLocation, positionSize, floatType, false, 0, 0);
    gl.bindBuffer(arrayBuffer, colorBuffer);
    gl.enableVertexAttribArray(colorLocation);
    gl.vertexAttribPointer(colorLocation, 4, floatType, false, 0, 0);
    gl.bindBuffer(arrayBuffer, materialBuffer);
    gl.enableVertexAttribArray(materialLocation);
    gl.vertexAttribPointer(materialLocation, 3, floatType, false, 0, 0);
    gl.drawArrays(drawMode, 0, vertexCount);
  }

  function applySceneWebGLBlend(gl, mode, stateCache) {
    if (stateCache && stateCache.blendMode === mode) {
      return;
    }
    if (stateCache) {
      stateCache.blendMode = mode;
    }
    const blendConst = typeof gl.BLEND === "number" ? gl.BLEND : 0x0BE2;
    if (mode !== "alpha" && mode !== "additive") {
      if (typeof gl.disable === "function") {
        gl.disable(blendConst);
      }
      return;
    }
    if (typeof gl.enable === "function") {
      gl.enable(blendConst);
    }
    if (typeof gl.blendFunc === "function") {
      const srcAlpha = typeof gl.SRC_ALPHA === "number" ? gl.SRC_ALPHA : 0x0302;
      const dst = mode === "alpha"
        ? (typeof gl.ONE_MINUS_SRC_ALPHA === "number" ? gl.ONE_MINUS_SRC_ALPHA : 0x0303)
        : (typeof gl.ONE === "number" ? gl.ONE : 1);
      gl.blendFunc(srcAlpha, dst);
    }
  }

  function applySceneWebGLDepth(gl, mode, stateCache) {
    if (stateCache && stateCache.depthMode === mode) {
      return;
    }
    if (stateCache) {
      stateCache.depthMode = mode;
    }
    const depthTest = typeof gl.DEPTH_TEST === "number" ? gl.DEPTH_TEST : 0x0B71;
    if (mode !== "opaque" && mode !== "translucent") {
      if (typeof gl.disable === "function") {
        gl.disable(depthTest);
      }
      return;
    }
    if (typeof gl.enable === "function") {
      gl.enable(depthTest);
    }
    if (typeof gl.depthFunc === "function") {
      gl.depthFunc(typeof gl.LEQUAL === "number" ? gl.LEQUAL : 0x0203);
    }
    if (typeof gl.depthMask === "function") {
      gl.depthMask(mode === "opaque");
    }
  }








  const SCENE_LEGACY_VERT_COMMON = [
    "uniform vec4 u_camera;",
    "uniform vec3 u_camera_rotation;",
    "uniform vec2 u_depth_range;",
    "uniform float u_aspect;",
    "uniform float u_camera_mode;",
    "uniform vec4 u_ortho;",
    "vec3 inverseRotatePoint(vec3 point, vec3 rotation) {",
    "  float sinZ = sin(-rotation.z), cosZ = cos(-rotation.z);",
    "  point = vec3(point.x * cosZ - point.y * sinZ, point.x * sinZ + point.y * cosZ, point.z);",
    "  float sinY = sin(-rotation.y), cosY = cos(-rotation.y);",
    "  point = vec3(point.x * cosY + point.z * sinY, point.y, -point.x * sinY + point.z * cosY);",
    "  float sinX = sin(-rotation.x), cosX = cos(-rotation.x);",
    "  return vec3(point.x, point.y * cosX - point.z * sinX, point.y * sinX + point.z * cosX);",
    "}",
    "vec4 projectLegacyLocal(vec3 delta) {",
    "  vec3 local = inverseRotatePoint(delta, u_camera_rotation);",
    "  float depth = -local.z;",
    "  float nearDepth = max(u_depth_range.x, 0.0001);",
    "  float farDepth = max(u_depth_range.y, nearDepth + 0.0001);",
    "  if (u_camera_mode > 0.5) {",
    "    float ox = ((local.x - u_ortho.x) / max(u_ortho.y - u_ortho.x, 0.0001)) * 2.0 - 1.0;",
    "    float oy = ((local.y - u_ortho.w) / max(u_ortho.z - u_ortho.w, 0.0001)) * 2.0 - 1.0;",
    "    float clipDepth = ((depth - nearDepth) / max(farDepth - nearDepth, 0.0001)) * 2.0 - 1.0;",
    "    return vec4(ox, oy, clipDepth, 1.0);",
    "  }",
    "  float focal = 1.0 / tan(radians(u_camera.w) * 0.5);",
    "  float rangeInv = 1.0 / (nearDepth - farDepth);",
    "  float clipZ = ((nearDepth + farDepth) * rangeInv) * local.z + (2.0 * nearDepth * farDepth * rangeInv);",
    "  return vec4(local.x * focal / max(u_aspect, 0.0001), local.y * focal, clipZ, depth);",
    "}",
    "vec4 projectLegacyPoint(vec3 world) { return projectLegacyLocal(vec3(world.x - u_camera.x, world.y - u_camera.y, world.z - u_camera.z)); }",
  ].join("\n");

  function linkSceneLegacyProgram(gl, vertexSource, fragmentSource, label, warn) {
    const vertexShader = createSceneShader(gl, gl.VERTEX_SHADER, vertexSource);
    const fragmentShader = createSceneShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    if (!vertexShader || !fragmentShader) return null;
    const parallelLink = typeof scenePBRLinkProgram === "function";
    const program = parallelLink ? scenePBRLinkProgram(gl, vertexShader, fragmentShader, label) : gl.createProgram();
    if (!program) return null;
    if (!parallelLink) {
      gl.attachShader(program, vertexShader);
      gl.attachShader(program, fragmentShader);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        console.warn(warn);
        return null;
      }
    }
    return { program, vertexShader, fragmentShader };
  }

  function createSceneWebGLProgram(gl) {
    const vertexSource = [
      "attribute vec3 a_position;",
      "attribute vec4 a_color;",
      "attribute vec3 a_material;",
      "uniform float u_use_perspective;",
      "varying vec4 v_color;",
      "varying vec3 v_material;",
      SCENE_LEGACY_VERT_COMMON,
      "void main() {",
      "  gl_Position = u_use_perspective > 0.5 ? projectLegacyLocal(vec3(a_position.x - u_camera.x, a_position.y - u_camera.y, a_position.z - u_camera.z)) : vec4(a_position.xy, 0.0, 1.0);",
      "  v_color = a_color;",
      "  v_material = a_material;",
      "}",
    ].join("\n");
    const fragmentSource = [
      "precision mediump float;",
      "varying vec4 v_color;",
      "varying vec3 v_material;",
      "void main() {",
      "  vec4 color = v_color;",
      "  float kind = floor(v_material.x + 0.5);",
      "  float emissive = max(v_material.y, 0.0);",
      "  float tone = clamp(v_material.z, 0.0, 1.0);",
      "  if (kind > 3.5) {",
      "    color.rgb *= mix(0.78, 1.0, tone);",
      "  } else if (kind > 2.5) {",
      "    color.rgb *= 1.0 + emissive * 0.75;",
      "  } else if (kind > 1.5) {",
      "    color.rgb = mix(color.rgb, vec3(0.92, 0.98, 1.0), 0.28 + tone * 0.16);",
      "    color.a *= 0.84;",
      "  } else if (kind > 0.5) {",
      "    color.rgb = mix(color.rgb, vec3(0.84, 0.94, 1.0), 0.18 + tone * 0.12);",
      "    color.a *= 0.9;",
      "  } else {",
      "    color.rgb *= mix(0.9, 1.0, tone);",
      "  }",
      "  gl_FragColor = vec4(clamp(color.rgb, 0.0, 1.0), clamp(color.a, 0.0, 1.0));",
      "}",
    ].join("\n");
    const linked = linkSceneLegacyProgram(gl, vertexSource, fragmentSource, "Scene3D lines", "[gosx] Scene3D WebGL link failed");
    return linked ? linked.program : null;
  }

  function createSceneWebGLSurfaceProgram(gl) {
    const vertexSource = [
      "attribute vec3 a_position;",
      "attribute vec2 a_uv;",
      "varying vec2 v_uv;",
      SCENE_LEGACY_VERT_COMMON,
      "void main() {",
      "  gl_Position = projectLegacyPoint(a_position);",
      "  v_uv = a_uv;",
      "}",
    ].join("\n");
    const fragmentSource = [
      "precision mediump float;",
      "varying vec2 v_uv;",
      "uniform sampler2D u_texture;",
      "uniform vec4 u_tint;",
      "uniform float u_emissive;",
      "uniform bool u_outputLinear;",
      "void main() {",
      "  vec4 sampleColor = texture2D(u_texture, v_uv);",
      "  vec3 rgb = sampleColor.rgb * u_tint.rgb;",
      "  if (u_outputLinear) rgb = mix(rgb / 12.92, pow((rgb + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), rgb));",
      "  rgb *= 1.0 + max(u_emissive, 0.0) * 0.5;",
      "  gl_FragColor = vec4(clamp(rgb, 0.0, 1.0), clamp(sampleColor.a * u_tint.a, 0.0, 1.0));",
      "}",
    ].join("\n");
    const linked = linkSceneLegacyProgram(gl, vertexSource, fragmentSource, "Scene3D surfaces", "[gosx] Scene3D WebGL surface link failed");
    return linked ? linked.program : null;
  }

  function createSceneShader(gl, type, source) {
    if (typeof scenePBRCompileShader === "function") return scenePBRCompileShader(gl, type, source);
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.warn("[gosx] Scene3D WebGL shader compile failed");
      return null;
    }
    return shader;
  }

  // ---- Thick line WebGL program (three.js Line2-style vertex expansion) ----
  //
  // gl.LINES respects only hairline widths on almost every driver. To honor
  // scene.LinesGeometry.Width on WebGL we expand each segment (A, B) into a
  // screen-space quad (4 vertices, 2 triangles) in the vertex shader and
  // offset each vertex perpendicular to the line's screen-space direction
  // by (side * width * 0.5) pixels.
  //
  // The projection math mirrors the legacy createSceneWebGLProgram path so
  // thick lines align exactly with whatever else the legacy world renderer
  // draws. u_viewport is the render target size in pixels (canvas.width /
  // canvas.height) and is used to convert a pixel-space offset back into
  // clip-space via multiplication by clip.w.
  function createSceneThickLineProgram(gl) {
    const vertexSource = [
      "attribute vec3 a_positionA;",
      "attribute vec3 a_positionB;",
      "attribute vec4 a_colorA;",
      "attribute vec4 a_colorB;",
      "attribute float a_side;",
      "attribute float a_endpoint;",
      "attribute float a_width;",
      "uniform vec2 u_viewport;",
      "varying vec4 v_color;",
      SCENE_LEGACY_VERT_COMMON,
      "void main() {",
      "  vec4 clipA = projectLegacyPoint(a_positionA);",
      "  vec4 clipB = projectLegacyPoint(a_positionB);",
      "  vec4 base = mix(clipA, clipB, a_endpoint);",
      "  vec2 ndcA = clipA.xy / max(clipA.w, 0.0001);",
      "  vec2 ndcB = clipB.xy / max(clipB.w, 0.0001);",
      "  vec2 dir = (ndcB - ndcA) * (u_viewport * 0.5);",
      "  float len = length(dir);",
      "  dir = len < 0.0001 ? vec2(1.0, 0.0) : dir / len;",
      "  vec2 normal = vec2(-dir.y, dir.x);",
      "  vec2 clipOffset = (normal * (a_side * a_width * 0.5) / max(u_viewport * 0.5, vec2(0.0001))) * base.w;",
      "  gl_Position = base + vec4(clipOffset, 0.0, 0.0);",
      "  v_color = mix(a_colorA, a_colorB, a_endpoint);",
      "}",
    ].join("\n");

    const fragmentSource = [
      "precision mediump float;",
      "varying vec4 v_color;",
      "void main() {",
      "  gl_FragColor = vec4(clamp(v_color.rgb, 0.0, 1.0), clamp(v_color.a, 0.0, 1.0));",
      "}",
    ].join("\n");

    const linked = linkSceneLegacyProgram(gl, vertexSource, fragmentSource, "Scene3D thick lines", "[gosx] Scene3D thick-line link failed");
    if (!linked) return null;
    const { program, vertexShader, fragmentShader } = linked;
    function finalize() {
      return {
        program,
        positionALocation: gl.getAttribLocation(program, "a_positionA"),
        positionBLocation: gl.getAttribLocation(program, "a_positionB"),
        colorALocation: gl.getAttribLocation(program, "a_colorA"),
        colorBLocation: gl.getAttribLocation(program, "a_colorB"),
        sideLocation: gl.getAttribLocation(program, "a_side"),
        endpointLocation: gl.getAttribLocation(program, "a_endpoint"),
        widthLocation: gl.getAttribLocation(program, "a_width"),
        cameraLocation: gl.getUniformLocation(program, "u_camera"),
        cameraRotationLocation: gl.getUniformLocation(program, "u_camera_rotation"),
        depthRangeLocation: gl.getUniformLocation(program, "u_depth_range"),
        aspectLocation: gl.getUniformLocation(program, "u_aspect"),
        viewportLocation: gl.getUniformLocation(program, "u_viewport"),
        cameraModeLocation: gl.getUniformLocation(program, "u_camera_mode"),
        orthoLocation: gl.getUniformLocation(program, "u_ortho"),
      };
    }
    return typeof scenePBRDeferredProgramInfo === "function"
      ? scenePBRDeferredProgramInfo(gl, program, finalize, { vertexShader, fragmentShader }) : finalize();
  }

  function createSceneThickLineBufferSet(gl) {
    return createSceneWebGLBufferMap(gl, ["positionA", "positionB", "colorA", "colorB", "side", "endpoint", "width", "opaqueIndex", "alphaIndex", "additiveIndex"]);
  }

  // Uploads the expanded vertex attributes once (shared across all passes)
  // and uploads each non-empty pass's index buffer. Index uploads are
  // clipped to the used length via subarray so a 16k-capacity scratch
  // running 128 opaque segments only pushes 768 u16s to the GPU, not 96k.
  function uploadSceneThickLineBuffers(gl, resources, scratch, segmentCount) {
    const buffers = resources.thickLineBuffers, ab = resources.arrayBuffer;
    const eb = typeof gl.ELEMENT_ARRAY_BUFFER === "number" ? gl.ELEMENT_ARRAY_BUFFER : 0x8893;
    const usedVerts = segmentCount * 4;
    for (const [bufKey, srcKey, stride] of [["positionA", "positionsA", 3], ["positionB", "positionsB", 3], ["colorA", "colorsA", 4], ["colorB", "colorsB", 4], ["side", "sides", 1], ["endpoint", "endpoints", 1], ["width", "widths", 1]]) {
      gl.bindBuffer(ab, buffers[bufKey]);
      gl.bufferData(ab, scratch[srcKey].subarray(0, usedVerts * (stride as number)), resources.dynamicDraw);
    }
    for (const [bufKey, srcKey, cntKey] of [["opaqueIndex", "opaqueIndices", "opaqueIndexCount"], ["alphaIndex", "alphaIndices", "alphaIndexCount"], ["additiveIndex", "additiveIndices", "additiveIndexCount"]]) {
      if (scratch[cntKey] > 0) {
        gl.bindBuffer(eb, buffers[bufKey]);
        gl.bufferData(eb, scratch[srcKey].subarray(0, scratch[cntKey]), resources.dynamicDraw);
      }
    }
  }

  function drawSceneThickLines(gl, bundle, canvas, resources) {
    const thickProgram = resources.thickLineProgram;
    if (!thickProgram || !thickProgram.program) {
      return false;
    }
    if (typeof scenePBRProgramReady === "function" && !scenePBRProgramReady(gl, thickProgram.program)) return false;
    const widths = bundle && bundle.worldLineWidths;
    const passes = bundle && bundle.worldLinePasses;
    const vertexCount = Math.floor(sceneNumber(bundle && bundle.worldVertexCount, 0));
    const segmentCount = Math.floor(vertexCount / 2);
    if (segmentCount <= 0 || !bundle.worldPositions || !bundle.worldColors) {
      return false;
    }
    // Overflow guard: Uint16 indices cap at 65535 → 16384 segments. Falling
    // back to the legacy gl.LINES path lets enormous scenes (particle field
    // fallback bundles) still render without a buffer overflow crash — they
    // just won't honor per-segment width past that cutoff.
    if (segmentCount > 16384) {
      return false;
    }

    const scratch = resources.thickLineScratch;
    const usedSegments = expandSceneThickLineIntoScratch(scratch, bundle.worldPositions, bundle.worldColors, widths, passes, segmentCount);
    uploadSceneThickLineBuffers(gl, resources, scratch, usedSegments);

    gl.useProgram(thickProgram.program);

    const camera = sceneRenderCamera(bundle && bundle.camera);
    applySceneLegacyCamera(gl, canvas, camera, thickProgram.cameraLocation, thickProgram.cameraRotationLocation, thickProgram.aspectLocation, thickProgram.cameraModeLocation, thickProgram.orthoLocation);
    if (thickProgram.depthRangeLocation && typeof gl.uniform2f === "function") {
      gl.uniform2f(thickProgram.depthRangeLocation, camera.near, camera.far);
    }
    if (thickProgram.viewportLocation && typeof gl.uniform2f === "function") {
      gl.uniform2f(thickProgram.viewportLocation, canvas.width, canvas.height);
    }

    const arrayBuffer = resources.arrayBuffer;
    const floatType = resources.floatType;
    const buffers = resources.thickLineBuffers;
    for (const [bufKey, locKey, size] of [["positionA", "positionALocation", 3], ["positionB", "positionBLocation", 3], ["colorA", "colorALocation", 4], ["colorB", "colorBLocation", 4], ["side", "sideLocation", 1], ["endpoint", "endpointLocation", 1], ["width", "widthLocation", 1]]) {
      gl.bindBuffer(arrayBuffer, buffers[bufKey]);
      gl.enableVertexAttribArray(thickProgram[locKey]);
      gl.vertexAttribPointer(thickProgram[locKey], size, floatType, false, 0, 0);
    }
    const elementArrayBuffer = typeof gl.ELEMENT_ARRAY_BUFFER === "number" ? gl.ELEMENT_ARRAY_BUFFER : 0x8893;
    const unsignedShort = typeof gl.UNSIGNED_SHORT === "number" ? gl.UNSIGNED_SHORT : 0x1403;
    for (const [depth, blend, cntKey, bufKey] of [["opaque", "opaque", "opaqueIndexCount", "opaqueIndex"], ["translucent", "alpha", "alphaIndexCount", "alphaIndex"], ["translucent", "additive", "additiveIndexCount", "additiveIndex"]]) {
      if (scratch[cntKey] > 0) {
        applySceneWebGLDepth(gl, depth, resources.stateCache);
        applySceneWebGLBlend(gl, blend, resources.stateCache);
        gl.bindBuffer(elementArrayBuffer, buffers[bufKey]);
        gl.drawElements(resources.trianglesMode, scratch[cntKey], unsignedShort, 0);
      }
    }
    return true;
  }

  // sceneBundleNeedsThickLines returns true when any world line segment has
  // an explicit width > 1 (LinesGeometry.Width was set on the Go side). False
  // preserves the legacy gl.LINES draw path so pre-v0.15.1 scenes render
  // unchanged on drivers that happily take hairline widths.
  function sceneBundleNeedsThickLines(bundle) {
    const widths = bundle && bundle.worldLineWidths;
    if (!widths || !widths.length) {
      return false;
    }
    for (let i = 0; i < widths.length; i += 1) {
      if (widths[i] > 1) {
        return true;
      }
    }
    return false;
  }

  // Republish the entry points the base scene3d chunk calls once this chunk
  // lands. 20b-scene-mount-webgl-chunk.js reads them through
  // window.__gosx_scene3d_api at call time, never lexically, because the base
  // chunk runs before this file exists.
  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    Object.assign(window.__gosx_scene3d_api, {
      createSceneWebGLRenderer: createSceneWebGLRenderer,
      createSceneWebGLProgram: createSceneWebGLProgram,
      createSceneWebGLResources: createSceneWebGLResources,
      disposeSceneWebGLRenderer: disposeSceneWebGLRenderer,
      renderSceneWebGLWorldBundle: renderSceneWebGLWorldBundle,
      sceneMeshMaterialArray: sceneMeshMaterialArray,
      createSceneThickLineScratch: createSceneThickLineScratch,
      expandSceneThickLineIntoScratch: expandSceneThickLineIntoScratch,
      sceneBundleNeedsThickLines: sceneBundleNeedsThickLines,
    });
  }
