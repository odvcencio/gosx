import { createRequire } from 'node:module';
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ts = createRequire(new URL('../runtime/package.json', import.meta.url))('typescript');
const transpile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const directory = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(directory, "..", "runtime", "scene3d", "command-runtime.ts"), "utf8");

function runtime(handle: any = undefined, extra: any = {}) {
  const context: any = { window: {}, document: {}, TextDecoder, Uint8Array, ArrayBuffer, DataView, Set, Map, Date, Promise, setTimeout, ...extra };
  vm.createContext(context);
  vm.runInContext(transpile(source), context);
  return { context, bridge: context.window.__gosx_scene3d_command_bridge, handle };
}

function frame(count: number = 1, options: any = {}): Uint8Array {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const id = (value: string) => { const chars = encoder.encode(value); bytes.push(chars.length, 0, ...chars); };
  const u16 = (value: number) => bytes.push(value & 255, value >> 8);
  const f32 = (value: number) => { const data = new DataView(new ArrayBuffer(4)); data.setFloat32(0, value, true); bytes.push(...new Uint8Array(data.buffer)); };
  bytes.push(71, 83, 80, 50); // GSP2
  u16(1); id(options.clip ?? "run"); // clip dictionary
  u16(options.duplicateBatch ? 2 : 1);
  for (let batch = 0; batch < (options.duplicateBatch ? 2 : 1); batch++) {
    id(options.batchID ?? "heroes"); u16(count);
    for (let index = 0; index < count; index++) {
      id(index === 0 || options.duplicateInstance ? options.instanceID ?? "hero" : `actor-${index}`);
      for (const value of [1.5, 2, 3, 0, 0.5, 0, 1, 1, 1, 0.25]) f32(value);
      u16(1); bytes.push(1);
    }
  }
  return Uint8Array.from(bytes);
}

test("GSP2 decoder carries transform and animation and rejects truncated frames", () => {
  const { bridge } = runtime();
  const decoded = bridge.decodePoseFrame(frame());
  assert.equal(decoded[0].id, "heroes");
  assert.equal(decoded[0].instances[0].x, 1.5);
  assert.equal(decoded[0].instances[0].animation, "run");
  assert.equal(decoded[0].instances[0].animationTime, 0.25);
  assert.equal(decoded[0].instances[0].animationLoop, true);
  assert.throws(() => bridge.decodePoseFrame(frame().subarray(0, -1)), /truncated/);
});

test("decoder reuses only exact short IDs and safely rejects invalid UTF-8", () => {
  const { bridge } = runtime();
  const first = bridge.decodePoseFrame(frame());
  assert.equal(first[0].instances[0].id, "hero");
  const changed = bridge.decodePoseFrame(frame(1, { clip: "walk", batchID: "villain", instanceID: "zero" }));
  assert.equal(changed[0].id, "villain");
  assert.equal(changed[0].instances[0].id, "zero");
  assert.equal(changed[0].instances[0].animation, "walk");

  const owned = Buffer.from(frame());
  bridge.decodePoseFrame(owned);
  owned[25] = "b".charCodeAt(0); // hero -> bero; the cache must own its bytes.
  const mutated = bridge.decodePoseFrame(Buffer.from(frame(1, { instanceID: "bero" })));
  assert.equal(mutated[0].instances[0].id, "bero");

  const invalid = frame();
  invalid[8] = 0xff;
  assert.throws(() => bridge.decodePoseFrame(invalid), /encoded data/);
  assert.equal(bridge.decodePoseFrame(frame())[0].instances[0].id, "hero");
});


test("duplicate packed batch and instance IDs are rejected before retained application", () => {
  const { bridge } = runtime();
  assert.throws(() => bridge.decodePoseFrame(frame(1, { duplicateBatch: true })), /duplicate Scene3D pose batch ID/);
  assert.throws(() => bridge.decodePoseFrame(frame(2, { duplicateInstance: true })), /duplicate Scene3D pose instance ID/);
});

test("GSP2 dispatch calls the retained pose path", async () => {
  const received: any[] = [];
  const handle: any = { __gosxScene3DCommandReady: true, applyCommands(_commands?: any) { throw new Error("JSON planner called"); }, applyPoseFrame(batches: any) { received.push(batches); return { applied: true }; } };
  const { bridge } = runtime(handle);
  const result = await bridge.dispatchPoseFrame(handle, frame());
  assert.equal(result.applied, true);
  assert.equal(received.length, 1);
});

