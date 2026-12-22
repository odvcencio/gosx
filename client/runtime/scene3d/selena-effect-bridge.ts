// Module bridge bundled by bootstrap-feature-scene3d-selena-effect.js.
import { createSelenaEffectController, createSelenaPostChainController } from "./selena-effect-wgpu.mts";

type SelenaEffectBridgeController = {
  step(encoder: any, deltaSeconds: number): void;
  setView(viewProjection: any, right: any, up: any, color: any): void;
  draw(renderPass: any): void;
  drawInPass(renderPass: any, target: any): void;
  dispose(): void;
};
type SelenaPostChainBridgeController = {
  stats: any;
  render(encoder: any, sceneColor?: any, sceneDepth?: any): any;
  dispose(): void;
};

// Per renderer: the effect controller with the settings it was built from, and
// one post chain per image size (views of different sizes share a frame).
const selenaEffects = new Map<object, any>();
const selenaPostChains = new Map<object, any>();
const SELENA_POST_PARAMS = ["bloomStrength", "chromaticAberration", "vignetteStrength", "grainStrength", "exposure", "depthFade"];

function selenaSettingOn(setting: any): any {
  return setting === true || Boolean(setting && typeof setting === "object" && setting.enabled !== false);
}

function selenaNumber(value: any, fallback: number, low: number, high: number): any {
  return Number.isFinite(value) ? Math.max(low, Math.min(high, value)) : fallback;
}

// The settings a page may give, limited to values the controller accepts.
function selenaEffectOptions(setting: any): any {
  const config = setting && typeof setting === "object" ? setting : {};
  const center = config.center || {};
  const options = {
    particleCount: Math.floor(selenaNumber(config.particleCount || undefined, 1024, 1, 262144)),
    center: [selenaNumber(center.x, 0, -1e6, 1e6), selenaNumber(center.y, 0, -1e6, 1e6), selenaNumber(center.z, 0, -1e6, 1e6)],
    radius: selenaNumber(config.radius || undefined, 1.5, 0.05, 1e4),
    params: { particleSize: selenaNumber(config.particleSize || undefined, 0.035, 0.001, 100) },
  };
  return options;
}

// "#rrggbb", "#rgb" or "rgb()"/"rgba()" (what an eased change sends), as linear light for an HDR target.
function selenaEffectColor(value: any, linear: any): any {
  const text = typeof value === "string" ? value.trim() : "";
  const channels = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
  let hex = text.replace("#", "");
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) hex = "52d1ff";
  const color = [0, 1, 2].map((i) => channels ? Math.min(1, Number(channels[i + 1]) / 255) : parseInt(hex.slice(i * 2, i * 2 + 2), 16) / 255);
  if (linear) for (let i = 0; i < 3; i++) color[i] = color[i] <= 0.04045 ? color[i] / 12.92 : Math.pow((color[i] + 0.055) / 1.055, 2.4);
  color.push(0.82);
  return color;
}

function selenaPostDescriptor(ctx: any): any {
  const setting = ctx.environment.selenaPostChain;
  const config = setting && typeof setting === "object" ? setting : {};
  const descriptor = Object.assign({}, config, {
    width: config.width ?? ctx.width ?? 1,
    height: config.height ?? ctx.height ?? 1,
  });
  if (Number.isFinite(config.passCount)) descriptor.passCount = Math.floor(selenaNumber(config.passCount, 1, 0, 8));
  if (Array.isArray(config.passes) && config.passes.length > 0) {
    descriptor.passes = config.passes.slice(0, 8).map((pass: any) => {
      const params: any = {};
      for (const name of SELENA_POST_PARAMS) if (Number.isFinite(pass?.params?.[name])) params[name] = pass.params[name];
      return { label: pass?.label || undefined, params };
    });
  } else delete descriptor.passes;
  if (selenaSettingOn(ctx.environment.frameGraph)) descriptor.aliasScene = true;
  return descriptor;
}

function selenaEffectEntry(owner: object, device: any, setting: any, options: any): any {
  // Only the count needs new buffers; the other values change in place.
  const signature = String(options?.particleCount);
  let entry = selenaEffects.get(owner);
  if (entry && (entry.device !== device || entry.signature !== signature)) {
    entry.controller.dispose();
    entry = null;
  }
  if (!entry) {
    entry = { device, signature, controller: createSelenaEffectController(device, options), time: undefined };
    selenaEffects.set(owner, entry);
  }
  if (options?.center) entry.controller.setShape?.(options.center, options.radius, options.params.particleSize);
  entry.speed = selenaNumber(setting?.speed, 1, 0, 20);
  return entry;
}

// Advance the particles at most once per scene time, however many views are drawn.
function selenaStepEffect(entry: any, ctx: any): void {
  if (!ctx.encoder || typeof ctx.encoder.beginComputePass !== "function") return;
  if (ctx.time !== undefined && ctx.time === entry.time) return;
  entry.time = ctx.time;
  if (entry.speed === 0) return;
  // A long pause counts as at most 0.05 s of frame time; Speed scales what is left.
  entry.controller.step(ctx.encoder, Math.min(0.05, ctx.deltaSeconds ?? ctx.dt ?? ctx.frame?.dt ?? 0) * entry.speed);
}

function disposeSelenaParticles(owner: object): void {
  selenaEffects.get(owner)?.controller.dispose();
  selenaEffects.delete(owner);
}

