"use strict";

const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const { readBuilt } = require("./built-runtime.ts");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { makeFakeGPUDevice } = require("./runtime-test-harness.ts");

type FakeGPUState = import("./runtime-test-harness.ts").FakeGPUState;
type FakeGPUDevice = import("./runtime-test-harness.ts").FakeGPUDevice;
type FakeGPUBuffer = import("./runtime-test-harness.ts").FakeGPUBuffer;
type FakeGPUCommandEncoder = import("./runtime-test-harness.ts").FakeGPUCommandEncoder;
type GPUUpload = import("./runtime-test-harness.ts").GPUUpload;
interface ClusterCamera { near: number; far: number; }
interface BuiltGrid { reason: string; data: Uint32Array; words: number; cells: number; references: number; }
// A grid that was not built has a reason and none of the other members.
type ClusterGrid = BuiltGrid | { reason: string; data?: undefined; words?: undefined; cells?: undefined; references?: undefined };
type ClusterBuild = (width: number, height: number, camera: ClusterCamera, view: Float32Array, projection: Float32Array,
  lights: Float32Array, count: number, stride: number) => ClusterGrid;
interface ClusterGPUFrame {
  camera: ClusterCamera; width: number; height: number; count: number; lightRevision: number;
  view: Float32Array; projection: Float32Array; timestamps(edge: string): object | null;
  lights: FakeGPUBuffer; frame: FakeGPUBuffer; encoder: FakeGPUCommandEncoder;
}
interface ClusterGPU {
  build(next: ClusterGPUFrame): { cells: number; inputBytes: number; buffer: FakeGPUBuffer } | null;
  dispose(): void;
}
interface ClusterAPI {
  indexBits: number;
  create(indexBits: 16): ClusterBuild;
  create(indexBits?: number): () => { reason: string };
  createGPU(device: object, create: (device: object, kind: string, descriptor: { label: string }) => object,
    validation: Map<object, { ready: boolean; pipeline: object }>): ClusterGPU;
}
// The fake needs only the size of a buffer.
type ElioDevice = Omit<FakeGPUDevice, "createBuffer"> & { createBuffer(desc: { size: number }): FakeGPUBuffer };

const context: import("node:vm").Context & { window: { __gosx_scene3d_clustered_lights_api?: ClusterAPI } } = { window: {}, performance, GPUShaderStage: { COMPUTE: 4 },
  GPUBufferUsage: { STORAGE: 128, UNIFORM: 64, COPY_DST: 8, COPY_SRC: 4 } };
vm.runInNewContext(readBuilt("bootstrap-feature-scene3d-clustered-lights.js"), context);
const gridAPI = context.window.__gosx_scene3d_clustered_lights_api!;
const create = () => gridAPI.create(16);
const stride = 28;
const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

test("Elio reuses the layout uploads and rebuilds on view, light or buffer changes", () => {
  const { device, state }: { device: ElioDevice; state: FakeGPUState } = makeFakeGPUDevice();
  device.limits.maxStorageBufferBindingSize = 2 * 1024 * 1024;
  const validation = new Map();
  const gpu = gridAPI.createGPU(device, (_device, kind, descriptor) => {
    assert.equal(kind, "compute");
    const pipeline = { label: descriptor.label };
    validation.set(pipeline, { ready: false, pipeline });
    return pipeline;
  }, validation);
  const next = {
    camera: { near: .08, far: 164 }, width: 1920, height: 1080, count: 174, lightRevision: 1,
    view: identity.slice(), projection: identity.slice(), timestamps: () => null,
    lights: device.createBuffer({ size: 174 * stride * 4 }), frame: device.createBuffer({ size: 256 }),
    encoder: device.createCommandEncoder(),
  };
  next.projection[11] = -1;
  assert.equal(gpu.build(next), null, "CPU grid can be used while the kernels validate");
  assert.equal(state.computePasses.length, 0);
  for (const entry of validation.values()) entry.ready = true;

  const first = gpu.build(next)!;
  assert.equal(first.cells, 3456);
  assert.equal(first.inputBytes, 192);
  const [params, header] = state.writeBufferCalls;
  assert.equal(params.data.length! * 4, 160);
  assert.deepEqual(Array.from((header.data as GPUUpload).slice(0, 5)), [16, 9, 120, 0, 24]);
  assert.equal(header.data[7], 64, "128 entries in 64 packed words");
  assert.deepEqual(state.computePasses.map(pass => pass.dispatches[0].workgroupCountX), [3, 108]);
  assert.equal(gpu.build(next), first);
  assert.equal(state.computePasses.length, 2);

  next.view[12] = 3;
  assert.equal(gpu.build(next)!.inputBytes, 0, "camera transforms are read from the frame buffer");
  next.lightRevision++;
  assert.equal(gpu.build(next)!.inputBytes, 0, "light records are read from the light buffer");
  assert.equal(state.computePasses.length, 6);
  next.lights = device.createBuffer({ size: 256 * stride * 4 });
  assert.notEqual(gpu.build(next), first);
  assert.equal(state.computePasses.length, 8);
  next.width = 1080;
  assert.equal(gpu.build(next)!.inputBytes, 192);
  assert.equal(first.buffer.destroyed, true, "the larger grid owns a new buffer");
  gpu.dispose();
  const owned = state.buffers.filter(b => b.label?.startsWith("gosx-elio-cluster"));
  assert.equal(owned.length, 4, "the params, the view lights and two grids");
  for (const buffer of owned) assert.equal(buffer.destroyed, true);
});

