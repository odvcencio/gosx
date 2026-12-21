// Classic bridge: visbuffer-tile-classify.mts is concatenated ahead of this file
// in bootstrap-feature-scene3d-visbuffer-tile.js.
declare const VISBUFFER_TILE_SIZE: number;
declare const VISBUFFER_TILE_PIXELS: number;
declare const VISBUFFER_INDIRECT_DISPATCH_BYTES: number;
declare function visBufferTileClassifyWGSL(...args: any[]): string;
declare function visBufferTileDispatchArgsWGSL(...args: any[]): string;
declare const SelenaVisBufferShaderRegistry: any;
declare function releaseVisBufferTileBuffers(...args: any[]): void;
declare function encodeVisBufferTileClassifiedPass(...args: any[]): any;

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_visbuffer_tile_api = {
    VISBUFFER_TILE_SIZE,
    VISBUFFER_TILE_PIXELS,
    VISBUFFER_INDIRECT_DISPATCH_BYTES,
    visBufferTileClassifyWGSL,
    visBufferTileDispatchArgsWGSL,
    SelenaVisBufferShaderRegistry,
    releaseVisBufferTileBuffers,
    encodeVisBufferTileClassifiedPass,
  };
}
