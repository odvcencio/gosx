// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
import test from "node:test";
import assert from "node:assert/strict";
import { transpileScene3DSource } from "./scene3d-test-source.ts";

const source = transpileScene3DSource("../runtime/scene3d/instance-stream.ts");

function loadApply() {
  const window = {};
  new Function("window", "document", "TextDecoder", source + "\nreturn window;")(
    window,
    {},
    typeof TextDecoder !== "undefined" ? TextDecoder : undefined,
  );
  return window.__gosx_scene3d_instance_stream_apply;
}

function frameBytes(kind, revision, count, id, data) {
  const idBytes = Buffer.from(id);
  const payloadOffset = 24 + ((idBytes.length + 3) & ~3);
  const stride = kind === 1 ? 20 : 16;
  const bytes = new Uint8Array(payloadOffset + data.length * 4);
  const view = new DataView(bytes.buffer);
  bytes.set([0x47, 0x53, 0x58, 0x49]);
  view.setUint8(4, 1);
  view.setUint8(5, kind);
  view.setUint32(8, revision, true);
  view.setUint32(16, count, true);
  view.setUint16(20, idBytes.length, true);
  bytes.set(idBytes, 24);
  assert.equal(data.length, count * stride);
  for (let i = 0; i < data.length; i++) view.setFloat32(payloadOffset + i * 4, data[i], true);
  return bytes;
}

function transformData(count, changed = []) {
  const data = new Float32Array(count * 16);
  for (let i = 0; i < count; i++) data[i * 16] = 1;
  for (const index of changed) data[index * 16] = 2;
  return data;
}

function applyTransform(apply, entry, revision, data, hints) {
  if (hints) {
    entry._dirtyStart = hints[0];
    entry._dirtyEnd = hints[1];
  }
  return apply({ instancedMeshes: [entry] }, frameBytes(0, revision, entry.count, entry.id, data), () => {}, {});
}

test("exact transform changes merge adjacent instance spans into sorted half-open pairs", () => {
  const apply = loadApply();
  const entry = { id: "batch", count: 8 };
  applyTransform(apply, entry, 1, transformData(8));
  const prior = entry._gosxTransformChange;
  assert.equal(prior.full, true);
  assert.ok(Object.isFrozen(prior));

  applyTransform(apply, entry, 2, transformData(8, [1, 2, 5]));
  assert.deepEqual(entry._gosxTransformChange, {
    baseRevision: 1,
    revision: 2,
    ranges: [1, 3, 5, 6],
    full: false,
  });
  assert.ok(Object.isFrozen(entry._gosxTransformChange.ranges));
  assert.ok(Object.isFrozen(entry._gosxTransformChange.ranges[0]));
  assert.notEqual(entry._gosxTransformChange, prior);
});

test("more than 32 fragmented spans falls back to full=true", () => {
  const apply = loadApply();
  const count = 128;
  const entry = { id: "batch", count };
  applyTransform(apply, entry, 1, transformData(count));
  const changed = [];
  for (let i = 0; i < 66; i += 2) changed.push(i);
  applyTransform(apply, entry, 2, transformData(count, changed));
  assert.equal(entry._gosxTransformChange.baseRevision, 1);
  assert.equal(entry._gosxTransformChange.revision, 2);
  assert.equal(entry._gosxTransformChange.full, true);
  assert.deepEqual(entry._gosxTransformChange.ranges, []);
  assert.equal(entry.transforms[64 * 16], 2, "full fallback copies the entire source snapshot");
});

function colorData(count, transformChanges = [], colorChanges = []) {
  const data = new Float32Array(count * 20);
  for (let i = 0; i < count; i++) {
    data[i * 20] = 1;
    data[i * 20 + 16] = 1;
  }
  for (const index of transformChanges) data[index * 20] = 2;
  for (const index of colorChanges) data[index * 20 + 16] = 2;
  return data;
}

function applyColors(apply, entry, revision, data) {
  return apply({ instancedMeshes: [entry] }, frameBytes(1, revision, entry.count, entry.id, data), () => {}, {});
}

test("transform and color attributes publish independent revision histories", () => {
  const apply = loadApply();
  const entry = { id: "batch", count: 4 };
  applyColors(apply, entry, 1, colorData(4));
  const initialTransform = entry._gosxTransformChange;
  const initialColor = entry._gosxColorChange;
  assert.equal(initialTransform.revision, 1);
  assert.equal(initialColor.revision, 1);

  applyColors(apply, entry, 2, colorData(4, [1]));
  assert.equal(entry._gosxTransformChange.revision, 2);
  assert.equal(entry._gosxTransformChange.baseRevision, 1);
  assert.deepEqual(entry._gosxTransformChange.ranges, [1, 2]);
  assert.equal(entry._gosxColorChange, initialColor, "transform-only edit must not advance color metadata");

  const transformChange = entry._gosxTransformChange;
  applyColors(apply, entry, 3, colorData(4, [1], [3]));
  assert.equal(entry._gosxTransformChange, transformChange, "color-only edit must not advance transform metadata");
  assert.equal(entry._gosxColorChange.revision, 2);
  assert.equal(entry._gosxColorChange.baseRevision, 1);
  assert.deepEqual(entry._gosxColorChange.ranges, [3, 4]);
});

test("renderer consumers can read one immutable change without consuming another's state", () => {
  const apply = loadApply();
  const entry = { id: "batch", count: 6 };
  applyTransform(apply, entry, 1, transformData(6));
  applyTransform(apply, entry, 2, transformData(6, [2]));
  const published = entry._gosxTransformChange;
  const consumerA = published;
  const consumerB = published;
  assert.deepEqual(consumerA.ranges, [2, 3]);
  assert.deepEqual(consumerB.ranges, [2, 3]);
  assert.equal(entry._gosxTransformChange, published);
  assert.equal(Object.isFrozen(published), true);
  assert.equal(Object.isFrozen(published.ranges), true);
  assert.equal(entry._dirtyStart, 0);
  assert.equal(entry._dirtyEnd, 0);
});

test("exact per-instance comparison allocates only contiguous bulk-copy views", () => {
  const apply = loadApply();
  const entry = { id: "batch", count: 12 };
  applyTransform(apply, entry, 1, transformData(12));
  const original = Float32Array.prototype.subarray;
  let calls = 0;
  Float32Array.prototype.subarray = function(...args) {
    calls++;
    return original.apply(this, args);
  };
  try {
    applyTransform(apply, entry, 2, transformData(12, [3, 4, 5]));
  } finally {
    Float32Array.prototype.subarray = original;
  }
  assert.equal(calls, 1, "one span uses one contiguous source view, not one allocation per instance");
  assert.deepEqual(entry._gosxTransformChange.ranges, [3, 6]);
});

// Producer dirty hints are instance indices, and remain a hint to the stream
// applier rather than output state that any renderer clears on behalf of peers.
test("producer dirty hints publish instance-index ranges and do not become a destructive renderer cursor", () => {
  const apply = loadApply();
  const entry = { id: "batch", count: 8 };
  applyTransform(apply, entry, 1, transformData(8));
  applyTransform(apply, entry, 2, transformData(8, [4]), [4, 5]);
  assert.deepEqual(entry._gosxTransformChange.ranges, [4, 5]);
  const published = entry._gosxTransformChange;
  assert.equal(entry._gosxTransformChange, published);
  assert.equal(entry._dirtyStart, 0);
  assert.equal(entry._dirtyEnd, 0);
});

