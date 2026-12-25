// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBoardWebGPUHarness, createWebGLRendererForPost, FakeWebGLContext } = require("./runtime-test-harness.ts");

// The shared fake records the state calls the overlay phase makes; it predates polygon offset and ALWAYS.
Object.assign(FakeWebGLContext.prototype, {
  ALWAYS: 0x0207,
  POLYGON_OFFSET_FILL: 0x8037,
  polygonOffset(factor, units) { this.ops.push(["polygonOffset", factor, units]); },
});

const CAMERA = { x: 0, y: 0, z: 5, fov: 60, near: 0.1, far: 100 };

function triangle(extra) {
  return Object.assign({ kind: "mesh", color: "#ff9020", materialKind: "standard", vertices: {
    count: 3, positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0.5, 1],
  } }, extra);
}

function bundleFor(api, objects, instanced) {
  return api.createSceneRenderBundle(64, 64, "#000000", CAMERA, objects, [], [], [], [], {}, 0, [], instanced || [], [], [], [], 0, false);
}

function ring(extra) {
  return Object.assign({ id: "ring", kind: "torus", radius: 1, tube: 0.05, count: 1, materialKind: "standard", color: "#00ffcc",
    transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }, extra);
}

function meshDraws(passes) {
  return passes.flatMap((p) => p.draws).filter((d) => d.pipeline && d.pipeline.desc && d.pipeline.desc.depthStencil && d.vertexCount === 3);
}

async function webgpuFixture(objects, instanced) {
  const h = await createBoardWebGPUHarness({ fresh: true });
  h.canvas.width = 64; h.canvas.height = 64;
  const api = h.env.context.__gosx_scene3d_api;
  return { h, api, bundle: bundleFor(api, objects, instanced) };
}

test("overlay routes to its own planner list and never into opaque, alpha or additive", async () => {
  const { api, bundle } = await webgpuFixture([
    triangle({ id: "wall", z: -1 }),
    triangle({ id: "glass", opacity: 0.5, blendMode: "alpha" }),
    triangle({ id: "marker-a", overlay: "always", overlayOrder: 2 }),
    triangle({ id: "marker-b", overlay: "bias", overlayOrder: 1 }),
    triangle({ id: "marker-bad", overlay: "front" }),
  ]);
  const passes = api.prepareScene(bundle).pbrPasses;
  assert.equal(JSON.stringify(passes.overlay.map((o) => o.id).sort()), '["marker-a","marker-b"]');
  const elsewhere = [...passes.opaque, ...passes.alpha, ...passes.additive].map((o) => o.id);
  assert.ok(!elsewhere.includes("marker-a") && !elsewhere.includes("marker-b"));
  assert.ok(elsewhere.includes("marker-bad"), "an unknown mode draws as an ordinary object");
  assert.equal(api.scenePBRObjectRenderPass(passes.overlay[0], null), "overlay");
  assert.equal(api.scenePBRObjectBlendPass(passes.overlay[0], null), "opaque");
});

test("overlay steps sort by order, meshes before batches at a tie, and merge neighbouring meshes", async () => {
  const { api } = await webgpuFixture([]);
  const m = (id, extra) => Object.assign({ id, overlay: "always", materialIndex: 0 }, extra);
  const steps = api.sceneOverlaySteps(
    [m("a", { overlayOrder: 1 }), m("b", { overlayOrder: 1 }), m("c", { overlayOrder: 0, overlay: "bias" }), { id: "plain" }],
    [m("batch", { overlayOrder: 1 }), { id: "skip" }],
    [{ blend: "opaque" }],
  );
  assert.equal(steps.map((s) => (s.mesh ? "batch:" + s.mesh.id : s.mode + ":" + s.objects.map((o) => o.id).join(","))).join(" | "),
    "bias:c | always:a,b | batch:batch");
  assert.equal(api.sceneOverlaySteps([{ id: "plain" }], null, []).length, 0, "no overlays, no steps");
  assert.equal(api.sceneOverlaySteps([], [], []), api.sceneOverlaySteps(null, null, null), "empty frames share one array");
});

