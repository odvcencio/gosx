// @ts-check

  const SCENE_WEBGPU_PROBES = 4;
  const SCENE_WEBGPU_PROBE_WORDS = 20;
  const SCENE_WEBGPU_ENV_BYTES = 80;
  const SCENE_WEBGPU_PROBE_SH_OFFSET = SCENE_WEBGPU_ENV_BYTES + SCENE_WEBGPU_PROBES * SCENE_WEBGPU_PROBE_WORDS * 4;
  const SCENE_WEBGPU_PROBE_BUFFER_BYTES = SCENE_WEBGPU_PROBE_SH_OFFSET + 7 * 16;

  const WGSL_ENVIRONMENT_PROBE = `struct GosxProbeVolume {
    influenceMinFade: vec4f,
    influenceMaxIntensity: vec4f,
    projectionMin: vec4f,
    projectionMax: vec4f,
    positionMaxLod: vec4f,
  };`;

  const WGSL_LOCAL_IMAGE_LIGHT = `
fn gosxProbeDirection(P: vec3f, ray: vec3f, probe: GosxProbeVolume) -> vec3f {
    let low = probe.projectionMin.xyz;
    let high = probe.projectionMax.xyz;
    let margin = min(P - low, high - P);
    let edge = min(margin.x, min(margin.y, margin.z));
    if (edge <= 0.0) { return ray; }
    let forward = ray >= vec3f(0.0);
    let boundary = select(low, high, forward);
    let denominator = select(vec3f(-1.0), vec3f(1.0), forward) * max(abs(ray), vec3f(0.000001));
    let steps = select((boundary - P) / denominator, vec3f(1.0e20), abs(ray) < vec3f(0.000001));
    let hit = P + min(steps.x, min(steps.y, steps.z)) * ray - probe.positionMaxLod.xyz;
    let direction = hit * inverseSqrt(max(dot(hit, hit), 1.0e-12));
    let fade = smoothstep(0.0, probe.influenceMinFade.w, edge);
    return mix(ray, direction, fade);
}
fn gosxLocalImageLight(base: GosxLit, P: vec3f, N: vec3f, V: vec3f, NoV: f32, albedo: vec3f, metalness: f32, roughness: f32, F0: vec3f, F90: f32, specF0: vec3f, specF90: f32, transmission: f32, layer: GosxLayer) -> GosxLit {
    var total = 0.0;
    var irradiance = vec3f(0.0);
    var radiance = vec3f(0.0);
    var coatRadiance = vec3f(0.0);
    let ray = reflect(-V, N);
    for (var i = 0u; i < env.probeCount; i++) {
        let probe = env.probes[i];
        let margin = min(P - probe.influenceMinFade.xyz, probe.influenceMaxIntensity.xyz - P);
        let edge = min(margin.x, min(margin.y, margin.z));
        if (edge <= 0.0) { continue; }
        let weight = smoothstep(0.0, probe.influenceMinFade.w, edge);
        let intensity = weight * probe.influenceMaxIntensity.w;
        let slot = i32(i) + 1;
        let direction = gosxProbeDirection(P, ray, probe);
        let maxLod = probe.positionMaxLod.w;
        total += weight;
        irradiance += textureSampleLevel(iblIrradiance, iblSampler, N, slot, 0.0).rgb * intensity;
        radiance += textureSampleLevel(iblRadiance, iblSampler, direction, slot, roughness * maxLod).rgb * intensity;
        if (layer.coat > 0.0) {
            coatRadiance += textureSampleLevel(iblRadiance, iblSampler, direction, slot, layer.coatRoughness * maxLod).rgb * intensity;
        }
    }
    if (total <= 0.0) { return base; }
    let dfg = textureSampleLevel(iblBRDFLUT, iblSampler, vec2f(NoV, roughness), 0.0).rg;
    var lit = gosxImageLightFrom(irradiance, radiance, dfg, albedo, metalness, F0, F90, specF0, specF90, transmission);
    if (layer.coat > 0.0) {
        let coatDFG = textureSampleLevel(iblBRDFLUT, iblSampler, vec2f(NoV, layer.coatRoughness), 0.0).rg;
        lit = gosxCoatOverDFG(lit, coatRadiance, coatDFG, layer);
    }
    let globalWeight = max(1.0 - total, 0.0);
    let scale = 1.0 / max(total, 1.0);
    return GosxLit(base.color * globalWeight + lit.color * scale, base.specular * globalWeight + lit.specular * scale);
}`;
  // The global environment fills the uncovered share; overlapping probes share one unit of coverage so two cannot double the light.

  function wgpuSyncEnvironmentProbes(uniformState: any, gpuRes: any, device: any, source: any, ibl: any, encoder?: any) {
    if (!Array.isArray(source) || !source.length) {
      wgpuReleaseProbeArrays(uniformState.localProbes);
      uniformState.localProbes = null;
      return 0;
    }
    const api = window.__gosx_scene3d_environment_probes_api;
    if (api && (uniformState.localProbes?.source === source || wgpuKTX2API())) {
      // Both public cube handles belong to the same environment. The lazy
      // probe chunk compares their identities to detect a sky rebake.
      uniformState.localProbes = api.sync(uniformState.localProbes, device, source, gpuRes.textureCache, gpuRes.envUniformBuffer,
        ibl.active ? ibl : uniformState.studioGlobal || null, wgpuProbeInputs, encoder);
      return uniformState.localProbes.diagnostics.active;
    }
    if (!uniformState.localProbeLoad) {
      const load = uniformState.localProbeLoad = { pending: true };
      const settle = () => {
        load.pending = false;
        gpuRes.textureCache?._gosxGeneration?.onResourceReady?.();
      };
      Promise.resolve(window.__gosx_scene3d_api?.loadEnvironmentProbes?.()).then(settle, settle);
    }
    const pending = uniformState.localProbeLoad.pending ? 1 : 0;
    if (uniformState.localProbes?.diagnostics?.pending !== pending) {
      uniformState.localProbes = { diagnostics: { active: 0, pending, loaderPending: pending, failed: 1 - pending, invalid: 1 - pending, reason: pending ? "" : "probe-loader-unavailable" } };
    }
    return 0;
  }

  function wgpuReleaseProbeArrays(state: any) {
    if (state) window.__gosx_scene3d_environment_probes_api?.release(state);
  }

  const wgpuProbeInputs = {
    capacity: SCENE_WEBGPU_PROBES, words: SCENE_WEBGPU_PROBE_WORDS, offset: SCENE_WEBGPU_ENV_BYTES,
    product: webGPUIBLProduct, isKTX2: wgpuIsKTX2URL, model: () => SCENE_WEBGPU_IBL_BRDF_MODEL,
    roughnessValid: webGPUIBLRoughnessMappingValid, load: wgpuLoadTexture,
    recordValid: webGPUIBLRecordValid, report: (reason: string) => renderTruth().record("environment-probe-failed", reason),
  };

  function wgpuGlobalCubeArrayView(record: any, fallback: any) {
    if (!record) return fallback;
    return record.cubeArrayView ||= record.texture.createView({ dimension: "cube-array", arrayLayerCount: 6 });
  }

  function wgpuMirrorProbeStatus(telemetry: any, state: any) {
    const status = state?.diagnostics || null;
    if (status === (telemetry.probeStatus || null)) return;
    telemetry.probeStatus = status;
    const mount = telemetry.canvas?.parentNode;
    if (typeof mount?.setAttribute !== "function") return;
    mount.setAttribute("data-gosx-scene3d-probes-active", String(status?.active || 0));
    mount.setAttribute("data-gosx-scene3d-probes-pending", String(status?.pending || 0));
    mount.setAttribute("data-gosx-scene3d-probes-failed", String(status?.failed || 0));
    mount.setAttribute("data-gosx-scene3d-probes-error", status?.reason || "");
  }
