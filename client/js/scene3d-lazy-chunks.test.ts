"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");
const { bootstrapRuntimeSource, createBoardWebGPUHarness, createContext, FakeElement, installManualRAF,
  freshFeatureBundleSource, flushAsyncWork, renderPreparedFrame, bundleMeshScene, bundleBoxes } = require("./runtime-test-harness.ts");
type SandboxContext = import("./runtime-test-harness.ts").SandboxContext;
interface FakeScript { parentNode?: object | null; onload: (() => void) | null; onerror(): void }
type SceneFactory = (context: object) => Promise<{ dispose(): void }>;

const optional = transpileScene3DSource("../runtime/scene3d/optional-chunks.ts");
const tick = () => new Promise(resolve => setImmediate(resolve));

test("the typecheck and its inherited ratchet cover the shipped Scene3D bootstrap sources", () => {
  const ts = require("../runtime/node_modules/typescript");
  const root = path.resolve(__dirname, "../runtime");
  const files = fs.readdirSync(path.join(__dirname, "bootstrap-src")).filter(name => /^scene3d-.*\.ts$/.test(name));
  for (const name of ["tsconfig.scene3d.json", "tsconfig.scene3d.ratchet.json"]) {
    const config = ts.getParsedCommandLineOfConfigFile(path.join(root, name), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    } })!;
    for (const file of files) assert.ok(config.fileNames.includes(path.join(__dirname, "bootstrap-src", file)), file + " missing from " + name);
  }
});

function loader(key: string) {
  const scripts: FakeScript[] = [], attached = new Set(), timers = new Map<() => void, number>(), issues: { message: string }[] = [];
  const head = {
    appendChild(script: FakeScript) { scripts.push(script); attached.add(script); script.parentNode = head; },
    removeChild(script: FakeScript) { attached.delete(script); script.parentNode = null; },
  };
  const context: SandboxContext = vm.createContext({
    document: { createElement: () => ({ setAttribute() {} }), head,
      querySelector: () => ({ getAttribute: (name: string) => name === "data-gosx-scene3d-" + key + "-url" ? "/leaf.js" : "" }) },
    console: { error() {} }, applyScenePostUniformsCommand() {},
    window: { __gosx: { reportIssue: (issue: { message: string }) => issues.push(issue) } },
    setTimeout(cb: () => void, delay: number) { timers.set(cb, delay); return cb; }, clearTimeout(cb: () => void) { timers.delete(cb); },
  });
  vm.runInContext(optional, context);
  return { context, api: context.window.__gosx_scene3d_api, scripts, attached, issues,
    fireTimer() {
      assert.equal(timers.size, 1);
      const [callback, delay] = timers.entries().next().value!;
      timers.delete(callback); callback();
      return delay;
    } };
}

test("water and crowd remove failed scripts and share bounded retries through timeout", async () => {
  for (const key of ["webgpu-water", "webgpu-crowd"]) {
    const h = loader(key);
    const load = () => h.api.ensureLazyChunkLoaded(key);
    const promise = load();
    for (let i = 0; i < 3; ++i) {
      assert.equal(h.attached.size, 1);
      if (i === 1) assert.equal(h.fireTimer(), 15000);
      else h.scripts[i].onerror();
      await Promise.resolve();
      assert.equal(h.attached.size, 0);
      assert.equal(h.scripts[i].onload, null);
      if (i < 2) {
        await tick();
        for (let frame = 0; frame < 20; ++frame) assert.equal(load(), promise);
        assert.equal(h.scripts.length, i + 1);
        assert.equal(h.fireTimer(), 250 * (i + 1));
        await tick();
      }
    }
    await assert.rejects(promise, /failed to load/);
    assert.equal(h.api.getLazyChunkTelemetry().entries[key].status, "failed");
  }
});

