import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createSplatMountBridge, gosxScene3DSplatAPI } from '../runtime/scene3d/splat-mount-bridge.ts';
import { createWebGPUSplatPass } from '../runtime/scene3d/splat-wgpu.ts';
import { parseSplatPLY } from '../runtime/scene3d/splat-ply.ts';
import {
  Scene3DSplatController, composeTransformMatrix, reorientGaussianSplats, selectSplatBackend,
  type SplatCameraState, type SplatNodeSnapshot,
} from '../runtime/scene3d/splat-runtime.ts';
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const camera: SplatCameraState = { viewMatrix: identity, projMatrix: identity, viewport: [640, 480], upAxis: 'y' };
function syntheticPLY(): ArrayBuffer {
  const text = 'ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty float scale_0\nproperty float scale_1\nproperty float scale_2\nproperty float rot_0\nproperty float rot_1\nproperty float rot_2\nproperty float rot_3\nproperty float opacity\nend_header\n1 2 3 0 0 0 1 0 0 0 0\n';
  return new TextEncoder().encode(text).buffer;
}
function response(buffer = syntheticPLY()): Response {
  return { ok: true, status: 200, arrayBuffer: async () => buffer } as Response;
}
function mockPass(onRender: (args: any[]) => void = () => {}) {
  return { render: (...args: any[]) => onRender(args), dispose() {} };
}

test('selects GPU, WebGL2, remote, then none based on available capability', () => {
  assert.equal(selectSplatBackend({ gpuDevice: {} }), 'webgpu');
  assert.equal(selectSplatBackend({ webgl2: {} }), 'webgl2');
  assert.equal(selectSplatBackend({ microcosmEndpoint: 'https://render.test' }), 'microcosm-http');
  assert.equal(selectSplatBackend({}), 'none');
});

test('composes column-major translation, rotation, and scale', () => {
  const matrix = composeTransformMatrix([2, 3, 4], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [2, 3, 4]);
  const expectedRotation = [0, 2, 0, 0];
  Array.from(matrix.slice(0, 4)).forEach((value, index) => assert.ok(Math.abs(value - expectedRotation[index]) < 1e-6));
  Array.from(matrix.slice(4, 8)).forEach((value, index) => assert.ok(Math.abs(value - [-3, 0, 0, 0][index]) < 1e-6));
  assert.deepEqual(Array.from(matrix.slice(8, 12)), [0, 0, 4, 0]);
  assert.deepEqual(Array.from(matrix.slice(12)), [2, 3, 4, 1]);
});

