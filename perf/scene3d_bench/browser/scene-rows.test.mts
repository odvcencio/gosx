import assert from 'node:assert/strict';
import test from 'node:test';
import { sceneRows, startupMarks, type Trial } from './scene-rows.mts';

const snapshot = { counts: {}, labels: [] as string[], errors: [] as string[], secondViewport: false };
const trial = (over: Partial<Trial> = {}): Trial => ({
  load: { ...snapshot, counts: { pipelines: 3 }, requests: 2, requestBytes: 100 },
  steady: { draws: 30 }, end: snapshot, workerRunning: false, firstFrameMs: 12, marks: {}, frameCpuMs: [1, 3, 2], ...over,
});
const feature = { id: 'foliage', props: {}, proof: 'foliage', waits: 'willow' };

test('a feature that never ran is not available, with who it waits for', () => {
  const rows = sceneRows(feature, [trial()]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'not available');
  assert.match(rows[0].reason!, /never ran.*waits for willow/);
});

test('an error in a feature scene is not available; in a plain scene it fails', () => {
  assert.equal(sceneRows(feature, [trial({ problem: 'boom' })])[0].status, 'not available');
  assert.equal(sceneRows({ id: 'cold-start', props: {} }, [trial({ problem: 'boom' })])[0].status, 'failed');
});

test('a feature whose pass ran reports counts apart from timings', () => {
  const end = { ...snapshot, labels: ['pipeline:procedural-foliage-render-pipeline'] };
  const rows = sceneRows(feature, [trial({ end }), trial({ end })]);
  const row = (name: string) => rows.find((r) => r.metric === name)!;
  assert.deepEqual(row('frames.draws').samples, [30, 30]);
  assert.equal(row('frames.draws').kind, 'count');
  assert.deepEqual(row('load.pipelines').samples, [3, 3]);
  assert.equal(row('frameCpu').kind, 'timing');
  assert.ok(rows.every((r) => r.status === 'ok'));
});

test('cold start reports each startup mark, or why it is missing', () => {
  const rows = sceneRows({ id: 'cold-start', props: {} }, [trial({ marks: { [startupMarks[0]]: 5 } })]);
  assert.equal(rows.find((r) => r.metric === startupMarks[0])!.status, 'ok');
  assert.equal(rows.find((r) => r.metric === 'scene3d-mount-ready')!.status, 'not available');
});

test('a worker scene reports only what the main thread can see', () => {
  const rows = sceneRows({ id: 'offscreen-worker', props: {}, proof: 'worker', waits: 'juniper' }, [trial({ workerRunning: true })]);
  assert.ok(rows.some((r) => r.metric === 'load.requests'));
  assert.ok(!rows.some((r) => r.metric.startsWith('frames.')));
});

test('a compiled GPU-driven pipeline does not count until the path takes the meshes', () => {
  const scene = { id: 'meshes-10k-gpu-driven-static', props: {}, proof: 'gpu-driven', waits: 'hazel' };
  const end = { ...snapshot, labels: ['pass:gosx-gpu-driven-cull'] };
  const rows = sceneRows(scene, [trial({ end, gpuDriven: { active: false, reason: 'no-batches' } })]);
  assert.equal(rows[0].status, 'not available');
  assert.match(rows[0].reason!, /the runtime says no-batches/);
  assert.equal(sceneRows(scene, [trial({ end, gpuDriven: { active: true, reason: '' } })])[0].status, 'ok');
});
