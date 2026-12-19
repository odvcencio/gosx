"use strict";
const { transpileScene3DSource } = require("./scene3d-test-source.ts");
// Per-frame scans that grow with the scene (docs/game-performance.md, "Where
// the render time goes"). Each test fails if a frame goes back to visiting the
// whole page manifest, every scene object or every crowd agent when nothing
// those scans read has changed. The crowd and focus tests run the built
// bootstrap (regenerate it with cmd/buildbootstrap after a source change).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { bootstrapSource, createBoardWebGPUHarness, createContext, flushAsyncWork, runScript } = require("./runtime-test-harness.ts");

// ---- Water shader sources (WebGPU) ------------------------------------------

const viewport = { width: 64, height: 64 };
const camera = { x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200 };

function boxBundle(h) {
  const api = h.env.context.__gosx_scene3d_api;
  const objects = [api.normalizeSceneObject({ id: "box", kind: "box", color: "#88ccff", wireframe: false }, 0, null)];
  return api.createSceneRenderBundle(64, 64, "#000000", camera, objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, {});
}

// A manifest script whose text the renderer can see but that declares no
// water shader source; every read is counted.
function countedScript(doc, id, text) {
  const script = doc.createElement("script");
  if (id) script.id = id;
  const reads = { count: 0 };
  Object.defineProperty(script, "textContent", { configurable: true, get() { reads.count += 1; return text; } });
  doc.head.appendChild(script);
  return reads;
}

test("WebGPU reads the page manifest for water shader sources once, not every frame, on a page without them", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const doc = h.env.context.document;
  // Large and holding both marker words, so a scan parses it.
  const text = JSON.stringify({ engines: [{ props: { scene: { waterSystems: [], note: "WGSL" } } }], pad: "x".repeat(1 << 20) });
  const manifest = countedScript(doc, "gosx-manifest", text);
  const frame = async (n) => {
    h.renderer.render(boxBundle(h), viewport, { nowMS: 16 * n, active: true });
    await flushAsyncWork();
  };
  try {
    await frame(1);
    const afterFirst = manifest.count;
    assert.ok(afterFirst > 0, "the first frame scans the manifest");
    for (let n = 2; n <= 6; n++) await frame(n);
    assert.equal(manifest.count, afterFirst, "frames 2 to 6 must not read the manifest text again");
    assert.equal(h.mount.__gosxScene3DWebGPUStats.waterManifestShaderSystems, 0);

    // A new script on the page invalidates the empty result; a source found
    // there is kept, as before.
    const pool = JSON.stringify({ engines: [{ props: { scene: { waterSystems: [{ id: "pool", causticsWGSL: "fn caustics() {}" }] } } }] });
    const extra = countedScript(doc, "", pool);
    await frame(7);
    assert.equal(extra.count, 1, "the added script is scanned once");
    assert.equal(h.mount.__gosxScene3DWebGPUStats.waterManifestShaderSystems, 1);
    const scanned = manifest.count + extra.count;
    for (let n = 8; n <= 10; n++) await frame(n);
    assert.equal(manifest.count + extra.count, scanned, "a found source is not rescanned");
    assert.equal(h.mount.__gosxScene3DWebGPUStats.waterManifestShaderSystems, 1);
  } finally { h.renderer.dispose(); }
});

// ---- Shared fixtures ---------------------------------------------------------

// The bootstrap runs in a vm context, whose Float32Array differs from this
// file's; the runtime tests typed arrays with instanceof, so build them there.
async function sceneAPI() {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  return { api: env.context.__gosx_scene3d_api, F32: vm.runInContext("Float32Array", env.context) };
}

// countedField makes object[name] a getter that counts its reads.
function countedField(object, name, value, reads) {
  Object.defineProperty(object, name, { configurable: true, enumerable: true, get() { reads.n += 1; return value; } });
  return object;
}

// ---- Focus proxies -----------------------------------------------------------

