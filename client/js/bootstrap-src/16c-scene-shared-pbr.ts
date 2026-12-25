  // Backend-agnostic Scene3D PBR helpers. This file stays in the base
  // scene3d chunk. 16-scene-webgl.js became a lazily fetched chunk
  // (bootstrap-feature-scene3d-webgl.js) because a WebGPU-capable browser
  // never runs it. These helpers are the part of the old WebGL file that the
  // base chunk and the WebGPU chunk still need, so they must stay eager.
  //
  // Three groups of callers depend on them:
  //   1. 15b-scene-planner.js sorts and classifies draw passes with
  //      scenePBRObjectRenderPass and scenePBRDepthSort.
  //   2. 10-runtime-scene-core.js and 20-scene-mount.js keep light and
  //      environment dirty hashes with hashLightContent and
  //      hashEnvironmentContent.
  //   3. 10-runtime-scene-core.js publishes the camera matrices, the shadow
  //      bounds and the instanced geometry generators on
  //      window.__gosx_scene3d_api. The WebGPU chunk reads them there through
  //      26e-feature-scene3d-webgpu-prefix.js.
  //
  // Every function here is pure math or plain object work. None of them
  // touches a WebGLRenderingContext. Keep it that way: a `gl.` call in this
  // file means the WebGL split leaked back into the eager path.
  //
  // The 37 declarations below are a closed dependency set. Adding a caller
  // here that reaches back into 16-scene-webgl.js breaks a WebGPU-only page
  // with a ReferenceError, which no test in this repo can catch without a
  // real GPU. Re-derive the closure before you move anything in or out.

  // Post-effect kind constants.
  var SCENE_POST_TONE_MAPPING = "toneMapping";

  var SCENE_POST_BLOOM = "bloom";

  var SCENE_POST_VIGNETTE = "vignette";

  var SCENE_POST_COLOR_GRADE = "colorGrade";

  var SCENE_POST_SSAO = "ssao";

  var SCENE_POST_DOF = "dof";

  var SCENE_POST_CUSTOM_POST = "customPost";

  var SCENE_POST_FXAA = "fxaa";

  function sceneDecodeSRGB(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  // Shared sky layout: camera basis, linear gradient stops, and sampling controls.
  // With night true and room for 14 vec4s, the block also carries the night layer (vec4s 11-13).
  function sceneSkyUniformData(out, environment, view, camera, aspect, linear, night) {
    var sky = environment.sky;
    var spread = camera.kind === "orthographic" || camera.mode === "ortho2d"
      ? 0 : Math.tan(sceneNumber(camera.fov, 60) * Math.PI / 360);
    // An eye's projection p is off-center: the rays follow it, not the field of view.
    var p = camera.projection, cx = p ? p[8] / p[0] : 0, cy = p ? p[9] / p[5] : 0;
    out.set([view[0], view[4], view[8], p ? 1 / p[0] : spread * aspect,
      view[1], view[5], view[9], p ? 1 / p[5] : spread,
      -view[2] + view[0] * cx + view[1] * cy, -view[6] + view[4] * cx + view[5] * cy, -view[10] + view[8] * cx + view[9] * cy, sceneNumber(environment.envRotation, 0)]);
    var horizon = sceneColorRGBA(sky.horizonColor, [0.5, 0.6, 0.7, 1]);
    var colors = [sceneColorRGBA(sky.topColor, horizon), horizon, sceneColorRGBA(sky.bottomColor, horizon)];
    for (var stop = 0; stop < 3; stop++) {
      for (var channel = 0; channel < 3; channel++) {
        out[12 + stop * 4 + channel] = sceneDecodeSRGB(colors[stop][channel]);
      }
    }
    out[15] = Math.max(0, sceneNumber(sky.intensity, 1) || 1);
    out[19] = 0; // Backend supplies the available mip count.
    out[23] = sky.mode === "environment" ? 3 : 0; // Horizon fallback until a texture is ready.
    out[24] = linear ? 1 : 0;
    if (sky.mode === "physical" && out.length >= 44) {
      out[23] = 4;
      sceneSkyPhysicalParams(sky, out, 28);
      if (night && out.length >= 56) sceneSkyNightParams(sky, out[36], out[37], out[38], out, 44);
    }
    return out;
  }

  // Night layer. sceneSkyNightTerms derives the scalars that the sky pass and
  // the ocean share from Sky.Night, the sun's height and the cloud cover:
  //   [0] night factor: 0 by day, 1 once the sun is 18 degrees down
  //   [1] cloud clearance: 1 clear, down to 0.1 under full cloud
  //   [2] moon illumination 0..1       [3] moon intensity
  //   [4] moon disc cos(radius), 2 when hidden
  //   [5] sin(phase angle)             [6] cos(phase angle)
  // It returns false when the sky has no night layer.
  var sceneSkyNightScratch = new Float32Array(8);
  // normalizeSceneSky has already clamped every field of sky.night and sky.clouds.
  function sceneSkyNightTerms(sky, sunY, t) {
    var n = sky && sky.night;
    if (!n || sky.mode !== "physical") return false;
    var x = Math.max(0, Math.min(1, (0.02 - sunY) / 0.33));
    t[0] = x * x * (3 - 2 * x);
    var cl = sky.clouds;
    t[1] = 1 - 0.9 * (cl ? sceneNumber(cl.coverage, 0.45) * (sceneNumber(cl.opacity, 0.85) || 0.85) : 0);
    var ph = sceneNumber(n.moonPhase, 0); ph -= Math.floor(ph);
    t[5] = Math.sin(2 * Math.PI * ph); t[6] = Math.cos(2 * Math.PI * ph);
    t[2] = (1 - t[6]) / 2;
    var mi = sceneNumber(n.moonIntensity, 0), r = sceneNumber(n.moonRadius, 0);
    t[3] = mi < 0 ? 0 : mi || 1; // A negative intensity hides the moon, like a negative radius.
    t[4] = r < 0 || mi < 0 ? 2 : Math.cos((r || 0.9) * Math.PI / 180);
    return true;
  }

  // sceneSkyMoonUp fades the moon's light and disc out as it sets: 0 below
  // about 3 degrees under the horizon, 1 above about 6 degrees over it.
  function sceneSkyMoonUp(y) {
    var u = Math.max(0, Math.min(1, (y + 0.05) / 0.15));
    return u * u * (3 - 2 * u);
  }

  // sceneSkyNightMoon writes the unit moon direction into out[o..o+2]. An
  // unset direction sits 40 degrees up, opposite the sun's bearing.
  function sceneSkyNightMoon(sky, sunX, sunZ, out, o) {
    var d = sky.night.moonDirection || {}, x = sceneNumber(d.x, 0), y = sceneNumber(d.y, 0), z = sceneNumber(d.z, 0);
    var len = Math.sqrt(x * x + y * y + z * z);
    if (!(len > 1e-9) || !isFinite(len)) {
      var flat = Math.sqrt(sunX * sunX + sunZ * sunZ), c = Math.cos(40 * Math.PI / 180);
      x = flat > 1e-6 ? -sunX / flat * c : 0; z = flat > 1e-6 ? -sunZ / flat * c : c; y = Math.sin(40 * Math.PI / 180); len = 1;
    }
    out[o] = x / len; out[o + 1] = y / len; out[o + 2] = z / len;
  }

  // sceneSkyNightParams packs the night layer for the sky pass (3 vec4s):
  //   0  moon direction xyz, cos(disc radius) (2 hides the disc)
  //   1  star gain (night x clearance x brightness; 0 hides), star density, seed, airglow
  //   2  sin(phase angle), cos(phase angle), disc radiance, halo strength
  function sceneSkyNightParams(sky, sunX, sunY, sunZ, out, offset) {
    var t = sceneSkyNightScratch;
    out.fill(0, offset, offset + 12);
    if (!sceneSkyNightTerms(sky, sunY, t)) return out;
    var n = sky.night, o = offset;
    sceneSkyNightMoon(sky, sunX, sunZ, out, o);
    out[o + 3] = t[4];
    var density = sceneNumber(n.starDensity, 0), bright = sceneNumber(n.starBrightness, 0);
    out[o + 4] = density < 0 || bright < 0 ? 0 : t[0] * t[1] * (bright || 1);
    out[o + 5] = density || 0.5;
    out[o + 6] = (sceneNumber(n.starSeed, 0) >>> 0) % 9973;
    out[o + 7] = t[0];
    out[o + 8] = t[5]; out[o + 9] = t[6];
    var up = sceneSkyMoonUp(out[o + 1]), shown = t[4] <= 1;
    out[o + 10] = shown ? t[3] * t[1] * (0.3 + 0.7 * t[0]) * up : 0; // A daytime moon stays a pale disc.
    out[o + 11] = shown ? t[3] * t[1] * Math.pow(t[2], 1.5) * t[0] * up : 0;
    return out;
  }

  // GLSL and WGSL of the physical sky are generated by sceneSkyPhysicalShaderSource
  // below so both renderers share one definition; inputs come from sceneSkyPhysicalParams.

  // --- Ocean ---
  //
  // sceneOceanUniformData packs one Environment.Ocean (already normalized by
  // normalizeSceneOcean, so every field holds its default) and the scene sky
  // into SCENE_OCEAN_VEC4S vec4s shared by the WebGL2 and WebGPU passes:
  //   0  level, extent, time (s), speed        1  deep.rgb, clarity
  //   2  shallow.rgb, roughness                3  scatter.rgb, foam
  //   4  foamColor.rgb, surf                   5  bathymetry minX, minZ, maxX, maxZ
  //   6  bathymetry minH, maxH, has (1 linear, 2 signed-sqrt: minH 0, maxH = range), waves
  //   7  camera.xyz, output linear (1) or sRGB (0)
  //   8  rings, segments, inner radius, ring growth
  //   9..20  six Gerstner waves: (dir.x, dir.z, k, omega), (amplitude, Q*a, phase, 0)
  //   21..31 the sky block from sceneSkyUniformData (mode in [26].w); the
  //          ocean never reads 21, 22, 23 or 27, so 23 carries the baked
  //          shoreline (scene.OceanShoreline): distance m, foam width m,
  //          surf-zone clarity factor, 0. A zero distance means no shoreline.
  //   32 ambient sky light rgb            33 sun radiance rgb at the surface
  //   34 direction toward the sun xyz
  // Colors are converted to linear light. Wave amplitudes follow a significant
  // height Hs: sum(a^2) = Hs^2 / 8. quality "low" (default on low-end
  // hardware) halves the grid and uses four waves.
  var SCENE_OCEAN_VEC4S = 35;
  var SCENE_OCEAN_WAVE_RATIO = [1, 0.73, 0.53, 0.39, 0.28, 0.21];
  var SCENE_OCEAN_WAVE_ANGLE = [0, 0.38, -0.46, 0.83, -0.95, 1.4];
  var SCENE_OCEAN_WAVE_WEIGHT = [1, 0.62, 0.42, 0.28, 0.19, 0.13];
  var sceneOceanSkyScratch = new Float32Array(44), sceneOceanViewScratch = new Float32Array(16);

  function sceneOceanLinear(hex, out, offset) {
    var c = sceneColorRGBA(hex, [0, 0, 0, 1]);
    for (var i = 0; i < 3; i++) out[offset + i] = sceneDecodeSRGB(c[i]);
  }

  // sceneSkyPhysicalRadianceInto evaluates gosxPhysicalSky on the CPU (no sun
  // disk) from a sceneSkyPhysicalParams block; the ocean uses it for the
  // per-frame ambient light so phones do not evaluate it per pixel.
  function sceneSkyPhysicalRadianceInto(p, dx, dy, dz, out, offset) {
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1; dx /= len; dy /= len; dz /= len;
    var zenith = Math.acos(Math.max(0, Math.min(1, dy)));
    var inv = 1 / (Math.cos(zenith) + 0.15 * Math.pow(93.885 - zenith * 57.29577951, -1.253));
    var ct = dx * p[8] + dy * p[9] + dz * p[10], g = p[12], g2 = g * g;
    var rPhase = 0.0596831 * (1 + ct * ct), mPhase = 0.0795775 * (1 - g2) / Math.pow(Math.max(1 - 2 * g * ct + g2, 1e-6), 1.5);
    var horizon = Math.max(0, Math.min(1, Math.pow(1 - p[9], 5))), exponent = 1 / (1.2 + 1.2 * p[7]);
    var bias = [0, 0.0003, 0.00075];
    for (var i = 0; i < 3; i++) {
      var fex = Math.exp(-(p[i] * 8400 * inv + p[4 + i] * 1250 * inv));
      var scatter = (p[i] * rPhase + p[4 + i] * mPhase) / Math.max(p[i] + p[4 + i], 1e-30);
      var lin = Math.pow(p[3] * scatter * (1 - fex), 1.5) * (1 + (Math.pow(p[3] * scatter * fex, 0.5) - 1) * horizon);
      out[offset + i] = Math.pow(Math.max((lin + 0.1 * fex) * 0.04 + bias[i], 0), exponent);
    }
    // ZenithDarken and the horizon tint: the same terms as gosxPhysicalSky.
    if (p[15] > 0) {
      var e = Math.max(0, Math.min(1, (dy - 0.2) / 0.8)), scale = 1 - p[15] * (e * e * (3 - 2 * e));
      for (var d = 0; d < 3; d++) out[offset + d] *= scale;
    }
    if (p[14] > 0) {
      var hi = Math.floor(p[13] / 65536), mid = Math.floor(p[13] / 256) - hi * 256, lo = p[13] - Math.floor(p[13] / 256) * 256;
      var dd = dx * dx + dz * dz, ss = p[8] * p[8] + p[10] * p[10];
      var face = 0.5 + 0.5 * (dx * p[8] + dz * p[10]) / Math.sqrt(Math.max(dd * ss, 1e-12));
      var k = Math.pow(1 - Math.max(dy, 0), 3) * face * p[14], tc = [hi, mid, lo];
      for (var t = 0; t < 3; t++) out[offset + t] = out[offset + t] * (1 - k) + Math.pow(tc[t] / 255, 2.2) * k;
    }
    return out;
  }

  function sceneOceanUniformData(ocean, environment, camera, timeSeconds, linear, quality, out) {
    out = out || new Float32Array(SCENE_OCEAN_VEC4S * 4);
    out.fill(0);
    if (quality !== "low" && quality !== "high") {
      var nav = typeof navigator !== "undefined" ? navigator : {};
      // @ts-ignore TS2339 -- deviceMemory is a Chromium-only Navigator field.
      quality = gosxLowEndHardware(nav.deviceMemory, nav.hardwareConcurrency) ? "low" : "high";
    }
    var o = ocean || {};
    out[0] = sceneNumber(o.level, 0); out[1] = sceneNumber(o.extent, 4000);
    out[2] = sceneNumber(timeSeconds, 0); out[3] = sceneNumber(o.speed, 1);
    sceneOceanLinear(o.deepColor || "#03141f", out, 4); out[7] = sceneNumber(o.clarity, 4);
    sceneOceanLinear(o.shallowColor || "#1f6f78", out, 8); out[11] = sceneNumber(o.roughness, 0.06);
    sceneOceanLinear(o.scatterColor || "#2fa58f", out, 12); out[15] = sceneNumber(o.foam, 0.6);
    sceneOceanLinear(o.foamColor || "#e9eef0", out, 16); out[19] = sceneNumber(o.surf, 0.5);
    var b = o.bathymetry;
    if (b && b.src) {
      out[20] = b.minX; out[21] = b.minZ; out[22] = b.maxX; out[23] = b.maxZ;
      if (b.encoding === "signed-sqrt") {
        out[24] = sceneNumber(b.heightOffset, 0); out[25] = Math.max(Math.abs(b.minHeight), Math.abs(b.maxHeight)); out[26] = 2;
      } else {
        out[24] = b.minHeight; out[25] = b.maxHeight; out[26] = 1;
      }
    }
    var low = quality === "low";
    var waves = low ? 4 : 6;
    out[27] = waves;
    out[28] = sceneNumber(camera && camera.x, 0); out[29] = sceneNumber(camera && camera.y, 0);
    out[30] = sceneNumber(camera && camera.z, 0); out[31] = linear ? 1 : 0;
    var rings = low ? 96 : 192, segments = low ? 128 : 256, inner = 0.35;
    out[32] = rings; out[33] = segments; out[34] = inner; out[35] = Math.log(out[1] / inner + 1) / rings;
    window.__gosx_scene3d_ocean_waves.write(o, quality, out);
    var sky = environment && environment.sky;
    var skyEnv = sky ? environment : { sky: { mode: "gradient", topColor: "#6d8fb0", horizonColor: "#c8d6e0", bottomColor: "#c8d6e0" } };
    sceneSkyUniformData(sceneOceanSkyScratch, skyEnv, sceneOceanViewScratch, { fov: 60 }, 1, true);
    if (sky && sky.mode !== "physical") sceneOceanSkyScratch[23] = 0; // Reflect the gradient stops for image skies.
    out.set(sceneOceanSkyScratch, 84);
    var shore = b && b.src && b.shoreDistance > 0 ? b : 0;
    out.set(shore ? [shore.shoreDistance, sceneNumber(shore.shoreFoam, 3), sceneNumber(shore.shoreTurbidity, 0.35), 0] : [0, 0, 1, 0], 92);
    var intensity = sceneOceanSkyScratch[15];
    if (sky && sky.mode === "physical") {
      var sp = sceneOceanSkyScratch.subarray(28, 44);
      sceneSkyPhysicalRadianceInto(sp, 0, 1, 0, out, 128);
      sceneSkyPhysicalRadianceInto(sp, sp[8], 0.08, sp[10], sceneOceanViewScratch, 0);
      sceneSkyPhysicalRadianceInto(sp, -sp[8], 0.08, -sp[10], sceneOceanViewScratch, 4);
      for (var a = 0; a < 3; a++) out[128 + a] = intensity * (0.6 * out[128 + a] + 0.25 * sceneOceanViewScratch[a] + 0.15 * sceneOceanViewScratch[4 + a]);
      // Sun radiance: sea-level transmittance along the sun ray times the sun's
      // illuminance, scaled to the sky's display-referred range.
      var zen = Math.acos(Math.max(0, Math.min(1, sp[9])));
      var inv = 1 / (Math.cos(zen) + 0.15 * Math.pow(93.885 - zen * 57.29577951, -1.253));
      for (var c = 0; c < 3; c++) out[132 + c] = intensity * Math.exp(-(sp[c] * 8400 * inv + sp[4 + c] * 1250 * inv)) * sp[3] * 0.012;
      out[136] = sp[8]; out[137] = sp[9]; out[138] = sp[10];
      sceneOceanMoonlight(sky, sp, out);
    } else {
      sceneOceanNightLast = 0;
      for (var b2 = 0; b2 < 3; b2++) out[128 + b2] = 0.6 * sceneOceanSkyScratch[12 + b2] * intensity + 0.4 * sceneOceanSkyScratch[16 + b2] * intensity;
      out[136] = 0.3; out[137] = 0.6; out[138] = -0.74; // No sun disk: a soft key light, no glint.
    }
    return out;
  }

  // sceneOceanMoonlight hands the sea's key light to the moon as the sun goes
  // down (Sky.Night). It dims the reflected sky (the intensity at float 99)
  // and rewrites the ambient, the key radiance and, when the moon is the
  // brighter light, the key direction (floats 136-138) and the highlight cap
  // (float 135, 0 meaning 64; the moon sets 1.5 times its gain, so a dim moon draws a dim path) of the ocean block. Directions are never blended:
  // the sun and the moon are far apart, and a mix points at neither. The
  // glint path and crest scatter follow from the same terms the sun used.
  // Strength is the moon's lit fraction cubed, its intensity, the cloud
  // clearance (squared) and its height, so a new, hidden or set moon leaves
  // the sea dark. Sky.Intensity scales the base sky only, so a day cycle that
  // dims the sky at night leaves the moon's light alone.
  var sceneOceanMoonScratch = new Float32Array(3), sceneOceanNightLast = 0;
  var SCENE_MOON_RADIANCE = [0.868, 1.092, 1.4], SCENE_MOON_AMBIENT = [0.02, 0.032, 0.06];
  function sceneOceanNightDim() { return sceneOceanNightLast; }
  function sceneOceanMoonlight(sky, sp, out) {
    var t = sceneSkyNightScratch;
    sceneOceanNightLast = 0;
    if (!sceneSkyNightTerms(sky, sp[9], t) || t[0] <= 0) return;
    sceneOceanNightLast = t[0];
    out[84 + 15] *= 1 - 0.85 * t[0]; // The sea reflects the same dimmed night sky that the sky pass draws.
    if (t[4] > 1) return;
    var m = sceneOceanMoonScratch;
    sceneSkyNightMoon(sky, sp[8], sp[10], m, 0);
    var up = sceneSkyMoonUp(m[1]);
    var gain = t[0] * t[1] * t[1] * t[3] * Math.pow(t[2], 3) * up;
    var sky2 = t[0] * t[1] * t[3] * (0.25 + 0.75 * t[2]) * up;
    var sunLuma = (0.2126 * out[132] + 0.7152 * out[133] + 0.0722 * out[134]) * (1 - t[0]);
    for (var c = 0; c < 3; c++) {
      out[128 + c] += SCENE_MOON_AMBIENT[c] * sky2;
      out[132 + c] = out[132 + c] * (1 - t[0]) + SCENE_MOON_RADIANCE[c] * gain;
    }
    if ((0.2126 * SCENE_MOON_RADIANCE[0] + 0.7152 * SCENE_MOON_RADIANCE[1] + 0.0722 * SCENE_MOON_RADIANCE[2]) * gain > sunLuma) {
      out[135] = Math.max(0.001, 1.5 * Math.min(1, gain));
      out[136] = m[0]; out[137] = m[1]; out[138] = m[2];
    }
  }

  // sceneSkyPhysicalShaderSource returns the GLSL ("glsl") or WGSL ("wgsl")
  // gosxPhysicalSky function. A function, not a var, so the scene API object
  // can export it before this file's assignments run.
  function sceneSkyPhysicalShaderSource(kind) {
    var w = kind === "wgsl", f = w ? "let " : "float ", v = w ? "let " : "vec3 ", r = w ? "var " : "vec3 ", u = w ? "var " : "float ", t = w ? "vec3f" : "vec3", p = w ? "let " : "vec2 ";
    return `${w ? "fn gosxPhysicalSky(dir: vec3f, betaR: vec4f, betaM: vec4f, sun: vec4f, g: f32, tint: vec3f) -> vec3f" : "vec3 gosxPhysicalSky(vec3 dir, vec4 betaR, vec4 betaM, vec4 sun, float g, vec3 tint)"} {
${f}zenith=acos(clamp(dir.y,0.0,1.0));
${f}inv=1.0/(cos(zenith)+0.15*pow(93.885-zenith*57.29577951,-1.253));
${v}fex=exp(-(betaR.xyz*(8400.0*inv)+betaM.xyz*(1250.0*inv)));
${f}ct=dot(dir,sun.xyz);
${f}rPhase=0.0596831*(1.0+ct*ct);
${f}g2=g*g;
${f}mPhase=0.0795775*(1.0-g2)/pow(max(1.0-2.0*g*ct+g2,1e-6),1.5);
${v}scatter=(betaR.xyz*rPhase+betaM.xyz*mPhase)/max(betaR.xyz+betaM.xyz,${t}(1e-30));
${r}lin=pow(max(betaR.w*scatter*(1.0-fex),${t}(0.0)),${t}(1.5));
lin=lin*mix(${t}(1.0),pow(max(betaR.w*scatter*fex,${t}(0.0)),${t}(0.5)),clamp(pow(max(1.0-sun.y,0.0),5.0),0.0,1.0));
${u}disk=0.0;
if(sun.w<=1.0){disk=smoothstep(sun.w,sun.w+0.00002,ct);}
${v}l0=0.1*fex+betaR.w*19000.0*fex*disk;
${v}c=(lin+l0)*0.04+${t}(0.0,0.0003,0.00075);
${r}rad=pow(max(c,${t}(0.0)),${t}(1.0/(1.2+1.2*betaM.w)));
if(tint.z>0.0){rad=rad*(1.0-tint.z*smoothstep(0.2, 1.0, dir.y));}
if(tint.y>0.0){
${f}hi=floor(tint.x/65536.0);
${f}mid=floor(tint.x/256.0)-hi*256.0;
${f}lo=tint.x-floor(tint.x/256.0)*256.0;
${v}tc=pow(${t}(hi,mid,lo)/255.0,${t}(2.2));
${p}d2=dir.xz;
${p}s2=sun.xz;
${f}face=0.5+0.5*dot(d2,s2)/sqrt(max(dot(d2,d2)*dot(s2,s2),1e-12));
${f}k=pow(1.0-max(dir.y,0.0),3.0)*face*tint.y;
rad=rad*(1.0-k)+tc*k;
}
return rad;
}`;
  }

  // sceneSkyPhysicalSource is what renderers call when they build a sky
  // pipeline. If the shared helper is absent (a renderer evaluated on its own)
  // it returns a stub that draws black, so gradient and environment skies
  // still compile.
  function sceneSkyPhysicalSource(kind) {
    if (typeof sceneSkyPhysicalShaderSource === "function") return sceneSkyPhysicalShaderSource(kind);
    return kind === "wgsl"
      ? "fn gosxPhysicalSky(dir: vec3f, betaR: vec4f, betaM: vec4f, sun: vec4f, g: f32, tint: vec3f) -> vec3f { return vec3f(0.0); }"
      : "vec3 gosxPhysicalSky(vec3 dir, vec4 betaR, vec4 betaM, vec4 sun, float g, vec3 tint) { return vec3(0.); }";
  }

  // sceneSkyPhysicalParams writes the view-independent terms of the physical
  // sky (Preetham 1999; Hoffman and Preetham 2002) as four vec4s at offset:
  // [betaR.xyz, sunE], [betaM.xyz, sunFade], [sun.xyz, diskCos],
  // [g, packed horizon tint colour, tint strength, zenith darken].
  // scene/sky_physical.go (newPhysicalSkyParams) computes the same values;
  // scene3d-sky-physical.test.js pins both to one golden block.
  function sceneSkyPhysicalParams(sky, out, offset) {
    var sun = sky.sunDirection || {}, sx = sceneNumber(sun.x, 0), sy = sceneNumber(sun.y, 0), sz = sceneNumber(sun.z, 0);
    var len = Math.sqrt(sx * sx + sy * sy + sz * sz);
    if (!(len > 1e-9) || !isFinite(len)) { // Default: 6 degrees above the horizon over -Z.
      sx = 0; sy = Math.sin(6 * Math.PI / 180); sz = -Math.cos(6 * Math.PI / 180); len = 1;
    }
    sx /= len; sy /= len; sz /= len;
    var pick = function(v, d) { v = sceneNumber(v, 0); return v === 0 ? d : v; };
    var turbidity = pick(sky.turbidity, 10), rayleigh = pick(sky.rayleigh, 2);
    var mie = pick(sky.mieCoefficient, 0.005), g = pick(sky.mieDirectionalG, 0.8), disk = pick(sky.sunDiskRadius, 0.53);
    var zenith = Math.acos(Math.max(-1, Math.min(1, sy)));
    var sunE = 1000 * Math.max(0, 1 - Math.exp(-((Math.PI / 1.95 - zenith) / 1.5)));
    var sunFade = 1 - Math.max(0, Math.min(1, 1 - Math.exp(sy)));
    var rayleighCoefficient = Math.max(0, rayleigh - (1 - sunFade)), c = 0.2 * turbidity * 10e-18;
    var totalRayleigh = [5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5];
    var mieConst = [1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14];
    for (var i = 0; i < 3; i++) {
      out[offset + i] = totalRayleigh[i] * rayleighCoefficient;
      out[offset + 4 + i] = 0.434 * c * mieConst[i] * mie;
    }
    out[offset + 3] = sunE; out[offset + 7] = sunFade;
    out[offset + 8] = sx; out[offset + 9] = sy; out[offset + 10] = sz;
    out[offset + 11] = disk < 0 ? 2 : Math.cos(disk * Math.PI / 180);
    out[offset + 12] = g; out[offset + 13] = 0; out[offset + 14] = 0;
    // Horizon tint: the sRGB colour packed as r*65536 + g*256 + b (exact in
    // float32), the strength, and ZenithDarken. All three stay 0 when unset.
    var tint = typeof sky.horizonTint === "string" ? sky.horizonTint.trim() : "", strength = Math.max(0, Math.min(1, sceneNumber(sky.horizonTintStrength, 0)));
    if (strength > 0 && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(tint)) {
      var rgb = sceneColorRGBA(tint, [0, 0, 0, 1]);
      out[offset + 13] = Math.round(rgb[0] * 255) * 65536 + Math.round(rgb[1] * 255) * 256 + Math.round(rgb[2] * 255);
      out[offset + 14] = strength;
    }
    out[offset + 15] = Math.max(0, Math.min(1, sceneNumber(sky.zenithDarken, 0)));
    return out;
  }

  // --- Camera matrices ---

  // Build a 4x4 view matrix from camera position and Euler rotation.
  //
  // The GoSX camera convention: the camera has position (x, y, z) and Euler
  // angles (rotationX, rotationY, rotationZ). The shared Scene3D contract
  // shifts world points by (-camX, -camY, -camZ) then applies inverse
  // rotation. Positive forward depth is -viewZ.
  //
  // To produce a standard 4x4 view matrix we construct:
  //   V = inverseRotation * translation(-camX, -camY, -camZ)
  //
  // The inverse rotation is computed by applying -rotZ, -rotY, -rotX
  // (reverse order, negative angles) — matching sceneInverseRotatePoint.
  // Build a 4x4 view matrix into `out` (or a new Float32Array if omitted).
  function scenePBRViewMatrix(camera, out) {
    const cam = sceneRenderCamera(camera);
    const tx = -cam.x;
    const ty = -cam.y;
    const tz = -cam.z;

    // Inverse Euler: apply -rotZ, then -rotY, then -rotX.
    const sx = Math.sin(-cam.rotationX);
    const cx = Math.cos(-cam.rotationX);
    const sy = Math.sin(-cam.rotationY);
    const cy = Math.cos(-cam.rotationY);
    const sz = Math.sin(-cam.rotationZ);
    const cz = Math.cos(-cam.rotationZ);

    // Rotation matrix = Rx(-rx) * Ry(-ry) * Rz(-rz), matching
    // sceneInverseRotatePoint's scalar sequence exactly.
    // Column-major order for WebGL.
    const r00 = cy * cz;
    const r01 = -cy * sz;
    const r02 = sy;

    const r10 = cx * sz + sx * sy * cz;
    const r11 = cx * cz - sx * sy * sz;
    const r12 = -sx * cy;

    const r20 = sx * sz - cx * sy * cz;
    const r21 = sx * cz + cx * sy * sz;
    const r22 = cx * cy;

    // Translation part: R * t
    const d0 = r00 * tx + r01 * ty + r02 * tz;
    const d1 = r10 * tx + r11 * ty + r12 * tz;
    const d2 = r20 * tx + r21 * ty + r22 * tz;

    // Column-major 4x4 matrix as Float32Array.
    var m = out || new Float32Array(16);
    m[0] = r00; m[1] = r10; m[2] = r20; m[3] = 0;
    m[4] = r01; m[5] = r11; m[6] = r21; m[7] = 0;
    m[8] = r02; m[9] = r12; m[10] = r22; m[11] = 0;
    m[12] = d0; m[13] = d1; m[14] = d2; m[15] = 1;
    return m;
  }

  // Build a perspective projection matrix into `out` (or a new Float32Array).
  // fov is in degrees, matching sceneRenderCamera output.
  function scenePBRProjectionMatrix(fov, aspect, near, far, out) {
    const fovRad = (fov * Math.PI) / 180;
    const f = 1 / Math.tan(fovRad * 0.5);
    const rangeInv = 1 / (near - far);

    // Column-major.
    var m = out || new Float32Array(16);
    m[0] = f / aspect; m[1] = 0; m[2] = 0; m[3] = 0;
    m[4] = 0; m[5] = f; m[6] = 0; m[7] = 0;
    m[8] = 0; m[9] = 0; m[10] = (near + far) * rangeInv; m[11] = -1;
    m[12] = 0; m[13] = 0; m[14] = 2 * near * far * rangeInv; m[15] = 0;
    return m;
  }

  function scenePBROrthographicProjectionMatrix(left, right, top, bottom, near, far, out) {
    var m = out || new Float32Array(16);
    const width = Math.max(0.000001, right - left);
    const height = Math.max(0.000001, top - bottom);
    const depth = Math.max(0.000001, far - near);
    m[0] = 2 / width; m[1] = 0; m[2] = 0; m[3] = 0;
    m[4] = 0; m[5] = 2 / height; m[6] = 0; m[7] = 0;
    m[8] = 0; m[9] = 0; m[10] = -2 / depth; m[11] = 0;
    m[12] = -(right + left) / width; m[13] = -(top + bottom) / height; m[14] = -(far + near) / depth; m[15] = 1;
    return m;
  }

  function scenePBRProjectionMatrixForCamera(camera, aspect, out) {
    const cam = sceneRenderCamera(camera);
    if (cam.kind === "orthographic") {
      const bounds = sceneOrthographicBounds(cam, Math.max(1, aspect * 1000), 1000);
      return scenePBROrthographicProjectionMatrix(bounds.left, bounds.right, bounds.top, bounds.bottom, cam.near, cam.far, out);
    }
    return scenePBRProjectionMatrix(cam.fov, aspect, cam.near, cam.far, out);
  }

  // --- Shadow Map Infrastructure ---

  // Build one perspective shadow matrix for a normalized spot light. The
  // public light normalizer supplies the established zero-value defaults;
  // this lower-level helper is deliberately fail-closed for values that
  // cannot be represented by one planar map. In particular, a half-angle at
  // or above 90 degrees needs multiple faces and therefore consumes no slot.
  function sceneSpotShadowLightSpaceMatrix(light, sceneBounds) {
    var px = sceneNumber(light && light.x, NaN);
    var py = sceneNumber(light && light.y, NaN);
    var pz = sceneNumber(light && light.z, NaN);
    var dx = sceneNumber(light && light.directionX, NaN);
    var dy = sceneNumber(light && light.directionY, NaN);
    var dz = sceneNumber(light && light.directionZ, NaN);
    var angle = sceneNumber(light && light.angle, NaN);
    var range = sceneNumber(light && light.range, 0);
    if (!isFinite(px) || !isFinite(py) || !isFinite(pz) ||
        !isFinite(dx) || !isFinite(dy) || !isFinite(dz) ||
        !isFinite(angle) || !(angle > 0) || angle >= Math.PI / 2) {
      return null;
    }

    // Normalize after scaling by the largest component. This stays stable
    // for very large and very small finite vectors where a direct square sum
    // would overflow or underflow.
    var scale = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
    if (!(scale > 0)) return null;
    var sx = dx / scale;
    var sy = dy / scale;
    var sz = dz / scale;
    var subLength = Math.sqrt(sx * sx + sy * sy + sz * sz);
    dx = sx / subLength;
    dy = sy / subLength;
    dz = sz / subLength;

    // Cover the furthest scene-bounds corner in front of the light. A finite
    // positive authored range may tighten that extent. The near strategy is
    // intentionally small but finite; geometry closer than it is outside the
    // documented shadow volume.
    var far = 0;
    var boundCoordinateScale = 0;
    if (sceneBounds &&
        isFinite(sceneBounds.minX) && isFinite(sceneBounds.maxX) &&
        isFinite(sceneBounds.minY) && isFinite(sceneBounds.maxY) &&
        isFinite(sceneBounds.minZ) && isFinite(sceneBounds.maxZ)) {
      boundCoordinateScale = Math.max(
        Math.abs(sceneBounds.minX), Math.abs(sceneBounds.maxX),
        Math.abs(sceneBounds.minY), Math.abs(sceneBounds.maxY),
        Math.abs(sceneBounds.minZ), Math.abs(sceneBounds.maxZ));
      for (var corner = 0; corner < 8; corner++) {
        var bx = (corner & 1) ? sceneBounds.maxX : sceneBounds.minX;
        var by = (corner & 2) ? sceneBounds.maxY : sceneBounds.minY;
        var bz = (corner & 4) ? sceneBounds.maxZ : sceneBounds.minZ;
        var depth = (bx - px) * dx + (by - py) * dy + (bz - pz) * dz;
        if (isFinite(depth) && depth > far) far = depth;
      }
    }
    if (!(far > 0)) far = 10;
    if (range > 0 && isFinite(range)) far = Math.min(far, range);
    if (!isFinite(far) || !(far > 0)) return null;
    var near = Math.min(0.1, Math.max(0.01, far * 0.001));
    if (near >= far) near = far * 0.5;

    // Leave a conservative finite-precision guard beyond the logical far
    // depth before producing Float32 view/projection matrices. Exact fits can
    // round a boundary corner just past clip Z in the shader, especially when
    // world-space translation is large or far/near is wide. The first term
    // covers view-space multiply/add error; the second covers perspective
    // coefficient quantization. An authored range remains the logical light
    // limit (the BRDF still enforces it): only this projection guard extends
    // beyond it. Refuse a numerically ill-conditioned projection rather than
    // allowing padding to grow beyond one eighth of the selected depth.
    var float32Epsilon = 1.1920928955078125e-7;
    var coordinateScale = Math.abs(px) + Math.abs(py) + Math.abs(pz) + boundCoordinateScale + far;
    var viewPadding = coordinateScale * 64 * float32Epsilon;
    var projectionPadding = far * Math.max(1, far / near) * 64 * float32Epsilon;
    var farPadding = Math.max(far * 64 * float32Epsilon, viewPadding, projectionPadding);
    if (!isFinite(farPadding) || farPadding > far * 0.125) return null;
    far += farPadding;
    if (!isFinite(far)) return null;

    var fx = dx, fy = dy, fz = dz;
    var upX = 0, upY = 1, upZ = 0;
    if (Math.abs(fy) > 0.99) {
      upX = 0; upY = 0; upZ = 1;
    }
    var rx = fy * upZ - fz * upY;
    var ry = fz * upX - fx * upZ;
    var rz = fx * upY - fy * upX;
    var rightLength = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (!(rightLength > 0.0001)) return null;
    rx /= rightLength; ry /= rightLength; rz /= rightLength;
    upX = ry * fz - rz * fy;
    upY = rz * fx - rx * fz;
    upZ = rx * fy - ry * fx;

    var view = new Float32Array([
      rx, upX, -fx, 0,
      ry, upY, -fy, 0,
      rz, upZ, -fz, 0,
      -(rx * px + ry * py + rz * pz),
      -(upX * px + upY * py + upZ * pz),
      fx * px + fy * py + fz * pz,
      1,
    ]);
    var tanHalf = Math.tan(angle);
    var rangeInv = 1 / (near - far);
    var projection = new Float32Array([
      1 / tanHalf, 0, 0, 0,
      0, 1 / tanHalf, 0, 0,
      0, 0, (near + far) * rangeInv, -1,
      0, 0, 2 * near * far * rangeInv, 0,
    ]);
    var matrix = sceneMat4Multiply(projection, view);
    for (var i = 0; i < 16; i++) {
      if (!isFinite(matrix[i])) return null;
    }
    return matrix;
  }

  // Compute an orthographic light-space matrix for a directional light.
  // sceneBounds is { minX, minY, minZ, maxX, maxY, maxZ }.
  function sceneShadowLightSpaceMatrix(light, sceneBounds) {
    if (light && typeof light.kind === "string" && light.kind.toLowerCase() === "spot") {
      return sceneSpotShadowLightSpaceMatrix(light, sceneBounds);
    }
    // Light direction (normalized).
    var dx = sceneNumber(light.directionX, 0);
    var dy = sceneNumber(light.directionY, -1);
    var dz = sceneNumber(light.directionZ, 0);
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 0.0001) {
      dx = 0; dy = -1; dz = 0; len = 1;
    }
    dx /= len; dy /= len; dz /= len;

    // Scene center and radius from AABB.
    var cx = (sceneBounds.minX + sceneBounds.maxX) * 0.5;
    var cy = (sceneBounds.minY + sceneBounds.maxY) * 0.5;
    var cz = (sceneBounds.minZ + sceneBounds.maxZ) * 0.5;
    var ex = (sceneBounds.maxX - sceneBounds.minX) * 0.5;
    var ey = (sceneBounds.maxY - sceneBounds.minY) * 0.5;
    var ez = (sceneBounds.maxZ - sceneBounds.minZ) * 0.5;
    var radius = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (radius < 0.01) radius = 10;

    // Position the light camera behind the scene center along the light direction.
    var eyeX = cx - dx * radius * 2;
    var eyeY = cy - dy * radius * 2;
    var eyeZ = cz - dz * radius * 2;

    // Build a lookAt view matrix (light looking at scene center).
    // Forward = normalize(center - eye) = (dx, dy, dz).
    var fx = dx, fy = dy, fz = dz;

    // Choose an up vector not parallel to forward.
    var upX = 0, upY = 1, upZ = 0;
    if (Math.abs(fy) > 0.99) {
      upX = 0; upY = 0; upZ = 1;
    }

    // Right = normalize(forward x up).
    var rx = fy * upZ - fz * upY;
    var ry = fz * upX - fx * upZ;
    var rz = fx * upY - fy * upX;
    var rLen = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rLen < 0.0001) rLen = 1;
    rx /= rLen; ry /= rLen; rz /= rLen;

    // Recompute up = right x forward.
    upX = ry * fz - rz * fy;
    upY = rz * fx - rx * fz;
    upZ = rx * fy - ry * fx;

    // View matrix (column-major), rows right, up, -forward: points in front
    // of the light get negative view z, which the orthographic projection
    // below maps into clip depth. A +forward row put every caster at clip
    // z near -2, outside the map, so one-map directional shadows drew nothing.
    var tx = -(rx * eyeX + ry * eyeY + rz * eyeZ);
    var ty = -(upX * eyeX + upY * eyeY + upZ * eyeZ);
    var tz = fx * eyeX + fy * eyeY + fz * eyeZ;

    var view = new Float32Array([
      rx,  upX, -fx, 0,
      ry,  upY, -fy, 0,
      rz,  upZ, -fz, 0,
      tx,  ty,  tz,  1,
    ]);

    // Orthographic projection matrix (column-major).
    // Maps [-radius, radius] in all axes to [-1, 1] clip space.
    var near = 0.01;
    var far = radius * 4;
    var l = -radius, rr = radius, b = -radius, t = radius;
    var proj = new Float32Array([
      2 / (rr - l),     0,              0,                    0,
      0,                2 / (t - b),    0,                    0,
      0,                0,              -2 / (far - near),    0,
      -(rr + l) / (rr - l), -(t + b) / (t - b), -(far + near) / (far - near), 1,
    ]);

    // Multiply proj * view (column-major).
    return sceneMat4Multiply(proj, view);
  }

  // sceneShadowCascadeBiasScale scales a light's depth bias for one cascade.
  // The authored bias is tuned for the one-map fit (reference). A cascade with
  // smaller texels needs proportionally less bias, and the same world offset
  // is a larger depth value when the cascade's depth range is shorter, so the
  // scale is (cascade texel / reference texel) * (reference range / cascade
  // range). Without it a fine cascade inherits a world-sized bias several
  // texels deep, and a negative bias self-shadows lit surfaces in a band.
  // Both matrices are orthographic GL clip matrices (column-major).
  function sceneShadowCascadeBiasScale(reference, cascade) {
    var refX = Math.hypot(reference[0], reference[4], reference[8]), refZ = Math.hypot(reference[2], reference[6], reference[10]);
    var casX = Math.hypot(cascade[0], cascade[4], cascade[8]), casZ = Math.hypot(cascade[2], cascade[6], cascade[10]);
    if (!(refX > 0 && refZ > 0 && casX > 0 && casZ > 0)) return 1;
    return Math.max(0.001, Math.min(4, (refX / casX) * (casZ / refZ)));
  }

  // --- Static shadow layer ---------------------------------------------------
  //
  // A mesh with staticShadow casts into one extra depth map per directional
  // shadow light instead of the cascades. The map is fitted to the static
  // casters' bounding box, not to the camera, so it reaches fixed geometry far
  // outside the cascades. It is drawn when its key changes (light direction,
  // size, or a static caster) and sampled next to the cascades, taking the
  // darker result. Spot lights have none; their passes draw every caster.
  // Skinned and crowd records ignore the flag: they move.
  function sceneShadowIsStaticCaster(obj) {
    return Boolean(obj && obj.castShadow && obj.staticShadow === true && !obj.skin && !obj._crowdBatch && !obj._crowdSkin &&
      !(obj.shadowCulled !== undefined ? obj.shadowCulled : obj.viewCulled));
  }

  // The light-space matrix of the static layer: sceneShadowLightSpaceMatrix over
  // the static bounds. A receiver past the box's far plane lies behind every
  // static caster, so the receivers clamp their depth to 1 when they sample it.
  function sceneShadowStaticLightSpaceMatrix(light, staticBounds) {
    if (!staticBounds) return null;
    var kind = light && typeof light.kind === "string" ? light.kind.toLowerCase() : "";
    if (kind !== "directional") return null;
    return sceneShadowLightSpaceMatrix(light, staticBounds);
  }

  var _sceneShadowHashF64 = new Float64Array(1);
  var _sceneShadowHashU32 = new Uint32Array(_sceneShadowHashF64.buffer);
  function sceneShadowHashNumber(h, v) {
    _sceneShadowHashF64[0] = typeof v === "number" ? v : 0;
    // Round numbers and signs differ only in the top bits, where the differences
    // of two numbers can cancel, because a product carries upwards. So turn h.
    h = Math.imul((h << 13 | h >>> 19) ^ _sceneShadowHashU32[0], 16777619);
    return Math.imul((h << 13 | h >>> 19) ^ _sceneShadowHashU32[1], 16777619) >>> 0;
  }

  const sceneShadowRetainedHashes = new WeakMap();
  function sceneShadowRetainedHash(vertices) {
    const revision = vertices.revision;
    const reusable = vertices.immutable === true && vertices.dynamic !== true && Number.isSafeInteger(revision) && revision >= 0;
    const cached = reusable && sceneShadowRetainedHashes.get(vertices);
    if (cached && cached.revision === revision) return cached.hash;
    let hash = 2166136261;
    for (const values of [vertices.positions, vertices.indices]) {
      const count = values ? values.length : 0;
      hash = sceneShadowHashNumber(hash, count);
      for (let i = 0; i < count; i++) hash = sceneShadowHashNumber(hash, values[i]);
    }
    if (reusable) sceneShadowRetainedHashes.set(vertices, { revision, hash });
    return hash;
  }

  // Texture uploads can complete after a stationary light draws its map.
  // Include coverage and the upload generation only in scenes with cutouts.
  function sceneShadowMaskKey(bundle, revision, active = true) {
    const materials = active && bundle.materials;
    if (!materials || !materials.length) return 0;
    let h = 0;
    for (let i = 0; i < materials.length; i++) {
      const m = materials[i];
      if (!(m && m.alphaCutoff > 0)) continue;
      h = sceneShadowHashNumber(h || 2166136261, i);
      h = sceneShadowHashNumber(h, m.alphaCutoff);
      h = sceneShadowHashNumber(h, sceneNumber(m.opacity, 1));
      const desc = m.textureDescriptors && m.textureDescriptors.baseColor;
      const src = (desc && desc.uri) || m.texture || "";
      if (typeof src === "string") for (let j = 0; j < src.length; j++) h = Math.imul(h ^ src.charCodeAt(j), 16777619);
    }
    if (!h) return 0;
    for (const objects of [bundle.meshObjects, bundle.instancedMeshes]) {
      if (objects) for (const obj of objects) if (obj && obj.castShadow) {
        h = sceneShadowHashNumber(h, obj.materialIndex);
        if (obj.colors && materials[obj.materialIndex || 0]?.alphaCutoff > 0) {
          for (let i = 3; i < obj.colors.length; i += 4) h = sceneShadowHashNumber(h, obj.colors[i]);
        }
      }
    }
    return sceneShadowHashNumber(h, revision) || 1;
  }

  // sceneShadowStaticKey changes when the static layer must be drawn again: the
  // light direction, the map size, or any static caster's geometry, bounds or
  // transform. World-baked casters carry no revision, so their vertex positions
  // all join the key, including edits that leave the bounds unchanged.
  function sceneShadowStaticKey(bundle, light, size) {
    var h = 2166136261;
    h = sceneShadowHashNumber(h, size);
    h = sceneShadowHashNumber(h, sceneNumber(light.directionX, 0));
    h = sceneShadowHashNumber(h, sceneNumber(light.directionY, -1));
    h = sceneShadowHashNumber(h, sceneNumber(light.directionZ, 0));
    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    var positions = bundle.worldMeshPositions;
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!sceneShadowIsStaticCaster(obj)) continue;
      h = sceneShadowHashNumber(h, i);
      h = sceneShadowHashNumber(h, sceneNumber(obj.vertexOffset, 0));
      h = sceneShadowHashNumber(h, sceneNumber(obj.vertexCount, 0));
      h = sceneShadowHashNumber(h, sceneNumber(obj.geometryRevision, 0));
      var b = obj.bounds;
      if (b) { h = sceneShadowHashNumber(h, b.minX); h = sceneShadowHashNumber(h, b.minY); h = sceneShadowHashNumber(h, b.minZ); h = sceneShadowHashNumber(h, b.maxX); h = sceneShadowHashNumber(h, b.maxY); h = sceneShadowHashNumber(h, b.maxZ); }
      if (obj.modelMatrix) for (var k = 0; k < 16; k++) h = sceneShadowHashNumber(h, obj.modelMatrix[k]);
      if (obj.directVertices && obj.vertices) h = sceneShadowHashNumber(h, sceneShadowRetainedHash(obj.vertices));
      if (!obj.directVertices && positions && obj.vertexCount > 0) {
        for (var v = 0; v < obj.vertexCount; v++) {
          var at = (obj.vertexOffset + v) * 3;
          h = sceneShadowHashNumber(h, positions[at]); h = sceneShadowHashNumber(h, positions[at + 1]); h = sceneShadowHashNumber(h, positions[at + 2]);
        }
      }
    }
    return h;
  }

  // Compute the AABB of all objects in the bundle.
  // staticOnly fits the static shadow layer instead: only the static casters
  // count, the camera's frustum culling does not (the layer must not depend on
  // the camera), and a scene with none returns null.
  // boxOf gives the world box of an instanced mesh, or null. With it, a scene
  // that has nothing to fit returns null too.
  function sceneShadowComputeBounds(bundle, staticOnly, boxOf) {
    var minX = Infinity, minY = Infinity, minZ = Infinity;
    var maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    var positions = bundle.worldMeshPositions;
    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];

    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (staticOnly) {
        if (!sceneShadowIsStaticCaster(obj)) continue;
      } else if (!obj || obj.viewCulled) continue;
      if (obj.directVertices) {
        // Retained casters and receivers use model-space buffers. Include their
        // world bounds so switching a floor to retained geometry preserves the fit.
        if (!obj.retainedGeometry || (!obj.castShadow && !obj.receiveShadow)) continue;
        var retainedBounds = obj.bounds;
        if (
          retainedBounds &&
          isFinite(retainedBounds.minX) && isFinite(retainedBounds.minY) && isFinite(retainedBounds.minZ) &&
          isFinite(retainedBounds.maxX) && isFinite(retainedBounds.maxY) && isFinite(retainedBounds.maxZ)
        ) {
          if (retainedBounds.minX < minX) minX = retainedBounds.minX;
          if (retainedBounds.minY < minY) minY = retainedBounds.minY;
          if (retainedBounds.minZ < minZ) minZ = retainedBounds.minZ;
          if (retainedBounds.maxX > maxX) maxX = retainedBounds.maxX;
          if (retainedBounds.maxY > maxY) maxY = retainedBounds.maxY;
          if (retainedBounds.maxZ > maxZ) maxZ = retainedBounds.maxZ;
        }
        continue;
      }
      var offset = obj.vertexOffset;
      var count = obj.vertexCount;
      if (!Number.isFinite(offset) || !Number.isFinite(count) || count <= 0) continue;

      // Bundle construction already visits every baked vertex to fit its
      // world bounds. Float32 rounding is monotonic, so rounding those six
      // extrema produces the same fit as scanning the uploaded stream.
      // Only trust bounds stamped by the baker: older/manual bundles retain
      // the vertex scan, as do non-finite and signed-zero edge cases.
      var bounds = obj._worldBakedBounds === true && obj.bounds;
      if (bounds) {
        var bx0 = Math.fround(bounds.minX), by0 = Math.fround(bounds.minY), bz0 = Math.fround(bounds.minZ);
        var bx1 = Math.fround(bounds.maxX), by1 = Math.fround(bounds.maxY), bz1 = Math.fround(bounds.maxZ);
        if (Number.isFinite(bx0) && Number.isFinite(by0) && Number.isFinite(bz0) &&
            Number.isFinite(bx1) && Number.isFinite(by1) && Number.isFinite(bz1) &&
            !Object.is(bx0, -0) && !Object.is(by0, -0) && !Object.is(bz0, -0) &&
            !Object.is(bx1, -0) && !Object.is(by1, -0) && !Object.is(bz1, -0)) {
          if (bx0 < minX) minX = bx0;
          if (by0 < minY) minY = by0;
          if (bz0 < minZ) minZ = bz0;
          if (bx1 > maxX) maxX = bx1;
          if (by1 > maxY) maxY = by1;
          if (bz1 > maxZ) maxZ = bz1;
          continue;
        }
      }

      for (var v = 0; v < count; v++) {
        var idx = (offset + v) * 3;
        var px = positions[idx];
        var py = positions[idx + 1];
        var pz = positions[idx + 2];
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (pz < minZ) minZ = pz;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        if (pz > maxZ) maxZ = pz;
      }
    }

    if (staticOnly) {
      return isFinite(minX) ? { minX: minX, minY: minY, minZ: minZ, maxX: maxX, maxY: maxY, maxZ: maxZ } : null;
    }
    // bundle.instancedMeshes are not in meshObjects. A batch of ordinary objects
    // carries its world bounds.
    var batches = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    for (var b = 0; b < batches.length; b++) {
      var batch = batches[b], box = batch && (batch.castShadow || batch.receiveShadow) && (batch._gosxObjectBatch ? batch.bounds : boxOf && boxOf(batch, b));
      if (!box) continue;
      minX = Math.min(minX, box.minX); minY = Math.min(minY, box.minY); minZ = Math.min(minZ, box.minZ);
      maxX = Math.max(maxX, box.maxX); maxY = Math.max(maxY, box.maxY); maxZ = Math.max(maxZ, box.maxZ);
    }

    // Environment.Terrain receives shadows over its whole rectangle, so the
    // light frustum must reach it as well as the casters.
    var terrain = bundle.environment && bundle.environment.terrain;
    if (terrain && terrain.sizeX > 0 && terrain.sizeZ > 0) {
      minX = Math.min(minX, terrain.minX); maxX = Math.max(maxX, terrain.minX + terrain.sizeX);
      minZ = Math.min(minZ, terrain.minZ); maxZ = Math.max(maxZ, terrain.minZ + terrain.sizeZ);
      minY = Math.min(minY, terrain.minHeight); maxY = Math.max(maxY, terrain.maxHeight);
    }
    if (!isFinite(minX)) {
      return boxOf ? null : { minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 };
    }
    return { minX: minX, minY: minY, minZ: minZ, maxX: maxX, maxY: maxY, maxZ: maxZ };
  }

  // Generate PBR vertex data (positions, normals, UVs, tangents) for a geometry
  // kind. Returns { positions, normals, uvs, tangents, vertexCount } where each
  // array is a Float32Array ready for GPU upload.
  function generateInstancedGeometry(kind, dims) {
    if (dims && dims.vertices && dims.vertices.positions && dims.vertices.positions.length >= 3) {
      return generateInstancedBufferGeometry(dims.vertices);
    }
    kind = normalizeInstancedGeometryKind(kind);
    var w = sceneNumber(dims && dims.width, 1);
    var h = sceneNumber(dims && dims.height, 1);
    var d = sceneNumber(dims && dims.depth, 1);
    var size = sceneNumber(dims && dims.size, 0);
    if (kind === "cube" && size > 0) {
      w = size;
      h = size;
      d = size;
    }

    if (kind === "sphere") {
      return generateInstancedSphereGeometry(
        sceneNumber(dims && dims.radius, 0.5),
        sceneNumber(dims && dims.segments, 32)
      );
    }
    if (kind === "plane") {
      return generateInstancedPlaneGeometry(w, d);
    }
    if (kind === "pyramid") {
      return generateInstancedPyramidGeometry(w, h, d);
    }
    if (kind === "cylinder") {
      return generateInstancedCylinderGeometry(
        sceneNumber(dims && dims.radiusTop, sceneNumber(dims && dims.radius, 0.5)),
        sceneNumber(dims && dims.radiusBottom, sceneNumber(dims && dims.radius, 0.5)),
        h,
        sceneNumber(dims && dims.segments, 32)
      );
    }
    if (kind === "cone") {
      return generateInstancedCylinderGeometry(
        0,
        sceneNumber(dims && dims.radiusBottom, sceneNumber(dims && dims.radius, 0.5)),
        h,
        sceneNumber(dims && dims.segments, 32)
      );
    }
    if (kind === "torusknot" && typeof torusKnotTriangleMesh === "function") {
      return generateInstancedBufferGeometry(torusKnotTriangleMesh(dims));
    }
    if (kind === "torus") {
      return generateInstancedTorusGeometry(
        sceneNumber(dims && dims.radius, 0.7),
        sceneNumber(dims && dims.tube, 0.3),
        sceneNumber(dims && dims.radialSegments, 32),
        sceneNumber(dims && dims.tubularSegments, 16)
      );
    }

    // Default: box geometry.
    return generateInstancedBoxGeometry(w, h, d);
  }

  function generateInstancedBufferGeometry(vertices) {
    var rawPos = vertices && vertices.positions;
    var count = rawPos && typeof rawPos.length === "number"
      ? Math.min(Math.floor(rawPos.length / 3), Math.max(0, Math.floor(sceneNumber(vertices.count, Math.floor(rawPos.length / 3)))))
      : 0;
    if (count <= 0) {
      return { positions: new Float32Array(0), normals: new Float32Array(0), uvs: new Float32Array(0), tangents: new Float32Array(0), indices: null, vertexCount: 0, indexCount: 0, bounds: null };
    }
    var positions = rawPos instanceof Float32Array && rawPos.length === count * 3
      ? rawPos
      : new Float32Array(count * 3);
    if (positions !== rawPos) {
      for (var pi = 0; pi < count * 3; pi++) positions[pi] = sceneNumber(rawPos[pi], 0);
    }
    var rawIdx = vertices.indices;
    var indices = null;
    if (rawIdx && typeof rawIdx.length === "number" && rawIdx.length >= 3 && rawIdx.length % 3 === 0) {
      var validIdx = true;
      var idxBuf = rawIdx instanceof Uint32Array ? rawIdx : new Uint32Array(rawIdx.length);
      for (var ii = 0; ii < rawIdx.length; ii++) {
        var idxVal = Number(rawIdx[ii]);
        if (!Number.isInteger(idxVal) || idxVal < 0 || idxVal >= count) { validIdx = false; break; }
        if (idxBuf !== rawIdx) idxBuf[ii] = idxVal;
      }
      if (validIdx) indices = idxBuf;
    }
    var rawNorm = vertices.normals;
    var normals = null;
    if (rawNorm && typeof rawNorm.length === "number" && rawNorm.length >= count * 3) {
      normals = rawNorm instanceof Float32Array && rawNorm.length === count * 3 ? rawNorm : new Float32Array(count * 3);
      if (normals !== rawNorm) {
        for (var ni = 0; ni < count * 3; ni++) normals[ni] = sceneNumber(rawNorm[ni], 0);
      }
    } else {
      normals = new Float32Array(count * 3);
      var triCount = indices ? indices.length : Math.floor(count / 3) * 3;
      for (var ti = 0; ti + 2 < triCount; ti += 3) {
        var i0 = indices ? indices[ti] : ti;
        var i1 = indices ? indices[ti + 1] : ti + 1;
        var i2 = indices ? indices[ti + 2] : ti + 2;
        var p0x = positions[i0 * 3], p0y = positions[i0 * 3 + 1], p0z = positions[i0 * 3 + 2];
        var e1x = positions[i1 * 3] - p0x, e1y = positions[i1 * 3 + 1] - p0y, e1z = positions[i1 * 3 + 2] - p0z;
        var e2x = positions[i2 * 3] - p0x, e2y = positions[i2 * 3 + 1] - p0y, e2z = positions[i2 * 3 + 2] - p0z;
        var nx = e1y * e2z - e1z * e2y;
        var ny = e1z * e2x - e1x * e2z;
        var nz = e1x * e2y - e1y * e2x;
        normals[i0 * 3] += nx; normals[i0 * 3 + 1] += ny; normals[i0 * 3 + 2] += nz;
        normals[i1 * 3] += nx; normals[i1 * 3 + 1] += ny; normals[i1 * 3 + 2] += nz;
        normals[i2 * 3] += nx; normals[i2 * 3 + 1] += ny; normals[i2 * 3 + 2] += nz;
      }
      for (var vi = 0; vi < count; vi++) {
        var vn = instancedNormalize3(normals[vi * 3], normals[vi * 3 + 1], normals[vi * 3 + 2]);
        if (vn[0] === 0 && vn[1] === 0 && vn[2] === 0) vn = [0, 1, 0];
        normals[vi * 3] = vn[0]; normals[vi * 3 + 1] = vn[1]; normals[vi * 3 + 2] = vn[2];
      }
    }
    var rawUV = vertices.uvs;
    var uvs = new Float32Array(count * 2);
    if (rawUV && typeof rawUV.length === "number" && rawUV.length >= count * 2) {
      if (rawUV instanceof Float32Array && rawUV.length === count * 2) uvs = rawUV;
      else for (var ui = 0; ui < count * 2; ui++) uvs[ui] = sceneNumber(rawUV[ui], 0);
    }
    var rawTan = vertices.tangents;
    var tangents = null;
    if (rawTan && typeof rawTan.length === "number" && rawTan.length >= count * 4) {
      tangents = rawTan instanceof Float32Array && rawTan.length === count * 4 ? rawTan : new Float32Array(count * 4);
      if (tangents !== rawTan) {
        for (var gi = 0; gi < count * 4; gi++) tangents[gi] = sceneNumber(rawTan[gi], gi % 4 === 3 ? 1 : 0);
      }
    } else {
      tangents = new Float32Array(count * 4);
      for (var ti2 = 0; ti2 < count; ti2++) {
        var bnx = normals[ti2 * 3], bny = normals[ti2 * 3 + 1], bnz = normals[ti2 * 3 + 2];
        var ax = Math.abs(bnx) < 0.8 ? 1 : 0, ay = Math.abs(bnx) < 0.8 ? 0 : 1;
        var tx = ay * bnz, ty = -ax * bnz, tz = ax * bny - ay * bnx;
        var tn = instancedNormalize3(tx, ty, tz);
        tangents[ti2 * 4] = tn[0]; tangents[ti2 * 4 + 1] = tn[1]; tangents[ti2 * 4 + 2] = tn[2]; tangents[ti2 * 4 + 3] = 1;
      }
    }
    var minX = positions[0], minY = positions[1], minZ = positions[2];
    var maxX = minX, maxY = minY, maxZ = minZ;
    for (var bi = 3; bi < count * 3; bi += 3) {
      var bx = positions[bi], by = positions[bi + 1], bz = positions[bi + 2];
      if (bx < minX) minX = bx; if (by < minY) minY = by; if (bz < minZ) minZ = bz;
      if (bx > maxX) maxX = bx; if (by > maxY) maxY = by; if (bz > maxZ) maxZ = bz;
    }
    return {
      positions: positions,
      normals: normals,
      uvs: uvs,
      tangents: tangents,
      indices: indices,
      vertexCount: count,
      indexCount: indices ? indices.length : 0,
      // Authored per-vertex streams, for a custom shader.
      attributes: vertices.attributes || null,
      bounds: { minX: minX, minY: minY, minZ: minZ, maxX: maxX, maxY: maxY, maxZ: maxZ },
    };
  }

  function normalizeInstancedGeometryKind(kind) {
    if (typeof normalizeSceneKind === "function") {
      return normalizeSceneKind(kind);
    }
    var text = typeof kind === "string" ? kind.trim().toLowerCase() : "";
    switch (text) {
      case "cubegeometry":
        return "cube";
      case "boxgeometry":
        return "box";
      case "planegeometry":
      case "quad":
      case "quadgeometry":
        return "plane";
      case "pyramidgeometry":
        return "pyramid";
      case "spheregeometry":
      case "uvsphere":
      case "uvspheregeometry":
        return "sphere";
      case "cylindergeometry":
        return "cylinder";
      case "conegeometry":
        return "cone";
      case "torusgeometry":
        return "torus";
      case "torusknotgeometry":
      case "torus-knot":
        return "torusknot";
      default:
        return text || "box";
    }
  }

  // Generate a unit box with the given dimensions. 36 vertices (12 triangles).
  // Each face has outward normals, [0,1] UVs, and MikkTSpace-compatible tangents.
  function generateInstancedBoxGeometry(w, h, d) {
    var hw = w * 0.5, hh = h * 0.5, hd = d * 0.5;

    // 6 faces × 2 triangles × 3 vertices = 36 vertices.
    // Each face: normal, tangent(vec4), 4 corners → 2 triangles.
    var faces = [
      // +Z face (front)
      { n: [0, 0, 1], t: [1, 0, 0, 1], v: [[-hw,-hh,hd],[hw,-hh,hd],[hw,hh,hd],[-hw,hh,hd]] },
      // -Z face (back)
      { n: [0, 0,-1], t: [-1, 0, 0, 1], v: [[hw,-hh,-hd],[-hw,-hh,-hd],[-hw,hh,-hd],[hw,hh,-hd]] },
      // +X face (right)
      { n: [1, 0, 0], t: [0, 0,-1, 1], v: [[hw,-hh,hd],[hw,-hh,-hd],[hw,hh,-hd],[hw,hh,hd]] },
      // -X face (left)
      { n: [-1, 0, 0], t: [0, 0, 1, 1], v: [[-hw,-hh,-hd],[-hw,-hh,hd],[-hw,hh,hd],[-hw,hh,-hd]] },
      // +Y face (top)
      { n: [0, 1, 0], t: [1, 0, 0, 1], v: [[-hw,hh,hd],[hw,hh,hd],[hw,hh,-hd],[-hw,hh,-hd]] },
      // -Y face (bottom)
      { n: [0,-1, 0], t: [1, 0, 0, 1], v: [[-hw,-hh,-hd],[hw,-hh,-hd],[hw,-hh,hd],[-hw,-hh,hd]] },
    ];

    var quadUVs = [[0,0],[1,0],[1,1],[0,1]];
    var triIndices = [0,1,2, 0,2,3];

    var vertexCount = 36;
    var positions = new Float32Array(vertexCount * 3);
    var normals = new Float32Array(vertexCount * 3);
    var uvs = new Float32Array(vertexCount * 2);
    var tangents = new Float32Array(vertexCount * 4);

    var vi = 0;
    for (var fi = 0; fi < 6; fi++) {
      var face = faces[fi];
      for (var ti = 0; ti < 6; ti++) {
        var ci = triIndices[ti];
        var p = face.v[ci];
        positions[vi * 3]     = p[0];
        positions[vi * 3 + 1] = p[1];
        positions[vi * 3 + 2] = p[2];
        normals[vi * 3]     = face.n[0];
        normals[vi * 3 + 1] = face.n[1];
        normals[vi * 3 + 2] = face.n[2];
        uvs[vi * 2]     = quadUVs[ci][0];
        uvs[vi * 2 + 1] = quadUVs[ci][1];
        tangents[vi * 4]     = face.t[0];
        tangents[vi * 4 + 1] = face.t[1];
        tangents[vi * 4 + 2] = face.t[2];
        tangents[vi * 4 + 3] = face.t[3];
        vi++;
      }
    }

    return { positions: positions, normals: normals, uvs: uvs, tangents: tangents, vertexCount: vertexCount };
  }

  // Generate a plane (quad) with the given width and depth, lying in the XZ plane.
  // 6 vertices (2 triangles), face normal pointing up (+Y).
  function generateInstancedPlaneGeometry(w, d) {
    var hw = w * 0.5, hd = d * 0.5;
    var vertexCount = 6;
    var positions = new Float32Array(vertexCount * 3);
    var normals = new Float32Array(vertexCount * 3);
    var uvs = new Float32Array(vertexCount * 2);
    var tangents = new Float32Array(vertexCount * 4);

    var corners = [[-hw, 0, hd], [hw, 0, hd], [hw, 0, -hd], [-hw, 0, -hd]];
    var cornerUVs = [[0, 0], [1, 0], [1, 1], [0, 1]];
    var triIndices = [0, 1, 2, 0, 2, 3];

    for (var i = 0; i < 6; i++) {
      var ci = triIndices[i];
      var p = corners[ci];
      positions[i * 3] = p[0]; positions[i * 3 + 1] = p[1]; positions[i * 3 + 2] = p[2];
      normals[i * 3] = 0; normals[i * 3 + 1] = 1; normals[i * 3 + 2] = 0;
      uvs[i * 2] = cornerUVs[ci][0]; uvs[i * 2 + 1] = cornerUVs[ci][1];
      tangents[i * 4] = 1; tangents[i * 4 + 1] = 0; tangents[i * 4 + 2] = 0; tangents[i * 4 + 3] = 1;
    }

    return { positions: positions, normals: normals, uvs: uvs, tangents: tangents, vertexCount: vertexCount };
  }

  // Generate a UV sphere with the given radius and segment count.
  function generateInstancedSphereGeometry(radius, segments) {
    var slices = instancedSegmentCount(segments, 32, 3, 256);
    var rings = Math.max(2, Math.floor(slices / 2));

    // Count: each ring-slice quad = 2 triangles = 6 vertices,
    // except the top and bottom caps which are single triangles.
    var vertexCount = rings * slices * 6;
    var positions = new Float32Array(vertexCount * 3);
    var normals = new Float32Array(vertexCount * 3);
    var uvs = new Float32Array(vertexCount * 2);
    var tangents = new Float32Array(vertexCount * 4);
    var vi = 0;

    function spherePoint(ring, slice) {
      var phi = (ring / rings) * Math.PI;
      var theta = (slice / slices) * Math.PI * 2;
      var sp = Math.sin(phi);
      var nx = sp * Math.cos(theta);
      var ny = Math.cos(phi);
      var nz = sp * Math.sin(theta);
      return {
        px: nx * radius, py: ny * radius, pz: nz * radius,
        nx: nx, ny: ny, nz: nz,
        u: slice / slices, v: ring / rings,
        tx: -Math.sin(theta), ty: 0, tz: Math.cos(theta),
      };
    }

    function pushVert(pt) {
      positions[vi * 3] = pt.px; positions[vi * 3 + 1] = pt.py; positions[vi * 3 + 2] = pt.pz;
      normals[vi * 3] = pt.nx; normals[vi * 3 + 1] = pt.ny; normals[vi * 3 + 2] = pt.nz;
      uvs[vi * 2] = pt.u; uvs[vi * 2 + 1] = pt.v;
      tangents[vi * 4] = pt.tx; tangents[vi * 4 + 1] = pt.ty; tangents[vi * 4 + 2] = pt.tz; tangents[vi * 4 + 3] = 1;
      vi++;
    }

    for (var r = 0; r < rings; r++) {
      for (var s = 0; s < slices; s++) {
        var a = spherePoint(r, s);
        var b = spherePoint(r, s + 1);
        var c = spherePoint(r + 1, s + 1);
        var dd = spherePoint(r + 1, s);
        pushVert(a); pushVert(b); pushVert(c);
        pushVert(a); pushVert(c); pushVert(dd);
      }
    }

    return { positions: positions, normals: normals, uvs: uvs, tangents: tangents, vertexCount: vi };
  }

  function instancedSegmentCount(value, fallback, minValue, maxValue) {
    var count = Math.round(sceneNumber(value, fallback));
    return Math.max(minValue, Math.min(maxValue, count));
  }

  function instancedPositiveNumber(value, fallback) {
    var number = sceneNumber(value, fallback);
    return number > 0 ? number : fallback;
  }

  function instancedNormalize3(x, y, z) {
    var length = Math.sqrt(x * x + y * y + z * z);
    if (!Number.isFinite(length) || length <= 0.000001) {
      return [0, 1, 0];
    }
    return [x / length, y / length, z / length];
  }

  function instancedTriangleNormal(a, b, c) {
    var abx = b[0] - a[0];
    var aby = b[1] - a[1];
    var abz = b[2] - a[2];
    var acx = c[0] - a[0];
    var acy = c[1] - a[1];
    var acz = c[2] - a[2];
    return instancedNormalize3(
      aby * acz - abz * acy,
      abz * acx - abx * acz,
      abx * acy - aby * acx
    );
  }

  function createInstancedGeometryWriter(vertexCount) {
    var positions = new Float32Array(vertexCount * 3);
    var normals = new Float32Array(vertexCount * 3);
    var uvs = new Float32Array(vertexCount * 2);
    var tangents = new Float32Array(vertexCount * 4);
    var vi = 0;
    function push(position, normal, uv, tangent) {
      positions[vi * 3] = position[0];
      positions[vi * 3 + 1] = position[1];
      positions[vi * 3 + 2] = position[2];
      normals[vi * 3] = normal[0];
      normals[vi * 3 + 1] = normal[1];
      normals[vi * 3 + 2] = normal[2];
      uvs[vi * 2] = uv[0];
      uvs[vi * 2 + 1] = uv[1];
      tangents[vi * 4] = tangent[0];
      tangents[vi * 4 + 1] = tangent[1];
      tangents[vi * 4 + 2] = tangent[2];
      tangents[vi * 4 + 3] = tangent[3];
      vi++;
    }
    function build() {
      return {
        positions: vi * 3 === positions.length ? positions : positions.subarray(0, vi * 3),
        normals: vi * 3 === normals.length ? normals : normals.subarray(0, vi * 3),
        uvs: vi * 2 === uvs.length ? uvs : uvs.subarray(0, vi * 2),
        tangents: vi * 4 === tangents.length ? tangents : tangents.subarray(0, vi * 4),
        vertexCount: vi,
      };
    }
    return { push: push, build: build };
  }

  function pushInstancedFlatTri(writer, p0, p1, p2, uv0, uv1, uv2) {
    var normal = instancedTriangleNormal(p0, p1, p2);
    var tangent3 = instancedNormalize3(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
    var tangent = [tangent3[0], tangent3[1], tangent3[2], 1];
    writer.push(p0, normal, uv0, tangent);
    writer.push(p1, normal, uv1, tangent);
    writer.push(p2, normal, uv2, tangent);
  }

  function generateInstancedPyramidGeometry(w, h, d) {
    var hw = instancedPositiveNumber(w, 1) * 0.5;
    var hh = instancedPositiveNumber(h, 1) * 0.5;
    var hd = instancedPositiveNumber(d, 1) * 0.5;
    var base = [[-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd]];
    var apex = [0, hh, 0];
    var writer = createInstancedGeometryWriter(18);

    pushInstancedFlatTri(writer, base[0], base[1], base[2], [0, 0], [1, 0], [1, 1]);
    pushInstancedFlatTri(writer, base[0], base[2], base[3], [0, 0], [1, 1], [0, 1]);
    for (var i = 0; i < 4; i++) {
      pushInstancedFlatTri(writer, base[i], apex, base[(i + 1) % 4], [0, 1], [0.5, 0], [1, 1]);
    }
    return writer.build();
  }

  function generateInstancedCylinderGeometry(radiusTop, radiusBottom, height, segments) {
    var rt = Math.max(0, sceneNumber(radiusTop, 0.5));
    var rb = Math.max(0, sceneNumber(radiusBottom, 0.5));
    var h = instancedPositiveNumber(height, 1);
    if (rt === 0 && rb === 0) {
      rb = 0.5;
    }
    var count = instancedSegmentCount(segments, 32, 3, 256);
    var vertsPerSegment = (rt > 0 && rb > 0 ? 6 : 3) + (rb > 0 ? 3 : 0) + (rt > 0 ? 3 : 0);
    var writer = createInstancedGeometryWriter(count * vertsPerSegment);
    var halfH = h * 0.5;
    var slopeY = (rb - rt) / h;

    for (var i = 0; i < count; i++) {
      var u0 = i / count;
      var u1 = (i + 1) / count;
      var th0 = (Math.PI * 2 * i) / count;
      var th1 = (Math.PI * 2 * (i + 1)) / count;
      var c0 = Math.cos(th0);
      var s0 = Math.sin(th0);
      var c1 = Math.cos(th1);
      var s1 = Math.sin(th1);
      var n0 = instancedNormalize3(c0, slopeY, s0);
      var n1 = instancedNormalize3(c1, slopeY, s1);
      var t0 = [-s0, 0, c0, 1];
      var t1 = [-s1, 0, c1, 1];
      var b0 = [rb * c0, -halfH, rb * s0];
      var b1 = [rb * c1, -halfH, rb * s1];
      var top0 = [rt * c0, halfH, rt * s0];
      var top1 = [rt * c1, halfH, rt * s1];

      if (rb > 0 && rt > 0) {
        writer.push(b0, n0, [u0, 1], t0);
        writer.push(top1, n1, [u1, 0], t1);
        writer.push(b1, n1, [u1, 1], t1);
        writer.push(b0, n0, [u0, 1], t0);
        writer.push(top0, n0, [u0, 0], t0);
        writer.push(top1, n1, [u1, 0], t1);
      } else if (rt === 0) {
        writer.push(b0, n0, [u0, 1], t0);
        writer.push(top1, n1, [u1, 0], t1);
        writer.push(b1, n1, [u1, 1], t1);
      } else {
        writer.push(b0, n0, [u0, 1], t0);
        writer.push(top0, n0, [u0, 0], t0);
        writer.push(top1, n1, [u1, 0], t1);
      }

      if (rb > 0) {
        writer.push([0, -halfH, 0], [0, -1, 0], [0.5, 0.5], [1, 0, 0, 1]);
        writer.push(b0, [0, -1, 0], [0.5 + c0 * 0.5, 0.5 + s0 * 0.5], [1, 0, 0, 1]);
        writer.push(b1, [0, -1, 0], [0.5 + c1 * 0.5, 0.5 + s1 * 0.5], [1, 0, 0, 1]);
      }
      if (rt > 0) {
        writer.push([0, halfH, 0], [0, 1, 0], [0.5, 0.5], [1, 0, 0, 1]);
        writer.push(top1, [0, 1, 0], [0.5 + c1 * 0.5, 0.5 + s1 * 0.5], [1, 0, 0, 1]);
        writer.push(top0, [0, 1, 0], [0.5 + c0 * 0.5, 0.5 + s0 * 0.5], [1, 0, 0, 1]);
      }
    }
    return writer.build();
  }

  function generateInstancedTorusGeometry(radius, tube, radialSegments, tubularSegments) {
    var major = instancedPositiveNumber(radius, 0.7);
    var minor = instancedPositiveNumber(tube, 0.3);
    var radial = instancedSegmentCount(radialSegments, 32, 3, 256);
    var tubular = instancedSegmentCount(tubularSegments, 16, 3, 128);
    var writer = createInstancedGeometryWriter(radial * tubular * 6);

    function vertexAt(i, j) {
      var u = (Math.PI * 2 * i) / radial;
      var v = (Math.PI * 2 * j) / tubular;
      var cu = Math.cos(u);
      var su = Math.sin(u);
      var cv = Math.cos(v);
      var sv = Math.sin(v);
      var r = major + minor * cv;
      return {
        position: [r * cu, minor * sv, r * su],
        normal: instancedNormalize3(cv * cu, sv, cv * su),
        uv: [i / radial, j / tubular],
        tangent: [-su, 0, cu, 1],
      };
    }

    function pushTorusVertex(v) {
      writer.push(v.position, v.normal, v.uv, v.tangent);
    }

    for (var i = 0; i < radial; i++) {
      for (var j = 0; j < tubular; j++) {
        var a = vertexAt(i, j);
        var b = vertexAt(i, j + 1);
        var c = vertexAt(i + 1, j);
        var dd = vertexAt(i + 1, j + 1);
        pushTorusVertex(a);
        pushTorusVertex(b);
        pushTorusVertex(c);
        pushTorusVertex(c);
        pushTorusVertex(b);
        pushTorusVertex(dd);
      }
    }
    return writer.build();
  }

  // Shared scratch for number → u32 bit reinterpretation used by the light
  // hash. Allocated once at module level; safe because the hash function
  // is called synchronously per upload and never recursively.
  var _scenePBRLightsHashBuf = new ArrayBuffer(4);

  var _scenePBRLightsHashFloat = new Float32Array(_scenePBRLightsHashBuf);

  var _scenePBRLightsHashInt = new Uint32Array(_scenePBRLightsHashBuf);

  function scenePBRLightsHashNumber(h, n) {
    _scenePBRLightsHashFloat[0] = (typeof n === "number" && n === n) ? n : 0;
    // Mix the sign into the low half. Otherwise two sign changes cancel
    // because multiplication by an odd number preserves the high-bit flip.
    var bits = _scenePBRLightsHashInt[0];
    return Math.imul(h ^ bits ^ (bits >>> 16), 16777619) >>> 0;
  }

  function scenePBRLightsHashString(h, s) {
    var str = (typeof s === "string") ? s : "";
    var len = str.length;
    for (var i = 0; i < len; i++) {
      h = Math.imul((h ^ str.charCodeAt(i)) >>> 0, 16777619) >>> 0;
    }
    // Length-delimit to distinguish "ab" + "c" from "a" + "bc".
    return Math.imul((h ^ (len + 1)) >>> 0, 16777619) >>> 0;
  }

  // Three-band, real SH in world space. Convolve with the diffuse cosine
  // kernel and divide by pi here. Each fragment then needs just two RGB
  // dot-product groups and the x²-y² term, regardless of the probe count.
  function scenePackProbeSH(out, lights, count, physical) {
    if (out) out.fill(0);
    for (var i = 0; i < count; i++) {
      var light = lights[i], c = light && light.coefficients;
      if (!Array.isArray(c) || !c.length || String(light.kind).toLowerCase() !== "light-probe") continue;
      if (!out) out = new Float32Array(28);
      var tint = sceneColorRGBA(light.color, [1, 1, 1, 1]);
      for (var j = 0; j < 3; j++) {
        var v = tint[j], k = "xyz"[j], a = 4 * j;
        if (physical) v = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        var gain = v * sceneNumber(light.intensity, 1);
        var l1 = gain * 0.325735008, l2 = gain * 0.273137108;
        var z2 = sceneNumber(c[6]?.[k], 0) * gain * 0.078847891;
        out[a] += sceneNumber(c[3]?.[k], 0) * l1;
        out[a+1] += sceneNumber(c[1]?.[k], 0) * l1;
        out[a+2] += sceneNumber(c[2]?.[k], 0) * l1;
        out[a+3] += sceneNumber(c[0]?.[k], 0) * gain * 0.282094792 - z2;
        out[a+12] += sceneNumber(c[4]?.[k], 0) * l2;
        out[a+13] += sceneNumber(c[5]?.[k], 0) * l2;
        out[a+14] += 3 * z2;
        out[a+15] += sceneNumber(c[7]?.[k], 0) * l2;
        out[24+j] += sceneNumber(c[8]?.[k], 0) * gain * 0.136568554;
      }
      // WebGL has eight light slots. WebGPU keeps the flag per light and
      // only tests this component for the presence of any coefficients.
      out[27] |= 1 << (i & 7);
    }
    return out;
  }

  // Cache per-light hashes for the common point and directional lights.
  // A probe also includes its first nine nested RGB coefficients.

  function hashLightContent(l) {
    if (!l) return 0;
    var h = 2166136261;
    h = scenePBRLightsHashString(h, l.kind);
    h = scenePBRLightsHashNumber(h, sceneNumber(l.x, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.y, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.z, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.directionX, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.directionY, -1));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.directionZ, 0));
    h = scenePBRLightsHashString(h, l.color);
    h = scenePBRLightsHashNumber(h, sceneNumber(l.intensity, 1));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.range, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.decay, 2));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.angle, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.penumbra, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.width, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.height, 0));
    h = scenePBRLightsHashString(h, l.groundColor);
    h = scenePBRLightsHashNumber(h, sceneNumber(l.shadowBias, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.shadowSize, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.shadowCascades, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(l.shadowSoftness, 0));
    if (Array.isArray(l.coefficients) && l.coefficients.length) {
      for (var i = 0; i < Math.min(l.coefficients.length, 9); i++) {
        var c = l.coefficients[i];
        h = scenePBRLightsHashNumber(h, c?.x);
        h = scenePBRLightsHashNumber(h, c?.y);
        h = scenePBRLightsHashNumber(h, c?.z);
      }
    }
    return h;
  }

  // hashEnvironmentContent is the env-side counterpart to hashLightContent.
  // Called from normalizeSceneEnvironment and sceneResolveLightingEnvironment
  // whenever the environment is normalized so the cached sub-hash travels
  // with the environment object downstream.
  function hashEnvironmentContent(env) {
    if (!env) return 0;
    var h = 2166136261;
    h = scenePBRLightsHashString(h, env.ambientColor);
    h = scenePBRLightsHashNumber(h, sceneNumber(env.ambientIntensity, 0));
    h = scenePBRLightsHashString(h, env.skyColor);
    h = scenePBRLightsHashNumber(h, sceneNumber(env.skyIntensity, 0));
    h = scenePBRLightsHashString(h, env.groundColor);
    h = scenePBRLightsHashNumber(h, sceneNumber(env.groundIntensity, 0));
    h = scenePBRLightsHashString(h, env.envMap);
    h = scenePBRLightsHashNumber(h, sceneNumber(env.envIntensity, 1));
    h = scenePBRLightsHashNumber(h, sceneNumber(env.envRotation, 0));
    h = scenePBRLightsHashNumber(h, sceneNumber(env.fogDensity, 0));
    h = scenePBRLightsHashString(h, env.fogColor);
    h = scenePBRLightsHashString(h, env.lightModel);
    return h;
  }

  // Overlay objects (scene.Mesh.Overlay, scene.InstancedMesh.Overlay) draw in
  // their own phase after the opaque, alpha and additive passes and before
  // post-processing. "always" skips the depth test; "bias" keeps it and pulls
  // the object toward the camera by SCENE_OVERLAY_BIAS. Neither writes depth.
  // Both backends read the same bias so they agree on what "slightly
  // occluding" means: units are depth-buffer steps (2^-24 for a 24-bit buffer).
  const SCENE_OVERLAY_BIAS = { slope: -2, units: -2000 };
  function sceneOverlayBias(obj) {
    if (obj && typeof obj === "object" && obj.overlayBias && typeof obj.overlayBias === "object") {
      return sceneNormalizeOverlayBias("bias", obj.overlayBias) || SCENE_OVERLAY_BIAS;
    }
    return SCENE_OVERLAY_BIAS;
  }

  // WebGPU carries the overlay mode in the pipeline depth argument: the mode
  // for an overlay object (with optional custom bias suffix), or the ordinary
  // depth-write boolean otherwise.
  /** @param {*} obj @param {*} depthWrite */
  function sceneOverlayDepthState(obj, depthWrite) {
    const mode = sceneOverlayMode(obj);
    if (mode !== "bias") return mode || depthWrite;
    const bias = sceneOverlayBias(obj);
    if (bias.slope === SCENE_OVERLAY_BIAS.slope && bias.units === SCENE_OVERLAY_BIAS.units) return "bias";
    return "bias:" + bias.slope + ":" + bias.units;
  }

  // True when a batch belongs to the pass being drawn. `only`, when set, names
  // the single overlay batch the overlay driver is drawing right now.
  /** @param {*} mesh @param {*} material @param {*} renderPass @param {*} only */
  function sceneInstancedPassMatches(mesh, material, renderPass, only) {
    return scenePBRObjectRenderPass(mesh, material) === renderPass && (!only || only === mesh);
  }

  /** @param {*} a @param {*} b */
  function sceneOverlayCompare(a, b) {
    return a.order - b.order || a.group - b.group || a.index - b.index;
  }

  // Orders overlay meshes and overlay instanced batches into draw steps.
  // Authored OverlayOrder wins; at a tie meshes draw before batches, then
  // authored order. Neighbouring meshes with the same blend, depth mode and
  // bias share one step so they still draw as a single list. Returns a shared
  // empty array when nothing overlays, so ordinary frames allocate nothing.
  /** @param {*} meshes @param {*} instanced @param {*} materials */
  function sceneOverlaySteps(meshes, instanced, materials) {
    const entries = [];
    const add = function(list, group) {
      for (let index = 0; list && index < list.length; index += 1) {
        const object = list[index];
        if (sceneOverlayMode(object)) entries.push({ object, group, index, order: sceneNumber(object.overlayOrder, 0) });
      }
    };
    add(meshes, 0);
    add(instanced, 1);
    if (entries.length === 0) return SCENE_OVERLAY_NO_STEPS;
    entries.sort(sceneOverlayCompare);
    const steps = [];
    for (const entry of entries) {
      const object = entry.object;
      const blend = scenePBRObjectBlendPass(object, (materials || [])[object.materialIndex] || null);
      const mode = sceneOverlayMode(object);
      const bias = mode === "bias" ? sceneOverlayBias(object) : null;
      const biasKey = bias ? bias.slope + ":" + bias.units : "";
      const last = steps[steps.length - 1];
      if (entry.group === 0 && last && last.objects && last.blend === blend && last.mode === mode && last.biasKey === biasKey) last.objects.push(object);
      else steps.push(entry.group === 0 ? { blend, mode, bias, biasKey, objects: [object] } : { blend, mode, bias, biasKey, mesh: object });
    }
    return steps;
  }
  const SCENE_OVERLAY_NO_STEPS = [];

  // Determine the render pass for an object given its material. Overlay
  // objects route to the "overlay" phase; scenePBRObjectBlendPass still says
  // how they blend.
  function scenePBRObjectRenderPass(obj, material) {
    return sceneOverlayMode(obj) ? "overlay" : scenePBRObjectBlendPass(obj, material);
  }

  function scenePBRObjectBlendPass(obj, material) {
    if (sceneTransmissionMaterial(material)) return "alpha";
    // Derived object passes are cached defaults; after CSS substitution the
    // effective material must be allowed to choose the route again.
    if (obj && obj._renderPassDerived !== true &&
        typeof obj.renderPass === "string" && obj.renderPass) {
      const pass = obj.renderPass.toLowerCase();
      if (pass === "alpha" || pass === "additive" || pass === "opaque") {
        return pass;
      }
    }
    if (material && (material._renderPassDerived === true ||
        material._blendModeDerived === true)) {
      return sceneMaterialRenderPass(material);
    }
    if (material && typeof material.renderPass === "string" && material.renderPass) {
      const pass = material.renderPass.toLowerCase();
      if (pass === "alpha" || pass === "additive" || pass === "opaque") {
        return pass;
      }
    }
    // Authored blend choices remain authoritative. Built-in masked materials
    // otherwise use the opaque/depth-writing route and discard in-shader.
    const materialBlend = material && typeof material.blendMode === "string"
      ? material.blendMode.toLowerCase() : "";
    if (materialBlend === "additive") return "additive";
    if (materialBlend === "alpha") return "alpha";
    if (sceneMaterialMaskOpaqueRouting(material)) return "opaque";
    // If material opacity < 1, default to alpha pass.
    if (material && sceneNumber(material.opacity, 1) < 1) {
      return "alpha";
    }
    return "opaque";
  }

  // Depth-based sort comparator for translucent objects (back-to-front).
  function scenePBRDepthSort(a, b) {
    const da = sceneNumber(a && a.depthCenter, 0);
    const db = sceneNumber(b && b.depthCenter, 0);
    if (da !== db) {
      return db - da;
    }
    return String(a && a.id || "").localeCompare(String(b && b.id || ""));
  }

  // Built-in PBR transmission is a separate draw phase; authored shader hooks
  // keep control of their own shading and passes.
  /** @param {*} mat */
  function sceneTransmissionMaterial(mat) {
    const surfaceHook = typeof sceneMaterialIsSelenaSurface === "function" && sceneMaterialIsSelenaSurface(mat);
    // A surface hook decides transmission itself, whatever the record says.
    if (surfaceHook && mat.shaderLayout.surface.transmits !== undefined) return !mat.unlit && mat.shaderLayout.surface.transmits === true;
    return Boolean(mat && !mat.unlit && mat.kind !== "flat" && ((mat.kind !== "custom" && mat.kind !== "selena" && !mat.customFragment && !mat.customFragmentWGSL) || surfaceHook) &&
      sceneNumber(mat.transmission, 0) > 0 && sceneNumber(mat.metalness, 0) < 1);
  }

  /** @param {*} bundle */
  function sceneTransmissionPresent(bundle) {
    return Array.isArray(bundle.materials) && bundle.materials.some(sceneTransmissionMaterial);
  }

  /** @param {*} object @param {*} mat @param {*} defaultWrite */
  function sceneTransmissionDepthWrite(object, mat, defaultWrite) {
    if (sceneOverlayMode(object)) return false;
    if (object && typeof object.depthWrite === "boolean") return object.depthWrite;
    // Opaque glass must depth-test its own facets after the background capture.
    return defaultWrite || sceneTransmissionMaterial(mat) && sceneNumber(mat.opacity, 1) >= 1;
  }

  /** @param {*} frameMeta @param {*} mount */
  function sceneTransmissionSettings(frameMeta, mount) {
    var tier = frameMeta && frameMeta.qualityProfile && frameMeta.qualityProfile.tier || frameMeta && frameMeta.qualityTier || "full";
    if (mount && mount.getAttribute && mount.getAttribute("data-gosx-scene3d-quality-ladder") === "true") {
      var rung = Number(mount.getAttribute("data-gosx-scene3d-quality-rung"));
      tier = rung === 0 ? "constrained" : rung === 1 ? "balanced" : "full";
    }
    var low = tier === "constrained" || tier === "low" || tier === "minimal" || tier === "survival";
    return { tier: tier, screen: !low, levels: tier === "balanced" || tier === "medium" ? 5 : 9 };
  }

  // A chain with one of these ends the linear light by itself: a tone curve, or
  // an author's shader, which gets linear light by contract. In every other
  // chain the frame draws display colors, as it does without effects.
  /** @param {*} effects */
  function sceneFrameLinear(effects) {
    return effects.some(e => e.enabled !== false && (e.kind === "toneMapping" || e.kind === "customPost" || (e.kind === "atmosphere" && !!e.agx)));
  }

  // The effect chain with the environment's tone curve in it, when it has none
  // of its own. The curve comes before the effects at the end that work on
  // display colors. With a bundle, a chain gets it only if an effect in it needs
  // linear light: sceneNeedsLight. Without one, the caller's pass needs it.
  /** @param {*} effects @param {*} environment @param {*} [bundle] */
  function sceneTransmissionEffects(effects, environment, bundle) {
    if (sceneFrameLinear(effects)) return effects;
    var env = environment || {}, at = effects.length;
    while (at > 0 && (["fxaa", "smaa", "sharpen", "vignette", "colorGrade"].includes(effects[at - 1].kind) || effects[at - 1].grain)) at--;
    if (bundle && !(effects.length && sceneNeedsLight(effects.slice(0, at), bundle))) return effects;
    return effects.slice(0, at).concat({ kind: "toneMapping", mode: env.toneMapping || "aces", exposure: sceneNumber(env.exposure, 1), implicit: true }, effects.slice(at));
  }

  // Bloom and the effects like it work on light brighter than the screen can
  // show. They need linear light only for lit content, and not on a background
  // near white: its light value would be so high that the edges in front of it
  // lose their antialiasing, and a glow hardly shows there.
  /** @param {*} effects @param {*} bundle */
  function sceneNeedsLight(effects, bundle) {
    var env = bundle.environment || {}, optics = env.optics;
    if (!sceneDrawsLight(bundle)) return false;
    // Lens glare and automatic exposure read the light of the scene.
    if (optics && optics.enabled === true && optics.glare === true || env.autoExposure && env.autoExposure.enabled !== false) return true;
    var light = effects.filter(e => e.enabled !== false && e.kind !== "taa" && e.kind !== "wboit");
    return light.some(e => !["bloom", "dof", "ssao", "gtao", "ssr", "contactShadows", "motionBlur"].includes(e.kind)) ||
      light.length > 0 && (!!env.sky || Math.max.apply(null, sceneRenderBackground(bundle.background).slice(0, 3)) < 0.9);
  }

  // sceneDrawsLight reports whether the frame holds content that writes linear light.
  /** @param {*} bundle */
  function sceneDrawsLight(bundle) {
    var env = bundle.environment || {};
    return !!(bundle.meshObjects?.length || bundle.instancedMeshes?.length || bundle.waterSystems?.length || bundle.deformables?.length ||
      env.sky || env.ocean || env.terrain || env.clouds || env.foliage || env.gpuDriven || env.planarReflector);
  }

  // The implicit output transform must leave an authored flat background
  // unchanged. Invert its curve for the clear value; keep alpha untouched.
  /** @param {*} background @param {*} [effect] */
  function sceneRenderBackground(background, effect) {
    var bg = typeof background === "string" && background.trim().toLowerCase() === "transparent" ? [0, 0, 0, 0] : sceneColorRGBA(background, [0.03, 0.08, 0.12, 1]);
    if (!effect) return bg;
    var mode = typeof effect.mode === "string" && effect.mode.trim().toLowerCase(), filmic = mode === "filmic";
    var c = filmic ? [6.2, 0.5, 6.2, 1.7, 0.06] : mode === "reinhard" ? [0, 1, 0, 1, 1] : mode === "none" || mode === "linear" ? [0, 1, 0, 0, 1] : [2.51, 0.03, 2.43, 0.59, 0.14];
    return bg.map(function(value, index) {
      if (index === 3) return value;
      var y = filmic ? value : sceneDecodeSRGB(value), a = c[0] - c[2] * y, b = c[1] - c[3] * y;
      var x = 2 * c[4] * y / Math.max(1e-6, Math.sqrt(b * b + 4 * a * c[4] * y) + b);
      return sceneClamp((x + (filmic ? 0.004 : 0)) / Math.max(1e-6, sceneNumber(effect.exposure, 1)), 0, 65504);
    });
  }

  /** @param {*} mount @param {*} state */
  function sceneTransmissionPublish(mount, state) {
    if (mount && mount.getAttribute("data-gosx-scene3d-transmission") !== state) mount.setAttribute("data-gosx-scene3d-transmission", state);
  }

