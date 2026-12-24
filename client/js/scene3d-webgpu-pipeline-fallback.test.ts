"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const {
  createBoardWebGPUHarness, flushAsyncWork, createContext, FakeElement, bundleMeshScene,
  waterPerfShapeEntry, waterSeedSelenaFixture, waterSurfaceSelenaFixture, waterCausticsSelenaFixture,
  installManualRAF, installManualTimers, runScript, bootstrapRuntimeSource,
  bootstrapFeatureScene3DSource, bootstrapFeatureScene3DWebGLSource, bootstrapFeatureScene3DWebGPUSource, bootstrapFeatureEnginesSource,
} = require("./runtime-test-harness.ts");

const validationMessage = "RenderPipeline with 'gosx-post' label is invalid\nValidation Error in CommandEncoder::finish, label 'gosx-frame'\n" + "validation detail ".repeat(30);

async function failureHarness(pattern, mode = "scope", options = {}) {
  const events = [], warnings = [], stack = [], listeners = new Set();
  const harness = await createBoardWebGPUHarness({
    fresh: true,
    ...options,
    configureDevice(device, state, env) {
      env.context.__gosx_emit = (level, category, message, detail) => events.push({ message, detail });
      env.context.console = { warn: message => warnings.push(message), error() {}, log() {} };
      // These cases exercise the synchronous compatibility/error-scope path.
      // Async rejection coverage lives with the first-frame pipeline tests.
      device.createComputePipelineAsync = undefined;
      device.pushErrorScope = (filter) => stack.push({ filter, error: null });
      device.popErrorScope = () => {
        const error = stack.pop().error;
        return error && options.deferValidation ? options.deferValidation(error) : Promise.resolve(error);
      };
      device.addEventListener = (kind, callback) => { if (kind === "uncapturederror") listeners.add(callback); };
      device.removeEventListener = (kind, callback) => listeners.delete(callback);
      for (const method of ["createRenderPipeline", "createComputePipeline"]) {
        const create = device[method];
        device[method] = (descriptor) => {
          assert.equal(stack.at(-1).filter, "validation", "every pipeline must have its own validation scope");
          if (pattern.test(descriptor.label)) {
            if (mode === "throw") throw new Error(validationMessage);
            stack.at(-1).error = { message: validationMessage };
          }
          return create(descriptor);
        };
      }
    },
  });
  harness.env.context.__gosx_emit = (level, category, message, detail) => events.push({ message, detail });
  harness.env.context.console = { warn: (message) => warnings.push(message), error() {}, log() {} };
  await flushAsyncWork();
  const scene = bundleMeshScene(harness.env.context.__gosx_scene3d_api,
    [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", material: "m", wireframe: false }]);
  return { ...harness, events, warnings, listeners, stack, scene };
}

async function frames(h, count = 20) {
  for (let i = 0; i < count; i++) {
    assert.doesNotThrow(() => h.renderer.render(h.scene, { width: 64, height: 64 }, { nowMS: i * 17, active: true }));
    await flushAsyncWork();
  }
}

for (const [label, kind] of [
  ["toneMapping", "toneMapping"], ["bloomBright", "bloom"], ["contactShadows", "contactShadows"],
]) {
  test(`WebGPU rejects ${kind} once, keeps other effects and rendering, and publishes the exact error`, async () => {
    const h = await failureHarness(new RegExp("^gosx-post-" + label + "$"));
    h.scene.postEffects = [{ kind }, { kind: "fxaa" }];
    await frames(h);
    assert.equal(h.renderer.getFailureReason(), "");
    const diagnostic = h.renderer.diagnostics();
    assert.deepEqual(Array.from(diagnostic.disabledPipelinePasses), [kind]);
    assert.equal(diagnostic.pipelineFailures[0].message, validationMessage);
    assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 1);
    assert.equal(h.warnings.length, 1);
    assert.equal(h.events.find(event => event.message === "pipeline-failed").detail.error, validationMessage);
    assert.ok(h.fake.state.renderPasses.some(pass => pass.draws.some(draw => draw.pipeline && /^gosx-post-(canvas-)?fxaa$/.test(draw.pipeline.desc.label))));
    assert.equal(h.fake.state.renderPasses.some(pass => pass.pipelines.some(pipeline => pipeline.desc.label === "gosx-post-" + label)), false);
    assert.ok(h.fake.state.submitCount > 10, "raw scene and remaining effects must keep presenting frames");
    assert.equal(h.stack.length, 0, "aborted frames must pop the frame scope");
    h.renderer.dispose();
  });
}

for (const mode of ["scope", "throw"]) {
  test(`WebGPU core pipeline ${mode} failure stops encoding and requests WebGL2 once`, async () => {
    const h = await failureHarness(/^gosx-pbr-opaque$/, mode);
    await frames(h);
    assert.equal(h.renderer.getFailureReason(), "webgpu-pipeline-failed");
    assert.equal(h.renderer.diagnostics().pipelineCoreError, validationMessage);
    assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 1);
    assert.equal(h.events.find(event => event.message === "pipeline-failed").detail.action, "webgl2-fallback");
    assert.equal(h.warnings.length, 1);
    assert.equal(h.fake.state.renderPasses.some(pass => pass.pipelines.some(pipeline => /^gosx-pbr-opaque$/.test(pipeline.desc.label))), false);
    assert.equal(h.stack.length, 0);
    h.renderer.dispose();
    assert.equal(h.listeners.size, 0);
  });
}

