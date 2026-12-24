// The transform ring as an upload source: WebGPU counts writeBuffer offsets and
// sizes of a typed array in elements, and a publish that nothing read must not
// lose its updates.
import assert from "node:assert/strict";
import test from "node:test";
import { createSABTransformRing } from "../runtime/scene3d/sab-transform-ring.mts";

// A queue that copies the way WebGPU does.
function gpuMirror(capacity: number) {
  const bytes = new Uint8Array(capacity * 64);
  const queue = {
    writeBuffer(_buffer: unknown, dstOffset: number, data: Float32Array, dataOffset = 0, size = data.length - dataOffset): void {
      assert.ok(dataOffset + size <= data.length, `writeBuffer range ${dataOffset}+${size} exceeds ${data.length} elements`);
      bytes.set(new Uint8Array(data.buffer, data.byteOffset + dataOffset * 4, size * 4), dstOffset);
    },
  };
  return { queue, matrix: (i: number) => Array.from(new Float32Array(bytes.buffer, i * 64, 16)) };
}

const matrix = (seed: number) => Array.from({ length: 16 }, (_, i) => seed + i);

for (const shared of [true, false]) {
  test(`ring upload places a matrix at its own instance (shared=${shared})`, () => {
    const ring = createSABTransformRing(8, { shared });
    const gpu = gpuMirror(8);
    const writer = ring.acquireWriteSlot();
    writer.writeMat4(5, matrix(500));
    writer.publish();
    ring.uploadDirtyToGPU(gpu.queue, {});
    assert.deepEqual(gpu.matrix(5), matrix(500));
  });

  test(`publishes that were never read still reach the GPU (shared=${shared})`, () => {
    const ring = createSABTransformRing(8, { shared });
    const gpu = gpuMirror(8);
    for (const [index, seed] of [[1, 100], [6, 600], [3, 300], [4, 400]]) {
      const writer = ring.acquireWriteSlot();
      writer.writeMat4(index!, matrix(seed!));
      writer.publish();
    }
    ring.uploadDirtyToGPU(gpu.queue, {});
    for (const [index, seed] of [[1, 100], [6, 600], [3, 300], [4, 400]]) {
      assert.deepEqual(gpu.matrix(index!), matrix(seed!), `instance ${index}`);
    }
  });

  test(`a later upload keeps matrices written into other slots (shared=${shared})`, () => {
    const ring = createSABTransformRing(8, { shared });
    const gpu = gpuMirror(8);
    const publish = (entries: number[][]) => {
      const writer = ring.acquireWriteSlot();
      for (const [index, seed] of entries) writer.writeMat4(index!, matrix(seed!));
      writer.publish();
      ring.uploadDirtyToGPU(gpu.queue, {});
    };
    publish([[2, 200]]);
    // Instance 2 sits inside this range and must not be overwritten with zeros.
    publish([[1, 100], [3, 300]]);
    publish([[2, 201]]);
    publish([[0, 1], [4, 400]]);
    assert.deepEqual(gpu.matrix(1), matrix(100));
    assert.deepEqual(gpu.matrix(2), matrix(201));
    assert.deepEqual(gpu.matrix(3), matrix(300));
  });
}
