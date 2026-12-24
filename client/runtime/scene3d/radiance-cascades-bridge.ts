// Classic bridge: radiance-cascades-wgpu.mts is concatenated ahead of this
// file in bootstrap-feature-scene3d-radiance-cascades.js.
declare function buildRadianceCascadesConfig(...args: any[]): any;
declare function buildRadianceCascadeIntervals(...args: any[]): any;
declare function buildRadianceCascadeTraceWGSL(...args: any[]): string;
declare function buildRadianceCascadeMergeWGSL(...args: any[]): string;
declare function mergeRadianceCascade(...args: any[]): any;
declare function createRadianceCascadesController(...args: any[]): any;
declare const RADIANCE_CASCADES_WGSL: any;

// renderRadianceCascadesFrame gathers one frame of light from the scene picture.
// context is the renderer's frame with the scene's setting. The renderer keeps
// the controller and disposes it when the feature is switched off.
function renderRadianceCascadesFrame(context: any): any {
  const { owner, encoder, environment, setting, sourceView } = context;
  if (!sourceView || !encoder?.beginComputePass) return null;
  const width = setting.width || context.width, height = setting.height || context.height;
  const cascadeCount = setting.cascadeCount || environment.gi?.cascadeCount;
  let held = owner._gosxRadianceCascadesController;
  // A changed setting or size changes the ray ranges, so it needs a new controller.
  const key = JSON.stringify([setting, width, height, cascadeCount]);
  if (held && held.key !== key) {
    held.controller.dispose?.();
    held = owner._gosxRadianceCascadesController = null;
  }
  if (!held) {
    // Ray intervals in pixels: the default four cascades reach an eighth of the width.
    const baseProbeSpacing = setting.baseProbeSpacing || Math.max(1, width / 64);
    const config = Object.assign({}, setting, { enabled: true, width, height, cascadeCount, baseProbeSpacing });
    held = owner._gosxRadianceCascadesController = { controller: createRadianceCascadesController(context.device, { config }), key };
  }
  return held.controller.render(encoder, { sourceView }) ? held.controller.outputView() : null;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_radiance_cascades_api = {
    buildRadianceCascadesConfig,
    buildRadianceCascadeIntervals,
    buildRadianceCascadeTraceWGSL,
    buildRadianceCascadeMergeWGSL,
    mergeRadianceCascade,
    createRadianceCascadesController,
    RADIANCE_CASCADES_WGSL,
    renderRadianceCascadesFrame,
  };
}
