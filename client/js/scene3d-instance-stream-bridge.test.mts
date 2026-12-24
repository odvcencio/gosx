// Tests for client/runtime/scene3d/instance-stream-bridge.ts, the lazy
// loader mount.ts's handle.applyInstanceStream forwards to.
//
// These tests exercise the loader against a fake window/document (the same
// evaluate-the-IIFE-source style client/js/scene3d-instance-stream.test.mts
// uses for instance-stream.ts itself), driving the fake <script> element's
// onload/onerror callbacks by hand instead of a real network fetch.

import { transpileScene3DSource } from "./scene3d-test-source.ts";
import test from "node:test";
import assert from "node:assert/strict";

type InstanceStreamApplyResult = { applied: boolean; reason?: string; revision?: number };
type InstanceStreamApply = (sceneState: unknown, bytes: Uint8Array, scheduleRender?: () => void, mount?: unknown) => InstanceStreamApplyResult;
type InstanceStreamBridgeWindow = {
  // A loaded codec answers at once, and a call that waits for the codec returns a promise.
  __gosx_scene3d_apply_instance_stream_frame: (sceneState: unknown, bytes: ArrayBufferView, scheduleRender: () => void, mount: unknown) =>
    (InstanceStreamApplyResult & { then?: undefined }) | (Promise<InstanceStreamApplyResult> & { applied?: undefined });
  __gosx_scene3d_instance_stream_apply?: InstanceStreamApply;
  __gosx: { host: { scene3d: { preloadInstanceStream(): Promise<InstanceStreamApply> } } };
};
interface FakeScript {
  attrs: Record<string, string>; src: string; crossOrigin: string; referrerPolicy: string;
  setAttribute(name: string, value: string): void; onload(): void; onerror(error: Error): void;
}
interface ScriptData { gosxScene3dInstanceStreamUrl?: string }
interface FakeDocument {
  querySelector(selector: string): { dataset: ScriptData } | null;
  head: { appendChild(el: FakeScript): FakeScript };
  createElement?(tag: string): Partial<FakeScript>;
}
interface StreamErrorEvent { type: string; detail: { reason: string; batchId: string } }

const sharedLoaderSource = transpileScene3DSource("../runtime/scene3d/script-loader.ts");
const source = transpileScene3DSource("../runtime/scene3d/instance-stream-bridge.ts");

// makeFakeScriptElement returns a plain object standing in for the
// <script> element document.createElement("script") would return. Property
// assignment (script.src = ..., script.crossOrigin = ...) works the same as
// on a real element; onload/onerror are captured so the test can invoke
// them directly instead of waiting on a real network fetch.
function makeFakeScriptElement() {
  const el: Partial<FakeScript> & Pick<FakeScript, "attrs"> = { attrs: {} };
  el.setAttribute = (name, value) => { el.attrs[name] = value; };
  return el;
}

// makeFakeDocument returns a fake document whose createElement("script")
// calls are recorded in `scripts` (in creation order) and whose
// head.appendChild is a no-op recorder — nothing here ever actually
// executes a script; the test drives onload/onerror itself.
function makeFakeDocument(scripts: FakeScript[], dataAttrs?: ScriptData): FakeDocument {
  return {
    querySelector(_selector) {
      if (!dataAttrs) return null;
      return { dataset: dataAttrs };
    },
    head: {
      appendChild(el) {
        scripts.push(el);
        return el;
      },
    },
  };
}

// loadInstanceStreamBridge evaluates instance-stream-bridge.ts's IIFE
// against a fresh fake window/document pair and returns the window (which
// carries window.__gosx_scene3d_apply_instance_stream_frame once the IIFE
// runs) plus the fake document's createElement so a test can drive the
// script element it captured.
function loadInstanceStreamBridge(dataAttrs?: ScriptData) {
  const scripts: FakeScript[] = [];
  const window = {} as InstanceStreamBridgeWindow; // the bridge source fills it
  const document = makeFakeDocument(scripts, dataAttrs);
  document.createElement = (tag) => {
    assert.equal(tag, "script");
    return makeFakeScriptElement();
  };
  const factory = new Function("window", "document", sharedLoaderSource + "\n" + source + "\nreturn window;");
  factory(window, document);
  return { window, scripts };
}

function makeSceneState(): { instancedMeshes: { id: string; count: number }[] } {
  return { instancedMeshes: [] };
}