test('reorients an already parsed cloud without mutating the cached source', async () => {
  const controller = new Scene3DSplatController({ fetchFn: async () => response(), gl: {} });
  await controller.initRenderer();
  // Exercise through an injected renderer to inspect the transformed asset.
  let positions: number[] = [];
  const axisController = new Scene3DSplatController({ fetchFn: async () => response(), gl: {}, createWebGL2Renderer: (_gl, cloud) => { positions = Array.from(cloud.positions); return mockPass(); } });
  await axisController.initRenderer();
  axisController.upsertNode({ id: 'z', src: '/cloud.ply', upAxis: 'z' });
  await axisController.render(camera);
  assert.deepEqual(positions, [1, 3, -2]);
  const source = (await import('../runtime/scene3d/splat-ply.ts')).parseSplatPLY(syntheticPLY());
  const rotated = reorientGaussianSplats(source, '-z');
  assert.deepEqual(Array.from(source.positions), [1, 2, 3]);
  assert.deepEqual(Array.from(rotated.positions), [1, -3, 2]);
  assert.deepEqual(Array.from(rotated.scales), Array.from(source.scales));
  assert.ok(Math.abs(rotated.quats[0]! - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(rotated.quats[1]! - Math.SQRT1_2) < 1e-6);
  controller.dispose(); axisController.dispose();
});

test('loads and caches a PLY, applies CRDT-like add, patch, remove updates, and renders visible nodes', async () => {
  let fetchCount = 0, passCount = 0, renders = 0, disposed = 0;
  let builtPosition: number[] = [];
  const controller = new Scene3DSplatController({
    fetchFn: async () => { fetchCount++; return response(); }, gl: {},
    createWebGL2Renderer: (_gl, cloud) => { passCount++; builtPosition = Array.from(cloud.positions); return { render: () => renders++, dispose: () => disposed++ }; },
  });
  assert.equal(await controller.initRenderer(), 'webgl2');
  const node: SplatNodeSnapshot = { id: 'a', src: '/a.ply', transform: { position: [10, 0, 0], scale: [2, 2, 2] } };
  controller.syncFromSceneIR([node, { id: 'b', src: '/a.ply', visible: false }]);
  await controller.render(camera);
  assert.equal(fetchCount, 1, 'same URL fetch is deduplicated and cached');
  assert.deepEqual(builtPosition, [12, 4, 6]);
  assert.equal(renders, 1, 'invisible node is not rendered');
  assert.deepEqual(controller.stats(), { backend: 'webgl2', cachedAssets: 1, activeNodes: 2, totalSplats: 1, lastRenderMS: controller.stats().lastRenderMS });

  controller.upsertNode({ id: 'a', src: '/a.ply', transform: { position: [20, 0, 0] } });
  await controller.render(camera);
  assert.equal(fetchCount, 1);
  assert.deepEqual(builtPosition, [22, 4, 6]);
  assert.equal(passCount, 2);
  assert.equal(disposed, 1);
  controller.removeNode('a');
  controller.removeNode('b');
  assert.equal(controller.stats().cachedAssets, 0, 'last reference releases source bytes and parsed records');
  assert.equal(controller.stats().activeNodes, 0);
  assert.equal(disposed, 2);
  controller.dispose();
});

test('deduplicates concurrent PLY fetches and aborts a request when its last node is removed', async () => {
  let fetches = 0, signal: AbortSignal | undefined;
  const fetchFn: typeof fetch = async (_input, init) => {
    fetches++; signal = init?.signal as AbortSignal;
    return await new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  };
  const controller = new Scene3DSplatController({ fetchFn, gl: {}, createWebGL2Renderer: () => mockPass() });
  await controller.initRenderer();
  controller.syncFromSceneIR([{ id: 'one', src: '/shared.ply' }, { id: 'two', src: '/shared.ply' }]);
  const rendering = controller.render(camera);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetches, 1);
  controller.removeNode('one');
  assert.equal(signal?.aborted, false, 'request stays alive while a duplicate node is active');
  controller.removeNode('two');
  assert.equal(signal?.aborted, true);
  await rendering.catch(() => {});
  controller.dispose();
});

test('prefers WebGPU and WebGL2 renderer factories and passes camera matrices', async () => {
  let webgpuArgs: any[] = [], webglArgs: any[] = [];
  const gpuController = new Scene3DSplatController({
    gpu: { requestAdapter: async () => ({ requestDevice: async () => ({ device: true }) }) }, gl: {}, fetchFn: async () => response(),
    createWebGPURenderer: (_device, cloud) => { assert.equal(cloud.count, 1); return mockPass((args) => { webgpuArgs = args; }); },
  });
  assert.equal(await gpuController.initRenderer(), 'webgpu');
  gpuController.upsertNode({ id: 'gpu', src: '/gpu.ply' });
  const target = { pass: true };
  await gpuController.render(camera, target);
  assert.equal(webgpuArgs[0], target);
  assert.deepEqual(webgpuArgs[1].view, Array.from(identity));

  const glController = new Scene3DSplatController({ gl: {}, fetchFn: async () => response(), createWebGL2Renderer: () => mockPass((args) => { webglArgs = args; }) });
  assert.equal(await glController.initRenderer(), 'webgl2');
  glController.upsertNode({ id: 'gl', src: '/gl.ply' });
  await glController.render(camera);
  assert.equal(webglArgs[0].viewport[0], 640);
  gpuController.dispose(); glController.dispose();
});

