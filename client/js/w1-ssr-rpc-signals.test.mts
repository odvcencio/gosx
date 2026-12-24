import test from "node:test";
import { hostFragmentScope } from "./host-test-source.ts";
import { createRequire } from "node:module";
const { transpileRuntimeSource } = createRequire(import.meta.url)("./runtime-source.ts");
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const hostDir = path.join(__dirname, "..", "runtime", "host");

const compatSrc = hostFragmentScope;
const requestSrc = transpileRuntimeSource("../runtime/host/request.ts");
const actionsSrc = transpileRuntimeSource("../runtime/host/actions.ts");
const streamSrc = transpileRuntimeSource("../runtime/host/stream.ts");
const regionsSrc = transpileRuntimeSource("../runtime/host/regions.ts");
const gsxrSrc = transpileRuntimeSource("../runtime/host/gsxr.ts");
const textLayoutSrc = transpileRuntimeSource("./bootstrap-src/00-textlayout.ts", fs.readFileSync(path.join(__dirname, "bootstrap-src", "00-textlayout.ts"), "utf8") + "\n})();\n");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

interface FakeElement {
  nodeType: number; tagName: string; _attrs: Map<string, string>;
  disabled: boolean; isConnected: boolean;
  textContent: string; innerHTML: string; className: string;
  childNodes: FakeElement[]; parentNode: FakeElement | null;
  hasAttribute(name: string): boolean; getAttribute(name: string): string | null | undefined;
  setAttribute(name: string, val: unknown): void; removeAttribute(name: string): void;
  matches(sel: string): boolean; closest(sel: string): FakeElement | null;
  querySelector(sel: string): FakeElement | null; querySelectorAll(sel: string): FakeElement[];
  appendChild(c: FakeElement): FakeElement;
  focus(): void;
}
function makeElement(tag = "div", attrs: Record<string, string> = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const el: FakeElement = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    _attrs: attrMap,
    disabled: false,
    isConnected: true,
    textContent: "",
    innerHTML: "",
    className: attrs.class || "",
    childNodes: [],
    parentNode: null,
    hasAttribute(name) {
      return attrMap.has(name);
    },
    getAttribute(name) {
      return attrMap.has(name) ? attrMap.get(name) : null;
    },
    setAttribute(name, val) {
      attrMap.set(name, String(val));
      if (name === "class") this.className = String(val);
    },
    removeAttribute(name) {
      attrMap.delete(name);
      if (name === "class") this.className = "";
    },
    matches(sel) {
      if (sel === "form[data-gosx-action]") return this.tagName === "FORM" && this.hasAttribute("data-gosx-action");
      if (sel.startsWith("[") && sel.endsWith("]")) return this.hasAttribute(sel.slice(1, -1));
      return false;
    },
    closest(sel) {
      let cur: FakeElement | null = this;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild(c) { this.childNodes.push(c); return c; },
    focus() {},
  };
  return el;
}

interface PageEvent { type: string; detail?: unknown }
interface FetchOptions { headers: Record<string, string> }
type FetchImpl = (url: string, opts: FetchOptions) => Promise<object>;
type ActionListener = (event: { type?: string; target?: FakeElement; preventDefault?(): void }) => void;
interface FakeDocument {
  baseURI: string; readyState: string; head: FakeElement; documentElement: FakeElement;
  createElement(tag: string): FakeElement;
  addEventListener(type: string, fn: ActionListener): void; removeEventListener(type: string, fn: ActionListener): void;
  dispatchEvent(evt: PageEvent): void;
  querySelector(sel: string): object | null; querySelectorAll(sel: string): FakeElement[];
}

