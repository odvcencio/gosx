import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultCases, renderComparison, reportName, type Report } from './compare-engines.mts';
import { workloads } from './fixture.mts';

const stats = (p50: number) => ({ p50, p95: p50 * 2, p99: p50 * 3 });
const trial = (engine: string, round: number, cpu: number, extra = {}) => ({ engine, round, backend: 'webgpu', workload: '500-skinned-rigs', mode: 'uncapped',
  status: 'ok', software: false, hardware: true, matched: true, visualMatch: true, visualLimits: { name: 'exact' }, images: [{ mae: 0, ssim: 1 }],
  cpu: stats(cpu), gpu: stats(cpu * 10), frame: stats(cpu * 20), fps: 100 / cpu, platform: 'Windows', deviceInfo: { vendor: 'nvidia', architecture: 'ada' }, ...extra });
const report = (trials: Report['trials'], extra = {}): Report => ({ createdAt: '2026-12-23T10:00:00.000Z', width: 1280, height: 720, warmup: 60, frames: 240, repeats: 5,
  browserVersion: '159', versions: { gosx: 'abc', three: '0.187.0' }, trials, ...extra });
const five = (engine: string, extra = {}) => [5, 1, 3, 2, 4].map((cpu, round) => trial(engine, round, cpu, extra));

test('the report carries its date and the median of the trials', () => {
  const data = report([...five('gosx'), ...five('three')]), text = renderComparison(data);
  assert.equal(reportName(data), 'engine-comparison-2026-12-23.md');
  assert.match(text, /^# Engine comparison, 2026-12-23\n/);
  assert.match(text, /\| GoSX \| 5 \| 3\.00 \| 30\.00 \| 180\.00 \| 33\.3 \| same \|/);
  assert.match(text, /GPU: nvidia ada on Windows \(webgpu\)/);
  assert.doesNotMatch(text, /Not measured/);
  assert.throws(() => reportName(report([], { createdAt: 'today' })), TypeError);
});

test('a software run has no timings', () => {
  const text = renderComparison(report(five('gosx', { software: true, hardware: false, matched: false }), { softwareRequested: true }));
  assert.match(text, /says nothing about speed/);
  assert.match(text, /\| GoSX \| 5 \| same \|/);
  assert.doesNotMatch(text, /CPU|Frames per second|30\.00/);
});

test('an engine without a full set of matching trials has a reason instead of a number', () => {
  const text = renderComparison(report([...five('gosx'), ...five('three', { visualMatch: false, matched: false, images: [{ mae: 40, ssim: .2 }] }),
    ...five('babylon').slice(1), ...five('playcanvas', { matched: false, hardware: false }),
    ...five('bevy').map((t, i) => i === 2 ? { ...t, status: 'unsupported', reason: 'unsupported: no | splats\n  at x' } : t)]));
  assert.match(text, /\| Three\.js \| not comparable \| the picture differs from GoSX \(mean error 40\.0 of 255\) \|/);
  assert.match(text, /\| Babylon\.js \| incomplete \| 4 of 5 trials \|/);
  assert.match(text, /\| PlayCanvas \| not comparable \| the GPU could not be identified/);
  assert.match(text, /\| Bevy \| unsupported \| no \\\| splats \|/);
  assert.equal(text.match(/\| same \|/g)?.length, 1);
});

test('a metric that one trial lacks is not a median of the rest', () => {
  const trials = five('gosx');
  trials[0] = { ...trials[0], gpu: null as never };
  assert.match(renderComparison(report(trials)), /\| GoSX \| 5 \| 3\.00 \| n\/a \|/);
});

test('the default scenes exist', () => {
  for (const id of defaultCases) assert.ok(workloads.some(w => w.id === id), id);
});