test('WebGPU splat sort dirtying writes world camera position and transform updates reuse parsed clouds', async () => {
  const writes: Array<{ label: string; data: Float32Array | Uint32Array }> = [];
  const device: any = checkGPUBindings({
    queue: { writeBuffer(buffer: any, _offset: number, data: Float32Array | Uint32Array) { writes.push({ label: buffer.label, data: data.slice() }); } },
    createBuffer(descriptor: any) { return { ...descriptor, destroy() {} }; },
    createBindGroupLayout(descriptor: any) { return descriptor; },
    createPipelineLayout(descriptor: any) { return descriptor; },
    createBindGroup(descriptor: any) { return { ...descriptor, layout: descriptor.layout }; },
    createShaderModule(descriptor: any) { return descriptor; },
    createComputePipeline(descriptor: any) { return descriptor; },
  });
  const cloud = parseSplatPLY(syntheticPLY());
  const splatPass = createWebGPUSplatPass(device, 'bgra8unorm', cloud);
  let computePasses = 0;
  const encoder = { beginComputePass() { computePasses++; return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }; } };
  const view = new Float32Array(identity);
  view[12] = -3; view[13] = -4; view[14] = -5;
  const uniforms = { view: Array.from(view), viewProj: Array.from(view), focal: [320, 240] as [number, number], viewport: [640, 480] as [number, number] };
  splatPass.prepareFrame(encoder, uniforms, uniforms.viewProj, uniforms.view);
  const cameraWrite = writes.find((write) => write.label === 'gaussian-splat-camera')!;
  assert.deepEqual(Array.from(cameraWrite.data.slice(36, 39)), [3, 4, 5], 'camera uniform stores world-space camPos');
  const initialComputePasses = computePasses;
  splatPass.prepareFrame(encoder, uniforms, uniforms.viewProj, uniforms.view);
  assert.equal(computePasses, initialComputePasses, 'unchanged view reuses the sort');
  splatPass.markSortDirty();
  splatPass.prepareFrame(encoder, uniforms, uniforms.viewProj, uniforms.view);
  assert.ok(computePasses > initialComputePasses, 'markSortDirty schedules sorting again');
  splatPass.dispose();

  const preparedEncoders: any[] = [], transformedPositions: number[][] = [];
  const controller = new Scene3DSplatController({
    device: {}, fetchFn: async () => response(),
    createWebGPURenderer: (_device, transformedCloud) => {
      transformedPositions.push(Array.from(transformedCloud.positions));
      return { prepareFrame(prepareEncoder: any) { preparedEncoders.push(prepareEncoder); }, render() {}, dispose() {} };
    },
  });
  controller.upsertNode({ id: 'cached', src: '/cached.ply' });
  const target = { end() {} };
  await controller.render(camera, target);
  assert.equal(preparedEncoders[0], undefined, 'a render pass target is not used as the compute encoder');
  await controller.render(camera, target, encoder);
  assert.equal(preparedEncoders[1], encoder, 'an explicit compute encoder is forwarded');
  const parsed = (controller as any).parsed.get('/cached.ply');
  controller.upsertNode({ id: 'cached', src: '/cached.ply', transform: { position: [10, 0, 0] } });
  await controller.render(camera, target);
  assert.equal((controller as any).parsed.get('/cached.ply'), parsed, 'transform-only update reuses its parsed source cloud');
  assert.deepEqual(transformedPositions[transformedPositions.length - 1], [11, 2, 3]);
  controller.dispose();
});


test('uses the microcosm HTTP render endpoint when no local GPU context exists', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const controller = new Scene3DSplatController({
    microcosmEndpoint: 'https://microcosm.test/',
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) } as Response;
    }) as typeof fetch,
  });
  assert.equal(await controller.initRenderer(), 'microcosm-http');
  controller.upsertNode({ id: 'remote', src: 'https://assets.test/a.ply', visible: true });
  await controller.render(camera);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://microcosm.test/v1/render');
  assert.equal(calls[0].init?.method, 'POST');
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.splats[0].id, 'remote');
  assert.equal(body.camera.viewport[0], 640);
  assert.equal(controller.stats().backend, 'microcosm-http');
  controller.dispose();
});