test("WebGPU draws overlays last with an always-compare pipeline that never writes depth", async () => {
  const { h, bundle } = await webgpuFixture([
    triangle({ id: "wall" }),
    triangle({ id: "marker", overlay: "always" }),
    triangle({ id: "glass", opacity: 0.5, blendMode: "alpha" }),
  ]);
  const start = h.fake.state.renderPasses.length;
  h.renderer.render(bundle, { width: 64, height: 64 }, { qualityProfile: { tier: "full" } });
  const draws = meshDraws(h.fake.state.renderPasses.slice(start));
  assert.equal(draws.length, 3, "wall, glass and marker each draw once");
  const depth = draws.map((d) => d.pipeline.desc.depthStencil);
  assert.equal(depth.map((d) => d.depthCompare).join(","), "less-equal,less-equal,always", "the marker draws last with depthCompare always");
  assert.equal(depth.map((d) => d.depthWriteEnabled).join(","), "true,false,false");
  assert.equal(depth[2].depthBias, undefined);
  assert.equal(draws[2].pipeline.desc.fragment.targets[0].blend, undefined, "an opaque overlay does not blend");
});

test("WebGPU bias overlay keeps the depth test and adds a negative depth bias", async () => {
  const { h, bundle } = await webgpuFixture([triangle({ id: "wall" }), triangle({ id: "marker", overlay: "bias" })]);
  const start = h.fake.state.renderPasses.length;
  h.renderer.render(bundle, { width: 64, height: 64 }, { qualityProfile: { tier: "full" } });
  const draws = meshDraws(h.fake.state.renderPasses.slice(start));
  const marker = draws.at(-1).pipeline.desc.depthStencil;
  assert.equal(marker.depthCompare, "less-equal");
  assert.equal(marker.depthWriteEnabled, false);
  assert.ok(marker.depthBias < 0 && marker.depthBiasSlopeScale < 0, "bias pulls the marker toward the camera");
  assert.notEqual(draws[0].pipeline, draws.at(-1).pipeline, "overlay uses its own pipeline variant");
});

test("WebGPU overlay keeps its own blend and orders overlays by OverlayOrder", async () => {
  const { h, bundle } = await webgpuFixture([
    triangle({ id: "late", overlay: "always", overlayOrder: 5, color: "#0000ff", opacity: 0.5, blendMode: "alpha" }),
    triangle({ id: "early", overlay: "always", overlayOrder: -1 }),
  ]);
  const start = h.fake.state.renderPasses.length;
  h.renderer.render(bundle, { width: 64, height: 64 }, { qualityProfile: { tier: "full" } });
  const draws = meshDraws(h.fake.state.renderPasses.slice(start));
  assert.equal(draws.length, 2);
  assert.equal(draws[0].pipeline.desc.fragment.targets[0].blend, undefined, "the low-order opaque overlay draws first");
  assert.ok(draws[1].pipeline.desc.fragment.targets[0].blend, "the high-order alpha overlay draws second and blends");
  assert.ok(draws.every((d) => d.pipeline.desc.depthStencil.depthCompare === "always" && d.pipeline.desc.depthStencil.depthWriteEnabled === false));
});

test("WebGPU instanced overlay uses the always-compare pipeline after ordinary batches", async () => {
  const { h, bundle } = await webgpuFixture([triangle({ id: "wall" })], [ring({ id: "plain", color: "#ffffff" }), ring({ id: "marker", overlay: "always" })]);
  assert.equal(bundle.instancedMeshes.map((m) => m.overlay || "-").join(","), "-,always");
  const start = h.fake.state.renderPasses.length;
  h.renderer.render(bundle, { width: 64, height: 64 }, { qualityProfile: { tier: "full" } });
  const draws = h.fake.state.renderPasses.slice(start).flatMap((p) => p.draws).filter((d) => d.pipeline && d.pipeline.desc && d.pipeline.desc.depthStencil && d.instanceCount >= 1 && d.vertexCount > 3);
  assert.equal(draws.length, 2, "both batches draw once");
  assert.equal(draws[0].pipeline.desc.depthStencil.depthCompare, "less-equal");
  assert.equal(draws[1].pipeline.desc.depthStencil.depthCompare, "always");
  assert.equal(draws[1].pipeline.desc.depthStencil.depthWriteEnabled, false);
});

