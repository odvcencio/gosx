// @ts-nocheck
// Exact pose skipping and batched feedback: repeated identical input keeps the
// last pose, any change re-poses, and the kept pose equals a full evaluation.
// (helpers copied from scene3d-animation-graph.test.mts)
// Animation graph chunk (GSA1 frames from motion/animgraph): decoding, layer
// blending with masks and additive layers, root motion, IK, humanoid bone
// mapping, retargeting, and the dispatch path through the mount's clip-frame
// hook. Expected values are derived by hand in comments, not by calling the
// code under test.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const transpile = (source) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const read = (...parts) => fs.readFileSync(path.join(here, ...parts), "utf8");

function loadChunk(extra = {}) {
  const sandbox = { console: { warn() {}, error() {}, log() {} }, TextDecoder, performance, ...extra };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.document = { getElementById: () => null };
  const context = vm.createContext(sandbox);
  const source = [
    read("bootstrap-src", "26n-feature-scene3d-animation-graph-prefix.ts"),
    read("..", "runtime", "scene3d", "animation-rig.ts"),
    read("..", "runtime", "scene3d", "ik.ts"),
    read("..", "runtime", "scene3d", "animation-graph.ts"),
    // Test-only: the end-aim step is not part of the chunk's public API.
    "window.__gosx_test_ikAimEnd = ikAimEnd;",
    read("bootstrap-src", "26n-feature-scene3d-animation-graph-suffix.ts"),
  ].join("\n");
  vm.runInContext(transpile(source), context, { filename: "bootstrap-feature-scene3d-animation-graph.js" });
  return { sandbox, context, api: sandbox.__gosx_scene3d_animation_graph_api, aimEnd: sandbox.__gosx_test_ikAimEnd };
}

// --- GSA1 encoder mirroring motion/animgraph.FrameEncoder ---------------------
function encodeFrame(models) {
  const names = [];
  for (const m of models) for (const l of m.layers || []) for (const s of l.samples) if (!names.includes(s.name)) names.push(s.name);
  const bytes = [];
  const u8 = (v) => bytes.push(v & 255);
  const u16 = (v) => { u8(v); u8(v >> 8); };
  const u32 = (v) => { u16(v & 0xffff); u16(v >>> 16); };
  const f32 = (v) => { const b = new Uint8Array(new Float32Array([v]).buffer); for (const x of b) u8(x); };
  const str = (s) => { const b = Buffer.from(s, "utf8"); u16(b.length); for (const x of b) u8(x); };
  for (const c of "GSA2") u8(c.charCodeAt(0));
  u16(names.length); names.forEach(str);
  u16(models.length);
  for (const m of models) {
    // root: [x, y, z, yaw] sets flag bit 2; hold (placement only) sets bit 3
    // and ends the model's entry after the root.
    str(m.id); u32(m.rigHash || 0); f32(m.dt || 0); u8((m.detail || 0) | (m.root ? 4 : 0) | (m.hold ? 8 : 0));
    if (m.root) m.root.forEach(f32);
    if (m.hold) continue;
    u8((m.layers || []).length);
    for (const l of m.layers || []) {
      f32(l.weight); u8(l.samples.length);
      for (const s of l.samples) { u16(names.indexOf(s.name)); f32(s.time); f32(s.weight); u8(s.loop ? 1 : 0); }
    }
    u8((m.ik || []).length);
    for (const k of m.ik || []) {
      const flags = k.rawFlags ?? ((k.target ? 1 : 0) | (k.pole ? 2 : 0) | (k.ground ? 4 : 0) | (k.bone ? 8 : 0) | (k.aim ? 16 : 0));
      u8(k.chain); u8(flags); f32(k.weight);
      if (k.target) k.target.forEach(f32);
      if (k.pole) k.pole.forEach(f32);
      if (k.ground) { f32(k.ground.height); (k.ground.normal || [0, 1, 0]).forEach(f32); }
      if (k.bone) { u16(k.bone.model); u8(k.bone.index); (k.bone.offset || [0, 0, 0]).forEach(f32); }
      if (k.aim) { k.aim.normal.forEach(f32); f32(k.aim.weight); }
    }
    u8((m.look || []).length);
    for (const k of m.look || []) { u8(k.chain); f32(k.weight); k.target.forEach(f32); }
  }
  return Uint8Array.from(bytes);
}

