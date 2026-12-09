const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { transpileRuntimeSource } = require("../../js/runtime-source.ts");

const source = transpileRuntimeSource("../runtime/host/opengame.ts");

type Handler = (kind: "result" | "event", id: number, name: string, json: string) => void;
type Request = { op: string; args: string; id: number };

// FakeBridge stands in for OpenGame.bridge: setHandler replays the SDK's
// defaults at once (pause false, mute false), request returns an id and keeps
// the result for the test to send.
class FakeBridge {
  handler: Handler | null = null;
  requests: Request[] = [];
  readies = 0;
  nextID = 1;
  setHandler(handler: Handler | null) {
    this.handler = handler;
    if (handler) { handler("event", 0, "pause", "false"); handler("event", 0, "mute", "false"); }
  }
  // answerInside makes request deliver its answer before it returns.
  answerInside: unknown = undefined;
  // noID makes request return nothing, as a bridge from before request ids would.
  noID = false;
  request(op: string, args: string) {
    const id = this.nextID++;
    this.requests.push({ op, args, id });
    if (this.answerInside !== undefined && op !== "init") this.result(id, this.answerInside);
    return this.noID && op !== "init" ? (undefined as unknown as number) : id;
  }
  ready() { this.readies++; }
  event(name: string, value: unknown) { this.handler?.("event", 0, name, JSON.stringify(value)); }
  result(id: number, value: unknown) { this.handler?.("result", id, "", JSON.stringify(value)); }
  find(op: string) { return this.requests.find(r => r.op === op); }
}

type Boot = {
  sdkAsks?: string[];
  inFrame?: boolean;
  injected?: boolean;
  search?: string;
  dev?: boolean;
  ensure?: (name: string) => Promise<unknown>;
};

function boot(opts: Boot = {}) {
  const bridge = new FakeBridge();
  const win: Record<string, unknown> = { __gosx: {}, location: { search: opts.search || "" } };
  win.parent = opts.inFrame ? {} : win;
  if (opts.injected) win.OpenGame = { bridge };
  if (opts.dev) win.__OG_DEV__ = 1;
  let factory: ((api: unknown) => { disposePage(reuseEngineIDs?: ReadonlySet<string>): void }) | undefined;
  win.__gosx_register_bootstrap_feature = (name: string, f: typeof factory) => { assert.equal(name, "opengame"); factory = f; };
  const context = vm.createContext({ window: win, console, JSON, Promise });
  vm.runInContext(source, context, { filename: "opengame.ts" });
  const asks: string[] = opts.sdkAsks || [];
  const api = (win.__gosx as { opengame: Api }).opengame;
  const feature = factory!({
    ensureBootstrapFeature: (name: string) => {
      asks.push(name);
      if (opts.ensure) return opts.ensure(name);
      win.OpenGame = { bridge };
      return Promise.resolve({});
    },
  });
  const events: Array<[string, unknown]> = [];
  const sink = (kind: string, json: string) => events.push([kind, JSON.parse(json)]);
  return { win, api, bridge, asks, events, sink, feature };
}
type Api = {
  version: number;
  open(cfg: { onEvent: (kind: string, json: string) => void; sdk?: boolean }): boolean;
  ready(): void;
  fullscreen(): boolean;
  track(name: string, propsJSON: string): boolean;
  request(id: number, op: string, argsJSON: string): boolean;
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const CONNECTED = { embedded: true, connected: true, preview: false, sdkVersion: "0.5.1", capabilities: [] };
// opened boots a game inside a frame and waits until its session has opened.
async function opened(opts: Boot = {}) {
  const t = boot({ inFrame: true, ...opts });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.bridge.result(t.bridge.find("init")!.id, { ok: true, value: CONNECTED });
  return t;
}
const kinds = (events: Array<[string, unknown]>, kind: string) => events.filter(e => e[0] === kind).map(e => e[1]);

test("outside a frame every call is a no-op and the SDK is never asked for", async () => {
  const t = boot();
  assert.equal(t.api.open({ onEvent: t.sink }), false);
  t.api.ready();
  t.api.ready();
  assert.equal(t.api.fullscreen(), false);
  assert.equal(t.api.track("level_start", "{}"), false);
  await tick();
  assert.deepEqual(t.asks, []);
  assert.equal(t.bridge.requests.length, 0);
  assert.equal(t.bridge.readies, 0);
  assert.deepEqual(kinds(t.events, "mute"), [], "a page outside a frame is never held muted");
  assert.deepEqual(kinds(t.events, "env"), [{ embedded: false, connected: false, preview: false, sdkVersion: "", capabilities: [] }]);
});

test("open returns at once and the platform is never waited on", async () => {
  const t = boot({ inFrame: true, ensure: () => new Promise(() => {}) }); // an SDK that never loads
  assert.equal(t.api.open({ onEvent: t.sink }), true);
  t.api.ready();
  assert.equal(t.api.fullscreen(), false, "no bridge yet: nothing to send and nothing to wait for");
  await tick();
  assert.deepEqual(t.asks, ["opengame-sdk"]);
});

test("inside a frame the SDK is fetched once, then init is requested", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  t.api.open({ onEvent: t.sink });
  await tick();
  assert.deepEqual(t.asks, ["opengame-sdk"]);
  assert.equal(t.bridge.requests.filter(r => r.op === "init").length, 1);
  assert.equal(t.bridge.find("init")!.args, "{}");
});