function glOps(canvas) {
  return canvas.getContext("webgl2").ops;
}

test("WebGL2 draws overlays after ordinary passes with depth func ALWAYS, no depth writes, then restores state", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = bundleFor(api, [triangle({ id: "wall" }), triangle({ id: "marker", overlay: "always" })]);
  const gl = glOps(h.canvas);
  const before = gl.length;
  h.renderer.render(bundle, { width: 64, height: 64 }, {});
  const ops = glOps(h.canvas).slice(before);
  const always = ops.findIndex((o) => o[0] === "depthFunc" && o[1] === 0x0207);
  assert.ok(always > 0, "the overlay phase sets depthFunc ALWAYS");
  assert.equal(JSON.stringify(ops[always - 1]), '["depthMask",false]', "overlays never write depth");
  const draws = ops.map((o, i) => (o[0] === "drawArrays" && o[3] === 3 ? i : -1)).filter((i) => i >= 0);
  assert.ok(draws.length >= 2, "both triangles draw");
  assert.ok(draws.some((i) => i < always) && draws.some((i) => i > always), "the wall draws before and the marker after the overlay state");
  const restore = ops.findIndex((o, i) => i > always && o[0] === "depthFunc" && o[1] === 0x0203);
  assert.ok(restore > always, "depthFunc returns to LEQUAL after the overlay phase");
  assert.ok(!ops.some((o) => o[0] === "enable" && o[1] === 0x8037), "always mode does not use polygon offset");
});

test("WebGL2 bias overlay keeps the depth test and enables a negative polygon offset", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = bundleFor(api, [triangle({ id: "wall" }), triangle({ id: "marker", overlay: "bias" })]);
  const before = glOps(h.canvas).length;
  h.renderer.render(bundle, { width: 64, height: 64 }, {});
  const ops = glOps(h.canvas).slice(before);
  const offset = ops.find((o) => o[0] === "polygonOffset");
  assert.ok(offset && offset[1] < 0 && offset[2] < 0, "polygonOffset pulls the marker toward the camera");
  const enable = ops.findIndex((o) => o[0] === "enable" && o[1] === 0x8037);
  const draw = ops.findIndex((o, i) => i > enable && o[0] === "drawArrays");
  const disable = ops.findIndex((o, i) => i > draw && o[0] === "disable" && o[1] === 0x8037);
  assert.ok(enable >= 0 && draw > enable && disable > draw, "polygon offset brackets the overlay draw");
  assert.ok(!ops.some((o) => o[0] === "depthFunc" && o[1] === 0x0207), "bias mode keeps the depth test");
});

test("a scene without overlays issues no overlay state", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = bundleFor(api, [triangle({ id: "wall" })]);
  const before = glOps(h.canvas).length;
  h.renderer.render(bundle, { width: 64, height: 64 }, {});
  const ops = glOps(h.canvas).slice(before);
  assert.ok(!ops.some((o) => o[0] === "polygonOffset" || (o[0] === "depthFunc" && o[1] === 0x0207)));
});

test("scene props normalize overlay on objects and instanced meshes", async () => {
  const { api } = await webgpuFixture([]);
  const state = api.createSceneState({ scene: {
    objects: [{ id: "a", kind: "cube", size: 1, overlay: "always", overlayOrder: 2 }, { id: "b", kind: "cube", size: 1, overlay: "front" }],
    instancedMeshes: [{ id: "i", kind: "torus", count: 1, transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], overlay: "bias", overlayOrder: -3 }],
  } });
  const [a, b] = api.sceneStateObjects(state);
  assert.equal([a.overlay, a.overlayOrder, b.overlay || "-"].join(","), "always,2,-");
  const inst = state.instancedMeshes[0];
  assert.equal([inst.overlay, inst.overlayOrder].join(","), "bias,-3");
});