test("the cluster kernel module exports the native generated WGSL", () => {
  const root = path.join(__dirname, "..", "runtime", "scene3d");
  const source = fs.readFileSync(path.join(root, "clustered-lights-kernel.ts"), "utf8");
  const ts = require("../runtime/node_modules/typescript");
  const module = vm.createContext({});
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, module);
  assert.equal(vm.runInContext("SCENE_ELIO_CLUSTER_GRID_WGSL", module),
    fs.readFileSync(path.join(__dirname, "../../render/bundle/cluster-grid.wgsl"), "utf8"));
});

function pack(lights: number[][]) {
  const data = new Float32Array(lights.length * stride);
  for (const [i, light] of lights.entries()) {
    data.set(light.slice(0, 4), i * stride);
    data[i * stride + 11] = light[4];
    data.set(light.slice(5, 8), i * stride + 4);
    data[i * stride + 15] = light[8] ?? 0;
  }
  return data;
}

function references(result: BuiltGrid, cell: number) {
  const start = result.data[cell + 8], end = result.data[cell + 9];
  const indices = [];
  for (let slot = start; slot < end; slot++) {
    indices.push((result.data[slot >>> 1] >>> ((slot & 1) * 16)) & 0xffff);
  }
  return indices;
}

function transform(matrix: Float32Array, point: number[]) {
  return [0, 1, 2, 3].map(i => matrix[i]*point[0] + matrix[i+4]*point[1] + matrix[i+8]*point[2] + matrix[i+12]*point[3]);
}

function coveringCell(result: BuiltGrid, view: Float32Array, projection: Float32Array, point: number[], w: number, h: number, jitterX: number, jitterY: number) {
  const space = transform(view, [...point, 1]);
  const clip = transform(projection, space);
  const x = (clip[0]/clip[3] * .5 + .5) * w + jitterX;
  const y = (.5 - clip[1]/clip[3] * .5) * h + jitterY;
  const [cols, rows, tile, ortho, slices] = result.data;
  const [near, scale] = new Float32Array(result.data.buffer, 5 * 4, 2);
  const depth = -space[2];
  if (depth < near || depth > 40 || x < 0 || y < 0 || x >= w || y >= h) return -1;
  const layer = Math.min(slices - 1, Math.floor((ortho ? depth - near : Math.log2(depth / near)) * scale));
  return (layer * rows + Math.floor(y / tile)) * cols + Math.floor(x / tile);
}