// --- A small humanoid: hips at y=1, legs of two 0.45 m bones, feet at y=0.1 --
// Names are Mixamo style without the prefix (as Meshy exports them).
//   0 Armature            (scene root)
//   1 Hips      (0,1,0)
//   2 LeftUpLeg (0.1,0,0)   3 LeftLeg (0,-0.45,0.03)   4 LeftFoot (0,-0.45,-0.03)
//   5 RightUpLeg(-0.1,0,0)  6 RightLeg(0,-0.45,0.03)   7 RightFoot(0,-0.45,-0.03)
//   8 Spine     (0,0.1,0)   9 Head (0,0.5,0)   10 LeftEye (under Head)
//   11 Spine_twist (unmapped leaf under Spine)   12 LeftToeBase (under LeftFoot)
// The knees sit 3 cm forward, so each leg has a bend plane.
function humanoid() {
  const nodes = [
    { name: "Armature", children: [1] },
    { name: "Hips", translation: [0, 1, 0], children: [2, 5, 8] },
    { name: "LeftUpLeg", translation: [0.1, 0, 0], children: [3] },
    { name: "LeftLeg", translation: [0, -0.45, 0.03], children: [4] },
    { name: "LeftFoot", translation: [0, -0.45, -0.03] },
    { name: "RightUpLeg", translation: [-0.1, 0, 0], children: [6] },
    { name: "RightLeg", translation: [0, -0.45, 0.03], children: [7] },
    { name: "RightFoot", translation: [0, -0.45, -0.03] },
    { name: "Spine", translation: [0, 0.1, 0], children: [9, 11] },
    { name: "Head", translation: [0, 0.5, 0], children: [10] },
    { name: "LeftEye", translation: [0.03, 0.1, 0.08] },
    { name: "Spine_twist", translation: [0, 0.2, 0] },
  ];
  nodes[4].children = [12];
  nodes.push({ name: "LeftToeBase", translation: [0, -0.05, 0.12] });
  const joints = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const skins = [{ joints, inverseBindMatrices: new Float32Array(joints.length * 16).map((_, i) => (i % 16 % 5 === 0 ? 1 : 0)) }];
  return { nodes, skins };
}

const s45 = Math.sin(Math.PI / 8), c45 = Math.cos(Math.PI / 8); // half-angle of 45 degrees
// Clips: "Bob" moves the hips (0,1,0) -> (2,1.2,3) over 1 s and turns the
// spine 0 -> 45 degrees about Y; "Lean" turns the spine 45 degrees about X.
function clips() {
  return [
    { name: "Rig|Bob", duration: 1, channels: [
      { targetNode: 1, property: "translation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 1, 0, 2, 1.2, 3]) },
      { targetNode: 8, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, 0, s45, 0, c45]) },
    ] },
    { name: "Lean", duration: 1, channels: [
      { targetNode: 8, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, s45, 0, 0, c45]) },
    ] },
    // Detail joints: the eye, the twist bone and the toe turn 45 degrees
    // about X; the spine slides 0.2 forward (a non-root translation).
    { name: "Detail", duration: 1, channels: [10, 11, 12].map((node) => (
      { targetNode: node, property: "rotation", interpolation: "STEP", times: new Float32Array([0]), values: new Float32Array([s45, 0, 0, c45]) }
    )).concat([{ targetNode: 8, property: "translation", interpolation: "STEP", times: new Float32Array([0]), values: new Float32Array([0, 0.1, 0.2]) }]) },
  ];
}

