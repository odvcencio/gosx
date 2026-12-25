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
import type { Context } from "node:vm";

// A batch of the scene. A stream frame adds its transforms, colors and caches.
interface StreamBatch {
  id: string; count: number; geometry?: object; material?: object; parentNode?: string;
  transforms?: Float32Array; colors?: Float32Array; _cachedTransforms?: Float32Array; _cachedInstanceColors?: Float32Array;
  _instanceStreamColorStorage?: ArrayBuffer;
}
interface QuantizedBatch extends StreamBatch { transforms: Float32Array; _quantizedTRS?: { mirrored: boolean; bounds: Record<string, number> | null } | null; _instanceStreamRevision?: number }
// An instance of the quantized frame, as the Go fixture prints it.
interface DecodedInstance { Position: number[]; Rotation: number[]; Scale: number[]; Color: number[] }
type FixtureFrames = Record<string, Uint8Array<ArrayBuffer>> & { "quantized-trs:decoded"?: DecodedInstance[] };
interface StreamErrorEvent { type: string; detail: { reason: string; batchId: string } }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..");
const source = transpileScene3DSource("../runtime/scene3d/instance-stream.ts");

// loadInstanceStream evaluates instance-stream.ts's IIFE against a fresh fake
// window/document pair and returns the globals it publishes. A fresh
// evaluation per call gives each test its own window, matching one page
// load of the chunk; within one such load, apply's per-batch revision
// counter lives on the sceneState object a caller passes in (one per
// mount), not on this shared window -- see the two-mounts test below.
function loadInstanceStream(documentStub?: object) {
  const window: Context = {};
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
    window,
  };
}

