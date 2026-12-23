  // --- Texture Management ---

  // Load and cache a WebGL2 texture from a URL. Returns a record
  // { texture, loaded, failed } that updates asynchronously.
  function scenePBRTextureLooksHDR(url: any) {
    var key = typeof url === "string" ? url.trim().toLowerCase() : "";
    return key.endsWith(".hdr") || key.indexOf(".hdr?") >= 0 || key.indexOf(".hdr#") >= 0;
  }

  // KTX2 block-texture path.
  //
  // 19a-scene-ktx2.ts publishes window.__gosx_scene3d_ktx2 and ships in the
  // lazily fetched glTF chunk, because only a model asset carries a .ktx2
  // texture. Resolve the reader at call time and fall back to the image path
  // when the chunk is absent.
  function scenePBRIsKTX2URL(url: any) {
    return typeof url === "string" && /\.ktx2(\?|#|$)/.test(url);
  }

  function scenePBRKTX2API() {
    return typeof window !== "undefined" && window.__gosx_scene3d_ktx2
      ? window.__gosx_scene3d_ktx2
      : null;
  }

  function scenePBRTextureLive(record: any) {
    return record && !record.disposed && !(record.generation && record.generation.disposed);
  }

  function scenePBRNotifyTextureSettled(record: any, key: string | undefined = undefined, error: any = undefined) {
    if (!scenePBRTextureLive(record)) return;
    if (key !== undefined) {
      record.failed = true;
      record.error = error && error.message || String(error);
      try { console.warn("[gosx] texture " + key + " failed: " + record.error); } catch (_error) {}
    }
    var generation = record.generation;
    if (generation && typeof generation.onResourceReady === "function") generation.onResourceReady();
  }

  // Loading a new placeholder and settling an image both happen while another
  // material may own the active unit. These uploads never change that unit;
  // restore its target binding even when upload fails.
  function scenePBRTextureUpload(gl: WebGL2RenderingContext, target: number, upload: () => void) {
    const binding = gl.getParameter(target === gl.TEXTURE_CUBE_MAP ? gl.TEXTURE_BINDING_CUBE_MAP : gl.TEXTURE_BINDING_2D);
    try {
      upload();
    } finally {
      gl.bindTexture(target, binding);
    }
  }

  // scenePBRUploadKTX2Texture fetches, decodes and uploads one KTX2 container
  // into an existing texture record.
  //
  // Every failure sets record.failed and warns. It never sets record.loaded
  // with the 1x1 white placeholder still bound, because a blank texture that
  // reports success hides the fault. Three failures reach here: a fetch that
  // does not return 200, a context without the compressed-format extension,
  // and a level whose byte length disagrees with its block arithmetic.
  // The signature is (context, url, record), the same shape the WebGPU
  // uploader uses, because both are published on the one gate global. The
  // texture object rides in record.texture.
  function scenePBRUploadKTX2Texture(gl: any, url: any, record: any) {
    var ktx2 = scenePBRKTX2API();
    if (!ktx2 || typeof ktx2.load !== "function" || typeof ktx2.uploadWebGL2 !== "function") {
      record.failed = true;
      return Promise.resolve(record);
    }
    return ktx2.load(url).then(function(image: any) {
      if (!scenePBRTextureLive(record)) {
        return record;
      }
      var target = image.faces === 6 ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
      scenePBRTextureUpload(gl, target, function() {
        ktx2.uploadWebGL2(gl, image, { texture: record.texture });
        // The decoder starts clamped; restore the material sampler and filters.
        var sampler = target === gl.TEXTURE_2D && record.descriptor || {};
        scenePBRTextureParameters(gl, image.levels.length > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR,
          sampler.wrapS, target, gl.LINEAR, sampler.wrapT);
      });
      if (scenePBRTextureLive(record)) {
        Object.assign(record, { width: image.width, height: image.height, faces: image.faces,
          levels: image.levels.length, vkFormat: image.vkFormat, target: target,
          keyValues: image.keyValues || {}, ktx2: true, loaded: true });
        scenePBRNotifyTextureSettled(record);
      }
      return record;
    }).catch(function(error: any) {
      scenePBRNotifyTextureSettled(record, url, error);
      return record;
    });
  }

  function scenePBRLoadHDRTexture(gl: any, key: string, texture: any, record: any): boolean {
    if (typeof gl.getExtension !== "function" || !gl.getExtension("OES_texture_float_linear")) {
      scenePBRNotifyTextureSettled(record, key, "this context cannot linearly filter half-float HDR textures");
      return true;
    }
    const win: any = typeof window !== "undefined" ? window : {};
    win.__gosx_scene3d_api.loadHDR(key)
      .then(function([buffer, api]: [ArrayBuffer, any]) {
        if (!scenePBRTextureLive(record)) return;
        const linear: any = api.linear(api.parse(buffer));
        if (!scenePBRTextureLive(record)) return;
        if (!linear || !linear.pixels || !(Number(linear.width) > 0) || !(Number(linear.height) > 0)) {
          throw new Error("HDR decoder returned invalid linear pixels");
        }
        scenePBRTextureUpload(gl, gl.TEXTURE_2D, function() {
          if (!scenePBRTextureLive(record)) return;
          gl.bindTexture(gl.TEXTURE_2D, texture);
          if (gl._gosxCBF === undefined) gl._gosxCBF = typeof gl.getExtension === "function" ? gl.getExtension("EXT_color_buffer_float") : null;
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F || 0x881A, linear.width, linear.height, 0, gl.RGBA, gl.FLOAT, linear.pixels);
          if (gl._gosxCBF && typeof gl.generateMipmap === "function" && gl.LINEAR_MIPMAP_LINEAR !== undefined) { gl.generateMipmap(gl.TEXTURE_2D); record.levels = Math.floor(Math.log2(Math.max(1, linear.width, linear.height))) + 1; gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); } else { gl.texParameteri(gl.TEXTURE_2D, 0x813D, 0); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); }
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); });
        if (!scenePBRTextureLive(record)) return;
        Object.assign(record, { loaded: true, width: linear.width, height: linear.height,
          hdr: true, colorSpace: "linear", format: "rgba16f" });
        scenePBRNotifyTextureSettled(record);
      })
      .catch(function(error: any) { scenePBRNotifyTextureSettled(record, key, error); });
    return true;
  }

  function scenePBRUploadImageTexture(gl: any, record: any, image: any) {
    if (!scenePBRTextureLive(record)) return;
    var srgb = record.descriptor.colorSpace === "srgb";
    try {
      scenePBRTextureUpload(gl, gl.TEXTURE_2D, function() {
        // A synchronous limit query after generateMipmap waits for all
        // preceding uploads. Read it before the first upload and reuse the
        // context cache, which is invalidated on renderer disposal.
        const mipmaps = typeof gl.generateMipmap === "function" && gl.LINEAR_MIPMAP_LINEAR !== undefined;
        if (mipmaps && gl._gosxAniso === undefined) gl._gosxAniso = typeof gl.getExtension === "function" ? gl.getExtension("EXT_texture_filter_anisotropic") : null;
        const aniso = mipmaps && gl._gosxAniso;
        const filter = aniso ? Math.min(8, sceneCachedGLParameter(gl, aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1) : 1;
        gl.bindTexture(gl.TEXTURE_2D, record.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, srgb ? (gl.SRGB8_ALPHA8 || 0x8C43) : (gl.RGBA8 || 0x8058), gl.RGBA, gl.UNSIGNED_BYTE, image);
        // WebGL2 permits repeating and mipmapping NPOT images as well.
        if (mipmaps) {
          gl.generateMipmap(gl.TEXTURE_2D);
          record.levels = Math.floor(Math.log2(Math.max(1, image.width, image.height))) + 1;
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, filter);
        } else {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        }
      });
      Object.assign(record, { colorSpace: record.descriptor.colorSpace, format: srgb ? "srgb8-alpha8" : "rgba8",
        width: image.naturalWidth || image.width || 0, height: image.naturalHeight || image.height || 0, loaded: true });
    } catch (error) {
      scenePBRNotifyTextureSettled(record, record.src, error);
      return;
    }
    scenePBRNotifyTextureSettled(record);
  }

  function scenePBRBasisTargets(gl: any) {
    const targetCache = scenePBRBasisTargets as any;
    if (gl._gosxBasisContextID == null) {
      targetCache.contextCounter = (targetCache.contextCounter || 0) + 1;
      gl._gosxBasisContextID = targetCache.contextCounter;
    }
    if (!gl._gosxBasisTargets) {
      var extensions: any = {
        bc7: "EXT_texture_compression_bptc",
        astc4x4: "WEBGL_compressed_texture_astc",
        etc2rgba: "WEBGL_compressed_texture_etc",
      };
      var supported: string[] = [];
      Object.keys(extensions).forEach(function(target: any) {
        try {
          if (typeof gl.getExtension === "function" && gl.getExtension(extensions[target])) supported.push(target);
        } catch (_error) {}
      });
      gl._gosxBasisTargets = supported;
    }
    return gl._gosxBasisTargets as string[];
  }

  function scenePBRRevokeBasisFallbackURL(record: any) { var url = record && record.basisFallbackObjectURL; if (url) { try { URL.revokeObjectURL(url); } catch (_error) {} } if (record) { record.basisFallbackObjectURL = null; if (record.basisFallbackURL === url) record.basisFallbackURL = null; } }
  function scenePBRBasisPNGFallback(gl: any, record: any, cause: any) {
    const basisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");
    // One fallback per load. Only an explicit retry can restart a failed cache entry.
    record.loaded = false;
    record.failed = false;
    var source = record.descriptor[basisKey];
    if (!source || typeof source.fallbackPNG !== "function") {
      scenePBRNotifyTextureSettled(record, record.src, cause || "Basis PNG fallback is unavailable");
      return;
    }
    Promise.resolve().then(function() { return source.fallbackPNG(); }).then(function(buffer: ArrayBuffer) {
      if (!scenePBRTextureLive(record)) return;
      var win: any = typeof window !== "undefined" ? window : {};
      if (typeof win.Image !== "function" || typeof win.Blob !== "function" || !win.URL || typeof win.URL.createObjectURL !== "function") {
        throw new Error("this browser cannot decode the Basis PNG fallback");
      }
      var image = new win.Image();
      var objectURL = win.URL.createObjectURL(new win.Blob([buffer], { type: "image/png" }));
      record.image = image;
      record.basisFallbackURL = record.basisFallbackObjectURL = objectURL;
      var revoke = function() { scenePBRRevokeBasisFallbackURL(record); };
      image.onload = function() {
        revoke();
        if (record.image !== image || !scenePBRTextureLive(record)) return;
        record.basisFallback = true;
        scenePBRUploadImageTexture(gl, record, image);
      };
      image.onerror = function() {
        revoke();
        if (record.image !== image || !scenePBRTextureLive(record)) return;
        scenePBRNotifyTextureSettled(record, record.src, "Basis PNG fallback could not be decoded");
      };
      image.crossOrigin = "anonymous";
      image.src = objectURL;
    }).catch(function(error: any) {
      if (scenePBRTextureLive(record)) scenePBRNotifyTextureSettled(record, record.src, error || cause);
    });
  }

  function scenePBRValidateBasisLevels(source: any, blocks: any): any[] {
    if (!blocks || blocks.width !== source.width || blocks.height !== source.height ||
        !Array.isArray(blocks.levels) || blocks.levels.length !== source.mipCount) {
      throw new Error("invalid Basis levels");
    }
    var levels: any[] = [];
    for (var i = 0; i < blocks.levels.length; i++) {
      var l = blocks.levels[i], w = Math.max(1, Math.floor(source.width / Math.pow(2, i))), h = Math.max(1, Math.floor(source.height / Math.pow(2, i)));
      var cols = Math.ceil(w / 4), rows = Math.ceil(h / 4);
      if (!l || l.width !== w || l.height !== h || l.blockColumns !== cols || l.blockRows !== rows || !l.bytes || l.bytes.byteLength !== cols * rows * 16) {
        throw new Error("invalid Basis level " + i);
      }
      levels.push({ width: w, height: h, blockColumns: cols, blockRows: rows, bytes: l.bytes });
    }
    return levels;
  }

  function scenePBRBasisVkFormat(target: string, colorSpace: string): number {
    var srgb = colorSpace === "srgb";
    if (target === "bc7") return srgb ? 146 : 145;
    if (target === "astc4x4") return srgb ? 158 : 157;
    return srgb ? 152 : 151;
  }

  function scenePBRSafeDeleteTexture(gl: any, texture: any) {
    if (!texture) return;
    try { gl.deleteTexture?.(texture); } catch (_error) {}
  }

  function scenePBRUploadBasisAttempt(gl: any, record: any, source: any, ktx2: any, target: string): boolean {
    if (!source || !Number.isInteger(source.id) || !(source.width > 0) || !(source.height > 0) ||
        typeof source.blocks !== "function" || !Number.isInteger(source.mipCount) || source.mipCount < 1 ||
        source.mipCount > Math.floor(Math.log2(Math.max(source.width, source.height))) + 1) {
      throw new Error("invalid Basis source");
    }
    var vkFormat = scenePBRBasisVkFormat(target, record.descriptor.colorSpace);
    var levels = scenePBRValidateBasisLevels(source, source.blocks(target));
    var image: any = { vkFormat, layout: ktx2.formatInfo(vkFormat), width: source.width, height: source.height, depth: 1, layers: 1, faces: 1, levels, keyValues: {} };
    var candidate = gl.createTexture();
    if (!candidate) throw new Error("Basis tex alloc failed");
    try {
      var completeLevels = Math.floor(Math.log2(Math.max(source.width, source.height))) + 1;
      scenePBRTextureUpload(gl, gl.TEXTURE_2D, function() {
        ktx2.uploadWebGL2(gl, image, { texture: candidate });
        scenePBRTextureParameters(gl, levels.length > 1 && levels.length === completeLevels ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR,
          record.descriptor.wrapS, gl.TEXTURE_2D, gl.LINEAR, record.descriptor.wrapT);
      });
      if (!scenePBRTextureLive(record)) { scenePBRSafeDeleteTexture(gl, candidate); return true; }
      var previous = record.texture;
      record.texture = candidate; candidate = null;
      scenePBRSafeDeleteTexture(gl, previous);
      Object.assign(record, { width: source.width, height: source.height, faces: 1, levels: levels.length, vkFormat, target: gl.TEXTURE_2D, keyValues: {}, basis: true, basisTarget: target, loaded: true, failed: false, colorSpace: record.descriptor.colorSpace });
      scenePBRNotifyTextureSettled(record);
      return true;
    } catch (error) {
      scenePBRSafeDeleteTexture(gl, candidate);
      throw error;
    }
  }

  function scenePBRUploadBasisTexture(gl: any, record: any) {
    var source = record.descriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")];
    var ktx2 = scenePBRKTX2API(), targets = scenePBRBasisTargets(gl);
    var lastError: any = new Error("no Basis target");
    if (!ktx2 || typeof ktx2.formatInfo !== "function" || typeof ktx2.uploadWebGL2 !== "function") {
      scenePBRBasisPNGFallback(gl, record, "no KTX2 WebGL2");
      return;
    }
    for (var i = 0; i < targets.length; i++) {
      if (!scenePBRTextureLive(record)) return;
      try { if (scenePBRUploadBasisAttempt(gl, record, source, ktx2, targets[i])) return; }
      catch (error) { lastError = error; }
    }
    scenePBRBasisPNGFallback(gl, record, lastError);
  }

  function scenePBRTextureDescriptor(raw: any, url: any, fallbackRole: any, fallbackColorSpace: any) {
    const basisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");
    var descriptor = raw && typeof raw === "object" ? raw : {}; const wrap = (value: any) => [33071, 33648, 10497].indexOf(value) >= 0 ? value : ((descriptor.role || fallbackRole) === "normal" ? 10497 : 33071);
    var normalized: any = {
      uri: (typeof sceneTextAtlasURL === "function" ? sceneTextAtlasURL : String)(typeof descriptor.uri === "string" && descriptor.uri.trim() ? descriptor.uri.trim() : String(url || "").trim()),
      role: typeof descriptor.role === "string" ? descriptor.role.trim().toLowerCase() : String(fallbackRole || ""),
      colorSpace: typeof descriptor.colorSpace === "string" && descriptor.colorSpace.trim()
        ? descriptor.colorSpace.trim().toLowerCase()
        : String(fallbackColorSpace || "linear"),
      view: typeof descriptor.view === "string" && descriptor.view.trim() ? descriptor.view.trim().toLowerCase() : "2d", channels: descriptor.channels,
      format: typeof descriptor.format === "string" ? descriptor.format.trim().toLowerCase() : "",
      mipLevels: Math.max(0, Math.floor(sceneNumber(descriptor.mipLevels, 0))),
      width: Math.max(0, Math.floor(sceneNumber(descriptor.width, 0))),
      height: Math.max(0, Math.floor(sceneNumber(descriptor.height, 0))),
      faces: Math.max(0, Math.floor(sceneNumber(descriptor.faces, 0))),
      wrapS: wrap(descriptor.wrapS),
      wrapT: wrap(descriptor.wrapT),
    };
    if (basisKey in descriptor) normalized[basisKey] = descriptor[basisKey];
    return normalized;
  }

  // A material can bind the same texture hundreds of times per frame.
  // Keep one normalized signature per URI and cache, without retaining
  // descriptors, images or Basis source bytes. Recheck every component
  // because the caller can mutate a descriptor in place.
  const scenePBRTextureKeyTables = new WeakMap();
  function scenePBRTextureCacheKey(d: any, cache: any) {
    let keys = scenePBRTextureKeyTables.get(cache);
    if (!keys) {
      keys = new Map();
      scenePBRTextureKeyTables.set(cache, keys);
    }
    const old = keys.get(d.uri);
    const basisID = d.basisID ?? "", basisContext = d.basisContextID ?? "", target = d.basisTarget || "", view = d.view + (d.channels || "");
    if (old && old[1] === d.role && old[2] === d.colorSpace && old[3] === view &&
        old[4] === d.format && old[5] === d.width && old[6] === d.height && old[7] === d.faces &&
        old[8] === d.mipLevels && old[9] === d.wrapS && old[10] === d.wrapT &&
        old[11] === basisID && old[12] === basisContext && old[13] === target) return old[14];
    const parts = [d.uri, d.role, d.colorSpace, view, d.format, d.width, d.height,
      d.faces, d.mipLevels, d.wrapS, d.wrapT, basisID, basisContext, target];
    const key = parts.join("\u0000");
    if (keys.size >= 256 && !old) keys.clear();
    parts.push(key);
    keys.set(d.uri, parts);
    return key;
  }

  function scenePBRStartTextureLoad(gl: any, record: any) {
    const basisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");
    const key = record.src, target = record.target, texture = record.texture; if (key.indexOf("elio-synth:") === 0) return; // the synthesizer fills it
    if (scenePBRTextureLooksHDR(key) && scenePBRLoadHDRTexture(gl, key, texture, record)) return;
    if (record.descriptor[basisKey]) {
      scenePBRUploadBasisTexture(gl, record);
      return;
    }
    if (scenePBRIsKTX2URL(key) && scenePBRKTX2API()) {
      scenePBRUploadKTX2Texture(gl, key, record);
      return;
    }
    if (target === gl.TEXTURE_CUBE_MAP) {
      Object.assign(record, { failed: true, error: "cube descriptors require a KTX2 upload path" });
    } else if (typeof Image === "function") {
      const image = new Image();
      record.image = image;
      image.onload = function() {
        if (record.image === image) scenePBRUploadImageTexture(gl, record, typeof sceneTextureChannelSource === "function" ? sceneTextureChannelSource(image, record.descriptor) : image);
      };
      image.onerror = function() {
        if (record.image !== image || !scenePBRTextureLive(record)) return;
        record.failed = true;
        scenePBRNotifyTextureSettled(record);
      };
      image.crossOrigin = "anonymous";
      image.src = key;
    }
  }

  function scenePBRLoadTexture(gl: any, url: any, cache: any, rawDescriptor: any, fallbackRole: any = undefined, fallbackColorSpace: any = undefined, retryFailed = false) {
    if (!cache) return null;
    const textureMap = cache;
    const basisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");
    var descriptor = scenePBRTextureDescriptor(rawDescriptor, url, fallbackRole, fallbackColorSpace);
    var basisSource = descriptor[basisKey];
    if (basisSource) {
      var availableBasisTargets = scenePBRBasisTargets(gl);
      descriptor.basisID = basisSource.id;
      descriptor.basisContextID = gl._gosxBasisContextID;
      descriptor.basisTarget = availableBasisTargets[0] || "png";
    }
    const key = descriptor.uri;
    if (!key) {
      return null;
    }
    var cacheKey = scenePBRTextureCacheKey(descriptor, textureMap);
    const cached = textureMap.get(cacheKey);
    if (cached) {
      if (retryFailed && cached.failed && scenePBRTextureLive(cached)) {
        cached.failed = false;
        cached.loaded = false;
        cached.error = undefined;
        scenePBRStartTextureLoad(gl, cached);
      }
      return cached;
    }

    const texture = gl.createTexture();
    var target = descriptor.view === "cube" ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
    const record = {
      texture: texture,
      src: key,
      descriptor: descriptor,
      target: target,
      loaded: false,
      levels: 1,
      failed: false,
      generation: textureMap._gosxGeneration || null,
      disposed: false,
    };
    textureMap._completeSize = -1;
    textureMap.set(cacheKey, record);

    // Initialize without replacing any sampler belonging to a live material.
    scenePBRTextureUpload(gl, target, function() {
      gl.bindTexture(target, texture);
      const cube = target === gl.TEXTURE_CUBE_MAP, ph = new Uint8Array([255, 255, 255, 255]);
      for (var face = 0; face < (cube ? 6 : 1); face++) gl.texImage2D(cube ? gl.TEXTURE_CUBE_MAP_POSITIVE_X + face : gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, ph);
      scenePBRTextureParameters(gl, gl.LINEAR, cube ? gl.CLAMP_TO_EDGE : descriptor.wrapS, target, gl.LINEAR, cube ? gl.CLAMP_TO_EDGE : descriptor.wrapT);
      if (cube && gl.TEXTURE_WRAP_R !== undefined) gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    });

    scenePBRStartTextureLoad(gl, record);
    return record;
  }

  // Bind a texture record to a specific sampler unit.
  function scenePBRBindTexture(gl: any, unit: any, texture: any, target?: any) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target || gl.TEXTURE_2D, texture);
  }

// Once all records are final, avoid walking the entire cache each frame.
  function scenePBRTextureReadiness(cache: any) {
    if (cache._completeSize === cache.size) return { pending: 0, failed: 0 };
    let pending = 0, failed = 0;
    for (const record of cache.values()) {
      if (record?.failed) failed++;
      else if (record?.loaded === false) pending++;
    }
    if (!pending && !failed) cache._completeSize = cache.size;
    return { pending, failed };
  }
