// Tests for the native-host channel of engine-worker.ts: the page runs the same
// protocol against a native engine in a desktop host (window.gosxDesktop) as
// against a Worker, and the islands' signals and calls cannot tell the two apart.
const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transpileRuntimeSource } = require("../../js/runtime-source.ts");

const source = transpileRuntimeSource("../runtime/host/engine-worker.ts");
const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));

// A message of the worker protocol (docs/engine-worker.md).
type WireMessage = import("./engine-worker.test.ts").WireMessage & { json?: string };
type EngineEntry = import("./engine-worker.test.ts").EngineEntry;
type PageHost = import("./engine-worker.test.ts").PageHost;
type PageListener = import("./engine-worker.test.ts").PageListener;
type PageWindow = import("./engine-worker.test.ts").PageWindow;
type PendingEngine = import("./engine-worker.test.ts").PendingEngine;
type SignalWrite<T = unknown> = import("./engine-worker.test.ts").SignalWrite<T>;
type StartedEngine = import("./engine-worker.test.ts").StartedEngine;
type ThreadReport = import("./engine-worker.test.ts").ThreadReport;

class FakeWorker {
  declare static all: FakeWorker[];
  declare url: string; declare options: WorkerOptions; declare sent: WireMessage[]; declare terminated: boolean;
  // The page sets both handlers right after it creates the worker.
  declare onmessage: (event: { data: WireMessage }) => void;
  declare onerror: (event: { message: string; preventDefault(): void }) => void;
  constructor(url: string, options: WorkerOptions) { this.url = url; this.options = options; this.sent = []; this.terminated = false; FakeWorker.all.push(this); }
  postMessage(msg: WireMessage) { this.sent.push(msg); }
  terminate() { this.terminated = true; }
}
FakeWorker.all = [];

// An attach request has the engine's id and start-up fields. A post has the id, the session and one message.
interface BridgePayload { id: string; session?: string; msg?: WireMessage }
interface AttachAnswer { v: number; session?: string }
type BridgeHandler = (event: { id: string; session?: string; msg: WireMessage }) => void;
interface FakeDesktop {
  calls: { method: string; payload: BridgePayload }[];
  sessions: Map<string, string>;
  attachAnswer(request: BridgePayload): AttachAnswer | Promise<AttachAnswer>;
  postError?(msg: WireMessage): boolean;
  call(method: string, payload: BridgePayload): Promise<AttachAnswer | undefined>;
  on(method: string, handler: BridgeHandler): () => void;
  listenerCount(method: string): number;
  hostSays(id: string, msg: WireMessage, session?: string): void;
  posts(): WireMessage[];
  postsOf(t: string): WireMessage[];
  discoveryCalls?: number;
  hasMethod?(method: string): boolean;
  refreshMethods?(): Promise<string[]>;
}
interface DesktopOptions {
  attachAnswer?: FakeDesktop["attachAnswer"]; omitSession?: boolean;
  discovery?: boolean; cachedMethods?: string[]; refreshedMethods?: string[]; refreshMethods?: () => Promise<string[]>;
}

// A desktop bridge whose host side is scripted by the test. It records the
// page's requests and lets the test answer them and emit host events.
function fakeDesktop(opts: DesktopOptions = {}) {
  const listeners = new Map<string, Set<BridgeHandler>>();
  const sessions = new Map<string, string>();
  let nextSession = 0;
  const api: FakeDesktop = {
    calls: [],
    sessions,
    attachAnswer: opts.attachAnswer || (() => ({ v: 2 })),
    call(method, payload) {
      api.calls.push({ method, payload });
      if (method === "gosx.engine.attach") {
        try {
          return Promise.resolve(api.attachAnswer(payload)).then(answer => {
            if (!answer || answer.v !== 2 || opts.omitSession) return answer;
            const session = String(++nextSession);
            sessions.set(payload.id, session);
            return {...answer, session};
          });
        } catch (error) { return Promise.reject(error); }
      }
      if (api.postError && method === "gosx.engine.post" && api.postError(payload.msg!)) return Promise.reject(Object.assign(new Error("post refused"), { code: "bridge.rate_limited" }));
      return Promise.resolve(undefined);
    },
    on(method, handler) {
      const set = listeners.get(method) || new Set();
      set.add(handler); listeners.set(method, set);
      return () => set.delete(handler);
    },
    listenerCount: method => (listeners.get(method) || new Set()).size,
    // Host to page: one event carrying a worker-protocol message.
    hostSays(id, msg, session = sessions.get(id)) { for (const fn of Array.from(listeners.get("gosx.engine.msg") || [])) fn({ id, session, msg }); },
    posts: () => api.calls.filter(c => c.method === "gosx.engine.post").map(c => c.payload.msg!),
    postsOf: t => api.posts().filter(m => m.t === t),
  };
  if (opts.discovery) {
    api.discoveryCalls = 0;
    api.hasMethod = method => (opts.cachedMethods || []).includes(method);
    api.refreshMethods = () => {
      api.discoveryCalls!++;
      return opts.refreshMethods ? opts.refreshMethods() : Promise.resolve(opts.refreshedMethods || []);
    };
  }
  return api;
}