// Both backends share the same first six slots. Reuse idle linear
  // samplers, keeping packed ORM and parallax within WebGPU's baseline.
  // The material's own descriptors and the cached base layout stay intact.
  function sceneReliefBindings(mat, base, hasAO) {
    const desc = mat.textureDescriptors;
    const packed = !!(mat.ormMap || desc?.orm?.uri);
    const height = !!(mat.heightMap || desc?.height?.uri);
    const scale = Number.isFinite(mat.parallaxScale) ? Math.min(0.15, Math.max(0, mat.parallaxScale)) : 0;
    if (!packed && (!height || !scale)) return null;
    const maps = base.slice();
    function data(i, slot) {
      maps[i] = Object.assign({}, base[i], { prop: slot + "Map", descriptor: slot, role: "data", colorSpace: "linear" });
    }
    let source = 0;
    if (packed) {
      data(2, "orm");
      // A missing entry binds a neutral placeholder and clears the old
      // material's flag. No URL lookup or sample occurs for these slots.
      maps[3] = maps[5] = null;
    }
    if (scale && height) {
      for (const i of [3, 2, 5, 4, 1]) {
        const slot = maps[i];
        if (i === 5 && !hasAO) continue;
        if (!slot || !(mat[slot.prop] || desc?.[slot.descriptor]?.uri)) {
          data(i, "height");
          source = i === 1 ? 6 : i;
          break;
        }
      }
      // A fully textured surface can still use the optical-map atlas.
      if (!source) source = 7;
    } else if (scale && packed) {
      source = 1; // alpha of ORM
    }
    return { maps, packed, source, scale };
  }
