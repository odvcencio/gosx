import test from "node:test";
import { hostFragmentScope } from "./host-test-source.ts";
import { transpileRuntimeSource } from "./runtime-source.ts";
import assert from "node:assert/strict";
import vm from "node:vm";
import type { Context } from "node:vm";

const source = [
  hostFragmentScope,
  transpileRuntimeSource("../runtime/host/controllers.ts"),
  transpileRuntimeSource("../runtime/host/page-disposal.ts"),
].join("\n");

async function drainMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

// Each test adds the fields of the event that it imitates.
interface FakeEvent { type: string; target?: FakeTarget; [field: string]: unknown; }
type FakeListener = (event: FakeEvent) => void;

// A signal holds any value but null. Only an object that a controller publishes has the other members.
interface SignalValue {
  valueOf(): unknown; // lets a plain string, number or boolean be a SignalValue
  kind?: string;
  value?: unknown;
  event?: object;
  payload?: { n: number };
  result?: { data: { ok: boolean } };
  drag?: { phase: string; reason?: string; hit?: { id: string } };
  ray?: { direction: { x: number; y: number; z: number } };
  revision?: number;
}
type SignalListener = (value: SignalValue | null, signal: string) => void;
export type { FakeEvent, FakeListener, GestureHooks, SignalValue };

export class FakeTarget {
  declare tagName: string;
  declare id: string;
  declare name: string;
  declare value: string;
  declare checked: boolean;
  declare textContent: string;
  declare isContentEditable: boolean;
  declare listeners: Map<string, FakeListener[]>;
  declare dataset?: Record<string, string>;
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.id = "";
    this.name = "";
    this.value = "";
    this.checked = false;
    this.textContent = "";
    this.isContentEditable = false;
    this.listeners = new Map();
  }

  addEventListener(type: string, listener: FakeListener) {
    const list = this.listeners.get(type) || [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: FakeListener) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(type, list.filter((item) => item !== listener));
  }

  dispatchEvent(event: FakeEvent) {
    event.target = event.target || this;
    for (const listener of this.listeners.get(event.type) || []) {
      listener(event);
    }
  }

  closest(selector: string): FakeTarget | null {
    if (selector === "button" && this.tagName === "BUTTON") return this;
    if (selector.includes("contenteditable")) return null;
    return null;
  }
}

