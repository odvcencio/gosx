"use strict";
// Render backend selection and recovery: the backend registry, WebGPU
// preference, the stalled-frame watchdog, device loss and the lazy WebGL chunk.
//
// Split out of the former client/js/runtime.test.js, which this set replaces
// and which no longer exists. Every shared fake, sandbox builder and fixture
// factory lives in ./runtime-test-harness.ts.

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  bootstrapSource,
  bootstrapRuntimeSource,
  bootstrapFeatureEnginesSource,
  bootstrapFeatureScene3DSource,
  bootstrapFeatureScene3DWebGLSource,
  bootstrapFeatureScene3DWebGPUSource,
  FakeWebGLContext,
  FakeElement,
  createContext,
  installManualRAF,
  flushSceneInitialFrameBoundary,
  installManualTimers,
  runScript,
  flushAsyncWork,
  scene3dWebGLSplitManifest,
  makeFakeGPUDevice,
  freshFeatureBundleSource,
  scene3DCommandFetchRoutes,
} = require("./runtime-test-harness.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeGPUDeviceLoss = import("./runtime-test-harness.ts").FakeGPUDeviceLoss;
type RuntimeTestEnv = import("./runtime-test-harness.ts").RuntimeTestEnv;

interface BackendEntry { kind: string }
type EmittedEvent = import("./runtime-test-harness.ts").EmittedEvent<{
  reason?: string; to?: string;
  deviceLostReason?: string; deviceLostMessage?: string;
  adapterInfo?: { vendor: string };
}>;

test("bootstrap registers and selects Scene3D backends through registry", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const registry = env.context.__gosx_scene3d_api.sceneBackendRegistry;
  assert.equal(typeof registry.register, "function");
  assert.ok(registry.list().some((entry: BackendEntry) => entry.kind === "webgl"));
  assert.ok(registry.list().some((entry: BackendEntry) => entry.kind === "canvas2d"));

  const custom = registry.register("foo", {
    capabilities: ["foo"],
    create: () => ({ kind: "foo", render() {}, dispose() {} }),
  });
  assert.equal(registry.select({ foo: true, canvas2d: false, canvas: false, webgl: false, webgpu: false }).kind, custom.kind);
  registry.dispose("foo");
  assert.equal(registry.list().some((entry: BackendEntry) => entry.kind === "foo"), false);
  assert.equal(registry.select({ canvas: false, canvas2d: false, webgl: false, webgl2: false, webgpu: false }), null);
});

test("selective Scene3D bootstrap prefers WebGPU before first renderer selection", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-default";
  let requestedAdapterOptions: GPURequestAdapterOptions = null!;
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    navigatorGPU: {
      requestAdapter: async (options) => {
        requestedAdapterOptions = options!;
        return {
          requestDevice: async () => ({
            lost: new Promise(() => {}),
            features: new Set(["timestamp-query"]),
            limits: {
              maxTextureDimension2D: 4096,
              maxComputeWorkgroupSizeX: 128,
            },
          }),
        };
      },
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas, options) {
              window.__gosx_scene3d_webgpu_options = options;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  var presentation = options && options.presentation || {};
                  return {
                    requestedFeatures: ["timestamp-query", "shader-f16"],
                    requiredFeatures: ["shader-f16"],
                    deviceFeatures: ["timestamp-query"],
                    requiredLimits: {
                      maxTextureDimension2D: 4096,
                      maxComputeWorkgroupSizeX: 128
                    },
                    activeSampleCount: 4,
                    targetFormat: "rgba16float",
                    presentationAlphaMode: presentation.alphaMode,
                    presentationColorSpace: presentation.colorSpace,
                    presentationToneMappingMode: presentation.toneMappingMode,
                    powerPreference: options && options.powerPreference,
                    adapterLimits: {
                      maxTextureDimension2D: 8192,
                      maxBufferSize: 268435456,
                      maxComputeWorkgroupSizeX: 256,
                      maxComputeWorkgroupsPerDimension: 65535
                    },
                    deviceLimits: {
                      maxTextureDimension2D: 4096,
                      maxBufferSize: 134217728,
                      maxComputeWorkgroupSizeX: 128,
                      maxComputeWorkgroupsPerDimension: 32768
                    },
                    adapterInfo: { vendor: "gosx-test", architecture: "unit" }
                  };
                },
                render: function() {},
                dispose: function() {}
              };
            }
          };
          window.__gosx_scene3d_webgpu_loaded = true;
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-default",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-default",
          jsExport: "GoSXScene3D",
          requiredCapabilities: [
            "webgpu",
            "webgpu:limit:maxComputeWorkgroupSizeX>=128",
            "webgpu:device-limit:maxTextureDimension2D>=4096",
          ],
          props: {
            width: 360,
            height: 220,
            autoRotate: false,
            webgpuAlphaMode: "opaque",
            webgpuColorSpace: "display-p3",
            webgpuToneMapping: "extended",
            webgpuPowerPreference: "high-performance",
            scene: {
              objects: [
                { kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" },
              ],
            },
          },
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-webgl-preference"), "prefer");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu", JSON.stringify({
    fetchCalls: env.fetchCalls,
    hasWebGPUAPI: Boolean(env.context.__gosx_scene3d_webgpu_api),
    webgpuProbe: env.context.__gosx_scene3d_webgpu_probe && env.context.__gosx_scene3d_webgpu_probe(),
    backends: env.context.__gosx_scene3d_api.sceneBackendRegistry.list().map((entry: BackendEntry) => entry.kind),
  }));
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-features"), "timestamp-query,shader-f16");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-required-features"), "shader-f16");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-features"), "timestamp-query");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-required-limits"), "maxComputeWorkgroupSizeX=128,maxTextureDimension2D=4096");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-sample-count"), "4");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-target-format"), "rgba16float");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-presentation-alpha-mode"), "opaque");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-presentation-color-space"), "display-p3");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-presentation-tone-mapping"), "extended");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-power-preference"), "high-performance");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-adapter-limits"), "maxBufferSize=268435456,maxComputeWorkgroupSizeX=256,maxComputeWorkgroupsPerDimension=65535,maxTextureDimension2D=8192");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-limits"), "maxBufferSize=134217728,maxComputeWorkgroupSizeX=128,maxComputeWorkgroupsPerDimension=32768,maxTextureDimension2D=4096");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-adapter-max-texture-2d"), "8192");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-max-texture-2d"), "4096");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-adapter-max-buffer-size"), "268435456");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-max-buffer-size"), "134217728");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-adapter-max-compute-workgroup-size-x"), "256");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-max-compute-workgroup-size-x"), "128");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-adapter-max-compute-workgroups-per-dimension"), "65535");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-max-compute-workgroups-per-dimension"), "32768");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-adapter"), "gosx-test unit");
  assert.equal(env.context.__gosx_scene3d_webgpu_options.presentation.alphaMode, "opaque");
  assert.equal(env.context.__gosx_scene3d_webgpu_options.presentation.colorSpace, "display-p3");
  assert.equal(env.context.__gosx_scene3d_webgpu_options.presentation.toneMappingMode, "extended");
  assert.equal(env.context.__gosx_scene3d_webgpu_options.powerPreference, "high-performance");
  assert.equal(requestedAdapterOptions.powerPreference, "high-performance");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), null);
  assert.equal(
    env.fetchCalls.some((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgpu.js"),
    true,
  );
  assert.equal((mount.children[0].contextCalls || []).some((call) => call.kind === "webgl" || call.kind === "webgl2"), false);
});

test("Scene3D WebGPU render watchdog recreates stalled animated renderer", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-watchdog";
  let now = 0;
  let createCount = 0;
  let disposeCount = 0;
  let renderCount = 0;
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function() {
              createCount += 1;
              return {
                kind: "webgpu",
                diagnostics: function() { return { ready: true }; },
                render: function() { renderCount += 1; },
                dispose: function() { disposeCount += 1; }
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-watchdog",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-watchdog",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              objects: [
                { kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" },
              ],
            },
          },
        },
      ],
    },
  });
  env.context.createCount = createCount;
  env.context.disposeCount = disposeCount;
  env.context.renderCount = renderCount;
  Object.defineProperty(env.context, "createCount", {
    configurable: true,
    get: () => createCount,
    set: (value) => { createCount = value; },
  });
  Object.defineProperty(env.context, "disposeCount", {
    configurable: true,
    get: () => disposeCount,
    set: (value) => { disposeCount = value; },
  });
  Object.defineProperty(env.context, "renderCount", {
    configurable: true,
    get: () => renderCount,
    set: (value) => { renderCount = value; },
  });
  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(createCount, 1);
  assert.equal(renderCount, 2, "WebGPU starts without an extra animation frame");
  assert.equal(raf.count(), 1);

  now = 8000;
  assert.equal(timers.runInterval(2000), 1);
  now = 16000;
  assert.equal(timers.runInterval(2000), 1);

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "recovering");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-reason"), "webgpu-render-not-started");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-recoveries"), "1");
  assert.equal(createCount, 2);
  assert.equal(disposeCount, 1);

  // A second consecutive unrecovered stall escalates to WebGL fallback instead
  // of looping webgpu -> webgpu indefinitely.
  now = 24000;
  assert.equal(timers.runInterval(2000), 1);
  now = 32000;
  assert.equal(timers.runInterval(2000), 1);
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-recoveries"), "2");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-fallbacks"), "1");
});

