import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultGraph } from './shader.mjs';
import { addGraphNode, removeGraphNode, wireGraphNode } from './node-editor.mjs';

test('add uses shader operation identifiers, stable collision-free IDs, and ordered inputs', () => {
  const g = defaultGraph();
  assert.equal(addGraphNode(g, 'sin').nodes.at(-1).id, 'sin1');
  assert.equal(addGraphNode(addGraphNode(g, 'sin'), 'sin').nodes.at(-1).id, 'sin2');
  const collision = { ...g, nodes: [...g.nodes, { id: 'mul1', op: 'uv', inputs: [], value: [0, 0, 0] }] };
  assert.equal(addGraphNode(collision, 'mul').nodes.at(-1).id, 'mul2');
  const mix = addGraphNode(g, 'mix').nodes.at(-1);
  assert.deepEqual(mix.inputs, Array(3).fill(g.output));
  assert.throws(() => addGraphNode(g, 'multiply'), /unknown operation/);
  assert.throws(() => wireGraphNode(g, 'vein', 1, 'uv'), /input slot/);
});
test('remove rejects missing and used nodes, and removes disconnected nodes', () => {
  const g = defaultGraph();
  assert.throws(() => removeGraphNode(g, 'flow'), /connected/);
  assert.throws(() => removeGraphNode(g, g.output), /connected/);
  const extra = addGraphNode(g, 'constant');
  const clean = removeGraphNode(extra, extra.nodes.at(-1).id);
  assert.equal(clean.nodes.length, g.nodes.length);
  assert.equal(clean.output, g.output);
  assert.throws(() => removeGraphNode(g, 'absent'), /missing/);
});
test('wire preserves input and rejects cycles and malformed graphs', () => {
  const g = defaultGraph(), wired = wireGraphNode(g, 'vein', 0, 'time');
  const selectedOutput = { ...wired, output: 'time' };
  assert.equal(selectedOutput.output, 'time');
  assert.equal(wired.nodes.find((n) => n.id === 'vein').inputs[0], 'time');
  assert.equal(g.nodes.find((n) => n.id === 'vein').inputs[0], 'flow');
  assert.throws(() => wireGraphNode(g, 'flow', 0, 'marble'), /cycle/);
  assert.throws(() => addGraphNode({ nodes: [] }, 'uv'), /invalid graph/);
});
