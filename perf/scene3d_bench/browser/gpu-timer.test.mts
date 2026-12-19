import test from 'node:test';
import assert from 'node:assert/strict';
import { installTimer } from './gpu-timer.mts';

test('reports unsupported when WebGPU is absent', async () => {
  const old = globalThis.navigator;
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    const timer = installTimer();
    timer.begin(0); timer.end();
    assert.deepEqual(await timer.resolve(), { ms: null, reason: 'timestamp-query unsupported or no WebGPU device', passCount: 0 });
    timer.dispose();
  } finally {
    if (old === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: old });
  }
});

test('requests timestamp feature and resolves timestamped passes', async () => {
  const oldNavigator = globalThis.navigator;
  const oldUsage = globalThis.GPUBufferUsage;
  const oldMap = globalThis.GPUMapMode;
  let requested;
  let queryCount;
  const querySet = { destroy() {} };
  const values = new BigUint64Array([1000000n, 3000000n]);
  const submitted = [], marks = [];
  const device = {
    features: new Set(['timestamp-query']),
    queue: { async onSubmittedWorkDone() {}, submit(buffers) { submitted.push(buffers); } },
    createQuerySet(desc) { queryCount = desc.count; return querySet; },
    createCommandEncoder() {
      return {
        beginRenderPass(desc) { this.passDescriptor = desc; return {}; },
        beginComputePass(desc) { marks.push(desc.timestampWrites); return { end() {} }; },
        resolveQuerySet() {}, copyBufferToBuffer() {}, finish() { return {}; },
      };
    },
    createBuffer() {
      return { async mapAsync() {}, getMappedRange() { return values.buffer.slice(0); }, unmap() {}, destroy() {} };
    },
  };
  const adapter = { features: new Set(['timestamp-query']), requestDevice(options) { requested = options; return Promise.resolve(device); } };
  const gpu = { requestAdapter: async () => adapter };
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { gpu } });
    globalThis.GPUBufferUsage = { QUERY_RESOLVE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8 };
    globalThis.GPUMapMode = { READ: 1 };
    const timer = installTimer();
    const gotAdapter = await gpu.requestAdapter();
    await gotAdapter.requestDevice({ requiredFeatures: ['other'], label: 'kept' });
    assert.deepEqual(requested.requiredFeatures.sort(), ['other', 'timestamp-query']);
    assert.equal(requested.label, 'kept');
    timer.begin(7);
    const encoder = device.createCommandEncoder();
    const ownWrites = {querySet:{},beginningOfPassWriteIndex:2,endOfPassWriteIndex:3};
    encoder.beginRenderPass({colorAttachments:[],timestampWrites:ownWrites});
    const command = encoder.finish();
    device.queue.submit([command]);
    timer.end();
    assert.equal(encoder.passDescriptor.timestampWrites,ownWrites);
    assert.equal(submitted[0][1],command);
    assert.deepEqual(marks,[{querySet,endOfPassWriteIndex:0},{querySet,beginningOfPassWriteIndex:1}]);
    const result = await timer.resolve();
    assert.deepEqual(result, { ms: [2], reason: '', passCount: 1 });
    assert.equal(queryCount, 4096);
    timer.dispose();
  } finally {
    if (oldNavigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: oldNavigator });
    if (oldUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = oldUsage;
    if (oldMap === undefined) delete globalThis.GPUMapMode; else globalThis.GPUMapMode = oldMap;
  }
});

test('a measured frame with no WebGPU device does not supply a timing', async () => {
  const timer = installTimer();
  timer.begin(0);
  timer.end();
  assert.equal((await timer.resolve()).ms,null);
  timer.dispose();
});
