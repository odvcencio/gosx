import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { transpileScene3DSource } = require("./scene3d-test-source.ts");
const source = ["script-loader", "optional-chunks"]
  .map((name) => transpileScene3DSource("../runtime/scene3d/" + name + ".ts")).join("\n");

const index = "/base/gosx/assets/runtime/scene3d-chunks.abc.json";

const publishedStubs: Record<string, () => void> = {};

// Runs the loaders in a context. They also publish many engine functions this
// test does not load; a failed run leaves its constants behind, so each attempt
// on a new context starts afresh.
function run(existing?: any, globals?: () => any) {
  const stubs: Record<string, () => void> = { ...publishedStubs };
  for (;;) {
    const context = existing ? Object.assign(existing, stubs) : vm.createContext({ ...globals!(), ...stubs });
    try { vm.runInContext(source, context); return context; } catch (error: any) {
      const missing = /^(\w+) is not defined$/.exec(error.message);
      if (!missing || existing) throw error;
      stubs[missing[1]] = publishedStubs[missing[1]] = () => {};
    }
  }
}

// A page whose scene script lists only its index, plus any given attributes.
// answer replaces the server's reply to the request for the index.
function page(options: { dataset?: Record<string, string>; failures?: number; answer?: () => any } = {}) {
  const fetched: string[] = [];
  const loaded: Array<{ src: string; integrity: string }> = [];
  let failures = options.failures || 0;
  const tag = { dataset: { gosxScene3dChunksUrl: index, ...options.dataset }, getAttribute: () => "" };
  const window: any = {};
  window.__gosx = {
    reportIssue() {},
    host: { scripts: { load({ src, integrity, ready }: any) {
      loaded.push({ src, integrity: integrity || "" });
      const kind = /scene3d-([a-z0-9-]+)\./.exec(src)![1].replace(/-/g, "_");
      window["__gosx_scene3d_" + kind + (kind === "vsm" ? "_wgpu" : "") + "_api"] = { kind };
      return Promise.resolve(ready?.());
    } } },
  };
  const globals = () => ({
    window,
    console: { error() {}, warn() {}, log() {} },
    setTimeout, clearTimeout,
    document: { head: {}, querySelector: () => tag, querySelectorAll: () => [], currentScript: null },
    fetch: async (url: string) => {
      fetched.push(url);
      if (failures-- > 0) return { ok: false, status: 503 };
      if (options.answer) return options.answer();
      return { ok: true, json: async () => ({
        controls: ["bootstrap-feature-scene3d-controls.c1.js", "sha256-c"],
        input: ["bootstrap-feature-scene3d-input.i1.js", "sha256-i"],
        vsm: ["/cdn/bootstrap-feature-scene3d-vsm.v1.js", "sha256-v"],
      }) };
    },
  });
  const context = run(undefined, globals);
  return { tag, fetched, loaded, run: (code: string) => vm.runInContext(code, context) as Promise<any> };
}

const gated = (kind: string, key: string) =>
  `ensureSceneGatedFeatureLoaded("${kind}", "${key}", "/gosx/bootstrap-feature-scene3d-${kind}.js", true)`;

test("two settings switched on together share one index fetch", async () => {
  const p = page();
  await Promise.all([p.run(gated("controls", "gosxScene3dControlsUrl")), p.run(gated("input", "gosxScene3dInputUrl"))]);
  assert.deepEqual(p.fetched, [index]);
  assert.deepEqual(p.loaded.map((s) => s.src).sort(), [
    "/base/gosx/assets/runtime/bootstrap-feature-scene3d-controls.c1.js",
    "/base/gosx/assets/runtime/bootstrap-feature-scene3d-input.i1.js",
  ]);
});

test("a lazy chunk is found in the index, and a full address is kept", async () => {
  const p = page();
  await p.run(`sceneEnsureLazyChunkLoaded("vsm")`);
  assert.deepEqual(p.loaded, [{ src: "/cdn/bootstrap-feature-scene3d-vsm.v1.js", integrity: "sha256-v" }]);
});

