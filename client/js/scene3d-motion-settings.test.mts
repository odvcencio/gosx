// Motion that arrives after the first frame, driven through a mounted scene
// state: command batches, clips, animated materials and uniform patches.

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const { bootstrapSource, createContext, runScript, flushAsyncWork } = require("./runtime-test-harness.ts");

async function mounted(scene: any) {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  const state = api.createSceneState({ scene });
  return {
    api, state, context: env.context, groups: [] as any[],
    motion: () => env.context.__gosx_scene3d_motion_api,
    send: (kind: number, objectId: string, data: any) => api.applySceneCommands(state, [{ kind, objectId, data }]),
    // The first call arms a transition, the second starts its clock.
    at(ms: number) {
      api.sceneAdvanceTransitions(state, 1000);
      api.sceneAdvanceTransitions(state, 1000);
      api.sceneAdvanceTransitions(state, 1000 + ms);
    },
  };
}

const second = { duration: 1000, easing: "linear" };
const box = (id: string, extra: any = {}) => ({ id, kind: "box", ...extra });
const near = (actual: number, expected: number, what: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, `${what}: ${actual}, want ${expected}`);

test("entry transitions start on the second frame, for every kind", async () => {
  const scene = await mounted({
    objects: [box("mesh", { transition: { in: second } })],
    labels: [{ id: "label", text: "a", transition: { in: second } }],
    instancedMeshes: [{ id: "many", kind: "box", count: 1, transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], transition: { in: second } }],
  });
  scene.api.scenePrimeInitialTransitions(scene.state, false, 0);
  // A slow first frame must not use up the animation.
  scene.api.sceneAdvanceTransitions(scene.state, 90_000);
  near(scene.state.objects.get("mesh").opacity, 0, "mesh at the first frame");
  scene.api.sceneAdvanceTransitions(scene.state, 90_016);
  scene.api.sceneAdvanceTransitions(scene.state, 90_516);
  for (const record of [scene.state.objects.get("mesh"), scene.state.labels.get("label"), scene.state.instancedMeshes[0]]) {
    near(record.opacity, 0.5, record.id + " halfway");
  }
});

const removals = [
  { name: "mesh, to OutState", list: "objects", entry: box("a", { x: 1, transition: { out: second }, outState: { x: 5 } }), key: "x", half: 3 },
  { name: "mesh, default fade", list: "objects", entry: box("a", { transition: { out: second } }), key: "opacity", half: 0.5 },
  { name: "light, default dim", list: "lights", entry: { id: "a", kind: "point", intensity: 2, transition: { out: second } }, key: "intensity", half: 1 },
  { name: "label, default fade", list: "labels", entry: { id: "a", text: "a", transition: { out: second } }, key: "opacity", half: 0.5 },
];

test("a removed record plays its exit and then goes", async () => {
  for (const row of removals) {
    const scene = await mounted({ [row.list]: [row.entry] });
    const find = () => scene.state[row.list].get("a");
    scene.send(1, "a", {});
    assert.ok(find(), row.name + " stays for its exit");
    scene.at(500);
    near(find()[row.key], row.half, row.name + " halfway");
    scene.api.sceneAdvanceTransitions(scene.state, 3000);
    assert.equal(find(), undefined, row.name + " after its exit");
  }
});

test("a record created again during its exit enters again", async () => {
  const scene = await mounted({ objects: [box("a", { transition: { in: second, out: second } })] });
  scene.send(1, "a", {});
  scene.at(500);
  scene.send(0, "a", { geometry: "box", props: { transition: { in: second, out: second } } });
  scene.at(3000);
  assert.ok(scene.state.objects.get("a"), "the new record must survive the old exit");
  near(scene.state.objects.get("a").opacity, 1, "opacity after entering");
});

test("a replaced record neither enters nor leaves", async () => {
  const moving = { transition: { in: second, out: second } };
  const scene = await mounted({ objects: [box("a", moving)] });
  scene.api.applySceneCommands(scene.state, [
    { kind: 1, objectId: "a", data: {} }, { kind: 0, objectId: "a", data: { geometry: "box", props: { ...moving, x: 2 } } },
  ]);
  assert.equal(scene.state._transitions.length, 0);
  near(scene.state.objects.get("a").x, 2, "x");
});

test("an environment that a command empties fades before it goes", async () => {
  const scene = await mounted({ environment: { ambientIntensity: 2, transition: { out: second } } });
  scene.send(13, "", { environment: {}, shape: true });
  scene.at(500);
  near(scene.state.environment.ambientIntensity, 1, "ambient halfway");
  scene.api.sceneAdvanceTransitions(scene.state, 3000);
  assert.ok(!scene.state.environment.ambientIntensity);
});

