// Classic bridge: selena-effect-wgpu.mts is concatenated ahead of this file
// in bootstrap-feature-scene3d-selena-effect.js.
declare function createSelenaEffectController(...args: any[]): any;
declare function createSelenaPostChainController(...args: any[]): any;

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

function renderSelenaFrame(owner: object, device: any, encoder: any, renderPass: any, deltaSeconds: number, options?: any): void {
  let controller = selenaEffectControllers.get(owner);
  if (!controller) {
    controller = createSelenaEffectController(device, options) as SelenaEffectBridgeController;
    selenaEffectControllers.set(owner, controller);
  }
  controller.step(encoder, deltaSeconds);
  controller.draw(renderPass);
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