test("a blob scene index resolves relative chunks through single-file assets", async () => {
  const blobIndex = "blob:null/uuid#scene3d-chunks.abc.json";
  const chunkFile = "bootstrap-feature-scene3d-controls.v1.js";
  const chunkURL = "blob:null/id#bootstrap-feature-scene3d-controls.v1.js";
  const p = page({
    dataset: { gosxScene3dChunksUrl: blobIndex },
    answer: () => ({ ok: true, json: async () => ({ controls: [chunkFile, "sha256-c"] }) }),
  });
  await p.run(`window.gosxSingleFileAssets = new Set([${JSON.stringify(chunkFile)}]); window.gosxSingleFileAssets.resolveSibling = (source, file) => source === ${JSON.stringify(blobIndex)} && window.gosxSingleFileAssets.has(file) ? ${JSON.stringify(chunkURL)} : null`);
  await p.run(gated("controls", "gosxScene3dControlsUrl"));
  assert.deepEqual(p.loaded, [{ src: chunkURL, integrity: "sha256-c" }]);
  assert.equal(p.loaded.some(({ src }) => src === "blob:null/" + chunkFile), false);
});

test("an unresolved blob-index sibling rejects instead of loading a blob path", async () => {
  const blobIndex = "blob:null/uuid#scene3d-chunks.abc.json";
  const chunkFile = "bootstrap-feature-scene3d-controls.v1.js";
  const p = page({
    dataset: { gosxScene3dChunksUrl: blobIndex },
    answer: () => ({ ok: true, json: async () => ({ controls: [chunkFile, "sha256-c"] }) }),
  });
  await p.run(`window.gosxSingleFileAssets = new Set(); window.gosxSingleFileAssets.resolveSibling = () => null`);
  await assert.rejects(p.run(gated("controls", "gosxScene3dControlsUrl")), /failed to resolve chunk for scene3d-controls: unresolved sibling/);
  assert.deepEqual(p.loaded, []);
});

test("a failed index fetch names the chunk and may be tried again", async () => {
  const p = page({ failures: 1 });
  await assert.rejects(p.run(gated("controls", "gosxScene3dControlsUrl")), /chunk index for scene3d-controls/);
  await p.run(gated("controls", "gosxScene3dControlsUrl"));
  assert.equal(p.fetched.length, 2);
  assert.equal(p.loaded.length, 1);
});

// A program with its own file server knows nothing of the index GoSX's server
// publishes. Its chunks have their source names beside the scene script.
for (const [server, answer] of [
  ["answers 404", () => ({ ok: false, status: 404 })],
  ["sends its page for every unknown path", () => ({ ok: true, json: async () => JSON.parse("<!doctype html>") })],
] as const) {
  test(`a server that ${server} still serves chunks switched on later`, async () => {
    const p = page({ dataset: { gosxScene3dChunksUrl: "/play/gosx/scene3d-chunks.abc.json" }, answer });
    await p.run(gated("pose-interp", "gosxScene3dPoseInterpUrl"));
    await p.run(`ensureSceneGatedFeatureLoaded("ribbon", "gosxScene3dRibbonUrl", "", true)`);
    await p.run(`sceneEnsureLazyChunkLoaded("vsm")`);
    assert.deepEqual(p.loaded, ["pose-interp", "ribbon", "vsm"].map((key) => ({ src: `/play/gosx/bootstrap-feature-scene3d-${key}.js`, integrity: "" })));
  });
}

test("one missing answer is not kept: the next chunk asks for the index again", async () => {
  let asked = 0;
  const p = page({ answer: () => asked++ ? { ok: true, json: async () => ({ input: ["bootstrap-feature-scene3d-input.i1.js", "sha256-i"] }) } : { ok: false, status: 404 } });
  await p.run(gated("controls", "gosxScene3dControlsUrl"));
  await p.run(gated("input", "gosxScene3dInputUrl"));
  assert.deepEqual(p.loaded[1], { src: "/base/gosx/assets/runtime/bootstrap-feature-scene3d-input.i1.js", integrity: "sha256-i" });
});