function bootPage(opts: { noWorker?: boolean; desktop?: FakeDesktop; disableNative?: boolean } = {}) {
  FakeWorker.all = [];
  const issues: { code: string }[] = [], docEvents: { type: string }[] = [], signalWrites: SignalWrite[] = [], listeners: Record<string, PageListener[]> = {};
  const win: PageWindow & Record<string, unknown> = {
    __gosx: {
      reportIssue: i => issues.push(i),
      document: { get: () => ({ assets: { runtime: { standardGoWasmExecPath: "/x/wasm_exec.js", bootstrapFeatureEngineWorkerPath: "/x/worker.js" } } }) },
    },
    __gosx_emit: () => {},
    __gosx_set_shared_signal: (name: string, json: string) => { signalWrites.push([name, JSON.parse(json)]); return ""; },
    Worker: opts.noWorker ? undefined : FakeWorker,
    gosxDesktop: opts.desktop,
    __gosx_engine_native_disable: opts.disableNative,
    addEventListener() {}, removeEventListener() {},
  };
  const document = {
    hidden: false, baseURI: "https://app.test/play/", currentScript: { src: "https://app.test/x/worker.js" },
    addEventListener: (name: string, fn: PageListener) => { (listeners[name] = listeners[name] || []).push(fn); }, removeEventListener() {}, dispatchEvent: (e: { type: string }) => docEvents.push(e),
    getElementById: () => null,
  };
  class CustomEvent { declare type: string; declare detail: unknown; constructor(type: string, init?: CustomEventInit) { this.type = type; this.detail = init && init.detail; } }
  const context = vm.createContext({
    window: win, document, location: { href: "https://app.test/play/" }, console, URL, CustomEvent, Worker: win.Worker,
    performance: { timeOrigin: 1000, now: () => 5 }, TextDecoder, TextEncoder, ArrayBuffer, Uint8Array, JSON, Promise, Map, Set, Math, Number, String, Object, Array, Error,
    setTimeout, clearTimeout, setInterval, clearInterval, isFinite,
  });
  let factory!: (api: object) => void;
  win.__gosx_register_bootstrap_feature = (name, f) => { factory = f; };
  vm.runInContext(source, context, { filename: "engine-worker.ts" });
  factory({});
  const hide = (hidden: boolean) => { document.hidden = hidden; for (const fn of listeners.visibilitychange || []) fn({}); };
  return { win, signalWrites, issues, docEvents, hide, host: win.__gosx.engineWorker! };
}

const ENTRY: EngineEntry = { id: "gosx-engine-sim", component: "Sim", kind: "worker", programRef: "/gosx/engines/sim.wasm", runtime: "go-wasm", thread: "worker",
  props: { seed: 7 }, capabilities: ["wasm"] };

interface FakeContext extends ThreadReport {
  calls: unknown[][]; subs: { name: string; cb(json: string, name?: string): void }[];
  gone?: boolean; values?: Record<string, unknown>;
  isCurrent(): boolean;
  setSignalsJSON(text: string, changedOnly: boolean): void;
  setSignal(name: string, value: unknown): void;
  getSignal(name: string): unknown;
  subscribeSignalJSON(name: string, cb: (json: string, name?: string) => void): () => void;
}

function fakeCtx() {
  const ctx: FakeContext = {
    isCurrent: () => !ctx.gone, calls: [], subs: [],
    setSignalsJSON: (text, changedOnly) => ctx.calls.push(["setSignalsJSON", text, changedOnly]),
    setSignal: (name, value) => ctx.calls.push(["setSignal", name, value]),
    getSignal: name => ctx.values && ctx.values[name],
    subscribeSignalJSON: (name, cb) => { ctx.subs.push({ name, cb }); return () => { ctx.subs = ctx.subs.filter(s => s.name !== name); }; },
  };
  return ctx;
}

type FakePage = ReturnType<typeof bootPage>;
const statusOf = (page: FakePage) => (name?: string) => page.signalWrites.filter((w): w is SignalWrite<{ State: string; Thread: string }> => w[0] === "$gosx.engine." + ENTRY.id).map(w => w[1]);
interface CallResult { ID: number; Error: string }
const lastStatus = (page: FakePage) => { const all = statusOf(page)(); return all[all.length - 1]; };