test("custom overlayBias splits overlay steps and produces distinct WebGPU pipelines", async () => {
  const { h, api, bundle } = await webgpuFixture([
    triangle({ id: "wall" }),
    triangle({ id: "a", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -1, units: -500 } }),
    triangle({ id: "b", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -6, units: -9000 } }),
    triangle({ id: "c", overlay: "bias", overlayOrder: 1 }),
  ]);
  assert.equal(api.sceneOverlayDepthState({ overlay: "bias" }, true), "bias");
  assert.equal(api.sceneOverlayDepthState({ overlay: "bias", overlayBias: { slope: -1, units: -500 } }, true), "bias:-1:-500");
  assert.equal(api.sceneOverlayDepthState({ overlay: "bias", overlayBias: { slope: -2, units: -2000 } }, true), "bias");
  const steps = api.sceneOverlaySteps(
    [
      { id: "a", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -1, units: -500 }, materialIndex: 0 },
      { id: "b", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -6, units: -9000 }, materialIndex: 0 },
      { id: "c", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -6, units: -9000 }, materialIndex: 0 },
    ],
    null,
    [{ blend: "opaque" }],
  );
  assert.equal(steps.length, 2, "different bias splits batch; matching bias merges");
  assert.deepEqual(JSON.parse(JSON.stringify(steps[0].bias)), { slope: -1, units: -500 });
  assert.deepEqual(JSON.parse(JSON.stringify(steps[1].bias)), { slope: -6, units: -9000 });

  const start = h.fake.state.renderPasses.length;
  h.renderer.render(bundle, { width: 64, height: 64 }, { qualityProfile: { tier: "full" } });
  const draws = meshDraws(h.fake.state.renderPasses.slice(start));
  assert.equal(draws.length, 4);
  const biases = draws.slice(1).map((d) => [d.pipeline.desc.depthStencil.depthBiasSlopeScale, d.pipeline.desc.depthStencil.depthBias]);
  assert.deepEqual(biases, [[-1, -500], [-6, -9000], [-2, -2000]]);
  assert.notEqual(draws[1].pipeline, draws[2].pipeline);
  assert.notEqual(draws[2].pipeline, draws[3].pipeline);
});

test("WebGL2 applies per-step custom overlayBias to polygonOffset", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = bundleFor(api, [
    triangle({ id: "wall" }),
    triangle({ id: "a", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -1, units: -500 } }),
    triangle({ id: "b", overlay: "bias", overlayOrder: 2, overlayBias: { slope: -5, units: -8000 } }),
  ]);
  const before = glOps(h.canvas).length;
  h.renderer.render(bundle, { width: 64, height: 64 }, {});
  const offsets = glOps(h.canvas).slice(before).filter((o) => o[0] === "polygonOffset");
  assert.deepEqual(offsets, [["polygonOffset", -1, -500], ["polygonOffset", -5, -8000]]);
});

test("scene props normalize and clamp overlayBias on objects, instanced meshes and ribbons", async () => {
  const { api } = await webgpuFixture([]);
  const state = api.createSceneState({ scene: {
    objects: [
      { id: "a", kind: "cube", size: 1, overlay: "bias", overlayBias: { slope: -999, units: 999999 } },
      { id: "b", kind: "cube", size: 1, overlay: "always", overlayBias: { slope: -5, units: -5000 } },
    ],
    instancedMeshes: [{ id: "i", kind: "torus", count: 1, transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], overlay: "bias", overlayBias: { slope: -3.5, units: -4200 } }],
    ribbons: [{ id: "r", overlay: "bias", overlayBias: { slope: -1.5, units: -800 } }],
  } });
  const [a, b] = api.sceneStateObjects(state);
  assert.deepEqual(JSON.parse(JSON.stringify(a.overlayBias)), { slope: -64, units: 65536 });
  assert.equal(b.overlayBias, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(state.instancedMeshes[0].overlayBias)), { slope: -3.5, units: -4200 });
  assert.deepEqual(JSON.parse(JSON.stringify(state.ribbons.get("r").overlayBias)), { slope: -1.5, units: -800 });
});

