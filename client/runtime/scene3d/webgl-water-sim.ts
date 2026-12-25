  // ==========================================================================
  // WebGL2 water heightfield simulation (selena GLES sim shaders).
  //
  // A fragment-shader ping-pong driver that runs the selena-compiled GLES water
  // simulation kernels (seed / drop / displacement / simulation / normal) as
  // fullscreen passes over a pair of float state textures. This is the WebGL2
  // fallback for the WebGPU compute water path (16a); the WebGPU path is
  // untouched and still consumes the *WGSL slots. Self-contained + WebGL2-only.
  //
  // State texture layout (RGBA, one texel per grid cell):
  //   x = height, y = velocity, z = surface normal X, w = surface normal Z.
  // The render passes (A2) reconstruct normalY = sqrt(max(0, 1 - z*z - w*w))
  // and use surface normal = vec3(z, normalY, w).
  // ==========================================================================

  // Local numeric coercion (kept independent of the scene-core helpers so the
  // water driver stays self-contained).
  function sceneWaterNum(value: any, fallback: any) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function sceneWaterClamp(value: any, lo: any, hi: any) {
    if (value < lo) return lo;
    if (value > hi) return hi;
    return value;
  }

  function sceneWaterAdvanceRendererClock(clock: any, nowMS: any, active: any, paused: any, options: any) {
    return sceneWaterAdvanceClock(clock, nowMS, active, paused, options);
  }

  // Grid resolution for the heightfield, matching the WebGPU clamp.
  function sceneWaterSimResolution(value: any) {
    var raw = Math.floor(sceneWaterNum(value, 256));
    if (!Number.isFinite(raw) || raw <= 0) raw = 256;
    return Math.max(16, Math.min(512, raw));
  }

  // Detect float render-target capabilities for the water state textures.
  // EXT_color_buffer_float makes RGBA32F (and RGBA16F) color-renderable in
  // WebGL2; EXT_color_buffer_half_float covers only the 16F formats. NEAREST
  // sampling is used unless OES_texture_float_linear is present.
  function sceneWaterGLFloatCaps(gl: any) {
    var colorBufferFloat = Boolean(gl.getExtension("EXT_color_buffer_float"));
    var colorBufferHalfFloat = colorBufferFloat || Boolean(gl.getExtension("EXT_color_buffer_half_float"));
    var floatLinear = Boolean(gl.getExtension("OES_texture_float_linear"));
    return {
      colorBufferFloat: colorBufferFloat,
      colorBufferHalfFloat: colorBufferHalfFloat,
      floatLinear: floatLinear,
    };
  }

  // Allocate one square float state texture wrapped in a framebuffer. Returns
  // null (and cleans up) when the FBO is not framebuffer-complete, so callers
  // can fall back to a lower-precision format.
  function sceneWaterCreateStateTarget(gl: any, size: any, internalFormat: any, dataType: any, filter: any) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, size, size, 0, gl.RGBA, dataType, null);
    scenePBRTextureParameters(gl, filter);
    var fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    var status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      return null;
    }
    return { tex: tex, fbo: fbo, size: size };
  }

  // Parse a Selena bindings.Layout descriptor (raw JSON string or parsed object).
  function sceneWaterParseDescriptor(raw: any) {
    if (!raw) return null;
    if (typeof raw === "string") {
      try { return JSON.parse(raw); } catch (e) { return null; }
    }
    if (typeof raw === "object") return raw;
    return null;
  }

  function sceneWaterTypeWidth(type: any) { return type === "vec4" ? 4 : type === "vec3" ? 3 : type === "vec2" ? 2 : 1; }
  var sceneWaterUniformLocations = new WeakMap();
  function sceneWaterUniformLocation(gl: any, program: any, name: any) {
    if (!program || !name) return null;
    var locations = sceneWaterUniformLocations.get(program);
    if (!locations) sceneWaterUniformLocations.set(program, locations = new Map());
    if (locations.has(name)) return locations.get(name);
    var loc = gl.getUniformLocation(program, name);
    locations.set(name, loc);
    return loc;
  }
  function sceneWaterForgetUniformLocations(program: any) { if (program) sceneWaterUniformLocations.delete(program); }
  function sceneWaterSetScalarUniform(gl: any, loc: any, type: any, v: any, b = 0) {
    if (type === "float") gl.uniform1f(loc, +v[b]);
    else if (type === "vec2") gl.uniform2f(loc, v[b], v[b + 1]);
    else if (type === "vec3") gl.uniform3f(loc, v[b], v[b + 1], v[b + 2]);
    else if (type === "vec4") gl.uniform4f(loc, v[b], v[b + 1], v[b + 2], v[b + 3]);
  }
  function sceneWaterSetArrayUniform(gl: any, program: any, field: any, value: any, count: any) {
    if (!value?.length) return;
    var w = sceneWaterTypeWidth(field.type), activeCount = Math.min(count, Math.floor(value.length / w));
    for (var i = 0; i < activeCount; i++) {
      var loc = sceneWaterUniformLocation(gl, program, field.name + "[" + i + "]");
      if (loc) sceneWaterSetScalarUniform(gl, loc, field.type, value, i * w);
    }
  }

  // Shared uniform-block field loop. Pass path (includeMissingArrays) must
  // route absent arrays to sceneWaterSetArrayUniform (which no-ops on them)
  // and tolerates a null values map; render path skips null/missing first.
  function sceneWaterSetBlockFields(gl: WebGL2RenderingContext, program: WebGLProgram, descriptor: any, values: any, includeMissingArrays: boolean) {
    var block = descriptor && descriptor.uniformBlock;
    var fields = block && Array.isArray(block.fields) ? block.fields : [];
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field || !field.name) continue;
      var v = includeMissingArrays ? (values ? values[field.name] : undefined) : values[field.name];
      var count = field.count && field.count > 1 ? field.count : 0;
      if (count > 0) {
        if (includeMissingArrays || (v !== undefined && v !== null)) sceneWaterSetArrayUniform(gl, program, field, v, count);
        continue;
      }
      if (v === undefined || v === null) continue;
      var loc = sceneWaterUniformLocation(gl, program, field.name);
      if (!loc) continue;
      if (field.type === "mat4") gl.uniformMatrix4fv(loc, false, v);
      else if (field.type === "mat3") gl.uniformMatrix3fv(loc, false, v);
      else if (field.type === "float") gl.uniform1f(loc, +v);
      else sceneWaterSetScalarUniform(gl, loc, field.type, v, 0);
    }
  }

  // Apply the state sampler unit, texelSize (= 1/resolution), and every
  // uniform-block field of one sim-pass descriptor. `values` maps each field
  // name to a number (scalar) or a flat numeric array (vector/array). Array
  // fields (count > 1) are uploaded per element by name. The previous-state
  // texture must already be bound to the state unit by the caller.
  function sceneWaterApplyPassUniforms(gl: any, program: any, descriptor: any, resolution: any, values: any) {
    if (!descriptor) return;
    var states = Array.isArray(descriptor.states) ? descriptor.states : [];
    for (var s = 0; s < states.length; s++) {
      var glState = states[s] && states[s].gl;
      if (glState && glState.uniform) {
        var sLoc = sceneWaterUniformLocation(gl, program, glState.uniform);
        if (sLoc) gl.uniform1i(sLoc, glState.unit || 0);
      }
    }
    var texelName = descriptor.grid && descriptor.grid.glTexelUniform;
    if (texelName) {
      var texLoc = sceneWaterUniformLocation(gl, program, texelName);
      if (texLoc) gl.uniform2f(texLoc, 1 / resolution, 1 / resolution);
    }
    sceneWaterSetBlockFields(gl, program, descriptor, values, true);
  }

  // GPU-faithful hash mirroring the WebGPU seed kernel's hash01(n)=fract(sin(n)*k).
  function sceneWaterHash01(n: any) {
    var v = Math.sin(n) * 43758.5453123;
    return v - Math.floor(v);
  }

  // Build the seed `drops[64]` uniform array (vec4: xy=uv center, w=signed
  // strength) replicating the WebGPU seedDrops kernel: per-drop hashed centers
  // and alternating polarity so a reset produces the same spread of ripples.
  function sceneWaterBuildSeedDrops(count: any, seedSalt: any, dropStrength: any) {
    count = Math.max(0, Math.min(64, Math.floor(count)));
    var out = new Float32Array(count * 4);
    for (var j = 0; j < count; j++) {
      var jf = j + 1;
      out[j * 4 + 0] = sceneWaterHash01(jf * 12.9898 + seedSalt + 0.173);
      out[j * 4 + 1] = sceneWaterHash01(jf * 78.233 + seedSalt * 1.371 + 0.719);
      out[j * 4 + 2] = 0;
      out[j * 4 + 3] = dropStrength * ((j & 1) === 0 ? -1 : 1);
    }
    return out;
  }

  // createSceneWaterSimWebGL: build a WebGL2 ping-pong heightfield water sim
  // driver from a lowered WaterSystemIR entry (camelCase JSON shape carrying the
  // *FragmentGLES / *VertexGLES sim shaders and shaderDescriptors). Returns a
  // driver object exposing per-event passes (drop / seed / displace), the
  // per-frame step (simulation + normal), the current state texture for the
  // render passes (A2), and dispose(). Returns null when float render targets
  // are unavailable or the required simulation/normal programs fail to compile.
  function sceneWaterFreeStates(gl: any, states: any): any {
    if (states) { for (var i = 0; i < states.length; i++) { gl.deleteTexture(states[i].tex); gl.deleteFramebuffer(states[i].fbo); } }
    return null;
  }

  function createSceneWaterSimWebGL(gl: any, entry: any) {
    if (!gl || !entry || typeof entry !== "object") return null;

    var resolution = sceneWaterSimResolution(entry.resolution);
    var caps = sceneWaterGLFloatCaps(gl);
    if (!caps.colorBufferFloat && !caps.colorBufferHalfFloat) return null;
    var filter = caps.floatLinear ? gl.LINEAR : gl.NEAREST;

    // Prefer RGBA32F; fall back to RGBA16F when 32F is not renderable.
    var formats = [];
    if (caps.colorBufferFloat) formats.push({ internal: gl.RGBA32F, type: gl.FLOAT });
    formats.push({ internal: gl.RGBA16F, type: gl.HALF_FLOAT });

    var states: any = null;
    for (var fi = 0; fi < formats.length; fi++) {
      var a = sceneWaterCreateStateTarget(gl, resolution, formats[fi].internal, formats[fi].type, filter);
      if (!a) continue;
      var b = sceneWaterCreateStateTarget(gl, resolution, formats[fi].internal, formats[fi].type, filter);
      if (!b) { gl.deleteTexture(a.tex); gl.deleteFramebuffer(a.fbo); continue; }
      states = [a, b];
      break;
    }
    if (!states) return null;

    // Shared fullscreen-triangle vertex (every sim shader emits the same one).
    var sharedVertex = entry.simulationVertexGLES || entry.normalVertexGLES ||
      entry.dropVertexGLES || entry.seedVertexGLES || entry.displacementVertexGLES || "";

    var descriptors = entry.shaderDescriptors && typeof entry.shaderDescriptors === "object"
      ? entry.shaderDescriptors : {};

    var passSpecs: Record<string, any> = {
      simulation: { vertex: entry.simulationVertexGLES, fragment: entry.simulationFragmentGLES, desc: "simulation" },
      normal: { vertex: entry.normalVertexGLES, fragment: entry.normalFragmentGLES, desc: "normal" },
      seed: { vertex: entry.seedVertexGLES, fragment: entry.seedFragmentGLES, desc: "seed" },
      drop: { vertex: entry.dropVertexGLES, fragment: entry.dropFragmentGLES, desc: "drop" },
      displacement: { vertex: entry.displacementVertexGLES, fragment: entry.displacementFragmentGLES, desc: "displacement" },
    };

    var programs: Record<string, any> = {};
    var compiledShaders: any[] = [];
    function compilePass(name: any) {
      var spec = passSpecs[name];
      if (!spec || !spec.fragment) return null;
      var vsSrc = spec.vertex || sharedVertex;
      if (!vsSrc) return null;
      var compiled = scenePBRBuildProgram(gl, vsSrc, spec.fragment, "Water sim (" + name + ")");
      if (!compiled) return null;
      gl.deleteShader(compiled.vertexShader); gl.deleteShader(compiled.fragmentShader);
      var prog = compiled.program;
      compiledShaders.push(prog);
      return {
        program: prog,
        descriptor: sceneWaterParseDescriptor(descriptors[spec.desc]),
      };
    }
//
    programs.simulation = compilePass("simulation");
    programs.normal = compilePass("normal");
    if (!programs.simulation || !programs.normal) {
      for (var ci = 0; ci < compiledShaders.length; ci++) gl.deleteProgram(compiledShaders[ci]);
      states = sceneWaterFreeStates(gl, states);
      return null;
    }
    programs.seed = compilePass("seed");
    programs.drop = compilePass("drop");
    programs.displacement = compilePass("displacement");

    // Empty VAO: the sim vertex shaders are attribute-less (gl_VertexID drives a
    // fullscreen triangle), but WebGL2 draws still need a VAO bound so leftover
    // attribute state from PBR draws does not bleed in.
    var emptyVAO = gl.createVertexArray();

    var current = 0; // index of the state holding the latest valid frame.

    // Resting-surface defaults, mirroring the WebGPU runtime clamps.
    var waveSpeed = sceneWaterClamp(sceneWaterNum(entry.waveSpeed, 1.0), 0, 2);
    var damping = sceneWaterClamp(sceneWaterNum(entry.damping, 0.995), 0, 1);
    var normalCellSizeX = 2 * Math.max(0.0001, sceneWaterNum(entry.poolWidth, 1)) / resolution;
    var normalCellSizeZ = 2 * Math.max(0.0001, sceneWaterNum(entry.poolLength, 1)) / resolution;
    var dropRadius = sceneWaterClamp(sceneWaterNum(entry.dropRadius, 0.05), 0.0001, 0.5);
    var dropStrength = sceneWaterClamp(sceneWaterNum(entry.dropStrength, 0.05), -1, 1);
    var seedSalt = sceneWaterNum(entry.seedSalt, (Math.random() * 4096) | 0);

    function clearState() {
      for (var k = 0; k < 2; k++) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, states[k].fbo);
        gl.viewport(0, 0, resolution, resolution);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      current = 0;
    }
    clearState();

    // Run one fullscreen pass: read the current state, write the other FBO, swap.
    function runPass(name: any, values: any) {
      var pass = programs[name];
      if (!scenePBRPassReady(gl, pass)) return false;
      var read = states[current];
      var write = states[current ^ 1];
      var unit = 0;
      var descStates = pass.descriptor && Array.isArray(pass.descriptor.states) ? pass.descriptor.states : null;
      if (descStates && descStates[0] && descStates[0].gl) unit = descStates[0].gl.unit || 0;

      gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo);
      gl.viewport(0, 0, resolution, resolution);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.useProgram(pass.program);
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, read.tex);
      sceneWaterApplyPassUniforms(gl, pass.program, pass.descriptor, resolution, values);
      // Normal reconstruction is a physical WaterSystem contract, not an
      // optional shader-layout hint. Bind the cell spacing explicitly as a
      // compatibility backstop for Selena descriptors produced before those
      // params were added (or for hosts that intentionally omit a descriptor).
      // Zero spacing collapses both tangents and normalize(0), poisoning the
      // state texture with NaNs; explicit binding keeps fallback rendering,
      // caustics, picking, and native/browser certification deterministic.
      if (name === "normal") {
        var cellXLoc = sceneWaterUniformLocation(gl, pass.program, "cellSizeX");
        var cellZLoc = sceneWaterUniformLocation(gl, pass.program, "cellSizeZ");
        if (cellXLoc !== null) gl.uniform1f(cellXLoc, normalCellSizeX);
        if (cellZLoc !== null) gl.uniform1f(cellZLoc, normalCellSizeZ);
      }
      gl.bindVertexArray(emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
      current ^= 1;
      return true;
    }

    var normalDirty = false;
    var simulationPassCount = 0;
    var normalPassCount = 0;

    // Run solver passes independently from normal reconstruction so catch-up
    // ticks can batch 2*N solver passes followed by exactly one normal pass.
    function simulate(substeps: any) {
      substeps = Math.max(0, Math.floor(sceneWaterNum(substeps, 0)));
      if (substeps <= 0) return 0;
      var simValues = { waveSpeed: waveSpeed, damping: damping };
      for (var i = 0; i < substeps; i++) runPass("simulation", simValues);
      simulationPassCount += substeps;
      normalDirty = true;
      return substeps;
    }

    function recomputeNormal() {
      if (!normalDirty) return false;
      if (!runPass("normal", { cellSizeX: normalCellSizeX, cellSizeZ: normalCellSizeZ })) return false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      normalDirty = false;
      normalPassCount++;
      return true;
    }

    function drop(opts: any) {
      if (!programs.drop) return false;
      var x = opts && opts.x != null ? +opts.x : sceneWaterNum(entry.dropX, 0);
      var z = opts && opts.z != null ? +opts.z : sceneWaterNum(entry.dropZ, 0);
      var applied = runPass("drop", { dropCenter: [sceneWaterClamp(x, -1, 1), sceneWaterClamp(z, -1, 1)], dropRadius: sceneWaterClamp(opts && opts.radius != null ? +opts.radius : dropRadius, 0.0001, 0.5), dropStrength: opts && opts.strength != null ? +opts.strength : dropStrength });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }
    function seed(opts?: any) {
      if (!programs.seed) return false;
      var count = Math.max(0, Math.min(64, Math.floor(opts && opts.count != null ? opts.count : sceneWaterNum(entry.seedDrops, 7))));
      if (count <= 0) return false;
      var radius = opts && opts.radius != null ? +opts.radius : dropRadius;
      var strength = opts && opts.strength != null ? +opts.strength : dropStrength;
      var salt = opts && opts.seedSalt != null ? +opts.seedSalt : seedSalt;
      var applied = runPass("seed", { dropCount: count, dropRadius: sceneWaterClamp(radius, 0.0001, 0.5), drops: sceneWaterBuildSeedDrops(count, salt, strength) });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }
    function displace(source: any) {
      if (!programs.displacement) return false;
      source = source || entry;
      var center = [sceneWaterNum(source.objectX, 0), sceneWaterNum(source.objectY, 0), sceneWaterNum(source.objectZ, 0)];
      var prev = source.objectPreviousSet ? [sceneWaterNum(source.objectPreviousX, center[0]), sceneWaterNum(source.objectPreviousY, center[1]), sceneWaterNum(source.objectPreviousZ, center[2])] : center;
      var spheres = null;
      if (Array.isArray(source.objectDisplacementSpheres)) {
        spheres = new Float32Array(source.objectDisplacementSpheres.length * 4);
        for (var si = 0; si < source.objectDisplacementSpheres.length; si++) {
          var sp = source.objectDisplacementSpheres[si] || {};
          spheres[si * 4] = sceneWaterNum(sp.offsetX, 0);
          spheres[si * 4 + 1] = sceneWaterNum(sp.offsetY, 0);
          spheres[si * 4 + 2] = sceneWaterNum(sp.offsetZ, 0);
          spheres[si * 4 + 3] = Math.max(0.0001, sceneWaterNum(sp.radius, 0));
        }
      }
      var applied = runPass("displacement", {
        objectKind: sceneWaterRenderObjectKind(source),
        displacementScale: Math.max(0, sceneWaterNum(source.objectDisplacementScale, 1)),
        objectCenter: center, objectPrevCenter: prev, objectRadius: sceneWaterNum(source.objectRadius, 0.1),
        objectHalfSize: [sceneWaterNum(source.objectHalfSizeX, 0.1), sceneWaterNum(source.objectHalfSizeY, 0.1), sceneWaterNum(source.objectHalfSizeZ, 0.1)],
        sphereCount: spheres ? Math.floor(spheres.length / 4) : 0, spheres: spheres,
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }
    function dispose() {
      for (var ci = 0; ci < compiledShaders.length; ci++) if (compiledShaders[ci]) { sceneWaterForgetUniformLocations(compiledShaders[ci]); gl.deleteProgram(compiledShaders[ci]); }
      compiledShaders.length = 0; programs = {}; states = sceneWaterFreeStates(gl, states);
      if (emptyVAO) { gl.deleteVertexArray(emptyVAO); emptyVAO = null; }
    }

    return {
      resolution: resolution,
      // The texture render passes (A2) sample the heightfield from this handle.
      currentStateTexture: function() { return states ? states[current].tex : null; },
      simulate: simulate,
      recomputeNormal: recomputeNormal,
      drop: drop,
      seed: seed,
      displace: displace,
      getStats: function() {
        return {
          simulationPasses: simulationPassCount,
          normalPasses: normalPassCount,
          normalDirty: normalDirty,
        };
      },
      dispose: dispose,
    };
  }
