// Startup: which pipelines the first frame waits for.
import test from "node:test";
import assert from "node:assert/strict";
import { boot, frame, harness } from "./scene3d-webgpu-probe-harness.mts";

// A device whose pipeline promises stay open for the labels `held` matches.
function compiler(held: RegExp) {
  const waiting: (() => void)[] = [], labels: string[] = [];
  return {
    labels,
    release() { while (waiting.length) waiting.shift()!(); },
    configureDevice(device: any) {
      for (const kind of ["Render", "Compute"]) {
        const create = device[`create${kind}Pipeline`].bind(device);
        device[`create${kind}PipelineAsync`] = (desc: any) => {
          const pipeline = create(desc);
          labels.push(desc.label);
          return held.test(desc.label) ? new Promise((resolve) => waiting.push(() => resolve(pipeline))) : Promise.resolve(pipeline);
        };
      }
    },
  };
}

function scene(h: any, post: any[] = [{ kind: "bloom", threshold: 0.8, intensity: 0.5 }, { kind: "toneMapping" }]) {
  const bundle = harness.bundleMeshScene(h.env.context.__gosx_scene3d_api,
    [{ id: "box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", wireframe: false }]);
  bundle.postEffects = post;
  return bundle;
}

const used = (h: any, label: RegExp) => h.fake.state.renderPasses.some((pass: any) => pass.pipelines.some((p: any) => label.test(p.desc.label || "")));

async function frames(h: any, bundle: any, count: number, meta: any = {}) {
  const results: string[] = [];
  for (let i = 0; i < count; i++) results.push(await frame(h, bundle, meta));
  return results;
}

test("an unresolved bloom pipeline does not hold back the first frame", async () => {
  const gpu = compiler(/bloom|blur/);
  const h = await boot({ configureDevice: gpu.configureDevice });
  let ready = 0;
  h.canvas.dispatchEvent = () => { ready++; return true; };
  try {
    const bundle = scene(h);
    assert.deepEqual(await frames(h, bundle, 2), ["pending", "submitted"]);
    assert.ok(used(h, /toneMapping/), "tone mapping drew the first frame");
    assert.ok(!used(h, /bloom|blur/), "bloom sits the frame out");
    assert.ok(h.renderer.diagnostics().pipelinePending >= 1);
    ready = 0;
    gpu.release();
    await harness.flushAsyncWork();
    assert.ok(ready >= 1, "the finished effect asks for another frame");
    assert.equal((await frames(h, bundle, 1))[0], "submitted");
    assert.ok(used(h, /bloom/), "bloom joins once compiled");
  } finally { h.renderer.dispose(); }
});

test("an unresolved exposure pipeline does not hold back the first frame", async () => {
  const gpu = compiler(/exposure/);
  const h = await boot({ configureDevice: gpu.configureDevice });
  try {
    const bundle = scene(h, [{ kind: "toneMapping" }]);
    bundle.environment = { autoExposure: { enabled: true } };
    assert.deepEqual(await frames(h, bundle, 2), ["pending", "submitted"]);
    assert.ok(gpu.labels.some((label) => /exposure/.test(label)), "exposure was requested");
  } finally { h.renderer.dispose(); }
});

test("an unresolved warm-up variant does not hold back the first frame", async () => {
  const gpu = compiler(/bloom|blur/);
  const h = await boot({ configureDevice: gpu.configureDevice });
  try {
    const bundle = scene(h, [{ kind: "toneMapping" }]);
    const warmup = { ...scene(h), materials: bundle.materials };
    const results = await frames(h, bundle, 2, { warmup });
    assert.deepEqual(results, ["pending", "submitted"]);
    assert.ok(gpu.labels.some((label) => /bloom/.test(label)), "the warm-up chain was requested");
  } finally { h.renderer.dispose(); }
});

test("the first frame still waits for tone mapping", async () => {
  const gpu = compiler(/toneMapping/);
  const h = await boot({ configureDevice: gpu.configureDevice });
  try {
    const bundle = scene(h);
    assert.deepEqual(await frames(h, bundle, 3), ["pending", "pending", "pending"]);
    gpu.release();
    await harness.flushAsyncWork();
    assert.equal((await frames(h, bundle, 1))[0], "submitted");
  } finally { h.renderer.dispose(); }
});

test("prepareFirstFrame requests every pipeline, so the first render submits", async () => {
  const gpu = compiler(/(?!)/);
  const h = await boot({ configureDevice: gpu.configureDevice });
  try {
    const bundle = scene(h);
    const before = h.fake.state.submitCount;
    h.renderer.prepareFirstFrame(bundle, { width: 64, height: 64 }, { nowMS: 0, active: true });
    await harness.flushAsyncWork();
    assert.equal(h.fake.state.submitCount, before, "preparing submits nothing");
    const requested = gpu.labels.length;
    // Count guard: the whole set this scene needs before its first frame.
    assert.deepEqual(gpu.labels.slice().sort(), ["gosx-pbr-opaque", "gosx-post-blit", "gosx-post-bloomBright", "gosx-post-bloomComposite", "gosx-post-blur", "gosx-post-canvas-toneMapping", "gosx-post-present", "gosx-post-toneMapping"]);
    assert.deepEqual(await frames(h, bundle, 3), ["submitted", "submitted", "submitted"]);
    assert.equal(gpu.labels.length, requested, "no pipeline is compiled after preparation");
  } finally { h.renderer.dispose(); }
});

test("sky, ocean, cloud and shadow pipelines are requested in the first wave", async () => {
  const gpu = compiler(/(?!)/);
  const h = await boot({ configureDevice: gpu.configureDevice });
  try {
    const bundle = scene(h, []);
    bundle.environment = { sky: { mode: "physical", clouds: { coverage: 0.5 } }, ocean: {} };
    bundle.lights = [{ kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 1, castShadow: true, color: "#ffffff" }];
    bundle.meshObjects[0].castShadow = true;
    assert.equal((await frames(h, bundle, 1))[0], "pending");
    const first = [...gpu.labels];
    assert.equal(first.length, 5, `first wave: ${first}`);
    for (const label of [/gosx-sky/, /gosx-clouds/, /gosx-ocean/, /gosx-shadow/, /gosx-pbr/]) {
      assert.ok(first.some((l) => label.test(l)), `${label} missing from ${first}`);
    }
    assert.equal((await frames(h, bundle, 1))[0], "submitted");
    assert.equal(gpu.labels.length, first.length, `compiled later: ${gpu.labels.slice(first.length)}`);
  } finally { h.renderer.dispose(); }
});

test("startup writes one performance mark per milestone", async () => {
  const gpu = compiler(/toneMapping/);
  const marks: string[] = [];
  const h = await boot({ configureDevice: gpu.configureDevice });
  h.env.context.performance.mark = (name: string) => marks.push(name);
  const webgpu = () => marks.filter((name) => name.startsWith("gosx:scene3d:webgpu:"));
  try {
    const bundle = scene(h);
    await frames(h, bundle, 2);
    assert.deepEqual(webgpu(), ["gosx:scene3d:webgpu:first-pipeline-request"]);
    gpu.release();
    await harness.flushAsyncWork();
    await frames(h, bundle, 3);
    assert.deepEqual(webgpu(), ["gosx:scene3d:webgpu:first-pipeline-request", "gosx:scene3d:webgpu:required-pipelines-ready", "gosx:scene3d:webgpu:first-frame-submitted"]);
  } finally { h.renderer.dispose(); }
});
