import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(import.meta.url)("../runtime/node_modules/typescript");
const bridgeRaw = fs.readFileSync(path.join(here, "..", "runtime", "scene3d", "command-bridge.ts"), "utf8");
const runtimeRaw = fs.readFileSync(path.join(here, "..", "runtime", "scene3d", "command-runtime.ts"), "utf8");
const bridgeSource = ts.transpileModule(bridgeRaw, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const runtimeSource = ts.transpileModule(runtimeRaw, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

// Mirrors scene/command_ring.go + engine/ring.go wire layout.
const RING_MAGIC = 0x52585347;
const RING_VERSION = 1;
const HDR_WORDS = 16;
const RECORD_WORDS = 20;
const OP_TRANSFORM = 1;
const OP_VISIBILITY = 2;
const OP_SCALAR = 3;

type Context = import("node:vm").Context;
interface SceneCommand { kind: string | number; objectId: string; data?: { props?: object } }
type SceneCommands = SceneCommand[] | { commands: SceneCommand[] };
type RingVisitor = (op: number, id: number, arg0: number, arg1: number, view: DataView, payloadOffset: number, payloadWords: number) => boolean | void;
interface DispatchResult { applied?: boolean; fallback?: boolean; target?: string; count?: number }
type QueuedRing = Promise<number> & { binary: boolean; count: number };
// window.__gosx.scene3d
interface CommandAPI {
  decodeCommandRing(ring: ArrayBufferLike | Uint8Array, visit: RingVisitor, byteOffset?: number, byteLength?: number): number;
  dispatchCommands(target: string, cmds: SceneCommand[]): Promise<DispatchResult>;
  // Returns how many records it read (-1 for a ring that it cannot read), a promise of that number
  // while older commands of the mount are still pending, or the result of the fallback commands.
  applyCommandRing(
    target: string, ring: ArrayBufferLike | object[], options?: { byteOffset?: number; byteLength?: number; fallbackCommands?: object[] },
  ): number | QueuedRing | Promise<DispatchResult>;
}
interface BootOptions {
  mounts?: Record<string, { __gosxScene3DHandle: object }>;
  dispatchLog?: { target: string; cmds: SceneCommands }[];
  loadRuntime?: boolean; mockDispatch?: boolean;
}
interface BootedBridge { win: Context; api: CommandAPI; dispatchLog: { target: string; cmds: SceneCommands }[]; getPreloadCount(): number }

function bootBridge({ mounts = {}, dispatchLog = [], loadRuntime = true, mockDispatch = true }: BootOptions = {}): BootedBridge {
  const doc = {
    getElementById: (id: string) => mounts[id] || null,
  };
  let preloadCount = 0;
  const win: Context = {
    document: doc,
    SharedArrayBuffer,
    Atomics,
    __gosx: {},
  };
  const runtimeBridge = {
    dispatchCommands(target: string, cmds: SceneCommands) {
      dispatchLog.push({ target, cmds });
      return { fallback: true, target, count: Array.isArray(cmds) ? cmds.length : (cmds?.commands?.length || 0) };
    },
    applyCommandScripts() {},
  };
  const ensureSceneGatedFeatureLoaded = (name: string) => {
    if (name === "command") {
      preloadCount++;
      return Promise.resolve(win.__gosx_scene3d_command_bridge || runtimeBridge);
    }
    return Promise.resolve({});
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    SharedArrayBuffer,
    Atomics,
    DataView,
    Uint8Array,
    Uint32Array,
    Float32Array,
    ArrayBuffer,
    TextDecoder,
    Set,
    Map,
    WeakMap,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
    Array,
    Object,
    ensureSceneGatedFeatureLoaded,
  });
  if (loadRuntime) {
    vm.runInContext(runtimeSource, ctx, { filename: "command-runtime.ts" });
    if (mockDispatch) {
      win.__gosx_scene3d_command_bridge.dispatchCommands = runtimeBridge.dispatchCommands;
    }
  }
  vm.runInContext(bridgeSource, ctx, { filename: "command-bridge.ts" });
  return { win, api: win.__gosx.scene3d, dispatchLog, getPreloadCount: () => preloadCount };
}

function makeRing(capacityRecords: number, { shared = false, byteOffset = 0 } = {}) {
  const byteLength = (HDR_WORDS + capacityRecords * RECORD_WORDS) * 4;
  const ab = shared ? new SharedArrayBuffer(byteOffset + byteLength) : new ArrayBuffer(byteOffset + byteLength);
  const dv = new DataView(ab, byteOffset, byteLength);
  dv.setUint32(0, RING_MAGIC, true);
  dv.setUint32(4, RING_VERSION, true);
  dv.setUint32(8, capacityRecords, true);
  dv.setUint32(12, RECORD_WORDS, true);
  dv.setUint32(16, 0, true);
  dv.setUint32(20, 0, true);
  dv.setUint32(24, 0, true);
  dv.setUint32(28, 0, true);
  return { ab, dv, byteOffset, byteLength, cap: capacityRecords };
}

function pushRecord(ring: ReturnType<typeof makeRing>, op: number, id: number, arg0: number, arg1: number, floats: number[] = []) {
  const { dv, cap } = ring;
  const cap2 = cap * 2;
  const head = dv.getUint32(16, true);
  const tail = dv.getUint32(20, true);
  const used = head >= tail ? head - tail : cap2 - tail + head;
  if (used >= cap) {
    dv.setUint32(24, dv.getUint32(24, true) + 1, true);
    return false;
  }
  const slotOff = 64 + (head % cap) * RECORD_WORDS * 4;
  dv.setUint32(slotOff + 0, op, true);
  dv.setUint32(slotOff + 4, id, true);
  dv.setUint32(slotOff + 8, arg0, true);
  dv.setUint32(slotOff + 12, arg1, true);
  for (let i = 0; i < 16; i++) {
    dv.setFloat32(slotOff + 16 + i * 4, i < floats.length ? floats[i] : 0, true);
  }
  dv.setUint32(16, (head + 1) % cap2, true);
  return true;
}

test("command-bridge decodes Go CommandRing binary layout across wrap-around and unaligned WASM slices", () => {
  const { api } = bootBridge();
  // Unaligned byteOffset (66) tests pure DataView linear-memory decoding!
  const ring = makeRing(3, { byteOffset: 66 });

  const mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10.5, -2.25, 3.5, 1];
  assert.equal(pushRecord(ring, OP_TRANSFORM, 101, 0, 16, mat4), true);
  assert.equal(pushRecord(ring, OP_VISIBILITY, 102, 1, 0xff), true);
  assert.equal(pushRecord(ring, OP_SCALAR, 103, 7, 2, [0.25, 0.75]), true);
  assert.equal(pushRecord(ring, OP_VISIBILITY, 104, 0, 0), false);
  assert.equal(ring.dv.getUint32(24, true), 1);

  const firstPass: Record<"op" | "id" | "a0" | "a1" | "pw" | "f0" | "f12", number>[] = [];
  const consumed1 = api.decodeCommandRing(
    ring.ab,
    (op, id, a0, a1, dv, po, pw) => {
      if (firstPass.length === 2) return false; // stop before 3rd record
      firstPass.push({ op, id, a0, a1, pw, f0: dv.getFloat32(po, true), f12: dv.getFloat32(po + 48, true) });
    },
    ring.byteOffset,
    ring.byteLength,
  );
  assert.equal(consumed1, 2);
  assert.equal(ring.dv.getUint32(20, true), 2);
  assert.equal(firstPass[0].op, OP_TRANSFORM);
  assert.equal(firstPass[0].id, 101);
  assert.equal(firstPass[0].f12, 10.5);
  assert.equal(firstPass[1].op, OP_VISIBILITY);
  assert.equal(firstPass[1].id, 102);

  // Push 2 more records wrapping across ring capacity.
  assert.equal(pushRecord(ring, OP_TRANSFORM, 105, 1, 9, [1, 2, 3, 0.1, 0.2, 0.3, 2, 2, 2]), true);
  assert.equal(pushRecord(ring, OP_SCALAR, 106, 3, 1, [9.5]), true);

  const secondPass: Record<"op" | "id" | "a0" | "a1" | "f0" | "f1", number>[] = [];
  const consumed2 = api.decodeCommandRing(
    new Uint8Array(ring.ab, ring.byteOffset, ring.byteLength),
    (op, id, a0, a1, dv, po) => {
      secondPass.push({ op, id, a0, a1, f0: dv.getFloat32(po, true), f1: dv.getFloat32(po + 4, true) });
    },
  );
  assert.equal(consumed2, 3);
  assert.deepEqual(secondPass.map((r) => r.id), [103, 105, 106]);
  assert.equal(secondPass[0].f0, 0.25);
  assert.equal(secondPass[0].f1, 0.75);
  assert.equal(secondPass[1].f0, 1);
  assert.equal(secondPass[2].f0, 9.5);
  assert.equal(api.decodeCommandRing(ring.ab, () => {}, ring.byteOffset, ring.byteLength), 0);

  // Stop-on-false must NOT skip the rejected record, and throw-on-record must commit prior records cleanly.
  const partialRing = makeRing(4);
  pushRecord(partialRing, OP_VISIBILITY, 1, 1, 0);
  pushRecord(partialRing, OP_VISIBILITY, 2, 0, 0);
  pushRecord(partialRing, OP_SCALAR, 3, 2, 1, [9.5]);
  const stopSeen: number[][] = [];
  const consumedPartial = api.decodeCommandRing(partialRing.ab, (op, id) => {
    if (id === 2) return false;
    stopSeen.push([op, id]);
  }, partialRing.byteOffset, partialRing.byteLength);
  assert.equal(consumedPartial, 1);
  assert.deepEqual(stopSeen, [[OP_VISIBILITY, 1]]);
  const partialU32 = new Uint32Array(partialRing.ab, partialRing.byteOffset, 6);
  assert.equal(partialU32[5], 1, "tail must remain at rejected record #2");
  assert.throws(() => {
    api.decodeCommandRing(partialRing.ab, (op, id) => {
      if (id === 3) throw new Error("boom");
    }, partialRing.byteOffset, partialRing.byteLength);
  }, /boom/);
  assert.equal(partialU32[5], 2, "tail must advance past applied record #2 before throw on #3");

  // Reject bad magic or corrupt bounds.
  ring.dv.setUint32(0, 0xdeadbeef, true);
  assert.equal(api.decodeCommandRing(ring.ab, () => {}, ring.byteOffset, ring.byteLength), -1);
});