test("pose rejection uses existing JSON command path when supplied", async () => {
  const commands = [{ kind: 11, data: { instancedGLBMeshes: [] } }];
  const handle: any = { __gosxScene3DCommandReady: true, applyPoseFrame() { throw new Error("membership-changed"); }, applyCommands(value: any) { assert.equal(value, commands); return { applied: true }; } };
  const { bridge } = runtime(handle);
  const result = await bridge.dispatchPoseFrame(handle, frame(), { fallbackCommands: commands });
  assert.equal(result.binary, false);
  assert.match(result.fallbackReason, /membership-changed/);
});

test("per-target queue orders prerequisite JSON and pose across overlapping frames", async () => {
  const order: any[] = [];
  let releaseFirst: any;
  let commandsSeen = 0;
  const handle: any = {
    __gosxScene3DCommandReady: true,
    applyCommands(_commands?: any) {
      order.push("commands");
      if (++commandsSeen === 1) return new Promise<void>((resolve: any) => { releaseFirst = resolve; });
      return Promise.resolve();
    },
    applyPoseFrame() { order.push("pose"); return { applied: true, binary: true }; },
  };
  const { bridge } = runtime(handle);
  const first = bridge.dispatchPoseFrame(handle, frame(), { beforeCommands: [{ kind: 5 }] });
  const second = bridge.dispatchPoseFrame(handle, frame(), { beforeCommands: [{ kind: 5 }] });
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.deepEqual(order, ["commands"]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["commands", "pose", "commands", "pose"]);
});

test("slow first frame keeps only the latest pending declaration and pose", async () => {
  const order: any[] = [];
  let releaseFirst: any;
  let commandsSeen = 0;
  const handle: any = {
    __gosxScene3DCommandReady: true,
    applyCommands(commands: any) {
      order.push(`commands-${commands[0].objectId}`);
      if (++commandsSeen === 1) return new Promise<void>((resolve: any) => { releaseFirst = resolve; });
      return undefined;
    },
    applyPoseFrame() { order.push("pose"); return { applied: true, binary: true }; },
  };
  const { bridge } = runtime(handle);
  const submit = (n: number) => bridge.dispatchPoseFrame(handle, frame(), { beforeCommands: [{ kind: 5, objectId: n }] });
  const first = submit(1), stale = submit(2), latest = submit(3);
  assert.equal((await stale).superseded, true);
  assert.deepEqual(order, ["commands-1"]);
  releaseFirst();
  await Promise.all([first, latest]);
  assert.deepEqual(order, ["commands-1", "pose", "commands-3", "pose"]);
  assert.equal(handle.__gosxPoseFrameStats.superseded, 1);
});

test("superseding a queued declaration carries its membership into the latest pose", async () => {
  let releaseFirst: any;
  const seenCommands: any[] = [];
  const handle: any = {
    __gosxScene3DCommandReady: true,
    applyCommands(commands: any) {
      seenCommands.push(commands);
      if (seenCommands.length === 1) return new Promise<void>((resolve: any) => { releaseFirst = resolve; });
      return undefined;
    },
    applyPoseFrame() { return { applied: true, binary: true }; },
  };
  const { bridge } = runtime(handle);
  const first = bridge.dispatchPoseFrame(handle, frame(), { beforeCommands: [{ kind: 5 }] });
  const membership = { kind: 11, data: { instancedGLBMeshes: [{ id: "heroes" }] } };
  const stale = bridge.dispatchPoseFrame(handle, frame(), { beforeCommands: [membership] });
  const latest = bridge.dispatchPoseFrame(handle, frame());
  assert.equal((await stale).superseded, true);
  releaseFirst();
  await Promise.all([first, latest]);
  assert.equal(seenCommands.length, 2);
  assert.equal(seenCommands[1][0], membership);
});

