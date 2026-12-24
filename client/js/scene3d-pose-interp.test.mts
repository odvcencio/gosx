import { createRequire } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// Timed pose frames (client/runtime/scene3d/pose-interp.ts): the page keeps
// the newest frames and applies interpolated poses from the mount's frame hook.

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const transpile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const directory = path.dirname(fileURLToPath(import.meta.url));
const read = (name: string) => fs.readFileSync(path.join(directory, "..", "runtime", "scene3d", name), "utf8");

type VMContext = import("node:vm").Context;
interface InstancePose {
  id: string; x: number; y: number; z: number; rotationX: number; rotationY: number; rotationZ: number;
  scaleX: number; scaleY: number; scaleZ: number; animation: string; animationTime: number; animationLoop: boolean;
}
interface PoseBatch { id: string; instances: InstancePose[] }
type PoseFrameHook = (frameMS: number, deltaMS: number, released?: boolean) => number;
interface TimedPoseStats { frames: number; applied: number; holds: number; rewinds: number; delayMS: number }
// The first timed frame sets the hook and the stats.
interface PoseHandle {
  __gosxScene3DCommandReady: boolean;
  applyCommands(commands?: object[]): void;
  applyPoseFrame(batches: PoseBatch[]): { applied: boolean; binary: boolean };
  setFrameHook(hook: PoseFrameHook): () => void;
  hook?: PoseFrameHook | null; hookSets?: number;
  __gosxTimedPoseStats?: TimedPoseStats;
}
interface PoseBridge {
  dispatchPoseFrame(handle: PoseHandle, frame: Uint8Array, options?: { at: number; step: number }): Promise<{ applied: boolean; timed?: boolean }>;
}
interface PoseInterpolation { blend(a: PoseBatch[], b: PoseBatch[], t: number, out: PoseBatch[]): PoseBatch[] }
interface PoseLoader { calls: number; executions: number; gated: boolean; failFirst: boolean; release: (() => void) | null }

function runtime(): { clock: { now: number }; bridge: PoseBridge; api: PoseInterpolation } {
  const clock = { now: 0 };
  const context: VMContext = {
    window: {}, document: {}, TextDecoder, Uint8Array, ArrayBuffer, DataView, Set, Map, WeakMap, Date, Promise, setTimeout, Math, Number,
    performance: { now: () => clock.now },
  };
  vm.createContext(context);
  vm.runInContext(transpile(read("pose-interp.ts")), context);
  vm.runInContext(transpile(read("command-runtime.ts")), context);
  return { clock, bridge: context.window.__gosx_scene3d_command_bridge, api: context.window.__gosx_scene3d_pose_interpolation };
}

// Loads command-runtime.ts alone (no pose-interp.ts) with a stubbed
// window.__gosx_load_pose_interp: an async loader that, when released,
// executes the transpiled pose-interp.ts in this same VM and returns
// window.__gosx_scene3d_pose_interp_api (its __gosx_scene3d_pose_interpolation).
// The stub counts invocations and executions separately so a caller that
// fails to coalesce concurrent loads is visible as calls > 1.
function lazyRuntime(
  { gated = false, failFirst = false }: { gated?: boolean; failFirst?: boolean } = {},
): { clock: { now: number }; bridge: PoseBridge; loader: PoseLoader; context: VMContext } {
  const clock = { now: 0 };
  const loader: PoseLoader = { calls: 0, executions: 0, gated, failFirst, release: null };
  let gate: Promise<void> | null = null;
  if (gated) {
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    loader.release = release;
  }
  const context: VMContext = {
    window: {}, document: {}, TextDecoder, Uint8Array, ArrayBuffer, DataView, Set, Map, WeakMap, Date, Promise, setTimeout, Math, Number,
    performance: { now: () => clock.now },
  };
  vm.createContext(context);
  context.window.__gosx_load_pose_interp = async () => {
    loader.calls++;
    if (loader.failFirst) { loader.failFirst = false; throw new Error("pose chunk failed"); }
    if (gate) await gate;
    if (!context.window.__gosx_scene3d_pose_interp_api) {
      loader.executions++;
      vm.runInContext(transpile(read("pose-interp.ts")), context);
      assert.ok(context.window.__gosx_scene3d_pose_interp_api, "pose-interp chunk must set __gosx_scene3d_pose_interp_api itself");
    }
    return context.window.__gosx_scene3d_pose_interp_api;
  };
  vm.runInContext(transpile(read("command-runtime.ts")), context);
  assert.equal(context.window.__gosx_scene3d_pose_interpolation, undefined, "pose-interp.ts must not be loaded eagerly");
  return { clock, bridge: context.window.__gosx_scene3d_command_bridge, loader, context };
}

