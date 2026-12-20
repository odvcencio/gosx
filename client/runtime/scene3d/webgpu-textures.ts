  const wgpuBasisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");
  type WgpuBasisTarget = "bc7" | "astc4x4" | "etc2rgba";
  type WgpuBasisSource = {
    id: number;
    width: number;
    height: number;
    mipCount: number;
    blocks(target: WgpuBasisTarget): {
      width: number;
      height: number;
      levels: Array<{ width: number; height: number; blockColumns: number; blockRows: number; bytes: Uint8Array }>;
    };
    fallbackPNG(): Promise<ArrayBuffer>;
  };

  // KTX2 block-texture path.
  //
  // 19a-scene-ktx2.ts publishes window.__gosx_scene3d_ktx2 and ships in the
  // lazily fetched glTF chunk, because only a model asset carries a .ktx2
  // texture. This renderer therefore resolves the reader at call time and
  // falls back to the image path when the chunk is absent.
  //
  // Registering wgpuUploadKTX2Texture on
  // window.__gosx_scene3d_ktx2_texture_loader is what opens the variant swap in
  // 19-scene-gltf.js. Until a renderer registers a loader, the swap keeps
  // serving the PNG or JPEG URI, because a .ktx2 URI in an image element is a
  // broken texture.
  function wgpuBasisTargets(device: any): WgpuBasisTarget[] {
    var features = device?.features;
    if (!features || typeof features.has !== "function") return [];
    var targets: WgpuBasisTarget[] = [];
    if (features.has("texture-compression-bc")) targets.push("bc7");
    if (features.has("texture-compression-astc")) targets.push("astc4x4");
    if (features.has("texture-compression-etc2")) targets.push("etc2rgba");
    return targets;
  }
  function wgpuBasisVkFormat(target: WgpuBasisTarget, colorSpace: string): number {
    var srgb = colorSpace === "srgb";
    return target === "bc7" ? (srgb ? 146 : 145) : target === "astc4x4" ? (srgb ? 158 : 157) : (srgb ? 152 : 151);
  }
  async function wgpuTryUploadBasisTarget(device: any, ktx2: any, source: WgpuBasisSource, target: WgpuBasisTarget, record: any) {
    var vkFormat = wgpuBasisVkFormat(target, record.descriptor.colorSpace);
    var blocks = source.blocks(target);
    if (!blocks || blocks.width !== source.width || blocks.height !== source.height || !Array.isArray(blocks.levels) ||
        blocks.levels.length !== source.mipCount || !Number.isSafeInteger(source.width) || source.width < 1 ||
        !Number.isSafeInteger(source.height) || source.height < 1 || !Number.isSafeInteger(source.mipCount) || source.mipCount < 1) {
      throw new Error("invalid Basis " + target + " mip chain");
    }
    for (var levelIndex = 0; levelIndex < blocks.levels.length; levelIndex++) {
      var level = blocks.levels[levelIndex];
      var width = Math.max(1, Math.floor(source.width / Math.pow(2, levelIndex)));
      var height = Math.max(1, Math.floor(source.height / Math.pow(2, levelIndex)));
      var blockColumns = Math.ceil(width / 4), blockRows = Math.ceil(height / 4);
      if (!level || level.width !== width || level.height !== height || level.blockColumns !== blockColumns ||
          level.blockRows !== blockRows || !(level.bytes instanceof Uint8Array) ||
          level.bytes.byteLength !== blockColumns * blockRows * 16) {
        throw new Error("invalid Basis " + target + " level " + levelIndex);
      }
    }
    var image = {
      vkFormat: vkFormat,
      layout: ktx2.formatInfo(vkFormat),
      width: source.width,
      height: source.height,
      depth: 1,
      layers: 1,
      faces: 1,
      levels: blocks.levels,
      keyValues: {},
    };
    var scoped = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    var scopePushed = false;
    var texture: any, view: any, failure: any = null, gpuError: any = null;
    try {
      if (scoped) {
        device.pushErrorScope("validation");
        scopePushed = true;
      }
      texture = ktx2.uploadWebGPU(device, image, { label: "gosx.basis:" + source.id + ":" + target });
      view = texture.createView({ dimension: "2d" });
    } catch (error) {
      failure = error;
    }
    if (scopePushed) {
      try { gpuError = await device.popErrorScope(); }
      catch (error) { failure = failure || error; }
    }
    if (failure || gpuError) {
      destroyRendererGPUResource(texture);
      throw failure || gpuError;
    }
    return { texture: texture, view: view, image: image };
  }
  function wgpuStartBasisPNGFallback(device: any, record: any, source: WgpuBasisSource, reason?: any) {
    if (wgpuTextureRecordDisposed(record)) return;
    record.basisFallbackAttempted = true;
    var fallbackURI = record.descriptor.fallbackURI;
    if (typeof fallbackURI === "string" && fallbackURI) {
      record.basisFallbackURL = fallbackURI;
      wgpuStartTextureLoad(device, record);
      return;
    }
    if (!record.basisFallbackPromise) {
      record.basisFallbackPromise = Promise.resolve().then(function() {
        return typeof fallbackURI === "function" ? fallbackURI() : source.fallbackPNG();
      });
    }
    record.basisFallbackPromise.then(function(value: ArrayBuffer | string) {
      if (wgpuTextureRecordDisposed(record)) return;
      if (!record.basisFallbackURL) {
        if (typeof value === "string") {
          record.basisFallbackURL = value;
        } else {
          record.basisFallbackURL = URL.createObjectURL(new Blob([value], { type: "image/png" }));
          record.basisFallbackObjectURL = record.basisFallbackURL;
        }
      }
      wgpuStartTextureLoad(device, record);
    }).catch(function(error: any) {
      if (wgpuTextureRecordDisposed(record)) return;
      record.basisFallbackPromise = null;
      var message = String(error?.message || error || reason?.message || reason || "Basis PNG fallback failed");
      wgpuFailTextureRecord(record, message);
    });
  }
  async function wgpuLoadBasisTexture(device: any, record: any, source: WgpuBasisSource) {
    var ktx2 = wgpuKTX2API(), failures: any[] = [];
    if (ktx2 && typeof ktx2.formatInfo === "function" && typeof ktx2.uploadWebGPU === "function") {
      for (var target of wgpuBasisTargets(device)) {
        if (wgpuTextureRecordDisposed(record)) return;
        try {
          var uploaded = await wgpuTryUploadBasisTarget(device, ktx2, source, target, record);
          if (wgpuTextureRecordDisposed(record)) { destroyRendererGPUResource(uploaded.texture); return; }
          var placeholder = record.texture;
          Object.assign(record, {
            texture: uploaded.texture,
            view: uploaded.view,
            width: uploaded.image.width,
            height: uploaded.image.height,
            faces: 1,
            layers: 1,
            levels: uploaded.image.levels.length,
            vkFormat: uploaded.image.vkFormat,
            keyValues: {},
            basis: true,
            basisSourceId: source.id,
            basisTarget: target,
            colorSpace: record.descriptor.colorSpace === "srgb" ? "srgb" : "linear",
            loaded: true,
            pending: false,
            failed: false,
          });
          destroyRendererGPUResource(placeholder);
          wgpuNotifyTextureSettled(record);
          return;
        } catch (error) {
          failures.push(error);
        }
      }
    }
    wgpuStartBasisPNGFallback(device, record, source, failures[failures.length - 1]);
  }
  function wgpuIsKTX2URL(url: any) {
    return typeof url === "string" && /\.ktx2(\?|#|$)/.test(url);
  }

  function wgpuKTX2API() {
    return typeof window !== "undefined" && window.__gosx_scene3d_ktx2
      ? window.__gosx_scene3d_ktx2
      : null;
  }
  function wgpuNotifyTextureSettled(record: any) {
    if (record && typeof notifySceneTextureLoaded === "function") {
      notifySceneTextureLoaded(record.src, Boolean(record.loaded && !record.failed));
    }
    var generation = record && record.generation;
    if (
      !record ||
      record.disposed ||
      !generation ||
      generation.disposed ||
      typeof generation.onResourceReady !== "function"
    ) {
      return;
    }
    generation.onResourceReady();
  }
  // wgpuUploadKTX2Texture fetches, decodes and uploads one KTX2 container into
  // an existing cache record.
  //
  // Every failure marks the record failed and warns. It never leaves the record
  // in the loaded state with the 1x1 placeholder still bound, because a blank
  // texture that reports success is worse than a visible failure: the three
  // failure paths the reader raises are a fetch that does not return 200, a
  // format this device cannot sample, and a level whose byte length disagrees
  // with its block arithmetic.
  // The signature is (context, url, record), the same shape the WebGL2
  // uploader uses, because both are published on the one gate global.
  function wgpuUploadKTX2Texture(device: any, url: any, record: any) {
    var ktx2 = wgpuKTX2API();
    if (!ktx2 || typeof ktx2.load !== "function" || typeof ktx2.uploadWebGPU !== "function") {
      wgpuFailTextureRecord(record);
      return Promise.resolve(record);
    }
    return ktx2.load(url).then(function(image: any) {
      var texture = ktx2.uploadWebGPU(device, image, { label: "gosx.ktx2:" + url, copySrc: image.faces === 6 });
      if (wgpuTextureRecordDisposed(record)) { destroyRendererGPUResource(texture); return record; }
      destroyRendererGPUResource(record.texture);
      Object.assign(record, {
        texture, view: texture.createView({ dimension: image.faces === 6 ? "cube" : "2d" }),
        width: image.width, height: image.height, faces: image.faces, layers: image.layers,
        levels: image.levels.length, vkFormat: image.vkFormat, keyValues: image.keyValues || {},
        ktx2: true, loaded: true, pending: false,
      });
      wgpuNotifyTextureSettled(record);
      return record;
    }).catch(function(error: any) {
      if (wgpuTextureRecordDisposed(record)) return record;
      wgpuFailTextureRecord(record, error?.message ? error.message : String(error));
      try { console.warn("[gosx] KTX2 " + url + " failed: " + record.error); } catch (_e) {}
      return record;
    });
  }
  function wgpuMipStreamImage(image: any, format: string, complete: boolean) {
    return image?.layout.webgpuFormat === format && image.depth === 1 && image.layers === 1 && image.faces === 1 &&
      (!complete || image.levels.length === Math.floor(Math.log2(Math.max(image.width, image.height))) + 1);
  }
  async function wgpuPublishMipStreamTexture(device: any, ktx2: any, record: any, image: any, url: string, preview: boolean) {
    if (wgpuTextureRecordDisposed(record)) return false;
    let texture, view, failure;
    device.pushErrorScope("validation");
    try {
      texture = ktx2.uploadWebGPU(device, image, { label: "gosx.ktx2:" + url });
      view = texture.createView({ dimension: "2d" });
    } catch (error) {
      failure = error;
    }
    const gpuError = await device.popErrorScope();
    if (wgpuTextureRecordDisposed(record) || failure || gpuError) {
      destroyRendererGPUResource(texture);
      if (failure || gpuError) throw failure || gpuError;
      return false;
    }
    if (record.refining) record.generation.retiredTextures.push(record.texture);
    else destroyRendererGPUResource(record.texture);
    Object.assign(record, {
      texture, view, width: image.width, height: image.height, levels: image.levels.length,
      faces: 1, layers: 1, vkFormat: image.vkFormat, keyValues: image.keyValues,
      ktx2: true, loaded: true, pending: preview, refining: preview,
    });
    wgpuNotifyTextureSettled(record);
    return true;
  }
  async function wgpuLoadMipStream(device: any, ktx2: any, record: any) {
    const { previewURI, refinementURI } = record.descriptor;
    const controller = record.mipStreamRequest = new AbortController();
    const load = (url: string) => ktx2.load(url, { credentials: "same-origin", signal: controller.signal });
    const warn = (url: string, error: any) => console.warn("[gosx] KTX2 mip " + url + ": " + (error?.message || error));
    let stage = previewURI;
    try {
      const preview = await load(previewURI);
      const chain = preview?.keyValues?.GoSXMipChain, fmt = preview?.layout?.webgpuFormat;
      if (!wgpuMipStreamPreviewOK(device, preview, chain)) {
        throw new Error("bad compressed preview");
      }
      if (!await wgpuPublishMipStreamTexture(device, ktx2, record, preview, previewURI, true)) return;
      // Defer refinement until the mount has submitted a usable preview.
      await new Promise<void>(resolve => record.generation.textureRefinements.add(resolve));
      if (wgpuTextureRecordDisposed(record)) return;
      stage = refinementURI;
      const head = await load(refinementURI);
      const offset = head.levels.length;
      if (!wgpuMipStreamImage(head, fmt, false) || head.keyValues?.GoSXMipChain !== chain ||
          Math.max(1, head.width >> offset) !== preview.width || Math.max(1, head.height >> offset) !== preview.height ||
          head.width === preview.width && head.height === preview.height) {
        throw new Error("compressed refine mismatch");
      }
      const full = { ...head, levels: head.levels.concat(preview.levels) };
      await wgpuPublishMipStreamTexture(device, ktx2, record, full, refinementURI, false);
    } catch (error) {
      if (wgpuTextureRecordDisposed(record)) return;
      warn(stage, error);
      try {
        const fallback = await load(record.src);
        if (!wgpuMipStreamImage(fallback, "rgba8unorm", true)) throw new Error("bad RGBA8 fallback");
        await wgpuPublishMipStreamTexture(device, ktx2, record, fallback, record.src, false);
      } catch (fallbackError) {
        if (wgpuTextureRecordDisposed(record)) return;
        warn(record.src, fallbackError);
        record.pending = record.refining = false;
        record.failed = !record.loaded;
        record.refinementFailed = record.loaded;
        wgpuNotifyTextureSettled(record);
      }
    } finally {
      record.mipStreamRequest = null;
    }
  }
  function wgpuStartTextureRefinements(generation: any) {
    for (const start of generation.textureRefinements) start();
    generation.textureRefinements.clear();
  }
  function wgpuReleaseRetiredTextures(generation: any) {
    for (const texture of generation.retiredTextures) destroyRendererGPUResource(texture);
    generation.retiredTextures.length = 0;
  }
  function wgpuTextureDescriptor(raw: any, url: any, fallbackRole: any, fallbackColorSpace: any) {
    var descriptor = raw && typeof raw === "object" ? raw : {}, t = function(s: any) { return typeof s === "string" ? s.trim() : ""; };
    return {
      uri: (typeof sceneTextAtlasURL === "function" ? sceneTextAtlasURL : String)(t(descriptor.uri) || String(url || "").trim()),
      role: typeof descriptor.role === "string" ? descriptor.role.trim().toLowerCase() : String(fallbackRole || ""),
      colorSpace: t(descriptor.colorSpace)
        .toLowerCase()
        || String(fallbackColorSpace || "linear"),
      view: t(descriptor.view).toLowerCase() || "2d",
      format: t(descriptor.format).toLowerCase(),
      mipLevels: Math.max(0, Math.floor(sceneNumber(descriptor.mipLevels, 0))),
      width: Math.max(0, Math.floor(sceneNumber(descriptor.width, 0))),
      height: Math.max(0, Math.floor(sceneNumber(descriptor.height, 0))),
      faces: Math.max(0, Math.floor(sceneNumber(descriptor.faces, 0))),
      previewURI: t(descriptor.previewURI),
      refinementURI: t(descriptor.refinementURI),
      fallbackURI: descriptor.fallbackURI,
      [Symbol.for("gosx.scene3d.gltf.basis.v1")]: descriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")],
      wrapS: [33071, 33648, 10497].indexOf(descriptor.wrapS) >= 0 ? descriptor.wrapS : ((descriptor.role || fallbackRole) === "normal" ? 10497 : 33071),
      wrapT: [33071, 33648, 10497].indexOf(descriptor.wrapT) >= 0 ? descriptor.wrapT : ((descriptor.role || fallbackRole) === "normal" ? 10497 : 33071),
    };
  }
  function wgpuTextureCacheKey(descriptor: any, device?: any, generation?: any) {
    var basis = descriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")];
    var parts = [descriptor.uri, descriptor.role, descriptor.colorSpace, descriptor.view, descriptor.format, descriptor.width, descriptor.height, descriptor.faces, descriptor.mipLevels, descriptor.previewURI, descriptor.refinementURI, descriptor.wrapS, descriptor.wrapT,
      basis ? basis.id : "",
      basis ? wgpuBasisTargets(device).join(",") || "none" : "",
      basis ? descriptor.colorSpace : ""];
    var uri = descriptor.uri, preview = descriptor.previewURI, refinement = descriptor.refinementURI;
    if (generation && !generation.disposed && typeof uri === "string" && uri.length >= 512 && uri.length + (typeof preview === "string" ? preview.length : 0) + (typeof refinement === "string" ? refinement.length : 0) <= 131072) {
      var keys = generation.longTextureKeys || (generation.longTextureKeys = new Map());
      var previous = keys.get(uri);
      if (previous && parts.every((part: any, index: number) => Object.is(part, previous.parts[index])))
        return previous.key;
      var key = parts.join("\u0000");
      if (keys.size >= 8) {
        keys.delete(keys.keys().next().value);
      }
      keys.set(uri, { parts: parts.slice(), key: key });
      return key;
    }
    return parts.join("\u0000");
  }
  var wgpuMaterialSamplerCache = new WeakMap();
  function wgpuMaterialSampler(device: any, linearSampler: any, rawDescriptor: any, role: any, owner?: any) {
    var descriptor = wgpuTextureDescriptor(rawDescriptor, "", role, "linear"), keyOwner = owner || device;
    var cache = wgpuMaterialSamplerCache.get(keyOwner);
    if (!cache) wgpuMaterialSamplerCache.set(keyOwner, cache = new Map());
    var key = descriptor.wrapS + ":" + descriptor.wrapT;
    if (!cache.has(key)) {
      const am = (w: number) => w === 33071 ? "clamp-to-edge" : (w === 33648 ? "mirror-repeat" : "repeat");
      cache.set(key, device.createSampler({ addressModeU: am(descriptor.wrapS), addressModeV: am(descriptor.wrapT), magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", maxAnisotropy: 8 }));
    }
    return cache.get(key);
  }
  // Owner-keyed mip pipeline cache (falls back to device when owner omitted).
  var wgpuTextureMipCaches = new WeakMap();
  function wgpuGenerateTextureMips(device: any, texture: any, format: string, levels: number, owner?: any) {
    if (levels <= 1) return Promise.resolve();
    var keyOwner = owner || device;
    var cache = wgpuTextureMipCaches.get(keyOwner);
    if (!cache) wgpuTextureMipCaches.set(keyOwner, cache = new Map());
    var resources = cache.get(format);
    var error: any = null;
    device.pushErrorScope("validation");
    try {
      if (!resources) {
        var layout = wgpuBGL(device, "", [[_fT], [{ sampler: { type: "filtering" } }]]);



        resources = {
          layout: layout,
          sampler: device.createSampler({ minFilter: "linear", magFilter: "linear" }),
          pipeline: device.createRenderPipeline({
            label: "gosx-texture-mips-" + format,
            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            vertex: { module: device.createShaderModule({ code: WGSL_POST_VERTEX }), entryPoint: "vertexMain" },
            fragment: { module: device.createShaderModule({ code: WGSL_POST_BLIT_FRAGMENT }), entryPoint: "fragmentMain", targets: [{ format: format }] },
            primitive: { topology: "triangle-strip" },
          }),
        };
        cache.set(format, resources);
      }
      var encoder = device.createCommandEncoder({ label: "gosx-texture-mips" });
      for (var level = 1; level < levels; level++) {
        var group = device.createBindGroup({ layout: resources.layout, entries: [
          { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: resources.sampler },
        ] });
        var pass = encoder.beginRenderPass({ label: "gosx-texture-mip-" + level, colorAttachments: [{
          view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }),
          loadOp: "clear", clearValue: [0, 0, 0, 0], storeOp: "store",
        }] });
        pass.setPipeline(resources.pipeline);
        pass.setBindGroup(0, group);
        pass.draw(4);
        pass.end();
      }
      // Queue order keeps mip generation between upload and publication.
      device.queue.submit([encoder.finish()]);
    } catch (failure) { error = failure; }
    // Pop before yielding: concurrent image loads cannot swap device scopes.
    return Promise.resolve(device.popErrorScope()).then(function(failure) {
      if (error || failure) throw error || failure;
    }).catch(function(failure) {
      if (cache.get(format) === resources) cache.delete(format);
      throw failure;
    });
  }
  function wgpuCreateImageTexture(device: any, width: number, height: number, colorSpace: string) {
    var format = colorSpace === "srgb" ? "rgba8unorm-srgb" : "rgba8unorm";
    var levels = Math.floor(Math.log2(Math.max(1, width, height))) + 1;
    return { format: format, levels: levels, texture: device.createTexture({
      size: [width, height, 1], format: format, mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    }) };
  }
  function wgpuTextureRecordDisposed(record: any): boolean { return !!(record.disposed || record.generation && record.generation.disposed); }
  function wgpuEnvMapMaxLod(envMap: any): number {
    return envMap.active ? Math.max(0, sceneNumber(envMap.record && envMap.record.levels, 1) - 1) : 0;
  }
  function wgpuLoadTexture(device: any, url: any, cache: any, rawDescriptor: any, fallbackRole: any, fallbackColorSpace: any, retryFailed = false) {
    if (!cache) return null;
    var descriptor = wgpuTextureDescriptor(rawDescriptor, url, fallbackRole, fallbackColorSpace);
    var key = descriptor.uri;
    if (!key) return null;
    var cacheKey = wgpuTextureCacheKey(descriptor, device, cache._gosxGeneration);
    var cached = cache.get(cacheKey);
    if (cached) {
      if (retryFailed && cached.failed && !wgpuTextureRecordDisposed(cached)) {
        cached.failed = false;
        cached.loaded = false;
        cached.pending = true;
        cached.error = undefined;
        if (cached.descriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")] && !cached.basisFallbackURL) {
          cached.basisFallbackAttempted = false;
        }
        wgpuStartTextureLoad(device, cached);
      }
      return cached;
    }
    // Placeholder: 1x1 white pixel.
    var cube = descriptor.view === "cube";
    var placeholderTex = cube ? wgpuCreatePlaceholderCubeTexture(device) : device.createTexture({
      size: [1, 1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (!cube) {
      device.queue.writeTexture(
        { texture: placeholderTex },
        new Uint8Array([255, 255, 255, 255]),
        { bytesPerRow: 4 },
        [1, 1, 1]
      );
    }
    var record = {
      texture: placeholderTex,
      view: placeholderTex.createView({ dimension: cube ? "cube" : "2d" }),
      src: key,
      descriptor: descriptor,
      colorSpace: "",
      levels: 1,
      loaded: false,
      pending: true,
      failed: false,
      generation: cache._gosxGeneration || null,
      disposed: false,
    };
    cache._completeSize = -1;
    cache.set(cacheKey, record);
    wgpuStartTextureLoad(device, record);
    return record;
  }
  function wgpuLooksHDR(url: any): boolean {
    var key = typeof url === "string" ? url.trim().toLowerCase() : "";
    return key.endsWith(".hdr") || key.indexOf(".hdr?") >= 0 || key.indexOf(".hdr#") >= 0;
  }
  function wgpuFailTextureRecord(record: any, message?: string) {
    record.failed = true;
    record.pending = false;
    if (message) record.error = message;
    wgpuNotifyTextureSettled(record);
  }
  function wgpuApplyUploadedTex(record: any, tex: any, levels: number, colorSpace: string, hdr?: boolean) {
    record.texture.destroy();
    record.texture = tex; record.view = tex.createView(); record.levels = levels;
    record.colorSpace = colorSpace; if (hdr) record.hdr = true;
    record.loaded = true; record.pending = false;
    wgpuNotifyTextureSettled(record);
  }
  function wgpuLoadHDRTexture(device: any, record: any): boolean {
    var key = record.src;
    if (record.descriptor.view === "cube" || !wgpuLooksHDR(key)) return false;
    window.__gosx_scene3d_api.loadHDR(key).then(async function([buffer, api]: [ArrayBuffer, any]) {
      if (wgpuTextureRecordDisposed(record)) return;
      var half = api.half(api.parse(buffer));
      var levels = Math.floor(Math.log2(Math.max(1, half.width, half.height))) + 1;
      var tex = device.createTexture({
        size: [half.width, half.height, 1], format: "rgba16float", mipLevelCount: levels,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      try {
        device.queue.writeTexture({ texture: tex }, half.data, { bytesPerRow: half.width * 8, rowsPerImage: half.height }, [half.width, half.height, 1]);
        await wgpuGenerateTextureMips(device, tex, "rgba16float", levels, record.generation?._owner);
        if (wgpuTextureRecordDisposed(record)) { tex.destroy(); return; }
        wgpuApplyUploadedTex(record, tex, levels, "linear", true);
      } catch (err) { tex.destroy(); throw err; }
    }).catch(function(err: any) {
      if (!wgpuTextureRecordDisposed(record)) wgpuFailTextureRecord(record, String(err?.message || err));
    });
    return true;
  }
  function wgpuStartKTX2Load(device: any, record: any): boolean {
    var descriptor = record.descriptor, key = record.src, ktx2 = wgpuKTX2API();
    if (!wgpuIsKTX2URL(key) || !ktx2) return false;
    if (descriptor.view !== "cube" && descriptor.colorSpace === "linear" && record.generation?.textureRefinements &&
        device.features?.has("texture-compression-bc") &&
        wgpuIsKTX2URL(descriptor.previewURI) && wgpuIsKTX2URL(descriptor.refinementURI)) {
      void wgpuLoadMipStream(device, ktx2, record);
      return true;
    }
    wgpuUploadKTX2Texture(device, key, record);
    return true;
  }
  function wgpuRevokeBasisFallbackURL(record: any) {
    if (!record.basisFallbackObjectURL) return;
    try { URL.revokeObjectURL(record.basisFallbackObjectURL); } catch (_e) {}
    record.basisFallbackObjectURL = null;
  }
  function wgpuStartBasisOrKTX2Load(device: any, record: any): boolean {
    if (record.basisFallbackAttempted) return false;
    var basis = record.descriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")] as WgpuBasisSource | undefined;
    if (basis) { void wgpuLoadBasisTexture(device, record, basis); return true; }
    return typeof wgpuStartKTX2Load === "function" && !!wgpuStartKTX2Load(device, record);
  }
  function wgpuRasterizeHTMLTexture(image: any, w: number, h: number) {
    if (typeof document === "undefined" || !document.createElement) return null;
    var canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0);
    return canvas;
  }
  function wgpuStartTextureLoad(device: any, record: any) {
    var descriptor = record.descriptor, key = record.basisFallbackURL || record.src;
    var cube = descriptor.view === "cube";
    if (typeof wgpuLoadHDRTexture === "function" && wgpuLoadHDRTexture(device, record)) return record;
    var skipBasis = !!record.basisFallbackAttempted;
    if (typeof wgpuStartBasisOrKTX2Load === "function" ? wgpuStartBasisOrKTX2Load(device, record) : (!skipBasis && typeof wgpuStartKTX2Load === "function" && wgpuStartKTX2Load(device, record))) return record;
    if (cube) {
      wgpuFailTextureRecord(record, "cube descriptors require a KTX2 upload path");
    } else if (typeof Image === "function") {
      var image = new Image();
      record.image = image;
      image.onload = function() {
        if (record.image !== image || wgpuTextureRecordDisposed(record)) return;
        typeof wgpuRevokeBasisFallbackURL === "function" && wgpuRevokeBasisFallbackURL(record);
        // Preserve base/specular RGB under transparent pixels and MASK alpha
        // by decoding/copying these roles unpremultiplied.
        var needsUnpremultipliedAlpha = ["specular-color", "base-color"].indexOf(descriptor.role) >= 0;
        var w = image.width;
        var h = image.height;
        if (!w || !h) { image.onerror(""); return; }
        var imageTexture = wgpuCreateImageTexture(device, w, h, descriptor.colorSpace);
        var tex = imageTexture.texture;
        // Canvas makes SVG foreignObject pixels readable by Chromium WebGPU.
        var isHTMLTexture = key.indexOf("data:image/svg+xml") === 0 && key.indexOf("foreignObject") >= 0;
    var htmlCanvas = isHTMLTexture ? wgpuRasterizeHTMLTexture(image, w, h) : null;
    if (htmlCanvas) {
          var imagePromise = Promise.resolve(htmlCanvas);
        } else if (typeof createImageBitmap === "function") {
          var bitmapOptions = needsUnpremultipliedAlpha ? { premultiplyAlpha: "none" } : undefined;
          imagePromise = createImageBitmap(image, bitmapOptions as any) as any;
        }
        if (imagePromise) {
          imagePromise.then(async function(bitmap) {
            try {
              if (record.image !== image || wgpuTextureRecordDisposed(record)) { tex.destroy(); return; }
              device.queue.copyExternalImageToTexture(
                { source: bitmap },
                needsUnpremultipliedAlpha || isHTMLTexture ? { texture: tex, premultipliedAlpha: false } : { texture: tex },
                [w, h]
              );
              await wgpuGenerateTextureMips(device, tex, imageTexture.format, imageTexture.levels, record.generation?._owner);
              if (record.image !== image || wgpuTextureRecordDisposed(record)) { tex.destroy(); return; }
              wgpuApplyUploadedTex(record, tex, imageTexture.levels, descriptor.colorSpace === "srgb" ? "srgb" : "linear");
            } finally {
              if (typeof ImageBitmap !== "undefined" && bitmap instanceof ImageBitmap) bitmap.close();
            }
          }).catch(function() {
            tex.destroy();
            if (record.image === image && !wgpuTextureRecordDisposed(record)) wgpuFailTextureRecord(record);
          });
        } else {
          wgpuFailTextureRecord(record);
        }
      };
      image.onerror = function() {
        if (record.image === image && !wgpuTextureRecordDisposed(record)) {
          typeof wgpuRevokeBasisFallbackURL === "function" && wgpuRevokeBasisFallbackURL(record);
          wgpuFailTextureRecord(record);
        }
      };
      image.crossOrigin = "anonymous";
      image.src = key;
    } else {
      wgpuFailTextureRecord(record);
    }
  }
  function wgpuWaterCubeMapFaceURLs(value: any) {
    var base = typeof value === "string" ? value.trim() : "";
    if (!base) return null;
    if (base.indexOf("{face}") >= 0) {
      return ["xpos", "xneg", "ypos", "ypos", "zpos", "zneg"].map(function(face) {
        return base.replace("{face}", face);
      });
    }
    if (base.charAt(base.length - 1) !== "/") base += "/";
    return ["xpos.jpg", "xneg.jpg", "ypos.jpg", "ypos.jpg", "zpos.jpg", "zneg.jpg"].map(function(face) {
      return base + face;
    });
  }
  function wgpuCreatePlaceholderCubeTexture(device: any) {
    var tex = device.createTexture({
      size: [1, 1, 6],
      format: "rgba8unorm",
      dimension: "2d",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    var faces = new Uint8Array([
      150, 190, 210, 255,
      110, 155, 180, 255,
      190, 220, 232, 255,
      190, 220, 232, 255,
      125, 170, 195, 255,
      90, 135, 165, 255,
    ]);
    for (var i = 0; i < 6; i++) {
      device.queue.writeTexture(
        { texture: tex, origin: [0, 0, i] },
        faces.subarray(i * 4, i * 4 + 4),
        { bytesPerRow: 4, rowsPerImage: 1 },
        [1, 1, 1]
      );
    }
    return tex;
  }
  function wgpuLoadCubeTexture(device: any, value: any, cache: any) {
    if (!cache) return null;
    var urls = wgpuWaterCubeMapFaceURLs(value);
    if (!urls) return null;
    var key = "cube:" + urls.join("|");
    if (cache.has(key)) return cache.get(key);
    var placeholder = wgpuCreatePlaceholderCubeTexture(device);
    var record = {
      texture: placeholder,
      view: placeholder.createView({ dimension: "cube" }),
      src: key,
      faces: urls,
      generation: cache._gosxGeneration || null,
      loaded: false,
      pending: true,
      failed: false,
    };
    const fail = () => {
      if (!record.pending || wgpuTextureRecordDisposed(record)) return;
      record.failed = true; record.pending = false; wgpuNotifyTextureSettled(record);
    };
    cache._completeSize = -1;
    cache.set(key, record);
    if (typeof Image !== "function" || typeof createImageBitmap !== "function") { fail(); return record; }
    const images = new Array(6);
    let loaded = 0;
    async function finishIfReady() {
      if (!record.pending || loaded !== 6 || wgpuTextureRecordDisposed(record)) return;
      const w = images[0].width, h = images[0].height;
      if (!w || w !== h || images.some(im => im.width !== w || im.height !== h) || w > device.limits?.maxTextureDimension2D) return fail();
      const faces = await Promise.allSettled(images.map(async im => createImageBitmap(im)));
      let tex: any;
      try {
        if (wgpuTextureRecordDisposed(record)) return;
        if (faces.some(face => face.status === "rejected")) return fail();
        tex = device.createTexture({ size: [w, h, 6], format: "rgba8unorm", dimension: "2d", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
        faces.forEach((face, i) => {
          if (face.status === "fulfilled") device.queue.copyExternalImageToTexture({ source: face.value }, { texture: tex, origin: [0, 0, i] }, [w, h]);
        });
        const view = tex.createView({ dimension: "cube" });
        record.texture.destroy(); record.texture = tex; record.view = view;
        record.loaded = true; record.pending = false;
      } catch {
        tex?.destroy();
        return fail();
      } finally {
        for (const face of faces) if (face.status === "fulfilled") face.value.close();
      }
      wgpuNotifyTextureSettled(record);
    }
    urls.forEach(function(url, index) {
      var image = new Image();
      image.onload = () => { images[index] = image; loaded++; void finishIfReady(); };
      image.onerror = fail;
      image.crossOrigin = "anonymous"; image.src = url;
    });
    return record;
  }

// Every new texture and neural table invalidates the settled count.
  // During loading the records stay authoritative, including preview mips.
  function wgpuSceneTextureReadiness(res: any) {
    const cache = res.textureCache;
    if (cache._completeSize === cache.size) return { pending: 0, failed: 0 };
    const result = wgpuTextureReadiness(cache);
    if (res.neuralTables) for (const entry of res.neuralTables.values()) {
      if (entry.failed) result.failed++;
      else if (!entry.buffer) result.pending++;
    }
    if (res.neuralSky?.failed) result.failed++;
    else if (res.neuralSky && !res.neuralSky.lighting) result.pending++;
    if (!result.pending && !result.failed) cache._completeSize = cache.size; return result;
  }
  function wgpuMipStreamPreviewOK(device: any, preview: any, chain: any): boolean { const fmt = preview?.layout?.webgpuFormat; const ok = (fmt === "bc7-rgba-unorm" || fmt === "bc7-rgba-unorm-srgb") ? (!device?.features?.has || device.features.has("texture-compression-bc")) : (fmt === "astc-4x4-unorm" || fmt === "astc-4x4-unorm-srgb") ? !!device?.features?.has?.("texture-compression-astc") : (fmt === "etc2-rgba8unorm" || fmt === "etc2-rgba8unorm-srgb") ? !!device?.features?.has?.("texture-compression-etc2") : false; return ok && wgpuMipStreamImage(preview, fmt, true) && /^[0-9a-f]{64}$/.test(chain || ""); }
