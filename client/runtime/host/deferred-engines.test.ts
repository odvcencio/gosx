const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transpileRuntimeSource } = require("../../js/runtime-source.ts");

const source = transpileRuntimeSource("../runtime/host/deferred-engines.ts");
const tail = fs.readFileSync(path.join(__dirname, "../../js/bootstrap-src/26-runtime-tail.ts"), "utf8");
const mounting = fs.readFileSync(path.join(__dirname, "../../js/bootstrap-src/30b-tail-engine-mounting.ts"), "utf8");
const tick = () => new Promise(resolve => setImmediate(resolve));
type EngineEntry = { id: string; mountId: string; component: string; deferUntil?: string; deferUntilOpen?: boolean };
type Records = Array<{ target: unknown; isIntersecting: boolean }>;
type FakeObserver = {
  callback: (records: Records) => void;
  options: { rootMargin?: string };
  disconnected: boolean;
  target: unknown;
  fire(isIntersecting: boolean, target?: unknown): void;
};
const entry: EngineEntry = { id: "scene", mountId: "scene-root", component: "GoSXScene3D", deferUntil: "visible" };

function boot({ noObserver = false, closed = false, loadFeature = (): Promise<unknown> => Promise.resolve() }: { noObserver?: boolean; closed?: boolean; loadFeature?: () => Promise<unknown> } = {}) {
  const observers: FakeObserver[] = [], calls: Array<[string, string]> = [], toggles = new Set<() => void>();
  const details = {
    tagName: "DETAILS", parentElement: null, open: !closed,
    addEventListener: (_: string, callback: () => void) => toggles.add(callback),
    removeEventListener: (_: string, callback: () => void) => toggles.delete(callback),
  };
  const mount = { parentElement: details };
  let currentMount = mount;
  const context = vm.createContext({
    window: { __gosx: {} }, console,
    document: { getElementById: () => currentMount },
    setTimeout, clearTimeout,
    IntersectionObserver: noObserver ? undefined : class implements FakeObserver {
      callback: FakeObserver["callback"];
      options: FakeObserver["options"];
      disconnected: boolean;
      target: unknown;
      constructor(callback: FakeObserver["callback"], options: FakeObserver["options"]) {
        this.callback = callback;
        this.options = options;
        this.disconnected = false;
        observers.push(this);
      }
      observe(target: unknown) { this.target = target; }
      disconnect() { this.disconnected = true; }
      // Deliberately deliver queued records even after disconnect.
      fire(isIntersecting: boolean, target: unknown = this.target) { this.callback([{ target, isIntersecting }]); }
    },
    mountEngine: (value: EngineEntry) => { calls.push(["mount", value.id]); return Promise.resolve(); },
    resolveEngineMount: () => currentMount,
    ensureBootstrapFeature: (name: string) => { calls.push(["feature", name]); return loadFeature(); },
  });
  vm.runInContext(source, context, { filename: "deferred-engines.ts" });
  const helper = vm.runInContext("installDeferredEngines()", context);
  return {
    helper, observers, calls, context, mount, toggles,
    start: (value: EngineEntry = entry) => helper.start(value, context.mountEngine, context.resolveEngineMount, context.ensureBootstrapFeature),
    open() { details.open = true; for (const callback of Array.from(toggles)) callback(); },
    replace() { currentMount = { parentElement: details }; },
  };
}

test("visible engines wait for an intersecting mount one viewport ahead", async () => {
  const page = boot();
  assert.equal(page.start(), null);
  assert.equal(page.helper.has(entry.id), true);
  assert.deepEqual(page.calls, []);
  const observer = page.observers[0];
  assert.equal(observer.target, page.mount);
  assert.equal(observer.options.rootMargin, "100% 0px");
  observer.fire(false);
  observer.fire(true, {});
  assert.deepEqual(page.calls, [], "neither an offscreen mount nor another target starts work");
  observer.fire(true);
  await tick();
  assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
  assert.equal(observer.disconnected, true);
  assert.equal(page.helper.has(entry.id), false);
  assert.equal(page.observers.length, 1, "chunk completion does not rearm the visibility gate");
  observer.fire(true);
  await tick();
  assert.equal(page.calls.length, 2, "a queued notification cannot mount twice");
});

test("a non-Scene3D engine also mounts only after visibility", async () => {
  const page = boot();
  page.start({ ...entry, component: "Surface" });
  assert.deepEqual(page.calls, []);
  page.observers[0].fire(true);
  await tick();
  assert.deepEqual(page.calls, [["mount", "scene"]]);
});

test("clear disconnects observers and cancels queued notifications across navigation", async () => {
  const page = boot();
  page.start();
  const previous = page.observers[0];
  page.helper.clear();
  assert.equal(previous.disconnected, true);
  assert.equal(page.helper.has(entry.id), false);
  previous.fire(true);
  await tick();
  assert.deepEqual(page.calls, []);
  page.start();
  assert.equal(page.observers.length, 2);
  previous.fire(true);
  assert.deepEqual(page.calls, []);
  page.observers[1].fire(true);
  await tick();
  assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
});

