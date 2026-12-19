import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene3DSplatController } from '../runtime/scene3d/splat-runtime.ts';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const leftCamera = camera(-4);
const manifest = {
  version: 1, count: 3,
  pages: [
    { id: 0, offset: 0, count: 1, min: [-6, -2, -5], max: [6, 2, 1], shScale: 0, children: [1, 2] },
    { id: 1, offset: 48, count: 1, min: [-4.1, -0.1, -0.1], max: [-3.9, 0.1, 0.1], shScale: 0, children: null },
    { id: 2, offset: 96, count: 1, min: [3.9, -0.1, -0.1], max: [4.1, 0.1, 0.1], shScale: 0, children: null },
  ],
};
const node = {
  id: 'paging', src: '/paging.bin', stream: { manifest: '/paging.json', budget: {
    maxResidentBytes: 512, maxUploadBytesPerFrame: 112, maxConcurrentLoads: 1, maxRequestsPerFrame: 1,
  } },
};
function bytes(start: number): ArrayBuffer {
  const result = new ArrayBuffer(48), view = new DataView(result);
  view.setFloat32(0, start === 0 ? 0 : start === 48 ? -4 : 4, true);
  view.setFloat32(12, 0.01, true); view.setFloat32(16, 0.01, true); view.setFloat32(20, 0.01, true);
  view.setInt8(27, 127); view.setUint8(28, start); view.setUint8(31, 255);
  return result;
}
function response(start: number): Response {
  return new Response(bytes(start), { status: 206, headers: { 'Content-Range': `bytes ${start}-${start + 47}/144` } });
}
function camera(x = 0) {
  const view = identity.slice(), vp = identity.slice();
  view[12] = -x; vp[12] = -x;
  return { viewMatrix: view, projMatrix: identity, viewProjMatrix: vp, viewport: [640, 360] };
}
async function tick(controller: Scene3DSplatController, frame: number, cam = leftCamera): Promise<void> {
  await controller.render(cam, { frame });
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
}

test('stream pages track translated camera with two resident slots and stable range reuse', async () => {
  const requested: string[] = [], uploaded: Array<{ start: number; color: number }> = [], selected: Array<Array<{ start: number; count: number }>> = [];
  const listeners: number[] = [];
  let frame = 0, disposed = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === '/paging.json') return new Response(JSON.stringify(manifest));
    const range = new Headers(init?.headers).get('Range');
    if (range === null) throw new Error('Missing Range header');
    requested.push(range);
    return response(Number(/^bytes=(\d+)-/.exec(range!)![1]));
  };
  const renderer = {
    uploadPage(start: number, cloud: { colors: Float32Array }) { uploaded.push({ start, color: cloud.colors[0]! }); },
    selectPages(ranges: Array<{ start: number; count: number }>) { selected.push(ranges); },
    render() {}, prepareFrame() {}, dispose() { disposed++; },
  };
  const controller = new Scene3DSplatController({
    gl: { MAX_TEXTURE_SIZE: 1024, getParameter: () => 1024 }, fetchFn,
    createWebGL2Renderer: () => renderer,
  });
  controller.syncFromSceneIR([node], () => listeners.push(frame));
  for (frame = 0; frame < 12; frame++) await tick(controller, frame);
  assert.deepEqual(requested, ['bytes=0-47', 'bytes=48-95']);
  assert.deepEqual(uploaded.map(v => v.start), [0, 1]);
  assert.notEqual(uploaded[0]!.color, uploaded[1]!.color);
  assert.equal(controller.stats().totalSplats, 2);
  assert.equal(controller.streamStats('paging')?.capacity, 2);
  assert.equal(controller.streamStats('paging')?.selected, 2);
  assert.ok(listeners.length > 0);
  const stableRequestCount = requested.length;
  for (frame = 12; frame < 15; frame++) await tick(controller, frame);
  assert.equal(requested.length, stableRequestCount, 'stable camera should not request pages');

  for (frame = 15; frame < 28; frame++) await tick(controller, frame, camera(4));
  assert.deepEqual(requested, ['bytes=0-47', 'bytes=48-95', 'bytes=96-143']);
  assert.deepEqual(uploaded.map(v => v.start), [0, 1, 1]);
  assert.ok(selected.length > 0);
  assert.equal(controller.streamStats('paging')?.selected, 2);
  controller.dispose();
  assert.equal(disposed, 1);
});

test('late ranged page response after source swap is ignored', async () => {
  let finish: ((value: Response) => void) | undefined;
  const uploads: number[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    if (String(input).endsWith('.json')) return new Response(JSON.stringify(manifest));
    if (String(input) === '/old.bin') return new Promise<Response>(resolve => { finish = resolve; });
    const range = new Headers(init?.headers).get('Range');
    return response(Number(/^bytes=(\d+)-/.exec(range!)![1]));
  };
  const controller = new Scene3DSplatController({ gl: { MAX_TEXTURE_SIZE: 1024, getParameter: () => 1024 }, fetchFn,
    createWebGL2Renderer: () => ({ uploadPage(start: number) { uploads.push(start); }, selectPages() {}, render() {}, dispose() {} }) });
  controller.syncFromSceneIR([{ ...node, src: '/old.bin' }]);
  await tick(controller, 0);
  assert.ok(finish, 'old request is in flight');
  controller.syncFromSceneIR([{ ...node, src: '/new.bin' }]);
  if (!finish) throw new Error('old request did not start');
  finish(response(0));
  for (let frame = 1; frame < 10; frame++) await tick(controller, frame);
  assert.deepEqual(uploads, [0, 1]);
  assert.equal(controller.streamStats('paging')?.count, 2);
  controller.dispose();
});
