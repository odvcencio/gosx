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

type AgChannelSpec = {
  targetID: number; property: string; interpolation: string; componentCount?: number;
  times: number[]; values: number[];
};
type AgBoundChannel = {
  node: number; code: number; interp: number; width: number;
  times: number[]; values: number[]; hint: number; ref: Float64Array;
};
type AgBoundClip = { name: string; duration: number; channels: AgBoundChannel[] };
type AgFakeNode = { name: string; translation?: number[] };
type AgFakeModel = {
  clips: { list: AgBoundClip[]; byName: Map<string, number> };
  n: number; nodes: AgFakeNode[]; record: { poseDirty: boolean }; sourcesRequested: boolean;
};
type AgGltfAsset = { nodes: AgFakeNode[]; skins: unknown[]; animations: { name: string; duration: number; channels: AgChannelSpec[] }[] };
type AgDeferredGltf = {
  promise: Promise<AgGltfAsset>;
  resolve: (asset: AgGltfAsset) => void;
  reject: (reason?: unknown) => void;
};
type AgTestGlobals = {
  __gosx_test_agBindChannel: (channel: AgChannelSpec, nodeCount: number) => AgBoundChannel | null;
  __gosx_test_agBindClips: (clips: unknown[], nodeCount: number, into: { list: AgBoundClip[]; byName: Map<string, number> }) => { list: AgBoundClip[]; byName: Map<string, number> };
  __gosx_test_agEvalChannel: (channel: AgBoundChannel, time: number, out: Float64Array) => void;
  __gosx_test_agAttachSources: (model: AgFakeModel, sources: { src: string }[], targetMap: unknown) => void;
  __gosx_test_rigMapHumanoid: (nodes: AgFakeNode[], skins: unknown[], scheme: string, overrides: unknown) => unknown;
  __gosx_scene3d_gltf_api?: { sceneLoadGLTFModel: (src: string) => Promise<AgGltfAsset> };
};

export function loadChunk(extra = {}) {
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
    // Test-only: bound-channel evaluation and source attachment for the
    // morph-weight width and clip-source ordering regressions below.
    "window.__gosx_test_agBindChannel = agBindChannel;",
    "window.__gosx_test_agBindClips = agBindClips;",
    "window.__gosx_test_agEvalChannel = agEvalChannel;",
    "window.__gosx_test_agAttachSources = agAttachSources;",
    "window.__gosx_test_rigMapHumanoid = rigMapHumanoid;",
    read("bootstrap-src", "26n-feature-scene3d-animation-graph-suffix.ts"),
  ].join("\n");
  vm.runInContext(transpile(source), context, { filename: "bootstrap-feature-scene3d-animation-graph.js" });
  const testGlobals = sandbox as unknown as AgTestGlobals;
  return { sandbox, context, api: sandbox.__gosx_scene3d_animation_graph_api, aimEnd: sandbox.__gosx_test_ikAimEnd,
    agBindChannel: testGlobals.__gosx_test_agBindChannel, agBindClips: testGlobals.__gosx_test_agBindClips, agEvalChannel: testGlobals.__gosx_test_agEvalChannel,
    agAttachSources: testGlobals.__gosx_test_agAttachSources, rigMapHumanoid: testGlobals.__gosx_test_rigMapHumanoid };
}

// --- agBindClips lazy sampled channels -----------------------------------------
test("agBindClips lazy sampled channels", () => {
  const agLazyAssert = (condition: boolean, message: string): void => { assert.ok(condition, message); };
  const { agBindClips } = loadChunk();
  const rotationChannel = (): AgChannelSpec => ({ targetID: 1, property: "rotation", interpolation: "LINEAR", times: [0, 1], values: [0, 0, 0, 1, 0, 0, 0, 1] });
  let lazyReads = 0;
  const lazyClip = { _gosxLazySampledChannels: true, name: "Rig|Flick", duration: 1, get channels() { lazyReads++; return [rotationChannel()]; } };
  const intoA: { list: AgBoundClip[]; byName: Map<string, number> } = { list: [], byName: new Map() };
  const intoB: { list: AgBoundClip[]; byName: Map<string, number> } = { list: [], byName: new Map() };
  const boundA = agBindClips([lazyClip], 2, intoA);
  const boundB = agBindClips([lazyClip], 2, intoB);
  agLazyAssert(boundA === intoA && boundB === intoB, "agBindClips must mutate and return into");
  agLazyAssert(lazyReads === 0, "binding a lazy clip must not read channels");
  agLazyAssert(intoA.byName.get("Rig|Flick") === 0 && intoA.byName.get("Flick") === 0, "lazy clip must register full name and alias");
  agLazyAssert(intoB.byName.get("Rig|Flick") === 0 && intoB.byName.get("Flick") === 0, "second lazy binding must register full name and alias");
  agLazyAssert(lazyReads === 0, "byName alias lookup must not read channels");
  const channelsA = intoA.list[0]!.channels;
  agLazyAssert(lazyReads === 1, "first channels access must read source channels once");
  agLazyAssert(channelsA.length === 1 && channelsA[0]!.node === 1 && channelsA[0]!.code === 1 && channelsA[0]!.width === 4, "lazy rotation channel must bind on demand");
  agLazyAssert(intoA.list[0]!.channels === channelsA && lazyReads === 1, "repeated channels access must be memoized");
  const channelsB = intoB.list[0]!.channels;
  agLazyAssert(lazyReads === 2, "second binding must read source channels once on demand");
  agLazyAssert(intoB.list[0]!.channels === channelsB && lazyReads === 2, "second binding channels access must be memoized");
  agLazyAssert(channelsA !== channelsB && channelsA[0] !== channelsB[0], "bindings must not share channel objects");
  agLazyAssert(channelsA[0]!.times !== channelsB[0]!.times && channelsA[0]!.values !== channelsB[0]!.values && channelsA[0]!.ref !== channelsB[0]!.ref, "bindings must not share channel arrays");
  channelsA[0]!.hint = 1; channelsA[0]!.times[0] = 9; channelsA[0]!.values[0] = 9;
  agLazyAssert(channelsB[0]!.hint === 0 && channelsB[0]!.times[0] === 0 && channelsB[0]!.values[0] === 0, "bound channels and hints must be isolated across bindings");
  let eagerReads = 0;
  const eagerClip = { name: "Plain", duration: 1, get channels() { eagerReads++; return [rotationChannel()]; } };
  const intoEager: { list: AgBoundClip[]; byName: Map<string, number> } = { list: [], byName: new Map() };
  agBindClips([eagerClip], 2, intoEager);
  agLazyAssert(eagerReads === 1, "unmarked clip channels must be read eagerly at bind time");
  const eagerChannels = intoEager.list[0]!.channels;
  agLazyAssert(eagerReads === 1 && eagerChannels.length === 1 && eagerChannels[0]!.code === 1, "unmarked clip must bind eagerly");
  const intoInvalid: { list: AgBoundClip[]; byName: Map<string, number> } = { list: [], byName: new Map() };
  agBindClips([null, { name: "BadChannels", duration: 1, channels: "nope" }, { name: "MissingChannels", duration: 1 }], 2, intoInvalid);
  agLazyAssert(intoInvalid.list.length === 0 && intoInvalid.byName.size === 0, "invalid unmarked clips must be skipped");
});

// --- GSA1 encoder mirroring motion/animgraph.FrameEncoder ---------------------
export function encodeFrame(models) {
  const names: string[] = [];
  for (const m of models) {
    for (const l of m.layers || []) for (const s of l.samples) if (!names.includes(s.name)) names.push(s.name);
    for (const ov of m.overrides || []) if (!names.includes(ov.bone)) names.push(ov.bone);
  }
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
    // root: [x, y, z, yaw] sets flag bit 2; hold (placement only) sets bit 3;
    // overrides set bit 4 (16); springEpoch sets bit 6 (64).
    const hasOv = (m.overrides || []).length > 0;
    const hasSpring = (m.springEpoch || 0) !== 0;
    str(m.id); u32(m.rigHash || 0); f32(m.dt || 0);
    u8((m.detail || 0) | (m.root ? 4 : 0) | (m.hold ? 8 : 0) | (hasOv ? 16 : 0) | (hasSpring ? 64 : 0));
    if (m.root) m.root.forEach(f32);
    if (hasSpring) u32(m.springEpoch);
    if (m.hold) continue;
    u8((m.layers || []).length);
    for (const l of m.layers || []) {
      f32(l.weight); u8(l.samples.length);
      for (const s of l.samples) { u16(names.indexOf(s.name)); f32(s.time); f32(s.weight); u8(s.loop ? 1 : 0); }
    }
    u8((m.ik || []).length);
    for (const k of m.ik || []) {
      const flags = k.rawFlags ?? ((k.target ? 1 : 0) | (k.pole ? 2 : 0) | (k.ground ? 4 : 0) | (k.bone ? 8 : 0) | (k.aim ? 16 : 0) | (k.capsule ? 64 : 0));
      u8(k.chain); u8(flags); f32(k.weight);
      if (k.target) k.target.forEach(f32);
      if (k.pole) k.pole.forEach(f32);
      if (k.ground) { f32(k.ground.height); (k.ground.normal || [0, 1, 0]).forEach(f32); }
      if (k.bone) { u16(k.bone.model); u8(k.bone.index); (k.bone.offset || [0, 0, 0]).forEach(f32); }
      if (k.aim) { k.aim.normal.forEach(f32); f32(k.aim.weight); }
      if (k.capsule) { u8(k.capsule[0]); u8(k.capsule[1]); f32(k.capsule[2]); f32(k.capsule[3]); }
    }
    u8((m.look || []).length);
    for (const k of m.look || []) { u8(k.chain); f32(k.weight); k.target.forEach(f32); }
    if ((m.overrides || []).length > 0) {
      u8(m.overrides.length);
      for (const ov of m.overrides) {
        u16(names.indexOf(ov.bone));
        u8((ov.translation ? 1 : 0) | (ov.rotation ? 2 : 0) | (ov.worldSpace ? 4 : 0));
        f32(ov.weight);
        if (ov.translation) ov.translation.forEach(f32);
        if (ov.rotation) ov.rotation.forEach(f32);
      }
    }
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
export function humanoid() {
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
export function clips() {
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

export const RIG = {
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

test("STEP rotations produce the Go FK child world matrix at every key", () => {
  // Match TestFKStepRotationKeysNormalizeAtKeys in motion/animgraph/fk_test.go.
  const { api } = loadChunk();
  const scale = 1.0001, scaled45 = Math.SQRT1_2 * scale;
  const nodes = [
    { name: "root", translation: [1, 2, 3], children: [1] },
    { name: "tip", translation: [1, 0, 0] },
  ];
  const turn = { name: "turn", duration: 1, channels: [{
    targetNode: 0, property: "rotation", interpolation: "STEP", times: new Float32Array([0, 0.5, 1]),
    values: new Float32Array([0, 0, 0, scale, 0, 0, scaled45, scaled45, 0, 0, scale, 0]),
  }] };
  const id = "step-rotation";
  const m = api.createModel({ id, nodes, rootNodes: [0], skins: [], model: {}, rootTransform: null }, [turn]);
  const holder = api.holder({}, id), decode = api.createDecoder();
  for (const [time, expected] of [
    [0,   [ 1, 0, 0, 0,  0,  1, 0, 0, 0, 0, 1, 0, 2, 2, 3, 1]],
    [0.5, [ 0, 1, 0, 0, -1,  0, 0, 0, 0, 0, 1, 0, 1, 3, 3, 1]],
    [1,   [-1, 0, 0, 0,  0, -1, 0, 0, 0, 0, 1, 0, 0, 2, 3, 1]],
  ] as const) {
    const frame = decode(encodeFrame([{ id, ...base([{ name: turn.name, time, weight: 1, loop: false }]) }]));
    holder.data = api.copyModel(holder.data, frame.models[0]);
    holder.serial++;
    api.evaluate(m, holder);
    near(m.world.subarray(16, 32), expected, 1e-6, `tip world at ${time}s`);
    // The first key has only a w component. Its matrix is identity even
    // when the stored quaternion still carries the extra scale.
    if (time === 0) near(m.r.subarray(0, 4), [0, 0, 0, 1], 1e-6, "root rotation at the first key");
  }
});

test("decoder reads the Go encoder's golden frame", () => {
  const { api } = loadChunk();
  const hex = fs.readFileSync(path.join(here, "..", "..", "motion", "animgraph", "testdata", "frame.golden.hex"), "utf8").trim();
  const frame = api.createDecoder()(Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16))));
  // The Go fixture names "rival" (joint detail 1) first, then "hero".
  assert.equal(frame.count, 2);
  assert.equal(frame.models[0].id, "rival");
  assert.equal(frame.models[0].detail, 1);
  const m = frame.models[1];
  assert.equal(m.id, "hero");
  // dt is the time stepped since the hero was last sent: 15 steps of 1/60 s.
  near(m.dt, 0.25, 1e-7, "dt");
  assert.equal(m.layerCount, 2);
  // speed 2.7 is halfway between Walk (1.4) and Run (4): 0.5 / 0.5.
  assert.equal(m.layers[0].count, 2);
  assert.equal(m.layers[0].samples[0].name, "Walk");
  assert.equal(m.layers[0].samples[1].name, "Run");
  near([m.layers[0].samples[0].weight, m.layers[0].samples[1].weight], [0.5, 0.5], 1e-6, "blend weights");
  assert.equal(m.layers[0].samples[0].loop, true);
  assert.equal(m.layers[1].samples[0].name, "Idle");
  // leftFoot ground (chain 0, flags 4), leftHand on the rival's right
  // shoulder (chain 2, flags 8), rightHand target+pole (chain 3, flags 3).
  assert.equal(m.ikCount, 3);
  assert.deepEqual([m.ik[0].chain, m.ik[0].flags, m.ik[0].height], [0, 4, 0.25]);
  assert.deepEqual([m.ik[1].chain, m.ik[1].flags, m.ik[1].weight, m.ik[1].other], [2, 8, 0.75, 0]);
  assert.equal(api.bones[m.ik[1].bone], "rightShoulder", "Go HumanoidBones and the browser bone table agree");
  near(m.ik[1].offset, [0, 0.05, 0.1], 1e-7, "bone offset");
  assert.deepEqual([m.ik[2].chain, m.ik[2].flags, m.ik[2].weight], [3, 3, 0.5]);
  assert.deepEqual(Array.from(m.ik[2].target), [0.5, 1.25, 0.75]);
  assert.deepEqual(Array.from(m.ik[2].pole), [0.5, 1, -1]);
  assert.equal(m.lookCount, 1);
  assert.deepEqual(Array.from(m.look[0].target), [0, 1.5, 4]);
});

test("decoder reads a palm aim from the Go golden frame", () => {
  const { api } = loadChunk();
  const hex = fs.readFileSync(path.join(here, "..", "..", "motion", "animgraph", "testdata", "frame-aim.golden.hex"), "utf8").trim();
  const frame = api.createDecoder()(Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16))));
  // The Go fixture (TestGoldenFrameWithAim): rightHand (chain 3) at weight 0.5
  // with a target and a palm aim (0, 2, 0) at weight 0.5; the wire carries the
  // unit normal and EndWeight x chain weight.
  const ik = frame.models[0].ik[0];
  assert.deepEqual([frame.models[0].ikCount, ik.chain, ik.flags, ik.weight], [1, 3, 17, 0.5]);
  assert.deepEqual(Array.from(ik.target), [0.5, 1.25, 0.75]);
  assert.deepEqual(Array.from(ik.aim), [0, 1, 0, 0.25]);
});

