"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { FakeElement, FakeResizeObserver, FakeMutationObserver } = require("./runtime-test-harness.ts");

function harness() {
  const source = fs.readFileSync(require.resolve("./bootstrap-src/26b3-feature-engine-surfaces.ts"), "utf8");
  const sizingStart = source.indexOf("function _canvasDeclaredSize(");
  const sizingEnd = source.indexOf("// _ensureSurfaceCanvas", sizingStart);
  const disposeStart = source.indexOf("function _disposeEngineSurface(");
  const disposeEnd = source.indexOf("function paintEngineSurfaceMissing(", disposeStart);
  const timers = new Map();
  let next = 0;
  const context: import("node:vm").Context = {
    window: { devicePixelRatio: 1 }, surfaceInstances: new Map(),
    setTimeout(callback: () => void) { const id = ++next; timers.set(id, callback); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(sizingStart, sizingEnd) + source.slice(disposeStart, disposeEnd), context);
  const ancestor = new FakeElement("div", null);
  ancestor.clientWidth = 800;
  ancestor.clientHeight = 600;
  const canvas = new FakeElement("canvas", null);
  canvas.setAttribute("width", "640");
  canvas.setAttribute("height", "400");
  ancestor.appendChild(canvas);
  canvas.getBoundingClientRect = () => ({ width: 0, height: 0 });
  const observer = new FakeResizeObserver(() => context._initEngineSurfaceCanvasSize(canvas));
  canvas.__gosxResizeObserver = observer;
  context.surfaceInstances.set("board", { canvas, kind: "canvas2d", listeners: [], resizeObserver: observer });
  return { context, timers, canvas, ancestor, observer,
    flush() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach((fn) => fn()); } };
}

test("canvas recovery defers ancestor observation beyond resize delivery", async () => {
  const h = harness();
  h.observer.trigger([h.canvas]);
  assert.equal(h.canvas.width, 640, "fallback keeps the authored width cap");
  assert.equal(h.canvas.height, 400, "fallback keeps the authored height cap");
  assert.equal(h.observer.targets.size, 0, "no shallower target during descendant delivery");
  await Promise.resolve();
  assert.equal(h.observer.targets.size, 0, "microtasks still belong to the current delivery cycle");
  h.observer.trigger([h.canvas]);
  assert.equal(h.timers.size, 1, "repeated recovery coalesces ancestor registration");
  h.flush();
  assert.ok(h.observer.targets.has(h.ancestor));
});

test("canvas disposal cancels ancestor registration and rejects late callbacks", () => {
  const h = harness();
  h.observer.trigger([h.canvas]);
  const pending = [...h.timers.values()][0];
  h.context._disposeEngineSurface("board");
  assert.equal(h.timers.size, 0);
  pending();
  assert.equal(h.observer.targets.size, 0);
  assert.equal(h.context.surfaceInstances.size, 0);
});

test("a canvas with a real CSS box keeps its direct sizing path", () => {
  const h = harness();
  h.canvas.getBoundingClientRect = () => ({ width: 320, height: 200 });
  h.context.window.devicePixelRatio = 2;
  h.observer.trigger([h.canvas]);
  assert.equal(h.canvas.width, 640);
  assert.equal(h.canvas.height, 400);
  assert.equal(h.timers.size, 0);
});

// --- engine surface lifecycle: late hydration, props decoding, removal -----
// (F4/F5/F6) These slice the real functions out of
// 26b3-feature-engine-surfaces.ts, mirroring the harness above, and stub only
// their page-level collaborators.

const path = require("node:path");
const enginesSource = () => fs.readFileSync(path.join(__dirname, "bootstrap-src", "26b3-feature-engine-surfaces.ts"), "utf8");

