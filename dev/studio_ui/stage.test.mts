import test from 'node:test';
import assert from 'node:assert/strict';
import { createKnotGeometry, fitCamera } from './stage.mts';

test('trefoil tube has wrapped seam, valid triangles, and unit normals', () => {
  const longitudinal = 24, radial = 12;
  const mesh = createKnotGeometry(longitudinal, radial);
  assert.equal(mesh.positions.length, (longitudinal + 1) * (radial + 1) * 3);
  assert.equal(mesh.normals.length, mesh.positions.length);
  assert.equal(mesh.indices.length, longitudinal * radial * 6);
  assert.ok(mesh.indices.every(index => index < mesh.positions.length / 3));
  for (let i = 0; i < mesh.normals.length; i += 3) {
    assert.ok(Math.abs(Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]) - 1) < 1e-5);
  }
  assert.deepEqual([...mesh.positions.slice(0, 3)], [...mesh.positions.slice(longitudinal * (radial + 1) * 3, longitudinal * (radial + 1) * 3 + 3)]);
  assert.deepEqual([...mesh.normals.slice(0, 3)], [...mesh.normals.slice(longitudinal * (radial + 1) * 3, longitudinal * (radial + 1) * 3 + 3)]);
  for (let i = 0; i < mesh.indices.length; i += 3) assert.equal(mesh.indices.slice(i, i + 3).length, 3);
});

test('camera fitting centers bounds and uses a stable perspective distance', () => {
  const camera = fitCamera({ min: [-2, 1, -4], max: [6, 5, 2] }, 2);
  assert.deepEqual(camera.center, [2, 3, -1]);
  assert.equal(camera.radius, 4);
  assert.ok(camera.distance > camera.radius);
  assert.equal(camera.aspect, 2);
  assert.equal(fitCamera({ min: [0, 0, 0], max: [0, 0, 0] }).radius, 0.0001);
});
