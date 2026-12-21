// Classic bridge: optics-tonemap-wgpu.mts is concatenated ahead of this file
// in bootstrap-feature-scene3d-optics.js.
declare const OPTICS_HDR_FORMAT: string;
declare const OPTICS_DISPLAY_GAMUT: any;
declare const WGSL_AGX_TONEMAP: string;
declare const WGSL_PBR_NEUTRAL_TONEMAP: string;
declare const WGSL_OPTICS_GLARE: string;
declare function createOpticsTonemapWGSL(...args: any[]): string;
declare function agxToneMap(...args: any[]): any;
declare function pbrNeutralToneMap(...args: any[]): any;
declare function toneMapOptics(...args: any[]): any;
declare function opticsTonemapParams(...args: any[]): any;
declare const OPTICS_TONEMAP_WGSL: string;
declare const OPTICS_PBR_NEUTRAL_WGSL: string;
declare const OPTICS_TONEMAP_AGX_WGSL: string;
declare const OPTICS_TONEMAP_PBR_NEUTRAL_WGSL: string;
declare const OPTICS_TONEMAP_GLARE_WGSL: string;
declare const OPTICS_TONEMAP_DEFAULTS: any;
declare function createOpticsTonemapShader(...args: any[]): string;
declare function opticsToneMap(...args: any[]): any;
declare function opticsToneMapAgx(...args: any[]): any;
declare function opticsToneMapPbrNeutral(...args: any[]): any;
declare function opticsToneMapParams(...args: any[]): any;
declare const OPTICS_OUTPUT: any;

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_optics_tonemap_api = {
    OPTICS_HDR_FORMAT,
    OPTICS_DISPLAY_GAMUT,
    WGSL_AGX_TONEMAP,
    WGSL_PBR_NEUTRAL_TONEMAP,
    WGSL_OPTICS_GLARE,
    createOpticsTonemapWGSL,
    agxToneMap,
    pbrNeutralToneMap,
    toneMapOptics,
    opticsTonemapParams,
    OPTICS_TONEMAP_WGSL,
    OPTICS_PBR_NEUTRAL_WGSL,
    OPTICS_TONEMAP_AGX_WGSL,
    OPTICS_TONEMAP_PBR_NEUTRAL_WGSL,
    OPTICS_TONEMAP_GLARE_WGSL,
    OPTICS_TONEMAP_DEFAULTS,
    createOpticsTonemapShader,
    opticsToneMap,
    opticsToneMapAgx,
    opticsToneMapPbrNeutral,
    opticsToneMapParams,
    OPTICS_OUTPUT,
  };
}