function makeMount() {
  const dispatched: StreamErrorEvent[] = [];
  return {
    dispatchEvent(event: StreamErrorEvent) { dispatched.push(event); return true; },
    _dispatched: dispatched,
  };
}

// buildFrameBytes constructs a GSXI-header-shaped frame carrying batchId
// and revision, real enough for instance-stream-bridge.ts's own lightweight
// pendingBatchInfo scan (magic + length-prefixed batch id) to read the
// batch id correctly, and for a test's stub apply() to read the revision
// back out and prove WHICH frame actually applied. It is not a full
// scene.InstanceStreamFrame.Encode-compatible payload (kind/count/payload
// bytes are not meaningful) — see instance-stream.ts's own real decoder,
// exercised against real Go-encoded fixtures in
// scene3d-instance-stream.test.mts, for that.
function buildFrameBytes(batchId: string, revision: number) {
  const idBytes = Buffer.from(batchId, "utf8");
  const idLen = idBytes.length;
  const pad = (4 - (idLen % 4)) % 4;
  const headerBytes = 24;
  const buf = new Uint8Array(headerBytes + idLen + pad);
  const dv = new DataView(buf.buffer);
  buf[0] = 0x47; buf[1] = 0x53; buf[2] = 0x58; buf[3] = 0x49; // "GSXI"
  dv.setUint8(4, 1); // version
  dv.setUint8(5, 0); // kind: transform
  dv.setUint32(8, revision >>> 0, true); // revision low 32 bits
  dv.setUint32(12, 0, true); // revision high 32 bits
  dv.setUint32(16, 0, true); // count
  dv.setUint16(20, idLen, true);
  buf.set(idBytes, headerBytes);
  return buf;
}

function revisionOf(bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return dv.getUint32(8, true);
}

test("explicit residency shares the lazy load without a dummy frame or mount", async () => {
  const { window, scripts } = loadInstanceStreamBridge({
    gosxScene3dInstanceStreamUrl: "/gosx/assets/runtime/instance-stream.hashed.js",
  });
  const first = window.__gosx.host.scene3d.preloadInstanceStream();
  const second = window.__gosx.host.scene3d.preloadInstanceStream();
  assert.equal(first, second);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, "/gosx/assets/runtime/instance-stream.hashed.js");
  let applied = 0;
  const apply = () => { applied++; return { applied: true }; };
  window.__gosx_scene3d_instance_stream_apply = apply;
  scripts[0].onload();
  assert.equal(await first, apply);
  assert.equal(applied, 0, "preloading must not mutate or fabricate a scene");
  assert.equal(await window.__gosx.host.scene3d.preloadInstanceStream(), apply);
  assert.equal(scripts.length, 1);
});

test("applyInstanceStreamFrame calls the already-loaded apply function directly, with no script fetch", () => {
  const { window, scripts } = loadInstanceStreamBridge();
  let calledWith: Record<"sceneState" | "bytes" | "scheduleRender" | "mount", unknown> = null!;
  window.__gosx_scene3d_instance_stream_apply = (sceneState, bytes, scheduleRender, mount) => {
    calledWith = { sceneState, bytes, scheduleRender, mount };
    return { applied: true, revision: 1 };
  };

  const sceneState = makeSceneState();
  const mount = makeMount();
  const scheduleRender = () => {};
  const bytes = new Uint8Array([1, 2, 3]);

  const result = window.__gosx_scene3d_apply_instance_stream_frame(sceneState, bytes, scheduleRender, mount);

  assert.deepEqual(result, { applied: true, revision: 1 });
  assert.equal(scripts.length, 0, "the fast (already-loaded) path must not create a script element");
  assert.equal(calledWith.sceneState, sceneState);
  assert.equal(calledWith.bytes, bytes);
  assert.equal(calledWith.mount, mount);
});

