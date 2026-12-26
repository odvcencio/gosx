"use strict";

const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
// Selective feature-bundle loading, browser capability gates, the engine
// factory contract, backend honesty gating and the video sync parity vector.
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
  bootstrapFeatureIslandsSource,
  bootstrapFeatureEnginesSource,
  bootstrapFeatureEngineSurfacesSource,
  bootstrapFeatureHubsSource,
  FakeTextNode,
  FakeElement,
  createContext,
  installManualRAF,
  installManualTimers,
  runScript,
  flushAsyncWork,
  loadVideoSyncJSEngineFactory,
  readSceneMountSrc,
} = require("./runtime-test-harness.ts");

type CapabilityStatus = import("./runtime-test-harness.ts").CapabilityStatus;
type EngineFactoryContext = import("./runtime-test-harness.ts").EngineFactoryContext;
type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeSocket = import("./runtime-test-harness.ts").FakeSocket;
type SceneRenderBundle = import("./runtime-test-harness.ts").SceneRenderBundle;

test("bootstrap decompresses compressedPositions for Scene3D points", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-decompress-root";

  // Create a compressedPositions payload matching Go's scalar quantization format.
  // 6 floats: [1.0, 2.0, 3.0, 4.0, 5.0, 6.0]
  // min=1.0, max=6.0, 2-bit quantization (4 levels: 0,1,2,3)
  // Indices: 0, floor((2-1)/(6-1)*3+0.5)=1, 1, 2, 2, 3
  // step = (6-1)/3 = 1.6667
  // Packed 2-bit: indices [0,1,1,2,2,3] → byte layout
  // byte 0: idx0(00) | idx1(01) | idx2(01) | idx3(10) = 0b10010100 = 0x94
  // byte 1: idx4(10) | idx5(11) | pad      | pad      = 0b00001110 = 0x0E
  const packed = Buffer.from([0x94, 0x0E]).toString("base64");

  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: {
      engines: [
        {
          id: "gosx-engine-decompress",
          component: "GoSXScene3D",
          kind: "surface",
          mountId: "scene-decompress-root",
          props: {
            width: 200,
            height: 200,
            background: "#000",
            camera: { x: 0, y: 0, z: 5, fov: 72 },
            scene: {
              points: [
                {
                  id: "compressed-cloud",
                  count: 2,
                  color: "#fff",
                  size: 2,
                  compressedPositions: [
                    {
                      packed: packed,
                      norm: 1.0,    // min value
                      maxVal: 6.0,  // max value
                      dim: 6,
                      bitWidth: 2,
                      count: 6,
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  // The decompressor should have replaced compressedPositions with positions.
  // Verify the engine mounted and the scene rendered without errors.
  assert.equal(env.consoleLogs.error.length, 0, "expected no errors, got: " + JSON.stringify(env.consoleLogs.error));
  const engineState = env.context.__gosx.engines.get("gosx-engine-decompress");
  assert.ok(engineState, "expected engine to mount");
});

test("selective runtime loads islands feature and shared wasm only when islands are declared", async () => {
  const wrapper = new FakeElement("div", null);
  const componentRoot = new FakeElement("div", null);
  wrapper.id = "gosx-island-runtime";
  componentRoot.appendChild(new FakeTextNode("0", null));
  wrapper.appendChild(componentRoot);

  const env = createContext({
    elements: [wrapper],
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "/counter.json": { text: '{"name":"Counter"}' },
      "/gosx/bootstrap-feature-islands.js": { text: bootstrapFeatureIslandsSource },
    },
    manifest: {
      runtime: { path: "/runtime.wasm" },
      islands: [
        {
          id: "gosx-island-runtime",
          component: "Counter",
          props: { initial: 1 },
          programRef: "/counter.json",
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();

  assert.equal(env.hydrateCalls.length, 1);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/runtime.wasm"), true);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-islands.js"), true);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-engines.js"), false);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-hubs.js"), false);
  assert.equal(env.context.__gosx.islands.size, 1);
});

for (const [name, source] of [["bootstrap-runtime.js", bootstrapRuntimeSource], ["bootstrap.js", bootstrapSource]] as const) test(`kernel engines load the shared core runtime without hydrating an application program (${name})`, async () => {
  const mount = new FakeElement("div", null); mount.id = "kernel-root";
  const env = createContext({
    elements:[mount],
    engineFactories:{KernelHelper(ctx){assert.equal(ctx.runtimeMode,"kernel");ctx.mount.setAttribute("data-mounted","true");return{};}},
    fetchRoutes:{"/runtime.wasm":{bytes:[0,97,115,109]},"/gosx/bootstrap-feature-engines.js":{text:bootstrapFeatureEnginesSource}},
    manifest:{runtime:{path:"/runtime.wasm"},engines:[{id:"kernel",component:"KernelHelper",kind:"surface",runtime:"kernel",mountId:"kernel-root",props:{}}]},
  });
  runScript(source,env.context,name);await flushAsyncWork();
  assert.ok(env.fetchCalls.some(entry=>entry.url==="/runtime.wasm"));
  assert.equal(env.hydrateCalls.length,0);
  assert.equal(mount.getAttribute("data-mounted"),"true");
  await env.context.__gosx_dispose_page();
});

// aborted rejects when the page ends the request.
const aborted = (init: { signal?: AbortSignal | null }) => new Promise<never>((_, reject) => {
  init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
});

// openKernelPage opens a page with bootstrap.js alone. Its Go runtime loads when
// the test calls start, or fails when it calls fail. The runtime of a page with
// hubs is always there. The engines log their mounts, and the page logs its events.
function openKernelPage(engines: object[], elements: FakeElement[] = []) {
  const log: string[] = [];
  let answer!: (reply: object) => void;
  const answered = new Promise<object>((resolve) => { answer = resolve; });
  const env = createContext({
    elements: ["kernel", "plain", "late", "next"].map((id) => { const mount = new FakeElement("div", null); mount.id = id + "-root"; return mount; }).concat(elements),
    engineFactories: { Helper(ctx) { log.push(ctx.id); return {}; } },
    fetchRoutes: { "/runtime.wasm": (_url, init) => Promise.race([answered, aborted(init)]), "/collab.wasm": { bytes: [] }, "/gosx/surface/runtime.js": { text: "" } },
    manifest: { runtime: { path: "/runtime.wasm" }, engines },
  });
  env.document.addEventListener("gosx:ready", () => log.push("ready"));
  runScript(bootstrapSource, env.context, "bootstrap.js");
  const gosx = env.context.__gosx;
  // The harness completes the runtime reference of the page's manifest.
  const runtime = JSON.parse(env.document.getElementById("gosx-manifest")!.textContent).runtime;
  return {
    env, log, gosx, runtime,
    // The manifest has the hash of no bytes, because the harness can't read ahead what this route answers.
    start: () => answer({ bytes: [] }),
    fail: () => answer({ ok: false, status: 404, text: "" }),
    runtimeLoads: () => env.fetchCalls.map((entry) => entry.url).filter((url) => url.endsWith(".wasm")),
    // A runtime with other features. The page sees them in the handshake once it has started.
    collab: () => {
      const { abi } = env.context.__gosx.runtime, { variants } = env.context.__gosx_runtime_contract;
      const handshake = abi.handshake;
      abi.handshake = () => env.fetchCalls.some((entry) => entry.url === "/collab.wasm") ? { ...handshake(), variant: "collab", featureMask: variants.collab } : handshake();
      return { ...runtime, path: "/collab.wasm", variant: "collab", featureMask: variants.collab };
    },
    // navigate opens the next page the way a soft navigation does.
    async navigate(manifest: object) {
      await env.context.__gosx_dispose_page();
      const element = env.document.getElementById("gosx-manifest")!;
      element.textContent = JSON.stringify(manifest);
      env.context.__gosx_manifest = null;
      await env.context.__gosx_bootstrap_page(new Set());
    },
  };
}
const kernelPageEngine = (id: string, extra: object = {}) => ({ id, component: "Helper", kind: "surface", mountId: id + "-root", props: {}, ...extra });

test("bootstrap.js shows a page with kernel engines before the Go runtime has loaded, and mounts it once", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" }), kernelPageEngine("plain")]);
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "plain", "ready"]);
  assert.equal(page.gosx.ready, true);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm"]);
  page.start();
  await flushAsyncWork();
  assert.equal(typeof page.env.context.__gosx_hydrate, "function", "the runtime started");
  assert.deepEqual(page.log, ["kernel", "plain", "ready"]);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("bootstrap.js keeps a page with kernel engines if the Go runtime can't start", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" }), kernelPageEngine("plain")]);
  delete page.env.context.Go; // The page has no wasm_exec.js.
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "plain", "ready"]);
  assert.equal(page.env.consoleLogs.error.length, 1);
  assert.match(String(page.env.consoleLogs.error[0]), /failed to load verified WASM runtime/);
  await page.gosx.applyManifestDelta({ runtime: page.runtime, engines: [kernelPageEngine("late", { runtime: "kernel" })] });
  assert.deepEqual(page.log, ["kernel", "plain", "ready", "late"]);
});

test("bootstrap.js loads the Go runtime for a streamed kernel engine, and the page doesn't mount again", async () => {
  const page = openKernelPage([kernelPageEngine("plain")]);
  await flushAsyncWork();
  assert.deepEqual(page.runtimeLoads(), []);
  await page.gosx.applyManifestDelta({ runtime: page.runtime, engines: [kernelPageEngine("late", { runtime: "kernel" })] });
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm"]);
  page.start();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["plain", "ready", "late"]);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("a Go runtime that arrives after a navigation doesn't mount the next page again", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  await page.navigate({ engines: [kernelPageEngine("next")] });
  await flushAsyncWork();
  page.start();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "next", "ready"]);
  // The same page opens again, with the same manifest.
  await page.env.context.__gosx_dispose_page();
  await page.env.context.__gosx_bootstrap_page(new Set());
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "next", "ready", "next", "ready"]);
});