test("decoder reads root placements and placement-only models from the Go golden frame", () => {
  const { api } = loadChunk();
  const hex = fs.readFileSync(path.join(here, "..", "..", "motion", "animgraph", "testdata", "frame-root.golden.hex"), "utf8").trim();
  const frame = api.createDecoder()(Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16))));
  // The Go fixture (rootGoldenFrame in motion/animgraph/sampled_test.go):
  // "runner" placed at (3.5, 0.125, -42) yaw 0.75 with a sampled layer of
  // Walk at 0.25 s weight 0.75 and Run at 0.125 s weight 0.25, then "distant"
  // at (-8, 0, 16.5) yaw -1.5 with its pose held.
  assert.equal(frame.count, 2);
  const runner = frame.models[0];
  assert.equal(runner.id, "runner");
  assert.equal(runner.hasRoot, true);
  assert.equal(runner.hold, false);
  assert.deepEqual(Array.from(runner.root), [3.5, 0.125, -42, 0.75]);
  near(runner.dt, 0.03125, 0, "dt");
  assert.equal(runner.layerCount, 1);
  assert.equal(runner.layers[0].count, 2);
  assert.deepEqual([runner.layers[0].samples[0].name, runner.layers[0].samples[0].time, runner.layers[0].samples[0].weight, runner.layers[0].samples[0].loop], ["Walk", 0.25, 0.75, true]);
  assert.deepEqual([runner.layers[0].samples[1].name, runner.layers[0].samples[1].time, runner.layers[0].samples[1].weight, runner.layers[0].samples[1].loop], ["Run", 0.125, 0.25, true]);
  const distant = frame.models[1];
  assert.equal(distant.id, "distant");
  assert.equal(distant.hasRoot, true);
  assert.equal(distant.hold, true);
  assert.deepEqual(Array.from(distant.root), [-8, 0, 16.5, -1.5]);
  assert.deepEqual([distant.layerCount, distant.ikCount, distant.lookCount], [0, 0, 0]);
});

test("decoder and copyModel grow slots lazily and reuse them", () => {
  const { api } = loadChunk();
  const decode = api.createDecoder();
  const frame = (model) => decode(encodeFrame([{ id: "slots", ...model }])).models[0];
  const sample = (name, time, weight) => ({ name, time, weight, loop: false });
  const refs = (model) => [
    model.layers, ...model.layers.flatMap((layer) => [layer, layer.samples, ...layer.samples]),
    model.ik, ...model.ik.flatMap((item) => [item, item.target, item.pole]),
    model.look, ...model.look.flatMap((item) => [item, item.target]),
    model.overrides, ...model.overrides.flatMap((item) => [item, item.t, item.r]),
  ];
  const sameRefs = (models, saved, count = Infinity) => models.forEach((model, i) =>
    refs(model).slice(0, count).forEach((value, j) => assert.strictEqual(value, saved[i][j])));
  const distinctRefs = (left, right) => refs(left).forEach((value, i) => assert.notStrictEqual(value, refs(right)[i]));
  const initial = frame(base([sample("A", 0.1, 1)]));
  let copied = api.copyModel(null, initial);
  for (const model of [initial, copied]) {
    assert.equal(model.layers.length, 1);
    assert.equal(model.layers[0].samples.length, 1);
    assert.equal(model.ik.length, 0);
    assert.equal(model.look.length, 0);
    assert.equal(model.overrides.length, 0);
  }
  assert.notStrictEqual(copied.layers, initial.layers);
  assert.notStrictEqual(copied.layers[0].samples[0], initial.layers[0].samples[0]);

  let decoded = frame({
    layers: [
      { weight: 0.6, samples: [sample("B", 0.2, 0.7), sample("C", 0.3, 0.3)] },
      { weight: 0.4, samples: [sample("D", 0.4, 1)] },
    ],
    ik: [{ chain: 0, weight: 0.8, target: [1, 2, 3], pole: [4, 5, 6] }],
    look: [{ chain: 0, weight: 0.75, target: [10, 11, 12] }],
    overrides: [{ bone: "Hand", weight: 0.5, translation: [1, 2, 3], rotation: [0, 0, 0, 1], worldSpace: true }],
  });
  copied = api.copyModel(copied, decoded);
  const models = [decoded, copied];
  for (const model of models) {
    assert.equal(model.layerCount, 2);
    assert.equal(model.layers.length, 2);
    assert.deepEqual(Array.from(model.layers, (layer) => layer.count), [2, 1]);
    assert.deepEqual(Array.from(model.layers, (layer) => layer.samples.length), [2, 1]);
    assert.equal(model.ikCount, 1);
    assert.equal(model.ik.length, 1);
    assert.equal(model.lookCount, 1);
    assert.equal(model.look.length, 1);
    assert.equal(model.overrides.length, 1);
  }
  distinctRefs(decoded, copied);
  const grownRefs = models.map(refs);
  assert.notStrictEqual(copied.layers[1], decoded.layers[1]);
  assert.notStrictEqual(copied.layers[1].samples[0], decoded.layers[1].samples[0]);
  assert.notStrictEqual(copied.ik[0].target, decoded.ik[0].target);
  assert.notStrictEqual(copied.look[0].target, decoded.look[0].target);
  assert.notStrictEqual(copied.overrides[0].t, decoded.overrides[0].t);
  assert.deepEqual(Array.from(copied.ik[0].target), [1, 2, 3]);
  assert.deepEqual(Array.from(copied.look[0].target), [10, 11, 12]);

  decoded = frame(base([sample("E", 0.9, 1)]));
  copied = api.copyModel(copied, decoded);
  for (const model of [decoded, copied]) {
    assert.equal(model.layerCount, 1);
    assert.equal(model.layers.length, 2);
    assert.equal(model.layers[0].count, 1);
    assert.equal(model.layers[0].samples.length, 2);
    assert.equal(model.ikCount, 0);
    assert.equal(model.ik.length, 1);
    assert.equal(model.lookCount, 0);
    assert.equal(model.look.length, 1);
    assert.equal(model.overrideCount, 0);
    assert.equal(model.overrides.length, 1);
    assert.equal(model.layers[0].samples[0].name, "E");
  }
  sameRefs([decoded, copied], grownRefs);
  decoded = frame({
    layers: [
      { weight: 0.25, samples: [sample("F", 0.6, 0.25), sample("G", 0.7, 0.75)] },
      { weight: 0.75, samples: [sample("H", 0.8, 1)] },
    ],
    ik: [{ chain: 0, weight: 0.25, target: [-1, -2, -3], pole: [-4, -5, -6] }],
    look: [{ chain: 0, weight: 0.25, target: [-10, -11, -12] }],
    overrides: [{ bone: "Foot", weight: 0.75, translation: [-1, -2, -3], rotation: [0, 0.5, 0, 0.5] }],
  });
  copied = api.copyModel(copied, decoded);
  sameRefs([decoded, copied], grownRefs);
  for (const model of [decoded, copied]) {
    assert.equal(model.layerCount, 2);
    assert.deepEqual(Array.from(model.layers, (layer) => layer.count), [2, 1]);
    assert.equal(model.ikCount, 1);
    assert.equal(model.lookCount, 1);
    assert.equal(model.overrides.length, 1);
    assert.equal(model.layers[0].samples[0].name, "F");
    assert.deepEqual(Array.from(model.ik[0].target), [-1, -2, -3]);
    assert.deepEqual(Array.from(model.look[0].target), [-10, -11, -12]);
    assert.equal(model.overrides[0].bone, "Foot");
    assert.deepEqual(Array.from(model.overrides[0].t), [-1, -2, -3]);
  }
  decoded = frame({
    layers: Array.from({ length: 16 }, (_, i) => ({ weight: 1, samples: [sample(`L${i}`, i / 16, 1)] })),
    ik: Array.from({ length: 8 }, (_, chain) => ({ chain, weight: 1 })),
  });
  copied = api.copyModel(copied, decoded);
  for (const model of [decoded, copied]) {
    assert.equal(model.layerCount, 16);
    assert.equal(model.layers.length, 16);
    assert.equal(model.ikCount, 8);
    assert.equal(model.ik.length, 8);
  }
  assert.throws(() => frame({ layers: Array.from({ length: 17 }, () => ({ weight: 1, samples: [] })) }), /too many animation graph layers/);
  assert.throws(() => frame({ layers: [], ik: Array.from({ length: 9 }, (_, chain) => ({ chain, weight: 1 })) }), /too many animation graph IK/);
});