const RIG = {
  v: 1, humanoid: "auto", bones: {},
  masks: [{ name: "upper", include: ["spine"], exclude: [], weights: {} }],
  layers: [{ name: "base", mask: -1, additive: false, refClip: "", refTime: 0 }, { name: "lean", mask: 0, additive: true, refClip: "", refTime: 0 }],
  ik: [
    { name: "leftFoot", root: "leftUpperLeg", mid: "leftLowerLeg", end: "leftFoot", foot: true, align: true },
    { name: "rightFoot", root: "rightUpperLeg", mid: "rightLowerLeg", end: "rightFoot", foot: true, align: false },
  ],
  lookAt: [{ name: "head", bones: ["spine", "head"], weights: [0.5, 0.5], axis: [0, 0, 1], pivot: "", maxAngle: 1.2 }],
  pelvis: { bone: "hips", maxDrop: 0.4 }, sources: [],
};

function setup(api, frameModel, { rig = RIG, record: overrides = {} } = {}) {
  const { nodes, skins } = humanoid();
  const record = { id: "hero", nodes, rootNodes: [0], skins, model: {}, rootTransform: null, ...overrides };
  api.defineRig(7, JSON.stringify(rig));
  const m = api.createModel(record, clips());
  const state = {};
  const holder = api.holder(state, "hero");
  const decode = api.createDecoder();
  const frame = decode(encodeFrame([{ id: "hero", rigHash: 7, ...frameModel }]));
  holder.data = api.copyModel(holder.data, frame.models[0]);
  holder.serial++;
  return { m, holder, record, decode, step(next) { holder.data = api.copyModel(holder.data, decode(encodeFrame([{ id: "hero", rigHash: 7, ...next }])).models[0]); holder.serial++; api.evaluate(m, holder); } };
}

const pos = (m, node) => [m.world[node * 16 + 12], m.world[node * 16 + 13], m.world[node * 16 + 14]];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
function near(actual, expected, tol, label) {
  const a = Array.isArray(actual) || ArrayBuffer.isView(actual) ? Array.from(actual) : [actual];
  const e = Array.isArray(expected) ? expected : [expected];
  assert.equal(a.length, e.length, label);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - e[i]) <= tol, `${label}[${i}]: ${a[i]} vs ${e[i]}`);
}

const base = (samples, extra = {}) => ({ layers: [{ weight: 1, samples }], ...extra });

// --- sampled-clip helpers (from scene3d-clip-frame.test.mts) ---
function animationContextSampled() {
  const sandbox = { console: { warn() {}, error() {}, log() {} }, Math, JSON, Number, Object, Array, Map, Set, WeakMap, Float32Array, Float64Array, isFinite };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(read("bootstrap-src", "11-scene-math.ts"), context, { filename: "11-scene-math.ts" });
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "animation.ts")), context, { filename: "animation.ts" });
  return { sandbox, context, api: sandbox.__gosx_scene3d_animation_api };
}

// Rig: node 0 "Armature" (scene root) > node 1 "hips" (joint 0, bind y = 1) >
// node 2 "arm" (joint 1, bind x = 1). Bind world: hips (0,1,0), arm (1,1,0).
// Inverse bind matrices are translations by minus those positions.
function rig() {
  const nodes = [
    { translation: [0, 0, 0], children: [1] },
    { translation: [0, 1, 0], children: [2] },
    { translation: [1, 0, 0] },
  ];
  const ibm = new Float32Array(32);
  ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1], 0);
  ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, -1, 0, 1], 16);
  const skins = [{ joints: [1, 2], inverseBindMatrices: ibm }];
  const s = Math.SQRT1_2; // sin(45 deg) = cos(45 deg)
  const clips = () => [
    { // index 0: hips travel (0,1,0) -> (5,2,5) -> (0,1,0); arm rotates 0 -> 90 deg about Z
      name: "walk", duration: 2, channels: [
        { targetNode: 1, property: "translation", interpolation: "LINEAR", times: new Float32Array([0, 1, 2]), values: new Float32Array([0, 1, 0, 5, 2, 5, 0, 1, 0]) },
        { targetNode: 2, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 2]), values: new Float32Array([0, 0, 0, 1, 0, 0, 1 * s, s]) },
      ],
    },
    { // index 1: STEP, arm y offset 0 -> 3 -> 0 with a key exactly at t=1
      name: "pop", duration: 2, channels: [
        { targetNode: 2, property: "translation", interpolation: "STEP", times: new Float32Array([0, 1, 2]), values: new Float32Array([1, 0, 0, 1, 3, 0, 1, 0, 0]) },
      ],
    },
  ];
  return { nodes, skins, clips };
}

