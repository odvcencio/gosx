  type SceneSelenaTextureMaterial = { customUniforms?: Record<string, unknown>; _previousMaterial?: { customUniforms?: Record<string, unknown> } };
  type SceneSelenaTextureDescriptor = { name?: string; engine?: string; dimension?: string; format?: string; sampleMode?: string; vertexStage?: boolean; wgsl?: { textureBinding?: number; samplerBinding?: number } };
  type SceneSelenaIBLTextures = { active: boolean; radiance?: { view: unknown }; irradiance?: { view: unknown }; brdfLUT?: { view: unknown } };
  type SceneSelenaTextureBindingContext = {
    device: Parameters<typeof wgpuLoadTexture>[0]; textureCache: Parameters<typeof wgpuLoadTexture>[2]; iblResources: SceneSelenaIBLTextures;
    placeholderCubeView: unknown; placeholderView: unknown; placeholderDepthView?: unknown; placeholderDepthTexture?: { destroy: () => void };
    envMapSampler: unknown; linearSampler: unknown; nearestSampler?: unknown; frame?: any;
    liveView: (material: SceneSelenaTextureMaterial, texture: SceneSelenaTextureDescriptor) => unknown;
    url: (material: SceneSelenaTextureMaterial, texture: SceneSelenaTextureDescriptor, index: number) => string;
  };
  function sceneWebGPUSelenaEnvironmentSlot(material: SceneSelenaTextureMaterial, texture: SceneSelenaTextureDescriptor): "radiance" | "irradiance" | "brdf-lut" | "" {
    let ref = texture && material?.customUniforms?.[texture.name];
    if (ref && typeof ref === "object") {
      const resource = ref as { resource?: unknown; ref?: unknown; sceneResource?: unknown };
      ref = resource.resource || resource.ref || resource.sceneResource;
    }
    const slot = typeof ref === "string" && ref.trim().startsWith("gosx:environment:") ? ref.trim().slice(17) : "";
    if (slot === "brdf-lut" && texture.dimension !== "cube") return slot;
    if ((slot === "radiance" || slot === "irradiance") && texture.dimension === "cube") return slot;
    return "";
  }

  // Destroy the owned depth placeholder when its renderer context is disposed.
  function sceneWebGPUDestroySelenaTexturePlaceholders(context: SceneSelenaTextureBindingContext) {
    if (context.placeholderDepthTexture) context.placeholderDepthTexture.destroy();
    context.placeholderDepthTexture = context.placeholderDepthView = undefined;
  }
  function sceneWebGPUAppendSelenaTextures(context: SceneSelenaTextureBindingContext, material: SceneSelenaTextureMaterial, textures: SceneSelenaTextureDescriptor[], entries: { binding: number; resource: unknown }[], cacheViews: unknown[]) {
    const { device, textureCache, iblResources, placeholderCubeView, placeholderView, envMapSampler, linearSampler } = context;
    for (var i = 0; i < textures.length; i++) {
      var tex = textures[i] || {}, isCube = tex.dimension === "cube", environmentSlot = sceneWebGPUSelenaEnvironmentSlot(material, tex);
      var environmentRecord = environmentSlot && iblResources.active ? iblResources[environmentSlot === "brdf-lut" ? "brdfLUT" : environmentSlot] : null;
      var eng = tex.engine, engTex = eng && context.frame && context.frame._gosxEngineTextures;
      var engineView = eng === "opaqueDepth" ? ((engTex && engTex.opaqueDepth) || context.placeholderDepthView || (function() {
        const texture = (device as any).createTexture({ size: [1, 1, 1], format: "depth32float", usage: GPUTextureUsage.TEXTURE_BINDING });
        return (context.placeholderDepthTexture = texture, context.placeholderDepthView = texture.createView());
      })()) : (eng === "planarReflection" || eng === "opaqueColor") ? ((engTex && engTex[eng]) || placeholderView) : null;
      var liveView = environmentSlot ? (environmentRecord && environmentRecord.view) : (sceneSelenaShadowMapView(context, tex) || engineView || sceneDataTextureView(context, material, tex) || context.liveView(material, tex));
      var url = liveView || environmentSlot || engineView ? "" : context.url(material, tex, i);
      // Keep the previous 2D image only while a distinct replacement is pending.
      let record = !url ? null : isCube ? wgpuLoadCubeTexture(device, url, textureCache) : wgpuLoadTexture(device, url, textureCache, null, undefined, undefined);
      if (!isCube && record && !record.loaded && !record.failed && material?._previousMaterial) {
        const prev = context.url(material._previousMaterial, tex, i);
        const old = prev && prev !== url ? wgpuLoadTexture(device, prev, textureCache, null, undefined, undefined) : null;
        if (old?.loaded && !old.failed && old.view) record = old;
      }
      const view = liveView || record?.view || (isCube ? placeholderCubeView : placeholderView);
      var wgsl = tex.wgsl || {};
      entries.push({ binding: sceneNumber(wgsl.textureBinding, 1 + i * 2), resource: view });
      entries.push({ binding: sceneNumber(wgsl.samplerBinding, 2 + i * 2), resource: environmentSlot ? envMapSampler : sceneDataTextureSampler(context, tex) || (url && !isCube ? wgpuMaterialSampler(device, linearSampler, null, "") : linearSampler) });
      cacheViews.push(view);
    }
  }

  function sceneWebGPUSelenaEnvironmentInfo(ibl: { active: boolean; diagnostics: { radianceMipLevels: number } }, env: { envIntensity?: number; envRotation?: number }) {
    return ibl.active ? [1, Math.max(0, sceneNumber(env.envIntensity, 1)), sceneNumber(env.envRotation, 0), Math.max(0, ibl.diagnostics.radianceMipLevels - 1)] : [0, 0, 0, 0];
  }
