import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const { createBoardWebGPUHarness, bundleBoxes, bundleMeshScene, freshFeatureBundleSource, renderPreparedFrame } = require("./runtime-test-harness.ts");

const viewport = { width: 64, height: 64 };
const tick = () => new Promise((resolve) => setImmediate(resolve));

// A renderer whose post chunk has not arrived, with the loader under control.
async function setup() {
  const h = await createBoardWebGPUHarness({ fresh: true, rendererLeaves: [] });
  const c = h.env.context;
  const bundle = bundleMeshScene(c.__gosx_scene3d_api, bundleBoxes(1, 1));
  const loader = { keys: [] as string[], resolve: null as any, reject: null as any, wakes: 0, submits: 0 };
  h.mount.addEventListener("gosx:scene3d:program-ready", () => loader.wakes++);
  c.__gosx_scene3d_api.ensureLazyChunkLoaded = (key: string) => {
    loader.keys.push(key);
    return new Promise((resolve, reject) => { loader.resolve = resolve; loader.reject = reject; });
  };
  const queue = h.fake.device.queue, submit = queue.submit.bind(queue);
  queue.submit = (buffers: any) => { loader.submits++; return submit(buffers); };
  return { h, c, bundle, loader, frame: () => h.renderer.render(bundle, viewport, {}) };
}

test("a scene without post processing never requests the post chunk", async () => {
  const { h, bundle, loader } = await setup();
  assert.equal(await renderPreparedFrame(h.renderer, bundle, viewport, {}), "submitted");
  assert.deepEqual(loader.keys, []);
  h.renderer.dispose();
});

test("post processing switched on later submits nothing until the chunk arrives", async () => {
  const { h, c, bundle, loader, frame } = await setup();
  assert.equal(await renderPreparedFrame(h.renderer, bundle, viewport, {}), "submitted");
  bundle.postEffects = [{ kind: "toneMapping" }];
  const before = loader.submits;
  for (let i = 0; i < 5; ++i) assert.equal(frame(), "pending");
  assert.equal(loader.submits, before);
  assert.deepEqual(loader.keys, ["webgpu-post"]);
  vm.runInContext(freshFeatureBundleSource("scene3d-webgpu-post"), c);
  loader.resolve({});
  await tick();
  assert.equal(loader.wakes, 1);
  assert.equal(await renderPreparedFrame(h.renderer, bundle, viewport, {}), "submitted");
  assert.ok(loader.submits > before);
  h.renderer.dispose();
});

test("a failed post chunk download is reported", async () => {
  const { h, bundle, loader, frame } = await setup();
  bundle.postEffects = [{ kind: "bloom" }];
  assert.equal(frame(), "pending");
  loader.reject(new Error("offline"));
  await tick();
  assert.equal(h.renderer.getFailureReason(), "webgpu-post-chunk-failed");
  assert.equal(frame(), "failed");
  assert.equal(loader.submits, 0);
  h.renderer.dispose();
});