test("decoder rejects malformed frames", () => {
  const { api } = loadChunk();
  const decode = api.createDecoder();
  const good = encodeFrame([{ id: "a", ...base([{ name: "Bob", time: 0.5, weight: 1, loop: false }]) }]);
  decode(good);
  assert.throws(() => decode(good.subarray(0, good.length - 1)), /truncated/);
  assert.throws(() => decode(Uint8Array.from([...good, 0])), /trailing/);
  const bad = good.slice(); bad[3] = 49; // "GSA1", the previous layout
  assert.throws(() => decode(bad), /version/);
  assert.throws(() => decode(encodeFrame([{ id: "a" }, { id: "a" }])), /duplicate/);
  // Model flags use bits 0 to 6; bit 7 (128) is invalid and a placement-only entry must carry a root.
  assert.throws(() => decode(encodeFrame([{ id: "a", detail: 128, ...base([]) }])), /invalid animation graph model flags/);
  assert.throws(() => decode(encodeFrame([{ id: "a", hold: true }])), /placement-only animation graph model has no root/);
  assert.throws(() => decode(encodeFrame([{ id: "a", root: [0, 0, Infinity, 0], ...base([]) }])), /non-finite/);
  const sixteen = decode(encodeFrame([{ id: "a", layers: Array.from({ length: 16 }, () => ({ weight: 0.5, samples: [{ name: "Bob", time: 0.25, weight: 1, loop: false }] })) }]));
  assert.equal(sixteen.models[0].layerCount, 16);
  assert.throws(() => decode(encodeFrame([{ id: "a", layers: Array.from({ length: 17 }, () => ({ weight: 1, samples: [] })) }])), /too many animation graph layers/);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([{ name: "Bob", time: -1, weight: 1 }]) }])), /invalid animation graph sample/);
  // IK flags use bits 0 to 4 (4 is the palm aim), bit 5 solves after bone overrides, and bit 6 is capsule clearance.
  const aimed = decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, target: [0, 1, 0], aim: { normal: [0, 1, 0], weight: 0.5 } }] }) }]));
  assert.equal(aimed.models[0].ik[0].flags, 17);
  assert.deepEqual(Array.from(aimed.models[0].ik[0].aim), [0, 1, 0, 0.5]);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, rawFlags: 32 }] }) }])), /invalid animation graph IK entry/);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, rawFlags: 16 }] }) }])), /truncated|trailing|invalid/);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, rawFlags: 64 }] }) }])), /invalid animation graph IK entry/);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 1, index: 0 }, capsule: [0, 0, 0.5, 0] }] }) }, { id: "b", ...base([]) }])), /invalid animation graph IK/);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 1, index: 0 }, capsule: [0, 0, 1.1, 0.1] }] }) }, { id: "b", ...base([]) }])), /invalid animation graph IK/);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 1, index: 0 }, capsule: [0, 0, 1, -0.1] }] }) }, { id: "b", ...base([]) }])), /invalid animation graph IK/);
  assert.throws(() => decode(encodeFrame([{ id: "a", ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 1, index: 0 }, capsule: [255, 0, 1, 0.1] }] }) }, { id: "b", ...base([]) }])), /invalid animation graph IK/);
});

test("single sample poses the rig and resolves Blender action names", () => {
  const { api } = loadChunk();
  // "Bob" matches the clip named "Rig|Bob". At 0.5 s the hips sit at
  // (1, 1.1, 1.5); root motion is off, so X and Z return to the authored 0.
  const { m, holder } = setup(api, base([{ name: "Bob", time: 0.5, weight: 1, loop: false }]));
  api.evaluate(m, holder);
  near(pos(m, 1), [0, 1.1, 0], 1e-6, "hips");
  // Spine turned 22.5 degrees about Y: the head offset (0,0.5,0) is on the axis, unchanged.
  near(pos(m, 9), [0, 1.7, 0], 1e-6, "head");
  near(holder.feedback.subarray(0, 3), [7, 2, 1], 0, "feedback header");
});

test("root motion keeps clip X/Z translation when the model opts in", () => {
  const { api } = loadChunk();
  const { m, holder } = setup(api, base([{ name: "Bob", time: 0.5, weight: 1 }]), { record: { model: { rootMotion: true } } });
  api.evaluate(m, holder);
  near(pos(m, 1), [1, 1.1, 1.5], 1e-6, "hips with root motion");
});

test("samples blend by weight within a layer", () => {
  const { api } = loadChunk();
  // Bob at t=0 (hips y 1) and t=1 (hips y 1.2), weights 1 and 3: y = 1 + 0.2 * 3/4.
  const { m, holder } = setup(api, base([{ name: "Bob", time: 0, weight: 1 }, { name: "Bob", time: 1, weight: 3 }]));
  api.evaluate(m, holder);
  near(pos(m, 1)[1], 1.15, 1e-6, "hips y");
});

test("an additive layer inside its mask adds rotation to the base pose", () => {
  const { api } = loadChunk();
  // Base: Bob at 1 s turns the spine 45 degrees about Y. Layer 1 (additive,
  // mask = spine subtree) adds Lean at 1 s: 45 degrees about X relative to
  // Lean's first frame (identity). Spine local = Ry(45) * Rx(45), so the
  // head offset (0, 0.5, 0) becomes Ry(45) Rx(45) (0,0.5,0) =
  // Ry(45) (0, 0.3536, 0.3536) = (0.25, 0.3536, 0.25).
  const frame = { layers: [
    { weight: 1, samples: [{ name: "Bob", time: 1, weight: 1 }] },
    { weight: 1, samples: [{ name: "Lean", time: 1, weight: 1 }] },
  ] };
  const { m, holder } = setup(api, frame);
  api.evaluate(m, holder);
  const spine = pos(m, 8), head = pos(m, 9);
  near([head[0] - spine[0], head[1] - spine[1], head[2] - spine[2]], [0.25, 0.5 * Math.SQRT1_2, 0.25], 1e-5, "head offset");
  // Half layer weight: 22.5 degrees about X on top of the base.
  const half = setup(api, { layers: [frame.layers[0], { weight: 0.5, samples: frame.layers[1].samples }] });
  api.evaluate(half.m, half.holder);
  const h = pos(half.m, 9), s = pos(half.m, 8);
  const lean = Math.PI / 8, y = 0.5 * Math.cos(lean), z = 0.5 * Math.sin(lean);
  near([h[0] - s[0], h[1] - s[1], h[2] - s[2]], [z * Math.SQRT1_2, y, z * Math.SQRT1_2], 1e-5, "half lean");
});

test("a zero-mask channel is not sampled while fractional mask channels still evaluate", () => {
  const { api } = loadChunk();
  const rig = {
    ...RIG,
    masks: [{ ...RIG.masks[0], weights: { hips: 0, spine: 0.5 } }],
    layers: [{ ...RIG.layers[0], mask: 0 }],
  };
  const { m, holder } = setup(api, base([{ name: "Bob", time: 1, weight: 1 }]), { rig });
  const hips = m.clips.list[0].channels.find(ch => ch.node === 1);
  Object.defineProperty(hips, "times", { get() { throw new Error("zero-mask channel was sampled"); } });

  api.evaluate(m, holder);
  assert.equal(m.flags[1], 0, "excluded hips channel does not mark pose scratch");
  assert.ok(m.flags[8] & 2, "fractionally masked spine channel is still evaluated");
});

test("an override layer only touches bones inside its mask", () => {
  const { api } = loadChunk();
  const rig = { ...RIG, layers: [RIG.layers[0], { ...RIG.layers[1], additive: false }] };
  // Layer 1 plays Bob (hips + spine) but its mask is the spine subtree: the
  // spine turns, the hips keep the authored height 1 (base layer is empty).
  const { m, holder } = setup(api, { layers: [{ weight: 1, samples: [] }, { weight: 1, samples: [{ name: "Bob", time: 1, weight: 1 }] }] }, { rig });
  api.evaluate(m, holder);
  near(pos(m, 1), [0, 1, 0], 1e-6, "hips untouched");
  assert.ok(m.flags[8] & 2, "spine rotation applied");
  assert.equal(m.flags[1], 0, "hips not animated");
});

test("two-bone IK reaches the target, keeps bone lengths, and bends toward the pole", () => {
  const { api } = loadChunk();
  const { m, holder } = setup(api, base([]));
  api.evaluate(m, holder);
  const l1 = dist(pos(m, 2), pos(m, 3)), l2 = dist(pos(m, 3), pos(m, 4));
  // Pull the left foot up and forward: reachable (distance 0.6 < 0.9).
  api.solveTwoBone(m, 2, 3, 4, 0.1, 0.55, 0.3, null, 1);
  near(pos(m, 4), [0.1, 0.55, 0.3], 1e-5, "foot at target");
  near(dist(pos(m, 2), pos(m, 3)), l1, 1e-5, "thigh length");
  near(dist(pos(m, 3), pos(m, 4)), l2, 1e-5, "shin length");
  assert.ok(pos(m, 3)[2] > 0.3, "knee bends forward, as animated");
  // A pole behind the leg flips the knee backward.
  const second = setup(api, base([]));
  api.evaluate(second.m, second.holder);
  api.solveTwoBone(second.m, 2, 3, 4, 0.1, 0.55, 0.3, new Float64Array([0.1, 0.6, -2]), 1);
  near(pos(second.m, 4), [0.1, 0.55, 0.3], 1e-5, "foot at target with pole");
  assert.ok(pos(second.m, 3)[2] < 0.1, "knee bends toward the pole");
  // Out of reach: the chain points straight at the target.
  const third = setup(api, base([]));
  api.evaluate(third.m, third.holder);
  api.solveTwoBone(third.m, 2, 3, 4, 0.1, 1, 5, null, 1);
  const hip = pos(third.m, 2), foot = pos(third.m, 4);
  near(dist(hip, foot), l1 + l2, 1e-3, "fully extended");
  near((foot[2] - hip[2]) / dist(hip, foot), 1, 1e-3, "pointing at the target");
});

test("two-bone IK fades pole influence when requested", () => {
  const { api } = loadChunk();
  const { m, holder } = setup(api, base([]));
  api.evaluate(m, holder);
  const target = [0.1, 0.55, 0.3];
  api.solveTwoBone(m, 2, 3, 4, 0.1, 0.55, 0.3, new Float64Array([1, 1, 0]), 1);
  const bentKnee = pos(m, 3);
  const end = pos(m, 4);

  const pole = new Float64Array([0.1, 0.6, -2]);
  api.solveTwoBone(m, 2, 3, 4, ...target, pole, 0.001, 0, true);
  assert.ok(dist(pos(m, 3), bentKnee) < 0.003, "low weight preserves the original knee");
  near(pos(m, 4), end, 1e-5, "foot remains at the same target");

  api.solveTwoBone(m, 2, 3, 4, ...target, pole, 1, 0, true);
  assert.ok(dist(pos(m, 3), bentKnee) > 0.10, "full weight moves the knee toward the pole");
  near(pos(m, 4), end, 1e-5, "foot remains at the same target");
});

test("foot placement lifts a foot onto higher ground and drops the pelvis for lower ground", () => {
  const { api } = loadChunk();
  // Left foot over a 0.2 m step. The animated foot is 0.1 m above the
  // origin plane, so it lands at 0.3; the right foot keeps 0.1.
  const up = setup(api, base([], { ik: [{ chain: 0, weight: 1, ground: { height: 0.2 } }] }));
  api.evaluate(up.m, up.holder);
  near(pos(up.m, 4), [0.1, 0.3, 0], 1e-5, "left foot on the step");
  near(pos(up.m, 7), [-0.1, 0.1, 0], 1e-6, "right foot unchanged");
  near(pos(up.m, 1), [0, 1, 0], 1e-6, "pelvis unchanged");
  const fb = up.holder.feedback;
  near(fb.subarray(3, 9), [0.1, 0.1, 0, 0.1, 0.3, 0], 1e-5, "left feedback: animated then solved");
  // Right foot over a 0.1 m dip: the first frame snaps the pelvis down 0.1,
  // the right leg reaches 0.0, and the left foot stays at 0.1.
  const down = setup(api, base([], { ik: [{ chain: 0, weight: 1, ground: { height: 0 } }, { chain: 1, weight: 1, ground: { height: -0.1 } }] }));
  api.evaluate(down.m, down.holder);
  near(pos(down.m, 1), [0, 0.9, 0], 1e-6, "pelvis dropped");
  near(pos(down.m, 7), [-0.1, 0, 0], 1e-5, "right foot in the dip");
  near(pos(down.m, 4), [0.1, 0.1, 0], 1e-5, "left foot stays planted");
  // Later frames ease: with dt = 1/60 and a 0.06 s time constant, the pelvis
  // moves 1 - exp(-0.2778) = 24.25% of the way back toward 0.
  down.step(base([], { dt: 1 / 60, ik: [{ chain: 0, weight: 1, ground: { height: 0 } }, { chain: 1, weight: 1, ground: { height: 0 } }] }));
  near(pos(down.m, 1)[1], 0.9 + 0.1 * (1 - Math.exp(-(1 / 60) / 0.06)), 1e-6, "pelvis eases back");
});

