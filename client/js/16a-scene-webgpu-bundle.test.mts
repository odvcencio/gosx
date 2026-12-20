// Render-bundle tests for the WebGPU renderer (16a-scene-webgpu.js).
//
// A GPURenderBundle records a draw set once and replays it with one
// executeBundles call. The saving is real; the hazard is real too. A bundle
// holds its pipelines, bind groups and buffers BY REFERENCE, so replaying a
// bundle whose draw set moved on renders the wrong image and reports no error.
//
// The renderer does not guess at the determinants. It records the command stream
// the frame WOULD encode and compares it against the stream the cached bundle
// was built from. These tests pin that machinery: the token stream, the identity
// stamping, the layout key, the eligibility gate and the invalidation.
//
// What runs here and what does not:
//   - Every helper below runs for real, in a node:vm context that loads the
//     shipped source the way the bundle concatenates it.
//   - No WebGPU adapter exists in a headless environment, so no test here reads
//     a rendered pixel. The renderer-level integration (encode once, replay
//     after, re-encode on change) is executed against a recording fake device in
//     runtime.test.js.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import rendererSourceSet from "./scene3d-renderer-source-set.ts";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";

const { readSceneRendererBackendSrc } = rendererSourceSet;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "bootstrap-src");

function readSource(name: string) {
  return fs.readFileSync(name.startsWith("../") ? path.join(__dirname, name) : path.join(srcDir, name), "utf8");
}

