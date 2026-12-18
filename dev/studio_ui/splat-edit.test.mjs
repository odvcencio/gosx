import test from 'node:test';
import assert from 'node:assert/strict';
import { readGeometry } from './geometry.mjs';
import { selectSplats, editSplats, encodePLY } from './splat-edit.mjs';

const mesh = { mode: 'points', positions: new Float32Array([0, 1, 2, 3, 4, 5, -1, 0, 1]), colors: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), bounds: { min: [-1, 0, 1], max: [3, 4, 5] } };

test('selection is inclusive world-space AABB and returns indices', () => {
  assert.deepEqual([...selectSplats(mesh, { min: [0, 1, 2], max: [3, 4, 5] })], [0, 1]);
});

test('edits change color and position independently and recompute bounds', () => {
  const changed = editSplats(mesh, [1], { color: '#804020', offset: [1, -1, 2] });
  assert.deepEqual([...changed.colors.slice(3, 6)], [128 / 255, 64 / 255, 32 / 255].map(Math.fround));
  assert.deepEqual([...changed.positions.slice(3, 6)], [4, 3, 7]);
  assert.deepEqual(changed.bounds, { min: [-1, 0, 1], max: [4, 3, 7] });
  assert.deepEqual([...mesh.positions], [0, 1, 2, 3, 4, 5, -1, 0, 1]);
  assert.deepEqual([...mesh.colors], [1, 0, 0, 0, 1, 0, 0, 0, 1]);
});

test('hide removes selected points and all-hidden is rejected', () => {
  const hidden = editSplats(mesh, [1], { hide: true });
  assert.deepEqual([...hidden.positions], [0, 1, 2, -1, 0, 1]);
  assert.deepEqual(hidden.bounds, { min: [-1, 0, 1], max: [0, 1, 2] });
  assert.throws(() => editSplats(mesh, [0, 1, 2], { hide: true }), /no vertices/);
});

test('binary PLY export decodes through geometry loader', () => {
  const bytes = encodePLY(mesh);
  const decoded = readGeometry(bytes, 'edited.ply');
  assert.equal(decoded.mode, 'points');
  assert.deepEqual([...decoded.positions], [...mesh.positions]);
  assert.deepEqual([...decoded.colors], [...mesh.colors]);
  assert.match(new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(10))), /^ply$/);
  assert.throws(() => encodePLY({ ...mesh, mode: 'triangles' }), /point-only/);
  assert.throws(() => encodePLY({ mode: 'points', positions: new Float32Array(), colors: null }), /no vertices/);
});
