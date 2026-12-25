  // ===========================================================================
  // A2: WebGL2 water RENDER passes (pool + object + surface).
  //
  // Companion to the A1 sim driver above. Given a lowered WaterSystemIR entry
  // (carrying the selena *GLES render shaders + shaderDescriptors) and a live
  // sim driver, this draws a depth-tested water scene each frame:
  //   1. pool  — procedural box (floor + 4 walls), tile + caustic + shadow.
  //   2. object — analytic floating sphere/cube via the object-material program.
  //   3. surface (above) — procedural grid VTF-displaced by the state height,
  //      Fresnel reflection (sky cube) + refraction + water tint.
  // The WebGPU render path (16a-scene-webgpu.js) is the behavioral reference for
  // draw order (pool -> object -> surface, depthCompare less-equal) and camera.
  // ===========================================================================

  // Parse a "#rrggbb" / "#rgb" hex string to a normalized [r,g,b] triple.
  function sceneWaterRenderHexColor(value: any, fallback: any) {
    var fb = fallback || [0.5, 0.7, 0.9];
    if (typeof value !== "string") return fb.slice();
    var s = value.trim();
    if (s.charAt(0) === "#") s = s.slice(1);
    if (s.length === 3) s = s.replace(/./g, "$&$&");
    if (s.length < 6) return fb.slice();
    var rgb = [0, 2, 4].map(function(offset) { return parseInt(s.slice(offset, offset + 2), 16) / 255; });
    return rgb.every(Number.isFinite) ? rgb : fb.slice();
  }

  // A 1x1 RGBA texture (used for the caustic + shadow stubs and as the
  // image-load placeholder for the tile texture).
  function sceneWaterRenderSolidTexture(gl: any, r: any, g: any, b: any, a: any) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([r & 255, g & 255, b & 255, a & 255]));
    scenePBRTextureParameters(gl, gl.LINEAR, gl.REPEAT);
    return tex;
  }

  // Allocate an RGBA8 color render target (texture + FBO) for the caustics and
  // object-shadow render-to-texture passes. LINEAR/CLAMP so the pool + surface
  // can project-sample it without wrap artifacts. Returns null when the FBO is
  // incomplete so the caller can fall back to the solid stub.
  function sceneWaterRenderCreateColorTarget(gl: any, size: any) {
    return sceneWaterCreateStateTarget(gl, size, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
  }
  function sceneWaterRenderCreateColorDepthTarget(gl: any, size: any) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    scenePBRTextureParameters(gl, gl.LINEAR);
    var depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, size, size);
    var fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    var status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteTexture(tex);
      gl.deleteRenderbuffer(depth);
      gl.deleteFramebuffer(fbo);
      return null;
    }
    return { tex: tex, depth: depth, fbo: fbo, size: size };
  }

  // Find the live world-space mesh for the active water object inside a render
  // bundle. The scene core bakes every mesh object's world-space triangle soup
  // into bundle.worldMeshPositions / worldMeshUVs (non-indexed), with each
  // bundle.meshObjects entry carrying a vertexOffset / vertexCount window into
  // them. We match the active object by id (float-duck / float-torus), falling
  // back to the first visible mesh carrying a model material. Returns
  // { positions, uvs, count, id, texture } (typed sub-arrays) or null.
  function sceneWaterRenderFindBundleMesh(bundle: any, targetID: any) {
    if (!bundle) return null;
    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : null;
    var worldPos = bundle.worldMeshPositions;
    var worldUV = bundle.worldMeshUVs;
    var worldNormal = bundle.worldMeshNormals;
    if (!objects || !objects.length || !worldPos || !worldUV) return null;
    var chosen = null;
    for (var i = 0; i < objects.length; i++) {
      var o = objects[i];
      if (!o) continue;
      var count = Math.floor(sceneWaterNum(o.vertexCount, 0));
      var offset = Math.floor(sceneWaterNum(o.vertexOffset, 0));
      if (count <= 0 || offset < 0) continue;
      var id = String(o.id || "");
      if (targetID && (id === targetID || id.indexOf(targetID + ":") === 0 || id.indexOf(targetID + "-prim") === 0)) {
        chosen = { obj: o, offset: offset, count: count, id: id };
        break;
      }
      if (!chosen) chosen = { obj: o, offset: offset, count: count, id: id };
    }
    if (!chosen) return null;
    var start = chosen.offset * 3;
    var endP = start + chosen.count * 3;
    var startUV = chosen.offset * 2;
    var endUV = startUV + chosen.count * 2;
    if (endP > worldPos.length || endUV > worldUV.length) return null;
    var positions = worldPos instanceof Float32Array
      ? worldPos.subarray(start, endP)
      : new Float32Array(worldPos.slice(start, endP));
    var uvs = worldUV instanceof Float32Array
      ? worldUV.subarray(startUV, endUV)
      : new Float32Array(worldUV.slice(startUV, endUV));
    // Normals are baked world-space, same order/stride as positions (see
    // 10-runtime-scene-core.js: worldMeshPositions/worldMeshNormals/worldMeshUVs
    // are pushed together per vertex). Optional/defensive: a bundle lacking
    // worldMeshNormals (or a length mismatch) falls back to null and the
    // caller (refreshMeshUpload) uses a safe non-NaN default normal.
    var normals = null;
    if (worldNormal && endP <= worldNormal.length) {
      normals = worldNormal instanceof Float32Array
        ? worldNormal.subarray(start, endP)
        : new Float32Array(worldNormal.slice(start, endP));
    }
    return {
      positions: positions, normals: normals, uvs: uvs, count: chosen.count,
      id: chosen.id, texture: chosen.obj && chosen.obj.texture || "",
    };
  }

  function sceneWaterRenderObjectColor(bundle: any, targetID: any, fallback: any) {
    var objects = bundle && bundle.meshObjects || [];
    for (var i = 0; i < objects.length; i++) {
      var object = objects[i], id = String(object && object.id || "");
      if (!targetID || !(id === targetID || id.indexOf(targetID + ":") === 0 || id.indexOf(targetID + "-prim") === 0)) continue;
      var material = bundle.materials && bundle.materials[object.materialIndex];
      var color = material && material.customUniforms && material.customUniforms.baseColor;
      if (Array.isArray(color) && color.length >= 4) return color;
    }
    return fallback;
  }
  // Map the active water object to its bundle mesh id (WebGPU parity).
  function sceneWaterRenderActiveMeshID(activeObject: any, objectSubtype: any, objectKind: any) {
    var a = String(activeObject || "").trim().toLowerCase();
    var s = String(objectSubtype || "").trim().toLowerCase();
    if (s.indexOf("duck") >= 0 || a.indexOf("duck") >= 0) return "float-duck";
    if (s.indexOf("torus") >= 0 || a.indexOf("torus") >= 0) return "float-torus";
    if (a.indexOf("sphere") >= 0) return "float-sphere";
    if (a.indexOf("cube") >= 0 || a.indexOf("box") >= 0) return "float-cube";
    return "";
  }

  // Load a 2D texture from a URL. Returns a texture immediately (1x1 grey
  // placeholder) and uploads the decoded image when it arrives.
  function sceneWaterRenderLoad2D(gl: any, url: any) {
    var tex = sceneWaterRenderSolidTexture(gl, 128, 128, 128, 255);
    if (!url || typeof Image === "undefined") return tex;
    var img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = function() {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      var w = img.width, h = img.height;
      if ((w & (w - 1)) === 0 && (h & (h - 1)) === 0) {
        gl.generateMipmap(gl.TEXTURE_2D);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
    };
    img.src = url;
    return tex;
  }

  // Resolve the 6 cube-map face URLs from a base, mirroring the WebGPU path's
  // convention (no -Y image; +Y is reused for both poles).
  function sceneWaterRenderCubeFaceURLs(value: any) {
    var base = typeof value === "string" ? value.trim() : "";
    if (!base) return null;
    if (base.indexOf("{face}") >= 0) {
      return ["xpos", "xneg", "ypos", "ypos", "zpos", "zneg"].map(function(f) { return base.replace("{face}", f); });
    }
    if (base.charAt(base.length - 1) !== "/") base += "/";
    return ["xpos.jpg", "xneg.jpg", "ypos.jpg", "ypos.jpg", "zpos.jpg", "zneg.jpg"].map(function(f) { return base + f; });
  }

  // Load a cube texture from a base URL. Returns a texture immediately (a
  // bluish 1x1-per-face placeholder) and uploads each decoded face as it loads.
  function sceneWaterRenderLoadCube(gl: any, value: any) {
    var faceTargets = [
      gl.TEXTURE_CUBE_MAP_POSITIVE_X, gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
      gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y,
      gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_NEGATIVE_Z,
    ];
    var placeholders = [
      [150, 190, 210], [110, 155, 180], [190, 220, 232],
      [190, 220, 232], [125, 170, 195], [90, 135, 165],
    ];
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
    for (var i = 0; i < 6; i++) {
      var c = placeholders[i];
      gl.texImage2D(faceTargets[i], 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
        new Uint8Array([c[0], c[1], c[2], 255]));
    }
    scenePBRTextureParameters(gl, gl.LINEAR, gl.CLAMP_TO_EDGE, gl.TEXTURE_CUBE_MAP);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    var urls = sceneWaterRenderCubeFaceURLs(value);
    if (!urls || typeof Image === "undefined") return tex;
    for (var f = 0; f < 6; f++) {
      (function(target, url) {
        var img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = function() {
          gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        };
        img.src = url;
      })(faceTargets[f], urls[f]);
    }
    return tex;
  }

  // Set every uniform-block field named in a render descriptor from a values
  // map. Handles mat4/mat3, float, vec2/3/4, and fixed-size vec arrays.
  function sceneWaterRenderSetUniforms(gl: any, program: any, descriptor: any, values: any) {
    sceneWaterSetBlockFields(gl, program, descriptor, values, false);
  }

  // The 65-point trefoil torus-knot polyline surface.sel's SDF sphere-trace
  // reads via `context { knot : array<vec4,65> }`. Pure constant (function of
  // the loop index only — the shader used to rebuild it per FRAGMENT, ~260
  // transcendentals plus a 1040-byte dynamically indexed private array), so it
  // is computed once and cached module-level; the renderer uploads it a single
  // time per linked surface program (GL uniform values persist per program).
  // Formula is byte-identical to the old in-shader loop.
  var sceneWaterKnotUniformCache: any;
  function sceneWaterKnotUniformArray() {
    var out = sceneWaterKnotUniformCache;
    if (!out) {
      // .w of every element stays 0 (Float32Array zero-init), matching the
      // old vec4f(..., 0.0) fourth component.
      sceneWaterKnotUniformCache = out = new Float32Array(65 * 4);
      for (var ki = 0; ki <= 64; ki++) {
        var theta = ki / 64.0 * 6.283185307;
        var rad = 0.17 * (2.0 + Math.cos(3.0 * theta)) * 0.5;
        var offset = ki * 4;
        out[offset] = rad * Math.cos(2.0 * theta);
        out[offset + 1] = -0.17 * Math.sin(3.0 * theta) * 0.5;
        out[offset + 2] = rad * Math.sin(2.0 * theta);
      }
    }
    return out;
  }

  // Bind an ordered list of samplers to sequential texture units and point each
  // GLSL sampler uniform at its unit. list entries: {name, target, tex}.
  function sceneWaterRenderBindSamplers(gl: any, program: any, list: any) {
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(b.target, b.tex);
      var loc = sceneWaterUniformLocation(gl, program, b.name);
      if (loc) gl.uniform1i(loc, i);
    }
  }

  // The sampler-uniform name carrying the ping-pong state for one render pass.
  // A constant (0,1,0) normal repeated `count` times: the safe fallback used
  // when a mesh soup lookup can't produce real per-vertex normals (see
  // refreshMeshUpload). Matches the pre-fix flat-shading "up" vector so a
  // missing-data edge case degrades to the old flat look instead of NaN.
  function sceneWaterRenderConstantUpNormals(count: any) {
    var out = new Float32Array(Math.max(0, count) * 3);
    for (var i = 0; i < out.length; i += 3) {
      out[i] = 0; out[i + 1] = 1; out[i + 2] = 0;
    }
    return out;
  }

  function sceneWaterRenderStateUniform(descriptor: any) {
    var states = descriptor && Array.isArray(descriptor.states) ? descriptor.states : [];
    if (states[0] && states[0].gl && states[0].gl.uniform) return states[0].gl.uniform;
    return "stateTex";
  }

  // The object-material GLES fragment samples the live heightfield via the `uv`
  // varying (stateAt(vUv)) and decides "submerged" from worldPos.y. The WebGPU
  // sibling samples the water at the fragment's WORLD xz instead, so we bake the
  // mesh uv as the pool's water-UV (worldXZ -> [0,1]) — this aligns the caustic
  // boost + submerged test with the object's actual footprint instead of the raw
  // parametric uv, which is what makes the object read as a lit solid (not a flat
  // cyan blob sampling the wrong cell).
  function sceneWaterRenderWaterUV(x: any, z: any, poolWidth: any, poolLength: any) {
    var duw = Math.max(poolWidth * 2, 0.001);
    var dul = Math.max(poolLength * 2, 0.001);
    var u = (x / duw) + 0.5;
    var v = (z / dul) + 0.5;
    return [Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v))];
  }

  function sceneWaterBindMeshAttr(gl: any, program: any, name: any, size: any, buf: any, data: any, usage: any) {
    var loc = gl.getAttribLocation(program, name);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    if (loc >= 0) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0); }
    return buf;
  }

  // Upload a baked position(vec3)+uv(vec2) indexed mesh and return its VAO.
  function sceneWaterRenderUploadMesh(gl: any, program: any, positions: any, normals: any, uvs: any, indices: any) {
    var vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    var posBuf = sceneWaterBindMeshAttr(gl, program, "position", 3, gl.createBuffer(), new Float32Array(positions), gl.STATIC_DRAW);
    var normalBuf = sceneWaterBindMeshAttr(gl, program, "normal", 3, gl.createBuffer(), new Float32Array(normals), gl.STATIC_DRAW);
    var uvBuf = sceneWaterBindMeshAttr(gl, program, "uv", 2, gl.createBuffer(), new Float32Array(uvs), gl.STATIC_DRAW);
    var idxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao: vao, count: indices.length, buffers: [posBuf, normalBuf, uvBuf, idxBuf] };
  }

  // Generate a UV-sphere mesh with world-space positions baked in (center +
  // radius * unit). The object-material vertex shader passes `position` straight
  // through as worldPos, so positions must already be in world space. A sphere's
  // normal is just the normalized center->vertex direction, i.e. the same unit
  // vector (nx, ny, nz) used to place the vertex, so it is baked world-space too
  // (mirrors the WebGPU/generic-PBR convention: normalMatrix is always identity
  // there because normals reach the shader already in world space).
  function sceneWaterRenderBuildSphere(gl: any, program: any, center: any, radius: any, poolWidth: any, poolLength: any, segments: any, rings: any) {
    segments = segments || 32;
    rings = rings || 24;
    var positions = [];
    var normals = [];
    var uvs = [];
    for (var y = 0; y <= rings; y++) {
      var v = y / rings;
      var phi = v * Math.PI;
      for (var x = 0; x <= segments; x++) {
        var u = x / segments;
        var theta = u * Math.PI * 2;
        var nx = Math.sin(phi) * Math.cos(theta);
        var ny = Math.cos(phi);
        var nz = Math.sin(phi) * Math.sin(theta);
        var wx = center[0] + nx * radius;
        var wy = center[1] + ny * radius;
        var wz = center[2] + nz * radius;
        positions.push(wx, wy, wz);
        normals.push(nx, ny, nz);
        var wuv = sceneWaterRenderWaterUV(wx, wz, poolWidth, poolLength);
        uvs.push(wuv[0], wuv[1]);
      }
    }
    var indices = [];
    var stride = segments + 1;
    for (var ry = 0; ry < rings; ry++) {
      for (var rx = 0; rx < segments; rx++) {
        var a = ry * stride + rx;
        var b = a + stride;
        indices.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
    return sceneWaterRenderUploadMesh(gl, program, positions, normals, uvs, indices);
  }

  // Generate an axis-aligned box mesh with world-space positions baked in
  // (center +/- half on each axis). Used for objectKind == cube so the floating
  // object is a real box, not the sphere approximation. uv is baked as the pool
  // water-UV like the sphere so the submerged + caustic logic matches.
  function sceneWaterRenderBuildBox(gl: any, program: any, center: any, half: any, poolWidth: any, poolLength: any) {
    var hx = Math.max(half[0], 0.001), hy = Math.max(half[1], 0.001), hz = Math.max(half[2], 0.001);
    var cx = center[0], cy = center[1], cz = center[2];
    var faces = [[0, 2, 3, 1, 0, 0, -1], [4, 5, 7, 6, 0, 0, 1], [0, 4, 6, 2, -1, 0, 0], [1, 3, 7, 5, 1, 0, 0], [2, 6, 7, 3, 0, 1, 0], [0, 1, 5, 4, 0, -1, 0]];
    var positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
    for (const f of faces) {
      var base = positions.length / 3;
      for (var k = 0; k < 4; k++) {
        var ci = f[k], px = cx + (ci & 1 ? hx : -hx), py = cy + (ci & 2 ? hy : -hy), pz = cz + (ci & 4 ? hz : -hz);
        positions.push(px, py, pz); normals.push(f[4], f[5], f[6]);
        var wuv = sceneWaterRenderWaterUV(px, pz, poolWidth, poolLength); uvs.push(wuv[0], wuv[1]);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    return sceneWaterRenderUploadMesh(gl, program, positions, normals, uvs, indices);
  }

  // Map an objectKind string to the float the render shaders expect:
  // none=0, sphere=1, cube=2, compound=3 (mirrors the WebGPU path).
  function sceneWaterRenderObjectKind(entry: any) {
    var raw = entry && (entry.objectKind || entry.activeObject) || "";
    var v = String(raw).trim().toLowerCase();
    if (!v || v === "none") return 0;
    if (v.indexOf("sphere") >= 0 || v.indexOf("ball") >= 0) return 1;
    if (v.indexOf("cube") >= 0 || v.indexOf("box") >= 0) return 2;
    return 3;
  }

  // Mirrors sceneWaterPoolShapeRounded in 16a-scene-webgpu.js verbatim: true
  // iff entry.poolShape selects the rounded-corner pool variant that pool.sel's
  // `if (poolShape > 0.5 && cornerRadius > 0.0001)` vertex() branch models.
  function sceneWaterPoolShapeRounded(entry: any) {
    if (!entry || typeof entry.poolShape !== "string") return false;
    var value = entry.poolShape.trim().toLowerCase();
    return value === "rounded box" || value === "rounded" || value === "roundbox";
  }

  // createSceneWaterRendererWebGL: a self-contained WebGL2 renderer for the
  // water demo, used only by the temporary force-WebGL verification hook (A2).
  // It owns the sim driver, render programs, textures and a sphere mesh, and
  // exposes the standard renderer interface (kind/render/dispose) the mount
  // drives. Returns null when the float sim or required render programs are
  // unavailable, so the caller can fall back to the normal renderer path.
  function sceneWaterDeletePrograms(gl: any, progs: any) {
    for (var i = 0; i < progs.length; i++) if (progs[i]) gl.deleteProgram(progs[i]);
  }

  function createSceneWaterRendererWebGL(gl: any, canvas: any, entry: any) {
    if (!gl || !entry) return null;
    var sim = createSceneWaterSimWebGL(gl, entry)!; // the functions below run only past this null check
    if (!sim) return null;

    var descriptors = entry.shaderDescriptors && typeof entry.shaderDescriptors === "object"
      ? entry.shaderDescriptors : {};

    function compile(vsSrc: any, fsSrc: any, label: any) {
      if (!vsSrc || !fsSrc) return null;
      // selena's GLES emitter now declares `precision highp float;` for fragment
      // stages, matching the ES 3.00 vertex default (highp), so the shared
      // uniforms (mvp, poolWidth, ...) agree in precision across stages and the
      // program links without the earlier mediump->highp fragment rewrite.
      var compiled = scenePBRBuildProgram(gl, vsSrc, fsSrc, label);
      if (!compiled) return null;
      gl.deleteShader(compiled.vertexShader); gl.deleteShader(compiled.fragmentShader);
      return compiled.program;
    }

    const [poolProgram, surfaceProgram, objectProgram, duckProgram, causticsProgram, shadowProgram] = [
      ["poolVertexGLES", "poolFragmentGLES", "Water pool"],
      ["surfaceVertexGLES", "surfaceFragmentGLES", "Water surface"],
      ["objectMaterialVertexGLES", "objectMaterialFragmentGLES", "Water object"],
      ["duckMaterialVertexGLES", "duckMaterialFragmentGLES", "Water duck"],
      ["causticsVertexGLES", "causticsFragmentGLES", "Water caustics"],
      ["objectShadowVertexGLES", "objectShadowFragmentGLES", "Water object shadow"],
    ].map(([vk, fk, lbl]) => compile(entry[vk], entry[fk], lbl));
    var compoundShadowProgram = compile(entry.compoundShadowVertexGLES, entry.compoundShadowFragmentGLES, "Water compound shadow");
    if (!poolProgram || !surfaceProgram) {
      sim.dispose();
      if (compoundShadowProgram) gl.deleteProgram(compoundShadowProgram);
      sceneWaterDeletePrograms(gl, [poolProgram, surfaceProgram, objectProgram, duckProgram, causticsProgram, shadowProgram]);
      return null;
    }

    const [poolDesc, surfaceDesc, objectDesc, duckDesc, causticsDesc, shadowDesc, compoundShadowDesc] =
      ["pool", "surface", "objectMaterial", "duckMaterial", "caustics", "objectShadow", "compoundShadow"].map(function(k) { return sceneWaterParseDescriptor(descriptors[k]); });

    // The torus-knot polyline context array is a pure constant, so upload it
    // ONCE per linked surface program instead of per frame (uniform values
    // persist on the program object; sceneWaterRenderSetUniforms skips every
    // field the values map doesn't name, so only knot[0..64] is written here).
    scenePBRWhenProgramReady(gl, surfaceProgram, function() {
      gl.useProgram(surfaceProgram);
      sceneWaterRenderSetUniforms(gl, surfaceProgram, surfaceDesc, { knot: sceneWaterKnotUniformArray() });
      gl.useProgram(null);
    });

    // Pool dims / optics from the entry.
    var poolWidth = sceneWaterNum(entry.poolWidth, 1);
    var poolLength = sceneWaterNum(entry.poolLength, 1);
    var poolHeight = sceneWaterNum(entry.poolHeight, 1);

    // Rounded-corner pool wiring: mirrors 16a-scene-webgpu.js's
    // sceneWaterUniformData/drawWaterPoolEntries pairing exactly.
    // The maximum radius derives from the live pool dimensions in drawFrame,
    // matching the WebGPU path's system.waterCornerRadius derivation.
    //
    // The rounded flag / clamped uniform value / draw-call vertex count are
    // deliberately NOT captured here from `entry` -- they are recomputed
    // every drawFrame() from the live bundle entry (see the live* locals
    // near liveEntry below), because `entry` is only a renderer-creation-time
    // snapshot: a runtime poolShape/cornerRadius change from the control form
    // (e.g. switching to "Rounded Box") lands in the bundle's
    // waterSystems[0], never mutates this captured object in place. This
    // mirrors drawFrame's pre-existing liveEntry/liveKindNum pattern used for
    // runtime object-selection changes, and WebGPU's drawWaterPoolEntries,
    // which reads `system.entry` fresh every pass for the identical reason.
    // Geometry sizes. The box pool is 5 faces (floor + 4 walls) * 6 vertices;
    // the rounded pool is pool.sel's 44*3 floor-fan + 44*6 wall-strip = 44*9
    // (see livePoolVertexCount in drawFrame for the live per-frame pick).
    var authoredSurfaceResolution = Math.max(2, Math.min(512,
      Math.floor(sceneWaterNum(entry.surfaceResolution, sim.resolution)) || sim.resolution));
    function waterSurfaceGridProfile(cap: any) {
      var resolution = Math.max(2, Math.min(cap, authoredSurfaceResolution));
      var cells = resolution - 1;
      return { resolution: resolution, vertexCount: cells * cells * 6 };
    }
    // Surface grids are procedural (gl_VertexID), so caching is just the exact
    // resolution/count pair; quality changes allocate no geometry buffers.
    var surfaceGridProfiles = Object.create(null);
    function cachedWaterSurfaceGrid(cap: any) {
      var requested = Math.max(2, Math.min(authoredSurfaceResolution,
        Math.floor(sceneWaterNum(cap, authoredSurfaceResolution))));
      var key = String(requested);
      if (!surfaceGridProfiles[key]) surfaceGridProfiles[key] = waterSurfaceGridProfile(requested);
      return surfaceGridProfiles[key];
    }
    var activeSurfaceGrid = cachedWaterSurfaceGrid(authoredSurfaceResolution);
    var gridResolution = activeSurfaceGrid.resolution;
    var surfaceVertexCount = activeSurfaceGrid.vertexCount;
    var emptyVAO = gl.createVertexArray();

    var objectCenter = [sceneWaterNum(entry.objectX, 0), sceneWaterNum(entry.objectY, -0.5), sceneWaterNum(entry.objectZ, 0)];
    var objectHalf = [sceneWaterNum(entry.objectHalfSizeX, 0), sceneWaterNum(entry.objectHalfSizeY, 0), sceneWaterNum(entry.objectHalfSizeZ, 0)];
    var objectRadius = sceneWaterNum(entry.objectRadius, 0.25);
    var identity3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    var identity4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    // Textures: real tile + sky cube. Caustics + object-shadow are rendered to
    // their own RTTs each frame (sizes mirror the WebGPU path: caustics =
    // causticsResolution, shadow = objectShadowResolution). The solid stubs
    // remain as the fallback when the RTT or its program is unavailable.
    var tileTex = sceneWaterRenderLoad2D(gl, entry.tileTexture);
    var skyTex = sceneWaterRenderLoadCube(gl, entry.cubeMap);
    var causticStub = sceneWaterRenderSolidTexture(gl, 14, 16, 18, 255); // ~0.06 grey
    var shadowStub = sceneWaterRenderSolidTexture(gl, 0, 0, 0, 255);     // 0 => no shadow

    // Authored values are the immutable upper bound for every adaptive tier.
    const clampRes = (v: any, minV = 64, maxV = 2048, def = 512) => Math.max(minV, Math.min(maxV, Math.floor(sceneWaterNum(v, def)) || def));
    var authoredCausticsSize = clampRes(entry.causticsResolution);
    var authoredShadowSize = clampRes(entry.objectShadowResolution);
    var authoredObjectTextureSize = clampRes(entry.objectTextureResolution);
    var authoredObjectTexturePixelBudget = clampRes(entry.objectTexturePixelBudget, 3, 1e9, authoredObjectTextureSize * authoredObjectTextureSize * 3);
    var waterQuality = "full";
    var causticsSize = authoredCausticsSize;
    var shadowSize = authoredShadowSize;
    // Defer quality-dependent RTT allocation until the first frame supplies its
    // quality contract. This avoids allocating authored/full targets only to
    // replace them immediately when the initial requested tier is balanced.
    var causticsTarget: any = null;
    // One shared shadow RTT: either shadowProgram (sphere/cube) or
    // compoundShadowProgram (compound) renders into it per frame — the pool
    // pass only ever samples the single "shadowTexture" result.
    var shadowTarget: any = null;
    // Compound-shadow proxy-sphere uniform scratch: vec4(offsetX, offsetY,
    // offsetZ, radius) per sphere, raw world units matching the objectCenterX/Z
    // convention this renderer already uses for the analytic shadow pass (see
    // liveCenter below) — NOT the WebGPU path's poolWidth/poolLength-normalized
    // storage-buffer convention. Capped to the compound-shadow.sel array<vec4,32>.
    var COMPOUND_SHADOW_MAX_SPHERES = 32;
    var compoundShadowSpheres = new Float32Array(COMPOUND_SHADOW_MAX_SPHERES * 4);
    // Fills compoundShadowSpheres from a live entry's objectDisplacementSpheres
    // ({offsetX, offsetY, offsetZ, radius} objects, per WaterDemoData's
    // duckDisplacementSpheres()/torusKnotDisplacementSpheres()) and returns the
    // active sphere count. Zero-radius / missing entries are skipped, mirroring
    // sceneWaterDisplacementSpheres' skip-non-positive-radius rule.
    function fillCompoundShadowSpheres(list: any) {
      var count = 0;
      if (Array.isArray(list)) {
        for (var i = 0; i < list.length && count < COMPOUND_SHADOW_MAX_SPHERES; i++) {
          var s = list[i];
          var radius = s ? +s.radius : 0;
          if (!(radius > 0)) continue;
          var base = count * 4;
          compoundShadowSpheres[base] = sceneWaterNum(s.offsetX, 0);
          compoundShadowSpheres[base + 1] = sceneWaterNum(s.offsetY, 0);
          compoundShadowSpheres[base + 2] = sceneWaterNum(s.offsetZ, 0);
          compoundShadowSpheres[base + 3] = radius;
          count++;
        }
      }
      for (var z = count * 4; z < compoundShadowSpheres.length; z++) compoundShadowSpheres[z] = 0;
      return count;
    }

    function waterShadowSignature(kind: any, meshID: any, center: any, radius: any, half: any, lightDir: any, width: any, length: any, useCompound: any, sphereCount: any) {
      var parts = [kind, meshID, center[0], center[2], radius, half[0], half[2],
        lightDir[0], lightDir[1], lightDir[2], width, length, useCompound ? 1 : 0];
      if (useCompound) {
        // Compound shadow position includes object height and every authored
        // proxy sphere. Rebuild only when the exact footprint inputs change.
        parts.push(center[1], half[1], sphereCount);
        for (var i = 0; i < sphereCount * 4; i++) parts.push(compoundShadowSpheres[i]);
      }
      return parts.join(":");
    }
    // Live caustic/shadow textures the pool + surface sample; fall back to stubs.
    var causticTex = causticsTarget ? causticsTarget.tex : causticStub;
    var shadowTex = shadowTarget ? shadowTarget.tex : shadowStub;

    // A2-refine-2: object-texture pre-pass targets. For MESH objects (duck /
    // torus-knot) the surface can't raytrace the real geometry, so — mirroring
    // the WebGPU path — we render the mesh to three offscreen color targets each
    // frame (refraction = normal camera, reflection = camera mirrored across the
    // water plane, clipped-reflection = reflection that discards submerged
    // fragments) and the surface projectively samples them where its refraction /
    // reflection rays hit the mesh's bounds sphere. Capped at 512² to match the
    // capped WebGPU object-texture size. Each carries a depth renderbuffer so the
    // duck self-occludes correctly. An empty transparent stub backs the surface
    // sampler when the mesh path is inactive.
    var objectTextureSize = authoredObjectTextureSize;
    var objectRefractionTarget: any = null;
    var objectReflectionTarget: any = null;
    var objectClippedTarget: any = null;
    var objectTextureSlotsReady = [false, false, false];
    var objectTextureSubject = "";
    var objectTextureMVP = new Float32Array(16);
    var objectTextureTargetsRequired = false;
    function disposeWaterColorTarget(target: any) {
      if (!target) return;
      gl.deleteTexture(target.tex);
      if (target.depth) gl.deleteRenderbuffer(target.depth);
      gl.deleteFramebuffer(target.fbo);
    }
    function createObjectTextureTargetSet(size: any) {
      if (!duckProgram && !objectProgram) return null;
      const arr = [0, 1, 2].map(() => sceneWaterRenderCreateColorDepthTarget(gl, size));
      if (arr.some(t => !t)) { arr.forEach(disposeWaterColorTarget); return null; }
      arr.forEach(t => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t!.fbo); gl.viewport(0, 0, t!.size, t!.size);
        gl.clearColor(0, 0, 0, 0); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { refraction: arr[0], reflection: arr[1], clipped: arr[2] };
    }
    function installObjectTextureTargetSet(targets: any, size: any) {
      var previous = [objectRefractionTarget, objectReflectionTarget, objectClippedTarget];
      objectRefractionTarget = targets.refraction;
      objectReflectionTarget = targets.reflection;
      objectClippedTarget = targets.clipped;
      objectTextureSize = size;
      objectRefractionTex = objectRefractionTarget.tex;
      objectReflectionTex = objectReflectionTarget.tex;
      objectClippedTex = objectClippedTarget.tex;
      previous.forEach(disposeWaterColorTarget);
      objectTextureSlotsReady.fill(false);
      meshTexturePassCursor = 0;
    }
    function ensureObjectTextureTargets() {
      objectTextureTargetsRequired = true;
      if (objectRefractionTarget && objectReflectionTarget && objectClippedTarget) return true;
      prepareQualityRetry(qualityRetryState.object, objectTextureSize);
      if (waitForQualityRetry(qualityRetryState.object)) {
        if (qualityAdaptiveEnabled) activeQualityRevision = -1;
        return false;
      }
      var targets = createObjectTextureTargetSet(objectTextureSize);
      if (!targets) {
        failQualityAllocation(qualityRetryState.object);
        if (qualityAdaptiveEnabled) activeQualityRevision = -1;
        return false;
      }
      installObjectTextureTargetSet(targets, objectTextureSize);
      finishQualityAllocation(qualityRetryState.object);
      qualityAllocationPending = qualityRetryState.caustics.pending ||
        qualityRetryState.shadow.pending || qualityRetryState.object.pending;
      if (qualityAdaptiveEnabled && !qualityAllocationPending) {
        activeQualityRevision = requestedQualityRevision;
      }
      return true;
    }
    var objectTextureStub = sceneWaterRenderSolidTexture(gl, 0, 0, 0, 0); // transparent => no mesh
    var objectRefractionTex = objectRefractionTarget ? objectRefractionTarget.tex : objectTextureStub;
    var objectReflectionTex = objectReflectionTarget ? objectReflectionTarget.tex : objectTextureStub;
    var objectClippedTex = objectClippedTarget ? objectClippedTarget.tex : objectTextureStub;

    // Persistent mesh upload (rebuilt each frame from the live bundle's
    // world-space mesh vertices for the active object) + its model texture.
    var meshUpload: any = null;       // { vao, posBuf, normBuf, uvBuf, count }
    var meshUploadKey = "";
    var meshUploadSource: any = null;
    var meshUploadProgram: any = null;
    var meshModelTex: any = null;     // glTF albedo texture for the active mesh
    var meshModelTexURL = "";
    // Projection matrices the surface uses to sample the object-texture targets.
    // refraction = current mvp; reflection = mvp * reflectAcrossWaterPlane.
    var objectRefractionMatrix = new Float32Array(16);
    var objectReflectionMatrix = new Float32Array(16);
    var reflectAcrossWater = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    // Analytic object geometry is baked in world space by the authored shader
    // contract. Rebuild only when its live transform, dimensions, or pool UV
    // projection changes; delete the superseded buffers immediately.
    var sphereMesh: any = null;
    var boxMesh: any = null;
    var analyticMeshSignature = "";
    function deleteAnalyticMesh(mesh: any) {
      if (!mesh) return;
      gl.deleteVertexArray(mesh.vao);
      for (var i = 0; i < mesh.buffers.length; i++) gl.deleteBuffer(mesh.buffers[i]);
    }
    function refreshAnalyticMesh(kind: any, center: any, radius: any, half: any, livePoolWidth: any, livePoolLength: any) {
      if (!objectProgram || (kind !== 1 && kind !== 2)) return null;
      var signature = [kind, center[0], center[1], center[2], radius,
        half[0], half[1], half[2], livePoolWidth, livePoolLength].join(":");
      if (signature !== analyticMeshSignature) {
        deleteAnalyticMesh(sphereMesh);
        deleteAnalyticMesh(boxMesh);
        sphereMesh = null;
        boxMesh = null;
        if (kind === 2) {
          boxMesh = sceneWaterRenderBuildBox(gl, objectProgram, center, half, livePoolWidth, livePoolLength);
        } else {
          sphereMesh = sceneWaterRenderBuildSphere(gl, objectProgram, center, Math.max(radius, 0.001), livePoolWidth, livePoolLength, 32, 24);
        }
        analyticMeshSignature = signature;
      }
      return kind === 2 ? boxMesh : sphereMesh;
    }
    var objectMesh: any = null;

    // Frame clock for the caustic shimmer term (time uniform), in seconds.
    var causticsStart = sceneWebGLNow();

    // Seed the authored initial surface once. Keep WebGL in lockstep with the
    // WebGPU path: screenshots and verification must not override scene physics
    // with stronger, backend-specific ripples.
    var seeded = false;
    var lastDropEventID = 0;
    var lastObjectDisplacementEventID = 0;
    var pendingDropEvents = new Map();
    var pendingObjectDisplacementEvents = new Map();
    var queuedWaterEventCount = 1; // authored seed is queued until the first tick
    var drainedWaterEventCount = 0;
    function primeRipples() {
      if (seeded) return true;
      if (!sim.seed()) return false;
      seeded = true;
      drainedWaterEventCount++;
      return true;
    }
    function queueWaterEvents(liveEntry: any) {
      var queuedDropEvents = Array.isArray(liveEntry && liveEntry.dropEvents) ? liveEntry.dropEvents : null;
      if (queuedDropEvents && queuedDropEvents.length > 0) {
        for (var queueIndex = 0; queueIndex < queuedDropEvents.length; queueIndex++) {
          var queuedDrop = queuedDropEvents[queueIndex];
          var queuedDropID = Math.max(0, Math.floor(sceneWaterNum(queuedDrop && queuedDrop.id, 0)));
          if (!queuedDrop || queuedDropID <= lastDropEventID) continue;
          if (!pendingDropEvents.has(queuedDropID)) queuedWaterEventCount++;
          pendingDropEvents.set(queuedDropID, {
            x: sceneWaterNum(queuedDrop.x, 0), z: sceneWaterNum(queuedDrop.z, 0),
            radius: sceneWaterNum(queuedDrop.radius, sceneWaterNum(liveEntry.dropRadius, 0.05)),
            strength: sceneWaterNum(queuedDrop.strength, sceneWaterNum(liveEntry.dropStrength, 0.05)),
          });
        }
      } else {
        var dropEventID = Math.max(0, Math.floor(sceneWaterNum(liveEntry && liveEntry.dropEventID, 0)));
        if (dropEventID > lastDropEventID) {
          if (!pendingDropEvents.has(dropEventID)) queuedWaterEventCount++;
          pendingDropEvents.set(dropEventID, {
            x: sceneWaterNum(liveEntry.dropX, 0), z: sceneWaterNum(liveEntry.dropZ, 0),
            radius: sceneWaterNum(liveEntry.dropEventRadius, sceneWaterNum(liveEntry.dropRadius, 0.05)),
            strength: sceneWaterNum(liveEntry.dropEventStrength, sceneWaterNum(liveEntry.dropStrength, 0.05)),
          });
        }
      }
      var displacementEvents = Array.isArray(liveEntry && liveEntry.objectDisplacementEvents)
        ? liveEntry.objectDisplacementEvents : [];
      for (var eventIndex = 0; eventIndex < displacementEvents.length; eventIndex++) {
        var displacementEvent = displacementEvents[eventIndex];
        var displacementEventID = Math.max(0, Math.floor(sceneWaterNum(displacementEvent && displacementEvent.id, 0)));
        if (!displacementEvent || displacementEventID <= lastObjectDisplacementEventID) continue;
        if (!pendingObjectDisplacementEvents.has(displacementEventID)) queuedWaterEventCount++;
        var queuedEvent = Object.assign({}, displacementEvent);
        if (Array.isArray(displacementEvent.objectDisplacementSpheres)) {
          queuedEvent.objectDisplacementSpheres = displacementEvent.objectDisplacementSpheres.map(function(sphere: any) {
            return sphere && typeof sphere === "object" ? Object.assign({}, sphere) : sphere;
          });
        }
        pendingObjectDisplacementEvents.set(displacementEventID, queuedEvent);
      }
    }
    function drainPendingEvents<T>(map: Map<number, T>, apply: (value: T) => boolean, setLast: (id: number) => void) {
      var ids = Array.from(map.keys()).sort(function(a, b) { return a - b; });
      for (var i = 0; i < ids.length; i++) {
        if (!apply(map.get(ids[i])!)) break;
        map.delete(ids[i]); setLast(ids[i]); drainedWaterEventCount++;
      }
    }
    function drainWaterEvents() {
      primeRipples();
      if (pendingDropEvents.size) drainPendingEvents(pendingDropEvents, function(v) { return sim.drop(v); }, function(id) { lastDropEventID = id; });
      if (pendingObjectDisplacementEvents.size) drainPendingEvents(pendingObjectDisplacementEvents, function(v) { return sim.displace(v); }, function(id) { lastObjectDisplacementEventID = id; });
    }

    var disposed = false;
    var lastBundle: any = null;
    var frameCount = 0;
    var waterClock: any = {};
    var waterClockOptions = {
      simulationHz: 60,
      // Match the authored water model: each presented frame may advance one
      // logical tick, made of two solver passes. Slow frames report skipped
      // ticks instead of multiplying GPU work and causing a catch-up spiral.
      maxCatchUpTicks: 1,
      solverSubsteps: 2,
    };
    var lifecycleActive = true;
    var lifecyclePaused = false;
    var activeQualityTier = "full";
    var activeQualityRevision = -1;
    var activeQualityDPRCap = 0;
    var activeExpensivePassCadence = 1;
    var activeObjectTexturePixelBudget = authoredObjectTexturePixelBudget;
    var lastCausticsTickSeq = -1;
    var causticsRefreshCount = 0;
    var lastShadowSignature: any = null;
    var shadowRefreshCount = 0;
    var meshTexturePassCursor = 0;
    var meshTexturePassCount = 0;
    var qualityAllocationFailureCount = 0;
    var qualityAllocationPending = false;
    var qualityRetryState = {
      caustics: { desired: 0, failures: 0, nextFrame: 0, pending: false },
      shadow: { desired: 0, failures: 0, nextFrame: 0, pending: false },
      object: { desired: 0, failures: 0, nextFrame: 0, pending: false },
    };
    var frameTimer = createSceneWebGLFrameTimer(gl);
    // The shared timer supplies snapshots and public samples directly.
















    function selectWaterSurfaceGrid(requested: any) {
      return cachedWaterSurfaceGrid(requested);
    }

    var qualityAdaptiveEnabled = false;
    var requestedQualityRevision = -1;

    function prepareQualityRetry(state: any, desired: any) {
      if (state.desired === desired) return;
      state.desired = desired;
      state.failures = 0;
      state.nextFrame = frameCount;
      state.pending = false;
    }

    function failQualityAllocation(state: any) {
      state.failures += 1;
      state.pending = true;
      state.nextFrame = frameCount + Math.min(60, Math.pow(2, Math.min(6, state.failures - 1)));
      qualityAllocationFailureCount += 1;
      qualityAllocationPending = true;
    }

    function finishQualityAllocation(state: any) {
      state.failures = 0;
      state.nextFrame = 0;
      state.pending = false;
    }

    function waitForQualityRetry(state: any) {
      if (frameCount >= state.nextFrame) return false;
      state.pending = true;
      qualityAllocationPending = true;
      return true;
    }

    function resizeQualityColorTarget(state: typeof qualityRetryState.caustics, size: number, active: boolean, current: ReturnType<typeof sceneWaterRenderCreateColorTarget>, swap: (next: NonNullable<ReturnType<typeof sceneWaterRenderCreateColorTarget>>, previous: ReturnType<typeof sceneWaterRenderCreateColorTarget>) => void) {
      prepareQualityRetry(state, size);
      if (active && (!current || current.size !== size)) {
        if (waitForQualityRetry(state)) return;
        var next = sceneWaterRenderCreateColorTarget(gl, size);
        if (next) { swap(next, current); finishQualityAllocation(state); }
        else failQualityAllocation(state);
      } else finishQualityAllocation(state);
    }
    function profileClampedSize(value: unknown, fallback: number, lo: number, hi: number) {
      return Math.max(lo, Math.min(hi, Math.floor(sceneWaterNum(value, fallback)) || fallback));
    }
    function applyWaterQualityProfile(frameMeta: any) {
      var adaptiveEnabled = Boolean(frameMeta && frameMeta.qualityEnabled === true);
      var profile = adaptiveEnabled && frameMeta && frameMeta.qualityProfile;
      var revision = adaptiveEnabled
        ? Math.floor(sceneWaterNum(frameMeta && frameMeta.qualityRevision, profile && profile.revision))
        : -1;
      if (adaptiveEnabled && (!profile || !Number.isFinite(revision))) return;
      if (adaptiveEnabled && revision === activeQualityRevision && !qualityAllocationPending) return;

      qualityAdaptiveEnabled = adaptiveEnabled;
      requestedQualityRevision = revision;
      qualityAllocationPending = false;
      var source = profile || {};
      var tier = adaptiveEnabled ? String(source.tier || "full").toLowerCase() : "full";
      if (tier !== "balanced" && tier !== "survival") tier = "full";
      activeQualityTier = tier;
      waterQuality = tier;
      activeQualityDPRCap = adaptiveEnabled ? Math.max(0, sceneWaterNum(source.dprCap, 0)) : 0;
      activeExpensivePassCadence = adaptiveEnabled ? Math.max(1, Math.min(8,
        Math.floor(sceneWaterNum(source.expensivePassCadence, 1)) || 1)) : 1;

      activeSurfaceGrid = selectWaterSurfaceGrid(adaptiveEnabled
        ? Math.min(authoredSurfaceResolution, sceneWaterNum(source.surfaceResolution, authoredSurfaceResolution))
        : authoredSurfaceResolution);
      gridResolution = activeSurfaceGrid.resolution;
      surfaceVertexCount = activeSurfaceGrid.vertexCount;

      var nextCausticsSize = adaptiveEnabled ? profileClampedSize(source.causticsResolution, authoredCausticsSize, 64, authoredCausticsSize) : authoredCausticsSize;
      resizeQualityColorTarget(qualityRetryState.caustics, nextCausticsSize, Boolean(causticsProgram), causticsTarget, function(next, previous) {
        causticsTarget = next; causticTex = next.tex; causticsSize = nextCausticsSize;
        disposeWaterColorTarget(previous); causticsRefreshCount = 0; lastCausticsTickSeq = -1;
      });

      var nextShadowSize = adaptiveEnabled ? profileClampedSize(source.objectShadowResolution, authoredShadowSize, 64, authoredShadowSize) : authoredShadowSize;
      resizeQualityColorTarget(qualityRetryState.shadow, nextShadowSize, Boolean(shadowProgram || compoundShadowProgram), shadowTarget, function(next, previous) {
        shadowTarget = next; shadowTex = next.tex; shadowSize = nextShadowSize;
        disposeWaterColorTarget(previous); lastShadowSignature = null;
      });

      var objectMaxSide = adaptiveEnabled ? Math.max(1, Math.min(authoredObjectTextureSize,
        Math.floor(sceneWaterNum(source.objectTextureMaxSide, authoredObjectTextureSize)) || authoredObjectTextureSize)) : authoredObjectTextureSize;
      var objectPixelBudget = adaptiveEnabled ? Math.max(3, Math.min(authoredObjectTexturePixelBudget,
        Math.floor(sceneWaterNum(source.objectTexturePixelBudget, authoredObjectTexturePixelBudget)) || authoredObjectTexturePixelBudget)) : authoredObjectTexturePixelBudget;
      var objectBudgetSide = Math.max(1, Math.floor(Math.sqrt(objectPixelBudget / 3)));
      var nextObjectTextureSize = Math.max(1, Math.min(objectMaxSide, objectBudgetSide));
      prepareQualityRetry(qualityRetryState.object, nextObjectTextureSize);
      if (nextObjectTextureSize !== objectTextureSize && objectRefractionTarget && objectReflectionTarget && objectClippedTarget) {
        if (!waitForQualityRetry(qualityRetryState.object)) {
          var nextObjectTargets = createObjectTextureTargetSet(nextObjectTextureSize);
          if (nextObjectTargets) {
            installObjectTextureTargetSet(nextObjectTargets, nextObjectTextureSize);
            finishQualityAllocation(qualityRetryState.object);
          } else {
            failQualityAllocation(qualityRetryState.object);
          }
        }
      } else {
        if (!objectRefractionTarget || !objectReflectionTarget || !objectClippedTarget) {
          objectTextureSize = nextObjectTextureSize;
        }
        if (objectTextureTargetsRequired && (!objectRefractionTarget || !objectReflectionTarget || !objectClippedTarget)) {
          qualityRetryState.object.pending = true;
          qualityAllocationPending = true;
        } else {
          finishQualityAllocation(qualityRetryState.object);
        }
      }

      activeObjectTexturePixelBudget = objectTextureSize * objectTextureSize * 3;
      qualityAllocationPending = qualityRetryState.caustics.pending ||
        qualityRetryState.shadow.pending || qualityRetryState.object.pending;
      activeQualityRevision = adaptiveEnabled && !qualityAllocationPending ? revision : -1;
    }

    // (Re)upload the live world-space mesh soup into a persistent VAO and point
    // `position`/`normal`/`uv` at the active program's attribute locations. The
    // duck bobs each frame, so positions (and normals) are streamed
    // (DYNAMIC_DRAW) every call.
    function refreshMeshUpload(prog: any, mesh: any) {
      if (!prog || !mesh || !mesh.count) return;
      // drawFrame uses the same mesh for its projected and direct passes. Avoid
      // uploading all three streams twice in that frame; a new bundle mesh
      // object still invalidates this guard when animation changes geometry.
      var nextKey = mesh.id + ":" + mesh.count;
      if ((meshUpload as any) && meshUploadSource === mesh && meshUploadProgram === prog && meshUploadKey === nextKey) return;
      if (!(meshUpload as any)) {
        meshUpload = {
          vao: gl.createVertexArray(),
          posBuf: gl.createBuffer(),
          normBuf: gl.createBuffer(),
          uvBuf: gl.createBuffer(),
          count: 0,
        };
      }
      gl.bindVertexArray((meshUpload as any).vao);
      sceneWaterBindMeshAttr(gl, prog, "position", 3, (meshUpload as any).posBuf, mesh.positions, gl.DYNAMIC_DRAW);
      var normalData = mesh.normals && mesh.normals.length === mesh.count * 3
        ? mesh.normals
        : sceneWaterRenderConstantUpNormals(mesh.count);
      sceneWaterBindMeshAttr(gl, prog, "normal", 3, (meshUpload as any).normBuf, normalData, gl.DYNAMIC_DRAW);
      sceneWaterBindMeshAttr(gl, prog, "uv", 2, (meshUpload as any).uvBuf, mesh.uvs, gl.DYNAMIC_DRAW);
      (meshUpload as any).count = mesh.count;
      meshUploadKey = nextKey;
      meshUploadSource = mesh;
      meshUploadProgram = prog;
      gl.bindVertexArray(null);
    }

    // Render the active mesh into one object-texture target with the given
    // view-projection + texture-pass mode (1 = refraction/reflection, 2 = clipped
    // reflection: discards submerged fragments). Mirrors the WebGPU
    function samp2(name: string, tex: WebGLTexture | null) { return { name: name, target: gl.TEXTURE_2D, tex: tex }; }
    // renderWaterObjectMeshTargetPass: clear transparent, depth-test on, no cull.
    function renderMeshTextureTarget(prog: any, desc: any, target: any, vpMatrix: any, mode: any, modelTex: any, stateTex: any, frameCausticTex: any, frameLightDir: any, framePoolWidth: any, framePoolLength: any, framePoolHeight: any, frameObjectCenter: any, frameObjectRadius: any, frameObjectKind: any, frameBaseColor: any) {
      if (!scenePBRProgramReady(gl, prog) || !target || !(meshUpload as any) || !(meshUpload as any).count) return false;
      // surface.sel samples top-origin projected textures; GL FBOs are bottom-origin.
      objectTextureMVP.set(vpMatrix);
      for (var rowY = 1; rowY < 16; rowY += 4) objectTextureMVP[rowY] = -objectTextureMVP[rowY];
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.size, target.size);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(prog);
      gl.bindVertexArray((meshUpload as any).vao);
      var samplers = [samp2(sceneWaterRenderStateUniform(desc), stateTex), samp2("causticTexture", frameCausticTex)];
      if (modelTex) samplers.push(samp2("modelTexture", modelTex));
      sceneWaterRenderBindSamplers(gl, prog, samplers);
      sceneWaterRenderSetUniforms(gl, prog, desc, {
        mvp: objectTextureMVP, modelMatrix: identity4, normalMatrix: identity3,
        lightDir: frameLightDir, poolWidth: framePoolWidth, poolLength: framePoolLength, poolHeight: framePoolHeight,
        objectCenter: frameObjectCenter, objectRadius: frameObjectRadius, objectKind: frameObjectKind,
        baseColor: frameBaseColor, isTexturePass: 1, texturePassMode: mode,
      });
      gl.drawArrays(gl.TRIANGLES, 0, (meshUpload as any).count);
      gl.bindVertexArray(null);
      return true;
    }

    function drawFrame(frameMeta: any) {
      if (scenePBRWaterDrawUnavailable(gl, disposed, poolProgram, surfaceProgram)) return "pending";
      var target = sceneWebGLRenderTarget(canvas, frameMeta);
      if (target.eye) gl.disable(gl.SCISSOR_TEST);
      var width = target.width, height = target.height;
      var aspect = canvas.width / Math.max(1, canvas.height);
      var liveEntry = (lastBundle && Array.isArray(lastBundle.waterSystems) && lastBundle.waterSystems[0]) || entry;
      applyWaterQualityProfile(frameMeta);
      var nowMS = frameMeta && Number.isFinite(Number(frameMeta.nowMS))
        ? Number(frameMeta.nowMS)
        : (sceneWebGLNow());
      var active = lifecycleActive && (frameMeta?.active !== false);
      var paused = lifecyclePaused || sceneBool(liveEntry.paused, false);
      var clockFrame = sceneViewsWaterClock(target, waterClock, nowMS, active, paused, waterClockOptions);

      // Capture event payloads on every submitted display frame, but never
      // mutate the simulation unless the fixed clock produced a real tick.
      // Paused/inactive frames therefore retain their queued IDs and data.
      queueWaterEvents(liveEntry);
      if (clockFrame.ticks > 0) {
        drainWaterEvents();
        sim.simulate(clockFrame.substeps);
        sim.recomputeNormal();
      }
      var stateTex = sim.currentStateTexture();
      if (!stateTex) return;

      var { camera, view, proj } = sceneViewsWaterCamera(frameMeta, target, lastBundle, aspect);
      var cam = sceneRenderCamera(camera);
      var mvp = sceneMat4Multiply(proj, view);
      var cameraPos = [cam.x, cam.y, cam.z];
      var timeSec = ((sceneWebGLNow()) - causticsStart) / 1000;

      // ---- live object selection (A2-refine-2) ----
      // Read the live water entry from the bundle so object switches (e.g. the
      // control selecting "Rubber Duck") drive the render even though the
      // renderer + its analytic mesh were built once. The MESH objects
      // (duck / torus-knot) come straight from the bundle's world-space mesh
      // soup; the analytic sphere/cube keep their construction-time mesh.
      var livePoolWidth = sceneWaterNum(liveEntry.poolWidth, poolWidth);
      var livePoolLength = sceneWaterNum(liveEntry.poolLength, poolLength);
      var livePoolHeight = sceneWaterNum(liveEntry.poolHeight, poolHeight);
      var livePoolMaxCornerRadius = Math.max(0, Math.min(livePoolWidth, livePoolLength) - 0.001);
      var liveNormalScale = sceneWaterNum(liveEntry.normalScale, 1);
      var liveLightDir = [sceneWaterNum(liveEntry.lightDirectionX, 2), sceneWaterNum(liveEntry.lightDirectionY, 2), sceneWaterNum(liveEntry.lightDirectionZ, -1)];
      var fallbackWaterColor = sceneWaterRenderHexColor(liveEntry.shallowColor, [0.48, 0.82, 0.92]);
      var hasHDRWaterColor = sceneWaterNum(liveEntry.aboveWaterColorR, 0) !== 0 || sceneWaterNum(liveEntry.aboveWaterColorG, 0) !== 0 || sceneWaterNum(liveEntry.aboveWaterColorB, 0) !== 0;
      var liveWaterColor = hasHDRWaterColor ? [sceneWaterNum(liveEntry.aboveWaterColorR, 0.25), sceneWaterNum(liveEntry.aboveWaterColorG, 1), sceneWaterNum(liveEntry.aboveWaterColorB, 1.25)] : fallbackWaterColor;
      var liveOpticsEnable = (liveEntry.reflection || liveEntry.refraction) ? 1 : 0;
      var liveOpticsCaustic = liveEntry.caustics ? 1 : 0;
      var livePoolShapeRounded = sceneWaterPoolShapeRounded(liveEntry);
      var livePoolCornerRadius = livePoolShapeRounded
        ? Math.max(0, Math.min(livePoolMaxCornerRadius, sceneWaterNum(liveEntry.cornerRadius, 0)))
        : 0;
      var livePoolRounded = livePoolShapeRounded && sceneWaterNum(liveEntry.cornerRadius, 0) > 0.0001;
      var livePoolVertexCount = livePoolRounded ? 44 * 9 : 30;
      var liveActiveObject = liveEntry.activeObject || liveEntry.objectKind || "", liveSubtype = liveEntry.objectSubtype || "";
      var liveKindNum = sceneWaterRenderObjectKind(liveEntry), liveMeshID = sceneWaterRenderActiveMeshID(liveActiveObject, liveSubtype, liveEntry.objectKind);
      var isMeshObject = liveMeshID === "float-duck" || liveMeshID === "float-torus";
      var liveCenter = [sceneWaterNum(liveEntry.objectX, objectCenter[0]), sceneWaterNum(liveEntry.objectY, objectCenter[1]), sceneWaterNum(liveEntry.objectZ, objectCenter[2])];
      var liveRadius = sceneWaterNum(liveEntry.objectRadius, objectRadius);
      var liveHalfX = sceneWaterNum(liveEntry.objectHalfSizeX, 0), liveHalfY = sceneWaterNum(liveEntry.objectHalfSizeY, 0), liveHalfZ = sceneWaterNum(liveEntry.objectHalfSizeZ, 0);
      var liveHalf = [
        liveHalfX > 0 ? liveHalfX : (objectHalf[0] > 0 ? objectHalf[0] : liveRadius),
        liveHalfY > 0 ? liveHalfY : (objectHalf[1] > 0 ? objectHalf[1] : liveRadius),
        liveHalfZ > 0 ? liveHalfZ : (objectHalf[2] > 0 ? objectHalf[2] : liveRadius),
      ];
      // vec4(halfX, halfY, halfZ, radius) for caustics uniform (mirrors objectHalfRadius).
      var liveHalfRadius = [liveHalf[0], liveHalf[1], liveHalf[2], liveRadius];
      objectMesh = refreshAnalyticMesh(liveKindNum, liveCenter, liveRadius, liveHalf, livePoolWidth, livePoolLength);
      // The mesh program: textured duck-material for the duck, plain
      // object-material for the torus (its <Mesh> uses water-object-material).
      var meshProgram = liveMeshID === "float-duck" && duckProgram ? duckProgram : objectProgram;
      var meshUsesModelTex = meshProgram === duckProgram;
      var liveBaseColor = sceneWaterRenderObjectColor((lastBundle as any), liveMeshID, meshUsesModelTex ? [1, 1, 1, 1] : [0.52, 0.54, 0.56, 1]);
      var meshData = isMeshObject && meshProgram ? sceneWaterRenderFindBundleMesh((lastBundle as any), liveMeshID) : null;
      if (meshData) refreshMeshUpload(meshProgram, meshData);

      // Object-texture projection matrices (WebGL clip convention, no WebGPU
      // depth remap — the surface only uses ndc.xy). refraction = current camera
      // view-projection; reflection = the same, pre-multiplied by a mirror across
      // the water plane y=0 (renders the mesh as seen in the surface mirror).
      objectRefractionMatrix.set(mvp);
      objectReflectionMatrix.set(sceneMat4Multiply(mvp, reflectAcrossWater));
      // The duck's albedo texture (lazy-loaded on first duck selection).
      if (liveMeshID === "float-duck" && meshUsesModelTex) {
        var wantTexURL = (meshData && meshData.texture) || "/water/models/duck/DuckCM.png";
        if (!(meshModelTex as any) || meshModelTexURL !== wantTexURL) {
          if ((meshModelTex as any) && (meshModelTex as any) !== objectTextureStub) gl.deleteTexture((meshModelTex as any));
          meshModelTex = sceneWaterRenderLoad2D(gl, wantTexURL);
          meshModelTexURL = wantTexURL;
        }
      }

      // ---- pre-pass A: caustics RTT ----
      // Fullscreen pass over the live sim state -> the caustic light pattern the
      // pool + surface project onto the wet floor. Mirrors the WebGPU caustics
      // setup (causticsResolution target, state at unit 0, resolution = sim grid).
      var expensivePassCadence = activeExpensivePassCadence;
      // Solver work is bounded, but retained-pass cadence follows logical wall
      // time even when a very low authored frame rate forces solver ticks to be
      // dropped beyond the bounded catch-up capacity.
      var logicalCausticsTickSeq = clockFrame.tickSeq + ((waterClock as any).droppedTicks || 0);
      var causticsCadenceDue = clockFrame.ticks > 0 &&
        Math.floor(logicalCausticsTickSeq / expensivePassCadence) >
          Math.floor(Math.max(0, lastCausticsTickSeq) / expensivePassCadence);
      var refreshExpensivePasses = active && (
        causticsRefreshCount === 0 ||
        causticsCadenceDue
      );
      const beginRTTPass = (t: any) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.viewport(0, 0, t.size, t.size);
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindVertexArray(emptyVAO);
      };
      if (scenePBRProgramReady(gl, causticsProgram) && (causticsTarget as any) && refreshExpensivePasses) {
        beginRTTPass((causticsTarget as any));
        gl.useProgram(causticsProgram);
        sceneWaterRenderBindSamplers(gl, causticsProgram, [samp2(sceneWaterRenderStateUniform(causticsDesc), stateTex), samp2("objectShadowTexture", shadowTex)]);
        sceneWaterRenderSetUniforms(gl, causticsProgram, causticsDesc, {
          mvp: mvp, normalMatrix: identity3,
          poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          normalScale: liveNormalScale, gridResolution: gridResolution, resolution: sim.resolution, time: timeSec,
          objectKind: liveKindNum, objectCount: 0, opticsEnable: liveOpticsEnable,
          lightDir: liveLightDir, objectCenter: liveCenter, objectHalfRadius: liveHalfRadius,
          causticIntensity: sceneWaterNum(liveEntry.causticIntensity, 0.2),
          objectShadowTexelSize: 1 / Math.max(1, shadowTarget ? shadowTarget.size : authoredShadowSize),
        });
        gl.drawArrays(gl.TRIANGLES, 0, surfaceVertexCount);
        lastCausticsTickSeq = logicalCausticsTickSeq;
        causticsRefreshCount++;
      }

      var compoundSphereCount = isMeshObject && scenePBRProgramReady(gl, compoundShadowProgram)
        ? fillCompoundShadowSpheres(liveEntry.objectDisplacementSpheres)
        : 0;
      var useCompoundShadow = compoundSphereCount > 0;
      var shadowSignature = waterShadowSignature(
        liveKindNum, liveMeshID, liveCenter, liveRadius, liveHalf, liveLightDir,
        livePoolWidth, livePoolLength, useCompoundShadow, compoundSphereCount
      );
      var refreshShadowPass = shadowSignature !== lastShadowSignature;
      if (shadowTarget && refreshShadowPass && (liveKindNum === 0 || scenePBRProgramReady(gl, useCompoundShadow ? compoundShadowProgram : shadowProgram))) {
        beginRTTPass((shadowTarget as any));
        if (liveKindNum > 0) {
          if (useCompoundShadow) {
            // objectTop mirrors the raw-WGSL oracle's
            // objectCenter.y + max(halfSizeRadius.y, halfSizeRadius.w) (the
            // topmost Y of the object's bounding volume), gating the shadow off
            // once the object has been lifted clear of the pool.
            var shadowObjectTop = liveCenter[1] + Math.max(liveHalf[1], liveRadius);
            gl.useProgram(compoundShadowProgram);
            sceneWaterRenderSetUniforms(gl, compoundShadowProgram, compoundShadowDesc, {
              spheres: compoundShadowSpheres, sphereCount: compoundSphereCount,
              objectEnabled: 1, objectTop: shadowObjectTop, lightDir: liveLightDir,
              poolWidth: livePoolWidth, poolLength: livePoolLength,
              objectCenterX: liveCenter[0], objectCenterZ: liveCenter[2],
            });
          } else {
            gl.useProgram(shadowProgram);
            sceneWaterRenderSetUniforms(gl, shadowProgram, shadowDesc, {
              objectKind: liveKindNum, objectEnabled: 1, lightDir: liveLightDir,
              poolWidth: livePoolWidth, poolLength: livePoolLength,
              objectCenterX: liveCenter[0], objectCenterZ: liveCenter[2],
              objectRadius: liveRadius, objectHalfX: liveHalf[0], objectHalfZ: liveHalf[2],
            });
          }
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        lastShadowSignature = shadowSignature;
        shadowRefreshCount++;
      }

      // ---- pre-pass C: object-texture targets (mesh duck / torus) ----
      // Render the live mesh into the refraction / reflection / clipped targets
      // the surface projectively samples. Only runs when a mesh object is active
      // and its geometry resolved from the bundle; otherwise the surface's mesh
      // sampling is disabled (meshTextureEnable = 0) and the transparent stub
      // backs the samplers. Mirrors the WebGPU object-texture pass (capped 512²).
      var meshTextureReady = false;
      if (objectTextureSubject !== liveMeshID) {
        objectTextureSubject = liveMeshID;
        objectTextureSlotsReady.fill(false);
        meshTexturePassCursor = 0;
      }
      if (isMeshObject && meshData && scenePBRProgramReady(gl, meshProgram) && ensureObjectTextureTargets()) {
        var meshDescActive = meshUsesModelTex ? duckDesc : objectDesc;
        var meshModel = meshUsesModelTex ? (meshModelTex as any) : null;
        if (!objectTextureSlotsReady[0] || !objectTextureSlotsReady[1] || !objectTextureSlotsReady[2]) {
          objectTextureSlotsReady[0] = renderMeshTextureTarget(meshProgram, meshDescActive, (objectRefractionTarget as any), objectRefractionMatrix, 1, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          objectTextureSlotsReady[1] = renderMeshTextureTarget(meshProgram, meshDescActive, (objectReflectionTarget as any), objectReflectionMatrix, 1, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          objectTextureSlotsReady[2] = renderMeshTextureTarget(meshProgram, meshDescActive, (objectClippedTarget as any), objectReflectionMatrix, 2, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          meshTexturePassCursor = 0;
          meshTexturePassCount += Number(objectTextureSlotsReady[0]) + Number(objectTextureSlotsReady[1]) + Number(objectTextureSlotsReady[2]);
        } else {
          var meshTexturePassSlot = meshTexturePassCursor % 3;
          var meshTarget = meshTexturePassSlot === 0 ? objectRefractionTarget : meshTexturePassSlot === 1 ? objectReflectionTarget : objectClippedTarget;
          objectTextureSlotsReady[meshTexturePassSlot] = renderMeshTextureTarget(meshProgram, meshDescActive, meshTarget,
            meshTexturePassSlot === 0 ? objectRefractionMatrix : objectReflectionMatrix, meshTexturePassSlot === 2 ? 2 : 1,
            meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          meshTexturePassCursor = (meshTexturePassCursor + 1) % 3;
          if (objectTextureSlotsReady[meshTexturePassSlot]) meshTexturePassCount++;
        }
        meshTextureReady = objectTextureSlotsReady[0] && objectTextureSlotsReady[1] && objectTextureSlotsReady[2];
      }

      // The offscreen water passes above ran unclipped; a view's rectangle clips from here.
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      sceneViewsSetRect(gl, target, width, height);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      var compositeWorld = frameMeta?.compositeWorld === true;
      if (!compositeWorld || frameMeta.clearComposite === true) {
        var bg = compositeWorld
          ? sceneWaterRenderHexColor(frameMeta.background, [0.03, 0.08, 0.12])
          : sceneWaterRenderHexColor(liveEntry.deepColor, [0.03, 0.08, 0.12]);
        gl.clearColor(compositeWorld ? bg[0] : bg[0] * 0.4,
          compositeWorld ? bg[1] : bg[1] * 0.4,
          compositeWorld ? bg[2] : bg[2] * 0.4, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }

      // ---- 1. pool ----
      // The pool quads carry inward-facing normals (jeantimex-style tank: the
      // tiles line the INSIDE of the box). Cull the camera-facing front faces so
      // the near walls drop out and the camera looks INTO the pool — this is what
      // puts the caustic pattern on the FLOOR (not the outer walls) and lets the
      // submerged object + its floor shadow read. Restored to no-cull afterward so
      // the analytic object + double-sided surface keep their existing behavior.
      if (!compositeWorld && liveEntry.renderPool !== false) {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.FRONT);
        gl.useProgram(poolProgram);
        gl.bindVertexArray(emptyVAO);
        sceneWaterRenderBindSamplers(gl, poolProgram, [samp2(sceneWaterRenderStateUniform(poolDesc), stateTex), samp2("tileTexture", tileTex), samp2("causticTexture", causticTex), samp2("shadowTexture", shadowTex)]);
        sceneWaterRenderSetUniforms(gl, poolProgram, poolDesc, {
          mvp: mvp, normalMatrix: identity3,
          poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          lightDir: liveLightDir,
          cornerRadius: livePoolCornerRadius, poolShape: livePoolShapeRounded ? 1 : 0,
        });
        gl.drawArrays(gl.TRIANGLES, 0, livePoolVertexCount);
        gl.disable(gl.CULL_FACE); gl.cullFace(gl.BACK);
      }

      if (isMeshObject && meshData && scenePBRProgramReady(gl, meshProgram) && (meshUpload as any) && (meshUpload as any).count) {
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.disable(gl.CULL_FACE);
        gl.useProgram(meshProgram);
        refreshMeshUpload(meshProgram, meshData);
        gl.bindVertexArray((meshUpload as any).vao);
        var directDesc = meshUsesModelTex ? duckDesc : objectDesc;
        var directSamplers = [samp2(sceneWaterRenderStateUniform(directDesc), stateTex), samp2("causticTexture", causticTex)];
        if (meshUsesModelTex && (meshModelTex as any)) directSamplers.push(samp2("modelTexture", (meshModelTex as any)));
        sceneWaterRenderBindSamplers(gl, meshProgram, directSamplers);
        sceneWaterRenderSetUniforms(gl, meshProgram, directDesc, {
          mvp: mvp, modelMatrix: identity4, normalMatrix: identity3,
          lightDir: liveLightDir, poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          objectCenter: liveCenter, objectRadius: liveRadius, objectKind: liveKindNum,
          baseColor: liveBaseColor,
          isTexturePass: 0, texturePassMode: 0,
        });
        gl.drawArrays(gl.TRIANGLES, 0, (meshUpload as any).count);
      } else if (scenePBRProgramReady(gl, objectProgram) && objectMesh && liveKindNum > 0 && liveKindNum < 3) {
        gl.useProgram(objectProgram);
        gl.bindVertexArray(objectMesh.vao);
        sceneWaterRenderBindSamplers(gl, objectProgram, [samp2(sceneWaterRenderStateUniform(objectDesc), stateTex), samp2("causticTexture", causticTex)]);
        sceneWaterRenderSetUniforms(gl, objectProgram, objectDesc, {
          mvp: mvp, modelMatrix: identity4, normalMatrix: identity3,
          lightDir: liveLightDir, poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          objectCenter: liveCenter, objectRadius: liveRadius, objectKind: liveKindNum,
          baseColor: liveBaseColor, isTexturePass: 0, texturePassMode: 0,
        });
        gl.drawElements(gl.TRIANGLES, objectMesh.count, gl.UNSIGNED_SHORT, 0);
      }

      // ---- 3. surface (above) ----
      gl.useProgram(surfaceProgram);
      gl.bindVertexArray(emptyVAO);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(compositeWorld);
      sceneWaterRenderBindSamplers(gl, surfaceProgram, [samp2(sceneWaterRenderStateUniform(surfaceDesc), stateTex), samp2("tileTexture", tileTex), samp2("causticTexture", causticTex), { name: "sky", target: gl.TEXTURE_CUBE_MAP, tex: skyTex }, samp2("objectRefractionTex", meshTextureReady ? objectRefractionTex : objectTextureStub), samp2("objectReflectionTex", meshTextureReady ? objectReflectionTex : objectTextureStub), samp2("objectClippedReflectionTex", meshTextureReady ? objectClippedTex : objectTextureStub)]);
      // All objects (analytic and mesh) use live center/radius/half so that
      // selection changes (sphere ↔ cube) propagate to the surface shader.
      var surfCenter = liveCenter;
      var surfRadius = liveRadius;
      sceneWaterRenderSetUniforms(gl, surfaceProgram, surfaceDesc, {
        mvp: mvp, normalMatrix: identity3,
        poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
        normalScale: liveNormalScale, gridResolution: gridResolution,
        objectKind: isMeshObject ? 3 : liveKindNum, objectSubtype: liveMeshID === "float-torus" ? 1 : 0,
        objectCount: 0, objectRadius: surfRadius,
        opticsEnable: liveOpticsEnable, opticsCaustic: liveOpticsCaustic,
        lightDir: liveLightDir, cameraPos: cameraPos, waterColor: liveWaterColor,
        objectCenter: surfCenter, objectHalf: liveHalf,
        // Projected mesh object-texture sampling.
        meshTextureEnable: meshTextureReady ? 1 : 0,
        refractionMatrix: objectRefractionMatrix,
        reflectionMatrix: objectReflectionMatrix,
      });
      gl.drawArrays(gl.TRIANGLES, 0, surfaceVertexCount);

      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
      frameCount++;
      return "submitted";
    }

    function render(bundle: any, viewport: any, frameMeta: any) {
      if (disposed) return "failed";
      if (bundle) lastBundle = bundle;
      // drawFrame advances the water clock using frameMeta.
      // Timing measures submitted GPU work independently of that clock.

      var timerRecord = frameTimer.begin();
      try {
        const views = !frameMeta?.renderTarget && sceneViewsFromMeta(frameMeta);
        if (views) return drawViews(bundle, frameMeta, views);
        return drawFrame(frameMeta);
      } finally {
        frameTimer.end(timerRecord);
      }
    }

    // Water drawn on its own (no world renderer above it) walks the views itself.
    function drawViews(bundle: any, frameMeta: any, views: any[]) {
      const cull = sceneViewsCullCamera(views, bundle?.camera || lastBundle?.camera);
      return sceneViewsKeepTarget(gl, () => {
        let outcome: any = "submitted";
        sceneViewsEach(views, (viewIndex) => {
          const view = views[viewIndex];
          outcome = drawFrame(Object.assign({}, frameMeta, { views, renderTarget: sceneViewsTarget(view, sceneViewsEye(view, cull.near, cull.far), viewIndex) }));
        });
        return outcome;
      });
    }

    function setLifecycle(next: any) {
      next = next || {};
      var nextActive = next.disposed === true ? false : next.active !== false;
      var nextPaused = next.paused === true;
      if (nextActive === lifecycleActive && nextPaused === lifecyclePaused && next.disposed !== true) return;
      lifecycleActive = nextActive;
      lifecyclePaused = nextPaused;
      sceneWaterResetClock(waterClock, next.nowMS, lifecycleActive, lifecyclePaused);
    }

    function dispose() {
      scenePBRDisposeProgramQueue(gl);
      if (disposed) return;
      disposed = true;
      frameTimer.dispose();
      try { sim.dispose(); } catch (e) {}
      [poolProgram, surfaceProgram, objectProgram, duckProgram, causticsProgram, shadowProgram, compoundShadowProgram].forEach(function(program) {
        if (!program) return;
        sceneWaterForgetUniformLocations(program);
        gl.deleteProgram(program);
      });
      if (emptyVAO) gl.deleteVertexArray(emptyVAO);
      deleteAnalyticMesh((sphereMesh as any));
      deleteAnalyticMesh((boxMesh as any));
      if ((meshUpload as any)) {
        gl.deleteVertexArray((meshUpload as any).vao);
        gl.deleteBuffer((meshUpload as any).posBuf);
        gl.deleteBuffer((meshUpload as any).normBuf);
        gl.deleteBuffer((meshUpload as any).uvBuf);
        meshUpload = null;
      }
      [(objectRefractionTarget as any), (objectReflectionTarget as any), (objectClippedTarget as any), (causticsTarget as any), (shadowTarget as any)].forEach(disposeWaterColorTarget);
      [tileTex, skyTex, causticStub, shadowStub, objectTextureStub].forEach(function(t) { if (t) gl.deleteTexture(t); });
      if ((meshModelTex as any) && (meshModelTex as any) !== objectTextureStub) gl.deleteTexture((meshModelTex as any));
    }

    return {
      kind: "webgl",
      supportsRetainedGeometry: false,
      isWaterForced: true, getFailureReason: function() { return scenePBRShaderFailureReason(poolProgram, surfaceProgram); },
      render: render,
      getStats: function() {
        var lastPerformanceSample = frameTimer.snapshot(), timingStatus = frameTimer.timingStatus();
        var simulationStats = sim.getStats();
        return {
          waterFrames: frameCount,
          waterQuality: waterQuality,
          waterSimulationResolution: sim.resolution,
          waterSurfaceGridResolution: gridResolution,
          waterSurfaceVertices: surfaceVertexCount,
          waterCausticsRefreshes: causticsRefreshCount,
          waterShadowRefreshes: shadowRefreshCount,
          waterObjectTexturePasses: meshTexturePassCount,
          waterSimulationTickSeq: (waterClock as any).tickSeq || 0,
          waterSolverSubstepSeq: (waterClock as any).solverSubstepSeq || 0,
          waterDroppedSimulationTicks: (waterClock as any).droppedTicks || 0,
          waterDroppedSimulationTicksLastFrame: (waterClock as any).dropped || 0,
          waterSimulationCatchUpCap: waterClockOptions.maxCatchUpTicks,
          waterSimulationTicksLastFrame: (waterClock as any).ticks || 0,
          waterSolverSubstepsLastFrame: (waterClock as any).substeps || 0,
          waterSimulationClockReset: (waterClock as any).reset === true,
          waterSimulationPasses: simulationStats.simulationPasses,
          waterNormalPasses: simulationStats.normalPasses,
          waterNormalDirty: simulationStats.normalDirty,
          waterLastDropEventID: lastDropEventID,
          waterLastObjectDisplacementEventID: lastObjectDisplacementEventID,
          waterSeedEventPending: !seeded,
          waterDropEventsPending: pendingDropEvents.size,
          waterObjectDisplacementEventsPending: pendingObjectDisplacementEvents.size,
          waterEventsPending: (seeded ? 0 : 1) + pendingDropEvents.size + pendingObjectDisplacementEvents.size,
          waterEventsQueued: queuedWaterEventCount,
          waterEventsDrained: drainedWaterEventCount,
          waterQualityTier: activeQualityTier,
          waterQualityAdaptiveEnabled: qualityAdaptiveEnabled,
          waterQualityRevision: activeQualityRevision,
          waterQualityRequestedRevision: requestedQualityRevision,
          waterQualityDPRCap: activeQualityDPRCap,
          waterCausticsResolution: (causticsTarget as any) ? (causticsTarget as any).size : 0,
          waterObjectShadowResolution: (shadowTarget as any) ? (shadowTarget as any).size : 0,
          waterObjectTextureResolution: objectTextureSize,
          waterObjectTexturePixelBudget: activeObjectTexturePixelBudget,
          waterObjectTextureReady: objectTextureSlotsReady[0] && objectTextureSlotsReady[1] && objectTextureSlotsReady[2],
          waterExpensivePassCadence: activeExpensivePassCadence,
          waterQualityAllocationPending: qualityAllocationPending,
          waterQualityAllocationFailures: qualityAllocationFailureCount,
          waterQualityCausticsRetryFrame: qualityRetryState.caustics.nextFrame,
          waterQualityShadowRetryFrame: qualityRetryState.shadow.nextFrame,
          waterQualityObjectRetryFrame: qualityRetryState.object.nextFrame,
          waterPerformanceTimingAvailable: timingStatus.available,
          waterPerformanceTimingPending: timingStatus.pending,
          waterLastGPUMS: lastPerformanceSample.gpuMS || 0,
          waterLastGPUTimingAtMS: lastPerformanceSample.atMS || 0,
        };
      },
      pollPerformanceSample: frameTimer.sample,
      getPerformanceTimingStatus: frameTimer.timingStatus,
      getFrameTiming: frameTimer.snapshot,
      setLifecycle: setLifecycle,
      dispose: dispose,
      resize: function() {},
      supportsBundle: function() { return true; },
    };
  }
