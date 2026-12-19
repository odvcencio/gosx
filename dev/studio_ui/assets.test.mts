import test from 'node:test';
import assert from 'node:assert/strict';
import { assetType, inspectDrop, LocalAssets } from './assets.mts';

const enc = new TextEncoder();
function glb(doc = { asset: { version: '2.0' }, scenes: [{}], nodes: [{}, {}], meshes: [{}], materials: [], animations: [{}] }) {
  const json = enc.encode(JSON.stringify(doc).padEnd(Math.ceil(JSON.stringify(doc).length / 4) * 4, ' '));
  const out = new Uint8Array(20 + json.length);
  const v = new DataView(out.buffer);
  out.set(enc.encode('glTF'));
  v.setUint32(4, 2, true); v.setUint32(8, out.length, true);
  v.setUint32(12, json.length, true); v.setUint32(16, 0x4e4f534a, true); out.set(json, 20);
  return out;
}
function ply(format = 'ascii', count = 3) {
  return enc.encode(`ply\nformat ${format === 'ascii' ? 'ascii' : 'binary_little_endian'} 1.0\nelement vertex ${count}\nproperty float x\nend_header\n`);
}
const png = new Uint8Array([137,80,78,71,13,10,26,10]);
const file = (name, data) => ({ name, size: data.length, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });

test('assetType classifies supported extensions case-insensitively', () => {
  assert.equal(assetType('model.GLB'), 'glb');
  assert.equal(assetType('cloud.ply'), 'splat');
  assert.equal(assetType('cloud.splat'), 'splat');
  assert.equal(assetType('x.webp'), 'texture');
  assert.equal(assetType('x.gltf'), 'gltf');
  assert.equal(assetType('x.mp3'), 'audio');
  assert.equal(assetType('x.exe'), 'unknown');
});

test('inspectDrop validates GLB and extracts structural counts', () => {
  assert.deepEqual(inspectDrop(glb(), 'scene.glb'), { kind: 'glb', version: '2.0', scenes: 1, nodes: 2, meshes: 1, materials: 0, animations: 1, name: 'scene.glb', bytes: glb().length });
  const broken = glb(); new DataView(broken.buffer).setUint32(8, broken.length + 4, true);
  assert.throws(() => inspectDrop(broken, 'scene.glb'));
  assert.throws(() => inspectDrop(glb({ asset: { version: '1.0' } }), 'scene.glb'));
});

test('inspectDrop validates PLY and image signatures against extensions', () => {
  assert.equal(inspectDrop(ply(), 'points.ply').vertices, 3);
  assert.equal(inspectDrop(new Uint8Array([...enc.encode('RIFF'), 0, 0, 0, 0, ...enc.encode('WEBP')]), 'x.webp').format, 'webp');
  assert.equal(inspectDrop(png, 'x.png').format, 'png');
  assert.throws(() => inspectDrop(png, 'x.jpg'));
  assert.throws(() => inspectDrop(enc.encode('not ply'), 'x.ply'));
  assert.throws(() => inspectDrop(png, 'x.gltf'));
});

test('inspectDrop validates compact binary SPLAT records', () => {
  const data = new Uint8Array(64);
  assert.equal(inspectDrop(data, 'points.splat').vertices, 2);
  assert.throws(() => inspectDrop(new Uint8Array(33), 'bad.splat'), /SPLAT/);
  const nonfinite = data.slice(); new DataView(nonfinite.buffer).setFloat32(0, Infinity, true);
  assert.throws(() => inspectDrop(nonfinite, 'bad.splat'), /nonfinite/);
});

test('LocalAssets revokes each imported object URL once', async t => {
  let created = 0, revoked = [];
  const oldCreate = URL.createObjectURL, oldRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => `blob:${++created}`;
  URL.revokeObjectURL = url => revoked.push(url);
  t.after(() => { URL.createObjectURL = oldCreate; URL.revokeObjectURL = oldRevoke; });
  const assets = new LocalAssets(20);
  await assert.rejects(assets.add(file('bad.png', enc.encode('bad'))));
  assert.equal(created, 0);
  const local = file('a.png', png);
  const a = await assets.add(local);
  assert.equal(assets.file(a.url), local);
  const b = await assets.add(file('b.png', png));
  assert.deepEqual(assets.list().map(x => x.url), [b.url, a.url]);
  assert.equal(assets.remove(a.url), true);
  assert.equal(assets.file(a.url), undefined);
  assert.equal(assets.file(b.url).name, 'b.png');
  assert.deepEqual(revoked, [a.url]);
  assets.dispose(); assets.dispose();
  assert.equal(assets.file(b.url), undefined);
  assert.deepEqual(revoked, [a.url, b.url]);
  await assert.rejects(assets.add(file('c.png', png)));
});

test('LocalAssets enforces budget across concurrent pending reads and disposal', async t => {
  let release, created = 0;
  const oldCreate = URL.createObjectURL, oldRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => `blob:${++created}`;
  URL.revokeObjectURL = () => {};
  t.after(() => { URL.createObjectURL = oldCreate; URL.revokeObjectURL = oldRevoke; });
  const assets = new LocalAssets(8);
  const delayed = { name: 'a.png', size: 8, arrayBuffer: () => new Promise(resolve => { release = () => resolve(png.buffer); }) };
  const pending = assets.add(delayed);
  await assert.rejects(assets.add(file('b.png', png)), RangeError);
  assets.dispose(); release();
  await assert.rejects(pending);
  assert.equal(created, 0);
  assert.deepEqual(assets.list(), []);
});