const webgpuSource = readSceneRendererBackendSrc("webgpu");
const webgpuScript = ts.transpileModule(webgpuSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const computeSource = readSource("../runtime/scene3d/compute.ts");
const computeBridgeSource = readSource("26e1-feature-scene3d-webgpu-compute-bridge.ts");

test("pipeline validation helpers cross the gated WebGPU chunk boundary", () => {
  for (const helper of ["sceneReportPipelineFailure", "sceneShaderModuleError"]) {
    assert.match(
      computeSource,
      new RegExp(`Object\\.assign\\([\\s\\S]*\\b${helper}\\b`),
      `${helper} must be published by the base Scene3D chunk`,
    );
    assert.match(
      computeBridgeSource,
      new RegExp(
        `(?:var ${helper} = sceneApi\\.${helper};|function ${helper}\\([\\s\\S]*api\\.${helper})`,
      ),
      `${helper} must be imported by the WebGPU feature chunk`,
    );
  }
});

function createContext() {
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    Math,
    JSON,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Float32Array,
    Uint32Array,
    Uint8Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    Promise,
    Error,
    Map,
    Set,
    parseInt,
    parseFloat,
    isFinite,
    performance: { now: () => 0 },
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, MAP_READ: 4, VERTEX: 8, STORAGE: 16, COPY_SRC: 32, INDIRECT: 64 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 1, COPY_SRC: 2, TEXTURE_BINDING: 4, COPY_DST: 8, STORAGE_BINDING: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.__gosx_scene3d_api = {};
  sandbox.setTimeout = (fn: () => void) => { fn(); return 0; };
  sandbox.clearTimeout = () => {};

  const context = vm.createContext(sandbox);
  const prelude = `
    function sceneNumber(value, fallback) {
      var n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    }
    function sceneBool(value, fallback) { return value == null ? fallback : !!value; }
    function clamp01(v) { return Math.max(0, Math.min(1, Number(v) || 0)); }
    function normalizeSceneKind(value) {
      return typeof value === "string" ? value.trim().toLowerCase() : "box";
    }
    function normalizeSceneCameraKind(value, fallback) { return fallback; }
    function sceneRenderCamera(camera) { return camera; }
    function sceneOrthographicBounds() { return { left: -3, right: 3, top: 3, bottom: -3 }; }
    function queueInputSignal() {}
    function sceneProjectPoint() { return null; }
  `;
  vm.runInContext(prelude, context, { filename: "prelude.js" });
  vm.runInContext(readSource("11-scene-math.ts"), context, { filename: "11-scene-math.ts" });
  vm.runInContext(readSource("17-scene-input.ts"), context, { filename: "17-scene-input.ts" });
  vm.runInContext(webgpuScript, context, { filename: "16a-scene-webgpu.js" });
  return { context, sandbox };
}

function api() {
  return createContext().sandbox.__gosx_scene3d_api;
}

// --- Identity stamping ------------------------------------------------------

test("the recorder gives each GPU object a stable identity", () => {
  const scene = api();
  const counter = { next: 1 };
  const a = { label: "pipeline-a" };
  const b = { label: "pipeline-b" };
  const first = scene.sceneWebGPUBundleObjectID(a, counter);
  assert.equal(scene.sceneWebGPUBundleObjectID(a, counter), first, "the same object keeps its id");
  assert.notEqual(scene.sceneWebGPUBundleObjectID(b, counter), first, "a different object gets a different id");
});

test("a null or primitive argument records as id 0 and never collides", () => {
  const scene = api();
  const counter = { next: 1 };
  assert.equal(scene.sceneWebGPUBundleObjectID(null, counter), 0);
  assert.equal(scene.sceneWebGPUBundleObjectID(undefined, counter), 0);
  assert.equal(scene.sceneWebGPUBundleObjectID(7, counter), 0);
  // A real object never receives id 0, so a stamped object can never be
  // mistaken for a missing one.
  assert.ok(scene.sceneWebGPUBundleObjectID({}, counter) > 0);
});

test("the identity stamp does not show up in enumeration or JSON", () => {
  const scene = api();
  const counter = { next: 1 };
  const buffer = { size: 64 };
  scene.sceneWebGPUBundleObjectID(buffer, counter);
  assert.deepEqual(Object.keys(buffer), ["size"], "the stamp must be non-enumerable");
  assert.equal(JSON.stringify(buffer), '{"size":64}');
});

test("a frozen object refuses the stamp and makes the frame ineligible", () => {
  const scene = api();
  const recorder = scene.createSceneWebGPUDrawRecorder();
  recorder.setPipeline(Object.freeze({ label: "frozen" }));
  recorder.draw(3);
  assert.equal(recorder.unsupportedCount(), 1, "an unstampable object must be reported");
});

// --- The recorder -----------------------------------------------------------

type DrawRecorder = {
  setPipeline(pipeline: object): void;
  setBindGroup(slot: number, group: object): void;
  setVertexBuffer(slot: number, buffer: object, offset: number, size: number): void;
  draw(count: number, instances?: number, first?: number, base?: number): void;
  drawIndirect(buffer: object, offset: number): void;
};

function recordCalls(recorder: DrawRecorder, pipeline: object, group: object, buffer: object) {
  recorder.setPipeline(pipeline);
  recorder.setBindGroup(0, group);
  recorder.setVertexBuffer(0, buffer, 0, 48);
  recorder.draw(36, 1, 0, 0);
}

test("the recorder counts draws and issues no WebGPU calls", () => {
  const scene = api();
  const recorder = scene.createSceneWebGPUDrawRecorder();
  const pipeline = { label: "pbr" };
  const group = { label: "frame" };
  const buffer = { label: "positions" };
  recordCalls(recorder, pipeline, group, buffer);
  recorder.drawIndirect({ label: "args" }, 0);
  assert.equal(recorder.drawCount(), 2, "draw and drawIndirect both count");
  assert.equal(recorder.unsupportedCount(), 0);
  assert.ok(recorder.length() > 0);
});

test("reset clears the stream so the next frame starts clean", () => {
  const scene = api();
  const recorder = scene.createSceneWebGPUDrawRecorder();
  recordCalls(recorder, { a: 1 }, { b: 2 }, { c: 3 });
  const length = recorder.length();
  recorder.reset();
  assert.equal(recorder.length(), 0);
  assert.equal(recorder.drawCount(), 0);
  assert.ok(length > 0);
});

// --- The bundle cache -------------------------------------------------------
//
// The cache is the whole correctness argument. Each test below changes exactly
// one determinant and asserts the cache refuses to replay.

function cacheHarness() {
  const scene = api();
  const cache = scene.createSceneWebGPUBundleCache();
  const objects = {
    pipeline: { label: "pbr-opaque" },
    altPipeline: { label: "pbr-alpha" },
    frame: { label: "frame-bind-group" },
    altFrame: { label: "frame-bind-group-2" },
    material: { label: "material-bind-group" },
    positions: { label: "positions" },
    altPositions: { label: "positions-grown" },
    args: { label: "indirect-args" },
  };
  return { scene, cache, objects };
}

// encode builds the stream a frame would produce. The `state` object lets a test
// vary one determinant at a time.
function encodeFrame(state: ReturnType<typeof baseState>) {
  return function(target: DrawRecorder) {
    target.setPipeline(state.pipeline);
    target.setBindGroup(0, state.frame);
    target.setBindGroup(1, state.material);
    target.setVertexBuffer(0, state.positions, state.offset, state.size);
    target.draw(state.vertexCount, state.instanceCount, 0, 0);
  };
}

function baseState(objects: ReturnType<typeof cacheHarness>["objects"]) {
  return {
    pipeline: objects.pipeline,
    frame: objects.frame,
    material: objects.material,
    positions: objects.positions,
    offset: 0,
    size: 432,
    vertexCount: 36,
    instanceCount: 1,
  };
}

const LAYOUT = "bgra8unorm|depth24plus|1";

function planTwice(
  cache: ReturnType<typeof cacheHarness>["cache"],
  layout: string,
  state: ReturnType<typeof baseState>,
  mutate: ((state: ReturnType<typeof baseState>) => void) | null,
) {
  const first = cache.plan(layout, encodeFrame(state));
  assert.equal(first.eligible, true);
  assert.equal(first.reusable, false, "the first frame has nothing to replay");
  cache.adopt(layout, { __kind: "renderBundle" });
  if (mutate) mutate(state);
  return cache.plan(layout, encodeFrame(state));
}

test("an unchanged frame replays the cached bundle", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), null);
  assert.equal(verdict.reusable, true);
  assert.equal(verdict.reason, "replay");
});

test("a changed pipeline forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), (state) => {
    state.pipeline = objects.altPipeline;
  });
  assert.equal(verdict.reusable, false);
  assert.equal(verdict.reason, "re-encode");
});

// This is the case that motivated memoizing the frame bind group. The renderer
// used to build a new one every frame, so no bundle could ever replay.
test("a rebuilt bind group forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), (state) => {
    state.frame = objects.altFrame;
  });
  assert.equal(verdict.reusable, false);
});

// A buffer whose CONTENTS change is fine — writeBuffer reaches the replayed
// draw. A buffer that is REPLACED is not, because the bundle holds the old one.
test("a reallocated vertex buffer forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), (state) => {
    state.positions = objects.altPositions;
  });
  assert.equal(verdict.reusable, false);
});

test("a changed vertex-buffer byte offset forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), (state) => {
    state.offset = 144;
  });
  assert.equal(verdict.reusable, false);
});

test("a changed vertex-buffer byte size forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), (state) => {
    state.size = 216;
  });
  assert.equal(verdict.reusable, false);
});

