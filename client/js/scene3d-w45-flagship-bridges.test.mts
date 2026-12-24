import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { checkGPUBindings } from "./webgpu-binding-check.mts";
const require = createRequire(import.meta.url);
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");

const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), "utf8");

function evaluateBridge(path: string, globals: Record<string, any> = {}): Record<string, any> {
  let source = read(`../runtime/scene3d/${path}`);
  source = source
    .replace(/^import\b[\s\S]*?;\s*\n/gm, "")
    .replace(/^declare\b[^\n]*\n/gm, "")
    .replace(/^type\s+\w+\s*=\s*\{[\s\S]*?^\};\s*$/gm, "")
    .replace(/new Map<[^>]+>\(\)/g, "new Map()")
    .replace(/\s+as\s+(?:any|object|[A-Za-z_$][\w$]*)/g, "")
    .replace(/(\b[A-Za-z_$][\w$]*)\?(?=\s*:)/g, "$1")
    .replace(/:\s*(?:any|object|string|number|void)(?=\s*[,)=;{])/g, "");
  const context = vm.createContext({ window: {}, ...globals });
  vm.runInContext(source, context, { filename: path });
  return context.window;
}

function mockEncoder() {
  const renderPasses: any[] = [];
  return {
    computePasses: 0,
    renderPasses,
    beginComputePass() {
      this.computePasses++;
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
    beginRenderPass(descriptor: any) {
      const pass = { descriptor, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} };
      renderPasses.push(pass);
      return pass;
    },
  };
}

test("single-context dispatch and positional compatibility for studio IBL and planar reflector", () => {
  const studioCalls: any[] = [];
  const studioWindow = evaluateBridge("studio-ibl-bridge.ts", {
    createStudioIBLController(device: any, options: any) {
      studioCalls.push({ device, options });
      let activePreset = "studio";
      return {
        generate(encoder: any, preset?: string) { studioCalls.push({ encoder, preset }); if (preset) activePreset = preset; },
        cubemapView() { return "cube-view"; },
        prefilteredView() { return "prefilter-view"; },
        irradianceView() { return "irradiance-view"; },
        preset() { return activePreset; },
        dispose() {},
      };
    },
  });
  const studioApi = studioWindow.__gosx_scene3d_studio_ibl_api;
  const device = {};
  const studioEncoder = mockEncoder();
  const studioOwner: Record<string, any> = {};
  const studioFrame: Record<string, any> = {};
  const studioResult = studioApi.renderStudioIBLFrame({
    owner: studioOwner,
    device,
    encoder: studioEncoder,
    environment: { studioIBL: { preset: "sunset", size: 64 } },
    frame: studioFrame,
    width: 640,
    height: 480,
  });
  assert.equal(studioCalls[0].options.size, 64);
  assert.equal(studioCalls[1].encoder, studioEncoder);
  assert.equal(studioCalls[1].preset, "sunset");
  assert.equal(studioResult.preset, "sunset");
  assert.equal(studioOwner._gosxStudioIBL, studioResult);
  assert.equal(studioFrame.studioIBL, studioResult);
  const defensiveResult = studioApi.renderStudioIBLFrame({
    owner: studioOwner,
    device,
    encoder: {},
    environment: { studioIBL: true },
    frame: {},
  });
  assert.equal(studioCalls.length, 2, "an encoder without compute support skips generation without throwing");
  assert.equal(defensiveResult.preset, "sunset");
  assert.equal(studioApi.renderStudioIBLFrame({}, device, studioEncoder, "dawn", { size: 32 }).preset, "dawn");
  assert.equal(studioCalls[2].options.size, 32);

  const planarCalls: any[] = [];
  const planarWindow = evaluateBridge("planar-reflector-bridge.ts", {
    createPlanarReflectorController(planarDevice: any, options: any) {
      planarCalls.push({ planarDevice, options });
      return { prepare(width: any, height: any) { const prepared = { width, height }; planarCalls.push(prepared); return prepared; }, dispose() {} };
    },
  });
  const planarApi = planarWindow.__gosx_scene3d_planar_reflector_api;
  const planarOwner: Record<string, any> = {};
  const planarFrame: Record<string, any> = {};
  const prepared = planarApi.renderPlanarReflectorFrame({
    owner: planarOwner,
    device,
    encoder: mockEncoder(),
    environment: { planarReflector: { blurPasses: 2 } },
    frame: planarFrame,
    width: 800,
    height: 450,
  });
  assert.equal(planarCalls[0].options.blurPasses, 2);
  assert.equal(prepared.width, 800);
  assert.equal(prepared.height, 450);
  assert.equal(planarOwner._gosxPlanarReflector, prepared);
  assert.equal(planarFrame.planarReflector, prepared);
  const positional = planarApi.renderPlanarReflectorFrame({}, device, 320, 200, { roughness: 0.2 });
  assert.equal(positional.width, 320);
  assert.equal(positional.height, 200);
  assert.equal(planarCalls[2].options.roughness, 0.2);
});

