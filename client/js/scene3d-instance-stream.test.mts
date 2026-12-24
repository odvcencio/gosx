// Tests for client/runtime/scene3d/instance-stream.ts, the opt-in binary
// per-frame instance-transform fast path.
//
// The decode half is checked against bytes the REAL Go encoder produced
// (client/js/testdata/instance-stream-go-writer-fixture, backed by
// scene.InstanceStreamFrame.Encode in scene/instance_stream.go) rather than a
// JS-side reimplementation of the wire format, for the same reason
// 19a-scene-ktx2.test.mts reads real KTX2-Software containers: a round trip
// through one author's own encoder and decoder only proves the pair agrees
// with itself, not that either is right.
//
// The apply half (applyInstanceStreamFrame, published as
// window.__gosx_scene3d_instance_stream_apply) is exercised against a fake
// sceneState/mount pair standing in for mount.ts's closure state, the same
// style client/js/07-declarative-regions.test.mts uses for regions.ts.

import { transpileScene3DSource } from "./scene3d-test-source.ts";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..");
const source = transpileScene3DSource("../runtime/scene3d/instance-stream.ts");

// loadInstanceStream evaluates instance-stream.ts's IIFE against a fresh fake
// window/document pair and returns the globals it publishes. A fresh
// evaluation per call gives each test its own window, matching one page
// load of the chunk; within one such load, apply's per-batch revision
// counter lives on the sceneState object a caller passes in (one per
// mount), not on this shared window -- see the two-mounts test below.
function loadInstanceStream(documentStub) {
  const window = {};
  const factory = new Function(
    "window",
    "document",
    "TextDecoder",
    source + "\nreturn window;",
  );
  factory(window, documentStub || {}, typeof TextDecoder !== "undefined" ? TextDecoder : undefined);
  return {
    decode: window.__gosx_scene3d_instance_stream_bridge.decode,
    apply: window.__gosx_scene3d_instance_stream_apply,
    dispatchInstanceStream: window.__gosx_scene3d_instance_stream_bridge.dispatchInstanceStream,
  };
}

function goFixtureFrames() {
  const go = process.env.GOSX_GO || "go";
  const stdout = execFileSync(
    go,
    ["run", "./client/js/testdata/instance-stream-go-writer-fixture"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const entries = JSON.parse(stdout);
  const byName = {};
  for (const entry of entries) {
    byName[entry.name] = new Uint8Array(Buffer.from(entry.bytes, "base64"));
  }
  return byName;
}

function sequentialFloats(n) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = i * 0.5;
  return out;
}

test("decodeInstanceStreamFrame reads a real Go-encoded aligned-id transform frame", () => {
  const { decode } = loadInstanceStream();
  const frames = goFixtureFrames();
  const frame = decode(frames["aligned-id-transform"]);
  assert.ok(frame, "expected a decoded frame");
  assert.equal(frame.batchId, "crowd-actors");
  assert.equal(frame.revision, 3);
  assert.equal(frame.kind, 0);
  assert.equal(frame.stride, 16);
  assert.equal(frame.count, 2);
  assert.deepEqual(Array.from(frame.data), Array.from(sequentialFloats(2 * 16)));
});

test("decodeInstanceStreamFrame reads a real Go-encoded non-4-aligned-id frame", () => {
  const { decode } = loadInstanceStream();
  const frames = goFixtureFrames();
  const frame = decode(frames["padded-id-transform-color"]);
  assert.ok(frame, "expected a decoded frame");
  assert.equal(frame.batchId, "ab");
  assert.equal(frame.revision, 9001);
  assert.equal(frame.kind, 1);
  assert.equal(frame.stride, 20);
  assert.equal(frame.count, 1);
  assert.deepEqual(Array.from(frame.data), Array.from(sequentialFloats(20)));
});

test("decodeInstanceStreamFrame reads a real Go-encoded zero-instance frame", () => {
  const { decode } = loadInstanceStream();
  const frames = goFixtureFrames();
  const frame = decode(frames["zero-count-skinned-pose"]);
  assert.ok(frame, "expected a decoded frame");
  assert.equal(frame.batchId, "crowd");
  assert.equal(frame.revision, 1);
  assert.equal(frame.kind, 2);
  assert.equal(frame.count, 0);
  assert.equal(frame.data.length, 0);
});

test("decodeInstanceStreamFrame rejects bytes that are not a recognized frame", () => {
  const { decode } = loadInstanceStream();
  assert.equal(decode(new Uint8Array([1, 2, 3])), null);
  assert.equal(decode(new Uint8Array(30)), null); // right length range, wrong magic
  assert.equal(decode(null), null);
});

function makeSceneState(instancedMeshes) {
  return { instancedMeshes: instancedMeshes || [] };
}

function makeMount() {
  const dispatched = [];
  return {
    dispatchEvent(event) { dispatched.push(event); return true; },
    _dispatched: dispatched,
  };
}

test("applyInstanceStreamFrame writes bytes straight into the mounted batch's transforms and schedules a render", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();
  const entry = { id: "crowd-actors", count: 2 };
  const sceneState = makeSceneState([entry]);
  const mount = makeMount();
  const scheduled = [];
  const scheduleRender = (reason) => scheduled.push(reason);

  const result = apply(sceneState, frames["aligned-id-transform"], scheduleRender, mount);

  assert.deepEqual(result, { applied: true, revision: 3 });
  assert.ok(entry.transforms instanceof Float32Array, "transforms should be a retained Float32Array");
  assert.equal(entry.transforms.length, 32);
  assert.deepEqual(Array.from(entry.transforms), Array.from(sequentialFloats(32)));
  assert.deepEqual(scheduled, ["instance-stream"]);
  assert.equal(mount._dispatched.length, 0, "a successful apply reports no error event");
});