test("foot alignment tilts the foot to the ground normal", () => {
  const { api } = loadChunk();
  // A 30 degree slope rising toward +Z: normal (0, cos30, -sin30). The foot's
  // up axis (column 1 of its world matrix) turns to that normal.
  const n = [0, Math.cos(Math.PI / 6), -Math.sin(Math.PI / 6)];
  const { m, holder } = setup(api, base([], { ik: [{ chain: 0, weight: 1, ground: { height: 0, normal: n } }] }));
  api.evaluate(m, holder);
  const w = m.world, o = 4 * 16;
  near([w[o + 4], w[o + 5], w[o + 6]], n, 1e-5, "foot up axis");
});

// --- Aiming an end bone ------------------------------------------------------

const quatMulT = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
const quatConjT = (a) => [-a[0], -a[1], -a[2], a[3]];
const quatAxisT = (axis, angle) => { const s = Math.sin(angle / 2), l = Math.hypot(...axis); return [axis[0] / l * s, axis[1] / l * s, axis[2] / l * s, Math.cos(angle / 2)]; };
const quatRotT = (q, v) => { const p = quatMulT(quatMulT(q, [v[0], v[1], v[2], 0]), quatConjT(q)); return [p[0], p[1], p[2]]; };
const angleT = (a, b) => Math.atan2(Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
// A world matrix's rotation as a quaternion (scale 1), read from its columns.
const worldQuat = (m, node) => {
  const w = m.world, o = node * 16;
  const [m00, m10, m20, m01, m11, m21, m02, m12, m22] = [w[o], w[o + 1], w[o + 2], w[o + 4], w[o + 5], w[o + 6], w[o + 8], w[o + 9], w[o + 10]];
  const tr = m00 + m11 + m22;
  let q;
  if (tr > 0) { const s = 0.5 / Math.sqrt(tr + 1); q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]; }
  else if (m00 > m11 && m00 > m22) { const s = 2 * Math.sqrt(1 + m00 - m11 - m22); q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
  else if (m11 > m22) { const s = 2 * Math.sqrt(1 + m11 - m00 - m22); q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
  else { const s = 2 * Math.sqrt(1 + m22 - m00 - m11); q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]; }
  return q;
};

test("the end-aim step reproduces the Go reference cases", () => {
  const { aimEnd } = loadChunk();
  const cases = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "motion", "animgraph", "testdata", "ik_end_aim.golden.json"), "utf8"));
  assert.ok(cases.length >= 20);
  for (const c of cases) {
    const chain = {
      palmL: Float64Array.from(c.palmLocal), axis: Float64Array.from(c.twistAxis), rest: Float64Array.from(c.restLocal),
      restInv: Float64Array.from(quatConjT(c.restLocal)), swing: c.maxSwing, twist: c.maxTwist, forearm: c.forearmTwist,
    };
    const out = new Float64Array(4);
    const mid = aimEnd(out, chain, Float64Array.from(c.endWorld), Float64Array.from(c.parentWorld), c.normal[0], c.normal[1], c.normal[2], c.weight);
    // A quaternion and its negative are the same rotation.
    const sign = out[0] * c.local[0] + out[1] * c.local[1] + out[2] * c.local[2] + out[3] * c.local[3] < 0 ? -1 : 1;
    near(Array.from(out).map((v) => v * sign), c.local, 1e-5, `${c.name} local`);
    near(mid, c.midTwist, 1e-5, `${c.name} mid twist`);
  }
  // A pose outside the limits blends in from the animated rotation: the
  // angle from the animated pose grows with the weight and is under 1 degree
  // at 0.01.
  const outside = cases.filter((c) => c.name.startsWith("outside-"));
  assert.equal(outside.length, 4);
  let last = -1;
  for (const c of outside) {
    const chain = {
      palmL: Float64Array.from(c.palmLocal), axis: Float64Array.from(c.twistAxis), rest: Float64Array.from(c.restLocal),
      restInv: Float64Array.from(quatConjT(c.restLocal)), swing: c.maxSwing, twist: c.maxTwist, forearm: c.forearmTwist,
    };
    const out = new Float64Array(4);
    aimEnd(out, chain, Float64Array.from(c.endWorld), Float64Array.from(c.parentWorld), c.normal[0], c.normal[1], c.normal[2], c.weight);
    const animated = quatMulT(quatConjT(c.parentWorld), c.endWorld);
    const d = quatMulT(Array.from(out), quatConjT(animated));
    const angle = 2 * Math.atan2(Math.hypot(d[0], d[1], d[2]), Math.abs(d[3]));
    if (c.weight === 0) assert.ok(angle < 1e-9, "weight 0 is the animated pose");
    if (c.weight === 0.01) assert.ok(angle * 180 / Math.PI < 1, `weight 0.01 moved ${angle * 180 / Math.PI} degrees`);
    assert.ok(angle >= last - 1e-12, "monotone in the weight");
    last = angle;
  }
});

// A rolled arm (see rolledArm) with one IK chain on it. The clip turns the
// hand away from rest so the aim has something to undo.
function aimScene(api, { roll = true, palm, swing = 3, twist = 3, forearm = 0, withPalm = true, wrist: wristTurn = 0.5, frameIk }) {
  const arm = rolledArm(roll);
  const rig = {
    v: 1, humanoid: "auto", bones: {}, masks: [], layers: [{ name: "base", mask: -1, additive: false, refClip: "", refTime: 0 }],
    ik: [{ name: "hand", root: "leftUpperArm", mid: "leftLowerArm", end: "leftHand", foot: false, align: false, ...(withPalm ? { palm, swing, twist, forearm } : {}) }],
    lookAt: [], pelvis: { bone: "hips", maxDrop: 0 }, sources: [],
  };
  const hash = 31 + (withPalm ? 1 : 0);
  api.defineRig(hash, JSON.stringify(rig));
  const wrist = arm.mul(arm.nodes[3].rotation, arm.q(0, 0, 1, wristTurn));
  const clipList = [{ name: "Wrist", duration: 1, channels: [{ targetNode: 3, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([...arm.nodes[3].rotation, ...wrist]) }] }];
  const record = { id: "x", nodes: arm.nodes, rootNodes: [0], skins: [], model: {}, rootTransform: null };
  const m = api.createModel(record, clipList);
  const holder = api.holder({}, "x");
  const frame = api.createDecoder()(encodeFrame([{ id: "x", rigHash: hash, ...base([{ name: "Wrist", time: 1, weight: 1 }], { ik: frameIk }) }]));
  holder.data = api.copyModel(holder.data, frame.models[0]);
  holder.serial++;
  api.evaluate(m, holder);
  return { m, arm, holder };
}

test("a two-bone arm aims its palm after the reach and the wrist stays where the reach put it", () => {
  const { api } = loadChunk();
  const palm = [0, -1, 0];
  // Where the hand is with no IK at all, then a reachable target near it.
  const probe = aimScene(api, { palm, frameIk: [] });
  const hand = pos(probe.m, 3);
  const target = [hand[0] - 0.04, hand[1] + 0.05, hand[2] + 0.03];
  const normal = quatRotT(quatAxisT([1, 1, 0.3], 0.9), [0, -1, 0]);
  const reach = aimScene(api, { palm, frameIk: [{ chain: 0, weight: 1, target }] });
  const aimed = aimScene(api, { palm, frameIk: [{ chain: 0, weight: 1, target, aim: { normal, weight: 1 } }] });
  near(pos(reach.m, 3), target, 1e-5, "the reach lands on the target");
  near(pos(aimed.m, 3), pos(reach.m, 3), 1e-5, "the aim leaves the wrist where the reach put it");
  near(pos(aimed.m, 2), pos(reach.m, 2), 1e-5, "elbow unchanged");
  // The palm in the hand's frame is the model-space palm at bind turned by
  // the hand's rest rotation (rolls[3] is the hand's world rest rotation).
  const palmLocal = quatRotT(quatConjT(aimed.arm.rolls[3]), palm);
  const facing = (scene) => quatRotT(worldQuat(scene.m, 3), palmLocal);
  assert.ok(angleT(facing(reach), normal) > 0.1, "without the aim the palm is off the normal");
  assert.ok(angleT(facing(aimed), normal) < 1e-4, `with the aim the palm meets the normal (off by ${angleT(facing(aimed), normal)})`);
  // Half weight: the palm is between the unaimed and the aimed one.
  const half = aimScene(api, { palm, frameIk: [{ chain: 0, weight: 1, target, aim: { normal, weight: 0.5 } }] });
  const rest = angleT(facing(reach), normal), mid = angleT(facing(half), normal);
  assert.ok(mid > 0.2 * rest && mid < 0.8 * rest, `half weight leaves the palm ${mid} rad off (unaimed ${rest})`);
  near(pos(half.m, 3), target, 1e-5, "half weight keeps the wrist");
});

test("twist beyond the end bone's limit goes into the forearm", () => {
  const { api } = loadChunk();
  // The chain axis (elbow to hand) is +X in world, and the palm is across it,
  // so a turn about X is a pure twist. The end bone may take 0.2 rad, the
  // forearm 0.5: a 0.5 rad request is 0.2 + 0.3.
  const palm = [0, -1, 0];
  const place = (frameIk) => aimScene(api, { roll: true, palm, swing: 3, twist: 0.2, forearm: 0.5, wrist: 0, frameIk });
  const hand = pos(place([]).m, 3);
  const normalFor = (turn) => quatRotT(quatAxisT([1, 0, 0], turn), [0, -1, 0]);
  const reach = place([{ chain: 0, weight: 1, target: hand }]);
  const aimed = place([{ chain: 0, weight: 1, target: hand, aim: { normal: normalFor(0.5), weight: 1 } }]);
  const palmLocal = quatRotT(quatConjT(aimed.arm.rolls[3]), palm);
  // The wrist is at rest, so the palm starts on the bind axis.
  const facing = (scene) => quatRotT(worldQuat(scene.m, 3), palmLocal);
  near(pos(aimed.m, 3), pos(reach.m, 3), 1e-5, "wrist stays");
  // The forearm turned 0.3 rad about its own axis relative to the reach.
  const midDelta = quatMulT(quatConjT(Array.from(reach.m.r.subarray(8, 12))), Array.from(aimed.m.r.subarray(8, 12)));
  const turned = 2 * Math.atan2(Math.hypot(midDelta[0], midDelta[1], midDelta[2]), Math.abs(midDelta[3]));
  near(turned, 0.3, 1e-4, "forearm twist");
  near(angleT(facing(aimed), normalFor(0.5)), 0.2 + 0.3 - 0.5, 1e-4, "the palm meets the normal: 0.2 on the hand and 0.3 on the forearm");
  // Nothing past the two limits: a 1.2 rad request gets 0.2 + 0.5.
  const far = place([{ chain: 0, weight: 1, target: hand, aim: { normal: normalFor(1.2), weight: 1 } }]);
  const farDelta = quatMulT(quatConjT(Array.from(reach.m.r.subarray(8, 12))), Array.from(far.m.r.subarray(8, 12)));
  near(2 * Math.atan2(Math.hypot(farDelta[0], farDelta[1], farDelta[2]), Math.abs(farDelta[3])), 0.5, 1e-4, "forearm twist stops at its limit");
});

test("a frame without the aim poses the arm as before, with or without a palm in the rig", () => {
  const { api } = loadChunk();
  const palm = [0, -1, 0];
  const probe = aimScene(api, { palm, withPalm: false, frameIk: [] });
  const hand = pos(probe.m, 3);
  const frameIk = [{ chain: 0, weight: 1, target: [hand[0] - 0.04, hand[1] + 0.05, hand[2] + 0.03] }];
  const plain = aimScene(api, { palm, withPalm: false, frameIk });
  const declared = aimScene(api, { palm, withPalm: true, frameIk });
  assert.deepEqual(Array.from(declared.m.r), Array.from(plain.m.r), "rotations identical");
  assert.deepEqual(Array.from(declared.m.world), Array.from(plain.m.world), "world matrices identical");
  // A rig with no palm keys ignores an aim in the frame.
  const ignored = aimScene(api, { palm, withPalm: false, frameIk: [{ ...frameIk[0], aim: { normal: [0, 0, 1], weight: 1 } }] });
  assert.deepEqual(Array.from(ignored.m.world), Array.from(plain.m.world), "no palm declared: the aim is ignored");
});