test("cluster bounds cover finite contributions across perspective, ortho, near plane and jitter", () => {
  let seed = 73;
  function random() { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; }
  const lights = [[0, 0, 0, 0, 0], [0, 0, 0, 1, 99], [0, 0, -4, 2, 0], [0, 0, 0, 5, 2],
    [0, 0, .25, 2, 1.0], [0, 0, 3, 3, 1.5], [0, 0, -45, 2, 8]];
  while (lights.length < 38) {
    lights.push([(random() - .5) * 20, (random() - .5) * 12, -random() * 32, lights.length % 2 + 2, .6 + random() * 4]);
  }
  const data = pack(lights), camera = { near: .1, far: 40 };
  let checked = 0;
  for (const [width, height, angle, ortho] of [[1920, 1080, 0, false], [720, 960, .34, false], [1280, 720, -.29, true]] as const) {
    const view = identity.slice(), projection = identity.slice();
    view[0] = view[10] = Math.cos(angle); view[2] = Math.sin(angle); view[8] = -view[2];
    view[12] = -.23; view[13] = .38; view[14] = -.1;
    projection[0] = ortho ? .1 : height / width;
    projection[5] = ortho ? .16 : 1;
    if (ortho) { projection[12] = .09; projection[13] = -.06; }
    else { projection[8] = .11; projection[9] = -.08; projection[11] = -1; projection[15] = 0; }
    const build = create(), result = build(width, height, camera, view, projection, data, lights.length, stride);
    assert.ok(result.data, result.reason);
    assert.strictEqual(build(width, height, camera, view, projection, data, lights.length, stride), result);
    assert.equal(Math.ceil(result.data[8 + result.cells] / 2), result.words);
    for (let cell = 0; cell < result.cells; cell++) {
      const list = references(result, cell);
      assert.deepEqual(list.slice(0, 4), [0, 1, 2, 3]);
      assert.ok(list.every((index, i) => i === 0 || index > list[i - 1]));
    }
    for (let i = 0; i < 1900; i++) {
      const light = lights[4 + Math.floor(random() * (lights.length - 4))];
      const direction = [random() - .5, random() - .5, random() - .5];
      const radius = light[4] * (.65 + .345 * random()) / Math.hypot(...direction);
      const point = direction.map((axis, n) => light[n] + axis * radius);
      const cell = coveringCell(result, view, projection, point, width, height, random()*2-1, random()*2-1);
      if (cell < 0) continue;
      const list = references(result, cell);
      for (let l = 4; l < lights.length; l++) {
        const [x, y, z, , range] = lights[l];
        if (Math.hypot(point[0]-x, point[1]-y, point[2]-z) < range) {
          assert.ok(list.includes(l), `missing contributing light ${l} in cell ${cell}`);
          checked++;
        }
      }
    }
    data[4 * stride] += .1;
    assert.notStrictEqual(build(width, height, camera, view, projection, data, lights.length, stride), result);
    data[4 * stride] = lights[4][0];
  }
  assert.ok(checked >= 1800, `exercised ${checked} visible contributions`);
});

const f32 = Math.fround;
function dot(a: number[], b: number[]) {
  return f32(f32(f32(a[0] * b[0]) + f32(a[1] * b[1])) + f32(a[2] * b[2]));
}

function normalized(v: number[]) {
  const length = f32(Math.sqrt(dot(v, v)));
  return v.map(x => f32(x / length));
}

function cross(a: number[], b: number[]) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function spotDirection(axis: number[], radial: number[], polar: number) {
  return axis.map((v, i) => v * Math.cos(polar) + radial[i] * Math.sin(polar));
}

function spotPoints(light: number[]) {
  const [x, y, z, , range, dx, dy, dz, angle] = light;
  const origin = [x, y, z], axis = normalized([dx, dy, dz]);
  const right = normalized(cross(axis, Math.abs(axis[1]) > .9 ? [1, 0, 0] : [0, 1, 0]));
  const up = cross(axis, right);
  // Include a cone edge under the allowed cosine error and points on
  // either side of the shader's minimum normalization distance.
  const wideAngle = Math.acos(Math.cos(angle) - 2 ** -11);
  const points = [];
  for (let i = 0; i < 48; i++) {
    const azimuth = i * Math.PI / 24;
    const radial = right.map((v, k) => v * Math.cos(azimuth) + up[k] * Math.sin(azimuth));
    for (const polar of [0, angle * .5, angle * .999, wideAngle - 1e-6]) {
      const ray = spotDirection(axis, radial, polar);
      for (const dist of [.00002, .000098, .000101, range * .3, range * .8, range * .99999]) {
        points.push(ray.map((v, k) => f32(origin[k] + v * dist)));
      }
    }
  }
  return points;
}

function shaderCanLight(spot: number[], p: number[]) {
  const delta = p.map((v, i) => f32(v - spot[i]));
  const distance = f32(Math.sqrt(dot(delta, delta)));
  if (!(distance < spot[4])) return false;
  const L = delta.map(v => f32(v / Math.max(distance, f32(.0001))));
  const cosine = dot(L, normalized(spot.slice(5, 8)));
  return cosine > f32(Math.cos(spot[8]) - 2 ** -11);
}