// ---------------------------------------------------------------------------
// Choosing the transport
// ---------------------------------------------------------------------------

test("no desktop bridge: the Worker starts, as before", async () => {
  const page = bootPage({});
  assert.equal(page.host.nativeSupported(), false);
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  await tick();
  assert.equal(FakeWorker.all.length, 1);
  FakeWorker.all[0].onmessage({ data: { t: "booted", v: 1 } });
  await resolved;
});

test("late native registration is discovered by refreshMethods before attach", async () => {
  const desktop = fakeDesktop({ discovery: true, refreshedMethods: ["gosx.engine.post", "gosx.engine.attach"] });
  const page = bootPage({ desktop });
  const out = await page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  assert.equal(typeof out.factory, "function");
  assert.equal(desktop.discoveryCalls, 1);
  assert.equal(desktop.calls.filter(c => c.method === "gosx.engine.attach").length, 1);
  assert.equal(FakeWorker.all.length, 0);
});

test("a desktop host with a native engine runs it: attach, then booted, no Worker", async () => {
  const desktop = fakeDesktop();
  const page = bootPage({ desktop });
  assert.equal(page.host.nativeSupported(), true);
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  const out = await resolved;
  assert.equal(FakeWorker.all.length, 0, "a native engine needs no Worker");
  assert.equal(typeof out.factory, "function");
  const attach = desktop.calls.find(c => c.method === "gosx.engine.attach");
  assert.deepEqual(plain(attach!.payload), { id: "gosx-engine-sim", component: "Sim", props: { seed: 7 }, hidden: false });
  assert.equal(page.host.get(ENTRY.id)!.thread, "native");
  assert.equal(lastStatus(page).Thread, "native");
  assert.equal(lastStatus(page).State, "booting");
});

test("a successful method query with no native methods starts the Worker without a blind attach", async () => {
  const desktop = fakeDesktop({ discovery: true, refreshedMethods: [] });
  const page = bootPage({ desktop });
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  await tick();
  assert.equal(desktop.calls.filter(c => c.method === "gosx.engine.attach").length, 0);
  assert.equal(FakeWorker.all.length, 1);
  FakeWorker.all[0].onmessage({ data: { t: "booted", v: 1 } });
  await resolved;
  assert.equal(page.issues.length, 0);
});

test("a failed method query preserves legacy direct attach", async () => {
  const desktop = fakeDesktop({ discovery: true, refreshMethods: () => Promise.reject(new Error("query unavailable")) });
  const page = bootPage({ desktop });
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  await resolved;
  assert.equal(desktop.discoveryCalls, 1);
  assert.equal(desktop.calls.filter(c => c.method === "gosx.engine.attach").length, 1);
  assert.equal(FakeWorker.all.length, 0);
});

test("a host with no native engine for the component starts the Worker without a warning", async () => {
  const desktop = fakeDesktop({ attachAnswer: () => { throw Object.assign(new Error("no native engine"), { code: "engine.not_registered" }); } });
  const page = bootPage({ desktop });
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  await tick(); await tick();
  FakeWorker.all[0].onmessage({ data: { t: "booted", v: 1 } });
  await resolved;
  assert.equal(FakeWorker.all.length, 1, "falls back to the Worker");
  assert.equal(page.issues.length, 0, "the ordinary case is not an issue");
  assert.equal(desktop.listenerCount("gosx.engine.msg"), 0, "the failed attach released its listener");
});

test("host native-disabled starts the Worker without a warning", async () => {
  const desktop = fakeDesktop({ attachAnswer: () => { throw Object.assign(new Error("native disabled for Sim"), { code: "engine.native_disabled" }); } });
  const page = bootPage({ desktop });
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  await tick(); await tick();
  assert.equal(FakeWorker.all.length, 1);
  FakeWorker.all[0].onmessage({ data: { t: "booted", v: 1 } });
  await resolved;
  assert.equal(page.issues.length, 0);
});

test("a bridge without the engine methods also falls back quietly", async () => {
  const desktop = fakeDesktop({ attachAnswer: () => { throw Object.assign(new Error("not registered"), { code: "bridge.not_found" }); } });
  const page = bootPage({ desktop });
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  await tick(); await tick();
  FakeWorker.all[0].onmessage({ data: { t: "booted", v: 1 } });
  await resolved;
  assert.equal(FakeWorker.all.length, 1);
  assert.equal(page.issues.length, 0);
});

