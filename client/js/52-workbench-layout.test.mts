import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { bootWorkbench, FakeElement, flushAsyncWork, keydown, subscribe } from "./50-workbench-commands.test.mts";
import { bootHandles, handle, pointer, INPUT_URL } from "./51-workbench-drag.test.mts";
import { readBuilt } from "./built-runtime.mts";

type TestElement = InstanceType<typeof FakeElement>;
type StyledElement = TestElement & { properties: Map<string, string> };
// One type for the elements that a region replacement copies between regions by name.
type RegionElement = ReturnType<typeof handle>;
type WorkbenchEnv = ReturnType<typeof bootWorkbench>;
type FakeObserver = WorkbenchEnv["mutationObservers"][number];

export function styled(tag?: string): StyledElement;
export function styled(tag = "div") {
  const el = new FakeElement(tag, null); el.properties = new Map();
  el.style = { setProperty: (key: string, value: string) => el.properties!.set(key, value), removeProperty: (key: string) => el.properties!.delete(key) };
  return el;
}
function refreshDOM(env: WorkbenchEnv) {
  const observer = env.mutationObservers.findLast((o: FakeObserver) => o.options.some(({ target, options }: FakeObserver["options"][number]) => target === env.document.body && options.childList));
  assert.ok(observer, "page observer"); observer.trigger([{ type: "childList", target: env.document.body }]);
}

test("clearing a parent style signal removes CSS while an absent signal preserves fallback", async () => {
  const el = styled(); el.setAttribute("data-gosx-bind-style", "--width:$layout.sidebar.width:px");
  el.properties.set("--width", "240px");
  const env = bootWorkbench({ elements: [el] }); await flushAsyncWork();
  const set = env.context.__gosx.workbench.debug.setSignal;
  assert.equal(el.properties.get("--width"), "240px");
  for (const cleared of [null, { sidebar: null }, { sidebar: { width: null } }]) {
    set("$layout", { sidebar: { width: 280 } });
    assert.equal(el.properties.get("--width"), "280px");
    set("$layout", cleared); assert.equal(el.properties.has("--width"), false);
  }
});

test("removed tabs cannot select replacement panels before or after mutation refresh", async () => {
  const old = tabs(); old.root.setAttribute("data-gosx-tabs-signal", "$retiredView");
  const env = bootWorkbench({ elements: [old.root] }); await flushAsyncWork();
  const next = tabs(); old.root.remove(); env.document.body.appendChild(next.root);
  env.context.__gosx.workbench.debug.setSignal("$retiredView", "session");
  assert.equal(next.panels[0].hidden, false);
  refreshDOM(env); await flushAsyncWork();
  env.context.__gosx.workbench.debug.setSignal("$view", "session");
  env.context.__gosx.workbench.debug.setSignal("$retiredView", "arrange");
  assert.equal(next.panels[0].hidden, true); assert.equal(next.panels[1].hidden, false);
});

function replaceChildren(root: TestElement, children: TestElement[]) {
  for (const child of [...root.children]) child.remove();
  for (const child of [...children]) root.appendChild(child);
}

test("tabs re-enhance replaced children and select current panels with changing tab counts", async () => {
  let t = tabs(); const root = t.root;
  const env = bootWorkbench({ elements: [root] }); await flushAsyncWork();
  const set = env.context.__gosx.workbench.debug.setSignal;
  for (const names of [["arrange", "session", "mixer"], ["mixer", "editor"]]) {
    set("$view", "mixer");
    const next = tabs(names); replaceChildren(root, next.root.children); t = { ...next, root };
    // Signals can arrive before the child-list observer runs.
    set("$view", names.at(-1));
    assert.equal(t.panels.at(-1)!.hidden, false);
    refreshDOM(env); await flushAsyncWork();
    assert.equal(t.nav.getAttribute("role"), "tablist");
    for (let i = 0; i < names.length; i++) {
      assert.equal(t.links[i].getAttribute("role"), "tab");
      assert.equal(t.links[i].getAttribute("aria-controls"), t.panels[i].id);
      assert.equal(t.links[i].getAttribute("aria-selected"), String(i === names.length - 1));
      assert.equal(t.links[i].getAttribute("tabindex"), i === names.length - 1 ? "0" : "-1");
      assert.equal(t.panels[i].getAttribute("role"), "tabpanel");
      assert.equal(t.panels[i].getAttribute("aria-labelledby"), t.links[i].id);
    }
    set("$view", names[0]);
    assert.equal(t.panels[0].hidden, false); assert.equal(t.panels.at(-1)!.hidden, true);
    keydown(env, { key: "End", target: t.links[0] });
    assert.equal(env.document.activeElement, t.links.at(-1)); assert.equal(t.panels.at(-1)!.hidden, false);
  }
});