test("applyInstanceStreamFrame reuses the same retained Float32Array across frames of equal count", () => {
  const { apply, decode } = loadInstanceStream();
  const frames = goFixtureFrames();
  const entry = { id: "crowd-actors", count: 2 };
  const sceneState = makeSceneState([entry]);
  const scheduled = [];

  apply(sceneState, frames["aligned-id-transform"], (r) => scheduled.push(r), makeMount());
  const firstBuffer = entry.transforms;

  // A second frame for the same batch, same count, higher revision: the Go
  // fixture only ships one instance of this shape, so build a second frame
  // by hand from the same wire layout (id "crowd-actors" is already
  // 4-byte-aligned, matching the fixture's own choice) with different values
  // and a higher revision, proving the buffer identity survives an update
  // and is not reallocated on every apply (the mechanism that lets the
  // render path skip re-deriving a fresh typed array every frame).
  const header = frames["aligned-id-transform"].slice(0, 24 + 12); // header + "crowd-actors" (already 4-aligned)
  const nextRevision = new Uint8Array(header);
  new DataView(nextRevision.buffer).setUint32(8, 4, true); // revision low 32 bits -> 4
  const payload = new Uint8Array(32 * 4);
  new DataView(payload.buffer).setFloat32(0, 99, true);
  const secondFrame = new Uint8Array(nextRevision.length + payload.length);
  secondFrame.set(nextRevision, 0);
  secondFrame.set(payload, nextRevision.length);
  assert.ok(decode(secondFrame), "hand-built second frame must still decode");

  const result = apply(sceneState, secondFrame, (r) => scheduled.push(r), makeMount());
  assert.equal(result.applied, true);
  assert.equal(entry.transforms, firstBuffer, "buffer identity must be retained across same-count frames");
  assert.equal(entry.transforms[0], 99);
});

