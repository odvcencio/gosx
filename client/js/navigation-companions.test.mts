import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNavigatedDocument, createContext, FakeElement, flushAsyncWork,
  hostCompatibilityBundle, createFakeAudioContextHarness, installManualClock,
  installManualTimers, navigationCompanionSources, navigationManagedSource,
  navigationRuntimeMinifiedSource, navigationSource, runScript,
} from "./runtime-test-harness.ts";
import type { RuntimeTestEnv } from "./runtime-test-harness.ts";

type CompanionMode = keyof (typeof navigationCompanionSources)[string];

const base = "http://localhost:3000";
const companionURL = (name: string) => base + "/gosx/assets/runtime/navigation-" + name + ".js";

function marked(tag: string, attributes: Record<string, string>) {
  const node = new FakeElement(tag, null);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function reorderList() {
  const root = marked("ul", { "data-gosx-reorder": "", "data-gosx-reorder-action": "POST /reorder" });
  const handles = ["first", "second"].map((id) => {
    const item = marked("li", { "data-gosx-reorder-item": id });
    const handle = marked("button", { "data-gosx-reorder-handle": "" });
    item.appendChild(handle);
    root.appendChild(item);
    return handle;
  });
  return { root, handles };
}

function transferList() {
  const root = marked("section", { "data-gosx-transfer": "", "data-gosx-transfer-action": "POST /transfer" });
  const handle = marked("button", { "data-gosx-transfer-source": "player" });
  const target = marked("div", { "data-gosx-transfer-target": "slot" });
  root.appendChild(handle);
  root.appendChild(target);
  return { root, handle, target };
}

function gesture(env: RuntimeTestEnv, type: string, target: FakeElement, fields: object = {}) {
  const event: { type: string; target: FakeElement; defaultPrevented?: boolean; preventDefault(): void } = {
    type, target, ...fields,
    preventDefault() { this.defaultPrevented = true; },
  };
  env.document.dispatchEvent(event);
  return event;
}

function delayCompanions(env: RuntimeTestEnv, mode: CompanionMode) {
  const loads = new Map<string, FakeElement[]>();
  env.document.scriptLoader = (src, element) => {
    const pending = loads.get(src) || [];
    pending.push(element);
    loads.set(src, pending);
  };
  return {
    loads,
    finish(name: string, successful = true, url = companionURL(name), source = navigationCompanionSources[name][mode]) {
      const element = loads.get(url)?.at(-1);
      assert.ok(element, "requested " + url);
      if (successful) {
        runScript(source, env.context, url, element);
        element.onload!();
      } else {
        element.onerror!();
      }
    },
  };
}

for (const mode of ["readable", "emitted"] as const) {
  function boot(env: RuntimeTestEnv) {
    if (mode === "emitted") {
      runScript(hostCompatibilityBundle, env.context, "host-compat.js");
      runScript(navigationManagedSource, env.context, "navigation-managed.js");
    } else {
      runScript(navigationSource, env.context, "navigation.ts");
    }
  }

  test(mode + " navigation defers optional requests and replays delayed keyboard and pointer input", async () => {
    const env = createContext<unknown, URLSearchParams>({
      elements: [marked("a", { href: "/next" })],
      hostCompatibility: false,
      fetchRoutes: { [base + "/reorder"]: { text: "{}" }, [base + "/transfer"]: { text: "{}" } },
    });
    installManualTimers(env.context);
    const loader = delayCompanions(env, mode);
    boot(env);
    assert.equal(loader.loads.size, 0);
    assert.equal(env.context.__gosx.reorder.targetIndexForPointer(12, [{ top: 0, height: 10 }]), 1);
    assert.deepEqual(Array.from(env.context.__gosx.transfer.eligibleTargets(env.document.body)), []);

    const reorder = reorderList();
    env.document.body.appendChild(reorder.root);
    for (const key of [" ", "ArrowDown", " "]) {
      assert.equal(gesture(env, "keydown", reorder.handles[0], { key }).defaultPrevented, true);
    }
    assert.equal(loader.loads.get(companionURL("reorder"))!.length, 1);
    loader.finish("reorder");
    await flushAsyncWork();
    assert.equal(reorder.root.children[1], reorder.handles[0].parentNode);
    const reorderPOST = env.fetchCalls.find((call) => call.init.method === "POST")!;
    assert.equal(new URLSearchParams(reorderPOST.init.body).get("index"), "1");

    const transfer = transferList();
    transfer.target.getBoundingClientRect = () => ({ left: 50, right: 100, top: 50, bottom: 100 });
    env.document.body.appendChild(transfer.root);
    gesture(env, "gosx:region:after", transfer.root);
    const pointer = { pointerId: 7, pointerType: "mouse", button: 0, clientX: 0, clientY: 0 };
    assert.equal(gesture(env, "pointerdown", transfer.handle, pointer).defaultPrevented, true);
    gesture(env, "pointermove", transfer.handle, { ...pointer, clientX: 70, clientY: 70 });
    gesture(env, "pointerup", transfer.handle, { ...pointer, clientX: 70, clientY: 70 });
    loader.finish("transfer");
    await flushAsyncWork();
    const transferPOST = env.fetchCalls.find((call) => call.url === base + "/transfer")!;
    const fields = transferPOST.init.body!;
    assert.equal(fields.get("player_id"), "player");
    assert.equal(fields.get("slot"), "slot");
    assert.equal(loader.loads.get(companionURL("transfer"))!.length, 1);
  });

  test(mode + " navigation retries a failed load and abandons delayed input when the document changes", async () => {
    const outgoing = reorderList();
    const destination = marked("main", { id: "destination" });
    const env = createContext({
      elements: [outgoing.root],
      hostCompatibility: false,
      fetchRoutes: { [base + "/next"]: { text: "next" } },
      parseHTML: () => buildNavigatedDocument({ title: "Next", bodyNodes: [destination] }),
    });
    const loader = delayCompanions(env, mode);
    boot(env);
    gesture(env, "keydown", outgoing.handles[0], { key: " " });
    loader.finish("reorder", false);
    await flushAsyncWork();
    gesture(env, "keydown", outgoing.handles[0], { key: " " });
    assert.equal(loader.loads.get(companionURL("reorder"))!.length, 2);
    await env.context.__gosx.navigation.navigate("/next");
    loader.finish("reorder");
    assert.equal(outgoing.handles[0].hasAttribute("tabindex"), false);
    assert.ok(env.document.getElementById("destination"));
    const added = reorderList();
    env.document.body.appendChild(added.root);
    gesture(env, "gosx:region:after", added.root);
    assert.equal(added.handles[0].getAttribute("tabindex"), "0");
    assert.equal(loader.loads.get(companionURL("reorder"))!.length, 2);
    assert.equal(env.fetchCalls.filter((call) => call.init.method === "POST").length, 0);
  });

  test(mode + " navigation retargets before loading and primes audio in the first gesture", async () => {
    const cueAudio = createFakeAudioContextHarness();
    const countdown = marked("span", {
      "data-gosx-countdown": "2026-01-01T00:00:10Z",
      "data-gosx-countdown-format": "mm:ss",
      "data-gosx-countdown-cue": "3:beep",
    });
    const mute = marked("button", { "data-gosx-cue-toggle": "" });
    const env = createContext({ elements: [mute], hostCompatibility: false, AudioContext: cueAudio.AudioContext });
    const loader = delayCompanions(env, mode);
    const clock = installManualClock(env.context, Date.parse("2026-01-01T00:00:00Z"));
    const timers = installManualTimers(env.context);
    boot(env);
    env.context.__gosx.cues.mute();
    assert.equal(env.context.__gosx.cues.muted(), true);
    assert.equal(loader.loads.size, 0);
    env.context.__gosx.cues.unmute();
    env.document.body.appendChild(countdown);
    gesture(env, "gosx:region:after", countdown);
    assert.equal(env.context.__gosx.countdown.retarget(countdown, "2026-01-01T00:00:04Z"), true);
    gesture(env, "pointerdown", mute, { pointerId: 1 });
    assert.equal(cueAudio.instances.length, 1);
    loader.finish("cues");
    loader.finish("countdown");
    gesture(env, "gosx:region:after", countdown);
    clock.advance(1000);
    timers.runInterval(1000);
    assert.equal(countdown.textContent, "0:03");
    assert.deepEqual(Array.from(env.context.__gosx.navigation.debugCueLog(), (entry: { cue: string }) => entry.cue), ["beep"]);
    assert.equal(loader.loads.get(companionURL("cues"))!.length, 1);
    assert.equal(loader.loads.get(companionURL("countdown"))!.length, 1);
    env.document.body.removeChild(countdown);
    gesture(env, "gosx:region:after", mute);
    assert.equal(timers.count(), 0);
    assert.equal(env.context.__gosx.countdown.retarget(countdown), false);
  });
}

test("standalone navigation uses companion tags from the static head and the next page", async () => {
  const runtime = marked("script", {
    "data-gosx-navigation": "true",
    src: "/gosx/assets/runtime/navigation.1234.js",
  });
  const countdown = () => marked("span", {
    id: "countdown",
    "data-gosx-countdown": "2026-01-01T00:00:10Z",
    "data-gosx-countdown-format": "mm:ss",
  });
  const companion = (src: string) => marked("script", { src, "data-gosx-navigation-companion": "countdown" });
  const initialPath = "/gosx/assets/runtime/navigation-countdown.1234.js";
  const nextPath = "/gosx/assets/runtime/navigation-countdown.5678.js";
  const initialTag = companion("." + initialPath);
  const initial = countdown();
  const env = createContext({
    hostCompatibility: false,
    elements: [initial],
    fetchRoutes: { [base + "/next/"]: { text: "next" } },
    parseHTML: () => buildNavigatedDocument({
      headNodes: [runtime.cloneNode(false), companion(".." + nextPath)],
      bodyNodes: [countdown()],
    }),
  });
  const clock = installManualClock(env.context, Date.parse("2026-01-01T00:00:00Z"));
  const timers = installManualTimers(env.context);
  const loader = delayCompanions(env, "emitted");
  env.document.head.appendChild(runtime);
  env.document.head.appendChild(initialTag);
  loader.loads.clear();
  runScript(navigationRuntimeMinifiedSource, env.context, "navigation-runtime.min.js", runtime);
  assert.equal(loader.loads.size, 0, "reuse the companion already in the static head");
  runScript(navigationCompanionSources.countdown.emitted, env.context, initialPath, initialTag);
  initialTag.onload!();
  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(initial.textContent, "0:09");

  assert.equal(await env.context.__gosx.navigation.navigate("/next/"), true);
  assert.deepEqual([...loader.loads.keys()], [base + nextPath]);
  loader.finish("countdown", true, base + nextPath);
  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(env.document.getElementById("countdown")!.textContent, "0:08");
});

test("soft navigation preloads a parsed companion before disposal and installs only after activation", async () => {
  const added = reorderList();
  const env = createContext({
    hostCompatibility: false,
    fetchRoutes: { [base + "/next"]: { text: "next" } },
    parseHTML: () => buildNavigatedDocument({ title: "Next", bodyNodes: [added.root] }),
  });
  const loader = delayCompanions(env, "emitted");
  // Navigation disposes once; the harness disposes again at teardown, after
  // the companion load has settled and released its handlers.
  let disposed = false;
  env.context.__gosx_dispose_page = () => {
    if (disposed) return;
    disposed = true;
    assert.equal(loader.loads.get(companionURL("reorder"))!.length, 1);
    loader.finish("reorder");
    assert.equal(added.handles[0].getAttribute("tabindex"), null);
  };
  runScript(hostCompatibilityBundle, env.context, "host-compat.js");
  runScript(navigationManagedSource, env.context, "navigation-managed.js");
  assert.equal(await env.context.__gosx.navigation.navigate("/next"), true);
  assert.equal(env.document.querySelector("[data-gosx-reorder-handle]").getAttribute("tabindex"), "0");
  assert.equal(loader.loads.get(companionURL("reorder"))!.length, 1);
});

test("a late companion registers only for the page that selected its URL", async () => {
  const pages = ["/first", "/second"];
  const urls = pages.map((page) => base + page + "/navigation-countdown.js");
  const env = createContext({
    fetchRoutes: Object.fromEntries(pages.map((page) => [base + page, { text: page }])),
    parseHTML(page) {
      return buildNavigatedDocument({
        headNodes: [marked("script", {
          "data-gosx-navigation": "true",
          "data-gosx-navigation-countdown-url": urls[pages.indexOf(page)],
        })],
        bodyNodes: [marked("span", { id: page.slice(1), "data-gosx-countdown": "2026-01-01T00:00:10Z" })],
      });
    },
  });
  const loader = delayCompanions(env, "emitted");
  let finishReuse!: ((engineIDs: Set<string>) => void) | undefined;
  env.context.__gosx_reusable_engines = () => finishReuse ? new Set() : new Promise((resolve) => { finishReuse = resolve; });
  runScript(navigationManagedSource, env.context, "navigation-managed.js");
  const navigation = env.context.__gosx.navigation;

  const first = navigation.navigate(pages[0]);
  await flushAsyncWork();
  assert.ok(loader.loads.has(urls[0]));
  assert.equal(await navigation.navigate(pages[1]), true);
  finishReuse!(new Set());
  assert.equal(await first, false);
  assert.ok(loader.loads.has(urls[1]));

  const countdown = env.document.getElementById("second")!;
  const register = (label: string) => `window.__gosx.host.navigationCompanions.register("countdown", api => ({
    scan() { api.findCountdownRootElements()[0].textContent = "${label}"; }
  }));`;
  loader.finish("countdown", true, urls[0], register("first factory"));
  assert.equal(countdown.textContent, "");
  loader.finish("countdown", true, urls[1], register("second factory"));
  assert.equal(countdown.textContent, "second factory");
});

test("a different navigation runtime build falls back before disposal or head updates", async () => {
  const env = createContext({
    fetchRoutes: { [base + "/next"]: { text: "next" } },
    parseHTML: () => buildNavigatedDocument({
      title: "Next",
      headNodes: [marked("script", { "data-gosx-navigation": "true", src: "/navigation.new.js" })],
    }),
  });
  const runtime = marked("script", { "data-gosx-navigation": "true", src: "/navigation.old.js" });
  env.document.title = "Original";
  let destination;
  let disposals = 0;
  env.context.location.assign = (url: string) => { destination = url; };
  env.context.__gosx_dispose_page = () => { disposals++; };
  runScript(navigationManagedSource, env.context, "navigation-managed.js", runtime);
  assert.equal(await env.context.__gosx.navigation.navigate("/next"), true);
  assert.equal(destination, base + "/next");
  assert.equal(env.context.location.href, base + "/");
  assert.equal(env.document.title, "Original");
  assert.equal(disposals, 0);
});

test("the first countdown scan reads a deadline edited while its script downloads", () => {
  const countdown = marked("span", {
    "data-gosx-countdown": "2026-01-01T00:00:10Z",
    "data-gosx-countdown-format": "mm:ss",
  });
  const env = createContext({ elements: [countdown] });
  const loader = delayCompanions(env, "emitted");
  const clock = installManualClock(env.context, Date.parse("2026-01-01T00:00:00Z"));
  const timers = installManualTimers(env.context);
  runScript(navigationManagedSource, env.context, "navigation-managed.js");
  countdown.setAttribute("data-gosx-countdown", "2026-01-01T00:01:00Z");
  loader.finish("countdown");
  clock.advance(1000);
  timers.runInterval(1000);
  assert.equal(countdown.textContent, "0:59");
});

test("pending pointer cancellation and keyboard detachment discard the first input", async () => {
  const reorder = reorderList();
  const transfer = transferList();
  const env = createContext({ elements: [reorder.root, transfer.root], hostCompatibility: false });
  const loader = delayCompanions(env, "readable");
  runScript(navigationSource, env.context, "navigation.ts");
  gesture(env, "keydown", reorder.handles[0], { key: " " });
  reorder.handles[0].parentNode!.removeChild(reorder.handles[0]);
  loader.finish("reorder");
  assert.notEqual(reorder.handles[0].getAttribute("aria-grabbed"), "true");
  const pointer = { pointerId: 77, pointerType: "touch", clientX: 40, clientY: 40 };
  gesture(env, "pointerdown", transfer.handle, pointer);
  gesture(env, "pointercancel", transfer.handle, pointer);
  loader.finish("transfer");
  assert.equal(transfer.handle.getAttribute("aria-grabbed"), "false");
  assert.equal(transfer.handle._capturedPointerID, null);
  assert.equal(env.fetchCalls.filter((call) => call.init.method === "POST").length, 0);
});