test("look-at turns the head toward a target within the angle limit", () => {
  const { api } = loadChunk();
  // Target 45 degrees to the right (+X, +Z) at head height: under the 1.2
  // rad limit, so the head forward (+Z) ends on the target direction.
  const right = setup(api, base([], { look: [{ chain: 0, weight: 1, target: [5, 1.6, 5] }] }));
  api.evaluate(right.m, right.holder);
  const fb = right.holder.feedback, at = 3 + 9 * 2;
  near(fb.subarray(at + 3, at + 6), [Math.SQRT1_2, 0, Math.SQRT1_2], 1e-3, "forward faces the target");
  // Directly behind is 180 degrees: clamped to 1.2 rad from forward.
  const behind = setup(api, base([], { look: [{ chain: 0, weight: 1, target: [0.001, 1.6, -5] }] }));
  api.evaluate(behind.m, behind.holder);
  const f = behind.holder.feedback.subarray(at + 3, at + 6);
  near(Math.acos(f[2]), 1.2, 1e-3, "clamped angle");
});

test("humanoid mapping reads common naming schemes", () => {
  const { api } = loadChunk();
  const chain = (names) => names.map((name, i) => ({ name, children: i + 1 < names.length ? [i + 1] : [] }));
  // Each case: a parent chain of names and the canonical bones expected in order.
  const cases = {
    mixamo: [["mixamorig:Hips", "mixamorig:Spine", "mixamorig:Spine1", "mixamorig:Spine2", "mixamorig:Neck", "mixamorig:Head", "mixamorig:HeadTop_End"],
      ["hips", "spine", "chest", "upperChest", "neck", "head", null]],
    mixamoArm: [["mixamorig:LeftShoulder", "mixamorig:LeftArm", "mixamorig:LeftForeArm", "mixamorig:LeftHand", "mixamorig:LeftHandIndex1", "mixamorig:LeftHandIndex2", "mixamorig:LeftHandIndex4"],
      ["leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand", "leftIndexProximal", "leftIndexIntermediate", null]],
    mixamoLeg: [["Hips", "RightUpLeg", "RightLeg", "RightFoot", "RightToeBase", "RightToe_End"], ["hips", "rightUpperLeg", "rightLowerLeg", "rightFoot", "rightToes", null]],
    rigifyDEF: [["DEF-spine", "DEF-spine.001", "DEF-spine.002", "DEF-spine.003", "DEF-spine.004", "DEF-spine.005", "DEF-spine.006"],
      ["hips", "spine", "chest", "upperChest", "neck", null, "head"]],
    rigifyLeg: [["DEF-thigh.L", "DEF-thigh.L.001", "DEF-shin.L", "DEF-shin.L.001", "DEF-foot.L", "DEF-toe.L"], ["leftUpperLeg", null, "leftLowerLeg", null, "leftFoot", "leftToes"]],
    rigifyHand: [["DEF-hand.R", "DEF-thumb.01.R", "DEF-thumb.02.R", "DEF-thumb.03.R"], ["rightHand", "rightThumbMetacarpal", "rightThumbProximal", "rightThumbDistal"]],
    unreal: [["pelvis", "spine_01", "spine_02", "spine_03", "clavicle_l", "upperarm_l", "lowerarm_l", "hand_l", "thumb_01_l"],
      ["hips", "spine", "chest", "upperChest", "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand", "leftThumbMetacarpal"]],
    unrealLeg: [["thigh_r", "calf_r", "foot_r", "ball_r"], ["rightUpperLeg", "rightLowerLeg", "rightFoot", "rightToes"]],
    biped: [["Bip01 Pelvis", "Bip01 Spine", "Bip01 L Thigh", "Bip01 L Calf", "Bip01 L Foot", "Bip01 L Toe0"], ["hips", "spine", "leftUpperLeg", "leftLowerLeg", "leftFoot", "leftToes"]],
    blender: [["pelvis", "spine", "chest", "neck", "head", "upper_arm.L", "forearm.L", "hand.L"], ["hips", "spine", "chest", "neck", "head", "leftUpperArm", "leftLowerArm", "leftHand"]],
    shortCamel: [["root", "torso", "lLeg", "lShin", "lFoot"], [null, "spine", "leftUpperLeg", "leftLowerLeg", "leftFoot"]],
    controls: [["MCH-thigh_ik.L", "thigh_fk.L", "ORG-thigh.L"], [null, null, "leftUpperLeg"]],
  };
  for (const [label, [names, want]] of Object.entries(cases)) {
    const nodes = chain(names);
    const map = api.mapHumanoid(nodes, [], "auto", null);
    const got = names.map((_, i) => (map.nodeBone[i] >= 0 ? api.bones[map.nodeBone[i]] : null));
    assert.deepEqual(got, want, label);
  }
  assert.equal(api.mapHumanoid(chain(cases.mixamo[0]), [], "auto", null).scheme, "mixamo");
  assert.equal(api.mapHumanoid(chain(cases.rigifyDEF[0]), [], "auto", null).scheme, "rigify");
  assert.equal(api.mapHumanoid(chain(cases.unreal[0]), [], "auto", null).scheme, "unreal");
  // Overrides win; "none" maps only overrides.
  const overridden = api.mapHumanoid(chain(cases.shortCamel[0]), [], "none", { hips: "root" });
  assert.equal(overridden.bone.get("hips"), 0);
  assert.equal(overridden.bone.has("spine"), false);
});

// Build a two-bone arm whose bones carry arbitrary rest rotations (as a
// Blender bone roll does) while the joints sit at the same places as an
// unrotated rig. Retargeting must give the same world motion on both.
function rolledArm(roll) {
  // Unrotated rig: Hips (0,1,0) > LeftArm (0.2,0.4,0) > LeftForeArm +0.3 x > LeftHand +0.25 x.
  const q = (ax, ay, az, angle) => { const s = Math.sin(angle / 2), l = Math.hypot(ax, ay, az); return [ax / l * s, ay / l * s, az / l * s, Math.cos(angle / 2)]; };
  const mul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
  const conj = (a) => [-a[0], -a[1], -a[2], a[3]];
  const rot = (a, v) => { const p = mul(mul(a, [v[0], v[1], v[2], 0]), conj(a)); return [p[0], p[1], p[2]]; };
  const rolls = roll ? [q(0, 1, 0, 0.7), q(1, 0, 0, -1.1), q(0, 0, 1, 2.0), q(1, 1, 0, 0.4)] : [[0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1]];
  // World rest rotation of bone i is rolls[i]; local = conj(parent world) * world.
  const offsets = [[0, 1, 0], [0.2, 0.4, 0], [0.3, 0, 0], [0.25, 0, 0]];
  const names = roll ? ["DEF-spine", "DEF-upper_arm.L", "DEF-forearm.L", "DEF-hand.L"] : ["mixamorig:Hips", "mixamorig:LeftArm", "mixamorig:LeftForeArm", "mixamorig:LeftHand"];
  const nodes = names.map((name, i) => {
    const parentWorld = i > 0 ? rolls[i - 1] : [0, 0, 0, 1];
    return { name, rotation: mul(conj(parentWorld), rolls[i]), translation: rot(conj(parentWorld), offsets[i]), children: i < 3 ? [i + 1] : [] };
  });
  if (roll) nodes[0].scale = [1, 1, 1];
  return { nodes, rolls, mul, conj, q };
}

test("retargeting transfers rest-relative rotation between rigs with different bone axes", () => {
  const { api } = loadChunk();
  const source = rolledArm(false), target = rolledArm(true);
  // Source clip: the upper arm turns 60 degrees about world Z at t=1 (its rest
  // rotation is identity, so local = world delta).
  const turn = source.q(0, 0, 1, Math.PI / 3);
  const sourceClips = [{ name: "Raise", duration: 1, channels: [
    { targetNode: 1, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, ...turn]) },
    { targetNode: 0, property: "translation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 1, 0, 0, 1.5, 0]) },
  ] }];
  const sMap = api.mapHumanoid(source.nodes, [], "auto", null), tMap = api.mapHumanoid(target.nodes, [], "auto", null);
  const retargeted = api.retargetClips({ nodes: source.nodes, animations: sourceClips }, sMap, { nodes: target.nodes }, tMap, "mx_");
  assert.equal(retargeted[0].name, "mx_Raise");
  const record = (nodes) => ({ id: "x", nodes, rootNodes: [0], skins: [], model: { rootMotion: true }, rootTransform: null });
  const evalAt = (nodes, clipList, time) => {
    const m = api.createModel(record(nodes), clipList);
    const holder = api.holder({}, "x");
    holder.data = api.copyModel(holder.data, api.createDecoder()(encodeFrame([{ id: "x", ...base([{ name: clipList[0].name, time, weight: 1 }]) }])).models[0]);
    api.evaluate(m, holder);
    return m;
  };
  const a = evalAt(source.nodes, sourceClips, 1), b = evalAt(target.nodes, retargeted, 1);
  for (const node of [1, 2, 3]) near(pos(b, node), pos(a, node), 1e-5, `joint ${node} world position`);
  // The hand has moved: 60 degrees about Z lifts the forearm off the X axis.
  assert.ok(pos(a, 3)[1] - pos(a, 1)[1] > 0.4, "the arm raised");
  near(pos(b, 0), [0, 1.5, 0], 1e-5, "hips translation transfers (same hip height)");
});

test("dispatch routes frames through the mount's clip-frame hook and reports feedback", () => {
  // A real command runtime, a stand-in animation API, and a mount handle that
  // forwards applyClipFrame exactly as mount.ts does.
  const { sandbox, api } = loadChunk();
  const sampled = [];
  sandbox.__gosx_scene3d_animation_api = {
    configureSampledRecord(state, record) { record.clipSampler = { pose() { sampled.push("default"); return true; }, sample(_l, _c, out) { return out; } }; },
    applyClipFrame() { return { applied: true, pending: false }; },
  };
  const commandSource = transpile(read("..", "runtime", "scene3d", "command-runtime.ts"));
  vm.runInContext(commandSource, vm.createContext(sandbox));
  const { nodes, skins } = humanoid();
  const record = { id: "hero", nodes, rootNodes: [0], skins, model: {}, rootTransform: null };
  const state = { _modelSkins: [record] };
  sandbox.__gosx_scene3d_animation_api.configureSampledRecord(state, record, clips(), {});
  const posed = [];
  const handle = {
    __gosxScene3DCommandReady: true,
    applyCommands() {},
    applyClipFrame(models) {
      return sandbox.__gosx_scene3d_command_bridge.applyMountedClipFrame(state, models, sandbox.__gosx_scene3d_animation_api, (rec) => { posed.push(rec.id); rec.clipSampler.pose(rec); }, () => {}, handle);
    },
  };
  sandbox.__gosx.engines = new Map([["scene", { handle }]]);
  const scene3d = sandbox.__gosx.scene3d;
  assert.equal(scene3d.defineAnimationRig(7, JSON.stringify(RIG)), true);
  // The record predates the chunk's capture of its clips, and no glTF loader is
  // present, so the first frame falls back to the default sampler.
  const bytes = encodeFrame([{ id: "hero", rigHash: 7, ...base([{ name: "Bob", time: 0.5, weight: 1 }], { ik: [{ chain: 0, weight: 1, ground: { height: 0.2 } }] }) }]);
  record.__animGraphClips = clips();
  const result = scene3d.dispatchAnimationFrame("scene", bytes);
  assert.deepEqual({ ...result }, { applied: true, pending: false });
  assert.deepEqual(posed, ["hero"]);
  assert.equal(record.clipSampler.__animGraph, true);
  assert.ok(ArrayBuffer.isView(skins[0].jointMatrices) && skins[0].jointMatrices.length === 12 * 16, "joint matrices written");
  const out = new Float64Array(64);
  const count = scene3d.animationFeedback("scene", "hero", out);
  assert.equal(count, 3 + 9 * 2 + 6 + 4);
  assert.equal(out[0], 7);
  // Left foot solved at 0.1 + 0.2 above the origin plane; hips at 1.1 (Bob at 0.5 s).
  near(out.subarray(6, 9), [0.1, 0.4, 0], 1e-5, "solved left foot");
  // Unknown model IDs are rejected without touching the mount.
  const unknown = scene3d.dispatchAnimationFrame("scene", encodeFrame([{ id: "nobody", ...base([]) }]));
  assert.equal(unknown.applied, false);
  assert.match(unknown.reason, /unknown-model/);
  // Plain GSP4 clip frames still reach the original hook.
  assert.deepEqual(sandbox.__gosx_scene3d_animation_api.applyClipFrame(state, [], () => {}), { applied: true, pending: false });
  // An unknown target is not ready.
  assert.equal(scene3d.dispatchAnimationFrame("missing", bytes).reason, "not-ready");
});