test("command-bridge decodes SharedArrayBuffer ring with Atomics and supports mount dispatch + JSON fallback", async () => {
  const mountSeen: number[][] = [];
  const mounts = {
    arena: {
      __gosxScene3DHandle: {
        applyRingCommand(op: number, id: number, a0: number, a1: number, dv: DataView, po: number) {
          mountSeen.push([op, id, a0, a1, dv.getFloat32(po, true)]);
        },
      },
    },
    jsonOnly: {
      __gosxScene3DHandle: {
        __gosxScene3DCommandReady: true,
        applyCommands(cmds: SceneCommand[]) {
          dispatchLog.push({ target: "jsonOnly", cmds });
        },
      },
    },
  };
  const dispatchLog: { target: string; cmds: SceneCommand[] }[] = [];
  const { api } = bootBridge({ mounts, dispatchLog });

  const sabRing = makeRing(4, { shared: true, byteOffset: 32 });
  pushRecord(sabRing, OP_SCALAR, 77, 2, 1, [4.25]);
  pushRecord(sabRing, OP_VISIBILITY, 88, 1, 0x0f);

  const res = api.applyCommandRing("arena", sabRing.ab, {
    byteOffset: sabRing.byteOffset,
    byteLength: sabRing.byteLength,
  });
  assert.equal(res, 2);
  const sabU32 = new Uint32Array(sabRing.ab, sabRing.byteOffset, 6);
  assert.equal(Atomics.load(sabU32, 5), 2);
  assert.deepEqual(mountSeen, [
    [OP_SCALAR, 77, 2, 1, 4.25],
    [OP_VISIBILITY, 88, 1, 0x0f, 0],
  ]);

  // Stock mount.ts handle (without applyRingCommand) translates binary ring records directly via applyCommands.
  const stockRing = makeRing(4);
  pushRecord(stockRing, OP_TRANSFORM, 55, 1, 9, [1, 2, 3, 0.25, 0.5, 0.75, 1, 1, 1]);
  pushRecord(stockRing, OP_VISIBILITY, 99, 1, 0);
  const stockCount = api.applyCommandRing("jsonOnly", stockRing.ab, {
    fallbackCommands: [{ kind: "setVisibility", objectId: "cube", visible: true }],
  });
  assert.equal(stockCount, 2);
  assert.equal(dispatchLog.length, 1);
  assert.equal(dispatchLog[0].cmds.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(dispatchLog[0].cmds[0])), {
    kind: 2,
    objectId: "55",
    data: { x: 1, y: 2, z: 3, rotationX: 0.25, rotationY: 0.5, rotationZ: 0.75, scaleX: 1, scaleY: 1, scaleZ: 1 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(dispatchLog[0].cmds[1])), {
    kind: 3,
    objectId: "99",
    data: { visible: true },
  });

  // Invalid binary ring falls back cleanly to fallbackCommands when supplied.
  const fbRes = await api.applyCommandRing("jsonOnly", new ArrayBuffer(8), {
    fallbackCommands: [{ kind: "setVisibility", objectId: "cube", visible: true }],
  }) as DispatchResult;
  assert.equal(fbRes.applied, true);
  assert.equal(dispatchLog.length, 2);

  // Direct JSON array fallback when no binary ring is supplied.
  const jsonRes = await api.applyCommandRing("jsonOnly", [{ kind: "removeObject", objectId: "old" }]) as DispatchResult;
  assert.equal(jsonRes.applied, true);
  assert.equal(dispatchLog.length, 3);
});