test("asynchronous pose failures update telemetry and emit a resync event", async () => {
  const events: any[] = [];
  class FakeCustomEvent { type: string; detail: any; constructor(type: string, options: any) { this.type = type; this.detail = options.detail; } }
  const handle: any = { __gosxScene3DCommandReady: true, applyCommands(_commands?: any) {}, applyPoseFrame() { throw new Error("retained pose unavailable"); } };
  const { bridge } = runtime(handle, { window: { dispatchEvent(event: any) { events.push(event); } }, CustomEvent: FakeCustomEvent });
  await assert.rejects(bridge.dispatchPoseFrame(handle, frame()), /retained pose unavailable/);
  assert.equal(handle.__gosxPoseFrameStats.errors, 1);
  assert.equal(handle.__gosxPoseFrameStats.lastError, "retained pose unavailable");
  assert.equal(events[0].type, "gosx:scene3d:pose-frame-error");
  assert.equal(events[0].detail.reason, "retained pose unavailable");
});

test("retained application updates clip and transform, then rolls back failed frames", () => {
  const { bridge } = runtime();
  const instance: any = { id: "hero", x: 0, animation: "idle", animationTime: 0, animationLoop: false };
  const state: any = { instancedGLBMeshes: [{ id: "heroes", instances: [instance] }], _hydratedModelRecords: {} };
  const handle: any = {};
  let rendered = 0;
  const poses = bridge.decodePoseFrame(frame());
  assert.equal(bridge.applyMountedPoseFrame(state, poses, () => true, () => rendered++, handle).binary, true);
  assert.equal(instance.x, 1.5);
  assert.equal(instance.animation, "run");
  assert.equal(rendered, 1);
  assert.equal(handle.__gosxPoseFrameStats.plannerCallsSkipped, 1);
  assert.throws(() => bridge.applyMountedPoseFrame(state, [{ id: "heroes", instances: [{ ...poses[0].instances[0], x: 8 }] }], () => false, () => rendered++, handle), /retained-pose-unavailable/);
  assert.equal(instance.x, 1.5);
  assert.equal(rendered, 1);
  assert.equal(handle.__gosxPoseFrameStats.rejected["retained-pose-unavailable"], 1);
});

test("one decoder serves a dense frame and reordered membership falls back without mutation", () => {
  let decoders = 0;
  class CountingDecoder extends TextDecoder { constructor(...args: any[]) { super(...args); decoders++; } }
  const { bridge } = runtime(null, { TextDecoder: CountingDecoder });
  const bytes = frame(500);
  const decoded = bridge.decodePoseFrame(bytes);
  assert.equal(decoders, 1);
  assert.equal(decoded[0].instances.length, 500);
  const first = { id: "hero", x: 0 }, second = { id: "other", x: 0 };
  const state: any = { instancedGLBMeshes: [{ id: "heroes", instances: [second, first] }], _hydratedModelRecords: {} };
  const handle: any = {};
  const reordered = [{ id: "heroes", instances: [{ ...decoded[0].instances[0], id: "hero" }, { ...decoded[0].instances[0], id: "other" }] }];
  assert.throws(() => bridge.applyMountedPoseFrame(state, reordered, () => true, () => {}, handle), /membership-order-changed/);
  assert.equal(first.x, 0);
  assert.equal(second.x, 0);
});