test("a Go runtime that hangs while it starts doesn't keep the next page from mounting", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  let runs = 0;
  page.env.context.Go = function Go(this: { importObject: object; run: () => Promise<void> }) {
    this.importObject = {};
    this.run = () => { runs++; return new Promise(() => {}); };
  };
  page.start();
  await flushAsyncWork();
  assert.equal(runs, 1);
  await page.navigate({ engines: [kernelPageEngine("next")] });
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "next", "ready"]);
});

test("bootstrap.js mounts a page without the Go runtime through the ready function as it is installed", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "plain-root";
  const env = createContext({ elements: [mount], engineFactories: { Helper: () => ({}) }, manifest: { engines: [kernelPageEngine("plain")] } });
  // gosx perf wraps the function when bootstrap.js sets it, and reads from the wrapper that the page is ready.
  let installed: ((...args: unknown[]) => void) | undefined, calls = 0;
  Object.defineProperty(env.context, "__gosx_runtime_ready", {
    configurable: true,
    get: () => installed,
    set(ready: (...args: unknown[]) => void) { installed = (...args) => { calls++; ready(...args); }; },
  });
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  assert.equal(env.context.__gosx.ready, true);
  assert.equal(calls, 1);
});

test("a page that needs the Go runtime mounts when the load that the page before started ends", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  const next = page.navigate({ runtime: page.runtime, engines: [kernelPageEngine("next", { runtime: "shared" })] });
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready"]);
  page.start();
  await next;
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "next", "ready"]);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm"]);
});

const needsRuntime = (page: ReturnType<typeof openKernelPage>) => ({ runtime: page.runtime, engines: [kernelPageEngine("next", { runtime: "shared" })] });

test("a page that needs the Go runtime loads it again if the download of the page before stands still", async () => {
  const kernel = (page: ReturnType<typeof openKernelPage>) => ({ runtime: page.runtime, engines: [kernelPageEngine("plain", { runtime: "kernel" })] });
  const ways: Record<string, (page: ReturnType<typeof openKernelPage>) => Promise<void>> = {
    navigation: (page) => page.navigate(needsRuntime(page)),
    "streamed part": (page) => page.gosx.applyManifestDelta(needsRuntime(page)),
    // The second page or part with a kernel engine goes on with the same download.
    "second kernel page": async (page) => { await page.navigate(kernel(page)); await flushAsyncWork(); await page.navigate(needsRuntime(page)); },
    "streamed kernel part": async (page) => { await page.gosx.applyManifestDelta(kernel(page)); await page.navigate(needsRuntime(page)); },
  };
  for (const [name, open] of Object.entries(ways)) {
    const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
    await flushAsyncWork();
    const timers = installManualTimers(page.env.context);
    const next = open(page);
    await flushAsyncWork();
    await flushAsyncWork();
    assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm"], name);
    assert.ok(!page.log.includes("next"), name);
    timers.runInterval(20000);
    await flushAsyncWork();
    assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm", "/runtime.wasm"], name);
    // Chrome's cache can still wait for the first download, and would keep the second waiting.
    assert.deepEqual(page.env.fetchCalls.map((entry) => entry.init?.cache), ["default", "reload"], name);
    page.start();
    await next;
    await flushAsyncWork();
    assert.deepEqual(page.log.slice(-2), ["next", "ready"], name);
    assert.equal(page.env.consoleLogs.error.length, 1, name);
    assert.equal(timers.runInterval(20000), 0, name);
  }
});