test("live controls bind once after a later load, disposed controls stay detached, binder errors are reported", async () => {
  const h = loader("control-forms");
  const c = h.context;
  for (const name of ["SCENE_CMD_SET_MODELS", "SCENE_CMD_SET_PARTICLES", "SCENE_CMD_SET_TRANSFORM", "sceneNumber",
    "sceneRayIntersectAABB", "sceneRayIntersectPlane", "sceneRayIntersectSphere", "sceneRayIntersectYPlane",
    "sceneRaycastPickGroup", "sceneRenderCamera", "sceneRotatePoint", "sceneScreenToRay"]) c[name] = () => {};
  vm.runInContext(transpileScene3DSource("bootstrap-src/19b-scene-control-forms.ts"), c);
  const profiles = c.window.__gosx_scene3d_control_profiles;
  const calls: string[] = [], disposals: string[] = [];
  const live = profiles["fluid-object"].bind("live");
  profiles["water-tap"].bind("disposed").dispose();
  const bad = profiles["water-tap"].bind("bad");
  for (let i = 0; i < 3; i++) {
    h.scripts[i].onerror();
    await tick();
    if (i < 2) { h.fireTimer(); await tick(); }
  }
  const later = profiles["water-tap"].bind("later");
  function bind(form: string) {
    calls.push(form);
    if (form === "bad") throw new Error("binder failed");
    return { dispose() { disposals.push(form); } };
  }
  c.window.__gosx_scene3d_control_forms_api = { create: () => ({
    sceneManagedFluidObjectBindForm: bind, sceneManagedPoolTapBind: bind,
  }) };
  h.scripts[3].onload!();
  await tick();
  assert.deepEqual(calls, ["live", "bad", "later"]);
  assert.ok(h.issues.some(issue => issue.message === "binder failed"));
  live.dispose(); bad.dispose(); later.dispose();
  assert.deepEqual(disposals, ["live", "later"]);
});

test("base HTML invalidations survive overlay initialization", () => {
  const env = createContext({});
  const c = env.context;
  vm.runInContext(optional, Object.assign(c, { applyScenePostUniformsCommand() {} }));
  const api = c.__gosx_scene3d_html;
  assert.equal(c.__gosx_scene3d_overlay_dom_api, undefined);
  api.invalidate("surface"); api.invalidate(); api.invalidateStyles();
  vm.runInContext(freshFeatureBundleSource("scene3d-overlay-dom"), c);
  const revisions = c.__gosx_scene3d_api.htmlTextureRevisions;
  c.__gosx_scene3d_overlay_dom_api.initialize({ sceneHTMLRevisions: revisions });
  assert.equal(c.__gosx_scene3d_html, api);
  assert.equal(revisions.token("surface"), 2);
  assert.equal(revisions.token("other"), 1);
  assert.equal(revisions.styles.revision, 1);
  revisions.styles.collected = true;
  api.invalidateStyles();
  assert.equal(revisions.styles.collected, false);
  assert.equal(api.styleState().revision, 2);
});

test("DOM-region bindings on outer props load the leaf and update uniforms; empty updates clear subscriptions", async () => {
  const leaf = "/assets/dom.js", mount = new FakeElement("div", null);
  const env = createContext({ elements: [mount], fetchRoutes: { [leaf]: { text: freshFeatureBundleSource("scene3d-dom-regions") } } });
  const c = env.context, tag = env.document.createElement("script");
  tag.setAttribute("data-gosx-script", "feature-scene3d");
  tag.setAttribute("data-gosx-scene3d-dom-regions-url", leaf);
  env.document.head.appendChild(tag);
  const raf = installManualRAF(c);
  vm.runInContext(optional, Object.assign(c, { applyScenePostUniformsCommand() {} }));
  const outer = [{ target: "shader", uniform: "phase", value: "2" }];
  const nested = [{ target: "shader", uniform: "phase", value: "1" }];
  const state: { postEffects: { kind: string; uniforms?: Record<string, number> }[] } = { postEffects: [{ kind: "customPost" }] };
  const tracker = c.sceneLazyDOMRegionTracker(mount, mount, state, () => {}, { scene: { scene3dRules: nested }, scene3dBindings: outer });
  await flushAsyncWork();
  raf.flush(16);
  assert.equal(env.fetchCalls.filter(call => call.url === leaf).length, 1);
  assert.equal(state.postEffects[0].uniforms!.phase, 2);
  tracker.configureBindings(c.sceneDOMRegionBindings({ scene: { scene3dRules: nested } }));
  raf.flush(32);
  assert.equal(state.postEffects[0].uniforms!.phase, 1);
  tracker.configureBindings(c.sceneDOMRegionBindings({ scene: { scene3dBindings: nested }, scene3dRules: [] }));
  tracker.schedule();
  assert.equal(raf.count(), 0);
  assert.equal(c.sceneDOMRegionBindings({ scene: {} }), undefined);
  tracker.dispose();
});