test("WebGPU never binds pending pipelines and resumes after validation", async () => {
  const h = await failureHarness(/does-not-match/);
  h.renderer.render(h.scene, { width: 64, height: 64 });
  assert.equal(h.fake.state.renderPasses.some(pass => pass.pipelines.length > 0), false);
  assert.ok(h.fake.state.submitCount > 0, "valid work encoded before a pending pipeline must reach the GPU");
  assert.ok(h.fake.state.renderPasses.every(pass => pass.ended), "the suspended render pass must close before submission");
  await flushAsyncWork();
  await frames(h, 4);
  assert.ok(h.fake.state.renderPasses.some(pass => pass.draws.length > 0));
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 0);
  assert.equal(h.env.fetchCalls.filter(call => call.url.includes("pipeline-recovery")).length, 0);
  h.renderer.dispose();
});

test("WebGPU retains detail resources across pipeline validation and presents the resumed frame", async t => {
  const h = await failureHarness(/does-not-match/);
  t.after(() => h.renderer.dispose());
  const create = h.fake.device.createRenderPipeline;
  h.fake.device.createRenderPipeline = descriptor => {
    const pipeline = create(descriptor);
    if (descriptor.label === "detail-atlas-bake") pipeline.getBindGroupLayout = () => ({});
    return pipeline;
  };
  const context = h.canvas.getContext("webgpu"), currentTexture = context.getCurrentTexture;
  let presented = 0;
  context.getCurrentTexture = () => { presented++; return currentTexture(); };
  h.scene.materials[0].detail = { ground: { scale: 3 }, fadeStart: 5, fadeEnd: 12 };
  await frames(h, 12);
  assert.equal(h.fake.state.renderPipelines.filter(p => p.desc.label === "detail-atlas-bake").length, 1,
    "a suspended bake must retain its pipeline instead of allocating again on every retry");
  assert.equal(h.fake.state.textures.filter(texture => texture.desc.label === "detail-atlas").length, 1);
  assert.ok(presented > 0, "validated detail materials must allow a frame to reach the canvas");
  assert.equal(h.renderer.getFailureReason(), "");
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 0);
});

test("WebGPU disposes detail atlases even when their first bake is still pending", async () => {
  const h = await failureHarness(/does-not-match/);
  h.scene.materials[0].detail = { ground: { scale: 3 } };
  h.renderer.render(h.scene, { width: 64, height: 64 });
  await flushAsyncWork();
  h.renderer.render(h.scene, { width: 64, height: 64 });
  const atlases = h.fake.state.textures.filter(texture => texture.desc.label === "detail-atlas");
  assert.equal(atlases.length, 1);
  assert.equal(atlases[0].destroyed, undefined);
  h.renderer.dispose();
  assert.equal(atlases[0].destroyed, true, "disposing a suspended frame must release its retained atlas");
  await flushAsyncWork();
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 0);
});

