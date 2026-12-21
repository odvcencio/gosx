import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { packSplatSHDense } from '../runtime/scene3d/splat-wgpu.ts';
import { SPLAT_SORT_KEYS_F16_WGSL } from '../runtime/scene3d/splat-sort-wgsl.ts';
import { cullSplatSortKeysWGSL, selectSplatWGSL } from '../runtime/scene3d/splat-wgsl.ts';

const wgpuSource = await readFile(new URL('../runtime/scene3d/splat-wgpu.ts', import.meta.url), 'utf8');

test('packed-f16 sort culling unpacks the exact eight-word record stride', () => {
  const code = cullSplatSortKeysWGSL(SPLAT_SORT_KEYS_F16_WGSL);
  assert.match(code, /let base = record \* 8u/);
  assert.match(code, /unpack2x16float\(splats\[record \* 8u \+ 2u\]\)/);
  assert.match(code, /unpack2x16float\(splats\[record \* 8u \+ 3u\]\)\.x/);
  assert.match(code, /atomicAdd\(&visibleCount, 1u\)/);
  assert.doesNotMatch(code, /splats\[record \* 4u \+ 1u\]\.xyz/);
});

test('sort cache includes rolled view basis, projection, focal lengths, and viewport', () => {
  assert.match(wgpuSource, /lastSortKey = new Float32Array\(36\)/);
  assert.match(wgpuSource, /keyParams\.set\(view as ArrayLike<number>, 4\)/);
  assert.match(wgpuSource, /keyParams\.set\(viewProj as ArrayLike<number>, 20\)/);
  assert.match(wgpuSource, /keyParams\[36\].*camera\.focal\[0\]/);
  assert.match(wgpuSource, /keyParams\[38\].*camera\.viewport\[0\]/);
  assert.match(wgpuSource, /for \(let i = 0; i < lastSortKey\.length; i\+\+\)/);

  const identity = new Float32Array(16);
  identity[0] = identity[5] = identity[10] = identity[15] = 1;
  const rolled = identity.slice();
  const angle = Math.PI / 4;
  rolled[0] = Math.cos(angle); rolled[1] = Math.sin(angle);
  rolled[4] = -Math.sin(angle); rolled[5] = Math.cos(angle);
  assert.equal(identity[2], rolled[2]);
  assert.equal(identity[6], rolled[6]);
  assert.notDeepEqual(Array.from(identity), Array.from(rolled));
});

test('visible telemetry is GPU counted and read asynchronously outside the sort hot path', () => {
  const prepare = wgpuSource.slice(wgpuSource.indexOf('    prepareFrame('), wgpuSource.indexOf('    render('));
  assert.match(wgpuSource, /visibleReadbacks = Array\.from\(\{ length: 2 \}/);
  assert.match(wgpuSource, /mapAsync\(/);
  assert.match(prepare, /copyBufferToBuffer\(visibleCountBuffer/);
  assert.doesNotMatch(prepare, /computeCullTelemetry\(/);
  assert.match(wgpuSource, /getCullStats\(options: \{ synchronous\?: boolean \}/);
  assert.match(wgpuSource, /if \(options\.synchronous && latestCullInput\)/);
});

test('dense SH packing writes interleaved RGB coefficients without padding lanes', () => {
  const source = new Float32Array([
    10, 11, 12, // red coefficients
    20, 21, 22, // green coefficients
    30, 31, 32, // blue coefficients
  ]);
  assert.deepEqual(Array.from(packSplatSHDense(source, 1, 3, 3)), [
    10, 20, 30,
    11, 21, 31,
    12, 22, 32,
  ]);

  const gaussian = selectSplatWGSL();
  const surfel = selectSplatWGSL({ surfaceMode: 'surfel', packedF16: true });
  for (const code of [gaussian, surfel]) {
    assert.match(code, /shRest: array<f32>/);
    assert.match(code, /camera\.shBands \* \(camera\.shBands \+ 2u\) \* 3u/);
    assert.match(code, /baseIndex \+ i \* 3u/);
    assert.doesNotMatch(code, /shRest: array<vec4f>/);
  }
  assert.match(wgpuSource, /new Float32Array\(slotSize \* 9\)/);
  assert.match(wgpuSource, /start \* stride \* 12/);
});

