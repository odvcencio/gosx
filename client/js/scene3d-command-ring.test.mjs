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

function bootBridge({ mounts = {}, dispatchLog = [], loadRuntime = true } = {}) {
  const doc = {
    getElementById: (id) => mounts[id] || null,
  };
  let preloadCount = 0;
  const win = {
    document: doc,
    SharedArrayBuffer,
    Atomics,
    __gosx: {},
  };
  const runtimeBridge = {
    dispatchCommands(target, cmds) {
      dispatchLog.push({ target, cmds });
      return { fallback: true, target, count: Array.isArray(cmds) ? cmds.length : (cmds?.commands?.length || 0) };
    },
    applyCommandScripts() {},
  };
  const ensureSceneGatedFeatureLoaded = (name) => {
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
    win.__gosx_scene3d_command_bridge.dispatchCommands = runtimeBridge.dispatchCommands;
  }
  vm.runInContext(bridgeSource, ctx, { filename: "command-bridge.ts" });
  return { win, api: win.__gosx.scene3d, dispatchLog, getPreloadCount: () => preloadCount };
}

function makeRing(capacityRecords, { shared = false, byteOffset = 0 } = {}) {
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

function pushRecord(ring, op, id, arg0, arg1, floats = []) {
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

  const firstPass = [];
  const consumed1 = api.decodeCommandRing(
    ring.ab,
    (op, id, a0, a1, dv, po, pw) => {
      firstPass.push({ op, id, a0, a1, pw, f0: dv.getFloat32(po, true), f12: dv.getFloat32(po + 48, true) });
      return firstPass.length < 2; // early-stop after 2 records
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

  const secondPass = [];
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

  // Reject bad magic or corrupt bounds.
  ring.dv.setUint32(0, 0xdeadbeef, true);
  assert.equal(api.decodeCommandRing(ring.ab, () => {}, ring.byteOffset, ring.byteLength), -1);
});

test("command-bridge decodes SharedArrayBuffer ring with Atomics and supports mount dispatch + JSON fallback", async () => {
  const mountSeen = [];
  const mounts = {
    arena: {
      __gosxScene3DHandle: {
        applyRingCommand(op, id, a0, a1, dv, po) {
          mountSeen.push([op, id, a0, a1, dv.getFloat32(po, true)]);
        },
      },
    },
    jsonOnly: {
      __gosxScene3DHandle: {
        __gosxScene3DCommandReady: true,
        applyCommands(cmds) {
          dispatchLog.push({ target: "jsonOnly", cmds });
        },
      },
    },
  };
  const dispatchLog = [];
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

  // Target without applyRingCommand falls back seamlessly to JSON dispatchCommands when fallbackCommands are supplied.
  const fbRing = makeRing(2);
  pushRecord(fbRing, OP_VISIBILITY, 99, 1, 0);
  const fbRes = await api.applyCommandRing("jsonOnly", fbRing.ab, {
    fallbackCommands: [{ kind: "setVisibility", objectId: "cube", visible: true }],
  });
  assert.equal(fbRes.applied, true);
  assert.equal(dispatchLog.length, 1);
  assert.equal(dispatchLog[0].cmds.length, 1);

  // Direct JSON array fallback when no binary ring is supplied.
  const jsonRes = await api.applyCommandRing("jsonOnly", [{ kind: "removeObject", objectId: "old" }]);
  assert.equal(jsonRes.applied, true);
  assert.equal(dispatchLog.length, 2);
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
