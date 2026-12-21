// Bridge for optional WebGPU water-wake simulation and caustics.
import { createWaterWakeController } from "./water-wakes-wgpu.mts";

type WaterWakesBridgeState = { device: any; controller: any };

function renderWaterWakesFrame(ctx: any): any {
  if (!ctx || typeof ctx !== "object") return undefined;
  const owner = ctx.owner;
  const setting = ctx.environment?.waterWakes;
  if (!owner || !ctx.device || !ctx.encoder || !setting || setting.enabled !== true) return undefined;

  let state = owner._gosxWaterWakesState as WaterWakesBridgeState | undefined;
  if (!state || state.device !== ctx.device) {
    state?.controller?.dispose?.();
    state = owner._gosxWaterWakesState = {
      device: ctx.device,
      controller: createWaterWakeController(ctx.device, setting),
    };
  }
  const dt = ctx.deltaSeconds ?? ctx.dt ?? ctx.frame?.dt ?? 0;
  state.controller.step(ctx.encoder, dt, ctx.waterWakeEmitters ?? ctx.emitters ?? []);
  return { rendered: true, causticsView: state.controller.causticsView() };
}

function disposeWaterWakes(owner: any): void {
  const state = owner?._gosxWaterWakesState as WaterWakesBridgeState | undefined;
  if (!state) return;
  state.controller?.dispose?.();
  delete owner._gosxWaterWakesState;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_water_wakes_api = { renderWaterWakesFrame, disposeWaterWakes };
}