test("applyInstanceStreamFrame drops a stale or replayed revision without touching state", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();
  const entry = { id: "crowd-actors", count: 2 };
  const sceneState = makeSceneState([entry]);
  const scheduled = [];
  const scheduleRender = (r) => scheduled.push(r);

  apply(sceneState, frames["aligned-id-transform"], scheduleRender, makeMount());
  const buffer = entry.transforms;
  scheduled.length = 0;

  const replay = apply(sceneState, frames["aligned-id-transform"], scheduleRender, makeMount());
  assert.deepEqual(replay, { applied: false, reason: "stale-revision" });
  assert.equal(entry.transforms, buffer);
  assert.deepEqual(scheduled, []);
});

// Regression test: the per-batch revision counter used to live in a
// module-scope Map, shared by every mount this chunk's one page-level IIFE
// ever sees. A batch id is author-chosen per component instance, not
// page-unique, so two independent Scene3D mounts that both name their
// InstancedMesh batch "crowd-actors" shared one counter: the second mount's
// first frame, at the same revision the first mount had already recorded,
// was wrongly rejected as a stale replay. The counter now lives on each
// call's sceneState, so two mounts sharing a batch id -- and even replaying
// the exact same revision -- apply independently.
test("applyInstanceStreamFrame tracks revisions per mount (sceneState), not globally, for two mounts sharing a batch id", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();

  const entryA = { id: "crowd-actors", count: 2 };
  const sceneStateA = makeSceneState([entryA]);
  const entryB = { id: "crowd-actors", count: 2 };
  const sceneStateB = makeSceneState([entryB]);

  const resultA = apply(sceneStateA, frames["aligned-id-transform"], () => {}, makeMount());
  assert.deepEqual(resultA, { applied: true, revision: 3 });

  // Same batch id, same revision, but a DIFFERENT mount's sceneState: a
  // module-scope revision tracker would see revision 3 already recorded for
  // "crowd-actors" (from mount A above) and reject this as stale. A
  // per-sceneState tracker has never seen "crowd-actors" for mount B, so it
  // must apply.
  const resultB = apply(sceneStateB, frames["aligned-id-transform"], () => {}, makeMount());
  assert.deepEqual(resultB, { applied: true, revision: 3 });
  assert.ok(entryB.transforms instanceof Float32Array);
  assert.deepEqual(Array.from(entryB.transforms), Array.from(sequentialFloats(32)));

  // Mount A's own replay of the same revision is still correctly rejected:
  // per-mount tracking must not turn off the stale-revision guard entirely.
  const replayA = apply(sceneStateA, frames["aligned-id-transform"], () => {}, makeMount());
  assert.deepEqual(replayA, { applied: false, reason: "stale-revision" });
});

test("applyInstanceStreamFrame fails named (not silently) for an unsupported kind", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();
  const sceneState = makeSceneState([{ id: "crowd", count: 0 }]);
  const mount = makeMount();
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const result = apply(sceneState, frames["zero-count-skinned-pose"], () => {}, mount);
    assert.equal(result.applied, false);
    assert.match(result.reason, /unsupported instance-stream kind 2/);
    assert.equal(mount._dispatched.length, 1);
    assert.equal(mount._dispatched[0].type, "gosx:scene3d:instance-stream-error");
    assert.match(mount._dispatched[0].detail.reason, /unsupported instance-stream kind 2/);
    assert.equal(mount._dispatched[0].detail.batchId, "crowd");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /unsupported instance-stream kind 2/);
  } finally {
    console.error = originalError;
  }
});

test("applyInstanceStreamFrame fails named for an unknown batch id", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();
  const sceneState = makeSceneState([{ id: "some-other-batch", count: 2 }]);
  const mount = makeMount();
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = apply(sceneState, frames["aligned-id-transform"], () => {}, mount);
    assert.equal(result.applied, false);
    assert.match(result.reason, /unknown instance-stream batch id/);
    assert.equal(mount._dispatched[0].detail.batchId, "crowd-actors");
  } finally {
    console.error = originalError;
  }
});

