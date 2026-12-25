  // Lit material uniforms, custom shader hooks and rigid batch keys for WebGL2.
  // --- Shader Program ---

  // Effective dielectric specular factors from the authored KHR-style
  // specularIntensity / specularColor factors. The intensity contract is a
  // finite number in [0, 1] — an explicit 0 is valid, an omitted value means
  // 1 — and the color contract is exactly three finite non-negative LINEAR
  // components, omitted meaning white. The effective F0 is
  // min(IOR F0 * color, 1) * intensity with the clamp applied BEFORE the
  // intensity so a finite HDR tint above 1 clamps to 1 rather than scaling
  // past it, and F90 is the intensity itself. Every returned component is
  // finite and non-negative, so the GL upload can never see NaN or Infinity,
  // and the result is bounded to [0, 1]. A future specular texture must
  // multiply its colour into `color` BEFORE this clamp, never into an
  // already-clamped F0.
  function scenePBRTextureParameters(gl: WebGL2RenderingContext, minimum: number, wrapS = gl.CLAMP_TO_EDGE, target = gl.TEXTURE_2D, maximum = minimum, wrapT = wrapS) {
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, minimum);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, maximum);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, wrapS);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, wrapT);
  }

  function scenePBRTextureMap(row: any) {
    const prop = row[0], base = prop === "texture", descriptor = base ? "baseColor" : prop.slice(0, -3);
    return Object.assign({ prop, descriptor,
      role: descriptor === "occlusion" ? "ambient-occlusion" : descriptor.replace(/([A-Z])/g, "-$1").toLowerCase(),
      colorSpace: ["baseColor", "emissive", "specularColor"].includes(descriptor) ? "srgb" : "linear",
      has: base ? "hasAlbedoMap" : "has" + prop[0].toUpperCase() + prop.slice(1),
      sampler: base ? "albedoMap" : prop,
    }, row[1]);
  }

  function scenePBRValidRGB(color: any) {
    if (!(color && typeof color.length === "number" && color.length === 3)) return false;
    for (var i = 0; i < 3; i++) {
      var c = color[i];
      if (!(typeof c === "number" && Number.isFinite(c) && c >= 0)) return false;
    }
    return true;
  }

  function scenePBRSpecularFactors(material: any) {
    var mat = material || {}, intensity = mat.specularIntensity;
    if (!(typeof intensity === "number" && Number.isFinite(intensity) && intensity >= 0 && intensity <= 1)) intensity = 1;
    var color = scenePBRValidRGB(mat.specularColor) ? mat.specularColor : [1, 1, 1];
    var iorF0 = sceneDielectricF0(mat.ior);
    return {
      f0: [Math.min(iorF0 * color[0], 1) * intensity, Math.min(iorF0 * color[1], 1) * intensity, Math.min(iorF0 * color[2], 1) * intensity],
      f90: intensity,
    };
  }

  // Log-space coefficients for the optional specular-colour texture:
  // log2(IOR F0) + log2(authored colour) per channel, so the shader can add
  // log2 of the sampled texel and exp2 back the unclamped HDR product
  // without ever forming a float32 overflow on the CPU. Exact-zero channels
  // (IOR F0 or colour component 0) use a finite sentinel far below any real
  // log2 value; the shader maps the sentinel to zero. Invalid or omitted
  // colour arrays fall back to white, matching scenePBRSpecularFactors.
  function scenePBRSpecularColorLogs(material: any) {
    var mat = material || {}, color = mat.specularColor, valid = scenePBRValidRGB(color);
    var iorF0 = sceneDielectricF0(mat.ior), out = [0, 0, 0];
    for (var j = 0; j < 3; j++) {
      var c = valid ? color[j] : 1;
      out[j] = (iorF0 > 0 && c > 0) ? Math.log2(iorF0) + Math.log2(c) : -1e30;
    }
    return out;
  }

  // Whether the material carries a valid authored emissive colour factor:
  // exactly three finite, non-negative components, matching the glTF
  // emissiveFactor triple. The gltf.ts loader always sets this (even to
  // [0, 0, 0] for a non-emissive material); hand-authored materials that
  // only set the scalar `emissive` glow knob never set it, which keeps
  // their pre-existing albedo-tinted glow — see u_hasEmissiveColor in the
  // fragment shader.
  function scenePBRHasEmissiveColor(material: any) { return Boolean(material && scenePBRValidRGB(material.emissiveColor)); }

  // Effective emissive colour factor for upload; only meaningful when
  // scenePBRHasEmissiveColor(material) is true, but always returns a finite
  // triple so the uniform upload can never see NaN/undefined.
  function scenePBREmissiveColor(material: any) {
    var mat = material || {};
    return scenePBRHasEmissiveColor(mat) ? mat.emissiveColor : [0, 0, 0];
  }

  // Rim highlight tint. Off by default (rimStrength 0 in uploadMaterial, so
  // this colour is inert unless an author opts in). Contract matches
  // scenePBRSpecularFactors: a valid three-component finite non-negative
  // triple passes through, anything else falls back to white.
  function scenePBRRimColor(material: any) {
    return (material && scenePBRValidRGB(material.rimColor)) ? material.rimColor : [1, 1, 1];
  }

  function scenePBRTagUBOs(gl: any, program: any, uniforms: any) {
    const h = (b: string) => typeof sceneWebGLProgramHasUBO === "function" && sceneWebGLProgramHasUBO(gl, program, "Scene" + b + "UBO");
    uniforms._hasFrameUBO = h("Frame");
    uniforms._hasLightsUBO = h("Lights");
    uniforms._hasMaterialUBO = h("Material");
    return uniforms;
  }

  // Cache the base uniform locations shared between the static and skinned
  // PBR programs. Returns a uniforms object with per-light arrays populated.
  function scenePBRCacheBaseUniforms(gl: any, program: any) {
    const sh = (s: number) => "shadowMap shadowLightIndex shadowCascades hasShadow shadowSoftness lightSpaceMatrices shadowCascadeSplits shadowBias staticShadowMatrix staticShadow".replace(/\S+/g, k => k + s);
    const lt = "*lightTypes *lightPositions *lightDirections *lightColors *lightIntensities *lightRanges *lightDecays *lightAngles *lightPenumbras *lightGroundColors";
    var uniforms: any = scenePBRTagUBOs(gl, program, scenePBRProgramLocations(gl, program, "viewMatrix projectionMatrix modelMatrix cameraPosition relief diffuseTransmission albedo roughness specularAA thicknessMap hasThicknessMap metalness clearcoat clearcoatRoughness clearcoatNormalScale sheen sheenColor sheenRoughness transmission volume attenuationColor transmissionScene transmissionCapture iridescence iridescenceIOR iridescenceThicknessMin iridescenceThicknessMax anisotropy anisotropyRotation dispersion pbrLobeMaps pbrLobeMapMask emissive emissiveColor hasEmissiveColor normalScale normalUVScale occlusionStrength rimColor rimPower rimStrength opacity unlit albedoMap normalMap roughnessMap metalnessMap occlusionMap emissiveMap hasAlbedoMap hasNormalMap hasRoughnessMap hasMetalnessMap hasOcclusionMap hasEmissiveMap lightCount lightModel probeSH ambientColor ambientIntensity skyColor skyIntensity groundColor groundIntensity envMap hasEnvMap envMapMaxLod iblIrradiance iblRadiance iblBRDFLUT hasIBL iblRadianceMaxLod envIntensity envRotation receiveShadow exposure toneMapMode outputLinear hasFog fogDensity fogColor cut alphaCutoff specularF0 specularF90 specularColorLog specularIntensityMap hasSpecularIntensityMap specularColorMap hasSpecularColorMap areaCount area " + sh(0) + " " + sh(1) + " " + lt));
    sceneWebGLShadowAtlasBlock(gl, program);
    return uniforms;
  }

  function scenePBRCustomUniformName(name: any) {
    const value = typeof name === "string" ? name.trim() : "";
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : "";
  }

  function scenePBRCustomUniformDeclaration(name: any, value: any) {
    const uniformName = scenePBRCustomUniformName(name);
    if (!uniformName) {
      return "";
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return "uniform float " + uniformName + ";";
    }
    if (Array.isArray(value) || (value && typeof value.length === "number")) {
      const len = Math.max(0, Math.floor(sceneNumber(value.length, 0)));
      if (len >= 4) return "uniform vec4 " + uniformName + ";";
      if (len === 3) return "uniform vec3 " + uniformName + ";";
      if (len === 2) return "uniform vec2 " + uniformName + ";";
    }
    return "";
  }

  function scenePBRCustomUniformDeclarations(uniforms: any) {
    if (!uniforms || typeof uniforms !== "object") {
      return "";
    }
    const lines = [];
    const names = Object.keys(uniforms).sort();
    for (var i = 0; i < names.length; i++) {
      const declaration = scenePBRCustomUniformDeclaration(names[i], uniforms[names[i]]);
      if (declaration) {
        lines.push(declaration);
      }
    }
    return lines.join("\n");
  }

  function scenePBRCustomHookSource(source: any, functionName: any, signature: any) {
    const body = typeof source === "string" ? source.trim() : "";
    if (!body) {
      return "";
    }
    if (body.indexOf(functionName) >= 0) {
      return body;
    }
    return "void " + functionName + signature + " {\n" + body + "\n}";
  }

  function scenePBRBuildCustomVertexSource(material: any) {
    const declarations = scenePBRCustomUniformDeclarations(material && material.customUniforms);
    const hook = scenePBRCustomHookSource(material && material.customVertex, "gosxApplyCustomVertex", "(inout vec3 position, inout vec3 normal, inout vec2 uv)");
    if (!declarations && !hook) return SCENE_PBR_VERTEX_SOURCE;
    const replacement = [declarations, hook || "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}"].filter(Boolean).join("\n\n");
    return SCENE_PBR_VERTEX_SOURCE.replace("void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}", replacement);
  }

  function scenePBRBuildCustomFragmentSource(material: any) {
    const declarations = scenePBRCustomUniformDeclarations(material && material.customUniforms);
    const hook = scenePBRCustomHookSource(material && material.customFragment, "gosxApplyCustomFragment", "(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv)");
    if (!declarations && !hook) return SCENE_PBR_FRAGMENT_SOURCE;
    const replacement = [declarations, hook || "void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}"].filter(Boolean).join("\n\n");
    return SCENE_PBR_FRAGMENT_SOURCE.replace("void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}", replacement);
  }

  function scenePBRCustomUniformLocations(gl: any, program: any, values: any) {
    const out: Record<string, any> = {};
    if (!values || typeof values !== "object") {
      return out;
    }
    const names = Object.keys(values);
    for (var i = 0; i < names.length; i++) {
      const name = scenePBRCustomUniformName(names[i]);
      if (!name) {
        continue;
      }
      const location = gl.getUniformLocation(program, name);
      if (location) {
        out[name] = location;
      }
    }
    return out;
  }

  function scenePBRHasCustomHooks(material: any) {
    return Boolean(
      material &&
      normalizeSceneMaterialKind(material.kind) === "custom" &&
      material.shaderBackend !== "selena" &&
      (
        (typeof material.customVertex === "string" && material.customVertex.trim()) ||
        (typeof material.customFragment === "string" && material.customFragment.trim()) ||
        (material.customUniforms && typeof material.customUniforms === "object" && Object.keys(material.customUniforms).length > 0)
      )
    );
  }

  // Per-context cache for WebGL capability constants that never change for
  // the life of a context (MAX_TEXTURE_IMAGE_UNITS, MAX_VERTEX_ATTRIBS, and
  // similar GL_MAX_* queries below). getParameter() is a synchronous round
  // trip to the driver on some browsers/backends, and the PBR draw path
  // re-queries the same constants on every draw call in dense scenes. Cache
  // per WebGLRenderingContext/WebGL2RenderingContext instance and drop the
  // entry from createScenePBRRenderer's dispose() (covers both context loss
  // and normal renderer teardown), so a restored context re-queries fresh
  // values instead of reusing stale ones.
  var sceneGLConstantCache = new WeakMap();

  //
  function sceneCachedGLParameter(gl: any, pname: any) {
    if (!gl) return undefined;
    var cached = sceneGLConstantCache.get(gl);
    if (cached && cached.has(pname)) {
      return cached.get(pname);
    }
    var value;
    try {
      value = gl.getParameter(pname);
    } catch (_error) {
      return undefined;
    }
    if (!cached) {
      cached = new Map();
      sceneGLConstantCache.set(gl, cached);
    }
    cached.set(pname, value);
    return value;
  }

  //
  function sceneInvalidateGLConstantCache(gl: any) {
    if (gl) {
      sceneGLConstantCache.delete(gl);
    }
  }

  // prepareRigidMeshBatches (createScenePBRRenderer's rigid-batch grouping
  // path, below) groups rigid mesh records into shared-VBO batches keyed
  // by everything that must match for a group to share one draw: material,
  // vertex layout/revision, shadow flags, sidedness, view visibility and
  // (for crowd-skinned rigids) the shared atlas. Building that key by
  // joining an array into a string allocates on every one of these
  // bundle-local mesh records, every frame, even though the record itself
  // is rebuilt fresh each frame while the fields it is built from
  // (materialIndex, vertexCount, geometryRevision, shadow/sidedness flags,
  // the crowd atlas and motion mode) usually do not change frame to frame for a given
  // mesh. `resourceOwner` (set by appendSceneMeshObjectToBundle) is the one
  // thing that IS stable across frames for the same logical mesh, so the
  // memo is keyed by that owner rather than the ephemeral record.
  var sceneRigidBatchKeyCache = new WeakMap();

  //
  function sceneRigidBatchKey(obj: any, visible: any) {
    const atlasKey = obj._crowdMotion ? "crowd-motion:" + obj._crowdMotion.atlas.id :
      obj._crowdSkin ? "crowd:" + obj._crowdSkin.atlas.id : "rigid";
    const receiveShadow = obj.receiveShadow === true;
    const castShadow = obj.castShadow === true;
    const owner = obj.resourceOwner;
    const cached = owner && (owner._rigidBatchKeyCache || sceneRigidBatchKeyCache.get(owner));
    if (cached &&
        cached.materialIndex === obj.materialIndex &&
        cached.vertexCount === obj.vertexCount &&
        cached.geometryRevision === obj.geometryRevision &&
        cached.receiveShadow === receiveShadow &&
        cached.castShadow === castShadow &&
        cached.depthWrite === obj.depthWrite &&
        cached.doubleSided === obj.doubleSided &&
        cached.visible === visible &&
        cached.atlasKey === atlasKey) {
      return cached.key;
    }
    const key = [obj.materialIndex, obj.vertexCount, obj.geometryRevision,
      receiveShadow, castShadow, obj.depthWrite,
      obj.doubleSided, visible, atlasKey].join(":");
    if (owner) {
      const record = {
        key: key,
        materialIndex: obj.materialIndex,
        vertexCount: obj.vertexCount,
        geometryRevision: obj.geometryRevision,
        receiveShadow: receiveShadow,
        castShadow: castShadow,
        depthWrite: obj.depthWrite,
        doubleSided: obj.doubleSided,
        visible: visible,
        atlasKey: atlasKey,
      };
      if (Object.isExtensible(owner)) owner._rigidBatchKeyCache = record;
      else sceneRigidBatchKeyCache.set(owner, record);
    }
    return key;
  }

  function scenePBRHDRIBLTextureMinimum(detail: any) { return detail ? 17 : 16; }
  function scenePBRHDRIBLAvailable(gl: any, detail = false) {
    var maxUnits = 0;
    try {
      maxUnits = gl && typeof gl.getParameter === "function"
        ? Math.floor(sceneNumber(sceneCachedGLParameter(gl, gl.MAX_TEXTURE_IMAGE_UNITS), 0))
        : 0;
    } catch (_error) {
      maxUnits = 0;
    }
    return maxUnits >= scenePBRHDRIBLTextureMinimum(detail);
  }

  function scenePBRHDRIBLTextureMinimumWithLobes(detail: any = false, lobeMaps: any = false) {
    return scenePBRHDRIBLTextureMinimum(detail) + (lobeMaps ? 1 : 0);
  }

  function scenePBRFragmentSourceForContext(gl: any, source: any) {
    const raw = String(source || SCENE_PBR_FRAGMENT_SOURCE);
    const hasDetail = raw.includes("u_detailAtlas");
    const hasLobes = raw.includes("#define GOSX_PBR_LOBE_MAPS 1");
    const hdrOK = scenePBRHDRIBLAvailable(gl, hasDetail) && (!hasLobes || scenePBRMaxTextureUnits(gl) >= scenePBRHDRIBLTextureMinimumWithLobes(hasDetail, true));
    return (typeof sceneWebGLAreaLightSource === "function" ? sceneWebGLAreaLightSource : (_gl: any, s: string) => s)(gl, raw.replace("#define GOSX_HDR_IBL 1", "#define GOSX_HDR_IBL " + (hdrOK ? "1" : "0")));
  }

  function sceneWebGLClusteredPBRFragment(source: any) {
    if (typeof gosxWebGLClusteredLightingGLSL !== "function") return "";
    var fragment = gosxWebGLClusteredLightingGLSL(String(source || "").replace("#define GOSX_HDR_IBL 1", "#define GOSX_HDR_IBL 2")); // frees two units for the light data
    const loop = /for ?\(int i ?= ?0; ?i ?< ?8; ?i\+\+\) ?\{\n[ \t]*if ?\(i ?>= ?u_lightCount\) ?break;/; // bundling drops spaces
    const clusteredLoop = "int clusterId = sceneClusterId(ivec3(0));\n    for (int clusterOrdinal = 0; clusterOrdinal < sceneClusterLightCount(clusterId); clusterOrdinal++) {\n        int i = sceneClusterLightIndex(clusterId, clusterOrdinal);\n        if (i < 0) continue;";
    if (!loop.test(fragment)) return "";
    fragment = fragment.replace(loop, clusteredLoop)
      .replaceAll("u_lightTypes[i]", "int(sceneLightDirectionType(i).w + 0.5)")
      .replaceAll("u_lightColors[i]", "sceneLightColorIntensity(i).rgb")
      .replaceAll("u_lightIntensities[i]", "sceneLightColorIntensity(i).a")
      .replaceAll("u_lightPositions[i]", "sceneLightPositionRange(i).xyz")
      .replaceAll("u_lightDirections[i]", "sceneLightDirectionType(i).xyz")
      .replaceAll("u_lightRanges[i]", "sceneLightPositionRange(i).w")
      .replaceAll("u_lightDecays[i]", "sceneLightShadowParams(i).z")
      .replaceAll("u_lightAngles[i]", "sceneLightShadowParams(i).x")
      .replaceAll("u_lightPenumbras[i]", "sceneLightShadowParams(i).y");
    return fragment;
  }

  function sceneWebGLSelectClusterLights(gl: any, lights: any, environment: any = null) {
    if (!Array.isArray(lights) || lights.length <= 8 || environment?.ibl || typeof gosxSelectWebGLLightingMode !== "function") return null;
    if (lights.some(function(light: any) { const kind = String(light && light.kind || "point").toLowerCase(); return !["point", "spot", "directional"].includes(kind); })) return null;
    const selection = gosxSelectWebGLLightingMode(lights, { gl });
    if (selection.mode !== "clustered") return null;
    const maxTextureSize = gl && typeof gl.getParameter === "function" ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : 0;
    const maxFragmentUnits = gl && typeof gl.getParameter === "function" ? gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) : 0;
    return selection.lights.length <= maxTextureSize && maxFragmentUnits >= 16 ? selection : null;
  }

  function sceneWebGLPackClusterLights(lights: any, physical: boolean) {
    const count = lights.length, lightData = new Float32Array(count * 16);
    const colorCache: any = {};
    for (let i = 0; i < count; i++) {
      const light = lights[i] || {}, base = i * 16, kind = String(light.kind || "point").toLowerCase();
      const type = kind === "directional" ? 1 : kind === "spot" ? 3 : 2;
      const color = scenePBRLightColor(colorCache, light && light.color, [1, 1, 1, 1], physical);
      lightData.set([sceneNumber(light.x, 0), sceneNumber(light.y, 0), sceneNumber(light.z, 0), sceneNumber(light.range, 0)], base);
      lightData.set([color[0], color[1], color[2], sceneNumber(light.intensity, 1)], base + 4);
      lightData.set([sceneNumber(light.directionX, 0), sceneNumber(light.directionY, -1), sceneNumber(light.directionZ, 0), type], base + 8);
      lightData.set([sceneNumber(light.angle, 0), sceneNumber(light.penumbra, 0), sceneNumber(light.decay, 2), i], base + 12);
    }
    const clusterData = new Float32Array((1 + Math.ceil(count / 4)) * 4);
    clusterData[1] = count;
    for (let i = 0; i < count; i++) clusterData[4 + i] = i;
    return { lightData, clusterData, lightCount: count, clusterHeight: 1 + Math.ceil(count / 4) };
  }

  function sceneWebGLBindClusterLights(gl: any, uniforms: any, resources: any, lights: any, environment: any) {
    const physical = String(environment && environment.lightModel || "").trim().toLowerCase() === "physical";
    const packed = sceneWebGLPackClusterLights(lights, physical);
    const lightTexture = resources.clusterLightTexture || (resources.clusterLightTexture = gl.createTexture());
    const clusterTexture = resources.clusterDataTexture || (resources.clusterDataTexture = gl.createTexture());
    const free = scenePBRTextureLayoutForFrame([], [], null, null).ibl, units = [free.irradiance, free.radiance]; // no image lighting here
    gl.activeTexture(gl.TEXTURE0 + units[0]);
    gl.bindTexture(gl.TEXTURE_2D, lightTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 4, packed.lightCount, 0, gl.RGBA, gl.FLOAT, packed.lightData);
    gl.activeTexture(gl.TEXTURE0 + units[1]);
    gl.bindTexture(gl.TEXTURE_2D, clusterTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, packed.clusterHeight, 0, gl.RGBA, gl.FLOAT, packed.clusterData);
    gl.uniform1i(uniforms.clusterLightData, units[0]);
    gl.uniform1i(uniforms.clusterData, units[1]);
    gl.uniform3i(uniforms.clusterGrid, 1, 1, 1);
    gl.activeTexture(gl.TEXTURE0);
  }

  // Compile PBR vertex + fragment shaders and return a program object with
  // cached uniform locations. Returns null on compile/link failure so the
  // caller can fall back to the legacy renderer.
  function createScenePBRProgram(gl: any, detail = false, variant: any = null, lobeMaps = false, lightingMode: any = null) {
    const warmed = detail || variant || lobeMaps || lightingMode ? null : scenePBRTakeInitialProgram(gl, "base");
    if (warmed === false) return null;
    if (warmed) return scenePBRFinalizeBaseProgram(gl, warmed);
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : variant ? variant.fragment(SCENE_PBR_FRAGMENT_SOURCE) : SCENE_PBR_FRAGMENT_SOURCE;
    const contextFragment = scenePBRFragmentSourceForContext(gl, typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(baseFrag, lobeMaps) : baseFrag);
    const fragment = lightingMode === "clustered" ? sceneWebGLClusteredPBRFragment(contextFragment) : contextFragment;
    if (!fragment) return null;
    const compiled = scenePBRBuildProgram(gl, variant ? variant.vertex(SCENE_PBR_VERTEX_SOURCE) : SCENE_PBR_VERTEX_SOURCE, fragment, "PBR shader");
    if (!compiled) return null;
    return scenePBRFinalizeBaseProgram(gl, compiled, lightingMode === "clustered");
  }

  function scenePBRFinalizeBaseProgram(gl: any, linked: any, clustered = false) {
    return scenePBRDeferredProgramInfo(gl, linked.program, function() {
      // Cache locations only after KHR_parallel_shader_compile reports the
      // program complete. Location queries are allowed to synchronize an
      // unfinished link just like LINK_STATUS, so moving only the status check
      // would merely move the cold-frame stall.
      const attributes = scenePBRAttributeLocations(gl, linked.program, "position normal uv tangent uv1 color0");

      // Cache uniform locations.
      const uniforms = scenePBRCacheBaseUniforms(gl, linked.program);
      if (clustered) {
        uniforms.clusterLightData = gl.getUniformLocation(linked.program, "u_sceneLightData");
        uniforms.clusterData = gl.getUniformLocation(linked.program, "u_sceneClusterData");
        uniforms.clusterGrid = gl.getUniformLocation(linked.program, "u_sceneClusterGrid");
        uniforms._clusteredLighting = true;
      }

      return {
        program: linked.program,
        vertexShader: linked.vertexShader,
        fragmentShader: linked.fragmentShader,
        attributes: attributes,
        uniforms: uniforms,
        initialProgramOwner: linked.initialProgramOwner || null,
      };
    }, linked);
  }
