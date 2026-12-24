// Unit tests for runtime/host/regions.ts — the gosx:region:after event a
// declarative region (data-gosx-region) dispatches on every successful
// swap. 07-declarative-regions.test.mts already covers the wider fetch and
// swap contract; this file isolates just the rescan-trigger event, whose
// contract fix/region-rescan-countdowns adds a navigation.ts listener for
// (see runtime-30-region-rescan.test.ts for that listener's own coverage).
import { createRequire } from 'node:module';
import { hostFragmentScope } from "./host-test-source.ts";
import { transpileRuntimeSource } from "./runtime-source.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";

const ts = createRequire(new URL('../runtime/package.json', import.meta.url))('typescript');
const transpile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const moduleSrc = [
  hostFragmentScope,
  transpileRuntimeSource("../runtime/host/regions.ts"),
].join("\n");
// regions.ts calls applySceneCommandScripts(el) unconditionally after every
// swap (the "P6" declarative scene commands pass) — command-bridge.ts is
// where that function lives, so it must load first, exactly as
// 07-declarative-regions.test.mts's own moduleSrc does.
const scene3dBridgeSrc = fs.readFileSync(
  path.join(__dirname, "..", "runtime", "scene3d", "command-bridge.ts"),
  "utf8"
);

// makeRegion is a trimmed copy of 07-declarative-regions.test.mts's own
// helper of the same name — just enough element shape (getAttribute/
// setAttribute/hasAttribute/innerHTML/querySelectorAll) for regions.ts's
// bindRegion + fetchRegion to run against.
function makeRegion(attrs: Record<string, string>) {
  return {
    _attrs: attrs,
    innerHTML: "",
    getAttribute(n: string) { return n in this._attrs ? this._attrs[n] : null; },
    setAttribute(n: string, value: string) { this._attrs[n] = String(value); },
    removeAttribute(n: string) { delete this._attrs[n]; },
    hasAttribute(n: string) { return n in this._attrs; },
    querySelectorAll() { return []; },
  };
}

type FakeRegion = ReturnType<typeof makeRegion>;
interface RegionResponse { status?: number; ok?: boolean; headers?: Record<string, string>; json?: unknown; text?: string; }
type RegionPayload = RegionResponse | ((url: string, init: RequestInit | undefined, fetchCount: number) => RegionResponse | Promise<RegionResponse>);
interface RegionEvent { type: string; detail: { element: FakeRegion; url: string }; }
interface ModuleOptions { replaceRuntimeContent?(el: FakeRegion, html: string): boolean; }

// runModule is a trimmed copy of 07-declarative-regions.test.mts's own
// helper of the same name, dropped to the pieces this file's assertions
// need: a fetch fake, and a document.dispatchEvent spy. opts.replaceRuntimeContent,
// when given, installs window.__gosx_replace_runtime_content so fetchRegion
// takes the MANAGED gosxHost.dom.replace(el, html) swap path instead of its
// unmanaged el.innerHTML fallback (see regions.ts: gosxHostCompatibility.read
// gates which branch runs) — the event must fire after either one.
function runModule(regions: FakeRegion[], payload: RegionPayload, opts?: ModuleOptions) {
  opts = opts || {};
  const dispatchedEvents: RegionEvent[] = [];
  const fetches: { u: string; opts?: RequestInit }[] = [];
  const ctx: Context = {
    console,
    CustomEvent: class CustomEvent {
      declare type: string;
      declare detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init && init.detail;
      }
    },
    encodeURIComponent,
    fetch: async (u: string, fetchOpts?: RequestInit) => {
      fetches.push({ u, opts: fetchOpts });
      const resolved: RegionResponse = (await (typeof payload === "function" ? payload(u, fetchOpts, fetches.length) : payload)) || {};
      const status = resolved.status != null ? resolved.status : 200;
      const ok = resolved.ok != null ? resolved.ok : (status >= 200 && status < 300);
      const headerMap = resolved.headers || {};
      return {
        ok,
        status,
        headers: { get: (name: string) => (headerMap[name] !== undefined ? headerMap[name] : null) },
        json: () => Promise.resolve(resolved.json),
        text: () => Promise.resolve(resolved.text),
      };
    },
    document: {
      readyState: "complete",
      activeElement: null,
      hidden: false,
      body: {},
      querySelectorAll: (selector: string) => (selector === "[data-gosx-region]" ? regions : []),
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: (event: RegionEvent) => {
        dispatchedEvents.push(event);
        return true;
      },
      createElement: () => ({ setAttribute() {} }),
      head: { appendChild: (script: object) => script },
    },
    window: {
      __gosx_subscribe_shared_signal: () => () => {},
      __gosx_emit: () => {},
      __gosx: { engines: new Map() },
      ...(opts.replaceRuntimeContent ? {
        __gosx_replace_runtime_content: opts.replaceRuntimeContent,
      } : {}),
    },
  };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  vm.runInContext(transpileRuntimeSource("../runtime/host/compatibility.ts"), ctx);
  vm.runInContext(transpile(fs.readFileSync(new URL("../runtime/scene3d/script-loader.ts", import.meta.url), "utf8")), ctx);
  vm.runInContext(transpile(scene3dBridgeSrc), ctx);
  vm.runInContext(moduleSrc, ctx);
  return { dispatchedEvents, fetches, context: ctx };
}