class FakeElement {
  constructor(tagName) { this.tagName = tagName; this.attributes = new Map(); this.style = {}; this.children = []; this.parentNode = null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener() {}
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, reference) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = reference ? this.children.indexOf(reference) : -1;
    child.parentNode = this;
    if (index < 0) this.children.push(child); else this.children.splice(index, 0, child);
    return child;
  }
  removeChild(child) { this.children = this.children.filter((item) => item !== child); child.parentNode = null; return child; }
}

function focusRuntime() {
  const host = new FakeElement("div");
  const context = vm.createContext({ document: { createElement: (tag) => new FakeElement(tag) },
    sceneStateObjects: (state) => Array.from(state.objects.values()) });
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/mount-scene-focus.ts"), context,
    { filename: "mount-scene-focus.ts" });
  const focus = context.setupSceneNodeFocusProxies(host);
  return {
    sync: (state) => context.syncSceneNodeFocusProxies(focus, { meshObjects: [] }, state),
    ids: () => (host.children[0] ? host.children[0].children : []).map((el) => el.getAttribute("data-gosx-scene-node")),
  };
}

test("focus proxies read only the scene state's interactive objects each frame", async () => {
  const { api } = await sceneAPI();
  const state = api.createSceneState({});
  const reads = { n: 0 };
  for (let i = 0; i < 5000; i++) state.objects.set("fan-" + i, countedField({ id: "fan-" + i, label: "Fan" }, "interactive", false, reads));
  state.objects.set("door", { id: "door", interactive: true, label: "Door", interactiveOrder: 2 });
  const focus = focusRuntime();
  focus.sync(state);
  assert.deepEqual(focus.ids(), ["door"]);
  for (let frame = 0; frame < 3; frame++) {
    reads.n = 0;
    focus.sync(state);
    assert.equal(reads.n, 0, "a frame whose table did not change visits no non-interactive object");
  }
  // Interactive writes reach the next frame: an addition, then a removal.
  state.objects.set("gate", { id: "gate", interactive: true, label: "Gate", interactiveOrder: 1 });
  focus.sync(state);
  assert.deepEqual(focus.ids(), ["gate", "door"]);
  state.objects.delete("door");
  focus.sync(state);
  assert.deepEqual(focus.ids(), ["gate"]);
  // Replacing an interactive record with a plain one drops it too.
  state.objects.set("gate", { id: "gate", label: "Gate" });
  focus.sync(state);
  assert.deepEqual(focus.ids(), []);
});

// ---- Crowd partition ---------------------------------------------------------

function cubeVertices(F32) {
  const faces = [
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  ];
  const positions = [], normals = [], uvs = [], tangents = [], joints = [], weights = [];
  for (const [n, u, v] of faces) {
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) {
      for (let k = 0; k < 3; k++) positions.push(n[k] * .5 + u[k] * a * .5 + v[k] * b * .5);
      normals.push(...n); uvs.push((a + 1) / 2, (b + 1) / 2); tangents.push(...u, 1);
      joints.push(0, 0, 0, 0); weights.push(1, 0, 0, 0);
    }
  }
  return { count: 36, positions: new F32(positions), normals: new F32(normals), uvs: new F32(uvs), tangents: new F32(tangents),
    joints: new F32(joints), weights: new F32(weights), immutable: true, revision: 0 };
}

// Agents shaped like hydrated InstancedGLB crowd objects. reads counts reads
// of an agent's _crowdSkin: the partition reads it once for each agent it visits.
function crowd(fixture, batchID, count, reads, vertices) {
  const { api, F32 } = fixture;
  const proto = api.normalizeSceneObject({ id: "proto", kind: "mesh", vertices: vertices || cubeVertices(F32),
    materialKind: "standard", color: "#c8b27a", pickable: false }, 0);
  const atlas = { id: "atlas-" + batchID };
  const bounds = { minX: -.5, minY: -.5, minZ: -.5, maxX: .5, maxY: .5, maxZ: .5 };
  const agents = [];
  for (let i = 0; i < count; i++) {
    const agent = Object.assign({}, proto, {
      id: `${batchID}/agent-${i}/0`, x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
      spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0, driftSpeed: 0, driftPhase: 0,
      static: false, skin: null, parentMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i * 2, 0, -10, 1]),
    });
    countedField(agent, "_crowdSkin", { atlas, bounds, rows: new F32([1, 2, .5]), poseRows: null, batchID, rev: 0, group: null, parent: "" }, reads);
    agents.push(agent);
  }
  return agents;
}