test("ribbon applies custom overlayBias on WebGPU pipelines and WebGL2 polygonOffset", async () => {
  const { readBuilt } = require("./built-runtime.ts");
  const ribbonChunk = readBuilt("bootstrap-feature-scene3d-ribbon.js");
  const { runScript } = require("./runtime-test-harness.ts");
  const { h } = await webgpuFixture([]);
  h.env.context.atob = atob;
  runScript(ribbonChunk, h.env.context, "bootstrap-feature-scene3d-ribbon.js");
  const api = h.env.context.__gosx_scene3d_ribbon_api;
  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const proj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const pts = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0]).buffer).toString("base64");
  const pipelines = [];
  const fakePass = {
    setPipeline(p) { pipelines.push(p); },
    setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, drawIndexed() {},
  };
  api.webgpu(fakePass, {
    device: h.fake.device, view, proj, height: 64, format: "bgra8unorm", samples: 1,
    ribbons: [
      { id: "r1", capacity: 4, count: 2, points: pts, headWidth: 1, tailWidth: 1, widthMode: "world", headAlpha: 1, tailAlpha: 1, color: "#fff", blend: "alpha", overlay: "bias", overlayBias: { slope: -1, units: -500 }, rev: 1 },
      { id: "r2", capacity: 4, count: 2, points: pts, headWidth: 1, tailWidth: 1, widthMode: "world", headAlpha: 1, tailAlpha: 1, color: "#fff", blend: "alpha", overlay: "bias", overlayBias: { slope: -5, units: -7000 }, rev: 1 },
    ],
  });
  assert.equal(pipelines.length, 2);
  assert.notEqual(pipelines[0], pipelines[1], "custom ribbon bias gets its own pipeline");
  assert.equal(pipelines[0].desc.depthStencil.depthBias, -500);
  assert.equal(pipelines[0].desc.depthStencil.depthBiasSlopeScale, -1);
  assert.equal(pipelines[1].desc.depthStencil.depthBias, -7000);
  assert.equal(pipelines[1].desc.depthStencil.depthBiasSlopeScale, -5);

  const glh = createWebGLRendererForPost({ fresh: true });
  glh.env.context.atob = atob;
  runScript(ribbonChunk, glh.env.context, "bootstrap-feature-scene3d-ribbon.js");
  const glOpsLog = [];
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, ELEMENT_ARRAY_BUFFER: 6, DYNAMIC_DRAW: 7, STATIC_DRAW: 8,
    FLOAT: 9, CULL_FACE: 10, DEPTH_TEST: 11, LEQUAL: 0x0203, ALWAYS: 0x0207,
    BLEND: 12, SRC_ALPHA: 13, ONE: 14, ONE_MINUS_SRC_ALPHA: 15,
    POLYGON_OFFSET_FILL: 0x8037, TRIANGLES: 16, UNSIGNED_SHORT: 17,
    createShader: () => ({}), shaderSource() {}, compileShader() {},
    getShaderParameter: () => true, deleteShader() {},
    createProgram: () => ({}), attachShader() {}, linkProgram() {},
    getProgramParameter: () => true, deleteProgram() {},
    getUniformLocation: () => ({}),
    createBuffer: () => ({}), deleteBuffer() {}, bindBuffer() {}, bufferData() {}, bufferSubData() {},
    createVertexArray: () => ({}), deleteVertexArray() {}, bindVertexArray() {},
    enableVertexAttribArray() {}, vertexAttribPointer() {},
    useProgram() {}, uniformMatrix4fv() {}, uniform4f() {},
    enable() {}, disable() {}, isEnabled: () => false,
    depthFunc() {}, depthMask() {}, blendFunc() {}, drawElements() {},
    polygonOffset(slope, units) { glOpsLog.push(["polygonOffset", slope, units]); },
  };
  glh.env.context.__gosx_scene3d_ribbon_api.webgl(gl, {
    view, proj, height: 64,
    ribbons: [
      { id: "r1", capacity: 4, count: 2, points: pts, headWidth: 1, tailWidth: 1, widthMode: "world", headAlpha: 1, tailAlpha: 1, color: "#fff", blend: "alpha", overlay: "bias", overlayBias: { slope: -1, units: -500 }, rev: 1 },
      { id: "r2", capacity: 4, count: 2, points: pts, headWidth: 1, tailWidth: 1, widthMode: "world", headAlpha: 1, tailAlpha: 1, color: "#fff", blend: "alpha", overlay: "bias", overlayBias: { slope: -5, units: -7000 }, rev: 1 },
    ],
  });
  assert.deepEqual(glOpsLog, [["polygonOffset", -1, -500], ["polygonOffset", -5, -7000]]);
});

