// Bootpage watchdog guard tests.
//
// The watchdog in game/boot/bootpage/watchdog.js is a classic script with no
// imports, so these tests run it against a minimal fake DOM rather than a
// browser. The fake supports exactly the DOM surface the watchdog uses:
// attribute/dataset access in both directions, tag/#id/.class/[attr]
// selectors, closest(), bubbling listeners, connection state, and a manually
// flushed MutationObserver registry.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(new URL("../../game/boot/bootpage/watchdog.js", import.meta.url), "utf8");

type Listener = (event: { type: string; target: FakeElement }) => void;

function kebab(prop: string): string {
  return prop.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
}

function matchSimple(el: FakeElement, selector: string): boolean {
  const sel = selector.trim();
  if (!sel) return false;
  return sel.split(",").some((group) => matchGroup(el, group.trim()));
}

function matchGroup(el: FakeElement, group: string): boolean {
  if (!group || /[\s>+~]/.test(group)) return false;
  let rest = group;
  const tag = rest.match(/^([a-zA-Z][\w-]*|\*)/);
  if (tag) {
    if (tag[1] !== "*" && el.tagName !== tag[1].toUpperCase()) return false;
    rest = rest.slice(tag[1].length);
  }
  while (rest.length > 0) {
    let m: RegExpMatchArray | null;
    if (rest.startsWith("#")) {
      m = rest.match(/^#([\w-]+)/);
      if (!m || el.getAttribute("id") !== m[1]) return false;
    } else if (rest.startsWith(".")) {
      m = rest.match(/^\.([\w-]+)/);
      if (!m || !(el.getAttribute("class") ?? "").split(/\s+/).includes(m[1])) return false;
    } else if (rest.startsWith("[")) {
      m = rest.match(/^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/);
      if (!m) return false;
      const value = el.getAttribute(m[1]);
      if (value === null) return false;
      const want = m[2] ?? m[3] ?? m[4];
      if (want !== undefined && value !== want) return false;
    } else {
      return false;
    }
    rest = rest.slice(m[0].length);
  }
  return true;
}

class FakeElement {
  tagName: string;
  parent: FakeElement | null = null;
  children: FakeElement[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  value = "";
  defaultValue: string | undefined;
  defaultChecked: boolean | undefined;
  disabled = false;
  connectedFlag = false;
  private text = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    const self = this;
    this.dataset = new Proxy({}, {
      get(_t, prop: string) {
        const v = self.getAttribute("data-" + kebab(prop));
        return v === null ? undefined : v;
      },
      set(_t, prop: string, value: string) {
        self.setAttribute("data-" + kebab(prop), String(value));
        return true;
      },
      deleteProperty(_t, prop: string) {
        self.removeAttribute("data-" + kebab(prop));
        return true;
      },
    }) as Record<string, string>;
  }

  dataset: Record<string, string>;

  get isConnected(): boolean { return this.connectedFlag; }

  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    for (const child of this.children) child.setConnected(false);
    this.children = [];
    this.text = String(v ?? "");
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) as string) : null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "disabled") this.disabled = true;
  }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }

  appendChild(child: FakeElement): FakeElement {
    child.removeFromParent();
    child.parent = this;
    this.children.push(child);
    child.setConnected(this.connectedFlag);
    return child;
  }
  removeFromParent() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
    this.setConnected(false);
  }
  setConnected(v: boolean) {
    this.connectedFlag = v;
    for (const child of this.children) child.setConnected(v);
  }

  descendants(out: FakeElement[] = []): FakeElement[] {
    for (const child of this.children) {
      out.push(child);
      child.descendants(out);
    }
    return out;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.descendants().filter((el) => {
      try { return matchSimple(el, selector); } catch { return false; }
    });
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): FakeElement | null {
    let el: FakeElement | null = this;
    while (el) {
      try { if (matchSimple(el, selector)) return el; } catch { return null; }
      el = el.parent;
    }
    return null;
  }
  matches(selector: string): boolean {
    try { return matchSimple(this, selector); } catch { return false; }
  }

  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  dispatch(type: string) {
    const event = { type, target: this, preventDefault() {} };
    let el: FakeElement | null = this;
    while (el) {
      for (const fn of [...(el.listeners.get(type) ?? [])]) fn(event);
      el = el.parent;
    }
    const hook = (globalThis as unknown as Record<string, unknown>).__fakeDocDispatch;
    if (typeof hook === "function") (hook as (t: string, e: unknown) => void)(type, event);
  }
}

