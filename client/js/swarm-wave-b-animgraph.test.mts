import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const transpile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const read = (...parts: string[]) => fs.readFileSync(path.join(here, ...parts), "utf8");

function loadGraphChunk(extra: Context = {}) {
  const sandbox: Context = { console: { warn() {}, error() {}, log() {} }, TextDecoder, performance, ...extra };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.document = { getElementById: () => null };
  const context = vm.createContext(sandbox);
  const source = [
    read("bootstrap-src", "26n-feature-scene3d-animation-graph-prefix.ts"),
    read("..", "runtime", "scene3d", "animation-rig.ts"),
    read("..", "runtime", "scene3d", "ik.ts"),
    read("..", "runtime", "scene3d", "animation-graph.ts"),
    read("bootstrap-src", "26n-feature-scene3d-animation-graph-suffix.ts"),
  ].join("\n");
  vm.runInContext(transpile(source), context, { filename: "bootstrap-feature-scene3d-animation-graph.js" });
  return { sandbox, api: sandbox.__gosx_scene3d_animation_graph_api };
}

function loadAnimationModule() {
  const sandbox: Context = {
    console: { warn() {}, error() {}, log() {} },
    Map,
    Set,
    Math,
    Float32Array,
    Float64Array,
    Uint8Array,
    Int32Array,
    Array,
    Number,
    String,
    Object,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const source = [
    read("bootstrap-src", "11-scene-math.ts"),
    read("..", "runtime", "scene3d", "animation.ts"),
    "window.__test_anim = { sceneAnimChannelWidth, sceneCreateClipSampler };",
  ].join("\n");
  vm.runInContext(transpile(source), vm.createContext(sandbox));
  return sandbox.__test_anim;
}

interface GraphSample { name: string; time: number; weight: number; loop: boolean }
interface GraphModel {
  readonly id: string;
  readonly detail?: number; readonly rigHash?: number; readonly dt?: number; readonly root?: number[]; readonly hold?: boolean;
  readonly layers?: { weight: number; samples: GraphSample[] }[];
  readonly morphs?: { nodeName?: string; weights: number[] }[];
}

function encodeFrameWithMorphs(models: GraphModel[]) {
  const names: string[] = [];
  const intern = (s: string) => {
    let idx = names.indexOf(s);
    if (idx < 0) {
      idx = names.length;
      names.push(s);
    }
    return idx;
  };
  for (const m of models) {
    for (const l of m.layers || []) {
      for (const s of l.samples) intern(s.name);
    }
    for (const mp of m.morphs || []) {
      if (mp.nodeName) intern(mp.nodeName);
    }
  }
  const bytes: number[] = [];
  const u8 = (v: number) => bytes.push(v & 255);
  const u16 = (v: number) => { u8(v); u8(v >> 8); };
  const u32 = (v: number) => { u16(v & 0xffff); u16(v >>> 16); };
  const f32 = (v: number) => { const b = new Uint8Array(new Float32Array([v]).buffer); for (const x of b) u8(x); };
  const str = (s: string) => { const b = Buffer.from(s, "utf8"); u16(b.length); for (const x of b) u8(x); };
  for (const c of "GSA2") u8(c.charCodeAt(0));
  u16(names.length);
  names.forEach(str);
  u16(models.length);
  for (const m of models) {
    const hasMorphs = Array.isArray(m.morphs) && m.morphs.length > 0;
    const flags = (m.detail || 0) | (m.root ? 4 : 0) | (m.hold ? 8 : 0) | (hasMorphs ? 32 : 0);
    str(m.id);
    u32(m.rigHash || 0);
    f32(m.dt || 0);
    u8(flags);
    if (m.root) m.root.forEach(f32);
    if (m.hold) continue;
    u8((m.layers || []).length);
    for (const l of m.layers || []) {
      f32(l.weight);
      u8(l.samples.length);
      for (const s of l.samples) {
        u16(names.indexOf(s.name));
        f32(s.time);
        f32(s.weight);
        u8(s.loop ? 1 : 0);
      }
    }
    u8(0); // ik
    u8(0); // look
    if (hasMorphs) {
      u16(m.morphs.length);
      for (const mp of m.morphs) {
        u16(mp.nodeName ? names.indexOf(mp.nodeName) : 0xffff);
        u16(mp.weights.length);
        for (const w of mp.weights) f32(w);
      }
    }
  }
  return Uint8Array.from(bytes);
}

function near(actual: number | number[] | Float32Array, expected: number | number[], tol: number, label: string) {
  const a = Array.isArray(actual) || ArrayBuffer.isView(actual) ? Array.from(actual) : [actual];
  const e = Array.isArray(expected) ? expected : [expected];
  assert.equal(a.length, e.length, label);
  for (let i = 0; i < a.length; i++) {
    assert.ok(Math.abs(a[i] - e[i]) <= tol, `${label}[${i}]: got ${a[i]}, want ${e[i]}`);
  }
}

test("GSA2 decodes bit-5 morph weights while keeping bit-7 invalid and golden frames compatible", () => {
  const { api } = loadGraphChunk();
  const decode = api.createDecoder();

  // Golden frame still decodes with morphCount === 0.
  const hex = fs.readFileSync(path.join(here, "..", "..", "motion", "animgraph", "testdata", "frame.golden.hex"), "utf8").trim();
  const golden = decode(Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16))));
  assert.equal(golden.models[0].morphCount, 0);
  assert.equal(golden.models[1].morphCount, 0);

  // Bit 7 (128) and hold+morph (8|32 = 40) are rejected; bit 4 now carries bone overrides.
  assert.throws(() => decode(encodeFrameWithMorphs([{ id: "a", detail: 128, layers: [] }])), /invalid animation graph model flags/);
  assert.throws(() => decode(encodeFrameWithMorphs([{ id: "a", root: [0, 0, 0, 0], hold: true, morphs: [{ nodeName: "", weights: [0.5] }] }])), /invalid animation graph model flags/);

  // Bit 5 (32) decodes both named nodes and default (0xffff) nodes.
  const bytes = encodeFrameWithMorphs([
    {
      id: "hero",
      layers: [{ weight: 1, samples: [{ name: "Idle", time: 0.25, weight: 1, loop: true }] }],
      morphs: [
        { nodeName: "Head", weights: [0.25, 0.75] },
        { nodeName: "", weights: [0.5] },
      ],
    },
  ]);
  const frame = decode(bytes);
  assert.equal(frame.count, 1);
  assert.equal(frame.models[0].morphCount, 2);
  assert.equal(frame.models[0].morphs[0].nodeName, "Head");
  near(frame.models[0].morphs[0].weights.subarray(0, 2), [0.25, 0.75], 1e-6, "Head morph weights");
  assert.equal(frame.models[0].morphs[1].nodeName, "");
  near(frame.models[0].morphs[1].weights.subarray(0, 1), [0.5], 1e-6, "default morph weight");
});