test('mount bridge syncs splat nodes and disposes its controller exactly once', () => {
  let active = 0;
  const bridge = createSplatMountBridge({ controller: {
    initRenderer: async () => 'webgpu', syncFromSceneIR(nodes: any[]) { active = nodes.length; },
    attachSharedPass() {}, render: async () => {}, dispose() { active = -1; },
  } as any });
  bridge.sync({ nodes: [{ kind: 'splat', id: 's', src: '/s.ply' }] });
  assert.equal(active, 1);
  bridge.dispose(); bridge.dispose();
  assert.equal(active, -1);
});
test('a scene asks for a frame when a splat is built, and for no more after that', async () => {
  let builds = 0, frames = 0, drawn = 0;
  const gl = {};
  const controller = new Scene3DSplatController({
    gl, fetchFn: async () => response(),
    createWebGL2Renderer: () => { builds++; return mockPass(() => { drawn++; }); },
  });
  createSplatMountBridge({ sceneId: 'still', gl, controller });
  // The mount draws a frame, syncs, and draws again only when it is asked to.
  const settle = async (splats: any[]) => {
    let asked = true;
    const before = frames;
    while (asked && frames - before < 20) {
      asked = false; frames++;
      gosxScene3DSplatAPI.drawWebGL(gl, { owner: gl, canvas: { id: 'still' }, bundle: { splats }, view: identity, proj: identity, width: 64, height: 64 });
      gosxScene3DSplatAPI.syncMount({ id: 'still' }, null, { gl }, { splats }, () => { asked = true; });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return frames - before;
  };
  const cloud = { kind: 'splat', id: 'a', src: '/a.ply' };
  assert.ok(await settle([cloud]) < 5, 'the first cloud');
  assert.deepEqual([builds, drawn > 0], [1, true]);
  assert.equal(await settle([cloud]), 1, 'nothing changed');
  assert.ok(await settle([{ ...cloud, tint: '#00ff00' }]) < 5, 'a changed cloud');
  assert.equal(builds, 2);
  gosxScene3DSplatAPI.dispose('still');
});
test('dispose aborts requests, releases passes, and is safe when repeated', async () => {
  let signal: AbortSignal | undefined, disposed = 0;
  const controller = new Scene3DSplatController({ gl: {}, fetchFn: async (_input, init) => { signal = init?.signal as AbortSignal; return response(); }, createWebGL2Renderer: () => ({ render() {}, dispose() { disposed++; } }) });
  await controller.initRenderer();
  controller.upsertNode({ id: 'dispose', src: '/dispose.ply' });
  await controller.render(camera);
  controller.dispose(); controller.dispose();
  assert.equal(disposed, 1);
  assert.equal(signal?.aborted, false, 'completed requests do not need cancellation');
  assert.equal(controller.stats().activeNodes, 0);
});

test('splat controller loads trained lighting once and cancels obsolete model requests', async () => {
  const global = globalThis as any;
  const runtime = global.window ?? global;
  const oldML = runtime.__gosx_scene3d_neural_mll_api, oldRelight = runtime.__gosx_scene3d_splat_relight_api;
  const requests: AbortSignal[] = [];
  const calls: unknown[] = [];
  runtime.__gosx_scene3d_splat_relight_api = {};
  runtime.__gosx_scene3d_neural_mll_api = {
    async loadMLShaderBytes(url: string, signal: AbortSignal) {
      requests.push(signal);
      if (url === '/slow.mll') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return new Uint8Array([1, 2, 3]);
    },
  };
  const controller = new Scene3DSplatController({
    device: {}, fetchFn: async () => response(),
    createWebGPURenderer: () => ({
      ...mockPass(),
      setRelighting(bytes, options) { calls.push([bytes, options]); return true; },
    }),
  });
  try {
    const node = { id: 'test', src: '/test.ply', relight: { model: '/light.mll', intrinsicMix: 0.7 } };
    controller.syncFromSceneIR([node]);
    controller.syncFromSceneIR([node]);
    await controller.render(camera, {});
    assert.equal(requests.length, 1);
    assert.deepEqual(calls, [[new Uint8Array([1, 2, 3]), node.relight]]);
    controller.upsertNode({ ...node, relight: { model: '/slow.mll' } });
    const pending = controller.render(camera, {});
    await new Promise(resolve => setImmediate(resolve));
    controller.removeNode(node.id);
    await pending;
    assert.equal(requests[1]!.aborted, true);
    assert.equal(calls.length, 1);
  } finally {
    controller.dispose();
    runtime.__gosx_scene3d_neural_mll_api = oldML;
    runtime.__gosx_scene3d_splat_relight_api = oldRelight;
  }
});

test('disposes a renderer and skips drawing when deferred model relighting loses node ownership', async () => {
  const global = globalThis as any;
  const hadWindow = Object.prototype.hasOwnProperty.call(global, 'window');
  const oldWindow = global.window;
  const runtime = oldWindow ?? global;
  const oldML = runtime.__gosx_scene3d_neural_mll_api;
  const oldRelight = runtime.__gosx_scene3d_splat_relight_api;
  global.window = runtime;
  try {
    for (const action of ['remove', 'replace', 'dispose'] as const) {
      let startLoading!: () => void, finishLoading!: () => void;
      const loadingStarted = new Promise<void>((resolve) => { startLoading = resolve; });
      const deferredLoading = new Promise<void>((resolve) => { finishLoading = resolve; });
      runtime.__gosx_scene3d_splat_relight_api = {};
      runtime.__gosx_scene3d_neural_mll_api = {
        async loadMLShaderBytes() { startLoading(); await deferredLoading; return new Uint8Array([1, 2, 3]); },
      };
      let created = 0, rendered = 0, disposed = 0;
      const controller = new Scene3DSplatController({
        device: {}, fetchFn: async () => response(),
        createWebGPURenderer: () => {
          created++;
          return { render() { rendered++; }, setRelighting() { return true; }, dispose() { disposed++; } };
        },
      });
      const node = { id: `deferred-${action}`, src: `/${action}.ply`, relight: { model: '/deferred.mll' } };
      controller.upsertNode(node);
      const rendering = controller.render(camera, {});
      await loadingStarted;
      if (action === 'remove') controller.removeNode(node.id);
      else if (action === 'replace') controller.upsertNode({ ...node, src: '/replacement.ply' });
      else controller.dispose();
      finishLoading();
      await rendering;
      assert.deepEqual({ created, rendered, disposed }, { created: 1, rendered: 0, disposed: 1 }, `${action} must release the stale pass without drawing it`);
      controller.dispose();
    }
  } finally {
    runtime.__gosx_scene3d_neural_mll_api = oldML;
    runtime.__gosx_scene3d_splat_relight_api = oldRelight;
    if (hadWindow) global.window = oldWindow;
    else delete global.window;
  }
});

/** Two points at x=0 and x=2 with spherical harmonics of degree 3. */
function shPLY(): ArrayBuffer {
  const names = ['x', 'y', 'z', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3', 'opacity',
    'f_dc_0', 'f_dc_1', 'f_dc_2', ...Array.from({ length: 45 }, (_, i) => `f_rest_${i}`)];
  const row = (x: number) => [x, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, ...Array(45).fill(0.5)].join(' ');
  const header = ['ply', 'format ascii 1.0', 'element vertex 2', ...names.map(name => `property float ${name}`), 'end_header'];
  return new TextEncoder().encode([...header, row(0), row(2), ''].join('\n')).buffer;
}

async function preparedCloud(node: Partial<SplatNodeSnapshot>): Promise<any> {
  let built: any;
  const controller = new Scene3DSplatController({
    gl: {}, fetchFn: async () => response(shPLY()),
    createWebGL2Renderer: (_gl, cloud) => { built = cloud; return mockPass(); },
  });
  controller.upsertNode({ id: 's', src: '/sh.ply', ...node });
  await controller.render(camera);
  return built;
}

const near = (actual: ArrayLike<number>, expected: number[], name: string) => {
  assert.equal(actual.length, expected.length, name);
  expected.forEach((value, i) => assert.ok(Math.abs(actual[i]! - value) < 1e-5, `${name}: ${Array.from(actual)} != ${expected}`));
};

test('splat settings change the cloud that is drawn', async () => {
  const runtime = globalThis as any, oldWindow = runtime.window;
  runtime.window = { __gosx_scene3d_api: { sceneColorRGBA: (value: string, fallback: number[]) => value === 'rgba(255,0,0,0.5)' ? [1, 0, 0, 0.5] : fallback } };
  const color = 0.5 + 0.28209479177387814;
  const cases: Array<[string, Partial<SplatNodeSnapshot>, (cloud: any) => void]> = [
    ['nothing set', {}, c => { near(c.opacities, [0.5, 0.5], 'opacity'); near(c.scales, [1, 1, 1, 1, 1, 1], 'scale'); assert.equal(c.shBands, 3); }],
    ['opacity', { opacity: 0.5 }, c => near(c.opacities, [0.25, 0.25], 'opacity')],
    ['opacity zero', { opacity: 1e-30 }, c => near(c.opacities, [0, 0], 'opacity')],
    ['point scale', { pointScale: 2 }, c => near(c.scales, [2, 2, 2, 2, 2, 2], 'scale')],
    ['tint', { tint: 'rgba(255,0,0,0.5)' }, c => {
      near(c.colors, [color, 0, 0, color, 0, 0], 'colors'); near(c.opacities, [0.25, 0.25], 'opacity');
      assert.equal(c.shRest[0], 0.5); assert.equal(c.shRest[15], 0, 'green coefficients are tinted out');
    }],
    ['sh degree', { shDegree: 1 }, c => assert.equal(c.shBands, 1)],
    ['sh none', { shDegree: -1 }, c => assert.equal(c.shBands, 0)],
    ['clip max', { clipMax: [1, 1, 1] }, c => { near(c.opacities, [0.5, 0], 'opacity'); near(c.scales, [1, 1, 1, 0, 0, 0], 'scale'); near(c.positions, [0, 0, 0, 0, 0, 0], 'clipped points move into the box'); }],
    ['clip min', { clipMin: [1, -1, -1] }, c => near(c.opacities, [0, 0.5], 'opacity')],
  ];
  try {
    for (const [name, node, check] of cases) {
      const cloud = await preparedCloud(node);
      assert.ok(cloud, name);
      check(cloud);
    }
  } finally { runtime.window = oldWindow; }
});

test('a changed splat setting rebuilds the pass from the parsed cloud', async () => {
  let fetches = 0, passes = 0;
  const controller = new Scene3DSplatController({
    gl: {}, fetchFn: async () => { fetches++; return response(); },
    createWebGL2Renderer: () => { passes++; return mockPass(); },
  });
  const node: SplatNodeSnapshot = { id: 'a', src: '/a.ply', transform: {} };
  const changes: Array<Partial<SplatNodeSnapshot>> = [{}, { opacity: 0.5 }, { tint: '#ff0000' }, { shDegree: 1 }, { pointScale: 2 }, { clipMin: [0, 0, 0] }, { clipMax: [9, 9, 9] }, { x: 3 },
    { deformable: { enabled: true, youngsModulus: 4e5 } }, { deformable: { enabled: true, youngsModulus: 12000 } }, { deformable: undefined }];
  let state = node;
  for (const [i, change] of changes.entries()) {
    state = { ...state, ...change };
    controller.syncFromSceneIR([state]);
    await controller.render(camera);
    assert.equal(passes, i + 1, JSON.stringify(change));
  }
  assert.equal(fetches, 1);
  controller.dispose();
});

test('a parent matrix moves a splat without rebuilding it', async () => {
  let passes = 0, view: number[] = [];
  const controller = new Scene3DSplatController({
    gl: {}, fetchFn: async () => response(),
    createWebGL2Renderer: () => { passes++; return mockPass((args) => { view = args[0].view; }); },
  });
  controller.upsertNode({ id: 'a', src: '/a.ply', parentNode: 'p' });
  for (const x of [5, 7]) {
    controller.setParents([{ id: 'a', src: '/a.ply', parentWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1] }]);
    await controller.render(camera);
    assert.deepEqual([view[12], view[13], view[14]], [x, 0, 0]);
  }
  assert.equal(passes, 1);
  controller.dispose();
});