for (const keepRoots of [false, true]) test("fifty replacements keep every binding bounded: " + (keepRoots ? "replace children, keep roots" : "replace roots"), async () => {
  function region(index: number) {
    const root = new FakeElement("div", null), drag: RegionElement = handle({ axis: "x", min: 160, max: 640, step: 8, scale: 1 });
    const style: RegionElement = styled(); style.setAttribute("data-gosx-bind-style", "--width:$layout.width:px,--peak:@data-peak"); style.setAttribute("data-peak", "0.5");
    const t = tabs(keepRoots && index % 2 ? ["arrange", "session", "mixer"] : undefined);
    t.root.setAttribute("data-gosx-tabs-signal", keepRoots ? "$view" : "$tabs." + index);
    const details: RegionElement = new FakeElement("details", null); details.setAttribute("data-gosx-collapsible", "$open"); details.open = false;
    const button: RegionElement = new FakeElement("button", null); button.setAttribute("data-gosx-command", "layout.save");
    const children = [drag, style, details, button].map(el => {
      const child = new FakeElement(el === details ? "summary" : "span", null); el.appendChild(child); return child;
    });
    for (const el of [drag, style, t.root, details, button]) root.appendChild(el);
    return { root, drag, style, t, details, button, children, elements: [drag, style, t.root, t.nav, ...t.links, ...t.panels, details, button, ...children] };
  }
  let live = region(0), detachedWrites = 0;
  const env = bootHandles([live.root], { manifest: { commands: [{ id: "layout.save", keys: ["Mod+S"], action: { signal: "$saved", value: true } }] } });
  await flushAsyncWork();
  const set = env.context.__gosx.workbench.debug.setSignal;
  const watched = new WeakSet();
  function watch(r: ReturnType<typeof region>) {
    for (const el of r.elements) {
      if (watched.has(el)) continue;
      watched.add(el);
      Object.defineProperty(el, "isConnected", { get: () => env.document.body.contains(el) });
      const touch = () => { if (!el.isConnected) detachedWrites++; };
      for (const name of ["setAttribute", "removeAttribute"] as const) {
        const original = el[name].bind(el); el[name] = (...args: [name: string, value?: unknown]) => { touch(); return original(...args); };
      }
      if (el === r.style) for (const name of ["setProperty", "removeProperty"] as const) {
        const original: (...args: string[]) => unknown = el.style[name]!; el.style[name] = (...args: string[]) => { touch(); return original(...args); };
      }
      if (el === r.details) {
        let open = el.open;
        Object.defineProperty(el, "open", { get: () => open, set: value => { touch(); open = value; } });
      }
    }
  }
  const subscriptions = () => [...env.context.__gosx.sharedSignals.subscribers.values()].reduce((n, callbacks) => n + callbacks.size, 0);
  const observers = () => env.mutationObservers.filter((o: FakeObserver) => o.targets.size).length;
  const listeners = () => [env.document.eventListeners, env.windowListeners].reduce((n, map) => n + [...map.values()].reduce((m, entries) => m + entries.length, 0), 0);
  const baseline = [subscriptions(), observers(), listeners()]; watch(live);
  for (let i = 1; i <= 50; i++) {
    const retired = live; live = region(i);
    // Exercise cancellation of an active gesture as well as its subscription.
    pointer(env, "pointerdown", retired.children[0]); await flushAsyncWork();
    pointer(env, "pointermove", retired.drag, { clientX: 28 });
    if (keepRoots) {
      for (const key of ["drag", "style", "details", "button"] as const) {
        replaceChildren(retired[key], live[key].children); live[key] = retired[key];
      }
      replaceChildren(retired.t.root, live.t.root.children); live.t.root = retired.t.root; live.root = retired.root;
      live.elements = [live.drag, live.style, live.t.root, live.t.nav, ...live.t.links, ...live.t.panels, live.details, live.button, ...live.children];
      pointer(env, "pointerup", live.children[0]);
    } else {
      retired.root.remove(); env.document.body.appendChild(live.root);
    }
    watch(live);
    // A signal may arrive before the MutationObserver delivers its records.
    set(keepRoots ? "$view" : "$tabs." + (i - 1), "session"); set("$layout", { width: 280 }); set("$mix.vol", 280); set("$open", true);
    refreshDOM(env); await flushAsyncWork();
    assert.equal(retired.drag.capture, null);
    assert.equal([...retired.drag.listeners.values()].reduce((n, entries) => n + entries.length, 0), 0);
    assert.equal(env.mutationObservers.some((o: FakeObserver) => retired.elements.some(el => !el.isConnected && o.targets.has(el))), false);
    set("$tabs." + (i - 1), "arrange"); set("$tabs." + i, "session");
    if (keepRoots) set("$view", "session");
    set("$layout", { width: 288 }); set("$mix.vol", 288); set("$open", false);
    assert.equal(live.drag.getAttribute("aria-valuenow"), "288");
    assert.equal(live.style.properties!.get("--width"), "288px"); assert.equal(live.details.open, false);
    assert.equal(live.t.panels[0].hidden, true); assert.equal(live.t.panels[1].hidden, false);
    assert.equal(live.t.nav.getAttribute("role"), "tablist");
    assert.equal(live.t.links[1].getAttribute("aria-selected"), "true");
    assert.deepEqual([subscriptions(), observers(), listeners()], baseline, "replacement " + i);
    assert.equal(detachedWrites, 0, "callbacks never write to a removed element");
    set("$saved", false);
    env.document.dispatchEvent({ type: "click", target: live.children[3], preventDefault() {} });
    assert.equal(env.context.__gosx.sharedSignals.values.get("$saved"), true);
  }
  await env.context.__gosx_dispose_page();
  assert.equal(subscriptions(), 0);
  // The core's head observer has a document lifetime; workbench observers stop.
  assert.equal(env.mutationObservers.filter((o: FakeObserver) => o.targets.has(env.document.body) || live.elements.some(el => o.targets.has(el))).length, 0);
  assert.equal(env.fetchCalls.filter((c: { url: string }) => String(c.url) === INPUT_URL).length, 1);
});

