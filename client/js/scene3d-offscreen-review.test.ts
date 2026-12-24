"use strict";
// Props.OffscreenWorker keeps what the page renderer does: recovery from a lost
// device, shader warm-up, requested frames, depth effects, streamed textures and
// disposal (client/runtime/scene3d/mount-offscreen.ts).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { buildMinimalGLBBytes } = require("./runtime-test-harness.ts");
const { mountWorkerScene, wait } = require("./scene3d-offscreen-rig.ts");
type FakeGPUDevice = import("./runtime-test-harness.ts").FakeGPUDevice;
type FakeGPUDeviceLoss = import("./runtime-test-harness.ts").FakeGPUDeviceLoss;
type SceneFrameDriver = import("./runtime-test-harness.ts").SceneFrameDriver;

const box = { objects: [{ id: "a", kind: "box", width: 1, height: 1, depth: 1, color: "#ffffff" }] };

test("a lost WebGPU device moves a still worker scene back to the page", async (t) => {
  let lose!: (loss: FakeGPUDeviceLoss) => void;
  const lost = new Promise<FakeGPUDeviceLoss>((resolve) => { lose = resolve; });
  const scene = await mountWorkerScene({ backend: "webgpu", gpu: { lost }, props: { scene: box } });
  t.after(scene.stop);
  assert.equal(scene.attr("offscreen"), "worker", scene.log.pageWarnings.join("\n"));
  lose({ reason: "unknown", message: "GPU process crashed" });
  await wait(200);
  await scene.step(5, 20);
  assert.equal(scene.attr("offscreen"), null);
  assert.match(scene.attr("offscreen-fallback")!, /webgpu-device-lost/);
  assert.equal(scene.log.workers[0].terminated, true);
});

for (const backend of ["webgl", "webgpu"]) {
  test("shader warm-up finishes in worker mode on " + backend, async (t) => {
    const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff"];
    const shaderWarmup = { materials: colors.map((color, i) => ({ material: { kind: "standard", color, roughness: 0.2 + i * 0.1 } })) };
    const scene = await mountWorkerScene({ backend, props: { shaderWarmup, scene: box } }); // a still scene
    t.after(scene.stop);
    await scene.step(60, 10);
    assert.equal(scene.attr("offscreen"), "worker", scene.log.pageWarnings.join("\n"));
    assert.equal(scene.attr("shaders"), "ready");
    assert.ok(Number(scene.attr("shaders-total")) > 0, "the worker reports its program count");
    const sent = JSON.stringify(scene.log.to.filter((m) => m.type === "frame").map((m) => m.payload));
    for (const color of colors) assert.ok(sent.includes(color), "every batch reaches the worker: " + color);
  });

  test("a requested frame gets its receipt from the worker on " + backend, async (t) => {
    const receipts: string[] = [];
    const scene = await mountWorkerScene({
      backend, props: { scene: { models: [{ id: "runner", src: "/models/runner.glb", static: true }] } },
      fetchRoutes: { "/models/runner.glb": { bytes: buildMinimalGLBBytes() } },
    });
    t.after(scene.stop);
    scene.mount.addEventListener("gosx:scene3d:frame-submitted", (event: { detail: { requestID: string } }) => receipts.push(event.detail.requestID));
    scene.mount.dispatchEvent({ type: "gosx:scene3d:commands", target: scene.mount, detail: { revision: 1, commands: [], frameRequest: { id: "first", modelIDs: ["runner"] } } });
    await wait(100);
    await scene.step(25, 20);
    assert.deepEqual(receipts, ["first"]);
    assert.equal(scene.attr("offscreen"), "worker", scene.log.pageWarnings.join("\n"));
  });

  test("the worker loads the depth effects a scene declares on " + backend, async (t) => {
    const postEffects = [{ kind: "motionBlur", quality: "medium", strength: 0.5, maxBlur: 32, samples: 10, tileSize: 24 }];
    const scene = await mountWorkerScene({ backend, props: { scene: { ...box, postEffects } } });
    t.after(scene.stop);
    assert.equal(scene.attr("offscreen"), "worker", scene.log.pageWarnings.join("\n"));
    assert.ok(scene.log.imports.includes("bootstrap-feature-scene3d-depthfx.js"), scene.log.imports.join());
  });

  test("a mount dropped while its worker starts stops the worker on " + backend, async (t) => {
    const worker = { holdReady: true };
    const scene = await mountWorkerScene({ backend, props: { scene: box }, worker });
    t.after(scene.stop);
    await scene.env.context.__gosx_dispose_page();
    scene.worker.releaseReady!();
    await wait(800);
    assert.equal(scene.log.workers[0].terminated, true);
  });
}