test("a newly enabled post pass preserves water simulation commands while its pipelines validate", async () => {
  const h = await failureHarness(/does-not-match/);
  const api = h.env.context.__gosx_scene3d_api;
  h.scene.waterSystems = api.createSceneState({ scene: { waterSystems: [{ id: "pending-water", grid: 4, seedDrops: 1 }] } }).waterSystems;
  await frames(h, 8);
  const dispatches = label => h.fake.state.computePasses.flatMap(pass => pass.dispatches).filter(dispatch => dispatch.pipeline.desc.label === label).length;
  assert.equal(dispatches("gosx-water-seed-drops"), 1);
  const beforeSteps = dispatches("gosx-water-step"), beforeSubmits = h.fake.state.submitCount;
  h.scene.postEffects = [{ kind: "fxaa" }];
  h.renderer.render(h.scene, { width: 64, height: 64 }, { nowMS: 170, active: true });
  assert.equal(dispatches("gosx-water-step"), beforeSteps, "known pending post pipelines pause before simulation advances");
  assert.equal(h.fake.state.submitCount, beforeSubmits, "preparation submits no incomplete frame");
  assert.ok(h.fake.state.renderPasses.every(pass => pass.ended));
  await flushAsyncWork();
  for (let i = 0; i < 8; i++) {
    h.renderer.render(h.scene, { width: 64, height: 64 }, { nowMS: 187 + i * 17, active: true });
    await flushAsyncWork();
  }
  assert.equal(dispatches("gosx-water-seed-drops"), 1, "retries must preserve the simulation seed state");
  assert.ok(h.fake.state.renderPasses.some(pass => pass.draws.some(draw => draw.pipeline && /^gosx-post-(canvas-)?fxaa$/.test(draw.pipeline.desc.label))));
  assert.equal(h.renderer.getFailureReason(), "");
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 0);
  h.renderer.dispose();
});

test("uncaptured optional and unexpected core errors degrade once and detach on disposal", async () => {
  const h = await failureHarness(/does-not-match/);
  const listener = Array.from(h.listeners)[0];
  let prevented = 0;
  for (let i = 0; i < 5; i++) listener({ error: { message: validationMessage }, preventDefault() { prevented++; } });
  await flushAsyncWork();
  assert.deepEqual(Array.from(h.renderer.diagnostics().disabledPipelinePasses), ["post"]);
  await frames(h);
  assert.equal(h.renderer.getFailureReason(), "");
  assert.ok(h.fake.state.submitCount > 10);
  const unexpected = "Validation Error: unexpected attachment mismatch";
  for (let i = 0; i < 5; i++) listener({ error: { message: unexpected }, preventDefault() { prevented++; } });
  await flushAsyncWork();
  assert.equal(h.renderer.getFailureReason(), "webgpu-pipeline-failed");
  assert.equal(h.renderer.diagnostics().pipelineCoreError, unexpected);
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 2);
  assert.equal(h.warnings.length, 2);
  assert.equal(prevented, 10);
  h.renderer.dispose();
  assert.equal(h.listeners.size, 0);
  listener({ error: { message: "late error" } });
  assert.equal(h.warnings.length, 2);
});

