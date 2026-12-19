import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSplatManifest, selectSplatPages, decodeSplatPage, STREAM_SPLAT_BYTES, type SplatStreamManifest } from '../runtime/scene3d/splat-stream.ts';

type RawPage = { id: number; offset: number; count: number; min: [number, number, number]; max: [number, number, number]; shScale: number; children: number[] | null };
const manifest = (): { version: number; count: number; pages: RawPage[] | null } => ({ version: 1, count: 2, pages: [
  { id: 0, offset: 0, count: 1, min: [-2,-2,-2], max: [2,2,2], shScale: 0, children: [1] },
  { id: 1, offset: 48, count: 1, min: [-1,-1,-1], max: [1,1,1], shScale: 0.5, children: [] },
] });

test('manifest validation normalizes Go nulls and rejects malformed layout, bounds, and children', () => {
  assert.equal(validateSplatManifest(manifest()).pages.length, 2);
  assert.deepEqual(validateSplatManifest({ version: 1, count: 0, pages: null }).pages, []);
  const nullChildren = manifest(); nullChildren.pages![1]!.children = null;
  assert.deepEqual(validateSplatManifest(nullChildren).pages[1]!.children, []);
  const invalid: Array<(m: ReturnType<typeof manifest>) => void> = [
    m => { m.pages![0]!.offset++; }, m => { m.pages![1]!.id++; }, m => { m.pages![0]!.min[0] = NaN; },
    m => { m.pages![0]!.min[0] = 3.5e38; }, m => { m.pages![0]!.children = [0]; }, m => { m.pages![0]!.children = [9]; },
    m => { m.count++; }, m => { m.pages = null; },
  ];
  for (const mutate of invalid) { const m = manifest(); mutate(m); assert.throws(() => validateSplatManifest(m), /invalid splat stream manifest/); }
  assert.throws(() => validateSplatManifest({ version: 1, count: 1, pages: [null] }), /invalid splat stream manifest/);
});

test('selection uses byte limits, visibility, threshold, and deterministic best-first heap', () => {
  const m: SplatStreamManifest = validateSplatManifest(manifest());
  assert.equal(STREAM_SPLAT_BYTES, 256);
  assert.deepEqual(selectSplatPages(m, [0,0,0], STREAM_SPLAT_BYTES-1, 100, 0), []);
  assert.deepEqual(selectSplatPages(m, [0,0,0], 2*STREAM_SPLAT_BYTES, 100, 0), [0,1]);
  assert.deepEqual(selectSplatPages(m, [0,0,5], 2*STREAM_SPLAT_BYTES, 100, 1000), [0]);
  assert.deepEqual(selectSplatPages(m, [0,0,0], 2*STREAM_SPLAT_BYTES, 100, 0, () => false), []);
});

test('decoder maps XYZW wire rotation to normalized WXYZ and keeps SH channel data', () => {
  const b = new ArrayBuffer(48), v = new DataView(b);
  [1,2,3, .5, .6, .7].forEach((x, i) => v.setFloat32(i*4, x, true));
  v.setInt8(24, 64); v.setInt8(25, 0); v.setInt8(26, 0); v.setInt8(27, 64);
  v.setUint8(28,255);v.setUint8(29,128);v.setUint8(30,0);v.setUint8(31,64);v.setUint32(32,0x12345678,true);v.setInt8(36,-2);v.setInt8(37,3);
  const page = validateSplatManifest(manifest()).pages[1]!;
  const cloud = decodeSplatPage(page, b);
  assert.deepEqual([...cloud.positions],[1,2,3]); assert.ok(Math.abs(cloud.scales[0]!-0.5)<1e-6);
  assert.ok(Math.abs(cloud.quats[0]!-Math.SQRT1_2)<1e-6); assert.ok(Math.abs(cloud.quats[1]!-Math.SQRT1_2)<1e-6);
  assert.equal(cloud.segments[0],0x12345678); assert.equal(cloud.sh[0],-1); assert.equal(cloud.shRest, cloud.sh); assert.equal(cloud.shBands,1);
  assert.deepEqual([...cloud.colors],[1,Math.fround(128/255),0]); assert.ok(Math.abs(cloud.opacities[0]!-64/255)<1e-6);
  assert.throws(() => decodeSplatPage(page, new ArrayBuffer(1)), /invalid splat page bytes/);
  v.setInt8(24,0); v.setInt8(27,0); assert.throws(() => decodeSplatPage(page,b), /invalid splat rotation/);
  v.setInt8(24,64); v.setInt8(27,64); v.setFloat32(0, Infinity, true); assert.throws(() => decodeSplatPage(page,b), /invalid splat record/);
});
