"use strict";
// The navigation runtime: page lifecycle hooks, head and body swapping,
// engine reuse, the public command API, link marking, prefetch and forms.
//
// Split out of the former client/js/runtime.test.js, which this set replaces
// and which no longer exists. Every shared fake, sandbox builder and fixture
// factory lives in ./runtime-test-harness.ts.

const test = require("node:test");
const { transpileRuntimeSource } = require("./runtime-source.ts");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  bootstrapSource,
  bootstrapRuntimeSource,
  bootstrapLiteSource,
  bootstrapFeatureEnginesSource,
  bootstrapFeatureScene3DSource,
  bootstrapFeatureScene3DCommandSource,
  bootstrapScene3DMountSourceFile,
  stripeBridgeSource,
  navigationSource,
  scene3DCommandFetchRoutes,
  FakeElement,
  FakeFormData,
  FakeFile,
  createContext,
  runScript,
  flushAsyncWork,
  appendManagedHead,
  buildNavigatedDocument,
  installManualClock,
  installManualTimers,
  createFakeAudioContextHarness,
} = require("./runtime-test-harness.ts");

type EmittedEvent = import("./runtime-test-harness.ts").EmittedEvent;
type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeFormData = import("./runtime-test-harness.ts").FakeFormData;
type FakeFile = import("./runtime-test-harness.ts").FakeFile;
type FetchReply = import("./runtime-test-harness.ts").FetchReply;
type FetchRoute = import("./runtime-test-harness.ts").FetchRoute;
type OwnerDocument = import("./runtime-test-harness.ts").OwnerDocument;
type RuntimeTestOptions = import("./runtime-test-harness.ts").RuntimeTestOptions;
type SceneCommand = import("./runtime-test-harness.ts").SceneCommand;

// What the navigation runtime keeps in __gosx_page_cache.
type CachedPage = Promise<{ html: string; url: string }> & { __gosxCachedAt?: number };
type HistoryCall = [method: "push" | "replace", url: string];
interface AppliedCommand extends SceneCommand { data?: { props: { color?: string } } }
interface UpgradeSiteOptions extends RuntimeTestOptions {
  hover?: FakeElement;
  loader?: boolean;
  extra?(path: string): FakeElement[];
}
interface CueLogEntry { cue: string }
type SubmitForm = (form: FakeElement, submitter: FakeElement | null, data: FakeFormData) => Promise<unknown>;
interface HubRecord {
  entry: { id: string; bindings: { event: string; refresh: boolean; refreshDebounceMs?: number }[] };
  socket: { close(): void };
  // Set by the hub client when a message asks for a page refresh.
  refreshFetchEpoch?: number | null;
}

const hubConnectionsSource = [
  transpileRuntimeSource("../runtime/host/compatibility.ts"),
  transpileRuntimeSource("../runtime/host/hubs.ts"),
].join("\n");

test("navigation keeps retained styles connected for unchanged head order and inserted metadata", async () => {
  for (const addMeta of [false, true]) {
    const parsedDocs = new Map();
    const url = "http://localhost:3000/stable-style";
    const env = createContext({
      fetchRoutes: { [url]: { text: "__STABLE_STYLE__", url } },
      parseHTML(html) { return parsedDocs.get(html); },
    });
    const stylesheet = new FakeElement("link", env.document);
    stylesheet.setAttribute("rel", "stylesheet");
    stylesheet.setAttribute("href", "/studio.css");
    stylesheet.sheet = {};
    appendManagedHead(env.document, [stylesheet]);
    const incomingStyle = new FakeElement("link", null);
    incomingStyle.setAttribute("rel", "stylesheet");
    incomingStyle.setAttribute("href", "/studio.css");
    const meta = new FakeElement("meta", null);
    meta.setAttribute("name", "description");
    meta.setAttribute("content", "Updated scene");
    parsedDocs.set("__STABLE_STYLE__", buildNavigatedDocument({
      title: "Studio",
      headNodes: addMeta ? [meta, incomingStyle] : [incomingStyle],
      bodyNodes: [new FakeElement("main", null)],
    }));
    let stylesheetMoves = 0;
    const insertBefore = env.document.head.insertBefore.bind(env.document.head);
    env.document.head.insertBefore = function(node, before) {
      if (node === stylesheet && node.parentNode === this) stylesheetMoves += 1;
      return insertBefore(node, before);
    };
    runScript(navigationSource, env.context, "navigation_runtime.js");
    assert.equal(await env.context.__gosx.navigation.navigate(url), true);
    assert.equal(stylesheetMoves, 0, "retained stylesheet must not be detached and reinserted");
    const links = env.document.head.children.filter(node => node.tagName === "LINK");
    assert.equal(links.length, 1);
    assert.equal(links[0], stylesheet);
    if (addMeta) {
      assert.ok(env.document.head.childNodes.indexOf(env.document.head.children.find(node => node.getAttribute("name") === "description")!) < env.document.head.childNodes.indexOf(stylesheet));
    }
  }
});

test("navigation still applies an intentional stylesheet cascade reorder", async () => {
  const parsedDocs = new Map();
  const url = "http://localhost:3000/reordered-style";
  const env = createContext({
    fetchRoutes: { [url]: { text: "__REORDERED_STYLE__", url } },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  function style(name: string, owner: OwnerDocument) {
    const node = new FakeElement("link", owner);
    node.setAttribute("rel", "stylesheet");
    node.setAttribute("href", "/" + name + ".css");
    node.sheet = {};
    return node;
  }
  const base = style("base", env.document);
  const theme = style("theme", env.document);
  appendManagedHead(env.document, [base, theme]);
  parsedDocs.set("__REORDERED_STYLE__", buildNavigatedDocument({
    title: "Reordered",
    headNodes: [style("theme", null), style("base", null)],
    bodyNodes: [new FakeElement("main", null)],
  }));
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(await env.context.__gosx.navigation.navigate(url), true);
  assert.deepEqual(env.document.head.children.filter(node => node.tagName === "LINK"), [theme, base]);
});

test("application-owned popstate entries can cancel page navigation without claiming other entries", async () => {
  const url = "http://localhost:3000/history-destination";
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: { [url]: { text: "__HISTORY_PAGE__", url } },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  parsedDocs.set("__HISTORY_PAGE__", buildNavigatedDocument({
    title: "History destination", headNodes: [], bodyNodes: [new FakeElement("main", null)],
  }));
  const originalDispatch = env.document.dispatchEvent.bind(env.document);
  env.document.dispatchEvent = function(event: { type: string; detail?: { url?: string; state?: { localSelection?: string } | null } }) {
    if (event.type === "gosx:popstate") {
      assert.equal(event.detail!.url, url);
      if (event.detail!.state && event.detail!.state.localSelection) return false;
    }
    return originalDispatch(event);
  };
  runScript(navigationSource, env.context, "navigation_runtime.js");
  // Native history moves the URL before delivering popstate. Keep the
  // runtime's original page distinct from the history destination.
  env.context.location.href = url;
  // This listener reads only `state`, so the test gives the event no type. The
  // method form of the declaration is what lets a listener take less.
  const popstate: { handle(event: { type?: string; state?: object | null }): unknown }["handle"] = env.windowListeners.get("popstate")![0];
  const before = env.fetchCalls.length;
  popstate({ state: { localSelection: "piece-1" } });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.length, before, "owned history must not fetch or morph the page");
  popstate({ state: null });
  await flushAsyncWork();
  assert.ok(env.fetchCalls.length > before, "unclaimed history retains normal navigation");
  assert.equal(env.document.title, "History destination");
});

test("bootstrap preserves navigation and request installed before it", async () => {
  const env = createContext({ elements: [] });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  const namespace = env.context.__gosx;
  const navigation = env.context.__gosx.navigation;
  const request = function() { return Promise.resolve({ ok: true }); };
  const relay = { send() {} };
  namespace.request = request;
  namespace.relay = relay;

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx, namespace);
  assert.equal(env.context.__gosx.navigation, navigation);
  assert.equal(env.context.__gosx.request, request);
  assert.equal(env.context.__gosx.relay, relay);
  assert.equal(env.context.__gosx_page_nav, navigation);
  assert.equal(env.context.__gosx.islands instanceof Map, true);
});

test("initial document navigation state replays after parser-built links exist", () => {
  const env = createContext({ elements: [] });
  env.document.readyState = "loading";
  env.context.location.href = "http://localhost:3000/demos/playground";

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const link = new FakeElement("a", env.document);
  link.setAttribute("href", "/demos/playground");
  link.setAttribute("data-gosx-link", "true");
  env.document.body.appendChild(link);

  const bindingSnapshots: (string | null)[] = [];
  env.context.__gosx.actions = {
    refreshBindings() {
      bindingSnapshots.push(link.getAttribute("aria-current"));
    },
  };
  env.document.dispatchEvent({ type: "DOMContentLoaded" });

  assert.equal(link.getAttribute("aria-current"), "page");
  assert.equal(link.getAttribute("data-gosx-link-current"), "page");
  assert.equal(link.getAttribute("data-gosx-link-state"), "idle");
  assert.deepEqual(bindingSnapshots, ["page"]);
});

test("bootstrap restores legacy page navigation into the preserved namespace", async () => {
  const env = createContext({ elements: [] });
  const navigation = { navigate() {}, revalidate() {} };
  const namespace: Record<string, unknown> = { host: env.context.__gosx.host, runtime: env.context.__gosx.runtime, request() {}, relay: {} };
  env.context.__gosx = namespace;
  env.context.__gosx_page_nav = navigation;

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx, namespace);
  assert.equal(namespace.navigation, navigation);
});

test("development bootstrap stub preserves external namespace services and resets owned state", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "..", "server", "runtime_assets.go"),
    "utf8",
  );
  const match = source.match(/const bootstrapStub = `([\s\S]*?)`\n/);
  assert.ok(match, "bootstrapStub source must remain extractable");

  const env = createContext({ elements: [] });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  const namespace = env.context.__gosx;
  const navigation = namespace.navigation;
  const request = function() { return Promise.resolve({ ok: true }); };
  const relay = { configure() {} };
  const staleIslands = new Map([["stale", {}]]);
  namespace.request = request;
  namespace.relay = relay;
  namespace.islands = staleIslands;
  namespace.ready = true;

  runScript(match[1], env.context, "bootstrap-stub.js");

  assert.equal(env.context.__gosx, namespace);
  assert.equal(namespace.navigation, navigation);
  assert.equal(namespace.request, request);
  assert.equal(namespace.relay, relay);
  assert.notEqual(namespace.islands, staleIslands);
  assert.equal(namespace.islands.size, 0);
  assert.equal(namespace.computeIslands.size, 0);
  assert.equal(namespace.ready, true);
});

test("bootstrap exposes page lifecycle hooks and can re-bootstrap after disposal", async () => {
  const wrapper = new FakeElement("div", null);
  const componentRoot = new FakeElement("div", null);

  wrapper.id = "gosx-island-2";
  componentRoot.appendChild(new FakeElement("span", null));
  wrapper.appendChild(componentRoot);

  const env = createContext({
    elements: [wrapper],
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "/counter.json": { text: '{"name":"Counter"}' },
    },
    manifest: {
      runtime: { path: "/runtime.wasm" },
      islands: [
        {
          id: "gosx-island-2",
          component: "Counter",
          props: {},
          programRef: "/counter.json",
        },
      ],
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(typeof env.context.__gosx_bootstrap_page, "function");
  assert.equal(typeof env.context.__gosx_dispose_page, "function");
  assert.equal(env.context.__gosx.islands.size, 1);

  await env.context.__gosx_dispose_page();
  assert.equal(env.context.__gosx.islands.size, 0);

  await env.context.__gosx_bootstrap_page();
  await flushAsyncWork();
  assert.equal(env.hydrateCalls.length, 2);
  assert.equal(env.context.__gosx.islands.size, 1);
});

test("navigation runtime swaps managed head/body and calls page lifecycle hooks", async () => {
  const oldMeta = new FakeElement("meta", null);
  oldMeta.setAttribute("name", "description");
  oldMeta.setAttribute("content", "old");

  const link = new FakeElement("a", null);
  link.setAttribute("href", "/docs");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "Docs";

  const oldBody = new FakeElement("div", null);
  oldBody.id = "old-page";
  oldBody.textContent = "old-page";

  const disposeCalls: string[] = [];
  const bootstrapCalls: string[] = [];
  const parsedDocs = new Map();

  const env = createContext({
    elements: [link, oldBody],
    fetchRoutes: {
      "http://localhost:3000/docs": {
        text: "__PAGE_DOC__",
        url: "http://localhost:3000/docs",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.document.title = "Old";
  appendManagedHead(env.document, [oldMeta]);
  env.context.__gosx_dispose_page = async function() {
    disposeCalls.push("dispose");
  };
  env.context.__gosx_bootstrap_page = async function() {
    bootstrapCalls.push("bootstrap");
  };

  const nextMeta = new FakeElement("meta", null);
  nextMeta.setAttribute("name", "description");
  nextMeta.setAttribute("content", "new");
  const nextBody = new FakeElement("main", null);
  nextBody.id = "new-page";
  nextBody.textContent = "new-page";

  parsedDocs.set("__PAGE_DOC__", buildNavigatedDocument({
    title: "Docs",
    headNodes: [nextMeta],
    bodyNodes: [nextBody],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(env.context.__gosx.navigation, env.context.__gosx_page_nav);
  assert.equal(typeof env.context.__gosx.navigation.navigate, "function");
  const clickListener = env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!;
  let prevented = false;
  clickListener({
    type: "click",
    button: 0,
    target: link,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, true);
  assert.deepEqual(disposeCalls, ["dispose"]);
  assert.deepEqual(bootstrapCalls, ["bootstrap"]);
  assert.equal(env.document.title, "Docs");
  assert.equal(env.context.location.href, "http://localhost:3000/docs");
  assert.equal(env.document.getElementById("new-page")!.textContent, "new-page");
  assert.equal(env.document.head.childNodes[1].getAttribute!("content"), "new");
  assert.equal(env.fetchCalls[0].init.headers!["X-GoSX-Navigation"], "1");
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:navigate");
  assert.equal(env.document.activeElement, env.document.getElementById("new-page"));
  assert.equal(env.document.activeElement!.getAttribute("tabindex"), "-1");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.focusTargetId, "new-page");
  assert.equal(env.document.body.childNodes.at(-1)!.textContent, "Docs");
  assert.equal(env.scrollCalls.length, 1);
  assert.equal(env.scrollCalls[0].length, 1);
  assert.equal(env.scrollCalls[0][0].top, 0);
  assert.equal(env.scrollCalls[0][0].left, 0);
  assert.equal(env.scrollCalls[0][0].behavior, "instant");
});

test("navigation revalidate invalidates cache and reconciles the current page without moving history or scroll", async () => {
  const url = "http://localhost:3000/agenda?day=one";
  const oldMain = new FakeElement("main", null);
  oldMain.id = "old-agenda";
  oldMain.textContent = "old";
  const oldMeta = new FakeElement("meta", null);
  oldMeta.setAttribute("name", "description");
  oldMeta.setAttribute("content", "old agenda");
  const parsedDocs = new Map();
  const env = createContext({
    elements: [oldMain],
    fetchRoutes: {
      [url]: { text: "__FRESH_AGENDA__", url },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.location.href = url;
  appendManagedHead(env.document, [oldMeta]);
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const freshMeta = new FakeElement("meta", null);
  freshMeta.setAttribute("name", "description");
  freshMeta.setAttribute("content", "fresh agenda");
  const freshMain = new FakeElement("main", null);
  freshMain.id = "fresh-agenda";
  freshMain.textContent = "fresh";
  parsedDocs.set("__FRESH_AGENDA__", buildNavigatedDocument({
    title: "Fresh agenda",
    headNodes: [freshMeta],
    bodyNodes: [freshMain],
  }));

  const stale: CachedPage = Promise.resolve({ html: "__STALE_AGENDA__", url });
  stale.__gosxCachedAt = Date.now();
  env.context.__gosx_page_cache = new Map([[url, stale]]);
  const historyCalls: HistoryCall[] = [];
  env.context.history = {
    pushState(_state: unknown, _title: string, nextURL: string) {
      historyCalls.push(["push", String(nextURL)]);
      env.context.location.href = String(nextURL);
    },
    replaceState(_state: unknown, _title: string, nextURL: string) {
      historyCalls.push(["replace", String(nextURL)]);
      env.context.location.href = String(nextURL);
    },
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(typeof env.context.__gosx.navigation.refresh, "function");
  assert.equal(typeof env.context.__gosx.navigation.refreshState, "function");
  assert.equal(typeof env.context.__gosx.navigation.revalidate, "function");
  assert.equal(typeof env.context.__gosx.navigation.getFetchEpoch, "function");
  const initialEpoch = env.context.__gosx.navigation.getFetchEpoch();
  assert.equal(initialEpoch.started, 0);
  assert.equal(initialEpoch.applied, 0);
  const refreshedState = env.context.__gosx.navigation.refresh();
  assert.equal(refreshedState.currentURL, url);
  assert.equal(typeof refreshedState.then, "undefined");
  assert.equal(env.fetchCalls.length, 0);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, initialEpoch.started);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, initialEpoch.applied);
  assert.equal(env.context.__gosx.navigation.refreshState().currentURL, url);
  assert.equal(await env.context.__gosx.navigation.revalidate(), true);
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 1);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, initialEpoch.started + 1);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, initialEpoch.applied + 1);
  assert.equal(env.fetchCalls[0].url, url);
  assert.notEqual(env.context.__gosx_page_cache.get(url), stale);
  assert.equal(env.document.title, "Fresh agenda");
  assert.equal(env.document.getElementById("fresh-agenda")!.textContent, "fresh");
  assert.equal(env.document.head.childNodes[1].getAttribute!("content"), "fresh agenda");
  assert.deepEqual(historyCalls, [["replace", url]]);
  assert.equal(env.context.location.href, url);
  assert.deepEqual(env.scrollCalls, []);
  assert.equal(env.document.activeElement, env.document.getElementById("fresh-agenda"));
});

test("programmatic navigation soft-fetches only same-origin HTTP URLs", async () => {
  const safeURL = "http://localhost:3000/safe";
  const redirectedURL = "http://localhost:3000/redirected-off-origin";
  const parsedDocs = new Map();
  const safeMain = new FakeElement("main", null);
  safeMain.id = "safe-page";
  parsedDocs.set("__SAFE_PAGE__", buildNavigatedDocument({
    title: "Safe",
    bodyNodes: [safeMain],
  }));
  const env = createContext({
    elements: [],
    fetchRoutes: {
      [safeURL]: { text: "__SAFE_PAGE__", url: safeURL },
      [redirectedURL]: { text: "__ATTACKER_PAGE__", url: "https://attacker.example/page" },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  const assigned: string[] = [];
  const replaced: string[] = [];
  env.context.location.assign = (url: string) => assigned.push(String(url));
  env.context.location.replace = (url: string) => replaced.push(String(url));
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(await env.context.__gosx.navigation.navigate(safeURL), true);
  assert.equal(env.fetchCalls.length, 1);
  assert.equal(env.document.getElementById("safe-page")!.id, "safe-page");

  await assert.rejects(
    env.context.__gosx.navigation.navigate(redirectedURL),
    /blocked cross-origin navigation response/,
  );
  assert.equal(env.fetchCalls.length, 2);
  assert.equal(env.document.getElementById("safe-page")!.id, "safe-page");

  assert.equal(await env.context.__gosx.navigation.navigate("https://elsewhere.example/path"), true);
  assert.deepEqual(assigned, ["https://elsewhere.example/path"]);
  assert.equal(env.fetchCalls.length, 2);
  assert.equal(await env.context.__gosx.navigation.navigate("https://elsewhere.example/replaced", { replace: true }), true);
  assert.deepEqual(replaced, ["https://elsewhere.example/replaced"]);
  assert.equal(env.fetchCalls.length, 2);

  const href = env.context.location.href;
  for (const unsafe of [
    "javascript:alert(1)",
    "data:text/html,attacker",
    "vbscript:msgbox(1)",
    "blob:http://localhost:3000/attacker",
    "http://[",
  ]) {
    await assert.rejects(
      env.context.__gosx.navigation.navigate(unsafe),
      /blocked unsafe navigation URL/,
      unsafe,
    );
  }
  assert.equal(env.context.location.href, href);
  assert.deepEqual(assigned, ["https://elsewhere.example/path"]);
  assert.deepEqual(replaced, ["https://elsewhere.example/replaced"]);
  assert.equal(env.fetchCalls.length, 2);
});

test("state-only refresh with a hash stays synchronous and does not advance the fetch epoch", () => {
  const url = "http://localhost:3000/agenda#details";
  const env = createContext({});
  env.context.location.href = url;

  runScript(navigationSource, env.context, "navigation_runtime.js");
  const initialEpoch = env.context.__gosx.navigation.getFetchEpoch();
  const snapshot = env.context.__gosx_page_nav.refresh();

  assert.equal(snapshot.currentURL, url);
  assert.equal(typeof snapshot.then, "undefined");
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, initialEpoch.started);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, initialEpoch.applied);
  assert.deepEqual(env.fetchCalls, []);
});

test("navigation carries an authored fragment across a fetch response that omits it and follows redirects", async () => {
  const requestedURL = "http://localhost:3000/board?view=mine#board-pool";
  const responseURL = "http://localhost:3000/board?view=all";
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      [requestedURL]: {
        text: "__REDIRECTED_BOARD__",
        url: responseURL,
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  const main = new FakeElement("main", null);
  main.id = "board-main";
  const pool = new FakeElement("section", null);
  pool.id = "board-pool";
  main.appendChild(pool);
  parsedDocs.set("__REDIRECTED_BOARD__", buildNavigatedDocument({
    title: "Board",
    bodyNodes: [main],
  }));
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const historyCalls: HistoryCall[] = [];
  env.context.history = {
    pushState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["push", String(url)]);
      env.context.location.href = String(url);
    },
    replaceState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["replace", String(url)]);
      env.context.location.href = String(url);
    },
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(await env.context.__gosx.navigation.navigate(requestedURL), true);
  await flushAsyncWork();

  assert.deepEqual(historyCalls, [["push", "http://localhost:3000/board?view=all#board-pool"]]);
  assert.equal(env.context.location.href, "http://localhost:3000/board?view=all#board-pool");
  assert.equal(env.fetchCalls[0].url, requestedURL);
  const renderedPool = env.document.getElementById("board-pool")!;
  assert.equal(renderedPool.scrollIntoViewCalls.length, 1);
  assert.equal(env.scrollCalls.length, 0);
  assert.equal(env.document.activeElement, renderedPool);
});

test("same-resource fragment navigation updates history and a11y without fetching", async () => {
  const pageURL = "http://localhost:3000/board";
  const env = createContext({});
  env.context.location.href = pageURL;
  const main = new FakeElement("main", null);
  main.id = "board-main";
  const first = new FakeElement("section", null);
  first.id = "first";
  const second = new FakeElement("section", null);
  second.id = "second";
  main.appendChild(first);
  main.appendChild(second);
  env.document.body.appendChild(main);
  const historyCalls: HistoryCall[] = [];
  env.context.history = {
    pushState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["push", String(url)]);
      env.context.location.href = String(url);
    },
    replaceState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["replace", String(url)]);
      env.context.location.href = String(url);
    },
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(await env.context.__gosx.navigation.navigate(pageURL + "#first"), true);
  assert.equal(await env.context.__gosx.navigation.navigate(pageURL + "#second", { replace: true }), true);
  assert.equal(await env.context.__gosx.navigation.navigate(pageURL), true);
  assert.equal(await env.context.__gosx.navigation.navigate(pageURL), true);

  assert.deepEqual(historyCalls, [
    ["push", pageURL + "#first"],
    ["replace", pageURL + "#second"],
    ["push", pageURL],
  ]);
  assert.deepEqual(env.fetchCalls, []);
  assert.equal(first.scrollIntoViewCalls.length, 1);
  assert.equal(second.scrollIntoViewCalls.length, 1);
  assert.equal(env.scrollCalls.length, 2);
  assert.equal(env.scrollCalls[0][0].top, 0);
  assert.equal(env.scrollCalls[1][0].top, 0);
  assert.equal(env.document.activeElement, main);
});

test("managed action hash redirects revalidate, replace history, and scroll to the authored target", async () => {
  const pageURL = "http://localhost:3000/board";
  const redirectURL = pageURL + "#board-pool";
  const actionURL = pageURL + "/__actions/add";
  const parsedDocs = new Map();
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]: { text: '{"ok":true,"redirect":"/board#board-pool"}', url: actionURL },
      [redirectURL]: { text: "__FRESH_BOARD__", url: pageURL },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.location.href = pageURL;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const main = new FakeElement("main", null);
  main.id = "board-main";
  const pool = new FakeElement("section", null);
  pool.id = "board-pool";
  main.appendChild(pool);
  parsedDocs.set("__FRESH_BOARD__", buildNavigatedDocument({
    title: "Board",
    bodyNodes: [main],
  }));
  const stale: CachedPage = Promise.resolve({ html: "__STALE_BOARD__", url: pageURL });
  stale.__gosxCachedAt = Date.now();
  env.context.__gosx_page_cache = new Map([[redirectURL, stale]]);
  const historyCalls: HistoryCall[] = [];
  env.context.history = {
    pushState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["push", String(url)]);
      env.context.location.href = String(url);
    },
    replaceState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["replace", String(url)]);
      env.context.location.href = String(url);
    },
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.deepEqual(env.fetchCalls.map((call) => call.url), [actionURL, redirectURL]);
  assert.notEqual(env.context.__gosx_page_cache.get(redirectURL), stale);
  assert.deepEqual(historyCalls, [["replace", redirectURL]]);
  assert.equal(env.scrollCalls.length, 0);
  assert.equal(env.document.getElementById("board-pool")!.scrollIntoViewCalls.length, 1);
  assert.equal(env.document.activeElement, env.document.getElementById("board-pool"));
});

test("managed links retain the current page on pre-apply failures and can retry", async () => {
  for (const failure of ["network", "http", "parse"]) {
    const url = "http://localhost:3000/target";
    const original = "http://localhost:3000/source";
    const link = new FakeElement("a", null);
    link.setAttribute("href", "/target");
    link.setAttribute("data-gosx-link", "");
    const draft = new FakeElement("input", null);
    draft.id = "draft";
    draft.value = "unsaved work";
    let attempts = 0, disposed = 0;
    const env = createContext({
      elements: [link, draft],
      fetchRoutes: { [url]: () => {
        attempts += 1;
        if (attempts === 1 && failure === "network") throw new TypeError("network offline");
        if (attempts === 1 && failure === "http") return {ok: false, status: 503, text: "unavailable", url};
        return {text: attempts === 1 && failure === "parse" ? "__BAD__" : "__OK__", url};
      }},
      parseHTML(html) {
        if (html === "__BAD__") throw new Error("invalid page");
        const main = new FakeElement("main", null);
        main.id = "target-page";
        return buildNavigatedDocument({title: "Target", bodyNodes: [main]});
      },
    });
    const alerts: string[] = [];
    env.context.alert = (message: string) => alerts.push(message);
    env.context.location.href = original;
    env.context.__gosx_dispose_page = async function() { disposed += 1; };
    env.context.__gosx_bootstrap_page = async function() {};
    runScript(navigationSource, env.context, "navigation_runtime.js");
    draft.focus();
    const click = () => env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!({
      type: "click", button: 0, target: link, defaultPrevented: false,
      metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
      preventDefault() { this.defaultPrevented = true; },
    });
    click();
    await flushAsyncWork();
    assert.equal(env.context.location.href, original, failure);
    assert.equal(env.document.getElementById("draft"), draft, failure);
    assert.equal(draft.value, "unsaved work", failure);
    assert.equal(env.document.activeElement, draft, failure);
    assert.equal(disposed, 0, failure);
    assert.equal(env.context.__gosx.navigation.getState().phase, "idle", failure);
    assert.equal(alerts.length, 1, failure + " must show an error without an opt-in toast host");
    assert.match(alerts[0], /try the link again/i);
    click();
    await flushAsyncWork();
    assert.equal(attempts, 2, failure + " retry must fetch again");
    assert.equal(env.context.location.href, url, failure);
    assert.ok(env.document.getElementById("target-page"), failure);
  }
});

test("hostless navigation errors replace older alerts and can be dismissed", async () => {
  const url = "http://localhost:3000/unavailable";
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/unavailable");
  link.setAttribute("data-gosx-link", "");
  const env = createContext({elements: [link], fetchRoutes: {[url]: {ok: false, status: 503, text: "unavailable", url}}});
  const createElement = env.document.createElement.bind(env.document);
  env.document.createElement = function(tag) {
    const element = createElement(tag);
    if (tag === "div") element.showPopover = function() {};
    return element;
  };
  runScript(navigationSource, env.context, "navigation_runtime.js");
  const click = (target: FakeElement | null) => env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!({
    type: "click", button: 0, target, defaultPrevented: false,
    metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  click(link);
  await flushAsyncWork();
  const first = env.document.body.querySelector("[data-gosx-navigation-error]");
  assert.ok(first);
  click(link);
  await flushAsyncWork();
  const notices = env.document.body.querySelectorAll("[data-gosx-navigation-error]");
  assert.equal(notices.length, 1);
  assert.notEqual(notices[0], first);
  assert.equal(notices[0].parentNode, env.document.body, "notice is outside the link's layout");
  assert.equal(notices[0].getAttribute("style"), null, "notice works without inline CSS");
  const dismiss = notices[0].querySelector("[data-gosx-toast-dismiss]");
  assert.ok(dismiss);
  assert.equal(dismiss.getAttribute("type"), "button");
  assert.equal(dismiss.getAttribute("aria-label"), "Dismiss notification");
  click(dismiss);
  assert.equal(env.document.body.querySelector("[data-gosx-navigation-error]"), null);
  assert.notEqual(env.context.location.href, url);
});

test("managed navigation failures use the page's alert toast host", async () => {
  const url = "http://localhost:3000/unavailable";
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/unavailable");
  link.setAttribute("data-gosx-link", "");
  const host = new FakeElement("div", null);
  host.setAttribute("data-gosx-toast-host", "");
  const env = createContext({elements: [link, host], fetchRoutes: {[url]: {ok: false, status: 503, text: "unavailable", url}}});
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!({type: "click", button: 0, target: link,
    defaultPrevented: false, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    preventDefault() { this.defaultPrevented = true; }});
  await flushAsyncWork();
  const toast = host.querySelector("[data-gosx-toast]");
  assert.ok(toast);
  assert.equal(toast.getAttribute("role"), "alert");
  assert.equal(toast.getAttribute("data-gosx-toast-kind"), "error");
  assert.match(toast.querySelector(".gosx-toast__message").textContent, /try the link again/i);
  assert.notEqual(env.context.location.href, url);
});

test("managed links still hard-load when page application fails", async () => {
  const url = "http://localhost:3000/target";
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/target");
  link.setAttribute("data-gosx-link", "");
  const env = createContext({elements: [link], fetchRoutes: {[url]: {text: "__OK__", url}},
    parseHTML() { return buildNavigatedDocument({title: "Target", bodyNodes: [new FakeElement("main", null)]}); }});
  env.context.__gosx_dispose_page = async function() { throw new Error("dispose failed"); };
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!({type: "click", button: 0, target: link,
    defaultPrevented: false, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    preventDefault() { this.defaultPrevented = true; }});
  await flushAsyncWork();
  assert.equal(env.context.location.href, url);
  env.context.__gosx_dispose_page = async function() {};
});

test("navigation revalidate rejects cleanly so callers can use the documented hard-load fallback", async () => {
  const url = "http://localhost:3000/agenda";
  const oldMain = new FakeElement("main", null);
  oldMain.id = "current-agenda";
  oldMain.textContent = "still current";
  const env = createContext({
    elements: [oldMain],
    fetchRoutes: {
      [url]: { ok: false, status: 503, text: "unavailable", url },
    },
  });
  env.context.location.href = url;
  let reloads = 0;
  env.context.location.reload = function() { reloads += 1; };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await assert.rejects(
    env.context.__gosx.navigation.revalidate().catch(function(error: unknown) {
      env.context.location.reload();
      throw error;
    }),
    /navigation fetch failed with status 503/,
  );

  assert.equal(reloads, 1);
  assert.equal(env.context.location.href, url);
  assert.equal(env.document.getElementById("current-agenda")!.textContent, "still current");
  assert.equal(env.context.__gosx.navigation.getState().phase, "idle");
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, 1);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, 0);
});

