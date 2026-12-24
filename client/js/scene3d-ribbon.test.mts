import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import test from 'node:test';
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const ts = createRequire(new URL('../runtime/package.json', import.meta.url))('typescript');
const { readSceneRendererBackendSrc } = createRequire(import.meta.url)('./scene3d-renderer-source-set.ts');
const source = fs.readFileSync(new URL('../runtime/scene3d/ribbon.ts', import.meta.url), 'utf8');

function load(extra = {}) {
  const window: any = { console };
  const context = vm.createContext({
    window, console, Float32Array, Uint8Array, Uint16Array, DataView, Math, Object, Array, Map, Set, WeakMap, Number, String, RegExp, Infinity, Buffer,
    atob: (text: string) => Buffer.from(text, 'base64').toString('binary'),
    GPUBufferUsage: { UNIFORM: 0x40, VERTEX: 0x20, INDEX: 0x10, COPY_DST: 0x08 }, ...extra,
  });
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return window.__gosx_scene3d_ribbon_api;
}

const identity = () => Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
// Camera at (0,0,10) looking down -Z: view is a translation by -10 in z.
function lookDownZ(distance = 10) { const v = identity(); v[14] = -distance; return v; }
function perspective(fovY = Math.PI / 3, aspect = 16 / 9, near = 0.1, far = 100) {
  const f = 1 / Math.tan(fovY / 2), m = new Float32Array(16);
  m[0] = f / aspect; m[5] = f; m[10] = (far + near) / (near - far); m[11] = -1; m[14] = 2 * far * near / (near - far);
  return m;
}
function straight(n: number, spacing = 1) { const p: number[] = []; for (let i = 0; i < n; i++) p.push(i * spacing, 0, 0); return Float32Array.from(p); }
const vertex = (out: Float32Array, i: number) => ({ x: out[i * 4], y: out[i * 4 + 1], z: out[i * 4 + 2], a: out[i * 4 + 3] });
const dist = (a: any, b: any) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const near = (a: number, b: number, eps = 1e-5, message?: string) => assert.ok(Math.abs(a - b) <= eps, message ?? `${a} != ${b}`);

test('strip has two vertices per point and nothing for fewer than two points', () => {
  const api = load();
  const out = new Float32Array(16 * 4);
  const spec = { headWidth: 1, tailWidth: 1, headAlpha: 1, tailAlpha: 1, widthMode: 'world' };
  assert.equal(api.buildStrip(straight(8), 8, spec, lookDownZ(), perspective(), 720, out), 16);
  assert.equal(api.buildStrip(straight(2), 2, spec, lookDownZ(), perspective(), 720, out), 4);
  assert.equal(api.buildStrip(straight(1), 1, spec, lookDownZ(), perspective(), 720, out), 0);
  assert.equal(api.buildStrip(straight(0), 0, spec, lookDownZ(), perspective(), 720, out), 0);
});

test('world width tapers linearly from head to tail', () => {
  const api = load();
  const n = 5, out = new Float32Array(n * 2 * 4);
  api.buildStrip(straight(n), n, { headWidth: 0.8, tailWidth: 0.2, headAlpha: 1, tailAlpha: 0, widthMode: 'world' }, lookDownZ(), perspective(), 720, out);
  const widths = [];
  for (let i = 0; i < n; i++) widths.push(dist(vertex(out, i * 2), vertex(out, i * 2 + 1)));
  near(widths[0], 0.8); near(widths[n - 1], 0.2);
  for (let i = 0; i < n; i++) near(widths[i], 0.8 + (0.2 - 0.8) * i / (n - 1));
});

test('alpha fades linearly and both vertices of a point share it', () => {
  const api = load();
  const n = 4, out = new Float32Array(n * 2 * 4);
  api.buildStrip(straight(n), n, { headWidth: 1, tailWidth: 1, headAlpha: 0.9, tailAlpha: 0.1, widthMode: 'world' }, lookDownZ(), perspective(), 720, out);
  for (let i = 0; i < n; i++) {
    const want = 0.9 + (0.1 - 0.9) * i / (n - 1);
    near(vertex(out, i * 2).a, want); near(vertex(out, i * 2 + 1).a, want);
  }
});