test("command-bridge serializes applyCommandRing behind pending async dispatchCommands queue", async () => {
  const order: string[][] = [];
  let releaseResolve!: () => void;
  const gate = new Promise<void>((r) => { releaseResolve = r; });
  const mounts = {
    asyncMount: {
      __gosxScene3DHandle: {
        __gosxScene3DCommandReady: true,
        applyCommands(cmds: SceneCommand[]) {
          order.push(cmds.map((c) => c.kind + ":" + c.objectId));
        },
      },
    },
  };
  const { api, win } = bootBridge({ mounts, mockDispatch: false });
  win.__gosx_scene3d_assets = {
    async resolveCommands(cmds: Required<SceneCommand>[]) {
      await gate;
      return cmds.map((c) => ({ ...c, data: { ...c.data, props: { ...c.data.props, vertices: [0, 0, 0] } } }));
    },
  };
  const pendingJson = api.dispatchCommands("asyncMount", [
    { kind: 1, objectId: "mesh1", data: { props: { verticesURL: "/mesh.bin" } } },
  ]);
  await Promise.resolve();
  const ring = makeRing(2);
  pushRecord(ring, OP_VISIBILITY, 42, 1, 0);
  const queuedRing = api.applyCommandRing("asyncMount", ring.ab) as QueuedRing;
  assert.equal(typeof queuedRing?.then, "function");
  // Synchronous consumption is exposed on the queued result: the tail has
  // already advanced even though application is still behind the gate.
  assert.equal(queuedRing.binary, true);
  assert.equal(queuedRing.count, 1);
  assert.equal(new Uint32Array(ring.ab, 0, 6)[5], 1);
  assert.equal(order.length, 0);
  releaseResolve();
  const [jsonOut, ringCount] = await Promise.all([pendingJson, queuedRing]);
  assert.equal(jsonOut.applied, true);
  assert.equal(ringCount, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(order)), [["1:mesh1"], ["3:42"]]);
});

test("command-bridge preloads command-runtime and routes fallbackCommands before runtime is loaded", async () => {
  const { api, dispatchLog, getPreloadCount } = bootBridge({ loadRuntime: false });
  const ring = makeRing(2);
  pushRecord(ring, OP_SCALAR, 11, 1, 0, [1.5]);

  assert.equal(api.decodeCommandRing(ring.ab, () => {}), -1);
  assert.equal(getPreloadCount(), 1);

  assert.equal(api.applyCommandRing("arena", ring.ab), -1);
  assert.equal(getPreloadCount(), 2);

  const fbRes = await api.applyCommandRing("arena", ring.ab, {
    fallbackCommands: [{ kind: "setVisibility", objectId: "hero", visible: true }],
  });
  assert.deepEqual(fbRes, { fallback: true, target: "arena", count: 1 });
  assert.equal(dispatchLog.length, 1);
  assert.ok(getPreloadCount() >= 3);
});