interface GestureHooks {
  thresholdPx: number; escape: boolean;
  onMove(event: FakeEvent, dx: number, dy: number, moved: boolean): void;
  onEnd(event: FakeEvent, moved: boolean): void;
  onCancel(reason: string): void;
}
interface PointerPosition { pointerId: number; clientX: number; clientY: number }
// The window once controllers.ts and page-disposal.ts have run in it.
interface ControllerWindow extends FakeTarget {
  __gosx: {
    islands?: Map<string, object>;
    engines?: Map<string, object>;
    document?: { get(): { assets: { runtime: { bootstrapControllerInputPath: string } } } };
    controllers?: Map<string, { abortControllers: unknown[]; resourceAbort: object }>;
    host: {
      hubs?: { preparePage(): void };
      // controller-input.ts sets this one.
      controllers: { pointerGesture?(el: FakeTarget, down: PointerPosition, hooks: GestureHooks): { cancel(reason: string): void } };
    };
  };
  location: { href: string; origin: string };
  localStorage: { getItem(key: string): string | null | undefined; setItem(key: string, value: string): void };
  __test_mountAllControllers(manifest: { controllers: { id: string; config: object }[] }): Promise<void>;
  __gosx_dispose_page(): Promise<void>;
  __gosx_dispose_controller(id: string): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(id: number): void;
}
interface ContextOptions {
  fetch?(url: string, init: { credentials: string; signal: { aborted: boolean } }): Promise<unknown>;
  inputPath?: string;
}
export function createContext(options: ContextOptions = {}) {
  const writes: { signal: string; value: SignalValue }[] = [];
  const sharedValues = new Map<string, SignalValue>([["$theme", "dark"]]);
  const subscribers = new Map<string, SignalListener[]>();
  const timers: (() => void)[] = [];
  const document = new FakeTarget("document");
  const button = new FakeTarget("button");
  button.id = "save";
  button.value = "clicked";
  const storage = new Map([["prefs:theme", JSON.stringify("light")]]);
  const aborts: AbortController[] = [];
  class AbortController {
    declare signal: { aborted: boolean };
    constructor() {
      this.signal = { aborted: false };
      aborts.push(this);
    }
    abort() {
      this.signal.aborted = true;
    }
  }
  const window = Object.assign(new FakeTarget("window"), {
    __gosx: {},
    location: { href: "https://example.test/app", origin: "https://example.test" },
    localStorage: {
      getItem(key: string) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key: string, value: string) { storage.set(key, value); },
    },
  }) as ControllerWindow;
  const fetchImpl = options.fetch || (async (url, init) => {
    assert.equal(url, "https://example.test/api/settings");
    assert.equal(init.credentials, "same-origin");
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ ok: true }),
    };
  });
  const context: Context & { window: ControllerWindow } = {
    window,
    document: Object.assign(document, {
      querySelector(selector: string) {
        if (selector === "#app") return document;
        if (selector === "button") return button;
        return null;
      },
      baseURI: "https://example.test/app",
    }),
    URL,
    Date,
    queueMicrotask,
    CustomEvent: class {
      declare type: string;
      declare detail: unknown;
      declare bubbles?: boolean;
      constructor(type: string, init: { detail?: unknown; bubbles?: boolean } = {}) { this.type = type; this.detail = init.detail; this.bubbles = init.bubbles; }
    },
    setTimeout,

    AbortController,
    console,
    fetch: fetchImpl,
    setInterval(fn: () => void) {
      timers.push(fn);
      return timers.length;
    },
    clearInterval() {},
    clearTimeout() {},
    goWASMEnginePageGeneration: 0,
    pendingEngineRuntimes: new Map(),
    lastMountManifest: null,
    disposeManagedMotion() {},
    disposeManagedTextLayouts() {},
    pendingManifest: null,
    setSharedSignalValue(signal: string, value: SignalValue) {
      writes.push({ signal, value });
      sharedValues.set(signal, value);
      const list = subscribers.get(signal) || [];
      for (const listener of list) listener(value, signal);
      return null;
    },
    gosxReadSharedSignal(signal: string, fallback: unknown) {
      return sharedValues.has(signal) ? sharedValues.get(signal) : fallback;
    },
    gosxSubscribeSharedSignal(signal: string, listener: SignalListener, options: { immediate?: boolean } = {}) {
      const list = subscribers.get(signal) || [];
      list.push(listener);
      subscribers.set(signal, list);
      if (options.immediate !== false) listener(sharedValues.has(signal) ? sharedValues.get(signal)! : null, signal);
      return () => {
        subscribers.set(signal, (subscribers.get(signal) || []).filter((item) => item !== listener));
      };
    },
  };
  vm.createContext(context);
  vm.runInContext(`(function(){${source}\nwindow.__test_mountAllControllers = mountAllControllers;})();`, context);
  window.__gosx.islands = new Map();
  window.__gosx.engines = new Map();
  window.__gosx.host.hubs = { preparePage() {} };
  const inputSource = transpileRuntimeSource("../runtime/host/controller-input.ts");
  context.loadScriptTag = async () => vm.runInContext(inputSource, context);
  window.__gosx.document = { get: () => ({ assets: { runtime: { bootstrapControllerInputPath: options.inputPath || "" } } }) };
  return { context, writes, timers, document, button, storage, aborts, sharedValues, subscribers };
}

