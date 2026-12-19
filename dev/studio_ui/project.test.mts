import test from 'node:test';
import assert from 'node:assert/strict';
import {projectPath, sourceBatch, saveSource} from './project.mts';

const rows = [{id: 'n', fields: {position: [1, 2, 3], rotation: [0, 0, 0], scale: [1, 1, 1], visible: true}, source: {file: 'scene/main.gsx', line: 4, column: 2}}];

test('project paths accept same-origin paths and preserve query/hash', () => {
  assert.equal(projectPath('/scene?a=1#x', 'https://example.test/app'), '/scene?a=1#x');
  assert.equal(projectPath('', 'https://example.test'), '/');
  for (const path of ['https://evil.test/a', 'https://user:pass@example.test/', 'javascript:alert(1)', '/gosx/dev/studio', '/%2567osx/dev/studio/x'])
    assert.equal(projectPath(path, 'https://example.test'), '/');
});

test('source batch coalesces vector edits and preserves original expected vector', () => {
  const batch = sourceBatch(rows, [
    {nodeId: 'n', field: 'x', expected: 1, value: 8},
    {nodeId: 'n', field: 'z', expected: 3, value: 9},
  ]);
  assert.deepEqual(batch.edits, [{file: 'scene/main.gsx', nodeId: 'n', line: 4, column: 2, field: 'Position', kind: 'vector3', expected: [1, 2, 3], value: [8, 2, 9]}]);
});

test('source batches reject unsafe inputs, missing targets, and literal conflicts', () => {
  assert.throws(() => sourceBatch([], [{nodeId: 'missing', field: 'visible', expected: true, value: false}]));
  assert.throws(() => sourceBatch([{id: 'n', source: {file: '../secret.gsx'}}], [{nodeId: 'n', field: 'visible', expected: true, value: false}]));
  assert.throws(() => sourceBatch(rows, [{nodeId: 'n', field: 'html', expected: '', value: 'x'}]));
  assert.throws(() => sourceBatch(rows, [{nodeId: 'n', field: 'x', expected: 99, value: 2}]));
});

test('source save posts only when called and reports conflicts and malformed responses', async () => {
  let request;
  const fetcher = async (url, options) => { request = {url, options}; return {ok: true, json: async () => ({ok: true, results: [{ok: true}]})}; };
  await saveSource(rows, [{nodeId: 'n', field: 'visible', expected: true, value: false}], '', fetcher);
  assert.equal(request.url, '/gosx/dev/studio');
  assert.equal(request.options.method, 'POST');
  assert.equal(JSON.parse(request.options.body).edits[0].field, 'Visible');
  await assert.rejects(saveSource(rows, [{nodeId: 'n', field: 'visible', expected: true, value: false}], '', async () => ({ok: false, status: 409, json: async () => ({ok: false, error: 'source value conflict'})})), /source value conflict/);
  await assert.rejects(saveSource(rows, [{nodeId: 'n', field: 'visible', expected: true, value: false}], '', async () => ({ok: true, json: async () => ({})})), /malformed response/);
});
