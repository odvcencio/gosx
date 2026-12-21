// Classic bridge: planar-reflector-wgpu.mts is concatenated ahead of this
// file in bootstrap-feature-scene3d-planar-reflector.js.
declare function createPlanarReflectorController(...args: any[]): any;

type PlanarReflectorBridgeController = {
  prepare(width: number, height: number): any;
  dispose(): void;
};

const planarReflectorControllers = new Map<object, PlanarReflectorBridgeController>();

function renderPlanarReflectorFrame(owner: object, device: any, width: number, height: number, options?: any): any {
  let controller = planarReflectorControllers.get(owner);
  if (!controller) {
    controller = createPlanarReflectorController(device, options) as PlanarReflectorBridgeController;
    planarReflectorControllers.set(owner, controller);
  }
  return controller.prepare(width, height);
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
