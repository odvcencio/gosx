"use strict";

// A texture a Selena material loads by URL is sampled with the filter a
// standard material's texture gets on WebGPU: linear, mipmapped and 8x
// anisotropic (wgpuMaterialSampler). With no anisotropy a generated ground or
// cloth texture blurs at a grazing angle on WebGPU while WebGL, whose shared
// texture upload sets 8x, stays sharp.

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.ts");
type FakeGPUBindGroupEntry = import("./runtime-test-harness.ts").FakeGPUBindGroupEntry;
type FakeGPUSampler = import("./runtime-test-harness.ts").FakeGPUSampler;
interface SamplerEntry extends FakeGPUBindGroupEntry { resource: FakeGPUSampler & { desc: GPUSamplerDescriptor }; }

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "testdata", "selena-vertex-texture.json"), "utf8"));

test("WebGPU Selena URL textures request the anisotropy a standard texture does", async () => {
  const harness = await createBoardWebGPUHarness({ fresh: true, fakeDeviceOptions: { validateBindings: true } });
  const api = harness.env.context.__gosx_scene3d_api;
  const state = api.createSceneState({
    scene: {
      materials: [{
        name: "ground", kind: "custom", shaderBackend: "selena",
        customVertex: fixture.glslVertex, customFragment: fixture.glslFragment,
        customVertexWGSL: fixture.wgsl, customFragmentWGSL: fixture.wgsl, shaderLayout: fixture.layout,
        customUniforms: { heightMap: "/height.png", tint: "/tint.png", scale: 0.25, lod: 0 },
      }],
      objects: [{ id: "plane", kind: "box", width: 1, height: 1, depth: 1, x: 0, y: 0, z: 0, material: "ground", wireframe: false }],
    },
  }, { tier: "full" });
  const bundle = api.createSceneRenderBundle(
    64, 64, "#000000", { x: 0, y: 0, z: 4, fov: 60, near: 0.05, far: 128 },
    api.sceneStateObjectsWithMaterials(state), [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true },
  );
  for (let frame = 0; frame < 3; frame++) {
    harness.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: frame * 16, active: true });
    await flushAsyncWork();
  }
  // The material's bind group holds its two textures (bindings 1 and 3) and their samplers (2 and 4).
  const group = harness.fake.state.bindGroups.find((g) => {
    const at = (b: number) => (g.desc.entries || []).find((e) => e.binding === b);
    return [1, 2, 3, 4].every((b) => at(b)) && at(2)!.resource.__kind === "sampler" && at(4)!.resource.__kind === "sampler";
  });
  assert.ok(group, "expected the Selena material's bind group");
  for (const binding of [2, 4]) {
    const sampler = group.desc.entries.find((e): e is SamplerEntry => e.binding === binding)!.resource;
    assert.equal(sampler.__kind, "sampler");
    assert.equal(sampler.desc.maxAnisotropy, 8, "sampler @binding(" + binding + ") maxAnisotropy");
    assert.equal(sampler.desc.mipmapFilter, "linear");
    assert.equal(sampler.desc.addressModeU, "clamp-to-edge");
  }
});
