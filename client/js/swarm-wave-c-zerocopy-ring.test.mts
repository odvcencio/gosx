import { transpileRuntimeSource } from "./runtime-source.ts";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import type { Context } from "node:vm";

const workerSource = transpileRuntimeSource("../runtime/host/engine-worker.ts");

const RING_MAGIC = 0x52585347;
const RING_VERSION = 1;
const HDR_WORDS = 16;
const RECORD_WORDS = 20;
const OP_TRANSFORM = 1;
const OP_VISIBILITY = 2;
const OP_SCALAR = 3;

interface WorkerMessage { t: string; buf?: ArrayBufferLike; [field: string]: unknown }
interface SentMessage { msg: WorkerMessage; transfer: Transferable[] }
type RingRecordHandler = (op: number, entityID: number, arg0: number, arg1: number, f32: Float32Array, payloadOff: number) => unknown;
interface PageEvent { type: string; detail?: unknown }
interface EngineWorkerHost {
  createRingReader(): { drain(buffer: ArrayBufferLike, onRecord: RingRecordHandler, byteOffset?: number, byteLength?: number): number };
  resolve(entry: object, options: object, loadRuntime: () => Promise<object>): Promise<{ factory(ctx: object): Promise<object> }>;
  get(id: string): { onRingCommand(fn: RingRecordHandler): () => void; stats(): { ringRecords: number } };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

class FakeWorker {
  declare static all: FakeWorker[];
  declare url: string; declare options: WorkerOptions | undefined;
  declare sent: SentMessage[];
  declare terminated: boolean;
  declare onmessage?: (event: { data: WorkerMessage }) => void;
  constructor(url: string, options?: WorkerOptions) {
    this.url = url;
    this.options = options;
    this.sent = [];
    this.terminated = false;
    FakeWorker.all.push(this);
  }
  postMessage(msg: WorkerMessage, transfer?: Transferable[]) { this.sent.push({ msg, transfer: transfer || [] }); }
  terminate() { this.terminated = true; }
  say(msg: WorkerMessage) { this.onmessage && this.onmessage({ data: msg }); }
}
FakeWorker.all = [];

interface BootedPage { win: Context; document: object; docEvents: PageEvent[]; signalWrites: [name: string, value: unknown][]; host: EngineWorkerHost }
function bootPage(opts: { mounts?: Record<string, object> } = {}): BootedPage {
  FakeWorker.all = [];
  const docEvents: PageEvent[] = [], signalWrites: BootedPage["signalWrites"] = [],
    listeners: Record<string, EventListener[]> = {};
  const win: Context = {
    __gosx: {
      reportIssue() {},
      document: { get: () => ({ assets: { runtime: { standardGoWasmExecPath: "/gosx/wasm_exec.js", bootstrapFeatureEngineWorkerPath: "/gosx/worker.js" } } }) },
    },
    __gosx_emit() {},
    __gosx_set_shared_signal: (name: string, json: string) => { signalWrites.push([name, JSON.parse(json)]); return ""; },
    Worker: FakeWorker,
    addEventListener() {},
    removeEventListener() {},
  };
  const document = {
    hidden: false,
    baseURI: "https://app.test/play/",
    currentScript: { src: "https://app.test/gosx/worker.js" },
    addEventListener(name: string, fn: EventListener) { (listeners[name] = listeners[name] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent(e: PageEvent) { docEvents.push(e); },
    getElementById: (id: string) => (opts.mounts && opts.mounts[id]) || null,
  };
  class CustomEvent { declare type: string; declare detail: unknown; constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init && init.detail; } }
  const context = vm.createContext({
    window: win, document, location: { href: "https://app.test/play/" }, console, URL, CustomEvent, AbortController,
    Worker: FakeWorker, performance: { timeOrigin: 1000, now: () => 5 },
    TextDecoder, TextEncoder, ArrayBuffer, SharedArrayBuffer, Atomics,
    Uint8Array, Uint32Array, Float32Array,
    JSON, Promise, Map, Set, Math, Number, String, Object, Array, Error,
    setTimeout, clearTimeout, setInterval, clearInterval, isFinite,
  });
  let factory!: (api: object) => void;
  win.__gosx_register_bootstrap_feature = (_name: string, f: typeof factory) => { factory = f; };
  vm.runInContext(workerSource, context, { filename: "engine-worker.ts" });
  factory({});
  return { win, document, docEvents, signalWrites, host: win.__gosx.engineWorker };
}

function bootWorker() {
  const posted: SentMessage[] = [];
  const scope: Context = {
    postMessage: (msg: WorkerMessage, transfer?: Transferable[]) => posted.push({ msg, transfer: transfer || [] }),
    performance: { timeOrigin: 5000, now: () => 10 },
    setTimeout: () => 1,
    clearTimeout() {},
    console, TextEncoder, TextDecoder, ArrayBuffer, SharedArrayBuffer, Atomics,
    Uint8Array, Uint32Array, Float32Array,
    Object, Array, Promise, JSON, Map, Set, Math, Number, String, Error,
    crypto: { getRandomValues: (a: Uint8Array) => { for (let i = 0; i < a.length; i++) a[i] = i + 1; return a; } },
    WebAssembly: { instantiate: async () => ({ instance: { fake: true } }) },
    fetch: async () => ({ ok: true, status: 200, clone() { return this; }, arrayBuffer: async () => new ArrayBuffer(8) }),
    importScripts() {
      scope.__gosx_standard_go_wasm_ctor = class {
        declare importObject: object; declare env: Record<string, string>;
        constructor() { this.importObject = {}; this.env = {}; }
        run() {
          scope.__gosx_register_go_wasm_engine_factory(this.env.GOSX_GO_WASM_REGISTRATION_TOKEN, "Sim", (ctx: object) => {
            scope.factoryCtx = ctx;
            return { dispose() {} };
          });
          return new Promise(() => {});
        }
      };
    },
  };
  scope.self = scope;
  vm.runInContext(workerSource, vm.createContext(scope), { filename: "engine-worker.ts" });
  return { scope, posted, send: (msg: WorkerMessage) => scope.onmessage({ data: msg }), of: (t: string) => posted.filter(p => p.msg.t === t) };
}

function makeRingBuffer(capacityRecords: number, { shared = false, prefixBytes = 0 } = {}) {
  const totalBytes = prefixBytes + (HDR_WORDS + capacityRecords * RECORD_WORDS) * 4;
  const ab = shared ? new SharedArrayBuffer(totalBytes) : new ArrayBuffer(totalBytes);
  const u32 = new Uint32Array(ab, prefixBytes, HDR_WORDS + capacityRecords * RECORD_WORDS);
  const f32 = new Float32Array(ab, prefixBytes, HDR_WORDS + capacityRecords * RECORD_WORDS);
  u32[0] = RING_MAGIC;
  u32[1] = RING_VERSION;
  u32[2] = capacityRecords;
  u32[3] = RECORD_WORDS;
  u32[4] = 0;
  u32[5] = 0;
  u32[6] = 0;
  u32[7] = 0;
  return { ab, u32, f32, byteOffset: prefixBytes, byteLength: u32.byteLength };
}

function writeRingRecord(ring: ReturnType<typeof makeRingBuffer>, op: number, entityID: number, arg0: number, arg1: number, floats: number[] = []) {
  const cap = ring.u32[2];
  const cap2 = cap * 2;
  const head = ring.u32[4];
  const tail = ring.u32[5];
  const used = head >= tail ? head - tail : cap2 - tail + head;
  if (used >= cap) {
    ring.u32[6]++;
    return false;
  }
  const idx = head >= cap ? head - cap : head;
  const base = HDR_WORDS + idx * RECORD_WORDS;
  ring.u32[base] = op;
  ring.u32[base + 1] = entityID;
  ring.u32[base + 2] = arg0;
  ring.u32[base + 3] = arg1;
  for (let i = 0; i < 16; i++) {
    ring.f32[base + 4 + i] = i < floats.length ? floats[i] : 0;
  }
  ring.u32[4] = head + 1 >= cap2 ? 0 : head + 1;
  return true;
}

test("engine-worker executes as plain JS and drains zero-copy ring records across wrap-around", () => {
  const page = bootPage();
  const reader = page.host.createRingReader();
  const ring = makeRingBuffer(3, { prefixBytes: 64 }); // simulate non-zero offset in linear memory

  // Fill 3, consume 2, write 2 more to wrap across capacity 3.
  assert.equal(writeRingRecord(ring, OP_TRANSFORM, 11, 0, 16, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1]), true);
  assert.equal(writeRingRecord(ring, OP_VISIBILITY, 12, 1, 0x0f), true);
  assert.equal(writeRingRecord(ring, OP_SCALAR, 13, 4, 2, [0.25, 0.75]), true);
  assert.equal(writeRingRecord(ring, OP_VISIBILITY, 14, 0, 0), false);
  assert.equal(ring.u32[6], 1, "full ring drops and increments dropped count");

  const seen: { op: number; id: number; a0: number; a1: number; v0: number; v12: number }[] = [];
  const c1 = reader.drain(ring.ab, (op, id, a0, a1, f32, pOff) => {
    seen.push({ op, id, a0, a1, v0: f32[pOff], v12: f32[pOff + 12] });
    return seen.length < 2; // early stop after 2 records
  }, ring.byteOffset, ring.byteLength);

  assert.equal(c1, 2);
  assert.equal(ring.u32[5], 2, "tail advances only for consumed records");
  assert.equal(seen[0].op, OP_TRANSFORM);
  assert.equal(seen[0].id, 11);
  assert.equal(seen[0].v12, 5);
  assert.equal(seen[1].op, OP_VISIBILITY);
  assert.equal(seen[1].id, 12);

  // Now 2 slots are free; push 2 more wrapping around [0..6).
  assert.equal(writeRingRecord(ring, OP_TRANSFORM, 15, 1, 9, [2, 3, 4, 0.1, 0.2, 0.3, 1, 1, 1]), true);
  assert.equal(writeRingRecord(ring, OP_SCALAR, 16, 2, 1, [9.5]), true);

  const seen2: { op: number; id: number; a0: number; a1: number; f0: number; f1: number }[] = [];
  const c2 = reader.drain(ring.ab, (op, id, a0, a1, f32, pOff) => {
    seen2.push({ op, id, a0, a1, f0: f32[pOff], f1: f32[pOff + 1] });
  }, ring.byteOffset, ring.byteLength);

  assert.equal(c2, 3);
  assert.equal(ring.u32[5], ring.u32[4], "tail catches head after full drain");
  assert.deepEqual(seen2.map(r => r.id), [13, 15, 16]);
  assert.equal(seen2[0].f0, 0.25);
  assert.equal(seen2[0].f1, 0.75);
  assert.equal(seen2[1].f0, 2);
  assert.equal(seen2[2].f0, 9.5);
  assert.equal(reader.drain(ring.ab, () => {}, ring.byteOffset, ring.byteLength), 0);
});

test("SharedArrayBuffer ring drains with Atomics and advances tail in shared memory", () => {
  const page = bootPage();
  const reader = page.host.createRingReader();
  const ring = makeRingBuffer(4, { shared: true });
  writeRingRecord(ring, OP_SCALAR, 77, 1, 3, [1.5, 2.5, 3.5]);
  writeRingRecord(ring, OP_VISIBILITY, 88, 1, 0);

  const got: number[][] = [];
  const count = reader.drain(ring.ab, (op, id, a0, a1, f32, pOff) => {
    got.push([op, id, a0, a1, f32[pOff], f32[pOff + 2]]);
  });
  assert.equal(count, 2);
  assert.equal(Atomics.load(ring.u32, 5), 2);
  assert.deepEqual(got, [
    [OP_SCALAR, 77, 1, 3, 1.5, 3.5],
    [OP_VISIBILITY, 88, 1, 0, 0, 0],
  ]);
});

test("page and worker bridge deliver zero-copy ring messages and keep WASM linear memory intact", async () => {
  const mountSeen: number[][] = [];
  const mount: { __gosxScene3DHandle: { applyRingCommand: RingRecordHandler } } = {
    __gosxScene3DHandle: {
      applyRingCommand(op, id, a0, a1, f32, pOff) {
        mountSeen.push([op, id, a0, a1, f32[pOff]]);
      },
    },
  };
  const page = bootPage({ mounts: { arena: mount } });
  const entry = { id: "sim0", component: "Sim", kind: "worker", programRef: "/sim.wasm", runtime: "go-wasm", thread: "worker", props: {}, capabilities: ["wasm"] };
  const resolved = page.host.resolve(entry, {}, async () => ({}));
  await tick();
  const worker = FakeWorker.all[0];
  worker.say({ t: "booted", v: 1 });
  const out = await resolved;
  const ctx = { isCurrent: () => true, setSignalsJSON() {}, setSignal() {}, getSignal() {}, subscribeSignalJSON: () => () => {}, scene3D: async () => null, navigate: async () => true, emit() {} };
  const handleP = out.factory(ctx);
  await tick();
  worker.say({ t: "mounted" });
  await handleP;

  const hostSeen: number[][] = [];
  const off = page.host.get("sim0").onRingCommand((op, id, a0) => hostSeen.push([op, id, a0]));

  // Worker posts a sub-slice of a simulated WASM linear memory buffer.
  const w = bootWorker();
  w.send({ t: "init", v: 1, id: "sim0", component: "Sim", kind: "worker", programRef: "https://app.test/sim.wasm", wasmExec: "https://app.test/wasm_exec.js", runtimeMode: "go-wasm", props: {}, capabilities: ["wasm"], requiredCapabilities: [], hidden: false, clock: { epochMs: 5100 }, frameHz: 60 });
  await tick(); await tick(); await tick();
  w.send({ t: "mount" });
  await tick(); await tick();

  const wasmRing = makeRingBuffer(4, { prefixBytes: 128 });
  writeRingRecord(wasmRing, OP_TRANSFORM, 501, 1, 9, [10, 20, 30, 0, 0, 0, 1, 1, 1]);
  writeRingRecord(wasmRing, OP_SCALAR, 502, 2, 1, [0.5]);
  const res = w.scope.__gosx.scene3d.applyCommandRing("arena", new Uint8Array(wasmRing.ab, wasmRing.byteOffset, wasmRing.byteLength));
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { applied: true, queued: true });
  const postedRing = w.of("ring")[0];
  assert.notEqual(postedRing.msg.buf, wasmRing.ab, "sub-view of larger linear memory is sliced instead of detaching whole heap");
  assert.equal(wasmRing.ab.byteLength > 0, true);

  // Deliver worker's posted ring message to the page host.
  worker.say(postedRing.msg);
  assert.deepEqual(mountSeen, [
    [OP_TRANSFORM, 501, 1, 9, 10],
    [OP_SCALAR, 502, 2, 1, 0.5],
  ]);
  assert.deepEqual(hostSeen, [
    [OP_TRANSFORM, 501, 1],
    [OP_SCALAR, 502, 2],
  ]);
  assert.equal(page.host.get("sim0").stats().ringRecords, 2);

  // Corrupt ring emits worker-frame-error without throwing.
  const bad = new Uint32Array(16);
  worker.say({ t: "frame", kind: "command-ring", target: "arena", buf: bad.buffer });
  assert.equal(page.docEvents.at(-1)!.type, "gosx:engine:worker-frame-error");
  off();
});

test("zero-copy ring drains 10,000 entity updates in one pass without JSON", () => {
  const page = bootPage();
  const reader = page.host.createRingReader();
  const ring = makeRingBuffer(10000);
  for (let i = 1; i <= 10000; i++) {
    writeRingRecord(ring, OP_TRANSFORM, i, 0, 16, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i * 0.5, 1, 2, 1]);
  }
  let count = 0;
  let lastID = 0;
  let lastX = 0;
  const drained = reader.drain(ring.ab, (op, id, _a0, _a1, f32, pOff) => {
    count++;
    lastID = id;
    lastX = f32[pOff + 12];
    if (op !== OP_TRANSFORM) throw new Error("unexpected op");
  });
  assert.equal(drained, 10000);
  assert.equal(count, 10000);
  assert.equal(lastID, 10000);
  assert.equal(lastX, 5000);
  assert.equal(ring.u32[5], 10000);
});