function pose(api, options = {}) {
  const { nodes, skins, clips } = rig();
  const sampler = api.createClipSampler(clips(), { nodes, skins, rootNodes: [0], ...options });
  const output = new Map();
  const skin = { joints: skins[0].joints, inverseBindMatrices: skins[0].inverseBindMatrices };
  return {
    sampler,
    at(layers) {
      output.clear();
      sampler.sample(layers, layers.length, output);
      const world = api.buildNodeTransforms(nodes, output, null, [0]);
      return Float32Array.from(api.computeJointMatrices(skin, world));
    },
  };
}

const layer = (clip, time, weight = 1, loop = false) => typeof clip === "string"
  ? { name: clip, index: 0, time, weight, loop }
  : { name: "", index: clip, time, weight, loop };
function poseFixture(options = {}) {
  const { api, context } = animationContextSampled();
  const { nodes, skins, clips } = rig();
  const clipList = clips();
  const skin = { joints: skins[0].joints, inverseBindMatrices: skins[0].inverseBindMatrices };
  const record = { rootNodes: [0], skins: [skin], rootTransform: options.root || null, sampledLayers: [], sampledLayerCount: 0 };
  const sampler = api.createClipSampler(clipList, { nodes, skins: [skin], rootNodes: [0], rootMotion: options.rootMotion === true });
  return { api, context, nodes, skin, record, sampler };
}

test("a repeated pose is skipped and equals a fresh evaluation, and any input change re-poses", () => {
  const rootA = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, -1, 2, 1]);
  const f = poseFixture({ root: rootA });
  const fresh = (layers) => {
    const g = poseFixture({ root: Float32Array.from(f.record.rootTransform || []).length ? Float32Array.from(f.record.rootTransform) : null });
    g.record.jointScales = f.record.jointScales ? Float64Array.from(f.record.jointScales) : undefined;
    g.record.sampledLayers = layers; g.record.sampledLayerCount = layers.length;
    assert.equal(g.sampler.pose(g.record), true);
    return Array.from(g.skin.jointMatrices);
  };
  let skipped = 0;
  const poseNow = (layers) => {
    f.record.sampledLayers = layers; f.record.sampledLayerCount = layers.length;
    const before = f.skin.jointMatrices;
    const snapshot = before ? Float32Array.from(before) : null;
    assert.equal(f.sampler.pose(f.record), true);
    if (snapshot && f.skin.jointMatrices === before && Array.from(snapshot).every((v, i) => v === before[i])) skipped++;
    assert.deepEqual(Array.from(f.skin.jointMatrices), fresh(layers));
  };
  const walk = (t, w = 1) => [layer("walk", t, w, true)];
  poseNow(walk(0.5));
  poseNow(walk(0.5));
  poseNow(walk(0.75)); // time changed
  poseNow(walk(0.75, 0.5)); // weight changed
  poseNow([layer("walk", 0.75, 0.5, false)]); // loop flag changed
  poseNow([layer("pop", 0.75, 0.5, false)]); // clip changed
  poseNow([layer("pop", 0.75, 0.5, false), layer("walk", 1, 0, true)]); // a zero-weight layer added
  poseNow([layer("pop", 0.75, 0.5, false), layer("walk", 2, 0, true)]); // its time moves: still no effect
  f.record.rootTransform[12] = 9; // placement changed in place
  poseNow([layer("pop", 0.75, 0.5, false), layer("walk", 2, 0, true)]);
  f.record.jointScales = Float64Array.from([1, 2, 1]); // joint scales changed
  poseNow([layer("pop", 0.75, 0.5, false), layer("walk", 2, 0, true)]);
  f.record.jointScales[1] = 3; // changed in place
  poseNow([layer("pop", 0.75, 0.5, false), layer("walk", 2, 0, true)]);
  assert.ok(skipped >= 3, "identical inputs reuse the buffer (" + skipped + " skips)");
  // A poisoned buffer proves the skip: the repeat leaves it as it was, and a
  // changed input rewrites it.
  const same = walk(1.5);
  poseNow(same);
  f.skin.jointMatrices[0] = NaN;
  f.record.sampledLayers = same;
  assert.equal(f.sampler.pose(f.record), true);
  assert.ok(Number.isNaN(f.skin.jointMatrices[0]), "identical inputs do not sample");
  f.record.sampledLayers = walk(1.6);
  assert.equal(f.sampler.pose(f.record), true);
  assert.ok(!Number.isNaN(f.skin.jointMatrices[0]), "a changed time samples again");
  // Another writer to the shared buffer invalidates the reuse.
  const layers = walk(1.25);
  poseNow(layers);
  f.api.computeJointMatrices(f.skin, new Map()); // overwrites _jointMatricesBuffer with the bind pose
  poseNow(layers);
});

