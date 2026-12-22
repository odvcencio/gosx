import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createRequire, stripTypeScriptTypes } from "node:module";

const { makeSceneApiEnv } = createRequire(import.meta.url)("./runtime-test-harness.ts");

// load runs water modules as the browser does and returns their window.
function load(...names: string[]) {
  const warnings: string[] = [];
  const window: any = {};
  const context = vm.createContext({ window, console: { warn: (m: string) => warnings.push(m) }, Float32Array, performance });
  for (const name of names) {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../runtime/scene3d", name + ".ts");
    vm.runInContext(stripTypeScriptTypes(fs.readFileSync(file, "utf8")), context);
  }
  return { window, warnings };
}

test("water-common reads one WaterSystem the same way for both backends", () => {
  const { window, warnings } = load("water-common");
  const common = window.__gosx_scene3d_water_common;
  const kinds: [any, number][] = [
    [{}, 0], [{ activeObject: "None" }, 0], [{ activeObject: "Sphere" }, 1], [{ activeObject: "crate-box" }, 2],
    [{ activeObject: "buoy" }, 1], [{ activeObject: "buoy", objectDisplacementSpheres: [{}] }, 3],
    [{ activeObject: "buoy", objectKind: "cube" }, 2],
  ];
  for (const [entry, want] of kinds) assert.equal(common.objectKind(entry), want, JSON.stringify(entry));
  const mesh = (id: string) => ({ id, vertexOffset: 0, vertexCount: 3 });
  assert.deepEqual(common.meshes([mesh("float-sphere")], { activeObject: "Sphere" }).map((m: any) => m.id), ["float-sphere"]);
  assert.deepEqual(common.meshes([mesh("float-sphere"), mesh("buoy-prim0")], { activeObject: "buoy" }).map((m: any) => m.id), ["buoy-prim0"]);
  assert.deepEqual(Array.from(common.cubeFaces("/sky") , (f: any) => f.url)[3], "/sky/yneg.jpg");
  assert.equal(common.cubeFaces("/sky")[3].fallback, "/sky/ypos.jpg");
  assert.equal(common.isKTX2("/sky.ktx2?v=1"), true);
  // A point of a Group moved to x = 2 and doubled in size.
  assert.deepEqual(Array.from(common.localPoint([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 2, 0, 0, 1], [4, 2, 0])), [1, 1, 0]);
  const entry = { id: "a", resolution: 4096, poolShape: "oval", objectKind: "blob" };
  common.check(entry); common.check(entry);
  assert.equal(warnings.length, 3, warnings.join("\n"));
});

test("the built-in WebGL2 water fills every pass an entry carries no shader for", () => {
  const { window } = load("webgl-water");
  const api = window.__gosx_scene3d_webgl_water_api;
  const bare = api.complete({}, {});
  for (const pass in api.passes) {
    assert.ok(bare[pass + "VertexGLES"] && bare[pass + "FragmentGLES"], pass);
  }
  assert.ok(bare.shaderDescriptors.surface.uniformBlock.fields.some((f: any) => f.name === "opticsReflection"));
  assert.equal(bare.hideObject, true);
  const own = api.complete({}, { surfaceBelowFragmentGLSL: "frag", objectMaterialFragmentGLES: "mat" });
  assert.equal(own.surfaceBelowFragmentGLES, "frag", "authored GLSL must be used where there is no GLES");
  assert.equal(own.hideObject, false);
});

test("Ocean.Presentation moves the six-wave sea", () => {
  const { window } = load("ocean-drift");
  window.__gosx_scene3d_ocean_waves = { write: (_sea: any, _quality: string, out: Float32Array) => out.set([1, 0, 0.5, 2, 0.1, 0, 0], 36) };
  const apply = window.__gosx_scene3d_ocean_drift.apply;
  const data = () => { const d = new Float32Array(140); d[27] = 1; d.set([1, 0, 0.5, 2, 0.1, 0, 0], 36); return d; };
  assert.equal(apply({}, {}, 3, data()), null, "without Presentation the data stays");
  const holder = {}, ocean = { presentation: { timeScale: 0.5, waterDriftX: 1, waterDriftZ: 0, transitionSeconds: 1 } };
  apply(holder, ocean, 10, data());
  const later = data();
  const state = apply(holder, ocean, 12, later);
  assert.equal(later[2], Math.fround(state.time));
  assert.equal(state.time, 6, "five seconds of wave time, then two more at half speed");
  assert.notEqual(later[42], 0, "drift shifts the wave phase");
});

test("Ocean.Masks maps the lowest and highest point of the named meshes", () => {
  const { window } = load("ocean-mask");
  const mask = window.__gosx_scene3d_ocean_mask;
  // Two triangles that cover the square -1..1 at y = 2, and one below them at y = -1.
  const quad = (y: number) => [-1, y, -1, 1, y, -1, 1, y, 1, -1, y, -1, 1, y, 1, -1, y, 1];
  const bundle = { worldMeshPositions: [...quad(2), ...quad(-1), ...quad(9)], meshObjects: [
    { id: "hold", vertexOffset: 0, vertexCount: 12 }, { id: "hold-other", vertexOffset: 12, vertexCount: 6 },
  ] };
  assert.equal(mask.triangles({ masks: ["absent"] }, bundle).length, 0);
  const map = mask.map(mask.triangles({ masks: ["hold"] }, bundle));
  const middle = (map.width * (map.height / 2 | 0) + map.width / 2) * 2;
  assert.deepEqual([map.data[middle], map.data[middle + 1]], [-1, 2]);
  assert.deepEqual(Array.from(map.data.slice(0, 2)), [-1, -1]);
  // A mesh kept on the GPU has local positions and the matrix that places them.
  const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1];
  const held = { meshObjects: [{ id: "hold", vertexOffset: 0, vertexCount: 3, directVertices: true, vertices: { positions: [1, 0, 0, 0, 1, 0, 0, 0, 1] }, modelMatrix: moved }] };
  assert.deepEqual(Array.from(mask.triangles({ masks: ["hold"] }, held)), [4, 4, 5, 3, 5, 5, 3, 4, 6]);
});

test("an update of a water system takes its false and zero values", async () => {
  const api = await makeSceneApiEnv();
  const state = api.createSceneState({ scene: { waterSystems: [{
    id: "pool", paused: true, dropX: 0.5, objectX: 1, seedDrops: 3, cornerRadius: 0.2, followCamera: true,
  }] } }, { tier: "full" });
  // What Go lowering leaves out of an update is off or zero.
  api.applySceneCommands(state, [{ kind: 6, data: { waterSystems: [{ id: "pool", noCaustics: true }] } }]);
  const pool = state.waterSystems[0];
  assert.deepEqual(
    [pool.paused, pool.followCamera, pool.dropX, pool.objectX, pool.seedDrops || 0, pool.cornerRadius, pool.caustics, pool.reflection],
    [false, false, 0, 0, 0, 0, false, true],
  );
});
