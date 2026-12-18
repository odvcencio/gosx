import assert from 'node:assert/strict';
import test from 'node:test';
import {StudioHistory, sample, upsertKey} from './tracks.mjs';

test('upsert keys immutably and samples playback modes', () => {
  const keys = upsertKey([], 0, 0);
  const second = upsertKey(keys, 2, 2);
  assert.deepEqual(keys, [{time: 0, value: 0}]);
  assert.deepEqual(upsertKey(second, 2, 4), [{time: 0, value: 0}, {time: 2, value: 4}]);
  assert.deepEqual(upsertKey(second, NaN, 3), second);
  assert.deepEqual(upsertKey(second, -1, 3), second);
  assert.equal(sample([], 1), null);
  assert.equal(sample(second, 1), 1);
  assert.equal(sample(second, 1, 'step'), 0);
  assert.equal(sample(second, 1, 'smooth'), 1);
  assert.equal(sample([{time: 0, value: 0}, {time: 1, value: 1}, {time: 2, value: 1}], 1.5, 'smooth') <= 1, true);
});

test('history coalesces edits, applies undo and redo, and enforces depth', () => {
  const history = new StudioHistory(2);
  assert.deepEqual(history.set('node', 'x', 1, 2), {nodeId: 'node', field: 'x', value: 2});
  history.set('node', 'x', 2, 3);
  assert.deepEqual(history.entries(), [{nodeId: 'node', field: 'x', expected: 1, value: 3}]);
  assert.deepEqual(history.undo(), {nodeId: 'node', field: 'x', value: 2});
  assert.deepEqual(history.undo(), {nodeId: 'node', field: 'x', value: 1});
  assert.deepEqual(history.entries(), []);
  assert.equal(history.redo().value, 2);
  assert.equal(history.redo().value, 3);
  assert.deepEqual(history.entries(), [{nodeId: 'node', field: 'x', expected: 1, value: 3}]);
  history.set('node', 'y', 0, 5);
  history.set('node', 'z', 0, 7);
  assert.equal(history.entries().length, 3);
  assert.equal(history.undo().field, 'z');
  assert.equal(history.undo().field, 'y');
  assert.equal(history.undo(), null);
  assert.equal(history.entries()[0].value, 3);
  assert.equal(history.redo().field, 'y');
  history.set('node', 'x', 3, 1);
  assert.equal(history.redo(), null);
  assert.deepEqual(history.entries(), [{nodeId: 'node', field: 'y', expected: 0, value: 5}]);
  history.undo();
  assert.equal(history.entries().find(e => e.field === 'x').expected, 1);
  history.clear();
  history.set('node', 'vector', [0, 0, 0], [1, 2, 3]);
  const entries = history.entries();
  entries[0].value[0] = 99;
  assert.deepEqual(history.entries()[0].value, [1, 2, 3]);
  assert.equal(history.set('__proto__', 'safe', false, true), null);
  history.clear();
  assert.deepEqual(history.entries(), []);
});

test('step keys take effect exactly on the keyed frame', () => {
  const track = [0, 1, 2].map(time => ({time, value: time * 10}));
  assert.equal(sample(track, 1, 'step'), 10);
  assert.equal(sample(track, .99, 'step'), 0);
  assert.deepEqual(upsertKey(track, 2, NaN), track);
  assert.equal(sample(track, NaN), null);
});
