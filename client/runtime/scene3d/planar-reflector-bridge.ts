// Classic bridge: planar-reflector-wgpu.mts is concatenated ahead of this
// file in bootstrap-feature-scene3d-planar-reflector.js.
//
// Each frame the reflector renders the scene from the camera mirrored in the
// mirror's plane (before the main pass), optionally blurs that image, and then
// draws it on the mirror surface inside the main pass.
declare function createPlanarReflectorController(...args: any[]): any;
declare function planarReflectorRenderMirror(ctx: any, controller: any, width: number, height: number): void;
declare function planarReflectorDrawMirror(ctx: any): void;
declare function planarReflectorReleaseMirror(owner: any): void;

type PlanarReflectorBridgeController = {
  prepare(width: number, height: number, blur?: boolean): any;
  encodeBlurAndComposite?(encoder: any, options: any): any;
  dispose(): void;
};

const planarReflectorControllers = new Map<object, PlanarReflectorBridgeController>();

function renderPlanarReflectorFrame(ownerOrContext: any, device?: any, width?: number, height?: number, options?: any): any {
  const isContext = arguments.length === 1 && ownerOrContext && ownerOrContext.owner && ownerOrContext.device && ownerOrContext.encoder;
  const ctx = isContext ? ownerOrContext : null;
  const actualOwner = ctx ? ctx.owner : ownerOrContext as object;
  const actualDevice = ctx ? ctx.device : device;
  const setting = ctx?.environment?.planarReflector;
  const actualOptions = ctx
    ? (setting && typeof setting === "object" ? setting : undefined)
    : options;
  if (!actualOwner || !actualDevice) return null;

  // The blur pass count is fixed per controller, so a change rebuilds it.
  const passes = actualOptions?.blurPasses;
  let controller = planarReflectorControllers.get(actualOwner);
  if (controller && ((controller as any).gosxDevice !== actualDevice || (controller as any).gosxPasses !== passes)) {
    controller.dispose();
    controller = undefined;
  }
  if (!controller) {
    controller = createPlanarReflectorController(actualDevice, actualOptions) as PlanarReflectorBridgeController;
    Object.assign(controller, { gosxDevice: actualDevice, gosxPasses: passes });
    planarReflectorControllers.set(actualOwner, controller);
  }
  const requestedWidth = ctx ? ctx.width ?? actualOptions?.width : width;
  const requestedHeight = ctx ? ctx.height ?? actualOptions?.height : height;
  const targetWidth = Number.isInteger(requestedWidth) && requestedWidth > 0 ? requestedWidth : 1;
  const targetHeight = Number.isInteger(requestedHeight) && requestedHeight > 0 ? requestedHeight : 1;
  // Only a rough mirror blurs, so only a rough mirror holds the blur textures.
  const prepared = controller.prepare(targetWidth, targetHeight, !ctx || actualOptions?.roughness > 0);
  (actualOwner as any)._gosxPlanarReflector = prepared;
  if (ctx?.frame) ctx.frame.planarReflector = prepared;
  if (ctx?.mirrorScene) planarReflectorRenderMirror(ctx, controller, targetWidth, targetHeight);
  return prepared;
}

function drawPlanarReflectorMainPass(ctx: any): void {
  planarReflectorDrawMirror(ctx);
}

function disposePlanarReflector(owner: any): void {
  if (typeof planarReflectorReleaseMirror === "function") planarReflectorReleaseMirror(owner);
  const controller = planarReflectorControllers.get(owner);
  delete owner._gosxPlanarReflector;
  if (!controller) return;
  controller.dispose();
  planarReflectorControllers.delete(owner);
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_planar_reflector_api = {
    createPlanarReflectorController,
    renderPlanarReflectorFrame,
    drawPlanarReflectorMainPass,
    disposePlanarReflector,
  };
}