test("a page that needs the Go runtime doesn't end a slow download that goes on", async () => {
  const page = openKernelPage([kernelPageEngine("plain")]);
  await flushAsyncWork();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let loads = 0;
  page.env.context.fetch = async (_url: string, init: RequestInit) => {
    loads++;
    return new Response(new ReadableStream({ start(controller) { body = controller; init.signal?.addEventListener("abort", () => controller.error(new Error("aborted"))); } }));
  };
  await page.gosx.applyManifestDelta({ runtime: page.runtime, engines: [kernelPageEngine("late", { runtime: "kernel" })] });
  const timers = installManualTimers(page.env.context);
  const next = page.navigate(needsRuntime(page));
  await flushAsyncWork();
  for (let part = 0; part < 5; part++) {
    body.enqueue(new Uint8Array(0)); // The manifest has the hash of no bytes.
    await flushAsyncWork();
    timers.runDelay(20000);
    timers.runInterval(20000);
    await flushAsyncWork();
  }
  assert.equal(loads, 1);
  body.close();
  await next;
  await flushAsyncWork();
  assert.deepEqual([loads, page.log], [1, ["plain", "ready", "late", "next", "ready"]]);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("a page that needs a runtime which the page before couldn't load tries again", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  const next = page.navigate({ runtime: page.collab(), engines: [kernelPageEngine("next", { runtime: "shared" })] });
  page.fail();
  await next;
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "next", "ready"]);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm", "/collab.wasm"]);
});

test("a page loads its own runtime if the one of the page before lacks its features", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  page.start();
  await flushAsyncWork();
  await page.navigate({ runtime: page.collab(), engines: [kernelPageEngine("next", { runtime: "shared" })] });
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "next", "ready"]);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm", "/collab.wasm"]);
  // A runtime that a page loaded for itself stays on all pages after it.
  const engine = { ...page.runtime, path: "/engine.wasm", variant: "engine", featureMask: page.env.context.__gosx_runtime_contract.variants.engine };
  await page.navigate({ runtime: engine, engines: [kernelPageEngine("late", { runtime: "shared" })] });
  await flushAsyncWork();
  assert.deepEqual(page.log.slice(-2), ["late", "ready"]);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm", "/collab.wasm"]);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("a streamed part of a kernel page gets a runtime with its features", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  const late = page.gosx.applyManifestDelta({ runtime: page.collab(), engines: [kernelPageEngine("late", { runtime: "shared" })] });
  page.start();
  await late;
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "late", "ready"]);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm", "/collab.wasm"]);
});

test("a streamed part doesn't replace the runtime that a part before it uses", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  page.start();
  await page.gosx.applyManifestDelta({ runtime: page.runtime, engines: [kernelPageEngine("late", { runtime: "shared" })] });
  await page.gosx.applyManifestDelta({ runtime: page.collab(), engines: [kernelPageEngine("next", { runtime: "shared" })] });
  assert.deepEqual(page.log, ["kernel", "ready", "late", "next"]);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm"]);
});

test("a streamed part that waits for a runtime ends with its page", async () => {
  // The runtime of the page has what the part needs, or lacks it.
  for (const fits of [true, false]) {
    const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
    await flushAsyncWork();
    const late = page.gosx.applyManifestDelta({ runtime: fits ? page.runtime : page.collab(), engines: [kernelPageEngine("late", { runtime: "shared" })] });
    await flushAsyncWork();
    const next = page.navigate({ runtime: page.runtime, engines: [kernelPageEngine("next", { runtime: "shared" })] });
    // The runtime of the first page still loads, so the next page isn't ready when its own part comes.
    const last = page.gosx.applyManifestDelta({ engines: [kernelPageEngine("plain")] });
    page.start();
    await Promise.all([late, next, last]);
    await flushAsyncWork();
    assert.deepEqual(page.log, ["kernel", "ready", "next", "ready", "plain"], `fits: ${fits}`);
    assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm"]);
  }
});

test("a streamed part that ended leaves the runtime to the pages after it", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  const late = page.gosx.applyManifestDelta({ runtime: page.runtime, engines: [kernelPageEngine("late", { runtime: "shared" })] });
  await flushAsyncWork();
  await page.navigate({ engines: [kernelPageEngine("plain")] });
  page.start();
  await late;
  await page.navigate({ runtime: page.collab(), engines: [kernelPageEngine("next", { runtime: "shared" })] });
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "plain", "ready", "next", "ready"]);
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm", "/collab.wasm"]);
});

test("a streamed part that waits for its page to start ends with that page", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "shared" })]);
  await flushAsyncWork();
  const late = page.gosx.applyManifestDelta({ engines: [kernelPageEngine("late")] });
  await page.navigate({ engines: [kernelPageEngine("next")] });
  await late;
  await flushAsyncWork();
  assert.deepEqual(page.log, ["next", "ready"]);
});

test("of two pages that wait for the runtime of the page before, only the last one mounts", async () => {
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })]);
  await flushAsyncWork();
  const pages = ["plain", "next"].map((id) => page.navigate({ runtime: page.runtime, engines: [kernelPageEngine(id, { runtime: "shared" })] }));
  await flushAsyncWork();
  page.start();
  await Promise.all(pages);
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready", "next", "ready"]);
});

test("a second Go runtime that takes over the page's helpers mounts the page again", async () => {
  const page = openKernelPage([kernelPageEngine("next", { runtime: "shared" })]);
  page.start();
  await flushAsyncWork();
  page.env.context.__gosx_runtime_ready();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["next", "ready", "next", "ready"]);
});

test("bootstrap.js leaves the Go runtime to the loader of engine surfaces if the page has one", async () => {
  const surface = new FakeElement("canvas", null), script = new FakeElement("script", null);
  surface.setAttribute("data-gosx-engine-bytecode", "/surface.json");
  script.setAttribute("src", "/gosx/surface/runtime.js");
  const page = openKernelPage([kernelPageEngine("kernel", { runtime: "kernel" })], [surface, script]);
  await flushAsyncWork();
  assert.deepEqual(page.log, ["kernel", "ready"]);
  assert.deepEqual(page.runtimeLoads(), []);
  // A soft navigation doesn't run that script.
  await page.navigate({ runtime: page.runtime, engines: [kernelPageEngine("next", { runtime: "kernel" })] });
  assert.deepEqual(page.runtimeLoads(), ["/runtime.wasm"]);
});