test("spotlight lists shrink the sphere lists and retain points near the shader cone edge", () => {
  const valid = [
    [0, 0, .04, 3, 2.5, .4, .1, -1.2, .62],
    [.005, .005, -.1002, 3, 2, .35, .85, -1, .013],
    [.1, -.12, -.22, 3, 1.2, 0, 0, -1, .5],
    [-.35, .18, -3.2, 3, 4.5, -2, .4, -.8, .68],
    [2.3, 1.5, -6, 3, 7, -1, -.5, -.25, 1.49],
    [-4.1, 1.3, -8, 3, 4, 3, -1.2, -.5, .88],
    [0, 0, -3.2, 3, 2.4, .8, .2, -.1, .32],
    [3.8, -.4, -2.8, 3, 5.2, -1, .45, -1.5, .7],
  ].map(light => light.map(f32));
  const unchanged = [
    [0, 0, 0, 1, 0],
    [1, 0, -2, 2, 1.2],
    [0, 0, -8, 3, 0, 0, -1, 0, .5],
    [-1, 1, -5, 3, 4, 0, 0, 0, .5],
    [1, .4, -6, 3, 3, 0, 0, -1, 2],
    [2, .7, -7, 3, 3, 0, 0, -1, -.5],
    [0, 0, -2, 3, 1, 0, -.00000001, 0, .5],
    [0, 0, -2, 3, 1, 0, -1, 0, Infinity],
  ];
  const data = pack([...valid, ...unchanged]);
  const sphereData = data.slice();
  for (let i = 0; i < valid.length; i++) sphereData[i * stride + 15] = 0;
  const samples = valid.map(spotPoints);
  const camera = { near: .1, far: 40 };
  let covered = 0;
  for (const [width, height, angle, ortho] of [
    [1920, 1080, 0, false], [960, 1200, .31, false], [1280, 720, -.24, true],
  ] as const) {
    const view = identity.slice(), projection = identity.slice();
    view[0] = view[5] = Math.cos(angle);
    view[1] = Math.sin(angle);
    view[4] = -view[1];
    projection[0] = ortho ? .16 : height / width;
    projection[5] = ortho ? .23 : 1.1;
    if (ortho) { projection[12] = -.12; projection[13] = .09; }
    else { projection[8] = -.06; projection[9] = .04; projection[11] = -1; projection[15] = 0; }
    const count = data.length / stride;
    const build = create(), sphere = create()(width, height, camera, view, projection, sphereData, count, stride);
    const result = build(width, height, camera, view, projection, data, count, stride);
    assert.ok(sphere.data && result.data, result.reason);
    assert.ok(result.references < sphere.references, `${result.references} versus ${sphere.references} references`);
    for (let cell = 0; cell < result.cells; cell++) {
      const list = references(result, cell), old = references(sphere, cell);
      assert.ok(list.every((index, i) => old.includes(index) && (!i || index > list[i - 1])));
      assert.deepEqual(list.filter(i => i >= valid.length), old.filter(i => i >= valid.length));
    }
    for (const [light, points] of samples.entries()) {
      for (const [i, p] of points.entries()) {
        const cell = coveringCell(result, view, projection, p, width, height, (i % 4 - 1.5) * 1.2, (i % 3 - 1) * 1.8);
        if (cell < 0 || !shaderCanLight(valid[light], p)) continue;
        assert.ok(references(result, cell).includes(light), `spotlight ${light} lost contribution in cell ${cell} at ${p}`);
        covered++;
      }
    }
    // Changing the packed direction must invalidate the static grid.
    const moving = data.slice();
    moving[4] *= -1;
    assert.notStrictEqual(build(width, height, camera, view, projection, moving, count, stride), result);
  }
  assert.ok(covered >= 8000, `covered ${covered} shader-positive spotlight samples`);
});

test("sphere culling removes a corner cell covered by the light's broad bounds", () => {
  const lights = Array.from({ length: 16 }, () => [100, 0, -.9, 2, .01]);
  lights[0] = [0, 0, -.9, 2, .62];
  const camera = { near: .25, far: 24.25 }, data = pack(lights), build = create();
  const result = build(128, 128, camera, identity, identity, data, lights.length, stride);
  assert.ok(result.data, result.reason);
  // The top right cell's nearest XY corner is (.469, .469), beyond .62.
  // The cell directly below still reaches the sphere.
  assert.deepEqual(references(result, 3), []);
  assert.deepEqual(references(result, 7), [0]);
  const shiftedProjection = identity.slice();
  shiftedProjection[12] = .25;
  const shifted = build(128, 128, camera, identity, shiftedProjection, data, lights.length, stride) as BuiltGrid;
  assert.deepEqual(references(shifted, 3), [0]);
});