const crowdCapabilities = { retainedGeometry: true, worldBakedAttributeViews: true, rigidImportedBatches: true, crowdBatches: true };

// build makes a frame's bundle the way the mount does: the scene state's
// objects, after a list transform when given one, with the state as hierarchy.
function build(api: any, state: any, transform?: (objects: any[]) => any[]) {
  const objects = api.sceneStateObjects(state);
  return api.createSceneRenderBundle(640, 360, "#000000", { x: 0, y: 2, z: 30, fov: 60, near: .1, far: 900 },
    transform ? transform(objects) : objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, crowdCapabilities, state);
}

function batches(bundle: { meshObjects: any[] }) {
  const out: Record<string, { record: any; revision: number; count: number; members: any[] }> = {};
  for (const record of bundle.meshObjects) {
    if (record._crowdBatch !== true) continue;
    out[record.crowdMembers[0].id.split("/")[0]] = { record, revision: record.crowdRevision, count: record.instanceCount, members: record.crowdMembers.slice() };
  }
  return out;
}

async function crowdScene(fans, players) {
  const fixture = await sceneAPI();
  const state = fixture.api.createSceneState({});
  const reads = { n: 0 };
  const groups = { fans: crowd(fixture, "fans", fans, reads), players: crowd(fixture, "players", players, reads) };
  for (const agent of groups.fans.concat(groups.players)) state.objects.set(agent.id, agent);
  return Object.assign(fixture, { state, reads, groups });
}

test("a frame whose crowd did not change visits no agent, after any list transform", async () => {
  const { api, state, reads } = await crowdScene(3000, 22);
  const first = batches(build(api, state));
  assert.ok(reads.n >= 3022, "the first frame walks every agent");
  assert.deepEqual(Object.keys(first).sort(), ["fans", "players"]);
  assert.equal(first.fans.count, 3000);
  // A list transform (named materials, quality groups, hierarchy views) hands
  // over a new array of the same objects.
  for (const transform of [null, (list) => list.map((object) => object), (list) => list.slice()]) {
    reads.n = 0;
    const next = batches(build(api, state, transform));
    assert.ok(reads.n <= 2, `an idle frame read ${reads.n} agents' pose records`);
    for (const name of ["fans", "players"]) {
      assert.equal(next[name].record, first[name].record, "the batch record is retained");
      assert.equal(next[name].revision, first[name].revision, "and its revision stands");
    }
  }
});

test("a touched agent re-walks only its own batch, and its pose reaches the record", async () => {
  const { api, state, reads, groups } = await crowdScene(3000, 22);
  const first = batches(build(api, state));
  const skin = groups.players[5]._crowdSkin;
  skin.rows.set([3, 4, .25]);
  skin.rev += 1;
  api.sceneCrowdBatchTouch(groups.players[5]);
  reads.n = 0;
  const next = batches(build(api, state));
  assert.ok(reads.n >= 22 && reads.n <= 24, `the frame read ${reads.n} pose records, want the 22 players`);
  assert.equal(next.fans.revision, first.fans.revision, "the fans did not change");
  assert.equal(next.players.revision, first.players.revision + 1, "the players changed once");
  assert.deepEqual(Array.from(next.players.record.crowdPoses.subarray(15, 18)), [3, 4, .25]);
  reads.n = 0;
  build(api, state);
  assert.ok(reads.n <= 2, "the touch is spent");
});

