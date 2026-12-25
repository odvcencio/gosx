import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { bootstrapRuntimeSource, bootstrapFeatureEnginesSource, createContext, runScript, flushAsyncWork, FakeElement } = require("./runtime-test-harness.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeNode = import("./runtime-test-harness.ts").FakeNode;

const BRIDGE_URL = "/gosx/assets/runtime/bootstrap-feature-engine-bridge.abcd.js";
const chunk = (name: string, marker: string) => `(function(){
  window.__gosx_register_bootstrap_feature(${JSON.stringify(name)}, function(api) {
    window.${marker} = (window.${marker} || 0) + 1;
    window.${marker}_has_ensure = typeof api.ensureBootstrapFeature === "function";
    return { runtimeReady() { window.${marker}_ready = true; } };
  });
})();`;

function contractElement(assets: { bootstrapFeatureEngineBridgePath?: string }) {
  const el = new FakeElement("script", null);
  el.id = "gosx-document";
  el.textContent = JSON.stringify({ version: 1, assets: { bootstrapMode: "full", manifest: true, ...assets } });
  return el;
}

test("manifest.features load from the derived bootstrapFeature<Name>Path contract key, once", async () => {
  const env = createContext({
    elements: [contractElement({ bootstrapFeatureEngineBridgePath: BRIDGE_URL })],
    fetchRoutes: { [BRIDGE_URL]: { text: chunk("engine-bridge", "__bridge_calls") } },
    manifest: { features: ["engine-bridge", "engine-bridge"], engines: [] },
  });
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  assert.equal(env.context.__bridge_calls, 1);
  assert.equal(env.context.__bridge_calls_ready, true);
  assert.equal(env.context.__bridge_calls_has_ensure, true);
  assert.deepEqual(env.fetchCalls.map((c) => String(c.url)), [BRIDGE_URL]);
  assert.equal(env.context.__gosx.ready, true);
});

test("a feature with no contract key falls back to the unhashed /gosx/ URL", async () => {
  const env = createContext({
    elements: [contractElement({})],
    fetchRoutes: { "/gosx/bootstrap-feature-painter.js": { text: chunk("painter", "__painter_calls") } },
    manifest: { features: ["painter"] },
  });
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  assert.equal(env.context.__painter_calls, 1);
});

test("a missing feature chunk is logged once and the page still mounts", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "js-root";
  const env = createContext({
    elements: [contractElement({}), mount],
    engineFactories: { JSFixture() { return { dispose() {} }; } },
    fetchRoutes: { "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource } },
    manifest: { engines: [{ id: "js-engine", component: "JSFixture", kind: "surface", mountId: "js-root" }], features: ["nope"] },
  });
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  assert.ok(env.context.__gosx.engines.get("js-engine"), "the engine must mount despite the missing chunk");
  assert.equal(env.context.__gosx.ready, true);
  assert.equal(env.consoleLogs.error.filter((line) => line.includes("nope") && line.includes("/gosx/bootstrap-feature-nope.js")).length, 1);
});

test("the preload fallback matches the whole feature name, not a prefix", async () => {
  const env = createContext({
    elements: [contractElement({})],
    fetchRoutes: { "/gosx/bootstrap-feature-engine.js": { text: chunk("engine", "__engine_calls") } },
    manifest: { features: ["engine"] },
  });
  const preload = env.document.createElement("link");
  preload.setAttribute("rel", "preload");
  preload.setAttribute("as", "script");
  preload.setAttribute("href", "/gosx/assets/runtime/bootstrap-feature-engines.abcd.js");
  env.document.head.appendChild(preload);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  assert.deepEqual(env.fetchCalls.map((c) => String(c.url)), ["/gosx/bootstrap-feature-engine.js"]);
  assert.equal(env.context.__engine_calls, 1);
});

test("text layout releases a failed load during the error event without clearing an immediate retry", async () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  const scripts: FakeElement[] = [];
  env.document.head.appendChild = <T extends FakeNode>(script: T & FakeElement) => { scripts.push(script); return script; };
  const load = env.context.__gosx_load_text_layout_engine;
  const first = load();
  scripts[0].onerror!(new Error("network failure"));
  const second = load();
  assert.equal(scripts.length, 2, "the error event must release the old load synchronously");
  assert.equal(await first, false);
  assert.equal(load(), second, "the old rejection must not clear the new promise");
  scripts[1].onload!();
  assert.equal(await second, false);
});

test("text that arrives after the page started gets the layout engine", async () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  const styles = () => env.document.head.children.filter((node: FakeElement) => node.hasAttribute?.("data-gosx-text-layout-styles")).length;
  assert.equal(styles(), 0, "a page without text must not start the engine");

  // The first label of a scene lays out its text like this.
  const layout = () => env.context.__gosx.textLayout.layout("one two", "12px serif", 1000, "normal", 20);
  layout();
  await flushAsyncWork();
  assert.equal(env.context.__gosx_text_layout_engine_ready(), true);
  assert.equal(await env.context.__gosx_load_text_layout_engine(), true);
  assert.equal(styles(), 1, "labels get their place from these styles");
  assert.deepEqual(env.fetchCalls.map(call => String(call.url)), ["/gosx/bootstrap-feature-textlayout.js"]);
});