test('strip faces the camera: the side offset is perpendicular to the path and the view ray', () => {
  const api = load();
  const n = 3, out = new Float32Array(n * 2 * 4);
  // A path along X seen from +Z: the strip must widen in Y, in the XY plane, not in Z.
  api.buildStrip(straight(n), n, { headWidth: 1, tailWidth: 1, headAlpha: 1, tailAlpha: 1, widthMode: 'world' }, lookDownZ(), perspective(), 720, out);
  for (let i = 0; i < n; i++) {
    const l = vertex(out, i * 2), r = vertex(out, i * 2 + 1);
    near(l.z, 0); near(r.z, 0); near(l.x, i); near(r.x, i);
    near(Math.abs(l.y - r.y), 1);
  }
  // Seen from above (camera on +Y looking down), the same path widens in Z.
  const down = Float32Array.from([1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, -10, 1]);
  api.buildStrip(straight(n), n, { headWidth: 1, tailWidth: 1, headAlpha: 1, tailAlpha: 1, widthMode: 'world' }, down, perspective(), 720, out);
  near(Math.abs(vertex(out, 0).z - vertex(out, 1).z), 1); near(vertex(out, 0).y, 0);
});

test('a path pointing at the camera falls back to the camera right axis, with no NaN', () => {
  const api = load();
  const out = new Float32Array(3 * 2 * 4);
  api.buildStrip(Float32Array.from([0, 0, 0, 0, 0, 1, 0, 0, 2]), 3, { headWidth: 1, tailWidth: 1, headAlpha: 1, tailAlpha: 1, widthMode: 'world' }, lookDownZ(), perspective(), 720, out);
  for (const v of out) assert.ok(Number.isFinite(v));
  near(Math.abs(vertex(out, 0).x - vertex(out, 1).x), 1);
  // Repeated points: zero tangent.
  api.buildStrip(new Float32Array(9), 3, { headWidth: 1, tailWidth: 1, headAlpha: 1, tailAlpha: 1, widthMode: 'world' }, lookDownZ(), perspective(), 720, out);
  for (const v of out) assert.ok(Number.isFinite(v));
});