test("a table write or a touch on an agent that left its batch makes the next frame walk every agent", async () => {
  const { api, state, reads, groups } = await crowdScene(500, 22);
  build(api, state);
  // Replacing a record in place in the table keeps its position.
  const original = groups.fans[7], replacement = Object.assign({}, original);
  countedField(replacement, "_crowdSkin", Object.assign({}, original._crowdSkin, { group: null, rev: 0 }), reads);
  state.objects.set(replacement.id, replacement);
  reads.n = 0;
  let next = batches(build(api, state));
  assert.ok(reads.n >= 522, "a table write walks every agent");
  assert.equal(next.fans.members[7], replacement);
  // A hidden agent holds no slot, so a touch on it is untracked.
  state.objects.set(groups.players[2].id, Object.assign(Object.create(Object.getPrototypeOf(groups.players[2])), groups.players[2], { visible: false }));
  build(api, state);
  api.sceneCrowdBatchTouch(state.objects.get(groups.players[2].id));
  reads.n = 0;
  next = batches(build(api, state));
  assert.ok(reads.n >= 522, "an untracked touch walks every agent");
  assert.equal(next.players.count, 21);
});

function ball(api: any, F32: Float32ArrayConstructor, id: string, x: number) {
  const vertices = cubeVertices(F32);
  return api.normalizeSceneObject({ id, kind: "mesh", vertices, materialKind: "standard", color: "#ffffff", pickable: false, x }, 0);
}

function plainRecords(bundle: { meshObjects: { _crowdBatch?: boolean }[] }) {
  return JSON.parse(JSON.stringify(bundle.meshObjects.filter((record) => record._crowdBatch !== true)));
}

test("scene material object scans reuse a cleared scratch array without stale slots", async () => {
  const { api, F32, state, groups } = await crowdScene(24, 2);
  // Remove the two factory demo objects so this scan contains only the 24 fans, 2 players, and ball.
  state.objects.clear();
  for (const agent of groups.fans.concat(groups.players)) state.objects.set(agent.id, agent);
  state.objects.set("ball", ball(api, F32, "ball", 0));
  const scratch: any[] = [];
  const older = api.sceneStateObjectsWithMaterials(state);
  const olderIDs = Array.from(older, (object: any) => object.id);
  assert.notEqual(older, api.sceneStateObjectsWithMaterials(state), "the default always returns a fresh array");

  const mountBuild = () => {
    let ids: string[] = [];
    const bundle = build(api, state, () => {
      const objects = api.sceneStateObjectsWithMaterials(state, scratch);
      assert.equal(objects, scratch);
      ids = Array.from(objects, (object: any) => object.id);
      return objects;
    });
    scratch.fill(null);
    return { bundle, ids };
  };
  const assertCrowdIDs = (bundle: any, fanIDs: string[]) => {
    const found = batches(bundle);
    assert.deepEqual(Array.from(found.fans.members, (member: any) => member.id), fanIDs);
    assert.deepEqual(Array.from(found.players.members, (member: any) => member.id), groups.players.map((member: any) => member.id));
    assert.deepEqual(Array.from(bundle.meshObjects.filter((record: any) => record._crowdBatch !== true), (record: any) => record.id), ["ball"]);
  };

  const initial = mountBuild();
  assert.deepEqual(initial.ids, olderIDs);
  assert.equal(initial.ids.length, 27);
  assert.equal(scratch.length, 27);
  assertCrowdIDs(initial.bundle, groups.fans.map((member: any) => member.id));

  const originalBall = state.objects.get("ball");
  state.objects.set("ball", ball(api, F32, "ball", 5));
  const replaced = mountBuild();
  assert.deepEqual(replaced.ids, olderIDs, "replacing a value keeps its table position");
  assert.equal(scratch.length, 27);
  assert.equal(older[26], originalBall, "the older default snapshot keeps its original contents");
  assertCrowdIDs(replaced.bundle, groups.fans.map((member: any) => member.id));
  assert.equal(replaced.bundle.meshObjects.find((record: any) => record.id === "ball").modelMatrix[12], 5);

  state.objects.delete(groups.fans[0].id);
  const deleted = mountBuild();
  assert.deepEqual(deleted.ids, olderIDs.slice(1), "deletion keeps the remaining table order");
  assert.equal(deleted.ids.length, 26);
  assert.equal(scratch.length, 26, "the reused array shrinks instead of retaining a stale slot");
  assertCrowdIDs(deleted.bundle, groups.fans.slice(1).map((member: any) => member.id));
  assert.deepEqual(Array.from(older, (object: any) => object.id), olderIDs, "later builds do not alter the default snapshot");

  const named = api.createSceneState({ scene: { materials: [{ id: "m", color: "#113355" }], objects: [{ id: "box", kind: "box", material: "m" }] } });
  named.objects = new Map(named.objects);
  const table = named.objects, tableValue = table.get("box"), tableColor = tableValue.color, namedScratch: any[] = [];
  const reused = api.sceneStateObjectsWithMaterials(named, namedScratch);
  const fresh = api.sceneStateObjectsWithMaterials(named);
  assert.equal(reused, namedScratch);
  assert.notEqual(reused, fresh);
  assert.equal(reused.length, 1);
  assert.equal(fresh.length, 1);
  assert.equal(reused[0].id, "box");
  assert.equal(reused[0].kind, fresh[0].kind);
  assert.deepEqual(reused[0].material, fresh[0].material);
  assert.equal(reused[0].color, fresh[0].color);
  assert.equal(table, named.objects);
  assert.equal(table.size, 1);
  assert.equal(table.get("box"), tableValue, "the plain Map table remains unchanged");
  assert.equal(tableValue.color, tableColor, "material resolution does not mutate the table value");
});