test("the worker refines streamed textures and stays quiet afterwards", async (t) => {
  const fixture = path.join(__dirname, "testdata/selena-surface");
  const read = (name: string) => fs.readFileSync(path.join(fixture, name), "utf8");
  const shaderLayout = JSON.parse(read("rock.layout.json"));
  shaderLayout.surfaceTextures = [{ name: "albedo", uri: "/source.ktx2", colorSpace: "linear", previewURI: "/tail.ktx2", refinementURI: "/head.ktx2" }];
  const material = {
    materialKind: "custom", wireframe: false, shaderBackend: "selena", shaderLayout, customFragment: read("rock.glsl"), customFragmentWGSL: read("rock.wgsl"),
    customUniforms: { albedo: "/source.ktx2", tint: [0.9, 0.85, 0.8], roughness: 0.6 },
  };
  // Stands in for the KTX2 reader of the glTF chunk, in both realms.
  const requests: string[] = [];
  const part = (width: number, levels: number) => ({
    width, height: width, depth: 1, layers: 1, faces: 1, levels: Array.from({ length: levels }),
    layout: { webgpuFormat: "bc7-rgba-unorm" as const }, keyValues: { GoSXMipChain: "a".repeat(64) },
  });
  const reader = {
    uploadPathReady: () => true,
    async load(url: string) { requests.push(url); return url === "/head.ktx2" ? part(256, 2) : part(64, 7); },
    uploadWebGPU(device: FakeGPUDevice, image: ReturnType<typeof part>) {
      return device.createTexture({ size: [image.width, image.height, 1], mipLevelCount: image.levels.length, format: image.layout.webgpuFormat, usage: 4 });
    },
  };
  const install = (scope: object) => Object.defineProperty(scope, "__gosx_scene3d_ktx2", { configurable: true, get: () => reader, set() {} });
  const events: string[] = [];
  const scene = await mountWorkerScene({
    backend: "webgpu", props: { scene: { objects: [{ ...box.objects[0], ...material }] } }, worker: { scope: install },
    prepare(env, mount) {
      install(env.context);
      for (const name of ["first-usable-frame", "first-complete-frame"]) mount.addEventListener("gosx:scene3d:" + name, () => events.push(name));
    },
    features: ["texture-compression-bc"],
  });
  t.after(scene.stop);
  await scene.step(30, 15);
  await wait(500);
  assert.equal(scene.attr("offscreen"), "worker", scene.log.pageWarnings.join("\n"));
  assert.deepEqual(requests, ["/tail.ktx2", "/head.ktx2"]);
  assert.deepEqual(events, ["first-usable-frame", "first-complete-frame"]);
  const submits = scene.drawing.state.submitCount;
  await wait(600);
  assert.equal(scene.drawing.state.submitCount, submits, "an idle scene draws nothing more");
});

// A frame driver's camera (client/runtime/scene3d/mount-frame-driver.ts) covers
// its own frames: it culls them and never becomes the page's camera.
test("a driver's views cull its frames and its camera stays out of the page's outputs", async (t) => {
  const scene = await mountWorkerScene({
    backend: "webgl",
    props: {
      offscreenWorker: false, camera: { x: 0, y: 0, z: 6, fov: 60, near: 0.05, far: 200 },
      scene: { objects: [{ ...box.objects[0], materialKind: "standard" }, { id: "behind", kind: "sphere", radius: 1, z: 30, color: "#00ff00", materialKind: "standard" }] },
    },
  });
  t.after(scene.stop);
  const handle = scene.mount.__gosxScene3DHandle!;
  const gl = scene.mount.querySelector("canvas")!._webglContext!;
  const sphereDraws = () => gl.ops.filter((op) => /^draw(Arrays|Elements)/.test(op[0]) && ((op[0].includes("Arrays") ? op[3] : op[2]) as number) > 100).length;
  const pageCamera = handle.getCamera();
  const reported: unknown[] = [];
  scene.env.document.addEventListener("gosx:engine:scene-camera", (event: { detail: unknown }) => reported.push(event.detail));

  // An eye at (0, 0, 6) looking away from the page camera, at the sphere.
  const f = 1 / Math.tan(Math.PI / 6), near = 0.05, far = 200;
  const views = [{
    viewMatrix: new Float32Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 6, 1]),
    projectionMatrix: new Float32Array([f / 1.6, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]),
    viewport: { x: 0, y: 0, width: 320, height: 200 }, target: { id: "driver-framebuffer" },
  }];
  let next: Parameters<SceneFrameDriver["requestFrame"]>[0] | null = null, info: { views: typeof views; camera?: object } = { views };
  handle.setFrameDriver({ requestFrame(cb) { next = cb; return 1; }, cancelFrame() { next = null; } });
  const drive = async (now: number) => { const cb = next; next = null; cb?.(now, info); await wait(30); };
  await drive(1000);
  gl.ops.length = 0;
  await drive(1016);
  assert.ok(sphereDraws() > 0, "the object in view is drawn");

  info = { views, camera: { kind: "perspective", x: 0, y: 0, z: 6, rotationY: Math.PI, fov: 70, near, far } };
  await drive(1032);
  await drive(1048);
  assert.deepEqual(handle.getCamera(), pageCamera);
  assert.deepEqual(reported, []);
  handle.setFrameDriver(null);
  await scene.step(4, 15);
  assert.deepEqual(handle.getCamera(), pageCamera);
});