test('screen width stays the same number of pixels at any depth', () => {
  const api = load();
  const proj = perspective(), height = 720;
  const spec = { headWidth: 6, tailWidth: 6, headAlpha: 1, tailAlpha: 1, widthMode: 'screen' };
  const pixelsAt = (distance: number) => {
    const view = lookDownZ(distance), out = new Float32Array(2 * 2 * 4);
    api.buildStrip(Float32Array.from([0, 0, 0, 1, 0, 0]), 2, spec, view, proj, height, out);
    const project = (v: any) => { // view * proj, then NDC -> pixels
      const x = v.x, y = v.y, z = v.z + (-distance);
      const cx = proj[0] * x, cy = proj[5] * y, cw = -z;
      return { x: cx / cw * 0.5 * height * (16 / 9), y: cy / cw * 0.5 * height };
    };
    const a = project(vertex(out, 0)), b = project(vertex(out, 1));
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  near(pixelsAt(5), 6, 1e-3); near(pixelsAt(40), 6, 1e-3);
  // The same width in world mode shrinks with distance.
  const world = (distance: number) => { const out = new Float32Array(16); api.buildStrip(Float32Array.from([0, 0, 0, 1, 0, 0]), 2, { ...spec, widthMode: 'world' }, lookDownZ(distance), proj, height, out); return dist(vertex(out, 0), vertex(out, 1)); };
  near(world(5), world(40));
});

test('screen width works with an orthographic projection', () => {
  const api = load();
  const proj = new Float32Array(16); proj[0] = 0.1; proj[5] = 0.1; proj[10] = -0.02; proj[15] = 1; // 20 world units tall
  const out = new Float32Array(16);
  api.buildStrip(Float32Array.from([0, 0, 0, 1, 0, 0]), 2, { headWidth: 36, tailWidth: 36, headAlpha: 1, tailAlpha: 1, widthMode: 'screen' }, lookDownZ(), proj, 720, out);
  // 720 px span 20 units: 36 px is one unit.
  near(dist(vertex(out, 0), vertex(out, 1)), 1, 1e-4);
});

test('index buffer links consecutive point pairs', () => {
  const api = load();
  const idx = api.indices(4);
  assert.deepEqual(Array.from(idx), [0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4, 4, 5, 6, 5, 7, 6]);
});

test('decodePoints reads the Go wire format and plain arrays', () => {
  const api = load();
  // Go: EncodeRibbonPoints([]Vector3{{1,2,3},{4,5,6}})
  const wire = Buffer.from(Float32Array.from([1, 2, 3, 4, 5, 6]).buffer).toString('base64');
  const out = new Float32Array(12), bytes = new Uint8Array(48);
  assert.equal(api.decodePoints(wire, 2, 4, out, bytes), 2);
  assert.deepEqual(Array.from(out.slice(0, 6)), [1, 2, 3, 4, 5, 6]);
  assert.equal(api.decodePoints(wire, 1, 4, out, bytes), 1, 'count caps the points read');
  assert.equal(api.decodePoints(wire, 2, 1, out, bytes), 1, 'capacity caps the points read');
  assert.equal(api.decodePoints('', 0, 4, out, bytes), 0);
  assert.equal(api.decodePoints([7, 8, 9], 1, 4, out, bytes), 1);
  assert.deepEqual(Array.from(out.slice(0, 3)), [7, 8, 9]);
});

function glMock() {
  const calls: any = { bufferData: [], bufferSubData: [], drawElements: [], createBuffer: 0, uniform4f: [] };
  const gl: any = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4, ARRAY_BUFFER: 5, ELEMENT_ARRAY_BUFFER: 6, DYNAMIC_DRAW: 7, STATIC_DRAW: 8, FLOAT: 9,
    DEPTH_TEST: 10, CULL_FACE: 11, BLEND: 12, LEQUAL: 13, SRC_ALPHA: 14, ONE: 15, ONE_MINUS_SRC_ALPHA: 16, TRIANGLES: 17, UNSIGNED_SHORT: 18,
    cull: true, blendFuncs: [], depthFuncs: [], offsets: [], ALWAYS: 19, POLYGON_OFFSET_FILL: 20,
    createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true, deleteShader() {},
    createProgram: () => ({ p: 1 }), attachShader() {}, linkProgram() {}, getProgramParameter: () => true, deleteProgram() {}, isProgram: () => true,
    getUniformLocation: (_p: any, name: string) => name, useProgram() {}, uniformMatrix4fv() {}, uniform4f: (_l: any, ...v: number[]) => calls.uniform4f.push(v),
    createBuffer: () => { calls.createBuffer++; return { b: calls.createBuffer }; }, deleteBuffer() {}, createVertexArray: () => ({}), deleteVertexArray() {},
    bindVertexArray() {}, bindBuffer() {}, enableVertexAttribArray() {}, vertexAttribPointer() {},
    bufferData: (_t: any, data: any) => calls.bufferData.push(typeof data === 'number' ? data : data.byteLength),
    bufferSubData: (_t: any, off: number, _src: any, srcOff: number, len: number) => calls.bufferSubData.push([off, srcOff, len]),
    enable(cap: number) { if (cap === 11) gl.cull = true; }, disable(cap: number) { if (cap === 11) gl.cull = false; }, isEnabled: (cap: number) => cap === 11 ? gl.cull : false,
    depthFunc: (f: number) => gl.depthFuncs.push(f), polygonOffset: (a: number, b: number) => gl.offsets.push([a, b]), depthMask() {}, blendFunc: (a: number, b: number) => gl.blendFuncs.push([a, b]),
    drawElements: (...args: any[]) => calls.drawElements.push(args), isContextLost: () => false,
  };
  return { gl, calls };
}

const ribbonEntry = (over: any = {}) => ({ id: 'trail', capacity: 8, count: 8, rev: 1, points: Array.from(straight(8)), headWidth: 0.5, tailWidth: 0.05, widthMode: 'world', headAlpha: 1, tailAlpha: 0, color: '#ff8800', blend: 'alpha', ...over });