test("Scene3D WebGPU render watchdog preserves pending initial pipeline compilation up to 20s", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-pending-compile";
  let now = 1000;
  let createCount = 0;
  let pendingPipelines = 7;
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function() {
              createCount += 1;
              return {
                kind: "webgpu",
                diagnostics: function() { return { ready: true, pipelinePending: pendingPipelines }; },
                render: function() { return "pending"; },
                dispose: function() {}
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-pending-compile",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-pending-compile",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
          },
        },
      ],
    },
  });
  Object.defineProperty(env.context, "createCount", { configurable: true, get: () => createCount, set: (v) => { createCount = v; } });
  Object.defineProperty(env.context, "pendingPipelines", { configurable: true, get: () => pendingPipelines, set: (v) => { pendingPipelines = v; } });
  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();

  assert.equal(createCount, 1);
  now = 10000;
  timers.runInterval(2000);
  now = 19000;
  timers.runInterval(2000);
  assert.equal(createCount, 1, "active initial pipeline compilation is not killed before the 20s grace window");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-recoveries"), null);

  now = 22000;
  timers.runInterval(2000);
  assert.equal(createCount, 1, "hung pipeline compilation past 20s escalates instead of recreating the same WebGPU compile");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-recoveries"), "1");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-fallbacks"), "1");
});

test("Scene3D WebGPU render watchdog ignores hidden-tab time", async () => {
  // A hidden tab stalls requestAnimationFrame by design. Before the
  // visibility guard, the watchdog counted that time as a render stall, so
  // every tab return could swap in a fresh renderer and replay the scene's
  // entry reveal — observed in production as the galaxy cyclically
  // "re-loading". Hidden time must reset the stall baseline instead.
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-watchdog";
  let now = 0;
  let createCount = 0;
  let disposeCount = 0;
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function() {
              createCount += 1;
              return {
                kind: "webgpu",
                diagnostics: function() { return { ready: true }; },
                render: function() {},
                dispose: function() { disposeCount += 1; }
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-watchdog",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-watchdog",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              objects: [
                { kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" },
              ],
            },
          },
        },
      ],
    },
  });
  Object.defineProperty(env.context, "createCount", {
    configurable: true,
    get: () => createCount,
    set: (value) => { createCount = value; },
  });
  Object.defineProperty(env.context, "disposeCount", {
    configurable: true,
    get: () => disposeCount,
    set: (value) => { disposeCount = value; },
  });
  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();
  assert.equal(createCount, 1);

  // The tab goes hidden; rAF stops; minutes pass across watchdog polls.
  env.context.document.visibilityState = "hidden";
  now = 8000;
  timers.runInterval(2000);
  now = 120000;
  timers.runInterval(2000);

  // The tab returns. The first poll can run before any resumed frame
  // presents; it must reset the baseline, not swap the renderer.
  env.context.document.visibilityState = "visible";
  now = 120050;
  timers.runInterval(2000);
  now = 122000;
  timers.runInterval(2000);

  assert.equal(createCount, 1, "hidden-tab time must not trigger a renderer swap");
  assert.equal(disposeCount, 0);
  assert.notEqual(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "recovering");

  // A REAL stall while visible must still recover.
  now = 130000;
  timers.runInterval(2000);
  now = 140000;
  timers.runInterval(2000);
  assert.equal(createCount, 2, "a genuine visible-tab stall must still swap the renderer");
});

test("Scene3D WebGPU device loss falls back to WebGL on a replacement canvas", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-device-lost";
  let now = 0;
  const events: EmittedEvent[] = [];
  const env: RuntimeTestEnv = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__testWebGPUCreateCount = 0;
          window.__testWebGPUDisposeCount = 0;
          window.__testWebGPURenderCount = 0;
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              window.__testWebGPUCreateCount += 1;
              canvas.__webgpuClaimed = true;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  return {
                    ready: window.__testWebGPUDeviceLost !== true,
                    deviceLost: window.__testWebGPUDeviceLost === true
                  };
                },
                render: function() { window.__testWebGPURenderCount += 1; },
                dispose: function() { window.__testWebGPUDisposeCount += 1; }
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-device-lost",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-device-lost",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              objects: [
                { kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" },
              ],
            },
          },
        },
      ],
    },
  });
  env.context.__testWebGPUDeviceLost = false;
  const originalCreateElement = env.document.createElement.bind(env.document);
  env.document.createElement = function(tagName: string) {
    const element = originalCreateElement(tagName);
    if (String(tagName || "").toLowerCase() === "canvas") {
      const originalGetContext = element.getContext.bind(element);
      element.getContext = function(this: FakeElement, kind: string, options?: WebGLContextAttributes | null) {
        const contextKind = String(kind || "");
        if (
          this.__webgpuClaimed &&
          (contextKind === "2d" || contextKind === "webgl" || contextKind === "webgl2" || contextKind === "experimental-webgl")
        ) {
          this.contextCalls = this.contextCalls || [];
          this.contextCalls.push({ kind, options: options || null, blockedByWebGPU: true });
          return null;
        }
        return originalGetContext(kind, options);
      } as FakeElement["getContext"];
    }
    return element;
  };

  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => {
    events.push({ level, cat, msg, fields: fields || {} });
  };
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();

  const firstCanvas = mount.children[0];
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(firstCanvas.getAttribute("data-gosx-scene3d-canvas"), "true");
  assert.equal(env.context.__testWebGPUCreateCount, 1);
  assert.equal(env.context.__testWebGPURenderCount, 2, "WebGPU starts without an extra animation frame");

  env.context.__testWebGPUDeviceLost = true;
  now = 4000;
  assert.equal(timers.runInterval(2000), 1);
  await flushAsyncWork();

  const replacementCanvas = mount.children[0];
  raf.flush(64);
  await flushAsyncWork();
  assert.notEqual(replacementCanvas, firstCanvas);
  assert.equal(firstCanvas.parentNode, null);
  assert.equal(replacementCanvas.getAttribute("data-gosx-scene3d-canvas"), "true");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-device-lost");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "recovering");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-reason"), "webgpu-device-lost");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-recoveries"), "1");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-fallbacks"), "1");
  assert.equal(env.context.__testWebGPUDisposeCount, 1);
  assert.equal((firstCanvas.contextCalls || []).some((call) => call.blockedByWebGPU), false);
  assert.ok((replacementCanvas.contextCalls || []).some((call) => call.kind === "webgl2" || call.kind === "webgl"));
  assert.ok(replacementCanvas.children.some((child) => child.getAttribute("data-gosx-scene-node-layer") === "true"));
  assert.equal(events.some((event) => event.msg === "render-watchdog-recovery" && event.fields.reason === "webgpu-device-lost"), true);
  assert.equal(events.some((event) => event.msg === "renderer-canvas-replaced"), true);
  assert.equal(events.some((event) => event.msg === "renderer-swap" && event.fields.to === "webgl"), true);
  assert.equal(events.some((event) => event.msg === "renderer-fallback-unavailable"), false);
  // The WebGL renderer now ships as a lazily fetched chunk, so the ladder had
  // to fetch it during the fallback. Prove the fetch happened and that the
  // ladder re-entered and completed the swap on the second pass.
  assert.equal(
    env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js").length,
    1,
    "device loss must fetch the WebGL chunk exactly once",
  );
  assert.equal(events.some((event) => event.msg === "webgl-fallback-chunk-fetch"), true);
  assert.equal(events.some((event) => event.msg === "webgl-fallback-chunk-failed"), false);
  assert.equal(events.some((event) => event.msg === "webgl-fallback-chunk-unusable"), false);
});

// A genuine WebGPU device loss on a WebGPU page. The shared probe re-probes,
// and the render watchdog polls every 2 s. Before the watchdog waited for the
// re-probe, a tick that landed first forced a WebGL step (and a 329 KB chunk
// fetch) that a probe that finished first skipped. reprobe returns the second
// adapter request, which the test settles.
async function mountWebGPUSceneForDeviceLoss(reprobe: (adapter: object) => Promise<object | null>) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-reprobe";
  let now = 0;
  let resolveLost: (loss: FakeGPUDeviceLoss) => void = null!;
  let adapterRequests = 0;
  const events: EmittedEvent[] = [];
  const env: RuntimeTestEnv = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: () => {
        adapterRequests += 1;
        const device = {
          lost: adapterRequests === 1 ? new Promise<FakeGPUDeviceLoss>((resolve) => { resolveLost = resolve; }) : new Promise(() => {}),
          features: new Set(),
          limits: {},
        };
        const adapter = { requestDevice: async () => device };
        return adapterRequests === 1 ? Promise.resolve(adapter) : reprobe(adapter);
      },
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__testReprobeCreated = 0;
          window.__testReprobeLost = 0;
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              const id = ++window.__testReprobeCreated;
              canvas.__webgpuClaimed = true;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  // Like the real renderer, read the shared probe, which retries a failed probe.
                  if (typeof window.__gosx_scene3d_webgpu_diagnostics === "function") window.__gosx_scene3d_webgpu_diagnostics();
                  const lost = window.__testReprobeLost === id;
                  return { ready: !lost, deviceLost: lost, deviceLostInfo: lost ? { reason: "unknown", message: "A valid external Instance reference no longer exists." } : null };
                },
                render: function() {},
                dispose: function() {}
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [{
        id: "gosx-engine-webgpu-reprobe", component: "GoSXScene3D", kind: "surface", mountId: "scene-webgpu-reprobe", jsExport: "GoSXScene3D",
        props: { width: 320, height: 180, preferWebGPU: true, autoRotate: true, scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] } },
      }],
    },
  });
  const originalCreateElement = env.document.createElement.bind(env.document);
  env.document.createElement = function(tagName: string) {
    const element = originalCreateElement(tagName);
    if (String(tagName || "").toLowerCase() === "canvas") {
      const originalGetContext = element.getContext.bind(element);
      element.getContext = function(this: FakeElement, kind: string, options?: WebGLContextAttributes | null) {
        if (this.__webgpuClaimed && /^(2d|webgl|webgl2|experimental-webgl)$/.test(String(kind || ""))) return null;
        return originalGetContext(kind, options);
      } as FakeElement["getContext"];
    }
    return element;
  };
  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => { events.push({ level, cat, msg, fields: fields || {} }); };
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  // The device is lost: the renderer reports it and the probe starts re-probing.
  env.context.__testReprobeLost = 1;
  resolveLost({ reason: "unknown", message: "A valid external Instance reference no longer exists." });
  await flushAsyncWork();
  assert.equal(adapterRequests, 2, "the probe re-probes after the loss");
  const webglFetches = () => env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js").length;
  return { env, mount, timers, raf, events, webglFetches, setNow: (ms: number) => { now = ms; } };
}

