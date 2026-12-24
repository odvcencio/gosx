// Contract C5: one render per entry of frameMeta.views, into that view's target.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { boot, frame, harness } from "./scene3d-webgpu-probe-harness.mts";

function views(h: any) {
  const Float32 = vm.runInContext("Float32Array", h.env.context);
  return [-0.1, 0.1].map((x, i) => ({
    viewMatrix: new Float32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, -6, 1]),
    projectionMatrix: new Float32([1.5, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, -1, -1, 0, 0, -0.1, 0]),
    viewport: { x: i * 32, y: 0, width: 32, height: 48 },
    target: { colorView: { eye: i }, format: "rgba8unorm" },
  }));
}

test("each view renders once with its matrices and lands in its own target", async () => {
  const boxes: number[][] = [];
  const h = await boot({ configureDevice(device: any) {
    const create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (desc: any) => {
      const encoder = create(desc), begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (pass: any) => Object.assign(begin(pass), { setViewport: (...box: number[]) => boxes.push(box.slice(0, 4)) });
      return encoder;
    };
  } });
  try {
    const bundle = harness.bundleMeshScene(h.env.context.__gosx_scene3d_api,
      [{ id: "box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", wireframe: false }]);
    bundle.postEffects = [{ kind: "taa" }, { kind: "toneMapping" }];
    const meta = { views: views(h), deltaSeconds: 0.016 };
    // The first frames compile pipelines.
    for (let i = 0; i < 4; i++) await frame(h, bundle, meta);
    const passes = h.fake.state.renderPasses, writes = h.fake.state.writeBufferCalls;
    const from = passes.length, written = writes.length;
    assert.equal(await frame(h, bundle, meta), "submitted");
    const copies = passes.slice(from).filter((pass: any) => pass.descriptor.label === "gosx-view-copy");
    assert.deepEqual(copies.map((pass: any) => pass.descriptor.colorAttachments[0].view.eye), [0, 1]);
    assert.deepEqual(boxes.slice(-2), [[0, 0, 32, 48], [32, 0, 32, 48]]);
    assert.ok(copies.every((pass: any) => pass.descriptor.colorAttachments[0].loadOp === "load"));
    const eyes = writes.slice(written).filter((w: any) => w.buffer.desc?.label === "gosx-frame-uniforms" || (w.data?.length === 40 && w.data[36] === 32));
    assert.deepEqual(eyes.map((w: any) => Math.round(w.data[12] * 10) / 10), [-0.1, 0.1]);
    assert.deepEqual(eyes.map((w: any) => Math.round(w.data[32] * 10) / 10), [0.1, -0.1], "eye position");
    assert.deepEqual(eyes.map((w: any) => w.data[37]), [48, 48], "the view's own size");
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-views-dropped"), "taa");

    const plain = passes.length;
    assert.equal(await frame(h, bundle), "submitted");
    assert.ok(!passes.slice(plain).some((pass: any) => pass.descriptor.label === "gosx-view-copy"));
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-views-dropped"), null);
  } finally { h.renderer.dispose(); }
});

test("a view skips temporal upscaling, so one eye's history never reaches the other", async () => {
  const h = await boot({ configureDevice(device: any) {
    const create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (desc: any) => {
      const encoder = create(desc), begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (pass: any) => Object.assign(begin(pass), { setViewport() {} });
      return encoder;
    };
  } });
  try {
    let resolves = 0;
    h.env.context.__gosx_scene3d_taau_wgpu_api = { createTAAUController: () => ({ beginFrame() { resolves++; return null; }, stats: () => ({ taaActive: 0, taauActive: 0 }), dispose() {} }) };
    const bundle = harness.bundleMeshScene(h.env.context.__gosx_scene3d_api,
      [{ id: "box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", wireframe: false }]);
    bundle.environment = { taau: { enabled: true } };
    bundle.postEffects = [{ kind: "toneMapping" }];
    for (let i = 0; i < 4; i++) await frame(h, bundle, { views: views(h) });
    assert.equal(resolves, 0);
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-views-dropped"), "taau");
    for (let i = 0; i < 2; i++) await frame(h, bundle);
    assert.ok(resolves > 0, "a page frame still upscales");
  } finally { h.renderer.dispose(); }
});

test("screen-width ribbons get the page's apparent width in each view", async () => {
  const h = await boot({ configureDevice(device: any) {
    const create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (desc: any) => {
      const encoder = create(desc), begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (pass: any) => Object.assign(begin(pass), { setViewport() {} });
      return encoder;
    };
  } });
  try {
    const heights: number[] = [];
    h.env.context.__gosx_scene3d_ribbon_api = { webgpu(_: unknown, frame: any) { heights.push(frame.height); }, dispose() {} };
    h.canvas.clientHeight = 300;
    const bundle = harness.bundleMeshScene(h.env.context.__gosx_scene3d_api,
      [{ id: "box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", wireframe: false }]);
    bundle.ribbons = [{}];
    bundle.camera = { ...bundle.camera, fov: 60 };
    const eyes: any[] = views(h);
    eyes[1].pageFov = 90;
    for (let i = 0; i < 4; i++) await frame(h, bundle, { views: eyes });
    heights.length = 0;
    await frame(h, bundle, { views: eyes });
    assert.deepEqual(heights.map(Math.round), [Math.round(300 / (Math.tan(Math.PI / 6) * 1.5)), Math.round(300 / (Math.tan(Math.PI / 4) * 1.5))]);
    heights.length = 0;
    await frame(h, bundle);
    assert.deepEqual(heights, [300], "a page frame uses the displayed height");
  } finally { h.renderer.dispose(); }
});
