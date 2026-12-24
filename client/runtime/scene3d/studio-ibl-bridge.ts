// Classic bridge: studio-ibl-wgpu.mts is concatenated ahead of this file in
// bootstrap-feature-scene3d-studio-ibl.js.
//
// The generated maps go into the renderer's own image-based-lighting slots, the
// ones an authored environment map (Environment.IBL or EnvironmentMap) fills.
// An authored map wins over the studio.
declare function createStudioIBLController(...args: any[]): any;
declare function studioIBLAuthoredEnvironment(env: any): boolean;
declare function studioIBLReport(owner: any, status: string): void;
declare function studioIBLBind(host: any, state: any): boolean;
declare function studioIBLUnbind(owner: any, state: any): void;

type StudioIBLBridgeController = {
  generate(encoder: any, preset?: string): void;
  cubemapView(): any;
  prefilteredView(): any;
  irradianceView(): any;
  prefilteredArrayView?(): any;
  irradianceArrayView?(): any;
  mipLevelCount?(): number;
  shape?(): object;
  dispose(): void;
  preset?(): string;
};

const studioIBLStates = new Map();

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

  if (ctx && typeof studioIBLAuthoredEnvironment === "function" && studioIBLAuthoredEnvironment(ctx.environment)) {
    disposeStudioIBL(actualOwner);
    studioIBLReport(actualOwner, "ignored-authored-environment");
    return null;
  }

  // Environment probes keep the studio maps in slot 0 of their cube arrays, so
  // with probes the maps are generated at the probes' size and mip count.
  const probe = ctx?.environment?.probes?.find((item: any) => item?.ibl?.radiance?.width > 0 && item.ibl.irradiance?.width > 0)?.ibl;
  const shape = probe ? { size: probe.radiance.width, mipLevels: probe.radiance.mipLevels, irradianceSize: probe.irradiance.width } : null;
  const shapeKey = shape ? [shape.size, shape.mipLevels, shape.irradianceSize].join(":") : "";

  let state = studioIBLStates.get(actualOwner);
  if (state && (state.device !== actualDevice || (ctx && state.shapeKey !== shapeKey))) {
    disposeStudioIBL(actualOwner);
    state = undefined;
  }
  if (!state) {
    state = {
      controller: createStudioIBLController(actualDevice, shape ? Object.assign({}, actualOptions, shape) : actualOptions),
      device: actualDevice, shapeKey, preset: null, maps: null, host: null,
    };
    studioIBLStates.set(actualOwner, state);
  }
  const controller = state.controller;
  // The maps are static: they are generated once per preset.
  const wanted = String(actualPreset || "studio");
  if (state.preset !== wanted && actualEncoder && typeof actualEncoder.beginComputePass === "function") {
    controller.generate(actualEncoder, wanted);
    state.preset = wanted;
    state.maps = null; // New contents: probes copy the maps again.
  }
  const result = {
    cubemap: controller.cubemapView(),
    prefiltered: controller.prefilteredView(),
    irradiance: controller.irradianceView(),
    preset: controller.preset?.() ?? actualPreset ?? "studio",
  };
  (actualOwner as any)._gosxStudioIBL = result;
  if (ctx?.frame) ctx.frame.studioIBL = result;
  if (ctx && state.preset !== null && typeof studioIBLBind === "function") {
    if (studioIBLBind(ctx.environmentHost, state)) studioIBLReport(actualOwner, "active");
  }
  return result;
}

function disposeStudioIBL(owner: any): void {
  const state = studioIBLStates.get(owner);
  if (!state) return;
  studioIBLStates.delete(owner);
  if (typeof studioIBLUnbind === "function") studioIBLUnbind(owner, state);
  delete owner._gosxStudioIBL;
  state.controller.dispose();
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_studio_ibl_api = {
    createStudioIBLController,
    renderStudioIBLFrame,
    disposeStudioIBL,
  };
}
