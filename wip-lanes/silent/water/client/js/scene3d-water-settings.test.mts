import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createRequire, stripTypeScriptTypes } from "node:module";

const { sceneControlFormsProbe } = createRequire(import.meta.url)("./scene3d-test-source.ts");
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

test("control forms start from what the WaterSystem says", () => {
  const context = vm.createContext({ window: {}, sceneNumber: (v: any, fallback: any) => Number.isFinite(Number(v)) ? Number(v) : fallback });
  vm.runInContext(sceneControlFormsProbe(`globalThis.forms = {
    subject: sceneManagedFluidObjectSubjectID, checked: sceneManagedFluidObjectChecked };`), context);
  const forms = (context as any).forms;
  const form = (subject: string | null, elements = {}) => ({ elements, getAttribute: () => subject });
  const scene = { waterSystems: [{ id: "a" }, { id: "b", interactionTarget: "b" }] };
  assert.equal(forms.subject(form(null), scene), "b");
  assert.equal(forms.subject(form("own"), scene), "own");
  assert.equal(forms.subject(form(null), {}), "water-main");
  // A checkbox decides; without one the system's value stands.
  const lit: any = form(null);
  lit.__gosxWaterSystem = { followCamera: true, paused: true };
  assert.deepEqual([forms.checked(lit, "followCamera"), forms.checked(lit, "paused")], [true, true]);
  lit.elements = { followCamera: { checked: false } };
  assert.equal(forms.checked(lit, "followCamera"), false);
});

test("a live DropRadius or DropStrength replaces the last drop's", async () => {
  const api = await makeSceneApiEnv();
  const state = api.createSceneState({ scene: { waterSystems: [{ id: "pool", dropRadius: 0.1, dropStrength: 0.2 }] } }, { tier: "full" });
  const update = (data: object) => api.applySceneCommands(state, [{ kind: 6, data: { waterSystems: [{ id: "pool", ...data }] } }]);
  const drop = () => [state.waterSystems[0].dropEventRadius, state.waterSystems[0].dropEventStrength];
  update({ dropRadius: 0.1, dropStrength: 0.2, dropEventRadius: 0.4, dropEventStrength: 0.5 });
  assert.deepEqual(drop(), [0.4, 0.5]);
  update({ dropRadius: 0.3, dropStrength: 0.05 });
  assert.deepEqual(drop(), [0.3, 0.05]);
});

test("WebGL2 draws every system, and again when a size changes", () => {
  const { window } = load("water-common", "webgl-water");
  window.__gosx_scene3d_api = { normalizeSceneWaterSystemEntry: (entry: any) => entry };
  const made: any[] = [], drawn: any[] = [];
  const factory = (_gl: any, _canvas: any, entry: any) => {
    made.push([entry.id, entry.resolution]);
    return { render: (bundle: any) => { drawn.push(bundle.waterSystems[0]); return "submitted"; }, dispose() {} };
  };
  const systems = [{ id: "a", resolution: 64 }, { id: "b", resolution: 64 }];
  const renderer = window.__gosx_scene3d_webgl_water_api.create(factory, {}, { width: 320, height: 240 }, { waterSystems: systems });
  renderer.render({ waterSystems: systems }, {}, {});
  renderer.render({ waterSystems: [{ id: "a", resolution: 128, waveSpeed: 2, objectTextureResolutionMode: "viewport" }, systems[1]] }, {}, {});
  assert.deepEqual(made, [["a", 64], ["b", 64], ["a", 128]]);
  assert.equal(drawn[2].waveSpeed, 2);
  assert.equal(drawn[2].viewportSide, 320);
  // The solver works in pool coordinates, and an event without a kind takes the system's.
  renderer.render({ waterSystems: [{ ...systems[0], poolWidth: 2, activeObject: "Sphere", objectDisplacementEvents: [{ id: 1, objectX: 1 }] }] }, {}, {});
  const event = drawn.at(-1).objectDisplacementEvents[0];
  assert.deepEqual([event.objectX, event.objectKind], [0.5, "sphere"]);
});