test("another attach failure falls back and reports a warning", async () => {
  const desktop = fakeDesktop({ attachAnswer: () => { throw Object.assign(new Error("host busy"), { code: "bridge.internal" }); } });
  const page = bootPage({ desktop });
  const resolved = page.host.resolve(ENTRY, {}, async () => assert.fail("no fallback"));
  await tick(); await tick();
  FakeWorker.all[0].onmessage({ data: { t: "booted", v: 1 } });
  await resolved;
  assert.equal(FakeWorker.all.length, 1);
  assert.equal(page.issues.length, 1);
  assert.equal(page.issues[0].code, "native-attach-failed");
});

test("a host speaking another protocol version is refused and the page falls back", async () => {
  const desktop = fakeDesktop({ attachAnswer: () => ({ v: 99 }) });
  const page = bootPage({ desktop, noWorker: true });
  const fallback = async () => ({ factory: () => ({}), moduleRecord: null });
  const out = await page.host.resolve(ENTRY, {}, fallback);
  assert.equal(typeof out.factory, "function");
  assert.equal(page.issues.filter(i => i.code === "worker-protocol").length, 1, "the mismatch is reported");
});

test("ForceWorkerFallback and the disable switch skip the native engine", async () => {
  for (const [entry, opts] of [[{ ...ENTRY, forceWorkerFallback: true }, {}], [ENTRY, { disableNative: true }]] as const) {
    const desktop = fakeDesktop();
    const page = bootPage({ desktop, ...opts });
    const resolved = page.host.resolve(entry, {}, async () => ({ factory: () => ({}), moduleRecord: null }));
    await tick(); await tick();
    if (FakeWorker.all[0]) FakeWorker.all[0].onmessage({ data: { t: "booted", v: 1 } });
    await resolved;
    assert.equal(desktop.calls.length, 0, "no bridge traffic");
  }
});

test("a required worker engine still runs natively when the host has it", async () => {
  const desktop = fakeDesktop();
  const page = bootPage({ desktop, noWorker: true });
  const out = await page.host.resolve({ ...ENTRY, workerMode: "required" }, {}, async () => assert.fail("no fallback"));
  assert.equal(typeof out.factory, "function");
  assert.equal(lastStatus(page).State, "booting");
});

// ---------------------------------------------------------------------------
// The same page behavior from both transports
// ---------------------------------------------------------------------------

interface Transport {
  name: string; thread: string; page: FakePage; worker?: FakeWorker; desktop?: FakeDesktop;
  start(entry?: EngineEntry): Promise<StartedEngine>;
  say(msg: WireMessage): void;
  batch(json: string, seq?: number): void;
  sent(): WireMessage[];
  sentOf(t: string): WireMessage[];
  crash(): void;
}

// Each transport gives the test the engine's side of the conversation.
function workerTransport(): Transport {
  const page = bootPage({});
  return {
    name: "worker", thread: "worker", page,
    async start(entry = ENTRY) {
      const resolved = page.host.resolve(entry, {}, async () => assert.fail("no fallback")) as Promise<StartedEngine>;
      await tick();
      this.worker = FakeWorker.all[0];
      this.worker.onmessage({ data: { t: "booted", v: 1 } });
      return resolved;
    },
    say(msg) { this.worker!.onmessage({ data: msg }); },
    // A view batch: a worker sends transferred bytes.
    batch(json, seq) { const buf = new TextEncoder().encode(json).buffer; this.say({ t: "signals", changedOnly: true, buf, seq }); },
    sent: () => FakeWorker.all[0].sent,
    sentOf(t) { return this.sent().filter(m => m.t === t); },
    crash() { this.worker!.onerror({ message: "oom", preventDefault() {} }); },
  };
}

function nativeTransport(): Transport & { desktop: FakeDesktop } {
  const desktop = fakeDesktop();
  const page = bootPage({ desktop, noWorker: true });
  return {
    name: "native", thread: "native", page, desktop,
    async start(entry = ENTRY) { return page.host.resolve(entry, {}, async () => assert.fail("no fallback")) as Promise<StartedEngine>; },
    say(msg) { desktop.hostSays(ENTRY.id, msg); },
    // A view batch: the native host sends text.
    batch(json, seq) { this.say({ t: "signals", changedOnly: true, text: json, seq }); },
    sent: () => desktop.posts(),
    sentOf(t) { return desktop.postsOf(t); },
    crash() { this.say({ t: "fatal", code: "engine-crashed", message: "the world is inconsistent" }); },
  };
}

async function mountOn(tr: Transport, entry = ENTRY) {
  const out = await tr.start(entry);
  const ctx = fakeCtx();
  const handleP = out.factory(ctx);
  await tick();
  assert.equal(tr.sentOf("mount").length, 1, tr.name + ": the page asks the engine to mount");
  tr.say({ t: "mounted" });
  const handle = await handleP;
  return { ctx, handle };
}

