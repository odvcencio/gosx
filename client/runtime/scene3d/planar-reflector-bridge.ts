// Classic bridge: planar-reflector-wgpu.mts is concatenated ahead of this
// file in bootstrap-feature-scene3d-planar-reflector.js.
declare function createPlanarReflectorController(...args: any[]): any;

type PlanarReflectorBridgeController = {
  prepare(width: number, height: number): any;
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

  let controller = planarReflectorControllers.get(actualOwner);
  if (!controller) {
    controller = createPlanarReflectorController(actualDevice, actualOptions) as PlanarReflectorBridgeController;
    planarReflectorControllers.set(actualOwner, controller);
  }
  const requestedWidth = ctx ? ctx.width ?? actualOptions?.width : width;
  const requestedHeight = ctx ? ctx.height ?? actualOptions?.height : height;
  const targetWidth = Number.isInteger(requestedWidth) && requestedWidth > 0 ? requestedWidth : 1;
  const targetHeight = Number.isInteger(requestedHeight) && requestedHeight > 0 ? requestedHeight : 1;
  const prepared = controller.prepare(targetWidth, targetHeight);
  (actualOwner as any)._gosxPlanarReflector = prepared;
  if (ctx?.frame) ctx.frame.planarReflector = prepared;
  return prepared;
}

function disposePlanarReflector(owner: object): void {
  const controller = planarReflectorControllers.get(owner);
  if (!controller) return;
  controller.dispose();
  planarReflectorControllers.delete(owner);
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_planar_reflector_api = {
    createPlanarReflectorController,
    renderPlanarReflectorFrame,
    disposePlanarReflector,
  };
}