function disposeSelenaPostChains(owner: object): void {
  const chains = selenaPostChains.get(owner);
  if (!chains) return;
  chains.sizes.forEach((entry: any) => entry.controller.dispose());
  selenaPostChains.delete(owner);
}

// Runs before every frame: frees what was switched off or left at an old size,
// then moves the particles and gives them this view's camera.
function beginSelenaFrame(ctx: any): void {
  const environment = ctx.environment;
  const chains = selenaPostChains.get(ctx.owner);
  if (chains) {
    if (!selenaSettingOn(environment.selenaPostChain)) disposeSelenaPostChains(ctx.owner);
    else {
      chains.frame += 1;
      chains.sizes.forEach((entry: any, key: any) => {
        if (chains.frame - entry.used <= 4) return;
        entry.controller.dispose();
        chains.sizes.delete(key);
      });
    }
  }
  const setting = environment.selenaEffect;
  if (!selenaSettingOn(setting)) {
    disposeSelenaParticles(ctx.owner);
    return;
  }
  const entry = selenaEffectEntry(ctx.owner, ctx.device, setting, selenaEffectOptions(setting));
  const view = ctx.owner.uniformState?.scratchViewMatrix;
  if (view && ctx.viewProjection) {
    entry.controller.setView(ctx.viewProjection, [view[0], view[4], view[8]], [view[1], view[5], view[9]],
      selenaEffectColor(setting.color, ctx.frame?.usePostProcessing !== false));
  }
  selenaStepEffect(entry, ctx);
}

// The main-pass hook: particles are tested against the depth of opaque objects.
function drawSelenaEffectMainPass(ctx: any): void {
  if (!selenaSettingOn(ctx.environment.selenaEffect)) return;
  selenaEffects.get(ctx.owner)?.controller.drawInPass(ctx.pass, ctx.target);
}

function renderSelenaFrame(ownerOrContext: any, device?: any, encoder?: any, renderPass?: any, deltaSeconds?: number, options?: any): any {
  const isContext = arguments.length === 1 && ownerOrContext && ownerOrContext.owner && ownerOrContext.device && ownerOrContext.encoder && ownerOrContext.environment;
  if (isContext) {
    const ctx = ownerOrContext;
    const environment = ctx.environment;
    const effectSetting = environment?.selenaEffect;
    if (selenaSettingOn(effectSetting)) {
      let entry = selenaEffects.get(ctx.owner);
      if (!entry) entry = selenaEffectEntry(ctx.owner, ctx.device, effectSetting, typeof effectSetting === "object" ? effectSetting : undefined);
      selenaStepEffect(entry, ctx);
      if (ctx.renderPass) entry.controller.draw(ctx.renderPass);
    }

    if (selenaSettingOn(environment?.selenaPostChain) && ctx.colorView) {
      // A multisampled depth view cannot be read by the chain.
      const frame = ctx.frame;
      const readable = !(frame?.samples > 1) || Boolean(frame.resolvedDepthView && frame.resolvedDepthView !== frame.depthView);
      const outputView = renderSelenaPostChainFrame(
        ctx.owner,
        ctx.device,
        ctx.encoder,
        selenaPostDescriptor(ctx),
        ctx.colorView,
        readable ? ctx.depthView : undefined,
      );
      return { rendered: true, outputView };
    }
    return undefined;
  }

  const owner = ownerOrContext;
  if (!owner || !device) return undefined;
  const entry = selenaEffects.get(owner) || selenaEffectEntry(owner, device, options, options);
  entry.controller.step(encoder, deltaSeconds ?? 0);
  entry.controller.draw(renderPass);
  return undefined;
}

function renderSelenaPostChainFrame(owner: object, device: any, encoder: any, descriptor: any, sceneColor?: any, sceneDepth?: any): any {
  let chains = selenaPostChains.get(owner);
  if (chains && chains.device !== device) {
    disposeSelenaPostChains(owner);
    chains = null;
  }
  if (!chains) {
    chains = { device, sizes: new Map(), frame: 0, last: null };
    selenaPostChains.set(owner, chains);
  }
  const key = descriptor.width + "x" + descriptor.height;
  const signature = JSON.stringify(descriptor);
  let entry = chains.sizes.get(key);
  if (entry && entry.signature !== signature) {
    entry.controller.dispose();
    entry = null;
  }
  if (!entry) {
    entry = { signature, controller: createSelenaPostChainController(device, descriptor) };
    chains.sizes.set(key, entry);
  }
  entry.used = chains.frame;
  chains.last = entry;
  return entry.controller.render(encoder, sceneColor, sceneDepth);
}

// What the last post chain of this renderer allocated.
function selenaPostChainStats(owner: object): any {
  return selenaPostChains.get(owner)?.last?.controller.stats || null;
}

function disposeSelenaEffect(owner: object): void {
  disposeSelenaParticles(owner);
  disposeSelenaPostChains(owner);
  window.__gosx_scene3d_frame_graph_api?.disposeFlagshipFrameGraph(owner);
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_selena_effect_api = {
    createSelenaEffectController,
    createSelenaPostChainController,
    beginSelenaFrame,
    drawSelenaEffectMainPass,
    renderSelenaFrame,
    renderSelenaPostChainFrame,
    selenaPostChainStats,
    disposeSelenaEffect,
  };
}