test("selective runtime loads islands feature for compute islands", async () => {
  const env = createContext({
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "/fight-controller.json": { text: '{"name":"FightController"}' },
      "/gosx/bootstrap-feature-islands.js": { text: bootstrapFeatureIslandsSource },
    },
    manifest: {
      runtime: { path: "/runtime.wasm" },
      computeIslands: [
        {
          id: "gosx-compute-runtime",
          component: "FightController",
          props: { match: "abc" },
          programRef: "/fight-controller.json",
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();

  assert.equal(env.computeHydrateCalls.length, 1);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/runtime.wasm"), true);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-islands.js"), true);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-engines.js"), false);
  assert.equal(env.context.__gosx.computeIslands.size, 1);
});

test("selective runtime mounts native JS engines without loading the shared wasm runtime", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "engine-root";

  const env = createContext({
    elements: [mount],
    engineFactories: {
      Painter(context) {
        context.mount.setAttribute("data-mounted", "true");
        return {
          dispose() {
            context.mount.setAttribute("data-disposed", "true");
          },
        };
      },
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-runtime",
          component: "Painter",
          kind: "surface",
          mountId: "engine-root",
          jsExport: "Painter",
          props: { color: "#8de1ff" },
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();

  assert.equal(env.fetchCalls.some((entry) => entry.url === "/runtime.wasm"), false);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-engines.js"), true);
  const enginesScript = env.document.head.children.find((child) =>
    child.tagName === "SCRIPT" && child.src === "/gosx/bootstrap-feature-engines.js"
  );
  assert.equal(enginesScript?.getAttribute("data-gosx-script"), "feature-engines");
  assert.equal(env.context.__gosx.engines.size, 1);
  assert.equal(mount.getAttribute("data-mounted"), "true");

  await env.context.__gosx_dispose_page();
  assert.equal(mount.getAttribute("data-disposed"), "true");
});

// Regression test for the split feature-bundle build: bootstrap-feature-engines.js
// runs in its own IIFE (see 26b-feature-engines-prefix.js), separate from the
// runtime bundle's closure. normalizeEngineRenderBundle (concatenated in from
// 30-tail.js's "engine mounting" section) normalizes the camera/label/html/
// surface fields of ANY runtime:"shared" engine's render bundle — not just
// GoSXScene3D's — via sceneRenderCamera, sceneLabelClassName,
// normalizeTextLayoutOverflow, normalizeSceneLabelCollision,
// normalizeSceneLabelWhiteSpace, normalizeSceneLabelAlign,
// normalizeSceneHTMLMode, normalizeSceneHTMLPointerEvents, and clamp01 — all
// of which live in 00-textlayout.js / 10-runtime-scene-core.js /
// 11-scene-math.ts, none of which bootstrap-feature-engines.js carries.
//
// Before the fix, a page whose ONLY shared-runtime engine is a non-Scene3D
// surface (so bootstrap-feature-scene3d.js never loads — manifestFeatureNames
// only requests "scene3d" for a GoSXScene3D component) threw
// "ReferenceError: sceneRenderCamera is not defined" (or one of the sibling
// normalizers) the first time that engine's render bundle carried a camera,
// label, or html entry. decodeEngineRenderBundle's try/catch silently
// swallowed it and returned null, dropping the entire render bundle every
// frame with no visible error to the app.
test("shared-runtime engine render bundle normalizes camera/labels/html/surfaces under the split runtime+engines-only bundles (no scene3d)", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "shared-surface-root";

  const renderedBundles: (SceneRenderBundle | null)[] = [];

  const env = createContext({
    elements: [mount],
    engineFactories: {
      // A custom (non-Scene3D) runtime:"shared" engine factory, mirroring how
      // a third-party //gosx:engine that opts into the shared WASM runtime
      // would drive its own render loop via ctx.runtime.renderFrame().
      TestSharedSurface(context) {
        context.mount.setAttribute("data-mounted", "true");
        const bundle = context.runtime.renderFrame(0, 320, 180);
        renderedBundles.push(bundle);
        return { dispose() {} };
      },
    },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/bootstrap-feature-engine-surfaces.js": { text: bootstrapFeatureEngineSurfacesSource },
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
    },
    manifest: {
      runtime: { path: "/runtime.wasm" },
      engines: [
        {
          id: "gosx-engine-shared-surface",
          component: "TestSharedSurface",
          kind: "surface",
          mountId: "shared-surface-root",
          runtime: "shared",
          jsExport: "TestSharedSurface",
          props: { width: 320, height: 180 },
        },
      ],
    },
    onRenderEngine: () => JSON.stringify({
      camera: { kind: "orthographic", x: 1, y: 2, z: 3, zoom: 2 },
      labels: [
        {
          id: "lbl-1",
          text: "Hi",
          position: { x: 1, y: 2 },
          overflow: "ellipsis",
          collision: "allow",
          whiteSpace: "pre",
          textAlign: "left",
        },
      ],
      html: [
        {
          id: "html-1",
          target: "t1",
          mode: "texture",
          html: "<b>hi</b>",
          pointerEvents: "auto",
          opacity: 1.4, // out-of-range on purpose — exercises clamp01
        },
      ],
      positions: [0, 1, 2],
      colors: [1, 1, 1, 1],
      surfaces: [{ id: "surf-1", sourceKind: "video", textureKey: "tex-1" }],
    }),
  });

  const uncaughtErrors: unknown[] = [];
  env.context.addEventListener("error", (event: { error?: unknown }) => {
    uncaughtErrors.push(event && event.error ? event.error : event);
  });

  // The split-bundle combo that reproduces the bug: the runtime chunk plus
  // the "engines" feature chunk ONLY. bootstrap-feature-scene3d.js never
  // loads (no GoSXScene3D entry in the manifest), so anything that used to
  // rely on Scene3D's chunk having already populated window.__gosx_runtime_api
  // must resolve on its own.
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();

  assert.deepEqual(uncaughtErrors, [], "mounting the shared-runtime surface must not throw");
  assert.equal(env.consoleLogs.error.length, 0, "expected no console.error, got: " + JSON.stringify(env.consoleLogs.error));
  assert.equal(mount.getAttribute("data-mounted"), "true");
  assert.equal(renderedBundles.length, 1);

  const bundle = renderedBundles[0];
  assert.ok(bundle, "renderFrame must return a normalized bundle, not null");
  assert.equal(bundle.camera.kind, "orthographic");
  assert.equal(bundle.camera.zoom, 2);
  assert.equal(bundle.labels.length, 1);
  assert.equal(bundle.labels[0].overflow, "ellipsis");
  assert.equal(bundle.labels[0].collision, "allow");
  assert.equal(bundle.labels[0].whiteSpace, "pre");
  assert.equal(bundle.labels[0].textAlign, "left");
  assert.equal(bundle.html.length, 1);
  assert.equal(bundle.html[0].mode, "texture");
  assert.equal(bundle.html[0].pointerEvents, "auto");
  assert.equal(bundle.html[0].opacity, 1, "clamp01 must clamp opacity to 1");
  assert.equal(bundle.surfaces!.length, 1);
  assert.equal(bundle.surfaces![0].sourceKind, "video");

  await env.context.__gosx_dispose_page();
});

test("selective runtime mounts builtin video sync without the hub feature chunk", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "video-runtime-root";
  let socket: FakeSocket & { sent: string[]; closeCalls: number } = null!; // set by createWebSocket

  const env = createContext({
    elements: [mount],
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
    },
    createWebSocket(url) {
      socket = {
        url,
        readyState: 1,
        sent: [],
        closeCalls: 0,
        send(payload: string) {
          this.sent.push(payload);
        },
        close() {
          this.closeCalls += 1;
          this.readyState = 3;
        },
      };
      return socket;
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-video",
          component: "SyncedVideo",
          kind: "video",
          mountId: "video-runtime-root",
          capabilities: ["video", "fetch", "audio"],
          props: {
            src: "/media/promo.mp4",
            sync: "/api/theatre/ROOM01/ws",
            syncMode: "follow",
          },
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  await flushAsyncWork();

  assert.equal(env.fetchCalls.some((entry) => entry.url === "/runtime.wasm"), false);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-engines.js"), true);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-hubs.js"), false);
  assert.equal(env.context.__gosx.engines.size, 1);
  assert.equal(mount.firstChild && mount.firstChild.tagName, "VIDEO");
  assert.ok(socket, "expected video sync websocket to connect");
  assert.equal(socket.url, "ws://localhost:3000/api/theatre/ROOM01/ws");
  assert.equal(
    env.consoleLogs.error.some((entry) => entry.includes("failed to mount engine gosx-engine-video")),
    false,
  );
});

test("selective runtime video engines load HLS.js through the feature API", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "video-hls-runtime-root";

  const env = createContext({
    elements: [mount],
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "/gosx/hls.min.js": {
        text: `window.__hlsLoads = [];
window.Hls = function FakeHls() {
  this.attachMedia = function(video) { this.video = video; };
  this.loadSource = function(src) { window.__hlsLoads.push(src); };
  this.on = function() {};
  this.destroy = function() {};
};
window.Hls.isSupported = function() { return true; };
window.Hls.Events = {};`,
      },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-video-hls",
          component: "SyncedVideo",
          kind: "video",
          mountId: "video-hls-runtime-root",
          capabilities: ["video", "fetch", "audio"],
          props: {
            src: "/media/promo.m3u8",
          },
        },
      ],
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  await flushAsyncWork();
  await flushAsyncWork();

  assert.equal(env.fetchCalls.some((entry) => entry.url === "/runtime.wasm"), false);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-engines.js"), true);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/hls.min.js"), true);
  assert.deepEqual(Array.from(env.context.__hlsLoads || []), ["/media/promo.m3u8"]);
  assert.equal(env.context.__gosx.engines.size, 1);
  const mounted = env.context.__gosx.engines.get("gosx-engine-video-hls");
  assert.ok(mounted);
  assert.equal(
    mounted.handle.video.children.some((child: FakeElement) => child.tagName === "SOURCE" && String(child.getAttribute("src") || "").endsWith(".m3u8")),
    false,
  );
  assert.equal(
    env.consoleLogs.error.some((entry) => entry.includes("failed to mount engine gosx-engine-video-hls")),
    false,
  );
});

