// Classic bridge: studio-ibl-wgpu.mts is concatenated ahead of this file in
// bootstrap-feature-scene3d-studio-ibl.js.
declare function createStudioIBLController(...args: any[]): any;

type StudioIBLBridgeController = {
  generate(encoder: any, preset?: string): void;
  cubemapView(): any;
  prefilteredView(): any;
  irradianceView(): any;
  dispose(): void;
  preset?(): string;
};

const studioIBLControllers = new Map<object, StudioIBLBridgeController>();

function renderStudioIBLFrame(ownerOrContext: any, device?: any, encoder?: any, preset?: string, options?: any): any {
  const isContext = arguments.length === 1 && ownerOrContext && ownerOrContext.owner && ownerOrContext.device && ownerOrContext.encoder;
  const ctx = isContext ? ownerOrContext : null;
  const actualOwner = ctx ? ctx.owner : ownerOrContext as object;
  const actualDevice = ctx ? ctx.device : device;
  const actualEncoder = ctx ? ctx.encoder : encoder;
  const setting = ctx?.environment?.studioIBL;
  const actualOptions = ctx
    ? (setting && typeof setting === "object" ? setting : undefined)
    : options;
  const actualPreset = ctx
    ? (setting && typeof setting === "object" ? setting.preset : undefined)
    : preset;
  if (!actualOwner || !actualDevice) return null;

  let controller = studioIBLControllers.get(actualOwner);
  if (!controller) {
    controller = createStudioIBLController(actualDevice, actualOptions) as StudioIBLBridgeController;
    studioIBLControllers.set(actualOwner, controller);
  }
  if (actualEncoder && typeof actualEncoder.beginComputePass === "function") {
    controller.generate(actualEncoder, actualPreset);
  }
  const result = {
    cubemap: controller.cubemapView(),
    prefiltered: controller.prefilteredView(),
    irradiance: controller.irradianceView(),
    preset: controller.preset?.() ?? actualPreset ?? "studio",
  };
  (actualOwner as any)._gosxStudioIBL = result;
  if (ctx?.frame) ctx.frame.studioIBL = result;
  return result;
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