test("keys match exact chords, with symbol Shift and anyModifiers exceptions", async () => {
  const env = createContext();
  await env.context.window.__test_mountAllControllers({ controllers: [{ id: "keys", config: { keys: [
    { key: "z", modifiers: ["ctrl"], output: "$undo" },
    { key: "z", modifiers: ["ctrl"], anyModifiers: true, output: "$undoAny" },
    { key: "?", output: "$help" },
    { key: "+", modifiers: ["shift"], output: "$plus" },
    { key: " ", output: "$space" },
    { code: "KeyK", modifiers: ["command"], output: "$code" },
  ] } }] });
  const press = (fields: Record<string, unknown>) => env.document.dispatchEvent({ type: "keydown", preventDefault() {}, ...fields });
  press({ key: "z", ctrlKey: true, shiftKey: true });
  assert.equal(env.sharedValues.has("$undo"), false, "Ctrl+Shift+Z must not fire Ctrl+Z");
  assert.equal(env.sharedValues.get("$undoAny")!.kind, "key");
  press({ key: "z", ctrlKey: true });
  assert.equal(env.sharedValues.get("$undo")!.kind, "key");
  for (const modifier of ["altKey", "metaKey"]) {
    env.sharedValues.delete("$undo");
    press({ key: "z", ctrlKey: true, [modifier]: true });
    assert.equal(env.sharedValues.has("$undo"), false, modifier);
  }
  press({ key: "?", shiftKey: true });
  assert.equal(env.sharedValues.get("$help")!.kind, "key");
  press({ key: "+" });
  assert.equal(env.sharedValues.has("$plus"), false, "explicit Shift is required");
  press({ key: "+", shiftKey: true });
  assert.equal(env.sharedValues.get("$plus")!.kind, "key");
  press({ key: " ", shiftKey: true });
  assert.equal(env.sharedValues.has("$space"), false, "Space is not a symbol");
  press({ code: "KeyK", metaKey: true, shiftKey: true });
  assert.equal(env.sharedValues.has("$code"), false, "code-only bindings are exact");
  press({ code: "KeyK", metaKey: true });
  assert.equal(env.sharedValues.get("$code")!.kind, "key");
});

for (const nextPage of [false, true]) {
  test(`page disposal cancels a delayed controller mount (next page: ${nextPage})`, async () => {
    const env = createContext({ inputPath: "/gosx/bootstrap-controller-input.js" });
    let loaded!: (value?: unknown) => void;
    env.context.loadScriptTag = () => new Promise(resolve => { loaded = resolve; });
    const manifest = (value: string) => ({ controllers: [{ id: "page-controller", config: {
      outputs: [{ name: "view", signal: "$view", initial: value }],
      storage: { namespace: "prefs" },
    } }] });
    const oldMount = env.context.window.__test_mountAllControllers(manifest("old"));
    await env.context.window.__gosx_dispose_page();
    const inputSource = transpileRuntimeSource("../runtime/host/controller-input.ts");
    vm.runInContext(inputSource, env.context);
    if (nextPage) await env.context.window.__test_mountAllControllers(manifest("new"));
    loaded();
    await oldMount;
    assert.deepEqual(env.writes.map(write => write.value), nextPage ? ["new"] : []);
    assert.equal(env.context.window.__gosx.controllers?.size || 0, nextPage ? 1 : 0);
  });
}

test("declarative controller handles signals, keys, timers, fetch, storage, and dispose", async () => {
  const env = createContext({ inputPath: "/gosx/bootstrap-controller-input.js" });
  const manifest = {
    controllers: [{
      id: "gosx-controller-0",
      config: {
        name: "prefs",
        root: "#app",
        inputs: [{ name: "theme", signal: "$theme", output: "events" }],
        outputs: [{ name: "events", signal: "$events", initial: { ready: true } }],
        keys: [{ code: "KeyK", modifiers: ["meta"], output: "events", preventDefault: true }],
        timers: [{ name: "pulse", output: "events", everyMs: 10, payload: { n: 1 } }],
        resources: [{ name: "settings", url: "/api/settings", output: "events" }],
        storage: {
          namespace: "prefs",
          load: [{ key: "theme", output: "events" }],
          save: [{ key: "theme", signal: "$theme" }],
        },
      },
    }],
  };

  await env.context.window.__test_mountAllControllers(manifest);
  await drainMicrotasks();

  assert.equal(env.context.window.__gosx.controllers!.size, 1);
  assert.deepEqual(env.writes[0], { signal: "$events", value: { ready: true } });
  assert.equal(env.writes.some((entry) => entry.value.kind === "input" && entry.value.value === "dark"), true);
  assert.equal(env.writes.some((entry) => entry.value.kind === "resource" && entry.value.result!.data.ok === true), true);
  assert.equal(env.writes.some((entry) => entry.value.kind === "storage" && entry.value.value === "light"), true);

  const keyEvent = {
    type: "keydown",
    code: "KeyK",
    key: "k",
    metaKey: true,
    preventDefaultCalled: false,
    preventDefault() { this.preventDefaultCalled = true; },
  };
  env.document.dispatchEvent(keyEvent);
  assert.equal(keyEvent.preventDefaultCalled, true);
  assert.equal(env.writes.at(-1)!.value.kind, "key");

  env.timers[0]();
  assert.equal(env.writes.at(-1)!.value.kind, "timer");
  assert.equal(env.writes.at(-1)!.value.payload!.n, 1);

  env.context.setSharedSignalValue("$theme", "blue");
  assert.equal(env.storage.get("prefs:theme"), JSON.stringify("blue"));

  env.context.window.__gosx_dispose_controller("gosx-controller-0");
  const count = env.writes.length;
  env.document.dispatchEvent({ type: "keydown", code: "KeyK", key: "k", metaKey: true });
  assert.equal(env.writes.length, count);
  assert.equal(env.aborts.every((controller) => controller.signal.aborted), false);
});