test("retained mesh digest fast path compares overlayBias by value, not reference", async () => {
  const { h, api, bundle } = await webgpuFixture([
    triangle({ id: "m", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -4, units: -100 } }),
  ]);
  const mesh = bundle.meshObjects[0];
  const owner = mesh.resourceOwner || (mesh.resourceOwner = {});
  mesh.retainedGeometry = true;
  mesh.resourceOwner = owner;
  api.prepareScene(bundle);
  const counters = h.env.context.__gosx_scene3d_counters.planner;
  const before = counters.retainedHashFastPaths;
  mesh.overlayBias = { slope: -4, units: -100 };
  api.prepareScene({ ...bundle, meshObjects: [mesh] });
  assert.ok(counters.retainedHashFastPaths > before, "equal overlayBias object value must hit retained digest fast path");
});

test("WebGPU Selena pipelines stay distinct for opaque vs custom overlayBias values sharing one shader", async () => {
  const wgsl = `@vertex fn vertexMain(@location(0) position: vec3f) -> @builtin(position) vec4f { return vec4f(position, 1.0); }
@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }`;
  const makeMat = () => ({
    materialKind: "custom",
    shaderBackend: "selena",
    customVertex: "v",
    customFragment: "f",
    customVertexWGSL: wgsl,
    customFragmentWGSL: wgsl,
    shaderLayout: {
      schemaVersion: "selena.descriptor.v1",
      languageVersion: "selena.lang.v1",
      material: "BiasTest",
      kind: "mesh",
      entryPoints: { vertex: "vertexMain", fragment: "fragmentMain" },
      attributes: [{ location: 0, name: "position", type: "vec3" }],
      textures: [],
      uniformBlock: { size: 64, fields: [{ name: "mvp", type: "mat4", offset: 0, size: 64 }], defaults: [] },
      wgsl: { group: 0, binding: 0 },
      metal: { buffer: 0 },
    },
  });
  const { h, bundle } = await webgpuFixture([
    triangle({ id: "opaque", ...makeMat() }),
    triangle({ id: "bias-a", overlay: "bias", overlayOrder: 1, overlayBias: { slope: -1, units: -500 }, ...makeMat() }),
    triangle({ id: "bias-b", overlay: "bias", overlayOrder: 2, overlayBias: { slope: -5, units: -7000 }, ...makeMat() }),
  ]);
  const start = h.fake.state.renderPasses.length;
  h.renderer.render(bundle, { width: 64, height: 64 }, { qualityProfile: { tier: "full" } });
  const draws = meshDraws(h.fake.state.renderPasses.slice(start));
  assert.equal(draws.length, 3, "expected 3 Selena draws (opaque + 2 custom bias overlays)");
  const p0 = draws[0].pipeline, p1 = draws[1].pipeline, p2 = draws[2].pipeline;
  assert.notEqual(p0, p1, "custom bias-a must not collide with opaque Selena pipeline");
  assert.notEqual(p0, p2, "custom bias-b must not collide with opaque Selena pipeline");
  assert.notEqual(p1, p2, "distinct custom overlayBias values must produce distinct Selena pipelines");
  assert.equal(p0.desc.depthStencil.depthBias, undefined);
  assert.equal(p1.desc.depthStencil.depthBias, -500);
  assert.equal(p2.desc.depthStencil.depthBias, -7000);
});
