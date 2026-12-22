import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebGPUSplatPass } from '../runtime/scene3d/splat-wgpu.ts';
import { checkGPUBindings } from "./webgpu-binding-check.mts";

test('WebGPU streamed splat pages upload, select, sort, and dispose', () => {
  const buffers: any[] = [];
  const writes: { label: string; offset: number; size: number; data: number[] }[] = [];
  const dispatches: number[] = [];
  const draws: number[][] = [];
  const device: any = checkGPUBindings({
    queue: { writeBuffer(buffer: any, offset: number, source: ArrayBufferView, dataOffset = 0, size?: number) {
      const bytesPerElement = (source as any).BYTES_PER_ELEMENT ?? 1;
      const elementStart = dataOffset;
      const elementCount = size === undefined ? (source as any).length - elementStart : size;
      writes.push({ label: buffer.label, offset, size: elementCount * bytesPerElement,
        data: Array.from(source as Uint32Array | Float32Array).slice(elementStart, elementStart + elementCount) });
    } },
    createBuffer(descriptor: any) { const buffer = { ...descriptor, destroyCount: 0, destroy() { this.destroyCount++; } }; buffers.push(buffer); return buffer; },
    createShaderModule: (descriptor: any) => descriptor,
    createBindGroupLayout: (descriptor: any) => descriptor,
    createPipelineLayout: (descriptor: any) => descriptor,
    createBindGroup: (descriptor: any) => descriptor,
    createRenderPipeline: (descriptor: any) => descriptor,
    createComputePipeline: (descriptor: any) => descriptor,
  });
  const cloud: any = { count: 8192, positions: new Float32Array(), scales: new Float32Array(), quats: new Float32Array(),
    colors: new Float32Array(), opacities: new Float32Array(), shRest: null, shBands: 0,
    center: [0, 0, 0], radius: 0 };
  const pass = createWebGPUSplatPass(device, 'rgba8unorm', cloud, 'depth24plus', 8);
  assert.ok(buffers.length > 0);
  assert.equal(writes.length, 0, 'streaming allocation must not upload the empty initial cloud');
  const page = (start: number, count: number): any => ({ count, positions: new Float32Array(count * 3),
    scales: new Float32Array(count * 3), quats: new Float32Array(count * 4), colors: new Float32Array(count * 3),
    opacities: new Float32Array(count), shBands: 1, shRest: Float32Array.from({ length: count * 9 }, (_, i) => start * 1000 + i),
    center: [0, 0, 0], radius: 1 });
  pass.uploadPage(16, page(16, 2));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map(w => [w.label, w.offset, w.size]), [
    ['gaussian-splats', 16 * 64, 2 * 64], ['gaussian-splat-sh-rest', 16 * 36, 2 * 36],
  ]);
  assert.deepEqual(writes[0]!.data, Array.from({length:32}, (_,i) => i%16 === 15 ? 1 : 0));
  assert.deepEqual(writes[1]!.data.slice(0, 8), [16000,16003,16006,16001,16004,16007,16002,16005]);
  assert.equal(writes[1]!.data.length, 2 * 9);

  const encoder: any = { beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups(n: number) { dispatches.push(n); }, end() {} }; } };
  const matrix = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  const camera: any = { view: matrix, viewProj: matrix, focal: [1, 1], viewport: [1, 1] };
  pass.selectPages([{ start: 16, count: 2 }, { start: 40, count: 1 }]);
  const selectionWrite = writes.find(w => w.label === 'gaussian-splat-pages');
  assert.ok(selectionWrite);
  assert.deepEqual(selectionWrite!.data, [2, 16, 3, 40]);
  pass.prepareFrame(encoder, camera, matrix, matrix, 3);
  assert.ok(dispatches.includes(1), 'key and histogram/scatter stages dispatch one workgroup for small visible sets');
  const firstDispatches = dispatches.length;
  pass.prepareFrame(encoder, camera, matrix, matrix, 3);
  assert.equal(dispatches.length, firstDispatches, 'stable selection/frame state skips redispatch');
  pass.selectPages([{ start: 40, count: 1 }, { start: 16, count: 2 }]);
  assert.ok(writes.filter(w => w.label === 'gaussian-splat-pages').length >= 2, 'changed order refreshes selection upload');
  pass.prepareFrame(encoder, camera, matrix, matrix, 3);
  assert.ok(dispatches.length > firstDispatches);
  pass.uploadPage(16, page(16, 2));
  const afterUpload = dispatches.length;
  pass.prepareFrame(encoder, camera, matrix, matrix, 3);
  assert.ok(dispatches.length > afterUpload, 'page uploads mark sorting state dirty');
  assert.throws(() => pass.uploadPage(8192, page(8192, 1)), /range|slot|page|capacity/i);

  pass.render({ setPipeline() {}, setBindGroup() {}, draw(...args: number[]) { draws.push(args); } } as any, camera, 3);
  assert.deepEqual(draws, [[4, 3]]);
  pass.dispose();
  pass.dispose();
  for (const buffer of buffers) assert.equal(buffer.destroyCount, 1, `${buffer.label} disposed exactly once`);
});