interface ClipSampler {
  pose(record: object): boolean;
  sample(layers: object[], count: number, out: Map<number, object>): Map<number, object>;
}
// configureSampledRecord adds the sampler.
interface AnimatedRecord {
  id: string; nodes: object[]; rootNodes: number[]; skins: object[]; morphTargets?: object[]; model: object;
  rootTransform?: Float32Array | null; clipSampler?: ClipSampler; __animGraphClips?: object[];
}

test("animation-graph applies Go morph weights and glTF clip weights channels to skinned and rigid targets", () => {
  const appliedCalls: Record<number, number[] | null>[] = [];
  const { sandbox, api } = loadGraphChunk({
    __gosx_scene3d_gltf_api: {
      applyMorphPose(entries: object[], animatedWeights: Map<number, { weights?: ArrayLike<number> } | null>) {
        const snap: Record<number, number[] | null> = {};
        if (animatedWeights && typeof animatedWeights.forEach === "function") {
          animatedWeights.forEach((v, k) => {
            snap[k] = v && v.weights ? Array.from(v.weights) : null;
          });
        }
        appliedCalls.push(snap);
      },
    },
  });
  sandbox.__gosx_scene3d_animation_api = {
    configureSampledRecord(_s: object, record: AnimatedRecord) { record.clipSampler = { pose() { return true; }, sample(_l, _c, out) { return out; } }; },
    applyClipFrame() { return { applied: true, pending: false }; },
  };
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "command-runtime.ts")), vm.createContext(sandbox));

  const nodes: object[] = [
    { name: "Root", children: [1] },
    { name: "Head", translation: [0, 1.6, 0] },
  ];
  const recordSkinned: AnimatedRecord = {
    id: "hero",
    nodes,
    rootNodes: [0],
    skins: [],
    morphTargets: [{ skinned: true, meta: { nodeIndex: 1, defaults: [0, 0] } }],
    model: {},
    rootTransform: null,
  };
  const state = { _modelSkins: [recordSkinned] };
  sandbox.__gosx_scene3d_animation_api.configureSampledRecord(state, recordSkinned, [], {});
  recordSkinned.__animGraphClips = [{
    name: "Smile",
    duration: 1,
    channels: [
      { targetNode: 1, property: "weights", interpolation: "LINEAR", componentCount: 2, times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 1, 0.5]) },
    ],
  }];
  const handle = {
    __gosxScene3DCommandReady: true,
    applyCommands() {},
    applyClipFrame(models: object[]) {
      return sandbox.__gosx_scene3d_command_bridge.applyMountedClipFrame(
        state,
        models,
        sandbox.__gosx_scene3d_animation_api,
        (rec: { clipSampler: ClipSampler }) => rec.clipSampler.pose(rec),
        () => {},
        handle
      );
    },
  };
  sandbox.__gosx.engines = new Map([["scene", { handle }]]);

  // 1. Go-evaluated GSA2 morph weights drive skinned morph targets in pose().
  const goBytes = encodeFrameWithMorphs([{
    id: "hero",
    layers: [{ weight: 1, samples: [{ name: "Smile", time: 0.2, weight: 1, loop: false }] }],
    morphs: [{ nodeName: "Head", weights: [0.4, 0.9] }],
  }]);
  assert.equal(sandbox.__gosx.scene3d.dispatchAnimationFrame("scene", goBytes).applied, true);
  assert.equal(appliedCalls.length, 1);
  near(appliedCalls[0][1]!, [0.4, 0.9], 1e-6, "Go morph weights applied to node 1");

  // 2. Without Go morph weights, glTF clip "weights" channel evaluates in JS.
  const clipBytes = encodeFrameWithMorphs([{
    id: "hero",
    layers: [{ weight: 1, samples: [{ name: "Smile", time: 0.5, weight: 1, loop: false }] }],
  }]);
  assert.equal(sandbox.__gosx.scene3d.dispatchAnimationFrame("scene", clipBytes).applied, true);
  assert.equal(appliedCalls.length, 2);
  near(appliedCalls[1][1]!, [0.5, 0.25], 1e-6, "JS clip morph weights applied to node 1");

  // 3. Non-skinned (rigid) morph target falls back to sample() and leaves TRS undefined on weights-only nodes.
  const mRigid = api.createModel({
    id: "rigid",
    nodes: [{ name: "Face", matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
    rootNodes: [0],
    skins: [],
    morphTargets: [{ skinned: false, meta: { nodeIndex: 0, defaults: [0, 0] } }],
    model: {},
  }, [{
    name: "Blink",
    duration: 1,
    channels: [{ targetNode: 0, property: "weights", interpolation: "STEP", times: new Float32Array([0, 0.5]), values: new Float32Array([0, 0, 0.2, 0.8]) }],
  }]);
  const rHolder = api.holder({}, "rigid");
  rHolder.data = api.copyModel(rHolder.data, api.createDecoder()(encodeFrameWithMorphs([{
    id: "rigid",
    layers: [{ weight: 1, samples: [{ name: "Blink", time: 0.5, weight: 1, loop: false }] }],
  }])).models[0]);
  rHolder.serial++;
  const recRigid: AnimatedRecord = {
    id: "rigid",
    nodes: [{ name: "Face" }],
    rootNodes: [0],
    skins: [],
    morphTargets: [{ skinned: false, meta: { nodeIndex: 0, defaults: [0, 0] } }],
    model: {},
    __animGraphClips: [{
      name: "Blink",
      duration: 1,
      channels: [{ targetNode: 0, property: "weights", interpolation: "STEP", times: new Float32Array([0, 0.5]), values: new Float32Array([0, 0, 0.2, 0.8]) }],
    }],
  };
  const rigidState = {};
  const rigidHolder = api.holder(rigidState, "rigid");
  rigidHolder.data = rHolder.data;
  rigidHolder.serial = 1;
  sandbox.__gosx_scene3d_animation_api.configureSampledRecord(rigidState, recRigid, recRigid.__animGraphClips, {});
  const poseUsed = recRigid.clipSampler!.pose(recRigid);
  assert.equal(poseUsed, false, "rigid morph target takes general sample() path");
  const out = new Map();
  recRigid.clipSampler!.sample([], 0, out);
  const entry = out.get(0);
  assert.equal(entry.translation, undefined);
  assert.equal(entry.rotation, undefined);
  assert.equal(entry.scale, undefined);
  near(entry.weights, [0.2, 0.8], 1e-6, "rigid sample() morph weights");
  void mRigid;
});

