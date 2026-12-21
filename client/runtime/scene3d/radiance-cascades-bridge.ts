// Classic bridge: radiance-cascades-wgpu.mts is concatenated ahead of this
// file in bootstrap-feature-scene3d-radiance-cascades.js.
declare function buildRadianceCascadesConfig(...args: any[]): any;
declare function buildRadianceCascadeIntervals(...args: any[]): any;
declare function buildRadianceCascadeTraceWGSL(...args: any[]): string;
declare function buildRadianceCascadeMergeWGSL(...args: any[]): string;
declare function mergeRadianceCascade(...args: any[]): any;
declare function createRadianceCascadesController(...args: any[]): any;
declare const RADIANCE_CASCADES_WGSL: any;

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_radiance_cascades_api = {
    buildRadianceCascadesConfig,
    buildRadianceCascadeIntervals,
    buildRadianceCascadeTraceWGSL,
    buildRadianceCascadeMergeWGSL,
    mergeRadianceCascade,
    createRadianceCascadesController,
    RADIANCE_CASCADES_WGSL,
  };
}