test("Selena single-context effect/post-chain dispatch and legacy positional effect calls", () => {
  const effectCalls: any[] = [];
  const postCalls: any[] = [];
  const outputView = { label: "post-chain-output" };
  const window = evaluateBridge("selena-effect-bridge.ts", {
    createSelenaEffectController(device: any, options: any) {
      effectCalls.push({ device, options });
      return {
        step(encoder: any, dt: any) { effectCalls.push({ encoder, dt }); },
        draw(pass: any) { effectCalls.push({ pass }); },
        dispose() {},
      };
    },
    createSelenaPostChainController(device: any, descriptor: any) {
      postCalls.push({ device, descriptor });
      return { render(encoder: any, color: any, depth: any) { postCalls.push({ encoder, color, depth }); return outputView; }, dispose() {} };
    },
  });
  const api = window.__gosx_scene3d_selena_effect_api;
  const device = {};
  const encoder = mockEncoder();
  const renderPass = {};
  const owner = {};
  api.renderSelenaFrame({
    owner,
    device,
    encoder,
    renderPass,
    environment: { selenaEffect: { particleCount: 24 } },
    frame: { dt: 0.016 },
    width: 640,
    height: 360,
  });
  assert.equal(effectCalls[0].options.particleCount, 24);
  assert.equal(effectCalls[1].encoder, encoder);
  assert.equal(effectCalls[1].dt, 0.016);
  assert.equal(effectCalls[2].pass, renderPass);

  const colorView = { label: "input-color" };
  const depthView = { label: "input-depth" };
  const postResult = api.renderSelenaFrame({
    owner: {},
    device,
    encoder,
    environment: { selenaPostChain: { passCount: 2 } },
    colorView,
    depthView,
    width: 800,
    height: 450,
  });
  assert.equal(postCalls[0].descriptor.width, 800);
  assert.equal(postCalls[0].descriptor.height, 450);
  assert.equal(postCalls[0].descriptor.passCount, 2);
  assert.equal(postCalls[1].color, colorView);
  assert.equal(postCalls[1].depth, depthView);
  assert.equal(postResult.rendered, true);
  assert.equal(postResult.outputView, outputView);

  const stepOnlyOwner = {};
  const effectCallsBeforeStepOnly = effectCalls.length;
  api.renderSelenaFrame({
    owner: stepOnlyOwner,
    device,
    encoder,
    environment: { selenaEffect: true },
    frame: { dt: 0.01 },
    width: 640,
    height: 360,
  });
  assert.equal(effectCalls.length, effectCallsBeforeStepOnly + 2, "effect settings step without requiring a render pass");
  assert.equal(effectCalls.at(-1).dt, 0.01);

  const legacyOwner = {};
  const legacyStart = effectCalls.length;
  api.renderSelenaFrame(legacyOwner, device, encoder, renderPass, 0.25, { label: "legacy-effect" });
  assert.equal(effectCalls[legacyStart].options.label, "legacy-effect");
  assert.equal(effectCalls[legacyStart + 1].dt, 0.25);
  assert.equal(effectCalls[legacyStart + 2].pass, renderPass);
});