test("a changed vertex count forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), (state) => {
    state.vertexCount = 24;
  });
  assert.equal(verdict.reusable, false);
});

test("a changed instance count forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const verdict = planTwice(cache, LAYOUT, baseState(objects), (state) => {
    state.instanceCount = 2;
  });
  assert.equal(verdict.reusable, false);
});

test("an extra draw forces a re-encode even when every earlier token matches", () => {
  const { cache, objects } = cacheHarness();
  const state = baseState(objects);
  cache.plan(LAYOUT, encodeFrame(state));
  cache.adopt(LAYOUT, { __kind: "renderBundle" });
  const verdict = cache.plan(LAYOUT, (target: DrawRecorder) => {
    encodeFrame(state)(target);
    target.draw(6, 1, 0, 0);
  });
  assert.equal(verdict.reusable, false, "a longer stream must never match a shorter one");
});

test("a removed draw forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const state = baseState(objects);
  cache.plan(LAYOUT, (target: DrawRecorder) => {
    encodeFrame(state)(target);
    target.draw(6, 1, 0, 0);
  });
  cache.adopt(LAYOUT, { __kind: "renderBundle" });
  const verdict = cache.plan(LAYOUT, encodeFrame(state));
  assert.equal(verdict.reusable, false, "a shorter stream must never match a longer one");
});

// The layout key covers what a bundle encoder bakes in and the command stream
// cannot see: the colour format, the depth format and the sample count.
test("a changed render-target layout forces a re-encode", () => {
  const { cache, objects } = cacheHarness();
  const state = baseState(objects);
  cache.plan(LAYOUT, encodeFrame(state));
  cache.adopt(LAYOUT, { __kind: "renderBundle" });
  const verdict = cache.plan("bgra8unorm|depth24plus|4", encodeFrame(state));
  assert.equal(verdict.reusable, false, "an MSAA change invalidates the bundle");
});

test("the layout key names the colour format, the depth format and the sample count", () => {
  const scene = api();
  assert.equal(scene.sceneWebGPUBundleLayoutKey("bgra8unorm", "depth24plus", 4), "bgra8unorm|depth24plus|4");
  assert.notEqual(
    scene.sceneWebGPUBundleLayoutKey("rgba8unorm", "depth24plus", 1),
    scene.sceneWebGPUBundleLayoutKey("bgra8unorm", "depth24plus", 1),
  );
});

test("a frame with no draws is ineligible rather than replayed", () => {
  const { cache } = cacheHarness();
  const verdict = cache.plan(LAYOUT, () => {});
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, "no-draws");
  assert.equal(verdict.reusable, false);
});

test("invalidate drops the cached bundle", () => {
  const { cache, objects } = cacheHarness();
  const state = baseState(objects);
  cache.plan(LAYOUT, encodeFrame(state));
  cache.adopt(LAYOUT, { __kind: "renderBundle" });
  cache.invalidate();
  assert.equal(cache.bundle(), null);
  assert.equal(cache.plan(LAYOUT, encodeFrame(state)).reusable, false);
});

test("the cache counts encodes and replays for the diagnostics", () => {
  const { cache, objects } = cacheHarness();
  const state = baseState(objects);
  cache.plan(LAYOUT, encodeFrame(state));
  cache.adopt(LAYOUT, { __kind: "renderBundle" });
  for (let frame = 0; frame < 3; frame += 1) {
    assert.equal(cache.plan(LAYOUT, encodeFrame(state)).reusable, true);
    cache.markReplayed();
  }
  const stats = cache.stats();
  assert.equal(stats.encodes, 1, "one encode for four frames");
  assert.equal(stats.replays, 3);
  assert.equal(stats.draws, 1);
});

// An indirect draw is the strongest bundling case: the GPU owns the instance
// count, so the command stream never changes while the scene animates.
test("an indirect draw replays while its argument buffer contents change", () => {
  const { cache } = cacheHarness();
  const args = { label: "indirect-args" };
  const encode = (target: DrawRecorder) => {
    target.setPipeline({ label: "instanced" });
    target.setVertexBuffer(0, args, 0, 16);
    target.drawIndirect(args, 0);
  };
  // Reuse the SAME objects across frames, which is what the renderer's caches
  // guarantee for an instanced mesh under GPU cull.
  const pipeline = { label: "instanced" };
  const buffer = { label: "survivors" };
  const stable = (target: DrawRecorder) => {
    target.setPipeline(pipeline);
    target.setVertexBuffer(0, buffer, 0, 16);
    target.drawIndirect(args, 0);
  };
  void encode;
  cache.plan(LAYOUT, stable);
  cache.adopt(LAYOUT, { __kind: "renderBundle" });
  assert.equal(cache.plan(LAYOUT, stable).reusable, true);
  // A changed indirect OFFSET is a different draw and must invalidate.
  const shifted = (target: DrawRecorder) => {
    target.setPipeline(pipeline);
    target.setVertexBuffer(0, buffer, 0, 16);
    target.drawIndirect(args, 16);
  };
  assert.equal(cache.plan(LAYOUT, shifted).reusable, false);
});

// --- Eligibility ------------------------------------------------------------

const ELIGIBLE = {
  disabled: false,
  hasWater: false,
  hasPoints: false,
  hasLabels: false,
  hasScreenLines: false,
  hasSurfaces: false,
  hasWorldLines: false,
  hasDynamicMeshes: false,
  hasBundleableDraws: true,
};

test("a mesh-only frame qualifies for bundling", () => {
  const scene = api();
  assert.equal(scene.sceneWebGPUBundleIneligibleReason(ELIGIBLE), "");
});

