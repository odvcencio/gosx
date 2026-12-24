import test from "node:test";
import { hostProviderSource } from "./host-test-source.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import { readBuilt } from "./built-runtime.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const featureIslandsCode = readBuilt("bootstrap-feature-islands.js");

interface FakeElement {
  id: string; nodeType: number; childNodes: unknown[]; isConnected?: boolean;
  getAttribute(k: string): string | null | undefined; setAttribute(k: string, v: unknown): void;
  addEventListener(): void; removeEventListener(): void;
}
interface FakeObserver {
  cb: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void;
  options: IntersectionObserverInit; observed: FakeElement[]; disconnected: boolean;
  trigger(isIntersecting?: boolean): void;
}
interface EnvOptions { hasIntersectionObserver?: boolean; hasRequestIdleCallback?: boolean; onFetch?(url: string): void; onAOTInstantiate?(): void; }
interface IslandEntry { id: string; component: string; programRef: string; programFormat: string; hydrate?: string; }
interface PageHost { hydration: { hydrateAll(manifest: { islands: IslandEntry[] }): Promise<void> }; islands: { dispose(id: string): void }; }

function makeElement(id: string, attrs: Record<string, string> = {}): FakeElement {
  const map = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  if (id) map.set("id", id);
  return {
    id,
    nodeType: 1,
    childNodes: [],
    getAttribute(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setAttribute(k, v) {
      map.set(String(k), String(v));
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

function createHydrationEnv(elementsById: Record<string, FakeElement>, opts: EnvOptions = {}) {
  const fetches: string[] = [];
  const hydrates: Array<{ id: string; component: string; propsJSON: string; data: string | ArrayBuffer; format: string }> = [];
  const ioObservers: FakeObserver[] = [];
  const idleCallbacks: Array<() => void> = [];
  const cancelledIdles: number[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const cancelledTimers: number[] = [];
  const nodesList = Object.values(elementsById);

  const features: Record<string, (api: object) => void> = Object.create(null);
  const win: { __gosx: { reportIssue(): void; clearIssueState(): void; host?: PageHost }; [name: string]: unknown } = {
    __gosx: {
      reportIssue() {},
      clearIssueState() {},
    },
    __gosx_register_bootstrap_feature(name: string, fn: (api: object) => void) {
      features[name] = fn;
    },
    __gosx_hydrate(id: string, component: string, propsJSON: string, data: string | ArrayBuffer, format: string) {
      hydrates.push({ id, component, propsJSON, data, format });
      return "";
    },
    location: { origin: "http://localhost" },
  };

  const sandbox: Context = {
    window: win,
    globalThis: null,
    self: win,
    document: {
      getElementById(id: string) {
        return elementsById[id] || null;
      },
      querySelectorAll(sel: string) {
        if (sel === "[data-gosx-hydrate]") {
          return nodesList.filter((el) => el.getAttribute("data-gosx-hydrate") !== null);
        }
        return [];
      },
    },
    fetch: async (url: string) => {
      fetches.push(String(url));
      if (opts.onFetch) opts.onFetch(String(url));
      if (String(url).endsWith(".wasm")) {
        return {
          ok: true,
          async arrayBuffer() {
            return new ArrayBuffer(0);
          },
        };
      }
      return {
        ok: true,
        async text() {
          return "program-bytes";
        },
        async arrayBuffer() {
          return new ArrayBuffer(8);
        },
      };
    },
    WebAssembly: {
      compile: async () => ({}),
      instantiate: async () => {
        if (opts.onAOTInstantiate) opts.onAOTInstantiate();
        const mem = new WebAssembly.Memory({ initial: 1 });
        const meta = JSON.stringify({
          component: "AOTWidget",
          tags: ["div"],
          handlers: [],
          signals: [],
          inputs: [],
          bindings: [{ id: 0, path: "", kind: 0, tagId: 0, sourceNodes: [0], attributes: [], events: [] }],
        });
        const buf = new Uint8Array(mem.buffer);
        const enc = new TextEncoder().encode(meta);
        buf.set(enc, 1024);
        return {
          instance: {
            exports: {
              memory: mem,
              metaPtr: () => 1024,
              metaLen: () => enc.length,
              initSignals: () => 0,
              begin: () => 0,
              bind: () => 0,
              render: () => 0,
              commit: () => 0,
            },
          },
        };
      },
    },
    console,
    TextDecoder,
    TextEncoder,
    URL,
    Promise,
    Map,
    Set,
    Uint8Array,
    ArrayBuffer,
    setTimeout(fn: () => void, ms: number) {
      timers.push({ fn, ms, cleared: false });
      return timers.length;
    },
    clearTimeout(id: number) {
      cancelledTimers.push(id);
      if (timers[id - 1]) timers[id - 1].cleared = true;
    },
  };

  if (opts.hasIntersectionObserver !== false) {
    sandbox.IntersectionObserver = class IntersectionObserver {
      declare cb: FakeObserver["cb"];
      declare options: IntersectionObserverInit;
      declare observed: FakeElement[];
      declare disconnected: boolean;
      constructor(cb: FakeObserver["cb"], options: IntersectionObserverInit) {
        this.cb = cb;
        this.options = options;
        this.observed = [];
        this.disconnected = false;
        ioObservers.push(this);
      }
      observe(el: FakeElement) {
        this.observed.push(el);
      }
      disconnect() {
        this.disconnected = true;
      }
      trigger(isIntersecting = true) {
        this.cb(this.observed.map((target) => ({ target, isIntersecting })));
      }
    };
    win.IntersectionObserver = sandbox.IntersectionObserver;
  }

  if (opts.hasRequestIdleCallback !== false) {
    sandbox.requestIdleCallback = (cb: () => void) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    };
    sandbox.cancelIdleCallback = (id: number) => {
      cancelledIdles.push(id);
    };
    win.requestIdleCallback = sandbox.requestIdleCallback;
    win.cancelIdleCallback = sandbox.cancelIdleCallback;
  }

  sandbox.globalThis = sandbox;
  vm.runInNewContext(hostProviderSource + "\n" + featureIslandsCode, sandbox);
  features.islands({
    async fetchProgram(ref: string, fmt: string) {
      const resp = await sandbox.fetch(ref);
      return fmt === "bin" ? resp.arrayBuffer() : resp.text();
    },
    inferProgramFormat(entry: IslandEntry) {
      return entry.programFormat || "bin";
    },
    runtimeCapabilityStatus() { return { ok: true, missing: [] }; },
    applyRuntimeCapabilityState() {},
    activateInputProviders() {},
    releaseInputProviders() {},
    capabilityList() { return []; },
    requiredCapabilityList() { return []; },
  });
  return {
    hydration: win.__gosx.host!.hydration,
    islands: win.__gosx.host!.islands,
    win,
    fetches,
    hydrates,
    ioObservers,
    idleCallbacks,
    cancelledIdles,
    timers,
    cancelledTimers,
  };
}

test("visible strategy defers standard and AOT hydration until IntersectionObserver fires with rootMargin 200px", async () => {
  const stdEl = makeElement("std-vis");
  const aotEl = makeElement("aot-vis", {
    "data-gosx-hydrate": JSON.stringify({
      component: "AOTWidget",
      programRef: "/gosx/islands/aot-vis.wasm",
      programFormat: "aot",
      trigger: "visible",
    }),
  });
  let aotInstantiated = 0;
  const env = createHydrationEnv(
    { "std-vis": stdEl, "aot-vis": aotEl },
    { onAOTInstantiate: () => { aotInstantiated++; } }
  );

  await env.hydration.hydrateAll({
    islands: [
      { id: "std-vis", component: "StdVis", programRef: "/gosx/islands/std.gxi", programFormat: "bin", hydrate: "visible" },
    ],
  });

  // Neither standard island nor AOT island should have fetched/hydrated yet.
  assert.equal(env.fetches.length, 0);
  assert.equal(env.hydrates.length, 0);
  assert.equal(aotInstantiated, 0);
  assert.equal(stdEl.getAttribute("data-gosx-hydrate-state"), "visible");
  assert.equal(aotEl.getAttribute("data-gosx-hydrate-state"), "visible");
  assert.equal(env.ioObservers.length, 2);
  for (const io of env.ioObservers) {
    assert.equal(io.options.rootMargin, "200px");
  }

  // Non-intersecting callback must keep islands deferred.
  env.ioObservers[0].trigger(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.hydrates.length, 0);
  assert.equal(env.ioObservers[0].disconnected, false);

  // Intersection triggers hydration & disconnects observer.
  env.ioObservers[0].trigger(true);
  env.ioObservers[1].trigger(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.ioObservers[0].disconnected, true);
  assert.equal(env.ioObservers[1].disconnected, true);
  assert.equal(env.hydrates.length, 1);
  assert.equal(env.hydrates[0].id, "std-vis");
  assert.equal(aotInstantiated, 1);
  assert.equal(stdEl.getAttribute("data-gosx-hydrate-state"), "hydrated");
  assert.equal(aotEl.getAttribute("data-gosx-hydrate-state"), "hydrated");
});

test("idle strategy defers standard and AOT hydration until requestIdleCallback fires", async () => {
  const stdEl = makeElement("std-idle");
  const aotEl = makeElement("aot-idle", {
    "data-gosx-hydrate": "idle",
    "data-gosx-program": "/gosx/islands/aot-idle.wasm",
    "data-gosx-island": "AOTIdle",
  });
  let aotInstantiated = 0;
  const env = createHydrationEnv(
    { "std-idle": stdEl, "aot-idle": aotEl },
    { onAOTInstantiate: () => { aotInstantiated++; } }
  );

  await env.hydration.hydrateAll({
    islands: [
      { id: "std-idle", component: "StdIdle", programRef: "/gosx/islands/std-idle.gxi", programFormat: "bin", hydrate: "idle" },
    ],
  });

  assert.equal(env.fetches.length, 0);
  assert.equal(env.hydrates.length, 0);
  assert.equal(aotInstantiated, 0);
  assert.equal(env.idleCallbacks.length, 2);
  assert.equal(stdEl.getAttribute("data-gosx-hydrate-state"), "idle");
  assert.equal(aotEl.getAttribute("data-gosx-hydrate-state"), "idle");

  for (const cb of env.idleCallbacks) cb();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.hydrates.length, 1);
  assert.equal(aotInstantiated, 1);
  assert.equal(stdEl.getAttribute("data-gosx-hydrate-state"), "hydrated");
  assert.equal(aotEl.getAttribute("data-gosx-hydrate-state"), "hydrated");
});

test("visible falls back immediately when IntersectionObserver is unavailable, idle falls back to setTimeout(..., 1)", async () => {
  const visEl = makeElement("vis-fb");
  const idleEl = makeElement("idle-fb");
  const env = createHydrationEnv(
    { "vis-fb": visEl, "idle-fb": idleEl },
    { hasIntersectionObserver: false, hasRequestIdleCallback: false }
  );

  await env.hydration.hydrateAll({
    islands: [
      { id: "vis-fb", component: "VisFB", programRef: "/gosx/islands/vis-fb.gxi", programFormat: "bin", hydrate: "visible" },
      { id: "idle-fb", component: "IdleFB", programRef: "/gosx/islands/idle-fb.gxi", programFormat: "bin", hydrate: "idle" },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));

  // visible ran immediately; idle scheduled a 1ms setTimeout and has not hydrated yet.
  assert.equal(env.hydrates.length, 1);
  assert.equal(env.hydrates[0].id, "vis-fb");
  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].ms, 1);

  env.timers[0].fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.hydrates.length, 2);
  assert.equal(env.hydrates[1].id, "idle-fb");
});

test("disposeIsland cancels pending IntersectionObserver, requestIdleCallback, and setTimeout, and disconnected roots abort async hydration", async () => {
  const visEl = makeElement("vis-cancel");
  const idleEl = makeElement("idle-cancel");
  const detachedEl = makeElement("detached-wasm");
  detachedEl.isConnected = true;

  const env1 = createHydrationEnv({ "vis-cancel": visEl, "idle-cancel": idleEl, "detached-wasm": detachedEl });
  await env1.hydration.hydrateAll({
    islands: [
      { id: "vis-cancel", component: "VisCancel", programRef: "/gosx/islands/v.gxi", programFormat: "bin", hydrate: "visible" },
      { id: "idle-cancel", component: "IdleCancel", programRef: "/gosx/islands/i.gxi", programFormat: "bin", hydrate: "idle" },
    ],
  });
  assert.equal(env1.ioObservers.length, 1);
  assert.equal(env1.idleCallbacks.length, 1);

  env1.islands.dispose("vis-cancel");
  env1.islands.dispose("idle-cancel");
  assert.equal(env1.ioObservers[0].disconnected, true);
  assert.equal(env1.cancelledIdles.length, 1);

  // Even if an already-scheduled callback runs afterward, disposed/disconnected targets must not hydrate.
  visEl.isConnected = false;
  env1.ioObservers[0].trigger(true);
  env1.idleCallbacks[0]();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env1.hydrates.length, 0);

  // Detached root check after async fetch resolves.
  const detachEnv = createHydrationEnv({ "detached-wasm": detachedEl }, {
    onFetch: () => { detachedEl.isConnected = false; },
  });
  await detachEnv.hydration.hydrateAll({
    islands: [
      { id: "detached-wasm", component: "Detached", programRef: "/gosx/islands/d.gxi", programFormat: "bin" },
    ],
  });
  assert.equal(detachEnv.fetches.length, 1);
  assert.equal(detachEnv.hydrates.length, 0);
  // Detach synchronously if needed during load; verify timer fallback cancel too:
  const timerEl = makeElement("timer-cancel");
  const env2 = createHydrationEnv({ "timer-cancel": timerEl }, { hasIntersectionObserver: false, hasRequestIdleCallback: false });
  await env2.hydration.hydrateAll({
    islands: [{ id: "timer-cancel", component: "TimerCancel", programRef: "/gosx/islands/t.gxi", programFormat: "bin", hydrate: "idle" }],
  });
  assert.equal(env2.timers.length, 1);
  env2.islands.dispose("timer-cancel");
  assert.equal(env2.cancelledTimers.length, 1);
  env2.timers[0].fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env2.hydrates.length, 0);
});