test("Scene3D WebGPU device loss returns to WebGPU through the re-probe without fetching the WebGL chunk", async () => {
  let settleReprobe: () => void = null!;
  const page = await mountWebGPUSceneForDeviceLoss((adapter) => new Promise((resolve) => { settleReprobe = () => resolve(adapter); }));
  page.setNow(4000);
  assert.equal(page.timers.runInterval(2000), 1);
  await flushAsyncWork();
  assert.equal(page.webglFetches(), 0, "the watchdog waits for the pending re-probe");
  assert.equal(page.mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");

  settleReprobe();
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(page.env.context.__testReprobeCreated, 2, "the re-probed device gets a new WebGPU renderer");
  assert.equal(page.mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  page.setNow(6000);
  page.timers.runInterval(2000);
  await flushAsyncWork();
  assert.equal(page.webglFetches(), 0, "a WebGPU page that returns to WebGPU never downloads the WebGL chunk");
  assert.equal(page.events.some((event) => event.msg === "webgl-fallback-chunk-fetch"), false);
});

test("Scene3D WebGPU device loss falls back to WebGL at once when the re-probe finds no adapter", async () => {
  // The renderer's diagnostics retry a failed probe every second, so "no device
  // yet" is not enough to wait on: only the re-probe the loss started counts.
  const page = await mountWebGPUSceneForDeviceLoss(() => Promise.resolve(null));
  page.setNow(4000);
  page.timers.runInterval(2000);
  await flushAsyncWork();
  page.raf.flush(64);
  await flushAsyncWork();
  assert.equal(page.webglFetches(), 1, "a failed re-probe steps down to WebGL on the first watchdog tick");
  assert.equal(page.mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
});

test("Scene3D WebGPU device loss falls back to WebGL by 3 s plus one watchdog tick when the re-probe stalls", async () => {
  const page = await mountWebGPUSceneForDeviceLoss(() => new Promise(() => {}));
  // The watchdog polls every 2 s and first sees the loss at 4000 ms.
  page.setNow(4000);
  page.timers.runInterval(2000);
  await flushAsyncWork();
  assert.equal(page.webglFetches(), 0, "the watchdog waits for the pending re-probe");
  page.setNow(6000);
  page.timers.runInterval(2000);
  await flushAsyncWork();
  assert.equal(page.webglFetches(), 0, "2 s is inside the 3 s wait");
  page.setNow(8000);
  page.timers.runInterval(2000);
  await flushAsyncWork();
  page.raf.flush(64);
  await flushAsyncWork();
  assert.equal(page.webglFetches(), 1, "the tick after the 3 s wait steps down to WebGL, 4 s after the watchdog saw the loss");
  assert.equal(page.mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(page.mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-device-lost");
});

test("Scene3D WebGPU probe-ready device loss forces typed device-lost fallback", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-probe-ready-device-lost";
  const events: EmittedEvent[] = [];
  const env: RuntimeTestEnv = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__testProbeReadyWebGPUDeviceLost = false;
          window.__testProbeReadyWebGPUCreateCount = 0;
          window.__testProbeReadyWebGPUDisposeCount = 0;
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              window.__testProbeReadyWebGPUCreateCount += 1;
              canvas.__webgpuClaimed = true;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  return {
                    ready: window.__testProbeReadyWebGPUDeviceLost !== true,
                    deviceLost: window.__testProbeReadyWebGPUDeviceLost === true,
                    deviceLostInfo: window.__testProbeReadyWebGPUDeviceLost === true
                      ? { reason: "destroyed", message: "Device was destroyed." }
                      : null
                  };
                },
                render: function() {},
                dispose: function() { window.__testProbeReadyWebGPUDisposeCount += 1; }
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-probe-ready-device-lost",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-probe-ready-device-lost",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              objects: [
                { kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" },
              ],
            },
          },
        },
      ],
    },
  });
  const originalCreateElement = env.document.createElement.bind(env.document);
  env.document.createElement = function(tagName: string) {
    const element = originalCreateElement(tagName);
    if (String(tagName || "").toLowerCase() === "canvas") {
      const originalGetContext = element.getContext.bind(element);
      element.getContext = function(this: FakeElement, kind: string, options?: WebGLContextAttributes | null) {
        const contextKind = String(kind || "");
        if (
          this.__webgpuClaimed &&
          (contextKind === "2d" || contextKind === "webgl" || contextKind === "webgl2" || contextKind === "experimental-webgl")
        ) {
          this.contextCalls = this.contextCalls || [];
          this.contextCalls.push({ kind, options: options || null, blockedByWebGPU: true });
          return null;
        }
        return originalGetContext(kind, options);
      } as FakeElement["getContext"];
    }
    return element;
  };
  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => {
    events.push({ level, cat, msg, fields: fields || {} });
  };
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();
  const firstCanvas = mount.children[0];
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");

  env.context.__testProbeReadyWebGPUDeviceLost = true;
  env.context.dispatchEvent({ type: "gosx:scene3d:webgpu-probe-ready" });
  await flushAsyncWork();

  const replacementCanvas = mount.children[0];
  assert.notEqual(replacementCanvas, firstCanvas);
  assert.equal(firstCanvas.parentNode, null);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-device-lost");
  assert.notEqual(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-probe-recovered");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-lost-reason"), "destroyed");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-reason"), "webgpu-device-lost");
  assert.equal(env.context.__testProbeReadyWebGPUCreateCount, 1, "current explicit loss must not first try a recovered WebGPU generation");
  assert.equal(env.context.__testProbeReadyWebGPUDisposeCount, 1);
  assert.equal(events.some((event) => event.msg === "render-watchdog-recovery" && event.fields.reason === "webgpu-device-lost"), true);
  assert.equal(events.some((event) => event.msg === "renderer-swap" && event.fields.reason === "webgpu-probe-recovered"), false);
});

const unusableWaterWebGLChunkSource = `
  window.__gosx_scene3d_webgl_api = {
    createScenePBRRendererOrFallback: function() {
      return { kind: "webgl", render: function() {}, dispose: function() {} };
    }
  };
`;