for (const fallbackKind of ["text", "svg", "empty", "hidden", "metadata"]) {
test(`bootstrap missing capability preserves ${fallbackKind} fallback semantics`, async () => {
  const mount = new FakeElement("div", null);
  mount.id = "strict-engine-root";
  const authored = new FakeElement(fallbackKind === "svg" ? "svg" : fallbackKind === "metadata" ? "script" : "p", null);
  if (fallbackKind !== "empty" && fallbackKind !== "svg") authored.textContent = "Playable server fallback";
  if (fallbackKind === "hidden") authored.setAttribute("hidden", "");
  mount.appendChild(authored);
  const usefulFallback = fallbackKind === "text" || fallbackKind === "svg";
  let factoryCalls = 0;

  const env = createContext({
    elements: [mount],
    engineFactories: {
      StrictRenderer() {
        factoryCalls += 1;
        return { dispose() {} };
      },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-strict",
          component: "StrictRenderer",
          kind: "surface",
          mountId: "strict-engine-root",
          props: {},
          capabilities: ["canvas", "webgl"],
          requiredCapabilities: ["webgl"],
        },
      ],
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(factoryCalls, 0);
  assert.equal(env.context.__gosx.engines.size, 0);
  assert.equal(mount.getAttribute("data-gosx-engine-capability-state"), "unsupported");
  assert.equal(mount.getAttribute("data-gosx-engine-required-capabilities"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-engine-missing-capabilities"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-runtime-issue"), "capability");
  assert.equal(mount.getAttribute("data-gosx-fallback-active"), usefulFallback ? "authored" : "unsupported");
  assert.equal(mount.children.length, 2);
  assert.equal(mount.children[0], authored);
  assert.equal(mount.children[1].getAttribute("data-gosx-engine-unsupported"), "true");
  assert.equal(mount.children[1].hasAttribute("hidden"), usefulFallback);
  assert.equal(mount.children[1].textContent.includes("current browser"), !usefulFallback);
  assert.equal(mount.children[1].getAttribute("role"), usefulFallback ? null : "alert");
  assert.equal(env.consoleLogs.error.length, usefulFallback ? 0 : 1);
  if (usefulFallback) assert.ok(env.consoleLogs.warn.some(message => message.includes("missing required engine capabilities")));

  const issues = env.context.__gosx.listIssues();
  const issue = issues.find((issue: { scope: string; type: string; source: string }) => issue.scope === "engine" && issue.type === "capability" && issue.source === "gosx-engine-strict");
  assert.ok(issue);
  assert.equal(issue.severity, usefulFallback ? "warning" : "error");
});
}


test("bootstrap exposes required capability status to mounted engines", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "strict-ready-root";
  const captured: Partial<Pick<EngineFactoryContext, "requiredCapabilities" | "capabilityStatus">> = {};

  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    engineFactories: {
      StrictReady(ctx) {
        captured.requiredCapabilities = ctx.requiredCapabilities.slice();
        captured.capabilityStatus = ctx.capabilityStatus;
        return { dispose() {} };
      },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-strict-ready",
          component: "StrictReady",
          kind: "surface",
          mountId: "strict-ready-root",
          props: {},
          capabilities: ["canvas", "webgl"],
          requiredCapabilities: ["webgl"],
        },
      ],
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx.engines.size, 1);
  assert.equal(mount.getAttribute("data-gosx-engine-capability-state"), "ready");
  assert.equal(mount.getAttribute("data-gosx-engine-supported-capabilities"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-engine-missing-capabilities"), null);
  assert.deepEqual(Array.from(captured.requiredCapabilities!), ["webgl"]);
  assert.deepEqual(Array.from(captured.capabilityStatus!.required), ["webgl"]);
  assert.deepEqual(Array.from(captured.capabilityStatus!.missing), []);
  assert.deepEqual(Array.from(env.context.__gosx.engines.get("gosx-engine-strict-ready").requiredCapabilities), ["webgl"]);
});

