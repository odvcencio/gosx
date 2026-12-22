// WebGPU multi-view rendering (frameMeta.views): each eye is drawn with its own
// matrices and ends up in its own target, as a WebXR session hands them over.
// Uses a fake device; no headset.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const { createBoardWebGPUHarness, makeWebGLBundleWithCustomPost } = createRequire(import.meta.url)('./runtime-test-harness.ts');

test('each eye renders with its own matrices into its own target', async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const F32 = vm.runInContext('Float32Array', h.env.context);
  const events: string[] = [];
  const has = (data: any, matrix: Float32Array) => {
    if (!(data?.length >= 16)) return false;
    for (let at = 0; at + 16 <= data.length; at += 4) if (matrix.every((value, i) => data[at + i] === value)) return true;
    return false;
  };
  const views = [0.25, -0.25].map((x, eye) => ({
    viewMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, -5, 1]),
    projectionMatrix: new F32([1.2, 0, 0, 0, 0, 1.5, 0, 0, x, 0, -1.001, -1, 0, 0, -0.1, 0]),
    viewport: { x: eye * 64, y: 0, width: 64, height: 64 },
    target: { colorView: { eye }, format: 'bgra8unorm' },
  }));
  const device = h.fake.device;
  const write = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (buffer: any, offset: number, data: any, ...rest: any[]) => {
    views.forEach((view, eye) => { if (has(data, view.viewMatrix)) events.push('matrix' + eye); });
    return write(buffer, offset, data, ...rest);
  };
  const createEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (descriptor: any) => {
    const encoder = createEncoder(descriptor), begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (pass: any) => {
      const eye = pass.colorAttachments?.[0]?.view?.eye;
      if (eye !== undefined) events.push('target' + eye);
      return Object.assign(begin(pass), { setViewport() {} });
    };
    return encoder;
  };
  const bundle = makeWebGLBundleWithCustomPost();
  bundle.postEffects = [];
  try {
    for (let i = 0; i < 20 && !events.includes('target1'); i++) {
      events.length = 0;
      h.renderer.render(bundle, { width: 320, height: 180 }, { views });
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally { h.renderer.dispose(); }
  // Each eye's matrix is written before the pass that fills that eye's target.
  const order = events.filter((event, i) => event !== events[i - 1]);
  assert.deepEqual(order, ['matrix0', 'target0', 'matrix1', 'target1']);
});