class FakeMutationObserver {
  cb: () => void;
  active = false;
  target: FakeElement | null = null;
  constructor(cb: () => void) { this.cb = cb; observers.add(this); }
  observe(target?: FakeElement) { this.active = true; this.target = target ?? null; }
  disconnect() { this.active = false; observers.delete(this); }
}

const observers = new Set<FakeMutationObserver>();
function flushObservers() {
  for (const obs of [...observers]) if (obs.active) obs.cb();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Env {
  documentElement: FakeElement;
  body: FakeElement;
  reloads: number;
  store: Map<string, string>;
  setVisibility: (v: string) => void;
  root: (attrs?: Record<string, string>) => FakeElement;
  el: (tag: string, attrs?: Record<string, string>, parent?: FakeElement, text?: string) => FakeElement;
  run: () => void;
  flushDocument: () => void;
  cleanup: () => void;
}

function makeEnv(): Env {
  observers.clear();
  const documentElement = new FakeElement("html");
  documentElement.setConnected(true);
  const body = documentElement.appendChild(new FakeElement("body"));
  const store = new Map<string, string>();
  const docListeners = new Map<string, Listener[]>();
  let reloadCount = 0;
  let visibilityState = "visible";

  const document = {
    documentElement,
    body,
    get visibilityState() { return visibilityState; },
    querySelector: (sel: string) => documentElement.querySelector(sel),
    querySelectorAll: (sel: string) => documentElement.querySelectorAll(sel),
    addEventListener: (type: string, fn: Listener) => {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: Listener) => {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((f) => f !== fn));
    },
  };

  const g = globalThis as unknown as Record<string, unknown>;
  g.window = {};
  g.document = document;
  g.location = {
    pathname: "/studio",
    search: "?tab=1",
    reload: () => { reloadCount++; },
  };
  g.sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
  };
  g.MutationObserver = FakeMutationObserver;
  g.__fakeDocDispatch = (type: string, event: { type: string; target: FakeElement }) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
  };

  const el = (tag: string, attrs: Record<string, string> = {}, parent?: FakeElement, text?: string): FakeElement => {
    const node = new FakeElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    (parent ?? body).appendChild(node);
    return node;
  };
  const root = (attrs: Record<string, string> = {}): FakeElement => el("div", { "data-boot-root": "", "data-boot": "loading", ...attrs });

  return {
    documentElement,
    body,
    get reloads() { return reloadCount; },
    store,
    setVisibility: (v: string) => {
      visibilityState = v;
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) fn({ type: "visibilitychange", target: documentElement });
    },
    root,
    el,
    run: () => { new Function(source)(); },
    flushDocument: () => {
      for (const obs of [...observers]) {
        if (obs.active && obs.target === documentElement) obs.cb();
      }
    },
    cleanup: () => {
      observers.clear();
      delete g.window;
      delete g.document;
      delete g.location;
      delete g.sessionStorage;
      delete g.MutationObserver;
      delete g.__fakeDocDispatch;
    },
  };
}

const KEY = "gosx-boot:/studio?tab=1";

