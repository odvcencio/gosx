"use strict";
// Scene3D startup order: the WebGPU chunk downloads while the adapter probe
// runs, a failed probe reaches WebGL without that download, and the first
// frame waits for two animation frames only.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  bootstrapSource,
  FakeElement,
  createContext,
  runScript,
  flushAsyncWork,
  installManualRAF,
} = require("./runtime-test-harness.ts");

async function mountScene(options: { requestAdapter: () => Promise<unknown> }) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-startup-order-root";
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: {
      engines: [{
        id: "gosx-engine-startup-order",
        component: "GoSXScene3D",
        kind: "surface",
        mountId: mount.id,
        jsExport: "GoSXScene3D",
        props: {
          width: 320,
          height: 200,
          autoRotate: false,
          preferWebGPU: true,
          scene: { objects: [{ id: "still", kind: "box", width: 1, height: 1, depth: 1, color: "#ffffff" }] },
        },
        capabilities: ["canvas", "animation"],
      }],
    },
  });
  env.context.navigator.gpu = { requestAdapter: options.requestAdapter };
  const marks: string[] = [];
  const realPerformance = env.context.performance || {};
  env.context.performance = { now: () => (realPerformance.now ? realPerformance.now() : Date.now()), mark: (name: string) => marks.push(name), measure() {} };
  const raf = installManualRAF(env.context);
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  await flushAsyncWork();
  return { env, mount, raf, marks };
}

const webgpuPreloads = (env: any): any[] => Array.from(env.context.document.head.children)
  .filter((node: any) => String(node.getAttribute("href") || "").includes("feature-scene3d-webgpu.js"));

test("the WebGPU chunk is requested before the adapter probe settles", async () => {
  let settle: ((adapter: unknown) => void) | undefined;
  const { env, mount, marks } = await mountScene({
    requestAdapter: () => new Promise<unknown>((resolve) => { settle = resolve; }),
  });
  assert.equal(typeof settle, "function", "the probe is running");
  const links = webgpuPreloads(env);
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute("rel"), "preload");
  assert.equal(links[0].getAttribute("as"), "script");
  assert.equal(mount.__gosxScene3DHandle, undefined, "the mount still waits for the probe");
  assert.ok(marks.indexOf("scene3d-renderer-chunk-requested") >= 0);
  assert.ok(marks.indexOf("scene3d-probe-done") < 0);
});

test("a failed probe reaches WebGL without running or waiting for the WebGPU chunk", async () => {
  let settle: ((adapter: unknown) => void) | undefined;
  const { env, mount, raf, marks } = await mountScene({
    requestAdapter: () => new Promise<unknown>((resolve) => { settle = resolve; }),
  });
  settle!(null);
  await flushAsyncWork();
  await flushAsyncWork();
  for (let i = 0; i < 4; i++) { raf.flush(16 * (i + 1)); await flushAsyncWork(); }
  assert.ok(mount.__gosxScene3DHandle, "mounted although the preload never completed");
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  const scripts = Array.from(env.context.document.head.children)
    .filter((node: any) => node.tagName === "SCRIPT" && String(node.getAttribute("src") || "").includes("scene3d-webgpu"));
  assert.deepEqual(scripts, []);
  const order = ["scene3d-probe-start", "scene3d-mount-start", "scene3d-probe-done", "scene3d-mount-ready"];
  assert.deepEqual(marks.filter((name: string) => order.includes(name)), order);
});

test("the first frame waits for two animation frames", async () => {
  const { mount, raf } = await mountScene({ requestAdapter: async () => null });
  await flushAsyncWork();
  assert.ok(mount.__gosxScene3DHandle);
  let frames = 0;
  while (mount.getAttribute("data-gosx-scene3d-ready") !== "true" && frames < 6) {
    frames++;
    raf.flush(16 * frames);
    await flushAsyncWork();
  }
  assert.equal(frames, 2);
});
