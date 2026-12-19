"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createBoardWebGPUHarness, createWebGLRendererForPost, makePointsBundle,
  bundleBoxes, bundleMeshScene,
} = require("./runtime-test-harness.ts");

test("sky fields survive normalization, bundle construction, updates, and removal", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const raw = { sky: { mode: " environment ", topColor: "#0a2e4f", horizonColor: "#cfe6f2",
    bottomColor: "#1c2a33", blur: 0.15, intensity: 1.2 }, envRotation: 1.25 };
  const state = api.createSceneState({ scene: { environment: raw } });
  assert.equal(state.environment.specified, true);
  const bundle = api.createSceneRenderBundle(64, 64, "#000000", {}, [], [], [], [], [],
    state.environment, 0, [], [], [], [], [], 0, false);
  assert.deepEqual(JSON.parse(JSON.stringify(bundle.environment.sky)), { ...raw.sky, mode: "environment" });
  assert.equal(bundle.environment.envRotation, 1.25);
  const updated = api.normalizeSceneEnvironment({ exposure: 2 }, state.environment);
  assert.equal(updated.sky.intensity, 1.2, "an unrelated update retains the sky");
  assert.equal(api.normalizeSceneEnvironment({ sky: null }, updated).sky, null, "explicit null removes the sky");
  assert.equal(api.normalizeSceneEnvironment({ sky: { topColor: "#fff", blur: 3 } }).sky.mode, "gradient");
  assert.equal(api.normalizeSceneEnvironment({ sky: { mode: "environment", intensity: 0 } }).sky.intensity, 1);
  assert.equal(api.normalizeSceneEnvironment({ sky: { mode: "invalid" } }).sky, null);
  assert.equal(api.normalizeSceneEnvironment({}).sky, null);
  assert.equal(api.normalizeSceneEnvironment({ sky: { mode: "gradient" } }).specified, false,
    "a background alone does not replace default environment lighting");
  h.renderer.dispose();
});

test("WebGPU renders opaque depth-writing meshes before sky and clouds at far-plane depth", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  h.canvas.width = h.canvas.height = 64;
  h.fake.device.createRenderBundleEncoder = undefined;
  for (const depthWrite of [true, false]) {
    const objects = bundleBoxes(1, 1);
    objects[0].depthWrite = depthWrite;
    const bundle = bundleMeshScene(api, objects);
    if (bundle.meshObjects?.[0]) bundle.meshObjects[0].depthWrite = depthWrite;
    bundle.environment.sky = {
      mode: "physical",
      clouds: { coverage: 0.45, altitude: 1500, scale: 3000, speed: 8, direction: 90, opacity: 0.85 },
    };
    const start = h.fake.state.renderPasses.length;
    h.renderer.render(bundle, { active: true, nowMS: 0 });
    const draws = h.fake.state.renderPasses.slice(start).flatMap(pass => pass.draws);
    const opaque = draws.map((draw, index) => ({ draw, index })).filter(({ draw }) => draw.pipeline?.desc?.label === "gosx-pbr-opaque");
    const sky = draws.map((draw, index) => ({ draw, index })).filter(({ draw }) => draw.pipeline?.desc?.label === "gosx-sky");
    const clouds = draws.map((draw, index) => ({ draw, index })).filter(({ draw }) => draw.pipeline?.desc?.label === "gosx-clouds");
    assert.equal(opaque.length, 1, "the opaque PBR mesh draws once");
    assert.equal(sky.length, 1, "the sky draws once");
    assert.equal(clouds.length, 1, "the clouds draw once");
    assert.equal(opaque[0].draw.pipeline.desc.depthStencil.depthWriteEnabled, depthWrite);
    if (depthWrite) {
      assert.ok(opaque[0].index < sky[0].index && sky[0].index < clouds[0].index, "opaque meshes precede sky and clouds");
    } else {
      assert.ok(sky[0].index < clouds[0].index && clouds[0].index < opaque[0].index, "sky and clouds precede opaque meshes");
    }
    for (const background of [sky[0].draw, clouds[0].draw]) {
      assert.equal(background.pipeline.desc.depthStencil.depthCompare, "equal");
      assert.equal(background.pipeline.desc.depthStencil.depthWriteEnabled, false);
    }
  }
});