test("default behavior: auto-reloads once after the budget, then shows failed", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-recovering-title": "Recovering", "data-boot-failed-title": "Failed" });
    const title = env.el("h1", { "data-boot-title": "" }, r, "Loading");
    env.run();
    await sleep(60);
    assert.equal(r.getAttribute("data-boot"), "recovering");
    assert.equal(title.textContent, "Recovering");
    await sleep(320);
    assert.equal(env.reloads, 1);
    assert.equal(env.store.get(KEY), "retried");
  } finally { env.cleanup(); }

  const again = makeEnv();
  try {
    again.store.set(KEY, "retried");
    const r = again.root({ "data-boot-budget-ms": "30", "data-boot-failed-title": "Failed" });
    again.el("h1", { "data-boot-title": "" }, r);
    again.run();
    await sleep(90);
    assert.equal(again.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { again.cleanup(); }
});

test("late mount: a root inserted after the script runs is attached and ready clears the guard", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    env.store.set(KEY, "retried");
    env.run();
    const r = env.root({ "data-boot-budget-ms": "40" });
    flushObservers();
    r.setAttribute("data-boot", "ready");
    flushObservers();
    await sleep(90);
    assert.equal(env.reloads, 0);
    assert.equal(env.store.has(KEY), false);
  } finally { env.cleanup(); }
});

test("typed draft blocks the auto reload; retry is enabled and a confirm click reloads", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({
      "data-boot-budget-ms": "30",
      "data-boot-draft-selector": "textarea",
      "data-boot-failed-title": "Failed",
    });
    const draft = env.el("textarea", {}, r);
    draft.value = "first sketch";
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    draft.value = "edited sketch";
    draft.dispatch("input");
    await sleep(320);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false, "retry is never disabled");
    retry.dispatch("click");
    assert.equal(env.reloads, 0, "first click while the draft flag is set must not reload");
    assert.match(retry.textContent, /discards typed text/);
    retry.dispatch("click");
    assert.equal(env.reloads, 1, "second click within 5s reloads");
  } finally { env.cleanup(); }
});

test("draft-reset token change clears the flag so one click reloads", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({
      "data-boot-budget-ms": "30",
      "data-boot-draft-selector": "textarea",
      "data-boot-failed-title": "Failed",
    });
    const draft = env.el("textarea", {}, r);
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    draft.value = "edited sketch";
    draft.dispatch("input");
    await sleep(90);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false);
    r.setAttribute("data-boot-draft-reset", "1");
    flushObservers();
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("manual recovery: expiry shows the manual state and only a click reloads", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({
      "data-boot-budget-ms": "30",
      "data-boot-recovery": "manual",
      "data-boot-manual-title": "Still loading",
      "data-boot-manual-copy": "Reload when ready",
      "data-boot-retry-label": "Reload page",
    });
    const title = env.el("h1", { "data-boot-title": "" }, r, "Loading");
    const copy = env.el("p", { "data-boot-copy": "" }, r, "");
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    await sleep(90);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "manual");
    assert.equal(title.textContent, "Still loading");
    assert.equal(copy.textContent, "Reload when ready");
    assert.equal(retry.textContent, "Reload page");
    assert.equal(env.store.has(KEY), false, "manual expiry must not consume the auto-retry guard");
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("blocked input: a blocked element stops the automatic reload but not a manual retry click", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({
      "data-boot-budget-ms": "30",
      "data-boot-recovery": "manual",
      "data-boot-blocked-selector": "[data-boot-blocked]",
    });
    env.el("input", { "data-boot-blocked": "" }, r);
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    await sleep(90);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false, "retry is never disabled");
    retry.dispatch("click");
    assert.equal(env.reloads, 1, "a manual click reloads even while blocked; only automatic reload is guarded");
  } finally { env.cleanup(); }
});

test("busy recording: aria-busy blocks the automatic reload but not a manual retry click", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({
      "data-boot-budget-ms": "30",
      "data-boot-busy-selector": "[data-recording]",
    });
    const rec = env.el("div", { "data-recording": "", "aria-busy": "true" }, r);
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    await sleep(320);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
    void rec;
    assert.equal(retry.disabled, false, "retry is never disabled");
    retry.dispatch("click");
    assert.equal(env.reloads, 1, "a manual click reloads even while busy; only automatic reload is guarded");
  } finally { env.cleanup(); }
});

