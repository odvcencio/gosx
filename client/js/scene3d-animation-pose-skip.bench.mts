// @ts-nocheck
// Run with: nice -n 10 node client/js/scene3d-animation-pose-skip.bench.mts
//
// Per-frame cost of the whole dispatch path for a crowd of skinned models:
// 22 moving characters (clip time advances every frame) and 40 held figures
// (identical frame data every frame, fixed placement) on a 60-joint rig,
// decoded, applied and posed in one frame (what mount.ts does for a Go frame).
// Also compares one dispatch of all 62 against one dispatch per set.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const read = (...p) => fs.readFileSync(path.join(here, ...p), "utf8");
const transpile = (s) => ts.transpileModule(s, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

// Run in the main realm, like the shipped chunk in a page. A vm sandbox
// would route every global read (Math, performance) through the sandbox's
// property interceptors, which a browser global does not have, and would
// overstate the cost severalfold.
const sandbox = globalThis;
sandbox.window = sandbox;
sandbox.document = { getElementById: () => null };
const quiet = console.warn;
console.warn = () => {};
vm.runInThisContext(transpile([
  read("bootstrap-src", "26n-feature-scene3d-animation-graph-prefix.ts"),
  read("..", "runtime", "scene3d", "animation-rig.ts"),
  read("..", "runtime", "scene3d", "ik.ts"),
  process.env.AG_SRC ? fs.readFileSync(process.env.AG_SRC, "utf8") : read("..", "runtime", "scene3d", "animation-graph.ts"),
  read("bootstrap-src", "26n-feature-scene3d-animation-graph-suffix.ts"),
].join("\n")), { filename: "bootstrap-feature-scene3d-animation-graph.js" });
console.warn = quiet;
const api = sandbox.__gosx_scene3d_animation_graph_api;
const F32 = Float32Array;
const U8 = Uint8Array;

// --- 60-joint humanoid ----------------------------------------------------
const nodes = [{ name: "Armature", children: [] }];
function add(name, parent, t) {
  const index = nodes.length;
  nodes.push({ name: "mixamorig:" + name, translation: t, children: [] });
  nodes[parent].children.push(index);
  return index;
}
const hips = add("Hips", 0, [0, 1, 0]);
const spine = add("Spine", hips, [0, 0.1, 0]), spine1 = add("Spine1", spine, [0, 0.12, 0]), spine2 = add("Spine2", spine1, [0, 0.12, 0]);
const neck = add("Neck", spine2, [0, 0.15, 0]), head = add("Head", neck, [0, 0.1, 0.02]);
add("HeadTop_End", head, [0, 0.18, 0]); add("LeftEye", head, [0.03, 0.06, 0.08]); add("RightEye", head, [-0.03, 0.06, 0.08]); add("Jaw", head, [0, -0.03, 0.05]);
for (const [side, sx] of [["Left", 1], ["Right", -1]]) {
  const shoulder = add(side + "Shoulder", spine2, [0.05 * sx, 0.12, 0]);
  const arm = add(side + "Arm", shoulder, [0.12 * sx, 0, 0]), fore = add(side + "ForeArm", arm, [0.26 * sx, 0, 0]), hand = add(side + "Hand", fore, [0.24 * sx, 0, 0]);
  for (const [finger, z] of [["Thumb", 0.03], ["Index", 0.02], ["Middle", 0], ["Ring", -0.02], ["Pinky", -0.04]]) {
    let parent = hand;
    const segments = finger === "Thumb" || finger === "Index" ? 4 : 3; // Mixamo end bones on two fingers
    for (let k = 1; k <= segments; k++) parent = add(side + "Hand" + finger + k, parent, [0.03 * sx, 0, k === 1 ? z : 0]);
  }
  const up = add(side + "UpLeg", hips, [0.09 * sx, -0.05, 0]), leg = add(side + "Leg", up, [0, -0.43, 0.02]), foot = add(side + "Foot", leg, [0, -0.42, -0.02]);
  add(side + "ToeBase", foot, [0, -0.05, 0.12]);
}
const jointCount = nodes.length - 1;
const joints = Array.from({ length: jointCount }, (_, i) => i + 1);
const ibm = new F32(jointCount * 16);
for (let j = 0; j < jointCount; j++) ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], j * 16);
const skins = [{ joints, inverseBindMatrices: ibm }];

function clip(name, duration, amplitude, seed) {
  const keys = Math.round(duration * 30) + 1;
  const channels = [];
  for (const node of joints) {
    const times = new F32(keys), values = new F32(keys * 4);
    for (let k = 0; k < keys; k++) {
      times[k] = (k / (keys - 1)) * duration;
      const a = Math.sin((k / (keys - 1)) * Math.PI * 2 + node * 0.3 + seed) * amplitude;
      values.set([Math.sin(a / 2), 0, 0, Math.cos(a / 2)], k * 4);
    }
    channels.push({ targetNode: node, property: "rotation", interpolation: "LINEAR", times, values });
  }
  const times = new F32(keys), values = new F32(keys * 3);
  for (let k = 0; k < keys; k++) { times[k] = (k / (keys - 1)) * duration; values.set([0, 1 + 0.03 * Math.sin(k), 0], k * 3); }
  channels.push({ targetNode: hips, property: "translation", interpolation: "LINEAR", times, values });
  return { name, duration, channels };
}
const clips = [clip("Walk", 1, 0.4, 0), clip("Run", 0.6, 0.7, 1), clip("Aim", 1, 0.2, 2), clip("Idle", 2, 0.05, 3)];