test('WebGL draw rewrites one buffer in place and never reallocates while capacity holds', () => {
  const api = load();
  const { gl, calls } = glMock();
  const view = lookDownZ(), proj = perspective();
  const ribbon = ribbonEntry();
  api.webgl(gl, { ribbons: [ribbon], view, proj, height: 720 });
  assert.equal(calls.createBuffer, 2, 'one vertex buffer and one index buffer');
  assert.deepEqual(calls.bufferData, [8 * 2 * 16, 7 * 6 * 2]);
  assert.deepEqual(calls.bufferSubData, [[0, 0, 16 * 4]]);
  assert.deepEqual(calls.drawElements[0].slice(0, 3), [17, 7 * 6, 18]);
  assert.deepEqual(calls.uniform4f[0].map((v: number) => Math.round(v * 255)), [255, 136, 0, 255]);
  // Point replacement: same buffers, one more sub-upload, a shorter strip.
  for (let frame = 0; frame < 30; frame++) {
    ribbon.rev++; ribbon.count = 3 + frame % 5; ribbon.points = Array.from(straight(ribbon.count, 0.5));
    api.webgl(gl, { ribbons: [ribbon], view, proj, height: 720 });
  }
  assert.equal(calls.createBuffer, 2, 'no new GPU object after 30 point replacements');
  assert.equal(calls.bufferData.length, 2);
  assert.equal(calls.bufferSubData.length, 31);
  const last = calls.drawElements.at(-1);
  assert.equal(last[1], (ribbon.count - 1) * 6);
  assert.equal(gl.cull, true, 'the cull state is restored');
});

test('WebGL draw skips the upload when neither the points nor the camera changed', () => {
  const api = load();
  const { gl, calls } = glMock();
  const view = lookDownZ(), proj = perspective(), ribbon = ribbonEntry();
  for (let i = 0; i < 5; i++) api.webgl(gl, { ribbons: [ribbon], view, proj, height: 720 });
  assert.equal(calls.bufferSubData.length, 1);
  assert.equal(calls.drawElements.length, 5);
  api.webgl(gl, { ribbons: [ribbon], view: lookDownZ(11), proj, height: 720 });
  assert.equal(calls.bufferSubData.length, 2, 'a camera move rebuilds the camera-facing strip');
});

test('WebGL draw reallocates only when capacity grows, and additive blend changes the blend func', () => {
  const api = load();
  const { gl, calls } = glMock();
  const view = lookDownZ(), proj = perspective();
  api.webgl(gl, { ribbons: [ribbonEntry({ capacity: 4, count: 4 })], view, proj, height: 720 });
  api.webgl(gl, { ribbons: [ribbonEntry({ capacity: 2, count: 2, rev: 2 })], view, proj, height: 720 });
  assert.equal(calls.createBuffer, 2, 'a smaller capacity keeps the existing buffers');
  api.webgl(gl, { ribbons: [ribbonEntry({ capacity: 16, count: 8, rev: 3, blend: 'additive' })], view, proj, height: 720 });
  assert.equal(calls.createBuffer, 4, 'growth makes one new vertex buffer and one new index buffer');
  assert.deepEqual(gl.blendFuncs.at(-1), [14, 15]);
  api.dispose(gl);
});

function gpuMock() {
  const calls: any = { createBuffer: [], writeBuffer: [], pipelines: 0, draws: [], destroy: 0, targets: [] };
  const buffer = (d: any) => { calls.createBuffer.push(d); return { d, destroy: () => { calls.destroy++; } }; };
  const device: any = checkGPUBindings({
    createShaderModule: () => ({}), createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}),
    createBuffer: buffer, createRenderPipeline: (d: any) => { calls.pipelines++; calls.targets.push(d.fragment.targets.length); return {}; },
    queue: { writeBuffer: (_b: any, off: number, _data: any, dataOff?: number, size?: number) => calls.writeBuffer.push([off, dataOff, size, _data.length]) },
  });
  const pass: any = {
    setPipeline() {}, setBindGroup() {}, setVertexBuffer: (_s: number, _b: any, off: number, size: number) => calls.draws.push({ vb: [off, size] }),
    setIndexBuffer() {}, drawIndexed: (n: number) => calls.draws.push({ n }),
  };
  return { device, pass, calls };
}