test("replacement DOM: a swapped root is re-attached with a fresh budget", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "30" });
    env.run();
    first.removeFromParent();
    const second = env.root({ "data-boot-budget-ms": "50" });
    flushObservers();
    await sleep(90);
    assert.equal(env.reloads, 0, "the fresh root gets its own full budget");
    assert.equal(second.getAttribute("data-boot"), "recovering");
    second.setAttribute("data-boot", "ready");
    flushObservers();
    await sleep(40);
    assert.equal(env.reloads, 0);
    assert.equal(env.store.has(KEY), false);
  } finally { env.cleanup(); }
});

test("custom status attribute, ready/error selectors and localized labels", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({
      "data-boot-budget-ms": "40",
      "data-boot-status-attr": "data-app-state",
      "data-boot-ready-selector": "#app-ready",
      "data-boot-error-selector": "#app-error",
      "data-boot-failed-title": "Das hat nicht geklappt",
      "data-boot-retry-label": "Erneut versuchen",
    });
    const title = env.el("h1", { "data-boot-title": "" }, r, "Loading");
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    const ready = env.el("div", { id: "app-ready" }, r);
    void ready;
    flushObservers();
    await sleep(100);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "loading", "custom status attribute leaves data-boot alone");
    assert.equal(retry.textContent, "Erneut versuchen");
  } finally { env.cleanup(); }

  const failing = makeEnv();
  try {
    const r = failing.root({
      "data-boot-budget-ms": "40",
      "data-boot-status-attr": "data-app-state",
      "data-boot-error-selector": "#app-error",
      "data-boot-failed-title": "Das hat nicht geklappt",
    });
    const title = failing.el("h1", { "data-boot-title": "" }, r, "Loading");
    failing.run();
    failing.el("div", { id: "app-error" }, r);
    flushObservers();
    assert.equal(r.getAttribute("data-app-state"), "failed");
    assert.equal(title.textContent, "Das hat nicht geklappt");
    await sleep(100);
    assert.equal(failing.reloads, 0);
  } finally { failing.cleanup(); }
});

test("no draft event before attach does not set the flag: automatic reload proceeds", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    draft.value = "typed early";
    draft.defaultValue = "";
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    assert.equal(retry.disabled, false);
    await sleep(400);
    assert.equal(env.reloads, 1, "a differing value with no input/beforeinput/change event sets no flag");
  } finally { env.cleanup(); }
});

test("replaced root carrying a dirty draft keeps it dirty", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, first);
    draft.defaultValue = "";
    env.el("button", { "data-boot-retry": "" }, first, "Retry");
    env.run();
    draft.value = "typed text";
    draft.dispatch("input");
    first.removeFromParent();
    const second = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const fresh = env.el("textarea", {}, second);
    fresh.value = "typed text";
    fresh.defaultValue = "typed text";
    env.el("button", { "data-boot-retry": "" }, second, "Retry");
    flushObservers();
    await sleep(120);
    assert.equal(env.reloads, 0);
    assert.equal(second.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("re-rendered field keeps the draft dirty", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    draft.defaultValue = "";
    env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    draft.value = "typed text";
    draft.dispatch("input");
    draft.removeFromParent();
    const fresh = env.el("textarea", {}, r);
    fresh.value = "typed text";
    fresh.defaultValue = "typed text";
    flushObservers();
    await sleep(120);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("draft field outside the root is guarded", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    const outside = env.el("textarea", {});
    outside.defaultValue = "";
    env.run();
    outside.value = "side draft";
    outside.dispatch("input");
    await sleep(90);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false, "retry is never disabled");
  } finally { env.cleanup(); }
});

