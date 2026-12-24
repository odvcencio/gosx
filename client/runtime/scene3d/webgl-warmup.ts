// The WebGL2 side of shader warm-up: what listed variants, post effects and raw
// pipelines draw with, built before a frame asks for it.

  // Prepares a warm-up bundle. Its listed variants also need the programs a live
  // draw asks for when it first draws.
  function sceneWebGLPrepareWarmup(gl: WebGL2RenderingContext, bundle: any, hooks: any) {
    scenePBRPrepareBundlePrograms(gl, bundle, hooks);
    const materials = bundle.materials || [], shadows = (bundle.lights || []).some((l: any) => l?.castShadow);
    for (const obj of bundle.meshObjects || []) {
      if (!obj) continue;
      const material = materials[obj.materialIndex] || null, skinned = objectIsSkinned(obj);
      if (!hooks.ensureSelenaProgram(material, skinned)) hooks.ensureDetail?.(material, skinned);
      if (shadows && obj.castShadow) hooks.ensureShadow?.(material, skinned ? "skinned" : "static");
    }
    for (const inst of bundle.instancedMeshes || []) {
      const material = materials[inst.materialIndex] || null;
      hooks.ensureInstancedDetail?.(material);
      if (shadows && inst.castShadow) hooks.ensureShadow?.(material, "instanced");
    }
    for (const particle of bundle.warmupParticles || []) { hooks.ensurePointsProgram(); if (particle.soft) hooks.ensureSoftParticles?.(); }
    for (const entry of bundle.pipelines?.splice(0) || []) { // Props.pipelineWarmup
      if (!entry || !(entry.vertexGLSL || entry.fragmentGLSL)) continue; // a WebGPU entry
      const name = "PipelineWarmup entry " + JSON.stringify(entry.label || "");
      if (!(entry.vertexGLSL && entry.fragmentGLSL)) console.warn("[gosx] " + name + ": needs both vertexGLSL and fragmentGLSL");
      else scenePBRCreateProgramInfo(gl, entry.vertexGLSL, entry.fragmentGLSL, name, () => ({}));
    }
  }

  // The passes that draw the listed effects, with the tone curve that the
  // renderer adds to a chain without one.
  function sceneWebGLWarmupEffects(effects: any[], environment: any, frameMeta: any) {
    const passes = sceneAtmosphereEffects(effects, environment, frameMeta);
    return effects.length ? sceneTransmissionEffects(passes, environment) : passes;
  }

  // The depth programs a first shadow caster of this kind would compile.
  function sceneWebGLWarmShadow(gl: WebGL2RenderingContext, state: any, material: any, kind: string) {
    if (kind === "skinned" && state.skinnedProgram === undefined) state.skinnedProgram = createSceneSkinnedShadowProgram(gl) || null;
    if (!(material?.alphaCutoff > 0)) return;
    const masks = state.masks ||= {};
    if (masks[kind] === undefined) masks[kind] = sceneCreateCutoutShadowProgram(gl, kind) || null;
  }

  // The post effects whose programs other modules own.
  function sceneWebGLWarmPost(gl: WebGL2RenderingContext, effects: any[], programs: any, depthFx: any) {
    for (const effect of effects || []) {
      window.__gosx_scene3d_smaa_api?.prepare?.(depthFx, effect);
      window.__gosx_scene3d_depthfx_api?.prepare?.(depthFx, effect);
      switch (effect.kind) {
        case "contactShadows": scenePBRGetPostProgram(gl, programs, "contactShadows", SCENE_POST_CONTACT_SHADOWS_SOURCE); break;
        case "atmosphere":
          scenePBRGetPostProgram(gl, programs, "atmosphere:" + sceneAtmospherePostKey(effect), sceneAtmospherePostGLSL(effect, false));
          if (effect.rays) scenePBRGetPostProgram(gl, programs, "atmosphere:rays", sceneAtmospherePostGLSL({ rays: effect.rays }, true));
          break;
        case "taa": {
          const api = window.__gosx_scene3d_postfx_webgl_api;
          api?.warmMotion?.(gl, sceneWebGLPostfxHelpers()); // first: it binds what the resolve source reads
          if (api?.taaSource) scenePBRGetPostProgram(gl, programs, "taa", api.taaSource());
          scenePBRGetPostProgram(gl, programs, "fxaa", SCENE_POST_FXAA_SOURCE); // drawn until history is valid
          break;
        }
        case "motionBlur": window.__gosx_scene3d_postfx_webgl_api?.warmMotion?.(gl, sceneWebGLPostfxHelpers()); break;
      }
    }
  }