test("applyInstanceStreamFrame lazy-loads the chunk on first use, reading the versioned URL from the scene3d script tag", async () => {
  const { window, scripts } = loadInstanceStreamBridge({
    gosxScene3dInstanceStreamUrl: "/gosx/assets/runtime/bootstrap-feature-scene3d-instance-stream.abc123.js",
  });

  const sceneState = makeSceneState();
  const mount = makeMount();
  const bytes = buildFrameBytes("crowd", 1);
  const resultPromise = window.__gosx_scene3d_apply_instance_stream_frame(sceneState, bytes, () => {}, mount);

  assert.equal(scripts.length, 1, "the first call must lazy-load exactly one script");
  assert.equal(scripts[0].src, "/gosx/assets/runtime/bootstrap-feature-scene3d-instance-stream.abc123.js");
  assert.equal(scripts[0].crossOrigin, "anonymous");
  assert.equal(scripts[0].referrerPolicy, "no-referrer");
  assert.equal(typeof resultPromise.then, "function", "a call made before the chunk loads must return a thenable");

  // Simulate the chunk finishing its load: it would have published this
  // global itself (instance-stream.ts's own top-level assignment), which is
  // exactly what the real onload handler reads.
  let appliedWith: { sceneStateArg: unknown; bytesArg: Uint8Array; mountArg: unknown } = null!;
  window.__gosx_scene3d_instance_stream_apply = (sceneStateArg, bytesArg, _scheduleRender, mountArg) => {
    appliedWith = { sceneStateArg, bytesArg, mountArg };
    return { applied: true, revision: 7 };
  };
  scripts[0].onload();

  const result = await resultPromise;
  assert.deepEqual(result, { applied: true, revision: 7 });
  assert.equal(appliedWith.sceneStateArg, sceneState);
  assert.deepEqual(Array.from(appliedWith.bytesArg), Array.from(bytes));
  assert.notEqual(appliedWith.bytesArg, bytes, "a frame queued behind the chunk load must be applied from a safe copy, not the caller's original buffer");
  assert.equal(appliedWith.mountArg, mount);
});

test("applyInstanceStreamFrame falls back to the unversioned compat path when no data attribute is present", () => {
  const { scripts } = (() => {
    const { window, scripts } = loadInstanceStreamBridge(); // no dataAttrs -> querySelector returns null
    window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("b", 1), () => {}, makeMount());
    return { scripts };
  })();
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, "/gosx/bootstrap-feature-scene3d-instance-stream.js");
});

// Regression test: the pending set behind a stalled chunk load used to grow
// once per frame — copyFrameBytes(bytes) plus a queued closure per call —
// so a page streaming instance transforms every frame (60 fps) during a
// load that stalled for even a second or two queued dozens of full byte
// copies. This proves the pending set instead retains only the NEWEST
// frame per batch: of many frames sent for the SAME batch while the chunk
// is loading, exactly one applies (the last one sent), and every earlier
// one resolves as superseded rather than being queued up and applied late
// with stale data.
test("many frames for one batch during a single load: only the newest frame applies, every earlier one is superseded", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const sceneState = makeSceneState();

  const frameCount = 50;
  const results = [];
  for (let revision = 1; revision <= frameCount; revision++) {
    results.push(window.__gosx_scene3d_apply_instance_stream_frame(sceneState, buildFrameBytes("crowd-actors", revision), () => {}, mount));
  }

  assert.equal(scripts.length, 1, "every frame for the same batch during the same load must share one script fetch");

  let appliedBytes: Uint8Array = null!;
  let applyCallCount = 0;
  window.__gosx_scene3d_instance_stream_apply = (_sceneState, bytes) => {
    applyCallCount++;
    appliedBytes = bytes;
    return { applied: true, revision: revisionOf(bytes) };
  };
  scripts[0].onload();

  const settled = await Promise.all(results);
  const applied = settled.filter((r) => r.applied);
  const superseded = settled.filter((r) => !r.applied);

  // Only the newest frame's copy survived to be applied: the real apply
  // function ran exactly once, not once per queued frame, and the pending
  // set held at most one entry for this batch the whole time (see the
  // superseded count below: every OTHER frame was replaced, not retained
  // and applied late).
  assert.equal(applyCallCount, 1, "apply() must run exactly once for many frames of the same batch, not once per frame");
  assert.equal(applied.length, 1);
  assert.equal(superseded.length, frameCount - 1);
  for (const r of superseded) {
    assert.deepEqual(r, { applied: false, reason: "superseded by a newer frame for the same batch" });
  }
  assert.equal(revisionOf(appliedBytes), frameCount, "the applied frame must be the newest one sent, not an earlier queued copy");
});

