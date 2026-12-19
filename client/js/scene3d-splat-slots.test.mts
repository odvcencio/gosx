import test from 'node:test';
import assert from 'node:assert/strict';
import { splatStreamLimits, type StreamBudget } from '../runtime/scene3d/splat-slots.ts';
import type { SplatStreamManifest } from '../runtime/scene3d/splat-stream.ts';

const manifest = (counts: number[]): SplatStreamManifest => ({ version: 1, count: counts.reduce((a, b) => a + b, 0), pages: counts.map((count, id) => ({ id, offset: counts.slice(0, id).reduce((a, b) => a + b, 0) * 48, count, min: [0, 0, 0], max: [1, 1, 1], shScale: 0, children: [] })) });

test('splat stream limits resolve defaults and allocate equal max-page slots', () => {
  const m = splatStreamLimits(manifest([10, 4, 8]), undefined, 1 << 20, true, false);
  assert.deepEqual(m, { capacity: 30, slotSize: 10, slots: 3, bytesPerSlot: 2560, maxResidentBytes: 128 << 20, maxUploadBytesPerFrame: 4 << 20, maxConcurrentLoads: 4, maxRequestsPerFrame: 8, uploadBytesPerPoint: 112 });
  assert.equal(splatStreamLimits(manifest([]), undefined, 0, false, false).capacity, 0);
});

test('device bounds, custom budgets, relight and hard caps are enforced', () => {
  const limits = splatStreamLimits(manifest([100, 50, 10]), { maxResidentBytes: 51200, maxUploadBytesPerFrame: 100000, maxConcurrentLoads: 100, maxRequestsPerFrame: 500 }, 12800, true, true);
  assert.equal(limits.bytesPerSlot, 32000);
  assert.equal(limits.slots, 1);
  assert.equal(limits.capacity, 100);
  assert.equal(limits.maxUploadBytesPerFrame, 51200);
  assert.equal(limits.maxConcurrentLoads, 64);
  assert.equal(limits.maxRequestsPerFrame, 256);
  assert.equal(splatStreamLimits(manifest([2]), undefined, 128, false, false).uploadBytesPerPoint, 64);
});

test('rejects pages that cannot fit memory or upload and invalid configurations', () => {
  assert.throws(() => splatStreamLimits(manifest([100]), { maxResidentBytes: 1 }, 100000, false, false));
  assert.throws(() => splatStreamLimits(manifest([100]), { maxUploadBytesPerFrame: 1 }, 100000, true, false));
  assert.throws(() => splatStreamLimits(manifest([1]), undefined, 63, false, false));
  assert.throws(() => splatStreamLimits(manifest([1]), { maxResidentBytes: -1 }, 1000, false, false));
  assert.throws(() => splatStreamLimits(manifest([65537]), undefined, 10000000, false, false));
});