async function mountLostWaterWebGPU() {
  const mount = new FakeElement("div", null);
  mount.id = "scene-water-webgpu-device-lost-terminal";
  let now = 0;
  const events: EmittedEvent[] = [];
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__testWaterWebGPUDeviceLost = false;
          window.__testWaterWebGPUInstances = [];
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              var index = window.__testWaterWebGPUInstances.length;
              var instance = { renderCount: 0, disposeCount: 0 };
              window.__testWaterWebGPUInstances.push(instance);
              canvas.__webgpuClaimed = true;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  var lost = index === 0 && window.__testWaterWebGPUDeviceLost === true;
                  return {
                    ready: !lost,
                    deviceLost: lost,
                    deviceLostInfo: lost ? { reason: "destroyed", message: "Device was destroyed." } : null,
                    adapterInfo: { vendor: "test-vendor", architecture: "test-arch" }
                  };
                },
                render: function() { instance.renderCount += 1; return "submitted"; },
                dispose: function() { instance.disposeCount += 1; }
              };
            }
          };
        `,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu-water.js": { text: freshFeatureBundleSource("scene3d-webgpu-water") },
      "/gosx/bootstrap-feature-scene3d-webgl.js": { text: unusableWaterWebGLChunkSource },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-water-webgpu-device-lost-terminal",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: mount.id,
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              backendCaps: { capable: ["webgpu", "webgl"] },
              waterSystems: [
                { id: "pool", kind: "pool", width: 4, height: 2, length: 4 },
              ],
            },
          },
        },
      ],
    },
  });
  const sceneTag = env.document.createElement("script");
  sceneTag.setAttribute("data-gosx-script", "feature-scene3d");
  sceneTag.setAttribute("data-gosx-scene3d-webgpu-water-url", "/gosx/bootstrap-feature-scene3d-webgpu-water.js");
  env.document.head.appendChild(sceneTag);
  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);
  env.context.console.info = function() {};
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_scene3d_perf = true;
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => {
    events.push({ level, cat, msg, fields: fields || {} });
  };
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(mount.getAttribute("data-gosx-scene3d-ready"), "true");
  assert.equal(env.context.__testWaterWebGPUInstances.length, 1);
  return {
    env,
    events,
    mount,
    raf,
    timers,
    setNow(value: number) { now = value; },
  };
}

test("Scene3D lost WebGPU water recovery becomes terminal after one unavailable WebGL attempt", async () => {
  const harness = await mountLostWaterWebGPU();
  const { env, events, mount, raf, timers, setNow } = harness;
  const renderedBeforeLoss = env.context.__testWaterWebGPUInstances[0].renderCount;

  env.context.__testWaterWebGPUDeviceLost = true;
  setNow(4000);
  assert.equal(timers.runInterval(2000), 1);
  timers.runDelay(0);
  await flushAsyncWork();

  // Drive far past the eight-cycle storm observed under SwiftShader. Removing
  // the terminal owner guard makes every poll recover and reschedule again.
  for (let cycle = 0; cycle < 10; cycle += 1) {
    setNow(6000 + cycle * 2000);
    assert.equal(timers.runInterval(2000), 1);
  }

  const schedules = mount.__gosxScene3DScheduleCounts || {};
  assert.deepEqual({
    recoveries: mount.getAttribute("data-gosx-scene3d-render-watchdog-recoveries"),
    fallbacks: mount.getAttribute("data-gosx-scene3d-render-watchdog-fallbacks"),
    schedules: schedules["schedule:webgpu-device-lost"] || 0,
    recoveryEvents: events.filter((event) => event.msg === "render-watchdog-recovery").length,
    unavailableEvents: events.filter((event) => event.msg === "water-renderer-fallback-unavailable").length,
  }, {
    recoveries: "1",
    fallbacks: "1",
    schedules: 0,
    recoveryEvents: 1,
    unavailableEvents: 1,
  });
  assert.equal(
    env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js").length,
    1,
    "device loss must fetch the lazy WebGL chunk exactly once",
  );
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "terminal");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-reason"), "webgpu-device-lost");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-lost-reason"), "destroyed");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "unsupported");
  assert.equal(mount.getAttribute("data-gosx-scene3d-backend"), "unsupported");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "water-webgl2-unavailable");
  assert.equal(mount.getAttribute("data-gosx-scene3d-water-renderer"), "unsupported");
  assert.equal(mount.getAttribute("data-gosx-scene3d-water-unsupported-reason"), "water-webgl2-unavailable");
  assert.equal(mount.getAttribute("data-gosx-scene3d-ready"), "false");
  const truth = JSON.parse(mount.getAttribute("data-gosx-scene3d-render-backend-truth")!);
  assert.equal(truth.backend, "unsupported");
  assert.equal(truth.gpu, false);
  assert.equal(truth.fallbackReason, "water-webgl2-unavailable");
  mount.firstElementChild.dispatchEvent({ type: "gosx:scene3d:resource-ready" });
  assert.equal(raf.count(), 0, "the terminal mount must own no scheduled animation or render frame");
  assert.equal(env.context.__testWaterWebGPUInstances[0].renderCount, renderedBeforeLoss);

  env.context.dispatchEvent({ type: "gosx:scene3d:webgpu-probe-ready" });
  await flushAsyncWork();
  assert.equal(env.context.__testWaterWebGPUInstances.length, 1, "probe-ready must not revive a terminal device-lost mount");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "unsupported");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "terminal");
  assert.equal(raf.count(), 0);

  env.context.__gosx_dispose_engine("gosx-engine-water-webgpu-device-lost-terminal");
  env.context.__gosx_mount_late_engine_factory("GoSXScene3D");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();
  assert.equal(env.context.__testWaterWebGPUInstances.length, 2, "explicit remount may adopt the fresh probe generation");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback") || "", "");
  assert.equal(mount.getAttribute("data-gosx-scene3d-ready"), "true");
  setNow(26000);
  assert.equal(timers.runInterval(2000), 1, "the watchdog must observe the fresh generation's progress");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "ok");
  assert.ok(env.context.__testWaterWebGPUInstances[1].renderCount >= 1, "the fresh renderer must render immediately");
  assert.equal(env.context.__testWaterWebGPUInstances[0].renderCount, renderedBeforeLoss, "the lost generation must never render again");
});

test("Scene3D ignores probe-ready while the current lost generation awaits lazy WebGL", async () => {
  const harness = await mountLostWaterWebGPU();
  const { env, events, mount, timers, setNow } = harness;
  let pendingWebGLScript: FakeElement = null!;
  env.document.scriptLoader = function(src, scriptElement) {
    assert.equal(src, "/gosx/bootstrap-feature-scene3d-webgl.js");
    env.fetchCalls.push({ url: src, init: {} });
    pendingWebGLScript = scriptElement;
  };

  env.context.__testWaterWebGPUDeviceLost = true;
  setNow(4000);
  assert.equal(timers.runInterval(2000), 1);
  assert.ok(pendingWebGLScript, "device loss must start the lazy WebGL fallback");

  env.context.dispatchEvent({ type: "gosx:scene3d:webgpu-probe-ready" });
  await flushAsyncWork();
  assert.equal(env.context.__testWaterWebGPUInstances.length, 1);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-reason"), "webgpu-device-lost");

  runScript(unusableWaterWebGLChunkSource, env.context, "bootstrap-feature-scene3d-webgl.js");
  pendingWebGLScript.onload!({});
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "unsupported");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "terminal");
  assert.equal(mount.getAttribute("data-gosx-scene3d-ready"), "false");
  assert.equal(events.filter((event) => event.msg === "water-renderer-fallback-unavailable").length, 1);
});

async function mountReownableWebGLFallback() {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-double-loss";
  const events: EmittedEvent[] = [];
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({ lost: new Promise(() => {}), features: new Set(), limits: {} }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__testDoubleLossWebGPUInstances = [];
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              var instance = { lost: false, renderCount: 0, disposeCount: 0 };
              window.__testDoubleLossWebGPUInstances.push(instance);
              canvas.__webgpuClaimed = true;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  return {
                    ready: !instance.lost,
                    deviceLost: instance.lost,
                    deviceLostInfo: instance.lost
                      ? { reason: "destroyed", message: "Device was destroyed." }
                      : null
                  };
                },
                render: function() { instance.renderCount += 1; return "submitted"; },
                dispose: function() { instance.disposeCount += 1; }
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-double-loss",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: mount.id,
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              backendCaps: { capable: ["webgpu", "webgl"] },
              objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }],
            },
          },
        },
      ],
    },
  });
  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);
  env.context.console.info = function() {};
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_scene3d_perf = true;
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => {
    events.push({ level, cat, msg, fields: fields || {} });
  };
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();

  let pendingWebGLScript: FakeElement | null = null;
  env.document.scriptLoader = function(src, scriptElement) {
    assert.equal(src, "/gosx/bootstrap-feature-scene3d-webgl.js");
    env.fetchCalls.push({ url: src, init: {} });
    pendingWebGLScript = scriptElement;
  };
  return { env, events, mount, raf, timers, pendingWebGLScript: () => pendingWebGLScript };
}

async function driveDoubleLossToSharedWebGLWait(harness: Awaited<ReturnType<typeof mountReownableWebGLFallback>>) {
  const { env, mount, raf } = harness;
  const instances = env.context.__testDoubleLossWebGPUInstances;
  const firstCanvas = mount.firstElementChild;
  const firstRenderCount = instances[0].renderCount;
  instances[0].lost = true;
  env.context.dispatchEvent({ type: "gosx:scene3d:webgpu-probe-ready" });
  assert.ok(harness.pendingWebGLScript(), "generation A loss must start the lazy WebGL fetch");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(raf.count(), 0, "lost generation A must own no scheduled frame while fallback waits");

  env.context.__gosx_dispose_engine("gosx-engine-webgpu-double-loss");
  env.context.__gosx_mount_late_engine_factory("GoSXScene3D");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(64);
  await flushAsyncWork();
  assert.equal(instances.length, 2, "explicit remount must adopt fresh WebGPU generation B");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback") || "", "");
  assert.equal(mount.getAttribute("data-gosx-scene3d-ready"), "true");

  instances[1].lost = true;
  env.context.dispatchEvent({ type: "gosx:scene3d:webgpu-probe-ready" });
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js").length,
    1,
    "generation B must subscribe to A's shared fetch without another network request",
  );
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu", "B must not demote before the chunk settles");
  assert.notEqual(mount.getAttribute("data-gosx-scene3d-render-watchdog"), "terminal");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-watchdog-reason"), "webgpu-device-lost");
  assert.equal(raf.count(), 0, "lost generation B must own no scheduled frame while fallback waits");
  mount.firstElementChild.dispatchEvent({ type: "gosx:scene3d:resource-ready" });
  assert.equal(raf.count(), 0, "resource readiness must not reschedule condemned generation B");
  assert.equal(instances[0].renderCount, firstRenderCount, "stale generation A must never render again");
  return { firstCanvas, firstRenderCount, instances };
}

test("Scene3D remounted WebGPU generation re-owns one pending WebGL fetch after double loss", async () => {
  const harness = await mountReownableWebGLFallback();
  const { env, events, mount, raf } = harness;
  const { firstCanvas, firstRenderCount, instances } = await driveDoubleLossToSharedWebGLWait(harness);

  runScript(bootstrapFeatureScene3DWebGLSource, env.context, "bootstrap-feature-scene3d-webgl.js");
  harness.pendingWebGLScript()!.onload!({});
  await flushAsyncWork();
  raf.flush(80);
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-backend"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-device-lost");
  assert.equal(mount.getAttribute("data-gosx-scene3d-ready"), "true");
  assert.notEqual(mount.firstElementChild, firstCanvas, "B must adopt WebGL on an untainted replacement canvas");
  assert.ok((mount.firstElementChild.contextCalls || []).some((call) => call.kind === "webgl2" || call.kind === "webgl"));
  assert.ok(mount.firstElementChild.children.some((child) => child.getAttribute("data-gosx-scene-node-layer") === "true"));
  assert.equal(events.filter((event) => event.msg === "renderer-swap" && event.fields.to === "webgl").length, 1);
  assert.deepEqual(Array.from(instances, (instance: { disposeCount: number }) => instance.disposeCount), [1, 1]);
  assert.equal(instances[0].renderCount, firstRenderCount, "A's stale continuation must be inert");
});

test("Scene3D pending WebGL subscribers stay inert when generation B is explicitly disposed", async () => {
  const harness = await mountReownableWebGLFallback();
  const { env, mount } = harness;
  const { instances } = await driveDoubleLossToSharedWebGLWait(harness);

  env.context.__gosx_dispose_engine("gosx-engine-webgpu-double-loss");
  await flushAsyncWork();
  assert.equal(env.context.__gosx.engines.has("gosx-engine-webgpu-double-loss"), false);
  assert.equal(mount.__gosxScene3DState, undefined);
  assert.equal(mount.__gosxScene3DHandle, undefined);

  runScript(bootstrapFeatureScene3DWebGLSource, env.context, "bootstrap-feature-scene3d-webgl.js");
  harness.pendingWebGLScript()!.onload!({});
  await flushAsyncWork();

  assert.equal(mount.__gosxScene3DState, undefined);
  assert.equal(mount.__gosxScene3DHandle, undefined);
  assert.equal(instances.length, 2);
  assert.deepEqual(Array.from(instances, (instance: { disposeCount: number }) => instance.disposeCount), [1, 1]);
  assert.equal(
    env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js").length,
    1,
  );
});

test("Scene3D WebGL page fetches the lazy WebGL chunk and draws with WebGL", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgl-lazy";
  const env = createContext({
    elements: [mount],
    enableWebGL2: true,
    fetchRoutes: { "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource } },
    manifest: scene3dWebGLSplitManifest("scene-webgl-lazy", {}),
  });
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  await flushAsyncWork();

  const webglFetches = env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js");
  assert.equal(webglFetches.length, 1, "a WebGL page must fetch the WebGL chunk exactly once");
  assert.ok(env.context.__gosx_scene3d_webgl_api, "the chunk must publish __gosx_scene3d_webgl_api");
  assert.equal(typeof env.context.__gosx_scene3d_webgl_api.createScenePBRRendererOrFallback, "function");
  assert.equal(typeof env.context.__gosx_scene3d_webgl_api.createSceneWaterRendererWebGL, "function");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.ok((mount.children[0].contextCalls || []).some((call) => call.kind === "webgl2" || call.kind === "webgl"));
});

test("Scene3D forceWebGL fetches the WebGL chunk and never fetches the WebGPU chunk", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgl-forced";
  const env = createContext({
    elements: [mount],
    enableWebGL2: true,
    enableWebGPU: true,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({ lost: new Promise(() => {}), features: new Set(), limits: {} }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: { "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource } },
    manifest: scene3dWebGLSplitManifest("scene-webgl-forced", { forceWebGL: true }),
  });
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  await flushAsyncWork();

  assert.equal(
    env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js").length,
    1,
    "forceWebGL must force the WebGL fetch even where navigator.gpu exists",
  );
  assert.equal(
    env.fetchCalls.some((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgpu.js"),
    false,
    "forceWebGL must skip WebGPU",
  );
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
});

test("Scene3D WebGPU page does not fetch the WebGL chunk at mount", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgl-unused";
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({ lost: new Promise(() => {}), features: new Set(), limits: {} }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              canvas.getContext("webgpu");
              return { kind: "webgpu", render: function() {}, dispose: function() {} };
            }
          };
        `,
      },
    },
    manifest: scene3dWebGLSplitManifest("scene-webgl-unused", { preferWebGPU: true }),
  });
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(
    env.fetchCalls.some((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js"),
    false,
    "this is the whole saving: a WebGPU page must not download the WebGL renderer",
  );
});

