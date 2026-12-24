// A two-view frame advances splat deforms exactly once on each backend. The
// renderer draws the two views against a recording splat API; what it passed is
// then replayed into the real splat mount bridge, counting solver steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { createSplatMountBridge, gosxScene3DSplatAPI as splats } from '../runtime/scene3d/splat-mount-bridge.ts';
import { ElasticTetCageSolver } from '../runtime/scene3d/splat-deform.ts';
import { parseSplatPLY } from '../runtime/scene3d/splat-ply.ts';

const { createWebGLRendererForPost, createBoardWebGPUHarness, makeWebGLBundleWithCustomPost } =
  createRequire(import.meta.url)('./runtime-test-harness.ts');

const ply = new TextEncoder().encode('ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty float scale_0\nproperty float scale_1\nproperty float scale_2\nproperty float rot_0\nproperty float rot_1\nproperty float rot_2\nproperty float rot_3\nproperty float opacity\nend_header\n1 2 3 0 0 0 1 0 0 0 0\n').buffer;

function stepsFor(method: 'drawWebGL' | 'prepareWebGPU', calls: any[]): number {
  const id = 'xr-splat-' + method;
  const entry = { node: { id: 'a', deformable: { enabled: true } }, cloud: parseSplatPLY(ply), pass: { updateCloud() {} } };
  createSplatMountBridge({ sceneId: id, controller: {
    getVisibleEntries: () => [entry], getActiveEntry: () => entry, setBackendContext: () => false,
    syncFromSceneIR() {}, preloadVisible() {}, prepareWebGPUSync() {}, drawWebGLSync() {}, dispose() {},
  } as any });
  splats.poke(id, 'a');
  const step = ElasticTetCageSolver.prototype.step;
  let steps = 0;
  ElasticTetCageSolver.prototype.step = function (dt) { steps++; return step.call(this, dt); };
  try {
    for (const frameMeta of calls) {
      const opts = { bundle: { splats: [{ kind: 'splat', id: 'a', src: '/a.ply' }] }, canvas: { id }, frameMeta };
      if (method === 'drawWebGL') splats.drawWebGL({}, opts);
      else splats.prepareWebGPU({}, opts);
    }
  } finally {
    ElasticTetCageSolver.prototype.step = step;
    splats.dispose(id);
  }
  return steps;
}

function twoViews(F32: Float32ArrayConstructor, target: any) {
  const matrix = new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]);
  const projection = new F32([1.2, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.1, 0]);
  return [0, 64].map((x) => ({ viewMatrix: matrix, projectionMatrix: projection, viewport: { x, y: 0, width: 64, height: 64 }, target }));
}

test('WebGL2: two views step splat deforms once', () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const gl = h.canvas.getContext('webgl2');
  gl.scissor ||= () => {};
  const calls: any[] = [];
  h.env.context.__gosx_scene3d_splat_api = { drawWebGL: (_gl: any, opts: any) => calls.push(opts.frameMeta) };
  const bundle = makeWebGLBundleWithCustomPost();
  bundle.postEffects = [];
  try {
    h.renderer.render(bundle, { width: 320, height: 180 }, { dt: 0.016, views: twoViews(vm.runInContext('Float32Array', h.env.context), null) });
  } finally { h.renderer.dispose(); }
  assert.equal(calls.length, 2, 'splats draw once per view');
  assert.equal(stepsFor('drawWebGL', calls), 1);
});

test('WebGPU: two views step splat deforms once', async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  // The fake device's render pass has no setViewport.
  const device = h.fake.device, createEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (descriptor: any) => {
    const encoder = createEncoder(descriptor), begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (pass: any) => Object.assign(begin(pass), { setViewport() {} });
    return encoder;
  };
  const calls: any[] = [];
  h.env.context.__gosx_scene3d_splat_api = { prepareWebGPU: (_encoder: any, opts: any) => calls.push(opts.frameMeta) };
  const bundle = makeWebGLBundleWithCustomPost();
  bundle.postEffects = [];
  const views = twoViews(vm.runInContext('Float32Array', h.env.context), { colorView: {}, format: 'bgra8unorm' });
  for (let i = 0; i < 20 && calls.length < 2; i++) {
    calls.length = 0;
    h.renderer.render(bundle, { width: 320, height: 180 }, { dt: 0.016, views });
    await new Promise((resolve) => setImmediate(resolve));
  }
  h.renderer.dispose();
  assert.equal(calls.length, 2, 'splats prepare once per view');
  assert.equal(stepsFor('prepareWebGPU', calls), 1);
});
