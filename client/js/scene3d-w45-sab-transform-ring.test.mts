import assert from "node:assert/strict";
import test from "node:test";
import {
  TRANSFORM_STRIDE_BYTES,
  TRANSFORM_STRIDE_FLOATS,
  RING_SLOT_COUNT,
  attachFromBuffer,
  createSABTransformRing,
} from "../runtime/scene3d/sab-transform-ring.mts";

function matrix(seed: number): number[] {
  return Array.from({ length: TRANSFORM_STRIDE_FLOATS }, (_, index) => seed + index / 4);
}

test("shared transform ring round-trips matrices through an attached consumer", () => {
  const producer = createSABTransformRing(8, { shared: true });
  assert.equal(producer.shared, true);
  const consumer = attachFromBuffer(producer.buffer);
  const expected = matrix(10);
  const writer = producer.acquireWriteSlot();
  writer.writeMat4(3, expected);
  const sequence = writer.publish();

  const read = consumer.acquireReadSlot();
  assert.equal(read.sequence, sequence);
  assert.equal(read.isDirty, true);
  assert.equal(read.dirtyMin, 3);
  assert.equal(read.dirtyMax, 3);
  assert.deepEqual(Array.from(read.floats.slice(3 * TRANSFORM_STRIDE_FLOATS, 4 * TRANSFORM_STRIDE_FLOATS)), expected);
});

test("ArrayBuffer fallback has the same publication and attachment behavior", () => {
  const producer = createSABTransformRing(4, { shared: false });
  assert.equal(producer.shared, false);
  assert.ok(producer.buffer instanceof ArrayBuffer);
  const consumer = attachFromBuffer(producer.buffer);
  const expected = matrix(-3);
  const writer = producer.acquireWriteSlot();
  writer.writeMat4(1, expected);
  const sequence = writer.publish();

  const read = consumer.acquireReadSlot();
  assert.equal(read.sequence, sequence);
  assert.equal(read.floats[TRANSFORM_STRIDE_FLOATS], expected[0]);
  assert.deepEqual(Array.from(read.floats.slice(TRANSFORM_STRIDE_FLOATS, 2 * TRANSFORM_STRIDE_FLOATS)), expected);
});

test("dirty writes coalesce to one GPU range and clean frames never call writeBuffer", () => {
  const ring = createSABTransformRing(32, { shared: false });
  const writes: Array<{ dstOffset: number; data: ArrayBufferView; dataOffset: number; size: number }> = [];
  const queue = {
    writeBuffer(_buffer: any, dstOffset: number, data: ArrayBufferView, dataOffset = 0, size = 0): void {
      writes.push({ dstOffset, data, dataOffset, size });
    },
  };
  const gpuBuffer = {};
  const writer = ring.acquireWriteSlot();
  writer.writeMat4(14, matrix(14));
  writer.writeMat4(4, matrix(4));
  writer.writeMat4(9, matrix(9));
  writer.writeMat4(5, matrix(5));
  const sequence = writer.publish();

  const uploaded = ring.uploadDirtyToGPU(queue, gpuBuffer);
  assert.deepEqual(uploaded, {
    uploaded: true,
    byteOffset: 4 * TRANSFORM_STRIDE_BYTES,
    byteLength: 11 * TRANSFORM_STRIDE_BYTES,
    instanceCount: 11,
    sequence,
  });
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.dstOffset, 4 * TRANSFORM_STRIDE_BYTES);
  // A typed array's offset and size are counted in elements, not bytes.
  assert.equal(writes[0]!.dataOffset, 4 * TRANSFORM_STRIDE_FLOATS);
  assert.equal(writes[0]!.size, 11 * TRANSFORM_STRIDE_FLOATS);
  assert.ok(ArrayBuffer.isView(writes[0]!.data));
  assert.equal(writes[0]!.data.buffer, ring.buffer);

  const repeated = ring.uploadDirtyToGPU(queue, gpuBuffer);
  assert.equal(repeated.uploaded, false);
  assert.equal(writes.length, 1);

  const emptySequence = ring.acquireWriteSlot().publish();
  const clean = ring.uploadDirtyToGPU(queue, gpuBuffer);
  assert.deepEqual(clean, {
    uploaded: false,
    byteOffset: 0,
    byteLength: 0,
    instanceCount: 0,
    sequence: emptySequence,
  });
  assert.equal(writes.length, 1);
  assert.equal(ring.stats().bytesUploaded, 11 * TRANSFORM_STRIDE_BYTES);
  assert.equal(ring.stats().bytesSkipped, 32 * TRANSFORM_STRIDE_BYTES - 11 * TRANSFORM_STRIDE_BYTES + 32 * TRANSFORM_STRIDE_BYTES);
});

