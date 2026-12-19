import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebGLSplatPass } from '../runtime/scene3d/splat-gl.ts';
import type { ParsedSplatCloud } from '../runtime/scene3d/splat-ply.ts';

const glConst = {
  VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, FLOAT: 0x1406, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1,
  TEXTURE_2D: 0x0de1, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, NEAREST: 0x2600,
  RGBA32F: 0x8814, RGBA: 0x1908, R32UI: 0x8236, RED_INTEGER: 0x8d94, UNSIGNED_INT: 0x1405,
  MAX_TEXTURE_SIZE: 0x0d33, DEPTH_TEST: 0x0b71, LEQUAL: 0x0203, BLEND: 0x0be2,
  ONE: 1, ONE_MINUS_SRC_ALPHA: 0x0303, TRIANGLE_STRIP: 0x0005,
};

test('WebGL streamed splat pages upload, select, sort, draw and dispose', () => {
  const calls: { name: string; args: unknown[] }[] = [];
  const record = (name: string) => (...args: unknown[]) => { calls.push({ name, args }); };
  let currentVao: unknown = null;
  const gl = new Proxy({
    ...glConst,
    createShader: (type: number) => ({ type }), shaderSource: record('shaderSource'), compileShader: record('compileShader'),
    getShaderParameter: () => true, getShaderInfoLog: () => '', deleteShader: record('deleteShader'),
    createProgram: () => ({}), attachShader: record('attachShader'), linkProgram: record('linkProgram'),
    getProgramParameter: () => true, getProgramInfoLog: () => '', deleteProgram: record('deleteProgram'),
    createVertexArray: () => ({ vao: true }), bindVertexArray: (vao: unknown) => { currentVao = vao; calls.push({ name: 'bindVertexArray', args: [vao] }); },
    deleteVertexArray: record('deleteVertexArray'), createBuffer: () => ({}), deleteBuffer: record('deleteBuffer'),
    bindBuffer: record('bindBuffer'), bufferData: record('bufferData'), enableVertexAttribArray: record('enableVertexAttribArray'),
    vertexAttribPointer: (...args: unknown[]) => { calls.push({ name: 'vertexAttribPointer', args: [...args, currentVao] }); },
    createTexture: () => ({}), deleteTexture: record('deleteTexture'), activeTexture: record('activeTexture'), bindTexture: record('bindTexture'),
    texParameteri: record('texParameteri'), texImage2D: record('texImage2D'), texSubImage2D: record('texSubImage2D'),
    getParameter: (pname: number) => pname === glConst.MAX_TEXTURE_SIZE ? 8 : null,
    getUniformLocation: (_program: unknown, name: string) => ({ name }), useProgram: record('useProgram'),
    uniform1i: record('uniform1i'), uniformMatrix4fv: record('uniformMatrix4fv'), uniform2fv: record('uniform2fv'),
    enable: record('enable'), disable: record('disable'), depthMask: record('depthMask'), depthFunc: record('depthFunc'), blendFunc: record('blendFunc'),
    drawArraysInstanced: record('drawArraysInstanced'),
  }, { get(target, key: string | symbol) { return Reflect.get(target, key); } }) as unknown as WebGL2RenderingContext;
  const cloud = { count: 12, positions: new Float32Array(), scales: new Float32Array(), quats: new Float32Array(), colors: new Float32Array(), opacities: new Float32Array(), shRest: null, shBands: 0, center: [0, 0, 0] as [number, number, number], radius: 0 } as ParsedSplatCloud;
  const pass = createWebGLSplatPass(gl, cloud, true);
  assert.equal(calls.filter(c => c.name === 'texSubImage2D').length, 0, 'streaming creates texture storage without initial point uploads');
  const page = (start: number, count: number, alpha = 1): ParsedSplatCloud => ({
    count, positions: Float32Array.from({ length: count * 3 }, (_, i) => i % 3 === 2 ? -(start + Math.floor(i / 3) + 1) : 0),
    scales: new Float32Array(count * 3).fill(1), quats: new Float32Array(count * 4).map((_, i) => i % 4 === 0 ? 1 : 0),
    colors: new Float32Array(count * 3).fill(0.5), opacities: new Float32Array(count).fill(alpha),
    shRest: null, shBands: 0, center: [0, 0, 0], radius: 0,
  });
  pass.uploadPage(1, page(1, 4));
  pass.uploadPage(8, page(8, 4));
  const dataUploads = calls.filter(c => c.name === 'texSubImage2D' && c.args[6] === glConst.RGBA && c.args[7] === glConst.FLOAT);
  assert.deepEqual(dataUploads.map(c => [c.args[2], c.args[3], c.args[4], c.args[5], c.args[9]]),
    [[4, 0, 4, 1, 16], [0, 1, 8, 1, 32], [0, 2, 4, 1, 64], [0, 4, 8, 2, 128]]);
  pass.selectPages([{ start: 8, count: 2 }, { start: 1, count: 2 }]);
  const camera = { view: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]), viewProj: new Float32Array(16), focal: [1, 1] as [number, number], viewport: [8, 8] as [number, number] };
  pass.render(camera);
  const indexUploads = calls.filter(c => c.name === 'texSubImage2D' && c.args[6] === glConst.RED_INTEGER);
  const indexData = indexUploads.at(-1)?.args[8] as Uint32Array;
  assert.deepEqual(Array.from(indexData.subarray(0, 4)), [9, 8, 2, 1], 'source offsets are retained and sorted far-to-near');
  const draws = () => calls.filter(c => c.name === 'drawArraysInstanced').at(-1)?.args[3];
  assert.equal(draws(), 4);
  const uploadsBeforeSameView = calls.filter(c => c.name === 'texSubImage2D').length;
  pass.render(camera);
  assert.equal(calls.filter(c => c.name === 'texSubImage2D').length, uploadsBeforeSameView, 'same view does not reupload order');
  pass.render({ ...camera, view: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,-1,0, 0,0,0,1]) });
  assert.ok(calls.filter(c => c.name === 'texSubImage2D').length > uploadsBeforeSameView, 'changed view recalculates order');
  pass.selectPages([]); pass.render(camera);
  assert.equal(draws(), 0, 'empty selection draws no points');
  assert.throws(() => pass.uploadPage(-1, page(0, 1)));
  assert.throws(() => pass.uploadPage(12, page(12, 1)));
  assert.throws(() => pass.selectPages([{ start: 11, count: 2 }]));
  pass.uploadPage(1, page(1, 4, 0.25));
  assert.ok((calls.filter(c => c.name === 'texSubImage2D').at(-1)?.args[8] as Float32Array).some(v => v === 0.25), 'alpha updates are uploaded');
  assert.ok(calls.some(c => c.name === 'vertexAttribPointer' && c.args.at(-1) != null), 'VAO is bound for vertexAttribPointer');
  pass.dispose();
  assert.ok(calls.some(c => c.name === 'deleteVertexArray'));
});