test("applyInstanceStreamFrame fails named for a count mismatch instead of truncating or padding", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();
  const entry = { id: "crowd-actors", count: 3 }; // fixture frame carries 2
  const sceneState = makeSceneState([entry]);
  const mount = makeMount();
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = apply(sceneState, frames["aligned-id-transform"], () => {}, mount);
    assert.equal(result.applied, false);
    assert.match(result.reason, /instance-stream count 2 does not match mounted batch count 3/);
    assert.equal(entry.transforms, undefined, "a rejected frame must not touch the batch");
  } finally {
    console.error = originalError;
  }
});

test("applyInstanceStreamFrame fails named for a malformed frame", () => {
  const { apply } = loadInstanceStream();
  const sceneState = makeSceneState([{ id: "crowd-actors", count: 2 }]);
  const mount = makeMount();
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = apply(sceneState, new Uint8Array([1, 2, 3]), () => {}, mount);
    assert.equal(result.applied, false);
    assert.match(result.reason, /malformed or unrecognized instance-stream frame/);
  } finally {
    console.error = originalError;
  }
});

// --- benchmark: binary apply vs. an equivalent JSON round trip ---
//
// This is not the full applySceneInstancedMeshesCommand pipeline (that pulls
// in the whole scene-core module graph); it isolates the mechanism this fast
// path actually replaces for a per-frame transform-only update: JSON-encode
// then JSON-decode a transforms array of the same shape MountCommandBatch
// would carry, versus decodeInstanceStreamFrame + applyInstanceStreamFrame
// on the equivalent bytes. See scene/instance_stream_bench_test.go for the
// Go encode-side benchmark this apply-side benchmark complements.
function benchJSONRoundTrip(count) {
  const transforms = Array.from(sequentialFloats(count * 16));
  const payload = JSON.stringify({ revision: 1, commands: [{ kind: 8, data: { instancedMeshes: [{ id: "crowd-actors", count, kind: "box", transforms }] } }] });
  const start = process.hrtime.bigint();
  const parsed = JSON.parse(payload);
  const out = parsed.commands[0].data.instancedMeshes[0].transforms.slice();
  const end = process.hrtime.bigint();
  assert.equal(out.length, count * 16);
  return Number(end - start) / 1e6; // ms
}

function benchBinaryApply(apply, count, revision) {
  const entry = { id: "crowd-actors", count };
  const sceneState = makeSceneState([entry]);
  const data = sequentialFloats(count * 16);
  const header = new Uint8Array(24 + 12); // "crowd-actors" is 12 bytes, 4-aligned
  header.set([0x47, 0x53, 0x58, 0x49], 0);
  header[4] = 1;
  header[5] = 0;
  const dv = new DataView(header.buffer);
  // Each call below builds its own fresh sceneState (one simulated mount
  // per call), so the per-sceneState revision tracker never sees a repeat
  // batch id and the revision argument does not strictly need to increase
  // across calls; it still does here, matching what a real per-frame
  // caller sends.
  dv.setUint32(8, revision, true);
  dv.setUint32(16, count, true);
  dv.setUint16(20, 12, true);
  header.set(Buffer.from("crowd-actors", "utf8"), 24);
  const bytes = new Uint8Array(header.length + data.byteLength);
  bytes.set(header, 0);
  bytes.set(new Uint8Array(data.buffer), header.length);

  const start = process.hrtime.bigint();
  const result = apply(sceneState, bytes, () => {}, makeMount());
  const end = process.hrtime.bigint();
  assert.equal(result.applied, true, JSON.stringify(result));
  return Number(end - start) / 1e6; // ms
}

test("apply-side benchmark: binary instance-stream vs. an equivalent JSON round trip", (t) => {
  const { apply } = loadInstanceStream();
  let revision = 0;
  for (const count of [180, 2000]) {
    const jsonMs = benchJSONRoundTrip(count);
    const binaryMs = benchBinaryApply(apply, count, ++revision);
    t.diagnostic(`instances=${count}: JSON round trip=${jsonMs.toFixed(3)}ms, binary apply=${binaryMs.toFixed(3)}ms`);
  }
});

