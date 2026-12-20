import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultGraph } from './shader.mts';
import { addGraphNode, removeGraphNode, wireGraphNode, layoutGraph, serializeMaterialGraph, deserializeMaterialGraph } from './node-editor.mts';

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
test('serializes typed Selena material graphs and validates round-trip types and cycles', () => {
  const graph = defaultGraph();
  const encoded = serializeMaterialGraph(graph);
  assert.equal(encoded.format, 'selena-material');
  assert.equal(encoded.nodes.find(node => node.id === 'time').type, 'scalar');
  assert.equal(encoded.nodes.find(node => node.id === graph.output).type, 'vec3');
  assert.deepEqual(deserializeMaterialGraph(encoded), graph);
  const invalidType = { ...encoded, nodes: encoded.nodes.map(node => node.id === 'time' ? { ...node, type: 'vec3' } : node) };
  assert.throws(() => deserializeMaterialGraph(invalidType), /type mismatch/);
  const invalidInputs = { ...graph, nodes: graph.nodes.map(node => node.id === 'flow' ? { ...node, op: 'dot', inputs: ['uv', 'time'] } : node) };
  assert.throws(() => serializeMaterialGraph(invalidInputs), /requires matching vector/);
  const cyclic = { ...graph, nodes: graph.nodes.map(node => node.id === 'flow' ? { ...node, inputs: ['marble', 'time'] } : node) };
  assert.throws(() => serializeMaterialGraph(cyclic), /cycle/);
});

test('layered layout is deterministic, follows dependencies, and fits the default graph', () => {
  const graph = defaultGraph(), first = layoutGraph(graph, 930, 510);
  assert.deepEqual(layoutGraph(graph, 930, 510), first);
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  for (const node of graph.nodes) for (const dependency of node.inputs) assert.ok(first[dependency].x < first[node.id].x);
  for (const node of graph.nodes) {
    assert.ok(first[node.id].x >= 0 && first[node.id].x + 190 <= 930, node.id);
    assert.ok(first[node.id].y >= 0 && first[node.id].y + 150 <= 510, node.id);
  }
  assert.ok(nodes.has(graph.output));
});

test('rewiring keeps the original graph intact and rejects cycles', () => {
  const g = defaultGraph(), wired = wireGraphNode(g, 'vein', 0, 'time');
  const selectedOutput = { ...wired, output: 'time' };
  assert.equal(selectedOutput.output, 'time');
  assert.equal(wired.nodes.find((n) => n.id === 'vein').inputs[0], 'time');
  assert.equal(g.nodes.find((n) => n.id === 'vein').inputs[0], 'flow');
  assert.throws(() => wireGraphNode(g, 'flow', 0, 'marble'), /cycle/);
  assert.throws(() => addGraphNode({ nodes: [] }, 'uv'), /invalid graph/);
});
