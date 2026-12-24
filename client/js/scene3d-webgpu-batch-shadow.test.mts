// Shadows of automatic object batches: the light's fit and the caster list
// cover batched objects, which no longer have their own mesh records.
import test from "node:test";
import assert from "node:assert/strict";
import { boot, submit } from "./scene3d-webgpu-probe-harness.mts";

const COUNT = 8;

test("a batched caster far from everything else is inside the shadow fit and drawn", async () => {
  const fits: any[] = [];
  const h = await boot({ probes: { renderLightShadowCascades: (...args: any[]) => { fits.push(args[6]); } } });
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const caster = (i: number) => ({ id: "far" + i, kind: "box", width: 1, height: 1, depth: 1, x: 40 + i * 2, y: 0, z: 0, color: "#ff0000", wireframe: false, castShadow: true });
    const state = api.createSceneState({ scene: { objects: [
      { id: "floor", kind: "box", width: 4, height: 0.2, depth: 4, y: -1, color: "#909090", wireframe: false, receiveShadow: true },
      ...Array.from({ length: COUNT }, (_, i) => caster(i)),
    ] } }, { tier: "full" });
    const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 6, fov: 60, near: 0.05, far: 200 },
      api.sceneStateObjectsWithMaterials(state), [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true }, state);
    bundle.lights = [{ kind: "directional", directionX: 0, directionY: -1, directionZ: 0, intensity: 1, castShadow: true, color: "#ffffff" }];
    // Objects outside the view sit in a second record that only casts.
    const casting = bundle.instancedMeshes.filter((mesh: any) => mesh._gosxObjectBatch && !mesh.shadowCulled);
    assert.equal(casting.reduce((sum: number, mesh: any) => sum + mesh.count, 0), COUNT, "the casters draw as batches");
    assert.ok(!bundle.meshObjects.some((mesh: any) => /^far/.test(mesh.id)), "and have no mesh records");

    await submit(h, bundle);
    const before = h.fake.state.renderPasses.length;
    await submit(h, bundle);
    const bounds = fits.at(-1);
    assert.ok(bounds.maxX >= 40 + (COUNT - 1) * 2, `shadow bounds reach x=${bounds.maxX}`);
    const shadows = h.fake.state.renderPasses.slice(before).filter((pass: any) => pass.descriptor.colorAttachments.length === 0);
    assert.ok(shadows.some((pass: any) => pass.pipelines.some((p: any) => p.desc.label === "gosx-shadow-instanced")), "the batch is drawn into the shadow map");
  } finally { h.renderer.dispose(); }
});