test("the honesty gate swaps a core-failed WebGPU scene to WebGL2 on a replacement canvas", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "pipeline-fallback-scene";
  const events = [];
  let diagnostics = { ready: true, pipelineCoreError: "" };
  let disposed = 0;
  const env = createContext({
    elements: [mount], enableWebGPU: true, enableWebGL2: true,
    navigatorGPU: {
      requestAdapter: async () => ({ requestDevice: async () => ({ lost: new Promise(() => {}), features: new Set(), limits: {} }) }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: { "/gosx/bootstrap-feature-scene3d-webgl.js": { text: bootstrapFeatureScene3DWebGLSource }, "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource } },
    manifest: { runtime: { path: "/gosx/runtime.wasm" }, engines: [{
      id: "pipeline-fallback", component: "GoSXScene3D", kind: "surface", mountId: mount.id, jsExport: "GoSXScene3D",
      props: { width: 320, height: 180, preferWebGPU: true, autoRotate: true,
        scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] } },
    }] },
  });
  const timers = installManualTimers(env.context), raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_emit = (level, category, message, detail) => events.push({ message, detail });
  env.context.__gosx_scene3d_webgpu_api = { createRenderer(canvas) {
    canvas.__webgpuClaimed = true;
    return { kind: "webgpu", render() {}, diagnostics: () => diagnostics, dispose() { disposed++; } };
  } };
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  raf.flush(16);
  await flushAsyncWork();
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  const firstCanvas = mount.children[0];
  diagnostics = { ready: true, pipelineCoreError: validationMessage };
  timers.runInterval(2000);
  await flushAsyncWork();
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-pipeline-failed");
  assert.notEqual(mount.children[0], firstCanvas);
  assert.ok(mount.children[0].contextCalls.some(call => call.kind === "webgl2"));
  for (let i = 0; i < 5; i++) timers.runInterval(2000);
  assert.equal(disposed, 1);
  assert.equal(events.filter(event => event.message === "render-watchdog-recovery").length, 1);
});

test("an invalid core compute pipeline requests fallback without dispatching", async () => {
  const h = await failureHarness(/^gosx-water-step$/);
  h.scene.waterSystems = h.env.context.__gosx_scene3d_api.createSceneState({ scene: { waterSystems: [{ id: "invalid-step", grid: 4 }] } }).waterSystems;
  await frames(h, 5);
  assert.equal(h.renderer.getFailureReason(), "webgpu-pipeline-failed");
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 1);
  assert.equal(h.renderer.diagnostics().pipelineFailures[0].label, "gosx-water-step");
  assert.equal(h.fake.state.computePasses.length, 0);
  h.renderer.dispose();
});

test("reflection capture rejection disables reflections and keeps the ocean rendering", async () => {
  const h = await failureHarness(/^gosx-reflection-capture$/);
  h.scene.environment = { sky: { mode: "physical" }, ocean: { reflections: { mode: "ssr+planar", resolution: 0.5, strength: 0.8 } } };
  await frames(h);
  assert.equal(h.renderer.getFailureReason(), "");
  assert.deepEqual(Array.from(h.renderer.diagnostics().disabledPipelinePasses), ["reflections"]);
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 1);
  assert.ok(h.fake.state.renderPasses.some(pass => pass.draws.some(draw => draw.pipeline && draw.pipeline.desc.label === "gosx-ocean")));
  assert.equal(h.fake.state.renderPasses.some(pass => pass.pipelines.some(pipeline => pipeline.desc.label === "gosx-reflection-capture")), false);
  h.renderer.dispose();
});

test("pipeline settlement wakes a static scene through its resource-ready event", async () => {
  const h = await failureHarness(/does-not-match/);
  const events = [];
  h.canvas.dispatchEvent = event => events.push(event.type);
  h.renderer.render(h.scene, { width: 64, height: 64 });
  await flushAsyncWork();
  assert.ok(events.includes("gosx:scene3d:resource-ready"));
  h.renderer.dispose();
});

test("the capability probe rejects asynchronously invalid canvas configuration", async () => {
  const error = "Validation Error: canvas format unsupported";
  const env = createContext({ enableWebGPU: true, navigatorGPU: {
    requestAdapter: async () => ({ requestDevice: async () => ({
      features: new Set(), limits: {}, lost: new Promise(() => {}),
      pushErrorScope(filter) { assert.equal(filter, "validation"); },
      popErrorScope() { return Promise.resolve({ message: error }); },
    }) }),
    getPreferredCanvasFormat: () => "rgba8unorm",
  } });
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  const probe = env.context.__gosx_scene3d_webgpu_probe();
  assert.equal(probe.ready, false);
  assert.match(probe.error, /canvas configure failed/);
  assert.ok(probe.error.includes(error));
});