test("a frame's root placement moves the model, and a placement-only entry keeps its pose", () => {
  const { sandbox } = loadChunk();
  sandbox.__gosx_scene3d_animation_api = {
    configureSampledRecord(state, record) { record.clipSampler = { pose() { return true; }, sample(_l, _c, out) { return out; } }; },
    applyClipFrame() { return { applied: true, pending: false }; },
  };
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "command-runtime.ts")), vm.createContext(sandbox));
  const { nodes, skins } = humanoid();
  const record = { id: "hero", nodes, rootNodes: [0], skins, model: {}, rootTransform: null, poseDirty: false };
  const state = { _modelSkins: [record] };
  sandbox.__gosx_scene3d_animation_api.configureSampledRecord(state, record, clips(), {});
  record.__animGraphClips = clips();
  // A stand-in for the mount's live transform patch (sceneApplyModelLivePatch):
  // it takes {x, y, z, rotationY}, builds a translation and a rotation about
  // +Y (column-major), and marks the record dirty. The patch object is reused
  // between calls, so the stand-in copies what it reads.
  const placed = [];
  const place = (st, rec, patch) => {
    assert.equal(st, state);
    assert.deepEqual(Object.keys(patch).sort(), ["rotationY", "x", "y", "z"]);
    const { x, y, z, rotationY: yaw } = patch;
    placed.push([rec.id, x, y, z, yaw]);
    const c = Math.cos(yaw), s = Math.sin(yaw);
    rec.rootTransform = new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1]);
    rec.poseDirty = true;
  };
  let posed = 0;
  const handle = {
    __gosxScene3DCommandReady: true,
    applyCommands() {},
    applyClipFrame(models) {
      return sandbox.__gosx_scene3d_command_bridge.applyMountedClipFrame(state, models, sandbox.__gosx_scene3d_animation_api, (rec) => { posed++; rec.clipSampler.pose(rec); }, () => {}, handle, place);
    },
  };
  sandbox.__gosx.engines = new Map([["scene", { handle }]]);
  const scene3d = sandbox.__gosx.scene3d;
  scene3d.defineAnimationRig(7, JSON.stringify(RIG));
  const hips = 0, leftFoot = 3; // joint indexes; inverse binds are identity
  const jointPos = (joint) => Array.from(skins[0].jointMatrices.subarray(joint * 16 + 12, joint * 16 + 15));
  const quarter = Math.fround(Math.PI / 2);

  // Bob at 0.5 s lifts the hips to y = 1.1 (its X/Z travel is root motion and
  // is dropped), so the left foot is at (0.1, 0.2, 0) in model space. Placed
  // at (2, 0.5, -3) with a quarter turn about +Y, model +X points along -Z:
  // hips (2, 1.6, -3), left foot (2, 0.7, -3.1).
  const full = encodeFrame([{ id: "hero", rigHash: 7, root: [2, 0.5, -3, quarter], ...base([{ name: "Bob", time: 0.5, weight: 1 }]) }]);
  assert.deepEqual({ ...scene3d.dispatchAnimationFrame("scene", full) }, { applied: true, pending: false });
  assert.deepEqual(placed, [["hero", 2, 0.5, -3, quarter]]);
  near(jointPos(hips), [2, 1.6, -3], 1e-5, "hips after the placed frame");
  near(jointPos(leftFoot), [2, 0.7, -3.1], 1e-5, "left foot after the placed frame");
  assert.equal(record.poseDirty, false, "the frame's own pose pass leaves nothing for the mount to redo");
  const spine = Array.from(record.clipSampler.model.r.subarray(8 * 4, 8 * 4 + 4));

  // A placement-only entry moves the model to (5, 0, 1) facing +Z and keeps
  // the pose: hips (5, 1.1, 1), left foot (5.1, 0.2, 1), spine unchanged.
  const hold = encodeFrame([{ id: "hero", rigHash: 7, root: [5, 0, 1, 0], hold: true }]);
  assert.deepEqual({ ...scene3d.dispatchAnimationFrame("scene", hold) }, { applied: true, pending: false });
  assert.deepEqual(placed[1], ["hero", 5, 0, 1, 0]);
  assert.equal(posed, 2);
  near(jointPos(hips), [5, 1.1, 1], 1e-5, "hips after the placement-only entry");
  near(jointPos(leftFoot), [5.1, 0.2, 1], 1e-5, "left foot after the placement-only entry");
  near(record.clipSampler.model.r.subarray(8 * 4, 8 * 4 + 4), spine, 0, "local pose kept");

  // A frame without a root leaves the model where it is and stops placing.
  const free = encodeFrame([{ id: "hero", rigHash: 7, ...base([{ name: "Bob", time: 0, weight: 1 }]) }]);
  scene3d.dispatchAnimationFrame("scene", free);
  assert.equal(placed.length, 2, "no placement without a root");
  near(jointPos(hips), [5, 1, 1], 1e-5, "hips keep the last placement");

  // A record that hydrates later starts at its holder's last root.
  scene3d.dispatchAnimationFrame("scene", encodeFrame([{ id: "hero", rigHash: 7, root: [-4, 0, 9, 0], hold: true }]));
  const again = humanoid();
  const rehydrated = { id: "hero", nodes: again.nodes, rootNodes: [0], skins: again.skins, model: {}, rootTransform: null, poseDirty: false };
  state._modelSkins = [rehydrated];
  sandbox.__gosx_scene3d_animation_api.configureSampledRecord(state, rehydrated, clips(), {});
  assert.deepEqual(placed[placed.length - 1], ["hero", -4, 0, 9, 0], "the re-hydrated record is placed before its first pose");
  assert.deepEqual(Array.from(rehydrated.rootTransform.subarray(12, 15)), [-4, 0, 9]);
});

test("the animation API hook captures clips for records created after the chunk loads", () => {
  const { sandbox } = loadChunk();
  const captured = [];
  sandbox.__gosx_scene3d_animation_api = { configureSampledRecord(_s, record) { record.clipSampler = { pose() { return true; }, sample() {} }; captured.push(record.id); }, applyClipFrame() {} };
  const record = { id: "late" };
  const list = clips();
  sandbox.__gosx_scene3d_animation_api.configureSampledRecord({}, record, list, {});
  assert.deepEqual(captured, ["late"]);
  assert.equal(record.__animGraphClips, list);
});

test("a rig defined after the first frame binds on the next frame", () => {
  const { api } = loadChunk();
  const { nodes, skins } = humanoid();
  const record = { id: "hero", nodes, rootNodes: [0], skins, model: {}, rootTransform: null };
  const m = api.createModel(record, clips());
  const holder = api.holder({}, "hero");
  const decode = api.createDecoder();
  const frame = encodeFrame([{ id: "hero", rigHash: 99, ...base([], { ik: [{ chain: 0, weight: 1, ground: { height: 0.2 } }] }) }]);
  holder.data = api.copyModel(holder.data, decode(frame).models[0]);
  holder.serial++;
  api.evaluate(m, holder);
  assert.equal(holder.feedback[0], 0, "no rig yet: feedback reports rig 0");
  near(pos(m, 4), [0.1, 0.1, 0], 1e-6, "no IK without a rig");
  api.defineRig(99, JSON.stringify(RIG));
  holder.data = api.copyModel(holder.data, decode(frame).models[0]);
  holder.serial++;
  api.evaluate(m, holder);
  assert.equal(holder.feedback[0], 99, "rig bound");
  near(pos(m, 4), [0.1, 0.3, 0], 1e-5, "foot IK applies once the rig is known");
});

test("joint detail fades fingers, eyes and twist bones out without snapping", () => {
  const { api } = loadChunk();
  const play = (detail, dt = 0.1) => base([{ name: "Detail", time: 0, weight: 1, loop: true }], { detail, dt });
  const { m, holder, step } = setup(api, play(0));
  api.evaluate(m, holder);
  // Classes: the eye is class 1, the twist bone and the toe class 2.
  assert.deepEqual([m.nodeClass[10], m.nodeClass[11], m.nodeClass[12], m.nodeClass[8]], [1, 2, 2, 0]);
  const angleX = (node) => 2 * Math.atan2(m.r[node * 4], m.r[node * 4 + 3]);
  near([angleX(10), angleX(11), angleX(12)], [Math.PI / 4, Math.PI / 4, Math.PI / 4], 1e-6, "all detail joints animate at detail 0");
  // Detail 1: the eye (class 1) eases out by 0.1 / 0.25 per 0.1 s frame.
  step(play(1));
  near(angleX(10), 0.6 * Math.PI / 4, 1e-3, "eye at 60% after one frame");
  near(angleX(11), Math.PI / 4, 1e-6, "class 2 untouched at detail 1");
  step(play(1)); step(play(1));
  near(angleX(10), 0, 1e-9, "eye at rest after 0.3 s");
  assert.equal(m.flags[10], 0, "a faded joint is not sampled");
  // Detail 2: class 2 fades too; coming back up fades in the same way.
  step(play(2)); step(play(2)); step(play(2));
  near([angleX(11), angleX(12)], [0, 0], 1e-9, "twist and toe at rest");
  step(play(0));
  near(angleX(10), 0.4 * Math.PI / 4, 1e-3, "eye fades back in");
});

test("a frame without new data re-skins the moved model and keeps the pose", () => {
  const { api } = loadChunk();
  const { m, holder, record } = setup(api, base([{ name: "Bob", time: 0.5, weight: 1 }], { ik: [{ chain: 0, weight: 1, ground: { height: 0.2 } }] }));
  api.evaluate(m, holder);
  const footY = pos(m, 4)[1], spineRot = Array.from(m.r.subarray(32, 36));
  const footJoint = 3; // LeftFoot is joint 3 of the skin; its inverse bind is identity
  const before = Array.from(record.skins[0].jointMatrices.subarray(footJoint * 16 + 12, footJoint * 16 + 15));
  near(before, pos(m, 4), 1e-6, "joint matrix places the foot");
  // The model moves 2 m along X (a live transform patch); no new frame.
  record.rootTransform = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1]);
  api.evaluate(m, holder);
  const after = Array.from(record.skins[0].jointMatrices.subarray(footJoint * 16 + 12, footJoint * 16 + 15));
  near(after, [before[0] + 2, before[1], before[2]], 1e-5, "foot joint carried by the move, IK result kept");
  near(m.r.subarray(32, 36), spineRot, 0, "local pose untouched");
  // A forced evaluation re-solves IK against the moved model: still the
  // step height, because ground height is world space and the model did
  // not move vertically.
  api.evaluate(m, holder, true);
  near(pos(m, 4), [2.1, footY, 0], 1e-5, "forced re-evaluation agrees");
  // Without IK, a rotated, scaled and raised placement re-skins to exactly
  // what a full pass computes.
  const plain = setup(api, base([{ name: "Bob", time: 0.5, weight: 1 }]));
  api.evaluate(plain.m, plain.holder);
  plain.record.rootTransform = new Float32Array([0, 0, -1.5, 0, 0, 1.5, 0, 0, 1.5, 0, 0, 0, -3, 0.5, 1, 1]);
  api.evaluate(plain.m, plain.holder);
  const cheap = Array.from(plain.record.skins[0].jointMatrices);
  api.evaluate(plain.m, plain.holder, true);
  near(cheap, Array.from(plain.record.skins[0].jointMatrices), 2e-5, "re-skin equals a full evaluation");
});

