// The real dispatch code: a feature that is switched off frees its GPU memory,
// and a changed setting takes effect.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { readWebGPULazyDispatchSource } = createRequire(import.meta.url)("./scene3d-lazy-dispatch-source.ts");
import { loadVisBuffer, gridBundle } from "./scene3d-visbuffer-harness.mts";
import * as cascades from "../runtime/scene3d/radiance-cascades-wgpu.mts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(import.meta.url)(path.join(HERE, "../runtime/node_modules/typescript"));
const ON = { enabled: true };

function renderer() {
  const harness = loadVisBuffer();
  const context: any = harness.context;
  Object.assign(context, cascades, { WGPU_SURFACE_SLOTS: [], wgpuFillMaterialTextures() {} });
  for (const source of [readWebGPULazyDispatchSource(), fs.readFileSync(path.join(HERE, "../runtime/scene3d/radiance-cascades-bridge.ts"), "utf8")]) {
    vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  }
  const pass = (label: string) => { harness.calls.passes.push(label); return new Proxy({}, { get: () => () => {} }); };
  const encoder = { clearBuffer() {}, copyTextureToTexture() {}, copyBufferToBuffer() {},
    beginComputePass: (d: any) => pass(d.label), beginRenderPass: (d: any) => pass(d.label) };
  const owner: any = { device: harness.device, gpuRes: {}, drawState: { shadowSlots: [] } };
  const frame = (environment: any, width = 960, height = 540) => {
    const bundle = { ...gridBundle(8), environment };
    harness.calls.passes.length = 0;
    const f = { bundle, cam: {}, width, height, scaledW: width, scaledH: height, usePostProcessing: true,
      viewProj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0.5, 1], cameraPos: [0, 0, 5] };
    context.wgpuLazyPreFrame(owner, encoder, bundle, f);
    context.wgpuLazyRadianceCascades(owner, encoder, f, environment, {});
    return harness.calls.passes.join(",");
  };
  return { ...harness, owner, frame };
}

test("switching the visibility buffer or radiance cascades off frees their textures", () => {
  for (const environment of [{ visBuffer: ON }, { radianceCascades: ON }]) {
    const { frame, liveTextureBytes } = renderer();
    frame(environment);
    assert.ok(liveTextureBytes() > 960 * 540, "the feature allocated nothing");
    frame({});
    assert.equal(liveTextureBytes(), 0, "textures outlived " + Object.keys(environment));
    frame(environment);
    assert.ok(liveTextureBytes() > 960 * 540, "the feature did not come back");
  }
});

test("removing hybridSW stops the software rasterizer", () => {
  const { frame } = renderer();
  assert.match(frame({ visBuffer: { enabled: true, hybridSW: true } }), /sw-raster/);
  assert.doesNotMatch(frame({ visBuffer: ON }), /sw-raster/);
  assert.match(frame({ visBuffer: { enabled: true, hybridSW: true } }), /sw-raster/);
});

test("a resize sets the radiance ray spacing again", () => {
  const { frame, owner } = renderer();
  const spacing = () => owner._gosxRadianceCascadesController.controller.getConfig().baseProbeSpacing;
  frame({ radianceCascades: ON }, 1920, 1080);
  assert.equal(spacing(), 30);
  frame({ radianceCascades: ON }, 480, 270);
  assert.equal(spacing(), 7.5);
});
