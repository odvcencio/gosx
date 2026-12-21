// Render-truth telemetry coverage.
//
// The bug class this guards against: every Scene3D counter that existed before
// this module answered "what did the author ask for" or "what did the planner
// put in the bundle". None answered "what reached the framebuffer". A Selena
// customPost pass was tuned across three sessions while drawing zero pixels,
// and three mesh planes drew nothing for two weeks, because every attribute a
// person could read reported the first question and none reported the second.
//
// These tests assert the DISTINCTION survives: an effect that is present but
// never dispatched must be distinguishable from one that drew.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const { readSceneRendererBackendSrc, eraseTypeScriptAnnotations } = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts");
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "bootstrap-src");

function readSrc(name: any) {
  return fs.readFileSync(name.startsWith("../") ? path.join(__dirname, name) : path.join(srcDir, name), "utf8");
}

const sharedSource = ts.transpileModule(readSrc("15a-scene-postfx-shared.ts"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const webglSource = readSceneRendererBackendSrc("webgl");
const webgpuSource = readSceneRendererBackendSrc("webgpu");
// sceneRenderBackendTruth and its DOM surface live in
// 20b-scene-mount-webgl-chunk.js, not 20-scene-mount.js: applySceneRendererState
// (its only caller) moved there when the former single 20-scene-mount.js split
// into the 20a..20h file set.
const backendMountSource = eraseTypeScriptAnnotations(readSrc("../runtime/scene3d/mount-webgl.ts"));
const pipelineRecoverySource = readSrc("../runtime/scene3d/pipeline-recovery.ts");

// loadRenderTruth evaluates 15a in a throwaway VM with a minimal window and
// returns the published API. No DOM library needed: the only DOM surface the
// module touches is setAttribute, which the fake mount below implements.
function loadRenderTruth(windowOverrides: any = {}) {
  const windowStub: any = Object.assign({
    __gosx_scene3d_render_truth: true,
  }, windowOverrides);
  const context: any = vm.createContext({
    window: windowStub,
    navigator: windowOverrides.navigator || { userAgent: "test" },
    performance: { now: () => 1000 },
    console,
    WeakMap,
  });
  vm.runInContext(sharedSource, context);
  return { api: windowStub.__gosx_scene3d_render_truth_api, windowStub };
}

function fakeMount() {
  const attrs = new Map();
  return {
    attrs,
    setAttribute(name: any, value: any) { attrs.set(name, String(value)); },
    getAttribute(name: any) { return attrs.has(name) ? attrs.get(name) : null; },
  };
}

test("render truth: an authored effect that never dispatches reads DEAD, not healthy", () => {
  const { api } = loadRenderTruth();
  // The exact shape of the liquid-glass incident: a two-effect chain where
  // bloom draws and the trailing customPost never does.
  const chain = api.chain([
    { kind: "bloom" },
    { kind: "customPost", name: "liquidGlass" },
  ]);
  api.mark(chain, 0, api.PIPELINE_OK, 4);          // bloom issues four passes
  api.mark(chain, 1, api.PIPELINE_PENDING, 0);     // customPost never compiled

  const counts = api.chainCounts(chain);
  assert.equal(counts.authored, 2);
  assert.equal(counts.dispatched, 1);
  assert.equal(counts.dead, 1, "a present-but-undispatched effect must count as dead");
  assert.equal(counts.pending, 1);

  const encoded = api.encodeChain(chain);
  assert.equal(encoded, "0:bloom:ok:4|1:customPost@liquidGlass:pending:0");
  // The old surface, for contrast: postEffects would read 2 in BOTH the
  // healthy and the dead case, which is why it never raised an alarm.
});

test("render truth: pipeline state separates 'never compiled' from 'compiler rejected it'", () => {
  const { api } = loadRenderTruth();
  const chain = api.chain([{ kind: "customPost", name: "a" }, { kind: "customPost", name: "b" }]);
  api.mark(chain, 0, api.PIPELINE_FAILED, 0);
  api.mark(chain, 1, api.PIPELINE_MISSING, 0);
  const counts = api.chainCounts(chain);
  assert.equal(counts.failed, 1, "a shader the browser rejected must be reported as failed");
  assert.equal(counts.dead, 2);
  // failed vs missing is the difference between "this browser's WGSL compiler
  // disagreed" and "no shader was ever supplied" -- opposite investigations.
});

test("render truth: effect names cannot forge extra chain entries", () => {
  const { api } = loadRenderTruth();
  const chain = api.chain([{ kind: "customPost", name: "evil|9:fake:ok:1" }]);
  const encoded = api.encodeChain(chain);
  assert.equal(encoded.split("|").length, 1, "separators in a name must not split the record");
});

test("render truth: publish stamps a backend-neutral attribute surface", () => {
  const { api } = loadRenderTruth();
  const mount = fakeMount();
  const chain = api.chain([{ kind: "customPost", name: "glass" }]);
  api.mark(chain, 0, api.PIPELINE_PENDING, 0);
  api.publish(mount, {
    backend: "webgl",
    postChain: chain,
    meshSubmitted: 3,
    meshDrawn: 0,
    meshViewCulled: 3,
    meshUndrawable: 0,
    pointsSubmitted: 2,
    pointsDrawn: 2,
    pointInstancesSubmitted: 40000,
    pointInstancesDrawn: 40000,
    uniformTime: 0,
  });
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-backend"), "webgl");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-post-authored"), "1");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-post-dispatched"), "0");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-post-dead"), "1");
  // The two-week mesh bug, made legible: 3 in the bundle, 0 on screen,
  // 3 explained by the CPU frustum cull.
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-mesh-submitted"), "3");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-mesh-drawn"), "0");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-mesh-view-culled"), "3");
  // The time-stuck-at-0 bug, made legible.
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-uniform-time"), "0.000");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-uniform-time-advancing"), "0");
});