test("WebGPU draws a sky-only scene, keeps depth, and caches format-specific pipelines", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const bundle = makePointsBundle(null); bundle.points = [];
  h.canvas.width = h.canvas.height = 64;
  h.renderer.render(bundle, { width: 64, height: 64 });
  assert.equal(h.fake.state.shaderModules.filter(m => m.label === "gosx-sky").length, 0);
  bundle.environment.sky = { mode: "gradient", topColor: "#123456", horizonColor: "#abcdef", bottomColor: "#102030" };
  for (const post of [false, true, true, false]) {
    bundle.postEffects = post ? [{ kind: "toneMapping" }] : [];
    bundle.msaaSamples = post ? 4 : 1;
    const start = h.fake.state.renderPasses.length;
    h.renderer.render(bundle, { width: 64, height: 64 });
    const passes = h.fake.state.renderPasses.slice(start);
    const draw = passes.flatMap(p => p.draws).find(d => d.pipeline?.desc?.label === "gosx-sky");
    assert.ok(draw, "a sky with no geometry still draws");
    assert.equal(draw.pipeline.desc.depthStencil.depthWriteEnabled, false, "the sky leaves scene depth untouched");
    assert.equal(draw.pipeline.desc.fragment.targets[0].format, post ? "rgba16float" : h.configureCalls.at(-1).format);
  }
  assert.equal(h.fake.state.renderPipelines.filter(p => p.desc.label === "gosx-sky").length, 2);
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-sky"), "gradient");
  bundle.environment.sky = { mode: "environment", horizonColor: "#888888" };
  h.renderer.render(bundle, { width: 64, height: 64 });
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-sky"), "environment-unavailable");
  const start = h.fake.state.renderPasses.length;
  bundle.environment.sky = null;
  h.renderer.render(bundle, { width: 64, height: 64 });
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-sky"), "none");
  assert.ok(h.fake.state.renderPasses.slice(start).some(p => p.descriptor.colorAttachments?.[0]?.loadOp === "clear"));
  h.renderer.dispose();
  assert.ok(h.fake.state.buffers.filter(b => b.size === 176).every(b => b.destroyed));
});

test("WebGL draws sky-only frames and restores the flat background after removal", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const mount = h.env.document.createElement("div"); mount.appendChild(h.canvas);
  const gl = h.canvas.getContext("webgl2");
  const enabled = new Set([gl.CULL_FACE]);
  gl.isEnabled = cap => enabled.has(cap);
  gl.enable = cap => enabled.add(cap); gl.disable = cap => enabled.delete(cap);
  gl.uniform4fv = (location, data) => gl.ops.push(["uniform4fv", location.name, Array.from(data)]);
  gl.createSampler = () => ({}); gl.deleteSampler = () => {};
  gl.samplerParameteri = (...args) => gl.ops.push(["samplerParameteri", ...args]);
  gl.bindSampler = (...args) => gl.ops.push(["bindSampler", ...args]);
  const bundle = makePointsBundle(null); bundle.points = [];
  bundle.environment.sky = { mode: "gradient", topColor: "#fff", horizonColor: "#999", bottomColor: "#000" };
  assert.doesNotThrow(() => h.renderer.render(bundle, { width: 320, height: 180 }));
  assert.equal(mount.getAttribute("data-gosx-scene3d-sky"), "gradient");
  bundle.environment.sky = { mode: "environment" };
  h.renderer.render(bundle, { width: 320, height: 180 });
  assert.equal(mount.getAttribute("data-gosx-scene3d-sky"), "environment-unavailable");
  bundle.environment.sky = null;
  h.renderer.render(bundle, { width: 320, height: 180 });
  assert.equal(mount.getAttribute("data-gosx-scene3d-sky"), "none");
  assert.deepEqual(h.warnLog, []);
  assert.ok(gl.ops.some(op => op[0] === "samplerParameteri" && op[2] === gl.TEXTURE_MIN_FILTER && op[3] === gl.LINEAR_MIPMAP_LINEAR),
    "image skies use the requested mip level without changing the shared texture");
  assert.deepEqual(gl.ops.filter(op => op[0] === "bindSampler").at(-1), ["bindSampler", 0, null]);
  assert.equal(enabled.has(gl.CULL_FACE), true, "sky restores culling for world geometry");
  h.renderer.dispose();
});

test("unconfigured standard materials get a hemisphere without changing authored light or environment values", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const normalize = api.normalizeSceneEnvironment, resolve = api.sceneResolveLightingEnvironment;
  const empty = normalize(null);
  const fallback = resolve(empty, false);
  assert.equal(fallback.lightModel, "physical");
  assert.ok(fallback.skyIntensity > fallback.groundIntensity && fallback.groundIntensity > 0);
  assert.equal(empty.skyIntensity, 0);
  assert.equal(empty.specified, false);
  assert.notEqual(fallback._envHash, empty._envHash);
  assert.equal(resolve(normalize({ sky: { mode: "gradient" } }), false).skyIntensity, fallback.skyIntensity);
  for (const authored of [{ ambientIntensity: 0 }, { skyIntensity: 0 }, { groundIntensity: 0 },
    { ambientColor: "#000000" }, { exposure: 1 }, { envMap: "studio.hdr" }, { lightModel: "physical" },
    { sky: { mode: "physical" } }, { ambientIntensity: .23 }, { ambientIntensity: "var(--ambient)" }]) {
    const norm = normalize(authored);
    for (const env of [authored, norm]) {
      const result = resolve(env, false);
      assert.equal(result.skyIntensity, norm.skyIntensity, JSON.stringify(authored));
      assert.equal(result.ambientIntensity, norm.ambientIntensity);
      assert.equal(result.lightModel, norm.lightModel);
    }
  }
  assert.equal(resolve(normalize({}), true).skyIntensity, 0);
  assert.equal(resolve({}, true).skyIntensity, .12);
  const black = normalize({ ambientIntensity: 0 });
  assert.equal(resolve(normalize({ sky: { mode: "gradient" } }, black), false).ambientIntensity, 0);
});