test("style bindings follow signal paths, attributes and region replacements", async () => {
  const el = styled(); el.setAttribute("data-gosx-bind-style", "--gsx-split-a:$layout.sidebar:px,--peak:@data-peak"); el.setAttribute("data-peak", "0.2");
  const env = bootWorkbench({ elements: [el] }); await flushAsyncWork();
  env.context.__gosx.workbench.debug.setSignal("$layout", { sidebar: 280 });
  assert.equal(el.properties.get("--gsx-split-a"), "280px"); assert.equal(el.properties.get("--peak"), "0.2");
  el.setAttribute("data-peak", "0.9");
  const observer = env.mutationObservers.find((o: FakeObserver) => o.targets.has(el));
  assert.ok(observer); observer.trigger([{ type: "attributes", target: el, attributeName: "data-peak" }]);
  assert.equal(el.properties.get("--peak"), "0.9");
  // The fake observer delivers records only through trigger(), not setAttribute().
  const replacement = styled(); replacement.setAttribute("data-gosx-bind-style", "--gsx-split-a:$layout.sidebar:px");
  el.remove(); env.document.body.appendChild(replacement); refreshDOM(env); await flushAsyncWork();
  assert.equal(replacement.properties.get("--gsx-split-a"), "280px");
  env.context.__gosx.workbench.debug.setSignal("$layout.sidebar", 328);
  assert.equal(replacement.properties.get("--gsx-split-a"), "328px");
  env.context.__gosx.workbench.debug.setSignal("$layout.sidebar", null); assert.equal(replacement.properties.has("--gsx-split-a"), false);
  await env.context.__gosx_dispose_page();
  env.context.__gosx.workbench.debug.setSignal("$layout", { sidebar: 400 }); assert.equal(replacement.properties.has("--gsx-split-a"), false);
});