test("Scene3D baseline texture-limit adapter preserves renderer fallback", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-texture-limit";
  let descriptor!: GPUDeviceDescriptor | undefined;
  const env = createContext({
    elements: [mount], enableWebGPU: true,
    createWebGL2Context: () => new FakeWebGLContext({ vendor: "Google Inc.", renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))" }),
    navigatorGPU: {
      requestAdapter: async () => ({
        features: new Set(), limits: { maxSampledTexturesPerShaderStage: 16 },
        requestDevice: async (requested?: GPUDeviceDescriptor) => {
          descriptor = requested;
          return { lost: new Promise(() => {}), features: new Set(), limits: { maxSampledTexturesPerShaderStage: 16 } };
        },
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgl.js": { text: bootstrapFeatureScene3DWebGLSource },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": { text: `
        window.__gosx_scene3d_webgpu_api = { createRenderer: function() {
          window.__testTextureLimit = window.__gosx_scene3d_webgpu_diagnostics().deviceLimits.maxSampledTexturesPerShaderStage;
          return null;
        } };
      ` },
    },
    manifest: scene3dWebGLSplitManifest(mount.id, {
      preferWebGPU: true,
      scene: {
        backendCaps: { capable: ["webgpu", "webgl", "canvas2d"], degraded: {}, reasons: [] },
        objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }],
      },
    }),
  });
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  await flushAsyncWork();
  assert.equal(descriptor?.requiredLimits?.maxSampledTexturesPerShaderStage, undefined);
  assert.equal(env.context.__testTextureLimit, 16);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "canvas");
  assert.ok(mount.children[0].contextCalls!.some(call => call.kind === "2d"));
});

