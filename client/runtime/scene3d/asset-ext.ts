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
// WebGPU counterparts. The second UV set works on world-baked meshes only:
//   gpuWanted(obj, mat)            which maps read UV1, "o" and "e", then "c" for
//                                  vertex colors
//   gpuModules(device, vs, fs, c)  vertex and fragment modules for that code
//   gpuDraw(device, pass, obj, offset, count, bindRange, buffers)
//                                  bind the five vertex slots and draw
//   gpuDispose(device)             release the per-object buffers
//
// window.__gosx_scene3d_asset_ext.color0 does the same for vertex colors
// (COLOR_0), which multiply the base color and the opacity. A mesh can need
// both, so the renderers call uv1 alone, whose use, bind, gpuWanted, gpuModules,
// gpuBind and gpuDraw include the colors.
(function () {
  var win: any = window;
  var ext: any = win.__gosx_scene3d_asset_ext || (win.__gosx_scene3d_asset_ext = {});
  var perContext: WeakMap<any, any> = new WeakMap();

  function state(gl: any) {
    var s = perContext.get(gl);
    if (!s) {
      s = { programs: Object.create(null), buffers: Object.create(null), locations: new WeakMap() };
      perContext.set(gl, s);
    }
    return s;
  }

  // The second stream of an object: a per-object array for world-baked meshes,
  // or the retained vertices of skinned and cached meshes.
  function streamOf(obj: any): any { return obj ? (obj.uvs1 || (obj.directVertices && obj.vertices && obj.vertices.uvs1) || null) : null; }
  function retainedStreamOf(obj: any): any { return obj ? (obj.uvs1 || (obj.vertices && obj.vertices.uvs1) || null) : null; }
  // Vertex colors in the order of the mesh as it is drawn, or null.
  function colorStreamOf(obj: any): any {
    var data = obj && (obj.colors || ((obj.directVertices || obj.retainedGeometry) && obj.vertices && obj.vertices.colors));
    return data && data.length >= (obj.vertexCount || 0) * 4 ? data : null;
  }

  var both: any = {
    vertex: function (src: string): string { return color0.vertex(uv1.vertex(src)); },
    fragment: function (src: string): string { return color0.fragment(uv1.fragment(src)); },
  };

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
    // variant, and so do the names of its batches, which callers pass in place
    // of skinned. usable filters out one that failed to link. lobes says whether
    // the material reads lobe maps, and lobeFragment adds them to a shader.
    use: function (gl: any, obj: any, mat: any, skinned: boolean | string, creators: any): any {
      var u = uv1.wanted(obj, mat), c = color0.wanted(obj, mat);
      if (!(u || c) || mat.customVertex || mat.customFragment || mat.shaderBackend) return null;
      var s = state(gl), kind = skinned === true ? "skinned" : skinned || "base", lobes = creators.lobes && creators.lobes(gl, mat);
      var key = kind + (u ? ":uv1" : "") + (c ? ":color" : "") + (lobes ? ":lobes" : kind === "base" && creators.many ? ":many" : "");
      if (!(key in s.programs)) {
        var variant = u && c ? both : u ? uv1 : color0;
        s.programs[key] = creators[kind](gl, false, lobes ? {
          vertex: variant.vertex, fragment: function (src: string): string { return creators.lobeFragment(variant.fragment(src), true); },
        } : variant);
        // A variant that fails to build stops being wanted, so the objects
        // fall back to the default program on the next frame.
        if (!s.programs[key]) { if (u) uv1.failed = true; if (c) color0.failed = true; }
      }
      return creators.usable(s.programs[key]);
    },

    // direct(name, location, width) binds a stream that the renderer keeps with
    // the mesh, and returns false for the others, which are uploaded here.
    bind: function (gl: any, program: any, obj: any, mat: any, direct?: any): void {
      var s = state(gl);
      var cached = s.locations.get(program);
      if (!cached) {
        var info = Object.keys(s.programs).map(function (key: string) { return s.programs[key]; })
          .filter(function (built: any) { return built && built.program === program; })[0];
        // Asking for a location would wait for a program that is still linking.
        if (info && info.attributes && info.attributes.position === undefined) return;
        cached = !info ? {} : {
          variant: true,
          uvs1: gl.getAttribLocation(program, "a_uv1"),
          colors: gl.getAttribLocation(program, "a_color0"),
          occlusion: gl.getUniformLocation(program, "u_occlusionUV1"),
          emissive: gl.getUniformLocation(program, "u_emissiveUV1"),
        };
        s.locations.set(program, cached);
      }
      // Only the variant programs declare these; the default programs skip.
      if (!cached.variant) return;
      if (cached.occlusion) gl.uniform1i(cached.occlusion, mat && mat.occlusionTexCoord === 1 ? 1 : 0);
      if (cached.emissive) gl.uniform1i(cached.emissive, mat && mat.emissiveTexCoord === 1 ? 1 : 0);
      stream("uvs1", streamOf(obj), 2);
      stream("colors", colorStreamOf(obj), 4);

      function stream(name: string, data: any, width: number): void {
        if (cached[name] < 0 || !data || (direct && direct(name, cached[name], width))) return;
        if (!s.buffers[name]) s.buffers[name] = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, s.buffers[name]);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(cached[name]);
        gl.vertexAttribPointer(cached[name], width, gl.FLOAT, false, 0, 0);
      }
    },

    dispose: function (gl: any): void {
      var s = perContext.get(gl);
      if (!s) return;
      for (var key in s.programs) {
        var p = s.programs[key];
        if (p) { gl.deleteProgram(p.program); gl.deleteShader(p.vertexShader); gl.deleteShader(p.fragmentShader); }
      }
      for (var name in s.buffers) gl.deleteBuffer(s.buffers[name]);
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
    if (!g) { g = { modules: Object.create(null), uv1: new Map(), color0: new Map() }; gpuStates.set(k, g); }
    return g;
  }

  // The buffer of an object's extra stream. A baked mesh gets a new array in
  // every frame, so its buffer goes by its ID.
  function streamBuffer(buffers: any, name: string, device: any, obj: any, data: any, count: number, width: number): any {
    if (!data || data.length < count * width) return null;
    var bytes = Math.max(16, count * width * 4);
    var entry = buffers.get(obj.id);
    var revision = obj.revision === undefined ? (data.revision || obj.geometryRevision || 0) : obj.revision;
    if (!entry || entry.size < bytes) {
      if (entry) entry.buffer.destroy();
      entry = { size: bytes, data: null, revision: null, count: 0, buffer: device.createBuffer({ label: name + "-" + (obj.id || "mesh"), size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }) };
      buffers.set(obj.id, entry);
    }
    if (entry.data !== data || entry.revision !== revision || entry.count !== count) {
      device.queue.writeBuffer(entry.buffer, 0, data.subarray(0, count * width));
      entry.data = data;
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

  // World-baked records carry the second stream themselves. Retained records,
  // which most static models are, share it through their vertices.
  uv1.gpuWanted = function (obj: any, mat: any): string { return gpuWantedMaps(obj, mat) + color0.gpuWanted(obj, mat); };
  function gpuWantedMaps(obj: any, mat: any): string {
    if (uv1.gpuFailed || !obj || !mat || obj.computedMorph || obj.skin) return "";
    if (obj.retainedGeometry ? !(obj.vertices && obj.vertices.uvs1) : (obj.directVertices || !obj.uvs1)) return "";
    if (mat.detail || mat.customVertexWGSL || mat.customFragmentWGSL || mat.shaderBackend) return "";
    return (mat.occlusionTexCoord === 1 ? "o" : "") + (mat.emissiveTexCoord === 1 ? "e" : "");
  }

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
      var maps = code !== "c", colors = code.slice(-1) === "c", label = maps ? "uv1" + code : "color0";
      var vs = maps ? wgslVertex(vertexSource) : vertexSource, fs = maps ? wgslFragment(fragmentSource, code) : fragmentSource;
      var vertex = device.createShaderModule({ label: "pbr-vert-" + label, code: colors ? color0.wgslVertex(vs) : vs });
      vertex.gosxVertexLayout = ext.vertexLayout(maps, colors);
      g.modules[code] = { vertexSource, fragmentSource, vertex, fragment: device.createShaderModule({ label: "pbr-frag-" + label, code: colors ? color0.wgslFragment(fs) : fs }) };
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

  // The code is that of the pipeline. Without one only the second UV set binds.
  uv1.gpuBind = function (device: any, pass: any, obj: any, slot?: number, owner?: any, code?: string): boolean {
    var at = typeof slot === "number" ? slot : 4;
    if (code !== "c") {
      var data = retainedStreamOf(obj);
      var count = data ? Math.floor(data.length / 2) : 0;
      if (count <= 0) return false;
      var buf = streamBuffer(gpuState(device, owner).uv1, "uv1", device, obj, data, count, 2);
      if (!buf) { uv1.gpuFailed = true; return false; }
      pass.setVertexBuffer(at++, buf, 0, count * 8);
    }
    return !code || code.slice(-1) !== "c" || color0.gpuBind(device, pass, obj, at, owner);
  };

  // Binds the four world-mesh slots by sub-range, so the per-object buffers
  // start at vertex 0, then draws. Returns false when a slot could not bind.
  uv1.gpuDraw = function (device: any, pass: any, obj: any, offset: number, count: number, bindRange: any, buffers: any, owner?: any, code?: string): boolean {
    var data = retainedStreamOf(obj);
    if (!buffers || (code !== "c" && (!data || data.length < count * 2))) { uv1.gpuFailed = true; return false; }
    if (!bindRange(pass, 0, buffers.positions, offset, count) || !bindRange(pass, 1, buffers.normals, offset, count) ||
        !bindRange(pass, 2, buffers.uvs, offset, count) || !bindRange(pass, 3, buffers.tangents, offset, count) ||
        !uv1.gpuBind(device, pass, obj, 4, owner, code)) return false;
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
    [g.uv1, g.color0].forEach(function (buffers: any) { buffers.forEach(function (entry: any) { entry.buffer.destroy(); }); });
    gpuStates.delete(ownerOrDevice);
  };

  // --- COLOR_0 ------------------------------------------------------------
  // Every PBR shader multiplies the base color and the opacity by the color of
  // the instance. A variant multiplies the vertex color into it. The instance
  // color is flat, because it is the same for all corners; the variant blends it.
  var colorSlot: any = { arrayStride: 16, stepMode: "vertex", attributes: [{ format: "float32x4", offset: 0, shaderLocation: 10 }] };

  var color0: any = {
    slot: colorSlot,
    failed: false,
    gpuFailed: false,

    wanted: function (obj: any, mat: any): boolean {
      return !color0.failed && !!mat && !mat.detail && !!colorStreamOf(obj);
    },

    vertex: function (src: string): string {
      return src
        .replace("flat out vec4 v_instanceColor;", "out vec4 v_instanceColor;\nin vec4 a_color0;")
        .replace(/gl_Position ?= ?u_projectionMatrix/, "v_instanceColor *= a_color0;\n$&");
    },

    fragment: function (src: string): string {
      return src.replace("flat in vec4 v_instanceColor;", "in vec4 v_instanceColor;");
    },

    gpuWanted: function (obj: any, mat: any): string {
      if (color0.gpuFailed || !mat || !colorStreamOf(obj)) return "";
      return mat.detail || mat.customVertexWGSL || mat.customFragmentWGSL || mat.shaderBackend ? "" : "c";
    },

    wgslFragment: function (src: string): string {
      return src.replace(/@interpolate\(flat\)\s*(?=instanceColor)/, "");
    },

    wgslVertex: function (src: string): string {
      return color0.wgslFragment(src)
        .replace(/(struct VertexInput\s*\{[^}]*)(\};)/, "$1 @location(10) color0: vec4f, $2")
        .replace(/out\.instanceColor ?= ?vec4f\([^)]*\);/, "out.instanceColor = in.color0;")
        .replace(/out\.instanceColor ?= ?crowdTints/, "out.instanceColor *= crowdTints");
    },

    gpuModules: function (device: any, vertexSource: string, fragmentSource: string, _skinned?: boolean, owner?: any): any {
      return uv1.gpuModules(device, vertexSource, fragmentSource, "c", owner);
    },

    gpuBind: function (device: any, pass: any, obj: any, slot?: number, owner?: any): boolean {
      var data = colorStreamOf(obj);
      var count = data ? Math.floor(data.length / 4) : 0;
      if (count <= 0) return false;
      var buf = streamBuffer(gpuState(device, owner).color0, "color0", device, obj, data, count, 4);
      if (!buf) { color0.gpuFailed = true; return false; }
      pass.setVertexBuffer(typeof slot === "number" ? slot : 4, buf, 0, count * 16);
      return true;
    },

    gpuDrawIndexed: function (device: any, pass: any, obj: any, indexBuffer: any, indexCount: number, indexFormat?: string, owner?: any): boolean {
      if (!color0.gpuBind(device, pass, obj, 4, owner)) return false;
      if (indexBuffer) pass.setIndexBuffer(indexBuffer, indexFormat || "uint32");
      pass.drawIndexed(indexCount);
      return true;
    },

    // The colors live with the second UV set.
    gpuDispose: uv1.gpuDispose,
  };

  ext.uv1 = uv1;
  ext.color0 = color0;
  ext.vertexLayout = function (hasUV1: boolean, hasColor0: boolean, skinned?: boolean): any[] {
    return gpuLayout.slice(0, 4).concat(skinned ? gpuSkinnedLayout.slice(4, 6) : [], hasUV1 ? gpuLayout[4] : [], hasColor0 ? colorSlot : []);
  };
})();