test("a whole environment replaces the settings it leaves out", async () => {
  const scene = await mounted({ environment: { fogColor: "#ff0000", fogDensity: 0.5 } });
  scene.send(13, "", { environment: { ambientIntensity: 1 }, shape: true });
  assert.ok(!scene.state.environment.fogDensity, "fog left out of the new environment");
});

test("an instanced batch that replaces one goes back to the defaults it leaves out", async () => {
  const transforms = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const scene = await mounted({ instancedMeshes: [{ id: "many", kind: "box", count: 1, transforms, doubleSided: true, roughness: 0.1 }] });
  scene.send(8, "", { instancedMeshes: [{ id: "many", kind: "box", count: 1, transforms }], replace: true });
  assert.ok(!scene.state.instancedMeshes[0].doubleSided);
  assert.notEqual(scene.state.instancedMeshes[0].roughness, 0.1);
});

test("a record sent back with its stored transition names keeps them", async () => {
  const scene = await mounted({ points: [{ id: "p", count: 0, transition: { out: second }, outState: { opacity: 0.2 } }] });
  const copy = { ...scene.state.points[0] };
  scene.send(6, "", { points: [copy] });
  scene.send(6, "", { points: [] });
  scene.at(500);
  near(scene.state.points[0].opacity, 0.6, "halfway to OutState");
});

const half = Math.SQRT1_2;
const clip = (targetID: string, property: string, a: number[], b: number[]) =>
  ({ targetID, property, interpolation: "LINEAR", times: [0, 2], values: [...a, ...b] });

test("clips move every kind of record", async () => {
  const scene = await mounted({
    objects: [box("mesh", { rotationZ: 0.5, z: 1 })],
    labels: [{ id: "label", text: "a", x: 1 }],
    lights: [{ id: "lamp", kind: "point", y: 2 }],
    instancedMeshes: [{ id: "many", kind: "box", count: 1, transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 0, 0, 1] }],
  });
  scene.state.animations = [{ name: "c", duration: 4, channels: [
    clip("mesh", "rotation", [0, 0, 0], [0, 0, 2]),
    clip("mesh", "scale", [1, 1, 1], [3, 3, 3]),
    clip("label", "translation", [0, 0, 0], [2, 0, 0]),
    clip("lamp", "translation", [0, 0, 0], [0, 4, 0]),
    clip("many", "rotation", [0, 0, 0, 1], [0, 0, 1, 0]),
  ] }];
  const pose = scene.motion().poser(scene.state, 1);
  const [mesh] = pose("object", [scene.state.objects.get("mesh")]);
  near(mesh.rotationZ, 1.5, "Euler offsets add to the mesh's rotation");
  near(mesh.scaleX, 2, "scale");
  near(mesh.z, 1, "z stays");
  near(pose("label", [scene.state.labels.get("label")])[0].x, 2, "label x");
  near(pose("light", [scene.state.lights.get("lamp")])[0].y, 4, "light y");
  const [many] = pose("instanced", scene.state.instancedMeshes);
  // Half of a half turn about Z: the instance at x=4 goes to y=4.
  near(many.transforms[0], 0, "cos");
  near(many.transforms[13], 4, "instance y");
  assert.ok(Math.abs(many.transforms[1] - 1) < 1e-6 && half > 0);
});

test("a moving points layer keeps the object that holds its GPU buffers", async () => {
  const scene = await mounted({ points: [{ id: "dots", count: 1, positions: [0, 0, 0], x: 1 }] });
  scene.state.animations = [{ name: "c", duration: 4, channels: [clip("dots", "translation", [0, 0, 0], [2, 0, 0])] }];
  const at = (seconds: number) => scene.motion().poser(scene.state, seconds)("points", scene.state.points)[0];
  const first = at(0.5), buffer = {};
  near(first.x, 1.5, "x");
  // What the renderers write to the layer they draw.
  Object.assign(first, { _gosxWGPUPointsUniformBuffer: buffer, _cachedPos: new Float32Array(3) });
  const second = at(1);
  near(second.x, 2, "x moves on");
  assert.equal(second, first);
  assert.equal(second._gosxWGPUPointsUniformBuffer, buffer);
  assert.ok(second._cachedPos);
  // New positions replace what was built from the old ones.
  scene.state.points[0].positions = [5, 5, 5];
  delete scene.state.points[0]._cachedPos;
  assert.equal(at(1.5)._cachedPos, undefined);
  // A fade that has ended leaves nothing behind.
  const layers = scene.state._gosxMotionRuntimeBindings = new Map([["timeline", new Map([
    ["o", { binding: { target: "sceneNode", node: "dots", property: "opacity" }, value: 0.25 }],
  ])]]);
  const settled = scene.state.points[0];
  assert.deepEqual([at(1.6).opacity, at(1.6).blendMode], [0.25, "alpha"]);
  layers.clear();
  assert.deepEqual([at(1.7).opacity, at(1.7).blendMode], [settled.opacity, settled.blendMode]);
});