// These frames come from SetTransformColors in the public Go API.
test("transform-color snapshots grow, shrink, empty and re-grow a retained batch atomically", () => {
  const { apply, decode } = loadInstanceStream(), frames = goFixtureFrames();
  const geometry = { positions: [0, 0, 0] }, material = { color: "white" };
  const entry = { id: "tinted", count: 1, geometry, material, parentNode: "carrier", _cachedTransforms: new Float32Array(16) };
  const state = makeSceneState([entry]), observed = [];
  let storage;
  for (let i = 1; i <= 5; i++) {
    const bytes = frames[`tinted-${i}`].slice(), frame = decode(bytes);
    const result = apply(state, bytes, () => observed.push([entry.count, entry.transforms.length, entry.colors.length]), makeMount());
    assert.equal(result.applied, true);
    assert.equal(entry.count, frame.count);
    assert.equal(entry._cachedTransforms, entry.transforms);
    assert.equal(entry._cachedInstanceColors, entry.colors);
    for (let n = 0; n < frame.count; n++) {
      assert.deepEqual([...entry.transforms.subarray(n * 16, n * 16 + 16)], [...frame.data.subarray(n * 20, n * 20 + 16)]);
      assert.deepEqual([...entry.colors.subarray(n * 4, n * 4 + 4)], [...frame.data.subarray(n * 20 + 16, n * 20 + 20)]);
    }
    if (i === 1) storage = entry._instanceStreamColorStorage;
    if (i === 2 || i === 3) assert.equal(entry._instanceStreamColorStorage, storage, "shrinking and emptying reuse capacity");
    const snapshot = [...entry.transforms, ...entry.colors];
    bytes.fill(0);
    assert.deepEqual([...entry.transforms, ...entry.colors], snapshot, "producer bytes are independently owned");
    assert.equal(entry.geometry, geometry); assert.equal(entry.material, material); assert.equal(entry.parentNode, "carrier");
  }
  assert.deepEqual(observed, [[2, 32, 8], [1, 16, 4], [0, 0, 0], [3, 48, 12], [2, 32, 8]]);
  assert.equal(apply(state, frames['tinted-4'], () => assert.fail("stale render"), makeMount()).reason, "stale-revision");
});

test("invalid colors/matrices reject the entire snapshot without consuming its revision", () => {
  const { apply, decode } = loadInstanceStream(), frames = goFixtureFrames();
  const entry = { id: "tinted", count: 0 }, state = makeSceneState([entry]);
  apply(state, frames['tinted-1'], () => {}, makeMount());
  const transform = entry.transforms, colors = entry.colors, before = [...transform, ...colors];
  const originalError = console.error; console.error = () => {};
  try {
    for (const [offset, value] of [[0, NaN], [19, Infinity], [18, -Infinity]]) {
      const bytes = frames['tinted-4'].slice(), decoded = decode(bytes); decoded.data[offset] = value;
      assert.equal(apply(state, bytes, () => assert.fail("invalid render"), makeMount()).applied, false);
      assert.equal(entry.count, 2); assert.equal(entry.transforms, transform); assert.equal(entry.colors, colors);
      assert.deepEqual([...transform, ...colors], before);
    }
  } finally { console.error = originalError; }
  assert.equal(apply(state, frames['tinted-4'], () => {}, makeMount()).applied, true);
});

test("same-count color edits retain views and transform-only frames use the current buffers", () => {
  const { apply } = loadInstanceStream(), frames = goFixtureFrames();
  const entry = { id: "tinted", count: 2 }, state = makeSceneState([entry]);
  apply(state, frames['tinted-1'], () => {}, makeMount());
  const transforms = entry.transforms, colors = entry.colors;
  apply(state, frames['tinted-5'], () => {}, makeMount());
  assert.equal(entry.transforms, transforms); assert.equal(entry.colors, colors);
  assert.equal(colors[1], Math.fround(.8));
  // Reuse Go's kind-0 frame with this batch ID and a newer revision.
  const bytes = frames['tinted-5'].slice(0, 32 + 2 * 16 * 4);
  bytes[5] = 0; new DataView(bytes.buffer).setUint32(8, 6, true);
  assert.equal(apply(state, bytes, () => {}, makeMount()).applied, true);
  assert.equal(entry.transforms, transforms); assert.equal(entry._cachedTransforms, transforms); assert.equal(entry.colors, colors);
});

