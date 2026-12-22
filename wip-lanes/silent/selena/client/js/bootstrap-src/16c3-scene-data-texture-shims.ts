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
