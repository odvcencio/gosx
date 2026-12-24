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

// shadeVisBufferTiles sorts the tiles of a visibility buffer by material and
// draws them. context is the renderer's frame with the scene's tile resources.
function shadeVisBufferTiles(context: any): any {
  const { owner, visBuffer } = context;
  return encodeVisBufferTileClassifiedPass({
    device: context.device, encoder: context.encoder, sceneStructsWGSL: context.sceneStructsWGSL, label: context.label || "visbuffer",
    cacheOwner: owner, registry: context.registry || owner.visBufferTileRegistry,
    viewUniforms: context.viewUniforms, visTexture: context.visTexture || visBuffer.visTexture,
    meshlets: context.meshlets, instancesMaterials: context.instancesMaterials,
    width: context.width, height: context.height, materialCount: context.materialCount, samples: visBuffer.samples,
  });
}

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
    shadeVisBufferTiles,
  };
}
