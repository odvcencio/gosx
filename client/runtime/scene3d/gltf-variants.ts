  // Fetches the external files of a model and selects the texture variants to load.
  // ---------------------------------------------------------------------------
  // External buffer fetching for .gltf (non-binary) files
  // ---------------------------------------------------------------------------

  // One model-side GET policy: same-origin credentials and one error shape.
  // kind names the asset role in the thrown message so each error stays
  // byte-identical to the inline copies it replaces.
  function gltfAbortError() {
    if (typeof DOMException !== "undefined") {
      try {
        return new DOMException("glTF load canceled", "AbortError");
      } catch (_error) {}
    }
    var err: any = new Error("glTF load canceled");
    err.name = "AbortError";
    return err;
  }
  function gltfThrowIfAborted(signal: any) {
    if (signal && signal.aborted) throw gltfAbortError();
  }
  async function gltfFetchModelResource(url: any, kind: any, signal?: any) {
    gltfThrowIfAborted(signal);
    var response = await fetch(url, signal ? { credentials: "same-origin", signal: signal } : { credentials: "same-origin" });
    if (!response.ok) {
      throw new Error("Failed to fetch " + kind + ": " + url + " (HTTP " + response.status + ")");
    }
    return response;
  }

  async function gltfFetchExternalBuffers(gltf: any, baseURL: any, embeddedBuffer: any, signal?: any) {
    var declarations = gltf && gltf.buffers;
    if (declarations != null && !Array.isArray(declarations)) {
      throw new Error("glTF buffers are invalid");
    }
    if (!Array.isArray(declarations) || !declarations.length) {
      return embeddedBuffer == null ? null : embeddedBuffer;
    }
    var pending = new Array(declarations.length);
    for (var i = 0; i < declarations.length; i++) {
      var declaration = declarations[i];
      if (!declaration || typeof declaration !== "object") {
        throw new Error("glTF buffer " + i + " is unavailable");
      }
      var uri = typeof declaration.uri === "string" ? declaration.uri.trim() : "";
      if (!uri && i === 0 && embeddedBuffer != null) {
        pending[i] = embeddedBuffer;
      } else if (uri) {
        pending[i] = gltfFetchModelResource(/^data:/i.test(uri) ? uri : new URL(uri, baseURL).toString(), "glTF buffer " + i, signal).then((r: any) => r.arrayBuffer());
      } else if (declaration.extensions?.EXT_meshopt_compression?.fallback === true) {
        pending[i] = null;
      } else {
        throw new Error("glTF buffer " + i + " has no URI or embedded data");
      }
    }
    var buffers = await Promise.all(pending);
    for (var i = 0; i < buffers.length; i++) {
      var data = buffers[i];
      if (data == null) continue;
      var declaredLength = gltfBufferByteLength(i, declarations[i].byteLength, data.byteLength);
      if (i === 0 && data === embeddedBuffer && data.byteLength > declaredLength + 3) {
        throw new Error("glTF buffer 0 embedded BIN has more than 3 padding bytes");
      }
    }
    return buffers.length === 1 ? buffers[0] : buffers;
  }

  function gltfAbsoluteURL(url: any) {
    var raw = typeof url === "string" ? url.trim() : "";
    if (!raw) {
      return "";
    }
    try {
      return new URL(raw, window.location.href).toString();
    } catch (_error) {
      return raw;
    }
  }

  // ---------------------------------------------------------------------------
  // Texture variant selection
  // ---------------------------------------------------------------------------
  //
  // The asset pipeline writes several encodings of one texture and lists the
  // built ones in the manifest under textureVariants. The device reports which
  // block families it has, and this code swaps each image URI for the best
  // variant that device can upload. A BC7 base colour map costs a quarter of the
  // GPU memory of rgba8unorm and a BC4 mask costs an eighth.
  //
  // Three rules keep the swap safe:
  //
  //   - the manifest lists BUILT files only, so a selected URI always exists.
  //     assetpipe.BuildVariantManifest skips a planned variant and
  //     TestSelectVariantRefusesPlannedVariants proves the refusal;
  //   - legacy selection uses capability-proven blocks only. Explicit low and
  //     standard profiles may choose a bounded portable KTX2 variant when the
  //     active backend lacks BC, but never silently use full authored bytes;
  //   - the swap runs only when a renderer registered a KTX2 upload path. A
  //     renderer that loads every image URI through an image element cannot
  //     decode a .ktx2 file, and swapping would trade a working texture for a
  //     broken one.
  //
  // The ranking mirrors SelectFromManifest in assetpipe/variantmanifest.go:
  // higher tier first, then the smaller file, then the lower URI.

  var GLTF_VARIANT_QUALITY_RANK = { ultra: 5, high: 4, standard: 3, medium: 3, low: 2 };

  // Canonical form for every device/quality token read from the manifest or a
  // renderer context: trimmed, lowercased text with a non-string reading as "".
  function gltfLowerToken(value: any) {
    return String(value || "").trim().toLowerCase();
  }

  function gltfVariantQualityRank(quality: any) {
    var rank = (GLTF_VARIANT_QUALITY_RANK as any)[gltfLowerToken(quality)];
    return rank || 1;
  }

  function gltfTextureVariantTable() {
    var manifest = typeof loadManifest === "function" ? loadManifest() : null;
    var table = manifest && manifest.textureVariants;
    return table && typeof table === "object" ? table : null;
  }

  // gltfTextureVariantTokens reads the explicit mount-scoped renderer snapshot.
  // No context means no evidence, which means no swap. In particular, never
  // infer the selected renderer from page globals: concurrent mounts may use
  // different backends and extension sets.
  function gltfTextureVariantTokens(context: any) {
    if (!context || context.uploadReady !== true || !Array.isArray(context.tokens) || !context.tokens.length) {
      return null;
    }
    var set: Record<string, any> = {};
    for (var i = 0; i < context.tokens.length; i++) {
      set[gltfLowerToken(context.tokens[i])] = true;
    }
    return set;
  }

  function gltfTextureVariantContext(value: any) {
    if (!value || typeof value !== "object") {
      return null;
    }
    return {
      backend: gltfLowerToken(value.backend),
      uploadReady: value.uploadReady === true,
      tokens: Array.isArray(value.tokens) ? value.tokens.slice() : [],
      profile: gltfLowerToken(value.profile),
    };
  }

  // gltfVariantTableKeys lists the spellings a manifest may use for one image.
  // The table is keyed by SOURCE asset path, which is a build-relative path, and
  // the resolved URI is absolute. Both spellings are tried, with and without the
  // leading slash.
  function gltfVariantTableKeys(resolved: any, authored: any) {
    var keys: any[] = [];
    function push(value: any) {
      if (typeof value === "string" && value && keys.indexOf(value) < 0) keys.push(value);
    }
    push(authored);
    var pathname = "";
    try {
      pathname = new URL(resolved).pathname;
    } catch (_error) {
      pathname = "";
    }
    push(pathname);
    if (pathname.charAt(0) === "/") push(pathname.slice(1));
    push(resolved);
    return keys;
  }

  // An explicit low/standard profile may use portable KTX2, while the legacy
  // selection keeps its block-only rule. The renderer must prove each format.
  function gltfVariantEligible(variant: any, tokens: Record<string, boolean>, profile: string, usage: any) {
    if (!variant || typeof variant.uri !== "string" || !variant.uri) {
      return false;
    }
    var required = Array.isArray(variant.requiredCapabilities) ? variant.requiredCapabilities : [];
    var block = false;
    var container = false, format = false;
    var bc5 = gltfLowerToken(variant.format).indexOf("bc5") === 0;
    var variantFormat = gltfLowerToken(variant.format);
    for (var i = 0; i < required.length; i++) {
      var token = gltfLowerToken(required[i]);
      if (token === "container:ktx2") container = true;
      if (token.indexOf("texture-format:") === 0) format = true;
      if (token.indexOf("texture-format:bc5") === 0) bc5 = true;
      if (!variantFormat && token.indexOf("texture-format:") === 0) variantFormat = token.slice(15);
      // Tier is selected by the mount profile, not by a page-global device hint.
      if (token.indexOf("budget:") === 0 && profile) continue;
      if (!tokens[token]) {
        return false;
      }
      if (token.indexOf("device-feature:texture-compression-") === 0) {
        block = true;
      }
    }
    var tier = gltfVariantQualityRank(variant.quality);
    var ceiling = profile === "low" ? 2 : profile === "standard" ? 3 : 4;
    if (profile && (!container || !format)) return false;
    if (tier > ceiling || !block && ceiling >= 4) return false;
    if (usage && usage.ambiguous) return false;
    // Transparent base colour needs a built four-channel encoding. BC1 and
    // three-channel portable variants can discard authored blend/mask alpha.
    if (usage && usage.requiresAlpha &&
        (gltfLowerToken(variant.channels) !== "4" && gltfLowerToken(variant.channels) !== "rgba" ||
         !(/^(bc3-|bc7-|rgba8unorm)/).test(variantFormat))) return false;
    // Current WebGL/WebGPU material shaders read normal.rgb directly. BC5 has
    // only RG; selecting it would require reconstructing tangent-space Z.
    if (bc5 && usage && usage.role === "normal") return false;
    if (profile && usage && (!variant.role || !variant.colorSpace)) return false;
    if (usage && variant.colorSpace && usage.colorSpace &&
        gltfLowerToken(variant.colorSpace) !== usage.colorSpace) return false;
    if (usage && variant.role && usage.role &&
        gltfLowerToken(variant.role) !== usage.role) return false;
    return true;
  }

  // gltfVariantOutranks is the comparison SelectFromManifest sorts with.
  function gltfVariantOutranks(candidate: any, best: any) {
    var left = gltfVariantQualityRank(candidate.quality);
    var right = gltfVariantQualityRank(best.quality);
    if (left !== right) {
      return left > right;
    }
    var leftBytes = Number(candidate.bytes) || 0;
    var rightBytes = Number(best.bytes) || 0;
    if (leftBytes !== rightBytes) {
      return leftBytes < rightBytes;
    }
    return String(candidate.uri) < String(best.uri);
  }

  function gltfSelectTextureVariant(variants: any[], tokens: Record<string, boolean>, profile: string, usage: any) {
    if (!Array.isArray(variants)) {
      return null;
    }
    var best = null;
    for (var i = 0; i < variants.length; i++) {
      var variant = variants[i];
      if (!gltfVariantEligible(variant, tokens, profile, usage)) {
        continue;
      }
      if (best === null || gltfVariantOutranks(variant, best)) {
        best = variant;
      }
    }
    return best;
  }

  function gltfImageUsages(gltf: any) {
    var usages: Record<number, { role: string; colorSpace: string; ambiguous: boolean; requiresAlpha: boolean }> = {};
    var textures = Array.isArray(gltf.textures) ? gltf.textures : [];
    function add(info: any, role: string, colorSpace: string, requiresAlpha?: boolean) {
      var texture = info && textures[info.index];
      if (!texture || texture.source == null) return;
      var index = texture.source;
      var previous = usages[index];
      if (!previous) usages[index] = { role: role, colorSpace: colorSpace, ambiguous: false, requiresAlpha: !!requiresAlpha };
      else if (previous.colorSpace === "linear" && colorSpace === "linear" &&
          (previous.role === "packed" && role === "mask" || previous.role === "mask" && role === "packed")) {
        // glTF often binds one ORM image as both packed metallic/roughness
        // data and occlusion. Packed BC7 retains all sampled channels.
        previous.role = "packed";
      } else if (previous.colorSpace === "srgb" && colorSpace === "srgb" &&
          (previous.role === "base-color" && role === "emissive" || previous.role === "emissive" && role === "base-color")) {
        // One sRGB image may drive both albedo and emission. Base colour owns
        // the variant role because it may also need its authored alpha.
        previous.role = "base-color";
      } else if (previous.role !== role || previous.colorSpace !== colorSpace) previous.ambiguous = true;
      if (previous) previous.requiresAlpha = previous.requiresAlpha || !!requiresAlpha;
    }
    function markExtensionImages(value: any) {
      if (!value || typeof value !== "object") return;
      if (Number.isInteger(value.index) && textures[value.index] && textures[value.index].source != null) {
        var index = textures[value.index].source;
        if (!usages[index]) usages[index] = { role: "", colorSpace: "", ambiguous: true, requiresAlpha: false };
        else usages[index].ambiguous = true;
      }
      for (var key in value) if (Object.prototype.hasOwnProperty.call(value, key)) markExtensionImages(value[key]);
    }
    for (var material of Array.isArray(gltf.materials) ? gltf.materials : []) {
      var pbr = material.pbrMetallicRoughness || {};
      add(pbr.baseColorTexture, "base-color", "srgb", !!material.alphaMode && material.alphaMode !== "OPAQUE");
      add(pbr.metallicRoughnessTexture, "packed", "linear");
      add(material.normalTexture, "normal", "linear");
      add(material.occlusionTexture, "mask", "linear");
      add(material.emissiveTexture, "emissive", "srgb");
      const diffuse = gltfExtension(material, "KHR_materials_diffuse_transmission");
      if (diffuse) {
        add(diffuse.diffuseTransmissionTexture, "mask", "linear", true);
        add(diffuse.diffuseTransmissionColorTexture, "base-color", "srgb");
      }
      markExtensionImages(material.extensions);
    }
    return usages;
  }

  // The fragment is a stable manifest identity, never a request for GLB bytes.
  // It also covers data: images, whose literal URI is not a useful build key.
  function gltfEmbeddedImageKey(baseURL: string, index: number) {
    return new URL(baseURL).pathname + "#image=" + index;
  }

  // GOSX_texture_variants lives on an image and lists the KTX2 files the asset
  // build wrote for it: {"variants": [{uri, quality, bytes, format, channels,
  // role, colorSpace, requiredCapabilities}]}. Each entry has the shape of a
  // page-manifest texture variant, so one eligibility rule covers both. URIs
  // resolve against the GLB.
  function gltfEmbeddedImageVariants(image: any) {
    var ext = gltfExtension(image, "GOSX_texture_variants");
    return ext && Array.isArray(ext.variants) ? ext.variants : null;
  }

  function gltfResolveExternalImageURIs(gltf: any, baseURL: any, variantContext: any) {
    if (!gltf || !gltf.images || !gltf.images.length) {
      return;
    }
    // Read the table and the renderer-scoped evidence once per document. Either
    // missing means every image keeps its authored URI.
    var context = gltfTextureVariantContext(variantContext);
    var tokens = gltfTextureVariantTokens(context);
    var table = tokens ? gltfTextureVariantTable() : null;
    var profile = context && context.profile;
    if (profile === "auto") {
      profile = tokens && Object.prototype.hasOwnProperty.call(tokens, "budget:low") ? "low" :
        tokens && Object.prototype.hasOwnProperty.call(tokens, "budget:high") ? "high" : "standard";
    }
    // Empty preserves the former block-only selection. Explicit bounded
    // profiles must not claim readiness with an authored full-size fallback.
    var strict = profile === "low" || profile === "standard";
    var usages = gltfImageUsages(gltf);
    for (var i = 0; i < gltf.images.length; i += 1) {
      var image = gltf.images[i];
      if (!image) {
        continue;
      }
      var authored = typeof image.uri === "string" ? image.uri : "";
      var embedded = !authored || image.uri.indexOf("data:") === 0;
      if (!embedded) {
        try {
          image.uri = new URL(image.uri, baseURL).toString();
        } catch (_error) {
          continue;
        }
      }
      var keys = embedded ? [gltfEmbeddedImageKey(baseURL, i)] : gltfVariantTableKeys(image.uri, authored);
      var selected = false;
      // Variants written into the GLB by `gosx assets build` come first: they
      // travel with the model, so no page manifest has to list them. The page
      // table is the fallback for assets built without the extension. An image
      // with no eligible variant keeps its authored bytes.
      var embeddedVariants = gltfEmbeddedImageVariants(image);
      var candidateSets = [];
      if (tokens && embeddedVariants) {
        candidateSets.push(embeddedVariants);
      }
      for (var k = 0; table && tokens && k < keys.length; k++) {
        candidateSets.push(table[keys[k]]);
      }
      for (var c = 0; c < candidateSets.length; c++) {
        var winner = gltfSelectTextureVariant(candidateSets[c], tokens!, profile!, usages[i]);
        if (!winner) {
          continue;
        }
        try {
          image.uri = new URL(winner.uri, baseURL).toString();
          selected = true;
        } catch (_variantError) {
          // A malformed manifest URI is a preparation error for bounded tiers.
        }
        break;
      }
      if (strict && usages[i] && !selected) throw new Error("glTF texture has no compatible " + profile + " variant: " + keys[0]);
    }
  }