function createActionEnv(fetchImpl: FetchImpl) {
  const listeners: Record<string, ActionListener[]> = {};
  const events: PageEvent[] = [];
  const targets = new Map();
  class CustomEvent {
    declare type: string; declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const document: FakeDocument = {
    baseURI: "https://app.example/",
    readyState: "complete",
    head: makeElement("head"),
    documentElement: makeElement("html"),
    createElement(tag) {
      return makeElement(tag);
    },
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent(evt) {
      events.push(evt);
      for (const fn of listeners[evt.type] || []) fn(evt);
    },
    querySelector(sel) {
      return targets.get(sel) || null;
    },
    querySelectorAll() { return []; },
  };
  const ctx: Context = {
    console,
    URL,
    URLSearchParams,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Error,
    CustomEvent,
    Promise,
    gosxLowEndHardware: false,
    fetch: fetchImpl,
    document,
    window: {
      location: { href: "https://app.example/", origin: "https://app.example" },
      document,
      fetch: fetchImpl,
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext([compatSrc, textLayoutSrc, requestSrc, actionsSrc].join("\n"), ctx);
  return { ctx, listeners, events, targets, document };
}

test("actions.ts snapshots and rolls back signals and DOM on HTTP failure and network rejection", async () => {
  let resolveFetch!: (response: object) => void;
  let rejectNext = false;
  const fetchImpl = (): Promise<object> => {
    if (rejectNext) return Promise.reject(new Error("offline"));
    return new Promise((res) => { resolveFetch = res; });
  };
  const env = createActionEnv(fetchImpl);
  const { ctx, listeners, events, targets } = env;

  // Pre-seed $likes = 10; leave $status unset before optimistic action.
  ctx.window.__gosx_notify_shared_signal("$likes", "10");
  const observedLikes: unknown[] = [];
  ctx.window.__gosx_subscribe_shared_signal("$likes", (v: unknown) => observedLikes.push(v), { immediate: false });

  const counterEl = makeElement("span", { id: "like-count", "aria-pressed": "false", class: "btn" });
  counterEl.textContent = "10 likes";
  targets.set("#like-count", counterEl);

  const btn = makeElement("button", {
    "data-gosx-action": "POST /api/like",
    "data-gosx-action-signal": "$likes",
    "data-gosx-optimistic-signals": JSON.stringify({ "$likes": 11, "$status": "saving" }),
    "data-gosx-optimistic-target": "#like-count",
    "data-gosx-optimistic-text": "11 likes",
    "data-gosx-optimistic-class": "is-liked",
    "data-gosx-optimistic-attr": "aria-pressed:true;data-temp:1",
  });

  for (const fn of listeners.click) {
    fn({ target: btn, preventDefault() {} });
  }

  // Immediately after click (before fetch resolves), optimistic state is live.
  assert.equal(ctx.window.__gosx.sharedSignals.values.get("$likes"), 11);
  assert.equal(ctx.window.__gosx.sharedSignals.values.get("$status"), "saving");
  assert.equal(counterEl.textContent, "11 likes");
  assert.equal(counterEl.className, "btn is-liked");
  assert.equal(counterEl.getAttribute("aria-pressed"), "true");
  assert.equal(counterEl.getAttribute("data-temp"), "1");
  assert.equal(events.some((e) => e.type === "gosx:action:optimistic"), true);

  // Server rejects with 500 -> rollback snapshot!
  resolveFetch({
    ok: false,
    status: 500,
    json: async () => ({ ok: false, message: "db down" }),
    clone() { return this; },
  });
  await tick();
  await tick();

  assert.equal(ctx.window.__gosx.sharedSignals.values.get("$likes"), 10);
  assert.equal(ctx.window.__gosx.sharedSignals.values.has("$status"), false);
  assert.equal(counterEl.textContent, "10 likes");
  assert.equal(counterEl.className, "btn");
  assert.equal(counterEl.getAttribute("aria-pressed"), "false");
  assert.equal(counterEl.hasAttribute("data-temp"), false);
  assert.equal(events.some((e) => e.type === "gosx:action:rollback"), true);
  assert.deepEqual(observedLikes, [11, 10]);

  // Network rejection also rolls back cleanly.
  rejectNext = true;
  for (const fn of listeners.click) {
    fn({ target: btn, preventDefault() {} });
  }
  assert.equal(ctx.window.__gosx.sharedSignals.values.get("$likes"), 11);
  await tick();
  await tick();
  assert.equal(ctx.window.__gosx.sharedSignals.values.get("$likes"), 10);
  assert.equal(counterEl.textContent, "10 likes");
});

test("actions.ts commits optimistic updates, applies authoritative data, and dispatches invalidateTags to regions.ts", async () => {
  const fetches: { url: string; opts: FetchOptions }[] = [];
  const fetchImpl = (url: string, opts: FetchOptions) => {
    fetches.push({ url, opts });
    if (String(url).endsWith("/api/post")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => "" },
        json: async () => ({ ok: true, value: 42, invalidateTags: ["posts", "feed"] }),
        clone() { return this; },
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === "etag" ? '"v2"' : "") },
      text: async () => "<p>refreshed feed</p>",
    });
  };

  const env = createActionEnv(fetchImpl);
  vm.runInContext(regionsSrc, env.ctx);

  const postsRegion = makeElement("div", {
    "data-gosx-region": "",
    "data-gosx-region-url": "/fragments/posts",
    "data-gosx-region-tags": "posts",
  });
  const otherRegion = makeElement("div", {
    "data-gosx-region": "",
    "data-gosx-region-url": "/fragments/sidebar",
    "data-gosx-region-tags": "sidebar",
  });
  env.document.querySelectorAll = (sel) => (sel === "[data-gosx-region]" ? [postsRegion, otherRegion] : []);
  env.ctx.window.__gosx.regions.mount(env.document);

  env.ctx.window.__gosx_notify_shared_signal("$count", "40");
  const btn = makeElement("button", {
    "data-gosx-action": "POST /api/post",
    "data-gosx-action-signal": "$count",
    "data-gosx-optimistic-value": "41",
  });
  for (const fn of env.listeners.click) fn({ target: btn, preventDefault() {} });
  assert.equal(env.ctx.window.__gosx.sharedSignals.values.get("$count"), 41);

  await tick();
  await tick();
  await tick();

  assert.equal(env.ctx.window.__gosx.sharedSignals.values.get("$count"), 42);
  assert.equal(env.events.some((e) => e.type === "gosx:action:commit"), true);
  assert.equal(env.events.some((e) => e.type === "gosx:action:invalidate"), true);
  assert.equal(postsRegion.innerHTML, "<p>refreshed feed</p>");
  assert.equal(otherRegion.innerHTML, "");
  assert.equal(fetches.filter((f) => f.url === "/fragments/posts").length, 1);
  assert.equal(fetches.filter((f) => f.url === "/fragments/sidebar").length, 0);
});