test("IK reaches a bone of another model posed in the same frame", () => {
  const { sandbox, api } = loadChunk();
  sandbox.__gosx_scene3d_animation_api = { configureSampledRecord(_s, record) { record.clipSampler = { pose() { return true; }, sample() {} }; }, applyClipFrame() { return { applied: true }; } };
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "command-runtime.ts")), vm.createContext(sandbox));
  const make = (id, x) => {
    const { nodes, skins } = humanoid();
    const record = { id, nodes, rootNodes: [0], skins, model: {}, rootTransform: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1]) };
    sandbox.__gosx_scene3d_animation_api.configureSampledRecord(state, record, clips(), {});
    return record;
  };
  const state = {};
  state._modelSkins = [make("a", 0), make("b", 0.3)];
  const handle = {
    __gosxScene3DCommandReady: true, applyCommands() {},
    applyClipFrame(models) { return sandbox.__gosx_scene3d_command_bridge.applyMountedClipFrame(state, models, sandbox.__gosx_scene3d_animation_api, (rec) => rec.clipSampler.pose(rec), () => {}, handle); },
  };
  sandbox.__gosx.engines = new Map([["scene", { handle }]]);
  const scene3d = sandbox.__gosx.scene3d;
  scene3d.defineAnimationRig(7, JSON.stringify(RIG));
  // b's left leg reaches a's spine, 10 cm in front of it. b comes first in
  // the frame; the chunk still poses a first.
  const spine = api.bones.indexOf("spine");
  const frame = encodeFrame([
    { id: "b", rigHash: 7, ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 1, index: spine, offset: [0, 0, 0.1] } }] }) },
    { id: "a", rigHash: 7, ...base([]) },
  ]);
  assert.equal(scene3d.dispatchAnimationFrame("scene", frame).applied, true);
  const out = new Float64Array(64);
  scene3d.animationFeedback("scene", "b", out);
  // a's spine sits at (0, 1.1, 0); the target is 0.1 in front: (0, 1.1, 0.1).
  near(out.subarray(9, 12), [0, 1.1, 0.1], 1e-6, "resolved target");
  near(out.subarray(6, 9), [0, 1.1, 0.1], 1e-5, "b's foot reached it");

  const clearanceFrame = encodeFrame([
    { id: "b", rigHash: 7, ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 1, index: spine, offset: [0, 0, 0.1] }, capsule: [spine, spine, 1, 0.18] }] }) },
    { id: "a", rigHash: 7, ...base([]) },
  ]);
  assert.equal(scene3d.dispatchAnimationFrame("scene", clearanceFrame).applied, true);
  scene3d.animationFeedback("scene", "b", out);
  assert.ok(Math.hypot(out[6], out[7] - 1.1, out[8]) >= 0.179, "b's foot clears a's spine capsule");
  near(out.subarray(6, 9), [0, 1.1, 0.18], 0.0001, "reach stops on the nearest surface without jumping back toward the hip");

  const lateFadeFrame = encodeFrame([
    { id: "b", rigHash: 7, ...base([], { ik: [{ chain: 0, weight: 0.8, rawFlags: 104, bone: { model: 1, index: spine, offset: [-0.1, 0.4, 0] }, capsule: [spine, api.bones.indexOf("head"), 0.65, 0.18] }] }), overrides: [{ bone: "leftLowerLeg", rotation: [0, 0, 0, 1], weight: 1 }] },
    { id: "a", rigHash: 7, ...base([]) },
  ]);
  assert.equal(scene3d.dispatchAnimationFrame("scene", lateFadeFrame).applied, true);
  scene3d.animationFeedback("scene", "b", out);
  // Retract [0, 1.22, 0] toward root [0.4, 1, 0] until x = 0.18.
  near(out.subarray(6, 9), [0.18, 1 + (1 - 0.18 / 0.4) * 0.22, 0], 0.002, "late-fade reach retracts toward the chain root");
  const segmentDistance = Math.hypot(out[6], Math.max(1.1 - out[7], 0, out[7] - 1.425), out[8]);
  near([segmentDistance], [0.18], 0.002, "late-fade foot reaches capsule surface without overshooting");

  const midJointBatch = new Float64Array(512);
  assert.equal(scene3d.dispatchAnimationFrame("scene", lateFadeFrame, midJointBatch, true).applied, true);
  scene3d.animationFeedback("scene", "b", out);
  const midJointRecordB = 5;
  const midJointChains = midJointBatch[midJointRecordB + 1];
  const midJointLooks = midJointBatch[midJointRecordB + 2];
  const midJointLegacyLength = 3 + 9 * midJointChains + 6 * midJointLooks + 4;
  assert.equal(midJointBatch[4], midJointLegacyLength + 1 + 3 * midJointChains);
  assert.equal((midJointBatch[midJointRecordB + midJointLegacyLength] & 1) === 1, true, "mid-joint mask enables chain 0");
  const midJointWorld = midJointBatch.subarray(midJointRecordB + midJointLegacyLength + 1, midJointRecordB + midJointLegacyLength + 4);
  near([Math.hypot(midJointWorld[0] - 0.4, midJointWorld[1] - 1, midJointWorld[2])], [0.45], 0.003, "middle joint is 0.45 from the upper leg");
  near([Math.hypot(midJointWorld[0] - out[6], midJointWorld[1] - out[7], midJointWorld[2] - out[8])], [0.45], 0.003, "middle joint is 0.45 from the solved foot");
  assert.equal(midJointBatch[5 + midJointBatch[4]], midJointLegacyLength, "second model has no mid-joint override");

  scene3d.dispatchAnimationFrame("scene", lateFadeFrame, midJointBatch);
  assert.equal(midJointBatch[4], midJointLegacyLength, "legacy dispatch omits mid-joint data");

  const lateFadeOffAxisFrame = encodeFrame([
    { id: "b", rigHash: 7, ...base([], { ik: [{ chain: 0, weight: 0.8, rawFlags: 104, bone: { model: 1, index: spine, offset: [-0.1, 0.4, 0.125] }, capsule: [spine, api.bones.indexOf("head"), 0.65, 0.18] }] }), overrides: [{ bone: "leftLowerLeg", rotation: [0, 0, 0, 1], weight: 1 }] },
    { id: "a", rigHash: 7, ...base([]) },
  ]);
  assert.equal(scene3d.dispatchAnimationFrame("scene", lateFadeOffAxisFrame).applied, true);
  scene3d.animationFeedback("scene", "b", out);
  // The blended endpoint [0, 1.22, 0.10] projects to the nearest radial surface.
  near(out.subarray(6, 9), [0, 1.22, 0.18], 0.0001, "late-fade off-axis reach projects to nearest capsule surface");

  for (const radius of [0.35, 0.2]) {
    const collisionOnlyFrame = encodeFrame([
      { id: "b", rigHash: 7, ...base([], { ik: [{ chain: 0, weight: 0, rawFlags: 104, bone: { model: 1, index: spine, offset: [-0.1, 0.4, 0] }, capsule: [api.bones.indexOf("leftFoot"), api.bones.indexOf("leftFoot"), 1, radius] }] }), overrides: [{ bone: "leftLowerLeg", rotation: [0, 0, 0, 1], weight: 1 }] },
      { id: "a", rigHash: 7, ...base([]) },
    ]);
    assert.equal(scene3d.dispatchAnimationFrame("scene", collisionOnlyFrame).applied, true);
    scene3d.animationFeedback("scene", "b", out);
    if (radius === 0.35) {
      // Collision-only clearance moves b's animated foot from [0.4, 0.1, 0] to the near surface at x = 0.45, without seeking the spine.
      near(out.subarray(6, 9), [0.45, 0.1, 0], 0.002, "collision-only foot clears a's left-foot capsule");
    } else {
      near(out.subarray(6, 9), [0.4, 0.1, 0], 0.0001, "collision-only foot stays animated when already clear");
    }
  }

  const nearStraightClearanceFrame = encodeFrame([
    { id: "b", rigHash: 7, ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 1, index: api.bones.indexOf("head"), offset: [-0.34, -0.1, 0.125] }, capsule: [api.bones.indexOf("head"), api.bones.indexOf("head"), 1, 0.45] }] }) },
    { id: "a", rigHash: 7, ...base([]) },
  ]);
  assert.equal(scene3d.dispatchAnimationFrame("scene", nearStraightClearanceFrame).applied, true);
  scene3d.animationFeedback("scene", "b", out);
  assert.ok(Math.hypot(out[6], out[7] - 1.6, out[8]) >= 0.449, "near-straight foot clears a's head capsule");
  assert.ok(Math.hypot(out[6] - 0.4, out[7] - 1, out[8]) >= 0.899, "near-straight foot slides sideways while maintaining reach");

  assert.equal(scene3d.dispatchAnimationFrame("scene", frame).applied, true);
  scene3d.animationFeedback("scene", "b", out);
  near(out.subarray(6, 9), [0, 1.1, 0.1], 1e-5, "original solution restored");

  // A target model outside the frame is rejected by the decoder.
  assert.match(scene3d.dispatchAnimationFrame("scene", encodeFrame([{ id: "b", rigHash: 7, ...base([], { ik: [{ chain: 0, weight: 1, bone: { model: 3, index: spine } }] }) }])).reason, /target model/);
});

test("bone scale enlarges a bone and carries its children", () => {
  const { api } = loadChunk();
  const { m, holder } = setup(api, base([]), { rig: { ...RIG, boneScale: { head: 2 } } });
  api.evaluate(m, holder);
  const w = m.world, o = 9 * 16;
  near(Math.hypot(w[o], w[o + 1], w[o + 2]), 2, 1e-6, "head scale");
  // The eye's offset (0.03, 0.1, 0.08) from the head doubles.
  const head = pos(m, 9), eye = pos(m, 10);
  near([eye[0] - head[0], eye[1] - head[1], eye[2] - head[2]], [0.06, 0.2, 0.16], 1e-6, "eye carried");
});

test("a model's own joint scales act like bone scale, and a new table poses again", () => {
  const { api } = loadChunk();
  const table = new Float64Array(13).fill(1);
  table[9] = 2;
  const { m, holder, record } = setup(api, base([]), { record: { jointScales: table } });
  api.evaluate(m, holder);
  const w = m.world, o = 9 * 16;
  near(Math.hypot(w[o], w[o + 1], w[o + 2]), 2, 1e-6, "head scale");
  const head = pos(m, 9), eye = pos(m, 10);
  near([eye[0] - head[0], eye[1] - head[1], eye[2] - head[2]], [0.06, 0.2, 0.16], 1e-6, "eye carried");
  // Same frame, new table (a PatchModels command): the model poses again.
  record.jointScales = null;
  api.evaluate(m, holder);
  near(Math.hypot(w[o], w[o + 1], w[o + 2]), 1, 1e-6, "head back to its size");
});

test("a joint with an authored matrix keeps its place and turn when its model scales it", () => {
  const { api } = loadChunk();
  // Head: 90 degrees about Y and 0.5 up, as a matrix with no TRS.
  const head = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 1];
  const shape = () => { const h = humanoid(); h.nodes[9] = { name: "Head", matrix: head.slice(), children: [10] }; return h; };
  const table = new Float64Array(13).fill(1);
  table[9] = 2;
  const plain = setup(api, base([]));
  const scaled = setup(api, base([]), { record: { jointScales: table } });
  for (const f of [plain, scaled]) {
    const h = shape();
    f.record.nodes = h.nodes;
    f.m = api.createModel(f.record, clips());
    api.evaluate(f.m, f.holder);
  }
  near(pos(scaled.m, 9), pos(plain.m, 9), 1e-6, "the head stays where its matrix puts it");
  const w = scaled.m.world, o = 9 * 16;
  near([w[o], w[o + 1], w[o + 2]], [0, 0, -2], 1e-6, "turned 90 degrees and twice the size");
  const head0 = pos(scaled.m, 9), eye = pos(scaled.m, 10), head1 = pos(plain.m, 9), eye1 = pos(plain.m, 10);
  near([eye[0] - head0[0], eye[1] - head0[1], eye[2] - head0[2]], [2 * (eye1[0] - head1[0]), 2 * (eye1[1] - head1[1]), 2 * (eye1[2] - head1[2])], 1e-6, "the eye is carried twice as far");
});

test("keep proportions drops non-root translation keys from the model's clips", () => {
  const { api } = loadChunk();
  const play = base([{ name: "Detail", time: 0, weight: 1 }]);
  const plain = setup(api, play);
  api.evaluate(plain.m, plain.holder);
  near(pos(plain.m, 8), [0, 1.1, 0.2], 1e-6, "the clip moves the spine");
  const kept = setup(api, play, { rig: { ...RIG, keepProportions: true } });
  api.evaluate(kept.m, kept.holder);
  near(pos(kept.m, 8), [0, 1.1, 0], 1e-6, "the rig keeps its own spine offset");
});