test("every excluded draw path names itself", () => {
  const scene = api();
  const cases = [
    ["disabled", "disabled"],
    ["hasWater", "water"],
    ["hasPoints", "points"],
    ["hasLabels", "labels"],
    ["hasScreenLines", "screen-lines"],
    ["hasSurfaces", "surfaces"],
    ["hasWorldLines", "world-lines"],
    ["hasDynamicMeshes", "dynamic-meshes"],
  ];
  for (const [flag, reason] of cases) {
    const flags = { ...ELIGIBLE };
    flags[flag] = true;
    assert.equal(
      scene.sceneWebGPUBundleIneligibleReason(flags),
      reason,
      `${flag} must report "${reason}" so a stale image can be diagnosed`,
    );
  }
});

test("a frame with nothing to draw reports nothing-to-bundle", () => {
  const scene = api();
  assert.equal(
    scene.sceneWebGPUBundleIneligibleReason({ ...ELIGIBLE, hasBundleableDraws: false }),
    "nothing-to-bundle",
  );
});

test("the dynamic-mesh scan covers all three passes", () => {
  const scene = api();
  const isDynamic = (obj: { dynamic?: boolean } | null) => Boolean(obj && obj.dynamic);
  for (const pass of ["opaque", "alpha", "additive"]) {
    const drawList = { opaque: [], alpha: [], additive: [] };
    drawList[pass] = [{}, { dynamic: true }];
    assert.equal(
      scene.sceneWebGPUDrawListHasDynamicMesh(drawList, isDynamic),
      true,
      `a dynamic object in the ${pass} pass must be found`,
    );
  }
  assert.equal(
    scene.sceneWebGPUDrawListHasDynamicMesh({ opaque: [{}], alpha: [{}], additive: [{}] }, isDynamic),
    false,
  );
  assert.equal(scene.sceneWebGPUDrawListHasDynamicMesh(null, isDynamic), false);
});

// --- Renderer wiring, verified against the shipped source -------------------
//
// The checks below read the renderer text. They cannot prove an image; they
// prove the wiring is the wiring these unit tests reason about. The executing
// end-to-end test lives in runtime.test.js.

test("opaque runs replay only matching bindings and update their live data once per frame", () => {
  const run = vm.runInContext("wgpuDrawOpaqueRun", createContext().context);
  type BundleDescriptor = { colorFormats: string[]; depthStencilFormat: string; sampleCount: number };
  const draws: unknown[] = [], descriptors: BundleDescriptor[] = [], replay: object[] = [];
  const target = () => ({
    setPipeline(pipeline: object) { draws.push(pipeline); },
    setBindGroup(slot: number, group: object, offsets: Iterable<number>) { draws.push([slot, group, ...offsets]); },
    setVertexBuffer(slot: number, buf: object, offset: number, size: number) { draws.push([slot, buf, offset, size]); },
    setIndexBuffer(buf: object, format: string, offset: number, size: number) { draws.push([buf, format, offset, size]); },
    drawIndexedIndirect(buf: object, offset: number) { draws.push([buf, offset]); },
  });
  const pass = { ...target(), executeBundles([bundle]: object[]) { replay.push(bundle); } };
  const s = { device: { createRenderBundleEncoder(desc: BundleDescriptor) {
    descriptors.push(desc);
    return { ...target(), finish() { return {}; } };
  } } };
  let updates = 0, buffer = {}, offset = 256;
  const pipeline = {}, group = {}, offsets = new Uint32Array(1);
  function frame(format = "rgba16float") {
    run(s, pass, "opaque", 32, format, (encoder: ReturnType<typeof target>) => {
      updates++;
      encoder.setPipeline(pipeline);
      offsets[0] = offset;
      encoder.setBindGroup(1, group, offsets);
      offsets[0] = 0;
      encoder.setVertexBuffer(0, buffer, 12, 144);
      encoder.setIndexBuffer(buffer, "uint16", 8, 128);
      encoder.drawIndexedIndirect(buffer, 32);
    });
  }
  frame();
  assert.deepEqual(draws, [pipeline, [1, group, 256], [0, buffer, 12, 144], [buffer, "uint16", 8, 128], [buffer, 32]]);
  frame();
  frame();
  assert.equal(updates, 3);
  assert.equal(descriptors.length, 1);
  assert.equal(descriptors[0].colorFormats[0], "rgba16float");
  assert.equal(descriptors[0].depthStencilFormat, "depth24plus");
  assert.equal(descriptors[0].sampleCount, 1);
  assert.equal(replay.length, 2);
  assert.equal(replay[0], replay[1]);
  offset = 512;
  frame();
  assert.equal(replay.length, 2);
  assert.deepEqual(draws.at(-4), [1, group, 512]);
  frame();
  assert.notEqual(replay[2], replay[1]);
  buffer = {};
  frame();
  frame("bgra8unorm");
  assert.equal(replay.length, 3);
  const lastDraw = draws.at(-1);
  assert.equal(Array.isArray(lastDraw) && lastDraw[0], buffer);
  frame("bgra8unorm");
  assert.equal(replay.length, 4);
  assert.equal(descriptors.at(-1)?.colorFormats[0], "bgra8unorm");
  assert.equal(updates, 8);
  frame("depth24plus");
  frame("depth24plus");
  assert.equal(descriptors.at(-1)?.colorFormats.length, 0);
  assert.equal(descriptors.at(-1)?.depthStencilFormat, "depth24plus");
  assert.equal(replay.length, 5);
  assert.equal(updates, 10);
});