test("clear during a Scene3D download prevents the outgoing page from mounting", async () => {
  let finish: () => void = () => { throw new Error("feature load never started"); };
  const page = boot({ loadFeature: () => new Promise<void>(resolve => { finish = resolve; }) });
  page.start();
  page.observers[0].fire(true);
  assert.deepEqual(page.calls, [["feature", "scene3d"]]);
  page.helper.clear();
  finish();
  await tick();
  assert.deepEqual(page.calls, [["feature", "scene3d"]]);
  assert.equal(page.helper.has(entry.id), false);
  page.start();
  assert.equal(page.observers.length, 2, "the next page must pass its own visibility gate");
  page.helper.clear();
});

test("visibility and closed disclosure gates must both pass", async () => {
  const page = boot({ closed: true });
  page.start({ ...entry, deferUntilOpen: true });
  assert.equal(page.observers.length, 0);
  assert.equal(page.toggles.size, 1);
  page.open();
  assert.equal(page.toggles.size, 0);
  assert.deepEqual(page.calls, []);
  page.observers[0].fire(true);
  await tick();
  assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
});

test("without IntersectionObserver, visible engines mount immediately", async () => {
  const page = boot({ noObserver: true });
  await page.start();
  assert.equal(page.observers.length, 0);
  assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
});

test("without IntersectionObserver, the disclosure gate still applies", async () => {
  const page = boot({ noObserver: true, closed: true });
  page.start({ ...entry, deferUntilOpen: true });
  assert.deepEqual(page.calls, []);
  page.open();
  await tick();
  assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
});

test("an absent or unknown deferUntil preserves eager mounting", async () => {
  for (const deferUntil of [undefined, "unknown"]) {
    const page = boot();
    await page.start({ ...entry, deferUntil });
    assert.equal(page.observers.length, 0);
    assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
  }
});

test("a notification for an outgoing mount cannot start a replacement", async () => {
  const page = boot();
  page.start();
  page.replace();
  page.observers[0].fire(true);
  await tick();
  assert.deepEqual(page.calls, []);
  page.helper.clear();
  assert.equal(page.observers[0].disconnected, true);
});

test("restarting a pending visibility gate cancels its previous observer", async () => {
  const page = boot();
  page.start();
  page.start();
  assert.equal(page.observers[0].disconnected, true);
  page.observers[0].fire(true);
  assert.deepEqual(page.calls, []);
  page.observers[1].fire(true);
  await tick();
  assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
});

// Exercise the bootstrap entry points from source: generated bundles are
// intentionally left to the coordinator's separate regeneration commit.
function loadFunction(text: string, name: string, context: object) {
  const match = text.match(new RegExp("  (?:async )?function " + name + "\\([\\s\\S]*?\\n  }\\n"));
  if (!match) throw new Error(name + " must exist in bootstrap sources");
  vm.runInContext(match[0], context);
}

test("bootstrap selects deferred support and delays Scene3D feature loading", async () => {
  const page = boot();
  const synced: boolean[] = [];
  Object.assign(page.context, {
    manifestNeedsIslandsFeature: () => false,
    manifestNeedsTextLayoutFeature: () => false,
    syncDeferredSceneScriptConfig: () => synced.push(true),
  });
  let board: object | null = null;
  Object.assign(page.context.document, { querySelector: () => board });
  loadFunction(tail, "manifestFeatureNames", page.context);
  loadFunction(tail, "ensureManifestFeatures", page.context);
  const names = (engines: EngineEntry[]) => Array.from(page.context.manifestFeatureNames({ engines }));
  assert.deepEqual(names([entry]), ["engines", "deferred-engines"]);
  assert.deepEqual(names([{ ...entry, deferUntil: undefined }]), ["engines", "scene3d"]);
  assert.deepEqual(names([{ ...entry, deferUntil: "unknown" }]), ["engines", "scene3d"]);
  assert.deepEqual(names([{ ...entry, deferUntil: undefined, deferUntilOpen: true }]), ["engines", "deferred-engines"]);
  assert.deepEqual(names([entry, { ...entry, id: "hero", deferUntil: undefined }]), ["engines", "deferred-engines", "scene3d"]);
  await page.context.ensureManifestFeatures({ engines: [entry] });
  assert.deepEqual(synced, [true], "soft navigation refreshes deferred Scene3D chunk metadata");
  assert.deepEqual(page.calls, [["feature", "engines"], ["feature", "deferred-engines"]]);
  board = {};
  await page.context.ensureManifestFeatures({ engines: [entry] });
  assert.deepEqual(page.calls.slice(2), [["feature", "engine-surfaces"], ["feature", "engines"], ["feature", "deferred-engines"]], "a page with a canvas board asks for its file early");
});

test("bootstrap routes visible entries through the gate and preserves preflight errors", async () => {
  const page = boot();
  loadFunction(mounting, "startManifestEngine", page.context);
  assert.equal(page.context.startManifestEngine(entry, null), null);
  assert.deepEqual(page.calls, []);
  page.observers[0].fire(true);
  await tick();
  assert.deepEqual(page.calls, [["feature", "scene3d"], ["mount", "scene"]]);
  page.helper.clear();
  await page.context.startManifestEngine(entry, new Error("preflight failed"));
  assert.equal(page.observers.length, 1, "preflight errors bypass the gate");
  assert.equal(page.calls.length, 3);
});
