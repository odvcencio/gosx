import test from 'node:test';
import assert from 'node:assert/strict';
import { calibrate } from './calibrate.mts';

const METRICS = [
  'jsSettledBytes',
  'jsPeakBytes',
  'wasmPeakBytes',
  'gpuInitialBytes',
  'gpuPeakBytes',
  'combinedPeakBytes',
];
const ROUNDING_BYTES = 64 * 1024;

function trial(values = {}) {
  return Object.fromEntries(METRICS.map((metric) => [metric, values[metric] ?? 0]));
}

function repeat(value, count = 5) {
  return Array.from({ length: count }, () => trial(value));
}

test('calibrates stable nonzero measurements with a rounded 20% margin', () => {
  const result = calibrate(repeat({
    jsSettledBytes: 1_000_000,
    jsPeakBytes: 1_000_000,
    wasmPeakBytes: 500_000,
    gpuInitialBytes: 200_000,
    gpuPeakBytes: 300_000,
    combinedPeakBytes: 2_000_000,
  }));

  assert.equal(result.min.jsSettledBytes, 1_000_000);
  assert.equal(result.max.jsSettledBytes, 1_000_000);
  assert.equal(result.caps.jsSettledBytes, 1_000_000 + 4 * ROUNDING_BYTES);
  assert.equal(result.caps.wasmPeakBytes, 500_000 + 2 * ROUNDING_BYTES);
  assert.equal(result.caps.gpuInitialBytes, 200_000 + ROUNDING_BYTES);
});

test('uses the measured range when it exceeds the high-water margin', () => {
  const trials = [100_000, 200_000, 300_000, 400_000, 900_000]
    .map((value) => trial({ combinedPeakBytes: value }));
  const result = calibrate(trials);

  // Range is 800,000 bytes; it rounds up to 13 64-KiB chunks.
  assert.equal(result.min.combinedPeakBytes, 100_000);
  assert.equal(result.max.combinedPeakBytes, 900_000);
  assert.equal(result.caps.combinedPeakBytes, 900_000 + 13 * ROUNDING_BYTES);
});

test('keeps all-zero metrics at zero and enforces related peak caps', () => {
  const result = calibrate(repeat({
    jsSettledBytes: 2_000_000,
    jsPeakBytes: 100_000,
    gpuInitialBytes: 1_500_000,
    gpuPeakBytes: 200_000,
  }));

  assert.equal(result.min.wasmPeakBytes, 0);
  assert.equal(result.max.wasmPeakBytes, 0);
  assert.equal(result.caps.wasmPeakBytes, 0);
  assert.ok(result.caps.jsPeakBytes >= result.caps.jsSettledBytes);
  assert.ok(result.caps.gpuPeakBytes >= result.caps.gpuInitialBytes);
});

test('requires 5 to 20 trials and all six nonnegative integer metrics', () => {
  assert.throws(() => calibrate([]), /5 to 20/);
  assert.throws(() => calibrate(repeat({}, 4)), /5 to 20/);
  assert.throws(() => calibrate(repeat({}, 21)), /5 to 20/);

  const missingMetric = trial();
  delete missingMetric.jsPeakBytes;
  assert.throws(() => calibrate(Array.from({ length: 5 }, () => missingMetric)), /jsPeakBytes/);
  assert.throws(() => calibrate(repeat({ gpuPeakBytes: -1 })), /gpuPeakBytes/);
  assert.throws(() => calibrate(repeat({ wasmPeakBytes: 1.5 })), /wasmPeakBytes/);
});
