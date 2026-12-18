import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFrames, geometricMean, summarize, temporalError } from './measure.mjs';

test('summarize uses nearest-rank percentiles and original units', () => {
  assert.deepEqual(summarize([4, 1, 3, 2]), {
    count: 4, min: 1, mean: 2.5, p50: 2, p95: 4, p99: 4, max: 4,
  });
  assert.equal(summarize([]), null);
  assert.throws(() => summarize([1, Infinity]), /finite/);
  assert.throws(() => summarize([-1]), /non-negative/);
});

test('compareFrames handles exact and differing RGBA readbacks', () => {
  const exact = new Uint8Array([10, 20, 30, 255, 10, 20, 30, 0]);
  assert.deepEqual(compareFrames(exact, exact.slice(), 2, 1), {
    mae: 0, rmse: 0, psnr: null, changed: 0, maxError: 0,
    coverageA: 0, coverageB: 0, ssim: 1,
  });
  const other = new Uint8Array([10, 20, 30, 255, 20, 20, 30, 255]);
  const result = compareFrames(exact, other, 2, 1);
  assert.equal(result.mae, 10 / 6);
  assert.equal(result.rmse, Math.sqrt(100 / 6));
  assert.equal(result.changed, 1);
  assert.equal(result.maxError, 10);
  assert.equal(result.coverageA, 0);
  assert.equal(result.coverageB, 1);
  assert.ok(result.psnr > 0);
});

test('compareFrames rejects mismatched buffers and invalid dimensions', () => {
  assert.throws(() => compareFrames(new Uint8Array(3), new Uint8Array(4), 1, 1), /Uint8Array/);
  assert.throws(() => compareFrames(new Uint8Array(4), new Uint8Array(4), 0, 1), /dimensions/);
});

test('temporalError measures signed temporal-difference mismatch', () => {
  const frame = (v) => new Uint8Array([v, v, v, 255]);
  assert.equal(temporalError([frame(0), frame(10)], [frame(0), frame(12)], 1, 1), 2);
  assert.throws(() => temporalError([frame(0)], [frame(0)], 1, 1), /at least two/);
  assert.throws(() => temporalError([frame(0), new Uint8Array(3)], [frame(0), frame(1)], 1, 1), /Uint8Array/);
});

test('geometricMean accepts only positive finite ratios', () => {
  assert.equal(geometricMean([1, 4]), 2);
  assert.equal(geometricMean([]), null);
  assert.throws(() => geometricMean([0.5, 0]), /positive/);
  assert.throws(() => geometricMean([NaN]), /finite/);
});