test("an injected SDK is used without a second fetch", async () => {
  const t = boot({ injected: true });
  assert.equal(t.api.open({ onEvent: t.sink }), true);
  await tick();
  assert.deepEqual(t.asks, []);
  assert.ok(t.bridge.find("init"));
});

test("a failed SDK load leaves the game unmuted and unpaused", async () => {
  const t = boot({ inFrame: true, ensure: () => Promise.reject(new Error("404")) });
  t.api.open({ onEvent: t.sink });
  await tick();
  assert.deepEqual(kinds(t.events, "mute"), [true, false]);
  assert.equal(t.bridge.requests.length, 0);
});

test("ready reaches the bridge once, however early and however often", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  t.api.ready(); // the SDK has not loaded yet
  t.api.ready();
  await tick();
  assert.equal(t.bridge.readies, 1);
  t.api.ready();
  t.api.ready();
  assert.equal(t.bridge.readies, 1);
  assert.ok(t.bridge.requests.findIndex(r => r.op === "init") >= 0, "init was requested before ready");
});

test("ready does not wait for init to settle", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.api.ready();
  assert.equal(t.bridge.readies, 1, "init has not answered, ready still goes out");
});

test("pause is delivered as the page sends it", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.bridge.event("pause", true);
  t.bridge.event("pause", false);
  assert.deepEqual(kinds(t.events, "pause"), [false, true, false]); // the first is the SDK's replay of its default
});

test("mute is held until init settles, then follows the page", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  assert.deepEqual(kinds(t.events, "mute"), [true], "held muted: the SDK's default false is not a player's choice");
  t.bridge.event("mute", true);
  t.bridge.event("mute", false); // the player pressed Play before init answered
  assert.deepEqual(kinds(t.events, "mute"), [true]);
  t.bridge.result(t.bridge.find("init")!.id, { ok: true, value: { embedded: true, connected: true, preview: false, sdkVersion: "0.5.1", capabilities: ["identity"] } });
  assert.deepEqual(kinds(t.events, "mute"), [true, false], "the latest value the page gave is released once init settles");
  t.bridge.event("mute", true);
  assert.deepEqual(kinds(t.events, "mute"), [true, false, true]);
  assert.deepEqual(kinds(t.events, "env").at(-1), { embedded: true, connected: true, preview: false, sdkVersion: "0.5.1", capabilities: ["identity"] });
});

test("a frame that is not OpenGame releases the mute when init settles unconnected", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.bridge.result(t.bridge.find("init")!.id, { ok: true, value: { embedded: true, connected: false, preview: false, sdkVersion: "0.5.1", capabilities: [] } });
  assert.deepEqual(kinds(t.events, "mute"), [true, false]);
});

test("a failed init result releases the mute too", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.bridge.result(t.bridge.find("init")!.id, { ok: false, error: "timeout" });
  assert.deepEqual(kinds(t.events, "mute"), [true, false]);
});

test("player and fullscreen events pass through", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.bridge.event("player", { id: null, handle: "dev", ogNumber: null, signedIn: true });
  t.bridge.event("fullscreen", true);
  assert.deepEqual(kinds(t.events, "player"), [{ id: null, handle: "dev", ogNumber: null, signedIn: true }]);
  assert.deepEqual(kinds(t.events, "fullscreen"), [true]);
});

test("fullscreen and track become bridge requests", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  assert.equal(t.api.fullscreen(), true);
  assert.equal(t.api.track("wave_cleared", '{"level":3}'), true);
  assert.equal(t.api.track("bad", "{not json"), false);
  assert.ok(t.bridge.find("fullscreen"));
  const tracked = t.bridge.find("track")!;
  assert.deepEqual(JSON.parse(tracked.args), { name: "wave_cleared", props: { level: 3 } });
});

test("the local stand-in marks the URL and loads the SDK at the top level", async () => {
  const t = boot({ search: "?og-dev-player=signed-in" });
  assert.equal(t.api.open({ onEvent: t.sink }), true);
  await tick();
  assert.deepEqual(t.asks, ["opengame-sdk"]);
});