test("lazy authored water pipelines preserve the initial seed across validation waits", async () => {
  const h = await failureHarness(/does-not-match/);
  const api = h.env.context.__gosx_scene3d_api;
  h.scene.waterSystems = api.createSceneState({ scene: { waterSystems: [Object.assign(waterPerfShapeEntry(false), { resolution: 16, surfaceResolution: 3, seedDrops: 1 })] } }).waterSystems;
  await frames(h, 30);
  const seeded = h.fake.state.computePasses.flatMap(pass => pass.dispatches).filter(dispatch => dispatch.pipeline.desc.label === "gosx-selena-compute-" + waterSeedSelenaFixture.layout.material);
  assert.equal(h.renderer.getFailureReason(), "", JSON.stringify(h.renderer.diagnostics().pipelineFailures));
  assert.equal(seeded.length, 1, "validation must settle before the initial seed is marked consumed");
  for (const fixture of [waterSurfaceSelenaFixture, waterCausticsSelenaFixture]) {
    assert.ok(h.fake.state.renderPasses.some(pass => pass.draws.concat(pass.drawIndexeds).some(draw => draw.pipeline && draw.pipeline.desc.fragment?.module?.code?.trim() === fixture.wgsl.trim())),
      fixture.layout.material + " must draw after validation settles");
  }
  assert.equal(h.renderer.getFailureReason(), "");
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 0);
  h.renderer.dispose();
});

for (const mode of ["scope", "throw"]) {
  test(`WebGPU ${mode} pipeline rejection reaches the mount's real WebGL2 fallback`, async () => {
    const h = await failureHarness(/^gosx-pbr-opaque$/, mode);
    h.renderer.dispose();
    const mount = new FakeElement("div", null);
    mount.id = "real-pipeline-fallback";
    const env = createContext({
      elements: [mount], enableWebGPU: true, enableWebGL2: true,
      navigatorGPU: {
        requestAdapter: async () => ({ requestDevice: async () => h.fake.device }),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
      fetchRoutes: { "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource } },
      manifest: { runtime: { path: "/gosx/runtime.wasm" }, engines: [{
        id: "real-pipeline-fallback", component: "GoSXScene3D", kind: "surface", mountId: mount.id, jsExport: "GoSXScene3D",
        props: { width: 320, height: 180, preferWebGPU: true, autoRotate: true,
          scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] } },
      }] },
    });
    for (const key of ["GPUBufferUsage", "GPUTextureUsage", "GPUShaderStage"]) env.context[key] = h.env.context[key];
    const timers = installManualTimers(env.context), raf = installManualRAF(env.context);
    runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
    env.context.__gosx_emit = (level, category, message, detail) => h.events.push({ message, detail });
    runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
    runScript(bootstrapFeatureScene3DWebGPUSource, env.context, "bootstrap-feature-scene3d-webgpu.js");
    const factory = env.context.__gosx_scene3d_webgpu_api.createRenderer;
    let firstCanvas: any, activeRenderer: any, oldRenderCalls = 0;
    const retired: { listener?: (event: { error: { message: string } }) => void } = {};
    env.context.__gosx_scene3d_webgpu_api.createRenderer = (canvas, options) => {
      firstCanvas = canvas;
      activeRenderer = factory(canvas, options);
      const render = activeRenderer.render.bind(activeRenderer);
      activeRenderer.render = (...args: unknown[]) => {
        oldRenderCalls++;
        return render(...args);
      };
      return activeRenderer;
    };
    timers.runDelay(0);
    let oldRenderCallsAtFallback: number | undefined;
    for (let frame = 0; frame < 20; frame++) {
      // Drive real validation until the mount hands control to WebGL.
      if (activeRenderer && oldRenderCallsAtFallback === undefined) {
        retired.listener ??= h.listeners.values().next().value;
        activeRenderer.render(h.scene, { width: 320, height: 180 });
      }
      raf.flush(frame * 17); await flushAsyncWork(); timers.runInterval(2000);
      if (mount.getAttribute("data-gosx-scene3d-renderer") === "webgl") {
        oldRenderCallsAtFallback ??= oldRenderCalls;
        assert.ok(raf.count() <= 1, "fallback must not leave competing animation loops");
      }
    }
    const handle = mount.__gosxScene3DHandle;
    try {
      assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
      assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-pipeline-failed");
      assert.notEqual(mount.children[0], firstCanvas);
      assert.ok(mount.children[0].contextCalls.some(call => call.kind === "webgl2"));
      assert.equal(env.fetchCalls.filter(call => call.url.includes("pipeline-recovery")).length, 0);
      assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 1);
      assert.equal(h.fake.state.renderPasses.some(pass => pass.pipelines.some(pipeline => pipeline.desc.label === "gosx-pbr-opaque")), false);
      assert.equal(oldRenderCallsAtFallback, oldRenderCalls, "the retired renderer must stop receiving frames after replacement");
      assert.equal(h.listeners.size, 0, "the old GPU error listener must be detached");
      // An error already queued at disposal may still reach the old listener.
      assert.ok(retired.listener, "the mount installed a GPU error listener");
      const warnings = h.warnings.length;
      const canvas = mount.children[0];
      await Promise.resolve().then(() => retired.listener!({ error: { message: "late attachment mismatch" } }));
      raf.flush(400);
      await flushAsyncWork();
      assert.equal(h.warnings.length, warnings);
      assert.equal(mount.children[0], canvas);
      assert.equal(oldRenderCalls, oldRenderCallsAtFallback, "late GPU errors must not revive the retired renderer");
      assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl", "the replacement renderer remains current");
    } finally { if (handle) handle.dispose(); }
  });
}