test("timeline bindings move and fade records that are not meshes", async () => {
  const scene = await mounted({ sprites: [{ id: "s", src: "a.png", x: 1 }] });
  scene.state._gosxMotionRuntimeBindings = new Map([["timeline", new Map([
    ["x", { binding: { target: "sceneNode", node: "s", property: "x" }, value: 7 }],
    ["o", { binding: { target: "sceneNode", node: "s", property: "opacity" }, value: 0.25 }],
  ])]]);
  const [sprite] = scene.motion().poser(scene.state, 0)("sprite", [scene.state.sprites.get("s")]);
  near(sprite.x, 7, "x");
  near(sprite.opacity, 0.25, "opacity");
});

test("animated material values reach what is drawn", async () => {
  const scene = await mounted({
    objects: [box("plain", { color: "#000000" }), box("own", { materialKind: "custom", customFragment: "x" })],
    points: [{ id: "dots", count: 0 }],
  });
  const write = scene.motion().material;
  assert.equal(write(scene.state, "plain", "emissive", 0.75), true);
  assert.equal(write(scene.state, "plain", "color", [1, 0, 0, 1]), true);
  assert.equal(write(scene.state, "own", "glow", 2), true);
  assert.equal(write(scene.state, "points:dots", "opacity", 0.5), true);
  assert.equal(write(scene.state, "post:grade", "gain", 2), false, "post passes keep their uniform bag");
  const plain = scene.state.objects.get("plain");
  near(plain.emissive, 0.75, "emissive");
  assert.equal(plain.color, "#ff0000");
  assert.equal(scene.state.objects.get("own").customUniforms.glow, 2);
  near(scene.state.points[0].opacity, 0.5, "points opacity");
});

// Renderers read a glow color as three numbers, and a strength as one.
test("an emissive color value sets the glow color", async () => {
  const scene = await mounted({ objects: [box("plain", { emissive: 1 })] });
  const rows: [string, any, number[]][] = [
    ["vec3", [1, 0, 0], [1, 0, 0]],
    ["vec4 keeps HDR and drops alpha", [0, 3, 0.5, 1], [0, 3, 0.5]],
    ["color name", "#0000ff", [0, 0, 1]],
  ];
  for (const [name, value, want] of rows) {
    assert.equal(scene.motion().material(scene.state, "plain", "emissive", value), true);
    assert.deepEqual(Array.from(scene.state.objects.get("plain").emissiveColor), want, name);
    near(scene.state.objects.get("plain").emissive, 1, name + ": the strength stays");
  }
});

test("children follow a parent that a motion binding moves", async () => {
  const scene = await mounted({ objects: [box("parent", { x: 1 })] });
  scene.state._gosxMotionRuntimeBindings = new Map([["timeline", new Map([
    ["x", { binding: { target: "sceneNode", node: "parent", property: "position.x" }, value: 4 }],
  ])]]);
  scene.motion().poser(scene.state, 0)("object", [scene.state.objects.get("parent")]);
  near(scene.state._posed.get("parent").x, 4, "where the follow group finds the parent");
});

// Meshes as model hydration leaves them: IDs under the model's ID.
function withModel(scene: any, model: any) {
  // Plain arrays: the runtime lives in another realm than this file.
  const vertices = { positions: [1, 0, 0], count: 1 };
  scene.state.models = [model];
  scene.state.objects.set(model.id + "/part", {
    id: model.id + "/part", kind: "gltf-mesh", opacity: 1, vertices,
    _modelLocalVertices: { positions: [1, 0, 0], count: 1 },
  });
  return () => scene.state.objects.get(model.id + "/part");
}

const plainModel = { id: "ship", src: "a.glb", x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1 };

test("patches reach the meshes of a static model", async () => {
  const scene = await mounted({});
  const part = withModel(scene, { ...plainModel });
  scene.send(16, "", { models: [{ id: "ship", scaleX: 3, scaleY: 3, scaleZ: 3 }] });
  near(part().vertices.positions[0], 3, "scaled vertex");
  scene.send(19, "", { patches: [{ target: "model", id: "ship", uniforms: { emissive: 0.5 } }] });
  near(part().emissive, 0.5, "model uniform patch");
  assert.equal(scene.state.uniformPatchMisses, 0);
});