test("a successful region swap dispatches gosx:region:after with the swapped element and the fetched URL", async () => {
  const region = makeRegion({ "data-gosx-region-url": "/tree" });
  const { context, dispatchedEvents } = runModule([region], { text: "<p>tree</p>" });

  await context.window.__gosx.regions.refresh(region);

  assert.equal(region.innerHTML, "<p>tree</p>", "the swap itself must have happened before the event fires");
  const events = dispatchedEvents.filter((event) => event.type === "gosx:region:after");
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.element, region);
  assert.equal(events[0].detail.url, "/tree");
});

test("gosx:region:after fires again on every subsequent swap, once per swap", async () => {
  const region = makeRegion({ "data-gosx-region-url": "/tree" });
  const { context, dispatchedEvents } = runModule([region], { text: "<p>tree</p>" });

  await context.window.__gosx.regions.refresh(region);
  await context.window.__gosx.regions.refresh(region);

  const events = dispatchedEvents.filter((event) => event.type === "gosx:region:after");
  assert.equal(events.length, 2, "each swap must dispatch its own event, not zero and not a merged one");
});

test("a 304 not-modified response never dispatches gosx:region:after — nothing was actually swapped", async () => {
  const region = makeRegion({ "data-gosx-region-url": "/tree" });
  const { context, dispatchedEvents } = runModule([region], { status: 304 });

  await context.window.__gosx.regions.refresh(region);

  const events = dispatchedEvents.filter((event) => event.type === "gosx:region:after");
  assert.equal(events.length, 0);
});

test("a managed gosxHost.dom.replace swap also dispatches gosx:region:after with the swapped element and the fetched URL", async () => {
  const region = makeRegion({ "data-gosx-region-url": "/tree" });
  const replaceCalls: { el: FakeRegion; html: string }[] = [];
  const { context, dispatchedEvents } = runModule([region], { text: "<p>managed</p>" }, {
    replaceRuntimeContent: (el, html) => {
      // Stands in for dom.ts's real replaceRuntimeContent: performs the
      // swap and reports success, exactly like the real implementation's
      // contract (see regions.ts's own comment on gosxHost.dom.replace).
      replaceCalls.push({ el, html });
      el.innerHTML = html;
      return true;
    },
  });

  await context.window.__gosx.regions.refresh(region);

  assert.equal(
    replaceCalls.length,
    1,
    "the managed __gosx_replace_runtime_content path must have run, not the unmanaged innerHTML fallback",
  );
  assert.equal(region.innerHTML, "<p>managed</p>");
  const events = dispatchedEvents.filter((event) => event.type === "gosx:region:after");
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.element, region);
  assert.equal(events[0].detail.url, "/tree");
});