test("a failed renderer leaf wakes the mount once, exposes fallback, and keeps idle water DPR finite", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true, rendererLeaves: [] });
  const viewport = { width: 64, height: 64 };
  const bundle = bundleMeshScene(h.env.context.__gosx_scene3d_api, bundleBoxes(1, 1));
  const frame = () => h.renderer.render(bundle, viewport, {});
  assert.equal(await renderPreparedFrame(h.renderer, bundle, viewport, {}), "submitted");
  assert.equal(h.renderer.getFrameProgress().waterDPRCap, 1);
  let wake = 0, requests = 0, reject!: (error: Error) => void;
  h.mount.addEventListener("gosx:scene3d:program-ready", () => wake++);
  h.env.context.__gosx_scene3d_api.ensureLazyChunkLoaded = () => {
    requests++;
    return new Promise((_, fail) => { reject = fail; });
  };
  bundle.waterSystems = [{ paused: true }];
  for (let i = 0; i < 20; ++i) assert.equal(frame(), "pending");
  reject(new Error("water unavailable"));
  await tick();
  assert.equal(wake, 1);
  assert.equal(h.renderer.getFailureReason(), "webgpu-water-chunk-failed");
  assert.equal(frame(), "failed");
  assert.equal(requests, 1);
  h.renderer.dispose();
});

test("an unavailable initial water leaf excludes WebGPU on a mount with a working adapter", async () => {
  const env = createContext({ enableWebGPU: true, navigatorGPU: {
    requestAdapter: async () => ({ requestDevice: async () => ({ lost: new Promise(() => {}), features: new Set(), limits: {} }) }),
    getPreferredCanvasFormat: () => "rgba8unorm",
  } });
  const c = env.context, raf = installManualRAF(c);
  vm.runInContext(bootstrapRuntimeSource, c);
  let factory!: SceneFactory, gpuAttempts = 0;
  const register = c.__gosx_register_engine_factory;
  c.__gosx_register_engine_factory = (name: string, create: SceneFactory) => {
    if (name === "GoSXScene3D") factory = create;
    register(name, create);
  };
  vm.runInContext(freshFeatureBundleSource("scene3d"), c);
  c.__gosx_scene3d_webgpu_api = { createRenderer() { gpuAttempts++; return null; } };
  assert.equal(await c.__gosx_scene3d_webgpu_probe_ready(), true);
  const mount = env.document.createElement("div");
  env.document.body.appendChild(mount);
  const pending = factory({ mount, props: { preferWebGPU: true, scene: {
    waterSystems: [{ id: "water" }], backendCaps: { capable: ["webgpu"] },
  } } });
  for (let i = 0; i < 8; i++) { await flushAsyncWork(); raf.flush(i * 16); }
  const handle = await pending;
  assert.equal(c.__gosx_scene3d_api.getLazyChunkTelemetry().entries["webgpu-water"].status, "missing-url");
  assert.equal(gpuAttempts, 0);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "unsupported");
  handle.dispose();
});

test("crowd atlas settlement checks both renderer ownership and disposal before creating a host", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true, rendererLeaves: [] });
  const c = h.env.context;
  let release!: (value?: unknown) => void, hosts = 0;
  c.__gosx_scene3d_api.ensureLazyChunkLoaded = () => new Promise(resolve => { release = resolve; });
  assert.throws(() => h.renderer.prepareCrowdMotionShaders(), /shaders unavailable/);
  const api = { createSceneWebGPUCrowd() { hosts++; throw new Error("unexpected allocation"); } };
  let owned = true;
  const first = h.renderer.prepareCrowdAtlas({}, () => owned) as Promise<unknown>;
  owned = false;
  c.__gosx_scene3d_webgpu_crowd_api = api; release();
  await assert.rejects(first, /renderer changed/);
  delete c.__gosx_scene3d_webgpu_crowd_api;
  const second = h.renderer.prepareCrowdAtlas({}) as Promise<unknown>;
  h.renderer.dispose();
  c.__gosx_scene3d_webgpu_crowd_api = api; release();
  await assert.rejects(second, /no longer active/);
  assert.equal(hosts, 0);
});