test("navigation fetch epoch stays uncommitted while pending and commits after page apply", async () => {
  const url = "http://localhost:3000/pending";
  let resolveFetch!: (reply: FetchReply) => void;
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      [url]: () => new Promise((resolve) => { resolveFetch = resolve; }),
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const main = new FakeElement("main", null);
  main.id = "pending-applied";
  parsedDocs.set("__PENDING_PAGE__", buildNavigatedDocument({
    title: "Pending",
    bodyNodes: [main],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  const revalidation = env.context.__gosx.navigation.revalidate();
  await Promise.resolve();
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, 1);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, 0);

  resolveFetch({ text: "__PENDING_PAGE__", url });
  assert.equal(await revalidation, true);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, 1);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, 1);
});

test("navigation fetch epoch does not commit when page application fails", async () => {
  const url = "http://localhost:3000/apply-failure";
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      [url]: { text: "__APPLY_FAILURE_PAGE__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {
    throw new Error("dispose failed before apply");
  };
  parsedDocs.set("__APPLY_FAILURE_PAGE__", buildNavigatedDocument({
    title: "Apply failure",
    bodyNodes: [new FakeElement("main", null)],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await assert.rejects(env.context.__gosx.navigation.revalidate(), /dispose failed before apply/);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, 1);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, 0);
  env.context.__gosx_dispose_page = async function() {};
});

test("declarative revalidation logs one warning and stays disabled for an invalid interval", () => {
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-revalidate-interval", "10h");
  const env = createContext({ elements: [main] });
  const timers = installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(timers.count(), 0);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-revalidate-interval/);
});

test("declarative revalidation logs one warning and stays disabled for a cross-origin src", () => {
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  main.setAttribute("data-gosx-revalidate-src", "https://other.example/api/version");
  const env = createContext({ elements: [main] });
  const timers = installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(timers.count(), 0);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-revalidate-src/);
});

test("declarative revalidation without a src revalidates unconditionally on the interval", async () => {
  const url = "http://localhost:3000/scoreboard";
  const main = new FakeElement("main", null);
  main.id = "scoreboard";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [url]: { text: "__SCOREBOARD_REFRESH__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const freshMain = new FakeElement("main", null);
  freshMain.id = "scoreboard";
  freshMain.setAttribute("data-gosx-revalidate-interval", "4s");
  parsedDocs.set("__SCOREBOARD_REFRESH__", buildNavigatedDocument({
    title: "Scoreboard",
    bodyNodes: [freshMain],
  }));

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  timers.runInterval(4000);
  await flushAsyncWork();

  assert.equal(env.fetchCalls.filter((call) => call.url === url).length, 1);
  assert.equal(timers.count(), 1, "the refreshed page still carries the attribute, so the timer survives");
});

test("declarative revalidation triggers exactly once when its src body changes, and never while it stays the same", async () => {
  const url = "http://localhost:3000/draft-room";
  const versionURL = "http://localhost:3000/api/league/version";
  const main = new FakeElement("main", null);
  main.id = "draft-room";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  main.setAttribute("data-gosx-revalidate-src", "/api/league/version");
  let versionBody = '{"version":1}';
  let versionCalls = 0;
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [versionURL]: () => {
        versionCalls += 1;
        return { text: versionBody };
      },
      [url]: { text: "__DRAFT_ROOM_REFRESH__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const freshMain = new FakeElement("main", null);
  freshMain.id = "draft-room";
  freshMain.setAttribute("data-gosx-revalidate-interval", "4s");
  freshMain.setAttribute("data-gosx-revalidate-src", "/api/league/version");
  parsedDocs.set("__DRAFT_ROOM_REFRESH__", buildNavigatedDocument({
    title: "Draft room",
    bodyNodes: [freshMain],
  }));

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 1, "the first successful poll only records the baseline");
  assert.equal(env.fetchCalls.filter((call) => call.url === url).length, 0);

  versionBody = '{"version":2}';
  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 2);
  assert.equal(env.fetchCalls.filter((call) => call.url === url).length, 1, "a changed body triggers exactly one revalidate");

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 3);
  assert.equal(env.fetchCalls.filter((call) => call.url === url).length, 1, "an unchanged body never triggers a second revalidate");

  const versionRequest = env.fetchCalls.find((call) => call.url === versionURL)!;
  assert.equal(versionRequest.init.headers!.Accept, "application/json");
  assert.equal(versionRequest.init.cache, "no-store");
});

test("declarative revalidation skips a tick while the document is hidden", async () => {
  const url = "http://localhost:3000/scoreboard";
  const versionURL = "http://localhost:3000/api/league/version";
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  main.setAttribute("data-gosx-revalidate-src", "/api/league/version");
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [versionURL]: { text: '{"version":1}' },
    },
  });
  env.context.location.href = url;
  env.document.visibilityState = "hidden";

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  timers.runInterval(4000);
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 0, "a hidden document must skip the tick entirely");
});

test("declarative revalidation skips a tick while an input, textarea, or select is focused", async () => {
  const url = "http://localhost:3000/scoreboard";
  const versionURL = "http://localhost:3000/api/league/version";
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  main.setAttribute("data-gosx-revalidate-src", "/api/league/version");
  const input = new FakeElement("input", null);
  main.appendChild(input);
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [versionURL]: { text: '{"version":1}' },
    },
  });
  env.context.location.href = url;
  env.document.activeElement = input;

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  timers.runInterval(4000);
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 0, "a focused form control must skip the tick entirely");
});

test("declarative revalidation skips a tick while a navigation is already in flight", async () => {
  const url = "http://localhost:3000/scoreboard";
  const versionURL = "http://localhost:3000/api/league/version";
  const otherURL = "http://localhost:3000/other";
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  main.setAttribute("data-gosx-revalidate-src", "/api/league/version");
  let resolvePending!: (reply: FetchReply) => void;
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [versionURL]: { text: '{"version":1}' },
      [otherURL]: () => new Promise((resolve) => { resolvePending = resolve; }),
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  parsedDocs.set("__OTHER_PAGE__", buildNavigatedDocument({
    title: "Other",
    bodyNodes: [new FakeElement("main", null)],
  }));

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  const pending = env.context.__gosx.navigation.navigate(otherURL, { replace: false });
  await Promise.resolve();
  assert.equal(env.context.__gosx.navigation.getState().phase, "pending");

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === versionURL).length,
    0,
    "an in-flight navigation must skip the tick entirely",
  );

  resolvePending({ text: "__OTHER_PAGE__", url: otherURL });
  assert.equal(await pending, true);
});

test("declarative revalidation tears down its interval when a soft navigation lands on a page without the attribute", async () => {
  const url = "http://localhost:3000/plain-page";
  const main = new FakeElement("main", null);
  main.id = "draft-room";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [url]: { text: "__PLAIN_PAGE__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const plainMain = new FakeElement("main", null);
  plainMain.id = "plain-page";
  parsedDocs.set("__PLAIN_PAGE__", buildNavigatedDocument({
    title: "Plain page",
    bodyNodes: [plainMain],
  }));

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  assert.equal(await env.context.__gosx.navigation.navigate(url, { replace: false }), true);
  await flushAsyncWork();

  assert.equal(timers.count(), 0, "the new page carries no revalidate attribute, so the timer must be cleared");
});

test("declarative revalidation discards a stale-generation poll that settles after navigation moved on", async () => {
  const pageBURL = "http://localhost:3000/draft-room-b";
  const versionURL = "http://localhost:3000/api/league/version";
  const main = new FakeElement("main", null);
  main.id = "draft-room";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  main.setAttribute("data-gosx-revalidate-src", "/api/league/version");

  let versionCalls = 0;
  let resolveStalePoll!: (reply: FetchReply) => void;
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [versionURL]: () => {
        versionCalls += 1;
        if (versionCalls === 2) {
          // Held pending so it settles only after the test navigates away.
          return new Promise((resolve) => { resolveStalePoll = resolve; });
        }
        return { text: '{"version":1}' };
      },
      [pageBURL]: { text: "__PAGE_B__", url: pageBURL },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = "http://localhost:3000/draft-room";
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const pageBMain = new FakeElement("main", null);
  pageBMain.id = "draft-room-b";
  pageBMain.setAttribute("data-gosx-revalidate-interval", "4s");
  pageBMain.setAttribute("data-gosx-revalidate-src", "/api/league/version");
  parsedDocs.set("__PAGE_B__", buildNavigatedDocument({
    title: "Draft room B",
    bodyNodes: [pageBMain],
  }));

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  // The first tick on page A records the version=1 baseline.
  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 1);

  // The second tick on page A starts a poll this test holds open.
  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 2);

  // Navigate to page B while that poll is still in flight. finalizeNavigation
  // re-runs setupPageRevalidation, which must bump the generation counter so
  // the still-pending page-A poll can no longer write page B's baseline.
  assert.equal(await env.context.__gosx.navigation.navigate(pageBURL, { replace: false }), true);
  await flushAsyncWork();
  assert.equal(timers.count(), 1, "page B also declares periodic revalidation");

  // Resolve the stale page-A poll with a changed body. Without the
  // generation guard this would wrongly seed page B's baseline and skip
  // page B's own first (baseline-only) tick.
  resolveStalePoll({ text: '{"version":2}' });
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === pageBURL).length,
    1,
    "the stale poll must not trigger a revalidate navigation",
  );

  // Page B's own first tick must still behave like a fresh baseline read.
  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 3);
  assert.equal(
    env.fetchCalls.filter((call) => call.url === pageBURL).length,
    1,
    "page B's first tick only records its own baseline",
  );
});

test("declarative revalidation logs one warning and stays disabled for an interval past the 32-bit timer bound", () => {
  const main = new FakeElement("main", null);
  // 2147484s = 2147484000ms, one second's worth of interval steps past the
  // 32-bit setInterval/setTimeout delay bound (2147483647ms).
  main.setAttribute("data-gosx-revalidate-interval", "2147484s");
  const env = createContext({ elements: [main] });
  const timers = installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(timers.count(), 0);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-revalidate-interval/);
});

test("declarative revalidation clamps an interval over 1 hour and warns once", async () => {
  const url = "http://localhost:3000/scoreboard";
  const main = new FakeElement("main", null);
  main.id = "scoreboard";
  main.setAttribute("data-gosx-revalidate-interval", "90m");
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [url]: { text: "__SCOREBOARD_REFRESH__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const freshMain = new FakeElement("main", null);
  freshMain.id = "scoreboard";
  freshMain.setAttribute("data-gosx-revalidate-interval", "90m");
  parsedDocs.set("__SCOREBOARD_REFRESH__", buildNavigatedDocument({
    title: "Scoreboard",
    bodyNodes: [freshMain],
  }));

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(timers.count(), 1);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-revalidate-interval/);
  assert.match(env.consoleLogs.warn[0], /1 hour/);
  assert.equal(
    timers.runInterval(60 * 60 * 1000),
    1,
    "the 90-minute interval must be clamped to a 1 hour timer delay",
  );
});

test("declarative revalidation skips a tick while the previous poll has not settled", async () => {
  const url = "http://localhost:3000/scoreboard";
  const versionURL = "http://localhost:3000/api/league/version";
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  main.setAttribute("data-gosx-revalidate-src", "/api/league/version");
  let versionCalls = 0;
  let resolveVersion!: (reply: FetchReply) => void;
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [versionURL]: () => {
        versionCalls += 1;
        return new Promise((resolve) => { resolveVersion = resolve; });
      },
    },
  });
  env.context.location.href = url;

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 1, "the first tick starts a poll this test holds open");

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 1, "a second tick must not start an overlapping poll while the first is in flight");

  resolveVersion({ text: '{"version":1}' });
  await flushAsyncWork();

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(versionCalls, 2, "once the first poll settles, the next tick starts a new one");
});

test("declarative revalidation runs one immediate tick when a full interval elapsed while the document was hidden", async () => {
  const url = "http://localhost:3000/scoreboard";
  const main = new FakeElement("main", null);
  main.id = "scoreboard";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [url]: { text: "__SCOREBOARD_REFRESH__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const freshMain = new FakeElement("main", null);
  freshMain.id = "scoreboard";
  freshMain.setAttribute("data-gosx-revalidate-interval", "4s");
  parsedDocs.set("__SCOREBOARD_REFRESH__", buildNavigatedDocument({
    title: "Scoreboard",
    bodyNodes: [freshMain],
  }));

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  env.document.visibilityState = "hidden";
  env.document.dispatchEvent({ type: "visibilitychange" });

  clock.advance(4000);
  env.document.visibilityState = "visible";
  env.document.dispatchEvent({ type: "visibilitychange" });
  await flushAsyncWork();

  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    1,
    "one full interval elapsed while hidden, so visibility recovery runs an immediate tick",
  );

  // A second visible event without an intervening hidden period must not
  // fire another catch-up tick.
  env.document.dispatchEvent({ type: "visibilitychange" });
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    1,
    "the catch-up tick fires at most once per hidden period",
  );
});

test("declarative revalidation skips the catch-up tick when less than a full interval elapsed while hidden", async () => {
  const url = "http://localhost:3000/scoreboard";
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [url]: { text: "__SCOREBOARD_REFRESH__", url },
    },
  });
  env.context.location.href = url;

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  env.document.visibilityState = "hidden";
  env.document.dispatchEvent({ type: "visibilitychange" });

  clock.advance(2000);
  env.document.visibilityState = "visible";
  env.document.dispatchEvent({ type: "visibilitychange" });
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 0, "under one interval elapsed while hidden, so no catch-up tick runs");
});