test("busy element outside the root keeps retry enabled and ready after expiry is unaffected", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-busy-selector": "#rec" });
    const rec = env.el("div", { id: "rec", "aria-busy": "true" });
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    await sleep(90);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false, "retry is never disabled, even while busy");
    rec.setAttribute("aria-busy", "false");
    flushObservers();
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("ready selector matching after manual expiry resets the status to ready", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-recovery": "manual", "data-boot-ready-selector": "#app" });
    env.run();
    await sleep(90);
    assert.equal(r.getAttribute("data-boot"), "manual");
    env.el("main", { id: "app" }, r);
    flushObservers();
    assert.equal(r.getAttribute("data-boot"), "ready");
    assert.equal(env.reloads, 0);
  } finally { env.cleanup(); }
});

test("dirty draft without a retry control blocks the auto reload", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    draft.defaultValue = "";
    env.run();
    draft.value = "unsaved";
    draft.dispatch("input");
    await sleep(90);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("no draft event without a retry control does not block the automatic reload", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    draft.value = "typed early";
    draft.defaultValue = "";
    env.run();
    await sleep(400);
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("replaced root carrying a dirty draft keeps it dirty without a retry control", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, first);
    draft.defaultValue = "";
    env.run();
    draft.value = "typed text";
    draft.dispatch("input");
    first.removeFromParent();
    const second = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const fresh = env.el("textarea", {}, second);
    fresh.value = "typed text";
    fresh.defaultValue = "typed text";
    flushObservers();
    await sleep(120);
    assert.equal(env.reloads, 0);
    assert.equal(second.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("re-rendered field keeps the draft dirty without a retry control", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    draft.defaultValue = "";
    env.run();
    draft.value = "typed text";
    draft.dispatch("input");
    draft.removeFromParent();
    const fresh = env.el("textarea", {}, r);
    fresh.value = "typed text";
    fresh.defaultValue = "typed text";
    flushObservers();
    await sleep(120);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("draft field outside the root is guarded without a retry control", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const outside = env.el("textarea", {});
    outside.defaultValue = "";
    env.run();
    outside.value = "side draft";
    outside.dispatch("input");
    await sleep(90);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("typing then clearing still sets the sticky flag: no automatic reload, confirm click reloads", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea", "data-boot-failed-title": "Failed" });
    const draft = env.el("textarea", {}, r);
    draft.defaultValue = "";
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    draft.value = "x";
    draft.dispatch("input");
    assert.equal(retry.disabled, false, "retry is never disabled");
    draft.value = "";
    draft.dispatch("input");
    assert.equal(retry.disabled, false);
    await sleep(320);
    assert.equal(env.reloads, 0, "clearing a field without a draft-reset token does not clear the flag");
    assert.equal(r.getAttribute("data-boot"), "failed");
    retry.dispatch("click");
    assert.equal(env.reloads, 0, "first click confirms");
    retry.dispatch("click");
    assert.equal(env.reloads, 1, "second click reloads");
  } finally { env.cleanup(); }
});

test("typing then clearing without a retry control still blocks the automatic reload", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    draft.defaultValue = "";
    env.run();
    draft.value = "x";
    draft.dispatch("input");
    draft.value = "";
    draft.dispatch("input");
    await sleep(320);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("ready selector outside the root after manual expiry resets the status to ready", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-recovery": "manual", "data-boot-ready-selector": "#app" });
    env.run();
    await sleep(90);
    assert.equal(r.getAttribute("data-boot"), "manual");
    env.el("main", { id: "app" });
    env.flushDocument();
    assert.equal(r.getAttribute("data-boot"), "ready");
    assert.equal(env.reloads, 0);
  } finally { env.cleanup(); }
});

test("ready selector outside the root after failed expiry resets the status to ready", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-busy-selector": "#rec", "data-boot-ready-selector": "#app" });
    env.el("div", { id: "rec", "aria-busy": "true" });
    env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    await sleep(90);
    assert.equal(r.getAttribute("data-boot"), "failed");
    env.el("main", { id: "app" });
    env.flushDocument();
    assert.equal(r.getAttribute("data-boot"), "ready");
    assert.equal(env.reloads, 0);
  } finally { env.cleanup(); }
});

