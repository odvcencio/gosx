export function installGLMeter() {
  const Constructor = globalThis.WebGL2RenderingContext;
  if (!Constructor || !Constructor.prototype) {
    throw new Error("GL meter requires WebGL2RenderingContext");
  }

  let liveBytes = 0;
  let peakBytes = 0;
  const contexts = new WeakMap();
  const allocations = new WeakMap();
  const patchedExtensions = new WeakSet();

  const updateTotal = (delta) => {
    liveBytes = Math.max(0, liveBytes + delta);
    peakBytes = Math.max(peakBytes, liveBytes);
  };

  const finalizer = new FinalizationRegistry((record) => {
    if (!record.active) return;
    record.state.records.delete(record);
    updateTotal(-record.bytes);
    record.bytes = 0;
    record.parts.clear();
    record.active = false;
  });

  const clearRecord = (record) => {
    if (!record.active) return;
    updateTotal(-record.bytes);
    record.bytes = 0;
    record.parts.clear();
    record.state.records.delete(record);
    record.active = false;
    finalizer.unregister(record);
  };

  const clearContext = (state) => {
    for (const record of state.records) clearRecord(record);
    state.generation += 1;
  };

  const stateFor = (context) => {
    if (!context || (typeof context !== "object" && typeof context !== "function")) return null;
    let state = contexts.get(context);
    if (state) return state;
    state = { records: new Set(), generation: 0 };
    contexts.set(context, state);
    try {
      const canvas = context.canvas;
      if (canvas && typeof canvas.addEventListener === "function") {
        canvas.addEventListener("webglcontextlost", () => clearContext(state), false);
      }
    } catch (_) {
      // A canvas-less or unusual context still supports explicit deletion tracking.
    }
    return state;
  };

  const activate = (resource, state) => {
    if (!resource || (typeof resource !== "object" && typeof resource !== "function")) return null;
    let record = allocations.get(resource);
    if (!record) {
      record = { state, generation: state.generation, parts: new Map(), bytes: 0, active: false };
      allocations.set(resource, record);
    }
    if (record.generation !== state.generation) {
      record.generation = state.generation;
      record.parts.clear();
      record.bytes = 0;
      record.active = false;
    }
    if (!record.active) {
      record.active = true;
      state.records.add(record);
      finalizer.register(resource, record, record);
    }
    return record;
  };

  const setPart = (resource, state, key, bytes) => {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    const record = activate(resource, state);
    if (!record) return;
    const previous = record.parts.get(key) || 0;
    record.parts.set(key, bytes);
    record.bytes += bytes - previous;
    updateTotal(bytes - previous);
  };

  const replaceParts = (resource, state, parts) => {
    const record = activate(resource, state);
    if (!record) return;
    updateTotal(-record.bytes);
    record.bytes = 0;
    record.parts.clear();
    for (const [key, bytes] of parts) {
      record.parts.set(key, bytes);
      record.bytes += bytes;
    }
    updateTotal(record.bytes);
  };

  const deleteResource = (resource) => {
    if (!resource) return;
    const record = allocations.get(resource);
    if (!record) return;
    clearRecord(record);
    allocations.delete(resource);
  };

  const formatBytes = new Map();
  // Use the context's enum values when present; WebGL2 enum numbers are stable.
  const enumContext = Object.create(Constructor.prototype);
  const formatNames = [
    ["R8 R8_SNORM R8I R8UI", 1], ["R16F R16I R16UI", 2], ["R32F R32I R32UI", 4],
    ["RG8 RG8_SNORM RG8I RG8UI", 2], ["RG16F RG16I RG16UI", 4], ["RG32F RG32I RG32UI", 8],
    ["RGB8 RGB8_SNORM SRGB8 RGB8I RGB8UI", 3], ["RGB565 RGBA4 RGB5_A1", 2],
    ["RGB16F RGB16I RGB16UI", 6], ["RGB32F RGB32I RGB32UI", 12], ["RGB10_A2 RGB10_A2UI R11F_G11F_B10F RGB9_E5", 4],
    ["RGBA8 RGBA8_SNORM SRGB8_ALPHA8 RGBA8I RGBA8UI", 4], ["RGBA16F RGBA16I RGBA16UI", 8],
    ["RGBA32F RGBA32I RGBA32UI", 16], ["DEPTH_COMPONENT16", 2],
    ["DEPTH_COMPONENT24 DEPTH_COMPONENT32F", 4], ["DEPTH24_STENCIL8", 4],
    ["DEPTH32F_STENCIL8", 8], ["STENCIL_INDEX8", 1],
  ];
  for (const [names, bytes] of formatNames) {
    for (const name of names.split(" ")) {
      const value = enumContext[name];
      if (typeof value === "number") formatBytes.set(value, bytes);
    }
  }

  const packedTypes = new Map();
  const addTypes = (names, bytes) => {
    for (const name of names.split(" ")) {
      const value = enumContext[name];
      if (typeof value === "number") packedTypes.set(value, bytes);
    }
  };
  addTypes("UNSIGNED_SHORT_4_4_4_4 UNSIGNED_SHORT_5_5_5_1 UNSIGNED_SHORT_5_6_5", 2);
  addTypes("UNSIGNED_INT_2_10_10_10_REV UNSIGNED_INT_10F_11F_11F_REV UNSIGNED_INT_5_9_9_9_REV UNSIGNED_INT_24_8", 4);
  addTypes("FLOAT_32_UNSIGNED_INT_24_8_REV", 8);

  const scalarTypeBytes = new Map();
  const addScalarTypes = (names, bytes) => {
    for (const name of names.split(" ")) {
      const value = enumContext[name];
      if (typeof value === "number") scalarTypeBytes.set(value, bytes);
    }
  };
  addScalarTypes("BYTE UNSIGNED_BYTE", 1);
  addScalarTypes("SHORT UNSIGNED_SHORT HALF_FLOAT", 2);
  addScalarTypes("INT UNSIGNED_INT FLOAT", 4);

  const bytesPerTexel = (internalFormat, type, hasType) => {
    if (formatBytes.has(internalFormat)) return formatBytes.get(internalFormat);
    if (!hasType) throw new Error(`GL meter: unsupported WebGL2 format ${internalFormat}`);
    const packed = packedTypes.get(type);
    const gl = enumContext;
    if (internalFormat === gl.DEPTH_COMPONENT) {
      const bytes = scalarTypeBytes.get(type);
      if (bytes === 2 || bytes === 4) return bytes;
    } else if (internalFormat === gl.DEPTH_STENCIL) {
      if (type === gl.UNSIGNED_INT_24_8) return 4;
      if (type === gl.FLOAT_32_UNSIGNED_INT_24_8_REV) return 8;
    } else {
      const components = new Map([[gl.RED, 1], [gl.RG, 2], [gl.RGB, 3], [gl.RGBA, 4]]).get(internalFormat);
      if (components && packed) return packed;
      const scalar = scalarTypeBytes.get(type);
      if (components && scalar) return components * scalar;
    }
    throw new Error(`GL meter: unsupported WebGL2 format ${internalFormat}`);
  };

  const bindingForBuffer = (gl, target) => {
    const bindings = new Map([
      [gl.ARRAY_BUFFER, gl.ARRAY_BUFFER_BINDING], [gl.ELEMENT_ARRAY_BUFFER, gl.ELEMENT_ARRAY_BUFFER_BINDING],
      [gl.COPY_READ_BUFFER, gl.COPY_READ_BUFFER_BINDING], [gl.COPY_WRITE_BUFFER, gl.COPY_WRITE_BUFFER_BINDING],
      [gl.PIXEL_PACK_BUFFER, gl.PIXEL_PACK_BUFFER_BINDING], [gl.PIXEL_UNPACK_BUFFER, gl.PIXEL_UNPACK_BUFFER_BINDING],
      [gl.TRANSFORM_FEEDBACK_BUFFER, gl.TRANSFORM_FEEDBACK_BUFFER_BINDING], [gl.UNIFORM_BUFFER, gl.UNIFORM_BUFFER_BINDING],
    ]);
    const binding = bindings.get(target);
    if (binding === undefined) return null;
    try { return gl.getParameter(binding); } catch (_) { return null; }
  };

  const bindingForTexture = (gl, target) => {
    if (target === gl.TEXTURE_2D) {
      try { return { resource: gl.getParameter(gl.TEXTURE_BINDING_2D), key: target }; } catch (_) { return null; }
    }
    const faces = [gl.TEXTURE_CUBE_MAP_POSITIVE_X, gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
      gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y,
      gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_NEGATIVE_Z];
    if (faces.includes(target)) {
      try { return { resource: gl.getParameter(gl.TEXTURE_BINDING_CUBE_MAP), key: target }; } catch (_) { return null; }
    }
    return null;
  };

  const install = (name, makeWrapper) => {
    const descriptor = Object.getOwnPropertyDescriptor(Constructor.prototype, name);
    if (!descriptor || typeof descriptor.value !== "function") return;
    Object.defineProperty(Constructor.prototype, name, { ...descriptor, value: makeWrapper(descriptor.value) });
  };

  install("bufferData", (original) => function (...args) {
    const state = stateFor(this);
    const resource = bindingForBuffer(this, args[0]);
    const value = args[1];
    let bytes = null;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) bytes = value;
    else if (value && Number.isFinite(value.byteLength) && value.byteLength >= 0) {
      const elementBytes = Number.isFinite(value.BYTES_PER_ELEMENT) ? value.BYTES_PER_ELEMENT : 1;
      const offset = Number.isInteger(args[3]) && args[3] >= 0 ? args[3] : 0;
      const length = Number.isInteger(args[4]) && args[4] >= 0 ? args[4] : null;
      bytes = length === null ? Math.max(0, value.byteLength - offset * elementBytes) : length * elementBytes;
    }
    const result = Reflect.apply(original, this, args);
    if (state && resource && bytes !== null) setPart(resource, state, "buffer", bytes);
    return result;
  });

  install("texImage2D", (original) => function (...args) {
    const gl = this;
    const target = args[0];
    const level = args[1];
    const internalFormat = args[2];
    let width;
    let height;
    let type;
    if (args.length >= 9) {
      width = args[3];
      height = args[4];
      type = args[7];
    } else {
      const source = args[5];
      type = args[4];
      const dimension = (object, names) => {
        for (const name of names) if (object && Number.isFinite(object[name])) return object[name];
        return NaN;
      };
      width = dimension(source, ["videoWidth", "naturalWidth", "displayWidth", "width"]);
      height = dimension(source, ["videoHeight", "naturalHeight", "displayHeight", "height"]);
    }
    const texelBytes = bytesPerTexel(internalFormat, type, true);
    const binding = bindingForTexture(gl, target);
    const state = stateFor(gl);
    const bytes = width * height * texelBytes;
    const result = Reflect.apply(original, gl, args);
    if (state && binding && Number.isInteger(level) && level >= 0 && Number.isFinite(bytes) && bytes >= 0) {
      setPart(binding.resource, state, `${binding.key}:${level}`, bytes);
    }
    return result;
  });

  install("texStorage2D", (original) => function (...args) {
    const gl = this;
    const [target, levels, internalFormat, width, height] = args;
    const texelBytes = bytesPerTexel(internalFormat, null, false);
    let binding = null;
    let faceTargets = null;
    if (target === gl.TEXTURE_2D) {
      try { binding = { resource: gl.getParameter(gl.TEXTURE_BINDING_2D) }; } catch (_) {}
      faceTargets = [target];
    } else if (target === gl.TEXTURE_CUBE_MAP) {
      try { binding = { resource: gl.getParameter(gl.TEXTURE_BINDING_CUBE_MAP) }; } catch (_) {}
      faceTargets = [gl.TEXTURE_CUBE_MAP_POSITIVE_X, gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
        gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y,
        gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_NEGATIVE_Z];
    }
    const state = stateFor(gl);
    const parts = [];
    if (faceTargets && Number.isInteger(levels) && levels > 0 && Number.isInteger(width) && width > 0 &&
        Number.isInteger(height) && height > 0) {
      let maxLevels = 1;
      for (let dimension = Math.max(width, height); dimension > 1; dimension = Math.floor(dimension / 2)) maxLevels += 1;
      if (levels <= maxLevels) {
        let w = width;
        let h = height;
        for (let level = 0; level < levels; level += 1) {
          const bytes = w * h * texelBytes;
          if (!Number.isFinite(bytes)) break;
          for (const face of faceTargets) parts.push([`${face}:${level}`, bytes]);
          w = Math.max(1, Math.floor(w / 2));
          h = Math.max(1, Math.floor(h / 2));
        }
      }
    }
    const result = Reflect.apply(original, gl, args);
    if (state && binding && parts.length) replaceParts(binding.resource, state, parts);
    return result;
  });

  install("texImage3D", (original) => function (...args) {
    const gl = this;
    const [target, level, internalFormat, width, height, depth] = args;
    const type = args.length >= 10 ? args[8] : args[6];
    const texelBytes = bytesPerTexel(internalFormat, type, true);
    let binding = null;
    if (target === gl.TEXTURE_3D) {
      try { binding = { resource: gl.getParameter(gl.TEXTURE_BINDING_3D), key: target }; } catch (_) {}
    } else if (target === gl.TEXTURE_2D_ARRAY) {
      try { binding = { resource: gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY), key: target }; } catch (_) {}
    }
    const state = stateFor(gl);
    const bytes = width * height * depth * texelBytes;
    const result = Reflect.apply(original, gl, args);
    if (state && binding && binding.resource && Number.isInteger(level) && level >= 0 && Number.isFinite(bytes) && bytes >= 0) {
      setPart(binding.resource, state, `${binding.key}:${level}`, bytes);
    }
    return result;
  });

  install("texStorage3D", (original) => function (...args) {
    const gl = this;
    const [target, levels, internalFormat, width, height, depth] = args;
    const texelBytes = bytesPerTexel(internalFormat, null, false);
    let binding = null;
    if (target === gl.TEXTURE_3D) {
      try { binding = { resource: gl.getParameter(gl.TEXTURE_BINDING_3D) }; } catch (_) {}
    } else if (target === gl.TEXTURE_2D_ARRAY) {
      try { binding = { resource: gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY) }; } catch (_) {}
    }
    const state = stateFor(gl);
    const parts = [];
    if (binding && binding.resource && Number.isInteger(levels) && levels > 0 &&
        Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
        Number.isInteger(depth) && depth > 0) {
      const maxDim = target === gl.TEXTURE_3D ? Math.max(width, height, depth) : Math.max(width, height);
      let maxLevels = 1;
      for (let d = maxDim; d > 1; d = Math.floor(d / 2)) maxLevels += 1;
      if (levels <= maxLevels) {
        let w = width, h = height, z = depth;
        for (let level = 0; level < levels; level += 1) {
          const bytes = w * h * z * texelBytes;
          if (!Number.isFinite(bytes)) break;
          parts.push([`${target}:${level}`, bytes]);
          w = Math.max(1, Math.floor(w / 2));
          h = Math.max(1, Math.floor(h / 2));
          if (target === gl.TEXTURE_3D) z = Math.max(1, Math.floor(z / 2));
        }
      }
    }
    const result = Reflect.apply(original, gl, args);
    if (state && binding && binding.resource && parts.length) replaceParts(binding.resource, state, parts);
    return result;
  });

  const wrapRenderbufferStorage = (method, multisample) => install(method, (original) => function (...args) {
    const gl = this;
    const internalFormat = multisample ? args[2] : args[1];
    const width = multisample ? args[3] : args[2];
    const height = multisample ? args[4] : args[3];
    const samples = multisample ? args[1] : 1;
    const texelBytes = bytesPerTexel(internalFormat, null, false);
    let resource = null;
    try { resource = gl.getParameter(gl.RENDERBUFFER_BINDING); } catch (_) {}
    const state = stateFor(gl);
    const bytes = width * height * samples * texelBytes;
    const result = Reflect.apply(original, gl, args);
    if (state && Number.isInteger(width) && width >= 0 && Number.isInteger(height) && height >= 0 &&
        Number.isInteger(samples) && samples >= 0 && Number.isFinite(bytes) && bytes >= 0) {
      setPart(resource, state, "renderbuffer", bytes);
    }
    return result;
  });
  wrapRenderbufferStorage("renderbufferStorage", false);
  wrapRenderbufferStorage("renderbufferStorageMultisample", true);

  for (const [method, argument] of [["deleteBuffer", 0], ["deleteTexture", 0], ["deleteRenderbuffer", 0]]) {
    install(method, (original) => function (...args) {
      const result = Reflect.apply(original, this, args);
      deleteResource(args[argument]);
      return result;
    });
  }

  install("getExtension", (original) => function (...args) {
    const extension = Reflect.apply(original, this, args);
    if (extension && (typeof extension === "object" || typeof extension === "function") &&
        typeof extension.loseContext === "function" && !patchedExtensions.has(extension)) {
      const state = stateFor(this);
      const loseContext = extension.loseContext;
      try {
        extension.loseContext = function (...loseArgs) {
          const result = Reflect.apply(loseContext, this, loseArgs);
          clearContext(state);
          return result;
        };
        if (extension.loseContext !== loseContext) patchedExtensions.add(extension);
      } catch (_) {
        // Context-loss events on the canvas remain the fallback.
      }
    }
    return extension;
  });

  return { snapshot() { return { liveBytes, peakBytes }; } };
}