test("declarative revalidation skips a tick while a managed form submission is in flight", async () => {
  const url = "http://localhost:3000/scoreboard";
  const actionURL = "http://localhost:3000/scoreboard/__actions/save";
  const main = new FakeElement("main", null);
  main.id = "scoreboard";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");

  let resolveAction!: (reply: FetchReply) => void;
  const parsedDocs = new Map();
  const env = createContext({
    elements: [main, form],
    fetchRoutes: {
      [actionURL]: () => new Promise((resolve) => { resolveAction = resolve; }),
      [url]: { text: "__SCOREBOARD_REFRESH__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const freshMain = new FakeElement("main", null);
  freshMain.id = "scoreboard";
  freshMain.setAttribute("data-gosx-revalidate-interval", "4s");
  parsedDocs.set("__SCOREBOARD_REFRESH__", buildNavigatedDocument({
    title: "Scoreboard",
    bodyNodes: [freshMain],
  }));

  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  const submitListener = env.document.eventListeners.get("submit")![0];
  submitListener({
    type: "submit",
    target: form,
    submitter: null,
    defaultPrevented: false,
    preventDefault() {},
  });
  await flushAsyncWork();

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    0,
    "a pending managed form submission must skip the tick entirely",
  );

  resolveAction({ text: "{}" });
  await flushAsyncWork();

  timers.runInterval(4000);
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    1,
    "once the submission settles, the next tick runs normally",
  );
});

test("navigation runtime sends typed beacons once per soft navigation path", async () => {
  function beaconScript() {
    const script = new FakeElement("script", null);
    script.setAttribute("type", "application/json");
    script.setAttribute("data-gosx-navigation-beacon", "");
    script.textContent = JSON.stringify({
      name: "first-party-pageview",
      url: "/__internal/attribution/pageview",
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      pathField: "path",
      navigationIDField: "navigation_id",
    });
    return script;
  }

  const parsedDocs = new Map();
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/docs?tab=runtime");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "Docs";

  const env = createContext<unknown, string>({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/docs?tab=runtime": {
        text: "__DOCS_PAGE__",
        url: "http://localhost:3000/docs?tab=runtime",
      },
      "/__internal/attribution/pageview": { status: 204, text: "" },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  appendManagedHead(env.document, [beaconScript()]);

  const samePageLink = new FakeElement("a", null);
  samePageLink.setAttribute("href", "/docs?tab=runtime");
  samePageLink.setAttribute("data-gosx-link", "");
  samePageLink.textContent = "Docs current";

  const nextMain = new FakeElement("main", null);
  nextMain.id = "docs-page";
  nextMain.appendChild(samePageLink);
  parsedDocs.set("__DOCS_PAGE__", buildNavigatedDocument({
    title: "Docs",
    headNodes: [beaconScript()],
    bodyNodes: [nextMain],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs?tab=runtime");
  await flushAsyncWork();

  const beaconCalls = () => env.fetchCalls.filter((call) => call.url === "/__internal/attribution/pageview");
  assert.equal(beaconCalls().length, 1);
  const first = beaconCalls()[0];
  assert.equal(first.init.method, "POST");
  assert.equal(first.init.credentials, "same-origin");
  assert.equal(first.init.keepalive, true);
  const payload = JSON.parse(first.init.body!);
  assert.deepEqual(payload, {
    path: "/docs?tab=runtime",
    navigation_id: payload.navigation_id,
  });
  assert.match(payload.navigation_id, /^[0-9a-f-]{36}$/);

  const clickListener = env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!;
  clickListener({
    type: "click",
    button: 0,
    target: samePageLink,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(beaconCalls().length, 1);
});

test("navigation runtime aborts stale fetches and lets the newest navigation win", async () => {
  class TestAbortSignal {
    declare aborted: boolean;
    declare listeners: (() => void)[];

    constructor() {
      this.aborted = false;
      this.listeners = [];
    }

    addEventListener(type: string, listener: () => void) {
      if (type === "abort") this.listeners.push(listener);
    }
  }

  class TestAbortController {
    declare signal: TestAbortSignal;

    constructor() {
      this.signal = new TestAbortSignal();
    }

    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      for (const listener of this.signal.listeners) listener();
    }
  }

  const slowDoc = buildNavigatedDocument({
    title: "Slow",
    bodyNodes: [new FakeElement("main", null)],
  });
  (slowDoc.body.firstChild as FakeElement).id = "slow-page";
  slowDoc.body.firstChild.textContent = "slow";
  const fastDoc = buildNavigatedDocument({
    title: "Fast",
    bodyNodes: [new FakeElement("main", null)],
  });
  (fastDoc.body.firstChild as FakeElement).id = "fast-page";
  fastDoc.body.firstChild.textContent = "fast";

  const parsedDocs = new Map([
    ["__SLOW_PAGE__", slowDoc],
    ["__FAST_PAGE__", fastDoc],
  ]);
  const env = createContext({
    elements: [],
    fetchRoutes: {
      "http://localhost:3000/slow": (url, init) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ text: "__SLOW_PAGE__", url }), 30);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          const error = new Error("navigation aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
      "http://localhost:3000/fast": { text: "__FAST_PAGE__", url: "http://localhost:3000/fast" },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.AbortController = TestAbortController;

  runScript(navigationSource, env.context, "navigation_runtime.js");
  const slow = env.context.__gosx_page_nav.navigate("http://localhost:3000/slow");
  const fast = env.context.__gosx_page_nav.navigate("http://localhost:3000/fast");
  const results = await Promise.all([slow, fast]);

  assert.deepEqual(results, [false, true]);
  assert.equal(env.context.location.href, "http://localhost:3000/fast");
  assert.equal(env.document.getElementById("fast-page")!.textContent, "fast");
  assert.equal(env.document.getElementById("slow-page"), null);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, 2);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, 2);
});

test("without AbortController a late navigation cannot change the committed page", async () => {
  const slowURL = "http://localhost:3000/slow";
  const fastURL = "http://localhost:3000/fast";
  let releaseSlow!: () => void;
  const env = createContext({
    fetchRoutes: {
      [slowURL]: () => new Promise(resolve => {
        releaseSlow = () => resolve({ text: "Slow", url: slowURL });
      }),
      [fastURL]: { text: "Fast", url: fastURL },
    },
    parseHTML(title: string) {
      const main = new FakeElement("main", null);
      main.id = title.toLowerCase();
      return buildNavigatedDocument({ title, bodyNodes: [main] });
    },
  });
  env.context.AbortController = undefined;
  const history: string[] = [];
  env.context.history = {
    pushState(_state: unknown, _title: string, url: string) {
      history.push(String(url));
      env.context.location.href = String(url);
    },
    replaceState() { assert.fail("neither navigation requests replacement"); },
  };
  runScript(navigationSource, env.context, "navigation_runtime.js");
  const nav = env.context.__gosx.navigation;
  const slow = nav.navigate(slowURL);
  const fast = nav.navigate(fastURL);
  assert.equal(nav.getState().pendingURL, fastURL);
  assert.equal(await fast, true);
  const focused = env.document.activeElement!;
  assert.equal(focused.id, "fast");
  releaseSlow();
  assert.equal(await slow, false);
  await flushAsyncWork();
  assert.deepEqual(history, [fastURL]);
  assert.equal(env.context.location.href, fastURL);
  assert.equal(env.document.title, "Fast");
  assert.equal(env.document.activeElement, focused);
  assert.equal(env.scrollCalls.length, 1);
  assert.equal(nav.getState().phase, "idle");
  assert.equal(nav.getState().pendingURL, "");
  assert.equal(nav.getFetchEpoch().applied, 2);
  assert.equal(env.document.querySelector("[data-gosx-announcer]").textContent, "Fast");
  assert.deepEqual(env.document.dispatchedEvents.filter(e => e.type === "gosx:navigate")
    .map(e => e.detail!.url), [fastURL]);
});

test("same-target pending navigations share one fetch and let the newest caller apply", async () => {
  class TestAbortSignal {
    declare aborted: boolean;
    declare listeners: (() => void)[];

    constructor() {
      this.aborted = false;
      this.listeners = [];
    }

    addEventListener(type: string, listener: () => void) {
      if (type === "abort") this.listeners.push(listener);
    }
  }

  class TestAbortController {
    declare signal: TestAbortSignal;

    constructor() {
      this.signal = new TestAbortSignal();
    }

    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      for (const listener of this.signal.listeners) listener();
    }
  }

  for (const mode of ["ordinary", "revalidate"]) {
    const url = "http://localhost:3000/coalesced-" + mode;
    let resolveFetch!: (reply: FetchReply) => void;
    const parsedDocs = new Map();
    const main = new FakeElement("main", null);
    main.id = "coalesced-page-" + mode;
    main.textContent = mode;
    parsedDocs.set("__COALESCED_PAGE__", buildNavigatedDocument({
      title: "Coalesced " + mode,
      bodyNodes: [main],
    }));
    const env = createContext({
      fetchRoutes: {
        [url]: (_url, init) => new Promise((resolve, reject) => {
          resolveFetch = resolve;
          init.signal!.addEventListener("abort", () => {
            const error = new Error("navigation aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
      },
      parseHTML(html) { return parsedDocs.get(html); },
    });
    env.context.AbortController = TestAbortController;
    if (mode === "revalidate") env.context.location.href = url;
    env.context.__gosx_dispose_page = async function() {};
    env.context.__gosx_bootstrap_page = async function() {};

    runScript(navigationSource, env.context, "navigation_runtime.js");
    const first = mode === "revalidate"
      ? env.context.__gosx.navigation.revalidate()
      : env.context.__gosx.navigation.navigate(url);
    const newest = mode === "revalidate"
      ? env.context.__gosx.navigation.revalidate()
      : env.context.__gosx.navigation.navigate(url);
    await Promise.resolve();

    assert.equal(env.fetchCalls.length, 1, mode);
    assert.equal(env.context.__gosx.navigation.getState().phase, "pending", mode);
    resolveFetch({ text: "__COALESCED_PAGE__", url });
    assert.deepEqual(await Promise.all([first, newest]), [false, true], mode);
    assert.equal(env.document.getElementById("coalesced-page-" + mode)!.textContent, mode);
    assert.equal(env.context.__gosx.navigation.getState().phase, "idle", mode);
    const epoch = env.context.__gosx.navigation.getFetchEpoch();
    assert.equal(epoch.started, 1, mode);
    assert.equal(epoch.applied, 1, mode);
  }
});

test("stale same-URL requests cannot evict a newer cached request", async () => {
  for (const staleOutcome of ["reject", "no-store"]) {
    const url = "http://localhost:3000/agenda-race-" + staleOutcome;
    const middleURL = "http://localhost:3000/race-middle-" + staleOutcome;
    const link = new FakeElement("a", null);
    link.setAttribute("href", url);
    link.setAttribute("data-gosx-link", "");
    let settleStale!: () => void;
    let resolveFresh!: (reply: FetchReply) => void;
    let routeCalls = 0;
    const parsedDocs = new Map();
    const env = createContext({
      elements: [link],
      fetchRoutes: {
        [url]: () => {
          routeCalls += 1;
          if (routeCalls === 1) {
            return new Promise((resolve, reject) => {
              settleStale = staleOutcome === "reject"
                ? () => reject(new Error("stale request failed"))
                : () => resolve({ text: "__STALE_NO_STORE__", url });
            });
          }
          return new Promise((resolve) => { resolveFresh = resolve; });
        },
        [middleURL]: { text: "__RACE_MIDDLE__", url: middleURL },
      },
      parseHTML(html) { return parsedDocs.get(html); },
    });
    env.context.__gosx_dispose_page = async function() {};
    env.context.__gosx_bootstrap_page = async function() {};
    const noStoreMeta = new FakeElement("meta", null);
    noStoreMeta.setAttribute("name", "gosx-page-cache");
    noStoreMeta.setAttribute("content", "no-store");
    parsedDocs.set("__STALE_NO_STORE__", buildNavigatedDocument({
      title: "Stale",
      headNodes: [noStoreMeta],
      bodyNodes: [new FakeElement("main", null)],
    }));
    parsedDocs.set("__RACE_MIDDLE__", buildNavigatedDocument({
      title: "Middle",
      bodyNodes: [new FakeElement("main", null)],
    }));
    const freshMain = new FakeElement("main", null);
    freshMain.id = "fresh-race-" + staleOutcome;
    freshMain.textContent = "fresh " + staleOutcome;
    parsedDocs.set("__FRESH_RACE__", buildNavigatedDocument({
      title: "Fresh",
      bodyNodes: [freshMain],
    }));

    runScript(navigationSource, env.context, "navigation_runtime.js");
    const stale = env.context.__gosx.navigation.navigate(url, { force: true, revalidate: true });
    assert.equal(await env.context.__gosx.navigation.navigate(middleURL), true, staleOutcome);
    const fresh = env.context.__gosx.navigation.navigate(url, { force: true, revalidate: true });
    await Promise.resolve();
    assert.equal(routeCalls, 2, staleOutcome);

    settleStale();
    const staleResult = await stale;
    assert.equal(staleResult, false, staleOutcome);
    env.document.eventListeners.get("mouseover")![0]({ type: "mouseover", target: link });
    await Promise.resolve();
    assert.equal(routeCalls, 2, staleOutcome + " must retain request B");

    resolveFresh({ text: "__FRESH_RACE__", url });
    assert.equal(await fresh, true, staleOutcome);
    assert.equal(env.context.__gosx_page_cache.has(url), true, staleOutcome);
    assert.equal(
      env.document.getElementById("fresh-race-" + staleOutcome)!.textContent,
      "fresh " + staleOutcome,
    );
  }
});

test("navigation runtime reports failures through the shared diagnostics policy", async () => {
  const env = createContext({
    elements: [],
    fetchRoutes: {
      "http://localhost:3000/broken": {
        ok: false,
        status: 503,
        text: "unavailable",
        url: "http://localhost:3000/broken",
      },
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  runScript(navigationSource, env.context, "navigation_runtime.js");

  await assert.rejects(
    env.context.__gosx_page_nav.navigate("http://localhost:3000/broken"),
    /navigation fetch failed with status 503/
  );
  const issue = env.context.__gosx.listIssues().find((entry: { scope: string }) => entry.scope === "navigation");
  assert.ok(issue);
  assert.equal(issue.type, "navigation");
  assert.equal(issue.severity, "warning");
  assert.equal(issue.phase, "navigation");
  assert.equal(issue.source, "http://localhost:3000/broken");
});

test("navigation runtime loads patch, lifecycle, and managed scripts before page bootstrap", async () => {
  const parsedDocs = new Map();
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/docs/runtime");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "Runtime";

  const env = createContext({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/docs/runtime": {
        text: "__SCRIPT_DOC__",
        url: "http://localhost:3000/docs/runtime",
      },
      "http://localhost:3000/patch.js": {
        text: "window.__scriptOrder.push('patch');",
        url: "http://localhost:3000/patch.js",
      },
      "http://localhost:3000/lifecycle.js": {
        text: "window.__scriptOrder.push('lifecycle');",
        url: "http://localhost:3000/lifecycle.js",
      },
      "http://localhost:3000/managed.js": {
        text: "window.__scriptOrder.push('managed');",
        url: "http://localhost:3000/managed.js",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.__scriptOrder = [];

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const originalBootstrap = env.context.__gosx_bootstrap_page;
  env.context.__gosx_bootstrap_page = async function() {
    env.context.__scriptOrder.push("bootstrap");
    return originalBootstrap();
  };
  env.context.__gosx_dispose_page = async function() {
    env.context.__scriptOrder.push("dispose");
  };

  const patchScript = new FakeElement("script", null);
  patchScript.setAttribute("data-gosx-script", "patch");
  patchScript.setAttribute("src", "/patch.js");

  const lifecycleScript = new FakeElement("script", null);
  lifecycleScript.setAttribute("data-gosx-script", "lifecycle");
  lifecycleScript.setAttribute("src", "/lifecycle.js");

  const managedScript = new FakeElement("script", null);
  managedScript.id = "managed-script";
  managedScript.setAttribute("data-gosx-script", "managed");
  managedScript.setAttribute("src", "/managed.js");
  managedScript.setAttribute("type", "module");
  managedScript.setAttribute("integrity", "sha256-asset");
  managedScript.setAttribute("crossorigin", "use-credentials");
  managedScript.setAttribute("referrerpolicy", "same-origin");

  const nextBody = new FakeElement("main", null);
  nextBody.id = "runtime-page";
  nextBody.textContent = "Runtime page";

  parsedDocs.set("__SCRIPT_DOC__", buildNavigatedDocument({
    title: "Runtime",
    headNodes: [patchScript, lifecycleScript],
    bodyNodes: [nextBody, managedScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs/runtime");
  await flushAsyncWork();

  assert.deepEqual(env.context.__scriptOrder, [
    "dispose",
    "patch",
    "lifecycle",
    "managed",
    "bootstrap",
  ]);
  assert.equal(env.document.getElementById("runtime-page")!.textContent, "Runtime page");
  assert.equal(env.document.getElementById("managed-script"), null);
  const loadedManagedScript = env.document.head.children.find(
    (node) => node.getAttribute("data-gosx-script") === "managed",
  );
  assert.ok(loadedManagedScript);
  assert.equal(loadedManagedScript.getAttribute("type"), "module");
  assert.equal(loadedManagedScript.getAttribute("integrity"), "sha256-asset");
  assert.equal(loadedManagedScript.getAttribute("crossorigin"), "use-credentials");
  assert.equal(loadedManagedScript.getAttribute("referrerpolicy"), "same-origin");
  assert.deepEqual(
    Array.from(env.context.__gosx.document.get().assets.scripts, (entry: { role: string }) => entry.role),
    ["patch", "lifecycle"],
  );
});

test("managed head replacement preserves the active document nonce", async () => {
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      "http://localhost:3000/nonce-swap": {
        text: "__NONCE_SWAP_DOC__",
        url: "http://localhost:3000/nonce-swap",
      },
      "http://localhost:3000/managed.js": {
        text: "window.__managedNonceScriptLoaded = true;",
        url: "http://localhost:3000/managed.js",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  const activeNavigationScript = new FakeElement("script", env.document);
  activeNavigationScript.setAttribute("data-gosx-navigation", "true");
  activeNavigationScript.setAttribute("nonce", "active-document-nonce");
  activeNavigationScript.textContent = "navigation-runtime";
  appendManagedHead(env.document, [activeNavigationScript]);

  const fetchedNavigationScript = new FakeElement("script", null);
  fetchedNavigationScript.setAttribute("data-gosx-navigation", "true");
  fetchedNavigationScript.setAttribute("nonce", "fetched-document-nonce");
  fetchedNavigationScript.textContent = "navigation-runtime";

  const managedScript = new FakeElement("script", null);
  managedScript.setAttribute("data-gosx-script", "managed");
  managedScript.setAttribute("src", "/managed.js");

  parsedDocs.set("__NONCE_SWAP_DOC__", buildNavigatedDocument({
    title: "Nonce swap",
    headNodes: [fetchedNavigationScript, managedScript],
    bodyNodes: [new FakeElement("main", null)],
  }));

  env.context.__gosx_dispose_page = async function() {};
  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/nonce-swap");
  await flushAsyncWork();

  const liveNavigationScripts = env.document.head.children.filter(
    (node) => node.hasAttribute("data-gosx-navigation"),
  );
  assert.equal(liveNavigationScripts.length, 1);
  assert.equal(liveNavigationScripts[0], activeNavigationScript);
  assert.equal(liveNavigationScripts[0].getAttribute("nonce"), "active-document-nonce");

  const loadedManagedScript = env.document.head.children.find(
    (node) => node.getAttribute("data-gosx-script") === "managed"
      && node.getAttribute("data-gosx-script-loaded") === "true",
  );
  assert.ok(loadedManagedScript);
  assert.equal(loadedManagedScript.getAttribute("nonce"), "active-document-nonce");
  assert.equal(env.context.__managedNonceScriptLoaded, true);
});

test("navigation runtime injects the bootstrap script when window.__gosx_bootstrap_page is absent", async () => {
  // compatibility.ts always installs a forwarding shim at
  // gosxHost.lifecycle.bootstrapPage, so `typeof` alone cannot tell whether
  // the real bootstrap bundle already ran. The bootstrap-role guard in
  // loadManagedScript must probe the ambient window.__gosx_bootstrap_page
  // name instead, which stays absent until this fetched script installs it.
  const parsedDocs = new Map();
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/docs/needs-bootstrap");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "Needs bootstrap";

  const env = createContext({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/docs/needs-bootstrap": {
        text: "__BOOTSTRAP_SCRIPT_DOC__",
        url: "http://localhost:3000/docs/needs-bootstrap",
      },
      "http://localhost:3000/bootstrap.js": {
        text: "window.__scriptOrder.push('bootstrap-script');",
        url: "http://localhost:3000/bootstrap.js",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.__scriptOrder = [];
  env.context.__gosx_dispose_page = async function() {};
  // window.__gosx_bootstrap_page is deliberately left unset: no bootstrap
  // bundle has run yet, so only compatibility.ts's forwarding shim exists.

  const bootstrapScript = new FakeElement("script", null);
  bootstrapScript.setAttribute("data-gosx-script", "bootstrap");
  bootstrapScript.setAttribute("src", "/bootstrap.js");

  const nextBody = new FakeElement("main", null);
  nextBody.id = "needs-bootstrap-page";
  nextBody.textContent = "Needs bootstrap page";

  parsedDocs.set("__BOOTSTRAP_SCRIPT_DOC__", buildNavigatedDocument({
    title: "Needs Bootstrap",
    headNodes: [bootstrapScript],
    bodyNodes: [nextBody],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs/needs-bootstrap");
  await flushAsyncWork();

  assert.deepEqual(env.context.__scriptOrder, ["bootstrap-script"]);
  assert.equal(env.document.getElementById("needs-bootstrap-page")!.textContent, "Needs bootstrap page");
});

test("navigation runtime replays only opted-in inline scripts after page bootstrap", async () => {
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      "http://localhost:3000/inline-replay": {
        text: "__INLINE_REPLAY_DOC__",
        url: "http://localhost:3000/inline-replay",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.__scriptOrder = [];
  env.context.__bootstrapDone = false;
  const activeNavigationScript = new FakeElement("script", env.document);
  activeNavigationScript.setAttribute("data-gosx-navigation", "true");
  activeNavigationScript.setAttribute("nonce", "active-document-nonce");
  env.document.head.appendChild(activeNavigationScript);
  env.document.inlineScriptLoader = function(script) {
    runScript(script.textContent || "", env.context, "inline-navigation-replay.js");
  };

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const originalBootstrap = env.context.__gosx_bootstrap_page;
  env.context.__gosx_bootstrap_page = async function(reuseIDs?: Set<string>) {
    env.context.__scriptOrder.push("bootstrap");
    await originalBootstrap(reuseIDs);
    env.context.__bootstrapDone = true;
  };
  env.context.__gosx_dispose_page = async function() {
    env.context.__scriptOrder.push("dispose");
  };

  const page = new FakeElement("main", null);
  page.id = "inline-replay-page";
  page.textContent = "Inline replay";

  const unmarkedScript = new FakeElement("script", null);
  unmarkedScript.textContent = "window.__scriptOrder.push('unmarked');";

  const jsonScript = new FakeElement("script", null);
  jsonScript.setAttribute("type", "application/json");
  jsonScript.setAttribute("data-gosx-navigation-replay", "true");
  jsonScript.textContent = "{\"ignored\":true}";

  const replayScript = new FakeElement("script", null);
  replayScript.id = "replay-script";
  replayScript.setAttribute("data-gosx-navigation-replay", "true");
  replayScript.setAttribute("nonce", "fetched-document-nonce");
  replayScript.textContent = [
    "window.__inlineReplayCount = (window.__inlineReplayCount || 0) + 1;",
    "window.__scriptOrder.push(window.__bootstrapDone ? 'replay-after-bootstrap' : 'replay-before-bootstrap');",
  ].join("\n");

  parsedDocs.set("__INLINE_REPLAY_DOC__", buildNavigatedDocument({
    title: "Inline Replay",
    bodyNodes: [page, unmarkedScript, jsonScript, replayScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/inline-replay");
  await flushAsyncWork();

  assert.deepEqual(env.context.__scriptOrder, ["dispose", "bootstrap", "replay-after-bootstrap"]);
  assert.equal(env.context.__inlineReplayCount, 1);
  assert.equal(env.document.getElementById("inline-replay-page")!.textContent, "Inline replay");
  const replayedScript = env.document.getElementById("replay-script")!;
  assert.equal(replayedScript.getAttribute("data-gosx-navigation-replayed"), "true");
  assert.equal(replayedScript.getAttribute("nonce"), "active-document-nonce");
});

test("navigation runtime replays pre-bootstrap inline scripts before page bootstrap", async () => {
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      "http://localhost:3000/inline-replay-pre": {
        text: "__INLINE_REPLAY_PRE_DOC__",
        url: "http://localhost:3000/inline-replay-pre",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.__scriptOrder = [];
  env.context.__bootstrapDone = false;
  env.document.inlineScriptLoader = function(script) {
    runScript(script.textContent || "", env.context, "inline-navigation-replay.js");
  };

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const originalBootstrap = env.context.__gosx_bootstrap_page;
  env.context.__gosx_bootstrap_page = async function(reuseIDs?: Set<string>) {
    env.context.__scriptOrder.push("bootstrap");
    await originalBootstrap(reuseIDs);
    env.context.__bootstrapDone = true;
  };
  env.context.__gosx_dispose_page = async function() {
    env.context.__scriptOrder.push("dispose");
  };

  const page = new FakeElement("main", null);
  page.id = "inline-replay-pre-page";
  page.textContent = "Inline replay pre";

  const preScript = new FakeElement("script", null);
  preScript.id = "replay-pre-script";
  preScript.setAttribute("data-gosx-navigation-replay", "pre-bootstrap");
  preScript.textContent =
    "window.__scriptOrder.push(window.__bootstrapDone ? 'pre-after-bootstrap' : 'pre-before-bootstrap');";

  const postScript = new FakeElement("script", null);
  postScript.id = "replay-post-script";
  postScript.setAttribute("data-gosx-navigation-replay", "true");
  postScript.textContent =
    "window.__scriptOrder.push(window.__bootstrapDone ? 'post-after-bootstrap' : 'post-before-bootstrap');";

  parsedDocs.set("__INLINE_REPLAY_PRE_DOC__", buildNavigatedDocument({
    title: "Inline Replay Pre",
    bodyNodes: [page, preScript, postScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/inline-replay-pre");
  await flushAsyncWork();

  assert.deepEqual(env.context.__scriptOrder, [
    "dispose",
    "pre-before-bootstrap",
    "bootstrap",
    "post-after-bootstrap",
  ]);
  assert.equal(env.document.getElementById("replay-pre-script")!.getAttribute("data-gosx-navigation-replayed"), "true");
  assert.equal(env.document.getElementById("replay-post-script")!.getAttribute("data-gosx-navigation-replayed"), "true");
});

test("navigation runtime caches lifecycle scripts across page transitions", async () => {
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      "http://localhost:3000/docs/a": {
        text: "__DOC_A__",
        url: "http://localhost:3000/docs/a",
      },
      "http://localhost:3000/docs/b": {
        text: "__DOC_B__",
        url: "http://localhost:3000/docs/b",
      },
      "http://localhost:3000/shared-lifecycle.js": {
        text: "window.__sharedLifecycleLoads = (window.__sharedLifecycleLoads || 0) + 1;",
        url: "http://localhost:3000/shared-lifecycle.js",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  let bootstrapCount = 0;
  const originalBootstrap = env.context.__gosx_bootstrap_page;
  env.context.__gosx_bootstrap_page = async function() {
    bootstrapCount += 1;
    return originalBootstrap();
  };
  env.context.__gosx_dispose_page = async function() {};

  function lifecycleDoc(title: string, id: string) {
    const script = new FakeElement("script", null);
    script.setAttribute("data-gosx-script", "lifecycle");
    script.setAttribute("src", "/shared-lifecycle.js");

    const page = new FakeElement("main", null);
    page.id = id;
    page.textContent = title;

    return buildNavigatedDocument({
      title,
      headNodes: [script],
      bodyNodes: [page],
    });
  }

  parsedDocs.set("__DOC_A__", lifecycleDoc("Page A", "page-a"));
  parsedDocs.set("__DOC_B__", lifecycleDoc("Page B", "page-b"));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs/a");
  await flushAsyncWork();
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs/b");
  await flushAsyncWork();

  assert.equal(env.context.__sharedLifecycleLoads, 1);
  assert.equal(
    env.fetchCalls.filter((call) => call.url === "http://localhost:3000/shared-lifecycle.js").length,
    1,
  );
  assert.equal(bootstrapCount, 2);
  assert.equal(env.document.getElementById("page-b")!.textContent, "Page B");
});

// --- Persistent scene engines across soft navigations (v0.34.0) ---
//
// window.__gosx_reusable_engines (client/js/bootstrap-src/30-tail.js) +
// navigation_runtime.js's replaceBody/adoptOrClone let a soft navigation
// carry an unchanged engine (same component, mountId, and byte-identical
// scene props) across the swap instead of disposing and remounting it —
// the live mount element (and the canvas Scene3D creates inside it) moves
// into the new document unchanged, so its WebGL/WebGPU context survives.

test("navigation runtime reuses an engine with an identical scene: same canvas element survives, no dispose", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "bg-scene";

  const sceneProps = {
    width: 320,
    height: 180,
    autoRotate: false,
    scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
  };
  const manifestA = {
    engines: [
      {
        id: "bg-scene",
        mountId: "bg-scene",
        component: "GoSXScene3D",
        kind: "surface",
        jsExport: "GoSXScene3D",
        props: sceneProps,
        capabilities: ["canvas", "webgl", "animation"],
      },
    ],
  };

  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: manifestA,
    fetchRoutes: {
      "http://localhost:3000/next": { text: "__REUSE_NEXT__", url: "http://localhost:3000/next" },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const recordBefore = env.context.__gosx.engines.get("bg-scene");
  assert.ok(recordBefore, "expected the Scene3D engine to mount initially");
  const canvasBefore = mount.children[0];
  assert.ok(canvasBefore, "expected Scene3D to create a canvas inside the mount");

  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };

  const nextMountPlaceholder = new FakeElement("div", null);
  nextMountPlaceholder.id = "bg-scene";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(manifestA);

  parsedDocs.set("__REUSE_NEXT__", buildNavigatedDocument({
    title: "Next",
    bodyNodes: [nextMountPlaceholder, manifestScript],
  }));

  const events: EmittedEvent[] = [];
  env.context.__gosx_emit = function(level: string, cat: string, msg: string, fields?: Record<string, unknown>) {
    events.push({ level, cat, msg, fields: fields || {} });
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/next");
  await flushAsyncWork();

  assert.equal(disposed, false, "identical-scene navigation must not dispose the engine");
  const liveMount = env.document.getElementById("bg-scene")!;
  assert.strictEqual(liveMount, mount, "the mount element itself must be the SAME live element, not a clone");
  assert.strictEqual(liveMount.children[0], canvasBefore, "the SAME canvas element must survive the navigation");
  assert.equal(mount.getAttribute("data-gosx-engine-reused"), "true");
  assert.equal(
    events.some((e) => e.msg === "engine-reused-across-navigation" && e.fields.engineID === "bg-scene"),
    true,
  );
  assert.strictEqual(env.context.__gosx.engines.get("bg-scene"), recordBefore, "the SAME engine record must persist");
});

test("stripe bridge never replaces the framework page lifecycle hooks", async () => {
  const env = createContext({});

  const bootstrapCalls: Set<string>[] = [];
  const disposeCalls: Set<string>[] = [];
  env.context.__gosx_bootstrap_page = async function(reuseEngineIDs: Set<string>) {
    bootstrapCalls.push(reuseEngineIDs);
  };
  env.context.__gosx_dispose_page = async function(reuseEngineIDs: Set<string>) {
    disposeCalls.push(reuseEngineIDs);
  };

  runScript(stripeBridgeSource, env.context, "stripe-bridge.js");
  await flushAsyncWork();

  const reuseSet = new env.context.Set(["bg-scene"]);
  await env.context.__gosx_bootstrap_page(reuseSet);
  await env.context.__gosx_dispose_page(reuseSet);

  assert.equal(bootstrapCalls.length, 1);
  assert.strictEqual(bootstrapCalls[0], reuseSet, "the Stripe sidecar must leave bootstrap ownership untouched");
  assert.equal(disposeCalls.length, 1);
  assert.strictEqual(disposeCalls[0], reuseSet, "the Stripe sidecar must leave disposal ownership untouched");
});

test("navigation runtime reuses an engine across a soft navigation after Stripe surfaces register", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "bg-scene-stripe";

  const sceneProps = {
    width: 320,
    height: 180,
    autoRotate: false,
    scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
  };
  const manifestA = {
    engines: [
      {
        id: "bg-scene-stripe",
        mountId: "bg-scene-stripe",
        component: "GoSXScene3D",
        kind: "surface",
        jsExport: "GoSXScene3D",
        props: sceneProps,
        capabilities: ["canvas", "webgl", "animation"],
      },
    ],
  };

  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: manifestA,
    fetchRoutes: {
      "http://localhost:3000/next": { text: "__STRIPE_REUSE_NEXT__", url: "http://localhost:3000/next" },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  // The Stripe bridge loads after bootstrap.js and registers managed runtime
  // surfaces without wrapping the page bootstrap/disposal authorities.
  runScript(stripeBridgeSource, env.context, "stripe-bridge.js");
  await flushAsyncWork();

  const recordBefore = env.context.__gosx.engines.get("bg-scene-stripe");
  assert.ok(recordBefore, "expected the Scene3D engine to mount initially");
  const canvasBefore = mount.children[0];
  assert.ok(canvasBefore, "expected Scene3D to create a canvas inside the mount");

  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };

  const nextMountPlaceholder = new FakeElement("div", null);
  nextMountPlaceholder.id = "bg-scene-stripe";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(manifestA);

  parsedDocs.set("__STRIPE_REUSE_NEXT__", buildNavigatedDocument({
    title: "Next",
    bodyNodes: [nextMountPlaceholder, manifestScript],
  }));

  const events: EmittedEvent[] = [];
  env.context.__gosx_emit = function(level: string, cat: string, msg: string, fields?: Record<string, unknown>) {
    events.push({ level, cat, msg, fields: fields || {} });
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/next");
  await flushAsyncWork();

  assert.equal(disposed, false, "identical-scene navigation must not dispose the engine after Stripe surface registration");
  const liveMount = env.document.getElementById("bg-scene-stripe")!;
  assert.strictEqual(liveMount, mount, "the mount element itself must be the SAME live element, not a clone");
  assert.strictEqual(liveMount.children[0], canvasBefore, "the SAME canvas element must survive the navigation");
  assert.equal(
    events.some((e) => e.msg === "engine-reused-across-navigation" && e.fields.engineID === "bg-scene-stripe"),
    true,
    "reuse telemetry must fire when the reuse Set reaches mountAllEngines through the stripe-bridge wrapper",
  );
  assert.equal(
    events.some((e) => e.msg === "engine-remounted" && e.fields.engineID === "bg-scene-stripe"),
    false,
    "an engine carried across the navigation must not also be reported as remounted",
  );
  assert.strictEqual(env.context.__gosx.engines.get("bg-scene-stripe"), recordBefore, "the SAME engine record must persist");
});

test("navigation runtime reuses an engine when incoming scene still carries shaderLib postEffect refs", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "bg-scene-postfx";
  const libID = "sl:postfx001122334455";
  const shader = "@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }\n@fragment fn fragmentMain() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }";

  function makeManifest() {
    return {
      engines: [
        {
          id: "bg-scene-postfx",
          mountId: "bg-scene-postfx",
          component: "GoSXScene3D",
          kind: "surface",
          jsExport: "GoSXScene3D",
          props: {
            width: 320,
            height: 180,
            autoRotate: false,
            scene: {
              objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }],
              postEffects: [{ kind: "customPost", name: "flare-shield", fragmentWGSLRef: libID, vertexWGSLRef: libID }],
              shaderLib: { [libID]: shader },
            },
          },
          capabilities: ["canvas", "webgl", "animation"],
        },
      ],
    };
  }

  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: makeManifest(),
    fetchRoutes: {
      "http://localhost:3000/next-postfx": { text: "__REUSE_POSTFX_NEXT__", url: "http://localhost:3000/next-postfx" },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const recordBefore = env.context.__gosx.engines.get("bg-scene-postfx");
  assert.ok(recordBefore, "expected the Scene3D engine to mount initially");
  const canvasBefore = mount.children[0];
  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };

  const nextMountPlaceholder = new FakeElement("div", null);
  nextMountPlaceholder.id = "bg-scene-postfx";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(makeManifest());
  parsedDocs.set("__REUSE_POSTFX_NEXT__", buildNavigatedDocument({
    title: "Next",
    bodyNodes: [nextMountPlaceholder, manifestScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/next-postfx");
  await flushAsyncWork();

  assert.equal(disposed, false, "raw shaderLib refs must compare equal after incoming manifest inflation");
  const liveMount = env.document.getElementById("bg-scene-postfx")!;
  assert.strictEqual(liveMount, mount, "the live mount must be carried over");
  assert.strictEqual(liveMount.children[0], canvasBefore, "the existing canvas must survive");
  assert.equal(manifestScript.textContent.includes("fragmentWGSLRef"), true, "incoming DOM manifest text must not be mutated");
});

test("split runtime command-diffs a Scene3D material edit and keeps the same canvas", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "bg-scene-split";

  const sceneProps = {
    width: 320,
    height: 180,
    autoRotate: false,
    scene: { objects: [{ id: "split-box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
  };
  const manifest = {
    engines: [
      {
        id: "bg-scene-split",
        mountId: "bg-scene-split",
        component: "GoSXScene3D",
        kind: "surface",
        jsExport: "GoSXScene3D",
        props: sceneProps,
        capabilities: ["canvas", "webgl", "animation"],
      },
    ],
  };

  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest,
    fetchRoutes: scene3DCommandFetchRoutes({
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      "http://localhost:3000/split-next": { text: "__SPLIT_REUSE_NEXT__", url: "http://localhost:3000/split-next" },
    }),
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();

  const recordBefore = env.context.__gosx.engines.get("bg-scene-split");
  assert.ok(recordBefore, "expected split runtime to mount the Scene3D engine");
  assert.equal(typeof env.context.__gosx.scene3d.dispatchCommands, "function");
  assert.equal(typeof env.context.__gosx.scene3d.preloadModel, "function");
  assert.equal(typeof env.context.__gosx.scene3d.setPerformanceTelemetry, "function");
  const canvasBefore = mount.children[0];
  assert.ok(canvasBefore, "expected split Scene3D to create a canvas");

  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };
  const appliedCommands: AppliedCommand[] = [];
  const originalApplyCommands = recordBefore.handle.applyCommands.bind(recordBefore.handle);
  recordBefore.handle.applyCommands = function(commands: AppliedCommand[]) {
    appliedCommands.push(...commands);
    return originalApplyCommands(commands);
  };

  const nextMountPlaceholder = new FakeElement("div", null);
  nextMountPlaceholder.id = "bg-scene-split";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  const nextManifest = JSON.parse(JSON.stringify(manifest));
  nextManifest.engines[0].props.scene.objects[0].color = "#ff8d8d";
  manifestScript.textContent = JSON.stringify(nextManifest);

  parsedDocs.set("__SPLIT_REUSE_NEXT__", buildNavigatedDocument({
    title: "Split Next",
    bodyNodes: [nextMountPlaceholder, manifestScript],
  }));

  const events: EmittedEvent[] = [];
  env.context.__gosx_emit = function(level: string, cat: string, msg: string, fields?: Record<string, unknown>) {
    events.push({ level, cat, msg, fields: fields || {} });
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/split-next");
  await flushAsyncWork();

  assert.equal(disposed, false, "split runtime must reuse a command-diffable Scene3D engine");
  const liveMount = env.document.getElementById("bg-scene-split")!;
  assert.strictEqual(liveMount, mount, "split runtime must move the same mount element");
  assert.strictEqual(liveMount.children[0], canvasBefore, "split runtime must keep the same canvas element");
  assert.equal(liveMount.getAttribute("data-gosx-engine-reused"), "true");
  assert.strictEqual(env.context.__gosx.engines.get("bg-scene-split"), recordBefore, "the same engine record must persist");
  assert.deepEqual(appliedCommands.map((command) => command.kind), [1, 0]);
  assert.equal(appliedCommands[1].data!.props.color, "#ff8d8d");
  assert.equal(
    events.some((e) => e.msg === "engine-reused-across-navigation" && e.fields.engineID === "bg-scene-split"),
    true,
  );
});

test("Scene3D public command API queues before ready, applies with ack, and rejects absent targets", async () => {
  const env = createContext({ fetchRoutes: scene3DCommandFetchRoutes() });
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");

  assert.equal(typeof env.context.__gosx.scene3d.dispatchCommands, "function");
  const commands = [{ kind: 14, data: { effects: [{ name: "lens", uniforms: { amount: 0.5 } }] } }];
  const pending = env.context.__gosx.scene3d.dispatchCommands("queued-scene", commands, { timeoutMS: 500 });
  let settled = false;
  pending.then(() => { settled = true; });
  await flushAsyncWork();
  assert.equal(settled, false, "pre-ready command Promise must wait for actual command readiness");

  const mount = new FakeElement("div", env.document);
  mount.id = "queued-scene";
  env.document.body.appendChild(mount);
  const applied: SceneCommand[][] = [];
  const handle = {
    __gosxScene3DCommandReady: true,
    applyCommands(received: SceneCommand[]) {
      applied.push(received);
      return Promise.resolve({ ok: true });
    },
  };

  mount.__gosxScene3DHandle = handle;
  const ack = await pending;

  assert.deepEqual(applied, [commands], "queued commands must apply after readiness");
  assert.equal(ack.applied, true);
  assert.equal(ack.revision, 1);
  assert.equal(mount.getAttribute("data-gosx-scene3d-command-revision"), "1");
  assert.equal(mount.getAttribute("data-gosx-scene3d-command-applied-revision"), "1");

  await assert.rejects(
    env.context.__gosx.scene3d.dispatchCommands("missing-scene", commands, { timeoutMS: 1 }),
    /did not become ready: missing-scene/,
  );
});

test("Scene3D public command API flushes queues for distinct engine and mount ids", async () => {
  const env = createContext({ fetchRoutes: scene3DCommandFetchRoutes() });
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");

  const commands = [{ kind: 14, data: { effects: [{ name: "lens", uniforms: { amount: 0.5 } }] } }];
  const byMount = env.context.__gosx.scene3d.dispatchCommands("scene-mount-id", commands, { timeoutMS: 500 });
  const byEngine = env.context.__gosx.scene3d.dispatchCommands("scene-engine-id", commands, { timeoutMS: 500 });
  const mount = new FakeElement("div", env.document);
  mount.id = "scene-mount-id";
  env.document.body.appendChild(mount);
  let applied = 0;
  const handle = {
    __gosxScene3DCommandReady: true,
    applyCommands() {
      applied += 1;
      return Promise.resolve({ ok: true });
    },
  };

  mount.__gosxScene3DHandle = handle;
  env.context.__gosx.engines.set("scene-engine-id", { component: "GoSXScene3D", handle, mount });
  const ackMount = await byMount;
  const ackEngine = await byEngine;

  assert.equal(applied, 2, "ready marker must flush queues under mount id and engine id");
  assert.equal(ackMount.applied, true);
  assert.equal(ackEngine.applied, true);
  assert.equal(ackMount.revision, 1);
  assert.equal(ackEngine.revision, 2);
});

test("Scene3D public command revisions stay monotonic across navigation reuse", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "revision-scene";
  const manifest = {
    engines: [
      {
        id: "revision-scene",
        mountId: "revision-scene",
        component: "GoSXScene3D",
        kind: "surface",
        jsExport: "GoSXScene3D",
        props: {
          width: 320,
          height: 180,
          autoRotate: false,
          scene: {
            postEffects: [{ kind: "customPost", name: "lens", uniforms: { amount: 0.1 } }],
          },
        },
        capabilities: ["canvas", "webgl", "animation"],
      },
    ],
  };
  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: manifest,
    fetchRoutes: scene3DCommandFetchRoutes({
      "http://localhost:3000/revision-next": { text: "__REVISION_NEXT__", url: "http://localhost:3000/revision-next" },
    }),
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const first = await env.context.__gosx.scene3d.dispatchCommands("revision-scene", [
    { kind: 14, data: { effects: [{ name: "lens", uniforms: { amount: 0.2 } }] } },
  ]);
  assert.equal(first.revision, 1);

  const nextMountPlaceholder = new FakeElement("div", null);
  nextMountPlaceholder.id = "revision-scene";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(manifest);
  parsedDocs.set("__REVISION_NEXT__", buildNavigatedDocument({
    title: "Revision Next",
    bodyNodes: [nextMountPlaceholder, manifestScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/revision-next");
  await flushAsyncWork();

  const liveMount = env.document.getElementById("revision-scene")!;
  assert.strictEqual(liveMount, mount, "engine mount must be reused");
  const second = await env.context.__gosx.scene3d.dispatchCommands("revision-scene", [
    { kind: 14, data: { effects: [{ name: "lens", uniforms: { amount: 0.3 } }] } },
  ]);
  assert.equal(second.revision, 2);
  assert.equal(liveMount.getAttribute("data-gosx-scene3d-command-applied-revision"), "2");
});

test("Scene3D public command API loads through the authored compat URL and rejects failed chunk loads", async () => {
  const commands = [{ kind: 14, data: { effects: [{ name: "lens", uniforms: { amount: 0.5 } }] } }];
  const env = createContext({
    fetchRoutes: {
      "/gosx/assets/runtime/bootstrap-feature-scene3d-command.hash.js?v=hash": { text: bootstrapFeatureScene3DCommandSource },
    },
  });
  const featureTag = env.document.createElement("script");
  featureTag.setAttribute("data-gosx-script", "feature-scene3d");
  featureTag.setAttribute("data-gosx-scene3d-command-url", "/gosx/assets/runtime/bootstrap-feature-scene3d-command.hash.js?v=hash");
  env.document.head.appendChild(featureTag);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");

  const applied: SceneCommand[][] = [];
  const ack = await env.context.__gosx.scene3d.dispatchCommands({ id: "ready-scene", __gosxScene3DCommandReady: true, applyCommands: (received: SceneCommand[]) => {
    applied.push(received);
    return Promise.resolve();
  } }, commands);
  assert.equal(ack.applied, true);
  assert.deepEqual(applied, [commands]);
  assert.equal(
    env.fetchCalls.some((call) => call.url === "/gosx/assets/runtime/bootstrap-feature-scene3d-command.hash.js?v=hash"),
    true,
    "dispatch must lazy-load the renderer-authored compat URL",
  );

  const missing = createContext({});
  runScript(bootstrapRuntimeSource, missing.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, missing.context, "bootstrap-feature-scene3d.js");
  await assert.rejects(
    missing.context.__gosx.scene3d.dispatchCommands({ id: "ready-scene", __gosxScene3DCommandReady: true, applyCommands() {} }, commands),
    /script not found: \/gosx\/bootstrap-feature-scene3d-command\.js/,
  );
});

test("Scene3D public command API retries lazy command chunk load after failure", async () => {
  const env = createContext({});
  const commands = [{ kind: 14, data: { effects: [{ name: "retry", uniforms: { amount: 1 } }] } }];
  const applied: SceneCommand[][] = [];
  let attempts = 0;
  // Count and fail only the command chunk. The base scene3d chunk also warm
  // starts the WebGL chunk on a browser with no navigator.gpu, so a global
  // counter would spend the injected failure on the wrong script.
  env.document.scriptLoader = function(src, scriptElement) {
    env.fetchCalls.push({ url: src, init: {} });
    const isCommandChunk = String(src).indexOf("bootstrap-feature-scene3d-command.js") >= 0;
    if (!isCommandChunk) {
      setTimeout(() => { scriptElement.onload!({}); }, 0);
      return;
    }
    attempts += 1;
    setTimeout(() => {
      if (attempts === 1) {
        scriptElement.onerror!(new Error("script not found: " + src));
        return;
      }
      runScript(bootstrapFeatureScene3DCommandSource, env.context, src);
      scriptElement.onload!({});
    }, 0);
  };
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");

  const target = {
    id: "retry-scene",
    __gosxScene3DCommandReady: true,
    applyCommands(received: SceneCommand[]) {
      applied.push(received);
      return Promise.resolve();
    },
  };
  await assert.rejects(
    env.context.__gosx.scene3d.dispatchCommands(target, commands),
    /script not found: \/gosx\/bootstrap-feature-scene3d-command\.js/,
  );
  const ack = await env.context.__gosx.scene3d.dispatchCommands(target, commands);

  assert.equal(attempts, 2, "failed lazy-load promise must be cleared so dispatch can retry");
  assert.equal(ack.applied, true);
  assert.deepEqual(applied, [commands]);
});

test("Scene3D WebGL recovery API owns one-shot session persistence and reload", () => {
  function makeSessionStorage(initial: Record<string, string>) {
    const values = new Map(Object.entries(initial || {}));
    return {
      getItem(key: string) {
        return values.has(key) ? values.get(key) : null;
      },
      setItem(key: string, value: string) {
        values.set(key, String(value));
      },
      removeItem(key: string) {
        values.delete(key);
      },
    };
  }

  const env = createContext({});
  env.context.sessionStorage = makeSessionStorage({});
  let reloads = 0;
  env.context.location.reload = function() { reloads += 1; };
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");

  assert.equal(typeof env.context.__gosx.scene3d.requestWebGLRecovery, "function");
  assert.equal(typeof env.context.__gosx_scene3d_request_webgl_recovery, "function");
  assert.equal(typeof env.context.__gosx_scene3d_clear_webgl_recovery, "function");
  assert.equal(typeof env.context.__gosx_scene3d_force_webgl_requested, "function");
  assert.equal(typeof env.context.__gosx_scene3d_is_webgl_recovery_active, "function");
  assert.equal(typeof env.context.__gosx_scene3d.requestWebGLRecovery, "function");
  assert.equal(typeof env.context.__gosx_scene3d.clearWebGLRecovery, "function");
  assert.equal(typeof env.context.__gosx_scene3d.forceWebGLRequested, "function");
  assert.equal(typeof env.context.__gosx_scene3d.isWebGLRecoveryActive, "function");
  assert.equal(typeof env.context.__gosx_scene3d.dispatchCommands, "function");
  assert.equal(env.context.__gosx.scene3d.isWebGLRecoveryActive(), false);
  assert.equal(env.context.__gosx_scene3d_is_webgl_recovery_active(), false);
  const result = env.context.__gosx_scene3d_request_webgl_recovery({ reload: true });
  assert.equal(result.forceWebGL, true);
  assert.equal(result.reload, true);
  assert.equal(reloads, 1, "reload:true must request a reload");
  assert.equal(env.context.__gosx_scene3d_force_webgl, true, "compatibility global remains internally set");
  assert.equal(env.context.__gosx.scene3d.forceWebGLRequested(), true);
  assert.equal(env.context.__gosx_scene3d.forceWebGLRequested(), true);
  assert.equal(env.context.__gosx.scene3d.isWebGLRecoveryActive(), true);
  assert.equal(env.context.__gosx_scene3d_is_webgl_recovery_active(), true);
  assert.equal(env.context.sessionStorage.getItem("gosx:scene3d:force-webgl-next"), "1");

  env.context.__gosx_scene3d.clearWebGLRecovery();
  assert.equal(env.context.__gosx.scene3d.isWebGLRecoveryActive(), false);
  assert.equal(env.context.sessionStorage.getItem("gosx:scene3d:force-webgl-next"), null);

  const envReload = createContext({});
  envReload.context.sessionStorage = makeSessionStorage({ "gosx:scene3d:force-webgl-next": "1" });
  runScript(bootstrapRuntimeSource, envReload.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, envReload.context, "bootstrap-feature-scene3d.js");
  assert.equal(envReload.context.sessionStorage.getItem("gosx:scene3d:force-webgl-next"), null, "stored recovery marker must be one-shot");
  assert.equal(envReload.context.__gosx.scene3d.isWebGLRecoveryActive(), true, "one-shot marker activates current page recovery state");
  assert.equal(envReload.context.__gosx.scene3d.forceWebGLRequested(), true);

  assert.match(
    bootstrapScene3DMountSourceFile,
    /__gosx_scene3d_force_webgl_requested/,
    "Scene3D backend selection must consume the framework recovery API",
  );
});

test("Scene3D canonical preloadModel wraps legacy model preload hook", async () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");

  assert.equal(typeof env.context.__gosx.scene3d.preloadModel, "function");
  assert.equal(typeof env.context.__gosx_scene3d_preload_model, "function");
  const original = env.context.__gosx_scene3d_preload_model;
  const calls: string[] = [];
  env.context.__gosx_scene3d_preload_model = function(src: string) {
    calls.push(src);
    return Promise.resolve({ src: src, objects: [] });
  };

  const result = await env.context.__gosx.scene3d.preloadModel(" /models/full.glb ");
  assert.equal(calls.length, 1);
  assert.equal(calls[0], " /models/full.glb ");
  assert.equal(result.src, " /models/full.glb ");

  env.context.__gosx_scene3d_preload_model = original;
});

test("Scene3D canonical performance telemetry API owns legacy perf flag", async () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");

  assert.equal(typeof env.context.__gosx.scene3d.setPerformanceTelemetry, "function");
  assert.equal(typeof env.context.__gosx.scene3d.isPerformanceTelemetryEnabled, "function");
  assert.equal(env.context.__gosx.scene3d.isPerformanceTelemetryEnabled(), false);
  assert.equal(env.context.__gosx.scene3d.setPerformanceTelemetry(true), true);
  assert.equal(env.context.__gosx_scene3d_perf, true);
  assert.equal(env.context.__gosx.scene3d.isPerformanceTelemetryEnabled(), true);
  assert.equal(env.context.__gosx.scene3d.setPerformanceTelemetry(false), false);
  assert.equal(env.context.__gosx_scene3d_perf, false);
  assert.equal(env.context.__gosx.scene3d.isPerformanceTelemetryEnabled(), false);
});

test("navigation runtime command-diffs a Scene3D material edit and preserves the same canvas", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "bg-scene-2";

  const sceneA = {
    width: 320,
    height: 180,
    autoRotate: false,
    scene: { objects: [{ id: "demo-box", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
  };
  const manifestA = {
    engines: [
      {
        id: "bg-scene-2",
        mountId: "bg-scene-2",
        component: "GoSXScene3D",
        kind: "surface",
        jsExport: "GoSXScene3D",
        props: sceneA,
        capabilities: ["canvas", "webgl", "animation"],
      },
    ],
  };

  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: manifestA,
    fetchRoutes: {
      "http://localhost:3000/changed": { text: "__CHANGED_NEXT__", url: "http://localhost:3000/changed" },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const recordBefore = env.context.__gosx.engines.get("bg-scene-2");
  assert.ok(recordBefore, "expected the Scene3D engine to mount initially");
  const canvasBefore = mount.children[0];
  assert.ok(canvasBefore, "expected Scene3D to create a canvas inside the mount");

  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };
  const appliedCommands: AppliedCommand[] = [];
  const originalApplyCommands = recordBefore.handle.applyCommands.bind(recordBefore.handle);
  recordBefore.handle.applyCommands = function(commands: AppliedCommand[]) {
    appliedCommands.push(...commands);
    return originalApplyCommands(commands);
  };

  // Same id/mountId/component, with a material field changed. DiffScene's
  // compatibility policy represents this as remove+create so zero/omitted
  // material fields reset without remounting the renderer.
  const sceneB = {
    width: 320,
    height: 180,
    autoRotate: false,
    scene: { objects: [{ id: "demo-box", kind: "box", width: 1, height: 1, depth: 1, color: "#ff8d8d" }] },
  };
  const manifestB = {
    engines: [
      {
        id: "bg-scene-2",
        mountId: "bg-scene-2",
        component: "GoSXScene3D",
        kind: "surface",
        jsExport: "GoSXScene3D",
        props: sceneB,
        capabilities: ["canvas", "webgl", "animation"],
      },
    ],
  };

  const nextMountPlaceholder = new FakeElement("div", null);
  nextMountPlaceholder.id = "bg-scene-2";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(manifestB);

  parsedDocs.set("__CHANGED_NEXT__", buildNavigatedDocument({
    title: "Next",
    bodyNodes: [nextMountPlaceholder, manifestScript],
  }));

  const events: EmittedEvent[] = [];
  env.context.__gosx_emit = function(level: string, cat: string, msg: string, fields?: Record<string, unknown>) {
    events.push({ level, cat, msg, fields: fields || {} });
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/changed");
  await flushAsyncWork();

  assert.equal(disposed, false, "a command-diffable material edit must not dispose the engine");
  const liveMount = env.document.getElementById("bg-scene-2")!;
  assert.strictEqual(liveMount, mount, "the live Scene3D mount must be adopted into the incoming page");
  assert.strictEqual(liveMount.children[0], canvasBefore, "the same renderer canvas must survive the edit");
  assert.strictEqual(env.context.__gosx.engines.get("bg-scene-2"), recordBefore);
  assert.deepEqual(appliedCommands.map((command) => command.kind), [1, 0]);
  assert.equal(appliedCommands[0].objectId, "demo-box");
  assert.equal(appliedCommands[1].objectId, "demo-box");
  assert.equal(appliedCommands[1].data!.props.color, "#ff8d8d");
  assert.equal(
    events.some((e) => e.msg === "engine-reused-across-navigation" && e.fields.engineID === "bg-scene-2"),
    true,
  );
  assert.equal(events.some((e) => e.msg === "engine-remounted"), false);
});

test("navigation runtime remounts Scene3D when a mount-only quality field changes", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "quality-scene";
  const baseProps = {
    width: 320,
    height: 180,
    scene: {
      objects: [{ id: "quality-box", kind: "box", color: "#8de1ff" }],
      qualityLadder: [{ name: "balanced", computeBudgetScale: 1, pointBudgetScale: 1, expensivePassCadence: 1 }],
    },
  };
  const manifestA = {
    engines: [{
      id: "quality-scene",
      mountId: "quality-scene",
      component: "GoSXScene3D",
      kind: "surface",
      jsExport: "GoSXScene3D",
      props: baseProps,
      capabilities: ["canvas", "webgl", "animation"],
    }],
  };
  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: manifestA,
    fetchRoutes: {
      "http://localhost:3000/quality": { text: "__QUALITY_NEXT__", url: "http://localhost:3000/quality" },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const recordBefore = env.context.__gosx.engines.get("quality-scene");
  const canvasBefore = mount.children[0];
  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };
  const nextProps = JSON.parse(JSON.stringify(baseProps));
  nextProps.scene.qualityLadder[0].computeBudgetScale = 0.65;
  const manifestB = JSON.parse(JSON.stringify(manifestA));
  manifestB.engines[0].props = nextProps;
  const nextMount = new FakeElement("div", null);
  nextMount.id = "quality-scene";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(manifestB);
  parsedDocs.set("__QUALITY_NEXT__", buildNavigatedDocument({
    title: "Quality",
    bodyNodes: [nextMount, manifestScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/quality");
  await flushAsyncWork();

  assert.equal(disposed, true, "qualityLadder is read at mount and must force a remount");
  assert.notStrictEqual(mount.children[0], canvasBefore, "remounting must create a fresh renderer canvas");
  assert.notStrictEqual(env.context.__gosx.engines.get("quality-scene"), recordBefore);
});

test("navigation runtime remounts Scene3D when a command-diff application fails", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "failed-diff-scene";
  const manifestA = {
    engines: [{
      id: "failed-diff-scene",
      mountId: "failed-diff-scene",
      component: "GoSXScene3D",
      kind: "surface",
      jsExport: "GoSXScene3D",
      props: { scene: { objects: [{ id: "failed-box", kind: "box", color: "#8de1ff" }] } },
      capabilities: ["canvas", "webgl", "animation"],
    }],
  };
  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    manifest: manifestA,
    fetchRoutes: {
      "http://localhost:3000/failed-diff": { text: "__FAILED_DIFF_NEXT__", url: "http://localhost:3000/failed-diff" },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const recordBefore = env.context.__gosx.engines.get("failed-diff-scene");
  const canvasBefore = mount.children[0];
  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };
  recordBefore.handle.applyCommands = function() {
    return Promise.reject(new Error("synthetic command failure"));
  };
  const manifestB = JSON.parse(JSON.stringify(manifestA));
  manifestB.engines[0].props.scene.objects[0].color = "#ff8d8d";
  const nextMount = new FakeElement("div", null);
  nextMount.id = "failed-diff-scene";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(manifestB);
  parsedDocs.set("__FAILED_DIFF_NEXT__", buildNavigatedDocument({
    title: "Failed diff",
    bodyNodes: [nextMount, manifestScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/failed-diff");
  await flushAsyncWork();

  assert.equal(disposed, true, "a rejected command batch must use the established remount fallback");
  assert.notStrictEqual(mount.children[0], canvasBefore, "fallback remount must create a fresh renderer canvas");
  assert.notStrictEqual(env.context.__gosx.engines.get("failed-diff-scene"), recordBefore);
});

test("navigation runtime reuses an engine and its hub connection", async () => {
  function makeSocket(url: string) {
    return {
      url,
      closeCalled: false,
      onmessage: null,
      onclose: null,
      onerror: null,
      close() {
        this.closeCalled = true;
      },
    };
  }

  const mount = new FakeElement("div", null);
  mount.id = "bg-scene-3";

  const sceneProps = {
    width: 320,
    height: 180,
    autoRotate: false,
    scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
  };
  const manifestA = {
    runtime: { path: "/runtime.wasm" },
    engines: [
      {
        id: "bg-scene-3",
        mountId: "bg-scene-3",
        component: "GoSXScene3D",
        kind: "surface",
        jsExport: "GoSXScene3D",
        props: sceneProps,
        capabilities: ["canvas", "webgl", "animation"],
      },
    ],
    hubs: [
      {
        id: "gosx-hub-nav",
        name: "presence",
        path: "/gosx/hub/presence",
        bindings: [{ event: "snapshot", signal: "$presence" }],
      },
    ],
  };

  const parsedDocs = new Map();
  const env = createContext({
    elements: [mount],
    enableWebGL: true,
    createWebSocket: makeSocket,
    manifest: manifestA,
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "http://localhost:3000/hub-next": { text: "__HUB_NEXT__", url: "http://localhost:3000/hub-next" },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(env.context.__gosx.hubs.size, 1, "expected the hub to connect on the initial page");
  const recordBefore = env.context.__gosx.engines.get("bg-scene-3");
  assert.ok(recordBefore, "expected the Scene3D engine to mount initially");
  const canvasBefore = mount.children[0];
  const socketBefore = env.sockets[0];
  assert.ok(socketBefore, "expected the hub to open a socket on the initial page");

  let disposed = false;
  const originalDispose = recordBefore.handle.dispose.bind(recordBefore.handle);
  recordBefore.handle.dispose = function() {
    disposed = true;
    return originalDispose();
  };

  const nextMountPlaceholder = new FakeElement("div", null);
  nextMountPlaceholder.id = "bg-scene-3";
  const manifestScript = new FakeElement("script", null);
  manifestScript.id = "gosx-manifest";
  manifestScript.textContent = JSON.stringify(manifestA);

  parsedDocs.set("__HUB_NEXT__", buildNavigatedDocument({
    title: "Next",
    bodyNodes: [nextMountPlaceholder, manifestScript],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/hub-next");
  await flushAsyncWork();

  // The engine and hub both survive the navigation.
  assert.equal(disposed, false, "identical-scene navigation must not dispose the engine even with a hub present");
  assert.strictEqual(env.document.getElementById("bg-scene-3")!.children[0], canvasBefore);

  assert.equal(socketBefore.closeCalled, false, "the wanted hub socket must stay open on navigation");
  assert.equal(env.context.__gosx.hubs.size, 1);
  assert.equal(env.sockets.length, 1, "navigation must not recreate the hub socket");
  assert.strictEqual(env.context.__gosx.hubs.get("gosx-hub-nav").socket, socketBefore);
  assert.deepEqual(env.consoleLogs.error, []);
});

test("navigation runtime marks current and ancestor links and exposes navigation state", async () => {
  const docsLink = new FakeElement("a", null);
  docsLink.setAttribute("href", "/docs");
  docsLink.setAttribute("data-gosx-link", "");
  docsLink.textContent = "Docs";

  const formsLink = new FakeElement("a", null);
  formsLink.setAttribute("href", "/docs/forms");
  formsLink.setAttribute("data-gosx-link", "");
  formsLink.textContent = "Forms";

  const blogLink = new FakeElement("a", null);
  blogLink.setAttribute("href", "/blog");
  blogLink.setAttribute("data-gosx-link", "");
  blogLink.textContent = "Blog";

  const env = createContext({
    elements: [docsLink, formsLink, blogLink],
  });
  env.context.location.href = "http://localhost:3000/docs/forms";

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await flushAsyncWork();

  assert.equal(docsLink.getAttribute("data-gosx-link-current-policy"), "auto");
  assert.equal(docsLink.getAttribute("data-gosx-link-current"), "ancestor");
  assert.equal(formsLink.getAttribute("data-gosx-link-current-policy"), "auto");
  assert.equal(formsLink.getAttribute("data-gosx-link-current"), "page");
  assert.equal(formsLink.getAttribute("aria-current"), "page");
  assert.equal(blogLink.getAttribute("data-gosx-link-current-policy"), "auto");
  assert.equal(blogLink.getAttribute("data-gosx-link-current"), "none");
  assert.equal(env.document.documentElement.getAttribute("data-gosx-navigation-state"), "idle");
  assert.equal(env.document.documentElement.getAttribute("data-gosx-navigation-current-path"), "/docs/forms");
  assert.equal(env.context.__gosx_page_nav.getState().currentPath, "/docs/forms");
});

test("navigation current links treat queryless routes as page-level and authored queries as exact", async () => {
  const queryless = new FakeElement("a", null);
  queryless.setAttribute("href", "/docs/forms");
  queryless.setAttribute("data-gosx-link", "");

  const exact = new FakeElement("a", null);
  exact.setAttribute("href", "/docs/forms?tab=posting");
  exact.setAttribute("data-gosx-link", "");

  const otherQuery = new FakeElement("a", null);
  otherQuery.setAttribute("href", "/docs/forms?tab=history");
  otherQuery.setAttribute("data-gosx-link", "");

  const ancestor = new FakeElement("a", null);
  ancestor.setAttribute("href", "/docs");
  ancestor.setAttribute("data-gosx-link", "");

  const root = new FakeElement("a", null);
  root.setAttribute("href", "/");
  root.setAttribute("data-gosx-link", "");

  const env = createContext({ elements: [queryless, exact, otherQuery, ancestor, root] });
  env.context.location.href = "http://localhost:3000/docs/forms?tab=posting";
  runScript(navigationSource, env.context, "navigation_runtime.js");
  await flushAsyncWork();

  assert.equal(queryless.getAttribute("data-gosx-link-current"), "page");
  assert.equal(queryless.getAttribute("aria-current"), "page");
  assert.equal(exact.getAttribute("data-gosx-link-current"), "page");
  assert.equal(otherQuery.getAttribute("data-gosx-link-current"), "none");
  assert.equal(ancestor.getAttribute("data-gosx-link-current"), "ancestor");
  assert.equal(root.getAttribute("data-gosx-link-current"), "none");
});

test("navigation runtime honors explicit link current policy", async () => {
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/docs/forms");
  link.setAttribute("data-gosx-link", "");
  link.setAttribute("data-gosx-link-current-policy", "none");
  link.setAttribute("data-gosx-link-current", "none");
  link.textContent = "Forms";

  const env = createContext({
    elements: [link],
  });
  env.context.location.href = "http://localhost:3000/docs/forms";

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await flushAsyncWork();

  assert.equal(link.getAttribute("data-gosx-link-current-policy"), "none");
  assert.equal(link.getAttribute("data-gosx-link-current"), "none");
  assert.equal(link.hasAttribute("aria-current"), false);
});

test("navigation runtime prefetches marked links and reuses cached HTML", async () => {
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/prefetch");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "Prefetch";

  const parsedDocs = new Map();
  const env = createContext({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/prefetch": {
        text: "__PREFETCH_DOC__",
        url: "http://localhost:3000/prefetch",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  parsedDocs.set("__PREFETCH_DOC__", buildNavigatedDocument({
    title: "Prefetched",
    bodyNodes: [new FakeElement("div", null)],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const overListener = env.document.eventListeners.get("mouseover")![0];
  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.length, 1);
  assert.equal(link.getAttribute("data-gosx-prefetch-state"), "ready");

  const clickListener = env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!;
  clickListener({
    type: "click",
    button: 0,
    target: link,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() {},
  });
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 1);
  assert.equal(env.document.title, "Prefetched");
});

test("navigation prefetch never requests external or non-HTTP managed links", async () => {
  const external = new FakeElement("a", null);
  external.setAttribute("href", "https://attacker.example/page");
  external.setAttribute("data-gosx-link", "");
  external.setAttribute("data-gosx-prefetch", "render");
  const dangerous = new FakeElement("a", null);
  dangerous.setAttribute("href", "javascript:alert(1)");
  dangerous.setAttribute("data-gosx-link", "");
  dangerous.setAttribute("data-gosx-prefetch", "force");
  const blob = new FakeElement("a", null);
  blob.setAttribute("href", "blob:http://localhost:3000/attacker");
  blob.setAttribute("data-gosx-link", "");
  const env = createContext({ elements: [external, dangerous, blob] });

  runScript(navigationSource, env.context, "navigation_runtime.js");
  const hover = env.document.eventListeners.get("mouseover")![0];
  const focus = env.document.eventListeners.get("focusin")![0];
  for (const link of [external, dangerous, blob]) {
    hover({ type: "mouseover", target: link });
    focus({ type: "focusin", target: link });
  }
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 0);
  for (const link of [external, dangerous, blob]) {
    assert.equal(link.getAttribute("data-gosx-prefetch-state"), "idle");
  }
});

test("navigation runtime page cache entries expire after their TTL", async () => {
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/ttl-page");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "TTL page";

  const parsedDocs = new Map();
  const env = createContext({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/ttl-page": {
        text: "__TTL_DOC__",
        url: "http://localhost:3000/ttl-page",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  parsedDocs.set("__TTL_DOC__", buildNavigatedDocument({
    title: "TTL",
    bodyNodes: [new FakeElement("div", null)],
  }));

  const clock = installManualClock(env.context, 0);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  const overListener = env.document.eventListeners.get("mouseover")![0];

  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.length, 1);
  assert.equal(link.getAttribute("data-gosx-prefetch-state"), "ready");

  // Well inside the 5-minute TTL: the cached entry still answers a re-hover.
  clock.advance(60 * 1000);
  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.length, 1);

  // Past the 5-minute TTL: the entry is a miss, so the runtime refetches.
  clock.advance(5 * 60 * 1000);
  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.length, 2);
  assert.equal(env.fetchCalls[1].url, env.fetchCalls[0].url);
});

test("navigation runtime never caches HTML for a page that opts out via meta", async () => {
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/no-store-page");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "No-store page";

  const optOutMeta = new FakeElement("meta", null);
  optOutMeta.setAttribute("name", "gosx-page-cache");
  optOutMeta.setAttribute("content", "no-store");

  const parsedDocs = new Map();
  const env = createContext({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/no-store-page": {
        text: "__NO_STORE_DOC__",
        url: "http://localhost:3000/no-store-page",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  parsedDocs.set("__NO_STORE_DOC__", buildNavigatedDocument({
    title: "No store",
    headNodes: [optOutMeta],
    bodyNodes: [new FakeElement("div", null)],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const overListener = env.document.eventListeners.get("mouseover")![0];

  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.length, 1);
  assert.equal(link.getAttribute("data-gosx-prefetch-state"), "ready");
  assert.equal(env.context.__gosx_page_cache.size, 0);

  // A second hover has nothing cached to reuse, so it fetches again.
  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.length, 2);
  assert.equal(env.context.__gosx_page_cache.size, 0);
});

test("navigation runtime eagerly prefetches render-marked links", async () => {
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/prefetch");
  link.setAttribute("data-gosx-link", "");
  link.setAttribute("data-gosx-prefetch", "render");
  link.textContent = "Prefetch";

  const parsedDocs = new Map();
  const env = createContext({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/prefetch": {
        text: "__PREFETCH_RENDER_DOC__",
        url: "http://localhost:3000/prefetch",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  parsedDocs.set("__PREFETCH_RENDER_DOC__", buildNavigatedDocument({
    title: "Prefetched",
    bodyNodes: [new FakeElement("div", null)],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 1);
  assert.equal(link.getAttribute("data-gosx-prefetch-state"), "ready");
});

test("navigation runtime skips intent prefetch under reduced-data conditions", async () => {
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/prefetch");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "Prefetch";

  const env = createContext({
    elements: [link],
    matchMedia: {
      "(prefers-reduced-data: reduce)": true,
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const overListener = env.document.eventListeners.get("mouseover")![0];
  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 0);
  assert.equal(link.getAttribute("data-gosx-prefetch-state"), "idle");
});

test("navigation runtime leaves non-interceptable links to native handling", async () => {
  const hashLink = new FakeElement("a", null);
  hashLink.setAttribute("href", "#details");
  hashLink.setAttribute("data-gosx-link", "");

  const externalLink = new FakeElement("a", null);
  externalLink.setAttribute("href", "https://example.com/docs");
  externalLink.setAttribute("data-gosx-link", "");

  const downloadLink = new FakeElement("a", null);
  downloadLink.setAttribute("href", "/download");
  downloadLink.setAttribute("data-gosx-link", "");
  downloadLink.setAttribute("download", "");

  const targetLink = new FakeElement("a", null);
  targetLink.setAttribute("href", "/target");
  targetLink.setAttribute("data-gosx-link", "");
  targetLink.setAttribute("target", "_blank");

  const modifiedLink = new FakeElement("a", null);
  modifiedLink.setAttribute("href", "/modified");
  modifiedLink.setAttribute("data-gosx-link", "");

  const env = createContext({
    elements: [hashLink, externalLink, downloadLink, targetLink, modifiedLink],
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const clickListener = env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!;
  for (const [link, overrides] of [
    [hashLink, {}],
    [externalLink, {}],
    [downloadLink, {}],
    [targetLink, {}],
    [modifiedLink, { ctrlKey: true }],
  ]) {
    let prevented = false;
    clickListener({
      type: "click",
      target: link,
      button: 0,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault() {
        prevented = true;
        this.defaultPrevented = true;
      },
      ...overrides,
    });
    await flushAsyncWork();
    assert.equal(prevented, false);
  }

  assert.equal(env.fetchCalls.length, 0);
});

test("navigation runtime consumes exact current-page link clicks without soft navigation", async () => {
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/");
  link.setAttribute("data-gosx-link", "");
  link.setAttribute("data-gosx-prefetch", "intent");
  link.textContent = "Home";

  const stableBody = new FakeElement("main", null);
  stableBody.id = "stable-page";
  stableBody.textContent = "Home";

  const disposeCalls: string[] = [];
  const bootstrapCalls: string[] = [];
  const env = createContext({
    elements: [link, stableBody],
  });
  env.context.__gosx_dispose_page = async function() {
    disposeCalls.push("dispose");
  };
  env.context.__gosx_bootstrap_page = async function() {
    bootstrapCalls.push("bootstrap");
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const overListener = env.document.eventListeners.get("mouseover")![0];
  overListener({ type: "mouseover", target: link });
  await flushAsyncWork();

  let prevented = false;
  const clickListener = env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!;
  clickListener({
    type: "click",
    target: link,
    button: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, true, "current managed link should not fall through to a native reload");
  assert.equal(env.fetchCalls.length, 0, "current managed link should not prefetch or fetch itself");
  assert.deepEqual(disposeCalls, []);
  assert.deepEqual(bootstrapCalls, []);
  assert.equal(env.document.getElementById("stable-page"), stableBody);
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:navigate");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.url, "http://localhost:3000/");
  assert.equal(
    JSON.stringify(env.scrollCalls.at(-1)),
    JSON.stringify([{ top: 0, left: 0, behavior: "instant" }]),
  );
});

test("navigation runtime absolutizes managed asset URLs during navigation", async () => {
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      "http://localhost:3000/docs/runtime/index.html": {
        text: "__ASSET_DOC__",
        url: "http://localhost:3000/docs/runtime/index.html",
      },
      "http://localhost:3000/docs/runtime/runtime.js": {
        text: "window.__navScriptLoaded = (window.__navScriptLoaded || 0) + 1;",
        url: "http://localhost:3000/docs/runtime/runtime.js",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.location.href = "http://localhost:3000/docs/";
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const favicon = new FakeElement("link", null);
  favicon.setAttribute("rel", "icon");
  favicon.setAttribute("href", "./favicon.svg");

  const patchScript = new FakeElement("script", null);
  patchScript.setAttribute("data-gosx-script", "patch");
  patchScript.setAttribute("src", "./runtime.js");

  const image = new FakeElement("img", null);
  image.id = "hero";
  image.setAttribute("src", "./hero.png");
  image.setAttribute("srcset", "./hero.png 1x, ./hero@2x.png 2x");

  const form = new FakeElement("form", null);
  form.id = "signup";
  form.setAttribute("action", "./signup");

  const video = new FakeElement("video", null);
  video.id = "promo";
  video.setAttribute("poster", "./poster.jpg");

  parsedDocs.set("__ASSET_DOC__", buildNavigatedDocument({
    title: "Assets",
    headNodes: [favicon, patchScript],
    bodyNodes: [image, form, video],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs/runtime/index.html");

  assert.equal(env.document.head.childNodes[1].getAttribute!("href"), "http://localhost:3000/docs/runtime/favicon.svg");
  assert.equal(env.document.getElementById("hero")!.getAttribute("src"), "http://localhost:3000/docs/runtime/hero.png");
  assert.equal(
    env.document.getElementById("hero")!.getAttribute("srcset"),
    "http://localhost:3000/docs/runtime/hero.png 1x, http://localhost:3000/docs/runtime/hero@2x.png 2x",
  );
  assert.equal(env.document.getElementById("signup")!.getAttribute("action"), "http://localhost:3000/docs/runtime/signup");
  assert.equal(env.document.getElementById("promo")!.getAttribute("poster"), "http://localhost:3000/docs/runtime/poster.jpg");
  assert.equal(env.fetchCalls[1].url, "http://localhost:3000/docs/runtime/runtime.js");
  assert.equal(env.context.__navScriptLoaded, 1);
});

test("navigation runtime honors explicit a11y markers and hash targets", async () => {
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      "http://localhost:3000/docs/a11y#details": {
        text: "__A11Y_DOC__",
        url: "http://localhost:3000/docs/a11y#details",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const main = new FakeElement("section", null);
  main.id = "main-shell";
  main.setAttribute("data-gosx-main", "");
  main.textContent = "Main shell";

  const announce = new FakeElement("p", null);
  announce.setAttribute("data-gosx-announce", "Accessibility docs");
  announce.textContent = "Ignored body copy";
  main.appendChild(announce);

  const target = new FakeElement("section", null);
  target.id = "details";
  target.textContent = "Deep details";
  main.appendChild(target);

  parsedDocs.set("__A11Y_DOC__", buildNavigatedDocument({
    title: "A11y",
    bodyNodes: [main],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs/a11y#details");
  await flushAsyncWork();

  const renderedTarget = env.document.getElementById("details")!;
  assert.equal(env.document.activeElement, renderedTarget);
  assert.equal(renderedTarget.getAttribute("tabindex"), "-1");
  assert.equal(renderedTarget.scrollIntoViewCalls.length, 1);
  assert.equal(renderedTarget.scrollIntoViewCalls[0].length, 1);
  assert.equal(renderedTarget.scrollIntoViewCalls[0][0].behavior, "instant");
  assert.deepEqual(env.scrollCalls, []);
  assert.equal(env.document.body.childNodes.at(-1)!.textContent, "Accessibility docs");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.announcement, "Accessibility docs");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.focusTargetId, "details");
});

test("navigation runtime preserves scroll when requested and still focuses the target", async () => {
  const parsedDocs = new Map();
  const env = createContext({
    fetchRoutes: {
      "http://localhost:3000/docs/a11y#details": {
        text: "__PRESERVE_SCROLL_DOC__",
        url: "http://localhost:3000/docs/a11y#details",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const main = new FakeElement("section", null);
  main.id = "main-shell";
  main.setAttribute("data-gosx-main", "");
  main.textContent = "Main shell";

  const target = new FakeElement("section", null);
  target.id = "details";
  target.textContent = "Deep details";
  main.appendChild(target);

  parsedDocs.set("__PRESERVE_SCROLL_DOC__", buildNavigatedDocument({
    title: "Preserve Scroll",
    bodyNodes: [main],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/docs/a11y#details", {
    preserveScroll: true,
    replace: true,
  });
  await flushAsyncWork();

  const renderedTarget = env.document.getElementById("details")!;
  assert.equal(renderedTarget.scrollIntoViewCalls.length, 0);
  assert.deepEqual(env.scrollCalls, []);
  assert.equal(env.document.activeElement, renderedTarget);
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:navigate");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.replace, true);
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.focusTargetId, "details");
});

test("navigation runtime intercepts managed form submissions and forwards action data", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/save");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");

  const input = new FakeElement("input", null);
  input.setAttribute("name", "title");
  input.value = "hello";
  form.appendChild(input);

  const submitter = new FakeElement("button", null);
  submitter.setAttribute("name", "intent");
  submitter.setAttribute("value", "publish");
  form.appendChild(submitter);

  const inputBatchCalls: string[] = [];
  const parsedDocs = new Map();
  const env = createContext<unknown, FakeFormData>({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/save": {
        text: '{"data":{"$draft.title":"hello"},"redirect":"/done"}',
        url: "http://localhost:3000/save",
      },
      "http://localhost:3000/done": {
        text: "__DONE_DOC__",
        url: "http://localhost:3000/done",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_set_input_batch = function(payload: string) {
    inputBatchCalls.push(payload);
    return null;
  };
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const doneBody = new FakeElement("main", null);
  doneBody.id = "done";
  doneBody.textContent = "done";
  parsedDocs.set("__DONE_DOC__", buildNavigatedDocument({
    title: "Done",
    bodyNodes: [doneBody],
  }));
  const staleDone: CachedPage = Promise.resolve({ html: "__STALE_DONE__", url: "http://localhost:3000/done" });
  staleDone.__gosxCachedAt = Date.now();
  env.context.__gosx_page_cache = new Map([["http://localhost:3000/done", staleDone]]);
  const historyCalls: HistoryCall[] = [];
  env.context.history = {
    pushState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["push", String(url)]);
      env.context.location.href = String(url);
    },
    replaceState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["replace", String(url)]);
      env.context.location.href = String(url);
    },
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(form.getAttribute("data-gosx-form-mode"), "post");
  assert.equal(prevented, true);
  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/save");
  assert.equal(env.fetchCalls[0].init.method, "POST");
  assert.equal(env.fetchCalls[0].init.headers!.Accept, "application/json");
  assert.equal(env.fetchCalls[0].init.body instanceof FakeFormData, true);
  assert.equal(env.fetchCalls[0].init.body!.has("title"), true);
  assert.equal(env.fetchCalls[0].init.body!.has("intent"), true);
  assert.deepEqual(inputBatchCalls, ['{"$draft.title":"hello"}']);
  assert.equal(env.fetchCalls[1].url, "http://localhost:3000/done");
  assert.notEqual(env.context.__gosx_page_cache.get("http://localhost:3000/done"), staleDone);
  assert.equal(env.context.location.href, "http://localhost:3000/done");
  assert.equal(env.document.getElementById("done")!.textContent, "done");
  assert.deepEqual(historyCalls, [["push", "http://localhost:3000/done"]]);
  assert.equal(env.scrollCalls.length, 1);
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:form:result");
  assert.equal(form.getAttribute("data-gosx-pending"), null);
  assert.equal(form.getAttribute("data-gosx-form-state"), "idle");
  assert.equal(form.parentNode, null);
});

test("managed action same-URL redirects force a cache-bypassing soft refresh", async () => {
  const pageURL = "http://localhost:3000/agenda";
  const actionURL = "http://localhost:3000/agenda/__actions/move";
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");
  const sessionID = new FakeElement("input", null);
  sessionID.setAttribute("name", "session_id");
  sessionID.value = "s-1";
  form.appendChild(sessionID);
  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]: { text: '{"ok":true,"redirect":"/agenda"}', url: actionURL },
      [pageURL]: { text: "__FRESH_AGENDA_AFTER_MOVE__", url: pageURL },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = pageURL;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const fresh = new FakeElement("main", null);
  fresh.id = "fresh-agenda-after-move";
  fresh.textContent = "Session moved";
  parsedDocs.set("__FRESH_AGENDA_AFTER_MOVE__", buildNavigatedDocument({
    title: "Agenda",
    bodyNodes: [fresh],
  }));
  const stale: CachedPage = Promise.resolve({ html: "__STALE_AGENDA__", url: pageURL });
  stale.__gosxCachedAt = Date.now();
  env.context.__gosx_page_cache = new Map([[pageURL, stale]]);
  const historyCalls: HistoryCall[] = [];
  env.context.history = {
    pushState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["push", String(url)]);
      env.context.location.href = String(url);
    },
    replaceState(_state: unknown, _title: string, url: string) {
      historyCalls.push(["replace", String(url)]);
      env.context.location.href = String(url);
    },
  };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.deepEqual(env.fetchCalls.map((call) => call.url), [actionURL, pageURL]);
  assert.notEqual(env.context.__gosx_page_cache.get(pageURL), stale);
  assert.equal(env.document.getElementById("fresh-agenda-after-move")!.textContent, "Session moved");
  assert.deepEqual(historyCalls, [["replace", pageURL]]);
  assert.deepEqual(env.scrollCalls, []);
  assert.equal(form.parentNode, null);
  assert.equal(form.getAttribute("data-gosx-form-state"), "idle");
});

test("a successful redirected correction clears the previous retained form error state", async () => {
  for (const rejectedStatus of [422, 409]) {
    const pageURL = "http://localhost:3000/studio";
    const actionURL = "http://localhost:3000/__actions/source";
    const makeForm = () => {
      const form = new FakeElement("form", null);
      form.id = "source-form";
      form.setAttribute("action", actionURL);
      form.setAttribute("method", "post");
      form.setAttribute("data-gosx-form", "");
      return form;
    };
    const form = makeForm();
    let calls = 0;
    const parsedDocs = new Map();
    const env = createContext({
      elements: [form],
      fetchRoutes: {
        [actionURL]: () => ++calls === 1
          ? {ok: false, status: rejectedStatus, text: '{"ok":false,"message":"Correct the draft."}'}
          : {ok: false, status: 303, text: '{"ok":true,"redirect":"/studio"}'},
        [pageURL]: {text: "__CORRECTED_FORM__", url: pageURL},
      },
      parseHTML(html) { return parsedDocs.get(html); },
    });
    env.context.location.href = pageURL;
    env.context.__gosx_dispose_page = async function() {};
    env.context.__gosx_bootstrap_page = async function() {};
    parsedDocs.set("__CORRECTED_FORM__", buildNavigatedDocument({title: "Corrected", bodyNodes: [makeForm()]}));
    runScript(navigationSource, env.context, "navigation_runtime.js");
    const submit = () => env.document.eventListeners.get("submit")![0]({
      type: "submit", target: form, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    });
    submit();
    await flushAsyncWork();
    assert.equal(form.getAttribute("data-gosx-form-state"), "error", rejectedStatus);
    submit();
    await flushAsyncWork();
    assert.equal(env.document.getElementById("source-form"), form, "redirect replaced the submitted form");
    assert.equal(form.getAttribute("data-gosx-form-state"), "idle", rejectedStatus);
    assert.equal(form.getAttribute("data-gosx-pending"), null, rejectedStatus);
  }
});

test("accepted redirects preserve a destination form's current error feedback", async () => {
  const actionURL = "http://localhost:3000/__actions/save";
  const pageURL = "http://localhost:3000/destination";
  const form = new FakeElement("form", null);
  form.id = "save-form";
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const destination = form.cloneNode(true);
  destination.setAttribute("data-gosx-form-state", "error");
  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]: {ok: false, status: 303, text: '{"ok":true,"redirect":"/destination"}'},
      [pageURL]: {text: "__DESTINATION_ERROR__", url: pageURL},
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  parsedDocs.set("__DESTINATION_ERROR__", buildNavigatedDocument({bodyNodes: [destination]}));
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit", target: form, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();
  assert.equal(env.document.getElementById("save-form"), form);
  assert.equal(form.getAttribute("data-gosx-form-state"), "error");
  assert.equal(form.getAttribute("data-gosx-pending"), null);
});

test("an older redirected completion cannot restore over a newer pending or failed submission", async () => {
  const actionURL = "http://localhost:3000/__actions/save";
  const pageURL = "http://localhost:3000/studio";
  const form = new FakeElement("form", null);
  form.id = "queued-form";
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-queue", "serial");
  const fresh = form.cloneNode(true);
  const parsedDocs = new Map();
  let calls = 0;
  let resolveNewer!: (reply: FetchReply) => void;
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]: () => ++calls === 1
        ? {ok: false, status: 303, text: '{"ok":true,"redirect":"/studio"}'}
        : new Promise(resolve => { resolveNewer = resolve; }),
      [pageURL]: {text: "__QUEUED_CORRECTION__", url: pageURL},
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = pageURL;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  parsedDocs.set("__QUEUED_CORRECTION__", buildNavigatedDocument({bodyNodes: [fresh]}));
  runScript(navigationSource, env.context, "navigation_runtime.js");
  // A queue adapter can begin the next submission from the public result
  // event, before the previous submitFormWith finalizer has returned.
  env.context.__gosx.editQueue = {submit: (form: FakeElement, submitter: FakeElement | null, data: FakeFormData, send: SubmitForm) => send(form, submitter, data)};
  const submit = () => env.document.eventListeners.get("submit")![0]({
    type: "submit", target: form, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  env.document.addEventListener("gosx:form:result", (event: { detail: { result?: { redirect?: string } } }) => {
    if (event.detail.result?.redirect) submit();
  });
  submit();
  await flushAsyncWork();
  assert.equal(calls, 2);
  assert.equal(form.getAttribute("data-gosx-form-state"), "pending");
  assert.equal(form.getAttribute("data-gosx-pending"), "true");
  resolveNewer({ok: false, status: 422, text: '{"ok":false,"message":"The new draft needs correction."}'});
  await flushAsyncWork();
  assert.equal(form.getAttribute("data-gosx-form-state"), "error");
  assert.equal(form.getAttribute("data-gosx-pending"), null);
});

test("accepted action redirects replace pre-mutation pending pages with a fresh fetch", async () => {
  class TestAbortSignal {
    declare aborted: boolean;
    declare listeners: (() => void)[];

    constructor() {
      this.aborted = false;
      this.listeners = [];
    }

    addEventListener(type: string, listener: () => void) {
      if (type === "abort") this.listeners.push(listener);
    }
  }

  class TestAbortController {
    declare signal: TestAbortSignal;

    constructor() {
      this.signal = new TestAbortSignal();
    }

    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      for (const listener of this.signal.listeners) listener();
    }
  }

  for (const sameURL of [true, false]) {
    const label = sameURL ? "same URL" : "different URL";
    const currentURL = sameURL
      ? "http://localhost:3000/mutation-target"
      : "http://localhost:3000/mutation-current";
    const targetURL = "http://localhost:3000/mutation-target";
    const actionURL = "http://localhost:3000/__actions/mutate-" + (sameURL ? "same" : "different");
    const form = new FakeElement("form", null);
    form.setAttribute("action", actionURL);
    form.setAttribute("method", "post");
    form.setAttribute("data-gosx-form", "");
    let rejectStale!: (error: Error) => void;
    let staleSignal!: AbortSignal;
    let targetCalls = 0;
    const parsedDocs = new Map();
    const freshMain = new FakeElement("main", null);
    freshMain.id = "post-mutation-" + (sameURL ? "same" : "different");
    freshMain.textContent = "fresh after mutation";
    parsedDocs.set("__POST_MUTATION__", buildNavigatedDocument({
      title: "Fresh mutation",
      bodyNodes: [freshMain],
    }));
    const env = createContext({
      elements: [form],
      fetchRoutes: {
        [actionURL]: { text: '{"ok":true,"redirect":"/mutation-target"}', url: actionURL },
        [targetURL]: (_url, init) => {
          targetCalls += 1;
          if (targetCalls === 1) {
            staleSignal = init.signal!;
            return new Promise((_resolve, reject) => { rejectStale = reject; });
          }
          return { text: "__POST_MUTATION__", url: targetURL };
        },
      },
      parseHTML(html) { return parsedDocs.get(html); },
    });
    env.context.AbortController = TestAbortController;
    env.context.location.href = currentURL;
    env.context.__gosx_dispose_page = async function() {};
    env.context.__gosx_bootstrap_page = async function() {};
    const historyCalls: HistoryCall[] = [];
    env.context.history = {
      pushState(_state: unknown, _title: string, url: string) {
        historyCalls.push(["push", String(url)]);
        env.context.location.href = String(url);
      },
      replaceState(_state: unknown, _title: string, url: string) {
        historyCalls.push(["replace", String(url)]);
        env.context.location.href = String(url);
      },
    };

    runScript(navigationSource, env.context, "navigation_runtime.js");
    const stale = sameURL
      ? env.context.__gosx.navigation.revalidate()
      : env.context.__gosx.navigation.navigate(targetURL);
    await Promise.resolve();
    assert.equal(targetCalls, 1, label);

    env.document.eventListeners.get("submit")![0]({
      type: "submit",
      target: form,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    });
    await flushAsyncWork();

    assert.equal(staleSignal.aborted, true, label);
    assert.equal(targetCalls, 2, label);
    assert.deepEqual(
      env.fetchCalls.map((call) => [call.url, call.init.method || "GET"]),
      [[targetURL, "GET"], [actionURL, "POST"], [targetURL, "GET"]],
      label,
    );
    assert.equal(env.document.getElementById(freshMain.id)!.textContent, "fresh after mutation", label);
    assert.equal(env.context.__gosx.navigation.getState().phase, "idle", label);
    assert.deepEqual(historyCalls, [[sameURL ? "replace" : "push", targetURL]], label);

    const abortError = new Error("stale pre-mutation page rejected");
    abortError.name = "AbortError";
    rejectStale(abortError);
    assert.equal(await stale, false, label);
    assert.equal(env.context.__gosx_page_cache.has(targetURL), true, label);
    assert.equal(env.document.getElementById(freshMain.id)!.textContent, "fresh after mutation", label);
  }
});

test("action redirect fetch suppresses an older same-tab hub refresh echo", async () => {
  const pageURL = "http://localhost:3000/agenda";
  const actionURL = "http://localhost:3000/agenda/__actions/move";
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  let emitHubEvent = function() {};
  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]() {
        emitHubEvent();
        return { text: '{"ok":true,"redirect":"/agenda"}', url: actionURL };
      },
      [pageURL]: { text: "__AGENDA_AFTER_ACTION__", url: pageURL },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = pageURL;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const fresh = new FakeElement("main", null);
  fresh.id = "agenda-after-action";
  parsedDocs.set("__AGENDA_AFTER_ACTION__", buildNavigatedDocument({
    title: "Agenda",
    bodyNodes: [fresh],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.context.__gosx.hubs = new Map();
  runScript(
    `(function(){const gosxHost = window.__gosx.host; const gosxHostCompatibility = gosxHost.compatibility;\n${hubConnectionsSource}\nwindow.__test_applyHubBindings = applyHubBindings;})();`,
    env.context,
    "30c-tail-hub-connections.js",
  );
  const record: HubRecord = {
    entry: {
      id: "gosx-hub-action-echo",
      bindings: [{ event: "agenda.changed", refresh: true, refreshDebounceMs: 180 }],
    },
    socket: { close() {} },
  };
  env.context.__gosx.hubs.set(record.entry.id, record);
  let hubTimer: () => void = null!;
  let hubDelay = null;
  let capturedEpoch = null;
  emitHubEvent = function() {
    const realSetTimeout = env.context.setTimeout;
    const realClearTimeout = env.context.clearTimeout;
    env.context.setTimeout = function(callback: () => void, delay: number) {
      hubTimer = callback;
      hubDelay = delay;
      return 701;
    };
    env.context.clearTimeout = function() {};
    env.context.__test_applyHubBindings(record, {
      event: "agenda.changed",
      data: { revision: 2 },
    });
    capturedEpoch = record.refreshFetchEpoch;
    env.context.setTimeout = realSetTimeout;
    env.context.clearTimeout = realClearTimeout;
  };

  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(capturedEpoch, 0);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().started, 1);
  assert.equal(env.context.__gosx.navigation.getFetchEpoch().applied, 1);
  assert.deepEqual(
    env.fetchCalls.map((call) => [call.url, call.init.method || "GET"]),
    [[actionURL, "POST"], [pageURL, "GET"]],
  );
  assert.equal(typeof hubTimer, "function");
  assert.equal(hubDelay, 180);
  hubTimer();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(env.fetchCalls.map((call) => call.url), [actionURL, pageURL]);
});

test("Hub refresh waits for a real pending navigation before refreshing its settled page", async () => {
  for (const outcome of ["success", "failure"]) {
    const currentURL = "http://localhost:3000/";
    const pendingURL = "http://localhost:3000/pending-" + outcome;
    let settlePending!: () => void;
    let pendingSignal!: AbortSignal;
    let pendingCalls = 0;
    const parsedDocs = new Map();
    const currentMain = new FakeElement("main", null);
    currentMain.id = "current-after-" + outcome;
    const pendingMain = new FakeElement("main", null);
    pendingMain.id = "pending-after-" + outcome;
    parsedDocs.set("__CURRENT_AFTER_PENDING__", buildNavigatedDocument({
      title: "Current",
      bodyNodes: [currentMain],
    }));
    parsedDocs.set("__PENDING_NAVIGATION__", buildNavigatedDocument({
      title: "Pending",
      bodyNodes: [pendingMain],
    }));
    const env = createContext({
      fetchRoutes: {
        [pendingURL]: (_url, init) => {
          pendingCalls += 1;
          if (pendingCalls > 1) return { text: "__PENDING_NAVIGATION__", url: pendingURL };
          pendingSignal = init.signal!;
          return new Promise((resolve, reject) => {
            settlePending = outcome === "success"
              ? () => resolve({ text: "__PENDING_NAVIGATION__", url: pendingURL })
              : () => reject(new Error("pending navigation failed"));
          });
        },
        [currentURL]: { text: "__CURRENT_AFTER_PENDING__", url: currentURL },
      },
      parseHTML(html) { return parsedDocs.get(html); },
    });
    env.context.__gosx_dispose_page = async function() {};
    env.context.__gosx_bootstrap_page = async function() {};
    runScript(navigationSource, env.context, "navigation_runtime.js");
    env.context.__gosx.hubs = new Map();
    const timers = installManualTimers(env.context);
    runScript(
      `(function(){const gosxHost = window.__gosx.host; const gosxHostCompatibility = gosxHost.compatibility;\n${hubConnectionsSource}\nwindow.__test_applyHubBindings = applyHubBindings;})();`,
      env.context,
      "30c-tail-hub-connections.js",
    );
    const record: HubRecord = {
      entry: {
        id: "gosx-hub-pending-" + outcome,
        bindings: [{ event: "changed", refresh: true }],
      },
      socket: { close() {} },
    };
    env.context.__gosx.hubs.set(record.entry.id, record);

    const pending = env.context.__gosx.navigation.navigate(pendingURL);
    await Promise.resolve();
    env.context.__test_applyHubBindings(record, { event: "changed", data: null });
    timers.runDelay(0);
    await Promise.resolve();

    assert.equal(pendingSignal.aborted, false, outcome);
    assert.equal(env.context.__gosx.navigation.getState().phase, "pending", outcome);
    assert.equal(timers.count(), 1, outcome);
    settlePending();
    if (outcome === "success") {
      assert.equal(await pending, true);
    } else {
      await assert.rejects(pending, /pending navigation failed/);
    }

    timers.runDelay(32);
    await flushAsyncWork();
    assert.equal(pendingSignal.aborted, false, outcome);
    assert.equal(env.context.__gosx.navigation.getState().phase, "idle", outcome);
    assert.equal(env.context.location.href, outcome === "success" ? pendingURL : currentURL);
    assert.deepEqual(
      env.fetchCalls.map((call) => call.url),
      outcome === "success" ? [pendingURL, pendingURL] : [pendingURL, currentURL],
      outcome,
    );
    assert.ok(env.document.getElementById(
      outcome === "success" ? "pending-after-success" : "current-after-failure",
    ));
  }
});

test("accepted action redirects never resubmit the POST when soft navigation fails", async () => {
  const cases = [
    {
      name: "different URL status failure",
      pageURL: "http://localhost:3000/current",
      actionURL: "http://localhost:3000/save",
      redirect: "/done",
      pageRoute: {
        ok: false,
        status: 503,
        text: "unavailable",
        url: "http://localhost:3000/done",
      },
      hardMethod: "assign",
      hardURL: "http://localhost:3000/done",
    },
    {
      name: "same URL transport failure",
      pageURL: "http://localhost:3000/agenda",
      actionURL: "http://localhost:3000/agenda/__actions/move",
      redirect: "/agenda",
      pageRoute() {
        throw new Error("page transport failed");
      },
      hardMethod: "replace",
      hardURL: "http://localhost:3000/agenda",
    },
  ];

  for (const scenario of cases) {
    const form = new FakeElement("form", null);
    form.setAttribute("action", scenario.actionURL);
    form.setAttribute("method", "post");
    form.setAttribute("data-gosx-form", "");
    const fetchRoutes = {
      [scenario.actionURL]: {
        text: JSON.stringify({ ok: true, redirect: scenario.redirect }),
        url: scenario.actionURL,
      },
      [scenario.hardURL]: scenario.pageRoute,
    };
    const env = createContext({ elements: [form], fetchRoutes });
    env.context.location.href = scenario.pageURL;
    const hardNavigations: [method: string, url: string][] = [];
    env.context.location.assign = function(url: string) {
      hardNavigations.push(["assign", String(url)]);
    };
    env.context.location.replace = function(url: string) {
      hardNavigations.push(["replace", String(url)]);
    };

    runScript(navigationSource, env.context, "navigation_runtime.js");
    env.document.eventListeners.get("submit")![0]({
      type: "submit",
      target: form,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    });
    await flushAsyncWork();

    assert.deepEqual(
      env.fetchCalls.map((call) => [call.url, call.init.method || "GET"]),
      [[scenario.actionURL, "POST"], [scenario.hardURL, "GET"]],
      scenario.name,
    );
    assert.equal(form.requestSubmitCalls.length, 0, scenario.name);
    assert.equal(form.submitCalls.length, 0, scenario.name);
    assert.deepEqual(hardNavigations, [[scenario.hardMethod, scenario.hardURL]], scenario.name);
  }
});

test("accepted actions block malformed and unsafe redirect targets without native fallback", async () => {
  const redirects = [
    "https://attacker.example/steal",
    "javascript:alert(1)",
    "http://[invalid",
  ];

  for (const redirect of redirects) {
    const actionURL = "http://localhost:3000/save";
    const form = new FakeElement("form", null);
    form.setAttribute("action", actionURL);
    form.setAttribute("method", "post");
    form.setAttribute("data-gosx-form", "");
    const env = createContext({
      elements: [form],
      fetchRoutes: {
        [actionURL]: { text: JSON.stringify({ ok: true, redirect }), url: actionURL },
      },
    });
    const hardNavigations: [method: string, url: string][] = [];
    env.context.location.assign = function(url: string) { hardNavigations.push(["assign", String(url)]); };
    env.context.location.replace = function(url: string) { hardNavigations.push(["replace", String(url)]); };

    runScript(navigationSource, env.context, "navigation_runtime.js");
    env.document.eventListeners.get("submit")![0]({
      type: "submit",
      target: form,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    });
    await flushAsyncWork();

    assert.deepEqual(env.fetchCalls.map((call) => call.url), [actionURL], redirect);
    assert.equal(form.requestSubmitCalls.length, 0, redirect);
    assert.equal(form.submitCalls.length, 0, redirect);
    assert.deepEqual(hardNavigations, [], redirect);
  }
});

test("action POST transport failure does not resubmit natively after dispatch", async () => {
  const actionURL = "http://localhost:3000/save";
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const submitter = new FakeElement("button", null);
  form.appendChild(submitter);
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]() { throw new Error("action transport failed"); },
    },
  });
  const hardNavigations: [method: string, url: string][] = [];
  env.context.location.assign = function(url: string) { hardNavigations.push(["assign", String(url)]); };
  env.context.location.replace = function(url: string) { hardNavigations.push(["replace", String(url)]); };

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.deepEqual(env.fetchCalls.map((call) => call.url), [actionURL]);
  // The rejected request may already have committed server-side, so no
  // native resubmission may apply the action a second time.
  assert.equal(form.requestSubmitCalls.length, 0);
  assert.equal(form.submitCalls.length, 0);
  assert.deepEqual(hardNavigations, []);
});

test("navigation runtime exposes programmatic managed action submission", async () => {
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-main", "");
  main.setAttribute("data-gosx-csrf-token", "root-token");

  const env = createContext<unknown, FakeFormData>({
    elements: [main],
    fetchRoutes: {
      "http://localhost:3000/play/__actions/pilot": {
        text: '{"ok":true}',
        url: "http://localhost:3000/play/__actions/pilot",
      },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(typeof env.context.__gosx_submit_action, "function");
  assert.equal(typeof env.context.__gosx_page_nav.submitAction, "function");

  const form = env.context.__gosx_submit_action("/play/__actions/pilot", {
    unitId: "robot-1",
    mode: "manual",
  }, { root: main, keepForm: true });
  await form.__gosxSubmitPromise;

  assert.equal(form.parentNode, main);
  assert.equal(form.getAttribute("action"), "/play/__actions/pilot");
  assert.equal(form.getAttribute("method"), "post");
  assert.equal(form.getAttribute("data-gosx-form"), "");
  assert.equal(form.getAttribute("data-gosx-form-state"), "success");
  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/play/__actions/pilot");
  assert.equal(env.fetchCalls[0].init.method, "POST");
  assert.equal(env.fetchCalls[0].init.headers!["X-CSRF-Token"], "root-token");
  assert.deepEqual(env.fetchCalls[0].init.body!.values, [
    ["unitId", "robot-1"],
    ["mode", "manual"],
    ["csrf_token", "root-token"],
  ]);
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:form:result");
});

// Pins the field report behind gosx#187: the managed-form fetch submission
// must carry an uploaded file straight through, since serializeForm() in
// navigation.ts builds FormData from the live form element (new
// FormData(form)) and passes that FormData object as the fetch body with no
// intermediate stringification. A regression that read only text inputs, or
// that stringified a File before sending it, must fail this test.
test("managed form submission carries a selected file straight through to fetch", async () => {
  const actionURL = "http://localhost:3000/team/__actions/avatar";
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");

  const nameField = new FakeElement("input", null);
  nameField.setAttribute("name", "teamName");
  nameField.value = "Falcons";
  form.appendChild(nameField);

  const fileField = new FakeElement("input", null);
  fileField.setAttribute("type", "file");
  fileField.setAttribute("name", "avatar");
  const avatar = new FakeFile("avatar.png", "image/png", 2048);
  fileField.files = [avatar];
  form.appendChild(fileField);

  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]: { text: '{"ok":true}', url: actionURL },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() {},
  });
  await flushAsyncWork();

  assert.equal(env.fetchCalls.length, 1);
  assert.equal(env.fetchCalls[0].url, actionURL);

  const body = env.fetchCalls[0].init.body;
  assert.ok(
    body instanceof FakeFormData,
    "the managed form submission must send FormData as the fetch body",
  );
  assert.deepEqual(body.values, [
    ["teamName", "Falcons"],
    ["avatar", avatar],
  ]);

  const uploaded = body.get("avatar") as FakeFile;
  assert.equal(uploaded, avatar, "the file entry must remain the File object, not a stringified copy");
  assert.equal(uploaded.name, "avatar.png");
  assert.equal(uploaded.type, "image/png");
  assert.equal(uploaded.size, 2048);
});

test("managed forms suppress duplicate submissions until their request settles", async () => {
  const actionURL = "http://localhost:3000/save-once";
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const status = new FakeElement("p", null);
  status.setAttribute("class", "form-status");
  form.appendChild(status);
  let resolveFirst!: (reply: FetchReply) => void;
  let calls = 0;
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => { resolveFirst = resolve; });
        }
        return { text: '{"ok":true,"message":"Saved again."}', url: actionURL };
      },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  const submit = env.document.eventListeners.get("submit")![0];
  const event = () => ({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  const firstEvent = event();
  const duplicateEvent = event();

  submit(firstEvent);
  submit(duplicateEvent);
  await Promise.resolve();
  assert.equal(firstEvent.defaultPrevented, true);
  assert.equal(duplicateEvent.defaultPrevented, true);
  assert.equal(calls, 1);
  assert.equal(form.getAttribute("data-gosx-form-state"), "pending");

  resolveFirst({ text: '{"ok":true,"message":"Saved once."}', url: actionURL });
  await flushAsyncWork();
  assert.equal(calls, 1);
  assert.equal(status.textContent, "Saved once.");
  assert.equal(form.getAttribute("data-gosx-form-state"), "success");
  assert.equal(form.requestSubmitCalls.length, 0);
  assert.equal(form.submitCalls.length, 0);

  submit(event());
  await flushAsyncWork();
  assert.equal(calls, 2, "the guard clears after settlement");
  assert.equal(status.textContent, "Saved again.");
});

test("programmatic hidden action forms ignore duplicate submit events while pending", async () => {
  const actionURL = "http://localhost:3000/play/__actions/once";
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-main", "");
  let resolveAction!: (reply: FetchReply) => void;
  let calls = 0;
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [actionURL]: () => {
        calls += 1;
        return new Promise((resolve) => { resolveAction = resolve; });
      },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  const form = env.context.__gosx_submit_action(actionURL, { id: "one" }, {
    root: main,
    keepForm: true,
  });
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await Promise.resolve();

  assert.equal(form.hidden, true);
  assert.equal(calls, 1);
  resolveAction({ text: '{"ok":true}', url: actionURL });
  await form.__gosxSubmitPromise;
  assert.equal(calls, 1);
  assert.equal(form.getAttribute("data-gosx-form-state"), "success");
});

test("managed action results clear stale form errors and project success locally", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/profile");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");
  const name = new FakeElement("input", null);
  name.setAttribute("name", "name");
  name.setAttribute("aria-invalid", "true");
  name.setAttribute("aria-describedby", "name-error");
  const error = new FakeElement("p", null);
  error.id = "name-error";
  error.setAttribute("class", "form-error");
  error.textContent = "Stale error";
  const status = new FakeElement("p", null);
  status.setAttribute("class", "action-message");
  status.textContent = "Old status";
  form.appendChild(name);
  form.appendChild(error);
  form.appendChild(status);

  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/profile": {
        text: '{"ok":true,"message":"Profile saved."}',
        url: "http://localhost:3000/profile",
      },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(form.getAttribute("data-gosx-form-state"), "success");
  assert.equal(name.hasAttribute("aria-invalid"), false);
  assert.equal(error.textContent, "");
  assert.equal(status.textContent, "Profile saved.");
  assert.equal(env.document.querySelector("[data-gosx-announcer]").textContent, "Profile saved.");
});

test("managed validation projects described field errors, focuses first invalid, and respects reduced motion", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/register");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const sessionID = new FakeElement("input", null);
  sessionID.setAttribute("type", "hidden");
  sessionID.setAttribute("name", "session_id");
  sessionID.setAttribute("aria-describedby", "session-error");
  const sessionError = new FakeElement("p", null);
  sessionError.id = "session-error";
  sessionError.setAttribute("class", "form-error");
  const disabled = new FakeElement("input", null);
  disabled.setAttribute("name", "locked");
  disabled.setAttribute("disabled", "");
  disabled.setAttribute("aria-describedby", "locked-error");
  const disabledError = new FakeElement("p", null);
  disabledError.id = "locked-error";
  disabledError.setAttribute("class", "form-error");
  const hiddenGroup = new FakeElement("div", null);
  hiddenGroup.setAttribute("hidden", "");
  const hiddenChild = new FakeElement("input", null);
  hiddenChild.setAttribute("name", "hidden_child");
  hiddenChild.setAttribute("aria-describedby", "hidden-child-error");
  const hiddenChildError = new FakeElement("p", null);
  hiddenChildError.id = "hidden-child-error";
  hiddenChildError.setAttribute("class", "form-error");
  hiddenGroup.appendChild(hiddenChild);
  hiddenGroup.appendChild(hiddenChildError);
  const email = new FakeElement("input", null);
  email.setAttribute("name", "email");
  email.setAttribute("aria-describedby", "email-error email-help");
  const emailError = new FakeElement("p", null);
  emailError.id = "email-error";
  emailError.setAttribute("class", "form-error");
  const phone = new FakeElement("input", null);
  phone.setAttribute("name", "phone");
  phone.setAttribute("aria-invalid", "true");
  phone.setAttribute("aria-describedby", "phone-error");
  const phoneError = new FakeElement("p", null);
  phoneError.id = "phone-error";
  phoneError.setAttribute("class", "form-error");
  phoneError.textContent = "Stale phone error";
  const status = new FakeElement("p", null);
  status.setAttribute("class", "form-status");
  form.appendChild(sessionID);
  form.appendChild(sessionError);
  form.appendChild(disabled);
  form.appendChild(disabledError);
  form.appendChild(hiddenGroup);
  form.appendChild(email);
  form.appendChild(emailError);
  form.appendChild(phone);
  form.appendChild(phoneError);
  form.appendChild(status);

  const env = createContext({
    elements: [form],
    prefersReducedMotion: true,
    fetchRoutes: {
      "http://localhost:3000/register": {
        ok: false,
        status: 422,
        text: '{"ok":false,"message":"Check the highlighted fields.","fieldErrors":{"session_id":"Missing session.","locked":"Locked.","hidden_child":"Hidden.","email":"Use a valid email."}}',
        url: "http://localhost:3000/register",
      },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(form.getAttribute("data-gosx-form-state"), "error");
  assert.equal(sessionID.getAttribute("aria-invalid"), "true");
  assert.equal(sessionError.textContent, "Missing session.");
  assert.equal(sessionID.focusCalls.length, 0);
  assert.equal(disabled.focusCalls.length, 0);
  assert.equal(hiddenChild.focusCalls.length, 0);
  assert.equal(email.getAttribute("aria-invalid"), "true");
  assert.equal(emailError.textContent, "Use a valid email.");
  assert.equal(phone.hasAttribute("aria-invalid"), false);
  assert.equal(phoneError.textContent, "");
  assert.equal(status.textContent, "Check the highlighted fields.");
  assert.equal(env.document.activeElement, email);
  assert.equal(email.scrollIntoViewCalls.length, 1);
  assert.equal(email.scrollIntoViewCalls[0][0].behavior, "auto");
  assert.equal(email.scrollIntoViewCalls[0][0].block, "center");
});

test("managed validation focuses invalid controls in form DOM order", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/focus-order");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const first = new FakeElement("input", null);
  first.setAttribute("name", "first");
  const firstError = new FakeElement("p", null);
  firstError.setAttribute("class", "form-error");
  firstError.setAttribute("data-gosx-field-error", "first");
  const second = new FakeElement("input", null);
  second.setAttribute("name", "second");
  const secondError = new FakeElement("p", null);
  secondError.setAttribute("class", "form-error");
  secondError.setAttribute("data-gosx-field-error", "second");
  form.appendChild(first);
  form.appendChild(firstError);
  form.appendChild(second);
  form.appendChild(secondError);
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/focus-order": {
        ok: false,
        status: 422,
        text: '{"ok":false,"fieldErrors":{"second":"Second error.","first":"First error."}}',
        url: "http://localhost:3000/focus-order",
      },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(first.getAttribute("aria-invalid"), "true");
  assert.equal(second.getAttribute("aria-invalid"), "true");
  assert.equal(env.document.activeElement, first);
  assert.equal(first.focusCalls.length, 1);
  assert.equal(second.focusCalls.length, 0);
});

test("managed validation removes only framework-added error descriptions between results", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/reuse-error");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const first = new FakeElement("input", null);
  first.setAttribute("name", "first");
  first.setAttribute("aria-describedby", "first-help");
  const help = new FakeElement("p", null);
  help.id = "first-help";
  const second = new FakeElement("input", null);
  second.setAttribute("name", "second");
  const reusedError = new FakeElement("p", null);
  reusedError.setAttribute("class", "form-error");
  form.appendChild(first);
  form.appendChild(help);
  form.appendChild(second);
  form.appendChild(reusedError);
  let calls = 0;
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/reuse-error": () => {
        calls += 1;
        return {
          ok: false,
          status: 422,
          text: calls === 1
            ? '{"ok":false,"fieldErrors":{"first":"First error."}}'
            : '{"ok":false,"fieldErrors":{"second":"Second error."}}',
          url: "http://localhost:3000/reuse-error",
        };
      },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");
  const submit = env.document.eventListeners.get("submit")![0];
  const submitForm = () => submit({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  submitForm();
  await flushAsyncWork();
  const errorID = reusedError.id;
  assert.match(errorID, /^gosx-form-error-/);
  assert.equal(first.getAttribute("aria-describedby"), "first-help " + errorID);
  assert.equal(second.hasAttribute("aria-describedby"), false);

  submitForm();
  await flushAsyncWork();
  assert.equal(first.getAttribute("aria-describedby"), "first-help");
  assert.equal(first.hasAttribute("aria-invalid"), false);
  assert.equal(second.getAttribute("aria-describedby"), errorID);
  assert.equal(second.getAttribute("aria-invalid"), "true");
  assert.equal(reusedError.textContent, "Second error.");
});

test("managed validation marks and describes every radio in a field group", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/preferences");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const compact = new FakeElement("input", null);
  compact.setAttribute("type", "radio");
  compact.setAttribute("name", "layout");
  compact.setAttribute("value", "compact");
  const spacious = new FakeElement("input", null);
  spacious.setAttribute("type", "radio");
  spacious.setAttribute("name", "layout");
  spacious.setAttribute("value", "spacious");
  const error = new FakeElement("p", null);
  error.setAttribute("class", "form-error");
  error.setAttribute("data-gosx-field-error", "layout");
  form.appendChild(compact);
  form.appendChild(spacious);
  form.appendChild(error);
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/preferences": {
        ok: false,
        status: 422,
        text: '{"ok":false,"fieldErrors":{"layout":"Choose a layout."}}',
        url: "http://localhost:3000/preferences",
      },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(error.textContent, "Choose a layout.");
  assert.match(error.id, /^gosx-form-error-/);
  for (const radio of [compact, spacious]) {
    assert.equal(radio.getAttribute("aria-invalid"), "true");
    assert.equal(radio.getAttribute("aria-describedby"), error.id);
  }
  assert.equal(env.document.activeElement, compact);
  assert.equal(compact.scrollIntoViewCalls.length, 1);
  assert.equal(spacious.focusCalls.length, 0);
});

test("managed validation skips hidden or disabled first group members when focusing", async () => {
  const scenarios = [
    {
      label: "hidden first",
      slug: "hidden-first",
      configure(control: FakeElement) { control.setAttribute("type", "hidden"); },
    },
    {
      label: "disabled first",
      slug: "disabled-first",
      configure(control: FakeElement) { control.setAttribute("disabled", ""); },
    },
  ];

  for (const scenario of scenarios) {
    const actionURL = "http://localhost:3000/" + scenario.slug;
    const form = new FakeElement("form", null);
    form.setAttribute("action", "/" + scenario.slug);
    form.setAttribute("method", "post");
    form.setAttribute("data-gosx-form", "");
    const first = new FakeElement("input", null);
    first.setAttribute("name", "choice");
    scenario.configure(first);
    const focusable = new FakeElement("input", null);
    focusable.setAttribute("type", "checkbox");
    focusable.setAttribute("name", "choice");
    const error = new FakeElement("p", null);
    error.setAttribute("class", "form-error");
    error.setAttribute("data-gosx-field-error", "choice");
    form.appendChild(first);
    form.appendChild(focusable);
    form.appendChild(error);
    const env = createContext({
      elements: [form],
      fetchRoutes: {
        [actionURL]: {
          ok: false,
          status: 422,
          text: '{"ok":false,"fieldErrors":{"choice":"Choose an option."}}',
          url: actionURL,
        },
      },
    });

    runScript(navigationSource, env.context, "navigation_runtime.js");
    env.document.eventListeners.get("submit")![0]({
      type: "submit",
      target: form,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    });
    await flushAsyncWork();

    assert.equal(first.getAttribute("aria-invalid"), "true", scenario.label);
    assert.equal(focusable.getAttribute("aria-invalid"), "true", scenario.label);
    assert.equal(first.getAttribute("aria-describedby"), error.id, scenario.label);
    assert.equal(focusable.getAttribute("aria-describedby"), error.id, scenario.label);
    assert.equal(first.focusCalls.length, 0, scenario.label);
    assert.equal(env.document.activeElement, focusable, scenario.label);
    assert.equal(focusable.scrollIntoViewCalls.length, 1, scenario.label);
  }
});

test("concurrent managed forms project only into their submitted form", async () => {
  function formFixture(action: string) {
    const form = new FakeElement("form", null);
    form.setAttribute("action", action);
    form.setAttribute("method", "post");
    form.setAttribute("data-gosx-form", "");
    const status = new FakeElement("p", null);
    status.setAttribute("class", "form-status");
    form.appendChild(status);
    return { form, status };
  }
  const first = formFixture("/first");
  const second = formFixture("/second");
  const pending = new Map();
  const env = createContext({
    elements: [first.form, second.form],
    fetchRoutes: {
      "http://localhost:3000/first": () => new Promise((resolve) => pending.set("first", resolve)),
      "http://localhost:3000/second": () => new Promise((resolve) => pending.set("second", resolve)),
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  const submit = env.document.eventListeners.get("submit")![0];
  for (const form of [first.form, second.form]) {
    submit({
      type: "submit",
      target: form,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    });
  }
  await Promise.resolve();
  assert.equal(first.form.getAttribute("data-gosx-form-state"), "pending");
  assert.equal(second.form.getAttribute("data-gosx-form-state"), "pending");

  pending.get("second")({ text: '{"ok":true,"message":"Second saved."}' });
  await flushAsyncWork();
  assert.equal(second.status.textContent, "Second saved.");
  assert.equal(second.form.getAttribute("data-gosx-form-state"), "success");
  assert.equal(first.status.textContent, "");
  assert.equal(first.form.getAttribute("data-gosx-form-state"), "pending");

  pending.get("first")({ text: '{"ok":true,"message":"First saved."}' });
  await flushAsyncWork();
  assert.equal(first.status.textContent, "First saved.");
  assert.equal(first.form.getAttribute("data-gosx-form-state"), "success");
  assert.equal(second.status.textContent, "Second saved.");
});

test("managed validation safely handles malicious and missing field names without crossing form boundaries", async () => {
  const maliciousName = 'email\"] [data-pwned="true';
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/unsafe-name");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const control = new FakeElement("input", null);
  control.setAttribute("name", maliciousName);
  const error = new FakeElement("p", null);
  error.setAttribute("class", "form-error");
  error.setAttribute("data-gosx-field-error", maliciousName);
  form.appendChild(control);
  form.appendChild(error);

  const unrelated = new FakeElement("form", null);
  unrelated.setAttribute("data-gosx-form", "");
  const unrelatedError = new FakeElement("p", null);
  unrelatedError.setAttribute("class", "form-error");
  unrelatedError.textContent = "Keep me";
  unrelated.appendChild(unrelatedError);

  const env = createContext({
    elements: [form, unrelated],
    fetchRoutes: {
      "http://localhost:3000/unsafe-name": {
        ok: false,
        status: 422,
        text: JSON.stringify({
          ok: false,
          message: "Invalid.",
          fieldErrors: { [maliciousName]: "Rejected safely.", missing: "No matching control." },
        }),
        url: "http://localhost:3000/unsafe-name",
      },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(form.getAttribute("data-gosx-form-state"), "error");
  assert.equal(control.getAttribute("aria-invalid"), "true");
  assert.equal(error.textContent, "Rejected safely.");
  assert.match(error.id, /^gosx-form-error-/);
  assert.equal(control.getAttribute("aria-describedby"), error.id);
  assert.equal(unrelatedError.textContent, "Keep me");
  assert.equal(unrelated.getAttribute("data-gosx-form-state"), "idle");
});

test("managed form result projection can be explicitly disabled", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/custom-projection");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");
  form.setAttribute("data-gosx-form-project", "off");
  const status = new FakeElement("p", null);
  status.setAttribute("class", "form-status");
  status.textContent = "Island-owned";
  form.appendChild(status);
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/custom-projection": {
        text: '{"ok":true,"message":"Framework result"}',
        url: "http://localhost:3000/custom-projection",
      },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(form.getAttribute("data-gosx-form-state"), "idle");
  assert.equal(status.textContent, "Island-owned");
  assert.equal(env.document.querySelector("[data-gosx-announcer]"), null);
});

test("managed redirect results become dismissible visible feedback in the destination toast host", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/profile/save");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/profile/save": {
        ok: false,
        status: 303,
        text: '{"ok":true,"message":"Profile saved.","redirect":"/profile"}',
        url: "http://localhost:3000/profile/save",
      },
      "http://localhost:3000/profile": {
        text: "__PROFILE_PAGE__",
        url: "http://localhost:3000/profile",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  installManualTimers(env.context);

  const toastHost = new FakeElement("div", null);
  toastHost.setAttribute("data-gosx-toast-host", "");
  toastHost.setAttribute("aria-live", "polite");
  const main = new FakeElement("main", null);
  main.textContent = "Profile";
  parsedDocs.set("__PROFILE_PAGE__", buildNavigatedDocument({
    title: "Profile",
    bodyNodes: [toastHost, main],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  const liveHost = env.document.querySelector("[data-gosx-toast-host]");
  const toast = liveHost.querySelector("[data-gosx-toast]");
  assert.ok(toast);
  assert.equal(toast.getAttribute("data-gosx-toast-kind"), "success");
  assert.equal(toast.getAttribute("role"), "status");
  assert.equal(toast.querySelector(".gosx-toast__message").textContent, "Profile saved.");
  assert.equal(env.context.location.href, "http://localhost:3000/profile");
  const resultEvent = env.document.dispatchedEvents.find((event) => event.type === "gosx:form:result")!;
  assert.equal(resultEvent.detail!.ok, true, "structured action truth wins over Fetch response.ok for HTTP 303");
  assert.equal(env.document.dispatchedEvents.some((event) => event.type === "gosx:toast:show"), true);

  const dismiss = toast.querySelector("[data-gosx-toast-dismiss]");
  env.document.eventListeners.get("click")!.find((listener) => listener.name === "onClick")!({
    type: "click",
    target: dismiss,
    preventDefault() {},
  });
  assert.equal(liveHost.querySelector("[data-gosx-toast]"), null);
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:toast:dismiss");
});

test("managed action failures remain inline and also surface as persistent alert toasts", async () => {
  const host = new FakeElement("div", null);
  host.setAttribute("data-gosx-toast-host", "");
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/profile/save");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const status = new FakeElement("p", null);
  status.setAttribute("class", "form-status");
  form.appendChild(status);

  const env = createContext({
    elements: [host, form],
    fetchRoutes: {
      "http://localhost:3000/profile/save": {
        ok: false,
        status: 422,
        text: '{"ok":false,"message":"Choose a valid team."}',
      },
    },
  });
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  const toast = host.querySelector("[data-gosx-toast]");
  assert.ok(toast);
  assert.equal(toast.getAttribute("data-gosx-toast-kind"), "error");
  assert.equal(toast.getAttribute("role"), "alert");
  assert.equal(status.textContent, "Choose a valid team.");
  assert.equal(timers.count(), 0, "error feedback must not schedule auto-dismissal");
  assert.equal(host.querySelector("[data-gosx-toast]"), toast);
});

test("managed form result projection skips a form detached while its action is pending", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/detached");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");
  const status = new FakeElement("p", null);
  status.setAttribute("class", "form-status");
  status.textContent = "Keep detached state";
  form.appendChild(status);
  let resolveAction!: (reply: FetchReply) => void;
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/detached": () => new Promise((resolve) => { resolveAction = resolve; }),
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await Promise.resolve();
  form.parentNode!.removeChild(form);
  resolveAction({ text: '{"ok":true,"message":"Do not project."}' });
  await flushAsyncWork();

  assert.equal(form.parentNode, null);
  assert.equal(form.getAttribute("data-gosx-form-state"), "idle");
  assert.equal(status.textContent, "Keep detached state");
  assert.equal(env.document.querySelector("[data-gosx-announcer]"), null);
});

test("navigation runtime intercepts managed GET forms and navigates with query params", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  form.setAttribute("method", "get");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");

  const query = new FakeElement("input", null);
  query.setAttribute("name", "q");
  query.value = "scene labels";
  form.appendChild(query);

  const submitter = new FakeElement("button", null);
  submitter.setAttribute("name", "view");
  submitter.setAttribute("value", "list");
  form.appendChild(submitter);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/search?q=scene+labels&view=list": {
        text: "__SEARCH_DOC__",
        url: "http://localhost:3000/search?q=scene+labels&view=list",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const results = new FakeElement("main", null);
  results.id = "results";
  results.textContent = "results";
  parsedDocs.set("__SEARCH_DOC__", buildNavigatedDocument({
    title: "Search",
    bodyNodes: [results],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(form.getAttribute("data-gosx-form-mode"), "get");
  assert.equal(prevented, true);
  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/search?q=scene+labels&view=list");
  assert.equal(env.fetchCalls[0].init.headers!.Accept, "text/html");
  assert.equal(env.context.location.href, "http://localhost:3000/search?q=scene+labels&view=list");
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:form:navigate");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.method, "GET");
  assert.equal(form.getAttribute("data-gosx-pending"), null);
  assert.equal(form.getAttribute("data-gosx-form-state"), "idle");
});

// gosx#179: data-gosx-managed is the .gsx template shorthand for the full
// managed-form contract. The server expands it into data-gosx-form when it
// can, but a form built by client-side JS (an island's re-render, or
// hand-authored markup) may never pass through that expansion, so the
// runtime must also recognize the shorthand directly at the matching level.
test("navigation runtime intercepts forms carrying only the data-gosx-managed shorthand attribute", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  form.setAttribute("method", "get");
  form.setAttribute("data-gosx-managed", "true");

  const query = new FakeElement("input", null);
  query.setAttribute("name", "q");
  query.value = "shorthand";
  form.appendChild(query);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/search?q=shorthand": {
        text: "__SHORTHAND_DOC__",
        url: "http://localhost:3000/search?q=shorthand",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const results = new FakeElement("main", null);
  results.id = "results";
  results.textContent = "results";
  parsedDocs.set("__SHORTHAND_DOC__", buildNavigatedDocument({
    title: "Search",
    bodyNodes: [results],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter: null,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, true);
  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/search?q=shorthand");
  assert.equal(env.context.location.href, "http://localhost:3000/search?q=shorthand");
});

test("navigation runtime leaves data-gosx-managed=\"false\" forms to native submission", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  form.setAttribute("method", "get");
  form.setAttribute("data-gosx-managed", "false");

  const query = new FakeElement("input", null);
  query.setAttribute("name", "q");
  query.value = "opt-out";
  form.appendChild(query);

  const env = createContext({ elements: [form] });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter: null,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, false);
  assert.equal(env.fetchCalls.length, 0);
});

// gosx#179 F5: managedForms/isManagedFormElement scope the
// data-gosx-managed shorthand branch to <form> elements only, matching
// every server render path (see managedFormAttrs in route/fileprogram.go
// and expandIslandManagedFormAttrs in island/island.go, which both leave
// the shorthand inert on a non-form element). A non-form element carrying
// the shorthand must not be treated as a managed form or gain form-only
// lifecycle attributes from refreshManagedForms.
test("navigation runtime leaves a non-form element carrying data-gosx-managed untouched", async () => {
  const panel = new FakeElement("div", null);
  panel.setAttribute("data-gosx-managed", "true");

  const env = createContext({ elements: [panel] });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(panel.hasAttribute("data-gosx-form-state"), false);
  assert.equal(panel.hasAttribute("data-gosx-form-mode"), false);

  env.document.eventListeners.get("submit")?.[0]?.({
    type: "submit",
    target: panel,
    submitter: null,
    defaultPrevented: false,
    preventDefault() {},
  });
  await flushAsyncWork();

  assert.equal(panel.hasAttribute("data-gosx-form-state"), false);
  assert.equal(panel.hasAttribute("data-gosx-form-mode"), false);
});

// gosx#179 F7: a bare shorthand attribute (`<form data-gosx-managed>`)
// serializes through the DOM as `data-gosx-managed=""`, the same value
// setAttribute(attr, "") produces — this is the case the F3 Go-side fix
// (a trimmed empty string is truthy) mirrors on the browser side, where
// managedFormShorthandTruthy already treated it as truthy.
test("navigation runtime intercepts a bare data-gosx-managed shorthand attribute", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  form.setAttribute("method", "get");
  form.setAttribute("data-gosx-managed", "");

  const query = new FakeElement("input", null);
  query.setAttribute("name", "q");
  query.value = "bare";
  form.appendChild(query);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/search?q=bare": {
        text: "__BARE_DOC__",
        url: "http://localhost:3000/search?q=bare",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const results = new FakeElement("main", null);
  results.id = "results";
  results.textContent = "results";
  parsedDocs.set("__BARE_DOC__", buildNavigatedDocument({
    title: "Search",
    bodyNodes: [results],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter: null,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, true);
  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/search?q=bare");
  assert.equal(env.context.location.href, "http://localhost:3000/search?q=bare");
});

// gosx#179's exact reproduction shape: method="post" plus the shorthand,
// with no data-gosx-form attribute at all. Before the fix this fell back
// to a native full-page POST because the runtime matched FORM_ATTR only.
test("navigation runtime intercepts a POST form carrying only the data-gosx-managed shorthand", async () => {
  const actionURL = "http://localhost:3000/x/__actions/y";
  const form = new FakeElement("form", null);
  form.setAttribute("method", "post");
  form.setAttribute("action", "/x/__actions/y");
  form.setAttribute("data-gosx-managed", "true");

  const query = new FakeElement("input", null);
  query.setAttribute("name", "q");
  query.value = "issue-179";
  form.appendChild(query);

  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]: { text: '{"ok":true}', url: actionURL },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter: null,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, true);
  assert.equal(env.fetchCalls[0].url, actionURL);
  assert.equal(env.fetchCalls[0].init.method, "POST");
  assert.equal(form.getAttribute("data-gosx-form-state"), "success");
});

// gosx#179 F7 + nativeSubmitForm: a form carrying only the data-gosx-managed
// shorthand (never expanded server-side) must also fall back to a clean
// native submission when the managed transport fails. nativeSubmitForm has
// to strip the shorthand — not just FORM_ATTR — before requestSubmit(), or
// isManagedFormElement would re-intercept its own fallback submission; it
// must then restore the exact prior value so the DOM is unchanged afterward.
test("nativeSubmitForm strips and restores the shorthand attribute around a native fallback submission", async () => {
  const actionURL = "http://localhost:3000/save";
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "get");
  form.setAttribute("data-gosx-managed", "true");
  const submitter = new FakeElement("button", null);
  form.appendChild(submitter);
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]() { throw new Error("action transport failed"); },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.deepEqual(env.fetchCalls.map((call) => call.url), [actionURL]);
  assert.equal(form.requestSubmitCalls.length, 1);
  assert.equal(form.requestSubmitCalls[0][0], submitter);
  assert.equal(form.submitCalls.length, 0);
  assert.equal(form.getAttribute("data-gosx-managed"), "true");
});

test("navigation runtime still intercepts an explicit data-gosx-form=\"true\" form", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  form.setAttribute("method", "get");
  form.setAttribute("data-gosx-form", "true");

  const query = new FakeElement("input", null);
  query.setAttribute("name", "q");
  query.value = "explicit";
  form.appendChild(query);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/search?q=explicit": {
        text: "__EXPLICIT_DOC__",
        url: "http://localhost:3000/search?q=explicit",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const results = new FakeElement("main", null);
  results.id = "results";
  results.textContent = "results";
  parsedDocs.set("__EXPLICIT_DOC__", buildNavigatedDocument({
    title: "Search",
    bodyNodes: [results],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter: null,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, true);
  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/search?q=explicit");
  assert.equal(env.context.location.href, "http://localhost:3000/search?q=explicit");
});

test("navigation runtime restores prior managed form lifecycle attrs after submit", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  form.setAttribute("method", "get");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "validating");
  form.setAttribute("data-gosx-pending", "queued");

  const query = new FakeElement("input", null);
  query.setAttribute("name", "q");
  query.value = "scene labels";
  form.appendChild(query);

  const submitter = new FakeElement("button", null);
  submitter.setAttribute("name", "view");
  submitter.setAttribute("value", "list");
  form.appendChild(submitter);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/search?q=scene+labels&view=list": {
        text: "__RESTORE_FORM_DOC__",
        url: "http://localhost:3000/search?q=scene+labels&view=list",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const results = new FakeElement("main", null);
  results.id = "results";
  results.textContent = "results";
  parsedDocs.set("__RESTORE_FORM_DOC__", buildNavigatedDocument({
    title: "Search",
    bodyNodes: [results],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(form.getAttribute("data-gosx-pending"), "queued");
  assert.equal(form.getAttribute("data-gosx-form-state"), "validating");
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:form:navigate");
});

test("navigation runtime honors submitter overrides and falls back with native semantics", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/save");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");

  const title = new FakeElement("input", null);
  title.setAttribute("name", "title");
  title.value = "hello";
  form.appendChild(title);

  const submitter = new FakeElement("button", null);
  submitter.setAttribute("name", "intent");
  submitter.setAttribute("value", "preview");
  submitter.setAttribute("formaction", "/preview");
  submitter.setAttribute("formmethod", "get");
  submitter.formAction = "http://localhost:3000/preview";
  submitter.formMethod = "get";
  form.appendChild(submitter);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/preview?title=hello&intent=preview": {
        text: "__PREVIEW_DOC__",
        url: "http://localhost:3000/preview?title=hello&intent=preview",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const preview = new FakeElement("main", null);
  preview.id = "preview";
  preview.textContent = "preview";
  parsedDocs.set("__PREVIEW_DOC__", buildNavigatedDocument({
    title: "Preview",
    bodyNodes: [preview],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/preview?title=hello&intent=preview");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.method, "GET");

  env.fetchCalls.length = 0;
  submitter.setAttribute("formmethod", "post");
  submitter.setAttribute("formaction", "/missing");
  submitter.formMethod = "post";
  submitter.formAction = "http://localhost:3000/missing";

  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  // The POST to /missing may have dispatched before failing, so it is not
  // resubmitted natively; the form state is restored instead.
  assert.equal(form.requestSubmitCalls.length, 0);
  assert.equal(form.hasAttribute("data-gosx-form"), true);
  assert.equal(form.getAttribute("data-gosx-form-state"), "idle");
});

test("navigation runtime ignores default submitter action property when no override attribute exists", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/save");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");

  const title = new FakeElement("input", null);
  title.setAttribute("name", "title");
  title.value = "hello";
  form.appendChild(title);

  const submitter = new FakeElement("button", null);
  submitter.setAttribute("name", "intent");
  submitter.setAttribute("value", "publish");
  submitter.formAction = "http://localhost:3000/";
  form.appendChild(submitter);

  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/save": {
        text: '{"ok":true,"message":"saved"}',
        url: "http://localhost:3000/save",
      },
    },
  });

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  let prevented = false;
  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, true);
  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/save");
  assert.equal(env.fetchCalls[0].init.method, "POST");
  assert.equal(env.document.dispatchedEvents.at(-1)!.type, "gosx:form:result");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.action, "http://localhost:3000/save");
});

test("navigation runtime honors submitter override attributes without reflected props", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/save");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("data-gosx-form-state", "idle");

  const title = new FakeElement("input", null);
  title.setAttribute("name", "title");
  title.value = "hello";
  form.appendChild(title);

  const submitter = new FakeElement("button", null);
  submitter.setAttribute("name", "intent");
  submitter.setAttribute("value", "preview");
  submitter.setAttribute("formaction", "/preview-attr");
  submitter.setAttribute("formmethod", "get");
  form.appendChild(submitter);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      "http://localhost:3000/preview-attr?title=hello&intent=preview": {
        text: "__PREVIEW_ATTR_DOC__",
        url: "http://localhost:3000/preview-attr?title=hello&intent=preview",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const preview = new FakeElement("main", null);
  preview.id = "preview-attr";
  preview.textContent = "preview";
  parsedDocs.set("__PREVIEW_ATTR_DOC__", buildNavigatedDocument({
    title: "Preview Attr",
    bodyNodes: [preview],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");

  const submitListener = env.document.eventListeners.get("submit")![0];
  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(env.fetchCalls[0].url, "http://localhost:3000/preview-attr?title=hello&intent=preview");
  assert.equal(env.document.dispatchedEvents.at(-1)!.detail!.method, "GET");

  env.fetchCalls.length = 0;
  submitter.setAttribute("formtarget", "_blank");
  let prevented = false;

  submitListener({
    type: "submit",
    target: form,
    submitter,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      this.defaultPrevented = true;
    },
  });
  await flushAsyncWork();

  assert.equal(prevented, false);
  assert.equal(form.requestSubmitCalls.length, 0);
  assert.equal(env.fetchCalls.length, 0);
});

// ---------------------------------------------------------------------
// Declarative countdown (data-gosx-countdown, gosx#178)
// ---------------------------------------------------------------------

test("countdown compact mm:ss rendering advances with a mocked clock and never blanks the element before the first tick", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:02:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.textContent = "2:05"; // the server-rendered initial text
  const env = createContext({ elements: [el] });

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);
  assert.equal(el.textContent, "2:05", "setup must not touch the element before the first tick");

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "2:04");

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "2:03");
});

test("countdown segment form fills only the days/hours/minutes/seconds segments", () => {
  const root = new FakeElement("div", null);
  // 1970-01-02T02:03:04Z is 93784 seconds after the epoch: 1 day, 2 hours,
  // 3 minutes, 4 seconds.
  root.setAttribute("data-gosx-countdown", "1970-01-02T02:03:04Z");
  const days = new FakeElement("b", null);
  days.setAttribute("data-gosx-countdown-segment", "days");
  const hours = new FakeElement("b", null);
  hours.setAttribute("data-gosx-countdown-segment", "hours");
  const minutes = new FakeElement("b", null);
  minutes.setAttribute("data-gosx-countdown-segment", "minutes");
  const seconds = new FakeElement("b", null);
  seconds.setAttribute("data-gosx-countdown-segment", "seconds");
  root.appendChild(days);
  root.appendChild(hours);
  root.appendChild(minutes);
  root.appendChild(seconds);

  const env = createContext({ elements: [root] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  clock.advance(1000);
  timers.runInterval(1000);

  // remainder = 93784 - 1 = 93783s = 1d 02:03:03.
  assert.equal(days.textContent, "01");
  assert.equal(hours.textContent, "02");
  assert.equal(minutes.textContent, "03");
  assert.equal(seconds.textContent, "03");
});

test("countdown segment form leaves non-segment children untouched", () => {
  const root = new FakeElement("div", null);
  root.setAttribute("data-gosx-countdown", "1970-01-01T00:00:10Z");
  const label = new FakeElement("span", null);
  label.setAttribute("class", "label");
  label.textContent = "T-minus";
  const seconds = new FakeElement("b", null);
  seconds.setAttribute("data-gosx-countdown-segment", "seconds");
  seconds.textContent = "10";
  root.appendChild(label);
  root.appendChild(seconds);

  const env = createContext({ elements: [root] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  clock.advance(1000);
  timers.runInterval(1000);

  assert.equal(seconds.textContent, "09");
  assert.equal(label.textContent, "T-minus", "a non-segment sibling must never be touched");
});

test("countdown warn class toggles when the remainder crosses the threshold", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:35Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-warn", "30s:is-warn");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  for (let i = 0; i < 4; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  // remainder = 31s: still above the 30s threshold.
  assert.equal((el.getAttribute("class") || "").split(/\s+/).includes("is-warn"), false);

  clock.advance(1000);
  timers.runInterval(1000);
  // remainder = 30s: at the threshold, the warn class applies.
  assert.equal((el.getAttribute("class") || "").split(/\s+/).includes("is-warn"), true);
});

test("countdown accepts a bare-seconds threshold in a data-gosx-countdown-warn pair", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-warn", "10:is-warn");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  clock.advance(1000);
  timers.runInterval(1000);

  assert.equal((el.getAttribute("class") || "").split(/\s+/).includes("is-warn"), true);
});

test("countdown warn accepts several independent threshold:class tiers, each toggling its own class", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:35Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-warn", "30s:is-warn,10s:is-critical");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  const classes = () => (el.getAttribute("class") || "").split(/\s+/);

  for (let i = 0; i < 5; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  // remainder = 30s: only the 30s tier is active.
  assert.equal(classes().includes("is-warn"), true);
  assert.equal(classes().includes("is-critical"), false);

  for (let i = 0; i < 20; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  // remainder = 10s: both tiers are active at once — they are independent,
  // not mutually exclusive.
  assert.equal(classes().includes("is-warn"), true);
  assert.equal(classes().includes("is-critical"), true);
});

test("an invalid pair anywhere in data-gosx-countdown-warn disables every tier for that countdown", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:35Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  // The second pair has no class token — the whole attribute is disabled,
  // not just that one pair, matching every other countdown attribute's
  // fail-closed handling of a bad value.
  el.setAttribute("data-gosx-countdown-warn", "30s:is-warn,10s:");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  for (let i = 0; i < 5; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  assert.equal((el.getAttribute("class") || "").split(/\s+/).includes("is-warn"), false);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-countdown-warn/);
});

test("countdown clamps a passed remainder to zero and holds \"0:00\"", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:02Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "0:01");

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "0:00");

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "0:00", "a remainder past the target must clamp at zero, never go negative");
});

test("countdown with an invalid instant leaves the server-rendered text untouched", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "not-a-real-instant");
  el.textContent = "SERVER RENDERED TEXT";
  const env = createContext({ elements: [el] });
  const timers = installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(timers.count(), 0, "an invalid instant must not start the shared countdown timer");
  assert.equal(el.textContent, "SERVER RENDERED TEXT");
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-countdown/);
});

test("countdown then=\"revalidate\" fires exactly one revalidation when it first reaches zero", async () => {
  const url = "http://localhost:3000/draft-room";
  const main = new FakeElement("main", null);
  main.id = "draft-room";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  const clockElement = new FakeElement("span", null);
  clockElement.setAttribute("data-gosx-countdown", "1970-01-01T00:00:01Z");
  clockElement.setAttribute("data-gosx-countdown-then", "revalidate");
  main.appendChild(clockElement);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      [url]: { text: "__DRAFT_ROOM_REFRESH__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const freshMain = new FakeElement("main", null);
  freshMain.id = "draft-room";
  freshMain.setAttribute("data-gosx-revalidate-interval", "4s");
  parsedDocs.set("__DRAFT_ROOM_REFRESH__", buildNavigatedDocument({
    title: "Draft room",
    bodyNodes: [freshMain],
  }));

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  // The revalidate-interval timer (4000ms) and the countdown tick (1000ms).
  assert.equal(timers.count(), 2);

  clock.advance(1000);
  // Two 1-second ticks back to back, before the revalidate fetch settles:
  // the countdown must fire its "then" action once, not once per tick.
  timers.runInterval(1000);
  timers.runInterval(1000);
  await flushAsyncWork();

  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    1,
    "the countdown reaching zero fires exactly one revalidation, even across repeated ticks at zero",
  );
});

test("countdown then=\"revalidate\" is a no-op when the page has no revalidate root", async () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:01Z");
  el.setAttribute("data-gosx-countdown-then", "revalidate");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1, "only the countdown timer starts; there is no revalidate root to poll");

  clock.advance(1000);
  timers.runInterval(1000);
  await flushAsyncWork();

  assert.equal(env.fetchCalls.filter((call) => !call.url.endsWith("navigation-countdown.js")).length, 0, "with no revalidate root on the page, then=\"revalidate\" must no-op");
});

test("countdown generation guard stops the shared timer on navigation, and its old elements never update again", async () => {
  const url = "http://localhost:3000/plain-page";
  const el = new FakeElement("span", null);
  el.id = "draft-clock";
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:05:00Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  const parsedDocs = new Map();
  const env = createContext({
    elements: [el],
    fetchRoutes: {
      [url]: { text: "__PLAIN_PAGE__", url },
    },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const plainMain = new FakeElement("main", null);
  plainMain.id = "plain-page";
  parsedDocs.set("__PLAIN_PAGE__", buildNavigatedDocument({
    title: "Plain page",
    bodyNodes: [plainMain],
  }));

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "4:59", "the timer must be running before navigation");

  assert.equal(await env.context.__gosx.navigation.navigate(url, { replace: false }), true);
  await flushAsyncWork();

  assert.equal(timers.count(), 0, "the new page carries no countdown, so the shared timer must be cleared");

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "4:59", "an element from the old page must never update again after navigation");
});

// gosx#178 review finding B1: then="revalidate" used to key its fired state
// by a per-generation flag. setupPageCountdowns rebuilds a fresh record (with
// a fresh, unfired flag) on every rescan, including the rescan a countdown's
// own revalidation triggers — so a re-rendered document that still carries
// the same zeroed countdown (the server has not advanced yet) re-armed and
// re-fired every single tick, forever. The fix keys fired state by the
// countdown's own immutable target instant instead, in a Set that survives
// every rescan.
test("countdown then=\"revalidate\" fires exactly once even when every re-rendered document still carries the same zeroed countdown", async () => {
  const url = "http://localhost:3000/draft-room";
  function draftRoom() {
    const main = new FakeElement("main", null);
    main.id = "draft-room";
    main.setAttribute("data-gosx-revalidate-interval", "4s");
    const clockEl = new FakeElement("span", null);
    clockEl.setAttribute("data-gosx-countdown", "1970-01-01T00:00:01Z");
    clockEl.setAttribute("data-gosx-countdown-then", "revalidate");
    clockEl.setAttribute("data-gosx-countdown-format", "mm:ss");
    main.appendChild(clockEl);
    return main;
  }
  const env = createContext({
    elements: [draftRoom()],
    fetchRoutes: { [url]: { text: "__DRAFT_ROOM_REFRESH__", url } },
    // Every parse returns a FRESH document that still carries the expired
    // countdown — the server has not advanced past it yet.
    parseHTML() {
      return buildNavigatedDocument({ title: "Draft room", bodyNodes: [draftRoom()] });
    },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 2, "the revalidate-interval timer and the countdown tick");

  clock.advance(1000); // countdown now at zero
  for (let i = 0; i < 6; i += 1) {
    timers.runInterval(1000);
    await flushAsyncWork();
    clock.advance(1000);
  }

  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    1,
    "the countdown's target instant has already fired once; every later tick recognizes the same instant and must not re-fire",
  );
});

// gosx#178 review finding B2: a segment name is untrusted, author-controlled
// attribute data. On a plain object literal, "constructor" and "__proto__"
// answer truthy from Object.prototype without ever calling .push, so the old
// `if (segments[name]) segments[name].push(node)` guard threw at boot —
// window.__gosx.navigation never published, and the whole client runtime
// (not just the countdown) was dead for the page.
test("countdown boot survives a segment name that collides with an Object.prototype key", () => {
  const root = new FakeElement("div", null);
  root.setAttribute("data-gosx-countdown", "1970-01-01T00:05:00Z");
  const seg = new FakeElement("b", null);
  seg.setAttribute("data-gosx-countdown-segment", "constructor");
  root.appendChild(seg);
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/other");
  link.setAttribute("data-gosx-link", "");
  const env = createContext({ elements: [root, link] });
  installManualClock(env.context, 0);
  installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(typeof env.context.__gosx.navigation, "object", "the navigation runtime must still publish");
  assert.equal(typeof env.context.__gosx.navigation.navigate, "function");
  assert.ok(env.context.document.eventListeners.get("click").some((listener: { name: string }) => listener.name === "onCueToggleClick"));
});

test("countdown boot survives a \"__proto__\" segment name", () => {
  const root = new FakeElement("div", null);
  root.setAttribute("data-gosx-countdown", "1970-01-01T00:05:00Z");
  const seg = new FakeElement("b", null);
  seg.setAttribute("data-gosx-countdown-segment", "__proto__");
  root.appendChild(seg);
  const env = createContext({ elements: [root] });
  installManualClock(env.context, 0);
  installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(typeof env.context.__gosx.navigation.navigate, "function");
});

// An unknown name that does NOT collide with Object.prototype is the other
// half of gosx#178 review finding B2's requested coverage: it must be
// silently ignored (not rendered into, no crash, no console noise) exactly
// like a prototype-colliding name, just for the ordinary "not one of the
// four supported names" reason rather than the prototype-collision hazard.
test("countdown ignores a segment name outside the four supported names", () => {
  const root = new FakeElement("div", null);
  root.setAttribute("data-gosx-countdown", "1970-01-01T00:05:00Z");
  const weeks = new FakeElement("b", null);
  weeks.setAttribute("data-gosx-countdown-segment", "weeks");
  weeks.textContent = "SERVER";
  root.appendChild(weeks);
  const env = createContext({ elements: [root] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");
  clock.advance(1000);
  timers.runInterval(1000);

  assert.equal(weeks.textContent, "SERVER", "an unrecognized segment name must never be written into");
});

// gosx#178 review finding M3: then="revalidate" used to skip the periodic
// poll's own three guards (document hidden, a form control focused, a
// navigation or form submission already in flight) entirely — a countdown
// could yank text out from under a typing user the periodic poll would never
// have touched. The fix applies the same guards and retries on the next tick.
test("countdown then=\"revalidate\" retries on the next tick while a text input is focused, and fires once it blurs", async () => {
  const url = "http://localhost:3000/draft-room";
  const main = new FakeElement("main", null);
  main.id = "draft-room";
  main.setAttribute("data-gosx-revalidate-interval", "4s");
  const clockElement = new FakeElement("span", null);
  clockElement.setAttribute("data-gosx-countdown", "1970-01-01T00:00:01Z");
  clockElement.setAttribute("data-gosx-countdown-then", "revalidate");
  const input = new FakeElement("input", null);
  main.appendChild(clockElement);
  main.appendChild(input);

  const parsedDocs = new Map();
  const env = createContext({
    elements: [main],
    fetchRoutes: { [url]: { text: "__DRAFT_ROOM_REFRESH__", url } },
    parseHTML(html) { return parsedDocs.get(html); },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  const freshMain = new FakeElement("main", null);
  freshMain.id = "draft-room";
  freshMain.setAttribute("data-gosx-revalidate-interval", "4s");
  parsedDocs.set("__DRAFT_ROOM_REFRESH__", buildNavigatedDocument({
    title: "Draft room",
    bodyNodes: [freshMain],
  }));

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  env.context.document.activeElement = input;

  clock.advance(1000);
  timers.runInterval(1000); // the countdown reaches zero, but the input is focused
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    0,
    "a focused text input must block the countdown's revalidation, same as the periodic poll",
  );
  assert.equal(timers.count(), 2, "the countdown timer must still be running to retry next tick");

  env.context.document.activeElement = null;
  clock.advance(1000);
  timers.runInterval(1000); // no longer blocked
  await flushAsyncWork();
  assert.equal(
    env.fetchCalls.filter((call) => call.url === url).length,
    1,
    "once the input blurs, the next tick fires the retried revalidation",
  );
});

// gosx#178 review finding M5: the runtime's own acceptance set must match
// what `gosx check` and Go's time.Parse(time.RFC3339, ...) accept, or a
// dynamic value that check-time validation cannot see can roll a
// calendar-invalid date over into the next month at run time instead of
// failing inert.
test("countdown rejects a calendar-invalid day for its month", () => {
  for (const bad of ["2026-02-30T00:00:00Z", "2026-04-31T00:00:00Z", "2026-02-29T00:00:00Z"]) {
    const el = new FakeElement("span", null);
    el.setAttribute("data-gosx-countdown", bad);
    el.textContent = "SERVER";
    const env = createContext({ elements: [el] });
    const timers = installManualTimers(env.context);
    runScript(navigationSource, env.context, "navigation_runtime.js");
    assert.equal(timers.count(), 0, bad + " must not start the countdown timer");
    assert.equal(el.textContent, "SERVER", bad + " must leave the element untouched");
  }
});

test("countdown accepts February 29 on a leap year and rejects it on a non-leap year", () => {
  const leap = new FakeElement("span", null);
  leap.setAttribute("data-gosx-countdown", "2024-02-29T00:00:00Z");
  leap.setAttribute("data-gosx-countdown-format", "mm:ss");
  const nonLeap = new FakeElement("span", null);
  nonLeap.setAttribute("data-gosx-countdown", "2026-02-29T00:00:00Z");
  nonLeap.textContent = "SERVER";
  const env = createContext({ elements: [leap, nonLeap] });
  const timers = installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(timers.count(), 1, "only the valid leap-year instant starts the shared timer");
  assert.equal(nonLeap.textContent, "SERVER", "2026 is not a leap year, so February 29 must be rejected");
});

test("countdown rejects a zone offset with an out-of-range hour or minute", () => {
  for (const bad of ["2026-08-22T16:00:00+99:99", "2026-08-22T16:00:00-00:99"]) {
    const el = new FakeElement("span", null);
    el.setAttribute("data-gosx-countdown", bad);
    el.textContent = "SERVER";
    const env = createContext({ elements: [el] });
    const timers = installManualTimers(env.context);
    runScript(navigationSource, env.context, "navigation_runtime.js");
    assert.equal(timers.count(), 0, bad);
    assert.equal(el.textContent, "SERVER", bad);
  }
});

// gosx#178 review finding m13: the runtime's instant parser used to accept
// lowercase "t"/"z" and surrounding whitespace that Go's time.Parse rejects.
// Dropping the regex's `i` flag and the value's .trim() makes the two sides
// identically strict instead of the runtime silently accepting a superset.
test("countdown rejects lowercase t/z and surrounding whitespace, matching Go's RFC3339 strictness", () => {
  for (const bad of ["2026-08-22t16:00:00Z", "2026-08-22T16:00:00z", "  2026-08-22T16:00:00Z  "]) {
    const el = new FakeElement("span", null);
    el.setAttribute("data-gosx-countdown", bad);
    el.textContent = "SERVER";
    const env = createContext({ elements: [el] });
    const timers = installManualTimers(env.context);
    runScript(navigationSource, env.context, "navigation_runtime.js");
    assert.equal(timers.count(), 0, bad);
    assert.equal(el.textContent, "SERVER", bad);
  }
});

// gosx#178 review finding m8: a countdown with no then pending never changes
// again once it clamps to zero — render output is frozen and the warn class
// (if any) has already settled. Continuing to tick it every second forever
// only burns cycles for nothing.
test("countdown stops its shared timer once every root is finished with no then pending", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:01Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  assert.equal(timers.count(), 1);

  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(el.textContent, "0:00");
  assert.equal(timers.count(), 0, "the countdown finished with no then pending, so the shared timer must stop");

  clock.advance(1000);
  assert.equal(timers.runInterval(1000), 0, "no interval remains to tick");
  assert.equal(el.textContent, "0:00", "a stopped timer must never write again");
});

// gosx#178 review finding m9: findCountdownSegments used to walk into a
// nested data-gosx-countdown root's own descendants, so an outer root's scan
// could claim a segment element that belongs to an inner, independent
// countdown.
test("countdown segment scan stops at a nested data-gosx-countdown root", () => {
  const outer = new FakeElement("div", null);
  outer.setAttribute("data-gosx-countdown", "1970-01-01T00:00:11Z"); // 11s -> 10s after one tick
  const inner = new FakeElement("div", null);
  inner.setAttribute("data-gosx-countdown", "1970-01-01T00:00:44Z"); // 44s -> 43s after one tick
  const seg = new FakeElement("b", null);
  seg.setAttribute("data-gosx-countdown-segment", "seconds");
  inner.appendChild(seg);
  outer.appendChild(inner);
  const env = createContext({ elements: [outer] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  clock.advance(1000);
  timers.runInterval(1000);

  assert.equal(seg.textContent, "43", "the segment belongs to the inner root, never the outer one");
});

// gosx#178 review nit: setCountdownWarnClass used to rewrite the class
// attribute on every tick, even when the warn threshold had not been
// crossed — collapsing any author whitespace in the attribute for no
// reason. Comparing before writing skips the rewrite entirely until the
// warn state actually changes.
test("countdown warn class write is skipped until the threshold actually crosses, preserving author whitespace", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:35Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-warn", "30s:is-warn");
  el.setAttribute("class", "  pick-clock   big  ");
  const env = createContext({ elements: [el] });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  for (let i = 0; i < 4; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  // remainder = 31s: still above the 30s threshold — the warn state has not
  // changed since setup, so the class attribute must be untouched.
  assert.equal(el.getAttribute("class"), "  pick-clock   big  ", "an unchanged warn state must never rewrite the attribute");

  clock.advance(1000);
  timers.runInterval(1000);
  // remainder = 30s: the threshold crosses, so this tick's write is real.
  assert.equal((el.getAttribute("class") || "").split(/\s+/).includes("is-warn"), true);
});

// ---------------------------------------------------------------------
// Countdown urgency cues (data-gosx-countdown-cue, gosx#213)
// ---------------------------------------------------------------------

test("a countdown cue is silent when no user gesture has primed the shared AudioContext yet", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-cue", "5s:beep");
  const audio = createFakeAudioContextHarness();
  const env = createContext({ elements: [el], AudioContext: audio.AudioContext });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  // No pointerdown/keydown has ever fired, so the shared AudioContext was
  // never constructed — the threshold crossing below must stay silent.
  clock.advance(1000);
  timers.runInterval(1000);

  assert.equal(audio.instances.length, 0, "an unprimed page must never construct the shared AudioContext");
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog(), []);
});

test("a pointerdown gesture primes the shared AudioContext, and the cue plays once the threshold crosses", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-cue", "5s:beep");
  const audio = createFakeAudioContextHarness();
  const env = createContext({ elements: [el], AudioContext: audio.AudioContext });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  env.document.dispatchEvent({ type: "pointerdown" });
  assert.equal(audio.instances.length, 1, "the first pointerdown must construct exactly one shared AudioContext");

  // remainder = 5s at the very first tick: the threshold crosses immediately.
  clock.advance(1000);
  timers.runInterval(1000);

  const log = env.context.__gosx.navigation.debugCueLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].cue, "beep");
  const oscillators = audio.instances[0].oscillators;
  assert.equal(oscillators.length, 1, "\"beep\" schedules exactly one tone");
  assert.equal(oscillators[0].type, "sine");
  assert.equal(oscillators[0].frequency.value, 880);
  assert.equal(oscillators[0].startCalls.length, 1);
  assert.equal(oscillators[0].stopCalls.length, 1);
});

test("a keydown gesture primes the shared AudioContext just like a pointerdown", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-cue", "5s:beep");
  const audio = createFakeAudioContextHarness();
  const env = createContext({ elements: [el], AudioContext: audio.AudioContext });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  env.document.dispatchEvent({ type: "keydown" });
  clock.advance(1000);
  timers.runInterval(1000);

  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["beep"]);
});

test("a \"chime\" cue schedules two tones, a rising fifth, back to back", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-cue", "5s:chime");
  const audio = createFakeAudioContextHarness();
  const env = createContext({ elements: [el], AudioContext: audio.AudioContext });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  env.document.dispatchEvent({ type: "pointerdown" });
  clock.advance(1000);
  timers.runInterval(1000);

  const oscillators = audio.instances[0].oscillators;
  assert.equal(oscillators.length, 2, "\"chime\" schedules two tones");
  assert.equal(oscillators[0].frequency.value, 660);
  assert.equal(oscillators[1].frequency.value, 990);
  assert.ok(oscillators[1].startCalls[0] >= oscillators[0].startCalls[0], "the second note starts no earlier than the first");
});

test("a suspended AudioContext is resumed on the priming gesture, and the cue still plays", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-cue", "5s:beep");
  const audio = createFakeAudioContextHarness({ state: "suspended" });
  const env = createContext({ elements: [el], AudioContext: audio.AudioContext });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  env.document.dispatchEvent({ type: "pointerdown" });
  assert.equal(audio.instances[0].resumeCalls, 1, "priming a suspended context must call resume() once");

  clock.advance(1000);
  timers.runInterval(1000);

  assert.equal(env.context.__gosx.navigation.debugCueLog().length, 1, "a cue attempt still schedules audio on a context resume() has not settled yet");
});

test("countdown cue accepts several independent threshold:cue tiers, each firing once at its own threshold", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:35Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-cue", "30s:chime,10s:beep");
  const audio = createFakeAudioContextHarness();
  const env = createContext({ elements: [el], AudioContext: audio.AudioContext });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.dispatchEvent({ type: "pointerdown" });

  for (let i = 0; i < 5; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  // remainder = 30s: only the "chime" tier has crossed.
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["chime"]);

  for (let i = 0; i < 20; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  // remainder = 10s: the "beep" tier has now also crossed, exactly once.
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["chime", "beep"]);

  for (let i = 0; i < 15; i += 1) {
    clock.advance(1000);
    timers.runInterval(1000);
  }
  // Both tiers stay crossed as the remainder keeps falling to zero — neither
  // must fire a second time.
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["chime", "beep"]);
});

test("a countdown cue does not replay when a revalidation swap rebuilds a fresh state for the same still-elapsed target", async () => {
  const url = "http://localhost:3000/draft-room";
  function draftRoom() {
    const main = new FakeElement("main", null);
    main.id = "draft-room";
    main.setAttribute("data-gosx-revalidate-interval", "4s");
    const clockEl = new FakeElement("span", null);
    clockEl.setAttribute("data-gosx-countdown", "1970-01-01T00:00:01Z");
    clockEl.setAttribute("data-gosx-countdown-format", "mm:ss");
    clockEl.setAttribute("data-gosx-countdown-cue", "1s:beep");
    main.appendChild(clockEl);
    return main;
  }
  const audio = createFakeAudioContextHarness();
  const env = createContext({
    elements: [draftRoom()],
    AudioContext: audio.AudioContext,
    fetchRoutes: { [url]: { text: "__DRAFT_ROOM_REFRESH__", url } },
    // Every parse returns a FRESH document that still carries the same
    // 1-second countdown target — the server has not advanced past it yet.
    parseHTML() {
      return buildNavigatedDocument({ title: "Draft room", bodyNodes: [draftRoom()] });
    },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};

  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.dispatchEvent({ type: "pointerdown" });

  clock.advance(1000); // countdown now at zero; the cue crosses once.
  for (let i = 0; i < 6; i += 1) {
    timers.runInterval(1000);
    await flushAsyncWork();
    clock.advance(1000);
  }

  assert.deepEqual(
    env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue),
    ["beep"],
    "the cue's own threshold key has already fired for this target instant; every later rescan of the same instant must not replay it",
  );
});

test("an unrecognized cue name anywhere in data-gosx-countdown-cue disables every tier for that countdown", () => {
  const el = new FakeElement("span", null);
  el.setAttribute("data-gosx-countdown", "1970-01-01T00:00:05Z");
  el.setAttribute("data-gosx-countdown-format", "mm:ss");
  el.setAttribute("data-gosx-countdown-cue", "5s:klaxon");
  const audio = createFakeAudioContextHarness();
  const env = createContext({ elements: [el], AudioContext: audio.AudioContext });
  const clock = installManualClock(env.context, 0);
  const timers = installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.dispatchEvent({ type: "pointerdown" });

  clock.advance(1000);
  timers.runInterval(1000);

  assert.deepEqual(env.context.__gosx.navigation.debugCueLog(), []);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-countdown-cue/);
});

// ---------------------------------------------------------------------
// Attention watcher (data-gosx-watch, gosx#214)
// ---------------------------------------------------------------------

test("a watch condition already true the first time it is seen fires its effects immediately, re-arms on false, and never replays an unchanged swap", async () => {
  const url = "http://localhost:3000/draft-room";
  let onClockValue = "false";
  function buildDraftRoom() {
    const main = new FakeElement("main", null);
    main.id = "draft-room";
    const panel = new FakeElement("div", null);
    panel.id = "on-clock-panel";
    panel.setAttribute("data-on-clock", onClockValue);
    panel.setAttribute("data-gosx-watch", "data-on-clock=true");
    panel.setAttribute("data-gosx-watch-effect", "class:is-active,class:is-glowing@#side-panel,title,cue:chime");
    panel.setAttribute("data-gosx-watch-title", "It's your pick!");
    const side = new FakeElement("div", null);
    side.id = "side-panel";
    main.appendChild(panel);
    main.appendChild(side);
    return main;
  }
  const audio = createFakeAudioContextHarness();
  const env = createContext({
    elements: [buildDraftRoom()],
    AudioContext: audio.AudioContext,
    fetchRoutes: { [url]: { text: "__DRAFT_ROOM__", url } },
    parseHTML() {
      return buildNavigatedDocument({ title: "Draft Room", bodyNodes: [buildDraftRoom()] });
    },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  env.document.title = "Draft Room";
  // The "title" effect below schedules a real setInterval unless the
  // timers are replaced with this manual double — installed even though
  // this test never advances them, purely so the flash's interval never
  // becomes a live background timer past the end of the test.
  installManualTimers(env.context);

  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.dispatchEvent({ type: "pointerdown" });

  const panelClasses = () => (env.document.getElementById("on-clock-panel")!.getAttribute("class") || "").split(/\s+/);
  const sideClasses = () => (env.document.getElementById("side-panel")!.getAttribute("class") || "").split(/\s+/);

  // Boot: data-on-clock="false" — the condition is false, nothing fires.
  assert.equal(panelClasses().includes("is-active"), false);
  assert.equal(env.document.title, "Draft Room");
  assert.equal(env.context.__gosx.navigation.debugCueLog().length, 0);

  // Swap 1: data-on-clock flips to "true" — the FIRST sighting of an
  // already-true condition, the primary gosx#214 scenario (a revalidation
  // swap that introduces a freshly-true attribute) — fires every effect
  // once.
  onClockValue = "true";
  assert.equal(await env.context.__gosx.navigation.revalidate(), true);
  await flushAsyncWork();

  assert.equal(panelClasses().includes("is-active"), true, "the self class effect must apply");
  assert.equal(sideClasses().includes("is-glowing"), true, "the selector-target class effect must apply");
  assert.equal(env.document.title, "It's your pick!", "the title effect must flash the configured message");
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["chime"]);

  // Swap 2: data-on-clock stays "true" — an unchanged swap must not replay
  // any one-shot effect, even though setupPageWatchers rebuilds a fresh
  // record for a fresh DOM node exactly like swap 1 did.
  assert.equal(await env.context.__gosx.navigation.revalidate(), true);
  await flushAsyncWork();

  assert.equal(panelClasses().includes("is-active"), true, "a level-tied class effect stays applied");
  assert.equal(env.document.title, "It's your pick!", "an unchanged swap must not restart the flash");
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["chime"], "an unchanged swap must not replay the cue");

  // Swap 3: data-on-clock clears to "false" — the true-to-false edge stops
  // the title flash (restoring the ORIGINAL title captured before swap 1)
  // and removes both class effects; no cue fires on this edge.
  onClockValue = "false";
  assert.equal(await env.context.__gosx.navigation.revalidate(), true);
  await flushAsyncWork();

  assert.equal(panelClasses().includes("is-active"), false);
  assert.equal(sideClasses().includes("is-glowing"), false);
  assert.equal(env.document.title, "Draft Room", "the condition clearing must restore the exact original title");
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["chime"]);

  // Swap 4: data-on-clock flips back to "true" — proves the watcher
  // re-armed: every effect fires again, including a second cue.
  onClockValue = "true";
  assert.equal(await env.context.__gosx.navigation.revalidate(), true);
  await flushAsyncWork();

  assert.equal(panelClasses().includes("is-active"), true);
  assert.equal(env.document.title, "It's your pick!");
  assert.deepEqual(env.context.__gosx.navigation.debugCueLog().map((entry: CueLogEntry) => entry.cue), ["chime", "chime"]);
});

test("a title flash stops and restores the original title on window focus, independent of the condition", () => {
  const el = new FakeElement("div", null);
  el.id = "on-clock-panel";
  el.setAttribute("data-on-clock", "true");
  el.setAttribute("data-gosx-watch", "data-on-clock=true");
  el.setAttribute("data-gosx-watch-effect", "title");
  el.setAttribute("data-gosx-watch-title", "It's your pick!");
  const env = createContext({ elements: [el] });
  env.document.title = "Draft Room";
  // See the previous test's own comment: without this, the "title" effect's
  // setInterval is a real, live background timer for the rest of the run.
  installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(env.document.title, "It's your pick!", "an already-true condition fires on the very first evaluation, at boot");

  env.context.dispatchEvent({ type: "focus" });

  assert.equal(env.document.title, "Draft Room", "window focus must restore the original title even while the condition is still true");
});

test("a watch condition can reference another element's attribute or text content by selector", () => {
  const viewer = new FakeElement("div", null);
  viewer.id = "viewer";
  viewer.setAttribute("data-seat-id", "seat-7");
  viewer.textContent = "seat-7";

  const attrWatcher = new FakeElement("div", null);
  attrWatcher.id = "attr-watcher";
  attrWatcher.setAttribute("data-seat", "seat-7");
  attrWatcher.setAttribute("data-gosx-watch", "data-seat=@#viewer[data-seat-id]");
  attrWatcher.setAttribute("data-gosx-watch-effect", "class:matches-seat");

  const textWatcher = new FakeElement("div", null);
  textWatcher.id = "text-watcher";
  textWatcher.setAttribute("data-seat", "seat-7");
  textWatcher.setAttribute("data-gosx-watch", "data-seat=@#viewer");
  textWatcher.setAttribute("data-gosx-watch-effect", "class:matches-seat");

  const mismatchWatcher = new FakeElement("div", null);
  mismatchWatcher.id = "mismatch-watcher";
  mismatchWatcher.setAttribute("data-seat", "seat-9");
  mismatchWatcher.setAttribute("data-gosx-watch", "data-seat=@#viewer[data-seat-id]");
  mismatchWatcher.setAttribute("data-gosx-watch-effect", "class:matches-seat");

  const env = createContext({ elements: [viewer, attrWatcher, textWatcher, mismatchWatcher] });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  const classes = (el: FakeElement) => (el.getAttribute("class") || "").split(/\s+/);
  assert.equal(classes(attrWatcher).includes("matches-seat"), true, "an [attrName] reference compares against the target's attribute");
  assert.equal(classes(textWatcher).includes("matches-seat"), true, "a bare @selector reference compares against the target's trimmed textContent");
  assert.equal(classes(mismatchWatcher).includes("matches-seat"), false, "a non-matching value must never fire");
});

test("an invalid data-gosx-watch value disables the watcher and warns once", () => {
  const el = new FakeElement("div", null);
  el.setAttribute("data-gosx-watch", "no-equals-sign-here");
  el.setAttribute("data-gosx-watch-effect", "class:is-active");
  const env = createContext({ elements: [el] });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal((el.getAttribute("class") || "").split(/\s+/).includes("is-active"), false);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-watch/);
});

test("an unrecognized data-gosx-watch-effect token is dropped on its own; the rest of the list still applies", () => {
  const el = new FakeElement("div", null);
  el.setAttribute("data-on-clock", "true");
  el.setAttribute("data-gosx-watch", "data-on-clock=true");
  el.setAttribute("data-gosx-watch-effect", "class:is-active,cue:klaxon,flash-lights");
  const env = createContext({ elements: [el] });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal((el.getAttribute("class") || "").split(/\s+/).includes("is-active"), true, "a valid token elsewhere in the same list must still apply");
  assert.equal(env.consoleLogs.warn.length, 2, "one warning for the bad cue name, one for the unrecognized token");
});

test("cross-swap transition memory is keyed by id when present; a positional fallback can spuriously replay a cue when watcher order shifts", async () => {
  const url = "http://localhost:3000/draft-room";
  let onClockValue = "false";
  let extraWatcherPresent = false;
  function buildDoc() {
    const main = new FakeElement("main", null);
    main.id = "draft-room";
    if (extraWatcherPresent) {
      // A brand-new watcher, always false, inserted BEFORE the two below —
      // every watcher after it shifts one position to the right.
      const extra = new FakeElement("div", null);
      extra.setAttribute("data-flag", "false");
      extra.setAttribute("data-gosx-watch", "data-flag=true");
      main.appendChild(extra);
    }
    const withId = new FakeElement("div", null);
    withId.id = "stable-watcher";
    withId.setAttribute("data-on-clock", onClockValue);
    withId.setAttribute("data-gosx-watch", "data-on-clock=true");
    withId.setAttribute("data-gosx-watch-effect", "cue:beep");
    main.appendChild(withId);

    const noId = new FakeElement("div", null);
    noId.setAttribute("data-on-clock", onClockValue);
    noId.setAttribute("data-gosx-watch", "data-on-clock=true");
    noId.setAttribute("data-gosx-watch-effect", "cue:beep");
    main.appendChild(noId);
    return main;
  }
  const audio = createFakeAudioContextHarness();
  const env = createContext({
    elements: [buildDoc()],
    AudioContext: audio.AudioContext,
    fetchRoutes: { [url]: { text: "__DRAFT_ROOM__", url } },
    parseHTML() {
      return buildNavigatedDocument({ title: "Draft Room", bodyNodes: [buildDoc()] });
    },
  });
  env.context.location.href = url;
  env.context.__gosx_dispose_page = async function() {};
  env.context.__gosx_bootstrap_page = async function() {};
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.dispatchEvent({ type: "pointerdown" });

  // Both watchers flip false-to-true on this swap: each fires its cue once.
  onClockValue = "true";
  assert.equal(await env.context.__gosx.navigation.revalidate(), true);
  await flushAsyncWork();
  assert.equal(env.context.__gosx.navigation.debugCueLog().length, 2);

  // The swap under test: data-on-clock stays "true" on both watchers —
  // an unchanged condition, which must never replay a cue — but a new,
  // unrelated watcher is inserted before them, shifting the no-id
  // watcher's position in document order.
  extraWatcherPresent = true;
  assert.equal(await env.context.__gosx.navigation.revalidate(), true);
  await flushAsyncWork();

  assert.equal(
    env.context.__gosx.navigation.debugCueLog().length,
    3,
    "the id-keyed watcher's condition never changed (2 total), but the no-id watcher's position shifted to a key with " +
    "no prior memory, so its unchanged condition is spuriously treated as a fresh transition (3 total) — the documented " +
    "cost of the positional fallback; give a watch element a stable id when its position in the document can change",
  );
});

// --- region-bootstrap diagnostic (gosx#227) ---------------------------------

test("window load warns once when data-gosx-region is present but no region runtime ever mounted", () => {
  const region = new FakeElement("div", null);
  region.setAttribute("data-gosx-region", "true");
  region.setAttribute("data-gosx-region-url", "/api/wire/events");
  const env = createContext({ elements: [region] });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.equal(env.consoleLogs.warn.length, 0, "the diagnostic only runs on window load, not at script load");
  env.context.dispatchEvent({ type: "load" });

  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-region/);
  assert.match(env.consoleLogs.warn[0], /EnableBootstrap/);

  // A second `load` (a real browser fires it once, but this proves the
  // check itself is idempotent rather than relying on the listener firing
  // only once) must not warn again — regions.ts still never mounted, so
  // there is nothing new to say.
  env.context.dispatchEvent({ type: "load" });
  assert.equal(env.consoleLogs.warn.length, 1);
});

test("window load never warns when no data-gosx-region element is present", () => {
  const env = createContext({ elements: [] });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.context.dispatchEvent({ type: "load" });

  assert.equal(env.consoleLogs.warn.length, 0);
});

test("window load never warns when the region runtime already mounted before load fired", () => {
  const region = new FakeElement("div", null);
  region.setAttribute("data-gosx-region", "true");
  region.setAttribute("data-gosx-region-url", "/api/wire/events");
  const env = createContext({ elements: [region] });
  // Simulates regions.ts (part of a real bootstrap bundle) having already
  // mounted and installed window.__gosx.regions before window `load` fires —
  // compatibility.ts's own `window.__gosx || (window.__gosx = {})` init
  // preserves this pre-seeded object rather than replacing it.
  env.context.__gosx = { regions: { mount: () => {} } };
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.context.dispatchEvent({ type: "load" });

  assert.equal(env.consoleLogs.warn.length, 0, "a correctly bootstrapped page never warns");
});

test("navigation runtime keeps a managed chunk when only its per-route config attributes change", async () => {
  // Head nodes used to be matched by full outerHTML. A runtime chunk that
  // ships different per-route configuration on the SAME module URL therefore
  // looked like a different script: Scene3D advertises only the sub-feature
  // chunk URLs a route can need, so /products carries no
  // data-gosx-scene3d-compute-url while the galaxy route does. The live node
  // was dropped and the chunk re-fetched and re-executed — observed in
  // production as a second 530 KB download plus "[gosx] engine factory
  // already registered; late override rejected: GoSXScene3D", because the
  // module publishes non-writable globals and registers engine factories and
  // is explicitly not re-entrant (see loadManagedScript).
  //
  // Match managed scripts on module URL, and carry the incoming route's
  // config onto the retained node: Scene3D resolves those sub-feature URLs
  // lazily off the live tag, so a retained node must advertise the NEW
  // route's URLs.
  const parsedDocs = new Map();
  const link = new FakeElement("a", null);
  link.setAttribute("href", "/products");
  link.setAttribute("data-gosx-link", "");
  link.textContent = "Products";

  const env = createContext({
    elements: [link],
    fetchRoutes: {
      "http://localhost:3000/products": {
        text: "__CONFIG_DOC__",
        url: "http://localhost:3000/products",
      },
      "http://localhost:3000/feature-scene3d.js": {
        text: "window.__execs.push('feature-scene3d');",
        url: "http://localhost:3000/feature-scene3d.js",
      },
    },
    parseHTML(html) {
      return parsedDocs.get(html);
    },
  });

  env.context.__execs = [];
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  env.context.__gosx_dispose_page = async function() {};

  // The live document's chunk: already executed by the browser, and
  // advertising the compute sub-chunk this route needs.
  const liveScript = env.document.createElement("script");
  liveScript.setAttribute("data-gosx-script", "feature-scene3d");
  liveScript.setAttribute("src", "/feature-scene3d.js");
  liveScript.setAttribute("data-gosx-script-loaded", "true");
  liveScript.setAttribute("data-gosx-scene3d-webgl-url", "/webgl.js");
  liveScript.setAttribute("data-gosx-scene3d-compute-url", "/compute.js");
  appendManagedHead(env.document, [liveScript]);

  // The next route ships the same module with different configuration: no
  // compute chunk, and a newly needed animation chunk.
  const nextScript = new FakeElement("script", null);
  nextScript.setAttribute("data-gosx-script", "feature-scene3d");
  nextScript.setAttribute("src", "/feature-scene3d.js");
  nextScript.setAttribute("data-gosx-scene3d-webgl-url", "/webgl.js");
  nextScript.setAttribute("data-gosx-scene3d-animation-url", "/animation.js");

  const nextBody = new FakeElement("main", null);
  nextBody.id = "products-page";

  parsedDocs.set("__CONFIG_DOC__", buildNavigatedDocument({
    title: "Products",
    headNodes: [nextScript],
    bodyNodes: [nextBody],
  }));

  runScript(navigationSource, env.context, "navigation_runtime.js");
  // Appending the live chunk above already counts as one fetch in the fake
  // document; only fetches this navigation adds may be attributed to it.
  const fetchesBeforeNavigation = env.fetchCalls.length;
  await env.context.__gosx_page_nav.navigate("http://localhost:3000/products");
  await flushAsyncWork();

  assert.deepEqual(env.context.__execs, [], "the chunk must not execute a second time");
  assert.equal(
    env.fetchCalls
      .slice(fetchesBeforeNavigation)
      .filter((call) => String(call.url).includes("/feature-scene3d.js")).length,
    0,
    "the chunk must not be re-fetched",
  );

  const headScripts = env.document.head.childNodes.filter(
    (node): node is FakeElement => node.tagName === "SCRIPT" && node.getAttribute("src") === "/feature-scene3d.js",
  );
  assert.equal(headScripts.length, 1, "exactly one managed chunk node stays in the head");
  assert.equal(headScripts[0], liveScript, "the already-executed node is retained, not replaced");
  assert.equal(
    headScripts[0].getAttribute("data-gosx-scene3d-animation-url"),
    "/animation.js",
    "the incoming route's new sub-chunk URL must reach the retained node",
  );
  assert.equal(
    headScripts[0].getAttribute("data-gosx-scene3d-compute-url"),
    null,
    "a sub-chunk URL the new route does not advertise must be cleared",
  );
  assert.equal(
    headScripts[0].getAttribute("data-gosx-script-loaded"),
    "true",
    "loader bookkeeping the parsed document never carries must survive the sync",
  );
});

// --- w1-client-host regression tests ---

test("POST dispatch failure surfaces an indeterminate result without native resubmission", async () => {
  const actionURL = "http://localhost:3000/increment";
  let commits = 0;
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const env = createContext({
    elements: [form],
    fetchRoutes: {
      [actionURL]() { commits++; throw new Error("connection closed after commit"); },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  type FailureFields = { telemetry: { method: string } };
  const failures: { operation: string; error: unknown; fields: FailureFields }[] = [];
  env.context.__gosx.reportFailure = function(operation: string, error: unknown, fields: FailureFields) { failures.push({ operation, error, fields }); };

  env.document.eventListeners.get("submit")![0]({
    type: "submit", target: form, submitter: null, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.equal(commits, 1, "the committed action must not be applied twice");
  assert.equal(form.requestSubmitCalls.length, 0);
  assert.equal(form.submitCalls.length, 0);
  assert.ok(failures.length >= 1, "the indeterminate result must be surfaced");
  assert.equal(failures[0].fields.telemetry.method, "POST");
});

test("programmatic submitAction refuses a cross-origin action and withholds the CSRF token", async () => {
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-main", "");
  main.setAttribute("data-gosx-csrf-token", "root-token");
  const env = createContext({
    elements: [main],
    fetchRoutes: {
      "http://localhost:3000/play/__actions/pilot": {
        text: '{"ok":true}',
        url: "http://localhost:3000/play/__actions/pilot",
      },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  assert.throws(
    () => env.context.__gosx_submit_action("https://evil.example/steal", { x: 1 }, { root: main }),
    /cross-origin/,
  );
  assert.equal(env.fetchCalls.filter((call: { url: unknown }) => String(call.url).includes("evil.example")).length, 0);

  const form = env.context.__gosx_submit_action("/play/__actions/pilot", { id: "one" }, { root: main, keepForm: true });
  await form.__gosxSubmitPromise;
  assert.equal(env.fetchCalls[0].init.headers!["X-CSRF-Token"], "root-token");
});

test("submitAction tuple-array fields keep their field names", async () => {
  const main = new FakeElement("main", null);
  main.setAttribute("data-gosx-main", "");
  const env = createContext<unknown, FakeFormData>({
    elements: [main],
    fetchRoutes: {
      "http://localhost:3000/tags": { text: '{"ok":true}', url: "http://localhost:3000/tags" },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  const form = env.context.__gosx_submit_action("/tags", [["tag", "red"], ["tag", "blue"]], { root: main, keepForm: true });
  await form.__gosxSubmitPromise;

  const body = env.fetchCalls[0].init.body!;
  assert.deepEqual(body.getAll("tag"), ["red", "blue"]);
  assert.equal(body.has("0"), false);
  assert.equal(body.has("1"), false);
});

test("managed form serialization keeps a submitter value sharing a control name", async () => {
  const actionURL = "http://localhost:3000/save-intent";
  const form = new FakeElement("form", null);
  form.setAttribute("action", actionURL);
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const hidden = new FakeElement("input", null);
  hidden.setAttribute("type", "hidden");
  hidden.setAttribute("name", "intent");
  hidden.value = "edit";
  form.appendChild(hidden);
  const submitter = new FakeElement("button", null);
  submitter.setAttribute("name", "intent");
  submitter.setAttribute("value", "publish");
  form.appendChild(submitter);

  const env = createContext<unknown, FakeFormData>({
    elements: [form],
    fetchRoutes: {
      [actionURL]: { text: '{"ok":true}', url: actionURL },
    },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");
  env.document.eventListeners.get("submit")![0]({
    type: "submit", target: form, submitter, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  });
  await flushAsyncWork();

  assert.deepEqual(env.fetchCalls[0].init.body!.getAll("intent"), ["edit", "publish"]);
});

test("navigation page cache evicts expired entries when a new page arrives", async () => {
  const urls = {
    a: "http://localhost:3000/cache-a", b: "http://localhost:3000/cache-b",
    c: "http://localhost:3000/cache-c", d: "http://localhost:3000/cache-d",
  };
  const parsedDocs = new Map();
  const routes: Record<string, { text: string; url: string }> = {};
  for (const [key, url] of Object.entries(urls)) {
    routes[url] = { text: "__" + key.toUpperCase() + "__", url };
    const main = new FakeElement("main", null);
    main.id = "page-" + key;
    parsedDocs.set("__" + key.toUpperCase() + "__", buildNavigatedDocument({ title: key, bodyNodes: [main] }));
  }
  const anchor = new FakeElement("a", null);
  anchor.setAttribute("href", "/cache-d");
  anchor.setAttribute("data-gosx-link", "");
  const env = createContext({
    elements: [anchor],
    fetchRoutes: routes,
    parseHTML(html: string) { return parsedDocs.get(html); },
  });
  runScript(navigationSource, env.context, "navigation_runtime.js");

  await env.context.__gosx_page_nav.navigate(urls.a);
  await flushAsyncWork();
  await env.context.__gosx_page_nav.navigate(urls.b);
  await flushAsyncWork();

  const cache = env.context.__gosx_page_cache;
  assert.ok(cache.has(urls.a) && cache.has(urls.b), "pages should be cached");
  for (const entry of cache.values()) entry.__gosxCachedAt = Date.now() - 6 * 60 * 1000;

  await env.context.__gosx_page_nav.navigate(urls.c);
  await flushAsyncWork();
  assert.equal(cache.has(urls.a), false, "expired entry a must be evicted");
  assert.equal(cache.has(urls.b), false, "expired entry b must be evicted");
  assert.equal(cache.has(urls.c), true);

  // In-flight/cache deduplication still applies to a fresh entry.
  const overListener = env.document.eventListeners.get("mouseover")![0];
  overListener({ type: "mouseover", target: anchor });
  await flushAsyncWork();
  overListener({ type: "mouseover", target: anchor });
  await flushAsyncWork();
  assert.equal(env.fetchCalls.filter((call: { url: string }) => call.url === urls.d).length, 1);
});

test("navigation reuse decision honors a changed litSurface", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "lit-root";
  const entry = (width: number) => ({
    id: "lit", component: "FakeLit", kind: "surface", mountId: "lit-root", jsExport: "FakeLit",
    props: {}, litSurface: { width, height: 100 },
  });
  const env = createContext({
    elements: [mount],
    engineFactories: { FakeLit() { return { dispose() {} }; } },
    fetchRoutes: { "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource } },
    manifest: { engines: [entry(320)] },
  });
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  assert.ok(env.context.__gosx.engines.get("lit"), "expected the fake engine to mount");

  const nextDocFor = (width: number) => {
    const el = new FakeElement("script", null);
    el.textContent = JSON.stringify({ engines: [entry(width)] });
    return { getElementById: (id: string) => (id === "gosx-manifest" ? el : null) };
  };
  const changed = await env.context.__gosx_reusable_engines(nextDocFor(640));
  assert.equal(changed.has("lit"), false, "a litSurface change must not reuse the 320-wide handle");
  const same = await env.context.__gosx_reusable_engines(nextDocFor(320));
  assert.equal(same.has("lit"), true, "identical configuration must still reuse");
});

// A fuller bootstrap must replace a smaller one: a soft navigation from a page
// with bootstrap-lite to a page with islands needs the selective runtime.
const documentListenerCount = (env: ReturnType<typeof createContext>, type: string) => (env.document.eventListeners.get(type) || []).length;

function upgradeSite(start: string, options: UpgradeSiteOptions = {}) {
  const origin = "http://localhost:3000";
  const docs = new Map();
  const pages = { "/lite": "lite", "/island": "full", "/island-two": "full" };
  const routes: Record<string, FetchRoute> = {
    [origin + "/bootstrap-runtime.js"]: { text: "window.__fullLoads = (window.__fullLoads || 0) + 1;\n" + bootstrapRuntimeSource },
    [origin + "/bootstrap-lite.js"]: { text: "window.__liteLoads = (window.__liteLoads || 0) + 1;\n" + bootstrapLiteSource },
    [origin + "/gosx/bootstrap-feature-islands.js"]: { text: "window.__gosx_register_bootstrap_feature('islands', function() { return { runtimeReady(manifest) { (window.__hydrated ||= []).push(manifest.islands[0].id); }, disposePage() {} }; });" },
  };
  // The selective runtime asks for its feature by path.
  routes["/gosx/bootstrap-feature-islands.js"] = routes[origin + "/gosx/bootstrap-feature-islands.js"];
  for (const [path, mode] of Object.entries(pages)) routes[origin + path] = { text: path, url: origin + path };
  routes[origin + "/gosx/nav.js"] = { text: "window.__runtimeLoads = (window.__runtimeLoads || 0) + 1;\n" + navigationSource };
  const env = createContext({ ...options, fetchRoutes: routes, parseHTML: (html: string) => docs.get(html)() });
  for (const [path, mode] of Object.entries(pages)) {
    docs.set(path, () => {
      const script = new FakeElement("script", null);
      script.setAttribute("data-gosx-script", "bootstrap");
      script.setAttribute("data-gosx-bootstrap-mode", mode);
      script.setAttribute("src", mode === "full" ? "/bootstrap-runtime.js" : "/bootstrap-lite.js");
      const main = new FakeElement("main", null);
      main.id = path.slice(1) + "-page";
      const body = [main];
      if (mode === "full" && options.hover) body.push(options.hover);
      if (options.extra) body.push(...options.extra(path));
      if (mode === "lite") {
        // The fake DOM keeps the id of a removed node registered, so the lite
        // page carries an empty manifest to replace the island page's.
        const manifest = new FakeElement("script", null);
        manifest.id = "gosx-manifest";
        manifest.setAttribute("type", "application/json");
        manifest.textContent = '{"version":"0.1.0"}';
        body.push(manifest);
      }
      if (mode === "full") {
        const manifest = new FakeElement("script", null);
        manifest.id = "gosx-manifest";
        manifest.setAttribute("type", "application/json");
        manifest.textContent = JSON.stringify({ version: "0.1.0", islands: [{ id: "gosx-island-0", component: "Counter", programRef: "/counter.wasm", programFormat: "aot" }] });
        body.push(manifest);
      }
      return buildNavigatedDocument({ title: path, headNodes: [script], bodyNodes: body });
    });
  }
  return {
    env,
    async go(path: string) {
      assert.equal(await env.context.__gosx.navigation.navigate(origin + path), true);
      await flushAsyncWork();
      await flushAsyncWork();
      assert.ok(env.document.getElementById(path.slice(1) + "-page"), "page swapped in");
    },
    async boot() {
      if (start !== "none") runScript(start === "lite" ? bootstrapLiteSource : bootstrapRuntimeSource, env.context, "initial-bootstrap.js");
      await flushAsyncWork();
      if (!options.loader) return runScript(navigationSource, env.context, "navigation_runtime.js");
      const tag = new FakeElement("script", env.document);
      tag.setAttribute("data-gosx-navigation", "true");
      tag.setAttribute("data-gosx-navigation-runtime-url", "/gosx/nav.js");
      env.document.head.appendChild(tag);
      runScript(fs.readFileSync(path.join(__dirname, "../runtime/host/host-compat.js"), "utf8"), env.context, "host-compat.js");
      runScript(fs.readFileSync(path.join(__dirname, "../runtime/host/navigation-loader.js"), "utf8"), env.context, "navigation-loader.js");
    },
    hydrated: () => Array.from(env.context.__hydrated || []),
    documentListeners: () => ["visibilitychange", "click", "submit", "gosx:navigate", "gosx:ready"]
      .map((type) => [type, documentListenerCount(env, type)]),
  };
}

test("a lite page upgrades to the selective runtime once and hydrates the island page", async () => {
  const site = upgradeSite("lite");
  await site.boot();
  await site.go("/island");
  assert.equal(site.env.context.__fullLoads, 1);
  assert.deepEqual(site.hydrated(), ["gosx-island-0"]);
});

// The lite bundle's motion and audio systems must not outlive it beside the
// full bundle's own.
test("upgrading from lite leaves no more observers than starting full", async () => {
  const live = async (start: "lite" | "full") => {
    const site = upgradeSite(start);
    await site.boot();
    await site.go("/island");
    return site.env.mutationObservers.filter((observer) => observer.targets.size > 0).length;
  };
  assert.equal(await live("lite"), await live("full"));
});

// Sound and motion outlive a page: the full bootstrap takes over what the lite
// one set up instead of starting a second copy of each.
for (const start of ["lite", "full"] as const) {
  test("sound and motion survive the move from a " + start + " page to an island page", async () => {
    const hover = new FakeElement("div", null);
    hover.setAttribute("data-gosx-motion-program", JSON.stringify({ version: 1, id: "card", signals: [{ id: "over", source: { kind: "hover", selector: "#card" } }] }));
    const card = new FakeElement("button", null);
    card.id = "card";
    hover.appendChild(card);
    const site = upgradeSite(start, { hover, AudioContext: createFakeAudioContextHarness({}).AudioContext });
    await site.boot();
    const gosx = () => site.env.context.__gosx;
    gosx().audioMixer.setMuted("master", true);
    await gosx().audio.load("music", "/music.mp3");
    await gosx().audio.play("music", { loop: true });
    const scheduler = gosx().motion.scheduler;
    await site.go("/island");
    assert.equal(gosx().audioMixer.muted("master"), true, "the visitor's mute setting is kept");
    assert.equal(gosx().audio.stop("music"), true, "the page can still stop what is playing");
    assert.equal(gosx().motion.scheduler, scheduler, "one scheduler and one motion engine");
    assert.equal(site.env.document.getElementById("card")!.listeners.get("pointerenter")?.length, 1, "the hover program is attached once");
    const full = upgradeSite("full");
    await full.boot();
    await full.go("/island");
    assert.equal(documentListenerCount(site.env, "gosx:navigate"), documentListenerCount(full.env, "gosx:navigate"));
  });
}

test("back to the lite page and forward again keeps the one full runtime", async () => {
  const site = upgradeSite("lite");
  await site.boot();
  await site.go("/island");
  const afterUpgrade = site.documentListeners();
  await site.go("/lite");
  await site.go("/island-two");
  assert.equal(site.env.context.__fullLoads, 1);
  assert.equal(site.env.context.__liteLoads || 0, 0, "the full runtime serves a lite page");
  assert.deepEqual(site.hydrated(), ["gosx-island-0", "gosx-island-0"]);
  assert.deepEqual(site.documentListeners(), afterUpgrade, "no listener is added twice");
});

test("a full runtime is kept for lite and full pages", async () => {
  const site = upgradeSite("full");
  await site.boot();
  await site.go("/lite");
  await site.go("/island");
  await site.go("/island-two");
  assert.equal(site.env.context.__fullLoads || 0, 0);
  assert.equal(site.env.context.__liteLoads || 0, 0);
  assert.deepEqual(site.hydrated(), ["gosx-island-0", "gosx-island-0"]);
});

test("replacing the lite bootstrap removes its environment and document observers", async () => {
  const count = (site: ReturnType<typeof upgradeSite>) => documentListenerCount(site.env, "visibilitychange") + documentListenerCount(site.env, "gosx:ready");
  const full = upgradeSite("full");
  await full.boot();
  const upgraded = upgradeSite("lite");
  await upgraded.boot();
  await upgraded.go("/island");
  assert.equal(count(upgraded), count(full), "an upgraded page listens like a page that booted full");
});

// A documentation page: the lite bootstrap, and the navigation runtime only
// once the visitor navigates. The bootstrap alone serves its disclosures.
function menu(id: string) {
  const button = new FakeElement("button", null);
  button.id = id + "-button";
  button.setAttribute("data-gosx-disclosure-target", "#" + id);
  const panel = new FakeElement("div", null);
  panel.id = id;
  panel.setAttribute("data-gosx-disclosure", "");
  panel.setAttribute("hidden", "");
  const close = new FakeElement("button", null);
  close.id = id + "-close";
  close.setAttribute("data-gosx-disclosure-close", "#" + id);
  panel.appendChild(close);
  return [button, panel];
}

function press(env: ReturnType<typeof createContext>, id: string) {
  const target = env.document.getElementById(id);
  env.document.dispatchEvent({ type: "click", target, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
  return env.document.getElementById(id.replace(/-(button|close)$/, ""))!.hasAttribute("hidden");
}

test("a disclosure works on a lite page with the loader, before and after the first navigation", async () => {
  const site = upgradeSite("lite", { loader: true, extra: (path: string) => menu("menu-" + path.slice(1)) });
  for (const node of menu("menu-start")) site.env.document.body.appendChild(node);
  await site.boot();
  assert.equal(press(site.env, "menu-start-button"), false, "opens at once");
  assert.equal(press(site.env, "menu-start-close"), true, "and closes");
  assert.equal(site.env.context.__runtimeLoads || 0, 0);
  await site.go("/lite");
  assert.equal(site.env.context.__runtimeLoads, 1);
  assert.equal(press(site.env, "menu-lite-button"), false, "opens on the next page too");
  assert.equal(press(site.env, "menu-lite-close"), true);
});

test("sound and motion survive the upgrade when the loader brought the runtime", async () => {
  const hover = new FakeElement("div", null);
  hover.setAttribute("data-gosx-motion-program", JSON.stringify({ version: 1, id: "card", signals: [{ id: "over", source: { kind: "hover", selector: "#card" } }] }));
  const card = new FakeElement("button", null);
  card.id = "card";
  hover.appendChild(card);
  const site = upgradeSite("lite", { loader: true, hover, AudioContext: createFakeAudioContextHarness({}).AudioContext });
  await site.boot();
  const gosx = () => site.env.context.__gosx;
  gosx().audioMixer.setMuted("master", true);
  await gosx().audio.load("music", "/music.mp3");
  await gosx().audio.play("music", { loop: true });
  const scheduler = gosx().motion.scheduler;
  await site.go("/island");
  assert.equal(site.env.context.__runtimeLoads, 1);
  assert.equal(site.env.context.__fullLoads, 1);
  assert.equal(gosx().audioMixer.muted("master"), true);
  assert.equal(gosx().audio.stop("music"), true);
  assert.equal(gosx().motion.scheduler, scheduler);
  assert.equal(site.env.document.getElementById("card")!.listeners.get("pointerenter")?.length, 1);
});