// Two distinct batches during the same stalled load must not interfere:
// each keeps its own newest-frame slot (keyed by mount + batch id), so
// coalescing one batch's flood of frames never drops or delays the other
// batch's own frame.
test("two distinct batches during a single load: each batch's newest frame applies independently", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const sceneState = makeSceneState();

  const resultsA = [1, 2, 3].map((revision) =>
    window.__gosx_scene3d_apply_instance_stream_frame(sceneState, buildFrameBytes("batch-a", revision), () => {}, mount));
  const resultsB = [1, 2].map((revision) =>
    window.__gosx_scene3d_apply_instance_stream_frame(sceneState, buildFrameBytes("batch-b", revision), () => {}, mount));

  assert.equal(scripts.length, 1, "frames for different batches during the same load still share one script fetch");

  const appliedRevisions: number[] = [];
  window.__gosx_scene3d_instance_stream_apply = (_sceneState, bytes) => {
    appliedRevisions.push(revisionOf(bytes));
    return { applied: true };
  };
  scripts[0].onload();

  const settledA = await Promise.all(resultsA);
  const settledB = await Promise.all(resultsB);

  assert.equal(settledA.filter((r) => r.applied).length, 1, "batch-a must apply exactly once");
  assert.equal(settledB.filter((r) => r.applied).length, 1, "batch-b must apply exactly once");
  assert.deepEqual(appliedRevisions.slice().sort((a, b) => a - b), [2, 3], "the newest revision of each batch (3 for batch-a, 2 for batch-b) must be what applied");
});

test("applyInstanceStreamFrame reports a named error (not a silent drop) when the chunk fails to load", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args) => errors.push(args.join(" "));

  let result;
  try {
    const resultPromise = window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("crowd", 1), () => {}, mount);
    assert.equal(scripts.length, 1);
    scripts[0].onerror(new Error("network failure"));
    result = await resultPromise;
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(result, { applied: false, reason: "instance-stream chunk failed to load" });
  assert.equal(mount._dispatched.length, 1, "a load failure must dispatch an error event, never fail silently");
  assert.equal(mount._dispatched[0].type, "gosx:scene3d:instance-stream-error");
  assert.equal(mount._dispatched[0].detail.reason, "instance-stream chunk failed to load");
  assert.equal(mount._dispatched[0].detail.batchId, "crowd");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /instance-stream chunk failed to load/);
});

// A load failure with several distinct pending batches must report once
// PER PENDING BATCH, not once per dropped frame: two batches queued behind
// one failed load produce exactly two error events, regardless of how many
// frames each batch sent.
test("a load failure reports once per pending batch, not once per dropped frame", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const originalError = console.error;
  console.error = () => {};
  try {
    const resultsA = [1, 2, 3].map((revision) =>
      window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("batch-a", revision), () => {}, mount));
    const resultB = window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("batch-b", 1), () => {}, mount);

    scripts[0].onerror(new Error("network failure"));

    const settledA = await Promise.all(resultsA);
    const settledB = await resultB;

    const failedA = settledA.filter((r) => r.reason === "instance-stream chunk failed to load");
    assert.equal(failedA.length, 1, "only the newest of batch-a's three frames should report the load failure");
    assert.deepEqual(settledB, { applied: false, reason: "instance-stream chunk failed to load" });

    assert.equal(mount._dispatched.length, 2, "exactly one error event per pending batch (batch-a, batch-b), not per frame");
    const reportedBatchIDs = mount._dispatched.map((event) => event.detail.batchId).sort();
    assert.deepEqual(reportedBatchIDs, ["batch-a", "batch-b"]);
  } finally {
    console.error = originalError;
  }
});

test("a load failure lets a later call retry the fetch instead of caching the failure forever", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const originalError = console.error;
  console.error = () => {};
  try {
    const first = window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("b", 1), () => {}, mount);
    scripts[0].onerror(new Error("network failure"));
    await first;

    const second = window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("b", 2), () => {}, mount);
    assert.equal(scripts.length, 2, "a retry after a failed load must fetch the script again, not reuse the failed promise");

    window.__gosx_scene3d_instance_stream_apply = () => ({ applied: true, revision: 1 });
    scripts[1].onload();
    const result = await second;
    assert.deepEqual(result, { applied: true, revision: 1 });
  } finally {
    console.error = originalError;
  }
});

