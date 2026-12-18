import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualTexture } from '../runtime/scene3d/virtual-texture.ts';

function device() {
  const writes: any[] = [];
  return { writes, limits: { maxTextureDimension2D: 4096, maxTextureArrayLayers: 8 }, queue: { writeTexture(...args: any[]) { args[1] = args[1].slice(); writes.push(args); } }, createTexture(desc: any) { return { desc, createView() { return this; }, destroy() {} }; } };
}
const bytes = (n: number) => new Uint8Array(n * n * 4);

test('allocates within byte limit and pins coarse root', async () => {
  const d = device(), cacheBytes = 6000;
  const vt = createVirtualTexture(d, { size: 64, tileSize: 16, cacheBytes, load: async () => bytes(16) });
  await vt.idle();
  assert.ok(vt.stats().bytes <= cacheBytes);
  assert.equal(vt.stats().resident, 1);
  vt.destroy();
  assert.throws(() => createVirtualTexture(d, { size: 64, tileSize: 16, cacheBytes: 1, load: async () => bytes(16) }), RangeError);
});

test('feedback is coalesced and ancestor fallback retains coarse residency during eviction', async () => {
  const calls: string[] = [], d = device();
  const vt = createVirtualTexture(d, { size: 64, tileSize: 16, cacheBytes: 5000, load: async (m, x, y) => { calls.push(`${m}:${x}:${y}`); return bytes(16); }, maxInFlight: 1 });
  await vt.idle();
  vt.feedback(new Uint32Array([(0 << 24) | (0 << 12) | 0, (0 << 24) | (0 << 12) | 0]));
  await vt.idle();
  assert.equal(calls.filter(x => x === '0:0:0').length, 1);
  assert.ok(vt.stats().resident >= 1);
  assert.ok(d.writes.some(w => w[0].texture === vt.pageTable));
  vt.destroy();
});

test('failed pages retry; aborted/disposed loads never upload', async () => {
  const d = device(); let count = 0;
  const vt = createVirtualTexture(d, { size: 32, tileSize: 16, cacheBytes: 5000, load: async (m, x, y, signal) => { count++; if (count === 1) throw Error('retry'); await Promise.resolve(); if (signal.aborted) throw Error('abort'); return bytes(16); } });
  await vt.idle();
  vt.feedback(new Uint32Array([0])); await vt.idle();
  assert.ok(count >= 2);
  vt.destroy();
  const before = d.writes.length;
  assert.equal(vt.stats().inFlight, 0);
  assert.equal(d.writes.length, before);
});

test('destroy aborts outstanding requests and suppresses late uploads', async () => {
  const d = device(); let finish!: (v: Uint8Array) => void, signal!: AbortSignal;
  const vt = createVirtualTexture(d, { size: 16, tileSize: 16, cacheBytes: 5000, load: async (_m, _x, _y, s) => { signal = s; return new Promise(resolve => { finish = resolve; }); } });
  vt.destroy();
  assert.equal(signal.aborted, true);
  finish(bytes(16)); await Promise.resolve(); await Promise.resolve();
  assert.equal(d.writes.length, 0);
});

test('recycles a physical layer only after invalidating the old page', async () => {
  const d = device(), vt = createVirtualTexture(d, { size: 64, tileSize: 16, cacheBytes: 2132, load: async () => bytes(16) });
  vt.feedback(new Uint32Array([0]));
  await vt.idle();
  assert.equal(vt.stats().resident, 2);
  assert.equal(vt.stats().tableBytes, 84);
  const [root, page] = d.writes.filter(([dst]) => dst.texture === vt.tiles);
  assert.notEqual(root[0].origin[2], page[0].origin[2]);
  d.writes.length = 0;
  vt.feedback(new Uint32Array([0xffffffff, 0x01000002, 1]));
  await vt.idle();
  assert.equal(vt.stats().evictions, 1);
  assert.equal(d.writes.length, 3);
  const [[old, value], [reuse], [next, entry]] = d.writes;
  assert.equal(old.texture, vt.pageTable);
  assert.deepEqual(old.origin, [0, 0, 0]);
  assert.equal(value[0], 0);
  assert.equal(reuse.origin[2], page[0].origin[2]);
  assert.deepEqual(next.origin, [1, 0, 0]);
  assert.equal(entry[0], reuse.origin[2] + 1);
  vt.destroy();
});

test('rejects incomplete grids, out-of-range dimensions and partial RGBA tiles', async () => {
  const d = device(), bad = { size: 48, tileSize: 16, cacheBytes: 4096, load: async () => bytes(4) };
  for (const size of [48, 63, 131072, 16.5, Infinity]) {
    assert.throws(() => createVirtualTexture(d, { ...bad, size }), RangeError);
  }
  const vt = createVirtualTexture(d, { ...bad, size: 64 });
  await vt.idle();
  assert.equal(vt.stats().failed, 1);
  assert.equal(vt.stats().resident, 0);
  assert.equal(d.writes.length, 0);
  vt.destroy();
});

test('bounded flight count drains asynchronously and cancels superseded pages', async () => {
  const d = device(), calls: number[] = [];
  const vt = createVirtualTexture(d, {
    size: 64, tileSize: 16, cacheBytes: 4200, maxInFlight: 1,
    load: async (level, x, _y, signal) => {
      if (!level) calls.push(x);
      if (!level && x === 1) return new Promise<Uint8Array>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(Error('stale'))));
      return bytes(16);
    },
  });
  await vt.idle();
  vt.feedback(new Uint32Array([1, 0]));
  assert.equal(vt.stats().inFlight, 1);
  vt.feedback(new Uint32Array([2, 3]));
  await vt.idle();
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(vt.stats().resident, 4);
  assert.equal(vt.stats().failed, 0);
  vt.destroy();
});
