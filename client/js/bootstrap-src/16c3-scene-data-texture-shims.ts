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

// The Gaussian of Bloom's blur, the same on both backends. Radius 5, the default,
// spreads by about 3 pixels of the bloom image. Both shaders read pairs of
// neighbouring pixels up to 2.5 times the spread, so no pixel is left out. A
// spread above 24 pixels would need over 60 reads, so it takes longer steps.
// Returns the step, the spread in steps and the weight that makes the reads add up to 1.
function sceneBloomBlur(radius: any): [number, number, number] {
  const spread = Math.max(0.3, 0.63 * sceneNumber(radius, 5)), step = Math.max(1, spread / 24), sigma = Math.fround(spread / step);
  let total = 1;
  for (let i = 2 * Math.ceil(Math.fround(sigma * 1.25)); i > 0; i--) total += 2 * Math.exp(-i * i / (2 * sigma * sigma));
  return [step, sigma, 1 / total];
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

function sceneInstancedTypedArrayEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sceneSRGBChannelToLinear(value: any) {
  var channel = Math.max(0, Math.min(1, sceneNumber(value, 0)));
  return channel <= 0.04045
    ? channel / 12.92
    : Math.pow((channel + 0.055) / 1.055, 2.4);
}

// Normal-incidence dielectric Fresnel for an authored material IOR:
// F0 = ((ior-1)/(ior+1))^2. Total function — missing, null, invalid,
// non-finite, negative and 0<ior<1 inputs fall back to the default ior
// 1.5 (F0 0.04); the glTF explicit-zero compatibility mode maps to a
// Fresnel of exactly 1. The (ior-1)/(ior+1) form stays stable for huge
// finite inputs and the result always fits float32 for upload.
function sceneDielectricF0(ior: any) {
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

  // instancedLocalBounds is the box of an instanced mesh's geometry, and
  // expandInstancedBounds widens bounds (null for none) by that box under each of
  // its matrices.
  function instancedLocalBounds(mesh) {
    if (mesh && mesh.vertices && mesh.vertices.positions && mesh.vertices.positions.length >= 3) {
      var v = mesh.vertices, pos = v.positions, held = v._gosxLocalBox;
      var cnt = Math.min(Math.floor(pos.length / 3), Math.max(0, Math.floor(sceneNumber(v.count, Math.floor(pos.length / 3)))));
      // A stream that isn't immutable can change in place, so its box is measured in every frame.
      if (held && v.immutable === true && v.dynamic !== true && held.positions === pos && held.count === cnt && held.revision === v.revision) return held;
      if (cnt > 0) {
        var bMinX = sceneNumber(pos[0], 0), bMinY = sceneNumber(pos[1], 0), bMinZ = sceneNumber(pos[2], 0);
        var bMaxX = bMinX, bMaxY = bMinY, bMaxZ = bMinZ;
        for (var bi = 3; bi < cnt * 3; bi += 3) {
          var bx = sceneNumber(pos[bi], 0), by = sceneNumber(pos[bi + 1], 0), bz = sceneNumber(pos[bi + 2], 0);
          if (bx < bMinX) bMinX = bx; if (by < bMinY) bMinY = by; if (bz < bMinZ) bMinZ = bz;
          if (bx > bMaxX) bMaxX = bx; if (by > bMaxY) bMaxY = by; if (bz > bMaxZ) bMaxZ = bz;
        }
        return v._gosxLocalBox = { minX: bMinX, minY: bMinY, minZ: bMinZ, maxX: bMaxX, maxY: bMaxY, maxZ: bMaxZ, positions: pos, count: cnt, revision: v.revision };
      }
    }
    var kind = normalizeInstancedGeometryKind(mesh && mesh.kind);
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
      return { minX: -knEnvelope, minY: -knEnvelope, minZ: -knHeight, maxX: knEnvelope, maxY: knEnvelope, maxZ: knHeight };
    }
    var size = kind === "cube" && Math.max(0, sceneNumber(mesh.size, 0));
    var w = size || Math.max(0.0001, sceneNumber(mesh.width, 1));
    var h = kind === "plane" ? 0 : size || Math.max(0.0001, sceneNumber(mesh.height, 1));
    var d = size || Math.max(0.0001, sceneNumber(mesh.depth, 1));
    return { minX: -w * 0.5, minY: -h * 0.5, minZ: -d * 0.5, maxX: w * 0.5, maxY: h * 0.5, maxZ: d * 0.5 };
  }

  // expandBoundsPoint ignores a point that isn't finite, so one broken matrix does not spoil the box.
  function expandBoundsPoint(bounds, x, y, z) {
    if (!isFinite(x + y + z)) return bounds;
    if (!bounds) return { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z };
    if (x < bounds.minX) bounds.minX = x;
    if (y < bounds.minY) bounds.minY = y;
    if (z < bounds.minZ) bounds.minZ = z;
    if (x > bounds.maxX) bounds.maxX = x;
    if (y > bounds.maxY) bounds.maxY = y;
    if (z > bounds.maxZ) bounds.maxZ = z;
    return bounds;
  }

  function expandInstancedBounds(bounds, mesh, transformData, count) {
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