test("the local stand-in flag (opengame dev) loads the SDK at the top level", async () => {
  const t = boot({ dev: true });
  assert.equal(t.api.open({ onEvent: t.sink }), true);
  await tick();
  assert.deepEqual(t.asks, ["opengame-sdk"]);
});

test("disposePage detaches the handler", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.feature.disposePage();
  assert.equal(t.bridge.handler, null);
});


test("a remounted game receives events after page disposal", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.api.ready();
  t.feature.disposePage();

  const next: typeof t.events = [];
  assert.equal(t.api.open({ onEvent: (kind, json) => next.push([kind, JSON.parse(json)]) }), true);
  t.bridge.event("pause", true);
  t.api.ready();
  assert.deepEqual(kinds(next, "pause"), [false, true]);
  assert.deepEqual(kinds(t.events, "pause"), [false]);
  assert.equal(t.bridge.readies, 1, "the frame becomes ready only once");
});

test("the bridge keeps delivering events to a reused engine", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  await tick();
  t.feature.disposePage(new Set(["game"]));
  t.bridge.event("pause", true);
  assert.deepEqual(kinds(t.events, "pause"), [false, true]);
});

test("an SDK load completed after disposal cannot attach the old game", async () => {
  let finish!: (value: unknown) => void;
  const t = boot({ inFrame: true, ensure: () => new Promise(resolve => { finish = resolve; }) });
  t.api.open({ onEvent: t.sink });
  t.feature.disposePage();
  t.win.OpenGame = { bridge: t.bridge };
  finish({});
  await tick();
  assert.equal(t.bridge.handler, null);
  assert.equal(t.bridge.requests.length, 0);
});

test("a request reaches the bridge and its answer comes back under the caller's id", async () => {
  const t = await opened();
  assert.equal(t.api.request(7, "board.submit", '{"key":"rounds","score":14,"meta":{"mode":"coop"}}'), true);
  assert.equal(t.api.request(8, "achievements.unlock", '{"id":"first_win"}'), true);
  const submit = t.bridge.find("board.submit")!;
  const unlock = t.bridge.find("achievements.unlock")!;
  assert.equal(submit.args, '{"key":"rounds","score":14,"meta":{"mode":"coop"}}');
  assert.equal(unlock.args, '{"id":"first_win"}');
  // The answers arrive in the other order, and each finds its own caller.
  t.bridge.result(unlock.id, { ok: false, error: "unavailable_in_preview" });
  t.bridge.result(submit.id, { ok: true, value: { score: 14, state: "ok", best: true, preview: false } });
  assert.deepEqual(kinds(t.events, "result"), [
    { id: 8, result: { ok: false, error: "unavailable_in_preview" } },
    { id: 7, result: { ok: true, value: { score: 14, state: "ok", best: true, preview: false } } },
  ]);
  // An answer is delivered once.
  t.bridge.result(submit.id, { ok: true, value: null });
  assert.equal(kinds(t.events, "result").length, 2);
});

test("a request is refused outside OpenGame, for an operation the adapter does not carry, or with arguments that are not an object", async () => {
  const outside = boot();
  outside.api.open({ onEvent: outside.sink });
  assert.equal(outside.api.request(1, "board.submit", '{"key":"rounds","score":1}'), false);
  const unopened = boot({ inFrame: true });
  assert.equal(unopened.api.request(1, "board.submit", '{"key":"rounds","score":1}'), false, "open was never called");

  const t = await opened();
  assert.equal(t.api.request(2, "openLink", '{"url":"https://example.com"}'), false);
  assert.equal(t.api.request(3, "init", "{}"), false);
  assert.equal(t.api.request(4, "board.submit", "not json"), false);
  assert.equal(t.api.request(5, "board.submit", "[1]"), false);
  assert.equal(t.bridge.requests.filter(r => r.op !== "init").length, 0);
  assert.deepEqual(kinds(t.events, "result"), []);
});

test("a request made before the session opens is held, then sent when init settles", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  // The SDK has not loaded yet.
  assert.equal(t.api.request(1, "achievements.unlock", '{"id":"first_win"}'), true);
  await tick();
  // Loaded and attached, but init has not answered: the SDK would refuse it now.
  assert.equal(t.api.request(2, "board.submit", '{"key":"rounds","score":3}'), true);
  assert.equal(t.bridge.requests.filter(r => r.op !== "init").length, 0);
  t.bridge.result(t.bridge.find("init")!.id, { ok: true, value: CONNECTED });
  const sent = t.bridge.requests.filter(r => r.op !== "init");
  assert.deepEqual(sent.map(r => r.op), ["achievements.unlock", "board.submit"]);
  t.bridge.result(sent[1].id, { ok: true, value: null });
  t.bridge.result(sent[0].id, { ok: true, value: null });
  assert.deepEqual(kinds(t.events, "result"), [
    { id: 2, result: { ok: true, value: null } },
    { id: 1, result: { ok: true, value: null } },
  ]);
});