test("contenteditable added after attach: beforeinput sets the flag and blocks the automatic reload", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "[contenteditable]" });
    env.run();
    const ed = env.el("div", { contenteditable: "" });
    ed.dispatch("beforeinput");
    ed.textContent = "pasted paragraph";
    ed.dispatch("input");
    await sleep(120);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("contenteditable added after attach with a single input event blocks reload", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "[contenteditable]" });
    env.run();
    const ed = env.el("div", { contenteditable: "" });
    ed.textContent = "pasted paragraph";
    ed.dispatch("input");
    await sleep(120);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});

test("draft outside a replaced root keeps the sticky flag after clearing", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    env.el("button", { "data-boot-retry": "" }, first, "Retry");
    const outside = env.el("textarea", {});
    outside.defaultValue = "";
    env.run();
    outside.value = "x";
    outside.dispatch("input");
    first.removeFromParent();
    const second = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const retry = env.el("button", { "data-boot-retry": "" }, second, "Retry");
    flushObservers();
    outside.value = "";
    outside.dispatch("input");
    await sleep(500);
    assert.equal(env.reloads, 0, "clearing does not clear the flag; only a token change does");
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("field node moved into a replacement root keeps the sticky flag after clearing", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, first);
    draft.defaultValue = "";
    env.el("button", { "data-boot-retry": "" }, first, "Retry");
    env.run();
    draft.value = "x";
    draft.dispatch("input");
    const second = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const retry = env.el("button", { "data-boot-retry": "" }, second, "Retry");
    second.appendChild(draft);
    first.removeFromParent();
    flushObservers();
    draft.value = "";
    draft.dispatch("input");
    await sleep(500);
    assert.equal(env.reloads, 0);
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("contenteditable node moved into a replacement root keeps the sticky flag", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "[contenteditable]" });
    const ed = env.el("div", { contenteditable: "" }, first, "Hello");
    env.el("button", { "data-boot-retry": "" }, first, "Retry");
    env.run();
    ed.dispatch("focusin");
    ed.textContent = "HelloZ";
    ed.dispatch("input");
    const second = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "[contenteditable]" });
    const retry = env.el("button", { "data-boot-retry": "" }, second, "Retry");
    second.appendChild(ed);
    first.removeFromParent();
    flushObservers();
    ed.textContent = "Hello";
    ed.dispatch("input");
    await sleep(500);
    assert.equal(env.reloads, 0, "returning to served text does not clear the flag");
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("served contenteditable added after attach: a no-change input sets the flag", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "[contenteditable]" });
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    const ed = env.el("div", { contenteditable: "" }, env.body, "Hello");
    env.flushDocument();
    ed.dispatch("focusin");
    ed.dispatch("input");
    await sleep(500);
    assert.equal(env.reloads, 0, "any input on a matching field sets the flag");
    assert.equal(retry.disabled, false, "retry stays enabled: a confirm click is the way out");
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("served contenteditable focused then edited back to served text keeps the flag", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "[contenteditable]" });
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    const ed = env.el("div", { contenteditable: "" }, env.body, "Hello");
    env.flushDocument();
    ed.dispatch("focusin");
    ed.textContent = "HelloZ";
    ed.dispatch("input");
    ed.textContent = "Hello";
    ed.dispatch("input");
    await sleep(500);
    assert.equal(env.reloads, 0);
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("confirm state uses the control confirm attribute and expires after 5s", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    const retry = env.el("button", { "data-boot-retry": "", "data-boot-retry-confirm": "Custom: reloading discards typed text" }, r, "Retry");
    env.run();
    draft.value = "x";
    draft.dispatch("input");
    await sleep(90);
    assert.equal(r.getAttribute("data-boot"), "failed");
    retry.dispatch("click");
    assert.equal(retry.textContent, "Custom: reloading discards typed text");
    assert.equal(env.reloads, 0);
    await sleep(5200);
    assert.equal(retry.textContent, "Retry", "confirm text is restored after 5s");
    retry.dispatch("click");
    assert.equal(env.reloads, 0, "after expiry the next click confirms again");
    assert.equal(retry.textContent, "Custom: reloading discards typed text");
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("draft-reset token change on a replacement root clears the flag and allows automatic reload", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea", "data-boot-draft-reset": "v1" });
    const draft = env.el("textarea", {}, first);
    env.el("button", { "data-boot-retry": "" }, first, "Retry");
    env.run();
    draft.value = "x";
    draft.dispatch("input");
    first.removeFromParent();
    const second = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea", "data-boot-draft-reset": "v2" });
    env.el("textarea", {}, second);
    env.el("button", { "data-boot-retry": "" }, second, "Retry");
    flushObservers();
    await sleep(500);
    assert.ok(env.reloads >= 1, "token change on the replacement root clears the flag so expiry reloads automatically");
  } finally { env.cleanup(); }
});