test("cone culling removes a cell inside the range and retains the apex and axis", () => {
  const lights = Array.from({ length: 16 }, () => [100, 0, -1.05, 2, .01]);
  lights[0] = [-.55, 0, -1.05, 3, 1.4, 1, 0, 0, .38];
  const camera = { near: .1, far: 2.5 };
  const build = () => create()(512, 512, camera, identity, identity, pack(lights), lights.length, stride);
  const cone = build();
  lights[0][3] = 2;
  const sphere = build();
  assert.ok(cone.data && sphere.data);
  const slab = 9 * 16 * 16;
  const outsideCone = slab + 4 * 16 + 4;
  assert.deepEqual(references(sphere, outsideCone), [0]);
  assert.deepEqual(references(cone, outsideCone), []);
  assert.deepEqual(references(cone, slab + 7 * 16 + 3), [0]);
  assert.deepEqual(references(cone, slab + 7 * 16 + 6), [0]);
});

test("small, dense and over-budget grids select the whole forward light array", () => {
  const build = create(), camera = { near: .1, far: 55 };
  const data = pack(Array.from({ length: 256 }, () => [0, 2, 0, 2, 0]));
  assert.equal(build(1920, 1080, camera, identity, identity, data, 6, stride).reason, "light-count");
  assert.equal(build(1920, 1080, camera, identity, identity, data, 16, stride).reason, "dense");
  assert.equal(build(1920, 1080, camera, identity, identity, data, 256, stride).reason, "reference-budget");
});

test("packed lists share words across odd spans and clear padding when reusing scratch", () => {
  assert.equal(gridAPI.indexBits, 16);
  assert.equal(gridAPI.create()().reason, "grid-layout");
  assert.equal(gridAPI.create(32)().reason, "grid-layout");
  const build = create(), camera = { near: .25, far: 24.25 };
  const points = Array.from({ length: 16 }, () => [100, 0, -.75, 2, .01]);
  const buildPoints = (data: number[][]) => build(96, 32, camera, identity, identity, pack(data), data.length, stride) as BuiltGrid;
  const empty = buildPoints(points);
  const prefix = 8 + 72 + 1;
  assert.equal(empty.words, prefix);
  assert.equal(empty.data[8 + empty.cells], prefix * 2);
  for (const index of [1, 2, 4]) points[index][4] = 0;
  const large = buildPoints(points);
  assert.notEqual(large.data.buffer, empty.data.buffer);
  assert.deepEqual(references(large, 0), [1, 2, 4]);
  assert.equal(large.data[prefix + 1] >>> 16, 1, "the old high halfword contains a real index");
  for (const index of [1, 2, 4]) points[index][4] = .01;
  points[3][0] = -.67;
  points[5][0] = points[11][0] = .67;
  const odd = buildPoints(points);
  assert.equal(odd.data.buffer, large.data.buffer);
  assert.equal(odd.words, prefix + 2);
  assert.deepEqual([...odd.data.slice(8, 12)], [162, 163, 163, 165]);
  assert.deepEqual([...odd.data.slice(prefix, odd.words)], [0x00050003, 0x0000000b]);
  assert.deepEqual(references(odd, 0), [3]);
  assert.deepEqual(references(odd, 1), []);
  assert.deepEqual(references(odd, 2), [5, 11]);
  assert.deepEqual(references(odd, odd.cells - 1), []);
});

test("packed grids keep large offsets and the largest u16 index without truncation", () => {
  const build = create(), camera = { near: 1, far: 25 };
  const count = 65536, data = new Float32Array(count * stride);
  for (let i = 10921; i < count - 1; i++) {
    data.set([100, 0, -9.5, 2], i * stride);
    data[i * stride + 11] = .01;
  }
  // 10,922 global lights fill 24 slices. One local light fills 16 slices.
  const local = 10921 * stride;
  data[local] = 0;
  data[local + 2] = -9;
  data[local + 11] = 7.5;
  const result = build(32, 32, camera, identity, identity, data, count, stride) as BuiltGrid;
  assert.equal(result.references, 262144);
  assert.equal(result.data[8 + result.cells], 2 * (8 + 24 + 1) + 262144);
  assert.equal(result.words, 8 + 24 + 1 + 131072);
  for (const cell of [0, 1, 23]) {
    const list = references(result, cell);
    assert.equal(list[255], 255);
    assert.equal(list.at(-1), 65535);
    assert.equal(list.includes(10921), cell < 16);
  }
  data[local + stride] = 0;
  assert.equal(build(32, 32, camera, identity, identity, data, count, stride).reason, "reference-budget");
  assert.equal(build(32, 32, camera, identity, identity, data, count + 1, stride).reason, "light-index-limit");
});
