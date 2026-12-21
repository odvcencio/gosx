// Bridge for the optional GPU-driven subgroup frame path.
import { createGPUDrivenSubgroupController } from "./gpu-driven-subgroups.mts";
import {
  attachFromBuffer,
  attachSABTransformRing,
  createSABTransformRing,
  RING_SLOT_COUNT,
  TRANSFORM_RING_HEADER_BYTES,
  TRANSFORM_STRIDE_BYTES,
  TRANSFORM_STRIDE_FLOATS,
} from "./sab-transform-ring.mts";

export {
  attachFromBuffer,
  attachSABTransformRing,
  createSABTransformRing,
  RING_SLOT_COUNT,
  TRANSFORM_RING_HEADER_BYTES,
  TRANSFORM_STRIDE_BYTES,
  TRANSFORM_STRIDE_FLOATS,
};

const ringHelpers = {
  attachFromBuffer,
  attachSABTransformRing,
  createSABTransformRing,
  RING_SLOT_COUNT,
  TRANSFORM_RING_HEADER_BYTES,
  TRANSFORM_STRIDE_BYTES,
  TRANSFORM_STRIDE_FLOATS,
};

function renderGPUDrivenFrame(ctx: any): any {
  if (!ctx || typeof ctx !== "object") return undefined;
  const owner = ctx.owner;
  const setting = ctx.environment?.gpuDriven;
  if (!owner || !ctx.device || !ctx.encoder || !setting || setting.enabled !== true) return undefined;

  let state = owner._gosxGPUDrivenState as any;
  if (!state || state.device !== ctx.device) {
    state?.controller?.dispose?.();
    const controller = createGPUDrivenSubgroupController(ctx.device, setting);
    state = owner._gosxGPUDrivenState = { device: ctx.device, controller };
  }
  const inputs = ctx.gpuDrivenInputs ?? ctx.gpuDriven?.inputs ?? {};
  state.controller.recordFrame(ctx.encoder, inputs);
  return { rendered: true, subgroups: state.controller.subgroups, lodCount: state.controller.lodCount };
}

function disposeGPUDriven(owner: any): void {
  const state = owner?._gosxGPUDrivenState;
  if (!state) return;
  state.controller?.dispose?.();
  delete owner._gosxGPUDrivenState;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_gpu_driven_api = {
    renderGPUDrivenFrame,
    disposeGPUDriven,
    ...ringHelpers,
  };
}
