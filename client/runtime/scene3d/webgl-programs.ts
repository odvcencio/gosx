  // Compiles and links the lit WebGL2 programs, and holds the joint palettes.
  function createScenePBRCustomProgram(gl: any, material: any) {
    const vertexSource = scenePBRBuildCustomVertexSource(material);
    const detail = Boolean(material?.detail), fragmentSource = scenePBRFragmentSourceForContext(gl, sceneWebGLSelenaSurfaceExtras(scenePBRBuildCustomFragmentSource(material), detail, material));
    return scenePBRCreateProgramInfo(gl, vertexSource, fragmentSource, "Custom PBR shader", function(program: any) {
      const attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent");
      const uniforms = scenePBRCacheBaseUniforms(gl, program);
      uniforms.customUniforms = scenePBRCustomUniformLocations(gl, program, material && material.customUniforms);
      return {
        attributes: attributes,
        uniforms: detail ? Object.assign(uniforms, { detail: gl.getUniformLocation(program, "u_detail[0]"), detailAtlas: gl.getUniformLocation(program, "u_detailAtlas") }) : uniforms,
      };
    });
  }

  // Compile the skinned PBR vertex shader with the same PBR fragment shader.
  // Returns a program object with cached attribute/uniform locations including
  // the joint matrix array and skin flag, or null on failure.
  function createScenePBRSkinnedProgram(gl: any, detail = false, variant: any = null) {
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : variant ? variant.fragment(SCENE_PBR_FRAGMENT_SOURCE) : SCENE_PBR_FRAGMENT_SOURCE;
    return scenePBRCreateProgramInfo(gl, variant ? variant.vertex(SCENE_PBR_SKINNED_VERTEX_SOURCE) : SCENE_PBR_SKINNED_VERTEX_SOURCE, scenePBRFragmentSourceForContext(gl, baseFrag), "Skinned PBR shader", function(program: any) {
      var attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent joints weights uv1 color0");
      var uniforms = Object.assign(scenePBRCacheBaseUniforms(gl, program), scenePBRUniformLocations(gl, program, "hasSkin jointTexture jointTexCount"), {
        jointMatrices: gl.getUniformLocation(program, "u_jointMatrices[0]"),
      });
      return { attributes, uniforms };
    });
  }

  // Compile the points vertex + fragment shaders and return a program object
  // with cached attribute/uniform locations, or null on failure.
  function createScenePointsProgram(gl: any) {
    return scenePBRCreateShaderProgram(gl, SCENE_POINTS_VERTEX_SOURCE, SCENE_POINTS_FRAGMENT_SOURCE, "Points shader", function(program: any, vertexShader: any, fragmentShader: any) {
      return scenePointsProgramInfo(gl, program, vertexShader, fragmentShader);
    });
  }

  function scenePointsProgramInfo(gl: WebGL2RenderingContext, program: WebGLProgram, vertexShader: WebGLShader, fragmentShader: WebGLShader) {

    var attributes = scenePBRProgramLocations(gl, program, "position size color", true);

    var uniforms = scenePBRUniformLocations(gl, program, "viewMatrix projectionMatrix modelMatrix defaultSize defaultColor hasPerVertexColor hasPerVertexSize sizeAttenuation pointStyle viewportHeight minPixelSize maxPixelSize opacity hasFog fogDensity fogColor");

    return {
      program: program,
      vertexShader: vertexShader,
      fragmentShader: fragmentShader,
      attributes: attributes,
      uniforms: uniforms,
    };
  }

  // Compile the instanced PBR vertex shader with the shared PBR fragment shader.
  // Returns a program object with cached attribute/uniform locations, or null.
  function createScenePBRInstancedProgram(gl: any, crowd = false, detail = false, lobeMaps = false, variant: any = SCENE_PBR_NO_VARIANT) {
    var warmed = crowd && !detail && !lobeMaps && variant === SCENE_PBR_NO_VARIANT ? scenePBRTakeInitialProgram(gl, "crowd") : null;
    if (warmed === false) return null;
    if (warmed) return scenePBRFinalizeInstancedProgram(gl, warmed, true);
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : SCENE_PBR_FRAGMENT_SOURCE;
    const frag = scenePBRFragmentSourceForContext(gl, variant.fragment(typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(baseFrag, lobeMaps) : baseFrag));
    return scenePBRCreateShaderProgram(gl, variant.vertex(crowd ? SCENE_PBR_CROWD_VERTEX_SOURCE : SCENE_PBR_INSTANCED_VERTEX_SOURCE), frag, "Instanced PBR shader", (program: any, vertexShader: any, fragmentShader: any) =>
      scenePBRFinalizeInstancedProgram(gl, { program, vertexShader, fragmentShader }, crowd));
  }

  function scenePBRFinalizeInstancedProgram(gl: any, linked: any, crowd: any) {
    var g = (n: string) => gl.getAttribLocation(linked.program, n);
    var attributes = { ...scenePBRProgramLocations(gl, linked.program, "position normal uv tangent instanceMatrix", true), joints: crowd ? g("a_joints") : -1, weights: crowd ? g("a_weights") : -1, pose: crowd ? g("a_pose") : -1, instanceColor: g("a_instanceColor") };
    var uniforms = Object.assign(scenePBRCacheBaseUniforms(gl, linked.program), crowd ? scenePBRUniformLocations(gl, linked.program, "crowdAtlas crowdParent crowdCut") : { crowdAtlas: null, crowdParent: null, crowdCut: null }, { hasInstanceColor: gl.getUniformLocation(linked.program, "u_hasInstanceColor") });
    return { program: linked.program, vertexShader: linked.vertexShader, fragmentShader: linked.fragmentShader, attributes, uniforms };
  }

  // Crowd-motion shaders join the shared parallel queue on first use.
  const SCENE_PBR_NO_VARIANT = { vertex: (source: string) => source, fragment: (source: string) => source };
  function createScenePBRCrowdMotionProgram(gl: any, detail = false, lobeMaps = false, variant: any = SCENE_PBR_NO_VARIANT) {
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : SCENE_PBR_FRAGMENT_SOURCE;
    const frag = scenePBRFragmentSourceForContext(gl, variant.fragment(typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(baseFrag, lobeMaps) : baseFrag));
    return scenePBRCreateProgramInfo(gl, variant.vertex(SCENE_PBR_CROWD_MOTION_VERTEX_SOURCE), frag, "Crowd motion PBR shader", function(program: any) {
      var attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent joints weights motionPrevPos motionPrevRot motionPrevScale tPrev motionNextPos motionNextRot motionNextScale tNext animState instanceColor");
      var uniforms = Object.assign(scenePBRCacheBaseUniforms(gl, program), scenePBRUniformLocations(gl, program, "hasInstanceColor crowdAtlas crowdClipTable now motionExtrapolationSeconds crowdParent crowdCut"));
      return { attributes, uniforms };
    });
  }

  // Initial WebGL2 programs are submitted together while model assets are
  // already hydrating. KHR_parallel_shader_compile lets the driver work
  // without a synchronous LINK_STATUS fence on the main thread. The existing
  // factories consume these records after completion, preserving their
  // renderer and disposal contracts. Browsers without the extension keep
  // the synchronous path.
  const scenePBRInitialPrograms = new WeakMap();

  function scenePBRCreateShaderProgram(gl: any, vertex: string, fragment: string, label: string, initialize: any) {
    const vertexShader = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vertex);
    if (!vertexShader) return null;
    const fragmentShader = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, fragment);
    if (!fragmentShader) { gl.deleteShader(vertexShader); return null; }
    const program = scenePBRLinkProgram(gl, vertexShader, fragmentShader, label);
    if (!program) return null;
    return scenePBRDeferredProgramInfo(gl, program, function() {
      return initialize(program, vertexShader, fragmentShader);
    }, { vertexShader, fragmentShader });
  }

  // Joint palette texture shared by every skinned draw on this context.
  // Rigs above SCENE_UNIFORM_SKIN_JOINTS joints upload their matrices here
  // (4 RGBA32F texels per matrix on one row) instead of the uniform array.
  var sceneJointPalettes = new WeakMap(); if (typeof window !== "undefined") { window.__gosx_scene3d_asset_ext = window.__gosx_scene3d_asset_ext || {}; window.__gosx_scene3d_asset_ext.uv1 = window.__gosx_scene3d_asset_ext.uv1 || {}; }
  function sceneUploadJointPalette(gl: any, locs: any, matrices: any, jointCount: any) {
    var jointPalette = sceneJointPalettes.get(gl);
    if (!locs.jointTexture || !locs.jointTexCount) return false;
    if (jointCount > SCENE_MAX_SKIN_JOINTS) {
      if (!jointPalette || !jointPalette.warned) {
        jointPalette = jointPalette || { texture: null, width: 0, unit: 0, warned: false };
        sceneJointPalettes.set(gl, jointPalette);
        jointPalette.warned = true;
        console.warn("[gosx] skin>" + SCENE_MAX_SKIN_JOINTS + " joints (" + jointCount + ")");
      }
      jointCount = SCENE_MAX_SKIN_JOINTS;
    }
    var width = jointCount * 4;
    if (!jointPalette) { jointPalette = { texture: null, width: 0, unit: 0, warned: false }; sceneJointPalettes.set(gl, jointPalette); }
    var unit = jointPalette.maxUnit !== undefined ? jointPalette.maxUnit : (jointPalette.maxUnit = Math.floor(sceneNumber(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS), 0)) - 1);
    var fragmentUnits = jointPalette.fragUnits !== undefined ? jointPalette.fragUnits : (jointPalette.fragUnits = Math.floor(sceneNumber(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS), 0)));
    if (unit < fragmentUnits || unit < 1 || width > (jointPalette.maxTexSize !== undefined ? jointPalette.maxTexSize : (jointPalette.maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE)))) return false;
    var previousActive = gl.TEXTURE0;
    var previousFlip = false;
    gl.activeTexture(gl.TEXTURE0 + unit);
    try {
      if (!jointPalette.texture) {
        jointPalette.texture = gl.createTexture();
        if (!jointPalette.texture) return false;
        gl.bindTexture(gl.TEXTURE_2D, jointPalette.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      } else {
        gl.bindTexture(gl.TEXTURE_2D, jointPalette.texture);
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      var data = matrices.length === jointCount * 16 ? matrices : matrices.subarray(0, jointCount * 16);
      if (jointPalette.width < width) {
        // Grow to the largest palette seen; smaller rigs reuse the texture.
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, 1, 0, gl.RGBA, gl.FLOAT, data);
        jointPalette.width = width;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, 1, gl.RGBA, gl.FLOAT, data);
      }
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, Boolean(previousFlip));
      gl.activeTexture(previousActive);
    }
    gl.uniform1i(locs.jointTexture, unit);
    gl.uniform1i(locs.jointTexCount, jointCount);
    return true;
  }

  function sceneDisposeJointPalette(gl: any) {
    var jointPalette = sceneJointPalettes.get(gl);
    if (jointPalette && jointPalette.texture) gl.deleteTexture(jointPalette.texture);
    sceneJointPalettes.delete(gl);
  }

  // locs carries the program's cached skin uniform locations:
  // jointMatrices (array), jointTexture and jointTexCount.
  function sceneUploadSkinJoints(gl: any, locs: any, skin: any) {
    var matrices = skin && skin.jointMatrices;
    var location = locs && locs.jointMatrices;
    var total = matrices ? Math.floor(matrices.length / 16) : 0;
    if (!location || !total) return;
    if (total > SCENE_UNIFORM_SKIN_JOINTS && sceneUploadJointPalette(gl, locs, matrices, total)) return;
    if (locs.jointTexCount) gl.uniform1i(locs.jointTexCount, 0);
    var length = Math.min(total, SCENE_UNIFORM_SKIN_JOINTS) * 16;
    var upload = matrices;
    if (matrices.length !== length) {
      var views = skin._jointMatrixUploadViews || (skin._jointMatrixUploadViews = Object.create(null));
      var cached = views[length];
      if (!cached || cached.source !== matrices) cached = views[length] = { source: matrices, view: matrices.subarray(0, length) };
      upload = cached.view;
    }
    gl.uniformMatrix4fv(location, false, upload);
  }

  function scenePBRAttributeLocations(gl: any, program: any, names: string) { return scenePBRProgramLocations(gl, program, names, true); }
  function scenePBRUniformLocations(gl: any, program: any, specs: string) { return scenePBRProgramLocations(gl, program, specs); }

  function scenePBRSubmitInitialProgram(gl: any, vertexSource: any, fragmentSource: any, label: any) {
    let vertexShader = null;
    let fragmentShader = null;
    let program = null;
    try {
      vertexShader = gl.createShader(gl.VERTEX_SHADER);
      fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
      if (!vertexShader || !fragmentShader) throw new Error("shader allocation failed");
      gl.shaderSource(vertexShader, vertexSource);
      const screen = (globalThis as any).__gosx_scene3d_screen_fx_api;
      gl.shaderSource(fragmentShader, screen?.source(fragmentSource) ?? fragmentSource);
      gl.compileShader(vertexShader);
      gl.compileShader(fragmentShader);
      program = gl.createProgram();
      if (!program) throw new Error("program allocation failed");
      gl.attachShader(program, vertexShader);
      gl.attachShader(program, fragmentShader);
      gl.linkProgram(program);
      screen?.track(gl, program);
      return { program, vertexShader, fragmentShader, label, disposed: false, screen };
    } catch (_error) {
      if (program) gl.deleteProgram(program);
      if (vertexShader) gl.deleteShader(vertexShader);
      if (fragmentShader) gl.deleteShader(fragmentShader);
      return null;
    }
  }

  function scenePBRDisposeInitialProgram(gl: any, record: any) {
    if (!record || record.disposed) return;
    record.disposed = true;
    try { gl.deleteProgram(record.program); } catch (_error) {}
    try { gl.deleteShader(record.vertexShader); } catch (_error) {}
    try { gl.deleteShader(record.fragmentShader); } catch (_error) {}
  }

  function scenePBRValidateInitialProgram(gl: any, record: any) {
    if (!record || record.disposed) return false;
    try {
      if (gl.getProgramParameter(record.program, gl.LINK_STATUS)) return true;
      const vertexOK = gl.getShaderParameter(record.vertexShader, gl.COMPILE_STATUS);
      const fragmentOK = gl.getShaderParameter(record.fragmentShader, gl.COMPILE_STATUS);
      console.warn("[gosx] " + record.label + " link fail:", gl.getProgramInfoLog(record.program));
      if (!vertexOK) console.warn("[gosx] PBR VS compile fail:", gl.getShaderInfoLog(record.vertexShader));
      if (!fragmentOK) console.warn("[gosx] PBR FS compile fail:", gl.getShaderInfoLog(record.fragmentShader));
    } catch (_error) {
      // Context loss and driver exceptions are handled like a failed link. The
      // established synchronous factory will retry on a current context.
    }
    scenePBRDisposeInitialProgram(gl, record);
    return false;
  }

  function scenePBRInitialOwnerCurrent(gl: any, state: any) {
    try { return state.isCurrent() && !(typeof gl.isContextLost === "function" && gl.isContextLost()); }
    catch (_error) { return false; }
  }

  function scenePBRTakeInitialProgram(gl: any, key: any) {
    const state = scenePBRInitialPrograms.get(gl);
    if (!state || state.status !== "ready" || !state[key]) return null;
    if (!scenePBRInitialOwnerCurrent(gl, state)) {
      discardScenePBRInitialPrograms(gl, state);
      return false;
    }
    const record = state[key];
    state[key] = null;
    if (!state.base && !state.crowd) scenePBRInitialPrograms.delete(gl);
    // screen-fx.ts arrived after this program was built: build one with its outputs.
    if (record.screen !== (globalThis as any).__gosx_scene3d_screen_fx_api) { scenePBRDisposeInitialProgram(gl, record); return null; }
    return record;
  }

  function scenePBRInitialProgramOwner(gl: any) {
    const state = scenePBRInitialPrograms.get(gl);
    return state && state.status === "ready" ? state : null;
  }

  function scenePBRRequestFrame(callback: FrameRequestCallback) {
    const motionScheduler = typeof window !== "undefined" && window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
    if (motionScheduler && typeof motionScheduler.request === "function" && typeof motionScheduler.cancel === "function") {
      const id = motionScheduler.request(callback);
      return { cancel: function() { motionScheduler.cancel(id); } };
    }
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(callback);
      return { cancel: function() { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id); } };
    }
    return null;
  }

  function scenePBRClearInitialPoll(state: any) {
    if (!state) return;
    if (state.frame != null) state.frame.cancel();
    if (state.timer != null && typeof clearTimeout === "function") {
      clearTimeout(state.timer);
    }
    state.frame = null;
    state.timer = null;
  }

  function scenePBRFinishInitialPrograms(gl: any, state: any, value: any) {
    if (!state || state.settled) return;
    state.settled = true;
    scenePBRClearInitialPoll(state);
    if (!value) {
      if (scenePBRInitialPrograms.get(gl) === state) scenePBRInitialPrograms.delete(gl);
      scenePBRDisposeInitialProgram(gl, state.base); scenePBRDisposeInitialProgram(gl, state.crowd); state.base = state.crowd = null;
    }
    state.resolve(value ? state : null);
  }

  function discardScenePBRInitialPrograms(gl: any, expectedOwner?: any) {
    const state = scenePBRInitialPrograms.get(gl);
    // Omitted owner is the one intentional unconditional operation used when a
    // new preparation supersedes the current generation. A supplied null or
    // stale owner must never erase another renderer's newer preparation.
    if (!state || arguments.length > 1 && (!expectedOwner || state !== expectedOwner)) return;
    scenePBRInitialPrograms.delete(gl);
    if (state.status === "pending") {
      scenePBRFinishInitialPrograms(gl, state, false);
      return;
    }
    scenePBRClearInitialPoll(state);
    scenePBRDisposeInitialProgram(gl, state.base); scenePBRDisposeInitialProgram(gl, state.crowd); state.base = state.crowd = null;
  }

  function scenePBRDisposeInitialOwner(gl: any, owner: any) {
    if (!owner) return;
    discardScenePBRInitialPrograms(gl, owner);
    const records = Array.isArray(owner.records) ? owner.records : [];
    for (const record of records) scenePBRDisposeInitialProgram(gl, record);
    owner.records = [];
  }

  function prepareScenePBRInitialPrograms(gl: any, options: any) {
    let extension: any = null;
    try {
      extension = gl && typeof gl.getExtension === "function"
        ? gl.getExtension("KHR_parallel_shader_compile")
        : null;
    } catch (_error) {
      extension = null;
    }
    if (!extension || typeof extension.COMPLETION_STATUS_KHR !== "number") {
      return Promise.resolve(false);
    }
    const opts = options || {};
    const isCurrent = typeof opts.isCurrent === "function" ? opts.isCurrent : function() { return true; };
    // One preparation owns one context generation. Superseding it immediately
    // settles and releases both pending and completed-but-unconsumed records.
    discardScenePBRInitialPrograms(gl);
    let fragmentSource = "";
    try {
      fragmentSource = scenePBRFragmentSourceForContext(gl, SCENE_PBR_FRAGMENT_SOURCE);
    } catch (_error) {
      return Promise.resolve(false);
    }
    const base = scenePBRSubmitInitialProgram(
      gl,
      SCENE_PBR_VERTEX_SOURCE,
      fragmentSource,
      "PBR shader",
    );
    const crowd = opts.crowd === true
      ? scenePBRSubmitInitialProgram(
          gl,
          SCENE_PBR_CROWD_VERTEX_SOURCE,
          fragmentSource,
          "Crowd PBR shader",
        )
      : null;
    const records = [base, crowd].filter(Boolean);
    if (!base || opts.crowd === true && !crowd) {
      for (const record of records) scenePBRDisposeInitialProgram(gl, record);
      return Promise.resolve(false);
    }
    const startedAt = sceneWebGLNow();
    return new Promise(function(resolve) {
      const state: any = {
        status: "pending",
        base,
        crowd,
        isCurrent,
        frame: null,
        timer: null,
        settled: false,
        resolve,
      };
      state.records = records;
      (base as any).initialProgramOwner = state;
      if (crowd) (crowd as any).initialProgramOwner = state;
      scenePBRInitialPrograms.set(gl, state);
      function cancel() {
        scenePBRFinishInitialPrograms(gl, state, false);
      }
      function schedulePoll() {
        // Hidden documents may stop delivering animation frames. Keep a short
        // timeout sibling so owner cancellation and the bounded deadline still
        // release GL objects even when rendering is throttled.
        let fired = false;
        function run() {
          if (fired || state.settled) return;
          fired = true;
          scenePBRClearInitialPoll(state);
          poll();
        }
        state.frame = scenePBRRequestFrame(run);
        if (typeof setTimeout === "function") state.timer = setTimeout(run, 50);
        if (state.frame == null && state.timer == null) cancel();
      }
      function poll() {
        if (state.settled || scenePBRInitialPrograms.get(gl) !== state) return;
        if (!scenePBRInitialOwnerCurrent(gl, state)) {
          cancel();
          return;
        }
        const now = sceneWebGLNow();
        if (now - startedAt > 8000) {
          cancel();
          return;
        }
        try {
          for (const record of records) {
            if (!gl.getProgramParameter(record!.program, extension.COMPLETION_STATUS_KHR)) {
              schedulePoll();
              return;
            }
          }
        } catch (_error) {
          cancel();
          return;
        }
        const validBase = scenePBRValidateInitialProgram(gl, base);
        const validCrowd = crowd ? scenePBRValidateInitialProgram(gl, crowd) : false;
        if (!scenePBRInitialOwnerCurrent(gl, state) || !validBase || scenePBRInitialPrograms.get(gl) !== state) {
          cancel();
          return;
        }
        if (crowd && !validCrowd) state.crowd = null;
        state.status = "ready";
        scenePBRFinishInitialPrograms(gl, state, true);
      }
      poll();
    });
  }

  // Index keys by their source strings before encoding them. A frame may build
  // fresh material profiles, so material identity cannot guard this cache.
  // The weak owner is the renderer's program cache, not a global shader registry.
  var scenePBRAuthoredProgramKeys = new WeakMap();
  function scenePBRAuthoredProgramKey(programCache: any, vertex: any, fragment: any, layoutKey: string, skinned = false) {
    let vertices = scenePBRAuthoredProgramKeys.get(programCache);
    if (!vertices || programCache.size === 0) {
      vertices = new Map();
      scenePBRAuthoredProgramKeys.set(programCache, vertices);
    }
    let fragments = vertices.get(vertex);
    if (!fragments) vertices.set(vertex, fragments = new Map());
    let layouts = fragments.get(fragment);
    if (!layouts) fragments.set(fragment, layouts = new Map());
    const variant = skinned ? layoutKey + "::skinned" : layoutKey;
    let key = layouts.get(variant);
    if (key === undefined) {
      const sources = JSON.stringify([vertex, fragment]);
      key = sources.slice(0, -1) + "," + layoutKey + "]" + (skinned ? "::skinned" : "");
      layouts.set(variant, key);
    }
    return key;
  }

  function scenePBREnsureCustomProgram(gl: WebGL2RenderingContext, customProgramCache: any, material: any) {
    if (!scenePBRHasCustomHooks(material)) {
      return null;
    }
    // Programs depend on authored code and uniform declarations, not values.
    // Dynamic uniforms are uploaded for each draw without recompilation.
    const key = scenePBRAuthoredProgramKey(customProgramCache, material.customVertex || "", material.customFragment || "",
      JSON.stringify(scenePBRCustomUniformDeclarations(material.customUniforms)) + Boolean(material.detail) + (typeof sceneWebGLMaterialHasPBRLobeMaps === "function" && sceneWebGLMaterialHasPBRLobeMaps(material)));
    const cached = customProgramCache.get(key);
    if (cached) {
      return cached.failed || scenePBRProgramFailed(cached.program.program) ? null : cached.program;
    }
    const customProgram = createScenePBRCustomProgram(gl, material);
    customProgramCache.set(key, customProgram ? { program: customProgram } : { failed: true });
    // The console warning and the render-truth counter both live at the DRAW
    // site (drawPBRObjectList) rather than here. A cached failure returns
    // early on every later frame, so counting here would report the
    // substitution once and then read a healthy zero for the rest of the
    // session while the wrong material kept reaching the framebuffer.
    return customProgram;
  }

  function scenePBREnsureSelenaProgram(gl: WebGL2RenderingContext, selenaProgramCache: any, material: any, skinned: any, selective = false) {
    if (!sceneSelenaIsMaterial(material)) {
      return null;
    }
    // Match the WebGPU path: uniform values belong to per-draw bindings.
    // The material key includes values and would leak a program per frame.
    // Skinned draws compile a distinct program variant (augmented vertex
    // source — see scenePBRSelenaSkinAugmentVertex), so it's cached under
    // its own key: the same material can back both static and skinned
    // objects across a scene.
    const key = scenePBRAuthoredProgramKey(selenaProgramCache, material.customVertex || "",
      selective ? material.specularFragmentGLSL : material.customFragment || "",
      JSON.stringify(sceneSelenaMaterialLayout(material)), !!skinned);
    const cached = selenaProgramCache.get(key);
    if (cached) {
      return cached.failed || scenePBRProgramFailed(cached.program.program) ? null : cached.program;
    }
    const selenaProgram = createSceneSelenaProgram(gl, material, skinned, selective);
    selenaProgramCache.set(key, selenaProgram ? { program: selenaProgram } : { failed: true });
    // Reported at the draw site — see ensureCustomProgram's note.
    return selenaProgram;
  }

  type ScenePBRPreparationHooks = {
    [key: string]: any;
    textureCache: Map<any, any> | null;
    placeholder: WebGLTexture | null;
    postProcessor: any;
  };

  function scenePBRPreparationBundle(bundle: any, frameMeta: any, mount: any) {
    // The chain the frame will draw: screen transmission and lens glare add passes the scene does not list.
    const authored = bundle.postEffects || [], transmits = sceneTransmissionSettings(frameMeta, mount).screen && sceneTransmissionPresent(bundle);
    const effects = sceneWebGLScreenChain(sceneTransmissionEffects(authored, bundle.environment, transmits ? null : bundle), bundle.environment);
    return effects === authored ? bundle : Object.create(bundle, { postEffects: { value: effects } }); // every frame: do not copy the bundle
  }

  function scenePBRPrepareBundlePrograms(gl: WebGL2RenderingContext, bundle: any, hooks: any) {
    const materialsToPrepare = bundle.materials || [];
    for (const obj of bundle.meshObjects || []) {
      if (!obj) continue;
      const material = materialsToPrepare[obj.materialIndex] || null, skinned = objectIsSkinned(obj);
      const selena = hooks.ensureSelenaProgram(material, skinned);
      if (!selena) { hooks.ensureSelenaSurface?.(material, skinned); if (skinned) hooks.ensureSkinnedProgram(); else hooks.ensureCustomProgram(material); }
    }
    if ((bundle.instancedMeshes || []).length) { hooks.ensureInstancedProgram(); if (hooks.ensureSelenaSurface) for (const inst of bundle.instancedMeshes) if (inst && materialsToPrepare[inst.materialIndex]) hooks.ensureSelenaSurface(materialsToPrepare[inst.materialIndex], "instanced"); }
    for (const [i, entry] of (bundle.points || []).entries()) {
      const authored = hooks.ensurePointsAuthoredGLProgram(entry, entry.id || "points-" + i);
      if (!authored) hooks.ensurePointsProgram();
    }
    for (const [i, entry] of (bundle.computeParticles || []).entries()) {
      if (!entry || typeof entry !== "object") continue;
      const authored = hooks.ensurePointsAuthoredGLProgram({
        customVertex: entry.renderVertex,
        customFragment: entry.renderFragment,
      }, entry.id || "scene-compute-points-" + i);
      if (!authored) hooks.ensurePointsProgram();
    }
    if (bundle.environment && bundle.environment.sky && !hooks.skyResources.renderer) {
      hooks.skyResources.renderer = createSceneSkyWebGLRenderer(gl, hooks.textureCache, hooks.placeholder);
    }
    if (bundle.postEffects?.length || scenePBRPostCanvasAntialiasFallback.has(gl)) {
      if (!hooks.postProcessor) {
        hooks.postProcessor = sceneWebGLInitPostProcessor(gl, hooks, createScenePostProcessor);
        // A suppressed frame may draw FXAA, and the first one comes when the device is already over budget.
        if (scenePBRSuppressedFXAA(gl, true)) hooks.postProcessor.preparePrograms(scenePBRCanvasFXAAEffects);
      }
      if (bundle.postEffects?.length) hooks.postProcessor.preparePrograms(bundle.postEffects);
    }
  }

  function scenePBRPrepareBatchPrograms(gl: WebGL2RenderingContext, batches: any, programs: any) {
    for (const batch of batches.values()) {
      if (batch.motion) { programs.prepareCrowdMotionShaders(); continue; }
      if (batch.atlas) {
        if (!programs.crowdProgram) programs.crowdProgram = createScenePBRInstancedProgram(gl, true);
        if (!programs.crowdShadowProgram) programs.crowdShadowProgram = createSceneShadowProgram(gl, true, true);
        continue;
      }
      if (batch.count <= 1) continue;
      programs.ensureInstancedProgram();
      if (!programs.rigidShadowProgram && !programs.rigidShadowProgramFailed) programs.rigidShadowProgram = createSceneShadowProgram(gl, true, false);
    }
    return programs;
  }

  function scenePBRPreparePostPrograms(gl: WebGL2RenderingContext, effects: any, programs: any, customPostPrograms: any, reportFailure: any, blitProg: any) {
    for (const effect of effects || []) {
      switch (effect.kind) {
        case SCENE_POST_TONE_MAPPING: scenePBRGetPostProgram(gl, programs, "toneMapping", SCENE_POST_TONEMAPPING_SOURCE); break;
        case SCENE_POST_BLOOM:
          scenePBRGetPostProgram(gl, programs, "bloomBright", SCENE_POST_BLOOM_BRIGHT_SOURCE);
          scenePBRGetPostProgram(gl, programs, "bloomBlur", SCENE_POST_BLUR_SOURCE);
          scenePBRGetPostProgram(gl, programs, "bloomComposite", SCENE_POST_BLOOM_COMPOSITE_SOURCE); break;
        case SCENE_POST_VIGNETTE: scenePBRGetPostProgram(gl, programs, "vignette", SCENE_POST_VIGNETTE_SOURCE); break;
        case SCENE_POST_COLOR_GRADE: scenePBRGetPostProgram(gl, programs, "colorGrade", SCENE_POST_COLORGRADE_SOURCE); break;
        case SCENE_POST_SSAO: scenePBRGetPostProgram(gl, programs, "ssao", SCENE_POST_SSAO_SOURCE); break;
        case "sharpen": scenePBRGetPostProgram(gl, programs, "sharpen", sceneWebGLPostfxRCASSource()); break;
        case SCENE_POST_DOF: scenePBRGetPostProgram(gl, programs, "dof", sceneWebGLPostfxDOFSource()); break;
        case SCENE_POST_FXAA: scenePBRGetPostProgram(gl, programs, "fxaa", SCENE_POST_FXAA_SOURCE); break;
        case SCENE_POST_CUSTOM_POST: {
          const name = effect.name || "custom", vertex = typeof effect.vertexGLSL === "string" ? effect.vertexGLSL.trim() : "", fragment = typeof effect.fragmentGLSL === "string" ? effect.fragmentGLSL.trim() : "";
          const cacheKey = name + "\x00" + vertex + "\x00" + fragment;
          if (!(cacheKey in customPostPrograms) && vertex && fragment && !(customPostPrograms[cacheKey] = createSceneCustomPostProgram(gl, vertex, fragment))) reportFailure(cacheKey);
          break;
        }
      }
    }
    return effects?.length && !blitProg ? createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE) : blitProg;
  }

  function scenePBRGetPostProgram(gl: WebGL2RenderingContext, programs: any, name: any, fragmentSource: any) {
    if (programs[name]) return scenePBRUsableProgramInfo(programs[name]);
    const program = createScenePostProgram(gl, fragmentSource);
    if (program) programs[name] = program;
    return program;
  }

  function scenePBRUsableProgramInfo(info: any) {
    return info && !scenePBRProgramFailed(info.program) ? info : null;
  }

  function scenePBRFrameProgramsReady(gl: WebGL2RenderingContext, program: WebGLProgram) {
    return !scenePBRProgramsPending(gl) && scenePBRProgramReady(gl, program);
  }

  function scenePBRWaterDrawUnavailable(gl: WebGL2RenderingContext, disposed: boolean, pool: any, surface: any) {
    return disposed || scenePBRProgramsPending(gl) || !scenePBRProgramReady(gl, pool) || !scenePBRProgramReady(gl, surface);
  }

  function scenePBRPassReady(gl: WebGL2RenderingContext, pass: any) {
    return Boolean(pass && scenePBRProgramReady(gl, pass.program));
  }

  function scenePBRReportCustomPostFailure(name: string, failures: Record<string, boolean>, truth: any) {
    if (failures[name]) return;
    console.warn("[gosx] custom post pass '" + name + "' (WebGL2) compile/link failed; falling back to identity.");
    truth.record("post-compile-failed", "webgl customPost " + name);
    failures[name] = true;
  }

  function scenePBRCustomPostPassReady(gl: WebGL2RenderingContext, pass: any, name: string, reportFailure: (name: string) => void) {
    if (pass && scenePBRProgramFailed(pass.program)) reportFailure(name);
    return scenePBRPassReady(gl, pass);
  }

  function scenePBRShaderFailureReason(program: any, other?: any) { return scenePBRProgramFailed(program) || scenePBRProgramFailed(other) ? "webgl-shader-failed" : ""; }
  // Location queries wait for completion to avoid synchronizing the driver.
  const scenePBRCompileContexts = new WeakMap();
  const scenePBRProgramStates = new WeakMap();

  function scenePBRCompileContext(gl: WebGL2RenderingContext) {
    let state = scenePBRCompileContexts.get(gl);
    if (state) return state;
    let extension = null;
    try { extension = gl.getExtension("KHR_parallel_shader_compile"); } catch (_error) {}
    state = { extension: extension && typeof extension.COMPLETION_STATUS_KHR === "number" ? extension : null,
      pending: new Set(), frame: null, disposed: false, total: 0, failed: 0 };
    scenePBRCompileContexts.set(gl, state);
    return state;
  }

  function scenePBRProgramReady(gl: WebGL2RenderingContext, program: WebGLProgram | null) {
    if (!program) return false;
    const record = scenePBRProgramStates.get(program);
    return !record || record.status === "ready";
  }

  function scenePBRProgramFailed(program: WebGLProgram) {
    const record = program && scenePBRProgramStates.get(program);
    return Boolean(record && record.status === "failed");
  }

  function scenePBRProgramsPending(gl: WebGL2RenderingContext) {
    const state = scenePBRCompileContexts.get(gl);
    return Boolean(state && state.pending.size);
  }

  function scenePBRWhenProgramReady(gl: WebGL2RenderingContext, program: WebGLProgram, initialize: any) {
    const record = scenePBRProgramStates.get(program);
    if (!record || record.status === "ready") { initialize(); return; }
    if (record.status === "pending") record.programInitializers.push(initialize);
  }

  function scenePBRDeferredProgramInfo(gl: WebGL2RenderingContext, program: WebGLProgram, initialize: any, shaders: any) {
    if (scenePBRProgramReady(gl, program)) return initialize();
    const result = Object.assign({ program: program, attributes: {}, uniforms: {} }, shaders || {});
    scenePBRWhenProgramReady(gl, program, function() {
      const info = initialize();
      if (!info) { scenePBRProgramStates.get(program).status = "failed"; return; }
      // Preserve objects captured by the renderer before linking completed.
      if (info.attributes) Object.assign(result.attributes, info.attributes);
      if (info.uniforms) Object.assign(result.uniforms, info.uniforms);
      Object.assign(result, info, { attributes: result.attributes, uniforms: result.uniforms });
    });
    return result;
  }

  function scenePBRPollPrograms(gl: WebGL2RenderingContext, state: any) {
    state.frame = null;
    if (state.disposed) return;
    const lost = typeof gl.isContextLost === "function" && gl.isContextLost();
    for (const record of state.pending) {
      try {
        if (!lost && !gl.getProgramParameter(record.program, state.extension.COMPLETION_STATUS_KHR)) continue;
        record.status = !lost && gl.getProgramParameter(record.program, gl.LINK_STATUS) ? "ready" : "failed";
        if (record.status === "failed") state.failed++;
        if (record.status === "ready") {
          for (const initialize of record.programInitializers) initialize();
        } else {
          if (!lost) console.warn("[gosx] " + record.label + " program link failed:", gl.getProgramInfoLog(record.program));
          gl.deleteProgram(record.program); gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
        }
      } catch (_) {
        record.status = "failed";
        gl.deleteProgram(record.program); gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
      }
      record.programInitializers = [];
      state.pending.delete(record);
    }
    if (state.pending.size) scenePBRScheduleProgramPoll(gl, state);
    else if (gl.canvas && typeof gl.canvas.dispatchEvent === "function" && typeof Event === "function") gl.canvas.dispatchEvent(new Event("gosx:scene3d:program-ready", { bubbles: true }));
  }

  function scenePBRScheduleProgramPoll(gl: WebGL2RenderingContext, state: any) {
    if (state.frame || state.disposed) return;
    state.frame = scenePBRRequestFrame(() => scenePBRPollPrograms(gl, state));
    if (!state.frame && typeof setTimeout === "function") {
      const timer = setTimeout(() => scenePBRPollPrograms(gl, state), 16);
      state.frame = { cancel: () => clearTimeout(timer) };
    }
  }

  function scenePBRDisposeProgramQueue(gl: WebGL2RenderingContext) {
    const state = scenePBRCompileContexts.get(gl);
    if (!state) return;
    state.disposed = true;
    state.frame?.cancel();
    for (const record of state.pending) {
      record.status = "failed"; record.programInitializers = [];
      gl.deleteProgram(record.program); gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
    }
    state.pending.clear();
    scenePBRCompileContexts.delete(gl);
  }

  function scenePBRProgramLocations(gl: WebGL2RenderingContext, program: WebGLProgram, names: string, attributes = false): Record<string, any> {
    const locations: Record<string, any> = {};
    const arrays: string[] = [];
    for (const name of names.split(" ")) {
      if (name[0] === "*") { const key = name.slice(1); locations[key] = []; arrays.push(key); }
      else locations[name] = attributes ? gl.getAttribLocation(program, "a_" + name) : gl.getUniformLocation(program, "u_" + name);
    }
    for (let i = 0; i < 8 && arrays.length; i++) {
      for (const name of arrays) locations[name].push(gl.getUniformLocation(program, "u_" + name + "[" + i + "]"));
    }
    return locations;
  }

  function scenePBRBuildProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string, label: string) {
    const ubo: any = typeof sceneWebGLInjectUBOSources === "function" ? (sceneWebGLInjectUBOSources as any)(gl, vertexSource, fragmentSource) : null; if (ubo) { vertexSource = ubo.vertexSource; fragmentSource = ubo.fragmentSource; } const vertexShader = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vertexSource);
    if (!vertexShader) return null;
    const fragmentShader = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    if (!fragmentShader) { gl.deleteShader(vertexShader); return null; }
    const program = scenePBRLinkProgram(gl, vertexShader, fragmentShader, label);
    return program ? { program, vertexShader, fragmentShader } : null;
  }

  function scenePBRCreateProgramInfo(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string, label: string, initialize: (program: WebGLProgram, shaders: { vertexShader: WebGLShader; fragmentShader: WebGLShader }) => any) {
    const compiled = scenePBRBuildProgram(gl, vertexSource, fragmentSource, label);
    if (!compiled) return null;
    function finishProgram() {
      const info = initialize(compiled!.program, compiled!);
      return info ? Object.assign({}, compiled, info) : null;
    }
    return scenePBRDeferredProgramInfo(gl, compiled.program, finishProgram, compiled);
  }

  function scenePBRCompileShader(gl: WebGL2RenderingContext, type: number, source: string) {
    const shader = gl.createShader(type); if (!shader) return null; // the context is lost
    gl.shaderSource(shader, type === gl.FRAGMENT_SHADER ? (globalThis as any).__gosx_scene3d_screen_fx_api?.source(source) ?? source : source);
    gl.compileShader(shader);
    if (!scenePBRCompileContext(gl).extension && !gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const label = type === gl.VERTEX_SHADER ? "vertex" : "fragment";
      console.warn("[gosx] PBR " + label + " shader compile failed:", gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  // Link a vertex and fragment shader into a program, with error logging.
  // Returns the linked program or null on failure (cleans up shaders on error).
  function scenePBRLinkProgram(gl: WebGL2RenderingContext, vertexShader: WebGLShader | null, fragmentShader: WebGLShader | null, label: string) {
    const program = vertexShader && fragmentShader && gl.createProgram(); if (!program) return null;
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program); (globalThis as any).__gosx_scene3d_screen_fx_api?.track(gl, program);
    const queue = scenePBRCompileContext(gl); queue.total++; // shaderPrograms() counts every link
    if (queue.extension) {
      const record = { program, vertexShader, fragmentShader, label, status: "pending", programInitializers: [] as Array<() => void> };
      scenePBRProgramStates.set(program, record);
      queue.pending.add(record);
      scenePBRScheduleProgramPoll(gl, queue);
      return program;
    }
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      queue.failed++; console.warn("[gosx] " + label + " program link failed:", gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      gl.deleteShader(vertexShader);
      gl.deleteShader(fragmentShader);
      return null;
    }
    return program;
  }