test("actions.ts concurrent optimistic actions do not let an earlier failure clobber a newer mutation", async () => {
  const pending: ((response: object) => void)[] = [];
  const fetchImpl = () => new Promise<object>((res) => pending.push(res));
  const env = createActionEnv(fetchImpl);
  env.ctx.window.__gosx_notify_shared_signal("$v", "0");

  const btn1 = makeElement("button", {
    "data-gosx-action": "POST /a",
    "data-gosx-optimistic-signal": "$v",
    "data-gosx-optimistic-value": "1",
  });
  const btn2 = makeElement("button", {
    "data-gosx-action": "POST /b",
    "data-gosx-optimistic-signal": "$v",
    "data-gosx-optimistic-value": "2",
  });

  for (const fn of env.listeners.click) fn({ target: btn1, preventDefault() {} });
  assert.equal(env.ctx.window.__gosx.sharedSignals.values.get("$v"), 1);

  for (const fn of env.listeners.click) fn({ target: btn2, preventDefault() {} });
  assert.equal(env.ctx.window.__gosx.sharedSignals.values.get("$v"), 2);

  // First request fails after second request already superseded $v=2.
  pending[0]({ ok: false, status: 500, json: async () => ({ ok: false }), clone() { return this; } });
  await tick();
  await tick();
  assert.equal(env.ctx.window.__gosx.sharedSignals.values.get("$v"), 2);

  // Second request succeeds.
  pending[1]({ ok: true, status: 200, json: async () => ({ ok: true }), clone() { return this; } });
  await tick();
  await tick();
  assert.equal(env.ctx.window.__gosx.sharedSignals.values.get("$v"), 2);
});

