import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureArrays, liveFixture, sceneKind, specFor, visualLimits } from './fixture.mts';
import { joints, liveWorld, makeRigMesh, makeSplatPLY, residentTiles, splatCamera, tileSegments, updateRigs, wantedTiles } from './scenes.mts';

test('the skinned figure is one valid mesh bound to an ordered hierarchy', () => {
  const mesh = makeRigMesh(), count = mesh.positions.length / 3;
  joints.forEach((joint, i) => assert.ok(joint.parent < i, joint.name));
  assert.ok(mesh.indices.every(i => i < count));
  assert.ok(mesh.joints.every(i => i < joints.length));
  for (let i = 0; i < count; i++) {
    const sum = mesh.weights.subarray(i * 4, i * 4 + 4).reduce((a, b) => a + b);
    assert.ok(Math.abs(sum - 1) < 1e-6);
  }
  // Counterclockwise from outside: the enclosed volume is positive.
  let volume = 0;
  const p = (i: number) => mesh.positions.subarray(mesh.indices[i] * 3, mesh.indices[i] * 3 + 3);
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const [a, b, c] = [p(i), p(i + 1), p(i + 2)];
    volume += a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  assert.ok(volume > 0);
});

test('every figure has its own pose and a pose depends only on the frame', () => {
  const { rig } = liveFixture(specFor('500-skinned-rigs')), size = joints.length * 4;
  const first = rig.rotations.slice();
  assert.notDeepEqual(first.subarray(0, size), first.subarray(size, size * 2));
  assert.strictEqual(rig.update(15), rig.rotations);
  assert.notDeepEqual(rig.rotations, first);
  for (let i = 0; i < size; i += 4) assert.ok(Math.abs(Math.hypot(...rig.rotations.subarray(i, i + 4)) - 1) < 1e-6);
  assert.deepEqual(rig.update(0), first);
  assert.throws(() => updateRigs(2, 0, new Float32Array(4)), RangeError);
});

test('the streamed world keeps a fixed number of tiles while the camera moves', () => {
  const world = liveWorld(), live = new Set<string>();
  let added = 0, removed = 0;
  const step = (frame: number) => world.sync(frame, tile => {
    assert.ok(!live.has(tile.key));
    assert.equal(tile.positions.length, (tileSegments + 1) ** 2 * 3);
    live.add(tile.key);
    added++;
  }, key => { assert.ok(live.delete(key)); removed++; });
  assert.equal(step(0), true);
  assert.equal(added, residentTiles);
  assert.equal(step(0), false);
  for (let frame = 1; frame < 240; frame++) {
    step(frame);
    assert.equal(live.size, residentTiles);
  }
  assert.ok(removed > 100);
  assert.equal(added - removed, residentTiles);
  assert.deepEqual([...live].sort(), wantedTiles(239).map(([x, z]) => x + ':' + z).sort());
});

test('the splat file is a complete deterministic PLY', () => {
  const file = makeSplatPLY(100), text = new TextDecoder('latin1').decode(file), end = text.indexOf('end_header\n') + 11;
  assert.match(text, /^ply\nformat binary_little_endian 1\.0\nelement vertex 100\n/);
  assert.equal(file.length - end, 100 * 14 * 4);
  assert.deepEqual(makeSplatPLY(100), file);
  const view = new DataView(file.buffer, end);
  for (let o = 0; o < file.length - end; o += 4) assert.ok(Number.isFinite(view.getFloat32(o, true)));
  assert.throws(() => makeSplatPLY(0), RangeError);
  assert.ok(Math.abs(Math.hypot(splatCamera(30).x, splatCamera(30).z) - 18) < 1e-9);
});

test('a fixture hash covers the data of each new scene', () => {
  for (const [id, extra] of [['500-skinned-rigs', 7], ['100k-splats', 1], ['streamed-world', 1], ['fast-camera', 0]] as const) {
    const spec = specFor(id);
    assert.equal(fixtureArrays(spec).length, 4 + extra, id);
  }
  assert.equal(sceneKind(specFor('fast-camera')), 'base');
  assert.equal(sceneKind(specFor('post-bloom-aces')), 'post');
  // Only scenes whose filters belong to the engine may differ visibly.
  assert.equal(visualLimits(specFor('500-skinned-rigs')).name, 'exact');
  assert.equal(visualLimits(specFor('fast-camera')).mae, 1.5);
  assert.equal(visualLimits(specFor('1m-splats')).name, 'similar');
});
