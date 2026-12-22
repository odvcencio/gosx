import test from "node:test";
import assert from "node:assert/strict";
import { boot, submit, harness } from "./scene3d-webgpu-probe-harness.mts";

function scene(h: any) {
  const bundle = harness.bundleMeshScene(h.env.context.__gosx_scene3d_api, [
    { id: "floor", kind: "box", width: 4, height: 0.2, depth: 4, y: -1, color: "#909090", wireframe: false, receiveShadow: true },
    { id: "glass", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff", wireframe: false, opacity: 0.5, blendMode: "alpha", castShadow: true },
  ]);
  bundle.lights = [{ kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 1, castShadow: true, shadowBias: 0.002, shadowCascades: 2, color: "#ffffff" }];
  return bundle;
}

for (const feature of ["swRaster", "radianceCascades", "selenaPostChain", "optics"]) {
  test(`${feature} alone renders the scene in HDR, where its pass has a target`, async () => {
    const h = await boot();
    try {
      const bundle = scene(h);
      bundle.environment = { [feature]: { enabled: true } };
      await submit(h, bundle);
      assert.ok(h.fake.state.renderPipelines.some((p: any) => p.desc.label.startsWith("gosx-post")), "a post chain presents the HDR target");
      assert.ok(h.fake.state.textures.some((t: any) => t.desc.format === "rgba16float"), "the scene target is rgba16float");
    } finally { h.renderer.dispose(); }
  });
}

test("water wakes and foliage alone leave the scene on its usual path", async () => {
  // Both draw in or before the main pass, so forcing HDR would only change the colours of everything else.
  const h = await boot();
  try {
    const bundle = scene(h);
    bundle.environment = { waterWakes: { enabled: true }, foliage: { enabled: true } };
    await submit(h, bundle);
    assert.ok(!h.fake.state.renderPipelines.some((p: any) => p.desc.label.startsWith("gosx-post")), "no post chain runs");
  } finally { h.renderer.dispose(); }
});

test("the lazy main pass hook runs once, after opaque draws and before transparent ones", async () => {
  const seen: any[] = [];
  const count = (pass: any) => pass.draws.length + pass.drawIndexeds.length;
  const h = await boot({ probes: { wgpuRunLazyMainPass: (_s, _pass, f, target) => { seen.push({ f, target, draws: count(h.fake.state.renderPasses.at(-1)) }); } } });
  try {
    await submit(h, scene(h));
    seen.length = 0;
    const before = h.fake.state.renderPasses.length;
    await submit(h, scene(h));
    assert.equal(seen.length, 1);
    const main = h.fake.state.renderPasses.slice(before).find((p: any) => p.descriptor.colorAttachments.length > 0);
    assert.ok(main);
    assert.deepEqual(Array.from(seen[0].target.colorFormats), [seen[0].f.targetFormat]);
    assert.equal(seen[0].target.depthFormat, "depth24plus");
    assert.equal(seen[0].target.sampleCount, main.descriptor.colorAttachments[0].resolveTarget ? 4 : 1);
    assert.ok(seen[0].draws > 0, "opaque draws are already recorded");
    assert.ok(count(main) > seen[0].draws, "the transparent box is drawn afterwards");
  } finally { h.renderer.dispose(); }
});

test("the lazy pre-frame sees scene time, frame delta and the encoded directional shadow", async () => {
  const frames: any[] = [];
  const h = await boot({ probes: { wgpuLazyPreFrame: (_s, _encoder, _bundle, f) => {
    frames.push({ f, shadowPasses: h.fake.state.renderPasses.filter((p: any) => p.descriptor.colorAttachments.length === 0 && p.draws.length + p.drawIndexeds.length > 0).length });
  } } });
  try {
    await submit(h, scene(h), { sceneTime: 10 });
    frames.length = 0;
    await submit(h, scene(h), { sceneTime: 10.05 });
    const { f, shadowPasses } = frames[0];
    assert.equal(f.time, 10.05);
    assert.ok(Math.abs(f.deltaSeconds - 0.05) < 1e-9, `delta ${f.deltaSeconds}`);
    assert.equal(f.dt, f.deltaSeconds);
    assert.ok(shadowPasses >= 2, "both cascades are encoded before the call");
    const shadow = f.directionalShadow;
    assert.equal(shadow.count, 2);
    assert.equal(shadow.matrices.length, 2);
    assert.equal(shadow.splits.length, 2);
    assert.equal(shadow.lightIndex, 0);
    assert.equal(shadow.bias, 0.002);
    assert.ok(shadow.mapSize >= 256 && shadow.view);
  } finally { h.renderer.dispose(); }
});

test("optics and the Selena post chain add no GPU work while they are off", async () => {
  const calls = async (environment: any) => {
    const h = await boot();
    try {
      const bundle = scene(h);
      bundle.postEffects = [{ kind: "toneMapping" }];
      bundle.environment = environment;
      await submit(h, bundle);
      const from = h.fake.state.renderPasses.length;
      await submit(h, bundle);
      return h.fake.state.renderPasses.slice(from).map((pass: any) => [pass.descriptor.label, pass.draws.length, pass.drawIndexeds.length, pass.pipelines.map((p: any) => p.desc.label).join()]);
    } finally { h.renderer.dispose(); }
  };
  const plain = await calls({});
  assert.ok(plain.some((pass: any) => /toneMapping/.test(pass[3])), "the built-in tone map runs");
  assert.deepEqual(await calls({ optics: { enabled: false }, selenaPostChain: { enabled: false } }), plain);
});
