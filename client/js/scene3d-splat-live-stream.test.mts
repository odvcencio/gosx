import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene3DSplatController } from '../runtime/scene3d/splat-runtime.ts';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const camera = { viewMatrix: identity, projMatrix: identity, viewProjMatrix: identity, viewport: [640, 360] };
const node = {
  id: 'city', src: '/points.bin', stream: {
    manifest: '/index.json',
    budget: { maxResidentBytes: 512, maxUploadBytesPerFrame: 112, maxConcurrentLoads: 1, maxRequestsPerFrame: 1 },
    segments: [{ segmentId: 4, edit: { opacity: 0.5 } }],
  },
};
const manifest = {
  version: 1, count: 3,
  pages: [
    { id: 0, offset: 0, count: 1, min: [-0.3, -0.3, -0.3], max: [0.3, 0.3, 0.3], shScale: 0, children: [1] },
    { id: 1, offset: 48, count: 1, min: [-0.2, -0.2, -0.2], max: [0.2, 0.2, 0.2], shScale: 0, children: [2] },
    { id: 2, offset: 96, count: 1, min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1], shScale: 0, children: null },
  ],
};

function pageBytes(): ArrayBuffer {
  const bytes = new ArrayBuffer(48), view = new DataView(bytes);
  view.setFloat32(12, 0.01, true); view.setFloat32(16, 0.01, true); view.setFloat32(20, 0.01, true);
  view.setInt8(27, 127); view.setUint8(31, 255); view.setUint32(32, 4, true);
  return bytes;
}
function rangedResponse(start: number, body = pageBytes()): Response {
  return new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${start}-${start + body.byteLength - 1}/144` } });
}
const tick = async (controller: Scene3DSplatController, frame: number): Promise<void> => {
  await controller.render(camera, { frame });
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
};

test('live splat stream progressively requests and uploads visible pages within frame budgets', async () => {
  const requests: Array<{ url: string; range: string | null; signal: AbortSignal | undefined }> = [];
  const uploaded: number[] = [], selected: Array<Array<{ start: number; count: number }>> = [], uploadFrames: number[] = [], opacities: number[] = [];
  let frame = 0, fullBinaryRequests = 0, disposed = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input), headers = new Headers(init?.headers);
    requests.push({ url, range: headers.get('Range'), signal: init?.signal as AbortSignal | undefined });
    if (url === '/index.json') return new Response(JSON.stringify(manifest), { status: 200 });
    if (!headers.has('Range')) { fullBinaryRequests++; return new Response(new ArrayBuffer(144)); }
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range')!);
    assert.ok(match, 'page requests must specify a bounded byte range');
    const start = Number(match![1]);
    return rangedResponse(start);
  };
  const renderer = {
    uploadPage(start: number, page: any) { uploaded.push(start); opacities.push(page.opacities[0]); uploadFrames.push(frame); },
    selectPages(ranges: Array<{ start: number; count: number }>) { selected.push(ranges); },
    prepareFrame() {}, render() {}, dispose() { disposed++; },
  };
  const controller = new Scene3DSplatController({
    device: { limits: { maxStorageBufferBindingSize: 4096 } }, fetchFn,
    createWebGPURenderer: (_device, cloud) => { assert.equal(cloud.count, 2, 'renderer receives a two-record capacity cloud'); return renderer; },
  });
  controller.syncFromSceneIR([node] as any);
  for (frame = 0; frame < 12; frame++) await tick(controller, frame);
  assert.deepEqual(uploaded, [0, 1], 'root and one child fill both point slots');
  assert.deepEqual(requests.filter(r => r.url === '/points.bin').map(r => r.range), ['bytes=0-47', 'bytes=48-95']);
  assert.equal(controller.stats().totalSplats, 2);
  assert.equal(Math.max(...uploadFrames.map((f, i) => uploaded.filter((_, j) => uploadFrames[j] === f).length)), 1);
  assert.deepEqual(opacities, opacities.map(() => 0.5), 'segment edit opacity is applied');
  assert.equal(fullBinaryRequests, 0);
  assert.ok(requests.filter(r => r.url === '/points.bin').every(r => r.range !== null));
  const before = requests.length;
  for (frame = 12; frame < 16; frame++) await tick(controller, frame);
  assert.equal(requests.length, before, 'unchanged view does not refetch pages');
  assert.ok(selected.length > 0);
  controller.dispose();
  assert.equal(disposed, 1);
});

test('removing a streamed splat aborts pending requests and disposes its renderer', async () => {
  let signal: AbortSignal | undefined, disposed = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    if (String(input) === '/index.json') return new Response(JSON.stringify(manifest));
    signal = init?.signal as AbortSignal;
    return new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  };
  const controller = new Scene3DSplatController({ device: { limits: { maxStorageBufferBindingSize: 4096 } }, fetchFn,
    createWebGPURenderer: () => ({ uploadPage() {}, selectPages() {}, prepareFrame() {}, render() {}, dispose() { disposed++; } }) });
  controller.syncFromSceneIR([node] as any);
  await tick(controller, 0);
  controller.syncFromSceneIR([]);
  assert.equal(signal?.aborted, true);
  controller.dispose();
  assert.equal(disposed, 1);
});

test('malformed range responses are rejected and invisible streams issue no requests', async () => {
  let binaryRequests = 0;
  const fetchFn: typeof fetch = async input => {
    if (String(input) === '/index.json') return new Response(JSON.stringify(manifest));
    binaryRequests++;
    return new Response(pageBytes(), { status: 206, headers: { 'Content-Range': 'bytes 900-947/144' } });
  };
  const controller = new Scene3DSplatController({ device: { limits: { maxStorageBufferBindingSize: 4096 } }, fetchFn,
    createWebGPURenderer: () => ({ uploadPage() {}, selectPages() {}, prepareFrame() {}, render() {}, dispose() {} }) });
  controller.syncFromSceneIR([{ ...node, visible: false }] as any);
  for (let frame = 0; frame < 3; frame++) await tick(controller, frame);
  assert.equal(binaryRequests, 0, 'zero visible streams do not fetch point data');
  controller.syncFromSceneIR([node] as any);
  for (let frame = 3; frame < 8; frame++) await tick(controller, frame);
  assert.equal(binaryRequests, 1, 'invalid range response does not trigger repeated full downloads');
  controller.dispose();
});