// Optional fix: a chunk that executes with no network error but never
// assigns window.__gosx_scene3d_instance_stream_apply (a broken or
// mismatched build) must not poison the loader forever — the next call
// should retry with a fresh fetch instead of forever reusing a resolved
// promise whose apply function is permanently missing.
test("a chunk that loads without publishing its apply function clears the cache so the next call retries", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const originalError = console.error;
  console.error = () => {};
  try {
    const first = window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("b", 1), () => {}, mount);
    // window.__gosx_scene3d_instance_stream_apply is deliberately left
    // undefined here, simulating a chunk that loaded but never published it.
    scripts[0].onload();
    const result = await first;
    assert.deepEqual(result, { applied: false, reason: "instance-stream chunk failed to load" });

    const second = window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), buildFrameBytes("b", 2), () => {}, mount);
    assert.equal(scripts.length, 2, "the next call must retry with a fresh fetch instead of reusing the broken load");

    window.__gosx_scene3d_instance_stream_apply = () => ({ applied: true, revision: 2 });
    scripts[1].onload();
    const result2 = await second;
    assert.deepEqual(result2, { applied: true, revision: 2 });
  } finally {
    console.error = originalError;
  }
});


test("queued offset views preserve 16-bit batch IDs and own their copied bytes", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const pending = [];
  for (const [suffix, revision] of [["x", 11], ["y", 22]] as const) {
    const frame = buildFrameBytes("a".repeat(256) + suffix, revision);
    const reusable = new Uint8Array(frame.length + 17);
    reusable.fill(255);
    reusable.set(frame, 13);
    const view = suffix === "x"
      ? new DataView(reusable.buffer, 13, frame.length)
      : new Uint8Array(reusable.buffer, 13, frame.length);
    pending.push(window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), view, () => {}, mount));
    reusable.fill(0);
  }
  const applied: number[] = [];
  window.__gosx_scene3d_instance_stream_apply = (_state, bytes) => {
    applied.push(revisionOf(bytes));
    return { applied: true };
  };
  scripts[0].onload();
  assert.equal((await Promise.all(pending)).filter((result) => result.applied).length, 2);
  assert.deepEqual(applied, [11, 22]);
});

test("empty and literal sentinel batch IDs stay distinct from truncated headers", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const mount = makeMount();
  const frames = [buildFrameBytes("", 1), buildFrameBytes("unparsed", 2), buildFrameBytes("missing", 3).slice(0, 24)];
  const pending = frames.map((bytes) => window.__gosx_scene3d_apply_instance_stream_frame(makeSceneState(), bytes, () => {}, mount));
  const applied: number[] = [];
  window.__gosx_scene3d_instance_stream_apply = (_state, bytes) => {
    applied.push(revisionOf(bytes));
    return { applied: true };
  };
  scripts[0].onload();
  assert.equal((await Promise.all(pending)).filter((result) => result.applied).length, 3);
  assert.deepEqual(applied, [1, 2, 3]);
});


test("shared URL resolution retains the compat fallback when advertised data is denied", () => {
  const advertised = Object.defineProperty({}, "gosxScene3dInstanceStreamUrl", {
    get() { throw new Error("host denied script metadata"); },
  });
  const { window, scripts } = loadInstanceStreamBridge(advertised);
  window.__gosx.host.scene3d.preloadInstanceStream();
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, "/gosx/bootstrap-feature-scene3d-instance-stream.js");
});

test("queued streams cannot mutate a batch re-declared while the codec loads", async () => {
  const { window, scripts } = loadInstanceStreamBridge();
  const state = makeSceneState(), mount = makeMount();
  const promise = window.__gosx_scene3d_apply_instance_stream_frame(state, buildFrameBytes("reused", 2), () => {}, mount);
  state.instancedMeshes = [{ id: "reused", count: 1 }];
  window.__gosx_scene3d_instance_stream_apply = () => assert.fail("old lifetime applied");
  scripts[0].onload();
  assert.match((await promise).reason!, /declaration changed/);
  window.__gosx_scene3d_instance_stream_apply = () => ({ applied: true });
  assert.equal(window.__gosx_scene3d_apply_instance_stream_frame(state, buildFrameBytes("reused", 1), () => {}, mount).applied, true);
});

for (const event of ["error", "missing-api"]) {
  test(`an immediate instance-stream retry after ${event} starts a new load and retains its promise`, async () => {
    const { window, scripts } = loadInstanceStreamBridge();
    const load = window.__gosx.host.scene3d.preloadInstanceStream;
    const first = load().catch(error => error);
    if (event === "error") scripts[0].onerror(new Error("network failure"));
    else scripts[0].onload();
    const second = load();
    second.catch(() => {});
    assert.equal(scripts.length, 2, "the failure event must release the old promise synchronously");
    await first;
    assert.equal(load(), second, "settling the old failure must not clear the new in-flight load");
    const apply = () => ({ applied: true });
    window.__gosx_scene3d_instance_stream_apply = apply;
    scripts[1].onload();
    assert.equal(await second, apply);
  });
}

