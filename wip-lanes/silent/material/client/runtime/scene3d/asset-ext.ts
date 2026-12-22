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

  function state(gl: any) {
    var s = perContext.get(gl);
    if (!s) {
      s = { programs: Object.create(null), buffer: null, locations: new WeakMap() };
      perContext.set(gl, s);
    }
    return s;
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

    // The bundle build shortens the shader's spacing, so the patterns allow
    // both spellings.
    vertex: function (src: string): string {
      return src
        .replace("out vec2 v_uv;", "out vec2 v_uv;\nout vec2 v_uv1;\nin vec2 a_uv1;")
        .replace(/(\n[ \t]*v_uv ?= ?[^;\n]+;)/, "$1\n    v_uv1 = a_uv1;");
    },

    fragment: function (src: string): string {
      return src
        .replace("in vec2 v_uv;", "in vec2 v_uv;\nin vec2 v_uv1;\nuniform bool u_occlusionUV1;\nuniform bool u_emissiveUV1;")
        .replace(/texture\(u_occlusionMap, ?(materialUV|v_uv)\)/g, "texture(u_occlusionMap, u_occlusionUV1 ? v_uv1 : $1)")
        .replace(/texture\(u_emissiveMap, ?(materialUV|v_uv)\)/g, "texture(u_emissiveMap, u_emissiveUV1 ? v_uv1 : $1)");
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
      if (!s.buffer) s.buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, s.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(cached.attrib);
      gl.vertexAttribPointer(cached.attrib, 2, gl.FLOAT, false, 0, 0);
    },

    dispose: function (gl: any): void {
      var s = perContext.get(gl);
      if (!s) return;
      for (var key in s.programs) {
        var p = s.programs[key];
        if (p) { gl.deleteProgram(p.program); gl.deleteShader(p.vertexShader); gl.deleteShader(p.fragmentShader); }
      }
      if (s.buffer) gl.deleteBuffer(s.buffer);
      perContext.delete(gl);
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

  function gpuState(device: any, owner?: any) {
    var k = owner || (device && device.owner) || device;
    var g = gpuStates.get(k);
    if (!g) { g = { modules: Object.create(null), buffers: new WeakMap(), owned: new Set() }; gpuStates.set(k, g); }
    return g;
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

  function ensureUV1GPUBuffer(device: any, obj: any, count: number, owner?: any): any {
    var data = retainedStreamOf(obj);
    if (!data || data.length < count * 2) return null;
    var g = gpuState(device, owner);
    var bytes = Math.max(16, count * 8);
    var entry = g.buffers.get(data);
    var revision = obj.revision === undefined ? (data.revision || obj.geometryRevision || 0) : obj.revision;
    if (!entry || entry.size < bytes) {
      if (entry) { entry.buffer.destroy(); g.owned.delete(entry.buffer); }
      entry = { size: bytes, revision: null, count: 0, buffer: device.createBuffer({ label: "uv1-" + (obj.id || "mesh"), size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }) };
      g.buffers.set(data, entry);
      g.owned.add(entry.buffer);
    }
    if (entry.revision !== revision || entry.count !== count) {
      device.queue.writeBuffer(entry.buffer, 0, data.subarray(0, count * 2));
      entry.revision = revision;
      entry.count = count;
    }
    return entry.buffer;
  }

  uv1.wgslVertex = wgslVertex;
  uv1.wgslSkinnedVertex = wgslSkinnedVertex;
  uv1.wgslFragment = wgslFragment;
  uv1.gpuLayout = gpuLayout;
  uv1.gpuSkinnedLayout = gpuSkinnedLayout;

  // World-baked records carry the second stream themselves. Retained records,
  // which most static models are, share it through their vertices.
  uv1.gpuWanted = function (obj: any, mat: any): string {
    if (uv1.gpuFailed || !obj || !mat || obj.computedMorph || obj.skin) return "";
    if (obj.retainedGeometry ? !(obj.vertices && obj.vertices.uvs1) : (obj.directVertices || !obj.uvs1)) return "";
    if (mat.detail || mat.customVertexWGSL || mat.customFragmentWGSL || mat.shaderBackend) return "";
    return (mat.occlusionTexCoord === 1 ? "o" : "") + (mat.emissiveTexCoord === 1 ? "e" : "");
  };

  // Extended WebGPU selector covering retained, indexed, and skinned meshes.
  uv1.gpuWantedForMesh = function (obj: any, mat: any): string {
    if (uv1.gpuFailed || !obj || !mat || !retainedStreamOf(obj)) return "";
    if (mat.detail || mat.customVertexWGSL || mat.customFragmentWGSL || mat.shaderBackend) return "";
    return (mat.occlusionTexCoord === 1 ? "o" : "") + (mat.emissiveTexCoord === 1 ? "e" : "");
  };

  uv1.gpuModules = function (device: any, vertexSource: string, fragmentSource: string, code: string, owner?: any): any {
    var g = gpuState(device, owner);
    var entry = g.modules[code];
    if (!entry || entry.vertexSource !== vertexSource || entry.fragmentSource !== fragmentSource) {
      var vertex = device.createShaderModule({ label: "pbr-vert-uv1" + code, code: wgslVertex(vertexSource) });
      vertex.gosxVertexLayout = gpuLayout;
      g.modules[code] = { vertexSource, fragmentSource, vertex, fragment: device.createShaderModule({ label: "pbr-frag-uv1" + code, code: wgslFragment(fragmentSource, code) }) };
    }
    return g.modules[code];
  };

  uv1.gpuSkinnedModules = function (device: any, vertexSource: string, fragmentSource: string, code: string, owner?: any): any {
    var g = gpuState(device, owner);
    var key = "skin:" + code;
    if (!g.modules[key]) {
      var vertex = device.createShaderModule({ label: "pbr-skin-vert-uv1" + code, code: wgslSkinnedVertex(vertexSource) });
      vertex.gosxVertexLayout = gpuSkinnedLayout;
      g.modules[key] = { vertex: vertex, fragment: device.createShaderModule({ label: "pbr-skin-frag-uv1" + code, code: wgslFragment(fragmentSource, code) }) };
    }
    return g.modules[key];
  };

  uv1.gpuBind = function (device: any, pass: any, obj: any, slot?: number, owner?: any): boolean {
    var data = retainedStreamOf(obj);
    if (!data) return false;
    var count = Math.floor(data.length / 2);
    if (count <= 0) return false;
    var buf = ensureUV1GPUBuffer(device, obj, count, owner);
    if (!buf) { uv1.gpuFailed = true; return false; }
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
    var buf = ensureUV1GPUBuffer(device, obj, count, owner);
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
    var g = gpuStates.get(ownerOrDevice);
    if (!g) return;
    g.owned.forEach(function (buffer: any) { buffer.destroy(); });
    gpuStates.delete(ownerOrDevice);
  };

  // --- COLOR_0 (WebGL + WebGPU for static, retained, indexed & skinned) ---
  var colorPerContext: WeakMap<any, any> = new WeakMap();
  var colorGpuStates: WeakMap<any, any> = new WeakMap();
  var colorGpuLayout: any[] = gpuLayout.slice(0, 4).concat([
    { arrayStride: 16, stepMode: "vertex", attributes: [{ format: "float32x4", offset: 0, shaderLocation: 10 }] },
  ]);
  var colorGpuSkinnedLayout: any[] = gpuSkinnedLayout.slice(0, 6).concat(colorGpuLayout[4]);

  function colorGLState(gl: any): any {
    var s = colorPerContext.get(gl);
    if (!s) { s = { programs: Object.create(null), buffer: null, locations: new WeakMap() }; colorPerContext.set(gl, s); }
    return s;
  }

  function colorGPUState(device: any, owner?: any): any {
    var k = owner || (device && device.owner) || device;
    var g = colorGpuStates.get(k);
    if (!g) { g = { modules: Object.create(null), buffers: new WeakMap(), owned: new Set() }; colorGpuStates.set(k, g); }
    return g;
  }

  function ensureColorGPUBuffer(device: any, obj: any, count: number, owner?: any): any {
    var data = colorStreamOf(obj);
    if (!data || data.length < count * 4) return null;
    var g = colorGPUState(device, owner);
    var bytes = Math.max(16, count * 16);
    var entry = g.buffers.get(data);
    var revision = obj.revision === undefined ? (data.revision || 0) : obj.revision;
    if (!entry || entry.size < bytes) {
      if (entry) { entry.buffer.destroy(); g.owned.delete(entry.buffer); }
      entry = { size: bytes, revision: null, count: 0, buffer: device.createBuffer({ label: "color0-" + (obj.id || "mesh"), size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }) };
      g.buffers.set(data, entry);
      g.owned.add(entry.buffer);
    }
    if (entry.revision !== revision || entry.count !== count) {
      device.queue.writeBuffer(entry.buffer, 0, data.subarray(0, count * 4));
      entry.revision = revision;
      entry.count = count;
    }
    return entry.buffer;
  }

  function wgslColorVarying(src: string): string {
    return src.replace(/(struct VertexOutput\s*\{[^}]*)(\};)/, "$1 @location(7) color0: vec4f, $2");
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
        .replace(/(\n[ \t]*v_uv ?= ?[^;\n]+;)/, "$1\n    v_color0 = a_color0;");
    },

    // COLOR_0 multiplies the base colour and alpha, as glTF defines it,
    // wherever the instance colour does.
    fragment: function (src: string): string {
      return src
        .replace("in vec2 v_uv;", "in vec2 v_uv;\nin vec4 v_color0;")
        .replace(/v_instanceColor\.(rgb|a)\b/g, "(v_instanceColor * v_color0).$1");
    },

    use: function (gl: any, obj: any, mat: any, skinned: boolean, creators: any): any {
      if (!color0.wanted(obj, mat) || mat.customVertex || mat.customFragment || mat.shaderBackend) return null;
      var s = colorGLState(gl);
      var key = skinned ? "skin" : "base";
      if (!(key in s.programs)) {
        s.programs[key] = (skinned ? creators.skinned : creators.base)(gl, false, color0);
        if (!s.programs[key]) color0.failed = true;
      }
      return s.programs[key] || null;
    },

    bind: function (gl: any, program: any, obj: any): void {
      var s = colorGLState(gl);
      var at = s.locations.get(program);
      if (at === undefined) s.locations.set(program, at = gl.getAttribLocation(program, "a_color0"));
      var data = colorStreamOf(obj);
      if (at < 0 || !data) return;
      if (!s.buffer) s.buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, s.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, 4, gl.FLOAT, false, 0, 0);
    },

    dispose: function (gl: any): void {
      var s = colorPerContext.get(gl);
      if (!s) return;
      for (var key in s.programs) {
        var p = s.programs[key];
        if (p) { gl.deleteProgram(p.program); gl.deleteShader(p.vertexShader); gl.deleteShader(p.fragmentShader); }
      }
      if (s.buffer) gl.deleteBuffer(s.buffer);
      colorPerContext.delete(gl);
    },

    gpuWanted: function (obj: any, mat: any): string {
      if (color0.gpuFailed || !obj || !mat || !colorStreamOf(obj)) return "";
      if (mat.detail || mat.customVertexWGSL || mat.customFragmentWGSL || mat.shaderBackend) return "";
      return "c";
    },

    wgslVertex: function (src: string): string {
      return wgslColorVarying(src)
        .replace(/(struct VertexInput\s*\{[^}]*)(\};)/, "$1 @location(10) color0: vec4f, $2")
        .replace("out.uv = in.uv;", "out.uv = in.uv;\n    out.color0 = in.color0;");
    },

    wgslSkinnedVertex: function (src: string): string {
      return color0.wgslVertex(src);
    },

    wgslFragment: function (src: string): string {
      return wgslColorVarying(src).replace(/in\.instanceColor(\.(rgb|a))\b/g, "(in.instanceColor * in.color0)$1");
    },

    gpuModules: function (device: any, vertexSource: string, fragmentSource: string, skinned?: boolean, owner?: any): any {
      var g = colorGPUState(device, owner);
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
      var buf = ensureColorGPUBuffer(device, obj, count, owner);
      if (!buf) return false;
      pass.setVertexBuffer(typeof slot === "number" ? slot : 4, buf, 0, count * 16);
      return true;
    },

    gpuDraw: function (device: any, pass: any, obj: any, offset: number, count: number, bindRange: any, buffers: any, owner?: any): boolean {
      var data = colorStreamOf(obj);
      if (!buffers || !data || data.length < count * 4) { color0.gpuFailed = true; return false; }
      if (!bindRange(pass, 0, buffers.positions, offset, count) || !bindRange(pass, 1, buffers.normals, offset, count) ||
          !bindRange(pass, 2, buffers.uvs, offset, count) || !bindRange(pass, 3, buffers.tangents, offset, count)) return false;
      var buf = ensureColorGPUBuffer(device, obj, count, owner);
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
      var g = colorGpuStates.get(ownerOrDevice);
      if (!g) return;
      g.owned.forEach(function (buffer: any) { buffer.destroy(); });
      colorGpuStates.delete(ownerOrDevice);
    },
  };

  // --- What the renderers call ----------------------------------------------
  // One entry for both streams and for per-map texture transforms, because one
  // program must serve a material that has several. A code names what a draw
  // reads: "o" and "e" the maps on UV1, "c" the vertex colours, and after "|"
  // the maps that are moved against the base colour map, each with its matrix.
  var LAYER_MAPS = "clearcoatMap clearcoatRoughnessMap clearcoatNormalMap sheenColorMap sheenRoughnessMap iridescenceMap iridescenceThicknessMap anisotropyMap transmissionMap diffuseTransmissionMap diffuseTransmissionColorMap".split(" ");
  // The atlas layer of each PBR layer map, on WebGL2 and on WebGPU.
  var LAYERS: Record<string, number[]> = {
    clearcoat: [0, 0], clearcoatRoughness: [0, 0], clearcoatNormal: [1, 1], sheenColor: [2, 2], sheenRoughness: [3, 3],
    iridescence: [4, 4], iridescenceThickness: [4, 4], anisotropy: [5, 5], transmission: [6, 6],
    diffuseTransmission: [8, 10], diffuseTransmissionColor: [9, 11],
  };
  var warned = false;

  // Detail programs read neither vertex colours nor moved maps.
  function drawable(mat: any): boolean {
    return !!mat && !mat.customVertex && !mat.customFragment && !mat.customVertexWGSL && !mat.customFragmentWGSL && !mat.shaderBackend;
  }

  function detailed(mat: any, extra: boolean): boolean {
    if (!mat.detail) return false;
    if (extra && !warned) { warned = true; console.warn("[gosx] a material with detail textures draws neither vertex colours nor per-map texture transforms"); }
    return true;
  }

  function colorDrawn(obj: any, mat: any): boolean {
    var colored = drawable(mat) && !!colorStreamOf(obj);
    return colored && !detailed(mat, colored);
  }

  function transforms(mat: any): string {
    var descriptors = drawable(mat) && mat.textureDescriptors;
    var out = "";
    for (var slot in descriptors || null) {
      var m = descriptors[slot] && descriptors[slot].uvRelative;
      if (m && m.length === 6) out += slot + ":" + Array.prototype.map.call(m, function (n: any) { return Number(n).toFixed(6); }).join(",") + ";";
    }
    return out && !detailed(mat, true) ? out : "";
  }

  // Moves each map's read by its matrix. The vertex UVs stay where the base
  // colour map wants them.
  function moveMaps(src: string, code: string, wgsl: boolean): string {
    var moved: Record<number, boolean> = {};
    code.split(";").forEach(function (entry: string) {
      var parts = entry.split(":");
      var slot = parts[0], m = (parts[1] || "").split(",");
      if (m.length !== 6) return;
      var move = function (uv: string): string {
        var v = wgsl ? "vec3f(" : "vec3(";
        var at = v + uv + ", 1.0)";
        return (wgsl ? "vec2f(" : "vec2(") + "dot(" + v + m.slice(0, 3).join(", ") + "), " + at + "), dot(" + v + m.slice(3).join(", ") + "), " + at + "))";
      };
      var layer = LAYERS[slot] ? LAYERS[slot][wgsl ? 1 : 0] : -1;
      if (layer >= 0) {
        if (!moved[layer]) src = src.replace(new RegExp("gosxLobeMap\\(" + layer + ", ?uv\\)", "g"), "gosxLobeMap(" + layer + ", " + move("uv") + ")");
        moved[layer] = true;
        return;
      }
      var call = wgsl ? "(textureSample\\(" + slot + "Tex, ?" + slot + "Samp, ?)" : "(texture\\(u_" + slot + "Map, ?)";
      src = src.replace(new RegExp(call + "(materialUV|in\\.uv\\b|uv\\b)", "g"), function (_all: string, head: string, uv: string) { return head + move(uv); });
    });
    return src;
  }

  var streams: any = {
    wanted: function (obj: any, mat: any): boolean {
      return uv1.wanted(obj, mat) || colorDrawn(obj, mat) || !!transforms(mat);
    },

    use: function (gl: any, obj: any, mat: any, skinned: boolean, creators: any): any {
      var color = colorDrawn(obj, mat), moved = transforms(mat);
      if (!color && !moved) return uv1.use(gl, obj, mat, skinned, creators);
      var second = uv1.wanted(obj, mat);
      var layers = LAYER_MAPS.some(function (key: string) { return Boolean(mat[key]); });
      // Kept with the UV1 programs, so that uv1.bind sets their flags.
      var programs = state(gl).programs;
      var key = [skinned, color, second, layers, moved].join(" ");
      if (!(key in programs)) {
        programs[key] = (skinned ? creators.skinned : creators.base)(gl, false, {
          vertex: function (src: string) {
            var out = second ? uv1.vertex(src) : src;
            return color ? color0.vertex(out) : out;
          },
          fragment: function (src: string) {
            // The line sceneWebGLPBRLobeFragment switches, which lives in the renderer's chunk.
            var out = layers ? src.replace("#define GOSX_PBR_LOBE_MAPS 0", "#define GOSX_PBR_LOBE_MAPS 1\nuniform highp sampler2DArray u_pbrLobeMaps;") : src;
            if (second) out = uv1.fragment(out);
            if (color) out = color0.fragment(out);
            return moveMaps(out, moved, false);
          },
        });
      }
      return creators.usable(programs[key]);
    },

    bind: uv1.bind,
    // Runs after the vertex array is bound, because that holds no colour slot.
    bindColor: color0.bind,

    gpuWanted: function (obj: any, mat: any): string {
      var code = (obj && (obj.skin || obj.computedMorph) ? "" : uv1.gpuWanted(obj, mat)) + (colorDrawn(obj, mat) ? "c" : "");
      var moved = transforms(mat);
      return moved ? code + "|" + moved : code;
    },

    gpuModules: function (device: any, vertexSource: string, fragmentSource: string, code: string, owner?: any): any {
      var flags = code.split("|")[0], moved = code.slice(flags.length + 1);
      var color = flags.indexOf("c") >= 0, second = flags.replace("c", "") !== "";
      if (!color && !moved) return uv1.gpuModules(device, vertexSource, fragmentSource, code, owner);
      var g = colorGPUState(device, owner);
      var entry = g.modules[code];
      if (!entry || entry.vertexSource !== vertexSource || entry.fragmentSource !== fragmentSource) {
        var vs = second ? wgslVertex(vertexSource) : vertexSource;
        var fs = second ? wgslFragment(fragmentSource, flags) : fragmentSource;
        var vertex = device.createShaderModule({ label: "pbr-vert-" + flags, code: color ? color0.wgslVertex(vs) : vs });
        vertex.gosxVertexLayout = ext.vertexLayout(second, color);
        g.modules[code] = entry = { vertexSource, fragmentSource, vertex, fragment: device.createShaderModule({ label: "pbr-frag-" + flags, code: moveMaps(color ? color0.wgslFragment(fs) : fs, moved, true) }) };
      }
      return entry;
    },

    // Binds the extra slots from slot on, each from its own first vertex.
    gpuBind: function (device: any, pass: any, obj: any, slot: number, owner: any, code: string): boolean {
      var flags = code.split("|")[0], second = flags.replace("c", "") !== "";
      if (second && !uv1.gpuBind(device, pass, obj, slot, owner)) return false;
      return flags.indexOf("c") < 0 || color0.gpuBind(device, pass, obj, second ? slot + 1 : slot, owner);
    },

    gpuDraw: function (device: any, pass: any, obj: any, offset: number, count: number, bindRange: any, buffers: any, owner: any, code: string): boolean {
      if (!buffers || !bindRange(pass, 0, buffers.positions, offset, count) || !bindRange(pass, 1, buffers.normals, offset, count) ||
          !bindRange(pass, 2, buffers.uvs, offset, count) || !bindRange(pass, 3, buffers.tangents, offset, count) ||
          !streams.gpuBind(device, pass, obj, 4, owner, code)) return false;
      pass.draw(count);
      return true;
    },
  };

  ext.uv1 = uv1;
  ext.color0 = color0;
  ext.streams = streams;
  ext.vertexLayout = function (hasUV1: boolean, hasColor0: boolean, skinned?: boolean): any[] {
    return gpuLayout.slice(0, 4).concat(skinned ? gpuSkinnedLayout.slice(4, 6) : [], hasUV1 ? gpuLayout[4] : [], hasColor0 ? colorGpuLayout[4] : []);
  };
})();
