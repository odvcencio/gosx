  function sceneWebGPUCanvasAlphaMode(value: any) {
    var normalized = String(value || "").trim().toLowerCase();
    if (normalized === "opaque" || normalized === "premultiplied") {
      return normalized;
    }
    return "premultiplied";
  }

  function sceneWebGPUCanvasColorSpace(value: any) {
    var normalized = String(value || "").trim().toLowerCase();
    if (normalized === "display-p3" || normalized === "srgb") {
      return normalized;
    }
    return "srgb";
  }

  function sceneWebGPUCanvasToneMappingMode(value: any) {
    var normalized = String(value || "").trim().toLowerCase();
    if (normalized === "extended" || normalized === "standard") {
      return normalized;
    }
    return "";
  }

  function sceneWebGPUNormalizeGamutMode(value: unknown): number {
    if (value === 1 || value === true) return 1;
    var normalized = String(value || "").trim().toLowerCase();
    return normalized === "p3" || normalized === "display-p3" ? 1 : 0;
  }

  function sceneWebGPUNormalizeEDRHeadroom(value: unknown): number {
    var headroom = Number(value);
    return Number.isFinite(headroom) ? Math.max(1, Math.min(16, headroom)) : 1;
  }

  // Returns presentParams.w: 0 preserves the exact SDR [0,1] clamp; >1 enables extended linear range.
  function sceneWebGPUCanvasEDRHeadroom(toneMappingMode: unknown, explicitHeadroom?: unknown): number {
    if (sceneWebGPUCanvasToneMappingMode(toneMappingMode) !== "extended") return 0;
    if (explicitHeadroom !== undefined && explicitHeadroom !== null) {
      var parsed = Number(explicitHeadroom);
      if (Number.isFinite(parsed)) {
        return parsed > 1 ? Math.min(16, parsed) : 0;
      }
    }
    return 4;
  }

  function sceneWebGPULinearSRGBToDisplayP3(rgb: ArrayLike<number>): [number, number, number] {
    var r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
    var g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
    var b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
    return [
      (0.82259287 * r + 0.17753395 * g) / 1.00012682,
      (0.03319951 * r + 0.96678350 * g) / 0.99998301,
      (0.01708535 * r + 0.07239572 * g + 0.91030148 * b) / 0.99978255,
    ];
  }

  function sceneWebGPULinearDisplayP3ToSRGB(rgb: ArrayLike<number>): [number, number, number] {
    var p3r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
    var p3g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
    var p3b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
    var a = 0.82259287 / 1.00012682, b = 0.17753395 / 1.00012682;
    var c = 0.03319951 / 0.99998301, d = 0.96678350 / 0.99998301;
    var e = 0.01708535 / 0.99978255, f = 0.07239572 / 0.99978255, g = 0.91030148 / 0.99978255;
    var determinant = a * d - b * c;
    var r = (d * p3r - b * p3g) / determinant;
    var green = (a * p3g - c * p3r) / determinant;
    return [r, green, (p3b - e * r - f * green) / g];
  }

  function sceneWebGPUMapLinearDisplayP3Gamut(rgb: ArrayLike<number>, edrHeadroom: number = 1): [number, number, number] {
    var r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
    var g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
    var b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
    var headroom = sceneWebGPUNormalizeEDRHeadroom(edrHeadroom);
    if (r >= 0 && g >= 0 && b >= 0 && r <= headroom && g <= headroom && b <= headroom) return [r, g, b];
    var weightSum = 0.22897456 + 0.69173852 + 0.07928691;
    var luminance = Math.max(0, Math.min(headroom,
      (0.22897456 * r + 0.69173852 * g + 0.07928691 * b) / weightSum));
    var dr = r - luminance, dg = g - luminance, db = b - luminance;
    var low = 0, high = 1;
    for (var step = 0; step < 24; step++) {
      var chroma = (low + high) * 0.5;
      var cr = luminance + chroma * dr;
      var cg = luminance + chroma * dg;
      var cb = luminance + chroma * db;
      if (cr >= 0 && cg >= 0 && cb >= 0 && cr <= headroom && cg <= headroom && cb <= headroom) low = chroma;
      else high = chroma;
    }
    return [
      Math.max(0, Math.min(headroom, luminance + low * dr)),
      Math.max(0, Math.min(headroom, luminance + low * dg)),
      Math.max(0, Math.min(headroom, luminance + low * db)),
    ];
  }

  function sceneWebGPUPostfxColorVector(rgb: ArrayLike<number>, gamutMode: unknown = 0, edrHeadroom: number = 1): [number, number, number] {
    if (sceneWebGPUNormalizeGamutMode(gamutMode) === 0) {
      return [
        Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0,
        Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0,
        Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0,
      ];
    }
    return sceneWebGPUMapLinearDisplayP3Gamut(sceneWebGPULinearSRGBToDisplayP3(rgb), edrHeadroom);
  }

  function sceneWebGPUCanvasPowerPreference(value: any) {
    var normalized = String(value || "").trim().toLowerCase();
    if (normalized === "high-performance" || normalized === "low-power") {
      return normalized;
    }
    return "";
  }

  // Environment.LightModel "physical": light and environment colours decode from sRGB to linear.
  function wgpuLightChannel(c: number, physical: boolean) { return !physical ? c : c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function wgpuIBLStatus(s: any) { const state = s?.uniformState, global = state?.iblResources?.diagnostics, probes = state?.localProbes?.diagnostics; return probes ? { ...global, probes } : global || null; }
  function wgpuTextureReadiness(cache: any) {
    let pending = 0, failed = 0, refinements = 0;
    for (const record of cache.values()) {
      if (record?.failed || record?.refinementFailed) failed++;
      else if (record?.pending) { pending++; if (record.refining) refinements++; }
    }
    return refinements ? { pending, failed, refinements } : { pending, failed };
  }
  function wgpuBundlePhysicalLights(bundle: any) { return wgpuPhysicalLights(bundle && bundle.environment); }
  function wgpuPhysicalLights(environment: any) { return Boolean(environment && String(environment.lightModel || "").trim().toLowerCase() === "physical"); }
  function wgpuRetainFloatUpload(data: Float32Array) {
    return { data, words: new Uint32Array(data.buffer, data.byteOffset, data.length), uploaded: new Uint32Array(data.length), written: 0, revision: 0 };
  }

  function wgpuWriteChangedFloats(device: any, buffer: any, state: ReturnType<typeof wgpuRetainFloatUpload>, length = state.data.length, byteOffset = 0) {
    // Compare the bits so packed integer uniforms, signed zero and NaN
    // payloads have the same identity as the bytes sent to the GPU.
    const { words, uploaded, written } = state;
    let first = 0;
    while (first < length && first < written && words[first] === uploaded[first]) first++;
    if (first === length) return;
    let end = length;
    while (end > first && end <= written && words[end - 1] === uploaded[end - 1]) end--;
    device.queue.writeBuffer(buffer, byteOffset + first * 4, state.data, first, end - first);
    uploaded.set(words.subarray(first, end), first);
    state.written = Math.max(written, end); state.revision++;
  }

  function destroyGPUTimingResources(timing: any) {
    if (!timing || timing === false) return;
    destroyRendererGPUResource(timing.querySet);
    var slots = Array.isArray(timing.slots) ? timing.slots : [];
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i];
      if (!slot) continue;
      try {
        if (slot.readback && typeof slot.readback.unmap === "function" && slot.mapping) slot.readback.unmap();
      } catch (_unmapError) {}
      destroyRendererGPUResource(slot.resolve);
      destroyRendererGPUResource(slot.readback);
      slot.pending = false;
      slot.mapping = false;
    }
  }

  function wgpuTrackedBufferSize(buffer: any) {
    if (!buffer) return 0;
    if (typeof buffer.size === "number") return buffer.size;
    if (typeof buffer._gosxByteLength === "number") return buffer._gosxByteLength;
    return 0;
  }

  function pointsDefaultColorChanged(entry: any, rgba: any) {
    var cached = entry._cachedParticleDefaultColor;
    return !cached ||
      cached[0] !== rgba[0] ||
      cached[1] !== rgba[1] ||
      cached[2] !== rgba[2] ||
      cached[3] !== rgba[3];
  }

  function ensurePointsParticleData(entry: any, count: any, hasSizes: any, hasColors: any, defaultColorRGBA: any) {
    var pos = entry._cachedPos;
    var sizes = hasSizes ? entry._cachedSizes : null;
    var colors = hasColors ? entry._cachedColors : null;
    if (
      entry._cachedParticleData &&
      entry._cachedParticleCount === count &&
      entry._cachedParticlePositions === pos &&
      entry._cachedParticleSizes === sizes &&
      entry._cachedParticleColors === colors &&
      !pointsDefaultColorChanged(entry, defaultColorRGBA)
    ) {
      return entry._cachedParticleData;
    }

    var particleData = new Float32Array(count * 8);
    for (var pi = 0; pi < count; pi++) {
      var base = pi * 8;
      particleData[base + 0] = pos[pi * 3];
      particleData[base + 1] = pos[pi * 3 + 1];
      particleData[base + 2] = pos[pi * 3 + 2];
      particleData[base + 3] = hasSizes ? sizes[pi] : sceneNumber(entry.size, 1);
      if (hasColors) {
        particleData[base + 4] = colors[pi * 4];
        particleData[base + 5] = colors[pi * 4 + 1];
        particleData[base + 6] = colors[pi * 4 + 2];
        particleData[base + 7] = colors[pi * 4 + 3];
      } else {
        particleData[base + 4] = defaultColorRGBA[0];
        particleData[base + 5] = defaultColorRGBA[1];
        particleData[base + 6] = defaultColorRGBA[2];
        particleData[base + 7] = 1.0;
      }
    }

    entry._cachedParticleData = particleData;
    entry._cachedParticleCount = count;
    entry._cachedParticlePositions = pos;
    entry._cachedParticleSizes = sizes;
    entry._cachedParticleColors = colors;
    entry._cachedParticleDefaultColor = defaultColorRGBA.slice ? defaultColorRGBA.slice(0, 4) : [
      defaultColorRGBA[0], defaultColorRGBA[1], defaultColorRGBA[2], defaultColorRGBA[3],
    ];
    return particleData;
  }

  function instancedMeshUsesCull(mesh: any) {
    return Boolean(typeof mesh.cullKernelWGSL === "string" && mesh.cullKernelWGSL.trim()) || webGPUBuiltinCullEligible(mesh);
  }
  function sceneSelenaWGSLSource(material: any) {
    var src = typeof material.customVertexWGSL === "string" && material.customVertexWGSL.trim()
      ? material.customVertexWGSL
      : material.customFragmentWGSL;
    return String(src || "").trim();
  }

  function sceneSelenaUniformBufferSlot(renderContext: any) {
    var suffix = renderContext && typeof renderContext.uniformSlotSuffix === "string"
      ? renderContext.uniformSlotSuffix.trim().replace(/[^A-Za-z0-9_-]+/g, "-")
      : "";
    return suffix ? "_gosxWGPUSelenaUniform_" + suffix : "_gosxWGPUSelenaUniform";
  }

  function sceneSelenaResourceRef(material: any, descriptor: any) {
    var name = descriptor && descriptor.name;
    var value = sceneSelenaMaterialValue(material, name);
    if (value && typeof value === "object") {
      if (typeof value.resource === "string") return value.resource.trim();
      if (typeof value.ref === "string") return value.ref.trim();
      if (typeof value.sceneResource === "string") return value.sceneResource.trim();
    }
    if (typeof value === "string") {
      var trimmed = value.trim();
      if (trimmed.indexOf("gosx:") === 0 || trimmed.indexOf("water:") === 0 || trimmed.indexOf("elio:") === 0) return trimmed;
    }
    return "";
  }

  function sceneSelenaParseResourceRef(ref: any) {
    if (typeof ref !== "string") return null;
    var trimmed = ref.trim();
    if (!trimmed) return null;
    var parts = trimmed.split(":").filter(function(part) { return part !== ""; });
    if (parts[0] === "gosx") parts.shift();
    if ((parts[0] !== "water" && parts[0] !== "elio") || parts.length < 3) return null;
    return { kind: parts[0], id: parts[1], slot: parts.slice(2).join(":") };
  }

  function wgpuSceneSelenaTextureURL(material: any, texture: any, index: any) {
    var name = texture && texture.name;
    var value = sceneSelenaMaterialValue(material, name);
    if (typeof value === "string" && value.trim() && !value.trim().startsWith("gosx:") && !sceneSelenaParseResourceRef(value)) {
      return value.trim();
    }
    if (material && name && typeof material[name] === "string" && material[name].trim()) {
      return material[name].trim();
    }
    if (index === 0 && material && typeof material.texture === "string" && material.texture.trim()) {
      return material.texture.trim();
    }
    return "";
  }

  function wgpuSceneSelenaTextureDescriptors(layout: any) {
    return layout && Array.isArray(layout.textures) ? layout.textures : [];
  }

  function sceneSelenaStorageBufferDescriptors(layout: any) {
    if (layout && Array.isArray(layout.storageBuffers)) return layout.storageBuffers;
    if (layout && Array.isArray(layout.buffers)) {
      return layout.buffers.filter(function(buffer: any) {
        var kind = String(buffer && (buffer.kind || buffer.type || "")).toLowerCase();
        return kind.indexOf("storage") >= 0;
      });
    }
    return [];
  }

  // sceneSelenaStateDescriptors returns a material's Selena `state`
  // statefields (bindings.Layout.States), e.g. the water pool pass's
  // `state height` feedback heightfield. This is DISTINCT from
  // sceneSelenaStorageBufferDescriptors (which reads a hand-authored
  // "storageBuffers"/"buffers" descriptor list): a Selena-compiled mesh+state
  // material emits its statefield as `layout.states[]` + a companion
  // `layout.grid` uniform (StateGrid{gridWidth,gridHeight}), not a generic
  // storage buffer entry. No current non-water Selena custom material
  // declares `state`, so this is purely additive.
  function sceneSelenaStateDescriptors(layout: any) {
    return layout && Array.isArray(layout.states) ? layout.states : [];
  }

  function wgpuSelenaAttributeSource(name: any) {
    switch (name) {
    case "position": return "positions";
    case "normal": return "normals";
    case "uv": return "uvs";
    case "tangent": return "tangents";
    default: return "";
    }
  }

  function sceneSelenaPipelineAttributes(layout: any) {
    var attrs = Array.isArray(layout && layout.attributes) ? layout.attributes : [];
    var out = [];
    var seenLocations: any = {};
    // Single static membership string of canonical reserved aliases that
    // must never become custom attributes.
    var RESERVED = "|position|positions|normal|normals|uv|uvs|uv1|tangent|tangents|index|indices|skin|skinIndex|joints|weights|";
    // Single pass over the declared layout so output preserves the original
    // Selena attribute order. Each descriptor is validated in place or
    // dropped entirely (fail closed).
    for (var i = 0; i < attrs.length; i++) {
      var attr = attrs[i] || {};
      var name = typeof attr.name === "string" ? attr.name.trim() : "";
      if (!name) continue;
      // Only exact float/vec2/vec3/vec4 types are supported.
      var type = String(attr.type || "");
      var comps = type === "float" ? 1 : type === "vec2" ? 2 :
        type === "vec3" ? 3 : type === "vec4" ? 4 : 0;
      if (!comps) continue;
      // Builtin sources come from the shared helper; everything else must
      // clear the reserved list and identifier validation.
      var source = wgpuSelenaAttributeSource(name);
      var isBuiltin = !!source;
      if (!isBuiltin) {
        if (RESERVED.indexOf("|" + name + "|") !== -1) continue;
        // Custom names must be valid WGSL-safe identifiers.
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
        source = "custom";
        // Custom shader locations must be explicit nonnegative integers.
        var n = Number(attr.location);
        if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) continue;
      }
      // Location: explicit value when provided, else prior builtin fallback
      // of the running slot index (compatible only for builtin attributes).
      var loc;
      if (attr.location != null && Number.isFinite(Number(attr.location))) {
        loc = Math.floor(Number(attr.location));
        if (loc < 0 || loc !== Number(attr.location)) continue;
      } else {
        if (!isBuiltin) continue; // custom already required a location above
        loc = out.length;
      }
      // Skip any descriptor whose location duplicates an earlier emission.
      if (seenLocations[loc]) continue;
      seenLocations[loc] = true;
      out.push({
        name: name,
        source: source,
        slot: out.length,
        components: comps,
        shaderLocation: loc,
        format: comps === 1 ? "float32" : comps === 2 ? "float32x2" :
          comps === 3 ? "float32x3" : "float32x4",
      });
    }
    return out;
  }

  // Pack the grid as two u32 values, using a scalar for a square grid.
  // Fall back to material.customUniforms.grid when a draw omits its grid.
  // Without either value the caller cannot construct the bind group.
  function sceneSelenaGridUniformData(material: any, renderContext: any) {
    var grid = renderContext && renderContext.grid;
    if (grid === undefined || grid === null) {
      grid = material && material.customUniforms && material.customUniforms.grid;
    }
    if (grid === undefined || grid === null) return null;
    var width, height;
    if (typeof grid === "number" || typeof grid === "string") {
      width = sceneNumber(grid, 0);
      height = width;
    } else {
      width = sceneNumber(grid.width, 0);
      height = sceneNumber(grid.height, width);
    }
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    return new Uint32Array([width, height]);
  }

  // sceneSelenaComputeGridUniformData packs a feedback material's
  // GridUniforms{gridWidth,gridLen} uniform (8 bytes, 2x u32) straight from
  // the WaterSystem's own resolution/cellCount -- UNLIKE the render path's
  // sceneSelenaGridUniformData (StateGrid{gridWidth,gridHeight}, sourced from
  // renderContext.grid), gridLen here is the total cell COUNT (dispatch
  // bounds check), not a second grid dimension. See design doc 3.4.2/3.5:
  // "resolution/cellCount are supplied to kernels ONLY via GridUniforms, not
  // as context fields".
  function sceneSelenaComputeGridUniformData(system: any) {
    var resolution = Math.max(1, Math.floor(sceneNumber(system && system.resolution, 1)));
    var cellCount = Math.max(1, Math.floor(sceneNumber(system && system.cellCount, resolution * resolution)));
    return new Uint32Array([resolution, cellCount]);
  }

  function wgpuToneMapMode(environment: any, usePostProcessing: any) {
    if (usePostProcessing) return 4;
    var mode = environment && typeof environment.toneMapping === "string"
      ? environment.toneMapping.trim().toLowerCase()
      : "";
    if (mode === "linear" || mode === "none") return 0;
    if (mode === "reinhard") return 2;
    if (mode === "filmic") return 3;
    return 1;
  }

  function webGPUIBLProduct(ibl: any, name: any, role: any, view: any, format: any) {
    var source = ibl && ibl[name] && typeof ibl[name] === "object" ? ibl[name] : null;
    if (!source || typeof source.uri !== "string" || !source.uri.trim()) return null;
    var descriptor = wgpuTextureDescriptor(source, source.uri, role, "linear");
    if (descriptor.role !== role || descriptor.colorSpace !== "linear" || descriptor.view !== view) return null;
    if (descriptor.format && descriptor.format !== format) return null;
    return descriptor;
  }

  function webGPUIBLRecordValid(record: any, descriptor: any, brdfModel: any) {
    if (!record || !record.loaded || record.failed) return false;
    if (!descriptor || descriptor.width <= 0 || descriptor.height <= 0 || descriptor.faces <= 0 || descriptor.mipLevels <= 0) return false;
    var metadata = record.keyValues || {};
    if (metadata.GoSXiblRole !== descriptor.role) return false;
    if (metadata.GoSXColorSpace !== "linear") return false;
    if (brdfModel && metadata.GoSXiblModel !== brdfModel) return false;
    var expectedVKFormat = descriptor.format === "rgba16f" ? 97 : (descriptor.format === "rg16f" ? 83 : 0);
    if (!expectedVKFormat || record.vkFormat !== expectedVKFormat) return false;
    if (record.width !== descriptor.width || record.height !== descriptor.height) return false;
    if (record.faces !== descriptor.faces || record.levels !== descriptor.mipLevels) return false;
    return true;
  }

  function webGPUIBLRoughnessMappingValid(ibl: any, mipLevels: any) {
    var mapping = ibl && Array.isArray(ibl.roughnessPerLevel) ? ibl.roughnessPerLevel : [];
    if (mipLevels <= 0 || mapping.length !== mipLevels) return false;
    for (var i = 0; i < mapping.length; i++) {
      var expected = mipLevels <= 1 ? 0 : i / (mipLevels - 1);
      if (!Number.isFinite(mapping[i]) || Math.abs(mapping[i] - expected) > 0.000001) return false;
    }
    return true;
  }

  // Normal-incidence dielectric Fresnel for an authored material IOR:
  // F0 = ((ior-1)/(ior+1))^2. Total function — missing, null, invalid,
  // non-finite, negative and 0<ior<1 inputs fall back to the default ior
  // 1.5 (F0 0.04); the glTF explicit-zero compatibility mode maps to a
  // Fresnel of exactly 1. The (ior-1)/(ior+1) form stays stable for huge
  // finite inputs and the result always fits float32 for upload.
  function sceneWebGPUDielectricF0(ior: any) {
    var value = typeof ior === "number"
      ? ior
      : (typeof ior === "string" && ior.trim() !== "" ? Number(ior) : NaN);
    if (!(Number.isFinite(value) && (value >= 1 || value === 0))) {
      value = 1.5;
    }
    if (value === 0) {
      return 1;
    }
    var t = (value - 1) / (value + 1);
    return t * t;
  }

  // Effective dielectric specular factors from the authored KHR-style
  // specularIntensity / specularColor factors. The intensity contract is a
  // finite number in [0, 1] — an explicit 0 is valid, an omitted value
  // means 1 — and the color contract is exactly three finite non-negative
  // LINEAR components, omitted meaning white. The effective F0 is
  // min(IOR F0 * color, 1) * intensity with the clamp applied BEFORE the
  // intensity so a finite HDR tint above 1 clamps to 1 rather than scaling
  // past it, and F90 is the intensity itself. Every returned component is
  // finite and non-negative, so the packed buffer can never see NaN or
  // Infinity, and the result is bounded to [0, 1]. A future specular
  // texture must multiply its colour into `color` BEFORE this clamp, never
  // into an already-clamped F0.
  function wgpuIsNonNegRGB(color: any): boolean {
    if (!(color && typeof color.length === "number" && color.length === 3)) return false;
    for (var i = 0; i < 3; i++) if (!(typeof color[i] === "number" && Number.isFinite(color[i]) && color[i] >= 0)) return false;
    return true;
  }
  function sceneWebGPUSpecularFactors(material: any) {
    var mat = material || {}, intensity = mat.specularIntensity;
    if (!(typeof intensity === "number" && Number.isFinite(intensity) && intensity >= 0 && intensity <= 1)) intensity = 1;
    var color = wgpuIsNonNegRGB(mat.specularColor) ? mat.specularColor : [1, 1, 1];
    var iorF0 = sceneWebGPUDielectricF0(mat.ior);
    return { f0: [Math.min(iorF0 * color[0], 1) * intensity, Math.min(iorF0 * color[1], 1) * intensity, Math.min(iorF0 * color[2], 1) * intensity], f90: intensity };
  }
  function sceneWebGPUSpecularColorLogs(material: any) {
    var mat = material || {}, color = wgpuIsNonNegRGB(mat.specularColor) ? mat.specularColor : null;
    var iorF0 = sceneWebGPUDielectricF0(mat.ior), out = [0, 0, 0];
    for (var j = 0; j < 3; j++) { var c = color ? color[j] : 1; out[j] = (iorF0 > 0 && c > 0) ? Math.log2(iorF0) + Math.log2(c) : -1e30; }
    return out;
  }
  function sceneWebGPUHasEmissiveColor(material: any) { return wgpuIsNonNegRGB(material && material.emissiveColor); }
  function sceneWebGPUEmissiveColor(material: any) { return sceneWebGPUHasEmissiveColor(material) ? material.emissiveColor : [0, 0, 0]; }
  function sceneWebGPURimColor(material: any) { return wgpuIsNonNegRGB(material && material.rimColor) ? material.rimColor : [1, 1, 1]; }

  function webGPUObjectVertexCount(obj: any) {
    var n = obj && obj.vertexCount;
    if (typeof n === "number" && n - n === 0) return n > 0 ? Math.floor(n) : 0; // finite: sceneNumber would return it unchanged
    return Math.max(0, Math.floor(sceneNumber(n, obj && obj.vertices && obj.vertices.count || 0)));
  }

  function webGPUDirectAttribute(obj: any, key: any, count: any, tupleSize: any) {
    var vertices = obj && obj.vertices;
    var isCustom = typeof key === "string" && key.indexOf("custom:") === 0;
    var data;
    if (isCustom) {
      // Custom streams resolve fail-closed from vertices.attributes only.
      var attrs = vertices && typeof vertices.attributes === "object" ? vertices.attributes : null;
      var entry = attrs ? attrs[key.slice("custom:".length)] : null;
      if (
        !entry ||
        typeof entry !== "object" ||
        !(entry.data instanceof Float32Array) ||
        entry.itemSize !== tupleSize
      ) {
        return null;
      }
      data = entry.data;
    } else {
      data = vertices && vertices[key];
      if (!vertices || !data || typeof data.length !== "number") {
        return null;
      }
    }
    var required = (typeof count === "number" && count - count === 0 ? Math.max(0, Math.floor(count)) : Math.max(0, Math.floor(sceneNumber(count, 0)))) * Math.max(1, tupleSize);
    if (required <= 0 || data.length < required) {
      return null;
    }
    if (!isCustom && !(data instanceof Float32Array)) {
      data = new Float32Array(data);
      vertices[key] = data;
    }
    if (data.length === required) {
      return data;
    }
    var views = vertices._wgpuAttributeViews;
    if (!views) {
      views = Object.create(null);
      vertices._wgpuAttributeViews = views;
    }
    var viewKey = key + ":" + required;
    var record = views[viewKey];
    if (!record || record.source !== data) {
      record = {
        source: data,
        view: data.subarray(0, required),
      };
      views[viewKey] = record;
    }
    return record.view;
  }

  // Nine passes ask whether a record is skinned. The answer is kept on the record for the rendered frame it was
  // read in (webGPUReflectSerial counts frames) while its geometry, skin and joint array stay the same.
  function webGPUObjectIsSkinned(obj: any) {
    if (!obj) return false;
    var memoVertices = obj.vertices, memoSkin = obj.skin, memoJoints = memoSkin && memoSkin.jointMatrices;
    if (obj._gosxWGPUSkinnedSerial === webGPUReflectSerial && obj._gosxWGPUSkinnedVertices === memoVertices && obj._gosxWGPUSkinnedSkin === memoSkin &&
        obj._gosxWGPUSkinnedJoints === memoJoints && obj._gosxWGPUSkinnedJointLength === (memoJoints && memoJoints.length) && obj._gosxWGPUSkinnedCount === obj.vertexCount) return obj._gosxWGPUSkinnedValue;
    var value = webGPUObjectIsSkinnedUncached(obj);
    obj._gosxWGPUSkinnedSerial = webGPUReflectSerial; obj._gosxWGPUSkinnedVertices = memoVertices; obj._gosxWGPUSkinnedSkin = memoSkin;
    obj._gosxWGPUSkinnedJoints = memoJoints; obj._gosxWGPUSkinnedJointLength = memoJoints && memoJoints.length; obj._gosxWGPUSkinnedCount = obj.vertexCount; obj._gosxWGPUSkinnedValue = value;
    return value;
  }

  function webGPUObjectIsSkinnedUncached(obj: any) {
    var count = webGPUObjectVertexCount(obj);
    var vertices = obj && obj.vertices;
    var skin = obj && obj.skin;
    var jointMatrices = skin && skin.jointMatrices;
    return Boolean(
      count > 0 &&
      vertices &&
      skin &&
      jointMatrices &&
      typeof jointMatrices.length === "number" &&
      jointMatrices.length >= 16 &&
      webGPUDirectAttribute(obj, "positions", count, 3) &&
      webGPUDirectAttribute(obj, "joints", count, 4) &&
      webGPUDirectAttribute(obj, "weights", count, 4)
    );
  }

  // Default: merge only overlapping/touching payloads, excluding stride padding, and never bridge sparse slots.
  // Opt-in (coalesceAdjacentSlots, stride <= 256): merge 16+ contiguous slots up to 32768 bytes,
  // including interior padding, ending exactly at the last payload.
  function wgpuWriteDirtyRuns(device: any, buffer: any, data: Float32Array, strideBytes: number, slots: number[], bytes: number[], count: number, coalesceAdjacentSlots?: boolean) {
    var padded = coalesceAdjacentSlots && strideBytes > 0 && strideBytes <= 256;
    for (var i = 0; i < count;) {
      var start = slots[i] * strideBytes, end = start + bytes[i], run = i;
      if (padded) while (run - i < 15 && run + 1 < count && slots[run + 1] === slots[run] + 1 && slots[run + 1] * strideBytes + bytes[run + 1] - start <= 32768) run++;
      var mergePadded = padded && run - i >= 15;
      for (i++; i < count; i++) {
        var slotStart = slots[i] * strideBytes;
        if (mergePadded ? slots[i] !== slots[i - 1] + 1 || slotStart + bytes[i] - start > 32768 : slotStart > end) break;
        end = Math.max(end, slotStart + bytes[i]);
      }
      device.queue.writeBuffer(buffer, start, data.subarray(start / 4, end / 4));
    }
  }

  // webGPUFiniteOr: v when it is a finite number, else sceneNumber's answer, without Number() on the common case.
  function webGPUFiniteOr(v: unknown, fallback: number) {
    return typeof v === "number" && v - v === 0 ? v : sceneNumber(v, fallback);
  }

  function webGPUMat4Sanitized(out: Float64Array, m: ArrayLike<number>) {
    for (var i = 0; i < 16; i++) out[i] = webGPUFiniteOr(m && m[i], i % 5 === 0 ? 1 : 0);
    return out;
  }

  // out[outOffset..+16] = a * the matrix in b at bOffset. `a` is already read through webGPUMat4Sanitized.
  function webGPUMat4MultiplyInto(out: any, outOffset: any, a: any, b: any, bOffset: any) {
    var a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3], a4 = a[4], a5 = a[5], a6 = a[6], a7 = a[7];
    var a8 = a[8], a9 = a[9], a10 = a[10], a11 = a[11], a12 = a[12], a13 = a[13], a14 = a[14], a15 = a[15];
    for (var col = 0; col < 4; col++) {
      var bi = bOffset + col * 4;
      var b0 = webGPUFiniteOr(b[bi], col === 0 ? 1 : 0);
      var b1 = webGPUFiniteOr(b[bi + 1], col === 1 ? 1 : 0);
      var b2 = webGPUFiniteOr(b[bi + 2], col === 2 ? 1 : 0);
      var b3 = webGPUFiniteOr(b[bi + 3], col === 3 ? 1 : 0);
      var oi = outOffset + col * 4;
      out[oi] = a0 * b0 + a4 * b1 + a8 * b2 + a12 * b3;
      out[oi + 1] = a1 * b0 + a5 * b1 + a9 * b2 + a13 * b3;
      out[oi + 2] = a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
      out[oi + 3] = a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
    }
  }

  function webGPUElioBoneData(obj: any, jointCount: any) {
    var skin = obj && obj.skin, jm = skin && skin.jointMatrices;
    if (!skin || !jm || typeof jm.length !== "number" || jointCount <= 0) return null;
    var total = jointCount * 16, data = skin._gosxWGPUElioBoneData, inputs = skin._gosxWGPUElioBoneInputs, model = webGPUObjectModelMatrix(obj);
    var same = !!data && !!inputs && data.length === total && inputs.length === total + 16; // same: model and joints equal last frame's
    if (!same) { skin._gosxWGPUElioBoneData = data = new Float32Array(total); skin._gosxWGPUElioBoneInputs = inputs = new Float32Array(total + 16); }
    for (var m = 0; same && m < total + 16; m++) if (inputs[m] !== (m < 16 ? model[m] : jm[m - 16])) same = false;
    if (!(skin._gosxWGPUElioBoneChanged = !same)) return data;
    skin._gosxWGPUElioBoneVersion = (Number.isSafeInteger(skin._gosxWGPUElioBoneVersion) ? skin._gosxWGPUElioBoneVersion : 0) + 1;
    for (var c = 0; c < total + 16; c++) inputs[c] = c < 16 ? model[c] : jm[c - 16];
    var modelValues = webGPUMat4Sanitized(new Float64Array(16), model);
    for (var i = 0; i < jointCount; i++) webGPUMat4MultiplyInto(data, i * 16, modelValues, jm, i * 16);
    return data;
  }

  // webGPUObjectResourceOwner returns the object that owns a draw record's
  // per-object GPU state. The scene rebuilds each mesh draw record every
  // frame; resourceOwner is the scene object behind it, which lasts. State
  // cached on the record itself is lost at the end of the frame, and the
  // GPU buffers it held stay allocated until the renderer is disposed.
  function webGPUObjectResourceOwner(obj: any) {
    return obj && obj.resourceOwner || obj;
  }

  function webGPUComputedMorphArray(morph: any, key: any, count: any, components: any) {
    var required = Math.max(0, Math.floor(sceneNumber(count, 0))) * Math.max(1, Math.floor(sceneNumber(components, 1)));
    var source = morph && morph[key];
    if (!source || required <= 0 || typeof source.length !== "number" || source.length < required) return null;
    var typed = source instanceof Float32Array ? source : toSceneFloat32Array(source);
    if (typed !== source && morph) morph[key] = typed;
    return typed.length === required ? typed : typed.subarray(0, required);
  }

  function webGPUComputedMorphDefaultArray(morph: any, key: any, count: any, components: any, defaults: any) {
    var required = Math.max(0, Math.floor(sceneNumber(count, 0))) * Math.max(1, Math.floor(sceneNumber(components, 1)));
    if (required <= 0) return null;
    var data = morph && morph[key];
    if (!data || data.length !== required) {
      data = new Float32Array(required);
      var width = Math.max(1, Math.floor(sceneNumber(components, 1)));
      for (var i = 0; i < count; i++) {
        for (var c = 0; c < width; c++) {
          data[i * width + c] = sceneNumber(defaults && defaults[c], 0);
        }
      }
      if (morph) morph[key] = data;
    }
    return data;
  }

  function webGPUComputedMorphUniformData(obj: any, morph: any, count: any) {
    var data = morph && morph._gosxWGPUComputedMorphUniformData;
    if (!data || data.length !== 20) {
      data = new Float32Array(20);
      if (morph) morph._gosxWGPUComputedMorphUniformData = data;
    }
    var matrix = morph && morph.modelMatrix || webGPUObjectModelMatrix(obj);
    for (var i = 0; i < 16; i++) {
      data[i] = sceneNumber(matrix && matrix[i], i % 5 === 0 ? 1 : 0);
    }
    data[16] = Math.max(0, Math.min(1, sceneNumber(morph && morph.alpha, 0.45)));
    data[17] = Math.max(0, Math.floor(sceneNumber(count, 0)));
    data[18] = 0;
    data[19] = 0;
    return data;
  }

  function webGPUComputedMorphPackedData(morph: any, slot: any, count: any, positions: any, normals: any, tangents: any) {
    if (!morph || !positions || !normals || !tangents) return null;
    var cache = morph[slot];
    if (
      cache &&
      cache.count === count &&
      cache.positions === positions &&
      cache.normals === normals &&
      cache.tangents === tangents
    ) {
      return cache.data;
    }
    var data = new Float32Array(Math.max(0, count) * 10);
    for (var i = 0; i < count; i++) {
      var p = i * 3;
      var t = i * 4;
      var out = i * 10;
      data[out] = sceneNumber(positions[p], 0);
      data[out + 1] = sceneNumber(positions[p + 1], 0);
      data[out + 2] = sceneNumber(positions[p + 2], 0);
      data[out + 3] = sceneNumber(normals[p], 0);
      data[out + 4] = sceneNumber(normals[p + 1], 0);
      data[out + 5] = sceneNumber(normals[p + 2], 1);
      data[out + 6] = sceneNumber(tangents[t], 1);
      data[out + 7] = sceneNumber(tangents[t + 1], 0);
      data[out + 8] = sceneNumber(tangents[t + 2], 0);
      data[out + 9] = sceneNumber(tangents[t + 3], 1);
    }
    morph[slot] = {
      count: count,
      positions: positions,
      normals: normals,
      tangents: tangents,
      data: data,
    };
    return data;
  }

  function webGPUObjectComputedMorphDrawRecord(obj: any) {
    var record = obj && obj._gosxWGPUComputedMorphRecord;
    return record && record.positionBuffer && record.normalBuffer && record.tangentBuffer ? record : null;
  }

  function webGPUBindComputedMorphBuffer(pass: any, slot: any, buffer: any, count: any, components: any) {
    if (!buffer) return false;
    var byteSize = Math.max(4, Math.max(0, Math.floor(sceneNumber(count, 0))) * Math.max(1, components) * 4);
    pass.setVertexBuffer(slot, buffer, 0, byteSize);
    return true;
  }

  function webGPUCountSkinnedMeshes(bundle: any) {
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var count = 0;
    for (var i = 0; i < objects.length; i++) {
      if (webGPUObjectIsSkinned(objects[i])) count++;
    }
    return count;
  }

  // webGPUCountViewCulledMeshObjects counts bundle.meshObjects entries with
  // viewCulled === true -- the CPU frustum cull applied before buildDrawList
  // ever hands an object to drawPBRObjects. data-gosx-scene3d-webgpu-mesh-objects
  // publishes bundle.meshObjects.length UNCONDITIONALLY (a bundle/authoring
  // count, not a "what actually drew" count), so a viewCulled object still
  // counts there -- that ambiguity is exactly what let three Selena mesh
  // planes read "3" on data-gosx-scene3d-webgpu-mesh-objects for ~two weeks
  // while a camera-depth sign error CPU-frustum-culled them to zero pixels.
  // Pairing this SUBMITTED/CULLED split (mesh-draw-calls vs mesh-view-culled)
  // alongside the bundle count, mirroring the point/compute-particle
  // draw-call counters, closes that diagnostic gap.
  function webGPUCountViewCulledMeshObjects(bundle: any) {
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var count = 0;
    for (var i = 0; i < objects.length; i++) {
      if (objects[i] && objects[i].viewCulled) count++;
    }
    return count;
  }

  // webGPUCountUndrawableMeshObjects counts entries buildDrawList rejects for
  // DEGENERATE GEOMETRY (non-finite vertexOffset/vertexCount, or zero
  // vertices) rather than for frustum culling. Without it the accounting is
  // open-ended: meshObjects - meshDrawCalls - meshViewCulled leaves an
  // unexplained remainder that could be a cull bug, a planner bug or a
  // geometry bug. With it the identity
  //     meshObjects == meshDrawCalls + meshViewCulled + meshUndrawable
  // closes, and any violation is itself a reportable defect.
  function webGPUCountUndrawableMeshObjects(bundle: any) {
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var count = 0;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!obj || obj.viewCulled) continue;
      if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0) count++;
    }
    return count;
  }

  function webGPUSceneMeshVertexCount(bundle: any) {
    var count = Math.max(0, Math.floor(sceneNumber(bundle && bundle.worldMeshVertexCount, 0))), positions = bundle && bundle.worldMeshPositions;
    if (positions && Number.isFinite(positions.length)) {
      count = Math.max(count, Math.floor(positions.length / 3));
    }
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    for (var obj of objects) {
      if (!sceneWebGPUUsesSharedMeshStreams(obj)) continue;
      count = Math.max(count, Math.floor(sceneNumber(obj.vertexOffset, 0) + sceneNumber(obj.vertexCount, 0)));
    }
    return count;
  }

  function webGPUSceneMeshAttributeData(bundle: any, key: any, components: any, defaults: any, vertexCount: any) {
    var required = Math.max(0, Math.floor(vertexCount || 0)) * Math.max(1, components);
    var source = bundle && bundle[key];
    if (source && typeof source.length === "number" && source.length >= required) {
      var typed = toSceneFloat32Array(source);
      if (typed !== source && bundle) bundle[key] = typed;
      return typed.length === required ? typed : typed.subarray(0, required);
    }

    var cacheKey = "_gosxWGPUDefault" + key;
    var cacheCountKey = cacheKey + "VertexCount";
    var data = bundle && bundle[cacheKey];
    if (!data || data.length !== required || bundle[cacheCountKey] !== vertexCount) {
      data = new Float32Array(required);
      var stride = Math.max(1, components);
      for (var i = 0; i < vertexCount; i++) {
        for (var c = 0; c < stride; c++) {
          data[i * stride + c] = sceneNumber(defaults && defaults[c], 0);
        }
      }
      if (bundle) {
        bundle[cacheKey] = data;
        bundle[cacheCountKey] = vertexCount;
      }
    }
    return data;
  }

  function webGPUBindSceneMeshVertexBuffer(pass: any, slot: any, record: any, vertexOffset: any, vertexCount: any) {
    if (!record || !record.buffer) return false;
    var components = Math.max(1, Math.floor(sceneNumber(record.components, 1)));
    var offset = Math.max(0, Math.floor(sceneNumber(vertexOffset, 0)));
    var count = Math.max(0, Math.floor(sceneNumber(vertexCount, 0)));
    var byteOffset = offset * components * 4;
    var byteSize = Math.max(4, count * components * 4);
    pass.setVertexBuffer(slot, record.buffer, byteOffset, byteSize);
    return true;
  }

  function buildDrawList(bundle: any) {
    var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
    var opaque = [];
    var alpha = [];
    var additive = [], overlay = [];

    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!obj || obj.viewCulled) continue;
      if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0) continue;
      var mat = materials[obj.materialIndex] || null;
      var pass = scenePBRObjectRenderPass(obj, mat);
      if (pass === "alpha") alpha.push(obj);
      else if (pass === "additive") additive.push(obj);
      else if (pass === "overlay") overlay.push(obj);
      else opaque.push(obj);
    }

    alpha.sort(scenePBRDepthSort);
    additive.sort(scenePBRDepthSort);

    return { opaque: opaque, alpha: alpha, additive: additive, overlay: overlay };
  }

  function instancedMeshCount(mesh: any) {
    if (!mesh) return 0;
    return Math.max(0, Math.floor(sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0))));
  }
  function instancedMeshMaterial(mesh: any, materials: any) {
    var mat = materials[sceneNumber(mesh && mesh.materialIndex, 0)] || null;
    if (mat) return mat;
    return {
      color: mesh && mesh.color || "#8de1ff",
      roughness: sceneNumber(mesh && mesh.roughness, 0.5),
      metalness: sceneNumber(mesh && mesh.metalness, 0),
      emissive: sceneNumber(mesh && mesh.emissive, 0),
      opacity: clamp01(sceneNumber(mesh && mesh.opacity, 1)),
      unlit: mesh && mesh.materialKind === "flat",
      renderPass: mesh && mesh.renderPass,
    };
  }
  // webGPUInstancedCullRadius returns a bounding-sphere radius that encloses
  // the mesh's UNSCALED local geometry, padded by 5%. The cull kernel scales
  // it per instance, so this value must never under-estimate the primitive.
  // The pad covers the torus-knot envelope, which instancedLocalBounds
  // approximates.
  function webGPUInstancedCullRadius(mesh: any) {
    var b = instancedLocalBounds(mesh);
    if (!b) return 2;
    var hx = Math.max(Math.abs(b.minX), Math.abs(b.maxX));
    var hy = Math.max(Math.abs(b.minY), Math.abs(b.maxY));
    var hz = Math.max(Math.abs(b.minZ), Math.abs(b.maxZ));
    var radius = Math.sqrt(hx * hx + hy * hy + hz * hz) * 1.05;
    return radius > 0 ? radius : 2;
  }

  // webGPUBuiltinCullEligible decides whether a mesh with no authored cull
  // kernel may use the renderer's own kernel. Three conditions, each of them a
  // correctness or a payoff limit:
  //
  //   1. The page has not opted out.
  //   2. The mesh carries no per-instance colours. The culled draw path binds
  //      the compacted 80-byte record, whose last vec4 is pick data, not
  //      colour, so a coloured mesh would lose its colours.
  //   3. The instance count is high enough that one compute dispatch and one
  //      indirect draw beat a plain draw-all.
  function webGPUBuiltinCullEligible(mesh: any) {
    if (!mesh) return false;
    if (typeof window !== "undefined" && window.__gosx_scene3d_webgpu_builtin_cull === false) return false;
    var colors = mesh.colors;
    if (colors && typeof colors.length === "number" && colors.length > 0) return false;
    return instancedMeshCount(mesh) >= SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES;
  }

  function instancedLocalBounds(mesh: any) {
    if (mesh && mesh.vertices && mesh.vertices.positions && mesh.vertices.positions.length >= 3) {
      var v = mesh.vertices;
      if (v._instancedBounds && v._instancedBoundsPositions === v.positions) return v._instancedBounds;
      var pos = v.positions;
      var cnt = Math.min(Math.floor(pos.length / 3), Math.max(0, Math.floor(sceneNumber(v.count, Math.floor(pos.length / 3)))));
      if (cnt > 0) {
        var bMinX = sceneNumber(pos[0], 0), bMinY = sceneNumber(pos[1], 0), bMinZ = sceneNumber(pos[2], 0);
        var bMaxX = bMinX, bMaxY = bMinY, bMaxZ = bMinZ;
        for (var bi = 3; bi < cnt * 3; bi += 3) {
          var bx = sceneNumber(pos[bi], 0), by = sceneNumber(pos[bi + 1], 0), bz = sceneNumber(pos[bi + 2], 0);
          if (bx < bMinX) bMinX = bx; if (by < bMinY) bMinY = by; if (bz < bMinZ) bMinZ = bz;
          if (bx > bMaxX) bMaxX = bx; if (by > bMaxY) bMaxY = by; if (bz > bMaxZ) bMaxZ = bz;
        }
        var vb = { minX: bMinX, minY: bMinY, minZ: bMinZ, maxX: bMaxX, maxY: bMaxY, maxZ: bMaxZ };
        v._instancedBounds = vb;
        v._instancedBoundsPositions = pos;
        return vb;
      }
    }
    var kind = typeof normalizeInstancedGeometryKind === "function"
      ? normalizeInstancedGeometryKind(mesh && mesh.kind)
      : (typeof mesh.kind === "string" ? mesh.kind.toLowerCase() : "box");
    if (kind === "sphere") {
      var radius = Math.max(0.0001, sceneNumber(mesh.radius, 0.5));
      return { minX: -radius, minY: -radius, minZ: -radius, maxX: radius, maxY: radius, maxZ: radius };
    }
    if (kind === "cylinder" || kind === "cone") {
      var top = kind === "cone" ? 0 : Math.max(0, sceneNumber(mesh.radiusTop, sceneNumber(mesh.radius, 0.5)));
      var bottom = Math.max(0, sceneNumber(mesh.radiusBottom, sceneNumber(mesh.radius, 0.5)));
      var cylinderRadius = Math.max(top, bottom);
      var cylinderHeight = Math.max(0.0001, sceneNumber(mesh.height, 1));
      return { minX: -cylinderRadius, minY: -cylinderHeight * 0.5, minZ: -cylinderRadius, maxX: cylinderRadius, maxY: cylinderHeight * 0.5, maxZ: cylinderRadius };
    }
    if (kind === "torus") {
      var major = Math.max(0.0001, sceneNumber(mesh.radius, 0.7));
      var tube = Math.max(0.0001, sceneNumber(mesh.tube, 0.3));
      var torusRadius = major + tube;
      return { minX: -torusRadius, minY: -tube, minZ: -torusRadius, maxX: torusRadius, maxY: tube, maxZ: torusRadius };
    }
    if (kind === "torusknot") {
      // (p=2,q=3): major envelope ≈ radius*(2+1)*0.5 + tube = 1.5*radius + tube
      var knMajor = Math.max(0.0001, sceneNumber(mesh.radius, 0.17));
      var knTube = Math.max(0.0001, sceneNumber(mesh.tube, 0.045));
      var knEnvelope = knMajor * 1.5 + knTube;
      var knHeight = knMajor * 0.5 + knTube;
      return { minX: -knEnvelope, minY: -knHeight, minZ: -knEnvelope, maxX: knEnvelope, maxY: knHeight, maxZ: knEnvelope };
    }
    var w = Math.max(0.0001, sceneNumber(mesh.width, 1));
    var h = kind === "plane" ? 0 : Math.max(0.0001, sceneNumber(mesh.height, 1));
    var d = Math.max(0.0001, sceneNumber(mesh.depth, 1));
    return { minX: -w * 0.5, minY: -h * 0.5, minZ: -d * 0.5, maxX: w * 0.5, maxY: h * 0.5, maxZ: d * 0.5 };
  }

  function expandBoundsPoint(bounds: any, x: any, y: any, z: any) {
    if (!bounds) return { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z };
    if (x < bounds.minX) bounds.minX = x;
    if (y < bounds.minY) bounds.minY = y;
    if (z < bounds.minZ) bounds.minZ = z;
    if (x > bounds.maxX) bounds.maxX = x;
    if (y > bounds.maxY) bounds.maxY = y;
    if (z > bounds.maxZ) bounds.maxZ = z;
    return bounds;
  }

  function expandInstancedBounds(bounds: any, mesh: any, transformData: any, count: any) {
    var b = instancedLocalBounds(mesh);
    var minX = b.minX, maxX = b.maxX;
    var minY = b.minY, maxY = b.maxY;
    var minZ = b.minZ, maxZ = b.maxZ;
    for (var ii = 0; ii < count; ii++) {
      var base = ii * 16;
      var a00 = transformData[base + 0], a01 = transformData[base + 4], a02 = transformData[base + 8], tx = transformData[base + 12];
      var a10 = transformData[base + 1], a11 = transformData[base + 5], a12 = transformData[base + 9], ty = transformData[base + 13];
      var a20 = transformData[base + 2], a21 = transformData[base + 6], a22 = transformData[base + 10], tz = transformData[base + 14];
      bounds = expandBoundsPoint(bounds,
        a00 * (a00 >= 0 ? minX : maxX) + a01 * (a01 >= 0 ? minY : maxY) + a02 * (a02 >= 0 ? minZ : maxZ) + tx,
        a10 * (a10 >= 0 ? minX : maxX) + a11 * (a11 >= 0 ? minY : maxY) + a12 * (a12 >= 0 ? minZ : maxZ) + ty,
        a20 * (a20 >= 0 ? minX : maxX) + a21 * (a21 >= 0 ? minY : maxY) + a22 * (a22 >= 0 ? minZ : maxZ) + tz
      );
      bounds = expandBoundsPoint(bounds,
        a00 * (a00 >= 0 ? maxX : minX) + a01 * (a01 >= 0 ? maxY : minY) + a02 * (a02 >= 0 ? maxZ : minZ) + tx,
        a10 * (a10 >= 0 ? maxX : minX) + a11 * (a11 >= 0 ? maxY : minY) + a12 * (a12 >= 0 ? maxZ : minZ) + ty,
        a20 * (a20 >= 0 ? maxX : minX) + a21 * (a21 >= 0 ? maxY : minY) + a22 * (a22 >= 0 ? maxZ : minZ) + tz
      );
    }
    return bounds;
  }

  function toSceneFloat32Array(values: any) {
    if (values instanceof Float32Array) return values;
    if (!values || typeof values.length !== "number") return new Float32Array(0);
    return new Float32Array(values);
  }

  function webGPUUnsupportedLineStyles(bundle: any) {
    var dashes = bundle && bundle.worldLineDashes;
    if (dashes && typeof dashes.length === "number") {
      for (var di = 0; di < dashes.length; di++) {
        if (dashes[di]) return true;
      }
    }
    var lines = Array.isArray(bundle && bundle.lines) ? bundle.lines : [];
    for (var li = 0; li < lines.length; li++) {
      var line = lines[li];
      if (!line) continue;
      if (line.lineDash) return true;
      var material = line.material && typeof line.material === "object" ? line.material : null;
      var materialKind = String(line.materialKind || line.kind || material && material.kind || "").toLowerCase();
      if (material && material.lineDash) return true;
      if (materialKind === "line-dashed" || materialKind === "dashed") return true;
    }
    return false;
  }

  function webGPUWorldLineSegmentCount(bundle: any) {
    return Math.max(0, Math.floor(sceneNumber(bundle && bundle.worldVertexCount, 0) / 2));
  }

  function webGPUHasThickWorldLines(bundle: any) {
    var widths = bundle && bundle.worldLineWidths;
    if (widths && typeof widths.length === "number") {
      for (var i = 0; i < widths.length; i++) {
        if (sceneNumber(widths[i], 0) > 1) return true;
      }
    }
    var lines = Array.isArray(bundle && bundle.lines) ? bundle.lines : [];
    for (var li = 0; li < lines.length; li++) {
      if (sceneNumber(lines[li] && lines[li].lineWidth, 0) > 1) return true;
    }
    return false;
  }

  function webGPUCanUseThickWorldLines(bundle: any) {
    if (!webGPUHasThickWorldLines(bundle)) return true;
    if (typeof createSceneThickLineScratch !== "function" || typeof expandSceneThickLineIntoScratch !== "function") return false;
    var segmentCount = webGPUWorldLineSegmentCount(bundle);
    return segmentCount > 0 && segmentCount <= 16384;
  }

  function hasWorldLineData(bundle: any) {
    return Boolean(
      bundle &&
      !webGPUUnsupportedLineStyles(bundle) &&
      webGPUCanUseThickWorldLines(bundle) &&
      bundle.worldPositions &&
      bundle.worldColors &&
      Number(bundle.worldVertexCount || 0) > 0
    );
  }

  function hasScreenLineData(bundle: any) {
    return Boolean(
      bundle &&
      !hasWorldLineData(bundle) &&
      !webGPUUnsupportedLineStyles(bundle) &&
      bundle.positions &&
      bundle.colors &&
      Number(bundle.vertexCount || 0) > 0
    );
  }

  function hasSurfaceData(bundle: any) {
    var surfaces = Array.isArray(bundle && bundle.surfaces) ? bundle.surfaces : [];
    for (var i = 0; i < surfaces.length; i++) {
      var surface = surfaces[i];
      if (surface && !surface.viewCulled && sceneNumber(surface.vertexCount, 0) > 0) return true;
    }
    return false;
  }

  function fallbackMaterialData(owner: any, vertexCount: any) {
    var count = Math.max(0, Math.floor(sceneNumber(vertexCount, 0)));
    if (
      owner &&
      owner._gosxWGPUFallbackMaterialData &&
      owner._gosxWGPUFallbackMaterialCount === count
    ) {
      return owner._gosxWGPUFallbackMaterialData;
    }
    var data = new Float32Array(count * 3);
    for (var i = 0; i < count; i++) {
      data[i * 3] = 0;
      data[i * 3 + 1] = 0;
      data[i * 3 + 2] = 1;
    }
    if (owner) {
      owner._gosxWGPUFallbackMaterialData = data;
      owner._gosxWGPUFallbackMaterialCount = count;
    }
    return data;
  }

  function screenLinePositionData(bundle: any) {
    var source = bundle && bundle.positions;
    var count = Math.max(0, Math.floor(sceneNumber(bundle && bundle.vertexCount, 0)));
    if (
      bundle &&
      bundle._gosxWGPUScreenLineSource === source &&
      bundle._gosxWGPUScreenLineCount === count &&
      bundle._gosxWGPUScreenLinePositions
    ) {
      return bundle._gosxWGPUScreenLinePositions;
    }
    var src = toSceneFloat32Array(source);
    var data = new Float32Array(count * 3);
    for (var i = 0; i < count; i++) {
      data[i * 3] = src[i * 2] || 0;
      data[i * 3 + 1] = src[i * 2 + 1] || 0;
      data[i * 3 + 2] = 0;
    }
    if (bundle) {
      bundle._gosxWGPUScreenLineSource = source;
      bundle._gosxWGPUScreenLineCount = count;
      bundle._gosxWGPUScreenLinePositions = data;
    }
    return data;
  }

  function primitiveVertexCount(positions: any, colors: any, materials: any, requested: any) {
    var positionCount = Math.floor((positions && positions.length || 0) / 3);
    var colorCount = Math.floor((colors && colors.length || 0) / 4);
    var materialCount = Math.floor((materials && materials.length || 0) / 3);
    var maxCount = Math.max(0, Math.min(positionCount, colorCount, materialCount));
    var count = Math.max(0, Math.floor(sceneNumber(requested, maxCount)));
    return Math.min(count, maxCount);
  }

  function linePassDepthWrite(blendMode: any) {
    return blendMode !== "alpha" && blendMode !== "additive";
  }

  function thickLinePassIndexData(record: any, passName: any) {
    var scratch = record && record.scratch;
    if (!scratch) return null;
    if (passName === "additive") {
      return { slot: "_gosxWGPUThickLineAdditiveIndex", data: scratch.additiveIndices.subarray(0, scratch.additiveIndexCount), count: scratch.additiveIndexCount };
    }
    if (passName === "alpha") {
      return { slot: "_gosxWGPUThickLineAlphaIndex", data: scratch.alphaIndices.subarray(0, scratch.alphaIndexCount), count: scratch.alphaIndexCount };
    }
    return { slot: "_gosxWGPUThickLineOpaqueIndex", data: scratch.opaqueIndices.subarray(0, scratch.opaqueIndexCount), count: scratch.opaqueIndexCount };
  }

  function surfaceEntries(bundle: any, renderPass: any) {
    var surfaces = Array.isArray(bundle && bundle.surfaces) ? bundle.surfaces.slice() : [];
    var filtered = [];
    for (var i = 0; i < surfaces.length; i++) {
      var surface = surfaces[i];
      if (!surface || surface.viewCulled) continue;
      if (Math.max(0, Math.floor(sceneNumber(surface.vertexCount, 0))) <= 0) continue;
      if (String(surface.renderPass || "opaque") !== renderPass) continue;
      filtered.push(surface);
    }
    if (renderPass !== "opaque") {
      filtered.sort(function(left, right) {
        var leftDepth = sceneNumber(left && left.depthCenter, 0);
        var rightDepth = sceneNumber(right && right.depthCenter, 0);
        if (leftDepth !== rightDepth) return rightDepth - leftDepth;
        return String(left && left.id || "").localeCompare(String(right && right.id || ""));
      });
    }
    return filtered;
  }

  function webGPUEmptyPointDrawStats() {
    return {
      pointDrawEntries: 0,
      pointDrawInstances: 0,
      pointDrawCalls: 0,
      pointAuthoredDrawEntries: 0,
      pointAuthoredDrawInstances: 0,
      pointAuthoredDrawCalls: 0,
      pointSkippedEmpty: 0,
      pointSkippedNoPositions: 0,
    };
  }

  function webGPUPlannedPointStats(bundle: any, computeParticleRecords: any) {
    var pointsArray = Array.isArray(bundle && bundle.points) ? bundle.points : [];
    var pointInstances = 0;
    for (var i = 0; i < pointsArray.length; i++) {
      pointInstances += Math.max(0, Math.floor(sceneNumber(pointsArray[i] && pointsArray[i].count, 0)));
    }
    var computeRecords = Array.isArray(computeParticleRecords) ? computeParticleRecords : [];
    var computeInstances = 0;
    for (var c = 0; c < computeRecords.length; c++) {
      var system = computeRecords[c] && computeRecords[c].system;
      computeInstances += Math.max(0, Math.floor(sceneNumber(system && system.count, 0)));
    }
    return {
      pointEntries: pointsArray.length,
      pointInstances: pointInstances,
      computeParticleEntries: computeRecords.length,
      computeParticleInstances: computeInstances,
    };
  }

  function webGPUPlannedInstanceCount(list: any) {
    var total = 0;
    var source = Array.isArray(list) ? list : [];
    for (var i = 0; i < source.length; i++) {
      total += Math.max(0, Math.floor(sceneNumber(source[i] && source[i].count, 0)));
    }
    return total;
  }

  function isWebGPUErrorScopeLifecycleMessage(message: any) {
    var text = String(message || "").toLowerCase();
    return text.indexOf("instance dropped") >= 0 && text.indexOf("poperrorscope") >= 0;
  }

  // Adapt the Go board wire format to the Scene3D mesh draw path. Alias
  // typed worldMesh arrays once so later frames retain their GPU buffers.
  // Go omits zero fields, so restore material and object indices explicitly.
  // Leave board lines, labels and sprites untouched. They use a distinct
  // wire layout and pass through the board renderer.
  function adaptOrtho2DBoardBundle(bundle: any) {
    if (
      !bundle ||
      !bundle.camera ||
      bundle.camera.mode !== "ortho2d" ||
      !Array.isArray(bundle.objects) ||
      !bundle.objects.length ||
      bundle.meshObjects
    ) {
      return bundle;
    }
    for (var i = 0; i < bundle.objects.length; i++) {
      var obj = bundle.objects[i];
      if (obj && !Number.isFinite(obj.vertexOffset)) obj.vertexOffset = 0;
      if (obj && !Number.isFinite(obj.materialIndex)) obj.materialIndex = 0;
    }
    // Thumbnail level-of-detail: the board's per-page thumbnail sprites are a
    // MEDIUM-zoom tier — they read as a faithful preview only while zoomed out
    // (CANVAS_LOD_THUMB_ZOOM <= z < CANVAS_LOD_SURFACE_ZOOM); below that the
    // cards alone are the overview and at/above it the live surface owns the
    // page, so a full-card thumbnail just smears over the card fill + labels.
    // Mirror the 2D painter's gate (muddy canvas2d_painter.js) by dropping
    // sprite meshObjects outside the medium band. Geometry stays in the shared
    // buffers (just unreferenced); rects/lines/labels are unaffected.
    var BOARD_LOD_THUMB_ZOOM = 0.3;
    var BOARD_LOD_SURFACE_ZOOM = 0.8;
    var lodZoom = (typeof bundle.camera.z === "number" && bundle.camera.z > 0) ? bundle.camera.z : 1;
    var showThumbs = lodZoom >= BOARD_LOD_THUMB_ZOOM && lodZoom < BOARD_LOD_SURFACE_ZOOM;
    var lodMats = Array.isArray(bundle.materials) ? bundle.materials : [];
    var isThumbSprite = function (o: any) {
      var m = o && lodMats[o.materialIndex || 0];
      return !!(m && m.kind === "sprite");
    };
    // Only break the zero-copy alias when we actually drop sprites (outside the
    // medium band AND sprites are present); otherwise meshObjects aliases
    // objects by identity (rects/lines/labels and the no-sprite case unchanged).
    if (!showThumbs && bundle.objects.some(isThumbSprite)) {
      bundle.meshObjects = bundle.objects.filter(function (o: any) { return !isThumbSprite(o); });
    } else {
      bundle.meshObjects = bundle.objects;
    }
    bundle.worldMeshPositions = bundle.worldPositions;
    bundle.worldMeshNormals = bundle.worldNormals;
    bundle.worldMeshUVs = bundle.worldUVs;
    return bundle;
  }

  function parseBoardFontSizePx(font: any) {
    var m = String(font || "").match(/(\d+(?:\.\d+)?)px/);
    return m ? parseFloat(m[1]) : 12;
  }

  function boardCreateCanvas(w: any, h: any) {
    try {
      if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
      if (typeof document !== "undefined" && document.createElement) {
        var c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        return c;
      }
    } catch (e) {}
    return null;
  }

  // hasLabelData: a labels-ONLY board (no rects/lines/etc.) must still render,
  // so the render() early-return gate consults this predicate too.
  function hasLabelData(bundle: any) {
    return Boolean(bundle && Array.isArray(bundle.labels) && bundle.labels.length > 0);
  }

  // Compute-owned mesh resources keep the direct encoder. Selena uniforms
  // now have stable owners; the recorder uploads their current values and
  // checks resource identities before replaying.
  function webGPUObjectBlocksBundle(obj: any, materials: any) {
    if (!obj) return false;
    if (webGPUObjectIsSkinned(obj)) return true;
    if (webGPUObjectComputedMorphDrawRecord(obj)) return true;
    return obj._crowdBatch === true || Boolean(obj._crowdSkin);
  }

  // webGPURenderBundlesEnabled reports the page's opt-out. Bundling is on by
  // default; set window.__gosx_scene3d_webgpu_render_bundles to false to force
  // direct encoding, which is the first thing to try when an image looks stale.
  function webGPURenderBundlesEnabled() {
    if (typeof window === "undefined") return true;
    return window.__gosx_scene3d_webgpu_render_bundles !== false;
  }

  function destroyRendererGPUResource(resource: any) {
    if (!resource || typeof resource.destroy !== "function") return;
    try { resource.destroy(); } catch (_err) {}
  }

  // webGPUAdapterInfoSnapshot returns the GPUAdapterInfo the probe captured.
  // Vendor / architecture / device / description together are what let a
  // dump be attributed to a specific driver, and (with the browser engine)
  // to Dawn-plus-Tint versus wgpu-plus-naga. "backend=webgpu" alone cannot
  // distinguish two WGSL compilers with two different sets of bugs.
  function webGPUAdapterInfoSnapshot() {
    var base = typeof sceneWebGPUDiagnostics === "function" ? sceneWebGPUDiagnostics() : {};
    return (base && base.adapterInfo) ? base.adapterInfo : {};
  }

  function sceneSelenaWaterSystem(selenaState: any, ref: any) {
    var parsed = sceneSelenaParseResourceRef(ref);
    if (!parsed || parsed.kind !== "water") return null;
    var record = selenaState.waterSystems && typeof selenaState.waterSystems.get === "function" ? selenaState.waterSystems.get(parsed.id) : null;
    return record && record.system ? { system: record.system, slot: parsed.slot } : null;
  }

  function sceneSelenaLiveTextureView(selenaState: any, material: any, texture: any) {
    var ref = sceneSelenaResourceRef(material, texture), parsed = sceneSelenaParseResourceRef(ref), elio = parsed && parsed.kind === "elio" ? selenaState?.elioExports?.[parsed.id]?.[parsed.slot] : null;
    if (elio) return elio.view || null; var resolved = sceneSelenaWaterSystem(selenaState, ref); if (!resolved || !resolved.system) return null;
    switch (resolved.slot) {
    case "state":
    case "waterState":
    case "height":
    case "heightfield":
      return resolved.system.activeIndex === 0
        ? resolved.system.stateTextureViewA || null
        : resolved.system.stateTextureViewB || null;
    case "caustics":
    case "caustic":
      return resolved.system.causticsView || null;
    case "reflection":
    case "objectReflection":
      return resolved.system.objectReflectionView || null;
    case "clippedReflection":
    case "objectClippedReflection":
      return resolved.system.objectClippedReflectionView || null;
    case "refraction":
    case "objectRefraction":
      return resolved.system.objectRefractionView || null;
    case "shadow":
    case "objectShadow":
      return resolved.system.objectShadowView || null;
    default:
      return null;
    }
  }

  function sceneSelenaLiveBuffer(selenaState: any, material: any, bufferDescriptor: any) {
    var ref = sceneSelenaResourceRef(material, bufferDescriptor), parsed = sceneSelenaParseResourceRef(ref), elio = parsed && parsed.kind === "elio" ? selenaState?.elioExports?.[parsed.id]?.[parsed.slot] : null;
    if (elio) return elio.buffer || null; var resolved = sceneSelenaWaterSystem(selenaState, ref); if (!resolved || !resolved.system) return null;
    switch (resolved.slot) {
    case "state":
    case "waterState":
    case "height":
    case "heightfield":
      return resolved.system.activeIndex === 0 ? resolved.system.bufferA : resolved.system.bufferB;
    case "objectSpheres":
      return resolved.system.objectSphereBuffer || null;
    case "uniforms":
    case "params":
      return resolved.system.uniformBuffer || null;
    default:
      return null;
    }
  }

  function sceneSelenaBindGroupLayout(device: any, layout: any) {
    var visibility = typeof GPUShaderStage !== "undefined"
      ? (GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT)
      : 3;
    var entries: any[] = [{
      binding: sceneNumber(layout && layout.wgsl && layout.wgsl.binding, 0),
      visibility: visibility,
      buffer: { type: "uniform", minBindingSize: Math.max(16, Math.floor(sceneNumber(layout && layout.uniformBlock && layout.uniformBlock.size, 16))) },
    }];
    var textures = wgpuSceneSelenaTextureDescriptors(layout);
    for (var i = 0; i < textures.length; i++) {
      var wgsl = textures[i] && textures[i].wgsl || {};
      var texLayout = sceneSelenaWGPUTextureLayout(textures[i]);
      var textureVisibility = textures[i] && textures[i].vertexStage === true
        ? visibility
        : (typeof GPUShaderStage !== "undefined" ? GPUShaderStage.FRAGMENT : 2);
      entries.push({
        binding: sceneNumber(wgsl.textureBinding, 1 + i * 2),
        visibility: textureVisibility,
        texture: texLayout,
      });
      entries.push({
        binding: sceneNumber(wgsl.samplerBinding, 2 + i * 2),
        visibility: textureVisibility,
        sampler: { type: texLayout.sampleType === "unfilterable-float" ? "non-filtering" : "filtering" },
      });
    }
    var storageBuffers = sceneSelenaStorageBufferDescriptors(layout);
    for (var b = 0; b < storageBuffers.length; b++) {
      var bufferWGSL = storageBuffers[b] && storageBuffers[b].wgsl || {};
      entries.push({
        binding: sceneNumber(bufferWGSL.binding, 1 + textures.length * 2 + b),
        visibility: visibility,
        buffer: { type: "read-only-storage" },
      });
    }
    // Selena `state` statefield support (mesh+state kind, e.g. water pool's
    // `state height`): a StateGrid uniform followed by the resource kind the
    // compiler descriptor declares. Render materials currently emit
    // stateAt(uv) as textureLoad(_inState, ...), while feedback materials use
    // storage buffers. Treating both as storage made otherwise-valid Selena
    // WGSL fail WebGPU bind-group validation and silently erased refraction,
    // displaced surfaces, and caustics.
    var grid = layout && layout.grid;
    var states = sceneSelenaStateDescriptors(layout);
    var afterCoreBindingCount = 1 + textures.length * 2 + storageBuffers.length;
    if (grid && grid.wgsl) {
      entries.push({
        binding: sceneNumber(grid.wgsl.binding, afterCoreBindingCount),
        visibility: visibility,
        buffer: { type: "uniform", minBindingSize: 8 },
      });
    }
    for (var s = 0; s < states.length; s++) {
      var stateWGSL = states[s] && states[s].wgsl || {};
      var stateEntry: any = {
        binding: sceneNumber(stateWGSL.inBinding, afterCoreBindingCount + 1 + s),
        visibility: visibility,
      };
      if (String(stateWGSL.inKind || "storage").toLowerCase() === "texture") {
        stateEntry.texture = { sampleType: "unfilterable-float", viewDimension: "2d" };
      } else {
        stateEntry.buffer = { type: "read-only-storage" };
      }
      entries.push(stateEntry);
      var outBinding = sceneNumber(stateWGSL.outBinding, -1);
      if (outBinding >= 0) {
        entries.push({
          binding: outBinding,
          visibility: visibility,
          buffer: { type: "storage" },
        });
      }
    }
    return device.createBindGroupLayout({ label: "gosx-selena-material", entries: entries });
  }

  function getSelenaPipeline(pipeState: any, selenaState: any, device: any, material: any, blendMode: any, depthWrite: any, options?: any) {
    if (!sceneWebGPUIsSelenaMaterial(material)) return null;
    var pipelineTargetFormat = options && options.targetFormat ? options.targetFormat : pipeState.targetFormat;
    const selective = pipeState.selectiveBloom && !(options && options.targetFormat);
    var pipelineSampleCount = Math.max(1, Math.floor(sceneNumber(
      options && options.sampleCount != null ? options.sampleCount : pipeState.activeSampleCount,
      pipeState.activeSampleCount || 1
    )));
    var pipelineLabelSuffix = options && options.labelSuffix ? String(options.labelSuffix) + "-" : "";
    // cullMode defaults to "back" when the caller passes no options (or
    // options.cullMode is absent/falsy) -- unchanged from before options.cullMode
    // existed. Water pool geometry is authored with inward-facing wall
    // triangles so it can use the same back-face culling contract as
    // upstream. This is important visually: drawing both sides turns the
    // pool into an opaque exterior shell instead of an open vessel viewed
    // through its rim. drawPBRObjects (this file) is the other caller that
    // passes options: it requests cullMode:"none" for mesh objects with
    // obj.doubleSided === true, leaving every other object on the "back"
    // default -- see the winding-hazard note above that call.
    var pipelineCullMode = options && typeof options.cullMode === "string" && options.cullMode ? options.cullMode : "back";
    var pipelineFrontFace = selenaPipelineFrontFace(options);
    // depthStencil defaults to true (every existing caller relies on this
    // default and never passes the option, so behavior there is unchanged):
    // the pipeline gets a depth24plus depthStencil state, matching every
    // render pass this generic path has ever drawn into (the main scene
    // pass, the object-texture RTT reflection/refraction passes -- all of
    // which DO have a depth attachment). Pass {depthStencil:false} for a
    // render target with NO depth attachment at all (e.g. the water
    // caustics/object-mesh-shadow offscreen RTT passes): WebGPU requires a
    // render pipeline's depthStencil state to exactly match whether the
    // render pass it's used in has a depthStencilAttachment.
    var pipelineDepthStencil = options?.depthStencil !== false;
    // Per-material memo (perf): getSelenaPipeline is called once PER OBJECT
    // PER FRAME, and the content key below stringifies the whole shader (~1.2KB)
    // + JSON.stringify(layout) on every call. Board frames are fresh-parsed,
    // so a material object lives one frame but is shared by every object that
    // references it (N rects → one BoardFill material). Stamping the resolved
    // key+resource on the material collapses that to ONE key-build per MATERIAL
    // per frame (a handful) instead of per object (hundreds). The stamp is a
    // memo IN FRONT of selenaPipelineCache, not a replacement: the content-keyed
    // Map still backs it so materials across bundles that share a shader share
    // one pipeline. We revalidate the pass-variant inputs (blend/depth/format/
    // samples) cheaply so a material drawn in two passes still resolves
    // correctly; only when they differ do we fall through to the key build.
    var memo = material._gosxWGPUSelenaResource;
    if (
      memo && memo.device === device && memo.specular === selective &&
      memo.blendMode === blendMode &&
      memo.depthWrite === depthWrite &&
      memo.targetFormat === pipelineTargetFormat &&
      memo.sampleCount === pipelineSampleCount &&
      memo.cullMode === pipelineCullMode &&
      memo.frontFace === pipelineFrontFace &&
      memo.depthStencil === pipelineDepthStencil
    ) {
      return memo.failed ? null : memo.resource;
    }
    var layout = sceneSelenaMaterialLayout(material);
    var shader = selective ? material.specularFragmentWGSL : sceneSelenaWGSLSource(material);
    // Cache key = the pipeline's actual inputs (shader source + binding
    // layout + blend/depth/format/samples) — NOT the material identity.
    // Uniform VALUES live in per-object bind groups (createSelenaBindGroup),
    // so N materials sharing one shader (e.g. N board fills differing only
    // in customUniforms.baseColor) share ONE pipeline with N bind groups
    // instead of compiling N identical pipelines.
    var key = [
      "selena",
      shader,
      JSON.stringify(layout),
      blendMode,
      depthWrite === "always" || depthWrite === "bias" ? depthWrite : depthWrite ? "1" : "0",
      pipelineTargetFormat,
      pipelineSampleCount,
      pipelineCullMode,
      pipelineFrontFace,
      pipelineDepthStencil ? "ds1" : "ds0",
    ].join("|");
    function stamp(resource: any, failed: any) {
      material._gosxWGPUSelenaResource = {
        device: device,
        blendMode: blendMode,
        depthWrite: depthWrite,
        specular: selective, targetFormat: pipelineTargetFormat,
        sampleCount: pipelineSampleCount,
        cullMode: pipelineCullMode,
        frontFace: pipelineFrontFace,
        depthStencil: pipelineDepthStencil,
        resource: resource,
        failed: failed,
      };
    }
    var cached = selenaState.pipelineCache.get(key);
    if (cached) {
      // Memoize the resolved (key-derived) result on the material so the next
      // object referencing it this frame skips the key build entirely.
      stamp(cached.failed ? null : cached, !!cached.failed);
      return cached.failed ? null : cached;
    }
    try {
      var bindGroupLayout = sceneSelenaBindGroupLayout(device, layout);
      var pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
      var module = device.createShaderModule({ label: "selena-material", code: shader });
      renderTruth().captureShaderInfo(module, "selena-material");
      var attrs = sceneSelenaPipelineAttributes(layout);
      var buffers = attrs.map(function(attr) {
        return {
          arrayStride: attr.components * 4,
          stepMode: "vertex",
          attributes: [{ format: attr.format, offset: 0, shaderLocation: attr.shaderLocation }],
        };
      });
      var pipelineDescriptor: any = {
        label: "gosx-selena-" + pipelineLabelSuffix + (layout.material || "material") + "-" + blendMode,
        layout: pipelineLayout,
        vertex: { module: module, entryPoint: "vertexMain", buffers: buffers },
        fragment: sceneWebGPUColorFragment(module, sceneWebGPUColorTarget(pipelineTargetFormat, selective), wgpuBlendState(blendMode)),
        primitive: { topology: "triangle-list", cullMode: pipelineCullMode, frontFace: pipelineFrontFace },
        multisample: { count: pipelineSampleCount },
      };
      if (pipelineDepthStencil) {
        pipelineDescriptor.depthStencil = wgpuDepthStencil(depthWrite);
      }
      var pipeline = wgpuCreateValidatedPipeline(device, "render", pipelineDescriptor);
      cached = { pipeline: pipeline, bindGroupLayout: bindGroupLayout, layout: layout, attrs: attrs };
      selenaState.pipelineCache.set(key, cached);
      stamp(cached, false);
      return cached;
    } catch (err) {
      console.warn("[gosx] Selena WebGPU shader pipeline failed; falling back to PBR material.", err);
      selenaState.pipelineCache.set(key, { failed: true });
      // Memoize the failure too — a broken shader must not re-attempt (and
      // re-warn) once per object per frame.
      stamp(null, true);
      return null;
    }
  }

  function sceneWaterMainSelenaContext(selenaState: any, material: any) {
    var water = sceneSelenaWaterSystem(selenaState, sceneSelenaResourceRef(material, { name: "causticTexture" }));
    return water ? sceneWebGPUWaterAPI()?.sceneWaterObjectTextureSelenaContext(water.system, 0, "scene") : undefined;
  }

  function createSelenaBindGroup(meshState: any, selenaState: any, device: any, material: any, resource: any, cacheOwner: any, renderContext = sceneWaterMainSelenaContext(selenaState, material)) {
    var uniformData = sceneSelenaUniformData(material, cacheOwner, renderContext, selenaState.frame);
    if (!uniformData || !resource) return null;
    var owner = cacheOwner?.id
      ? selenaState.instancedCacheOwner(cacheOwner.id, undefined, "selena")
      : (cacheOwner?.resourceOwner || cacheOwner || material);
    var uniformSlot = sceneSelenaUniformBufferSlot(renderContext);
    var uniformBuffer = wgpuCachedTrackedBuffer(meshState, device,
      owner,
      uniformSlot,
      uniformData,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      true
    );
    var entries = [{
      binding: sceneNumber(resource.layout && resource.layout.wgsl && resource.layout.wgsl.binding, 0),
      resource: { buffer: uniformBuffer },
    }];
    var textures = wgpuSceneSelenaTextureDescriptors(resource.layout);
    var cacheViews: any[] = [];
    sceneWebGPUAppendSelenaTextures(selenaState.textureContext, material, textures, entries, cacheViews);
    var storageBuffers = sceneSelenaStorageBufferDescriptors(resource.layout);
    var cacheStorages = [];
    for (var b = 0; b < storageBuffers.length; b++) {
      var bufferDescriptor = storageBuffers[b] || {};
      var bufferWGSL = bufferDescriptor.wgsl || {};
      var buffer = sceneSelenaLiveBuffer(selenaState, material, bufferDescriptor);
      if (!buffer) return null;
      entries.push({
        binding: sceneNumber(bufferWGSL.binding, 1 + textures.length * 2 + b),
        resource: { buffer: buffer },
      });
      cacheStorages.push(buffer);
    }
    // Selena `state` statefield support (see sceneSelenaStateDescriptors /
    // sceneSelenaBindGroupLayout above): a StateGrid uniform sized from
    // renderContext.grid, then one live storage buffer per statefield
    // resolved via the SAME gosx:water:<id>:<slot> resource-ref mechanism
    // textures/storage buffers already use (sceneSelenaLiveBuffer keys off
    // the statefield's descriptor `name`, e.g. water pool's `state height`
    // resolves via customUniforms.height). Both are appended into the SAME
    // cacheStorages identity list used for bind-group memoization below, so
    // a ping-pong state buffer swap (or a resolution change recreating the
    // grid buffer) correctly invalidates the cached bind group.
    var grid = resource.layout && resource.layout.grid;
    var states = sceneSelenaStateDescriptors(resource.layout);
    var afterCoreBindingCount = 1 + textures.length * 2 + storageBuffers.length;
    if (grid && grid.wgsl) {
      var gridData = sceneSelenaGridUniformData(material, renderContext);
      if (!gridData) return null;
      var gridBuffer = wgpuCachedTrackedBuffer(meshState, device,
        owner,
        uniformSlot + "_grid",
        gridData,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        true
      );
      entries.push({
        binding: sceneNumber(grid.wgsl.binding, afterCoreBindingCount),
        resource: { buffer: gridBuffer },
      });
      cacheStorages.push(gridBuffer);
    }
    for (var st = 0; st < states.length; st++) {
      var stateDescriptor = states[st] || {};
      var stateWGSL = stateDescriptor.wgsl || {};
      var stateBinding = sceneNumber(stateWGSL.inBinding, afterCoreBindingCount + 1 + st);
      if (String(stateWGSL.inKind || "storage").toLowerCase() === "texture") {
        var stateView = sceneSelenaLiveTextureView(selenaState, material, stateDescriptor);
        if (!stateView) return null;
        entries.push({ binding: stateBinding, resource: stateView });
        cacheViews.push(stateView);
      } else {
        var stateBuffer = sceneSelenaLiveBuffer(selenaState, material, stateDescriptor);
        if (!stateBuffer) return null;
        entries.push({ binding: stateBinding, resource: { buffer: stateBuffer } });
        cacheStorages.push(stateBuffer);
      }
    }
    // Uniform contents change while resource identities stay stable.
    // Keep at most four variants for ping-pong storage or resized resources;
    // device changes reject groups from the previous renderer.
    var bgPoolSlot = "_gosxWGPUSBGC" + uniformSlot;
    var pool = owner[bgPoolSlot];
    if (!Array.isArray(pool)) { pool = []; owner[bgPoolSlot] = pool; }
    for (var pi = 0; pi < pool.length; pi++) {
      var pc = pool[pi];
      if (!pc || pc.device !== device || pc.layout !== resource.bindGroupLayout || pc.uniformBuffer !== uniformBuffer) continue;
      if (pc.views.length !== cacheViews.length || pc.storages.length !== cacheStorages.length) continue;
      var match = true;
      for (var vi = 0; vi < cacheViews.length && match; vi++) {
        if (pc.views[vi] !== cacheViews[vi]) match = false;
      }
      for (var si = 0; si < cacheStorages.length && match; si++) {
        if (pc.storages[si] !== cacheStorages[si]) match = false;
      }
      if (match) return pc.bg;
    }
    var newBG = device.createBindGroup({ layout: resource.bindGroupLayout, entries: entries });
    if (pool.length >= 4) pool.shift();
    pool.push({ device: device, layout: resource.bindGroupLayout, uniformBuffer: uniformBuffer, views: cacheViews, storages: cacheStorages, bg: newBG });
    return newBG;
  }

  // Selena feedback kernels bind grid dimensions and state in group 0.
  // Match the emitted binding numbers. Kernels without context or parameters
  // omit UserUniforms entirely. Reuse groups while buffer identities match.


  // sceneSelenaComputeBindGroupLayout builds the @group(0) bind-group layout
  // for a feedback material's descriptor: grid uniform, in/out storage
  // buffers, and (when present) the UserUniforms uniform. Mirrors
  // sceneSelenaBindGroupLayout's structure but for the feedback binding
  // contract (no textures/vertex attributes/mesh-state exist on a feedback
  // material -- only grid+state+one optional uniform block).
  function sceneSelenaComputeBindGroupLayout(device: any, layout: any) {
    var computeVisibility = typeof GPUShaderStage !== "undefined" ? GPUShaderStage.COMPUTE : 4;
    var entries = [];
    var grid = layout && layout.grid;
    if (grid && grid.wgsl) {
      entries.push({
        binding: sceneNumber(grid.wgsl.binding, 0),
        visibility: computeVisibility,
        buffer: { type: "uniform", minBindingSize: 8 },
      });
    }
    var state = sceneSelenaStateDescriptors(layout)[0];
    if (state) {
      var stateWGSL = state.wgsl || {};
      entries.push({
        binding: sceneNumber(stateWGSL.inBinding, 1),
        visibility: computeVisibility,
        buffer: { type: "read-only-storage" },
      });
      var outBinding = sceneNumber(stateWGSL.outBinding, -1);
      if (outBinding >= 0) {
        entries.push({
          binding: outBinding,
          visibility: computeVisibility,
          buffer: { type: "storage" },
        });
      }
    }
    if (layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields) && layout.uniformBlock.fields.length > 0) {
      entries.push({
        binding: sceneNumber(layout.wgsl && layout.wgsl.binding, 3),
        visibility: computeVisibility,
        buffer: { type: "uniform", minBindingSize: Math.max(16, Math.floor(sceneNumber(layout.uniformBlock.size, 16))) },
      });
    }
    return device.createBindGroupLayout({ label: "gosx-selena-compute-material", entries: entries });
  }

  // getSelenaComputePipeline mirrors getSelenaPipeline (mesh/mesh+state
  // render kind) for a `kind feedback` Selena material: one @compute entry
  // point (layout.entryPoints.compute, always "computeMain" per
  // emitFeedback), no blend/depth/format/sampleCount variance to key on (a
  // compute pipeline has none of those), so the per-material memo is simpler
  // than the render path's.
  function getSelenaComputePipeline(selenaState: any, device: any, material: any) {
    if (!sceneWebGPUIsSelenaMaterial(material)) return null;
    var memo = material._gosxWGPUSelenaComputeResource;
    if (memo && memo.device === device) return memo.failed ? null : memo.resource;
    var layout = sceneSelenaMaterialLayout(material);
    var shader = sceneSelenaWGSLSource(material);
    var key = ["selena-compute", shader, JSON.stringify(layout)].join("|");
    var cached = selenaState.computePipelineCache.get(key);
    if (cached) {
      material._gosxWGPUSelenaComputeResource = { device: device, resource: cached.failed ? null : cached, failed: !!cached.failed };
      return cached.failed ? null : cached;
    }
    try {
      var bindGroupLayout = sceneSelenaComputeBindGroupLayout(device, layout);
      var pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
      var module = device.createShaderModule({ label: "selena-compute-material", code: shader });
      renderTruth().captureShaderInfo(module, "selena-compute-material");
      var entryPoint = (layout.entryPoints && layout.entryPoints.compute) || "computeMain";
      var pipeline = wgpuCreateValidatedPipeline(device, "compute", {
        label: "gosx-selena-compute-" + (layout.material || "material"),
        layout: pipelineLayout,
        compute: { module: module, entryPoint: entryPoint },
      });
      cached = { pipeline: pipeline, bindGroupLayout: bindGroupLayout, layout: layout };
      selenaState.computePipelineCache.set(key, cached);
      material._gosxWGPUSelenaComputeResource = { device: device, resource: cached, failed: false };
      return cached;
    } catch (err) {
      console.warn("[gosx] Selena WebGPU compute pipeline failed; falling back to hardcoded kernel.", err);
      selenaState.computePipelineCache.set(key, { failed: true });
      material._gosxWGPUSelenaComputeResource = { device: device, resource: null, failed: true };
      return null;
    }
  }

  // createSelenaComputeBindGroup builds the @group(0) bind group for one
  // feedback-kind dispatch: the grid uniform (from system.resolution/
  // cellCount), the ping-pong in/out storage buffers (inBuf/outBuf, the
  // WaterSystem's bufferA/bufferB in whichever order this step reads/writes),
  // and (when the descriptor declares any) the UserUniforms uniform packed
  // via the SAME sceneSelenaUniformData the render path uses -- so the G1
  // array-uniform packing fix (context{spheres}/context{drops}) applies here
  // for free. renderContext.uniforms carries the per-kernel per-frame value
  // map (see sceneWaterSeedSelenaRenderContext etc. below); `system` is both
  // the live-buffer cache owner (mirrors createSelenaBindGroup's cacheOwner)
  // and the source of the grid dimensions.
  function createSelenaComputeBindGroup(meshState: any, selenaState: any, device: any, system: any, resource: any, inBuf: any, outBuf: any, renderContext: any) {
    if (!system || !resource || !inBuf || !outBuf) return null;
    var layout = resource.layout;
    if (!layout) return null;
    var state = sceneSelenaStateDescriptors(layout)[0];
    if (!state) return null;
    var stateWGSL = state.wgsl || {};
    var grid = layout.grid;
    var uniformSlot = sceneSelenaUniformBufferSlot(renderContext);
    var entries = [];
    var cacheBuffers = [inBuf, outBuf];
    if (grid && grid.wgsl) {
      var gridData = sceneSelenaComputeGridUniformData(system);
      var gridBuffer = wgpuCachedTrackedBuffer(meshState, device,
        system,
        uniformSlot + "_grid",
        gridData,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        true
      );
      entries.push({ binding: sceneNumber(grid.wgsl.binding, 0), resource: { buffer: gridBuffer } });
      cacheBuffers.push(gridBuffer);
    }
    entries.push({ binding: sceneNumber(stateWGSL.inBinding, 1), resource: { buffer: inBuf } });
    entries.push({ binding: sceneNumber(stateWGSL.outBinding, 2), resource: { buffer: outBuf } });
    var hasUniforms = layout.uniformBlock && Array.isArray(layout.uniformBlock.fields) && layout.uniformBlock.fields.length > 0;
    if (hasUniforms) {
      var uniformData = sceneSelenaUniformData({ shaderLayout: layout }, system, renderContext, selenaState.frame);
      if (!uniformData) return null;
      var uniformBuffer = wgpuCachedTrackedBuffer(meshState, device,
        system,
        uniformSlot,
        uniformData,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        true
      );
      entries.push({ binding: sceneNumber(layout.wgsl && layout.wgsl.binding, 3), resource: { buffer: uniformBuffer } });
      cacheBuffers.push(uniformBuffer);
    }
    // Memoize the bind group exactly like createSelenaBindGroup: a pool
    // keyed by buffer identity (inBuf/outBuf/gridBuffer/uniformBuffer), so
    // the ping-pong swap converges on (at most) 2 stable bind groups per
    // kernel per system instead of allocating one every dispatch.
    var bgPoolSlot = "_gosxWGPUSCBGC" + uniformSlot;
    var pool = system[bgPoolSlot];
    if (!Array.isArray(pool)) { pool = []; system[bgPoolSlot] = pool; }
    for (var pi = 0; pi < pool.length; pi++) {
      var pc = pool[pi];
      if (!pc || pc.device !== device || pc.buffers.length !== cacheBuffers.length) continue;
      var match = true;
      for (var bi = 0; bi < cacheBuffers.length && match; bi++) {
        if (pc.buffers[bi] !== cacheBuffers[bi]) match = false;
      }
      if (match) return pc.bg;
    }
    var newComputeBG = device.createBindGroup({ layout: resource.bindGroupLayout, entries: entries });
    if (pool.length >= 4) pool.shift();
    pool.push({ device: device, buffers: cacheBuffers.slice(), bg: newComputeBG });
    return newComputeBG;
  }

  // Selena post shaders draw a fullscreen triangle from vertex_index into
  // an offscreen target. Use the five fixed post bindings, independent of
  // the main swapchain. Surface and caustics arrays use the mesh path.

  // getSelenaWaterPostBGL/getSelenaWaterPostDepthSampler are LOCAL
  // equivalents of wgpuCreatePostProcessor's private getSelenaPostBGL/
  // getDepthSampler (defined inside that SEPARATE factory function's own
  // closure, at module scope above -- NOT reachable from here: postProcessor
  // itself is only lazily constructed inside render() when postFX effects
  // are present, long after the water passes below need a post-kind bind
  // group layout). The fixed 5-entry contract is identical (see the
  // wgpuCreatePostProcessor comment above); duplicated here rather than
  // threading a lazily-created object through water's earlier render phase.
  function getSelenaWaterPostBGL(selenaState: any, device: any) {
    return selenaState.waterPostBGL || (selenaState.waterPostBGL = wgpuBGL(device, "gosx-selena-water-post", [[_fT, 3], [_s, 3], [{ texture: { sampleType: "depth" } }], [_s], [_uB, 3]]));
  }

  function getSelenaWaterPostDepthSampler(selenaState: any, device: any) {
    if (!selenaState.waterPostDepthSampler) {
      selenaState.waterPostDepthSampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
    }
    return selenaState.waterPostDepthSampler;
  }

  function getSelenaPostPipeline(pipeState: any, selenaState: any, device: any, material: any, options?: any) {
    if (!sceneWebGPUIsSelenaMaterial(material)) return null;
    var layout = sceneSelenaMaterialLayout(material);
    if (!layout || layout.kind !== "post") return null;
    var pipelineTargetFormat = options && options.targetFormat ? options.targetFormat : pipeState.targetFormat;
    var pipelineLabelSuffix = options && options.labelSuffix ? String(options.labelSuffix) + "-" : "";
    var memo = material._gosxWGPUSelenaPostResource;
    if (memo && memo.device === device && memo.targetFormat === pipelineTargetFormat) {
      return memo.failed ? null : memo.resource;
    }
    var shader = sceneSelenaWGSLSource(material);
    var key = ["selena-post", shader, JSON.stringify(layout), pipelineTargetFormat].join("|");
    var cached = selenaState.postPipelineCache.get(key);
    if (cached) {
      material._gosxWGPUSelenaPostResource = {
        device: device,
        targetFormat: pipelineTargetFormat,
        resource: cached.failed ? null : cached,
        failed: !!cached.failed,
      };
      return cached.failed ? null : cached;
    }
    try {
      var bgl = getSelenaWaterPostBGL(selenaState, device);
      var pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
      var module = device.createShaderModule({ label: "selena-post-material", code: shader });
      renderTruth().captureShaderInfo(module, "selena-post-material");
      var pipeline = wgpuCreateValidatedPipeline(device, "render", {
        label: "gosx-selena-post-" + pipelineLabelSuffix + (layout.material || "material"),
        layout: pipelineLayout,
        vertex: { module: module, entryPoint: "vertexMain", buffers: [] },
        fragment: { module: module, entryPoint: "fragmentMain", targets: [{ format: pipelineTargetFormat }] },
        primitive: { topology: "triangle-list" },
      });
      cached = { pipeline: pipeline, bindGroupLayout: bgl, layout: layout };
      selenaState.postPipelineCache.set(key, cached);
      material._gosxWGPUSelenaPostResource = { device: device, targetFormat: pipelineTargetFormat, resource: cached, failed: false };
      return cached;
    } catch (err) {
      console.warn("[gosx] Selena WebGPU post pipeline failed; falling back.", err);
      selenaState.postPipelineCache.set(key, { failed: true });
      material._gosxWGPUSelenaPostResource = { device: device, targetFormat: pipelineTargetFormat, resource: null, failed: true };
      return null;
    }
  }

  // createSelenaPostBindGroup mirrors createSelenaBindGroup's uniform
  // packing + bind-group memoization for the fixed post-kind @group(0)
  // contract. renderContext.sceneColorView/sceneDepthView let a FUTURE
  // post-kind water pass sample the real rendered scene; today's
  // object-shadow/compound-shadow materials don't reference
  // _sceneColorTex/_sceneDepthTex in their WGSL body at all (every @group/
  // @binding var Selena's "post" kind emits is module-scope, but neither
  // material's vertexMain/fragmentMain calls into them -- confirmed by
  // TestWaterSelenaWGSLValidatesWithNaga's naga validation of the emitted
  // WGSL), so the placeholder views are never actually sampled -- they exist
  // purely to satisfy the fixed bind group layout's entry count/kind.
  function createSelenaPostBindGroup(meshState: any, selenaState: any, device: any, dummyShadowView: any, material: any, resource: any, cacheOwner: any, renderContext: any) {
    var uniformData = sceneSelenaUniformData(material, cacheOwner, renderContext, selenaState.frame);
    if (!uniformData || !resource) return null;
    var owner = (cacheOwner && typeof cacheOwner === "object") ? cacheOwner : material;
    var uniformSlot = sceneSelenaUniformBufferSlot(renderContext) + "_post";
    var uniformBuffer = wgpuCachedTrackedBuffer(meshState, device,
      owner,
      uniformSlot,
      uniformData,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      true
    );
    var sceneColorView = (renderContext && renderContext.sceneColorView) || selenaState.gpuRes.placeholderView;
    var sceneDepthView = (renderContext && renderContext.sceneDepthView) || dummyShadowView;
    var bgPoolSlot = "_gosxWGPUSPBGC" + uniformSlot;
    var pool = owner[bgPoolSlot];
    if (!Array.isArray(pool)) { pool = []; owner[bgPoolSlot] = pool; }
    for (var pi = 0; pi < pool.length; pi++) {
      var pc = pool[pi];
      if (!pc || pc.device !== device || pc.uniformBuffer !== uniformBuffer) continue;
      if (pc.sceneColorView !== sceneColorView || pc.sceneDepthView !== sceneDepthView) continue;
      return pc.bg;
    }
    var newBG = device.createBindGroup({
      label: "gosx-selena-post-bg",
      layout: resource.bindGroupLayout,
      entries: [
        { binding: 0, resource: sceneColorView },
        { binding: 1, resource: selenaState.gpuRes.linearSampler },
        { binding: 2, resource: sceneDepthView },
        { binding: 3, resource: getSelenaWaterPostDepthSampler(selenaState, device) },
        { binding: 4, resource: { buffer: uniformBuffer } },
      ],
    });
    if (pool.length >= 4) pool.shift();
    pool.push({ device: device, uniformBuffer: uniformBuffer, sceneColorView: sceneColorView, sceneDepthView: sceneDepthView, bg: newBG });
    return newBG;
  }

  // Replay resource references and copied dynamic offsets from the draw recorder.
  function wgpuEmitDrawStream(pass: any, stream: any[], end: number) {
    for (let i = 0; i < end;) {
      switch (stream[i++]) {
        case SCENE_WEBGPU_BUNDLE_OP_PIPELINE: pass.setPipeline(stream[i++]); break;
        case SCENE_WEBGPU_BUNDLE_OP_BIND_GROUP: {
          const slot = stream[i++], group = stream[i++], n = stream[i++];
          if (n < 1) pass.setBindGroup(slot, group);
          else { pass.setBindGroup(slot, group, stream.slice(i, i + n)); i += n; }
          break;
        }
        case SCENE_WEBGPU_BUNDLE_OP_VERTEX_BUFFER: {
          const slot = stream[i++], b = stream[i++], offset = stream[i++], size = stream[i++];
          pass.setVertexBuffer(slot, b, offset, size < 0 ? undefined : size);
          break;
        }
        case SCENE_WEBGPU_BUNDLE_OP_INDEX_BUFFER: {
          const b = stream[i++], fmt = stream[i++] === 16 ? "uint16" : "uint32", offset = stream[i++], size = stream[i++];
          pass.setIndexBuffer(b, fmt, offset, size < 0 ? undefined : size);
          break;
        }
        case SCENE_WEBGPU_BUNDLE_OP_DRAW: pass.draw(stream[i++], stream[i++], stream[i++], stream[i++]); break;
        case SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED: pass.drawIndexed(stream[i++], stream[i++], stream[i++], stream[i++], stream[i++]); break;
        case SCENE_WEBGPU_BUNDLE_OP_DRAW_INDIRECT: pass.drawIndirect(stream[i++], stream[i++]); break;
        case SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED_INDIRECT: pass.drawIndexedIndirect(stream[i++], stream[i++]); break;
        default: throw new Error("unknown WebGPU draw command");
      }
    }
  }

  // Refresh live uniforms and geometry first. Each run rebinds its own state
  // because executeBundles resets the parent encoder's bindings.
  function wgpuDrawOpaqueRun(s: any, pass: any, slot: string, count: number, format: string, draw: any) {
    if (count < 16 || !format || s.pipelineGuard?.pending ||
        typeof pass.executeBundles !== "function" || typeof s.device.createRenderBundleEncoder !== "function") {
      draw(pass);
      return;
    }
    const runs = s.opaqueRuns ??= Object.create(null);
    const run = runs[slot] ??= { recorder: createSceneWebGPUDrawRecorder(true), saved: null, format: "", bundle: null };
    const recorder = run.recorder;
    recorder.reset();
    draw(recorder);
    const stream = recorder.tokens(), length = recorder.length();
    stream.length = length;
    if (run.format !== format || !sceneWebGPUBundleTokensMatch(stream, length, run.saved) || !recorder.drawCount()) {
      run.format = format;
      run.saved = stream.slice();
      run.bundle = null;
      wgpuEmitDrawStream(pass, stream, length);
      return;
    }
    if (!run.bundle) {
      const encoder = s.device.createRenderBundleEncoder({
        label: slot, colorFormats: format === "depth24plus" ? [] : [format], depthStencilFormat: "depth24plus", sampleCount: 1,
      });
      wgpuEmitDrawStream(encoder, stream, length);
      run.bundle = encoder.finish({ label: slot });
    }
    pass.executeBundles([run.bundle]);
  }

  // Static replay requires opaque retained PBR draws and unchanged resources.
  function wgpuStaticBundleGuard(s: any, prepared: any, ctx: any) {
    const rows = prepared?.staticMeshes;
    if (!rows) return null;
    const u = s.uniformState, m = u.materialFrame, p = s.pipeState;
    if (rows !== m.staticMeshes || rows.count !== ctx.drawList.opaque.length ||
        ctx.bundle.instancedMeshes?.length || p._nrP || p.wboitActive || s.drawState.deformableSkipIds?.size ||
        ctx.materials.some((mat: any) => !mat || mat.detail || mat.shaderBackend || mat.neuralBRDF)) return null;
    const keys = [prepared, rows, ctx.drawList, ctx.frameBindGroup, u._lfg, m.buffer, m.textureRevision,
      m.signatureRevision, p.pipelineCache, p.pbrShadowsActive, p._lp, p._lpL, s.preparedPipelineKey,
      s.meshState.retainedMeshBufferStats.retirements];
    for (const key of Object.keys(p.pipelineCache)) keys.push(key, p.pipelineCache[key]);
    return { epoch: m.epoch, count: rows.count, keys };
  }

  function sceneWebGPUBundleTokensMatch(tokens: any, length: any, saved: any) {
    if (!saved || saved.length !== length) return false;
    for (var i = 0; i < length; i++) {
      if (tokens[i] !== saved[i]) return false;
    }
    return true;
  }

  // Share signed material groups across passes. Wind and subsurface pack mesh-specific data.
  function wgpuInstancedGroups(drawState: any, device: any, materials: any) {
    const groupFor = (material: any, shadows: boolean, owner: any, lean: boolean) =>
      createMaterialBindGroup(drawState.uniformState, drawState.gpuRes, drawState.meshState, device, material, shadows, owner,
        lean ? drawState.gpuRes._lmb : (material?.detail && drawState.gpuRes.detailPackedLayout || drawState.gpuRes.materialBindGroupLayout));
    const fullGroup = (m: any, r: boolean, o: any) => groupFor(m, r, o, false);
    const leanGroup = (m: any, r: boolean, o: any) => groupFor(m, r, o, true);
    return (mesh: any, mat: any, lean: boolean) => {
      const index = mesh.materialIndex;
      const shared = Number.isInteger(index) && index >= 0 && materials[index] === mat &&
        !mesh.wind && !mat.wind && !mat.subsurface;
      return shared
        ? webGPUFrameMaterialGroup(drawState.uniformState.materialFrame, index, mat, !!mesh.receiveShadow, lean, lean ? leanGroup : fullGroup)
        : groupFor(mesh.wind ? Object.assign({}, mat, { wind: mesh.wind }) : mat, !!mesh.receiveShadow,
            webGPUInstancedCacheOwner(drawState, device, mesh.id) || mesh, lean);
    };
  }

  function webGPUSkinIndirectDisposeArgs(meshState: any, slot: any) {
    const args = slot?.args;
    if (args && meshState.pointsEntryGPUBuffers?.has(args)) {
      meshState.pointsEntryGPUBuffers.delete(args);
      try { args.destroy(); } catch (_) {}
    }
    if (!slot) return;
    slot.args = slot.bindGroup = slot.output = slot.frameBuffer = null;
    slot.positionSize = slot.bindArgs = slot.device = null;
  }

  function webGPUSkinIndirectRetire(meshState: any, slotsByRecord: Map<any, any>, free: number[], slots: any[], index: number) {
    const slot = slots[index];
    if (!slot?.record) return;
    webGPUSkinIndirectDisposeArgs(meshState, slot);
    if (slotsByRecord.get(slot.record) === slot) slotsByRecord.delete(slot.record);
    slot.record = null;
    slot.frame = 0;
    free.push(index);
  }

  function webGPUSkinIndirectEligible(meshState: any, device: any, obj: any) {
    if (!obj || obj.viewCulled || !webGPUObjectIsSkinned(obj)) return null;
    const record = webGPUObjectSkinOutputRecord(meshState, obj);
    if (!record || record.device !== device || record.count !== obj.vertexCount || !(record.count > 0) ||
        !meshState.pointsEntryGPUBuffers?.has(record.outputBuffer)) return null;
    return record;
  }

  function webGPUSkinIndirectSlot(meshState: any, device: any, record: any, indexed: boolean, count: number,
      slots: any[], slotsByRecord: Map<any, any>, free: number[]) {
    let slot = slotsByRecord.get(record);
    if (!slot) {
      const index = free.length ? free.pop()! : slots.length;
      if (index >= 256) return null;
      slot = slots[index] ?? (slots[index] = {});
      slot.record = record;
      slotsByRecord.set(record, slot);
    }
    const tracked = meshState.pointsEntryGPUBuffers;
    const healthy = slot.args && tracked?.has(slot.args) && slot.device === device &&
      wgpuTrackedBufferSize(slot.args) === (indexed ? 20 : 16) && slot.indexed === indexed && slot.count === count;
    if (!healthy) {
      webGPUSkinIndirectDisposeArgs(meshState, slot);
      slot.args = wgpuCreateTrackedBuffer(meshState, device,
        GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        new Uint32Array(indexed ? [count, 1, 0, 0, 0] : [count, 1, 0, 0]));
      slot.device = device;
      slot.indexed = indexed;
      slot.count = count;
    }
    return slot.args && tracked?.has(slot.args) ? slot : null;
  }

  function webGPUSkinIndirectPipeline(meshState: any, device: any) {
    if (meshState.skinIndirectPipelineDevice !== device) {
      meshState.skinIndirectPipeline = null;
      meshState.skinIndirectPipelineDevice = device;
    }
    const pipeline = meshState.skinIndirectPipeline ??= wgpuCreateValidatedPipeline(device, "compute", {
      label: "gosx-skin-frustum", layout: "auto",
      compute: { module: device.createShaderModule({ code: SCENE_SKIN_FRUSTUM_WGSL }), entryPoint: "skinFrustum" },
    });
    return wgpuRequirePipeline(pipeline);
  }

  function webGPUSkinIndirectBindEncode(meshState: any, pass: any, device: any,
      pipeline: any, obj: any, record: any, slot: any, frameBuffer: any) {
    if (!slot.args || !meshState.pointsEntryGPUBuffers?.has(slot.args)) return;
    const positionSize = record.count * 12;
    if (!slot.bindGroup || slot.frameBuffer !== frameBuffer || slot.output !== record.outputBuffer ||
        slot.positionSize !== positionSize || slot.bindArgs !== slot.args) {
      slot.bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: frameBuffer } },
          { binding: 1, resource: { buffer: record.outputBuffer, size: positionSize } },
          { binding: 2, resource: { buffer: slot.args } },
        ],
      });
      slot.frameBuffer = frameBuffer;
      slot.output = record.outputBuffer;
      slot.positionSize = positionSize;
      slot.bindArgs = slot.args;
    }
    meshState.skinIndirectCurrent.set(obj, slot);
    pass.setBindGroup(0, slot.bindGroup);
    pass.dispatchWorkgroups(1);
  }

  function webGPUSkinIndirectCleanup(meshState: any, slotsByRecord: Map<any, any>, free: number[], slots: any[], frame: number) {
    for (let i = 0; i < slots.length; i++) {
      if (slots[i]?.record && slots[i].frame !== frame) webGPUSkinIndirectRetire(meshState, slotsByRecord, free, slots, i);
    }
  }

  function prepareSkinnedIndirect(s: any, bundle: any, encoder: any) {
    const meshState = s.meshState;
    const enabled = bundle?.gpuDriven?.skinnedFrustum === true &&
      typeof GPUBufferUsage !== "undefined" && !!GPUBufferUsage.INDIRECT;
    if (!enabled && !meshState.skinIndirectSlots) return;
    const current = meshState.skinIndirectCurrent ??= new Map();
    const slots = meshState.skinIndirectSlots ??= [];
    const slotsByRecord = meshState.skinIndirectSlotsByRecord ??= new Map();
    const free = meshState.skinIndirectFreeSlots ??= [];
    current.clear();
    const frame = meshState.skinIndirectFrame = (meshState.skinIndirectFrame ?? 0) + 1;
    const device = s.device;
    let pass: any = null;
    let pipeline: any = null;
    if (enabled) {
      const objects = Array.isArray(bundle?.meshObjects) ? bundle.meshObjects : [];
      for (let i = 0; i < objects.length; i++) {
        const obj = objects[i];
        const record = webGPUSkinIndirectEligible(meshState, device, obj);
        if (!record) continue;
        const indices = obj.vertices?.indices;
        const indexed = indices instanceof Uint32Array && indices.length >= 3 && indices.length % 3 === 0;
        const count = indexed ? indices.length : obj.vertexCount;
        if (slotsByRecord.get(record)?.frame === frame) continue;
        const slot = webGPUSkinIndirectSlot(meshState, device, record, indexed, count, slots, slotsByRecord, free);
        if (!slot || slot.frame === frame) continue;
        slot.frame = frame;
        if (!pipeline) {
          pipeline = webGPUSkinIndirectPipeline(meshState, device);
          pass = encoder.beginComputePass({ label: "gosx-skin-frustum" });
          pass.setPipeline(pipeline);
        }
        webGPUSkinIndirectBindEncode(meshState, pass, device, pipeline, obj, record, slot,
          s.gpuRes.frameUniformBuffer);
      }
    }
    webGPUSkinIndirectCleanup(meshState, slotsByRecord, free, slots, frame);
    if (pass) pass.end();
  }