test("a missing index on another host is an error, because its scripts could not be checked", async () => {
  const p = page({ dataset: { gosxScene3dChunksUrl: "https://cdn.example/scene3d-chunks.abc.json", gosxScene3dChunksIntegrity: "sha256-x" }, answer: () => ({ ok: false, status: 404 }) });
  await assert.rejects(p.run(gated("controls", "gosxScene3dControlsUrl")), /chunk index for scene3d-controls.*404/);
  assert.deepEqual(p.loaded, []);
});

test("a chunk the page lists never fetches the index", async () => {
  const p = page({ dataset: { gosxScene3dControlsUrl: "/gosx/bootstrap-feature-scene3d-controls.js" } });
  await p.run(gated("controls", "gosxScene3dControlsUrl"));
  assert.deepEqual(p.fetched, []);
});

test("after navigation the chunk comes from the new page's index", async () => {
  const p = page();
  await p.run(gated("controls", "gosxScene3dControlsUrl"));
  // In-page navigation copies the next page's attributes onto the retained tag.
  p.tag.dataset.gosxScene3dChunksUrl = "/other/gosx/assets/runtime/scene3d-chunks.def.json";
  await p.run(gated("input", "gosxScene3dInputUrl"));
  assert.deepEqual(p.fetched, [index, "/other/gosx/assets/runtime/scene3d-chunks.def.json"]);
  assert.equal(p.loaded[1].src, "/other/gosx/assets/runtime/bootstrap-feature-scene3d-input.i1.js");
});

test("a caller that only asks what is listed does not fetch the index", async () => {
  const p = page();
  await assert.rejects(p.run(`ensureSceneGatedFeatureLoaded("controls", "gosxScene3dControlsUrl", "", false, true)`), /not advertised/);
  assert.deepEqual(p.fetched, []);
});

test("the lighting chunk each renderer asks for is loaded only when listed", async () => {
  const p = page();
  await assert.rejects(p.run(`ensureSceneGatedFeatureLoaded("selena-lighting", "gosxScene3dSelenaLightingUrl", "")`), /not advertised/);
  assert.deepEqual(p.fetched, []);
});

test("a scene drawn in a worker finds a late chunk through the index", async () => {
  const fetched: string[] = [];
  const imported: string[] = [];
  const scope: any = {
    location: { href: "https://site.test/worker.js" },
    console: { error() {}, warn() {}, log() {} },
    setTimeout, clearTimeout, URL, exports: {},
    createImageBitmap: async () => ({}),
    fetch: async (url: string) => {
      fetched.push(url);
      return { ok: true, json: async () => ({ vsm: ["bootstrap-feature-scene3d-vsm.v1.js", "sha256-v"] }) };
    },
  };
  const context = vm.createContext(scope);
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/offscreen-worker-scene.mts").replace(/^export .*$/gm, ""), context);
  // Set after the module runs, or it would start a worker here.
  scope.importScripts = (url: string) => { imported.push(url); scope.__gosx_scene3d_vsm_wgpu_api = {}; };
  // The page hands the worker the data attributes of its scene script.
  scope.options = { baseURL: "https://site.test/play/", dataset: { gosxScene3dChunksUrl: index } };
  vm.runInContext("installSceneWorkerRealm(globalThis, options)", context);
  run(context);
  await vm.runInContext(`sceneEnsureLazyChunkLoaded("vsm")`, context);
  assert.deepEqual(fetched, ["https://site.test" + index]);
  assert.deepEqual(imported, ["https://site.test/base/gosx/assets/runtime/bootstrap-feature-scene3d-vsm.v1.js"]);
});