for (const make of [workerTransport, nativeTransport]) {
  const label = make().name;

  test(`${label}: status goes booting, running, disposed with the transport's thread`, async () => {
    const tr = make();
    const { handle } = await mountOn(tr);
    const states = statusOf(tr.page)().map(s => s.State + "/" + s.Thread);
    assert.deepEqual(states, ["booting/" + tr.thread, "running/" + tr.thread]);
    handle.dispose();
    await tick();
    assert.equal(tr.sentOf("dispose").length, 1);
    tr.say({ t: "disposed" });
    assert.equal(lastStatus(tr.page).State, "disposed");
    assert.equal(lastStatus(tr.page).Thread, tr.thread);
  });

  test(`${label}: a view batch applies once through the context and is acknowledged`, async () => {
    const tr = make();
    const { ctx } = await mountOn(tr);
    tr.batch('{"$bv.hud":{"Day":1}}', 3);
    assert.deepEqual(ctx.calls, [["setSignalsJSON", '{"$bv.hud":{"Day":1}}', true]]);
    assert.deepEqual(plain(tr.sentOf("ack")), [{ t: "ack", seq: 3, ok: true }]);
    assert.equal(tr.page.host.get(ENTRY.id)!.stats().signalBatches, 1);
  });

  test(`${label}: a batch the page rejects is acknowledged as rejected`, async () => {
    const tr = make();
    const { ctx } = await mountOn(tr);
    ctx.setSignalsJSON = () => { throw new Error("bad signal"); };
    tr.batch("{}", 1);
    assert.deepEqual(plain(tr.sentOf("ack")), [{ t: "ack", seq: 1, ok: false }]);
    assert.equal(tr.sentOf("fault").length, 1);
  });

  test(`${label}: subscriptions prime the engine with the current value and forward later writes`, async () => {
    const tr = make();
    const { ctx } = await mountOn(tr);
    ctx.values = { "$bv.cmd": { ID: 4 } };
    tr.say({ t: "subscribe", sid: 1, name: "$bv.cmd" });
    assert.deepEqual(plain(tr.sentOf("signal")), [{ t: "signal", sid: 1, name: "$bv.cmd", json: '{"ID":4}', initial: true }]);
    ctx.subs[ctx.subs.length - 1].cb('{"ID":5}', "$bv.cmd");
    assert.equal(tr.sentOf("signal")[1].json, '{"ID":5}');
    tr.say({ t: "unsubscribe", sid: 1 });
    assert.equal(ctx.subs.length, 0);
  });

  test(`${label}: a declared call channel gets the page timeout watchdog`, async () => {
    const tr = make();
    const { ctx } = await mountOn(tr);
    tr.say({ t: "calls", channel: "$bv.cmd", timeout: 20, recent: 4, zero: '{"ID":0,"Name":"","Error":"","Value":null,"Recent":null}' });
    // The page watches the call and result signals through the context.
    const callSub = ctx.subs.find(s => s.name === "$bv.cmd");
    assert.ok(callSub, "the page watches the call signal");
    callSub.cb('{"ID":1,"Name":"add"}');
    await sleep(60);
    const result = tr.page.signalWrites.filter((w): w is SignalWrite<CallResult> => w[0] === "$bv.cmd.result").map(w => w[1]);
    assert.equal(result.length, 1);
    assert.equal(result[0].ID, 1);
    assert.equal(result[0].Error, "timeout");
  });

  test(`${label}: a reply before the deadline cancels the watchdog`, async () => {
    const tr = make();
    const { ctx } = await mountOn(tr);
    tr.say({ t: "calls", channel: "$bv.cmd", timeout: 30, recent: 4, zero: "{}" });
    ctx.subs.find(s => s.name === "$bv.cmd")!.cb('{"ID":1,"Name":"add"}');
    ctx.subs.find(s => s.name === "$bv.cmd.result")!.cb('{"ID":1,"Value":{"Total":5}}');
    await sleep(70);
    assert.equal(tr.page.signalWrites.filter(w => w[0] === "$bv.cmd.result").length, 0, "no timeout written");
  });

  test(`${label}: a mailbox gets a watchdog for each call and loses the calls a reply covers`, async () => {
    const tr = make();
    const { ctx } = await mountOn(tr);
    tr.say({ t: "calls", channel: "$bv.cmd", timeout: 30, recent: 4, zero: "{}" });
    const mailbox = [{ ID: 1, Name: "a" }, { ID: 2, Name: "b" }, { ID: 3, Name: "c" }];
    ctx.values = { "$bv.cmd": mailbox };
    ctx.subs.find(s => s.name === "$bv.cmd")!.cb(JSON.stringify(mailbox));
    ctx.subs.find(s => s.name === "$bv.cmd.result")!.cb('{"ID":2,"Value":{"Total":5}}');
    const mailboxWrites = () => tr.page.signalWrites.filter(w => w[0] === "$bv.cmd").map(w => w[1]);
    assert.deepEqual(mailboxWrites(), [[{ ID: 3, Name: "c" }]], "calls 1 and 2 have a reply; call 3 stays listed");
    await sleep(70);
    const timeouts = tr.page.signalWrites.filter((w): w is SignalWrite<CallResult> => w[0] === "$bv.cmd.result").map(w => [w[1].ID, w[1].Error]);
    assert.deepEqual(timeouts, [[3, "timeout"]], "only the call without a reply times out");
  });

  test(`${label}: a crash fails pending and later calls with worker-crashed and sets the status`, async () => {
    const tr = make();
    const { ctx } = await mountOn(tr);
    tr.say({ t: "calls", channel: "$bv.cmd", timeout: 5000, recent: 4, zero: "{}" });
    const callSub = ctx.subs.find(s => s.name === "$bv.cmd")!;
    callSub.cb('{"ID":1,"Name":"add"}');
    tr.crash();
    await tick();
    const writes = () => tr.page.signalWrites.filter((w): w is SignalWrite<CallResult> => w[0] === "$bv.cmd.result").map(w => w[1]);
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].Error, "worker-crashed");
    assert.equal(lastStatus(tr.page).State, "crashed");
    callSub.cb('{"ID":2,"Name":"add"}');
    assert.equal(writes().length, 2);
    assert.equal(writes()[1].Error, "worker-crashed");
    assert.equal(tr.page.docEvents.some(e => e.type === "gosx:engine:worker-error"), true);
  });

  test(`${label}: a mount failure rejects the factory and marks the engine crashed`, async () => {
    const tr = make();
    const out = await tr.start();
    const handleP = out.factory(fakeCtx());
    await tick();
    tr.say({ t: "fatal", code: "engine-mount-failed", message: "no save file" });
    await assert.rejects(handleP, /no save file/);
    assert.equal(lastStatus(tr.page).State, "crashed");
  });

  test(`${label}: disposePage shuts a mounted engine down`, async () => {
    const tr = make();
    await mountOn(tr);
    tr.page.host.disposePage(new Set());
    await tick();
    assert.equal(tr.sentOf("dispose").length, 1);
  });

  test(`${label}: visibility reaches the engine`, async () => {
    const tr = make();
    await mountOn(tr);
    tr.page.hide(true);
    tr.page.hide(false);
    const seen = tr.sentOf("visibility");
    assert.deepEqual(seen.map(m => m.hidden), [true, false]);
    assert.equal(typeof seen[0].at, "number");
  });

  // wasm.ServeCallsAsync runs a handler only after the page has reported the mark
  // of the call (the ID it wrote to "<call signal>.started") on the engine's own
  // subscription to that signal. The page reports a change only if it applied the
  // write. These two facts of the page host are what that rule stands on: a
  // current engine hears about its own write, and an engine that the page began to
  // dispose hears nothing, because the page drops what it writes from then on.
  test(`${label}: the page reports an engine's own write to the engine, until it begins to dispose the engine`, async () => {
    const tr = make();
    const { ctx, handle } = await mountOn(tr);
    // The page's store tells every subscriber of a signal about a write to it.
    ctx.setSignalsJSON = (text, changedOnly) => {
      ctx.calls.push(["setSignalsJSON", text, changedOnly]);
      for (const [name, value] of Object.entries(JSON.parse(text))) {
        for (const sub of ctx.subs.filter(s => s.name === name)) sub.cb(JSON.stringify(value), name);
      }
    };
    tr.say({ t: "subscribe", sid: 1, name: "$bv.save.started" });
    const reports = () => tr.sentOf("signal").filter(m => m.name === "$bv.save.started").map(m => m.json);

    tr.batch('{"$bv.save.started":1}');
    assert.deepEqual(reports(), ["1"], "the page applied the write and told the engine");

    // The runtime revokes the engine's context, then calls the handle's dispose.
    ctx.gone = true;
    handle.dispose();
    await tick();
    assert.equal(tr.sentOf("dispose").length, 1, "the page asked the engine to dispose");
    // The engine has not handled the request yet: it writes the mark of the next call.
    tr.batch('{"$bv.save.started":2}');
    assert.deepEqual(reports(), ["1"], "the page told the engine nothing about a write it dropped");
    assert.equal(ctx.calls.filter(c => c[0] === "setSignalsJSON").length, 1, "the page applied only the first write");
    tr.say({ t: "disposed" });
  });
}

