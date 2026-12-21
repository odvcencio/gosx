// Module bridge bundled by bootstrap-feature-scene3d-selena-effect.js.
import { createSelenaEffectController, createSelenaPostChainController } from "./selena-effect-wgpu.mts";

type SelenaEffectBridgeController = {
  step(encoder: any, deltaSeconds: number): void;
  draw(renderPass: any): void;
  dispose(): void;
};
type SelenaPostChainBridgeController = {
  render(encoder: any, sceneColor?: any, sceneDepth?: any): any;
  dispose(): void;
};

const selenaEffectControllers = new Map<object, SelenaEffectBridgeController>();
const selenaPostChainControllers = new Map<object, SelenaPostChainBridgeController>();

function renderSelenaFrame(ownerOrContext: any, device?: any, encoder?: any, renderPass?: any, deltaSeconds?: number, options?: any): any {
  const isContext = arguments.length === 1 && ownerOrContext && ownerOrContext.owner && ownerOrContext.device && ownerOrContext.encoder && ownerOrContext.environment;
  if (isContext) {
    const ctx = ownerOrContext;
    const environment = ctx.environment;
    const effectSetting = environment?.selenaEffect;
    if (effectSetting && ctx.device) {
      let controller = selenaEffectControllers.get(ctx.owner);
      if (!controller) {
        const effectOptions = typeof effectSetting === "object" ? effectSetting : undefined;
        controller = createSelenaEffectController(ctx.device, effectOptions) as SelenaEffectBridgeController;
        selenaEffectControllers.set(ctx.owner, controller);
      }
      const dt = ctx.deltaSeconds ?? ctx.dt ?? ctx.frame?.dt ?? 0;
      if (ctx.encoder && typeof ctx.encoder.beginComputePass === "function") controller.step(ctx.encoder, dt);
      if (ctx.renderPass) controller.draw(ctx.renderPass);
    }

    const postSetting = environment?.selenaPostChain;
    if (postSetting && ctx.device && ctx.encoder && ctx.colorView) {
      const postOptions = typeof postSetting === "object" ? postSetting : {};
      const descriptor = Object.assign({}, postOptions, {
        width: postOptions.width ?? ctx.width ?? 1,
        height: postOptions.height ?? ctx.height ?? 1,
      });
      const outputView = renderSelenaPostChainFrame(
        ctx.owner,
        ctx.device,
        ctx.encoder,
        descriptor,
        ctx.colorView,
        ctx.depthView,
      );
      return { rendered: true, outputView };
    }
    return undefined;
  }

  const owner = ownerOrContext as object;
  if (!owner || !device) return undefined;
  let controller = selenaEffectControllers.get(owner);
  if (!controller) {
    controller = createSelenaEffectController(device, options) as SelenaEffectBridgeController;
    selenaEffectControllers.set(owner, controller);
  }
  controller.step(encoder, deltaSeconds ?? 0);
  controller.draw(renderPass);
  return undefined;
}

function renderSelenaPostChainFrame(owner: object, device: any, encoder: any, descriptor: any, sceneColor?: any, sceneDepth?: any): any {
  let controller = selenaPostChainControllers.get(owner);
  if (!controller) {
    controller = createSelenaPostChainController(device, descriptor) as SelenaPostChainBridgeController;
    selenaPostChainControllers.set(owner, controller);
  }
  return controller.render(encoder, sceneColor, sceneDepth);
}

function disposeSelenaEffect(owner: object): void {
  const effect = selenaEffectControllers.get(owner);
  if (effect) {
    effect.dispose();
    selenaEffectControllers.delete(owner);
  }
  const postChain = selenaPostChainControllers.get(owner);
  if (postChain) {
    postChain.dispose();
    selenaPostChainControllers.delete(owner);
  }
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_selena_effect_api = {
    createSelenaEffectController,
    createSelenaPostChainController,
    renderSelenaFrame,
    renderSelenaPostChainFrame,
    disposeSelenaEffect,
  };
}