test("Scene3D waits for a pending GPU probe before downloading its renderer", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-pending-probe";
  let resolveAdapter!: (adapter: object) => void;
  const adapterReady = new Promise<object>(resolve => { resolveAdapter = resolve; });
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    navigatorGPU: {
      requestAdapter: () => adapterReady,
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": { text: `
        window.__gosx_scene3d_webgpu_api = { createRenderer: function(canvas) {
          canvas.getContext("webgpu");
          return { kind: "webgpu", render: function() {}, dispose: function() {} };
        } };
      ` },
    },
    manifest: scene3dWebGLSplitManifest(mount.id, {
      preferWebGPU: true,
      scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
    }),
  });
  const raf = installManualRAF(env.context);
  const sourceTag = new FakeElement("script", env.document);
  sourceTag.setAttribute("data-gosx-script", "feature-scene3d");
  sourceTag.setAttribute("data-gosx-scene3d-webgpu-url", "/gosx/bootstrap-feature-scene3d-webgpu.js");
  const integrity = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  sourceTag.setAttribute("data-gosx-scene3d-webgpu-integrity", integrity);
  sourceTag.setAttribute("nonce", "scene-nonce");
  sourceTag.nonce = "scene-nonce";
  env.document.head.appendChild(sourceTag);
  env.document.currentScript = sourceTag;
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  const backendFetches = () => env.fetchCalls.filter(call => /scene3d-web(?:gpu|gl)\.js$/.test(call.url));
  assert.equal(backendFetches().length, 0, "pending capability must not fetch either renderer");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), null);

  resolveAdapter({ requestDevice: async () => ({ lost: new Promise(() => {}) }) });
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  await flushAsyncWork();
  assert.deepEqual(backendFetches().map(call => call.url), ["/gosx/bootstrap-feature-scene3d-webgpu.js"]);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  const script = env.document.querySelector('script[data-gosx-script="feature-scene3d-webgpu"]');
  assert.equal(script.getAttribute("integrity"), integrity);
  assert.equal(script.nonce, "scene-nonce");
});

for (const failure of ["null adapter", "rejected device", "missing canvas context", "rejected canvas configuration"]) {
  test(`Scene3D ${failure} falls back without downloading the WebGPU renderer`, async () => {
    const mount = new FakeElement("div", null);
    mount.id = "scene-webgpu-null-adapter";
    const softwareWebGL = () => new FakeWebGLContext({
      vendor: "Google Inc.",
      renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))",
    });
    const scene = {
      backendCaps: {
        capable: ["webgpu", "webgl", "canvas2d"],
        degraded: {},
        reasons: [],
      },
      objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }],
    };
    const env = createContext({
      elements: [mount],
      enableWebGPU: true,
      createWebGL2Context: softwareWebGL,
      navigatorGPU: {
        requestAdapter: async () => failure === "null adapter" ? null : {
          requestDevice: async () => {
            if (failure === "rejected device") throw new Error("device unavailable");
            return { lost: new Promise(() => {}) };
          },
        },
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
      createWebGPUContext: () => failure === "missing canvas context" ? null : {
        configure() {
          if (failure === "rejected canvas configuration") throw new Error("configuration unavailable");
        },
        unconfigure() {},
      },
      fetchRoutes: {
        "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
        "/gosx/bootstrap-feature-scene3d-webgpu.js": { text: bootstrapFeatureScene3DWebGPUSource },
      },
      manifest: scene3dWebGLSplitManifest("scene-webgpu-null-adapter", {
        preferWebGPU: true,
        scene,
      }),
    });
    const raf = installManualRAF(env.context);
    runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
    runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
    await flushAsyncWork();
    await flushSceneInitialFrameBoundary(raf);
    await flushAsyncWork();

    assert.equal(
      env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js").length,
      1,
      "a failed WebGPU probe must request the WebGL fallback chunk exactly once",
    );
    assert.equal(
      env.fetchCalls.filter((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgpu.js").length,
      0,
      "a failed probe must not download a renderer it cannot use",
    );
    assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
    assert.ok((mount.children[0].contextCalls || []).some((call) => call.kind === "webgl2" || call.kind === "webgl"));
  });
}

test("Scene3D falls through to canvas2d when the lazy WebGL chunk publishes no API", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgl-broken-chunk";
  const events: EmittedEvent[] = [];
  const env = createContext({
    elements: [mount],
    enableWebGL2: false,
    // An empty chunk body loads without error and publishes nothing, which is
    // the failure ensureWebGLFeatureLoaded rejects on.
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgl.js": { text: "" },
    },
    manifest: scene3dWebGLSplitManifest("scene-webgl-broken-chunk", {}),
  });
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => {
    events.push({ level, cat, msg, fields: fields || {} });
  };
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  await flushAsyncWork();

  assert.equal(
    env.fetchCalls.some((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgl.js"),
    true,
    "the mount must still try the chunk",
  );
  assert.equal(env.context.__gosx_scene3d_webgl_api, undefined);
  assert.equal(
    mount.getAttribute("data-gosx-scene3d-renderer"),
    "canvas",
    "an unreachable WebGL chunk must degrade to canvas2d, not to a dead renderer",
  );
});

test("Scene3D base chunk keeps the backend-agnostic PBR helpers eager", () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  const api = env.context.__gosx_scene3d_api;
  assert.ok(api, "base chunk must publish __gosx_scene3d_api");
  // 15b-scene-planner.ts, 10-runtime-scene-core.js and the WebGPU chunk read
  // these. A WebGPU-only page never loads 16-scene-webgl.js, so a helper that
  // slipped back into the lazy chunk would leave one of them undefined here and
  // break WebGPU rendering with no test coverage short of a real GPU.
  for (const name of [
    "scenePBRViewMatrix",
    "scenePBRProjectionMatrix",
    "scenePBRProjectionMatrixForCamera",
    "sceneShadowLightSpaceMatrix",
    "sceneShadowComputeBounds",
    "scenePBRObjectRenderPass",
    "scenePBRDepthSort",
    "generateInstancedGeometry",
    "normalizeInstancedGeometryKind",
    "hashLightContent",
    "hashEnvironmentContent",
  ]) {
    assert.equal(typeof api[name], "function", `__gosx_scene3d_api.${name} must stay eager`);
  }
  for (const name of ["SCENE_POST_TONE_MAPPING", "SCENE_POST_FXAA", "SCENE_POST_CUSTOM_POST"]) {
    assert.equal(typeof api[name], "string", `__gosx_scene3d_api.${name} must stay eager`);
  }
  // Nothing WebGL-specific may leak into the eager chunk.
  assert.equal(env.context.__gosx_scene3d_webgl_api, undefined);
});

test("Scene3D spot lights get a usable default cone when the author omits Angle", () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  const api = env.context.__gosx_scene3d_api;

  // Go's setNumeric drops zero values, so an unset SpotLight.Angle arrives as
  // undefined. cos(0) admits no direction, so a 0 angle used to render nothing
  // on WebGL and WebGPU alike.
  const implicit = api.normalizeSceneLight({ kind: "spot", x: 0, y: 4, z: 0 }, 0, null);
  assert.equal(implicit.kind, "spot");
  assert.ok(implicit.angle > 0, "an omitted spot Angle must not collapse the cone");
  assert.ok(Math.abs(implicit.angle - Math.PI / 6) < 1e-9, "the default cone is 30 degrees");

  // An explicit zero is indistinguishable from unset over the wire, so it takes
  // the same default rather than rendering an invisible light.
  const explicitZero = api.normalizeSceneLight({ kind: "spot", angle: 0 }, 1, null);
  assert.ok(Math.abs(explicitZero.angle - Math.PI / 6) < 1e-9);

  // An authored angle passes through untouched, still clamped to [0, PI].
  const authored = api.normalizeSceneLight({ kind: "spot", angle: Math.PI / 3 }, 2, null);
  assert.ok(Math.abs(authored.angle - Math.PI / 3) < 1e-9);
  const overWide = api.normalizeSceneLight({ kind: "spot", angle: 12 }, 3, null);
  assert.ok(Math.abs(overWide.angle - Math.PI) < 1e-9);

  // Only spot lights read angle. Every other kind keeps 0.
  for (const kind of ["point", "directional", "ambient", "hemisphere", "rect-area"]) {
    assert.equal(api.normalizeSceneLight({ kind }, 4, null).angle, 0, `${kind} must keep angle 0`);
  }
});

test("Scene3D lights keep the reach and falloff the author asked for", () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  const api = env.context.__gosx_scene3d_api;

  for (const kind of ["point", "spot", "rect-area"]) {
    for (const [authored, range, decay] of [
      [{}, 0, 2], // no range is no limit, and the decay is the inverse square
      [{ range: 1000, decay: 12 }, 1000, 12], // nothing is cut off
      [{ range: 1e-30, decay: 1e-30 }, 0, 1e-30], // scene.Zero
      [{ range: 4, decay: 0.05 }, 4, 0.05],
    ] as const) {
      const light = api.normalizeSceneLight({ kind, ...authored }, 0, null);
      assert.deepEqual([light.range, light.decay], [range, decay], `${kind} ${JSON.stringify(authored)}`);
      // Canvas2D has its own falloff for a light without a Decay, live updates included.
      const again = api.normalizeSceneLight({ kind }, 0, light);
      assert.deepEqual([light.decaySet, again.decaySet], ["decay" in authored, "decay" in authored], `${kind} ${JSON.stringify(authored)}`);
    }
  }
});

test("16c-scene-shared-pbr.ts stays free of WebGL context calls", () => {
  const shared = fs.readFileSync(path.join(__dirname, "bootstrap-src", "16c-scene-shared-pbr.ts"), "utf8");
  // Strip line comments so prose about WebGL cannot trip the scan.
  const code = shared.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
  assert.doesNotMatch(code, /\bgl\s*\./, "16c must stay backend-agnostic; a gl. call means the WebGL split leaked back");
  assert.doesNotMatch(code, /WebGL2RenderingContext|createProgram|getContext/,
    "16c must not touch a rendering context");
});

// --- v0.33.2: persistent per-frame WebGPU validation/OOM errors (frames
// keep advancing, but every one is invalid — a stalled-frame-seq watchdog
// cannot see this) must demote (tear down post-FX, retry raw) first, and
// only escalate to a WebGL backend swap if raw rendering ALSO keeps
// erroring after demotion. ---
test("Scene3D WebGPU persistent frame errors demote post-FX first, then fall back to WebGL if raw rendering still errors", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-frame-error";
  let now = 0;
  const events: EmittedEvent[] = [];
  const env: RuntimeTestEnv = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__testWebGPUCreateCount = 0;
          window.__testWebGPUDisposeCount = 0;
          window.__testWebGPURenderCount = 0;
          window.__testWebGPUDemoteCount = 0;
          window.__testWebGPUFrameErrorStreak = 0;
          window.__testWebGPUPostFXDisabled = false;
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              window.__testWebGPUCreateCount += 1;
              canvas.__webgpuClaimed = true;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  return {
                    ready: true,
                    frameErrorStreak: window.__testWebGPUFrameErrorStreak,
                    postFXDisabled: window.__testWebGPUPostFXDisabled,
                    lastError: window.__testWebGPUFrameErrorStreak > 0 ? "Buffer with '' label is invalid" : ""
                  };
                },
                disablePostProcessing: function() {
                  if (window.__testWebGPUPostFXDisabled) return false;
                  window.__testWebGPUPostFXDisabled = true;
                  window.__testWebGPUDemoteCount += 1;
                  return true;
                },
                render: function() { window.__testWebGPURenderCount += 1; },
                dispose: function() { window.__testWebGPUDisposeCount += 1; }
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-frame-error",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-frame-error",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              objects: [
                { kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" },
              ],
            },
          },
        },
      ],
    },
  });
  const originalCreateElement = env.document.createElement.bind(env.document);
  env.document.createElement = function(tagName: string) {
    const element = originalCreateElement(tagName);
    if (String(tagName || "").toLowerCase() === "canvas") {
      const originalGetContext = element.getContext.bind(element);
      element.getContext = function(this: FakeElement, kind: string, options?: WebGLContextAttributes | null) {
        const contextKind = String(kind || "");
        if (
          this.__webgpuClaimed &&
          (contextKind === "2d" || contextKind === "webgl" || contextKind === "webgl2" || contextKind === "experimental-webgl")
        ) {
          this.contextCalls = this.contextCalls || [];
          this.contextCalls.push({ kind, options: options || null, blockedByWebGPU: true });
          return null;
        }
        return originalGetContext(kind, options);
      } as FakeElement["getContext"];
    }
    return element;
  };

  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => {
    events.push({ level, cat, msg, fields: fields || {} });
  };
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  raf.flush(16);
  await flushAsyncWork();

  const firstCanvas = mount.children[0];
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(env.context.__testWebGPUCreateCount, 1);
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-postfx-demoted"), null);

  // --- Step 1: persistent frame errors (well past the streak threshold) ->
  // DEMOTE. Renderer stays WebGPU; only post-FX gets torn down.
  env.context.__testWebGPUFrameErrorStreak = 40;
  now = 2000;
  assert.equal(timers.runInterval(2000), 1);
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu", "demote must NOT swap the renderer");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-postfx-demoted"), "true");
  assert.equal(env.context.__testWebGPUDemoteCount, 1);
  assert.equal(env.context.__testWebGPUCreateCount, 1, "demote must not recreate the renderer");
  assert.equal(mount.children[0], firstCanvas, "demote must not replace the canvas");
  assert.equal(events.some((event) => event.msg === "webgpu-postfx-demoted"), true);
  assert.equal(events.some((event) => event.msg === "webgpu-persistent-frame-error-fallback"), false);
  assert.equal(events.some((event) => event.msg === "renderer-swap"), false);

  // --- Step 2: raw rendering (post-FX already torn down) STILL errors
  // persistently -> FALLBACK to WebGL on a replacement canvas.
  now = 4000;
  assert.equal(timers.runInterval(2000), 1);
  await flushAsyncWork();

  const replacementCanvas = mount.children[0];
  assert.notEqual(replacementCanvas, firstCanvas, "fallback must replace the (WebGPU-tainted) canvas");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-persistent-frame-error");
  assert.equal(env.context.__testWebGPUDisposeCount, 1);
  assert.ok((replacementCanvas.contextCalls || []).some((call) => call.kind === "webgl2" || call.kind === "webgl"));
  assert.equal(events.some((event) => event.msg === "webgpu-persistent-frame-error-fallback"), true);
  assert.equal(events.some((event) => event.msg === "renderer-swap" && event.fields.to === "webgl"), true);
});

test("selective Scene3D bootstrap honors explicit WebGPU preference when WebGL is disabled", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-explicit";
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    createWebGLContext: () => new FakeWebGLContext({
      vendor: "Mesa",
      renderer: "llvmpipe (LLVM 18.1.0, 256 bits)",
    }),
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function() {
              return {
                kind: "webgpu",
                diagnostics: function() {
                  return {};
                },
                render: function() {},
                dispose: function() {}
              };
            }
          };
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-explicit",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-explicit",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            preferWebGL: false,
            scene: {
              objects: [
                { kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" },
              ],
            },
          },
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-webgl-preference"), "disabled");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-preference"), "prefer");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), null);
  assert.equal(
    env.fetchCalls.some((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgpu.js"),
    true,
  );
  assert.equal((mount.children[0].contextCalls || []).some((call) => call.kind === "webgl" || call.kind === "webgl2"), false);
});

test("selective Scene3D bootstrap uses WebGL when WebGPU cannot cover scene features", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-feature-gap";
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              canvas.getContext("webgpu");
              return {
                kind: "webgpu",
                render: function() {},
                dispose: function() {}
              };
            }
          };
          window.__gosx_scene3d_webgpu_loaded = true;
        `,
      },
    },
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-feature-gap",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-feature-gap",
          jsExport: "GoSXScene3D",
          props: {
            width: 360,
            height: 220,
            autoRotate: false,
            scene: {
              backendCaps: { capable: ["webgl"] },
              objects: [
                {
                  id: "wide-grid",
                  kind: "lines",
                  lineDash: true,
                  points: [
                    [0, 0, 0],
                    [1, 0, 0],
                  ],
                  segments: [[0, 1]],
                },
              ],
            },
          },
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-feature-gap");
  assert.equal(
    env.fetchCalls.some((call) => call.url === "/gosx/bootstrap-feature-scene3d-webgpu.js"),
    false,
  );
  assert.equal((mount.children[0].contextCalls || []).some((call) => call.kind === "webgpu"), false);
  assert.equal((mount.children[0].contextCalls || []).some((call) => call.kind === "webgl" || call.kind === "webgl2"), true);
});

