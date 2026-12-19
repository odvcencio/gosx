import assert from 'node:assert/strict';
import test from 'node:test';
import {parseScenePatch, serializeScenePatch} from './presets.mts';

const sample = {sceneId: 'demo', edits: [{nodeId: 'n1', field: 'color', expected: [0, 0, 0], value: [1, 0.5, 0]}], graph: {nodes: [{id: 'c', op: 'constant', inputs: [], value: [1, 1, 1]}], output: 'c'}, tracks: [{nodeId: 'n1', field: 'opacity', mode: 'smooth', keys: [{time: 0, value: 0}, {time: 1, value: 1}]}]};

test('scene patches serialize canonically and round trip', () => {
  const text = serializeScenePatch(sample);
  assert.equal(text, serializeScenePatch(JSON.parse(text)));
  assert.deepEqual(parseScenePatch(text), {version: 1, ...sample});
});

test('scene patch rejects unsafe fields, conflicts, invalid tracks, graph errors, and excess input', () => {
  const serialize = (overrides) => serializeScenePatch({...sample, ...overrides});
  assert.throws(() => serialize({edits: [{nodeId: 'n', field: '__proto__', expected: 0, value: 1}]}));
  assert.throws(() => serialize({edits: [sample.edits[0], {...sample.edits[0], value: [0, 0, 0]}]}));
  assert.throws(() => serialize({tracks: [{...sample.tracks[0], keys: [{time: 1, value: 0}, {time: 1, value: 1}]}]}));
  assert.throws(() => serialize({graph: {nodes: [{id: 'a', op: 'sin', inputs: ['a'], value: [0, 0, 0]}], output: 'a'}}));
  assert.throws(() => parseScenePatch(' '.repeat(1024 * 1024 + 1)));
  assert.throws(() => parseScenePatch('{"version":1,"sceneId":"s","edits":[],"tracks":[],"graph":null,"path":"x"}'));
});
