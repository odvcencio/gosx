import test from 'node:test';
import assert from 'node:assert/strict';
import { arity, connect, createPreview, defaultGraph } from './shader.mjs';

test('default material graph is linked, dynamic and uses expected operations', () => {
  const graph = defaultGraph();
  assert.ok(graph.nodes.length >= 5 && graph.nodes.length <= 8);
  assert.equal(graph.nodes.find(n => n.id === graph.output).op, 'mix');
  assert.ok(graph.nodes.some(n => n.op === 'time'));
  assert.ok(graph.nodes.some(n => n.op === 'uv'));
  for (const n of graph.nodes) {
    assert.equal(n.inputs.length, arity[n.op]);
    assert.ok(n.inputs.every(id => graph.nodes.some(other => other.id === id)));
  }
  assert.equal(Object.keys(arity).length, 14);
});

test('connect returns a new valid graph and rejects slots, missing nodes and cycles', () => {
  const graph = defaultGraph();
  const changed = connect(graph, 'flow', 0, 'time');
  assert.notEqual(changed, graph); assert.notEqual(changed.nodes, graph.nodes);
  assert.equal(changed.nodes.find(n => n.id === 'flow').inputs[0], 'time');
  assert.equal(graph.nodes.find(n => n.id === 'flow').inputs[0], 'uv');
  assert.throws(() => connect(graph, 'flow', 2, 'time'), /slot/);
  assert.throws(() => connect(graph, 'absent', 0, 'time'), /node/);
  assert.throws(() => connect(graph, 'flow', 0, 'marble'), /cycle/);
});

function mockGL() {
  let id = 0;
  const deleted = { shader: [], program: [], buffer: [] };
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, STATIC_DRAW: 6, COLOR_BUFFER_BIT: 7, FLOAT: 8, TRIANGLE_STRIP: 9,
    createShader: type => ({ id: ++id, type }), shaderSource(s, source) { s.source = source; },
    compileShader(s) { s.ok = !s.source.includes('bad'); },
    getShaderParameter: s => s.ok, getShaderInfoLog: () => 'bad GLSL', deleteShader: s => deleted.shader.push(s),
    createProgram: () => ({ id: ++id }), attachShader() {}, linkProgram(p) { p.ok = true; },
    getProgramParameter: p => p.ok, getProgramInfoLog: () => '', deleteProgram: p => deleted.program.push(p),
    createBuffer: () => ({ id: ++id }), bindBuffer() {}, bufferData() {}, getUniformLocation: () => ({}),
    viewport() {}, clearColor() {}, clear() {}, useProgram() {}, uniform2f() {}, uniform1f() {},
    getAttribLocation: () => 0, enableVertexAttribArray() {}, vertexAttribPointer() {}, drawArrays() {}, deleteBuffer: b => deleted.buffer.push(b),
  };
  return { gl, deleted };
}

test('preview retains valid program on compile failure and cleans GPU resources once', () => {
  const { gl, deleted } = mockGL();
  const canvas = { width: 320, height: 200, getContext: name => name === 'webgl2' ? gl : null };
  const preview = createPreview(canvas);
  assert.equal(preview.compile('vec3 gosxSurface(vec2 uv,float time){return vec3(uv,time);}'), true);
  const live = deleted.program.length;
  assert.equal(preview.compile('bad'), false);
  assert.deepEqual(preview.diagnostics, ['bad GLSL']);
  preview.render(2); preview.dispose(); preview.dispose();
  assert.equal(deleted.program.length, live + 1);
  assert.equal(deleted.buffer.length, 1);
  assert.ok(deleted.shader.length >= 4);
});
