import test from 'node:test';
import assert from 'node:assert/strict';
import { SplatSegments } from '../runtime/scene3d/splat-segments.ts';
import type { ParsedSplatCloud } from '../runtime/scene3d/splat-ply.ts';

const cloud: ParsedSplatCloud = {
  count: 2, positions: new Float32Array([1, 2, 3, 4, 5, 6]), scales: new Float32Array(6),
  quats: new Float32Array(8), colors: new Float32Array([0.2, 0.4, 0.6, 0.8, 0.5, 0.25]),
  opacities: new Float32Array([0.7, 0.3]), shRest: new Float32Array([1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6]),
  shBands: 1, center: [0, 0, 0], radius: 1,
};

test('segment edits apply tint, opacity and visibility without mutating source or geometry', () => {
  const edits = new SplatSegments();
  edits.set(7, { tint: [0.5, 1, 0.25], opacity: 0.4 });
  edits.set(8, { visible: false });
  const result = edits.apply(cloud, new Uint32Array([7, 8]));
  assert.notEqual(result, cloud);
  assert.equal(result.positions, cloud.positions);
  assert.equal(result.scales, cloud.scales);
  assert.equal(result.quats, cloud.quats);
  assert.notEqual(result.colors, cloud.colors);
  assert.deepEqual(Array.from(result.colors), [0.1, 0.4, 0.15, 0.8, 0.5, 0.25].map(Math.fround));
  assert.deepEqual(Array.from(result.opacities), [0.4, 0].map(Math.fround));
  assert.deepEqual(Array.from(result.shRest!), [0.5, 0.5, 0.5, 2, 2, 2, 0.75, 0.75, 0.75, 4, 4, 4, 5, 5, 5, 6, 6, 6]);
  assert.deepEqual(Array.from(cloud.colors), [0.2, 0.4, 0.6, 0.8, 0.5, 0.25].map(Math.fround));
  assert.deepEqual(Array.from(cloud.shRest!), [1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6]);
});

test('repeated apply starts from source and snapshot round trips are stable and detached', () => {
  const edits = new SplatSegments();
  edits.set(9, { tint: [0.5, 0.25, 1], visible: true });
  const first = edits.apply(cloud, new Uint32Array([9, 0]));
  assert.deepEqual(Array.from(first.colors), [0.1, 0.1, 0.6, 0.8, 0.5, 0.25].map(Math.fround));
  assert.deepEqual(Array.from(edits.apply(cloud, new Uint32Array([9, 0])).colors), Array.from(first.colors));
  const snapshot = edits.snapshot();
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), [{ segmentId: 9, edit: { visible: true, tint: [0.5, 0.25, 1] } }]);
  const restored = new SplatSegments();
  restored.restore(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(restored.snapshot(), snapshot);
  restored.clear(9);
  assert.deepEqual(edits.snapshot(), snapshot);
  restored.clearAll();
  assert.deepEqual(restored.snapshot(), []);
});

test('validates edits and matching decoded segment IDs', () => {
  const edits = new SplatSegments();
  assert.throws(() => edits.set(-1, {}), RangeError);
  assert.throws(() => edits.set(1, { opacity: Number.NaN }), RangeError);
  assert.throws(() => edits.set(1, { tint: [1, 2, 0] }), RangeError);
  assert.throws(() => edits.apply(cloud, new Uint32Array([1])), RangeError);
  assert.equal(edits.apply(cloud, new Uint32Array([1, 2])), cloud);
});