test("opaque run snapshots dynamic offsets and isolates changing command streams by slot", () => {
  const run = vm.runInContext("wgpuDrawOpaqueRun", createContext().context);
  type Command = unknown[];
  type State = {
    pipeline: object; group: object; group2: object; vertex: object; index?: object; indirect?: object;
    single: number; multi: number[];
  };
  const direct: Command[] = [], replay: { calls: Command[] }[] = [], encoded: Command[][] = [];
  const target = (calls: Command[]) => ({
    setPipeline(pipeline: object) { calls.push(["pipeline", pipeline]); },
    setBindGroup(slot: number, group: object, offsets?: Iterable<number>) {
      calls.push(["bind", slot, group, offsets ? Array.from(offsets) : []]);
    },
    setVertexBuffer(slot: number, buffer: object, offset: number, size: number) { calls.push(["vertex", slot, buffer, offset, size]); },
    setIndexBuffer(buffer: object, format: string, offset: number, size: number) { calls.push(["index", buffer, format, offset, size]); },
    draw(count: number, instances: number, first: number, base: number) { calls.push(["draw", count, instances, first, base]); },
    drawIndexedIndirect(buffer: object, offset: number) { calls.push(["indirect", buffer, offset]); },
  });
  const pass = {
    ...target(direct),
    executeBundles([bundle]: { calls: Command[] }[]) { replay.push(bundle); },
  };
  const s = { device: { createRenderBundleEncoder() {
    const calls: Command[] = [];
    encoded.push(calls);
    return { ...target(calls), finish() { return { calls }; } };
  } } };
  // Deliberately reuse and mutate this scratch array; fake WebGPU snapshots it at call time.
  const offsets = new Uint32Array(2);
  function frame(slot: string, state: State) {
    run(s, pass, slot, 32, "rgba16float", (encoder: ReturnType<typeof target>) => {
      encoder.setPipeline(state.pipeline);
      offsets[0] = state.single;
      encoder.setBindGroup(1, state.group, offsets.subarray(0, 1));
      offsets.fill(0);
      offsets.set(state.multi);
      encoder.setBindGroup(2, state.group2, offsets);
      offsets.fill(0);
      encoder.setVertexBuffer(0, state.vertex, 12, 144);
      if (state.index) encoder.setIndexBuffer(state.index, "uint16", 8, 128);
      encoder.draw(3, 1, 0, 0);
      if (state.indirect) encoder.drawIndexedIndirect(state.indirect, 24);
    });
  }
  const expected = (state: State): Command[] => [
    ["pipeline", state.pipeline], ["bind", 1, state.group, [state.single]],
    ["bind", 2, state.group2, state.multi], ["vertex", 0, state.vertex, 12, 144],
    ...(state.index ? [["index", state.index, "uint16", 8, 128] as Command] : []),
    ["draw", 3, 1, 0, 0],
    ...(state.indirect ? [["indirect", state.indirect, 24] as Command] : []),
  ];
  const make = (id: string, shape: "short" | "full" | "grown" = "full"): State => ({
    pipeline: { id: `pipeline-${id}` }, group: { id: `group-${id}` }, group2: { id: `group2-${id}` },
    vertex: { id: `vertex-${id}` }, single: id.length * 64, multi: [id.length * 128, id.length * 256],
    ...(shape !== "short" ? { index: { id: `index-${id}` } } : {}),
    ...(shape === "grown" ? { indirect: { id: `indirect-${id}` } } : {}),
  });
  const emitted = (before: number, state: State) => assert.deepEqual(direct.slice(before), expected(state));

  const first = make("first");
  let before = direct.length;
  frame("opaque-a", first);
  emitted(before, first);

  // Same-length changes in succession must each refresh the snapshot, not replay stale bindings.
  const changed = make("changed");
  before = direct.length;
  frame("opaque-a", changed);
  emitted(before, changed);
  frame("opaque-a", changed);
  assert.deepEqual(replay[0].calls, expected(changed));
  assert.deepEqual(encoded[0], expected(changed));

  // Shrinking a previously longer run cannot leave its old index binding behind.
  const short = make("short", "short");
  before = direct.length;
  frame("opaque-a", short);
  emitted(before, short);
  frame("opaque-a", short);
  assert.deepEqual(replay[1].calls, expected(short));

  // Growing again records the added command; the next identical stream replays it.
  const grown = make("grown", "grown");
  before = direct.length;
  frame("opaque-a", grown);
  emitted(before, grown);
  frame("opaque-a", grown);
  assert.deepEqual(replay[2].calls, expected(grown));

  // A different slot with matching command shape still owns distinct resources and bundle.
  const otherSlot = make("other", "grown");
  before = direct.length;
  frame("opaque-b", otherSlot);
  emitted(before, otherSlot);
  frame("opaque-b", otherSlot);
  assert.notEqual(replay[3], replay[2]);
  assert.deepEqual(replay[3].calls, expected(otherSlot));
  assert.equal(replay.length, 4);
});


test("the bundle encoder is created with the same formats the main pass uses", () => {
  const start = webgpuSource.indexOf("device.createRenderBundleEncoder({", webgpuSource.indexOf("var bundleContext ="));
  assert.notEqual(start, -1, "the renderer must create a render bundle encoder");
  const body = webgpuSource.slice(start, start + 400);
  assert.match(body, /colorFormats: \[pipeState\.targetFormat\]/);
  assert.match(body, /depthStencilFormat: "depth24plus"/);
  assert.match(body, /sampleCount: sampleCount/);
  // The PBR pipelines are keyed on the same render-target values plus the
  // determinant-selected front-face variant, so a bundle built from them is
  // compatible with the pass by construction.
  assert.match(
    webgpuSource,
    /function sceneWebGPUPipelineKind\(reflected\s*, base\s*\) \{\s*return reflected \? base \+ "-cw" : base;\s*\}/,
  );
  assert.match(
    webgpuSource,
    /wgpuPipelineKey\(\(detail === true \? sceneDetailVariantKey\(kind, true\) : variant \? variant\.key \+ ":" \+ kind : kind\) \+ \(uv1 \? ":uv1" \+ uv1 : ""\)(?: \+ \(doubleSided \? ":ds" : ""\))?, blendMode, depthWrite, pipeState\.targetFormat, "depth24plus", pipeState\.activeSampleCount\)/,
  );
});