test("animation.ts infers morph channel width when componentCount is omitted", () => {
  const anim = loadAnimationModule();
  assert.equal(anim.sceneAnimChannelWidth({
    property: "weights",
    interpolation: "LINEAR",
    times: new Float32Array([0, 1]),
    values: new Float32Array([0.1, 0.9, 0.4, 0.6]),
  }), 2);
  assert.equal(anim.sceneAnimChannelWidth({
    property: "weights",
    interpolation: "CUBICSPLINE",
    times: new Float32Array([0, 1]),
    values: new Float32Array(12),
  }), 2);
});

test("JS spring-bone solver simulates gravity droop, bone length preservation, and sphere colliders", () => {
  const { api } = loadGraphChunk();
  const rig = {
    v: 1,
    humanoid: "none",
    bones: {},
    masks: [],
    layers: [],
    ik: [],
    lookAt: [],
    pelvis: { bone: "root", maxDrop: 0 },
    sources: [],
    springColliders: [{ name: "headCol", bone: "head", offset: [0, -0.1, -0.1], radius: 0.15 }],
    springs: [{
      name: "hair",
      bones: ["hair0", "hair1", "hair2"],
      stiffness: 0.5,
      drag: 0.4,
      gravityPower: 4.0,
      gravityDir: [0, -1, 0],
      hitRadius: 0.05,
      colliders: ["headCol"],
    }],
  };
  api.defineRig(42, JSON.stringify(rig));
  const nodes = [
    { name: "head", translation: [0, 1.5, 0], children: [1] },
    { name: "hair0", translation: [0, 0.15, -0.20], children: [2] },
    { name: "hair1", translation: [0, -0.25, 0], children: [3] },
    { name: "hair2", translation: [0, -0.25, 0] },
  ];
  const record: AnimatedRecord = { id: "springy", nodes, rootNodes: [0], skins: [], model: {}, rootTransform: null };
  const m = api.createModel(record, []);
  const holder = api.holder({}, "springy");
  const decode = api.createDecoder();

  for (let i = 0; i < 20; i++) {
    const z = -i * 0.03;
    record.rootTransform = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1]);
    holder.data = api.copyModel(holder.data, decode(encodeFrameWithMorphs([{
      id: "springy",
      rigHash: 42,
      dt: 1 / 60,
      layers: [],
    }])).models[0]);
    holder.serial++;
    api.evaluate(m, holder);
  }
  const pos = (node: number) => [m.world[node * 16 + 12], m.world[node * 16 + 13], m.world[node * 16 + 14]];
  const h0 = pos(1), h1 = pos(2), head = pos(0);
  const segLen = Math.hypot(h1[0] - h0[0], h1[1] - h0[1], h1[2] - h0[2]);
  near(segLen, 0.25, 1e-4, "spring bone length preserved");
  const colCenter = [head[0], head[1] - 0.1, head[2] - 0.1];
  const colDist = Math.hypot(h1[0] - colCenter[0], h1[1] - colCenter[1], h1[2] - colCenter[2]);
  assert.ok(colDist >= 0.20 - 1e-3, `hair1 penetrated sphere collider: dist=${colDist}`);
});