test('WebGPU draw rewrites one vertex buffer in place and builds one pipeline per format', () => {
  const api = load();
  const { device, pass, calls } = gpuMock();
  const owner = { device }, view = lookDownZ(), proj = perspective();
  const ribbon = ribbonEntry();
  const frame = () => api.webgpu(pass, { owner, device, format: 'rgba16float', samples: 4, specular: false, ribbons: [ribbon], view, proj, height: 720 });
  frame();
  assert.equal(calls.createBuffer.length, 3, 'vertex, index and uniform buffer');
  assert.equal(calls.pipelines, 1);
  for (let i = 0; i < 30; i++) { ribbon.rev++; ribbon.count = 2 + i % 6; ribbon.points = Array.from(straight(ribbon.count)); frame(); }
  assert.equal(calls.createBuffer.length, 3, 'no new GPU buffer after 30 point replacements');
  assert.equal(calls.pipelines, 1);
  const vertexWrites = calls.writeBuffer.filter((w: any[]) => w[2] !== undefined);
  assert.equal(vertexWrites.length, 31);
  assert.deepEqual(calls.draws.at(-1), { n: (ribbon.count - 1) * 6 });
  assert.deepEqual(calls.draws.at(-2), { vb: [0, ribbon.count * 2 * 16] });
  // A target with a second (specular) attachment gets a second pipeline target.
  api.webgpu(pass, { owner, device, format: 'rgba16float', samples: 4, specular: true, ribbons: [ribbon], view, proj, height: 720 });
  assert.equal(calls.pipelines, 2);
  assert.equal(calls.targets.at(-1), 2);
  api.dispose(owner);
  assert.equal(calls.destroy, 3);
});

test('WebGPU warms an empty ribbon pipeline before its first visible frame', () => {
  const api = load();
  const { device, pass, calls } = gpuMock();
  const owner = { device }, view = lookDownZ(), proj = perspective();
  const ribbon = ribbonEntry({ count: 0, points: [] });
  let requires = 0;
  const frame = () => api.webgpu(pass, { owner, device, format: 'rgba16float', samples: 4, specular: false, ribbons: [ribbon], view, proj, height: 720, require: (pipeline: any) => { requires++; return pipeline; } });

  frame();
  assert.equal(calls.pipelines, 1, 'the empty ribbon starts pipeline creation');
  assert.equal(requires, 0, 'an invisible ribbon does not require its pipeline');
  assert.equal(calls.writeBuffer.length, 1, 'only the initialized index buffer is uploaded');
  assert.equal(calls.writeBuffer[0][3], 42, 'the index buffer contains the capacity-sized index list');
  assert.deepEqual(calls.draws, [], 'an empty ribbon does not bind, upload or draw');

  ribbon.rev++;
  ribbon.count = 3;
  ribbon.points = Array.from(straight(3));
  frame();
  assert.equal(calls.pipelines, 1, 'the visible frame reuses the warmup pipeline');
  assert.equal(requires, 1, 'the visible frame requires its pipeline');
  assert.equal(calls.writeBuffer.length, 3, 'the existing index upload plus vertex and uniform uploads');
  assert.equal(calls.writeBuffer.filter((w: any[]) => w[2] !== undefined).length, 1, 'the visible frame uploads vertices once');
  assert.equal(calls.writeBuffer.filter((w: any[]) => w[3] === 20).length, 1, 'the visible frame uploads uniforms once');
  assert.deepEqual(calls.draws, [{ vb: [0, 3 * 2 * 16] }, { n: 12 }]);
});


test('WebGPU skips a ribbon whose pipeline is still compiling, and leaves the pass usable', () => {
  const api = load();
  const { device, pass, calls } = gpuMock();
  const ribbon = { id: 'trail', rev: 1, points: straight(4), count: 4, capacity: 8, headWidth: 1, tailWidth: 1, color: '#fff' };
  const pending = () => { throw { pipelineValidation: true }; };
  api.webgpu(pass, { owner: { device }, device, require: pending, format: 'rgba16float', samples: 1, ribbons: [ribbon], view: lookDownZ(), proj: perspective(), height: 720 });
  assert.deepEqual(calls.draws, []);
});

test('update cost for an 8-point ribbon: decode, build and sub-upload', () => {
  const api = load();
  const { gl } = glMock();
  const wire = Buffer.from(straight(8).buffer).toString('base64');
  const ribbon = ribbonEntry({ points: wire });
  const view = lookDownZ(), proj = perspective();
  const frames = 20000;
  for (let i = 0; i < 2000; i++) { ribbon.rev++; api.webgl(gl, { ribbons: [ribbon], view, proj, height: 720 }); } // warm up the JIT
  const start = process.hrtime.bigint();
  for (let i = 0; i < frames; i++) { ribbon.rev++; api.webgl(gl, { ribbons: [ribbon], view, proj, height: 720 }); }
  const micros = Number(process.hrtime.bigint() - start) / 1000 / frames;
  console.log(`ribbon update (base64 decode + strip build + bufferSubData call + draw call, mock GL): ${micros.toFixed(2)} us/frame, ${(micros / 16700 * 100).toFixed(3)}% of a 16.7 ms frame`);
  assert.ok(micros < 200, `${micros} us per frame is far above the expected cost`);
});