test('splat commands change the splat list of the scene state', () => {
  const state: any = { splats: [{ id: 'a', src: '/a.ply', x: 1, parentNode: 'p', transform: {}, opacity: 0.5 }] };
  const cases: Array<[string, 'create' | 'patch' | 'transform', string, any, any]> = [
    ['create', 'create', 'b', { props: { id: 'b', src: '/b.ply', x: 2 } }, { transform: {}, id: 'b', src: '/b.ply', x: 2 }],
    ['create canonical', 'create', 'c', { props: { id: 'c', splat: { src: '/c.ply' }, transform: { x: 4 } } }, { src: '/c.ply', id: 'c', transform: { x: 4 } }],
    ['patch replaces the settings and keeps the place', 'patch', 'a', { src: '/n.ply', tint: '#fff' }, { id: 'a', x: 1, parentNode: 'p', transform: {}, src: '/n.ply', tint: '#fff' }],
    ['transform', 'transform', 'a', { x: 0, y: 3, scaleX: 0 }, { id: 'a', x: 1, parentNode: 'p', transform: { x: 0, y: 3, scaleX: 0 }, src: '/n.ply', tint: '#fff' }],
  ];
  for (const [name, verb, id, data, want] of cases) {
    gosxScene3DSplatAPI.command(state, verb, id, data);
    assert.deepEqual(state.splats.find((s: any) => s.id === id), want, name);
  }
  gosxScene3DSplatAPI.command(state, 'remove', 'a');
  assert.deepEqual(state.splats.map((s: any) => s.id), ['b', 'c']);
});

