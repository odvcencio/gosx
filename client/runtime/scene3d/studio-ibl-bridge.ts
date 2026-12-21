// Classic bridge: studio-ibl-wgpu.mts is concatenated ahead of this file in
// bootstrap-feature-scene3d-studio-ibl.js.
declare function createStudioIBLController(...args: any[]): any;

type StudioIBLBridgeController = {
  generate(encoder: any, preset?: string): void;
  cubemapView(): any;
  prefilteredView(): any;
  irradianceView(): any;
  dispose(): void;
};

const studioIBLControllers = new Map<object, StudioIBLBridgeController>();

function renderStudioIBLFrame(owner: object, device: any, encoder: any, preset?: string, options?: any): any {
  let controller = studioIBLControllers.get(owner);
  if (!controller) {
    controller = createStudioIBLController(device, options) as StudioIBLBridgeController;
    studioIBLControllers.set(owner, controller);
  }
  controller.generate(encoder, preset);
  return {
    cubemap: controller.cubemapView(),
    prefiltered: controller.prefilteredView(),
    irradiance: controller.irradianceView(),
  };
}

function disposeStudioIBL(owner: object): void {
  const controller = studioIBLControllers.get(owner);
  if (!controller) return;
  controller.dispose();
  studioIBLControllers.delete(owner);
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_studio_ibl_api = {
    createStudioIBLController,
    renderStudioIBLFrame,
    disposeStudioIBL,
  };
}