test("patching ordinary objects between frames keeps the crowd's walk and the same bundle", async () => {
  const { api, F32, state, reads } = await crowdScene(500, 22);
  state.objects.set("ball", ball(api, F32, "ball", 0));
  state.objects.set("flag", ball(api, F32, "flag", 5));
  const first = batches(build(api, state));
  for (let frame = 1; frame <= 4; frame++) {
    // A scene write replaces the record, so the list holds a new object.
    state.objects.set("ball", ball(api, F32, "ball", frame));
    reads.n = 0;
    const bundle = build(api, state);
    const next = batches(bundle);
    assert.ok(reads.n <= 2, `frame ${frame}: a patched ball made the crowd read ${reads.n} agents' pose records`);
    for (const name of ["fans", "players"]) {
      assert.equal(next[name].record, first[name].record, "the batch record is retained");
      assert.equal(next[name].revision, first[name].revision, "and its revision stands");
    }
    // The bundle is the one a full walk builds. A second scene with the same
    // objects has no earlier walk to reuse.
    const reference = api.createSceneState({});
    for (const [key, object] of state.objects) reference.objects.set(key, object);
    const expected = build(api, reference);
    assert.deepEqual(plainRecords(bundle), plainRecords(expected));
    assert.equal(bundle.meshObjects.find((record: { id: string }) => record.id === "ball").modelMatrix[12], frame);
    // The shared groups were walked by the reference scene; the next frame of
    // this scene must see that and walk again, or stay correct either way.
    assert.deepEqual(Object.keys(batches(build(api, state))).sort(), ["fans", "players"]);
  }
});

test("an agent that arrives where an ordinary object stood walks the crowd in full", async () => {
  const fixture = await sceneAPI();
  const { api, F32 } = fixture;
  const state = api.createSceneState({}), reads = { n: 0 }, vertices = cubeVertices(F32);
  for (const agent of crowd(fixture, "fans", 300, reads, vertices)) state.objects.set(agent.id, agent);
  state.objects.set("ball", ball(api, F32, "ball", 0));
  build(api, state);
  const recruit = crowd(fixture, "fans", 1, reads, vertices)[0];
  recruit.id = "fans/agent-new/0";
  state.objects.delete("ball");
  state.objects.set("ball", recruit);
  reads.n = 0;
  const next = batches(build(api, state));
  assert.ok(reads.n >= 301, "an arriving agent walks every agent");
  assert.equal(next.fans.count, 301);
  assert.equal(next.fans.members[300], recruit);
});