function transformFrameBytes(revisionLo: number, revisionHi: number, fill: number) {
  const id = Buffer.from("batch");
  const header = 24, payloadAt = header + ((id.length + 3) & ~3);
  const buf = new Uint8Array(payloadAt + 16 * 4);
  const dv = new DataView(buf.buffer);
  buf.set([0x47, 0x53, 0x58, 0x49]);
  dv.setUint8(4, 1); // version
  dv.setUint8(5, 0); // kind: transforms
  dv.setUint32(8, revisionLo, true);
  dv.setUint32(12, revisionHi, true);
  dv.setUint32(16, 1, true); // count
  dv.setUint16(20, id.length, true);
  buf.set(id, header);
  for (let i = 0; i < 16; i++) dv.setFloat32(payloadAt + i * 4, fill, true);
  return buf;
}

test("apply accepts revisions above the exact-integer range in order (2^53, then +1)", () => {
  const { apply } = loadInstanceStream({});
  const entry: { id: string; count: number; transforms?: Float32Array; _instanceStreamRevision?: number } = { id: "batch", count: 1 };
  const sceneState = makeSceneState([entry]);
  const mount = makeMount();
  const scheduleRender = () => {};
  // 2^53 = hi 2^21, lo 0. The next revision bumps only the low word.
  const first = transformFrameBytes(0, 2097152, 1);
  const second = transformFrameBytes(1, 2097152, 2);
  assert.equal(apply(sceneState, first, scheduleRender, mount).applied, true);
  const stampAfterFirst = entry._instanceStreamRevision;
  assert.equal(entry.transforms![0], 1);
  assert.equal(apply(sceneState, second, scheduleRender, mount).applied, true, "the +1 revision is not stale");
  assert.equal(entry.transforms![0], 2, "the second payload reached the batch");
  assert.notEqual(entry._instanceStreamRevision, stampAfterFirst, "the local change stamp advances");
  assert.deepEqual(apply(sceneState, first, scheduleRender, mount), { applied: false, reason: "stale-revision" });
});

test("one loop snapshot covers consecutive stream writes to a pending frame", () => {
  const mount = transpileScene3DSource("../runtime/scene3d/mount.ts");
  const begin = mount.indexOf("function scheduleRender(");
  const end = mount.indexOf("function scheduleRenderWithViewport(", begin);
  assert.ok(begin >= 0 && end > begin);
  const run = new Function(`
    let renderHandle = null, lastRenderReason = "", writes = 0, frames = 0;
    const disposed = false, sceneWebGLFallbackOwner = null, renderer = {}, initPending = false;
    const frameOwner = {}, sceneState = {}, snapshots = [], latestBundle = null, frameDriver = { active: () => false };
    const sceneFrameRegistration = { invalidate() { frames++; } };
    function sceneFrameOwnerScheduled() { writes++; }
    function recordScenePerfCounter() {}
    function requestSceneComputeFeatureIfNeeded() {}
    function applySceneRenderLoopState(reason) { snapshots.push(reason); }
    ${mount.slice(begin, end)}
    for (let i = 0; i < 30; i++) scheduleRender("instance-stream");
    scheduleRender("pose-frame");
    scheduleRender("instance-stream");
    renderHandle = null;
    scheduleRender("instance-stream");
    return { snapshots, writes, frames };
  `);
  assert.deepEqual(run(), { snapshots: ["instance-stream", "pose-frame", "instance-stream", "instance-stream"], writes: 33, frames: 2 });
});
