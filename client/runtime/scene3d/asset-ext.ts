// Optional asset features for the renderers, shipped in the glTF chunk.
//
// The renderers cannot carry this code: their source sets are at their line
// caps, and most scenes never need it. A model whose material reads occlusion
// or emissive from a second UV set (TEXCOORD_1, an AO or light bake) loads this
// chunk anyway, because the glTF loader lives in it, so the API below is
// present before the first draw of such a model. Until it is present, the
// renderers draw the default path.
//
// window.__gosx_scene3d_asset_ext.uv1
//   wanted(obj, mat)               true when obj carries a second UV stream and
//                                  mat samples occlusion or emissive from it
//   vertex(src), fragment(src)     rewrite the PBR GLSL so v_uv1 reaches the
//                                  fragment stage and the two maps read it
//   use(gl, obj, mat, skinned, creators)  the variant program for a draw, or null
//   bind(gl, program, obj, mat)    bind a_uv1 and the per-map set flags (variant programs only)
//   dispose(gl)                    release the cached programs and buffer
//
// WebGPU counterparts, for world-baked meshes (not skinned, retained or morphed):
//   gpuWanted(obj, mat)            "" or "o", "e", "oe": which maps read UV1
//   gpuModules(device, vs, fs, c)  vertex and fragment modules for that code
//   gpuDraw(device, pass, obj, offset, count, bindRange, buffers)
//                                  bind the five vertex slots and draw
//   gpuDispose(device)             release the per-object buffers
(function () {
  var win: any = window;
  var ext: any = win.__gosx_scene3d_asset_ext || (win.__gosx_scene3d_asset_ext = {});
  var perContext: WeakMap<any, any> = new WeakMap();

  function state(gl: any, table?: any) {
    table = table || perContext;
    var s = table.get(gl);
    if (!s) {
      s = { programs: Object.create(null), buffer: null, locations: new WeakMap() };
      table.set(gl, s);
    }
    return s;
  }

  function disposeGLState(gl: any, table: any): void {
    var s = table.get(gl);
    if (!s) return;
    for (var key in s.programs) {
      var p = s.programs[key];
      if (p) { gl.deleteProgram(p.program); gl.deleteShader(p.vertexShader); gl.deleteShader(p.fragmentShader); }
    }
    if (s.buffer) gl.deleteBuffer(s.buffer);
    table.delete(gl);
  }

  function uploadGLBuffer(gl: any, s: any, attrib: number, data: any, width: number): void {
    if (!s.buffer) s.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, s.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(attrib);
    gl.vertexAttribPointer(attrib, width, gl.FLOAT, false, 0, 0);
  }

  // The second stream of an object: a per-object array for world-baked meshes,
  // or the retained vertices of skinned and cached meshes.
  function streamOf(obj: any): any { return obj ? (obj.uvs1 || (obj.directVertices && obj.vertices && obj.vertices.uvs1) || null) : null; }
  function retainedStreamOf(obj: any): any { return obj ? (obj.uvs1 || (obj.vertices && obj.vertices.uvs1) || null) : null; }
  function colorStreamOf(obj: any): any { return obj ? (obj.colors || (obj.vertices && obj.vertices.colors) || null) : null; }

  var uv1: any = {
    failed: false,
    gpuFailed: false,
    wanted: function (obj: any, mat: any): boolean {
      return !uv1.failed && !!mat && !mat.detail && (mat.occlusionTexCoord === 1 || mat.emissiveTexCoord === 1) && !!streamOf(obj);
    },

    vertex: function (src: string): string {
      return src
        .replace("out vec2 v_uv;", "out vec2 v_uv;\nout vec2 v_uv1;\nin vec2 a_uv1;")
        .replace(/(\n[ \t]*v_uv = [^;\n]+;)/, "$1\n    v_uv1 = a_uv1;");
    },

    fragment: function (src: string): string {
      return src
        .replace("in vec2 v_uv;", "in vec2 v_uv;\nin vec2 v_uv1;\nuniform bool u_occlusionUV1;\nuniform bool u_emissiveUV1;")
        .split("texture(u_occlusionMap, materialUV)").join("texture(u_occlusionMap, u_occlusionUV1 ? v_uv1 : materialUV)")
        .split("texture(u_emissiveMap, materialUV)").join("texture(u_emissiveMap, u_emissiveUV1 ? v_uv1 : materialUV)")
        .split("texture(u_occlusionMap, v_uv)").join("texture(u_occlusionMap, u_occlusionUV1 ? v_uv1 : v_uv)")
        .split("texture(u_emissiveMap, v_uv)").join("texture(u_emissiveMap, u_emissiveUV1 ? v_uv1 : v_uv)");
    },

    // The program a draw should use, or null for the default path. creators is
    // the renderer's own factories: base and skinned build a program for the
    // variant, usable filters out one that failed to link.
    use: function (gl: any, obj: any, mat: any, skinned: boolean, creators: any): any {
      if (!uv1.wanted(obj, mat) || mat.customVertex || mat.customFragment || mat.shaderBackend) return null;
      var s = state(gl);
      var key = skinned ? "skinned" : "base";
      if (!(key in s.programs)) {
        s.programs[key] = (skinned ? creators.skinned : creators.base)(gl, false, uv1);
        // A variant that fails to build stops being wanted, so the objects
        // fall back to the default program on the next frame.
        if (!s.programs[key]) uv1.failed = true;
      }
      return creators.usable(s.programs[key]);
    },

    bind: function (gl: any, program: any, obj: any, mat: any): void {
      var s = state(gl);
      var cached = s.locations.get(program);
      if (!cached) {
        cached = {
          variant: Object.keys(s.programs).some(function (key: string) { return s.programs[key] && s.programs[key].program === program; }),
          attrib: gl.getAttribLocation(program, "a_uv1"),
          occlusion: gl.getUniformLocation(program, "u_occlusionUV1"),
          emissive: gl.getUniformLocation(program, "u_emissiveUV1"),
        };
        s.locations.set(program, cached);
      }
      // Only the variant programs declare these; the default programs skip.
      if (!cached.variant) return;
      if (cached.occlusion) gl.uniform1i(cached.occlusion, mat && mat.occlusionTexCoord === 1 ? 1 : 0);
      if (cached.emissive) gl.uniform1i(cached.emissive, mat && mat.emissiveTexCoord === 1 ? 1 : 0);
      var data = streamOf(obj);
      if (cached.attrib < 0 || !data) return;
      uploadGLBuffer(gl, s, cached.attrib, data, 2);
    },

    dispose: function (gl: any): void {
      disposeGLState(gl, perContext);
    },
  };


  // --- WebGPU -------------------------------------------------------------
  // The renderer's four vertex slots (position, normal, uv, tangent) plus a
  // fifth for the second UV set at shaderLocation 9. The vertex module carries
  // its layout, which the pipeline factory reads.
  var gpuLayout: any[] = [
    { arrayStride: 12, stepMode: "vertex", attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }] },
    { arrayStride: 12, stepMode: "vertex", attributes: [{ format: "float32x3", offset: 0, shaderLocation: 1 }] },
    { arrayStride: 8, stepMode: "vertex", attributes: [{ format: "float32x2", offset: 0, shaderLocation: 2 }] },
    { arrayStride: 16, stepMode: "vertex", attributes: [{ format: "float32x4", offset: 0, shaderLocation: 3 }] },
    { arrayStride: 8, stepMode: "vertex", attributes: [{ format: "float32x2", offset: 0, shaderLocation: 9 }] },
  ];
  var gpuStates: WeakMap<any, any> = new WeakMap();

  function gpuState(device: any, owner?: any, table?: any) {
    table = table || gpuStates;
    var k = owner || (device && device.owner) || device;
    var g = table.get(k);
    if (!g) { g = { modules: Object.create(null), buffers: new WeakMap(), owned: new Set() }; table.set(k, g); }
    return g;
  }

  function disposeGPUState(ownerOrDevice: any, table: any): void {
    var g = table.get(ownerOrDevice);
    if (!g) return;
    g.owned.forEach(function (buffer: any) { buffer.destroy(); });
    table.delete(ownerOrDevice);
  }

  function ensureGPUBuffer(device: any, obj: any, count: number, owner?: any, color?: boolean): any {
    var width = color ? 4 : 2;
    var data = color ? colorStreamOf(obj) : retainedStreamOf(obj);
    if (!data || data.length < count * width) return null;
    var table = color ? colorGpuStates : gpuStates;
    var g = gpuState(device, owner, table);
    var bytes = Math.max(16, count * width * 4);
    var entry = g.buffers.get(data);
    var revision = obj.revision === undefined ? (data.revision || 0) : obj.revision;
    if (!entry || entry.size < bytes) {
      if (entry) { entry.buffer.destroy(); g.owned.delete(entry.buffer); }
      var prefix = color ? "color0-" : "uv1-";
      entry = { size: bytes, revision: null, count: 0, buffer: device.createBuffer({ label: prefix + (obj.id || "mesh"), size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }) };
      g.buffers.set(data, entry);
      g.owned.add(entry.buffer);
    }
    if (entry.revision !== revision || entry.count !== count) {
      device.queue.writeBuffer(entry.buffer, 0, data.subarray(0, count * width));
      entry.revision = revision;
      entry.count = count;
    }
    return entry.buffer;
  }

  function wgslUV1Varying(src: string): string {
    return src.replace(/(struct VertexOutput\s*\{[^}]*)(\};)/, "$1 @location(6) uv1: vec2f, $2");
  }

  function wgslVertex(src: string): string {
    return wgslUV1Varying(src)
      .replace(/(struct VertexInput\s*\{[^}]*)(\};)/, "$1 @location(9) uv1: vec2f, $2")
      .replace("out.uv = in.uv;", "out.uv = in.uv;\n    out.uv1 = in.uv1;");
  }

  function wgslFragment(src: string, code: string): string {
    var out = wgslUV1Varying(src);
    if (code.indexOf("o") >= 0) out = out.split("textureSample(occlusionTex, occlusionSamp, materialUV)").join("textureSample(occlusionTex, occlusionSamp, in.uv1)").split("textureSample(occlusionTex, occlusionSamp, in.uv)").join("textureSample(occlusionTex, occlusionSamp, in.uv1)");
    if (code.indexOf("e") >= 0) out = out.split("textureSample(emissiveTex, emissiveSamp, materialUV)").join("textureSample(emissiveTex, emissiveSamp, in.uv1)").split("textureSample(emissiveTex, emissiveSamp, in.uv)").join("textureSample(emissiveTex, emissiveSamp, in.uv1)");
    return out;
  }

  function wgslSkinnedVertex(src: string): string {
    return wgslVertex(src);
  }

  var gpuSkinnedLayout: any[] = gpuLayout.slice(0, 4).concat([
    { arrayStride: 16, stepMode: "vertex", attributes: [{ format: "uint32x4", offset: 0, shaderLocation: 4 }] },
    { arrayStride: 16, stepMode: "vertex", attributes: [{ format: "float32x4", offset: 0, shaderLocation: 5 }] },
    gpuLayout[4],
  ]);

  uv1.wgslVertex = wgslVertex;
  uv1.wgslSkinnedVertex = wgslSkinnedVertex;
  uv1.wgslFragment = wgslFragment;
  uv1.gpuLayout = gpuLayout;
  uv1.gpuSkinnedLayout = gpuSkinnedLayout;

  function gpuUV1Code(mat: any): string {
    if (mat.detail || mat.customVertexWGSL || mat.customFragmentWGSL || mat.shaderBackend) return "";
    return (mat.occlusionTexCoord === 1 ? "o" : "") + (mat.emissiveTexCoord === 1 ? "e" : "");
  }

  uv1.gpuWanted = function (obj: any, mat: any): string {
    if (uv1.gpuFailed || !obj || !mat || !obj.uvs1 || obj.directVertices || obj.retainedGeometry || obj.computedMorph || obj.skin) return "";
    return gpuUV1Code(mat);
  };

  // Extended WebGPU selector covering retained, indexed, and skinned meshes.
  uv1.gpuWantedForMesh = function (obj: any, mat: any): string {
    if (uv1.gpuFailed || !obj || !mat || !retainedStreamOf(obj)) return "";
    return gpuUV1Code(mat);
  };

  function gpuUV1Modules(device: any, vertexSource: string, fragmentSource: string, code: string, skinned: boolean, owner?: any): any {
    var g = gpuState(device, owner);
    var key = (skinned ? "skin:" : "") + code;
    var entry = g.modules[key];
    if (!entry || entry.vertexSource !== vertexSource || entry.fragmentSource !== fragmentSource) {
      var prefix = skinned ? "pbr-skin-" : "pbr-";
      var vertex = device.createShaderModule({ label: prefix + "vert-uv1" + code, code: skinned ? wgslSkinnedVertex(vertexSource) : wgslVertex(vertexSource) });
      vertex.gosxVertexLayout = skinned ? gpuSkinnedLayout : gpuLayout;
      g.modules[key] = { vertexSource, fragmentSource, vertex, fragment: device.createShaderModule({ label: prefix + "frag-uv1" + code, code: wgslFragment(fragmentSource, code) }) };
    }
    return g.modules[key];
  }

  uv1.gpuModules = function (device: any, vertexSource: string, fragmentSource: string, code: string, owner?: any): any {
    return gpuUV1Modules(device, vertexSource, fragmentSource, code, false, owner);
  };

  uv1.gpuSkinnedModules = function (device: any, vertexSource: string, fragmentSource: string, code: string, owner?: any): any {
    return gpuUV1Modules(device, vertexSource, fragmentSource, code, true, owner);
  };

  uv1.gpuBind = function (device: any, pass: any, obj: any, slot?: number, owner?: any): boolean {
    var data = retainedStreamOf(obj);
    if (!data) return false;
    var count = Math.floor(data.length / 2);
    if (count <= 0) return false;
    var buf = ensureGPUBuffer(device, obj, count, owner);
    if (!buf) return false;
    pass.setVertexBuffer(typeof slot === "number" ? slot : 4, buf, 0, count * 8);
    return true;
  };

  // Binds the four world-mesh slots by sub-range, so the per-object UV1 buffer
  // starts at vertex 0, then draws. Returns false when a slot could not bind.
  uv1.gpuDraw = function (device: any, pass: any, obj: any, offset: number, count: number, bindRange: any, buffers: any, owner?: any): boolean {
    var data = retainedStreamOf(obj);
    if (!buffers || !data || data.length < count * 2) { uv1.gpuFailed = true; return false; }
    if (!bindRange(pass, 0, buffers.positions, offset, count) || !bindRange(pass, 1, buffers.normals, offset, count) ||
        !bindRange(pass, 2, buffers.uvs, offset, count) || !bindRange(pass, 3, buffers.tangents, offset, count)) return false;
    var buf = ensureGPUBuffer(device, obj, count, owner);
    if (!buf) { uv1.gpuFailed = true; return false; }
    pass.setVertexBuffer(4, buf, 0, count * 8);
    pass.draw(count);
    return true;
  };

  uv1.gpuDrawIndexed = function (device: any, pass: any, obj: any, indexBuffer: any, indexCount: number, indexFormat?: string, owner?: any): boolean {
    if (!uv1.gpuBind(device, pass, obj, 4, owner)) return false;
    if (indexBuffer) pass.setIndexBuffer(indexBuffer, indexFormat || "uint32");
    pass.drawIndexed(indexCount);
    return true;
  };

  uv1.gpuDispose = function (ownerOrDevice: any): void {
    disposeGPUState(ownerOrDevice, gpuStates);
  };

  // --- COLOR_0 (WebGL + WebGPU for static, retained, indexed & skinned) ---
  var colorPerContext: WeakMap<any, any> = new WeakMap();
  var colorGpuStates: WeakMap<any, any> = new WeakMap();
  var colorGpuLayout: any[] = gpuLayout.slice(0, 4).concat([
    { arrayStride: 16, stepMode: "vertex", attributes: [{ format: "float32x4", offset: 0, shaderLocation: 10 }] },
  ]);
  var colorGpuSkinnedLayout: any[] = gpuSkinnedLayout.slice(0, 6).concat(colorGpuLayout[4]);

  function colorVarying(src: string): string {
    return src.replace(/(struct VertexOutput\s*\{[^}]*)(\})/, "$1    @location(7) color0: vec4f,\n$2");
  }
  var color0: any = {
    failed: false,
    gpuFailed: false,
    gpuLayout: colorGpuLayout,
    gpuSkinnedLayout: colorGpuSkinnedLayout,

    wanted: function (obj: any, mat: any): boolean {
      return !color0.failed && !!mat && !mat.detail && !!colorStreamOf(obj);
    },

    vertex: function (src: string): string {
      return src
        .replace("out vec2 v_uv;", "out vec2 v_uv;\nout vec4 v_color0;\nin vec4 a_color0;")
        .replace(/(\n[ \t]*v_uv = [^;\n]+;)/, "$1\n    v_color0 = a_color0;");
    },

    fragment: function (src: string): string {
      return src
        .replace("in vec2 v_uv;", "in vec2 v_uv;\nin vec4 v_color0;\nuniform bool u_hasColor0;")
        .replace(/(\n[ \t]*vec4 baseColor\s*=\s*[^;\n]+;)/, "$1\n    if (u_hasColor0) baseColor *= v_color0;");
    },

    use: function (gl: any, obj: any, mat: any, skinned: boolean, creators: any): any {
      if (!color0.wanted(obj, mat) || mat.customVertex || mat.customFragment || mat.shaderBackend) return null;
      var s = state(gl, colorPerContext);
      var key = skinned ? "skin" : "base";
      if (!(key in s.programs)) {
        s.programs[key] = (skinned ? creators.skinned : creators.base)(gl, false, color0);
        if (!s.programs[key]) color0.failed = true;
      }
      return s.programs[key] || null;
    },

    bind: function (gl: any, program: any, obj: any): void {
      var s = state(gl, colorPerContext);
      var cached = s.locations.get(program);
      if (!cached) {
        cached = { attrib: gl.getAttribLocation(program, "a_color0"), flag: gl.getUniformLocation(program, "u_hasColor0") };
        s.locations.set(program, cached);
      }
      var data = colorStreamOf(obj);
      if (cached.flag !== null) gl.uniform1i(cached.flag, data ? 1 : 0);
      if (cached.attrib < 0) return;
      if (!data) { gl.disableVertexAttribArray(cached.attrib); return; }
      uploadGLBuffer(gl, s, cached.attrib, data, 4);
    },

    dispose: function (gl: any): void {
      disposeGLState(gl, colorPerContext);
    },

    gpuWanted: function (obj: any, mat: any): string {
      if (color0.gpuFailed || !obj || !mat || !colorStreamOf(obj)) return "";
      if (mat.detail || mat.customVertexWGSL || mat.customFragmentWGSL || mat.shaderBackend) return "";
      return "c";
    },

    wgslVertex: function (src: string): string {
      return colorVarying(src)
        .replace(/(struct VertexInput\s*\{[^}]*)(\})/, "$1    @location(10) color0: vec4f,\n$2")
        .replace("out.uv = in.uv;", "out.uv = in.uv;\n    out.color0 = in.color0;");
    },

    wgslSkinnedVertex: function (src: string): string {
      return color0.wgslVertex(src);
    },

    wgslFragment: function (src: string): string {
      return colorVarying(src).replace("in.instanceColor", "(in.instanceColor * in.color0)");
    },

    gpuModules: function (device: any, vertexSource: string, fragmentSource: string, skinned?: boolean, owner?: any): any {
      var g = gpuState(device, owner, colorGpuStates);
      var key = skinned ? "skin" : "base";
      if (!g.modules[key]) {
        var vertex = device.createShaderModule({ label: "pbr-vert-color0-" + key, code: skinned ? color0.wgslSkinnedVertex(vertexSource) : color0.wgslVertex(vertexSource) });
        vertex.gosxVertexLayout = skinned ? colorGpuSkinnedLayout : colorGpuLayout;
        g.modules[key] = { vertex: vertex, fragment: device.createShaderModule({ label: "pbr-frag-color0-" + key, code: color0.wgslFragment(fragmentSource) }) };
      }
      return g.modules[key];
    },

    gpuBind: function (device: any, pass: any, obj: any, slot?: number, owner?: any): boolean {
      var data = colorStreamOf(obj);
      if (!data) return false;
      var count = Math.floor(data.length / 4);
      if (count <= 0) return false;
      var buf = ensureGPUBuffer(device, obj, count, owner, true);
      if (!buf) return false;
      pass.setVertexBuffer(typeof slot === "number" ? slot : 4, buf, 0, count * 16);
      return true;
    },

    gpuDraw: function (device: any, pass: any, obj: any, offset: number, count: number, bindRange: any, buffers: any, owner?: any): boolean {
      var data = colorStreamOf(obj);
      if (!buffers || !data || data.length < count * 4) { color0.gpuFailed = true; return false; }
      if (!bindRange(pass, 0, buffers.positions, offset, count) || !bindRange(pass, 1, buffers.normals, offset, count) ||
          !bindRange(pass, 2, buffers.uvs, offset, count) || !bindRange(pass, 3, buffers.tangents, offset, count)) return false;
      var buf = ensureGPUBuffer(device, obj, count, owner, true);
      if (!buf) { color0.gpuFailed = true; return false; }
      pass.setVertexBuffer(4, buf, 0, count * 16);
      pass.draw(count);
      return true;
    },

    gpuDrawIndexed: function (device: any, pass: any, obj: any, indexBuffer: any, indexCount: number, indexFormat?: string, owner?: any): boolean {
      if (!color0.gpuBind(device, pass, obj, 4, owner)) return false;
      if (indexBuffer) pass.setIndexBuffer(indexBuffer, indexFormat || "uint32");
      pass.drawIndexed(indexCount);
      return true;
    },

    gpuDispose: function (ownerOrDevice: any): void {
      disposeGPUState(ownerOrDevice, colorGpuStates);
    },
  };

  ext.uv1 = uv1;
  ext.color0 = color0;
  ext.vertexLayout = function (hasUV1: boolean, hasColor0: boolean, skinned?: boolean): any[] {
    return gpuLayout.slice(0, 4).concat(skinned ? gpuSkinnedLayout.slice(4, 6) : [], hasUV1 ? gpuLayout[4] : [], hasColor0 ? colorGpuLayout[4] : []);
  };
})();