test("a repeated frame for a settled model keeps its pose without evaluating, and equals a full evaluation", () => {
  const { sandbox, api } = loadChunk();
  sandbox.__gosx_scene3d_animation_api = {
    configureSampledRecord() {},
    applyClipFrame() { return { applied: true, pending: false }; },
  };
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "command-runtime.ts")), vm.createContext(sandbox));
  const { nodes, skins } = humanoid();
  const root = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 3, 1]);
  const record = { id: "hero", nodes, rootNodes: [0], skins, model: {}, rootTransform: root, poseDirty: false, __animGraphClips: clips(), clipSampler: { pose() { return true; }, sample(_l, _c, out) { return out; } } };
  const state = { _modelSkins: [record] };
  let posed = 0;
  const handle = {
    __gosxScene3DCommandReady: true,
    applyCommands() {},
    applyClipFrame(models) {
      return sandbox.__gosx_scene3d_command_bridge.applyMountedClipFrame(state, models, sandbox.__gosx_scene3d_animation_api, (rec) => { posed++; rec.clipSampler.pose(rec); }, () => {}, handle);
    },
  };
  sandbox.__gosx.engines = new Map([["scene", { handle }]]);
  const send = (time, weight = 1) => sandbox.__gosx.scene3d.dispatchAnimationFrame("scene", encodeFrame([{ id: "hero", rigHash: 0, dt: 1 / 60, ...base([{ name: "Bob", time, weight }]) }]));
  const holder = () => state._animGraphHolders.get("hero");
  const bits = () => Array.from(skins[0].jointMatrices);
  // What a full evaluation of the held data writes at the current placement.
  const full = () => { api.evaluate(record.clipSampler.model, holder(), true); return bits(); };

  assert.equal(send(0.25).applied, true);
  const serial = holder().serial;
  const first = bits();
  for (let i = 0; i < 3; i++) assert.equal(send(0.25).applied, true);
  assert.equal(holder().serial, serial, "an identical frame keeps the held data");
  assert.deepEqual(bits(), first);
  assert.deepEqual(full(), first, "the kept pose equals a full evaluation");

  send(0.5);
  assert.equal(holder().serial, serial + 1, "a new time evaluates");
  assert.deepEqual(bits(), full());
  const afterTime = holder().serial;
  send(0.5, 0.5);
  assert.equal(holder().serial, afterTime + 1, "a new weight evaluates");
  assert.deepEqual(bits(), full());
  const beforeMove = holder().serial;
  root[12] = 7; // the model moved
  send(0.5, 0.5);
  assert.equal(holder().serial, beforeMove + 1, "a moved model evaluates in full");
  assert.deepEqual(bits(), full());
  send(0.5, 0.5);
  assert.equal(holder().serial, beforeMove + 1, "and settles again at the new place");
  assert.deepEqual(bits(), full());
});