test("legacy retained pose application reaches the existing crowd animation rows", () => {
  const { context, bridge } = runtime();
  const rendererSource = fs.readFileSync(path.join(directory, "..", "runtime", "scene3d", "mount-webgl.ts"), "utf8");
  const start = rendererSource.indexOf("function scenePrepareRigidInstancePatch(");
  const end = rendererSource.indexOf("function sceneRigidMembershipModelID(", start);
  assert.ok(start > 0 && end > start);
  context.sceneHydrationModels = () => { throw Error('binary poses must not expand the whole declaration'); };
  context.sceneInstancedGLBMeshToModels = (batch: any) => batch.instances.map((instance: any) => ({ id: batch.id + '/' + instance.id, x: instance.x, _crowdPose: { animation: instance.animation, animationTime: instance.animationTime, animationLoop: instance.animationLoop } }));
  context.sceneModelTransformMatrix = (model: any) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, model.x, 0, 0, 1]);
  context.sceneRigidMembershipModelID = (model: any) => model.id;
  context.sceneRigidInstanceHydrationEligible = () => true;
  context.sceneRigidInstanceHydrationKey = (_state: any, model: any) => model.id;
  context.sceneReusableRigidInstance = () => true;
  context.sceneApplyModelSkinPose = () => { throw Error('unexpected CPU playback in palette-only fixture'); };
  context.sceneRigidMembershipScopeKey = () => "";
  context.sceneInstancedGLBHydrationTemplates = new WeakMap();
  context.sceneInstancedGLBTints = new WeakMap();
  const expand = context.sceneInstancedGLBMeshToModels;
  context.sceneInstancedGLBMeshToModels = (batch: any) => expand(batch).map((model: any) => {
    context.sceneInstancedGLBHydrationTemplates.set(model, 'hero-template');
    return model;
  });
  const crowdSource = fs.readFileSync(path.join(directory, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(transpile(crowdSource.slice(crowdSource.indexOf("  function sceneCommitCrowdPoseUpdates("), crowdSource.indexOf("  // ---- Batch parent"))), context);
  vm.runInContext(transpile(fs.readFileSync(path.join(directory, "..", "runtime", "scene3d", "model-pose-data.ts"), "utf8")), context);
  // Older cached command chunks lack the optional fast path. Keep this
  // transport/animation-row case on that supported fallback.
  bridge.tryRetainedBinaryInstancePoses = undefined;
  vm.runInContext(transpile(rendererSource.slice(start, end)), context);
  const atlas: any = { clips: new Map([["run", { start: 1, duration: 1, segments: 4 }]]), missingClips: new Set() };
  const rows = new Float32Array(3);
  const object: any = { _crowdMotion: { record: new Float32Array(24) }, _crowdSkin: { atlas, rows, poseRows(_atlas: any, pose: any, out: any) { out[0] = pose.animation === "run" ? 1 + pose.animationTime * 4 : 0; out[1] = pose.animationLoop ? 1 : 0; return out; } } };
  const staged = { objects: [object] };
  const state: any = { instancedGLBMeshes: [{ id: "heroes", instances: [{ id: "hero", x: 0, animation: "idle", animationTime: 0, animationLoop: false }] }], _hydratedModelRecords: { modelCount: 1, rigidInstances: new Map([["heroes/hero", staged]]), rigidInstancesByID: new Map([["heroes/hero", { key: 'heroes/hero', template: 'hero-template', scope: '', staged }]]) } };
  bridge.applyMountedPoseFrame(state, bridge.decodePoseFrame(frame()), context.sceneUpdateRigidInstancePoses, () => {}, {});
  assert.equal(object.parentMatrix[12], 1.5);
  assert.equal(object._crowdMotion, undefined, 'pose fallback returns the object to the legacy crowd shader');
  assert.deepEqual(Array.from(rows.slice(0, 2)), [2, 1]);
});


test("retained poses reuse only unchanged scalar declarations", () => {
  const { bridge } = runtime();
  const instance = { id: "unit", x: 0 };
  const batch: any = { id: "crowd", src: "a.glb", color: "red", instances: [instance] };
  const state = { instancedGLBMeshes: [batch] };
  const templates = new WeakMap();
  const original = {};
  const staged = { rigidInstanceModel: original, objects: [] };
  const key = "crowd/unit";
  const membership = { key, template: "a.glb:red", staged, scope: "" };
  templates.set(original, membership.template);
  const records = { rigidInstancesByID: new Map([[key, membership]]), rigidInstances: new Map([[key, staged]]) };
  let expansions = 0, commits = 0;
  const apply = () => bridge.tryRetainedBinaryInstancePoses(state, [batch], records, {
    scopeKey: () => "", templates, local: () => true, eligible: () => true,
    expand: (b: any) => {
      expansions++;
      const model = {};
      templates.set(model, b.src + ":" + (b.color.rgb || b.color) + (b.unlit ? ":flat" : ""));
      return [model];
    },
    clone: () => ({}), number: (v: any, d: number) => v ?? d,
    matrix: (model: any) => [model.x], prepare: () => ({ staged, poseRevision: commits }), commit: () => commits++,
  });
  assert.equal(apply(), true);
  instance.x = 4;
  assert.equal(apply(), true);
  assert.equal(expansions, 1);
  batch.unlit = true;
  assert.equal(apply(), false);
  delete batch.unlit;
  batch.src = "b.glb";
  assert.equal(apply(), false);
  batch.src = "a.glb";
  batch.color = { rgb: "red" };
  assert.equal(apply(), true);
  batch.color.rgb = "blue";
  assert.equal(apply(), false);
  assert.equal(commits, 3);
});