test("an opacity reaches the render pass that a model's file gave its parts", async () => {
  const part = (id: string, extra: any = {}) => box(id, { opacity: 1, blendMode: "opaque", renderPass: "opaque", ...extra });
  const scene = await mounted({
    models: [{ id: "car", src: "/car.glb" }],
    objects: [part("car/body"), part("car/leaves", { alphaCutoff: 0.5 }), part("wall"), box("panel/left")],
  });
  const patch = (target: string, id: string, opacity: number) => scene.send(19, "", { patches: [{ target, id, uniforms: { opacity } }] });
  const look = (id: string) => (({ opacity, renderPass }) => [opacity, renderPass].join())(scene.state.objects.get(id));
  patch("object", "car/body", 0.5);
  assert.equal(look("car/body"), "0.5,alpha", "one part by its own ID");
  patch("model", "car", 1);
  assert.equal(look("car/body"), "1,opaque");
  patch("model", "car", 0.5);
  assert.deepEqual([look("car/body"), look("car/leaves")], ["0.5,alpha", "0.5,opaque"], "a cut-out part stays cut out");
  // An ordinary mesh keeps the pass that its author chose, and an ID with a slash makes no model.
  patch("object", "wall", 0.5);
  patch("object", "panel", 0.5);
  assert.deepEqual([look("wall"), scene.state.objects.get("panel/left").opacity], ["0.5,opaque", 0.5]);

  // The same holds for a group that fades what it holds.
  scene.state.groups = [{ id: "hall" }];
  scene.state._gosxMotionRuntimeBindings = new Map([["timeline", new Map([
    ["fade", { binding: { target: "sceneNode", node: "hall", property: "opacity" }, value: 0.5 }],
  ])]]);
  const held = ["car/body", "car/leaves", "wall"].map(id => ({ ...scene.state.objects.get(id), opacity: 1, renderPass: "opaque", parentNode: "hall" }));
  const drawn = scene.motion().poser(scene.state, 1)("object", held);
  assert.deepEqual(drawn.map((record: any) => [record.opacity, record.renderPass].join()), ["0.5,alpha", "0.5,opaque", "0.5,opaque"]);
});

test("a model plays its entry and exit transitions", async () => {
  const scene = await mounted({});
  const part = withModel(scene, { ...plainModel, _transition: { in: second }, _inState: { x: -4 } });
  scene.api.scenePrimeInitialTransitions(scene.state, false, 0);
  near(part().vertices.positions[0], -3, "at InState");
  scene.at(500);
  near(part().vertices.positions[0], -1, "halfway in");
});

test("a material patch finds the node that owns the material", async () => {
  const scene = await mounted({ points: [{ id: "dots", count: 0 }] });
  scene.send(19, "", { patches: [{ target: "material", id: "dots", uniforms: { opacity: 0.5 } }] });
  near(scene.state.points[0].opacity, 0.5, "opacity");
  assert.equal(scene.state.uniformPatchMisses, 0);
});

test("a follow group moves children as far as their mesh has moved", async () => {
  const scene = await mounted({ objects: [box("parent", { x: 2 })] });
  // Authored at x=2: rest is the inverse of that placement.
  scene.groups = [{ id: "g", follow: "parent", x: 2, rest: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1] }];
  const source = fs.readFileSync(new URL("../runtime/scene3d/hierarchy.ts", import.meta.url), "utf8");
  runScript(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, scene.context, "hierarchy.ts");
  const hierarchy = scene.context.__gosx_scene3d_hierarchy_api;
  const state = { objects: scene.state.objects, groups: hierarchy.normalize(scene.groups) };
  const matrix = () => Array.from<number>(hierarchy.matrices(state, 0).get("g"));
  assert.deepEqual(matrix().slice(12, 15), [0, 0, 0], "at rest");
  scene.send(2, "parent", { x: 5, rotationZ: Math.PI / 2 });
  // A quarter turn about the mesh, which went from x=2 to x=5: a child at (3, 0) goes to (5, 1).
  const m = matrix();
  near(m[0]! * 3 + m[12]!, 5, "child x");
  near(m[1]! * 3 + m[13]!, 1, "child y");
});

test("canonical IR nodes are drawn like every other payload", async () => {
  const scene = await mounted({
    materials: [{ name: "red", kind: "flat", color: "#ff0000" }],
    nodes: [
      { kind: "mesh", id: "box", mesh: { kind: "box", width: 2 }, transform: { x: 1 } },
      { kind: "label", id: "name", label: { text: "hello" }, transform: {} },
    ],
  });
  const box = scene.state.objects.get("box");
  assert.equal(box.kind, "box");
  near(box.x, 1, "x");
  assert.equal(box.color, "#ff0000");
  assert.equal(scene.state.labels.get("name").text, "hello");
});

test("canonical IR group nodes carry their children", async () => {
  const scene = await mounted({ nodes: [
    { kind: "group", id: "arm", group: {}, transform: { x: 2, y: 1 } },
    { kind: "mesh", id: "box", mesh: { kind: "box" }, transform: { parentNode: "arm", x: 1 } },
  ] });
  await flushAsyncWork();
  const [arm] = scene.state.groups;
  assert.equal(arm?.id, "arm");
  near(arm.x, 2, "group x");
  assert.equal(scene.state.objects.get("box").parentNode, "arm");
});