test("stream.ts consumes out-of-order and nested templates via observe()", async () => {
  interface Slot { id: string; replaceWith?(frag: SlotFragment): void }
  interface SlotFragment { childNodes: Slot[] }
  type MutationHandler = ((records: { addedNodes: object[] }[]) => void) | null;
  const replacedCalls: { id: string; frag: SlotFragment }[] = [];
  const mountedRegions: string[] = [];
  const slots = new Map();
  const templates: object[] = [];
  let observerCallback = null as MutationHandler;

  class MockMutationObserver {
    constructor(cb: MutationHandler) { observerCallback = cb; }
    observe() {}
    disconnect() { observerCallback = null; }
  }
  class CustomEvent {
    declare type: string; declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; }
  }

  function createDetachedSlot(id: string) {
    return {
      nodeType: 1,
      id,
      parentNode: { replaceChild() {} },
      replaceWith(frag: SlotFragment) {
        replacedCalls.push({ id, frag });
        slots.delete(id);
        for (const child of frag.childNodes || []) {
          if (child.id) slots.set(child.id, child);
        }
      },
    };
  }

  function addSlot(id: string) {
    const slot = createDetachedSlot(id);
    slots.set(id, slot);
    return slot;
  }

  function addTemplate(targetId: string, childSlots: string[] = []) {
    const frag = {
      childNodes: childSlots.map((cid) => createDetachedSlot(cid)),
    };
    const tpl = {
      nodeType: 1,
      matches(sel: string) { return sel.includes("data-gosx-stream-template"); },
      getAttribute(name: string) { return name === "data-gosx-stream-target" ? targetId : null; },
      content: { cloneNode: () => frag },
      remove() {
        const idx = templates.indexOf(tpl);
        if (idx >= 0) templates.splice(idx, 1);
      },
    };
    templates.push(tpl);
    return tpl;
  }

  addSlot("outer-slot");
  const document = {
    body: {
      querySelectorAll: () => templates.slice(),
    },
    getElementById: (id: string) => slots.get(id) || null,
    dispatchEvent() {},
  };
  const window: Context = {
    __gosx: {
      host: {
        regions: { mount: (n: { id: string }) => mountedRegions.push(n.id) },
      },
    },
  };
  const ctx = {
    window,
    document,
    CustomEvent,
    MutationObserver: MockMutationObserver,
    queueMicrotask,
    console,
  };
  vm.createContext(ctx);
  vm.runInContext([compatSrc, streamSrc].join("\n"), ctx);

  // Child template arrives BEFORE outer slot resolves (out-of-order)!
  const childTpl = addTemplate("inner-slot", ["inner-region"]);
  const stop = ctx.window.__gosx.stream.observe(document.body);
  assert.equal(replacedCalls.length, 0);

  // Outer template arrives now; consuming outer creates inner-slot and second pass resolves inner-slot!
  const outerTpl = addTemplate("outer-slot", ["inner-slot"]);
  observerCallback!([{ addedNodes: [childTpl, outerTpl] }]);
  await tick();

  assert.deepEqual(replacedCalls.map((c) => c.id), ["outer-slot", "inner-slot"]);
  assert.deepEqual(mountedRegions, ["inner-slot", "inner-region"]);
  stop();
});