function mountHarness(options: { fetch?: () => Promise<{ ok: boolean; arrayBuffer: () => Promise<ArrayBufferLike> }>; props?: { b64?: string } } = {}) {
  const source = enginesSource();
  const decodeStart = source.indexOf("function _decodeBase64Props(");
  const bridgeStart = source.indexOf("function _bridgeEngineSurfaceEvents(", decodeStart);
  const propsStart = source.indexOf("function decodeSurfaceProps(", decodeStart);
  const propsEnd = source.indexOf("// mountSurfaceKind hydrates", propsStart);
  const calls: { hydrate: { id: string; component: string; propsJSON: string; format: unknown; target: unknown }[]; bridge: string[]; raf: string[]; missing: string[] } = { hydrate: [], bridge: [], raf: [], missing: [] };
  const canvas = new FakeElement("canvas", null);
  const surfaceInstances = new Map();
  let resolveFetch!: (value: { ok: boolean; arrayBuffer: () => Promise<ArrayBufferLike> }) => void;
  const fetchPromise = new Promise<{ ok: boolean; arrayBuffer: () => Promise<ArrayBufferLike> }>((resolve) => { resolveFetch = resolve; });
  const context = {
    window: {
      __gosx_hydrate_engine_surface(id: string, component: string, propsJSON: string, programData: unknown, format: unknown, target: unknown) {
        calls.hydrate.push({ id, component, propsJSON, format, target });
        return "";
      },
    },
    surfaceInstances,
    nextSurfaceID: () => "surface-1",
    _ensureSurfaceCanvas: () => canvas,
    _bridgeEngineSurfaceEvents: (id: string) => calls.bridge.push(id),
    _startEngineSurfaceRAF: (id: string) => calls.raf.push(id),
    paintEngineSurfaceMissing: (el: unknown, name: string) => calls.missing.push(name),
    fetch: options.fetch || (() => fetchPromise),
    atob, btoa, TextDecoder, Uint8Array, console: { warn() {}, error() {}, log() {} },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(decodeStart, bridgeStart) + source.slice(propsStart, propsEnd), context);
  const props = options.props || {};
  const placeholder = {
    getAttribute(name: string) {
      const attrs: Record<string, string> = {
        "data-gosx-engine-component": "Demo",
        "data-gosx-engine-bytecode": "/program.json",
        "data-gosx-engine-props": props.b64 || "",
        "data-gosx-engine-status": "",
      };
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
  return { context, calls, canvas, surfaceInstances, placeholder, resolveFetch };
}

test("an engine surface does not hydrate after page disposal during its fetch", async () => {
  const h = mountHarness();
  const mounting = (h.context as unknown as { mountEngineSurface: (placeholder: unknown) => Promise<unknown> }).mountEngineSurface(h.placeholder);
  // Page disposal during the pending fetch: the instance is marked disposed
  // and removed from surfaceInstances (what _disposeEngineSurface does).
  const instance = h.surfaceInstances.get("surface-1");
  assert.ok(instance, "mount registers the pending instance");
  instance.disposed = true;
  h.surfaceInstances.delete("surface-1");
  h.resolveFetch!({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
  await mounting;
  assert.equal(h.calls.hydrate.length, 0, "no WASM instance may hydrate after disposal");
  assert.equal(h.calls.bridge.length, 0, "no observers may attach after disposal");
  assert.equal(h.calls.raf.length, 0);
});

test("base64 engine props decode as UTF-8 in both mount paths", async () => {
  const original = JSON.stringify({ label: "café", icon: "☕" });
  const b64 = Buffer.from(original, "utf8").toString("base64");
  const h = mountHarness({
    props: { b64 },
    fetch: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer }),
  });
  await (h.context as unknown as { mountEngineSurface: (placeholder: unknown) => Promise<unknown> }).mountEngineSurface(h.placeholder);
  assert.equal(h.calls.hydrate.length, 1);
  assert.equal(JSON.parse(h.calls.hydrate[0].propsJSON).label, "café");
  assert.equal(JSON.parse(h.calls.hydrate[0].propsJSON).icon, "☕");
  // The surface-kind path shares the decoder; the raw-JSON path is preserved.
  assert.equal((h.context as unknown as { decodeSurfaceProps: (props: string, component: string) => string }).decodeSurfaceProps(b64, "Demo"), original);
  assert.equal((h.context as unknown as { decodeSurfaceProps: (props: string, component: string) => string }).decodeSurfaceProps(original, "Demo"), original);
});

function removalHarness() {
  const source = enginesSource();
  const disposeStart = source.indexOf("function _disposeEngineSurface(");
  const disposeEnd = source.indexOf("function paintEngineSurfaceMissing(", disposeStart);
  const root = new FakeElement("html", null);
  const wrapper = new FakeElement("div", null);
  const parent = new FakeElement("div", null);
  const canvas = new FakeElement("canvas", null);
  canvas.clientWidth = 100;
  canvas.clientHeight = 100;
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  root.appendChild(wrapper);
  wrapper.appendChild(parent);
  parent.appendChild(canvas);
  const surfaceInstances = new Map();
  const disposed: string[] = [];
  const context = {
    window: { devicePixelRatio: 1, __gosx_dispose_engine_surface(id: string) { disposed.push(id); } },
    document: {
      documentElement: root,
      contains(node: import("./runtime-test-harness.ts").FakeNode | null) { return root.contains(node); },
      createElement(tag: string) { return new FakeElement(tag, null); },
      body: root,
    },
    surfaceInstances,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: FakeMutationObserver,
    modBits: () => 0,
    _initEngineSurfaceCanvasSize() {},
    cancelEngineFrame() {},
    clearTimeout, setTimeout,
    console: { warn() {}, error() {}, log() {} },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(disposeStart, disposeEnd), context);
  return { source, context, root, wrapper, parent, canvas, surfaceInstances, disposed };
}

test("removing a surface's enclosing wrapper disposes the engine surface", () => {
  const h = removalHarness();
  const bridgeStart = h.source.indexOf("function _bridgeEngineSurfaceEvents(");
  const bridgeEnd = h.source.indexOf("function _startEngineSurfaceRAF(", bridgeStart);
  vm.runInContext(h.source.slice(bridgeStart, bridgeEnd), h.context);
  const instance: { canvas: unknown; listeners: unknown[]; observer: { options: { target: unknown; options: { subtree: boolean } }[]; trigger: () => void } | null; resizeObserver: unknown; raf: number; disposed: boolean; kind?: string } = { canvas: h.canvas, listeners: [], observer: null, resizeObserver: null, raf: 0, disposed: false };
  h.surfaceInstances.set("surface-1", instance);
  (h.context as unknown as { _bridgeEngineSurfaceEvents: (id: string, canvas: unknown, instance: unknown) => void })._bridgeEngineSurfaceEvents("surface-1", h.canvas, instance);
  assert.ok(instance.observer, "bridge installs a mutation observer");
  assert.equal(instance.observer!.options[0].target, h.root, "observer watches a stable document ancestor");
  assert.equal(instance.observer!.options[0].options.subtree, true);
  h.root.removeChild(h.wrapper);
  instance.observer!.trigger();
  assert.equal(h.surfaceInstances.has("surface-1"), false, "surface is disposed when its wrapper leaves the document");
  assert.deepEqual(h.disposed, ["surface-1"]);
});

test("removing a canvas board's enclosing wrapper disposes the board surface", () => {
  const h = removalHarness();
  const boardStart = h.source.indexOf("const CANVAS_EVENT_PAN =");
  const boardEnd = h.source.indexOf("// mountAllSurfaceKinds", boardStart);
  vm.runInContext(h.source.slice(boardStart, boardEnd), h.context);
  const instance: { canvas: unknown; listeners: unknown[]; observer: { options: { target: unknown; options: { subtree: boolean } }[]; trigger: () => void } | null; resizeObserver: unknown; raf: number; disposed: boolean; kind?: string } = { canvas: h.canvas, listeners: [], observer: null, resizeObserver: null, raf: 0, disposed: false, kind: "canvas2d" };
  h.surfaceInstances.set("board-1", instance);
  (h.context as unknown as { _bridgeCanvasBoardEvents: (id: string, canvas: unknown, instance: unknown) => void })._bridgeCanvasBoardEvents("board-1", h.canvas, instance);
  assert.ok(instance.observer, "bridge installs a mutation observer");
  assert.equal(instance.observer!.options[0].target, h.root, "observer watches a stable document ancestor");
  assert.equal(instance.observer!.options[0].options.subtree, true);
  h.root.removeChild(h.wrapper);
  instance.observer!.trigger();
  assert.equal(h.surfaceInstances.has("board-1"), false, "board is disposed when its wrapper leaves the document");
});