test("bootstrap gates engines on negotiated WebGPU feature capabilities", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "webgpu-feature-root";
  const captured: { status?: CapabilityStatus } = {};
  const env = createContext({
    elements: [mount],
    enableWebGPU: true,
    webgpuAdapter: {
      features: new Set(["timestamp-query", "shader-f16"]),
      limits: {
        maxTextureDimension2D: 8192,
      },
      requestDevice: async (descriptor: GPUDeviceDescriptor = {}) => ({
        lost: new Promise(() => {}),
        features: new Set(descriptor.requiredFeatures || []),
        limits: {
          maxTextureDimension2D: 4096,
        },
      }),
    },
    engineFactories: {
      WebGPUFeatureEngine(ctx) {
        captured.status = ctx.capabilityStatus;
        return { dispose() {} };
      },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-webgpu-feature",
          component: "WebGPUFeatureEngine",
          kind: "surface",
          mountId: "webgpu-feature-root",
          requiredCapabilities: ["webgpu", "webgpu:timestamp-query", "webgpu:limit:maxTextureDimension2D>=4096", "webgpu:adapter-limit:maxTextureDimension2D>=8192"],
        },
      ],
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx.engines.size, 1);
  assert.equal(mount.getAttribute("data-gosx-engine-capability-state"), "ready");
  assert.equal(mount.getAttribute("data-gosx-engine-supported-capabilities"), "webgpu webgpu:timestamp-query webgpu:limit:maxtexturedimension2d>=4096 webgpu:adapter-limit:maxtexturedimension2d>=8192");
  assert.deepEqual(Array.from(captured.status!.required), ["webgpu", "webgpu:timestamp-query", "webgpu:limit:maxtexturedimension2d>=4096", "webgpu:adapter-limit:maxtexturedimension2d>=8192"]);
  assert.deepEqual(Array.from(captured.status!.missing), []);
});

test("selective runtime connects hubs without loading the shared wasm runtime", async () => {
  const sockets: { url: string }[] = [];
  const fetchRoutes = {
    "/gosx/assets/runtime/bootstrap-feature-hubs.hashed.js": { text: bootstrapFeatureHubsSource },
  };
  const env = createContext({
    createWebSocket(url) {
      const socket = {
        url,
        closeCalled: false,
        close() {
          this.closeCalled = true;
        },
      };
      sockets.push(socket);
      return socket;
    },
    fetchRoutes,
    manifest: {
      hubs: [
        {
          id: "gosx-hub-runtime",
          name: "presence",
          path: "/gosx/hub/presence",
          bindings: [{ event: "snapshot", signal: "$presence" }],
        },
      ],
    },
  });
  const preload = env.document.createElement("link");
  preload.setAttribute("rel", "preload");
  preload.setAttribute("as", "script");
  preload.setAttribute("href", "/gosx/assets/runtime/bootstrap-feature-hubs.hashed.js");
  env.document.head.appendChild(preload);

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();

  assert.equal(env.fetchCalls.some((entry) => entry.url === "/runtime.wasm"), false);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/assets/runtime/bootstrap-feature-hubs.hashed.js"), true);
  assert.equal(env.fetchCalls.some((entry) => entry.url === "/gosx/bootstrap-feature-hubs.js"), false);
  assert.equal(sockets.length, 1);
  assert.equal(String(sockets[0].url).includes("/gosx/hub/presence"), true);
});

test("engine factory context does not receive window or document", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scope-test-root";

  const capturedCtx: { hasWindow?: boolean; hasDocument?: boolean; windowValue?: undefined; documentValue?: undefined } = {};

  const env = createContext({
    elements: [mount],
    engineFactories: {
      ScopeTest(ctx) {
        capturedCtx.hasWindow = "window" in ctx;
        capturedCtx.hasDocument = "document" in ctx;
        capturedCtx.windowValue = ctx.window;
        capturedCtx.documentValue = ctx.document;
        return { dispose() {} };
      },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-scope",
          component: "ScopeTest",
          kind: "surface",
          mountId: "scope-test-root",
          capabilities: ["canvas"],
        },
      ],
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx.engines.size, 1);
  assert.equal(capturedCtx.hasWindow, false, "ctx must not expose window");
  assert.equal(capturedCtx.hasDocument, false, "ctx must not expose document");
  assert.equal(capturedCtx.windowValue, undefined, "ctx.window must be undefined");
  assert.equal(capturedCtx.documentValue, undefined, "ctx.document must be undefined");
});

test("engine factory context does not receive activateInputProviders", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "input-scope-root";

  const capturedCtx: { hasActivateInputProviders?: boolean; hasReleaseInputProviders?: boolean } = {};

  const env = createContext({
    elements: [mount],
    engineFactories: {
      InputScopeTest(ctx) {
        capturedCtx.hasActivateInputProviders = "activateInputProviders" in ctx;
        capturedCtx.hasReleaseInputProviders = "releaseInputProviders" in ctx;
        return { dispose() {} };
      },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-input-scope",
          component: "InputScopeTest",
          kind: "surface",
          mountId: "input-scope-root",
          capabilities: [],
        },
      ],
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx.engines.size, 1);
  assert.equal(capturedCtx.hasActivateInputProviders, false, "ctx must not expose activateInputProviders");
  assert.equal(capturedCtx.hasReleaseInputProviders, false, "ctx must not expose releaseInputProviders");
});

