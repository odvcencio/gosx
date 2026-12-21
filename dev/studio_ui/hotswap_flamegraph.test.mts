import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeFrame, buildGPUFlamegraphModel, renderGPUFlamegraphHTML, mapTimestampSlotsToPasses} from './profiler.mts';
import {evaluateTracks, buildPreviewBundle} from './session.mts';
import {trackDuration} from './timeline.mts';
import {serializeScenePatch} from './presets.mts';

test('profiler preserves nested CPU and GPU spans for selectable flamegraph layout', () => {
  const frame = normalizeFrame({frameTiming: {
    frameIntervalMS: 10,
    gpuSpans: [{id: 'frame', name: 'Frame', startMS: 0, durationMS: 8, children: [
      {id: 'shadow', name: 'Shadow', startMS: 1, durationMS: 2},
    ]}],
    cpuSpans: [{name: 'Submit', startMS: 0, durationMS: 3}],
  }});
  assert.deepEqual(frame.spans.gpu[0], {
    id: 'frame', name: 'Frame', startMS: 0, durationMS: 8,
    children: [{id: 'shadow', name: 'Shadow', startMS: 1, durationMS: 2, children: []}],
  });
  assert.equal(frame.spans.cpu[0].name, 'Submit');
  assert.equal(frame.spans.cpu[0].durationMS, 3);
});

test('timeline range grows to fit the latest animated key while retaining its six-second default', () => {
  assert.equal(trackDuration([]), 6);
  assert.equal(trackDuration([{keys: [{time: 2}, {time: 9.5}]}]), 9.5);
  assert.equal(trackDuration([{keys: [{time: 2}]}]), 6);
});

test('preview sessions evaluate and play exported tracks', () => {
  const tracks = [{nodeId: 'object', field: 'rotationY', mode: 'linear', keys: [
    {time: 0, value: 0}, {time: 4, value: 8},
  ]}];
  assert.deepEqual(evaluateTracks(tracks, 2), [{nodeId: 'object', field: 'rotationY', value: 4}]);
  assert.deepEqual(evaluateTracks(tracks, NaN), []);
  const patch = serializeScenePatch({sceneId: 's', edits: [], graph: null, tracks});
  const html = buildPreviewBundle({projectPath: '/project', sceneId: 's', patch});
  assert.match(html, /requestAnimationFrame\(tick\)/);
  assert.match(html, /patch\.tracks\.map/);
  assert.match(html, /rotationY/);
});

// Selena graph hot swaps use a generation token so only the latest compilation is committed.
test('Selena compiler responses remain guarded by the app generation check', async () => {
  const {readFile} = await import('node:fs/promises');
  const app = await readFile(new URL('./app.mts', import.meta.url), 'utf8');
  assert.match(app, /if\(generation!==compileGeneration\)return;/);
  assert.match(app, /preview\.compile\(code\.glsl\)/);
});

// Make sure the test patch schema remains compatible with the live preview bundle.
test('empty session patch can be serialized for a connected scene', () => {
  assert.match(serializeScenePatch({sceneId: 'scene', edits: [], graph: null, tracks: []}), /"sceneId":"scene"/);
});

test('live hot-swap waterfall consumes mapped GPU timestamps and renders safely', () => {
  const passes = mapTimestampSlotsToPasses([0, 2500000, 2500000, 9000000]);
  const model = buildGPUFlamegraphModel(passes, Array.from({length: 75}, (_, i) => i + 1));
  assert.deepEqual(model.bars.map(bar => bar.stage), ['Skin', 'Shadow/VSM']);
  assert.deepEqual(model.sparkline, Array.from({length: 60}, (_, i) => i + 16));
  assert.equal(model.bars[1].startMs, 2.5);
  const html = renderGPUFlamegraphHTML({...model, bars: [...model.bars, {
    stage: 'Selena <script>alert("x")</script>', startMs: 9, durationMs: 1, overBudget: false,
  }]});
  assert.match(html, /pf-flamegraph pf-gpu-waterfall/);
  assert.match(html, /pf-budget-120hz/);
  assert.match(html, /pf-budget-60hz/);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
});