test("rigid pose staging samples shared atlas rows once without sharing committed storage", () => {
  const { context } = runtime();
  const src = fs.readFileSync(path.join(directory, "..", "runtime", "scene3d", "mount-webgl.ts"), "utf8");
  context.sceneInstancedGLBTints = new WeakMap();
  context.sceneInstancedGLBHydrationTemplates = new WeakMap();
  context.sceneReusableRigidInstance = () => true;
  vm.runInContext(transpile(src.slice(src.indexOf("function scenePrepareRigidInstancePatch("), src.indexOf("function sceneCommitRigidInstancePatch("))), context);
  const core = fs.readFileSync(path.join(directory, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(transpile(core.slice(core.indexOf("  function sceneCommitCrowdPoseUpdates("), core.indexOf("  // ---- Batch parent"))), context);
  let calls = 0;
  const sample = (atlas: any, pose: any, out: Float32Array) => {
    calls++;
    out[0] = atlas.row + pose.time;
    return out;
  };
  const atlas = { row: 2 };
  const make = (a: any, poseRows = sample) => ({ _crowdSkin: { atlas: a, poseRows, rows: new Float32Array(3), rev: 0 } });
  const objects = [make(atlas), make(atlas), make({ row: 8 }), make(atlas, (a, p, out) => sample(a, p, out).fill(7))];
  const prepare = (time: number) => context.scenePrepareRigidInstancePatch({}, { objects }, { _crowdPose: { time } }, []);
  const patch = prepare(1);
  assert.equal(calls, 3);
  assert.deepEqual(objects.map(o => o._crowdSkin.rows[0]), [0, 0, 0, 0]);
  context.sceneCommitCrowdPoseUpdates(patch.crowdRows);
  assert.deepEqual(objects.map(o => o._crowdSkin.rows[0]), [3, 3, 9, 7]);
  objects[0]._crowdSkin.rows[0] = 10;
  assert.equal(objects[1]._crowdSkin.rows[0], 3);
  objects[1]._crowdSkin.rows = new Float32Array(2);
  assert.equal(prepare(5), null);
  assert.equal(objects[0]._crowdSkin.rows[0], 10);
});

test("pending hydration advances compatible poses without replaying an older queued frame", async () => {
  let release: any;
  const seen: any[] = [];
  const handle: any = {
    __gosxScene3DCommandReady: true,
    applyCommands(_commands?: any) { return new Promise<void>((resolve: any) => { release = resolve; }); },
    applyPoseFrame(batches: any) { seen.push(batches[0].instances[0].x); return { applied: true, binary: true }; },
    applyPendingPoseFrame(batches: any) { seen.push(batches[0].instances[0].x); return { applied: true, binary: true }; },
  };
  const { bridge } = runtime(handle);
  // Find the first transform after the fixed dictionary, batch and instance IDs.
  const firstFrame = frame();
  const offset = 4 + 2 + 2 + 3 + 2 + 2 + 6 + 2 + 2 + 4;
  const moved = (x: number) => { const value = firstFrame.slice(); new DataView(value.buffer as ArrayBuffer).setFloat32(offset, x, true); return value; };
  const first = bridge.dispatchPoseFrame(handle, moved(1), { beforeCommands: [{ kind: 11 }] });
  for (let i = 0; i < 4; i++) await Promise.resolve();
  const middle = bridge.dispatchPoseFrame(handle, moved(2));
  const latest = bridge.dispatchPoseFrame(handle, moved(3));
  assert.deepEqual(seen, [2, 3], "pose progress must not wait for the cold asset");
  assert.equal((await middle).superseded, true);
  release();
  await Promise.all([first, latest]);
  assert.deepEqual(seen, [2, 3, 3], "the captured first pose must never roll back the actor");
});


test("a pending membership change advances matching committed identities only", () => {
  const { bridge } = runtime();
  const current = { id: "hero", x: 0 };
  const state: any = { _modelHydrationPromise: Promise.resolve(), _hydratedModelRecords: {},
    instancedGLBMeshes: [{ id: "heroes", instances: [current] }],
  };
  const batches = bridge.decodePoseFrame(frame(2));
  batches.push({ id: "future-batch", instances: [{ id: "future", x: 9 }] });
  const retained: any[] = [];
  const result = bridge.applyMountedPoseFrame(state, batches, (_state: any, _models: any, selected: any) => {
    for (const batch of selected) retained.push(...batch.instances.map((instance: any) => instance.id));
    return true;
  }, () => {}, {});
  assert.equal(result.binary, true);
  assert.equal(current.x, 1.5);
  assert.deepEqual(retained, ["hero"]);
  assert.equal(state.instancedGLBMeshes[0].instances.length, 1, "future instances must remain staged");
  state._modelHydrationPromise = null;
  assert.throws(() => bridge.applyMountedPoseFrame(state, batches, () => true, () => {}, {}), /membership-changed/);
});

test("pending matching indexes committed actors once for reversed poses and rolls back failures", () => {
  const { bridge } = runtime();
  const n = 4096;
  let idReads = 0;
  const committed = Array.from({ length: n }, (_value: any, index: number) => {
    const actor: any = { x: 0 };
    Object.defineProperty(actor, "id", { get() { idReads++; return `actor-${index}`; } });
    return actor;
  });
  const duplicate: any = { x: -1 };
  Object.defineProperty(duplicate, "id", { get() { idReads++; return "actor-0"; } });
  const state: any = { _modelHydrationPromise: Promise.resolve(), _hydratedModelRecords: {}, instancedGLBMeshes: [{ id: "heroes", instances: [...committed, duplicate] }] };
  const poses = (offset: number) => {
    const batch: any[] = [{ id: "missing-first", x: offset }];
    for (let index = n - 1; index >= 0; index--) batch.push({ id: `actor-${index}`, x: offset + index });
    batch.push({ id: "missing-last", x: offset });
    return [{ id: "heroes", instances: batch }];
  };
  let selected: any;
  idReads = 0;
  assert.equal(bridge.applyMountedPoseFrame(state, poses(1), (_state: any, _models: any, batches: any) => { selected = batches; return true; }, () => {}, {}).binary, true);
  assert.ok(idReads <= 5 * n, `expected <= ${5 * n} id reads, got ${idReads}`);
  assert.equal((selected as any)[0].instances.length, n);
  assert.deepEqual(Array.from((selected as any)[0].instances, (instance: any) => instance.id), Array.from({ length: n }, (_value: any, index: number) => `actor-${n - 1 - index}`));
  for (let index = 0; index < n; index++) assert.equal(committed[index].x, index + 1);
  assert.equal(duplicate.x, -1, "first committed match must win");
  idReads = 0;
  assert.throws(() => bridge.applyMountedPoseFrame(state, poses(100000), () => false, () => {}, {}), /retained-pose-unavailable/);
  assert.ok(idReads <= 5 * n, `expected <= ${5 * n} id reads, got ${idReads}`);
  for (let index = 0; index < n; index++) assert.equal(committed[index].x, index + 1);
});

test("retained pose writes and rollback preserve every transform and animation field", () => {
  const { bridge } = runtime();
  const base = { id: "hero", x: 1, y: 2, z: 3, rotationX: 4, rotationY: 5, rotationZ: 6,
    scaleX: 7, scaleY: 8, scaleZ: 9, animation: "idle", animationTime: 10, animationLoop: false };
  const moved = { id: "hero", x: 11, y: 12, z: 13, rotationX: 14, rotationY: 15, rotationZ: 16,
    scaleX: 17, scaleY: 18, scaleZ: 19, animation: "walk", animationTime: 20, animationLoop: true };
  const actor: any = { ...base };
  const state: any = { _hydratedModelRecords: {}, instancedGLBMeshes: [{ id: "a", instances: [actor] }] };
  const batch: any = [{ id: "a", instances: [moved] }];
  const handle: any = {};
  assert.throws(() => bridge.applyMountedPoseFrame(state, batch, () => false, () => {}, handle), /retained-pose-unavailable/);
  assert.deepEqual(actor, base);
  bridge.applyMountedPoseFrame(state, batch, () => true, () => {}, handle);
  assert.deepEqual(actor, moved);
});