interface PoseInstance { id: string; clip: string; x: number; ry?: number; t?: number }

// frame encodes one GSP2 frame: batch "units" with the given instances.
function frame(instances: PoseInstance[]): Uint8Array {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const id = (value: string) => { const chars = encoder.encode(value); bytes.push(chars.length & 255, chars.length >> 8, ...chars); };
  const u16 = (value: number) => bytes.push(value & 255, value >> 8);
  const f32 = (value: number) => { const data = new DataView(new ArrayBuffer(4)); data.setFloat32(0, value, true); bytes.push(...new Uint8Array(data.buffer)); };
  const clips = [...new Set(instances.map((i) => i.clip))];
  bytes.push(71, 83, 80, 50);
  u16(clips.length);
  clips.forEach(id);
  u16(1);
  id("units");
  u16(instances.length);
  for (const i of instances) {
    id(i.id);
    for (const v of [i.x, 0, 0, 0, i.ry || 0, 0, 1, 1, 1, i.t || 0]) f32(v);
    u16(clips.indexOf(i.clip) + 1);
    bytes.push(1);
  }
  return Uint8Array.from(bytes);
}

function mount() {
  const applied: PoseBatch[][] = [];
  const handle: PoseHandle = {
    __gosxScene3DCommandReady: true,
    applyCommands(_commands) { throw new Error("no commands expected"); },
    applyPoseFrame(batches) { applied.push(JSON.parse(JSON.stringify(batches))); return { applied: true, binary: true }; },
    setFrameHook(fn) { handle.hookSets = (handle.hookSets || 0) + 1; handle.hook = fn; return () => { handle.hook = null; }; },
  };
  return { handle, applied };
}

test("timed frames install the frame hook and the hook interpolates between ticks", async () => {
  const { clock, bridge } = runtime();
  const { handle, applied } = mount();
  clock.now = 1000;
  const r0 = await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 0, clip: "Run", t: 1 }]), { at: 1000, step: 100 });
  assert.equal(r0.timed, true);
  assert.equal(typeof handle.hook, "function", "the first timed frame takes the mount's frame hook");
  clock.now = 1100;
  await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 10, clip: "Run", t: 2 }]), { at: 1100, step: 100 });
  assert.equal(applied.length, 0, "frames are not applied on arrival");
  // offset = min(arrival - at) = 0; delay = step + 2 = 102. Draw at 1152 -> renderAt 1050.
  const alpha = handle.hook!(1152, 16);
  assert.ok(Math.abs(alpha - 0.5) < 1e-9, `alpha ${alpha}`);
  const pose = applied.at(-1)![0].instances[0];
  assert.ok(Math.abs(pose.x - 5) < 1e-6, `x ${pose.x}`);
  assert.ok(Math.abs(pose.animationTime - 1.5) < 1e-6, `clip time ${pose.animationTime}`);
  assert.equal(pose.animation, "Run");
  const stats = handle.__gosxTimedPoseStats!;
  assert.equal(stats.frames, 2);
  assert.equal(stats.applied, 1);
  assert.equal(stats.delayMS, 102);
});

test("rotation takes the shortest arc and a clip change switches at once", async () => {
  const { clock, bridge } = runtime();
  const { handle, applied } = mount();
  clock.now = 0;
  await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 0, ry: 3.0, clip: "Run", t: 5 }]), { at: 0, step: 50 });
  clock.now = 50;
  await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 0, ry: -3.0, clip: "Idle", t: 0.2 }]), { at: 50, step: 50 });
  handle.hook!(25 + 52, 16); // renderAt 25: halfway
  const pose = applied.at(-1)![0].instances[0];
  // 3.0 -> -3.0 the short way crosses pi: halfway is about +/-pi, not 0.
  assert.ok(Math.abs(Math.abs(pose.rotationY) - Math.PI) < 1e-3, `rotationY ${pose.rotationY}`);
  assert.equal(pose.animation, "Idle");
  assert.ok(Math.abs(pose.animationTime - 0.2) < 1e-6);
});