// ---------------------------------------------------------------------------
// Native-only behavior
// ---------------------------------------------------------------------------

test("native and worker transports preserve mount, view, call, ack and dispose parity", async () => {
  const traces: object[] = [];
  for (const make of [workerTransport, nativeTransport]) {
    const tr = make();
    const { ctx, handle } = await mountOn(tr);
    tr.batch('{"$bv.hud":{"Day":1}}', 3);
    tr.say({ t: "calls", channel: "$bv.cmd", timeout: 1000, recent: 4, zero: "{}" });
    const command = ctx.subs.find(s => s.name === "$bv.cmd");
    const result = ctx.subs.find(s => s.name === "$bv.cmd.result");
    assert.ok(command && result, tr.name + ": call channel subscribed");
    command.cb('{"ID":1,"Name":"add"}');
    let callResult: unknown;
    const deliverResult = result.cb;
    result.cb = encoded => { callResult = JSON.parse(encoded); deliverResult(encoded); };
    const expectedCallResult = { ID: 1, Name: "add", Value: { Total: 5 }, Error: "", Recent: [] };
    result.cb(JSON.stringify(expectedCallResult));
    handle.dispose();
    await tick();
    tr.say({ t: "disposed" });
    traces.push({
      mount: tr.sentOf("mount").map(plain),
      signals: ctx.calls.filter(c => c[0] === "setSignalsJSON"),
      ack: tr.sentOf("ack").map(m => ({ t: m.t, seq: m.seq, ok: m.ok })),
      callResult,
      status: lastStatus(tr.page).State,
      listeners: tr.desktop ? tr.desktop.listenerCount("gosx.engine.msg") : 0,
    });
  }
  assert.deepEqual(traces[0], traces[1]);
});

