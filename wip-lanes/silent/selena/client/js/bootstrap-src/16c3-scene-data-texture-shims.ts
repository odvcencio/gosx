  // Selena data textures (client/runtime/scene3d/data-texture.ts) ship in the
  // gated scene3d-data-texture chunk. A material that names a "gosx:data:" key
  // requests the chunk on first use and binds the placeholder until it lands.
  // WebGPU calls View and Sampler; WebGL calls Bind.
  var sceneDataTextureRequested = false;
  function sceneDataTextureAPI(material, texture) {
    var api = window.__gosx_scene3d_data_texture_api, values = material && material.customUniforms, ref = !api && !sceneDataTextureRequested && values && texture && values[texture.name];
    if (ref && typeof ref === "object") ref = ref.resource || ref.ref || ref.sceneResource;
    if (typeof ref === "string" && ref.trim().indexOf("gosx:data:") === 0) {
      sceneDataTextureRequested = true;
      window.__gosx_scene3d_api.loadPresentation("data-texture", "gosxScene3dDataTextureUrl", "").catch(console.error);
    }
    return api;
  }
  function sceneDataTextureView(context, material, texture) {
    var api = sceneDataTextureAPI(material, texture);
    return api && api.webgpuView(context.device, material, texture);
  }
  // Load-only and 32-bit float textures are read without filtering.
  function sceneDataTextureSampler(context, texture) {
    var format = texture && texture.format;
    return texture && (texture.sampleMode === "load" || format === "r32float" || format === "rgba32float")
      ? context.nearestSampler || (context.nearestSampler = context.device.createSampler({ magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest" }))
      : null;
  }
  function sceneDataTextureBind(gl, info, unit, loc, material, texture, placeholder) {
    var api = sceneDataTextureAPI(material, texture);
    return api && api.webglBind(gl, info, unit, loc, material, texture, placeholder);
  }

// The shaders read roughness from green, metalness from blue and occlusion from
// red. A map whose descriptor names another channel is copied there first.
function sceneTextureChannelSource(image, descriptor) {
  const role = descriptor && descriptor.role;
  const to = role === "roughness" ? 1 : role === "metalness" ? 2 : role === "occlusion" ? 0 : -1;
  const from = ["r", "g", "b", "a"].indexOf(descriptor && descriptor.channels);
  if (to < 0 || from < 0 || from === to) return image;
  const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(image.width, image.height) : document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, image.width, image.height);
  for (let i = 0; i < pixels.data.length; i += 4) pixels.data[i + to] = pixels.data[i + from];
  context.putImageData(pixels, 0, 0);
  return canvas;
}

// Pure helpers of both renderers: each backend chunk carries this one copy.
function sceneSelenaReplaceMarkedRegion(source: string, beginMarker: string, endMarker: string, replacement: string): { source: string; replaced: boolean } {
  const beginIdx = source.indexOf(beginMarker);
  const endIdx = source.indexOf(endMarker);
  if (beginIdx < 0 && endIdx < 0) return { source: source, replaced: false };
  if (beginIdx < 0 || endIdx < 0 || endIdx < beginIdx) {
    throw new Error("[gosx] PBR shader has malformed Selena v3 region markers: " + beginMarker);
  }
  return {
    source: source.slice(0, beginIdx) + replacement + source.slice(endIdx + endMarker.length),
    replaced: true,
  };
}

function sceneSelenaInsertAtMarker(source: string, marker: string, snippet: string, fallbackAnchor: string): string {
  const idx = source.indexOf(marker);
  if (idx >= 0) {
    return source.slice(0, idx) + snippet + source.slice(idx + marker.length);
  }
  if (!fallbackAnchor) return source;
  const fallbackIdx = source.indexOf(fallbackAnchor);
  if (fallbackIdx < 0) return source;
  return source.slice(0, fallbackIdx) + snippet + source.slice(fallbackIdx);
}

// Linear-light color helpers shared with the postfx shader. The matrix rows
// are normalized so neutral colors stay neutral despite rounded coefficients.
function sceneLinearSRGBToDisplayP3(rgb: ArrayLike<number>): [number, number, number] {
  const r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
  const g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
  const b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
  return [
    (0.82259287 * r + 0.17753395 * g) / 1.00012682,
    (0.03319951 * r + 0.96678350 * g) / 0.99998301,
    (0.01708535 * r + 0.07239572 * g + 0.91030148 * b) / 0.99978255,
  ];
}

function sceneLinearDisplayP3ToSRGB(rgb: ArrayLike<number>): [number, number, number] {
  const p3r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
  const p3g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
  const p3b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
  const a = 0.82259287 / 1.00012682, b = 0.17753395 / 1.00012682;
  const c = 0.03319951 / 0.99998301, d = 0.96678350 / 0.99998301;
  const e = 0.01708535 / 0.99978255, f = 0.07239572 / 0.99978255, g = 0.91030148 / 0.99978255;
  const determinant = a * d - b * c;
  const r = (d * p3r - b * p3g) / determinant;
  const green = (a * p3g - c * p3r) / determinant;
  return [r, green, (p3b - e * r - f * green) / g];
}

function sceneIBLRecordValid(record: any, descriptor: any, brdfModel: any) {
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

function sceneIBLRoughnessMappingValid(ibl: any, mipLevels: any) {
  var mapping = ibl && Array.isArray(ibl.roughnessPerLevel) ? ibl.roughnessPerLevel : [];
  if (mipLevels <= 0 || mapping.length !== mipLevels) return false;
  for (var i = 0; i < mapping.length; i++) {
    var expected = mipLevels <= 1 ? 0 : i / (mipLevels - 1);
    if (!Number.isFinite(mapping[i]) || Math.abs(mapping[i] - expected) > 0.000001) return false;
  }
  return true;
}

function sceneInstancedTypedArrayEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sceneSelenaMaterialLayout(material) {
  var layout = material && material.shaderLayout;
  return layout && typeof layout === "object" && layout.uniformBlock && typeof layout.uniformBlock === "object" && Array.isArray(layout.uniformBlock.fields) ? layout : null;
}

function sceneSelenaFloatCount(type) {
  return ({ float: 1, vec2: 2, vec3: 3, vec4: 4, mat3: 9, mat4: 16 } as any)[String(type || "")] || 1;
}

function sceneSelenaUniformDefault(layout, name) {
  if (!layout) return undefined;
  var map = layout._gosxDefMap;
  if (!map || !(map instanceof Map)) { map = new Map(); var defaults = (layout.uniformBlock && Array.isArray(layout.uniformBlock.defaults)) ? layout.uniformBlock.defaults : []; for (var i = 0; i < defaults.length; i++) if (defaults[i] && defaults[i].name && !map.has(defaults[i].name)) map.set(defaults[i].name, defaults[i].values); try { layout._gosxDefMap = map; } catch (e) {} }
  return map.get(name);
}
