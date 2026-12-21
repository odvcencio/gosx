'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');

function tracker() {
  const source = require('./scene3d-renderer-source-set.ts').readSceneRendererBackendSrc('webgpu');
  const start = source.indexOf('  function wgpuTrackInFlight');
  const end = source.indexOf('  function wgpuTrimTransientTargets', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const clock = { now: 0 };
  class FakeDate extends Date { static now() { return clock.now; } }
  const context = vm.createContext({ Date: FakeDate, Promise, Math });
  vm.runInContext(stripTypeScriptTypes(source.slice(start, end), { mode: 'strip' }), context);
  return { track: context.wgpuTrackInFlight, clock };
}

function inFlightGate() {
  const source = fs.readFileSync(path.join(__dirname, '../runtime/scene3d/mount.ts'), 'utf8');
  const start = source.indexOf('function sceneWebGPUInFlightBusy');
  assert.notEqual(start, -1);
  const clock = { now: 5000 };
  class FakeDate extends Date { static now() { return clock.now; } }
  const context = vm.createContext({ Date: FakeDate });
  vm.runInContext(stripTypeScriptTypes(source.slice(start), { mode: 'strip' }), context);
  return { busy: context.sceneWebGPUInFlightBusy, clock };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('scene WebGPU in-flight gate holds two frames regardless of age', () => {
  const { busy, clock } = inFlightGate();
  const progress = { inFlight: 2, inFlightAt: clock.now - 2000 };
  let backpressure = 0;
  const renderer = { getFrameProgress: () => progress, recordBackpressure: () => { backpressure += 1; } };

  assert.equal(busy(renderer), true);
  assert.equal(backpressure, 1);
  progress.inFlight = 1; // One queue submission released.
  assert.equal(busy(renderer), false);
  assert.equal(backpressure, 1);
  assert.equal(busy({}), false);
  assert.equal(busy({ getFrameProgress: () => null }), false);
});

test('WebGPU queue tracking measures submissions and successful completions', async () => {
  const { track, clock } = tracker();
  const first = deferred(), second = deferred();
  const work = [first, second];
  const state = { webGPUFrameProof: {} };
  const device = { queue: { onSubmittedWorkDone: () => work.shift().promise } };

  clock.now = 100;
  track(state, device);
  clock.now = 130;
  track(state, device);
  assert.equal(state.webGPUFrameProof.inFlight, 2);
  assert.equal(state.webGPUFrameProof.submissionGaps, 1);

  clock.now = 140;
  first.resolve();
  await Promise.resolve();
  assert.equal(state.webGPUFrameProof.inFlight, 1);
  assert.equal(state.webGPUFrameProof.queueCompletions, 1);
  assert.equal(state.webGPUFrameProof.queueTotalMS, 40);
  assert.equal(state.webGPUFrameProof.slowCompletions, 1);
  assert.equal(state.webGPUFrameProof.queueCompletionMS, 40);

  clock.now = 145;
  second.resolve();
  await Promise.resolve();
  assert.equal(state.webGPUFrameProof.inFlight, 0);
  assert.equal(state.webGPUFrameProof.queueCompletions, 2);
  assert.equal(state.webGPUFrameProof.queueTotalMS, 55);
  assert.equal(state.webGPUFrameProof.queueCompletionMS, 15);
  assert.equal(state.webGPUFrameProof.slowCompletions, 1);
});

test('WebGPU queue rejection and synchronous throws drain without completion metrics', async () => {
  const { track } = tracker();
  const pending = deferred();
  const proof = {};
  const state = { webGPUFrameProof: proof };
  track(state, { queue: { onSubmittedWorkDone: () => pending.promise } });
  pending.reject(new Error('queue failed'));
  await Promise.resolve();
  assert.equal(proof.inFlight, 0);
  assert.equal(proof.queueCompletions, undefined);

  assert.doesNotThrow(() => track(state, { queue: { onSubmittedWorkDone() { throw new Error('sync failure'); } } }));
  assert.equal(proof.inFlight, 0);
  assert.equal(proof.queueCompletions, undefined);
  assert.equal(proof.queueTotalMS, undefined);
  assert.equal(proof.slowCompletions, undefined);
  assert.equal(proof.queueCompletionMS, undefined);
});
