"use strict";
// Readiness: a mount reports what its scene still waits for (PendingResources),
// what failed for good (FailedResources) and the first frame drawn with nothing
// pending (CompleteFrames, FirstCompleteFrameMs, and the one-shot
// "gosx:scene3d:first-complete-frame" event). The logic lives in frame-owner.ts
// (transpiled for the VM); the renderers report their textures through
// textureReadiness() on a fake GPU and a fake GL context.
const test = require("node:test");
const assert = require("node:assert/strict");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");
const vm = require("node:vm");
const { createBoardWebGPUHarness, createWebGLRendererForPost, flushAsyncWork, FakeElement, createContext, runScript, bootstrapSource, installManualRAF, flushSceneInitialFrameBoundary } = require("./runtime-test-harness.ts");

type CompleteEvent = { firstCompleteFrameMs: number; failedResources: number };
type Counts = { pending: number; failed: number };

function owner() {
  const context = vm.createContext({});
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/frame-owner.ts"), context, { filename: "frame-owner.ts" });
  const o = context.createSceneFrameOwner();
  context.sceneReadinessReset(o, 100);
  const events: CompleteEvent[] = [];
  return { context, owner: o, events, announce: (detail: CompleteEvent) => events.push(detail) };
}

// Objects made inside the vm context are not this realm's: compare them as plain data.
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const stats = (h: ReturnType<typeof owner>) => h.context.sceneFrameMeterStats(h.owner, {}, null, {});

// A renderer double whose resources settle one at a time.
function fakeRenderer(textures: Counts, programs: Counts & { total: number }) {
  return {
    textureReadiness: () => ({ pending: textures.pending, failed: textures.failed }),
    shaderPrograms: () => ({ total: programs.total, pending: programs.pending, failed: programs.failed }),
    iblStatus: () => null,
  };
}

test("one late texture, one late model and one async pipeline: pending 3, 2, 1, 0 and the event fires once", () => {
  const h = owner();
  const textures = { pending: 1, failed: 0 }, programs = { total: 1, pending: 1, failed: 0 };
  const renderer = fakeRenderer(textures, programs);
  const state = { models: [{}], _modelHydrationPromise: Promise.resolve() as Promise<void> | null };
  const frame = (at: number) => h.context.sceneReadinessRecord(h.owner, at, h.context.sceneResourceReadings(renderer, state), h.announce);
  frame(110);
  assert.equal(stats(h).pendingResources, 3);
  assert.equal(stats(h).completeFrames, 0);
  textures.pending = 0;
  frame(120);
  assert.equal(stats(h).pendingResources, 2);
  state._modelHydrationPromise = null;
  frame(130);
  assert.equal(stats(h).pendingResources, 1);
  assert.equal(stats(h).completeFrames, 0, "still not complete with a pipeline pending");
  assert.equal(h.events.length, 0);
  programs.pending = 0;
  frame(140);
  const s = stats(h);
  assert.equal(s.pendingResources, 0);
  assert.equal(s.completeFrames, 1, "complete counts from the frame after the last resolves");
  assert.equal(s.firstCompleteFrameMs, 40);
  assert.equal(s.failedResources, 0);
  assert.deepEqual(plain(h.events), [{ firstCompleteFrameMs: 40, failedResources: 0 }]);
  frame(150); frame(160);
  assert.equal(stats(h).completeFrames, 3);
  assert.equal(h.events.length, 1, "the event fires exactly once");
  assert.equal(stats(h).firstCompleteFrameMs, 40, "the time stays the first frame's");
});

test("a failed texture is settled: pending 3, 2, 1, 0, failed 1, the event fires and complete counts from there", () => {
  const h = owner();
  const textures = { pending: 3, failed: 0 };
  const renderer = fakeRenderer(textures, { total: 0, pending: 0, failed: 0 });
  const frame = (at: number) => h.context.sceneReadinessRecord(h.owner, at, h.context.sceneResourceReadings(renderer, {}), h.announce);
  const seen = [];
  for (const [at, step] of [[110, () => {}], [120, () => { textures.pending = 2; }], [130, () => { textures.pending = 1; textures.failed = 1; }], [140, () => { textures.pending = 0; }]] as const) {
    step(); frame(at); seen.push(stats(h).pendingResources);
  }
  assert.deepEqual(seen, [3, 2, 1, 0]);
  assert.equal(stats(h).failedResources, 1);
  assert.equal(stats(h).completeFrames, 1);
  assert.deepEqual(plain(h.events), [{ firstCompleteFrameMs: 40, failedResources: 1 }]);
});