test("WebGPU recovery works without a separate recovery asset", async () => {
  const h = await failureHarness(/^gosx-pbr-opaque$/, "scope", {
    fetchRoutes: { "/gosx/bootstrap-feature-scene3d-pipeline-recovery.js": { text: "" } },
  });
  await frames(h);
  assert.equal(h.renderer.getFailureReason(), "webgpu-pipeline-failed");
  assert.equal(h.renderer.diagnostics().pipelineCoreError, validationMessage);
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 1);
  assert.equal(h.env.fetchCalls.filter(call => call.url.includes("pipeline-recovery")).length, 0);
  h.renderer.dispose();
});

test("core recovery remains available without the shared render-truth API", async () => {
  const h = await failureHarness(/^gosx-pbr-opaque$/);
  delete h.env.context.__gosx_scene3d_render_truth_api;
  await frames(h);
  assert.equal(h.renderer.getFailureReason(), "webgpu-pipeline-failed");
  assert.equal(h.renderer.diagnostics().pipelineCoreError, validationMessage);
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 1);
  h.renderer.dispose();
});

test("disposing before validation settles leaves the retired renderer silent", async () => {
  const pending = [];
  const h = await failureHarness(/^gosx-pbr-opaque$/, "scope", {
    deferValidation: error => new Promise(resolve => pending.push(() => resolve(error))),
  });
  h.renderer.render(h.scene, { width: 64, height: 64 });
  assert.ok(pending.length > 0, "a rejected pipeline must still be waiting for validation");
  assert.ok(h.renderer.diagnostics().pipelinePending > 0);
  h.renderer.dispose();
  for (const settle of pending) settle();
  await flushAsyncWork();
  assert.equal(h.events.filter(event => event.message === "pipeline-failed").length, 0);
  assert.equal(h.warnings.length, 0);
});