test("engine factory context does not receive activateInputProviders even with input capabilities", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "input-cap-root";

  const capturedCtx: { hasActivateInputProviders?: boolean; capabilities?: string[] } = {};

  const env = createContext({
    elements: [mount],
    engineFactories: {
      InputCapTest(ctx) {
        capturedCtx.hasActivateInputProviders = "activateInputProviders" in ctx;
        capturedCtx.capabilities = ctx.capabilities.slice();
        return { dispose() {} };
      },
    },
    manifest: {
      engines: [
        {
          id: "gosx-engine-input-cap",
          component: "InputCapTest",
          kind: "surface",
          mountId: "input-cap-root",
          capabilities: ["keyboard", "pointer", "gamepad"],
        },
      ],
    },
  });
  const raf = installManualRAF(env.context);

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx.engines.size, 1);
  raf.flush(16); // Deliver the provider's initial neutral signals once.
  assert.equal(raf.count(), 0, "gamepad capability alone must not keep disconnected polling alive");
  assert.deepEqual(capturedCtx.capabilities, ["keyboard", "pointer", "gamepad"]);
  assert.equal(capturedCtx.hasActivateInputProviders, false, "ctx must not expose activateInputProviders even with input capabilities");
  await env.context.__gosx_dispose_page();
  assert.equal(raf.count(), 0, "page disposal should release the gamepad input provider RAF");
});

// chooseSceneBackend — backendCaps verdict tests
// The helper is exposed on window.__gosx_choose_scene_backend after running the
// main bootstrap script (which includes 20-scene-mount.js).

test("chooseSceneBackend selects webgl when backendCaps.capable==[webgl] despite preferWebGPU", () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");

  const choose = env.context.__gosx_choose_scene_backend;
  assert.ok(typeof choose === "function", "__gosx_choose_scene_backend must be exposed");

  const backendCaps = {
    capable: ["webgl"],
    degraded: {},
    reasons: [{ feature: "skinning", excludes: "webgpu" }],
  };
  const prefs = { preferWebGPU: true, requireWebGL: false, forceWebGL: false, preferCanvas: false };
  const availability = { webgpu: true, webgl: true };

  const result = choose(backendCaps, prefs, availability);

  assert.ok(result !== null, "result should not be null");
  assert.equal(result.backend, "webgl", "backend should be webgl (webgpu excluded by backendCaps)");
  assert.ok(result.fallbackReason.length > 0, "fallbackReason should be non-empty when downgraded from webgpu");
  assert.equal(result.fallbackReason, "skinning", "fallbackReason should be derived from the exclusion reason");
});

test("chooseSceneBackend selects webgpu and records degraded features when ibl is listed", () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");

  const choose = env.context.__gosx_choose_scene_backend;
  assert.ok(typeof choose === "function", "__gosx_choose_scene_backend must be exposed");

  const backendCaps = {
    capable: ["webgpu", "webgl"],
    degraded: { webgpu: ["ibl"] },
    reasons: [{ feature: "ibl", degrades: "webgpu" }],
  };
  const prefs = { preferWebGPU: true, requireWebGL: false, forceWebGL: false, preferCanvas: false };
  const availability = { webgpu: true, webgl: true };

  const result = choose(backendCaps, prefs, availability);

  assert.ok(result !== null, "result should not be null");
  assert.equal(result.backend, "webgpu", "backend should be webgpu (it is in capable[])");
  assert.equal(result.fallbackReason, "", "no fallbackReason when webgpu is selected");
  assert.deepEqual(result.degraded, ["ibl"], "ibl should be listed in degraded features");
});

test("chooseSceneBackend falls back to webgl when webgpu is capable but unavailable at runtime", () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");

  const choose = env.context.__gosx_choose_scene_backend;
  assert.ok(typeof choose === "function", "__gosx_choose_scene_backend must be exposed");

  const backendCaps = {
    capable: ["webgpu", "webgl"],
    degraded: { webgl: ["ibl", "compute-particles"] },
    reasons: [],
  };
  const prefs = { preferWebGPU: true, requireWebGL: false, forceWebGL: false, preferCanvas: false };
  const availability = { webgpu: false, webgl: true };

  const result = choose(backendCaps, prefs, availability);

  assert.ok(result !== null, "result should not be null");
  assert.equal(result.backend, "webgl", "backend should be webgl when webgpu is unavailable at runtime");
  assert.equal(result.fallbackReason, "webgpu-unavailable", "fallbackReason should be webgpu-unavailable");
  assert.deepEqual(result.degraded, ["ibl", "compute-particles"], "WebGL2 must publish the declared feature loss");
});

test("chooseSceneBackend does not invent webgl for webgpu-only backendCaps", () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");

  const choose = env.context.__gosx_choose_scene_backend;
  assert.ok(typeof choose === "function", "__gosx_choose_scene_backend must be exposed");

  const backendCaps = {
    capable: ["webgpu"],
    degraded: {},
    reasons: [{ feature: "water-simulation", excludes: "webgl" }],
  };
  const prefs = { preferWebGPU: true, requireWebGL: false, forceWebGL: false, preferCanvas: false };
  const availability = { webgpu: false, webgl: true };

  const result = choose(backendCaps, prefs, availability);

  assert.ok(result !== null, "result should not be null");
  assert.equal(result.backend, null, "backend must stay unavailable when only webgpu is capable");
  assert.equal(result.fallbackReason, "no-capable-backend", "fallbackReason should report that no capable backend is available");
});