function goFixtureFrames() {
  const go = process.env.GOSX_GO || "go";
  const stdout = execFileSync(
    go,
    ["run", "./client/js/testdata/instance-stream-go-writer-fixture"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const entries: { name: string; bytes: string; decoded?: DecodedInstance[] }[] = JSON.parse(stdout);
  // An entry's reference values, if any, go under "NAME:decoded"; only the quantized test reads them.
  const byName: FixtureFrames = {};
  for (const entry of entries) {
    byName[entry.name] = new Uint8Array(Buffer.from(entry.bytes, "base64"));
    if (entry.decoded) Object.assign(byName, { [entry.name + ":decoded"]: entry.decoded });
  }
  return byName;
}

function sequentialFloats(n: number) {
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

function makeSceneState(instancedMeshes: StreamBatch[]) {
  return { instancedMeshes: instancedMeshes || [] };
}

function makeMount() {
  const dispatched: StreamErrorEvent[] = [];
  return {
    dispatchEvent(event: StreamErrorEvent) { dispatched.push(event); return true; },
    _dispatched: dispatched,
  };
}

test("applyInstanceStreamFrame writes bytes straight into the mounted batch's transforms and schedules a render", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();
  const entry: StreamBatch = { id: "crowd-actors", count: 2 };
  const sceneState = makeSceneState([entry]);
  const mount = makeMount();
  const scheduled: string[] = [];
  const scheduleRender = (reason: string) => scheduled.push(reason);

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
  const entry: StreamBatch = { id: "crowd-actors", count: 2 };
  const sceneState = makeSceneState([entry]);
  const scheduled: string[] = [];

  apply(sceneState, frames["aligned-id-transform"], (r: string) => scheduled.push(r), makeMount());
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

  const result = apply(sceneState, secondFrame, (r: string) => scheduled.push(r), makeMount());
  assert.equal(result.applied, true);
  assert.equal(entry.transforms, firstBuffer, "buffer identity must be retained across same-count frames");
  assert.equal(entry.transforms![0], 99);
});

test("applyInstanceStreamFrame drops a stale or replayed revision without touching state", () => {
  const { apply } = loadInstanceStream();
  const frames = goFixtureFrames();
  const entry: StreamBatch = { id: "crowd-actors", count: 2 };
  const sceneState = makeSceneState([entry]);
  const scheduled: string[] = [];
  const scheduleRender = (r: string) => scheduled.push(r);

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
  const entryB: StreamBatch = { id: "crowd-actors", count: 2 };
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
  const errors: string[] = [];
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
  const entry: StreamBatch = { id: "crowd-actors", count: 3 }; // fixture frame carries 2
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
function benchJSONRoundTrip(count: number) {
  const transforms = Array.from(sequentialFloats(count * 16));
  const payload = JSON.stringify({ revision: 1, commands: [{ kind: 8, data: { instancedMeshes: [{ id: "crowd-actors", count, kind: "box", transforms }] } }] });
  const start = process.hrtime.bigint();
  const parsed = JSON.parse(payload);
  const out = parsed.commands[0].data.instancedMeshes[0].transforms.slice();
  const end = process.hrtime.bigint();
  assert.equal(out.length, count * 16);
  return Number(end - start) / 1e6; // ms
}

function benchBinaryApply(apply: (sceneState: object, bytes: Uint8Array, scheduleRender: () => void, mount: object) => { applied: boolean }, count: number, revision: number) {
  const entry: StreamBatch = { id: "crowd-actors", count };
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
  const entry: StreamBatch = { id: "tinted", count: 1, geometry, material, parentNode: "carrier", _cachedTransforms: new Float32Array(16) };
  const state = makeSceneState([entry]), observed: number[][] = [];
  let storage;
  for (let i = 1; i <= 5; i++) {
    const bytes = frames[`tinted-${i}`].slice(), frame = decode(bytes);
    const result = apply(state, bytes, () => observed.push([entry.count, entry.transforms!.length, entry.colors!.length]), makeMount());
    assert.equal(result.applied, true);
    assert.equal(entry.count, frame.count);
    assert.equal(entry._cachedTransforms, entry.transforms);
    assert.equal(entry._cachedInstanceColors, entry.colors);
    for (let n = 0; n < frame.count; n++) {
      assert.deepEqual([...entry.transforms!.subarray(n * 16, n * 16 + 16)], [...frame.data.subarray(n * 20, n * 20 + 16)]);
      assert.deepEqual([...entry.colors!.subarray(n * 4, n * 4 + 4)], [...frame.data.subarray(n * 20 + 16, n * 20 + 20)]);
    }
    if (i === 1) storage = entry._instanceStreamColorStorage;
    if (i === 2 || i === 3) assert.equal(entry._instanceStreamColorStorage, storage, "shrinking and emptying reuse capacity");
    const snapshot = [...entry.transforms!, ...entry.colors!];
    bytes.fill(0);
    assert.deepEqual([...entry.transforms!, ...entry.colors!], snapshot, "producer bytes are independently owned");
    assert.equal(entry.geometry, geometry); assert.equal(entry.material, material); assert.equal(entry.parentNode, "carrier");
  }
  assert.deepEqual(observed, [[2, 32, 8], [1, 16, 4], [0, 0, 0], [3, 48, 12], [2, 32, 8]]);
  assert.equal(apply(state, frames['tinted-4'], () => assert.fail("stale render"), makeMount()).reason, "stale-revision");
});

test("invalid colors/matrices reject the entire snapshot without consuming its revision", () => {
  const { apply, decode } = loadInstanceStream(), frames = goFixtureFrames();
  const entry: StreamBatch = { id: "tinted", count: 0 }, state = makeSceneState([entry]);
  apply(state, frames['tinted-1'], () => {}, makeMount());
  const transform = entry.transforms!, colors = entry.colors!, before = [...transform, ...colors];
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
  const entry: StreamBatch = { id: "tinted", count: 2 }, state = makeSceneState([entry]);
  apply(state, frames['tinted-1'], () => {}, makeMount());
  const transforms = entry.transforms!, colors = entry.colors!;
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
    const disposed = false, rendererFallback = { state: () => "" }, initPending = false;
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

test("a real Go-encoded quantized TRS frame decodes and expands to the Go reference matrices", () => {
  const { decode, apply, window: page } = loadInstanceStream({});
  const window = page;
  const frames = goFixtureFrames();
  const frame = decode(frames["quantized-trs"]);
  assert.ok(frame, "expected a decoded frame");
  assert.equal(frame.kind, 3);
  assert.equal(frame.count, 3);
  assert.equal(frame.words.length, 15);
  assert.ok(frame.cell.step.every((v: number) => v > 0));

  const entry: QuantizedBatch = { id: "swarm", count: 0, transforms: new Float32Array(0) };
  const sceneState = { instancedMeshes: [entry] };
  const scheduled: string[] = [];
  const result = apply(sceneState, frames["quantized-trs"], (reason: string) => scheduled.push(reason), null);
  assert.deepEqual(result, { applied: true, revision: 4 });
  assert.equal(entry.count, 3);
  assert.equal(entry._instanceStreamRevision, 1, "the entry counts its own changes");
  assert.equal(entry._quantizedTRS!.mirrored, false);
  assert.deepEqual(apply(sceneState, frames["quantized-trs"], () => {}, null), { applied: false, reason: "stale-revision" });
  assert.equal(window.__gosx_scene3d_quantized_cpu_expansions, undefined, "apply must not expand on the CPU");

  const expected = frames["quantized-trs:decoded"]!;
  const matrices = entry.transforms;
  const colors = entry.colors!;
  assert.equal(window.__gosx_scene3d_quantized_cpu_expansions, 1);
  assert.equal(entry.transforms, matrices, "one expansion per revision");
  assert.equal(window.__gosx_scene3d_quantized_cpu_expansions, 1);
  expected.forEach((inst, n) => {
    const [x, y, z, w] = inst.Rotation;
    const [sx, sy, sz] = inst.Scale;
    const col0 = [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + w * z) * sx, 2 * (x * z - w * y) * sx];
    const col1 = [2 * (x * y - w * z) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + w * x) * sy];
    const col2 = [2 * (x * z + w * y) * sz, 2 * (y * z - w * x) * sz, (1 - 2 * (x * x + y * y)) * sz];
    const want = [...col0, 0, ...col1, 0, ...col2, 0, ...inst.Position, 1];
    for (let k = 0; k < 16; k++) {
      assert.ok(Math.abs(matrices[n * 16 + k] - want[k]) <= 1e-5 * Math.max(1, Math.abs(want[k])), `instance ${n} element ${k}: ${matrices[n * 16 + k]} vs ${want[k]}`);
    }
    for (let k = 0; k < 4; k++) assert.ok(Math.abs(colors[n * 4 + k] - inst.Color[k]) < 1e-6);
  });

  // The planner's Object.assign copy must not expand; the copy gets its own accessors.
  const copy = Object.assign({}, entry);
  assert.equal(Object.hasOwn(copy, "transforms"), false);
  window.__gosx_scene3d_quantized_attach(copy);
  assert.equal(copy.transforms, matrices, "the copy shares the cached expansion");
  assert.equal(window.__gosx_scene3d_quantized_cpu_expansions, 1);
  // A plain assignment (a group parent composing transforms) replaces the accessor.
  const composed = new Float32Array(48);
  copy.transforms = composed;
  assert.equal(copy.transforms, composed);
});

test("a later float frame replaces a quantized batch's packed storage", () => {
  const { apply, window } = loadInstanceStream({});
  const frames = goFixtureFrames();
  const entry: QuantizedBatch = { id: "swarm", count: 0, transforms: new Float32Array(0) };
  const sceneState = { instancedMeshes: [entry] };
  apply(sceneState, frames["quantized-trs"], () => {}, null);
  assert.ok(entry._quantizedTRS);
  // Kind 0, revision 9, three instances, id "swarm" (5 bytes, padded to 8), identity matrices.
  const floats = new Uint8Array(24 + 8 + 3 * 64);
  const view = new DataView(floats.buffer);
  floats.set([0x47, 0x53, 0x58, 0x49, 1, 0, 0, 0]);
  view.setUint32(8, 9, true);
  view.setUint32(16, 3, true);
  view.setUint16(20, 5, true);
  floats.set(new TextEncoder().encode("swarm"), 24);
  for (let n = 0; n < 3; n++) for (let k = 0; k < 4; k++) view.setFloat32(32 + n * 64 + k * 20, 1, true);
  const result = apply(sceneState, floats, () => {}, null);
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(entry._quantizedTRS, null);
  assert.equal(entry.count, 3);
  assert.equal(entry.transforms.length, 48);
  assert.equal(entry.transforms[0], 1);
});

test("quantized frames with a bad cell or a non-finite half scale are rejected whole", () => {
  const { apply } = loadInstanceStream({});
  const frames = goFixtureFrames();
  const good = frames["quantized-trs"];
  const entry: QuantizedBatch = { id: "swarm", count: 0, transforms: new Float32Array(0) };
  const sceneState = { instancedMeshes: [entry] };
  const badCell = good.slice();
  new DataView(badCell.buffer).setFloat32(24 + 8 + 12, 0, true); // step x = 0 (id "swarm" pads to 8)
  assert.equal(apply(sceneState, badCell, () => {}, null).applied, false);
  const badScale = good.slice();
  new DataView(badScale.buffer).setUint32(24 + 8 + 24 + 4, 0x7c00 << 16 | 0x3c00, true); // scale x = +Inf
  assert.equal(apply(sceneState, badScale, () => {}, null).applied, false);
  assert.equal(entry._quantizedTRS, undefined);
  assert.equal(apply(sceneState, good, () => {}, null).applied, true);
});

test("the box of a quantized frame is around its instances", () => {
  const { apply } = loadInstanceStream({}), good = goFixtureFrames()["quantized-trs"];
  // On a floor all of them have one height, and Go then writes a step of 1 for it.
  const flat = good.slice(), view = new DataView(flat.buffer, flat.byteOffset), cell = 24 + 8; // after the header and the id
  view.setFloat32(cell + 12 + 4, 1, true);
  for (let i = 0; i < 3; i++) view.setUint16(cell + 24 + i * 20 + 2, 0, true);
  for (const [frame, height] of [[good, undefined], [flat, 0]] as const) {
    const entry: QuantizedBatch = { id: "swarm", count: 0, transforms: new Float32Array(0) };
    assert.equal(apply({ instancedMeshes: [entry] }, frame, () => {}, null).applied, true);
    const bounds = entry._quantizedTRS!.bounds!;
    ["X", "Y", "Z"].forEach((name, axis) => {
      const places = [0, 1, 2].map((i) => entry.transforms[i * 16 + 12 + axis]!);
      assert.ok(Math.abs(bounds["min" + name]! - Math.min(...places)) < 1e-5 && Math.abs(bounds["max" + name]! - Math.max(...places)) < 1e-5, `${name}: ${places} in ${bounds["min" + name]} to ${bounds["max" + name]}`);
    });
    if (height !== undefined) assert.equal(bounds.maxY - bounds.minY, height);
  }
  // The last one has gone. The cell of an empty frame is at the middle of the world, however far away the scene is.
  const none = good.slice(0, cell + 24), head = new DataView(none.buffer, none.byteOffset), entry: QuantizedBatch = { id: "swarm", count: 3, transforms: new Float32Array(48) };
  head.setUint32(16, 0, true);
  assert.equal(apply({ instancedMeshes: [entry] }, none, () => {}, null).applied, true);
  assert.equal(entry._quantizedTRS!.bounds, null);
});

test("a quantized frame knows whether it holds mirrored instances", () => {
  const { apply } = loadInstanceStream({});
  const good = goFixtureFrames()["quantized-trs"];
  const signs = [0x8000, 0x8000, 0x8000]; // on scale x, y and z of the second instance
  for (const [flips, mirrored] of [[[0], true], [[1], true], [[2], true], [[0, 1], false], [[0, 1, 2], true]] as [number[], boolean][]) {
    const frame = good.slice(), view = new DataView(frame.buffer, frame.byteOffset);
    const words = 24 + 8 + 24 + 20; // header, id, cell, first instance
    for (const axis of flips) {
      const at = words + 6 + axis * 2;
      view.setUint16(at, view.getUint16(at, true) ^ signs[axis], true);
    }
    const entry: QuantizedBatch = { id: "swarm", count: 0, transforms: new Float32Array(0) };
    assert.equal(apply({ instancedMeshes: [entry] }, frame, () => {}, null).applied, true);
    assert.equal(entry._quantizedTRS!.mirrored, mirrored, "negative scales on axes " + flips);
    const m = entry.transforms.subarray(16, 32);
    const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
    assert.equal(det < 0, mirrored, "the matrices agree");
  }
});