test("dispatch fills a batched feedback buffer that equals the per-model reads", () => {
  const { sandbox } = loadChunk();
  sandbox.__gosx_scene3d_animation_api = {
    configureSampledRecord() {},
    applyClipFrame() { return { applied: true, pending: false }; },
  };
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "command-runtime.ts")), vm.createContext(sandbox));
  const records = ["a", "b", "c"].map((id) => {
    const { nodes, skins } = humanoid();
    return { id, nodes, rootNodes: [0], skins, model: {}, rootTransform: null, poseDirty: false, __animGraphClips: clips(), clipSampler: { pose() { return true; }, sample(_l, _c, out) { return out; } } };
  });
  const state = { _modelSkins: records };
  const handle = {
    __gosxScene3DCommandReady: true,
    applyCommands() {},
    applyClipFrame(models) {
      return sandbox.__gosx_scene3d_command_bridge.applyMountedClipFrame(state, models, sandbox.__gosx_scene3d_animation_api, (rec) => { rec.clipSampler.pose(rec); }, () => {}, handle);
    },
  };
  sandbox.__gosx.engines = new Map([["scene", { handle }]]);
  const scene3d = sandbox.__gosx.scene3d;
  scene3d.defineAnimationRig(7, JSON.stringify(RIG));
  // a and c have the rig (feedback carries IK and look-at records); b has none.
  const bytes = encodeFrame([
    { id: "a", rigHash: 7, ...base([{ name: "Bob", time: 0.5, weight: 1 }], { ik: [{ chain: 0, weight: 1, ground: { height: 0.2 } }] }) },
    { id: "b", rigHash: 0, ...base([{ name: "Bob", time: 0.25, weight: 1 }]) },
    { id: "c", rigHash: 7, ...base([{ name: "Bob", time: 0.75, weight: 1 }]) },
  ]);
  const out = new Float64Array(256);
  const result = scene3d.dispatchAnimationFrame("scene", bytes, out);
  assert.equal(result.applied, true);
  assert.deepEqual(Array.from(out.subarray(0, 4)).slice(0, 1).concat(out[2], out[3]), [0, 3, 1], "status, model count, version");
  let at = 4;
  for (const id of ["a", "b", "c"]) {
    const one = new Float64Array(64);
    const n = scene3d.animationFeedback("scene", id, one);
    assert.equal(out[at++], n, id + " count");
    assert.deepEqual(Array.from(out.subarray(at, at + n)), Array.from(one.subarray(0, n)), id + " values");
    at += n;
  }
  assert.equal(out[1], at, "floats used");
  // A buffer that is too small reports what it needs; the batch call fills a larger one.
  const small = new Float64Array(8);
  scene3d.dispatchAnimationFrame("scene", bytes, small);
  assert.equal(small[0], 0);
  assert.equal(small[1], at);
  const big = new Float64Array(small[1]);
  assert.equal(scene3d.animationFeedbackBatch("scene", big), at);
  // The re-sent frame re-evaluated each model, so only the timing values differ.
  const untimed = (buf) => { const copy = Array.from(buf.subarray(0, at)); for (let i = 4; i < at;) { const n = copy[i]; copy[i + n] = 0; i += n + 1; } return copy; };
  assert.deepEqual(untimed(big), untimed(out));
  // A frame the runtime does not apply sets status 1 and reports the reason on the result.
  const rejected = scene3d.dispatchAnimationFrame("scene", encodeFrame([{ id: "nobody", ...base([]) }]), out);
  assert.equal(rejected.applied, false);
  assert.equal(out[0], 1);
  assert.equal(out[3], 1);
});