test("a held request is answered unavailable when the SDK cannot load", async () => {
  const t = boot({ inFrame: true, ensure: () => Promise.reject(new Error("offline")) });
  t.api.open({ onEvent: t.sink });
  assert.equal(t.api.request(4, "achievements.unlock", '{"id":"first_win"}'), true);
  await tick();
  assert.deepEqual(kinds(t.events, "result"), [{ id: 4, result: { ok: false, error: "unavailable" } }]);
  // Nothing is held once the outcome is known.
  assert.equal(t.api.request(5, "achievements.unlock", '{"id":"first_win"}'), false);
});

test("held requests are bounded", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  for (let i = 1; i <= 16; i++) assert.equal(t.api.request(i, "achievements.unlock", '{"id":"first_win"}'), true, "request " + i);
  assert.equal(t.api.request(17, "achievements.unlock", '{"id":"first_win"}'), false);
  await tick();
  t.bridge.result(t.bridge.find("init")!.id, { ok: true, value: CONNECTED });
  assert.equal(t.bridge.requests.filter(r => r.op !== "init").length, 16);
});

test("a held request is answered unavailable when its game leaves the page", async () => {
  const t = boot({ inFrame: true });
  t.api.open({ onEvent: t.sink });
  assert.equal(t.api.request(6, "board.submit", '{"key":"rounds","score":3}'), true);
  t.feature.disposePage();
  assert.deepEqual(kinds(t.events, "result"), [{ id: 6, result: { ok: false, error: "unavailable" } }]);
  await tick();
  assert.equal(t.bridge.requests.length, 0);
});

test("an answer the bridge gives before request returns still reaches the caller", async () => {
  const t = await opened();
  t.bridge.answerInside = { ok: true, value: null };
  assert.equal(t.api.request(12, "achievements.unlock", '{"id":"first_win"}'), true);
  assert.deepEqual(kinds(t.events, "result"), [{ id: 12, result: { ok: true, value: null } }]);
  // The early answer is not kept for a later request that reuses nothing.
  t.bridge.answerInside = undefined;
  assert.equal(t.api.request(13, "achievements.unlock", '{"id":"first_win"}'), true);
  assert.equal(kinds(t.events, "result").length, 1);
});

test("a request the bridge took without giving an id counts as sent", async () => {
  const t = await opened();
  t.bridge.noID = true;
  assert.equal(t.api.request(14, "achievements.unlock", '{"id":"first_win"}'), true);
  assert.equal(t.bridge.requests.filter(r => r.op !== "init").length, 1);
  assert.deepEqual(kinds(t.events, "result"), []);
});

test("unanswered requests are bounded", async () => {
  const t = await opened();
  for (let i = 1; i <= 64; i++) assert.equal(t.api.request(i, "achievements.unlock", '{"id":"first_win"}'), true, "request " + i);
  assert.equal(t.api.request(65, "achievements.unlock", '{"id":"first_win"}'), false);
  assert.equal(t.bridge.requests.filter(r => r.op !== "init").length, 64);
  // An answer makes room.
  t.bridge.result(t.bridge.requests.filter(r => r.op !== "init")[0].id, { ok: true, value: null });
  assert.equal(t.api.request(66, "achievements.unlock", '{"id":"first_win"}'), true);
});

test("an answer the bridge garbles reaches the caller as a failure, and init is not mistaken for a request", async () => {
  const t = await opened();
  t.api.request(9, "achievements.unlock", '{"id":"first_win"}');
  const unlock = t.bridge.find("achievements.unlock")!;
  t.bridge.handler!("result", unlock.id, "", "{not json");
  assert.deepEqual(kinds(t.events, "result"), [{ id: 9, result: { ok: false, error: "invalid_response" } }]);
  t.bridge.result(t.bridge.find("init")!.id, { ok: true, value: CONNECTED });
  assert.equal(kinds(t.events, "result").length, 1);
});

test("a game that leaves the page gets no answer meant for it", async () => {
  const t = await opened();
  t.api.request(11, "board.submit", '{"key":"rounds","score":3}');
  const submit = t.bridge.find("board.submit")!;
  t.feature.disposePage();
  const next: Array<[string, unknown]> = [];
  t.api.open({ onEvent: (kind: string, json: string) => next.push([kind, JSON.parse(json)]) });
  await tick();
  t.bridge.result(submit.id, { ok: true, value: null });
  assert.deepEqual(kinds(next, "result"), []);
});