test('a zero scale in a transform patch leaves the scale unset', async () => {
  const cloud = await preparedCloud({ transform: { scaleX: 0, scaleY: 0, scaleZ: 0 } });
  near(cloud.scales, [1, 1, 1, 1, 1, 1], 'scale');
});

test('a tint may be any colour the shared scene parser reads', async () => {
  const runtime = globalThis as any, oldWindow = runtime.window;
  // A canvas keeps its colour when the new one is not CSS.
  let fill = '#000000';
  const shared: any = vm.createContext({ document: { createElement: () => ({ getContext: () => ({
    get fillStyle() { return fill; },
    set fillStyle(value: string) { if (value === 'blue') fill = '#0000ff'; else if (value.startsWith('#')) fill = value; },
  }) }) } });
  for (const name of ['10-runtime-scene-utils.ts', '11-scene-math.ts']) {
    vm.runInContext(fs.readFileSync(new URL('./bootstrap-src/' + name, import.meta.url), 'utf8'), shared, { filename: name });
  }
  runtime.window = { __gosx_scene3d_api: { sceneColorRGBA: shared.sceneColorRGBA } };
  try {
    const color = 0.5 + 0.28209479177387814;
    near((await preparedCloud({ tint: 'blue' })).colors, [0, 0, color, 0, 0, color], 'named colour');
    near((await preparedCloud({ tint: 'bleu' })).colors, Array(6).fill(color), 'not a colour');
  } finally { runtime.window = oldWindow; }
});