test("a patched object keeps its material profile and a color patch still reaches the bundle", async () => {
  const { api, F32, state } = await crowdScene(10, 0);
  const SET_TRANSFORM = 2, SET_MATERIAL = 3;
  state.objects.set("ball", ball(api, F32, "ball", 0));
  const colorOf = (bundle: any) => bundle.materials[bundle.meshObjects.find((record: { id: string }) => record.id === "ball").materialIndex].color;
  assert.equal(colorOf(build(api, state)), "#ffffff");
  for (let frame = 1; frame <= 3; frame++) {
    api.applySceneCommands(state, [{ kind: SET_TRANSFORM, objectId: "ball", data: { x: frame } }]);
    assert.equal(colorOf(build(api, state)), "#ffffff", "a move leaves the material alone");
  }
  api.applySceneCommands(state, [{ kind: SET_MATERIAL, objectId: "ball", data: { color: "#102030" } }]);
  assert.equal(colorOf(build(api, state)), "#102030", "a color patch is not hidden by the carried profile");
  api.applySceneCommands(state, [{ kind: SET_MATERIAL, objectId: "ball", data: { roughness: 0.25 } }]);
  const bundle = build(api, state);
  assert.equal(bundle.materials[bundle.meshObjects.find((record: { id: string }) => record.id === "ball").materialIndex].roughness, 0.25);
});

test("two scenes whose batches share a group each draw their own agents", async () => {
  const fixture = await sceneAPI();
  const { api, F32 } = fixture;
  const vertices = cubeVertices(F32), reads = { n: 0 };
  const scenes = [0, 1].map(() => {
    const state = api.createSceneState({});
    const agents = crowd(fixture, "fans", 40, reads, vertices);
    for (const agent of agents) state.objects.set(agent.id, agent);
    return { state, agents: new Set(agents) };
  });
  const records = new Set();
  for (let frame = 0; frame < 4; frame++) {
    for (const scene of scenes) {
      const { fans } = batches(build(api, scene.state));
      records.add(fans.record);
      assert.equal(fans.count, 40);
      assert.ok(fans.members.every((member) => scene.agents.has(member)), `frame ${frame}: a batch drew another scene's agents`);
    }
  }
  assert.equal(records.size, 1, "the scenes share one group, so its last walk is not always this scene's");
});

test("a batch whose pose records the hierarchy derives is re-walked every frame, and only that batch", async () => {
  const { api, F32, state, reads } = await crowdScene(2000, 0);
  // hierarchy.ts marks the pose record of each agent view it builds this way.
  const riders = crowd({ api, F32 }, "riders", 12, reads);
  for (const rider of riders) { rider._crowdSkin.derived = true; state.objects.set(rider.id, rider); }
  const first = batches(build(api, state));
  for (let frame = 0; frame < 2; frame++) {
    reads.n = 0;
    const next = batches(build(api, state));
    assert.ok(reads.n >= 12 && reads.n <= 14, `the frame read ${reads.n} pose records, want the 12 riders`);
    assert.equal(next.fans.revision, first.fans.revision);
  }
  riders[4]._crowdSkin.rev += 1; // a view's pose changes without a touch
  assert.equal(batches(build(api, state)).riders.revision, first.riders.revision + 1);
});

// ---- Crowd cull split --------------------------------------------------------
// With GPU-driven crowds the crowd frustum culls are encoded on a command
// encoder of their own ("gosx-crowd-cull"), and that encoder is submitted before
// the frame's ("gosx-frame"), so the frame's GPU timer does not count them.

