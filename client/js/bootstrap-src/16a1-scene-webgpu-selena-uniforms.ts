// 16a1 — Selena uniform packing for WebGPU (module scope so 16a post path can call sceneSelenaUniformData); joins 16a chunk in same IIFE.
// Reads scene-core helpers only; `frame` carries viewProjection/time/cameraProximity/_gosxSelenaLighting, else identity/zero fallbacks.

  // Shared read-only identity matrices. Every caller copies out of it.
  var selenaIdentityMatrix4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  var selenaIdentityMatrix3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  var selenaHexCache = new Map();

  function sceneSelenaMaterialLayout(material) {
    var layout = material && material.shaderLayout;
    return layout && typeof layout === "object" && layout.uniformBlock && typeof layout.uniformBlock === "object" && Array.isArray(layout.uniformBlock.fields) ? layout : null;
  }

  function sceneSelenaFloatCount(type) {
    switch (String(type || "")) {
      case "vec2": return 2;
      case "vec3": return 3;
      case "vec4": return 4;
      case "mat3": return 9;
      case "mat4": return 16;
      default: return 1;
    }
  }

  function sceneSelenaUniformDefault(layout, name) {
    if (!layout) return undefined;
    var map = layout._gosxDefMap;
    if (!map || !(map instanceof Map)) { map = new Map(); var defaults = (layout.uniformBlock && Array.isArray(layout.uniformBlock.defaults)) ? layout.uniformBlock.defaults : []; for (var i = 0; i < defaults.length; i++) if (defaults[i] && defaults[i].name && !map.has(defaults[i].name)) map.set(defaults[i].name, defaults[i].values); try { layout._gosxDefMap = map; } catch (e) {} }
    return map.get(name);
  }

  function sceneSelenaRenderContextUniformValue(renderContext, field) {
    var uniforms = renderContext && renderContext.uniforms;
    var name = field && field.name;
    if (!uniforms || typeof uniforms !== "object" || !name) return undefined;
    if (Object.prototype.hasOwnProperty.call(uniforms, name)) return uniforms[name];
    return undefined;
  }

  function sceneSelenaMaterialValue(material, name) {
    var values = material && material.customUniforms;
    if (values && typeof values === "object" && name && Object.prototype.hasOwnProperty.call(values, name)) {
      return values[name];
    }
    if (material && name && Object.prototype.hasOwnProperty.call(material, name)) {
      return material[name];
    }
    return undefined;
  }

  function webGPUObjectModelMatrix(obj) {
    var matrix = obj && obj.modelMatrix;
    return matrix && typeof matrix.length === "number" && matrix.length >= 16 ? matrix : selenaIdentityMatrix4;
  }

  function webGPUSelenaObjectModelMatrix(obj) {
    if (obj && obj.directVertices === true) return webGPUObjectModelMatrix(obj);
    return selenaIdentityMatrix4;
  }

  function sceneSelenaUniformValue(material, layout, field, owner, renderContext, frame) {
    var name = field && field.name;
    if (name === "mvp" || name === "viewProjectionMatrix") {
      return (frame && frame.viewProjection) || selenaIdentityMatrix4;
    }
    if (name === "modelMatrix") return webGPUSelenaObjectModelMatrix(owner);
    if (name === "normalMatrix") return owner && owner.directVertices === true ? sceneAffineNormalMatrix(webGPUObjectModelMatrix(owner)) : selenaIdentityMatrix3;
    if (renderContext) {
      var contextValue = sceneSelenaRenderContextUniformValue(renderContext, field);
      if (contextValue !== undefined) return contextValue;
    }
    // time/cameraProximity are renderer-owned: forced before material values/defaults so declared defaults cannot shadow the clock.
    if (name === "time") return sceneNumber(frame && frame.time, 0);
    if (name === "cameraProximity") return Math.max(0, Math.min(1, sceneNumber(frame && frame.cameraProximity, 0)));
    if (field && field.class === "context") {
      var lightingValue = sceneSelenaLightingValue(frame && frame._gosxSelenaLighting, field);
      if (lightingValue !== undefined) return lightingValue;
      if (name === "environmentInfo") return (frame && frame.environmentInfo) || [0, 0, 0, 0];
    }
    var value = sceneSelenaMaterialValue(material, name);
    if (value !== undefined) return value;
    var def = sceneSelenaUniformDefault(layout, name);
    if (def !== undefined) return def;
    var count = sceneSelenaFloatCount(field && field.type);
    if (count === 16) return selenaIdentityMatrix4;
    if (count === 9) return selenaIdentityMatrix3;
    return 0;
  }

  function sceneSelenaWGPUTextureLayout(t) { var d = t && t.dimension; return { sampleType: d === "depth2d" || d === "depth2d-array" ? "depth" : t && (t.format === "r32float" || t.format === "rgba32float") ? "unfilterable-float" : "float", viewDimension: d === "depth2d-array" ? "2d-array" : d === "cube" ? "cube" : "2d" }; }
  // Binds a Selena shadowMap0/1 texture as a 2d-array view, or a 1x1 placeholder array while empty; other textures return null.
  function sceneSelenaShadowMapView(context, texture) {
    var slot = sceneSelenaShadowMapSlot(context && context.frame && context.frame._gosxSelenaLighting, texture);
    if (slot === undefined) return null;
    if (slot && slot.texture) return slot.selenaArrayView || (slot.selenaArrayView = slot.texture.createView({ dimension: "2d-array" }));
    return context.placeholderDepthArrayView || (context.placeholderDepthArrayView = context.device.createTexture({ size: [1, 1, 1], format: "depth32float", usage: GPUTextureUsage.TEXTURE_BINDING }).createView({ dimension: "2d-array" }));
  }

  function sceneSelenaWriteTypedWord(f32, idx, type, raw) {
    if (type === "int") { (f32._i32 || (f32._i32 = new Int32Array(f32.buffer, f32.byteOffset, f32.length)))[idx] = Math.trunc(sceneNumber(raw, 0)) | 0; return; }
    if (type === "uint") { (f32._u32 || (f32._u32 = new Uint32Array(f32.buffer, f32.byteOffset, f32.length)))[idx] = Math.trunc(sceneNumber(raw, 0)) >>> 0; return; }
    if (type === "bool") { (f32._u32 || (f32._u32 = new Uint32Array(f32.buffer, f32.byteOffset, f32.length)))[idx] = (raw === true || (typeof raw === "number" && raw !== 0)) ? 1 : 0; return; }
    f32[idx] = sceneNumber(raw, 0);
  }

  function sceneSelenaScalar(value) {
    if (Array.isArray(value) || (value && typeof value !== "string" && typeof value.length === "number")) {
      return sceneNumber(value[0], 0);
    }
    return sceneNumber(value, 0);
  }
  function sceneSelenaDecodeHexColor(value) {
    if (typeof value !== "string") return null;
    var cached = selenaHexCache.get(value);
    if (cached) return cached.slice();
    var m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(value.trim());
    if (!m) return null;
    var h = m[1], out = [];
    if (h.length <= 4) { for (var i = 0; i < h.length; i++) out.push(parseInt(h[i] + h[i], 16) / 255); } else { for (var j = 0; j < h.length; j += 2) out.push(parseInt(h.substring(j, j + 2), 16) / 255); }
    if (selenaHexCache.size >= 256) selenaHexCache.delete(selenaHexCache.keys().next().value);
    selenaHexCache.set(value, out);
    return out.slice();
  }
  function sceneSelenaColorComponents(value, size) { var c = sceneSelenaDecodeHexColor(value); if (!c) return null; while (c.length < size) c.push(size === 4 ? 1 : 0); return c.length === size ? c : c.slice(0, size); }
  function sceneSelenaElementComponents(value, size) { var hex = typeof value === "string" ? sceneSelenaColorComponents(value, size) : null; if (hex) return hex; var arr = value && typeof value !== "string" && typeof value.length === "number", out = []; for (var i = 0; i < size; i++) out.push(sceneNumber(arr ? value[i] : (i === 0 ? sceneSelenaScalar(value) : 0), 0)); return out; }

  // G1 -- array uniform packing: `count > 1` fields are ARRAY uniforms; std140 pads each element to its stride (element i at base+i*(stride/4)). `value` is flat count*componentsPerElement (see sceneWaterSpheresContextArray in 16a).
  function sceneSelenaWriteArrayUniformField(f32, base, type, value, arrayCount, strideBytes) {
    var componentsPerElement = sceneSelenaFloatCount(type);
    var strideFloats = Math.max(componentsPerElement, Math.floor(sceneNumber(strideBytes, componentsPerElement * 4) / 4));
    var flat = (Array.isArray(value) || (value && typeof value !== "string" && typeof value.length === "number")) ? value : [];
    var nested = (type === "vec3" || type === "vec4") && (typeof value === "string" || (flat && typeof flat !== "string" && typeof flat.length === "number" && arrayCount > 0 && (typeof flat[0] === "string" || Boolean(flat[0] && typeof flat[0] !== "string" && typeof flat[0].length === "number"))));
    if (nested) {
      for (var nI = 0; nI < arrayCount; nI++) {
        var comps = sceneSelenaElementComponents(typeof value === "string" ? value : flat[nI], componentsPerElement);
        for (var nC = 0; nC < componentsPerElement; nC++) f32[base + nI * strideFloats + nC] = comps[nC];
      }
      return;
    }
    for (var i = 0; i < arrayCount; i++) {
      var elementBase = base + i * strideFloats;
      if (type === "mat3") {
        // Each column takes a four-float slot (std140), as the single-matrix writer below does.
        for (var col = 0; col < 3; col++) {
          for (var row = 0; row < 3; row++) {
            f32[elementBase + col * 4 + row] = sceneNumber(flat[i * componentsPerElement + col * 3 + row], 0);
          }
        }
        continue;
      }
      for (var c = 0; c < componentsPerElement; c++) {
        sceneSelenaWriteTypedWord(f32, elementBase + c, type, flat[i * componentsPerElement + c]);
      }
    }
  }

  function sceneSelenaWriteUniformField(f32, base, type, value, field) {
    var arrayCount = field ? Math.floor(sceneNumber(field.count, 0)) : 0;
    if (arrayCount > 1) {
      sceneSelenaWriteArrayUniformField(f32, base, type, value, arrayCount, field && field.stride);
      return;
    }
    var count = sceneSelenaFloatCount(type);
    if (type === "int" || type === "uint" || type === "bool") { sceneSelenaWriteTypedWord(f32, base, type, value); return; }
    if (type === "float") { f32[base] = sceneSelenaScalar(value); return; }
    if (type === "mat3") {
      for (var c = 0; c < 3; c++) {
        f32[base + c * 4] = sceneNumber(value && value[c * 3], c === 0 ? 1 : 0);
        f32[base + c * 4 + 1] = sceneNumber(value && value[c * 3 + 1], c === 1 ? 1 : 0);
        f32[base + c * 4 + 2] = sceneNumber(value && value[c * 3 + 2], c === 2 ? 1 : 0);
      }
      return;
    }
    if ((type === "vec3" || type === "vec4") && (typeof value === "string" || (Array.isArray(value) && typeof value[0] === "string"))) {
      var hexComps = sceneSelenaElementComponents(typeof value === "string" ? value : value[0], count);
      for (var hI = 0; hI < count; hI++) f32[base + hI] = hexComps[hI];
      return;
    }
    var vectorValue = Array.isArray(value) || (value && typeof value !== "string" && typeof value.length === "number");
    if (!vectorValue) {
      f32[base] = sceneSelenaScalar(value);
      for (var zeroIndex = 1; zeroIndex < count; zeroIndex++) f32[base + zeroIndex] = 0;
      return;
    }
    for (var i = 0; i < count; i++) f32[base + i] = sceneNumber(value[i], 0);
  }

  function sceneSelenaUniformData(material, owner, renderContext, frame) {
    var layout = sceneSelenaMaterialLayout(material);
    if (!layout) return null;
    var size = Math.max(16, Math.floor(sceneNumber(layout.uniformBlock.size, 16))), floatLen = Math.ceil(size / 4);
    var holder = (owner && typeof owner === "object") ? owner : (material && typeof material === "object" ? material : null);
    var canCache = holder && (!Object.isExtensible || Object.isExtensible(holder));
    var f32 = (canCache && holder._gosxSelenaUniformBuf && holder._gosxSelenaUniformBuf.length === floatLen) ? (holder._gosxSelenaUniformBuf.fill(0), holder._gosxSelenaUniformBuf) : new Float32Array(floatLen);
    if (canCache && holder._gosxSelenaUniformBuf !== f32) holder._gosxSelenaUniformBuf = f32;
    var fields = layout.uniformBlock.fields;
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field || typeof field.name !== "string") continue;
      sceneSelenaWriteUniformField(f32, Math.floor(sceneNumber(field.offset, 0) / 4), String(field.type || "float"), sceneSelenaUniformValue(material, layout, field, owner, renderContext, frame), field);
    }
    return f32;
  }
  function wgpuSyncSelenaFrameState(selenaState: any, autoExposure: any, bundle: any, target: any, reflection: any, transmissionView: any) { var f = selenaState && selenaState.frame; if (!f) return; if (autoExposure) { var ae = autoExposure.stats(); f.exposure = ae.autoExposure > 0 ? ae.autoExposure : sceneNumber(bundle && bundle.environment && bundle.environment.exposure, 1); f._gosxEngineTextures = { planarReflection: null, opaqueColor: null, opaqueDepth: null }; return; }
    var eng = f._gosxEngineTextures; if (!eng) return; if (target && target.depthView) eng.opaqueDepth = target.depthView; if (reflection) Object.assign(eng, { planarReflection: reflection.planar || null, opaqueColor: reflection.color || eng.opaqueColor, opaqueDepth: reflection.depth || eng.opaqueDepth }); if (transmissionView) eng.opaqueColor = transmissionView; }