// The scene core's command switch, with the splat chunk not yet loaded.
function coreWithoutSplatChunk() {
  let arrive!: () => void, fail!: (error: Error) => void;
  const loading = new Promise<void>((resolve, reject) => { arrive = resolve; fail = reject; });
  const context: any = vm.createContext({ window: {}, console, Float32Array, Map, Set, WeakMap, Promise });
  for (const name of ['10-runtime-primitives.ts', '10-runtime-scene-utils.ts',
    '11-scene-math.ts', '12-scene-geometry.ts', '13-scene-material.ts', '10-runtime-scene-core.ts']) {
    let text = fs.readFileSync(new URL('./bootstrap-src/' + name, import.meta.url), 'utf8');
    if (name === '10-runtime-scene-core.ts') text = text.slice(0, text.indexOf('// Scene3D shared API'));
    vm.runInContext(text, context, { filename: name });
  }
  context.ensureSceneGatedFeatureLoaded = () => loading.then(() => { context.window.__gosx_scene3d_splat_api = gosxScene3DSplatAPI; });
  vm.runInContext('state = { objects: new Map([["victim", {}], ["other", {}]]), labels: new Map(), sprites: new Map(), lights: new Map(), html: new Map(), models: new Map(), splats: [], groups: [] }', context);
  const run = (expression: string) => vm.runInContext(expression, context);
  return { run, arrive, fail };
}

