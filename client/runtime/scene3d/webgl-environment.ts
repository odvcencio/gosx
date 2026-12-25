  // Image-based lighting, sky and environment textures for WebGL2.
  var SCENE_IBL_BRDF_MODEL = "ggx-split-sum/smith-schlick-k=alpha-over-2/schlick-fresnel";
  var scenePBRIBLWarnings = new Set();

  function scenePBRWarnIBLOnce(code: any, detail: any) {
    var key = code + ":" + detail;
    if (scenePBRIBLWarnings.has(key)) return;
    scenePBRIBLWarnings.add(key);
    try {
      console.warn("[gosx] IBL " + code + ": " + detail);
    } catch (_error) {}
  }

  function scenePBRIBLProductDescriptor(ibl: any, name: any, role: any, view: any, format: any) {
    var source = ibl && ibl[name] && typeof ibl[name] === "object" ? ibl[name] : null;
    if (!source || typeof source.uri !== "string" || !source.uri.trim()) return null;
    var descriptor = scenePBRTextureDescriptor(source, source.uri, role, "linear");
    if (descriptor.role !== role || descriptor.colorSpace !== "linear" || descriptor.view !== view) {
      return null;
    }
    if (format && descriptor.format && descriptor.format !== format) return null;
    return descriptor;
  }

  function scenePBRIBLRecordValid(record: any, descriptor: any, brdfModel: any) {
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

  function scenePBRIBLRoughnessMappingValid(ibl: any, mipLevels: any) {
    var mapping = ibl && Array.isArray(ibl.roughnessPerLevel) ? ibl.roughnessPerLevel : [];
    if (mipLevels <= 0 || mapping.length !== mipLevels) return false;
    for (var i = 0; i < mapping.length; i++) {
      var expected = mipLevels <= 1 ? 0 : i / (mipLevels - 1);
      if (!Number.isFinite(mapping[i]) || Math.abs(mapping[i] - expected) > 0.000001) return false;
    }
    return true;
  }

  function sceneWebGLSelenaEnvironmentSlot(material: any, texture: any) {
    const values = material && material.customUniforms;
    let ref = values && texture && values[texture.name];
    if (ref && typeof ref === "object") ref = ref.resource || ref.ref || ref.sceneResource;
    const slot = typeof ref === "string" && ref.trim().startsWith("gosx:environment:") ? ref.trim().slice(17) : "";
    if (slot === "brdf-lut" && texture.dimension !== "cube") return slot;
    if ((slot === "radiance" || slot === "irradiance") && texture.dimension === "cube") return slot;
    return "";
  }

  function scenePBRPlaceholderCube(gl: any, textureCache: any) {
    var key = "\u0000gosx-ibl-placeholder-cube";
    if (textureCache.has(key)) return textureCache.get(key);
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, texture);
    var pixel = new Uint8Array([0, 0, 0, 255]);
    for (var face = 0; face < 6; face++) {
      gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }
    scenePBRTextureParameters(gl, gl.LINEAR, gl.CLAMP_TO_EDGE, gl.TEXTURE_CUBE_MAP);
    var record = { texture: texture, target: gl.TEXTURE_CUBE_MAP, loaded: true, placeholder: true };
    textureCache.set(key, record);
    return record;
  }

  function scenePBRPublishEnvironmentIBL(textureCache: any, env: any, radiance: any, irradiance: any, brdf: any, mipLevels: any, status: any) {
    status.active = true;
    status.state = "active";
    status.radianceMipLevels = mipLevels;
    textureCache._gosxSelenaEnvironment = {
      radiance, irradiance, "brdf-lut": brdf,
      info: [1, Math.max(0, sceneNumber(env.envIntensity, 1)), sceneNumber(env.envRotation, 0), mipLevels - 1],
    };
  }

  function scenePBRBindPlaceholderIBL(gl: any, uniforms: any, textureCache: any, shadowSlots: any, shadowLightIndices: any, maxUnits: number) {
    // An active samplerCube may not alias a sampler2D unit in WebGL even when
    // a branch flag is false. Assign both cube samplers to a real black cube
    // on a dedicated unit before considering authored products.
    var safeLayout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, { ibl: { radiance: {}, irradiance: {}, brdfLUT: {} } }, maxUnits);
    if (safeLayout && safeLayout.ibl) {
      var cubePlaceholder = scenePBRPlaceholderCube(gl, textureCache);
      scenePBRBindTexture(gl, safeLayout.ibl.radiance, cubePlaceholder.texture, gl.TEXTURE_CUBE_MAP);
      gl.uniform1i(uniforms.iblIrradiance, safeLayout.ibl.radiance);
      gl.uniform1i(uniforms.iblRadiance, safeLayout.ibl.radiance);
    }
  }

  function scenePBREnvironmentTextureReady(record: any) {
    return Boolean(record && record.texture && record.loaded && !record.failed);
  }

  function scenePBRUploadEnvironmentMap(gl: any, uniforms: any, environment: any, textureCache: any, shadowSlots: any, shadowLightIndices: any) {

    var env = environment || {};
    var ibl = env.ibl && typeof env.ibl === "object" ? env.ibl : null;
    var envMap = typeof env.envMap === "string" ? env.envMap.trim() : "";
    var hdrIBLAvailable = scenePBRHDRIBLAvailable(gl, Boolean(uniforms.detail));
    var maxUnits = scenePBRMaxTextureUnits(gl);
    var layout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, env, maxUnits);
    var unit = layout && layout.ibl ? layout.ibl.brdfLUT : null;
    if (hdrIBLAvailable) scenePBRBindPlaceholderIBL(gl, uniforms, textureCache, shadowSlots, shadowLightIndices, maxUnits);
    textureCache._gosxSelenaEnvironment = null;
    var hasIBLDescriptor = Boolean(ibl);
    var iblStatus = {
      requested: hasIBLDescriptor,
      active: false,
      state: hasIBLDescriptor ? "validating" : "not-requested",
      reason: "",
      radianceMipLevels: 0,
    };
    gl.uniform1i(uniforms.envMap, Number(unit));
    gl.uniform1i(uniforms.iblBRDFLUT, Number(unit));
    uniforms._uboEnv = { hasIBL: 0, iblRadianceMaxLod: 0, hasEnvMap: 0, envIntensity: 0, envRotation: 0, envMapMaxLod: 0 };
    if (!uniforms._hasFrameUBO) { gl.uniform1i(uniforms.hasIBL, 0); gl.uniform1f(uniforms.iblRadianceMaxLod, 0); }

    if (hasIBLDescriptor) {
      var radianceDescriptor = scenePBRIBLProductDescriptor(ibl, "radiance", "environment-radiance", "cube", "rgba16f");
      var irradianceDescriptor = scenePBRIBLProductDescriptor(ibl, "irradiance", "environment-irradiance", "cube", "rgba16f");
      var brdfDescriptor = scenePBRIBLProductDescriptor(ibl, "brdfLUT", "brdf-lut", "2d", "rg16f");
      var model = typeof ibl.brdfModel === "string" ? ibl.brdfModel.trim() : "";
      if (!hdrIBLAvailable) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "fragment-texture-units<" + scenePBRHDRIBLTextureMinimum(Boolean(uniforms.detail));
      } else if (!radianceDescriptor || !irradianceDescriptor || !brdfDescriptor) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "descriptor-role-color-view-format";
      } else if (model !== SCENE_IBL_BRDF_MODEL) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "brdf-model:" + (model || "missing");
      } else if (!scenePBRIBLRoughnessMappingValid(ibl, radianceDescriptor.mipLevels)) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "roughness-mip-mapping";
      } else if (!layout || !layout.ibl) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "texture-unit-budget";
      } else {
        var radianceRecord = scenePBRLoadTexture(gl, radianceDescriptor.uri, textureCache, radianceDescriptor);
        var irradianceRecord = scenePBRLoadTexture(gl, irradianceDescriptor.uri, textureCache, irradianceDescriptor);
        var brdfRecord = scenePBRLoadTexture(gl, brdfDescriptor.uri, textureCache, brdfDescriptor);
        var failed = [radianceRecord, irradianceRecord, brdfRecord].some(function(record) { return record && record.failed; });
        var active = scenePBRIBLRecordValid(radianceRecord, radianceDescriptor, model) &&
          scenePBRIBLRecordValid(irradianceRecord, irradianceDescriptor, "lambert-sh9") &&
          scenePBRIBLRecordValid(brdfRecord, brdfDescriptor, model) &&
          radianceRecord.target === gl.TEXTURE_CUBE_MAP &&
          irradianceRecord.target === gl.TEXTURE_CUBE_MAP &&
          brdfRecord.target === gl.TEXTURE_2D;
        if (active) {
          scenePBRBindTexture(gl, layout.ibl.irradiance, irradianceRecord.texture, gl.TEXTURE_CUBE_MAP);
          gl.uniform1i(uniforms.iblIrradiance, layout.ibl.irradiance);
          scenePBRBindTexture(gl, layout.ibl.radiance, radianceRecord.texture, gl.TEXTURE_CUBE_MAP);
          gl.uniform1i(uniforms.iblRadiance, layout.ibl.radiance);
          scenePBRBindTexture(gl, layout.ibl.brdfLUT, brdfRecord.texture, gl.TEXTURE_2D);
          gl.uniform1i(uniforms.iblBRDFLUT, layout.ibl.brdfLUT);
          var mipLevels = Math.max(1, radianceRecord.levels || radianceDescriptor.mipLevels || 1);
          uniforms._uboEnv.hasIBL = 1; uniforms._uboEnv.iblRadianceMaxLod = mipLevels - 1;
          if (!uniforms._hasFrameUBO) { gl.uniform1f(uniforms.iblRadianceMaxLod, mipLevels - 1); gl.uniform1i(uniforms.hasIBL, 1); }
          scenePBRPublishEnvironmentIBL(textureCache, env, radianceRecord, irradianceRecord, brdfRecord, mipLevels, iblStatus);
        } else {
          var allLoaded = [radianceRecord, irradianceRecord, brdfRecord].every(function(record) { return record && record.loaded; });
          iblStatus.state = failed || allLoaded ? "failed" : "loading";
          iblStatus.reason = failed ? "product-upload" : (allLoaded ? "product-container-metadata" : "product-pending");
        }
      }
      if (iblStatus.state === "unsupported" || iblStatus.state === "failed") scenePBRWarnIBLOnce(iblStatus.state, iblStatus.reason);
    }

    uniforms._gosxIBLDiagnostics = iblStatus;
    scenePBRUploadLegacyEnvironmentMap(gl, uniforms, env, textureCache, envMap, unit, iblStatus);
  }

  function scenePBRUploadLegacyEnvironmentMap(gl: any, uniforms: any, env: any, textureCache: any, envMap: string, unit: number | null, iblStatus: any) {
    var defInt = Math.max(0, sceneNumber(env.envIntensity, 1));
    var rot = sceneNumber(env.envRotation, 0);
    var hasE = 0, intV = iblStatus.requested ? defInt : 0, maxLod = 0;
    var available = false, record = null;
    if (envMap && !iblStatus.active) {
      record = scenePBRLoadTexture(gl, envMap, textureCache, null, "environment-radiance", "srgb");
      available = scenePBREnvironmentTextureReady(record);
      hasE = available ? 1 : 0;
      intV = Object.prototype.hasOwnProperty.call(env, "envIntensity") ? defInt : 1;
      maxLod = available && record.width && record.height ? Math.max(0, Math.floor(Math.log2(Math.max(record.width, record.height)))) : 0;
    }
    uniforms._uboEnv.hasEnvMap = hasE; uniforms._uboEnv.envIntensity = intV; uniforms._uboEnv.envRotation = rot; uniforms._uboEnv.envMapMaxLod = maxLod;
    if (!uniforms._hasFrameUBO) { gl.uniform1i(uniforms.hasEnvMap, hasE); gl.uniform1f(uniforms.envIntensity, intV); gl.uniform1f(uniforms.envRotation, rot); gl.uniform1f(uniforms.envMapMaxLod, maxLod); }
    if (!envMap || iblStatus.active) { return; }
    if (available && unit != null) {
      scenePBRBindTexture(gl, unit, record.texture, gl.TEXTURE_2D); gl.uniform1i(uniforms.envMap, unit);
    }
  }

  // --- Renderer ---

  function scenePBRUploadLegacyMaterial(gl: any, uniforms: any, mat: any) {
    const albedoRGBA = sceneColorRGBA(mat.color, [0.8, 0.8, 0.8, 1]);
    const specularFactors = scenePBRSpecularFactors(mat), specularColorLogs = scenePBRSpecularColorLogs(mat), em = scenePBREmissiveColor(mat), rim = scenePBRRimColor(mat), aa = mat.specularAA || {};
    const alphaCutoff = sceneNormalizeMaterialAlphaCutoff(mat.alphaCutoff, null);
    const cutoffValue = (typeof alphaCutoff === "number" && Number.isFinite(alphaCutoff) && alphaCutoff >= 0) ? (alphaCutoff <= 1 ? Math.fround(alphaCutoff) : 2) : (["alpha", "additive"].includes(mat.renderPass || mat.blendMode) ? -2 : -1);
    gl.uniform3f(uniforms.albedo, sceneSRGBChannelToLinear(albedoRGBA[0]), sceneSRGBChannelToLinear(albedoRGBA[1]), sceneSRGBChannelToLinear(albedoRGBA[2]));
    gl.uniform1f(uniforms.roughness, sceneNumber(mat.roughness, 0.5));
    gl.uniform1f(uniforms.metalness, sceneNumber(mat.metalness, 0));
    gl.uniform1f(uniforms.clearcoat, clamp01(sceneNumber(mat.clearcoat, 0)));
    gl.uniform1f(uniforms.sheen, clamp01(sceneNumber(mat.sheen, 0)));
    gl.uniform1f(uniforms.transmission, clamp01(sceneNumber(mat.transmission, 0)));
    gl.uniform1f(uniforms.iridescence, clamp01(sceneNumber(mat.iridescence, 0)));
    gl.uniform1f(uniforms.anisotropy, Math.max(-1, Math.min(1, sceneNumber(mat.anisotropy, 0))));
    gl.uniform3f(uniforms.specularF0, specularFactors.f0[0], specularFactors.f0[1], specularFactors.f0[2]);
    gl.uniform1f(uniforms.specularF90, specularFactors.f90);
    gl.uniform3f(uniforms.specularColorLog, specularColorLogs[0], specularColorLogs[1], specularColorLogs[2]);
    gl.uniform1f(uniforms.emissive, sceneNumber(mat.emissive, 0));
    gl.uniform3f(uniforms.emissiveColor, em[0], em[1], em[2]);
    gl.uniform1f(uniforms.normalScale, sceneNumber(mat.normalScale, 1));
    gl.uniform1f(uniforms.occlusionStrength, clamp01(sceneNumber(mat.occlusionStrength, 1)));
    gl.uniform3f(uniforms.rimColor, rim[0], rim[1], rim[2]);
    gl.uniform1f(uniforms.rimPower, Math.max(0.0001, sceneNumber(mat.rimPower, 2)));
    gl.uniform1f(uniforms.rimStrength, Math.max(0, sceneNumber(mat.rimStrength, 0)));
    gl.uniform1f(uniforms.opacity, clamp01(sceneNumber(mat.opacity, 1)));
    gl.uniform1f(uniforms.alphaCutoff, cutoffValue);
    gl.uniform2f(uniforms.specularAA, clamp01(sceneNumber(aa.variance, 0)), clamp01(sceneNumber(aa.threshold, 0)));
    if (uniforms.normalUVScale) gl.uniform2f(uniforms.normalUVScale, mat.normalUVScale ? sceneNumber(mat.normalUVScale[0], 1) : 1, mat.normalUVScale ? sceneNumber(mat.normalUVScale[1], 1) : 1);
    gl.uniform1i(uniforms.hasEmissiveColor, scenePBRHasEmissiveColor(mat) ? 1 : 0);
    gl.uniform1i(uniforms.unlit, mat.unlit ? 1 : 0);
  }

  function sceneWebGLObjectReflected(obj: any, directVertices: any) {
    var reflectedDirect = directVertices && sceneAffineDeterminant(obj.modelMatrix, 0) < 0;
    return directVertices && obj.skin && sceneAffineDeterminant(obj.skin.jointMatrices, 0) < 0 ? !reflectedDirect : reflectedDirect; // joints carry a skinned model's transform
  }

  function sceneWebGLBeginReflectedFrontFace(gl: any, reflectedDirect: any) {
    if (reflectedDirect) gl.frontFace(gl.CW);
  }

  function sceneWebGLEndReflectedFrontFace(gl: any, reflectedDirect: any) {
    if (reflectedDirect) gl.frontFace(gl.CCW);
  }

  function sceneWebGLUploadPointModelMatrix(gl: any, pp: any, entry: any, _pointsTilt: any, _pointsModelMat: any) {
    if (entry.parentMatrix) {
      sceneMat4MultiplyInto(_pointsTilt, entry.parentMatrix, _pointsModelMat);
    }
    gl.uniformMatrix4fv(pp.uniforms.modelMatrix, false, entry.parentMatrix ? _pointsTilt : _pointsModelMat);
  }

  // Check if an object has skinning data attached.
  function objectIsSkinned(obj: any) {
    return Boolean(
      obj && obj.skin &&
      obj.vertices && obj.vertices.joints && obj.vertices.weights
    );
  }

  // Night layer (Sky.Night): seeded stars on a cube-face grid, a moon disc with phase and its halo. px is the pixel angle in radians.
  const SCENE_SKY_NIGHT_GLSL = [
    "precision highp int;",
    "uint gosxNightHash(uint x) { x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; return x ^ (x >> 16u); }",
    "float gosxNightRand(uint x) { return float(gosxNightHash(x) >> 8u) / 16777216.; }",
    "vec3 gosxNightSky(vec3 ray, vec4 moon, vec4 star, vec4 ph, float px) {",
    " vec3 c = vec3(0.); float ct = dot(ray, moon.xyz), edge = 0.;",
    " if (ph.z > 0. && ct > 0.) {",
    "float sinR = sqrt(max(1. - moon.w * moon.w, 1e-8));",
    "vec3 right = normalize(cross(moon.xyz, vec3(0., 1., 0.)) + vec3(1e-6, 0., 0.));",
    "vec2 d = vec2(dot(ray, right), dot(ray, cross(right, moon.xyz))) / sinR;",
    "float r = length(d), aa = max(px / sinR, 1e-4);",
    "edge = 1. - smoothstep(1. - aa, 1. + aa, r);",
    "float lit = smoothstep(-0.03, 0.06, dot(vec3(d, sqrt(max(1. - r * r, 0.))), vec3(ph.x, 0., -ph.y)));",
    "c += edge * ph.z * 1.5 * vec3(1., 0.97, 0.9) * (0.82 + 0.18 * sin(d.x * 5.3 + d.y * 2.1) * sin(d.y * 4.7 - d.x * 1.3)) * (0.006 + 0.994 * lit);",
    " }",
    " float ang = sqrt(max(2. * (1. - ct), 0.));",
    " c += ph.w * vec3(0.5, 0.65, 1.) * (0.5 * exp(-ang * 18.) + 0.05 * exp(-ang * 4.));",
    " if (star.x > 0.) {",
    "vec3 a = abs(ray); vec2 uv; float fid;",
    "if (a.x >= a.y && a.x >= a.z) { uv = ray.yz / a.x; fid = ray.x > 0. ? 0. : 1.; }",
    "else if (a.y >= a.z) { uv = ray.xz / a.y; fid = ray.y > 0. ? 2. : 3.; }",
    "else { uv = ray.xy / a.z; fid = ray.z > 0. ? 4. : 5.; }",
    "vec2 g = (uv * 0.5 + 0.5) * 64., cell = clamp(floor(g), vec2(0.), vec2(63.)), f = g - cell, cc = (cell + 0.5) / 32. - 1.;",
    "float k = 1. + dot(cc, cc);",
    "uint key = uint(cell.x) + 64u * uint(cell.y) + 4096u * uint(fid) + 24576u * uint(star.z);",
    "if (gosxNightRand(key) < star.y / (k * sqrt(k))) {",
    "vec2 pos = 0.2 + 0.6 * vec2(gosxNightRand(key ^ 0x68bc21ebu), gosxNightRand(key ^ 0x02e5be93u));",
    "float mag = gosxNightRand(key ^ 0x9e3779b9u); mag *= mag; mag *= mag;",
    "float dist = length(f - pos) / (32. * k), rad = px * (1.1 + 0.8 * mag);",
    "c += star.x * (1. - edge) * smoothstep(0., 0.1, ray.y) * exp(-1.5 * dist * dist / (rad * rad)) * (0.12 + 0.88 * mag) * mix(vec3(1., 0.82, 0.66), vec3(0.7, 0.82, 1.), gosxNightRand(key ^ 0x85ebca6bu));",
    "}",
    " }",
    " return c + star.w * vec3(0.004, 0.007, 0.014) * (1.2 - 0.6 * clamp(ray.y, 0., 1.));",
    "}",
  ].join("\n");

  const SCENE_SKY_FRAGMENT = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv; layout(location=0) out vec4 fragColor; layout(location=1) out vec4 gosxSpecularOutput;",
    "uniform vec4 u_sky[14]; uniform sampler2D u_skyImage; uniform samplerCube u_skyCube;",
    "//GOSX_SKY_PHYSICAL",
    "void main() {",
    "gosxSpecularOutput = vec4(0);",
    "vec2 ndc = v_uv*2.-1.;",
    "vec3 ray = normalize(u_sky[2].xyz + u_sky[0].xyz*ndc.x*u_sky[0].w + u_sky[1].xyz*ndc.y*u_sky[1].w); float px = length(dFdx(ray));",
    "vec3 color = mix(u_sky[4].xyz, ray.y >= 0. ? u_sky[3].xyz : u_sky[5].xyz, abs(ray.y));",
    "float c = cos(u_sky[2].w), s = sin(u_sky[2].w);",
    "vec3 d = vec3(ray.x*c+ray.z*s, ray.y, -ray.x*s+ray.z*c);",
    "if (u_sky[5].w == 1.) {",
    "vec2 uv = vec2(atan(d.z,d.x)/6.28318530718+.5, 0.5-asin(clamp(d.y,-1.,1.))/3.14159265359);",
    "color = textureLod(u_skyImage, uv, u_sky[4].w).rgb;",
    "} else if (u_sky[5].w == 2.) { color = textureLod(u_skyCube,d,u_sky[4].w).rgb;",
    "} else if (u_sky[5].w == 3.) { color = u_sky[4].xyz;",
    "} else if (u_sky[5].w == 4.) { color = gosxPhysicalSky(ray, u_sky[7], u_sky[8], u_sky[9], u_sky[10].x, u_sky[10].yzw); if (u_sky[12].x > 0. || u_sky[12].w > 0. || u_sky[13].z > 0.) color = color * (1. - 0.85 * u_sky[12].w) + gosxNightSky(ray, u_sky[11], u_sky[12], u_sky[13], px) / max(u_sky[3].w, 0.001); }",
    "color = clamp(color*u_sky[3].w,0.,65000.);",
    "if (u_sky[6].x == 0.) { color = mix(1.055*pow(color,vec3(1./2.4))-.055,color*12.92,lessThanEqual(color,vec3(.0031308))); }",
    "fragColor = vec4(color,1);",
    "}",
  ].join("\n");

  //
  function createSceneSkyWebGLRenderer(gl: any, textureCache: any, imagePlaceholder: any) {
    var program = createScenePostProgram(gl, SCENE_SKY_FRAGMENT.replace("//GOSX_SKY_PHYSICAL", sceneSkyPhysicalSource("glsl") + "\n" + SCENE_SKY_NIGHT_GLSL));
    if (!program) return null;
    var quad = createSceneFullscreenQuad(gl), data = new Float32Array(56);
    var uniforms: any = null, imageUniform: any = null, cubeUniform: any = null;
    scenePBRWhenProgramReady(gl, program.program, function() {
      uniforms = gl.getUniformLocation(program.program, "u_sky[0]");
      imageUniform = gl.getUniformLocation(program.program, "u_skyImage");
      cubeUniform = gl.getUniformLocation(program.program, "u_skyCube");
    });
    var imageSampler = gl.createSampler();
    gl.samplerParameteri(imageSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(imageSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(imageSampler, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.samplerParameteri(imageSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return {
      //
      draw: function(opts: any) {
        if (!scenePBRPassReady(gl, program)) return "none";
        var env = opts.environment, sky = env.sky;
        sceneSkyUniformData(data, env, opts.view, opts.camera, opts.aspect, opts.linear, true);
        var image = { texture: imagePlaceholder }, cube = scenePBRPlaceholderCube(gl, textureCache);
        var state = sky.mode === "physical" ? "physical" : "gradient";
        if (sky.mode === "environment") {
          var desc = env.ibl && env.ibl.radiance;
          var record = desc && desc.view === "cube" && desc.uri
            ? scenePBRLoadTexture(gl, desc.uri, textureCache, desc, "environment-radiance", "linear") : null;
          if (record && record.loaded && !record.failed) { cube = record; data[23] = 2; state = "environment-cube"; }
          else {
            record = env.envMap ? scenePBRLoadTexture(gl, env.envMap, textureCache, null, "environment-radiance", "srgb") : record;
            if (record && record.loaded && !record.failed) { image = record; data[23] = 1; state = "environment-map"; }
            else state = record && !record.failed ? "environment-pending" : "environment-unavailable";
          }
          data[19] = Math.max(0, sceneNumber(record && record.levels, 1) - 1) * Math.max(0, Math.min(1, sceneNumber(sky.blur, 0)));
        }
        var cull = gl.isEnabled(gl.CULL_FACE);
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        gl.useProgram(program.program); gl.uniform4fv(uniforms, data);
        scenePBRBindTexture(gl, 0, image.texture, gl.TEXTURE_2D); gl.uniform1i(imageUniform, 0);
        scenePBRBindTexture(gl, 1, cube.texture, gl.TEXTURE_CUBE_MAP); gl.uniform1i(cubeUniform, 1);
        gl.bindSampler(0, imageSampler);
        drawSceneFullscreenQuad(gl, quad.vao);
        gl.bindSampler(0, null);
        gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
        if (cull) gl.enable(gl.CULL_FACE);
        return state;
      },
      dispose: function() {
        gl.deleteSampler(imageSampler);
        gl.deleteVertexArray(quad.vao); gl.deleteBuffer(quad.vbo);
        gl.deleteProgram(program.program); gl.deleteShader(program.vertexShader); gl.deleteShader(program.fragmentShader);
      },
    };
  }

  function sceneWebGLBindSelenaTextures(gl: any, info: any, material: any, textureCache: any, selenaPlaceholderTexture: any) {
    var textures = sceneSelenaTextureDescriptors(info && info.layout);
    // Selena descriptors own their texture units. A subsequent PBR draw
    // must rebind its maps even if that material was already uploaded.
    if (textures.length) textureCache._sceneTextureEpoch++;
    var texLocs = info._selenaTexLocs || (info._selenaTexLocs = Object.create(null));
    var engineTextures = textureCache && textureCache._gosxSelenaEngineTextures;
    for (var i = 0; i < textures.length; i++) {
      var tex = textures[i] || {};
      var glBinding = tex.gl || {};
      var texKey = glBinding.uniform || tex.name;
      var loc = texKey in texLocs ? texLocs[texKey] : (texLocs[texKey] = gl.getUniformLocation(info.program, texKey));
      if (!loc) continue;
      var unit = Math.max(0, Math.floor(sceneNumber(glBinding.unit, i)));
      const bindUnit = (t: any, tgt = gl.TEXTURE_2D) => { scenePBRBindTexture(gl, unit, t, tgt); gl.uniform1i(loc, unit); };
      const shadowSlot = sceneSelenaShadowMapSlot(textureCache._gosxSelenaLighting, tex);
      if (shadowSlot !== undefined) { bindUnit(shadowSlot ? shadowSlot.depthTexture : scenePBRPlaceholderShadow(gl, textureCache), gl.TEXTURE_2D_ARRAY); continue; }
      if (tex.engine === "planarReflection" || tex.engine === "opaqueColor" || tex.engine === "opaqueDepth") {
        bindUnit((engineTextures && engineTextures[tex.engine]) || selenaPlaceholderTexture); continue;
      }
      if (sceneWebGLBindElioTexture(gl, unit, loc, material, tex, textureCache, selenaPlaceholderTexture) || sceneDataTextureBind(gl, info, unit, loc, material, tex, selenaPlaceholderTexture)) continue;
      const environmentSlot = sceneWebGLSelenaEnvironmentSlot(material, tex);
      if (environmentSlot) {
        const record = textureCache._gosxSelenaEnvironment?.[environmentSlot], cube = environmentSlot !== "brdf-lut";
        bindUnit(record ? record.texture : (cube ? scenePBRPlaceholderCube(gl, textureCache).texture : selenaPlaceholderTexture), cube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D);
        continue;
      }
      var url = sceneSelenaTextureURL(material, tex, i), record = url ? scenePBRLoadTexture(gl, url, textureCache, null, undefined, tex.colorSpace) : null, cube = tex.dimension === "cube";
      bindUnit(record?.texture || (cube ? scenePBRPlaceholderCube(gl, textureCache).texture : selenaPlaceholderTexture), cube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D);
    }
  }
