// @ts-check
// GoSX OpenGame adapter, browser half. It carries a Go WASM game's calls to the
// OpenGame SDK bridge (OpenGame.bridge) and the page's pause, mute, player and
// fullscreen state back to Go. Applications write no JavaScript. The Go half is
// package platform/opengame.
//
// Five rules shape it:
//   1. A top-level page fetches the SDK only when local development opts in.
//   2. Nothing waits on the platform. open() returns at once; the SDK loads,
//      initializes and answers later, and every answer reaches Go as an event.
//   3. ready() reaches the bridge once, however often Go calls it.
//   4. Inside a frame the game is held muted until init settles: the SDK reports
//      "not muted" until the page first says otherwise, so an early false is
//      not a player's choice.
//   5. A request with an answer (a score, an achievement) carries the caller's
//      own id. The answer reaches Go as a "result" event under that id, once.
//      A request made while the session is still opening is held and sent
//      when init settles, because the SDK refuses requests before then.
(function() {
  "use strict";

  type Sink = (kind: string, json: string) => void;
  type BridgeHandler = (kind: "result" | "event", id: number, name: string, json: string) => void;
  interface Bridge {
    setHandler(handler: BridgeHandler | null): void;
    request(op: string, args: string): number;
    ready(): void;
  }
  interface OpenGameGlobal { bridge?: Bridge }
  interface BootstrapAPI { ensureBootstrapFeature?: (name: string) => Promise<unknown> }
  interface OpenConfig { onEvent?: Sink; sdk?: boolean }

  const EVENT_NAMES: Record<string, boolean> = { player: true, pause: true, mute: true, fullscreen: true };
  // The bridge operations a caller may send through request. The others either
  // have their own call here (init, track, fullscreen) or no Go API yet.
  const REQUEST_OPS: Record<string, boolean> = { "board.submit": true, "achievements.unlock": true };

  const host = window.__gosx;
  if (!host) return;

  let bootstrapAPI: BootstrapAPI | null = null;
  let sink: Sink | null = null;
  let bridge: Bridge | null = null;
  let opened = false;
  let loadPending = false;
  let session = 0;
  let readyWanted = false;
  let readySent = false;
  let initID = 0;
  let initSettled = false;
  let heldMute: boolean | null = null;
  let lastMute: boolean | null = null;
  // Bridge request id to the caller's id, for the requests still unanswered.
  const callers = new Map<number, number>();
  const MAX_CALLERS = 64;
  // Requests made before init settled, in order, to send when it does.
  const held: Array<{ id: number; op: string; args: string }> = [];
  const MAX_HELD = 16;
  // While a request is being handed to the bridge its id is not known yet. An
  // answer that arrives in that moment waits here for the id.
  let sending = false;
  const early = new Map<number, string>();

  function embedded(): boolean {
    try { return window.parent !== window; } catch (_) { return true; }
  }

  function injected(): Bridge | null {
    const og = (window as unknown as { OpenGame?: OpenGameGlobal }).OpenGame;
    return og && og.bridge && typeof og.bridge.request === "function" ? og.bridge : null;
  }

  // A page outside any frame has nothing to talk to. The local stand-in
  // (opengame dev) serves the game at the top level, sets window.__OG_DEV__
  // and runs the SDK's local mock; ?og-dev-player=... also asks for it.
  function wanted(cfg: OpenConfig): boolean {
    if (injected()) return true;
    if (embedded()) return true;
    if (cfg.sdk) return true;
    if ((window as unknown as { __OG_DEV__?: unknown }).__OG_DEV__) return true;
    try { return /[?&]og-dev-/.test(window.location.search); } catch (_) { return false; }
  }

  function emit(kind: string, json: string) {
    if (!sink) return;
    try { sink(kind, json); } catch (_) { /* the Go side is gone */ }
  }

  function emitMute(muted: boolean) {
    if (lastMute === muted) return;
    lastMute = muted;
    emit("mute", muted ? "true" : "false");
  }

  function onBridgeEvent(name: string, json: string) {
    if (!EVENT_NAMES[name]) return;
    if (name === "mute") {
      let muted = true;
      try { muted = JSON.parse(json) === true; } catch (_) { return; }
      // Held until init settles; the latest value wins when it does.
      if (!initSettled) { heldMute = muted; return; }
      emitMute(muted);
      return;
    }
    emit(name, json);
  }

  function settleInit(connected: boolean) {
    if (initSettled) return;
    initSettled = true;
    // Embedded in a page that is not OpenGame: nothing owns the speakers.
    if (!connected) emitMute(false);
    // Connected: the latest value the page gave is now a player's choice.
    else emitMute(heldMute === null ? false : heldMute);
    releaseHeld();
  }

  function refuse(caller: number) {
    emit("result", JSON.stringify({ id: caller, result: { ok: false, error: "unavailable" } }));
  }

  // releaseHeld sends the requests that waited for init. With no bridge, or a
  // bridge that takes no more, each caller is told the platform is unavailable.
  function releaseHeld() {
    const waiting = held.splice(0, held.length);
    for (const w of waiting) {
      if (!send(w.id, w.op, w.args)) refuse(w.id);
    }
  }

  function onAnswer(id: number, json: string) {
    const caller = callers.get(id);
    if (caller === undefined) {
      if (sending) early.set(id, json);
      return;
    }
    callers.delete(id);
    let result: unknown = null;
    try { result = JSON.parse(json); } catch (_) { /* reported as a failure below */ }
    if (!result || typeof result !== "object" || Array.isArray(result)) result = { ok: false, error: "invalid_response" };
    emit("result", JSON.stringify({ id: caller, result }));
  }

  // send hands one request to the bridge and records who asked. It returns
  // false when nothing was sent.
  function send(caller: number, op: string, args: string): boolean {
    if (!bridge || callers.size >= MAX_CALLERS) return false;
    let sent: unknown;
    sending = true;
    try {
      sent = bridge.request(op, args);
    } catch (_) {
      sending = false;
      early.clear();
      return false;
    }
    sending = false;
    // A bridge that gives no id has still taken the request; its answer cannot
    // be matched, so the caller's own time limit reports it.
    if (typeof sent === "number") {
      callers.set(sent, caller);
      const answered = early.get(sent);
      early.clear();
      if (answered !== undefined) onAnswer(sent, answered);
    } else {
      early.clear();
    }
    return true;
  }

  function onResult(id: number, json: string) {
    if (id !== initID) { onAnswer(id, json); return; }
    let result: { ok?: boolean; value?: unknown } = {};
    try { result = JSON.parse(json); } catch (_) { /* treated as a failed init */ }
    if (result && result.ok && result.value && typeof result.value === "object") {
      emit("env", JSON.stringify(result.value));
      const connected = (result.value as { connected?: unknown }).connected === true;
      settleInit(connected);
      return;
    }
    emit("env", JSON.stringify({ embedded: embedded(), connected: false, preview: false, sdkVersion: "", capabilities: [] }));
    settleInit(false);
  }

  function attach(found: Bridge) {
    bridge = found;
    found.setHandler(function(kind, id, name, json) {
      if (kind === "event") onBridgeEvent(name, json);
      else if (kind === "result") onResult(id, json);
    });
    initID = found.request("init", "{}");
    if (readyWanted) sendReady();
  }

  function sendReady() {
    if (!bridge || readySent) return;
    readySent = true;
    try { bridge.ready(); } catch (_) { /* the platform never blocks the game */ }
  }

  function unavailable() {
    emit("env", JSON.stringify({ embedded: embedded(), connected: false, preview: false, sdkVersion: "", capabilities: [] }));
    settleInit(false);
  }

  function load() {
    const have = injected();
    if (have) { attach(have); return; }
    // The loader hands over its API when it activates this feature, a moment
    // after the file runs. A call that comes first waits for it.
    if (!bootstrapAPI) { loadPending = true; return; }
    const ensure = bootstrapAPI.ensureBootstrapFeature;
    if (typeof ensure !== "function") { unavailable(); return; }
    const loadingSession = session;
    ensure("opengame-sdk").then(function() {
      if (loadingSession !== session) return;
      const loaded = injected();
      if (loaded) attach(loaded); else unavailable();
    }, function() {
      if (loadingSession === session) unavailable();
    });
  }

  function disconnect() {
    session++;
    if (bridge) {
      try { bridge.setHandler(null); } catch (_) { /* already gone */ }
    }
    // The game that is leaving still hears that its held requests went nowhere.
    for (const w of held.splice(0, held.length)) refuse(w.id);
    sink = null;
    bridge = null;
    opened = false;
    loadPending = false;
    readyWanted = false;
    initID = 0;
    initSettled = false;
    heldMute = lastMute = null;
    callers.clear();
  }

  // open connects the current game to the frame's OpenGame session.
  function open(cfg: OpenConfig): boolean {
    const nextSink = cfg && typeof cfg.onEvent === "function" ? cfg.onEvent : null;
    if (opened) {
      if (!nextSink || sink === nextSink) return bridge !== null || !initSettled;
      disconnect();
    }
    opened = true;
    sink = nextSink;
    if (!wanted(cfg || {})) {
      emit("env", JSON.stringify({ embedded: false, connected: false, preview: false, sdkVersion: "", capabilities: [] }));
      initSettled = true;
      return false;
    }
    emit("env", JSON.stringify({ embedded: embedded(), connected: false, preview: false, sdkVersion: "", capabilities: [] }));
    // Muted until init settles, so no sound starts on the SDK's default false.
    emitMute(true);
    load();
    return true;
  }

  function ready() {
    readyWanted = true;
    sendReady();
  }

  function request(op: string, args: object): boolean {
    if (!bridge) return false;
    try { bridge.request(op, JSON.stringify(args)); return true; } catch (_) { return false; }
  }

  function fullscreen(): boolean { return request("fullscreen", {}); }

  function track(name: string, propsJSON: string): boolean {
    let props: unknown = {};
    try { props = propsJSON ? JSON.parse(propsJSON) : {}; } catch (_) { return false; }
    return request("track", { name: String(name), props });
  }

  // call sends one of REQUEST_OPS with a JSON object of arguments. id is the
  // caller's name for the request. It returns true when the request was sent
  // or is held until the session opens; the answer then arrives as the event
  // "result" with {id, result}. It returns false when the request went nowhere
  // and no answer will come.
  function call(id: number, op: string, argsJSON: string): boolean {
    if (!opened || !REQUEST_OPS[op] || typeof id !== "number") return false;
    let args: unknown = null;
    try { args = JSON.parse(String(argsJSON)); } catch (_) { return false; }
    if (!args || typeof args !== "object" || Array.isArray(args)) return false;
    if (!initSettled) {
      if (held.length >= MAX_HELD) return false;
      held.push({ id, op, args: String(argsJSON) });
      return true;
    }
    return send(id, op, String(argsJSON));
  }

  const api = { version: 2, open, ready, fullscreen, track, request: call };
  host.opengame = api;

  const register = window.__gosx_register_bootstrap_feature;
  if (typeof register === "function") {
    register("opengame", function(boot: unknown) {
      bootstrapAPI = boot as BootstrapAPI;
      if (loadPending) { loadPending = false; load(); }
      return {
        disposePage(reuseEngineIDs?: ReadonlySet<string>) {
          // A kept engine still owns its callback. A remounted game supplies
          // a new callback when it calls open.
          if (!reuseEngineIDs?.size) disconnect();
        },
      };
    });
  }
})();