test("a declaration that adds a resource raises pending again, and complete counts only settled frames", () => {
  const h = owner();
  const textures = { pending: 0, failed: 0 };
  const renderer = fakeRenderer(textures, { total: 0, pending: 0, failed: 0 });
  const frame = (at: number) => h.context.sceneReadinessRecord(h.owner, at, h.context.sceneResourceReadings(renderer, {}), h.announce);
  frame(110); frame(120);
  assert.equal(stats(h).completeFrames, 2);
  textures.pending = 1; // a new texture was declared
  frame(130);
  assert.equal(stats(h).pendingResources, 1);
  assert.equal(stats(h).completeFrames, 2, "the unsettled frame does not count");
  textures.pending = 0;
  frame(140);
  assert.equal(stats(h).completeFrames, 3);
  assert.equal(h.events.length, 1, "the first complete frame was already announced");
});

test("a context loss or renderer swap restarts the count and the event fires again", () => {
  const h = owner();
  const renderer = fakeRenderer({ pending: 0, failed: 0 }, { total: 0, pending: 0, failed: 0 });
  const frame = (at: number) => h.context.sceneReadinessRecord(h.owner, at, h.context.sceneResourceReadings(renderer, {}), h.announce);
  frame(110);
  assert.equal(h.events.length, 1);
  h.context.sceneReadinessReset(h.owner, 500);
  assert.equal(stats(h).completeFrames, 0);
  assert.equal(stats(h).firstCompleteFrameMs, 0);
  frame(520);
  assert.equal(stats(h).completeFrames, 1);
  assert.equal(stats(h).firstCompleteFrameMs, 20, "the time counts from the restart");
  assert.equal(h.events.length, 2, "the event fires again after the restart");
});

test("a texture preview is usable while its refinement blocks first complete", () => {
  const h = owner();
  const usable: unknown[] = [];
  const texture = { pending: 2, failed: 0, refinements: 1 };
  const renderer = { textureReadiness: () => texture };
  const next = (at: number) => h.context.sceneReadinessRecord(h.owner, at, h.context.sceneResourceReadings(renderer, {}), h.announce, (value: unknown) => usable.push(value));
  next(110);
  assert.equal(usable.length, 0);
  texture.pending = 1;
  next(120);
  next(130);
  assert.deepEqual(plain(usable), [{ firstUsableFrameMs: 20, pendingTextureRefinements: 1 }]);
  assert.equal(h.events.length, 0);
  assert.equal(stats(h).pendingResources, 1);
  texture.pending = texture.refinements = 0;
  next(140);
  assert.deepEqual(plain(h.events), [{ firstCompleteFrameMs: 40, failedResources: 0 }]);
});

test("readings add textures, programs (warmup included), a loading image-based light, a hydrating model and a failed model", () => {
  const h = owner();
  const renderer = {
    textureReadiness: () => ({ pending: 2, failed: 1 }),
    shaderPrograms: () => ({ total: 9, pending: 3, failed: 1 }),
    iblStatus: () => ({ state: "loading" }),
  };
  assert.deepEqual(plain(h.context.sceneResourceReadings(renderer, { models: [{}, {}], _modelHydrationUncommitted: true })), { pending: 2 + 3 + 1 + 2, failed: 2 });
  assert.deepEqual(plain(h.context.sceneResourceReadings({ iblStatus: () => ({ state: "failed" }) }, { _modelHydrationFailed: true })), { pending: 0, failed: 2 });
  assert.deepEqual(plain(h.context.sceneResourceReadings({ iblStatus: () => ({ state: "active" }) }, {})), { pending: 0, failed: 0 });
  assert.deepEqual(plain(h.context.sceneResourceReadings(null, null)), { pending: 0, failed: 0 });
  const throwing = { textureReadiness() { throw new Error("boom"); } };
  assert.equal(h.context.sceneResourceReadings(throwing, {}).pending, 1, "a renderer that cannot say counts as pending, never as ready");
});

// A page that never decodes an image: the renderers' texture caches report
// pending until the decode settles it, and failed for a file that cannot load.
class ManualImage {
  static all: ManualImage[] = [];
  width = 4;
  height = 4;
  url = "";
  onload!: () => void;
  onerror!: () => void;
  constructor() { ManualImage.all.push(this); }
  set src(value: string) { this.url = value; }
}