test("native: only protocol messages cross the bridge, in order, with the engine id", async () => {
  const tr = nativeTransport();
  await mountOn(tr);
  const posts = tr.desktop.calls.filter(c => c.method === "gosx.engine.post");
  assert.ok(posts.every(c => c.payload.id === ENTRY.id));
  assert.deepEqual(posts.map(c => c.payload.msg!.t), ["mount"]);
  // The page forwards input and app messages to a Worker; a native engine has no use for them.
  const rec = tr.page.host.get(ENTRY.id)!;
  rec.worker.postMessage({ t: "input", ev: { kind: "key" } });
  rec.worker.postMessage({ t: "app", name: "x" });
  rec.worker.postMessage({ t: "net.state" });
  assert.equal(tr.desktop.calls.filter(c => c.method === "gosx.engine.post").length, 1);
});

test("native: events for another engine id are ignored", async () => {
  const tr = nativeTransport();
  const { ctx } = await mountOn(tr);
  tr.desktop.hostSays("someone-else", { t: "signals", changedOnly: true, text: '{"$x":1}', seq: 1 });
  assert.deepEqual(ctx.calls, []);
});

test("native: a refused mount post is a mount failure; a refused dispose still ends the engine", async () => {
  const tr = nativeTransport();
  tr.desktop.postError = msg => msg.t === "mount";
  const out = await tr.start();
  const handleP = out.factory(fakeCtx());
  await assert.rejects(handleP, /post refused/);
  assert.equal(lastStatus(tr.page).State, "crashed");

  const tr2 = nativeTransport();
  tr2.desktop.postError = msg => msg.t === "dispose";
  const { handle } = await mountOn(tr2);
  handle.dispose();
  await tick(); await tick();
  assert.equal(lastStatus(tr2.page).State, "disposed");
});

test("native: ending the page record without a dispose still tells the host and drops the listener", async () => {
  const tr = nativeTransport();
  await mountOn(tr);
  assert.equal(tr.desktop.listenerCount("gosx.engine.msg"), 1);
  tr.page.host.get(ENTRY.id)!.terminate();
  await tick();
  assert.equal(tr.sentOf("dispose").length, 1);
  assert.equal(tr.desktop.listenerCount("gosx.engine.msg"), 0);
});

test("native: a call written while the engine mounts is handled from the current value", async () => {
  const tr = nativeTransport();
  const { ctx } = await mountOn(tr);
  ctx.values = { "$bv.cmd": { ID: 2, Name: "add" } };
  tr.say({ t: "subscribe", sid: 7, name: "$bv.cmd" });
  const primed = tr.sentOf("signal")[0];
  assert.equal(primed.sid, 7);
  assert.equal(primed.initial, true);
  assert.deepEqual(JSON.parse(primed.json!), { ID: 2, Name: "add" });
});

