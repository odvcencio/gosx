  // Frame, light, fog, environment and material uniforms for WebGPU.
  function uploadFrameUniforms(uniformState: any, gpuRes: any, device: any, camera: any, targetWidth: number, targetHeight: number, toneMapMode: any, output?: { viewport?: { width: number; height: number }; view?: any }) {
    var cam, camPosZ;
    const viewport = output?.viewport, view = output?.view; // one eye's rectangle and matrices
    // sceneRenderCamera drops the 2D mode and applies 3D defaults, so a 2D camera never goes through it.
    var ortho2d = !!camera && camera.mode === "ortho2d";
    if (view) {
      // One eye: its own matrices, already in WebGPU clip space. The eye
      // position is -transpose(rotation) * translation.
      var v = view.viewMatrix;
      uniformState.scratchViewMatrix.set(v);
      uniformState.scratchProjMatrix.set(view.projectionMatrix);
      cam = Object.assign({}, ortho2d ? camera : sceneRenderCamera(camera), { x: -(v[0] * v[12] + v[1] * v[13] + v[2] * v[14]), y: -(v[4] * v[12] + v[5] * v[13] + v[6] * v[14]), z: -(v[8] * v[12] + v[9] * v[13] + v[10] * v[14]), projection: view.projectionMatrix, viewMatrix: v });
      camPosZ = cam.z;
    } else if (ortho2d) {
      // Board zoom is measured in CSS pixels per world unit at any render scale.
      const width = viewport && viewport.width > 0 ? viewport.width : targetWidth;
      const height = viewport && viewport.height > 0 ? viewport.height : targetHeight;
      sceneMat4Ortho2DView(camera, uniformState.scratchViewMatrix);
      sceneMat4Ortho2DProj(camera, width, height, uniformState.scratchProjMatrix);
      // Keep zoom out of the camera position uniform.
      cam = {
        mode: "ortho2d",
        x: sceneNumber(camera.x, 0),
        y: sceneNumber(camera.y, 0),
        z: 0,
      };
      camPosZ = 0;
    } else {
      cam = sceneRenderCamera(camera);
      var aspect = Math.max(0.0001, targetWidth / Math.max(1, targetHeight));
      scenePBRViewMatrix(cam, uniformState.scratchViewMatrix);
      if (typeof scenePBRProjectionMatrixForCamera === "function") {
        scenePBRProjectionMatrixForCamera(cam, aspect, uniformState.scratchProjMatrix);
      } else {
        scenePBRProjectionMatrix(cam.fov, aspect, cam.near, cam.far, uniformState.scratchProjMatrix);
      }
      camPosZ = cam.z; // cameraPos.z is the world-space eye position.
    }
    // Convert clip Z from [-w, w] to [0, w] for every frame projection.
    // The 2D board plane at z=0 lands halfway through that depth range.
    if (!view) {
    uniformState.scratchProjMatrix[2]  = 0.5 * (uniformState.scratchProjMatrix[2]  + uniformState.scratchProjMatrix[3]);
    uniformState.scratchProjMatrix[6]  = 0.5 * (uniformState.scratchProjMatrix[6]  + uniformState.scratchProjMatrix[7]);
    uniformState.scratchProjMatrix[10] = 0.5 * (uniformState.scratchProjMatrix[10] + uniformState.scratchProjMatrix[11]);
    uniformState.scratchProjMatrix[14] = 0.5 * (uniformState.scratchProjMatrix[14] + uniformState.scratchProjMatrix[15]);
    }
    sceneMat4MultiplyInto(uniformState.scratchSelenaViewProjection, uniformState.scratchProjMatrix, uniformState.scratchViewMatrix);
    // FrameUniforms layout (std140):
    // mat4x4f viewMatrix:  0  (64 bytes)
    // mat4x4f projMatrix:  64 (64 bytes)
    // vec3f cameraPos:     128 (12 bytes)
    // u32 lightCount:      140 (4 bytes)
    // f32 viewportWidth:   144 (4 bytes)
    // f32 viewportHeight:  148 (4 bytes)
    // u32 toneMap:         152 (4 bytes)
    // u32 _pad:            156 (4 bytes)
    var f = uniformState._frameUniformF;
    var u = uniformState._frameUniformU;
    f.set(uniformState.scratchViewMatrix, 0);          // offset 0
    f.set(uniformState.scratchProjMatrix, 16);         // offset 64
    f[32] = cam.x;                         // cameraPos.x
    f[33] = cam.y;                         // cameraPos.y
    f[34] = camPosZ;                       // cameraPos.z (3D: world eye; ortho2d: 0 — z carries zoom)
    // lightCount set below in uploadLights
    f[36] = targetWidth;                   // viewportWidth
    f[37] = targetHeight;                  // viewportHeight
    u[38] = Math.max(0, Math.min(4, Math.floor(sceneNumber(toneMapMode, 1)))); // toneMap/output mode
    u[39] = 0;                              // per-view clustered-light flag
    device.queue.writeBuffer(gpuRes.frameUniformBuffer, 0, f);
    return cam;
  }
  // ensureLightCapacity grows the light storage buffer to hold capacity
  // lights. The frame bind group picks up the new buffer on this frame.
  function ensureLightCapacity(uniformState: any, gpuRes: any, device: any, capacity: any) {
    if (capacity <= uniformState._lightCapacity && gpuRes.lightStorageBuffer) {
      return;
    }
    if (gpuRes.lightStorageBuffer) {
      uniformState._retiredLightBuffers.push(gpuRes.lightStorageBuffer);
    }
    uniformState._lightCapacity = capacity;
    uniformState._lightDataF = new Float32Array(capacity * SCENE_WEBGPU_LIGHT_FLOATS);
    uniformState._lightUpload = null;
    gpuRes.lightStorageBuffer = device.createBuffer({
      label: "gosx-lights",
      size: capacity * SCENE_WEBGPU_LIGHT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
  // reportLightIssuesOnce forwards each new diagnostic exactly once.
  function reportLightIssuesOnce(uniformState: any, issues: any) {
    for (var i = 0; i < issues.length; i++) {
      var issue = issues[i];
      var key = issue.code + "|" + issue.message;
      if (uniformState._lightIssuesReported[key]) {
        continue;
      }
      uniformState._lightIssuesReported[key] = true;
      sceneWebGPUReportLightingIssue({
        scope: "scene3d",
        type: "lighting",
        source: "webgpu",
        code: issue.code,
        message: issue.message,
      });
    }
  }
  function uploadLights(uniformState: any, gpuRes: any, device: any, lights: any, physical = false) {
    var lightArray = Array.isArray(lights) ? lights : [];
    ensureLightCapacity(uniformState, gpuRes, device, sceneWebGPULightCapacityFor(lightArray.length));
    var count = Math.min(lightArray.length, uniformState._lightCapacity); uniformState._lights = lightArray;
    // Write lightCount into frame uniform buffer at byte offset 140.
    uniformState._lightCountBuf[0] = count;
    device.queue.writeBuffer(gpuRes.frameUniformBuffer, 140, uniformState._lightCountBuf);
    var census = sceneWebGPUPackLights(lightArray, count, uniformState._lightDataF, uniformState._lightColorCache, physical);
    if (census.lightProbeWithCoefficients || uniformState._probeSH?.data[27]) {
      var sh = uniformState._probeSH ||= wgpuRetainFloatUpload(new Float32Array(28));
      scenePackProbeSH(sh.data, lightArray, count, physical);
      wgpuWriteChangedFloats(device, gpuRes.envUniformBuffer, sh, 28, SCENE_WEBGPU_PROBE_SH_OFFSET);
    }
    if (census.rectArea && typeof wgpuEnsureRectLTC === "function") (census as any).rectLTCReady = wgpuEnsureRectLTC(uniformState, gpuRes, device);
    reportLightIssuesOnce(uniformState, sceneWebGPULightIssues(census, lightArray.length, uniformState._lightCapacity));
    if (count > 0) {
      // Cluster binning still reads the current packed records on the CPU.
      uniformState._lightUpload ||= wgpuRetainFloatUpload(uniformState._lightDataF);
      wgpuWriteChangedFloats(device, gpuRes.lightStorageBuffer, uniformState._lightUpload, count * SCENE_WEBGPU_LIGHT_FLOATS);
    }
    return census;
  }
  function uploadFogUniforms(uniformState: any, gpuRes: any, device: any, environment: any) {
    var env = environment || {};
    var fogDensity = sceneNumber(env.fogDensity, 0);
    var fogColorRGBA = sceneColorRGBA(env.fogColor, [0.5, 0.5, 0.5, 1]); var physical = wgpuPhysicalLights(env);
    // FogUniforms: vec3f fogColor(12) + f32 density(4) + u32 hasFog(4) + pad(12) = 32 bytes.
    var f = uniformState._fogUniformF;
    var u = uniformState._fogUniformU;
    f[0] = wgpuLightChannel(fogColorRGBA[0], physical);
    f[1] = wgpuLightChannel(fogColorRGBA[1], physical);
    f[2] = wgpuLightChannel(fogColorRGBA[2], physical);
    f[3] = fogDensity;
    u[4] = fogDensity > 0 ? 1 : 0;
    u[5] = 0;
    u[6] = 0;
    u[7] = 0;
    device.queue.writeBuffer(gpuRes.fogUniformBuffer, 0, f);
  }
  function syncEnvironmentIBL(uniformState: any, gpuRes: any, device: any, environment: any) {
    var env = environment || {};
    var ibl = env.ibl && typeof env.ibl === "object" ? env.ibl : null;
    if (!ibl) {
      uniformState.iblResources.active = false;
      uniformState.iblResources.diagnostics = { requested: false, active: false, state: "not-requested", reason: "", radianceMipLevels: 0 };
      return uniformState.iblResources;
    }
    var radiance = webGPUIBLProduct(ibl, "radiance", "environment-radiance", "cube", "rgba16f");
    var irradiance = webGPUIBLProduct(ibl, "irradiance", "environment-irradiance", "cube", "rgba16f");
    var brdf = webGPUIBLProduct(ibl, "brdfLUT", "brdf-lut", "2d", "rg16f");
    var model = typeof ibl.brdfModel === "string" ? ibl.brdfModel.trim() : "";
    var diag = { requested: true, active: false, state: "validating", reason: "", radianceMipLevels: 0 };
    if (!radiance || !irradiance || !brdf) {
      diag.state = "unsupported";
      diag.reason = "descriptor-role-color-view-format";
    } else if (model !== SCENE_WEBGPU_IBL_BRDF_MODEL) {
      diag.state = "unsupported";
      diag.reason = "brdf-model:" + (model || "missing");
    } else if (!webGPUIBLRoughnessMappingValid(ibl, radiance.mipLevels)) {
      diag.state = "unsupported";
      diag.reason = "roughness-mip-mapping";
    } else if (!wgpuKTX2API()) {
      diag.state = "unsupported";
      diag.reason = "ktx2-loader-unavailable";
    } else {
      var iblR = uniformState.iblResources, key = [radiance.uri, irradiance.uri, brdf.uri, model].join("\u0000");
      if (iblR.key !== key) {
        iblR.key = key;
        //
        for (const [k, d] of [["radiance", radiance], ["irradiance", irradiance], ["brdfLUT", brdf]] as [string, any][]) iblR[k] = (wgpuLoadTexture as any)(device, d.uri, gpuRes.textureCache, d);
      }
      var recs = [iblR.radiance, iblR.irradiance, iblR.brdfLUT], failed = recs.some((r) => r?.failed);
      var active = webGPUIBLRecordValid(recs[0], radiance, model) && webGPUIBLRecordValid(recs[1], irradiance, "lambert-sh9") && webGPUIBLRecordValid(recs[2], brdf, model);
      if (active) {
        diag.active = true; diag.state = "active";
        diag.radianceMipLevels = Math.max(1, recs[0].levels || radiance.mipLevels || 1);
      } else {
        var allLoaded = recs.every((r) => r?.loaded);
        diag.state = failed || allLoaded ? "failed" : "loading";
        diag.reason = failed ? "product-upload" : (allLoaded ? "product-container-metadata" : "product-pending");
      }
    }
    uniformState.iblResources.active = diag.active;
    uniformState.iblResources.diagnostics = diag;
    webGPUWarnIBL(uniformState.iblResources, diag);
    return uniformState.iblResources;
  }
  function webGPUWarnIBL(resources: any, diag: any) {
    if (diag.state !== "unsupported" && diag.state !== "failed") return;
    if (resources.lastWarning === diag.reason) return;
    resources.lastWarning = diag.reason;
    try { console.warn("[gosx] WebGPU IBL " + diag.state + ": " + diag.reason); } catch (_error) {}
    renderTruth().record("ibl-" + diag.state, diag.reason);
  }
  // syncEnvironmentMap loads the legacy equirectangular Environment.EnvironmentMap
  // image through the shared 2D texture cache/loader (wgpuLoadTexture), the
  // same path material albedo maps use. IBL wins: iblActive (ibl.active from
  // syncEnvironmentIBL, not merely "requested") suppresses this, matching
  // 16-scene-webgl.js's scenePBRUploadEnvironmentMap status machine, which
  // only zeroes hasEnvMap once iblStatus.active is true.
  function syncEnvironmentMap(uniformState: any, gpuRes: any, device: any, environment: any, iblActive: any) {
    var env = environment || {};
    var url = typeof env.envMap === "string" ? env.envMap.trim() : "";
    if (!url || iblActive) {
      uniformState.envMapResources.active = false;
      return uniformState.envMapResources;
    }
    if (uniformState.envMapResources.key !== url) {
      uniformState.envMapResources.key = url;
      // Legacy equirect PNG/JPEG is sRGB, as in WebGL2; uploading it as
      // linear skipped decoding and made samples about 2.2x too bright.
      uniformState.envMapResources.record = wgpuLoadTexture(device, url, gpuRes.textureCache, null, "environment-radiance", "srgb");
    }
    var record = uniformState.envMapResources.record;
    uniformState.envMapResources.active = Boolean(record && record.loaded && !record.failed);
    return uniformState.envMapResources;
  }
  function uploadEnvUniforms(uniformState: any, gpuRes: any, device: any, selenaFrame: any, environment: any, encoder?: any) {
    var env = environment || {};
    const neural = (env.sky?.neuralIBL || gpuRes.neuralSky) && wgpuSyncNeuralSky(uniformState.iblResources, gpuRes, device, env, encoder);
    var ibl = neural ? uniformState.iblResources : syncEnvironmentIBL(uniformState, gpuRes, device, env);
    var envMap = syncEnvironmentMap(uniformState, gpuRes, device, env, ibl.active);
    selenaFrame.environmentInfo = sceneWebGPUSelenaEnvironmentInfo(ibl, env);
    var ambientColorRGBA = sceneColorRGBA(env.ambientColor, [1, 1, 1, 1]);
    var skyColorRGBA = sceneColorRGBA(env.skyColor, [0.88, 0.94, 1, 1]);
    var groundColorRGBA = sceneColorRGBA(env.groundColor, [0.12, 0.16, 0.22, 1]); var physical = wgpuPhysicalLights(env);
    // 80-byte EnvUniforms, matching WGSL.
    var data = uniformState._envUniformF;
    var words = uniformState._envUniformU;
    data[0] = wgpuLightChannel(ambientColorRGBA[0], physical); data[1] = wgpuLightChannel(ambientColorRGBA[1], physical); data[2] = wgpuLightChannel(ambientColorRGBA[2], physical);
    data[3] = sceneNumber(env.ambientIntensity, 0);
    data[4] = wgpuLightChannel(skyColorRGBA[0], physical); data[5] = wgpuLightChannel(skyColorRGBA[1], physical); data[6] = wgpuLightChannel(skyColorRGBA[2], physical);
    data[7] = sceneNumber(env.skyIntensity, 0);
    data[8] = wgpuLightChannel(groundColorRGBA[0], physical); data[9] = wgpuLightChannel(groundColorRGBA[1], physical); data[10] = wgpuLightChannel(groundColorRGBA[2], physical);
    data[11] = sceneNumber(env.groundIntensity, 0);
    data[12] = Math.max(0, sceneNumber(env.envIntensity, 1));
    data[13] = sceneNumber(env.envRotation, 0);
    // A neural sky supplies two cubes and uses the analytic DFG fit.
    words[14] = !ibl.active ? 0 : ibl.brdfLUT ? 1 : 2;
    words[15] = ibl.active ? Math.max(1, ibl.diagnostics.radianceMipLevels | 0) : 0;
    words[16] = envMap.active ? 1 : 0;
    data[17] = wgpuEnvMapMaxLod(envMap);
    words[18] = physical ? 1 : 0; words[19] = wgpuSyncEnvironmentProbes(uniformState, gpuRes, device, env.probes, ibl, encoder); wgpuUploadEnvironmentSH(uniformState, gpuRes, device, env, !ibl.active && !envMap.active, physical);
    device.queue.writeBuffer(gpuRes.envUniformBuffer, 0, data);
  }
  // uploadShadowUniforms packs every slot's cascades (webgpu-shadows module).
  // shadowLightMatrices is kept for callers that read the one-map matrices.
  function uploadShadowUniforms(uniformState: any, gpuRes: any, device: any, shadowSlots: any, shadowLightMatrices: any, shadowLightIndices: any, lights: any) {
    var span = wgpuPackShadowUniforms(uniformState._shadowUniformF, uniformState._shadowUniformI, shadowSlots, shadowLightIndices, Array.isArray(lights) ? lights : []); if (span) device.queue.writeBuffer(gpuRes.shadowUniformBuffer, span[0] * 4, uniformState._shadowUniformF.subarray(span[0], span[1]));
  }
  function materialUniformData(uniformState: any, material: any, receiveShadow: any) {
    var mat = material || {};
    var albedoRGBA = sceneColorRGBA(mat.color, [0.8, 0.8, 0.8, 1]);
    // Stable material fields retain their ABI; model transforms use the frame arena.
    var f = uniformState._materialUniformF;
    var u = uniformState._materialUniformU;
    f[0] = sceneSRGBChannelToLinear(albedoRGBA[0]);
    f[1] = sceneSRGBChannelToLinear(albedoRGBA[1]);
    f[2] = sceneSRGBChannelToLinear(albedoRGBA[2]);
    f[3] = sceneNumber(mat.roughness, 0.5);
    f[4] = sceneNumber(mat.metalness, 0);
    f[5] = sceneNumber(mat.emissive, 0);
    f[6] = clamp01(sceneNumber(mat.opacity, 1));
    f[7] = clamp01(sceneNumber(mat.clearcoat, 0));
    f[8] = clamp01(sceneNumber(mat.sheen, 0));
    f[9] = clamp01(sceneNumber(mat.transmission, 0));
    f[10] = clamp01(sceneNumber(mat.iridescence, 0));
    f[11] = Math.max(-1, Math.min(1, sceneNumber(mat.anisotropy, 0)));
    u[12] = (mat.unlit || mat.kind === "flat" || mat.materialKind === "flat") ? 1 : 0;
    u[13] = 0; u[14] = 0; u[15] = 0; u[16] = 0; u[17] = 0;
    u[18] = receiveShadow ? 1 : 0;
    u[19] = 0; // hasOcclusionMap, set by createMaterialBindGroup
    for (var mi = 0; mi < 16; mi++) f[20 + mi] = mi % 5 === 0 ? 1 : 0; if (mat.wind && window.__gosx_scene3d_terrain_api) f.set(window.__gosx_scene3d_terrain_api.windFor(mat.wind), 20); // wind sway (scene/wind.go): material.modelMatrix is otherwise unused
    // XYZ were spare after model transforms moved to the frame arena. W is normal scale.
    const thin = mat.diffuseTransmissionColor;
    if (thin) for (let j = 0; j < 3; j++) f[36 + j] = clamp01(sceneNumber(thin[j], 1));
    else f[36] = f[37] = f[38] = 1;
    f[39] = mat.normalUVScale ? sceneNumber(mat.normalUVScale[0], 1) : 1; // modelScaleSigns.w: normal-map U scale
    f[40] = sceneDielectricF0(mat.ior);
    f[41] = 0; // hasSpecularIntensityMap, set by createMaterialBindGroup
    var alphaCutoff = sceneNormalizeMaterialAlphaCutoff(mat.alphaCutoff, null);
    f[42] = (typeof alphaCutoff === "number" && Number.isFinite(alphaCutoff) && alphaCutoff >= 0)
      ? (alphaCutoff <= 1 ? Math.fround(alphaCutoff) : 2)
      : (["alpha", "additive"].includes(mat.renderPass || mat.blendMode) ? -2 : -1); // -2 preserves texel alpha for BLEND; -1 keeps OPAQUE semantics.
    f[43] = mat.normalUVScale ? sceneNumber(mat.normalUVScale[1], 1) : 1; // normalUVScaleV
    var specular = sceneWebGPUSpecularFactors(mat);
    f[44] = specular.f0[0];
    f[45] = specular.f0[1];
    f[46] = specular.f0[2];
    f[47] = specular.f90;
    var colorLogs = sceneWebGPUSpecularColorLogs(mat);
    f[48] = colorLogs[0];
    f[49] = colorLogs[1];
    f[50] = colorLogs[2];
    u[51] = 0; // hasSpecularColorMap, set by createMaterialBindGroup
    f[52] = sceneNumber(mat.normalScale, 1);
    f[53] = clamp01(sceneNumber(mat.occlusionStrength, 1));
    u[54] = sceneWebGPUHasEmissiveColor(mat) ? 1 : 0;
    f[55] = Math.max(0.0001, sceneNumber(mat.rimPower, 2));
    var emissiveColor = sceneWebGPUEmissiveColor(mat);
    f[56] = emissiveColor[0];
    f[57] = emissiveColor[1];
    f[58] = emissiveColor[2];
    f[59] = Math.max(0, sceneNumber(mat.rimStrength, 0));
    var rimColor = sceneWebGPURimColor(mat);
    f[60] = rimColor[0];
    f[61] = rimColor[1];
    f[62] = rimColor[2];
    var aa = mat.specularAA || {};
    f[63] = clamp01(sceneNumber(aa.variance, 0));
    f.set(sceneTransmissionVolume(mat), 64);
    f[67] = clamp01(sceneNumber(aa.threshold, 0));
    u[71] = 0; // thickness texture ready flag; existing padding, no buffer growth
    u[83] = (u[83] & 4095) | (Math.round(clamp01(sceneNumber(mat.diffuseTransmission, 0)) * 4095) << 12);
    u[83] = (u[83] & 0x00ffffff) | ((Math.round(clamp01(sceneNumber(mat.subsurface, 0)) * 255) & 0xff) << 24); // Preserve the low lobe-map bits.
    return { data: f, u: u };
  }