for (const effect of ["toneMapping", "colorGrade"]) test(`WebGPU canvas post pipeline rejection preserves HDR effects (${effect})`, async t => {
  const h = await failureHarness(new RegExp("^gosx-post-canvas-" + effect + "$"));
  t.after(() => h.renderer.dispose());
  h.scene.postEffects = [{ kind: "bloom" }, { kind: "toneMapping" }, { kind: "colorGrade" }].slice(0, effect === "colorGrade" ? 3 : 2);
  await frames(h);
  const diagnostic = h.renderer.diagnostics();
  assert.equal(h.renderer.getFailureReason(), "");
  assert.deepEqual(Array.from(diagnostic.disabledPipelinePasses), ["directOutput"]);
  assert.equal(h.mount.__gosxScene3DWebGPUStats.postEffects, effect === "colorGrade" ? 3 : 2);
  assert.equal(h.fake.state.renderPasses.at(-1).draws[0].pipeline.desc.label, "gosx-post-present");
  assert.ok(h.fake.state.renderPasses.some(pass => pass.draws.some(draw => draw.pipeline?.desc.label === "gosx-post-" + effect)));
});

test("the main WebGPU pass closes before ribbon cleanup and submission, including pipeline throws", () => {
  const source = readSceneRendererBackendSrc("webgpu");
  const start = source.indexOf("try { if (bundle.ribbons?.length)");
  const close = "finally { mainPass.end(); }";
  const end = source.indexOf(close, start);
  assert.ok(start >= 0 && end > start, "locate the real mainPass ribbon/splat draw region");
  const region = source.slice(start, end + close.length).replace("(window as any)", "window");
  const submissionStart = source.indexOf("  function wgpuSubmitPendingFrame");
  const submissionEnd = source.indexOf("  function wgpuFinishGPUDrivenEncoding", submissionStart);
  assert.ok(submissionStart >= 0 && submissionEnd > submissionStart, "locate the real frame submission cleanup");
  const submissionCode = ts.transpileModule(source.slice(submissionStart, submissionEnd), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const submissionContext = vm.createContext({});
  vm.runInContext(submissionCode, submissionContext);
  const wgpuSubmitPendingFrame = submissionContext.wgpuSubmitPendingFrame;
  const sentinel = Object.assign(new Error("pending ribbon pipeline validation failed"), { pipelineValidation: true });

  function run(throws) {
    const events = [];
    let endCount = 0;
    const mainPass = { end() { endCount++; events.push("pass-end"); } };
    const window = {
      __gosx_scene3d_ribbon_api: { webgpu(_pass, options) {
        if (throws) options.require();
      } },
      __gosx_scene3d_splat_api: { drawWebGPU() { events.push("splat-draw"); } },
    };
    const context = {
      bundle: { ribbons: [{}] }, mainPass, window, s: { device: {}, canvas: { clientHeight: 10 } },
      wgpuCreateValidatedPipeline() {}, wgpuRequirePipeline() { throw sentinel; },
      pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false },
      sampleCount: 1, uniformState: { scratchViewMatrix: {}, scratchProjMatrix: {} }, scaledH: 10,
      wgpuRibbonHeight() { return 10; }, lazyFrame: {}, mainDepthTargetView: {}, specularAttachment: null,
      wgpuRunLazyParticlePass() { events.push("particles"); },
    };
    const guard = {
      frameEncoder: { finish() { events.push("finish"); return {}; } },
      frameCleanup() { events.push("cleanup-resolved"); },
      submit() { events.push("submitted"); },
      fail() { events.push("failed"); },
      framePass: null,
    };
    let thrown;
    try { vm.runInNewContext(region, context); } catch (error) {
      thrown = error;
      wgpuSubmitPendingFrame(guard, error);
    }
    assert.equal(endCount, 1, "mainPass.end() runs exactly once");
    if (throws) {
      assert.deepEqual(events, ["pass-end", "cleanup-resolved", "finish", "submitted"]);
      assert.equal(thrown, sentinel, "the same validation sentinel propagates");
      throw thrown;
    }
    assert.deepEqual(events, ["splat-draw", "particles", "pass-end"]);
    return events;
  }

  assert.throws(() => run(true), error => error === sentinel, "the validation sentinel must propagate");
  assert.deepEqual(run(false), ["splat-draw", "particles", "pass-end"]);
});