export function tabs(names = ["arrange", "session"]) {
  const root = new FakeElement("div", null); root.setAttribute("data-gosx-tabs", ""); root.setAttribute("data-gosx-tabs-signal", "$view");
  const nav = new FakeElement("nav", null); nav.setAttribute("class", "gsx-tabs__list"); nav.setAttribute("aria-label", "Views"); root.appendChild(nav);
  const links = [], panels = [];
  for (const name of names) {
    const link = new FakeElement("a", null); link.setAttribute("href", "?tab=" + name); link.setAttribute("data-gosx-tab", name);
    link.setAttribute("data-gosx-tab-panel", "panel-" + name); if (name === names[0]) link.setAttribute("aria-current", "page"); nav.appendChild(link); links.push(link);
    const panel = new FakeElement("section", null); panel.id = "panel-" + name; panel.hidden = name !== names[0];
    if (panel.hidden) panel.setAttribute("hidden", ""); root.appendChild(panel); panels.push(panel);
  }
  return { root, nav, links, panels };
}

test("typing and syntax coloring leave unrelated workbench tabs alone", async () => {
  const t = tabs(), code = new FakeElement("code", null);
  const env = bootWorkbench({ elements: [t.root, code] }); await flushAsyncWork();
  const observer = env.mutationObservers.findLast(o => o.options.some(x => x.target === env.document.body && x.options.childList));
  assert.ok(observer, "page observer");
  const query = t.root.querySelectorAll.bind(t.root);
  let scans = 0;
  t.root.querySelectorAll = selector => { scans++; return query(selector); };
  const span = new FakeElement("span", null);
  span.setAttribute("class", "syntax-keyword");
  span.textContent = "draft";
  code.appendChild(span);
  const added = {type: "childList", target: code, addedNodes: [span], removedNodes: []};
  observer.trigger([added]); await flushAsyncWork();
  const text = env.document.createTextNode("draft");
  span.remove(); code.appendChild(text);
  const edited = {type: "childList", target: code, addedNodes: [text], removedNodes: [span]};
  observer.trigger([edited]); await flushAsyncWork();
  assert.equal(scans, 0, "plain editor content triggered a page refresh");

  // A late panel may carry only the id named by an existing tab.
  const panel = t.panels[1], next = new FakeElement("section", null);
  panel.remove(); next.id = panel.id; t.root.appendChild(next);
  const swapped = {type: "childList", target: t.root, addedNodes: [next], removedNodes: [panel]};
  observer.trigger([swapped]); await flushAsyncWork();
  assert.equal(next.getAttribute("aria-labelledby"), t.links[1].id);
  assert.equal(next.hidden, true);

  const subscriptions = () => [...env.context.__gosx.sharedSignals.subscribers.values()].reduce((n, callbacks) => n + callbacks.size, 0);
  const baseline = subscriptions();
  const box = new FakeElement("div", null), bound = styled();
  bound.setAttribute("data-gosx-bind-style", "--width:$layout.width:px");
  box.appendChild(bound); code.appendChild(box);
  const inserted = {type: "childList", target: code, addedNodes: [box], removedNodes: []};
  observer.trigger([inserted]); await flushAsyncWork();
  env.context.__gosx.workbench.debug.setSignal("$layout.width", 300);
  assert.equal(bound.properties.get("--width"), "300px");
  box.remove(); observer.trigger([{type: "childList", target: code, removedNodes: [box]}]); await flushAsyncWork();
  assert.equal(subscriptions(), baseline);
});

test("switching tabs does not enumerate every id under a populated panel", async () => {
  const t = tabs();
  const env = bootWorkbench({ elements: [t.root] }); await flushAsyncWork();
  const query = t.root.querySelectorAll.bind(t.root);
  let scans = 0;
  t.root.querySelectorAll = selector => { if (selector === "[id]") scans++; return query(selector); };
  env.context.__gosx.workbench.debug.setSignal("$view", "session");
  assert.equal(t.panels[0].hidden, true);
  assert.equal(t.panels[1].hidden, false);
  assert.equal(scans, 0);
});

test("tabs without workbench retain server links and selected panel", async () => {
  const t = tabs(), env = bootWorkbench({ elements: [t.root], manifest: { features: [] } }); await flushAsyncWork();
  assert.equal(t.nav.getAttribute("role"), null); assert.equal(t.links[0].getAttribute("role"), null);
  assert.equal(t.links[0].getAttribute("href"), "?tab=arrange"); assert.equal(t.links[0].getAttribute("aria-current"), "page"); assert.equal(t.panels[1].hidden, true);
});

type ClickEvent = { type: string; target: TestElement; prevented?: boolean; preventDefault(): void };