test("Scene3D device-lost WebGL fallback stays typed and command-capable until explicit remount", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-webgpu-device-lost-recovery";
  let now = 0;
  const events: EmittedEvent[] = [];
  const env: RuntimeTestEnv = createContext({
    elements: [mount],
    enableWebGPU: true,
    enableWebGL2: true,
    performanceNow: () => now,
    navigatorGPU: {
      requestAdapter: async () => ({
        requestDevice: async () => ({
          lost: new Promise(() => {}),
          features: new Set(),
          limits: {},
        }),
      }),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    fetchRoutes: scene3DCommandFetchRoutes({
      "/gosx/bootstrap-feature-engines.js": {
        text: bootstrapFeatureEnginesSource,
      },
      "/gosx/bootstrap-feature-scene3d-webgpu.js": {
        text: `
          window.__testWebGPUCreateCount = 0;
          window.__testWebGPUDeviceLost = false;
          // One entry per createRenderer() call, in creation order -- lets
          // this test prove render() calls land on the SPECIFIC new
          // instance created during recovery, not just that "some webgpu
          // renderer" rendered (which the OLD, still-broken instance could
          // also satisfy if the mount had merely flipped a flag instead of
          // actually swapping renderers).
          window.__testWebGPUInstances = [];
          window.__gosx_scene3d_webgpu_api = {
            createRenderer: function(canvas) {
              window.__testWebGPUCreateCount += 1;
              var idx = window.__testWebGPUInstances.length;
              window.__testWebGPUInstances.push({ renderCount: 0, disposed: false });
              canvas.__webgpuClaimed = true;
              return {
                kind: "webgpu",
                diagnostics: function() {
                  // Only the FIRST instance ever reports device loss --
                  // the recovered (second) instance is healthy, matching a
                  // real fresh device acquired after reprobe.
                  var lost = idx === 0 && window.__testWebGPUDeviceLost === true;
                  return {
                    ready: !lost,
                    deviceLost: lost,
                    deviceLostInfo: lost ? { reason: "destroyed", message: "Device was destroyed." } : null,
                    adapterInfo: { vendor: "test-vendor", architecture: "test-arch" },
                  };
                },
                render: function() { window.__testWebGPUInstances[idx].renderCount += 1; },
                dispose: function() { window.__testWebGPUInstances[idx].disposed = true; }
              };
            }
          };
        `,
      },
    }),
    manifest: {
      runtime: { path: "/gosx/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-webgpu-device-lost-recovery",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-webgpu-device-lost-recovery",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            preferWebGPU: true,
            autoRotate: true,
            scene: {
              objects: [
                { id: "sticky-box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", live: ["sticky-update"] },
              ],
            },
          },
        },
      ],
    },
  });
  const originalCreateElement = env.document.createElement.bind(env.document);
  env.document.createElement = function(tagName: string) {
    const element = originalCreateElement(tagName);
    if (String(tagName || "").toLowerCase() === "canvas") {
      const originalGetContext = element.getContext.bind(element);
      element.getContext = function(this: FakeElement, kind: string, options?: WebGLContextAttributes | null) {
        const contextKind = String(kind || "");
        if (
          this.__webgpuClaimed &&
          (contextKind === "2d" || contextKind === "webgl" || contextKind === "webgl2" || contextKind === "experimental-webgl")
        ) {
          this.contextCalls = this.contextCalls || [];
          this.contextCalls.push({ kind, options: options || null, blockedByWebGPU: true });
          return null;
        }
        return originalGetContext(kind, options);
      } as FakeElement["getContext"];
    }
    return element;
  };

  const timers = installManualTimers(env.context);
  const raf = installManualRAF(env.context);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  env.context.__gosx_emit = (level: string, cat: string, msg: string, fields?: EmittedEvent["fields"]) => {
    events.push({ level, cat, msg, fields: fields || {} });
  };
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  timers.runDelay(0);
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();

  const firstCanvas = mount.children[0];
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(env.context.__testWebGPUCreateCount, 1);
  const rendersBeforeLoss = env.context.__testWebGPUInstances[0].renderCount;
  assert.equal(rendersBeforeLoss, 2, "WebGPU starts without an extra animation frame");

  // --- Device lost -> the watchdog's forceFallback path swaps to WebGL,
  // exactly like the sibling non-recovery test above. ---
  env.context.__testWebGPUDeviceLost = true;
  now = 4000;
  assert.equal(timers.runInterval(2000), 1);
  await flushAsyncWork();

  const fallbackCanvas = mount.children[0];
  assert.notEqual(fallbackCanvas, firstCanvas);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-device-lost");
  assert.equal(env.context.__testWebGPUInstances[0].disposed, true, "the OLD (broken) webgpu instance must be disposed");
  // Diagnostic surfacing: the loss reason must reach the DOM and the
  // render-watchdog-recovery telemetry event, not just live inside the
  // renderer's own diagnostics().
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgpu-device-lost-reason"), "destroyed");
  const recoveryEvent = events.find((event) => event.msg === "render-watchdog-recovery" && event.fields.reason === "webgpu-device-lost");
  assert.ok(recoveryEvent, "render-watchdog-recovery must fire for the device-lost fallback");
  assert.equal(recoveryEvent.fields.deviceLostReason, "destroyed");
  assert.equal(recoveryEvent.fields.deviceLostMessage, "Device was destroyed.");
  assert.equal(recoveryEvent.fields.adapterInfo && recoveryEvent.fields.adapterInfo.vendor, "test-vendor");

  const stickyState = mount.__gosxScene3DState!;
  const stickyHandle = mount.__gosxScene3DHandle;
  env.document.dispatchEvent(new env.context.CustomEvent("gosx:hub:event", {
    detail: { event: "sticky-update", data: { x: 0.5 } },
  }));
  await flushAsyncWork();
  raf.flush(16);
  assert.equal(stickyState.objects.get("sticky-box")!.x, 0.5, "hub event must remain live on typed fallback");

  const command = await env.context.__gosx.scene3d.dispatchCommands(
    "gosx-engine-webgpu-device-lost-recovery",
    [{ kind: 2, objectId: "sticky-box", data: { x: 1.25 } }],
    { engineID: "gosx-engine-webgpu-device-lost-recovery", timeoutMS: 5000 },
  );
  await flushAsyncWork();
  raf.flush(16);
  assert.equal(command.applied, true);
  assert.equal(stickyState.objects.get("sticky-box")!.x, 1.25);
  const commandRevision = mount.getAttribute("data-gosx-scene3d-command-revision");
  assert.ok(commandRevision);
  assert.equal(mount.getAttribute("data-gosx-scene3d-command-applied-revision"), commandRevision);

  // A recovered probe is telemetry for this mount, never permission to bind
  // the fresh device into a generation that already survived loss on WebGL.
  events.length = 0;
  env.context.dispatchEvent({ type: "gosx:scene3d:webgpu-probe-ready" });
  await flushAsyncWork();

  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgpu-device-lost");
  assert.equal(env.context.__testWebGPUCreateCount, 1, "same-mount probe-ready must not create another WebGPU renderer");
  assert.equal(mount.children[0], fallbackCanvas);
  assert.equal(mount.__gosxScene3DState, stickyState);
  assert.equal(mount.__gosxScene3DHandle, stickyHandle);
  assert.equal(events.some((event) => event.msg === "renderer-swap"), false);

  env.context.console.info = function() {};
  env.context.__gosx_dispose_engine("gosx-engine-webgpu-device-lost-recovery");
  env.context.__gosx_mount_late_engine_factory("GoSXScene3D");
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(16);
  await flushAsyncWork();

  assert.equal(env.context.__testWebGPUCreateCount, 2, "explicit remount may bind the fresh WebGPU generation");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgpu");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback") || "", "");
  assert.notEqual(mount.children[0], fallbackCanvas);
  assert.notEqual(mount.__gosxScene3DState, stickyState);
  assert.notEqual(mount.__gosxScene3DHandle, stickyHandle);
  assert.ok(env.context.__testWebGPUInstances[1].renderCount >= 1);
  assert.equal(env.context.__testWebGPUInstances[0].renderCount, rendersBeforeLoss, "disposed lost generation must never render again");
});