test('commands for other objects are not held for the splat chunk', async () => {
  for (const loads of [true, false]) {
    const core = coreWithoutSplatChunk();
    const applied = core.run(`applySceneCommands(state, [
      { kind: 0, objectId: "new", data: { kind: "splat", props: { id: "new", src: "/a.ply" } } },
      { kind: 0, objectId: "gone", data: { kind: "splat", props: { id: "gone", src: "/b.ply" } } },
      { kind: 1, objectId: "gone" },
      { kind: 1, objectId: "victim" },
      { kind: 2, objectId: "new", data: { y: 2 } },
    ])`);
    assert.equal(core.run('state.objects.has("victim")'), false, 'a mesh is removed at once');
    loads ? core.arrive() : core.fail(new Error('no chunk'));
    await applied;
    assert.equal(core.run('JSON.stringify(state.splats.map(s => [s.id, s.transform.y]))'), JSON.stringify(loads ? [['new', 2]] : []));
    core.run('applySceneCommands(state, [{ kind: 1, objectId: "other" }])');
    assert.equal(core.run('state.objects.size'), 0);
  }
});

test('a frame without a parented splat does not walk the scene for parents', () => {
  const core = coreWithoutSplatChunk();
  core.run('state.groups = [{ id: "g" }]; state.objects.values = () => { throw new Error("objects copied") }');
  assert.equal(core.run('sceneStateSplats(state, 0).length'), 0);
  assert.equal(core.run('state.splats = [{ id: "a", transform: {} }]; sceneStateSplats(state, 0).length'), 1);
});

test('a drawn splat takes its own poster away, whatever its ID holds', () => {
  for (const id of ['plain', 'say "hi"', 'back\\slash', 'a]b']) {
    const gone: string[] = [];
    const poster = (name: string) => ({ getAttribute: () => name, remove() { gone.push(name); } });
    const posters = [poster('other'), poster(id)], element = {
      id: 'drawn-' + id,
      // As in a browser: a quote ends the value, and a backslash takes the next character as it is.
      querySelector(selector: string) {
        if (!selector.includes('=')) return posters[0];
        const value = /^\[[\w-]+="((?:[^"\\]|\\.)*)"\]$/.exec(selector)?.[1];
        if (value === undefined) throw new SyntaxError(selector + ' is not a valid selector');
        return posters.find((item) => item.getAttribute() === value.replace(/\\(.)/g, '$1')) || null;
      },
      querySelectorAll: () => posters,
    };
    const controller = new Scene3DSplatController({ fetchFn: async () => response() });
    createSplatMountBridge({ controller, ownerKey: element.id, sceneId: element.id });
    gosxScene3DSplatAPI.syncMount(element, null, null, { splats: ['other', id].map((id) => ({ id, src: '/a.ply' })) }, () => {});
    controller.onDrawn!(id);
    assert.deepEqual(gone, [id]);
    gosxScene3DSplatAPI.dispose(element.id);
  }
});

test('the poster goes when its splat is removed or hidden before it is drawn', () => {
  for (const splats of [[], [{ id: 'a', src: '/a.ply', visible: false }]]) {
    let removed = 0;
    const poster = { getAttribute: () => 'a', remove() { removed++; } };
    const element = { id: 'poster-' + splats.length, querySelector: () => removed ? null : poster };
    gosxScene3DSplatAPI.syncMount(element, null, null, { splats }, () => {});
    assert.equal(removed, 1, JSON.stringify(splats));
    gosxScene3DSplatAPI.dispose(element.id);
  }
});
