import test from 'node:test';
import assert from 'node:assert/strict';
import { createSoakMonitor } from './soak.mjs';

test('soak monitor bounds samples and preserves duration and latest counters', () => {
  const monitor = createSoakMonitor({ maxSamples: 16 });
  for (let hour = 0; hour <= 3600; hour++) {
    monitor.push({ elapsedMs: hour * 1000, frames: hour * 60, liveBytes: 100 + hour, peakBytes: 200 + hour, heapBytes: 50, deviceLosses: 0, validationErrors: 0 });
  }
  const result = monitor.report();
  assert.equal(result.durationMs, 3_600_000);
  assert.equal(result.samples.length <= 16, true);
  assert.equal(result.frames, 216_000);
  assert.equal(result.liveGrowthBytes, 3600);
  assert.equal(result.samples.at(-1).elapsedMs, 3_600_000);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.samples) && Object.isFrozen(result.samples[0]));
  assert.throws(() => result.samples.push({}), TypeError);
});

test('soak monitor rejects invalid values and nonmonotone time or frames', () => {
  const monitor = createSoakMonitor();
  assert.throws(() => monitor.push({ elapsedMs: -1 }), /elapsedMs/);
  const valid = { elapsedMs: 1, frames: 1, liveBytes: 1, peakBytes: 1, deviceLosses: 0, validationErrors: 0 };
  monitor.push(valid);
  assert.throws(() => monitor.push({ ...valid, elapsedMs: 1 }), /increase/);
  assert.throws(() => monitor.push({ ...valid, elapsedMs: 2, frames: 0 }), /frames/);
  assert.throws(() => monitor.push({ ...valid, elapsedMs: 2, heapBytes: Infinity }), /heapBytes/);
});

test('soak report exposes sustained growth and fps slowdown', () => {
  const monitor = createSoakMonitor();
  monitor.push({ elapsedMs: 0, frames: 0, liveBytes: 100, peakBytes: 120, deviceLosses: 0, validationErrors: 0 });
  monitor.push({ elapsedMs: 1000, frames: 60, liveBytes: 110, peakBytes: 130, deviceLosses: 0, validationErrors: 0 });
  monitor.push({ elapsedMs: 2000, frames: 90, liveBytes: 150, peakBytes: 160, deviceLosses: 1, validationErrors: 2 });
  const result = monitor.report();
  assert.equal(result.liveGrowthBytes, 50);
  assert.equal(result.earlyFps, 60);
  assert.equal(result.lateFps, 30);
  assert.equal(result.sustainedRatio, 0.5);
  assert.equal(result.deviceLosses, 1);
  assert.equal(result.validationErrors, 2);
  const insufficient = createSoakMonitor().report();
  assert.equal(insufficient.sustainedRatio, null);
});
