"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBoardWebGPUHarness, makePointsBundle, flushAsyncWork } = require("./runtime-test-harness.ts");

test("WebGPU sharpen creates its pipeline on the first frame without falling back to WebGL", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const bundle = makePointsBundle({ id: "sharpen-regression", count: 1, positions: [0, 0, 0] });
  bundle.postEffects = [{ kind: "sharpen", strength: 0.8, clamp: 0.2 }];

  h.renderer.render(bundle, { width: 1920, height: 1080 });
  await flushAsyncWork();

  const pipelines = h.fake.state.renderPipelines;
  assert.ok(pipelines.some((pipeline: any) => pipeline.desc.label === "gosx-post-sharpen" || pipeline.desc.label === "gosx-post-canvas-sharpen"),
    "the first sharpen frame must create a WebGPU sharpen pipeline");
  assert.equal(h.fake.state.renderPasses.at(-1)?.draws[0]?.pipeline.desc.label, "gosx-post-present",
    "the rendered frame must finish on the WebGPU presentation pipeline");
});

test("MSAA sharpen skips post depth and depth targets follow same-size sample/force transitions", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const bundle = makePointsBundle({ id: "sharpen-depth-target", count: 1, positions: [0, 0, 0] });
  bundle.postEffects = [{ kind: "sharpen", strength: 0.8, clamp: 0.2 }];
  const render = async () => { h.renderer.render(bundle, { width: 640, height: 480 }); await flushAsyncWork(); };
  const textureForView = (view: any) => h.fake.state.textures.find((texture: any) => texture.id === view?.textureId);

  try {
    bundle.msaaSamples = 4;
    await render();
    const msaaMain = h.fake.state.renderPasses.findLast((pass: any) => pass.descriptor?.colorAttachments?.some((attachment: any) => attachment.resolveTarget));
    const sceneColor = textureForView(msaaMain?.descriptor.colorAttachments[0].resolveTarget);
    assert.ok(sceneColor, "MSAA main color resolves into the post scene target");
    assert.equal(h.fake.state.textures.some((texture: any) => texture.desc?.format === "depth24plus" &&
      texture.desc.sampleCount == null && String(texture.desc.size) === String(sceneColor.desc.size)), false,
    "MSAA sharpen-only allocates no single-sample post depth target");

    bundle.environment = { hairSSS: true };
    await render();
    const depthResolve = h.fake.state.renderPasses.findLast((pass: any) => pass.descriptor?.label === "gosx-post-depth-resolve");
    const forcedDepth = textureForView(depthResolve?.descriptor.depthStencilAttachment?.view);
    assert.ok(forcedDepth && forcedDepth.desc.format === "depth24plus" && !forcedDepth.destroyed,
      "forced MSAA depth consumers retain a live resolve target");

    bundle.environment = {};
    await render();
    assert.equal(forcedDepth.destroyed, true, "removing the force consumer releases the same-size post depth target");

    bundle.msaaSamples = 1;
    await render();
    const oneXMain = h.fake.state.renderPasses.findLast((pass: any) => pass.descriptor?.depthStencilAttachment &&
      pass.descriptor?.colorAttachments?.length && textureForView(pass.descriptor.depthStencilAttachment.view)?.desc?.format === "depth24plus");
    const oneXDepth = textureForView(oneXMain?.descriptor.depthStencilAttachment.view);
    assert.ok(oneXDepth && oneXDepth.desc.format === "depth24plus" && !oneXDepth.destroyed,
      "single-sample rendering keeps its scene depth attachment");

    bundle.msaaSamples = 4;
    await render();
    assert.equal(oneXDepth.destroyed, true, "returning to MSAA sharpen releases the no-longer-needed depth target");
  } finally { h.renderer.dispose(); }
});