test("bind-pose delta retargeting transfers clips accurately across T-pose and A-pose rigs", () => {
  const { api } = loadGraphChunk();
  const qAxis = (ax: number, ay: number, az: number, angle: number) => {
    const s = Math.sin(angle / 2), l = Math.hypot(ax, ay, az);
    return [ax / l * s, ay / l * s, az / l * s, Math.cos(angle / 2)];
  };

  // Source rig in T-pose: LeftUpperArm along +X (0.3), LeftLowerArm along +X (0.25).
  const tPoseNodes = [
    { name: "Hips", translation: [0, 1.0, 0], children: [1] },
    { name: "LeftArm", translation: [0.2, 0.4, 0], children: [2] },
    { name: "LeftForeArm", translation: [0.3, 0, 0], children: [3] },
    { name: "LeftHand", translation: [0.25, 0, 0] },
  ];

  // Target rig 1: rotated-bone A-pose (LeftArm rotated -45 deg around Z in bind pose).
  const aRot = qAxis(0, 0, 1, -Math.PI / 4);
  const aPoseRotatedNodes = [
    { name: "hips", translation: [0, 1.0, 0], children: [1] },
    { name: "leftUpperArm", translation: [0.2, 0.4, 0], rotation: aRot, children: [2] },
    { name: "leftLowerArm", translation: [0.3, 0, 0], children: [3] },
    { name: "leftHand", translation: [0.25, 0, 0] },
  ];

  // Target rig 2: baked-position A-pose (identity rest rotations, limb offsets angled down -45 deg).
  const c45 = Math.SQRT1_2, s45 = Math.SQRT1_2;
  const aPoseBakedNodes = [
    { name: "hips", translation: [0, 1.0, 0], children: [1] },
    { name: "leftUpperArm", translation: [0.2, 0.4, 0], children: [2] },
    { name: "leftLowerArm", translation: [0.3 * c45, -0.3 * s45, 0], children: [3] },
    { name: "leftHand", translation: [0.25 * c45, -0.25 * s45, 0] },
  ];

  // Source clip: at t=0 arm is in rest T-pose; at t=1 upper arm raises +60 deg around world Z.
  const raise60 = qAxis(0, 0, 1, Math.PI / 3);
  const sourceClips = [{
    name: "Raise",
    duration: 1,
    channels: [
      { targetNode: 1, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, ...raise60]) },
      { targetNode: 2, property: "rotation", interpolation: "LINEAR", times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]) },
    ],
  }];

  const evalPose = (nodes: object[], clipList: { name: string }[], time: number) => {
    const m = api.createModel({ id: "r", nodes, rootNodes: [0], skins: [], model: { rootMotion: true }, rootTransform: null }, clipList);
    const holder = api.holder({}, "r");
    holder.data = api.copyModel(holder.data, api.createDecoder()(encodeFrameWithMorphs([{
      id: "r",
      layers: [{ weight: 1, samples: [{ name: clipList[0].name, time, weight: 1, loop: false }] }],
    }])).models[0]);
    api.evaluate(m, holder);
    return (node: number) => [m.world[node * 16 + 12], m.world[node * 16 + 13], m.world[node * 16 + 14]];
  };

  const sMap = api.mapHumanoid(tPoseNodes, [], "auto", null);
  for (const [label, targetNodes] of [["rotated A-pose", aPoseRotatedNodes], ["baked A-pose", aPoseBakedNodes]] as const) {
    const tMap = api.mapHumanoid(targetNodes, [], "auto", null);
    const retargeted = api.retargetClips({ nodes: tPoseNodes, animations: sourceClips }, sMap, { nodes: targetNodes }, tMap, "");
    for (const t of [0, 1]) {
      const srcPos = evalPose(tPoseNodes, sourceClips, t);
      const dstPos = evalPose(targetNodes, retargeted, t);
      for (const n of [1, 2, 3]) {
        near(dstPos(n), srcPos(n), 1e-5, `${label} t=${t} joint ${n}`);
      }
    }
  }
});