// --- 62 models through the real dispatch path ------------------------------
const sb = sandbox;
sb.__gosx_scene3d_animation_api = {
  configureSampledRecord() {},
  applyClipFrame() { return { applied: true, pending: false }; },
};
vm.runInContext(transpile(read("..", "runtime", "scene3d", "command-runtime.ts")), vm.createContext(sb));
const MOVERS = 22, HELD = 40;
const records = [];
for (let i = 0; i < MOVERS + HELD; i++) {
  records.push({ id: "m" + i, nodes, rootNodes: [0], skins: [{ joints, inverseBindMatrices: ibm }], model: {}, rootTransform: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i, 0, 0, 1]), poseDirty: false, __animGraphClips: clips, clipSampler: { pose() { return true; }, sample(_l, _c, out) { return out; } } });
}
const state = { _modelSkins: records };
const handle = {
  __gosxScene3DCommandReady: true,
  applyCommands() {},
  applyClipFrame(models) {
    return sb.__gosx_scene3d_command_bridge.applyMountedClipFrame(state, models, sb.__gosx_scene3d_animation_api, (rec) => { rec.clipSampler.pose(rec); }, () => {}, handle);
  },
};
sb.__gosx.engines = new Map([["scene", { handle }]]);
const scene3d = sb.__gosx.scene3d;

function enc(models) {
  const names = ["Walk", "Run"];
  const bytes = [];
  const u8 = (v) => bytes.push(v & 255), u16 = (v) => { u8(v); u8(v >> 8); }, u32 = (v) => { u16(v & 0xffff); u16(v >>> 16); };
  const f32 = (v) => { for (const x of new Uint8Array(new Float32Array([v]).buffer)) u8(x); };
  const str = (s) => { u16(s.length); for (const c of s) u8(c.charCodeAt(0)); };
  for (const c of "GSA2") u8(c.charCodeAt(0));
  u16(names.length); names.forEach(str);
  u16(models.length);
  for (const m of models) {
    str(m.id); u32(0); f32(1 / 60); u8(0);
    u8(1);
    f32(1); u8(2);
    u16(0); f32(m.t); f32(0.6); u8(1);
    u16(1); f32(m.t * 0.6); f32(0.4); u8(1);
    u8(0); u8(0);
  }
  return U8.from(bytes);
}
function frameFor(f, ids) {
  return enc(ids.map((i) => ({ id: "m" + i, t: i < MOVERS ? ((f / 60) + i * 0.05) % 1 : 0.25 })));
}
const all = Array.from({ length: MOVERS + HELD }, (_, i) => i);
const movers = all.slice(0, MOVERS), held = all.slice(MOVERS);
function run(mode, frames) {
  const samples = [];
  for (let f = 0; f < frames; f++) {
    const buf = mode === "all" ? [frameFor(f, all)] : [frameFor(f, movers), frameFor(f, held)];
    const t0 = performance.now();
    for (const b of buf) scene3d.dispatchAnimationFrame("scene", b);
    samples.push((performance.now() - t0) * 1000);
  }
  return samples;
}
function stats(samples) {
  samples.sort((a, b) => a - b);
  const pick = (q) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))];
  const mean = samples.reduce((s, v) => s + v, 0) / samples.length;
  return `mean ${mean.toFixed(0).padStart(6)}  p50 ${pick(0.5).toFixed(0).padStart(6)}  p95 ${pick(0.95).toFixed(0).padStart(6)} us`;
}
const N = Number(process.env.BENCH_FRAMES || 1500);
run("all", 300); run("split", 300);
console.log(`${MOVERS} moving + ${HELD} held models, ${jointCount}-joint rig (frame encode excluded from timing), ${N} frames`);
console.log("one dispatch of all 62   " + stats(run("all", N)));
console.log("two dispatches (22 + 40) " + stats(run("split", N)));

// --- Equality check: a checksum of every joint matrix after every frame ----
// The same script must print the same checksum before and after any change to
// the skip logic. Held figures change time every 37 frames, placement every
// frame for a few of them, and rig-less clips are sampled for 400 frames.
function equality() {
  let h = 2166136261 >>> 0;
  const words = (arr) => { const u = new Uint32Array(arr.buffer, arr.byteOffset, arr.length); for (let i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 16777619) >>> 0; } };
  for (const r of records) { r.skins[0].jointMatrices = null; r.rootTransform[12] = r.id.length; }
  for (let f = 0; f < 400; f++) {
    const ids = all.map((i) => ({ id: "m" + i, t: i < MOVERS ? ((f / 60) + i * 0.05) % 1 : 0.25 + 0.1 * Math.floor(f / 37) * (i % 3) }));
    for (let i = MOVERS; i < MOVERS + 5; i++) records[i].rootTransform[12] += 0.01;
    if (f === 200) records[MOVERS + 7].rootTransform[13] = 0.5;
    scene3d.dispatchAnimationFrame("scene", enc(ids));
    for (const r of records) words(r.skins[0].jointMatrices);
    if (process.env.AG_TRACE) console.log(f, records.map((r) => { const u = new Uint32Array(r.skins[0].jointMatrices.buffer); let x = 0; for (const v of u) x = (Math.imul(x ^ v, 16777619)) >>> 0; return x.toString(16); }).join(","));
  }
  return h.toString(16);
}
console.log("equality checksum " + equality());