test("Scene3D WebGPU device loss counts once (not twice) against the probe's reprobe backoff, and the loss reason survives a later successful reprobe", async () => {
  const fake1 = makeFakeGPUDevice();
  let resolveLost1: (loss: FakeGPUDeviceLoss) => void = null!;
  fake1.device.lost = new Promise<FakeGPUDeviceLoss>((resolve) => { resolveLost1 = resolve; });

  const fake2 = makeFakeGPUDevice();
  // fake2.device.lost intentionally left as makeFakeGPUDevice's default
  // (a promise that never resolves) -- this test only loses the FIRST device.

  let deviceRequests = 0;
  const adapter = {
    info: { vendor: "test-vendor" },
    requestDevice: async () => {
      deviceRequests += 1;
      return deviceRequests === 1 ? fake1.device : fake2.device;
    },
  };
  let adapterRequests = 0;
  const env = createContext({
    enableWebGPU: true,
    navigatorGPU: {
      requestAdapter: async () => {
        adapterRequests += 1;
        return adapter;
      },
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
  });
  env.context.GPUBufferUsage = {
    MAP_READ: 0x1, MAP_WRITE: 0x2, COPY_SRC: 0x4, COPY_DST: 0x8,
    INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80,
    INDIRECT: 0x100, QUERY_RESOLVE: 0x200,
  };
  env.context.GPUTextureUsage = {
    COPY_SRC: 0x1, COPY_DST: 0x2, TEXTURE_BINDING: 0x4,
    STORAGE_BINDING: 0x8, RENDER_ATTACHMENT: 0x10,
  };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  env.context.createImageBitmap = function(image?: { width?: number; height?: number }) {
    return Promise.resolve({ __kind: "imageBitmap", width: image && image.width || 1, height: image && image.height || 1, close() {} });
  };

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  assert.equal(await env.context.__gosx_scene3d_webgpu_probe_ready(), true);
  assert.equal(adapterRequests, 1);
  assert.equal(deviceRequests, 1);

  runScript(freshFeatureBundleSource("scene3d-webgpu"), env.context, "bootstrap-feature-scene3d-webgpu.js");
  const api = env.context.__gosx_scene3d_webgpu_api;
  assert.ok(api && typeof api.createRenderer === "function");

  const mount = new FakeElement("div", null);
  const gpuCtx = {
    configure() {},
    getCurrentTexture() {
      return { createView() { return { __kind: "canvasTextureView" }; } };
    },
  };
  const canvas = {
    width: 64, height: 64, isConnected: true, childNodes: [], parentNode: mount,
    getBoundingClientRect() { return { width: 64, height: 64 }; },
    getContext(kind: string) { return kind === "webgpu" ? gpuCtx : null; },
  };
  const renderer = api.createRenderer(canvas, {});
  assert.ok(renderer, "createRenderer must succeed against fake1 (probe device)");

  const probeBefore = env.context.__gosx_scene3d_webgpu_probe();
  assert.equal(probeBefore.lostProbeCount, 0);

  // ONE device.lost event. Both 16z's watcher and 16a's renderer-local
  // handler are listening on this exact promise.
  resolveLost1({ reason: "destroyed", message: "Device was destroyed." });
  await flushAsyncWork();
  await flushAsyncWork();

  const probeAfterLoss = env.context.__gosx_scene3d_webgpu_probe();
  assert.equal(probeAfterLoss.lostProbeCount, 1, "one real device loss must count once against the reprobe backoff window, not twice");

  const rendererDiagAfterLoss = renderer.diagnostics();
  assert.equal(rendererDiagAfterLoss.deviceLost, true);
  assert.ok(rendererDiagAfterLoss.deviceLostInfo, "diagnostics().deviceLostInfo must be populated from the real device.lost resolution");
  assert.equal(rendererDiagAfterLoss.deviceLostInfo.reason, "destroyed");
  assert.equal(rendererDiagAfterLoss.deviceLostInfo.message, "Device was destroyed.");

  // The immediate reprobe (sceneWebGPUInvalidateProbe -> sceneWebGPUStartProbe)
  // succeeds against fake2 and clears the SHARED probe snapshot.
  assert.equal(await env.context.__gosx_scene3d_webgpu_probe_ready(), true, "the probe must reacquire a fresh device after the loss");
  const probeRecovered = env.context.__gosx_scene3d_webgpu_probe();
  assert.equal(probeRecovered.lost, null, "the SHARED probe snapshot clears on a successful reprobe");
  assert.equal(deviceRequests, 2);

  // The renderer's OWN lastDeviceLostInfo must survive that shared-snapshot
  // clear -- this renderer instance genuinely did lose its device, and that
  // fact does not become false just because a DIFFERENT device recovered.
  const rendererDiagAfterRecovery = renderer.diagnostics();
  assert.ok(rendererDiagAfterRecovery.deviceLostInfo, "the renderer's own loss detail must survive the shared probe snapshot clearing");
  assert.equal(rendererDiagAfterRecovery.deviceLostInfo.reason, "destroyed");
  assert.equal(probeAfterLoss.lostProbeCount, 1, "still one -- the reprobe/recovery cycle itself must not add another count");
});

test("Scene3D WebGL-first mount inside a poster stage yields for a paint frame before WebGL init", async () => {
  const createMountEnv = (withPosterStage: boolean) => {
    const stage = withPosterStage ? new FakeElement("div", null) : null;
    if (stage) stage.setAttribute("data-gosx-scene3d-poster-stage", "true");
    const mount = new FakeElement("div", null);
    mount.id = withPosterStage ? "scene-webgl-poster" : "scene-webgl-bare";
    if (stage) stage.appendChild(mount);
    const env = createContext({
      elements: [stage || mount],
      enableWebGL2: true,
      fetchRoutes: {
        "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
        "/gosx/bootstrap-feature-scene3d-webgl.js": {
          text: `
            window.__webglCreates = 0;
            ${bootstrapFeatureScene3DWebGLSource}
            for (var _k of ["prepareScenePBRInitialRenderer", "createScenePBRRendererOrFallback", "createSceneWaterRendererWebGL"]) {
              (function(name) {
                var orig = window.__gosx_scene3d_webgl_api[name];
                if (typeof orig !== "function") return;
                window.__gosx_scene3d_webgl_api[name] = function() {
                  window.__webglCreates += 1;
                  return orig.apply(this, arguments);
                };
              })(_k);
            }
          `,
        },
      },
      manifest: scene3dWebGLSplitManifest(mount.id, { forceWebGL: true }),
    });
    const raf = installManualRAF(env.context);
    const timers = installManualTimers(env.context);
    runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
    runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
    return { mount, env, raf, timers };
  };

  // 1. Poster stage: waits for double requestAnimationFrame BEFORE capability probe and WebGL init.
  const poster = createMountEnv(true);
  await flushAsyncWork();
  assert.equal(poster.env.context.__gosx?.scene3dWebGLProbe, undefined, "poster-stage WebGL mount must yield before sceneProbeWebGLRenderer");
  assert.equal(poster.env.context.__webglCreates || 0, 0, "poster-stage WebGL mount must yield before WebGL init");
  assert.ok(poster.raf.count() >= 1, "poster-stage WebGL mount must schedule first requestAnimationFrame");
  poster.raf.flush();
  await flushAsyncWork();
  assert.equal(poster.env.context.__gosx?.scene3dWebGLProbe, undefined, "poster-stage WebGL mount must wait for second rAF before sceneProbeWebGLRenderer");
  assert.equal(poster.env.context.__webglCreates || 0, 0, "poster-stage WebGL mount must wait for second rAF before WebGL init");
  assert.ok(poster.raf.count() >= 1, "poster-stage WebGL mount must schedule second requestAnimationFrame");
  poster.raf.flush();
  await flushAsyncWork();
  assert.ok(poster.env.context.__gosx?.scene3dWebGLProbe, "poster-stage WebGL mount must probe WebGL after double-rAF paint yield");
  assert.equal(poster.env.context.__webglCreates, 1, "poster-stage WebGL mount must initialize after double-rAF paint yield");

  // 2. Bare mount without poster stage: probes and initializes immediately without waiting on rAF.
  const bare = createMountEnv(false);
  await flushAsyncWork();
  assert.ok(bare.env.context.__gosx?.scene3dWebGLProbe, "bare WebGL mount must probe immediately without waiting on rAF");
  assert.equal(bare.env.context.__webglCreates, 1, "bare WebGL mount must not wait on requestAnimationFrame before init");

  // 3. Superseded before second rAF settles: probe and WebGL init are both skipped.
  const stage3 = new FakeElement("div", null);
  stage3.setAttribute("data-gosx-scene3d-poster-stage", "true");
  const mount3 = new FakeElement("div", null);
  mount3.id = "scene-webgl-superseded";
  stage3.appendChild(mount3);
  const env3 = createContext({
    elements: [stage3],
    enableWebGL2: true,
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-scene3d-webgl.js": {
        text: `window.__webglCreates = 0; ${bootstrapFeatureScene3DWebGLSource}`,
      },
    },
    manifest: undefined,
  });
  const raf3 = installManualRAF(env3.context);
  installManualTimers(env3.context);
  runScript(bootstrapRuntimeSource, env3.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env3.context, "bootstrap-feature-scene3d.js");
  let current = true;
  const supersededPromise = env3.context.__gosx_engine_factories.GoSXScene3D({
    mount: mount3,
    props: { forceWebGL: true },
    isCurrent: () => current,
  });
  await flushAsyncWork();
  assert.equal(env3.context.__gosx?.scene3dWebGLProbe, undefined);
  assert.ok(raf3.count() >= 1);
  current = false;
  raf3.flush();
  await flushAsyncWork();
  raf3.flush();
  await flushAsyncWork();
  await supersededPromise;
  assert.equal(env3.context.__gosx?.scene3dWebGLProbe, undefined, "superseded mount must skip sceneProbeWebGLRenderer");
  assert.equal(env3.context.__webglCreates || 0, 0, "superseded mount must skip WebGL init after paint yield");
});