test("triple-buffer wraparound does not overwrite a published slot held by a reader", () => {
  const ring = createSABTransformRing(1, { shared: true });
  const firstMatrix = matrix(100);
  ring.acquireWriteSlot().writeMat4(0, firstMatrix);
  ring.acquireWriteSlot().publish();
  const held = ring.acquireReadSlot();
  assert.equal(held.floats[0], firstMatrix[0]);

  for (const seed of [200, 300]) {
    const writer = ring.acquireWriteSlot();
    writer.writeMat4(0, matrix(seed));
    writer.publish();
  }
  assert.equal(held.floats[0], firstMatrix[0]);
  assert.equal(held.floats[15], firstMatrix[15]);
  assert.equal(ring.acquireReadSlot().floats[0], 300);
  assert.equal(RING_SLOT_COUNT, 3);
});

test("100,000 compact transforms pack and upload with exact dirty byte ranges", () => {
  const capacity = 100_000;
  const ring = createSABTransformRing(capacity, { shared: false });
  const queueWrites: Array<{ dstOffset: number; dataOffset: number; size: number; data: ArrayBufferView }> = [];
  const queue = {
    writeBuffer(_buffer: any, dstOffset: number, data: ArrayBufferView, dataOffset = 0, size = 0): void {
      queueWrites.push({ dstOffset, dataOffset, size, data });
    },
  };
  const started = Date.now();
  const writer = ring.acquireWriteSlot();
  for (let instance = 0; instance < capacity; instance++) {
    const base = instance * TRANSFORM_STRIDE_FLOATS;
    for (let component = 0; component < TRANSFORM_STRIDE_FLOATS; component++) {
      writer.floats[base + component] = instance + component / TRANSFORM_STRIDE_FLOATS;
    }
    writer.markDirty(instance);
  }
  const sequence = writer.publish();
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < 30_000, `100k transform packing took ${elapsedMs}ms`);

  const fullUpload = ring.uploadDirtyToGPU(queue, {});
  assert.deepEqual(fullUpload, {
    uploaded: true,
    byteOffset: 0,
    byteLength: capacity * TRANSFORM_STRIDE_BYTES,
    instanceCount: capacity,
    sequence,
  });
  assert.equal(queueWrites.length, 1);
  assert.equal(queueWrites[0]!.size, capacity * TRANSFORM_STRIDE_FLOATS);
  assert.equal(queueWrites[0]!.data.buffer, ring.buffer);
  const uploadedFloats = queueWrites[0]!.data as Float32Array;
  assert.equal(uploadedFloats[0], 0);
  assert.equal(uploadedFloats[TRANSFORM_STRIDE_FLOATS + 7], 1 + 7 / TRANSFORM_STRIDE_FLOATS);
  assert.equal(uploadedFloats[(capacity - 1) * TRANSFORM_STRIDE_FLOATS + 15], capacity - 1 + 15 / TRANSFORM_STRIDE_FLOATS);

  const dirtyStart = 56_789;
  const dirtyCount = 13;
  const sliceWriter = ring.acquireWriteSlot();
  for (let instance = dirtyStart; instance < dirtyStart + dirtyCount; instance++) {
    sliceWriter.writeMat4(instance, matrix(instance + 0.5));
  }
  const sliceSequence = sliceWriter.publish();
  const sliceUpload = ring.uploadDirtyToGPU(queue, {});
  assert.deepEqual(sliceUpload, {
    uploaded: true,
    byteOffset: dirtyStart * TRANSFORM_STRIDE_BYTES,
    byteLength: dirtyCount * TRANSFORM_STRIDE_BYTES,
    instanceCount: dirtyCount,
    sequence: sliceSequence,
  });
  assert.equal(queueWrites.length, 2);
  assert.equal(queueWrites[1]!.dstOffset, dirtyStart * TRANSFORM_STRIDE_BYTES);
  assert.equal(queueWrites[1]!.dataOffset, dirtyStart * TRANSFORM_STRIDE_FLOATS);
  assert.equal(queueWrites[1]!.size, dirtyCount * TRANSFORM_STRIDE_FLOATS);
  assert.equal(ring.stats().bytesUploaded, (capacity + dirtyCount) * TRANSFORM_STRIDE_BYTES);
});

test("invalid capacities and dirty indices fail with range errors", () => {
  assert.throws(() => createSABTransformRing(0), RangeError);
  assert.throws(() => createSABTransformRing(1.5), RangeError);
  const ring = createSABTransformRing(2, { shared: false });
  const writer = ring.acquireWriteSlot();
  assert.throws(() => writer.markDirty(-1), RangeError);
  assert.throws(() => writer.markDirty(2), RangeError);
  assert.throws(() => writer.markDirtyRange(1, 2), RangeError);
});
