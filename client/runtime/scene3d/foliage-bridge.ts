// Bridge for optional WebGPU foliage simulation and rendering.
import { createFoliageController } from "./foliage-wgpu.mts";

type FoliageBridgeState = { device: any; controller: any };

function renderFoliageFrame(ctx: any): any {
  if (!ctx || typeof ctx !== "object") return undefined;
  const owner = ctx.owner;
  const setting = ctx.environment?.foliage;
  if (!owner || !ctx.device || !ctx.encoder || !setting || setting.enabled !== true) return undefined;

  let state = owner._gosxFoliageState as FoliageBridgeState | undefined;
  if (!state || state.device !== ctx.device) {
    state?.controller?.dispose?.();
    state = owner._gosxFoliageState = {
      device: ctx.device,
      controller: createFoliageController(ctx.device, setting),
    };
  }
  const frameParams = {
    deltaTime: ctx.deltaSeconds ?? ctx.dt ?? ctx.frame?.dt ?? 0,
    time: ctx.time ?? ctx.frame?.time,
    cameraPosition: ctx.cameraPosition,
    viewProjection: ctx.viewProjection,
    frustumPlanes: ctx.frustumPlanes,
  };
  state.controller.recordSim(ctx.encoder, frameParams);
  if (ctx.renderPass) state.controller.recordDraw(ctx.renderPass);
  return { rendered: true, stats: state.controller.stats() };
}

function disposeFoliage(owner: any): void {
  const state = owner?._gosxFoliageState as FoliageBridgeState | undefined;
  if (!state) return;
  state.controller?.dispose?.();
  delete owner._gosxFoliageState;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_foliage_api = { renderFoliageFrame, disposeFoliage };
}