test("gsxr.ts zero-JSON binary codec and SharedArrayBuffer ring-frame protocol", () => {
  const ctx: Context = {
    console,
    Uint8Array,
    Uint32Array,
    Float32Array,
    DataView,
    ArrayBuffer,
    SharedArrayBuffer,
    Atomics,
    Map,
    Set,
    TextEncoder,
    TextDecoder,
    Math,
    Number,
    Object,
    Array,
    String,
    Error,
    BigInt,
    // Poison JSON to prove zero-JSON execution!
    JSON: {
      parse() { throw new Error("JSON.parse forbidden in GSXR"); },
      stringify() { throw new Error("JSON.stringify forbidden in GSXR"); },
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(gsxrSrc, ctx);

  const gsxr = ctx.window.__gosx.gsxr;
  interface HudState { active: boolean }
  const domUpdates: [signal: string, value: number | HudState][] = [];
  const gpuMat = new Float32Array(4);
  const gpuCallbacks: { val: unknown; name: string; id: number }[] = [];

  ctx.window.__gosx.sharedSignals = {
    values: new Map(),
    subscribers: new Map<string, Map<string, (v: never) => void>>([
      ["$hud.score", new Map([["s1", (v: number) => domUpdates.push(["score", v])]])],
      ["$hud.state", new Map([["s2", (v: HudState) => domUpdates.push(["state", v])]])],
    ]),
    nextID: 1,
  };
  const unbindVec = gsxr.bindGPUSink("$gpu.mat", gpuMat);
  const unbindCB = gsxr.bindGPUSink(7, (val: unknown, name: string, id: number) => gpuCallbacks.push({ val, name, id }));

  // 1. Variable-length GSXR v2 frame round-trip with Float32Array, int64, wide BigInt, string, nested map/array.
  const encoded = gsxr.encodeFrame([
    { id: 7, name: "$gpu.mat", targets: gsxr.TARGET_GPU, float32Vec: new Float32Array([1.5, -2.5, 3.25, 4.75]) },
    { name: "$hud.score", targets: gsxr.TARGET_DOM, value: 98765 },
    {
      name: "$hud.state",
      targets: gsxr.TARGET_ALL,
      value: {
        active: true,
        label: "GSXR-⚡",
        ratio: 0.625,
        tags: [1, "alpha", null],
        wide: (BigInt(1) << BigInt(58)) + BigInt(7),
      },
    },
  ], { sequence: 12 });

  const decoded = gsxr.decodeFrame(encoded);
  assert.equal(decoded.magic, gsxr.MAGIC);
  assert.equal(decoded.version, gsxr.FRAME_VERSION);
  assert.equal(decoded.sequence, 12);
  assert.equal(decoded.entries.length, 3);
  assert.ok(decoded.entries[0].value instanceof Float32Array);
  assert.deepEqual(Array.from(decoded.entries[0].value), [1.5, -2.5, 3.25, 4.75]);
  assert.equal(decoded.entries[2].value.label, "GSXR-⚡");
  assert.equal(decoded.entries[2].value.wide, (BigInt(1) << BigInt(58)) + BigInt(7));

  const applied = gsxr.applyBytes(encoded);
  assert.equal(applied, 3);
  assert.deepEqual(Array.from(gpuMat), [1.5, -2.5, 3.25, 4.75]);
  assert.equal(gpuCallbacks.length, 1);
  assert.deepEqual(domUpdates[0], ["score", 98765]);
  assert.equal(domUpdates[1][0], "state");
  assert.equal((domUpdates[1][1] as HudState).active, true);

  // 2. GSXR v1 SharedArrayBuffer fixed-stride ring writer + reader round-trip.
  const sab = new SharedArrayBuffer(64 + 8 * 80);
  const tbl = gsxr.createSignalTable();
  const idMat = tbl.register("$gpu.mat");
  const idScore = tbl.register("$hud.score");
  const idLabel = tbl.register("$hud.label");

  const writer = gsxr.createRingWriter(sab, 8, 20);
  assert.equal(writer.pushVec32(idMat, [9, 8, 7, 6], gsxr.TARGET_GPU), true);
  assert.equal(writer.pushInt64(idScore, -4242, gsxr.TARGET_DOM), true);
  assert.equal(writer.pushString(idLabel, "ring-ok", gsxr.TARGET_DOM), true);

  const reader = gsxr.createRingReader(tbl);
  const hdr = reader.header(sab);
  assert.equal(hdr.magic, gsxr.MAGIC);
  assert.equal(hdr.version, gsxr.RING_VERSION);
  assert.equal(hdr.head, 3);
  assert.equal(hdr.tail, 0);

  const ringCount = gsxr.applyBytes(sab, { table: tbl });
  assert.equal(ringCount, 3);
  assert.deepEqual(Array.from(gpuMat), [9, 8, 7, 6]);
  assert.equal(ctx.window.__gosx.sharedSignals.values.get("$hud.score"), -4242);
  assert.equal(ctx.window.__gosx.sharedSignals.values.get("$hud.label"), "ring-ok");

  // 3. Malformed / truncated frames fail closed cleanly.
  assert.equal(gsxr.decodeFrame(encoded.subarray(0, 10)), null);
  assert.equal(gsxr.applyBytes(new Uint8Array([0, 1, 2, 3, 2, 0, 0, 0])), -1);

  unbindVec();
  unbindCB();
});

type GsxrSignalTable = {
  registerID(id: number, name: string): boolean;
  register(name: string): number;
  name(id: number): string;
  id(name: string): number;
};
type GsxrDecodedValue = {
  "__proto__": unknown;
  nested: { "__proto__": { x: number }; [key: string]: unknown };
  [key: string]: unknown;
};
type GsxrApi = {
  TARGET_DOM: number;
  TARGET_ALL: number;
  createSignalTable(): GsxrSignalTable;
  encodeFrame(entries: Array<{ id?: number; name?: string; targets: number; value: unknown }>): Uint8Array;
  decodeFrame(bytes: Uint8Array): { entries: Array<{ value: GsxrDecodedValue }> };
  applyFrame(bytes: Uint8Array, opts: { table: GsxrSignalTable }): number;
  applyBytes(bytes: Uint8Array, opts: { skipTargets: number }): number;
  bindGPUSink(name: string, fn: () => void): () => void;
  createRingWriter(sab: SharedArrayBuffer, chunkCount: number, maxComponents: number): { pushVec32(id: number, values: number[], targets: number): boolean };
  createRingReader(table: GsxrSignalTable): { header(sab: SharedArrayBuffer): { head: number } };
};
type GsxrSharedSignals = { values: Map<string, unknown>; subscribers: Map<string, unknown> };
type GsxrContext = {
  console: Console;
  Uint8Array: typeof Uint8Array; Uint32Array: typeof Uint32Array; Float32Array: typeof Float32Array;
  DataView: typeof DataView; ArrayBuffer: typeof ArrayBuffer; SharedArrayBuffer: typeof SharedArrayBuffer;
  Atomics: typeof Atomics; Map: typeof Map; Set: typeof Set; TextEncoder: typeof TextEncoder; TextDecoder: typeof TextDecoder;
  Math: typeof Math; Number: typeof Number; Object: typeof Object; Array: typeof Array; String: typeof String; Error: typeof Error; BigInt: typeof BigInt;
  globalThis: GsxrContext;
  window: GsxrContext & { __gosx: { gsxr: GsxrApi; sharedSignals: GsxrSharedSignals } };
  __gosx: { gsxr: GsxrApi; sharedSignals: GsxrSharedSignals };
};

function loadGSXR() {
  const ctx: GsxrContext = {
    console, Uint8Array, Uint32Array, Float32Array, DataView, ArrayBuffer, SharedArrayBuffer,
    Atomics, Map, Set, TextEncoder, TextDecoder, Math, Number, Object, Array, String, Error, BigInt,
    globalThis: undefined as unknown as GsxrContext,
    window: undefined as unknown as GsxrContext["window"],
    __gosx: undefined as unknown as GsxrContext["__gosx"],
  };
  ctx.globalThis = ctx;
  ctx.window = ctx as GsxrContext["window"];
  vm.createContext(ctx);
  vm.runInContext(gsxrSrc, ctx);
  return { ctx, gsxr: ctx.window.__gosx.gsxr };
}

test("gsxr signal table rejects conflicting registerID bindings", () => {
  const { ctx, gsxr } = loadGSXR();
  ctx.window.__gosx.sharedSignals = { values: new Map<string, unknown>(), subscribers: new Map<string, unknown>() };
  const tbl = gsxr.createSignalTable();
  assert.equal(tbl.registerID(1, "a"), true);
  assert.equal(tbl.registerID(1, "a"), true, "identical registration is idempotent");
  assert.equal(tbl.registerID(1, "b"), false, "id already bound to another name");
  assert.equal(tbl.registerID(2, "a"), false, "name already bound to another id");
  assert.equal(tbl.name(1), "a");
  assert.equal(tbl.id("b"), 0);

  const bytes = gsxr.encodeFrame([{ id: 1, targets: gsxr.TARGET_DOM, value: 5 }]);
  assert.equal(gsxr.applyFrame(bytes, { table: tbl }), 1);
  assert.equal(ctx.window.__gosx.sharedSignals.values.get("a"), 5);
  assert.equal(ctx.window.__gosx.sharedSignals.values.has("b"), false);
});

test("nested gsxr delivery does not clear the outer frame target mask", () => {
  const { ctx, gsxr } = loadGSXR();
  ctx.window.__gosx.sharedSignals = { values: new Map<string, unknown>(), subscribers: new Map<string, unknown>() };
  const nested = gsxr.encodeFrame([{ name: "nested", targets: gsxr.TARGET_ALL, value: 42 }]);
  const unbind = gsxr.bindGPUSink("outer-a", () => { gsxr.applyBytes(nested, { skipTargets: 0 }); });
  const outer = gsxr.encodeFrame([
    { name: "outer-a", targets: gsxr.TARGET_ALL, value: 1 },
    { name: "outer-b", targets: gsxr.TARGET_ALL, value: 2 },
  ]);
  assert.equal(gsxr.applyBytes(outer, { skipTargets: gsxr.TARGET_DOM }), 2);
  const values = ctx.window.__gosx.sharedSignals.values;
  assert.equal(values.get("nested"), 42, "nested frame follows its own mask");
  assert.equal(values.has("outer-a"), false);
  assert.equal(values.has("outer-b"), false, "outer mask must survive the nested delivery");
  unbind();
});

test("gsxr map decoding preserves __proto__ keys and a leading U+FEFF", () => {
  const { gsxr } = loadGSXR();
  const value = JSON.parse('{"__proto__":"field","nested":{"__proto__":{"x":1}}}');
  const decoded = gsxr.decodeFrame(gsxr.encodeFrame([{ name: "m", targets: gsxr.TARGET_ALL, value }]));
  const out = decoded.entries[0].value;
  assert.equal(Object.prototype.hasOwnProperty.call(out, "__proto__"), true);
  assert.equal(out["__proto__"], "field");
  assert.equal(Object.prototype.hasOwnProperty.call(out.nested, "__proto__"), true);
  assert.equal(out.nested["__proto__"].x, 1);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);

  const objectValue = JSON.parse('{"__proto__":{"a":2}}');
  const decodedObject = gsxr.decodeFrame(gsxr.encodeFrame([{ name: "m2", targets: gsxr.TARGET_ALL, value: objectValue }]));
  assert.equal((decodedObject.entries[0].value["__proto__"] as { a: number }).a, 2);

  const decodedBOM = gsxr.decodeFrame(gsxr.encodeFrame([{ name: "s", targets: gsxr.TARGET_ALL, value: "\uFEFFtext" }]));
  assert.equal(decodedBOM.entries[0].value, "\uFEFFtext");
});

test("gsxr ring writer rejects vectors beyond the shared 16-component ceiling", () => {
  const { gsxr } = loadGSXR();
  const tbl = gsxr.createSignalTable();
  const id = tbl.register("v");
  const sab = new SharedArrayBuffer(64 + 4 * 65 * 4);
  const writer = gsxr.createRingWriter(sab, 4, 65);
  assert.equal(writer.pushVec32(id, Array.from({ length: 17 }, (_, i) => i), gsxr.TARGET_ALL), false);
  const reader = gsxr.createRingReader(tbl);
  assert.equal(reader.header(sab).head, 0, "rejected push must not advance the head");
  assert.equal(writer.pushVec32(id, Array.from({ length: 16 }, (_, i) => i + 0.5), gsxr.TARGET_ALL), true);
  assert.equal(reader.header(sab).head, 1);
});

test("gosxRequest preserves headers from a Request input alongside its explicit CSRF token", async () => {
  const fetches: Array<{ url: string; opts: { headers: Record<string, string> } }> = [];
  const env = createActionEnv((url: string, opts: { headers: Record<string, string> }) => {
    fetches.push({ url, opts });
    return Promise.resolve({ headers: { get: () => null }, url: "https://app.example/api" });
  });
  const { ctx, targets } = env;
  targets.set('meta[name="csrf-token"]', { getAttribute: () => "doc-token" });
  const gosxRequest = vm.runInContext("gosxRequest", ctx);
  const req = new Request("https://app.example/api", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "explicit-token" },
    body: JSON.stringify({ a: 1 }),
  });
  await gosxRequest(req);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].opts.headers["content-type"], "application/json");
  assert.equal(fetches[0].opts.headers["x-csrf-token"], "explicit-token");
});
