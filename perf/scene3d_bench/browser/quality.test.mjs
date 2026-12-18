import test from 'node:test';
import assert from 'node:assert/strict';
import { temporalQuality } from './quality.mjs';

const frame = (values, width = values.length) => {
  const data = new Uint8Array(width * 4);
  values.forEach((value, i) => {
    data[i * 4] = value;
    data[i * 4 + 1] = value;
    data[i * 4 + 2] = value;
    data[i * 4 + 3] = 255;
  });
  return data;
};
const sequence = (...frames) => frames.map((values) => frame(values));

test('exact matching frames have zero error and flicker', () => {
  const frames = sequence([0, 0, 0, 255], [0, 0, 255, 255]);
  const result = temporalQuality(frames, frames, 4, 1);
  assert.equal(result.flicker, 0);
  assert.equal(result.disocclusionLag, 0);
  assert.equal(result.edgePreservation, 1);
  assert.equal(result.psnr, Infinity);
});

test('shifted and stale images are detected by error and moving-region lag', () => {
  const reference = sequence([0, 0, 0, 255], [0, 0, 255, 255]);
  const shifted = sequence([0, 0, 255, 255], [0, 0, 255, 255]);
  assert.ok(temporalQuality(reference, shifted, 4, 1).psnr < Infinity);
  const stale = sequence([0, 0, 0, 255], [0, 0, 0, 255]);
  assert.ok(temporalQuality(reference, stale, 4, 1).disocclusionLag > 0);
});

test('blurred edges reduce edge preservation', () => {
  const reference = sequence([0, 0, 255, 255], [0, 0, 255, 255]);
  const blurred = sequence([64, 64, 191, 191], [64, 64, 191, 191]);
  assert.ok(temporalQuality(reference, blurred, 4, 1).edgePreservation < 1);
});

test('temporal brightness flicker increases reference-corrected flicker', () => {
  const reference = sequence([0, 0, 0, 0], [0, 0, 255, 255], [0, 0, 255, 255]);
  const candidate = sequence([0, 0, 0, 0], [32, 32, 255, 255], [0, 0, 255, 255]);
  assert.ok(temporalQuality(reference, candidate, 4, 1).flicker > 0);
});

test('rejects mismatched shapes and blank references', () => {
  assert.throws(() => temporalQuality(sequence([1], [2]), sequence([1], [1, 2]), 1, 1), /fixed-size/);
  assert.throws(() => temporalQuality(sequence([0], [0]), sequence([0], [0]), 1, 1), /blank/);
});