test("WebGPU renderer: textureReadiness counts a late, a failing and a decoded texture", async () => {
  ManualImage.all = [];
  const h = await createBoardWebGPUHarness({});
  h.env.context.Image = ManualImage;
  const { renderer } = h;
  assert.equal(typeof renderer.textureReadiness, "function");
  const base = plain(renderer.textureReadiness());
  const load = (url: string) => renderer.texturePreparation.load(url, { uri: url, colorSpace: "srgb", role: "base-color", view: "2d" }, "base-color", "srgb");
  load("/a.png"); load("/b.png"); load("/c.png");
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending + 3, failed: base.failed });
  ManualImage.all[0].onload();
  await flushAsyncWork();
  assert.equal(renderer.textureReadiness().pending, base.pending + 2);
  ManualImage.all[1].onerror();
  await flushAsyncWork();
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending + 1, failed: base.failed + 1 });
  ManualImage.all[2].onload();
  await flushAsyncWork();
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending, failed: base.failed + 1 });
  renderer.texturePreparation.load("/b.png", { uri: "/b.png", colorSpace: "srgb", role: "base-color", view: "2d" }, "base-color", "srgb", true);
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending + 1, failed: base.failed });
  ManualImage.all[3].onload();
  await flushAsyncWork();
  assert.deepEqual(plain(renderer.textureReadiness()), base);
});

test("WebGL renderer: textureReadiness counts a late, a failing and a decoded texture", async () => {
  ManualImage.all = [];
  const h = createWebGLRendererForPost({});
  h.env.context.Image = ManualImage;
  const { renderer } = h;
  assert.equal(typeof renderer.textureReadiness, "function");
  const base = plain(renderer.textureReadiness());
  const load = (url: string) => renderer.texturePreparation.load(url, { uri: url, colorSpace: "srgb", role: "base-color", view: "2d" }, "base-color", "srgb");
  load("/a.png"); load("/b.png"); load("/c.png");
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending + 3, failed: base.failed });
  ManualImage.all[0].onload();
  assert.equal(renderer.textureReadiness().pending, base.pending + 2);
  ManualImage.all[1].onerror();
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending + 1, failed: base.failed + 1 });
  ManualImage.all[2].onload();
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending, failed: base.failed + 1 });
  renderer.texturePreparation.load("/b.png", { uri: "/b.png", colorSpace: "srgb", role: "base-color", view: "2d" }, "base-color", "srgb", true);
  assert.deepEqual(plain(renderer.textureReadiness()), { pending: base.pending + 1, failed: base.failed });
  ManualImage.all[3].onload();
  await flushAsyncWork();
  assert.deepEqual(plain(renderer.textureReadiness()), base);
});

test("a mounted scene with nothing to wait for reports its first complete frame once, on the mount", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-readiness-root";
  const env = createContext({ elements: [mount], manifest: { engines: [{
    id: "gosx-engine-readiness", component: "GoSXScene3D", kind: "surface", mountId: "scene-readiness-root", jsExport: "GoSXScene3D",
    props: { width: 320, height: 200, autoRotate: false, scene: { points: [{ id: "still", count: 2, positions: [0, 0, 0, 1, 0, 0], sizes: [2, 2], color: "#ffffff" }] } },
    capabilities: ["canvas", "animation"],
  }] } });
  const raf = installManualRAF(env.context);
  const events: CompleteEvent[] = [];
  mount.addEventListener("gosx:scene3d:first-complete-frame", (event: CustomEvent<CompleteEvent>) => events.push(JSON.parse(JSON.stringify(event.detail))));
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  const handle = mount.__gosxScene3DHandle!;
  handle.setFrameHook(function() { return 0; });
  for (let i = 1; i <= 10; i++) {
    raf.flush(1000 + i * 20);
    await flushAsyncWork();
  }
  const stats = JSON.parse(JSON.stringify(handle.getFrameStats()));
  assert.equal(stats.pendingResources, 0);
  assert.equal(stats.failedResources, 0);
  assert.ok(stats.completeFrames >= 10, "every frame after the first settled one counts, got " + stats.completeFrames);
  assert.ok(stats.firstCompleteFrameMs > 0);
  assert.equal(events.length, 1, "the event fires exactly once");
  assert.equal(events[0].failedResources, 0);
  assert.ok(events[0].firstCompleteFrameMs > 0);
});