test("native: cancelled pending attach disposes only its late host session", async () => {
  let finishAttach!: (answer: AttachAnswer) => void;
  const desktop = fakeDesktop({attachAnswer: () => new Promise(resolve => { finishAttach = resolve; })});
  const page = bootPage({desktop, noWorker:true});
  const pending: PendingEngine = {};
  const resolved = page.host.resolve(ENTRY, pending, async () => assert.fail("cancelled boot must not start a fallback"));
  const rejected = assert.rejects(resolved, (error: { code: string }) => error.code === "worker-terminated");
  await tick();
  pending.workerRecord!.terminate();
  finishAttach({v:2});
  await rejected;
  await tick(); await tick();
  const disposals = desktop.calls.filter(c => c.method === "gosx.engine.post" && c.payload.msg!.t === "dispose");
  assert.equal(disposals.length, 1, "a cancelled attach must not leave its host session alive");
  assert.equal(disposals[0].payload.session, desktop.sessions.get(ENTRY.id));
  assert.equal(desktop.listenerCount("gosx.engine.msg"), 0);
  assert.equal(FakeWorker.all.length, 0);
});

test("worker: cancelled pending boot rejects promptly without starting a fallback", async () => {
  const page = bootPage({});
  const pending: PendingEngine = {};
  const resolved = page.host.resolve(ENTRY, pending, async () => assert.fail("cancelled boot must not start a fallback"));
  const rejected = assert.rejects(resolved, (error: { code: string }) => error.code === "worker-terminated");
  await tick();
  pending.workerRecord!.terminate();
  await rejected;
  assert.equal(FakeWorker.all.length, 1);
  assert.equal(FakeWorker.all[0].terminated, true);
});

test("native: stale-session events cannot affect the attached engine", async () => {
  const tr = nativeTransport();
  const {ctx} = await mountOn(tr);
  const session = tr.desktop.sessions.get(ENTRY.id);
  assert.ok(session);
  tr.desktop.hostSays(ENTRY.id, {t:"fatal",code:"engine-crashed",message:"old instance"}, "stale-" + session);
  tr.desktop.hostSays(ENTRY.id, {t:"signals",changedOnly:true,text:'{"$x":99}',seq:1}, "stale-" + session);
  assert.deepEqual(ctx.calls, []);
  assert.equal(lastStatus(tr.page).State, "running");
  tr.desktop.hostSays(ENTRY.id, {t:"signals",changedOnly:true,text:'{"$x":42}',seq:1});
  assert.equal(ctx.calls.length, 1);
  assert.ok(tr.desktop.calls.filter(c => c.method === "gosx.engine.post").every(c => c.payload.session === session));
  tr.page.host.disposePage(new Set());
});

test("native: unscoped hosts fall back instead of accepting unsafe lifecycle traffic", async () => {
  for (const opts of [{attachAnswer:() => ({v:1})}, {omitSession:true}]) {
    const desktop = fakeDesktop(opts);
    const page = bootPage({desktop,noWorker:true});
    const out = await page.host.resolve(ENTRY, {}, async () => ({factory:() => ({}),moduleRecord:null}));
    assert.equal(typeof out.factory, "function");
    assert.equal(desktop.listenerCount("gosx.engine.msg"), 0);
    assert.equal(page.issues.filter(i => i.code === "worker-protocol").length, 1);
  }
});

test("native: navigation cancelled during discovery never attaches or starts a fallback", async () => {
  let finishDiscovery!: (methods: string[]) => void;
  const desktop = fakeDesktop({discovery:true,refreshMethods:() => new Promise(resolve => {finishDiscovery=resolve;})});
  const page = bootPage({desktop,noWorker:true});
  const pending: PendingEngine = {};
  const resolved = page.host.resolve(ENTRY,pending,async () => assert.fail("cancelled discovery must not start a fallback"));
  const rejected = assert.rejects(resolved,(error: { code: string }) => error.code === "worker-terminated");
  await tick();
  pending.closed = true;
  finishDiscovery(["gosx.engine.attach","gosx.engine.post"]);
  try {
    await rejected;
    assert.equal(desktop.calls.length,0);
    assert.equal(FakeWorker.all.length,0);
  } finally {page.host.disposePage(new Set());}
});

test("native: already cancelled navigation does not start discovery", async () => {
  const desktop = fakeDesktop({discovery:true});
  const page = bootPage({desktop,noWorker:true});
  await assert.rejects(page.host.resolve(ENTRY,{closed:true},async () => assert.fail("no fallback")),(error: { code: string }) => error.code === "worker-terminated");
  assert.equal(desktop.discoveryCalls,0);
  assert.equal(desktop.calls.length,0);
});
