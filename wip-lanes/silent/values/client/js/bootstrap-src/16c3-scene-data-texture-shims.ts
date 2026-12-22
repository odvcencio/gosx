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
  // Environment.IBL.SphericalHarmonics lights diffuse surfaces while neither
  // image lighting nor an environment map does. It joins the light probes'
  // packed polynomial, turned about Y as envRotation turns an environment image.
  function sceneEnvironmentSH(lights, count, physical, environment) {
    var out = scenePackProbeSH(null, lights, count, physical) || new Float32Array(28);
    var own = environment?.ibl?.sphericalHarmonics;
    if (!own) return out;
    var sh = scenePackProbeSH(null, [{ kind: "light-probe", intensity: Math.max(0, sceneNumber(environment.envIntensity, 1)), coefficients: own.map(function(c) { return { x: c[0], y: c[1], z: c[2] }; }) }], 1, false);
    var turn = sceneNumber(environment.envRotation, 0), c = Math.cos(turn), s = Math.sin(turn);
    for (var j = 0; j < 3; j++) {
      var a = 4 * j, x = sh[a], z = sh[a+2];
      var xy = sh[a+12], yz = sh[a+13], zz = sh[a+14], zx = sh[a+15], w = sh[24+j];
      sh[a] = c * x - s * z; sh[a+2] = s * x + c * z;
      var xx = w * c * c + zz * s * s - zx * s * c, level = (xx - w) / 2;
      sh[a+12] = xy * c - yz * s; sh[a+13] = xy * s + yz * c;
      sh[a+14] = w * s * s + zz * c * c + zx * s * c - level;
      sh[a+15] = 2 * s * c * (w - zz) + zx * (c * c - s * s);
      sh[24+j] = (xx + w) / 2; sh[a+3] += level;
    }
    for (var n = 0; n < 27; n++) out[n] += sh[n];
    // Bit 8 marks probe light without taking a light slot.
    out[27] |= 256;
    return out;
  }
