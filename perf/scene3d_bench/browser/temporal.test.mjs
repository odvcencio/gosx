import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSequence } from './temporal.mjs';

const frame = (r, g = r, b = r, a = 255) => new Uint8Array([r, g, b, a]);

test('exact match and single frame metrics', () => {
  const image = frame(7, 8, 9);
  assert.deepEqual(compareSequence([image], [image.slice()], 1, 1), {
    frames: 1, pixels: 1, mae: 0, rmse: 0, psnrDB: null, maxError: 0,
    changed: 0, temporalMAE: null, temporalRMSE: null, flickerP95: null, worstFrame: 0,
  });
});

test('uniform bias computes RGB-only spatial metrics', () => {
  const result = compareSequence([frame(10, 20, 30, 0)], [frame(12, 22, 32, 255)], 1, 1);
  assert.equal(result.mae, 2);
  assert.equal(result.rmse, 2);
  assert.equal(result.maxError, 2);
  assert.equal(result.changed, 1);
  assert.ok(Math.abs(result.psnrDB - 42.11020369539948) < 1e-12);
});

test('one-frame flicker is captured in temporal and per-pixel p95 errors', () => {
  const zero = frame(0), flicker = frame(10);
  const result = compareSequence([zero, zero, zero], [zero, flicker, zero], 1, 1);
  assert.equal(result.temporalMAE, 10);
  assert.equal(result.temporalRMSE, 10);
  assert.equal(result.flickerP95, 10);
  assert.equal(result.worstFrame, 1);
});

test('2x2 moving error preserves spatial and temporal units', () => {
  const zero = new Uint8Array(16);
  const a = new Uint8Array([10, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  const b = new Uint8Array([0, 0, 0, 255, 10, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  const result = compareSequence([zero, zero], [a, b], 2, 2);
  assert.equal(result.mae, 20 / 24);
  assert.equal(result.rmse, Math.sqrt(200 / 24));
  assert.equal(result.temporalMAE, 20 / 12);
  assert.equal(result.temporalRMSE, Math.sqrt(200 / 12));
  assert.equal(result.flickerP95, 10);
  assert.equal(result.worstFrame, 0);
});

test('2x2 mask excludes masked moving errors', () => {
  const zero = new Uint8Array(16);
  const changed = new Uint8Array([0, 0, 0, 255, 10, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  const result = compareSequence([zero, zero], [changed, zero], 2, 2, new Uint8Array([1, 0, 1, 1]));
  assert.equal(result.pixels, 3);
  assert.equal(result.mae, 0);
  assert.equal(result.temporalMAE, 0);
  assert.equal(result.flickerP95, 0);
});

test('mask excludes inactive pixels from all metrics', () => {
  const ref = [new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0])];
  const candidate = [new Uint8Array([100, 100, 100, 255, 5, 5, 5, 0])];
  const result = compareSequence(ref, candidate, 2, 1, new Uint8Array([0, 1]));
  assert.equal(result.pixels, 1);
  assert.equal(result.mae, 5);
  assert.equal(result.maxError, 5);
  assert.equal(result.changed, 1);
});

test('rejects sequence, frame, dimension and mask mismatches', () => {
  assert.throws(() => compareSequence([], [], 1, 1), /at least one/);
  assert.throws(() => compareSequence([frame(0)], [], 1, 1), /frame counts/);
  assert.throws(() => compareSequence([frame(0)], [new Uint8Array(3)], 1, 1), /Uint8Array/);
  assert.throws(() => compareSequence([frame(0)], [frame(0)], 0, 1), /dimensions/);
  assert.throws(() => compareSequence([frame(0)], [frame(0)], 1, 1, new Uint8Array([0])), /select at least one/);
  assert.throws(() => compareSequence([frame(0)], [frame(0)], 1, 1, [1]), /mask/);
});

test('worst frame uses all active RGB errors and residuals can differ by 510', () => {
  const dark = new Uint8Array(8), light = new Uint8Array(8).fill(255);
  const red = new Uint8Array([255,0,0,255,0,0,0,255]);
  const result = compareSequence([dark, light], [red, dark], 2, 1);
  assert.equal(result.worstFrame, 1);
  assert.equal(result.flickerP95, 510);
  assert.equal(result.maxError, 255);
});
