import test from 'node:test';
import assert from 'node:assert/strict';
import { splatStreamView } from '../runtime/scene3d/splat-frustum.ts';
import { splatStreamLimits } from '../runtime/scene3d/splat-slots.ts';
import { selectSplatPages, type SplatStreamManifest, type SplatStreamPage } from '../runtime/scene3d/splat-stream.ts';

const POINTS = 10_000_000;
const PAGE_POINTS = 4096;
const pageCount = Math.ceil(POINTS / PAGE_POINTS);
const pages: SplatStreamPage[] = Array.from({ length: pageCount }, (_, id) => {
  const x = (id % 100) * 0.02 - 1;
  return {
    id, offset: Math.min(id * PAGE_POINTS, POINTS) * 48,
    count: Math.min(PAGE_POINTS, POINTS - id * PAGE_POINTS),
    min: [x, -0.01, -5] as [number, number, number],
    max: [x + 0.01, 0.01, -4.99] as [number, number, number],
    shScale: 0, children: id === 0 ? [1, 2] : id < pageCount ? [id * 2 + 1, id * 2 + 2].filter((child) => child < pageCount) : [],
  };
});
const manifest: SplatStreamManifest = { version: 1, count: POINTS, pages };
const identity = (): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

test('ten-million point hierarchy respects page, byte, and tiny-buffer residency bounds', () => {
  assert.equal(pages.reduce((sum, page) => sum + page.count, 0), POINTS);
  assert.equal(pages.at(-1)?.count, POINTS - (pageCount - 1) * PAGE_POINTS);
  for (const [webgpu, relight] of [[false, false], [true, true]] as const) {
    const limits = splatStreamLimits(manifest, undefined, 8 * 1024 * 1024, webgpu, relight);
    const ids = selectSplatPages(manifest, [0, 0, 0], limits.slots * limits.bytesPerSlot, 1200, 0, undefined, limits.slots);
    assert.ok(ids.length <= limits.slots);
    assert.ok(ids.length <= pageCount);
    const residentPoints = ids.reduce((sum, id) => sum + pages[id]!.count, 0);
    assert.ok(residentPoints <= limits.capacity);
    assert.ok(residentPoints * (256 + (webgpu && relight ? 64 : 0)) <= limits.maxResidentBytes);
    assert.equal(limits.uploadBytesPerPoint, webgpu ? 112 : 64);
    for (const id of ids) assert.ok(pages[id]!.count * limits.uploadBytesPerPoint <= limits.maxUploadBytesPerFrame);
    // Refinement spans multiple frames. The first page still has to fit in one frame.
    assert.throws(() => splatStreamLimits(manifest, {
      maxUploadBytesPerFrame: limits.uploadBytesPerPoint * PAGE_POINTS - 1,
    }, 8 * 1024 * 1024, webgpu, relight));
  }
  assert.deepEqual(selectSplatPages(manifest, [0, 0, 0], 1, 100, 0), []);
  assert.throws(() => splatStreamLimits(manifest, undefined, 64, true, true));
});

test('stable camera inputs retain deterministic bounded selections while camera motion changes priority', () => {
  const camera: [number, number, number] = [0, 0, 0];
  const first = selectSplatPages(manifest, camera, 256 * PAGE_POINTS * 12, 1000, 0, undefined, 12);
  const stable = selectSplatPages(manifest, camera, 256 * PAGE_POINTS * 12, 1000, 0, undefined, 12);
  assert.deepEqual(stable, first);
  assert.ok(first.length <= 12);
  const moved = selectSplatPages(manifest, [0.8, 0, 0], 256 * PAGE_POINTS * 12, 1000, 0, undefined, 12);
  assert.ok(moved.length <= 12);
  assert.notDeepEqual(moved, first);
  const culled = selectSplatPages(manifest, camera, 256 * PAGE_POINTS * 20, 1000, 100, undefined, 20);
  assert.deepEqual(culled, [0]);
});

test('stream view updates visibility with camera matrices and culls outside frustum', () => {
  const model = identity();
  const view = identity();
  const projection = identity();
  const initial = splatStreamView(model, 'y', view, projection, 800);
  const inView: SplatStreamPage = { ...pages[0]!, min: [-0.1, -0.1, -0.5], max: [0.1, 0.1, 0.5] };
  const outside: SplatStreamPage = { ...inView, min: [4, 0, -0.5], max: [5, 0.1, 0.5] };
  assert.equal(initial.visible(inView), true);
  assert.equal(initial.visible(outside), false);
  view[12] = projection[12] = -4;
  const moved = splatStreamView(model, 'y', view, projection, 800);
  assert.equal(moved.visible(outside), true);
  assert.notEqual(moved.eye[0], initial.eye[0]);
});