test("Scene3D renderer recovery respects backendCaps fallbacks", () => {
  const source = readSceneMountSrc();
  assert.match(source, /function restoreSceneWebGLRenderer\(reason\s*\) \{[\s\S]*sceneBackendCapsAllowsKind\(sceneBackendCapsOf\(props\), "webgl"\)/);
  assert.match(source, /const allowWebGLFallback = sceneBackendCapsAllowsKind\(backendCaps, "webgl"\)/);
  assert.match(source, /const allowCanvasFallback = sceneBackendCapsAllowsKind\(backendCaps, "canvas2d"\)/);
  assert.match(source, /if \(!allowWebGLFallback && !allowCanvasFallback\) \{[\s\S]*renderer-fallback-disallowed/);
  assert.match(source, /if \(!allowCanvasFallback\) \{[\s\S]*renderer-canvas-fallback-disallowed/);
});

test("Scene3D fallbackSceneRenderer honors window.__gosx_scene3d_require_gpu without touching the WebGL fallback", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "mount-fallback.ts"), "utf8");
  // The gate is read once, right where allowCanvasFallback is computed, and
  // only that Canvas2D swap is disallowed -- the WebGL fallback attempt keeps
  // its own, unmodified allowWebGLFallback condition.
  assert.match(source, /const requireGPUOnly = typeof window !== "undefined" && window\.__gosx_scene3d_require_gpu === true;/);
  assert.match(source, /const allowCanvasFallback = sceneBackendCapsAllowsKind\(backendCaps, "canvas2d"\) && !requireGPUOnly;/);
  assert.match(source, /if \(!preferCanvasFallback && allowWebGLFallback\) \{/);
});

test("Scene3D WebGPU water debug gates isolate update and draw stages", () => {
  const source = readSceneRendererBackendSrc("webgpu");
  assert.match(source, /new URLSearchParams\(window\.location\.search\)\.get\("gosx-water-debug"\)/);
  assert.match(source, /function sceneWebGPUWaterDebugSkipsUpdate\(mode\s*\) \{[\s\S]*no-water[\s\S]*no-update/);
  assert.match(source, /function sceneWebGPUWaterDebugSkipsDraw\(mode\s*\) \{[\s\S]*compute-only[\s\S]*no-draw/);
  assert.match(source, /sceneWebGPUWaterDebugSkipsUpdate\(waterDebugMode\)[\s\S]*updateWaterSystems\(\[\]/);
  assert.match(source, /hasWaterData && !sceneWebGPUWaterDebugSkipsDraw\(waterDebugMode\)/);
});

test("chooseSceneBackend returns null (backward-compat) when backendCaps is absent", () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");

  const choose = env.context.__gosx_choose_scene_backend;
  assert.ok(typeof choose === "function", "__gosx_choose_scene_backend must be exposed");

  const result = choose(null, { preferWebGPU: true }, { webgpu: true, webgl: true });
  assert.equal(result, null, "null backendCaps must return null so caller uses legacy path");
});

test("chooseSceneBackend honours forceWebGL override even when webgpu is in capable[]", () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");

  const choose = env.context.__gosx_choose_scene_backend;

  const backendCaps = { capable: ["webgpu", "webgl"], degraded: {}, reasons: [] };
  const prefs = { forceWebGL: true, requireWebGL: false, preferWebGPU: false, preferCanvas: false };
  const availability = { webgpu: true, webgl: true };

  const result = choose(backendCaps, prefs, availability);

  assert.ok(result !== null);
  assert.equal(result.backend, "webgl", "forceWebGL must override capable verdict");
  assert.equal(result.fallbackReason, "");
});

// read-path regression: sceneBackendCapsOf must extract backendCaps from props.scene
// This test proves that passing a props-shaped object (with backendCaps nested under
// props.scene) correctly routes to webgl via the skinning exclusion reason.
test("sceneBackendCapsOf extracts backendCaps from props.scene and honesty gate takes effect", () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");

  const choose = env.context.__gosx_choose_scene_backend;
  assert.ok(typeof choose === "function", "__gosx_choose_scene_backend must be exposed");

  const capsOf = env.context.__gosx_scene_backend_caps_of;
  assert.ok(typeof capsOf === "function", "__gosx_scene_backend_caps_of must be exposed");

  // props-shaped object: backendCaps nested under props.scene (as Go serializes it)
  const props = {
    preferWebGPU: true,
    scene: {
      backendCaps: {
        capable: ["webgl"],
        reasons: [{ feature: "skinning", excludes: "webgpu" }],
      },
    },
  };

  const extracted = capsOf(props);
  assert.ok(extracted !== null, "sceneBackendCapsOf must extract backendCaps from props.scene");
  assert.deepEqual(extracted.capable, ["webgl"], "extracted.capable should be [webgl]");

  const prefs = { preferWebGPU: true, requireWebGL: false, forceWebGL: false, preferCanvas: false };
  const availability = { webgpu: true, webgl: true };
  const result = choose(extracted, prefs, availability);

  assert.ok(result !== null, "chooseSceneBackend result must not be null");
  assert.equal(result.backend, "webgl", "backend must be webgl — skinning excludes webgpu");
  assert.equal(result.fallbackReason, "skinning", "fallbackReason must be skinning from reasons[]");
});

test("video sync JS fallback engine matches the Go golden parity vector", () => {
  const factory = loadVideoSyncJSEngineFactory();
  const golden = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "videosync", "testdata", "parity_basic.json"),
      "utf8",
    ),
  );

  const engine = factory({});
  const got = [];
  for (const event of golden.events) {
    if (event.t === "ingest") {
      engine.ingest(
        event.serverTimeMs,
        event.position,
        event.playing,
        event.recvPerfMs == null ? 0 : event.recvPerfMs,
      );
    } else if (event.t === "rtt") {
      engine.rtt(event.rttMs);
    } else if (event.t === "tick") {
      // The golden ticks are all playing (paused=false); the engine derives
      // isPlaying internally from the last ingested heartbeat for projection.
      got.push(engine.tick(event.currentTime, event.perfNowMs, event.bufferedAhead, false));
    } else if (event.t === "playbackStart") {
      engine.onPlaybackStart(event.perfNowMs);
    }
  }

  const expected = golden.expected;
  assert.equal(
    got.length,
    expected.length,
    `expected ${expected.length} tick decisions, got ${got.length}`,
  );

  const EPS = 1e-3;
  for (let i = 0; i < expected.length; i += 1) {
    const e = expected[i];
    const g = got[i];
    const where = `tick ${i} (go reason="${e.reason}", js reason="${g.reason}")`;
    // Exact fields.
    assert.equal(g.kind, e.kind, `${where}: kind`);
    assert.equal(g.preloadPhase, e.preloadPhase, `${where}: preloadPhase`);
    assert.equal(Boolean(g.ready), Boolean(e.ready), `${where}: ready`);
    assert.equal(Boolean(g.stalled), Boolean(e.stalled), `${where}: stalled`);
    assert.equal(Boolean(g.resetRate), Boolean(e.resetRate), `${where}: resetRate`);
    // Near fields (1e-3).
    assert.ok(
      Math.abs(g.rate - e.rate) <= EPS,
      `${where}: rate expected ${e.rate} got ${g.rate}`,
    );
    assert.ok(
      Math.abs(g.seekTo - e.seekTo) <= EPS,
      `${where}: seekTo expected ${e.seekTo} got ${g.seekTo}`,
    );
    assert.ok(
      Math.abs(g.actualRate - e.actualRate) <= EPS,
      `${where}: actualRate expected ${e.actualRate} got ${g.actualRate}`,
    );
  }
});
