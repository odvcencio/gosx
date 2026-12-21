import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeFrame, GPU_PASS_ORDER, FRAME_BUDGET_120HZ_MS, FRAME_BUDGET_60HZ_MS, buildGPUFlamegraphModel, mapTimestampSlotsToPasses, renderGPUFlamegraphHTML} from './profiler.mts';

test('normalizes nested live mount snapshots and pass durations', () => {
  const f = normalizeFrame({snapshot:{id:'s1',backend:'WebGL2',rendererStats:{frameTiming:{frameSeq:7,frameIntervalMS:16.7,cpuSubmitMS:2,gpuMS:3,passes:[{name:'shadow',startMS:900,durationMS:1.25},{kind:'main',gpuMS:4}]},counts:{drawCalls:12,triangles:400},gpuResources:{htmlTextures:{count:2,bytes:2048},bufferBytes:8192}}}});
  assert.equal(f.backend,'WebGL2'); assert.equal(f.frameMS,16.7); assert.equal(f.identity,7);
  assert.deepEqual(f.passes,[{name:'shadow',ms:1.25},{name:'main',ms:4}]);
  assert.equal(f.textureBytes,2048); assert.equal(f.bufferBytes,8192); assert.equal(f.drawCalls,12);
});

test('normalizes bridge envelope and local no-timing stage honestly', () => {
  const bridged = normalizeFrame({snapshot:{backend:'WebGPU'},telemetry:{frameTiming:{frameIntervalMS:0}},stats:{counts:{triangles:9}}});
  assert.equal(bridged.frameMS,0); assert.equal(bridged.triangles,9);
  const local = normalizeFrame({backend:'WebGL2',counts:{triangles:3,drawCalls:2},gpuResources:{bufferBytes:0}});
  assert.equal(local.frameMS,null); assert.equal(local.cpuMS,null); assert.equal(local.gpuMS,null);
  assert.equal(local.bufferBytes,0); assert.equal(local.textureBytes,null); assert.equal(local.passes.length,0);
});

test('snapshot id is not frame history identity; sequence and timestamp are', () => {
  assert.equal(normalizeFrame({snapshot:{id:'scene-constant',frameTiming:{frameIntervalMS:16}}}).identity,null);
  assert.equal(normalizeFrame({frameTiming:{frameSeq:0,cpuSubmitMS:0}}).identity,0);
  assert.equal(normalizeFrame({frameTiming:{timestamp:123}}).identity,123);
});

test('history trace retains chronological frame timestamps and sequence identities', () => {
  const frames = [
    normalizeFrame({frameTiming:{frameSeq:21,timestamp:1000,frameIntervalMS:16}}),
    normalizeFrame({frameTiming:{frameSeq:22,timestamp:1016,frameIntervalMS:0}}),
  ];
  assert.deepEqual(frames.map(frame => frame.identity), [21, 22]);
  assert.deepEqual(frames.map(frame => frame.frameMS), [16, 0]);
});

test('GPU waterfall uses canonical stages, normalized cumulative bars, and frame budgets', () => {
  assert.deepEqual(GPU_PASS_ORDER, ['Skin', 'Shadow/VSM', 'VisBuffer', 'Main PBR', 'GTAO', 'SSR', 'Volumetrics', 'Optics AgX', 'Selena Post']);
  assert.equal(FRAME_BUDGET_120HZ_MS, 8.33);
  assert.equal(FRAME_BUDGET_60HZ_MS, 16.67);
  const model = buildGPUFlamegraphModel([
    {name: 'Main PBR', gpuMS: 12}, {name: 'shadow', durationMS: 5}, {name: 'Skin', ms: 2},
  ], [10, 20, 30, 40]);
  assert.deepEqual(model.bars.map(bar => [bar.stage, bar.startMs, bar.durationMs]), [
    ['Skin', 0, 2], ['Shadow/VSM', 2, 5], ['Main PBR', 7, 12],
  ]);
  assert.equal(model.bars[0].pctOfBudget, 2 / FRAME_BUDGET_60HZ_MS * 100);
  assert.equal(model.bars[2].overBudget, false);
  assert.equal(model.totalMs, 19);
  assert.equal(model.p50, 25);
  assert.equal(model.p95, 38.5);
  assert.equal(model.max, 40);
});

test('GPU flamegraph bounds history to the latest sixty valid frame samples', () => {
  const frames = Array.from({length: 65}, (_, index) => ({frameTiming: {frameIntervalMS: index}}));
  frames.push({frameTiming: {frameIntervalMS: NaN}});
  const model = buildGPUFlamegraphModel([], frames);
  assert.equal(model.sparkline.length, 60);
  assert.deepEqual(model.sparkline.slice(0, 2), [5, 6]);
  assert.equal(model.sparkline.at(-1), 64);
  assert.equal(model.p50, 34.5);
});

test('timestamp query pairs map slot offsets and nanoseconds to canonical GPU pass timings', () => {
  const passes = mapTimestampSlotsToPasses([1000000, 3000000, 5000000, 9000000, 11]);
  assert.deepEqual(passes, [
    {stage: 'Skin', name: 'Skin', startSlot: 0, endSlot: 1, startMs: 1, durationMs: 2, ms: 2},
    {stage: 'Shadow/VSM', name: 'Shadow/VSM', startSlot: 2, endSlot: 3, startMs: 5, durationMs: 4, ms: 4},
  ]);
  assert.deepEqual(mapTimestampSlotsToPasses(null), []);
});

test('GPU waterfall HTML escapes stage labels and includes both frame budget markers', () => {
  const model = buildGPUFlamegraphModel([{name: '<img src=x onerror=alert(1)>', ms: 18}], [8, 9, 17]);
  const html = renderGPUFlamegraphHTML(model);
  assert.match(html, /pf-flamegraph/);
  assert.match(html, /pf-budget-120hz/);
  assert.match(html, /pf-budget-60hz/);
  assert.match(html, /8\.33 ms \(120 Hz\) budget/);
  assert.match(html, /16\.67 ms \(60 Hz\) budget/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /pf-gpu-sparkline/);
  assert.match(html, /p50 9\.00 ms/);
});

test('resource byte zero is distinct from absent resource bytes', () => {
  const f = normalizeFrame({gpuResources:{textureBytes:0,bufferBytes:0}});
  assert.equal(f.textureBytes, 0);
  assert.equal(f.bufferBytes, 0);
  const absent = normalizeFrame({gpuResources:{}});
  assert.equal(absent.textureBytes, null);
  assert.equal(absent.bufferBytes, null);
});

test('pass order is retained when normalized', () => {
  const f = normalizeFrame({frameTiming:{passes:[{name:'first',durationMS:2},{name:'second',durationMS:1}]}});
  assert.deepEqual(f.passes.map(pass => pass.name), ['first', 'second']);
});