test("render truth: uniform-time-advancing flips once the clock moves", () => {
  const { api } = loadRenderTruth();
  const mount = fakeMount();
  const base = { backend: "webgl", postChain: [], meshSubmitted: 0 };
  api.publish(mount, Object.assign({}, base, { uniformTime: 0 }));
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-uniform-time-advancing"), "0");
  api.publish(mount, Object.assign({}, base, { uniformTime: 1.5 }));
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-uniform-time-advancing"), "1");
  api.publish(mount, Object.assign({}, base, { uniformTime: 1.5 }));
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-uniform-time-advancing"), "0",
    "a frozen clock must report not-advancing even at a non-zero value");
});

test("render truth: telemetry is OFF unless the diagnostics tier is enabled", () => {
  const context = vm.createContext({
    window: {},
    navigator: { userAgent: "test" },
    performance: { now: () => 0 },
    console,
    WeakMap,
  });
  vm.runInContext(sharedSource, context);
  const api = context.window.__gosx_scene3d_render_truth_api;
  assert.equal(api.enabled(), false, "production must not pay for render truth");
  context.window.__gosx_telemetry_config = { scene3dDiagnostics: true };
  assert.equal(api.enabled(), true);
});

test("render truth: implementation identity separates Dawn/Tint from wgpu/naga", () => {
  // "Both browsers support WebGPU" hides two WGSL translators with two
  // separate sets of compiler bugs. Selena validates its emitted WGSL with
  // naga (Firefox's compiler), so a shader can pass authoring-time validation
  // and still be miscompiled by Tint in Edge -- which is where the white
  // parallelogram and the pink homepage were observed. A dump that cannot name
  // the implementation cannot distinguish "bad shader" from "compiler
  // disagreement".
  const firefox = loadRenderTruth({ navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:141.0) Gecko/20100101 Firefox/141.0" } });
  assert.equal(firefox.api.browserEngine(), "gecko");
  assert.equal(firefox.api.implementation({}), "wgpu");

  const edge = loadRenderTruth({ navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0" } });
  assert.equal(edge.api.browserEngine(), "blink-edge");
  assert.equal(edge.api.implementation({}), "dawn");
});

test("render truth: headless Chromium is Blink, and iOS Chrome stays WebKit", () => {
  // "HeadlessChrome/" has no word boundary before "Chrome", so a bare
  // \bChrome\/ test missed it and the trailing "Safari/" token labelled every
  // headless CI run as WebKit.
  const cases = [
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36", "blink", "dawn"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36 HeadlessEdg/141.0", "blink-edge", "dawn"],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36", "blink", "dawn"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0 Mobile/15E148 Safari/604.1", "webkit", "webkit-webgpu"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", "webkit", "webkit-webgpu"],
  ];
  for (const [userAgent, engine, implementation] of cases) {
    const { api } = loadRenderTruth({ navigator: { userAgent } });
    assert.equal(api.browserEngine(), engine, userAgent);
    assert.equal(api.implementation({}), implementation, userAgent);
  }
});

test("render truth: the event journal is an ordered timeline, not a final state", () => {
  // A device that mounts healthy and dies eight seconds later is
  // indistinguishable from "never had WebGPU" in any single sample. Only an
  // ordered log separates them -- and that sequence was observed on Firefox
  // under GPU-memory pressure.
  const { api } = loadRenderTruth();
  api.record("backend", "webgpu");
  api.record("webgpu-device-ready", "wgpu");
  api.record("device-lost", "unknown out of memory");
  api.record("backend", "webgl fallback=webgpu-device-lost");
  const events = api.events();
  assert.equal(events.length, 4);
  // Joined rather than deepEqual: the journal array is created inside the VM
  // realm, so its prototype is not this realm's Array.prototype.
  assert.equal(
    events.map((e) => e.kind).join(","),
    "backend,webgpu-device-ready,device-lost,backend"
  );
  assert.match(api.encodeEvents(), /device-lost:unknown out of memory/);
});

test("render truth: a latch that settled on a backend that no longer runs is flagged stale", () => {
  // m31labs.dev's post-FX WebGL guard sets postFXWebGLGuardSettled=true the
  // first time it observes WebGPU and never re-arms. When the device later
  // dies, the full four-pass chain keeps running on WebGL and every per-frame
  // counter still reports a healthy chain. The latch record makes the
  // mismatch a published fact instead of an inference.
  const { api } = loadRenderTruth();
  api.latch("postfx-webgl-guard", "webgpu", true);
  assert.equal(api.staleLatches("webgpu"), 0, "a latch matching the live backend is not stale");
  assert.equal(api.staleLatches("webgl"), 1, "a latch settled on a dead backend must be flagged");
  assert.match(api.encodeLatches("webgl"), /postfx-webgl-guard:1:webgpu:1/);
});

test("render truth: both renderers are wired to the shared publisher", () => {
  // Source-level guard: the value of a backend-neutral attribute surface is
  // that a probe never branches on which backend won. That only holds if BOTH
  // renderers actually call it.
  assert.match(webglSource, /function publishWebGLRenderTruth\(bundle\s*\)/);
  assert.match(webglSource, /publishWebGLRenderTruth\(bundle\);/);
  assert.match(webglSource, /webglRenderTruthStats\.meshDrawn \+= 1;/);
  assert.match(webglSource, /webglRenderTruthStats\.meshViewCulled \+= 1;/);
  assert.match(webglSource, /webglRenderTruthStats\.meshUndrawable \+= 1;/);
  assert.match(webgpuSource, /truthApi\.publish\(telemetryState\.sink, \{/);
  assert.match(webgpuSource, /meshUndrawable: webGPUCountUndrawableMeshObjects\(bundle\)/);
});

test("render truth: the WebGPU post chain is marked at the single dispatch funnel", () => {
  // Counting inside fullscreenPass (rather than in each switch case) means a
  // newly added effect cannot forget to report itself, and bloom's four
  // internal passes are counted honestly.
  const funnel = webgpuSource.slice(
    webgpuSource.search(/function fullscreenPass\(encoder\s*,\s*pipeline\s*,\s*bindGroup\s*,\s*targetView\s*,\s*options\s*\)/)
  ).slice(0, 1400);
  assert.match(funnel, /pass\.end\(\);/);
  assert.match(funnel, /activePostChain && activePostIndex >= 0/);
  // ...and the final blit must NOT be attributed to the last authored effect.
  assert.match(webgpuSource, /activePostIndex = -1;\n\n {8}\/\/ If no effects matched or we need a final blit\./);
});

test("render truth: the WebGPU customPost dead path reports WHY it did not draw", () => {
  const marker = "// Not yet compiled (first frame) or failed → identity passthrough.";
  const index = webgpuSource.indexOf(marker);
  assert.ok(index > 0, "customPost identity-passthrough branch not found");
  const branch = webgpuSource.slice(index, index + 1600);
  assert.match(
    branch,
    /const cpState = wgpuPostCustomPipelineState\(cpRes, effect, customPostFailed, truth, customPostWGSLModuleSource\);\s*truth\.mark\(postChain, i, cpState, 0\)/,
  );

  const helperMatch = webgpuSource.match(/  function wgpuPostCustomPipelineState\([\s\S]*?\n  \}/);
  assert.ok(helperMatch, "customPost pipeline-state helper not found");
  const helperSource = helperMatch[0];
  assert.match(helperSource, /truth\.PIPELINE_PENDING/);
  assert.match(helperSource, /truth\.PIPELINE_FAILED/);
  assert.match(helperSource, /truth\.PIPELINE_MISSING/);

  const helperContext = vm.createContext({});
  const helperTranspiled = ts.transpileModule(
    helperSource + "\n;globalThis.__customPostPipelineStateTest = wgpuPostCustomPipelineState;\n",
    {
      fileName: "webgpu-post-custom-state.ts",
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    },
  ).outputText;
  vm.runInContext(helperTranspiled, helperContext, { filename: "webgpu-post-custom-state.ts" });
  const pipelineState = (helperContext as any).__customPostPipelineStateTest;
  const truth = {
    PIPELINE_PENDING: "pending",
    PIPELINE_FAILED: "failed",
    PIPELINE_MISSING: "missing",
  };
  const customPostFailed = new Set(["remembered-failure"]);
  let sourceLookups = 0;
  const sourceLookup = (effect: any) => {
    sourceLookups++;
    return effect.name === "authored";
  };
  const state = (cpRes: any, effect: any, failed = customPostFailed) =>
    pipelineState(cpRes, effect, failed, truth, sourceLookup);

  assert.equal(state({ pending: true, failed: true }, { name: "authored" }), "pending", "pending takes precedence and avoids source lookup");
  assert.equal(state({ failed: true }, { name: "authored" }), "failed", "explicit failure avoids source lookup");
  assert.equal(state(null, { name: "remembered-failure" }), "failed", "remembered failure avoids source lookup");
  assert.equal(state(null, { name: "authored" }, new Set()), "pending", "authored but uncompiled source is pending");
  assert.equal(state(null, { name: "missing" }, new Set()), "missing", "missing source is reported as missing");
  assert.equal(sourceLookups, 2, "only authored-source and missing-source cases look up WGSL");
});

test("render truth: authored Selena shader modules capture browser compilation info", () => {
  // getCompilationInfo() is the browser's own verdict, and the only place a
  // Tint-versus-naga disagreement surfaces as text rather than wrong pixels.
  const authoredModules = [...webgpuSource.matchAll(/(\w+) = \w+\.createShaderModule\(\{ label: ("(?:selena-[^"]*|[^"]*-authored-[^"]*)"(?: \+ name)?), code: [^}]+\}\);/g)];
  assert.ok(authoredModules.some(([, , label]) => label === '"selena-material"'));
  for (const match of authoredModules) {
    const [creation, shaderModule, label] = match;
    const nextLine = webgpuSource.slice(match.index + creation.length).trimStart().split("\n", 1)[0];
    assert.equal(nextLine, `renderTruth().captureShaderInfo(${shaderModule}, ${label});`, label);
  }
});

test("render truth: device loss and uncaptured GPU errors reach the journal", () => {
  assert.match(webgpuSource, /renderTruth\(\)\.record\("device-lost"/);
  assert.match(webgpuSource, /addEventListener\("uncapturederror"/);
  assert.match(webgpuSource, /function uncaptured\(event/);
  assert.match(pipelineRecoverySource, /truth\.pipelineFailure\(pass \|\| "core", label, message\)/);
});

test("render truth: the mount publishes ONE machine-readable backend record", () => {
  assert.match(backendMountSource, /function sceneRenderBackendTruth\(mount\s*,\s*renderer\s*,\s*fallbackReason\s*,\s*degraded\s*\)/);
  assert.match(backendMountSource, /data-gosx-scene3d-render-backend-truth/);
  assert.match(backendMountSource, /data-gosx-scene3d-render-gpu/);
  // gpu must be derived from the backend that actually ran, so a Canvas2D
  // mount -- which runs no shader at all -- can never report gpu=true.
  assert.match(backendMountSource, /gpu: kind === "webgpu" \|\| kind === "webgl"/);
});

test("scene status binding exposes the rolling frame percentile in milliseconds", () => {
  const start = backendMountSource.search(/  function sceneSyncStatusBindings\(mount\s*(?:,\s*[^)]*)?\)\s*\{/);
  const end = backendMountSource.indexOf("\n  function createSceneAdaptiveQualityState", start);
  assert.ok(start >= 0 && end > start, "Scene3D status binding function should be present");
  const output = {
    hidden: true,
    textContent: "measuring…",
    attrs: new Map([["data-gosx-scene3d-status", "frame-p95"]]),
    getAttribute(name) { return this.attrs.get(name) || null; },
    setAttribute(name, value) { this.attrs.set(name, String(value)); },
  };
  const scope = {
    parentNode: null,
    hasAttribute(name) { return name === "data-gosx-scene3d-status-scope"; },
    querySelectorAll(selector) {
      assert.equal(selector, "[data-gosx-scene3d-status]");
      return [output];
    },
  };
  const mount = {
    parentNode: scope,
    hasAttribute() { return false; },
    getAttribute(name) { return name === "data-gosx-scene3d-quality-p95-ms" ? "12.34" : null; },
  };
  const context = {
    Number,
    mount,
    sceneStatusBindingLabel(value) { return String(value); },
    setAttrValue(element, name, value) { element.setAttribute(name, value); },
  };
  vm.runInNewContext(`${backendMountSource.slice(start, end)}\nsceneSyncStatusBindings(mount);`, context);
  assert.equal(output.textContent, "12.3 ms");
  assert.equal(output.attrs.get("data-state"), "ready");
  assert.equal(output.hidden, false);
});

test("scene status binding reports that frame-p95 is measuring without a sample", () => {
  const start = backendMountSource.search(/  function sceneSyncStatusBindings\(mount\s*(?:,\s*[^)]*)?\)\s*\{/);
  const end = backendMountSource.indexOf("\n  function createSceneAdaptiveQualityState", start);
  assert.ok(start >= 0 && end > start, "Scene3D status binding function should be present");
  const output = {
    hidden: true,
    textContent: "",
    attrs: new Map([["data-gosx-scene3d-status", "frame-p95"]]),
    getAttribute(name) { return this.attrs.get(name) || null; },
    setAttribute(name, value) { this.attrs.set(name, String(value)); },
  };
  const scope = {
    parentNode: null,
    hasAttribute(name) { return name === "data-gosx-scene3d-status-scope"; },
    querySelectorAll() { return [output]; },
  };
  const mount = {
    parentNode: scope,
    hasAttribute() { return false; },
    getAttribute() { return null; },
  };
  const context = {
    Number,
    mount,
    sceneStatusBindingLabel(value) { return String(value); },
    setAttrValue(element, name, value) { element.setAttribute(name, value); },
  };
  vm.runInNewContext(`${backendMountSource.slice(start, end)}\nsceneSyncStatusBindings(mount);`, context);
  assert.equal(output.textContent, "measuring…");
  assert.equal(output.attrs.get("data-state"), "measuring");
  assert.equal(output.hidden, false);
});