test("retargeting keeps the target's bone lengths (mascot proportions)", () => {
  const { api } = loadChunk();
  const source = rolledArm(false), target = rolledArm(false);
  // A mascot: the same bones, with a forearm 1.6 times as long and the
  // hips 0.7 times as high.
  target.nodes[2].translation = [0.48, 0, 0];
  target.nodes[0].translation = [0, 0.7, 0];
  const raise = source.q(0, 0, 1, Math.PI / 3);
  const clips = [{ name: "Raise", duration: 1, channels: [
    { targetNode: 1, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, ...raise]) },
    { targetNode: 2, property: "translation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0.3, 0, 0, 0.3, 0, 0]) },
    { targetNode: 0, property: "translation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 1, 0, 0, 1.2, 0]) },
  ] }];
  const sMap = api.mapHumanoid(source.nodes, [], "auto", null), tMap = api.mapHumanoid(target.nodes, [], "auto", null);
  const retargeted = api.retargetClips({ nodes: source.nodes, animations: clips }, sMap, { nodes: target.nodes }, tMap, "");
  const record = { id: "x", nodes: target.nodes, rootNodes: [0], skins: [], model: { rootMotion: true }, rootTransform: null };
  const m = api.createModel(record, retargeted);
  const holder = api.holder({}, "x");
  holder.data = api.copyModel(holder.data, api.createDecoder()(encodeFrame([{ id: "x", ...base([{ name: "Raise", time: 1, weight: 1 }]) }])).models[0]);
  api.evaluate(m, holder);
  near(dist(pos(m, 1), pos(m, 2)), 0.48, 1e-6, "the mascot's forearm keeps its length");
  // The hips rise 0.2 m on the source rig (hip height 1); scaled by 0.7.
  near(pos(m, 0)[1], 0.7 + 0.2 * 0.7, 1e-6, "hips offset scaled by hip height");
  // The arm still turns 60 degrees: forearm direction (cos 60, sin 60, 0).
  const a = pos(m, 1), b = pos(m, 2), len = dist(a, b);
  near([(b[0] - a[0]) / len, (b[1] - a[1]) / len], [0.5, Math.sqrt(3) / 2], 1e-6, "direction carried");
});

test("bone pose overrides are reflected in IK and look-at feedback after hips rotation", () => {
  const { api } = loadChunk();
  const rig = { ...RIG, lookAt: RIG.lookAt.map((entry) => ({ ...entry, pivot: "head" })) };
  assert.equal(rig.lookAt[0].pivot, "head");
  const f = setup(api, base([]), { rig });
  api.evaluate(f.m, f.holder);
  const preLeftFoot = pos(f.m, 4);
  const preHead = pos(f.m, 9);
  const preFeedback3to5 = Array.from(f.holder.feedback.subarray(3, 6));
  const preFeedback9to11 = Array.from(f.holder.feedback.subarray(9, 12));
  near(preFeedback3to5, [0.1, 0.1, 0], 1e-5, "pre-override feedback 3..5");
  near(preFeedback9to11, [0.1, 0.1, 0], 1e-5, "pre-override feedback 9..11");

  f.step(base([], {
    overrides: [
      { bone: "hips", rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], weight: 1 },
      { bone: "spine", translation: [0, 0.26, 0], weight: 1 },
    ],
  }));
  api.evaluate(f.m, f.holder);
  near(Array.from(f.holder.feedback.subarray(6, 9)), pos(f.m, 4), 1e-5, "left-foot IK feedback matches final left foot transform");
  near(Array.from(f.holder.feedback.subarray(3, 6)), preFeedback3to5, 1e-5, "feedback 3..5 unchanged by overrides");
  near(Array.from(f.holder.feedback.subarray(9, 12)), preFeedback9to11, 1e-5, "feedback 9..11 unchanged by overrides");
  near(Array.from(f.holder.feedback.subarray(3, 6)), [0.1, 0.1, 0], 1e-5, "feedback 3..5 remains pre-override value");
  near(Array.from(f.holder.feedback.subarray(9, 12)), [0.1, 0.1, 0], 1e-5, "feedback 9..11 remains pre-override value");
  near(Array.from(f.holder.feedback.subarray(21, 24)), pos(f.m, 9), 1e-5, "look-at pivot feedback matches head transform");
  near(Array.from(f.holder.feedback.subarray(24, 27)), [1, 0, 0], 1e-5, "forward feedback after 90-degree hips Y rotation");

  f.step(base([]));
  api.evaluate(f.m, f.holder);
  near(pos(f.m, 4), preLeftFoot, 1e-5, "clearing overrides restores original left-foot endpoint");
  near(pos(f.m, 9), preHead, 1e-5, "clearing overrides restores original head endpoint");
  near(Array.from(f.holder.feedback.subarray(6, 9)), pos(f.m, 4), 1e-5, "left-foot IK feedback matches restored left foot");
  near(Array.from(f.holder.feedback.subarray(21, 24)), pos(f.m, 9), 1e-5, "look-at pivot feedback matches restored head");
  near(Array.from(f.holder.feedback.subarray(24, 27)), [0, 0, 1], 1e-5, "forward feedback restored after clearing overrides");
});

test("bone pose overrides drive local and world-space rotations and propagate children", () => {
  const { api } = loadChunk();
  // Rotate spine (node 8) 90 degrees about +Z: Head (node 9, child +0.5 Y) moves to (-0.5, +1.1, 0).
  const rotZ90 = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const fLocal = setup(api, base([], {
    overrides: [{ bone: "spine", rotation: rotZ90, weight: 1 }],
  }));
  api.evaluate(fLocal.m, fLocal.holder);
  const spinePos = pos(fLocal.m, 8), headPos = pos(fLocal.m, 9);
  near([headPos[0] - spinePos[0], headPos[1] - spinePos[1], headPos[2] - spinePos[2]], [-0.5, 0, 0], 1e-4, "spine local 90Z carries head");

  // World-space override on Head when Spine is rotated 90Z: force Head back upright (identity in world space),
  // so LeftEye (0.03, 0.1, 0.08) returns to (+0.03, +0.1, +0.08) relative to Head!
  const fWorld = setup(api, base([], {
    overrides: [
      { bone: "Spine", rotation: rotZ90, weight: 1 },
      { bone: "head", rotation: [0, 0, 0, 1], weight: 1, worldSpace: true },
    ],
  }));
  api.evaluate(fWorld.m, fWorld.holder);
  const hW = pos(fWorld.m, 9), eyeW = pos(fWorld.m, 10);
  near([eyeW[0] - hW[0], eyeW[1] - hW[1], eyeW[2] - hW[2]], [0.03, 0.1, 0.08], 1e-4, "world-space head override cancels parent rotation and carries eye");
});

test("world-space overrides give one pose whatever order the caller lists them in", () => {
  const { api } = loadChunk();
  const rotZ90 = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const spine = { bone: "spine", rotation: rotZ90, weight: 1, worldSpace: true };
  const head = { bone: "head", rotation: [0, 0, 0, 1], weight: 1, worldSpace: true };
  const pose = (overrides: unknown[]) => {
    const f = setup(api, base([], { overrides }));
    api.evaluate(f.m, f.holder);
    return { spine: worldQuat(f.m, 8), head: worldQuat(f.m, 9) };
  };
  const parentFirst = pose([spine, head]);
  const childFirst = pose([head, spine]);
  near(parentFirst.head, [0, 0, 0, 1], 1e-5, "head keeps the world rotation it was given");
  near(parentFirst.spine, rotZ90, 1e-5, "spine keeps the world rotation it was given");
  near(childFirst.head, parentFirst.head, 1e-5, "head, child listed first");
  near(childFirst.spine, parentFirst.spine, 1e-5, "spine, child listed first");
});

test("agSolveSprings resets tails cleanly on dt===0 replay seek and springEpoch", () => {
  const { api } = loadChunk();
  const nodes = [
    { name: "Hips", translation: [0, 1, 0], children: [1] },
    { name: "towelr", translation: [-0.12, 0, -0.14], children: [] },
  ];
  const rig = {
    v: 1, humanoid: "none", bones: {},
    masks: [], layers: [], ik: [], lookAt: [], sources: [],
    springs: [{ name: "towel-right", stiffness: 0.5, drag: 0.35, gravityPower: 1.0, gravityDir: [0, -1, 0], hitRadius: 0.02, joints: [{ bone: "towelr", tailAxis: [0, -1, 0], boneLen: 0.2 }], colliders: [] }],
  };
  api.defineRig(77, JSON.stringify(rig));
  const record = { id: "qb", nodes, rootNodes: [0], skins: [], model: {}, rootTransform: null as Float32Array | null };
  const m = api.createModel(record, []);
  const holder = api.holder({}, "qb");
  const decode = api.createDecoder();

  // Frame 1 at root x=0, dt=1/60.
  holder.root.set([0, 0, 0, 0]); holder.hasRoot = true;
  record.rootTransform = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  holder.data = api.copyModel(holder.data, decode(encodeFrame([{ id: "qb", rigHash: 77, dt: 1 / 60, root: [0, 0, 0, 0], layers: [] }])).models[0]);
  holder.serial++;
  api.evaluate(m, holder);

  // Frame 2: paused replay seek (dt=0, player jumped 10 yards right!).
  record.rootTransform = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1]);
  holder.data = api.copyModel(holder.data, decode(encodeFrame([{ id: "qb", rigHash: 77, dt: 0, root: [10, 0, 0, 0], layers: [] }])).models[0]);
  holder.serial++;
  api.evaluate(m, holder);

  // Local Y axis (index 5 of world mat of towelr=node 1) must remain vertical (~1.0), NOT ~45 deg angled!
  const upY = m.world[1 * 16 + 5];
  assert.ok(upY > 0.95, `expected towelr vertical after dt=0 seek, got upY=${upY}`);

  // Verify springEpoch increments holder.springResetCount cleanly.
  holder.data = api.copyModel(holder.data, decode(encodeFrame([{ id: "qb", rigHash: 77, dt: 1 / 60, root: [10, 0, 0, 0], springEpoch: 1, layers: [] }])).models[0]);
  assert.equal(holder.data.springEpoch, 1);
});

test("four morph weights interpolate componentwise, not as a quaternion (linear and cubic)", () => {
  const { agBindChannel, agEvalChannel } = loadChunk();
  const linear = agBindChannel({
    targetID: 0, property: "weights", interpolation: "LINEAR", componentCount: 4,
    times: [0, 1], values: [1, 0, 0, 0, 0, 1, 0, 0],
  }, 1);
  assert.ok(linear, "four-weight linear channel binds");
  const out = new Float64Array(4);
  agEvalChannel(linear!, 0.5, out);
  assert.deepEqual([...out], [0.5, 0.5, 0, 0]);

  // Cubic with zero tangents: midpoint is the average of the endpoints,
  // whose length is sqrt(0.5), so a quaternion normalization would show.
  const cubic = agBindChannel({
    targetID: 0, property: "weights", interpolation: "CUBICSPLINE", componentCount: 4,
    times: [0, 1], values: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0],
  }, 1);
  assert.ok(cubic, "four-weight cubic channel binds");
  agEvalChannel(cubic!, 0.5, out);
  assert.deepEqual([...out], [0.5, 0.5, 0, 0]);
});

test("clip sources bind in declaration order regardless of resolution order", async () => {
  const loaded = loadChunk();
  const nodes = () => [{ name: "Hips", translation: [0, 1, 0] }];
  const clip = (endX: number, duration: number) => ({
    name: "Walk", duration,
    channels: [{ targetID: 0, property: "translation", interpolation: "LINEAR", times: [0, 1], values: [0, 0, 0, endX, 0, 0] }],
  });
  const deferred: Record<string, AgDeferredGltf> = {};
  for (const src of ["a.glb", "b.glb"]) {
    let resolve: AgDeferredGltf["resolve"] = () => {};
    let reject: AgDeferredGltf["reject"] = () => {};
    const promise = new Promise<AgGltfAsset>((res, rej) => { resolve = res; reject = rej; });
    deferred[src] = { promise, resolve, reject };
  }
  (loaded.sandbox as unknown as AgTestGlobals).__gosx_scene3d_gltf_api = {
    sceneLoadGLTFModel: (src: string) => deferred[src].promise,
  };
  const m: AgFakeModel = {
    clips: { list: [], byName: new Map() }, n: 1, nodes: nodes(),
    record: { poseDirty: false }, sourcesRequested: false,
  };
  const targetMap = loaded.rigMapHumanoid(m.nodes, [], "auto", null);
  loaded.agAttachSources(m, [{ src: "a.glb" }, { src: "b.glb" }], targetMap);

  // B resolves first: nothing binds yet, because A is declared first.
  deferred["b.glb"].resolve({ nodes: nodes(), skins: [], animations: [clip(9, 5)] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(m.clips.list.length, 0, "B must wait for the earlier-declared source A");

  deferred["a.glb"].resolve({ nodes: nodes(), skins: [], animations: [clip(3, 2)] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(m.record.poseDirty, true);
  assert.deepEqual(m.clips.list.map((c) => c.duration), [2, 5], "clips bind in declaration order");
  const walk = m.clips.list[m.clips.byName.get("Walk")!];
  assert.equal(walk.duration, 2, "an unprefixed name selects the first declared source");
  const out = new Float64Array(4);
  loaded.agEvalChannel(walk.channels[0], 1, out);
  assert.equal(out[0], 3, "the bound Walk clip is A's, sampled at its end");
});
