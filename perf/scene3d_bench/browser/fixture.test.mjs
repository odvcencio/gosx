import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture, specFor, workloads } from './fixture.mjs';

test('prescribed workload specs', () => {
  assert.deepEqual(workloads.map(({ id, count, lightCount, shadowCount }) => [id, count, lightCount, shadowCount]), [
    ['cold-start-first-frame', 1, 0, 0], ['1k-unique-meshes', 1_000, 0, 0],
    ['10k-unique-meshes', 10_000, 0, 0], ['100k-instances', 100_000, 0, 0],
    ['1m-instances', 1_000_000, 0, 0], ['10k-animated-objects', 10_000, 0, 0],
    ['dense-pbr', 2_500, 0, 0], ['1k-lights', 256, 1_000, 0],
    ['100-shadow-lights', 256, 100, 100], ['fast-camera', 1_000, 0, 0],
  ]);
  assert.deepEqual(specFor('fast-camera', 800, 600, 'webgl2'), {
    id: 'fast-camera', kind: 'camera', count: 1_000, lightCount: 0, shadowCount: 0,
    width: 800, height: 600, backend: 'webgl2',
  });
  assert.throws(() => specFor('missing'), RangeError);
  assert.throws(() => specFor('fast-camera', 0, 600), RangeError);
});

test('fixtures are deterministic typed arrays and stay within a compact grid', () => {
  const spec = specFor('1k-lights', 1280, 720);
  const a = makeFixture(spec);
  const b = makeFixture(spec);
  for (const key of ['positions', 'lights', 'sizes', 'colors']) {
    assert.deepEqual(a[key], b[key]);
  }
  assert.ok(a.positions instanceof Float32Array);
  assert.ok(a.lights instanceof Float32Array);
  assert.ok(a.sizes instanceof Float32Array);
  assert.ok(a.colors instanceof Uint32Array);
  assert.equal(a.colors.length, 256);
  assert.equal(a.lights.length, 3_000);
  assert.equal(a.lights[2], 1.5);
  assert.ok([...a.sizes].every((size) => size > 0));
  assert.ok([...a.colors].every((color) => color <= 0xffffff));
  assert.throws(() => makeFixture({ ...spec, count: -1 }), RangeError);
  assert.throws(() => makeFixture({ ...spec, lightCount: 1.2 }), RangeError);
  assert.throws(() => makeFixture({ ...spec, width: Infinity }), RangeError);
});