test("the hook holds the newest pose when frames stop, and a rewound frame replaces newer ones", async () => {
  const { clock, bridge } = runtime();
  const { handle, applied } = mount();
  for (let i = 0; i < 3; i++) {
    clock.now = i * 100;
    await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: i, clip: "Run" }]), { at: i * 100, step: 100 });
  }
  handle.hook!(900, 16);
  assert.equal(applied.at(-1)![0].instances[0].x, 2);
  assert.equal(handle.__gosxTimedPoseStats!.holds, 1);
  clock.now = 300;
  await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 7, clip: "Run" }]), { at: 100, step: 100 });
  assert.equal(handle.__gosxTimedPoseStats!.rewinds, 1);
  handle.hook!(900, 16);
  assert.equal(applied.at(-1)![0].instances[0].x, 7, "frames after the rewound time are gone");
});

test("a released hook drops its frames, and bad times reject", async () => {
  const { bridge } = runtime();
  const { handle, applied } = mount();
  await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 1, clip: "Run" }]), { at: 0, step: 10 });
  handle.hook!(0, 0, true);
  await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 2, clip: "Run" }]), { at: 5, step: 10 });
  handle.hook!(1000, 16);
  assert.equal(applied.at(-1)![0].instances[0].x, 2);
  await assert.rejects(bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 1, clip: "Run" }]), { at: 1, step: 0 }), /step > 0/);
});

test("blending reuses its output, so a drawn frame allocates nothing", () => {
  const { api } = runtime();
  const a = [{ id: "units", instances: [{ id: "a", x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1, animation: "Run", animationTime: 0, animationLoop: true }] }];
  const b = [{ id: "units", instances: [{ ...a[0].instances[0], x: 4, animationTime: 1 }] }];
  const out: PoseBatch[] = [];
  const first = api.blend(a, b, 0.25, out);
  const firstInstance = first[0].instances[0];
  const second = api.blend(a, b, 0.75, out);
  assert.equal(second, out);
  assert.equal(second[0].instances[0], firstInstance, "the same instance object is reused");
  assert.equal(second[0].instances[0].x, 3);
});

test("lazy chunk: untimed dispatch never loads pose-interp", async () => {
  const { clock, bridge, loader } = lazyRuntime();
  const { handle, applied } = mount();
  clock.now = 1000;
  await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 1, clip: "Run" }]));
  assert.equal(loader.calls, 0, "no load for an untimed frame");
  assert.equal(loader.executions, 0);
  assert.equal(handle.hookSets || 0, 0, "no frame hook installed");
  assert.equal(applied.length, 1, "the untimed frame is applied directly");
});

test("lazy chunk: concurrent timed dispatches coalesce to one load, one hook, both frames", async () => {
  const { clock, bridge, loader } = lazyRuntime({ gated: true });
  const { handle, applied } = mount();
  clock.now = 1000;
  const first = bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 0, clip: "Run", t: 1 }]), { at: 1000, step: 100 });
  const second = bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 10, clip: "Run", t: 2 }]), { at: 1100, step: 100 });
  loader.release!();
  const [r0, r1] = await Promise.all([first, second]);
  assert.equal(r0.timed, true);
  assert.equal(r1.timed, true);
  assert.equal(loader.calls, 1, "concurrent loads must coalesce into one loader call");
  assert.equal(loader.executions, 1, "pose-interp.ts executes exactly once");
  assert.equal(handle.hookSets, 1, "exactly one frame hook is installed");
  assert.equal(handle.__gosxTimedPoseStats!.frames, 2, "both queued frames accumulate");
  assert.equal(applied.length, 0, "frames are not applied on arrival");
  // Both frames are processed at fake time 1000, so arrivals are 1000/1000
  // vs at 1000/1100: offset = min(arrival - at) = -100, delay = 102.
  // Draw at 1052 -> renderAt 1050: halfway between the two frames.
  const alpha = handle.hook!(1052, 16);
  assert.ok(Math.abs(alpha - 0.5) < 1e-9, `alpha ${alpha}`);
  const pose = applied.at(-1)![0].instances[0];
  assert.ok(Math.abs(pose.x - 5) < 1e-6, `x ${pose.x}`);
});