test("upgraded tabs select, focus, persist and support orientation and region swaps", async () => {
  const t = tabs(), env = bootWorkbench({ elements: [t.root] }); await flushAsyncWork(); const values = subscribe(env, "$view");
  assert.equal(t.nav.getAttribute("role"), "tablist"); assert.equal(t.links[0].getAttribute("role"), "tab");
  assert.equal(t.links[0].getAttribute("aria-controls"), "panel-arrange"); assert.equal(t.links[0].getAttribute("aria-selected"), "true");
  assert.equal(t.links[0].getAttribute("tabindex"), "0"); assert.equal(t.links[1].getAttribute("tabindex"), "-1"); assert.equal(t.panels[0].getAttribute("role"), "tabpanel");
  assert.equal(keydown(env, { key: "ArrowRight", target: t.links[0] }).prevented, true);
  assert.equal(values.at(-1), "session"); assert.equal(env.document.activeElement, t.links[1]); assert.equal(t.panels[0].hidden, true);
  const click: ClickEvent = { type: "click", target: t.links[0], preventDefault() { this.prevented = true; } }; env.document.dispatchEvent(click);
  assert.equal(click.prevented, true); assert.equal(values.at(-1), "arrange");
  keydown(env, { key: "End", target: t.links[0] }); assert.equal(values.at(-1), "session");
  keydown(env, { key: "Home", target: t.links[1] }); assert.equal(values.at(-1), "arrange");
  t.nav.setAttribute("aria-orientation", "vertical"); assert.equal(keydown(env, { key: "ArrowRight", target: t.links[0] }).prevented, false);
  keydown(env, { key: "ArrowUp", target: t.links[0] }); assert.equal(values.at(-1), "session");
  env.context.__gosx.workbench.debug.setSignal("$view", "arrange"); assert.equal(t.panels[0].hidden, false);
  const next = tabs(); t.root.remove(); env.document.body.appendChild(next.root); refreshDOM(env); await flushAsyncWork(); assert.equal(next.nav.getAttribute("role"), "tablist");
});

test("collapsible mirrors native toggle and signal updates after swaps", async () => {
  const details = new FakeElement("details", null); details.setAttribute("data-gosx-collapsible", "$layout.browserOpen"); details.open = true; details.setAttribute("open", "");
  const env = bootWorkbench({ elements: [details] }); await flushAsyncWork(); const values = subscribe(env, "$layout.browserOpen");
  assert.equal(details.open, true); details.open = false; env.document.dispatchEvent({ type: "toggle", target: details }); assert.deepEqual(values, [false]);
  env.context.__gosx.workbench.debug.setSignal("$layout.browserOpen", true); assert.equal(details.open, true); assert.equal(details.hasAttribute("open"), true);
});

test("handle keyboard update reaches controller storage with one input fetch", async () => {
  const el = handle({ axis: "x", min: 160, max: 640, step: 8 }); el.setAttribute("data-gosx-drag", "$layout.sidebar");
  const app = styled(); app.id = "app"; app.appendChild(el); app.setAttribute("data-gosx-bind-style", "--gsx-split-a:$layout.sidebar:px");
  const CONTROLLERS_URL = "/hashed/bootstrap-feature-controllers.js";
  const env = bootHandles([app], { manifest: { controllers: [{ id: "layout-0", config: { root: "#app", storage: { area: "local", namespace: "studio:layout", load: [{ key: "sidebar", signal: "$layout.sidebar" }], save: [{ key: "sidebar", signal: "$layout.sidebar" }] } } }] },
    contract: { bootstrapFeatureControllersPath: CONTROLLERS_URL }, fetchRoutes: { [CONTROLLERS_URL]: { text: readBuilt("bootstrap-feature-controllers.js") } } });
  const storage = new Map([["studio:layout:sidebar", "320"]]), writes: [key: string, value: string][] = [];
  env.context.localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); writes.push([key, value]); } };
  await flushAsyncWork(); assert.equal(el.getAttribute("aria-valuenow"), "320");
  keydown(env, { key: "ArrowRight", target: el }); assert.equal(storage.get("studio:layout:sidebar"), "328");
  assert.ok(writes.some(([key, value]) => key === "studio:layout:sidebar" && value === "328")); assert.equal(app.properties.get("--gsx-split-a"), "328px");
  assert.equal(env.fetchCalls.filter((c: { url: string }) => String(c.url) === INPUT_URL).length, 1);
});