function opticsHarness() {
  const modules: any[] = [];
  const pipelines: any[] = [];
  const buffers: any[] = [];
  const bindGroups: any[] = [];
  const writes: any[] = [];
  const shaderConfigs: any[] = [];
  const encoder = mockEncoder();
  const device = checkGPUBindings({
    queue: { writeBuffer(buffer: any, offset: any, data: any) { writes.push({ buffer, offset, data }); } },
    createShaderModule(descriptor: any) {
      const module = { descriptor, destroyCount: 0, destroy() { this.destroyCount++; } };
      modules.push(module);
      return module;
    },
    createRenderPipeline(descriptor: any) {
      const pipeline = { descriptor, destroyCount: 0, getBindGroupLayout() { return {}; }, destroy() { this.destroyCount++; } };
      pipelines.push(pipeline);
      return pipeline;
    },
    createSampler(descriptor: any) { return { descriptor, destroyCount: 0, destroy() { this.destroyCount++; } }; },
    createBuffer(descriptor: any) {
      const buffer = { descriptor, destroyCount: 0, destroy() { this.destroyCount++; } };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroup(descriptor: any) { const group = { descriptor }; bindGroups.push(group); return group; },
  });
  const window = evaluateBridge("optics-tonemap-bridge.ts", {
    OPTICS_HDR_FORMAT: "rgba16float",
    OPTICS_DISPLAY_GAMUT: "display-p3",
    WGSL_AGX_TONEMAP: "agx",
    WGSL_PBR_NEUTRAL_TONEMAP: "pbr-neutral",
    WGSL_OPTICS_GLARE: "glare",
    createOpticsTonemapWGSL(config: any) { shaderConfigs.push(config); return `shader-${config.mapper}-${config.look}-${config.gamut}`; },
    agxToneMap() {},
    pbrNeutralToneMap() {},
    toneMapOptics() {},
    opticsTonemapParams(config: any) { return new Float32Array([config.exposure ?? 1, config.glareStrength ?? 0]); },
    OPTICS_TONEMAP_WGSL: "default",
    OPTICS_PBR_NEUTRAL_WGSL: "neutral",
    OPTICS_TONEMAP_AGX_WGSL: "agx",
    OPTICS_TONEMAP_PBR_NEUTRAL_WGSL: "neutral",
    OPTICS_TONEMAP_GLARE_WGSL: "glare",
    OPTICS_TONEMAP_DEFAULTS: {},
    createOpticsTonemapShader() {},
    opticsToneMap() {},
    opticsToneMapAgx() {},
    opticsToneMapPbrNeutral() {},
    opticsToneMapParams() {},
    OPTICS_OUTPUT: {},
  });
  return { api: window.__gosx_scene3d_optics_tonemap_api, device, encoder, modules, pipelines, buffers, bindGroups, writes, shaderConfigs };
}

test("optics tonemap renders, caches by mapper/look/gamut/format, and disposes replaced resources", () => {
  const harness = opticsHarness();
  const owner: Record<string, any> = {};
  const sourceView = { label: "source" };
  const outputView = { label: "output" };
  const context = { owner, device: harness.device, encoder: harness.encoder, sourceView, outputView, config: { exposure: 1.25, glare: true, glareStrength: 0.4 }, frame: { opticsTargetFormat: "rgba16float" } };
  assert.equal(harness.api.createOpticsTonemapWGSL instanceof Function, true, "legacy optics exports remain available");
  assert.equal(harness.api.opticsToneMap instanceof Function, true, "legacy CPU tone-map exports remain available");
  const first = harness.api.renderOpticsTonemapFrame(context);
  assert.equal(first.rendered, true);
  assert.equal(first.outputView, outputView);
  assert.equal(first.mapper, "agx");
  assert.equal(first.look, "default");
  assert.equal(first.gamut, "display-p3");
  assert.equal(harness.pipelines.length, 1);
  assert.equal(harness.buffers.length, 1);
  assert.equal(harness.bindGroups.length, 1);
  assert.equal(harness.writes[0].data[0], 1.25);
  assert.equal(harness.encoder.renderPasses.length, 1);

  harness.api.renderOpticsTonemapFrame(context);
  assert.equal(harness.pipelines.length, 1, "same cache key reuses the pipeline");
  assert.equal(harness.buffers.length, 1, "same cache key reuses the uniform buffer");
  assert.equal(harness.bindGroups.length, 1, "same source view reuses its bind group");
  const replacementSource = { label: "replacement-source" };
  harness.api.renderOpticsTonemapFrame({ ...context, sourceView: replacementSource });
  assert.equal(harness.bindGroups.length, 2, "bind groups are cached per source view");

  const keyChanges: Array<{ config: Record<string, any>; format?: string }> = [
    { config: { ...context.config, look: "punchy" } },
    { config: { ...context.config, look: "punchy", gamut: "srgb" } },
    { config: { ...context.config, look: "punchy", gamut: "srgb", mapper: "pbr-neutral" } },
    { config: { ...context.config, look: "punchy", gamut: "srgb", mapper: "pbr-neutral" }, format: "rgba8unorm" },
  ];
  for (let index = 0; index < keyChanges.length; index++) {
    const priorBuffer = harness.buffers.at(-1);
    const change = keyChanges[index];
    const changedContext = {
      ...context,
      config: change.config,
      frame: { opticsTargetFormat: change.format ?? "rgba16float" },
      sourceView: replacementSource,
    };
    const result = harness.api.renderOpticsTonemapFrame(changedContext);
    assert.equal(result.rendered, true);
    assert.equal(result.mapper, change.config.mapper ?? "agx");
    assert.equal(result.gamut, change.config.gamut ?? "display-p3");
    assert.equal(result.look, change.config.look ?? "default");
    assert.equal(priorBuffer.destroyCount, 1, `uniform buffer replaced for cache-key change ${index}`);
    assert.equal(harness.pipelines.length, index + 2);
    assert.equal(harness.pipelines.at(-1).descriptor.fragment.targets[0].format, change.format ?? "rgba16float");
    assert.equal(harness.shaderConfigs.at(-1).mapper, change.config.mapper ?? "agx");
    assert.equal(harness.shaderConfigs.at(-1).gamut, change.config.gamut ?? "display-p3");
    assert.equal(harness.shaderConfigs.at(-1).look, "punchy");
  }
  assert.equal(harness.api.disposeOpticsTonemap(owner), undefined);
  assert.equal(owner._gosxOpticsBridgeState, undefined);
  assert.ok(harness.buffers.every((buffer) => buffer.destroyCount === 1), "all cached uniform buffers are destroyed");
  assert.ok(harness.modules.every((module) => module.destroyCount === 1), "shader modules are released on replacement and disposal");
  assert.equal(harness.pipelines.at(-1).destroyCount, 1);
});

test("single-argument APIs match the lazy dispatcher call shapes", () => {
  const dispatch = readWebGPULazyDispatchSource();
  assert.match(dispatch, /\["studioIBL", "studio_ibl", "StudioIBL"\]/);
  assert.match(dispatch, /\["planarReflector", "planar_reflector", "PlanarReflector"\]/);
  assert.match(dispatch, /"render" \+ m \+ "Frame".*wgpuLazyCtx\(s, encoder, env, frame, null\)/);
  assert.match(dispatch, /renderSelenaFrame\?\.\(wgpuLazyCtx\(s, encoder, env, f, active\)\)/);
  assert.match(dispatch, /renderOpticsTonemapFrame\(context\)/);
});