test("queued frames settle their own callers: the superseded caller is told, the survivor gets its result", async () => {
  const { window, scripts } = loadInstanceStreamBridge(undefined);
  const win = window;
  const mount = makeMount();
  const sceneState = makeSceneState();
  const first = win.__gosx_scene3d_apply_instance_stream_frame(sceneState, buildFrameBytes("batch", 1), () => {}, mount);
  const second = win.__gosx_scene3d_apply_instance_stream_frame(sceneState, buildFrameBytes("batch", 2), () => {}, mount);
  win.__gosx_scene3d_instance_stream_apply = (_sceneState: unknown, bytes: Uint8Array) => ({ applied: true, revision: revisionOf(bytes) });
  scripts[0].onload();
  assert.deepEqual(await first, { applied: false, reason: "superseded by a newer frame for the same batch" });
  assert.deepEqual(await second, { applied: true, revision: 2 });
});

function realInstanceStreamApply(): InstanceStreamApply {
  const codecSource = transpileScene3DSource("../runtime/scene3d/instance-stream.ts");
  const win: { __gosx_scene3d_instance_stream_apply?: InstanceStreamApply } = {};
  const factory = new Function("window", "document", "TextDecoder", codecSource + "\nreturn window;");
  factory(win, {}, TextDecoder);
  return win.__gosx_scene3d_instance_stream_apply as InstanceStreamApply;
}

function streamFrameBytes(kind: number, revision: number, rows: number[][]) {
  const id = Buffer.from("batch");
  const payloadAt = 24 + ((id.length + 3) & ~3);
  const flat = rows.flat();
  const buf = new Uint8Array(payloadAt + flat.length * 4);
  const dv = new DataView(buf.buffer);
  buf.set([0x47, 0x53, 0x58, 0x49]);
  dv.setUint8(4, 1);
  dv.setUint8(5, kind);
  dv.setUint32(8, revision, true);
  dv.setUint32(16, rows.length, true);
  dv.setUint16(20, id.length, true);
  buf.set(id, 24);
  flat.forEach((v, i) => dv.setFloat32(payloadAt + i * 4, v, true));
  return buf;
}

test("a transform-plus-color frame queued before load is retained ahead of a later transform-only frame", async () => {
  const matrix = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
  const sized = streamFrameBytes(1, 1, [
    [...matrix(10), 1, 0, 0, 1],
    [...matrix(20), 0, 1, 0, 1],
  ]);
  const moved = streamFrameBytes(0, 2, [matrix(11), matrix(21)]);

  // Delayed loader: both frames queue, then the real codec arrives.
  const { window, scripts } = loadInstanceStreamBridge(undefined);
  const win = window;
  const mount = makeMount();
  const entry: { id: string; count: number; transforms: Float32Array; colors?: Float32Array } = { id: "batch", count: 1, transforms: new Float32Array(16) };
  const sceneState = { instancedMeshes: [entry] };
  const first = win.__gosx_scene3d_apply_instance_stream_frame(sceneState, sized, () => {}, mount);
  const second = win.__gosx_scene3d_apply_instance_stream_frame(sceneState, moved, () => {}, mount);
  win.__gosx_scene3d_instance_stream_apply = realInstanceStreamApply();
  scripts[0].onload();
  assert.deepEqual(await first, { applied: true, revision: 1 });
  assert.deepEqual(await second, { applied: true, revision: 2 });

  // The already-loaded codec applies the same sequence directly.
  const direct = realInstanceStreamApply();
  const directEntry: { id: string; count: number; transforms: Float32Array; colors?: Float32Array } = { id: "batch", count: 1, transforms: new Float32Array(16) };
  const directState = { instancedMeshes: [directEntry] };
  direct(directState, sized, () => {}, mount);
  direct(directState, moved, () => {}, mount);

  assert.equal(entry.count, 2);
  assert.deepEqual(Array.from(entry.colors!), Array.from(directEntry.colors!), "colors from the sizing frame survive");
  assert.deepEqual(Array.from(entry.transforms), Array.from(directEntry.transforms), "final transforms match the loaded-codec sequence");
  assert.deepEqual(Array.from(entry.colors!), [1, 0, 0, 1, 0, 1, 0, 1]);
});
