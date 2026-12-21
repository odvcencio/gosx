// Classic bridge: sw-raster-wgpu.mts is concatenated ahead of this file in
// bootstrap-feature-scene3d-sw-raster.js.
declare function generateSWRasterWGSL(...args: any[]): string;
declare const WGSL_SW_RASTER_SCALAR: string;
declare const WGSL_SW_RASTER_SUBGROUPS: string;
declare const WGSL_SW_RASTER_F16: string;
declare const WGSL_SW_RASTER_SUBGROUPS_F16: string;
declare function createSWRasterWGPUController(...args: any[]): any;

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_sw_raster_wgpu_api = {
    generateSWRasterWGSL,
    WGSL_SW_RASTER_SCALAR,
    WGSL_SW_RASTER_SUBGROUPS,
    WGSL_SW_RASTER_F16,
    WGSL_SW_RASTER_SUBGROUPS_F16,
    createSWRasterWGPUController,
  };
}