async function cullSplitHarness() {
  const log = { encoders: [], events: [] };
  const h = await createBoardWebGPUHarness({
    fresh: true,
    fakeDeviceOptions: { renderBundles: true },
    configureDevice(device) {
      // hold(pattern) makes validation of a render pipeline whose label matches settle on a later
      // turn, so that pipeline is not ready within the frame that made it. Other pipelines stay ready.
      let held = null, heldNext = false;
      const createRenderPipeline = device.createRenderPipeline, popErrorScope = device.popErrorScope;
      log.hold = (pattern) => { held = pattern; };
      device.createRenderPipeline = function(descriptor) {
        if (held && held.test(descriptor.label || "")) heldNext = true;
        return createRenderPipeline.apply(this, arguments);
      };
      device.popErrorScope = function() {
        if (!heldNext) return popErrorScope.apply(this, arguments);
        heldNext = false;
        return Promise.resolve(null);
      };
      const create = device.createCommandEncoder;
      device.createCommandEncoder = function(descriptor) {
        const encoder = create.apply(this, arguments);
        const record = { label: descriptor && descriptor.label, passes: [], finished: false };
        log.encoders.push(record);
        const beginComputePass = encoder.beginComputePass;
        encoder.beginComputePass = function(passDescriptor) {
          record.passes.push(passDescriptor && passDescriptor.label);
          return beginComputePass.apply(this, arguments);
        };
        const finish = encoder.finish;
        encoder.finish = function() {
          const buffer = Object.assign({}, finish.apply(this, arguments), { encoder: record });
          record.finished = true;
          return buffer;
        };
        return encoder;
      };
      const submit = device.queue.submit;
      device.queue.submit = function(buffers) {
        for (const buffer of buffers) log.events.push({ label: buffer.encoder && buffer.encoder.label, record: buffer.encoder });
        return submit.apply(this, arguments);
      };
    },
  });
  const F32 = vm.runInContext("Float32Array", h.env.context);
  const api = h.env.context.__gosx_scene3d_api;
  h.canvas.width = 64;
  h.canvas.height = 64;
  const atlas = { id: "split-atlas", width: 4, height: 8, data: new F32(4 * 8 * 4), clips: new Map([["Run", { start: 1, segments: 6, duration: 1 }]]), missingClips: new Set() };
  const positions = [-0.2, 0, 0.2, 0.2, 0, 0.2, 0, 0.6, 0, 0.2, 0, 0.2, 0.2, 0, -0.2, 0, 0.6, 0];
  const count = positions.length / 3;
  const vertices = { count, immutable: true, revision: 0, positions: new F32(positions), normals: new F32(count * 3).fill(0.5), uvs: new F32(count * 2),
    tangents: new F32(count * 4).map((_v, i) => (i % 4 === 0 || i % 4 === 3 ? 1 : 0)), joints: new F32(count * 4),
    weights: new F32(count * 4).map((_v, i) => (i % 4 === 0 ? 1 : 0)) };
  const bounds = { minX: -0.3, minY: 0, minZ: -0.3, maxX: 0.3, maxY: 1.2, maxZ: 0.3 };
  const agents = [];
  for (let i = 0; i < 20; i++) {
    const agent = api.normalizeSceneObject({ id: "p/a" + i + "/0", kind: "mesh", vertices, materialKind: "standard", color: "#d98c5f", roughness: 0.6 }, i);
    Object.assign(agent, { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
      static: false, skin: null, pickable: true, castShadow: true, receiveShadow: false, depthWrite: true,
      parentMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (i % 10) * 0.5 - 2, 0, -3 - Math.floor(i / 10), 1]) });
    agent.vertices.immutable = true;
    agent.vertices.revision = 0;
    agent._crowdSkin = { atlas, bounds, rows: new F32([i % 6, (i % 6) + 1, 0.5]), poseRows: null, batchID: "p", rev: 0, group: null, parent: "" };
    agents.push(agent);
  }
  h.renderer.prepareCrowdAtlas(atlas);
  const bundle = (gpuDriven) => {
    const out = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 1.2, z: 3, fov: 62, near: 0.05, far: 100 }, agents, [], [], [], [], {}, 0.4, [], [], [], [], [], 0, false,
      { retainedGeometry: true, worldBakedAttributeViews: false, rigidImportedBatches: false, crowdBatches: true });
    out.lights = [];
    if (gpuDriven) out.gpuDriven = { occlusion: false };
    return out;
  };
  let n = 0;
  const frame = async (b) => {
    n += 1;
    const result = h.renderer.render(b, { width: 64, height: 64 }, { nowMS: n * 16, sceneTime: 0.5, active: true });
    await flushAsyncWork();
    await flushAsyncWork();
    return result;
  };
  return { h, log, bundle, frame };
}

// The frames after `from` in log.encoders.
function encodersFrom(log, from) { return log.encoders.slice(from); }

// Index of an encoder's submission among the submits after `from`; -1 when it was never submitted.
function submittedAt(log, from, record) { return log.events.slice(from).findIndex((e) => e.record === record); }