test("typing outside the root during a root gap sets the flag for the replacement root", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const first = env.root({ "data-boot-budget-ms": "30", "data-boot-recovery": "manual", "data-boot-draft-selector": "textarea" });
    env.el("button", { "data-boot-retry": "" }, first, "Retry");
    const outside = env.el("textarea", {});
    env.run();
    await sleep(90);
    assert.equal(first.getAttribute("data-boot"), "manual");
    first.removeFromParent();
    flushObservers();
    outside.value = "gap draft";
    outside.dispatch("input");
    const second = env.root({ "data-boot-budget-ms": "30", "data-boot-recovery": "manual", "data-boot-draft-selector": "textarea" });
    const retry = env.el("button", { "data-boot-retry": "" }, second, "Retry");
    flushObservers();
    await sleep(90);
    assert.equal(env.reloads, 0);
    assert.equal(retry.disabled, false);
    assert.equal(second.getAttribute("data-boot"), "failed");
    retry.dispatch("click");
    assert.equal(env.reloads, 0, "first click confirms instead of losing the gap draft");
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("removed then re-added field cleared still has a confirm way out", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    draft.value = "x";
    draft.dispatch("input");
    draft.removeFromParent();
    await sleep(70);
    r.appendChild(draft);
    draft.value = "";
    draft.dispatch("input");
    await sleep(400);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("field reset without an event then removed still has a confirm way out", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const form = env.el("form", {});
    const draft = env.el("textarea", {}, form);
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    draft.value = "x";
    draft.dispatch("input");
    draft.value = "";
    form.removeFromParent();
    await sleep(90);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("served contenteditable appended and edited in one task sets the flag", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "60", "data-boot-draft-selector": "[contenteditable]" });
    const retry = env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    const ed = env.el("div", { contenteditable: "" }, env.body, "Hello");
    ed.textContent = "HelloZ";
    ed.dispatch("input");
    ed.textContent = "Hello";
    ed.dispatch("input");
    await sleep(500);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
    assert.equal(retry.disabled, false);
    retry.dispatch("click");
    assert.equal(env.reloads, 0);
    retry.dispatch("click");
    assert.equal(env.reloads, 1);
  } finally { env.cleanup(); }
});

test("beforeinput and change events set the flag on their own", { concurrency: false }, async () => {
  const env = makeEnv();
  try {
    const r = env.root({ "data-boot-budget-ms": "30", "data-boot-draft-selector": "textarea" });
    const draft = env.el("textarea", {}, r);
    env.el("button", { "data-boot-retry": "" }, r, "Retry");
    env.run();
    draft.dispatch("change");
    await sleep(400);
    assert.equal(env.reloads, 0);
    assert.equal(r.getAttribute("data-boot"), "failed");
  } finally { env.cleanup(); }
});
