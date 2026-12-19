import test from 'node:test';
import assert from 'node:assert/strict';
import { createSoakWindows } from './soak-windows.mts';

const points = Array.from({ length: 11 }, (_, i) => ({ elapsedMs: i * 1000, frameMs: 10 + i, ...(i % 2 ? { cpuMs: 4 + i } : {}), ...(i > 2 ? { gpuMs: 3 } : {}), memoryBytes: 100 + i, ...(i % 3 ? { residentBytes: 50 + i } : {}), deviceLost: i === 8, ...(i > 5 ? { shaderStalls: 1 } : {}) }));
function run(series, partition) {
  const monitor = createSoakWindows({ targetSeconds: 10, windowSeconds: 5 });
  for (const index of partition) monitor.observe(series[index]);
  return monitor.finish();
}

test('soak observations produce compact per-window metrics and stable finish', () => {
  const monitor = createSoakWindows({ targetSeconds: 10, windowSeconds: 5 });
  points.forEach(sample => monitor.observe(sample));
  const result = monitor.finish();
  assert.equal(result.durationMs, 10000);
  assert.equal(result.rows.length, 3);
  assert.deepEqual(monitor.finish(), result);
  assert.equal(result.rows[0].frameMs.p50, 12);
  assert.equal(result.rows[0].frameMs.p95, 14);
  assert.equal(result.rows[0].memoryMaxBytes, 104);
  assert.equal(result.rows[0].memoryEndBytes, 104);
  assert.equal(result.rows[1].deviceLosses, 1);
  assert.equal(result.deviceLosses, 1);
  assert.equal(result.thermalDrift, result.rows[2].frameMs.p95 / result.rows[0].frameMs.p95);
  assert.equal('cpuMs' in result.rows[0], true);
  assert.equal('gpuMs' in result.rows[0], true);
});

test('results are independent of caller batching and absent counters stay absent', () => {
  const whole = run(points, points.map((_, i) => i));
  const partitioned = run(points, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(whole, partitioned);
  const monitor = createSoakWindows({ targetSeconds: 1 });
  monitor.observe({ elapsedMs: 10, frameMs: 16 });
  const [row] = monitor.finish().rows;
  assert.equal('cpuMs' in row, false);
  assert.equal('memoryMaxBytes' in row, false);
  assert.equal(row.shaderStalls, undefined);
});

test('invalid and decreasing observations are rejected and samples stay bounded', () => {
  const monitor = createSoakWindows({ targetSeconds: 10, windowSeconds: 5 });
  assert.throws(() => monitor.observe({ elapsedMs: -1, frameMs: 1 }), /elapsedMs/);
  monitor.observe({ elapsedMs: 10, frameMs: 1 });
  assert.throws(() => monitor.observe({ elapsedMs: 10, frameMs: 1 }), /increase/);
  assert.throws(() => monitor.observe({ elapsedMs: 11, frameMs: Infinity }), /frameMs/);
  for (let i = 1; i <= 5000; i++) monitor.observe({ elapsedMs: 10 + i, frameMs: i });
  const result = monitor.finish();
  assert.ok(result.rows.length <= 512);
  assert.equal(result.durationMs, 5010);
});

test('long-window reservoir remains bounded and represents the full input for percentiles', () => {
  const monitor = createSoakWindows({ targetSeconds: 5000, windowSeconds: 5000 });
  for (let i = 1; i <= 100000; i++) monitor.observe({ elapsedMs: i, frameMs: i });
  const [row] = monitor.finish().rows;
  assert.equal(row.sampleCount, 100000);
  assert.ok(row.frameMs.p50 > 30000 && row.frameMs.p50 < 70000);
  assert.ok(row.frameMs.p95 > 85000);
});