test("controller event payloads preserve raw values and Boolean flags", async () => {
  const env = createContext();
  env.button.dataset = { tile: "end" };
  await env.context.window.__test_mountAllControllers({ controllers: [{ id: "events", config: {
    events: [{ type: "pick", target: "button", output: "$intent" }],
  } }] });
  env.document.dispatchEvent({
    type: "pick", target: env.button, key: "Enter", code: "Enter",
    altKey: 0, ctrlKey: 1, metaKey: false, shiftKey: true, repeat: "",
    detail: { tile: "end" }, pointerId: 0, clientX: 0, clientY: 12,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(env.writes.at(-1)!.value.event)), {
    type: "pick", key: "Enter", code: "Enter",
    altKey: false, ctrlKey: true, metaKey: false, shiftKey: true, repeat: false,
    detail: { tile: "end" }, pointerId: 0, clientX: 0, clientY: 12,
    target: { dataset: { tile: "end" }, id: "save", name: "", value: "clicked", checked: false, text: "" },
  });
  env.document.dispatchEvent({ type: "pick", target: env.button });
  const sparse = JSON.parse(JSON.stringify(env.writes.at(-1)!.value.event));
  assert.deepEqual(sparse, {
    type: "pick", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false,
    target: { dataset: { tile: "end" }, id: "save", name: "", value: "clicked", checked: false, text: "" },
  });
});

test("controller resource refresh and polling release completed AbortControllers", async () => {
  const pendingFetches: { signal: { aborted: boolean }; resolve(): void }[] = [];
  const env = createContext({
    fetch: (url, init) => {
      assert.equal(url, "https://example.test/api/settings");
      assert.equal(init.credentials, "same-origin");
      let resolveFetch!: (response: unknown) => void;
      const promise = new Promise((resolve) => {
        resolveFetch = resolve;
      });
      pendingFetches.push({
        signal: init.signal,
        resolve() {
          resolveFetch({
            ok: true,
            status: 200,
            statusText: "OK",
            headers: { get: () => "application/json" },
            text: async () => JSON.stringify({ ok: true }),
          });
        },
      });
      return promise;
    },
  });
  const manifest = {
    controllers: [{
      id: "gosx-controller-0",
      config: {
        name: "prefs",
        resources: [{
          name: "settings",
          url: "/api/settings",
          output: "events",
          immediate: false,
          pollMs: 10,
          refreshSignal: "$refreshSettings",
        }],
        outputs: [{ name: "events", signal: "$events" }],
      },
    }],
  };

  await env.context.window.__test_mountAllControllers(manifest);
  const record = env.context.window.__gosx.controllers!.get("gosx-controller-0")!;
  assert.equal(record.abortControllers.length, 0);

  env.timers[0]();
  env.context.setSharedSignalValue("$refreshSettings", 1);
  env.context.setSharedSignalValue("$refreshSettings", 2);
  assert.equal(pendingFetches.length, 3);
  assert.equal(pendingFetches[0].signal.aborted, true);
  assert.equal(pendingFetches[1].signal.aborted, true);
  assert.equal(record.abortControllers.length, 3);

  for (const pending of pendingFetches) {
    pending.resolve();
  }
  await drainMicrotasks();
  assert.equal(record.abortControllers.length, 0);
  assert.equal(Object.keys(record.resourceAbort).length, 0);
  assert.equal(env.writes.filter((entry) => entry.value.kind === "resource").length, 1);

  for (let i = 0; i < 5; i += 1) {
    env.timers[0]();
    pendingFetches.at(-1)!.resolve();
    await drainMicrotasks();
    assert.equal(record.abortControllers.length, 0);
    assert.equal(Object.keys(record.resourceAbort).length, 0);
  }
});