test("the direct draw block is skipped only when a bundle carried the frame", () => {
  assert.match(
    webgpuSource,
    /if \(telemetryState\.frameStats\.bundleState === "direct" && \(hasPBRData \|\| hasInstancedData \|\| hasWorldLines \|\| hasSurfaces\)\)/,
    "an ineligible or re-encoded frame must still reach the direct path exactly once",
  );
});

test("the recorder and the real encoder run the same encode function", () => {
  const start = webgpuSource.indexOf("function encodeBundleableSceneDraws(");
  assert.notEqual(start, -1);
  // One function drives both targets. That is what removes the blind spots: the
  // recorder cannot miss a command the encoder issues.
  assert.match(webgpuSource, /s\.webGPUBundleCache\.plan\(bundleLayoutKey, function\(recorder\s*\) \{\s*\n\s*encodeBundleableSceneDraws\(drawState, s\.device, recorder, bundleContext\);/);
  assert.match(webgpuSource, /encodeBundleableSceneDraws\(drawState, s\.device, bundleEncoder, bundleContext\);/);
});

test("the frame bind group is memoized, or no bundle could ever replay", () => {
  const start = webgpuSource.indexOf("function createFrameBindGroup(");
  assert.notEqual(start, -1);
  const body = webgpuSource.slice(start, webgpuSource.indexOf("function _createFrameBindGroupUncached(", start));
  for (const field of ["frame", "lights", "fog", "env", "view0", "view1", "sampler", "shadow"]) {
    assert.match(body, new RegExp(`cache\\.${field} ===`), `the cache must compare ${field} by identity`);
  }
  assert.match(body, /cache\.device === device/, "a device-loss recovery must rebuild the bind group");
});

test("the page can force direct encoding", () => {
  assert.match(
    webgpuSource,
    /window\.__gosx_scene3d_webgpu_render_bundles !== false/,
    "an escape hatch must exist for a suspected stale replay",
  );
});

test("the bundle state reaches the diagnostics attributes", () => {
  for (const name of [
    "data-gosx-scene3d-webgpu-bundle-state",
    "data-gosx-scene3d-webgpu-bundle-reason",
    "data-gosx-scene3d-webgpu-bundle-encodes",
    "data-gosx-scene3d-webgpu-bundle-replays",
    "data-gosx-scene3d-webgpu-bundle-draws",
  ]) {
    assert.ok(webgpuSource.includes(name), `${name} must be published`);
  }
});

test("renderer source reader erases optional parameter types without moving executable source", () => {
  const fixture = "function probe(value?: number): number { return value ?? 1; }\n";
  const source = readSceneRendererBackendSrc("webgpu", { readSource: () => fixture });
  assert.equal(source.indexOf("return value"), fixture.indexOf("return value"));
  const context = vm.createContext({});
  vm.runInContext(source, context);
  assert.equal(context.probe(), 1);
  assert.equal(context.probe(7), 7);
});


test("alternating Selena bindings stop consecutive bundle re-encodes and recover once stable", () => {
  const cache = api().createSceneWebGPUBundleCache();
  const pipeline = { label: "selena" };
  const groups = [{ label: "storage-A" }, { label: "storage-B" }];
  let encodes = 0, direct = 0;
  for (let frame = 0; frame < 20; frame++) {
    const plan = cache.plan(LAYOUT, target => {
      target.setPipeline(pipeline);
      target.setBindGroup(0, groups[frame % 2]);
      target.draw(3);
    });
    if (plan.eligible && !plan.reusable) { cache.adopt(LAYOUT, {}); encodes++; }
    if (!plan.eligible) { assert.equal(plan.reason, "binding-thrash"); direct++; }
  }
  assert.ok(encodes <= 4, `bounded encodes: ${encodes}`);
  assert.ok(direct >= 16);
  const stable = target => { target.setPipeline(pipeline); target.setBindGroup(0, groups[0]); target.draw(3); };
  cache.plan(LAYOUT, stable);
  const recovered = cache.plan(LAYOUT, stable);
  assert.ok(recovered.eligible, "stable commands can bundle again");
});

test("a shared GPU buffer keeps a distinct identity when crossing recorder boundaries", () => {
  const scene = api(), external = scene.createSceneWebGPUDrawRecorder();
  const cache = scene.createSceneWebGPUBundleCache(), old = {}, replacement = {};
  external.setVertexBuffer(0, old);
  const record = (buffer: object) => (pass: any) => { pass.setVertexBuffer(0, buffer); pass.draw(3); };
  assert.equal(cache.plan("rgba", record(old)).eligible, true);
  cache.adopt("rgba", {});
  assert.equal(cache.plan("rgba", record(replacement)).reusable, false);
});

test("PBR stream tokens retain the exact count and all four buffer identities", () => {
  const scene = api(), cache = scene.createSceneWebGPUBundleCache();
  const keys = ["positions", "normals", "uvs", "tangents"];
  const streams = Object.fromEntries(keys.map(k => [k, {buffer: {}}]));
  const record = (buffers: object, n: number) => (pass: any) => { pass.recordPBR(buffers, n); pass.draw(3); };
  const fresh = () => {
    cache.plan("rgba", record(streams, 3));
    cache.adopt("rgba", {});
    assert.equal(cache.plan("rgba", record({...streams}, 3)).reusable, true);
  };
  for (const k of keys) {
    fresh();
    assert.equal(cache.plan("rgba", record({...streams, [k]: {buffer: {}}}, 3)).reusable, false);
  }
  fresh();
  assert.equal(cache.plan("rgba", record(streams, 6)).reusable, false);
  assert.equal(scene.createSceneWebGPUDrawRecorder(true).recordPBR, null);
  const bad = {...streams, uvs: {buffer: Object.freeze({})}};
  assert.equal(cache.plan("rgba", record(bad, 3)).eligible, false);
});

test("static replay requires a matched recording and consecutive epochs", () => {
  const { cache, objects } = cacheHarness();
  const state = baseState(objects);
  let walks = 0;
  const plan = (epoch: number, rows: object, texture = 1, count = 1, layout = LAYOUT) =>
    cache.plan(layout, (encoder: any) => {
      walks++;
      encodeFrame(state)(encoder);
    }, { epoch, count, keys: [rows, objects.frame, texture] });
  const a = {}, b = {};
  assert.equal(plan(1, a).reusable, false);
  cache.adopt(LAYOUT, {});
  assert.equal(plan(2, a).reason, "replay");
  assert.equal(plan(3, a).reason, "static-replay");
  assert.equal(plan(4, a).reason, "static-replay");
  assert.equal(walks, 2);
  assert.equal(plan(5, b).reason, "replay");
  assert.equal(plan(6, b, 2).reason, "replay");
  assert.equal(plan(8, b, 2).reason, "replay");
  objects.frame = objects.altFrame;
  state.frame = objects.frame;
  assert.equal(plan(9, b, 2).reusable, false);
  cache.adopt(LAYOUT, {});
  assert.equal(plan(10, b, 2).reason, "replay");
  assert.equal(plan(11, b, 2, 2).reason, "replay");
  assert.equal(plan(12, b, 2).reason, "replay");
  assert.equal(plan(13, b, 2, 1, "rgba8unorm|depth24plus|4").reusable, false);
  assert.equal(cache.stats().staticReplays, 2);
  cache.invalidate();
  assert.equal(plan(14, b, 2).reusable, false);
});

test("static replay tracks bound resources and excludes mixed or dynamic passes", () => {
  const start = webgpuScript.indexOf("function wgpuStaticBundleGuard(");
  const end = webgpuScript.indexOf("function sceneWebGPUBundleTokensMatch(", start);
  assert.ok(start >= 0 && end > start);
  const guard = vm.runInNewContext(webgpuScript.slice(start, end) + "\nwgpuStaticBundleGuard");
  const rows = { count: 1 };
  const scene = { staticMeshes: rows };
  const materialFrame = { staticMeshes: rows, epoch: 1, textureRevision: 1, signatureRevision: 1, buffer: {} };
  const s = {
    uniformState: { materialFrame, _lfg: {} },
    drawState: { deformableSkipIds: new Set() },
    pipeState: { pipelineCache: { opaque: {} }, pbrShadowsActive: false },
    meshState: { retainedMeshBufferStats: { retirements: 0 } },
  };
  const ctx = { bundle: { instancedMeshes: [] as object[] }, materials: [{}] as any[],
    drawList: { opaque: [{}] }, frameBindGroup: {} };
  const keys = () => guard(s, scene, ctx).keys;
  for (const mutate of [
    () => materialFrame.textureRevision++, () => materialFrame.signatureRevision++,
    () => { materialFrame.buffer = {}; }, () => { ctx.frameBindGroup = {}; },
    () => { s.uniformState._lfg = {}; }, () => { s.pipeState.pipelineCache.opaque = {}; },
    () => { s.pipeState.pbrShadowsActive = true; },
    () => s.meshState.retainedMeshBufferStats.retirements++,
  ]) {
    const prior = keys();
    mutate();
    assert.ok(keys().some((key: unknown, i: number) => key !== prior[i]));
  }
  assert.equal(guard(s, {}, ctx), null);
  ctx.bundle.instancedMeshes.push({});
  assert.equal(guard(s, scene, ctx), null);
  ctx.bundle.instancedMeshes.pop();
  ctx.materials[0] = { shaderBackend: "selena" };
  assert.equal(guard(s, scene, ctx), null);
  ctx.materials[0] = {};
  s.drawState.deformableSkipIds.add("cloth");
  assert.equal(guard(s, scene, ctx), null);
});

test("solid instancing only strips attributes when the color and transform are sufficient", () => {
  const start = webgpuScript.indexOf("function wgpuSolidInstance(");
  const end = webgpuScript.indexOf("function wgpuSolidInstancePipeline(", start);
  assert.ok(start >= 0 && end > start);
  const eligible = vm.runInNewContext(webgpuScript.slice(start, end) + "\nwgpuSolidInstance");
  const solid = { unlit: true, opacity: 1 };
  const check = (p = {}, mesh = {}, m: typeof solid | { kind: "flat" } = solid, variant = false, pass = "opaque", depth = true, ds = false) =>
    eligible(p, mesh, m, variant, pass, depth, ds);
  assert.equal(check(), true);
  assert.equal(check({}, {}, { kind: "flat" }), true);
  for (const k of ["wboitActive", "_nrP", "selectiveBloom"]) assert.equal(check({ [k]: true }), false);
  for (const mesh of [{ wind: {} }, { colors: [1, 1, 1, 1] }, { _instanceStreamColorStorage: {} }]) assert.equal(check({}, mesh), false);
  for (const values of [{ unlit: false }, { alphaCutoff: 0 }, { opacity: .99 }, { texture: "image" }, { wind: {} },
    { albedoMap: "texture" }, { emissive: .4 }, { emissiveMap: "glow" }]) assert.equal(check({}, {}, { ...solid, ...values }), false);
  assert.equal(check({}, {}, solid, true), false);
  assert.equal(check({}, {}, solid, false, "alpha"), false);
  assert.equal(check({}, {}, solid, false, "opaque", false), false);
  assert.equal(check({}, {}, solid, false, "opaque", true, true), false);
});

test("solid boxes share eight corners without changing triangle order or the lit vertex stream", () => {
  const pbr = readSource("16c-scene-shared-pbr.ts");
  const i = pbr.indexOf("function generateInstancedBoxGeometry(");
  const j = pbr.indexOf("\n  }", i);
  assert.ok(i > 0 && j > i);
  const box = vm.runInNewContext(pbr.slice(i, j + 4) + "\ngenerateInstancedBoxGeometry")(1, 2, 3);
  const create = webgpuScript.indexOf("function getInstancedGeometry(");
  const geom = vm.runInNewContext(webgpuScript.slice(create, webgpuScript.indexOf("\n}", create) + 2) +
    "\ngetInstancedGeometry", { sceneNumber: (n: number | undefined, d: number) => n ?? d, wgpuResolveInstancedBufferGeometry: () => null,
      generateInstancedGeometry: () => box })({ instancedGeometryCache: {} }, {}, { kind: "box", unlit: true });
  assert.equal(geom.indexCount, 36);
  const start = webgpuScript.indexOf("function wgpuBindInstanceIndices(");
  const end = webgpuScript.indexOf("\n}", webgpuScript.indexOf("function wgpuDrawInstancedGeometry(", start));
  assert.ok(start >= 0 && end > start);
  const draw = vm.runInNewContext(webgpuScript.slice(start, end + 2) + "\nwgpuDrawInstancedGeometry", {
    wgpuInstancedIndicesValidCached: () => true, GPUBufferUsage: { INDEX: 16, COPY_DST: 8 }, wgpuCachedTrackedBuffer: (...args: unknown[]) => args[4],
  });
  let indices = new Uint32Array(0), seen: [string, number, number] | undefined;
  const pass = {
    setIndexBuffer(buffer: Uint32Array<ArrayBuffer>, format: string) { assert.equal(format, "uint32"); indices = buffer; },
    drawIndexed(n: number, instances: number) { seen = ["indexed", n, instances]; },
    draw(n: number, instances: number) { seen = ["regular", n, instances]; },
  };
  draw({}, {}, pass, box, 750, true);
  assert.deepEqual(seen, ["indexed", 36, 750]);
  assert.equal(new Set(indices).size, 8);
  for (let k = 0; k < 108; k++) assert.equal(box.positions[k], box.positions[indices[Math.floor(k / 3)] * 3 + k % 3]);
  draw({}, {}, pass, box, 750);
  assert.deepEqual(seen, ["indexed", 36, 750]);
  assert.equal(new Set(indices).size, 24);
  for (const stream of [box.positions, box.uvs, box.normals, box.tangents]) {
    const width = stream.length / 36;
    for (let k = 0; k < stream.length; k++) assert.equal(stream[k], stream[indices[Math.floor(k / width)] * width + k % width]);
  }
});

test("static mesh frames skip cache scans and collect unrelated and replaced buffers", () => {
  const start = webgpuScript.indexOf("function webGPUBeginRetainedMeshFrame(");
  const end = webgpuScript.indexOf("function webGPURetainedMeshBufferStats(", start);
  assert.ok(start >= 0 && end > start);
  const { begin, sweep } = vm.runInNewContext(webgpuScript.slice(start, end) +
    "\n({begin:webGPUBeginRetainedMeshFrame,sweep:webGPUSweepRetainedMeshBuffers})", {
    webGPURetireRetainedMeshEntry(s: { retainedMeshAttributeCache: Map<object, unknown>; retainedMeshBufferStats: { retirements: number } }, v: object) { s.retainedMeshAttributeCache.delete(v); s.retainedMeshBufferStats.retirements++; },
  });
  let scans = 0;
  const cache = new Map(), stats = { retirements: 0 };
  cache.forEach = callback => { scans++; Map.prototype.forEach.call(cache, callback); };
  const state = { retainedMeshAttributeEpoch: 0, retainedMeshAttributeCache: cache, retainedMeshBufferStats: stats };
  const a = {}, b = {}, extra = {};
  const rows = [a, a, b].map(vertices => ({ vertices, retainedGeometry: true }));
  const bundle = { meshObjects: rows }, stamp = { rows, count: rows.length };
  cache.set(a, {}); cache.set(b, {});
  const frame = () => { begin(state, bundle, stamp); sweep(state); };
  frame(); frame(); frame();
  assert.equal(scans, 1);
  cache.set(extra, { lastSeenEpoch: 4 });
  frame();
  assert.equal(cache.size, 3);
  frame();
  assert.equal(cache.has(extra), false);
  cache.delete(b); stats.retirements++;
  cache.set(extra, {});
  frame();
  assert.equal(cache.size, 1);
  assert.ok(cache.has(a));
  begin(state, { meshObjects: [] }); sweep(state);
  assert.equal(cache.size, 0);
});