test("GPU-driven crowd culls run on their own encoder, submitted before the frame's", async () => {
  const { h, log, bundle, frame } = await cullSplitHarness();
  try {
    // Pipelines compile asynchronously; draw until a frame encodes the camera cull.
    let from = 0, split = null;
    for (let i = 0; i < 8 && !split; i++) {
      from = log.encoders.length;
      const submits = log.events.length;
      const result = await frame(bundle(true));
      if (result !== "submitted") continue;
      const frames = encodersFrom(log, from);
      const cull = frames.find((e) => e.label === "gosx-crowd-cull" && e.passes.includes("gosx-crowd-cull"));
      const main = frames.find((e) => e.label === "gosx-frame");
      if (cull && main && main.finished) split = { cull, main, submits, frames };
    }
    assert.ok(split, "a frame must encode the crowd cull on a gosx-crowd-cull encoder");
    assert.equal(split.main.passes.includes("gosx-crowd-cull"), false, "the frame encoder holds no crowd cull pass");
    assert.equal(split.frames.filter((e) => e.label === "gosx-crowd-cull").length, 1, "one cull encoder per frame");
    const cullAt = submittedAt(log, split.submits, split.cull), mainAt = submittedAt(log, split.submits, split.main);
    assert.ok(cullAt >= 0, "the cull encoder is submitted");
    assert.ok(mainAt > cullAt, "the cull encoder is submitted before the frame encoder");
  } finally { h.renderer.dispose(); }
});

test("a frame held for pipeline validation still submits the crowd cull encoder first", async () => {
  const { h, log, bundle, frame } = await cullSplitHarness();
  try {
    // Shadow-casting agents under a shadow-casting light need the crowd shadow pipeline, which the
    // crowd makes while it encodes, after the cull encoder exists. Hold its validation, and draw
    // until a frame stops there: the renderer then calls wgpuSubmitPendingFrame.
    // First warm up until the cull kernels are ready, as a running scene does.
    for (let i = 0; i < 6; i++) await frame(bundle(true));
    log.hold(/crowd-shadow/);
    let held = null;
    for (let i = 0; i < 10 && !held; i++) {
      const next = bundle(true);
      next.lights = [{ kind: "directional", directionX: 0.3, directionY: -1, directionZ: -0.4, intensity: 1, castShadow: true, color: "#ffffff", shadowSize: 256 }];
      const from = log.encoders.length, submits = log.events.length;
      const result = await frame(next);
      const frames = encodersFrom(log, from);
      if (result === "pending" && frames.some((e) => e.label === "gosx-crowd-cull")) held = { frames, submits };
    }
    assert.ok(held, "a frame is held for validation after it encoded the crowd cull");
    const cull = held.frames.find((e) => e.label === "gosx-crowd-cull");
    const main = held.frames.find((e) => e.label === "gosx-frame");
    assert.ok(main, "the held frame created its own encoder");
    assert.ok(cull.passes.includes("gosx-crowd-cull"), "the held frame encoded the crowd cull");
    assert.equal(main.passes.includes("gosx-crowd-cull"), false, "the frame encoder holds no crowd cull pass");
    const cullAt = submittedAt(log, held.submits, cull), mainAt = submittedAt(log, held.submits, main);
    assert.ok(cullAt >= 0, "the held frame submits the cull encoder");
    assert.ok(mainAt > cullAt, "the cull encoder is submitted before the held frame's encoder");
  } finally { h.renderer.dispose(); }
});

test("a scene without GPU-driven crowds creates no crowd cull encoder", async () => {
  const { h, log, bundle, frame } = await cullSplitHarness();
  try {
    for (let i = 0; i < 6; i++) await frame(bundle(false));
    assert.ok(log.encoders.some((e) => e.label === "gosx-frame"), "frames were encoded");
    assert.equal(log.encoders.some((e) => e.label === "gosx-crowd-cull"), false);
    assert.equal(log.encoders.some((e) => e.passes.includes("gosx-crowd-cull")), false);
  } finally { h.renderer.dispose(); }
});