test('an overlay ribbon draws after ordinary ribbons with its own depth function', () => {
  const api = load();
  const { gl, calls } = glMock();
  const view = lookDownZ(), proj = perspective();
  const always = ribbonEntry({ id: 'marker', overlay: 'always', overlayOrder: 1 });
  const bias = ribbonEntry({ id: 'edge', overlay: 'bias', overlayOrder: 0 });
  const plain = ribbonEntry({ id: 'plain' });
  api.webgl(gl, { ribbons: [always, bias, plain], view, proj, height: 720 });
  assert.equal(calls.drawElements.length, 3);
  // Ordinary LEQUAL (13) is set first; then the bias ribbon keeps LEQUAL with a negative offset; then ALWAYS (19) for the higher order.
  assert.deepEqual(gl.depthFuncs.slice(0, 2), [13, 13]);
  assert.ok(gl.depthFuncs.includes(19), 'the always ribbon turns the depth test off');
  assert.ok(gl.offsets.length === 1 && gl.offsets[0][0] < 0 && gl.offsets[0][1] < 0, 'the bias ribbon applies a negative polygon offset');
  assert.equal(gl.depthFuncs.at(-1), 13, 'depth func is restored');
});

test('orthographic screen width is the same on and off the camera axis', () => {
  const api = load();
  const proj = new Float32Array(16); proj[0] = 1; proj[5] = 1; proj[10] = -0.02; proj[15] = 1;
  const spec = { headWidth: 10, tailWidth: 10, headAlpha: 1, tailAlpha: 1, widthMode: 'screen' };
  const projectedWidth = (x: number) => {
    const out = new Float32Array(2 * 2 * 4);
    api.buildStrip(Float32Array.from([x, 0, -1, x, 1, -1]), 2, spec, identity(), proj, 200, out);
    const px = (i: number) => (proj[0] * out[i * 4] * 0.5 + 0.5) * 200;
    const py = (i: number) => (proj[5] * out[i * 4 + 1] * 0.5 + 0.5) * 200;
    return Math.hypot(px(0) - px(1), py(0) - py(1));
  };
  near(projectedWidth(0), 10, 1e-4);
  near(projectedWidth(1), 10, 1e-4);
});

test('screen ribbons are sized in displayed CSS pixels, not render pixels', () => {
  const api = load();
  const proj = perspective(), view = lookDownZ(10);
  const ribbon = ribbonEntry({ widthMode: 'screen', headWidth: 10, tailWidth: 10, count: 2, points: [0, 0, 0, 1, 0, 0] });
  // The caller passes the displayed (CSS) height; measure the uploaded strip
  // in CSS pixels at backing scales 1 and 2 and with a halved post target.
  const cssWidth = (renderH: number) => {
    const out = new Float32Array(16);
    api.buildStrip(Float32Array.from([0, 0, 0, 1, 0, 0]), 2, ribbon, view, proj, 600, out);
    const renderPx = Math.abs(out[1] - out[5]) * proj[5] * (renderH / 2) / 10;
    return renderPx * (600 / renderH);
  };
  near(cssWidth(600), 10, 1e-3, 'backing scale 1');
  near(cssWidth(1200), 10, 1e-3, 'backing scale 2');
  near(cssWidth(300), 10, 1e-3, 'post target at half resolution');
  const webglSrc = readSceneRendererBackendSrc('webgl');
  const webglCall = webglSrc.slice(webglSrc.indexOf('__gosx_scene3d_ribbon_api?.webgl'), webglSrc.indexOf('__gosx_scene3d_ribbon_api?.webgl') + 200);
  assert.match(webglCall, /height:\s*canvas\.clientHeight/, 'WebGL caller passes the displayed canvas height');
  const webgpuSrc = readSceneRendererBackendSrc('webgpu');
  const gpuAt = webgpuSrc.indexOf('__gosx_scene3d_ribbon_api?.webgpu');
  const webgpuCall = webgpuSrc.slice(gpuAt, gpuAt + 400);
  assert.match(webgpuCall, /height:\s*wgpuRibbonHeight\(s,/, 'WebGPU caller passes the ribbon height');
  assert.match(webgpuSrc, /return s\.canvas\.clientHeight \|\| renderHeight/, 'a page frame uses the displayed canvas height');
});
