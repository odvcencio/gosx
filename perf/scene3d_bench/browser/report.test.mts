import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTrials } from './report.mts';

const base = {
  backend: 'webgpu', workload: 'orbit', device: 'gpu-a', browser: 'chrome', quality: 'high',
  width: 800, height: 600, warmup: 2, frames: 10, animationHash: 'anim', fixtureHash: 'fixture',
  mode: 'uncapped', software: false, matched: true, status: 'ok',
  cpu: { p50: 10 }, frame: { p99: 20 }, gpu: { p50: 5 }, firstFrameMs: 30,
};
const trial = (engine, changes = {}) => ({ ...base, engine, ...changes });
const repeat = (...engines) => engines.flatMap((engine) => [0, 1, 2].map(() => trial(engine)));

test('compares repeated GoSX and peer trials using medians and fastest peer', () => {
  const data = repeat('gosx', 'three', 'babylon').map((item) => ({
    ...item,
    cpu: { p50: item.engine === 'gosx' ? 12 : item.engine === 'three' ? 8 : 6 },
  }));
  const { comparisons } = compareTrials(data);
  const cpu = comparisons.find((item) => item.metric === 'cpu.p50');
  assert.equal(comparisons.length, 4);
  assert.equal(cpu.peerEngine, 'babylon');
  assert.equal(cpu.gosxMedian, 12);
  assert.equal(cpu.peerMedian, 6);
  assert.equal(cpu.ratio, 2);
});

test('does not rank when either engine lacks enough matched trials', () => {
  const result = compareTrials([trial('gosx'), trial('three'), trial('three')]);
  assert.equal(result.comparisons.length, 0);
  assert.ok(result.excluded.some((entry) => entry.reason === 'insufficient GoSX trials'));
  assert.ok(result.excluded.some((entry) => entry.reason === 'unmatched') === false);
  const unmatched = compareTrials([trial('gosx', { matched: false }), ...repeat('three')]);
  assert.ok(unmatched.excluded.some((entry) => entry.reason === 'unmatched'));
});

test('keeps device, resolution, backend and mode settings isolated', () => {
  for (const changes of [{backend:'webgl2'}, {device:'other-gpu'}, {width:1024}, {mode:'presented'}]) {
    const data = repeat('gosx','three').map(t => t.engine === 'three' ? {...t,...changes} : t);
    const result = compareTrials(data);
    assert.equal(result.comparisons.length, 0);
    assert.ok(result.excluded.some(entry => entry.reason === 'insufficient GoSX trials'));
  }
});

test('null GPU samples are excluded and never substituted', () => {
  const data = repeat('gosx', 'three').map((item) => ({
    ...item,
    gpu: item.engine === 'gosx' ? null : { p50: 4 },
  }));
  const result = compareTrials(data);
  assert.equal(result.comparisons.some((item) => item.metric === 'gpu.p50'), false);
  assert.ok(result.excluded.some((entry) => entry.metric === 'gpu.p50' && entry.reason === 'missing or invalid metric sample'));
});

test('software trials do not rank unless explicitly allowed; invalid settings are excluded', () => {
  const data = repeat('gosx', 'three').map((item) => ({ ...item, software: true }));
  assert.equal(compareTrials(data).comparisons.length, 0);
  assert.equal(compareTrials(data, { allowSoftware: true }).comparisons.length, 4);
  const missing = compareTrials([trial('gosx', { quality: null }), ...repeat('three')]);
  assert.ok(missing.excluded.some((entry) => entry.reason === 'invalid or missing setting field'));
});