test("lazy chunk: a load failure rejects the timed dispatch and the next dispatch retries", async () => {
  const { clock, bridge, loader } = lazyRuntime({ failFirst: true });
  const { handle, applied } = mount();
  clock.now = 1000;
  await assert.rejects(
    bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 0, clip: "Run", t: 1 }]), { at: 1000, step: 100 }),
    /pose chunk failed/,
  );
  assert.equal(loader.calls, 1);
  assert.equal(loader.executions, 0, "a failed load must not execute pose-interp");
  assert.equal(handle.hookSets || 0, 0, "no hook installed after a failed load");
  const retry = await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 4, clip: "Run", t: 1 }]), { at: 1000, step: 100 });
  assert.equal(retry.timed, true, "retry after failure loads and applies");
  assert.equal(loader.calls, 2, "the failed load is not cached; retry loads again");
  assert.equal(loader.executions, 1);
  assert.equal(handle.hookSets, 1);
  assert.equal(handle.__gosxTimedPoseStats!.frames, 1);
  handle.hook!(2000, 16);
  assert.ok(Math.abs(applied.at(-1)![0].instances[0].x - 4) < 1e-6);
});

test("built chunks: command alone stays untimed-only, a timed frame lazily loads the built pose-interp chunk once", async () => {
  const { builtFile } = await import("./built-runtime.mts");
  const commandChunk = fs.readFileSync(builtFile("bootstrap-feature-scene3d-command.js"), "utf8");
  const poseInterpChunk = fs.readFileSync(builtFile("bootstrap-feature-scene3d-pose-interp.js"), "utf8");
  const clock = { now: 0 };
  const context: VMContext = {
    window: {}, document: {}, console, TextDecoder, Uint8Array, ArrayBuffer, DataView, Set, Map, WeakMap, Date, Promise, setTimeout, Math, Number,
    performance: { now: () => clock.now },
  };
  vm.createContext(context);
  // The real command chunk alone: no pose-interpolation global is published.
  vm.runInContext(commandChunk, context, { filename: "bootstrap-feature-scene3d-command.js" });
  assert.equal(context.window.__gosx_scene3d_pose_interpolation, undefined, "built command chunk must not publish pose interpolation");
  assert.equal(context.window.__gosx_scene3d_pose_interp_api, undefined, "built command chunk must not publish the pose-interp api");
  const bridge: PoseBridge = context.window.__gosx_scene3d_command_bridge;
  assert.ok(bridge, "built command chunk must publish the command bridge");
  let loads = 0;
  context.window.__gosx_load_pose_interp = async () => {
    loads++;
    if (!context.window.__gosx_scene3d_pose_interp_api) {
      vm.runInContext(poseInterpChunk, context, { filename: "bootstrap-feature-scene3d-pose-interp.js" });
      assert.ok(context.window.__gosx_scene3d_pose_interp_api, "built pose-interp chunk must publish __gosx_scene3d_pose_interp_api");
    }
    return context.window.__gosx_scene3d_pose_interp_api;
  };
  const { handle, applied } = mount();
  clock.now = 1000;
  const untimed = await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 1, clip: "Run" }]));
  assert.notEqual(untimed.timed, true);
  assert.equal(loads, 0, "an untimed frame must not load the pose-interp chunk");
  assert.equal(handle.hookSets || 0, 0, "an untimed frame installs no frame hook");
  assert.equal(applied.length, 1, "the untimed frame is applied directly");
  const timed = await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 2, clip: "Run", t: 1 }]), { at: 1000, step: 100 });
  assert.equal(timed.timed, true, "a timed frame is dispatched as timed");
  assert.equal(loads, 1, "the first timed frame loads the pose-interp chunk exactly once");
  assert.equal(typeof handle.hook, "function", "the timed frame installs the mount frame hook");
  assert.ok(context.window.__gosx_scene3d_pose_interp_api, "the built pose-interp chunk published its api");
  assert.equal(context.window.__gosx_scene3d_pose_interpolation, context.window.__gosx_scene3d_pose_interp_api, "the published api is the interpolation global");
  const again = await bridge.dispatchPoseFrame(handle, frame([{ id: "a", x: 3, clip: "Run", t: 2 }]), { at: 1100, step: 100 });
  assert.equal(again.timed, true);
  assert.equal(loads, 1, "later timed frames do not reload the pose-interp chunk");
});
